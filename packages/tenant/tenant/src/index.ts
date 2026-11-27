/**
 * 多租户 DeepSeek Harness 部署的租户身份、请求作用域权威与注册表。
 *
 * 本包是各多租户 provider 读取的边界，自身不拥有持久状态、不注册工具。按职责分成几个模块：
 *
 * - `ids` —— 不透明 id 与确定性的存储分区名。
 * - `layout` —— 宿主目录约定、沙箱挂载点与会话工作目录。
 * - `authority` —— 租户、主体、令牌作用域、入站请求头四项请求作用域权威。
 * - `partition` —— 把权威暴露成 `ctx.partitionScope`。
 * - `request-trace` —— 请求链路的相关性 id 与入口观察器。
 * - `types` / `errors` —— 公开类型与失败错误。
 *
 * 插件类 `TenantRegistry` 声明在本文件：仓库的配置目录生成器只从包的入口文件里认插件类与它的
 * `static Config`，把它挪出去会让本包的配置从 `docs/config-catalog.md` 里消失。
 *
 * 隔离叠在此处而非 core：多租户 provider 对每个打开类操作调用 `requireTenant()`，并强制执行它们
 * 自持的持久 `tenant_id`/schema 绑定，因此一个请求只能寻址其认证所铸出的那个租户。
 *
 * @module @deepseek-ai/dsh-tenant
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isTenantMember } from './authority.ts'
import { TenantError } from './errors.ts'
import { TenantId } from './ids.ts'
import type { UserId } from './ids.ts'
import { TenantPartitionScope } from './partition.ts'
import type { Tenant, TenantInput } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tenants: TenantRegistry
  }
}

/** 插件配置。 */
export interface Config {
  /** 启动时注册的租户记录；`register` 会铸造每个 id。 */
  tenants?: TenantInput[]
}

/**
 * 租户记录注册表（`ctx.tenants`）。
 *
 * 记录由部署装配登记——cordis.yml 的 {@link Config.tenants}，或直接调用 {@link register}——
 * 认证随后经 {@link resolve} 解析已认证 id，未登记与已停用的租户都失败关闭。
 */
export class TenantRegistry extends Service {
  static Config: z<Config> = z.object({
    tenants: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      dataRoot: z.string().min(1),
      workspaceRoot: z.string().min(1),
      toolsRoot: z.string(),
      enabled: z.boolean(),
      network: z.union(['none', 'internal'] as const),
      members: z.array(z.string()),
    })).default([]),
  })

  private readonly records = new Map<TenantId, Tenant>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'tenants')
    // 一个插件同时携带身份注册表与它的消费者读取的环境分区，所以挂上租户就不可能漏掉分区。
    ctx.provide('partitionScope', new TenantPartitionScope())
    for (const input of config.tenants ?? []) {
      const record: Tenant = {
        id: TenantId(input.id),
        name: input.name,
        dataRoot: input.dataRoot,
        workspaceRoot: input.workspaceRoot,
        ...(input.toolsRoot !== undefined ? { toolsRoot: input.toolsRoot } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.network !== undefined ? { network: input.network } : {}),
        ...(input.members !== undefined ? { members: input.members } : {}),
      }
      ctx.effect(() => this.register(record), `tenants: register ${String(record.id)}`)
    }
  }

  /**
   * 登记一条租户记录，返回精确移除它的 disposer。
   * @param tenant - 租户记录。
   * @returns 移除这条记录的 disposer。
   * @throws `TenantError` code `DUPLICATE_TENANT`（id 已存在时）。
   */
  register(tenant: Tenant): () => void {
    if (this.records.has(tenant.id)) {
      throw new TenantError('DUPLICATE_TENANT', `tenant '${tenant.id}' is already registered`)
    }
    this.records.set(tenant.id, tenant)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.records.delete(tenant.id)
    }
  }

  /**
   * 就地替换一条已登记记录的元数据。id 不可变：补丁指明它更新哪条记录，但改不了它的品牌。
   * @param tenant - 替换后的记录，id 与当前那条相同。
   * @returns 恢复原记录的 disposer。
   * @throws `TenantError` code `TENANT_UNKNOWN`（id 未登记时）。
   */
  update(tenant: Tenant): () => void {
    const previous = this.records.get(tenant.id)
    if (previous === undefined) {
      throw new TenantError('TENANT_UNKNOWN', `tenant '${tenant.id}' is not registered`)
    }
    this.records.set(tenant.id, tenant)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.records.set(tenant.id, previous)
    }
  }

  /**
   * 移除一条已登记记录。
   * @param id - 要移除的租户 id。
   * @returns 重新登记该记录的 disposer。
   * @throws `TenantError` code `TENANT_UNKNOWN`（id 未登记时）。
   */
  remove(id: TenantId): () => void {
    const previous = this.records.get(id)
    if (previous === undefined) {
      throw new TenantError('TENANT_UNKNOWN', `tenant '${id}' is not registered`)
    }
    this.records.delete(id)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.records.set(id, previous)
    }
  }

  /**
   * 查一条记录，不存在时不失败。
   * @param id - 租户 id。
   * @returns 记录；未登记时为 `undefined`。
   */
  get(id: TenantId): Tenant | undefined {
    return this.records.get(id)
  }

  /**
   * 把已认证 id 解析成可用的租户，失败关闭。
   * @param id - 已认证的租户 id。
   * @returns 该租户记录。
   * @throws `TenantError` code `TENANT_UNKNOWN`（未登记）或 `TENANT_DISABLED`（已停用）。
   */
  resolve(id: TenantId): Tenant {
    const tenant = this.records.get(id)
    if (tenant === undefined) {
      throw new TenantError('TENANT_UNKNOWN', `tenant '${id}' is not registered`)
    }
    if (tenant.enabled === false) {
      throw new TenantError('TENANT_DISABLED', `tenant '${id}' is disabled`)
    }
    return tenant
  }

  /**
   * 解析已认证 id，再在主体不是成员时失败关闭。
   *
   * 成员校验叠在 {@link resolve} 之上，载体因此一次调用就完成认证与授权。
   * @param id - 已认证的租户 id。
   * @param subject - 已认证主体。
   * @returns 该租户记录。
   * @throws `TenantError` code `TENANT_UNKNOWN`/`TENANT_DISABLED`，或 `NOT_A_MEMBER`（租户列出的
   *   成员不含该主体时）。
   */
  resolveMember(id: TenantId, subject: UserId): Tenant {
    const tenant = this.resolve(id)
    if (!isTenantMember(tenant, subject)) {
      throw new TenantError('NOT_A_MEMBER', `subject '${subject}' is not a member of tenant '${id}'`)
    }
    return tenant
  }

  /**
   * 按登记顺序列出全部记录。
   * @returns 新数组。
   */
  list(): Tenant[] {
    return [...this.records.values()]
  }
}

export {
  currentRequestHeaders,
  currentScopes,
  currentTenant,
  currentUser,
  DEFAULT_TENANT_ADMIN_SCOPE,
  isTenantMember,
  requireScope,
  requireTenant,
  requireUser,
  runWithRequestHeaders,
  runWithScopes,
  runWithTenant,
  runWithUser,
} from './authority.ts'
export { TenantError } from './errors.ts'
export { tenantPartitionName, TenantId, UserId, userPartitionName } from './ids.ts'
export {
  SANDBOX_CASE_MOUNT,
  SANDBOX_SESSIONS_MOUNT,
  SANDBOX_WORKDIR_ENV,
  SANDBOX_WORKSPACE_MOUNT,
  sandboxSessionDir,
  sandboxSessionDirOf,
  TENANT_SESSIONS_DIR_NAME,
  TENANT_SKILL_DIR_NAME,
  TENANT_TIER_DIRS,
  TENANT_USERS_DIR_NAME,
  TENANT_WORK_DIR_NAME,
  tenantDirectories,
} from './layout.ts'
export { TenantPartitionScope } from './partition.ts'
export { enterTenantCaller } from './request-auth.ts'
export type { AuthenticatedCaller, CallerEntryDeps, EnteredCaller } from './request-auth.ts'
export {
  acceptRequestId,
  currentRequestId,
  observeFetchRequest,
  observeRequest,
  REQUEST_ID_HEADER,
  RequestId,
  runWithRequestId,
} from './request-trace.ts'
export type { RequestObservation, RequestSurface, RequestTrace } from './request-trace.ts'
export type { Tenant, TenantErrorCode, TenantInput, TenantLayoutInput } from './types.ts'

export default TenantRegistry
