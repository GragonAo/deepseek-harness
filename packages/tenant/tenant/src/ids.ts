/**
 * 租户与用户的不透明 id，以及它们确定性的存储分区名。
 * @module @deepseek-ai/dsh-tenant/ids
 */

import { createHash } from 'node:crypto'
import type { Branded } from '@deepseek-ai/dsh-brand'

/** 跨边界的不透明租户 id。 */
export type TenantId = Branded<'TenantId'>

/**
 * 把已校验的租户 id 字符串铸成 {@link TenantId}（纯类型断言，零运行时成本）。
 * @param id - 已校验的租户 id 字符串。
 * @returns 品牌化后的租户 id。
 */
export function TenantId(id: string): TenantId {
  return id as TenantId
}

/** 跨边界的不透明用户 id（已认证主体，例如 OIDC 的 `sub`）。 */
export type UserId = Branded<'UserId'>

/**
 * 把已校验的主体字符串铸成 {@link UserId}（纯类型断言，零运行时成本）。
 * @param id - 已校验的主体字符串。
 * @returns 品牌化后的用户 id。
 */
export function UserId(id: string): UserId {
  return id as UserId
}

/** 分区名要留在这个长度的 PostgreSQL 标识符以内。 */
const MAX_PARTITION_LENGTH = 63

/**
 * 由租户 id 推出确定性的存储分区名。
 *
 * 多租户 Postgres 后端用它当每租户的 schema 名，所以即使某个 `tenant_id` 谓词被漏掉，也寻址不到
 * 另一个租户的元组。名字是 id 的纯函数：消毒后的前缀加抗碰撞的哈希后缀，始终是安全的标识符。
 * @param tenantId - 租户 id。
 * @returns 该租户的存储分区（schema）名。
 */
export function tenantPartitionName(tenantId: TenantId): string {
  const sanitized = tenantId.toLowerCase().replace(/[^a-z0-9_]/gu, '_')
  const prefix = sanitized.slice(0, 40) || 'x'
  const suffix = createHash('sha256').update(tenantId).digest('hex').slice(0, 12)
  const name = `tenant_${prefix}_${suffix}`
  return name.length <= MAX_PARTITION_LENGTH ? name : name.slice(0, MAX_PARTITION_LENGTH)
}

/**
 * 由主体推出确定性的存储分区名。
 *
 * 裸 {@link UserId} 是持久 `user_id` 列的值；这个名字是它的安全标识符形态，供内存守卫键与容器名
 * 使用。规则与 {@link tenantPartitionName} 一致，前缀换成 `user_`。
 * @param user - 已认证主体。
 * @returns 该用户的分区名。
 */
export function userPartitionName(user: UserId): string {
  const sanitized = user.toLowerCase().replace(/[^a-z0-9_]/gu, '_')
  const prefix = sanitized.slice(0, 40) || 'x'
  const suffix = createHash('sha256').update(user).digest('hex').slice(0, 12)
  const name = `user_${prefix}_${suffix}`
  return name.length <= MAX_PARTITION_LENGTH ? name : name.slice(0, MAX_PARTITION_LENGTH)
}
