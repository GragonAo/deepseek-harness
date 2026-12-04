/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-session-event-bus-redis`.
 * @module @deepseek-ai/dsh-session-event-bus-redis/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-session-event-bus-redis'

/** Cordis companion plugin name. */
export const name = 'session-event-bus-redis-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the bus owns a live Redis connection and per-tenant
 * streams. The stream-is-a-subset-of-the-log relation is enforced by publishing
 * only on the post-commit `session/committed` feed, not by an assertion the
 * companion could check without side effects.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
