/**
 * dsh-parent-reference — host half.
 *
 * The stock local file-reference provider bounds completion to the Session
 * workspace root. This provider subclasses it, keeping the ordinary `@`
 * behavior, prompt guidance and cache warm-up, and adds listings for queries
 * whose `..` path leaves that root. The bundle patch disables the stock
 * provider row because only one provider can own `ctx.fileReferences`.
 *
 * @module dsh-parent-reference
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference'
import LocalFileReferenceService, {
  type Config as LocalFileReferenceConfig,
} from '@deepseek-ai/dsh-file-reference-local'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  DEFAULT_PARENT_EXCLUDED_DIRECTORIES,
  DEFAULT_PARENT_MAX_RESULTS,
  looksLikeParentQuery,
  readParentListing,
  resolveParentQuery,
  type ParentSearchOptions,
} from './parent.ts'

/** Stable Cordis plugin name. */
export const name = 'dsh-parent-reference'

/** Services the provider needs before it can answer queries. */
export const inject = ['agents', 'workingDirectory']

/** The stock provider's schema is also this provider's configuration schema. */
export const Config: typeof LocalFileReferenceService.Config = LocalFileReferenceService.Config

/** Configuration accepted by the provider row. */
export type Config = LocalFileReferenceConfig

/**
 * Local file-reference provider with parent-relative directory discovery.
 *
 * Everything that does not ask for a `..` listing is delegated to the stock
 * provider unchanged, including its workspace index, invalidation, prompt
 * installation and cleanup.
 */
export class ParentFileReferenceService extends LocalFileReferenceService {
  private readonly parentOptions: ParentSearchOptions

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, config)
    this.parentOptions = {
      maxResults: config.maxResults ?? DEFAULT_PARENT_MAX_RESULTS,
      excludedDirectories: config.excludedDirectories ?? [...DEFAULT_PARENT_EXCLUDED_DIRECTORIES],
    }
  }

  /**
   * Answer parent-relative directory queries; leave every other query to the
   * stock provider. The working directory is fetched here only for queries
   * that could be parent-relative, so ordinary completion keeps its exact
   * original path.
   */
  override async list(agent: Agent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    if (!looksLikeParentQuery(query)) return super.list(agent, query, signal)
    /* DSH 0.4's stock provider can read a workspace on a remote execution
     * host. This extension reads the local filesystem directly, so when the
     * Session selected a remote host leave the query to the stock provider
     * instead of resolving paths against the wrong machine. */
    if (this.ctx.workingDirectory.host(agent.session) !== undefined) return super.list(agent, query, signal)
    const root = await this.ctx.workingDirectory.ensure(agent, signal)
    const listing = resolveParentQuery(root, query)
    if (listing === undefined) return super.list(agent, query, signal)
    return readParentListing(root, listing, this.parentOptions, signal)
  }
}

/**
 * Mount the parent-aware provider for this profile row.
 * @param ctx - the profile row's context.
 * @param config - the validated row configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  new ParentFileReferenceService(ctx, config)
}

export {
  DEFAULT_PARENT_EXCLUDED_DIRECTORIES,
  DEFAULT_PARENT_MAX_RESULTS,
  looksLikeParentQuery,
  readParentListing,
  resolveParentQuery,
} from './parent.ts'
export type { ParentListing, ParentSearchOptions } from './parent.ts'
