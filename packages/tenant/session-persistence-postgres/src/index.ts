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
import { SessionEventFeed } from './session-event-feed.ts'
import { createPgSessionEventChannel } from './session-event-channel.ts'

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
  })

  private readonly store: PostgresSessionStore
  private readonly leaseClient: SandboxLeaseClient
  private readonly remoteEvents: CrossReplicaSessionEvents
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
    this.remoteEvents = new CrossReplicaSessionEvents(
      () => new SessionEventFeed(
        // 分区名即通知载荷第一段，直接按分区读增量。
        { readAfter: (partition, sessionId, afterSeq) => this.store.readAfter(partition, sessionId, afterSeq) },
        createPgSessionEventChannel(config.connectionString, (error) => {
          ctx.logger.warn('session-persistence-postgres: session event channel failed: %s', error instanceof Error ? error.message : String(error))
        }),
      ),
    )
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
      interruptedFreshnessMs: config.interruptedFreshnessMs ?? 90_000,
      // 会话活性租约：别的副本正在写的会话，本副本不认领（不写种子），从而不会撞 seq 主键。
      liveLease: new SessionLeaseClient(executor),
      ownerPod: process.env.HOSTNAME ?? 'local',
    })
    // The store maintains the conversation index in the same transactions as
    // the logs it indexes, so serving it needs no second pool or second owner.
    // 跨副本事件源：与 api-proxy 的 RemoteSessionEventSource 结构一致，按固定名字登记。
    ctx.provide('remoteSessionEvents', this.remoteEvents as never)
    ctx.provide('sessionIndex', {
      statsOf: (user: string) => this.store.statsOf(user),
      reindex: (tenant: string) => this.store.reindex(tenant),
    })
  }

  /**
   * 跨副本会话事件源（与 `host/apiproxy` 的 `RemoteSessionEventSource` 结构兼容）。
   *
   * 结构兼容而不是互相 import：本包不依赖 host 层，host 也不依赖数据库实现，
   * 由 compose 负责把两者接起来。没有订阅者时它不建立 LISTEN 连接。
   */
  get remoteSessionEvents(): CrossReplicaSessionEvents {
    return this.remoteEvents
  }

  /**
   * 沙箱租约客户端（与本次会话存储共用连接池）。
   *
   * 宿主把它交给 `container-k8s` 的 `lease` 配置；未注入时那边退回单副本语义。
   */
  get sandboxLease(): SandboxLeaseClient {
    return this.leaseClient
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
  ): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
    return this.coordinator.readFrom(id, fromSeq, signal)
  }

  list(signal?: AbortSignal): Promise<SessionHeader[]> {
    return this.store.list(signal)
  }

  listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    return this.store.listSnapshots(signal)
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

/** 一批远端事件（结构上等同 host/apiproxy 的 RemoteSessionEventBatch）。 */
export interface CrossReplicaEventBatch {
  /** 会话 ID。 */
  sessionId: string
  /** 按 seq 升序的事件。 */
  events: readonly SessionEvent[]
}

/**
 * 跨副本事件的惰性入口：第一个订阅者到来时才建立 LISTEN 连接，最后一个订阅者离开时停掉。
 *
 * 单副本部署里 `events.mux` 从不订阅它，因此那条独占连接根本不会建立。
 */
export class CrossReplicaSessionEvents {
  private readonly listeners = new Set<(batch: CrossReplicaEventBatch) => void>()
  private feed: SessionEventFeed | undefined
  private starting: Promise<void> | undefined

  /**
   * @param createFeed - 建立读端（只有真正需要时才调用）。
   */
  constructor(private readonly createFeed: () => SessionEventFeed) {}

  /**
   * 订阅其它副本产生的会话事件。
   * @param listener - 每批增量调用一次。
   * @returns 退订函数；最后一个订阅者离开时关闭 LISTEN 连接。
   */
  onEvents(listener: (batch: CrossReplicaEventBatch) => void): () => void {
    this.listeners.add(listener)
    this.starting ??= this.start()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size > 0) return
      const feed = this.feed
      this.feed = undefined
      this.starting = undefined
      if (feed !== undefined) void feed.stop()
    }
  }

  /** 起读端并把批次分发给所有订阅者。 */
  private async start(): Promise<void> {
    const feed = this.createFeed()
    this.feed = feed
    await feed.start((batch) => {
      const event = { sessionId: batch.sessionId, events: batch.events }
      for (const listener of this.listeners) listener(event)
    })
  }

  /**
   * 记下本副本已投递过的位置（本副本自己产生的会话不该再当远端增量重发）。
   * @param partition - 租户分区 schema 名。
   * @param sessionId - 会话 ID。
   * @param seq - 已投递到的位置。
   * @returns 无。
   */
  markDelivered(partition: string, sessionId: string, seq: number): void {
    this.feed?.markDelivered(partition, sessionId, seq)
  }
}
