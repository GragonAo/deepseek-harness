/**
 * Host-side ApiProxy implementation. Signature discipline: unary takes the
 * narrow RpcRequest<P> and echoes request.rpcId on the RpcResponse<T>.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { REMOTE_EVENTS_SERVICE } from './remote-events.ts'
import type { RemoteSessionEventBatch, RemoteSessionEventSource } from './remote-events.ts'
import { currentSessionVisibility } from './session-visibility.ts'
import type { SessionVisibility } from './session-visibility.ts'
import type { Agent, AgentHandle, ModelSelection, ModelSelectionRef, AgentOptions, AgentStatus } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import { AttachmentError, admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { assertProviderRecord, contentHasImage, createUserMessage, freezeMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmCallConfig, LlmProviderRecord, MessageSource } from '@deepseek-ai/dsh-llm'
import { isAppendSurfaceEvent, isJsonValue, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionListPageRow } from '@deepseek-ai/dsh-session-persistence'
import type { JsonValue, Session, SessionEvent, SessionEventMap, SessionHeader, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type { SubagentListEntry as CatalogSubagentListEntry } from '@deepseek-ai/dsh-subagent'
import { isUserInvocable, type SkillTierKind } from '@deepseek-ai/dsh-skill'
import { SkillInstallError } from '@deepseek-ai/dsh-skill-install'
import type { Workspace, WorkspaceRecord } from '@deepseek-ai/dsh-workspace'
import {
  workspaceDomainState, workspaceRecord, WorkspaceId as brandWorkspaceId,
  WorkspaceMoveInvalidError, WorkspaceOrderInvalidError, WorkspaceUnknownSessionError,
} from '@deepseek-ai/dsh-workspace'
// Type-only: brings the `ctx.tools` Context merge into this program (viewFor reads presenters).
import {
  InvalidPresetIdError, PresetExistsError, PresetMountError,
  PresetNotWritableError, resolveSessionPreset, UnknownPresetError,
} from '@deepseek-ai/dsh-agent-presets'
import type { PresetBearingSession } from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-tools'
import { McpServerRevisionConflict, mountNameFor, probeMcpServer } from '@deepseek-ai/dsh-mcp-servers'
import type { ExternalMcpServerRecord, McpServerOrigin, McpServerStore } from '@deepseek-ai/dsh-mcp-servers'
import { currentPartition } from '@deepseek-ai/dsh-partition-scope'
import { currentTenant, currentUser, runWithTenant, runWithUser } from '@deepseek-ai/dsh-tenant'
import type { Tenant, UserId } from '@deepseek-ai/dsh-tenant'
import type {
  ApiProxy, ConfigurableProviderView, CredentialView, GoalRef, HistoryEntry, HostFrame,
  ManagedProviderModelView, ManagedProviderRowView, ManagedProviderView,
  McpEffectiveServerView, McpProbeInput, McpProbeView, McpServerView,
  ModelCatalogFailure, ModelProviderGroup,
  ModelReasoning, MuxFrame, PromptContentPart, QuestionResponsePayload, SessionListMetadata, SessionProjectionsBlock, SessionSearchItem,
  QueuedInboxItem, SessionSummary, SettingsNamespaceView, SubagentAddress, JobView, ToolEventView,
  WorkspaceId, WorkspaceView,
} from './api/index.ts'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  flushLiveSessionLog,
  sessionLogExportDeps,
  sessionLogZipFilename,
  streamSessionLogZip,
  type SessionLogExportReady,
  type SessionLogCompressionLevel,
} from './session-export.ts'
import type { SessionRawArtifact } from '@deepseek-ai/dsh-session-persistence'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
  truncateUnicodeCodePoints,
} from './api/session-search.ts'
// Type-only: resolves `ctx.get('sessionProjections')` to the projection registry.
import type {} from '@deepseek-ai/dsh-session-projection'
// Type-only: resolves `ctx.get('tasks')` to the background job registry.
import type {} from '@deepseek-ai/dsh-jobs'
import type { JobSnapshot } from '@deepseek-ai/dsh-jobs'
// Type-only: resolves `ctx.get('sessionProjectionCache')` (the cold listing column).
import type {} from '@deepseek-ai/dsh-session-projection-cache'
// GoalError narrows domain rejections to their stable codes at the wire boundary.
import { GoalError } from '@deepseek-ai/dsh-goal'
import type { GoalRef as CoreGoalRef } from '@deepseek-ai/dsh-goal'
// Type-only edges: resolve the command-change stream and `ctx.get('skills')`.
import type {} from '@deepseek-ai/dsh-commands'
// Type-only: the dynamic-package runner's forwarded-event declarations. Its
// client-safe `./types` subpath deliberately, not the package root — the root
// merges `ctx.dynamicCordisRunner`, and a dependency on that package would
// rebuild the api-remotes cycle this direction exists to avoid.
import type {} from '@deepseek-ai/dsh-cordis-host-runner/types'
import type {} from '@deepseek-ai/dsh-skill'
// The settings/credentials seams: brand guards run at this wire boundary; the
// service reads stay optional (`ctx.get`) so a composition without either
// provider still serves every other domain.
import { SettingsConflictError, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { SettingsDescriptor, SettingsNamespace, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
// Value edge: the rename impl narrows the title service's validation failure; the import also resolves `ctx.get('sessionTitle')`.
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import type { CallId } from '@deepseek-ai/dsh-llm/brand'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ApprovalOutcome, ApprovalRequestId } from '@deepseek-ai/dsh-user-approval'
// Side-effect type import: resolves the `approval/request` waterfall and
// `ctx.get('approval')` without a value dependency on the seam (optional composition).
import type {} from '@deepseek-ai/dsh-user-approval'
import { approvalResponsePayloadSchema } from './api/approvals.schema.ts'
import {
  HISTORY_DELTA_MAX_EVENTS, imageLimitsProjectionSchema, sessionListMetadataProjectionSchema,
} from './api/sessions.schema.ts'
import { questionResponsePayloadSchema } from './api/questions.schema.ts'
import type { ClientResponse, RpcError, RpcReceipt, RpcRequest, RpcResponse } from './api/rpc.ts'
import { RpcId } from './api/rpc.ts'
import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import {
  ApiRemoteSessionNotFound as SessionNotFound,
  ApiRemoteSubagentSessionOwnership as SubagentSessionOwnership,
  API_REMOTE_FORWARDED_EVENTS,
  apiRemoteSubagentOwnershipError,
  createApiRemoteAgentResolver,
  hasApiRemoteSubagentOwner,
  inspectApiRemoteSession,
} from '@deepseek-ai/dsh-api-remotes'
import { canOpenNativePath, openNativePath, openNativeTextFile } from './native-path-opener.ts'

/** Page size when history is called without maxMessages. */
const DEFAULT_MAX_MESSAGES = 50

/**
 * Head window read to resolve a cold transcript's preset. Selections are logged
 * only while the session is blank, so they sit in the few events before the
 * first turn; a window that saturates without reaching a turn falls back to the
 * full inspection.
 */
const COLD_PRESET_HEAD_WINDOW = 64

/** Initial tail window for a cold history page; grows until the page's message quota fits. */
const COLD_PAGE_INITIAL_WINDOW = 256

/** Provider work budget: at most 100 calls and 2,000 inspected hits. */
const SESSION_SEARCH_PROVIDER_CALL_LIMIT = 100

/** Bound cold-log stat fan-out and settle each started batch before cancellation returns. */
const COLD_SUMMARY_BATCH_SIZE = 16

/**
 * Turn lease heartbeat interval.
 *
 * Must stay well under the session lease TTL (30s by default in the postgres
 * provider): the heartbeat keeps the lease and its "turn running" mark alive
 * through quiet tool windows with no event writes, and one missed beat must
 * not expire the record. A crashed holder stops beating; the record expires
 * within the TTL and every replica reads the session as not running again.
 */
const TURN_HEARTBEAT_MS = 10_000
/**
 * How many sessions one `session.list` answer may carry, newest first.
 *
 * The cost of this call is not the row count: every cold session it returns costs a projection
 * read and a blankness probe, so an unbounded answer turns one sidebar refresh into hundreds of
 * storage reads (measured: 2–3 s and 271 KB for a case with 318 sessions). A case that large also
 * never *browses* past its newest few dozen conversations — the sidebar scrolls, and older
 * sessions are reached by search or by the subagent catalog, not by paging the list.
 *
 * The bound is a deployment default (`ApiProxyDefaults.sessionListLimit`), not a protocol
 * constant: a desktop deployment with a few dozen sessions wants everything in one answer.
 */
export const DEFAULT_SESSION_LIST_LIMIT = 200
/** Default maximum artifact size eligible for one cold blankness read. */
export const DEFAULT_COLD_BLANK_PROBE_MAX_BYTES = 1024

/**
 * Placeholder in the configured default project directory that stands for the
 * created session's id. A sandboxed deployment names its per-session directory
 * with it (`/sessions/{sessionId}`); every other deployment leaves it out and
 * keeps one shared default.
 */
export const SESSION_ID_PLACEHOLDER = '{sessionId}'

/** Conversation message event types (the pagination counting unit). */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** Validate one prompt as a batch before publishing any durable image object. */
async function durablePromptContent(ctx: Context, content: readonly PromptContentPart[]): Promise<ContentBlock[]> {
  if (content.every(part => part.type === 'text')) {
    return content.map(part => ({ type: 'text', text: part.text }))
  }
  const refs = await admitEncodedImages(ctx.attachments, content.filter(part => part.type === 'image'))
  let next = 0
  return content.map(part => part.type === 'text'
    ? { type: 'text', text: part.text }
    // admitEncodedImages returns one reference per image part in order.
    : { type: 'image', attachment: refs[next++] as ImageAttachmentRef })
}

/** Search durable content for an image reference, including nested tool results. */
function imageBlockIn(content: unknown, match: (ref: ImageAttachmentRef) => boolean): ImageAttachmentRef | undefined {
  if (!Array.isArray(content)) return undefined
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { type?: unknown; attachment?: unknown; content?: unknown }
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      if (match(ref)) return ref
    }
    if (block.type === 'tool-result') {
      const nested = imageBlockIn(block.content, match)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** Search every durable event carrier that can own model-visible content. */
function imageInEvent(event: SessionEvent, match: (ref: ImageAttachmentRef) => boolean): ImageAttachmentRef | undefined {
  const data = event.data as {
    content?: unknown
    message?: { content?: unknown }
    inserted?: Array<{ content?: unknown }>
    chunk?: { type?: unknown; block?: unknown }
  }
  const direct = imageBlockIn(data.content, match)
  if (direct !== undefined) return direct
  if (data.message !== undefined) {
    const wrapped = imageBlockIn(data.message.content, match)
    if (wrapped !== undefined) return wrapped
  }
  if (data.inserted !== undefined) {
    for (const message of data.inserted) {
      const inserted = imageBlockIn(message.content, match)
      if (inserted !== undefined) return inserted
    }
  }
  if (event.type === 'assistant/chunk' && data.chunk?.type === 'block-end') {
    return imageBlockIn([data.chunk.block], match)
  }
  return undefined
}

/** True when the current model-visible surface contains an image. */
function messagesHaveImage(messages: readonly { content: readonly ContentBlock[] }[]): boolean {
  return messages.some(message => contentHasImage(message.content))
}

/** Resolve the first reference matching one opaque id. */
function referencedImage(events: readonly SessionEvent[], attachmentId: string): ImageAttachmentRef | undefined {
  for (const event of events) {
    const found = imageInEvent(event, ref => String(ref.attachmentId) === attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}

/** Strict browser-zone profile: UTC or an IANA Area/Location-style identifier. */
const IANA_TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/

/** Validate and canonicalize one browser-supplied IANA zone at the wire boundary. */
function canonicalClientTimeZone(value: string): string | undefined {
  if (value.length === 0 || value.trim() !== value
    || (value !== 'UTC' && !IANA_TIME_ZONE.test(value))) return undefined
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: value })
      .resolvedOptions().timeZone
    /* v8 ignore next -- Intl returns UTC or a canonical IANA Area/Location for accepted input. */
    if (canonical !== 'UTC' && !IANA_TIME_ZONE.test(canonical)) return undefined
    return canonical
  } catch {
    // Intl rejects unsupported zone names; the RPC maps that parser rejection below.
    return undefined
  }
}

/** Read live abort state across awaits without treating it as synchronously immutable. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/**
 * First index whose event seq is at least `target`, or `events.length` when
 * none. The log is seq-ascending, so a watermark or page boundary is a binary
 * search rather than a scan or a filtered copy of the whole log.
 * @param events - the seq-ascending event log.
 * @param target - the seq to locate.
 * @returns the insertion index of `target` in the log.
 */
function lowerBound(events: readonly SessionEvent[], target: number): number {
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((events[mid] as SessionEvent).seq < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * The starting seq of the oldest message group within `maxMessages`
 * append-origin messages counted backwards from `end` (exclusive index).
 * Replacement copies consume no quota; chunks group via sourceEventSeqs so the
 * cut never lands mid-message. `filled` reports whether the quota was met;
 * an unfilled window cuts at 0 (the page reaches the window head).
 * @param events - the seq-ascending window being paged.
 * @param end - exclusive upper index of the page window.
 * @param maxMessages - the message quota.
 * @returns the cut seq the page starts at, and whether the quota was filled.
 */
function messageCut(events: readonly SessionEvent[], end: number, maxMessages: number): { cut: number; filled: boolean } {
  let count = 0
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    count++
    const sources = (event as { sourceEventSeqs?: number[] }).sourceEventSeqs
    let groupStart = event.seq
    if (sources !== undefined) {
      for (const source of sources) {
        if (source < groupStart) groupStart = source
      }
    }
    if (count >= maxMessages) return { cut: groupStart, filled: true }
  }
  return { cut: 0, filled: false }
}

/**
 * Message-boundary pagination: count maxMessages append-origin messages
 * backwards from the window tail. Replacement copies never entered the
 * conversation a reader sees — they restate a shadowed range for the model
 * alone — so they consume no quota; the page stays one contiguous raw range,
 * which keeps a compaction's log-only `compaction/summary` record on the same page as its
 * replacement. The cut is the starting seq of the oldest message group (chunks
 * group via sourceEventSeqs — never cut mid-message). The tail page naturally
 * includes the in-progress partial. Both boundaries are located by binary
 * search and only the page itself is copied: a long log costs O(log N + page),
 * never a full-log copy or filter.
 */
function paginate(
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number,
): { events: SessionEvent[]; hasMore: boolean } {
  const end = beforeSeq === undefined ? events.length : lowerBound(events, beforeSeq)
  const { cut } = messageCut(events, end, maxMessages)
  return { events: events.slice(lowerBound(events, cut), end), hasMore: cut > 0 }
}

/** Wrap an ok result echoing the request's rpcId. */
function ok<T>(request: RpcRequest<unknown>, value: T): RpcResponse<T> {
  return { rpcId: request.rpcId, result: { ok: true, value } }
}

/**
 * Build the provider/model catalog over every registered route. Shared by the
 * session-scoped `session.models` and host-scoped `llm.models`. Catalog
 * membership stays advisory: an unlisted session selection remains valid for
 * provider dispatch, but is not injected back into the selector after its
 * owning catalog stops advertising it. Per-provider failures ride `failures`
 * without failing the sound groups; groups that advertise nothing are dropped.
 */
async function buildModelCatalog(ctx: Context): Promise<{
  groups: ModelProviderGroup[]
  failures: ModelCatalogFailure[]
}> {
  const catalog = await Promise.all(ctx.llm.listProviders().map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning: ModelReasoning | undefined = resolved.reasoning === undefined
          ? undefined
          : {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...effort.description === undefined
                ? {}
                : { description: effort.description },
            })),
            ...resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort },
          }
        return {
          id: model.id,
          name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
          ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
          ...reasoning === undefined ? {} : { reasoning },
        }
      }))
      const group: ModelProviderGroup = {
        id: provider.id,
        name: provider.name,
        models: entries,
      }
      return { kind: 'group' as const, group }
    } catch (error: unknown) {
      const failure: ModelCatalogFailure = {
        id: provider.id,
        name: provider.name,
        message: error instanceof Error ? error.message : String(error),
      }
      return { kind: 'failure' as const, failure }
    }
  }))
  return {
    groups: catalog.flatMap(item => item.kind === 'group' ? [item.group] : []).filter(group => group.models.length > 0),
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/** Wrap an error result echoing the request's rpcId. */
function err<T>(request: RpcRequest<unknown>, error: RpcError): RpcResponse<T> {
  return { rpcId: request.rpcId, result: { ok: false, error } }
}

/**
 * The RPC refusal a preset failure becomes, or undefined when the failure is
 * about something else.
 *
 * Both the session-create path and the switch path can be handed the same two
 * failures, and a client that has to branch on the code needs them worded the
 * same from either.
 * @param request - the request being answered.
 * @param error - the thrown value.
 * @returns the refusal, or undefined when the caller should keep handling.
 */
function presetFailure(request: RpcRequest<unknown>, error: unknown): RpcResponse<never> | undefined {
  if (error instanceof UnknownPresetError) {
    return err(request, {
      code: 'agent-preset-not-found',
      message: error.message,
      details: { agentPreset: error.presetId, available: [...error.available] },
    })
  }
  if (error instanceof PresetMountError) {
    return err(request, {
      code: 'agent-preset-invalid',
      message: error.message,
      details: { agentPreset: error.presetId, reason: error.reason },
    })
  }
  return undefined
}

/**
 * Frames one subscription may queue before the host stops serving it.
 *
 * A client that stops reading leaves its socket open — a suspended tab, a sleeping
 * laptop — while every event of every attached session keeps landing in its queue,
 * so an unbounded queue is not a slow client but an unbounded per-subscription heap.
 * Ending the subscription closes its SSE body; the client's recovery is the one it
 * already implements for a dropped stream: reopen (fresh baseline frames, replayed
 * approvals and questions) and refetch history, which is also the only recovery that
 * can put the answerable frames it missed back in front of the user.
 */
export const MAX_BUFFERED_FRAMES = 20_000

/**
 * Simple async queue: core callbacks push, the AsyncIterable pulls; abort/return
 * cleans up. Exported for the test that owns the overflow decision.
 */
export class FrameQueue<F> {
  private buffer: F[] = []
  private waiter: (() => void) | undefined
  private done = false

  /**
   * @param onOverflow - reports a subscription the host stopped serving; the queue
   * has already released its backlog by the time this runs.
   * @param visible - the subscribing principal's session visibility, when a
   * carrier serves several principals; absent means every session is visible.
   */
  constructor(
    private readonly onOverflow: () => void,
    private readonly visible?: SessionVisibility,
  ) {}

  push(item: F): void {
    if (this.done) return
    if (this.buffer.length >= MAX_BUFFERED_FRAMES) {
      // Releasing the backlog is the point: a reader this far behind starts over.
      this.buffer = []
      this.onOverflow()
      this.end()
      return
    }
    this.buffer.push(item)
    this.waiter?.()
  }

  /**
   * Whether this subscription may receive a frame naming one session. A frame
   * naming no session (stream errors, workspace snapshots) is always accepted.
   * @param sessionId - the session the frame belongs to, when it names one.
   * @returns true when the frame passes this subscription's visibility.
   */
  accepts(sessionId: string | undefined): boolean {
    return sessionId === undefined || this.visible === undefined || this.visible(sessionId)
  }

  /**
   * Push one session-scoped frame, dropped before queuing when this
   * subscription's principal may not see that session. A frame naming no
   * session (stream errors, workspace snapshots) passes unconditionally.
   * @param item - the frame to deliver.
   * @param sessionId - the session the frame belongs to, when it names one.
   */
  pushVisible(item: F, sessionId: string | undefined): void {
    if (!this.accepts(sessionId)) return
    this.push(item)
  }

  end(): void {
    this.done = true
    this.waiter?.()
  }

  async *iterate(signal: AbortSignal, cleanup: () => void): AsyncGenerator<F> {
    const onAbort = (): void => { this.end() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (true) {
        while (this.buffer.length > 0) yield this.buffer.shift() as F
        if (this.done || signal.aborted) return
        await new Promise<void>((resolve) => { this.waiter = resolve })
        this.waiter = undefined
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      cleanup()
    }
  }
}

/**
 * Server-side frame mint: pure pushes get a fresh rpcId per frame (answerable
 * frames — approval/question requested — mint their stable id in their
 * pending registries instead).
 */
function frame<F>(payload: F): RpcRequest<F> {
  return { rpcId: RpcId(randomUUID()), payload }
}

/**
 * Narrow one allowlisted host event's argument list to the JSON values the
 * wrapper frame carries. A rejected argument is an allowlist mistake (the
 * forwarded path applies no projection), not hostile input, so it throws rather
 * than degrading to a lossy frame. The throw surfaces where the forwarding
 * listener runs, so the emitter's own listener containment logs it and drops
 * that frame — loud in the Host log, not at load or at the emit. Exported for
 * the test that owns this decision: every currently allowlisted event has a
 * statically JSON-safe payload, so a type-legal `ctx.emit` cannot reach the
 * rejection branch.
 * @param event - forwarded host event name, named in the failure.
 * @param args - the emitter's argument list.
 * @returns the same arguments typed as JSON values.
 */
export function assertJsonArgs(event: string, args: readonly unknown[]): JsonValue[] {
  for (const [index, arg] of args.entries()) {
    if (!isJsonValue(arg)) {
      throw new Error(`forwarded host event "${event}" argument ${index} is not lossless JSON data`)
    }
  }
  return args as JsonValue[]
}

/** Queue the subscription baseline frame. */
function subscribeSession(queue: FrameQueue<RpcRequest<MuxFrame>>, session: Session): void {
  queue.pushVisible(frame({ type: 'session/subscribed', sessionId: session.id, lastSeq: session.seq - 1 }), String(session.id))
}

/**
 * Project registry snapshots onto the wire view, dropping the three internal
 * fields {@link JobView} documents as absent.
 */
function jobViews(snapshots: readonly JobSnapshot[]): JobView[] {
  return snapshots.map(job => ({
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...job.detail === undefined ? {} : { detail: job.detail },
    startedAt: job.startedAt,
    ...job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt },
  }))
}

/**
 * Whether the session's conversation has started: no turn has run yet (a
 * turn is one model-loop execution). Standalone plugin events — command
 * lifecycle records, plan/mode, titles, goals — never open a turn, so
 * running `/plan` or `/goal` on a fresh session keeps it blank
 * (list-hidden, reusable).
 */
function sessionBlank(session: Session): boolean {
  return !session.events.some(event => event.type === 'turn/start')
}

/** Advance the Session-list hint projection by one committed event. */
function applySessionListMetadata(state: SessionListMetadata, event: SessionEvent): SessionListMetadata {
  const blank = state.blank && event.type !== 'turn/start'
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  return blank === state.blank && lastPromptAt === state.lastPromptAt
    ? state
    : { blank, lastPromptAt }
}

/** Fold exact list metadata for an attached Session. */
function sessionListMetadata(events: readonly SessionEvent[]): SessionListMetadata {
  let state: SessionListMetadata = { blank: true, lastPromptAt: null }
  for (const event of events) state = applySessionListMetadata(state, event)
  return state
}

/** Sort by creation or latest human prompt, whichever is newer. */
function sessionListUpdatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

/** Shared Session-header projection for list baselines and creation frames. */
function sessionListFields(header: SessionHeader, events: readonly SessionEvent[] = []): {
  parentSessionId?: SessionId
  origin?: 'subagent'
  cwd?: string
  agentPreset?: string
} {
  // The preset comes from the log, not the header: a session that switched
  // while blank ran its turns under the newer composition, and a picker
  // showing the creation-time value would contradict what the model saw.
  const agentPreset = resolveSessionPreset({ header, events })
  return {
    ...header.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    ...agentPreset === undefined ? {} : { agentPreset },
  }
}

/**
 * Whether a header describes a conversation the user opened, rather than a delegated run.
 *
 * A subagent session is a child of another session (`parentSession`) or declares `origin:
 * 'subagent'`. It is a real session with a real log, but not a row of the conversation sidebar:
 * the sidebar would hide it again, and the client that wants them asks `subagents.list`.
 * @param header - the session header from memory or persistence.
 * @returns `true` when the session is a delegated child.
 */
function isSubagentHeader(header: Pick<SessionHeader, 'parentSession' | 'origin'>): boolean {
  return header.parentSession !== undefined || header.origin === 'subagent'
}

/**
 * SessionSummary projection for attached (in-memory) sessions. The list
 * metadata comes from the registry's incrementally-maintained
 * `sessionListMetadata` cell when the caller already read it; the full-log
 * fold is only the fallback for a composition without the projection seam.
 * @param session - the attached session to summarize.
 * @param running - whether its agent is running.
 * @param metadata - the projection cell's current value, when available.
 * @returns the session's list row.
 */
function summarize(session: Session, running: boolean, metadata?: SessionListMetadata): SessionSummary {
  const listMetadata = metadata ?? sessionListMetadata(session.events)
  return {
    sessionId: session.id,
    updatedAt: sessionListUpdatedAt(session.header, listMetadata),
    running,
    blank: listMetadata.blank,
    ...sessionListFields(session.header, session.events),
  }
}

/**
 * Verify a possibly blank cold Session only when its physical artifact passes
 * the configured per-Session size check. A stale `blank: true`, an
 * absent cache row, a large or location-less artifact, and read failures all
 * resolve to visible (`false`); listing must never hide a conversation on a
 * cache hint or an unavailable optimization.
 */
async function probeColdSessionMetadata(
  ctx: Context,
  persistence: SessionPersistence,
  meta: SessionHeader,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<SessionListMetadata | undefined> {
  if (maxBytes === 0) return undefined
  signal?.throwIfAborted()
  const location = persistence.locate(meta)
  if (location === undefined) return undefined
  signal?.throwIfAborted()
  let size: number
  try {
    size = (await stat(location.path)).size
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
  if (size > maxBytes) return undefined
  try {
    const { events } = await persistence.readFrom(meta.id, 0, signal)
    signal?.throwIfAborted()
    return sessionListMetadata(events)
  } catch (error) {
    signal?.throwIfAborted()
    ctx.logger.warn(`session.list: blank probe for "${meta.id}" failed (serving it as visible): ${String(error)}`)
    return undefined
  }
}

/** SessionSummary projection for a cold persisted Session. */
async function summarizeCold(
  ctx: Context,
  persistence: SessionPersistence,
  meta: SessionHeader,
  metadata: SessionListMetadata | undefined,
  blankProbeMaxBytes: number,
  signal?: AbortSignal,
): Promise<SessionSummary> {
  const probed = metadata?.blank === false
    ? undefined
    : await probeColdSessionMetadata(ctx, persistence, meta, blankProbeMaxBytes, signal)
  return {
    sessionId: meta.id,
    updatedAt: sessionListUpdatedAt(meta, probed ?? metadata),
    running: false,
    blank: metadata?.blank === false ? false : probed?.blank ?? false,
    // Header-only: reading the log for a blank-window preset switch would
    // defeat the same index read, and attaching the session replaces this row
    // with `summarize()`, which resolves the switch from the events.
    ...sessionListFields(meta),
  }
}

/** Map a browse-primitive failure onto the wire error vocabulary (unknown throws stay internal). */
function directoryError(error: unknown): RpcError {
  if (error instanceof DirectoryPickerError) {
    return { code: error.code, message: error.message, details: { path: error.path } }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} }
}

/**
 * Decide what a connectivity test actually connects to: the draft in the payload,
 * or a saved row's own endpoint and credential.
 *
 * A saved row exists so a form never has to hold the credential again — and so a
 * credential is never sent back to a browser. The reuse is narrow on purpose: the
 * stored headers apply only while the effective endpoint is still the stored one,
 * so a test cannot redirect a secret to another host.
 * @param payload - the test request.
 * @param saved - the rows the caller may draw from: their own first, then the deployment register.
 * @returns the endpoint, headers and budget to test with.
 * @throws TypeError when the request names neither a url nor a saved row, or names a row that is not there.
 */
export function resolveMcpProbeTarget(
  payload: McpProbeInput,
  saved: readonly ExternalMcpServerRecord[],
): { url: string; headers: Record<string, string>; timeoutMs?: number } {
  const name = payload.serverName?.trim()
  const row = name === undefined || name === '' ? undefined : saved.find(entry => entry.serverName === name)
  if (name !== undefined && name !== '' && row === undefined) {
    throw new TypeError(`no saved server named "${name}" to test; send a url, or save the row first`)
  }
  const url = payload.url?.trim() ?? row?.url
  if (url === undefined || url === '') {
    throw new TypeError('a connectivity test needs a url, or the serverName of a saved row')
  }
  const headers = payload.headers ?? (row !== undefined && row.url === url ? row.headers : {})
  return payload.timeoutMs === undefined ? { url, headers } : { url, headers, timeoutMs: payload.timeoutMs }
}

/**
 * The refusal a connectivity test answers with when the request itself cannot be
 * resolved.
 * @param error - whatever the resolver threw.
 * @param serverName - the row the caller named, if any.
 * @returns the wire error.
 */
function mcpProbeError(error: unknown, serverName: string | undefined): RpcError {
  return {
    code: 'mcp-server-invalid',
    message: error instanceof Error ? error.message : String(error),
    // The code's details always name the row; an unresolvable draft has none, and
    // the message is what explains that case.
    details: { serverName: serverName ?? '' },
  }
}

/**
 * Remove credential values from a text that is about to reach a surface, a log
 * line, or both. An upstream that echoes the request headers in an error page is
 * not a reason to pass a third party's token along.
 * @param text - the endpoint's own message, when there is one.
 * @param headers - the headers the test carried.
 * @returns the text with every recognizable header value replaced.
 */
function redactSecrets(text: string | undefined, headers: Record<string, string>): string | undefined {
  if (text === undefined) return undefined
  let scrubbed = text
  for (const value of Object.values(headers)) {
    // Short values would redact incidental text; a credential is not three characters.
    if (value.length < 6) continue
    scrubbed = scrubbed.split(value).join('[redacted]')
  }
  return scrubbed
}

/** Resolved Agent model and project-directory defaults consumed by the API implementation. */
export interface ApiProxyDefaults {
  /**
   * The model selection a session starts from when its own log names none. Read on
   * every access rather than captured, so a default saved during this process
   * reaches the sessions that have not run a turn yet.
   */
  defaultModelSelection: () => ModelSelection
  /**
   * Record a selection as the new default. Either absent, or a closure that
   * may itself decline — the gateway plugin always passes one, and it no-ops
   * when the deployment mounts no settings provider or when the write races
   * service teardown. A switch then stays process-local. A rejection is
   * reported and swallowed: the switch already applies to its own session,
   * and undoing it because storage failed would be the worse outcome.
   */
  saveDefaultModelSelection?: (selection: ModelSelection) => Promise<void>
  /**
   * Default project directory for new sessions whose create request carries no
   * cwd. `{sessionId}` in it is replaced with the created session's id, so a
   * deployment whose sessions run inside a sandbox names the session's own
   * directory there instead of one path they all share.
   */
  cwd: string
  /** Cross-replica event bus source; absent, the mux delivers only in-process sessions. */
  remoteSessionEvents?: RemoteSessionEventSource
  /** Idle budget before a live agent is evicted to cold (ms); 0/absent disables eviction. */
  agentIdleTimeoutMs?: number
  /** Idle-agent reaper scan interval (ms); defaults to 60000. */
  agentReapIntervalMs?: number
  /** Native open-with-default-application; injectable for carrier tests. */
  openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native text-editor handoff; injectable for settings-document tests. */
  openTextFile?: (path: string, signal: AbortSignal) => Promise<void>
  /** Validated DEFLATE level for session-log ZIP entries; defaults to 6. */
  sessionExportCompressionLevel?: SessionLogCompressionLevel
  /** Maximum artifact size eligible for one cold blankness read. */
  coldBlankProbeMaxBytes?: number
  /**
   * How many sessions one `session.list` answer may carry, newest first.
   *
   * Defaults to {@link DEFAULT_SESSION_LIST_LIMIT}. The bound decides how much storage work one
   * listing costs, because every returned cold session is enriched with a projection read, so a
   * deployment that expects large cases keeps it modest and lets search reach older sessions.
   */
  sessionListLimit?: number
  /**
   * Whether handing a path to the native opener can work at all — the
   * `hasDocument` capability the preset roster reports, and the switch
   * between opening a preset directory and answering its path as text.
   * Absent, an injected `openPath` counts as openable and everything else
   * falls back to platform detection ({@link canOpenNativePath}).
   */
  canOpenPath?: () => boolean
  /**
   * Whether this gateway registers the `userQuestions` provider that routes a
   * question to connected mux clients (the web face). Absent, it does — the
   * single-host default. A deployment that answers questions elsewhere (the
   * multi-tenant business channel) passes `false`: the seam accepts exactly one
   * provider per context, so leaving both mounted fails the load.
   */
  userQuestionsProvider?: boolean
  /**
   * Whether a new session's project directory is created on this Host before
   * the session starts (default: true). A deployment whose sessions run inside
   * a sandbox sets `false`: the directory belongs to the sandbox's mounts, the
   * sandbox creates it on the session's first command, and a path this Host
   * cannot own must not be created here.
   */
  createProjectDirectory?: boolean
}

/** The tool/call payload fields the presenter path reads. */
interface ToolCallData { callId: string; name: string; arguments: string }
/**
 * One outstanding approval question: the stable server-request id, the frame
 * material replayed to late mux subscribers, and the resolver that settles the
 * answerer's promise back into `ctx.approval`.
 */
interface PendingApproval {
  rpcId: RpcId
  sessionId: SessionId
  approvalId: ApprovalRequestId
  toolName: string
  callId?: CallId
  reason?: string
  resolve(outcome: ApprovalOutcome): void
}

/** Project a pending entry into its answerable mux frame (initial push and mux-open replay share it). */
function requestedFrame(pending: PendingApproval): RpcRequest<MuxFrame> {
  return {
    rpcId: pending.rpcId,
    payload: {
      type: 'approval/requested',
      sessionId: pending.sessionId,
      approvalId: pending.approvalId,
      toolName: pending.toolName,
      ...pending.callId === undefined ? {} : { callId: pending.callId },
      ...pending.reason === undefined ? {} : { reason: pending.reason },
    },
  }
}

/** One host-owned question wait, addressed by the stable server-request id. */
interface PendingQuestion {
  rpcId: RpcId
  sessionId: SessionId
  questions: AskUserQuestionItem[]
  resolve: (answer: AskUserQuestionAnswer) => void
  reject: (error: UserQuestionError) => void
  signal?: AbortSignal
  onAbort?: () => void
}

/** Validate one answer batch against the exact question request it resolves. */
function matchesQuestions(payload: QuestionResponsePayload, pending: PendingQuestion): boolean {
  if (payload.sessionId !== pending.sessionId) return false
  const answers = payload.answer.answers
  if (answers.length !== pending.questions.length) return false
  return answers.every((answer, index) => {
    const question = pending.questions[index] as AskUserQuestionItem
    if (answer.id !== question.id) return false
    if (new Set(answer.selected).size !== answer.selected.length) return false
    const custom = answer.custom?.trim()
    if (custom !== undefined && custom === '') return false
    if (question.multiSelect !== true) {
      if (custom !== undefined && answer.selected.length > 0) return false
      if (answer.selected.length > 1) return false
    }
    const labels = new Set(question.options?.map(option => option.label) ?? [])
    return answer.selected.every(label => labels.has(label))
  })
}

/**
 * Compute the render intent for a tool/call or tool/result event through the
 * presenters registered at this moment; every other event type gets none. A
 * result's presenter needs its call's parsed args — `argsFor` supplies them
 * (live: the per-session call table; history: an in-page backscan), returning
 * undefined when the pairing is unavailable (e.g. the call fell off the page),
 * which soft-falls to no view. Presenter or JSON.parse throws also soft-fall:
 * the client's documented default (generic JSON card) covers every miss.
 */
function viewFor(
  ctx: Context,
  event: SessionEvent,
  argsFor: (callId: string) => unknown,
  // Presenters live with the definitions, and definitions live in the scope
  // chain: a preset registers its tools into its standing layer. A live agent
  // is a scope whose chain passes through its preset; a cold read passes the
  // preset's standing key directly — no agent, no resume. An undefined scope
  // sees only the global layer, which is the pre-preset deployment shape.
  scope?: ScopeKey,
): ToolEventView | undefined {
  try {
    if (event.type === 'tool/call') {
      const { name, arguments: raw } = event.data as ToolCallData
      const view = ctx.tools.get(name, scope)?.presentCall?.(JSON.parse(raw))
      return view === undefined ? undefined : { for: 'call', view }
    }
    if (event.type === 'tool/result') {
      const { message, meta } = event.data
      const [result] = message.content
      const callId = message.source.callId
      const call = argsFor(callId) as { name: string; args: unknown } | undefined
      if (call === undefined) return undefined
      const view = ctx.tools.get(call.name, scope)?.presentResult?.(call.args, {
        content: result.content,
        isError: result.isError === true,
        ...meta === undefined ? {} : { meta },
      })
      return view === undefined ? undefined : { for: 'result', view }
    }
  } catch (error: unknown) {
    // A throwing presenter (or unparseable arguments) must not break delivery;
    // the event still ships, just without a view.
    console.error(`api-proxy: presenter failed for ${event.type}, falling back to generic: ${String(error)}`)
  }
  return undefined
}

/**
 * Resolve a tool/result's call pairing by scanning a window of events backwards
 * for the matching tool/call. Used by the history path (the page is the
 * window — a cross-page pairing soft-falls to no view) and by live-path table
 * misses after a reconnect-eviction.
 */
function backscanArgs(events: readonly SessionEvent[], callId: string): { name: string; args: unknown } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent
    if (event.type !== 'tool/call') continue
    const data = event.data as ToolCallData
    if (data.callId !== callId) continue
    try {
      return { name: data.name, args: JSON.parse(data.arguments) }
    } catch {
      // Unparseable stored arguments: same soft-fall as a live parse failure.
      return undefined
    }
  }
  return undefined
}

/**
 * Attach each event's render intent, pairing tool results within the given
 * window (a call outside the window soft-falls to no view).
 * @param ctx - context carrying the tool-presenter registry.
 * @param events - the page or delta window being decorated.
 * @param scope - preset scope the presenters resolve in.
 * @returns the window's history entries.
 */
function withViews(ctx: Context, events: readonly SessionEvent[], scope?: ScopeKey): HistoryEntry[] {
  return events.map((event) => {
    const view = viewFor(ctx, event, callId => backscanArgs(events, callId), scope)
    return { event, ...view === undefined ? {} : { view } }
  })
}

/** Render one detached history page through the same presenter path as ordinary history. */
function historyPage(
  ctx: Context,
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number | undefined,
  scope?: ScopeKey,
): { events: HistoryEntry[]; hasMore: boolean } {
  const page = paginate(events, beforeSeq, maxMessages ?? DEFAULT_MAX_MESSAGES)
  return { events: withViews(ctx, page.events, scope), hasMore: page.hasMore }
}

/**
 * The delta slice of a transcript: every event after a client watermark, oldest
 * first, bounded by an event count rather than by messages.
 *
 * This is the recovery read behind a stalled stream: the caller already folded
 * everything up to `afterSeq`, so the answer is only the gap. The bound is by
 * events because a message page cannot bound one long turn — a single assistant
 * message owns every tool and chunk event of that turn, which is why a
 * `maxMessages` page of such a session runs to tens of megabytes while the gap
 * a poller actually missed is a handful of events. `hasMore` reports that the
 * delta continues, and the caller then polls from the last `seq` it received.
 * @param ctx - context carrying the tool-presenter registry.
 * @param events - the session's whole log, oldest first.
 * @param afterSeq - watermark: only events with a greater `seq` are returned.
 * @param maxEvents - caller's bound; clamped to {@link HISTORY_DELTA_MAX_EVENTS}.
 * @param scope - preset scope the presenters resolve in.
 * @returns the delta window with its views, and whether it was cut short.
 */
function historyDelta(
  ctx: Context,
  events: readonly SessionEvent[],
  afterSeq: number,
  maxEvents: number | undefined,
  scope?: ScopeKey,
): { events: HistoryEntry[]; hasMore: boolean } {
  const limit = Math.min(maxEvents ?? HISTORY_DELTA_MAX_EVENTS, HISTORY_DELTA_MAX_EVENTS)
  // The watermark is a binary search, not a full-log filter: a poller that
  // missed a handful of events pays O(log N + gap) on a log of any length.
  const start = lowerBound(events, afterSeq + 1)
  const window = events.slice(start, start + limit)
  return { events: withViews(ctx, window, scope), hasMore: start + limit < events.length }
}

/**
 * The projection baseline for one history tail page: the registry's
 * watermark-cache snapshot — one fully synchronous read (no await between the
 * page slice and this), so all values and `asOfSeq` form a single consistent
 * cut and `asOfSeq` equals the window tail event seq. The carrier holds zero
 * domain knowledge (each value passed its unit's own schema inside the
 * registry). An absent registry means the deployment has no projection seam:
 * the whole block is absent and clients treat every key as capability-absent.
 */
/**
 * Which session a transcript read is served from. An attached session is the
 * live object and keeps appending, so its events and projection baseline are
 * read together in one synchronous step; a detached one is already a frozen
 * inspection.
 */
type HistorySource =
  | { readonly kind: 'attached'; readonly session: Session }
  | { readonly kind: 'detached'; readonly header: SessionHeader; readonly events: SessionEvent[] }

function projectionsFor(ctx: Context, session: Session): SessionProjectionsBlock | undefined {
  const registry = ctx.get('sessionProjections')
  if (registry === undefined) return undefined
  return registry.snapshot(session)
}

/**
 * The projection baseline of one attached session.list row: the registry's
 * live watermark cut, read synchronously with the events the row already
 * reflects. The block shape (values + asOfSeq) matches the history tail's, so
 * a client seeds its value store under the same higher-seq-wins rule. Any
 * failure — and an empty value set — yields an absent block: a listing without
 * projections is degraded, never broken.
 */
function listProjectionsFor(ctx: Context, session: Session): SessionProjectionsBlock | undefined {
  try {
    const block = ctx.get('sessionProjections')?.snapshot(session)
    return block !== undefined && Object.keys(block.values).length > 0 ? block : undefined
  } catch (error) {
    ctx.logger.warn(`session.list: projection column for "${session.id}" failed (serving the row without it): ${String(error)}`)
    return undefined
  }
}

/**
 * The projection baseline of one cold session.list row from the persisted
 * projection cache's identity-checked stored rows — the listing use case the
 * cache exists for, and the reason a cold row costs no log read. The cache
 * loads the ambient partition's table on first use, so only the first listing
 * of a partition touches the medium, and only with that partition's stored
 * checkpoints.
 * @param ctx - context carrying the optional projection cache and logger.
 * @param meta - the cold session's stored header (identity witness).
 * @returns the stored cut, or undefined when no usable row exists.
 */
async function cachedListProjections(ctx: Context, meta: SessionHeader): Promise<SessionProjectionsBlock | undefined> {
  try {
    const block = await ctx.get('sessionProjectionCache')?.cachedSnapshot(meta)
    return block !== undefined && Object.keys(block.values).length > 0 ? block : undefined
  } catch (error) {
    ctx.logger.warn(`session.list: projection column for "${meta.id}" failed (serving the row without it): ${String(error)}`)
    return undefined
  }
}

/**
 * Projection baseline for one cold session.list row whose persisted checkpoint
 * is missing — a session whose throttled write-behind had not fired before its
 * host stopped, or one written before the cache was mounted. The stored-row
 * read stays the fast path; a miss goes through the cache's own cold-read
 * ladder, which pays the log read once and writes the checkpoint back, so the
 * next listing of that session is a stored-row read — a client still receives
 * every projection the session log implies (the title included) instead of a
 * bare session id. A deployment that mounts no cache folds the log directly.
 * Fail-soft on the same terms as {@link listProjectionsFor}: a listing without
 * projections is degraded, never broken.
 * @param ctx - context carrying the projection cache, registry, persistence and logger.
 * @param meta - the cold session's stored header.
 * @param signal - cancellation for the persistence read.
 * @returns the derived baseline, or undefined when nothing can serve one.
 */
async function coldListProjections(
  ctx: Context,
  meta: SessionHeader,
  signal?: AbortSignal,
): Promise<SessionProjectionsBlock | undefined> {
  const cached = await cachedListProjections(ctx, meta)
  if (cached !== undefined) return cached
  const cache = ctx.get('sessionProjectionCache')
  if (cache !== undefined) {
    try {
      const block = await cache.coldSnapshot(meta.id, signal)
      return Object.keys(block.values).length > 0 ? block : undefined
    } catch (error) {
      signal?.throwIfAborted()
      ctx.logger.warn(`session.list: cold projection read for "${meta.id}" failed (serving the row without it): ${String(error)}`)
      return undefined
    }
  }
  const registry = ctx.get('sessionProjections')
  const persistence = ctx.get('sessionPersistence')
  if (registry === undefined || persistence === undefined) return undefined
  try {
    const { events } = await persistence.readFrom(meta.id, 0, signal)
    signal?.throwIfAborted()
    const block = registry.restore({}, events, 0).snapshot
    return Object.keys(block.values).length > 0 ? block : undefined
  } catch (error) {
    signal?.throwIfAborted()
    ctx.logger.warn(`session.list: cold projection read for "${meta.id}" failed (serving the row without it): ${String(error)}`)
    return undefined
  }
}

/** Projection baseline for a detached history tail without Agent activation. */
function detachedProjectionsFor(
  ctx: Context,
  events: readonly SessionEvent[],
): SessionProjectionsBlock | undefined {
  const registry = ctx.get('sessionProjections')
  if (registry === undefined) return undefined
  return registry.restore({}, events, 0).snapshot
}

/**
 * Best-effort projections for one subagent history page, fail-soft like
 * {@link listProjectionsFor}: a registered unit throwing on a corrupt payload
 * never blocks transcript reading — the page is served without the block.
 * @param ctx - context carrying the logger for the degradation warning.
 * @param childSessionId - the child whose page is being decorated.
 * @param compute - the arm-specific fold (live watermark or detached restore).
 * @returns the projections block, or undefined when the fold failed.
 */
function subagentHistoryProjections(
  ctx: Context,
  childSessionId: SessionId,
  compute: () => SessionProjectionsBlock | undefined,
): SessionProjectionsBlock | undefined {
  try {
    return compute()
  } catch (error) {
    ctx.logger.warn(`subagent.history: projections for "${childSessionId}" failed (serving the page without them): ${String(error)}`)
    return undefined
  }
}

/** Map continuation admission failures without exposing provider details. */
function subagentPromptError(
  request: RpcRequest<{ childSessionId: SessionId }>,
  error: unknown,
  signal: AbortSignal,
): RpcResponse<never> {
  const childSessionId = request.payload.childSessionId
  if (signal.aborted) {
    return err(request, { code: 'cancelled', message: 'subagent prompt was cancelled', details: {} })
  }
  if (error instanceof SubagentError) {
    switch (error.code) {
      case 'NOT_RESUMABLE':
        return err(request, {
          code: 'subagent-not-resumable',
          message: 'subagent cannot be resumed',
          details: { childSessionId },
        })
      case 'UNAUTHORIZED':
        return err(request, {
          code: 'subagent-unauthorized',
          message: 'subagent does not belong to this parent',
          details: { childSessionId },
        })
      case 'DRAINING':
      case 'ACTIVATION_CLOSING':
      case 'CONTINUATION_UNAVAILABLE':
      case 'PERSISTENCE_UNAVAILABLE':
        return err(request, {
          code: 'subagent-delivery-unavailable',
          message: 'subagent follow-up is temporarily unavailable',
          details: { childSessionId },
        })
      default:
        break
    }
  }
  return err(request, { code: 'internal', message: 'subagent prompt failed', details: {} })
}

/** Stable RPC face of the missing projections capability, shared by every catalog read path. */
function projectionsUnavailableError(): RpcError {
  return {
    code: 'internal',
    message: 'subagent catalog is unavailable: this deployment does not mount the sessionProjections registry (load @deepseek-ai/dsh-session-projection)',
    details: {},
  }
}

/** Verify one address and mode against the complete direct-child catalog. */
async function catalogChild(
  ctx: Context,
  address: SubagentAddress,
  signal?: AbortSignal,
): Promise<{
  entry?: Extract<CatalogSubagentListEntry, { kind: 'child' }>
  error?: RpcError
}> {
  const { parentSessionId, childSessionId, mode } = address
  try {
    const entries = await ctx.subagents.listChildren(parentSessionId, signal)
    const entry = entries.find(candidate => candidate.id === childSessionId)
    if (entry === undefined || (entry.kind === 'child' && entry.mode !== mode)) {
      return {
        error: {
          code: 'subagent-not-found',
          message: `session "${childSessionId}" is not a ${mode} direct child of "${parentSessionId}"`,
          details: { parentSessionId, childSessionId },
        },
      }
    }
    if (entry.kind === 'diagnostic') {
      return {
        error: {
          code: 'subagent-catalog-diagnostic',
          message: `subagent "${childSessionId}" is ${entry.reason}`,
          details: { parentSessionId, childSessionId, reason: entry.reason },
        },
      }
    }
    return { entry }
  } catch (error: unknown) {
    if (signal?.aborted || (error instanceof SubagentError && error.code === 'CANCELLED')) {
      return { error: { code: 'cancelled', message: 'subagent catalog read was cancelled', details: {} } }
    }
    if (error instanceof SubagentError && error.code === 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE') {
      return { error: projectionsUnavailableError() }
    }
    return { error: { code: 'internal', message: 'subagent catalog read failed', details: {} } }
  }
}

/**
 * The requested preset differs from the one this session already runs.
 *
 * A session's composition is fixed at creation: its history was produced under
 * that preset's tools, so adopting the identity under a different one would
 * replay tool calls the rebuilt agent cannot make. Naming a different preset
 * is therefore a caller error rather than a switch.
 */
/** The roster is absent: this deployment composes no agent presets at all. */
function noRoster(agentPreset: string): RpcError {
  return {
    code: 'agent-preset-not-found',
    message: 'this deployment composes no agent presets',
    details: { agentPreset, available: [] },
  }
}

/** Map one authoring/roster failure onto its wire code. */
function presetError(agentPreset: string, error: unknown): RpcError {
  if (error instanceof UnknownPresetError) {
    return {
      code: 'agent-preset-not-found',
      message: error.message,
      details: { agentPreset: error.presetId, available: [...error.available] },
    }
  }
  if (error instanceof PresetNotWritableError) {
    return { code: 'agent-preset-read-only', message: error.message, details: { agentPreset, reason: error.message } }
  }
  if (error instanceof InvalidPresetIdError || error instanceof PresetExistsError) {
    return { code: 'agent-preset-invalid', message: error.message, details: { agentPreset, reason: error.message } }
  }
  return { code: 'internal', message: `agent preset "${agentPreset}": ${String(error)}`, details: {} }
}

/** The one skill tier this surface writes: the calling user's own directory. */
const USER_SKILL_TIER: SkillTierKind = 'user-global'

/** Absence of the installation seam, phrased for the management caller that asked for a skill write. */
function skillInstallAbsent(): RpcError {
  return {
    code: 'internal',
    message: 'skill installation is absent: no composition mounts @deepseek-ai/dsh-skill-install',
    details: {},
  }
}

/**
 * Map one skill-installation refusal onto its wire code. The seam's own reason
 * rides along as `details.reason`, and the coded document issues it carries ride
 * along too, so a caller can report which line of `SKILL.md` made a bundle or an
 * installed entry unloadable instead of a generic failure.
 * @param error - thrown value from `ctx.skillInstall`.
 * @param what - the operation the message attributes an unrecognized failure to.
 * @returns the wire error for the request that raised it.
 */
function skillRefusal(error: unknown, what: 'installation' | 'removal' | 'listing'): RpcError {
  if (error instanceof SkillInstallError) {
    return {
      code: 'skill-rejected',
      message: error.message,
      details: { reason: error.code, issues: skillIssues(error.details?.['issues']) },
    }
  }
  return { code: 'internal', message: `skill ${what} failed: ${String(error)}`, details: {} }
}

/**
 * Forward the document issues a refusal carries, dropping anything that is not
 * one (the seam's detail slot is untyped for callers).
 * @param issues - the refusal detail slot that may hold document issues.
 * @returns the issues carrying a code and a message, in their original order.
 */
function skillIssues(issues: unknown): { code: string; message: string; line?: number }[] {
  if (!Array.isArray(issues)) return []
  return issues.flatMap((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null) return []
    const { code, message, line } = issue as { code?: unknown; message?: unknown; line?: unknown }
    if (typeof code !== 'string' || typeof message !== 'string') return []
    return [{ code, message, ...typeof line === 'number' ? { line } : {} }]
  })
}

class AgentPresetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedPreset: string,
    readonly existingPreset: string | undefined,
  ) {
    super(
      existingPreset === undefined
        ? `session "${sessionId}" records no agent preset, so it cannot be adopted under one; `
        + 'a deployment composing no roster records none on any session — '
        : `session "${sessionId}" already runs agent preset ${JSON.stringify(existingPreset)}; `
      + `requested ${JSON.stringify(requestedPreset)}. A session's preset is fixed at creation.`,
    )
  }
}

/** Requested identity already belongs to a session with another project cwd. */
class SessionCwdConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedCwd: string,
    readonly existingCwd: string | undefined,
  ) {
    super(
      `session "${sessionId}" already exists with cwd ${JSON.stringify(existingCwd)}; `
      + `requested ${JSON.stringify(requestedCwd)}`,
    )
  }
}

/** An explicit Host naming operation would duplicate another Workspace title. */
class WorkspaceNameConflictError extends Error {
  constructor(readonly workspaceName: string) {
    super(`workspace name '${workspaceName}' is already in use`)
    this.name = 'WorkspaceNameConflictError'
  }
}

/** Shared workspace-not-found error response of the workspace.* mutation rows. */
function workspaceNotFound<T>(request: RpcRequest<unknown>, workspaceId: string): RpcResponse<T> {
  return err(request, {
    code: 'workspace-not-found',
    message: `workspace "${workspaceId}" not found`,
    details: { workspaceId },
  })
}

/** Wire projection of one workspace entity (the workspace.* value row). */
function workspaceView(workspace: Workspace): WorkspaceView {
  return {
    workspaceId: workspace.id,
    path: workspace.path,
    title: workspace.title,
    sessionIds: [...workspace.sessionIds],
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  }
}

/** Wire projection of the durable record carried by `domain/changed`. */
function changedWorkspaceView(workspaceId: string, value: unknown): WorkspaceView {
  const record: WorkspaceRecord = workspaceRecord.parse(value)
  return {
    workspaceId: workspaceId as WorkspaceId,
    path: record.path,
    title: record.title,
    sessionIds: [...record.sessionIds],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * Implement ApiProxy over a composed host context.
 * @param ctx - a context with the Host spine and Workspace registry mounted.
 * @param defaults - host routing and project-directory defaults.
 * @returns the ApiProxy implementation.
 */
export function createApiProxy(ctx: Context, defaults: ApiProxyDefaults): ApiProxy {
  const sessionExportCompressionLevel = defaults.sessionExportCompressionLevel
    ?? DEFAULT_SESSION_LOG_COMPRESSION_LEVEL
  const coldBlankProbeMaxBytes = defaults.coldBlankProbeMaxBytes
    ?? DEFAULT_COLD_BLANK_PROBE_MAX_BYTES
  const sessionListLimit = defaults.sessionListLimit ?? DEFAULT_SESSION_LIST_LIMIT
  /** The seed model each create/resume declares; re-read so it never goes stale. */
  const agentOptions = (): AgentOptions => {
    const { provider, model } = defaults.defaultModelSelection()
    return { provider, model }
  }
  type WebModelSelectionRef = ModelSelectionRef & { current: ModelSelection }
  const selections = new WeakMap<Agent, WebModelSelectionRef>()
  /**
   * Serializes `agentPreset.select` per session. Two concurrent selects both
   * pass the blank check, and the second `unmountPresetFor` then finds nothing
   * to unmount because the first already removed the record — leaving two
   * compositions registered into one agent layer. The client's `busy` flag is
   * not enforcement: the wire is reachable directly.
   */
  const presetSwitches = new Map<SessionId, Promise<unknown>>()
  /** Client-chosen identity creation/resume, deduplicated across concurrent retries. */
  const sessionCreations = new Map<SessionId, Promise<Agent>>()
  /** Serializes path ownership and explicit title checks with Workspace mutations. */
  let workspaceCreationChain = Promise.resolve()
  const pendingQuestions = new Map<RpcId, PendingQuestion>()
  const pendingApprovals = new Map<RpcId, PendingApproval>()
  const muxQueues = new Set<FrameQueue<RpcRequest<MuxFrame>>>()
  const imageAdmissionChains = new WeakMap<Agent, Promise<void>>()

  /**
   * Idle-agent eviction: the owned handle and last-use time of each live agent
   * this gateway created. A live agent holds its session's full log in memory;
   * an agent idle past the budget is disposed (its session detaches to cold and
   * the log frees), and the next prompt resumes it from persistence. The handle
   * map is the reclaim mechanism the heap-pressure gate waits on.
   */
  const agentHandles = new Map<SessionId, AgentHandle>()
  const agentLastUsed = new Map<SessionId, number>()
  const agentEvictions = new Map<SessionId, Promise<void>>()
  // The (tenant, user) authority each live agent was created/resumed under. The idle reaper
  // disposes outside any request scope, so teardown's tenant-scoped durable writes (the
  // projection-cache detach checkpoint, persistence retirement) would fail closed with
  // NO_TENANT_IN_SCOPE. Re-enter the captured authority around dispose so those writes resolve
  // the session's own tenant/user instead of the absent ambient request scope.
  const agentScopes = new Map<SessionId, { tenant: Tenant; user: UserId }>()
  const rememberAgentScope = (sessionId: SessionId): void => {
    const tenant = currentTenant()
    const user = currentUser()
    if (tenant !== undefined && user !== undefined) agentScopes.set(sessionId, { tenant, user })
  }
  const agentIdleTimeoutMs = defaults.agentIdleTimeoutMs ?? 0
  if (agentIdleTimeoutMs > 0) {
    const reapIntervalMs = defaults.agentReapIntervalMs ?? 60_000
    ctx.effect(() => {
      const timer = setInterval(() => {
        const now = Date.now()
        for (const [id, handle] of agentHandles) {
          if (agentEvictions.has(id)) continue
          if (handle.agent.status !== 'idle') continue
          if (now - (agentLastUsed.get(id) ?? now) < agentIdleTimeoutMs) continue
          // Mark before disposing so a concurrent ensureSession waits for the
          // teardown and then resumes from persistence instead of racing it.
          const scope = agentScopes.get(id)
          const dispose = scope === undefined
            ? handle.dispose()
            : runWithTenant(scope.tenant, () => runWithUser(scope.user, () => handle.dispose()))
          const eviction = dispose.catch((error: unknown) => {
            ctx.logger.warn(`api-proxy: idle agent "${id}" eviction failed: ${String(error)}`)
          }).finally(() => {
            agentHandles.delete(id)
            agentLastUsed.delete(id)
            agentEvictions.delete(id)
            agentScopes.delete(id)
          })
          agentEvictions.set(id, eviction)
        }
      }, reapIntervalMs)
      return () => clearInterval(timer)
    }, 'api-proxy: idle agent reaper')
  }

  /**
   * Turn activity heartbeat: sessions whose turn is running on this replica.
   *
   * The lease's write-path renewal only happens when events flush; a long tool
   * call (sleep polling) writes nothing for minutes and the lease would expire
   * mid-turn. While the agent is running, a timer refreshes the lease and its
   * "turn running" mark so any replica can answer session.list's `running`
   * from durable state. Marking clears at turn end (agent idle), not at the
   * record's TTL, so a finished session never reads as running; a crashed
   * holder stops beating and the record expires on its own.
   */
  const turnHeartbeats = new Set<SessionId>()
  ctx.effect(() => ctx.on('agent/status', ({ agent, status }: { agent: Agent; status: AgentStatus }) => {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) return
    if (status === 'running') {
      turnHeartbeats.add(agent.id)
      void persistence.heartbeatTurn(agent.id).catch((error: unknown) => {
        ctx.logger.warn(`api-proxy: turn heartbeat for "${agent.id}" failed: ${String(error)}`)
      })
    } else {
      turnHeartbeats.delete(agent.id)
      void persistence.clearTurnHeartbeat(agent.id).catch((error: unknown) => {
        ctx.logger.warn(`api-proxy: turn heartbeat clear for "${agent.id}" failed: ${String(error)}`)
      })
    }
  }), 'api-proxy: turn activity marking')
  ctx.effect(() => {
    const timer = setInterval(() => {
      const persistence = ctx.get('sessionPersistence')
      if (persistence === undefined) return
      for (const id of turnHeartbeats) {
        void persistence.heartbeatTurn(id).catch((error: unknown) => {
          ctx.logger.warn(`api-proxy: turn heartbeat for "${id}" failed: ${String(error)}`)
        })
      }
    }, TURN_HEARTBEAT_MS)
    return () => {
      clearInterval(timer)
    }
  }, 'api-proxy: turn lease heartbeat')

  /**
   * The open tool/call pairing table, one entry per call of a session's open
   * turn. Process-level because the pairing is a fact about the session, not
   * about one subscriber: every mux subscription reads the same table and one
   * feeder maintains it, so a result frame's view costs one parse per call
   * instead of one per subscriber. Entries clear on turn/end and disposal;
   * a table miss (stream opened mid-turn) backscans the session's events.
   */
  const openCalls = new Map<SessionId, Map<string, { name: string; args: unknown }>>()
  ctx.effect(() => ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'tool/call') {
      const data = event.data as ToolCallData
      try {
        let table = openCalls.get(session.id)
        if (table === undefined) openCalls.set(session.id, table = new Map<string, { name: string; args: unknown }>())
        table.set(data.callId, { name: data.name, args: JSON.parse(data.arguments) })
      } catch {
        // Unparseable model arguments: leave the entry unset; the result view soft-falls.
      }
    } else if (event.type === 'turn/end') {
      openCalls.delete(session.id)
    }
  }), 'api-proxy: open tool-call pairing table')
  ctx.effect(() => ctx.on('session/disposed', (session: Session) => {
    openCalls.delete(session.id)
    agentHandles.delete(session.id)
    agentLastUsed.delete(session.id)
    agentScopes.delete(session.id)
    turnHeartbeats.delete(session.id)
  }), 'api-proxy: open tool-call pairing release')

  /**
   * One mux envelope per event object, shared by every subscription. The
   * render intent is a pure derivation of the event, so the fan-out computes
   * it once per event rather than once per subscriber; the WeakMap rides the
   * event's own lifetime (the session log holds the key).
   */
  const eventEnvelopes = new WeakMap<SessionEvent, RpcRequest<MuxFrame>>()

  /**
   * Build or reuse the shared envelope for one live session event.
   * @param session - the session the event was appended to.
   * @param event - the committed event.
   * @returns the envelope every visible subscription receives.
   */
  function liveEventEnvelope(session: Session, event: SessionEvent): RpcRequest<MuxFrame> {
    const cached = eventEnvelopes.get(event)
    if (cached !== undefined) return cached
    const view = viewFor(
      ctx, event,
      callId => openCalls.get(session.id)?.get(callId) ?? backscanArgs(session.events, callId),
      ctx.agents.get(session.id),
    )
    const envelope = frame<MuxFrame>({ type: 'session/event', sessionId: session.id, event, ...view === undefined ? {} : { view } })
    eventEnvelopes.set(event, envelope)
    return envelope
  }

  /**
   * Build or reuse the shared envelope for one cross-replica event delivered by
   * the remote bus. The batch is the pairing window: a call announced by another
   * replica pairs within the batches this replica receives.
   * @param batch - the remote batch the event arrived in.
   * @param event - one event of that batch.
   * @returns the envelope every visible subscription receives.
   */
  function remoteEventEnvelope(batch: RemoteSessionEventBatch, event: SessionEvent): RpcRequest<MuxFrame> {
    const cached = eventEnvelopes.get(event)
    if (cached !== undefined) return cached
    const view = viewFor(ctx, event, callId => backscanArgs(batch.events, callId), undefined)
    const envelope = frame<MuxFrame>({ type: 'session/event', sessionId: batch.sessionId, event, ...view === undefined ? {} : { view } })
    eventEnvelopes.set(event, envelope)
    return envelope
  }

  /** Serialize image admission with model selection for one agent. */
  function serializeImageAdmission<T>(agent: Agent, operation: () => Promise<T>): Promise<T> {
    const result = (imageAdmissionChains.get(agent) ?? Promise.resolve()).then(operation)
    imageAdmissionChains.set(agent, result.then(() => undefined, () => undefined))
    return result
  }

  /**
   * Install or return the session-local model selection that prompt assembly snapshots.
   *
   * Precedence, resolved on EVERY read rather than seeded once: a selection
   * made in this process, else the session's own latest logged request/header,
   * else the live Agent default. Re-reading keeps the two tiers exact in both
   * directions: a session with a recorded request derives its selection from
   * its log, while a blank session (New Session reuses one rather than minting
   * another) reads any default saved after it was created. There is no create-time
   * per-session override tier on this wire — if one returns (a create-options
   * contribution), it must fold in between the selection and the log.
   */
  function selectionFor(agent: Agent): WebModelSelectionRef {
    const installed = selections.get(agent)
    if (installed !== undefined) return installed
    let picked: ModelSelection | undefined
    const selection: WebModelSelectionRef = {
      get current(): ModelSelection {
        if (picked !== undefined) return picked
        // Incrementally folded by the session, so a per-step read costs
        // O(new events) rather than a rescan.
        const logged = agent.session.requestHeader()?.config
        if (logged === undefined) return defaults.defaultModelSelection()
        return {
          provider: logged.provider,
          model: logged.model,
          ...logged.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: logged.reasoningEffort },
        }
      },
      set current(next: ModelSelection) {
        picked = next
      },
      assembled: undefined,
    }
    installModelSelection(agent.ctx, selection)
    selections.set(agent, selection)
    return selection
  }

  /** Why a turn's or a session's requested model could not be applied. */
  interface TurnModelRefusal {
    /** Wire error code callers already handle for an unusable route. */
    readonly code: 'model-unavailable'
    /** Human-readable reason, forwarded verbatim. */
    readonly message: string
    /** The requested route, so the client can point at it. */
    readonly details: { provider: string; model: string }
  }

  /**
   * Apply one turn's model override to a live Agent.
   *
   * Shared by `session.prompt` (a caller-supplied turn model) and
   * `session.selectModel` (a durable session default), so both refuse a route the
   * LLM service cannot resolve and both keep an image-bearing session on an
   * image-capable model. Only the caller decides whether the choice is persisted.
   *
   * @param agent - the Agent that will run the turn.
   * @param choice - provider, model, and optional reasoning effort.
   * @returns the resolved selection, or the error payload to answer with.
   */
  async function resolveSelection(
    agent: Agent,
    choice: { provider: string; model: string; reasoningEffort?: string },
  ): Promise<ModelSelection | TurnModelRefusal> {
    let resolved: LlmCallConfig
    try {
      resolved = await ctx.llm.resolveCallConfig({
        provider: choice.provider,
        model: choice.model,
        ...choice.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(choice.reasoningEffort) },
      })
    } catch (error: unknown) {
      return {
        code: 'model-unavailable',
        message: error instanceof Error ? error.message : String(error),
        details: { provider: choice.provider, model: choice.model },
      }
    }
    const pendingImage = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
      .some(message => contentHasImage(message.content))
    if (pendingImage || messagesHaveImage(agent.session.deriveMessages())) {
      const info = await ctx.llm.resolveModelInfo(resolved.provider, resolved.model)
      if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
        return {
          code: 'model-unavailable',
          message: `Model "${resolved.model}" does not accept image input, but this session already contains images; select an image-capable model.`,
          details: { provider: choice.provider, model: choice.model },
        }
      }
    }
    return {
      provider: resolved.provider,
      model: resolved.model,
      ...resolved.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: resolved.reasoningEffort },
    }
  }

  /** Pre-publication setup used by both fresh and resumed Web agents. */
  function installSelection(agentCtx: Context): void {
    const agent = agentCtx.agent
    if (agent === undefined) throw new Error('api-proxy: agent setup has no scoped agent')
    selectionFor(agent)
  }

  /**
   * Reject an attempt to run an existing session under a different preset.
   *
   * A caller that names no preset always adopts the session as it is, so the
   * common paths — reconnecting, resuming, retrying a create — are unaffected.
   * @param sessionId - the identity being adopted.
   * @param requested - the preset the request named, if any.
   * @param existing - the preset the session RUNS, if any; both callers resolve
   * it from the log, which differs from the creation header once a blank
   * session has switched.
   * @throws when both are present and differ.
   */
  function assertPresetUnchanged(
    sessionId: SessionId,
    requested: string | undefined,
    existing: string | undefined,
  ): void {
    if (requested === undefined || requested === existing) return
    throw new AgentPresetConflict(sessionId, requested, existing)
  }

  /**
   * Resolve the preset an agent will be composed from, and the setup that
   * installs it.
   *
   * The id is resolved BEFORE the session exists because the session boundary
   * snapshots `meta` before asynchronous setup begins — a preset discovered
   * during setup could never reach the header. Mounting still happens in
   * setup, where a failure rolls the whole creation back rather than leaving a
   * published session whose capabilities are half-installed.
   *
   * A deployment with no preset roster composes nothing and every session
   * shares the host composition, which is the behavior before presets existed.
   * @param presetId - the requested preset, or `undefined` for the default.
   * @returns the id to record on the header (absent without a roster) and the setup callback.
   * @throws when the roster supplies no such preset.
   */
  async function composeAgent(presetId: string | undefined): Promise<{
    agentPreset?: string
    setup: (agentCtx: Context) => Promise<void>
  }> {
    const presets = ctx.get('agentPresets')
    if (presets === undefined) {
      return {
        setup: (agentCtx: Context) => {
          installSelection(agentCtx)
          return Promise.resolve()
        },
      }
    }
    const resolvedId = (await presets.resolve(presetId)).id
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx: Context) => {
        installSelection(agentCtx)
        await presets.mount(agentCtx, resolvedId)
      },
    }
  }

  const hasSubagentOwner = (
    session: Pick<Session, 'header'>,
    agent: Agent | undefined,
  ): boolean => hasApiRemoteSubagentOwner(ctx, session, agent)
  const subagentOwnershipError = (sessionId: SessionId): RpcError =>
    apiRemoteSubagentOwnershipError(sessionId)
  const inspectServable = (sessionId: SessionId): Promise<{ meta: SessionHeader; events: SessionEvent[] }> =>
    inspectApiRemoteSession(ctx, sessionId)
  // Cold resume composes the preset the session recorded, for the same reason
  // `session.create` does: its history was produced under that composition.
  // Every generic entry point — prompt, models, commands — arrives here, so
  // leaving it out meant a session opened after a restart ran on host tools
  // and the deployment persona. Resolved from the LOG, not the header: a
  // session that switched while blank ran its turns under the newer
  // composition, and the header is written once at creation. Reading the
  // header here would silently undo the switch on the next restart and
  // restore that history under the old tool set.
  const agentFor = createApiRemoteAgentResolver(ctx, {
    agentOptions,
    setup: async ({ meta, events }) =>
      (await composeAgent(resolveSessionPreset({ header: meta, events }))).setup,
  })

  /** Send one transient frame to every connected mux consumer that may see its session. */
  function broadcast(payload: MuxFrame): void {
    const envelope = frame(payload)
    const sessionId = 'sessionId' in payload ? String(payload.sessionId) : undefined
    for (const queue of muxQueues) queue.pushVisible(envelope, sessionId)
  }

  // Projection change feed → session/projection push frames. The carrier
  // mints the wire frame (the Service Definition package holds no wire vocabulary); the
  // child activates only when a projection registry is composed, and the
  // subscription unwinds with this gateway's fiber.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.onChanged((session, key, value, seq) => {
      broadcast({ type: 'session/projection', sessionId: session.id, key, value, seq })
    })
  })

  // The cache supplies recency and a monotonic non-blank hint. A cached
  // `blank: true` remains only a prefix fact and is verified on the cold path.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'sessionListMetadata', SessionListMetadata>({
      key: 'sessionListMetadata',
      schema: sessionListMetadataProjectionSchema,
      init: () => ({ blank: true, lastPromptAt: null }),
      apply: applySessionListMetadata,
      view: state => state,
      stateVersion: 1,
    })
  })

  // The imageLimits projection unit: the attachments config this proxy
  // enforces at prompt admission, constant per host boot. `apply` keeps the
  // same state reference for every event, so no change frames are ever
  // pushed — baselines alone carry the value — and clients pre-check intake
  // and label upload affordances from it. Registered here, not in the
  // attachment Service Definition: dsh-llm depends on dsh-attachment, so the
  // seam package cannot reference the projection registry without a cycle,
  // and the per-message rules the value describes are this proxy's own
  // admission checks. The child activates only while both seams are composed.
  // `view` reading the live service instead of the (null) state is sanctioned
  // exactly for boot-constant units: the value cannot change within a process
  // lifetime, so the fold stays observationally pure, and a stale persisted
  // cache row re-viewing to the current config is the correct outcome.
  ctx.inject(['sessionProjections', 'attachments'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'imageLimits', null>({
      key: 'imageLimits',
      schema: imageLimitsProjectionSchema,
      init: () => null,
      apply: state => state,
      view: () => projectionCtx.attachments.imageLimits,
      stateVersion: 1,
    })
  })

  /** Project both durable inbox lists, optionally including the splice currently being emitted. */
  const queueItems = (
    agent: Agent,
    splice?: SessionEventMap['agent/inbox/spliced'],
  ): QueuedInboxItem[] => {
    const project = (target: 'next-turn' | 'next-step'): readonly UserMessage[] => {
      const messages = target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep
      return splice?.target === target
        ? messages.toSpliced(splice.start, splice.removedCount ?? 0, ...splice.inserted)
        : messages
    }
    return [
      ...project('next-turn').map(message => ({ id: message.id, placement: 'queued' as const, message })),
      ...project('next-step').map(message => ({
        id: message.id,
        // Only user-origin messages are steering; injected context (approval
        // notices, task completion, attached snapshots) is not a user action
        // and must not render as a pending steering bubble.
        placement: message.source.kind === 'user' ? 'steering' as const : 'context' as const,
        message,
      })),
    ]
  }

  // --- Agent 生命周期日志 ---------------------------------------------------
  // 宿主原来只记请求级日志（path=/api/xxx），agent 的创建与消失完全不可见。现场出现过
  // 「三个子代理不再写入、也没有写 turn/end」——事后无法判断它们何时、因为什么离开，
  // 只能靠猜。这几行把「谁建了、谁没了、还剩几个」变成可查的事实。
  ctx.on('agent/created', (payload) => {
    const header = payload.agent.session.header
    ctx.logger.info('agent-lifecycle: created session=%s origin=%s parent=%s live=%d',
      payload.agent.session.id, String(header.origin ?? '-'), String(header.parentSession ?? '-'),
      typeof ctx.agents.list === 'function' ? ctx.agents.list().length : -1)
  })
  ctx.on('agent/disposed', (payload) => {
    const session = payload.agent.session
    const header = session.header
    // 离开前最后一条事件是什么，是区分「静默消失」与「正常收尾」的关键。
    const last = session.events[session.events.length - 1]
    ctx.logger.info('agent-lifecycle: disposed session=%s origin=%s last-event=%s live=%d',
      session.id, String(header.origin ?? '-'), last === undefined ? '-' : last.type,
      typeof ctx.agents.list === 'function' ? ctx.agents.list().length : -1)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'agent/inbox/spliced') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session !== session) return
    broadcast({ type: 'session/queue', sessionId: session.id, items: queueItems(agent, event.data) })
  })

  /** Remove a wait before settling it: synchronous deletion makes the first claimant win. */
  function claimQuestion(pending: PendingQuestion, outcome: 'answered' | 'cancelled'): void {
    pendingQuestions.delete(pending.rpcId)
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
    broadcast({
      type: 'question/resolved', sessionId: pending.sessionId,
      questionRpcId: pending.rpcId, outcome,
    })
  }

  /**
   * Register the mux-backed provider. Defined unconditionally, called only when
   * this deployment answers questions here (see `userQuestionsProvider`).
   */
  const registerQuestionProvider = (): (() => void) => ctx.userQuestions.registerProvider({
    ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
      const sessionId = request.agent?.id
      if (sessionId === undefined) {
        return Promise.reject(new UserQuestionError(
          'web user interaction requires an agent-owned session', 'ASK_MISSING_AGENT'))
      }
      return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
        const rpcId = RpcId(randomUUID())
        const pending: PendingQuestion = {
          rpcId, sessionId, questions: request.questions, resolve, reject,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        }
        const onAbort = (): void => {
          claimQuestion(pending, 'cancelled')
          reject(new UserQuestionError(
            'ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
        }
        pending.onAbort = onAbort
        pendingQuestions.set(rpcId, pending)
        request.signal?.addEventListener('abort', onAbort, { once: true })
        const envelope: RpcRequest<MuxFrame> = {
          rpcId,
          payload: { type: 'question/requested', sessionId, questions: request.questions },
        }
        for (const queue of muxQueues) queue.pushVisible(envelope, String(sessionId))
      })
    },
  })
  const disposeProvider = defaults.userQuestionsProvider === false ? undefined : registerQuestionProvider()
  ctx.effect(() => () => {
    disposeProvider?.()
    for (const pending of [...pendingQuestions.values()]) {
      claimQuestion(pending, 'cancelled')
      pending.reject(new UserQuestionError(
        'web user-questions provider was disposed', 'ASK_ABORTED'))
    }
  }, 'api-proxy: user-questions provider')

  // --- Approval pending registry ------------------------------------------
  // The proxy is the approval channel for every agent this host owns: an ask
  // through `ctx.approval` becomes an answerable server-request on the mux
  // stream (stable rpcId), settled by POST /api/respond. The entry survives
  // client disconnects — mux-open replays still-pending requested frames with
  // the same rpcId (the refresh-recovery baseline) — and withdraws on the
  // ask's own abort signal (turn cancel), pushing `cancelled` to subscribers.
  if (ctx.get('approval') !== undefined) {
    // Teardown parity with the question provider above: a gateway disposed
    // while approvals are pending settles every entry as 'cancelled' (the
    // service's fail-closed vocabulary), so no ask promise dangles past the
    // proxy's lifetime and subscribers see the withdrawal.
    ctx.effect(() => () => {
      for (const pending of [...pendingApprovals.values()]) pending.resolve('cancelled')
    }, 'api-proxy: approval registry teardown')
    ctx.on('approval/request', (req, next) => {
      // Dispatch rides a microtask behind the service's own signal check: an
      // abort landing in that window would register the abort listener AFTER
      // the signal fired — never invoked, entry pending forever, zombie frame
      // on every mux replay. Settle synchronously instead of publishing.
      if (req.signal?.aborted === true) return Promise.resolve<ApprovalOutcome>('cancelled')
      // The audit pair `approval/asked` is already appended by the service
      // before dispatch, but dispatch rides a microtask: parallel tool calls
      // can append several asked events before any answerer runs. THIS
      // request's event is therefore the newest asked event that is still
      // undecided, unclaimed by another pending entry, and — when the ask
      // names a call — carries the same callId.
      const events = req.agent.session.events
      const claimed = new Set<ApprovalRequestId>()
      for (const entry of pendingApprovals.values()) claimed.add(entry.approvalId)
      const decided = new Set<ApprovalRequestId>()
      let approvalId: ApprovalRequestId | undefined
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i] as SessionEvent
        if (event.type === 'approval/decided') {
          decided.add(event.data.id)
        } else if (event.type === 'approval/asked') {
          if (decided.has(event.data.id) || claimed.has(event.data.id)) continue
          // Symmetric pairing: a callId-bearing ask only takes its own call's
          // record, and a callId-less ask only takes a callId-less record —
          // so neither shape can steal the other's audit id under parallel
          // asks. (Today every producer — the tool executor — passes callId;
          // the callId-less arm guards any future non-tool asker.)
          if ((req.callId ?? null) !== (event.data.callId ?? null)) continue
          approvalId = event.data.id
          break
        }
      }
      // No asked event means the request bypassed the service's audit path —
      // not this channel's question; delegate to the fail-closed default.
      if (approvalId === undefined) return next()
      const id = approvalId
      return new Promise<ApprovalOutcome>((resolve) => {
        const settle = (outcome: ApprovalOutcome): void => {
          /* v8 ignore next 3 -- defensive double-settle guard: respond() routes
             through the pending table (a settled id is not-pending before it can
             re-settle) and the first settle removes the abort listener, so no
             reachable path settles twice; kept against future settle callers. */
          if (!pendingApprovals.delete(pending.rpcId)) return
          req.signal?.removeEventListener('abort', onAbort)
          broadcast({ type: 'approval/resolved', sessionId: pending.sessionId, approvalId: id, outcome })
          // A cancelled ask was already settled by the service's own signal
          // race, which discards this late resolution; resolving is a no-op
          // there and keeps this promise from dangling forever.
          resolve(outcome)
        }
        const onAbort = (): void => { settle('cancelled') }
        const pending: PendingApproval = {
          rpcId: RpcId(randomUUID()),
          sessionId: req.agent.session.id,
          approvalId: id,
          toolName: req.toolName,
          ...req.callId === undefined ? {} : { callId: req.callId },
          ...req.reason === undefined ? {} : { reason: req.reason },
          resolve: settle,
        }
        pendingApprovals.set(pending.rpcId, pending)
        req.signal?.addEventListener('abort', onAbort, { once: true })
        const envelope = requestedFrame(pending)
        for (const queue of muxQueues) queue.pushVisible(envelope, String(pending.sessionId))
      })
    })
  }

  /**
   * Whether `session.delete` removed one identity in this process. The
   * tombstone outlives the log until restart, so a deleted session stays
   * unlisted and unaddressable while its Session is still attached.
   * @param sessionId - the identity to test.
   * @returns `true` when this process deleted it.
   */
  function sessionDeleted(sessionId: SessionId): boolean {
    return ctx.get('sessionPersistence')?.isDeleted(sessionId) === true
  }

  type SessionReadState = {
    id: SessionId
    header: SessionHeader
    events: SessionEvent[]
  }

  /** Read one stable session prefix without acquiring an Agent owner. */
  async function readSessionState(sessionId: SessionId): Promise<SessionReadState> {
    const attached = ctx.sessions.get(sessionId)
    // A deleted identity falls through to the log read, which answers
    // not-found because the log really is gone.
    if (attached !== undefined && !sessionDeleted(sessionId)) {
      return {
        id: attached.id,
        header: attached.header,
        events: [...attached.events],
      }
    }
    const inspected = await inspectServable(sessionId)
    return { id: inspected.meta.id, header: inspected.meta, events: inspected.events }
  }

  /** Resolve the Workspace inherited by a fork without making ordinary loose lineage grouped. */
  async function forkWorkspace(source: Pick<Session, 'id' | 'header'>): Promise<Workspace | undefined> {
    const workspaces = ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.header.origin !== 'subagent') return direct

    const lineage = await ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }

  /**
   * One transcript cut: the events and the projection baseline that describe
   * the SAME log position.
   *
   * Synchronous, and the two reads sit next to each other, because an attached
   * session keeps appending: an `await` between them would serve events cut at
   * N beside a baseline folded to N+1, which is one response describing two
   * moments. The caller does its awaiting before this call. The attached arm
   * borrows the Session's frozen snapshot directly — it is reused until the
   * next append, so it already is the stable cut; copying the whole log would
   * add an O(N) allocation to every history read without changing the cut.
   * @param source - the live or detached session this read is served from.
   * @param includeProjections - whether the caller asked for the baseline (a tail page does).
   * @returns the events and, when asked, the baseline for that same position.
   */
  function historyCutOf(
    source: HistorySource,
    includeProjections: boolean,
  ): { events: readonly SessionEvent[]; projections?: SessionProjectionsBlock } {
    if (source.kind === 'detached') {
      const projections = includeProjections ? detachedProjectionsFor(ctx, source.events) : undefined
      return { events: source.events, ...projections === undefined ? {} : { projections } }
    }
    const events = source.session.events
    const projections = includeProjections ? projectionsFor(ctx, source.session) : undefined
    return { events, ...projections === undefined ? {} : { projections } }
  }

  /**
   * The stored header of one cold session, by single-row point lookup rather
   * than a full catalog scan. A backend without the point-read primitive falls
   * back to the header list. Absent or project-less identities answer
   * not-found, exactly the catalog miss they replace.
   * @param sessionId - the cold identity to resolve.
   * @param signal - optional cancellation for the backend read.
   * @returns the stored header of a servable session.
   * @throws {@link ApiRemoteSessionNotFound} when no project-backed session has that identity.
   */
  async function coldHeader(sessionId: SessionId, signal?: AbortSignal): Promise<SessionHeader> {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('session persistence is not configured (load a dsh-session-persistence backend)')
    }
    if (persistence.isDeleted?.(sessionId) === true) {
      throw new SessionNotFound(`session "${sessionId}" not found`)
    }
    const meta = typeof persistence.snapshot === 'function'
      ? (await persistence.snapshot(sessionId, signal))?.header
      : (await persistence.list(signal)).find(header => header.id === sessionId)
    if (meta === undefined || meta.cwd === undefined) {
      throw new SessionNotFound(`session "${sessionId}" not found`)
    }
    return meta
  }

  /**
   * The presenter scope for a cold transcript, resolved from the blank prefix
   * rather than the whole log. A small head window holds every selection (they
   * are logged only while blank); a window that saturates without reaching the
   * first turn falls back to the full inspection, so a blank prefix longer than
   * the window still resolves exactly. No roster or no persistence degrades to
   * the global layer, the same soft-fall the attached path uses.
   * @param sessionId - the cold transcript being read.
   * @param meta - its stored header.
   * @param signal - optional cancellation for the backend reads.
   * @returns the scope to pass to presenter lookups, or undefined for global.
   */
  async function coldPresenterScope(sessionId: SessionId, meta: SessionHeader, signal?: AbortSignal): Promise<ScopeKey | undefined> {
    const live = ctx.get('agents')?.get(sessionId)
    if (live !== undefined) return live
    const presets = ctx.get('agentPresets')
    const persistence = ctx.get('sessionPersistence')
    if (presets === undefined || persistence === undefined) return undefined
    try {
      const head = await persistence.readFrom(sessionId, 0, signal, COLD_PRESET_HEAD_WINDOW)
      let preset = resolveSessionPreset({ header: meta, events: head.events })
      if (head.events.length >= COLD_PRESET_HEAD_WINDOW && !head.events.some(event => event.type === 'turn/start')) {
        const whole = await inspectServable(sessionId)
        preset = resolveSessionPreset({ header: whole.meta, events: whole.events })
      }
      return await presets.standingKeyFor(preset)
    } catch {
      // Swallows only the unknown/unusable-preset rejection from the roster:
      // a deleted or broken preset must degrade this read, never fail it.
      return undefined
    }
  }

  /**
   * One cold history page from the stored tail, without a full-log load. The
   * window starts small and grows until it holds the message quota (or the
   * whole log); a cut whose group sources reach below the window grows it too.
   * The worst case — one message spanning the log — reads the whole log, the
   * same cost as before and only for that shape.
   * @param sessionId - the cold transcript being paged.
   * @param beforeSeq - exclusive upper seq bound, or undefined for the tail page.
   * @param maxMessages - the message quota.
   * @param signal - optional cancellation for the backend reads.
   * @returns the page's raw events and whether older history remains.
   */
  async function coldHistoryPage(
    sessionId: SessionId,
    beforeSeq: number | undefined,
    maxMessages: number,
    signal?: AbortSignal,
  ): Promise<{ events: SessionEvent[]; hasMore: boolean }> {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) throw new SessionNotFound(`session "${sessionId}" not found`)
    let capacity = COLD_PAGE_INITIAL_WINDOW
    for (;;) {
      const tail = await persistence.readTail(sessionId, capacity, signal)
      const events = tail.events
      const end = beforeSeq === undefined ? events.length : lowerBound(events, beforeSeq)
      const { cut, filled } = messageCut(events, end, maxMessages)
      const windowStart = events[0]?.seq ?? 0
      const coversHead = windowStart === 0 || events.length < capacity
      if (filled && cut >= windowStart) {
        return { events: events.slice(lowerBound(events, cut), end), hasMore: cut > 0 }
      }
      if (coversHead) {
        return { events: events.slice(0, end), hasMore: false }
      }
      capacity *= 4
    }
  }

  /**
   * The dialogue skeleton of a log: every turn boundary, the user's own prompts,
   * and each turn's final assistant answer — omitting the intermediate reasoning
   * steps and streaming chunks. Small enough to load whole, so a reader always
   * sees the user↔assistant dialogue even when the reasoning window is capped.
   * @param events - the seq-ascending full log.
   * @returns the skeleton events in seq order.
   */
  function dialogueSkeleton(events: readonly SessionEvent[]): SessionEvent[] {
    const out: SessionEvent[] = []
    let lastAssistant: SessionEvent | undefined
    for (const event of events) {
      if (event.type === 'turn/start') {
        out.push(event)
        lastAssistant = undefined
      } else if (event.type === 'user/message' && event.data.source.kind === 'user') {
        out.push(event)
      } else if (event.type === 'assistant/message') {
        lastAssistant = event
      } else if (event.type === 'turn/end') {
        if (lastAssistant !== undefined) out.push(lastAssistant)
        out.push(event)
        lastAssistant = undefined
      }
    }
    if (lastAssistant !== undefined) out.push(lastAssistant)
    return out
  }

  /**
   * Whole-log dialogue skeleton for `session.history` with `skeleton: true`. The
   * reader loads this once to anchor every user prompt and final answer, then
   * pages the reasoning detail separately; `hasMore` is always false because the
   * skeleton spans the entire log.
   * @param ctx - context carrying sessions, persistence and presenters.
   * @param sessionId - the session whose dialogue skeleton is read.
   * @returns the skeleton history entries, never paginated.
   */
  async function historySkeleton(ctx: Context, sessionId: SessionId): Promise<{ events: HistoryEntry[]; hasMore: boolean }> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined && !sessionDeleted(sessionId)) {
      const scope = await presenterScopeFor(sessionId, attached)
      return { events: withViews(ctx, dialogueSkeleton(attached.events), scope), hasMore: false }
    }
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) throw new SessionNotFound(`session "${sessionId}" not found`)
    const meta = await coldHeader(sessionId)
    const scope = await coldPresenterScope(sessionId, meta)
    const loaded = typeof persistence.readFrom === 'function'
      ? await persistence.readFrom(sessionId, 0)
      : await inspectServable(sessionId)
    return { events: withViews(ctx, dialogueSkeleton(loaded.events), scope), hasMore: false }
  }

  /**
   * The registry view scope a transcript's presenters resolve in.
   *
   * A live agent is that scope itself (its chain passes through its preset's
   * standing layer). A cold session resolves its preset from the LOG, and the
   * preset's STANDING key serves without resuming anything — ensuring the
   * mount composes plugins but starts no agent, session, or turn. No roster,
   * no recorded preset, or a preset the roster no longer supplies all fall
   * back to the global layer: the transcript still serves, with the generic
   * cards a viewless entry renders.
   *
   * Reading the header alone would render a session that switched while blank
   * through the composition it was CREATED with. Every tool only the newer
   * preset registers resolves to no presenter there, and the transcript
   * silently degrades to generic cards for exactly the calls its history is
   * made of.
   * @param sessionId - the transcript being read.
   * @param session - that session's header and log (attached or inspected).
   * @returns the scope to pass to presenter lookups, or undefined for global.
   */
  async function presenterScopeFor(
    sessionId: SessionId,
    session: PresetBearingSession,
  ): Promise<ScopeKey | undefined> {
    const live = ctx.get('agents')?.get(sessionId)
    if (live !== undefined) return live
    const presets = ctx.get('agentPresets')
    if (presets === undefined) return undefined
    try {
      // An unrecorded preset (a log from before the roster existed) renders
      // through the DEFAULT preset's standing layer: that is the composition
      // an unnamed session composes today, and presenters are pure display,
      // so the worst a mismatch produces is the generic card it had anyway.
      return await presets.standingKeyFor(resolveSessionPreset(session))
    } catch {
      // Swallows only the unknown/unusable-preset rejection from the roster:
      // a deleted or broken preset must degrade this read, never fail it.
      return undefined
    }
  }

  /** Resolve one requested identity to a live agent, creating or resuming it once. */
  async function ensureSession(
    sessionId: SessionId,
    cwd: string,
    checkPersistedIdentity: boolean,
    presetId?: string,
  ): Promise<Agent> {
    // Deleting an identity is final for this process: a session the user
    // removed is not resumable, and answering with the live Session a delete
    // left behind would run a turn whose log write the tombstone refuses.
    if (sessionDeleted(sessionId)) throw new SessionNotFound(`session "${sessionId}" was deleted`)
    let creation = sessionCreations.get(sessionId)
    if (creation === undefined) {
      creation = (async () => {
        // Wait for an in-flight idle eviction so resume races neither the teardown
        // nor a half-removed session.
        await agentEvictions.get(sessionId)
        const attached = ctx.sessions.get(sessionId)
        const live = ctx.agents.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, live)) {
          throw new SubagentSessionOwnership(sessionId)
        }
        if (live !== undefined) {
          agentLastUsed.set(sessionId, Date.now())
          return live
        }

        // Heap-pressure safety net: bringing a cold session into memory loads its
        // full log. Near the V8 heap limit, backpressure (wait for memory to free)
        // rather than risk exhausting it; absent the guard, admission is unconditional.
        const memoryGuard = ctx.get('memoryGuard') as { admit: () => Promise<void> } | undefined
        await memoryGuard?.admit()

        const persistence = checkPersistedIdentity ? ctx.get('sessionPersistence') : undefined
        // Point lookup: existence plus the header without scanning the catalog.
        const stored = persistence === undefined
          ? undefined
          : typeof persistence.snapshot === 'function'
            ? (await persistence.snapshot(sessionId))?.header
            : (await persistence.list()).find(header => header.id === sessionId)
        if (persistence !== undefined && stored !== undefined) {
          const inspected = await persistence.inspect(sessionId)
          // Ownership first: explicit-id adoption of a session-backed
          // subagent must answer `agent-busy` regardless of the requested
          // cwd (the api/commands.ts contract), not a cwd conflict.
          if (hasSubagentOwner({ header: inspected.meta }, undefined)) {
            throw new SubagentSessionOwnership(sessionId)
          }
          if (inspected.meta.cwd !== cwd) {
            throw new SessionCwdConflict(sessionId, cwd, inspected.meta.cwd)
          }
          // Resolved from the log, not the header: a session that switched
          // while blank ran every turn under the newer composition.
          const storedPreset = resolveSessionPreset({ header: inspected.meta, events: inspected.events })
          assertPresetUnchanged(sessionId, presetId, storedPreset)
          // The stored preset wins over anything the request names: a resumed
          // session's history was produced under that composition, and
          // rebuilding it differently would replay tool calls the model can no
          // longer make.
          const handle = await ctx.agents.resume({
            resumeSessionId: sessionId,
            agentOptions: agentOptions(),
            setup: (await composeAgent(storedPreset)).setup,
          })
          agentHandles.set(sessionId, handle)
          agentLastUsed.set(sessionId, Date.now())
          rememberAgentScope(sessionId)
          return handle.agent
        }

        try {
          if (defaults.createProjectDirectory !== false) await mkdir(cwd, { recursive: true })
        } catch (error: unknown) {
          throw new Error(`failed to ensure project directory "${cwd}": ${String(error)}`, { cause: error })
        }
        const composition = await composeAgent(presetId)
        const handle = await ctx.agents.create({
          sessionId,
          agentOptions: agentOptions(),
          meta: {
            cwd,
            ...composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset },
          },
          setup: composition.setup,
        })
        agentHandles.set(sessionId, handle)
        agentLastUsed.set(sessionId, Date.now())
        rememberAgentScope(sessionId)
        return handle.agent
      })().catch((error: unknown) => {
        // Another Host entry path may have published the same identity while
        // this operation crossed an asynchronous persistence/filesystem step.
        const live = ctx.agents.get(sessionId)
        if (live !== undefined) {
          if (hasSubagentOwner(live.session, live)) throw new SubagentSessionOwnership(sessionId)
          return live
        }
        const attached = ctx.sessions.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, undefined)) {
          throw new SubagentSessionOwnership(sessionId)
        }
        throw error
      }).finally(() => {
        sessionCreations.delete(sessionId)
      })
      sessionCreations.set(sessionId, creation)
    }
    const agent = await creation
    if (hasSubagentOwner(agent.session, agent)) throw new SubagentSessionOwnership(sessionId)
    // Beside the cwd check for the same reason, and after the await so it
    // covers every path that yields a live agent — freshly created, adopted
    // live, resumed from disk, or recovered by the concurrent-creation catch.
    assertPresetUnchanged(sessionId, presetId, resolveSessionPreset(agent.session))
    if (agent.session.header.cwd !== cwd) {
      throw new SessionCwdConflict(sessionId, cwd, agent.session.header.cwd)
    }
    return agent
  }

  /** Resolve or create one path while holding the Host's workspace-create chain. */
  function ensureWorkspace(path: string): Promise<{ workspace: Workspace; created: boolean }> {
    const operation = workspaceCreationChain.then(async () => {
      const existing = await ctx.workspaceRegistry.resolveByPath(path)
      if (existing !== undefined) return { workspace: existing, created: false }
      return { workspace: await ctx.workspaceRegistry.create(path), created: true }
    })
    workspaceCreationChain = operation.then(() => undefined, () => undefined)
    return operation
  }

  /**
   * Build the session.list baseline shared by listing and search visibility.
   *
   * Attached sessions come from memory; servable cold sessions merge from persistence, and the
   * final order is newest-first. A deleted identity is dropped from both sources: it stays attached
   * for the life of the process, so memory is where a removed session would otherwise reappear.
   *
   * Two bounds keep one sidebar refresh from costing a whole case:
   * - **Subagent sessions are not conversations.** They are delegated runs hung under a parent
   *   session and are reached through `subagents.list`; listing them here handed the client
   *   hundreds of rows it hides again (measured on a 318-session case: 294 of them were subagents).
   * - **The answer is capped by `sessionListLimit`**, applied *before* cold enrichment. Every
   *   returned cold session costs a projection read and a possible blankness probe, so filtering
   *   after enrichment would still pay for the whole case; old conversations are reachable by
   *   search instead.
   */
  async function listVisibleSessionSummaries(signal?: AbortSignal): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const summarizeAttached = (session: Session): SessionSummary => {
      const agent = ctx.agents.get(session.id)
      const projections = listProjectionsFor(ctx, session)
      return {
        // The cell the registry drives per event already holds this value at
        // the current seq; re-folding the whole log per row would duplicate it.
        ...summarize(session, agent?.status === 'running', projections?.values.sessionListMetadata),
        ...projections === undefined ? {} : { projections },
      }
    }
    /**
     * One row from the backend's own index, which already carries everything but the title.
     *
     * `started` answers blankness without the per-row log probe, and `updatedAt` is the index's own
     * ordering key, so only the projection column still costs a read — bounded by the page limit.
     */
    const summarizeIndexRow = async (
      row: SessionListPageRow,
      signal: AbortSignal | undefined,
    ): Promise<SessionSummary> => {
      const projections = await coldListProjections(ctx, {
        // 索引行不带日志格式版本；这一层只把 id/createdAt/cwd 当作身份校验的输入。
        version: SESSION_FORMAT_VERSION,
        id: row.id,
        createdAt: row.createdAt,
        ...row.cwd === undefined ? {} : { cwd: row.cwd },
        ...row.parentSession === undefined ? {} : { parentSession: row.parentSession },
        ...row.origin === undefined ? {} : { origin: row.origin },
      }, signal)
      return {
        sessionId: row.id,
        updatedAt: row.updatedAt,
        running: false,
        blank: !row.started,
        // 索引行没有 agent-preset 字段：它只在「当前会话」的 UI 上有意义，而侧栏这一行不是。
        ...row.parentSession === undefined ? {} : { parentSessionId: row.parentSession },
        ...row.origin === undefined ? {} : { origin: row.origin },
        ...row.cwd === undefined ? {} : { cwd: row.cwd },
        ...projections === undefined ? {} : { projections },
      }
    }
    const persistence = ctx.get('sessionPersistence')
    const items = ctx.sessions.list()
      .filter(session => !sessionDeleted(session.id))
      .filter(session => !isSubagentHeader(session.header))
      .map(summarizeAttached)
    signal?.throwIfAborted()
    const attached = new Set(items.map(item => item.sessionId))
    // 冷会话的 running 不靠本副本内存：收集 id，最后一次性问持久层的跨副本轮次活性。
    const coldIds: SessionId[] = []
    // 索引快路径：一次索引读就拿到骨架、排序键与「是否已开始对话」，不再逐行扫
    // `session_meta`、也不再逐行探空会话。没有索引的后端（或只实现 `list()` 的替身）拿不到这个方法，
    // 于是下面的老路原样生效。
    const listIndexPage = persistence?.listIndexPage?.bind(persistence)
    const page = listIndexPage === undefined
      ? undefined
      : await listIndexPage({ limit: sessionListLimit, includeDelegated: false }, signal)
    if (page !== undefined) {
      signal?.throwIfAborted()
      for (const row of page) {
        if (attached.has(row.id)) continue
        coldIds.push(row.id)
        items.push(await summarizeIndexRow(row, signal))
      }
    } else if (persistence !== undefined) {
      const candidates = (await persistence.list(signal))
        .filter(meta => !attached.has(meta.id) && meta.cwd !== undefined && !isSubagentHeader(meta))
      signal?.throwIfAborted()
      // 先按新到旧截断，再富化：顺序反过来就要为整个案件的会话各读一次投影。
      candidates.sort((a, b) => b.createdAt - a.createdAt)
      const cold = candidates.slice(0, Math.max(0, sessionListLimit - items.length))
      for (let offset = 0; offset < cold.length; offset += COLD_SUMMARY_BATCH_SIZE) {
        signal?.throwIfAborted()
        const batch = cold.slice(offset, offset + COLD_SUMMARY_BATCH_SIZE)
        const settled = await Promise.allSettled(
          batch.map(async (meta) => {
            coldIds.push(meta.id)
            // Projection hints remain optional. Blank verification may read
            // this Session's artifact only when it passes the configured size check.
            const projections = await coldListProjections(ctx, meta, signal)
            const summary = await summarizeCold(
              ctx,
              persistence,
              meta,
              projections?.values.sessionListMetadata,
              coldBlankProbeMaxBytes,
              signal,
            )
            const attachedSession = ctx.sessions.get(meta.id)
            if (attachedSession !== undefined) return summarizeAttached(attachedSession)
            return {
              ...summary,
              ...projections === undefined ? {} : { projections },
            }
          }),
        )
        const summaries: SessionSummary[] = []
        let rejected = false
        let failure: unknown
        for (const result of settled) {
          if (result.status === 'fulfilled') {
            summaries.push(result.value)
          } else if (!rejected) {
            rejected = true
            failure = result.reason
          }
        }
        if (rejected) throw failure
        signal?.throwIfAborted()
        items.push(...summaries)
      }
    }
    // 冷会话的 running：持有副本的心跳把「轮次进行中」写成库里带过期的事实，任何副本
    // 都答得出——不必找到持有者，也不会把在跑的会话报成空闲（前端据此画加载动画）。
    // 组合里的持久层替身可能没实现这个方法（与 listIndexPage 同一类可选能力）：没有就不回填。
    const runningAmong = persistence !== undefined && 'runningAmong' in persistence
      ? persistence.runningAmong.bind(persistence)
      : undefined
    if (coldIds.length > 0 && runningAmong !== undefined) {
      const running = await runningAmong(coldIds)
      signal?.throwIfAborted()
      for (const item of items) {
        if (running.has(item.sessionId)) item.running = true
      }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    // 附加的（在内存里的）会话也可能超过上限：同一个界对两个来源都成立。
    return items.slice(0, sessionListLimit)
  }

  /**
   * Resolve the goal service THIS agent runs.
   *
   * The service is per session: an agent preset mounts it behind an `isolate`
   * realm, which no host context resolves. Reading it from the root would
   * answer "absent" for a session whose composition mounts it — so the lookup
   * is keyed by the agent, and only a deployment composing it nowhere is
   * genuinely absent.
   */
  function goalServiceFor(agent: Agent): NonNullable<ReturnType<typeof ctx.get<'goals'>>> | { error: RpcError } {
    const presets = ctx.get('agentPresets')
    const goals = presets?.serviceFor(agent, 'goals') ?? ctx.get('goals')
    if (goals === undefined) {
      return { error: { code: 'internal', message: 'goal service is absent: neither this session\'s agent preset nor the host composition mounts @deepseek-ai/dsh-goal', details: {} } }
    }
    return goals
  }

  /** Map one goal-domain rejection to the wire error (stable GoalError codes ride in details). */
  function goalError(request: RpcRequest<unknown>, error: unknown): RpcResponse<never> {
    const details = error instanceof GoalError ? { goalCode: error.code } : {}
    return err(request, { code: 'internal', message: String(error), details })
  }

  /** Resolve a session's agent, apply one goal mutation, and acknowledge with the new CAS ref. */
  async function mutateGoal(
    request: RpcRequest<{ sessionId: SessionId }>,
    mutation: (goals: NonNullable<ReturnType<typeof ctx.get<'goals'>>>, agent: Agent) => CoreGoalRef,
  ): Promise<RpcResponse<{ ref: GoalRef }>> {
    const found = await agentFor(request.payload.sessionId)
    if ('error' in found) return err(request, found.error)
    const goals = goalServiceFor(found.agent)
    if ('error' in goals) return err(request, goals.error)
    try {
      const ref = mutation(goals, found.agent)
      return ok(request, { ref: { id: ref.id, revision: ref.revision } })
    } catch (error: unknown) {
      return goalError(request, error)
    }
  }

  /**
   * Whether an adapter currently serves this provider, and therefore whether
   * a session selecting it can start a turn. Catalog membership cannot answer
   * it: an adapter may serve a model its own catalog stopped advertising, so
   * a provider missing from the groups is not the same as one nothing serves.
   * A composition with no llm registry at all cannot judge and says yes —
   * the dispatch it would have refused fails on its own terms.
   */
  /**
 * Wire view of one stored provider route.
 *
 * The credential is write-only: the reply reports whether one is stored and
 * never repeats it, because the same view reaches every configuration surface.
 *
 * @param record - the route as the tenant registry holds it.
 * @returns the route with its key reduced to `apiKeyConfigured`.
 */
  function managedProviderView(record: LlmProviderRecord): ManagedProviderView {
    const models: ManagedProviderModelView[] = record.models.map((model) => {
      const view: ManagedProviderModelView = { id: model.id }
      if (model.name !== undefined) view.name = model.name
      if (model.contextWindow !== undefined) view.contextWindow = model.contextWindow
      if (model.maxTokens !== undefined) view.maxTokens = model.maxTokens
      if (model.inputModalities !== undefined) view.inputModalities = [...model.inputModalities]
      return view
    })
    return {
      provider: record.id,
      displayName: record.displayName,
      api: record.api,
      baseURL: record.baseURL,
      models,
      enabled: record.enabled,
      apiKeyConfigured: record.apiKey !== undefined,
      updatedAt: record.updatedAt,
    }
  }

  /** The refusal every write method answers with when no registry is mounted. */
  function noProviderRegistryError(): RpcError {
    return {
      code: 'provider-registry-unavailable',
      message: 'this deployment mounts no tenant provider registry; provider routes come from the configuration tiers only',
      details: {},
    }
  }

  /**
   * The user in scope for an MCP `My` method, or undefined when the call carries
   * no user. Never read from the payload: a client names itself, the carrier
   * proves it.
   *
   * Read through the partition seam rather than the tenancy package: the carrier
   * that authenticated the request is the only thing that knows the subject, and
   * a deployment that partitions per user registers `partitionScope` for exactly
   * this question. A single-partition deployment registers no provider, so its
   * `My` methods answer `user-scope-required` instead of inventing an owner.
   * @returns the ambient partition's user id, when there is one.
   */
  function ambientUserId(): string | undefined {
    return currentPartition(ctx)?.user
  }

  /** The refusal every MCP write answers with when no registry is mounted. */
  function noMcpRegistryError(): RpcError {
    return {
      code: 'mcp-registry-unavailable',
      message: 'this deployment mounts no external MCP registry; MCP servers come from the configuration file only',
      details: {},
    }
  }

  /** The refusal a `My` MCP method answers with outside a user scope. */
  function userScopeRequiredError(): RpcError {
    return {
      code: 'user-scope-required',
      message: 'this call carries no user scope, so it has no personal MCP register to read or write',
      details: {},
    }
  }

  /**
   * Map a write failure onto the wire error a surface can act on.
   * @param error - whatever the registry threw.
   * @param serverName - the row the caller was writing, repeated back.
   * @returns the wire error.
   */
  function mcpWriteError(error: unknown, serverName: string): RpcError {
    if (error instanceof McpServerRevisionConflict) {
      return {
        code: 'mcp-revision-conflict',
        message: error.message,
        details: { serverName, revision: error.actual },
      }
    }
    return {
      code: 'mcp-server-invalid',
      message: error instanceof Error ? error.message : String(error),
      details: { serverName },
    }
  }

  /**
   * The revision guard a write carries, when the caller read one.
   * @param payload - the write payload.
   * @returns the option object the registry expects.
   */
  function expectedRevisionOf(payload: { expectedRevision?: number }): { expectedRevision?: number } {
    return payload.expectedRevision === undefined ? {} : { expectedRevision: payload.expectedRevision }
  }

  /**
   * Build the row to store from a write payload, keeping stored values the
   * payload omits. `headers: {}` clears them; omitting the map keeps them — the
   * same rule as an omitted credential, because a form that cannot show a token
   * must not have to resend it.
   * @param store - the registry, read for the existing row.
   * @param origin - which register the write targets.
   * @param payload - the write payload.
   * @param userId - the owner, for a user register.
   * @returns the row to hand to the registry.
   */
  function mcpWriteRow(
    store: McpServerStore,
    origin: McpServerOrigin,
    payload: { serverName: string; url: string; headers?: Record<string, string>; timeoutMs?: number; toolConcurrency?: McpServerView['toolConcurrency']; enabled?: boolean; descr?: string },
    userId?: string,
  ): Omit<ExternalMcpServerRecord, 'updatedAt'> {
    const existing = (origin === 'user' && userId !== undefined ? store.user(userId) : store.system())
      .find(row => row.serverName === payload.serverName)
    return {
      serverName: payload.serverName,
      url: payload.url,
      headers: payload.headers ?? existing?.headers ?? {},
      ...payload.timeoutMs === undefined
        ? existing?.timeoutMs === undefined ? {} : { timeoutMs: existing.timeoutMs }
        : { timeoutMs: payload.timeoutMs },
      ...payload.toolConcurrency === undefined
        ? existing?.toolConcurrency === undefined ? {} : { toolConcurrency: existing.toolConcurrency }
        : { toolConcurrency: payload.toolConcurrency },
      enabled: payload.enabled ?? existing?.enabled ?? true,
      ...payload.descr === undefined
        ? existing?.descr === undefined ? {} : { descr: existing.descr }
        : { descr: payload.descr },
    }
  }

  /**
   * The configuration view of one stored row: headers reduced to their names.
   * @param row - the stored row.
   * @param origin - which register it came from.
   * @param userId - the owner, for a user row.
   * @returns the view.
   */
  function mcpServerView(row: ExternalMcpServerRecord, origin: McpServerOrigin, userId?: string): McpServerView {
    const headerNames = Object.keys(row.headers)
    return {
      serverName: row.serverName,
      url: row.url,
      headerNames,
      hasAuthorization: headerNames.some(name => /^(authorization|api-key|x-api-key|proxy-authorization)$/i.test(name)),
      ...row.timeoutMs === undefined ? {} : { timeoutMs: row.timeoutMs },
      ...row.toolConcurrency === undefined ? {} : { toolConcurrency: row.toolConcurrency },
      enabled: row.enabled,
      ...row.descr === undefined ? {} : { descr: row.descr },
      updatedAt: row.updatedAt,
      origin,
      mountName: mountNameFor(origin, row.serverName, userId),
    }
  }

  /**
   * One row of the merged set a session would receive.
   *
   * `mounted` is configuration — would a session be given this row — while
   * `state` is what the mount actually did. They disagree exactly when the row is
   * enabled but its endpoint refused the host, which is the case a surface must
   * not render as a working server.
   * @param store - the registry, source of the reported outcome.
   * @param row - the stored row.
   * @param origin - which register it came from.
   * @param userId - the owner, for a user row.
   * @returns the view, with its configuration and observed mount state.
   */
  function mcpEffectiveView(
    store: McpServerStore,
    row: ExternalMcpServerRecord,
    origin: McpServerOrigin,
    userId?: string,
  ): McpEffectiveServerView {
    const report = store.mountReport(mountNameFor(origin, row.serverName, userId))
    const state = !row.enabled ? 'disabled' : report?.state ?? 'unknown'
    return {
      ...mcpServerView(row, origin, userId),
      mounted: row.enabled,
      state,
      ...(state === 'failed' && report?.error !== undefined ? { lastError: report.error } : {}),
    }
  }

  /**
   * One register as a write answers with it.
   * @param rows - the register after the write.
   * @param revision - its revision.
   * @param origin - which register it is.
   * @param userId - the owner, for a user register.
   * @returns the snapshot.
   */
  function mcpRegistrySnapshot(
    rows: readonly ExternalMcpServerRecord[],
    revision: number,
    origin: McpServerOrigin = 'system',
    userId?: string,
  ): { servers: McpServerView[]; revision: number } {
    return { servers: rows.map(row => mcpServerView(row, origin, userId)), revision }
  }

  /**
   * Test an endpoint's connectivity without storing it. A refusal to reach the
   * address is an answer here, not an RPC error: the caller is asking "would this
   * work", and "not from here" is one of the answers.
   *
   * Whatever the endpoint says goes back to the surface — after any credential the
   * test carried has been scrubbed out of it, because a service that echoes the
   * authorization header in a 401 body must not thereby hand it to a browser or a
   * log line.
   * @param target - resolved endpoint and headers, from {@link resolveMcpProbeTarget}.
   * @param allowPrivateHosts - the deployment's address policy, the same one writes obey.
   * @returns what the test learned.
   */
  async function mcpProbe(
    target: { url: string; headers: Record<string, string>; timeoutMs?: number },
    allowPrivateHosts: boolean,
  ): Promise<McpProbeView> {
    const timeoutMs = Math.min(target.timeoutMs ?? 10_000, 30_000)
    try {
      const result = await probeMcpServer(target.url, target.headers, { allowPrivateHosts, timeoutMs })
      const error = redactSecrets(result.error, target.headers)
      return { ...result, ...error === undefined ? {} : { error }, addressAllowed: true }
    } catch (error: unknown) {
      // Only the address policy throws: the endpoint's own failures are reported
      // through `ok: false` by the probe itself.
      return {
        ok: false,
        toolsSupported: false,
        latencyMs: 0,
        error: redactSecrets(error instanceof Error ? error.message : String(error), target.headers) ?? '',
        addressAllowed: false,
      }
    }
  }

  function routeServed(provider: string): boolean {
    const llm = ctx.get('llm')
    return llm === undefined || llm.listProviders().some(entry => entry.id === provider)
  }

  /**
   * Resolve the addressed agent for a turn-starting method and refuse when no
   * adapter serves its current selection: a provider nothing serves cannot start a
   * turn, and letting it try spends the whole pre-step path to fail inside
   * the adapter with a message about registration. Refusing here names the
   * model the session is pointed at while the draft is still in the composer.
   * This is `session.prompt`'s enforcement boundary: a client that disables
   * its input is an affordance, and the method stays callable regardless.
   *
   * A deleted identity is refused before any agent lookup. `session.delete`
   * leaves the live Session attached until the process restarts, and that
   * leftover must not admit a turn whose log write the tombstone refuses.
   */
  async function turnAgentFor<T>(
    request: RpcRequest<unknown>, sessionId: SessionId,
  ): Promise<{ agent: Agent } | { refused: RpcResponse<T> }> {
    if (sessionDeleted(sessionId)) {
      return {
        refused: err(request, {
          code: 'session-not-found',
          message: `session "${sessionId}" was deleted`,
          details: { sessionId },
        }),
      }
    }
    const found = await agentFor(sessionId)
    if ('error' in found) return { refused: err(request, found.error) }
    const agent = found.agent
    const selection = selectionFor(agent).current
    if (!routeServed(selection.provider)) {
      return {
        refused: err(request, {
          code: 'model-unavailable',
          message: `no adapter serves provider "${selection.provider}"; select a model for this session`,
          details: { provider: selection.provider, model: selection.model },
        }),
      }
    }
    return { agent }
  }

  /** Missing-service report shared by the settings domain (skills-domain stance). */
  function settingsAbsent(): RpcError {
    return { code: 'internal', message: 'settings service is absent: this deployment does not mount a settings provider (e.g. @deepseek-ai/dsh-settings-file) in its composition', details: {} }
  }

  /** Open one Host-resolved target and map native failures onto the wire vocabulary. */
  async function openTarget(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
    open: (path: string, signal: AbortSignal) => Promise<void>,
  ): Promise<RpcResponse<{ opened: true }>> {
    try {
      await open(path, signal)
      return ok(request, { opened: true as const })
    } catch (error: unknown) {
      if (signal.aborted) {
        return err(request, {
          code: 'cancelled',
          message: 'path open was aborted',
          details: {},
        })
      }
      return err(request, {
        code: 'internal',
        message: `path open failed: ${error instanceof Error ? error.message : String(error)}`,
        details: {},
      })
    }
  }

  /** Open one Host-resolved path with its default application. */
  function openPath(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true }>> {
    const open = defaults.openPath
      ?? ((target: string, openSignal: AbortSignal) => openNativePath(target, openSignal))
    return openTarget(request, path, signal, open)
  }

  /** Open one Host-resolved text document in a native editor. */
  function openTextFile(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true }>> {
    const open = defaults.openTextFile
      ?? ((target: string, openSignal: AbortSignal) => openNativeTextFile(target, openSignal))
    return openTarget(request, path, signal, open)
  }

  /** Whether this deployment can hand a path to a native opener at all. */
  function canOpenPaths(): boolean {
    if (defaults.canOpenPath !== undefined) return defaults.canOpenPath()
    // An injected opener is by definition usable; otherwise ask the platform.
    return defaults.openPath !== undefined || canOpenNativePath()
  }

  /** Missing-service report shared by the credentials domain. */
  function credentialsAbsent(): RpcError {
    return { code: 'internal', message: 'credentials service is absent: this deployment does not mount a credential provider (e.g. @deepseek-ai/dsh-credentials-local) in its composition', details: {} }
  }

  /** Map one redacted settings descriptor to its wire view. */
  function namespaceView(descriptor: SettingsDescriptor): SettingsNamespaceView {
    return {
      ns: String(descriptor.ns),
      schema: descriptor.schema,
      value: descriptor.value,
      ...descriptor.base === undefined ? {} : { base: descriptor.base },
      ...descriptor.user === undefined ? {} : { user: descriptor.user },
      applies: descriptor.applies,
      secrets: (descriptor.secrets ?? []).map(secret => ({ path: [...secret.path], set: secret.set })),
      revision: descriptor.revision,
    }
  }

  /**
   * Run one settings write (merge or wholesale replace) and acknowledge with
   * the namespace's new redacted view. Every seam refusal — unknown or invalid
   * namespace, read-only provider, schema validation, storage — becomes one
   * `settings-rejected` carrying the seam's own message.
   */
  async function settingsWrite(
    request: RpcRequest<unknown>,
    ns: string,
    mode: 'update' | 'replace' | 'mutate',
    section: object,
    expectedRevision?: number,
  ): Promise<RpcResponse<SettingsNamespaceView>> {
    const settings = ctx.get('settings')
    if (settings === undefined) return err(request, settingsAbsent())
    const rejected = (error: unknown): RpcResponse<SettingsNamespaceView> => {
      // A stale writer is its own outcome, not a malformed request: the client
      // must re-read and re-apply rather than treat the write as invalid.
      if (error instanceof SettingsConflictError) {
        return err(request, {
          code: 'settings-conflict',
          message: error.message,
          details: { ns, expected: error.expected, actual: error.actual },
        })
      }
      return err(request, {
        code: 'settings-rejected',
        message: error instanceof Error ? error.message : String(error),
        details: { ns },
      })
    }
    let branded: SettingsNamespace
    try {
      branded = settingsNamespace(ns)
    } catch (error: unknown) {
      // A malformed name can address no registration, so it fails exactly as
      // an unregistered one does.
      return rejected(error)
    }
    try {
      if (mode === 'update') await settings.update(branded, section, expectedRevision)
      else if (mode === 'replace') await settings.replace(branded, section, expectedRevision)
      else await settings.mutate(branded, section as SettingsPathOp[], expectedRevision)
    } catch (error: unknown) {
      return rejected(error)
    }
    const descriptor = settings.describe({ redactSecrets: true }).find(candidate => candidate.ns === branded)
    if (descriptor === undefined) {
      // The write committed but the namespace vanished before this read: only
      // a concurrent registrant disposal can produce it.
      return err(request, { code: 'internal', message: `settings namespace "${ns}" was disposed after the ${mode}`, details: {} })
    }
    return ok(request, namespaceView(descriptor))
  }

  return {
    sessions: {
      // Attached sessions summarize from memory; persisted-but-unattached (cold)
      // sessions merge in from the persistence store so history survives restarts.
      // Logs without a cwd are not served; every session records its project
      // at create time.
      async list(request) {
        return ok(request, { items: await listVisibleSessionSummaries() })
      },

      async search(request, signal) {
        const cancelled = () => err<{ items: SessionSearchItem[]; hasMore: boolean }>(request, {
          code: 'cancelled',
          message: 'session search was aborted',
          details: {},
        })
        if (isAborted(signal)) return cancelled()
        const sessionQuery = ctx.get('sessionQuery')
        if (sessionQuery === undefined) {
          return err(request, {
            code: 'internal',
            message: 'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
            details: {},
          })
        }
        try {
          const visible = await listVisibleSessionSummaries(signal)
          if (isAborted(signal)) return cancelled()
          if (visible.length === 0) return ok(request, { items: [], hasMore: false })
          const visibleIds = new Set(visible.map(item => item.sessionId))
          const authorized: SessionSearchItem[] = []
          const acceptedIds = new Set<SessionId>()
          const seenCursors = new Set<SessionSearchCursor>()
          let cursor: SessionSearchCursor | undefined
          let providerCallCount = 0
          let providerPageLimit = SESSION_SEARCH_RESULT_LIMIT
          while (authorized.length <= SESSION_SEARCH_RESULT_LIMIT) {
            if (isAborted(signal)) return cancelled()
            if (providerCallCount >= SESSION_SEARCH_PROVIDER_CALL_LIMIT) {
              throw new Error(
                `session search provider exceeded the ${SESSION_SEARCH_PROVIDER_CALL_LIMIT}-call work budget`,
              )
            }
            providerCallCount++
            const requestedCursor = cursor
            const requestedPageLimit = providerPageLimit
            let page
            try {
              page = await sessionQuery.searchSessions({
                query: request.payload.query,
                eventFilters: [
                  { kind: 'type', values: ['user/message', 'assistant/message'] },
                  { kind: 'surface', values: ['current'] },
                ],
                limit: requestedPageLimit,
                ...requestedCursor === undefined ? {} : { cursor: requestedCursor },
              }, { signal })
            } catch (error: unknown) {
              if (isAborted(signal)) return cancelled()
              if (
                requestedCursor === undefined
                && error instanceof SessionQueryError
                && error.code === 'SESSION_QUERY_INVALID_LIMIT'
                && requestedPageLimit > 1
              ) {
                providerPageLimit = Math.max(1, Math.floor(requestedPageLimit / 2))
                continue
              }
              if (
                requestedCursor !== undefined
                && error instanceof SessionQueryError
                && error.code === 'SESSION_QUERY_STALE_CURSOR'
              ) {
                authorized.length = 0
                acceptedIds.clear()
                seenCursors.clear()
                cursor = undefined
                continue
              }
              throw error
            }
            if (isAborted(signal)) return cancelled()
            const providerItemCount = page.items.length
            if (providerItemCount > requestedPageLimit) {
              throw new Error(
                `session search provider returned ${providerItemCount} items; maximum is ${requestedPageLimit}`,
              )
            }
            // Host visibility is the authorization boundary. Consume the
            // provider's globally ranked results rather than binding every
            // visible id into one SQLite statement, then require each hit to
            // name a visible session and a current message from that same
            // session before emitting its snippet.
            for (const hit of page.items) {
              if (authorized.length > SESSION_SEARCH_RESULT_LIMIT) continue
              if (
                !visibleIds.has(hit.header.id)
                || hit.bestMatch.sessionId !== hit.header.id
                || hit.bestMatch.surface !== 'current'
                || !MESSAGE_TYPES.has(hit.bestMatch.type)
                || acceptedIds.has(hit.header.id)
              ) continue
              const snippet = truncateUnicodeCodePoints(
                hit.bestMatch.snippet,
                SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
              )
              acceptedIds.add(hit.header.id)
              authorized.push({
                sessionId: hit.header.id,
                snippet,
              })
            }
            const nextCursor = page.nextCursor
            if (nextCursor !== undefined) {
              if (seenCursors.has(nextCursor)) {
                throw new Error('session search provider repeated a continuation cursor')
              }
              seenCursors.add(nextCursor)
            }
            if (authorized.length > SESSION_SEARCH_RESULT_LIMIT || nextCursor === undefined) break
            cursor = nextCursor
          }
          return ok(request, {
            items: authorized.slice(0, SESSION_SEARCH_RESULT_LIMIT),
            hasMore: authorized.length > SESSION_SEARCH_RESULT_LIMIT,
          })
        } catch (error: unknown) {
          if (
            isAborted(signal)
            || (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED')
          ) return cancelled()
          // XXX: Redact provider details before exposing this gateway beyond
          // its current single-user local deployment.
          return err(request, {
            code: 'internal',
            message: `session search failed: ${String(error)}`,
            details: {},
          })
        }
      },

      async create(request) {
        const sessionId = request.payload.sessionId ?? `session-${randomUUID()}` as SessionId
        let workspace: Workspace | undefined
        if (request.payload.workspaceId !== undefined) {
          workspace = ctx.workspaceRegistry.get(brandWorkspaceId(request.payload.workspaceId))
          if (workspace === undefined) {
            return err(request, {
              code: 'workspace-not-found',
              message: `workspace "${request.payload.workspaceId}" not found`,
              details: { workspaceId: request.payload.workspaceId },
            })
          }
        }
        const cwd = workspace?.path ?? request.payload.cwd
          ?? defaults.cwd.replaceAll(SESSION_ID_PLACEHOLDER, sessionId)
        const requestedPreset = request.payload.agentPreset
        try {
          await ensureSession(sessionId, cwd, request.payload.sessionId !== undefined, requestedPreset)
        } catch (error: unknown) {
          if (error instanceof AgentPresetConflict) {
            return err(request, {
              code: 'agent-preset-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedPreset: error.requestedPreset,
                ...error.existingPreset === undefined ? {} : { existingPreset: error.existingPreset },
              },
            })
          }
          const refused = presetFailure(request, error)
          if (refused !== undefined) return refused
          if (error instanceof SessionCwdConflict) {
            return err(request, {
              code: 'session-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedCwd: error.requestedCwd,
                ...error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd },
              },
            })
          }
          if (error instanceof SubagentSessionOwnership) {
            return err(request, subagentOwnershipError(error.sessionId))
          }
          return err(request, {
            code: 'internal',
            message: `failed to create session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        if (workspace !== undefined) {
          try {
            await workspace.attachSession(sessionId)
          } catch (error: unknown) {
            return err(request, {
              code: 'workspace-attach-failed',
              message: `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
              details: { sessionId, workspaceId: workspace.id },
            })
          }
        }
        // Echo the composition the session RUNS so a client can label it
        // without waiting for the next list refresh — the create is the commit
        // point that knows it (a caller that named none gets the default).
        // Resolved from the log for the same reason `sessionListFields()` is:
        // this handler also adopts an already-live session, and one that
        // switched while blank runs a preset its header no longer names, so
        // echoing the header would contradict both the adoption this call just
        // allowed and the row `session.list` serves for the same session.
        const created = ctx.agents.get(sessionId)
        const createdPreset = created === undefined ? undefined : resolveSessionPreset(created.session)
        return ok(request, { sessionId, ...createdPreset === undefined ? {} : { agentPreset: createdPreset } })
      },

      async history(request) {
        const { sessionId, beforeSeq, afterSeq, maxMessages, maxEvents, skeleton } = request.payload
        try {
          if (skeleton === true) {
            return ok(request, await historySkeleton(ctx, sessionId))
          }
          const attached = ctx.sessions.get(sessionId)
          if (attached !== undefined && !sessionDeleted(sessionId)) {
            // Ensuring the recorded composition's standing mount registers its
            // projection units before the cut; an attached session keeps
            // appending, so the scope await happens before the synchronous cut.
            const scope = await presenterScopeFor(sessionId, attached)
            if (afterSeq !== undefined) {
              // A delta answers "what did I miss": no projections (the caller's
              // baseline predates the watermark and still stands), no message
              // pagination (the gap is bounded by events, see historyDelta).
              return ok(request, historyDelta(ctx, attached.events, afterSeq, maxEvents, scope))
            }
            const cut = historyCutOf({ kind: 'attached', session: attached }, beforeSeq === undefined)
            const page = historyPage(ctx, cut.events, beforeSeq, maxMessages, scope)
            return ok(request, {
              events: page.events,
              hasMore: page.hasMore,
              ...cut.projections === undefined ? {} : { projections: cut.projections },
            })
          }
          // Cold: a point lookup, then suffix/tail reads plus the persisted
          // projection checkpoint — no full-log inspect and no full fold. A
          // backend that implements only the core seam (no suffix/tail reads)
          // falls back to one full inspection, the previous behavior. The
          // incremental baseline may reflect a seq at or ahead of the page tail
          // under a concurrent writer; the client's higher-seq-wins converges.
          const meta = await coldHeader(sessionId)
          const persistence = ctx.get('sessionPersistence')
          if (persistence === undefined) throw new SessionNotFound(`session "${sessionId}" not found`)
          if (typeof persistence.readFrom === 'function' && typeof persistence.readTail === 'function') {
            const scope = await coldPresenterScope(sessionId, meta)
            if (afterSeq !== undefined) {
              const limit = Math.min(maxEvents ?? HISTORY_DELTA_MAX_EVENTS, HISTORY_DELTA_MAX_EVENTS)
              // One extra event tells hasMore without a second read.
              const suffix = await persistence.readFrom(sessionId, afterSeq + 1, undefined, limit + 1)
              const window = suffix.events.slice(0, limit)
              return ok(request, { events: withViews(ctx, window, scope), hasMore: suffix.events.length > limit })
            }
            const page = await coldHistoryPage(sessionId, beforeSeq, maxMessages ?? DEFAULT_MAX_MESSAGES)
            const projections = beforeSeq === undefined ? await coldListProjections(ctx, meta) : undefined
            return ok(request, {
              events: withViews(ctx, page.events, scope),
              hasMore: page.hasMore,
              ...projections === undefined ? {} : { projections },
            })
          }
          const inspected = await inspectServable(sessionId)
          const scope = await presenterScopeFor(sessionId, { header: inspected.meta, events: inspected.events })
          if (afterSeq !== undefined) {
            return ok(request, historyDelta(ctx, inspected.events, afterSeq, maxEvents, scope))
          }
          const page = historyPage(ctx, inspected.events, beforeSeq, maxMessages, scope)
          const projections = beforeSeq === undefined ? detachedProjectionsFor(ctx, inspected.events) : undefined
          return ok(request, {
            events: page.events,
            hasMore: page.hasMore,
            ...projections === undefined ? {} : { projections },
          })
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          return err(request, {
            code: 'internal',
            message: `history unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async models(request) {
        const { sessionId } = request.payload
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const current = selectionFor(found.agent).current
        const { groups, failures } = await buildModelCatalog(ctx)
        const routable = routeServed(current.provider)
        return ok(request, { current: { ...current }, routable, groups, failures })
      },

      async selectModel(request) {
        const { sessionId, provider, model, reasoningEffort } = request.payload
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        return serializeImageAdmission(found.agent, async () => {
          try {
            const chosen = await resolveSelection(found.agent, {
              provider,
              model,
              ...reasoningEffort === undefined ? {} : { reasoningEffort },
            })
            if ('code' in chosen) return err(request, chosen)
            const selected: ModelSelection = chosen
            selectionFor(found.agent).current = selected
            try {
              await defaults.saveDefaultModelSelection?.(selected)
            } catch (error: unknown) {
              ctx.logger.warn(
                `api-proxy: the model switch applies to this session but was not saved as the default: ${String(error)}`,
              )
            }
            return ok(request, { selected: { ...selected } })
          } catch (error: unknown) {
            return err(request, {
              code: 'model-unavailable',
              message: error instanceof Error ? error.message : String(error),
              details: { provider, model },
            })
          }
        })
      },

      async rename(request) {
        const { sessionId, title } = request.payload
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const titles = ctx.get('sessionTitle')
        if (titles === undefined) {
          return err(request, { code: 'internal', message: 'renaming is unavailable: this deployment mounts no session-title service', details: {} })
        }
        try {
          const accepted = titles.rename(found.agent.session, title)
          return ok(request, { title: accepted.title, seq: accepted.eventSeq })
        } catch (error: unknown) {
          // Only the input's fault maps to title-invalid (the message is
          // product-user-visible in the rename dialog); liveness and disposal
          // races are deployment trouble, not a bad title.
          if (error instanceof SessionTitleInvalidError) {
            return err(request, {
              code: 'title-invalid',
              message: error.message,
              details: { sessionId },
            })
          }
          return err(request, {
            code: 'internal',
            message: `failed to rename session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
      },

      async fork(request) {
        const { sessionId, atSeq } = request.payload
        let source: SessionReadState
        try {
          source = await readSessionState(sessionId)
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
          }
          return err(request, {
            code: 'internal',
            message: `fork source unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        const events = source.events
        // An in-log anchor belongs to the turn containing it and must never
        // clip backward to an earlier completed turn. Omitted and past-end
        // anchors retain the last-completed-turn shortcut.
        const lastSeq = events.at(-1)?.seq ?? -1
        const anchoredBoundary = atSeq === undefined
          ? undefined
          : events.find(e => e.type === 'turn/end' && e.seq >= atSeq)
        const boundary = anchoredBoundary
          ?? (atSeq === undefined || atSeq > lastSeq
            ? events.findLast(e => e.type === 'turn/end')
            : undefined)
        if (boundary === undefined) {
          return err(request, {
            code: 'fork-unavailable',
            message: atSeq !== undefined && atSeq <= lastSeq
              ? `session "${sessionId}" has not completed the turn containing event ${String(atSeq)}`
              : `session "${sessionId}" has no completed turn to fork from`,
            details: { sessionId },
          })
        }
        // Extend the cut through trailing out-of-band appends (session/title,
        // injections) up to the next turn/start: they are standalone events, so
        // the seed stays balanced, and the child inherits a title generated
        // right after the boundary turn.
        let cut = boundary.seq + 1
        while (cut < events.length && events[cut]?.type !== 'turn/start') cut++
        let workspace: Workspace | undefined
        try {
          workspace = await forkWorkspace(source)
        } catch (error: unknown) {
          return err(request, {
            code: 'internal',
            message: `failed to resolve fork workspace for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        const childId = `session-${randomUUID()}` as SessionId
        // The child inherits the parent's composition for the same reason a
        // resumed session keeps its own: the seeded history was produced under
        // those tools, and composing anything else would strand the tool calls
        // it already carries. Now that no model-facing row sits in the host
        // plane, composing nothing would leave the child with no tools at all.
        const forkComposition = await composeAgent(resolveSessionPreset(source))
        try {
          await ctx.agents.create({
            sessionId: childId,
            seed: events.slice(0, cut),
            meta: {
              ...source.header.cwd === undefined ? {} : { cwd: source.header.cwd },
              parentSession: source.id,
              seedLength: cut,
              ...forkComposition.agentPreset === undefined
                ? {}
                : { agentPreset: forkComposition.agentPreset },
            },
            agentOptions: agentOptions(),
            setup: forkComposition.setup,
          })
        } catch (error: unknown) {
          return err(request, {
            code: 'internal',
            message: `failed to fork session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        // An ordinary source keeps its direct Workspace. A subagent source is
        // not listed there, so its ordinary fork joins the nearest owning
        // ancestor instead. The child is already published if attach fails.
        if (workspace !== undefined) {
          try {
            await workspace.attachSession(childId)
          } catch (error: unknown) {
            return err(request, {
              code: 'workspace-attach-failed',
              message: `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
              details: { sessionId: childId, workspaceId: workspace.id },
            })
          }
        }
        return ok(request, { sessionId: childId })
      },

      async prompt(request) {
        const { sessionId, mode, content, clientTimeZone, model: turnModel } = request.payload
        const canonicalTimeZone = clientTimeZone === undefined
          ? undefined
          : canonicalClientTimeZone(clientTimeZone)
        if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
          return err(request, {
            code: 'invalid-time-zone',
            message: 'clientTimeZone must be UTC or a valid IANA Area/Location name',
            details: { value: clientTimeZone },
          })
        }
        const found = await turnAgentFor<{ accepted: true }>(request, sessionId)
        if ('refused' in found) return found.refused
        const agent = found.agent
        // A turn may carry its own model. Resolving it here (before the message is
        // enqueued) is what lets a running session switch: prompt assembly snapshots
        // the selection at the next step, so the very turn being admitted is the one
        // that rides the new route, and the session default is left untouched.
        const selection = selectionFor(agent)
        const previousSelection = selection.current
        let turnSelection: LlmCallConfig | undefined
        if (turnModel !== undefined) {
          const chosen = await resolveSelection(agent, turnModel)
          if ('code' in chosen) return err(request, chosen)
          turnSelection = chosen
          selection.current = chosen
        }
        // Request identity and optional browser zone ride the exact durable user message.
        const source: MessageSource = {
          kind: 'user',
          rpcId: request.rpcId,
          ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
        }
        const hasImage = content.some(part => part.type === 'image')
        const admit = async (): Promise<RpcResponse<{ accepted: true }>> => {
          try {
            if (hasImage) {
              const current = selectionFor(agent).current
              const modelInfo = await ctx.llm.resolveModelInfo(current.provider, current.model)
              if (modelInfo.inputModalities !== undefined && !modelInfo.inputModalities.includes('image')) {
                return err(request, {
                  code: 'attachment-error',
                  message: `Model "${current.model}" does not support image input.`,
                  details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
                })
              }
            }
            const durable = await durablePromptContent(ctx, content)
            const message: UserMessage = createUserMessage({ content: durable, source })
            if (mode === 'steer') agent.steer(message)
            else agent.followup(message)
          } catch (error: unknown) {
            if (error instanceof AttachmentError) {
              return err(request, {
                code: 'attachment-error',
                message: error.message,
                details: { reason: error.code },
              })
            }
            return err(request, {
              code: 'agent-busy',
              message: 'prompt rejected',
              details: { reason: String(error) },
            })
          }
          return ok(request, { accepted: true as const })
        }
        const admitted = await (hasImage ? serializeImageAdmission(agent, admit) : admit())
        // A refused prompt must not leave the session on a model it never ran:
        // admission already saw the turn selection, so restore the old one.
        if (turnSelection !== undefined && !('value' in admitted)) selection.current = previousSelection
        return admitted
      },

      async attachment(request) {
        const { sessionId, attachmentId } = request.payload
        let state: SessionReadState
        try {
          state = await readSessionState(sessionId)
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, {
              code: 'session-not-found',
              message: error.message,
              details: { sessionId },
            })
          }
          return err(request, {
            code: 'internal',
            message: `attachment authorization unavailable for session "${sessionId}": ${String(error)}`,
            details: {},
          })
        }
        const ref = referencedImage(state.events, String(attachmentId))
        if (ref === undefined) {
          return err(request, {
            code: 'attachment-error',
            message: 'Image is not referenced by this session.',
            details: { reason: 'ATTACHMENT_NOT_REFERENCED' },
          })
        }
        try {
          const stored = await ctx.attachments.readImage(ref)
          return ok(request, {
            attachment: stored.ref,
            data: Buffer.from(stored.data).toString('base64'),
          })
        } catch (error: unknown) {
          if (error instanceof AttachmentError) {
            return err(request, {
              code: 'attachment-error',
              message: error.message,
              details: { reason: error.code },
            })
          }
          return err(request, {
            code: 'internal',
            message: 'Unable to read image attachment.',
            details: {},
          })
        }
      },

      updateQueue(request) {
        const { sessionId, itemId, action } = request.payload
        if (action.kind === 'edit' && action.content.some(block => block.type !== 'text')) {
          return Promise.resolve(err(request, {
            code: 'attachment-error',
            message: 'queue edits accept text content only',
            details: { reason: 'QUEUE_EDIT_NON_TEXT' },
          }))
        }
        const agent = ctx.agents.get(sessionId)
        if (agent !== undefined && hasSubagentOwner(agent.session, agent)) {
          return Promise.resolve(err(request, subagentOwnershipError(sessionId)))
        }
        if (agent === undefined) {
          return Promise.resolve(err(request, {
            code: 'queue-item-not-found',
            message: 'queued item is no longer pending',
            details: { itemId },
          }))
        }
        const target = agent.inbox.nextTurn.some(message => message.id === itemId)
          ? 'next-turn'
          : agent.inbox.nextStep.some(message => message.id === itemId) ? 'next-step' : undefined
        const message = target === undefined
          ? undefined
          : (target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep)
            .find(candidate => candidate.id === itemId)
        if (target === undefined || message === undefined) {
          return Promise.resolve(err(request, {
            code: 'queue-item-not-found',
            message: 'queued item is no longer pending',
            details: { itemId },
          }))
        }
        if (action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
          return Promise.resolve(err(request, {
            code: 'steer-unavailable',
            message: 'current turn no longer accepts steering',
            details: { itemId },
          }))
        }
        if (action.kind === 'edit') {
          agent.inbox.replace(itemId, freezeMessage({ ...message, content: action.content }))
        } else {
          agent.inbox.remove(itemId)
          if (action.kind === 'steer') agent.steer(message)
        }
        return Promise.resolve(ok(request, { accepted: true as const }))
      },

      cancel(request) {
        const { sessionId } = request.payload
        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          return Promise.resolve(err(request, {
            code: 'session-not-found',
            message: `session "${sessionId}" not found (not attached)`,
            details: { sessionId },
          }))
        }
        if (hasSubagentOwner(agent.session, agent)) {
          return Promise.resolve(err(request, subagentOwnershipError(sessionId)))
        }
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        return Promise.resolve(ok(request, { accepted: true as const }))
      },

      async delete(request) {
        const { sessionId } = request.payload
        const attached = ctx.agents.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached.session, attached)) {
          return err(request, subagentOwnershipError(sessionId))
        }
        if (attached !== undefined && attached.status === 'running') {
          return err(request, {
            code: 'agent-busy',
            message: `session "${sessionId}" has a running turn; cancel it before deleting`,
            details: { reason: 'TURN_RUNNING' },
          })
        }
        const persistence = ctx.get('sessionPersistence')
        if (persistence === undefined) {
          return err(request, {
            code: 'internal',
            message: 'session deletion is unavailable: this deployment mounts no session persistence',
            details: { sessionId },
          })
        }
        // The log first: forgetting the registry account is idempotent, so a
        // retry after a durability failure still finds the session and finishes
        // the removal. Deleting tombstones the identity, which is what keeps a
        // still-attached Session from writing its log back.
        await persistence.delete(sessionId)
        await ctx.workspaceRegistry.forgetSession(sessionId)
        // Reclaim the live Session now rather than leaving an orphan until idle eviction
        // (or forever when eviction is disabled). The identity is tombstoned, so teardown's
        // final flush is refused gracefully; the detach still frees the log from memory.
        const handle = agentHandles.get(sessionId)
        if (handle !== undefined) {
          await handle.dispose().catch((error: unknown) => {
            ctx.logger.warn(`api-proxy: disposing deleted session "${sessionId}" failed: ${String(error)}`)
          })
        }
        return ok(request, { deleted: true as const })
      },
    },

    subagents: {
      async list(request, signal) {
        try {
          const entries = await ctx.subagents.listChildren(request.payload.parentSessionId, signal)
          return ok(request, {
            entries: entries.map(entry => entry.kind === 'child'
              ? {
                ...entry,
                activity: ctx.agents.get(entry.id)?.status === 'running' ? 'running' : 'inactive',
              }
              : entry),
            parentAvailable: ctx.agents.get(request.payload.parentSessionId) !== undefined,
          })
        } catch (error: unknown) {
          if (signal?.aborted || (error instanceof SubagentError && error.code === 'CANCELLED')) {
            return err(request, {
              code: 'cancelled',
              message: 'subagent catalog read was cancelled',
              details: {},
            })
          }
          if (error instanceof SubagentError && error.code === 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE') {
            return err(request, projectionsUnavailableError())
          }
          return err(request, {
            code: 'internal',
            message: 'subagent catalog read failed',
            details: {},
          })
        }
      },

      async history(request, signal) {
        const {
          parentSessionId, childSessionId, mode, beforeSeq, maxMessages,
        } = request.payload
        const verified = await catalogChild(ctx, {
          parentSessionId, childSessionId, mode,
        }, signal)
        if (verified.error !== undefined) return err(request, verified.error)
        // The generic-history data plane: an attached child serves its
        // in-memory snapshot and the registry's live watermark projections; a
        // cold child is one persistence inspection plus a detached fold.
        let header: SessionHeader
        let events: SessionEvent[]
        let projections: SessionProjectionsBlock | undefined
        const attached = ctx.sessions.get(childSessionId)
        if (attached !== undefined) {
          header = attached.header
          events = [...attached.events]
          projections = beforeSeq === undefined
            ? subagentHistoryProjections(ctx, childSessionId, () => projectionsFor(ctx, attached))
            : undefined
        } else {
          try {
            const inspected = await inspectServable(childSessionId)
            header = inspected.meta
            events = inspected.events
            projections = beforeSeq === undefined
              ? subagentHistoryProjections(ctx, childSessionId, () => detachedProjectionsFor(ctx, inspected.events))
              : undefined
          } catch (error: unknown) {
            if (signal?.aborted) {
              return err(request, {
                code: 'cancelled',
                message: 'subagent history read was cancelled',
                details: {},
              })
            }
            if (error instanceof SessionNotFound) {
              return err(request, {
                code: 'subagent-not-found',
                message: 'subagent disappeared during history read',
                details: { parentSessionId, childSessionId },
              })
            }
            return err(request, {
              code: 'internal',
              message: 'subagent history read failed',
              details: {},
            })
          }
        }
        if (signal?.aborted) {
          return err(request, {
            code: 'cancelled',
            message: 'subagent history read was cancelled',
            details: {},
          })
        }
        if (header.parentSession !== parentSessionId) {
          return err(request, {
            code: 'subagent-unauthorized',
            message: 'subagent parent changed during history read',
            details: { childSessionId },
          })
        }
        const page = historyPage(ctx, events, beforeSeq, maxMessages)
        return ok(request, { ...page, ...projections === undefined ? {} : { projections } })
      },

      async prompt(request, signal) {
        const { parentSessionId, childSessionId, content, clientTimeZone } = request.payload
        const canonicalTimeZone = clientTimeZone === undefined
          ? undefined
          : canonicalClientTimeZone(clientTimeZone)
        if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
          return err(request, {
            code: 'invalid-time-zone',
            message: 'clientTimeZone must be UTC or a valid IANA Area/Location name',
            details: { value: clientTimeZone },
          })
        }
        const parent = ctx.agents.get(parentSessionId)
        if (parent === undefined) {
          return err(request, {
            code: 'subagent-parent-unavailable',
            message: `parent session "${parentSessionId}" is not live`,
            details: { parentSessionId },
          })
        }
        const verified = await catalogChild(ctx, {
          parentSessionId, childSessionId, mode: 'continuable',
        }, signal)
        if (verified.error !== undefined) return err(request, verified.error)
        try {
          const messageId = await ctx.subagents.followup(parent, childSessionId, content, {
            source: {
              kind: 'user',
              rpcId: request.rpcId,
              ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
            },
            signal,
          })
          return ok(request, { messageId })
        } catch (error: unknown) {
          return subagentPromptError(request, error, signal)
        }
      },

      // Deliberately no catalog, history, persistence, or parent Agent lookup:
      // the core primitive alone authorizes the durable address against the
      // live Activation, which is what keeps a live child interruptible while
      // its parent Agent is offline. Absent targets are accepted no-ops there.
      interrupt(request) {
        const { parentSessionId, childSessionId } = request.payload
        try {
          ctx.subagents.interrupt(childSessionId, { kind: 'user', parentSessionId })
        } catch (error: unknown) {
          if (error instanceof SubagentError && error.code === 'UNAUTHORIZED') {
            return Promise.resolve(err(request, {
              code: 'subagent-unauthorized',
              message: 'subagent does not belong to this parent',
              details: { childSessionId },
            }))
          }
          return Promise.resolve(err(request, {
            code: 'internal',
            message: 'subagent interrupt failed',
            details: {},
          }))
        }
        return Promise.resolve(ok(request, { accepted: true as const }))
      },
    },

    workspace: {
      async list(request) {
        // Opening the ambient partition first is what makes this baseline
        // describe durable state: a partitioned deployment starts lazily
        // initialized, so without it a restarted process would answer with an
        // empty registry and an empty archive set until some later write happened
        // to open the partition.
        await ctx.workspaceRegistry.ensureLoaded()
        return ok(request, {
          items: ctx.workspaceRegistry.list().map(workspaceView),
          archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds],
        })
      },

      async create(request) {
        const { path } = request.payload
        try {
          const { workspace, created } = await ensureWorkspace(path)
          return ok(request, { workspace: workspaceView(workspace), created })
        } catch (error: unknown) {
          // The registry rejects a path that does not resolve to an existing
          // directory (realpath ENOENT / not-a-directory) — the business
          // error of the typed-path flow, surfaced as a validation failure.
          return err(request, {
            code: 'workspace-invalid-path',
            message: `cannot create a workspace at "${path}": ${error instanceof Error ? error.message : String(error)}`,
            details: { path },
          })
        }
      },

      async rename(request) {
        const { payload } = request
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(payload.workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, payload.workspaceId)
        const title = payload.title.trim()
        // Uniqueness AND the same-title no-op both ride the create chain so
        // they observe the state left by earlier queued renames — checked
        // up front, a queued A→A could report success while an earlier A→B
        // still lands afterwards.
        const operation = workspaceCreationChain.then(async () => {
          if (title === workspace.title) return
          if (ctx.workspaceRegistry.list().some(other => other.id !== workspace.id && other.title === title)) {
            throw new WorkspaceNameConflictError(title)
          }
          await workspace.setTitle(title)
        })
        workspaceCreationChain = operation.then(() => undefined, () => undefined)
        try {
          await operation
        } catch (error: unknown) {
          if (error instanceof WorkspaceNameConflictError) {
            return err(request, {
              code: 'workspace-name-conflict',
              message: error.message,
              details: { name: error.workspaceName },
            })
          }
          throw error
        }
        return ok(request, { workspace: workspaceView(workspace) })
      },

      async delete(request) {
        const { workspaceId } = request.payload
        const operation = workspaceCreationChain.then(() =>
          ctx.workspaceRegistry.delete(brandWorkspaceId(workspaceId)))
        workspaceCreationChain = operation.then(() => undefined, () => undefined)
        if (!await operation) return workspaceNotFound(request, workspaceId)
        return ok(request, { deleted: true as const })
      },

      async insertBefore(request) {
        const { workspaceId, beforeWorkspaceId } = request.payload
        try {
          const workspaceIds = await ctx.workspaceRegistry.insertBefore(
            brandWorkspaceId(workspaceId),
            beforeWorkspaceId === undefined ? undefined : brandWorkspaceId(beforeWorkspaceId),
          )
          return ok(request, { workspaceIds: [...workspaceIds] })
        } catch (error: unknown) {
          if (!(error instanceof WorkspaceOrderInvalidError)) throw error
          return workspaceNotFound(request, error.workspaceId)
        }
      },

      async insertSessionBefore(request) {
        const { payload } = request
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(payload.workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, payload.workspaceId)
        try {
          await workspace.insertSessionBefore(payload.sessionId, payload.beforeSessionId)
        } catch (error: unknown) {
          // Only the entity's unaccounted-id rejection is the business code;
          // storage/durability failures propagate as internal errors.
          if (!(error instanceof WorkspaceMoveInvalidError)) throw error
          return err(request, {
            code: 'workspace-move-invalid',
            message: error.message,
            details: {
              workspaceId: payload.workspaceId,
              sessionId: payload.sessionId,
              ...payload.beforeSessionId === undefined ? {} : { beforeSessionId: payload.beforeSessionId },
            },
          })
        }
        return ok(request, { workspace: workspaceView(workspace) })
      },

      async archiveSession(request) {
        const { sessionId } = request.payload
        try {
          await ctx.workspaceRegistry.archiveSession(sessionId)
        } catch (error: unknown) {
          // Only the registry's unknown-session rejection is the business
          // code; storage/durability failures propagate as internal errors.
          if (!(error instanceof WorkspaceUnknownSessionError)) throw error
          return err(request, {
            code: 'session-not-found',
            message: error.message,
            details: { sessionId },
          })
        }
        return ok(request, { archivedSessionIds: [...ctx.workspaceRegistry.archivedSessionIds] })
      },
    },

    host: {
      describe(request) {
        // TODO: version should read apps/cli's package.json; placeholder for now.
        const selection = defaults.defaultModelSelection()
        return Promise.resolve(ok(request, {
          version: '0.0.1',
          // Same source as session.create's fallback: the UI's default project
          // must match where an unspecified-cwd session actually lands.
          cwd: defaults.cwd,
          // Read live for the same reason: this is what the NEXT session will
          // start from, so a saved default has to be what it reports.
          provider: selection.provider,
          model: selection.model,
          attachedSessions: ctx.agents.list().length,
          home: homedir(),
          canOpenPath: canOpenPaths(),
        }))
      },

      async pickDirectory(request, signal) {
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'native') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.pickDirectory needs the native capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          const path = await capability.pick(signal)
          return ok(request, { path })
        } catch (error: unknown) {
          if (signal.aborted) {
            return err(request, {
              code: 'cancelled',
              message: 'directory picker was aborted',
              details: {},
            })
          }
          return err(request, {
            code: 'internal',
            message: `directory picker failed: ${error instanceof Error ? error.message : String(error)}`,
            details: {},
          })
        }
      },

      async listDirectory(request, signal) {
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'browse') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.listDirectory needs the browse capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          // The carrier's signal follows the caller: a disconnect or timeout
          // stops the backend's directory scan instead of outliving it.
          return ok(request, await capability.list(request.payload.path, signal))
        } catch (error: unknown) {
          // An abort is the caller's own timeout/disconnect, not a server
          // failure — same code pickDirectory and command.execute report.
          if (signal.aborted) {
            return err(request, { code: 'cancelled', message: 'directory listing was aborted', details: {} })
          }
          return err(request, directoryError(error))
        }
      },

      async createDirectory(request) {
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'browse') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.createDirectory needs the browse capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          return ok(request, { path: await capability.createDirectory(request.payload.path, request.payload.name) })
        } catch (error: unknown) {
          return err(request, directoryError(error))
        }
      },

      async openPath(request, signal) {
        return openPath(request, request.payload.path, signal)
      },
    },

    goals: {
      // Mutations only — the read side is the 'goal' session projection.
      // Every verb resolves the session's agent (agentFor: implicit cold
      // resume, the command.* precedent) and acknowledges with the new CAS
      // ref; the committed goal/change event carries the whole value to every
      // client through the projection frames.
      async create(request) {
        const { objective, maxGoalRounds } = request.payload
        return mutateGoal(request, (goals, agent) => goals.create(agent, {
          objective,
          ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
        }))
      },

      async edit(request) {
        const { ref, objective, maxGoalRounds } = request.payload
        return mutateGoal(request, (goals, agent) => goals.edit(agent, ref, {
          ...(objective !== undefined ? { objective } : {}),
          ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
        }))
      },

      async pause(request) {
        return mutateGoal(request, (goals, agent) => goals.pause(agent, request.payload.ref))
      },

      async resume(request) {
        return mutateGoal(request, (goals, agent) => goals.resume(agent, request.payload.ref))
      },

      async complete(request) {
        return mutateGoal(request, (goals, agent) => goals.complete(agent, request.payload.ref))
      },

      async clear(request) {
        const found = await agentFor(request.payload.sessionId)
        if ('error' in found) return err(request, found.error)
        const goals = goalServiceFor(found.agent)
        if ('error' in goals) return err(request, goals.error)
        try {
          goals.clear(found.agent, request.payload.ref)
          return ok(request, { cleared: true as const })
        } catch (error: unknown) {
          return goalError(request, error)
        }
      },
    },

    agentPresets: {
      // A deployment with no roster answers with an empty list rather than an
      // error: composing no presets is a valid deployment, and the browser
      // simply offers no choice.
      async list(request) {
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return ok(request, { presets: [], authorable: false, hasDocument: false })
        const defaultId = presets.defaultId
        return ok(request, {
          presets: (await presets.list()).map(preset => ({
            id: preset.id,
            trust: preset.trust,
            isDefault: preset.id === defaultId,
            ...preset.name === undefined ? {} : { name: preset.name },
            ...preset.description === undefined ? {} : { description: preset.description },
            ...preset.broken === undefined ? {} : { broken: preset.broken },
          })),
          authorable: presets.authorable,
          hasDocument: canOpenPaths(),
        })
      },

      // Recomposing is limited to a blank session because a started
      // conversation's history was produced under its preset's tools; the
      // agent and the session survive, only the composition is swapped.
      async select(request) {
        const { sessionId, agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) {
          return err(request, {
            code: 'agent-preset-not-found',
            message: 'this deployment composes no agent presets',
            details: { agentPreset, available: [] },
          })
        }
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const { agent } = found
        const swap = async (): Promise<RpcResponse<{ agentPreset: string }>> => {
          // Re-read inside the queue: an earlier switch may have run, and a
          // conversation may have started, since this request arrived.
          if (!sessionBlank(agent.session)) {
            return err(request, {
              code: 'agent-preset-locked',
              message: `session "${sessionId}" has already started; its agent preset is fixed`,
              details: { sessionId, agentPreset },
            })
          }
          try {
            const preset = await presets.recompose(agent.ctx, agentPreset)
            // Recorded only after the swap committed: the log states what the
            // agent runs, and a rejected mount leaves the previous composition.
            agent.session.append('agent-preset/selected', { agentPreset: preset.id })
            return ok(request, { agentPreset: preset.id })
          } catch (error: unknown) {
            const refused = presetFailure(request, error)
            if (refused !== undefined) return refused
            return err(request, {
              code: 'internal',
              message: `failed to select agent preset "${agentPreset}": ${String(error)}`,
              details: {},
            })
          }
        }
        const queued = presetSwitches.get(sessionId) ?? Promise.resolve()
        const turn = queued.then(swap)
        presetSwitches.set(sessionId, turn.catch(() => undefined))
        try {
          return await turn
        } finally {
          if (presetSwitches.get(sessionId) === turn) presetSwitches.delete(sessionId)
        }
      },

      // Authoring is privileged (see PRIVILEGED_METHODS in dsh-client-connection):
      // a composition names the plugins a session runs, so reading one is
      // reconnaissance, and copy/remove/openDocument manage the roster and
      // drive the host desktop.
      async read(request) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          const preset = await presets.resolve(agentPreset)
          return ok(request, {
            agentPreset: preset.id,
            trust: preset.trust,
            content: await presets.read(preset.id),
            ...preset.name === undefined ? {} : { name: preset.name },
            ...preset.description === undefined ? {} : { description: preset.description },
          })
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      async copy(request) {
        const { from, agentPreset, name } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          await presets.copy(from, agentPreset, name)
          return ok(request, { agentPreset })
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      async openDocument(request, signal) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          const preset = await presets.resolve(agentPreset)
          // Same line as copy/remove draw: the shipped install is not the
          // user's to manage, and pointing an editor into it invites edits an
          // upgrade will silently overwrite.
          if (preset.trust !== 'user') {
            throw new PresetNotWritableError(preset.id, 'it ships with the deployment')
          }
          // The id resolved against the Host's own roots is what selects the
          // directory — no browser payload carries a path in either direction
          // unless the deployment has no opener to hand it to.
          const directory = dirname(preset.path)
          if (!canOpenPaths()) return ok(request, { opened: false as const, path: directory })
          return await openPath(request, directory, signal)
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },

      async remove(request) {
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          await presets.remove(agentPreset)
          return ok(request, {})
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },
    },

    skills: {
      // Skill lookup never creates or resumes an agent: the session address
      // resolves to a canonical cwd from the host-resident session header, and
      // the view scope is the live agent or the preset's standing key.
      async list(request) {
        const { sessionId } = request.payload
        const session = ctx.sessions.get(sessionId)
        if (session === undefined) {
          return err(request, {
            code: 'session-not-found',
            message: `session "${sessionId}" not found (not attached)`,
            details: { sessionId },
          })
        }
        if (session.header.cwd === undefined) {
          // Every served session records its project at create time; a
          // cwd-less header is a pre-project legacy log (not served).
          return err(request, { code: 'internal', message: `session "${sessionId}" has no project cwd`, details: {} })
        }
        const cwd = session.header.cwd
        // The host registry is layered per scope and serves every session. A
        // composition may still realm-mount its own registry instead; that
        // instance is invisible to host contexts, so address it through the
        // live agent (`agents.get` keeps the no-side-effect stance above).
        const live = ctx.agents.get(sessionId)
        const presets = ctx.get('agentPresets')
        const scoped = live === undefined ? undefined : presets?.serviceFor(live, 'skills')
        // Same stance as the commands domain: a missing service means no
        // composition mounts dsh-skill, not an empty catalog. `ctx.get` also
        // keeps this handler independent of the gateway plugin's inject list
        // (an undeclared `ctx.skills` property read fails the reflect proxy).
        const skillRegistry = scoped ?? ctx.get('skills')
        if (skillRegistry === undefined) {
          return err(request, { code: 'internal', message: 'skill registry is absent: neither this session\'s agent preset nor the host composition mounts @deepseek-ai/dsh-skill', details: {} })
        }
        // The scope presenters resolve in — the live agent, else the recorded
        // preset's standing key, else the global layer — so a cold session's
        // '/' popup lists the catalog its composition actually serves.
        const scope = await presenterScopeFor(sessionId, session)
        try {
          const skills = (await skillRegistry.list({ cwd, scope })).filter(isUserInvocable)
          return ok(request, {
            skills: skills.map(skill => ({
              name: skill.name,
              description: skill.description,
              ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
              modelInvocable: skill.invocation.modelInvocable,
            })),
          })
        } catch (error: unknown) {
          return err(request, { code: 'internal', message: `skill listing failed: ${String(error)}`, details: {} })
        }
      },

      // The user-global tier is the whole of this surface's write scope: its root
      // resolves from the request's own tenant/user scope (dsh-skill-tier), so a
      // payload tier would only be a way to name one the caller cannot reach. The
      // management surface owns the system tier.
      async install(request) {
        const install = ctx.get('skillInstall')
        if (install === undefined) return err(request, skillInstallAbsent())
        try {
          const installed = await install.install({
            tier: USER_SKILL_TIER,
            bundle: Buffer.from(request.payload.zip, 'base64'),
            ...request.payload.replace === undefined ? {} : { replace: request.payload.replace },
          })
          return ok(request, {
            name: installed.name,
            directory: installed.directory,
            replaced: installed.replaced,
            files: installed.files,
            visible: installed.visible,
          })
        } catch (error: unknown) {
          return err(request, skillRefusal(error, 'installation'))
        }
      },

      async remove(request) {
        const install = ctx.get('skillInstall')
        if (install === undefined) return err(request, skillInstallAbsent())
        try {
          const removed = await install.remove({ tier: USER_SKILL_TIER, name: request.payload.name })
          return ok(request, { name: removed.name, directory: removed.directory, visible: removed.visible })
        } catch (error: unknown) {
          return err(request, skillRefusal(error, 'removal'))
        }
      },

      async installed(request) {
        const install = ctx.get('skillInstall')
        if (install === undefined) return err(request, skillInstallAbsent())
        try {
          const listing = await install.list({ tier: USER_SKILL_TIER })
          return ok(request, {
            directory: listing.directory,
            entries: listing.entries.map(entry => ({
              entry: entry.entry,
              ...entry.name === undefined ? {} : { name: entry.name },
              ...entry.description === undefined ? {} : { description: entry.description },
              loadable: entry.loadable,
              issues: entry.issues.map(issue => ({
                code: issue.code,
                message: issue.message,
                ...issue.line === undefined ? {} : { line: issue.line },
              })),
            })),
          })
        } catch (error: unknown) {
          return err(request, skillRefusal(error, 'listing'))
        }
      },
    },

    settings: {
      describe(request) {
        const settings = ctx.get('settings')
        if (settings === undefined) return Promise.resolve(err(request, settingsAbsent()))
        return Promise.resolve(ok(request, {
          writable: settings.writable,
          hasDocument: settings.documentPath !== undefined,
          namespaces: settings.describe({ redactSecrets: true }).map(namespaceView),
        }))
      },
      async openDocument(request, signal) {
        const settings = ctx.get('settings')
        if (settings === undefined) return err(request, settingsAbsent())
        if (isAborted(signal)) {
          return err(request, {
            code: 'cancelled',
            message: 'settings document open was aborted',
            details: {},
          })
        }
        let path: string | undefined
        try {
          path = await settings.prepareDocument()
        } catch (error: unknown) {
          if (isAborted(signal)) {
            return err(request, {
              code: 'cancelled',
              message: 'settings document preparation was aborted',
              details: {},
            })
          }
          return err(request, {
            code: 'internal',
            message: `settings document preparation failed: ${error instanceof Error ? error.message : String(error)}`,
            details: {},
          })
        }
        if (path === undefined) {
          return err(request, {
            code: 'internal',
            message: 'settings provider has no local document to open',
            details: {},
          })
        }
        if (isAborted(signal)) {
          return err(request, {
            code: 'cancelled',
            message: 'settings document open was aborted',
            details: {},
          })
        }
        return openTextFile(request, path, signal)
      },
      update: request => settingsWrite(request, request.payload.ns, 'update', request.payload.patch, request.payload.expectedRevision),
      replace: request => settingsWrite(request, request.payload.ns, 'replace', request.payload.section, request.payload.expectedRevision),
      mutate: request => settingsWrite(request, request.payload.ns, 'mutate', request.payload.ops, request.payload.expectedRevision),
    },

    credentials: {
      async describe(request) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const entries = await Promise.all(request.payload.refs.map(async (ref) => {
          const info = await credentials.describe(credentialRef(ref))
          const view: CredentialView = {
            configured: info.configured,
            ...info.source === undefined ? {} : { source: info.source },
            writable: info.writable,
          }
          return [ref, view] as const
        }))
        return ok(request, { credentials: Object.fromEntries(entries) })
      },

      async set(request) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const { ref, value } = request.payload
        try {
          await credentials.set(credentialRef(ref), value)
        } catch (error: unknown) {
          return err(request, {
            code: 'credential-rejected',
            message: error instanceof Error ? error.message : String(error),
            details: { ref },
          })
        }
        return ok(request, {})
      },

      async unset(request) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const { ref } = request.payload
        try {
          await credentials.unset(credentialRef(ref))
        } catch (error: unknown) {
          return err(request, {
            code: 'credential-rejected',
            message: error instanceof Error ? error.message : String(error),
            details: { ref },
          })
        }
        return ok(request, {})
      },
    },

    llm: {
      async providers(request) {
        const store = ctx.get('llmProviders')
        // A record another replica wrote becomes visible on the next listing
        // instead of at the next restart.
        await store?.refresh()
        const stored = new Map((store?.snapshot() ?? []).map(record => [record.id, record]))
        const registered = ctx.llm.listProviders()
        const active = new Set(registered.map(provider => provider.id))
        const directory = ctx.llm.listConfigurableProviders()
        const declared = new Set(directory.map(entry => entry.provider))
        // Where a route is defined is half of what an administrator needs: a
        // stored record overrides the configuration tier of the same id, so a
        // surface that shows only names cannot say which one is in force.
        const provenance = (provider: string): { source?: 'registry' | 'config'; apiKeyConfigured?: boolean } => {
          const record = stored.get(provider)
          return {
            ...store === undefined ? {} : { source: record === undefined ? 'config' as const : 'registry' as const },
            ...record?.apiKey === undefined ? {} : { apiKeyConfigured: true },
          }
        }
        const views: ConfigurableProviderView[] = directory.map(entry => ({
          provider: entry.provider,
          displayName: entry.displayName,
          settingsNs: entry.settingsNs,
          settingsPath: [...entry.settingsPath],
          active: active.has(entry.provider),
          ...entry.declared === undefined ? {} : { declared: entry.declared },
          ...provenance(entry.provider),
        }))
        // Routes registered without a directory declaration still appear —
        // they exist and serve models — just with no settings address. No
        // adapter claimed them, so nothing can say whether they are shipped.
        for (const provider of registered) {
          if (declared.has(provider.id)) continue
          views.push({
            provider: provider.id,
            displayName: provider.name,
            settingsNs: '',
            settingsPath: [],
            active: true,
            ...provenance(provider.id),
          })
        }
        return ok(request, { providers: views })
      },

      async managedProviders(request) {
        const store = ctx.get('llmProviders')
        // A record another replica wrote becomes visible on the next read: the
        // edit form must show what is stored now, not what this process loaded.
        await store?.refresh()
        const views: ManagedProviderRowView[] = (store?.snapshot() ?? []).map(record => ({
          ...managedProviderView(record),
          ...record.updatedBy === undefined ? {} : { updatedBy: record.updatedBy },
        }))
        return ok(request, { providers: views })
      },

      async models(request) {
        return ok(request, await buildModelCatalog(ctx))
      },

      async discoverModels(request, signal) {
        const { settingsNs, provider, baseURL, api, apiKey } = request.payload
        try {
          const models = await ctx.llm.discoverModels(settingsNs, {
            ...provider === undefined ? {} : { provider },
            ...baseURL === undefined ? {} : { baseURL },
            ...api === undefined ? {} : { api },
            ...apiKey === undefined ? {} : { apiKey },
            ...signal === undefined ? {} : { signal },
          })
          return ok(request, { models })
        } catch (error: unknown) {
          // Every failure here is the user's next move, not a transport fault:
          // a wrong endpoint, a rejected key, or a protocol with no listing all
          // end at the same place — fill the models in by hand. The details
          // repeat only what the caller already sent, never the credential.
          return err(request, {
            code: 'model-discovery-failed',
            message: error instanceof Error ? error.message : String(error),
            details: { settingsNs, ...baseURL === undefined ? {} : { baseURL } },
          })
        }
      },

      async addProvider(request) {
        const store = ctx.get('llmProviders')
        if (store === undefined) return err(request, noProviderRegistryError())
        try {
          // Validated before it can reach the storage medium: a mistyped route
          // is refused here rather than stored and then silently unroutable. The
          // routing consumer re-resolves its route set on the write, so the next
          // request reaches the new endpoint without a restart.
          const record = assertProviderRecord({
            id: request.payload.provider,
            displayName: request.payload.displayName,
            api: request.payload.api,
            baseURL: request.payload.baseURL,
            models: request.payload.models,
            enabled: request.payload.enabled ?? true,
            updatedAt: new Date().toISOString(),
            ...request.payload.apiKey === undefined ? {} : { apiKey: request.payload.apiKey },
          })
          await store.upsert(record)
          return ok(request, { provider: managedProviderView(record) })
        }
        catch (error: unknown) {
          return err(request, {
            code: 'provider-record-invalid',
            message: error instanceof Error ? error.message : String(error),
            details: { provider: request.payload.provider },
          })
        }
      },

      async updateProvider(request) {
        const store = ctx.get('llmProviders')
        if (store === undefined) return err(request, noProviderRegistryError())
        const { provider } = request.payload
        const existing = store.snapshot().find(record => record.id === provider)
        if (existing === undefined) {
          return err(request, {
            code: 'provider-not-found',
            message: 'provider "' + provider + '" is not stored for this tenant',
            details: { provider },
          })
        }
        // Omitted fields keep their stored value; a null key clears the credential.
        const apiKey = request.payload.apiKey === null
          ? undefined
          : request.payload.apiKey ?? existing.apiKey
        try {
          const record = assertProviderRecord({
            id: existing.id,
            displayName: request.payload.displayName ?? existing.displayName,
            api: request.payload.api ?? existing.api,
            baseURL: request.payload.baseURL ?? existing.baseURL,
            models: request.payload.models ?? existing.models,
            enabled: request.payload.enabled ?? existing.enabled,
            updatedAt: new Date().toISOString(),
            ...apiKey === undefined ? {} : { apiKey },
            ...existing.updatedBy === undefined ? {} : { updatedBy: existing.updatedBy },
          })
          await store.upsert(record)
          return ok(request, { provider: managedProviderView(record) })
        }
        catch (error: unknown) {
          return err(request, {
            code: 'provider-record-invalid',
            message: error instanceof Error ? error.message : String(error),
            details: { provider },
          })
        }
      },

      async removeProvider(request) {
        const store = ctx.get('llmProviders')
        if (store === undefined) return err(request, noProviderRegistryError())
        // Removing a route the registry never held is not an error: the caller
        // asked for it to be gone, and it is. The configuration tier below is
        // untouched, so a configured route of the same id starts serving again.
        await store.remove(request.payload.provider)
        return ok(request, {})
      },
    },

    // External MCP servers: two registers over one medium. The system methods an
    // administrator's surface calls; the `My` methods read the ambient (tenant,
    // user) scope, so no payload can name a user it is not.
    mcp: {
      async systemServers(request) {
        const store = ctx.get('mcpServers')
        // No registry mounted: an empty register, not a failure. A surface must be
        // able to render "nothing configured" before anything is configured.
        if (store === undefined) return ok(request, { servers: [], revision: 0 })
        return ok(request, mcpRegistrySnapshot(store.system(), store.revision()))
      },

      async saveServer(request) {
        const store = ctx.get('mcpServers')
        if (store === undefined) return err(request, noMcpRegistryError())
        try {
          await store.upsertSystem(mcpWriteRow(store, 'system', request.payload), expectedRevisionOf(request.payload))
          return ok(request, mcpRegistrySnapshot(store.system(), store.revision()))
        } catch (error: unknown) {
          return err(request, mcpWriteError(error, request.payload.serverName))
        }
      },

      async removeServer(request) {
        const store = ctx.get('mcpServers')
        if (store === undefined) return err(request, noMcpRegistryError())
        try {
          await store.removeSystem(request.payload.serverName, expectedRevisionOf(request.payload))
          return ok(request, mcpRegistrySnapshot(store.system(), store.revision()))
        } catch (error: unknown) {
          return err(request, mcpWriteError(error, request.payload.serverName))
        }
      },

      async myServers(request) {
        const store = ctx.get('mcpServers')
        if (store === undefined) return ok(request, { servers: [], system: [], revision: 0 })
        const userId = ambientUserId()
        if (userId === undefined) return err(request, userScopeRequiredError())
        return ok(request, {
          servers: store.user(userId).map(row => mcpServerView(row, 'user', userId)),
          // The system rows are part of what this caller receives, so a user
          // surface shows them read-only rather than pretending they do not exist.
          system: store.system().map(row => mcpServerView(row, 'system')),
          revision: store.revision(),
        })
      },

      async saveMyServer(request) {
        const store = ctx.get('mcpServers')
        if (store === undefined) return err(request, noMcpRegistryError())
        const userId = ambientUserId()
        if (userId === undefined) return err(request, userScopeRequiredError())
        try {
          await store.upsertUser(userId, mcpWriteRow(store, 'user', request.payload, userId))
          return ok(request, mcpRegistrySnapshot(store.user(userId), store.revision(), 'user', userId))
        } catch (error: unknown) {
          return err(request, mcpWriteError(error, request.payload.serverName))
        }
      },

      async removeMyServer(request) {
        const store = ctx.get('mcpServers')
        if (store === undefined) return err(request, noMcpRegistryError())
        const userId = ambientUserId()
        if (userId === undefined) return err(request, userScopeRequiredError())
        try {
          await store.removeUser(userId, request.payload.serverName)
          return ok(request, mcpRegistrySnapshot(store.user(userId), store.revision(), 'user', userId))
        } catch (error: unknown) {
          return err(request, mcpWriteError(error, request.payload.serverName))
        }
      },

      async effectiveServers(request) {
        const store = ctx.get('mcpServers')
        if (store === undefined) return ok(request, { servers: [] })
        const userId = ambientUserId()
        // Disabled rows are listed with `mounted: false`: a surface showing "what
        // would I get" must be able to explain the row that is missing. `state`
        // carries the observed outcome, which disagrees with `mounted` exactly
        // when the row is enabled but its endpoint refused the host.
        const servers: McpEffectiveServerView[] = [
          ...store.system().map(row => mcpEffectiveView(store, row, 'system')),
          ...userId === undefined ? [] : store.user(userId).map(row => mcpEffectiveView(store, row, 'user', userId)),
        ]
        return ok(request, { servers })
      },

      async testConnection(request) {
        // One method for both surfaces: the payload is the form (url + headers) or a
        // saved row by name. Naming a row lets a list re-test it without the caller
        // ever holding the credential again — the host replays the stored headers.
        const store = ctx.get('mcpServers')
        const userId = ambientUserId()
        const saved = [
          ...userId === undefined ? [] : store?.user(userId) ?? [],
          ...store?.system() ?? [],
        ]
        try {
          return ok(request, await mcpProbe(
            resolveMcpProbeTarget(request.payload, saved),
            store?.allowPrivateHosts ?? true,
          ))
        } catch (error: unknown) {
          return err(request, mcpProbeError(error, request.payload.serverName))
        }
      },
    },

    events: {
      mux(_request, signal) {
        // The carrier's ownership predicate, when one is entered: frames of
        // sessions this principal may not see are dropped before queuing, so
        // a multi-principal host never serializes a frame only to discard it.
        const visibility = currentSessionVisibility()
        const queue = new FrameQueue<RpcRequest<MuxFrame>>(() => {
          ctx.logger.warn(new Error(`events.mux subscriber fell ${String(MAX_BUFFERED_FRAMES)} frames behind; closing its stream so it resubscribes from a fresh baseline`))
        }, visibility)
        muxQueues.add(queue)
        for (const session of ctx.sessions.list()) {
          subscribeSession(queue, session)
        }
        for (const pending of pendingQuestions.values()) {
          queue.pushVisible({
            rpcId: pending.rpcId,
            payload: {
              type: 'question/requested', sessionId: pending.sessionId,
              questions: pending.questions,
            },
          }, String(pending.sessionId))
        }
        // Refresh recovery: still-pending approval questions replay with their
        // stable rpcId so a reconnecting client can still answer them.
        for (const pending of pendingApprovals.values()) {
          queue.pushVisible(requestedFrame(pending), String(pending.sessionId))
        }
        // Queue snapshot baseline (pendingQuestions precedent): frames replayed
        // in arrival order per session; a reconnecting client rebuilds its
        // queue view from these alone.
        for (const session of ctx.sessions.list()) {
          const agent = ctx.agents.get(session.id)
          if (agent?.session === session && agent.inbox.hasPending) {
            queue.pushVisible(frame({ type: 'session/queue', sessionId: session.id, items: queueItems(agent) }), String(session.id))
          }
        }
        // Background-task baseline. `ctx.agents.get` is the non-resuming read:
        // a session with no live Agent owns no tasks, so it correctly sees only
        // the unowned ones, and listing never revives a cold session. An empty
        // set sends nothing — absence is how the client reads "no tasks".
        const jobs = ctx.get('jobs')
        if (jobs !== undefined) {
          for (const session of ctx.sessions.list()) {
            const views = jobViews(jobs.list(ctx.agents.get(session.id)))
            if (views.length > 0) {
              queue.pushVisible(frame({ type: 'session/jobs', sessionId: session.id, jobs: views }), String(session.id))
            }
          }
        }
        const disposers = [
          ctx.on('session/event', (session: Session, event: SessionEvent) => {
            // Visibility before derivation: an event no subscriber may see
            // costs no presenter work, and a visible one is derived once for
            // every subscription through the shared envelope cache.
            if (!queue.accepts(String(session.id))) return
            queue.push(liveEventEnvelope(session, event))
          }),
          ctx.on('session/created', (session: Session) => {
            subscribeSession(queue, session)
            // The subscribe frame clears the client's task mirror, and a
            // session born after the stream opened missed the baseline loop.
            // Unowned tasks are visible to it from birth, so without this it
            // would show none until the next registry change.
            const views = jobs === undefined ? [] : jobViews(jobs.list(ctx.agents.get(session.id)))
            if (views.length > 0) {
              queue.pushVisible(frame({ type: 'session/jobs', sessionId: session.id, jobs: views }), String(session.id))
            }
          }),
          ...jobs === undefined ? [] : [jobs.onJobsChanged((owner) => {
            if (owner !== undefined) {
              // The exact owner instance the fence compares against, so the
              // push stays correct even while that Agent's scope is tearing
              // down and a lookup by id would already miss.
              queue.pushVisible(frame({ type: 'session/jobs', sessionId: owner.id, jobs: jobViews(jobs.list(owner)) }), String(owner.id))
              return
            }
            // An unowned task is visible to every caller, so every subscribed
            // session's set changed with it.
            for (const session of ctx.sessions.list()) {
              queue.pushVisible(frame({
                type: 'session/jobs',
                sessionId: session.id,
                jobs: jobViews(jobs.list(ctx.agents.get(session.id))),
              }), String(session.id))
            }
          })],
        ]
        // Cross-replica delivery: the remote event bus (Redis Stream) feeds events
        // produced by other replicas. A session this replica produces locally is
        // skipped here — the session/event listener above already delivers it.
        const remote = defaults.remoteSessionEvents
          ?? ctx.get(REMOTE_EVENTS_SERVICE as never) as RemoteSessionEventSource | undefined
        if (remote !== undefined) {
          disposers.push(remote.onEvents((batch: RemoteSessionEventBatch) => {
            if (ctx.sessions.get(batch.sessionId) !== undefined) return
            if (!queue.accepts(String(batch.sessionId))) return
            for (const event of batch.events) {
              queue.push(remoteEventEnvelope(batch, event))
            }
          }))
        }
        return queue.iterate(signal, () => {
          muxQueues.delete(queue)
          for (const dispose of disposers) dispose()
        })
      },

      host(_request, signal) {
        const visibility = currentSessionVisibility()
        const queue = new FrameQueue<RpcRequest<HostFrame>>(() => {
          ctx.logger.warn(new Error(`events.host subscriber fell ${String(MAX_BUFFERED_FRAMES)} frames behind; closing its stream so it resubscribes from a fresh baseline`))
        }, visibility)
        const committedWorkspaces = ctx.workspaceRegistry.list()
        const committedWorkspaceIds = new Set(
          committedWorkspaces.map(workspace => String(workspace.id)),
        )
        let committedWorkspaceOrder = committedWorkspaces.map(workspace => workspace.id)
        // Frame-dedup baseline, same posture as committedWorkspaceIds: the
        // stream opens against the current set; workspace.list re-baselines
        // reconnecting clients, so only later changes need frames.
        let archivedSessionIds = ctx.workspaceRegistry.archivedSessionIds
        const disposers = [
          ctx.on('session/created', (session: Session) => {
            queue.pushVisible(frame({
              type: 'host/session-added',
              sessionId: session.id,
              // Derived at frame time like summarize(); a just-created session
              // has run no turn yet, so this is constantly true in practice.
              blank: sessionBlank(session),
              // Including cwd lets the client group the new session without refreshing the list.
              ...sessionListFields(session.header, session.events),
            }), String(session.id))
          }),
          ctx.on('session/disposed', (session: Session) => {
            queue.pushVisible(frame({ type: 'host/session-removed', sessionId: session.id }), String(session.id))
          }),
          ctx.on('agent/status', ({ agent, status }: { agent: Agent; status: AgentStatus }) => {
            queue.pushVisible(frame({ type: 'host/session-status', sessionId: agent.id, running: status === 'running' }), String(agent.id))
          }),
          ctx.on('agent/error', ({ agent, error }: { agent: Agent; error: unknown }) => {
            queue.pushVisible(frame({ type: 'host/agent-error', sessionId: agent.id, message: errorChain(error) }), String(agent.id))
          }),
          ctx.on('domain/changed', (change) => {
            if (change.domain !== 'workspace') return
            if (change.table === '') {
              if (change.operation !== 'put') return
              const state = workspaceDomainState.parse(change.value)
              const orderChanged = state.workspaceIds.length === committedWorkspaceOrder.length
                && state.workspaceIds.every(workspaceId => committedWorkspaceIds.has(String(workspaceId)))
                && state.workspaceIds.some((workspaceId, index) => workspaceId !== committedWorkspaceOrder[index])
              for (const workspaceId of state.workspaceIds) {
                if (committedWorkspaceIds.has(workspaceId)) continue
                const workspace = ctx.workspaceRegistry.get(workspaceId)
                if (workspace === undefined) {
                  throw new Error(`committed workspace registry references missing workspace "${workspaceId}"`)
                }
                committedWorkspaceIds.add(workspaceId)
                queue.push(frame({ type: 'host/workspace-changed', workspace: workspaceView(workspace) }))
              }
              committedWorkspaceOrder = [...state.workspaceIds]
              if (orderChanged) {
                queue.push(frame({
                  type: 'host/workspace-order-changed',
                  workspaceIds: [...state.workspaceIds],
                }))
              }
              if (state.archivedSessionIds.length !== archivedSessionIds.length
                || state.archivedSessionIds.some((id, index) => id !== archivedSessionIds[index])) {
                archivedSessionIds = state.archivedSessionIds
                // The archive snapshot is scoped to this subscription's principal:
                // another principal's archived ids are not its facts to show.
                const scoped = visibility === undefined
                  ? [...state.archivedSessionIds]
                  : state.archivedSessionIds.filter(id => visibility(String(id)))
                queue.push(frame({
                  type: 'host/archived-sessions-changed',
                  archivedSessionIds: scoped,
                }))
              }
              return
            }
            if (change.table !== 'workspaces') return
            if (change.operation === 'deleted') {
              if (!committedWorkspaceIds.delete(change.key)) return
              queue.push(frame({
                type: 'host/workspace-removed',
                workspaceId: change.key as WorkspaceId,
              }))
              return
            }
            if (!committedWorkspaceIds.has(change.key)) return
            // Existing-entity table writes are complete attach/touch commits.
            // A new entity's first put waits for the global registry write above.
            queue.push(frame({
              type: 'host/workspace-changed',
              workspace: changedWorkspaceView(change.key, change.value),
            }))
          }),
          // Allowlisted host events ride one verbatim wrapper frame each. The
          // allowlist is api-remotes', and `ctx.remote.$on` is the consumer
          // face; nothing here projects, redacts, or renames.
          ...API_REMOTE_FORWARDED_EVENTS.map(name => ctx.on(
            name,
            // The allowlist's shape assertion proves each name is a real,
            // non-scoped, void-returning event, so the rest-parameter handler
            // satisfies every member of the union `on` accepts here;
            // assertJsonArgs proves the payload is JSON-safe before it queues.
            ((...args: unknown[]) => {
              queue.push(frame({
                type: 'host/remote-event',
                event: name,
                args: assertJsonArgs(name, args),
              }))
            }),
          )),
        ]
        return queue.iterate(signal, () => { for (const dispose of disposers) dispose() })
      },
    },

    downloads: {
      async sessionLog(request, signal) {
        // Clean error path first: missing services answer 500 and a missing
        // root artifact 404 before any zip byte is produced. The root content
        // read here is reused as the first zip entry, so nothing is read twice.
        const deps = sessionLogExportDeps(ctx)
        if (deps.sessionQuery === undefined || deps.sessionPersistence === undefined || deps.attachments === undefined) {
          return new Response(
            'session log export is unavailable: missing session-query, session-persistence, or attachments service',
            { status: 500 },
          )
        }
        if (!deps.sessionPersistence.supportsRawArtifacts) {
          return new Response(
            'session log export is unavailable: the persistence backend does not expose per-session raw artifacts',
            { status: 501 },
          )
        }
        const ready: SessionLogExportReady = {
          sessionQuery: deps.sessionQuery,
          sessionPersistence: deps.sessionPersistence,
          attachments: deps.attachments,
          sessions: deps.sessions,
        }
        let root: SessionRawArtifact | undefined
        try {
          await flushLiveSessionLog(deps, request.sessionId, signal)
          root = await deps.sessionPersistence.readRaw(request.sessionId, signal)
          signal.throwIfAborted()
        } catch {
          signal.throwIfAborted()
          // Root preparation failure: answer 500 without echoing the error,
          // which may carry absolute host paths into the browser error bar.
          return new Response('session log export failed to prepare the stored artifact', { status: 500 })
        }
        if (root === undefined) {
          return new Response('session not found', { status: 404 })
        }
        return new Response(
          streamSessionLogZip(
            ready,
            root,
            request.sessionId,
            request.includeDescendants === true,
            sessionExportCompressionLevel,
            signal,
          ),
          {
            headers: {
              'content-type': 'application/zip',
              'content-disposition': `attachment; filename="${sessionLogZipFilename(request.sessionId)}"`,
            },
          },
        )
      },
    },

    respond(message: ClientResponse): Promise<RpcReceipt> {
      // Route by the echoed rpcId (the wire correlation): approvals first,
      // then questions — the two registries share one id space of UUIDs.
      const approval = pendingApprovals.get(message.rpcId)
      if (approval !== undefined) {
        if (!message.result.ok) return Promise.resolve({ accepted: false, reason: 'bad-response' })
        const parsed = approvalResponsePayloadSchema.safeParse(message.result.value)
        // The payload's audit correlation must match the entry the rpcId routed
        // to — a mismatched answer is malformed, not merely late.
        if (!parsed.success || parsed.data.approvalId !== approval.approvalId || parsed.data.sessionId !== approval.sessionId) {
          return Promise.resolve({ accepted: false, reason: 'bad-response' })
        }
        approval.resolve(parsed.data.outcome)
        return Promise.resolve({ accepted: true })
      }
      const pending = pendingQuestions.get(message.rpcId)
      if (pending === undefined) return Promise.resolve({ accepted: false, reason: 'not-pending' })
      if (!message.result.ok) {
        if (message.result.error.code !== 'cancelled') {
          return Promise.resolve({ accepted: false, reason: 'bad-response' })
        }
        claimQuestion(pending, 'cancelled')
        pending.reject(new UserQuestionError(
          'the user cancelled ask_user_question', 'ASK_CANCELLED'))
        return Promise.resolve({ accepted: true })
      }
      const parsed = questionResponsePayloadSchema.safeParse(message.result.value)
      if (!parsed.success) {
        return Promise.resolve({ accepted: false, reason: 'bad-response' })
      }
      const payload: QuestionResponsePayload = {
        sessionId: parsed.data.sessionId,
        answer: {
          answers: parsed.data.answer.answers.map(answer => ({
            id: answer.id,
            selected: answer.selected,
            ...(answer.custom === undefined ? {} : { custom: answer.custom }),
          })),
        },
      }
      if (!matchesQuestions(payload, pending)) {
        return Promise.resolve({ accepted: false, reason: 'bad-response' })
      }
      claimQuestion(pending, 'answered')
      pending.resolve(payload.answer)
      return Promise.resolve({ accepted: true })
    },
  }
}
