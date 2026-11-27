/**
 * External MCP server mounting, split into two tiers so that a conversation
 * never pays for a connection it does not already have.
 *
 * - The deployment-wide `system` list is mounted **once, at plugin startup**
 *   into the scope this plugin is applied to. Tool registrations resolve
 *   through the scope chain (nearest scope first), so every session sees those
 *   tools without a per-session mount, and a session that starts while a server
 *   is still connecting simply begins without that tool.
 * - A user's own rows are mounted into that agent's scope on `agent/created`,
 *   because the ambient user exists only while the agent is created and the
 *   user dimension must narrow what is visible. They mount under user-scoped
 *   names, so they can never collide with a system row.
 *
 * Nothing on this path waits. Startup kicks the system mount off in the
 * background, a session kicks its own mount off when it is created, and a
 * registry write re-mounts immediately rather than at the next step boundary.
 *
 * One race stays open, and it is one of ordering rather than of waiting: a
 * step's tool list is assembled *before* the `agent/pre-step` waterfall runs, so
 * a client that creates a session and sends its first message within the mount's
 * first hundred milliseconds loses that message's user-tier tools and sees them
 * from its second message on. A listener cannot close that gap — by the time it
 * runs, the list is built — which is why the mount starts at session creation
 * and no step is held.
 *
 * Two properties are enforced here rather than documented as hopes:
 *
 * - Fail closed. Tool registration is a scope registration, so a server that
 *   never mounted contributes no tool — never a half-populated one.
 * - Isolation. One user's server cannot fail the session: each mount is
 *   independent, a failed connection is logged and left out, and
 *   `failOnStartupError` stays false so a broken third-party endpoint never
 *   turns into a broken agent.
 *
 * ## When a change takes effect
 *
 * Registering, editing, or removing a server is a **live** operation. The
 * registry announces every durable write and this plugin re-mounts at once, so
 * a server a user just added starts connecting immediately instead of at their
 * next prompt. The trade-off is deliberate: a tool can disappear while a turn
 * streams, which surfaces as one failed tool call rather than as a user who
 * waits for a write they already made.
 *
 * ## What a slow or dead server costs
 *
 * One background connection attempt and a warning line, on the session that
 * holds the bad row. The client keeps retrying on its own reconnect policy, so a
 * server that comes up later joins without holding up a turn, and
 * `maxServersPerAgent` bounds how many rows either tier can contribute to one
 * session's tool list. No step waits for any of it.
 *
 * @module @deepseek-ai/dsh-mcp-external
 */

import z from '@deepseek-ai/schemastery'
import type Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { effectiveServers } from '@deepseek-ai/dsh-mcp-servers'
import type { EffectiveMcpServer, McpServerStore } from '@deepseek-ai/dsh-mcp-servers'
import { currentUser } from '@deepseek-ai/dsh-tenant'
import { capTier, closeBook, emptyBook, enqueue, reconcileTier } from './reconcile.ts'
export { toClientConfig } from './resolve.ts'
import type { AgentState, ConnectServer, MountInternals, MountReporter, ResolvedConfig } from './types.ts'
export type { AgentState, ConnectServer, MountInternals, MountBook, MountedConnection, MountReporter, ResolvedConfig } from './types.ts'

/** Cordis plugin name. */
export const name = 'mcp-external'

/** The registry must exist before a session can be given any server. */
export const inject = ['mcpServers']

/** Default cap on servers one tier contributes to a session. */
const DEFAULT_MAX_SERVERS_PER_AGENT = 16

/** Default per-tool-call timeout when a registry row does not set one. */
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000

/** Mounting configuration. */
export interface Config {
  /**
   * Maximum servers one tier contributes to a session's tool list: the system
   * list, and separately a user's own list. A model-facing tool list is a
   * context budget, so the tail of each tier is dropped (with a warning) rather
   * than silently crowding out everything else.
   */
  maxServersPerAgent?: number
  /** Per-tool-call timeout applied to a row that does not set its own (milliseconds). */
  toolCallTimeoutMs?: number
}

/** Validate the mounting configuration. */
export const Config: Schema<Config> = z.object({
  maxServersPerAgent: z.natural().min(1).max(64).default(DEFAULT_MAX_SERVERS_PER_AGENT)
    .description('Maximum external MCP servers either tier contributes to one session.'),
  toolCallTimeoutMs: z.natural().min(1).default(DEFAULT_TOOL_CALL_TIMEOUT_MS)
    .description('Per-tool-call timeout applied to a registry row that does not set its own.'),
})
/**
 * Resolve configuration defaults.
 * @param config - validated configuration, possibly partial.
 * @returns the same configuration with every default filled in.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  return {
    maxServersPerAgent: config.maxServersPerAgent ?? DEFAULT_MAX_SERVERS_PER_AGENT,
    toolCallTimeoutMs: config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS,
  }
}


/**
 * The deployment-wide servers, mounted once at startup and shared by every
 * session through the scope chain.
 * @param store - the registry.
 * @returns the enabled system rows, each carrying the name it mounts under.
 */
export function systemServers(store: McpServerStore): EffectiveMcpServer[] {
  return effectiveServers(store.system(), [], '')
}

/**
 * The servers one session mounts for itself: exactly the rows its user owns,
 * which the system tier cannot contain and whose names cannot collide with it.
 * @param store - the registry.
 * @param userId - the session's user, or undefined outside a user scope.
 * @returns the enabled rows that user owns.
 */
export function userServers(store: McpServerStore, userId: string | undefined): EffectiveMcpServer[] {
  if (userId === undefined) return []
  return effectiveServers([], store.user(userId), userId)
}

/**
 * Mount one session's own servers into that session's scope.
 *
 * This is the only per-session mount: the system tier already lives in an outer
 * scope, so a session that has no rows of its own mounts nothing at all.
 * @param ctx - the plugin context, used for logging.
 * @param agent - the session whose scope receives the registrations.
 * @param store - the registry.
 * @param config - resolved mounting configuration.
 * @param internals - test hooks; production omits them.
 * @returns the state holding the mounts, for a caller that wants to reconcile it later.
 */
export async function mountAgent(
  ctx: Context,
  agent: Agent,
  store: McpServerStore,
  config: ResolvedConfig,
  internals: MountInternals = {},
): Promise<AgentState> {
  const user = currentUser()
  const state: AgentState = {
    agent,
    userId: user === undefined ? undefined : String(user),
    book: emptyBook(),
  }
  const connect: ConnectServer = internals.connect ?? ((target, client) => target.plugin(McpClient, client))
  // No queue to wait on here: this call owns a fresh book.
  const pass = reconcileTier(
    ctx,
    agent.ctx,
    capTier(ctx, userServers(store, state.userId), config),
    state.book,
    config,
    connect,
    (mountName, outcome) => {
      store.reportMount(mountName, outcome)
    },
  )
  // The caller still learns about a failed reconcile, so a test can observe it.
  await pass
  return state
}

/**
 * Mount the system tier at startup, mount each session's own servers as it is
 * created, and re-mount both as soon as the registry changes.
 *
 * No step waits for a mount: a conversation whose servers are slow or dead
 * starts immediately, and a server that connects later simply joins the request
 * after the next mount pass.
 * @param ctx - Cordis context carrying the registry.
 * @param config - mounting configuration.
 * @param internals - test hooks; production omits them.
 */
export function apply(ctx: Context, config: Config = {}, internals: MountInternals = {}): void {
  const resolved = resolveConfig(config)
  // `mcpServers` is a declared inject; `ctx.get` reads the service store so a
  // direct (non-Loader) construction resolves it too. Absent it, fail loud.
  const store = ctx.get('mcpServers')
  if (store === undefined) {
    throw new Error(
      '@deepseek-ai/dsh-mcp-external requires ctx.mcpServers '
      + '(load a registry provider, e.g. @deepseek-ai/dsh-mcp-servers-postgres)',
    )
  }
  const connect: ConnectServer = internals.connect ?? ((target, client) => target.plugin(McpClient, client))
  const report: MountReporter = (mountName, outcome) => {
    store.reportMount(mountName, outcome)
  }
  const system = emptyBook()
  const agents = new Map<string, AgentState>()

  /** Re-mount the system tier; never awaited by a caller. */
  const remountSystem = (): void => {
    void enqueue(system, () => reconcileTier(
      ctx, ctx, capTier(ctx, systemServers(store), resolved), system, resolved, connect, report,
    )).catch((error: unknown) => {
      ctx.logger.warn(`mcp-external: system servers could not be reconciled: ${String(error)}`)
    })
  }

  /**
   * Re-mount one session's own servers; never awaited by a caller.
   */
  const remountAgent = (state: AgentState): void => {
    const pass = enqueue(state.book, () => reconcileTier(
      ctx, state.agent.ctx, capTier(ctx, userServers(store, state.userId), resolved), state.book, resolved, connect, report,
    ))
    void pass.catch((error: unknown) => {
      ctx.logger.warn(`mcp-external: session servers could not be reconciled: ${String(error)}`)
    })
  }

  // Startup: the deployment-wide tier connects while the host is coming up, so
  // the first session already resolves those tools through the scope chain.
  ctx.effect(() => {
    remountSystem()
    return () => {
      void closeBook(ctx, system, report)
    }
  }, 'mcp-external: system mounts')

  ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
    const user = currentUser()
    const state: AgentState = {
      agent,
      userId: user === undefined ? undefined : String(user),
      book: emptyBook(),
    }
    agents.set(agent.id, state)
    remountAgent(state)
  }, { global: true }), 'mcp-external: per-session mount')

  // A registry write re-mounts at once rather than at a step boundary: a server
  // a user just added starts connecting immediately, and one they removed stops
  // being offered on the next request that reads the tool list.
  ctx.effect(() => store.subscribe(() => {
    remountSystem()
    for (const state of agents.values()) remountAgent(state)
  }), 'mcp-external: registry subscription')

  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
    // The mounts themselves are scope registrations and go with the agent; this
    // only stops the registry from tracking a session that no longer exists.
    agents.delete(agent.id)
  }, { global: true }), 'mcp-external: session bookkeeping')
}
