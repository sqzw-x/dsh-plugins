/**
 * Host half: extends the stock local file-reference provider with listings for
 * `..` queries that leave the Session workspace root. The bundle patch disables
 * the stock provider because only one provider can own `ctx.fileReferences`.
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

export const name = 'dsh-parent-reference'

export const inject = ['agents', 'workingDirectory']

export const Config: typeof LocalFileReferenceService.Config = LocalFileReferenceService.Config

export type Config = LocalFileReferenceConfig

/** Local file-reference provider that also answers out-of-workspace `..` queries. */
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
   * Answer parent-relative queries; every other query stays with the stock
   * provider. The workspace root is fetched only for parent-relative queries.
   */
  override async list(agent: Agent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    if (!looksLikeParentQuery(query)) return super.list(agent, query, signal)
    /* DSH 0.4's stock provider can read a workspace on a remote execution host.
     * This extension reads the local filesystem, so leave those queries to it. */
    if (this.ctx.workingDirectory.host(agent.session) !== undefined) return super.list(agent, query, signal)
    const root = await this.ctx.workingDirectory.ensure(agent, signal)
    const listing = resolveParentQuery(root, query)
    if (listing === undefined) return super.list(agent, query, signal)
    return readParentListing(root, listing, this.parentOptions, signal)
  }
}

/** Mount the parent-aware provider for this profile row. */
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
