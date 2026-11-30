# Agent Note: 沙箱 Pod 只在 tool-exec 端口开始监听后才报 Ready

Status: implemented

[English](2026-11-30-sandbox-ready-waits-for-tool-exec.md) | 中文

## Problem

171 的演示环境里，一个会话的轮次连续两次失败（`dsh-demo`，沙箱
`dsh-csid1iimgf9iwdqzsytyra-cs-5d799a6ffaeb`，会话 `csid1iimgf9iwdqzsytyra-11e39b46-…`）：

```
turn 1  … the tool-exec server of sandbox '…' never answered: TypeError: fetch failed
turn 2  … the tool-exec server of sandbox '…' never answered: TimeoutReason: CONTAINER_READY_TIMEOUT after 10000ms
```

几秒之后沙箱是健康的：宿主自己那条 `POST /exec` 往返 81 毫秒就答上了。两个互不相干的缺陷叠在
`confirmSandbox` 里，也就是 `waitReady` **之后**那一段：

1. **没有任何东西让 Pod 的 `Ready` 等于「服务在听」。** 沙箱容器声明了 `ports`，但没有探针，于是
   容器进程一存在，Kubernetes 就把 Pod 记成 Ready。`entrypoint` 绑定 tool-exec 端口是它自己的
   节奏，宿主的第一次 `POST /exec` 正好落在那个空档里、在连接层失败 —— 也就是 turn 1 的
   `TypeError: fetch failed`。
2. **Ready 之后的预算是 10 秒。** `DEFAULT_READY_TIMEOUT_MS` 是 `10_000`，文档写成「等冷容器
   的 tool-exec 服务答话」，而它其实从 Pod Ready 之后才开始计时。在这台节点上，一次 `kubectl`
   状态轮询加一次回环请求在宿主同时服务别的轮次时就要几百毫秒，于是一个被重建的沙箱（九个挂载点
   跨 CephFS 冷挂载、再启动、再绑定）把预算吃光了 —— turn 2。

诊断信息本身也少一个事实。`String(new TypeError('fetch failed'))` 把 `ECONNREFUSED`（端口还没
监听）、`ETIMEDOUT`（握手中途被丢包）与 `ECONNRESET`（连上又被重置）压成同一句话，而这三者的
处理方式完全不同。真正的 errno 挂在 `cause.code` 上，被丢掉了。

## Decision

三处改动，都在容器沙箱这条缝里：

- `pod-spec.ts` 给沙箱容器加 `readinessProbe`：`tcpSocket` 探的就是容器自己声明的
  `toolExecPort`。于是 `waitReady` 的 `Running`+`Ready` 就等于「端口在服务」，它后面
  那一段只剩真正剩下的步骤。用 TCP 而不是 `httpGet`：`POST /exec` 会真的跑命令，探针不能有副作用。
- 探针时序是**配置字段**，不是规划层里的常量：`Config.readinessProbe` 接受
  `initialDelaySeconds` / `periodSeconds` / `timeoutSeconds` / `failureThreshold`，经 schema
  默认 1 / 2 / 1 / 3。冷启动慢的集群（网络卷、大镜像、忙节点）需要更长的周期与更高的阈值，
  而热的本地集群希望它尽快 Ready。它写进 Pod spec，因而也进指纹：改了它会替换运行中的沙箱，
  而不是让配置与实际长期不一致。
- `DEFAULT_READY_TIMEOUT_MS` 改为 `60_000`、`DEFAULT_READY_POLL_MS` 改为 `500`，`container-k8s`
  与 `container-docker` 同步改 —— 两个 provider 界的是同一段等待，只改一边是不好解释的不对称。
  30 毫秒轮询把预算花在重试上，而宿主忙时那些重试根本排不进事件循环；500 毫秒在 60 秒预算里
  仍有 120 次机会。
- `confirmSandbox` 的失败消息在最后一次失败带 errno 时把它带出来：
  `… never answered within 60000ms: TypeError: fetch failed (ECONNREFUSED)`。

## Alternatives considered

**只调大超时。** 一行的事，也能盖住 turn 2，但 turn 1 原样留着：一个 Ready 却服务不了的 Pod 依旧
被当成可用，只要绑定滞后，第一次 `POST /exec` 还是失败 —— 两种失败形态的区别只在于落在哪一段。

**只加探针。** `Ready` 卡在端口之后，剩下的预算确实只覆盖很短的一步，但 10 秒仍是为「本地容器」
挑的数字：宿主一忙、或者节点上沙箱内第一次 exec 碰到冷网络卷，都能越过去。这次两半同时发生了。

**探 `POST /exec`。** 它量的正是宿主接下来要做的事，代价是每次轮询都真的执行一条命令。否决：
就绪探针不能是业务负载。

**把探针时序写死在规划层。** 少一个配置键，但对任何一台与调参时那台不同的部署都是错的 ——
本仓库的规矩是「随部署变化的取值必须是校验过的 `Config` 字段」，`DEFAULT_*` 常量不算可配置。

**只改 Docker 的默认值。** 对 Kubernetes 一点用没有，而事故发生在 Kubernetes 上；两个都改才能让
两个 provider 描述同一份契约。

## Consequences

沙箱现在要多花大约一个探针周期才变成 `Ready`（最差约 `initialDelaySeconds` +
`failureThreshold × periodSeconds` ≈ 7 秒，从进程起来算），而这段延迟是真实的容量信息，不再是
一段沉默的空档。`startTimeoutMs`（180 秒）仍然界住整次冷启动，所以始终服务不了的 Pod 照样在启动
预算内失败，措辞还是「stopped before its tool-exec server answered」。

`readyTimeoutMs` 不再兼作冷启动计时器 —— 它原先的文档正是那样暗示的。依赖 10 秒快速失败的调用方
现在要等最多 60 秒才会丢掉沙箱并重试。仓库里没有任何地方显式设置它，所以这就是唯一的行为变化。

## Testing

`packages/tenant/container-k8s/tests/pod-spec.spec.ts` 把探针钉在容器自己声明的端口上，断言它是
TCP 探针而不是 HTTP，并覆盖配置路径：站点设了 `periodSeconds` 与 `failureThreshold` 时这两项按
配置写进 spec、另两项仍是包内默认值，且指纹随之变化。

`packages/tenant/container-k8s/tests/runtime.spec.ts` 新增一个用例：每次就绪探测都抛出
`TypeError('fetch failed')`、其 `cause.code` 为 `ECONNREFUSED`，断言最终错误里出现那个 errno。
schema 默认值的用例也把探针默认值钉住；Docker provider 那套共用同一次等待测试的用例原样通过。

## Related

- [沙箱操作的各种期限](../architecture/2026-09-23-sandbox-operation-deadlines.md) 引入
  `readyTimeoutMs` / `readyPollMs` 作为可配边界，并拥有它们的语义；本次改动改的是默认值，并补上
  让那一段可被测量的探针。属于**部分取代**：那份笔迹里的默认值已就地更新。
- [容器拥有自己的沙箱生命周期](../architecture/2026-10-08-container-owned-sandbox-lifetime.md)
  决定沙箱何时被丢弃重建 —— 正是本次事故里那个被重建的 Pod 所走的路径。
- [会话遗忘要连注册表记账一起清](../architecture/2026-10-19-session-forget-removes-registry-accounting.md)
  是会话侧相邻的「东西没了，还有哪些必须跟着走」的同类决定。