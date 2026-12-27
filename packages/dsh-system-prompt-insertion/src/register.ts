/**
 * Registers stored sections in the host prompt registry's global layer. Text is a
 * provider, so body edits are live; structural changes rebuild via `sync()`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { FALLBACK_TAIL_BASE, planRegistrations, type OrderBases } from './orders.ts'
import { SECTION_PREFIX, type LayerState } from './types.ts'
import type { PromptStore, StoreLogger } from './store.ts'

/** Read the host's own last built-in section order at runtime. */
export function resolveOrderBases(ctx: Context): OrderBases {
  const suffix: unknown = ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX')
  return { tailBase: typeof suffix === 'number' && Number.isFinite(suffix) ? suffix : FALLBACK_TAIL_BASE }
}

type RegistrarLogger = StoreLogger

export class SectionRegistrar {
  private readonly ctx: Context
  private readonly store: PromptStore
  private readonly logger: RegistrarLogger
  private readonly prefix: string
  private disposers: Array<() => void> = []
  private names: string[] = []
  private orderByName = new Map<string, number>()
  private bases: OrderBases

  constructor(ctx: Context, store: PromptStore, logger: RegistrarLogger, prefix: string = SECTION_PREFIX) {
    this.ctx = ctx
    this.store = store
    this.logger = logger
    this.prefix = prefix
    this.bases = resolveOrderBases(ctx)
  }

  orderBases(): OrderBases {
    return this.bases
  }

  registeredNames(): string[] {
    return [...this.names]
  }

  /** The order each registered section was placed at. */
  registeredOrders(): ReadonlyMap<string, number> {
    return this.orderByName
  }

  /** Rebuild the registration plan; a failed registration is logged and skipped. */
  sync(): LayerState {
    this.dispose()
    this.bases = resolveOrderBases(this.ctx)
    const state = this.store.current()
    const plan = planRegistrations(state, this.bases, this.prefix)
    for (const entry of plan) {
      const { section } = entry
      try {
        const dispose = this.ctx.systemPrompt.section({
          name: entry.name,
          order: entry.order,
          // Read the store per assembly so body edits apply before the plan rebuilds.
          text: () => {
            const current = this.store.current().sections.find((candidate) => candidate.id === section.id)
            return current?.text ?? ''
          },
          ...(section.interpolate ? {} : { interpolate: false }),
        })
        this.disposers.push(dispose)
        this.names.push(entry.name)
        this.orderByName.set(entry.name, entry.order)
      } catch (error) {
        this.logger.warn(
          `system-prompt-insertion: cannot register "${section.id}" at order ${entry.order}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return state
  }

  dispose(): void {
    this.names.splice(0)
    this.orderByName.clear()
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Keep disposing the rest if one disposer fails.
      }
    }
  }
}
