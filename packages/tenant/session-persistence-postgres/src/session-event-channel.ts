/**
 * `LISTEN` 通道的 pg 实现。
 *
 * 池化执行器不能承载长连接订阅：`LISTEN` 挂在某一具体连接上，连接一换就静默失效，
 * 而失效的表现是「事件流看起来还连着、但再也不更新」。所以这里独占一条 `pg.Client`，
 * 并且**断线必须自动重订阅**——否则副本会在一次网络抖动之后永久停止转发别人的事件。
 * @module @deepseek-ai/dsh-session-persistence-postgres/session-event-channel
 */

import { Client } from 'pg'
import { EVENT_NOTIFY_CHANNEL } from './writes.ts'
import type { SessionEventChannel } from './session-event-feed.ts'

/** 通道连接需要的最小 pg 客户端面（便于单测注入假实现）。 */
export interface PgListenClient {
  /**
   * 注册事件回调。
   * @param event - `notification` 或连接层面的 `error` / `end`。
   * @param listener - 回调；`notification` 收到 pg 的通知消息。
   * @returns 无。
   */
  on(event: 'notification', listener: (message: { payload?: string }) => void): void
  /**
   * 注册连接层面的失败或结束回调。
   * @param event - `error` 或 `end`。
   * @param listener - 回调（无参数）。
   * @returns 无。
   */
  on(event: 'error' | 'end', listener: () => void): void
  /**
   * 建立连接。
   * @returns 连接完成的 promise。
   */
  connect(): Promise<void>
  /**
   * 执行一条语句。
   * @param sql - 语句文本。
   * @returns 语句结果（本模块不使用）。
   */
  query(sql: string): Promise<unknown>
  /**
   * 关闭连接。
   * @returns 关闭完成的 promise。
   */
  end(): Promise<void>
}

/** 建一条新连接的工厂（生产是 `new Client({ connectionString })`）。 */
export type PgListenClientFactory = () => PgListenClient

/** 一条独占连接上的通知订阅，断线后自动重订阅。 */
export class PgSessionEventChannel implements SessionEventChannel {
  private client: PgListenClient | undefined
  private handler: ((payload: string) => void) | undefined
  private closed = false
  private reconnecting = false
  private timer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param createClient - 建新连接的工厂。
   * @param channel - 通知频道名，默认与发布侧一致。
   * @param reconnectDelayMs - 断线后重订阅的等待时间，默认 1000ms。
   * @param onError - 连接失败等非致命错误的上报口（默认静默，交给重连兜底）。
   */
  constructor(
    private readonly createClient: PgListenClientFactory,
    private readonly channel: string = EVENT_NOTIFY_CHANNEL,
    private readonly reconnectDelayMs: number = 1_000,
    private readonly onError?: (error: unknown) => void,
  ) {}

  /**
   * 订阅频道。
   * @param onPayload - 每条通知的原始载荷。
   * @returns 退订函数；退订后不再重连。
   */
  async listen(onPayload: (payload: string) => void): Promise<() => Promise<void>> {
    this.handler = onPayload
    this.closed = false
    await this.connect()
    return async () => {
      this.closed = true
      if (this.timer !== undefined) clearTimeout(this.timer)
      this.timer = undefined
      const client = this.client
      this.client = undefined
      if (client !== undefined) await client.end().catch(() => { /* 已经断了就不用再关 */ })
    }
  }

  /** 建连接并 `LISTEN`；成功后这个连接负责分发通知。 */
  private async connect(): Promise<void> {
    if (this.closed) return
    const client = this.createClient()
    client.on('notification', (message) => {
      if (message.payload !== undefined && message.payload !== '') this.handler?.(message.payload)
    })
    // 连接层失败与正常结束都意味着「这条 LISTEN 没了」：一律走重连。
    client.on('error', () => this.scheduleReconnect())
    client.on('end', () => this.scheduleReconnect())
    try {
      await client.connect()
      await client.query(`LISTEN ${this.channel}`)
    } catch (error: unknown) {
      this.onError?.(error)
      await client.end().catch(() => { /* 连不上就不必再关 */ })
      this.scheduleReconnect()
      throw error
    }
    this.client = client
  }

  /** 断线后等一会儿再重订阅；退订之后不再重连。 */
  private scheduleReconnect(): void {
    if (this.closed || this.reconnecting) return
    this.reconnecting = true
    this.timer = setTimeout(() => {
      this.reconnecting = false
      this.client = undefined
      void this.connect().catch(() => {
        // connect 自己已经排了下一次重连；这里只吞掉 promise 拒绝。
      })
    }, this.reconnectDelayMs)
    // 重连定时器不该把进程钉住。
    this.timer.unref?.()
  }
}

/**
 * 建一条生产用的通道：独占 `pg.Client`、订阅事件通知频道。
 * @param connectionString - 与会话存储相同的连接串。
 * @param onError - 连接失败的上报口。
 * @returns 可用作 `SessionEventFeed` 的频道。
 */
export function createPgSessionEventChannel(
  connectionString: string,
  onError?: (error: unknown) => void,
): PgSessionEventChannel {
  return new PgSessionEventChannel(
    () => new Client({ connectionString }) as unknown as PgListenClient,
    EVENT_NOTIFY_CHANNEL,
    1_000,
    onError,
  )
}
