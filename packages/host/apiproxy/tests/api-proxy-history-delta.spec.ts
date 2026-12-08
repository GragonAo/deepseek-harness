/**
 * `session.history` delta reads: the recovery slice a polling client asks for
 * after its stream stalls.
 *
 * The delta exists because a message page cannot bound one long turn — a single
 * assistant message owns every raw event of that turn, so `maxMessages` pages of
 * such a session run to tens of megabytes while the gap a poller missed is a
 * handful of events. These tests pin the delta contract: only events after the
 * watermark, oldest first, bounded by events, no projections, and `hasMore` when
 * the gap continues past the returned window.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { HISTORY_DELTA_MAX_EVENTS, sessionHistoryRequestSchema } from '@deepseek-ai/dsh-host-apiproxy/api/sessions.schema'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`delta-${String(nextRpc++)}`), payload }
}

function header(id: string, createdAt: number): SessionHeader {
  return { version: 0, id: sid(id), createdAt, cwd: '/proj' }
}

/**
 * One readable session whose log is a fixed number of alternating messages.
 * @param count - number of events (seq 0..count-1).
 * @param id - session id.
 * @returns the header and the event log, oldest first.
 */
function transcript(count: number, id = 'session-delta'): { meta: SessionHeader; events: SessionEvent[] } {
  const events: SessionEvent[] = []
  for (let seq = 0; seq < count; seq += 1) {
    if (seq % 4 === 0) {
      events.push({
        type: 'turn/start',
        seq,
        time: seq,
        data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user' } } },
      } as SessionEvent)
      continue
    }
    if (seq % 4 === 2) {
      events.push({
        type: 'assistant/message',
        seq,
        time: seq,
        data: { content: [{ type: 'text', text: `answer ${String(seq)}` }] },
        surfaceOp: 'append',
        // 这条夹具只喂给按 seq 做增量的读取路径，`data` 的形状与真实消息无关。写成
        // `as SessionEvent` 会被 tsc 判为「两边都不够像」；这里要的只是 seq 算术。
      } as unknown as SessionEvent)
      continue
    }
    events.push({
      type: 'user/message',
      seq,
      time: seq,
      data: { content: [{ type: 'text', text: `ask ${String(seq)}` }], source: { kind: 'user' } },
      surfaceOp: 'append',
    } as SessionEvent)
  }
  return { meta: header(id, 1000), events }
}

/** Build a host whose only persistence answers with `transcript`. */
async function hostOf(transcriptOf: { meta: SessionHeader; events: SessionEvent[] }) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestionService)
  ctx.provide('sessionPersistence', {
    isDeleted: () => false,
    list: () => Promise.resolve([transcriptOf.meta]),
    inspect: () => Promise.resolve(transcriptOf),
    locate: () => undefined,
  } as never)
  return createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
}

describe('session.history delta', () => {
  it('returns only the events after the watermark, oldest first, with no projections', async () => {
    const log = transcript(8)
    const api = await hostOf(log)

    const response = await api.sessions.history(request({ sessionId: sid('session-delta'), afterSeq: 3 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([4, 5, 6, 7])
    expect(response.result.value.hasMore).toBe(false)
    // A delta never restates the baseline: the caller folded one before its watermark.
    expect(response.result.value.projections).toBeUndefined()
  })

  it('reports hasMore when the gap continues past maxEvents', async () => {
    const api = await hostOf(transcript(20))

    const response = await api.sessions.history(request({
      sessionId: sid('session-delta'),
      afterSeq: 5,
      maxEvents: 4,
    }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([6, 7, 8, 9])
    expect(response.result.value.hasMore).toBe(true)
  })

  it('bounds an omitted maxEvents by the wire ceiling', async () => {
    const total = HISTORY_DELTA_MAX_EVENTS + 100
    const api = await hostOf(transcript(total))

    const response = await api.sessions.history(request({ sessionId: sid('session-delta'), afterSeq: 0 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    const seqs = response.result.value.events.map(entry => entry.event.seq)
    expect(seqs).toHaveLength(HISTORY_DELTA_MAX_EVENTS)
    expect(seqs[0]).toBe(1)
    expect(seqs[seqs.length - 1]).toBe(HISTORY_DELTA_MAX_EVENTS)
    expect(response.result.value.hasMore).toBe(true)
  })

  it('answers an empty delta at the log tail', async () => {
    const log = transcript(6)
    const api = await hostOf(log)

    const response = await api.sessions.history(request({
      sessionId: sid('session-delta'),
      afterSeq: log.events[log.events.length - 1]?.seq ?? 0,
    }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    expect(response.result.value.events).toEqual([])
    expect(response.result.value.hasMore).toBe(false)
  })

  it('leaves the message page untouched when no watermark is given', async () => {
    const log = transcript(6)
    const api = await hostOf(log)

    const response = await api.sessions.history(request({ sessionId: sid('session-delta') }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    // Tail page: the whole (small) log, and no hasMore because the cut reaches seq 0.
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual(log.events.map(event => event.seq))
    expect(response.result.value.hasMore).toBe(false)
  })

  it('cuts a long log at the watermark without walking the prefix', async () => {
    // A long task's recovery read: the watermark sits near the tail of a large
    // log, and the answer is exactly the suffix after it.
    const api = await hostOf(transcript(10_000))

    const response = await api.sessions.history(request({ sessionId: sid('session-delta'), afterSeq: 9_990 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    expect(response.result.value.events.map(entry => entry.event.seq))
      .toEqual([9_991, 9_992, 9_993, 9_994, 9_995, 9_996, 9_997, 9_998, 9_999])
    expect(response.result.value.hasMore).toBe(false)
  })

  it('pages a long log from the tail back to a message boundary', async () => {
    const api = await hostOf(transcript(10_000))

    const response = await api.sessions.history(request({
      sessionId: sid('session-delta'),
      beforeSeq: 9_990,
      maxMessages: 2,
    }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    // Two append-origin messages back from the cut: user/message 9989 and
    // user/message 9987 open the page; the turn/start between them stays in range.
    const seqs = response.result.value.events.map(entry => entry.event.seq)
    expect(seqs[0]).toBe(9_987)
    expect(seqs[seqs.length - 1]).toBe(9_989)
    expect(response.result.value.hasMore).toBe(true)
  })
})

describe('sessionHistoryRequestSchema', () => {
  it('accepts a delta with its bound', () => {
    const parsed = sessionHistoryRequestSchema.safeParse({
      sessionId: 's1',
      afterSeq: 10,
      maxEvents: 50,
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects a request that asks for both directions', () => {
    const parsed = sessionHistoryRequestSchema.safeParse({
      sessionId: 's1',
      beforeSeq: 10,
      afterSeq: 5,
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toContain('not both')
    }
  })

  it('rejects maxEvents outside a delta read', () => {
    const parsed = sessionHistoryRequestSchema.safeParse({ sessionId: 's1', maxEvents: 10 })
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toContain('requires afterSeq')
    }
  })

  it('refuses a delta bound above the wire ceiling', () => {
    const parsed = sessionHistoryRequestSchema.safeParse({
      sessionId: 's1',
      afterSeq: 0,
      maxEvents: HISTORY_DELTA_MAX_EVENTS + 1,
    })
    expect(parsed.success).toBe(false)
  })

  it('skeleton keeps turn boundaries, user prompts and turn-final answers, omitting reasoning steps', async () => {
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } as SessionEvent,
      { type: 'user/message', seq: 1, time: 1, data: { content: [], source: { kind: 'user' } }, surfaceOp: 'append' } as unknown as SessionEvent,
      { type: 'assistant/message', seq: 2, time: 2, data: { content: [] }, surfaceOp: 'append' } as unknown as SessionEvent,
      { type: 'assistant/message', seq: 3, time: 3, data: { content: [] }, surfaceOp: 'append' } as unknown as SessionEvent,
      { type: 'turn/end', seq: 4, time: 4, data: { reason: { kind: 'completed' } } } as SessionEvent,
    ]
    const api = await hostOf({ meta: header('session-skel', 1000), events })

    const response = await api.sessions.history(request({ sessionId: sid('session-skel'), skeleton: true }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return

    // turn/start(0) + user(1) + the turn-final assistant(3) + turn/end(4); the intermediate
    // reasoning step (2) is omitted, and the skeleton spans the whole log (no pagination).
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([0, 1, 3, 4])
    expect(response.result.value.hasMore).toBe(false)
  })
})
