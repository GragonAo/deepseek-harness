/**
 * Tenant question channel (`ctx.tenantQuestions`): the multi-tenant
 * implementation of the user-questions seam. A question asked inside a session
 * is recorded as a `user-question/asked` event and held as a pending ask in this
 * process; the business plane reads the question from the session log (the
 * `session/event` frame of the existing `events.mux` stream, or
 * `POST /api/tenantQuestion.list`) and answers it through
 * `POST /api/tenantQuestion.answer`, which wakes the tool call that asked.
 *
 * The session log is the durable record of what was asked and how it ended; the
 * pending table only answers, so an answer is accepted while the ask waits in
 * this process and nowhere else.
 *
 * @module @deepseek-ai/dsh-tenant-questions
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { currentTenant, currentUser, requireTenant, requireUser } from '@deepseek-ai/dsh-tenant'
import type {
  AskUserQuestionAnswer, AskUserQuestionRequest, UserQuestionProvider,
} from '@deepseek-ai/dsh-user-questions'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import type { Config } from './config.ts'
import { DEFAULT_ANSWER_TIMEOUT_MS } from './config.ts'
import type { PendingQuestion, TenantQuestionAnswerReceipt, TenantPendingQuestion } from './model.ts'
import { TenantQuestionId } from './model.ts'
import type { TenantQuestionOutcome } from './model.ts'
import { answerPayloadSchema, toAnswer } from './schema.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tenantQuestions: TenantQuestionService
  }
}
/**
 * One business-plane method's call into {@link TenantQuestionService}: the
 * carrier answers the method's wire name with `questions` under the authority of
 * the request it is serving, and its return value becomes the response `value`.
 */
export type TenantQuestionMethod = (questions: TenantQuestionService, payload: unknown) => Promise<unknown>

/**
 * The business-plane methods this channel answers, keyed by their wire name:
 * `POST /api/<name>` with the surface's own client-request envelope, one entry
 * per operation, pairing the name with the `ctx.tenantQuestions` call it makes.
 *
 * The tenant business surface otherwise serves the shared gateway's method map,
 * which is closed and identical in every deployment, so a method that exists only
 * under multi-tenancy names itself here and the carrier answers it before
 * delegating.
 */
export const TENANT_QUESTION_METHODS: ReadonlyMap<string, TenantQuestionMethod> =
  new Map<string, TenantQuestionMethod>([
    ['tenantQuestion.list', async questions => questions.list()],
    ['tenantQuestion.answer', async (questions, payload) => await questions.answer(payload)],
  ])

/**
 * Tenant question channel: the user-questions provider a multi-tenant deployment
 * mounts, plus the business-plane methods that answer it.
 *
 * It owns one ask's whole lifecycle: this service appends the audit pair, holds
 * the pending ask, and settles it — the first of answer, deadline, abort, or
 * disposal to claim an ask wins, and every other path then finds no ask.
 */
export class TenantQuestionService extends Service {
  static inject = ['userQuestions']
  static Config: z<Config> = z.object({
    answerTimeoutMs: z.natural().min(1).default(DEFAULT_ANSWER_TIMEOUT_MS),
  })

  private readonly answerTimeoutMs: number
  private readonly pending = new Map<TenantQuestionId, PendingQuestion>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'tenantQuestions')
    this.answerTimeoutMs = config.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS
    ctx.effect(
      () => ctx.userQuestions.registerProvider({ ask: request => this.ask(request) } satisfies UserQuestionProvider),
      'tenantQuestions.registerProvider()',
    )
    // Disposal reaches quiescence: no answer can arrive for an ask whose channel
    // is gone, so every waiting tool call is released instead of holding its turn
    // until the deadline.
    ctx.effect(() => () => {
      for (const pending of [...this.pending.values()]) this.abandon(pending)
    }, 'tenantQuestions: settle pending asks on disposal')
  }

  /**
   * The asks the ambient subject may still answer, oldest first.
   *
   * Wire method `tenantQuestion.list`: `POST /api/tenantQuestion.list` with an
   * empty payload. It is the recovery path for a business subscriber that missed
   * the `user-question/asked` event — the durable record of what was asked is the
   * session log, not this table.
   *
   * @returns one view per live ask of the ambient (tenant, subject); questions a
   *   different subject owns are never listed.
   * @throws {TenantError} `NO_TENANT_IN_SCOPE` or `NO_USER_IN_SCOPE` outside a
   *   request that proved both (the carrier enters both before calling this).
   */
  list(): TenantPendingQuestion[] {
    const tenant = requireTenant()
    const user = requireUser()
    return [...this.pending.values()]
      .filter(pending => pending.tenant === tenant.id && pending.user === user)
      .map(pending => ({
        id: pending.id,
        sessionId: pending.session.id,
        questions: pending.questions,
        expiresAtMs: pending.expiresAtMs,
      }))
  }

  /**
   * Accept one answer and wake the tool call that asked.
   *
   * Wire method `tenantQuestion.answer`: `POST /api/tenantQuestion.answer` with
   * the payload `{ sessionId, questionId, answer }`, where `answer` is
   * `{ answers: [{ id, selected, custom? }] }` carrying one item per question of
   * that ask. The payload is accepted only when it names an ask still waiting for
   * the ambient (tenant, subject) in that same session, and when every item
   * answers one of that ask's questions with labels the question itself offered —
   * so a stale id, another subject's question, or another session's ask cannot be
   * answered here.
   *
   * @param payload - the request payload, unvalidated: which answers are
   *   acceptable depends on the ambient subject's live asks, so the schema is
   *   built per call rather than declared.
   * @returns the ask that was resolved and the session whose tool call it woke.
   * @throws {ZodError} when the payload names no answerable ask, or its answer
   *   does not answer that ask (the carrier answers `bad-request` with the
   *   issues).
   * @throws when the `user-question/decided` append fails: an answer is reported
   *   accepted only once its resolution is logged.
   */
  async answer(payload: unknown): Promise<TenantQuestionAnswerReceipt> {
    const tenant = requireTenant()
    const user = requireUser()
    const live = [...this.pending.values()]
      .filter(pending => pending.tenant === tenant.id && pending.user === user)
    // 本副本没有这个 ask 时，判据回到日志：回答请求被负载均衡到哪个副本是不可控的，
    // 只认进程内 pending 会让「同一个会话的提问与回答落在不同副本」直接 400（现场即此）。
    if (live.length === 0 || !live.some(candidate => String(candidate.id) === String((payload as { questionId?: unknown })?.questionId))) {
      const recovered = await this.recoverFromLog(payload)
      if (recovered !== undefined) return recovered
    }
    const accepted = answerPayloadSchema(live).parse(payload)
    const pending = live.find(candidate => String(candidate.id) === accepted.questionId)
    /* v8 ignore next 3 -- the branch that accepted this payload was built from
       this same `live` list in this synchronous pass, so the ask is still here. */
    if (pending === undefined) {
      throw new Error(`question ${JSON.stringify(accepted.questionId)} stopped waiting while its answer was validated`)
    }
    const answer = toAnswer(accepted.answer)
    const failure = this.settle(pending, 'answered', answer)
    if (failure !== undefined) {
      // The waiting turn is released either way: an answer whose resolution did
      // not commit must not leave the tool call waiting for the deadline.
      pending.reject(failure)
      throw failure
    }
    pending.resolve(answer)
    return { questionId: pending.id, sessionId: pending.session.id }
  }

  /**
   * 跨副本回答：从日志恢复提问、校验答案、把决定写回日志。
   * @param payload - 请求载荷（未校验）。
   * @returns 受理回执；日志里没有可回答的同 id 提问时为 undefined（交由原路径报错）。
   */
  private async recoverFromLog(payload: unknown): Promise<TenantQuestionAnswerReceipt | undefined> {
    const sessionId = (payload as { sessionId?: unknown })?.sessionId
    const questionId = (payload as { questionId?: unknown })?.questionId
    if (typeof sessionId !== 'string' || typeof questionId !== 'string') return undefined
    const recovered = await this.recoverAsk(sessionId as SessionId, questionId)
    if (recovered === undefined) return undefined
    // 用日志里的提问快照做校验：与本地 pending 同一套规则，回答必须逐条对上题目提供的选项。
    const synthetic = {
      id: questionId,
      tenant: requireTenant().id,
      user: requireUser(),
      session: { id: sessionId } as PendingQuestion['session'],
      questions: recovered.questions,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      resolve: () => {},
      reject: () => {},
    } as unknown as PendingQuestion
    const accepted = answerPayloadSchema([synthetic]).parse(payload)
    const answer = toAnswer(accepted.answer)
    const written = await this.appendDecision(sessionId as SessionId, questionId, answer)
    if (!written) return undefined
    return { questionId: questionId as TenantQuestionId, sessionId: sessionId as SessionId }
  }

  /**
   * Ask the ambient tenant's business plane and wait for its answer.
   *
   * Called only by the user-questions seam, which has already checked that a
   * supplied agent is the exact live runtime root.
   *
   * @param request - the seam's questions, owning agent, and abort signal.
   * @returns the answer the business plane submitted.
   * @throws {UserQuestionError} `ASK_MISSING_AGENT` for an agentless ask (a tenant
   *   question is bound to the session it was asked in), `NO_QUESTION_SCOPE`
   *   outside an authenticated business request, `NO_OPEN_TURN` outside an open
   *   turn, `DUPLICATE_QUESTION_ID` for an ask an answer could not address,
   *   `ANSWER_TIMEOUT` when the deadline passes, and `ASK_ABORTED` when the ask is
   *   withdrawn.
   */
  private async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    const agent = request.agent
    if (agent === undefined) {
      throw new UserQuestionError(
        'the tenant question channel requires the agent whose session the question belongs to',
        'ASK_MISSING_AGENT')
    }
    const tenant = currentTenant()
    const user = currentUser()
    if (tenant === undefined || user === undefined) {
      throw new UserQuestionError(
        'this deployment answers questions through the tenant business API, which is reachable only while a session '
        + 'runs inside an authenticated request; this call has no tenant and subject in scope. Do not call '
        + 'ask_user_question again: proceed with your best judgement, state the assumption you made explicitly, and '
        + 'name the decision the user should confirm.',
        'NO_QUESTION_SCOPE')
    }
    const session = agent.session
    // The audit pair must be turn-enclosed: the turn is the durable log's
    // commit/replay boundary, so a bare event appended between turns is
    // indistinguishable from a crash tail and silently dropped on reload.
    if (!hasOpenTurn(session.events)) {
      throw new UserQuestionError(
        'ask_user_question outside an open turn: the user-question/asked + user-question/decided pair must be '
        + 'turn-enclosed. Ask from inside the turn that needs the answer.',
        'NO_OPEN_TURN')
    }
    // An ask is answerable only if its questions can be addressed: one answer item
    // per question id, so a repeated id must be refused before the ask is recorded
    // rather than after the business tried to answer it. (The seam already refuses
    // an empty batch, so this is the only unaddressable ask left to catch.)
    const ids = new Set<string>()
    for (const question of request.questions) {
      if (ids.has(question.id)) {
        throw new UserQuestionError(
          `ask_user_question repeated question id ${JSON.stringify(question.id)}: ids must be distinct within one ask, `
          + 'so the answer can name exactly one question. Ask again with a distinct id for each question.',
          'DUPLICATE_QUESTION_ID')
      }
      ids.add(question.id)
    }
    const id = TenantQuestionId(randomUUID())
    // The logged snapshot, never the caller's array, is what answers are
    // validated against: the log is the authoritative record of what was asked.
    const asked = session.append('user-question/asked', { id, questions: request.questions })
    return await new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      const pending: PendingQuestion = {
        id,
        tenant: tenant.id,
        user,
        session,
        questions: asked.data.questions,
        expiresAtMs: Date.now() + this.answerTimeoutMs,
        resolve,
        reject,
      }
      const timer = setTimeout(() => { this.timeout(pending) }, this.answerTimeoutMs)
      timer.unref?.()
      // 同一条 ask 的另一半：别的副本可能已经把决定写进日志，这里轮询把它取回来。
      const watcher = setInterval(() => {
        void this.watchDecision(pending).catch(() => { /* 读日志失败下一拍再试 */ })
      }, 1_000)
      watcher.unref?.()
      const onAbort = (): void => { this.abandon(pending) }
      pending.release = () => {
        clearTimeout(timer)
        clearInterval(watcher)
        request.signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, pending)
      // The seam refuses an already-aborted signal before it calls a provider, and
      // everything above this line runs in the caller's synchronous frame, so a
      // live signal here cannot have been aborted before this listener existed.
      request.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * 读一个会话的完整事件日志（跨副本回答与观察都靠它）。
   *
   * 生产实现是会话持久化服务；测试里可以没有它，此时跨副本路径退化为"没有可恢复的提问"。
   * @param sessionId - 会话 id。
   * @returns 该会话的事件；读不到时为空数组。
   */
  private async readLog(sessionId: SessionId): Promise<readonly SessionEvent[]> {
    const persistence = this.ctx.get('sessionPersistence') as {
      readFrom?: (id: SessionId, fromSeq: number) => Promise<{ events: readonly SessionEvent[] }>
    } | undefined
    if (persistence?.readFrom === undefined) return []
    try {
      const { events } = await persistence.readFrom(sessionId, 0)
      return events
    } catch {
      return []
    }
  }

  /**
   * 从日志里恢复一个「已提问、未决定」的 ask。
   *
   * 回答落在哪个副本是不可控的：本副本没有 pending 时，判据必须回到日志——那里有
   * `user-question/asked` 的完整快照，也有是否已经 `user-question/decided`。
   * @param sessionId - 会话 id。
   * @param questionId - 提问 id。
   * @returns 提问快照与该 ask 的事件起点；没有可回答的 ask 时为 undefined。
   */
  private async recoverAsk(
    sessionId: SessionId, questionId: string,
  ): Promise<{ questions: AskUserQuestionRequest['questions']; seq: number } | undefined> {
    const events = await this.readLog(sessionId)
    let asked: { seq: number; questions: AskUserQuestionRequest['questions'] } | undefined
    let decided = false
    for (const event of events) {
      if (event.type === 'user-question/asked' && String((event.data as { id?: unknown }).id) === questionId) {
        asked = { seq: event.seq, questions: (event.data as { questions: AskUserQuestionRequest['questions'] }).questions }
      } else if (event.type === 'user-question/decided'
        && String((event.data as { id?: unknown }).id) === questionId) {
        decided = true
      }
    }
    if (asked === undefined || decided) return undefined
    return asked
  }

  /**
   * 把回答写成日志里的 `user-question/decided`（跨副本路径的落库半边）。
   * @param sessionId - 会话 id。
   * @param questionId - 提问 id。
   * @param answer - 已校验的回答。
   * @returns 写入是否成功。
   */
  private async appendDecision(sessionId: SessionId, questionId: string, answer: AskUserQuestionAnswer): Promise<boolean> {
    const persistence = this.ctx.get('sessionPersistence') as {
      append?: (id: SessionId, events: readonly SessionEvent[]) => Promise<unknown>
    } | undefined
    if (persistence?.append === undefined) return false
    const decision = {
      type: 'user-question/decided',
      time: Date.now(),
      data: { id: questionId, outcome: 'answered', answer },
    }
    await persistence.append(sessionId, [decision as unknown as SessionEvent])
    return true
  }

  /**
   * 拥有该轮的副本：等回答期间轮询日志，发现别的副本写下的决定就按它继续。
   *
   * 这是「回答可以落在任意副本」的另一半：写入方把决定落进日志，拥有方从日志读到，
   * 于是不需要任何跨进程调用，也不怕拥有方中途重启（重启后日志仍在，只是这一轮已结束）。
   * @param pending - 等待中的 ask。
   */
  private async watchDecision(pending: PendingQuestion): Promise<void> {
    if (this.pending.get(pending.id) !== pending) return
    const events = await this.readLog(pending.session.id)
    for (const event of events) {
      if (event.type !== 'user-question/decided') continue
      const data = event.data as { id?: unknown; outcome?: unknown; answer?: unknown }
      if (String(data.id) !== String(pending.id) || data.outcome !== 'answered') continue
      if (this.pending.get(pending.id) !== pending) return
      // 决定已经在日志里了，这里只把等待中的工具调用放行，不再重复 append。
      this.pending.delete(pending.id)
      pending.release?.()
      pending.resolve(toAnswer(data.answer as Parameters<typeof toAnswer>[0]))
      return
    }
  }

  /** The configured deadline passed: record it and reject with the reason to act on. */
  private timeout(pending: PendingQuestion): void {
    const failure = this.settle(pending, 'timed-out')
    pending.reject(failure ?? new UserQuestionError(
      `question ${JSON.stringify(String(pending.id))} was not answered within ${String(this.answerTimeoutMs)}ms, and the `
      + 'question is no longer answerable. Do not call ask_user_question again for this decision: proceed with your '
      + 'best judgement, state the assumption you made explicitly, and name the decision the user should confirm.',
      'ANSWER_TIMEOUT'))
  }

  /** The ask was withdrawn (turn cancellation, or the seam's own deadline). */
  private abandon(pending: PendingQuestion): void {
    const failure = this.settle(pending, 'cancelled')
    pending.reject(failure ?? new UserQuestionError(
      'ask_user_question was aborted before the business plane answered', 'ASK_ABORTED'))
  }

  /**
   * Claim one live ask and append how it ended. Claiming is the synchronous
   * removal from the pending table, so the first claimant wins: an answer racing
   * the deadline settles one outcome, never two, and an answer arriving after the
   * outcome finds no ask to answer.
   *
   * @param pending - the ask to settle.
   * @param outcome - how it ended.
   * @param answer - the accepted answer, when the business plane submitted one.
   * @returns the failure the resolution append raised, or undefined when the
   *   outcome committed: a caller reports its own outcome only then, because an
   *   unlogged resolution would leave the audit pair unfinishable. The failure is
   *   the append's own thrown value — the session store, the JSON check, and the
   *   audit invariant all throw `Error`s — handed on rather than replaced, so the
   *   waiting turn learns what the log actually refused.
   */
  private settle(
    pending: PendingQuestion,
    outcome: TenantQuestionOutcome,
    answer?: AskUserQuestionAnswer,
  ): unknown {
    this.pending.delete(pending.id)
    pending.release?.()
    try {
      pending.session.append('user-question/decided', {
        id: pending.id,
        outcome,
        ...answer === undefined ? {} : { answer },
      })
      return undefined
    } catch (error: unknown) {
      return error
    }
  }
}

/**
 * Whether the log currently sits inside an open turn (a `turn/start` not yet
 * closed by a `turn/end`) — the {@link TenantQuestionService} ask precondition.
 * @param events - the session log to scan.
 * @returns true while the last turn boundary was a `turn/start`.
 */
function hasOpenTurn(events: readonly SessionEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = (events[index] as SessionEvent).type
    if (type === 'turn/start') return true
    if (type === 'turn/end') return false
  }
  return false
}


export type { Config } from './config.ts'
export { TenantQuestionId } from './model.ts'
export type { TenantQuestionAnswerReceipt, TenantQuestionOutcome, TenantPendingQuestion } from './model.ts'
export default TenantQuestionService
