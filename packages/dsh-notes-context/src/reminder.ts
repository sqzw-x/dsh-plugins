/**
 * The per-window rollover reminder.
 *
 * ## One listener, one job
 *
 * When measured pressure reaches the rollover threshold, ask the model for a
 * fresh notebook and ARM THE HOLD that makes this plugin's backend postpone the
 * rollover until the write lands. The two actions are one decision: the ask is
 * what gives the hold its meaning, and the hold is what gives the ask its force.
 *
 * The listener runs with `{ prepend: true }`, so its measurement happens before
 * the parent's pressure listener calls `compactIfNeeded` inside `next()`. That
 * ordering is what lets the hold be armed for the very step that would otherwise
 * compact — arming afterwards would be a step too late.
 *
 * Nothing else is injected. In particular there is no post-rollover repair of the
 * notebook message: the checkpoint that lands on the boundary carries the whole
 * notebook (`notebookSummaryMaxChars` defaults to the notebook's own bound), so a
 * revision the rollover shadowed is still in front of the model. Re-delivering it
 * as a message too would put the same text twice in one request. What a shadowed
 * revision loses is its standalone message, and `context_notes` still returns it
 * whole.
 *
 * ## Why delivery goes through the returned decision
 *
 * `agent/pre-step` is a waterfall, and `step()` appends every entry of the
 * returned `decision.messages` as a `user/message` with `surfaceOp: 'append'`
 * (`dsh-agent-loop/lib/index.js:1061`) *before* the request is built (`:1065`).
 * So extending that array lands the message in **this** step, durably, with the
 * loop owning the append. This module never calls `session.append` itself.
 *
 * ## The turn-liveness guard is load-bearing
 *
 * `decision.messages` is also the loop's turn-liveness test: an empty decision
 * ends the turn on its first step (`phase.step === 0`) and after a step that
 * already concluded it (`turnEnds`). Appending unconditionally would manufacture
 * a step — and keep manufacturing them, one per reminder — instead of letting
 * the agent go idle.
 *
 * It cannot be tested from the array after `await next()`. Other prepended
 * listeners are OUTSIDE this one in the waterfall (they were registered later,
 * so `unshift` put them first) and call `next()` before appending their own
 * snapshot; the array is still empty when this listener sees it, even though
 * the step will proceed with their message. What the loop actually consults is
 * `turnEnds` and `phase.step`, both observable from the payload: `step === 1`
 * is a turn's first proposal, and any later step is reached only after a step
 * that left the loop running. A reminder on a later step with an empty
 * decision therefore manufactures nothing.
 *
 * @module dsh-notes-context/reminder
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
/* Type-only, erased at build time: loads `dsh-token-meter`'s `Context`
 * augmentation so `ctx.tokenMeter` is typed. The runtime service is supplied by
 * whatever mounts the meter. */
import type {} from '@deepseek-ai/dsh-token-meter'
import { reminderText, type ReminderKind } from './brief.ts'
import { effectiveNotesBackend } from './adopt.ts'
import type { Config as NotesLiveConfig } from './config.ts'
import { asPressurePolicySource, readPressurePolicy, resolveThresholdTokens } from './engine.ts'
import type { PressurePolicySource } from './engine.ts'
import { reminderMessage } from './inject.ts'
import { latestNotebook } from './notebook.ts'
import { readSessionSnapshot } from './session-read.ts'
import { CONTEXT_NOTES_TOOL } from './tools.ts'

/**
 * The reminder body is composed by {@link reminderText} in `./brief`, from the
 * same sections and fidelity rules the `context_notes` schema advertises.
 *
 * Deliberately NOT wrapped by `notebookBlock`: this text is plugin-authored
 * instruction, not model-written notebook content, so the untrusted-record
 * warning would misdescribe it — `inject.ts` reserves that framing for content
 * that has no instruction authority.
 */

/**
 * Per-session bookkeeping for the reminder.
 *
 * Held in a `WeakMap` owned by one {@link registerNotesReminder} call — never a
 * module global — so two mounted contexts (or a reload) cannot share or leak
 * each other's state, and a disposed session's record is collected with it.
 */
interface ReminderState {
  /** Whether the pre-existing rollover boundary has been recovered from the log. */
  recovered: boolean
  /** Seq of the rollover that opened the current window; `-1` while none has happened. */
  boundary: number
  /** True between an unmatched `compaction/start` and its `compaction/end`. */
  compacting: boolean
  /**
   * Boundary whose full-brief ask was already delivered.
   *
   * Records which reminder text the model has seen for this window, so the
   * second and later asks can be one-line nudges instead of the whole brief.
   * Distinct from {@link holdBoundary}, which is what the BACKEND reads and what
   * a boundary change resets.
   */
  remindedBoundary: number | undefined
  /**
   * Boundary the binding hold was armed for, or `undefined` when none is armed.
   *
   * Keyed to the boundary rather than held as a bare flag so a rollover cannot
   * leave a stale hold latched into the next window: the backend consults it
   * before every pressure rollover, and a latched flag would postpone a window
   * that never received a reminder at all.
   */
  holdBoundary: number | undefined
  /**
   * Notebook revision that was current when the hold was (re-)armed.
   *
   * The hold is satisfied by a revision ABOVE this number, which is why it is
   * recorded rather than re-read: a model that reads the notebook and writes it
   * back unchanged still counts as having answered the ask, while a revision that
   * predates the hold does not.
   */
  holdRevision: number | undefined
  /** Route-and-window key the cached threshold belongs to. */
  thresholdKey: string | undefined
  /** Rollover threshold cached for {@link thresholdKey}, when it resolved. */
  thresholdTokens: number | undefined
  /**
   * Backend the current hold was armed on, so releasing it reaches the same
   * instance the rollover would otherwise run on.
   *
   * Since DSH 0.2.3 that is usually the Agent preset-scoped backend, which is
   * per composition rather than per profile: a `ctx.compaction` read at release
   * time could name a different instance, or none at all.
   */
  backend: CompactionEngine | undefined
}

/** A fresh record for one newly seen session. */
function newState(): ReminderState {
  return {
    recovered: false,
    boundary: -1,
    compacting: false,
    remindedBoundary: undefined,
    holdBoundary: undefined,
    holdRevision: undefined,
    thresholdKey: undefined,
    thresholdTokens: undefined,
    backend: undefined,
  }
}

/**
 * Recover the rollover boundary a resumed or already-running session starts
 * with, so "once per window" is not reset by a process restart.
 *
 * A single newest-to-oldest scan for the latest `compaction/*` marker, run at
 * most once per session. It mirrors the parent's own
 * `inspectCompactionEntryState` (`dsh-compaction-basic/lib/index.js:704-736`),
 * which performs the identical reverse scan on a live session. It reads one
 * immutable snapshot through the non-deprecated async Session API; the host
 * captures that snapshot when the call starts, before awaiting it yields.
 *
 * The first `compaction/*` marker found is decisive: an unmatched
 * `compaction/start` means a transaction is open, and a `compaction/end` means
 * the newest boundary is that end.
 *
 * @param session - the live session to scan.
 * @param state - the record to populate.
 */
async function recoverBoundary(session: Session, state: ReminderState): Promise<void> {
  let events: readonly SessionEvent[]
  for (;;) {
    events = await readSessionSnapshot(session)
    // A live append during the await has already reached its event listener;
    // scan the newer snapshot so the boundary cannot fall behind that listener.
    if (session.seq === events.length) break
  }
  state.recovered = true
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) return
    if (event.type === 'compaction/start') {
      state.compacting = true
      state.boundary = Number(event.seq)
      return
    }
    if (event.type === 'compaction/end') {
      state.boundary = Number(event.seq)
      return
    }
  }
}

/**
 * Which reminder, if any, this step should carry.
 *
 * One tier, two texts. Pressure is at or past the threshold, so the backend is
 * about to compact; the reminder asks for a notebook and arms the hold that makes
 * the backend postpone (see `NotesCompactionEngine.compactIfNeeded`).
 *
 * - **hold** — the window's first ask, carrying the full brief.
 * - **nudge** — every later deferred step of the same hold, carrying one line.
 *   Re-emitted until the model writes, so a step spent entirely on tool calls
 *   cannot silently pass the only ask the model gets.
 *
 * There is deliberately no earlier "heads-up" tier: the hold asks at the trigger
 * regardless, so an advance notice only added a second full write per window.
 *
 * Pressure is measured **before** the remainder of the waterfall runs, because
 * the parent's automatic compaction runs inside `next()`
 * (`dsh-compaction-basic/lib/index.js:839-852`). The hold decision is therefore
 * taken against the same measurement the backend will judge, one listener earlier
 * — including the upstream usage figure, when the meter has one, so a provider
 * report that disagrees with the local estimate moves BOTH decisions together
 * instead of opening a gap between them.
 *
 * @param ctx - context supplying the token meter and the LLM capability lookup.
 * @param session - the live session.
 * @param state - the session's record.
 * @param config - resolved plugin configuration.
 * @param signal - the turn's cancellation signal.
 * @returns the reminder kind and the boundary it belongs to, or `undefined`.
 */
async function planReminder(
  ctx: Context,
  agent: Agent,
  session: Session,
  state: ReminderState,
  config: NotesLiveConfig,
  signal: AbortSignal,
  warnNoEngine: () => void,
): Promise<{ kind: ReminderKind; boundary: number; revision: number; backend: CompactionEngine } | undefined> {
  if (!config.enabled.get()) return undefined
  /* A compaction transaction is open; the window it opens does not exist yet. */
  if (state.compacting) return undefined
  /* Mirrors the parent's `routedTarget()` (:743-750): without a durable routed
   * target the parent cannot compact at all, so there is no boundary to warn
   * about and no threshold to measure against. */
  const routed = session.requestHeader()?.config
  if (routed === undefined || routed.provider.length === 0 || routed.model.length === 0) return undefined

  const backend = effectiveNotesBackend(ctx, agent, config)
  const source = backend === undefined ? undefined : policySourceOf(backend)
  if (source === undefined || backend === undefined) {
    warnNoEngine()
    return undefined
  }

  const tokens = ctx.tokenMeter.measure(session).totalTokens
  const key = `${state.boundary}|${routed.provider}/${routed.model}`
  if (state.thresholdKey !== key) {
    try {
      const info = await ctx.llm.resolveModelInfo(routed.provider, routed.model, signal)
      const contextWindow = info.context?.contextWindow
      if (contextWindow !== undefined) {
        /* Lock the absolute trigger BEFORE reading the policy the band
         * derives from, so the reminder and the backend judge the same
         * number. A profile that set only `thresholdRatio` is unaffected:
         * the lock is a no-op without `thresholdTokens`. */
        lockAbsoluteTrigger(ctx, backend, contextWindow, routed)
      }
      /* Re-read the policy: the lock above replaced the engine's resolved
       * config with one carrying this window's ratio, and the band must
       * derive from the number the backend will actually judge. The
       * snapshot taken before the lock predates that replacement, so using
       * it would schedule a window's reminder against the configured
       * default ratio — far above the locked trigger, and therefore never
       * delivered before the rollover it is meant to precede. */
      const policy = readPressurePolicy(policySourceOf(backend) ?? source, routed.provider, routed.model)
      state.thresholdTokens =
        contextWindow === undefined
          ? undefined
          : resolveThresholdTokens(policy, contextWindow, routed.maxTokens ?? info.defaultMaxTokens ?? 0)
    } catch (error) {
      if (signal.aborted) return undefined
      ctx.logger.warn(
        'notes-context: cannot resolve %s/%s capacity for the rollover reminder: %o',
        routed.provider,
        routed.model,
        error,
      )
      state.thresholdTokens = undefined
    }
    /* Cache the attempt, successful or not, so a target that advertises no
     * capacity is not re-resolved on every step of the same window. */
    state.thresholdKey = key
  }
  const thresholdTokens = state.thresholdTokens
  if (thresholdTokens === undefined) return undefined

  /* Below the trigger there is nothing to ask for. This plugin deliberately has
   * no early "heads-up" tier: the hold at the trigger asks anyway, so an earlier
   * notice only bought a second full write per window — and a notebook that went
   * stale again over the whole lead before the boundary arrived. */
  if (tokens < thresholdTokens) return undefined

  const revision = (await latestNotebook(session))?.revision ?? 0

  /* The backend is going to compact on this very step unless it is held. Asking
   * here, arming the hold, and letting `compactIfNeeded` decline is what makes
   * the write and the rollover adjacent events rather than two clocks that
   * nearly agree. */
  if (state.holdBoundary !== state.boundary) {
    /* First ask of this window, and the only one carrying the full brief. */
    state.holdBoundary = state.boundary
    state.holdRevision = revision
    state.remindedBoundary = state.boundary
    state.backend = backend
    return { kind: 'hold', boundary: state.boundary, revision, backend }
  }

  /* The hold is armed and unanswered. Re-ask on every deferred step — one line,
   * because the brief above is already in context — so a step the model spends
   * entirely on a long tool call does not silently pass the only ask it gets.
   * Re-arming does NOT reset the backend's deferral budget: `armHold` touches the
   * hold only, never the counter, so this cannot become an unbounded postponement. */
  if (revision > (state.holdRevision ?? 0)) return undefined
  /* An answered write is silent for this window: the revision it allocated is
   * above the held one, and the release it got lets the rollover proceed. An
   * EXPIRED hold is silent too: the backend deleted the entry after four
   * deferrals, and a 'still held' line would be a lie with nothing left to hold
   * on. `holdBoundary === boundary` cannot tell these apart because the expiry
   * (like the answer) leaves the reminder's bookkeeping alone, so ask the
   * backend for the live entry when it offers that probe. A foreign backend
   * without it keeps the old nudge behaviour. */
  if (holdIsArmed(backend, session) === false) return undefined
  return { kind: 'nudge', boundary: state.boundary, revision, backend }
}

/**
 * Whether one compaction backend currently has a live notebook hold armed.
 *
 * The reminder's own `holdBoundary` records that it ASKED; only the backend's
 * hold table knows whether that ask is still in force. Structural and
 * best-effort, like {@link lockAbsoluteTrigger}: a backend that does not expose
 * the probe answers `undefined` and is treated as the pre-existing nudge path.
 *
 * @param backend - the backend this Agent's rollover will actually run on.
 * @param session - the session whose hold is queried.
 * @returns true/false from the backend, or `undefined` when it cannot answer.
 */
function holdIsArmed(backend: CompactionEngine, session: Session): boolean | undefined {
  const probe = (backend as { hasHold?: (session: Session) => boolean }).hasHold
  if (typeof probe !== 'function') return undefined
  try {
    return probe.call(backend, session)
  } catch {
    return undefined
  }
}

/**
 * Ask the Agent's backend to pin its absolute trigger for this window.
 *
 * Best-effort by design: the backend narrows structurally, so a backend that
 * does not expose `lockThreshold` simply keeps its ratio, and a lock that throws
 * must not abort the step that is being admitted.
 *
 * @param ctx - the plugin context, for the logger.
 * @param backend - the backend this Agent's rollover will actually run on.
 * @param contextWindow - the adapter-declared window, in tokens.
 * @param routed - the routed provider and model whose window this is.
 */
function lockAbsoluteTrigger(
  ctx: Context,
  backend: CompactionEngine,
  contextWindow: number,
  routed: { provider: string; model: string },
): void {
  try {
    ;(backend as { lockThreshold?: (window: number, target: unknown) => boolean }).lockThreshold?.(
      contextWindow,
      routed,
    )
  } catch (error) {
    ctx.logger.warn('notes-context: cannot lock the absolute rollover trigger: %o', error)
  }
}

/**
 * Read one compaction backend's resolved pressure policy.
 *
 * The service interface exposes no policy at all — the resolved defaults live on
 * `BasicCompactionEngine`'s public `config` and are materialised in its
 * constructor from private defaults (`dsh-compaction-basic/lib/index.js:59-124`).
 * Narrowing structurally, rather than casting to a concrete class, keeps this
 * honest: a backend that does not expose these fields simply has no predictable
 * band, and the reminder declines to guess one.
 *
 * @param backend - the backend this Agent's rollover will actually run on.
 * @returns the policy source, or `undefined` when that backend exposes none.
 */
function policySourceOf(backend: CompactionEngine): PressurePolicySource | undefined {
  const config: unknown = (backend as { readonly config?: unknown }).config
  return asPressurePolicySource(config)
}

/**
 * Install the rollover reminder.
 *
 * One `agent/pre-step` listener, registered with `{ prepend: true }` so it runs
 * before the compaction backend's pressure listener (`prepend` is an `unshift`
 * into a single hook list and waterfall listeners run front-to-back —
 * `cordis/lib/index.js:336`, `:317-327`). Its own reads therefore complete
 * before `compactIfNeeded` runs inside `next()`, and its injection is added to
 * the decision the rest of the chain produced.
 *
 * The decision is planned before `next()` and delivered after it, inside its own
 * `try`/`catch`, so a failure to measure pressure cannot abort a turn.
 *
 * @param ctx - the plugin context; the listener is disposed with it.
 * @param config - resolved plugin configuration.
 */
export function registerNotesReminder(ctx: Context, config: NotesLiveConfig): void {
  const states = new WeakMap<Session, ReminderState>()
  let warnedNoEngine = false
  /** No readable backend for an Agent; say so once, not once per step. */
  const warnNoEngine = (): void => {
    if (warnedNoEngine) return
    warnedNoEngine = true
    ctx.logger.warn(
      'notes-context: this Agent resolves no compaction backend with a readable pressure policy; the rollover reminder is disabled',
    )
  }

  /** The session's record, recovering its boundary on first sight. */
  const recoveries = new WeakMap<Session, Promise<void>>()
  const stateOf = async (session: Session): Promise<ReminderState> => {
    let state = states.get(session)
    if (state === undefined) {
      state = newState()
      states.set(session, state)
    }
    if (!state.recovered) {
      let recovery = recoveries.get(session)
      if (recovery === undefined) {
        recovery = recoverBoundary(session, state).finally(() => recoveries.delete(session))
        recoveries.set(session, recovery)
      }
      await recovery
    }
    return state
  }

  /* Track boundaries as they are created, so the common path never re-scans. */
  ctx.on('session/event', (session, event) => {
    const state = states.get(session)
    if (state === undefined) return
    if (event.type === 'compaction/start') state.compacting = true
    else if (event.type === 'compaction/end') {
      state.compacting = false
      state.boundary = Number(event.seq)
    }
  })

  ctx.on(
    'agent/pre-step',
    async ({ agent, signal, step }, next) => {
      const session = agent.session
      const state = await stateOf(session)

      let plan: { kind: ReminderKind; boundary: number; revision: number; backend: CompactionEngine } | undefined
      try {
        plan = signal.aborted ? undefined : await planReminder(ctx, agent, session, state, config, signal, warnNoEngine)
      } catch (error) {
        ctx.logger.warn('notes-context: rollover reminder check failed: %o', error)
      }

      /* Arm the hold BEFORE the rest of the waterfall runs, because that is
       * where the backend's pressure listener calls `compactIfNeeded` and
       * asks whether it may proceed. Arming after `next()` would let the
       * rollover of this very step bank a notebook the reminder is about to
       * declare stale — the gap this plugin exists to close. */
      if (plan?.kind === 'hold') armHold(ctx, plan.backend, session, plan)

      const decision = await next()
      if (decision.kind !== 'enter') return decision
      if (signal.aborted) return decision
      if (plan === undefined) return decision
      /* An empty decision ends the turn only on a turn's first step; every later
       * step is reached after a step the loop kept running, so a reminder there
       * manufactures nothing. Checking the array after `next()` would be wrong
       * for another reason too: outer prepended listeners (time-context is one)
       * append their snapshot only after this listener has already returned. */
      if (decision.messages.length === 0 && step === 1) {
        /* The turn ends here, so the model never saw this plan. Do not leave the
         * window looking 'already asked', nor a hold armed by a reminder that was
         * never delivered: the next turn may still get the full brief. */
        if (plan.kind === 'hold') {
          state.holdBoundary = undefined
          state.holdRevision = undefined
          releaseHold(ctx, plan.backend, session)
        }
        return decision
      }
      /* Both kinds are injected. The first ask carries the full brief; each
       * later step of the same hold carries one line, so a step spent entirely
       * on a long tool call cannot silently pass the only ask the model gets. */
      return {
        ...decision,
        messages: [...decision.messages, reminderMessage(reminderText(plan.kind, config.maxNotebookBytes.get()))],
      }
    },
    { prepend: true },
  )

  /* Answering a write releases the hold, whichever step it arrives on.
   *
   * This listens for the `context_notes` CALL rather than watching for a new
   * revision, because the call is the only moment the two halves need to agree
   * on: `execute` runs before this listener sees the event, so the notebook the
   * backend will project is already the accepted one. A model that rewrites the
   * notebook without changing a character still counts — it re-read the state
   * and decided the record was right — which is why the test is the revision the
   * call allocated, not a difference in the text.
   *
   * Deliberately leaves `state.holdBoundary` in place: this window has not been
   * re-asked and must not look like a fresh one. The revision comparison is what
   * ends the ask (`revision > holdRevision` makes planReminder silent), and
   * clearing the boundary here would re-arm a hold for a notebook the model has
   * just rewritten. */
  ctx.on('session/event', async (session, event) => {
    if (event.type !== 'tool/call') return
    const state = states.get(session)
    if (state === undefined || state.holdBoundary === undefined) return
    const data: unknown = event.data
    if (typeof data !== 'object' || data === null) return
    if ((data as { name?: unknown }).name !== CONTEXT_NOTES_TOOL) return
    if (!isNotebookWrite(data)) return
    const revision = (await latestNotebook(session))?.revision ?? 0
    if (revision <= (state.holdRevision ?? 0)) return
    releaseHold(ctx, state.backend, session)
  })
}

/**
 * Whether one `tool/call` event is a notebook WRITE rather than a read.
 *
 * `execute` treats an absent `text` as a read, so the same distinction decides
 * whether a call can answer a hold: reading the notebook does not refresh it.
 *
 * @param data - the `tool/call` payload.
 * @returns true when the call carries replacement text.
 */
function isNotebookWrite(data: object): boolean {
  const args = (data as { arguments?: unknown }).arguments
  return typeof args === 'object' && args !== null && 'text' in args
}

/**
 * Record the hold on the backend, best-effort.
 *
 * The backend narrows structurally: a deployment served by some other
 * compaction provider keeps working, it simply gets no binding behaviour.
 *
 * @param ctx - the plugin context, for the logger.
 * @param backend - the backend this Agent's rollover will actually run on.
 * @param session - the session the hold belongs to.
 * @param plan - the hold the reminder decided on.
 */
function armHold(
  ctx: Context,
  backend: CompactionEngine | undefined,
  session: Session,
  plan: { boundary: number; revision: number },
): void {
  try {
    ;(backend as { armHold?: (session: Session, hold: { revision: number; boundary: number }) => void })?.armHold?.(
      session,
      { revision: plan.revision, boundary: plan.boundary },
    )
  } catch (error) {
    ctx.logger.warn('notes-context: cannot arm the rollover hold: %o', error)
  }
}

/**
 * Tell the backend the held write landed, so the postponed rollover may proceed.
 *
 * Best-effort for the same reason as {@link armHold}: an absent or different
 * backend simply does not hold, and a listener must never fail a step over it.
 *
 * The backend is the one recorded with the hold, not one looked up now: on DSH
 * 0.2.3 the backend belongs to the Agent's preset, and a fresh lookup could name
 * a different instance (or none) and leave the real one holding a stale write.
 *
 * @param ctx - the plugin context, for the logger.
 * @param backend - the backend the hold was armed on.
 * @param session - the session whose hold is satisfied.
 */
function releaseHold(ctx: Context, backend: CompactionEngine | undefined, session: Session): void {
  try {
    ;(backend as { releaseHold?: (session: Session) => void } | undefined)?.releaseHold?.(session)
  } catch (error) {
    ctx.logger.warn('notes-context: cannot clear the rollover hold: %o', error)
  }
}
