# @deepseek-ai/dsh-memory-guard

Heap-pressure admission gate for the multi-tenant host. Each live agent holds its session's full event log in memory; many concurrent long sessions can exhaust the V8 heap. This gate is a safety net the gateway consults before bringing another session into memory: it admits immediately under normal load and backpressures near the heap limit, so the host degrades slowly instead of crashing.

## Model

- `ctx.memoryGuard.admit()` resolves immediately when the heap used fraction is below `heapFraction`. At or above it, the gate waits for memory to free (garbage collection and the bounded workspace/projection caches), polling every `pollMs`, and resolves once the fraction drops below the threshold. If the wait budget `admitTimeoutMs` elapses under sustained pressure, it throws `MemoryPressureError`.
- The gate owns no lifecycle and evicts nothing; it only gates admission. The gateway calls it before resuming or creating an agent (the paths that load a session's full log). A live agent already in memory is returned without consulting the gate.
- Absent the service (single-user deployments), admission is unconditional.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `heapFraction` | `0.9` | Heap used fraction (of the V8 heap limit) at or above which admission backpressures |
| `pollMs` | `200` | Poll interval while waiting for memory to free |
| `admitTimeoutMs` | `10000` | Maximum admission wait before rejecting |

The tenant spine mounts it with `heapFraction: 0.9`, so normal load (a few hundred MB of a multi-GB heap) never triggers it; only near-exhaustion does.

## Model Experience

None: the gate adds no model-visible input. It delays or refuses session admission under memory pressure; it never alters a session's log or a model request.

#### KV Cache effect

None — the gate neither assembles nor sends provider requests.

## Known Limitations and Deferred Work

- **The gate does not itself evict live agents.** It prevents exhaustion by gating admission; reclaiming memory held by idle live agents is the gateway's idle-agent eviction (`dsh-host-apiproxy`'s `agentIdleTimeoutMs`), which disposes idle agents back to cold storage. With eviction enabled, sustained pressure frees memory and admission keeps flowing; with it disabled, admission waits out its budget and rejects.
- **Rejection surfaces as a failed prompt.** `MemoryPressureError` reaches the caller through the gateway's generic error path; a client retries. A dedicated retryable wire status is deferred.
- **Heap fraction is process-global.** The gate reads the whole process heap, not per-tenant usage; one tenant's long sessions can backpressure another's admission. Per-tenant accounting is deferred.
