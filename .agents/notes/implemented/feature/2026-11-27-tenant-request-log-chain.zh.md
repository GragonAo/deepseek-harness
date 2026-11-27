# Agent Note: 租户面的日志链路 —— 一条相关性 id 从入口贯穿到每个 provider

Status: implemented

[English](2026-11-27-tenant-request-log-chain.md) | 中文

## Problem

租户部署几乎留不下任何运维能读的东西。`createTenantApp` 不挂任何日志导出器，而 cordis 自己什么都不打印：它只注册一个有界的内存环形缓冲，于是租户栈里每一处 `ctx.logger` 调用都写进了一个没人取的缓冲。provider 其实一直在记录——`container-k8s` 报 Pod 生命周期、`mcp-external` 报对账失败、`tenant-admin-postgres` 报表初始化、`fs-http` 报意外错误——这些全都看不见。

就算有落地处，三个 HTTP 面也对自己服务的请求一字不提。`/api`、`/admin`、`/files` 各自只记了那个兜底的失败分支：没有方法、路径、状态、耗时、租户或主体。一次被拒的凭据返回 401 之后不留痕迹，于是「谁被拒了、为什么」事后无从回答。

也没有任何东西标识一次请求本身。`@deepseek-ai/dsh-tenant` 用模块级 `AsyncLocalStorage` 传播租户、用户、作用域与入站请求头，却没有一份存储承载请求自己的身份——于是沙箱、Postgres 后端、MCP 客户端写下的那一行无法归到引起它的那次请求上。会话遥测后端只捕获会话日志事件，它看不到 HTTP 请求，它的记录也不带租户与主体。

## Decision

**请求的相关性 id 是又一项请求作用域权威，与其余几项同住一处。** `@deepseek-ai/dsh-tenant` 增加 `RequestId`、`runWithRequestId`/`currentRequestId` 与 `acceptRequestId`：后者只在值是一段有界的可见 ASCII 时才沿用调用方的，否则新发一个 UUID——入站 id 会进入访问日志与响应头，所以日志注入与超长头部就在这一道闸上被挡掉。请求头、租户、用户、作用域与请求 id 因此共用一套机制、一个归属包。

**一个共享的入口观察器，与传输方式无关。** `observeRequest` 采纳或新发 id，进入它的作用域，记两条访问日志——`request.start`，以及带状态与耗时的 `request.end`。它不拥有响应，所以 `statusOf` 负责取出入口实际写出的状态：`observeFetchRequest` 为两个 Fetch 入口（`/api`、`/files`）读 `Response.status` 并把 id 盖到响应的 `x-request-id` 头上，而 `/admin` 直接调用 `observeRequest` 并交上 `res.statusCode`，在任何 `writeHead` 之前设好这个头。状态被预置映射为严重级——5xx 记 `error`、4xx 记 `warn`、其余记 `info`——接收侧因此不需要配置就能告警。

**身份由入口报出，因为只有它知道；失败码也是。** 观察器不可能知道调用方是谁；入口在鉴权与成员解析之后知道，于是它把 `tenant` 与 `user` 写进递给它的 `RequestTrace`。在凭据阶段就被拒的请求因此带着 id 而没有身份，这正是实际发生的事。入口还写 `code`：状态码说的是哪一类失败，这个码说的是具体哪一个——`NOT_A_MEMBER` 与 `TENANT_DISABLED` 都是 403 却要求相反的处置，`TOKEN_EXPIRED` 与 `INVALID_TOKEN` 都是 401。该字段追加在同一条结束行上，所以一次 `grep <req id>` 就把状态、原因、身份与耗时一起拿到。

**失败的回合记在运维真正读的那条流上。** `agent/error` 原本只走遥测这条接缝，而遥测默认关着，于是一次模型或工具失败在进程输出里完全没有痕迹。租户服务挂上 `src/agent-errors.ts`，每回失败记一行 `agent error: session=… turn=… step=… error=…`，级别 `error`。会话日志仍然记这个事件以供重放；这一行是面向运维的那条，换行折成空格，因此多行消息打断不了 `key=value` 的解析。

**业务失败记在产生信封的地方。** 一元方法把失败装在 200 信封里返回，于是状态码与访问日志都报成功——这是传输层观察器唯一看不见的那类失败。`toFetchHandler` 接受一个可选的 logger，每产生一个失败答案就写一行 `rpc failure: method=… code=… message=…`；租户载体把 `ctx.logger` 交进去，导出器再补 `req`/`tenant`/`user`，这行因此和访问日志落在同一次 `grep <req id>` 里。载体自己寻址的方法（`SESSION_ADDRESSED_METHODS`，它们的 `session-not-found` 根本到不了网关）由载体记同样的一行。这个参数是可选的，其余二十来个 `toFetchHandler` 调用点行为不变。

**致命失败在退出之前留下一行带字段的日志。** `uncaughtException` 与 `unhandledRejection` 在此之前只有 Node 自己的堆栈打到标准错误，落在日志流之外。`bin.ts` 现在先记 `process fatal: <kind> error=<message>` 再 `exit(1)`：装上监听器 Node 就不再自己终止，所以显式退出既保持了「致命」的语义，又多了那行可追踪的记录。

**进程必须有个落地处，于是租户服务挂一个。** `TenantLogExporter` 继承随包携带（vendored）的控制台导出器，是唯一往标准输出写日志的东西；它作为静态块挂载，由 `log.console` 控制、默认开启——一个只记录不导出的部署会让每一处埋点都失去意义。它做两件基类不做的事：放行全部严重级；给还没说过那几个字段的行追加 `[req=… tenant=… user=…]`——容器、Postgres、MCP 与文件面的日志正是靠这一条接进同一条链路，而它们一行都不用改。

**遥测记录经能力缝自己的扩展点拿到同一份身份。** `session-telemetry/record` 是遥测能力留给部署挂载的 waterfall，所以租户服务在那里补 `tenant.id`、`user.id`、`request.id`，而不是让核心捕获协调器去认识租户。`request.id` 是「把这条记录交出去的那次请求」：实时捕获下是这一轮自己的那次请求，`FEEDBACK_ONLY` 补发释放前缀时则是记录反馈的那次请求。活过它那次 HTTP 请求的一轮对话，其记录带租户与主体而不带请求 id，这里不编一个。

## Alternatives considered

**让每个 provider 自己加前缀。** 拒绝：链路会在每一个新调用点上断掉，而且一次请求的身份会被写成和包一样多的格式，这恰好是采集端无法解析的。

**把导出器做成组合清单的一行。** 拒绝：行按包根模块名装载，而这个导出器必须继承随包携带的控制台导出器才能改严重级放行与行渲染。同时只有应用这一层拥有进程的标准输出，所以这个决定属于它的组合，而不属于任何 profile 都能复用的某一行。

**把严重级过滤做成 `log.level` 配置项。** 拒绝：过滤属于采集端，而且这里的一个配置项将不得不用第二套词汇解释 cordis 那条反过来的阶梯（`error=0`、`info=1`、`warn=2`、`debug=3`）。全放行、由采集端决定，只有一个说法。

**把 4xx 映射成 `info`，绕开 vendor 的过滤器。** 拒绝：那是把过滤器藏起来而不是修掉它。cordis 默认丢掉 `warn`，因为它读到的配置级别是 `1`，于是 401 恰好会在运维去找它的地方消失。

**在捕获协调器内部补上租户与用户。** 拒绝：它把依赖方向翻了过来——一个核心会话包将必须认识租户——而 waterfall 存在的意义正是让部署提供核心提供不了的东西。

**只在各载体内部记日志，不要请求作用域。** 拒绝：两条访问日志之间能互相对应，别的什么都对不上，于是沙箱与数据库那些行——解释一次慢请求或失败请求的正是它们——仍然无法归因。

## Consequences

**换到了：** 一次 `grep req=<id>` 就能把一次请求在每一个面、每一个 provider 上的痕迹串起来；每一次拒绝都带着与通过请求相同的 id 被记下；4xx 访问日志以 `warn` 可见；导出的遥测记录能对上某个租户、某个主体，以及交出它的那次请求。新的 HTTP 入口只要调用观察器就得到完全一样的行为，而不是自己再发明一套日志格式。

**代价：** `warn` 与 `debug` 现在会打印出来，而 vendor 的默认值原本把它们压掉，因此日志量上升，任何既有的日志流读取方都会看到新的严重级。导出器去重的规则是文本层面的——只追加这一行还没说过的字段——所以一个恰好在正文里写了 `tenant=` 的 provider，那一行就没有后缀。遥测里的身份是在最里层补的，更早挂上的规则由最外层先运行、最后才返回，仍然有最后一票；而挂在本插件之后的监听器写下的值会被保留。

**推迟了：** 这个 id 是日志相关性令牌，不是 span。不开启任何 OTel span，也不会把 id 转发给 agent 自己发起的出站 HTTP，所以没有任何东西把租户宿主缝进跨服务的分布式追踪里；同样没有持久的请求日志（相对于标准输出而言），留存方案就是标准输出加采集端。

**证据：** `pnpm exec vitest run packages/tenant` → 46 个文件 / 636 条测试通过，含观察器自己的 `request-trace.spec.ts`、导出器的 `log-exporter.spec.ts`、遥测身份补全的 `telemetry-identity.spec.ts`，以及逐载体对 `x-request-id` 与两条访问日志的断言。四个载体项目与 `packages/tenant/tenant-app` 的 `pnpm exec tsc -b` 退出码 0。组装后的租户服务实跑时，一次被拒的管理调用打印出 `request.start req=<id> …` 然后是 `[W] … request.end req=<id> … status=401 durationMs=2`——两行同一个 id，严重级正是状态换来的那一档。
