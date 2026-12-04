# Agent Note: The host never removes a running shared sandbox

Status: implemented

## Problem

A sandbox — one bare Pod (container-k8s) or one named container (container-docker) per `(tenant, user)` — is shared by every host replica serving that subject. The host's handle cache only knows the address it last resolved; it cannot see another replica executing on the same sandbox. Yet several host paths actively removed the shared resource: `discard()` force-removed the container/Pod on a failed exec (`docker rm -f` / `kubectl delete pod`), the docker fiber teardown force-removed every cached container on replica shutdown, and the k8s replacement path deleted a running Pod once its lease expired. Each of these could destroy an execution world another replica was actively using — a transient exec failure or a rollout on one replica killed a running task on another. This is the instability the product reported after the multi-replica work.

## Decision

The host never removes a running shared sandbox. Reclamation has exactly one authority: the sandbox's own activity-based idle watchdog (`tool-exec.ts`, `idleTimeoutMs` — every request reaches the container, so the container is the only place that sees all replicas' usage; a command in flight is not idle), plus the startup sweep that collects only terminal corpses.

- **`discard()` drops the local handle only.** A failed exec discards the cached address and re-resolves: a still-running sandbox is adopted, a terminal or absent one is replaced. No `rm -f`, no `delete pod`.
- **Teardown drops local handles only.** The docker fiber dispose no longer force-removes cached containers; it settles in-flight starts and clears the cache, matching the k8s teardown that already only cleared handles. A replica exiting never destroys a shared sandbox.
- **`ensureSandbox` adopts any Running/Pending Pod.** A spec-fingerprint mismatch on a running Pod logs a warning and keeps the old spec until the sandbox exits idle; the next start after that builds the current spec. Only a terminal Pod is deleted and rebuilt. The lease-gated `claimForReplacement` delete-running path is removed.
- **docker `startContainer` adopts a running same-name container** (inspect state → running: reuse; stopped: clear then run; missing: run). It never force-removes a running container.
- **Readiness failure no longer deletes the Pod.** `confirmOrRelease`'s delete-on-failure is removed; the next `ensure` re-adopts and re-probes. A Pod that never becomes ready stays until it reaches a terminal phase (reaped by reconcile/startup) or an operator intervenes.

The tenant layer's relationship to the execution layer is therefore: look up / acquire a usable sandbox (`ensureSandbox`), use it, drop the local handle when done — never own or destroy the shared resource.

## Alternatives considered

- **Explicit reference counting (a `sandbox_reference` holder table or an in-sandbox acquire/release protocol).** Rejected by the product: a host-side refcount cannot see another replica's usage without every replica registering and heartbeating, and the activity-based idle watchdog already answers "is anyone using this" correctly because every request reaches the container. The watchdog is kept as the reclamation authority.
- **Keep active deletion as a cleanup safety valve.** It is what destroyed shared executions. A never-ready Pod is left to terminal-phase reaping or operator action instead — the accepted cost of never deleting a resource another replica might be using.

## Consequences

The cost: a Pod stuck Pending (never ready, never terminal) is not auto-removed; it blocks that subject until an operator clears it, and the readiness-failure path no longer self-heals by deletion. A running sandbox keeps its old spec through a rolling upgrade until it exits idle, so "config changed" and "actually running" are intentionally inconsistent for that window (logged). A PTY opened through the runtime CLI exec does not register activity with the tool-exec idle watchdog, so a sandbox used only interactively could idle-exit — a known gap deferred out of this pass (agent task execution goes through `/exec`, which does register activity).

The gain: a transient exec failure, a replica shutdown, or a rollout no longer destroys a sandbox another replica is using; a running task's execution world survives until it is genuinely idle. The failure mode is the simple one the product asked for — the sandbox reclaims itself when nobody uses it, and the host only ever drops its own handle.

## Testing

`container-docker/tests/docker.spec.ts` and `container-k8s/tests/runtime.spec.ts` pin the non-destructive contract: discard, readiness failure, transport failure, and fiber dispose each leave the shared container/Pod in place (`deletes() === 0`) and re-adopt a running sandbox on the next resolve; a fingerprint-mismatched running Pod is adopted with a warning, not replaced; only terminal sandboxes are reaped. The container-docker, container-k8s, and container-transport suites pass (209 tests), and the three packages typecheck.

## Related

[Sticky single-owner sessions, no cross-replica event fan-out](2026-12-04-sticky-single-owner-no-fanout.md) owns the session-side stickiness this complements; [sandbox ownership by lease](2026-12-02-sandbox-lease-multi-replica.md) owns the lease that still coordinates terminal reaping and orphan adoption.