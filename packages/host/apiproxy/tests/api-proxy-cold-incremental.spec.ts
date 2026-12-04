/**
 * The cold history incremental path: a backend that exposes the point-lookup,
 * suffix, and tail primitives serves a cold transcript without a full-log
 * inspection — the delta reads only the suffix past the watermark, the page
 * reads only the tail (growing the window until the message quota fits), and
 * existence is a single-row lookup. A backend without those primitives falls
 * back to one inspection, the previous behavior.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`cold-inc-${String(nextRpc++)}`), payload }
}

function header(id: string, createdAt: number): SessionHeader {
  return { version: 0, id: sid(id), createdAt, cwd: '/proj' }
}

/** A log of alternating turn/start, user/message, assistant/message (seq 0..count-1). */
function transcript(count: number, id = 'session-cold'): { meta: SessionHeader; events: SessionEvent[] } {
  const events: SessionEvent[] = []
  for (let seq = 0; seq < count; seq += 1) {
    if (seq % 4 === 0) {
      events.push({ type: 'turn/start', seq, time: seq, data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user' } } } } as SessionEvent)
    } else if (seq % 4 === 2) {
      events.push({ type: 'assistant/message', seq, time: seq, data: { content: [{ type: 'text', text: `answer ${String(seq)}` }] }, surfaceOp: 'append' } as unknown as SessionEvent)
    } else {
      events.push({ type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text: `ask ${String(seq)}` }], source: { kind: 'user' } }, surfaceOp: 'append' } as SessionEvent)
    }
  }
  return { meta: header(id, 1000), events }
}

/** A backend double exposing the incremental primitives, recording how it was read. */
function backendOf(log: { meta: SessionHeader; events: SessionEvent[] }, withPrimitives = true) {
  const calls = { snapshot: 0, list: 0, inspect: 0, readFrom: [] as Array<[number, number | undefined]>, readTail: [] as number[] }
  const base = {
    isDeleted: () => false,
    locate: () => undefined,
    list: async () => { calls.list += 1; return [log.meta] },
    inspect: async () => { calls.inspect += 1; return log },
  }
  if (!withPrimitives) return { persistence: base, calls }
  const persistence = {
    ...base,
    snapshot: async (id: SessionId) => {
      calls.snapshot += 1
      return id === log.meta.id ? { header: log.meta, revision: 'r' as never } : undefined
    },
    readFrom: async (_id: SessionId, fromSeq: number, _signal?: AbortSignal, limit?: number) => {
      calls.readFrom.push([fromSeq, limit])
      const suffix = log.events.filter(event => event.seq >= fromSeq)
      return { meta: log.meta, events: limit === undefined ? suffix : suffix.slice(0, limit) }
    },
    readTail: async (_id: SessionId, limit: number) => {
      calls.readTail.push(limit)
      return { meta: log.meta, events: log.events.slice(Math.max(0, log.events.length - limit)) }
    },
  }
  return { persistence, calls }
}

async function hostOf(persistence: unknown) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestionService)
  ctx.provide('sessionPersistence', persistence as never)
  return createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
}

describe('cold history incremental reads', () => {
  it('serves a cold delta from the suffix without inspecting the log', async () => {
    const log = transcript(1000)
    const { persistence, calls } = backendOf(log)
    const api = await hostOf(persistence)

    const response = await api.sessions.history(request({ sessionId: sid('session-cold'), afterSeq: 990, maxEvents: 5 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([991, 992, 993, 994, 995])
    expect(response.result.value.hasMore).toBe(true)
    expect(calls.inspect).toBe(0)
    expect(calls.snapshot).toBe(1)
    expect(calls.list).toBe(0)
    // The suffix read starts past the watermark and asks one extra event for hasMore.
    expect(calls.readFrom).toEqual([[991, 6]])
  })

  it('serves a cold tail page from the tail without inspecting the log', async () => {
    const log = transcript(1000)
    const { persistence, calls } = backendOf(log)
    const api = await hostOf(persistence)

    const response = await api.sessions.history(request({ sessionId: sid('session-cold'), maxMessages: 2 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    const seqs = response.result.value.events.map(entry => entry.event.seq)
    expect(seqs[0]).toBe(998)
    expect(seqs[seqs.length - 1]).toBe(999)
    expect(response.result.value.hasMore).toBe(true)
    expect(calls.inspect).toBe(0)
    expect(calls.readTail.length).toBeGreaterThanOrEqual(1)
  })

  it('grows the tail window when a message group reaches below it', async () => {
    // One assistant message at the tail cites a chunk far below the initial
    // window: the cut lands under the window, so the read grows to cover it.
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 0, data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user' } } } } as SessionEvent,
    ]
    for (let seq = 1; seq <= 998; seq += 1) {
      events.push({ type: 'assistant/chunk', seq, time: seq, data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'x' } } } as SessionEvent)
    }
    events.push({
      type: 'assistant/message', seq: 999, time: 999,
      data: { content: [{ type: 'text', text: 'done' }] },
      surfaceOp: 'append', sourceEventSeqs: [100],
    } as unknown as SessionEvent)
    const log = { meta: header('session-cold', 1000), events }
    const { persistence, calls } = backendOf(log)
    const api = await hostOf(persistence)

    const response = await api.sessions.history(request({ sessionId: sid('session-cold'), maxMessages: 1 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    const seqs = response.result.value.events.map(entry => entry.event.seq)
    expect(seqs[0]).toBe(100)
    expect(seqs[seqs.length - 1]).toBe(999)
    expect(calls.inspect).toBe(0)
    expect(calls.readTail).toEqual([256, 1024])
  })

  it('falls back to one inspection when the backend lacks the tail primitives', async () => {
    const log = transcript(40)
    const { persistence, calls } = backendOf(log, false)
    const api = await hostOf(persistence)

    const response = await api.sessions.history(request({ sessionId: sid('session-cold'), maxMessages: 2 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(response.result.value.events.length).toBeGreaterThan(0)
    expect(calls.inspect).toBe(1)
    expect(calls.readTail).toEqual([])
  })

  it('answers a cold catalog miss as session-not-found from the point lookup', async () => {
    const log = transcript(8)
    const { persistence, calls } = backendOf(log)
    const api = await hostOf(persistence)

    const response = await api.sessions.history(request({ sessionId: sid('session-absent') }))
    expect(response.result.ok).toBe(false)
    if (response.result.ok) return
    expect(response.result.error.code).toBe('session-not-found')
    expect(calls.inspect).toBe(0)
    expect(calls.list).toBe(0)
  })
})
