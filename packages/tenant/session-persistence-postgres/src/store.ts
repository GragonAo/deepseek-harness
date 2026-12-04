/**
 * (Tenant, user)-keyed PostgreSQL {@link PersistenceBackend}: one schema per
 * tenant hosts `session_meta` and `session_event`, whose `user_id` columns
 * keep each authenticated subject's log apart within the tenant schema. Reads
 * resolve the ambient tenant and user at call entry (cross-tenant and
 * cross-user ids are unaddressable by construction); writes capture the owning
 * (tenant, user) at materialize/load time so an asynchronous flush that
 * outlives the request still lands in the right schema and user.
 *
 * The same store maintains `session_index`, one platform-level row per session
 * carrying the session-list facts (started, last question time) in the
 * transaction that appends the events that advance them, so a subject's
 * figures across every tenant are one indexed read instead of one log walk per
 * tenant. The rows are a view of the logs: {@link PostgresSessionStore.reindex}
 * rebuilds them from a tenant's partitions.
 * @module @deepseek-ai/dsh-session-persistence-postgres/src/store
 */

import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { PersistenceBackend, SessionIndexStats, SessionListPageOptions, SessionListPageRow, SessionPersistenceRevision, SessionPersistenceSnapshot, StoredPrefix, StoredSuffix } from '@deepseek-ai/dsh-session-persistence'
import { currentTenant, currentUser, requireTenant, requireUser, TenantId, tenantPartitionName } from '@deepseek-ai/dsh-tenant'
import type { UserId } from '@deepseek-ai/dsh-tenant'
import type { SqlExecutor } from './executor.ts'
import { assertTenantAgreement, headerFromRow, indexAdvance, META_COLUMNS, revisionOf } from './rows.ts'
import { INDEX_TABLE, PostgresSchema } from './schema.ts'
import { insertEvents, upsertIndex } from './writes.ts'

/**
 * The PostgreSQL session store. Implements {@link PersistenceBackend} with
 * rows of full-JSON events; `appendBatch` and `commitRepair` run in a single
 * transaction, so no torn tail exists and {@link StoredPrefix.tornMarker} is
 * never present.
 */
export class PostgresSessionStore implements PersistenceBackend<never> {
  readonly name = 'postgres'

  /** Session-id → owning (tenant, user), captured at materialize or a successful read. */
  private readonly bindings = new Map<SessionId, { tenant: TenantId; user: UserId }>()
  /** 分区与索引表的幂等物化；记忆化状态归它自己所有。 */
  private readonly schema: PostgresSchema

  constructor(readonly executor: SqlExecutor) {
    this.schema = new PostgresSchema(executor)
  }

  // --- Reads (ambient-tenant scoped) ---

  async loadStored(id: SessionId, signal?: AbortSignal): Promise<StoredPrefix<never> | undefined> {
    signal?.throwIfAborted()
    const tenant = requireTenant()
    const user = requireUser()
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const metaRows = await this.executor.query(
      `SELECT ${META_COLUMNS}, revision FROM ${schema}.session_meta WHERE id = $1 AND user_id = $2`,
      [id, user],
    )
    const metaRow = metaRows[0]
    if (metaRow === undefined) return undefined
    assertTenantAgreement(metaRow, tenant.id)
    this.bindings.set(id, { tenant: tenant.id, user })
    const eventRows = await this.executor.query(
      `SELECT event FROM ${schema}.session_event WHERE id = $1 AND user_id = $2 ORDER BY seq`,
      [id, user],
    )
    const events = eventRows.map(row => row.event as SessionEvent)
    const meta = headerFromRow(metaRow)
    return { meta, events, revision: revisionOf(schema, id, metaRow.revision) }
  }

  async readStoredRevision(
    id: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionPersistenceRevision | undefined> {
    signal?.throwIfAborted()
    const tenant = requireTenant()
    const user = requireUser()
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const rows = await this.executor.query(
      `SELECT revision FROM ${schema}.session_meta WHERE id = $1 AND user_id = $2`,
      [id, user],
    )
    const row = rows[0]
    if (row === undefined) return undefined
    this.bindings.set(id, { tenant: tenant.id, user })
    return revisionOf(schema, id, row.revision)
  }

  async loadStoredFrom(
    id: SessionId,
    fromSeq: number,
    signal?: AbortSignal,
    limit?: number,
  ): Promise<StoredSuffix | undefined> {
    signal?.throwIfAborted()
    const tenant = requireTenant()
    const user = requireUser()
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const metaRows = await this.executor.query(
      `SELECT ${META_COLUMNS} FROM ${schema}.session_meta WHERE id = $1 AND user_id = $2`,
      [id, user],
    )
    const metaRow = metaRows[0]
    if (metaRow === undefined) return undefined
    assertTenantAgreement(metaRow, tenant.id)
    this.bindings.set(id, { tenant: tenant.id, user })
    const eventRows = await this.executor.query(
      `SELECT event FROM ${schema}.session_event WHERE id = $1 AND user_id = $2 AND seq >= $3 ORDER BY seq${limit === undefined ? '' : ' LIMIT $4'}`,
      limit === undefined ? [id, user, fromSeq] : [id, user, fromSeq, limit],
    )
    return { meta: headerFromRow(metaRow), events: eventRows.map(row => row.event as SessionEvent) }
  }

  /**
   * 单行点查一个会话的 header 与 revision，不读任何事件行（服务 `snapshot` 的物理原语）。
   * 走 `session_meta` 主键，存在性检查不必再扫全表。
   * @param id - 会话 ID。
   * @param signal - 查询前的取消信号。
   * @returns header 与版本令牌；会话不存在时 undefined。
   */
  async readStoredSnapshot(
    id: SessionId,
    signal?: AbortSignal,
  ): Promise<{ meta: SessionHeader; revision: SessionPersistenceRevision } | undefined> {
    signal?.throwIfAborted()
    const tenant = requireTenant()
    const user = requireUser()
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const rows = await this.executor.query(
      `SELECT ${META_COLUMNS}, revision FROM ${schema}.session_meta WHERE id = $1 AND user_id = $2`,
      [id, user],
    )
    const row = rows[0]
    if (row === undefined) return undefined
    assertTenantAgreement(row, tenant.id)
    this.bindings.set(id, { tenant: tenant.id, user })
    return { meta: headerFromRow(row), revision: revisionOf(schema, id, row.revision) }
  }

  /**
   * 读一个会话日志的最后 `limit` 条事件（服务 `readTail` 的物理原语）：
   * `ORDER BY seq DESC LIMIT` 走 `(id, seq)` 主键取尾部，再翻回升序。
   * @param id - 会话 ID。
   * @param limit - 最多返回的尾部事件数（协调器已校验为正安全整数）。
   * @param signal - 查询前的取消信号。
   * @returns header 与按 seq 升序的尾部事件；会话不存在时 undefined。
   */
  async loadStoredTail(id: SessionId, limit: number, signal?: AbortSignal): Promise<StoredSuffix | undefined> {
    signal?.throwIfAborted()
    const tenant = requireTenant()
    const user = requireUser()
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const metaRows = await this.executor.query(
      `SELECT ${META_COLUMNS} FROM ${schema}.session_meta WHERE id = $1 AND user_id = $2`,
      [id, user],
    )
    const metaRow = metaRows[0]
    if (metaRow === undefined) return undefined
    assertTenantAgreement(metaRow, tenant.id)
    this.bindings.set(id, { tenant: tenant.id, user })
    const eventRows = await this.executor.query(
      `SELECT event FROM ${schema}.session_event WHERE id = $1 AND user_id = $2 ORDER BY seq DESC LIMIT $3`,
      [id, user, limit],
    )
    const events = eventRows.map(row => row.event as SessionEvent).reverse()
    return { meta: headerFromRow(metaRow), events }
  }

  async list(signal?: AbortSignal): Promise<SessionHeader[]> {
    signal?.throwIfAborted()
    const tenant = currentTenant()
    const user = currentUser()
    // A boot-time global sweep (the single-user workspace registry's history
    // bootstrap) has no request tenant or user; it indexes nothing rather than
    // failing the whole boot. Returns the empty list — no tenant's or user's
    // data leaks — while per-id reads stay `requireTenant`/`requireUser`-gated.
    if (tenant === undefined || user === undefined) return []
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const rows = await this.executor.query(
      `SELECT ${META_COLUMNS} FROM ${schema}.session_meta WHERE user_id = $1 ORDER BY created_at`,
      [user],
    )
    return rows.map(headerFromRow)
  }

  /**
   * List the ambient user's conversations straight from `session_index`.
   *
   * The index already carries the three facts a session list needs — `started` (blankness),
   * `last_prompt_at` and the derived `updated_at` ordering key — and it is maintained in the same
   * transaction as the events that advance them, so answering from it is both cheaper than walking
   * `session_meta` per row and no less current. Ordering, the delegated-run filter, and the page
   * bound all happen in SQL: a caller never materializes a whole case to show a sidebar.
   * @param options - the page bound and whether delegated runs are included.
   * @param signal - aborts before the query runs.
   * @returns newest-first rows, or `undefined` when there is no ambient (tenant, user).
   */
  async listIndexPage(options: SessionListPageOptions, signal?: AbortSignal): Promise<SessionListPageRow[] | undefined> {
    signal?.throwIfAborted()
    const tenant = currentTenant()
    const user = currentUser()
    if (tenant === undefined || user === undefined) return undefined
    await this.schema.ensureIndex()
    const rows = await this.executor.query(
      `SELECT session_id, created_at, started, last_prompt_at, parent_session, origin, updated_at
         FROM ${INDEX_TABLE}
        WHERE tenant_id = $1 AND user_id = $2 ${options.includeDelegated ? '' : 'AND parent_session IS NULL'}
        ORDER BY updated_at DESC
        LIMIT $3`,
      [tenant.id, user, options.limit],
    )
    return rows.map(row => ({
      id: row.session_id as SessionId,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      started: row.started === true,
      ...row.last_prompt_at === null || row.last_prompt_at === undefined
        ? {}
        : { lastPromptAt: Number(row.last_prompt_at) },
      ...row.parent_session === null || row.parent_session === undefined
        ? {}
        : { parentSession: row.parent_session as SessionId },
      ...row.origin === null || row.origin === undefined ? {} : { origin: row.origin as 'subagent' },
    }))
  }

  /**
   * List every stored snapshot across the ambient (tenant, user), newest
   * metadata first.
   * @param signal - aborts the discovery before it runs.
   * @returns the user's session snapshots, each with its durable revision.
   */
  async listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    signal?.throwIfAborted()
    const tenant = currentTenant()
    const user = currentUser()
    if (tenant === undefined || user === undefined) return []
    const schema = tenantPartitionName(tenant.id)
    await this.schema.ensureSchema(schema)
    const rows = await this.executor.query(
      `SELECT ${META_COLUMNS}, revision FROM ${schema}.session_meta WHERE user_id = $1 ORDER BY created_at`,
      [user],
    )
    return rows.map(row => ({
      header: headerFromRow(row),
      revision: revisionOf(schema, row.id as SessionId, row.revision),
    }))
  }

  // --- Writes (owning-tenant bound) ---

  async appendBatch(meta: SessionHeader, events: readonly SessionEvent[], isMaterialized: boolean): Promise<void> {
    const { tenant, user } = this.owningScope(meta.id, isMaterialized)
    const schema = tenantPartitionName(tenant)
    await this.schema.ensureSchema(schema)
    await this.executor.transaction(async (tx) => {
      if (!isMaterialized) {
        await tx.query(
          `INSERT INTO ${schema}.session_meta (${META_COLUMNS}, revision) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0)`,
          [
            meta.id,
            user,
            tenant,
            meta.version,
            meta.createdAt,
            meta.cwd ?? null,
            meta.parentSession ?? null,
            meta.seedLength ?? null,
            meta.origin ?? null,
            meta.delegationDepth ?? null,
            meta.agentPreset ?? null,
          ],
        )
      }
      await insertEvents(tx, schema, meta.id, user, events)
      await tx.query(`UPDATE ${schema}.session_meta SET revision = revision + 1 WHERE id = $1`, [meta.id])
      const advance = indexAdvance(events)
      // A materialization always seeds the row, so a session the index has
      // never seen gets one even when its first batch starts no turn; a later
      // batch writes only when it advances a fact.
      if (!isMaterialized) await upsertIndex(tx, tenant, user, meta, advance ?? { started: false, lastPromptAt: null })
      else if (advance !== undefined) await upsertIndex(tx, tenant, user, meta, advance)
    })
    if (!isMaterialized) this.bindings.set(meta.id, { tenant, user })
  }

  async commitRepair(
    meta: SessionHeader,
    _tornMarker: undefined,
    closers: readonly SessionEvent[],
  ): Promise<void> {
    if (closers.length === 0) return
    const { tenant, user } = this.owningScope(meta.id, true)
    const schema = tenantPartitionName(tenant)
    await this.schema.ensureSchema(schema)
    await this.executor.transaction(async (tx) => {
      await insertEvents(tx, schema, meta.id, user, closers)
      await tx.query(`UPDATE ${schema}.session_meta SET revision = revision + 1 WHERE id = $1`, [meta.id])
    })
  }

  async close(): Promise<void> {
    await this.executor.close()
  }

  /**
   * Delete one session's durable footprint: its `session_event` rows and its
   * `session_meta` row, in one transaction, then the captured binding. Both
   * deletes are scoped to the owning (tenant, user) like every other write, so
   * the captured binding is used when a load materialized the session earlier
   * in this process and the ambient scope otherwise. Deleting an absent session
   * is a no-op.
   * @param id - the persisted session to remove.
   * @param signal - aborts before the transaction runs.
   */
  async remove(id: SessionId, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const { tenant, user } = this.owningScope(id, true)
    const schema = tenantPartitionName(tenant)
    await this.schema.ensureSchema(schema)
    await this.executor.transaction(async (tx) => {
      await tx.query(`DELETE FROM ${schema}.session_event WHERE id = $1 AND user_id = $2`, [id, user])
      await tx.query(`DELETE FROM ${schema}.session_meta WHERE id = $1 AND user_id = $2`, [id, user])
      await tx.query(
        `DELETE FROM ${INDEX_TABLE} WHERE tenant_id = $1 AND user_id = $2 AND session_id = $3`,
        [tenant, user, id],
      )
    })
    this.bindings.delete(id)
  }

  // --- Conversation index (platform-level) ---

  /**
   * Read one subject's conversation figures across every tenant. Unlike the
   * ambient-scoped reads above, this one names its subject: the index exists so
   * a management surface can answer for a user it is not authenticated as.
   * @param user - the subject whose figures to read.
   * @returns one entry per tenant that subject has conversations in, ordered by tenant id.
   */
  async statsOf(user: string): Promise<SessionIndexStats[]> {
    await this.schema.ensureIndex()
    const rows = await this.executor.query(
      `SELECT tenant_id,
              count(*) AS session_count,
              max(last_prompt_at) AS last_prompt_at,
              max(GREATEST(created_at, last_prompt_at)) AS updated_at
       FROM ${INDEX_TABLE}
       WHERE user_id = $1 AND started AND parent_session IS NULL AND origin IS DISTINCT FROM 'subagent'
       GROUP BY tenant_id
       ORDER BY tenant_id`,
      [user],
    )
    return rows.map(row => ({
      tenant: String(row.tenant_id),
      sessionCount: Number(row.session_count),
      lastPromptAt: row.last_prompt_at === null || row.last_prompt_at === undefined
        ? null
        : Number(row.last_prompt_at),
      updatedAt: Number(row.updated_at),
    }))
  }

  /**
   * Rebuild one tenant's index rows from its stored partitions: sessions
   * written before the index existed have no row, and neither has any written
   * by a process that crashed between the append and its index write. The
   * rebuild folds the stored log exactly as the append path does; a row already
   * advanced is left advanced.
   * @param tenant - the tenant id whose partitions to fold.
   * @returns how many rows the rebuild wrote.
   */
  async reindex(tenant: string): Promise<number> {
    await this.schema.ensureIndex()
    const schema = tenantPartitionName(TenantId(tenant))
    await this.schema.ensureSchema(schema)
    const rows = await this.executor.query(
      `INSERT INTO ${INDEX_TABLE} (tenant_id, user_id, session_id, created_at, started, last_prompt_at, parent_session, origin, updated_at)
       SELECT m.tenant_id, m.user_id, m.id, m.created_at,
              EXISTS (
                SELECT 1 FROM ${schema}.session_event e
                WHERE e.id = m.id AND e.user_id = m.user_id AND e.event->>'type' = 'turn/start'
              ),
              (
                SELECT max((e.event->>'time')::bigint) FROM ${schema}.session_event e
                WHERE e.id = m.id AND e.user_id = m.user_id AND e.event->>'type' = 'user/message'
                  AND e.event->'data'->'source'->>'kind' = 'user'
              ),
              m.parent_session, m.origin, $1
       FROM ${schema}.session_meta m
       ON CONFLICT (tenant_id, user_id, session_id) DO UPDATE SET
         started = ${INDEX_TABLE}.started OR EXCLUDED.started,
         last_prompt_at = GREATEST(${INDEX_TABLE}.last_prompt_at, EXCLUDED.last_prompt_at),
         updated_at = EXCLUDED.updated_at
       RETURNING session_id`,
      [Date.now()],
    )
    return rows.length
  }

  // --- Internal ---

  /**
   * Resolve the (tenant, user) that owns a session id for a write.
   * Materialization captures the ambient (authenticated) tenant and user;
   * later writes reuse the captured binding so an asynchronous flush that
   * outlives the request still targets the same schema and user, and falls
   * back to the ambient scope for request-scoped repair of a session this
   * process never materialized.
   */
  private owningScope(id: SessionId, isMaterialized: boolean): { tenant: TenantId; user: UserId } {
    if (isMaterialized) {
      const bound = this.bindings.get(id)
      if (bound !== undefined) return bound
    }
    return { tenant: requireTenant().id, user: requireUser() }
  }

}
