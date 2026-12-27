/**
 * Notes-backed context compression: a rollover writes a static template plus the
 * session notebook instead of calling a model, falling back to the parent's LLM
 * summary while no notebook exists.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ResolvedPluginConfig } from './schema.ts'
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

export const name = 'notes-context'

export const inject = ['tools', 'tokenMeter', 'llm']

export function apply(ctx: Context, config: ResolvedPluginConfig): void {
  // Mount-time gate only; the tools and reminder re-check `enabled` per use.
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

  // Both halves share one config: plain base policy values and volatile plugin fields.
  ctx.plugin(NotesCompactionEngine, config)
}
