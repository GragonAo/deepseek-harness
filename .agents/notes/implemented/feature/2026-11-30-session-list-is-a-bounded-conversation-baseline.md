# Agent Note: `session.list` is a conversation baseline, and it is bounded

Status: implemented

English | [中文](2026-11-30-session-list-is-a-bounded-conversation-baseline.zh.md)

## Problem

The demo host on 171 (`dsh-demo`) answered `session.list` in 1.8–3.3 s with 271 KB for one case, and
the frontend showed `DshCallError: DSH 宿主不可达: timeout` against the bridge's 30 s read budget. Three
facts came out of the measurements:

- The case held **318 sessions, 294 of them delegated runs** (`parentSession` set), and `session.list`
  returned them all. The client hides delegated rows again in its sidebar, so nearly every row in that
  payload was work thrown away on both ends.
- Cost was not row count but **per-row enrichment**: every cold session returned gets a projection read
  (`coldListProjections`) and possibly a blankness probe, so an unbounded answer is O(case size) storage
  reads per sidebar refresh.
- The host process was saturated at one core while doing that (profile: 33 % in the reactive proxy
  `get`, 26 % in GC), so a refresh that normally took 2 s could queue behind turns and cross 30 s.

## Decision

`listVisibleSessionSummaries` — the baseline behind both `session.list` and `session.search` visibility —
applies two bounds:

- **Delegated runs are not conversations.** A header with `parentSession` or `origin: 'subagent'` is
  filtered out of both sources (attached memory and persistence). They remain first-class sessions: the
  `host/session-added` frame still carries their `parentSessionId`/`origin`, their history is readable
  through `subagents.history`, and the roster through `subagents.list`.
- **The answer is capped at `sessionListLimit`** (`ApiProxyDefaults`, default `200`, newest by
  `createdAt` first). The cap is applied **before** cold enrichment, so a case with thousands of sessions
  costs the cap and not the case; the same limit bounds the merged answer, because attached sessions can
  exceed it too.
- **A backend with an index answers the page itself.** `SessionPersistence.listIndexPage` returns the
  newest-first rows from the store's own index (`started`, `lastPromptAt`, `updatedAt`, `parentSession`,
  `origin`, `cwd`), so ordering, the delegated-run filter, the page bound, and blankness are one indexed
  read instead of a `session_meta` walk plus a per-row existence probe. The PostgreSQL tenant store —
  the deployment that saw the incident — implements it over `session_index`, which it already maintains
  in the same transaction that appends the events advancing those facts. The base class returns
  `undefined` ("no index here"), and the caller falls back to the previous path; JSONL keeps no index and
  the seams' test doubles are unaffected. Titles still come from the projection column, bounded by the
  page limit, because they are not an index fact.

## Alternatives considered

**Filter in the jeecg bridge instead of the host.** The bridge could drop `origin: 'subagent'` rows after
receiving them, which would fix the payload but not the cost: the host would still enrich every delegated
session before the bridge throws them away.

**Page `session.list`** (`limit`/`offset`, or `updatedSince`) instead of a single capped baseline. That is
the natural next step once someone needs to browse deep history, but it changes the reconnect contract
(list is the authority a client trusts after a restart) and the search visibility set, so it is a larger
change than the two facts above justify today. `session.search` already covers "find an old conversation".

**Keep listing delegated runs** so the stock client can nest them under parents. That client contract
already exists through `subagents.list`, which returns labels and live state per parent, and the sidebar
nesting was the only consumer — one that hides them again.

## Consequences

- A sidebar refresh now costs at most `sessionListLimit` enrichment reads regardless of case size, and its
  payload no longer contains rows the client discards.
- A deployment that wants the old behaviour passes a larger `sessionListLimit` (a test does exactly that
  to keep exercising the 32k-visibility-set path).
- `session.search` inherits the bound: hits outside the newest `sessionListLimit` conversations are not
  visible, matching what the list shows.
- Clients that relied on `session.list` to discover delegated children must use `subagents.list`; the
  `host/session-added` frame still announces new children as they appear.

## Testing

`packages/host/apiproxy/tests/api-proxy-cold.spec.ts` pins both bounds: a `parentSession`/`origin:
'subagent'` cold row is absent from the listing, and with `sessionListLimit: 2` over six cold sessions the
answer carries the two newest while `locate()` is called exactly twice — the cut rows are never enriched.
A third case gives the seam a `listIndexPage` double and asserts the row order and blankness come from it
while neither `list()` nor `readFrom()` is touched, which is what makes the fast path a fast path.

`packages/host/apiproxy/tests/api-proxy-workspace.spec.ts` keeps the increment frame asserting
`parentSessionId`/`origin` on `host/session-added` while asserting the same child is absent from
`sessions.list`. `packages/host/apiproxy/tests/api-proxy-search.spec.ts` passes `sessionListLimit: 40_000`
to keep its over-SQLite-variable-limit premise, which doubles as coverage for the knob.

## Related

- [Session archive is a registry-global field](2026-07-31-session-archive-global-set.md) is the other
  filter this baseline applies; the archived set still hides rows *after* they are listed.
- [Durable subagent catalog and `list_agents`](2026-07-22-durable-subagent-catalog-and-list-agents.md)
  owns `subagents.list`, the surface delegated runs are reached through now that the conversation
  baseline excludes them.
- [Session list browsing and manual workspace order](2026-07-25-session-list-browsing-and-manual-order.md)
  owns the browsing contract this note deliberately leaves alone: the cap is a bound on one answer, not
  a paging protocol.