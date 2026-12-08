/**
 * Idle-agent eviction: a live agent idle past the budget is disposed (its handle
 * torn down, the agent unregistered) so its session log frees; a running agent is
 * never evicted. The next prompt resumes the evicted identity from persistence.
 */

import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type AgentFactory } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { currentTenant, currentUser, runWithTenant, runWithUser, TenantId, UserId, type Tenant } from '@deepseek-ai/dsh-tenant'
import { RpcId, type RpcRequest } from '../src/api/rpc.ts'
import { createApiProxy } from '../src/api-proxy.ts'
import { describe, expect, it } from 'vitest'

let nextRpc = 0
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`evict-${String(nextRpc++)}`), payload }
}

function stubAgent(session: Session, status: 'idle' | 'running'): Agent {
  return { id: session.id, session, status } as unknown as Agent
}

async function harness(defaults: Record<string, unknown>, status: 'idle' | 'running' = 'idle') {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-evict-')))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  ctx.provide('sessionPersistence', { isDeleted: () => false, list: () => Promise.resolve([]), delete: async () => {} } as never)
  ctx.provide('workspaceRegistry', { forgetSession: async () => {}, archivedSessionIds: [], ensureLoaded: async () => {} } as never)
  let disposed = 0
  const factory: AgentFactory = {
    async createAgent(_ownerCtx, options) {
      const session = ctx.sessions.create(options.sessionId, options.meta === undefined ? {} : { meta: options.meta })
      const agent = stubAgent(session, status)
      const agentCtx = ctx.extend({ agent })
      ;(agent as { ctx?: Context }).ctx = agentCtx
      await options.setup?.(agentCtx)
      const unregister = ctx.agents.register(agent)
      return { agent, dispose: () => { disposed++; unregister(); return Promise.resolve() } }
    },
    async resume() { throw new Error('no persisted sessions in this harness') },
  }
  ctx.agents.setFactory(factory)
  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd,
    ...defaults,
  })
  return { api, ctx, disposed: () => disposed }
}

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('idle-agent eviction', () => {
  it('disposes an agent idle past the budget', async () => {
    const { api, ctx, disposed } = await harness({ agentIdleTimeoutMs: 20, agentReapIntervalMs: 5 })
    await api.sessions.create(request({ sessionId: SessionId('s1') }))
    expect(ctx.agents.get(SessionId('s1'))).toBeDefined()
    await settle(80)
    expect(disposed()).toBe(1)
    expect(ctx.agents.get(SessionId('s1'))).toBeUndefined()
  })

  it('never evicts a running agent', async () => {
    const { api, ctx, disposed } = await harness({ agentIdleTimeoutMs: 20, agentReapIntervalMs: 5 }, 'running')
    await api.sessions.create(request({ sessionId: SessionId('s2') }))
    await settle(80)
    expect(disposed()).toBe(0)
    expect(ctx.agents.get(SessionId('s2'))).toBeDefined()
  })

  it('does not evict when the idle budget is disabled', async () => {
    const { api, ctx, disposed } = await harness({ agentIdleTimeoutMs: 0, agentReapIntervalMs: 5 })
    await api.sessions.create(request({ sessionId: SessionId('s3') }))
    await settle(60)
    expect(disposed()).toBe(0)
    expect(ctx.agents.get(SessionId('s3'))).toBeDefined()
  })

  it('re-enters the captured tenant/user authority when evicting an idle agent', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-evict-scope-')))
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    ctx.provide('sessionPersistence', { isDeleted: () => false, list: () => Promise.resolve([]), delete: async () => {} } as never)
    ctx.provide('workspaceRegistry', { forgetSession: async () => {}, archivedSessionIds: [], ensureLoaded: async () => {} } as never)
    // The reaper disposes outside any request scope; record the authority active inside dispose.
    let seenTenant: string | undefined
    let seenUser: string | undefined
    const factory: AgentFactory = {
      async createAgent(_ownerCtx, options) {
        const session = ctx.sessions.create(options.sessionId, options.meta === undefined ? {} : { meta: options.meta })
        const agent = stubAgent(session, 'idle')
        const agentCtx = ctx.extend({ agent })
        ;(agent as { ctx?: Context }).ctx = agentCtx
        await options.setup?.(agentCtx)
        const unregister = ctx.agents.register(agent)
        return {
          agent,
          dispose: () => { seenTenant = currentTenant()?.id; seenUser = currentUser(); unregister(); return Promise.resolve() },
        }
      },
      async resume() { throw new Error('no persisted sessions in this harness') },
    }
    ctx.agents.setFactory(factory)
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
      cwd,
      agentIdleTimeoutMs: 20,
      agentReapIntervalMs: 5,
    })
    const tenant: Tenant = { id: TenantId('acme'), name: 'acme', dataRoot: cwd, workspaceRoot: cwd }
    const user = UserId('investigator-1')

    try {
      // Create inside the request authority so the gateway captures it for the later eviction.
      await runWithTenant(tenant, () => runWithUser(user, () => api.sessions.create(request({ sessionId: SessionId('scoped') }))))
      expect(ctx.agents.get(SessionId('scoped'))).toBeDefined()
      await settle(80)
      expect(ctx.agents.get(SessionId('scoped'))).toBeUndefined()
      // Teardown ran under the session's own authority, not the absent ambient request scope.
      expect(seenTenant).toBe('acme')
      expect(seenUser).toBe('investigator-1')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('disposes the gateway handle when deleting an idle session, even with eviction disabled', async () => {
    const { api, ctx, disposed } = await harness({ agentIdleTimeoutMs: 0, agentReapIntervalMs: 5 })
    await api.sessions.create(request({ sessionId: SessionId('del') }))
    expect(ctx.agents.get(SessionId('del'))).toBeDefined()
    expect(disposed()).toBe(0)

    const res = await api.sessions.delete(request({ sessionId: SessionId('del') }))
    expect(res.result).toEqual({ ok: true, value: { deleted: true } })
    // Eviction is disabled, so this disposal is the delete path reclaiming the live handle,
    // not the reaper — the deleted session leaves no orphaned Session behind.
    expect(disposed()).toBe(1)
    expect(ctx.agents.get(SessionId('del'))).toBeUndefined()
  })
})
