import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as AgentErrors from '../src/agent-errors.ts'

/** 收下 error 级日志的假 logger；插件只用到 `error`。 */
interface Captured {
  readonly type: string
  readonly message: string
}

/**
 * 挂一个只记 error 的 logger，返回插件注册在 `agent/error` 上的监听器。
 * @param errors - 收到的行。
 * @returns 上下文与触发事件用的发射器。
 */
function harness(errors: Captured[]): { ctx: Context; emitError: (payload: unknown) => void } {
  const ctx = new Context()
  ctx.logger.error = ((format: unknown, ...param: unknown[]): void => {
    // cordis 的格式串把 %s/%d 依次替换成参数，这里只关心拼出来的那一行。
    let rendered = String(format)
    for (const value of param) rendered = rendered.replace(/%[sd]/, String(value))
    errors.push({ type: 'error', message: rendered })
  }) as typeof ctx.logger.error
  let listener: ((payload: unknown) => void) | undefined
  ctx.on = ((event: string, handler: (payload: unknown) => void) => {
    if (event === 'agent/error') listener = handler
    return () => {}
  }) as typeof ctx.on
  AgentErrors.apply(ctx)
  return {
    ctx,
    emitError: (payload) => {
      if (listener === undefined) throw new Error('agent/error listener was not registered')
      listener(payload)
    },
  }
}

describe('tenant-app agent error log', () => {
  it('把一次智能体失败记成一条 error 日志，带会话、回合、步骤与原因', () => {
    const errors: Captured[] = []
    const { emitError } = harness(errors)
    emitError({
      agent: { session: { id: 'session-7' } },
      turn: 3,
      step: 2,
      error: new TypeError('tool exploded'),
    })

    expect(errors).toHaveLength(1)
    expect(errors[0]?.type).toBe('error')
    expect(errors[0]?.message).toBe('agent error: session=session-7 turn=3 step=2 error=TypeError: tool exploded')
  })

  it('把多行原因折成一行，接收侧按 key=value 取值不会被打断', () => {
    const errors: Captured[] = []
    const { emitError } = harness(errors)
    emitError({
      agent: { session: { id: 'session-8' } },
      turn: 1,
      step: 1,
      error: new Error('first line\nsecond line'),
    })

    expect(errors[0]?.message).toContain('error=Error: first line second line')
    expect(errors[0]?.message).not.toContain('\n')
  })

  it('非 Error 的抛出值也照样记下来', () => {
    const errors: Captured[] = []
    const { emitError } = harness(errors)
    emitError({ agent: { session: { id: 'session-9' } }, turn: 0, step: 0, error: 'plain string' })

    expect(errors[0]?.message).toContain('error=plain string')
  })
})
