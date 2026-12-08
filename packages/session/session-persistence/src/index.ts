/**
 * Durable session-persistence Service Definition (`ctx.sessionPersistence`). Backends store
 * {@link SessionEvent}s as the event-sourced log and carry non-replayable
 * {@link SessionHeader} metadata separately.
 * @module @deepseek-ai/dsh-session-persistence
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { SessionPreparation } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceRevision } from './revision.ts'

// Re-export the metadata vocabulary so Consumers import it from the Service Definition.
export type { SessionHeader } from '@deepseek-ai/dsh-session'
export { SessionPersistenceRevision } from './revision.ts'
export type { SessionIndex, SessionIndexStats } from './session-index.ts'

/** Lightweight immutable source identity returned without loading a full log. */
export interface SessionPersistenceSnapshot {
  /** Detached metadata for one materialized session. */
  header: SessionHeader
  /** Opaque source-qualified token that changes whenever this stored log changes. */
  revision: SessionPersistenceRevision
}

/** Immutable logical session prepared from persistence or a live owner. */
export interface SessionInspection {
  /** Validated immutable session metadata. */
  readonly meta: SessionHeader
  /** Validated contiguous logical event log. */
  readonly events: readonly SessionEvent[]
}

/** A backend's own raw artifact text for one session, verbatim. */
export interface SessionRawArtifact {
  /** The session header parsed from the artifact's own first line. */
  readonly meta: SessionHeader
  /** The artifact's base filename on disk, without any physical encoding suffix. */
  readonly filename: string
  /** The artifact's full text content, decoded from the backend's physical encoding. */
  readonly content: string
}

// The backend-agnostic write-path orchestration first-party backends compose.
export {
  DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
  DEFAULT_MAX_PENDING_EVENTS,
  MAX_WRITE_BATCH_DELAY_MS,
  PersistenceCoordinator,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  sessionFormatVersionRefusal,
} from './coordinator.ts'
export type {
  PersistenceBackend,
  PersistenceCoordinatorOptions,
  StoredPrefix,
  StoredSuffix,
} from './coordinator.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionPersistence: SessionPersistence
  }
}

/**
 * A backend-resolved, per-session local artifact location. The path is an
 * absolute target path and can name an artifact that has not materialized yet.
 * Consumers must treat it as a location hint, never as an authorization token.
 */
export interface SessionLocation {
  /** Backend-specific artifact kind, for example `jsonl`. */
  readonly kind: string
  /** Absolute path to this session's backend-owned artifact. */
  readonly path: string
}

/**
 * Durable append-only session storage. Implementations preserve contiguous,
 * losslessly JSON-serializable events; {@link append} resolves only after
 * durability, and {@link load} balances a complete interrupted tail without
 * rewriting committed events. Storage stays append-only per session:
 * {@link delete} removes a whole session, never part of one.
 */
export abstract class SessionPersistence extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  /**
   * Resolve this backend's independent local artifact for a session without
   * reading, creating, flushing, or otherwise materializing it. Backends such
   * as SQLite that do not own one artifact per session return `undefined`.
   * @param meta - the immutable session header whose artifact is requested.
   * @returns the backend-specific absolute location, when one exists.
   */
  abstract locate(meta: SessionHeader): SessionLocation | undefined

  /**
   * Whether this backend exposes one verbatim raw artifact per session.
   * A backend that declares `true` must override {@link readRaw}.
   */
  abstract readonly supportsRawArtifacts: boolean

  /**
   * Read a session's backend-owned artifact text verbatim — the exact durable
   * bytes the backend wrote (decoded from its physical encoding, e.g. a
   * decompressed JSONL). The returned `content` is the raw text, not a
   * reconstruction from parsed events, so it preserves backend-specific
   * serialization (chunk packing, key order, line breaks). Callers first test
   * {@link supportsRawArtifacts}; `undefined` then means only that the requested
   * session has no materialized artifact.
   * @param _id - the persisted session to read (unused by the default: no
   * per-session artifact).
   * @param signal - optional cancellation for backend read work.
   * @returns the raw artifact plus its parsed header, or `undefined` when the
   * session is absent.
   * @throws when this backend does not expose per-session raw artifacts.
   */
  readRaw(_id: SessionId, signal?: AbortSignal): Promise<SessionRawArtifact | undefined> {
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    return Promise.reject(new Error('this session persistence backend does not expose raw artifacts'))
  }

  /**
   * Register a new session's metadata. A backend MAY defer the physical write
   * until the first {@link append} (lazy materialization), in which case a
   * created-but-never-appended session is absent from {@link list}
   * — abandoned sessions leave nothing behind.
   * @param meta - the immutable header (id, version, cwd, lineage) to record.
   */
  abstract create(meta: SessionHeader): Promise<void>

  /**
   * Durably persist a batch of events. Honors the append-only and contiguous-
   * seq contracts: the first event's `seq` MUST equal the stored next-seq
   * (after `load` has durably closed any interrupted turn). Rejects non-JSON-
   * serializable `event.data` with an error naming the offending event type.
   * @param id - the session the batch belongs to.
   * @param events - the contiguous batch to persist, in seq order.
   */
  abstract append(id: SessionId, events: readonly SessionEvent[]): Promise<void>

  /**
   * Hard-delete one stored session — its log, its events, and its metadata.
   * Irreversible: after it resolves, {@link load}, {@link inspect},
   * {@link readFrom}, {@link prepare}, {@link list}, and {@link listSnapshots}
   * treat the id as absent (not as an empty session), and a later {@link create}
   * or {@link append} on it rejects rather than materializing the deleted log
   * again. Deleting an absent or never-materialized session is a no-op.
   *
   * Abstract on purpose: deletion is destructive and backend-specific, so every
   * backend states whether it can do it. A backend whose physical layer omits
   * the `remove` hook rejects, and the error names that backend.
   *
   * A coordinator-backed backend refuses while a live session bound to the id
   * has an open turn — the log records work still in flight — and its error
   * message carries `agent-busy` for transport mapping. That refusal, and the
   * deleted state itself, are per-process: a backend remembers a deleted id only
   * while this process lives, because after a restart no live writer exists to
   * re-create the log and the durable absence is authoritative.
   * @param id - the stored session to remove.
   */
  abstract delete(id: SessionId): Promise<void>

  /**
   * Whether this backend deleted the id in this process, as distinct from never
   * having stored it: both answer every read as absent, so a consumer that owns
   * its own identity namespace asks here instead of inferring it from a missing
   * log.
   *
   * Per-process, exactly like {@link delete}. After a restart the durable
   * absence is the whole truth and this answers false for every id.
   * @param id - the stored session to test.
   * @returns true once {@link delete} removed the id in this process.
   */
  abstract isDeleted(id: SessionId): boolean

  /**
   * Prepare the exact unpublished Session used by resume. Implementations may
   * reuse object graphs retained by an earlier {@link inspect} after confirming
   * their durable revision is still current; disposal releases an unpublished
   * reservation. Revision retries require the durable log to remain unchanged
   * for one read/check round trip; continuous external writers may delay completion.
   * @param id - persisted session to prepare.
   * @param signal - optional cancellation for preparation work.
   * @returns one owned unpublished Session preparation.
   */
  async prepare(id: SessionId, signal?: AbortSignal): Promise<SessionPreparation> {
    signal?.throwIfAborted()
    const loaded = await this.load(id)
    signal?.throwIfAborted()
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) {
      throw new Error('cannot prepare a session: SessionStore is not configured')
    }
    return SessionPreparation.create(sessions.prepare(id, {
      seed: loaded.events.map(event => structuredClone(event)),
      meta: structuredClone(loaded.meta),
      seedSource: 'persistence',
    }))
  }

  /**
   * Load an immutable balanced logical view and commit any required cold
   * recovery. A complete interrupted final turn is preserved and durably
   * closed with missing tool errors plus any open step and turn boundaries;
   * only a torn final record is discarded. Unknown versions and corruption in
   * the committed prefix reject. Implementations MUST NOT crash-repair an
   * identity still bound to a live Session: a balanced live log may return as a
   * durable snapshot, while an open live turn rejects. Returned values may be
   * shared with immutable live or prepared state and must not be mutated.
   * Revision-based implementations may wait for one stable read/check round trip.
   * @param id - the persisted session to reload.
   * @returns the header and a log ending on a balanced `turn/end`.
   */
  abstract load(id: SessionId): Promise<SessionInspection>

  /**
   * Inspect an immutable logical session without committing recovery or
   * publishing it. A cold complete interrupted turn receives synthetic closers
   * in memory and a torn physical tail remains untouched. An already-live
   * Session instead yields its current immutable snapshot, which may contain an
   * open turn and its `session/end-seed` boundary. Coordinator-backed
   * implementations retain the exact cold unpublished Session for bounded
   * reuse by a later {@link prepare}. A stale ready source is reloaded; a source
   * already committing or reserved for resume remains exclusive, and inspection
   * may borrow its immutable view. Callers borrow only the immutable header and
   * log. Continuous external writers may delay revision convergence.
   * @param id - the persisted session to inspect.
   * @param signal - optional cancellation for queued and backend read work.
   * @returns the validated header and current logical event log.
   */
  abstract inspect(id: SessionId, signal?: AbortSignal): Promise<SessionInspection>

  /**
   * Read the stored events from `fromSeq` onward — the read-from-seq
   * primitive for read models that resume from a watermark (e.g. a persisted
   * projection cache folding only the tail past its checkpoint). Unlike
   * {@link inspect}, it is a detached physical suffix read: no preparation
   * cache, torn-tail truncation, synthetic closers, or coordinator-state
   * publication. Only events from the valid contiguous stored prefix are
   * returned, so a torn fragment never reaches the caller. `fromSeq` at or
   * beyond the stored prefix returns an empty event list (never an error).
   * Backends whose medium can seek by seq
   * (SQLite) read only the suffix; sequential media (JSONL, both encodings)
   * still parse the whole artifact and skip forward — the primitive bounds
   * what is RETURNED and refolded, not every backend's physical read.
   * @param id - the persisted session to read.
   * @param fromSeq - first event seq to include; a non-negative safe integer.
   * @param signal - optional cancellation for queued and backend read work.
   * @param limit - optional maximum number of suffix events to return, in seq
   * order; a positive safe integer. The bound applies to the returned events
   * on every backend, including sequential media that parse the whole artifact.
   * @returns the header and the stored events with `seq >= fromSeq`, at most
   * `limit` of them when given.
   */
  abstract readFrom(id: SessionId, fromSeq: number, signal?: AbortSignal, limit?: number):
  Promise<{ meta: SessionHeader; events: SessionEvent[] }>

  /**
   * Read the last `limit` stored events plus the header — the cold-tail
   * primitive for readers that only need the end of a long log (a tail page,
   * a latest-activity probe). Like {@link readFrom} it is a detached physical
   * read: no preparation cache, torn-tail truncation, synthetic closers, or
   * coordinator-state publication, and only events from the valid contiguous
   * stored prefix are returned. Events come back in ascending seq order; a
   * `limit` at or beyond the stored length returns the whole log. Seek-capable
   * backends read only the tail; sequential media parse the whole artifact and
   * slice — the primitive bounds what is RETURNED, not every backend's
   * physical read.
   * @param id - the persisted session to read.
   * @param limit - maximum number of trailing events to return; a positive
   * safe integer, otherwise a TypeError rejects.
   * @param signal - optional cancellation for queued and backend read work.
   * @returns the header and the last `limit` stored events in seq order.
   * @throws when the session is absent, with the same `not found` error as
   * {@link readFrom}.
   */
  async readTail(id: SessionId, limit: number, signal?: AbortSignal): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError(`readTail limit must be a positive safe integer, got ${String(limit)}`)
    }
    const { meta, events } = await this.readFrom(id, 0, signal)
    return { meta, events: events.slice(Math.max(0, events.length - limit)) }
  }

  /**
   * Lightweight listing from metadata, without a full-log parse.
   * @param signal - optional cancellation for backend listing work.
   * @returns one header per materialized session.
   */
  abstract list(signal?: AbortSignal): Promise<SessionHeader[]>

  /**
   * List materialized sessions with cheap per-log change tokens.
   *
   * Repeated observations of an unchanged log return the same revision. A
   * successful mutating {@link load} repair changes the next listed revision.
   * Revisions also distinguish independently backed stores so backend-local
   * counters cannot compare equal across different persistence sources.
   * @param signal - optional cancellation for backend snapshot-listing work.
   * @returns one header and opaque revision per materialized session without loading full logs.
   */
  abstract listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]>

  /**
   * Point-read one session's header and revision without reading its event
   * log — the single-session existence and freshness check that must not pay
   * a full {@link listSnapshots} scan on a large store. The returned snapshot
   * equals the matching `listSnapshots` entry: the same detached header and
   * the same opaque revision. An absent id answers `undefined`. The default
   * filters {@link listSnapshots}; backends with a metadata index override
   * this as a single-row read.
   * @param id - the persisted session to observe.
   * @param signal - optional cancellation for backend read work.
   * @returns the header and current revision, or `undefined` when absent.
   */
  async snapshot(id: SessionId, signal?: AbortSignal): Promise<SessionPersistenceSnapshot | undefined> {
    return (await this.listSnapshots(signal)).find(entry => entry.header.id === id)
  }

  /**
   * List the ambient user's conversations from the backend's own index, newest first.
   *
   * This is the bounded listing a sidebar wants: the row carries the facts a list needs to render and
   * order (`started`, `lastPromptAt`, `updatedAt`), so a caller pays one indexed read instead of one
   * log walk per session. It exists beside {@link list} rather than replacing it because those facts
   * are not all on `SessionHeader`, and a backend that keeps no index cannot answer it at all.
   *
   * The default returns `undefined` — "this backend has no index" — and every caller must fall back
   * to {@link list} plus per-row projection reads. Backends with an index override it.
   * @param options - the page bound and whether delegated (subagent) runs are included.
   * @param signal - optional cancellation for the index read.
   * @returns newest-first rows, or `undefined` when this backend keeps no index.
   */
  async listIndexPage(options: SessionListPageOptions, signal?: AbortSignal): Promise<SessionListPageRow[] | undefined> {
    signal?.throwIfAborted()
    void options
    return undefined
  }

  /**
   * Refresh the cross-replica "turn running" activity record for one session.
   *
   * The host calls this periodically while a turn is running — including quiet
   * windows with no event writes (a long tool call) — so any replica can answer
   * whether the session is busy from durable state instead of process memory.
   * The default is a no-op: a backend without cross-replica activity records
   * (single-instance deployments) keeps answering running from its live agents.
   * @param _id - the session whose turn is running.
   * @returns resolves once the activity record is refreshed (or immediately for the no-op default).
   */
  heartbeatTurn(_id: SessionId): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Clear the cross-replica "turn running" activity record when a turn ends.
   *
   * Clearing at turn end (rather than letting the record expire) keeps a finished
   * session from reading as running for the record's TTL. The default is a no-op,
   * matching {@link heartbeatTurn}.
   * @param _id - the session whose turn just ended.
   * @returns resolves once the activity record is cleared (or immediately for the no-op default).
   */
  clearTurnHeartbeat(_id: SessionId): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Answer which of the given sessions currently have a running turn, from
   * durable cross-replica state.
   *
   * A listing replica uses this for sessions it does not hold in memory: the
   * holder's heartbeat keeps the activity record fresh, and a crashed holder's
   * record expires, so the answer self-heals without contacting the holder.
   * The default returns an empty set — a backend without activity records has
   * no cross-replica running facts to report.
   * @param _ids - the sessions to check (an empty list answers empty without backend work).
   * @returns the subset of ids whose turn is running.
   */
  runningAmong(_ids: readonly SessionId[]): Promise<ReadonlySet<SessionId>> {
    return Promise.resolve(new Set())
  }
}

/** Bound and scope for {@link SessionPersistence.listIndexPage}. */
export interface SessionListPageOptions {
  /** Maximum rows to return; the backend applies it in its own query. */
  limit: number
  /** Include delegated runs (`parentSession` set) rather than only conversations the user opened. */
  includeDelegated: boolean
}

/**
 * One conversation row as a backend's index can render it.
 *
 * `started` is the durable answer to "has a turn ever begun here" — what a client calls blankness.
 * `updatedAt` is the ordering key (`max(createdAt, lastPromptAt)`), precomputed by the index so no
 * caller has to re-derive it.
 */
export interface SessionListPageRow {
  readonly id: SessionId
  readonly createdAt: number
  readonly updatedAt: number
  readonly started: boolean
  readonly lastPromptAt?: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  readonly origin?: 'subagent'
}

export default SessionPersistence
