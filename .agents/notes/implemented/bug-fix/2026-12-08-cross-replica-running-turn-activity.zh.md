# Agent Note: 跨副本的 running 来自会话租约上的轮次心跳

Status: implemented

[English](2026-12-08-cross-replica-running-turn-activity.md) | 中文

## Problem

`session.list` 的 `running` 取自进程内存：已附加的行读 `agent?.status`，冷行硬编码 `false`。案件级列表不带 `sessionId`，多副本部署的中继无法按会话哈希路由，请求随机落到一个副本。没有持有该会话的副本，就把另一个副本上正在跑的轮次答成 `running: false`。jeecg 桥接的客户端把这个答案当权威，立刻收尾实时气泡——加载动画在轮次中途消失，用户以为任务死了。长静默工具窗口（报告技能用 `sleep 100–150` 轮询评审子代理）让错误状态一挂就是几分钟，因为没有事件到达来纠正它。现场：171 演示环境（`dsh-demo`，两个 `dsh-tenant-host` 副本），2026-12-08，一个 72 分钟的报告轮次。

## Decision

[单写者会话租约](../architecture/2026-12-04-sticky-single-owner-no-fanout.md)增加轮次活性列 `session_lease.turn_heartbeat_at`（可空 `timestamptz`，对已部署的表幂等补列）。agent 处于 `running` 期间，持有副本的 `api-proxy` 在状态翻转时立即调用 `SessionPersistence.heartbeatTurn`，并按 `TURN_HEARTBEAT_MS`（10s，远小于 30s 租约 TTL）定时调用；协调器在尚未持有租约时先认领——新建会话的首轮不经冷加载认领，而在本副本跑轮次的 agent 就是合法写者——再刷新租约与标记（`SessionLeaseClient.renewTurn`），续约失去持有权时与写路径续约同样放弃本地状态。认领因别的副本持有活租约而失败时是 no-op。idle 翻转时调用 `clearTurnHeartbeat`（`clearTurn` 把标记置 NULL，租约保留以维持写入权）。`session/disposed` 停止心跳。

`SessionLeaseClient.runningAmong(ids)` 回答哪些会话的标记新鲜且租约未过期；`SessionPersistence.runningAmong` 将其暴露（缺省空集；`heartbeatTurn`/`clearTurnHeartbeat` 缺省 no-op）。`listVisibleSessionSummaries` 收集当页冷会话 id，用一次有界的 `runningAmong` 调用回填 `running`；已附加的行仍取实时 agent 状态。持有副本崩溃后心跳停止，记录在 TTL 内过期，任何副本无需联系持有者即可重新读成不在跑；轮次结束立即清标记，`turn/end` 之后没有 running 尾巴。

## Alternatives considered

**中继扇出合并。** 把 `session.list` 扇出到每个副本，合并时 `running: true` 优先。先在 jeecg 桥接实现，随后撤销：它在事实的上一层修症状，让本就在演示宿主上频繁 30s 超时的调用负载翻倍，且其他消费 running 事实的地方仍是同样的缺陷。

**Redis running 注册表。** harness 带有可选的 [Redis Stream 事件总线](../architecture/2026-12-04-redis-stream-event-bus.md)，但受影响的部署没有配 Redis；running 键注册表会新增一个部署依赖，并在已经记录持有权的租约之外再养第二套心跳。租约才是唯一事实来源，且就在每个副本共享的 PostgreSQL 里。

**从事件日志派生 running（开放轮次投影）。** 硬崩溃不会写 `turn/end`，日志会一直说在跑，直到某次附加修复尾轮——没有自愈。心跳的 TTL 过期自己就能治愈崩溃。

**直接用活租约当 running。** 写路径续约只在 flush 时发生；造成本次事故的静默工具窗口会让租约在轮次中途过期，而 idle 但仍附加的 agent 在 idle reaper 之前一直持有租约。两者都会误报；按 agent 状态键控的显式轮次标记，才是列表要的事实。

## Consequences

任何副本都能用一次有界查询答对 `running`；[有界对话基线](../feature/2026-11-30-session-list-is-a-bounded-conversation-baseline.md)每次列表多一次索引读，而不是每行一次。代价是每个运行中的会话每 10s 一次租约行更新，且租约现在也能撑过运行轮次的静默窗口（持有权稳定性的副产品）。`SessionSummary.running` 线上形状不变，契约放宽——冷会话可以为 true。没有租约端口的后端保持原行为（冷行 false）。心跳间隔是与租约 TTL 协议耦合的常量，不是部署旋钮。

## Testing

`packages/tenant/session-persistence-postgres/tests/session-lease.spec.ts` 钉住 `renewTurn`/`clearTurn`/`runningAmong` 的 SQL 形状、空输入不发查询、幂等补列；`plugin.spec.ts` 钉住共享池查询与未持有租约时的 no-op。`packages/session/session-persistence/tests/turn-heartbeat.spec.ts` 钉住协调器接缝：无端口/端口不支持的 no-op、未持有时先认领再续约（新建会话首轮）、别的副本持有活租约时认领失败 no-op、按持有者+代数续约、失去持有权放弃状态、清标记保留租约。`packages/host/apiproxy/tests/api-proxy-turn-heartbeat.spec.ts` 钉住立即标记、定时心跳、idle 清除并停止、dispose 停止、心跳失败被吞掉；`api-proxy-cold.spec.ts` 钉住索引页与老路两条路径上冷行 running 取自 `runningAmong`。

## Related

- [粘性单持有者，不扇出](../architecture/2026-12-04-sticky-single-owner-no-fanout.md)拥有本 note 扩展的租约；执行仍钉在一个副本上。
- [沙箱租约多副本](../architecture/2026-12-02-sandbox-lease-multi-replica.md)是沙箱侧的同一租约模式。