/**
 * Persisted section list in one JSON file, re-read when its stat changes. Hand
 * edits and the editor share this file; parse failures keep the last good state.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomeDisplay, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { emptyState, normalizeState, StateValidationError, type LayerState } from './types.ts'

export interface StoreLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export type StoreSource = 'memory' | 'file' | 'missing' | 'unreadable'

export interface PromptStoreOptions {
  path: string
  logger: StoreLogger
}

interface FileStamp {
  mtimeMs: number
  size: number
}

function stampOf(path: string): FileStamp | undefined {
  try {
    const stat = statSync(path)
    return { mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return undefined
  }
}

function sameStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

/** Render a path for the UI without leaking the machine-specific home directory. */
export function displayPath(path: string): string {
  const home = resolveDshHome()
  const prefix = home.endsWith('/') ? home : `${home}/`
  if (path === home) return dshHomeDisplay(home)
  if (path.startsWith(prefix)) return `${dshHomeDisplay(home)}${path.slice(home.length)}`
  return path
}

export class PromptStore {
  private readonly path: string
  private readonly logger: StoreLogger
  private state: LayerState = emptyState()
  private stamp: FileStamp | undefined
  private source: StoreSource = 'missing'
  private error: string | undefined
  private loaded = false

  constructor(options: PromptStoreOptions) {
    this.path = options.path
    this.logger = options.logger
  }

  file(): string {
    return this.path
  }

  displayPath(): string {
    return displayPath(this.path)
  }

  origin(): StoreSource {
    return this.source
  }

  lastError(): string | undefined {
    return this.error
  }

  /** The current state, re-reading the file when it changed on disk. */
  current(): LayerState {
    if (!this.loaded) {
      // Stamp on first read: undefined would treat an existing file as missing.
      this.loaded = true
      this.reload(stampOf(this.path))
      return this.state
    }
    const stamp = stampOf(this.path)
    if (!sameStamp(stamp, this.stamp)) this.reload(stamp)
    return this.state
  }

  save(input: unknown): LayerState {
    const next = normalizeState(input)
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, this.path)
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        // The temp file never existed, or the rename already consumed it.
      }
      throw error
    }
    try {
      chmodSync(this.path, 0o600)
    } catch {
      // Filesystems without POSIX modes still store the file.
    }
    this.state = next
    this.stamp = stampOf(this.path)
    this.source = 'memory'
    this.error = undefined
    this.loaded = true
    return next
  }

  /** Re-read the file; a failed read keeps the previous state live. */
  private reload(stamp: FileStamp | undefined): void {
    if (stamp === undefined) {
      this.state = emptyState()
      this.stamp = undefined
      this.source = 'missing'
      this.error = undefined
      return
    }
    try {
      const text = readFileSync(this.path, 'utf8')
      this.state = normalizeState(JSON.parse(text))
      this.stamp = stamp
      this.source = 'file'
      this.error = undefined
    } catch (error) {
      this.stamp = stamp
      this.source = 'unreadable'
      this.error =
        error instanceof StateValidationError ? error.message : error instanceof Error ? error.message : String(error)
      this.logger.warn(
        `system-prompt-insertion: cannot read ${displayPath(this.path)} (${this.error}); keeping the previous state`,
      )
    }
  }
}
