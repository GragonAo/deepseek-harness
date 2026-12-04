/**
 * Heap-pressure admission behavior: immediate admission under normal load,
 * backpressure that releases when memory frees, and rejection after the wait
 * budget under sustained pressure.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import MemoryGuard, { MemoryPressureError } from '../src/index.ts'

vi.mock('node:v8', () => ({ getHeapStatistics: () => ({ heap_size_limit: 1_000 }) }))

let heapUsed = 0
vi.spyOn(process, 'memoryUsage').mockImplementation(() => ({ heapUsed }) as never)

afterEach(() => { heapUsed = 0 })

async function mount(config?: { heapFraction?: number; pollMs?: number; admitTimeoutMs?: number }): Promise<MemoryGuard> {
  const ctx = new Context()
  await ctx.plugin(MemoryGuard, config)
  return ctx.memoryGuard
}

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('memory-guard', () => {
  it('admits immediately below the heap fraction', async () => {
    const guard = await mount({ heapFraction: 0.9 })
    heapUsed = 100
    await expect(guard.admit()).resolves.toBeUndefined()
  })

  it('backpressures near the limit and admits once memory frees', async () => {
    const guard = await mount({ heapFraction: 0.9, pollMs: 5, admitTimeoutMs: 1_000 })
    heapUsed = 950
    let admitted = false
    const pending = guard.admit().then(() => { admitted = true })
    await settle(20)
    expect(admitted).toBe(false)
    heapUsed = 100
    await pending
    expect(admitted).toBe(true)
  })

  it('rejects with MemoryPressureError after the wait budget under sustained pressure', async () => {
    const guard = await mount({ heapFraction: 0.9, pollMs: 5, admitTimeoutMs: 30 })
    heapUsed = 950
    await expect(guard.admit()).rejects.toBeInstanceOf(MemoryPressureError)
  })
})
