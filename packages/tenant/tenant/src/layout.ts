/**
 * 租户面在宿主磁盘上的目录约定，以及沙箱内的挂载点与工作目录。
 *
 * 建目录与出挂载表必须认同一份名字：两边各写一份，就会有一边悄悄漏掉一层，而容器运行时会把缺失的
 * 绑定源静默建成空目录，故障因此出现在下游。
 * @module @deepseek-ai/dsh-tenant/layout
 */

import { join, posix } from 'node:path'
import type { TenantLayoutInput } from './types.ts'

/**
 * 每个 owner 层（案件、用户×案件、全局用户）里「工作目录」这一层的目录名。
 *
 * 工作目录永远是叶子，与同级的层目录（`config`/`skills`/`tools`）平级：挂载工作目录因此不会顺带
 * 交出技能与配置树。
 */
export const TENANT_WORK_DIR_NAME = 'work'

/** 成员工作区在 `workspaceRoot` 下的目录名。 */
export const TENANT_USERS_DIR_NAME = 'users'

/**
 * 会话工作目录在 `workspaceRoot` 下的目录名。
 *
 * 与用户案件工作目录平级而不是同层：会话目录是正在被编辑的工作副本，同层时挂载 `/workspace`
 * 就等于顺带交出这个人所有会话的目录树。
 */
export const TENANT_SESSIONS_DIR_NAME = 'sessions'

/** 技能层在每个 owner 根下的目录名。 */
export const TENANT_SKILL_DIR_NAME = 'skills'

/** 每个 owner 根下维护的三层目录。 */
export const TENANT_TIER_DIRS = ['config', TENANT_SKILL_DIR_NAME, 'tools'] as const

/** 案件工作目录在沙箱内的挂载点，只读；源是 `<workspaceRoot>/work`。 */
export const SANDBOX_CASE_MOUNT = '/case'

/** 用户案件工作区在沙箱内的挂载点；源是 `<workspaceRoot>/users/<subject>/work`。 */
export const SANDBOX_WORKSPACE_MOUNT = '/workspace'

/**
 * 会话目录在沙箱内的挂载点；源是 `<workspaceRoot>/users/<subject>/sessions`。
 *
 * 不能落在 {@link SANDBOX_WORKSPACE_MOUNT} 里面：那样挂载用户案件工作区就把这个人所有会话的目录
 * 一起交了出去。
 */
export const SANDBOX_SESSIONS_MOUNT = '/sessions'

/** 沙箱内一次 exec 的环境变量：值是那个会话工作目录在沙箱内的绝对路径。 */
export const SANDBOX_WORKDIR_ENV = 'DSH_WORKDIR'

/** 受管 `DSH_*` 组里的会话 id；这个键的所有者是 `@deepseek-ai/dsh-shell-env`。 */
const DSH_SESSION_ID_ENV = 'DSH_SESSION_ID'

/** 会话 id 可以作为目录名的形状：会话 id 直接成为路径分量，所以不接受能跳出工作目录的相对路径。 */
const SESSION_DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * 一次沙箱命令的会话工作目录：`<SANDBOX_SESSIONS_MOUNT>/<会话 id>`。
 *
 * 每个会话因此各有一层目录，不与同一个人的其他会话抢同一层，也不混进他的案件工作区；它落在挂载进来
 * 的会话根上，容器销毁后仍然在。容器本地的 `workDir` 做不到这一点：那一层属于沙箱，在同一个人的
 * 所有会话之间共享，并且随容器一起消失。
 * @param env - 这次 exec 的环境变量；受管 `DSH_*` 组由 `dsh-shell-env` 写入。
 * @returns 沙箱内的绝对路径；这次 exec 不带会话、或会话 id 不能当目录名时为 `undefined`。
 */
export function sandboxSessionDir(env: Readonly<Record<string, string>> | undefined): string | undefined {
  return sandboxSessionDirOf(env?.[DSH_SESSION_ID_ENV])
}

/**
 * 由会话 id 直接得到它在沙箱里的工作目录，与 {@link sandboxSessionDir} 逐字一致。
 *
 * 会话 id 不经 env 也能拿到时（例如文件面在自己的调用上下文里读到当前会话）走这里：同一个会话的
 * 命令与文件读写必须落在同一层。
 * @param sessionId - 会话 id。
 * @returns 沙箱内的绝对路径；没有会话、或会话 id 不能当目录名时为 `undefined`。
 */
export function sandboxSessionDirOf(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || !SESSION_DIR_NAME.test(sessionId)) return undefined
  return posix.join(SANDBOX_SESSIONS_MOUNT, sessionId)
}

/**
 * 一个租户及其成员在宿主磁盘上需要存在的每一个目录。
 *
 * 这是建目录与出挂载表共用的唯一清单：沙箱的挂载源正是这批路径。父目录先于子目录，重复项只出现一次。
 * @param input - 租户记录、成员与配置里那些根。
 * @returns 需要存在的宿主目录，顺序稳定。
 */
export function tenantDirectories(input: TenantLayoutInput): string[] {
  const dirs: string[] = []
  const add = (dir: string | undefined): void => {
    if (dir !== undefined && !dirs.includes(dir)) dirs.push(dir)
  }

  add(input.dataRoot)
  add(input.archiveRoot)
  add(input.toolsRoot)
  // 部署级的两个根不属于任何租户，但沙箱从它们挂载，所以也要存在。各自只出沙箱实际挂载的那个
  // 路径：system 根下是技能层，Python 环境根就是挂载点本身。
  if (input.systemRoot !== undefined) {
    add(input.systemRoot)
    add(join(input.systemRoot, TENANT_SKILL_DIR_NAME))
  }
  add(input.pythonRoot)
  if (input.workspaceRoot !== undefined) {
    add(input.workspaceRoot)
    add(join(input.workspaceRoot, TENANT_WORK_DIR_NAME))
    for (const tier of TENANT_TIER_DIRS) add(join(input.workspaceRoot, tier))
  }
  for (const subject of input.members ?? []) {
    if (input.workspaceRoot !== undefined) {
      // 用户案件目录下三样东西各占一层：工作目录（可写的工作副本）与会话目录平级，
      // 所以挂载工作目录看不见会话目录树。
      add(join(input.workspaceRoot, TENANT_USERS_DIR_NAME, subject))
      add(join(input.workspaceRoot, TENANT_USERS_DIR_NAME, subject, TENANT_WORK_DIR_NAME))
      add(join(input.workspaceRoot, TENANT_USERS_DIR_NAME, subject, TENANT_SESSIONS_DIR_NAME))
    }
    if (input.usersRoot === undefined) continue
    add(join(input.usersRoot, subject))
    add(join(input.usersRoot, subject, TENANT_WORK_DIR_NAME))
    for (const tier of TENANT_TIER_DIRS) add(join(input.usersRoot, subject, tier))
  }
  return dirs
}
