/**
 * Cross-replica event source: lets `events.mux` deliver session events produced
 * by other replicas to local subscribers.
 *
 * The producer is the live event bus (Redis Stream): the owner publishes each
 * committed batch, and any replica reads the stream and feeds this source. This
 * module defines only the minimal face api-proxy needs, so api-proxy depends on
 * no bus implementation and a single-replica deployment may omit it entirely.
 * @module @deepseek-ai/dsh-host-apiproxy/remote-events
 */

import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/**
 * Service-table name: the bus plugin exposes itself with
 * `ctx.provide(REMOTE_EVENTS_SERVICE, source)` and api-proxy reads it by name at
 * stream open — the two plugins' mount order must not be coupled by this optional
 * capability.
 */
export const REMOTE_EVENTS_SERVICE = 'remoteSessionEvents'

/** A batch of session events from another replica (seq-ascending, not yet delivered locally). */
export interface RemoteSessionEventBatch {
  /** The session id. */
  sessionId: SessionId
  /** Events in seq order. */
  events: readonly SessionEvent[]
}

/** Cross-replica event source. */
export interface RemoteSessionEventSource {
  /**
   * Subscribe to events produced by other replicas.
   * @param listener - called once per incremental batch.
   * @returns an unsubscribe function.
   */
  onEvents(listener: (batch: RemoteSessionEventBatch) => void): () => void
}
