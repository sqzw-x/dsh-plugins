/** Persisted data model; one JSON file is the single source of truth for prompt text. */

export const POSITIONS = ['head', 'body', 'tail'] as const

/** A placement band; resolved to an `order` at registration time. */
export type Position = (typeof POSITIONS)[number]

export interface SectionSpec {
  /** Stable id; also part of the registered section name. */
  id: string
  title: string
  text: string
  /** Placement band; ignored when `order` is set. */
  position: Position
  /** Explicit order override, or `null` to follow `position`. */
  order: number | null
  enabled: boolean
  /** Whether `{{variable}}` references resolve; false keeps the text literal. */
  interpolate: boolean
}

export interface LayerState {
  /** Bumped only with a migration. */
  version: 1
  enabled: boolean
  /** Editor order; array order breaks ties inside one band. */
  sections: SectionSpec[]
}

export const SECTION_ID: RegExp = /^[a-z0-9][a-z0-9-]{5,39}$/

/** Registered section-name prefix; also how the preview identifies ours. */
export const SECTION_PREFIX: string = 'user:system-prompt-insertion:'

/** Max stored section text, in UTF-8 bytes. */
export const MAX_TEXT_BYTES: number = 256 * 1024

/** Max stored sections; the editor warns instead of silently dropping. */
export const MAX_SECTIONS: number = 32

const MAX_TITLE_LENGTH = 80

export function emptyState(): LayerState {
  return { version: 1, enabled: true, sections: [] }
}

export class StateValidationError extends Error {
  readonly path: string

  constructor(path: string, message: string) {
    super(path === '' ? message : `${path}: ${message}`)
    this.name = 'StateValidationError'
    this.path = path
  }
}

function fail(path: string, message: string): never {
  throw new StateValidationError(path, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, 'must be a string')
  return value
}

function readBoolean(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') fail(path, 'must be a boolean')
  return value
}

function readPosition(value: unknown, path: string): Position {
  if (value === undefined) return 'tail'
  if (typeof value !== 'string' || !(POSITIONS as readonly string[]).includes(value)) {
    fail(path, `must be one of ${POSITIONS.join(', ')}`)
  }
  return value as Position
}

function readOrder(value: unknown, path: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number or null')
  return value
}

function readId(value: unknown, path: string): string {
  const id = readString(value, path)
  if (!SECTION_ID.test(id)) fail(path, 'must match [a-z0-9][a-z0-9-]{5,39}')
  return id
}

/** Validate and normalize a stored state document, rejecting unknown section fields. */
export function normalizeState(input: unknown): LayerState {
  if (!isRecord(input)) fail('', 'state must be a JSON object')
  const version = input.version ?? 1
  if (version !== 1) fail('version', 'unsupported state version (expected 1)')
  const enabled = readBoolean(input.enabled, 'enabled', true)
  const rawSections = input.sections ?? []
  if (!Array.isArray(rawSections)) fail('sections', 'must be an array')
  if (rawSections.length > MAX_SECTIONS) fail('sections', `holds more than ${MAX_SECTIONS} sections`)

  const seen = new Set<string>()
  const sections = rawSections.map((raw, index) => {
    const path = `sections[${index}]`
    if (!isRecord(raw)) fail(path, 'must be an object')
    for (const key of Object.keys(raw)) {
      if (!['id', 'title', 'text', 'position', 'order', 'enabled', 'interpolate'].includes(key)) {
        fail(`${path}.${key}`, 'unknown field')
      }
    }
    const id = readId(raw.id, `${path}.id`)
    if (seen.has(id)) fail(`${path}.id`, `duplicate section id "${id}"`)
    seen.add(id)
    const title = readString(raw.title ?? '', `${path}.title`)
      .trim()
      .slice(0, MAX_TITLE_LENGTH)
    const text = readString(raw.text ?? '', `${path}.text`)
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > MAX_TEXT_BYTES) fail(`${path}.text`, `is ${bytes} bytes; the limit is ${MAX_TEXT_BYTES}`)
    return {
      id,
      title: title === '' ? `Section ${index + 1}` : title,
      text,
      position: readPosition(raw.position, `${path}.position`),
      order: readOrder(raw.order, `${path}.order`),
      enabled: readBoolean(raw.enabled, `${path}.enabled`, true),
      interpolate: readBoolean(raw.interpolate, `${path}.interpolate`, false),
    } satisfies SectionSpec
  })

  return { version: 1, enabled, sections }
}
