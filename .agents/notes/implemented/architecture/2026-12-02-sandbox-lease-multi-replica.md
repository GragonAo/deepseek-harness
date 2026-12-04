# Sandbox ownership by lease, for multi-replica tenant hosts

Status: implemented (part B). The event-bus fan-out (part D) was built and then removed in favor of sticky single-owner routing; see [sticky single-owner sessions, no cross-replica event fan-out](2026-12-04-sticky-single-owner-no-fanout.md).

## Problem

`dsh-tenant-host` could only ever run one replica. Sandbox Pods are shared by every host instance serving the same `(tenant, subject)` pair, and the only rule for deleting them was "delete terminal Pods, adopt the rest". With two replicas that rule is wrong in the destructive direction: each replica may replace a Pod the other is actively using, so a rollout or a node eviction of one replica silently kills running sessions on the other.

The host also had no way to notice that a sandbox it still holds is no longer its own, and no way to clean up a Pod after a host process disappears without its teardown running.

## Decision

Ownership of a sandbox is a row in Postgres, not an in-memory fact:

- `sandbox_lease(sandbox_id PK, tenant_id, user_id, owner_pod, generation, granted_at, renewed_at, expires_at)`, materialized idempotently by `PostgresSchema.ensureLease()`.
- `SandboxLeaseClient` (`@deepseek-ai/dsh-session-persistence-postgres`) offers four operations, each one CAS statement:
  - `claim` — `INSERT … ON CONFLICT DO UPDATE … WHERE expires_at < now()`: only an absent or expired lease can be taken; every takeover bumps `generation`.
  - `renew` — conditional on `owner_pod` **and** `generation`; `false` means ownership was taken over.
  - `release` — deletes only the caller's own generation.
  - `listTenant` / `listAll` — for reconciliation.
- `container-k8s` takes the client through a `SandboxLeasePort` config seam (dependency inversion: the provider does not import the pg package, and tests inject a fake). With `lease` omitted, every new code path is a no-op and the provider behaves exactly as before.
- `reconcileOnce()` runs at startup (after the terminal-Pod sweep) and every `reconcileIntervalMs` (default 15s). It treats the Kubernetes Pod list as the source of truth and covers four directions: adopt an orphan Pod with no live lease; leave a Pod alone while another replica's lease is live; delete terminal Pods and then release the lease; release leases whose Pod is gone.
- A replica renews the leases it holds during reconciliation. A failed renewal drops the local reference (`sandboxes` cache entry) instead of continuing to drive a sandbox that now belongs to another replica.
- Replacement of an existing sandbox (spec-fingerprint change) first claims the lease; when another replica holds a live lease, the provider adopts the Pod instead of deleting it.

## Why the tenant set is a union

The first implementation derived the tenants to reconcile from the Pod list alone. A tenant whose Pods had all disappeared but whose leases remained was therefore never visited, and those leases stayed behind until their owner process happened to restart — permanently blocking takeover by any other replica. Reconciliation now iterates `pods ∪ leases`, which is what `listAll()` exists for.

## What this does not solve

Session event streams are pinned to the replica that produces them: `events.mux` serves only in-process sessions, and a client reaches its session's owner through the relay's sticky `hash(sessionId) % replicas` routing. A running turn is not continued on another replica; if the owner dies the turn stops and the next prompt cold-resumes the durable log. The cross-replica fan-out that would have served a running turn from a non-owner was removed by that decision, so the chart's `availability.replicas` scales serving capacity without migrating in-flight turns.

## Rejected alternatives

- **`helm`-level leader election / active-passive replicas.** Leaves the capacity problem unsolved: the passive replica still serves no traffic, and long-lived SSE connections cannot be handed over.
- **Kubernetes owner references or a controller.** The Pods are intentionally bare (no controller) so that any replica may adopt one; an owner reference would pin each Pod to the replica that created it and rebuild the destructive conflict the lease removes.
- **A Redis lock instead of Postgres.** A second datastore for a row that lives next to the session index; the session store already owns a pool on every host.