/**
 * The two model-facing tools of `dsh-notes-context`.
 *
 * - `context_notes` — read, replace, or clear the persistent notebook.
 * - `context_history` — read the ACTIVE session's raw transcript back by stable
 *   sequence range, including the compaction/rollover boundaries in it.
 *
 * Registration is an effect: `registerTools` is called from the plugin's `apply`
 * and Cordis removes both tools when the fiber disposes. Nothing here mutates
 * module-level state, and every tunable comes from {@link Config}.
 *
 * @module dsh-notes-context/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageSource } from '@deepseek-ai/dsh-llm/message'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { NOTEBOOK_TOOL_DESCRIPTION } from './brief.ts'
import type { Config } from './config.ts'
import {
  CONTEXT_NOTES_TOOL_NAME,
  NotebookTooLargeError,
  latestNotebook,
  markNotebookWriteRejected,
  writeNotebook,
} from './notebook.ts'
import { NOTEBOOK_SOURCE_KIND, REMINDER_SOURCE_KIND } from './inject.ts'
import { readSessionSnapshot } from './session-read.ts'

/**
 * Model-facing name of the notebook tool.
 *
 * Re-exported from `notebook.ts` rather than declared here: the log-recovery arm
 * there has to recognize this tool's `tool/call` events, so the name is part of
 * the storage contract.
 */
export const CONTEXT_NOTES_TOOL = CONTEXT_NOTES_TOOL_NAME

/** Model-facing name of the raw-history tool. */
export const CONTEXT_HISTORY_TOOL = 'context_history'

/**
 * Event-type prefix for the log events a compaction transaction emits. Matched
 * by prefix rather than against a closed union on purpose: this package does not
 * declare the `compaction/*` session events (they belong to
 * `@deepseek-ai/dsh-compaction`), so switching on those literals would be a
 * non-exhaustive comparison against `SessionEventMap` from here.
 */
const BOUNDARY_EVENT_PREFIX = 'compaction/'

/**
 * Whether one log event marks a rollover/compaction boundary.
 *
 * Two shapes count, because the boundary is visible on two different surfaces:
 *
 * 1. The `compaction/*` transaction events, from the raw log.
 * 2. The REPLACEMENT `user/message` the backend publishes as the boundary's
 *    model-visible record — recognized by its `compact-checkpoint` source using
 *    the backend-independent predicate `isCompactCheckpointSource`
 *    (`@deepseek-ai/dsh-compaction`, `lib/types/checkpoint.d.ts:37`, runtime at
 *    `lib/index.js:128-130`). Checking the source rather than the event type is
 *    what makes this work for every backend, and it is the shape this plugin's
 *    own notebook has to survive.
 *
 * @param event - one session log entry.
 * @returns whether the event is a rollover/compaction boundary.
 */
function isBoundaryEvent(event: SessionEvent): boolean {
  if (event.type.startsWith(BOUNDARY_EVENT_PREFIX)) return true
  if (event.type !== 'user/message') return false
  const data: unknown = event.data
  if (!isRecord(data)) return false
  const source = data['source']
  return isRecord(source) && isCompactCheckpointSource(source as MessageSource)
}

/** Whether a value is a non-null object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Resolve the live session a tool call runs against.
 *
 * A tool with no active agent (for example an out-of-band protocol invocation)
 * has no session to read or write, so this fails loudly rather than inventing
 * one.
 *
 * @param agent - `exec.agent`, present when the agent loop dispatched the call.
 * @returns the live session.
 * @throws {Error} when the call has no agent or no session.
 */
function requireSession(agent: Agent | undefined): Session {
  if (agent === undefined) throw new Error('this tool requires an active agent session')
  return agent.session
}

/**
 * Truncate a summary to the configured character cap.
 *
 * @param text - the raw summary text.
 * @param cfg - resolved configuration supplying the cap and marker.
 * @returns the possibly-truncated summary.
 */
function truncateSummary(text: string, cfg: Config): string {
  // Read once per operation: a live settings write between two reads of the same
  // field would otherwise produce a summary truncated by one cap and suffixed by
  // another configuration's marker.
  const cap = cfg.historySummaryMaxChars.get()
  if (text.length <= cap) return text
  return text.slice(0, cap) + cfg.summaryTruncationMarker.get()
}

/**
 * Extract the readable text of a message-shaped payload.
 *
 * @param message - candidate message record.
 * @returns the concatenated text blocks, or `undefined` when none are present.
 */
function messageText(message: Record<string, unknown>): string | undefined {
  const content = message['content']
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block['type'] !== 'text') continue
    const text = block['text']
    if (typeof text === 'string') parts.push(text)
  }
  return parts.length === 0 ? undefined : parts.join('\n')
}

/**
 * The full, untruncated account of one log event.
 *
 * This is what a search matches against, so a phrase past the summary cap is
 * still findable; a matching entry is rendered as a snippet around the hit
 * rather than as the head of the body.
 *
 * @param event - one session log entry.
 * @returns the body text, never truncated.
 */
function fullEventText(event: SessionEvent): string {
  const data: unknown = event.data
  if (!isRecord(data)) return ''
  switch (event.type) {
    // A `user/message` event carries the message itself; every other
    // message-shaped event wraps it in `message` (`dsh-session`
    // `lib/types/types.d.ts:300-389`). Rendering the wrapper for a
    // `tool/result` used to yield an empty body, which made tool output
    // invisible to both a range read and a search.
    case 'user/message':
      return messageText(data) ?? ''
    case 'system/message':
    case 'tool/result':
    case 'assistant/message':
      return wrappedMessageText(data) ?? ''
    case 'developer/message':
      return `turn ${String(data['turn'])} step ${String(data['step'])} ${wrappedMessageText(data) ?? ''}`
    case 'tool/call':
      return `${String(data['name'])} ${JSON.stringify(data['arguments'] ?? null)}`
    default:
      return JSON.stringify(data)
  }
}

/**
 * Extract the text of an event whose payload wraps its message in `message`.
 *
 * @param data - the event payload.
 * @returns the concatenated text blocks, or `undefined` when there are none.
 */
function wrappedMessageText(data: Record<string, unknown>): string | undefined {
  const message = data['message']
  return isRecord(message) ? messageText(message) : undefined
}

/** Which events a read or search may return. */
export type HistoryScope = 'all' | 'user' | 'assistant' | 'tool_call' | 'tool_result'

/** The values {@link HistoryScope} accepts, in the order the tool advertises them. */
const HISTORY_SCOPES = [
  'all',
  'user',
  'assistant',
  'tool_call',
  'tool_result',
] as const satisfies readonly HistoryScope[]

/** How {@link CONTEXT_HISTORY_TOOL} renders a selected event. */
export type HistoryView = 'summary' | 'text' | 'raw'

/** The values {@link HistoryView} accepts, in the order the tool advertises them. */
const HISTORY_VIEWS = ['summary', 'text', 'raw'] as const satisfies readonly HistoryView[]

/** Longest accepted search pattern, in characters. */
const MAX_QUERY_CHARS = 200

/** Characters of context kept on each side of a snippet hit. */
const SNIPPET_CONTEXT_CHARS = 60

/** Hits rendered inside one entry's snippet before it stops widening. */
const SNIPPET_MAX_WINDOWS = 3

/**
 * The scope one event belongs to.
 *
 * The plugin's own notebook and reminder messages are user-shaped but are not
 * user input: they are excluded from `user` so "what did the user say" cannot
 * match the model's own notes, and stay reachable through `all`.
 *
 * @param event - one session log entry.
 * @returns its scope, or `other` for events no scope names.
 */
function scopeOfEvent(event: SessionEvent): Exclude<HistoryScope, 'all'> | 'other' {
  switch (event.type) {
    case 'tool/call':
      return 'tool_call'
    case 'tool/result':
      return 'tool_result'
    case 'assistant/message':
      return 'assistant'
    case 'user/message': {
      const data: unknown = event.data
      const source = isRecord(data) && isRecord(data['source']) ? data['source'] : undefined
      const kind = source === undefined ? undefined : source['kind']
      if (kind === NOTEBOOK_SOURCE_KIND || kind === REMINDER_SOURCE_KIND) return 'other'
      return 'user'
    }
    default:
      return 'other'
  }
}

/**
 * The event's data as the lossless JSON transport text (the `raw` view).
 *
 * This is `event.data` only: the event envelope (`seq`, `type`, `time`, ...)
 * is represented by the rendered line header and is deliberately not repeated.
 *
 * @param event - one session log entry.
 * @returns the JSON text, or an empty string when JSON cannot represent it.
 */
function rawEventText(event: SessionEvent): string {
  const json = JSON.stringify(event.data)
  return json === undefined ? '' : json
}

/**
 * The body text one `view` renders for an event.
 *
 * `text` and `raw` are complete (no character cap). `summary` is the compact
 * index view: its normal form cuts at `historySummaryMaxChars`, and when a
 * search is active it renders the hit snippet instead so a match past that cap
 * stays visible.
 *
 * @param event - one selected event.
 * @param view - the projection to render.
 * @param matcher - the active search matcher, if any.
 * @param cfg - resolved configuration supplying the summary cap and marker.
 * @returns the rendered body for this event.
 */
function bodyFor(event: SessionEvent, view: HistoryView, matcher: RegExp | undefined, cfg: Config): string {
  if (view === 'raw') return rawEventText(event)
  const text = fullEventText(event)
  if (view === 'text') return text
  return matcher === undefined ? truncateSummary(text, cfg) : (snippetFor(text, matcher) ?? truncateSummary(text, cfg))
}

/**
 * Build the matcher for one search.
 *
 * Literal text only, escaped into a regular expression so `matchAll` can report
 * positions. A model-authored pattern is NOT compiled as written: this runs
 * synchronously over every event body, including tool output that untrusted
 * content controls, and a backtracking pattern like `(a+)+$` takes minutes on a
 * few dozen characters — one call would hang the host with no way to cancel it.
 *
 * @param query - the text to find, as the model wrote it.
 * @param caseSensitive - whether matching is case-sensitive.
 * @returns a global regex usable with `matchAll` and `search`.
 * @throws when the query is too long to be a search term.
 */
function buildMatcher(query: string, caseSensitive: boolean): RegExp {
  if (query.length > MAX_QUERY_CHARS) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: query must be at most ${String(MAX_QUERY_CHARS)} characters`)
  }
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi')
}

/**
 * Render the windows around the first few hits in one body.
 *
 * A match past the summary cap would otherwise be invisible: the model would see
 * an entry reported as a hit and a summary that does not contain the phrase. The
 * windows carry the hit itself, bounded by {@link SNIPPET_MAX_WINDOWS} so one
 * chatty entry cannot consume the whole byte budget.
 *
 * @param text - the body the matcher was tested against.
 * @param matcher - a global regex, as {@link buildMatcher} returns.
 * @returns the snippet, or `undefined` when nothing matched.
 */
function snippetFor(text: string, matcher: RegExp): string | undefined {
  const parts: string[] = []
  for (const match of text.matchAll(matcher)) {
    const index = match.index ?? 0
    const start = Math.max(0, index - SNIPPET_CONTEXT_CHARS)
    const end = Math.min(text.length, index + match[0].length + SNIPPET_CONTEXT_CHARS)
    parts.push(`${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`)
    if (parts.length >= SNIPPET_MAX_WINDOWS) break
  }
  return parts.length === 0 ? undefined : parts.join(' … ')
}

/** One read or search request against the session log. */
export interface HistoryReadOptions {
  /** Inclusive lower bound; defaults to the start of the log. */
  readonly from?: number
  /** Inclusive upper bound; defaults to the newest event. */
  readonly to?: number
  /**
   * How to render each selected event: `summary` (default; compact index form),
   * `text` (the complete extracted transcript text), or `raw` (the complete
   * event data as JSON). `text` and `raw` are never shortened.
   */
  readonly view?: HistoryView
  /**
   * UTF-8 byte offset into the complete rendered result text. Defaults to 0.
   * Pass a previous result's `nextOffset` here to continue reading.
   */
  readonly offset?: number
  /** Literal text to filter events by; omitted or empty means no filter. */
  readonly query?: string
  /** Match case-sensitively. Defaults to false. */
  readonly caseSensitive?: boolean
  /** Restrict which events may be returned. Defaults to `all`. */
  readonly scope?: HistoryScope
}

/** One UTF-8 byte page of the rendered history result. */
export interface HistoryPage {
  /** Page text delivered to the model: page header + exactly this byte slice. */
  readonly text: string
  /** UTF-8 byte offset of this page's slice in the complete rendered result. */
  readonly offset: number
  /** Total UTF-8 bytes in the complete rendered result. */
  readonly totalBytes: number
  /** Offset to pass on the next call; absent when this page reaches the end. */
  readonly nextOffset?: number
  /** Total events in the session log, before filtering. */
  readonly total: number
  /** Events selected by range, scope and query filtering. */
  readonly matched: number
  /** The projection this call rendered. */
  readonly view: HistoryView
}

/** One UTF-8 byte slice and the exclusive byte offset where it ends. */
interface Utf8Window {
  readonly text: string
  readonly end: number
}

/** Whether a byte is a UTF-8 continuation byte (`10xxxxxx`). */
function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

/**
 * Cut at most `maxBytes` of UTF-8 content out of `bytes` at byte `start`.
 *
 * `start` must be a character boundary (every `nextOffset` this module returns
 * is); the end is moved back to the nearest boundary when a cut would split a
 * multi-byte character. A budget too small for the first character still takes
 * that whole character so a call can never fail to make progress.
 *
 * @param bytes - the complete rendered result, encoded as UTF-8.
 * @param start - byte offset at which the page starts.
 * @param maxBytes - page budget in UTF-8 bytes.
 * @returns the decoded slice and its exclusive end offset.
 */
function utf8Window(bytes: Buffer, start: number, maxBytes: number): Utf8Window {
  if (start > bytes.length) {
    throw new Error(
      `${CONTEXT_HISTORY_TOOL}: offset (${String(start)}) exceeds the rendered result (${String(bytes.length)} bytes)`,
    )
  }
  if (start > 0 && start < bytes.length && isContinuation(bytes[start])) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: offset (${String(start)}) must fall on a UTF-8 character boundary`)
  }
  let end = Math.min(bytes.length, start + maxBytes)
  while (end > start && end < bytes.length && isContinuation(bytes[end])) end -= 1
  if (end === start && start < bytes.length) {
    end = start + 1
    while (end < bytes.length && isContinuation(bytes[end])) end += 1
  }
  return { text: bytes.toString('utf8', start, end), end }
}

/**
 * Render the selected events in full, then return one UTF-8 byte page of that
 * complete text.
 *
 * Selection is every event in the inclusive `from`/`to` range that passes the
 * `scope` and literal `query` filters, in ascending `seq` order. There is no
 * entry-count ceiling: all selected events are rendered into one canonical
 * result — `summary` view caps each entry at `historySummaryMaxChars` (and
 * uses hit snippets when `query` is active), while `text` and `raw` render
 * complete bodies — and then the result is sliced at `offset` by the UTF-8
 * byte budget ({@link Config.maxHistoryBytes}). The page header is not part of
 * the offset domain and is not counted against the budget.
 *
 * Because the slice cuts a string rather than a list of entries, a page may
 * begin or end inside a line, an entry, or a JSON token. Concatenating pages
 * with the same options reproduces the complete rendered result exactly.
 *
 * @param session - the live session to read.
 * @param options - range, projection, paging offset, search pattern and scope.
 * @param cfg - resolved configuration supplying the page and summary limits.
 * @param signal - caller-owned cancellation.
 * @returns one page and the metadata needed to continue from it.
 */
export async function readHistory(
  session: Session,
  options: HistoryReadOptions,
  cfg: Config,
  signal: AbortSignal,
): Promise<HistoryPage> {
  const events = await readSessionSnapshot(session)
  const total = events.length
  const lower = options.from ?? 0
  const upper = options.to ?? total - 1
  if (lower > upper) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: from (${String(lower)}) must not exceed to (${String(upper)})`)
  }
  const view = options.view ?? 'summary'
  if (!HISTORY_VIEWS.includes(view)) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: view must be one of ${HISTORY_VIEWS.join(', ')}`)
  }
  const scope = options.scope ?? 'all'
  if (!HISTORY_SCOPES.includes(scope)) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: scope must be one of ${HISTORY_SCOPES.join(', ')}`)
  }
  const offset = options.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: offset must be a non-negative integer`)
  }
  // An empty query is a caller saying "no filter", not a pattern that matches
  // every position.
  const query = options.query === undefined || options.query.length === 0 ? undefined : options.query
  const matcher = query === undefined ? undefined : buildMatcher(query, options.caseSensitive === true)

  const selected: SessionEvent[] = []
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq < lower || seq > upper) continue
    if (scope !== 'all' && scopeOfEvent(event) !== scope) continue
    // `search` ignores `lastIndex`, unlike `test` on a global regex. Matching
    // always runs on the complete extracted text, whatever the view.
    if (matcher !== undefined && fullEventText(event).search(matcher) < 0) continue
    selected.push(event)
  }

  const blocks: string[] = []
  for (const event of selected) {
    if (signal.aborted) throw new Error(`${CONTEXT_HISTORY_TOOL} was cancelled`)
    const seq = Number(event.seq)
    const boundary = isBoundaryEvent(event) ? ` ${cfg.historyBoundaryMarker.get()}` : ''
    blocks.push(`#${String(seq)} ${event.type}${boundary}\n${bodyFor(event, view, matcher, cfg)}`)
  }
  const complete = blocks.join('\n\n')
  const bytes = Buffer.from(complete, 'utf8')
  const totalBytes = bytes.length
  const budget = Math.max(1, Math.floor(cfg.maxHistoryBytes.get()))
  const window = utf8Window(bytes, offset, budget)
  const nextOffset = window.end < totalBytes ? window.end : undefined

  const queryShown = query === undefined ? '' : query.length > 60 ? `${query.slice(0, 60)}…` : query
  const queryPart =
    query === undefined
      ? ''
      : ` · ${String(selected.length)} matches for "${queryShown}"${scope === 'all' ? '' : ` in ${scope}`}`
  const nextPart = nextOffset === undefined ? '' : ` · next offset ${String(nextOffset)}`
  const header = `session ${String(session.id)} · view ${view} · ${String(selected.length)} of ${String(total)} events${queryPart} · bytes [${String(offset)}, ${String(window.end)}) of ${String(totalBytes)}${nextPart}\n\n`
  return {
    text: header + window.text,
    offset,
    totalBytes,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    total,
    matched: selected.length,
    view,
  }
}

/**
 * Register both tools when the feature is enabled.
 *
 * Call this from `apply`. When `cfg.enabled.get()` is false NEITHER tool is registered,
 * so a disabled plugin leaves the model's tool catalog untouched.
 *
 * @param ctx - plugin context; registration goes through `ctx.tools`.
 * @param cfg - resolved configuration.
 * @returns true when the tools were registered, false when disabled.
 */
export function registerTools(ctx: Context, cfg: Config): boolean {
  if (!cfg.enabled.get()) return false

  ctx.tools.register(
    defineTool({
      name: CONTEXT_NOTES_TOOL,
      description: NOTEBOOK_TOOL_DESCRIPTION,
      parameters: {
        text: {
          type: 'string',
          description:
            'Complete replacement notebook text. Omit to read the notebook; pass an empty string to clear it.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            present: { type: 'boolean', required: true },
            visible: { type: 'boolean', required: true },
            materialized: { type: 'boolean', required: true },
            revisionTrusted: { type: 'boolean', required: true },
            text: { type: 'string', required: true },
            bytes: { type: 'integer', required: true },
            maxBytes: { type: 'integer', required: true },
            revision: { type: 'integer' },
          },
        },
        /**
         * Renders the notebook text WITHOUT the untrusted-record wrapper.
         *
         * That is deliberate and safe: this is a tool RESULT, which the model
         * reads as the answer to its own call, not as an instruction. The
         * wrapper's job is to frame the copy that arrives later as an apparent
         * user turn, and that copy — the deferred `user/message` — carries it
         * (see `writeNotebook`). Keeping this render unwrapped is also what lets
         * a read → edit → write cycle be idempotent, because the model gets back
         * exactly the text it stored.
         */
        render: (_args, value) => {
          const remaining = Math.max(0, value.maxBytes - value.bytes)
          if (!value.present) {
            return [
              {
                type: 'text',
                text: `No notebook exists yet. Call ${CONTEXT_NOTES_TOOL} with text to create one (limit ${value.maxBytes} bytes).`,
              },
            ]
          }
          return [
            {
              type: 'text',
              text: [
                `Notebook revision ${String(value.revision ?? 0)} — ${String(value.bytes)}/${String(value.maxBytes)} bytes (${String(remaining)} remaining).`,
                value.visible
                  ? 'This revision is currently in your context.'
                  : value.materialized
                    ? 'NOTE: this revision was dropped from your visible context by a rollover; the text below is read from the log and is authoritative.'
                    : 'This revision has no message of its own in the conversation. It is written into the checkpoint at the next rollover, and this read is the authoritative copy.',
                '',
                value.text,
              ].join('\n'),
            },
          ]
        },
      },
      /**
       * Reads may overlap; a write must not. Revision allocation is a
       * read-then-write (`(latestNotebook(session)?.revision ?? 0) + 1` in
       * `writeNotebook`), so two parallel writes would allocate the SAME
       * revision number and break the `context_notes` read, which is revision-keyed. Only a call
       * with no `text` — a pure read — is parallel-safe.
       */
      isConcurrencySafe: (args) => args.text === undefined,
      async execute(args, exec) {
        const session = requireSession(exec.agent)
        // Read live, not at registration: registration is a mount-time effect,
        // but the switch itself is a volatile field, so a settings write that
        // flips it must take effect on the NEXT call rather than at the next
        // app start. The tools stay in the model's catalog until unmount, so
        // this guard — not the registration gate — is what a live `false`
        // actually enforces.
        if (!cfg.enabled.get()) throw new Error(`${CONTEXT_NOTES_TOOL} is disabled by configuration`)
        // One read per call: the byte bound actually enforced and the bound
        // reported back to the model must be the same number, even if a live
        // settings write lands mid-call.
        const maxNotebookBytes = cfg.maxNotebookBytes.get()
        if (exec.signal.aborted) throw new Error(`${CONTEXT_NOTES_TOOL} was cancelled`)
        if (args.text !== undefined) {
          // Validated, revision-allocated, and recorded in the per-session
          // registry — but NOT appended and NOT delivered. The notebook does not
          // need a model-visible copy of its own: the call's `tool/call` argument
          // already carries the text durably, the next rollover projects the
          // notebook into its checkpoint, and `context_notes` reads it back on
          // demand. Re-delivering it as a `user/message` would put the same text
          // in the conversation a second time for no new information.
          let written
          try {
            written = await writeNotebook(session, args.text, { maxNotebookBytes })
          } catch (error) {
            // The rejected text is already in the log as this call's `tool/call`
            // argument, so tell the store not to resurrect it on recovery.
            if (error instanceof NotebookTooLargeError) markNotebookWriteRejected(session, args.text)
            throw error
          }
          return {
            present: written.text.length > 0,
            visible: false,
            materialized: false,
            revisionTrusted: true,
            text: written.text,
            bytes: written.bytes,
            maxBytes: maxNotebookBytes,
            revision: written.revision,
          }
        }
        const revision = await latestNotebook(session)
        if (revision === undefined) {
          return {
            present: false,
            visible: false,
            materialized: false,
            revisionTrusted: true,
            text: '',
            bytes: 0,
            maxBytes: maxNotebookBytes,
          }
        }
        const present = revision.text.length > 0
        return {
          present,
          visible: present && revision.visible,
          materialized: revision.materialized,
          revisionTrusted: revision.revisionTrusted,
          text: revision.text,
          bytes: revision.bytes,
          maxBytes: maxNotebookBytes,
          revision: revision.revision,
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: CONTEXT_HISTORY_TOOL,
      description:
        "Read or search this session's transcript in the event log, including events no longer visible in the model's context. Results carry stable `seq` ids and mark rollover/compaction boundaries. Use this when a summary, notebook entry, or your own recollection is not enough to recover what was actually said.",
      parameters: {
        from: { type: 'integer', description: 'Inclusive starting seq. Defaults to the start of the log.' },
        to: { type: 'integer', description: 'Inclusive ending seq. Defaults to the newest event.' },
        view: {
          type: 'string',
          enum: [...HISTORY_VIEWS],
          description:
            'What to render: `summary` (default) is a compact per-event index — a truncated summary, or a hit snippet when `query` is set; `text` is the complete extracted transcript; `raw` is the complete event data as JSON. `text` and `raw` are not truncated.',
        },
        offset: {
          type: 'integer',
          description:
            "UTF-8 byte offset into the complete rendered result; default 0. A page's text is a one-line header plus the slice at this offset; the header is not part of the offset range. Pass the previous result's `nextOffset` here with the same arguments to continue; concatenating the slice bodies recovers the complete result.",
        },
        query: {
          type: 'string',
          description:
            'Literal text to filter events by, matched against the full extracted transcript text. Omit or pass an empty string to read the range.',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Match `query` case-sensitively. Default false.',
        },
        scope: {
          type: 'string',
          enum: [...HISTORY_SCOPES],
          description:
            'Restrict results to one kind of event: `user` (what the user said), `assistant` (what you said), `tool_call` (tool invocations and their arguments), `tool_result` (tool output), or `all`. Default `all`. Your own notebook and reminder messages are not `user` events viewable here — read them with context_notes.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', required: true },
            offset: { type: 'integer', required: true },
            totalBytes: { type: 'integer', required: true },
            nextOffset: { type: 'integer' },
            total: { type: 'integer', required: true },
            matched: { type: 'integer', required: true },
            view: { type: 'string', enum: [...HISTORY_VIEWS], required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      isConcurrencySafe: () => true,
      async execute(args, run) {
        const session = requireSession(run.agent)
        if (!cfg.enabled.get()) throw new Error(`${CONTEXT_HISTORY_TOOL} is disabled by configuration`)
        if (args.from !== undefined && args.to !== undefined && args.from > args.to) {
          throw new Error(`context_history: from (${String(args.from)}) must not exceed to (${String(args.to)})`)
        }
        return await readHistory(
          session,
          {
            ...(args.from === undefined ? {} : { from: args.from }),
            ...(args.to === undefined ? {} : { to: args.to }),
            ...(args.view === undefined ? {} : { view: args.view }),
            ...(args.offset === undefined ? {} : { offset: args.offset }),
            ...(args.query === undefined ? {} : { query: args.query }),
            ...(args.caseSensitive === undefined ? {} : { caseSensitive: args.caseSensitive }),
            ...(args.scope === undefined ? {} : { scope: args.scope }),
          },
          cfg,
          run.signal,
        )
      },
    }),
  )

  return true
}

export { NotebookTooLargeError, NOTEBOOK_SOURCE_KIND }
