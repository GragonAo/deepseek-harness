import { describe, expect, it } from 'vitest'
import type { Message } from '@deepseek-ai/cordis'
import { Context } from '@deepseek-ai/cordis'
import { observeRequest, runWithTenant, runWithUser, TenantId, UserId } from '@deepseek-ai/dsh-tenant'
import type { Tenant } from '@deepseek-ai/dsh-tenant'
import TenantLogExporter from '../src/log-exporter.ts'

const TENANT: Tenant = {
  id: TenantId('acme'),
  name: 'acme',
  dataRoot: '/data/acme',
  workspaceRoot: '/workspace/acme',
}

/**
 * Boot a context whose console exporter is the tenant one, and capture the
 * exact lines it renders instead of letting them reach stdout.
 */
function boot(): { ctx: Context; lines: () => string[]; messages: () => Message[] } {
  const ctx = new Context()
  // 构造即把自己注册成导出器（基类的约定），所以这里只接管它的两个方法，不再挂第二个。
  const exporter = new TenantLogExporter(ctx, { showTime: '' })
  const rendered: string[] = []
  const seen: Message[] = []
  const render = exporter.render.bind(exporter)
  exporter.render = (message: Message): string => {
    const line = render(message)
    seen.push(message)
    rendered.push(line)
    return line
  }
  // 记录而不打印：测试不该往 stdout 写日志。
  exporter.export = (message: Message): void => { exporter.render(message) }
  return { ctx, lines: () => rendered, messages: () => seen }
}

describe('租户面日志导出器', () => {
  it('请求作用域之外的行不带链路后缀', () => {
    const { ctx, lines } = boot()
    ctx.logger.info('plain line')
    expect(lines()).toEqual(['[I] root plain line'])
  })

  it('请求作用域之内的行在行尾带上 req/tenant/user', async () => {
    const { ctx, lines } = boot()
    // 照入口面的真实形状：租户与主体在凭据解析之后才进作用域，所以开始行只有 req。
    await observeRequest(
      ctx.logger,
      { surface: 'api', method: 'POST', path: '/api/session.prompt' },
      async (trace) => {
        trace.tenant = 'acme'
        trace.user = 'alice'
        runWithTenant(TENANT, () => {
          runWithUser(UserId('alice'), () => undefined)
        })
        return undefined
      },
      () => 200,
    )

    const rendered = lines()
    expect(rendered).toHaveLength(2)
    const [start = '', settle = ''] = rendered
    expect(start).toContain('request.start req=')
    expect(start).not.toContain('tenant=')
    // 结束行自己已经写了 req/tenant/user，后缀不再重述
    expect(settle).toContain('status=200')
    expect(settle.match(/req=/gu)).toHaveLength(1)
    expect(settle.match(/tenant=/gu)).toHaveLength(1)
  })

  it('下游 provider 的行由导出器补上租户与主体', () => {
    const { ctx, lines } = boot()
    runWithTenant(TENANT, () => {
      runWithUser(UserId('bob'), () => {
        ctx.logger.warn('mcp-external: server could not be reconciled')
      })
    })
    expect(lines()).toEqual(['[W] root mcp-external: server could not be reconciled [tenant=acme user=bob]'])
  })
})
