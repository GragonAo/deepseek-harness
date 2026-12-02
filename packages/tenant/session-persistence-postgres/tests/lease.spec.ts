import { describe, expect, it } from 'vitest'
import { PostgresSchema } from '../src/schema.ts'
import { LEASE_TABLE, SandboxLeaseClient } from '../src/lease.ts'
import type { SqlExecutor } from '../src/executor.ts'

const KEY = { sandboxId: 'dsh-case1-cs-abc', tenantId: 'case1', userId: 'cs' }

/** 记录语句，并能对指定子串返回预置行（与 store.spec.ts 同一套做法）。 */
class RecordingExecutor implements SqlExecutor {
  readonly calls: Array<{ text: string; values?: readonly unknown[] }> = []
  private readonly handlers = new Map<string, () => readonly Record<string, unknown>[]>()

  on(substring: string, rows: () => readonly Record<string, unknown>[]): this {
    this.handlers.set(substring, rows)
    return this
  }

  async query(text: string, values?: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    this.calls.push(values === undefined ? { text } : { text, values })
    for (const [substring, handler] of this.handlers) {
      if (text.includes(substring)) return handler()
    }
    return []
  }

  async transaction<T>(fn: (executor: SqlExecutor) => Promise<T>): Promise<T> {
    return fn(this)
  }

  async close(): Promise<void> {}
}

describe('SandboxLeaseClient', () => {
  it('claim 抢到过期/不存在的租约，返回新 generation', async () => {
    const exec = new RecordingExecutor()
      .on('INSERT INTO sandbox_lease', () => [
        { sandbox_id: KEY.sandboxId, owner_pod: 'host-a', generation: 3, expires_at: '2026-12-02T10:00:00Z' },
      ])
    const lease = await new SandboxLeaseClient(exec).claim(KEY, 'host-a')
    expect(lease).toMatchObject({ sandboxId: KEY.sandboxId, ownerPod: 'host-a', generation: 3 })
    const call = exec.calls[0]!
    // 只有过期才能抢：CAS 条件必须带 expires_at < now()
    expect(call.text).toContain('WHERE sandbox_lease.expires_at < now()')
    expect(call.values).toEqual([KEY.sandboxId, KEY.tenantId, KEY.userId, 'host-a', 30])
  })

  it('claim 抢不到未过期的租约时返回 undefined（别人在用）', async () => {
    const exec = new RecordingExecutor().on('INSERT INTO sandbox_lease', () => [])
    await expect(new SandboxLeaseClient(exec).claim(KEY, 'host-b')).resolves.toBeUndefined()
  })

  it('renew 成功返回 true，被接管（0 行）返回 false', async () => {
    const ok = new RecordingExecutor().on('UPDATE sandbox_lease', () => [{ generation: 3 }])
    await expect(new SandboxLeaseClient(ok).renew(KEY, 'host-a', 3)).resolves.toBe(true)
    expect(ok.calls[0]!.text).toContain('owner_pod = $2 AND generation = $3')
    expect(ok.calls[0]!.values).toEqual([KEY.sandboxId, 'host-a', 3, 30])

    const lost = new RecordingExecutor().on('UPDATE sandbox_lease', () => [])
    await expect(new SandboxLeaseClient(lost).renew(KEY, 'host-a', 2)).resolves.toBe(false)
  })

  it('release 只删自己那一代', async () => {
    const ok = new RecordingExecutor().on('DELETE FROM sandbox_lease', () => [{ sandbox_id: KEY.sandboxId }])
    await expect(new SandboxLeaseClient(ok).release(KEY, 'host-a', 3)).resolves.toBe(true)
    expect(ok.calls[0]!.text).toContain('owner_pod = $2 AND generation = $3')

    const foreign = new RecordingExecutor().on('DELETE FROM sandbox_lease', () => [])
    await expect(new SandboxLeaseClient(foreign).release(KEY, 'host-a', 1)).resolves.toBe(false)
  })

  it('listByTenant 可按主体收窄，供 reconcile 与 k8s Pod 对账', async () => {
    const exec = new RecordingExecutor().on('SELECT sandbox_id', () => [
      { sandbox_id: 's1', tenant_id: 'case1', user_id: 'cs', owner_pod: 'host-a', generation: 1, expires_at: '2026-12-02T10:00:00Z' },
    ])
    const rows = await new SandboxLeaseClient(exec).listByTenant('case1', 'cs')
    expect(rows).toHaveLength(1)
    expect(exec.calls[0]!.values).toEqual(['case1', 'cs'])
  })
})

describe('PostgresSchema.ensureLease', () => {
  it('幂等物化租约表与两个索引，且只发一次', async () => {
    const exec = new RecordingExecutor()
    const schema = new PostgresSchema(exec)
    await schema.ensureLease()
    await schema.ensureLease()
    const texts = exec.calls.map(c => c.text)
    expect(texts.filter(t => t.includes(`CREATE TABLE IF NOT EXISTS ${LEASE_TABLE}`))).toHaveLength(1)
    expect(texts.filter(t => t.includes(`${LEASE_TABLE}_owner`))).toHaveLength(1)
    expect(texts.filter(t => t.includes(`${LEASE_TABLE}_expiry`))).toHaveLength(1)
  })
})
