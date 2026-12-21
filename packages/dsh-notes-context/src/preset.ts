/**
 * Reaching the compaction backend a Session actually queries.
 *
 * ## Why this module exists
 *
 * Since DSH 0.2.3 the compaction backend is declared by the **Agent preset**
 * (`presets/*.patch.yml` → `plugins` → the `compaction` group), and that group
 * carries `isolate: { compaction: true }`: the backend a Session runs under is a
 * realm-private instance that a profile-level row cannot provide, replace, or
 * even see through `ctx.compaction`.
 *
 * A plugin row at the profile root is therefore not `ctx.compaction` for any
 * preset-composed Agent. The registry does expose the seam this module uses:
 * `agentPresets.serviceFor(agent, 'compaction')` reads the implementation the
 * Agent's own preset revision published, including an isolated realm. That
 * lookup is optional and structural — a profile without the registry (headless,
 * SDK, or any release before presets existed) simply resolves nothing, and the
 * profile-level backend keeps serving.
 *
 * @module dsh-notes-context/preset
 */
import type { Context } from '@deepseek-ai/cordis'
/* Type-only, erased at build time: names `ctx.compaction`'s service type. */
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'

/** The one method this module reads from `@deepseek-ai/dsh-agent-preset-registry`. */
interface PresetServiceLookup {
  /**
   * Read a service supplied inside an Agent's isolated preset group.
   *
   * @param agent - Agent (or anything carrying its context) whose composition is queried.
   * @param name - Cordis service name.
   * @returns the service, or `undefined` when that Agent's composition provides none.
   */
  serviceFor?: (agent: object, name: string) => unknown
}

/**
 * The compaction backend an Agent's own preset published, if any.
 *
 * Never throws for a deployment that has no preset registry, no `serviceFor`,
 * or an Agent that is not preset-composed: every one of those resolves to
 * `undefined`, which callers treat as "the profile-level backend serves this
 * Agent".
 *
 * @param ctx - any context of the runtime; the registry is looked up without an inject requirement.
 * @param agent - the Agent in hand, typically from an `agent/*` hook payload.
 * @returns the preset-scoped backend, or `undefined`.
 */
export function scopedCompactionFor(ctx: Context, agent: object | undefined): CompactionEngine | undefined {
  if (agent === undefined) return undefined
  const lookup = (ctx as Context & { get: (name: string) => unknown }).get('agentPresets') as
    | PresetServiceLookup
    | undefined
  return untraced(lookup?.serviceFor?.(agent, 'compaction')) as CompactionEngine | undefined
}

/**
 * Read the raw service behind a Cordis traceable proxy.
 *
 * `ctx.get()` returns a per-call proxy that rebinds `this.ctx` to the caller. That
 * is the right thing for calling a service, and the wrong thing for comparing two
 * reads of one implementation: the proxies differ even when the service does not.
 * Every identity decision in this plugin — "is this Agent's backend the one I am
 * running as?", "is this the instance I already adopted?" — therefore compares
 * these unwrapped values, which is also what the registry's own lookups use.
 *
 * @param value - a service value, proxied or not.
 * @returns the same value, or the proxy's target when it is a traceable proxy.
 */
export function untraced(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const original = (value as Record<symbol, unknown>)[Symbol.for('cordis.original')]
  return original ?? value
}
