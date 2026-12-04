/**
 * k8s 后端的配置形态与它自己的默认值，连同沙箱内 Python 三件套与整卷资产挂载两个配置子形态。
 *
 * 这一节刻意不含任何具体集群的名字：命名空间、claim、节点约束全部由部署给出，写死在包里等于把一台
 * 集群的拓扑发给所有集群。
 * @module @deepseek-ai/dsh-container-k8s/config
 */
import type { SandboxReadinessProbe } from './pod-spec.ts'

export const CLUSTER_NAMESPACES = ['default', 'kube-system', 'kube-public', 'kube-node-lease'] as const

/** 期限码：本 provider 给自家的到期时刻打上它们，好把「自己超时」与「调用方取消」分开。 */
export const CLI_TIMEOUT = 'CONTAINER_CLI_TIMEOUT'
/** 冷启动整体超时。 */
export const START_TIMEOUT = 'CONTAINER_START_TIMEOUT'
/** 等待沙箱 Pod 就绪的超时。 */
export const READY_TIMEOUT = 'CONTAINER_READY_TIMEOUT'
/** 一次 tool-exec 往返的超时。 */
export const TRANSPORT_TIMEOUT = 'CONTAINER_TRANSPORT_TIMEOUT'

/** {@link Config.toolExecImagePath} 的默认值：随包镜像的 Debian 基础 PATH。 */
export const DEFAULT_TOOL_EXEC_IMAGE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
/** {@link Config.cliTimeoutMs} 的默认值：与 `container-docker` 的同名字段同值。 */
export const DEFAULT_CLI_TIMEOUT_MS = 60_000
/**
 * {@link Config.workDir} 的默认值：容器本地的一个空目录。
 *
 * 用 `/tmp/work` 而不是 `/tmp`，是为了让模型按相对路径写出的中间产物与 tool-exec 自己的临时文件
 * 分开。宿主的 `sandbox.workDir` 不配时也是这个值。
 */
export const DEFAULT_WORK_DIR = '/tmp/work'
/**
 * {@link Config.caseReadOnly} 与 {@link Config.usersReadOnly} 的默认值：都只读。
 *
 * 这两棵目录树由业务侧写入，沙箱只是读取方；可写就会让一个用户的沙箱改到同案件其他用户的输入，
 * 也会让它们下面那两层只读的技能挂载失去意义。
 */
export const DEFAULT_DATA_READ_ONLY = true
/**
 * 沙箱内 matplotlib 的缓存目录：`/tmp` 是 Pod 自己挂的 emptyDir，也是根只读之后容器里唯一
 * 保证可写的位置。
 *
 * `HOME` 是 `/root`，而根文件系统只读（见 `pod-spec.ts` 的 `readOnlyRootFilesystem`），
 * 所以按默认位置写缓存的库每次都拿到 EROFS：matplotlib 会打印一段警告再退回一个临时目录，
 * 并把这段话掺进每一条用到它的命令输出。缓存是可重建的东西，跟着沙箱一起消失正合适。
 */
export const SANDBOX_MPLCONFIG_DIR = '/tmp/matplotlib'
/** {@link Config.startTimeoutMs} 的默认值：与 `container-docker` 的同名字段同值。 */
export const DEFAULT_START_TIMEOUT_MS = 180_000
/** {@link Config.statusPollMs} 的默认值。 */
export const DEFAULT_STATUS_POLL_MS = 500
/**
 * {@link Config.readyTimeoutMs} 的默认值。
 *
 * 这是「Pod 已 Ready 之后，等 tool-exec 服务答话」的预算，不是整次冷启动的预算
 * （那是 `startTimeoutMs`，默认 180 秒）。10 秒是过去的取值，在挂 RWX 卷的集群上不够：
 * 容器起来之后还有 entrypoint 绑定端口、首次 stat 工作区等步骤，而这段时间里宿主若正忙
 * （同进程还在跑别的轮次），连本地回环的一次往返都可能占掉几百毫秒。实测的失败形态是
 * `never answered: TimeoutReason: CONTAINER_READY_TIMEOUT after 10000ms`，
 * 之后宿主要把沙箱删掉重建一遍，用户的轮次直接失败。
 */
export const DEFAULT_READY_TIMEOUT_MS = 60_000
/**
 * {@link Config.readyPollMs} 的默认值。
 *
 * 30 毫秒的轮询在宿主繁忙时并没有意义：抢不到事件循环，反而把预算耗在重试上。
 * 500 毫秒配合 60 秒预算仍有 120 次机会，足够覆盖冷启动的空档。
 */
export const DEFAULT_READY_POLL_MS = 500
/** {@link Config.transportTimeoutMs} 的默认值。 */
export const DEFAULT_TRANSPORT_TIMEOUT_MS = 600_000
/** {@link Config.sandboxCacheTtlMs} 的默认值。 */
export const DEFAULT_SANDBOX_CACHE_TTL_MS = 5_000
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

/** 沙箱内 Python 三件套的显式取值；每项各自独立，与 `container-docker` 按标记逐个设置的规则一致。 */
export interface PythonSandboxEnv {
  /** 前置到 `PATH` 的目录，通常是 `<pythonRoot>/bin`。省略则不前置，`PATH` 保持镜像自己的值。 */
  binDir?: string
  /** `VIRTUAL_ENV` 的取值，通常是 `pythonRoot` 自身（该目录带 `pyvenv.cfg` 时）。省略则不设。 */
  virtualEnv?: string
  /** `PYTHONPATH` 的取值，通常是 `<pythonRoot>/lib/python3.<minor>/site-packages`，多个目录用 `:` 连接。省略则不设。 */
  sitePackages?: string
}

/**
 * 一块独立于 {@link Config.workspaceClaim} 的 claim，承载某个挂载源。
 *
 * 工作区那棵树随租户创建与删除而增删，而 Python 运行时、系统层这类内容在同一部署的多个租户
 * 之间共用、并且要跨重建存活。把它们放在另一块 claim 上：沙箱内的路径不变，只是不再由工作区
 * 那块投影，于是租户删掉自己的数据也不会连带删掉运行时。
 */
export interface AssetMount {
  /** 该源在宿主与沙箱里的绝对路径；它同时是挂载点，且必须落在 {@link Config.claimRoot} 之下。 */
  source: string
  /** 承载它的 PersistentVolumeClaim；宿主进程必须挂同一块，否则两侧同路径不同内容。 */
  claim: string
  /** 该源在这块 claim 内的相对路径。 */
  subPath: string
}

/** Kubernetes 沙箱 provider 的配置。 */
/**
 * 沙箱归属租约端口（多副本协调）。
 *
 * 由宿主进程注入一份实现（生产是 `@deepseek-ai/dsh-session-persistence-postgres` 的
 * `SandboxLeaseClient`）。没有注入时 provider 退回单副本语义：谁看见谁收养，不做租约对账。
 *
 * 语义要点（与实现约定，不在这里重复 SQL）：
 * - `claim` 只有「不存在 / 已过期」才能抢到；抢不到返回 `undefined`，代表别的副本正持有；
 * - `renew` 返回 `false` 代表所有权已丢，调用方必须放弃本地引用；
 * - `release` 只删自己那一代。
 */
export interface SandboxLeasePort {
  /**
   * 抢一条租约。
   * @param key - 沙箱身份（Pod 名 + 租户 + 主体）。
   * @param ownerPod - 本副本的宿主 Pod 名。
   * @returns 抢到时是新代数的租约；被别人持有且未过期时 `undefined`。
   */
  claim(key: SandboxLeaseKey, ownerPod: string): Promise<{ generation: number } | undefined>

  /**
   * 续约。
   * @param key - 沙箱身份。
   * @param ownerPod - 本副本的宿主 Pod 名。
   * @param generation - 本副本自认为的代数。
   * @returns `false` 代表所有权已丢。
   */
  renew(key: SandboxLeaseKey, ownerPod: string, generation: number): Promise<boolean>

  /**
   * 释放自己那一代租约。
   * @param key - 沙箱身份。
   * @param ownerPod - 本副本的宿主 Pod 名。
   * @param generation - 本副本自认为的代数。
   * @returns 是否真的删掉了一行。
   */
  release(key: SandboxLeaseKey, ownerPod: string, generation: number): Promise<boolean>

  /**
   * 列出某租户的全部租约，供 reconcile 与真实 Pod 列表对账。
   * @param tenantId - 租户 ID。
   * @returns 该租户的租约。
   */
  listTenant(tenantId: string): Promise<readonly SandboxLeaseRecord[]>

  /**
   * 列出全部租约（跨租户）。
   *
   * reconcile 必须用它：只按 Pod 里出现的租户去对账的话，一个"Pod 全没了、租约还在"的租户
   * 永远不会被遍历到，那些租约就永久挂空、别的副本再也抢不到。
   * @returns 全部租约。
   */
  listAll(): Promise<readonly SandboxLeaseRecord[]>
}

/** 一条租约的身份：沙箱 Pod 名 + 它所属的租户与主体。 */
export interface SandboxLeaseKey {
  /** 沙箱 Pod 名，全局唯一。 */
  sandboxId: string
  /** 租户 ID。 */
  tenantId: string
  /** 主体（用户）ID。 */
  userId: string
}

/** 一条已存在的租约。 */
export interface SandboxLeaseRecord extends SandboxLeaseKey {
  /** 当前持有者的宿主 Pod 名。 */
  ownerPod: string
  /** 所有权代数。 */
  generation: number
  /** 到期时间（ISO 字符串）。 */
  expiresAt: string
}

export interface Config {
  /**
   * 沙箱 Pod 所在的命名空间。本 provider 只在这一个命名空间里创建、读取和删除沙箱 Pod，
   * 每一条 kubectl 调用都带着它，除此之外不碰集群里的任何对象。
   * 没有默认值：默认值就等于把某一台集群的事实写进包里。
   */
  namespace?: string
  /**
   * 沙箱归属租约。给了就启用多副本对账（reconcile）：孤儿 Pod 会被认领，终态 Pod 删除后
   * 释放租约，租约与真实 Pod 不一致时以 Pod 为准。运行中的 Pod 无论租约归谁都不删——
   * 回收权威是沙箱自己的空闲 watchdog 与启动收尸。不给则退回单副本语义（不做对账）。
   */
  lease?: SandboxLeasePort
  /**
   * 本副本的宿主 Pod 名，作为租约的 owner。默认取 `HOSTNAME`；读不到时用 `local`。
   */
  ownerPod?: string
  /**
   * reconcile 周期（毫秒），默认 15000；置 0 关闭周期对账（启动时仍跑一次）。
   */
  reconcileIntervalMs?: number

  /** 沙箱容器镜像引用；必须已经存在于节点上。 */
  image?: string
  /** `kubectl` 可执行文件名或绝对路径。 */
  kubectlBinary?: string
  /** 沙箱容器的镜像拉取策略。 */
  imagePullPolicy?: string
  /**
   * 沙箱内 tool-exec 服务监听的容器端口。provider 把它同时用在两处：写进 Pod 的
   * `containerPort`，并作为镜像 entrypoint 的第一个位置参数传给沙箱进程，
   * 因此改这个值真的会改沙箱内的监听端口。与 `container-docker` 的同名字段同义。
   */
  toolExecPort?: number
  /**
   * 执行容器的工作目录。provider 在沙箱里把它挂成一个 `emptyDir`：容器根文件系统是只读的，
   * 不是挂载点就不存在，而它又必须存在——会话按相对路径解析出的位置就是这里。
   *
   * 它不能是任何 claim 上的挂载点：模型按相对路径写出的中间产物应当随沙箱销毁而消失，
   * 不落进用户案件的工作目录。宿主的 `sandbox.workDir` 必须是同一个值。
   */
  workDir?: string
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
   * 与 {@link claimRoot} 对应的 PersistentVolumeClaim。两者都设置时，每个挂载都通过
   * `subPath` 投影到这个 claim 上，沙箱不再带任何 `hostPath`，可以在任意节点启动。
   * 不设置则每一层都从节点目录提供，这要求运行沙箱的节点上确实存在这些目录。
   * 两者必须同时设置或同时省略：只写一个，本 provider 会在加载时报错，而不是悄悄退回 hostPath 模式。
   */
  workspaceClaim?: string
  /**
   * claim 在宿主机上的挂载点，同时也是每个 `source` 换算成 `subPath` 的根。
   * host 进程把同一个 claim 挂在这里，因此同一路径在两侧含义一致，
   * 两种模式之间切换时也不需要改任何已配置的根。
   */
  claimRoot?: string
  /**
   * 改由另一块 claim 取内容的挂载源，例如长期共享的 Python 运行时与系统层。
   *
   * 每个 `source` 必须同时是本次挂载表里的一个来源：命中后该挂载的 claim 与 `subPath` 换成
   * 这里给的值，路径与只读性不变。命名了一个不是来源的路径时，第一次建沙箱就报错并点名它，
   * 而不是让部署以为自己已经挪了东西。设置本字段要求同时配置 {@link workspaceClaim} 与
   * {@link claimRoot}——hostPath 模式下没有 claim 可投影。
   */
  assetMounts?: AssetMount[]
  /**
   * 长期共享资产卷：整块只读挂到 {@link assetsRoot}，provider 不按层切子目录。
   *
   * 与 {@link assetMounts} 的分工是概念上的：这里说的是一整份额外的只读卷，卷里有哪些目录
   * （Python 运行时、系统层、字体……）由部署自己的程序配置解释，因此换布局不用改这份配置，
   * 卷里缺什么也要等到下游真正去读时才暴露。`assetMounts` 说的是「某一层改由另一块 claim
   * 承载」，路径由层自己决定。两者可以同时使用。
   */
  assetsClaim?: string
  /**
   * {@link assetsClaim} 在沙箱里的挂载点；与它必须成对出现。
   *
   * 位于它之下的同路径挂载（如 `systemRoot`、`pythonRoot`）不再单独挂载：它们已经随整卷
   * 可见，再挂一次只会让同一份数据出现在两条路径上。挂载点在卷里不存在时 Pod 起不来，
   * 这是有意的——静默给一个空目录会把问题推到沙箱内部。
   */
  assetsRoot?: string
  /** 宿主机上按 subject 分目录的根，挂到 `/global`。不设置则跳过该挂载。 */
  usersRoot?: string
  /** 存放全局 skill 树的宿主机目录，以只读方式挂到同一路径。 */
  systemRoot?: string
  /**
   * `/tools` 挂载的来源，供租户记录里没有 `toolsRoot` 的租户使用。来源规则是租户记录优先：
   * `tenant.toolsRoot` 存在时用它，缺省才回落到这里。省略本字段则这类租户的沙箱没有
   * `/tools` 挂载。（`container-docker` 的同名字段逐字同义。）
   */
  toolsRoot?: string
  /**
   * 存放 Python 运行时的宿主机目录，以只读方式挂到同一路径。tool-exec 镜像自身不带解释器，
   * 所以这份挂载就是沙箱唯一的 Python。省略则不挂载，也不设任何 Python 变量，
   * 沙箱里根本没有 `python3`——与 `container-docker` 省略同名 `pythonRoot` 完全一致。
   */
  pythonRoot?: string
  /**
   * 沙箱内 Python 三件套的取值，与 `container-docker` 的变量语义相同（`PATH` 前置、
   * `VIRTUAL_ENV`、`PYTHONPATH`），差别只在取值从哪来：docker 在宿主进程里读 `pythonRoot`
   * 的目录布局（同一个文件系统），而 k8s 的 `pythonRoot` 是节点上的目录（hostPath 模式）
   * 或 claim 里的子路径，宿主进程通常看不到它，也没有任何东西能替它读——所以这三个值
   * 必须由部署声明。每个字段各自独立：只给 `binDir` 的目录就只前置 `PATH`，
   * 与 docker 那边「只有 `bin` 就只设 `PATH`」是同一条规则。
   * 设置本字段时必须同时设置 {@link pythonRoot}：三个值描述的都是被挂载的那份运行时，
   * 没有挂载就无处可指。省略本字段时校验结果里不会留下空对象，`undefined` 就是「没配 Python」。
   */
  pythonEnv?: PythonSandboxEnv
  /**
   * `PATH` 的沙箱镜像取值，用于 `pythonEnv.binDir` 把挂载目录前置时重述镜像其余部分的 `PATH`
   * （Pod 的 `env` 是整体替换容器环境，不是追加）。默认取随包镜像的 Debian 基础值
   * （`node:22-bookworm-slim`；`docker/Dockerfile` 自己没设 PATH），与 `container-docker`
   * 的同名字段默认值相同。镜像的 PATH 不同时要一并设置，否则那个镜像追加的目录在沙箱里不再解析。
   */
  toolExecImagePath?: string
  /**
   * 每个沙箱里启动的容器命令，默认 `['node', 'entry.mjs']`——与随包镜像的
   * `ENTRYPOINT` 一致。provider 会把 {@link toolExecPort} 追加成它的下一个位置参数，
   * 因为镜像 entrypoint 的契约是 `entry.mjs <port> [host]`：Pod 写了 `command` 就不再使用
   * 镜像的 `CMD`，端口只能由 provider 显式给出。镜像的 entrypoint 契约不同时，把完整命令写在这里。
   */
  command?: string[]
  /**
   * 沙箱容器的显式环境变量。身份变量（`DSH_CASE_ID`、`DSH_TENANT_ID`、`DSH_USER_ID`）
   * 与 Python 三件套由本 provider 在它之后写入，因此部署改不了这几项：一个沙箱属于哪个案子
   * 与哪个人，只有平台知道，不能由被注入者自己声明。
   */
  env?: Record<string, string>
  /**
   * 单次 `kubectl` 调用的时间上限，单位毫秒。kubectl 会一直阻塞到 apiserver 作答，
   * 只有期限能终止它。默认 60000，与 `container-docker` 的同名字段同义且同默认值：
   * 同名字段的默认值必须一致，否则同一个部署换后端就换了超时行为。
   */
  cliTimeoutMs?: number
  /**
   * 一次冷启动的总时间上限，单位毫秒：它的 kubectl 调用（建 Pod、读状态）与等待就绪一起算在内。
   * 超过就让这次启动失败，并清掉该主体缓存的句柄与正在进行的启动记录，下一次 exec 重新冷启动，
   * 而不是复用一个永不 settle 的 promise。默认 180000，与 `container-docker` 的同名字段
   * 同义且同默认值；集群侧还要算上调度与拉镜像，所以这个上界不能按单次调用来估。
   */
  startTimeoutMs?: number
  /**
   * 等待 Pod 就绪期间读取集群状态的轮询间隔，单位毫秒。取值要权衡的是「多久发现沙箱起来了」
   * 与「每次读都要花掉一个 kubectl 进程和一次 apiserver 往返」。默认 500。
   */
  statusPollMs?: number
  /**
   * Pod 报告就绪之后，再等它内部 tool-exec 服务答得上话的时间上限，单位毫秒。
   *
   * 这条预算只在 Pod **已经 Ready** 之后才开始计时，而 Pod 的 Ready 由就绪探针给出（见
   * `readinessProbe`）：探针探的是 tool-exec 端口，所以 Ready 已经等于「服务在听」。默认 60000，
   * 与 `container-docker` 的同名字段同义 —— 两个 provider 界的是同一段等待。
   */
  readyTimeoutMs?: number
  /** 上面那次等待每次重试之间的间隔，单位毫秒。默认 500，与 `container-docker` 的同名字段同义。 */
  readyPollMs?: number
  /**
   * 沙箱容器就绪探针的时序，单位秒。探的是 tool-exec 端口（TCP），因此 Ready 等于「端点在服务」。
   *
   * 省略任一项取包内默认值（1 / 2 / 1 / 3）。冷启动慢的集群（跨网络卷挂载、镜像大、节点忙）
   * 需要更长的 `periodSeconds` 与更高的 `failureThreshold`；本地快速集群希望它尽快 Ready。
   * 它写进 Pod spec，因而也进 spec 指纹：指纹不符的运行中 Pod 会被收养并记 warning，
   * 保留旧 spec 直到空闲退出，之后的下一次启动才按新 spec 建。
   */
  readinessProbe?: Partial<SandboxReadinessProbe>
  /**
   * 一次 tool-exec HTTP 往返的时间上限，单位毫秒。它覆盖命令在沙箱内的执行，不只是连接，
   * 因此是这几个期限里最大的那个。默认 600000，与 `container-docker` 的同名字段同义。
   */
  transportTimeoutMs?: number
  /**
   * 一次解析出的沙箱句柄在多少毫秒内可以直接复用，过后重新从集群读一次状态。
   * 每次工具调用都要解析沙箱，不缓存的解析会在命令真正执行前先花掉一个 `kubectl` 进程和一次
   * API server 往返；并发会话会把这份开销成倍放大。取值要短到能及时发现沙箱被替换：
   * 过期的句柄指向一个已经不再服务的 Pod IP。默认 5000，与 `container-docker` 的同名字段同义。
   */
  sandboxCacheTtlMs?: number
  /**
   * 空闲多久后让该主体的沙箱自己退出，单位毫秒：provider 把它作为 `DSH_TOOL_EXEC_IDLE_MS`
   * 注入沙箱，容器据此判定「没有在途请求、且距上一次请求已超过预算」后自行退出，Pod 因此进入
   * 终态，由下一次启动的收尸清掉。宿主不自己计时：它看不见别的副本对这个沙箱的使用，而每一个
   * 请求都要到达容器。正在执行的命令不算空闲。省略则沙箱永不自行退出。
   * 与 `container-docker` 的同名字段同义。
   */
  idleTimeoutMs?: number
  /**
   * 沙箱内每次 exec 里**每条输出流**最多保留多少字节：provider 把它作为
   * `DSH_TOOL_EXEC_MAX_OUTPUT_BYTES` 注入沙箱，容器超过上界后继续读完这条流（停止读会让子进程
   * 在写满管道时阻塞），只保留末尾一段，并在结果里把该流标成已截断（见 `container-docker`
   * 的 `src/tool-exec.ts`，两个后端跑的是同一份服务）。上界只需高于宿主自己的结果上界
   * （`ctx.subprocess` 的每条流预算），它的用处是保护沙箱自己：原始流是容器先攒满、宿主才轮得到
   * 加界的，所以一条大输出命令能撑死沙箱。调低它会连带截断那些本来整段读得回来的大结果
   * （整份文件读取、`run_code` 自己 64 MiB 的载荷上界），所以它要留在部署里那些上界之上。
   * 与 `container-docker` 的同名字段逐字同义。默认 67108864。
   */
  maxOutputBytes?: number
  /**
   * 沙箱容器的内存上限，按 Kubernetes quantity 写法（如 `8Gi`）；省略则不限。
   *
   * 它管的是**命令自身**的内存，而不是被捕获的输出：`maxOutputBytes` 只约束 provider 留存的字节，
   * 一条在内存里排序大文件的命令照样能把容器撑到节点内存耗尽。不给上限的沙箱 Pod 落在 BestEffort，
   * 内核在内存耗尽时按 `oom_score_adj` 挑受害者，被挑中的可能是节点上任何与它无关的进程——
   * 沙箱里跑的是模型拼出来的命令，所以这里应当有界。
   */
  memoryLimit?: string
  /**
   * 沙箱容器的核数上限（整核数）；省略则不限。与 `container-docker` 的同名字段同义，
   * 只是写法换成 quantity：`2` 表示两核。
   */
  cpuLimit?: number
  /**
   * 沙箱 Pod 的节点标签选择器，形状同 k8s `spec.nodeSelector`。
   *
   * 省略（默认）即不写：沙箱由调度器按集群常规规则落点，与其它工作负载一致。
   */
  nodeSelector?: Record<string, string>
  /**
   * 沙箱 Pod 容忍的污点，形状同 k8s `spec.tolerations`。
   *
   * 省略（默认）即不写，节点污点照常生效：多节点集群里 master / control-plane 通常带
   * `node-role.kubernetes.io/control-plane:NoSchedule`，配一个 `[{ operator: 'Exists' }]`
   * 就等于允许沙箱落到控制面节点上。要无视某类污点必须由站点显式声明。
   */
  tolerations?: Record<string, unknown>[]
  /**
   * 沙箱 Pod 的亲和性，形状同 k8s `spec.affinity`。省略（默认）即不写；
   * 「沙箱与宿主同节点」这类约束用 `podAffinity` 显式表达，而不是由 provider 猜。
   */
  affinity?: Record<string, unknown>
}
