/**
 * Multi-tenant agent HTTP carrier (`ctx.agentHttp`): wraps the existing
 * single-tenant gateway (`ctx.apiProxy` via `toFetchHandler`) with bearer
 * authentication and request-scoped tenant + user authority. Every request
 * verifies a credential through `ctx.tenantAuth`, resolves the tenant and
 * checks membership through `ctx.tenants.resolveMember`, and enters
 * `runWithTenant` + `runWithUser` before delegating the whole Request, so the
 * tenant- and user-scoped providers behind the unary RPC methods
 * (`session-persistence-postgres`, `subprocess-container`, `fs-container`,
 * `container-docker`) resolve through `requireTenant()` / `requireUser()`
 * inside that authority.
 *
 * The carrier holds no agent or session state: it is a pure
 * Request -> Response function over the shared gateway, so replicas are
 * interchangeable and a cold session is resumed by the gateway itself.
 *
 * The one shared gateway is single-tenant in its visibility, so the carrier
 * also scopes every surface that names a session: `session.list` /
 * `session.search` items, the session-scoped frames on the `events.mux` /
 * `events.host` streams, and each RPC method addressed by an existing
 * `sessionId`. Stream scoping is pushed down to the gateway: the carrier
 * enters its ownership predicate through `runWithSessionVisibility` around the
 * stream delegation, and the gateway drops frames of sessions the predicate
 * refuses before queuing or serializing them — the carrier passes the byte
 * stream through untouched. A live owner this carrier observed decides on its
 * own — this
 * subject is admitted, another is answered `session-not-found`; an id no live
 * owner claims must appear in the ambient (tenant, user)'s durable records,
 * which `session-persistence-postgres` resolves inside that tenant's schema, so
 * a session another tenant created is refused live or cold and a carrier
 * restart cannot widen visibility. An unclaimed id with no store to vouch for
 * it is refused rather than admitted.
 *
 * When a `webServer` service is present, the carrier also registers the
 * `/api` prefix route (a fetch bridge replacing the single-user
 * `client-connection` trust fence), so `dsh web` can serve the multi-tenant
 * API over HTTP without any other carrier. The same injection contributes the
 * unauthenticated discovery surfaces: `/openapi.json` + `/swagger` (the wire
 * reference) and `/console` (a self-contained operator page for tenant
 * administration and the session lifecycle).
 *
 * The carrier also answers the question channel's own methods
 * (`@deepseek-ai/dsh-tenant-questions`'s `TENANT_QUESTION_METHODS`) in place of
 * the gateway, whose method map is closed and shared by every deployment: a
 * multi-tenant business client asks `POST /api/tenantQuestion.answer` to answer
 * a question the model asked, under this same authority.
 *
 * @module @deepseek-ai/dsh-agent-http
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { RpcId, runWithSessionVisibility, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import { clientRequestSchema } from '@deepseek-ai/dsh-host-apiproxy/api/rpc.schema'
import { bridgeFetchRequest } from '@deepseek-ai/dsh-host-webserver'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { ZodError } from 'zod'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TENANT_QUESTION_METHODS } from '@deepseek-ai/dsh-tenant-questions'
import type { TenantQuestionMethod } from '@deepseek-ai/dsh-tenant-questions'
import { swaggerRoutes } from './openapi-route.ts'
import { consoleRoutes } from './console/index.ts'
import {
  currentTenant, currentUser, enterTenantCaller, observeFetchRequest, runWithRequestHeaders,
  runWithScopes, runWithTenant, runWithUser,
  TenantError, UserId,
} from '@deepseek-ai/dsh-tenant'
import type { RequestTrace, Tenant, TenantId } from '@deepseek-ai/dsh-tenant'
import { TenantAuthError } from '@deepseek-ai/dsh-tenant-auth'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentHttp: AgentHttp
  }
}

/** Prefix the carrier serves; the gateway's handler matches this literal, so it is not configurable. */
const API_PATH = '/api'

/**
 * Default carrier cap for all HTTP RPC bodies, matching the single-user
 * carrier: sized for the default aggregate image limit after base64 expansion.
 */
const DEFAULT_MAX_REQUEST_BODY_BYTES = 160 * 1024 * 1024

/** Default for `openapi`: serve the discovery surface out of the box. */
const DEFAULT_OPENAPI = true

/** Default for `console`: serve the operator console out of the box. */
const DEFAULT_CONSOLE = true

/**
 * RPC methods addressed by an existing `sessionId` (the `session.*` entries of
 * the gateway's closed method map whose request payload names one session).
 * Each is resolved against the ambient (tenant, user) before the gateway runs
 * it, so a foreign or unknown id never reaches the shared agent registry.
 */
const SESSION_ADDRESSED_METHODS: ReadonlySet<string> = new Set([
  'session.history',
  'session.models',
  'session.selectModel',
  'session.rename',
  'session.fork',
  'session.prompt',
  'session.attachment',
  'session.updateQueue',
  'session.cancel',
  'session.delete',
])

/** Carrier configuration. */
export interface Config {
  /** Maximum buffered request body bytes before the route answers 413. */
  maxRequestBodyBytes?: number
  /** Serve `GET /openapi.json` and the `/swagger` UI when a `webServer` is present. */
  openapi?: boolean
  /** Serve the `/console` operator page when a `webServer` is present. */
  console?: boolean
}

/** Multi-tenant carrier registered as `ctx.agentHttp`. */
export class AgentHttp extends Service {
  static inject = ['tenantAuth', 'tenants', 'apiProxy']
  static Config: z<Config> = z.object({
    maxRequestBodyBytes: z.natural().min(1).default(DEFAULT_MAX_REQUEST_BODY_BYTES),
    openapi: z.boolean().default(DEFAULT_OPENAPI),
    console: z.boolean().default(DEFAULT_CONSOLE),
  })

  /** Live sessionId -> owning (tenant, user), fed by `session/created` under the ambient scope. */
  private readonly sessionScopes = new Map<string, { tenant: string; user: UserId }>()

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'agentHttp')
    ctx.effect(() => ctx.on('session/created', (session) => {
      const tenant = currentTenant()
      const user = currentUser()
      if (tenant !== undefined && user !== undefined) {
        this.sessionScopes.set(String(session.id), { tenant: String(tenant.id), user })
      }
    }, { global: true }), 'agentHttp: session ownership')
    ctx.effect(() => ctx.on('session/disposed', (session) => {
      this.sessionScopes.delete(String(session.id))
    }, { global: true }), 'agentHttp: session ownership release')
    // The physical carrier route is an optional-server contribution: absent a
    // webServer (headless/test contexts) the carrier still runs for direct
    // `fetch` callers; present one, and it owns the /api prefix in place of the
    // single-user client-connection trust fence.
    ctx.inject(['webServer'], (webCtx) => {
      const route: WebRoute = {
        kind: 'prefix',
        path: API_PATH,
        handler: (req, res) => bridgeFetchRequest(
          req, res, { fetch: request => this.fetch(request) },
          this.config.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES,
        ),
      }
      webCtx.effect(() => webCtx.webServer.register(route), 'agent-http: /api carrier route')
      if (this.config.openapi) {
        for (const swaggerRoute of swaggerRoutes()) {
          webCtx.effect(() => webCtx.webServer.register(swaggerRoute), `agent-http: ${swaggerRoute.path} docs route`)
        }
      }
      if (this.config.console) {
        for (const consoleRoute of consoleRoutes()) {
          webCtx.effect(() => webCtx.webServer.register(consoleRoute), `agent-http: ${consoleRoute.path} console route`)
        }
      }
    })
  }

  /**
   * Authenticate one request and answer it through the shared gateway under
   * the resolved tenant's authority. Authentication, tenant resolution, and
   * membership fail closed before any method runs, with no exception for an
   * administrative token: tenant administration is served by
   * `@deepseek-ai/dsh-tenant-admin-http` at its own prefix.
   *
   * The whole exchange runs inside the shared ingress observer, so the request
   * carries a correlation id from before authentication runs: a rejection is
   * logged with the same id as an accepted request, and the id comes back on the
   * response's `x-request-id` header.
   * @param request - the incoming Fetch request (unary RPC or SSE channel).
   * @returns the gateway's response, or a 401/403/500 fail-closed rejection.
   */
  async fetch(request: Request): Promise<Response> {
    return await observeFetchRequest(this.ctx.logger, 'api', request, trace => this.answer(request, trace))
  }

  /**
   * Answer one already-observed request, recording the identity its credential
   * proves on the trace so the access log reports who the request belonged to.
   * @param request - the incoming request.
   * @param trace - this request's correlation id and identity.
   * @returns the response the carrier owns.
   */
  private async answer(request: Request, trace: RequestTrace): Promise<Response> {
    try {
      // The business surface serves one tenant's sessions: a platform credential
      // proves no tenant, so it is refused here and served by /admin instead.
      const caller = await enterTenantCaller(
        {
          authenticate: authorization => this.ctx.tenantAuth.authenticate(authorization),
          // 每次都回源读租户记录：进程内 Map 只是管理面同进程写入后的视图，
          // 多副本下别的副本建的租户在本地 Map 里不存在（表现为 403 NOT_A_MEMBER）。
          tenants: { resolveMember: (id, subject) => this.ctx.tenants.resolveMemberFromStore(id, subject) },
        },
        request,
        trace,
      )
      if (caller === undefined) {
        throw new TenantAuthError('INVALID_TOKEN', 'this surface requires a tenant-scoped credential')
      }
      const { tenant, subject, scopes } = caller
      return await runWithRequestHeaders(headerRecord(request.headers), () =>
        runWithScopes(scopes, () =>
          runWithTenant(tenant, () => runWithUser(subject, () => this.delegate(request, tenant, subject)))))
    } catch (error: unknown) {
      if (error instanceof TenantAuthError) {
        trace.code = error.code
        return jsonError(401, error.code, error.message, { 'www-authenticate': 'Bearer' })
      }
      if (error instanceof TenantError) {
        trace.code = error.code
        // 持久层读不出来是可用性问题，不是身份问题：403 会把运维故障说成「你不是成员」，
        // 排查时最误导人。503 才能让调用方按「稍后重试」处理。
        const status = error.code === 'TENANT_UNAVAILABLE' ? 503 : 403
        return jsonError(status, error.code, error.message)
      }
      const message = error instanceof Error ? error.message : String(error)
      trace.code = 'INTERNAL'
      this.ctx.logger.warn(error instanceof Error ? error : new Error(message))
      return jsonError(500, 'INTERNAL', message)
    }
  }

  /** Run the gateway for one resolved (tenant, user), scoping the cross-session channels it answers. */
  private async delegate(request: Request, tenant: Tenant, user: UserId): Promise<Response> {
    const { pathname } = new URL(request.url)
    const channelMethod = pathname.startsWith(`${API_PATH}/`) ? pathname.slice(API_PATH.length + 1) : ''
    // Open this request's registry partition before the gateway answers. The
    // gateway's workspace projections are synchronous, and a partition that no
    // write has opened projects empty — the state a freshly restarted process is
    // in — so without this its listings, its archive set, and its workspace
    // lookups would all describe nothing.
    await this.loadRegistryPartition()
    const operation = request.method === 'POST' ? TENANT_QUESTION_METHODS.get(channelMethod) : undefined
    // The question channel's own methods answer here, in place of the gateway's
    // closed method map; every other request — including a non-POST on these
    // paths — is the gateway's to answer.
    if (operation !== undefined) return await this.answerQuestionMethod(request, channelMethod, operation)
    if (request.method === 'POST' && SESSION_ADDRESSED_METHODS.has(channelMethod)) {
      const addressed = await addressedSession(request)
      if (addressed !== undefined && !await this.recorded(addressed.sessionId, tenant.id, user)) {
        // 这条失败信封是本载体自己产生的，不经过网关，所以在这里记同样的那一行。
        this.ctx.logger.warn('%s', `rpc failure: method=${channelMethod} code=session-not-found message=${addressed.sessionId} is not a session this caller owns`)
        return sessionNotFound(addressed.rpcId, addressed.sessionId)
      }
    }
    // 业务失败装在 200 信封里返回，访问日志看不出来；把 logger 交给网关，它在产生答案处记一行。
    // 会话可见性下推到网关订阅侧：本主体不拥有的会话帧在入队/序列化之前就被丢弃，
    // 载体不再对字节流逐帧 parse/过滤/重编码（单用户网关没有这道裁剪，多租户载体必须有）。
    const scopesStream = request.method === 'GET' && (pathname === '/api/events.mux' || pathname === '/api/events.host')
    const response = scopesStream
      ? await runWithSessionVisibility(
        sessionId => this.owns(sessionId, tenant.id, user),
        () => toFetchHandler(this.ctx.apiProxy, this.ctx.logger).fetch(request),
      )
      : await toFetchHandler(this.ctx.apiProxy, this.ctx.logger).fetch(request)
    if (request.method === 'POST' && (pathname === '/api/session.list' || pathname === '/api/session.search')) {
      return await this.scopeSessionChannel(response, tenant.id, user)
    }
    return response
  }

  /**
   * Open the ambient (tenant, user) partition of the workspace registry, so the
   * gateway's synchronous projections below describe durable state.
   *
   * The open memoizes, so only the first request in a partition reads the
   * medium. A workspace-storage fault is recorded and swallowed: the registry is
   * one of many services behind this carrier, and a request that does not touch
   * it must still be answered.
   */
  private async loadRegistryPartition(): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return
    try {
      await registry.ensureLoaded()
    } catch (error: unknown) {
      this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Answer one of the question channel's methods.
   *
   * The two-level parse is the gateway's, so a business client sees one protocol:
   * the envelope first (a mismatch or an unreadable envelope is a 200
   * `bad-request` ServerResponse), then the payload, whose validation lives in
   * `ctx.tenantQuestions` (its `ZodError` becomes the same `bad-request`). The
   * carrier layer keeps the gateway's statuses too: 415 for a non-JSON media
   * type, 400 for a body that is not JSON, 500 for a crash in the channel, and 503
   * when no question channel is mounted.
   * @param request - the incoming request, already authenticated and scoped.
   * @param method - the channel method named by the path.
   * @param operation - the channel call this method makes.
   * @returns the ServerResponse full form, or a carrier-layer rejection.
   */
  private async answerQuestionMethod(
    request: Request,
    method: string,
    operation: TenantQuestionMethod,
  ): Promise<Response> {
    const questions = this.ctx.get('tenantQuestions')
    if (questions === undefined) return new Response(`question channel is not mounted: ${method}`, { status: 503 })
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') {
      return new Response('content type must be application/json', { status: 415 })
    }
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return new Response('body is not JSON', { status: 400 })
    }
    const envelope = clientRequestSchema.safeParse(body)
    if (!envelope.success) {
      // Best effort at correlation, as the gateway does: a salvageable string
      // rpcId is echoed, otherwise the fixed sentinel keeps the response a valid
      // ServerResponse.
      const rawId = (body as { rpcId?: unknown } | null)?.rpcId
      const rpcId = typeof rawId === 'string' ? RpcId(rawId) : RpcId(INVALID_REQUEST_RPC_ID)
      return badRequest(rpcId, 'invalid client-request message', envelope.error.issues)
    }
    const message = envelope.data
    if (message.method !== method) {
      return badRequest(message.rpcId, `method "${message.method}" does not match path "${method}"`, [])
    }
    try {
      const value = await operation(questions, message.payload)
      return Response.json({ type: 'server-response', rpcId: message.rpcId, result: { ok: true, value } })
    } catch (error: unknown) {
      if (error instanceof ZodError) {
        return badRequest(message.rpcId, `invalid payload for ${method}`, error.issues)
      }
      // Anything else is a failure the channel could not express as a payload
      // rejection — a resolution the session log refused, for instance — and the
      // carrier reports it as its own crash rather than as a 200 the business
      // client would read as an answer.
      return new Response(`handler failure: ${String(error)}`, { status: 500 })
    }
  }

  /** True when this (tenant, user) may see a session: cold (no live owner) or owned by it. */
  private owns(sessionId: unknown, tenantId: TenantId, user: UserId): boolean {
    if (typeof sessionId !== 'string') return false
    const owner = this.sessionScopes.get(sessionId)
    return owner === undefined || (owner.tenant === String(tenantId) && owner.user === user)
  }

  /**
   * True when the ambient (tenant, user) owns a session id. A live owner this
   * process observed decides on its own — claimed by this subject is admitted,
   * claimed by another is refused; an unclaimed id must be in the durable store,
   * which resolves the ambient tenant and user itself, so another tenant's
   * session is simply absent. An unclaimed id with no store to vouch for it is
   * refused rather than admitted.
   * @param sessionId - the id the request names.
   * @param tenantId - the authenticated tenant.
   * @param user - the authenticated subject.
   * @returns whether the request may address that session.
   */
  private async recorded(sessionId: string, tenantId: TenantId, user: UserId): Promise<boolean> {
    const owner = this.sessionScopes.get(sessionId)
    if (owner !== undefined) return owner.tenant === String(tenantId) && owner.user === user
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return false
    // Point lookup: one indexed row rather than the whole catalog per cold RPC.
    if (typeof persistence.snapshot === 'function') {
      return (await persistence.snapshot(SessionId(sessionId))) !== undefined
    }
    const headers = await persistence.list()
    return headers.some(header => String(header.id) === sessionId)
  }

  /**
   * Drop `session.list`/`session.search` items the ambient (tenant, user) does
   * not own, and items of sessions this tenant archived: an archived session
   * keeps its registry place for a later unarchive, but a listing that still
   * showed it would offer a session the tenant already put away.
   */
  private async scopeSessionChannel(response: Response, tenantId: TenantId, user: UserId): Promise<Response> {
    // Read the archive set before consuming the body: the snapshot has to come
    // from the ambient partition while this call still holds it. The partition
    // itself was opened by {@link loadRegistryPartition}, so this projection
    // describes the durable set rather than the pre-load empty one.
    const archived = new Set<string>((this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String))
    const body = await response.json() as {
      result?: { ok?: boolean; value?: { items?: Array<{ sessionId?: unknown }> } }
    }
    const result = body.result
    if (result?.ok !== true || result.value === undefined || result.value.items === undefined) {
      return reconstruct(response, body)
    }
    const items = result.value.items.filter(item =>
      this.owns(item.sessionId, tenantId, user) && !archived.has(String(item.sessionId)))
    return reconstruct(response, { ...body, result: { ...result, value: { ...result.value, items } } })
  }
}

/**
 * Rebuild a consumed JSON response so the carrier can alter or pass through a
 * body it already read. Stale entity headers are dropped; bytes are re-encoded.
 * @param original - the response whose status and headers carry over.
 * @param body - the replacement JSON value.
 * @returns a fresh response with an unread body.
 */
import { addressedSession, badRequest, headerRecord, INVALID_REQUEST_RPC_ID, jsonError, reconstruct, sessionNotFound } from './wire.ts'

export default AgentHttp
