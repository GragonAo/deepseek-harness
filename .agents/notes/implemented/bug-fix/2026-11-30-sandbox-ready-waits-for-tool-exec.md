# Agent Note: A sandbox pod reports Ready only once its tool-exec port is listening

Status: implemented

English | [中文](2026-11-30-sandbox-ready-waits-for-tool-exec.zh.md)

## Problem

On the 171 demo deployment a session's turn died twice in a row (`dsh-demo`, sandbox
`dsh-csid1iimgf9iwdqzsytyra-cs-5d799a6ffaeb`, session `csid1iimgf9iwdqzsytyra-11e39b46-…`):

```
turn 1  … the tool-exec server of sandbox '…' never answered: TypeError: fetch failed
turn 2  … the tool-exec server of sandbox '…' never answered: TimeoutReason: CONTAINER_READY_TIMEOUT after 10000ms
```

The sandbox was healthy seconds later: the host's own `POST /exec` round trip answered in 81 ms. Two
independent defects stacked up inside `confirmSandbox`, which is the phase *after* `waitReady`:

1. **Nothing made the Pod's `Ready` mean "the server is listening".** The sandbox container declares
   `ports` but no probe, so Kubernetes marks the Pod Ready the moment the container process exists.
   `entrypoint` binds the tool-exec port on its own schedule afterwards, and the host's first
   `POST /exec` lands in that window and fails at connection level — the `TypeError: fetch failed`
   of turn 1.
2. **The post-Ready budget was 10 seconds.** `DEFAULT_READY_TIMEOUT_MS` was `10_000`, documented as
   "the wait for a cold container's tool-exec server to answer" although it starts only after the
   Pod is Ready. On that node one `kubectl` status poll and one loopback request already cost
   hundreds of milliseconds while the host served other turns, so a recreated sandbox (cold CephFS
   mounts across nine mount points, then boot, then bind) exhausted the budget — turn 2.

The diagnostic was also short by one fact. `String(new TypeError('fetch failed'))` collapses
`ECONNREFUSED` (port not listening), `ETIMEDOUT` (handshake dropped) and `ECONNRESET` into one
sentence, and those three have different fixes. The errno sits on `cause.code` and was being dropped.

## Decision

Three changes, all in the container sandbox seam:

- `pod-spec.ts` puts a `readinessProbe` on the sandbox container: `tcpSocket` on the same
  `toolExecPort` the container declares. `waitReady`'s `Running`+`Ready` therefore means the port is
  being served, and the phase behind it only covers what is genuinely left. A TCP probe, not
  `httpGet`: `POST /exec` runs a command, and a probe must not have side effects.
- The probe's timings are a **configuration field**, not constants in the planner: `Config.readinessProbe`
  accepts `initialDelaySeconds` / `periodSeconds` / `timeoutSeconds` / `failureThreshold`, each
  defaulting to 1 / 2 / 1 / 3 through the schema. A cluster whose cold start is slow (network volumes,
  large images, a busy node) needs a longer period and a higher threshold; a warm local one wants the
  pod Ready as soon as possible. It lands in the pod spec and therefore in the spec fingerprint, so
  changing it replaces running sandboxes instead of leaving configuration and reality apart.
- `DEFAULT_READY_TIMEOUT_MS` becomes `60_000` and `DEFAULT_READY_POLL_MS` becomes `500`, in both
  `container-k8s` and `container-docker` — the two providers bound the same wait, and the asymmetry
  would be unexplained. Polling every 30 ms spent the budget on retries the event loop could not
  schedule anyway; 500 ms still leaves 120 attempts inside 60 s.
- `confirmSandbox`'s failure message carries the errno when the last failure has one:
  `… never answered within 60000ms: TypeError: fetch failed (ECONNREFUSED)`.

## Alternatives considered

**Only raise the timeout.** It is one line and would have hidden turn 2, but leaves turn 1 intact:
a Ready Pod that cannot serve is still advertised as usable, and the first `POST /exec` still fails
whenever binding lags — the two failure modes differ only in which phase they land in.

**Only add the probe.** With `Ready` gated on the port, the remaining budget covers a genuinely short
step, but 10 s is still a number chosen for a local container: a host that is busy, or a node whose
first exec inside the sandbox touches a cold network volume, can exceed it. Both halves were live in
the same incident.

**Probe `POST /exec`.** It measures exactly what the host will do, and it runs a command on every
poll. Rejected: a readiness probe must not be a workload.

**Hardcode the probe timings in the planner.** One fewer config key, and wrong for every deployment
that differs from the one it was tuned on — the repository's rule is that a deployment-varying choice
is a validated `Config` field, and a `DEFAULT_*` constant is not configurability.

**Raise the Docker default only.** Fixes nothing on Kubernetes, which is where the incident happened;
changing both keeps the two providers describing one contract.

## Consequences

A sandbox now takes about one extra probe period to become `Ready` (worst case `initialDelaySeconds`
+ `failureThreshold × periodSeconds` ≈ 7 s after the process starts), and that delay is real
capacity information rather than a silent gap. `startTimeoutMs` (180 s) still bounds the whole cold
start, so a Pod that never serves still fails inside the start budget with the same
"stopped before its tool-exec server answered" wording.

`readyTimeoutMs` no longer doubles as a cold-start timer, which is what its old documentation implied;
callers that relied on 10 s to fail fast will now wait up to 60 s before the sandbox is discarded and
retried. Nothing in the tree sets it explicitly, so this is the only behavioural change.

## Testing

`packages/tenant/container-k8s/tests/pod-spec.spec.ts` pins the probe to the container's own declared
port, asserts it is a TCP probe rather than an HTTP one, and covers the configuration path: a site
that sets `periodSeconds` and `failureThreshold` gets those two in the spec while the other two keep
the package defaults, and the fingerprint changes.

`packages/tenant/container-k8s/tests/runtime.spec.ts` gains a case where every readiness probe throws
a `TypeError('fetch failed')` whose `cause.code` is `ECONNREFUSED`, and asserts the surfaced error
names the errno. The schema-defaults case now also pins the probe defaults. The Docker provider's
suite (which shares the wait's tests) passes unchanged.

## Related

- [Sandbox operation deadlines](../architecture/2026-09-23-sandbox-operation-deadlines.md) introduced
  `readyTimeoutMs` / `readyPollMs` as configurable bounds and owns their meaning; this note changes
  their defaults and adds the probe that makes the phase they bound measurable. Partially superseded:
  the defaults recorded there are updated in place.
- [A container owns its sandbox lifetime](../architecture/2026-10-08-container-owned-sandbox-lifetime.md)
  owns when a sandbox is discarded and rebuilt, which is the path that produced the recreated pod in
  this incident.
- [Session forget removes registry accounting](../architecture/2026-10-19-session-forget-removes-registry-accounting.md)
  is the neighbouring "the session is gone, what else must follow" decision on the session side.