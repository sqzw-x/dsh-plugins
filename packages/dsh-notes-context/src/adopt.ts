/**
 * Take over a preset-composed Session's compaction backend. A preset backend
 * cannot be extended and parent listeners capture the instance, so adopt by
 * swapping the prototype to NotesCompactionEngine; attachNotes installs its
 * own state because an adopted instance never ran this constructor.
 * Unknown engine classes are left alone.
 */
import type { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'
import { NotesCompactionEngine, type NotesCompactionEngineConfig } from './engine.ts'
import { scopedCompactionFor, untraced } from './preset.ts'

/** Make a preset-scoped backend behave as this plugin's engine; idempotent. */
export function adoptNotesBackend(
  service: CompactionEngine | undefined,
  config: NotesCompactionEngineConfig,
): NotesCompactionEngine | undefined {
  if (service === undefined) return undefined
  service = untraced(service) as CompactionEngine
  if (service instanceof NotesCompactionEngine) return service
  /* Only BasicCompactionEngine has the `summarize` hook adoption relies on. */
  if (!(service instanceof BasicCompactionEngine)) return undefined
  const engine = service as NotesCompactionEngine
  Object.setPrototypeOf(engine, NotesCompactionEngine.prototype)
  engine.attachNotes(config, true)
  /* `ctx` is a protected Service member; log through the instance's own context. */
  ;(engine as unknown as { ctx: Context }).ctx.logger.info(
    'notes-context: took over the preset-scoped compaction backend; rollovers in this session use the notebook',
  )
  return engine
}

/** The backend actually serving one Agent: preset-scoped (adopted), or profile-level. */
export function effectiveNotesBackend(
  ctx: Context,
  agent: object | undefined,
  config: NotesCompactionEngineConfig,
): CompactionEngine | undefined {
  const scoped = scopedCompactionFor(ctx, agent)
  if (scoped !== undefined) return adoptNotesBackend(scoped, config) ?? scoped
  const profile = (ctx as Context & { get: (name: string) => unknown }).get('compaction')
  return untraced(profile) as CompactionEngine | undefined
}
