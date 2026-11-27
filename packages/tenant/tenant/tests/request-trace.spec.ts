import { describe, expect, it } from 'vitest'
import type { Message } from '@deepseek-ai/cordis'
import { Context } from '@deepseek-ai/cordis'
import {
  acceptRequestId,
  currentRequestId,
  observeFetchRequest,
  observeRequest,
  REQUEST_ID_HEADER,
  RequestId,
  runWithRequestId,
} from '../src/request-trace.ts'

/** Collect every structured message an exporter sees, in order. */
function spyingLogger(ctx: Context): { messages: Message[]; rendered: () => string[] } {
  const messages: Message[] = []
  ctx.logger.exporter({
    // Level 3 (debug) exports everything the observer can emit.
    levels: { default: 3 },
    export: (message) => { messages.push(message) },
  })
  return { messages, rendered: () => messages.map(message => message.args.join(' ')) }
}

describe('request id scope', () => {
  it('沿用一个形状合法的入站 id', () => {
    expect(acceptRequestId('abc-123')).toBe('abc-123')
    expect(acceptRequestId(['first', 'second'])).toBe('first')
  })

  it('形状不合或没给时新发一个', () => {
    for (const rejected of [undefined, null, '', 'has space', 'line\nbreak', 'x'.repeat(129)]) {
      const minted = acceptRequestId(rejected)
      expect(minted).not.toBe(rejected)
      expect(minted).toMatch(/^[0-9a-f-]{36}$/u)
    }
  })

  it('只在请求执行树内可见，嵌套遮蔽外层', async () => {
    expect(currentRequestId()).toBeUndefined()
    await runWithRequestId(RequestId('outer'), async () => {
      expect(currentRequestId()).toBe('outer')
      await runWithRequestId(RequestId('inner'), async () => {
        expect(currentRequestId()).toBe('inner')
      })
      // 内层退出后恢复外层
      expect(currentRequestId()).toBe('outer')
    })
    expect(currentRequestId()).toBeUndefined()
  })
})

describe('ingress observation', () => {
  it('记下开始行与结束行，结束行带状态、耗时与身份', async () => {
    const ctx = new Context()
    const spy = spyingLogger(ctx)
    const outcome = await observeRequest(
      ctx.logger,
      { surface: 'api', method: 'POST', path: '/api/session.prompt', inboundId: 'caller-id' },
      async (trace) => {
        trace.tenant = 'acme'
        trace.user = 'alice'
        return 'answered'
      },
      () => 200,
    )

    expect(outcome).toBe('answered')
    const lines = spy.rendered()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('request.start req=caller-id surface=api method=POST path=/api/session.prompt')
    expect(lines[0]).not.toContain('tenant=')
    expect(lines[1]).toContain('request.end req=caller-id tenant=acme user=alice surface=api method=POST path=/api/session.prompt status=200')
    expect(lines[1]).toMatch(/durationMs=\d+/u)
    // 状态 200 是 info
    expect(spy.messages.map(message => message.type)).toEqual(['info', 'info'])
  })

  it('失败码写进结束行，没有失败时结束行不带 code', async () => {
    const ctx = new Context()
    const spy = spyingLogger(ctx)
    const answered = async (): Promise<number> => await observeRequest(
      ctx.logger,
      { surface: 'admin', method: 'POST', path: '/admin/tenants.create' },
      async (trace) => {
        trace.code = 'tenant-conflict'
        return 409
      },
      outcome => outcome,
    )

    expect(await answered()).toBe(409)
    const lines = spy.rendered()
    // 409 是 4xx，记 warn
    expect(spy.messages[1]?.type).toBe('warn')
    expect(lines[1]).toContain('status=409 code=tenant-conflict')
  })

  it('状态决定严重级：5xx 记 error，4xx 记 warn', async () => {
    const ctx = new Context()
    const spy = spyingLogger(ctx)
    const status = async (code: number): Promise<void> => {
      await observeRequest(
        ctx.logger,
        { surface: 'files', method: 'GET', path: '/files/user/a' },
        async () => undefined,
        () => code,
      )
    }
    await status(503)
    await status(404)
    await status(204)
    expect(spy.messages.map(message => message.type)).toEqual(['info', 'error', 'info', 'warn', 'info', 'info'])
  })

  it('缺少入站 id 时新发一个，并让它对下游可见', async () => {
    const ctx = new Context()
    const spy = spyingLogger(ctx)
    let seenInside: string | undefined
    await observeRequest(
      ctx.logger,
      { surface: 'admin', method: 'POST', path: '/admin/tenants.list' },
      async (trace) => {
        seenInside = currentRequestId()
        return trace.id
      },
      () => 200,
    )
    expect(seenInside).toBeDefined()
    expect(spy.rendered()[0]).toContain(`req=${String(seenInside)}`)
  })

  it('处理抛出时按 error 记一行并原样重抛', async () => {
    const ctx = new Context()
    const spy = spyingLogger(ctx)
    const boom = new Error('handler exploded\nsecond line')
    await expect(observeRequest(
      ctx.logger,
      { surface: 'api', method: 'GET', path: '/api/events.mux' },
      async () => { throw boom },
      () => 200,
    )).rejects.toBe(boom)

    expect(spy.messages.map(message => message.type)).toEqual(['info', 'error'])
    const settled = spy.rendered()[1]
    expect(settled).toContain('status=failed')
    // 捕获到的异常描述里的换行会破坏一行一条的访问日志
    expect(settled).toContain('Error: handler exploded second line')
    expect(settled).not.toContain('\n')
  })
})

describe('fetch ingress', () => {
  it('从请求头读入站 id，并把本次 id 盖回响应头', async () => {
    const ctx = new Context()
    spyingLogger(ctx)
    const request = new Request('http://dsh.internal/api/session.list', {
      method: 'POST',
      headers: { [REQUEST_ID_HEADER]: 'caller-id' },
    })
    const response = await observeFetchRequest(ctx.logger, 'api', request, async () => Response.json({ ok: true }))
    expect(response.headers.get(REQUEST_ID_HEADER)).toBe('caller-id')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  it('调用方没给 id 时响应头带的是本次新发的那个', async () => {
    const ctx = new Context()
    spyingLogger(ctx)
    const response = await observeFetchRequest(
      ctx.logger,
      'files',
      new Request('http://dsh.internal/files/user/a'),
      async () => new Response(null, { status: 204 }),
    )
    const stamped = response.headers.get(REQUEST_ID_HEADER)
    expect(stamped).toMatch(/^[0-9a-f-]{36}$/u)
    expect(response.status).toBe(204)
    expect(response.body).toBeNull()
  })
})
