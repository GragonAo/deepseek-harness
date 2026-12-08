# Agent Note：写路径认领回收活会话冲突，而非失败整轮

Status: implemented

[English](2026-12-08-write-path-live-collision-recovery.md) | 中文

## 问题

20 并发长报告任务压测 + 另一租户真实用户，暴露**写路径**上的
`SessionPersistenceCorruptionError: stored session "…" failed validation: Error: session "…" already exists`，失败整轮：

```
postgres-session-persistence: background write for session "…" failed (buffered events retained): … already exists
tenant-agent-errors: turn=3 step=0 error=SessionPersistenceCorruptionError … already exists
session-projection-cache: turn/end write for "…" failed (cache stays stale): … already exists
```

此前的活冲突修复只覆盖 `prepare()`（恢复路径）。写路径汇聚到 `appendCore → adopt → prepareCore`，
`prepareCore` 调 `sessions.prepare(id)`，对已在 core store 的活 id 抛 "already exists"；`prepareCore`
把非格式错误一律包成 `SessionPersistenceCorruptionError`。当后台写为一个刚被并发发布进入 core store
的会话触发（其持久态尚未进 coordinator 的 `states` 映射），`adopt` 抛致命损坏错误，write-behind 屏障
拒绝，整轮失败。

## 决策

`adopt` 捕获该冲突：当 `prepareCore` 抛 `SessionPersistenceCorruptionError` 且 `sessions.get(id)` 已活，
活写者拥有持久态。一旦并发 write-behind 发布了 `states.get(id)` 就返回它；否则短暂等待（50ms，上限 40
次≈2s）待其出现再返回。真正的冷读失败（无活会话）仍上抛。

## 考虑过的替代

**在 `prepareCore` 把冲突转为独立错误类型。** 类型更干净，但触及每个调用方（prepare/load/inspect/adopt）
与既有 `prepare()` 回收；局部 `adopt` 捕获修写路径而不重塑读路径。

**只让后台写 fail-soft。** write-behind 失败已滞留事件，但 flush 屏障仍拒绝并失败整轮；整轮失败才是
用户可见缺陷，故认领本身必须回收。

## 后果

后台写与并发发布竞争时认领活持久态而非失败整轮，高并发长任务得以不中断完成。有界等待避免活写者永不
发布时的死循环（届时原错误上抛）。读路径不变。

## 测试

`packages/session/session-persistence/tests/persistence.spec.ts` 加用例：并发写者建立 `states[id]` 后
`prepareCore` 以损坏拒绝已活 id；`adopt` 一次尝试返回该态而非抛错。

## 相关

- [冷 prepare 降级活会话冲突…](2026-12-07-prepare-live-collision-and-eviction-scope.md) 修了恢复路径；
  本 note 覆盖压测暴露的写路径（`adopt`）。