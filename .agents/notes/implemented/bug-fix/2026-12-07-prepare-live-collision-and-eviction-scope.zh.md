# Agent Note：冷 prepare 降级活会话冲突，空闲驱逐在会话自身权威内处置

Status: implemented

[English](2026-12-07-prepare-live-collision-and-eviction-scope.md) | 中文

## 问题

171 演示部署（`dsh-demo`，两个租户宿主副本，空闲 agent 驱逐设为 5 分钟）上，一个被恢复的会话每轮都在
step 0 失败，平台反复重试成死循环：

```
agent error: session=…-mxd1n1wg-… turn=6…12 step=0
  error=SessionPersistenceCorruptionError: stored session "…" failed validation:
  Error: session "…" already exists
session projection cache: turn/end write for "…" failed (cache stays stale): … already exists
session projection cache: detach write for "…" failed (cache stays stale):
  TenantError: no tenant is in scope for this operation; it must run inside an authenticated request
```

空闲驱逐 ↔ 恢复路径上叠了两个缺陷：

1. **`PersistenceCoordinator.prepare()` 把活会话竞争升级成致命损坏。** `agents.resume` 经 `prepare()`
   认领冷会话，其 `prepareCore` 读存储日志后调 `sessions.prepare(id)`。`sessions.prepare` 对已在 core
   store 的 id 抛 `session "…" already exists`，`prepareCore` 把非格式类错误一律包成
   `SessionPersistenceCorruptionError`。当并发发布在入口判活守卫与该调用之间把会话入 store，冲突就以
   致命损坏错误冒出。`inspect()`/`load()` 早已在 `catch` 里重查判活、改服活视图来降级这同一种冲突；
   `prepare()` 没有该兜底，于是恢复失败、每次重试再撞。
2. **空闲 reaper 在任何租户权威之外处置。** reaper 是进程级 `setInterval`，调 `handle.dispose()` 时
   没有请求的 `runWithTenant` 作用域。teardown 的租户级持久写——经 `storage-postgres` 的投影缓存 detach
   检查点，逐操作解析 `requireTenant()`——遂以 `NO_TENANT_IN_SCOPE` 失败关闭，检查点留脏。
   `session-persistence-postgres` 已在物化时捕获 `(tenant, user)` 绑定供迟到写使用；`storage-postgres`
   只支持环境作用域写，detach 写正是其不支持的越作用域情形。

## 决策

- `coordinator.ts` `prepare()` 给 `preparations.reserve(...)` 加 `catch`：reserve 拒绝且 `sessions.get(id)`
  此刻已活时，改抛入口守卫同款的可恢复信号 `cannot prepare session "…" while it is live`，而非上抛损坏
  错误。`agents.resume` → `ensureSession` 本就以返回活 agent 应答该信号。真正的冷读失败（无活会话）仍原样上抛。
- `api-proxy.ts` 在 `ensureSession` 创建/恢复 agent 时捕获环境 `(tenant, user)` 权威（`rememberAgentScope`），
  空闲 reaper 处置时重进它：`runWithTenant(tenant, () => runWithUser(user, () => handle.dispose()))`。
   teardown 的租户级写遂解析到会话自身的权威。无捕获权威时（平台作用域或单租户组合）处置照旧运行。
   映射条目在 `session/disposed` 与 reaper 的 `finally` 清理。

## 考虑过的替代

**因服务内部而去掉租户认证。** 否决：JWT 证明身份，但 `requireTenant()` 是每个租户级 provider 用以寻址
单一租户 schema 与行的数据隔离作用域。宿主多路复用多租户多用户；去掉作用域要么所有操作失败关闭，要么
让一个案件寻址另一个的数据。去掉 JWT 也修不好 reaper——无论身份如何证明，它都跑在任何请求作用域之外。

**在 `storage-postgres` 内捕获绑定（仿 `session-persistence-postgres`）。** 可行的替代，在存储层修 detach
写，但改动该后端刻意的"仅环境作用域"契约。在处置触发点重进捕获的权威保持存储契约不变，且一次修好所有
租户级 teardown 写，不只投影缓存。

**让 `prepareCore` 返回活视图而非抛错。** `prepare()` 须返回供发布的_owned_ preparation，而非借用视图；
调用方要发布它。冒出可恢复活信号让既有 `ensureSession` 兜底返回已发布的 agent，正是另一路径赢得竞争时的正确结果。

## 后果

与并发发布竞争的恢复现在返回活 agent，而非以 `SessionPersistenceCorruptionError` 失败整轮；重试循环终止。
真损坏仍拒绝。空闲驱逐的 teardown 写运行在会话的 `(tenant, user)` 权威下，投影缓存 detach 检查点落盘而非
告警留脏。apiproxy 现读取租户权威接缝（`@deepseek-ai/dsh-tenant`，已是声明依赖）；无租户作用域的组合不受
影响，因为捕获权威缺失、处置照旧。

## 测试

`packages/session/session-persistence/tests/persistence.spec.ts` 在 coordinator 载体上加两例：reserve 拒绝
且有活会话时冒出 `while it is live` 而非 `SessionPersistenceCorruptionError`；reserve 拒绝且无活会话时仍
上抛损坏错误。

`packages/host/apiproxy/tests/api-proxy-idle-eviction.spec.ts` 加一例：在 `runWithTenant`/`runWithUser` 内
建 agent，驱逐它，断言处置运行在捕获的租户与用户下。三个既有驱逐用例不变通过。

## 相关

- [空闲 agent 驱逐](../architecture/2026-12-04-idle-agent-eviction.md) 拥有本 note 修复的 reaper；驱逐机制
  不变，只改其处置运行的权威与它可能触发的 prepare 冲突。