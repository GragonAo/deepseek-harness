/**
 * Redis Stream live event bus — execution/delivery separation for multi-replica
 * tenant hosts.
 *
 * Execution stays pinned to a single owner (the single-writer session lease);
 * this bus decouples *delivery* from execution. After a batch is durably
 * committed to PostgreSQL, the owner publishes it to a per-tenant Redis Stream
 * (`session/committed` → XADD). Any replica's `events.mux` reads the streams
 * (SCAN + XREAD) and delivers foreign-session events to its local subscribers,
 * so a client sees the live stream regardless of which replica it connected to.
 *
 * PostgreSQL remains the single source of truth: publishing happens only after
 * the durable commit (the stream is a subset of the log), and delivery dedups by
 * seq. Cold history and any gap beyond the stream's retention window are served
 * from PostgreSQL, not this bus.
 * @module @deepseek-ai/dsh-session-event-bus-redis
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import Redis from 'ioredis'
import { currentTenant } from '@deepseek-ai/dsh-tenant'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** Service-table name the mux reads (structurally matches dsh-host-apiproxy's RemoteSessionEventSource). */
const REMOTE_EVENTS_SERVICE = 'remoteSessionEvents'

/** A batch of foreign-session events, seq-ascending. */
export interface RemoteSessionEventBatch {
  /** The session id. */
  sessionId: SessionId
  /** Events in seq order. */
  events: readonly SessionEvent[]
}

/** XREAD reply: per-stream [key, [id, flat-fields][]] entries, or null on block timeout. */
type XreadResult = Array<[string, Array<[string, string[]]>]> | null

/** Plugin configuration. */
export interface Config {
  /** Redis connection URL (e.g. redis://host:6379/0). */
  url: string
  /** Stream key prefix; one stream per tenant under it. */
  keyPrefix?: string
  /** Approximate per-stream retention (XADD MAXLEN ~). */
  streamMaxLen?: number
  /** XREAD BLOCK milliseconds. */
  blockMs?: number
  /** Stream-set refresh (SCAN) interval milliseconds. */
  scanIntervalMs?: number
  /** XREAD COUNT per call. */
  readCount?: number
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Parse a flat Redis stream field array ([k1,v1,k2,v2,…]) into a record. */
function parseFields(fields: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i + 1 < fields.length; i += 2) out[fields[i] as string] = fields[i + 1] as string
  return out
}

/**
 * Redis Stream event bus. Publishes committed batches and serves a
 * `RemoteSessionEventSource` the mux consumes for cross-replica delivery.
 */
export class SessionEventBusRedis extends Service {
  static inject = ['tenants']

  static Config: z<Config> = z.object({
    url: z.string().required(),
    keyPrefix: z.string().default('dsh:ev:'),
    streamMaxLen: z.number().step(1).min(1).default(50_000),
    blockMs: z.number().step(1).min(1).default(5_000),
    scanIntervalMs: z.number().step(1).min(1).default(2_000),
    readCount: z.number().step(1).min(1).default(1_000),
  })

  private readonly redis: Redis
  /** Dedicated connection for the blocking XREAD so it never head-of-line-blocks publish XADD. */
  private readonly readerRedis: Redis
  private readonly listeners = new Set<(batch: RemoteSessionEventBatch) => void>()
  /** Stream key → last delivered stream id. */
  private readonly streamIds = new Map<string, string>()
  /** Session id → highest seq already emitted (dedup watermark). */
  private readonly delivered = new Map<string, number>()
  private readerRunning = false
  private disposed = false

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'sessionEventBusRedis')
    this.redis = new Redis(config.url, { lazyConnect: false, maxRetriesPerRequest: 1 })
    this.redis.on('error', (error: unknown) => {
      this.ctx.logger.warn(`session-event-bus-redis: redis error: ${error instanceof Error ? error.message : String(error)}`)
    })
    // A blocking XREAD occupies its connection until data or timeout; sharing it
    // with publish XADD would queue publishes behind the block (up to blockMs of
    // delivery latency). The reader gets its own connection.
    this.readerRedis = this.redis.duplicate()
    this.readerRedis.on('error', (error: unknown) => {
      this.ctx.logger.warn(`session-event-bus-redis: reader redis error: ${error instanceof Error ? error.message : String(error)}`)
    })

    // Publish only after the durable commit: the stream is a subset of the log.
    ctx.effect(() => ctx.on('session/committed', (session: Session, events: readonly SessionEvent[]) => {
      this.publish(session, events)
    }, { global: true }), 'session-event-bus-redis publisher')

    // Expose the cross-replica source the mux reads by name.
    ctx.provide(REMOTE_EVENTS_SERVICE, {
      onEvents: (listener: (batch: RemoteSessionEventBatch) => void) => this.subscribe(listener),
    })

    ctx.effect(() => () => {
      this.disposed = true
      this.stopReader()
      this.listeners.clear()
      void this.redis.quit().catch(() => {
        // Already closed or unreachable; nothing left to deliver.
      })
      void this.readerRedis.quit().catch(() => {
        // Already closed or unreachable; nothing left to deliver.
      })
    }, 'session-event-bus-redis teardown')
  }

  /** Publish one committed batch to the ambient tenant's stream (fire-and-forget). */
  private publish(session: Session, events: readonly SessionEvent[]): void {
    const tenant = currentTenant()
    if (tenant === undefined || events.length === 0) return
    const key = (this.config.keyPrefix ?? 'dsh:ev:') + String(tenant.id)
    const maxlen = String(this.config.streamMaxLen ?? 50_000)
    for (const event of events) {
      this.redis.xadd(
        key, 'MAXLEN', '~', maxlen, '*',
        'sessionId', String(session.id), 'seq', String(event.seq), 'event', JSON.stringify(event),
      ).catch((error: unknown) => {
        this.ctx.logger.warn(`session-event-bus-redis: publish failed for session "${String(session.id)}": ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  /** Register a delivery listener; the reader runs while at least one is present. */
  private subscribe(listener: (batch: RemoteSessionEventBatch) => void): () => void {
    this.listeners.add(listener)
    this.startReader()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.stopReader()
    }
  }

  private startReader(): void {
    if (this.readerRunning || this.disposed) return
    this.readerRunning = true
    void this.readLoop()
  }

  private stopReader(): void {
    this.readerRunning = false
  }

  /** Refresh the discovered stream set via SCAN, preserving each key's cursor. */
  private async refreshKeys(): Promise<void> {
    const prefix = this.config.keyPrefix ?? 'dsh:ev:'
    const found = new Set<string>()
    let cursor = '0'
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200)
      cursor = next
      for (const key of keys) found.add(key)
    } while (cursor !== '0')
    for (const key of found) if (!this.streamIds.has(key)) this.streamIds.set(key, '0')
    for (const key of [...this.streamIds.keys()]) if (!found.has(key)) this.streamIds.delete(key)
  }

  /** Block-read the streams, group entries by session, dedup by seq, emit batches. */
  private async readLoop(): Promise<void> {
    const blockMs = this.config.blockMs ?? 5_000
    const readCount = this.config.readCount ?? 1_000
    const scanIntervalMs = this.config.scanIntervalMs ?? 2_000
    let lastScan = 0
    while (this.readerRunning && !this.disposed) {
      try {
        const now = Date.now()
        if (now - lastScan >= scanIntervalMs || this.streamIds.size === 0) {
          await this.refreshKeys()
          lastScan = Date.now()
        }
        const keys = [...this.streamIds.keys()]
        if (keys.length === 0) {
          await sleep(scanIntervalMs)
          continue
        }
        const ids = keys.map(key => this.streamIds.get(key) as string)
        const xread = this.readerRedis.xread.bind(this.readerRedis) as (...args: Array<string | number>) => Promise<XreadResult>
        const result = await xread('BLOCK', blockMs, 'COUNT', readCount, 'STREAMS', ...keys, ...ids)
        if (result === null) {
          // A real XREAD BLOCK already waited; yield a macrotask so a fast-empty
          // bus (or a test double) cannot starve timers in a tight microtask loop.
          await sleep(1)
          continue
        }
        for (const [key, entries] of result) {
          const bySession = new Map<string, SessionEvent[]>()
          for (const [id, fields] of entries) {
            this.streamIds.set(key, id)
            const record = parseFields(fields)
            const sessionId = record.sessionId
            if (sessionId === undefined) continue
            let event: SessionEvent
            try {
              event = JSON.parse(record.event as string) as SessionEvent
            } catch {
              continue
            }
            const list = bySession.get(sessionId) ?? []
            list.push(event)
            bySession.set(sessionId, list)
          }
          for (const [sessionId, events] of bySession) {
            const watermark = this.delivered.get(sessionId) ?? -1
            const fresh = events.filter(event => event.seq > watermark).sort((a, b) => a.seq - b.seq)
            if (fresh.length === 0) continue
            this.delivered.set(sessionId, (fresh[fresh.length - 1] as SessionEvent).seq)
            const batch: RemoteSessionEventBatch = { sessionId: sessionId as SessionId, events: fresh }
            for (const listener of this.listeners) listener(batch)
          }
        }
      } catch (error) {
        this.ctx.logger.warn(`session-event-bus-redis: read loop error: ${error instanceof Error ? error.message : String(error)}`)
        await sleep(scanIntervalMs)
      }
    }
  }
}

export default SessionEventBusRedis
