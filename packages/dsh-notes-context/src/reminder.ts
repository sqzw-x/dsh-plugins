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
 * That same array is the loop's turn-liveness test
 * (`dsh-agent-loop/lib/index.js:962-966`): a decision with no messages ends the
 * turn, so a listener that appends unconditionally manufactures a step — and
 * keeps manufacturing them, one per reminder — instead of letting the agent go
 * idle. The injection here is therefore gated on the loop having decided to
 * enter the step for its own reasons, which makes them incapable of changing
 * any turn's outcome.
 *
 * @module dsh-notes-context/reminder
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionSeq as toSessionSeq } from '@deepseek-ai/dsh-session'
/* Type-only, erased at build time: loads `dsh-token-meter`'s `Context`
 * augmentation so `ctx.tokenMeter` is typed. The runtime service is supplied by
 * whatever mounts the meter. */
import type {} from '@deepseek-ai/dsh-token-meter'
import { reminderText, type ReminderKind } from './brief.ts'
import type { Config as NotesLiveConfig } from './config.ts'
import { asPressurePolicySource, readPressurePolicy, resolveThresholdTokens } from './engine.ts'
import type { PressurePolicySource } from './engine.ts'
import { reminderMessage } from './inject.ts'
import { latestNotebook } from './notebook.ts'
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
	}
}

/**
 * Recover the rollover boundary a resumed or already-running session starts
 * with, so "once per window" is not reset by a process restart.
 *
 * A single newest-to-oldest scan for the latest `compaction/*` marker, run at
 * most once per session. It mirrors the parent's own
 * `inspectCompactionEntryState` (`dsh-compaction-basic/lib/index.js:704-736`),
 * which performs the identical reverse scan on a live session, and — like
 * `dsh-tool-skill/lib/index.js:331-350` — accepts the `@deprecated` log read
 * because the async persisted-session query path is wrong for a step boundary.
 *
 * The first `compaction/*` marker found is decisive: an unmatched
 * `compaction/start` means a transaction is open, and a `compaction/end` means
 * the newest boundary is that end.
 *
 * @param session - the live session to scan.
 * @param state - the record to populate.
 */
function recoverBoundary(session: Session, state: ReminderState): void {
	state.recovered = true
	for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
		const event = session.eventAt(toSessionSeq(seq))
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
	session: Session,
	state: ReminderState,
	config: NotesLiveConfig,
	signal: AbortSignal,
	warnNoEngine: () => void,
): Promise<{ kind: ReminderKind; boundary: number; revision: number } | undefined> {
	if (!config.enabled.get() || !config.reminderEnabled.get()) return undefined
	/* A compaction transaction is open; the window it opens does not exist yet. */
	if (state.compacting) return undefined
	/* Mirrors the parent's `routedTarget()` (:743-750): without a durable routed
	 * target the parent cannot compact at all, so there is no boundary to warn
	 * about and no threshold to measure against. */
	const routed = session.requestHeader()?.config
	if (routed === undefined || routed.provider.length === 0 || routed.model.length === 0) return undefined

	const source = mountedPolicySource(ctx)
	if (source === undefined) {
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
				lockAbsoluteTrigger(ctx, contextWindow, routed)
			}
			/* Re-read the policy: the lock above replaced the engine's resolved
			 * config with one carrying this window's ratio, and the band must
			 * derive from the number the backend will actually judge. The
			 * snapshot taken before the lock predates that replacement, so using
			 * it would schedule a window's reminder against the configured
			 * default ratio — far above the locked trigger, and therefore never
			 * delivered before the rollover it is meant to precede. */
			const policy = readPressurePolicy(mountedPolicySource(ctx) ?? source, routed.provider, routed.model)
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
	if (!config.holdUntilNotebook.get()) return undefined

	const revision = latestNotebook(session)?.revision ?? 0

	/* The backend is going to compact on this very step unless it is held. Asking
	 * here, arming the hold, and letting `compactIfNeeded` decline is what makes
	 * the write and the rollover adjacent events rather than two clocks that
	 * nearly agree. */
	if (state.holdBoundary !== state.boundary) {
		/* First ask of this window, and the only one carrying the full brief. */
		state.holdBoundary = state.boundary
		state.holdRevision = revision
		state.remindedBoundary = state.boundary
		return { kind: 'hold', boundary: state.boundary, revision }
	}

	/* The hold is armed and unanswered. Re-ask on every deferred step — one line,
	 * because the brief above is already in context — so a step the model spends
	 * entirely on a long tool call does not silently pass the only ask it gets.
	 * Re-arming does NOT reset the backend's deferral budget: `armHold` touches the
	 * hold only, never the counter, so this cannot become an unbounded postponement. */
	if (revision > (state.holdRevision ?? 0)) return undefined
	return { kind: 'nudge', boundary: state.boundary, revision }
}

/**
 * Ask the mounted backend to pin its absolute trigger for this window.
 *
 * Best-effort by design: the backend narrows structurally, so a backend that
 * does not expose {@link NotesCompactionEngine.lockThreshold} simply keeps its
 * ratio, and a lock that throws must not abort the step that is being admitted.
 *
 * @param ctx - context holding the optional compaction service.
 * @param contextWindow - the adapter-declared window, in tokens.
 * @param routed - the routed provider and model whose window this is.
 */
function lockAbsoluteTrigger(
	ctx: Context,
	contextWindow: number,
	routed: { provider: string; model: string },
): void {
	const service = ctx.get('compaction') as { lockThreshold?: (window: number, target: unknown) => boolean } | undefined
	try {
		service?.lockThreshold?.(contextWindow, routed)
	} catch (error) {
		ctx.logger.warn('notes-context: cannot lock the absolute rollover trigger: %o', error)
	}
}

/**
 * Read the mounted compaction backend's resolved pressure policy.
 *
 * `ctx.compaction` is typed as the abstract `CompactionEngine`, which exposes
 * no policy at all — the resolved defaults live on `BasicCompactionEngine`'s
 * public `config` and are materialised in its constructor from private
 * defaults (`dsh-compaction-basic/lib/index.js:59-124`). Narrowing
 * structurally, rather than casting to a concrete class, keeps this honest: a
 * backend that does not expose these fields simply has no predictable band, and
 * the reminder declines to guess one.
 *
 * @param ctx - the context holding the optional compaction service.
 * @returns the policy source, or `undefined` when the mounted backend exposes none.
 */
function mountedPolicySource(ctx: Context): PressurePolicySource | undefined {
	const service = ctx.get('compaction')
	if (service === undefined) return undefined
	const config: unknown = (service as { readonly config?: unknown }).config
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
	/** The mounted backend exposes no readable policy; say so once, not once per step. */
	const warnNoEngine = (): void => {
		if (warnedNoEngine) return
		warnedNoEngine = true
		ctx.logger.warn(
			'notes-context: the mounted compaction engine exposes no readable pressure policy; the rollover reminder is disabled',
		)
	}

	/** The session's record, recovering its boundary on first sight. */
	const stateOf = (session: Session): ReminderState => {
		let state = states.get(session)
		if (state === undefined) {
			state = newState()
			states.set(session, state)
		}
		if (!state.recovered) recoverBoundary(session, state)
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
		async ({ agent, signal }, next) => {
			const session = agent.session
			const state = stateOf(session)

			let plan: { kind: ReminderKind; boundary: number; revision: number } | undefined
			try {
				plan = signal.aborted
					? undefined
					: await planReminder(ctx, session, state, config, signal, warnNoEngine)
			} catch (error) {
				ctx.logger.warn('notes-context: rollover reminder check failed: %o', error)
			}

			/* Arm the hold BEFORE the rest of the waterfall runs, because that is
			 * where the backend's pressure listener calls `compactIfNeeded` and
			 * asks whether it may proceed. Arming after `next()` would let the
			 * rollover of this very step bank a notebook the reminder is about to
			 * declare stale — the gap this plugin exists to close. */
			if (plan?.kind === 'hold') armHold(ctx, session, plan)

			const decision = await next()
			if (decision.kind !== 'enter') return decision
			if (signal.aborted) return decision
			/* Never manufacture a step: an empty decision is how the loop ends a
			 * turn and how it declines to open one (`dsh-agent-loop:962-966`). */
			if (decision.messages.length === 0) return decision

			if (plan === undefined) return decision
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

	/* Answering a write clears the hold, whichever step it arrives on.
	 *
	 * This listens for the `context_notes` CALL rather than watching for a new
	 * revision, because the call is the only moment the two halves need to agree
	 * on: `execute` runs before this listener sees the event, so the notebook the
	 * backend will project is already the accepted one. A model that rewrites the
	 * notebook without changing a character still counts — it re-read the state
	 * and decided the record was right — which is why the test is the revision the
	 * call allocated, not a difference in the text. */
	ctx.on('session/event', (session, event) => {
		if (event.type !== 'tool/call') return
		const state = states.get(session)
		if (state === undefined || state.holdBoundary === undefined) return
		const data: unknown = event.data
		if (typeof data !== 'object' || data === null) return
		if ((data as { name?: unknown }).name !== CONTEXT_NOTES_TOOL) return
		if (!isNotebookWrite(data)) return
		const revision = latestNotebook(session)?.revision ?? 0
		if (revision <= (state.holdRevision ?? 0)) return
		state.holdBoundary = undefined
		releaseHold(ctx, session)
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
 * The backend narrows structurally: a deployment that mounts a different
 * compaction provider keeps working, it simply gets no binding behaviour.
 *
 * @param ctx - context holding the optional compaction service.
 * @param session - the session the hold belongs to.
 * @param plan - the hold the reminder decided on.
 */
function armHold(
	ctx: Context,
	session: Session,
	plan: { boundary: number; revision: number },
): void {
	const service = ctx.get('compaction') as
		| { armHold?: (session: Session, hold: { revision: number; boundary: number }) => void }
		| undefined
	try {
		service?.armHold?.(session, { revision: plan.revision, boundary: plan.boundary })
	} catch (error) {
		ctx.logger.warn('notes-context: cannot arm the rollover hold: %o', error)
	}
}

/**
 * Tell the backend the held write landed, so the postponed rollover may proceed.
 *
 * Best-effort for the same reason as {@link armHold}: an unmounted or different
 * backend simply does not hold, and a listener must never fail a step over it.
 *
 * @param ctx - context holding the optional compaction service.
 * @param session - the session whose hold is satisfied.
 */
function releaseHold(ctx: Context, session: Session): void {
	const service = ctx.get('compaction') as { releaseHold?: (session: Session) => void } | undefined
	try {
		service?.releaseHold?.(session)
	} catch (error) {
		ctx.logger.warn('notes-context: cannot clear the rollover hold: %o', error)
	}
}
