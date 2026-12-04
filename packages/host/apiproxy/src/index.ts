/**
 * @deepseek-ai/dsh-host-apiproxy — the API gateway every client shape shares:
 * the ApiProxy contract (api/: types + zod schemas, browser-safe), the fetch
 * carrier pair (fetch/: toFetchHandler on the host side, AbstractApiClient +
 * platform subclasses on the client side), and the host-side implementation
 * (api-proxy.ts: createApiProxy + the ApiProxyService gateway plugin providing
 * `ctx.apiProxy`). Transport-agnostic by design: this package registers no
 * routes — physical carriers wrap `ctx.apiProxy` themselves.
 *
 * The gateway consumes `ctx.agentDefaultModel`, the transport-independent default
 * shared with direct entry points. Switching models persists through that
 * service; sessions that have already logged a selection remain unchanged.
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { ApiProxy } from './api/index.ts'
import { createApiProxy, DEFAULT_COLD_BLANK_PROBE_MAX_BYTES } from './api-proxy.ts'
import type { RemoteSessionEventSource } from './remote-events.ts'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  type SessionLogCompressionLevel,
} from './session-export.ts'

export type * from './api/index.ts'
export { RpcId } from './api/rpc.ts'
export { toFetchHandler } from './fetch/handler.ts'
export { AbstractApiClient, InProcessApiClient } from './fetch/client.ts'
export type { IApiClient } from './fetch/client.ts'
export { createApiProxy, SESSION_ID_PLACEHOLDER } from './api-proxy.ts'
export type { ApiProxyDefaults } from './api-proxy.ts'
export { runWithSessionVisibility, currentSessionVisibility } from './session-visibility.ts'
export type { SessionVisibility } from './session-visibility.ts'
export { generateOpenApiDocument } from './openapi.ts'
export type { OpenApiDocument } from './openapi.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The host-side ApiProxy implementation (the transport-agnostic gateway face). */
    apiProxy: ApiProxy
  }
}

/** Gateway plugin configuration. */
export interface Config {
  /**
   * Default project directory for sessions created without a workspace or
   * `cwd`. Absent, the Host process cwd is used. A container-backed carrier
   * (e.g. multi-tenant) pins this to the container's workspace path, since
   * the Host cwd does not exist inside the execution container; `{sessionId}`
   * in the value becomes the created session's id, which is how a carrier
   * gives each session its own directory inside that container.
   */
  cwd?: string
  /**
   * Cross-replica event bus source (Redis Stream). Injected, the mux also delivers
   * sessions produced by other replicas; absent, only in-process sessions.
   */
  remoteSessionEvents?: RemoteSessionEventSource
  /** Idle budget before a live agent is evicted to cold (ms); 0/absent disables eviction. */
  agentIdleTimeoutMs?: number
  /** Idle-agent reaper scan interval (ms); defaults to 60000. */
  agentReapIntervalMs?: number
  /**
   * Whether this deployment can hand paths to a native desktop opener —
   * the `hasDocument` capability the agent-preset roster reports. Absent,
   * the platform is asked (macOS/Windows/WSL yes; Linux only with a display
   * server); set it explicitly where detection misleads, e.g. `false` in a
   * container whose DISPLAY points nowhere a user can see.
   */
  nativeOpen?: boolean
  /**
   * DEFLATE level for every session-log ZIP entry: `0` stores without
   * compression, `1` favors CPU/latency, and `9` favors archive size.
   * @default 6
   */
  sessionExportCompressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  /**
   * Maximum physical size of a cold Session artifact eligible for blankness
   * verification. Zero disables probes.
   * @default 1024
   */
  coldBlankProbeMaxBytes?: number
  /**
   * Whether this gateway answers user questions through its connected clients.
   * `false` leaves the `userQuestions` seam to the other provider in this
   * composition — the multi-tenant deployment answers through its business API
   * — because the seam accepts exactly one provider per context.
   * @default true
   */
  userQuestionsProvider?: boolean
  /**
   * Whether a new session's project directory is created on this Host before
   * the session starts. A container-backed carrier sets `false`: that
   * directory lives inside the execution container, the container's sandbox
   * creates it on the session's first command, and the Host must not create a
   * path it does not own.
   * @default true
   */
  createProjectDirectory?: boolean
}

/**
 * The API gateway service: implements the ApiProxy contract over the composed
 * host context and provides it as `ctx.apiProxy`. The Host cwd is the default
 * project directory.
 */
export class ApiProxyService extends Service implements ApiProxy {
  static inject = [
    'agentDefaultModel', 'agents', 'attachments', 'directoryPicker', 'llm', 'sessions', 'subagents', 'sessionQuery',
    'tools', 'userQuestions', 'workspaceRegistry',
  ]

  static Config: z<Config> = z.object({
    cwd: z.string(),
    nativeOpen: z.boolean(),
    sessionExportCompressionLevel: z.number().step(1).min(0).max(9)
      .default(DEFAULT_SESSION_LOG_COMPRESSION_LEVEL) as z<SessionLogCompressionLevel>,
    coldBlankProbeMaxBytes: z.natural().default(DEFAULT_COLD_BLANK_PROBE_MAX_BYTES),
    userQuestionsProvider: z.boolean().default(true),
    createProjectDirectory: z.boolean().default(true),
    // Cross-replica event bus source: an injected object (not serializable, hence any).
    remoteSessionEvents: z.any().default(undefined as unknown as RemoteSessionEventSource),
    agentIdleTimeoutMs: z.natural().default(0),
    agentReapIntervalMs: z.natural().min(1).default(60_000),
  })

  readonly sessions: ApiProxy['sessions']
  readonly subagents: ApiProxy['subagents']
  readonly workspace: ApiProxy['workspace']
  readonly host: ApiProxy['host']
  readonly goals: ApiProxy['goals']
  readonly skills: ApiProxy['skills']
  readonly agentPresets: ApiProxy['agentPresets']
  readonly settings: ApiProxy['settings']
  readonly credentials: ApiProxy['credentials']
  readonly llm: ApiProxy['llm']
  readonly mcp: ApiProxy['mcp']
  readonly events: ApiProxy['events']
  readonly downloads: ApiProxy['downloads']
  readonly respond: ApiProxy['respond']

  constructor(ctx: Context, config: Config) {
    super(ctx, 'apiProxy')
    const api = createApiProxy(ctx, {
      ...(config.remoteSessionEvents === undefined ? {} : { remoteSessionEvents: config.remoteSessionEvents }),
      ...(config.agentIdleTimeoutMs === undefined ? {} : { agentIdleTimeoutMs: config.agentIdleTimeoutMs }),
      ...(config.agentReapIntervalMs === undefined ? {} : { agentReapIntervalMs: config.agentReapIntervalMs }),
      defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(),
      saveDefaultModelSelection: selection => ctx.agentDefaultModel.saveSelection(selection),
      cwd: config.cwd ?? process.cwd(),
      userQuestionsProvider: config.userQuestionsProvider ?? true,
      createProjectDirectory: config.createProjectDirectory ?? true,
      ...config.nativeOpen === undefined ? {} : { canOpenPath: () => config.nativeOpen as boolean },
      ...(config.sessionExportCompressionLevel === undefined
        ? {}
        : { sessionExportCompressionLevel: config.sessionExportCompressionLevel }),
      ...(config.coldBlankProbeMaxBytes === undefined
        ? {}
        : { coldBlankProbeMaxBytes: config.coldBlankProbeMaxBytes }),
    })
    this.sessions = api.sessions
    this.subagents = api.subagents
    this.workspace = api.workspace
    this.host = api.host
    this.goals = api.goals
    this.skills = api.skills
    this.agentPresets = api.agentPresets
    this.settings = api.settings
    this.credentials = api.credentials
    this.llm = api.llm
    this.mcp = api.mcp
    this.events = api.events
    this.downloads = api.downloads
    // createApiProxy returns closures (no `this` capture), so the bind is
    // behavior-neutral.
    this.respond = api.respond.bind(api)
  }
}

export default ApiProxyService
