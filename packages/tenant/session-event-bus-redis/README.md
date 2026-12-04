# @deepseek-ai/dsh-session-event-bus-redis

Redis Stream live event bus for multi-replica tenant hosts — **execution/delivery separation**. Execution stays pinned to a single owner (the single-writer session lease); this bus decouples delivery so a client sees the live stream regardless of which replica its `events.mux` connection lands on.

## Model

- **Publish (owner).** On the post-durability `session/committed` feed, the owner `XADD`s each committed event to a per-tenant stream `<keyPrefix><tenantId>` with `MAXLEN ~ streamMaxLen`. Publishing only after the PostgreSQL commit keeps the stream a subset of the durable log.
- **Deliver (any replica).** While at least one mux subscriber is present, the bus `SCAN`s the stream set and `XREAD BLOCK`s it, groups entries by session, dedups by `seq`, and emits incremental `RemoteSessionEventBatch`es. `events.mux` consumes these for sessions it does not produce locally (local sessions use the in-process fan-out fast path). The blocking `XREAD` runs on a **dedicated connection** (`duplicate()`) so it never head-of-line-blocks the publish `XADD` on the main connection — each host holds two Redis connections (publish + reader), stable for the process lifetime.
- **Source of truth.** PostgreSQL stays authoritative: cold history and any gap beyond the stream retention window are served from PostgreSQL (`readFrom`), not this bus. A Redis outage degrades cross-replica live delivery only; it never loses durable events.

The bus exposes itself under the service name `remoteSessionEvents` (structurally the `RemoteSessionEventSource` face `dsh-host-apiproxy` reads), so the gateway depends on no bus implementation.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `url` | (required) | Redis connection URL, e.g. `redis://jeecg-boot-redis.jeecg-test.svc.cluster.local:6379/0` |
| `keyPrefix` | `dsh:ev:` | Stream key prefix; one stream per tenant |
| `streamMaxLen` | `50000` | Approximate per-stream retention (`XADD MAXLEN ~`) |
| `blockMs` | `5000` | `XREAD BLOCK` milliseconds |
| `scanIntervalMs` | `2000` | Stream-set refresh (`SCAN`) interval |
| `readCount` | `1000` | `XREAD COUNT` per call |

Mounted by `dsh-tenant-app` only when `redis.url` is configured; absent, the mux delivers only in-process sessions (single-replica semantics).

## Model Experience

None directly: the bus moves already-recorded session events between replicas; it adds no model-visible input. The events it carries are exactly those the owner committed to the log.

#### KV Cache effect

None — the bus neither assembles nor sends provider requests.

## Known Limitations and Deferred Work

- **Per-session resume cursor is not yet wired into the mux `since` parameter.** Reconnecting clients re-baseline and refetch the history tail from PostgreSQL; the bus dedups by seq so live delivery resumes without duplicates, but a true stream-last-id resume is deferred.
- **Delivery watermark is bus-global per session.** A newly arrived mux subscriber receives events committed after it subscribes; earlier history comes from the PostgreSQL cold read, which is the intended split.
- **Redis is a new runtime dependency.** A Redis outage stops cross-replica live delivery (local fan-out and cold reads still work); publish failures are logged and never fail the durable commit.