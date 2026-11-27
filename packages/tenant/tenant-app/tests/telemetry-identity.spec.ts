import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionTelemetryRecord, SessionTelemetrySink, SessionTelemetrySharingStatus } from '@deepseek-ai/dsh-session-telemetry'
import { runWithRequestId, RequestId, runWithTenant, runWithUser, TenantId, UserId } from '@deepseek-ai/dsh-tenant'
import type { Tenant } from '@deepseek-ai/dsh-tenant'
import * as TelemetryIdentity from '../src/telemetry-identity.ts'

const TENANT: Tenant = {
  id: TenantId('acme'),
  name: 'acme',
  dataRoot: '/data/acme',
  workspaceRoot: '/workspace/acme',
}

/** Minimal telemetry backend: the plugin only requires the service key to exist. */
class FakeTelemetry extends Service implements SessionTelemetrySink {
  readonly sharing: SessionTelemetrySharingStatus = 'disabled'
  emit(_record: SessionTelemetryRecord): void {}
  async shutdown(): Promise<void> {}
  constructor(ctx: Context) {
    super(ctx, 'sessionTelemetry')
  }
}

function record(): SessionTelemetryRecord {
  return {
    channel: 'ledger',
    time: 1,
    severity: 'info',
    attributes: { 'session.id': 's-1', 'event.type': 'turn/start', 'event.seq': 3 },
    body: { turn: 1 },
  }
}

/** Dispatch the seam's waterfall the way the capture coordinator does. */
function dispatch(ctx: Context): SessionTelemetryRecord {
  const candidate = record()
  return ctx.waterfall('session-telemetry/record', candidate, () => candidate)
}

async function boot(): Promise<Context> {
  const ctx = new Context()
  new FakeTelemetry(ctx)
  await ctx.plugin(TelemetryIdentity)
  return ctx
}

describe('会话遥测的租户面身份', () => {
  it('在请求作用域里补齐 tenant.id / user.id / request.id', async () => {
    const ctx = await boot()
    try {
      const enriched = runWithTenant(TENANT, () => runWithUser(UserId('alice'), () =>
        runWithRequestId(RequestId('req-9'), () => dispatch(ctx))))
      expect(enriched.attributes).toEqual({
        'session.id': 's-1',
        'event.type': 'turn/start',
        'event.seq': 3,
        'tenant.id': 'acme',
        'user.id': 'alice',
        'request.id': 'req-9',
      })
      // 记录本身的载荷不被改写
      expect(enriched.body).toEqual({ turn: 1 })
      expect(enriched.channel).toBe('ledger')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('没有请求在执行树里时不编一个 request.id，租户与主体照报', async () => {
    const ctx = await boot()
    try {
      const enriched = runWithTenant(TENANT, () => runWithUser(UserId('bob'), () => dispatch(ctx)))
      expect(enriched.attributes['tenant.id']).toBe('acme')
      expect(enriched.attributes['user.id']).toBe('bob')
      expect(enriched.attributes['request.id']).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('什么作用域都没有时原样放过', async () => {
    const ctx = await boot()
    try {
      const untouched = dispatch(ctx)
      expect(untouched.attributes).toEqual({ 'session.id': 's-1', 'event.type': 'turn/start', 'event.seq': 3 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('更外层（更早挂上）的规则可以删掉补上的身份', async () => {
    const ctx = new Context()
    new FakeTelemetry(ctx)
    // 先挂：本监听器在最外层，最后才拿到结果，所以它的脱敏对补全结果有效。
    ctx.on('session-telemetry/record', (_record, next) => {
      const { 'user.id': _dropped, ...rest } = next().attributes
      return { ...record(), attributes: rest }
    })
    await ctx.plugin(TelemetryIdentity)
    try {
      const redacted = runWithTenant(TENANT, () => runWithUser(UserId('alice'), () => dispatch(ctx)))
      expect(redacted.attributes['tenant.id']).toBe('acme')
      expect(redacted.attributes['user.id']).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
