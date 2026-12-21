/**
 * The same-origin HTTP surface behind the settings page.
 *
 * ## Why routes at all
 *
 * The values this page edits (interface, port, allow list) live in the profile
 * patch, which only the host can write through the config editor. The browser
 * half therefore needs one small JSON API: read the effective configuration and
 * the live listener state, and post a patch back.
 *
 * ## Order of a save
 *
 * Changing an ordinary config field restarts the plugin row, and this route is
 * served BY that row. Awaiting the write before answering would therefore
 * dispose the handler mid-response and the browser would see a network error
 * for a save that actually landed. The route answers first, then writes: the
 * page polls `/state` and either sees the new values or the recorded error.
 *
 * ## Trust boundary
 *
 * Reads expose the LAN topology and, through the links, the process credential —
 * so both routes are guarded the same way as the rest of this repository: a
 * cross-site `fetch` cannot pass the `Origin` check, a form post cannot send
 * `application/json` without a preflight the server never grants, and bodies are
 * bounded before they are buffered.
 *
 * @module dsh-lan-link/routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { LanLinkContext, WebRouteHandler, WebServerLike } from './context.js'
import { MAX_BODY_BYTES, readSettingsPatch, type SettingsIssue, type SettingsPatch } from './config.js'
import type { LanLinkSnapshot } from './state.js'

/** URL prefix of every route this plugin owns. */
export const ROUTE_PREFIX = '/dsh-lan-link'

/** Route serving the status document. */
export const STATE_PATH = `${ROUTE_PREFIX}/state`

/** Route accepting a settings patch. */
export const CONFIG_PATH = `${ROUTE_PREFIX}/config`

/** What the routes need from the plugin. */
export interface RouteDeps {
  /** The current status document. */
  snapshot(): LanLinkSnapshot
  /** Persist a validated patch into the profile row. */
  save(patch: SettingsPatch): Promise<void>
  /** Why the profile cannot be written here, or undefined when it can. */
  readOnlyReason(): string | undefined
  /** Diagnostics for rejected requests and failed writes. */
  logger: {
    info(message: string): void
    warn(message: string): void
  }
}

/** One JSON response envelope. */
type Envelope = Record<string, unknown>

function sendJson(res: ServerResponse, status: number, payload: Envelope): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/** As a 4xx answer the page can render. */
function reject(res: ServerResponse, status: number, code: string, message: string, issues?: SettingsIssue[]): void {
  sendJson(res, status, {
    ok: false,
    error: { code, message, ...(issues === undefined ? {} : { issues }) },
  })
}

/** Whether the request's Origin, when sent, is this same origin. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Read a bounded JSON body. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const declared = Number(req.headers['content-length'] ?? '0')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw Object.assign(new Error('request body is too large'), { status: 413, code: 'too-large' })
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buffer.length
    if (total > MAX_BODY_BYTES)
      throw Object.assign(new Error('request body is too large'), { status: 413, code: 'too-large' })
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { status: 400, code: 'invalid-json' })
  }
}

/** Handle one GET /state. */
function stateHandler(deps: RouteDeps) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    if (!sameOrigin(req)) return reject(res, 403, 'cross-origin', 'cross-origin request refused')
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET')
      return reject(res, 405, 'method-not-allowed', 'use GET')
    }
    sendJson(res, 200, { ok: true, ...deps.snapshot() })
  }
}

/** Handle one POST /config. */
function configHandler(deps: RouteDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!sameOrigin(req)) return reject(res, 403, 'cross-origin', 'cross-origin request refused')
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return reject(res, 405, 'method-not-allowed', 'use POST')
    }
    const contentType = String(req.headers['content-type'] ?? '')
    if (!contentType.toLowerCase().startsWith('application/json')) {
      return reject(res, 415, 'unsupported-media-type', 'send application/json')
    }
    const readOnly = deps.readOnlyReason()
    if (readOnly !== undefined) return reject(res, 409, 'read-only', readOnly)
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const status =
        typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 400
      const code =
        typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'invalid-body'
      return reject(res, status, code, error instanceof Error ? error.message : String(error))
    }
    const { patch, issues } = readSettingsPatch(body)
    if (patch === undefined) return reject(res, 422, 'invalid-settings', 'these values cannot be saved', issues)
    // Answer before writing: the write restarts this plugin row and would take
    // the response down with it (see the module note).
    sendJson(res, 202, { ok: true, pending: true })
    setImmediate(() => {
      void deps.save(patch).catch((error: unknown) => {
        deps.logger.warn(`lan-link: settings update failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
  }
}

/**
 * Register both routes, mounting them only once a web server exists.
 *
 * A context with `inject` (the real host) waits for the service instead of
 * polling; a test double that passes the server directly is mounted at once.
 *
 * @param ctx - the plugin context.
 * @param deps - status reader, settings writer, diagnostics.
 */
export function registerRoutes(ctx: LanLinkContext, deps: RouteDeps): void {
  const mount = (webServer: WebServerLike | undefined): void => {
    if (webServer === undefined || typeof webServer.register !== 'function') return
    // Keep the receiver: a web server's `register` is a method bound to its
    // instance, and calling it detached loses `this` (the failure is a warning
    // in the log and a page with no data, so it is worth spelling out).
    const route = (path: string, handler: WebRouteHandler) => (): (() => void) => {
      try {
        const disposer = webServer.register?.({ kind: 'exact', path, handler })
        return typeof disposer === 'function' ? disposer : () => {}
      } catch (error) {
        deps.logger.warn(`lan-link: cannot register ${path}: ${String(error)}`)
        return () => {}
      }
    }
    const effect = (register: () => () => void, label: string): void => {
      try {
        ctx.effect?.(register, label)
      } catch (error) {
        deps.logger.warn(`lan-link: cannot register ${label}: ${String(error)}`)
      }
    }
    effect(route(STATE_PATH, stateHandler(deps)), STATE_PATH)
    effect(route(CONFIG_PATH, configHandler(deps)), CONFIG_PATH)
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => mount(webCtx.get?.('webServer') as WebServerLike | undefined))
    return
  }
  mount(ctx.get?.('webServer') as WebServerLike | undefined)
}
