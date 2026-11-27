/**
 * 智能体循环的失败在日志里留下一条。
 *
 * 模型调用失败、回合被拒、工具超时都从 `agent/error` 这条总线事件出来。会话日志本来会记下它们，
 * 但会话日志不是运维读的那条流；而在此之前，一个失败的回合只有在遥测开着（`telemetry.mode: OTLP`）
 * 时才有痕迹，而遥测默认是关的——于是「模型那一步失败了」这件事在默认部署里完全不可见。
 *
 * @module @deepseek-ai/dsh-tenant-app/agent-errors
 */

import type { Context } from '@deepseek-ai/cordis'

/** 插件名。 */
export const name = 'tenant-agent-errors'

/**
 * 把每次智能体失败记成一条 error 日志。
 *
 * 一行一条、字段固定，换行折成空格，因此接收侧按 `key=value` 取值不会被多行日志打断。
 * @param ctx - 组合上下文。
 */
export function apply(ctx: Context): void {
  ctx.on('agent/error', ({ agent, turn, step, error }) => {
    const described = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    ctx.logger.error(
      'agent error: session=%s turn=%d step=%d error=%s',
      String(agent.session.id),
      turn,
      step,
      described.replace(/[\r\n]+/gu, ' '),
    )
  })
}
