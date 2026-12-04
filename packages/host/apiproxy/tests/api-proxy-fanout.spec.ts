/**
 * The mux/host fan-out's two sharing contracts: one event's render intent is
 * derived once for every subscription (not once per subscriber), and a carrier
 * that enters a session visibility predicate receives only the frames that
 * predicate admits — dropped before queuing, not filtered out of the bytes.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { CallId } from '@deepseek-ai/dsh-llm'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { HostFrame, MuxFrame, RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy, runWithSessionVisibility } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

async function harness(): Promise<{ ctx: Context }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(AgentRegistry)
  return { ctx }
}

/** Drain frames until `count` session/event frames arrived, then abort. */
async function collectEvents(iterable: AsyncIterable<RpcRequest<MuxFrame>>, count: number, abort: AbortController): Promise<MuxFrame[]> {
  const frames: MuxFrame[] = []
  for await (const frame of iterable) {
    frames.push(frame.payload)
    if (frames.filter(f => f.type === 'session/event').length >= count) abort.abort()
  }
  return frames
}

/** Drain host frames until `count` arrived, then abort. */
async function collectHost(iterable: AsyncIterable<RpcRequest<HostFrame>>, count: number, abort: AbortController): Promise<HostFrame[]> {
  const frames: HostFrame[] = []
  for await (const frame of iterable) {
    frames.push(frame.payload)
    if (frames.length >= count) abort.abort()
  }
  return frames
}

describe('mux fan-out sharing', () => {
  it('derives one event view once for every subscription', async () => {
    const { ctx } = await harness()
    let calls = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'counted',
      description: 'counted presenter',
      parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: 'ok' }]),
      presentCall: () => {
        calls += 1
        return { card: 'generic', title: 'counted' }
      },
    }))
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const abortA = new AbortController()
    const abortB = new AbortController()
    const streamA = api.events.mux({ rpcId: RpcId('fan-a'), payload: {} }, abortA.signal)
    const streamB = api.events.mux({ rpcId: RpcId('fan-b'), payload: {} }, abortB.signal)
    const collectedA = collectEvents(streamA, 2, abortA)
    const collectedB = collectEvents(streamB, 2, abortB)

    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', { turn: 1, step: 1, callId: CallId('c-counted'), name: 'counted', arguments: '{}' })

    const framesA = await collectedA
    const framesB = await collectedB
    // Both subscriptions received the call frame with its view…
    for (const frames of [framesA, framesB]) {
      const call = frames.find(f => f.type === 'session/event' && f.event.type === 'tool/call')
      expect(call?.type === 'session/event' && call.view).toEqual({ for: 'call', view: { card: 'generic', title: 'counted' } })
    }
    // …and the presenter ran once for the event, not once per subscriber.
    expect(calls).toBe(1)
  })

  it('delivers only the sessions the ambient visibility admits', async () => {
    const { ctx } = await harness()
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const mine = ctx.sessions.create('session-mine' as SessionId)
    ctx.sessions.create('session-theirs' as SessionId)
    const abort = new AbortController()
    const stream = runWithSessionVisibility(
      sessionId => sessionId === 'session-mine',
      () => api.events.mux({ rpcId: RpcId('fan-vis'), payload: {} }, abort.signal),
    )
    const collected = collectEvents(stream, 1, abort)

    mine.append('turn/start', { turn: 1 })
    ctx.sessions.get(sid('session-theirs'))?.append('turn/start', { turn: 1 })

    const frames = await collected
    // The baseline subscribed only the admitted session…
    const subscribed = frames.filter(f => f.type === 'session/subscribed')
    expect(subscribed.map(f => f.type === 'session/subscribed' && f.sessionId)).toEqual(['session-mine'])
    // …and the foreign session's event never arrived.
    expect(frames.some(f => 'sessionId' in f && f.sessionId === 'session-theirs')).toBe(false)
    expect(frames.some(f => f.type === 'session/event' && f.sessionId === 'session-mine')).toBe(true)
  })
})

describe('host fan-out visibility', () => {
  it('scopes session-added/removed frames to the ambient visibility', async () => {
    const { ctx } = await harness()
    // The host stream reads the workspace registry at open; a minimal stub is
    // enough for the session-scoped frames this test owns.
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], get: () => undefined } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const abort = new AbortController()
    const stream = runWithSessionVisibility(
      sessionId => sessionId === 'session-mine',
      () => api.events.host({ rpcId: RpcId('host-vis'), payload: {} }, abort.signal),
    )
    const collected = collectHost(stream, 2, abort)

    let mine: Session | undefined
    let theirs: Session | undefined
    const fiberMine = await ctx.plugin(Object.assign((inner: Context) => {
      mine = inner.sessions.create('session-mine' as SessionId)
    }, { inject: ['sessions'] }))
    const fiberTheirs = await ctx.plugin(Object.assign((inner: Context) => {
      theirs = inner.sessions.create('session-theirs' as SessionId)
    }, { inject: ['sessions'] }))
    expect(mine).toBeDefined()
    expect(theirs).toBeDefined()
    // The foreign session's birth and death are not this principal's facts.
    await fiberTheirs.dispose()
    await fiberMine.dispose()

    const frames = await collected
    expect(frames.map(f => f.type)).toEqual(['host/session-added', 'host/session-removed'])
    expect(frames.every(f => 'sessionId' in f && f.sessionId === 'session-mine')).toBe(true)
  })
})
