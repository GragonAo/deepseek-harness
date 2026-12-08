# Agent Note: Bounded write-behind retention and delete-time eviction of a live Session

Status: implemented

English | [中文](2026-12-08-session-stability-bounded-write-behind-and-delete-eviction.zh.md)

## Problem

An audit of the running tenant hosts found two unbounded-memory paths on the session lifecycle:

1. **Write-behind retention had no count bound.** `SessionWriteBehind` retains a live session's
   events while durable writes fail (`pending = batch.concat(pending)` on failure). The only bound
   was the batching *delay*; under persistent write failure (a stuck session, a database outage)
   every new event accumulated in `pending` without limit. On the demo host the stuck session
   `…-mxd1n1wg-…` logged `background write … failed (buffered events retained)` and its host's RSS
   sat at ~1.25 GB versus ~0.4 GB on the peer replica.
2. **A deleted session's live Session orphaned.** `session.delete` tombstoned the identity and
   deleted the log, but nothing detached the attached Session; with idle eviction disabled it held
   its composition's memory until process restart (the apiproxy README recorded this as a known
   limitation).

## Decision

- `SessionWriteBehind` gains a configurable `maxPendingEvents` cap (default
  `DEFAULT_MAX_PENDING_EVENTS = 50_000`, defined once in `write-behind.ts` and re-exported by the
  coordinator). At the cap, `enqueue` drops the incoming event — the retained oldest prefix stays
  contiguous for a later recovery — and reports the overflow once per episode through a new
  `reportOverflow` callback until the queue drains below the cap. The coordinator validates the cap
  (positive safe integer), wires `reportOverflow` to a loud warn, and the PostgreSQL provider exposes
  `maxPendingEvents` as a validated `Config` field. Normal batches flush within the batching window
  and never approach the cap; it is a safety valve against persistent write failure, not a throttle.
- `session.delete` disposes the gateway's retained `AgentHandle` (`agentHandles`) after the durable
  log delete, detaching the live Session and freeing its memory. The tombstone refuses teardown's
  residual flush gracefully; the detach still runs. Subagent-owned sessions are already refused by
  delete, so the gateway only disposes handles it owns.

## Alternatives considered

**Leave retention unbounded and rely on eviction.** Eviction reclaims an idle session, but a session
whose writes fail persistently may never reach a clean idle/retire state, and eviction can be
disabled. The cap bounds memory regardless of eviction.

**Drop the oldest events on overflow.** That gaps the retained prefix; dropping the incoming event
keeps the oldest contiguous prefix, which is what a later durable recovery replays from the cursor.

**Fail the turn on overflow instead of dropping.** The write-behind sits behind a detached background
path and does not own the turn; surfacing a loud overflow report bounds memory without coupling the
buffer to the agent loop. The root cause (the failing write) is reported separately and must be fixed.

**Add a registry-level eviction for deleted sessions.** A broader seam change; the gateway already
retains the handle, so disposing it on delete is the narrow fix that reclaims the memory immediately.

## Consequences

Persistent write failure no longer grows host memory without bound: at `maxPendingEvents` the buffer
stops admitting and the overflow is logged once per episode. This trades a bounded durability gap
(the dropped events) for process survival under a failure that must itself be fixed; the gap is loud,
not silent. Deleting a session now frees its live Session immediately rather than orphaning it. The
mux/SSE downlink already cleans up on client disconnect (`FrameQueue.iterate` abort → cleanup →
`muxQueues.delete`), and sandbox reclamation is the tool-exec idle self-exit plus terminal-pod reap at
host startup; both were verified, not changed.

## Testing

`packages/session/session-persistence/tests/write-behind.spec.ts` adds a cap case (ten events admitted
with no flush retain only the first three at `maxPendingEvents: 3`, overflow reported once with
`(3, 3)`) and a re-report case (a fresh overflow episode after the queue drains reports again). The
existing large-batch retention case now sets an explicit high cap so it tests retention, not the valve.

`packages/host/apiproxy/tests/api-proxy-idle-eviction.spec.ts` adds a case that creates a session
through the gateway with eviction disabled, deletes it, and asserts the handle was disposed
(`disposed() === 1`) and the agent unregistered — proving the delete path, not the reaper, reclaims it.

## Related

- [A cold prepare degrades a live collision, and idle eviction disposes inside the session's authority](2026-12-07-prepare-live-collision-and-eviction-scope.md)
  fixes the resume collision and the eviction authority that produced the stuck session this note bounds.
- [Idle-agent eviction](../architecture/2026-12-04-idle-agent-eviction.md) owns the reaper and the
  retained `agentHandles` this note's delete-time disposal reuses.