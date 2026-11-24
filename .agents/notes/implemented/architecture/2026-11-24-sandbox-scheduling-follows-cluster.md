# Agent Note: Sandbox placement follows the cluster

Status: implemented

English | [中文](2026-11-24-sandbox-scheduling-follows-cluster.zh.md)

## Problem

`container-k8s` assembled the sandbox Pod spec with a hardcoded `tolerations: [{ operator: 'Exists' }]` — tolerating every taint. A single-node test cluster (untainted master) shows nothing wrong, but on a multi-node cluster the master / control-plane usually carries `node-role.kubernetes.io/control-plane:NoSchedule`:

- The sandbox becomes the one workload that ignores that taint, so it is scheduled onto a control-plane node; when resources are idle the scheduler prefers it, and the execution layer therefore violates the operating rule that masters run no business workloads.
- Placement becomes independent of cluster policy: node affinity, taints and reservations stop mattering, and adding nodes cannot change where sandboxes land.
- The value is a property of the cluster's shape (single-node versus multi-node production), so any hardcoded value is wrong for one of them.

## Decision

Sandbox placement comes exclusively from `Config`, and nothing is written by default:

- `pod-spec.buildSandboxPod` takes an optional `scheduling` input (`SandboxScheduling`) and writes `nodeSelector` / `tolerations` / `affinity` only from it; `nodeName` is never written.
- `K8sContainerRuntime.Config` gains `nodeSelector` / `tolerations` / `affinity`, each `.default(undefined)` so Schemastery cannot fill an omitted value with `{}` / `[]` (an empty `nodeSelector` enters the spec fingerprint and makes "config changed" and "config unchanged" deployments disagree).
- The `tenant-app` `sandbox` section accepts the three keys (type in `types`, reading plus the `rejectUnknown` allowlist in `config`, pass-through in `compose.k8sConfig`), and emits no key at all when none is configured.

## Alternatives considered

- **Keep the blanket toleration and add a default `nodeSelector` that excludes masters.** Rejected: node labels differ per cluster (`node-role.kubernetes.io/control-plane`, `node-role.kubernetes.io/master`, vendor-specific labels), so an exclusion list always misses one — and a miss puts the sandbox back on the control plane.
- **Drop `tolerations` without adding config fields.** Rejected: deployments that genuinely run sandboxes on a dedicated tainted node pool would have no way to express it.
- **Use `podAffinity` to keep the sandbox on the host's node.** Rejected: that pins the sandbox to whichever node the host runs on, which conflicts with the existing design where assets travel as claims and the sandbox may start on any node, and a multi-replica host would drag sandboxes around. Sites needing the constraint can configure `affinity`.

## Consequences

- The default becomes "the same policy as every other workload": a master taint now keeps sandboxes off it. Existing single-node deployments are unaffected because their master is untainted.
- `tolerations` / `nodeSelector` / `affinity` enter the spec fingerprint, so changing them makes a running sandbox be rebuilt from the new spec on the next exec — no manual Pod deletion.
- Relaxing placement now requires an explicit site declaration, and a mistake surfaces as a `Pending` Pod instead of a silent landing on the master.

## Testing

- `packages/tenant/container-k8s/tests/pod-spec.spec.ts`: the default spec carries no `tolerations` / `nodeSelector` / `affinity` / `nodeName`; explicitly configured values are written verbatim; changing `tolerations` changes the spec fingerprint.
- `packages/tenant/tenant-app/tests/app.spec.ts`: the `sandbox` section emits none of the three keys when unset, keeps them verbatim when set, and reports a Chinese diagnostic on a type mismatch (`配置.sandbox.tolerations[0] 必须是对象`).
- `tsc --noEmit` passes for both packages; those two test files run 72 tests green.