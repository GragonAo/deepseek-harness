/**
 * 绑定挂载：一个挂载在 `docker run -v` 下的参数形态，以及挂载源缺失时的诊断。
 *
 * 挂载源必须在宿主上先检查：容器运行时会把缺失的绑定源**静默建成空目录**，于是「启动成功」换来的是
 * 一个空挂载，故障因此出现在下游。
 * @module @deepseek-ai/dsh-container-docker/mounts
 */

import type { Tenant, UserId } from '@deepseek-ai/dsh-tenant'

/** One bind mount a sandbox is started with. */
export interface MountSource {
  /** Host absolute path the container runtime resolves. */
  source: string
  /** Path inside the container the source is mounted at. */
  target: string
  /** Whether the mount is read-only. */
  readOnly: boolean
}
/**
 *
 * The `docker run -v` argument one mount contributes.
 * @param mount - 一个挂载。
 * @returns `docker run -v` 的参数。
 */
export function mountArgument(mount: MountSource): string {
  return `${mount.source}:${mount.target}${mount.readOnly ? ':ro' : ''}`
}
/**
 * The diagnostic for a start whose bind-mount sources this host does not have.
 *
 * Docker creates a missing bind-mount source as an empty directory, so a start
 * that skipped this check reports success and hands the subject an empty mount.
 * The tenant and the member are part of the message because they are what an
 * operator needs to find the directory: the per-tenant sources are that pair's.
 *
 * @param missing - the mounts whose host source is absent.
 * @param tenant - the tenant whose sandbox was about to start.
 * @param user - the subject whose sandbox was about to start.
 * @returns the message naming every missing source, the container path it was for, and both sides of the (tenant, member) pair.
 */
export function missingMountMessage(missing: readonly MountSource[], tenant: Tenant, user: UserId): string {
  const listed = missing.map(mount => `'${mount.source}' (for '${mount.target}')`).join(', ')
  const noun = missing.length === 1 ? 'bind-mount source' : 'bind-mount sources'
  const verb = missing.length === 1 ? 'is' : 'are'
  return `container-docker: refusing to start the sandbox of tenant '${String(tenant.id)}' member '${user}': ${noun} ${listed} ${verb} missing on this host. `
    + 'Docker creates a missing bind-mount source as an empty directory, so the start would report success and hand that subject an empty mount. '
    + "Create each path on the host, or drop the configuration that names it: tenant-admin creates '<workspaceRoot>/<tier>' and '<workspaceRoot>/users/<subject>' on tenant create and member add, "
    + "and the deployment owns 'usersRoot', 'systemRoot', 'pythonRoot', and the '/tools' root — a tenant's own 'toolsRoot', or the provider-wide fallback of the same name."
}
