/**
 * Redis Stream event bus behavior: the publisher writes committed batches to the
 * ambient tenant's stream, and the subscriber groups stream entries by session,
 * dedups by seq, and delivers incremental batches to listeners.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { runWithTenant, TenantId } from '@deepseek-ai/dsh-tenant'
import type { Tenant } from '@deepseek-ai/dsh-tenant'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** Controllable Redis double: records xadd, serves queued xread results + scan keys. */
class FakeRedis {
  static instances: FakeRedis[] = []
  xadds: Array<{ key: string; args: string[] }> = []
  scanKeys: string[] = []
  xreadQueue: Array<Array<[string, Array<[string, string[]]>]> | null> = []
  xreadCalls = 0
  scanCalls = 0
  constructor() { FakeRedis.instances.push(this) }
  on(): this { return this }
  duplicate(): this { return this }
  async xadd(key: string, ...args: string[]): Promise<string> {
    this.xadds.push({ key, args })
    return '1-0'
  }
  async scan(): Promise<[string, string[]]> { this.scanCalls++; return ['0', this.scanKeys] }
  async xread(): Promise<Array<[string, Array<[string, string[]]>]> | null> {
    this.xreadCalls++
    return this.xreadQueue.length > 0 ? (this.xreadQueue.shift() as never) : null
  }
  async quit(): Promise<void> {}
}

vi.mock('ioredis', () => ({ default: FakeRedis }))

const { default: SessionEventBusRedis } = await import('../src/index.ts')

const tenant: Tenant = { id: TenantId('t1'), name: 't1', dataRoot: '/d/t1', workspaceRoot: '/w/t1' }
const sid = (id: string): SessionId => id as SessionId
const session = { id: sid('s1') } as Session
const event = (seq: number): SessionEvent => ({ type: 'turn/start', seq, time: seq, data: { turn: 1 } } as SessionEvent)

function entry(seq: number): [string, string[]] {
  return [`${seq}-0`, ['sessionId', 's1', 'seq', String(seq), 'event', JSON.stringify(event(seq))]]
}

async function mount(): Promise<{ ctx: Context; redis: FakeRedis }> {
  const ctx = new Context()
  ctx.provide('tenants', {} as never)
  await ctx.plugin(SessionEventBusRedis, { url: 'redis://fake', blockMs: 5, scanIntervalMs: 5, readCount: 100 })
  return { ctx, redis: FakeRedis.instances.at(-1) as FakeRedis }
}

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('session-event-bus-redis', () => {
  it('publishes a committed batch to the ambient tenant stream', async () => {
    const { ctx, redis } = await mount()
    await runWithTenant(tenant, async () => {
      ctx.emit('session/committed', session, [event(0), event(1)])
    })
    await settle(10)
    expect(redis.xadds.map(x => x.key)).toEqual(['dsh:ev:t1', 'dsh:ev:t1'])
    expect(redis.xadds[0]?.args).toContain('sessionId')
    expect(redis.xadds[0]?.args).toContain('s1')
    expect(redis.xadds[0]?.args).toContain('MAXLEN')
    await ctx.fiber.dispose()
  })

  it('skips publishing without a tenant in scope', async () => {
    const { ctx, redis } = await mount()
    ctx.emit('session/committed', session, [event(0)])
    await settle(10)
    expect(redis.xadds).toEqual([])
    await ctx.fiber.dispose()
  })

  it('delivers stream entries grouped by session and dedups by seq', async () => {
    const { ctx, redis } = await mount()
    redis.scanKeys = ['dsh:ev:t1']
    redis.xreadQueue.push([['dsh:ev:t1', [entry(0), entry(1)]]])
    const batches: Array<{ sessionId: string; seqs: number[] }> = []
    const source = ctx.get('remoteSessionEvents') as { onEvents: (l: (b: never) => void) => () => void }
    const unsubscribe = source.onEvents((batch: { sessionId: SessionId; events: SessionEvent[] }) => {
      batches.push({ sessionId: String(batch.sessionId), seqs: batch.events.map(e => e.seq) })
    })
    await settle(150)
    expect(batches).toEqual([{ sessionId: 's1', seqs: [0, 1] }])

    // A later entry advances the watermark; only the fresh seq is delivered.
    redis.xreadQueue.push([['dsh:ev:t1', [entry(2)]]])
    await settle(150)
    expect(batches).toEqual([{ sessionId: 's1', seqs: [0, 1] }, { sessionId: 's1', seqs: [2] }])
    unsubscribe()
    await ctx.fiber.dispose()
  })
})
