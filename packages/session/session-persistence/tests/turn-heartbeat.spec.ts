/**
 * 轮次心跳：写路径之外的静默窗口（长工具调用）里，持有副本也要把租约与「轮次进行中」
 * 标记续活，任何副本才能从库里答出 session.list 的 running。这里断言协调器的心跳接缝：
 * 只有确实持有租约才刷新；写入权被接管时与写路径续约同样放弃本地状态。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { PersistenceCoordinator } from '../src/index.ts'
import type { LiveSessionLeasePort, PersistenceBackend } from '../src/coordinator.ts'

const sid = (id: string): SessionId => id as SessionId

/** 协调器内部容器的测试视图（与 persistence.spec.ts 的 CoordinatorInternals 同一做法）。 */
interface CoordinatorInternals {
  leaseHeld: Map<SessionId, { generation: number; renewedAt: number }>
  states: Map<SessionId, unknown>
}

/** 租约端口替身：mocks 是独立的 vi.fn 常量，断言直接引用它们（不取对象上的未绑定方法）。 */
function fakePort(overrides: Partial<LiveSessionLeasePort> = {}) {
  const mocks = {
    claim: vi.fn(async () => ({ generation: 1 })),
    renew: vi.fn(async () => true),
    release: vi.fn(async () => true),
    peek: vi.fn(async () => undefined),
    renewTurn: vi.fn(async () => true),
    clearTurn: vi.fn(async () => true),
  }
  const port: LiveSessionLeasePort = { ...mocks, ...overrides }
  return { port, mocks }
}

async function makeCoordinator(port?: LiveSessionLeasePort): Promise<{
  coordinator: PersistenceCoordinator<never>
  internals: CoordinatorInternals
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const coordinator = new PersistenceCoordinator<never>(ctx, {} as PersistenceBackend<never>, {
    preparedSessionCacheSize: 4,
    writeBatchMaxDelayMs: 5,
    ...port === undefined ? {} : { liveLease: port, ownerPod: 'host-a' },
  })
  return { coordinator, internals: coordinator as unknown as CoordinatorInternals }
}

describe('PersistenceCoordinator.heartbeatTurn', () => {
  it('没有租约端口时是 no-op（单副本部署）', async () => {
    const { coordinator } = await makeCoordinator()
    await expect(coordinator.heartbeatTurn(sid('s1'))).resolves.toBeUndefined()
  })

  it('端口不支持轮次活性时是 no-op', async () => {
    const { port, mocks } = fakePort()
    const { renewTurn: _unsupported, ...withoutTurn } = port
    const { coordinator, internals } = await makeCoordinator(withoutTurn)
    internals.leaseHeld.set(sid('s1'), { generation: 2, renewedAt: 0 })
    await coordinator.heartbeatTurn(sid('s1'))
    expect(mocks.renew).not.toHaveBeenCalled()
  })

  it('未持有租约时先认领再续约（新建会话首轮不经冷加载认领）', async () => {
    const { port, mocks } = fakePort()
    const { coordinator, internals } = await makeCoordinator(port)
    await coordinator.heartbeatTurn(sid('s1'))
    expect(mocks.claim).toHaveBeenCalledWith('s1', 'host-a')
    expect(mocks.renewTurn).toHaveBeenCalledWith('s1', 'host-a', 1)
    expect(internals.leaseHeld.get(sid('s1'))?.generation).toBe(1)
  })

  it('认领失败（别的副本持有活租约）是 no-op', async () => {
    const claim = vi.fn(async () => undefined)
    const { port, mocks } = fakePort({ claim })
    const { coordinator } = await makeCoordinator(port)
    await coordinator.heartbeatTurn(sid('s1'))
    expect(mocks.renewTurn).not.toHaveBeenCalled()
  })

  it('持有租约时按持有者与代数刷新轮次标记', async () => {
    const { port, mocks } = fakePort()
    const { coordinator, internals } = await makeCoordinator(port)
    internals.leaseHeld.set(sid('s1'), { generation: 3, renewedAt: 0 })
    await coordinator.heartbeatTurn(sid('s1'))
    expect(mocks.renewTurn).toHaveBeenCalledWith('s1', 'host-a', 3)
  })

  it('续约失败（写入权被接管）放弃本地状态，后续心跳不再刷新', async () => {
    const renewTurn = vi.fn(async () => false)
    const claim = vi.fn(async () => undefined)
    const { port } = fakePort({ renewTurn, claim })
    const { coordinator, internals } = await makeCoordinator(port)
    internals.leaseHeld.set(sid('s1'), { generation: 3, renewedAt: 0 })
    internals.states.set(sid('s1'), {})
    await coordinator.heartbeatTurn(sid('s1'))
    expect(internals.leaseHeld.has(sid('s1'))).toBe(false)
    expect(internals.states.has(sid('s1'))).toBe(false)
    await coordinator.heartbeatTurn(sid('s1'))
    expect(renewTurn).toHaveBeenCalledTimes(1)
  })
})

describe('PersistenceCoordinator.clearTurnHeartbeat', () => {
  it('没有端口或端口不支持时是 no-op', async () => {
    const bare = await makeCoordinator()
    await expect(bare.coordinator.clearTurnHeartbeat(sid('s1'))).resolves.toBeUndefined()
    const { port, mocks } = fakePort()
    const { clearTurn: _unsupported, ...withoutTurn } = port
    const { coordinator, internals } = await makeCoordinator(withoutTurn)
    internals.leaseHeld.set(sid('s1'), { generation: 2, renewedAt: 0 })
    await coordinator.clearTurnHeartbeat(sid('s1'))
    expect(mocks.release).not.toHaveBeenCalled()
  })

  it('未持有租约不清标记', async () => {
    const { port, mocks } = fakePort()
    const { coordinator } = await makeCoordinator(port)
    await coordinator.clearTurnHeartbeat(sid('s1'))
    expect(mocks.clearTurn).not.toHaveBeenCalled()
  })

  it('持有租约时清标记但保留租约（写入权不变）', async () => {
    const { port, mocks } = fakePort()
    const { coordinator, internals } = await makeCoordinator(port)
    internals.leaseHeld.set(sid('s1'), { generation: 3, renewedAt: 0 })
    await coordinator.clearTurnHeartbeat(sid('s1'))
    expect(mocks.clearTurn).toHaveBeenCalledWith('s1', 'host-a', 3)
    expect(mocks.release).not.toHaveBeenCalled()
    expect(internals.leaseHeld.has(sid('s1'))).toBe(true)
  })
})
