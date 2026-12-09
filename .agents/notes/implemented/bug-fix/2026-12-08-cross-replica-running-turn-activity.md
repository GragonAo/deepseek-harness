# Agent Note: Cross-replica running comes from a turn heartbeat on the session lease

Status: implemented

English | [中文](2026-12-08-cross-replica-running-turn-activity.zh.md)

## Problem

`session.list` derived `running` from process memory: attached rows read `agent?.status`, cold rows hardcoded `false`. A case-level list carries no `sessionId`, so a multi-replica deployment's relay cannot hash-route it and it lands on an arbitrary replica. A replica that does not hold the session answered `running: false` for a turn that was running on another replica. The jeecg bridge client treats that answer as authoritative and finalizes the live bubble — the loading animation disappears mid-turn and the user reads the task as dead. Long quiet tool windows (a report skill polling review subagents with `sleep 100–150`) hold the false state visible for minutes because no event arrives to correct it. Incident: 171 demo (`dsh-demo`, two `dsh-tenant-host` replicas), 2026-12-08, a 72-minute report turn.

## Decision

The [single-writer session lease](../architecture/2026-12-04-sticky-single-owner-no-fanout.md) gains a turn-activity column, `session_lease.turn_heartbeat_at` (nullable `timestamptz`, added idempotently for deployed tables). While an agent is `running`, the holder's `api-proxy` calls `SessionPersistence.heartbeatTurn` immediately on the status transition and every `TURN_HEARTBEAT_MS` (10s, well under the 30s lease TTL); the coordinator claims the lease if it does not hold it yet — a fresh session's first turn never goes through the cold-load claim, and the agent running here is the legitimate writer — then refreshes the lease and the mark (`SessionLeaseClient.renewTurn`), and drops local state when the renewal loses ownership, exactly like the write-path renewal. A claim that fails because another replica holds the lease live is a no-op. On the idle transition it calls `clearTurnHeartbeat` (`clearTurn` sets the mark NULL, keeping the lease for ownership). `session/disposed` stops the beat.

`SessionLeaseClient.runningAmong(ids)` answers which sessions have a fresh mark and an unexpired lease; `SessionPersistence.runningAmong` exposes it (default: empty set; `heartbeatTurn`/`clearTurnHeartbeat` default: no-op). `listVisibleSessionSummaries` collects the page's cold ids and patches `running` from one bounded `runningAmong` call; attached rows keep the live agent status. A crashed holder stops beating and the record expires within the TTL, so every replica reads not-running again without contacting the holder; a finished turn clears immediately, so there is no running tail after `turn/end`.

## Alternatives considered

**Relay fan-out merge.** Fan `session.list` to every replica and merge rows preferring `running: true`. Implemented in the jeecg bridge first, then withdrawn: it fixes the symptom one layer above the truth, doubles the host load of a call already prone to 30s timeouts on the demo host, and leaves every other consumer of the running fact with the same defect.

**A Redis running registry.** The harness ships an optional [Redis Stream event bus](../architecture/2026-12-04-redis-stream-event-bus.md), but the affected deployments configure no Redis; a running-key registry would add a deployment dependency and a second heartbeat beside the lease that already records ownership. The lease is the single source of truth and lives in the PostgreSQL every replica already shares.

**Event-log-derived running (an open-turn projection).** A hard crash writes no `turn/end`, so the log says running until some attach repairs the tail — no self-healing. The heartbeat's TTL expiry heals crashes on its own.

**Live lease alone as running.** Write-path renewal only happens on flush; the quiet tool windows that caused the incident expire the lease mid-turn, and an idle-but-attached agent holds the lease until the idle reaper. Both misreport; the explicit turn mark, keyed on agent status, is the fact the list wants.

## Consequences

Any replica answers `running` correctly from one bounded query; the [bounded conversation baseline](../feature/2026-11-30-session-list-is-a-bounded-conversation-baseline.md) gains one indexed read per list, not one per row. The cost is one lease-row update per 10s per running session, and the lease now also survives quiet windows of a running turn (an ownership stability side benefit). `SessionSummary.running` keeps its wire shape; its contract widens — cold sessions can be true. Backends without a lease port keep the previous behavior (cold false). The heartbeat interval is a protocol-coupled constant beside the lease TTL, not a deployment knob.

## Testing

`packages/tenant/session-persistence-postgres/tests/session-lease.spec.ts` pins the `renewTurn`/`clearTurn`/`runningAmong` SQL shapes, the empty-input no-query path, and the idempotent column migration; `plugin.spec.ts` pins the shared-pool query and the no-held-lease no-ops. `packages/session/session-persistence/tests/turn-heartbeat.spec.ts` pins the coordinator seam: no port / unsupported port no-ops, claim-then-renew when unheld (a fresh first turn), no-op when another replica holds the lease live, held renewal with owner+generation, ownership loss dropping state, and clear keeping the lease. `packages/host/apiproxy/tests/api-proxy-turn-heartbeat.spec.ts` pins immediate mark, timer beat, idle clear-and-stop, disposal stop, and swallowed heartbeat failures; `api-proxy-cold.spec.ts` pins cold running from `runningAmong` on both the index-page and legacy paths.

## Related

- [Sticky single owner, no fan-out](../architecture/2026-12-04-sticky-single-owner-no-fanout.md) owns the lease this note extends; execution stays pinned to one replica.
- [Sandbox lease multi-replica](../architecture/2026-12-02-sandbox-lease-multi-replica.md) is the same lease pattern for sandboxes.