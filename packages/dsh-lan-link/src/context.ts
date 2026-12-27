/** Structurally declared host slices: no peer imports, and every lookup is optional. */

/** One registered shell-environment variable group. */
export interface ShellEnvRegistration {
  name: string
  variables: Record<string, { description: string }>
  resolve(): Record<string, string>
}

export interface ShellEnvService {
  register(entry: ShellEnvRegistration): void
}

export type WebRouteHandler = (
  request: import('node:http').IncomingMessage,
  response: import('node:http').ServerResponse,
) => unknown

export interface WebServerLike {
  port?: unknown
  register?(route: { kind: string; path: string; handler: WebRouteHandler }): () => void
}

/** A Loader row, as far as configuration editing is concerned. */
export interface LoaderEntryLike {
  options?: { id?: string; config?: unknown }
  fiber?: unknown
}

export interface ConfigEditorLike {
  edit(entry: LoaderEntryLike, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

/** The context slices this plugin reads; absent members are tolerated. */
export interface LanLinkContext {
  logger?: {
    info?(message: string): void
    warn?(message: string): void
  }
  get?(name: string): unknown
  effect?(register: () => () => void, label?: string): unknown
  inject?(names: string[], callback: (ctx: LanLinkContext) => void): unknown
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  emit?(service: unknown, event: string, ...args: unknown[]): unknown
  fiber?: { entry?: LoaderEntryLike }
}
