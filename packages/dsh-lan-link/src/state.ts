/** The `/state` snapshot shared by the host and browser halves. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { harnessHome, type GatewaySettings, type ProfileFacts } from './config.js'

export interface LanLink {
  iface: string
  url: string
}

/** Where this process's links currently point. */
export interface LinkSet {
  loopback?: string
  lan: LanLink[]
}

/** The gateway half of the status document. */
export interface GatewayStatus {
  configured: boolean
  listening: boolean
  boundPort?: number
  upstreamPort?: number
  sessionMinted?: boolean
  urls: string[]
  notes: string[]
  error?: string
}

/** The non-secret part of the running configuration. */
export interface EffectiveConfig {
  writeFile: boolean
  fileName: string
  fileNameIsExplicit: boolean
  intervalMs: number
  gateway: GatewaySettings
}

/** One `/state` payload. */
export interface LanLinkSnapshot {
  profile: {
    name?: string
    dir?: string
  }
  file: string
  displayFile: string
  upstreamPort?: number
  links: LinkSet
  gateway: GatewayStatus
  config: EffectiveConfig
  writtenAt?: string
  editable: boolean
  readOnlyReason?: 'no-entry' | 'no-editor'
  saveError?: string
}

export function displayPath(path: string): string {
  const home = harnessHome()
  const label = home === join(homedir(), '.dsh') ? '~/.dsh' : '$DSH_HOME'
  const prefix = home.endsWith('/') ? home : `${home}/`
  if (path === home) return label
  if (path.startsWith(prefix)) return `${label}${path.slice(home.length)}`
  return path
}

/** Extract the profile name and directory from the host's `profileContext`. */
export function profileFacts(value: unknown): ProfileFacts {
  if (value === null || typeof value !== 'object') return {}
  const source = value as { name?: unknown; dir?: unknown }
  return {
    ...(typeof source.name === 'string' ? { name: source.name } : {}),
    ...(typeof source.dir === 'string' ? { dir: source.dir } : {}),
  }
}
