/**
 * LISTEN 通道：独占连接、正确的频道名、断线后自动重订阅（否则副本会静默停更）。
 */
import { describe, expect, it } from 'vitest'
import { PgSessionEventChannel } from '../src/session-event-channel.ts'
import type { PgListenClient } from '../src/session-event-channel.ts'
import { EVENT_NOTIFY_CHANNEL } from '../src/writes.ts'

/** 假 pg 客户端：记录语句，能主动触发通知与断线。 */
class FakeClient implements PgListenClient {
  readonly statements: string[] = []
  connected = 0
  ended = 0
  private readonly listeners = new Map<string, Array<(arg?: unknown) => void>>()

  on(event: 'notification', listener: (message: { payload?: string }) => void): void
  on(event: 'error' | 'end', listener: () => void): void
  on(event: string, listener: ((message: { payload?: string }) => void) | (() => void)): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener as (arg?: unknown) => void)
    this.listeners.set(event, list)
  }

  async connect(): Promise<void> {
    this.connected += 1
  }

  async query(sql: string): Promise<unknown> {
    this.statements.push(sql)
    return []
  }

  async end(): Promise<void> {
    this.ended += 1
  }

  /** 模拟 pg 推一条通知。 */
  notify(payload: string | undefined): void {
    for (const listener of this.listeners.get('notification') ?? []) listener({ payload })
  }

  /** 模拟连接断开。 */
  drop(): void {
    for (const listener of this.listeners.get('end') ?? []) listener()
  }
}

/** 等重连定时器（测试里把间隔压到 5ms）。 */
async function settle(ms = 30): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

describe('PgSessionEventChannel', () => {
  it('连上后 LISTEN 正确的频道，并把通知载荷转发出去', async () => {
    const clients: FakeClient[] = []
    const channel = new PgSessionEventChannel(() => {
      const client = new FakeClient()
      clients.push(client)
      return client
    })
    const seen: string[] = []
    await channel.listen(payload => seen.push(payload))

    const client = clients[0]!
    expect(client.connected).toBe(1)
    expect(client.statements).toEqual([`LISTEN ${EVENT_NOTIFY_CHANNEL}`])

    client.notify('tenant_acme:s1:7')
    client.notify(undefined)
    client.notify('')
    expect(seen).toEqual(['tenant_acme:s1:7'])
  })

  it('连接断开后自动重订阅，通知继续到达', async () => {
    const clients: FakeClient[] = []
    const channel = new PgSessionEventChannel(() => {
      const client = new FakeClient()
      clients.push(client)
      return client
    }, EVENT_NOTIFY_CHANNEL, 5)
    const seen: string[] = []
    await channel.listen(payload => seen.push(payload))

    clients[0]!.drop()
    await settle()
    expect(clients).toHaveLength(2)
    expect(clients[1]!.statements).toEqual([`LISTEN ${EVENT_NOTIFY_CHANNEL}`])

    clients[1]!.notify('tenant_acme:s2:1')
    expect(seen).toEqual(['tenant_acme:s2:1'])
  })

  it('退订后关闭连接，且不再重连', async () => {
    const clients: FakeClient[] = []
    const channel = new PgSessionEventChannel(() => {
      const client = new FakeClient()
      clients.push(client)
      return client
    }, EVENT_NOTIFY_CHANNEL, 5)
    const stop = await channel.listen(() => {})

    await stop()
    expect(clients[0]!.ended).toBe(1)

    clients[0]!.drop()
    await settle()
    expect(clients).toHaveLength(1)
  })

  it('连接失败上报 onError 并继续重试', async () => {
    const errors: string[] = []
    let attempts = 0
    const channel = new PgSessionEventChannel(() => {
      attempts += 1
      const client = new FakeClient()
      client.connect = async () => {
        throw new Error('pg unreachable')
      }
      return client
    }, EVENT_NOTIFY_CHANNEL, 5, error => errors.push((error as Error).message))

    await expect(channel.listen(() => {})).rejects.toThrowError('pg unreachable')
    await settle()
    // 第一次失败后仍会重试：副本不该因为一次连接失败就永久放弃订阅。
    expect(attempts).toBeGreaterThan(1)
    expect(errors[0]).toBe('pg unreachable')
  })
})
