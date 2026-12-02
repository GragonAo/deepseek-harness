/**
 * 跨副本事件源：让 `events.mux` 也能把别的副本上产生的会话事件推给本地订阅者。
 *
 * 生产者是会话持久化插件的跨副本读端（Postgres LISTEN + 按水位补齐）；这里只定义
 * api-proxy 需要的最小面，因此 api-proxy 不依赖任何数据库实现，也可以在单副本部署里完全不注入。
 * @module @deepseek-ai/dsh-host-apiproxy/remote-events
 */

import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/**
 * 提供服务表里的名称：持久化插件用 `ctx.provide(REMOTE_EVENTS_SERVICE, source)` 暴露自己，
 * api-proxy 在开流时按这个名字取——两者的挂载顺序不该被这条可选能力绑定。
 */
export const REMOTE_EVENTS_SERVICE = 'remoteSessionEvents'

/** 一批来自其它副本的会话事件（按 seq 升序，且都尚未在本副本投递过）。 */
export interface RemoteSessionEventBatch {
  /** 会话 ID。 */
  sessionId: SessionId
  /** 按 seq 升序的事件。 */
  events: readonly SessionEvent[]
}

/** 跨副本事件源。 */
export interface RemoteSessionEventSource {
  /**
   * 订阅其它副本产生的事件。
   * @param listener - 每批增量调用一次。
   * @returns 退订函数。
   */
  onEvents(listener: (batch: RemoteSessionEventBatch) => void): () => void
}
