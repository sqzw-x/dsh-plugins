/**
 * The persistent notebook store: a plugin-owned projection over the session
 * log, fronted by a per-session registry of the newest revision.
 *
 * ## Why the notebook is not its own session event type
 *
 * The obvious design — declare `'notes-context/notebook'` in the merge-extensible
 * `SessionEventMap` — is **not usable by an out-of-repo plugin** in this build,
 * and it fails in a way that destroys the session rather than degrading:
 *
 * - `Session.append` structurally cannot set the envelope's `ignorable` marker.
 *   It builds the event as `{ type, seq, time, data, ...surfaceMetadata }` where
 *   `surfaceMetadata` is assembled from `surfaceOp` / `sourceEventSeqs` only
 *   (`dsh-session/lib/index.js:1441-1465`; `SurfaceIntent` is declared at
 *   `dsh-session/lib/types/types.d.ts:467-475`). Verified empirically: passing
 *   `{ ignorable: true }` as the third argument is silently swallowed.
 * - `KNOWN_SESSION_EVENT_TYPES` is a generated catalog of in-repo event types
 *   (`dsh-session/lib/types/known-event-types.js`), so an external plugin's type
 *   is never in it.
 * - The persistence read path therefore REFUSES the whole log:
 *   `if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable !== true) throw ...`
 *   (`dsh-session-persistence/lib/index.js:182-184`). Verified by calling
 *   `validateStoredEvents` on a real appended event — it throws
 *   `SessionFormatUnsupportedError`, making the session unresumable.
 *
 * So a notebook revision is written as a **`user/message`** — a type the harness
 * already knows — carrying a plugin-owned `MessageSourceMap` kind. That kind is
 * a pure type-level merge (no runtime persistence consequence), and message
 * source admission deliberately preserves unknown kinds: it requires only a
 * non-empty `kind` string (`dsh-session/lib/index.js:1202`), and the format layer
 * rejects only a missing/non-string `kind` or the retired literal `'plugin'`
 * (`dsh-session-format-v3-to-v4/lib/index.js:124-127`).
 *
 * ## Why a write appends nothing, and why a registry exists
 *
 * A notebook write produces no conversation event of its own.
 *
 * Appending one from inside `execute` is illegal: `executeToolCalls` appends
 * results only after a whole group settles (`dsh-agent-loop/lib/index.js:506-533`),
 * so the surface would read `assistant(tool-call) → notebook → tool(result)` and a
 * provider rejects that with HTTP 400 `invalid_request_error`. The ordering the
 * loop does allow is `exec.deferContext(message)`
 * (`dsh-tools/lib/types/index.d.ts:306-312`), drained after the result is appended
 * (`:570-573`) — but that still delivers a second copy of text the model has just
 * written, and every step boundary would carry it. This plugin does not use it.
 *
 * The durable record of a write is the call itself: the `tool/call` event carries
 * the whole text as its argument, and the `tool/result` records the revision that
 * was accepted. A rollover projects the notebook into its checkpoint from
 * whichever of those the log offers, and `context_notes` reads the newest revision
 * back whole at any time. Because a rejected write is still in the log as a
 * request, the scan pairs each request with its result: a failed result voids the
 * request with the same call id ({@link scanLog}).
 *
 * The per-session registry covers the window in which the log says nothing about
 * the write yet — a revision is readable the moment the tool returns. It is a
 * front for the log, never a replacement: a resumed session is served entirely by
 * the log scan.
 *
 * @module dsh-notes-context/notebook
 */
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { NOTEBOOK_SOURCE_KIND, notebookBlock, unwrapNotebookBlock } from './inject.ts'
import { readSessionSnapshot } from './session-read.ts'

/**
 * Model-facing name of the notebook tool.
 *
 * Declared here, in the lower layer, and re-exported by `tools.ts` as
 * `CONTEXT_NOTES_TOOL`: the log-recovery arm has to recognize the tool's call
 * events, so the name is part of the storage contract rather than a presentation
 * detail.
 */
export const CONTEXT_NOTES_TOOL_NAME = 'context_notes'

/** Reusable, stateless UTF-8 encoder. Never use `String.length` for the bound. */
const encoder = new TextEncoder()

/**
 * Measure a string's UTF-8 byte length.
 *
 * @param text - the text to measure.
 * @returns its encoded byte length, never the UTF-16 code-unit count.
 */
export function notebookBytes(text: string): number {
  return encoder.encode(text).byteLength
}

/** Raised when a notebook write would exceed `maxNotebookBytes`. */
export class NotebookTooLargeError extends Error {
  /** UTF-8 byte length the write attempted. */
  readonly bytes: number
  /** Configured bound the write violated. */
  readonly limit: number

  /**
   * @param bytes - attempted UTF-8 byte length.
   * @param limit - configured maximum.
   */
  constructor(bytes: number, limit: number) {
    super(`notebook is ${bytes} bytes which exceeds the configured maxNotebookBytes of ${limit}`)
    this.name = 'NotebookTooLargeError'
    this.bytes = bytes
    this.limit = limit
  }
}

/**
 * The authoritative state of the persistent notebook.
 *
 * `visible` reports whether the revision is on the model-visible surface right
 * now, which only a `user/message` can be. {@link materialized} says whether such
 * a message exists at all:
 *
 * - `materialized: false` — the newest revision is known from the call's own
 *   record (its `tool/call` argument, validated against the result) or from this
 *   process's registry. No message exists, so nothing can be visible and nothing
 *   is wrong: the notebook reaches the model through the checkpoint and through
 *   `context_notes`.
 * - `materialized: true` — a message does exist. Sessions written by an earlier
 *   version contain one, and a rollover can SHADOW it, leaving it readable in the
 *   log while it drops out of context. The checkpoint carries the notebook in
 *   full either way, and `context_notes` returns it whole.
 */
export interface NotebookState {
  /** The notebook text exactly as written. */
  readonly text: string
  /** Monotonic revision counter, `1` for the first write. */
  readonly revision: number
  /** UTF-8 byte length of {@link text}, recomputed from the text. */
  readonly bytes: number
  /** Log position once materialized; `undefined` while still pending delivery. */
  readonly seq: SessionSeq | undefined
  /** Whether the revision is on the model-visible surface right now. */
  readonly visible: boolean
  /** Whether the revision has reached the session log yet. */
  readonly materialized: boolean
  /**
   * Whether this answer is the registry's copy of a write made in THIS process,
   * rather than a revision recovered from the log.
   *
   * It is the one signal that distinguishes "the model has already rewritten the
   * notebook during this window" from "the newest revision is an older one" when
   * the two carry the same text — which is exactly the question the rollover hold
   * asks before it decides whether the writer is up to date.
   */
  readonly pending: boolean
  /**
   * Whether {@link revision} is an authoritative counter value. False when the
   * only recoverable trace was a requested write (`tool/call` arguments), whose
   * revision is an estimate from its ordinal position among the notebook writes
   * in the log. Consumers must not mint a new revision from an untrusted value's
   * successor without that caveat in mind.
   */
  readonly revisionTrusted: boolean
}

/**
 * What the registry tracks for the newest revision: identity plus content.
 *
 * `id` is the message identity, which survives materialization verbatim — the
 * claimed inbox batch is appended as-is (`dsh-agent-loop/lib/index.js:1061`), so
 * a registry entry can be correlated with its log event by identity rather than
 * by content.
 */
interface NotebookRecord {
  readonly id: string
  readonly text: string
  readonly revision: number
  readonly bytes: number
}

/** All per-session state this module keeps. Dies with the session. */
interface SessionNotebookState {
  /**
   * Bumped by {@link writeNotebook}. A write changes what `latestNotebook`
   * answers while changing NEITHER the log (`writeNotebook` does not append) NOR
   * the surface, so it is the only signal that can invalidate the memo for that
   * window. Without it a write would serve the previous revision until its
   * message materialized, corrupting both the rollover projection and every
   * reader's `visible` answer.
   */
  version: number
  /** The newest revision written in this process, if any. */
  pending: NotebookRecord | undefined
  /**
   * Set when a write is authoritatively known to have FAILED (an over-bound
   * rejection). The rejected text still appears in the log as a `tool/call`
   * argument, so recovery must not resurrect a revision the plugin already
   * refused — which is precisely the case a restart-inside-the-window test
   * would otherwise get wrong.
   */
  revisionTombstone: string | undefined
  /** Memoized last answer and the exact state it was computed from. */
  memo: { key: string; value: NotebookState | undefined } | undefined
}

/** Per-session state. Keyed by the session so it cannot outlive it. */
const states = new WeakMap<Session, SessionNotebookState>()

/** Read (and lazily create) one session's state. */
function stateOf(session: Session): SessionNotebookState {
  let state = states.get(session)
  if (state === undefined) {
    state = { version: 0, pending: undefined, revisionTombstone: undefined, memo: undefined }
    states.set(session, state)
  }
  return state
}

/** Whether a value is a non-null object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Recover one revision from a message-shaped record, or `undefined` when it is
 * not a well-formed notebook revision.
 *
 * Used for both durable shapes: a delivered `user/message` event payload, whose
 * `data` IS the message, and an entry of `agent/inbox/spliced`'s `inserted[]`.
 *
 * Everything returned is re-derived from what was actually persisted — the byte
 * count included — so a stale or forged field cannot lie.
 *
 * @param data - candidate message record.
 * @returns the recovered record, or `undefined` when it is not a well-formed
 *   notebook revision.
 */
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
  // The stored content carries the untrusted-record wrapper (see `writeNotebook`);
  // the model must get back exactly what it wrote, or a read → edit → write cycle
  // would append another wrapper every time.
  const text = unwrapNotebookBlock(block['text'])
  return { id, text, revision, bytes: notebookBytes(text) }
}

/**
 * Recover one revision from a `user/message` log event, or `undefined` when the
 * event is not a well-formed notebook revision.
 *
 * A malformed revision returns `undefined` so the newest-to-oldest scan can
 * continue to an older valid one instead of letting the malformed entry mask it.
 *
 * @param event - one immutable session log entry.
 * @returns the recovered record, or `undefined`.
 */
function recordFromEvent(event: SessionEvent): NotebookRecord | undefined {
  if (event.type !== 'user/message') return undefined
  const data: unknown = event.data
  return isRecord(data) ? recordFromMessage(data) : undefined
}

/**
 * The call id a FAILED `tool/result` answers, when the result failed.
 *
 * A rejected write never gets a revision account, so nothing else in the log marks
 * it as rejected — but the text it attempted is still in the log as the paired
 * `tool/call` argument. Pairing the two is what keeps a refused write from coming
 * back as the current notebook after a restart.
 *
 * @param event - one session log entry.
 * @returns the answered call id, or `undefined` for anything but a failed result.
 */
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

/** The call id one `tool/result` event answers. */
function resultCallId(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/result') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const message = data['message']
  if (!isRecord(message)) return undefined
  const callId = message['toolCallId']
  return typeof callId === 'string' ? callId : undefined
}

/** The call id one `tool/call` event answers. */
function callIdOf(event: SessionEvent): string | undefined {
  if (event.type !== 'tool/call') return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const callId = data['callId']
  return typeof callId === 'string' ? callId : undefined
}

/** A revision recovered from the log, plus whether it has been delivered yet. */
interface LogRecord extends NotebookRecord {
  /** Seq of the event the revision was recovered from. */
  readonly seq: SessionSeq
  /** True for a delivered `user/message`; false for a still-pending inbox splice. */
  readonly materialized: boolean
  /**
   * False when the revision number could not be trusted — the
   * {@link RECOVERY_ARM_TOOL_CALL} arm reads a request, which carries no
   * revision. The caller substitutes its own estimate rather than letting an
   * invented number collide with the monotone counter.
   */
  readonly revisionTrusted: boolean
}

/** The two durable pending lists of the agent inbox. */
const INBOX_TARGETS = ['next-turn', 'next-step'] as const

/** Reconstruct the inbox's pending messages from its splices, up to a seq bound. */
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
    // `removedCount` is absent for a pure insert; mirror the inbox fold's tolerance.
    const removedCount = typeof splice['removedCount'] === 'number' ? splice['removedCount'] : 0
    state[target].splice(start, removedCount, ...messages)
  }
  return [...state['next-turn'], ...state['next-step']]
}

/**
 * Scan the raw log newest-to-oldest for the newest notebook revision.
 *
 * Three durable shapes are recognized:
 *
 * - a delivered `user/message` carrying our source kind — written by earlier
 *   versions, which delivered the notebook as a message;
 * - an `agent/inbox/spliced` event whose `inserted[]` carries such a message;
 * - the pair a write leaves today: a `tool/call` with the text as its argument
 *   and a `tool/result` carrying the revision account. These are matched by call
 *   id, so a refused write (a failed result) never counts and a quoted account
 *   from some other tool never does either.
 *
 * A spliced match counts only if it is still pending when the scan reaches it:
 * the inbox fold is replayed deterministically through that event's own seq, and
 * the message counts only while present in the rebuilt pending lists. A splice
 * that later removed it therefore does not resurrect it. Because the scan runs
 * backwards and a materialized message always follows the splice that produced
 * it, a delivered revision is found first and the splice is never reached.
 *
 * It reads the RAW log rather than the derived surface on purpose: the notebook
 * must outlive a compaction/rollover boundary, which replaces surface messages,
 * and shadowing is exactly the condition reported through `visible`.
 *
 * The caller supplies one immutable snapshot read through `Session.readEvents`
 * (or the legacy `snapshotEvents` fallback on hosts predating it), so this scan
 * never goes back to the deprecated synchronous readers.
 *
 * @param events - one immutable event snapshot in log order.
 * @returns the newest valid revision and its delivery state, or `undefined` when
 *   none was ever written or every candidate is malformed.
 */
function scanLog(events: readonly SessionEvent[]): LogRecord | undefined {
  /** The newest revision from an authoritative arm, if any. */
  let authoritative: LogRecord | undefined
  /**
   * The newest revision ACCOUNT seen in a tool result, not yet known to be this
   * plugin's: any tool output can quote `Notebook revision N — …` (a
   * `context_history` read of an earlier result does exactly that), so an
   * account only counts once the call it answers is found to be `context_notes`.
   */
  let accepted: { revision: number; seq: SessionSeq; callId: string | undefined; validated: boolean } | undefined
  /** The newest requested write, whether or not it was ever accepted. */
  let requested: { text: string; seq: SessionSeq; callId: string | undefined } | undefined
  /** Calls whose result failed, so their arguments describe a write that was refused. */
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
      // The call for a pending account is met later in this backward scan; it is
      // what tells a real revision account from a quoted one.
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

  // Precedence, highest first:
  //   1. a delivered `user/message` (authoritative content AND revision)
  //   2. a pending `agent/inbox/spliced` (authoritative content AND revision)
  //   3. a `tool/result` carrying a `Notebook revision N` account — an accepted
  //      write: authoritative revision, but the text is not in the result
  //   4. a `tool/call` argument — the request only: authoritatively the text, but
  //      NO trustworthy revision, and no proof the write was accepted. A request
  //      whose paired result failed is skipped entirely: its text describes a
  //      write the plugin refused.
  //
  // (4) is used when the newest thing in the log is a request with no accepted
  // result after it, which is exactly the crash-inside-the-window case.
  if (authoritative !== undefined) return authoritative
  if (requested === undefined) return undefined
  // An account whose owning call was never seen (a malformed log, or a span that
  // lost the call) is not evidence of anything.
  if (accepted !== undefined && !accepted.validated) accepted = undefined
  const base = {
    id: '',
    text: requested.text,
    bytes: notebookBytes(requested.text),
    seq: requested.seq,
    materialized: false,
  }
  // The request's own result carries this write's revision account: the text is
  // durable in the argument and the revision is durable in the result, so the
  // pair is the complete record and the revision is authoritative.
  if (accepted !== undefined && accepted.callId === requested.callId) {
    return { ...base, revision: accepted.revision, revisionTrusted: true }
  }
  // Otherwise the text is the only durable fact: report it with the successor
  // revision, flagged untrusted. Returning nothing here would lose a notebook
  // the log still holds, and `writeNotebook` never lets an untrusted number feed
  // allocation, so the flag stays honest.
  return { ...base, revision: (accepted?.revision ?? 0) + 1, revisionTrusted: false }
  // An accepted write with nothing newer. Its revision is authoritative, but the
  // RESULT does not carry the notebook text — that lived in the deferred message,
  // which was discarded before delivery. Reporting a revision with empty content
  // would claim the notebook is empty, which is a different and false statement,
  // so no state is returned; the revision is still honoured by
  // {@link trustedRevision}, which reads `accepted` directly.
  return undefined
}

/**
 * The newest authoritative revision number, or `undefined` when none exists.
 *
 * Used for revision ALLOCATION, so it never takes a revision number from a
 * `tool/call` argument: the agent loop logs a `tool/call` for the write CURRENTLY
 * being served, and counting that would make the first write of every session
 * report revision 2 and inflate every write after it.
 *
 * A `tool/result` account counts only once the call it answers is known to be
 * `context_notes`: any tool output can quote `Notebook revision N — …`, and
 * trusting a quoted number would allocate revisions that never existed.
 *
 * Three sources are merged: the newest revision recorded in the log (delivered
 * message, pending splice, or a validated `tool/result` account), and the newest
 * revision this process allocated but has not delivered yet — which is in none of
 * them, because `writeNotebook` does not append.
 *
 * @param session - the live session to read.
 * @returns the highest revision known to have been issued; the next is this + 1.
 */
function trustedRevision(session: Session, events: readonly SessionEvent[]): number {
  let log = 0
  /** Unvalidated accounts, newest first, with the call each one answers. */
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
        // Accounts were collected newest first, and a call always precedes its own
        // result, so the first account whose call is met here is the newest
        // validated one.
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

/**
 * Recognizes the revision account this plugin's own tool result renders.
 *
 * Pattern-matched rather than carried as a structured field because that is
 * genuinely what the durable record is: `tools.ts` renders this prefix from the
 * canonical `revision` value. This regex IS the contract between that `render`
 * and log recovery — the em dash is deliberately not followed by a required
 * space, so a change to the surrounding wording cannot silently disable recovery.
 */
const REVISION_ACCOUNT = /Notebook revision (\d+) —/

/**
 * The revision an accepted `context_notes` write recorded in its tool result.
 *
 * This is the authoritative shape for a write whose deferred message never
 * arrived: the result is durable, and the number in it was rendered from the
 * canonical value rather than inferred from a count.
 *
 * @param event - one session log entry.
 * @returns the recorded revision, or `undefined` when this result records none.
 */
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

/**
 * Recover the notebook text a `context_notes` call asked to write.
 *
 * A `tool/call` event is logged BEFORE `execute` runs, so this arm survives a
 * crash inside the window where nothing else about the write is durable yet. It
 * records the REQUEST, not the outcome: it proves the model asked for this text,
 * never that the plugin accepted it. {@link scanLog} therefore pairs the request
 * with the result that answers it and discards a request whose result failed.
 *
 * A later read call carries no `text` and is therefore skipped rather than
 * shadowing an earlier write.
 *
 * @param event - one session log entry.
 * @returns the requested text, or `undefined` when this is not a notebook write.
 */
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

/**
 * Find the newest notebook revision and report its delivery and surface state.
 *
 * Resolution order:
 *
 * 1. The session registry — the newest revision written in THIS process, which
 *    is authoritative until the log says something about it. It is what makes a
 *    revision readable from the instant `context_notes` returns.
 * 2. The raw log — authoritative after a resume, from whichever shape it offers
 *    (the call/result pair, a delivered `user/message`, or a pending splice).
 *
 * A registry entry is dropped as soon as the log catches up, so the two sources
 * cannot drift. Malformed log revisions are skipped; the newest valid wins.
 *
 * If the newest materialized revision is shadowed, that invisible revision IS the
 * state returned (with `visible: false`) rather than an older visible one: the
 * newest text is the authoritative one, and reporting an older revision because
 * it happens to still be on the surface would resurrect stale content.
 *
 * The log scan is O(n) and runs on the hot path of every step, so the answer is
 * memoized per session. The memo key must cover all THREE ways the answer can
 * change, because no single one of them covers the others:
 *
 * - `session.seq` — log growth, including an `agent/inbox/spliced` that changes
 *   the answer without delivering anything.
 * - `session.surface.contentGeneration` — committed replacements and plugin-owned
 *   message changes; this is what catches a notebook being SHADOWED, the
 *   `visible: true → false` transition (`dsh-session/lib/types/surface.d.ts:122-124`).
 * - the per-session `version` bumped by {@link writeNotebook} — a write changes
 *   the answer while moving neither the log nor the surface.
 *
 * A `session.seq`-only key would serve a stale revision for the whole write →
 * materialization window.
 *
 * @param session - the live session to read.
 * @returns the newest state, or `undefined` when no revision exists.
 */
function notebookMemoKey(session: Session, state: SessionNotebookState): string {
  return `${String(session.seq)}:${String(session.surface.contentGeneration)}:${String(state.version)}`
}

export async function latestNotebook(session: Session): Promise<NotebookState | undefined> {
  const state = stateOf(session)
  const before = notebookMemoKey(session, state)
  const memo = state.memo
  if (memo !== undefined && memo.key === before) return memo.value
  const events = await readSessionSnapshot(session)
  // The snapshot is captured synchronously by the host when the read starts, but
  // we only resume a microtask later. If anything that can change the answer moved
  // in between, discard this snapshot and read again instead of memoizing a stale
  // value under the current key.
  const after = notebookMemoKey(session, state)
  if (after !== before) return await latestNotebook(session)
  const hit = state.memo
  if (hit !== undefined && hit.key === after) return hit.value
  const value = resolveNotebook(session, state, events)
  state.memo = { key: after, value }
  return value
}

/**
 * Compute the newest notebook state, reconciling the registry against the log.
 *
 * @param session - the live session to read.
 * @param state - the session's per-session state.
 * @param events - the snapshot that produced the memo key's seq.
 * @returns the newest state, or `undefined` when no revision exists.
 */
function resolveNotebook(
  session: Session,
  state: SessionNotebookState,
  events: readonly SessionEvent[],
): NotebookState | undefined {
  const newest = scanLog(events)
  const pending = state.pending
  if (pending !== undefined) {
    if (newest !== undefined && newest.id === pending.id) {
      // The deferred context is durable; the log is now authoritative.
      state.pending = undefined
    } else if (newest !== undefined && newest.revisionTrusted && newest.revision >= pending.revision) {
      // A newer revision reached the log without going through this process
      // (a resume, or another writer); the registry entry is stale.
      state.pending = undefined
    } else if (newest !== undefined && !newest.revisionTrusted) {
      // The registry entry predates this process's view of the log; the
      // recovered request is newer. Superseded.
      state.pending = undefined
    } else {
      // The registry holds the only copy, or the newest revision.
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
    // The only recoverable write is one this process already rejected. Truthfully
    // report that no notebook exists rather than resurrect it; the model must
    // issue a whole new (smaller) write.
    return undefined
  }
  return {
    text: newest.text,
    revision: newest.revision,
    bytes: newest.bytes,
    seq: newest.seq,
    // A still-pending splice is not on the surface; only a delivered message
    // can be, and shadowing is reported truthfully from surface membership.
    visible: newest.materialized && new Set<number>(session.surface.nodes).has(newest.seq),
    materialized: newest.materialized,
    pending: false,
    revisionTrusted: newest.revisionTrusted,
  }
}

/**
 * Convenience wrapper returning only the latest notebook text.
 *
 * @param session - the live session to read.
 * @returns the notebook text, or `undefined` when no revision exists.
 */
export async function latestNotebookText(session: Session): Promise<string | undefined> {
  return (await latestNotebook(session))?.text
}

/** Inputs for {@link writeNotebook}. */
export interface WriteNotebookOptions {
  /** Reject writes longer than this many UTF-8 bytes. */
  readonly maxNotebookBytes: number
}

/**
 * A notebook revision that has been validated and recorded.
 *
 * Nothing is appended or delivered: the durable record is this call's `tool/call`
 * argument, and the message returned here is only the canonical shape of a
 * notebook revision (used by callers that want one, and by tests).
 */
export interface PendingNotebook {
  /** The complete replacement text. */
  readonly text: string
  /** Monotonic revision number allocated for this write. */
  readonly revision: number
  /** UTF-8 byte length of {@link text}. */
  readonly bytes: number
  /** The identified message to defer; carries the plugin-owned source kind. */
  readonly message: UserMessage
}

/**
 * Record that a write was authoritatively REJECTED, so recovery does not
 * resurrect it.
 *
 * The rejected text still reaches the log as a `tool/call` argument (that event
 * is written before `execute` runs), so without this a rejected over-bound write
 * would come back as the current notebook after a restart — resurrecting a
 * revision the plugin already refused. Call this from the rejection path, next
 * to the throw.
 *
 * @param session - the session the write was attempted on.
 * @param text - the text that was rejected.
 */
export function markNotebookWriteRejected(session: Session, text: string): void {
  const state = stateOf(session)
  state.revisionTombstone = text
  state.version += 1
}

/**
 * Validate a notebook write, allocate its revision, and record it.
 *
 * Performs NO session append. The byte bound is checked BEFORE any state change,
 * so an over-long notebook neither leaves a partial record nor consumes a
 * revision number.
 *
 * The revision is readable through {@link latestNotebook} the moment this
 * returns, from the registry, before the log has anything to say about it.
 *
 * The message content is WRAPPED with the untrusted-record warning here — where
 * the notebook is stored — because that warning has to travel with the text
 * wherever it is replayed (a checkpoint, or a reader that renders the message).
 * {@link latestNotebook} unwraps it again, so read → edit → write is idempotent.
 *
 * @param session - the live session the revision belongs to.
 * @param text - the complete replacement notebook text.
 * @param options - the configured byte bound.
 * @returns the validated revision and its canonical message.
 * @throws {NotebookTooLargeError} when `text` exceeds `options.maxNotebookBytes`.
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
    // Revision allocation is a read-then-write. The snapshot is captured at
    // the start of `readEvents`, but waiting for its promise is still an await
    // boundary: only commit if the session log, surface and pending write are
    // all unchanged while it was in flight. Otherwise re-read and try again.
    const before = notebookMemoKey(session, state)
    const events = await readSessionSnapshot(session)
    if (notebookMemoKey(session, state) !== before) continue
    const revision = trustedRevision(session, events) + 1
    const message: UserMessage = createUserMessage({
      // The wrapper is applied HERE, where the notebook is stored, because the
      // warning must travel with the text as it is replayed to the model at a
      // later step boundary. Without it the deferred materialization is raw
      // model-authored text arriving as an apparent user instruction — the exact
      // injection conduit the warning exists to defuse.
      content: [{ type: 'text', text: notebookBlock(text) }],
      source: { kind: NOTEBOOK_SOURCE_KIND, revision },
    })
    state.pending = { id: String(message.id), text, revision, bytes }
    // An accepted write supersedes an earlier rejection of the same text.
    if (state.revisionTombstone === text) state.revisionTombstone = undefined
    // Invalidate the memo: this write changes what `latestNotebook` answers while
    // changing neither the log nor the surface.
    state.version += 1
    return { text, revision, bytes, message }
  }
}

/**
 * The sequence number of the newest materialized notebook revision.
 *
 * @param session - the live session to read.
 * @returns the revision's event seq, or `undefined` while it is still pending or
 *   when no revision exists.
 */
export async function latestNotebookSeq(session: Session): Promise<SessionSeq | undefined> {
  return (await latestNotebook(session))?.seq
}
