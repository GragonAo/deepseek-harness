/**
 * 分片合并：日志行数由合并阈值决定，而不是模型的吐字节奏。
 *
 * 现场：一条任务的三个子代理把写入推到每分钟 16 万行，其中 `assistant/chunk` 占 99.9%；
 * 数据库十分钟涨 220MB。合并后同样的输出只落几十行，实时流与历史折叠都不受影响。
 */
import { describe, expect, it } from 'vitest'
import { ChunkCoalescer } from '../src/chunk-coalescer.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** 造一个文本增量。 */
function delta(text: string, index = 0): StreamChunk {
  return { type: 'text-delta', index, text } as StreamChunk
}

/** 把若干分片全部喂进去，返回最终落库的分片序列。 */
function run(chunks: readonly StreamChunk[], options = { maxChars: 8, maxDelayMs: 0 }): StreamChunk[] {
  const coalescer = new ChunkCoalescer(options, () => 0)
  const out: StreamChunk[] = []
  for (const chunk of chunks) out.push(...coalescer.push(chunk))
  out.push(...coalescer.flush())
  return out
}

describe('ChunkCoalescer', () => {
  it('相邻同类增量合并成一条，文本与原序列完全一致', () => {
    const merged = run([delta('a'), delta('b'), delta('c')], { maxChars: 100, maxDelayMs: 0 })
    expect(merged).toHaveLength(1)
    expect((merged[0] as { text: string }).text).toBe('abc')
  })

  it('累计到阈值就落库，行数由阈值决定', () => {
    const merged = run([delta('1234'), delta('5678'), delta('9')], { maxChars: 8, maxDelayMs: 0 })
    // 8 字符触发一次，剩下的 '9' 在 flush 时落库
    expect(merged.map(c => (c as { text: string }).text)).toEqual(['12345678', '9'])
  })

  it('不同 index 的增量不合并，顺序保持', () => {
    const merged = run([delta('a', 0), delta('b', 1)], { maxChars: 100, maxDelayMs: 0 })
    expect(merged.map(c => [(c as { index: number }).index, (c as { text: string }).text]))
      .toEqual([[0, 'a'], [1, 'b']])
  })

  it('不可合并的分片先把缓冲区冲出去，再自己落库（顺序不乱）', () => {
    const end: StreamChunk = { type: 'block-end', index: 0 } as StreamChunk
    const merged = run([delta('ab'), end], { maxChars: 100, maxDelayMs: 0 })
    expect(merged.map(c => c.type)).toEqual(['text-delta', 'block-end'])
    expect((merged[0] as { text: string }).text).toBe('ab')
  })

  it('时间到点也在下一个增量到达时落库', () => {
    let clock = 0
    const coalescer = new ChunkCoalescer({ maxChars: 1000, maxDelayMs: 150 }, () => clock)
    const out: StreamChunk[] = []
    out.push(...coalescer.push(delta('ab')))
    clock = 200
    out.push(...coalescer.push(delta('cd')))
    out.push(...coalescer.flush())
    // 150ms 到点后的那个增量另起一条
    expect(out.map(c => (c as { text: string }).text)).toEqual(['ab', 'cd'])
  })

  it('空序列不产生任何分片', () => {
    expect(run([], { maxChars: 100, maxDelayMs: 0 })).toEqual([])
  })
})
