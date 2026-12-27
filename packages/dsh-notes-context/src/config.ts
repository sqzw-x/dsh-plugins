/**
 * Plugin configuration: schema, resolved shapes and the reserve helper. Fields
 * are volatile handles (SettingsForms only renders volatile fields, and edits
 * commit without a remount): call `.get()` at the point of use, never capture
 * the value across operations; handles break arithmetic and `JSON.stringify`.
 */
import type { Volatile } from '@deepseek-ai/cordis'
import { isVolatile } from '@deepseek-ai/cosmokit'
import Schema from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'

/** Static zero-LLM rollover template: raw transcript stays canonical, notebook is continuation; not an LLM summary. */
export const DEFAULT_ROLLOVER_TEMPLATE = `<context-window-rollover>
The earlier raw transcript remains canonical and recoverable at context_history.
Continue from the persistent notebook, any recent messages retained after or quoted in this
checkpoint, and the latest user request.
Earlier task instructions and constraints may still require recovery from raw history.
Do not assume this boundary is an LLM summary; use the notebook and raw-history reads when
prior details are needed.
</context-window-rollover>`

/** Upstream omp's `notes` bound: 16 KiB of UTF-8. */
const DEFAULT_MAX_NOTEBOOK_BYTES = 16384

/** Character cap for a static summary body; equal to the byte bound so the default projection is the whole notebook. */
const DEFAULT_NOTEBOOK_SUMMARY_MAX_CHARS = DEFAULT_MAX_NOTEBOOK_BYTES

/** `thresholdTokens: -1` — unset, so the rollover point follows the ratio instead. */
export const THRESHOLD_TOKENS_UNSET = -1

/** Upstream omp's `compaction.keepRecentTokens` default, in absolute tokens. */
export const DEFAULT_KEEP_RECENT_TOKENS = 20000

/** Upstream omp's absolute reserve floor when `reserveTokens` is unset. */
export const DEFAULT_RESERVE_TOKENS = 16384

/** Fraction of the window reserved when `reserveTokens` is unset. */
const RESERVE_WINDOW_FRACTION = 0.15

/**
 * Upstream omp's reserve for one window: `max(floor(window × 0.15), 16384)`,
 * unless an explicit non-negative reserve is given.
 */
export function resolveReserveTokens(contextWindow: number, reserveTokens?: number): number {
  if (Number.isFinite(reserveTokens) && (reserveTokens as number) >= 0) return Math.floor(reserveTokens as number)
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return DEFAULT_RESERVE_TOKENS
  return Math.max(Math.floor(contextWindow * RESERVE_WINDOW_FRACTION), DEFAULT_RESERVE_TOKENS)
}

/** Consumer-facing config: plugin fields resolve to volatile handles. */
export interface Config {
  /** Master switch. */
  enabled: Volatile<boolean>
  /** Hard upper bound on notebook UTF-8 bytes (encoded, not `String.length`). */
  maxNotebookBytes: Volatile<number>
  /** Absolute rollover trigger, or -1 to follow `thresholdRatio`; locked to the window on the first step. */
  thresholdTokens: Volatile<number>
  /** Absolute tokens of recent history kept verbatim; replaces `retainRatio`/`retainTokens`. */
  keepRecentTokens: Volatile<number>
  /**
   * Reserve below the trigger, or `undefined` for `max(15% of window, 16384)`.
   * Written into the base engine's `headroomTokens` as the cushion itself,
   * never `window - thresholdTokens` (a second ceiling; older hosts also
   * deduct the routed output reservation from it).
   */
  reserveTokens: Volatile<number | undefined>
  /** The static rollover template emitted at a rollover boundary. */
  rolloverText: Volatile<string>
  /** Character cap for a static-summary body derived from the notebook. */
  notebookSummaryMaxChars: Volatile<number>
  /** `provider` label recorded on a static (non-LLM) summary result. */
  staticProvider: Volatile<string>
  /** `model` label recorded on a static (non-LLM) summary result. */
  staticModel: Volatile<string>
  /** UTF-8 byte budget for one page of `context_history` text (header uncounted). */
  maxHistoryBytes: Volatile<number>
  /** Character cap for one `context_history` entry in `summary` view. */
  historySummaryMaxChars: Volatile<number>
  /** Suffix marking a truncated summary. */
  summaryTruncationMarker: Volatile<string>
  /** Marker rendered next to a compaction/rollover boundary event. */
  historyBoundaryMarker: Volatile<string>
}

/** The plugin's own fields as plain values (schema composition input). */
export interface ResolvedConfigValues {
  enabled: boolean
  maxNotebookBytes: number
  thresholdTokens: number
  keepRecentTokens: number
  reserveTokens: number | undefined
  rolloverText: string
  notebookSummaryMaxChars: number
  staticProvider: string
  staticModel: string
  maxHistoryBytes: number
  historySummaryMaxChars: number
  summaryTruncationMarker: string
  historyBoundaryMarker: string
}

/** Schemastery schema; Cordis validates and fills defaults before `apply` runs. */
export const Config: Schema<ResolvedConfigValues, Config> = Schema.object({
  enabled: Schema.boolean()
    .default(true)
    .description(
      'Master switch. Turning it off stops the notebook and history tools from doing anything (they refuse from the next call) and silences the reminder immediately; the tool entries themselves stay in the tool catalog until the app restarts, because registration is a mount-time effect.',
    )
    .volatile(),
  maxNotebookBytes: Schema.number()
    .min(1)
    .default(DEFAULT_MAX_NOTEBOOK_BYTES)
    .description('Maximum notebook size in UTF-8 bytes.')
    .volatile(),
  thresholdTokens: Schema.number()
    .min(THRESHOLD_TOKENS_UNSET)
    .default(THRESHOLD_TOKENS_UNSET)
    .description(
      'Absolute token count at which a rollover becomes eligible, or -1 to follow thresholdRatio. Absolute wins over the ratio; the trigger is capped at the window less reserveTokens (DSH 0.2/0.3 also deduct the routed output reservation).',
    )
    .volatile(),
  keepRecentTokens: Schema.number()
    .min(1)
    .default(DEFAULT_KEEP_RECENT_TOKENS)
    .description(
      'Tokens of recent history kept verbatim after a rollover. Absolute; replaces retainRatio/retainTokens. DSH 0.4+ needs retainTail: true, which this plugin sets by default.',
    )
    .volatile(),
  reserveTokens: Schema.number()
    .min(0)
    .description(
      'Reserve held back below the rollover trigger, in tokens. Leave blank for the default: 15% of the model window, never below 16384. The trigger is the lower of your target and the window less this reserve (DSH 0.2/0.3 also deduct the routed output reservation).',
    )
    .volatile(),
  rolloverText: Schema.string()
    .default(DEFAULT_ROLLOVER_TEMPLATE)
    .description('Static rollover template text.')
    .volatile(),
  notebookSummaryMaxChars: Schema.number()
    .min(0)
    .default(DEFAULT_NOTEBOOK_SUMMARY_MAX_CHARS)
    .description('Character cap for a static summary body derived from the notebook.')
    .volatile(),
  staticProvider: Schema.string()
    .default('dsh-notes-context')
    .description('Provider label for a static summary result.')
    .volatile(),
  staticModel: Schema.string()
    .default('static-rollover')
    .description('Model label for a static summary result.')
    .volatile(),
  maxHistoryBytes: Schema.number()
    .min(1)
    .default(51200)
    .description('UTF-8 byte budget for one page of rendered context_history text (the page header is not counted).')
    .volatile(),
  historySummaryMaxChars: Schema.number()
    .min(1)
    .default(200)
    .description('Character cap for one context_history entry in summary view.')
    .volatile(),
  summaryTruncationMarker: Schema.string().default('…').description('Suffix marking a truncated summary.').volatile(),
  historyBoundaryMarker: Schema.string()
    .default('[ROLLOVER BOUNDARY]')
    .description('Marker rendered next to a compaction/rollover boundary event.')
    .volatile(),
})

/** The plugin's own schema as `schema.ts` composes it. */
export const NotesConfig: Schema<ResolvedConfigValues, Config> = Config

/**
 * Hand the base engine only its own keys as plain values (it rejects unknown
 * keys and reads knobs by value). Keys come from the parent's schema so new
 * knobs flow through. Plugin fields translate to base knobs only when the base
 * key is absent; `thresholdTokens` needs the window and is locked in the engine.
 */
export function baseEngineConfig(config: object): BasicCompactionConfig {
  const record = config as Record<string, unknown>
  const base: Record<string, unknown> = {}
  const baseKeys = BasicCompactionEngine.Config.dict ?? {}
  for (const key of Object.keys(baseKeys)) {
    const value = record[key]
    if (value === undefined) continue
    if (isVolatile(value)) continue
    base[key] = value
  }
  /* DSH 0.4 defaults `retainTail` to false, which disables retainTokens/retainRatio;
   * this plugin's verbatim-tail contract needs it on unless chosen explicitly.
   * Older hosts lack the key and would reject it. */
  if ('retainTail' in baseKeys && base['retainTail'] === undefined) base['retainTail'] = true
  /* Translate plugin knobs to base knobs unless the profile set the base key
   * explicitly; `retainRatio` and `retainTokens` are mutually exclusive. */
  if (base['retainTail'] !== false && base['retainTokens'] === undefined && base['retainRatio'] === undefined) {
    const keep = readPlain(record, 'keepRecentTokens')
    if (typeof keep === 'number' && Number.isFinite(keep)) base['retainTokens'] = keep
  }
  if (base['headroomTokens'] === undefined) {
    const reserve = readPlain(record, 'reserveTokens')
    if (typeof reserve === 'number' && Number.isFinite(reserve)) base['headroomTokens'] = reserve
  }
  return base as BasicCompactionConfig
}

/** Read one field as a plain value, unwrapping a volatile handle if present. */
function readPlain(record: Record<string, unknown>, key: string): unknown {
  const value = record[key]
  return isVolatile(value) ? (value as { get: () => unknown }).get() : value
}
