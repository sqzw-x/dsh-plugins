/**
 * The slices of the host this plugin reads, declared structurally.
 *
 * Declaring them instead of importing `@deepseek-ai/*` types keeps the plugin
 * free of peer dependencies on host packages whose internal types move between
 * releases — and lets the tests hand it plain objects. Every lookup is optional:
 * a profile without one of these services must still boot.
 *
 * @module dsh-lan-link/context
 */
import type { Config, ProfileFacts, SettingsPatch } from './config.js'

/** One registered shell-environment variable group. */
export interface ShellEnvRegistration {
  name: string
  variables: Record<string, { description: string }>
  resolve(): Record<string, string>
}

/** The slice of the shell environment service this plugin uses. */
export interface ShellEnvService {
  register(entry: ShellEnvRegistration): void
}

/** One route the web server can serve. */
export type WebRouteHandler = (
  request: import('node:http').IncomingMessage,
  response: import('node:http').ServerResponse,
) => unknown

/** The slice of the web server service this plugin uses. */
export interface WebServerLike {
  /** The bound port, once the listener is up. */
  port?: unknown
  /** Register a route; returns the disposer. */
  register?(route: { kind: string; path: string; handler: WebRouteHandler }): () => void
}

/** The slice of the connection service (DSH ≤ 0.2.2) this plugin uses. */
export interface ConnectionService {
  authenticatedUrl?(base: string): string
}

/** A Loader row, as far as configuration editing is concerned. */
export interface LoaderEntryLike {
  options?: { id?: string; config?: unknown }
  fiber?: unknown
}

/** The slice of the config editor service this plugin uses. */
export interface ConfigEditorLike {
  edit(entry: LoaderEntryLike, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

/** The service names this plugin may look up. */
export interface LanLinkContext {
  /** Cordis logger; every call is best-effort. */
  logger?: {
    info?(message: string): void
    warn?(message: string): void
  }
  /** Look up an optional service; absent services simply mean "not yet". */
  get?(name: string): unknown
  /** Register a disposer owned by this plugin. */
  effect?(register: () => () => void, label?: string): unknown
  /** Run a callback once a service is available (real Cordis contexts). */
  inject?(names: string[], callback: (ctx: LanLinkContext) => void): unknown
  /** Listen for a host event. */
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  /** Emit a host event on a service scope. */
  emit?(service: unknown, event: string, ...args: unknown[]): unknown
  /** The running entry, which the config editor needs. */
  fiber?: { entry?: LoaderEntryLike }
}

/** The profile facts plus the services a settings page needs. */
export interface HostFacts {
  /** The running profile, when the host exposes `profileContext`. */
  profile: ProfileFacts
  /** The row entry, for configuration edits. */
  entry: LoaderEntryLike | undefined
  /** The config editor, when this profile can persist changes. */
  editor: ConfigEditorLike | undefined
}

/** Re-exported so `apply` can name its own configuration type. */
export type { Config, ProfileFacts, SettingsPatch }
