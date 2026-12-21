/**
 * `dsh-notes-context` — notes-backed context windows for DeepSeek Harness.
 *
 * ## What this plugin changes
 *
 * The harness ships an LLM-summarizing compaction backend
 * (`@deepseek-ai/dsh-compaction-basic`): when context pressure crosses a
 * threshold it spends one extra model call to condense the older span, and the
 * original text is gone from the model's view forever. This plugin replaces
 * exactly one thing — **the text that boundary writes** — with a static,
 * deterministic rollover template plus the session's own persistent notebook.
 * No model call happens at a boundary, so a rollover cannot hallucinate, cannot
 * fail on a provider error, and costs nothing.
 *
 * ## The fallback is the stock behaviour, not a degraded one
 *
 * The zero-call boundary is only worth having because the notebook projection
 * carries what the session needs to continue. With no notebook on record there is
 * nothing to project, and a static template would turn the boundary into a plain
 * truncation of the earlier transcript. So the engine falls back to the parent's
 * own LLM summary in exactly that case — the same one extra request an unmodified
 * harness spends. A session that cannot write notes (a subagent with a restricted
 * toolset) therefore degrades to stock behaviour rather than to something worse.
 *
 * Everything else about compaction is deliberately inherited from the base
 * backend: pressure policy, retention, tool-call pairing and the durable
 * `compaction/*` transaction all stay the parent's. See `engine.ts`.
 *
 * ## Composition
 *
 * One profile row mounts this module, which does two things in order:
 *
 * 1. registers the model-facing tools and the per-window reminder, then
 * 2. mounts {@link NotesCompactionEngine} as a **child plugin** so it becomes
 *    the profile-level `ctx.compaction`.
 *
 * Both halves receive the same resolved configuration object from the single
 * composed schema in `schema.ts`, so the profile author writes one `config:`
 * block. The engine is mounted through `ctx.plugin(...)` rather than exported as
 * this row's plugin class because a Cordis class plugin's constructor would
 * *replace* `apply` — the two halves would then never both run from one row.
 *
 * ## The preset owns the backend, since DSH 0.2.3
 *
 * A shipped profile now composes its compaction backend **inside each Agent
 * preset** (`presets/*.patch.yml` → `plugins` → the `compaction` group) under
 * `isolate: { compaction: true }`. That realm is private to the preset subtree:
 * the profile-level engine above is a different `ctx.compaction` instance that
 * a preset-composed Session never queries, and a profile or bundle patch cannot
 * insert a row into a preset declaration at all.
 *
 * So the row does both jobs. Its engine keeps serving every Agent that has no
 * preset backend of its own, and `adopt.ts` takes over the preset's backend —
 * reached through `agentPresets.serviceFor(agent, 'compaction')` — the first time
 * the row sees that Agent, so pressure, `/compact`, context-overflow recovery
 * and any other reader of `ctx.compaction` all run the notebook summarizer. The
 * profile engine stands down for an Agent that has its own backend, so the two
 * instances cannot race for the same surface.
 *
 * **The profile-level base backend must still be disabled in the same patch
 * layer.** Two providers for one service conflict: `ctx.reflect.provide` throws,
 * the losing fiber is logged and left `FAILED`, and which one loses is decided by
 * service availability order rather than by anything the profile author controls.
 * Disabling it also removes its own automatic listeners, which would otherwise
 * compact preset Sessions with a model-written summary.
 *
 * ## Disabling
 *
 * `enabled: false` unregisters the tools and the reminder, and the engine stops
 * honouring an armed hold (so a rollover is never postponed by a half that no
 * longer asks for a notebook). With no notebook being written, the engine then
 * falls back to the parent's LLM summary — the stock behaviour — rather than
 * truncating the span behind a static template.
 *
 * There is deliberately **one** switch. Asking for a notebook and waiting for it
 * are two halves of one decision: a reminder whose result the rollover ignores is
 * tokens spent for nothing, and a hold with nothing asking the model to write is a
 * rolled-over session stuck waiting for a message that will never arrive. Exposing
 * them separately would let a profile configure exactly those two broken
 * combinations.
 *
 * @module dsh-notes-context
 */
import type { Context } from '@deepseek-ai/cordis'
import { Config, type ResolvedPluginConfig } from './schema.ts'
import { NotesCompactionEngine } from './engine.ts'
import { registerTools } from './tools.ts'
import { registerNotesReminder } from './reminder.ts'

export { NotesCompactionEngine } from './engine.ts'
export { adoptNotesBackend, effectiveNotesBackend } from './adopt.ts'
export { scopedCompactionFor, untraced } from './preset.ts'
export {
  asPressurePolicySource,
  readPressurePolicy,
  resolveThresholdTokens,
  type PressurePolicy,
  type PressurePolicyOverride,
  type PressurePolicySource,
} from './engine.ts'
export { Config, type ResolvedPluginConfig } from './schema.ts'
export { DEFAULT_ROLLOVER_TEMPLATE, baseEngineConfig, resolveReserveTokens } from './config.ts'
export { NOTEBOOK_SECTIONS, NOTEBOOK_TOOL_DESCRIPTION, reminderText } from './brief.ts'
export type { ReminderKind } from './brief.ts'
export { decideHold } from './hold.ts'
export type { ArmedHold, HoldDecision, HoldInputs } from './hold.ts'
export { registerNotesReminder } from './reminder.ts'
export {
  latestNotebook,
  latestNotebookSeq,
  writeNotebook,
  notebookBytes,
  markNotebookWriteRejected,
  NotebookTooLargeError,
  CONTEXT_NOTES_TOOL_NAME,
  type NotebookState,
  type PendingNotebook,
} from './notebook.ts'
export { notebookBlock, notebookMessage, reminderMessage, unwrapNotebookBlock } from './inject.ts'
export { CONTEXT_NOTES_TOOL, CONTEXT_HISTORY_TOOL, readHistory } from './tools.ts'
export type { HistoryPage, HistoryReadOptions, HistoryScope, HistoryView } from './tools.ts'

/** Stable plugin identity for fiber diagnostics and logger names. */
export const name = 'notes-context'

/**
 * Service dependencies of the entry row.
 *
 * `tools` is where the model-facing half registers. `tokenMeter` and `llm` are
 * what the reminder needs to resolve pressure and the routed model. The child
 * engine inherits the parent backend's own dependency set, and the preset
 * registry is read through `ctx.get()` because it is optional: a profile
 * without presets has no `agentPresets` service and must still boot.
 */
export const inject = ['tools', 'tokenMeter', 'llm']

/**
 * Register the notes-backed half of the plugin and mount the rollover engine.
 *
 * Every registration goes through `ctx`, so unloading this row removes the
 * tools, the reminder listener and the child engine fiber together, in reverse
 * order, with no manual teardown.
 *
 * @param ctx - the plugin context.
 * @param config - the validated, default-filled plugin configuration.
 */
export function apply(ctx: Context, config: ResolvedPluginConfig): void {
  // Read through the volatile handle: this gate runs once, at mount, because a
  // volatile-only config change commits into the running fiber without a remount
  // (`cordis-plugin-loader/lib/index.js:380-420`). So `enabled` is a LOAD-TIME
  // switch — flipping it in the settings page cannot unregister tools that are
  // already registered, and does not need to: every other field is read live.
  if (!config.enabled.get()) {
    ctx.logger.info('notes-context: disabled by configuration; no tools or reminder registered')
    return
  }

  registerTools(ctx, config)
  registerNotesReminder(ctx, config)

  ctx.logger.info(
    'notes-context: notebook tools registered (cap %d bytes, rollover bound to the notebook write)',
    config.maxNotebookBytes.get(),
  )

  // The engine is mounted with the SAME object. Its own base knobs stay plain
  // values (the parent reads them by value and rejects unknown keys), while this
  // plugin's fields are volatile handles — both halves therefore observe an edit
  // in place, with no second set of defaults to drift.
  ctx.plugin(NotesCompactionEngine, config)
}
