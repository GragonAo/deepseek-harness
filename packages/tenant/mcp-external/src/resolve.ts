/**
 * 把一个注册表行映射成 MCP 客户端的连接配置。
 * @module @deepseek-ai/dsh-mcp-external/resolve
 */

import type { StreamableHttpConfig } from '@deepseek-ai/dsh-mcp-client'
import type { EffectiveMcpServer } from '@deepseek-ai/dsh-mcp-servers'
import type { ResolvedConfig } from './types.ts'
/**
 * Map one registry row onto an MCP client configuration.
 *
 * `failOnStartupError` is always false: a third-party endpoint an operator or a
 * user typed must never be able to reject an agent's activation.
 * @param server - effective row, carrying the name it mounts under.
 * @param config - resolved mounting configuration.
 * @returns the client configuration for that row.
 */
export function toClientConfig(server: EffectiveMcpServer, config: ResolvedConfig): StreamableHttpConfig {
  const client: StreamableHttpConfig = {
    transport: 'streamable-http',
    serverName: server.mountName,
    url: server.url,
    headers: server.headers,
    toolCallTimeoutMs: server.timeoutMs ?? config.toolCallTimeoutMs,
    failOnStartupError: false,
  }
  if (server.toolConcurrency !== undefined) client.toolConcurrency = server.toolConcurrency
  return client
}
