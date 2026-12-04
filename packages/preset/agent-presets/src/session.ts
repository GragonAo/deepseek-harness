/**
 * The session-log record of which preset a session actually runs.
 *
 * The creation header names the preset a session STARTED with, and it is
 * deep-frozen because that is a creation fact. A session may still change
 * preset while it is blank, and the effect of that change outlives the blank
 * window: the first turn — and every turn after it — runs under the newly
 * mounted composition. Recording the change is what keeps the log honest, and
 * it is required outright by the repo's model-visible ⟺ logged rule, since the
 * preset decides the tool schemas and prompt sections the model sees.
 *
 * Reconstruction reads {@link resolveSessionPreset}, never the header alone.
 * @module @deepseek-ai/dsh-agent-presets/session
 */

import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The session's agent preset was chosen after creation, while the session
     * was still blank. Log-only: it records the composition later turns ran
     * under, so a resumed or forked session rebuilds the same one instead of
     * the header's creation-time value.
     */
    'agent-preset/selected': { agentPreset: string }
  }
}

/** The minimum a caller must supply to resolve a session's preset. */
export interface PresetBearingSession {
  /** The session's creation header. */
  readonly header: SessionHeader
  /** The session's event log, oldest first. */
  readonly events: readonly SessionEvent[]
}

/**
 * The preset a session actually runs, newest selection winning.
 *
 * The header supplies the creation-time value; every later selection is a
 * logged event, so the last one is the answer. Reading the header alone
 * rebuilds a switched session under the composition it was created with, not
 * the one its history was produced under.
 *
 * Selections are logged only while the session is blank — the sole writer
 * (`agent-preset.select`) refuses a started conversation — so every selection
 * precedes the first `turn/start`. The scan therefore walks only the blank
 * prefix and stops at the first turn: a long conversation's preset resolution
 * costs the handful of events before its first turn, not the whole log.
 * @param session - the session's header and event log.
 * @returns the preset id, or `undefined` when the deployment composes none.
 */
export function resolveSessionPreset(session: PresetBearingSession): string | undefined {
  let selected: string | undefined
  for (const event of session.events) {
    if (event.type === 'turn/start') break
    if (event.type === 'agent-preset/selected') selected = event.data.agentPreset
  }
  return selected ?? session.header.agentPreset
}
