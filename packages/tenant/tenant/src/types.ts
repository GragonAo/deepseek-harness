/**
 * 租户面的公开类型：租户记录、目录布局输入、插件配置与失败码。
 *
 * 本模块只有类型，没有运行时代码。
 * @module @deepseek-ai/dsh-tenant/types
 */

import type { TenantId } from './ids.ts'

/**
 * 一次认证请求所充当的已解析租户记录。
 *
 * `workspaceRoot` 是绑进租户容器 `/workspace` 的宿主目录，`toolsRoot` 可选、只读绑到 `/tools`。
 */
export interface Tenant {
  readonly id: TenantId
  readonly name: string
  /** 租户私有根：设置、凭据与技能都在这下面。 */
  readonly dataRoot: string
  /** 绑定到容器 `/workspace` 的宿主目录。 */
  readonly workspaceRoot: string
  /** 可选：租户自己的工具目录，只读绑到 `/tools`。 */
  readonly toolsRoot?: string
  /** 停用的租户不得服务任何请求。 */
  readonly enabled?: boolean
  /** 租户容器的出网策略。 */
  readonly network?: 'none' | 'internal'
  /** 被接纳的主体；缺省或为空表示对任意已认证主体开放。 */
  readonly members?: readonly string[]
}

/**
 * cordis.yml 里的一条租户记录：{@link Tenant} 的线上形态。
 *
 * 差别只有 `id` 是裸字符串——注册时品牌铸造为 {@link TenantId}。
 */
export interface TenantInput {
  /** 租户 id，注册时铸造为 {@link TenantId}。 */
  id: string
  /** 展示名。 */
  name: string
  /** 租户私有根：设置、凭据与技能都在这下面。 */
  dataRoot: string
  /** 绑定到容器 `/workspace` 的宿主目录。 */
  workspaceRoot: string
  /** 可选：租户自己的工具目录，只读绑到 `/tools`。 */
  toolsRoot?: string
  /** 停用的租户不得服务任何请求。 */
  enabled?: boolean
  /** 租户容器的出网策略。 */
  network?: 'none' | 'internal'
  /** 被接纳的主体；缺省或为空表示对任意已认证主体开放。 */
  members?: string[]
}

/**
 * 一个租户及其成员在宿主磁盘上会占用到的各个根。
 *
 * 每一项都对应执行层的一个挂载源。字段接受显式的 `undefined`：调用方手里的正是可能缺席的配置值，
 * 直接传进来比在调用点写条件展开更难漏。
 */
export interface TenantLayoutInput {
  /** 租户私有根：设置、凭据与技能。 */
  readonly dataRoot?: string | undefined
  /** 成员工作区的上级：租户共享区与成员工作区都在它下面。 */
  readonly workspaceRoot?: string | undefined
  /** 可选：租户自己的工具根。 */
  readonly toolsRoot?: string | undefined
  /** 跨租户用户根：每个成员在它下面各有一份三层目录。 */
  readonly usersRoot?: string | undefined
  /** 可选：租户被移除时目录搬进去的归档根。 */
  readonly archiveRoot?: string | undefined
  /** 可选：部署共享的 system 技能层根。 */
  readonly systemRoot?: string | undefined
  /** 可选：部署的 Python 环境根。 */
  readonly pythonRoot?: string | undefined
  /** 要在 `workspaceRoot` 与 `usersRoot` 下各备一份目录的成员。 */
  readonly members?: readonly string[] | undefined
}

/**
 * 租户解析与作用域失败码。
 *
 * `NO_TENANT_IN_SCOPE` / `NO_USER_IN_SCOPE` / `MISSING_SCOPE` 来自作用域校验，
 * 其余来自注册表。
 */
export type TenantErrorCode =
  | 'NO_TENANT_IN_SCOPE'
  | 'NO_USER_IN_SCOPE'
  | 'DUPLICATE_TENANT'
  | 'TENANT_UNKNOWN'
  | 'TENANT_DISABLED'
  | 'NOT_A_MEMBER'
  /** 持久层读不出来（库不可达/超时）：这是可用性问题，不是身份问题。 */
  | 'TENANT_UNAVAILABLE'
  | 'MISSING_SCOPE'
