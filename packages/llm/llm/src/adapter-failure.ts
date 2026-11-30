/**
 * Normalization for values thrown by a final LLM adapter boundary.
 *
 * @module @deepseek-ai/dsh-llm/adapter-failure
 */

import { errorChain, HarnessError } from './error.ts'
import type { LlmFailure } from './types.ts'

/**
 * Detach serializable provider facts from a value thrown by an adapter.
 *
 * The message always carries the full `cause` chain, not just the wrapper. A bare
 * `DeepSeek API stream from … failed` says nothing about *why*: `ECONNRESET` (the peer hung up),
 * `ETIMEDOUT` (the path went quiet), `UND_ERR_SOCKET: other side closed`, and a clean early EOF are
 * four different incidents whose fixes share nothing, and the chain is the only place that
 * distinction survives. This is the single funnel every adapter failure passes through on its way
 * into the session log, so enriching it here covers `turn/end`, `llm/retry`, and every diagnostic
 * derived from them.
 * @param value - arbitrary value thrown during adapter dispatch or iteration.
 * @returns immutable provider-neutral facts suitable for a terminal finish chunk.
 * @internal
 */
export function normalizeLlmFailure(value: unknown): LlmFailure {
  const error = value instanceof Error
    ? value
    : new HarnessError(thrownMessage(value), 'UNKNOWN', { cause: value })
  const message = describeFailure(error)
  // Cross-package copies preserve own data but not class identity. Trust the
  // carried facts only when both own properties agree after validation.
  const carried = ownFailureSnapshot(error)
  if (carried !== undefined && carried.code === ownErrorCode(error)) {
    return carried.message === message ? carried : Object.freeze({ ...carried, message })
  }
  return Object.freeze({ message, code: harnessErrorCode(error) })
}

/**
 * Render a thrown error with its whole cause chain for the durable record.
 *
 * `errorChain` already contains the wrapper message, so an error without a cause renders exactly
 * as before; an error whose cause repeats the message renders once. A chain that collapsed because
 * the thrown value could not be rendered at all (a hostile getter or coercion) falls back to the
 * plain message: logging `<unrenderable value>` as the whole failure would hide what did happen.
 * @param error - the thrown value, already narrowed to an `Error`.
 * @returns the outermost message followed by every distinct cause.
 */
function describeFailure(error: Error): string {
  const rendered = errorChain(error)
  if (rendered.includes(UNRENDERABLE_VALUE)) return errorMessage(error)
  return rendered.length > 0 ? rendered : errorMessage(error)
}

/** Placeholder `errorChain` substitutes for a value it refuses to render. */
const UNRENDERABLE_VALUE = '<unrenderable value>'

/** Render a non-Error throw without letting hostile coercion escape normalization. */
function thrownMessage(value: unknown): string {
  try {
    const message = String(value)
    return message.length > 0 ? message : 'LLM adapter failed'
  } catch (_hostileThrownValue) {
    return 'LLM adapter failed'
  }
}

/** Read a foreign error's own data-backed `code` without invoking accessors. */
function ownErrorCode(error: Error): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code')
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined
  } catch (_sdkPropertyTrap) {
    return undefined
  }
}

/** Snapshot an own data property without invoking an SDK-defined accessor. */
function ownFailureSnapshot(error: Error): LlmFailure | undefined {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'failure')
    return descriptor !== undefined && 'value' in descriptor
      ? failureSnapshot(descriptor.value)
      : undefined
  } catch (_sdkPropertyTrap) {
    return undefined
  }
}

/** Validate and detach an arbitrary serializable failure payload. */
function failureSnapshot(value: unknown): LlmFailure | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  try {
    const candidate = value as Partial<LlmFailure>
    const message = candidate.message
    const code = candidate.code
    const status = candidate.status
    const providerRetryAfterMs = candidate.providerRetryAfterMs
    const requestId = candidate.requestId
    if (typeof message !== 'string' || message.length === 0
      || typeof code !== 'string' || code.length === 0
      || (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599))
      || (providerRetryAfterMs !== undefined
        && (!Number.isFinite(providerRetryAfterMs) || providerRetryAfterMs <= 0))
      || (requestId !== undefined && (typeof requestId !== 'string' || requestId.length === 0))) return undefined
    return Object.freeze({
      message,
      code,
      ...status === undefined ? {} : { status },
      ...providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs },
      ...requestId === undefined ? {} : { requestId },
    })
  } catch (_sdkFailureGetter) {
    return undefined
  }
}

/** Read an SDK error message without letting an accessor replace the primary failure. */
function errorMessage(error: Error): string {
  try {
    const message: unknown = error.message
    if (typeof message === 'string' && message.length > 0) return message
  } catch (_sdkMessageGetter) {
    // The fallback below preserves a serializable failure beside the original Error.
  }
  return 'LLM adapter failed'
}

/** Trust only Harness-owned codes; third-party SDK codes are not our taxonomy. */
function harnessErrorCode(error: Error): string {
  return error instanceof HarnessError ? error.code : 'UNKNOWN'
}
