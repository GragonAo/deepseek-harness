/**
 * 环境请求分区：把上面的权威暴露成 harness 的分区中立消费者读取的 `ctx.partitionScope`。
 * @module @deepseek-ai/dsh-tenant/partition
 */

import type { PartitionScope, RequestPartition } from '@deepseek-ai/dsh-partition-scope'
import { currentTenant, currentUser } from './authority.ts'
import { tenantPartitionName, userPartitionName } from './ids.ts'

/**
 * 环境请求分区，由 {@link TenantRegistry} 挂成 `ctx.partitionScope`。
 *
 * 无状态：每次调用都窥视权威，所以一次切换租户或用户的执行树立刻看到切换，provider 状态也无法在请求
 * 之间泄漏。分区名的推导留在本包，消费者读到安全标识符形态而不必自持规则。
 */
export class TenantPartitionScope implements PartitionScope {
  /**
   * 环境请求所充当的分区。
   * @returns 作用域内的租户与主体；不在任何租户 run 里时为 `undefined`。
   */
  current(): RequestPartition | undefined {
    const tenant = currentTenant()
    if (tenant === undefined) return undefined
    const user = currentUser()
    return {
      tenant: tenant.id,
      tenantName: tenantPartitionName(tenant.id),
      dataRoot: tenant.dataRoot,
      ...(user === undefined ? {} : { user, userName: userPartitionName(user) }),
    }
  }
}
