# Agent Note: 沙箱的落点交给集群，不再写死全污点容忍

Status: implemented

[English](2026-11-24-sandbox-scheduling-follows-cluster.md) | 中文

## Problem

`container-k8s` 装配沙箱 Pod 的 spec 时把 `tolerations` 写死成 `[{ operator: 'Exists' }]`——容忍一切污点。单节点测试集群（master 无污点）看不出问题，但多节点集群里 master / control-plane 通常带 `node-role.kubernetes.io/control-plane:NoSchedule`：

- 沙箱是唯一无视该污点的工作负载，于是被调度到控制面节点上；资源空闲时调度器倾向于选它，执行层因此与「master 不跑业务」的运维约定冲突。
- 落点与集群的调度策略无关：节点亲和、污点、预留全部失效，扩容节点也换不来沙箱落点的改变。
- 该值与集群形态强相关（单节点 vs 多节点生产），写在 provider 里必然有一侧是错的。

## Decision

沙箱 Pod 的调度一律来自 `Config`，默认什么都不写：

- `pod-spec.buildSandboxPod` 新增可选入参 `scheduling`（`SandboxScheduling`），只按它写 `nodeSelector` / `tolerations` / `affinity`；`nodeName` 从不写。
- `K8sContainerRuntime.Config` 增加 `nodeSelector` / `tolerations` / `affinity`，三处都 `.default(undefined)`，避免 Schemastery 把省略项补成 `{}` / `[]`（空 `nodeSelector` 会进 spec 指纹，让「改配置」与「没改配置」的部署互不认账）。
- `tenant-app` 的 `sandbox` 小节接受这三个键（`types` 类型 + `config` 读取与 `rejectUnknown` 白名单 + `compose.k8sConfig` 透传），一项都不配时连键都不传。

## Alternatives considered

- **保留全污点容忍，改为默认设置 `nodeSelector` 排除 master。** 否决：节点标签因集群而异（`node-role.kubernetes.io/control-plane`、`node-role.kubernetes.io/master`、云厂商自有标签），排除法永远会漏，而漏的一种就是沙箱又落回控制面。
- **只删掉 `tolerations`，不加配置项。** 否决：确实有「沙箱跑在专用节点池、那些节点带专用污点」的部署，删掉不留出口就等于把这类集群挡在门外。
- **用 `podAffinity` 让沙箱与宿主同节点。** 否决：那会把沙箱钉在宿主的节点上，与「共享资产走 claim、沙箱可在任意节点启动」的既有设计冲突，且多副本宿主会让沙箱跟着抖动。需要这个约束的站点可以自己配 `affinity`。

## Consequences

- 默认行为变为「与其它工作负载同策略」：master 的污点会挡住沙箱。已经依赖「沙箱能上 master」的单节点部署不受影响（它们没有污点）。
- `tolerations` / `nodeSelector` / `affinity` 进入 spec 指纹，改配置会让运行中的沙箱在下次 exec 时被按新 spec 重建——不需要手工删 Pod。
- 站点要放宽落点时必须显式声明，误配会表现为 Pod `Pending` 而不是「悄悄落到 master」。

## Testing
- `packages/tenant/container-k8s/tests/pod-spec.spec.ts`：默认 spec 不含 `tolerations` / `nodeSelector` / `affinity` / `nodeName`；显式给出时三项原样写入；改变 `tolerations` 会改变 spec 指纹。
- `packages/tenant/tenant-app/tests/app.spec.ts`：`sandbox` 段不配三项时不出现对应键；配了原样保留；类型写错时报中文诊断（`配置.sandbox.tolerations[0] 必须是对象`）。
- 两个包 `tsc --noEmit` 通过；上述两个测试文件 72 项全绿。