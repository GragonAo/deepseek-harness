/**
 * 运维控制台路由：`GET /console` 返回一份自包含页面，用它驱动载体自己暴露的 bearer 认证 `/api` 面，
 * 因此不必先照线协议写一个客户端就能手动演练部署。
 *
 * 页面与 `/api` 同源，因为载体不应答 CORS 预检——放在别的源上的页面根本到不了 API。它没有构建步骤、
 * 不加载任何外部资源，所以在没有出网的宿主上同样可用。
 *
 * 与 `/swagger` 一样，这条路由免 bearer 认证：它只是一个外壳，不持有租户数据，它发出的每个请求都带
 * 运维者自己的令牌。
 * @module @deepseek-ai/dsh-agent-http/console
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { CONSOLE_HTML } from './page.ts'

/** 应答运维控制台外壳；只接受 GET 与 HEAD。 */
function consoleHandler(request: IncomingMessage, response: ServerResponse): void {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' })
    response.end()
    return
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(request.method === 'HEAD' ? undefined : CONSOLE_HTML)
}

/**
 * 本载体贡献的运维控制台路由。
 * @returns 提供自包含页面的 `/console` 前缀路由。
 */
export function consoleRoutes(): WebRoute[] {
  return [{ kind: 'prefix', path: '/console', handler: consoleHandler }]
}
