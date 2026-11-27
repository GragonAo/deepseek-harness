/**
 * 租户面的磁盘供给：建出部署级与租户级的目录树，以及把一个被移除租户的目录搬进归档。
 *
 * 这些目录必须在沙箱启动之前就存在：容器运行时会把缺失的绑定源**静默建成空目录**，于是「启动成功」
 * 换来的是一个空挂载，故障出现在下游。本模块只做文件系统这一件事，不碰注册表、不碰记录存储。
 *
 * @module @deepseek-ai/dsh-tenant-admin/provisioning
 */

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tenantDirectories } from '@deepseek-ai/dsh-tenant'
import type { Tenant } from '@deepseek-ai/dsh-tenant'
import type { TenantSchemaLifecycle } from './schema.ts'

/** 目录供给与归档依赖的部署级取值。 */
export interface ProvisioningDeps {
  /** 每租户存储分区的生命周期；未挂载持久化时缺省。 */
  readonly lifecycle?: TenantSchemaLifecycle | undefined
  /** 跨案件用户根，每个成员在它下面各有一份三层目录。 */
  readonly usersRoot?: string | undefined
  /** 归档根；缺省时落在租户 `dataRoot` 下的 `.archived`。 */
  readonly archiveRoot?: string | undefined
  /** 部署共享的 system 技能层根。 */
  readonly systemRoot?: string | undefined
  /** 部署的 Python 环境根。 */
  readonly pythonRoot?: string | undefined
}

/**
 * 建一批目录，各自带父目录。
 * @param dirs - 要建的目录。
 */
export async function ensureDirectories(dirs: readonly string[]): Promise<void> {
  await Promise.all(dirs.map(dir => fs.mkdir(dir, { recursive: true })))
}

/**
 * 建出部署级的两个根：system 技能层与 Python 环境。两者不属于任何租户，但沙箱从它们挂载。
 * @param deps - 部署级取值。
 */
export async function provisionDeploymentRoots(deps: ProvisioningDeps): Promise<void> {
  await ensureDirectories(tenantDirectories({ systemRoot: deps.systemRoot, pythonRoot: deps.pythonRoot }))
}

/**
 * 供给一个租户：它的存储分区，以及它和它每个成员在宿主上的目录树。
 * @param deps - 部署级取值。
 * @param record - 租户记录。
 */
export async function provisionTenant(deps: ProvisioningDeps, record: Tenant): Promise<void> {
  await deps.lifecycle?.provision(record.id)
  await provisionTenantDirectories(deps, record)
}

/**
 * 只建出一个租户的宿主目录树，不碰它的存储分区。
 *
 * `hydrate` 走这条：分区属于自己的生命周期，重放一次持久记录不该再起一次。
 * @param deps - 部署级取值。
 * @param record - 租户记录。
 */
export async function provisionTenantDirectories(deps: ProvisioningDeps, record: Tenant): Promise<void> {
  await ensureDirectories(tenantDirectories({
    dataRoot: record.dataRoot,
    workspaceRoot: record.workspaceRoot,
    toolsRoot: record.toolsRoot,
    usersRoot: deps.usersRoot,
    archiveRoot: deps.archiveRoot,
    systemRoot: deps.systemRoot,
    pythonRoot: deps.pythonRoot,
    members: record.members,
  }))
}

/**
 * 建出一个主体的宿主目录：沙箱挂到 `/workspace` 的那份用户案件工作区，以及 `usersRoot` 下的
 * `/global` 三层。两者都是绑定挂载源，所以必须在这里建出来，不能留给沙箱启动。
 * @param deps - 部署级取值。
 * @param subject - 要建目录的主体。
 * @param workspaceRoot - 接纳它的租户的工作区根；只有 {@link usersEnsure} 这类「还没有任何租户
 *   接纳过这个人」的调用会缺省它，那时没有可点名的每租户目录。
 */
export async function provisionUserDirectories(
  deps: ProvisioningDeps,
  subject: string,
  workspaceRoot?: string,
): Promise<void> {
  await ensureDirectories(tenantDirectories({ workspaceRoot, usersRoot: deps.usersRoot, members: [subject] }))
}

/**
 * 把一个被移除租户的目录搬到归档根之下，数据保持完整。
 *
 * 两块目录进同一个带时间戳的槽位，所以「只归档了其中一块」不是这里会留下的状态。
 * @param deps - 部署级取值。
 * @param record - 被移除的租户记录。
 */
export async function archiveTenantDirectories(deps: ProvisioningDeps, record: Tenant): Promise<void> {
  const root = deps.archiveRoot ?? join(record.dataRoot, '.archived')
  const stamp = `${String(record.id)}-${Date.now()}`
  await fs.mkdir(join(root, stamp), { recursive: true })
  const sources: Array<[label: string, source: string]> = [
    ['data', record.dataRoot],
    ['workspace', record.workspaceRoot],
  ]
  for (const [label, source] of sources) {
    await moveIntoArchive(source, join(root, stamp, label))
  }
}

/**
 * 把一个目录搬进它在归档根下的槽位。
 *
 * 只吞 `ENOENT`：槽位的父目录刚建过，所以这个失败只可能意味着源目录已经不在，而「目录已不在的租户
 * 仍照常归档剩下的东西」是对的。其余错误码一律抛给调用方——`remove` 只在它返回之后才答
 * `{ removed: true }`，吞掉一个就等于报告了一次没发生的归档。
 *
 * `EXDEV` 在这里是正常结果而不是故障：归档根与租户的根在容器化部署里是两块独立的绑定挂载源，
 * `rename(2)` 拒绝跨文件系统链接目录。这时退化成 `mv` 对同一输入所做的「先复制再删除」：复制保留
 * 文件模式与时间戳、符号链接原样保留，所以树里的相对链接在归档位置仍然可解析；源目录只在复制完成
 * 之后才删除，因此中途失败的复制会把租户的数据留在原处。
 * @param source - 要搬走的租户目录。
 * @param destination - 它在归档根下的槽位，父目录已存在。
 */
async function moveIntoArchive(source: string, destination: string): Promise<void> {
  try {
    await fs.rename(source, destination)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code !== 'EXDEV') throw error
    await fs.cp(source, destination, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
    await fs.rm(source, { recursive: true, force: true })
  }
}
