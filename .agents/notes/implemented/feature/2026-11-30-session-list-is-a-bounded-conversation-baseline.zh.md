# Agent Note: `session.list` 是「对话基线」，而且它是有上界的

Status: implemented

[English](2026-11-30-session-list-is-a-bounded-conversation-baseline.zh.md) | 中文

## Problem

171 的演示宿主（`dsh-demo`）回答一次 `session.list` 要 1.8–3.3 秒、271 KB，前端对着桥接的 30 秒读预算
报 `DshCallError: DSH 宿主不可达: timeout`。实测拿出三个事实：

- 那个案件有 **318 个会话，其中 294 个是委派出去的子代理会话**（带 `parentSession`），而
  `session.list` 把它们全返回了。前端侧栏本来又会把子代理行隐藏掉 —— 也就是说这批数据在两端
  都是白做的。
- 成本不在行数，而在**逐行富化**：每个被返回的冷会话都要读一次投影
  （`coldListProjections`），还可能探一次空会话，于是一个无上界的应答就是「按案件规模成正比的
  存储读 / 每次刷新」。
- 该宿主进程此刻被压满一个核（profile：响应式代理 `get` 占 33%，GC 占 26%），于是一次平时 2 秒的
  刷新排在轮次之后，就能越过 30 秒。

## Decision

`listVisibleSessionSummaries` —— `session.list` 与 `session.search` 可见性共用的那条基线 —— 加两个界：

- **子代理不是对话。** 带 `parentSession` 或 `origin: 'subagent'` 的 header 从两个来源（内存里的
  已附加会话、持久化里的冷会话）都被过滤掉。它们仍然是一等会话：`host/session-added` 帧照旧带
  `parentSessionId`/`origin`，历史经 `subagents.history` 可读，花名册经 `subagents.list` 提供。
- **应答按 `sessionListLimit` 截断**（`ApiProxyDefaults`，默认 `200`，按 `createdAt` 新到旧）。截断发生在
  冷会话富化**之前**，因此几千个会话的案件只付上限的代价；合并后的结果也受同一个上限约束，因为
  内存里的已附加会话同样可能超限。
- **有索引的后端自己回答这一页。** `SessionPersistence.listIndexPage` 从存储自己的索引取出新到旧的行
  （`started`、`lastPromptAt`、`updatedAt`、`parentSession`、`origin`、`cwd`），于是排序、子代理过滤、
  页上界与「是否已开始对话」都变成一次索引读，而不是一遍 `session_meta` 扫描加逐行存在性探针。
  出事的那个部署所用的 PostgreSQL 租户存储基于 `session_index` 实现它 —— 那些事实本来就和推进它们的
  事件写在同一笔事务里。基类返回 `undefined`（"这里没有索引"），调用方回退到旧路径；JSONL 没有索引，
  接缝上的测试替身也不受影响。标题仍来自投影列、受页上限约束 —— 它不是一个索引事实。

## Alternatives considered

**在 jeecg 桥接侧过滤，而不是宿主。** 桥可以在收到之后丢掉 `origin: 'subagent'` 的行 —— 载荷小了，
但成本没降：宿主在桥丢之前仍然富化了每一个子代理会话。

**给 `session.list` 加分页**（`limit`/`offset` 或 `updatedSince`），而不是一个带上界的基线。等真有人
需要翻很老的历史时这是自然的下一步，但它要改「重连后列表即权威」的契约与搜索的可见集，比上面两个
事实所要求的改动大得多。今天「找一条老对话」由 `session.search` 承担。

**继续列出子代理会话**，好让原版客户端把它们挂在父会话下面。那个客户端契约已经存在于
`subagents.list`（按父会话给出标签与实时状态），而唯一的使用者正是那个又把它们隐藏掉的侧栏。

## Consequences

- 侧栏刷新现在最多付出 `sessionListLimit` 次富化读，与案件规模无关；载荷里不再有客户端会丢弃的行。
- 想保留旧行为的部署把 `sessionListLimit` 调大即可（有一个测试正是这么做的，用来继续覆盖
  「32k 可见集」那条路径）。
- `session.search` 会继承这个界：最新 `sessionListLimit` 个会话之外的命中不可见，与列表口径一致。
- 依赖 `session.list` 发现子代理的客户端要改用 `subagents.list`；新出现的子会话仍由
  `host/session-added` 帧宣告。

## Testing

`packages/host/apiproxy/tests/api-proxy-cold.spec.ts` 把两个界都钉住：带
`parentSession`/`origin: 'subagent'` 的冷会话不出现在列表里；`sessionListLimit: 2` 面对六个冷会话时，
应答只带最新的两条，而 `locate()` 恰好被调用两次 —— 被截掉的那些**根本没有被富化**。第三个用例给接缝
一个 `listIndexPage` 替身，断言行序与 blankness 都来自它，而 `list()` 与 `readFrom()` 一次都没被调用
—— 这正是快路径"快"的含义。

`packages/host/apiproxy/tests/api-proxy-workspace.spec.ts` 保留「`host/session-added` 帧带
`parentSessionId`/`origin`」的断言，同时断言同一个子会话不在 `sessions.list` 里。
`packages/host/apiproxy/tests/api-proxy-search.spec.ts` 传 `sessionListLimit: 40_000` 以维持它
「可见集超过 SQLite 变量上限」的前提，顺带覆盖了这个配置项。

## Related

- [会话归档是一个注册表全局字段](2026-07-31-session-archive-global-set.md) 是这条基线施加的另一个过滤；
  归档集仍然在「已列出之后」把行隐藏。
- [持久化的子代理花名册与 `list_agents`](2026-07-22-durable-subagent-catalog-and-list-agents.md)
  拥有 `subagents.list` —— 对话基线把子代理排除之后，它们就从这个面被触达。
- [会话列表浏览与手工工作区顺序](2026-07-25-session-list-browsing-and-manual-order.md) 拥有本笔迹
  刻意不动的浏览契约：这个上限是「一次应答的界」，不是分页协议。