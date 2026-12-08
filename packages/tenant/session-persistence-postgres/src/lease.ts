/**
 * 沙箱租约：让多个宿主副本可以安全地各自持有**不相交**的一组沙箱 Pod。
 *
 * 没有租约时宿主只能跑 1 副本——两个进程都会「收养」对方的沙箱并回收它
 * （见 `k8s-container-runtime` 的 adopting / reaped 日志）。租约把「谁拥有这个沙箱」
 * 变成数据库里一行带过期时间的记录，于是：
 *
 * - 抢租约用条件更新（只有 `expires_at < now()` 才能抢到），并发安全，不需要应用层锁；
 * - 续约带 `owner_pod + generation`，续约失败即说明所有权已被别人拿走 → 调用方必须
 *   立刻放弃本地引用（拆分脑防护），不再对那个沙箱做任何操作；
 * - 宿主进程消失后租约自然过期，其它副本在 TTL 之后接管，孤儿 Pod 也能被重新收养。
 * @module @deepseek-ai/dsh-session-persistence-postgres/lease
 */

import type { SqlExecutor } from './executor.ts'

/** 租约表名（与 `session_index` 同库，落在连接自己的 schema 里）。 */
export const LEASE_TABLE = 'sandbox_lease'

/**
 * 会话活性租约表：一行一个「正在被某个副本写入」的会话。
 *
 * 与沙箱租约同一套 CAS 语义，但保护的是别的东西——会话事件的主键 `(id, seq)`。
 * 冷加载会为一个会话补 `session/end-seed` 种子事件（seq 取自存储长度），如果另一个副本
 * 正在实时追加同一段 seq，写入就会撞主键（`duplicate key value violates unique constraint`），
 * 于是那一轮 agent 直接抛错结束。刷新页面正好会触发这种「另一个副本冷加载」。
 */
export const SESSION_LEASE_TABLE = 'session_lease'

/** 默认租约时长（秒）：宿主消失后最多这么久由别的副本接管。 */
export const DEFAULT_LEASE_TTL_SECONDS = 30

/** 一条租约的身份：沙箱 + 它所属的租户与主体。 */
export interface SandboxLeaseKey {
  /** 沙箱 Pod 名（全局唯一，作为主键）。 */
  sandboxId: string
  /** 租户 ID。 */
  tenantId: string
  /** 主体（用户）ID。 */
  userId: string
}

/** 一条已持有的租约。 */
export interface SandboxLease extends SandboxLeaseKey {
  /** 当前持有者的宿主 Pod 名（`HOSTNAME`）。 */
  ownerPod: string
  /** 所有权代数：每次易主 +1，用于识别过期快照。 */
  generation: number
  /** 租约到期时间（ISO 字符串）。 */
  expiresAt: string
}

/** `claim` / `renew` / `release` 的实现：一条 CAS SQL，不依赖应用层锁。 */
export class SandboxLeaseClient {
  /**
   * @param executor - 执行 SQL 的接缝（生产是 `pg.Pool` 适配器）。
   * @param ttlSeconds - 租约时长，默认 {@link DEFAULT_LEASE_TTL_SECONDS}。
   */
  constructor(
    private readonly executor: SqlExecutor,
    private readonly ttlSeconds: number = DEFAULT_LEASE_TTL_SECONDS,
  ) {}

  /**
   * 抢一条租约：只有「不存在」或「已过期」才能抢到。
   * @param key - 沙箱身份。
   * @param ownerPod - 抢占方的宿主 Pod 名。
   * @returns 抢到时的租约（含新 `generation`）；被别人持有且未过期时为 `undefined`。
   */
  async claim(key: SandboxLeaseKey, ownerPod: string): Promise<SandboxLease | undefined> {
    const rows = await this.executor.query(
      `INSERT INTO ${LEASE_TABLE} (sandbox_id, tenant_id, user_id, owner_pod, generation, granted_at, renewed_at, expires_at)
       VALUES ($1, $2, $3, $4, 1, now(), now(), now() + make_interval(secs => $5))
       ON CONFLICT (sandbox_id) DO UPDATE
         SET owner_pod = EXCLUDED.owner_pod,
             generation = ${LEASE_TABLE}.generation + 1,
             granted_at = now(),
             renewed_at = now(),
             expires_at = now() + make_interval(secs => $5)
         WHERE ${LEASE_TABLE}.expires_at < now()
       RETURNING sandbox_id, owner_pod, generation, expires_at`,
      [key.sandboxId, key.tenantId, key.userId, ownerPod, this.ttlSeconds],
    )
    const row = rows[0]
    if (row === undefined) return undefined
    return {
      ...key,
      ownerPod: String(row.owner_pod),
      generation: Number(row.generation),
      expiresAt: new Date(String(row.expires_at)).toISOString(),
    }
  }

  /**
   * 续约：`owner_pod` 与 `generation` 都匹配且尚未过期才算成功。
   * @param key - 沙箱身份。
   * @param ownerPod - 自认为的持有者。
   * @param generation - 自认为的代数。
   * @returns `true` 续约成功；`false` 表示所有权已丢失，调用方必须放弃本地引用。
   */
  async renew(key: SandboxLeaseKey, ownerPod: string, generation: number): Promise<boolean> {
    const rows = await this.executor.query(
      `UPDATE ${LEASE_TABLE}
          SET renewed_at = now(), expires_at = now() + make_interval(secs => $4)
        WHERE sandbox_id = $1 AND owner_pod = $2 AND generation = $3 AND expires_at > now()
        RETURNING generation`,
      [key.sandboxId, ownerPod, generation, this.ttlSeconds],
    )
    return rows.length > 0
  }

  /**
   * 释放：只删自己那一代（别人接管后 release 不会误删）。
   * @param key - 沙箱身份。
   * @param ownerPod - 自认为的持有者。
   * @param generation - 自认为的代数。
   * @returns `true` 删除了一行；`false` 说明已不归自己。
   */
  async release(key: SandboxLeaseKey, ownerPod: string, generation: number): Promise<boolean> {
    const rows = await this.executor.query(
      `DELETE FROM ${LEASE_TABLE}
        WHERE sandbox_id = $1 AND owner_pod = $2 AND generation = $3
        RETURNING sandbox_id`,
      [key.sandboxId, ownerPod, generation],
    )
    return rows.length > 0
  }

  /**
   * 列出某租户的全部租约。
   *
   * 这是 `container-k8s` 的 `SandboxLeasePort` 要求的入口；按主体收窄用 {@link listByTenant}。
   * @param tenantId - 租户 ID。
   * @returns 该租户的租约。
   */
  async listTenant(tenantId: string): Promise<SandboxLease[]> {
    return await this.listByTenant(tenantId)
  }

  /**
   * 列出某租户（可再按主体收窄）的全部租约，供 reconcile 与 k8s Pod 列表对账。
   * @param tenantId - 租户 ID。
   * @param userId - 可选主体 ID。
   * @returns 租约列表。
   */
  async listByTenant(tenantId: string, userId?: string): Promise<SandboxLease[]> {
    const rows = await this.executor.query(
      `SELECT sandbox_id, tenant_id, user_id, owner_pod, generation, expires_at
         FROM ${LEASE_TABLE}
        WHERE tenant_id = $1 ${userId === undefined ? '' : 'AND user_id = $2'}`,
      userId === undefined ? [tenantId] : [tenantId, userId],
    )
    return rows.map(row => ({
      sandboxId: String(row.sandbox_id),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      ownerPod: String(row.owner_pod),
      generation: Number(row.generation),
      expiresAt: new Date(String(row.expires_at)).toISOString(),
    }))
  }

  /**
   * 列出全部租约（跨租户），供 reconcile 发现"Pod 都不在了、租约还挂着"的租户。
   * @returns 全部租约。
   */
  async listAll(): Promise<SandboxLease[]> {
    const rows = await this.executor.query(
      `SELECT sandbox_id, tenant_id, user_id, owner_pod, generation, expires_at FROM ${LEASE_TABLE}`,
    )
    return rows.map(row => ({
      sandboxId: String(row.sandbox_id),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      ownerPod: String(row.owner_pod),
      generation: Number(row.generation),
      expiresAt: new Date(String(row.expires_at)).toISOString(),
    }))
  }
}

/** 会话活性租约：谁正在写这个会话。 */
export class SessionLeaseClient {
  /**
   * @param executor - 执行 SQL 的接缝（生产是 `pg.Pool` 适配器）。
   * @param ttlSeconds - 租约时长，默认 {@link DEFAULT_LEASE_TTL_SECONDS}。
   */
  constructor(
    private readonly executor: SqlExecutor,
    private readonly ttlSeconds: number = DEFAULT_LEASE_TTL_SECONDS,
  ) {}

  /**
   * 抢一个会话的写入权：只有不存在或已过期才能抢到。
   * @param sessionId - 会话 ID。
   * @param ownerPod - 本副本的宿主 Pod 名。
   * @returns 抢到时的代数；被别人持有且未过期时为 undefined（调用方必须放弃写入）。
   */
  async claim(sessionId: string, ownerPod: string): Promise<{ generation: number } | undefined> {
    const rows = await this.executor.query(
      `INSERT INTO ${SESSION_LEASE_TABLE} (session_id, owner_pod, generation, granted_at, renewed_at, expires_at)
       VALUES ($1, $2, 1, now(), now(), now() + make_interval(secs => $3))
       ON CONFLICT (session_id) DO UPDATE
         SET owner_pod = EXCLUDED.owner_pod,
             generation = ${SESSION_LEASE_TABLE}.generation + 1,
             granted_at = now(),
             renewed_at = now(),
             expires_at = now() + make_interval(secs => $3)
         WHERE ${SESSION_LEASE_TABLE}.expires_at < now()
       RETURNING generation`,
      [sessionId, ownerPod, this.ttlSeconds],
    )
    const row = rows[0]
    return row === undefined ? undefined : { generation: Number(row.generation) }
  }

  /**
   * 续约：持有者与代数都要对得上，且尚未过期。
   * @param sessionId - 会话 ID。
   * @param ownerPod - 自认为的持有者。
   * @param generation - 自认为的代数。
   * @returns false 表示写入权已丢，调用方应停止写入。
   */
  async renew(sessionId: string, ownerPod: string, generation: number): Promise<boolean> {
    const rows = await this.executor.query(
      `UPDATE ${SESSION_LEASE_TABLE}
          SET renewed_at = now(), expires_at = now() + make_interval(secs => $4)
        WHERE session_id = $1 AND owner_pod = $2 AND generation = $3 AND expires_at > now()
        RETURNING generation`,
      [sessionId, ownerPod, generation, this.ttlSeconds],
    )
    return rows.length > 0
  }

  /**
   * 释放自己那一代租约。
   * @param sessionId - 会话 ID。
   * @param ownerPod - 自认为的持有者。
   * @param generation - 自认为的代数。
   * @returns 是否真的删掉了一行。
   */
  async release(sessionId: string, ownerPod: string, generation: number): Promise<boolean> {
    const rows = await this.executor.query(
      `DELETE FROM ${SESSION_LEASE_TABLE}
        WHERE session_id = $1 AND owner_pod = $2 AND generation = $3
        RETURNING session_id`,
      [sessionId, ownerPod, generation],
    )
    return rows.length > 0
  }

  /**
   * 读某会话当前是否有未过期的持有者。
   * @param sessionId - 会话 ID。
   * @returns 持有者与代数；无活租约时为 undefined。
   */
  async peek(sessionId: string): Promise<{ ownerPod: string; generation: number } | undefined> {
    const rows = await this.executor.query(
      `SELECT owner_pod, generation FROM ${SESSION_LEASE_TABLE}
        WHERE session_id = $1 AND expires_at > now()`,
      [sessionId],
    )
    const row = rows[0]
    return row === undefined ? undefined : { ownerPod: String(row.owner_pod), generation: Number(row.generation) }
  }

  /**
   * 轮次心跳：续约的同时把「轮次进行中」标记刷新到当前时刻。
   *
   * 写路径的续约只在有事件落库时发生；长工具调用（如 sleep 轮询）的静默窗口里租约会
   * 过期，「活租约=在跑」就会误报。持有副本在轮次运行期间定时调用本方法，静默窗口里
   * 租约与轮次标记都活着；副本崩溃后心跳停止，两者随 TTL 一起过期。
   * @param sessionId - 会话 ID。
   * @param ownerPod - 自认为的持有者。
   * @param generation - 自认为的代数。
   * @returns false 表示写入权已丢，调用方应停止心跳。
   */
  async renewTurn(sessionId: string, ownerPod: string, generation: number): Promise<boolean> {
    const rows = await this.executor.query(
      `UPDATE ${SESSION_LEASE_TABLE}
          SET renewed_at = now(), expires_at = now() + make_interval(secs => $4), turn_heartbeat_at = now()
        WHERE session_id = $1 AND owner_pod = $2 AND generation = $3 AND expires_at > now()
        RETURNING generation`,
      [sessionId, ownerPod, generation, this.ttlSeconds],
    )
    return rows.length > 0
  }

  /**
   * 轮次结束：清掉「轮次进行中」标记，租约本身保留（会话仍 attached，写入权不变）。
   * @param sessionId - 会话 ID。
   * @param ownerPod - 自认为的持有者。
   * @param generation - 自认为的代数。
   * @returns 是否真的清掉了一行的标记。
   */
  async clearTurn(sessionId: string, ownerPod: string, generation: number): Promise<boolean> {
    const rows = await this.executor.query(
      `UPDATE ${SESSION_LEASE_TABLE}
          SET turn_heartbeat_at = NULL
        WHERE session_id = $1 AND owner_pod = $2 AND generation = $3
        RETURNING session_id`,
      [sessionId, ownerPod, generation],
    )
    return rows.length > 0
  }

  /**
   * 批量回答「这些会话里哪些正在跑轮次」：轮次标记新鲜且租约未过期。
   *
   * 任何副本都能据此回答 session.list 的 running，不必找到持有副本——运行状态是
   * 库里一行带过期的事实，不是某个进程内存里的状态。
   * @param sessionIds - 待查的会话 ID（空数组直接回空集，不发查询）。
   * @returns 正在跑轮次的会话 ID 集合。
   */
  async runningAmong(sessionIds: readonly string[]): Promise<Set<string>> {
    if (sessionIds.length === 0) return new Set()
    const rows = await this.executor.query(
      `SELECT session_id FROM ${SESSION_LEASE_TABLE}
        WHERE session_id = ANY($1) AND expires_at > now()
          AND turn_heartbeat_at IS NOT NULL AND turn_heartbeat_at > now() - make_interval(secs => $2)`,
      [[...sessionIds], this.ttlSeconds],
    )
    return new Set(rows.map(row => String(row.session_id)))
  }
}
