/**
 * 文件面的配置默认值与可写作用域校验。配置形态本身在包入口（`Config`）。
 * @module @deepseek-ai/dsh-tenant-fs-http/config
 */

import { FILE_SCOPES } from './roots.ts'
import type { FileScope } from './roots.ts'

/** 默认应答前缀。 */
export const DEFAULT_PATH = '/files'

/** 单次 `PUT` 的默认上限：一份报告或文档，不是磁盘镜像。 */
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024

/**
 * 解析可写作用域配置，拒绝没有作用域认的域名。
 *
 * 拼错的作用域否则会读成「本部署把那个作用域保持只读」——一次写入被一个没人写过的理由悄悄拒绝。
 * @param configured - 部署配置里的作用域名。
 * @returns 作用域表可以直接问的集合。
 */
export function resolveWritableScopes(configured: readonly string[]): ReadonlySet<FileScope> {
  const unknown = configured.filter(name => !(FILE_SCOPES as readonly string[]).includes(name))
  if (unknown.length > 0) {
    throw new Error(`writableScopes 里有不认识的作用域：${unknown.join('、')}；可用的是 ${FILE_SCOPES.join('、')}`)
  }
  return new Set(configured as FileScope[])
}
