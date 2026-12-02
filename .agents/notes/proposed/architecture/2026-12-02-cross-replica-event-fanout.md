# Cross-replica session event fan-out

Lifecycle: proposed. Sandbox ownership by lease (part B) has shipped; the host still cannot serve one session's stream from more than one replica, so `availability.replicas` stays at 1 in practice.

## Problem

A session's live event stream is produced by the replica that runs the turn. `events.mux` inside `ctx.apiProxy` fans out from that process only, so:

- a client that reconnects after its replica is rescheduled attaches to a replica that produces nothing for that session, and the turn looks frozen until it finishes;
- a rolling update of a multi-replica deployment therefore interrupts every in-flight turn, even though the session log in Postgres holds every event already emitted.

The session log is already the durable source of truth: `session_index` plus the per-tenant `session_event` rows survive a replica, and a cold session resumes from them. What is missing is a live path between replicas.

## Proposal

Two additions, both on the existing Postgres connection pool:

1. **Publish at append time.** Where the persistence coordinator commits a batch of session events, issue `SELECT pg_notify('dsh_session_events', '<tenant>:<session>:<seq>')` in the same transaction. Payload stays small and content-free; readers fetch the events themselves.
2. **Subscribe for foreign sessions.** `events.mux` gains a fallback source: when the requested session has no local producer, it (a) replays events above the client's watermark from the session store, then (b) forwards notifications from a dedicated `LISTEN dsh_session_events` connection, fetching each announced event by `(session, seq)`.

The stream then has one shape regardless of which replica runs the turn: replay from the log up to the watermark, then follow. The watermark mechanism already exists for reconnects.

## Constraints and consequences

- **A dedicated connection is required for `LISTEN`.** A pooled statement runner cannot carry a long-lived subscription; the persistence plugin must own one `pg.Client` for the notification channel, with reconnect-and-resubscribe on failure.
- **Notifications are hints, not events.** They carry no payload to lose: a missed notification only delays the stream until the next one, and a replayed gap closes it. Delivery therefore needs no acknowledgement or retry policy.
- **Ordering is by `seq`, never by notification arrival.** Replicas may receive notifications out of order; the reader sorts and de-duplicates on the session sequence it already uses.
- **Cost is one connection per replica**, not one per subscriber: subscribers multiplex over the single channel and filter by session.
- **Backpressure stays where it is.** `events.mux` already parks a slow subscriber; the new source must respect the same signal rather than buffering without bound.

## Rollout

1. Land publish-at-append and the subscription source behind a config flag (`multiReplicaStream`), default off, so single-replica deployments keep today's path and pay nothing.
2. Turn it on in the test environment with two replicas; verify a turn started on replica A keeps streaming after A is deleted.
3. Only then raise `availability.replicas` above 1 in any site values, together with `strategy: RollingUpdate` and the PDB that the chart already supports.

## Rejected alternatives

- **Sticky routing at the ingress instead of fan-out.** Keeps per-session affinity but does not survive a replica going away, which is the case that matters during a rollout; it would also need session-to-replica knowledge in the edge.
- **Redis pub/sub.** A second datastore for one channel, when Postgres is already on every replica and its `NOTIFY` semantics match the "hint, replay to fill gaps" contract.
- **Streaming the session log file over HTTP between replicas.** Reintroduces a second source of truth for order and requires peer discovery, for no capability the log plus `NOTIFY` does not already give.