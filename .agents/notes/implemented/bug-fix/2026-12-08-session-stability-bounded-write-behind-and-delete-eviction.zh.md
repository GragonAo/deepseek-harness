# Agent Note：写缓冲滞留上界与删除时驱逐活 Session

Status: implemented

[English](2026-12-08-session-stability-bounded-write-behind-and-delete-eviction.md) | 中文

## 问题

对运行中租户宿主的审计发现会话生命周期上两条无界内存路径：

1. **写缓冲滞留没有计数上界。** `SessionWriteBehind` 在持久写失败时滞留活会话事件
   （失败时 `pending = batch.concat(pending)`）。唯一的界是批处理*延迟*；持久写持续失败
   （卡死会话、数据库 outage）时每个新事件都无界累积进 `pending`。演示宿主上卡死会话
   `…-mxd1n1wg-…` 反复记 `background write … failed (buffered events retained)`，其宿主 RSS
   约 1.25 GB，而对等副本约 0.4 GB。
2. **被删除会话的活 Session 成孤儿。** `session.delete` 墓碑化身份并删日志，却没有 detach
   已附加的 Session；驱逐禁用时它占着组合内存直到进程重启（apiproxy README 曾记为已知限制）。

## 决策

- `SessionWriteBehind` 增加可配置 `maxPendingEvents` 上界（默认 `DEFAULT_MAX_PENDING_EVENTS = 50_000`，
  单一定义于 `write-behind.ts`，由 coordinator 再导出）。达到上界时 `enqueue` 丢弃 incoming 事件
  ——已留的最旧前缀保持连续以供后续恢复——并经新增 `reportOverflow` 回调每个溢出_episode_告警一次，
  直到队列降回上界以下。coordinator 校验上界（正安全整数）、把 `reportOverflow` 接到响亮 warn，
  PostgreSQL provider 把 `maxPendingEvents` 暴露为受校验的 `Config` 字段。正常批次在批处理窗口内
  flush，永不逼近上界；它是持久写失败的安全阀，不是节流。
- `session.delete` 在删除持久日志后处置网关保留的 `AgentHandle`（`agentHandles`），detach 活 Session
  释放内存。墓碑优雅拒绝 teardown 的残余 flush；detach 仍执行。subagent 归属的会话本就被 delete 拒绝，
  故网关只处置自己拥有的 handle。

## 考虑过的替代

**滞留无界、依赖驱逐。** 驱逐回收空闲会话，但持久写持续失败的会话可能永远到不了干净空闲/退休态，
且驱逐可被禁用。上界无论驱逐与否都界住内存。

**溢出丢最旧事件。** 那会在已留前缀上开缺口；丢 incoming 保持最旧前缀连续，正是后续持久恢复从游标回放所需。

**溢出失败整轮而非丢弃。** 写缓冲在 detached 后台路径之后、不拥有轮次；响亮溢出告警界住内存而不把缓冲
耦合到 agent loop。根因（失败的写）另行报告且必须修复。

**为被删会话加注册表级驱逐。** 更宽的接缝改动；网关已保留 handle，故删除时处置它是立即回收内存的窄修复。

## 后果

持久写失败不再无界增长宿主内存：达 `maxPendingEvents` 缓冲停止接纳，溢出每 episode 记一次。这在必须修复的
失败下以有界持久缺口（被丢事件）换进程存活；缺口响亮而非静默。删除会话现在立即释放其活 Session 而非孤儿。
mux/SSE 下行本就在客户端断开时清理（`FrameQueue.iterate` abort→cleanup→`muxQueues.delete`），沙箱回收是
tool-exec 空闲自退加宿主启动时收终态 Pod；二者已验证、未改动。

## 测试

`packages/session/session-persistence/tests/write-behind.spec.ts` 加上界用例（`maxPendingEvents: 3` 下
无 flush 接纳十事件只留前三，溢出以 `(3, 3)` 告警一次）与再告警用例（队列排空后新溢出 episode 再次告警）。
既有大批次滞留用例现设显式高上界，测的是滞留而非安全阀。

`packages/host/apiproxy/tests/api-proxy-idle-eviction.spec.ts` 加用例：驱逐禁用下经网关建会话、删除它，
断言 handle 被处置（`disposed() === 1`）且 agent 注销——证明是删除路径而非 reaper 回收它。

## 相关

- [冷 prepare 降级活会话冲突，空闲驱逐在会话自身权威内处置](2026-12-07-prepare-live-collision-and-eviction-scope.md)
  修复了产生本 note 所界住卡死会话的恢复冲突与驱逐权威。
- [空闲 agent 驱逐](../architecture/2026-12-04-idle-agent-eviction.md) 拥有 reaper 与本 note 删除时处置复用的
  保留 `agentHandles`。