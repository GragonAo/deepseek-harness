# Agent Note: 会话持久化的点查与尾部读取

Status: implemented

[English](2026-12-04-session-persistence-point-and-tail-reads.md) | 中文

## 问题

多租户长任务会话的日志会累积到数十万事件。持久化 seam 已有后缀读取（`readFrom`），但没有单会话点查，也没有尾部读取：存在性或新鲜度检查要付出一次全量 `listSnapshots` 扫描，冷尾页要付出一次全量日志读取与重折叠。在行式存储上，两者都是可走索引的单区域读取；在顺序介质上，返回的区域仍然可以在不改变物理解析的前提下被界定。

## 决策

服务新增两个具体方法和一个界限，全部与 `readFrom` 一样是脱离式、非修改式的；[Session preparation 决策](2026-08-05-session-preparation.md)维持了它与逻辑准备流程的分离。

- `snapshot(id, signal?)` 返回一个会话的 header 与修订值，与 `listSnapshots` 中对应条目相等；不存在的 id 返回 `undefined`。默认实现过滤 `listSnapshots`。协调器委托可选的 `readStoredSnapshot` 钩子（单行元数据，不读事件行），回退路径为 `list` 加 `readStoredRevision`；钩子路径断言已存储 id 与格式版本，并返回脱离的 header。
- `readTail(id, limit, signal?)` 返回最后 `limit` 条有效已存储事件（按 seq 升序）和 header。非正数或非安全整数 `limit` 以 TypeError 拒绝；不存在的 id 以与 `readFrom` 相同的 `not found` 错误拒绝。协调器委托可选的 `loadStoredTail` 钩子，使用与 `readFrom` 相同的校验链（包括旧版前缀回退到完整已存储前缀），否则对全量后缀读取做切片。
- `readFrom` 接受可选第 4 参 `limit`，在所有路径上界定返回的后缀；协调器把它传给 `loadStoredFrom`，并对顺序回退路径做切片。

[共享协调器](2026-06-18-shared-persistence-write-coordinator.md)仍是钩子边界的拥有者：新钩子是 `loadStoredFrom` 旁边的可选读取，每个读取都与现有读取一样，排在同一条按 id 串行化与退役等待之后。

Postgres 把 `readStoredSnapshot` 实现为 `session_meta` 主键单行，把 `loadStoredTail` 实现为 `ORDER BY seq DESC LIMIT` 再翻回升序，把 `loadStoredFrom` 的界限实现为 SQL `LIMIT`。分区物化新增 `session_meta_user (user_id)`；索引表物化新增 `session_index_updated (tenant_id, user_id, updated_at DESC)`。两者都是幂等的 `CREATE INDEX IF NOT EXISTS`，既有分区无需迁移即可获得。

SQLite 仅凭 `sessions` 行实现 `readStoredSnapshot`，用既有的降序尾部查询实现 `loadStoredTail`：展开打包行，并在撕裂尾部占用窗口时向更早的行扩窗，使逻辑界限保持精确。`loadStoredFrom` 的 `limit` 在既有的打包前驱寻址之后界定返回的逻辑事件。没有 DDL 变化：`events(session_id, seq)` 与 `sessions(id)` 主键已经为每条新访问路径提供索引，因此 `SCHEMA_VERSION` 保持 17。新增索引会改变 `validateRequiredSchema` 比对的规范 schema 对象集合，强制版本 bump 并拒绝既有 v17 数据库，却换不来任何读取计划收益。

JSONL 不实现新钩子：snapshot 回退到 header 发现加 stat 派生修订值，尾部／后缀界限对解析后的前缀做切片。

## 考虑过的替代方案

**存在性检查继续走 `listSnapshots`。** 不采用：在行数随每个租户对话增长的存储上，该检查每次调用都是 O(全部会话)，而主键单行可以直接作答。

**把 `readTail` 表达为 `readFrom(length - limit)`。** 不采用：在打包或顺序介质上无法廉价得知逻辑长度，调用方得先付出一次全量读取或长度探测；降序尾部查询一次有界读取即可作答。

**为 SQLite 的 `loadStoredFrom` limit 设物理行数上限。** 不采用：一个打包行最多表示 1,024 个逻辑事件，撕裂行一个也不贡献，因此物理 `LIMIT` 离开尾部钩子的扩窗循环就无法保证逻辑界限；后缀界限保持逻辑层面，物理有界读取由 `loadStoredTail` 负责。

**为尾部读取新增 SQLite 索引。** 不采用：复合主键已按 `(session_id, seq)` 组织行序；额外索引只会增加写入成本与一次 schema 版本 bump。

## 测试

共享 `runPersistenceContract` 为每个后端夹具（内存参考实现、JSONL、SQLite）携带 snapshot 与 listSnapshots 一致、不存在 id、尾部界限、后缀界限与非法 limit 用例。Postgres store 规格钉住单行 snapshot 查询、DESC+LIMIT 尾部查询及其升序翻转、条件性 `LIMIT $4`，以及两条索引 DDL。SQLite 规格钉住仅元数据的 snapshot、打包行尾部、撕裂尾部扩窗与有界后缀。四个包以 `tsc -b` 做类型检查，并在聚焦 vitest 调用下运行。

## 后果

点查与尾部读取在带索引的后端上随所请求区域缩放；顺序介质仍解析整个产物，界限作用于返回的事件。协调器的 snapshot 对本进程内已删除的 id 报 `not found`（与 `readFrom` 相同的墓碑拒绝），而继承服务默认实现的后端经其列表答 `undefined`；从未存储的 id 在两条路径上都答 `undefined`。Postgres 多承担两个幂等索引，每个分区与索引表各付一次；SQLite 的物理格式与 schema 版本不变。
