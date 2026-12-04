/**
 * 载体自己的线协议辅助：请求头归一、JSON-RPC 错误应答，以及按 sessionId
 * 寻址时那次寻址的读取。
 *
 * 这一层不持有状态、不解析租户：进来的只有 Request，出去的是 Response。
 * 会话帧的跨租户裁剪不在这里做——载体把归属谓词下推到网关订阅侧
 * （`runWithSessionVisibility`），帧在入队之前就被丢弃，字节流原样透传。
 * @module @deepseek-ai/dsh-agent-http/wire
 */

import { RpcId } from '@deepseek-ai/dsh-host-apiproxy'
/**
 * The inbound request's headers as a plain record of lowercased names.
 *
 * `Headers` iterates already-lowercased names with repeated fields joined by
 * `, `, which is the form a provider forwards: one value per header, no
 * per-field parsing.
 * @param headers - the request's header list.
 * @returns header values keyed by lowercased name.
 */
export function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {}
  for (const [name, value] of headers) record[name] = value
  return record
}

/**
 * 用新的正文重建一条响应，保留状态与头。
 * @param original - 原响应。
 * @param body - 新的正文。
 * @returns 重建后的响应。
 */
export function reconstruct(original: Response, body: unknown): Response {
  const headers = new Headers(original.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.delete('transfer-encoding')
  return new Response(JSON.stringify(body), { status: original.status, headers })
}

/**
 * Read the `rpcId` and `sessionId` a session-addressed request names.
 * @param request - the incoming client request, read through a clone so the gateway still receives it.
 * @returns the pair, or `undefined` when the body is not a readable client request.
 */
export async function addressedSession(request: Request): Promise<{ rpcId: string; sessionId: string } | undefined> {
  try {
    const body = await request.clone().json() as { rpcId?: unknown; payload?: { sessionId?: unknown } }
    const sessionId = body.payload?.sessionId
    if (typeof body.rpcId !== 'string' || typeof sessionId !== 'string') return undefined
    return { rpcId: body.rpcId, sessionId }
  } catch {
    // A body that is not JSON, or one this carrier cannot read twice: the
    // gateway's own schema rejection owns that request.
    return undefined
  }
}

/**
 * Answer a session-addressed request whose id the ambient (tenant, user) has no
 * record of, in the gateway's own `session-not-found` form.
 * @param rpcId - the request's correlation id.
 * @param sessionId - the id the request named.
 * @returns the JSON-RPC error response.
 */
export function sessionNotFound(rpcId: string, sessionId: string): Response {
  return Response.json({
    type: 'server-response',
    rpcId: RpcId(rpcId),
    result: {
      ok: false,
      error: {
        code: 'session-not-found',
        message: `session '${sessionId}' was not found`,
        details: { sessionId },
      },
    },
  })
}

/**
 * 构造一条 JSON 错误应答。
 * @param status - HTTP 状态。
 * @param code - 稳定的机器可读错误码。
 * @param message - 面向人的说明。
 * @param headers - 追加的头。
 * @returns 该响应。
 */
export function jsonError(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/** Sentinelled rpcId the gateway uses for an envelope whose own id is unreadable. */
export const INVALID_REQUEST_RPC_ID = 'invalid-request'

/**
 * Report a rejected request in the 200 ServerResponse body both surfaces use for
 * business errors, so a business client cannot tell which side answered.
 * @param rpcId - the request's rpcId, or the sentinel when it was unreadable.
 * @param message - why the request was rejected.
 * @param issues - the field-level detail of the rejection.
 * @returns the response carrying the error.
 */
export function badRequest(rpcId: RpcId, message: string, issues: unknown[]): Response {
  return Response.json({
    type: 'server-response',
    rpcId,
    result: { ok: false, error: { code: 'bad-request', message, details: { issues } } },
  })
}
