/**
 * Per-window rollover reminder: at the pressure threshold, ask for a fresh
 * notebook and arm the backend's hold so this step's rollover waits for the
 * write. Prepended so arming happens before the compaction listener in `next()`;
 * delivery goes through the returned decision. An empty decision ends the turn on
 * step 1, so the liveness guard checks `step` rather than `decision.messages`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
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

interface ReminderState {
  recovered: boolean
  boundary: number
  compacting: boolean
  /** Boundary the hold was armed for; keyed so a rollover cannot inherit a stale hold. */
  holdBoundary: number | undefined
  /** Revision current when armed; a higher revision satisfies the hold, even with unchanged text. */
  holdRevision: number | undefined
  thresholdKey: string | undefined
  thresholdTokens: number | undefined
  /** Backend the hold was armed on; preset-scoped since DSH 0.2.3, so release must reuse it. */
  backend: CompactionEngine | undefined
}

function newState(): ReminderState {
  return {
    recovered: false,
    boundary: -1,
    compacting: false,
    holdBoundary: undefined,
    holdRevision: undefined,
    thresholdKey: undefined,
    thresholdTokens: undefined,
    backend: undefined,
  }
}

/** Recover the boundary a resumed session starts with: first `compaction/*` marker
 * in a reverse scan; an unmatched start marks an open transaction. */
async function recoverBoundary(session: Session, state: ReminderState): Promise<void> {
  let events: readonly SessionEvent[]
  for (;;) {
    events = await readSessionSnapshot(session)
    // Rescan if the log grew during the await so the boundary cannot fall behind its listener.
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
 * Which reminder this step carries, measured with the same token-meter figure the
 * backend will judge: `hold` is the first ask, `nudge` repeats while deferred.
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
  if (state.compacting) return undefined
  /* Without a durable routed target the parent cannot compact. */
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
        /* Lock before deriving the band so reminder and backend judge the same number. */
        lockAbsoluteTrigger(ctx, backend, contextWindow, routed)
      }
      /* Re-read after the lock, which replaced the engine's resolved config. */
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
    state.thresholdKey = key
  }
  const thresholdTokens = state.thresholdTokens
  if (thresholdTokens === undefined) return undefined

  if (tokens < thresholdTokens) return undefined

  const revision = (await latestNotebook(session))?.revision ?? 0

  /* Arm the hold now so `compactIfNeeded` declines this rollover until the write lands. */
  if (state.holdBoundary !== state.boundary) {
    state.holdBoundary = state.boundary
    state.holdRevision = revision
    state.backend = backend
    return { kind: 'hold', boundary: state.boundary, revision, backend }
  }

  /* Re-ask on every deferred step; re-arming never resets the backend's deferral budget. */
  if (revision > (state.holdRevision ?? 0)) return undefined
  /* An answered or expired hold stays silent; probe live state because holdBoundary
   * cannot tell expiry, and keep nudging for backends without the probe. */
  if (holdIsArmed(backend, session) === false) return undefined
  return { kind: 'nudge', boundary: state.boundary, revision, backend }
}

function holdIsArmed(backend: CompactionEngine, session: Session): boolean | undefined {
  const probe = (backend as { hasHold?: (session: Session) => boolean }).hasHold
  if (typeof probe !== 'function') return undefined
  try {
    return probe.call(backend, session)
  } catch {
    return undefined
  }
}

/** Best-effort: a backend without `lockThreshold` keeps its ratio. */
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

function policySourceOf(backend: CompactionEngine): PressurePolicySource | undefined {
  const config: unknown = (backend as { readonly config?: unknown }).config
  return asPressurePolicySource(config)
}

export function registerNotesReminder(ctx: Context, config: NotesLiveConfig): void {
  const states = new WeakMap<Session, ReminderState>()
  let warnedNoEngine = false
  const warnNoEngine = (): void => {
    if (warnedNoEngine) return
    warnedNoEngine = true
    ctx.logger.warn(
      'notes-context: this Agent resolves no compaction backend with a readable pressure policy; the rollover reminder is disabled',
    )
  }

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

  /* Track boundaries as created so the common path never re-scans. */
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

      /* Arm before `next()` so this step's rollover cannot bank a stale notebook. */
      if (plan?.kind === 'hold') armHold(ctx, plan.backend, session, plan)

      const decision = await next()
      if (decision.kind !== 'enter') return decision
      if (signal.aborted) return decision
      if (plan === undefined) return decision
      /* Only step 1 can end a turn on an empty decision; outer prepended listeners
       * may append after `next()`, so check `step` rather than the array. */
      if (decision.messages.length === 0 && step === 1) {
        /* The plan was not delivered; clear it so the next turn can get the full brief. */
        if (plan.kind === 'hold') {
          state.holdBoundary = undefined
          state.holdRevision = undefined
          releaseHold(ctx, plan.backend, session)
        }
        return decision
      }
      return {
        ...decision,
        messages: [...decision.messages, reminderMessage(reminderText(plan.kind, config.maxNotebookBytes.get()))],
      }
    },
    { prepend: true },
  )

  /* A write answers the hold once its allocated revision exceeds the armed one;
   * `execute` already ran so it is accepted. Leave `holdBoundary` in place so this
   * window is not treated as fresh and the hold is not re-armed. */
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

function isNotebookWrite(data: object): boolean {
  const args = (data as { arguments?: unknown }).arguments
  return typeof args === 'object' && args !== null && 'text' in args
}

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

/** Release on the same backend instance it was armed on; a fresh lookup could differ. */
function releaseHold(ctx: Context, backend: CompactionEngine | undefined, session: Session): void {
  try {
    ;(backend as { releaseHold?: (session: Session) => void } | undefined)?.releaseHold?.(session)
  } catch (error) {
    ctx.logger.warn('notes-context: cannot clear the rollover hold: %o', error)
  }
}
