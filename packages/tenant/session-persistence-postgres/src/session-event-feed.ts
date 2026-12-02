/**
 * 跨副本的会话事件订阅（D2 的读端）。
 *
 * 发布侧在 `writes.ts`：事件落库的同一事务里 `pg_notify('dsh_session_events', '<schema>:<session>:<maxSeq>')`。
 * 这里负责另一半：订阅那个频道，按每个会话已投递到的位置从持久层补齐，再把增量交给调用方。
 *
 * 契约（与发布侧一致）：
 * - 通知只是**提示**，载荷里没有事件内容，丢一条只让流晚一拍，不会损坏数据；
 * - 顺序以 `seq` 为准，与通知到达顺序无关（副本间会乱序，重复也会发生）；
 * - 只投递 `seq > 已投递位置` 的事件，因此补历史与实时订阅共用同一条规则；
 * - 频道连接断了必须能重新订阅——否则副本会在“看起来还连着”的状态下静默停更。
 * @module @deepseek-ai/dsh-session-persistence-postgres/session-event-feed
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 一次补齐的结果：某会话在某个位置之后的事件。 */
export interface SessionEventBatch {
  /** 租户分区 schema 名（与通知载荷的第一段一致）。 */
  tenantId: string
  /** 会话 ID。 */
  sessionId: string
  /** 按 seq 升序、且都大于该会话此前的投递位置。 */
  events: readonly SessionEvent[]
}

/** 读端需要的持久层能力：取某会话在某个 seq 之后的事件。 */
export interface SessionEventReader {
  /**
   * 读某会话在 `afterSeq` 之后的事件。
   * @param tenantId - 租户分区 schema 名（`tenant_<id>`，即通知载荷的第一段）。
   * @param sessionId - 会话 ID。
   * @param afterSeq - 水位（不含）；`-1` 表示整条日志。
   * @returns 按 seq 升序的事件。
   */
  readAfter(tenantId: string, sessionId: string, afterSeq: number): Promise<readonly SessionEvent[]>
}

/** 读端需要的通知通道能力：订阅一个频道，返回退订函数。 */
export interface SessionEventChannel {
  /**
   * 订阅通知频道。
   * @param onPayload - 每收到一条通知调用一次，参数是原始载荷。
   * @returns 退订函数。
   */
  listen(onPayload: (payload: string) => void): Promise<() => Promise<void>>
}

/** 通知载荷的形状：`<schema>:<session>:<maxSeq>`（maxSeq 只用于日志与断言，读端按自己的水位补）。 */
export interface SessionEventNotification {
  /** 租户分区 schema 名。 */
  tenantId: string
  /** 会话 ID。 */
  sessionId: string
  /** 发布侧声称已落库到的最大 seq。 */
  maxSeq: number
}

/**
 * 解析一条通知载荷。
 * @param payload - 频道收到的原始载荷。
 * @returns 解析结果；形状不对时 `undefined`（未知发布者不该让整个订阅失败）。
 */
export function parseSessionEventNotification(payload: string): SessionEventNotification | undefined {
  const parts = payload.split(':')
  if (parts.length !== 3) return undefined
  const [tenantId, sessionId, rawSeq] = parts as [string, string, string]
  const maxSeq = Number(rawSeq)
  if (tenantId === '' || sessionId === '' || !Number.isInteger(maxSeq)) return undefined
  return { tenantId, sessionId, maxSeq }
}

/**
 * 按通知补齐并投递增量。
 *
 * 一个订阅对应本副本的一条频道连接：所有会话共用它，按会话分别记水位。
 */
export class SessionEventFeed {
  /** 每个 `schema:session` 已投递到的位置。 */
  private readonly delivered = new Map<string, number>()
  private readonly untrackedFrom = -1
  private unsubscribe: (() => Promise<void>) | undefined
  private running = false
  /** 通知处理串行链：并发处理会让多条通知读到同一个旧水位，从而重复投递同一批事件。 */
  private chain: Promise<void> = Promise.resolve()

  /**
   * @param reader - 从持久层取增量的能力。
   * @param channel - 通知频道。
   */
  constructor(
    private readonly reader: SessionEventReader,
    private readonly channel: SessionEventChannel,
  ) {}

  /**
   * 开始订阅。
   * @param onBatch - 每批增量回调；调用方负责投递，本类只管补齐与去重。
   * @param onError - 补齐或订阅失败的回调；默认吞掉（下一次通知会再补）。
   * @returns 无。
   */
  async start(
    onBatch: (batch: SessionEventBatch) => void,
    onError?: (error: unknown) => void,
  ): Promise<void> {
    if (this.running) return
    this.running = true
    const handle = async (payload: string): Promise<void> => {
      const notification = parseSessionEventNotification(payload)
      if (notification === undefined) return
      try {
        const batch = await this.collect(notification.tenantId, notification.sessionId)
        if (batch !== undefined) onBatch(batch)
      } catch (error: unknown) {
        onError?.(error)
      }
    }
    // 串行化：宁可让通知排队，也不能让它们并发补同一段历史。
    this.unsubscribe = await this.channel.listen((payload) => {
      this.chain = this.chain.then(() => handle(payload)).catch(() => {})
    })
  }

  /**
   * 补齐某会话自上次投递以来的事件。
   *
   * 通知只是提示：真正投递什么由持久层内容与本地水位决定，所以重复通知、乱序通知都安全。
   * @param tenantId - 租户分区 schema 名。
   * @param sessionId - 会话 ID。
   * @returns 有待投递事件时的批次；没有新事件时 `undefined`。
   */
  async collect(tenantId: string, sessionId: string): Promise<SessionEventBatch | undefined> {
    const key = `${tenantId}:${sessionId}`
    const after = this.delivered.get(key) ?? this.untrackedFrom
    const events = await this.reader.readAfter(tenantId, sessionId, after)
    const fresh = events.filter(event => event.seq > after)
    if (fresh.length === 0) return undefined
    const last = fresh[fresh.length - 1]
    if (last !== undefined) this.delivered.set(key, last.seq)
    return { tenantId, sessionId, events: fresh }
  }

  /**
   * 把某个会话的水位推进到指定位置（用于本副本自己产生的会话：那些事件本地已经投递过）。
   * @param tenantId - 租户分区 schema 名。
   * @param sessionId - 会话 ID。
   * @param seq - 已投递到的位置。
   * @returns 无。
   */
  markDelivered(tenantId: string, sessionId: string, seq: number): void {
    const key = `${tenantId}:${sessionId}`
    const current = this.delivered.get(key)
    if (current === undefined || seq > current) this.delivered.set(key, seq)
  }

  /**
   * 退订并停更。
   * @returns 退订完成的 promise。
   */
  async stop(): Promise<void> {
    const unsubscribe = this.unsubscribe
    this.unsubscribe = undefined
    this.running = false
    if (unsubscribe !== undefined) await unsubscribe()
  }
}
