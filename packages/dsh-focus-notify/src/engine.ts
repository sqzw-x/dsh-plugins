/**
 * Pure notification rules: which session events alert and what they say.
 * On-screen conversations alert only after the window loses focus; background
 * conversations alert at any time; subagent sessions never alert.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'

export type AlertKind = 'attention' | 'done'

export interface Alert {
  kind: AlertKind
  sessionId: SessionId
  title: string
  body: string
  /** One tag per conversation, so a newer event replaces the older notification. */
  tag: string
}

export interface AlertConfig {
  enabled: boolean
  ignoreSubagent: boolean
  language: 'auto' | 'zh' | 'en'
  sound: boolean
}

export interface EngineDeps {
  config(): AlertConfig
  focused(): boolean
  canNotify(): boolean
  language(): 'zh' | 'en'
  now?(): number
}

export interface PendingInteraction {
  readonly key: string
  readonly kind: string
  readonly sessionId: SessionId
}

export interface EngineSnapshot {
  currentSession: SessionId | null
  trackedSessions: SessionId[]
  openWaits: { sessionId: SessionId; key: string; kind: string }[]
  deliveredKeys: string[]
  subagentSessions: SessionId[]
}

const COPY = {
  zh: {
    waitTitle: 'DSH · 需要你',
    doneTitle: 'DSH · 回复完成',
    doneBody: '回复已完成',
    current: '当前对话',
    kind: {
      approval: '审批请求',
      'plan-review': '方案待确认',
      question: '提问',
    } as Record<string, string>,
    kindDefault: '需要操作',
  },
  en: {
    waitTitle: 'DSH · You are needed',
    doneTitle: 'DSH · Reply finished',
    doneBody: 'the reply has finished',
    current: 'current conversation',
    kind: {
      approval: 'approval request',
      'plan-review': 'plan review',
      question: 'question',
    } as Record<string, string>,
    kindDefault: 'action needed',
  },
} as const

/** Collapse the two host views of the same completion landing in one tick. */
const DONE_COALESCE_MS = 300

/** Derives alerts from the session-list and session-status stores. */
export class AlertEngine {
  private readonly statuses = new Map<SessionId, { running: boolean; pendingKey: string | null }>()
  private readonly pending = new Map<SessionId, PendingInteraction>()
  private readonly delivered = new Set<string>()
  private readonly lastDone = new Map<SessionId, number>()
  private readonly labels = new Map<SessionId, string>()
  private readonly subagents = new Set<SessionId>()
  /** Session ids in the last list snapshot; subagent records survive until both stores drop them. */
  private listIds = new Set<SessionId>()
  private currentId: SessionId | null = null
  private seeded = false

  constructor(private readonly deps: EngineDeps) {}

  /** The conversation the UI currently has open. */
  currentSessionId(): SessionId | null {
    return this.currentId
  }

  /** Whether the rules allow an alert for this session. */
  allows(sessionId: SessionId): boolean {
    const config = this.deps.config()
    if (!config.enabled) return false
    if (!this.deps.canNotify()) return false
    if (config.ignoreSubagent && this.subagents.has(sessionId)) return false
    // The on-screen conversation is treated as read while the window has focus.
    if (this.currentId !== null && sessionId === this.currentId) return !this.deps.focused()
    return true
  }

  /** Ingest a session-list snapshot: labels, subagent rows, and the session on screen. */
  onList(state: SessionListState | undefined | null): void {
    if (!state?.byId) return
    const rows = Object.entries(state.byId) as Array<[SessionId, SessionSummary | undefined]>
    const ids = new Set<SessionId>()
    let firstMain: SessionId | null = null
    let held: SessionId | null = null
    for (const [sid, row] of rows) {
      const summary = row as
        | { displayTitle?: string; title?: string; origin?: string; retainedBy?: Record<string, number> }
        | undefined
      if (!summary) continue
      ids.add(sid)
      this.labels.set(sid, summary.displayTitle || summary.title || String(sid))
      if (summary.origin === 'subagent') this.subagents.add(sid)
      else this.subagents.delete(sid)
      // `mainView` retention marks the conversation on screen.
      if ((summary.retainedBy?.mainView ?? 0) > 0) {
        if (firstMain === null) firstMain = sid
        if (sid === this.currentId) held = sid
      }
    }
    // Mirror upstream `publishMain`: keep the current session while its row still
    // retains `mainView`, otherwise take the first retained row, otherwise none.
    // An absent row counts as not on screen.
    this.currentId = held ?? firstMain
    this.listIds = ids
    for (const sid of [...this.labels.keys()]) if (!ids.has(sid)) this.labels.delete(sid)
  }

  /**
   * Ingest a session-status snapshot and return new alerts. The first non-empty
   * snapshot only establishes a baseline, so a reload never replays old state.
   */
  onStatus(snapshot: SessionStatusSnapshot | undefined | null): Alert[] {
    if (!snapshot || typeof snapshot.forEach !== 'function') return []
    const alerts: Alert[] = []
    const seen = new Set<SessionId>()

    snapshot.forEach((status, sid) => {
      seen.add(sid)
      const pending = (status?.pendingInteraction ?? null) as PendingInteraction | null
      const key = pending?.key ?? `${pending?.kind ?? 'wait'}:${sid}`
      const running = status?.running === true
      const previous = this.statuses.get(sid)

      if (pending) this.pending.set(sid, pending)
      else this.pending.delete(sid)

      // Release a delivered key once it stops being this session's current key
      // (answered or replaced); the ledger holds at most one key per session.
      if (previous?.pendingKey && previous.pendingKey !== (pending ? key : null)) {
        this.delivered.delete(previous.pendingKey)
      }

      if (!this.seeded) {
        // Baseline: waits that existed at bind time are state, not news.
        if (pending) this.delivered.add(key)
      } else {
        // A withheld alert keeps its key unmarked so `replay()` can deliver it.
        if (pending && !this.delivered.has(key) && this.allows(sid)) {
          this.delivered.add(key)
          alerts.push(this.waitAlert(sid, pending))
        }
        // A completion is running falling with no wait taking its place.
        if (previous?.running === true && !running && !pending) {
          const now = this.now()
          if (now - (this.lastDone.get(sid) ?? 0) > DONE_COALESCE_MS) {
            this.lastDone.set(sid, now)
            if (this.allows(sid)) alerts.push(this.doneAlert(sid))
          }
        }
      }

      this.statuses.set(sid, { running, pendingKey: pending ? key : null })
    })

    for (const sid of [...this.statuses.keys()]) {
      if (seen.has(sid)) continue
      const gone = this.statuses.get(sid)
      if (gone?.pendingKey) this.delivered.delete(gone.pendingKey)
      this.statuses.delete(sid)
      this.pending.delete(sid)
      this.lastDone.delete(sid)
      // Drop a subagent record only once both stores have dropped the session.
      if (!this.listIds.has(sid)) this.subagents.delete(sid)
    }

    if (!this.seeded && seen.size > 0) this.seeded = true
    return alerts
  }

  /** Alerts for open waits that were withheld and are now allowed. */
  replay(): Alert[] {
    const alerts: Alert[] = []
    for (const [sid, pending] of this.pending) {
      if (this.delivered.has(pending.key)) continue
      if (!this.allows(sid)) continue
      this.delivered.add(pending.key)
      alerts.push(this.waitAlert(sid, pending))
    }
    return alerts
  }

  /** Build an alert regardless of the rules, for the test button. */
  forced(kind: AlertKind, sessionId: SessionId, pending?: PendingInteraction): Alert {
    if (kind === 'done') return this.doneAlert(sessionId)
    return this.waitAlert(sessionId, pending ?? { key: 'test', kind: 'approval', sessionId })
  }

  /** Live state exposed through `window.__dshFocusNotify.debug()`. */
  snapshot(): EngineSnapshot {
    return {
      currentSession: this.currentId,
      trackedSessions: [...this.statuses.keys()],
      openWaits: [...this.pending].map(([sessionId, p]) => ({ sessionId, key: p.key, kind: p.kind })),
      deliveredKeys: [...this.delivered],
      subagentSessions: [...this.subagents],
    }
  }

  /** True once a non-empty status snapshot has been seen. */
  get ready(): boolean {
    return this.seeded
  }

  private label(sessionId: SessionId): string {
    return (
      this.labels.get(sessionId) ??
      (sessionId === this.currentId ? COPY[this.deps.language()].current : String(sessionId))
    )
  }

  private waitAlert(sessionId: SessionId, pending: PendingInteraction): Alert {
    const copy = COPY[this.deps.language()]
    const what = copy.kind[pending.kind] ?? copy.kindDefault
    return {
      kind: 'attention',
      sessionId,
      title: copy.waitTitle,
      body: `${this.label(sessionId)} · ${what}`,
      tag: `dsh-focus-notify:${sessionId}`,
    }
  }

  private doneAlert(sessionId: SessionId): Alert {
    const copy = COPY[this.deps.language()]
    return {
      kind: 'done',
      sessionId,
      title: copy.doneTitle,
      body: `${this.label(sessionId)} · ${copy.doneBody}`,
      tag: `dsh-focus-notify:${sessionId}`,
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}
