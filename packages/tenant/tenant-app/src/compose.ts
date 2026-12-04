/**
 * 组合：把租户服务要用到的插件挂到一个自建的 Cordis 上下文上。
 *
 * 这里不经过 dsh 的 Loader、bundle 与 cordis.yml：配置由 {@link loadTenantAppConfig}
 * 校验，挂载顺序就是这份函数的顺序，可执行入口只有 `bin.ts` 一个。dsh 的核心层（会话、agent、
 * 工具、技能、能力位）仍然是被挂载的插件，租户栈只是把它们聚到自己的组合里。
 * @module @deepseek-ai/dsh-tenant-app/compose
 */

import { Context } from '@deepseek-ai/cordis'
import type { Fiber, Plugin } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { SessionStore } from '@deepseek-ai/dsh-session'
import { TenantRegistry } from '@deepseek-ai/dsh-tenant'
import { JwtTenantAuthenticator } from '@deepseek-ai/dsh-tenant-auth-jwt'
import type { Config as JwtTenantAuthConfig } from '@deepseek-ai/dsh-tenant-auth-jwt'
import { TenantAdmin } from '@deepseek-ai/dsh-tenant-admin'
import { TenantAdminHttp } from '@deepseek-ai/dsh-tenant-admin-http'
import { AgentHttp } from '@deepseek-ai/dsh-agent-http'
import { TenantFsHttp } from '@deepseek-ai/dsh-tenant-fs-http'
import { DockerContainerRuntime } from '@deepseek-ai/dsh-container-docker'
import { K8sContainerRuntime } from '@deepseek-ai/dsh-container-k8s'
import type { SandboxLeasePort } from '@deepseek-ai/dsh-container-k8s'
import { ContainerSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-container'
import { ContainerFileSystem } from '@deepseek-ai/dsh-fs-container'
import { PostgresSessionPersistence } from '@deepseek-ai/dsh-session-persistence-postgres'
import SessionEventBusRedis from '@deepseek-ai/dsh-session-event-bus-redis'
import { SPINE, workDir } from './spine.ts'
import type { SpineRow } from './spine.ts'
import { TenantMcpCallMeta } from './mcp-meta.ts'
import { TenantLogExporter } from './log-exporter.ts'
import * as TelemetryIdentity from './telemetry-identity.ts'
import * as AgentErrors from './agent-errors.ts'
import { seedSystemServers } from './mcp-external.ts'
import type { McpServerConfig, TenantApp, TenantAppConfig } from './types.ts'

/**
 * 按配置启动租户服务。
 * @param config - 已校验的启动配置。
 * @returns 已启动的服务；`dispose()` 释放整个组合。
 */
export async function createTenantApp(config: TenantAppConfig): Promise<TenantApp> {
  const ctx = new Context()
  const mounted: Mounted[] = []
  for (const entry of staticMounts(config)) {
    const what = `静态挂载 ${entry.id}`
    mounted.push({ what, fiber: await mountLabeled(what, () => entry.mount(ctx)) })
  }
  for (const row of SPINE) {
    const fiber = await mountSpineRow(ctx, row, config)
    if (fiber !== undefined) mounted.push({ what: `组合行 ${row.id}（${row.module}）`, fiber })
  }
  // 遥测身份补全挂在组合行之后：它等 `sessionTelemetry` 服务，而那个服务由 `session-telemetry-otel`
  // 这一行提供。行挂完之后再挂，`apply` 立刻就跑，不必等第一次注入变更。
  const telemetryIdentityWhat = '组合行 telemetry-identity（会话遥测的租户面身份）'
  mounted.push({
    what: telemetryIdentityWhat,
    fiber: await mountLabeled(telemetryIdentityWhat, async () => ctx.plugin(TelemetryIdentity)),
  })
  // 智能体失败的日志同样挂在组合行之后：`agent/error` 由 agent-loop 发出，那一行先挂上才有事件。
  const agentErrorsWhat = '组合行 agent-errors（智能体失败的日志）'
  mounted.push({
    what: agentErrorsWhat,
    fiber: await mountLabeled(agentErrorsWhat, async () => ctx.plugin(AgentErrors)),
  })
  const external = config.mcp?.external
  if (external?.enabled === true) {
    // 注册表形态：MCP 服务器由库里的两份清单决定（系统管理员一份、每个用户一份），按会话合并挂载。
    const storeWhat = '组合行 mcp-servers（@deepseek-ai/dsh-mcp-servers-postgres）'
    const storeFiber = await mountModule(ctx, 'mcp-servers', '@deepseek-ai/dsh-mcp-servers-postgres', {
      maxSystemServers: external.systemMaxServers,
      maxUserServers: external.userMaxServers,
      allowPrivateHosts: external.allowPrivateHosts,
    })
    mounted.push({ what: storeWhat, fiber: storeFiber })
    // 种子上车之前注册表必须真的打开：Cordis 对注入不满足的插件是静默跳过的，
    // 少了这一等，下面的写入会以「注册表没起来」失败，而不是指名哪一行。
    await mountLabeled(storeWhat, async () => {
      await storeFiber.await()
      return storeFiber
    })
    if (external.seedFromConfig && (config.mcpServers?.length ?? 0) > 0) {
      await seedSystemServers(ctx, config.mcpServers ?? [])
    }
    mounted.push({
      what: '组合行 mcp-external（@deepseek-ai/dsh-mcp-external）',
      fiber: await mountModule(ctx, 'mcp-external', '@deepseek-ai/dsh-mcp-external', {
        toolCallTimeoutMs: external.toolCallTimeoutMs,
        maxServersPerAgent: external.maxServersPerAgent,
      }),
    })
  } else {
    for (const [index, server] of (config.mcpServers ?? []).entries()) {
      const id = `mcp-${index}-${server.serverName}`
      mounted.push({
        what: `组合行 ${id}（@deepseek-ai/dsh-mcp-client）`,
        fiber: await mountModule(ctx, id, '@deepseek-ai/dsh-mcp-client', mcpServerMountConfig(server)),
      })
    }
  }
  // The provider mounts after the clients: they read `mcpCallMeta` per call, so
  // what matters is that it exists before the first tool call, not at load.
  const mcpMeta = config.mcpMeta
  if (mcpMeta !== undefined) {
    const what = '组合行 mcp-meta（MCP 调用的 _meta 提供者）'
    mounted.push({ what, fiber: await mountLabeled(what, async () => ctx.plugin(TenantMcpCallMeta, mcpMeta)) })
  }
  try {
    await assertLoaded(mounted)
    assertMountedServices(ctx, config)
  } catch (error) {
    // 启动失败：把已经挂上的块收回去，不给调用方留一个开着监听端口、连着数据库的半成品。
    // 释放自己出错只记日志，不替换掉「哪一块启动失败」——那是调用方唯一能拿去修的信息。
    await ctx.fiber.dispose().catch((reason: unknown) => {
      ctx.logger.error(reason)
    })
    throw error
  }

  const port = ctx.webServer.port
  let disposed = false
  return {
    ctx,
    port,
    dispose: async () => {
      if (disposed) return
      disposed = true
      await ctx.fiber.dispose()
    },
  }
}

/**
 * 优雅停机：把还在跑的轮次明确结束，而不是让它们变成崩溃孤儿。
 *
 * 进程被 SIGTERM 之后，如果什么都不做，那些跑到一半的轮次只会停在日志中间；下一次启动时
 * 持久化层把它们收尾成 `interrupted`——对用户来说就是「回答突然停住，也没有任何说明」，
 * 分不清是模型挂了还是服务重启。这里主动 cancel，让每一轮都写出带原因的 `turn/end`
 * （`aborted` + `disposed`），历史与重连后的客户端都能看到明确的结束原因。
 * @param ctx - 组合上下文。
 * @param waitMs - 取消后等待持久化落盘的上界（毫秒）；不能无限等，停机是有预算的。
 * @returns 取消并等待落盘完成的 promise。
 */
export async function cancelRunningTurns(ctx: Context, waitMs = 2_000): Promise<void> {
  const agents = ctx.get('agents') as {
    get?: (id: never) => { cancel: (cause: { kind: 'disposed' }) => void } | undefined
  } | undefined
  const sessions = ctx.get('sessions') as { list?: () => readonly { id: string }[] } | undefined
  if (agents?.get === undefined || sessions?.list === undefined) return
  let cancelled = 0
  for (const session of sessions.list()) {
    const agent = agents.get(session.id as never)
    if (agent === undefined) continue
    // `disposed` 是语义上最接近「进程要走了」的取消原因；前端据此显示「服务重启导致中断」。
    agent.cancel({ kind: 'disposed' })
    cancelled += 1
  }
  if (cancelled === 0) return
  ctx.logger.info('tenant-app: cancelled %d running turn(s) before shutdown', cancelled)
  // 给持久化一点时间把 turn/end 写下去；上界固定，避免停机卡住。
  await new Promise(resolve => setTimeout(resolve, waitMs))
}

/** 组合里已挂上的一块插件与它的 fiber：启动末尾用它核对这一块真的加载成功了。 */
interface Mounted {
  /** 诊断里指认这一块的名字，例如 `组合行 tools-restriction（@deepseek-ai/dsh-tools-restriction）`。 */
  readonly what: string
  readonly fiber: Fiber
}

/**
 * 每一块已挂上的插件都等它执行完，失败就指名那一块。
 *
 * 带 `inject` 的插件，它的 `apply` 是否在 `ctx.plugin()` 返回前跑完取决于注入何时被提供：注入当时
 * 就在，`ctx.plugin()` 会等出结果并抛错；注入要等后面的某一块挂上才有，`apply` 就被推迟到那个
 * epoch，那时 `ctx.plugin()` 早已返回，失败只落在 fiber 上并打一条日志，服务照常起来。所以这一段
 * 必须放在所有块都挂完之后：那一刻注入都已提供，被推迟的 `apply` 要么已经跑完、要么已经在途，
 * `fiber.await()` 会等它结束并把它记录的错误重抛（`vendor/cordis/src/fiber.ts` 的 `Fiber.await`）。
 *
 * 注入永远不满足的块不算失败：它是 PENDING，缺哪个服务由 {@link assertMountedServices} 报出。
 */
async function assertLoaded(mounted: readonly Mounted[]): Promise<void> {
  for (const entry of mounted) {
    try {
      await entry.fiber.await()
    } catch (error) {
      throw new Error(`${entry.what}（注入满足后才执行）启动失败：${(error as Error).message}`, { cause: error })
    }
  }
}

/**
 * 挂一块插件：加载或启动失败都指名这一块，不让失败以裸错误的形式冒到调用方。
 * @param what - 诊断里指认这一块的名字。
 * @param load - 真正的挂载动作。
 * @returns 这一块的 fiber。
 */
async function mountLabeled(what: string, load: () => Promise<Fiber>): Promise<Fiber> {
  try {
    return await load()
  } catch (error) {
    throw new Error(`${what}启动失败：${(error as Error).message}`, { cause: error })
  }
}

/**
 * 一个 MCP 服务器挂成一个 `mcp-client` 实例时的配置。
 *
 * 每一项都只在租户配置给出时透传：省略就交给 `mcp-client` 自己的默认值，不在这里替它兜一个——
 * 同一个值在两侧各有一个默认值，只会让部署读到的生效值取决于谁写得更晚。
 * @param server - 租户配置里的一条 MCP 服务器。
 * @returns 传给 `@deepseek-ai/dsh-mcp-client` 的插件配置。
 */
function mcpServerMountConfig(server: McpServerConfig): Record<string, unknown> {
  return {
    serverName: server.serverName,
    transport: server.transport,
    url: server.url,
    ...(server.headers !== undefined ? { headers: server.headers } : {}),
    ...(server.toolConcurrency !== undefined ? { toolConcurrency: server.toolConcurrency } : {}),
    ...(server.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: server.toolCallTimeoutMs } : {}),
    ...(server.failOnStartupError !== undefined ? { failOnStartupError: server.failOnStartupError } : {}),
  }
}

/**
 * 启动后必须存在的服务。
 *
 * Cordis 对注入不满足的插件是**静默跳过**的：少一个提供者，依赖它的整块插件就不挂，
 * 服务照常起来却少了一个面（业务面 `/api` 就是这么整块消失的）。所以启动末尾核对一次，
 * 缺谁就报谁。`row` 给出该服务的提供行：只有那一行启用时才要求服务存在，其余行停用
 * （例如只挂骨架的测试）不误报。
 */
const REQUIRED_SERVICES: readonly {
  readonly probe: (ctx: Context) => unknown
  readonly what: string
  readonly row: string | null
}[] = [
  { probe: ctx => ctx.get('webServer'), what: 'HTTP 面的宿主', row: null },
  { probe: ctx => ctx.get('sessions'), what: '会话存储', row: null },
  { probe: ctx => ctx.get('tenantAuth'), what: '租户准入', row: null },
  { probe: ctx => ctx.get('tenantAdmin'), what: '租户管理', row: null },
  { probe: ctx => ctx.get('skillInstall'), what: '技能包安装', row: 'skill-install' },
  { probe: ctx => ctx.get('apiProxy'), what: '业务面的 RPC 网关', row: 'api-gateway' },
  { probe: ctx => ctx.get('agentHttp'), what: '业务面 /api', row: 'api-gateway' },
  { probe: ctx => ctx.get('tenantFsHttp'), what: '业务面 /files', row: null },
  { probe: ctx => ctx.get('userQuestions'), what: '提问通道的能力缝', row: 'user-questions' },
  { probe: ctx => ctx.get('tenantQuestions'), what: '租户提问通道', row: 'tenant-questions' },
  { probe: ctx => ctx.get('directoryPicker'), what: '工作目录选择', row: 'directory-picker-browse' },
]

/** 核对启动后的服务清单；缺一个就抛错，指到提供它的那一行。 */
function assertMountedServices(ctx: Context, config: TenantAppConfig): void {
  const missing = REQUIRED_SERVICES
    .filter(required => required.row === null || spineRowMounted(config, required.row))
    .filter(required => required.probe(ctx) === undefined)
  if (missing.length === 0) return
  const names = missing.map(required => `${required.what}（${required.row ?? '静态挂载'}）`).join('、')
  throw new Error(`组合里缺少这些服务：${names}。提供它们的插件因为注入没被满足而未挂上，检查组合清单里对应的行`)
}

/** 组合清单里某一行是否会被挂上，与 {@link mountSpineRow} 同一条件。 */
function spineRowMounted(config: TenantAppConfig, id: string): boolean {
  const row = SPINE.find(candidate => candidate.id === id)
  if (row === undefined) return false
  const override = config.plugins?.[id]
  return override?.enabled === true || (override?.enabled === undefined && row.disabled === undefined)
}

/**
 * 是否挂标准输出的日志导出器。
 *
 * 默认挂：一个进程不导出日志，等于把每一处日志埋点都作废。只有显式 `log.console: false` 时
 * 才不挂——那一档留给测试与嵌入式调用，它们自己接管日志。
 * @param config - 已校验的租户配置。
 * @returns 是否挂载。
 */
function consoleExportMounted(config: TenantAppConfig): boolean {
  return config.log?.console !== false
}

/** 一次静态挂载：`id` 用于诊断，`mount` 是挂载本身。 */
interface StaticMount {
  readonly id: string
  readonly mount: (ctx: Context) => Promise<Fiber>
}

/** 需要静态类型的那几块：类插件直接挂，配置来自租户配置的对应小节。 */
function staticMounts(config: TenantAppConfig): readonly StaticMount[] {
  const sandbox = config.sandbox
  const redisConfig = config.redis
  return [
    // 先挂日志导出器：它是整个进程唯一往标准输出写日志的那一块，晚于任何一块挂上，
    // 那些块在启动期记的行就只落在内存环形缓冲里，运维看不到。
    ...consoleExportMounted(config)
      ? [{ id: 'log-exporter', mount: async (ctx: Context) => ctx.plugin(TenantLogExporter) }]
      : [],
    { id: 'web-server', mount: async ctx => ctx.plugin(WebServer, { host: config.http.host, port: config.http.port }) },
    { id: 'session-store', mount: async ctx => ctx.plugin(SessionStore) },
    { id: 'tenant-registry', mount: async ctx => ctx.plugin(TenantRegistry) },
    { id: 'tenant-auth-jwt', mount: async ctx => ctx.plugin(JwtTenantAuthenticator, jwtConfig(config)) },
    {
      id: 'tenant-admin',
      mount: async ctx => ctx.plugin(TenantAdmin, {
        adminScope: config.admin.scope,
        usersRoot: config.tenants.usersRoot,
        archiveRoot: config.tenants.archiveRoot,
        ...(sandbox.systemRoot !== undefined ? { systemRoot: sandbox.systemRoot } : {}),
        ...(sandbox.pythonRoot !== undefined ? { pythonRoot: sandbox.pythonRoot } : {}),
      }),
    },
    {
      id: 'tenant-admin-http',
      mount: async ctx => ctx.plugin(TenantAdminHttp, {
        adminScope: config.admin.scope,
        ...(config.surfaces?.adminOpenapi !== undefined ? { openapi: config.surfaces.adminOpenapi } : {}),
      }),
    },
    {
      id: 'agent-http',
      mount: async ctx => ctx.plugin(AgentHttp, {
        ...(config.surfaces?.openapi !== undefined ? { openapi: config.surfaces.openapi } : {}),
        ...(config.surfaces?.console !== undefined ? { console: config.surfaces.console } : {}),
      }),
    },
    {
      id: 'tenant-fs-http',
      mount: async ctx => ctx.plugin(TenantFsHttp, {
        usersRoot: config.tenants.usersRoot,
        ...(sandbox.systemRoot !== undefined ? { systemRoot: sandbox.systemRoot } : {}),
        ...(config.files?.writableScopes !== undefined ? { writableScopes: [...config.files.writableScopes] } : {}),
        // 对话里上传的附件落在会话工作目录，而那个目录本来是会话第一条命令 mkdir 出来的：
        // 用户在新会话的第一条消息就带文件时，业务侧的写入早于那条命令，所以文件面自己把
        // 会话目录建出来（沙箱之后的 mkdir -p 看到的还是同一层）。关掉它，首条消息的附件
        // 就会以 404 file-session-unknown 失败——这条链路是本栈的产品契约，不是部署选项。
        createSessionDirs: true,
      }),
    },
    {
      id: 'session-persistence-postgres',
      // 冷会话准备缓存取 32 而不是默认的 5：长任务宿主同时活跃/被翻阅的会话远多于 5，
      // 默认值下历史读与 resume 反复全量重读同一批长日志（缓存每批写入即失效，
      // 容量再小就是每次冷读都全量读）。32 覆盖一个案件同时打开的会话量级，
      // 每条缓存是一个完整冷会话快照，内存代价由宿主堆上限约束。
      mount: async ctx => ctx.plugin(PostgresSessionPersistence, {
        connectionString: config.database.connectionString,
        preparedSessionCacheSize: 32,
      }),
    },
    // 跨副本实时流总线（执行/投递分离）：owner 落库后 XADD，任意副本 XREAD 投递。
    // 配了 redis.url 才挂；不配则 mux 只投递本副本会话（单副本语义）。
    ...redisConfig !== undefined
      ? [{
        id: 'session-event-bus-redis',
        mount: async (ctx: Context) => ctx.plugin(SessionEventBusRedis, { url: redisConfig.url }),
      }]
      : [],
    { id: 'subprocess-container', mount: async ctx => ctx.plugin(ContainerSubprocessRuntime) },
    { id: 'fs-container', mount: async ctx => ctx.plugin(ContainerFileSystem) },
    {
      id: 'container-runtime',
      mount: async (ctx) => {
        if (sandbox.backend === 'docker') return ctx.plugin(DockerContainerRuntime, dockerConfig(config))
        // 沙箱归属租约：复用会话存储那一个连接池。拿不到（例如换掉了持久化后端）就退回
        // 单副本语义——container-k8s 在 lease 缺省时不做任何协调动作。
        // 用鸭子类型而不是 instanceof：持久化插件是由 Loader 按插件名从它自己的模块实例挂载的，
        // 与这里 import 的类不一定是同一份类身份，instanceof 会静默为 false —— 表现是租约从不注入、
        // 沙箱归属退回单副本语义（真机上就是租约表一条都不写）。
        const persistence = ctx.get('sessionPersistence') as { sandboxLease?: SandboxLeasePort } | undefined
        const lease = persistence?.sandboxLease
        const ownerPod = process.env.HOSTNAME
        return ctx.plugin(K8sContainerRuntime, {
          ...k8sConfig(config),
          ...(lease === undefined ? {} : { lease }),
          ...(ownerPod === undefined || ownerPod === '' ? {} : { ownerPod }),
        })
      },
    },
  ]
}

/** 认证插件的配置：校验方式二选一，其余字段按是否给出传递。 */
function jwtConfig(config: TenantAppConfig): JwtTenantAuthConfig {
  const auth = config.auth
  return {
    issuer: auth.issuer,
    ...(auth.verify.kind === 'jwks' ? { jwksUri: auth.verify.jwksUri } : { secret: auth.verify.secret }),
    ...(auth.audience !== undefined ? { audience: auth.audience } : {}),
    ...(auth.tenantIdClaim !== undefined ? { tenantIdClaim: auth.tenantIdClaim } : {}),
    ...(auth.clockToleranceSeconds !== undefined ? { clockToleranceSeconds: auth.clockToleranceSeconds } : {}),
  }
}

/** Docker 后端的配置：分层挂载、镜像、网络与生命周期全部来自租户配置。 */
function dockerConfig(config: TenantAppConfig): Record<string, unknown> {
  const sandbox = config.sandbox
  if (sandbox.backend !== 'docker') throw new Error('沙箱后端不是 docker')
  return {
    usersRoot: config.tenants.usersRoot,
    caseReadOnly: sandbox.caseReadOnly ?? true,
    usersReadOnly: sandbox.usersReadOnly ?? true,
    ...(sandbox.systemRoot !== undefined ? { systemRoot: sandbox.systemRoot } : {}),
    ...(sandbox.pythonRoot !== undefined ? { pythonRoot: sandbox.pythonRoot } : {}),
    ...(sandbox.toolsRoot !== undefined ? { toolsRoot: sandbox.toolsRoot } : {}),
    ...(sandbox.runtime !== undefined ? { runtime: sandbox.runtime } : {}),
    ...(sandbox.network !== undefined ? { network: sandbox.network } : {}),
    ...(sandbox.image !== undefined ? { toolExecImage: sandbox.image } : {}),
    ...(sandbox.toolExecPort !== undefined ? { toolExecPort: sandbox.toolExecPort } : {}),
    ...(sandbox.publishHost !== undefined ? { publishHost: sandbox.publishHost } : {}),
    ...(sandbox.connectHost !== undefined ? { connectHost: sandbox.connectHost } : {}),
    ...(sandbox.imagePath !== undefined ? { toolExecImagePath: sandbox.imagePath } : {}),
    ...(sandbox.memoryLimit !== undefined ? { memoryLimit: sandbox.memoryLimit } : {}),
    ...(sandbox.cpuLimit !== undefined ? { cpuLimit: sandbox.cpuLimit } : {}),
    ...(sandbox.idleTimeoutMs !== undefined ? { idleTimeoutMs: sandbox.idleTimeoutMs } : {}),
    ...(sandbox.sandboxCacheTtlMs !== undefined ? { sandboxCacheTtlMs: sandbox.sandboxCacheTtlMs } : {}),
    ...(sandbox.startTimeoutMs !== undefined ? { startTimeoutMs: sandbox.startTimeoutMs } : {}),
    ...(sandbox.toolTimeoutMs !== undefined ? { transportTimeoutMs: sandbox.toolTimeoutMs } : {}),
    ...(sandbox.maxOutputBytes !== undefined ? { maxOutputBytes: sandbox.maxOutputBytes } : {}),
    ...(sandbox.cliTimeoutMs !== undefined ? { cliTimeoutMs: sandbox.cliTimeoutMs } : {}),
    ...(sandbox.readyTimeoutMs !== undefined ? { readyTimeoutMs: sandbox.readyTimeoutMs } : {}),
    ...(sandbox.readyPollMs !== undefined ? { readyPollMs: sandbox.readyPollMs } : {}),
  }
}

/** Kubernetes 后端的配置：与 docker 后端同一组语义，只差启动方式。 */
function k8sConfig(config: TenantAppConfig): Record<string, unknown> {
  const sandbox = config.sandbox
  if (sandbox.backend !== 'k8s') throw new Error('沙箱后端不是 k8s')
  return {
    namespace: sandbox.namespace,
    image: sandbox.image,
    workspaceClaim: sandbox.workspaceClaim,
    claimRoot: sandbox.claimRoot,
    workDir: workDir(config),
    caseReadOnly: sandbox.caseReadOnly ?? true,
    usersReadOnly: sandbox.usersReadOnly ?? true,
    usersRoot: config.tenants.usersRoot,
    systemRoot: sandbox.systemRoot,
    pythonRoot: sandbox.pythonRoot,
    toolsRoot: sandbox.toolsRoot,
    pythonEnv: sandbox.pythonEnv,
    ...(sandbox.command !== undefined ? { command: [...sandbox.command] } : {}),
    ...(sandbox.assetMounts !== undefined ? { assetMounts: sandbox.assetMounts.map(entry => ({ ...entry })) } : {}),
    ...(sandbox.assetsClaim !== undefined ? { assetsClaim: sandbox.assetsClaim } : {}),
    ...(sandbox.assetsRoot !== undefined ? { assetsRoot: sandbox.assetsRoot } : {}),
    ...(sandbox.env !== undefined ? { env: { ...sandbox.env } } : {}),
    ...(sandbox.kubectlBinary !== undefined ? { kubectlBinary: sandbox.kubectlBinary } : {}),
    ...(sandbox.imagePullPolicy !== undefined ? { imagePullPolicy: sandbox.imagePullPolicy } : {}),
    ...(sandbox.toolExecPort !== undefined ? { toolExecPort: sandbox.toolExecPort } : {}),
    ...(sandbox.imagePath !== undefined ? { toolExecImagePath: sandbox.imagePath } : {}),
    ...(sandbox.memoryLimit !== undefined ? { memoryLimit: sandbox.memoryLimit } : {}),
    ...(sandbox.cpuLimit !== undefined ? { cpuLimit: sandbox.cpuLimit } : {}),
    ...(sandbox.cliTimeoutMs !== undefined ? { cliTimeoutMs: sandbox.cliTimeoutMs } : {}),
    ...(sandbox.statusPollMs !== undefined ? { statusPollMs: sandbox.statusPollMs } : {}),
    ...(sandbox.readyTimeoutMs !== undefined ? { readyTimeoutMs: sandbox.readyTimeoutMs } : {}),
    ...(sandbox.readyPollMs !== undefined ? { readyPollMs: sandbox.readyPollMs } : {}),
    ...(sandbox.idleTimeoutMs !== undefined ? { idleTimeoutMs: sandbox.idleTimeoutMs } : {}),
    ...(sandbox.sandboxCacheTtlMs !== undefined ? { sandboxCacheTtlMs: sandbox.sandboxCacheTtlMs } : {}),
    ...(sandbox.startTimeoutMs !== undefined ? { startTimeoutMs: sandbox.startTimeoutMs } : {}),
    ...(sandbox.toolTimeoutMs !== undefined ? { transportTimeoutMs: sandbox.toolTimeoutMs } : {}),
    ...(sandbox.maxOutputBytes !== undefined ? { maxOutputBytes: sandbox.maxOutputBytes } : {}),
    // 沙箱 Pod 的调度约束：一项都不配时连键都不传，Pod spec 里就不会出现
    // tolerations / nodeSelector / affinity —— 落点完全交给集群调度策略。
    ...(sandbox.nodeSelector !== undefined ? { nodeSelector: { ...sandbox.nodeSelector } } : {}),
    ...(sandbox.tolerations !== undefined ? { tolerations: sandbox.tolerations.map(entry => ({ ...entry })) } : {}),
    ...(sandbox.affinity !== undefined ? { affinity: { ...sandbox.affinity } } : {}),
  }
}

/**
 * 挂载一行组合：停用的行不挂，覆盖里的 `enabled` 与 `config` 依次生效。
 * @param ctx - 组合上下文。
 * @param row - 组合清单里的一行。
 * @param config - 已校验的租户配置。
 * @returns 该行的 fiber；行停用时不挂，返回 `undefined`。
 */
async function mountSpineRow(ctx: Context, row: SpineRow, config: TenantAppConfig): Promise<Fiber | undefined> {
  const override = config.plugins?.[row.id]
  if (override?.enabled === true || (override?.enabled === undefined && row.disabled === undefined)) {
    return await mountModule(ctx, row.id, row.module, { ...row.config?.(config) ?? {}, ...override?.config ?? {} })
  }
  return undefined
}

/**
 * 按模块名装载并挂载一块插件；装载失败时指出是哪一行。
 * @returns 这一块的 fiber，供 {@link assertLoaded} 在启动末尾核对它是否真的加载成功。
 */
async function mountModule(ctx: Context, id: string, module: string, config: Record<string, unknown>): Promise<Fiber> {
  let loaded: unknown
  try {
    loaded = await import(module)
  } catch (error) {
    throw new Error(`组合行 ${id} 加载 ${module} 失败：${(error as Error).message}`)
  }
  const record = loaded as { default?: unknown }
  const plugin = (record.default ?? loaded) as Plugin
  return await mountLabeled(`组合行 ${id}（${module}）`, async () =>
    await ctx.plugin(plugin, Object.keys(config).length > 0 ? config : undefined))
}
