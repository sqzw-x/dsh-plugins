/**
 * Reach the compaction backend a Session actually queries: since DSH 0.2.3 a
 * preset-composed Agent uses a realm-isolated backend, exposed via the
 * optional, structural `agentPresets.serviceFor`, instead of `ctx.compaction`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CompactionEngine } from '@deepseek-ai/dsh-compaction'

/** Structural slice of `@deepseek-ai/dsh-agent-preset-registry`. */
interface PresetServiceLookup {
  /** Read a service supplied inside an Agent's isolated preset group. */
  serviceFor?: (agent: object, name: string) => unknown
}

/** The compaction backend an Agent's own preset published, if any. */
export function scopedCompactionFor(ctx: Context, agent: object | undefined): CompactionEngine | undefined {
  if (agent === undefined) return undefined
  const lookup = (ctx as Context & { get: (name: string) => unknown }).get('agentPresets') as
    | PresetServiceLookup
    | undefined
  return untraced(lookup?.serviceFor?.(agent, 'compaction')) as CompactionEngine | undefined
}

/** Unwrap a Cordis traceable proxy; `ctx.get()` returns a fresh proxy per call, breaking identity checks. */
export function untraced(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const original = (value as Record<symbol, unknown>)[Symbol.for('cordis.original')]
  return original ?? value
}
