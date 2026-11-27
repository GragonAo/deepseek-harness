/**
 * 载体自己的线协议辅助：请求头归一、SSE 帧的跨租户裁剪、JSON-RPC 错误应答，以及按 sessionId
 * 寻址时那次寻址的读取。
 *
 * 这一层不持有状态、不解析租户：进来的只有 Request 与帧，出去的是 Response 或帧。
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
 * Scope one parsed SSE frame to the ambient tenant. Session-scoped frames
 * (`sessionId`, covering the mux stream and the host stream's
 * session-added/removed/status/agent-error frames) are dropped when their
 * session belongs to another tenant; the host stream's
 * `host/archived-sessions-changed` frame keeps only owned/cold ids in its
 * `archivedSessionIds` snapshot. Frames without a session key — workspace
 * snapshots, the host `remote-event` passthrough, `stream/error` — pass
 * through unchanged.
 * @param frame - the parsed SSE `data:` object.
 * @param owns - whether one session id is visible to the ambient tenant.
 * @returns the frame, a scoped replacement, or null to drop it.
 */
function scopedFrame(frame: unknown, owns: (sessionId: unknown) => boolean): unknown {
  if (typeof frame !== 'object' || frame === null || !('payload' in frame)) return frame
  const payload: unknown = frame.payload
  if (typeof payload !== 'object' || payload === null) return frame
  if ('sessionId' in payload) return owns(payload.sessionId) ? frame : null
  if ('archivedSessionIds' in payload && Array.isArray(payload.archivedSessionIds)) {
    const archived = payload.archivedSessionIds
    const kept = archived.filter(owns)
    if (kept.length === archived.length) return frame
    return { ...frame, payload: { ...payload, archivedSessionIds: kept } }
  }
  return frame
}

/** An SSE unit the carrier may keep whole, drop, or rewrite. */
function filteredSseUnit(unit: string, owns: (sessionId: unknown) => boolean): string | null {
  if (!unit.startsWith('data: ')) return unit
  try {
    const frame = JSON.parse(unit.slice('data: '.length)) as unknown
    const scoped = scopedFrame(frame, owns)
    if (scoped === null) return null
    if (scoped === frame) return unit
    return `data: ${JSON.stringify(scoped)}\n\n`
  } catch {
    // The gateway only emits JSON frames; an unparseable one is dropped fail-closed.
    return null
  }
}

/**
 * Re-emit an SSE byte stream with cross-tenant session frames dropped.
 *
 * Like the gateway's own SSE body, this stage is pull-driven: one delivered unit
 * per free queue slot, so a subscriber that stops reading parks the source
 * stream instead of growing this process's heap. Two push-driven stages in a row
 * would let a single stalled tab buffer the whole fan-out.
 * @param body - 上游的 SSE 字节流。
 * @param owns - 会话归属判定。
 * @returns 只保留本主体会话帧的流。
 */
export function scopedSseBody(body: ReadableStream<Uint8Array>, owns: (sessionId: unknown) => boolean): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const reader = body.getReader()
  let buffer = ''
  let ended = false
  /** Set once the consumer cancels: a read still in flight must not be enqueued. */
  let detached = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let out = ''
      // One source read per pull at most: the loop stops as soon as this pull has
      // something to deliver, so the decoded backlog never outgrows the queue slot.
      while (out === '' && !ended) {
        const next = await reader.read()
        if (detached) return
        if (next.done) {
          ended = true
          buffer += decoder.decode()
          if (buffer.length > 0) {
            out = buffer
            buffer = ''
          }
          break
        }
        buffer += decoder.decode(next.value, { stream: true })
        let boundary: number
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const unit = buffer.slice(0, boundary + 2)
          buffer = buffer.slice(boundary + 2)
          const kept = filteredSseUnit(unit, owns)
          if (kept !== null) out += kept
        }
      }
      if (out === '') {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(out))
    },
    cancel(reason) {
      detached = true
      void reader.cancel(reason)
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
