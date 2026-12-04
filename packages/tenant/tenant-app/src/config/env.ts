/**
 * 环境变量对配置的覆盖。
 *
 * 覆盖表是固定的（哪些键可以被环境变量改写由这里说了算），因此 mcpServers 这类清单只能写在配置文件里。
 * @module @deepseek-ai/dsh-tenant-app/config/env
 */
/** 配置文件路径的环境变量名；命令行 `--config` 优先于它。 */
export const CONFIG_PATH_ENV = 'DSH_TENANT_CONFIG'

/**
 * 环境变量覆盖：只覆盖部署会变的那几个值，其余仍从文件读。
 *
 * 环境变量的优先级高于文件，因为容器化部署里同一份配置要跑多个环境；数字字段按
 * 原有类型转换，避免出现字符串端口。
 * @param config - 配置文件解析出的原始对象。
 * @param env - 环境变量。
 * @returns 套用覆盖后的新对象。
 */
export function applyEnvOverrides(config: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const merged = structuredClone(config)
  const set = (path: readonly string[], value: string | undefined): void => {
    if (value === undefined || value.length === 0) return
    let cursor = merged
    for (const key of path.slice(0, -1)) {
      const next = cursor[key]
      if (typeof next !== 'object' || next === null || Array.isArray(next)) cursor[key] = {}
      cursor = cursor[key] as Record<string, unknown>
    }
    const last = path.at(-1) as string
    cursor[last] = typeof cursor[last] === 'number' ? Number(value) : value
  }
  set(['http', 'host'], env.DSH_TENANT_HTTP_HOST)
  set(['http', 'port'], env.DSH_TENANT_HTTP_PORT)
  set(['database', 'connectionString'], env.DSH_TENANT_POSTGRES_URL)
  set(['redis', 'url'], env.DSH_TENANT_REDIS_URL)
  set(['auth', 'issuer'], env.DSH_TENANT_OIDC_ISSUER)
  set(['auth', 'audience'], env.DSH_TENANT_OIDC_AUDIENCE)
  set(['auth', 'verify', 'jwksUri'], env.DSH_TENANT_OIDC_JWKS_URI)
  set(['auth', 'verify', 'secret'], env.DSH_TENANT_OIDC_SECRET)
  set(['admin', 'scope'], env.DSH_TENANT_ADMIN_SCOPE)
  set(['tenants', 'usersRoot'], env.DSH_TENANT_USERS_ROOT)
  set(['tenants', 'archiveRoot'], env.DSH_TENANT_ARCHIVE_ROOT)
  set(['tenants', 'defaults', 'dataRoot'], env.DSH_TENANT_DATA_ROOT)
  set(['tenants', 'defaults', 'workspaceRoot'], env.DSH_TENANT_WORKSPACE_ROOT)
  set(['tenants', 'defaults', 'toolsRoot'], env.DSH_TENANT_TOOLS_ROOT)
  set(['sandbox', 'backend'], env.DSH_TENANT_SANDBOX_BACKEND)
  set(['sandbox', 'namespace'], env.DSH_TENANT_K8S_NAMESPACE)
  set(['sandbox', 'image'], env.DSH_TENANT_SANDBOX_IMAGE)
  set(['sandbox', 'runtime'], env.DSH_TENANT_DOCKER_RUNTIME)
  set(['sandbox', 'network'], env.DSH_TENANT_DOCKER_NETWORK)
  set(['sandbox', 'systemRoot'], env.DSH_TENANT_SYSTEM_ROOT)
  set(['sandbox', 'pythonRoot'], env.DSH_TENANT_PYTHON_ROOT)
  set(['sandbox', 'toolsRoot'], env.DSH_TENANT_TOOLS_ROOT)
  set(['sandbox', 'workspaceClaim'], env.DSH_TENANT_WORKSPACE_CLAIM)
  set(['sandbox', 'claimRoot'], env.DSH_TENANT_CLAIM_ROOT)
  return merged
}
