/**
 * Opt-in tenant-keyed PostgreSQL persistence provider. Logical sessions remain
 * unchanged; the physical backend stores each session's header in
 * `session_meta` and its events as full-JSON rows in `session_event`, both
 * inside a per-tenant schema. The same store maintains the platform-level
 * conversation index (`ctx.sessionIndex`) that answers a subject's figures
 * across tenants without walking their logs.
 * @module @deepseek-ai/dsh-session-persistence-postgres
 */

import { SandboxLeaseClient, SessionLeaseClient } from './lease.ts'
import { PostgresSchema } from './schema.ts'

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Pool } from 'pg'
import type { PoolClient } from 'pg'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionPreparation,
} from '@deepseek-ai/dsh-session'
import {
  DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
  DEFAULT_MAX_PENDING_EVENTS,
  MAX_WRITE_BATCH_DELAY_MS,
  PersistenceCoordinator,
  SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionInspection,
  SessionLocation,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import { PostgresSessionStore } from './store.ts'
import type { SqlExecutor } from './executor.ts'

export { PostgresSessionStore } from './store.ts'
export { SandboxLeaseClient, LEASE_TABLE, DEFAULT_LEASE_TTL_SECONDS } from './lease.ts'
export type { SandboxLease, SandboxLeaseKey } from './lease.ts'
export type { SqlExecutor } from './executor.ts'

/** Plugin configuration. */
export interface Config {
  /** PostgreSQL connection URI for the shared instance hosting every tenant schema. */
  connectionString: string
  /** Maximum cold Session preparations retained for history-to-resume reuse. */
  preparedSessionCacheSize?: number
  /** Fixed live-event coalescing window; not a backend completion deadline. */
  writeBatchMaxDelayMs?: number
  /** Maximum events one live session retains while durable writes fail; overflow drops new events. */
  maxPendingEvents?: number
  /**
   * 多久没有新事件才把未收尾的尾轮次判成崩溃孤儿（毫秒，默认 90000）。
   * 多副本下这是防止「刷新页面 → 另一个副本冷加载 → 把在跑的轮次关掉」的闸门。
   */
  interruptedFreshnessMs?: number
}

/** PostgreSQL `SessionPersistence` provider with a tenant-schema physical codec. */
export class PostgresSessionPersistence extends SessionPersistence {
  override readonly supportsRawArtifacts = false
  override readonly name = 'session-persistence-postgres'

  static inject = ['sessions']

  static Config: z<Config> = z.object({
    connectionString: z.string().required(),
    preparedSessionCacheSize: z.number().step(1).min(1).default(DEFAULT_PREPARED_SESSION_CACHE_SIZE),
    writeBatchMaxDelayMs: z.number().step(1).min(1).max(MAX_WRITE_BATCH_DELAY_MS)
      .default(DEFAULT_WRITE_BATCH_MAX_DELAY_MS),
    maxPendingEvents: z.number().step(1).min(1).default(DEFAULT_MAX_PENDING_EVENTS),
  })

  private readonly store: PostgresSessionStore
  private readonly leaseClient: SandboxLeaseClient
  private readonly sessionLease: SessionLeaseClient
  private readonly coordinator: PersistenceCoordinator<never>

  constructor(ctx: Context, public config: Config) {
    super(ctx)
    const preparedSessionCacheSize = config.preparedSessionCacheSize
      ?? DEFAULT_PREPARED_SESSION_CACHE_SIZE
    const writeBatchMaxDelayMs = config.writeBatchMaxDelayMs
      ?? DEFAULT_WRITE_BATCH_MAX_DELAY_MS
    // 会话存储与沙箱租约共用同一个连接池：两者落在同一个库，各开一个池只是多一份资源。
    const executor = createPgExecutor(new Pool({ connectionString: config.connectionString }))
    this.store = new PostgresSessionStore(executor)
    this.leaseClient = new SandboxLeaseClient(executor)
    this.sessionLease = new SessionLeaseClient(executor)
    // 租约表是宿主多副本协调的前提；建表失败不该拖垮会话存储（单副本部署根本不用它），
    // 但必须留痕——否则多副本时会以「所有副本都抢不到租约」的方式表现。
    ctx.effect(() => {
      const pgSchema = new PostgresSchema(executor)
      void Promise.all([pgSchema.ensureLease(), pgSchema.ensureSessionLease()]).catch((error: unknown) => {
        ctx.logger.warn(
          'session-persistence-postgres: could not materialize %s: %s',
          'sandbox_lease', error instanceof Error ? error.message : String(error),
        )
      })
      return () => {}
    }, 'session-persistence-postgres sandbox lease table')
    this.coordinator = new PersistenceCoordinator(ctx, this.store, {
      preparedSessionCacheSize,
      writeBatchMaxDelayMs,
      maxPendingEvents: config.maxPendingEvents ?? DEFAULT_MAX_PENDING_EVENTS,
      interruptedFreshnessMs: config.interruptedFreshnessMs ?? 90_000,
      // 会话活性租约：别的副本正在写的会话，本副本不认领（不写种子），从而不会撞 seq 主键。
      liveLease: this.sessionLease,
      ownerPod: process.env.HOSTNAME ?? 'local',
    })
    // The store maintains the conversation index in the same transactions as
    // the logs it indexes, so serving it needs no second pool or second owner.
    ctx.provide('sessionIndex', {
      statsOf: (user: string) => this.store.statsOf(user),
      reindex: (tenant: string) => this.store.reindex(tenant),
    })
  }

  /**
   * 沙箱租约客户端（与本次会话存储共用连接池）。
   *
   * 宿主把它交给 `container-k8s` 的 `lease` 配置；未注入时那边退回单副本语义。
   */
  get sandboxLease(): SandboxLeaseClient {
    return this.leaseClient
  }

  /** 轮次心跳走协调器：只有本副本确实持有租约时才刷新（持有权在协调器手里）。 */
  override heartbeatTurn(id: SessionId): Promise<void> {
    return this.coordinator.heartbeatTurn(id)
  }

  /** 轮次结束清标记，同样经协调器核对持有权。 */
  override clearTurnHeartbeat(id: SessionId): Promise<void> {
    return this.coordinator.clearTurnHeartbeat(id)
  }

  /** 跨副本 running 查询：任何副本都读同一张租约表，不必找到持有者。 */
  override async runningAmong(ids: readonly SessionId[]): Promise<ReadonlySet<SessionId>> {
    const running = await this.sessionLease.runningAmong(ids)
    return new Set([...running].map(id => id as SessionId))
  }

  /** PostgreSQL stores sessions in one database, not one artifact per session. */
  locate(_meta: SessionHeader): SessionLocation | undefined {
    return undefined
  }

  create(meta: SessionHeader): Promise<void> {
    return this.coordinator.create(meta)
  }

  append(id: SessionId, events: readonly SessionEvent[]): Promise<void> {
    return this.coordinator.append(id, events)
  }

  delete(id: SessionId): Promise<void> {
    return this.coordinator.delete(id)
  }

  isDeleted(id: SessionId): boolean {
    return this.coordinator.isDeleted(id)
  }

  override prepare(id: SessionId, signal?: AbortSignal): Promise<SessionPreparation> {
    return this.coordinator.prepare(id, signal)
  }

  load(id: SessionId): Promise<SessionInspection> {
    return this.coordinator.load(id)
  }

  inspect(id: SessionId, signal?: AbortSignal): Promise<SessionInspection> {
    return this.coordinator.inspect(id, signal)
  }

  readFrom(
    id: SessionId,
    fromSeq: number,
    signal?: AbortSignal,
    limit?: number,
  ): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    return this.coordinator.readFrom(id, fromSeq, signal, limit)
  }

  override readTail(id: SessionId, limit: number, signal?: AbortSignal): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    return this.coordinator.readTail(id, limit, signal)
  }

  list(signal?: AbortSignal): Promise<SessionHeader[]> {
    return this.store.list(signal)
  }

  listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    return this.store.listSnapshots(signal)
  }

  override snapshot(id: SessionId, signal?: AbortSignal): Promise<SessionPersistenceSnapshot | undefined> {
    return this.coordinator.snapshot(id, signal)
  }
}

/** Wrap one client's query surface (no nested transactions). */
function clientExecutor(client: PoolClient): SqlExecutor {
  return {
    query: async (text, values) => {
      const result = values === undefined ? await client.query(text) : await client.query(text, [...values])
      return result.rows as readonly Record<string, unknown>[]
    },
    transaction: () => {
      throw new Error('nested transactions are not supported by the pg adapter')
    },
    close: async () => {},
  }
}

/**
 * Adapt a `pg` pool to the {@link SqlExecutor} seam. `transaction` checks out
 * a client and commits on resolution or rolls back on rejection.
 * @param pool - the live `pg.Pool`.
 * @returns the executor wrapping the pool.
 */
export function createPgExecutor(pool: Pool): SqlExecutor {
  return {
    query: async (text, values) => {
      const result = values === undefined ? await pool.query(text) : await pool.query(text, [...values])
      return result.rows as readonly Record<string, unknown>[]
    },
    transaction: async (fn) => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await fn(clientExecutor(client))
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {
          // Swallow: the transaction is already doomed; the original `error`
          // is the signal worth surfacing, not a failed rollback of it.
        })
        throw error
      } finally {
        client.release()
      }
    },
    close: () => pool.end(),
  }
}

export default PostgresSessionPersistence
