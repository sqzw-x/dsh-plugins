/** Test doubles and bundle artifact contracts shared by the plugins. */
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'

export interface TestRoute {
  kind: string
  path: string
  handler: (request: IncomingMessage, response: ServerResponse) => unknown
}

export interface CapturedResponse {
  status: number
  headers: Record<string, string | number | string[]>
  body: string
}

/** Wait for cordis effects to settle after mounting a plugin. */
export function tick(ms = 40): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A `webServer` double that records routes instead of binding a socket; drive a
 * recorded route through `callRoute`.
 */
export class FakeWebServer extends Service {
  routes: TestRoute[] = []

  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }

  /** Record a route and return its disposer. */
  register(route: TestRoute): () => void {
    this.routes.push(route)
    return () => {
      this.routes = this.routes.filter((entry) => entry !== route)
    }
  }

  /** The recorded route for an exact path. */
  route(path: string): TestRoute {
    const found = this.routes.find((entry) => entry.path === path)
    if (found === undefined) {
      throw new Error(
        `route ${path} is not registered (have: ${this.routes.map((entry) => entry.path).join(', ') || 'none'})`,
      )
    }
    return found
  }
}

/** Build a request-shaped readable; an omitted body means an empty request. */
export function makeRequest(method: string, body?: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const stream = body === undefined ? Readable.from([]) : Readable.from([Buffer.from(JSON.stringify(body))])
  return Object.assign(stream, {
    method,
    headers: {
      host: '127.0.0.1:0',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    url: '/',
  }) as unknown as IncomingMessage
}

/** Build a response double whose `captured` holds status, headers and body. */
export function makeResponse(): ServerResponse & { captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 0, headers: {}, body: '' }
  const response = {
    captured,
    get statusCode() {
      return captured.status
    },
    set statusCode(value: number) {
      captured.status = value
    },
    setHeader(name: string, value: string | number | string[]) {
      captured.headers[String(name).toLowerCase()] = value
    },
    end(chunk?: unknown) {
      captured.body = chunk === undefined || chunk === null ? '' : String(chunk)
    },
  }
  return response as unknown as ServerResponse & { captured: CapturedResponse }
}

/** Invoke a recorded route the way the web server would. */
export async function callRoute(
  route: TestRoute,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | number | string[]>; json: unknown; body: string }> {
  const response = makeResponse()
  await route.handler(makeRequest(method, body, headers), response)
  const { status, headers: responseHeaders, body: text } = response.captured
  let json: unknown
  try {
    json = text === '' ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status, headers: responseHeaders, json, body: text }
}

/**
 * Assert the browser half is a loadable module-table entry with the package id
 * and the `apply`/`inject` exports the loader expects.
 */
export function assertClientBundle(file: string, id: string): string {
  const source = readFileSync(file, 'utf8')
  if (!source.startsWith('window.__ModuleLoader__.load({')) {
    throw new Error(`${file}: missing the window.__ModuleLoader__ wrapper`)
  }
  if (!source.includes(`id: ${JSON.stringify(id)}`)) {
    throw new Error(`${file}: module id is not ${JSON.stringify(id)} (the client roster keys by package name)`)
  }
  if (!/exports\.apply\s*=/.test(source)) throw new Error(`${file}: does not export apply`)
  if (!/exports\.inject\s*=/.test(source)) throw new Error(`${file}: does not export inject`)
  return source
}

/** Assert the host half is importable and exports `apply` and the expected name. */
export async function assertHostBundle(
  file: string,
  { name }: { name?: string } = {},
): Promise<Record<string, unknown>> {
  const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>
  if (typeof module.apply !== 'function') throw new Error(`${file}: does not export apply`)
  if (name !== undefined && module.name !== name) {
    throw new Error(`${file}: plugin name is ${JSON.stringify(module.name)}, expected ${JSON.stringify(name)}`)
  }
  return module
}

interface SystemPromptContext {
  plugin(plugin: unknown, config?: Record<string, unknown>): unknown
  systemPrompt: {
    assemble(options: unknown): unknown
  }
}

/**
 * Minimal `sessionProjections` service because DSH 0.3.0's prompt registry waits
 * for it; test assemblies carry no Session, so the registered handle is inert.
 */
export class FakePromptProjections extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections')
  }

  register(): { dispose(): Promise<void>; stateOf(): undefined; readerFor(): undefined } {
    return { dispose: async () => undefined, stateOf: () => undefined, readerFor: () => undefined }
  }
}

/**
 * Mount the real prompt registry, importing it lazily so plugins that never touch
 * the prompt do not need it installed.
 */
export async function mountPromptRegistry(
  ctx: Context,
  config: Record<string, unknown> = {},
): Promise<{ renderPrompt: (...args: never[]) => unknown; assemble: (options: unknown) => unknown }> {
  const { default: SystemPrompt, renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const target = ctx as unknown as SystemPromptContext
  new FakePromptProjections(ctx)
  target.plugin(SystemPrompt, { includeRuntimeContext: false, ...config })
  await tick()
  return {
    renderPrompt,
    assemble: (options: unknown) => target.systemPrompt.assemble(options),
  }
}
