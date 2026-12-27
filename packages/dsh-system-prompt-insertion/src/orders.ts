/** Placement math: sections render in ascending `order` inside the host's bands. */
import type { LayerState, Position, SectionSpec } from './types.ts'

/** First order inside the `head` band — right after the persona prefix. */
export const HEAD_BASE = 10

/** First order inside the `body` band — after every tool guidance section. */
export const BODY_BASE = 5100

/** Distance kept above the host's own last section. */
export const TAIL_GAP = 300

export const SECTION_STEP = 10

/** Fallback for the host's last built-in section order (`DEPLOYMENT_PERSONA_SUFFIX`). */
export const FALLBACK_TAIL_BASE = 10200

export interface OrderBases {
  tailBase: number
}

/** Resolve the concrete order for one section; explicit `order` wins over its band. */
export function resolveSectionOrder(section: SectionSpec, ordinal: number, bases: OrderBases): number {
  if (section.order !== null) return section.order
  switch (section.position) {
    case 'head':
      return HEAD_BASE + ordinal * SECTION_STEP
    case 'body':
      return BODY_BASE + ordinal * SECTION_STEP
    case 'tail':
      return bases.tailBase + TAIL_GAP + ordinal * SECTION_STEP
  }
}

/** Plan one registration per enabled, non-empty section, in editor order. */
export function planRegistrations(
  state: LayerState,
  bases: OrderBases,
  prefix: string,
): Array<{ section: SectionSpec; name: string; order: number }> {
  if (!state.enabled) return []
  const ordinals: Record<Position, number> = { head: 0, body: 0, tail: 0 }
  const plan: Array<{ section: SectionSpec; name: string; order: number }> = []
  for (const section of state.sections) {
    // Count disabled/empty entries too so toggling one section never renumbers its neighbours.
    const ordinal = ordinals[section.position]++
    if (!section.enabled || section.text.trim() === '') continue
    plan.push({
      section,
      name: `${prefix}${section.id}`,
      order: resolveSectionOrder(section, ordinal, bases),
    })
  }
  return plan
}
