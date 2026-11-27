/**
 * 会话遥测的身份补全：把一条记录所属的租户、主体与请求并进它的属性。
 *
 * 捕获侧（`@deepseek-ai/dsh-session-telemetry`）只认会话日志本身，不知道租户——租户是部署层的
 * 概念，核心包依赖它等于把部署形态写进产品。所以身份在这里补：本插件挂在
 * `session-telemetry/record` 这条 waterfall 上，那是该能力缝留给部署的扩展点。
 *
 * 补的是这三项：`tenant.id`、`user.id`、`request.id`。前两项在整轮对话里都在（入口用
 * `runWithTenant`/`runWithUser` 进了作用域，智能体循环跑在同一棵执行树里）；`request.id` 是
 * 「把这条记录交出去的那次请求」——实时捕获时就是跑这一轮的那次请求，反馈触发的补发时则是记录
 * 反馈的那次请求。没有请求在执行树里就一个都不编。
 *
 * 与脱敏共存：cordis 的 waterfall 由最外层（最先挂上的）监听器最先运行、最后才返回，所以本插件
 * 补上的身份仍然摆在更外层的规则面前，它们照样能删掉或改写。`identityAttributes` 只填空缺，是为了
 * 不盖掉比本插件更里层的监听器已经写下的值。
 *
 * @module @deepseek-ai/dsh-tenant-app/telemetry-identity
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionTelemetryRecord } from '@deepseek-ai/dsh-session-telemetry'
import { currentRequestId, currentTenant, currentUser } from '@deepseek-ai/dsh-tenant'

/** 插件名。 */
export const name = 'tenant-telemetry-identity'

/**
 * 等遥测服务先挂上。
 *
 * 没有后端时 waterfall 根本不会被派发（捕获协调器只由后端构造），先挂监听没有意义。
 */
export const inject = ['sessionTelemetry']

/**
 * 在遥测记录出口补上租户面身份。
 * @param ctx - 组合上下文。
 */
export function apply(ctx: Context): void {
  // `_record` 不用：本插件是补全而非脱敏，所以必须让下游跑完再改它的结果；直接返回 `record`
  // 会短路掉挂在更里层的脱敏规则。
  ctx.on('session-telemetry/record', (_record, next): SessionTelemetryRecord => {
    const downstream = next()
    const identity = identityAttributes()
    if (Object.keys(identity).length === 0) return downstream
    const attributes = { ...downstream.attributes }
    for (const [key, value] of Object.entries(identity)) {
      if (attributes[key] === undefined) attributes[key] = value
    }
    return { ...downstream, attributes }
  })
}

/**
 * 当前请求作用域里的身份属性。
 *
 * 每一项都各自判断：一条在请求之外交出的记录没有 `request.id`，但仍然属于某个租户的某个主体。
 * @returns 缺省项不出现在结果里的属性表。
 */
function identityAttributes(): Record<string, string> {
  const tenant = currentTenant()
  const user = currentUser()
  const request = currentRequestId()
  return {
    ...(tenant === undefined ? {} : { 'tenant.id': String(tenant.id) }),
    ...(user === undefined ? {} : { 'user.id': user }),
    ...(request === undefined ? {} : { 'request.id': request }),
  }
}
