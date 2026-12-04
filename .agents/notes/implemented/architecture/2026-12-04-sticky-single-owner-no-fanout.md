# Agent Note: Sticky single-owner sessions, no cross-replica event fan-out

Status: implemented

## Problem

The multi-replica work added a cross-replica session event fan-out — `pg_notify` at append, a dedicated `LISTEN` connection per replica, a watermark feed, and a remote source on `events.mux` — so a replica that did not own a session could still serve its live stream, and a cold load could take over after the owner's lease expired. In production this made long tasks feel less stable than the single-owner model: a task's execution could be served, resumed, or disrupted from a replica other than the one running it. The product direction is the opposite: one task runs on one replica; if that replica dies the task stops; a reconnecting client is routed back to the replica that owns the task; and the shared execution layer reclaims itself when nobody uses it rather than being torn down by the tenant layer.

## Decision

The cross-replica session event fan-out chain is removed: the `events.mux` remote source, `RemoteSessionEventSource` / `REMOTE_EVENTS_SERVICE` and the gateway's `remoteSessionEvents` config, `CrossReplicaSessionEvents`, `SessionEventFeed` and its `LISTEN` channel, the store's `readAfter`, and the `pg_notify` issued in the append transaction. A replica serves live events only for the sessions it produces in-process.

What stays is what already enforces single ownership and safe recovery:

- **Single-writer session lease.** Before a cold load becomes a live writer, `commitPrepared` peeks `session_lease`; another pod holding a live lease means this replica does not claim and writes nothing. The CAS claim only takes an absent or expired lease. This prevents two replicas writing the same `(id, seq)` and turning a running turn into an error.
- **Quiet-window crash synthesis.** A cold load synthesizes `turn/end { interrupted }` only when the tail turn has been quiet for `interruptedFreshnessMs`, so a client refreshing onto another replica cannot close a turn that is still running. The closer is committed durably (model-visible ⟺ logged).
- **Cold resume on a new prompt.** Nothing continues a running turn on another replica. After the owner dies, the next `session.prompt` cold-resumes the durable log on the replica the request reaches and starts a new turn from idle.

Routing a reconnect back to the owner is the relay's job: the deployment's StatefulSet + headless service give each replica a stable pod DNS name, and the relay routes `hash(sessionId) % replicas` straight to that pod. The harness provides the foundation and the single-writer gate; it does not implement the relay's routing decision.

## Alternatives considered

- **Keep the fan-out and takeover.** It is what made long tasks feel unstable, and sticky routing makes it unnecessary: a client always reaches the owner, so a non-owner live stream has no consumer. Removed rather than left behind a flag, per the pre-release foundation-over-blast-radius stance.
- **Reject cold resume after owner death ("dies, stays dead").** Harder stickiness, but a user reopening a conversation could not continue it. The product chose to keep cold resume on a new prompt; only mid-turn takeover is rejected.
- **Explicit reference counting for the execution layer.** Rejected by the product in favor of the sandbox's own activity-based idle watchdog: every request reaches the container, so the container is the only place that can see all replicas' usage. See the [shared sandbox non-destructive lifecycle decision](2026-12-04-shared-sandbox-non-destructive-lifecycle.md).

## Consequences

The cost: a rolling update interrupts every in-flight turn (the owner pod stops, the turn stops, the next prompt cold-resumes). This is the accepted trade — stability of a running task over seamless rollout. A client that reaches a replica other than its session's owner sees cold history only, not a live stream, until routing returns it to the owner. The lease-expiry / quiet-window interval means a new prompt may cold-resume on the hash-target replica while the dead owner's lease has not yet expired; the single-writer gate still refuses to claim a lease another pod holds live.

The gain: a running turn has exactly one producer and one live stream, on the replica that owns it; no `LISTEN` connection, notify traffic, or remote-source dedup runs in the steady state; and the failure mode of a dead replica is the simple one the product asked for — the task stops, the durable log survives, a new prompt resumes it.

## Testing

The fan-out's own specs (`session-event-feed`, `session-event-channel`, `notify`, and the `CrossReplicaSessionEvents` assembly cases) are removed with the code. The apiproxy and session-persistence-postgres suites pass; the single-writer lease gate and quiet-window synthesis remain covered by the persistence contract and lease suites. The mux's shared-derivation and per-principal visibility behavior is unchanged and still pinned by `api-proxy-fanout.spec.ts`.

## Related

[Cross-replica session event fan-out](../../rejected/architecture/2026-12-02-cross-replica-event-fanout.md) proposed the chain this removes; [sandbox ownership by lease](2026-12-02-sandbox-lease-multi-replica.md) owns the sandbox lease that stays; [shared fan-out and visibility pushdown](2026-12-04-shared-fanout-visibility-pushdown.md) owns the per-event derivation and per-principal scoping that stay.