/**
 * Same-origin JSON routes behind the settings page. A save answers before writing
 * because the write restarts the plugin row and would dispose the handler; reads
 * expose the process credential, so requests check Origin, content type, and body size.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { LanLinkContext, WebRouteHandler, WebServerLike } from './context.js'
import { MAX_BODY_BYTES, readSettingsPatch, type SettingsIssue, type SettingsPatch } from './config.js'
import type { LanLinkSnapshot } from './state.js'

export const ROUTE_PREFIX = '/dsh-lan-link'
export const STATE_PATH = `${ROUTE_PREFIX}/state`
export const CONFIG_PATH = `${ROUTE_PREFIX}/config`

/** What the routes need from the plugin. */
export interface RouteDeps {
  snapshot(): LanLinkSnapshot
  save(patch: SettingsPatch): Promise<void>
  readOnlyReason(): string | undefined
  logger: {
    info(message: string): void
    warn(message: string): void
  }
}

type Envelope = Record<string, unknown>

function sendJson(res: ServerResponse, status: number, payload: Envelope): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function reject(res: ServerResponse, status: number, code: string, message: string, issues?: SettingsIssue[]): void {
  sendJson(res, status, {
    ok: false,
    error: { code, message, ...(issues === undefined ? {} : { issues }) },
  })
}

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
    // Answer first: the write restarts this row and would dispose the response.
    sendJson(res, 202, { ok: true, pending: true })
    setImmediate(() => {
      void deps.save(patch).catch((error: unknown) => {
        deps.logger.warn(`lan-link: settings update failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
  }
}

/** Register both routes once a web server exists (via `inject`, or immediately for a test double). */
export function registerRoutes(ctx: LanLinkContext, deps: RouteDeps): void {
  const mount = (webServer: WebServerLike | undefined): void => {
    if (webServer === undefined || typeof webServer.register !== 'function') return
    // Keep the receiver: `webServer.register` relies on `this`.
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
