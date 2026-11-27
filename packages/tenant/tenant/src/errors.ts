/**
 * 租户解析与作用域失败的统一错误类型。
 * @module @deepseek-ai/dsh-tenant/errors
 */

import type { TenantErrorCode } from './types.ts'

/** 租户解析与作用域失败的结构化错误；HTTP 载体按 {@link code} 决定应答。 */
export class TenantError extends Error {
  /** 机器可读的失败码。 */
  readonly code: TenantErrorCode

  /**
   * @param code - 机器可读的失败码。
   * @param message - 面向人的说明。
   */
  constructor(code: TenantErrorCode, message: string) {
    super(message)
    this.name = 'TenantError'
    this.code = code
  }
}
