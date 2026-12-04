# Agent Note: Heap-pressure admission gate backpressures session loading near the heap limit

Status: implemented

## Problem

Each live agent holds its session's full event log in memory. The gateway brings a cold session into memory on resume and creates a new one on first prompt, with no bound on how many sessions are live at once. Many concurrent long sessions can exhaust the V8 heap — the historical exit-139 crash. The bounded caches (workspace partitions, projection partitions, prepared sessions) cap their own memory, but nothing capped the live agents themselves.

## Decision

Add a heap-pressure admission gate (`@deepseek-ai/dsh-memory-guard`, `ctx.memoryGuard`) the gateway consults before bringing another session into memory:

- `admit()` reads the heap used fraction (`process.memoryUsage().heapUsed / v8.getHeapStatistics().heap_size_limit`). Below `heapFraction` (default 0.9) it resolves immediately — zero cost on normal load. At or above it, it backpressures: polling every `pollMs` (200ms) for garbage collection and the bounded caches to free memory, resolving once the fraction drops, and throwing `MemoryPressureError` if `admitTimeoutMs` (10s) elapses under sustained pressure.
- The gateway calls it in `ensureSession` after the live-agent fast path and before the resume/create paths that load a full log. A live agent already in memory is returned without consulting the gate. Absent the service (single-user deployments), admission is unconditional.
- The tenant spine mounts it at `heapFraction: 0.9`, so a few hundred MB of a multi-GB heap never triggers it; only near-exhaustion does.

The gate owns no lifecycle and evicts nothing — it only gates admission, so it cannot break the model-visible⟺logged invariant or the single-writer lease. It is a pure safety net: under pressure the host slows (waits) or refuses a prompt rather than crashing.

## Alternatives considered

- **Idle-agent eviction (detach to cold on an idle timeout).** Reclaims memory rather than just gating; implemented as the gateway's complementary mechanism (see [idle-agent eviction](2026-12-04-idle-agent-eviction.md)). The gate prevents exhaustion; eviction keeps admission flowing under sustained load.
- **A live-session count cap.** Deterministic but blind to session size (one huge session versus many small ones); the heap fraction adapts to actual memory.
- **Reject without waiting.** Simpler, but refuses prompts that a brief wait would admit; backpressure honors "slower is acceptable" before refusing.

## Consequences

Near the heap limit, new session admission waits for memory to free and then rejects if it does not, preventing exhaustion. With the gateway's idle-agent eviction enabled, sustained pressure frees idle logs and admission keeps flowing; with eviction disabled, admission waits out its budget and rejects (a failed prompt the client retries). The gate is process-global, so one tenant's long sessions can backpressure another's admission. `MemoryPressureError` reaches the caller through the gateway's generic error path; a dedicated retryable wire status is deferred.

## Testing

`packages/guard/memory-guard/tests/memory-guard.spec.ts` pins immediate admission below the fraction, backpressure that releases when memory frees, and rejection after the wait budget under sustained pressure (heap measurement mocked). The host aggregate typechecks with the gateway wiring; the memory-guard package and api-proxy lint clean.

## Related

[Workspace registry bounds loaded partitions with LRU eviction](2026-12-04-workspace-partition-lru.md) owns the sibling bounded-cache reclaim this gate waits on.
