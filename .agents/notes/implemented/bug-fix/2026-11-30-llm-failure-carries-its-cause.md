# Agent Note: A recorded LLM failure carries the whole cause chain

Status: implemented

English | [中文](2026-11-30-llm-failure-carries-its-cause.zh.md)

## Problem

A report-generation session on the 171 demo host ended its turn after `TRANSPORT`, and the session log
recorded exactly:

```json
{ "code": "TRANSPORT", "message": "DeepSeek API stream from https://api.deepseek.com failed" }
```

That sentence cannot be acted on. The request failed six times over 96 minutes — one attempt ran 36
minutes while emitting eleven thousand reasoning deltas — and the log could not say whether the peer
hung up (`ECONNRESET`), the path went quiet (`ETIMEDOUT`), the socket closed from the other side
(`UND_ERR_SOCKET`), or the body simply ended early. Those four are different incidents with different
fixes, and the distinction existed only on the live `cause` that the durable record dropped.

Three hypotheses died for want of that one fact: the first guess was output limits, then upstream
long-generation caps, then network. Measurement ruled each out (`max-tokens` never fired in that case,
an attempt produced at most 26 KB of text, no `ECONNRESET` was ever recorded) but only after the
incident had gone cold.

## Decision

Two changes, both about what survives into the log:

- `normalizeLlmFailure` — the single funnel every adapter failure passes through — renders the recorded
  message with `errorChain`, so `failure.message` is the wrapper **plus** every distinct cause. It
  applies to the carried-facts branch too (an `LlmError`'s own `failure`), which previously short-
  circuited to the bare message. A chain that collapsed to `<unrenderable value>` falls back to the
  plain message, so hostile coercion cannot replace a real failure.
- The DeepSeek adapter retains the upstream's `x-request-id` / `x-deepseek-request-id` for a **stream
  that dies after the headers arrived**. Non-2xx failures already carried it; the mid-body case did
  not, because the `Response` lives inside `request()` while the failure is labelled in `stream()`.
  The id is read where the headers are and attached where the failure is constructed.

## Alternatives considered

**Add a structured `causeCode` field to `LlmFailure`.** It would let a dashboard group by errno without
parsing text. Rejected for now: `LlmFailure` is a wire type validated by `llm/retry` invariants and
mirrored in the SDK projections, and one rendered string answers the question this incident asked. If
grouping becomes a real need, the field is additive.

**Enrich the message inside the adapter instead.** Each adapter would then have to remember to compose
a chain, and the ones that forget would keep logging bare wrappers — the exact asymmetry that produced
this note. The funnel already exists and sees every failure.

**Truncate the rendered chain to a fixed budget.** Logs are read by humans under pressure and by the
operator hunting one incident; a truncated cause would recreate the problem for exactly the long chains
that carry the most information.

## Consequences

- `turn/end`, `llm/retry`, retry diagnostics, and every notice derived from a failure now name the
  transport-level reason, e.g. `DeepSeek API stream from … failed: terminated: other side closed`.
- Recorded messages are longer, and a chain that repeats its wrapper still renders once (`errorChain`
  skips verbatim repetition).
- A mid-body stream failure now carries the provider request id, which is the only handle a provider
  support desk can use to find the request.

## Testing

`packages/llm/llm/tests/adapter-failure.spec.ts` pins the rendered chain
(`DeepSeek API stream failed: terminated: other side closed`) and that provider facts — `status`,
`requestId`, `code` — survive the message replacement; the hostile-coercion cases still resolve to the
plain fallback.

`packages/llm/llm-deepseek/tests/adapter.spec.ts` asserts both transport shapes carry a cause in the
message, and adds a case where the mock response sets `x-request-id` and the mid-body close surfaces it
as `failure.requestId`. The mock server gained per-behavior response headers to make that possible.

## Related

- [Sandbox readiness waits for the tool-exec port](2026-11-30-sandbox-ready-waits-for-tool-exec.md) is
  the same lesson one layer down: a transport failure was being logged as `TypeError: fetch failed`
  with the errno discarded.
- [Error cause chain diagnostics](2026-07-20-error-cause-chain-diagnostics.md) introduced the
  `errorChain` renderer this note makes mandatory for adapter failures; that note covered reporting
  boundaries, this one covers the durable record.
- [Provider retry policies](../feature/2026-07-24-provider-retry-policies.md) decides retries from
  `failure.code`, which is why the rendered message only had to be made complete rather than routable.