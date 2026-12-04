# Agent Note: Workspace registry bounds loaded partitions with LRU eviction

Status: implemented

## Problem

The workspace registry keeps one `PartitionState` per request partition (`tenant.user`), each holding the entity cache, header index, session-path maps, and an open storage domain. The `partitions` Map grew without bound: a many-user deployment accumulated one live partition per user ever touched, retaining memory and open domains for the process lifetime. Under many concurrent users this is a slow memory leak that ends in heap exhaustion.

## Decision

Bound the loaded partitions with least-recently-used eviction, mirroring the session projection cache's `maxLoadedPartitions` mechanism:

- `Config.maxLoadedPartitions` (natural, min 1, default 16; the tenant spine sets 16) caps how many partitions stay loaded.
- The `partitions` Map's iteration order is the eviction order; a hit re-inserts the key (most recently used), and loading a partition past the budget evicts the least recently used one, never the ambient partition the caller is about to use.
- Eviction awaits the partition's `operationTail` (its queued mutations drain) then closes its domain. `Domain.close` is idempotent and drains queued writes, so eviction loses no write and never double-frees with the fiber disposer.
- The evicted partition's durable state reloads on its next use: `initializePartition` reopens the domain and rebuilds the header index and entity cache from storage, so eviction is transparent to callers (a synchronous projection reads empty until the partition is loaded again, exactly as for a never-opened partition).

The domain lifecycle moved from a per-domain `ctx.effect` to a `close` handle on each `PartitionState` plus one fiber-scoped disposer that closes every loaded partition and any in-flight open. A failed initialization closes its own domain before rethrowing. This keeps eviction from retaining closed domains through lingering per-domain effect closures.

## Alternatives considered

- **Leave the Map unbounded.** Simple, but retains one partition per user forever — the leak this note removes.
- **Evict on a timer.** Adds a lifecycle timer and races in-flight operations; evicting on load past a budget is deterministic and needs no timer.
- **Keep per-domain `ctx.effect` and close on eviction.** The lingering effect closure retains the closed domain until fiber dispose, defeating the memory goal; the single disposer plus per-partition close handle releases evicted domains immediately.

## Consequences

A many-user deployment now holds at most `maxLoadedPartitions` workspace partitions in memory; touching a new user evicts the coldest. The cost is a reopen (domain open + header-index rebuild from durable storage) when an evicted user returns — slower, never incorrect, and bounded by the durable listing. The ambient partition is never evicted, so an in-progress request never loses its own state.

## Testing

`packages/workspace/workspace/tests/workspace.spec.ts` adds two partition-scoped cases: loading a third partition past a budget of two evicts the least recently used and reloads it durably with its workspace intact; a budget of one never evicts the ambient partition across switches. The existing lifecycle, bootstrap, rollback, and dispose cases pass unchanged (the two Windows symlink-fixture cases fail only on the platform's symlink privilege, unrelated to this change).

## Related

[Session read paths pay the page](2026-12-04-session-read-paths-pay-the-page.md) and the session projection cache's `maxLoadedPartitions` own the sibling bounded-cache pattern this mirrors.
