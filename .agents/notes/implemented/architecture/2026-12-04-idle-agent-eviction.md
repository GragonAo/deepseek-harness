# Agent Note: Idle-agent eviction reclaims live session memory

Status: implemented

## Problem

Each live agent holds its session's full event log in memory, and the gateway kept every agent it created live for the process lifetime. The heap-pressure admission gate stops new sessions from exhausting the heap, but under sustained load it can only wait and then reject — it reclaims nothing. Idle agents (a user who finished a task and walked away) kept their logs resident indefinitely.

## Decision

The gateway evicts idle agents back to cold storage, complementing the admission gate (the gate prevents exhaustion; eviction reclaim keeps the host usable under sustained load):

- `ensureSession` captures the `AgentHandle` of each agent it creates or resumes (`agentHandles`), records its last use (`agentLastUsed`), and refreshes that timestamp whenever a live agent is returned.
- A reaper (`agentReapIntervalMs`, default 60s) scans the handles and disposes any whose agent is `idle` and whose last use is older than `agentIdleTimeoutMs` (tenant spine: 5min; 0 disables). `AgentHandle.dispose()` is the ordered teardown — it stops the loop, awaits its exit, unregisters the agent, removes its session from the store, and unwinds the scoped world — so eviction releases the log through the same path as any owner disposal.
- Eviction marks the session in `agentEvictions` before disposing; `ensureSession` awaits an in-flight eviction before its live check, so a prompt arriving mid-eviction waits for the teardown and then resumes the identity from persistence instead of racing a half-removed session. A running agent is never evicted; a recently used one is not yet past the budget.
- `session/disposed` clears the handle and last-use entries, so an agent disposed elsewhere leaves no stale reaper target.

The next prompt for an evicted identity finds no live agent and resumes it from PostgreSQL through the existing cold-resume path; the model-visible⟺logged invariant and the single-writer lease are untouched because eviction uses the standard disposal and resume mechanisms.

## Alternatives considered

- **Heap-pressure gate alone.** Prevents the crash but rejects prompts under sustained pressure; eviction reclaim is what keeps admission flowing.
- **Compaction of the live log.** Reduces a session's memory without detaching it, but is a larger feature and changes the log; eviction reuses the existing cold-resume path unchanged.
- **A separate reaper plugin owning the handles.** The handles are created in `ensureSession`; keeping the map and reaper beside their owner avoids exposing dispose capabilities across a service boundary.

## Consequences

Idle sessions release their logs after the idle budget, bounding live memory by recent activity rather than by every session ever opened. The cost: returning to an evicted session pays a cold resume (reload from PostgreSQL) instead of hitting a live agent — slower, never incorrect. Eviction is disabled by default (`agentIdleTimeoutMs: 0`); only the tenant spine enables it, so single-user and test compositions are unchanged.

## Testing

`packages/host/apiproxy/tests/api-proxy-idle-eviction.spec.ts` pins disposal of an agent idle past the budget, no eviction of a running agent, and no eviction when the budget is disabled. The apiproxy suite passes with the handle capture and eviction-await wiring; the host aggregate typechecks and the changed files lint clean.

## Related

[Heap-pressure admission gate](2026-12-04-heap-pressure-admission-gate.md) owns the admission side this reclaim complements; [workspace registry LRU](2026-12-04-workspace-partition-lru.md) owns the sibling bounded-memory pattern.
