/**
 * 外部 MCP 挂载的公开类型：配置、已解析配置、连接与上报的回调签名，以及挂载簿与每个 agent 的状态。
 *
 * 本模块只有类型，没有运行时代码。
 * @module @deepseek-ai/dsh-mcp-external/types
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { McpMountReport } from '@deepseek-ai/dsh-mcp-servers'
import type { StreamableHttpConfig } from '@deepseek-ai/dsh-mcp-client'
/** Mounting configuration with defaults resolved. */
export interface ResolvedConfig {
  /** See {@link Config.maxServersPerAgent}. */
  maxServersPerAgent: number
  /** See {@link Config.toolCallTimeoutMs}. */
  toolCallTimeoutMs: number
}

/**
 * One live mount: the plugin fiber created for a server, which can be awaited
 * (it settles once the connection is up or has failed) and disposed (which
 * unregisters that server's tools).
 */
export type MountedConnection = PromiseLike<unknown> & {
  /** Unregister the server's tools and close its connection. */
  dispose(): Promise<void> | void
  /**
   * The mount's own context, when the connector exposes one. Subscribing to it
   * is how this plugin hears a connection failure that activation itself does
   * not report (`failOnStartupError` is false, so a refused endpoint still
   * activates). Absent for a connector that publishes nothing.
   */
  readonly ctx?: Context
}

/**
 * How one server is connected. Production mounts the MCP client plugin into the
 * target scope; a test substitutes its own connector so it can assert which
 * servers went where without opening connections.
 */
export type ConnectServer = (target: Context, config: StreamableHttpConfig) => MountedConnection

/**
 * Where a mount outcome is published. Production writes it to the registry, so
 * the configuration surface can distinguish "connected" from "configured, but
 * the endpoint failed" instead of presenting both as mounted.
 */
export type MountReporter = (mountName: string, report: McpMountReport | undefined) => void

/** Non-serializable hooks for tests; production omits them. */
export interface MountInternals {
  /** Replaces the MCP client mount. */
  connect?: ConnectServer
}

/**
 * One tier's mounts, keyed by mount name, plus the serialization that keeps two
 * reconciles of the same tier from interleaving.
 */
export interface MountBook {
  /** Live mounts by mount name, with the fingerprint each was created from. */
  readonly mounted: Map<string, { fingerprint: string; connection: MountedConnection }>
  /**
   * Mount names this tier published an outcome for, mounted or failed. A failed
   * row leaves no live mount, so this is what lets a later reconcile forget the
   * name once its row goes away.
   */
  readonly reported: Set<string>
  /** The outcome last published per mount name, so a connector's own report wins. */
  readonly outcomes: Map<string, McpMountReport>
  /** Settles when the last queued reconcile has finished. */
  queue: Promise<void>
}

/**
 * What the plugin remembers about one live session: who it is for and which of
 * that user's own servers it has mounted.
 */
export interface AgentState {
  /** The session these mounts belong to. */
  readonly agent: Agent
  /** The session's user, captured where the ambient scope was still in reach. */
  readonly userId: string | undefined
  /** The mounts this session holds. */
  readonly book: MountBook
}
