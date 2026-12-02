/**
 * 事务内的写入：把一批事件作为多行 INSERT 追加，以及写一个会话的索引事实。
 *
 * 两个函数都跑在调用方的事务上，所以一次 flush 无论分成几个语句都是全有或全无：不留截断的尾部，
 * 索引行也与产生它的事件一起提交。
 * @module @deepseek-ai/dsh-session-persistence-postgres/writes
 */

import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { TenantId, UserId } from '@deepseek-ai/dsh-tenant'
import type { SqlExecutor } from './executor.ts'
import { encodeJson } from './rows.ts'
import { INDEX_TABLE } from './schema.ts'

/**
 * 每条 INSERT 语句里的事件行数（每行四个参数，远在 wire 协议上限之内）。
 *
 * 一次 live 事件的 flush 因此是「每块一次往返」而不是「每个事件一次往返」：一个流式回合每个 token
 * 就是一条 chunk 事件，逐事件语句会把一个繁忙回合变成几千次串行往返，和同一事件循环上的每个其它
 * 请求抢时间。
 */
const EVENT_ROWS_PER_STATEMENT = 200

/**
 * 会话事件的通知频道。
 *
 * 一次 flush 只发一条通知（载荷是 `<schema>:<session>:<maxSeq>`），它只说「到这个 seq 为止都落库了」，
 * 不携带任何事件内容：读端按自己的水位从会话日志补齐，因此丢一条通知只会让流晚一拍，不会损坏数据。
 */
export const EVENT_NOTIFY_CHANNEL = 'dsh_session_events'

/**
 * 把事件作为多行 INSERT 追加，按 {@link EVENT_ROWS_PER_STATEMENT} 行切语句。
 * @param tx - 这次 flush 的事务执行器。
 * @param schema - 租户分区 schema。
 * @param id - 每一行都以它为键的会话 id。
 * @param user - 每一行都以它为键的所属用户 id。
 * @param events - 要追加的事件，按 seq 顺序。
 */
export async function insertEvents(
  tx: SqlExecutor,
  schema: string,
  id: SessionId,
  user: UserId,
  events: readonly SessionEvent[],
): Promise<void> {
  for (let start = 0; start < events.length; start += EVENT_ROWS_PER_STATEMENT) {
    const values: unknown[] = []
    const rows = events.slice(start, start + EVENT_ROWS_PER_STATEMENT).map((event, index) => {
      const base = index * 4
      values.push(id, user, event.seq, encodeJson(event))
      return `($${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)}, $${String(base + 4)}::jsonb)`
    })
    await tx.query(
      `INSERT INTO ${schema}.session_event (id, user_id, seq, event) VALUES ${rows.join(', ')}`,
      values,
    )
  }
  // 与插入同一个事务：能读到这些事件的副本，也就一定能收到这条通知。
  const last = events[events.length - 1]
  if (last !== undefined) {
    await tx.query('SELECT pg_notify($1, $2)', [EVENT_NOTIFY_CHANNEL, `${schema}:${id}:${String(last.seq)}`])
  }
}

/**
 * 在调用方的事务上写一个会话的索引事实，让索引行与产生它的事件一起提交。
 *
 * `started` 只会变成 true、提问时间只会往前走，所以重放或乱序的一批不会把一行往回推。
 * @param tx - 这次 flush 的事务执行器。
 * @param tenant - 所属租户。
 * @param user - 所属主体。
 * @param meta - 该行以它为键的会话头。
 * @param advance - 这批推进的事实。
 */
export async function upsertIndex(
  tx: SqlExecutor,
  tenant: TenantId,
  user: UserId,
  meta: SessionHeader,
  advance: { started: boolean; lastPromptAt: number | null },
): Promise<void> {
  await tx.query(
    `INSERT INTO ${INDEX_TABLE} (tenant_id, user_id, session_id, created_at, started, last_prompt_at, parent_session, origin, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tenant_id, user_id, session_id) DO UPDATE SET
       started = ${INDEX_TABLE}.started OR EXCLUDED.started,
       last_prompt_at = GREATEST(${INDEX_TABLE}.last_prompt_at, EXCLUDED.last_prompt_at),
       updated_at = EXCLUDED.updated_at`,
    [
      tenant,
      user,
      meta.id,
      meta.createdAt,
      advance.started,
      advance.lastPromptAt,
      meta.parentSession ?? null,
      meta.origin ?? null,
      Date.now(),
    ],
  )
}
