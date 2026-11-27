/**
 * 请求链路埋点：租户面一条入站请求的相关性 id，以及各 HTTP 入口共用的观察器。
 *
 * 相关性 id 与租户、用户、作用域、请求头同属请求作用域权威，所以它和它们用同一种存储机制：
 * `runWithRequestId` 进入一次执行树，`currentRequestId()` 窥视。下游 provider 在日志里报出
 * 自己属于哪次请求时不必被逐处改造——导出侧在打印那一刻读一次环境即可，而打印发生在请求的
 * 执行树里。
 *
 * 观察器负责三件事：采纳调用方的 id 或新发一个、按入口面记两条访问日志（开始行与结束行，后者
 * 带状态与耗时）、把入口解析出凭据后才知道的租户与主体并进结束行。状态到严重级是预置映射
 * （5xx → error、4xx → warn、其余 → info），接收侧因此不需要额外配置就能按级别告警。
 *
 * @module @deepseek-ai/dsh-tenant/request-trace
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { LoggerService } from '@deepseek-ai/cordis'
import type { Branded } from '@deepseek-ai/dsh-brand'

/** 一次租户面请求的相关性 id（不透明的跨边界标识）。 */
export type RequestId = Branded<'RequestId'>

/**
 * 把一个已通过形状检查的字符串铸成 {@link RequestId}（纯类型断言，零运行时成本）。
 * @param id - 已通过 {@link acceptRequestId} 检查的 id 字符串。
 * @returns 品牌化后的相关性 id。
 */
export function RequestId(id: string): RequestId {
  return id as RequestId
}

/** 携带相关性 id 的请求头：入站沿用调用方的值，出站回写本次的值。 */
export const REQUEST_ID_HEADER = 'x-request-id'

/**
 * 可以原样沿用的入站 id 形状。
 *
 * 入站 id 会进入访问日志与响应头，所以只接受一段不含空白与控制字符的可见 ASCII，并限长——
 * 日志注入与超长头部都由这一条挡住。不合形状的值被当作没给，改发新的 id。
 */
const ACCEPTABLE_REQUEST_ID = /^[A-Za-z0-9._:@+-]{1,128}$/u

/** 承载相关性 id 的模块级权威存储，与租户/用户/作用域/请求头并列。 */
const requestIdStorage = new AsyncLocalStorage<RequestId>()

/**
 * 为一次同步或异步执行树进入一个相关性 id。嵌套运行遮蔽外层的 id，退出时恢复。
 * @param id - 本次请求的 id。
 * @param fn - 其同步与异步子节点都要读到这个 id 的工作。
 * @returns `fn` 的结果（可能是一个 promise）。
 */
export function runWithRequestId<T>(id: RequestId, fn: () => T): T {
  return requestIdStorage.run(id, fn)
}

/**
 * 环境里的相关性 id，在请求执行树之外为 `undefined`。
 * @returns 当前请求的 id。
 */
export function currentRequestId(): RequestId | undefined {
  return requestIdStorage.getStore()
}

/**
 * 采纳调用方给的 id，形状不合或没给就新发一个。
 * @param candidate - 入站请求头里的值；node 对重复的请求头给出数组。
 * @returns 本次请求要用的 id。
 */
export function acceptRequestId(candidate: string | readonly string[] | null | undefined): RequestId {
  const value = typeof candidate === 'string' ? candidate : candidate?.[0]
  return value !== undefined && ACCEPTABLE_REQUEST_ID.test(value) ? RequestId(value) : RequestId(randomUUID())
}

/** 租户面的一次请求落在哪个 HTTP 面上。 */
export type RequestSurface = 'api' | 'admin' | 'files'

/**
 * 一次请求在本次执行树里可被观察到的身份。
 *
 * 入口在解析出凭据之后把 `tenant` / `user` 填进来，结束行因此报得出是谁的请求；在鉴权阶段就
 * 失败的请求（401/403）保持为空，因为那时确实还没有身份。`id` 由观察器给出，入口只读。
 */
export interface RequestTrace {
  /** 本次请求的相关性 id。 */
  readonly id: RequestId
  /** 凭据证明的租户 id；平台凭据或鉴权失败时缺省。 */
  tenant?: string
  /** 凭据证明的主体；鉴权失败时缺省。 */
  user?: string
  /**
   * 这次请求失败时的机器可读失败码，由入口在映射应答时填写。
   *
   * 状态码只说「失败在哪个大类」，排查要的是这个码：同样是 403，`NOT_A_MEMBER` 是请求打到了别人的
   * 租户，`TENANT_DISABLED` 是租户已停用，`MISSING_SCOPE` 是令牌少了作用域。写进同一条结束行，
   * 因此一次 `grep <req id>` 就把原因和上下文一起拿到，不必再按时间戳去对应用日志。
   */
  code?: string
}

/** 观察器记访问日志所需要的入站事实，与传输方式无关。 */
export interface RequestObservation {
  /** 请求落在哪个入口面。 */
  readonly surface: RequestSurface
  /** HTTP 方法。 */
  readonly method: string
  /** 路径名，不含查询串。 */
  readonly path: string
  /** 调用方给的 id；形状不合按没给处理。 */
  readonly inboundId?: string | readonly string[] | null | undefined
}

/**
 * 在一次请求的 id 作用域内执行入口的处理，并记下它的开始行与结束行。
 *
 * 传输方式中立：入口自己拥有响应，所以 `statusOf` 负责从处理结果里取出这次请求实际写出的状态
 * （Fetch 入口读 `Response.status`，node:http 入口读 `res.statusCode`）。处理本身抛出时按
 * error 记一行并原样重抛——怎么释放是调用方的决定，观察器不替它兜。
 * @param logger - 记这两行的 logger。
 * @param observation - 入站事实。
 * @param handle - 入口的处理，拿到本次请求的 {@link RequestTrace}。
 * @param statusOf - 从处理结果里取出实际写出的状态码。
 * @returns `handle` 的结果。
 */
export async function observeRequest<T>(
  logger: LoggerService,
  observation: RequestObservation,
  handle: (trace: RequestTrace) => Promise<T>,
  statusOf: (outcome: T) => number,
): Promise<T> {
  const trace: RequestTrace = { id: acceptRequestId(observation.inboundId) }
  const started = Date.now()
  logger.info('%s', startLine(observation, trace.id))
  return await runWithRequestId(trace.id, async () => {
    try {
      const outcome = await handle(trace)
      const status = statusOf(outcome)
      const settled = settleLine(observation, trace, String(status))
      logger[severityFor(status)]('%s', `${settled} durationMs=${String(Date.now() - started)}`)
      return outcome
    } catch (error: unknown) {
      const settled = settleLine(observation, trace, 'failed')
      logger.error('%s', `${settled} durationMs=${String(Date.now() - started)} error=${describe(error)}`)
      throw error
    }
  })
}

/**
 * Fetch 入口的观察器：在 {@link observeRequest} 之上把 id 回写到响应头。
 *
 * `/api` 与 `/files` 都是 `Request → Response` 的入口，因此这条把两件与 Fetch 有关的事收在一处：
 * 从哪里读入站 id（请求头），以及把本次 id 盖到出站响应头上，让业务客户端能把它报出来。
 * @param logger - 记访问日志的 logger。
 * @param surface - 这个入口面。
 * @param request - 入站请求。
 * @param handle - 入口的处理，拿到本次请求的 {@link RequestTrace}。
 * @returns 带回写头的响应。
 */
export async function observeFetchRequest(
  logger: LoggerService,
  surface: RequestSurface,
  request: Request,
  handle: (trace: RequestTrace) => Promise<Response>,
): Promise<Response> {
  return await observeRequest(
    logger,
    {
      surface,
      method: request.method,
      path: new URL(request.url).pathname,
      inboundId: request.headers.get(REQUEST_ID_HEADER),
    },
    async trace => stampRequestId(await handle(trace), trace.id),
    response => response.status,
  )
}

/**
 * 把 id 盖到响应头上，保留状态与流式响应体。
 *
 * 重建而不是就地 `set`：网关与文件面交回的响应形态由各自拥有，重建一条一次走通，不必区分头部
 * 当下是否可变。响应体是同一个 `ReadableStream`，不做任何缓冲，SSE 因此照旧原样流出。
 * @param original - 入口处理交回的响应。
 * @param id - 本次请求的 id。
 * @returns 盖上 `x-request-id` 的响应。
 */
function stampRequestId(original: Response, id: RequestId): Response {
  const headers = new Headers(original.headers)
  headers.set(REQUEST_ID_HEADER, id)
  return new Response(original.body, {
    status: original.status,
    statusText: original.statusText,
    headers,
  })
}

/**
 * 开始行的字段：此时还没有身份，只有传输事实。
 * @param observation - 入站事实。
 * @param id - 本次请求的 id。
 * @returns 一行 `key=value` 形式的字段串。
 */
function startLine(observation: RequestObservation, id: RequestId): string {
  return `request.start req=${id} surface=${observation.surface} method=${observation.method} path=${observation.path}`
}

/**
 * 结束行的字段：`req` 在最前，身份紧随其后，然后是状态，失败请求最后带上失败码。
 * @param observation - 入站事实。
 * @param trace - 本次请求的身份与失败码，两者都可能已在处理过程中填上。
 * @param status - 实际写出的状态码，或 `failed`（处理抛出）。
 * @returns 一行 `key=value` 形式的字段串。
 */
function settleLine(observation: RequestObservation, trace: RequestTrace, status: string): string {
  const identity = [
    trace.tenant === undefined ? '' : ` tenant=${trace.tenant}`,
    trace.user === undefined ? '' : ` user=${trace.user}`,
  ].join('')
  const code = trace.code === undefined ? '' : ` code=${trace.code}`
  return `request.end req=${trace.id}${identity} surface=${observation.surface} method=${observation.method} path=${observation.path} status=${status}${code}`
}

/**
 * 按状态选严重级：5xx 是 error，4xx 是 warn，其余是 info——接收侧不必再配规则。
 * @param status - 这次请求实际写出的状态码。
 * @returns 记这一行要用的严重级。
 */
function severityFor(status: number): 'info' | 'warn' | 'error' {
  if (status >= 500) return 'error'
  if (status >= 400) return 'warn'
  return 'info'
}

/**
 * 把抛出值折成一行里安全的片段：换行会破坏一行一条的访问日志。
 * @param error - 处理抛出或拒绝的值。
 * @returns 不含换行的描述。
 */
function describe(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return message.replace(/[\r\n]+/gu, ' ')
}
