/**
 * Kubernetes 容器运行时 provider：每个 (租户, 用户) 一个裸沙箱 Pod，通过 Pod 自己的 IP
 * 用 HTTP 访问。命令不走 `kubectl exec`；Pod 里跑的是与 Docker provider 相同的
 * tool-exec 服务，因此沙箱镜像与线上协议始终是同一份约定。
 *
 * 本 provider 与 `container-docker` 是 `ctx.containerRuntime` 上的两个实现，沙箱内的事实逐条对齐：
 * 同一张挂载表（`/workspace`、`/case`、`<workspaceRoot>/skills`、`/global`、
 * `systemRoot` 同路径、`/tools`、`pythonRoot` 同路径）、同一套 Python 三件套
 * （`PATH` 前置、`VIRTUAL_ENV`、`PYTHONPATH`）、同一组身份变量
 * （`DSH_CASE_ID`/`DSH_TENANT_ID`/`DSH_USER_ID`/`DSH_TOOL_EXEC_IDLE_MS`/`DSH_TOOL_EXEC_MAX_OUTPUT_BYTES`）、
 * 同一条 `/tools` 来源规则（租户记录优先，缺省回落配置），以及同名同义的 `idleTimeoutMs`、
 * `maxOutputBytes`、`sandboxCacheTtlMs`、`cliTimeoutMs`、`startTimeoutMs`、`transportTimeoutMs`。
 *
 * 两边只在「事实从哪里来」上不同：容器在宿主上，Pod 在集群里。凡是对不齐的地方，
 * 下面的 JSDoc 都会写明理由。
 * @module @deepseek-ai/dsh-container-k8s
 */

import { posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { ContainerRuntime } from '@deepseek-ai/dsh-container'
import type {
  ContainerCommandResult,
  ContainerExecOptions,
  ContainerPtyOptions,
  ContainerPtySession,
} from '@deepseek-ai/dsh-container'
import { SANDBOX_WORKDIR_ENV, requireTenant, requireUser, sandboxSessionDir } from '@deepseek-ai/dsh-tenant'
import type { Tenant } from '@deepseek-ai/dsh-tenant'
import { cliRunner, execToolCommand, openContainerPty, ptyRunner } from '@deepseek-ai/dsh-container-transport'
import type {
  ContainerCliRunner,
  ContainerPtyRunner,
  ContainerSessionExec,
  ToolExecClient,
  ToolExecRequest,
} from '@deepseek-ai/dsh-container-transport'
import {
  assertQuantity,
  buildSandboxPod,
  DEFAULT_SANDBOX_READINESS_PROBE,
  MANAGED_LABEL,
  sandboxPodName,
  sandboxResources,
  TOOL_EXEC_IDLE_ENV,
  TOOL_EXEC_MAX_OUTPUT_ENV,
} from './pod-spec.ts'
import {
  CLI_TIMEOUT,
  CLUSTER_NAMESPACES,
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_READY_POLL_MS,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_SANDBOX_CACHE_TTL_MS,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_STATUS_POLL_MS,
  DEFAULT_TOOL_EXEC_IMAGE_PATH,
  DEFAULT_TRANSPORT_TIMEOUT_MS,
  DEFAULT_WORK_DIR,
  READY_TIMEOUT,
  SANDBOX_MPLCONFIG_DIR,
  START_TIMEOUT,
  TRANSPORT_TIMEOUT,
} from './config.ts'
import type { AssetMount, Config, PythonSandboxEnv, SandboxLeasePort } from './config.ts'
import { assetKey, isWithin, sandboxMounts } from './mounts.ts'
import { terminalPhases, describeStatus, parsePodStatus } from './status.ts'
import type { SandboxStatus } from './status.ts'
/** 查读一个已缓存沙箱句柄的过程与结果，供内部缓存使用。 */
interface CachedSandbox {
  /** 这次解析面对的 Pod 名；它由 (租户, 用户) 唯一决定，用于释放时点名删除。 */
  podName: string
  /** 观测到的沙箱状态。 */
  status: SandboxStatus
  /** 这个句柄可以直接用到什么时候，单位毫秒（`Date.now()` 刻度）。 */
  expiresAt: number
}

/** 已认证的 tool-exec HTTP 客户端接缝；生产实现就是 `container-transport` 里的那个。 */
export type { ToolExecClient }

/**
 * 等待一个共享操作，`signal` 一 abort 就结束等待。
 *
 * 操作本身继续跑：promise 无法被打断，而一个 (租户, 用户) 的启动是与其他调用方共用的，
 * 所以这个 signal 只是让本次调用脱身，而不是取消别人的工作。同一个 signal 也会传到
 * 操作自己的取消路径上，因此被放弃的启动会很快 settle，不会留下 kubectl 子进程。
 *
 * 与 `container-docker` 里同名同义：两个 provider 的调用方脱离语义必须一致，
 * 而这段异步管道在两个包里都是同一份（jscpd 标记见下）。
 *
 * @param work - 要等待的操作。
 * @param signal - 结束这次等待的期限或取消。
 * @returns 操作的值；`signal` 先 abort 时抛出携带它 reason 的异常。
 */
/* jscpd:ignore-start -- deliberate mirror of container-docker's raceAbort: the two providers
   must detach callers from a shared start identically, and a shared home for it would put
   provider lifecycle plumbing into the transport seam. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const reason: unknown = signal.reason
      // 取消者没有义务给出 Error：非 Error 的 reason 只能字符串化后包一层，
      // 否则调用方拿到的是一个既读不出也说不出用途的东西。
      reject(reason instanceof Error
        ? reason
        : new Error(typeof reason === 'string' ? `container-k8s: the call was aborted: ${reason}` : 'container-k8s: the call was aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        // 共享操作自己的失败原样转交：在这里换成另一种错误，等于抹掉调用方唯一能读到的东西。
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}
/* jscpd:ignore-end */

/**
 * 把「沙箱为什么没答话」写成有人能用的说法。
 *
 * `String(new TypeError('fetch failed'))` 只有 `TypeError: fetch failed` 一句：它把
 * 「端口还没监听（ECONNREFUSED）」「握手中途被丢包（ETIMEDOUT）」「连上又被重置（ECONNRESET）」
 * 三种完全不同的现场压成同一个字符串，而处理方式截然不同。undici 把这几类 errno 挂在
 * `cause` 上，因此只要它在那里就带出来。
 * @param error - 最后一次探活失败的原因。
 * @returns 供人阅读的失败描述，形如 `TypeError: fetch failed (ECONNREFUSED)`。
 */
function describeAnswerFailure(error: unknown): string {
  const text = String(error)
  if (!(error instanceof Error) || error.cause === undefined) return text
  const cause: unknown = error.cause
  const code = typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code?: unknown }).code)
    : undefined
  if (code !== undefined && code !== 'undefined') return `${text} (${code})`
  return `${text} (cause: ${String(cause)})`
}

/**
 * Kubernetes 容器运行时（`ctx.containerRuntime`）。
 *
 * 每个 (租户, 用户) 一个裸 Pod。裸 Pod 没有控制器，因此不会有东西背着 host 把它重建；
 * host 会收养一个已存在、且记录的指纹仍与当前配置一致的 Pod，否则替换掉它。
 * 有了收养，重启 host 才便宜：否则每次重启都会丢掉所有已经热的沙箱。
 */
export class K8sContainerRuntime extends ContainerRuntime {
  /**
   * 插件 schema。必须挂在类上：Cordis 只从 `plugin.Config` 读它（`vendor/cordis/src/registry.ts`），
   * 对默认导出的类插件来说那就是这个静态成员。写成模块级的 `export const Config` 时，
   * 配置目录生成器认得它、运行时不认，默认值与 `z.natural().min(1)` 这类校验会静默失效。
   */
  static Config: z<Config> = z.object({
    namespace: z.string().description('Namespace the sandbox Pods are created in.'),
    image: z.string().description('Sandbox container image reference.'),
    kubectlBinary: z.string().default('kubectl'),
    // 沙箱归属租约：外部注入的端口对象（不可序列化，故用 any；缺省即单副本语义）。
    lease: z.any().default(undefined as unknown as SandboxLeasePort),
    // 本副本的宿主 Pod 名，作为租约 owner；缺省取 HOSTNAME。
    ownerPod: z.string(),
    // reconcile 周期（毫秒）；0 表示只在启动时跑一次。
    reconcileIntervalMs: z.natural().default(15_000),
    imagePullPolicy: z.string().default('IfNotPresent'),
    toolExecPort: z.natural().min(1).default(8642),
    workDir: z.string().default(DEFAULT_WORK_DIR),
    caseReadOnly: z.boolean().default(true),
    usersReadOnly: z.boolean().default(true),
    workspaceClaim: z.string(),
    claimRoot: z.string(),
    // 与 pythonEnv 同一写法：省略必须是 `undefined` 而不是 Schemastery 补出来的 `[]`。
    assetMounts: z.array(z.object({
      source: z.string(),
      claim: z.string(),
      subPath: z.string(),
    })).default(undefined as unknown as AssetMount[]),
    assetsClaim: z.string(),
    assetsRoot: z.string(),
    usersRoot: z.string(),
    systemRoot: z.string(),
    toolsRoot: z.string(),
    pythonRoot: z.string(),
    // 阻止 Schemastery 把省略掉的 pythonEnv 变成 `{}`（与 `tool-subagent` 的 agentOptions
    // 同一个理由与同一种写法）：空对象会让「给了 pythonEnv 就必须给 pythonRoot」这条检查
    // 对每个没配 Python 的部署都成立。`.default(undefined)` 在运行时就是「不补默认值」。
    pythonEnv: z.object({
      binDir: z.string(),
      virtualEnv: z.string(),
      sitePackages: z.string(),
    }).default(undefined as unknown as Required<PythonSandboxEnv>),
    toolExecImagePath: z.string().default(DEFAULT_TOOL_EXEC_IMAGE_PATH),
    command: z.array(z.string()).default(['node', 'entry.mjs']),
    env: z.dict(z.string()).default({}),
    cliTimeoutMs: z.natural().min(1).default(DEFAULT_CLI_TIMEOUT_MS),
    startTimeoutMs: z.natural().min(1).default(DEFAULT_START_TIMEOUT_MS),
    statusPollMs: z.natural().min(1).default(DEFAULT_STATUS_POLL_MS),
    readyTimeoutMs: z.natural().min(1).default(DEFAULT_READY_TIMEOUT_MS),
    readyPollMs: z.natural().min(1).default(DEFAULT_READY_POLL_MS),
    // 就绪探针时序（秒）：每一项都有包内默认值，站点只需写想改的那几项。
    // 它写进 pod spec，因而也进指纹：改了它就等于换了沙箱形态，运行中的旧 Pod 会被替换，
    // 否则「配置已改」与「实际在跑」会长期不一致而没人发现。
    readinessProbe: z.object({
      initialDelaySeconds: z.natural().min(0).default(DEFAULT_SANDBOX_READINESS_PROBE.initialDelaySeconds),
      periodSeconds: z.natural().min(1).default(DEFAULT_SANDBOX_READINESS_PROBE.periodSeconds),
      timeoutSeconds: z.natural().min(1).default(DEFAULT_SANDBOX_READINESS_PROBE.timeoutSeconds),
      failureThreshold: z.natural().min(1).default(DEFAULT_SANDBOX_READINESS_PROBE.failureThreshold),
    }).default(DEFAULT_SANDBOX_READINESS_PROBE),
    transportTimeoutMs: z.natural().min(1).default(DEFAULT_TRANSPORT_TIMEOUT_MS),
    sandboxCacheTtlMs: z.natural().min(1).default(DEFAULT_SANDBOX_CACHE_TTL_MS),
    idleTimeoutMs: z.natural().min(1),
    maxOutputBytes: z.natural().min(1).default(DEFAULT_MAX_OUTPUT_BYTES),
    memoryLimit: z.string(),
    cpuLimit: z.natural().min(1),
    // 沙箱 Pod 的调度约束：默认一个都不写，于是集群的污点与调度策略照常生效。
    // 三处都显式 `.default(undefined)`，理由与上面的 pythonEnv 相同：Schemastery 会把省略掉的
    // 对象/数组补成 `{}` / `[]`，那样会给每个 Pod 写进一个空 nodeSelector 与空 affinity，
    // 而它们进 spec 指纹，会让「改配置」与「没改配置」两类部署互不认账。
    nodeSelector: z.dict(z.string()).default(undefined as unknown as Record<string, string>),
    tolerations: z.array(z.any()).default(undefined as unknown as Record<string, unknown>[]),
    affinity: z.any().default(undefined as unknown as Record<string, unknown>),
  })

  private readonly config: Config
  /** 本副本的宿主 Pod 名，作为沙箱租约的 owner。 */
  private readonly ownerPod!: string
  /** 沙箱归属租约；缺省退回单副本语义（`undefined` 表示未注入）。 */
  private readonly lease: SandboxLeasePort | undefined
  private readonly runner: ContainerCliRunner
  private readonly pty: ContainerPtyRunner
  private readonly client: ToolExecClient
  private readonly namespace: string
  private readonly image: string
  private readonly imagePullPolicy: string
  private readonly toolExecPort: number
  private readonly workDir: string
  private readonly toolExecImagePath: string
  private readonly command: readonly string[]
  private readonly cliTimeoutMs: number
  private readonly startTimeoutMs: number
  private readonly statusPollMs: number
  private readonly readyTimeoutMs: number
  private readonly readyPollMs: number
  private readonly transportTimeoutMs: number
  private readonly sandboxCacheTtlMs: number
  private readonly idleTimeoutMs: number | undefined
  private readonly maxOutputBytes: number
  private readonly memoryLimit: string | undefined
  private readonly cpuLimit: number | undefined
  /** 已解析的沙箱句柄，按 (租户, subject) 索引，在 `expiresAt` 之前有效。 */
  private readonly sandboxes = new Map<string, CachedSandbox>()
  /** 已经建好会话工作目录的 (租户, subject, 会话)；目录在 PVC 上，建过一次就够了。 */
  private readonly sessionDirs = new Set<string>()
  /** 正在进行的启动，让并发调用方共用一次而不是互相抢。 */
  private readonly starting = new Map<string, Promise<SandboxStatus>>()

  /**
   * @param ctx - 本 provider 注册其 effect 的 Cordis 上下文。
   * @param config - 已校验的插件配置。
   * @param runner - kubectl 调用的接缝；生产环境真的去拉起配置的那个二进制。
   * @param client - tool-exec HTTP 接缝；生产环境直接 `fetch` Pod 地址。
   * @param pty - 交互终端的接缝；生产环境把 kubectl 放进本地 PTY 里跑。
   */
  constructor(
    ctx: Context,
    config: Config,
    runner?: ContainerCliRunner,
    client?: ToolExecClient,
    pty?: ContainerPtyRunner,
  ) {
    super(ctx)
    const namespace = config.namespace
    if (!namespace) throw new Error('container-k8s: Config.namespace is required')
    if ((CLUSTER_NAMESPACES as readonly string[]).includes(namespace)) {
      throw new Error(`container-k8s: namespace '${namespace}' belongs to the cluster itself; sandbox Pods must be created in a namespace this deployment owns`)
    }
    if (!config.image) throw new Error('container-k8s: Config.image is required')
    // claim 模式是全有或全无的：只写一个字段就退回 hostPath，会把「本该任意节点可跑」的部署
    // 悄悄钉在节点目录上，而这件事只在沙箱起不来时才被发现。
    if ((config.workspaceClaim === undefined) !== (config.claimRoot === undefined)) {
      throw new Error('container-k8s: Config.workspaceClaim and Config.claimRoot must be set together or omitted together')
    }
    // 资产卷是「某个源改投影到另一块 claim」，hostPath 模式没有 claim 可投影：写在这里等于没写。
    const assetMounts = config.assetMounts ?? []
    if (assetMounts.length > 0 && config.claimRoot === undefined) {
      throw new Error('container-k8s: Config.assetMounts requires Config.workspaceClaim and Config.claimRoot')
    }
    for (const asset of assetMounts) {
      if (!posix.isAbsolute(asset.source)) {
        throw new Error(`container-k8s: Config.assetMounts source '${asset.source}' must be an absolute path`)
      }
      if (asset.claim.trim() === '') {
        throw new Error(`container-k8s: Config.assetMounts['${asset.source}'].claim is empty`)
      }
      // 绝对 subPath 会被 kubelet 当成另一条路径，`..` 会逃出 claim：两者都在同一次挂载里立刻失败。
      if (asset.subPath === '' || posix.isAbsolute(asset.subPath) || asset.subPath.split('/').includes('..')) {
        throw new Error(`container-k8s: Config.assetMounts['${asset.source}'].subPath must be a non-empty path inside that claim, got '${asset.subPath}'`)
      }
    }
    // 资产卷整块挂载同样要求 claim 模式，且两个字段成对：只写挂载点等于挂一块不存在的卷。
    const assetsClaim = config.assetsClaim
    const assetsRoot = config.assetsRoot
    if ((assetsClaim === undefined) !== (assetsRoot === undefined)) {
      throw new Error('container-k8s: Config.assetsClaim and Config.assetsRoot must be set together or omitted together')
    }
    const claimRoot = config.claimRoot
    if (assetsClaim !== undefined && assetsRoot !== undefined) {
      if (claimRoot === undefined) {
        throw new Error('container-k8s: Config.assetsRoot requires Config.workspaceClaim and Config.claimRoot')
      }
      if (assetsClaim.trim() === '') {
        throw new Error('container-k8s: Config.assetsClaim is empty')
      }
      if (!posix.isAbsolute(assetsRoot)) {
        throw new Error(`container-k8s: Config.assetsRoot '${assetsRoot}' must be an absolute path`)
      }
      // 资产卷挂在工作区 claim 里面时，删租户会连带删掉整卷：两者的挂载点必须互不包含。
      if (isWithin(claimRoot, assetsRoot) || isWithin(assetsRoot, claimRoot)) {
        throw new Error(
          `container-k8s: Config.assetsRoot '${assetsRoot}' and Config.claimRoot '${claimRoot}' must not contain each other`,
        )
      }
    }
    // 同一个源写两条时后一条会覆盖前一条，而两条看起来都生效了：直接拒绝。
    const assetSources = new Set(assetMounts.map(asset => assetKey(asset.source)))
    if (assetSources.size !== assetMounts.length) {
      throw new Error('container-k8s: Config.assetMounts names the same source more than once')
    }
    // 三个值描述的是被挂载的那份运行时：没有 pythonRoot 就没有挂载，写了也无处可指。
    if (config.pythonEnv !== undefined && config.pythonRoot === undefined) {
      throw new Error('container-k8s: Config.pythonEnv requires Config.pythonRoot: it describes the layout of the runtime mounted there')
    }
    // 内存上限写错时，apiserver 要到创建 Pod 才拒绝，且报错指向拼出来的 spec 而不是这一项；
    // 这个写法只看配置就能判定。
    if (config.memoryLimit !== undefined) assertQuantity('Config.memoryLimit', config.memoryLimit)
    this.config = config
    this.ownerPod = config.ownerPod ?? process.env.HOSTNAME ?? 'local'
    this.lease = config.lease
    this.namespace = namespace
    this.image = config.image
    this.imagePullPolicy = config.imagePullPolicy ?? 'IfNotPresent'
    this.toolExecPort = config.toolExecPort ?? 8642
    this.workDir = config.workDir ?? DEFAULT_WORK_DIR
    this.toolExecImagePath = config.toolExecImagePath ?? DEFAULT_TOOL_EXEC_IMAGE_PATH
    this.command = config.command ?? ['node', 'entry.mjs']
    this.cliTimeoutMs = config.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    this.startTimeoutMs = config.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    this.statusPollMs = config.statusPollMs ?? DEFAULT_STATUS_POLL_MS
    this.readyTimeoutMs = config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.readyPollMs = config.readyPollMs ?? DEFAULT_READY_POLL_MS
    this.transportTimeoutMs = config.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS
    this.sandboxCacheTtlMs = config.sandboxCacheTtlMs ?? DEFAULT_SANDBOX_CACHE_TTL_MS
    this.idleTimeoutMs = config.idleTimeoutMs
    this.maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.memoryLimit = config.memoryLimit
    this.cpuLimit = config.cpuLimit
    this.runner = runner ?? cliRunner(config.kubectlBinary ?? 'kubectl')
    this.pty = pty ?? ptyRunner(config.kubectlBinary ?? 'kubectl')
    this.client = client ?? { exec: execToolCommand }
    ctx.effect(() => {
      // 启动时收一次尸：沙箱自己的空闲 watchdog 退出后留下的终态 Pod，以及宿主非优雅退出时
      // 没来得及清理的那些，都不再属于任何人。只碰终态 Pod——Running/Pending 的可能是另一个
      // 副本正在用的沙箱，删它就是两个实例互相替换对方的工作。
      void this.reapTerminalSandboxes().catch(() => {
        // 收尸是尽力而为的清洁：失败与成功没有区别，下一次启动还会再收一次，
        // 而这里没有别的行为依赖它的结果。
      }).then(() => this.reconcileOnce().catch(() => {
        // 对账同样尽力而为：租约过期后下一个周期还会再来一次。
      }))
      // 周期对账：宿主被杀时留下的租约、被删掉的 Pod、以及无主的孤儿 Pod，
      // 都靠它把数据库与集群重新对齐。reconcileIntervalMs=0 表示只在启动时跑一次。
      const intervalMs = this.config.reconcileIntervalMs ?? 15_000
      const timer = intervalMs > 0 && this.lease !== undefined
        ? setInterval(() => {
          void this.reconcileOnce().catch(() => {})
        }, intervalMs)
        : undefined
      // 不让对账定时器把进程钉住（Node 里 unref 后不影响退出）。
      timer?.unref?.()
      return () => {
        if (timer !== undefined) clearInterval(timer)
        // 只清本进程的句柄，不删 Pod：裸 Pod 是所有服务同一 (租户, 用户) 的 host 实例共用的
        // 资源，一个实例退出就删掉它，等于拆掉另一个实例正在做的事。空闲回收由沙箱自己按
        // `idleTimeoutMs` 执行，终态的残骸由下一次启动的收尸清掉。
        this.sandboxes.clear()
      }
    }, 'container-k8s teardown')
  }

  /**
   * 在当前租户的沙箱里执行一条命令并捕获它的输出流。
   * @param command - 沙箱内的可执行文件。
   * @param args - 位置参数（这里从不做 shell 解释）。
   * @param opts - 可选的 stdin 输入、工作目录、环境变量与取消信号。
   * @returns 命令的退出码与捕获到的 stdout/stderr。
   * @throws 不在已认证请求上下文里时抛 `TenantError`，错误码 `NO_TENANT_IN_SCOPE`。
   */
  async exec(command: string, args: readonly string[], opts?: ContainerExecOptions): Promise<ContainerCommandResult> {
    const tenant = requireTenant()
    const subject = String(requireUser())
    const key = this.scopeKey(tenant.id, subject)
    /* jscpd:ignore-start -- 这一段与 container-docker/src/index.ts 的对应段落是同一套语义：
       两个 provider 都必须让调用方的取消只脱离本次调用，并把取消与这一轮传输期限融在一起。
       抽到共享位置会把 provider 生命周期塞进传输接缝，而那里只该有 CLI 与 HTTP 两个接缝。 */
    const req: ToolExecRequest = { argv: [command, ...args] }
    if (opts?.cwd !== undefined) req.cwd = opts.cwd
    if (opts?.env !== undefined) req.env = { ...opts.env }
    if (opts?.stdin !== undefined) req.stdin = opts.stdin
    // 会话工作目录盖过调用方给的工作目录：调用方手上的是它自己那台机器上的路径，
    // 而沙箱里的路径由挂载表决定。不带会话的 exec（探针、宿主自己的工具调用）保持原样。
    const sessionDir = sandboxSessionDir(opts?.env)
    if (sessionDir !== undefined) {
      req.cwd = sessionDir
      req.env = { ...(req.env ?? {}), [SANDBOX_WORKDIR_ENV]: sessionDir }
    }
    const status = await this.awaitSandbox(tenant, subject, opts?.signal)
    // 调用方的取消与这一轮自己的期限融在一起：tool-exec 服务可能不再作答，
    // 而没有期限的请求永远不会 settle。
    using transport = deadline(opts?.signal, this.transportTimeoutMs, TRANSPORT_TIMEOUT)
    /* jscpd:ignore-end */
    try {
      // 会话目录落在挂载进来的会话根上，所以它可能已经存在（同一个人的另一个沙箱、
      // 或上一次启动建的），也可能还没建：`mkdir -p` 对两种情况都对，而每个会话只跑一次。
      if (sessionDir !== undefined) await this.ensureSessionDir(status, key, sessionDir, transport.signal)
      return await this.runIn(this.toolExecBaseUrl(status), req, transport.signal)
    } catch (error: unknown) {
      // 沙箱没有保证的寿命：Pod 可能被驱逐、被另一个实例的空闲回收删掉，host 可能重启。
      // 缓存的地址那时就是死的，而之后每一次调用都会以同一种方式失败。
      // `client.exec` 只在传输或协议失败时 reject —— 命令自己的退出码是随结果回来的 ——
      // 所以一次 reject 意味着这个沙箱可能已经不在了：丢掉它并对新沙箱重跑同一条请求，
      // 而不是把一个「沙箱不可达」的错误抛给主体。
      if (opts?.signal?.aborted === true) throw error
      this.discard(key)
      if (timeoutOf(transport.signal, TRANSPORT_TIMEOUT) !== undefined) {
        // 到期不是传输失败：命令可能还在沙箱里跑，在这里重跑它会重复它的副作用。
        // 上面那次丢弃仍然让下一次调用落在一个新沙箱上。
        throw new Error(
          `container-k8s: the tool-exec server of tenant '${String(tenant.id)}' member '${subject}' did not answer within ${this.transportTimeoutMs}ms`,
        )
      }
      const fresh = await this.ensureSandbox(tenant, subject)
      return await this.runIn(this.toolExecBaseUrl(fresh), req, transport.signal)
    }
  }

  /**
   * 在当前租户的沙箱里开一个真正的交互终端。
   *
   * 走 `kubectl exec -i -t`：kubelet 因此让容器运行时给这条 exec 分配一个真正的
   * PTY，沙箱内的 `isatty` 为真、行编辑与交互式程序可用——这正是 tool-exec 的一次性
   * `POST /exec` 给不了的东西。kubectl 自己也需要一个终端（`-i -t` 在 stdin 是管道时
   * 的行为不可依赖），所以它跑在宿主分配出来的 PTY 里。
   *
   * 沙箱在开会话时就被钉住：会话发布之后调用方可能已经不在原来的请求上下文里，
   * 那时再按环境解析 (租户, 用户) 会落到别人的沙箱上。探针因此打在这一次捕获的地址上。
   *
   * @param options - 沙箱内的命令行、终端尺寸、保留输出上界与取消信号。
   * @returns 活着的交互会话。
   * @throws 不在已认证请求上下文里时抛 `TenantError`，错误码 `NO_TENANT_IN_SCOPE`；
   * 沙箱起不来、命令行没能在期限内接管终端时抛对应错误。
   */
  async openPty(options: ContainerPtyOptions): Promise<ContainerPtySession> {
    const tenant = requireTenant()
    const subject = String(requireUser())
    const status = await this.awaitSandbox(tenant, subject, options.signal)
    const baseUrl = this.toolExecBaseUrl(status)
    const exec: ContainerSessionExec = async (command, args, signal) => {
      // 探针同样是一次往返，所以和 `exec` 用同一条传输期限：沙箱不再作答时它必须失败，
      // 而不是把会话之后每一次探测都挂住。
      using transport = deadline(signal, this.transportTimeoutMs, TRANSPORT_TIMEOUT)
      return await this.runIn(baseUrl, { argv: [command, ...args] }, transport.signal)
    }
    const podName = sandboxPodName(String(tenant.id), subject)
    return await openContainerPty({
      argv: [
        '-n', this.namespace, 'exec', '-i', '-t', podName, '--',
        options.command, ...options.args ?? [],
      ],
      options,
      runner: this.pty,
      exec,
      roundTripTimeoutMs: this.transportTimeoutMs,
    })
  }

  /**
   * 采纳或新建的沙箱都要过这一关：就绪，且它的 tool-exec 服务答得上话。过不了就删掉它。
   *
   * 一个在自己的启动期限里没就绪、或就绪了却答不上话的沙箱，对任何实例都不可用：`ensureSandbox`
   * 只收养 Running/Pending，而收养之后同样要过这一关，所以留着它只会永久占住这个 (租户, 用户)——
   * 每一次重试都重新收养同一个坏掉的 Pod，而裸 Pod 没有控制器，谁也不会把它收走。
   * @param podName - 沙箱 Pod 名。
   * @param signal - 这次启动的期限。
   * @returns 就绪且服务可用的沙箱状态。
   * @throws 这个沙箱没能在期限内可用时；抛出前已经尝试删掉它。
   */
  private async confirmOrRelease(podName: string, signal: AbortSignal): Promise<SandboxStatus> {
    try {
      return await this.confirmSandbox(podName, signal)
    } catch (error: unknown) {
      await this.releasePod(podName).catch(() => {
        // 删不掉就留着：下一次使用还会收养它并在这里再到一次，抛出的仍是这一次的失败。
      })
      throw error
    }
  }

  /**
   * 一并 POST 一条命令并把结果收成容器运行时的返回类型。
   * @param baseUrl - 沙箱 tool-exec 服务的地址。
   * @param req - 参数向量与可选的 cwd/env/stdin。
   * @param signal - 这次往返的期限与取消。
   * @returns 命令的退出码与捕获到的 stdout/stderr。
   */
  private async runIn(baseUrl: string, req: ToolExecRequest, signal: AbortSignal): Promise<ContainerCommandResult> {
    const result = await this.client.exec(baseUrl, req, signal)
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      // 容器侧上界截断了某条流时把这件事带给调用方：只看到末尾一段的调用方不能把它当成全部输出。
      ...result.stdoutTruncated === true ? { stdoutTruncated: true } : {},
      ...result.stderrTruncated === true ? { stderrTruncated: true } : {},
    }
  }

  /**
   * 等该主体的沙箱，并让调用方的取消只影响这次调用。
   *
   * `ensureSandbox` 的 promise 是与同一主体的其他调用方共用的，所以取消只是让本次调用脱身，
   * 而不是取消别人正在等的启动。
   *
   * @param tenant - 当前租户。
   * @param subject - 已认证的 subject。
   * @param signal - 调用方的取消信号，若有。
   * @returns 该主体活着的沙箱状态。
   * @throws `signal` 已经 abort，或先于沙箱就绪 abort 时，抛出它的 reason。
   */
  private async awaitSandbox(tenant: Tenant, subject: string, signal: AbortSignal | undefined): Promise<SandboxStatus> {
    // 已经取消的调用不该去启动一个没人要的 Pod。
    signal?.throwIfAborted()
    const start = this.ensureSandbox(tenant, subject)
    if (signal === undefined) return await start
    return await raceAbort(start, signal)
  }

  /**
   * 沙箱内 tool-exec 服务的地址。
   * @param status - 观测到的沙箱状态。
   * @returns 该沙箱 tool-exec 服务的基地址。
   * @throws 沙箱还没有 Pod IP 时。
   */
  /**
   * 建出一个会话的工作目录，每个 (租户, 用户, 会话) 只建一次。
   *
   * 目录在挂载进来的案件成员工作区上，所以它可能已经存在：沙箱会被替换，而目录不会。
   * `mkdir -p` 对两种情况都对，因此这里不需要先看一眼它是否存在。
   * @param status - 要建目录的那个沙箱。
   * @param key - (租户, subject) 作用域键。
   * @param sessionDir - 会话工作目录在沙箱内的绝对路径。
   * @param signal - 这一轮传输的期限。
   */
  private async ensureSessionDir(status: SandboxStatus, key: string, sessionDir: string, signal: AbortSignal): Promise<void> {
    const seen = `${key} ${sessionDir}`
    if (this.sessionDirs.has(seen)) return
    await this.client.exec(this.toolExecBaseUrl(status), { argv: ['mkdir', '-p', sessionDir] }, signal)
    this.sessionDirs.add(seen)
  }

  private toolExecBaseUrl(status: SandboxStatus): string {
    if (!status.podIP) {
      throw new Error(`container-k8s: sandbox ${status.phase} without a Pod IP${status.detail ? `: ${status.detail}` : ''}`)
    }
    return `http://${status.podIP}:${this.toolExecPort}`
  }

  /** 一个 (租户, subject) 在内存里的键。 */
  private scopeKey(tenantId: Tenant['id'], subject: string): string {
    return `${tenantId}\u0000${subject}`
  }

  /**
   * 返回某个 (租户, 用户) 的运行中沙箱，必要时创建或替换它。
   *
   * 返回的 promise 一定会 settle：`startTimeoutMs` 给启动上界，两条 settle 路径都清掉
   * `starting` 里那一项，失败的启动也已经在 `startWithinDeadline` 里丢掉句柄。
   *
   * @param tenant - 当前租户记录；它的 `workspaceRoot` 决定沙箱的挂载。
   * @param subject - 已认证的 subject。
   * @returns 观测到的沙箱状态。
   */
  private ensureSandbox(tenant: Tenant, subject: string): Promise<SandboxStatus> {
    const key = this.scopeKey(tenant.id, subject)
    const cached = this.sandboxes.get(key)
    if (cached !== undefined && cached.expiresAt > Date.now() && cached.status.ready) return Promise.resolve(cached.status)
    const inFlight = this.starting.get(key)
    if (inFlight) return inFlight
    const podName = sandboxPodName(String(tenant.id), subject)
    const started = this.startWithinDeadline(key, tenant, subject, podName)
    this.starting.set(key, started)
    started.then(
      (status) => {
        this.sandboxes.set(key, { podName, status, expiresAt: Date.now() + this.sandboxCacheTtlMs })
        this.starting.delete(key)
      },
      () => {
        this.starting.delete(key)
      },
    )
    return started
  }

  /**
   * 在 `startTimeoutMs` 之内把一个沙箱启动（或收养）好，失败时不留下任何缓存。
   *
   * @param key - (租户, subject) 作用域键。
   * @param tenant - 当前租户记录。
   * @param subject - 已认证的 subject。
   * @param podName - 这个作用域的 Pod 名。
   * @returns 就绪、且 tool-exec 服务答得上话的沙箱状态。
   * @throws 超过 `startTimeoutMs` 时，或启动自身的失败。
   */
  private async startWithinDeadline(key: string, tenant: Tenant, subject: string, podName: string): Promise<SandboxStatus> {
    using d = deadline(undefined, this.startTimeoutMs, START_TIMEOUT)
    try {
      return await raceAbort(this.startSandbox(tenant, subject, d.signal), d.signal)
    } catch (error: unknown) {
      // 没跑完的启动不能给这个主体留下任何缓存：`starting` 里的那一项会把同一个永不 settle 的
      // promise 交给之后每一次 exec，而 `discard` 丢掉缓存的句柄、空闲计时器和那个 Pod。
      this.starting.delete(key)
      this.discard(key)
      const timeout = timeoutOf(d.signal, START_TIMEOUT)
      if (timeout === undefined) throw error
      // 超时那一刻 kubelet 报了哪条事件，是运维唯一能据以行动的线索（缺的节点目录就只出现在事件里），
      // 所以这里补读一次事件；它用自己的期限，因为启动期限此刻已经耗尽。
      const events = await this.readEvents(podName)
      throw new Error(
        `container-k8s: starting the sandbox of tenant '${String(tenant.id)}' member '${subject}' did not finish within ${timeout.timeoutMs}ms` +
          (events.length > 0 ? `; events: ${events.join(' | ')}` : ''),
      )
    }
  }

  /**
   * 从集群解析出一个沙箱，必要时创建或替换它，最后确认它真的在服务。
   * @param tenant - 当前租户记录。
   * @param subject - 已认证的 subject。
   * @param signal - 这次启动的期限，会传到每一条 kubectl 调用上。
   * @returns 就绪、且 tool-exec 服务答得上话的沙箱状态。
   */
  private async startSandbox(tenant: Tenant, subject: string, signal: AbortSignal): Promise<SandboxStatus> {
    const tenantId = String(tenant.id)
    const podName = sandboxPodName(tenantId, subject)
    const mounts = sandboxMounts(this.config, tenant, subject)
    const resources = sandboxResources(this.memoryLimit, this.cpuLimit)
    const { spec, fingerprint } = buildSandboxPod({
      namespace: this.namespace,
      image: this.image,
      imagePullPolicy: this.imagePullPolicy,
      podName,
      // 镜像 entrypoint 的契约是 `entry.mjs <port> [host]`（见 packages/tenant/container-docker/docker/entry.mjs）。
      // Pod 一旦写了 command 就不再使用镜像的 CMD，所以端口必须由这里显式传下去：
      // 不传，沙箱只会监听镜像 CMD 里的那个端口，而 provider 却按配置的 toolExecPort 去拨号。
      command: [...this.command, String(this.toolExecPort)],
      mounts,
      env: this.sandboxEnv(tenantId, subject),
      toolExecPort: this.toolExecPort,
      workDir: this.workDir,
      // 探针时序原样来自配置；省略项由 `buildSandboxPod` 侧解析成默认值。
      ...(this.config.readinessProbe !== undefined ? { readinessProbe: this.config.readinessProbe } : {}),
      ...(resources !== undefined ? { resources } : {}),
      // 调度约束原样来自配置：一项都没配时连 `scheduling` 都不给，
      // Pod spec 里就不会出现 tolerations / nodeSelector / affinity 任何一个键。
      ...(this.config.nodeSelector !== undefined ||
        this.config.tolerations !== undefined ||
        this.config.affinity !== undefined
        ? {
          scheduling: {
            ...(this.config.nodeSelector !== undefined ? { nodeSelector: this.config.nodeSelector } : {}),
            ...(this.config.tolerations !== undefined ? { tolerations: this.config.tolerations } : {}),
            ...(this.config.affinity !== undefined ? { affinity: this.config.affinity } : {}),
          },
        }
        : {}),
    })
    spec.metadata.annotations['dsh.dev/spec-fingerprint'] = fingerprint
    spec.metadata.annotations['dsh.dev/tenant'] = tenantId
    spec.metadata.annotations['dsh.dev/subject'] = subject

    const existing = await this.readStatus(podName, signal)
    if (existing.phase !== 'Missing') {
      // 沙箱由所有服务同一 (租户, 用户) 的 host 实例共享，不属于碰巧启动它的那一个实例。
      // 指纹不一致意味着这个沙箱不是按当前 spec 建的：滚动升级换了镜像、挂载或环境之后必然如此。
      // 拒绝服务会让升级瞬间把在跑的每个案件都变成"执行层不存在"，所以按当前 spec 重建，
      // 并把这个沙箱的来历与两边的指纹都记进日志——它丢掉的会话态只能从日志追。
      if (existing.fingerprint !== fingerprint) {
        if (!await this.claimForReplacement(podName, tenantId, subject, existing.phase)) {
          // 别的副本正持有这个沙箱：不替换它，按现状收养（生产上表现为「交给别人继续跑」）。
          this.ctx.logger.info(
            'container-k8s: keeping sandbox %s for tenant %s subject %s: another replica owns it (phase %s)',
            podName, tenantId, subject, existing.phase,
          )
          return await this.confirmOrRelease(podName, signal)
        }
        this.ctx.logger.warn(
          'container-k8s: replacing sandbox %s for tenant %s subject %s: it was created from a different spec (recorded %s, local %s)',
          podName, tenantId, subject, existing.fingerprint || '<none>', fingerprint,
        )
        await this.releasePod(podName, signal)
      }
      // Running 和 Pending 都算活着：直接收养。收养另一个实例还在启动的沙箱，
      // 才不会把一个实例的工作删掉另一个实例的手上；若这个沙箱最终不可用，
      // 下面的就绪等待会大声失败。
      else if (existing.phase === 'Running' || existing.phase === 'Pending') {
        // 收养另一个实例的沙箱时日志里留一行：宿主之后执行的每一条命令都落在它上面，
        // 而这条对应关系只存在于内存里（`sandboxes` 缓存），进程一换就查不到了。
        this.ctx.logger.info(
          'container-k8s: adopting sandbox %s for tenant %s subject %s (phase %s)',
          podName, tenantId, subject, existing.phase,
        )
        return await this.confirmOrRelease(podName, signal)
      }
      // 已经退出的沙箱不能复用；不等待直接替换，
      // 免得一个实例的启动被另一个实例的收尾拖住。
      // 一个沙箱的死因只出现在集群事件里（OOMKilled 是最常见的一种），而替换本身不报错，
      // 所以死因与阶段一起记下来：这是宿主日志里唯一能看出「上一个沙箱怎么没的」的地方。
      const events = await this.readEvents(podName)
      this.ctx.logger.warn(
        'container-k8s: replacing sandbox %s for tenant %s subject %s: it is in phase %s%s',
        podName, tenantId, subject, existing.phase,
        events.length > 0 ? `; events: ${events.join(' | ')}` : '',
      )
      await this.releasePod(podName, signal)
    }

    const created = await this.runKubectl(['create', '-f', '-'], JSON.stringify(spec), signal)
    // 两个实例可能同时通过上面的检查、同时发起创建。Kubernetes 会挑一个赢家；
    // 输的那个收养赢家创建出来的沙箱，而不是报一个调用方无能为力的失败。
    if (created.exitCode !== 0 && !/AlreadyExists/i.test(created.stderr)) {
      throw new Error(`container-k8s: could not create sandbox ${podName}: ${created.stderr.trim() || created.stdout.trim()}`)
    }
    // 沙箱是按需创建、又在别的组件里看不见的东西：留一行创建事实（含这一次生效的资源上界），
    // 事后查「它为什么被 OOM 杀掉」才有起点。输掉创建竞争的那个实例不是创建者，日志里也不该这么说。
    if (created.exitCode === 0) {
      this.ctx.logger.info(
        'container-k8s: created sandbox %s for tenant %s subject %s (image %s, %s)',
        podName, tenantId, subject, this.image,
        resources === undefined ? 'no resource limits' : `limits ${JSON.stringify(resources.limits)}`,
      )
    } else {
      this.ctx.logger.info(
        'container-k8s: lost the creation race for sandbox %s (tenant %s, subject %s); adopting the winner',
        podName, tenantId, subject,
      )
    }
    return await this.confirmOrRelease(podName, signal)
  }

  /**
   * 把一个沙箱确认到「可以执行命令」为止：先等 Pod 报告 Running 且 Ready，
   * 再等它内部的 tool-exec 服务答得上话。
   *
   * 第二步不是多余：Pod 的 Ready 只说明容器进程起来了，entrypoint 绑定端口是它自己的事，
   * 这段空档里第一条命令会撞上连接被拒。`container-docker` 的 `waitReady` 挡的是同一件事。
   * @param podName - 沙箱 Pod 名。
   * @param signal - 这次启动的期限。
   * @returns 就绪且服务可用的沙箱状态。
   * @throws Pod 进不了可运行状态时，或 tool-exec 服务在 `readyTimeoutMs` 内没作答时。
   */
  private async confirmSandbox(podName: string, signal: AbortSignal): Promise<SandboxStatus> {
    const status = await this.waitReady(podName, signal)
    if (!status.podIP) throw new Error(`container-k8s: sandbox ${podName} reports ready without a Pod IP`)
    const baseUrl = `http://${status.podIP}:${this.toolExecPort}`
    using d = deadline(signal, this.readyTimeoutMs, READY_TIMEOUT)
    let lastError: unknown
    while (!d.signal.aborted) {
      try {
        await this.client.exec(baseUrl, { argv: ['sh', '-c', 'true'] }, d.signal)
        return status
      } catch (error: unknown) {
        lastError = error
        await new Promise<void>(resolve => setTimeout(resolve, this.readyPollMs))
      }
    }
    // 先把期限耗尽的那个原因报出来，别把它记到就绪等待头上：一次到期只该有一个说法。
    if (timeoutOf(d.signal, READY_TIMEOUT) === undefined) {
      throw new Error(`container-k8s: starting sandbox '${podName}' stopped before its tool-exec server answered`)
    }
    throw new Error(
      `container-k8s: the tool-exec server of sandbox '${podName}' never answered within ${this.readyTimeoutMs}ms:`
      + ` ${describeAnswerFailure(lastError)}`,
    )
  }

  /**
   * 一个沙箱容器的环境变量：配置的显式变量、Python 三件套，以及平台自己知道的身份事实。
   *
   * 身份变量写在最后，因此部署配置里的同名项改不了它们：一个沙箱属于哪个案子与哪个人，
   * 只有平台知道，而不能由被注入者自己声明。
   * @param tenantId - 当前租户标识。
   * @param subject - 已认证的 subject。
   * @returns 交给 Pod spec 的环境变量。
   */
  private sandboxEnv(tenantId: string, subject: string): Record<string, string> {
    const env: Record<string, string> = { ...this.config.env }
    const python = this.config.pythonEnv
    // 每一项各自独立地跟着自己的字段走，与 container-docker 的「哪个标记在就设哪个变量」同一条规则。
    if (python?.binDir !== undefined) env.PATH = `${python.binDir}:${this.toolExecImagePath}`
    if (python?.virtualEnv !== undefined) env.VIRTUAL_ENV = python.virtualEnv
    if (python?.sitePackages !== undefined) env.PYTHONPATH = python.sitePackages
    // 默认的缓存位置在只读根上写不进去（见 SANDBOX_MPLCONFIG_DIR），这里补一个可写位置。
    // 它排在身份变量之前：缓存位置是部署可以改的，而身份是三件平台才知道的事实。
    if (env.MPLCONFIGDIR === undefined) env.MPLCONFIGDIR = SANDBOX_MPLCONFIG_DIR
    // 身份事实：沙箱里的命令（skill、挂载进来的工具）靠它们认领自己属于哪个案子与哪个人，
    // 而容器名、`/case` 目录名、Pod 名都是有损的把手，推不出这两件事。
    // 三个名字与 container-docker 注入的是同一组，两个后端给出的值也相同。
    env.DSH_CASE_ID = tenantId
    env.DSH_TENANT_ID = tenantId
    env.DSH_USER_ID = subject
    // 空闲预算交给沙箱自己执行：宿主看不见别的副本对它的使用，而每一个请求都要到达容器，
    // 所以「有没有人用」只有容器答得准。它排在这里的理由与身份变量相同：由平台给出。
    if (this.idleTimeoutMs !== undefined) env[TOOL_EXEC_IDLE_ENV] = String(this.idleTimeoutMs)
    // 输出上界同样由沙箱自己执行，理由比空闲更强：原始流是容器先攒满、宿主才轮得到加界的，
    // 上界不注入沙箱就等于没设——一条 `find /` 的输出能把沙箱撑死。它和空闲预算一样由平台给出，
    // 因此同样排在配置的环境变量之后。
    env[TOOL_EXEC_MAX_OUTPUT_ENV] = String(this.maxOutputBytes)
    return env
  }

  /**
   * 读取一个 Pod 的阶段、就绪状态、IP 与记录的指纹。
   * @param podName - 沙箱 Pod 名。
   * @param signal - 这次启动的期限。
   * @returns 观测到的状态；Pod 不存在时为 `Missing`。
   */
  private async readStatus(podName: string, signal?: AbortSignal): Promise<SandboxStatus> {
    const result = await this.runKubectl(['get', 'pod', podName, '-o', 'json'], undefined, signal)
    if (result.exitCode !== 0) {
      if (/NotFound/i.test(result.stderr)) return { phase: 'Missing', ready: false }
      throw new Error(`container-k8s: could not read sandbox ${podName}: ${result.stderr.trim()}`)
    }
    return parsePodStatus(result.stdout)
  }

  /**
   * 读取 Kubernetes 为一个沙箱记录的近期事件。
   *
   * `hostPath` 来源缺失的沙箱根本进不了 init 容器：kubelet 先一步拒掉这个卷，
   * 而这件事只体现在事件里，Pod 就停在 `Pending`。没有这些事件，这次失败在启动
   * 超时之前都只表现为「还在启动」，对运维来说完全看不出该去创建哪条路径。
   * @param podName - 沙箱 Pod 名。
   * @returns 每个事件一行，最近的排在最后。
   */
  private async readEvents(podName: string): Promise<string[]> {
    let result: ContainerCommandResult
    try {
      result = await this.runKubectl(['get', 'events', '--field-selector', `involvedObject.name=${podName}`, '-o', 'json'])
    } catch {
      // 事件只是给一次失败加一句说明，读不到它（kubectl 期限耗尽、apiserver 卡住）不能把真正的
      // 失败换成一个关于事件的错误：调用方手上已经有这次失败可以汇报了。
      return []
    }
    if (result.exitCode !== 0) return []
    try {
      const parsed = JSON.parse(result.stdout) as { items?: { reason?: string; message?: string; type?: string }[] }
      return (parsed.items ?? [])
        .filter(e => e.message)
        .map(e => `${e.type ?? 'Event'} ${e.reason ?? ''}: ${e.message}`.trim())
    } catch {
      // 事件列表解析失败同样只是少一句说明，理由同上面那个 catch。
      return []
    }
  }

  /**
   * 轮询到沙箱报告就绪为止。
   * @param podName - 沙箱 Pod 名。
   * @param signal - 这次启动的期限；到期就停止等待。
   * @returns 就绪状态。
   * @throws Pod 进入再也走不出来的阶段时，或启动期限已到。
   */
  private async waitReady(podName: string, signal: AbortSignal): Promise<SandboxStatus> {
    let last: SandboxStatus = { phase: 'Unknown', ready: false }
    while (!signal.aborted) {
      last = await this.readStatus(podName, signal)
      if (last.phase === 'Running' && last.ready && last.podIP) return last
      if (terminalPhases.has(last.phase)) break
      await new Promise(resolve => setTimeout(resolve, this.statusPollMs))
    }
    // 期限到点与阶段进死胡同是两种不同的失败，报出来的话要能分辨是去查集群还是去改配置。
    if (signal.aborted) {
      throw new Error(`container-k8s: sandbox ${podName} was still ${describeStatus(last)} when its start deadline expired`)
    }
    throw new Error(`container-k8s: sandbox ${podName} entered ${describeStatus(last)}, a phase it cannot leave without being replaced`)
  }

  /**
   * 丢掉一个主体缓存的沙箱，并删掉它的 Pod。exec 传输失败与启动失败两条路径都到这里：
   * 下一次 `ensureSandbox` 会重新解析一个。
   *
   * 空闲回收不在这里：一个沙箱有没有人用，只有沙箱自己看得见——每个请求都要到达容器，
   * 而宿主的缓存只是「我上次拿到的那个地址」，多副本部署下它看不见别的副本正在用的沙箱，
   * 按缓存计时就会删掉别人正在使唤的 Pod。沙箱各自按 `idleTimeoutMs` 自行退出
   * （见 container-docker 的 `tool-exec.ts` 空闲 watchdog），这里只负责丢句柄。
   * @param key - (租户, subject) 作用域键。
   */
  private discard(key: string): void {
    const cached = this.sandboxes.get(key)
    if (cached === undefined) return
    this.sandboxes.delete(key)
    void this.releasePod(cached.podName).catch(() => {
      // Pod 已经不在了，或 apiserver 此刻不可达。两种情况下一次 exec 的冷启动都会覆盖，
      // 这次失败没有别的用处。
    })
  }

  /**
   * 替换（删除+重建）一个沙箱前确认所有权。
   *
   * 终态 Pod 直接放行：它已经跑完，删掉它不会打断任何人的工作。运行中的 Pod 只有在
   * 「租约空闲/已过期」或「本来就是我持有」时才允许替换——否则另一个副本正在用它。
   * @param podName - 沙箱 Pod 名。
   * @param tenantId - 租户 ID。
   * @param subject - 主体 ID。
   * @param phase - 该 Pod 当前阶段。
   * @returns 是否允许替换。
   */
  private async claimForReplacement(
    podName: string, tenantId: string, subject: string, phase: string,
  ): Promise<boolean> {
    const lease = this.lease
    if (lease === undefined) return true
    if (phase === 'Succeeded' || phase === 'Failed') return true
    const key = { sandboxId: podName, tenantId, userId: subject }
    const claimed = await lease.claim(key, this.ownerPod)
    return claimed !== undefined
  }

  /**
   * 列出本 provider 管理的全部沙箱 Pod（reconcile 用）。
   * @returns Pod 名、阶段与注解里的租户/主体。
   */
  private async listManagedPods(): Promise<Array<{ name: string; phase: string; tenantId: string; subject: string }>> {
    const result = await this.runKubectl(['get', 'pods', '-l', `${MANAGED_LABEL}=true`, '-o', 'json'])
    if (result.exitCode !== 0) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      return []
    }
    const items = (parsed as { items?: Array<Record<string, unknown>> }).items ?? []
    return items.flatMap((item) => {
      const metadata = item.metadata as { name?: string; annotations?: Record<string, string> } | undefined
      const status = item.status as { phase?: string } | undefined
      const name = metadata?.name
      const tenantId = metadata?.annotations?.['dsh.dev/tenant']
      const subject = metadata?.annotations?.['dsh.dev/subject']
      if (name === undefined || tenantId === undefined || subject === undefined) return []
      return [{ name, phase: status?.phase ?? 'Unknown', tenantId, subject }]
    })
  }

  /**
   * 把「租约」与「集群里真实存在的 Pod」对齐一次。
   *
   * 以 k8s 为真相源，四个方向都覆盖：
   * 1. Pod 在、无租约/租约过期 → 抢租约收养（孤儿容器）；抢不到说明别人刚抢到，跳过；
   * 2. Pod 在、租约被别人持有且未过期 → 不碰（这就是"两个副本互抢"的根治）；
   * 3. Pod 已终态 → 删 Pod 再释放租约（不留"无租约残留 Pod"）；
   * 4. 有租约但 Pod 已不存在 → 释放租约（不让租约挂空）。
   * @returns 无；失败由调用方决定是否重试。
   */
  private async reconcileOnce(): Promise<void> {
    const lease = this.lease
    if (lease === undefined) return
    const pods = await this.listManagedPods()
    const allLeases = await lease.listAll()
    const byTenant = new Map<string, typeof pods>()
    for (const pod of pods) {
      const list = byTenant.get(pod.tenantId) ?? []
      list.push(pod)
      byTenant.set(pod.tenantId, list)
    }
    // 租户集合必须并上"只有租约、没有 Pod"的那些租户：否则它们的租约永久挂空。
    for (const record of allLeases) {
      if (!byTenant.has(record.tenantId)) byTenant.set(record.tenantId, [])
    }

    for (const [tenantId, tenantPods] of byTenant) {
      const leases = allLeases.filter(l => l.tenantId === tenantId)
      const byPod = new Map(leases.map(l => [l.sandboxId, l]))
      const podNames = new Set(tenantPods.map(p => p.name))

      for (const pod of tenantPods) {
        const key = { sandboxId: pod.name, tenantId, userId: pod.subject }
        const held = byPod.get(pod.name)
        const live = held !== undefined && Date.parse(held.expiresAt) > Date.now()

        if (pod.phase === 'Succeeded' || pod.phase === 'Failed') {
          await this.releasePod(pod.name)
          if (held !== undefined && held.ownerPod === this.ownerPod) {
            await lease.release(key, this.ownerPod, held.generation)
          }
          continue
        }
        if (live) continue
        const claimed = await lease.claim(key, this.ownerPod)
        if (claimed !== undefined) {
          this.ctx.logger.info(
            'container-k8s: adopted orphan sandbox %s for tenant %s subject %s (phase %s, generation %d)',
            pod.name, tenantId, pod.subject, pod.phase, claimed.generation,
          )
        }
      }

      // 拆分脑防护：先续约自己持有的那些。续约失败说明所有权已被别人拿走（我的租约过期后
      // 被接管），此刻必须立刻丢掉本地引用——继续按缓存往那个沙箱写，就是两个宿主同时操作它。
      for (const record of leases) {
        if (record.ownerPod !== this.ownerPod) continue
        if (Date.parse(record.expiresAt) <= Date.now()) continue
        const renewed = await lease.renew(
          { sandboxId: record.sandboxId, tenantId, userId: record.userId }, this.ownerPod, record.generation,
        )
        if (renewed) continue
        this.ctx.logger.warn(
          'container-k8s: lost lease on sandbox %s for tenant %s subject %s (generation %d): dropping local reference',
          record.sandboxId, tenantId, record.userId, record.generation,
        )
        for (const [key, cached] of this.sandboxes) {
          if (cached.podName === record.sandboxId) this.sandboxes.delete(key)
        }
      }

      // 有租约没 Pod：Pod 已被删或已退出，租约必须跟着消失，否则别的副本永远抢不到。
      for (const record of leases) {
        if (podNames.has(record.sandboxId)) continue
        if (record.ownerPod !== this.ownerPod) continue
        await lease.release(
          { sandboxId: record.sandboxId, tenantId, userId: record.userId },
          this.ownerPod, record.generation,
        )
      }
    }
  }

  /**
   * 收掉本 provider 标签下已经进入终态的沙箱 Pod：沙箱自己的空闲 watchdog 退出后留下的残骸，
   * 以及宿主非优雅退出时没来得及清理的那些。只碰终态阶段——Running/Pending 的 Pod 可能是
   * 另一个副本正在使用的沙箱，删它就是两个实例互相替换对方的工作。
   */
  private async reapTerminalSandboxes(): Promise<void> {
    // 标签与字段选择器合起来才是「本 provider 管、且已经走完」；缺失的 Pod 不算失败。
    for (const phase of ['Succeeded', 'Failed']) {
      const result = await this.runKubectl([
        'delete', 'pod', '-l', `${MANAGED_LABEL}=true`, '--field-selector', `status.phase=${phase}`,
        '--ignore-not-found', '--wait=false',
      ])
      // 收尸发生在上一次宿主进程结束之后，没有别的记录留下：说出删掉了哪些、停在哪个阶段，
      // 才知道一个沙箱是自己空闲退出（`Succeeded`）还是被节点杀掉（`Failed`）。
      const reaped = result.stdout.split('\n').filter(line => line.startsWith('pod '))
      if (reaped.length > 0) {
        this.ctx.logger.info(
          'container-k8s: reaped %d terminal sandbox pod(s) in phase %s: %s',
          reaped.length, phase, reaped.join(', '),
        )
      }
    }
  }

  /**
   * 删除一个沙箱 Pod。调用方不等待它消失：裸 Pod 没有控制器，下一次启动自己会重建它。
   * @param podName - 沙箱 Pod 名。
   * @param signal - 这次启动的期限，若在启动路径上调用。
   */
  private async releasePod(podName: string, signal?: AbortSignal): Promise<void> {
    await this.runKubectl(['delete', 'pod', podName, '--ignore-not-found', '--wait=false'], undefined, signal)
  }

  /**
   * 执行一条 `kubectl` 调用，带上命名空间与 `cliTimeoutMs` 的期限。
   *
   * 每条 kubectl 调用都走这里：kubectl 会一直阻塞到 apiserver 作答，只有期限能终止它，
   * 而没有期限的调用就是一次没有上界的等待。`container-docker` 的 `runCli` 是同一条规则。
   * @param args - `-n <命名空间>` 之后的参数。
   * @param stdin - 写给 `create -f -` 的清单文本。
   * @param signal - 外层启动期限，与这次调用自己的期限融在一起。
   * @returns 调用的退出码与捕获到的输出流。
   * @throws 调用超过 `cliTimeoutMs` 时，或外层期限已经耗尽时。
   */
  private async runKubectl(args: readonly string[], stdin?: string, signal?: AbortSignal): Promise<ContainerCommandResult> {
    const argv = ['-n', this.namespace, ...args]
    if (signal?.aborted === true) {
      throw new Error(`container-k8s: 'kubectl ${argv.join(' ')}' was not run: its deadline already expired`)
    }
    using d = deadline(signal, this.cliTimeoutMs, CLI_TIMEOUT)
    let result: ContainerCommandResult
    try {
      result = await this.runner.run(argv, { ...(stdin === undefined ? {} : { stdin }), signal: d.signal })
    } catch (error: unknown) {
      if (timeoutOf(d.signal, CLI_TIMEOUT) === undefined) throw error
      throw this.cliTimeoutError(argv)
    }
    // runner 把被期限杀掉的子进程报成退出码 0——被信号杀掉的过程没有自己的退出码——
    // 所以到点的期限才是这次调用没跑完的唯一证据。
    if (timeoutOf(d.signal, CLI_TIMEOUT) !== undefined) throw this.cliTimeoutError(argv)
    return result
  }

  /**
   * 一次超出期限的 CLI 调用对应的错误。
   * @param argv - 这次调用的完整参数向量。
   * @returns 说明这次调用没跑完的错误。
   */
  private cliTimeoutError(argv: readonly string[]): Error {
    return new Error(`container-k8s: 'kubectl ${argv.join(' ')}' did not finish within ${this.cliTimeoutMs}ms`)
  }
}


export { sandboxMounts, withLocalMountPoint } from './mounts.ts'
export { parsePodStatus } from './status.ts'
export type { AssetMount, Config, PythonSandboxEnv, SandboxLeaseKey, SandboxLeasePort, SandboxLeaseRecord } from './config.ts'
export type { SandboxStatus } from './status.ts'
export default K8sContainerRuntime
