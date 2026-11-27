/**
 * 应答载荷的校验：把业务侧提交的 JSON 绑到某个待答问题上，并按那道题自己的选项校验答案。
 *
 * schema 由**活的待答问题**拼出来，而不是声明一份固定的：可应答的集合恰好是这个主体此刻的待答问题，
 * 已经答过、超时或被撤销的问题没有分支，答案因此不可能在这里被接受。
 * @module @deepseek-ai/dsh-tenant-questions/schema
 */

import { z as zod } from 'zod'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { PendingQuestion } from './model.ts'
/**
 * The answer payload schema for one subject's live asks: one branch per live ask,
 * each binding the payload to that ask's session and question id and validating
 * the answer against the questions it asked.
 *
 * Built from the live asks rather than declared, because "answerable" is exactly
 * this subject's live asks: a question already answered, timed out, or cancelled
 * — or one another subject is being asked — has no branch, so its answer cannot
 * be accepted here.
 *
 * @param live - the ambient subject's live asks, in ask order.
 * @returns a schema that accepts only an answer to one of them.
 */
export function answerPayloadSchema(live: readonly PendingQuestion[]): zod.ZodType<AnswerPayload> {
  if (live.length === 0) return NOTHING_ASKED_SCHEMA
  return zod.union(live.map(pending => zod.strictObject({
    sessionId: zod.literal(String(pending.session.id)),
    questionId: zod.literal(String(pending.id)),
    answer: answerSchemaFor(pending.questions),
  })))
}

/**
 * The answer object as any ask reads it: item ids, chosen labels, and optional
 * text. It carries only what is true of every ask — {@link answerSchemaFor} adds
 * the ask-specific constraints on top — and it is also the `answer` field of
 * {@link NOTHING_ASKED_SCHEMA}, so both payload branches parse into one answer
 * representation.
 */
export const ANSWER_OBJECT_SCHEMA = zod.object({
  answers: zod.array(zod.strictObject({
    id: zod.string().min(1),
    selected: zod.array(zod.string()),
    custom: zod.string().optional(),
  })),
})

/**
 * The payload schema when the ambient subject has no live ask: the fields are
 * read as written and one issue reports the actual problem, so an answer that
 * arrives after its question was resolved fails like every other invalid payload
 * instead of looking like a field error.
 */
export const NOTHING_ASKED_SCHEMA = zod.strictObject({
  sessionId: zod.string(),
  questionId: zod.string().min(1),
  answer: ANSWER_OBJECT_SCHEMA,
}).refine(() => false, {
  path: ['questionId'],
  message: 'no question is waiting for an answer in this session and subject',
})

/** 一份被接受的应答载荷：命中的待答问题与那道题的答案。 */
export type AnswerPayload = zod.output<typeof NOTHING_ASKED_SCHEMA>

/**
 * The answer schema for one ask: one item per asked question, no item for
 * anything else, at most one label where the question is single-select, and every
 * item carrying an offered label or text. Complete by construction, so the asker
 * receives the whole batch answer it awaits.
 *
 * @param questions - the ask's questions, as the log recorded them.
 * @returns a schema accepting exactly the answers that ask can be given.
 */
function answerSchemaFor(questions: readonly AskUserQuestionItem[]) {
  const asked = new Map(questions.map(question => [question.id, question]))
  return ANSWER_OBJECT_SCHEMA.superRefine((answer, ctx) => {
    const answered = new Set<string>()
    for (const [index, item] of answer.answers.entries()) {
      const question = asked.get(item.id)
      if (question === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['answers', index, 'id'],
          message: `question ${JSON.stringify(item.id)} was not put by this ask`,
        })
        continue
      }
      if (answered.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['answers', index, 'id'],
          message: `question ${JSON.stringify(item.id)} is answered twice`,
        })
      }
      answered.add(item.id)
      const offered = (question.options ?? []).map(option => option.label)
      for (const [position, label] of item.selected.entries()) {
        if (!offered.includes(label)) {
          ctx.addIssue({
            code: 'custom',
            path: ['answers', index, 'selected', position],
            message: `question ${JSON.stringify(item.id)} offers no option ${JSON.stringify(label)}`,
          })
        }
      }
      if (question.multiSelect !== true && item.selected.length > 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['answers', index, 'selected'],
          message: `question ${JSON.stringify(item.id)} accepts one option`,
        })
      }
      if (item.selected.length === 0 && (item.custom ?? '').trim() === '') {
        ctx.addIssue({
          code: 'custom',
          path: ['answers', index, 'custom'],
          message: `question ${JSON.stringify(item.id)} is answered with neither an offered option nor text`,
        })
      }
    }
    for (const id of asked.keys()) {
      if (!answered.has(id)) {
        ctx.addIssue({ code: 'custom', path: ['answers'], message: `question ${JSON.stringify(id)} is not answered` })
      }
    }
  })
}

/**
 * Normalize one parsed answer into the seam's own answer type.
 *
 * The parse accepts the wire's spelling of an absent text answer (`custom` absent
 * or undefined — the same JSON), while the domain type carries no `custom` field
 * unless the answer has text. The copy is also what the log snapshots, so no
 * caller-owned value reaches the session, and it gives the accepted answer one
 * form for both the resolution event and the waiting tool call.
 *
 * @param answer - the parsed answer payload.
 * @returns the answer in the domain's own representation.
 */
export function toAnswer(answer: {
  answers: { id: string; selected: string[]; custom?: string | undefined }[]
}): AskUserQuestionAnswer {
  return {
    answers: answer.answers.map(item => ({
      id: item.id,
      selected: [...item.selected],
      ...item.custom === undefined ? {} : { custom: item.custom },
    })),
  }
}
