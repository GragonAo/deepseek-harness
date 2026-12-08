# @deepseek-ai/dsh-session-persistence-postgres

`SessionPersistence` seam 的 (租户, 用户) 键控 PostgreSQL provider。逻辑会话不变；物理后端把每个会话的不可变 header 存于 `session_meta`、把其事件溯源日志作为整行 JSON 存于 `session_event`，二者都在每租户私有的 schema 内，且每行携带 `user_id` 列，使一个已认证主体的日志与另一个主体的日志彼此分开。

## 隔离模型

- **每租户一个 schema。** schema 名是 `tenantPartitionName(id)`，消毒后的租户 id 前缀加哈希后缀（≤63 字符，安全的 PostgreSQL 标识符）。请求只能寻址其认证所属的租户。
- **每行一个 `user_id` 列。** `session_meta` 与 `session_event` 在每个会话 id 旁一并携带归属用户的 id，因此同一租户的两个用户在同一 schema 中各持独立的行。
- **读解析环境租户与用户。** `loadStored`/`readStoredRevision`/`loadStoredFrom`/`readStoredSnapshot`/`loadStoredTail` 在调用入口读取 `requireTenant()` 与 `requireUser()`，并以 `WHERE id = $1 AND user_id = $2` 查询，因此跨租户或跨用户会话 id 在构造上不可寻址 —— 它只会解析为「不存在」（`undefined`）。`list`/`listSnapshots` 只返回环境用户的会话，任何作用域之外为空。
- **写按归属 (租户, 用户) 绑定。** store 在物化时（首次 `appendBatch`）及任何成功读取时捕获 (租户, 用户)，之后重用该绑定处理可能活过请求 `runWithTenant`+`runWithUser` 作用域的迟到异步 flush。对本进程从未物化的会话做请求作用域修复时回退到环境作用域。删除同样按该绑定定位行：`delete(id)` 解析归属作用域后，在单个事务中以 `WHERE id = $1 AND user_id = $2` 删除 `session_event` 与 `session_meta` 行，然后释放该 id 的绑定。绑定存在时，未认证作用域的删除也会落在该 id 的归属 schema 与用户上，与 append 的规则一致；绑定不存在时则需要环境租户与用户。
- **检查持久一致性。** `session_meta.tenant_id` 与每个 header 一并存储；加载时拒绝任何 `tenant_id` 与环境租户不一致的行。

`appendBatch`/`commitRepair` 在单个事务中运行，因此不存在撕裂尾部，`tornMarker` 从不发出。一次 flush 的事件按多行 `INSERT` 写入（每语句 200 行，仍在该事务内），而不是每个事件一条语句：一个流式轮次每个 token 产生一个 `assistant/chunk` 事件，逐事件语句会把一轮繁忙对话变成数千次串行往返，与同一事件循环上的其他请求争抢。删除也在单个事务中运行，因此一个会话的行集合要么全部消失、要么全部保留；删除后 PostgreSQL 不会把已释放的页面归还操作系统，回收空间需要带外 `VACUUM`。

点查与尾部读走索引：`readStoredSnapshot` 以 `session_meta` 主键单行读 header+revision，不读事件行；`loadStoredTail` 以 `ORDER BY seq DESC LIMIT` 走 `(id, seq)` 主键取最后 limit 条再翻回升序；`loadStoredFrom` 的可选 `limit` 直接进 SQL `LIMIT`。分区物化幂等建 `session_meta_user (user_id)` 索引，共享索引表物化幂等建 `session_index_updated (tenant_id, user_id, updated_at DESC)` 索引，按用户的列表与点查、会话列表的排序分页都不必扫全表。

## 跨租户会话索引

本后端同时维护一张平台级表 `session_index`（与会话日志同一事务写入，一行一会话），并以 `ctx.sessionIndex` 提供读取：

- `statsOf(user)`：某个主体在各租户的会话数量与最后问答时间，一条走 `(user_id)` 索引的聚合查询。口径与业务面的会话列表一致 —— 没跑过回合的空会话、子代理会话不计入，`updatedAt` 取"创建时间与最后一次用户提问中较新的那个"。
- `reindex(tenant)`：按该租户分区里已存的日志重建索引行（把 `turn/start` 与 `user/message`（`source.kind='user'`）折算成列）。索引上线前就存在的会话需要它来补齐。

表建在连接自身的 schema 里（与 `tenant_record` 并列），因为"某个主体在哪些租户有会话"本身跨租户，分区内建表只能一次回答一个租户。

## 会话活性租约与轮次心跳

共享表 `session_lease`（连接自身 schema，与 `sandbox_lease` 并列）记录「哪个副本正在写这个会话」：`commitPrepared` 认领前先 `peek`，别的副本持有活租约时本副本不认领（不写种子），避免两个副本撞 `(id, seq)` 主键。

`turn_heartbeat_at` 列把「轮次进行中」也变成跨副本可查的事实：宿主在 agent 运行期间每 10s 经 `heartbeatTurn` 续约并刷新该标记（没有事件写入的静默工具窗口也续），轮次结束经 `clearTurnHeartbeat` 立即清空（租约保留，写入权不变）。`runningAmong(ids)` 一次有界查询回答哪些会话正在跑轮次（标记新鲜且租约未过期），任何副本的 `session.list` 据此回答冷会话的 `running`，不必找到持有副本；持有者崩溃后心跳停止，记录随 30s TTL 过期自愈。补列对已部署的表幂等（`ADD COLUMN IF NOT EXISTS`）。

## 配置

```yaml
- name: '@deepseek-ai/dsh-session-persistence-postgres'
  config:
    connectionString: 'postgres://dsh:dsh@localhost:5432/dsh'
```

角色必须在目标数据库持有 `CREATE`：每个租户的首次写入会创建其自己的 schema。

可选 `maxPendingEvents`（正整数，默认 50000）：单个活会话在持久写持续失败时滞留的事件上界。
达到上界后新事件被丢弃（已留最旧前缀保持连续）、并响亮告警一次，直到写恢复——这是防无界内存堆积的
安全阀，正常批次在批处理窗口内落库、永不逼近它。另见 `writeBatchMaxDelayMs`（批处理窗口）与
`preparedSessionCacheSize`（冷准备复用缓存）。

## Model Experience

### Tenant- and user-keyed session persistence

#### What the model sees

无。provider 服务模型之下的 `ctx.sessionPersistence` 会话存储：没有工具、提示词或会话事件。

#### Token effect

每个请求零直接 token。

#### KV Cache effect

与在线请求无关：本包从不触碰请求前缀。

## Known Limitations and Deferred Work

- **索引不含归档状态。** 侧栏归档集合在 workspace registry 里，不在会话日志中；会话索引按日志维护，因此被归档的会话仍计入数量。归档变更目前不同步到索引。
- **删除租户不清理索引行。** `purge` 会 DROP 该租户的分区 schema，平台级 `session_index` 里属于它的行留着；按主体查询时若租户已不存在，调用方（jeecg 的案件列表）自然不会再显示它。
- **索引与日志可能短暂不一致。** 索引随追加事务写入，但会话若在追加后、索引写入前崩溃（同一事务内不会），或日志被直接改写，需要 `reindex` 补一次。

- **服务器重启后不保留每会话 (租户, 用户) 权威。** 归属绑定是宿主本地的；恢复的会话由其在（已认证）租户与用户下的下一次成功读取重新绑定。
- **除 coordinator 的校验外没有 header 版本分歧策略。** store 原样持久化 `version` 并让 `PersistenceCoordinator` 拒绝不支持的版本。
- **没有连接活跃性探针。** 失效连接池表现为查询错误；重连行为留给 `pg`。
