# Agent Note: The fan-out derives once, and visibility is enforced at enqueue

Status: implemented

## Problem

The mux stream fanned every session event out to every connection, and each connection paid the full derivation: its own `session/event` listener parsed tool arguments, ran the presenter (`viewFor`), maintained its own open-call pairing table, and backscanned the session's whole in-memory log on a table miss; the fetch carrier then serialized the same event once per connection; and the multi-tenant carrier parsed every serialized frame again to drop the sessions its principal did not own — frames of other tenants were computed, serialized, and parsed only to be discarded. The cost was O(connections × events) presenter work and O(connections × events) JSON round trips, on the one event loop serving every tenant. A cross-replica batch additionally scanned `ctx.sessions.list()` per batch per connection to decide whether a local producer already owned the session.

## Decision

Derivation is shared, and scoping happens before queuing:

- **One open-call table per process.** A single feeder listener on `session/event` maintains the tool/call pairing table (cleared on `turn/end` and `session/disposed`); every subscription reads it. The pairing is a fact about the session's open turn, not about one subscriber.
- **One envelope per event.** `liveEventEnvelope` computes the render intent once and caches the envelope in a `WeakMap` keyed by the event object, so every visible subscription receives the same immutable envelope. The fetch carrier's `encodeFrame` likewise caches the serialized SSE unit per envelope object: an event pushed to N connections is stringified once.
- **Visibility is a subscription property.** `runWithSessionVisibility` (exported from `dsh-host-apiproxy`) enters a request-scoped predicate through `AsyncLocalStorage`; `events.mux` / `events.host` capture it at open time into the `FrameQueue`, and every session-scoped push goes through `pushVisible` / `accepts` — a frame of a session the predicate refuses is dropped before it is queued or serialized. `host/archived-sessions-changed` carries only the admitted ids. The multi-tenant carrier enters its `owns()` predicate around the stream delegation and passes the byte stream through untouched; the carrier's former per-frame parse/filter/re-encode stage (`scopedSseBody`) is removed.

The mux serves only the sessions this replica produces in-process; the cross-replica remote source that once supplemented it is removed by the [sticky single-owner decision](2026-12-04-sticky-single-owner-no-fanout.md).

Absent a predicate (single-user carriers, direct in-process callers) every session is visible — exactly the gateway's own visibility, so the single-user product is unchanged.

## Alternatives considered

- **Keep the carrier's byte-level filter as defense in depth.** It re-parses every frame of every connection — the exact per-connection cost being removed — to enforce a decision the gateway can enforce at enqueue. The repo's rule is to enforce a decision in the operation that makes it; the enqueue is that operation, and the carrier's predicate is the same `owns()` it used to filter with.
- **One gateway instance per tenant.** Eliminates cross-tenant fan-out by duplication, but duplicates the whole host composition (tools, presets, registries) per tenant and breaks the shared-gateway contract every carrier wraps.
- **A `TransformStream` scoping stage.** Expresses the filter by buffering internally — the unbounded-queue shape the [backpressure decision](../bug-fix/2026-11-03-stream-fanout-backpressure.md) removed.

## Consequences

The cost: the carrier trusts the gateway's scoping, so a gateway double in a carrier test must implement the same visibility contract (the agent-http test gateway captures the ambient predicate at open time, exactly as the real gateway does). Shared envelopes mean every subscription receives the same `rpcId` for a pure push frame; answerable frames (approval/question requested) keep their stable registry-minted ids, which is what clients echo to `respond`, so sharing changes nothing a client correlates on.

The gain: presenter work and serialization are O(events) regardless of connection count; a connection receives only its principal's sessions, so a tenant's suspended tab no longer queues other tenants' events at all; and the carrier's SSE path is a pass-through with no per-frame JSON work.

## Testing

`packages/host/apiproxy/tests/api-proxy-fanout.spec.ts` pins the two sharing contracts: a counting presenter runs once for an event delivered to two subscriptions, and a subscription opened under a visibility predicate receives only the admitted session's baseline and event frames on mux and only its session-added/removed frames on host. `packages/tenant/agent-http/tests/agent-http.spec.ts` keeps the cross-tenant scoping assertions end-to-end through a gateway double that honors the ambient visibility. The apiproxy and agent-http suites pass.

## Related

[Stream fan-out backpressure](../bug-fix/2026-11-03-stream-fanout-backpressure.md) owns the pull-driven, bounded-queue posture this builds on; its carrier-stage facts are updated to the pass-through this decision ships.