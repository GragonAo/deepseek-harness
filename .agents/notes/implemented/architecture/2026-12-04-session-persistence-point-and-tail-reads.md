# Agent Note: Session persistence point and tail reads

Status: implemented

English | [中文](2026-12-04-session-persistence-point-and-tail-reads.zh.md)

## Problem

Multi-tenant long-running sessions accumulate logs of hundreds of thousands of events. The persistence seam has a suffix read (`readFrom`) but no single-session point read and no tail read: an existence or freshness check pays a full `listSnapshots` scan, and a cold tail page pays a full-log read and refold. On row stores both are indexable single-region reads; on sequential media the returned region can still be bounded without changing the physical parse.

## Decision

The service gains two concrete methods and one bound, all detached and non-mutating like `readFrom`; the [Session preparation decision](2026-08-05-session-preparation.md) keeps that separation from logical preparation.

- `snapshot(id, signal?)` returns one session's header and revision, equal to the matching `listSnapshots` entry, or `undefined` for an absent id. The default filters `listSnapshots`. The coordinator delegates to the optional `readStoredSnapshot` hook (one metadata row, no event rows) and falls back to `list` plus `readStoredRevision`; the hook path asserts the stored id and format version and returns a detached header.
- `readTail(id, limit, signal?)` returns the last `limit` valid stored events in ascending seq order plus the header. A non-positive or non-safe-integer `limit` rejects with a TypeError; an absent id rejects with the same `not found` error as `readFrom`. The coordinator delegates to the optional `loadStoredTail` hook under the same validation chain as `readFrom` (including the legacy-prefix fallback to the complete stored prefix) and otherwise slices a full suffix read.
- `readFrom` accepts an optional fourth `limit` argument bounding the returned suffix on every path; the coordinator passes it to `loadStoredFrom` and slices the sequential fallback.

The [shared coordinator](2026-06-18-shared-persistence-write-coordinator.md) remains the owner of the hook boundary: the new hooks are optional reads beside `loadStoredFrom`, and every read queues on the same per-id serialization and retirement wait as the existing reads.

Postgres implements `readStoredSnapshot` as a `session_meta` primary-key row, `loadStoredTail` as `ORDER BY seq DESC LIMIT` reversed to ascending order, and `loadStoredFrom`'s bound as SQL `LIMIT`. Partition materialization adds `session_meta_user (user_id)`; index-table materialization adds `session_index_updated (tenant_id, user_id, updated_at DESC)`. Both are idempotent `CREATE INDEX IF NOT EXISTS`, so existing partitions acquire them without migration.

SQLite implements `readStoredSnapshot` from the `sessions` row alone and `loadStoredTail` from the existing descending tail query, expanding packed rows and widening the window toward earlier rows when a torn tail consumed part of it, so the logical bound stays exact. `loadStoredFrom`'s `limit` bounds the returned logical events after the existing packed-predecessor seek. No DDL changes: the `events(session_id, seq)` and `sessions(id)` primary keys already index every new access path, so `SCHEMA_VERSION` stays 17. Adding an index would change the canonical schema-object set `validateRequiredSchema` compares and force a version bump that rejects existing v17 databases for no read-plan gain.

JSONL implements no new hooks: snapshot falls back to header discovery plus the stat-derived revision, and the tail/suffix bounds slice the parsed prefix.

## Alternatives considered

**Keep existence checks on `listSnapshots`.** Rejected: the check is O(all sessions) per call on a store whose row count grows with every tenant conversation, while a primary-key row answers it directly.

**Express `readTail` as `readFrom(length - limit)`.** Rejected: the logical length is not cheaply known on packed or sequential media, so the caller would pay a full read or a length probe first; a descending tail query answers it in one bounded read.

**A physical row cap for SQLite's `loadStoredFrom` limit.** Rejected: a packed row represents up to 1,024 logical events and torn rows contribute none, so a physical `LIMIT` cannot guarantee the logical bound without the tail hook's widen loop; the suffix bound stays logical while `loadStoredTail` owns the physically bounded read.

**A new SQLite index for the tail read.** Rejected: the composite primary key already orders rows by `(session_id, seq)`; an extra index would only add write cost and a schema-version bump.

## Testing

The shared `runPersistenceContract` carries snapshot/listSnapshots agreement, absent-id, tail-bound, suffix-bound, and invalid-limit cases for every backend fixture (in-memory reference, JSONL, SQLite). The Postgres store spec pins the single-row snapshot query, the DESC+LIMIT tail query and its ascending reversal, the conditional `LIMIT $4`, and both index DDL statements. The SQLite spec pins the metadata-only snapshot, the packed-row tail, the torn-tail widen, and the bounded suffix. The four packages type-check with `tsc -b` and run under the focused vitest invocation.

## Consequences

Point and tail reads scale with the requested region on indexed backends; sequential media still parse the whole artifact, and the bounds apply to returned events. The coordinator's snapshot reports an id deleted in this process with `not found` (the same tombstone refusal as `readFrom`), while a backend inheriting the service default answers `undefined` through its listing; never-stored ids answer `undefined` on both paths. Postgres carries two additional idempotent indexes, paid once per partition and index table; SQLite's physical format and schema version are unchanged.
