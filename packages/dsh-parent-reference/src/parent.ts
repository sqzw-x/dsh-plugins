/**
 * Parent-relative `@` completion for the local filesystem. Candidate paths keep
 * the typed spelling (`../sibling/notes.md`) so Tab drilling stays relative.
 */
import { lstat, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference'

/** Matches the stock local provider's default. */
export const DEFAULT_PARENT_MAX_RESULTS = 20

/** Directory basenames omitted by default; the provider config can override. */
export const DEFAULT_PARENT_EXCLUDED_DIRECTORIES: readonly string[] = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
]

export interface ParentSearchOptions {
  readonly maxResults: number
  readonly excludedDirectories: readonly string[]
}

export interface ParentListing {
  /** Directory prefix as typed after `@`, normalized to `/` and ending in `/`. */
  readonly directory: string
  readonly fragment: string
  readonly absolute: string
}

function normalizeQuery(query: string): string {
  return query.replaceAll('\\', '/')
}

function isAbsoluteQuery(query: string): boolean {
  return query.startsWith('/') || /^[A-Za-z]:\//u.test(query)
}

/** Cheap syntax check run before asking for the Session root. */
export function looksLikeParentQuery(query: string): boolean {
  return normalizeQuery(query).split('/').includes('..')
}

/**
 * Split a path query into directory prefix and trailing fragment. A trailing `..`
 * is a navigation step, so `../..` lists like `../../`.
 */
function splitPathQuery(query: string): { directory: string; fragment: string } | undefined {
  if (query === '..' || query.endsWith('/..')) {
    return { directory: `${query}/`, fragment: '' }
  }
  const slash = query.lastIndexOf('/')
  if (slash < 0) return undefined
  return { directory: query.slice(0, slash + 1), fragment: query.slice(slash + 1) }
}

/**
 * Return a listing target only for relative queries whose literal `..` escapes
 * the workspace root; everything else stays with the stock provider.
 */
export function resolveParentQuery(rawRoot: string, rawQuery: string): ParentListing | undefined {
  const query = normalizeQuery(rawQuery)
  if (query === '' || isAbsoluteQuery(query)) return undefined
  const parts = splitPathQuery(query)
  if (parts === undefined || !parts.directory.split('/').includes('..')) return undefined

  const root = resolve(rawRoot)
  const absolute = resolve(root, parts.directory)
  const fromRoot = relative(root, absolute)
  const outside = fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)
  if (!outside) return undefined
  return { ...parts, absolute }
}

/**
 * List direct entries of a parent-relative directory and rank them by fragment.
 * Symbolic links in explicitly named segments are refused like the stock provider.
 */
export async function readParentListing(
  rawRoot: string,
  listing: ParentListing,
  options: ParentSearchOptions,
  signal: AbortSignal,
): Promise<FileReferenceCandidate[]> {
  signal.throwIfAborted()
  const excluded = new Set(options.excludedDirectories)
  if (listing.directory.split('/').some((segment) => segment !== '' && excluded.has(segment))) return []

  const root = resolve(rawRoot)
  const absolute = await resolveListedDirectory(root, listing.directory.split('/').filter(Boolean), signal)
  if (absolute === undefined) return []

  let entries
  try {
    entries = await readdir(absolute, { withFileTypes: true })
  } catch {
    signal.throwIfAborted()
    return []
  }
  signal.throwIfAborted()
  entries.sort((left, right) => compareText(left.name, right.name))

  const candidates: FileReferenceCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') && !listing.fragment.startsWith('.')) continue
    if (entry.isDirectory()) {
      if (excluded.has(entry.name)) continue
      candidates.push({ path: `${listing.directory}${entry.name}`, kind: 'directory' })
    } else if (entry.isFile()) {
      candidates.push({ path: `${listing.directory}${entry.name}`, kind: 'file' })
    }
  }
  return rankCandidates(candidates, listing.fragment, options.maxResults)
}

/**
 * Walk typed segments from the root, rejecting symlinks and non-directories.
 * `..` moves to the filesystem parent without lstat, so ancestors of the
 * workspace are allowed even when their spelling crosses a system symlink.
 */
async function resolveListedDirectory(
  root: string,
  segments: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  let current = root
  for (const segment of segments) {
    signal.throwIfAborted()
    if (segment === '.') continue
    if (segment === '..') {
      current = dirname(current)
      continue
    }
    current = join(current, segment)
    try {
      const status = await lstat(current)
      signal.throwIfAborted()
      if (status.isSymbolicLink() || !status.isDirectory()) return undefined
    } catch {
      signal.throwIfAborted()
      return undefined
    }
  }
  return current
}

interface RankedPath {
  candidate: FileReferenceCandidate
  score: number
}

/** Stock ordering: exact, prefix, substring, subsequence; directories ahead on ties. */
function rankCandidates(
  candidates: readonly FileReferenceCandidate[],
  query: string,
  limit: number,
): FileReferenceCandidate[] {
  const ranked: RankedPath[] = []
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, query)
    if (score !== undefined) ranked.push({ candidate, score })
  }
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      kindRank(left.candidate.kind) - kindRank(right.candidate.kind) ||
      (query === '' ? 0 : left.candidate.path.length - right.candidate.path.length) ||
      compareText(left.candidate.path, right.candidate.path),
  )
  return ranked.slice(0, Math.max(0, limit)).map((entry) => entry.candidate)
}

function scoreCandidate(candidate: FileReferenceCandidate, query: string): number | undefined {
  if (query === '') return 0
  const path = candidate.path.toLowerCase()
  const name = path.slice(path.lastIndexOf('/') + 1)
  const needle = query.toLowerCase()
  const directoryBonus = candidate.kind === 'directory' ? 25 : 0
  if (name === needle) return 1_000 + directoryBonus
  if (name.startsWith(needle)) return 900 + directoryBonus
  if (name.includes(needle)) return 700 + directoryBonus
  if (path.includes(needle)) return 500 + directoryBonus
  const subsequence = subsequenceScore(path, needle)
  return subsequence === undefined ? undefined : 300 + subsequence + directoryBonus
}

function subsequenceScore(target: string, query: string): number | undefined {
  let targetIndex = 0
  let gap = 0
  for (const character of query) {
    const found = target.indexOf(character, targetIndex)
    if (found < 0) return undefined
    gap += found - targetIndex
    targetIndex = found + 1
  }
  return Math.max(0, 100 - gap)
}

function kindRank(kind: FileReferenceCandidate['kind']): number {
  return kind === 'directory' ? 0 : 1
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
