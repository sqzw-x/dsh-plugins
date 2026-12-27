/**
 * Taking over the compaction backend a preset-composed Session already has.
 *
 * ## The problem
 *
 * A preset owns its compaction backend (see `./preset.ts`): the profile-level
 * engine this package mounts is a *second* backend in the profile realm, not the
 * `ctx.compaction` the Session queries. Automatic pressure is still covered —
 * that path is a listener on the backend instance, and the profile engine's
 * listener observes every Agent — but everything that goes through the service
 * (`/compact`, context-overflow recovery, any other reader) reaches the preset's
 * own LLM-summarizing backend and spends the model call this plugin exists to
 * remove.
 *
 * ## The seam
 *
 * The preset's backend is reachable through
 * `agentPresets.serviceFor(agent, 'compaction')` — the registry's public lookup
 * for services published inside an Agent's isolated preset group. A row cannot
 * be *added* to a preset from a profile or a bundle patch (a preset declaration
 * is replaced wholesale, never extended), so the only way to make that instance
 * behave as this plugin is to change what it is: the class it answers to.
 *
 * ## Why a prototype swap and not a wrapper
 *
 * A wrapper cannot reach the two methods that matter: `summarize` is the sole
 * subclass hook and `compactIfNeeded` the automatic entry point, and the
 * automations that call them were bound to the *instance* when the preset
 * constructed it (`dsh-compaction-basic/src/index.ts:191-238` registers listeners
 * whose closures capture `this`). A delegating object would be bypassed by those
 * listeners; re-pointing the instance's prototype makes every existing closure
 * land in this plugin's overrides instead. The parent's own state is untouched:
 * the instance was constructed by `BasicCompactionEngine` and keeps its resolved
 * config, its answered-route projection and its durable-transaction behaviour,
 * and everything this class does not override still resolves through the parent
 * prototype.
 *
 * What the swap cannot carry over is this subclass's own state and the
 * constructor registration, so {@link NotesCompactionEngine.attachNotes} owns
 * both and {@link adoptNotesBackend} calls it. That is why the class no longer
 * initialises those fields inline: an adopted instance never runs the
 * constructor.
 *
 * ## What is deliberately not adopted
 *
 * A preset that mounts some *other* compaction implementation is left alone:
 * `summarize` is a fact about this class, not about the service interface, and
 * re-pointing an unknown class's prototype would replace behaviour this plugin
 * cannot reproduce. Such a deployment keeps its backend; the reminder still
 * measures it and reports the band, which is the honest degraded mode.
 *
 * @module dsh-notes-context/adopt
 */
import type { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'
import { NotesCompactionEngine, type NotesCompactionEngineConfig } from './engine.ts'
import { scopedCompactionFor, untraced } from './preset.ts'

/**
 * Make one preset-scoped backend behave as this plugin's engine.
 *
 * Idempotent: an instance that already answers to {@link NotesCompactionEngine}
 * — the profile's own engine, or a backend adopted earlier — is returned as is.
 *
 * @param service - the backend the Agent's preset published.
 * @param config - the resolved plugin configuration the adopted instance must observe.
 * @returns the adopted backend, or `undefined` when this plugin cannot take it over.
 */
export function adoptNotesBackend(
  service: CompactionEngine | undefined,
  config: NotesCompactionEngineConfig,
): NotesCompactionEngine | undefined {
  if (service === undefined) return undefined
  service = untraced(service) as CompactionEngine
  if (service instanceof NotesCompactionEngine) return service
  /* Only the class whose summarizer is the documented sole hook can be taken
   * over: `summarize` is a fact about `BasicCompactionEngine`, not about the
   * service interface. See the module docblock. */
  if (!(service instanceof BasicCompactionEngine)) return undefined
  const engine = service as NotesCompactionEngine
  Object.setPrototypeOf(engine, NotesCompactionEngine.prototype)
  engine.attachNotes(config, true)
  /* `ctx` is a protected `Service` member; the log line goes through the
   * instance's own context so it lands in the preset row's fiber logger. */
  ;(engine as unknown as { ctx: Context }).ctx.logger.info(
    'notes-context: took over the preset-scoped compaction backend; rollovers in this session use the notebook',
  )
  return engine
}

/**
 * The backend that actually serves one Agent.
 *
 * A preset-composed Agent is served by the backend its preset published —
 * adopted when this plugin can take it over, left alone when it cannot — and
 * never by the profile-level engine, which that Agent does not query. Every
 * other Agent (a profile with no preset registry, or a preset that mounts no
 * backend of its own) falls back to the profile-level `ctx.compaction`.
 *
 * @param ctx - the plugin row's context.
 * @param agent - the Agent whose rollover the caller is about to measure or drive.
 * @param config - the resolved plugin configuration.
 * @returns the effective backend, or `undefined` when the Agent has none.
 */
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
