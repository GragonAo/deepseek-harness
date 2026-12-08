/**
 * 每租户分区与那张共享索引表的幂等物化。
 *
 * 物化只做一次：一次成功的物化按 schema 记忆化，一个进程里同一条 DDL 不会重复发出；失败的物化
 * 从记忆表里撤掉，于是下一个请求会重新试一次，而不是把一个瞬时故障变成永久状态。
 * @module @deepseek-ai/dsh-session-persistence-postgres/schema
 */

import type { SqlExecutor } from './executor.ts'
import { LEASE_TABLE, SESSION_LEASE_TABLE } from './lease.ts'

/**
 * 对话索引表，一行一个会话。
 *
 * 它落在连接自己的 schema 里、与 `tenant_record` 并排，而不是某个租户分区里：一个主体的数字跨租户，
 * 分区内的表一次只能回答一个租户。
 */
export const INDEX_TABLE = 'session_index'

/** 每租户分区与共享索引表的幂等物化。 */
export class PostgresSchema {
  private ensuredIndex: Promise<void> | undefined
  private ensuredSessionLease: Promise<void> | undefined
  private ensuredLease: Promise<void> | undefined
  private readonly ensuredSchemas = new Map<string, Promise<void>>()

  /**
   * @param executor - 直接执行 DDL 的执行器（不参与任何事务）。
   */
  constructor(private readonly executor: SqlExecutor) {}

  /**
   * 确保共享索引表存在，一个进程只发一次。
   * @returns 物化完成的 promise。
   */
  ensureIndex(): Promise<void> {
    const existing = this.ensuredIndex
    if (existing !== undefined) return existing
    const pending = this.materializeIndex()
    this.ensuredIndex = pending
    pending.catch(() => { this.ensuredIndex = undefined })
    return pending
  }

  /**
   * 确保一个租户分区存在，每个 schema 只发一次。
   * @param schema - 租户分区的 schema 名。
   * @returns 物化完成的 promise。
   */
  ensureSchema(schema: string): Promise<void> {
    const existing = this.ensuredSchemas.get(schema)
    if (existing !== undefined) return existing
    const pending = this.materializeSchema(schema)
    this.ensuredSchemas.set(schema, pending)
    pending.catch(() => this.ensuredSchemas.delete(schema))
    return pending
  }

  /**
   * 确保沙箱租约表存在，一个进程只发一次。
   *
   * 多副本宿主靠它协调沙箱归属：没有这张表就退回单副本（1 副本时租约仍是可用的，
   * 只是没有第二个副本参与竞争）。
   * @returns 物化完成的 promise。
   */
  ensureLease(): Promise<void> {
    const existing = this.ensuredLease
    if (existing !== undefined) return existing
    const pending = this.materializeLease()
    this.ensuredLease = pending
    pending.catch(() => { this.ensuredLease = undefined })
    return pending
  }

  /**
   * 确保会话活性租约表存在（与沙箱租约同样幂等）。
   * @returns 物化完成的 promise。
   */
  ensureSessionLease(): Promise<void> {
    const existing = this.ensuredSessionLease
    if (existing !== undefined) return existing
    const pending = this.materializeSessionLease()
    this.ensuredSessionLease = pending
    pending.catch(() => { this.ensuredSessionLease = undefined })
    return pending
  }

  /** 建出会话活性租约表。 */
  private async materializeSessionLease(): Promise<void> {
    await this.executor.query(`CREATE TABLE IF NOT EXISTS ${SESSION_LEASE_TABLE} (
      session_id text PRIMARY KEY,
      owner_pod text NOT NULL,
      generation bigint NOT NULL DEFAULT 1,
      granted_at timestamptz NOT NULL DEFAULT now(),
      renewed_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      turn_heartbeat_at timestamptz
    )`)
    // 已部署的表补列：轮次心跳是后加的，旧表没有它；NULL 即「没有进行中的轮次」。
    await this.executor.query(`ALTER TABLE ${SESSION_LEASE_TABLE} ADD COLUMN IF NOT EXISTS turn_heartbeat_at timestamptz`)
    await this.executor.query(`CREATE INDEX IF NOT EXISTS ${SESSION_LEASE_TABLE}_expiry ON ${SESSION_LEASE_TABLE} (expires_at)`)
  }

  /**
   * 建出共享索引表。每个租户分区的物化也会确保它，所以只走追加路径的部署不会多发一条。
   *
   * `session_index_updated` 按 (租户, 用户, updated_at DESC) 支撑会话列表的排序分页。
   */
  private async materializeIndex(): Promise<void> {
    await this.executor.query(`CREATE TABLE IF NOT EXISTS ${INDEX_TABLE} (
      tenant_id text NOT NULL,
      user_id text NOT NULL,
      session_id text NOT NULL,
      created_at bigint NOT NULL,
      started boolean NOT NULL DEFAULT false,
      last_prompt_at bigint,
      parent_session text,
      origin text,
      updated_at bigint NOT NULL,
      PRIMARY KEY (tenant_id, user_id, session_id)
    )`)
    await this.executor.query(`CREATE INDEX IF NOT EXISTS ${INDEX_TABLE}_user ON ${INDEX_TABLE} (user_id)`)
    await this.executor.query(`CREATE INDEX IF NOT EXISTS ${INDEX_TABLE}_updated ON ${INDEX_TABLE} (tenant_id, user_id, updated_at DESC)`)
  }

  /**
   * 建出沙箱租约表：一行一个沙箱，`owner_pod + generation` 标识当前持有者。
   *
   * 索引按「租户+主体」（reconcile 按主体对账）与 `expires_at`（找可接管的过期租约）。
   */
  private async materializeLease(): Promise<void> {
    await this.executor.query(`CREATE TABLE IF NOT EXISTS ${LEASE_TABLE} (
      sandbox_id text PRIMARY KEY,
      tenant_id text NOT NULL,
      user_id text NOT NULL,
      owner_pod text NOT NULL,
      generation bigint NOT NULL DEFAULT 1,
      granted_at timestamptz NOT NULL DEFAULT now(),
      renewed_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    )`)
    await this.executor.query(`CREATE INDEX IF NOT EXISTS ${LEASE_TABLE}_owner ON ${LEASE_TABLE} (tenant_id, user_id)`)
    await this.executor.query(`CREATE INDEX IF NOT EXISTS ${LEASE_TABLE}_expiry ON ${LEASE_TABLE} (expires_at)`)
  }

  /**
   * 建出一个租户分区：schema 本身、`session_meta` 与 `session_event`。
   *
   * `session_meta_user` 索引让按用户的列表与点查不必扫整个分区。
   * @param schema - 租户分区的 schema 名。
   */
  private async materializeSchema(schema: string): Promise<void> {
    await this.ensureIndex()
    await this.executor.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
    await this.executor.query(`CREATE TABLE IF NOT EXISTS ${schema}.session_meta (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      tenant_id text NOT NULL,
      version integer NOT NULL,
      created_at bigint NOT NULL,
      cwd text,
      parent_session text,
      seed_length integer,
      origin text,
      delegation_depth integer,
      agent_preset text,
      revision bigint NOT NULL DEFAULT 0
    )`)
    await this.executor.query(`CREATE TABLE IF NOT EXISTS ${schema}.session_event (
      id text NOT NULL,
      user_id text NOT NULL,
      seq bigint NOT NULL,
      event jsonb NOT NULL,
      PRIMARY KEY (id, seq)
    )`)
    await this.executor.query(`CREATE INDEX IF NOT EXISTS session_meta_user ON ${schema}.session_meta (user_id)`)
  }
}
