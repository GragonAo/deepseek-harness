/**
 * 挂载簿的协调：把「这一层现在应该挂哪些 server」与「已经挂着哪些」对齐，并把淘汰与失败收干净。
 *
 * 协调是幂等的：同一个目标集合重复跑不会重连已经正确的连接；淘汰先断开再上报，失败只记一行警告并
 * 让那个 server 缺席，而不是让整个会话失败。
 * @module @deepseek-ai/dsh-mcp-external/reconcile
 */

import type { Context } from '@deepseek-ai/cordis'
import type { EffectiveMcpServer, McpMountReport } from '@deepseek-ai/dsh-mcp-servers'
import type { ConnectServer, MountBook, MountedConnection, MountReporter, ResolvedConfig } from './types.ts'
import { toClientConfig } from './resolve.ts'
/**
 * What a mount was created from. Two fingerprints that match mean the live mount
 * can be kept as it is; anything else means it has to be torn down and redone —
 * the client has no in-place way to move to a different endpoint or credential.
 * @param server - effective row.
 * @param config - resolved mounting configuration.
 * @returns a stable string covering everything the mount depends on.
 */
function fingerprintOf(server: EffectiveMcpServer, config: ResolvedConfig): string {
  return JSON.stringify([
    server.url,
    Object.entries(server.headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    server.timeoutMs ?? config.toolCallTimeoutMs,
    server.toolConcurrency ?? null,
  ])
}

/**
 * Cap one tier and report the drop, so a full tool list never silently looks
 * complete.
 * @param ctx - the plugin context, used for logging.
 * @param available - everything the tier resolved.
 * @param config - resolved mounting configuration.
 * @returns the rows this tier contributes.
 */
export function capTier(ctx: Context, available: EffectiveMcpServer[], config: ResolvedConfig): EffectiveMcpServer[] {
  if (available.length <= config.maxServersPerAgent) return available
  ctx.logger.warn(
    `mcp-external: ${String(available.length)} servers are in effect but only ${String(config.maxServersPerAgent)} are mounted `
    + '(maxServersPerAgent); raise the limit or register fewer servers',
  )
  return available.slice(0, config.maxServersPerAgent)
}

/**
 * Tear one mount down, reporting rather than propagating a failed unmount: a
 * server that refuses to close must not stop the others from being reconciled.
 * @param ctx - the plugin context, used for logging.
 * @param name - mount name being closed.
 * @param connection - the live mount.
 */
async function closeMount(ctx: Context, name: string, connection: MountedConnection): Promise<void> {
  try {
    await connection.dispose()
  } catch (error) {
    ctx.logger.warn(
      `mcp-external: server "${name}" did not unmount cleanly: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Tear a whole tier down. Used at disposal, where every mount goes at once.
 * @param ctx - the plugin context, used for logging.
 * @param book - the tier to empty.
 * @param report - where each cleared outcome is published.
 */
export async function closeBook(ctx: Context, book: MountBook, report: MountReporter): Promise<void> {
  for (const [name, { connection }] of [...book.mounted]) {
    book.mounted.delete(name)
    await closeMount(ctx, name, connection)
  }
  for (const name of [...book.reported]) {
    book.reported.delete(name)
    report(name, undefined)
  }
}

/**
 * Bring one tier in line with a server list: connect what is new, reconnect what
 * changed, disconnect what is gone, and leave untouched what is still exactly
 * what it was.
 *
 * Callers do not await the connections — the returned promise settles when the
 * tier has finished reconciling, which is a background concern, not a request's.
 * @param ctx - the plugin context, used for logging.
 * @param target - the scope the mounts register into.
 * @param servers - the rows this tier should hold.
 * @param book - the tier's current mounts; updated in place.
 * @param config - resolved mounting configuration.
 * @param connect - how one server is connected.
 * @param report - where each attempt's outcome is published.
 */
export async function reconcileTier(
  ctx: Context,
  target: Context,
  servers: EffectiveMcpServer[],
  book: MountBook,
  config: ResolvedConfig,
  connect: ConnectServer,
  report: MountReporter,
): Promise<void> {
  const wanted = new Map(servers.map(server => [server.mountName, server]))

  for (const [name, { connection }] of [...book.mounted]) {
    if (wanted.has(name)) continue
    book.mounted.delete(name)
    await closeMount(ctx, name, connection)
  }
  // A row that failed left no mount behind, so forgetting its outcome cannot ride
  // on the mount teardown above.
  for (const name of [...book.reported]) {
    if (wanted.has(name)) continue
    book.reported.delete(name)
    book.outcomes.delete(name)
    report(name, undefined)
  }

  await Promise.all([...wanted].map(async ([name, server]) => {
    const fingerprint = fingerprintOf(server, config)
    const current = book.mounted.get(name)
    if (current !== undefined) {
      if (current.fingerprint === fingerprint) return
      book.mounted.delete(name)
      await closeMount(ctx, name, current.connection)
    }
    /** Record one outcome here and in the registry, so the two never disagree. */
    const publish = (outcome: McpMountReport): void => {
      book.outcomes.set(name, outcome)
      book.reported.add(name)
      report(name, outcome)
    }
    book.outcomes.delete(name)
    const connection = connect(target, toClientConfig(server, config))
    book.mounted.set(name, { fingerprint, connection })
    // The connector publishes its own connection state, and it arrives during
    // activation: subscribing before the mount settles is what keeps a refused
    // endpoint from being reported as mounted once activation succeeds anyway.
    connection.ctx?.on('mcp/client-state', (event) => {
      if (event.serverName !== name) return
      publish(event.state === 'up'
        ? { state: 'mounted', at: new Date().toISOString() }
        : { state: 'failed', error: event.error ?? 'connection down', at: new Date().toISOString() })
    })
    try {
      await connection
      // Activation is the connector's word only when it published nothing.
      if (!book.outcomes.has(name)) publish({ state: 'mounted', at: new Date().toISOString() })
    } catch (error) {
      // A mount that never came up is not "mounted": leaving it recorded would
      // make every later reconcile consider it done and never retry.
      book.mounted.delete(name)
      const reason = error instanceof Error ? error.message : String(error)
      publish({ state: 'failed', error: reason, at: new Date().toISOString() })
      ctx.logger.warn(
        `mcp-external: ${server.origin} server "${server.serverName}" (${server.mountName}) could not be mounted: ` + String(error),
      )
    }
  }))
}

/**
 * A tier with nothing mounted yet.
 * @returns the empty book.
 */
export function emptyBook(): MountBook {
  return { mounted: new Map(), reported: new Set(), outcomes: new Map(), queue: Promise.resolve() }
}

/**
 * Run `work` after whatever this tier is already doing, so two reconciles of the
 * same tier never interleave. The returned promise reports `work`'s own failure;
 * the queued tail swallows it so one bad reconcile cannot poison the next.
 * @param book - the tier to serialize on.
 * @param work - the reconcile to run.
 * @returns `work`'s result.
 */
export function enqueue(book: MountBook, work: () => Promise<void>): Promise<void> {
  const next = book.queue.then(work, work)
  book.queue = next.catch(() => {})
  return next
}
