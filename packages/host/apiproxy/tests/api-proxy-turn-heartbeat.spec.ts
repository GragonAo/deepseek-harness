/**
 * Turn lease heartbeat wiring: while an agent runs, the host refreshes the
 * persistence layer's cross-replica "turn running" record immediately and on a
 * timer; at turn end it clears the record; a disposed session stops beating.
 * The record is what lets any replica answer session.list's `running` for a
 * session it does not hold — including through quiet tool windows.
 */

import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type AgentFactory } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { RpcId, type RpcRequest } from '../src/api/rpc.ts'
import { createApiProxy } from '../src/api-proxy.ts'

let nextRpc = 0
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`hb-${String(nextRpc++)}`), payload }
}

function stubAgent(session: Session, status: 'idle' | 'running'): Agent {
  return { id: session.id, session, status } as unknown as Agent
}

async function harness() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-hb-')))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  const heartbeats: string[] = []
  const clears: string[] = []
  ctx.provide('sessionPersistence', {
    isDeleted: () => false,
    list: () => Promise.resolve([]),
    delete: async () => {},
    heartbeatTurn: async (id: SessionId) => { heartbeats.push(String(id)) },
    clearTurnHeartbeat: async (id: SessionId) => { clears.push(String(id)) },
  } as never)
  ctx.provide('workspaceRegistry', { forgetSession: async () => {}, archivedSessionIds: [], ensureLoaded: async () => {} } as never)
  const factory: AgentFactory = {
    async createAgent(_ownerCtx, options) {
      const session = ctx.sessions.create(options.sessionId, options.meta === undefined ? {} : { meta: options.meta })
      const agent = stubAgent(session, 'idle')
      const agentCtx = ctx.extend({ agent })
      ;(agent as { ctx?: Context }).ctx = agentCtx
      await options.setup?.(agentCtx)
      const unregister = ctx.agents.register(agent)
      return { agent, dispose: () => { unregister(); return Promise.resolve() } }
    },
    async resume() { throw new Error('no persisted sessions in this harness') },
  }
  ctx.agents.setFactory(factory)
  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd,
  })
  return { api, ctx, heartbeats, clears }
}

/** Emit one agent/status transition the way the agent loop does (agent-scoped, rides up to the root). */
function status(ctx: Context, id: SessionId, status: 'idle' | 'running'): void {
  const agent = ctx.agents.get(id)!
  const agentCtx = (agent as { ctx?: Context }).ctx!
  agentCtx.emit('agent/status', { agent, status })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('turn lease heartbeat', () => {
  it('running marks immediately and keeps beating on the timer; idle clears and stops', async () => {
    vi.useFakeTimers()
    const { api, ctx, heartbeats, clears } = await harness()
    await api.sessions.create(request({ sessionId: SessionId('s1') }))
    status(ctx, SessionId('s1'), 'running')
    expect(heartbeats).toEqual(['s1'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(heartbeats).toEqual(['s1', 's1'])
    status(ctx, SessionId('s1'), 'idle')
    expect(clears).toEqual(['s1'])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(heartbeats).toEqual(['s1', 's1'])
  })

  it('a disposed session stops beating even without an idle transition', async () => {
    vi.useFakeTimers()
    const { api, ctx, heartbeats } = await harness()
    await api.sessions.create(request({ sessionId: SessionId('s2') }))
    status(ctx, SessionId('s2'), 'running')
    expect(heartbeats).toEqual(['s2'])
    const agent = ctx.agents.get(SessionId('s2'))!
    const agentCtx = (agent as { ctx?: Context }).ctx!
    agentCtx.emit('session/disposed', agent.session)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(heartbeats).toEqual(['s2'])
  })

  it('heartbeat failures are logged, not thrown into the event path', async () => {
    vi.useFakeTimers()
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-hb-fail-')))
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    ctx.provide('sessionPersistence', {
      isDeleted: () => false,
      list: () => Promise.resolve([]),
      delete: async () => {},
      heartbeatTurn: async () => { throw new Error('db down') },
      clearTurnHeartbeat: async () => { throw new Error('db down') },
    } as never)
    ctx.provide('workspaceRegistry', { forgetSession: async () => {}, archivedSessionIds: [], ensureLoaded: async () => {} } as never)
    const factory: AgentFactory = {
      async createAgent(_ownerCtx, options) {
        const session = ctx.sessions.create(options.sessionId, {})
        const agent = stubAgent(session, 'idle')
        const agentCtx = ctx.extend({ agent })
        ;(agent as { ctx?: Context }).ctx = agentCtx
        const unregister = ctx.agents.register(agent)
        return { agent, dispose: () => { unregister(); return Promise.resolve() } }
      },
      async resume() { throw new Error('no persisted sessions in this harness') },
    }
    ctx.agents.setFactory(factory)
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
      cwd,
    })
    await api.sessions.create(request({ sessionId: SessionId('s3') }))
    status(ctx, SessionId('s3'), 'running')
    status(ctx, SessionId('s3'), 'idle')
    await vi.advanceTimersByTimeAsync(10_000)
    // Reaching here without an unhandled rejection is the assertion: the warn path swallowed both.
    expect(ctx.agents.get(SessionId('s3'))).toBeDefined()
  })
})
