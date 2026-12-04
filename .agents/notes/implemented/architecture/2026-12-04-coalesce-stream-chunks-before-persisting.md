# Agent Note: Coalesce streaming chunk deltas before they enter the session log

Status: implemented

## Problem

Every model stream chunk became its own `assistant/chunk` session event: one INSERT, one `pg_notify` broadcast, one client SSE frame. A production task with three parallel subagents pushed the tenant database to ~160,000 event rows per minute, of which `assistant/chunk` was 99.9%; the database grew ~220 MB in ten minutes and long sessions reached 108,554 events in a single log.

The cost is write amplification, not model work: one assistant response of 50,000 characters produced ~50,000 rows.

## Decision

Coalesce adjacent stream deltas **before** they enter the session log, inside the agent loop's streaming consumption (`packages/core/agent-loop/src/chunk-coalescer.ts`, wired at `agent.ts`'s step loop).

`ChunkCoalescer` buffers `text-delta` and `reasoning-delta` chunks that share the same `index` and concatenates their `text`. It flushes on three triggers: accumulated characters reach `maxChars` (512), the next delta arrives after `maxDelayMs` (150 ms), or a non-coalescable chunk (block boundary, tool-call delta, usage, finish) arrives — in which case the buffer is emitted first so event order is preserved. The abort path also flushes, so text the user already saw in the stream stays in the log.

Merging at the producer keeps `seq` contiguous, because the log never sees the unmerged sequence. Consumers are unaffected: delta application over merged chunks yields identical text, and `BlockAssembler` still receives every raw chunk, since it reconstructs message content rather than log granularity.

Row count then depends on the coalescing thresholds instead of the model's token cadence: one 50,000-character response lands in roughly 100 rows instead of 50,000.

## Alternatives considered

- **Drop `assistant/chunk` from the durable log and persist only `assistant/message`.** Largest reduction, but it removes the raw stream from the log, which `chunk-rows.ts` and replay rely on; the completeness promise for a mid-turn crash would weaken.
- **Coalesce inside the persistence backend (merge rows on write).** Would preserve the in-memory log, but merged rows would violate the contiguous-`seq` contract that `load`/`adoptStoredEvents` assert, and readers would need to accept gaps.
- **Cap subagent output.** Addresses one amplification source (runaway generation) rather than the per-chunk row cost.

## Relationship to earlier decisions

[Make packed chunk rows the default JSONL layout](2026-07-26-packed-chunk-rows-by-default.md) states that the log must retain each chunk as a distinct logical event, because live delivery, sequence numbers, `sourceEventSeqs`, replay, cancellation evidence, and UI streaming depend on those boundaries.

That premise is narrowed here, not reversed: the boundaries that matter are the ones a consumer reads. Delta boundaries carry no additional information once their text is concatenated, so consecutive same-index deltas of one block now occupy one event; block boundaries, tool-call deltas, usage, and finish stay distinct exactly as before. `sourceEventSeqs` still names recorded events that reconstruct the same text, and packing remains a storage layout on top of the logical log. The earlier note stays active and authoritative for its own decision.

[Keep assembled assistant messages only](../rejected/simplification/2026-06-20-assembled-assistant-messages-only.md) was rejected for the durable-log completeness it would cost; coalescing keeps every delta's text in the log, so that rejection still stands.

## Consequences

- The log's `assistant/chunk` events are no longer one-to-one with model chunks; `loop.spec.ts` asserts merged deltas re-assemble to the recorded message instead of counting seven events.
- Live streaming granularity to clients is unchanged, because coalescing happens before persistence and the emitted events are what the mux forwards.
- Thresholds are fixed constants (`CHUNK_COALESCING`): they express a persistence granularity, not a deployment policy, so they are not `Config` fields today. Promoting them would need a consumer that varies them per deployment.