/**
 * 提问通道的数据形态：ask id、结果、待答问题与应答回执。
 * @module @deepseek-ai/dsh-tenant-questions/model
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { Session } from '@deepseek-ai/dsh-session'
import type { TenantId, UserId } from '@deepseek-ai/dsh-tenant'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'

/**
 * Opaque cross-boundary ask id: it pairs one `user-question/asked` with its
 * `user-question/decided` and names the ask on the business surface.
 * Channel-issued (one fresh id per ask), so two asks of one session — or asks of
 * two sessions that reused a caller-provided question id — stay distinguishable.
 */
export type TenantQuestionId = Branded<'TenantQuestionId'>

/**
 * Brand a freshly minted ask id (a plain cast — zero runtime cost).
 * @param id - the uuid to brand.
 * @returns the branded ask id.
 */
export function TenantQuestionId(id: string): TenantQuestionId {
  return id as TenantQuestionId
}

/**
 * How one ask ended. `'timed-out'` is this channel's own configured deadline;
 * the user-questions seam's longer deadline withdraws the ask instead and
 * records `'cancelled'`.
 */
export type TenantQuestionOutcome = 'answered' | 'timed-out' | 'cancelled'

/** One ask the ambient subject may still answer. */
export interface TenantPendingQuestion {
  /** Id the answer must name. */
  readonly id: TenantQuestionId
  /** The session whose waiting tool call the answer wakes. */
  readonly sessionId: Session['id']
  /** The ask exactly as the tool call submitted it. */
  readonly questions: readonly AskUserQuestionItem[]
  /** Epoch milliseconds this ask's answer deadline falls at. */
  readonly expiresAtMs: number
}

/** Acknowledgement of one accepted answer. */
export interface TenantQuestionAnswerReceipt {
  /** The ask that was resolved. */
  readonly questionId: TenantQuestionId
  /** The session whose tool call was woken. */
  readonly sessionId: Session['id']
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * A question was put to the tenant's business plane — log-only record,
     * durable, replayable, never in the model transcript (like `approval/*`;
     * NOT a surface event, carries no `surfaceOp`). `id` pairs it with the
     * `user-question/decided` that resolves it, and `questions` is the ask
     * exactly as the tool call submitted it, so a business subscriber renders
     * the question from this event alone. The model learns the question from its
     * own tool call and the answer from the tool result.
     */
    'user-question/asked': {
      /** Ask id, echoed by the answer and by `user-question/decided`. */
      id: TenantQuestionId
      /** Questions put to the business plane, in submission order. */
      questions: AskUserQuestionItem[]
    }
    /**
     * How a prior `user-question/asked` (same `id`) ended — log-only, durable,
     * never in the model transcript. Appended exactly once, when the outcome is
     * known: `'answered'` carries the accepted answer, `'timed-out'` is this
     * channel's configured deadline, and `'cancelled'` is a withdrawn ask (turn
     * cancellation, or the seam's own longer deadline).
     */
    'user-question/decided': {
      /** Ask id this resolves. */
      id: TenantQuestionId
      /** How the ask ended. */
      outcome: TenantQuestionOutcome
      /** The accepted answer; present exactly when `outcome` is `'answered'`. */
      answer?: AskUserQuestionAnswer
    }
  }
}

/** One ask this process is waiting to answer. */
export interface PendingQuestion {
  /** Ask id: the key of the pending table and the id an answer names. */
  readonly id: TenantQuestionId
  /** Tenant whose business plane may answer. */
  readonly tenant: TenantId
  /** Subject whose business plane may answer. */
  readonly user: UserId
  /** Session the question was asked in: the log the audit pair lands in. */
  readonly session: Session
  /** Questions as the log recorded them. */
  readonly questions: AskUserQuestionItem[]
  /** Epoch milliseconds the answer deadline falls at. */
  readonly expiresAtMs: number
  /** Resolve the waiting tool call. */
  readonly resolve: (answer: AskUserQuestionAnswer) => void
  /**
   * Reject the waiting tool call. The reason is an `Error` in every path this
   * channel decides, and the session log's own thrown value when the resolution
   * append failed — handed on rather than replaced, so the turn learns what the
   * log actually refused.
   */
  readonly reject: (reason?: unknown) => void
  /** Detach this ask's deadline and abort listener; assigned before the ask is registered. */
  release?: () => void
}
