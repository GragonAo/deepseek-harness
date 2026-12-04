/**
 * Heap-pressure admission gate for the multi-tenant host.
 *
 * Each live agent holds its session's full event log in memory; many concurrent
 * long sessions can exhaust the V8 heap (the historical exit-139 crash). This
 * gate is a safety net consulted before bringing another session into memory:
 * below the configured heap fraction it admits immediately (zero cost on normal
 * load); near the limit it backpressures — waiting for garbage collection and
 * the bounded caches to free memory — and rejects once the wait budget elapses,
 * so the host degrades slowly instead of crashing. It owns no lifecycle and
 * evicts nothing; it only gates admission.
 * @module @deepseek-ai/dsh-memory-guard
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { getHeapStatistics } from 'node:v8'

declare module '@deepseek-ai/cordis' {
  interface Context {
    memoryGuard: MemoryGuard
  }
}

/** Raised when admission waits out its budget and the heap is still under pressure. */
export class MemoryPressureError extends Error {
  /**
   * @param usedFraction - the heap used fraction at rejection (0–1).
   */
  constructor(readonly usedFraction: number) {
    super(`heap pressure ${(usedFraction * 100).toFixed(1)}%: admission timed out waiting for memory to free`)
    this.name = 'MemoryPressureError'
  }
}

/** Gate configuration. */
export interface Config {
  /** Heap used fraction (of the V8 heap limit) at or above which admission backpressures. */
  heapFraction?: number
  /** Poll interval while waiting for memory to free, milliseconds. */
  pollMs?: number
  /** Maximum admission wait before rejecting, milliseconds. */
  admitTimeoutMs?: number
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Heap-pressure admission gate. {@link admit} resolves immediately under normal
 * load and backpressures near the heap limit.
 */
export class MemoryGuard extends Service {
  static Config: z<Config> = z.object({
    heapFraction: z.number().min(0.1).max(1).default(0.9),
    pollMs: z.natural().min(1).default(200),
    admitTimeoutMs: z.natural().min(1).default(10_000),
  })

  constructor(ctx: Context, private readonly config: Config = {}) {
    super(ctx, 'memoryGuard')
  }

  /** The current heap used fraction of the V8 heap limit (0 when the limit is unknown). */
  protected fraction(): number {
    const limit = getHeapStatistics().heap_size_limit
    return limit > 0 ? process.memoryUsage().heapUsed / limit : 0
  }

  /**
   * Admit one session into memory. Resolves immediately below the heap fraction;
   * at or above it, waits for memory to free, polling until below the fraction or
   * the wait budget elapses.
   * @returns resolution when admission is granted.
   * @throws {MemoryPressureError} when the wait budget elapses under sustained pressure.
   */
  async admit(): Promise<void> {
    const threshold = this.config.heapFraction ?? 0.9
    if (this.fraction() < threshold) return
    const pollMs = this.config.pollMs ?? 200
    const deadline = Date.now() + (this.config.admitTimeoutMs ?? 10_000)
    while (Date.now() < deadline) {
      await sleep(pollMs)
      if (this.fraction() < threshold) return
    }
    throw new MemoryPressureError(this.fraction())
  }
}

export default MemoryGuard
