/**
 * 由一条入站凭据进入租户：业务面与文件面共用的那段授权前置。
 *
 * 两个 HTTP 载体各自认证、各自解析成员身份、各自把身份记到链路 trace 上——同一段流程写两遍，就会有
 * 一边在某次改动后少记或放宽。这里只写一处。
 *
 * 认证函数由调用方交进来，因此本模块不依赖认证接缝（`tenant-auth` 反过来依赖本包，直接 import 会
 * 成环）；平台凭据的拒绝也留给调用方，因为每个面的措辞与错误类型都归它自己。
 *
 * @module @deepseek-ai/dsh-tenant/request-auth
 */

import type { TenantId, UserId } from './ids.ts'
import { UserId as brandUserId } from './ids.ts'
import type { RequestTrace } from './request-trace.ts'
import type { Tenant } from './types.ts'

/** 一次认证结论中本模块关心的两项。 */
export interface AuthenticatedCaller {
  /** 凭据证明的租户；平台凭据不给。 */
  readonly tenantId?: TenantId | undefined
  /** 凭据证明的主体。 */
  readonly subject: string
  /** 令牌携带的 OIDC 作用域；凭据未声明时缺省。 */
  readonly scopes?: readonly string[] | undefined
}

/** 进入租户后的调用方身份：解析出的租户、主体与令牌作用域。 */
export interface EnteredCaller {
  /** 解析出的租户记录。 */
  readonly tenant: Tenant
  /** 凭据证明的主体。 */
  readonly subject: UserId
  /** 令牌携带的 OIDC 作用域。 */
  readonly scopes: readonly string[] | undefined
}

/** 调用方交进来的两件事：怎么认证、去哪解析成员身份。 */
export interface CallerEntryDeps {
  /**
   * 认证 `authorization` 头的取值。抛错原样透出，由调用方映射成自己的失败应答。
   */
  readonly authenticate: (authorization: string) => Promise<AuthenticatedCaller>
  /**
   * 租户解析：成员不符时由它抛出 `NOT_A_MEMBER`。
   *
   * 允许返回 Promise：跨副本部署下解析要回源读库（见 `TENANT_RECORD_LOOKUP`），
   * 单进程实现可以同步返回。
   */
  readonly tenants: {
    resolveMember(id: TenantId, subject: UserId): Tenant | Promise<Tenant>
  }
}

/**
 * 认证一次入站请求并进入它所属的租户，把身份记到这次请求的 trace 上。
 *
 * `undefined` 表示凭据没证明任何租户（平台凭据）：需要租户的面必须据此拒绝，因为一个挂在该租户记录
 * 上的资源，平台凭据寻址不到——它证明的是作用域，不是某个租户里的某个主体。
 * @param deps - 调用方的认证函数与租户注册表。
 * @param request - 入站请求；其 `authorization` 头携带 bearer 令牌。
 * @param trace - 这次请求的链路身份，成功后写入 `tenant` 与 `user`。
 * @returns 解析出的租户、主体与作用域；凭据没证明任何租户时为 `undefined`。
 * @throws 认证函数自己的错误；成员不符时为 `TenantError` 的 `NOT_A_MEMBER`。
 */
export async function enterTenantCaller(
  deps: CallerEntryDeps,
  request: Pick<Request, 'headers'>,
  trace: RequestTrace,
): Promise<EnteredCaller | undefined> {
  const principal = await deps.authenticate(request.headers.get('authorization') ?? '')
  const tenantId = principal.tenantId
  if (tenantId === undefined) return undefined
  const subject = brandUserId(principal.subject)
  const tenant = await deps.tenants.resolveMember(tenantId, subject)
  trace.tenant = String(tenant.id)
  trace.user = subject
  return { tenant, subject, scopes: principal.scopes }
}
