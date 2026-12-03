/**
 * 会话活性租约：保护会话事件的主键 `(id, seq)` 不被两个副本同时写。
 *
 * 现场：刷新页面让请求落到另一个副本，那边冷加载会补一条 `session/end-seed`（seq 取自存储
 * 长度），与正在实时追加的副本撞主键 → `duplicate key value violates unique constraint`
 * → agent 在某一步抛错 → 整轮以 error 结束。租约把「谁在写这个会话」变成库里一行带过期的记录。
 */
import { describe, expect, it } from 'vitest'
import { SESSION_LEASE_TABLE, SessionLeaseClient } from '../src/lease.ts'
import { PostgresSchema } from '../src/schema.ts'
import type { SqlExecutor } from '../src/executor.ts'

/** 记录语句、可按子串返回预置行的执行器（与其它用例同一套做法）。 */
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

describe('SessionLeaseClient', () => {
  it('claim 抢过期/不存在的租约，返回代数', async () => {
    const exec = new RecordingExecutor().on(`INSERT INTO ${SESSION_LEASE_TABLE}`, () => [{ generation: 1 }])
    const claimed = await new SessionLeaseClient(exec).claim('s1', 'host-a')
    expect(claimed).toEqual({ generation: 1 })
    const call = exec.calls[0]!
    expect(call.text).toContain(`WHERE ${SESSION_LEASE_TABLE}.expires_at < now()`)
    expect(call.values).toEqual(['s1', 'host-a', 30])
  })

  it('claim 抢不到（别人持有且未过期）返回 undefined —— 调用方必须放弃写入', async () => {
    const exec = new RecordingExecutor().on(`INSERT INTO ${SESSION_LEASE_TABLE}`, () => [])
    await expect(new SessionLeaseClient(exec).claim('s1', 'host-b')).resolves.toBeUndefined()
  })

  it('renew 要同时对上持有者与代数', async () => {
    const ok = new RecordingExecutor().on(`UPDATE ${SESSION_LEASE_TABLE}`, () => [{ generation: 2 }])
    await expect(new SessionLeaseClient(ok).renew('s1', 'host-a', 2)).resolves.toBe(true)
    expect(ok.calls[0]!.text).toContain('owner_pod = $2 AND generation = $3')

    const lost = new RecordingExecutor().on(`UPDATE ${SESSION_LEASE_TABLE}`, () => [])
    await expect(new SessionLeaseClient(lost).renew('s1', 'host-a', 1)).resolves.toBe(false)
  })

  it('release 只删自己那一代', async () => {
    const ok = new RecordingExecutor().on(`DELETE FROM ${SESSION_LEASE_TABLE}`, () => [{ session_id: 's1' }])
    await expect(new SessionLeaseClient(ok).release('s1', 'host-a', 2)).resolves.toBe(true)
  })

  it('peek 回答「当前有没有活持有者」', async () => {
    const busy = new RecordingExecutor().on(`FROM ${SESSION_LEASE_TABLE}`, () => [{ owner_pod: 'host-a', generation: 3 }])
    await expect(new SessionLeaseClient(busy).peek('s1')).resolves.toEqual({ ownerPod: 'host-a', generation: 3 })

    const idle = new RecordingExecutor().on(`FROM ${SESSION_LEASE_TABLE}`, () => [])
    await expect(new SessionLeaseClient(idle).peek('s1')).resolves.toBeUndefined()
  })
})

describe('PostgresSchema.ensureSessionLease', () => {
  it('幂等建表与过期索引，只发一次', async () => {
    const exec = new RecordingExecutor()
    const schema = new PostgresSchema(exec)
    await schema.ensureSessionLease()
    await schema.ensureSessionLease()
    const texts = exec.calls.map(c => c.text)
    expect(texts.filter(t => t.includes(`CREATE TABLE IF NOT EXISTS ${SESSION_LEASE_TABLE}`))).toHaveLength(1)
    expect(texts.filter(t => t.includes(`${SESSION_LEASE_TABLE}_expiry`))).toHaveLength(1)
  })
})
