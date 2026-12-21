/**
 * The status document the settings page renders.
 *
 * It is a plain snapshot: the publisher owns the live values, the routes only
 * read them. Keeping the shape in one module means the browser half and the
 * host half cannot drift apart without the compiler noticing.
 *
 * @module dsh-lan-link/state
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { harnessHome, type GatewaySettings, type ProfileFacts } from './config.js'

/** One LAN link and the interface that carries it. */
export interface LanLink {
  /** Interface name, e.g. `en0`. */
  iface: string
  /** Authenticated URL for that address. */
  url: string
}

/** Where this process's links currently point. */
export interface LinkSet {
  /** Loopback launch link, for a browser on this machine. */
  loopback?: string
  /** Lan-link per local-network address. */
  lan: LanLink[]
}

/** The gateway half of the status document. */
export interface GatewayStatus {
  /** Whether the row asks for a gateway at all. */
  configured: boolean
  /** Whether this process is serving one right now. */
  listening: boolean
  /** Port actually bound, once the listener is up. */
  boundPort?: number
  /** Harness port the gateway forwards to. */
  upstreamPort?: number
  /** Whether the host session cookie could be minted. */
  sessionMinted?: boolean
  /** URLs a device can open; empty while the gateway is off. */
  urls: string[]
  /** Human-readable status lines (allow-list warnings, seam probe). */
  notes: string[]
  /** Why the last start attempt failed, when it did. */
  error?: string
}

/** The non-secret part of the running configuration. */
export interface EffectiveConfig {
  /** Whether the links are written to disk. */
  writeFile: boolean
  /** Absolute path of the link file (used only when {@link writeFile}). */
  fileName: string
  /** Whether the path was named explicitly instead of derived from the profile. */
  fileNameIsExplicit: boolean
  /** Re-check cadence in milliseconds. */
  intervalMs: number
  /** Gateway settings, defaults included. */
  gateway: GatewaySettings
}

/** One `/state` payload. */
export interface LanLinkSnapshot {
  /** The profile this process runs, when the host exposes it. */
  profile: {
    name?: string
    /** Profile directory, shown as a path the user recognizes. */
    dir?: string
  }
  /** Absolute path of the link file. */
  file: string
  /** Display form of {@link file} (`~/.dsh/...`). */
  displayFile: string
  /** Harness web server port, once bound. */
  upstreamPort?: number
  /** Currently published launch links. */
  links: LinkSet
  /** Gateway state. */
  gateway: GatewayStatus
  /** Settings actually in force. */
  config: EffectiveConfig
  /** Timestamp of the last file revision, ISO-8601. */
  writtenAt?: string
  /** Whether the settings form may write to the profile patch. */
  editable: boolean
  /** Why the form is read-only, when it is. */
  readOnlyReason?: 'no-entry' | 'no-editor'
  /** A settings write that could not be applied. */
  saveError?: string
}

/**
 * Render a path for the UI without leaking the machine-specific home prefix.
 * @param path - absolute path.
 * @returns `~/.dsh/...` for paths under the default home, unchanged otherwise.
 */
export function displayPath(path: string): string {
  const home = harnessHome()
  const label = home === join(homedir(), '.dsh') ? '~/.dsh' : '$DSH_HOME'
  const prefix = home.endsWith('/') ? home : `${home}/`
  if (path === home) return label
  if (path.startsWith(prefix)) return `${label}${path.slice(home.length)}`
  return path
}

/**
 * Read the profile facts the host exposes through `profileContext`.
 * @param value - the service value, if any.
 * @returns the profile name and directory it names.
 */
export function profileFacts(value: unknown): ProfileFacts {
  if (value === null || typeof value !== 'object') return {}
  const source = value as { name?: unknown; dir?: unknown }
  return {
    ...(typeof source.name === 'string' ? { name: source.name } : {}),
    ...(typeof source.dir === 'string' ? { dir: source.dir } : {}),
  }
}
