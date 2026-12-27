/**
 * Model-facing tools: `context_notes` reads/writes the session notebook, and
 * `context_history` pages or searches the session log, marking compaction
 * boundaries.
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

/** Re-exported from `notebook.ts`, where the log-recovery path also matches this name. */
export const CONTEXT_NOTES_TOOL = CONTEXT_NOTES_TOOL_NAME

export const CONTEXT_HISTORY_TOOL = 'context_history'

/** Matched by prefix: `compaction/*` events are declared by `dsh-compaction`, not this package. */
const BOUNDARY_EVENT_PREFIX = 'compaction/'

/** A boundary is either a `compaction/*` event or the backend's replacement `user/message` checkpoint. */
function isBoundaryEvent(event: SessionEvent): boolean {
  if (event.type.startsWith(BOUNDARY_EVENT_PREFIX)) return true
  if (event.type !== 'user/message') return false
  const data: unknown = event.data
  if (!isRecord(data)) return false
  const source = data['source']
  return isRecord(source) && isCompactCheckpointSource(source as MessageSource)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The session an agent-dispatched call runs against; fails loudly when there is none. */
function requireSession(agent: Agent | undefined): Session {
  if (agent === undefined) throw new Error('this tool requires an active agent session')
  return agent.session
}

function truncateSummary(text: string, cfg: Config): string {
  // Read each setting once so a live edit cannot mix one cap with another marker.
  const cap = cfg.historySummaryMaxChars.get()
  if (text.length <= cap) return text
  return text.slice(0, cap) + cfg.summaryTruncationMarker.get()
}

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

/** The full, untruncated text of an event; search matches against this. */
function fullEventText(event: SessionEvent): string {
  const data: unknown = event.data
  if (!isRecord(data)) return ''
  switch (event.type) {
    // Only `user/message` carries the message directly; the others wrap it in `message`.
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

function wrappedMessageText(data: Record<string, unknown>): string | undefined {
  const message = data['message']
  return isRecord(message) ? messageText(message) : undefined
}

/** Which events a read or search may return. */
export type HistoryScope = 'all' | 'user' | 'assistant' | 'tool_call' | 'tool_result'

const HISTORY_SCOPES = [
  'all',
  'user',
  'assistant',
  'tool_call',
  'tool_result',
] as const satisfies readonly HistoryScope[]

/** How {@link CONTEXT_HISTORY_TOOL} renders a selected event. */
export type HistoryView = 'summary' | 'text' | 'raw'

const HISTORY_VIEWS = ['summary', 'text', 'raw'] as const satisfies readonly HistoryView[]

/** Longest accepted search query. */
const MAX_QUERY_CHARS = 200

/** Context kept on each side of a snippet hit. */
const SNIPPET_CONTEXT_CHARS = 60

/** Hits rendered per entry snippet before it stops widening. */
const SNIPPET_MAX_WINDOWS = 3

/** Notebook and reminder messages are user-shaped but excluded from the `user` scope. */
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

/** Raw view is `event.data` only; the rendered line header carries the envelope. */
function rawEventText(event: SessionEvent): string {
  const json = JSON.stringify(event.data)
  return json === undefined ? '' : json
}

/** `text` and `raw` are complete; `summary` truncates unless a search hit has a snippet. */
function bodyFor(event: SessionEvent, view: HistoryView, matcher: RegExp | undefined, cfg: Config): string {
  if (view === 'raw') return rawEventText(event)
  const text = fullEventText(event)
  if (view === 'text') return text
  return matcher === undefined ? truncateSummary(text, cfg) : (snippetFor(text, matcher) ?? truncateSummary(text, cfg))
}

/**
 * Query text is always escaped and length-capped: model-authored regex syntax
 * could backtrack over untrusted event bodies and hang the host.
 */
function buildMatcher(query: string, caseSensitive: boolean): RegExp {
  if (query.length > MAX_QUERY_CHARS) {
    throw new Error(`${CONTEXT_HISTORY_TOOL}: query must be at most ${String(MAX_QUERY_CHARS)} characters`)
  }
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi')
}

/** Windows around the first hits keep a match past the summary cap visible. */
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
  readonly from?: number
  readonly to?: number
  /** `summary` (compact index, default), `text` (complete transcript), or `raw` (event data JSON). */
  readonly view?: HistoryView
  /** UTF-8 byte offset into the rendered result; pass the previous `nextOffset` to continue. */
  readonly offset?: number
  /** Literal text filter; omitted or empty means no filter. */
  readonly query?: string
  readonly caseSensitive?: boolean
  readonly scope?: HistoryScope
}

/** One UTF-8 byte page of the rendered history result. */
export interface HistoryPage {
  /** Header plus exactly this byte slice. */
  readonly text: string
  /** Offset of this slice in the complete rendered result. */
  readonly offset: number
  /** UTF-8 byte length of the complete rendered result. */
  readonly totalBytes: number
  /** Offset for the next call; absent at the end. */
  readonly nextOffset?: number
  /** Events in the session log, before filtering. */
  readonly total: number
  /** Events selected by range, scope, and query. */
  readonly matched: number
  readonly view: HistoryView
}

interface Utf8Window {
  readonly text: string
  readonly end: number
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

/**
 * `start` must be a character boundary; the end backs up to one when a cut would
 * split a multi-byte character. Always takes at least one character so paging
 * can never fail to make progress.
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
 * Render the selected events (inclusive seq range, scope, literal query), then
 * return one UTF-8 byte page of the complete result. Pages concatenate back
 * exactly; the header is outside the offset domain and the byte budget.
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
  // An empty query means no filter.
  const query = options.query === undefined || options.query.length === 0 ? undefined : options.query
  const matcher = query === undefined ? undefined : buildMatcher(query, options.caseSensitive === true)

  const selected: SessionEvent[] = []
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq < lower || seq > upper) continue
    if (scope !== 'all' && scopeOfEvent(event) !== scope) continue
    // `search` ignores `lastIndex`, unlike `test` on a global regex.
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

/** Register both tools when enabled; returns `false` when switched off. */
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
         * Tool results stay unwrapped: the deferred message copy carries the
         * untrusted wrapper, and the read → edit → write cycle stays idempotent.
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
       * Only reads are parallel-safe: writes allocate revisions read-then-write,
       * so concurrent writes could claim the same revision.
       */
      isConcurrencySafe: (args) => args.text === undefined,
      async execute(args, exec) {
        const session = requireSession(exec.agent)
        // Read live: settings can flip `enabled` after mount while the tools
        // stay in the model's catalog until unmount.
        if (!cfg.enabled.get()) throw new Error(`${CONTEXT_NOTES_TOOL} is disabled by configuration`)
        // Snapshot once so the enforced and reported byte bounds agree.
        const maxNotebookBytes = cfg.maxNotebookBytes.get()
        if (exec.signal.aborted) throw new Error(`${CONTEXT_NOTES_TOOL} was cancelled`)
        if (args.text !== undefined) {
          // Record only: the call's `tool/call` already stores the text durably,
          // the next rollover projects it, and context_notes reads it back.
          let written
          try {
            written = await writeNotebook(session, args.text, { maxNotebookBytes })
          } catch (error) {
            // The rejected text is already in the log as this call's argument.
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
