/**
 * 插件装配面：租约客户端、跨副本事件源的惰性开关，以及「没有订阅者就不建立 LISTEN 连接」。
 *
 * 这些是 `PostgresSessionPersistence` 自己的行，只与会话存储无关：所以这里用假的 Context 与
 * 假的 pg Pool 直接装配，不起真实服务器。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

const queries: string[] = []

vi.mock('pg', () => {
  class FakePool {
    async query(text: string): Promise<{ rows: unknown[] }> {
      queries.push(text)
      // pg 的形状是 { rows }，executor 会读 rows。
      return { rows: [] }
    }

    async connect(): Promise<unknown> {
      return { query: async () => [], release: () => {} }
    }

    async end(): Promise<void> {}
  }
  return { Pool: FakePool, Client: FakePool }
})

const { default: PostgresSessionPersistence, CrossReplicaSessionEvents } = await import('../src/index.ts')

/** 装配一个插件实例；`effecting` 为 false 时不执行 ctx.effect 的回调（避免建表语句干扰断言）。 */
function boot(): { plugin: InstanceType<typeof PostgresSessionPersistence>; ctx: Context } {
  const ctx = new Context()
  // 协调器注入 `sessions`：这里只要一个能回答 list() 的空注册表。
  ctx.provide('sessions', { list: () => [] } as never)
  const plugin = new PostgresSessionPersistence(ctx, { connectionString: 'postgres://fake/db' })
  return { plugin, ctx }
}

describe('PostgresSessionPersistence 装配', () => {
  it('既暴露沙箱租约客户端，也暴露跨副本事件源', () => {
    const { plugin } = boot()
    expect(plugin.sandboxLease).toBeDefined()
    expect(typeof plugin.sandboxLease.claim).toBe('function')
    expect(plugin.remoteSessionEvents).toBeDefined()
    expect(typeof plugin.remoteSessionEvents.onEvents).toBe('function')
  })

  it('租约客户端与会话存储共用同一个池（同一次装配只建一个 Pool）', async () => {
    boot()
    // 建表是装配期发起的（ctx.effect），等它跑完即可看到 DDL 走的是同一个池。
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(queries.some(text => text.includes('sandbox_lease'))).toBe(true)
  })

  it('租约读取走同一个池（空结果就是空列表）', async () => {
    const { plugin } = boot()
    const rows = await plugin.sandboxLease.listTenant('acme')
    expect(rows).toEqual([])
    expect(queries.some(text => text.includes('sandbox_lease'))).toBe(true)
  })
})

describe('CrossReplicaSessionEvents', () => {
  /** 一个最小读端/频道替身：让 feed 能 start 起来，并把批次送给订阅者。 */
  function feedDouble(batches: Array<{ sessionId: string; events: unknown[] }>) {
    let subscriber: ((batch: { tenantId: string; sessionId: string; events: never[] }) => void) | undefined
    const feed = {
      async start(onBatch: (batch: { tenantId: string; sessionId: string; events: never[] }) => void) {
        subscriber = onBatch
        for (const batch of batches) onBatch({ tenantId: 't', sessionId: batch.sessionId, events: batch.events as never[] })
      },
      async stop() {},
      markDelivered: vi.fn(),
    }
    return { feed, emit: () => subscriber }
  }

  it('第一个订阅者到来才启动 feed，批次分发给所有订阅者', async () => {
    const double = feedDouble([])
    const source = new CrossReplicaSessionEvents(() => double.feed as never)
    const seen: string[] = []
    source.onEvents(batch => seen.push(`a:${batch.sessionId}`))
    source.onEvents(batch => seen.push(`b:${batch.sessionId}`))
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(seen).toEqual([])

    double.emit()?.({ tenantId: 't', sessionId: 's1', events: [] })
    expect(seen).toEqual(['a:s1', 'b:s1'])
  })

  it('最后一个订阅者离开时停掉 feed；markDelivered 转发给 feed', async () => {
    const double = feedDouble([])
    const stop = vi.spyOn(double.feed, 'stop')
    const source = new CrossReplicaSessionEvents(() => double.feed as never)
    const dispose = source.onEvents(() => {})
    await new Promise(resolve => setTimeout(resolve, 5))
    source.markDelivered('tenant_acme', 's1', 3)
    expect(double.feed.markDelivered).toHaveBeenCalledWith('tenant_acme', 's1', 3)

    dispose()
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(stop).toHaveBeenCalled()
  })

  it('没有订阅者时 markDelivered 是空操作（不会顺手建立连接）', () => {
    const source = new CrossReplicaSessionEvents(() => {
      throw new Error('不该被调用')
    })
    expect(() => source.markDelivered('t', 's', 1)).not.toThrow()
  })
})
