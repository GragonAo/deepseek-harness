# Agent Note: A cold prepare degrades a live collision, and idle eviction disposes inside the session's authority

Status: implemented

English | [中文](2026-12-07-prepare-live-collision-and-eviction-scope.zh.md)

## Problem

On the 171 demo deployment (`dsh-demo`, two tenant-host replicas, idle-agent eviction enabled at
5 min) a resumed session failed every turn at step 0 and the platform retried in a loop:

```
agent error: session=…-mxd1n1wg-… turn=6…12 step=0
  error=SessionPersistenceCorruptionError: stored session "…" failed validation:
  Error: session "…" already exists
session projection cache: turn/end write for "…" failed (cache stays stale): … already exists
session projection cache: detach write for "…" failed (cache stays stale):
  TenantError: no tenant is in scope for this operation; it must run inside an authenticated request
```

Two defects stacked up on the idle-eviction ↔ resume path:

1. **`PersistenceCoordinator.prepare()` turned a live race into fatal corruption.** `agents.resume`
   claims a cold session through `prepare()`, whose `prepareCore` reads the stored log and then calls
   `sessions.prepare(id)`. `sessions.prepare` rejects an id already in the core store with
   `session "…" already exists`, and `prepareCore` wraps every non-format error as
   `SessionPersistenceCorruptionError`. When a concurrent publication enters the session between the
   entry liveness guard and that call, the collision surfaces as a fatal corruption error. `inspect()`
   and `load()` already degrade this exact collision by re-checking liveness in a `catch` and serving
   the live view; `prepare()` had no such fallback, so the resume failed and every retry re-hit it.
2. **The idle reaper disposed outside any tenant authority.** The reaper is a process-level
   `setInterval`; it calls `handle.dispose()` with no request `runWithTenant` scope. Teardown's
   tenant-scoped durable writes — the projection-cache detach checkpoint over `storage-postgres`,
   which resolves `requireTenant()` per operation — then fail closed with `NO_TENANT_IN_SCOPE`, leaving
   the checkpoint stale. `session-persistence-postgres` already captures its `(tenant, user)` binding at
   materialization for late writes; `storage-postgres` supports ambient-scope writes only, so the
   detach write is the unsupported out-of-scope case.

## Decision

- `coordinator.ts` `prepare()` wraps the `preparations.reserve(...)` call in a `catch`: when the reserve
  rejects and `sessions.get(id)` is now live, it throws the same recoverable `cannot prepare session "…"
  while it is live` signal the entry guards use, instead of propagating the corruption error.
  `agents.resume` → `ensureSession` already answers that signal by returning the live agent. A genuine
  cold-read failure (no live session) still propagates unchanged.
- `api-proxy.ts` captures the ambient `(tenant, user)` authority when `ensureSession` creates or resumes
  an agent (`rememberAgentScope`), and the idle reaper re-enters it around dispose:
  `runWithTenant(tenant, () => runWithUser(user, () => handle.dispose()))`. Teardown's tenant-scoped
  writes then resolve the session's own authority. With no captured authority (a platform-scoped or
  single-tenant composition) dispose runs exactly as before. The map entry clears on `session/disposed`
  and in the reaper's `finally`.

## Alternatives considered

**Remove tenant authentication because the services are internal.** Rejected: the JWT proves identity,
but `requireTenant()` is the data-isolation scope every tenant-scoped provider reads to address one
tenant's schema and rows. The host multiplexes many tenants and users; dropping the scope either fails
every operation closed or lets one case address another's data. Removing the JWT also does not fix the
reaper, which runs outside any request scope regardless of how identity is proven.

**Capture the binding inside `storage-postgres` (mirror `session-persistence-postgres`).** A valid
alternative that fixes the detach write at the storage layer, but it changes that backend's deliberate
ambient-scope-only contract. Re-entering the captured authority at the dispose trigger keeps the storage
contract intact and fixes every tenant-scoped teardown write at once, not only the projection cache.

**Let `prepareCore` return the live view instead of throwing.** `prepare()` must return an owned
preparation for publication, not a borrowed view; the caller publishes it. Surfacing the recoverable
live signal lets the existing `ensureSession` fallback return the already-published agent, which is the
correct outcome when another path won the race.

## Consequences

A resume that races a concurrent publication now returns the live agent instead of failing the turn on
`SessionPersistenceCorruptionError`; the retry loop ends. Genuine corruption still rejects. Idle
eviction's teardown writes run under the session's `(tenant, user)` authority, so the projection-cache
detach checkpoint lands instead of warning and staying stale. The apiproxy now reads the tenant
authority seam (`@deepseek-ai/dsh-tenant`, already a declared dependency); a composition without tenant
scope is unaffected because the captured authority is absent and dispose runs unchanged.

## Testing

`packages/session/session-persistence/tests/persistence.spec.ts` adds two cases over the coordinator
vehicle: a reserve rejection with a live session present surfaces `while it is live` and not a
`SessionPersistenceCorruptionError`; a reserve rejection with no live session still propagates the
corruption error.

`packages/host/apiproxy/tests/api-proxy-idle-eviction.spec.ts` adds a case that creates an agent inside
`runWithTenant`/`runWithUser`, evicts it, and asserts the dispose ran under the captured tenant and user.
The three existing eviction cases pass unchanged.

## Related

- [Idle-agent eviction](../architecture/2026-12-04-idle-agent-eviction.md) owns the reaper this note
  fixes; the eviction mechanism is unchanged, only the authority its dispose runs under and the
  prepare collision it could trigger.