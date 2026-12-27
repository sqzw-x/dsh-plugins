/**
 * Preview built from the real `ctx.systemPrompt.assemble()` and `renderPrompt()`,
 * not from concatenating our own text. A scope-less assembly sees only the global
 * layer; a complete-prompt preset hides our sections, which the preview reports.
 */
import type { Context } from '@deepseek-ai/cordis'
import { renderPrompt, type PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { SECTION_PREFIX, type LayerState } from './types.ts'
import type { SectionRegistrar } from './register.ts'
import type { PromptStore } from './store.ts'

export interface PreviewWarning {
  /** Stable machine code the client localizes. */
  code:
    | 'hidden'
    | 'duplicate'
    | 'unknown-variable'
    | 'oversize'
    | 'empty'
    | 'store-error'
    | 'render-error'
    | 'preview-partial'
  sectionId?: string
  /** Values interpolated into localized copy. */
  params?: Record<string, string | number>
  /** English fallback for unknown codes. */
  message: string
}

export interface PreviewSection {
  name: string
  index: number
  /** Order this plugin registered the section at, when ours. */
  order?: number
  bytes: number
  ours: boolean
  text: string
}

export interface PreviewResult {
  /** The rendered system prompt, or '' when rendering failed. */
  rendered: string
  bytes: number
  sections: PreviewSection[]
  variables: string[]
  warnings: PreviewWarning[]
  /** Whether a complete-prompt section owns the assembly. */
  complete: boolean
  /** Why rendering failed, when it did. */
  renderError?: string
}

export interface PreviewHost {
  ctx: Context
  store: PromptStore
  registrar: SectionRegistrar
  maxSectionBytes: number
}

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ')
}

const DUPLICATE_LINE_FLOOR = 30

/** Complete `{{name}}` references, mirroring the registry's grammar. */
const VARIABLE_REFERENCE = /\{\{([^{}]*)\}\}/g

function longLines(text: string): string[] {
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const line = normalizeLine(raw)
    if (line.length >= DUPLICATE_LINE_FLOOR) lines.push(line)
  }
  return lines
}

function stateWarnings(state: LayerState, maxSectionBytes: number): PreviewWarning[] {
  const warnings: PreviewWarning[] = []
  for (const section of state.sections) {
    const bytes = Buffer.byteLength(section.text, 'utf8')
    if (section.enabled && section.text.trim() === '') {
      warnings.push({
        code: 'empty',
        sectionId: section.id,
        params: { title: section.title },
        message: `"${section.title}" is enabled but empty.`,
      })
    }
    if (bytes > maxSectionBytes) {
      warnings.push({
        code: 'oversize',
        sectionId: section.id,
        params: { title: section.title, bytes, cap: maxSectionBytes },
        message: `"${section.title}" is ${bytes} bytes, above the ${maxSectionBytes}-byte soft cap.`,
      })
    }
  }
  return warnings
}

function duplicateWarnings(state: LayerState, assembly: PromptAssembly): PreviewWarning[] {
  const foreign = new Map<string, string>()
  for (const section of assembly.sections) {
    if (section.name.startsWith(SECTION_PREFIX)) continue
    for (const line of longLines(section.text)) {
      if (!foreign.has(line)) foreign.set(line, section.name)
    }
  }
  const warnings: PreviewWarning[] = []
  const reported = new Set<string>()
  for (const section of state.sections) {
    if (!section.enabled) continue
    for (const line of longLines(section.text)) {
      const owner = foreign.get(line)
      if (owner === undefined) continue
      const key = `${section.id}:${owner}`
      if (reported.has(key)) continue
      reported.add(key)
      warnings.push({
        code: 'duplicate',
        sectionId: section.id,
        params: { title: section.title, other: owner },
        message: `"${section.title}" repeats a line already in section "${owner}".`,
      })
    }
  }
  return warnings
}

function referencedVariables(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(VARIABLE_REFERENCE)) {
    const name = match[1] ?? ''
    if (!names.includes(name)) names.push(name)
  }
  return names
}

function variableWarnings(state: LayerState, assembly: PromptAssembly): PreviewWarning[] {
  const warnings: PreviewWarning[] = []
  const known = new Set(Object.keys(assembly.variables))
  for (const section of state.sections) {
    if (!section.enabled || !section.interpolate) continue
    for (const name of referencedVariables(section.text)) {
      if (known.has(name) && assembly.variables[name] !== undefined) continue
      warnings.push({
        code: 'unknown-variable',
        sectionId: section.id,
        params: { title: section.title, name, known: [...known].join(', ') || 'none' },
        message: `"${section.title}" references {{${name}}}, which this assembly does not define (known: ${[...known].join(', ') || 'none'}). Turn interpolation off to keep it literal.`,
      })
    }
  }
  return warnings
}

/** Render like the harness but leave unresolved references literal. */
function renderTolerant(assembly: PromptAssembly): { text: string; unresolved: string[] } {
  const unresolved = new Set<string>()
  const variables = assembly.variables
  const parts: string[] = []
  for (const section of assembly.sections) {
    let text = section.text
    if (section.interpolate !== false) {
      text = text.replace(/\{\{([^{}]*)\}\}/g, (match, name: string) => {
        if (!/^[a-z][a-z0-9_]*$/.test(name)) return match
        const value = variables[name]
        if (value === undefined) {
          unresolved.add(name)
          return match
        }
        return value
      })
    }
    if (text.length > 0) parts.push(text)
  }
  return { text: parts.join('\n\n'), unresolved: [...unresolved] }
}

export async function buildPreview(host: PreviewHost): Promise<PreviewResult> {
  const state = host.store.current()
  const assembly = await host.ctx.systemPrompt.assemble({})
  const warnings = [...stateWarnings(state, host.maxSectionBytes), ...duplicateWarnings(state, assembly)]
  warnings.push(...variableWarnings(state, assembly))

  const orders = host.registrar.registeredOrders()
  const sections: PreviewSection[] = assembly.sections.map((section, index) => {
    const ours = section.name.startsWith(SECTION_PREFIX)
    const order = ours ? orders.get(section.name) : undefined
    return {
      name: section.name,
      index,
      ...(order === undefined ? {} : { order }),
      bytes: Buffer.byteLength(section.text, 'utf8'),
      ours,
      text: section.text,
    }
  })

  // A complete-prompt preset restores one foreign section; ours are unreachable.
  const complete = sections.length === 1 && !sections[0]?.ours
  if (complete) {
    warnings.push({
      code: 'hidden',
      message:
        'The active agent preset replaces the whole system prompt with a single section, so these sections are not sent.',
    })
  } else {
    const present = new Set(sections.map((section) => section.name))
    for (const name of host.registrar.registeredNames()) {
      if (present.has(name)) continue
      warnings.push({
        code: 'hidden',
        sectionId: name.slice(SECTION_PREFIX.length),
        message: 'This section is registered but not part of the current global assembly.',
      })
    }
  }

  if (host.store.origin() === 'unreadable') {
    warnings.push({ code: 'store-error', message: host.store.lastError() ?? 'The state file could not be read.' })
  }

  const tolerant = renderTolerant(assembly)
  const rendered = tolerant.text
  let renderError: string | undefined
  try {
    renderPrompt(assembly)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Failures naming one of our sections are actionable; anything else is the
    // scope-less assembly missing a per-agent variable.
    if (message.includes(SECTION_PREFIX)) {
      renderError = message
      warnings.push({ code: 'render-error', message })
    } else {
      warnings.push({
        code: 'preview-partial',
        params: { names: tolerant.unresolved.join(', ') || '—' },
        message: `Previewed without an agent scope, so per-agent variables were left literal (${tolerant.unresolved.join(', ') || 'none'}).`,
      })
    }
  }

  return {
    rendered,
    bytes: Buffer.byteLength(rendered, 'utf8'),
    sections,
    variables: Object.keys(assembly.variables),
    warnings,
    complete,
    ...(renderError === undefined ? {} : { renderError }),
  }
}
