# Agent Note: A delta read for `session.history`

Status: implemented

English | [中文](2026-11-26-session-history-delta-read.zh.md)

## Problem

A client that folds the event stream still needs a fallback for a stalled stream: it polls history for the rows it missed. Such a client already knows exactly what it has — the mux polling loop keeps a per-session watermark and a floor for skipped frames — but the only read it could make was "one page older", and a page is cut by **message count**.

Message count cannot bound one long turn. A single `assistant/message` owns every chunk and tool event of that turn, so a `maxMessages: 200` tail page of a session with a hundred thousand events is 10–17 MB, while the gap a poller actually missed is a handful of events. Worse, the host answered that page by inspecting the whole log: `history` reads an attached Session from memory or a cold log through `persistence.inspect()`, and the tail page takes the entire event array before slicing it. Measured on a session with 176k events, one such read raised the tenant host's heap by 20–55 MB and the page it returned was 10–17 MB.

Polling that every few seconds kept the host's old-generation heap climbing: a demo deployment saw `session.history` 130 times per ten minutes, the heap reached Node's default ceiling, the process died with `FATAL ERROR: Ineffective mark-compacts near heap limit` (exit 139, eleven restarts in a day), and — before dying — GC thrash stretched an unrelated 2 MB skill install from 1.4 s to 174 s.

## Decision

`session.history` accepts `afterSeq`: return every event whose `seq` is greater than that watermark, oldest first, **bounded by event count** (`maxEvents`, wire ceiling `HISTORY_DELTA_MAX_EVENTS` = 500) instead of by messages. `hasMore` reports that the gap continues, so the caller polls again from the last `seq` it received. A delta never carries `projections`: the caller folded a baseline before its watermark and that baseline still stands.

`afterSeq` and `beforeSeq` are exclusive, and `maxEvents` requires `afterSeq`; both rules live in `sessionHistoryRequestSchema`, so a request that asks for both directions is refused as a bad request rather than silently interpreted.

The delta slice is taken synchronously from the log the source already holds (`session.events` for an attached session, the inspected events for a cold one) without copying it: `historyCutOf` copies the whole array for the page path, and paying that per poll would recreate the cost this change removes.

## Alternatives considered

**Shrink the page (`maxMessages` 200 → 20)**: rejected. Message-count pages have no upper bound per message, so the gap can still exceed a page; a poller whose missed range starts before the returned window would then never recover those events, because the next tick filters from a watermark that has already moved past them.

**Window the tail page itself** (read the last N events, take the baseline from the projection cache): deferred, not rejected. It would remove the cold-session full-log read that still backs the initial page and the "load older" chain, but it also re-opens `presenterScopeFor`: the transcript renders through the composition the session actually ran (resolved from the log, not the header), and a bounded window can only approximate that unless the last composition switch becomes a checkpoint. Worth doing next; it is not needed for the polling cost this note is about.

**Drop the fallback polling on the client**: rejected. It is the recovery path for a stalled stream, so it must stay; only its cost was wrong.

## Consequences

A recovery read costs kilobytes instead of megabytes, and the host allocates no copy of the log to answer it. Clients that do not send `afterSeq` see exactly the previous behavior — the page path, including `projections` on the tail page, is untouched.

A delta is still served through the same source resolution as a page, so a **cold** session pays persistence inspection once per delta read. That is acceptable because the polling client targets a session with a running turn, which is attached, and because the cold path's full-log read is the deferred tail-window item above.

Client adoption is outside this change: wiring the mux polling loop's watermark into `afterSeq`, and the chat page's step poll into a bounded delta, are separate changes in the consuming application.