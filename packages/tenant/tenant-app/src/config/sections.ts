/**
 * 各小节自己的读取与校验：每个 `read<Section>` 只认它那一段的字段，写错一个键就在那一节点名。
 * @module @deepseek-ai/dsh-tenant-app/config/sections
 */

import type { TenantAppConfig } from '../types.ts'
import { Reader, TenantAppConfigError, present } from './reader.ts'

/**
 * 外部 MCP 服务的管理形态。
 *
 * 这一节决定 MCP 服务器「谁说了算」：关掉 `external`（默认）就还是配置文件说了算，与加这一节之前
 * 完全一致；打开之后注册表（数据库）说了算，`mcpServers` 只在第一次启动时当种子。
 *
 * 每个值都必须显式给出：这些是部署的判断（谁有权限配、允不允许打内网），没有一个能由代码替部署猜。
 * @param reader - `mcp` 小节；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readMcp(reader: Reader | undefined): TenantAppConfig['mcp'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['external'])
  const external = reader.optionalChild('external')
  if (external === undefined) return {}
  external.rejectUnknown([
    'enabled', 'seedFromConfig', 'systemMaxServers', 'userMaxServers',
    'allowPrivateHosts', 'toolCallTimeoutMs', 'maxServersPerAgent',
  ])
  return {
    external: {
      enabled: external.boolean('enabled'),
      seedFromConfig: external.optionalBoolean('seedFromConfig') ?? true,
      systemMaxServers: external.optionalPositiveInteger('systemMaxServers') ?? 32,
      userMaxServers: external.optionalPositiveInteger('userMaxServers') ?? 8,
      // 内网地址是配 MCP 的常态（警方内网的服务几乎都在内网），所以默认放行；两份清单和
      // "测试连接"用同一个值，不会出现"测通了却存不进去"。要只许公网的部署把它关掉。
      allowPrivateHosts: external.optionalBoolean('allowPrivateHosts') ?? true,
      // 外部服务器按"启动时连、写库时重连、连不上就跳过"处理，回合里不等任何一次连接，
      // 所以这里没有"第一步等多久"这种旋钮——等待本身就是要被去掉的东西。
      toolCallTimeoutMs: external.optionalPositiveInteger('toolCallTimeoutMs') ?? 60000,
      maxServersPerAgent: external.optionalPositiveInteger('maxServersPerAgent') ?? 16,
    },
  }
}

/**
 * 入站请求头到 MCP `_meta` 的映射。
 *
 * 没配 `mcpMeta` 就返回 `undefined`，那条通道整块不挂：`mcp-client` 读不到提供者，
 * 每次调用不带 `_meta`，与加这条通道之前完全一致。
 * @param reader - 配置根。
 * @returns 已校验的映射；未配置时为 `undefined`。
 */
export function readMcpMeta(reader: Reader): TenantAppConfig['mcpMeta'] {
  if (!reader.keys().includes('mcpMeta')) return undefined
  const meta = reader.child('mcpMeta')
  meta.rejectUnknown(['fromHeaders'])
  return { ...present('fromHeaders', meta.optionalStringMap('fromHeaders')) }
}

/**
 * 读 `http` 小节。
 * @param reader - 小节读取器。
 * @returns 已校验的小节。
 */
export function readHttp(reader: Reader): TenantAppConfig['http'] {
  reader.rejectUnknown(['host', 'port'])
  return { host: reader.oneOf('host', ['127.0.0.1', '0.0.0.0'] as const), port: reader.number('port') }
}

/**
 * 读 `auth` 小节：签发者与两种校验方式之一。
 * @param reader - 小节读取器。
 * @returns 已校验的小节。
 */
export function readAuth(reader: Reader): TenantAppConfig['auth'] {
  reader.rejectUnknown(['issuer', 'verify', 'audience', 'tenantIdClaim', 'clockToleranceSeconds'])
  const verifyReader = reader.child('verify')
  const kind = verifyReader.oneOf('kind', ['jwks', 'secret'] as const)
  const verify = kind === 'jwks'
    ? { kind, jwksUri: verifyReader.string('jwksUri') } as const
    : { kind, secret: verifyReader.string('secret') } as const
  verifyReader.rejectUnknown(kind === 'jwks' ? ['kind', 'jwksUri'] : ['kind', 'secret'])
  const audience = reader.optionalString('audience')
  const tenantIdClaim = reader.optionalString('tenantIdClaim')
  const clockToleranceSeconds = reader.optionalNumber('clockToleranceSeconds')
  return {
    issuer: reader.string('issuer'),
    verify,
    ...(audience !== undefined ? { audience } : {}),
    ...(tenantIdClaim !== undefined ? { tenantIdClaim } : {}),
    ...(clockToleranceSeconds !== undefined ? { clockToleranceSeconds } : {}),
  }
}

/**
 * 读 `tenants` 小节：目录根与新建租户的默认值。
 * @param reader - 小节读取器。
 * @returns 已校验的小节。
 */
export function readTenants(reader: Reader): TenantAppConfig['tenants'] {
  reader.rejectUnknown(['usersRoot', 'archiveRoot', 'defaults'])
  const defaults = reader.child('defaults')
  defaults.rejectUnknown(['dataRoot', 'workspaceRoot', 'toolsRoot', 'network'])
  const toolsRoot = defaults.optionalString('toolsRoot')
  return {
    usersRoot: reader.string('usersRoot'),
    archiveRoot: reader.string('archiveRoot'),
    defaults: {
      dataRoot: defaults.string('dataRoot'),
      workspaceRoot: defaults.string('workspaceRoot'),
      ...(toolsRoot !== undefined ? { toolsRoot } : {}),
      network: defaults.oneOf('network', ['none', 'internal'] as const),
    },
  }
}

/**
 * 读 `sandbox` 小节：后端与两侧共有的分层挂载、生命周期字段。
 * @param reader - 小节读取器。
 * @returns 已校验的小节。
 */
export function readSandbox(reader: Reader): TenantAppConfig['sandbox'] {
  const backend = reader.oneOf('backend', ['docker', 'k8s'] as const)
  const shared = ['workDir', 'caseReadOnly', 'usersReadOnly', 'systemRoot', 'pythonRoot', 'toolsRoot', 'idleTimeoutMs', 'sandboxCacheTtlMs', 'startTimeoutMs', 'toolTimeoutMs', 'maxOutputBytes']
  if (backend === 'docker') {
    reader.rejectUnknown([
      'backend', ...shared,
      'runtime', 'network', 'image', 'toolExecPort', 'publishHost', 'connectHost', 'imagePath', 'memoryLimit', 'cpuLimit',
      'cliTimeoutMs', 'readyTimeoutMs', 'readyPollMs',
    ])
    return {
      backend,
      ...commonSandbox(reader),
      ...present('runtime', reader.optionalOneOf('runtime', ['docker', 'podman'] as const)),
      ...present('network', reader.optionalString('network')),
      ...present('image', reader.optionalString('image')),
      ...present('toolExecPort', reader.optionalNumber('toolExecPort')),
      ...present('publishHost', reader.optionalString('publishHost')),
      ...present('connectHost', reader.optionalString('connectHost')),
      ...present('imagePath', reader.optionalString('imagePath')),
      ...present('memoryLimit', reader.optionalString('memoryLimit')),
      ...present('cpuLimit', reader.optionalNumber('cpuLimit')),
      ...present('cliTimeoutMs', reader.optionalNumber('cliTimeoutMs')),
      ...present('readyTimeoutMs', reader.optionalNumber('readyTimeoutMs')),
      ...present('readyPollMs', reader.optionalNumber('readyPollMs')),
    }
  }
  reader.rejectUnknown([
    'backend', ...shared,
    'namespace', 'image', 'kubectlBinary', 'imagePullPolicy', 'toolExecPort', 'imagePath',
    'workspaceClaim', 'claimRoot', 'systemRoot', 'pythonRoot', 'toolsRoot', 'pythonEnv', 'assetMounts',
    'assetsClaim', 'assetsRoot',
    'memoryLimit', 'cpuLimit',
    'cliTimeoutMs', 'statusPollMs', 'readyTimeoutMs', 'readyPollMs', 'command', 'env',
    // 沙箱 Pod 的调度约束：默认都不配，落点由集群调度策略决定。
    'nodeSelector', 'tolerations', 'affinity',
  ])
  return {
    backend,
    ...commonSandbox(reader),
    namespace: reader.string('namespace'),
    image: reader.string('image'),
    ...present('kubectlBinary', reader.optionalString('kubectlBinary')),
    ...present('imagePullPolicy', reader.optionalString('imagePullPolicy')),
    ...present('toolExecPort', reader.optionalNumber('toolExecPort')),
    workspaceClaim: reader.string('workspaceClaim'),
    claimRoot: reader.string('claimRoot'),
    systemRoot: reader.string('systemRoot'),
    pythonRoot: reader.string('pythonRoot'),
    toolsRoot: reader.string('toolsRoot'),
    pythonEnv: readPythonEnv(reader.child('pythonEnv')),
    ...present('assetMounts', readAssetMounts(reader)),
    // 整块资产卷：两个字段成对，provider 在加载时校验配对与路径，本层只照抄。
    ...present('assetsClaim', reader.optionalString('assetsClaim')),
    ...present('assetsRoot', reader.optionalString('assetsRoot')),
    ...present('command', reader.optionalStringArray('command')),
    ...present('env', reader.optionalStringMap('env')),
    ...present('imagePath', reader.optionalString('imagePath')),
    ...present('memoryLimit', reader.optionalString('memoryLimit')),
    ...present('cpuLimit', reader.optionalNumber('cpuLimit')),
    ...present('cliTimeoutMs', reader.optionalNumber('cliTimeoutMs')),
    ...present('statusPollMs', reader.optionalNumber('statusPollMs')),
    ...present('readyTimeoutMs', reader.optionalNumber('readyTimeoutMs')),
    ...present('readyPollMs', reader.optionalNumber('readyPollMs')),
    // 调度约束原样透传：形状由 k8s 定义，本层只保证「是对象 / 是对象数组」。
    ...present('nodeSelector', reader.optionalStringMap('nodeSelector')),
    ...present('tolerations', reader.optionalObjectArray('tolerations')),
    ...present('affinity', reader.optionalObject('affinity')),
  }
}

/**
 *
 * 沙箱内 Python 的三条路径：节点目录宿主读不到，所以逐项由配置给出。
 * @param reader - 小节读取器。
 * @returns 沙箱内 Python 三件套的取值。
 */
export function readPythonEnv(reader: Reader): { binDir: string; virtualEnv: string; sitePackages: string } {
  reader.rejectUnknown(['binDir', 'virtualEnv', 'sitePackages'])
  return {
    binDir: reader.string('binDir'),
    virtualEnv: reader.string('virtualEnv'),
    sitePackages: reader.string('sitePackages'),
  }
}

/**
 * 资产卷清单：把某些挂载源改由另一块 claim 承载。每一项的三个字段都是必填的非空字符串，
 * 与 `container-k8s` 的同名配置逐字同义；本层不判断路径是否真的是某个来源，那是 provider 的事。
 * @param reader - 沙箱这一层的取值器。
 * @returns 逐项校验后的清单；没配时为 `undefined`。
 * @throws `TenantAppConfigError` 项不是对象、缺字段，或写了别的字段名。
 */
export function readAssetMounts(reader: Reader): { source: string; claim: string; subPath: string }[] | undefined {
  const entries = reader.optionalArray('assetMounts')
  if (entries === undefined) return undefined
  return entries.map((entry, index) => {
    const path = `${reader.full('assetMounts')}[${index}]`
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new TenantAppConfigError(`${path} 必须是对象`)
    }
    const row = new Reader(path, entry as Record<string, unknown>)
    row.rejectUnknown(['source', 'claim', 'subPath'])
    return { source: row.string('source'), claim: row.string('claim'), subPath: row.string('subPath') }
  })
}

/**
 *
 * 两个后端共有的分层挂载与生命周期字段。
 * @param reader - 小节读取器。
 * @returns 两个后端共有的沙箱字段。
 */
export function commonSandbox(reader: Reader): Record<string, unknown> {
  return {
    ...present('workDir', reader.optionalString('workDir')),
    ...present('caseReadOnly', reader.optionalBoolean('caseReadOnly')),
    ...present('usersReadOnly', reader.optionalBoolean('usersReadOnly')),
    ...present('systemRoot', reader.optionalString('systemRoot')),
    ...present('pythonRoot', reader.optionalString('pythonRoot')),
    ...present('toolsRoot', reader.optionalString('toolsRoot')),
    ...present('idleTimeoutMs', reader.optionalNumber('idleTimeoutMs')),
    ...present('sandboxCacheTtlMs', reader.optionalNumber('sandboxCacheTtlMs')),
    ...present('startTimeoutMs', reader.optionalNumber('startTimeoutMs')),
    ...present('toolTimeoutMs', reader.optionalNumber('toolTimeoutMs')),
    ...present('maxOutputBytes', reader.optionalNumber('maxOutputBytes')),
  }
}

/**
 * 读 `permissions` 小节。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readPermissions(reader: Reader | undefined): TenantAppConfig['permissions'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['mode', 'approval'])
  const mode = reader.oneOf('mode', ['read-only', 'workspace-write', 'danger-full-access'] as const)
  const approval = reader.optionalOneOf('approval', ['never', 'ask'] as const)
  return { mode, ...(approval !== undefined ? { approval } : {}) }
}

/**
 * 读 `model` 小节。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readModel(reader: Reader | undefined): TenantAppConfig['model'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['provider', 'model'])
  return { provider: reader.string('provider'), model: reader.string('model') }
}

/**
 * 读 `web` 小节。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readWeb(reader: Reader | undefined): TenantAppConfig['web'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['searchApiKeyEnv'])
  return { searchApiKeyEnv: reader.string('searchApiKeyEnv') }
}

/**
 * 读 `telemetry` 小节：`OTLP` 时端点必填。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readTelemetry(reader: Reader | undefined): TenantAppConfig['telemetry'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['mode', 'url'])
  const mode = reader.oneOf('mode', ['DISABLED', 'OTLP'] as const)
  const url = reader.optionalString('url')
  if (mode === 'OTLP' && url === undefined) {
    throw new TenantAppConfigError('配置.telemetry.url 在 mode: OTLP 时必填')
  }
  return { mode, ...(url !== undefined ? { url } : {}) }
}

/**
 * 日志导出。唯一一项是「打不打到标准输出」：不打就没有任何导出器，租户面照旧记录的那些行只留在
 * 内存环形缓冲里，因此这一档只给测试与嵌入式调用用。
 * @param reader - `log` 小节；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readLog(reader: Reader | undefined): TenantAppConfig['log'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['console'])
  return { ...present('console', reader.optionalBoolean('console')) }
}

/**
 * 读 `surfaces` 小节。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readSurfaces(reader: Reader | undefined): TenantAppConfig['surfaces'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['openapi', 'console', 'adminOpenapi'])
  return {
    ...present('openapi', reader.optionalBoolean('openapi')),
    ...present('console', reader.optionalBoolean('console')),
    ...present('adminOpenapi', reader.optionalBoolean('adminOpenapi')),
  }
}

/**
 * 工具呈现与并发。两项都可省：省下的那一项由组合清单的 `tools` 行补上租户栈的默认值
 * （`code` 与 32 路），缺省值不在这里出现，免得同一件事有两个地方能改。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readTools(reader: Reader | undefined): TenantAppConfig['tools'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['mode', 'maxParallelSubCalls'])
  return {
    ...present('mode', reader.optionalOneOf('mode', ['native', 'code', 'both'] as const)),
    ...present('maxParallelSubCalls', reader.optionalPositiveInteger('maxParallelSubCalls')),
  }
}

/**
 * 文件面的可写范围。唯一一项是可省的作用域名单：省下时不动文件面的默认（`session`、`user`），
 * 让"某个部署把 `global` 交给业务侧"成为一次显式表态，而不是默认行为。
 * @param reader - `files` 段；没写这一段时为 `undefined`。
 * @returns 已校验的文件面配置；未配置时为 `undefined`。
 */
export function readFiles(reader: Reader | undefined): TenantAppConfig['files'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(['writableScopes'])
  return {
    ...present('writableScopes', reader.optionalStringArray('writableScopes')),
  }
}

/**
 * 读 `plugins` 小节：逐行覆盖组合清单。
 * @param reader - 小节读取器；未配置时为 `undefined`。
 * @returns 已校验的小节；未配置时为 `undefined`。
 */
export function readPlugins(reader: Reader | undefined): TenantAppConfig['plugins'] {
  if (reader === undefined) return undefined
  const overrides: Record<string, { enabled?: boolean; config?: Readonly<Record<string, unknown>> }> = {}
  for (const id of reader.keys()) {
    const row = reader.child(id)
    row.rejectUnknown(['enabled', 'config'])
    const enabled = row.optionalBoolean('enabled')
    const config = row.optionalChild('config')
    overrides[id] = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(config !== undefined ? { config: config.raw() } : {}),
    }
  }
  return overrides
}

/**
 * 读要接入的 MCP 服务器清单。
 * @param reader - 根读取器。
 * @returns 已校验的清单；未配置时为 `undefined`。
 */
export function readMcpServers(reader: Reader): TenantAppConfig['mcpServers'] {
  if (!reader.keys().includes('mcpServers')) return undefined
  return reader.array('mcpServers').map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new TenantAppConfigError(`配置.mcpServers[${index}] 必须是对象`)
    }
    const row = new Reader(`配置.mcpServers[${index}]`, entry as Record<string, unknown>)
    // 照 `mcp-client` 的 HTTP 分支抄，一行一个键：`reconnect` 不在这里，因为当前没有用到它的场景，
    // 未透传的字段按客户端自己的默认值生效（`reconnect` 省略即用它的默认策略）。
    row.rejectUnknown(['serverName', 'transport', 'url', 'headers', 'toolConcurrency', 'toolCallTimeoutMs', 'failOnStartupError'])
    return {
      serverName: row.string('serverName'),
      // 只放开 mcp-client 真正有的那一支：它的 Config 是 stdio / streamable-http 的判别联合，
      // 没有 sse。接受一个它不认的取值，那一行要到挂载时才失败，而配置校验本该在这里说清。
      transport: row.oneOf('transport', ['streamable-http'] as const),
      url: row.string('url'),
      ...present('headers', row.optionalStringMap('headers')),
      ...present('toolConcurrency', readToolConcurrency(row.optionalChild('toolConcurrency'))),
      ...present('toolCallTimeoutMs', row.optionalPositiveInteger('toolCallTimeoutMs')),
      ...present('failOnStartupError', row.optionalBoolean('failOnStartupError')),
    }
  })
}

/**
 * 一条 MCP 服务器的工具调用并发。字段与 `@deepseek-ai/dsh-mcp-client` 的 `ToolConcurrency`
 * 同名同义：租户栈只按原名转发并校验，语义与默认值都由 MCP 客户端持有，省下的项由它补。
 *
 * 这份列表照客户端的 schema 抄，一行一个键：它新增字段时在这里加一行，并在下面的返回值里加一行
 * 取值校验——两处相邻，漏一处会让那个字段以未知字段的身份响亮失败，而不是静默忽略。
 *
 * 校验只覆盖类型与取值域（枚举、正整数、非负整数、0..1 比例、布尔、名字数组）。更细的边界
 * （`decreaseFactor` 必须严格落在 0 与 1 之间、`retryAttempts` 最多 5、两个定时器的上界）由客户端
 * 自己的 resolve 步骤判定——那是它的契约，抄到这里就成了第二份边界，两边迟早漂移。越界的取值仍然
 * 响亮：它在挂载那一行时报错并指名这一行，消息来自契约的持有者。
 */
export const TOOL_CONCURRENCY_FIELDS = [
  'policy',
  'maxConcurrentCalls',
  'exclusiveTools',
  'retryTools',
  'mode',
  'decreaseFactor',
  'recoveryStep',
  'recoveryQuietMs',
  'countTimeouts',
  'retryAttempts',
  'retryBaseDelayMs',
  'retryJitterRatio',
] as const

/**
 * 读一条 MCP 服务器的并发策略。
 * @param reader - 该服务器的小节读取器；未配置时为 `undefined`。
 * @returns 已校验的策略；未配置时为 `undefined`。
 */
export function readToolConcurrency(reader: Reader | undefined): NonNullable<TenantAppConfig['mcpServers']>[number]['toolConcurrency'] {
  if (reader === undefined) return undefined
  reader.rejectUnknown(TOOL_CONCURRENCY_FIELDS)
  return {
    ...present('policy', reader.optionalOneOf('policy', ['annotations', 'parallel', 'exclusive'] as const)),
    ...present('maxConcurrentCalls', reader.optionalPositiveInteger('maxConcurrentCalls')),
    // 第三方 server 的注解不可信时，写数据的工具靠这份名单保持串行；名字是该 server 报出的原名。
    // 它只管提交顺序，与重发无关——能不能重发由下面的 `retryTools` 回答。
    ...present('exclusiveTools', reader.optionalStringArray('exclusiveTools')),
    // 被拒后允许重发的原名，在工具自己声明 `readOnlyHint: true` 的那些之外。不写（或写成空名单）
    // 就只剩只读工具会重发：写工具重发与否是部署的判断，客户端不替它猜。
    ...present('retryTools', reader.optionalStringArray('retryTools')),
    ...present('mode', reader.optionalOneOf('mode', ['fixed', 'adaptive'] as const)),
    ...present('decreaseFactor', reader.optionalRatio('decreaseFactor')),
    ...present('recoveryStep', reader.optionalPositiveInteger('recoveryStep')),
    ...present('recoveryQuietMs', reader.optionalPositiveInteger('recoveryQuietMs')),
    ...present('countTimeouts', reader.optionalBoolean('countTimeouts')),
    ...present('retryAttempts', reader.optionalNonNegativeInteger('retryAttempts')),
    ...present('retryBaseDelayMs', reader.optionalPositiveInteger('retryBaseDelayMs')),
    ...present('retryJitterRatio', reader.optionalRatio('retryJitterRatio')),
  }
}
