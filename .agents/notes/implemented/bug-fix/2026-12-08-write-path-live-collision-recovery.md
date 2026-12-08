# Agent Note: Write-path adoption recovers a live collision instead of failing the turn

Status: implemented

English | [中文](2026-12-08-write-path-live-collision-recovery.zh.md)

## Problem

A concurrent stress run (20 long report tasks) plus a real user on another tenant surfaced
`SessionPersistenceCorruptionError: stored session "…" failed validation: Error: session "…" already exists`
on the **write path**, failing the whole turn:

```
postgres-session-persistence: background write for session "…" failed (buffered events retained): … already exists
tenant-agent-errors: turn=3 step=0 error=SessionPersistenceCorruptionError … already exists
session-projection-cache: turn/end write for "…" failed (cache stays stale): … already exists
```

The earlier live-collision fix covered only `prepare()` (the resume path). The write path converges on
`appendCore → adopt → prepareCore`, and `prepareCore` calls `sessions.prepare(id)`, which rejects an id
already live in the core store with "already exists"; `prepareCore` wraps every non-format error as
`SessionPersistenceCorruptionError`. When a background write fires for a session a concurrent publication
just entered into the core store (its durable state not yet in the coordinator's `states` map), `adopt`
throws the fatal corruption error, the write-behind barrier rejects, and the turn fails.

## Decision

`adopt` catches the collision: when `prepareCore` throws `SessionPersistenceCorruptionError` while
`sessions.get(id)` is live, the live writer owns the durable state. Return `states.get(id)` once the
concurrent write-behind has published it; otherwise briefly wait (50ms, bounded to 40 attempts ≈ 2s)
for it to appear, then return it. A genuine cold-read failure (no live session) still propagates.

## Alternatives considered

**Convert the collision in `prepareCore` to a distinct error type.** Cleaner typing, but touches every
caller (`prepare`/`load`/`inspect`/`adopt`) and the existing `prepare()` recovery; the localized `adopt`
catch fixes the write path without reshaping the read paths.

**Fail the background write soft only.** The write-behind already retains events on failure, but the
flush barrier still rejects and fails the turn; the turn failure is the user-visible defect, so the
adoption itself must recover.

## Consequences

A background write racing a concurrent publication adopts the live durable state instead of failing the
turn, so long tasks under concurrency complete without interruption. The bounded wait avoids an infinite
loop when the live writer never publishes (then the original error propagates). Read paths are unchanged.

## Testing

`packages/session/session-persistence/tests/persistence.spec.ts` adds a case: `prepareCore` rejects the
now-live id as corruption after a concurrent writer establishes `states[id]`; `adopt` returns that state
in one attempt rather than throwing.

## Related

- [A cold prepare degrades a live collision…](2026-12-07-prepare-live-collision-and-eviction-scope.md)
  fixed the resume path; this note covers the write path (`adopt`) that stress testing exposed.