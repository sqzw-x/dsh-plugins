/**
 * Parent-relative `@` completion for the local filesystem.
 *
 * The stock local provider only lists directories that resolve inside the
 * Session workspace. This module answers the narrow extension the package adds:
 * directory-scoped queries that leave the workspace through a `..` segment.
 * Everything else stays with the stock provider.
 *
 * Candidate paths keep the spelling the user typed (`../sibling/notes.md`), so
 * continuing to drill with Tab remains relative while the menu is open.
 */
import { lstat, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference'

/** Default candidate count, matching the stock local provider. */
export const DEFAULT_PARENT_MAX_RESULTS = 20

/**
 * Default directory basenames omitted from listing, matching the stock local
 * provider's documented defaults. The provider's own Config can override both
 * this list and the result count.
 */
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

/** Limits used while answering one parent-relative query. */
export interface ParentSearchOptions {
  /** Maximum candidates returned for one query. */
  readonly maxResults: number
  /** Directory basenames never offered or descended into. */
  readonly excludedDirectories: readonly string[]
}

/** A query that resolves outside the workspace root. */
export interface ParentListing {
  /** Directory prefix as typed after `@`, normalized to `/` and ending in `/`. */
  readonly directory: string
  /** Fragment used to rank entries in that directory. */
  readonly fragment: string
  /** Absolute directory the listing resolves to. */
  readonly absolute: string
}

function normalizeQuery(query: string): string {
  return query.replaceAll('\\', '/')
}

function isAbsoluteQuery(query: string): boolean {
  return query.startsWith('/') || /^[A-Za-z]:\//u.test(query)
}

/**
 * Cheap syntax check used before asking the working-directory service for the
 * Session root. A false result leaves the stock provider completely untouched.
 * @param query - path text following `@` or `@"`.
 * @returns whether a path segment is exactly `..`.
 */
export function looksLikeParentQuery(query: string): boolean {
  return normalizeQuery(query).split('/').includes('..')
}

/**
 * Split a path query into the directory prefix to list and the trailing name
 * fragment. A trailing `..` is a navigation step rather than a fragment, so
 * `../..` lists two levels up just like `../../`.
 * @param query - normalized non-empty path query.
 * @returns the directory prefix and fragment, or undefined when no directory is named.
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
 * Turn a query into a parent-directory listing only when it (a) is relative,
 * (b) contains a literal `..` segment, and (c) resolves outside the workspace
 * root. Queries that stay inside the root are left to the stock provider.
 * @param rawRoot - Session working directory.
 * @param rawQuery - path text following `@` or `@"`.
 * @returns the listing target, or undefined when the stock provider should answer.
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
 * List the direct entries of a parent-relative directory and rank them by the
 * trailing fragment. Symbolic links in any explicitly named path segment are
 * refused, as the stock provider refuses them during descent; `..` itself is
 * of course how the user leaves the root.
 * @param rawRoot - Session working directory.
 * @param listing - a target returned by {@link resolveParentQuery}.
 * @param options - result limit and excluded directory names.
 * @param signal - cancellation.
 * @returns ranked candidates, or an empty list when the target is unreadable.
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
  } catch (_error: unknown) {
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
 * Walk the typed segments from the workspace root so symbolic-link directories
 * and non-directories in an explicit prefix are rejected. `..` moves to the
 * filesystem parent without an lstat on that ancestor itself: ancestors of the
 * workspace are allowed, including paths whose spellings cross a system symlink.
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
    } catch (_error: unknown) {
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

/**
 * Rank against the typed fragment using the stock provider's ordering:
 * exact, prefix, substring, then subsequence, with directories ahead on ties.
 */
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
