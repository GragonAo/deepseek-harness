/**
 * 事件落库时的通知：与插入同一个事务，一次 flush 一条，载荷只报「到哪个 seq 为止已落库」。
 *
 * 这条通知是多副本事件流的基础（见 `.agents/notes/proposed/architecture/2026-12-02-cross-replica-event-fanout.md`）：
 * 通知只是提示，读端自己按水位补齐，所以值得钉死它的频道名、载荷形状与「不按事件条数放大」。
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { UserId } from '@deepseek-ai/dsh-tenant'
import { EVENT_NOTIFY_CHANNEL, insertEvents } from '../src/writes.ts'
import type { SqlExecutor } from '../src/executor.ts'

/** 记录语句的执行器（与 store.spec.ts 同一套做法）。 */
class RecordingExecutor implements SqlExecutor {
  readonly calls: Array<{ text: string; values?: readonly unknown[] }> = []

  async query(text: string, values?: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    this.calls.push(values === undefined ? { text } : { text, values })
    return []
  }

  async transaction<T>(fn: (executor: SqlExecutor) => Promise<T>): Promise<T> {
    return fn(this)
  }

  async close(): Promise<void> {}
}

function ev(seq: number): SessionEvent {
  return { type: 'turn/start', seq, time: 1000 + seq, data: { turn: 1 } }
}

describe('insertEvents 的通知', () => {
  it('落库后发一条通知，载荷是 schema:session:maxSeq', async () => {
    const exec = new RecordingExecutor()
    await insertEvents(exec, 'tenant_acme', 's1' as SessionId, 'u1' as UserId, [ev(0), ev(1), ev(2)])

    const notify = exec.calls.filter(c => c.text.includes('pg_notify'))
    expect(notify).toHaveLength(1)
    expect(notify[0]!.values).toEqual([EVENT_NOTIFY_CHANNEL, 'tenant_acme:s1:2'])
  })

  it('一批事件只发一条通知，不随事件条数放大', async () => {
    const exec = new RecordingExecutor()
    const many = Array.from({ length: 50 }, (_, i) => ev(i))
    await insertEvents(exec, 'tenant_acme', 's2' as SessionId, 'u1' as UserId, many)

    expect(exec.calls.filter(c => c.text.includes('pg_notify'))).toHaveLength(1)
  })

  it('空批次不发通知', () => {
    const exec = new RecordingExecutor()
    return insertEvents(exec, 'tenant_acme', 's3' as SessionId, 'u1' as UserId, []).then(() => {
      expect(exec.calls.filter(c => c.text.includes('pg_notify'))).toHaveLength(0)
    })
  })
})
