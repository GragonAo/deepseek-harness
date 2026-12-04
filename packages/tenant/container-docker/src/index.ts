/**
 * Local Docker/Podman provider for the container-runtime capability seam
 * (`ctx.containerRuntime`). Starts one small tool-exec server container per
 * (tenant, user) — the case workspace bind-mounted at `/workspace`, the
 * case work directory at `/case`, the subject's per-session work directories
 * at `/sessions`, the subject's cross-case global directory
 * at `/global`, and tooling at `/tools` (read-only) — publishes its HTTP port
 * on a configurable host address, and runs commands by POSTing to that server (ip+host).
 * The container is started lazily on the subject's first tool call and never
 * pays a pre-warmed cold-start it could not honor (a per-user container has no
 * user to warm at boot); its stable name lets the next start adopt a running
 * same-name container left by a non-graceful host shutdown, and clear only a
 * stopped one. Every bind-mount source is checked on the host first, because
 * the container runtime creates a missing one as an empty directory instead of
 * failing. Idle containers exit by themselves after `idleTimeoutMs`: the
 * provider injects the budget and the container judges its own idleness, because
 * every request reaches the container while the host cache cannot see another
 * replica's use of the same sandbox. Discard and teardown therefore drop local
 * handles only, and the startup sweep collects exited containers — the host never
 * removes a running container. The provider likewise injects
 * `maxOutputBytes`, because the container holds a command's whole stream before
 * the host's subprocess capability can bound the result: the container keeps
 * draining past that bound, retains the tail of each stream, and marks the
 * stream as truncated. The execution world itself is stateless: everything a
 * tenant and user own lives on its mounts, never in the container. Every
 * container CLI invocation, the cold start as a whole, and each tool-exec round
 * trip carry their own deadline, so a wedged daemon or a tool-exec server that
 * stopped answering fails the call instead of leaving it pending — a pending
 * start would otherwise stop every later tool call for that subject until the
 * host process restarts.
 *
 * 本包与 `container-k8s` 是 `ctx.containerRuntime` 上的两个实现，因此沙箱内的事实逐条对齐：
 * 同一张挂载表（`/workspace`、`/case`、`<workspaceRoot>/skills`、`/sessions`、`/global`、
 * `systemRoot` 同路径、`/tools`、`pythonRoot` 同路径）、同一套 Python 三件套
 * （`PATH` 前置、`VIRTUAL_ENV`、`PYTHONPATH`）、同一组身份变量
 * （`DSH_CASE_ID`/`DSH_TENANT_ID`/`DSH_USER_ID`）、同一条 `/tools` 来源规则
 * （租户记录优先，缺省回落配置），以及同名同义的 `idleTimeoutMs`（空闲回收）、
 * `maxOutputBytes`（容器内的原始流上界）、`sandboxCacheTtlMs`（句柄缓存 TTL）、
 * `cliTimeoutMs`、`startTimeoutMs`、`transportTimeoutMs`。
 * 两边只在「事实从哪里来」上不同：容器在宿主上，Pod 在集群里。
 * @module @deepseek-ai/dsh-container-docker
 */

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
import { SANDBOX_CASE_MOUNT, SANDBOX_SESSIONS_MOUNT, SANDBOX_WORKDIR_ENV, SANDBOX_WORKSPACE_MOUNT, TENANT_SESSIONS_DIR_NAME, TENANT_SKILL_DIR_NAME, TENANT_USERS_DIR_NAME, TENANT_WORK_DIR_NAME, requireTenant, requireUser, sandboxSessionDir, tenantPartitionName, userPartitionName } from '@deepseek-ai/dsh-tenant'
import type { Tenant, UserId } from '@deepseek-ai/dsh-tenant'
import { openContainerPty, ptyRunner } from '@deepseek-ai/dsh-container-transport'
import type { ContainerPtyRunner, ContainerSessionExec } from '@deepseek-ai/dsh-container-transport'
import { cliRunner } from './runner.ts'
import type { DockerRunner } from './runner.ts'
import { hostPathProbe, resolvePythonEnvironment } from './python-env.ts'
import type { HostPathProbe, PythonEnvironment } from './python-env.ts'
import { execToolCommand } from './tool-exec.ts'
import type { ToolExecRequest, ToolExecResult } from './tool-exec.ts'

export { cliRunner } from './runner.ts'
export type { DockerRunner } from './runner.ts'
export { execToolCommand, listenToolExecServer } from './tool-exec.ts'
export type { ListeningToolExecServer, ToolExecRequest, ToolExecResult } from './tool-exec.ts'
import { missingMountMessage, mountArgument } from './mounts.ts'
import type { MountSource } from './mounts.ts'
import {
  CLI_TIMEOUT,
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_DATA_READ_ONLY,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_READY_POLL_MS,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_SANDBOX_CACHE_TTL_MS,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_TOOL_EXEC_IMAGE_PATH,
  DEFAULT_TRANSPORT_TIMEOUT_MS,
  MANAGED_LABEL,
  READY_TIMEOUT,
  START_TIMEOUT,
  TOOL_EXEC_IDLE_ENV,
  TOOL_EXEC_MAX_OUTPUT_ENV,
  TRANSPORT_TIMEOUT,
} from './config.ts'
import type { Config } from './config.ts'
/**
 * Tool-exec HTTP client seam (production: `fetch` to the published loopback
 * port; tests inject a recorder).
 */
export interface ToolExecClient {
  /**
   * POST one command to the tenant's tool-exec server.
   * @param baseUrl - the server's loopback address with port.
   * @param req - the argument vector and optional stdin/env/cwd.
   * @param signal - the caller's fused deadline and cancellation, forwarded to the
   *   HTTP request; omit only when the caller has no bound of its own.
   * @returns the exit code and captured stdout/stderr.
   */
  exec(baseUrl: string, req: ToolExecRequest, signal?: AbortSignal): Promise<ToolExecResult>
}

/** Live address of one (tenant, user)'s tool-exec server within its container. */
interface TenantRuntime {
  name: string
  port: number
  /**
   * 这个句柄可以直接用到什么时候，单位毫秒（`Date.now()` 刻度）。到期后
   * {@link DockerContainerRuntime.ensure} 先用一次 `docker port` 向运行时确认它。
   */
  expiresAt: number
}
const PUBLISHED_PORT = /(?:\d+\.\d+\.\d+\.\d+|\[?::\]?):(\d+)/
function parsePublishedPort(stdout: string): number | undefined {
  const match = PUBLISHED_PORT.exec(stdout)
  return match?.[1] === undefined ? undefined : Number(match[1])
}
/**
 * Await one operation, ending the wait as soon as `signal` aborts.
 *
 * The operation keeps running: a promise cannot be interrupted, and a start
 * cached for a (tenant, user) is shared with callers that did not cancel, so the
 * signal detaches this caller instead of cancelling their work. The same signal
 * reaches the operation's own cancellation path, so the abandoned work settles
 * promptly rather than leaving a CLI child behind.
 *
 * @param work - the operation to await.
 * @param signal - the deadline or cancellation that ends the wait.
 * @returns the operation's value, or a rejection carrying `signal`'s reason.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const reason: unknown = signal.reason
      // 取消者没有义务给出 Error：非 Error 的 reason 只能字符串化后包一层，
      // 否则调用方拿到的是一个既读不出也说不出用途的东西。
      reject(reason instanceof Error
        ? reason
        : new Error(typeof reason === 'string' ? `container-docker: the call was aborted: ${reason}` : 'container-docker: the call was aborted'))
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
/** Local Docker/Podman container runtime registered as `ctx.containerRuntime`. */
export class DockerContainerRuntime extends ContainerRuntime {
  static Config: z<Config> = z.object({
    runtime: z.union(['docker', 'podman'] as const).default('docker'),
    network: z.string().default('bridge'),
    toolExecImage: z.string().default('dsh-tool-exec:latest'),
    toolExecPort: z.natural().min(1).default(8642),
    publishHost: z.string().default('127.0.0.1'),
    connectHost: z.string().default('127.0.0.1'),
    usersRoot: z.string(),
    caseReadOnly: z.boolean().default(DEFAULT_DATA_READ_ONLY),
    usersReadOnly: z.boolean().default(DEFAULT_DATA_READ_ONLY),
    systemRoot: z.string(),
    pythonRoot: z.string(),
    toolsRoot: z.string(),
    toolExecImagePath: z.string().default(DEFAULT_TOOL_EXEC_IMAGE_PATH),
    idleTimeoutMs: z.natural().min(1),
    maxOutputBytes: z.natural().min(1).default(DEFAULT_MAX_OUTPUT_BYTES),
    sandboxCacheTtlMs: z.natural().min(1).default(DEFAULT_SANDBOX_CACHE_TTL_MS),
    cliTimeoutMs: z.natural().min(1).default(DEFAULT_CLI_TIMEOUT_MS),
    startTimeoutMs: z.natural().min(1).default(DEFAULT_START_TIMEOUT_MS),
    transportTimeoutMs: z.natural().min(1).default(DEFAULT_TRANSPORT_TIMEOUT_MS),
    readyTimeoutMs: z.natural().min(1).default(DEFAULT_READY_TIMEOUT_MS),
    readyPollMs: z.natural().min(1).default(DEFAULT_READY_POLL_MS),
    memoryLimit: z.string(),
    cpuLimit: z.natural().min(1),
  })

  private readonly runner: DockerRunner
  private readonly pty: ContainerPtyRunner
  private readonly client: ToolExecClient
  private readonly probe: HostPathProbe
  private readonly runtimeName: string
  private readonly network: string
  private readonly toolExecImage: string
  private readonly toolExecPort: number
  private readonly publishHost: string
  private readonly connectHost: string
  private readonly usersRoot: string | undefined
  private readonly caseReadOnly: boolean
  private readonly usersReadOnly: boolean
  private readonly systemRoot: string | undefined
  private readonly toolsRoot: string | undefined
  private readonly pythonEnv: PythonEnvironment | undefined
  private readonly toolExecImagePath: string
  private readonly idleTimeoutMs: number | undefined
  private readonly maxOutputBytes: number
  private readonly sandboxCacheTtlMs: number
  private readonly cliTimeoutMs: number
  private readonly startTimeoutMs: number
  private readonly transportTimeoutMs: number
  private readonly readyTimeoutMs: number
  private readonly readyPollMs: number
  private readonly memoryLimit: string | undefined
  private readonly cpuLimit: number | undefined
  private readonly tenants = new Map<string, TenantRuntime>()
  private readonly starting = new Map<string, Promise<TenantRuntime>>()
  /** Session work directories already created, by (tenant, subject, session): the directory lives on the mount, not in the container. */
  private readonly sessionDirs = new Set<string>()

  /**
   * @param ctx - the Cordis context this provider registers its effects on.
   * @param config - the validated plugin configuration.
   * @param runner - container CLI seam; production spawns the configured binary.
   * @param client - tool-exec HTTP seam; production posts to the published port.
   * @param probe - host filesystem reads, for the mounted Python environment and
   *   for the bind-mount sources of every start; production reads the host.
   * @param pty - interactive-terminal seam; production runs the container CLI on
   *   a terminal the host allocates.
   */
  constructor(
    ctx: Context,
    config: Config,
    runner?: DockerRunner,
    client?: ToolExecClient,
    probe: HostPathProbe = hostPathProbe,
    pty?: ContainerPtyRunner,
  ) {
    super(ctx)
    this.runtimeName = config.runtime ?? 'docker'
    this.runner = runner ?? cliRunner(this.runtimeName)
    this.pty = pty ?? ptyRunner(this.runtimeName)
    this.probe = probe
    this.client = client ?? { exec: execToolCommand }
    this.network = config.network ?? 'bridge'
    this.toolExecImage = config.toolExecImage ?? 'dsh-tool-exec:latest'
    this.toolExecPort = config.toolExecPort ?? 8642
    this.publishHost = config.publishHost ?? '127.0.0.1'
    this.connectHost = config.connectHost ?? '127.0.0.1'
    this.usersRoot = config.usersRoot
    this.caseReadOnly = config.caseReadOnly ?? DEFAULT_DATA_READ_ONLY
    this.usersReadOnly = config.usersReadOnly ?? DEFAULT_DATA_READ_ONLY
    this.systemRoot = config.systemRoot
    this.toolsRoot = config.toolsRoot
    // Probed once, on the host: the environment's layout fixes the container's
    // start arguments for its lifetime. Packages installed into that directory
    // reach the next sandbox, but creating its bin/pyvenv.cfg/lib after boot
    // needs a restart.
    this.pythonEnv = config.pythonRoot === undefined
      ? undefined
      : resolvePythonEnvironment(config.pythonRoot, probe)
    this.toolExecImagePath = config.toolExecImagePath ?? DEFAULT_TOOL_EXEC_IMAGE_PATH
    this.idleTimeoutMs = config.idleTimeoutMs
    this.maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.sandboxCacheTtlMs = config.sandboxCacheTtlMs ?? DEFAULT_SANDBOX_CACHE_TTL_MS
    this.cliTimeoutMs = config.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    this.startTimeoutMs = config.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    this.transportTimeoutMs = config.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS
    this.readyTimeoutMs = config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.readyPollMs = config.readyPollMs ?? DEFAULT_READY_POLL_MS
    this.memoryLimit = config.memoryLimit
    this.cpuLimit = config.cpuLimit
    ctx.effect(() => {
      // 启动时收一次尸：容器自己的空闲 watchdog 退出后留下的终态容器，以及宿主非优雅退出
      // 时没来得及清掉的那些，都不再属于任何人。只碰已退出的容器——正在运行的可能是另一个
      // 副本正在用的沙箱，删它就是两个实例互相替换对方的工作。
      void this.reapTerminalContainers().catch(() => {
        // 收尸是尽力而为的清洁：失败与成功没有区别，下一次启动还会再收一次，
        // 而这里没有别的行为依赖它的结果。
      })
      return async () => {
        // 只清本进程的句柄，不删容器：容器是同一 daemon 上所有服务该 (租户, 用户) 的宿主副本
        // 共用的资源，一个副本退出就删掉它，等于拆掉另一个副本正在做的事。空闲回收由容器自己
        // 按 `idleTimeoutMs` 执行，已退出的残骸由下一次启动的收尸清掉。
        // 先等进行中的启动收尾，免得它们在清空之后又写回一个句柄。
        await Promise.allSettled([...this.starting.values()])
        this.tenants.clear()
      }
    }, 'container-docker teardown')
  }

  async exec(
    command: string,
    args: readonly string[],
    opts?: ContainerExecOptions,
  ): Promise<ContainerCommandResult> {
    const tenant = requireTenant()
    const user = requireUser()
    const key = this.scopeKey(tenant.id, user)
    /* jscpd:ignore-start -- 这一段与 container-k8s/src/index.ts 的对应段落是同一套语义：
       两个 provider 都必须让调用方的取消只脱离本次调用，并把取消与这一轮传输期限融在一起。
       抽到共享位置会把 provider 生命周期塞进传输接缝，而那里只该有 CLI 与 HTTP 两个接缝。 */
    // The start blocks in the container CLI, so the caller's cancellation is
    // honored here as well: a cancelled call must not wait out a start it no
    // longer wants.
    const runtime = await this.awaitStart(key, tenant, user, opts?.signal)
    const req: ToolExecRequest = { argv: [command, ...args] }
    if (opts?.cwd !== undefined) req.cwd = opts.cwd
    if (opts?.env !== undefined) req.env = { ...opts.env }
    if (opts?.stdin !== undefined) req.stdin = opts.stdin
    // The session work directory overrides the caller's own working directory: the
    // caller holds a path on its own machine, while the path inside the sandbox is
    // decided by the mount table. An exec with no session (a probe, a host tool call)
    // keeps whatever the caller asked for.
    const sessionDir = sandboxSessionDir(opts?.env)
    if (sessionDir !== undefined) {
      req.cwd = sessionDir
      req.env = { ...(req.env ?? {}), [SANDBOX_WORKDIR_ENV]: sessionDir }
    }
    // Caller cancellation and this round trip's own deadline are fused: the
    // tool-exec server can stop answering, and a request with no deadline never
    // settles.
    using transport = deadline(opts?.signal, this.transportTimeoutMs, TRANSPORT_TIMEOUT)
    /* jscpd:ignore-end */
    try {
      // The session directory lives on the mounted session root, so it may already
      // exist (another sandbox of the same subject, or a previous start) or not exist
      // yet: `mkdir -p` is right either way, and each session runs it once.
      if (sessionDir !== undefined) await this.ensureSessionDir(runtime.port, key, sessionDir, transport.signal)
      return await this.client.exec(this.toolExecBaseUrl(runtime.port), req, transport.signal)
    } catch (error: unknown) {
      // A sandbox has no guaranteed lifetime: the host may restart, an operator may
      // remove the container, the subject may be OOM-killed. The cached address is
      // then dead and every later call fails the same way until the host restarts.
      // `client.exec` rejects only on a transport or protocol failure — a command's
      // own exit status travels in the result — so a rejection means the sandbox may
      // be gone. Discard the handle and run the same request once against a re-resolved
      // sandbox (a running one is adopted) instead of surfacing an unreachable-container
      // error to the subject.
      if (opts?.signal?.aborted === true) throw error
      this.discard(key)
      if (timeoutOf(transport.signal, TRANSPORT_TIMEOUT) !== undefined) {
        // An expired deadline is not a transport failure: the command may still
        // be running inside the container, so repeating it here would repeat its
        // side effects. The discard above still leaves the next call to re-resolve
        // the sandbox.
        throw new Error(
          `container-docker: the tool-exec server of '${runtime.name}' did not answer within ${this.transportTimeoutMs}ms`,
        )
      }
      const fresh = await this.ensure(key, tenant, user)
      return await this.client.exec(this.toolExecBaseUrl(fresh.port), req, transport.signal)
    }
  }

  /**
   * Open an interactive terminal inside the ambient tenant's sandbox.
   *
   * `docker exec -i -t` makes the daemon allocate a real PTY in the container,
   * so `isatty` is true and line editing and interactive programs work — what
   * the one-shot `POST /exec` cannot give. The container CLI itself needs a
   * terminal for `-i -t` (it refuses to start when its own stdin is a pipe), so
   * it runs on one the host allocates.
   *
   * The sandbox is pinned here rather than re-resolved per probe: after this
   * session is published its caller may no longer be inside the request that
   * opened it, and resolving (tenant, user) from the ambient scope then would
   * reach another subject's container.
   *
   * @param options - command line inside the sandbox, terminal size, retained
   *   output bound, and cancellation.
   * @returns the live session.
   * @throws `TenantError` code `NO_TENANT_IN_SCOPE` outside an authenticated
   * request, and the provider's own failure when the container cannot be
   * started or the command never took over its terminal.
   */
  async openPty(options: ContainerPtyOptions): Promise<ContainerPtySession> {
    const tenant = requireTenant()
    const user = requireUser()
    const key = this.scopeKey(tenant.id, user)
    const runtime = await this.awaitStart(key, tenant, user, options.signal)
    const port = runtime.port
    const exec: ContainerSessionExec = async (command, args, signal) => {
      // A probe is a round trip like any other, so it carries the same
      // transport deadline: a tool-exec server that stopped answering must fail
      // the probe instead of leaving every later one pending.
      using transport = deadline(signal, this.transportTimeoutMs, TRANSPORT_TIMEOUT)
      return await this.client.exec(this.toolExecBaseUrl(port), { argv: [command, ...args] }, transport.signal)
    }
    return await openContainerPty({
      argv: ['exec', '-i', '-t', runtime.name, options.command, ...options.args ?? []],
      options,
      runner: this.pty,
      exec,
      roundTripTimeoutMs: this.transportTimeoutMs,
    })
  }

  /**
   * Await the subject's sandbox, honoring the caller's cancellation.
   *
   * `ensure`'s promise is shared with every other caller for the same subject, so
   * cancellation detaches this caller instead of cancelling a start they are
   * waiting on.
   *
   * @param key - the (tenant, user) scope key.
   * @param tenant - the ambient tenant.
   * @param user - the ambient user.
   * @param signal - the caller's cancellation, if any.
   * @returns the subject's live sandbox.
   * @throws the caller's abort reason when `signal` is already aborted or aborts first.
   */
  private async awaitStart(
    key: string,
    tenant: Tenant,
    user: UserId,
    signal: AbortSignal | undefined,
  ): Promise<TenantRuntime> {
    // An already-cancelled call must not start a container nobody will use.
    signal?.throwIfAborted()
    const start = this.ensure(key, tenant, user)
    if (signal === undefined) return await start
    return await raceAbort(start, signal)
  }

  /** The tool-exec server's address as the harness reaches it. */
  /**
   * Create one session's work directory, once per (tenant, subject, session).
   *
   * The directory lives on the mounted case workspace, so it may already exist: sandboxes
   * are replaced, directories are not. `mkdir -p` covers both cases, which is why this
   * never looks first.
   * @param port - The tool-exec port of the sandbox to create the directory in.
   * @param key - The (tenant, subject) scope key.
   * @param sessionDir - Absolute path of the session work directory inside the sandbox.
   * @param signal - This round trip's deadline.
   */
  private async ensureSessionDir(port: number, key: string, sessionDir: string, signal: AbortSignal): Promise<void> {
    const seen = `${key} ${sessionDir}`
    if (this.sessionDirs.has(seen)) return
    await this.client.exec(this.toolExecBaseUrl(port), { argv: ['mkdir', '-p', sessionDir] }, signal)
    this.sessionDirs.add(seen)
  }

  private toolExecBaseUrl(port: number): string {
    return `http://${this.connectHost}:${String(port)}`
  }

  private networkFor(tenant: Tenant): string {
    return tenant.network === 'none' ? 'none' : this.network
  }

  /** The in-memory key separating one subject's container within a tenant. */
  private scopeKey(tenantId: Tenant['id'], user: UserId): string {
    return `${tenantId}\u0000${user}`
  }

  /**
   * 解析该主体的沙箱：缓存仍有效就直接用，过期就先确认一次，没有才冷启动。
   *
   * 返回的 promise 一定会 settle：`startTimeoutMs` 给启动上界，两条 settle 路径都清掉
   * `starting` 里那一项。留下的 pending 项会把同一个永不 settle 的 promise
   * 交给这个 (租户, 用户) 之后每一次 exec。
   *
   * @param key - (租户, 用户) 作用域键。
   * @param tenant - 当前租户。
   * @param user - 当前用户。
   * @returns 该主体活着的沙箱。
   */
  private ensure(key: string, tenant: Tenant, user: UserId): Promise<TenantRuntime> {
    const cached = this.tenants.get(key)
    if (cached !== undefined && cached.expiresAt > Date.now()) return Promise.resolve(cached)
    const pending = this.starting.get(key)
    if (pending !== undefined) return pending
    const start = cached === undefined
      ? this.startWithinDeadline(key, tenant, user)
      : this.reconfirm(key, cached, tenant, user)
    this.starting.set(key, start)
    start.then(
      (runtime) => {
        this.tenants.set(key, runtime)
        this.starting.delete(key)
      },
      () => {
        this.starting.delete(key)
      },
    )
    return start
  }

  /**
   * 句柄过了 `sandboxCacheTtlMs` 之后的处理：向运行时确认它一次，确认不了就重新冷启动。
   *
   * 这一步不重建容器——容器可能只是这个主体的句柄旧了，而它还在好好地跑着——所以只花一次
   * `docker port`。读不到端口时才重新解析：还在跑就收养，已退出或不存在才重建。
   *
   * @param key - (租户, 用户) 作用域键。
   * @param cached - 已过期、仍待确认的句柄。
   * @param tenant - 当前租户。
   * @param user - 当前用户。
   * @returns 确认后的句柄，或一次冷启动的结果。
   */
  private async reconfirm(
    key: string,
    cached: TenantRuntime,
    tenant: Tenant,
    user: UserId,
  ): Promise<TenantRuntime> {
    const port = await this.reconfirmedPort(cached.name)
    if (port !== undefined) {
      return { name: cached.name, port, expiresAt: Date.now() + this.sandboxCacheTtlMs }
    }
    // The handle is stale: drop it and re-resolve rather than keep dialing a port
    // nothing publishes. A still-running container is adopted; only a stopped or
    // absent one is replaced.
    this.discard(key)
    return await this.startWithinDeadline(key, tenant, user)
  }

  /**
   * 读回一个已缓存容器当前发布的 host 端口。
   * @param name - 容器的稳定名字。
   * @returns 容器还在时它现在发布的端口；容器已不在、端口读不出来或这次调用自己超时（daemon 卡住）时为 undefined。
   */
  private async reconfirmedPort(name: string): Promise<number | undefined> {
    let result: ContainerCommandResult
    try {
      result = await this.runCli(['port', name, String(this.toolExecPort)])
    } catch {
      // 这条调用只有 `cliTimeoutMs` 一种失败：daemon 卡住。容器是否还在无从判断，
      // 因此按「句柄不可信」处理，让调用方退回一次冷启动。
      return undefined
    }
    return result.exitCode === 0 ? parsePublishedPort(result.stdout) : undefined
  }

  /**
   * Start one sandbox under `startTimeoutMs`, leaving nothing cached on failure.
   *
   * @param key - the (tenant, user) scope key.
   * @param tenant - the ambient tenant.
   * @param user - the ambient user.
   * @returns the started sandbox.
   * @throws when the start outlives `startTimeoutMs`, or with the start's own failure.
   */
  private async startWithinDeadline(key: string, tenant: Tenant, user: UserId): Promise<TenantRuntime> {
    using d = deadline(undefined, this.startTimeoutMs, START_TIMEOUT)
    try {
      return await raceAbort(this.startContainer(tenant, user, d.signal), d.signal)
    } catch (error: unknown) {
      // A start that never finished must leave nothing cached for this subject:
      // the `starting` entry would hand every later exec the same unsettled
      // promise, and `discard` drops the cached handle.
      this.starting.delete(key)
      this.discard(key)
      const timeout = timeoutOf(d.signal, START_TIMEOUT)
      if (timeout === undefined) throw error
      // The abandoned `startContainer` keeps running: the aborted signal makes
      // each of its remaining CLI calls fail immediately, so it settles with no
      // caller instead of leaving a live start behind.
      throw new Error(
        `container-docker: starting '${this.containerName(tenant, user)}' did not finish within ${timeout.timeoutMs}ms`,
      )
    }
  }

  /**
   * Resolve one subject's tool-exec container: adopt a running same-name container,
   * or start a replacement for a stopped or absent one.
   * @param tenant - the ambient tenant.
   * @param user - the ambient user.
   * @param signal - the enclosing start deadline, carried into every CLI call.
   * @returns the running container's name and published host port.
   */
  private async startContainer(tenant: Tenant, user: UserId, signal: AbortSignal): Promise<TenantRuntime> {
    // Every source is checked before the container CLI is touched: Docker creates a
    // missing bind-mount source as an empty directory, so a start would otherwise
    // succeed with an empty mount and no diagnostic anywhere.
    const mounts = this.mounts(tenant, user)
    this.requireMountSources(mounts, tenant, user)
    // One stable, (tenant, user)-partitioned name, so at most one execution
    // world exists per subject in a tenant at a time. The container is shared by
    // every host replica on this daemon serving that subject: a running same-name
    // container is adopted, never removed — removing it would interrupt another
    // replica's running exec. Only a stopped one is cleared before the replacement
    // runs; an absent name runs directly.
    const name = this.containerName(tenant, user)
    const state = await this.containerState(name, signal)
    if (state === 'running') {
      const port = await this.readPublishedPort(name, signal)
      const runtime: TenantRuntime = { name, port, expiresAt: Date.now() + this.sandboxCacheTtlMs }
      await this.waitReady(runtime, signal)
      return runtime
    }
    if (state === 'stopped') await this.runCli(['rm', '-f', name], signal)
    const args = [
      'run', '-d', '--name', name,
      // 与 container-k8s 给 Pod 打的是同一个标签：它声明「这个容器由本 provider 管理」，
      // 是收尸时唯一能认出自己人的依据——按名字前缀认会误伤别的租户与别的实例。
      '--label', `${MANAGED_LABEL}=true`,
      '--network', this.networkFor(tenant),
      // The host gateway is reachable from the container at this name, so a
      // mounted runtime (code-runtime-container) can bridge its declared
      // host-side bindings back over the loopback HTTP surface it publishes.
      '--add-host', 'host.docker.internal:host-gateway',
      '-p', `${this.publishHost}::${String(this.toolExecPort)}`,
    ]
    if (this.memoryLimit !== undefined) {
      // Without the matching --memory-swap Docker defaults it to twice the memory
      // limit, letting an over-limit subject swap the host instead of dying in place.
      args.push('--memory', this.memoryLimit, '--memory-swap', this.memoryLimit)
    }
    if (this.cpuLimit !== undefined) {
      args.push('--cpus', String(this.cpuLimit))
    }
    for (const mount of mounts) args.push('-v', mountArgument(mount))
    args.push(...this.pythonEnvironmentArgs())
    // The platform knows which case and subject a sandbox belongs to, so it
    // states it: a skill that must locate its own case otherwise infers identity
    // from the container name or the `/case` directory name, and Docker sets
    // `/etc/hostname` to the container id, so that inference lands nowhere.
    // 这三个变量是沙箱内命令的公共事实，`container-k8s` 给每个 Pod 设的是同一组同名变量；
    // 都由平台给出，因此它们排在配置的环境变量之后，配置改不了身份。
    args.push(
      '-e', `DSH_CASE_ID=${tenant.id}`,
      '-e', `DSH_TENANT_ID=${tenant.id}`,
      '-e', `DSH_USER_ID=${user}`,
    )
    // 空闲预算交给沙箱自己执行：宿主看不见别的副本对它的使用，而每一个请求都要到达容器，
    // 所以「有没有人用」只有容器答得准。与身份变量一样由平台给出，排在配置的环境变量之后。
    if (this.idleTimeoutMs !== undefined) {
      args.push('-e', `${TOOL_EXEC_IDLE_ENV}=${String(this.idleTimeoutMs)}`)
    }
    // 输出上界同样由沙箱自己执行，理由比空闲更强：原始流是容器先攒满、宿主才轮得到加界的，
    // 上界不注入容器就等于没设——一条 `find /` 的输出能把沙箱撑死。与身份变量、空闲预算一样
    // 由平台给出，排在配置的环境变量之后。
    args.push('-e', `${TOOL_EXEC_MAX_OUTPUT_ENV}=${String(this.maxOutputBytes)}`)
    // 镜像名之后的位置参数会覆盖镜像的 `CMD`：entrypoint 的契约是 `entry.mjs <port> [host]`
    // （见 docker/entry.mjs），把配置的端口显式传下去，沙箱监听的端口才真的等于 `-p` 发布、
    // 也是 provider 拨号的那个端口；不传就等于把镜像 CMD 里的 8642 当成不可配置的事实。
    args.push(this.toolExecImage, String(this.toolExecPort))
    const result = await this.runCli(args, signal)
    if (result.exitCode !== 0) {
      throw new Error(`container-docker: '${name}' failed to start (exit ${result.exitCode}): ${result.stderr}`)
    }
    const port = await this.readPublishedPort(name, signal)
    const runtime: TenantRuntime = { name, port, expiresAt: Date.now() + this.sandboxCacheTtlMs }
    await this.waitReady(runtime, signal)
    return runtime
  }

  /** The stable, (tenant, user)-partitioned name of one subject's container. */
  private containerName(tenant: Tenant, user: UserId): string {
    return `dsh-${tenantPartitionName(tenant.id)}-${userPartitionName(user)}`
  }

  /**
   * Every bind mount one subject's sandbox is started with, in `docker run` order.
   *
   * The sources differ in owner: the first three belong to the (tenant, member)
   * pair, `/global` to the deployment's user root, `/tools` to the tenant, and the
   * Python environment to the deployment. Each is a host path the container
   * runtime resolves, so each must exist here first.
   *
   * @param tenant - the ambient tenant.
   * @param user - the ambient user.
   * @returns the mounts, each absent when its configuring field is absent.
   *
   * 这张挂载表与 `container-k8s` 是同一张：挂载点逐条相同，只有把挂载交给容器运行时的方式不同
   * （这里是 `-v`，那里是 Pod 的卷）。`/tools` 之外的每一层在两端都只来自配置，
   * 因此同一个部署切后端时不需要改这些根。
   *
   * 三层技能在两端也都各多挂一份到聚合根 `/opt/data/skills/<kind>`：案件脚本遍历那个根去发现
   * 技能，而一次挂载只能把一个来源放到一个位置，所以层与层之间只能靠子目录分开。
   *
   * 唯一一条 k8s 独有的挂载是聚合根本身：那里的挂载点是 Pod 卷，目标落在只读的 `/case`、
   * `/global` 里面就建不出来，所以那个后端另外挂一个容器本地可写目录当父目录。`docker -v`
   * 自己会造出缺失的目标目录，这里因此没有对应的一条。
   */
  private mounts(tenant: Tenant, user: UserId): MountSource[] {
    const SKILLS_ROOT = '/opt/data/skills'
    const caseReadOnly = this.caseReadOnly
    const usersReadOnly = this.usersReadOnly
    const userCase = `${tenant.workspaceRoot}/${TENANT_USERS_DIR_NAME}/${user}`
    const mounts: MountSource[] = [
      { source: `${userCase}/${TENANT_WORK_DIR_NAME}`, target: SANDBOX_WORKSPACE_MOUNT, readOnly: false },
      // 会话工作目录与用户案件工作目录平级：同层的话，挂载 `/workspace` 就等于顺带交出这个人
      // 所有会话的目录树。来源按人切，所以一个沙箱也看不到别人的会话。
      { source: `${userCase}/${TENANT_SESSIONS_DIR_NAME}`, target: SANDBOX_SESSIONS_MOUNT, readOnly: false },
      { source: `${tenant.workspaceRoot}/${TENANT_WORK_DIR_NAME}`, target: SANDBOX_CASE_MOUNT, readOnly: caseReadOnly },
      // 案件技能层报告的技能基目录是它自己的宿主目录，而技能正文让模型按该目录解析相对路径，
      // 所以那个路径在沙箱里也必须能解析到。同一个来源按两个路径挂是必要的，不是冗余。
      { source: `${tenant.workspaceRoot}/${TENANT_SKILL_DIR_NAME}`, target: `${tenant.workspaceRoot}/${TENANT_SKILL_DIR_NAME}`, readOnly: true },
    ]
    // Skills reach the sandbox as mounted tiers under one root the case scripts enumerate.
    // A mount carries one source to one path, so each tier keeps its own subdirectory and
    // the same skill name may appear in more than one. Names match `skill-tier`'s kinds.
    mounts.push({ source: `${tenant.workspaceRoot}/${TENANT_SKILL_DIR_NAME}`, target: `${SKILLS_ROOT}/case`, readOnly: true })
    if (this.usersRoot !== undefined) {
      mounts.push({ source: `${this.usersRoot}/${user}/${TENANT_WORK_DIR_NAME}`, target: '/global', readOnly: usersReadOnly })
      mounts.push({ source: `${this.usersRoot}/${user}/${TENANT_SKILL_DIR_NAME}`, target: `${SKILLS_ROOT}/user-global`, readOnly: true })
    }
    if (this.systemRoot !== undefined) {
      // Read-only at its own absolute path: skill bodies reach the model through the
      // host-side skill provider, but the companion files they cite are readable only
      // through the sandbox.
      mounts.push({ source: this.systemRoot, target: this.systemRoot, readOnly: true })
      mounts.push({ source: `${this.systemRoot}/${TENANT_SKILL_DIR_NAME}`, target: `${SKILLS_ROOT}/system`, readOnly: true })
    }
    // /tools 的来源规则：租户记录优先，缺省回落配置。一个 provider 实例服务所有租户，
    // 所以租户记录里写明的工具图谱就是那个租户自己的；配置里的那份供没写明的租户使用。
    const toolsRoot = tenant.toolsRoot ?? this.toolsRoot
    if (toolsRoot !== undefined) {
      mounts.push({ source: toolsRoot, target: '/tools', readOnly: true })
    }
    if (this.pythonEnv !== undefined) {
      // Read-only at its own absolute path, because the environment's scripts,
      // `pyvenv.cfg`, and `.pth` files name that path and the sandbox only reads it.
      mounts.push({ source: this.pythonEnv.root, target: this.pythonEnv.root, readOnly: true })
    }
    return mounts
  }

  /**
   * Refuse a start whose bind-mount sources this host does not have.
   *
   * The tenant and the member are known only here, and this host process is the
   * only party that can tell an absent directory from one the container runtime
   * would create, so this is the earliest point that can name what is missing for
   * whom.
   *
   * @param mounts - the mounts the start would hand the container runtime.
   * @param tenant - the tenant whose sandbox is starting.
   * @param user - the subject whose sandbox is starting.
   * @throws when a source is not an existing host directory, naming every missing
   *   source, its container path, and the (tenant, member) pair it belongs to.
   */
  private requireMountSources(mounts: readonly MountSource[], tenant: Tenant, user: UserId): void {
    const missing = mounts.filter(mount => !this.probe.isDirectory(mount.source))
    if (missing.length > 0) throw new Error(missingMountMessage(missing, tenant, user))
  }

  /**
   * The environment variables that put the host's Python environment in front of
   * the sandbox's own interpreter. Each follows its own probe: a directory
   * holding only `bin` gets `PATH` alone.
   *
   * @returns the `docker run -e` arguments for the mounted environment, empty when none is configured.
   */
  private pythonEnvironmentArgs(): string[] {
    const environment = this.pythonEnv
    if (environment === undefined) return []
    const args: string[] = []
    if (environment.bin !== undefined) args.push('-e', `PATH=${environment.bin}:${this.toolExecImagePath}`)
    if (environment.virtualEnv !== undefined) args.push('-e', `VIRTUAL_ENV=${environment.virtualEnv}`)
    if (environment.sitePackages !== undefined) args.push('-e', `PYTHONPATH=${environment.sitePackages}`)
    return args
  }

  /**
   * Read one same-name container's state from the daemon.
   * @param name - the container's stable name.
   * @param signal - the enclosing start deadline, carried into the CLI call.
   * @returns `running` when the container is up, `stopped` when it exists but is not
   *   running, `missing` when the daemon has no such container.
   * @throws when the inspect fails for a reason other than the container's absence.
   */
  private async containerState(name: string, signal: AbortSignal): Promise<'running' | 'stopped' | 'missing'> {
    const result = await this.runCli(['inspect', '--format', '{{.State.Running}}', name], signal)
    if (result.exitCode !== 0) {
      // docker/podman name an absent container in the error; any other failure is the
      // daemon's own and must surface instead of guessing a state.
      if (/no such (object|container)/i.test(result.stderr)) return 'missing'
      throw new Error(`container-docker: cannot inspect '${name}' (exit ${result.exitCode}): ${result.stderr}`)
    }
    return result.stdout.trim() === 'true' ? 'running' : 'stopped'
  }

  private async readPublishedPort(name: string, signal: AbortSignal): Promise<number> {
    const result = await this.runCli(['port', name, String(this.toolExecPort)], signal)
    if (result.exitCode !== 0) {
      throw new Error(`container-docker: cannot read '${name}' host port (exit ${result.exitCode}): ${result.stderr}`)
    }
    const port = parsePublishedPort(result.stdout)
    if (port === undefined) {
      throw new Error(`container-docker: no published host port in '${name}' output: ${result.stdout}`)
    }
    return port
  }

  /**
   * Wait until the started or adopted container's tool-exec server answers `POST /exec`.
   * `docker run -d` returns once the container process is created, which is
   * before its in-container Node server has bound the published port, so the
   * first exec after a cold start would otherwise race the bind.
   * @param runtime - the running container's name and published host port.
   * @param signal - the enclosing start deadline, fused with the readiness budget.
   * @throws when the server stays unreachable past `readyTimeoutMs`.
   */
  private async waitReady(runtime: TenantRuntime, signal: AbortSignal): Promise<void> {
    const baseUrl = this.toolExecBaseUrl(runtime.port)
    using d = deadline(signal, this.readyTimeoutMs, READY_TIMEOUT)
    let lastError: unknown
    while (!d.signal.aborted) {
      try {
        await this.client.exec(baseUrl, { argv: ['sh', '-c', 'true'] }, d.signal)
        return
      } catch (error: unknown) {
        lastError = error
        await new Promise<void>(resolve => setTimeout(resolve, this.readyPollMs))
      }
    }
    // An enclosing deadline that expired first is the start's own failure, not a
    // readiness one; naming it here would report two causes for one expiry.
    if (timeoutOf(d.signal, READY_TIMEOUT) === undefined) {
      throw new Error(`container-docker: starting '${runtime.name}' stopped before its tool-exec server answered`)
    }
    throw new Error(`container-docker: tool-exec server '${runtime.name}' never answered: ${String(lastError)}`)
  }

  /**
   * Drop the cached sandbox handle for a subject — nothing else. A failed exec and a
   * failed start reach here; the next `ensure` re-resolves (adopting a running container,
   * replacing a stopped or absent one).
   *
   * 不删容器：一个沙箱有没有人用，只有沙箱自己看得见——每个请求都要到达容器，
   * 而宿主的缓存只是「我上次拿到的那个地址」，多副本部署下它看不见别的副本正在用的沙箱，
   * 主动删就会打断别人正在跑的执行。回收的唯一权威是容器各自按 `idleTimeoutMs` 自行退出
   * （见 `tool-exec.ts` 的空闲 watchdog）加启动时收已退出的残骸。
   *
   * @param key - the (tenant, user) scope key whose sandbox handle is being discarded.
   */
  private discard(key: string): void {
    this.tenants.delete(key)
  }

  /**
   * 收掉本 provider 标签下**已经退出**的容器：沙箱自己的空闲 watchdog 退出后留下的残骸，
   * 以及宿主非优雅退出时没来得及清理的那些。只删已退出的——正在运行的容器可能是另一个副本
   * 正在使用的沙箱，删它就是两个实例互相替换对方的工作。
   */
  private async reapTerminalContainers(): Promise<void> {
    const listed = await this.runCli([
      'ps', '-a', '--filter', `label=${MANAGED_LABEL}`, '--filter', 'status=exited', '-q',
    ])
    const ids = listed.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
    if (ids.length === 0) return
    await this.runCli(['rm', '-f', ...ids])
  }

  /**
   * Run one container CLI command under `cliTimeoutMs`.
   *
   * Every CLI call goes through here: `docker`/`podman` block for as long as the
   * daemon does, and the runner kills its child only when it is handed a signal,
   * so an unbounded call is an unbounded await.
   *
   * @param args - the docker/podman subcommand and arguments.
   * @param signal - the enclosing start deadline, fused with this call's own.
   * @returns the command's exit code and captured streams.
   * @throws when the call outlives `cliTimeoutMs`, or when the enclosing deadline already expired.
   */
  private async runCli(args: readonly string[], signal?: AbortSignal): Promise<ContainerCommandResult> {
    if (signal?.aborted === true) {
      throw new Error(`container-docker: '${this.runtimeName} ${args.join(' ')}' was not run: its deadline already expired`)
    }
    using d = deadline(signal, this.cliTimeoutMs, CLI_TIMEOUT)
    let result: ContainerCommandResult
    try {
      result = await this.runner.run(args, { signal: d.signal })
    } catch (error: unknown) {
      if (timeoutOf(d.signal, CLI_TIMEOUT) === undefined) throw error
      throw this.cliTimeoutError(args)
    }
    // The runner reports a killed child as exit code 0 — a signalled process has
    // no exit code of its own — so a fired deadline is the only evidence that
    // this call did not finish.
    if (timeoutOf(d.signal, CLI_TIMEOUT) !== undefined) throw this.cliTimeoutError(args)
    return result
  }

  /** The error for one CLI call that outlived its deadline. */
  private cliTimeoutError(args: readonly string[]): Error {
    return new Error(
      `container-docker: '${this.runtimeName} ${args.join(' ')}' did not finish within ${this.cliTimeoutMs}ms`,
    )
  }
}

export type { Config } from './config.ts'
export default DockerContainerRuntime
