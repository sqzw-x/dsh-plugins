/**
 * Zero-LLM compaction engine. `summarize` is the parent's sole late-bound hook
 * and returns the rollover template plus the session notebook (falling back to
 * the parent's LLM summary when no notebook exists); the parent keeps the
 * transaction and shrink guard, so {@link projectionCap} shrinks the projection
 * for small spans. The class inherits the parent's schema so volatile handles
 * pass by reference, gates pressure rollovers behind a notebook hold, and locks
 * the absolute trigger onto the resolved, window-dependent policy.
 */
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ContentBlock, Message, RequestMessage, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-token-meter'
import {
  baseEngineConfig,
  DEFAULT_KEEP_RECENT_TOKENS,
  resolveReserveTokens,
  type Config as NotesLiveConfig,
} from './config.ts'
import { decideHold } from './hold.ts'
import type { ArmedHold } from './hold.ts'
import { notebookBlock } from './inject.ts'
import { latestNotebook, CONTEXT_NOTES_TOOL_NAME, type NotebookState } from './notebook.ts'
import { scopedCompactionFor } from './preset.ts'

/** Structural mirror of the parent's unexported `SummarizationInput`; the override checks the signature. */
interface StaticSummarizationInput {
  /** Tool schemas, reused for prefix-cache alignment. */
  readonly tools?: readonly ToolSchema[]
  /** System head followed by the shadowed region in surface order. */
  readonly messages: readonly RequestMessage[]
  /** Request-scale estimate added by DSH 0.4; unused here (projection sizes from shadowed messages). */
  readonly inputTokens?: number
}

/** Structural mirror of the parent's unmarked `SummaryResult` arm. */
type StaticSummaryResult = {
  summary: ContentBlock[]
  /** Durable `compaction/summary` labels. */
  provider: string
  model: string
  /** Absent on the static arm: no generation happened. */
  maxTokens?: number
  /** Absent on the static arm: no provider was called. */
  usage?: TokenUsage
} & (
  | {
      /** Complete provider output before the text-only projection. */
      rawOutput: ContentBlock[]
      /** Set only when the parent's summarizer ran; a static rollover must not claim an LLM call. */
      llmStreamCall: true
    }
  | {
      /** This engine's checkpoint body; an unmarked result's output is its summary. */
      rawOutput?: ContentBlock[]
      llmStreamCall?: never
    }
)

/** Consecutive rollovers an unanswered notebook hold may postpone. */
const HOLD_MAX_DEFERS = 4

/** Appended after a notebook truncated to a configured cap below the byte bound. */
const TRUNCATION_NOTE = `\n[notebook truncated to the configured summary cap; read ${CONTEXT_NOTES_TOOL_NAME} for the full text]`

function isPolicyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a policy value is the parent schema's empty default collection. */
function isEmptyPolicyCollection(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0
  return isPolicyRecord(value) && Object.keys(value).length === 0
}

/**
 * Whether a resolved preset policy has non-stock retention/quote tuning;
 * resolution cannot distinguish a stock `retainTail: false` from a profile's.
 */
function presetRetentionTuned(config: Record<string, unknown>): boolean {
  if (config['retainTail'] === true) return true
  if (config['retainTokens'] !== undefined) return true
  if (typeof config['retainRatio'] === 'number' && config['retainRatio'] !== 0.16) return true
  if (typeof config['quoteRatio'] === 'number' && config['quoteRatio'] !== 0.16) return true
  if (typeof config['quoteTokens'] === 'number' && config['quoteTokens'] !== 32768) return true
  if (config['quoteBeforeSummary'] === true || config['includeFailedToolCalls'] === true) return true
  return false
}

/** The two pressure fields the parent's `resolveCompactSpec` uses to derive `thresholdTokens`. */
export interface PressurePolicy {
  /** Window fraction for pressure; the parent defaults to `0.9` on DSH 0.4+ (`0.8` before). */
  readonly thresholdRatio: number
  /** Pressure headroom; the parent defaults to `32768` on DSH 0.4+ (`65536` before). */
  readonly headroomTokens: number
  /** Whether the threshold also subtracts the routed output reservation (DSH through 0.3). */
  readonly deductsOutputReservation?: boolean
}

/** One exact provider/model pressure override, structurally compatible with the parent's policy table. */
export interface PressurePolicyOverride {
  readonly provider: string
  readonly model: string
  readonly thresholdRatio?: number
  readonly headroomTokens?: number
}

/** Structural view of `BasicCompactionEngine`'s resolved config. */
export interface PressurePolicySource {
  readonly thresholdRatio: number
  readonly headroomTokens: number
  readonly deductsOutputReservation?: boolean
  readonly modelPolicies?: readonly PressurePolicyOverride[]
}

/** Narrow an arbitrary value (typically `ctx.compaction.config`) to a pressure policy source. */
export function asPressurePolicySource(value: unknown): PressurePolicySource | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const thresholdRatio = record['thresholdRatio']
  const headroomTokens = record['headroomTokens']
  if (typeof thresholdRatio !== 'number' || !Number.isFinite(thresholdRatio)) return undefined
  if (typeof headroomTokens !== 'number' || !Number.isFinite(headroomTokens)) return undefined
  const modelPolicies = record['modelPolicies']
  /* DSH 0.4 resolved configs gained `retainTail`; its presence marks the newer
   * pressure formula, which no longer subtracts the output reservation. */
  const deductsOutputReservation = !('retainTail' in record)
  return {
    thresholdRatio,
    headroomTokens,
    deductsOutputReservation,
    ...(Array.isArray(modelPolicies) ? { modelPolicies: modelPolicies as readonly PressurePolicyOverride[] } : {}),
  }
}

/** Merge an exact-target override over the resolved default policy, as the parent does. */
export function readPressurePolicy(source: PressurePolicySource, provider: string, model: string): PressurePolicy {
  const override = source.modelPolicies?.find((policy) => policy.provider === provider && policy.model === model)
  return {
    thresholdRatio: override?.thresholdRatio ?? source.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? source.headroomTokens,
    deductsOutputReservation: source.deductsOutputReservation ?? false,
  }
}

/**
 * Derive the pressure threshold like the parent's `resolveCompactSpec`:
 * `floor(min(window * thresholdRatio, budget - headroomTokens))`, where
 * `budget` is `window - reservedCompletionTokens` before DSH 0.4. Returns
 * `undefined` rather than throwing when no positive budget exists (a step is
 * being admitted).
 */
export function resolveThresholdTokens(
  policy: PressurePolicy,
  contextWindow: number,
  reservedCompletionTokens: number,
): number | undefined {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) return undefined
  const deductsOutputReservation = policy.deductsOutputReservation === true
  if (deductsOutputReservation) {
    if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) return undefined
  }
  const messageBudgetTokens = deductsOutputReservation ? contextWindow - reservedCompletionTokens : contextWindow
  if (messageBudgetTokens <= 0) return undefined
  const pressureBudgetTokens = messageBudgetTokens - policy.headroomTokens
  if (pressureBudgetTokens <= 0) return undefined
  return Math.floor(Math.min(contextWindow * policy.thresholdRatio, pressureBudgetTokens))
}

/** Bound text to a character cap without splitting a surrogate pair. */
function capChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 0) return TRUNCATION_NOTE.trimStart()
  let end = maxChars
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}${TRUNCATION_NOTE}`
}

/** Composed config: base knobs as plain values, plugin fields as live handles. */
export type NotesCompactionEngineConfig = BasicCompactionConfig & NotesLiveConfig

/** Compaction backend whose summary is the static rollover template plus the session notebook. */
export class NotesCompactionEngine extends BasicCompactionEngine {
  /** Live composed config; plugin fields are volatile handles. Named `notes` because `config` is the parent's policy. */
  notes!: NotesCompactionEngineConfig

  /** Inherit the parent's dependency set so hosts with fewer services keep mounting this engine. */
  static override inject = BasicCompactionEngine.inject

  constructor(ctx: Context, config: NotesCompactionEngineConfig) {
    super(ctx, baseEngineConfig(config))
    this.attachNotes(config)
  }

  /** The last `provider/model` whose absolute trigger was locked into {@link config}. */
  private lockedTarget: string | undefined

  /** Wired once, by the constructor or by {@link attachNotes} during adoption. */
  private attached = false

  /** Wire own state, boundary listener and policy overlay; called by the constructor and by adoption. Idempotent. */
  attachNotes(config: NotesCompactionEngineConfig, adopted = false): void {
    if (this.attached) return
    this.attached = true
    this.notes = config
    this.holds = new WeakMap()
    this.holdDefers = new WeakMap()
    this.lockedTarget = undefined
    this.rebasePolicy(config, adopted)
    this.ctx.on('session/event', (session, event) => {
      /* A boundary closes the hold's window; drop it so a stale hold cannot
       * postpone a later rollover whose reminder may never run. */
      if (event.type !== 'compaction/end') return
      this.holds.delete(session)
      this.holdDefers.delete(session)
    })
  }

  /**
   * Overlay this row's base knobs on the instance's resolved policy. When
   * adopted and this row left retention silent, preserve a preset's tuned
   * retention; don't let empty collection defaults erase non-empty preset
   * policies. Delete the losing `retainRatio`/`retainTokens` form (no re-validation).
   */
  private rebasePolicy(config: NotesCompactionEngineConfig, adopted: boolean): void {
    const base = baseEngineConfig(config) as Record<string, unknown>
    const current = this.config as unknown as Record<string, unknown>
    const raw = config as unknown as Record<string, unknown>
    const keepRecent = config.keepRecentTokens.get()
    const explicitRetention =
      typeof raw['retainTail'] === 'boolean' ||
      raw['retainTokens'] !== undefined ||
      raw['retainRatio'] !== undefined ||
      keepRecent !== DEFAULT_KEEP_RECENT_TOKENS
    const preservePresetRetention = adopted && !explicitRetention && presetRetentionTuned(current)
    const next: Record<string, unknown> = { ...current }
    for (const [key, value] of Object.entries(base)) {
      if (preservePresetRetention && (key === 'retainTail' || key === 'retainTokens' || key === 'retainRatio')) {
        continue
      }
      if (adopted && isEmptyPolicyCollection(value) && !isEmptyPolicyCollection(current[key])) continue
      next[key] = value
    }
    const appliedRetainTokens = !preservePresetRetention && base['retainTokens'] !== undefined
    const appliedRetainRatio = !preservePresetRetention && base['retainRatio'] !== undefined
    if (appliedRetainTokens) delete next['retainRatio']
    else if (appliedRetainRatio) delete next['retainTokens']
    /* The parent resolves this object once and then only reads it; freezing the
     * replacement keeps a stray write from silently changing the trigger. */
    ;(this as unknown as { config: unknown }).config = Object.freeze(next)
  }

  /** Holds armed by the reminder, one per session; checked before compacting. */
  private holds!: WeakMap<Session, ArmedHold>

  /** Per-session postponement count; bounds how long an unwritten notebook can delay rollover. */
  private holdDefers!: WeakMap<Session, number>

  /** Register the hold this session's reminder injected. */
  armHold(session: Session, hold: ArmedHold): void {
    this.holds.set(session, hold)
  }

  /** Release the hold once a write answers it; the next rollover re-reads the notebook. */
  releaseHold(session: Session): void {
    this.holds.delete(session)
    this.holdDefers.delete(session)
  }

  /** Whether a live hold is armed for this session (used by the reminder after budget expiry). */
  hasHold(session: Session): boolean {
    return this.holds.has(session)
  }

  /** Test seam for the protected `summarize` hook (whose fallback needs no provider). */
  summarizeForTest(input: StaticSummarizationInput, agent: Agent): Promise<StaticSummaryResult> {
    return this.summarize(input, agent)
  }

  /** Test seam for {@link heldForNotebook}. */
  heldForTest(session: Session, signal: AbortSignal): Promise<boolean> {
    return this.heldForNotebook(session, signal)
  }

  /**
   * Whether a pressure rollover must wait for the writer. Never called for
   * context-overflow recovery: postponing that would trade a stale notebook for
   * a failed turn.
   */
  private async heldForNotebook(session: Session, signal: AbortSignal): Promise<boolean> {
    const hold = this.holds.get(session)
    const decision = decideHold({
      hold,
      /* Master switch gates the hold too: when switched off live, existing holds stop postponing. */
      enabled: this.notes.enabled.get(),
      revision: (await latestNotebook(session))?.revision ?? 0,
      defers: this.holdDefers.get(session) ?? 0,
      maxDefers: HOLD_MAX_DEFERS,
      aborted: signal.aborted,
    })
    if (decision.action === 'compact') {
      if (hold !== undefined) this.holds.delete(session)
      return false
    }
    if (decision.action === 'expire') {
      this.ctx.logger.warn(
        'notes-context: rollover holds for an unwritten notebook went unanswered %d times; compacting with revision %d',
        HOLD_MAX_DEFERS,
        hold?.revision ?? 0,
      )
      this.holds.delete(session)
      this.holdDefers.set(session, 0)
      return false
    }
    this.holdDefers.set(session, decision.defers)
    this.ctx.logger.debug(
      'notes-context: rollover postponed (%d/%d) until notebook revision above %d is written',
      decision.defers,
      HOLD_MAX_DEFERS,
      hold?.revision ?? 0,
    )
    return true
  }

  /**
   * Pin the absolute trigger for one routed target, once per provider/model,
   * by swapping in a ratio computed from the resolved window. `headroomTokens`
   * is the reserve cushion itself, never `window - desired`: the parent applies
   * it as a second ceiling, and older hosts also subtract the output reservation.
   */
  lockThreshold(contextWindow: number, target: { provider: string; model: string }): boolean {
    const trigger = this.notes.thresholdTokens?.get()
    if (trigger === undefined || !Number.isFinite(trigger) || trigger <= 0) return false
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return false
    const key = `${target.provider}/${target.model}`
    if (this.lockedTarget === key) return true
    /* Cap the trigger at the window less the reserve, mirroring the parent's guard. */
    const reserve = resolveReserveTokens(contextWindow, this.notes.reserveTokens?.get())
    const desired = Math.min(trigger, contextWindow - reserve)
    if (desired <= 0) return false
    const next = {
      ...this.config,
      thresholdRatio: desired / contextWindow,
      /* The cushion, not `contextWindow - desired`; see the docblock above. */
      headroomTokens: reserve,
    }
    ;(this as { config: unknown }).config = next
    this.ctx.logger.debug(
      'notes-context: rollover trigger requested at %d tokens (window %d, reserve %d)',
      desired,
      contextWindow,
      reserve,
    )
    this.lockedTarget = key
    return true
  }

  /**
   * Postpone a pressure rollover while its notebook hold is unanswered; the
   * single entry point for every automatic trigger. Context-overflow is never
   * held, and an Agent served by a preset-scoped backend stands down.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: 'pressure' | 'context-overflow',
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<BasicCompactionEngine['compactIfNeeded']>>> {
    /* One Agent, one backend: if the Agent queries a preset-scoped instance,
     * this profile-level engine stands down rather than racing it. */
    const scoped = scopedCompactionFor(this.ctx, agent)
    if (scoped !== undefined && scoped !== this) return null
    if (trigger === 'pressure' && (await this.heldForNotebook(agent.session, signal))) return null
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /** Produce the static rollover checkpoint; the notebook is read from the session log, not the replay. */
  protected override async summarize(
    input: StaticSummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<StaticSummaryResult> {
    signal?.throwIfAborted()
    const notebook = await latestNotebook(agent.session)
    signal?.throwIfAborted()
    if (notebook === undefined) {
      /* No notebook means no state to carry forward; use the parent's summary. */
      this.ctx.logger.debug(
        'notes-context: no notebook on record; falling back to the parent summarizer over %d replayed messages',
        input.messages.length,
      )
      return this.noNotebookFallback(input, agent, signal)
    }
    this.ctx.logger.debug(
      'notes-context: static rollover over %d replayed messages (notebook revision %s)',
      input.messages.length,
      notebook.revision,
    )
    const summary: ContentBlock[] = [{ type: 'text', text: this.staticSummary(notebook, this.projectionCap(input)) }]
    signal?.throwIfAborted()
    return {
      summary,
      provider: this.notes.staticProvider.get(),
      model: this.notes.staticModel.get(),
    }
  }

  /** Restore the parent's one-shot LLM summary when no notebook exists; failures propagate. */
  private noNotebookFallback(
    input: StaticSummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<StaticSummaryResult> {
    /* 0.4's parent type carries `inputTokens`; older hosts do not supply it and neither path reads it. */
    return super.summarize(input as StaticSummarizationInput & { readonly inputTokens: number }, agent, signal)
  }

  /** Compose the checkpoint body from live handles, at the point of use. */
  private staticSummary(notebook: NotebookState, maxChars: number): string {
    const rolloverText = this.notes.rolloverText.get()
    const capped = capChars(notebook.text, maxChars)
    return `${rolloverText}\n\n${notebookBlock(capped)}`
  }

  /**
   * Lower the projection cap when the notebook would be too large a share of
   * the shadowed span for the shrink guard. Sizes from replayed messages, not
   * request-wide `inputTokens` (which includes tools and a request-scale factor).
   */
  private projectionCap(input: StaticSummarizationInput): number {
    const configured = this.notes.notebookSummaryMaxChars.get()
    const shadowedTokens = this.estimateInputTokens(input.messages)
    if (shadowedTokens === undefined) return configured
    // One third of the input, less the frame (preamble, tags, warning block),
    // converted at the estimator's own 4 characters per token.
    const budgetTokens = Math.floor(shadowedTokens / 3) - 400
    if (budgetTokens <= 0) return 0
    return Math.min(configured, budgetTokens * 4)
  }

  /** Estimate replayed input tokens with the same meter that prices the checkpoint. */
  private estimateInputTokens(messages: readonly RequestMessage[]): number | undefined {
    try {
      let total = 0
      for (const message of messages) {
        total += this.ctx.tokenMeter.estimateMessage(message as unknown as Message)
      }
      return Number.isFinite(total) ? total : undefined
    } catch {
      return undefined
    }
  }

  /** Effective pressure policy for one routed target, from the parent's resolved config. */
  resolvePressurePolicy(provider: string, model: string): PressurePolicy {
    return readPressurePolicy(this.config, provider, model)
  }
}
