/**
 * docker 后端的配置形态与它自己的默认值。
 *
 * 每一项默认值都对应一个可以覆盖它的配置字段；两个容器 provider 的同一组语义字段在这里给出同一组
 * 默认值，所以换后端不会悄悄换掉一个超时。
 * @module @deepseek-ai/dsh-container-docker/config
 */
/** Plugin configuration. */
export interface Config {
  /** Container CLI binary: `docker` or `podman`. */
  runtime?: 'docker' | 'podman'
  /** Docker network name used unless the tenant opts into `none`. */
  network?: string
  /** In-container tool-exec image run as each (tenant, user)'s execution world. */
  toolExecImage?: string
  /**
   * Container port the tool-exec server binds (published to a random host port).
   *
   * 本 provider 把它同时用在两处：`-p` 发布的容器端口，以及镜像 entrypoint 的第一个位置参数
   * （契约是 `entry.mjs <port> [host]`，见 `docker/entry.mjs`）。命令参数由本 provider 显式传下去，
   * 不再依赖镜像 `CMD` 里那个 8642，因此改这个值真的会改沙箱内的监听端口。
   */
  toolExecPort?: number
  /**
   * Host address the tool-exec port is published on. Defaults to the host
   * loopback, which only a harness on the same host network namespace can
   * reach. The server itself authenticates nothing, so widen this to the
   * container bridge gateway (e.g. `172.17.0.1`) rather than to
   * `0.0.0.0` when the harness runs in a container: that keeps an
   * unauthenticated command surface off the surrounding network.
   */
  publishHost?: string
  /**
   * Host address the harness dials to reach that published port. Defaults to
   * the host loopback. A harness running in its own container reaches the host
   * by the gateway name instead (e.g. `host.docker.internal`).
   */
  connectHost?: string
  /**
   * Host root holding one sub-directory per subject (their cross-case global
   * directory), bind-mounted read-write at `/global`. When omitted the `/global`
   * mount is skipped (single-user deployments without a cross-case directory).
   */
  usersRoot?: string
  /**
   * `/case`（案件工作目录）是否对沙箱只读，默认只读。
   *
   * 它由一个案件下的所有用户共用，业务侧通过管理接口写入；沙箱可写就意味着任何用户的沙箱都能
   * 改到别人的输入。案件级的 `config`、`skills`、`tools` 三棵树与它平级、各自只读挂载，
   * 松开它只松开工作目录本身。
   */
  caseReadOnly?: boolean
  /**
   * `/global`（该 subject 的跨案件目录）是否对沙箱只读，默认只读。
   *
   * 它盛放用户全局提交上来的文件，由业务侧写入；用户全局技能树是它的同级目录、单独只读
   * 挂载，松开它只松开工作目录本身。
   */
  usersReadOnly?: boolean
  /**
   * Host directory holding the system-wide skill tree, bind-mounted read-only at
   * the same absolute path. A skill's instructions reference companion files
   * (templates, methodology, verification scripts) relative to the directory the
   * skill was discovered in, so the sandbox must see that directory at the path
   * the host resolved it to; mounting it elsewhere would break every reference.
   * When omitted the system skill tree stays host-only and only skill bodies
   * reach the model.
   */
  systemRoot?: string
  /**
   * Host directory holding the Python runtime every sandbox runs against,
   * bind-mounted read-only at the same absolute path. The tool-exec image ships
   * no interpreter of its own, so this directory is the sandbox's only Python:
   * one portable build (interpreter, standard library, and packages in that one
   * directory, e.g. a python-build-standalone `install_only` tree) serves every
   * sandbox, and a version bump or a new dependency is one directory change
   * rather than an image rebuild. It must run on the image's own glibc (Debian
   * 12), because a build made for a newer one fails to load; a virtual
   * environment is not usable here, since it depends on the standard library
   * and `libpython` of the system it was created on.
   * `<pythonRoot>/bin` goes to the front of `PATH`, `<pythonRoot>/pyvenv.cfg`
   * makes the directory `VIRTUAL_ENV`, and
   * `<pythonRoot>/lib/python3.<minor>/site-packages` joins `PYTHONPATH`.
   * When omitted nothing is mounted and no Python variable is set, so a sandbox
   * has no `python3` at all. A configured path fails the load when this process
   * cannot read it, and also when it holds none of those three markers: either
   * way the mount would configure nothing, and Docker creating a missing
   * bind-mount source as an empty directory makes the second case the likeliest
   * way to reach it.
   */
  pythonRoot?: string
  /**
   * `/tools` 挂载的来源，供租户记录里没有 `toolsRoot` 的租户使用。来源规则是租户记录优先：
   * `tenant.toolsRoot` 存在时用它，缺省才回落到这里。省略本字段则这类租户的沙箱没有
   * `/tools` 挂载。（`container-k8s` 的同名字段逐字同义。）
   */
  toolsRoot?: string
  /**
   * `PATH` the tool-exec image gives its commands, used when `pythonRoot` puts
   * a mounted interpreter's `bin` directory first: `docker run -e PATH=`
   * replaces the image's value instead of extending it, so the rest of PATH has
   * to be restated. Defaults to the shipped image's Debian base PATH
   * (`node:22-bookworm-slim`; `docker/Dockerfile` sets none of its own).
   * Change it together with `toolExecImage` whenever that image's PATH differs,
   * or the directories it adds disappear from every sandbox command.
   */
  toolExecImagePath?: string
  /**
   * 空闲多久后让该主体的沙箱容器自己退出，单位毫秒：provider 把它作为 `DSH_TOOL_EXEC_IDLE_MS`
   * 注入容器，容器据此判定「没有在途请求、且距上一次请求已超过预算」后自行退出，留下一个终态
   * 容器由下一次启动的收尸清掉（见 `tool-exec.ts`）。宿主不自己计时：它看不见别的副本对这个
   * 沙箱的使用，而每一个请求都要到达容器。正在执行的命令不算空闲。省略则容器永不自行退出
   * （长期不用的主体会一直占着一份容器资源）。粒度是这个主体，不是全局。
   */
  idleTimeoutMs?: number
  /**
   * 沙箱内每次 exec 里**每条输出流**最多保留多少字节：provider 把它作为
   * `DSH_TOOL_EXEC_MAX_OUTPUT_BYTES` 注入容器，容器超过上界后继续读完这条流（停止读会让子进程
   * 在写满管道时阻塞），只保留末尾一段，并在结果里把该流标成已截断（见 `tool-exec.ts`）。
   * 上界只需高于宿主自己的结果上界（`ctx.subprocess` 的每条流预算），它的用处是保护沙箱自己：
   * 原始流是容器先攒满、宿主才轮得到加界的，所以一条大输出命令能撑死沙箱。调低它会连带截断那些
   * 本来整段读得回来的大结果（整份文件读取、`run_code` 自己 64 MiB 的载荷上界），所以它要留在
   * 部署里那些上界之上。与 `container-k8s` 的同名字段逐字同义。默认 67108864。
   */
  maxOutputBytes?: number
  /**
   * 一个已解析的沙箱句柄在多少毫秒内可以直接复用，过后先用一次 `docker port` 向运行时确认它，
   * 并顺手刷新发布端口（容器被 OOM 杀掉、被运维删掉、daemon 重启时句柄都会失效）。
   * 沙箱自行退出后句柄也留在缓存里，所以这个上限是唯一约束「过期端口还能用多久」的地方：
   * 过期后第一次 exec 会失败一次，由 exec 的重试路径重建。
   * 与 `container-k8s` 的同名字段逐字同义。默认 5000。
   */
  sandboxCacheTtlMs?: number
  /**
   * Milliseconds allowed for one `docker`/`podman` invocation — the same-name
   * clear, `run`, `port`, and removal all pass through it. The CLI blocks for as
   * long as the daemon does and the runner kills its child only when it is handed
   * a signal, so this is what bounds a wedged daemon. Defaults to 60000.
   */
  cliTimeoutMs?: number
  /**
   * Milliseconds allowed for one cold start: its CLI calls and the tool-exec
   * readiness wait together. Exceeding it fails the start and clears everything
   * cached for the subject, so the next exec begins a fresh start instead of
   * joining a promise that never settles. Defaults to 180000.
   */
  startTimeoutMs?: number
  /**
   * Milliseconds allowed for one tool-exec HTTP round trip. This covers the
   * command's own execution inside the container, not only the connection, so it
   * is the largest of these deadlines. Defaults to 600000.
   */
  transportTimeoutMs?: number
  /**
   * Milliseconds to wait for a started container's tool-exec server to answer.
   * Bounds only the post-start wait, not the whole cold start. Defaults to 60000.
   */
  readyTimeoutMs?: number
  /** Milliseconds between tool-exec readiness polls. Defaults to 500. */
  readyPollMs?: number
  /**
   * Memory ceiling in Docker's size syntax (e.g. `2g`), applied with
   * `--memory-swap` at the same value so an over-limit subject is OOM-killed
   * inside its own container instead of pushing the host into swap. Omit for no
   * ceiling.
   */
  memoryLimit?: string
  /** CPU ceiling in whole cores. Omit for no ceiling. */
  cpuLimit?: number
}

/**
 * Deadline codes this provider stamps on its own expiries. `timeoutOf` reads
 * them back off the fused signal, which is the only way to tell this provider's
 * expiry apart from the caller's cancellation: both abort the same signal.
 */
export const CLI_TIMEOUT = 'CONTAINER_CLI_TIMEOUT'
/** 冷启动整体超时。 */
export const START_TIMEOUT = 'CONTAINER_START_TIMEOUT'
/** 等待 tool-exec 服务就绪的超时。 */
export const READY_TIMEOUT = 'CONTAINER_READY_TIMEOUT'
/** 一次 tool-exec 往返的超时。 */
export const TRANSPORT_TIMEOUT = 'CONTAINER_TRANSPORT_TIMEOUT'
/** Default for {@link Config.cliTimeoutMs}. */
export const DEFAULT_CLI_TIMEOUT_MS = 60_000
/** Default for {@link Config.startTimeoutMs}. */
export const DEFAULT_START_TIMEOUT_MS = 180_000
/** Default for {@link Config.transportTimeoutMs}. */
export const DEFAULT_TRANSPORT_TIMEOUT_MS = 600_000
/**
 * Default for {@link Config.readyTimeoutMs}.
 *
 * This bounds only the wait for the tool-exec server *after* the container is started, not the
 * whole cold start (that is `startTimeoutMs`). 10 s was the old value and is too tight once the
 * container's first steps are slow — boot, bind, and the first workspace access all happen
 * inside it, and a busy host can spend hundreds of milliseconds on one loopback round trip.
 * Kept equal to `container-k8s`'s value: the two providers bound the same wait.
 */
export const DEFAULT_READY_TIMEOUT_MS = 60_000
/**
 * Default for {@link Config.readyPollMs}.
 *
 * Polling every 30 ms buys nothing while the host is busy: it loses the event loop and spends
 * its budget on retries. 500 ms still leaves 120 attempts inside a 60 s budget.
 */
export const DEFAULT_READY_POLL_MS = 500
/** Default for {@link Config.toolExecImagePath}. */
export const DEFAULT_TOOL_EXEC_IMAGE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
/** Default for {@link Config.sandboxCacheTtlMs}. */
export const DEFAULT_SANDBOX_CACHE_TTL_MS = 5_000
/**
 * {@link Config.caseReadOnly} 与 {@link Config.usersReadOnly} 的默认值：都只读。
 *
 * 这两棵目录树由业务侧写入，沙箱只是读取方；可写就会让一个用户的沙箱改到同案件其他用户的输入，
 * 也会让它们下面那两层只读的技能挂载失去意义。
 */
export const DEFAULT_DATA_READ_ONLY = true
/**
 * {@link Config.maxOutputBytes} 的默认值：每条输出流 64 MiB。
 *
 * 它只受一个约束——**高于**宿主自己的结果上界（`ctx.subprocess` 的每条流预算默认 64 KB，
 * 见 `dsh-bash-local` 的 `maxOutputBytes`），容器这一层只负责让沙箱不被一条大输出命令撑死，
 * 所以取值与仓库里已有的两个 64 MiB 量级预算一致：`dsh-bash-local` 的 `maxSpillBytes` 与
 * `dsh-code-runtime-container` 的 `maxOutputBytes`（后者是沙箱内那次 exec 载荷自己的上界，
 * 调大它就必须同步调大这里）。
 */
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
/** 沙箱容器的托管标签：与 `container-k8s` 打在 Pod 上的是同一个键值，收尸时认它。 */
export const MANAGED_LABEL = 'dsh.dev/managed'
/** 承载沙箱空闲预算的环境变量名：`docker/entry.mjs` 读它，`container-k8s` 注入同名变量。 */
export const TOOL_EXEC_IDLE_ENV = 'DSH_TOOL_EXEC_IDLE_MS'
/** 承载沙箱输出上界的变量名：`docker/entry.mjs` 读它，`container-k8s` 注入同名变量。 */
export const TOOL_EXEC_MAX_OUTPUT_ENV = 'DSH_TOOL_EXEC_MAX_OUTPUT_BYTES'
