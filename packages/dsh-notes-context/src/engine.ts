/**
 * The zero-LLM rollover engine.
 *
 * ## What this class changes, and what it deliberately does not
 *
 * `BasicCompactionEngine` reaches its summarizer through `regionDependencies()`
 * (`dsh-compaction-basic/lib/index.js:1013-1024`), whose `summarize` entry is the
 * arrow `(input, owner, abort) => this.summarize(input, owner, abort)`. That is a
 * late-bound property read on `this`, so overriding `summarize` replaces the
 * summarizer for **every** entry point — `compactIfNeeded` (pressure and
 * context-overflow), `compactNow`, and a direct `compactRegion` call — while the
 * parent keeps owning range selection, retention, tool-call pairing, the durable
 * compaction lock, and the `compaction/*` transaction.
 *
 * `summarize` is the documented sole subclass hook
 * (`dsh-compaction-basic/lib/types/index.d.ts:20-23`). Everything else stays the
 * parent's, apart from the thin `compactIfNeeded` gate below that postpones a
 * pressure rollover for an unanswered notebook hold.
 *
 * ## The summary is static, and that is the feature
 *
 * The returned `SummaryResult` is the configured rollover text plus the
 * session's own persistent notebook. No model call is made, so a rollover
 * cannot hallucinate, cannot fail on a provider error, and costs nothing. This
 * module therefore never reads `this.ctx.llm`; that is asserted in prose here
 * and by the absence of any `llm` use below.
 *
 * What lands on the surface is not this text verbatim: the parent frames the
 * returned summary with its own checkpoint preamble and `<compacted-summary>`
 * tags (`dsh-compaction-basic/lib/index.js:344-355`, applied at `:596-599`).
 * That framing belongs to the private compaction transaction and cannot be
 * replaced without reimplementing the transaction; this engine chooses only the
 * body inside it.
 *
 * ## The agent is supplied; it is not captured
 *
 * `summarize` receives the owning `Agent` as its second positional argument on
 * every path, because `compactSurfaceRegion` passes `agent` as `summarizeCompaction`'s
 * `agent` parameter (`:478`) and that function calls
 * `dependencies.summarize(prepared.input, agent, signal)` (`:587`). No
 * `WeakMap` capture inside an overridden `compactRegion` is needed — and such a
 * capture would in fact be *wrong*, because `compactNow` calls
 * `compactSurfaceRegion` directly (`:994`) and so never passes through
 * `compactRegion` at all. See the module test notes in `test/` for the
 * executable proof.
 *
 * ## The parent's shrink guard: the exact condition
 *
 * After `summarize` returns, the parent prices the framed checkpoint and rejects
 * it when that price is not smaller than the shadowed span:
 *
 * ```
 * // dsh-compaction-basic/lib/index.js:601
 * if (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) throw new Error(
 *   `summary is not smaller than the shadowed content (...)`);
 * ```
 *
 * The framed price is the parent's checkpoint preamble (300 chars) plus the
 * `<compacted-summary>` tags plus this engine's rollover template plus the
 * notebook projection. Measured with the harness's own estimator
 * (`@deepseek-ai/dsh-token-meter/estimate`; 4 chars/token plus 4 per block) the
 * frame alone is **225 tokens**, and a notebook at the 16,384-character default
 * cap adds about 4,096. That is the worst case, not the usual one:
 * {@link projectionCap} lowers the cap for the rollover whenever one third of the
 * shadowed input is smaller, so the projection tracks the span it replaces
 * instead of being a fixed cost. The shadowed span is
 * `thresholdTokens - retainTokens`, which at this plugin's defaults is still
 * hundreds of thousands of tokens on an ordinary window (on DSH 0.4 with its
 * thresholdRatio 0.9 it is ~0.9 × window − 20000; the pre-0.4 parent's
 * thresholdRatio 0.8 and ratio retention produced similarly large spans).
 *
 * The band measurements below were taken against DSH 0.3, whose parent deducted
 * the routed output reservation and defaulted `headroomTokens` to 65536. DSH 0.4
 * removed that deduction and defaults `headroomTokens` to 32768; the guard
 * itself is unchanged, and {@link projectionCap} still sizes from the shadowed
 * messages rather than the full request input so the comparison stays honest
 * on small windows and in quote mode.
 *
 * So the guard is reachable only once the shadowed span itself becomes tiny — and
 * the parent's fixed `headroomTokens` (65536) makes that a narrow band rather
 * than a smooth function of window size. Working in
 * `messageBudgetTokens = contextWindow - reservedCompletionTokens`, the shadowed
 * span at the moment a rollover first becomes eligible is
 * `0.84 * messageBudgetTokens - 65536`. With the adaptive cap the framed price
 * shrinks with that span, so the guard stops being a cliff: the projection is
 * truncated to a third of the input rather than the rollover being refused. The
 * numbers below describe a fixed 738-token projection (the pre-adaptive 2,048
 * character cap) and are kept as the measurement of the guard itself. At the
 * defaults:
 *
 * - `messageBudgetTokens` below ~78,020 never reaches the guard: either the
 *   pressure budget is non-positive, or `retainTokens` is not below the
 *   threshold, and the parent throws `TargetPressureConfigError` instead — which
 *   the automatic listener logs once per route (`:844-847`).
 * - Inside the band the selected span collapses to a single node of a few
 *   hundred tokens, because `retainTokens` has grown almost to equal the
 *   threshold, and the guard rejects the summary.
 * - Every larger window is safe by a very wide margin.
 *
 * The band is stated in `messageBudgetTokens` so it holds whatever the reserve
 * is. **For the deployed route that reserve is 0**, measured against the real
 * transaction rather than inferred: for a routed request whose header declares
 * no `maxTokens` and whose adapter declares no `defaultMaxTokens`, the guard
 * fired at `contextWindow` 78,500 and 78,896 when the fixed cost was 738 tokens
 * (the earlier 2,048-character cap; selected spans of ~260 and ~737 tokens), and
 * every trial from 100,000 upward succeeded. At the current 16,384-character
 * bound the same arithmetic puts that upper edge at ~83,163: the band is wider
 * because the fixed cost is larger, and it is still nowhere near an ordinary
 * window. Had the reserve been 65536 the engine would have thrown
 * `TargetPressureConfigError` at those same sizes instead, because
 * `contextWindow - 2 * 65536` is negative there.
 *
 * The engine's own `maxTokens` policy default of 65536 — readable as
 * `engine.config.maxTokens` — is **not** that reserve.
 * `reservedCompletionTokens(agent, defaultMaxTokens)` (`:757-760`) consults the
 * routed request's envelope and the *adapter's* declared default only, and
 * `resolveCompactSpec` merely copies `policy.maxTokens` into its returned spec
 * (`:143`) without ever feeding it into the threshold.
 *
 * A deliberately tiny `thresholdRatio` combined with a tiny `retainTokens` — a
 * configuration chosen to make rollovers cheap in a test — widens the band to
 * cover ordinary windows. That is a testing configuration, not a defect in the
 * boundary, and it does not describe a default installation.
 *
 * ## Why `compaction/end.error` is not a health signal
 *
 * A rejected summary is recorded as a `compaction/end` carrying `error`
 * (`:495-499`) and rethrown (`:516`). A healthy run under a deliberately small
 * threshold can therefore show an error pair for every successful rollover, and
 * a 1:1 error-to-success ratio in the log is not evidence of breakage.
 *
 * Two properties of that failure matter, and both were established by measuring
 * the real transaction rather than inferred from reading it:
 *
 * - **It does not retry.** DSH 0.4 removed `compactionRetries` and summarizes
 *   once per pressure check; on older hosts `compactionRetries` (default 1)
 *   only re-runs when `compactRegion` *returns* while pressure is still above
 *   the threshold
 *   (`:948-959`); the throw at `:956` unwinds `compactIfNeeded` outright. The
 *   guard also bypasses the `compaction/summary-error` recovery hook, because
 *   that hook wraps only the `summarize` call (`:586-594`) and the guard runs
 *   after it. Measured with `compactionRetries` at its default: `compactRegion`
 *   attempted once, `summarize` attempted once, one `compaction/end` with
 *   `error`.
 * - **It recovers on a later step, not within the attempt.** The failed
 *   transaction leaves the surface untouched, so the step simply performs no
 *   compaction; the automatic listener logs and continues the turn
 *   (`:843-850`). As the session grows, the shadowed span eventually exceeds the
 *   fixed framed cost and a later step succeeds. Until that happens, each step
 *   re-attempts the same range and appends another `compaction/start` /
 *   `compaction/end` pair — the honest cost of a boundary that could not shrink.
 *
 * ## Configuration: one schema, two consumers, one live object
 *
 * The loader validates and defaults one composed object (`./schema.ts`) holding
 * both the parent's compaction policy and this plugin's own fields, so a profile
 * author writes a single `config:` block. The parent, however, re-validates
 * strictly and rejects any key outside its own set, so the engine hands it a
 * filtered copy built by `baseEngineConfig` (`./config.ts`) — the one shared
 * helper, which forwards every base key the caller set and skips volatile
 * handles.
 *
 * This plugin's own fields are **volatile**, i.e. live read handles rather than
 * values, so this class keeps the config object itself and reads
 * `this.notes.<field>.get()` at the point of use. Capturing `.get()` into a
 * field at construction would freeze the value at mount and silently defeat
 * `loader/volatile-update`.
 *
 * The engine deliberately declares **no** `static Config` of its own. That is
 * load-bearing, not an omission. `ctx.plugin(NotesCompactionEngine, config)`
 * passes the already-resolved row config — the object carrying those handles —
 * and cordis re-validates it through the class's `Config`: `resolveConfig`
 * (`cordis/lib/index.js:956-958`) calls `Config['~standard'].validate(config)`.
 * Measured behaviour:
 *
 * - validating a resolved volatile config against a schema that **declares**
 *   those volatile fields returns **validation issues** (`expected number but
 *   got [object Object]`), which the loader turns into a mount failure;
 * - validating it against a schema that does **not** declare them — the parent's,
 *   which the class inherits — passes the handles through **by reference**:
 *   `isVolatile` still true, `childConfig.field === rowConfig.field`, and a value
 *   committed into the row handle afterwards is visible through the child.
 *
 * Inheriting the parent's schema therefore both avoids the mount failure and
 * preserves the handle identity that makes live updates reach this class. The
 * row's own schema in `./schema.ts` is what the loader and the settings page use.
 *
 * @module dsh-notes-context/engine
 */
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ContentBlock, Message, RequestMessage, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
/* Type-only, erased at build time: loads `dsh-token-meter`'s `Context`
 * augmentation so `ctx.tokenMeter` is typed here too. */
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

/**
 * Structural mirror of the parent's `SummarizationInput`
 * (`dsh-compaction-basic/lib/types/summarizer.d.ts:20-25`).
 *
 * Declared here because the package root does not re-export the type
 * (`lib/types/index.d.ts:13`). The package does ship its source and expose
 * `./src/*`, but that is not its public type contract. Nothing here is guessed
 * — the shape is transcribed from the declaration, and the `override` on
 * {@link NotesCompactionEngine.summarize} makes the compiler check this
 * signature against the parent's real one, so any drift in either direction is
 * a type error rather than a silent mismatch.
 */
interface StaticSummarizationInput {
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /** The derived system head, when present, followed by the shadowed region in surface order. */
  readonly messages: readonly RequestMessage[]
  /**
   * Estimated tokens of tools and messages in one request (added by DSH 0.4).
   * Optional because older parent typings lack it and this engine does not use
   * it to size the notebook projection: it includes tools and the request-scale
   * factor, not the shadowed span the parent's shrink guard compares against.
   */
  readonly inputTokens?: number
}

/**
 * Structural mirror of the parent's `SummaryResult`
 * (`dsh-compaction-basic/lib/types/summarizer.d.ts:26-44`), specialised to the
 * unmarked arm: the arm for "a template, remote, or other summarizer", which is
 * what this engine is.
 *
 * The `llmStreamCall` arm is deliberately not modelled — this engine makes no
 * `ctx.llm.stream()` call, and claiming one would be a false durable record in
 * the `compaction/summary` event.
 */
type StaticSummaryResult = {
  /** Safe, text-only summary content. */
  summary: ContentBlock[]
  /** Route label recorded on the durable `compaction/summary` event. */
  provider: string
  /** Model label recorded on the durable `compaction/summary` event. */
  model: string
  /** Absent on the static arm: no generation happened, so no cap applied. */
  maxTokens?: number
  /** Absent on the static arm: no provider was called, so no usage was reported. */
  usage?: TokenUsage
} & (
  | {
      /** Complete provider output before the text-only projection. */
      rawOutput: ContentBlock[]
      /**
       * Identifies exactly one call through this context's `ctx.llm.stream()`.
       *
       * Only the fallback arm sets this: the parent's own summarizer ran. A static
       * rollover must NOT set it, because that would record a provider call in the
       * durable `compaction/summary` event that never happened.
       */
      llmStreamCall: true
    }
  | {
      /** This engine's own checkpoint body; an unmarked result's output IS its summary. */
      rawOutput?: ContentBlock[]
      /** An unmarked result does not identify a call through this context's LLM seam. */
      llmStreamCall?: never
    }
)

/**
 * Why a rollover with no notebook on record falls back to the parent's summarizer.
 *
 * A static template with no notebook replacing the earlier span is not a
 * compaction at all — it is a plain truncation that swaps hundreds of thousands
 * of tokens for a paragraph saying "nothing was recorded". The model then has to
 * spend several `context_history` calls rebuilding state it could have been given
 * outright. So the notebook projection is what buys the zero-call boundary, and
 * its absence is exactly the case where the parent's one-shot LLM summary is the
 * better trade: one extra request against a boundary that actually carries the
 * work forward.
 *
 * This is the same trade the unmodified harness makes. Restoring it here means a
 * session that cannot write notes — a subagent with a restricted toolset, or a
 * profile with the notebook switched off — degrades to the stock behaviour rather
 * than to a worse one.

/**
 * How many consecutive rollovers may be postponed for an unanswered notebook hold.
 *
 * Four is chosen from the shape of a reminder cycle rather than from a token
 * budget: the held model gets the reminder in step N, may read history or finish
 * a tool call in N+1, and writes in N+2. Anything past that is a model that is
 * not going to write, and continuing to postpone only grows the gap the hold was
 * introduced to close.
 */
const HOLD_MAX_DEFERS = 4

/** Appended after a notebook truncated to a configured cap below the byte bound. */
const TRUNCATION_NOTE = `\n[notebook truncated to the configured summary cap; read ${CONTEXT_NOTES_TOOL_NAME} for the full text]`

/** Whether a value is a non-array object record. */
function isPolicyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a policy value is an empty array/object — the parent schema's default shape. */
function isEmptyPolicyCollection(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0
  return isPolicyRecord(value) && Object.keys(value).length === 0
}

/**
 * Whether a preset-resolved parent policy carries retention tuning that differs
 * from the stock defaults.
 *
 * A stock 0.4 preset resolves the quote-mode defaults (`retainTail: false`,
 * `retainRatio: 0.16`, `quoteRatio: 0.16`, `quoteTokens: 32768`). Those are the
 * values this plugin's default tail-retaining contract is allowed to replace
 * when its own row is silent. Any explicit-looking retention or quote tuning is
 * preserved instead, because the resolved config no longer says which bare
 * `retainTail: false` came from a stock default and which came from a profile.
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

/**
 * The pressure policy fields one engine resolved for its routed target.
 *
 * These are exactly the two fields `resolveCompactSpec`
 * (`dsh-compaction-basic/lib/index.js:124-150`) uses to derive
 * `thresholdTokens`, so reproducing the threshold from them cannot drift from
 * the parent's own trigger.
 */
export interface PressurePolicy {
  /** Window fraction for pressure; the parent defaults to `0.9` on DSH 0.4+ (`0.8` before). */
  readonly thresholdRatio: number
  /** Pressure headroom; the parent defaults to `32768` on DSH 0.4+ (`65536` before). */
  readonly headroomTokens: number
  /**
   * Whether the host's pressure threshold also subtracts the routed request's
   * output reservation (DSH through 0.3). DSH 0.4 removed that subtraction;
   * omitting the flag follows the 0.4 formula.
   */
  readonly deductsOutputReservation?: boolean
}

/** One exact provider/model pressure override, structurally compatible with the parent's policy table. */
export interface PressurePolicyOverride {
  /** Registered provider route to match. */
  readonly provider: string
  /** Exact routed model id to match within `provider`. */
  readonly model: string
  /** Window fraction override for this exact target. */
  readonly thresholdRatio?: number
  /** Headroom override for this exact target. */
  readonly headroomTokens?: number
}

/**
 * The readable pressure policy of a live compaction service.
 *
 * `ctx.compaction` is typed as the abstract `CompactionEngine`, which exposes
 * none of this; the resolved policy lives on `BasicCompactionEngine`'s public
 * `readonly config`. Narrowing structurally — rather than casting to a concrete
 * class — keeps the reminder honest when a deployment mounts a different
 * backend: an engine without these fields is simply not one whose band can be
 * predicted, and the caller skips.
 */
export interface PressurePolicySource {
  /** Resolved default window fraction for pressure. */
  readonly thresholdRatio: number
  /** Resolved default headroom beyond the routed output reservation. */
  readonly headroomTokens: number
  /** Whether the host's pressure threshold subtracts the routed output reservation. */
  readonly deductsOutputReservation?: boolean
  /** Exact-target overrides, when the backend supports them. */
  readonly modelPolicies?: readonly PressurePolicyOverride[]
}

/**
 * Narrow an arbitrary value to a readable pressure policy.
 *
 * @param value - candidate, typically `ctx.compaction.config`.
 * @returns the policy source, or `undefined` when the value is not one.
 */
export function asPressurePolicySource(value: unknown): PressurePolicySource | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const thresholdRatio = record['thresholdRatio']
  const headroomTokens = record['headroomTokens']
  if (typeof thresholdRatio !== 'number' || !Number.isFinite(thresholdRatio)) return undefined
  if (typeof headroomTokens !== 'number' || !Number.isFinite(headroomTokens)) return undefined
  const modelPolicies = record['modelPolicies']
  /* The 0.4 resolved config gained `retainTail`; the 0.3 shape lacks it. That
   * field is the capability marker for the new pressure formula, which no
   * longer subtracts the routed request's output reservation. */
  const deductsOutputReservation = !('retainTail' in record)
  return {
    thresholdRatio,
    headroomTokens,
    deductsOutputReservation,
    ...(Array.isArray(modelPolicies) ? { modelPolicies: modelPolicies as readonly PressurePolicyOverride[] } : {}),
  }
}

/**
 * Merge the exact-target override over the resolved default policy.
 *
 * Mirrors `resolveTargetPolicy` (`dsh-compaction-basic/lib/index.js:94-111`)
 * for the two fields the threshold depends on.
 *
 * @param source - the engine's resolved policy.
 * @param provider - exact routed provider.
 * @param model - exact routed model within `provider`.
 * @returns the effective pressure policy for that target.
 */
export function readPressurePolicy(source: PressurePolicySource, provider: string, model: string): PressurePolicy {
  const override = source.modelPolicies?.find((policy) => policy.provider === provider && policy.model === model)
  return {
    thresholdRatio: override?.thresholdRatio ?? source.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? source.headroomTokens,
    deductsOutputReservation: source.deductsOutputReservation ?? false,
  }
}

/**
 * Derive the token count at which a rollover becomes eligible.
 *
 * Mirrors `resolveCompactSpec` exactly. On DSH 0.4+ the routed request's output
 * reservation is no longer part of the threshold:
 *
 * ```
 * pressureBudget  = contextWindow - headroomTokens
 * thresholdTokens = floor(min(contextWindow * thresholdRatio, pressureBudget))
 * ```
 *
 * DSH through 0.3 also deducted the output reservation:
 *
 * ```
 * messageBudget   = contextWindow - reservedCompletionTokens
 * pressureBudget  = messageBudget  - headroomTokens
 * thresholdTokens = floor(min(contextWindow * thresholdRatio, pressureBudget))
 * ```
 *
 * Unlike the parent — which throws a `TargetPressureConfigError` from a step
 * boundary, where the automatic listener catches it — this returns `undefined`
 * for a capacity that leaves no message or pressure budget. The reminder must
 * never throw while a step is being admitted, and a target with no budget is
 * precisely a target whose rollover the parent will refuse to perform.
 *
 * @param policy - effective policy for the routed target.
 * @param contextWindow - adapter-declared combined request and response capacity.
 * @param reservedCompletionTokens - output tokens the routed request reserves.
 * @returns the threshold, or `undefined` when no positive budget exists.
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

/**
 * Bound text to a character cap without splitting a surrogate pair.
 *
 * At the default cap (the notebook's own 16,384-byte bound) this never fires: the
 * writer rejects anything longer, and the byte bound admits at most that many
 * characters. It stays for a profile that lowers `notebookSummaryMaxChars`.
 *
 * @param text - the text to bound.
 * @param maxChars - inclusive character cap.
 * @returns the text, truncated with {@link TRUNCATION_NOTE} when it exceeded the cap.
 */
function capChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 0) return TRUNCATION_NOTE.trimStart()
  let end = maxChars
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}${TRUNCATION_NOTE}`
}

/**
 * The configuration object this engine is constructed with.
 *
 * The base knobs are plain values — the parent reads them by value in
 * `resolveConfig` (`dsh-compaction-basic/lib/index.js:59-124`) and rejects keys
 * it does not know, so wrapping them in handles would corrupt its arithmetic —
 * while this plugin's own fields are live {@link NotesLiveConfig} handles.
 *
 * The same object the entry row's `apply` receives, passed through unchanged:
 * `baseEngineConfig` is what narrows it for `super()`.
 */
export type NotesCompactionEngineConfig = BasicCompactionConfig & NotesLiveConfig

/**
 * Replay-aware compaction backend whose summary is a static, model-free
 * projection of the rollover template and the session's persistent notebook.
 */
export class NotesCompactionEngine extends BasicCompactionEngine {
  /**
   * The live configuration object, composed with the parent's.
   *
   * This plugin's own fields are volatile handles, so every read goes through
   * `.get()` **at the point of use** ({@link summarize} and
   * {@link NotesCompactionEngine.staticSummary}). Holding this reference is
   * correct; holding a `.get()` result in a field would freeze it at mount.
   *
   * Named `notes` rather than `config` because `config` is the parent's own
   * public, authoritative resolved policy.
   */
  notes!: NotesCompactionEngineConfig

  /**
   * Deliberately **no** `static Config` override.
   *
   * The row plugin (`./index.ts`) owns the schema; this class is mounted as a
   * child with the already-resolved config and inherits the parent's schema,
   * which does not declare this plugin's volatile fields. That inheritance is
   * load-bearing: re-validating a resolved volatile config against a schema
   * that *does* declare those fields fails with validation issues, while the
   * parent's schema passes the handles through **by reference**, preserving the
   * identity that makes `loader/volatile-update` reach this instance. See the
   * module docblock.
   */

  /**
   * Exactly the parent's dependency set, read at class-definition time.
   *
   * Restating the list by hand is how this plugin broke on DSH 0.2.3:
   * `BasicCompactionEngine` began reading `ctx.sessionProjections` from its
   * constructor, this class still declared the 0.2.2 three, and the child fiber
   * refused the service ("cannot get property \"sessionProjections\" without
   * inject") — so the engine never mounted, `ctx.compaction` stayed unprovided,
   * and the reminder disabled itself while the session's preset compacted with
   * its own LLM summary. The inheritance also keeps the older releases working:
   * on 0.2.2 the parent declares three names, and adding a fourth would leave
   * this fiber waiting for a service that release does not have.
   */
  static override inject = BasicCompactionEngine.inject

  /**
   * @param ctx - context providing the parent's injected services.
   * @param config - the composed, already-resolved configuration holding live handles.
   */
  constructor(ctx: Context, config: NotesCompactionEngineConfig) {
    super(ctx, baseEngineConfig(config))
    this.attachNotes(config)
  }

  /** The last `provider/model` whose absolute trigger was locked into {@link config}. */
  private lockedTarget: string | undefined

  /** Wired once, by the constructor or by {@link attachNotes} during adoption. */
  private attached = false

  /**
   * Wire this instance's notes half.
   *
   * Split out of the constructor because an instance adopted from an Agent
   * preset never runs it (see `./adopt.ts`): the preset constructed the parent
   * class, so this class's own state — the hold tables and the locked-target
   * key — and the boundary listener have to be installed afterwards. The
   * policy is rebased onto this plugin's configuration at the same time, since
   * the preset's row owns the parent's knobs and this row owns the trigger.
   *
   * Idempotent, so a second adoption of the same instance cannot reset a hold
   * or re-register the listener.
   *
   * @param config - the composed, already-resolved configuration holding live handles.
   * @param adopted - whether this instance came from a preset takeover rather than
   *   this plugin's own profile-level mount.
   */
  attachNotes(config: NotesCompactionEngineConfig, adopted = false): void {
    if (this.attached) return
    this.attached = true
    this.notes = config
    this.holds = new WeakMap()
    this.holdDefers = new WeakMap()
    this.lockedTarget = undefined
    this.rebasePolicy(config, adopted)
    this.ctx.on('session/event', (session, event) => {
      /* A boundary closes the window the hold belonged to. Clearing here — rather
       * than relying on the revision comparison alone — keeps a stale hold from
       * surviving into a window whose reminder may never run (a profile that
       * disabled the reminder but left holds on), where it would postpone a
       * rollover nobody asked to hold. */
      if (event.type !== 'compaction/end') return
      this.holds.delete(session)
      this.holdDefers.delete(session)
    })
  }

  /**
   * Overlay this plugin's base knobs onto the instance's resolved policy.
   *
   * Starts from the policy the instance already resolved — the parent's own
   * defaults plus whatever the composing row set — and applies the plugin row's
   * explicit knobs. When this row leaves retention silent, a preset whose
   * retention or quote policy differs from the stock defaults keeps its tuning;
   * a stock preset (including 0.4's default quoted-dialogue mode) receives this
   * plugin's default tail-retaining policy. Empty collection defaults do not
   * erase non-empty preset model policies or summary limits.
   * `retainRatio` and `retainTokens` are mutually exclusive at the parent
   * (`dsh-compaction-basic/src/config.ts:292-294`), and the merged object is
   * never re-validated, so the losing form is deleted rather than left beside
   * the winner.
   *
   * @param config - the composed configuration whose base keys this row owns.
   * @param adopted - whether to preserve tuned preset retention when this row is silent.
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

  /**
   * The reminder this session is currently HELD for, one entry per session.
   *
   * The reminder registers itself here when it injects its binding hold and
   * clears the entry when the model answers it with a write, so this backend can
   * ask the only question that matters before it compacts: *has the writer caught
   * up with the pressure we are about to act on?* Without it the two halves run on
   * separate clocks — the reminder on the pre-step estimate, the rollover on the
   * backend's own measurement — and an upstream usage report that disagrees with
   * the estimate opens a gap in which the rollover banks an old notebook.
   */
  private holds!: WeakMap<Session, ArmedHold>

  /**
   * How many rollovers this session has had postponed for an unanswered hold.
   *
   * The bound is not a tuning knob but a safety property: a model that refuses to
   * write a notebook must not be able to stop compaction forever and overflow the
   * window. Once the budget is spent the rollover proceeds with the notebook that
   * exists, exactly as it did before this plugin learned to hold.
   */
  private holdDefers!: WeakMap<Session, number>

  /** Register the hold this session's reminder injected, keyed to one boundary. */
  armHold(session: Session, hold: ArmedHold): void {
    this.holds.set(session, hold)
  }

  /**
   * Release the hold for one session.
   *
   * Called by the reminder once the model answers the hold with a write. The
   * backend does not need the revision: it re-reads the notebook on the way into
   * `summarize`, so clearing the hold is the whole handshake — the rollover that
   * follows carries whatever the writer just produced.
   *
   * @param session - the session whose hold is satisfied.
   */
  releaseHold(session: Session): void {
    this.holds.delete(session)
    this.holdDefers.delete(session)
  }

  /**
   * Whether a live notebook hold is armed for this session.
   *
   * The reminder keeps its own record of having ASKED for one boundary; only
   * this table knows whether that ask is still in force. It is what tells the
   * reminder that an expired hold (deleted after its deferral budget) must not
   * keep producing `still held` nudges — the reminder's boundary marker is not
   * cleared by expiry. A write also deletes the entry (through
   * {@link releaseHold} or {@link decideHold}'s revision comparison), but there
   * the raised notebook revision already ends the ask first.
   *
   * @param session - the session whose hold is queried.
   * @returns true while a hold the reminder armed is still live.
   */
  hasHold(session: Session): boolean {
    return this.holds.has(session)
  }

  /**
   * Reach the summarizer from tests.
   *
   * `summarize` is `protected` on the parent — deliberately, since it is the sole
   * subclass hook and nothing outside the class should call it in production.
   * The fallback branch is the one behaviour that cannot be observed through the
   * public surface without a provider, so it gets a seam.
   *
   * @param input - replayed conversation prefix.
   * @param agent - owning agent, supplying the session whose notebook is read.
   * @returns the summary result the real boundary would commit.
   */
  summarizeForTest(input: StaticSummarizationInput, agent: Agent): Promise<StaticSummaryResult> {
    return this.summarize(input, agent)
  }

  /**
   * Reach {@link heldForNotebook} from tests.
   *
   * The gate itself is private because nothing in production should be able to
   * skip the `compactIfNeeded` decision, but the binding property is worth a
   * direct test: a rename on either side of the arm/release handshake would
   * otherwise fail silently, with one half asking and the other compacting.
   *
   * @param session - the session a rollover would act on.
   * @param signal - the turn's cancellation signal.
   * @returns whether the rollover waits for the writer.
   */
  heldForTest(session: Session, signal: AbortSignal): Promise<boolean> {
    return this.heldForNotebook(session, signal)
  }

  /**
   * Whether a rollover must wait for the writer.
   *
   * Called ONLY from the pressure path of {@link compactIfNeeded}: a
   * context-overflow recovery is the provider telling us the window is already
   * gone, and postponing that would trade a stale notebook for a failed turn.
   *
   * @param session - the session about to be compacted.
   * @param signal - the turn's cancellation signal.
   * @returns true when the rollover should be skipped for this step.
   */
  private async heldForNotebook(session: Session, signal: AbortSignal): Promise<boolean> {
    const hold = this.holds.get(session)
    const decision = decideHold({
      hold,
      /* The master switch gates the hold too: with the plugin switched off live,
       * a hold armed a moment earlier must not keep postponing rollovers. */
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
   * Pin the absolute rollover trigger for one routed target.
   *
   * `thresholdTokens` is an absolute token count, but the backend's trigger is
   * a ratio of the model's window, and the window is declared by the adapter and
   * only resolvable at runtime. So the ratio is computed here, once per routed
   * target, and swapped into the base backend's resolved config — the same
   * object reference the backend re-reads on every step, so the very next
   * pressure check uses it.
   *
   * ## The headroom is a cushion, never the trigger restated
   *
   * `headroomTokens` is written as the reserve itself — the same
   * `max(15% of window, 16384)` derivation `reserveTokens` documents — and
   * **never** as `window − desired`. The difference is not cosmetic. The base
   * backend clamps the trigger with
   *
   * ```
   * thresholdTokens = floor(min(contextWindow × thresholdRatio,
   *                           contextWindow − headroomTokens))
   * ```
   *
   * on DSH 0.4, while older hosts use
   * `messageBudgetTokens = contextWindow − reservedCompletionTokens` in the
   * second ceiling. A headroom of `window − desired` therefore makes the second
   * ceiling restate `desired` on 0.4 and, on older hosts, subtracts the routed
   * output reservation twice: a `thresholdTokens: 450000` on a 1,000,000-token
   * window whose request reserves 393,216 tokens fired at 56,784 — 5.7% of the
   * window — rather than 450,000. Writing the reserve keeps each ceiling on its
   * own quantity: the effective trigger is `min(desired, window − reserve)` on
   * 0.4, and is further capped at `window − reservedCompletionTokens − reserve`
   * on older hosts. The shortfall is bounded by the reserve, so a target set too
   * close to the window comes earlier by at most the cushion.
   *
   * The base config object is deeply frozen, so assignments into it cannot
   * work; the reference itself is what gets replaced.
   *
   * Failure is never fatal: an unresolved window leaves the configured ratio in
   * force, which is exactly what a profile that only set `thresholdRatio`
   * expects. The attempt is remembered per target so a window that never
   * resolves is not re-resolved on every step.
   *
   * @param contextWindow - the adapter-declared window, in tokens.
   * @param target - the routed provider and model whose window this is.
   * @returns whether an absolute trigger was locked.
   */
  lockThreshold(contextWindow: number, target: { provider: string; model: string }): boolean {
    const trigger = this.notes.thresholdTokens?.get()
    if (trigger === undefined || !Number.isFinite(trigger) || trigger <= 0) return false
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return false
    const key = `${target.provider}/${target.model}`
    if (this.lockedTarget === key) return true
    /* A trigger at or past the window can never fire before the request
     * overflows, so fall back to the window less the reserve — mirroring the
     * base backend's own guard. */
    const reserve = resolveReserveTokens(contextWindow, this.notes.reserveTokens?.get())
    const desired = Math.min(trigger, contextWindow - reserve)
    if (desired <= 0) return false
    const next = {
      ...this.config,
      thresholdRatio: desired / contextWindow,
      /* The cushion, NOT `contextWindow - desired`. See the module docblock
       * above: it is the ceiling's own quantity on DSH 0.4 and, on older hosts,
       * restating the trigger would subtract the output reservation twice. */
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
   * Compact for one trigger, postponing a PRESSURE rollover while a notebook
   * hold is unanswered.
   *
   * ## Why the gate lives here and not in a listener
   *
   * `compactIfNeeded` is the single entry point every automatic trigger funnels
   * through — the parent's step-pressure listener, its model-switch check, and its
   * context-overflow recovery all call it — so a gate here covers them without
   * registering a second listener that could disagree with the parent about
   * ordering. The parent's own subclasses are expected to participate this way:
   * it declares `compactIfNeeded` as an overridable method, not a private hook.
   *
   * ## Why only pressure is gated
   *
   * `context-overflow` means the provider has already rejected a request for
   * exceeding the window. Postponing that would exchange a stale notebook for a
   * failed turn, so it is never held. The model-switch path also arrives as
   * `pressure`, but it passes `requireBelowThreshold` internally and is gated
   * here for the same reason as any other pressure: the checkpoint it would land
   * carries the notebook too.
   *
   * @param agent - agent context owning the session surface.
   * @param trigger - pressure or provider-confirmed overflow.
   * @param signal - cancellation for this step.
   * @returns the parent's result, or `null` when the rollover was postponed.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: 'pressure' | 'context-overflow',
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<BasicCompactionEngine['compactIfNeeded']>>> {
    /* One Agent, one backend. Since DSH 0.2.3 a preset-composed Agent already
     * has a backend of its own (`./preset.ts`), and this profile-level engine
     * still observes every Agent through its own listeners. Whichever instance
     * the Agent actually queries is the one that must run the transaction —
     * usually this same class, adopted into the preset's realm by `./adopt.ts` —
     * so the other one stands down instead of racing it for the same surface. */
    const scoped = scopedCompactionFor(this.ctx, agent)
    if (scoped !== undefined && scoped !== this) return null
    if (trigger === 'pressure' && (await this.heldForNotebook(agent.session, signal))) return null
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * Produce the static rollover checkpoint for one compacted region.
   *
   * ## Why the signature is annotated with local mirrors
   *
   * `SummarizationInput` and `SummaryResult` are declared in
   * `dsh-compaction-basic/lib/types/summarizer.d.ts:20-44` but are **not
   * re-exported** from the package entry point
   * (`dsh-compaction-basic/lib/types/index.d.ts:13,15` imports the former and
   * re-exports only the `types.ts` vocabulary), the exports map exposes no
   * `./lib/types/summarizer` subpath, and no `src/` is shipped. The parent's
   * hook types are therefore unnameable by any out-of-repo subclass. Annotation
   * is nonetheless required: TypeScript does not contextually type an
   * overriding method's parameters, so an unannotated override is an implicit
   * `any`. {@link StaticSummarizationInput} and {@link StaticSummaryResult} are
   * exact transcriptions of the parent's declarations, and the compiler
   * re-checks them here as part of the override.
   *
   * The `input` replay is not read for content: this engine deliberately does
   * not condense the conversation. It is only counted, for the diagnostic
   * line, and the session's notebook is read through the log rather than
   * through the replay so the notebook survives every earlier boundary.
   *
   * @param input - the replayed conversation prefix the parent priced.
   * @param agent - the owning agent; supplies the session whose notebook is projected.
   * @param signal - optional cancellation; checked before and after the awaited notebook read.
   * @returns the static summary blocks plus the configured static route label.
   */
  protected override async summarize(
    input: StaticSummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<StaticSummaryResult> {
    signal?.throwIfAborted()
    const notebook = await latestNotebook(agent.session)
    signal?.throwIfAborted()
    if (notebook === undefined) {
      /* No notebook, no reason for a zero-call boundary. The parent's
       * summarizer condenses the shadowed span into a checkpoint that actually
       * carries the work forward; a static template would carry a note saying
       * nothing was recorded, which is a truncation wearing a checkpoint's
       * clothes. See {@link noNotebookFallback} for the trade. */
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

  /**
   * Run the parent's one-shot LLM summary for a rollover with no notebook.
   *
   * `super.summarize` is the parent's own implementation
   * (`dsh-compaction-basic/lib/index.js:292-338`): it replays the conversation
   * prefix and appends the compaction instruction as a final user message, so the
   * provider's warm prefix cache is reused and the only novel input is that
   * instruction. That is precisely the stock harness behaviour this plugin
   * replaces when a notebook exists, and precisely what it should restore when one
   * does not.
   *
   * Failures propagate unchanged. A rolled-back summarizer that silently returns
   * `null` would let the caller commit an empty checkpoint, which is worse than
   * the honest failure the parent already reports and recovers from
   * (`compaction/summary-error`).
   *
   * @param input - the replayed conversation prefix the parent priced.
   * @param agent - the owning agent, supplying the routed summary target.
   * @param signal - optional cancellation, forwarded to the provider call.
   * @returns the parent's summary result, carrying `llmStreamCall: true`.
   */
  private noNotebookFallback(
    input: StaticSummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<StaticSummaryResult> {
    /* 0.4's parent contract carries `inputTokens`; older hosts do not, and
     * neither path reads it here (the parent's own summarizer only needs the
     * messages). The cast keeps the 0.4 override signature satisfied without
     * making this mirror require a field old hosts never supply. */
    return super.summarize(input as StaticSummarizationInput & { readonly inputTokens: number }, agent, signal)
  }

  /**
   * Compose the model-visible checkpoint body.
   *
   * Every field is read through `.get()` here, at the point of use, so a value
   * committed by `loader/volatile-update` is picked up by the very next
   * rollover — the template and the notebook cap included.
   *
   * Only called with a notebook on record: the no-notebook case falls back to the
   * parent's LLM summary instead, which is why this takes a non-optional state.
   *
   * @param notebook - the latest notebook revision.
   * @param maxChars - the projection cap resolved for THIS rollover.
   * @returns the rollover template followed by the notebook projection.
   */
  private staticSummary(notebook: NotebookState, maxChars: number): string {
    const rolloverText = this.notes.rolloverText.get()
    const capped = capChars(notebook.text, maxChars)
    return `${rolloverText}\n\n${notebookBlock(capped)}`
  }

  /**
   * The character cap for this rollover's notebook projection.
   *
   * The configured cap is a ceiling; this may only lower it, and only when the
   * projection would otherwise be a large share of the span it replaces. The
   * parent rejects a checkpoint whose framed price is not smaller than the
   * shadowed span, and on the automatic path that rejection is caught and logged
   * — compaction then simply stops happening, every step, with the session still
   * growing. A projection that is a fraction of the priced input leaves the guard
   * a wide margin; a normal rollover shadows hundreds of thousands of tokens, so
   * this never fires for an ordinary notebook.
   *
   * Sizes from the replayed shadowed messages, not from the parent's
   * `input.inputTokens`: that request total also includes tool schemas and an
   * input-scale factor, so using it would overstate the span the parent's
   * shrink guard compares the checkpoint against (especially on small windows
   * or in quote mode).
   *
   * @param input - the replayed conversation the parent priced.
   * @returns the character cap to apply.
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

  /**
   * Estimate the token count of the replayed input.
   *
   * Uses the meter's own `estimateMessage`, the same estimator that priced the
   * checkpoint on the other side of the guard, so the two numbers are comparable.
   *
   * @param messages - the replayed conversation prefix.
   * @returns the estimated total, or `undefined` when no meter is mounted or it
   *   refuses a message shape.
   */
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

  /**
   * The effective pressure policy for one routed target.
   *
   * Exposed so the reminder derives its band from the same resolved
   * configuration the parent triggers on, rather than from a second copy of
   * the defaults.
   *
   * @param provider - exact routed provider.
   * @param model - exact routed model within `provider`.
   * @returns the effective policy.
   */
  resolvePressurePolicy(provider: string, model: string): PressurePolicy {
    return readPressurePolicy(this.config, provider, model)
  }
}
