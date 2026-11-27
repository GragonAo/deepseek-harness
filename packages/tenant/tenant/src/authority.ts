/**
 * 请求作用域权威：租户、主体、令牌作用域与入站请求头。
 *
 * 每一项都是一个模块级 `AsyncLocalStorage`，因此每个租户或用户感知的 provider 读的是同一份存储。
 * `require*` 在作用域外失败关闭，`current*` 窥视。
 * @module @deepseek-ai/dsh-tenant/authority
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { TenantError } from './errors.ts'
import type { UserId } from './ids.ts'
import type { Tenant } from './types.ts'

/**
 * 默认准入租户管理面的 OIDC 作用域。
 *
 * 载体与 `tenantAdmin` 服务共用这个默认值，所以不覆盖它的部署得到一致的行政边界；覆盖它的部署
 * 必须在两处写成同一个值。
 */
export const DEFAULT_TENANT_ADMIN_SCOPE = 'dsh:tenant-admin'

/** 承载环境租户的权威存储。 */
const tenantStorage = new AsyncLocalStorage<Tenant>()

/**
 * 为一次同步或异步执行树进入一个租户。嵌套运行遮蔽外层租户，退出时恢复。
 * @param tenant - 要充当的已解析租户。
 * @param fn - 其同步与异步子节点都读这个租户的工作。
 * @returns `fn` 的结果（可能是一个 promise）。
 */
export function runWithTenant<T>(tenant: Tenant, fn: () => T): T {
  return tenantStorage.run(tenant, fn)
}

/**
 * 环境租户，在已认证请求之外为 `undefined`。
 * @returns 当前租户。
 */
export function currentTenant(): Tenant | undefined {
  return tenantStorage.getStore()
}

/**
 * 环境租户，在没有请求作用域租户时失败关闭。
 * @returns 当前租户。
 * @throws `TenantError` code `NO_TENANT_IN_SCOPE`（在任何 run 之外）。
 */
export function requireTenant(): Tenant {
  const tenant = tenantStorage.getStore()
  if (tenant === undefined) {
    throw new TenantError(
      'NO_TENANT_IN_SCOPE',
      'no tenant is in scope for this operation; it must run inside an authenticated request',
    )
  }
  return tenant
}

/** 承载认证主体的权威存储，由载体嵌在 `runWithTenant` 之内。 */
const userStorage = new AsyncLocalStorage<UserId>()

/**
 * 为一次同步或异步执行树进入一个主体。嵌套运行遮蔽外层主体，退出时恢复。
 * @param user - 要充当的已认证主体。
 * @param fn - 其同步与异步子节点都读这个主体的工作。
 * @returns `fn` 的结果（可能是一个 promise）。
 */
export function runWithUser<T>(user: UserId, fn: () => T): T {
  return userStorage.run(user, fn)
}

/**
 * 环境主体，在已认证请求之外为 `undefined`。
 * @returns 当前主体。
 */
export function currentUser(): UserId | undefined {
  return userStorage.getStore()
}

/**
 * 环境主体，在没有请求作用域主体时失败关闭。
 * @returns 当前主体。
 * @throws `TenantError` code `NO_USER_IN_SCOPE`（在任何 run 之外）。
 */
export function requireUser(): UserId {
  const user = userStorage.getStore()
  if (user === undefined) {
    throw new TenantError(
      'NO_USER_IN_SCOPE',
      'no user is in scope for this operation; it must run inside an authenticated request',
    )
  }
  return user
}

/** 承载令牌 OIDC 作用域的权威存储，由载体嵌在租户与主体之间。 */
const scopesStorage = new AsyncLocalStorage<readonly string[] | undefined>()

/**
 * 为一次执行树进入令牌的 OIDC 作用域。嵌套运行遮蔽外层作用域，退出时恢复。
 * @param scopes - 令牌作用域；凭据未携带时为 `undefined`。
 * @param fn - 其同步与异步子节点都读这些作用域的工作。
 * @returns `fn` 的结果（可能是一个 promise）。
 */
export function runWithScopes<T>(scopes: readonly string[] | undefined, fn: () => T): T {
  return scopesStorage.run(scopes, fn)
}

/**
 * 环境令牌作用域，没有时为 `undefined`。
 * @returns 当前作用域。
 */
export function currentScopes(): readonly string[] | undefined {
  return scopesStorage.getStore()
}

/**
 * 环境令牌缺少所需作用域时失败关闭。管理面在任何跨租户操作之前调用它。
 * @param scope - 环境令牌必须具备的作用域。
 * @returns 作用域具备时的环境作用域。
 * @throws `TenantError` code `MISSING_SCOPE`（缺失时）。
 */
export function requireScope(scope: string): readonly string[] {
  const scopes = scopesStorage.getStore()
  if (!scopes?.includes(scope)) {
    throw new TenantError('MISSING_SCOPE', `this operation requires scope '${scope}'`)
  }
  return scopes
}

/**
 * 承载入站请求头的权威存储。
 *
 * 载体为一次请求的执行树进入它，于是在那棵树里稍后行动（含智能体循环里的工具调用）的 provider
 * 转交的是调用方送来的头，而不是一份快照。
 */
const requestHeadersStorage = new AsyncLocalStorage<Readonly<Record<string, string>>>()

/**
 * 为一次执行树进入一条入站请求的请求头。嵌套运行遮蔽外层请求头，退出时恢复。
 * @param headers - 按小写名索引的请求头值。
 * @param fn - 其同步与异步子节点都读这些请求头的工作。
 * @returns `fn` 的结果（可能是一个 promise）。
 */
export function runWithRequestHeaders<T>(headers: Readonly<Record<string, string>>, fn: () => T): T {
  return requestHeadersStorage.run(headers, fn)
}

/**
 * 环境入站请求头，在已认证请求之外为 `undefined`。
 * @returns 按小写名索引的请求头。
 */
export function currentRequestHeaders(): Readonly<Record<string, string>> | undefined {
  return requestHeadersStorage.getStore()
}

/**
 * 主体能否在这个租户里行动。
 * @param tenant - 已解析的租户。
 * @param subject - 已认证主体。
 * @returns `members` 缺省或为空时恒为 true，否则要求主体在列表中。
 */
export function isTenantMember(tenant: Tenant, subject: UserId): boolean {
  const members = tenant.members
  return members === undefined || members.length === 0 || members.includes(subject)
}
