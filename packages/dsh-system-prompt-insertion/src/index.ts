/**
 * dsh-system-prompt-insertion — user-owned text injected into the DeepSeek
 * Harness system prompt as ordered sections. The host half registers sections and
 * serves the editor API; the browser half (`./client`) draws the sidebar panel.
 */
import { watchFile, unwatchFile } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { dshHomePath, expandHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { PromptStore } from './store.ts'
import { SectionRegistrar } from './register.ts'
import { buildPreview } from './preview.ts'
import { registerRoutes } from './routes.ts'

export const name = 'system-prompt-insertion'

export const inject: string[] = ['systemPrompt']

const WATCH_DEBOUNCE_MS = 60

const WATCH_INTERVAL_MS = 1000

export interface Config {
  /** Master switch: false registers nothing and serves no routes. */
  enabled: boolean
  /** State file override; empty uses $DSH_HOME/system-prompt-insertion.json. */
  storeFile: string
  /** Soft per-section size cap reported by the editor. */
  maxSectionBytes: number
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('Add the stored text to the system prompt as sections.'),
  storeFile: Schema.string()
    .default('')
    .description('Path of the state file. Empty uses $DSH_HOME/system-prompt-insertion.json.'),
  maxSectionBytes: Schema.number()
    .default(8192)
    .description('Soft per-section size cap the editor reports; nothing is truncated.'),
})

export interface ResolvedOptions {
  storeFile: string
  maxSectionBytes: number
}

/** Resolve the row configuration into absolute paths and limits. */
export function resolveOptions(config: Config): ResolvedOptions {
  const configured = config.storeFile.trim()
  return {
    storeFile: configured === '' ? dshHomePath('system-prompt-insertion.json') : expandHomePath(configured),
    maxSectionBytes:
      Number.isFinite(config.maxSectionBytes) && config.maxSectionBytes > 0 ? config.maxSectionBytes : 8192,
  }
}

/** Mount the user-owned system-prompt text and its editor. */
export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger
  if (!config.enabled) {
    logger.info('system-prompt-insertion: disabled by configuration')
    return
  }

  const options = resolveOptions(config)
  const store = new PromptStore({ path: options.storeFile, logger })
  const registrar = new SectionRegistrar(ctx, store, logger)

  ctx.effect(() => () => registrar.dispose(), 'system-prompt-insertion: registrations')

  // Out-of-band edits can change the plan as well as the text; sync() re-reads
  // the file and rebuilds the registrations.
  ctx.effect(() => {
    let timer: NodeJS.Timeout | undefined
    const onChange = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        try {
          registrar.sync()
          logger.info(
            `system-prompt-insertion: reloaded ${registrar.registeredNames().length} section(s) after a file change`,
          )
        } catch (error) {
          logger.warn(
            `system-prompt-insertion: reload failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }, WATCH_DEBOUNCE_MS)
      timer.unref?.()
    }
    watchFile(options.storeFile, { interval: WATCH_INTERVAL_MS }, onChange)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      unwatchFile(options.storeFile, onChange)
    }
  }, 'system-prompt-insertion: state watcher')

  registerRoutes(ctx, {
    store,
    registrar,
    logger,
    preview: () => buildPreview({ ctx, store, registrar, maxSectionBytes: options.maxSectionBytes }),
  })

  const state = registrar.sync()
  logger.info(
    `system-prompt-insertion: ${registrar.registeredNames().length} of ${state.sections.length} section(s) registered from ${store.displayPath()}`,
  )
}

export { PromptStore, displayPath } from './store.ts'
export { SectionRegistrar, resolveOrderBases } from './register.ts'
export { buildPreview } from './preview.ts'
export { ROUTE_PREFIX, MAX_BODY_BYTES, registerRoutes } from './routes.ts'
export {
  emptyState,
  normalizeState,
  StateValidationError,
  POSITIONS,
  SECTION_ID,
  SECTION_PREFIX,
  MAX_SECTIONS,
  MAX_TEXT_BYTES,
  type LayerState,
  type Position,
  type SectionSpec,
} from './types.ts'
export {
  BODY_BASE,
  FALLBACK_TAIL_BASE,
  HEAD_BASE,
  SECTION_STEP,
  TAIL_GAP,
  planRegistrations,
  resolveSectionOrder,
  type OrderBases,
} from './orders.ts'
