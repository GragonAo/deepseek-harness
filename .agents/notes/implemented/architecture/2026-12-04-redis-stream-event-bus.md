# Agent Note: Redis Stream event bus separates execution from delivery

Status: implemented

## Problem

With multiple tenant-host replicas behind a load-balanced Service, a client's `events.mux` connection lands on a random replica, while a session's live turn runs on whichever replica owns it. The cross-replica fan-out that used to bridge this (Postgres `LISTEN` + suffix replay) was removed in favor of sticky single-owner execution, but the relay does not actually sticky-route the cross-session mux stream — so a client connected to a non-owner replica saw no live events. The live stream is produced by the owner's in-memory agent; delivering it to a client on another replica needs a bus, not a routing assumption.

## Decision

Separate **execution** (pinned to one owner by the single-writer session lease; a dead owner's turn stops) from **delivery** (any replica can serve) with a Redis Stream bus (`@deepseek-ai/dsh-session-event-bus-redis`):

- **Publish after durability.** The coordinator emits `session/committed` once a live batch is committed to PostgreSQL; the bus listens (global) and `XADD`s each event to a per-tenant stream `<keyPrefix><tenantId>` with `MAXLEN ~`. Publishing only post-commit keeps the stream a subset of the durable log.
- **Deliver from any replica.** While a mux subscriber is present, the bus `SCAN`s the stream set and `XREAD BLOCK`s it, groups entries by session, dedups by `seq`, and emits `RemoteSessionEventBatch`es through the restored `remoteSessionEvents` source. The mux delivers foreign-session batches (skipping sessions it produces locally, which use the in-process fan-out fast path) under the same per-principal visibility.
- **PostgreSQL stays the source of truth.** Cold history and gaps beyond the stream retention window come from PostgreSQL `readFrom`; a Redis outage degrades only cross-replica live delivery, never durable events.

The single-writer lease and quiet-window crash synthesis are unchanged: execution is still single-owner and "dies, stops"; the bus is read-only delivery and enables no takeover.

## Alternatives considered

- **Postgres fan-out (the previous mechanism).** Single source of truth and no new dependency, but every delivering replica reads PostgreSQL suffixes, multiplying PG read load under many subscribers. Redis Stream serves delivery from memory and scales it independently of the durable store.
- **Sticky routing at the relay (connect the client to the owner).** The purest live stream, but the cross-session mux has no sessionId to route by, the relay implements no ownership routing, and a user's sessions can span replicas. It needs relay-side work and a per-user affinity scheme; the bus achieves the same client-visible result without it.
- **Per-session streams.** Cleaner per-session cursors but many keys and `SCAN` overhead; a per-tenant stream with a sessionId field keeps one `XREAD` per tenant and groups in the bus.

## Consequences

The cost: Redis is a new runtime dependency and a second (hot, bounded) copy of recent events; consistency rests on publish-after-commit plus PostgreSQL fallback, and the stream retention window bounds how far back live resume can go. The delivery watermark is bus-global per session, so a newly arrived subscriber gets events committed after it subscribes (earlier history from the cold read). The mux `since` resume cursor is not yet wired to a stream last-id; reconnecting clients re-baseline and refetch the tail.

The gain: a client sees the live stream regardless of which replica it connects to, without relay routing changes; delivery load moves off PostgreSQL onto Redis; execution remains single-owner and stable.

## Testing

`packages/tenant/session-event-bus-redis/tests/bus.spec.ts` pins publish-on-committed (correct tenant key/fields/MAXLEN, skip without a tenant) and subscriber grouping/seq-dedup/incremental delivery against a Redis double. The apiproxy and agent-http suites pass with the restored remote-source plumbing; the bus package and tenant-app typecheck.

## Related

[Sticky single-owner sessions, no cross-replica event fan-out](2026-12-04-sticky-single-owner-no-fanout.md) owns the single-owner execution this bus complements; [shared fan-out and visibility pushdown](2026-12-04-shared-fanout-visibility-pushdown.md) owns the per-event derivation and per-principal scoping the delivery reuses.