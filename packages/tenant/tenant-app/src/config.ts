/**
 * 租户服务配置的加载入口与它的公开类型。
 *
 * 实现按层分在 config/ 下：
 * eader 是读取原语，env 是环境变量覆盖，sections 是各小节的校验，
 * load 把四步串起来。本文件只保留对外的三个名字。
 * @module @deepseek-ai/dsh-tenant-app/config
 */

export { CONFIG_PATH_ENV } from './config/env.ts'
export { loadTenantAppConfig } from './config/load.ts'
export { TenantAppConfigError } from './config/reader.ts'
