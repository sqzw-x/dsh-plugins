/**
 * The plugin row's schema: the parent's compaction policy spread with this
 * plugin's fields. Keep it a flat object — SettingsForms only renders object
 * nodes, not `Schema.intersect`. Base knobs are plain values; plugin fields are
 * volatile handles read via `.get()` at the point of use.
 */
import Schema from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import { Config as NotesConfig, type Config as NotesConfigInput } from './config.ts'

/** Composed schema, typed as the parent's (contravariant) config with a runtime-wider shape. */
export const Config: Schema<BasicCompactionConfig> = Schema.object({
  ...BasicCompactionEngine.Config.dict,
  ...NotesConfig.dict,
}) as unknown as Schema<BasicCompactionConfig>

/** Base policy plus this plugin's fields, the latter as volatile handles. */
export type ResolvedPluginConfig = BasicCompactionConfig & NotesConfigInput
