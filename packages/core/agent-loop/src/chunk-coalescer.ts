/**
 * 流式分片的入库合并。
 *
 * <p>
 * 模型每吐一个分片就落一条 `assistant/chunk` 事件，代价被放大了三次：一次 INSERT、一次
 * `pg_notify` 广播、一次客户端 SSE 帧。现场实测一条任务的三个子代理能把写入推到每分钟
 * 16 万行（`assistant/chunk` 占 99.9%），数据库十分钟涨 220MB。
 * </p>
 *
 * <p>
 * 这里把相邻的同类增量合并成一条再落库：同一 `type` + 同一 `index` 的文本/推理增量按到达
 * 顺序拼接，语义与原分片序列完全一致（消费方按 delta 累加得到同一段文本），但行数取决于
 * 合并阈值而不是模型的吐字节奏。不可合并的分片（block 边界、工具调用、用量、结束）会先把
 * 缓冲区冲出去，再各自单独落库，所以事件顺序不会被打乱。
 * </p>
 *
 * <p>
 * 合并发生在 <b>写入会话日志之前</b>：`seq` 因此保持连续，历史折叠、回放与跨副本传输都不需要
 * 认识「合并」这件事。
 * </p>
 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** 合并参数。 */
export interface ChunkCoalescingOptions {
  /** 缓冲区累计字符数达到该值就立即落库；越小越实时、行数越多。 */
  readonly maxChars: number
  /** 距上次落库超过该毫秒数就在下一个分片到达时落库；`0` 表示只按字符数flush。 */
  readonly maxDelayMs: number
}

/**
 * 判断一个分片能否与同类分片合并。
 *
 * @param chunk - 模型分片。
 * @returns true 表示带 `type` 与 `index` 的纯增量，可拼接。
 */
function coalescable(chunk: StreamChunk): boolean {
  const type = (chunk as { type?: unknown }).type
  if (type !== 'text-delta' && type !== 'reasoning-delta') return false
  return typeof (chunk as { index?: unknown }).index === 'number'
}

/** 取增量文本。 */
function textOf(chunk: StreamChunk): string {
  const text = (chunk as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

/**
 * 按阈值把相邻增量合并成更少的分片。
 *
 * <p>
 * 用法：每收到一个模型分片调 {@link push}，把返回的分片按顺序写进会话日志；流结束时调
 * {@link flush} 收尾。返回顺序与到达顺序一致。
 * </p>
 */
export class ChunkCoalescer {
  private buffered: { type: 'text-delta' | 'reasoning-delta'; index: number; text: string } | undefined
  private chars = 0

  /**
   * @param options - 合并参数
   * @param now - 取当前时刻的接缝，便于测试；默认 `Date.now`
   */
  constructor(
    private readonly options: ChunkCoalescingOptions,
    private readonly now: () => number = Date.now,
  ) {
    this.lastFlushAt = this.now()
  }

  /**
   * 吞下一个分片。
   *
   * @param chunk - 模型分片
   * @returns 现在应当落库的分片，按顺序；可能为空数组
   */
  push(chunk: StreamChunk): StreamChunk[] {
    if (!coalescable(chunk)) {
      // 不可合并的分片：先冲缓冲区，保证顺序，再让这个分片自己落库。
      return [...this.flush(), chunk]
    }
    const type = (chunk as { type: 'text-delta' | 'reasoning-delta' }).type
    const index = (chunk as { index: number }).index
    const text = textOf(chunk)
    // 到期判定必须用「此刻 - 上次落库」，不能用缓存值：缓存值只在上一个分片到达时更新，
    // 两个分片之间过去的时间它看不见。
    const due = this.options.maxDelayMs > 0 && this.now() - this.lastFlushAt >= this.options.maxDelayMs
    if (this.buffered !== undefined
      && (this.buffered.type !== type || this.buffered.index !== index || due)) {
      const flushed = this.flush()
      this.buffer(type, index, text)
      return flushed
    }
    this.buffer(type, index, text)
    if (this.chars >= this.options.maxChars) return this.flush()
    return []
  }

  /**
   * 冲出缓冲区里的合并分片。
   *
   * @returns 应当落库的分片；缓冲区为空时为空数组
   */
  flush(): StreamChunk[] {
    const buffered = this.buffered
    this.buffered = undefined
    this.chars = 0
    if (buffered === undefined) return []
    this.lastFlushAt = this.now()
    return [{ type: buffered.type, index: buffered.index, text: buffered.text } as StreamChunk]
  }

  private lastFlushAt = 0

  /** 追加到缓冲区并更新计时。 */
  private buffer(type: 'text-delta' | 'reasoning-delta', index: number, text: string): void {
    if (this.buffered === undefined) this.buffered = { type, index, text }
    else this.buffered.text += text
    this.chars += text.length
  }
}
