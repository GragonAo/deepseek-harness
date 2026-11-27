/**
 * 沙箱挂载表：一个 (租户, 用户) 的沙箱由哪些卷组成，以及挂载源之间的比较与补正。
 *
 * 两个容器 provider 必须给出同一张挂载表（容器里是 Pod 的卷，docker 里是 `-v`），所以同一个部署
 * 换后端时不需要改任何已配置的根。
 * @module @deepseek-ai/dsh-container-k8s/mounts
 */

import { posix } from 'node:path'
import type { Tenant } from '@deepseek-ai/dsh-tenant'
import { SANDBOX_CASE_MOUNT, SANDBOX_SESSIONS_MOUNT, SANDBOX_WORKSPACE_MOUNT, TENANT_SESSIONS_DIR_NAME, TENANT_SKILL_DIR_NAME, TENANT_USERS_DIR_NAME, TENANT_WORK_DIR_NAME } from '@deepseek-ai/dsh-tenant'
import { DEFAULT_DATA_READ_ONLY } from './config.ts'
import type { AssetMount, Config } from './config.ts'
import type { SandboxMount } from './pod-spec.ts'
/**
 * 挂载源比较前的归一。`posix.normalize` 会保留结尾的 `/`，而 `…/pyenv` 与 `…/pyenv/` 是同一条
 * 路径：按原文比较会让「同一个源写了两遍」看起来是两条，也让配置里一个多余的斜杠失配。
 * @param source - 宿主路径。
 * @returns 无结尾斜杠的归一化路径。
 */
export function assetKey(source: string): string {
  return posix.normalize(source).replace(/\/+$/, '')
}

/**
 * 判断 `candidate` 是 `root` 本身还是它的后代。
 * @param root - 祖先路径。
 * @param candidate - 待判断的路径。
 * @returns candidate 没有逃出 root 时为 true。
 */
export function isWithin(root: string, candidate: string): boolean {
  const rel = posix.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !posix.isAbsolute(rel))
}

/**
 * 解析一个 (租户, 用户) 沙箱的挂载来源。
 *
 * `hostPath` 模式下 source 会被原样用作沙箱内的路径。这条「两者相等」的不变式是
 * hostPath 模式的立足点：路径一旦不一致，kubelet 会凭空造出一个空目录，
 * 而空挂载与「本来就是空的」工作区无法区分。
 *
 * 设置 {@link Config.workspaceClaim} 后，租户自己的数据改从一个 ReadWriteMany claim
 * 提供。此时不要求任何节点路径存在，同一个 (租户, 用户) 可以在任意节点启动，
 * 租户与用户的切分由 claim 内的子路径承担，原本由宿主目录结构承担。
 *
 * 变的只是来源：两种模式下每个 mountPath 都一样，因此沙箱及其读取方解析出的各层地址
 * ——包括位于 `<workspaceRoot>/skills` 的 skill 层——都保持不变。
 *
 * 三层技能另外各挂一份到聚合根 `/opt/data/skills` 下的 `<kind>` 子目录：案件脚本遍历那个根
 * 去发现技能，而一次挂载只能把一个来源放到一个位置，所以层与层之间只能靠子目录分开。
 *
 * 每个 source 都必须位于 {@link Config.claimRoot} 之下，且这个解析是全有或全无的：
 * claim 部署会把每一层都从 claim 挂载，global、system、tools、Python 层也不例外；
 * 落在 root 之外的 source 会在加载时报错，而不是产出一个逃出 claim 的 `subPath`。
 *
 * workspace root 属于租户，因此由租户记录传入而不是从 provider 配置读取：
 * 一个 provider 实例服务所有租户，而每个租户各自拥有一棵工作区树。`/tools` 的来源同样
 * 优先取租户记录、缺省回落 {@link Config.toolsRoot}，与 `container-docker` 逐字同义。
 *
 * 这张挂载表就是 `container-docker` 的那张：挂载点逐条相同，只有把挂载交给容器运行时的方式
 * 不同（这里是 Pod 的卷，那里是 `-v`），因此同一个部署切后端时不需要改任何已配置的根。
 * @param config - provider 配置。
 * @param tenant - 当前租户记录；`workspaceRoot` 决定工作区各层从哪里挂，`toolsRoot` 决定 `/tools`。
 * @param subject - 已认证的 subject。
 * @returns 挂载列表，顺序稳定。
 */
export function sandboxMounts(config: Config, tenant: Pick<Tenant, 'workspaceRoot' | 'toolsRoot'>, subject: string): SandboxMount[] {
  const workspaceRoot = tenant.workspaceRoot
  const skillsPath = `${workspaceRoot}/${TENANT_SKILL_DIR_NAME}`
  const userCase = `${workspaceRoot}/${TENANT_USERS_DIR_NAME}/${subject}`
  const SKILLS_ROOT = '/opt/data/skills'
  // 技能层同时挂进一个聚合根，案件脚本遍历它来发现技能。一次挂载只能把一个来源放到一个位置，
  // 所以层与层之间用子目录分开——同名技能可能同时存在于多层。层名与 `skill-tier` 注册的 kind 相同。
  const tier = (source: string, kind: string): { source: string; mountPath: string; readOnly: boolean } =>
    ({ source, mountPath: `${SKILLS_ROOT}/${kind}`, readOnly: true })
  const caseReadOnly = config.caseReadOnly ?? DEFAULT_DATA_READ_ONLY
  const usersReadOnly = config.usersReadOnly ?? DEFAULT_DATA_READ_ONLY
  const sources: Array<{ source: string; mountPath: string; readOnly: boolean }> = [
    { source: `${userCase}/${TENANT_WORK_DIR_NAME}`, mountPath: SANDBOX_WORKSPACE_MOUNT, readOnly: false },
    // 会话工作目录与用户案件工作目录平级：同层就会让挂载 `/workspace` 顺带交出这个人所有会话的目录树。
    { source: `${userCase}/${TENANT_SESSIONS_DIR_NAME}`, mountPath: SANDBOX_SESSIONS_MOUNT, readOnly: false },
    { source: `${workspaceRoot}/${TENANT_WORK_DIR_NAME}`, mountPath: SANDBOX_CASE_MOUNT, readOnly: caseReadOnly },
    { source: skillsPath, mountPath: skillsPath, readOnly: true },
    tier(skillsPath, 'case'),
  ]
  if (config.usersRoot) {
    sources.push({ source: `${config.usersRoot}/${subject}/${TENANT_WORK_DIR_NAME}`, mountPath: '/global', readOnly: usersReadOnly })
    sources.push(tier(`${config.usersRoot}/${subject}/${TENANT_SKILL_DIR_NAME}`, 'user-global'))
  }
  if (config.systemRoot) {
    sources.push({ source: config.systemRoot, mountPath: config.systemRoot, readOnly: true })
    sources.push(tier(`${config.systemRoot}/${TENANT_SKILL_DIR_NAME}`, 'system'))
  }
  const toolsRoot = tenant.toolsRoot ?? config.toolsRoot
  if (toolsRoot !== undefined) sources.push({ source: toolsRoot, mountPath: '/tools', readOnly: true })
  if (config.pythonRoot) sources.push({ source: config.pythonRoot, mountPath: config.pythonRoot, readOnly: true })

  // 资产卷整块挂进来：卷内布局由部署的程序配置解释，provider 只保证「它在那儿、只读」。
  // 落在它里面的同路径层已经随整卷可见，单独的挂载是重复的，去掉它；
  // 挂到别处的（例如 `/opt/data/skills/system` 这类聚合根）仍要自己挂，subPath 相对卷根算。
  const assetsClaim = config.assetsClaim
  const assetsRoot = config.assetsRoot
  if ((assetsClaim === undefined) !== (assetsRoot === undefined)) {
    throw new Error('container-k8s: Config.assetsClaim and Config.assetsRoot must be set together.')
  }
  if (assetsRoot !== undefined) {
    // 卷内的同路径层去掉，整卷那条排在最前：它一旦挂上，下面的层就已经可见。
    const kept = sources.filter(m => !(m.mountPath === m.source && isWithin(assetsRoot, m.source)))
    sources.splice(0, sources.length, { source: assetsRoot, mountPath: assetsRoot, readOnly: true }, ...kept)
  }

  const claim = config.workspaceClaim
  const claimRoot = config.claimRoot
  if (!claim || !claimRoot) return withLocalMountPoint(sources.map(m => ({ kind: 'hostPath', ...m })), SKILLS_ROOT)
  for (const m of sources) {
    // 资产卷里的路径不属于工作区 claim，它们由下面对资产卷的那条分支投影。
    if (assetsRoot !== undefined && assetsClaim !== undefined && isWithin(assetsRoot, m.source)) continue
    if (!isWithin(claimRoot, m.source)) {
      throw new Error(
        `container-k8s: mount source '${m.source}' is outside claimRoot '${claimRoot}'. ` +
          'The claim mirrors that root, so every source must sit under it; widen claimRoot to a ' +
          'common ancestor of all configured roots.',
      )
    }
  }
  // 资产卷：命中清单的源换一块 claim 与一个 subPath，路径与只读性照旧，因此沙箱内看到的
  // 仍是同一个位置，只有内容由谁承载变了。
  const assets = new Map<string, AssetMount>()
  for (const asset of config.assetMounts ?? []) assets.set(assetKey(asset.source), asset)
  const applied = new Set<string>()
  const projected = sources.map((m) => {
    // 资产卷里的位置：同一块资产 claim，subPath 相对卷根算；卷根本身不带 subPath。
    if (assetsRoot !== undefined && assetsClaim !== undefined && isWithin(assetsRoot, m.source)) {
      const rel = posix.relative(assetsRoot, m.source)
      return {
        kind: 'claim' as const,
        claimName: assetsClaim,
        ...(rel === '' ? {} : { subPath: rel }),
        mountPath: m.mountPath,
        readOnly: m.readOnly,
      }
    }
    const key = assetKey(m.source)
    const asset = assets.get(key)
    if (!asset) {
      return {
        kind: 'claim' as const,
        claimName: claim,
        subPath: posix.relative(claimRoot, m.source),
        mountPath: m.mountPath,
        readOnly: m.readOnly,
      }
    }
    applied.add(key)
    return {
      kind: 'claim' as const,
      claimName: asset.claim,
      subPath: asset.subPath,
      mountPath: m.mountPath,
      readOnly: m.readOnly,
    }
  })
  // 配了却没有被任何源用上的条目是错配（路径打错、或那一层没配），静默忽略会把问题推到沙箱里。
  for (const source of assets.keys()) {
    if (!applied.has(source)) {
      throw new Error(
        `container-k8s: Config.assetMounts names '${source}', which is not one of this tenant's mount sources. ` +
          'It is applied by exact path match; fix the path or drop the entry.',
      )
    }
  }
  return withLocalMountPoint(projected, SKILLS_ROOT)
}

/**
 * 在第一个嵌在 `root` 之下的挂载前面插入一个容器本地可写空目录。
 *
 * 容器运行时先造出挂载目标再挂载，而目标落在另一个只读挂载里面时，那一步会被那个挂载的
 * `ro` 拒绝，Pod 因此永远进不了 `Running`。技能层的聚合根就是这种情况：它自己要挂在
 * `/case` 或 `/global` 里面，而那两层是只读的。租户层既然决定挂什么、挂到哪里，
 * 就要同时保证自己选的目标建得出来——把它交给镜像预先摆好同名目录，等于把这个约束
 * 押在一次构建上。
 * @param mounts - 已解析的挂载列表。
 * @param root - 需要成为可写父目录的容器内路径。
 * @returns 插入后的挂载列表；`root` 之下没有挂载时原样返回。
 */
export function withLocalMountPoint(mounts: SandboxMount[], root: string): SandboxMount[] {
  const first = mounts.findIndex(m => m.mountPath.startsWith(`${root}/`))
  if (first < 0) return mounts
  return [...mounts.slice(0, first), { kind: 'local', mountPath: root }, ...mounts.slice(first)]
}
