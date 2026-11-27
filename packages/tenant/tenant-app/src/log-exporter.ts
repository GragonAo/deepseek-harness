/**
 * 租户面的日志导出器：把日志打到标准输出，并在行尾补上这一行所属的链路身份。
 *
 * 补身份而不是让每个 provider 自己写：一行日志属于哪次请求、哪个租户、哪个主体，在那个 provider
 * 打印的那一刻就摆在请求作用域里（`@deepseek-ai/dsh-tenant` 的模块级存储），导出侧读一次即可。
 * 这也正是「下游 provider 不必被逐处改造」的实现点——容器沙箱、Postgres 持久化、MCP、文件面
 * 的既有日志因此一起接上了链路。
 *
 * 访问日志行已经自己写了 `req=`/`tenant=`/`user=`，所以这里只补这一行还没说过的字段，不重复。
 *
 * @module @deepseek-ai/dsh-tenant-app/log-exporter
 */

import type { Context, Message } from '@deepseek-ai/cordis'
import { ConsoleExporter } from '@deepseek-ai/cordis-plugin-logger-console'
import { currentRequestId, currentTenant, currentUser } from '@deepseek-ai/dsh-tenant'

/**
 * 导出器放行的最低严重级数字，取 `debug`。
 *
 * cordis 的过滤条件是「配置的数字小于本条级别就丢弃」，而它的四级数字是 `error=0`、`info=1`、
 * `warn=2`、`debug=3`，默认值 `1` 因此把 `warn` 与 `debug` 静默丢掉。一个铺好埋点却看不见
 * `warn` 的日志面等于没铺：一次 401/404 的访问日志正好是 warn。过滤属于采集端，这里四级全放行。
 */
const EXPORT_EVERY_LEVEL = 3

/**
 * 基类构造的配置类型。
 *
 * 从基类自己的构造函数签名里取，而不是写 `ConsoleExporter.Config`：这个包的类型入口把
 * `ConsoleExporter` 暴露成对类型分析可见的类，那一层的 `Config` 命名空间取不到。
 */
type ConsoleExporterConfig = NonNullable<ConstructorParameters<typeof ConsoleExporter>[1]>

/**
 * 租户面的控制台导出器。
 *
 * 渲染交给基类（名字、时间戳、对齐方式与格式化百分号占位符都是它的契约），这里只做两件基类不做
 * 的事：放行全部严重级，以及在行尾追加链路身份。换掉它不会改变一条日志长什么样，只改变它带不带
 * 链路、以及 `warn` 是否被丢掉。
 */
export class TenantLogExporter extends ConsoleExporter {
  /**
   * 在配置层之外补上严重级默认值。
   *
   * 不能在 `getDefaults()` 里给，也不能只在 `levels` 缺省时补：cordis 用这个包的 schema 解析出来的
   * 配置对象里，`levels`（`z.dict(z.number())`）是 `{}` 而不是 `undefined`，两种写法都补不上，过滤器
   * 于是退回基线 `info` 并把 `warn` 丢掉。所以这里按 `default` 这一项判断。
   * @param ctx - 组合上下文；基类构造时就把自己注册成导出器。
   * @param config - 显式配置；给了 `levels.default` 就以它为准。
   */
  constructor(ctx: Context, config: ConsoleExporterConfig = {}) {
    super(ctx, config)
    if (this.levels?.default === undefined) {
      this.levels = { ...(this.levels ?? {}), default: EXPORT_EVERY_LEVEL }
    }
  }

  /**
   * 在基类渲染出的一行之后补上链路身份。
   * @param message - 一条待导出的结构化日志。
   * @returns 可直接写到标准输出的一行。
   */
  override render(message: Message): string {
    const line = super.render(message)
    const suffix = chainSuffix(line)
    return suffix === '' ? line : `${line} ${suffix}`
  }
}

/**
 * 把当前请求作用域里的链路身份折成一段后缀。
 *
 * 每一段都先看这一行是不是已经写过：一条访问日志自带 `req=`/`tenant=`/`user=`，再补一遍只会让
 * 同一行出现两次同一个值，接收侧按 `key=value` 取值时反而多一个歧义。
 * @param line - 已经渲染好的一行，用来判断哪些字段已经出现过。
 * @returns `[req=… tenant=… user=…]` 形式的后缀；没有任何一项需要补时为空串。
 */
function chainSuffix(line: string): string {
  const request = currentRequestId()
  const tenant = currentTenant()
  const user = currentUser()
  const fields = [
    request === undefined ? undefined : `req=${request}`,
    tenant === undefined ? undefined : `tenant=${tenant.id}`,
    user === undefined ? undefined : `user=${user}`,
  ].filter((field): field is string => field !== undefined && !line.includes(field))
  return fields.length === 0 ? '' : `[${fields.join(' ')}]`
}

export default TenantLogExporter
