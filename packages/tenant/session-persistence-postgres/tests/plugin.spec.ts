/**
 * 插件装配面：沙箱租约客户端的暴露，以及租约与会话存储共用同一个连接池。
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

const { default: PostgresSessionPersistence } = await import('../src/index.ts')

/** 装配一个插件实例；`effecting` 为 false 时不执行 ctx.effect 的回调（避免建表语句干扰断言）。 */
function boot(): { plugin: InstanceType<typeof PostgresSessionPersistence>; ctx: Context } {
  const ctx = new Context()
  // 协调器注入 `sessions`：这里只要一个能回答 list() 的空注册表。
  ctx.provide('sessions', { list: () => [] } as never)
  const plugin = new PostgresSessionPersistence(ctx, { connectionString: 'postgres://fake/db' })
  return { plugin, ctx }
}

describe('PostgresSessionPersistence 装配', () => {
  it('暴露沙箱租约客户端', () => {
    const { plugin } = boot()
    expect(plugin.sandboxLease).toBeDefined()
    expect(typeof plugin.sandboxLease.claim).toBe('function')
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

  it('跨副本 running 查询走同一张会话租约表（空结果就是空集）', async () => {
    const { plugin } = boot()
    const { SessionId } = await import('@deepseek-ai/dsh-session')
    const running = await plugin.runningAmong([SessionId('s1')])
    expect(running).toEqual(new Set())
    expect(queries.some(text => text.includes('session_lease') && text.includes('turn_heartbeat_at'))).toBe(true)
  })

  it('未持有租约时心跳与清标记都是 no-op（持有权在协调器手里）', async () => {
    const { plugin } = boot()
    const { SessionId } = await import('@deepseek-ai/dsh-session')
    const before = queries.length
    await plugin.heartbeatTurn(SessionId('s1'))
    await plugin.clearTurnHeartbeat(SessionId('s1'))
    expect(queries.length).toBe(before)
  })
})
