/**
 * 跨副本事件订阅的读端：补齐、去重、乱序安全，以及「未知载荷不该让订阅死掉」。
 * 发布侧在 writes.ts，两边的契约写在 session-event-feed.ts 的模块注释里。
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  SessionEventFeed,
  parseSessionEventNotification,
} from '../src/session-event-feed.ts'
import type { SessionEventChannel, SessionEventReader } from '../src/session-event-feed.ts'

function ev(seq: number): SessionEvent {
  return { type: 'turn/start', seq, time: 1000 + seq, data: { turn: 1 } }
}

/** 假持久层：按会话保存全量事件，记录每次读取的水位。 */
class FakeReader implements SessionEventReader {
  readonly reads: Array<{ tenantId: string; sessionId: string; afterSeq: number }> = []
  private readonly logs = new Map<string, SessionEvent[]>()

  push(tenantId: string, sessionId: string, events: SessionEvent[]): void {
    const key = `${tenantId}:${sessionId}`
    this.logs.set(key, [...(this.logs.get(key) ?? []), ...events])
  }

  async readAfter(tenantId: string, sessionId: string, afterSeq: number): Promise<readonly SessionEvent[]> {
    this.reads.push({ tenantId, sessionId, afterSeq })
    return (this.logs.get(`${tenantId}:${sessionId}`) ?? []).filter(e => e.seq > afterSeq)
  }
}

/** 假频道：把 listen 注册的回调存起来，测试自己触发通知。 */
class FakeChannel implements SessionEventChannel {
  private handler: ((payload: string) => void) | undefined
  unsubscribed = 0

  async listen(onPayload: (payload: string) => void): Promise<() => Promise<void>> {
    this.handler = onPayload
    return async () => { this.unsubscribed += 1 }
  }

  fire(payload: string): void {
    this.handler?.(payload)
  }
}

/** 等异步补齐落地（通知处理是 fire-and-forget）。 */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 30))
}

describe('parseSessionEventNotification', () => {
  it('解析 schema:session:maxSeq', () => {
    expect(parseSessionEventNotification('tenant_acme:s1:7')).toEqual({ tenantId: 'tenant_acme', sessionId: 's1', maxSeq: 7 })
  })

  it('形状不对时返回 undefined（未知发布者不影响订阅）', () => {
    expect(parseSessionEventNotification('garbage')).toBeUndefined()
    expect(parseSessionEventNotification('a:b')).toBeUndefined()
    expect(parseSessionEventNotification('a:b:notanumber')).toBeUndefined()
    expect(parseSessionEventNotification(':s:1')).toBeUndefined()
  })
})

describe('SessionEventFeed', () => {
  it('收到通知后按完整日志投递一批', async () => {
    const reader = new FakeReader()
    reader.push('t1', 's1', [ev(0), ev(1)])
    const channel = new FakeChannel()
    const batches: number[] = []
    const feed = new SessionEventFeed(reader, channel)
    await feed.start(batch => batches.push(batch.events.length))

    channel.fire('t1:s1:1')
    await settle()
    expect(batches).toEqual([2])
    expect(reader.reads[0]).toEqual({ tenantId: 't1', sessionId: 's1', afterSeq: -1 })
  })

  it('同一会话的第二次通知只投递增量（水位推进）', async () => {
    const reader = new FakeReader()
    reader.push('t1', 's1', [ev(0)])
    const channel = new FakeChannel()
    const seen: number[] = []
    const feed = new SessionEventFeed(reader, channel)
    await feed.start(batch => seen.push(...batch.events.map(e => e.seq)))

    channel.fire('t1:s1:0')
    await settle()
    reader.push('t1', 's1', [ev(1), ev(2)])
    channel.fire('t1:s1:2')
    await settle()

    expect(seen).toEqual([0, 1, 2])
  })

  it('重复与乱序通知都安全：没有新事件时不投递', async () => {
    const reader = new FakeReader()
    reader.push('t1', 's1', [ev(0), ev(1)])
    const channel = new FakeChannel()
    let count = 0
    const feed = new SessionEventFeed(reader, channel)
    await feed.start(() => { count += 1 })

    channel.fire('t1:s1:1')
    channel.fire('t1:s1:1')
    channel.fire('t1:s1:0')
    await settle()

    expect(count).toBe(1)
  })

  it('本副本已投递过的位置不会重复投递（markDelivered 推进水位）', async () => {
    const reader = new FakeReader()
    reader.push('t1', 's1', [ev(0), ev(1), ev(2)])
    const channel = new FakeChannel()
    const seen: number[] = []
    const feed = new SessionEventFeed(reader, channel)
    await feed.start(batch => seen.push(...batch.events.map(e => e.seq)))

    feed.markDelivered('t1', 's1', 1)
    channel.fire('t1:s1:2')
    await settle()

    expect(seen).toEqual([2])
  })

  it('读取失败走 onError，不把订阅打断', async () => {
    const channel = new FakeChannel()
    const failing: SessionEventReader = {
      async readAfter() {
        throw new Error('pg down')
      },
    }
    const errors: string[] = []
    const feed = new SessionEventFeed(failing, channel)
    await feed.start(() => { /* 不该被调用 */ }, (error) => { errors.push((error as Error).message) })

    channel.fire('t1:s1:1')
    await settle()

    expect(errors).toEqual(['pg down'])
  })

  it('stop 之后退订，且重复 start 幂等', async () => {
    const channel = new FakeChannel()
    const feed = new SessionEventFeed(new FakeReader(), channel)
    await feed.start(() => {})
    await feed.start(() => {})
    await feed.stop()
    expect(channel.unsubscribed).toBe(1)
  })
})
