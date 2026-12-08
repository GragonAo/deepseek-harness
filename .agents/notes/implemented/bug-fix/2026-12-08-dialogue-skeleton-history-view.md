# Agent Note: A dialogue-skeleton history view keeps user prompts visible past the reasoning window cap

Status: implemented

English | [中文](2026-12-08-dialogue-skeleton-history-view.zh.md)

## Problem

The multi-tenant chat frontend (ai-zhba `ruoyi-web`) rebuilds a session by paging `session.history`
back from the tail and folding the events into one assistant bubble per turn (reasoning folded into
the thinking chain). To bound memory it stops at `HISTORY_MAX_EVENTS = 20_000` / `HISTORY_MAX_PAGES = 50`.
The host paginates by append-origin message count, and a single long turn contributes hundreds of
`assistant/message` reasoning steps. On a long session the first page already exceeds the event cap,
so the page-back stops before reaching the head — the user's first prompt (a `user/message` near
seq 0) falls outside the loaded window and disappears from the transcript. The reader sees a
partly empty page (reasoning is folded) yet cannot find their own messages.

## Decision

`session.history` gains a `skeleton: true` view. It returns the whole-log dialogue skeleton — every
`turn/start`/`turn/end`, the user's own `user/message` (`source.kind === 'user'`), and each turn's
final `assistant/message` (the answer body) — omitting intermediate reasoning steps and streaming
chunks. The skeleton is small and never paginated (`hasMore: false`). The frontend loads it once on
first screen and merges it with the capped reasoning window by `seq` (dedup), so every user prompt
and final answer is present regardless of where the event cap stopped the window. Reasoning detail
still renders only for the loaded window.

## Alternatives considered

**Round the message-page cut back to the enclosing turn/start.** Rejected: a contiguous window that
holds both the head user prompt and the tail must span the whole turn, so a single long turn loads
tens of thousands of events — the very cost the event cap exists to avoid, and it removes within-turn
reasoning pagination.

**Raise or remove the frontend event cap.** Rejected: the cap bounds browser and host memory on
fourty-thousand-event sessions; removing it reintroduces the heap pressure it was added for.

**Count only user messages toward the page quota.** Still loads the reasoning between anchors and
hits the same event cap before the head; the skeleton must be a separate, cheap, whole-log read.

## Consequences

The user↔assistant dialogue is always visible on first screen, matching the cloud-vendor pattern
(dialogue skeleton primary, reasoning a folded subordinate layer). The skeleton read inspects the
full log once on open (small transfer); the reasoning window stays capped. A skeleton read failure
is fail-soft — the window renders without it rather than blanking the page.

## Testing

`packages/host/apiproxy/tests/api-proxy-history-delta.spec.ts` adds a case asserting the skeleton
keeps turn boundaries, the user prompt and the turn-final answer while omitting the intermediate
reasoning step, with `hasMore: false`.

ai-zhba `src/api/dsh/session.test.ts` adds cases for the skeleton merge: an out-of-window user prompt
is restored and seq-sorted, overlapping events dedup, and `tailOnly` skips the skeleton.

## Related

- The frontend event cap (`HISTORY_MAX_EVENTS`) is the perf bound this view complements; the cap
  stays, the skeleton guarantees the dialogue anchors survive it.