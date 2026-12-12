/**
 * How this process obtains an authenticated URL for an arbitrary authority.
 *
 * ## Why this is not one call
 *
 * The harness mints one random launch token per process and prints it once at
 * startup. Two host APIs have exposed it:
 *
 *  - `connection.authenticatedUrl(base)`, a method of the Connection service
 *    (DSH 0.2.0-rc.2 … 0.2.2).
 *  - `webserver/entry-url`, a Cordis event the web app emits with a base URL and
 *    an entry list; the authentication-token plugin appends the launch-token URL
 *    to that list. DSH 0.2.3 moved the token there and left the Connection
 *    service with no URL accessor at all.
 *
 * A plugin that only knows the first form silently does nothing on the second
 * (its guard is a `typeof` check, so there is not even an error to read). This
 * module asks for BOTH, in that order, and emits the event itself when nothing
 * was captured passively — the emit is synchronous, so the answer arrives in the
 * same tick and load order between this plugin and the token plugin stops
 * mattering.
 *
 * @module dsh-lan-link/credential
 */

/** The slice of the host context this module reads. */
export interface CredentialContext {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  emit?(service: unknown, event: string, ...args: unknown[]): unknown
}

/** One entry a `webserver/entry-url` listener appended. */
export interface EntryUrl {
  label?: string
  url?: string
  open?: boolean
}

/** The logging surface this module needs. */
interface CredentialLogger {
  warn(message: string): void
}

/** The query parameter the harness accepts as a launch token. */
const TOKEN_QUERY = 'token'

/**
 * Pull the launch token out of a URL that carries one.
 * @param value - absolute or relative URL.
 * @param base - base used to resolve a relative URL.
 * @returns the token, or undefined.
 */
function tokenOf(value: unknown, base: string): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  try {
    const token = new URL(value, base).searchParams.get(TOKEN_QUERY)
    return token === null || token === '' ? undefined : token
  } catch {
    return undefined
  }
}

/**
 * Resolves the authenticated form of one authority, whatever this harness
 * version offers.
 */
export class CredentialResolver {
  private readonly ctx: CredentialContext
  private readonly logger: CredentialLogger
  private token: string | undefined
  private legacy: ((base: string) => string | undefined) | undefined | 'absent'

  /**
   * @param ctx - host context carrying `connection`, `webServer`, `on`, `emit`.
   * @param logger - diagnostics; nothing here throws upward.
   */
  constructor(ctx: CredentialContext, logger: CredentialLogger) {
    this.ctx = ctx
    this.logger = logger
  }

  /**
   * Capture tokens the harness advertises on its own, when the host allows
   * listening to events. Optional: the resolver also emits the event itself.
   */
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

  /**
   * The authenticated form of an authority, or undefined while no token is
   * available yet (the harness publishes one only after it starts serving).
   * @param base - e.g. `http://192.168.0.2:56300`.
   * @returns the same authority with the session token attached.
   */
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

  /** Whether this process has a token (or the legacy accessor) at all. */
  available(): boolean {
    return this.legacyUrl() !== undefined || this.token !== undefined
  }

  /** The legacy accessor, resolved once. */
  private legacyUrl(): ((base: string) => string | undefined) | undefined {
    if (this.legacy !== undefined) return this.legacy === 'absent' ? undefined : this.legacy
    const connection = this.ctx.get?.('connection') as { authenticatedUrl?: unknown } | undefined
    if (connection === undefined || typeof connection.authenticatedUrl !== 'function') {
      this.legacy = 'absent'
      return undefined
    }
    // Keep the receiver: the real service reads its own state (`this`), and a
    // detached call would throw where the catch below turns it into a silent
    // 'no token', which is the failure mode this module exists to end.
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

  /**
   * Ask the harness for one authenticated URL by emitting its own entry-url
   * event, then keep the token it hands back.
   * @param base - a loopback authority of the running web server.
   * @returns the token, or undefined when no listener supplied one.
   */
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

  /**
   * Find the first launch token among appended entries.
   * @param entries - whatever the listeners appended.
   * @param base - base used to resolve a relative URL.
   * @returns the token, or undefined.
   */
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
