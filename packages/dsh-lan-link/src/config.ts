/**
 * Configuration, paths, and address discovery for dsh-lan-link.
 *
 * Two things live here because both the publisher and the settings routes need
 * them, and both must answer the SAME way:
 *
 *  - which file this process owns. Since the plugin runs inside a profile,
 *    the default is the profile directory, not the harness home: two profiles
 *    sharing one file meant the last writer won, and the surviving content
 *    described a process that had already exited.
 *  - which interface addresses exist. The list feeds the published links and
 *    the gateway URLs, so it is derived from `os.networkInterfaces()` every
 *    tick rather than captured at start.
 *
 * @module dsh-lan-link/config
 */
import { homedir, networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { parseCidrEntry } from './gateway.js'

/** Default file name, resolved under the profile (or harness home) directory. */
export const DEFAULT_FILE_NAME = 'lan-link.txt'

/** How often the bound port and the address set are re-checked, in ms. */
export const DEFAULT_INTERVAL_MS = 1000

/** Default gateway listen port when the option is enabled without one. */
export const DEFAULT_GATEWAY_PORT = 3081

/** Shortest gap between two gateway start attempts after a failure, in ms. */
export const GATEWAY_RETRY_MS = 10_000

/** Largest accepted settings body: the form is a handful of fields. */
export const MAX_BODY_BYTES = 64 * 1024

/** Default for {@link Config.writeFile}: the settings page replaced the file. */
export const DEFAULT_WRITE_FILE = false

/** Public shape of the `gateway` config block. */
export interface LanLinkGatewayOptions {
  /** Turn the LAN gateway on; absent or false keeps publisher-only behaviour. */
  enabled?: boolean
  /** Interface to bind; `0.0.0.0` means every interface. */
  listenHost?: string
  /** Port to bind; `0` asks the OS for a free one. */
  listenPort?: number
  /** Client ranges admitted besides loopback. */
  allowCidrs?: string[]
  /** Whether this machine's own loopback clients are admitted. */
  allowLoopback?: boolean
  /** Basic Auth user; active only together with a password. */
  username?: string
  /** Basic Auth password; active only together with a user. */
  password?: string
  /** Inject the host-claim flag into served documents (default true). */
  injectHostClaim?: boolean
  /** Probe the served client bundle for the host-claim seam (default true). */
  verifySeam?: boolean
}

/** Public shape of the plugin row configuration (also the settings schema). */
export interface Config {
  /** Write the links to disk. Off by default: the settings page is the surface. */
  writeFile?: boolean
  /** Target file name; relative names resolve under the profile directory. */
  fileName?: string
  /** How often to re-check the bound port and addresses, in ms. */
  intervalMs?: number
  /** Optional LAN-facing reverse gateway. */
  gateway?: LanLinkGatewayOptions
}

/**
 * Schema for {@link Config}.
 *
 * Every field carries a default so a profile patch can name only what it
 * changes, and so the generated editor form has something to show. The
 * descriptions are user-facing: they are what the Plugins page renders.
 */
export const Config: Schema<Config> = Schema.object({
  writeFile: Schema.boolean()
    .default(false)
    .description(
      'Write the launch links to a file on disk. Off by default: the Web settings page shows the same links, and DSH_LAN_LINK carries one into the shell.',
    ),
  fileName: Schema.string()
    .default('')
    .description(
      'File the links are written to. Empty uses <profile dir>/lan-link.txt; a relative name is taken from the profile directory.',
    ),
  intervalMs: Schema.number()
    .default(DEFAULT_INTERVAL_MS)
    .description('How often the bound port and the local addresses are re-checked, in milliseconds.'),
  gateway: Schema.object({
    enabled: Schema.boolean()
      .default(false)
      .description("Serve devices directly on a LAN port, holding this process's session so they need no token."),
    listenHost: Schema.string()
      .default('0.0.0.0')
      .description('Interface to bind. 0.0.0.0 listens on every interface; 127.0.0.1 keeps it on this machine.'),
    listenPort: Schema.number()
      .default(DEFAULT_GATEWAY_PORT)
      .description('Port devices open. 0 asks the operating system for a free one.'),
    allowCidrs: Schema.array(Schema.string())
      .default([])
      .description('Client ranges admitted besides loopback, e.g. 192.168.0.0/24. Keep it to a network you own.'),
    allowLoopback: Schema.boolean()
      .default(true)
      .description("Whether this machine's own loopback clients are admitted."),
    username: Schema.string()
      .default('')
      .description('Optional Basic Auth user; active only together with a password.'),
    password: Schema.string()
      .default('')
      .description('Optional Basic Auth password; active only together with a user.'),
    injectHostClaim: Schema.boolean()
      .default(true)
      .description('Let the served page render the full host surface instead of the remote-visitor one.'),
    verifySeam: Schema.boolean()
      .default(true)
      .description('Check that the served client bundle still reads the host-claim flag, and report it.'),
  })
    .default({})
    .description('Optional LAN-facing reverse gateway. Off by default.'),
})

/** One LAN address and the interface that carries it. */
export interface LanCandidate {
  address: string
  iface: string
}

/** The profile this process is running, as far as the harness exposes it. */
export interface ProfileFacts {
  name?: string
  /** Profile directory (`~/.dsh/profiles/<name>`), absolute. */
  dir?: string
}

/** Normalized gateway options. */
export interface GatewayConfig {
  listenHost: string
  listenPort: number
  allowCidrs: string[]
  allowLoopback: boolean
  username: string
  password: string
  injectHostClaim: boolean
  verifySeam: boolean
}

/** Normalized plugin options. */
export interface ResolvedConfig {
  /** Whether the links are written to disk at all. */
  writeFile: boolean
  /** Absolute path of the link file. */
  fileName: string
  /** Whether {@link fileName} was named explicitly (absolute or relative). */
  fileNameIsExplicit: boolean
  intervalMs: number
  gateway: GatewayConfig | undefined
}

/**
 * Resolve the harness home the way the rest of the harness does, so a
 * `DSH_HOME` override lands state beside the profile that produced it.
 * @returns absolute harness home directory.
 */
export function harnessHome(): string {
  const configured = process.env.DSH_HOME
  return configured !== undefined && configured !== '' ? configured : join(homedir(), '.dsh')
}

/**
 * Directory a relative file name resolves under: the profile when there is
 * one, the harness home otherwise. This is the profile-isolation seam: two
 * profiles must never share the credential file unless the user says so.
 * @param profile - the running profile, when the host exposes one.
 * @returns absolute directory.
 */
export function stateDirectory(profile: ProfileFacts | undefined): string {
  const dir = profile?.dir?.trim()
  return dir !== undefined && dir !== '' ? dir : harnessHome()
}

/**
 * Every non-internal IPv4 address of this machine, with the interface that
 * carries it, so the reader can tell Wi-Fi from a VPN or a proxy tunnel.
 * @returns entries sorted by address, one per address.
 */
export function lanCandidates(): LanCandidate[] {
  const byAddress = new Map<string, string>()
  for (const [iface, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal !== false) continue
      if (!byAddress.has(entry.address)) byAddress.set(entry.address, iface)
    }
  }
  return [...byAddress.entries()]
    .map(([address, iface]) => ({ address, iface }))
    .sort((left, right) => left.address.localeCompare(right.address))
}

/**
 * Read the optional gateway block. Absent or `enabled: false` keeps the
 * publisher-only behaviour this plugin shipped with.
 * @param raw - the `gateway` config object, if any.
 * @returns normalized gateway options, or undefined when disabled.
 */
export function readGatewayConfig(raw: unknown): GatewayConfig | undefined {
  if (raw === null || typeof raw !== 'object' || (raw as { enabled?: unknown }).enabled !== true) return undefined
  const source = raw as Record<string, unknown>
  // 0 is meaningful here: the OS picks a free port (tests, or a deployment
  // that publishes the bound port rather than fixing one).
  const listenPort =
    typeof source.listenPort === 'number' &&
    Number.isSafeInteger(source.listenPort) &&
    source.listenPort >= 0 &&
    source.listenPort <= 65535
      ? source.listenPort
      : DEFAULT_GATEWAY_PORT
  return {
    listenHost: typeof source.listenHost === 'string' && source.listenHost !== '' ? source.listenHost : '0.0.0.0',
    listenPort,
    allowCidrs: Array.isArray(source.allowCidrs)
      ? source.allowCidrs.filter((entry): entry is string => typeof entry === 'string')
      : [],
    allowLoopback: source.allowLoopback !== false,
    username: typeof source.username === 'string' ? source.username : '',
    password: typeof source.password === 'string' ? source.password : '',
    injectHostClaim: source.injectHostClaim !== false,
    verifySeam: source.verifySeam !== false,
  }
}

/** The gateway settings as the settings page shows them (defaults filled in). */
export interface GatewaySettings {
  enabled: boolean
  listenHost: string
  listenPort: number
  allowCidrs: string[]
  allowLoopback: boolean
  injectHostClaim: boolean
  verifySeam: boolean
  /** Whether Basic Auth is armed; the credentials themselves never leave the host. */
  basicAuth: boolean
}

/**
 * Normalize the gateway block for display, keeping the values even while the
 * gateway is switched off (so turning it back on does not silently reset the
 * port and the allow list the user configured).
 * @param raw - the `gateway` config object, if any.
 * @returns every gateway field, defaults included.
 */
export function readGatewaySettings(raw: unknown): GatewaySettings {
  const source = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const listenPort =
    typeof source.listenPort === 'number' &&
    Number.isSafeInteger(source.listenPort) &&
    source.listenPort >= 0 &&
    source.listenPort <= 65535
      ? source.listenPort
      : DEFAULT_GATEWAY_PORT
  const username = typeof source.username === 'string' ? source.username : ''
  const password = typeof source.password === 'string' ? source.password : ''
  return {
    enabled: source.enabled === true,
    listenHost: typeof source.listenHost === 'string' && source.listenHost !== '' ? source.listenHost : '0.0.0.0',
    listenPort,
    allowCidrs: Array.isArray(source.allowCidrs)
      ? source.allowCidrs.filter((entry): entry is string => typeof entry === 'string')
      : [],
    allowLoopback: source.allowLoopback !== false,
    injectHostClaim: source.injectHostClaim !== false,
    verifySeam: source.verifySeam !== false,
    basicAuth: username !== '' && password !== '',
  }
}

/**
 * Validate the row config without trusting its types: a profile can pass
 * anything, and a malformed `gateway` block must not take the entry down.
 * @param config - raw row config.
 * @param profile - the running profile, when known.
 * @returns normalized options.
 */
export function readConfig(config: unknown, profile?: ProfileFacts): ResolvedConfig {
  const source = config !== null && typeof config === 'object' ? (config as Record<string, unknown>) : {}
  const writeFile = source.writeFile === true
  const rawName = typeof source.fileName === 'string' ? source.fileName.trim() : ''
  const fileNameIsExplicit = rawName !== ''
  const name = fileNameIsExplicit ? rawName : DEFAULT_FILE_NAME
  const fileName = isAbsolute(name) ? name : join(stateDirectory(profile), name)
  const intervalMs =
    typeof source.intervalMs === 'number' && Number.isSafeInteger(source.intervalMs) && source.intervalMs > 0
      ? source.intervalMs
      : DEFAULT_INTERVAL_MS
  return { writeFile, fileName, fileNameIsExplicit, intervalMs, gateway: readGatewayConfig(source.gateway) }
}

/** One rejected settings field. */
export interface SettingsIssue {
  /** Dotted path of the offending field, e.g. `gateway.allowCidrs`. */
  field: string
  /** Human-readable reason. */
  message: string
}

/** What the settings form may change. Everything else stays in the profile patch. */
export interface SettingsPatch {
  writeFile?: boolean
  gateway?: {
    enabled?: boolean
    listenHost?: string
    listenPort?: number
    allowCidrs?: string[]
    allowLoopback?: boolean
  }
}

/**
 * Validate a settings patch coming from the browser.
 *
 * The plugin's own schema would reject a bad value too, but only AFTER the
 * profile file was rewritten. Validating here keeps a typo from touching the
 * user's patch at all, and gives the form a field-level message.
 *
 * @param input - parsed request body.
 * @returns the accepted patch, or the issues that make it unacceptable.
 */
export function readSettingsPatch(input: unknown): { patch?: SettingsPatch; issues: SettingsIssue[] } {
  const issues: SettingsIssue[] = []
  if (input === null || typeof input !== 'object') {
    return { issues: [{ field: '', message: 'expected an object with a gateway block' }] }
  }
  const top = input as { writeFile?: unknown; gateway?: unknown }
  const settings: SettingsPatch = {}
  if (top.writeFile !== undefined) {
    if (typeof top.writeFile !== 'boolean') issues.push({ field: 'writeFile', message: 'expected true or false' })
    else settings.writeFile = top.writeFile
  }
  const raw = top.gateway
  if (raw === undefined) return issues.length > 0 ? { issues } : { patch: settings, issues }
  if (raw === null || typeof raw !== 'object') {
    return { issues: [{ field: 'gateway', message: 'expected an object' }] }
  }
  const source = raw as Record<string, unknown>
  const gateway: SettingsPatch['gateway'] = {}
  const REJECTED = new Set<string>()
  if (source.enabled !== undefined) {
    if (typeof source.enabled !== 'boolean')
      issues.push({ field: 'gateway.enabled', message: 'expected true or false' })
    else gateway.enabled = source.enabled
  }
  if (source.listenHost !== undefined) {
    const host = typeof source.listenHost === 'string' ? source.listenHost.trim() : ''
    if (host === '' || host.length > 253 || /[\s/\\]/.test(host)) {
      issues.push({ field: 'gateway.listenHost', message: 'expected an interface address or a host name' })
    } else gateway.listenHost = host
  }
  if (source.listenPort !== undefined) {
    const port = source.listenPort
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
      issues.push({ field: 'gateway.listenPort', message: 'expected a whole number from 0 to 65535' })
    } else gateway.listenPort = port
  }
  if (source.allowLoopback !== undefined) {
    if (typeof source.allowLoopback !== 'boolean')
      issues.push({ field: 'gateway.allowLoopback', message: 'expected true or false' })
    else gateway.allowLoopback = source.allowLoopback
  }
  if (source.allowCidrs !== undefined) {
    const list = Array.isArray(source.allowCidrs)
      ? source.allowCidrs
      : typeof source.allowCidrs === 'string'
        ? source.allowCidrs.split(/[\n,]/)
        : undefined
    if (list === undefined) {
      issues.push({ field: 'gateway.allowCidrs', message: 'expected a list of ranges' })
    } else {
      const ranges: string[] = []
      for (const entry of list) {
        const text = typeof entry === 'string' ? entry.trim() : ''
        if (text === '') continue
        if (parseCidrEntry(text) === undefined) {
          issues.push({ field: 'gateway.allowCidrs', message: `not an IPv4 range: ${text}` })
          REJECTED.add(text)
          continue
        }
        if (!ranges.includes(text)) ranges.push(text)
      }
      if (REJECTED.size === 0) gateway.allowCidrs = ranges
    }
  }
  return issues.length > 0 ? { issues } : { patch: { ...settings, gateway }, issues }
}

export { parseCidrEntry }
