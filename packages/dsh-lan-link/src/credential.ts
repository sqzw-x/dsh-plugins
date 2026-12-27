/**
 * Obtains an authenticated URL for an authority. DSH ≤ 0.2.2 exposes
 * `connection.authenticatedUrl`; DSH 0.2.3+ publishes the launch token through
 * the synchronous `webserver/entry-url` event instead. Both are supported.
 */

export interface CredentialContext {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  emit?(service: unknown, event: string, ...args: unknown[]): unknown
}

export interface EntryUrl {
  label?: string
  url?: string
  open?: boolean
}

interface CredentialLogger {
  warn(message: string): void
}

const TOKEN_QUERY = 'token'

function tokenOf(value: unknown, base: string): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  try {
    const token = new URL(value, base).searchParams.get(TOKEN_QUERY)
    return token === null || token === '' ? undefined : token
  } catch {
    return undefined
  }
}

export class CredentialResolver {
  private readonly ctx: CredentialContext
  private readonly logger: CredentialLogger
  private token: string | undefined
  private legacy: ((base: string) => string | undefined) | undefined | 'absent'

  constructor(ctx: CredentialContext, logger: CredentialLogger) {
    this.ctx = ctx
    this.logger = logger
  }

  start(): void {
    if (typeof this.ctx.on !== 'function') return
    try {
      this.ctx.on('webserver/entry-url', (...args: unknown[]) => {
        const [base, entries] = args as [unknown, unknown]
        const token = this.scan(entries, typeof base === 'string' ? base : 'http://127.0.0.1/')
        if (token !== undefined) this.token = token
      })
    } catch (error) {
      this.logger.warn(`lan-link: cannot listen for the launch token: ${String(error)}`)
    }
  }

  authenticatedUrl(base: string): string | undefined {
    const legacy = this.legacyUrl()
    if (legacy !== undefined) return legacy(base)
    if (tokenOf(base, base) !== undefined) return base
    const token = this.token ?? this.discover(base)
    if (token === undefined) return undefined
    try {
      const url = new URL(base)
      url.searchParams.set(TOKEN_QUERY, token)
      return url.href
    } catch {
      return undefined
    }
  }

  available(): boolean {
    return this.legacyUrl() !== undefined || this.token !== undefined
  }

  private legacyUrl(): ((base: string) => string | undefined) | undefined {
    if (this.legacy !== undefined) return this.legacy === 'absent' ? undefined : this.legacy
    const connection = this.ctx.get?.('connection') as { authenticatedUrl?: unknown } | undefined
    if (connection === undefined || typeof connection.authenticatedUrl !== 'function') {
      this.legacy = 'absent'
      return undefined
    }
    // Keep the receiver: the real service reads `this`, and a detached call would
    // throw into the catch below and look like "no token".
    const call = (base: string): string | undefined => {
      try {
        const value = (connection.authenticatedUrl as (input: string) => unknown).call(connection, base)
        return typeof value === 'string' && value !== '' ? value : undefined
      } catch {
        return undefined
      }
    }
    this.legacy = call
    return call
  }

  private discover(base: string): string | undefined {
    const webServer = this.ctx.get?.('webServer')
    if (webServer === undefined || typeof this.ctx.emit !== 'function') return undefined
    const entries: EntryUrl[] = []
    try {
      this.ctx.emit(webServer, 'webserver/entry-url', base, entries)
    } catch (error) {
      this.logger.warn(`lan-link: the harness refused an entry-url query: ${String(error)}`)
      return undefined
    }
    const token = this.scan(entries, base)
    if (token !== undefined) this.token = token
    return token
  }

  private scan(entries: unknown, base: string): string | undefined {
    if (!Array.isArray(entries)) return undefined
    for (const entry of entries) {
      const url = (entry as EntryUrl | null)?.url
      const token = tokenOf(url, base)
      if (token !== undefined) return token
    }
    return undefined
  }
}
