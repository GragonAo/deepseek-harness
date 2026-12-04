/**
 * Request-scoped session visibility for the shared gateway's streams.
 *
 * The gateway broadcasts one process's sessions to every subscriber; a carrier
 * that serves several principals (the multi-tenant carrier) must deliver each
 * subscriber only the sessions its own principal may see. The carrier enters
 * its ownership predicate here around the gateway call, and the stream openers
 * attach it to the subscription's queue, so a frame is dropped BEFORE it is
 * queued or serialized — not parsed out of the byte stream afterwards.
 *
 * Absent a predicate (single-user carriers, direct in-process callers) every
 * session is visible, exactly the gateway's own visibility.
 * @module @deepseek-ai/dsh-host-apiproxy/session-visibility
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** One subscription's session visibility: true when the principal may see the session. */
export type SessionVisibility = (sessionId: string) => boolean

const storage = new AsyncLocalStorage<SessionVisibility>()

/**
 * Run one gateway exchange under a session visibility predicate. The streams
 * opened inside read it at subscription time; unary methods are unaffected.
 * @param visibility - the calling principal's session ownership predicate.
 * @param fn - the exchange to run (the gateway fetch for one request).
 * @returns whatever `fn` returns.
 */
export function runWithSessionVisibility<T>(visibility: SessionVisibility, fn: () => T): T {
  return storage.run(visibility, fn)
}

/**
 * The visibility predicate of the exchange being answered, if any.
 * @returns the ambient predicate, or undefined when every session is visible.
 */
export function currentSessionVisibility(): SessionVisibility | undefined {
  return storage.getStore()
}
