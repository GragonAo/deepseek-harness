/**
 * 租户服务的可执行入口：`dsh-tenant`。
 *
 * 只做三件事：找到配置文件、按它启动组合、收到终止信号后释放组合。没有配置就不启动——
 * 端口、数据库、认证、沙箱这些值一个都不在代码里兜底。
 * @module @deepseek-ai/dsh-tenant-app/bin
 */

import { CONFIG_PATH_ENV, TenantAppConfigError, loadTenantAppConfig } from './config.ts'
import { cancelRunningTurns, createTenantApp } from './compose.ts'

/** 用法说明。 */
const USAGE = `用法：dsh-tenant --config <配置文件>

  --config <路径>   YAML 或 JSON 配置文件；也可以用环境变量 ${CONFIG_PATH_ENV}
  --help            打印这份说明
`

/** 解析命令行里我们认得的两个开关。 */
function configPathFrom(argv: readonly string[]): string | undefined {
  const flag = argv.indexOf('--config')
  if (flag >= 0) return argv[flag + 1]
  return process.env[CONFIG_PATH_ENV]
}

/** 启动服务，并在 SIGINT/SIGTERM 上优雅释放。 */
async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) {
    process.stdout.write(USAGE)
    return
  }
  const configPath = configPathFrom(argv)
  if (configPath === undefined || configPath.length === 0) {
    process.stderr.write(`缺少配置文件：请用 --config <路径> 或设置 ${CONFIG_PATH_ENV}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }

  const app = await createTenantApp(loadTenantAppConfig(configPath))
  process.stdout.write(`租户服务已启动：http://${loadHost(app)}:${app.port}\n`)

  let closing = false
  const shutdown = (signal: NodeJS.Signals): void => {
    if (closing) return
    closing = true
    process.stdout.write(`收到 ${signal}，正在结束在跑的轮次并释放租户服务\n`)
    // 先取消在跑的轮次（会写出带原因的 turn/end），再释放整个组合：
    // 顺序反了的话持久化已经拆掉，那些轮次只会留下半条日志。
    void cancelRunningTurns(app.ctx)
      .catch((error: unknown) => {
        process.stderr.write(`结束在跑轮次失败：${(error as Error).message}\n`)
      })
      .then(() => app.dispose())
      .then(() => process.exit(0), (error: unknown) => {
        process.stderr.write(`释放失败：${(error as Error).message}\n`)
        process.exit(1)
      })
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, shutdown)

  // 进程级的致命失败：Node 默认直接终止（未捕获异常打堆栈、未处理拒绝按 Node 15 起的默认也终止），
  // 而那条输出不进日志流，运维查不到任何一个字段。这里先记一条带 error 级别的日志再终止，语义仍是
  // 「致命」——装了监听器只会让 Node 不再自己终止，所以下面显式 exit(1)。
  const fatal = (what: string) => (error: unknown): void => {
    const described = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    app.ctx.logger.error('process fatal: %s error=%s', what, described.replace(/[\r\n]+/gu, ' '))
    process.exit(1)
  }
  process.on('uncaughtException', fatal('uncaught-exception'))
  process.on('unhandledRejection', fatal('unhandled-rejection'))
}

/** 日志里回显的监听地址。 */
function loadHost(app: Awaited<ReturnType<typeof createTenantApp>>): string {
  const host = app.ctx.get('webServer')?.host
  return host === undefined || host === '0.0.0.0' ? '127.0.0.1' : host
}

main().catch((error: unknown) => {
  const message = error instanceof TenantAppConfigError
    ? `配置有误：${error.message}`
    : `启动失败：${(error as Error).message}`
  process.stderr.write(`${message}\n`)
  process.exit(1)
})
