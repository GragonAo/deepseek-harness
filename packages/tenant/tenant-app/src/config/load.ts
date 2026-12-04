/**
 * 配置的加载入口：读文件、解析、套用环境变量覆盖、逐字段校验。
 * @module @deepseek-ai/dsh-tenant-app/config/load
 */

import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import type { TenantAppConfig } from '../types.ts'
import { applyEnvOverrides } from './env.ts'
import { Reader, TenantAppConfigError } from './reader.ts'
import {
  readAuth,
  readFiles,
  readHttp,
  readLog,
  readMcp,
  readMcpMeta,
  readMcpServers,
  readModel,
  readPermissions,
  readPlugins,
  readSandbox,
  readSurfaces,
  readTelemetry,
  readTenants,
  readTools,
  readWeb,
} from './sections.ts'
/**
 * 读取并校验租户服务配置。
 * @param configPath - YAML 或 JSON 配置文件路径。
 * @param env - 覆盖配置的环境变量来源，默认 `process.env`。
 * @returns 校验通过的配置。
 * @throws `TenantAppConfigError` 文件读不到、解析失败或任一字段非法。
 */
export function loadTenantAppConfig(configPath: string, env: NodeJS.ProcessEnv = process.env): TenantAppConfig {
  const raw = parseConfig(configPath, readConfigFile(configPath))
  return validate(applyEnvOverrides(raw, env))
}

/**
 *
 * 读取配置文件；读不到就说清是哪个路径。
 * @param configPath - 配置文件路径。
 * @returns 文件文本。
 */
export function readConfigFile(configPath: string): string {
  try {
    return readFileSync(configPath, 'utf8')
  } catch (error) {
    throw new TenantAppConfigError(`读不到配置文件 ${configPath}：${(error as Error).message}`)
  }
}

/**
 *
 * 解析 YAML/JSON：YAML 是 JSON 的超集，一个解析器够用。
 * @param configPath - 配置文件路径（只用于诊断）。
 * @param text - 文件文本。
 * @returns 解析出的原始对象。
 */
export function parseConfig(configPath: string, text: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = yaml.load(text)
  } catch (error) {
    throw new TenantAppConfigError(`配置文件 ${configPath} 解析失败：${(error as Error).message}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TenantAppConfigError(`配置文件 ${configPath} 的顶层必须是对象`)
  }
  return parsed as Record<string, unknown>
}

/**
 *
 * 逐字段校验：这一层是配置边界，每个值都要真检查，并给出中文诊断。
 * @param config - 已套用覆盖的原始对象。
 * @returns 已校验的配置。
 */
export function validate(config: Record<string, unknown>): TenantAppConfig {
  const root = new Reader('配置', config)
  root.rejectUnknown([
    'http', 'database', 'redis', 'auth', 'admin', 'tenants', 'sandbox',
    'permissions', 'model', 'web', 'telemetry', 'surfaces', 'tools', 'files', 'plugins', 'mcpServers', 'mcpMeta', 'mcp',
    'log',
  ])

  const http = readHttp(root.child('http'))
  const database = { connectionString: root.child('database').string('connectionString') }
  const redisReader = root.optionalChild('redis')
  const redis = redisReader === undefined ? undefined : { url: redisReader.string('url') }
  const auth = readAuth(root.child('auth'))
  const admin = { scope: root.child('admin').string('scope') }
  const tenants = readTenants(root.child('tenants'))
  const sandbox = readSandbox(root.child('sandbox'))
  const permissions = readPermissions(root.optionalChild('permissions'))
  const model = readModel(root.optionalChild('model'))
  const web = readWeb(root.optionalChild('web'))
  const telemetry = readTelemetry(root.optionalChild('telemetry'))
  const log = readLog(root.optionalChild('log'))
  const surfaces = readSurfaces(root.optionalChild('surfaces'))
  const tools = readTools(root.optionalChild('tools'))
  const files = readFiles(root.optionalChild('files'))
  const plugins = readPlugins(root.optionalChild('plugins'))
  const mcpServers = readMcpServers(root)
  const mcpMeta = readMcpMeta(root)
  const mcp = readMcp(root.optionalChild('mcp'))

  return {
    http,
    database,
    ...(redis !== undefined ? { redis } : {}),
    auth,
    admin,
    tenants,
    sandbox,
    ...(permissions !== undefined ? { permissions } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(web !== undefined ? { web } : {}),
    ...(telemetry !== undefined ? { telemetry } : {}),
    ...(log !== undefined ? { log } : {}),
    ...(surfaces !== undefined ? { surfaces } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(plugins !== undefined ? { plugins } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(mcpMeta !== undefined ? { mcpMeta } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
  }
}
