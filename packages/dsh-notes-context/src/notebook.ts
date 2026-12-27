/**
 * Persistent notebook store, projected from the session log and fronted by a
 * per-session registry. Revisions are `user/message`s with a plugin-owned source
 * kind, never a new event type: out-of-repo event types are refused by
 * persistence and would make the session unresumable. A write appends nothing
 * itself (a message between a tool call and its result is rejected by providers);
 * the durable record is the `tool/call` argument plus the `tool/result` account.
 */
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { NOTEBOOK_SOURCE_KIND, notebookBlock, unwrapNotebookBlock } from './inject.ts'
import { readSessionSnapshot } from './session-read.ts'

/** Tool name shared with log recovery; re-exported by `tools.ts`. */
export const CONTEXT_NOTES_TOOL_NAME = 'context_notes'

// Byte bounds use UTF-8 bytes, never `String.length`.
const encoder = new TextEncoder()

export function notebookBytes(text: string): number {
  return encoder.encode(text).byteLength
}

export class NotebookTooLargeError extends Error {
  readonly bytes: number
  readonly limit: number

  constructor(bytes: number, limit: number) {
    super(`notebook is ${bytes} bytes which exceeds the configured maxNotebookBytes of ${limit}`)
    this.name = 'NotebookTooLargeError'
    this.bytes = bytes
    this.limit = limit
  }
}

/**
 * Authoritative notebook state. `materialized` means a message exists in the log;
 * `visible` means that message is on the model-visible surface right now.
 */
export interface NotebookState {
  readonly text: string
  readonly revision: number
  readonly bytes: number
  readonly seq: SessionSeq | undefined
  readonly visible: boolean
  readonly materialized: boolean
  /** Registry copy of a write made in this process, not a log-recovered revision. */
  readonly pending: boolean
  /** False when only a `tool/call` request was recovered and the revision is an estimate. */
  readonly revisionTrusted: boolean
}

interface NotebookRecord {
  readonly id: string
  readonly text: string
  readonly revision: number
  readonly bytes: number
}

interface SessionNotebookState {
  /** Bumped by {@link writeNotebook}; a write changes the answer without moving log or surface. */
  version: number
  pending: NotebookRecord | undefined
  /** Rejected text still in the log as a `tool/call` argument; recovery must not resurrect it. */
  revisionTombstone: string | undefined
  memo: { key: string; value: NotebookState | undefined } | undefined
}

const states = new WeakMap<Session, SessionNotebookState>()

function stateOf(session: Session): SessionNotebookState {
  let state = states.get(session)
  if (state === undefined) {
    state = { version: 0, pending: undefined, revisionTombstone: undefined, memo: undefined }
    states.set(session, state)
  }
  return state
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordFromMessage(data: Record<string, unknown>): NotebookRecord | undefined {
  const source = data['source']
  if (!isRecord(source) || source['kind'] !== NOTEBOOK_SOURCE_KIND) return undefined
  const revision = source['revision']
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
  const id = data['id']
  if (typeof id !== 'string' || id === '') return undefined
  const content = data['content']
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const block: unknown = content[0]
  if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') return undefined
  const text = unwrapNotebookBlock(block['text'])
  return { id, text, revision, bytes: notebookBytes(text) }
}

function recordFromEvent(event: SessionEvent): NotebookRecord | undefined {
  if (event.type !== 'user/message') return undefined
  const data: unknown = event.data
  return isRecord(data) ? recordFromMessage(data) : undefined
}

/** Failed result's call id; pairing stops a rejected write's call text being resurrected. */
function rejectedCallId(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/result') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const message = data['message']
  if (!isRecord(message)) return undefined
  if (message['isError'] !== true) return undefined
  const callId = message['toolCallId']
  return typeof callId === 'string' ? callId : undefined
}

function resultCallId(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/result') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const message = data['message']
  if (!isRecord(message)) return undefined
  const callId = message['toolCallId']
  return typeof callId === 'string' ? callId : undefined
}

function callIdOf(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/call') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const callId = data['callId']
  return typeof callId === 'string' ? callId : undefined
}

interface LogRecord extends NotebookRecord {
  readonly seq: SessionSeq
  readonly materialized: boolean
  readonly revisionTrusted: boolean
}

const INBOX_TARGETS = ['next-turn', 'next-step'] as const

function inboxAt(events: readonly SessionEvent[], event: SessionEvent): UserMessage[] {
  const state: Record<(typeof INBOX_TARGETS)[number], UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  for (let index = 0; index < events.length; index += 1) {
    const candidate = events[index]
    if (candidate === undefined) break
    if (Number(candidate.seq) > Number(event.seq)) break
    if (candidate.type !== 'agent/inbox/spliced') continue
    const splice: unknown = candidate.data
    if (!isRecord(splice)) continue
    const target = splice['target']
    if (target !== 'next-turn' && target !== 'next-step') continue
    const start = splice['start']
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) continue
    const inserted = splice['inserted']
    if (!Array.isArray(inserted)) continue
    const messages: UserMessage[] = []
    for (const message of inserted) {
      if (isRecord(message) && typeof message['id'] === 'string') messages.push(message as unknown as UserMessage)
    }
    const removedCount = typeof splice['removedCount'] === 'number' ? splice['removedCount'] : 0
    state[target].splice(start, removedCount, ...messages)
  }
  return [...state['next-turn'], ...state['next-step']]
}

/**
 * Scan the raw log newest-to-oldest for the newest notebook revision: delivered
 * message, pending splice, or call/result pair (failed writes never count). The
 * raw log survives rollover; shadowing is reported through `visible`.
 */
function scanLog(events: readonly SessionEvent[]): LogRecord | undefined {
  let authoritative: LogRecord | undefined
  /** Newest revision account; counts only once its call is `context_notes`. */
  let accepted: { revision: number; seq: SessionSeq; callId: string | undefined; validated: boolean } | undefined
  let requested: { text: string; seq: SessionSeq; callId: string | undefined } | undefined
  /** Failed calls, whose arguments describe a refused write. */
  const rejected = new Set<string>()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) {
      throw new Error(`notes-context cannot read seq ${String(index)} below the current Session length`)
    }
    const delivered = recordFromEvent(event)
    if (delivered !== undefined) {
      authoritative ??= { ...delivered, seq: event.seq, materialized: true, revisionTrusted: true }
      continue
    }
    if (event.type === 'agent/inbox/spliced') {
      const pending = inboxAt(events, event)
      for (const message of pending) {
        const data: unknown = message
        if (!isRecord(data)) continue
        const source = data['source']
        if (!isRecord(source) || source['kind'] !== NOTEBOOK_SOURCE_KIND) continue
        const record = recordFromMessage(data)
        if (record === undefined) continue
        authoritative ??= { ...record, seq: event.seq, materialized: false, revisionTrusted: true }
        break
      }
      continue
    }
    const failed = rejectedCallId(event)
    if (failed !== undefined) rejected.add(failed)
    if (accepted === undefined) {
      const revision = revisionFromToolResult(event)
      if (revision !== undefined) accepted = { revision, seq: event.seq, callId: resultCallId(event), validated: false }
    }
    if (event.type === 'tool/call') {
      const callId = callIdOf(event)
      // The owning call appears later in this backward scan.
      if (accepted !== undefined && !accepted.validated && callId !== undefined && callId === accepted.callId) {
        const data: unknown = event.data
        const name = isRecord(data) ? data['name'] : undefined
        if (name === CONTEXT_NOTES_TOOL_NAME) accepted.validated = true
        else accepted = undefined
      }
      if (requested === undefined) {
        if (callId !== undefined && rejected.has(callId)) continue
        const text = recordFromToolCall(event)
        if (text !== undefined) requested = { text, seq: event.seq, callId }
      }
    }
  }

  // Precedence: delivered message, pending splice, validated result (trusted
  // revision), then call request (text, untrusted revision; failed calls skipped).
  if (authoritative !== undefined) return authoritative
  if (requested === undefined) return undefined
  if (accepted !== undefined && !accepted.validated) accepted = undefined
  const base = {
    id: '',
    text: requested.text,
    bytes: notebookBytes(requested.text),
    seq: requested.seq,
    materialized: false,
  }
  if (accepted !== undefined && accepted.callId === requested.callId) {
    return { ...base, revision: accepted.revision, revisionTrusted: true }
  }
  // Only the text is durable: use an estimated successor revision, flagged untrusted.
  return { ...base, revision: (accepted?.revision ?? 0) + 1, revisionTrusted: false }
}

/**
 * Newest authoritative revision for allocation: ignores call requests and
 * unvalidated result accounts, which could inflate or invent a revision.
 */
function trustedRevision(session: Session, events: readonly SessionEvent[]): number {
  let log = 0
  const accounts: { revision: number; callId: string | undefined }[] = []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) break
    const delivered = recordFromEvent(event)
    if (delivered !== undefined) {
      log = Math.max(log, delivered.revision)
      break
    }
    if (event.type === 'agent/inbox/spliced') {
      let found = 0
      for (const message of inboxAt(events, event)) {
        const data: unknown = message
        if (!isRecord(data)) continue
        const source = data['source']
        if (!isRecord(source) || source['kind'] !== NOTEBOOK_SOURCE_KIND) continue
        const record = recordFromMessage(data)
        if (record !== undefined) found = Math.max(found, record.revision)
      }
      if (found > 0) {
        log = Math.max(log, found)
        break
      }
    }
    const account = revisionFromToolResult(event)
    if (account !== undefined) accounts.push({ revision: account, callId: resultCallId(event) })
    if (event.type === 'tool/call') {
      const callId = callIdOf(event)
      const data: unknown = event.data
      if (callId !== undefined && isRecord(data) && data['name'] === CONTEXT_NOTES_TOOL_NAME) {
        const known = accounts.find((candidate) => candidate.callId === callId)
        if (known !== undefined) {
          log = Math.max(log, known.revision)
          break
        }
      }
    }
  }
  return Math.max(log, stateOf(session).pending?.revision ?? 0)
}

/** Recovery contract with `tools.ts`: the em dash needs no following space. */
const REVISION_ACCOUNT = /Notebook revision (\d+) —/

/** Authoritative even when the write's deferred message never arrived. */
function revisionFromToolResult(event: SessionEvent): number | undefined {
  if (event.type !== 'tool/result') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const message = data['message']
  if (!isRecord(message)) return undefined
  const content = message['content']
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') continue
    const match = REVISION_ACCOUNT.exec(block['text'])
    const digits = match?.[1]
    if (digits === undefined) continue
    const revision = Number(digits)
    if (Number.isSafeInteger(revision) && revision >= 1) return revision
  }
  return undefined
}

/** Text a call asked to write; logged before `execute`, so it survives a crash mid-write. */
function recordFromToolCall(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/call') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  if (data['name'] !== CONTEXT_NOTES_TOOL_NAME) return undefined
  const raw = data['arguments']
  if (typeof raw !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return undefined
    const text = parsed['text']
    return typeof text === 'string' ? text : undefined
  } catch {
    return undefined
  }
}

/** Memo key must cover log growth, surface generation, and process-local writes. */
function notebookMemoKey(session: Session, state: SessionNotebookState): string {
  return `${String(session.seq)}:${String(session.surface.contentGeneration)}:${String(state.version)}`
}

/**
 * Newest revision and surface state. The registry wins until the log catches up;
 * a shadowed newest revision is still returned rather than an older visible one.
 */
export async function latestNotebook(session: Session): Promise<NotebookState | undefined> {
  const state = stateOf(session)
  const before = notebookMemoKey(session, state)
  const memo = state.memo
  if (memo !== undefined && memo.key === before) return memo.value
  const events = await readSessionSnapshot(session)
  // Retry if state moved during the await instead of memoizing a stale value.
  const after = notebookMemoKey(session, state)
  if (after !== before) return await latestNotebook(session)
  const hit = state.memo
  if (hit !== undefined && hit.key === after) return hit.value
  const value = resolveNotebook(session, state, events)
  state.memo = { key: after, value }
  return value
}

function resolveNotebook(
  session: Session,
  state: SessionNotebookState,
  events: readonly SessionEvent[],
): NotebookState | undefined {
  const newest = scanLog(events)
  const pending = state.pending
  if (pending !== undefined) {
    if (newest !== undefined && newest.id === pending.id) {
      state.pending = undefined
    } else if (newest !== undefined && newest.revisionTrusted && newest.revision >= pending.revision) {
      state.pending = undefined
    } else if (newest !== undefined && !newest.revisionTrusted) {
      state.pending = undefined
    } else {
      return {
        text: pending.text,
        revision: pending.revision,
        bytes: pending.bytes,
        seq: undefined,
        visible: false,
        materialized: false,
        pending: true,
        revisionTrusted: true,
      }
    }
  }
  if (newest === undefined) return undefined
  if (state.revisionTombstone !== undefined && newest.text === state.revisionTombstone) {
    // Do not resurrect the only recoverable write; this process rejected it.
    return undefined
  }
  return {
    text: newest.text,
    revision: newest.revision,
    bytes: newest.bytes,
    seq: newest.seq,
    visible: newest.materialized && new Set<number>(session.surface.nodes).has(newest.seq),
    materialized: newest.materialized,
    pending: false,
    revisionTrusted: newest.revisionTrusted,
  }
}

export interface WriteNotebookOptions {
  readonly maxNotebookBytes: number
}

export interface PendingNotebook {
  readonly text: string
  readonly revision: number
  readonly bytes: number
  readonly message: UserMessage
}

/** Tombstone a rejected write so recovery does not resurrect it from the log's `tool/call`. */
export function markNotebookWriteRejected(session: Session, text: string): void {
  const state = stateOf(session)
  state.revisionTombstone = text
  state.version += 1
}

/**
 * Validate, allocate and record a write without appending to the session; the
 * byte bound is checked before any state change.
 */
export async function writeNotebook(
  session: Session,
  text: string,
  options: WriteNotebookOptions,
): Promise<PendingNotebook> {
  const bytes = notebookBytes(text)
  if (bytes > options.maxNotebookBytes) throw new NotebookTooLargeError(bytes, options.maxNotebookBytes)
  const state = stateOf(session)
  for (;;) {
    // Commit only if log, surface and pending write stayed unchanged across the await.
    const before = notebookMemoKey(session, state)
    const events = await readSessionSnapshot(session)
    if (notebookMemoKey(session, state) !== before) continue
    const revision = trustedRevision(session, events) + 1
    const message: UserMessage = createUserMessage({
      // Wrap at storage so the deferred copy cannot masquerade as a user instruction.
      content: [{ type: 'text', text: notebookBlock(text) }],
      source: { kind: NOTEBOOK_SOURCE_KIND, revision },
    })
    state.pending = { id: String(message.id), text, revision, bytes }
    if (state.revisionTombstone === text) state.revisionTombstone = undefined
    state.version += 1
    return { text, revision, bytes, message }
  }
}

export async function latestNotebookSeq(session: Session): Promise<SessionSeq | undefined> {
  return (await latestNotebook(session))?.seq
}
