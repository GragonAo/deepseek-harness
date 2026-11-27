/**
 * 提问通道的配置形态与它的默认值。
 * @module @deepseek-ai/dsh-tenant-questions/config
 */
/**
 * Milliseconds a question waits for a business answer before the ask rejects
 * with this channel's timeout. Deployment-varying rather than fixed: a deployment
 * whose business plane answers within seconds wants a short wait, while one whose
 * staff answer from a queue wants minutes.
 */
export const DEFAULT_ANSWER_TIMEOUT_MS = 60_000

/**
 * Service configuration.
 *
 * `answerTimeoutMs` must stay below the `user-questions` seam's own
 * `answerTimeoutMs`: reaching the seam's deadline withdraws the ask through the
 * provider's abort signal, so a longer window here would leave the model with the
 * seam's generic no-answer failure instead of this channel's explicit timeout.
 */
export interface Config {
  /** Milliseconds an unanswered question waits before `ask()` rejects with the timeout. */
  answerTimeoutMs?: number
}
