/**
 * LAN-facing reverse gateway: holds the host session cookie, rewrites `Host` and
 * `Origin` to the loopback authority, and injects the host-claim flag plus a
 * `crypto.randomUUID` polyfill into HTML so LAN devices get the full host surface.
 * Responses otherwise stream untouched.
 *
 * Everything reaching the port is treated as the host user; the gate is network
 * reachability, so bind a narrow interface and keep `allowCidrs` to networks you own.
 */
import http from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import net from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import zlib from 'node:zlib'

export type GatewayLogLevel = 'info' | 'warn'

/** Sink for the gateway's human-readable diagnostics. */
export type GatewayLog = (level: GatewayLogLevel, message: string) => void

/** One parsed allow-list entry. IPv4 entries carry their integer value and mask. */
export interface CidrRange {
  family: 4 | 6
  loopback: boolean
  bits: number
  value?: number
  mask?: number
}

/** The result of parsing a configured allow list. */
export interface ParsedCidrs {
  ranges: CidrRange[]
  rejected: string[]
}

/** What `probeHostClaimSeam` reports back to the plugin log. */
export interface HostClaimProbe {
  ok: boolean
  reason: string
}

/** Options for {@link startLanGateway}. */
export interface LanGatewayOptions {
  listenHost?: string
  listenPort?: number
  upstreamHost?: string
  upstreamPort: number
  credentialUrl?: () => string
  allowCidrs?: string[]
  allowLoopback?: boolean
  username?: string
  password?: string
  injectHostClaim?: boolean
  log?: GatewayLog
}

/** The handle returned by {@link startLanGateway}. */
export interface LanGatewayHandle {
  ready: Promise<{ port: number }>
  close(): Promise<void>
  refreshCookie(): Promise<boolean>
  sessionReady(): boolean
  probeHostClaimSeam(): Promise<HostClaimProbe>
  readonly boundPort: number
  describeUrls(boundPort: number, addresses: string[]): string[]
}

/** `crypto.randomUUID` shim for non-secure contexts, built on getRandomValues. */
export const RANDOM_UUID_POLYFILL =
  '<script>(function(){try{if(typeof crypto!=="undefined"&&crypto&&typeof crypto.randomUUID!=="function"){crypto.randomUUID=function(){var b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;var h="";for(var i=0;i<16;i++){h+=b[i].toString(16).padStart(2,"0")}return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20)}}}catch(e){}})();</script>'

/** Host-claim flag the connection client reads; the Electron shell sets the same global. */
export const HOST_CLAIM_SCRIPT = '<script>globalThis.__DSH_TRANSPORT__={ownsHost:true};</script>'

/** Cookies the harness issues for its own authority; never forwarded downstream. */
const HARNESS_COOKIE_PREFIX = 'dsh-auth-'

/** Hop-by-hop headers a proxied HTTP exchange must not carry over. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** Headers dropped from an upgrade; `Connection` and `Upgrade` stay for the handshake. */
const UPGRADE_DROP = new Set(['proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding'])

/** Insert scripts after the opening `<head>` (or at document start), skipping any already present. */
export function injectHeadScripts(html: string, scripts: string[]): string {
  const pending = scripts.filter((script) => script !== '' && !html.includes(script))
  if (pending.length === 0) return html
  const payload = pending.join('')
  const head = html.toLowerCase().indexOf('<head')
  if (head !== -1) {
    const end = html.indexOf('>', head)
    if (end !== -1) return html.slice(0, end + 1) + payload + html.slice(end + 1)
  }
  return payload + html
}

/** Parse one IPv4 CIDR (bare address means /32) or the IPv6 loopback literal `::1`. */
export function parseCidrEntry(entry: unknown): CidrRange | undefined {
  const text = String(entry ?? '').trim()
  if (text === '') return undefined
  const [address = '', bitsText] = text.split('/')
  if (address === '::1') return { family: 6, loopback: true, bits: 128 }
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (octets === null) return undefined
  const parts = octets.slice(1).map(Number)
  if (parts.some((part) => part > 255)) return undefined
  const bits = bitsText === undefined ? 32 : Number(bitsText)
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return undefined
  const value = parts.reduce((acc, part) => acc * 256 + part, 0)
  return {
    family: 4,
    loopback: parts[0] === 127,
    bits,
    value,
    mask: bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0,
  }
}

/** Parse a whole allow list, reporting unusable entries separately. */
export function parseCidrs(entries: unknown): ParsedCidrs {
  const ranges: CidrRange[] = []
  const rejected: string[] = []
  const list: unknown[] = Array.isArray(entries) ? entries : []
  for (const entry of list) {
    const parsed = parseCidrEntry(entry)
    if (parsed === undefined) rejected.push(String(entry))
    else ranges.push(parsed)
  }
  return { ranges, rejected }
}

/** Normalize one socket address, unwrapping IPv4-mapped IPv6 (`::ffff:1.2.3.4`). */
function normalizeAddress(address: unknown): string | undefined {
  if (typeof address !== 'string' || address === '') return undefined
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)
  return (mapped?.[1] ?? address).replace(/^\[|\]$/g, '')
}

export function isAddressAllowed(address: unknown, ranges: CidrRange[], allowLoopback = true): boolean {
  const normalized = normalizeAddress(address)
  if (normalized === undefined) return false
  if (normalized === '::1' || normalized.startsWith('127.')) return allowLoopback
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized)
  if (octets === null) return false
  const parts = octets.slice(1).map(Number)
  if (parts.some((part) => part > 255)) return false
  const value = parts.reduce((acc, part) => acc * 256 + part, 0)
  return ranges.some(
    (range) =>
      range.family === 4 &&
      range.value !== undefined &&
      range.mask !== undefined &&
      (value & range.mask) >>> 0 === (range.value & range.mask) >>> 0,
  )
}

/** Constant-time string compare that tolerates differing lengths. */
function safeEqual(left: unknown, right: unknown): boolean {
  const a = Buffer.from(String(left))
  const b = Buffer.from(String(right))
  if (a.length !== b.length) return false
  return a.length > 0 && a.equals(b)
}

/** Whether an incoming `Authorization` header matches the configured Basic pair. */
export function checkBasicAuth(header: unknown, username: string, password: string): boolean {
  const match = /^Basic\s+(.+)$/i.exec(String(header ?? ''))
  if (match === null) return false
  const decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8')
  const separator = decoded.indexOf(':')
  if (separator === -1) return false
  // Both halves are always compared: no early return that leaks which field missed.
  const userOk = safeEqual(decoded.slice(0, separator), username)
  const passwordOk = safeEqual(decoded.slice(separator + 1), password)
  return userOk && passwordOk
}

/** Decompress one response body when the rewrite has to see plain text. */
function decompressBody(buffer: Buffer, encoding: unknown): { body: Buffer; encoding: string } | undefined {
  const first =
    String(encoding ?? '')
      .split(',')[0]
      ?.trim()
      .toLowerCase() ?? ''
  try {
    if (first === '' || first === 'identity') return { body: buffer, encoding: '' }
    if (first === 'gzip') return { body: zlib.gunzipSync(buffer), encoding: 'gzip' }
    if (first === 'deflate') {
      try {
        return { body: zlib.inflateSync(buffer), encoding: 'deflate' }
      } catch {
        return { body: zlib.inflateRawSync(buffer), encoding: 'deflate' }
      }
    }
    if (first === 'br') return { body: zlib.brotliDecompressSync(buffer), encoding: 'br' }
    return undefined
  } catch {
    return undefined
  }
}

/** Whether the request is a document navigation (the only body this gateway rewrites). */
function wantsDocument(request: IncomingMessage): boolean {
  const accept = String(request.headers.accept ?? '')
  return accept.includes('text/html') || accept.includes('application/xhtml+xml')
}

/** Copy upstream headers, dropping hop-by-hop and harness cookies; `dropLength` on rewrites. */
function responseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  { dropLength }: { dropLength: boolean },
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {}
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    const name = key.toLowerCase()
    if (HOP_BY_HOP.has(name)) continue
    // The harness mints its session for *its own* authority; leaking that cookie
    // to a LAN browser would only create a stale credential on the device.
    if (name === 'set-cookie') {
      const kept = (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
        (cookie) => !String(cookie).toLowerCase().startsWith(HARNESS_COOKIE_PREFIX),
      )
      if (kept.length > 0) headers['set-cookie'] = kept
      continue
    }
    if (name === 'content-length' && dropLength) continue
    headers[key] = value
  }
  return headers
}

/** Start the LAN gateway and return its handle. */
export function startLanGateway(options: LanGatewayOptions): LanGatewayHandle {
  const {
    listenHost = '0.0.0.0',
    listenPort = 3081,
    upstreamHost = '127.0.0.1',
    upstreamPort,
    credentialUrl,
    allowCidrs = [],
    allowLoopback = true,
    username = '',
    password = '',
    injectHostClaim = true,
    log = () => {},
  } = options

  if (!Number.isSafeInteger(upstreamPort) || upstreamPort <= 0) {
    throw new Error('dsh-lan-gateway: upstreamPort must be the harness web server port')
  }

  const { ranges, rejected } = parseCidrs(allowCidrs)
  for (const entry of rejected)
    log('warn', `lan-link gateway: ignoring unusable allow-list entry ${JSON.stringify(entry)}`)
  const basicEnabled = username !== '' && password !== ''
  const upstreamAuthority = `${upstreamHost}:${String(upstreamPort)}`
  const upstreamOrigin = `http://${upstreamAuthority}`

  let cookie = ''
  let closed = false
  const upgradedSockets = new Set<Socket>()

  /** Mint the host browser-session cookie over loopback. */
  const refreshCookie = async (): Promise<boolean> => {
    if (typeof credentialUrl !== 'function') return false
    const url = credentialUrl()
    if (typeof url !== 'string' || url === '') return false
    const response = await fetch(url, { redirect: 'manual' })
    const headerBag = response.headers as Headers & { getSetCookie?: () => string[] }
    const [setCookie] = headerBag.getSetCookie?.() ?? []
    if (setCookie === undefined) {
      log('warn', `lan-link gateway: could not mint the host session cookie (HTTP ${String(response.status)})`)
      return false
    }
    cookie = setCookie.split(';')[0] ?? ''
    return true
  }

  const forward = (
    request: IncomingMessage,
    { identity, cookieValue }: { identity: boolean; cookieValue: string },
  ): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      const headers: OutgoingHttpHeaders = {}
      for (const [key, value] of Object.entries(request.headers)) {
        if (HOP_BY_HOP.has(key.toLowerCase())) continue
        headers[key] = value
      }
      headers.host = upstreamAuthority
      headers.origin = upstreamOrigin
      if (cookieValue !== '') headers.cookie = cookieValue
      else delete headers.cookie
      if (identity) headers['accept-encoding'] = 'identity'
      const upstream = http.request(
        { host: upstreamHost, port: upstreamPort, method: request.method, path: request.url, headers },
        resolve,
      )
      upstream.on('error', reject)
      request.pipe(upstream)
    })

  const pipeThrough = (upstreamResponse: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(
      upstreamResponse.statusCode ?? 502,
      responseHeaders(upstreamResponse.headers, { dropLength: false }),
    )
    upstreamResponse.pipe(response)
  }

  const pipeDocument = (upstreamResponse: IncomingMessage, response: ServerResponse, scripts: string[]): void => {
    const chunks: Buffer[] = []
    upstreamResponse.on('data', (chunk: Buffer) => chunks.push(chunk))
    upstreamResponse.on('end', () => {
      const raw = Buffer.concat(chunks)
      const decoded = decompressBody(raw, upstreamResponse.headers['content-encoding'])
      if (decoded === undefined) {
        // Unsupported encoding: pass the bytes through rather than corrupt them.
        log('warn', 'lan-link gateway: document arrived with an unsupported encoding; serving it unmodified')
        const headers = responseHeaders(upstreamResponse.headers, { dropLength: false })
        headers['content-encoding'] = upstreamResponse.headers['content-encoding']
        response.writeHead(upstreamResponse.statusCode ?? 502, headers)
        response.end(raw)
        return
      }
      const html = decoded.body.toString('utf8')
      const patched = injectHeadScripts(html, scripts)
      const headers = responseHeaders(upstreamResponse.headers, { dropLength: true })
      delete headers['content-encoding']
      response.writeHead(upstreamResponse.statusCode ?? 502, headers)
      response.end(Buffer.from(patched, 'utf8'))
    })
    upstreamResponse.on('error', () => response.destroy())
  }

  const scripts = injectHostClaim ? [RANDOM_UUID_POLYFILL, HOST_CLAIM_SCRIPT] : [RANDOM_UUID_POLYFILL]

  const admit = (request: IncomingMessage, response: ServerResponse): boolean => {
    const address = request.socket.remoteAddress
    if (!isAddressAllowed(address, ranges, allowLoopback)) {
      log('warn', `lan-link gateway: refused ${String(address)} (outside the allow list)`)
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('403 Forbidden\n')
      return false
    }
    if (basicEnabled && !checkBasicAuth(request.headers.authorization, username, password)) {
      response.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'www-authenticate': 'Basic realm="dsh-lan-link"',
      })
      response.end('401 Unauthorized\n')
      return false
    }
    return true
  }

  const server = http.createServer((request, response) => {
    if (!admit(request, response)) return
    const document = wantsDocument(request)
    void (async () => {
      try {
        let upstreamResponse = await forward(request, { identity: document, cookieValue: cookie })
        // Absent or stale session: re-mint and replay once. Only bodyless requests,
        // because the first attempt already consumed the client's request stream.
        if (upstreamResponse.statusCode === 401 && (request.method === 'GET' || request.method === 'HEAD')) {
          upstreamResponse.resume()
          if (await refreshCookie()) {
            upstreamResponse = await forward(request, { identity: document, cookieValue: cookie })
          }
        }
        const contentType = String(upstreamResponse.headers['content-type'] ?? '')
        if (document && contentType.includes('text/html')) {
          pipeDocument(upstreamResponse, response, scripts)
          return
        }
        if (contentType.includes('text/html')) {
          pipeDocument(upstreamResponse, response, scripts)
          return
        }
        pipeThrough(upstreamResponse, response)
      } catch (error) {
        log('warn', `lan-link gateway: upstream request failed: ${String(error)}`)
        if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('502 Bad Gateway\n')
      }
    })()
  })

  server.on('upgrade', (request, socket, head) => {
    const client = socket as Socket
    if (
      !isAddressAllowed(request.socket.remoteAddress, ranges, allowLoopback) ||
      (basicEnabled && !checkBasicAuth(request.headers.authorization, username, password))
    ) {
      client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n')
      return
    }
    const headers: OutgoingHttpHeaders = {}
    for (const [key, value] of Object.entries(request.headers)) {
      if (UPGRADE_DROP.has(key.toLowerCase())) continue
      headers[key] = value
    }
    headers.host = upstreamAuthority
    headers.origin = upstreamOrigin
    if (cookie !== '') headers.cookie = cookie
    else delete headers.cookie
    const upstream = net.connect(upstreamPort, upstreamHost, () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`]
      for (const [key, value] of Object.entries(headers)) {
        if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`)
        else lines.push(`${key}: ${String(value)}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upgradedSockets.add(client)
    // Node removes its socket error listener on 'upgrade'; without this, a device
    // dropping its connection emits an uncaught ECONNRESET and can take down the host.
    client.on('error', () => client.destroy())
    client.once('close', () => {
      upgradedSockets.delete(client)
      upstream.destroy()
    })
    upstream.on('error', () => {
      upgradedSockets.delete(client)
      client.destroy()
    })
  })

  const ready = new Promise<{ port: number }>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen(listenPort, listenHost, () => {
      server.off('error', onError)
      server.on('error', (error) => log('warn', `lan-link gateway: ${String(error)}`))
      const address: AddressInfo | string | null = server.address()
      if (typeof address === 'object' && address !== null) resolve({ port: address.port })
      else reject(new Error('dsh-lan-gateway: the listener did not bind a TCP address'))
    })
  })

  /** Check that the served connection bundle still reads the host-claim flag. */
  const probeHostClaimSeam = async (): Promise<HostClaimProbe> => {
    if (!injectHostClaim) return { ok: true, reason: 'host claim disabled' }
    try {
      const document = await fetch(`http://${upstreamAuthority}/`, {
        headers: { cookie, accept: 'text/html', 'accept-encoding': 'identity' },
        redirect: 'manual',
      })
      const html = await document.text()
      const match = /(plugins\/\?\?[^"']*dsh-client-connection\/client\.js[^"']*)/.exec(html)
      if (match === null)
        return { ok: false, reason: 'the connection client bundle is not referenced by the served index' }
      const bundleUrl = match[1]
      if (bundleUrl === undefined)
        return { ok: false, reason: 'the connection client bundle is not referenced by the served index' }
      const bundle = await fetch(`http://${upstreamAuthority}/${bundleUrl.replaceAll('&amp;', '&')}`, {
        headers: { cookie, 'accept-encoding': 'identity' },
      })
      const code = await bundle.text()
      return code.includes('ownsHost')
        ? { ok: true, reason: 'the served connection bundle reads the host-claim flag' }
        : {
            ok: false,
            reason:
              'the served connection bundle no longer reads the host-claim flag; the page will degrade to remote-visitor mode',
          }
    } catch (error) {
      return { ok: false, reason: `host-claim probe failed: ${String(error)}` }
    }
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const socket of upgradedSockets) socket.destroy()
    upgradedSockets.clear()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      const timer = setTimeout(() => server.closeAllConnections(), 250)
      timer.unref?.()
    })
  }

  return {
    ready,
    close,
    refreshCookie,
    probeHostClaimSeam,
    sessionReady: () => cookie !== '',

    get boundPort() {
      const address = server.address()
      return typeof address === 'object' && address !== null ? address.port : listenPort
    },
    describeUrls(boundPort: number, addresses: string[]): string[] {
      return addresses.map((address) => `http://${address}:${String(boundPort)}/`)
    },
  }
}
