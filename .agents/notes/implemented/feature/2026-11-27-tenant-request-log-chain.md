# Agent Note: The tenant face's log chain — one correlation id from ingress to every provider

Status: implemented

English | [中文](2026-11-27-tenant-request-log-chain.zh.md)

## Problem

The tenant deployment recorded almost nothing an operator could read. `createTenantApp` mounts no log exporter, and cordis prints nothing on its own: it registers only a bounded in-memory ring buffer, so every `ctx.logger` call in the tenant stack was written to a buffer nobody drains. Providers already logged — `container-k8s` reports pod lifecycle, `mcp-external` recommends reconciliation failures, `tenant-admin-postgres` reports table init, `fs-http` reports unexpected faults — and all of it was invisible.

Even with a sink, the three HTTP faces said nothing about the requests they served. `/api`, `/admin`, and `/files` each logged only their catch-all failure branch: no method, path, status, duration, tenant, or subject. A rejected credential returned 401 and left no trace, so "who was refused, and why" was unanswerable after the fact.

Nothing identified one request either. `@deepseek-ai/dsh-tenant` propagates tenant, user, scopes, and inbound headers through module-level `AsyncLocalStorage` stores, but no store carried a request's own identity — so a line from the sandbox, the Postgres backend, or the MCP client could not be attributed to the request that caused it. The session telemetry backend captures session-log events only; it never sees an HTTP request and its records carry no tenant or subject.

## Decision

**A request's correlation id is one more request-scope authority, owned beside the others.** `@deepseek-ai/dsh-tenant` adds `RequestId`, `runWithRequestId`/`currentRequestId`, and `acceptRequestId`, which adopts a caller's value only when it is a bounded run of visible ASCII and mints a UUID otherwise: an inbound id reaches the access log and the response header, so log injection and oversized headers are rejected at that one gate. Headers, tenant, user, scopes, and request id therefore share one mechanism and one home.

**One shared ingress observer, neutral about transport.** `observeRequest` mints or adopts the id, enters its scope, and records two access lines — `request.start`, and `request.end` carrying status and duration. It never owns the response, so `statusOf` extracts the status the entry actually wrote: `observeFetchRequest` reads `Response.status` for the two Fetch entries (`/api`, `/files`) and stamps the id onto the response's `x-request-id` header, while `/admin` calls `observeRequest` directly with `res.statusCode` and sets the header before any `writeHead`. Status is pre-mapped to severity — 5xx `error`, 4xx `warn`, otherwise `info` — so a receiver alerts without configuration.

**The entry reports the identity its credential proved, and the failure code it mapped.** The observer cannot know who the caller is; the entry does, after authentication and membership resolution, so it writes `tenant` and `user` onto the `RequestTrace` it was handed. A request refused at the credential stage therefore carries the id and no identity, which is exactly what happened. The entry also writes `code`: the status says which class of failure it was, while the code says which one — `NOT_A_MEMBER` and `TENANT_DISABLED` are both 403 and need opposite responses, and `TOKEN_EXPIRED` and `INVALID_TOKEN` are both 401. The field is appended to the same settle line, so one `grep <req id>` yields status, reason, identity, and duration together.

**A business failure is logged where the envelope is built.** Unary methods answer failure inside a 200 envelope, so the header status and the access log both report success — the one failure kind no transport observer can see. `toFetchHandler` takes an optional logger and writes one `rpc failure: method=… code=… message=…` line per failed answer; the tenant carrier passes `ctx.logger`, and the exporter appends `req`/`tenant`/`user`, so the line lands in the same `grep <req id>` as the access log. Methods the carrier addresses itself (`SESSION_ADDRESSED_METHODS`, whose `session-not-found` never reaches the gateway) log the same line from the carrier. The argument is optional, so the twenty other `toFetchHandler` call sites keep their behaviour.

**A failed turn is logged where an operator reads it.** `agent/error` was reachable only through the telemetry seam, which is off by default, so a model or tool failure left no line in the process output at all. The tenant app mounts `src/agent-errors.ts`, which logs one `agent error: session=… turn=… step=… error=…` line per failure at `error`. The session log still records the event for replay; this is the operator-facing line, with newlines folded so `key=value` parsing cannot be split by a multi-line message.

**A fatal process failure leaves a fielded line before it exits.** `uncaughtException` and `unhandledRejection` previously reached only Node's own stderr trace, outside the log stream. `bin.ts` now logs `process fatal: <kind> error=<message>` and then exits 1: installing a listener stops Node terminating by itself, so the explicit exit preserves the fatal semantics while adding the traceable line.

**The process needs a sink, so the tenant app mounts one.** `TenantLogExporter` extends the vendored console exporter and is the only thing that writes to stdout; it is mounted as a static block gated by `log.console`, default on, because a deployment that records without exporting makes every instrumentation point worthless. It does two things the base class does not: it admits every severity, and it appends `[req=… tenant=… user=…]` to lines that do not already state those fields — which is how container, Postgres, MCP, and file-surface lines join the same chain without one of them being edited.

**Telemetry records gain the same identity through the seam's own extension point.** `session-telemetry/record` is the telemetry capability's deployment-mounted waterfall, so the tenant app adds `tenant.id`, `user.id`, and `request.id` there rather than teaching the core capture coordinator about tenancy. `request.id` is the request that handed the record over: the turn's own request under live capture, the feedback request when a `FEEDBACK_ONLY` replay releases the prefix. A turn that outlives its HTTP request yields records with tenant and subject but no request id, and none is invented.

## Alternatives considered

**Let each provider prefix its own lines.** Rejected: the chain would break at every new call site, and the identity of one request would be written in as many formats as there are packages, which is the opposite of what a collector can parse.

**Mount the exporter as a spine row.** Rejected: rows load by package-root module name, and this exporter must subclass the vendored console exporter to change severity admission and line rendering. The app is also the only layer that owns the process's stdout, so the decision belongs in its composition rather than in a row any profile could reuse.

**Expose the severity filter as a `log.level` config field.** Rejected: filtering belongs to the collector, and a knob here would have to explain cordis's inverted ladder (`error=0`, `info=1`, `warn=2`, `debug=3`) in a second vocabulary. Admitting every severity and letting the collector decide keeps one story.

**Map 4xx onto `info` to avoid the vendor filter.** Rejected: it hides the filter instead of fixing it. Cordis drops `warn` by default because its configured level reads `1`, so a 401 would vanish exactly where an operator looks for it.

**Add tenant and user inside the capture coordinator.** Rejected: it inverts the dependency — a core session package would have to know about tenancy — and the waterfall exists precisely so a deployment supplies what the core cannot.

**Log only inside the carriers, without a request scope.** Rejected: the two access lines would correlate with each other and nothing else, leaving the sandbox and database lines — the ones that explain a slow or failed request — unattributable.

## Consequences

**Bought:** one `grep req=<id>` reconstructs a request across every face and every provider; every rejection is recorded with the same id an accepted request carries; 4xx access lines are visible as `warn`; and exported telemetry records correlate to a tenant, a subject, and the request that handed them over. A new HTTP entry gains the identical behaviour by calling the observer, not by re-deriving a log format.

**Cost:** `warn` and `debug` lines now print where the vendor default suppressed them, so volume rises and any existing reader of the log stream sees new severities. The exporter's de-duplication rule is textual — it appends only fields a line has not already stated — so a provider that happens to print `tenant=` in its prose loses the suffix for that line. Identity in telemetry is added innermost, so an earlier-mounted rule runs outermost-first and still has the last word; a listener mounted after this plugin keeps the value it wrote.

**Deferred:** the id is a log-correlation token, not a trace. No OTel span is opened and the id is not forwarded to outbound HTTP the agent performs, so nothing stitches the tenant host into a cross-service distributed trace; a durable request log (as opposed to stdout) is likewise absent, and stdout plus the collector is the retention story.

**Evidence:** `pnpm exec vitest run packages/tenant` → 46 files / 636 tests pass, including the observer's own `request-trace.spec.ts`, the exporter's `log-exporter.spec.ts`, the telemetry enrichment's `telemetry-identity.spec.ts`, and per-carrier assertions on `x-request-id` and the two access lines. `pnpm exec tsc -b` on the four carrier projects and `packages/tenant/tenant-app` exits 0. A live run of the assembled tenant app prints, for one rejected management call, `request.start req=<id> …` then `[W] … request.end req=<id> … status=401 durationMs=2` — the same id on both lines, at the severity the status earned.
