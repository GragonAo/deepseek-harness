/**
 * 行与领域对象之间的映射：把一个 `session_meta` 行还原成 header、编码事件、重建版本令牌，
 * 以及一次追加批次推进了哪些索引事实。
 *
 * 这里只有纯函数：不碰执行器、不碰事务、不碰任何存储状态。
 * @module @deepseek-ai/dsh-session-persistence-postgres/rows
 */

import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'

/** `session_meta` 的列清单；查询与插入都认这一份，两边各写一次就会有一边漏列。 */
export const META_COLUMNS = 'id, user_id, tenant_id, version, created_at, cwd, parent_session, seed_length, origin, delegation_depth, agent_preset'

/**
 * 把一个不透明值编码成 `jsonb` 列能吃的 JSON 文本。
 * @param value - 要编码的值。
 * @returns JSON 文本。
 */
export function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value) as string | undefined
  if (encoded === undefined) {
    throw new Error('session-persistence-postgres: value is not JSON-serializable')
  }
  return encoded
}

/**
 * 由持久化的几部分重建版本令牌。
 * @param schema - 租户分区 schema。
 * @param id - 会话 id。
 * @param revision - 行里的 revision 列。
 * @returns 版本令牌。
 */
export function revisionOf(schema: string, id: SessionId, revision: unknown): SessionPersistenceRevision {
  return SessionPersistenceRevision(`${schema}:${id}:${String(revision)}`)
}

/**
 * 由一个 `session_meta` 行重建 {@link SessionHeader}。
 * @param row - 该行。
 * @returns 会话头。
 */
export function headerFromRow(row: Record<string, unknown>): SessionHeader {
  const base = {
    version: row.version as number,
    id: row.id as SessionId,
    createdAt: Number(row.created_at),
  }
  return {
    ...base,
    ...(typeof row.cwd === 'string' ? { cwd: row.cwd } : {}),
    ...(typeof row.parent_session === 'string' ? { parentSession: row.parent_session as SessionId } : {}),
    ...(typeof row.seed_length === 'number' ? { seedLength: row.seed_length } : {}),
    ...(row.origin === 'subagent' ? { origin: 'subagent' as const } : {}),
    ...(typeof row.delegation_depth === 'number' ? { delegationDepth: row.delegation_depth } : {}),
    ...(typeof row.agent_preset === 'string' ? { agentPreset: row.agent_preset } : {}),
  }
}

/**
 * 一次追加批次推进的索引事实：`turn/start` 让会话成为一次对话，来源是人的 `user/message` 定下
 * 最后一次提问的时间。
 *
 * 两条规则都是会话列表那次折叠的规则，所以索引与列表不会对「什么算数」有不同意见。
 * @param events - 这批事件，按 seq 顺序。
 * @returns 推进后的事实；这批一件都没推进时为 `undefined`。
 */
export function indexAdvance(events: readonly SessionEvent[]): { started: boolean; lastPromptAt: number | null } | undefined {
  let started = false
  let lastPromptAt: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') started = true
    else if (event.type === 'user/message' && event.data.source.kind === 'user') lastPromptAt = event.time
  }
  return started || lastPromptAt !== null ? { started, lastPromptAt } : undefined
}

/**
 * 确认一行记录的租户与环境租户一致。
 *
 * 不一致说明查询落到了别的分区上，这时继续读就是把别的租户的数据交出去，所以直接拒绝。
 * @param row - 读到的行。
 * @param tenantId - 环境租户。
 */
export function assertTenantAgreement(row: Record<string, unknown>, tenantId: string): void {
  if (row.tenant_id !== tenantId) {
    throw new Error(`session tenant_id '${String(row.tenant_id)}' disagrees with the ambient tenant '${tenantId}'; refuse to load`)
  }
}
