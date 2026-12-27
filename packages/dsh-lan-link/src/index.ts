/**
 * Publishes this process's authenticated LAN links to `<profile dir>/lan-link.txt`
 * (mode 0600) and `DSH_LAN_LINK`; an optional gateway serves devices through a
 * local listener that holds the host's session cookie. Relative file names resolve
 * under the running profile so profiles never share a file. Both link kinds grant
 * shell-equivalent access and cannot be revoked per device.
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  GATEWAY_RETRY_MS,
  Config,
  lanCandidates,
  readConfig,
  readGatewaySettings,
  type SettingsPatch,
} from './config.js'
import { CredentialResolver } from './credential.js'
import { registerRoutes } from './routes.js'
import { displayPath, profileFacts, type GatewayStatus, type LanLinkSnapshot, type LinkSet } from './state.js'
import { startLanGateway } from './gateway.js'
import type { LanGatewayHandle } from './gateway.js'
import type { ConfigEditorLike, LanLinkContext, ShellEnvService, WebServerLike } from './context.js'

/** Cordis plugin name. */
export const name = 'lan-link'

/** Row configuration schema. */
export { Config }

/** Direct gateway entry point for deployments and tests. */
export { startLanGateway }

/** Route paths shared with the settings page. */
export { CONFIG_PATH, ROUTE_PREFIX, STATE_PATH } from './routes.js'

/** Header written to every published file. */
const HEADER = [
  '# dsh-lan-link — authenticated LAN access for this harness process.',
  "# Gateway links need no token: the gateway holds this process's browser",
  '# session and presents it for the device. Token links sign one device in for',
  '# 30 days and only work where the harness listener itself is reachable.',
  '# Either kind grants the same access as a shell on this machine, and the host',
  '# cannot revoke a single device. Delete this file when it is not needed.',
  '',
].join('\n')

interface LiveState {
  upstreamPort?: number
  links: LinkSet
  gateway: GatewayStatus
  writtenAt?: string
  saveError?: string
}

function emptyGateway(): GatewayStatus {
  return { configured: false, listening: false, urls: [], notes: [] }
}

let writeSequence = 0

/** Write one file atomically, owner-only. */
async function writeOwnerOnly(path: string, text: string): Promise<void> {
  const directory = join(path, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  // Unique temp name: overlapping ticks must not rename each other's files.
  const temporary = `${path}.${String(process.pid)}.${String(writeSequence++)}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
  await chmod(path, 0o600).catch(() => {})
}

/**
 * Mount the publisher, optional gateway, and settings routes. No `inject` is declared:
 * optional services are found lazily so a missing one cannot block boot.
 */
export function apply(ctx: LanLinkContext, config?: Config): void {
  const profile = profileFacts(ctx.get?.('profileContext'))
  const resolved = readConfig(config, profile)
  const gatewaySettings = readGatewaySettings((config ?? {}).gateway)
  const gatewayConfig = resolved.gateway
  const { fileName, intervalMs, writeFile } = resolved
  const ownerMarker = `# owner: profile ${profile.name ?? '-'} (pid ${String(process.pid)})`

  let lastKey: string | undefined
  let shellRegistered = false
  let lastLanUrl = ''

  let gateway: LanGatewayHandle | undefined
  let gatewayBoundPort: number | undefined
  let gatewayUpstreamPort: number | undefined
  let gatewayStarting = false
  let gatewayFailedAt = 0
  // Published into the file: packaged Desktop logs are not visible to users.
  let gatewayStatus: string[] = []
  let gatewayListeningLine: string | undefined
  let gatewayExtra: string[] = []
  let mintAttemptAt = 0
  let mintAttempts = 0

  const live: LiveState = { links: { lan: [] }, gateway: emptyGateway() }

  const warn = (message: string): void => {
    try {
      if (ctx.logger?.warn !== undefined) ctx.logger.warn(message)
      else console.error(message)
    } catch {
      // Logging must never break the plugin.
    }
  }
  const note = (message: string): void => {
    try {
      if (ctx.logger?.info !== undefined) ctx.logger.info(message)
    } catch {
      // Best-effort.
    }
  }

  const credential = new CredentialResolver(ctx, { warn })
  credential.start()

  const registerShellVariable = (): void => {
    if (shellRegistered) return
    try {
      const shellEnv = ctx.get?.('shellEnv') as ShellEnvService | undefined
      if (shellEnv?.register === undefined) return
      shellEnv.register({
        name: 'lan-link',
        variables: {
          DSH_LAN_LINK: {
            description: 'Authenticated LAN access for this harness process; open it on a device to sign in.',
          },
        },
        resolve: () => ({ DSH_LAN_LINK: lastLanUrl }),
      })
      shellRegistered = true
    } catch (error) {
      warn(`lan-link: shellEnv registration failed: ${String(error)}`)
    }
  }

  /** Addresses the gateway advertises: LAN addresses, or the one interface it binds. */
  const gatewayUrls = (boundPort: number): string[] => {
    if (gatewayConfig === undefined) return []
    const addresses =
      gatewayConfig.listenHost === '0.0.0.0' || gatewayConfig.listenHost === '::'
        ? ['127.0.0.1', ...lanCandidates().map(({ address }) => address)]
        : [gatewayConfig.listenHost]
    return addresses.map((address) => `http://${address}:${String(boundPort)}/`)
  }

  /** Publish gateway state; unchanged lines leave the file's revision key alone. */
  const publishGateway = (session: boolean | undefined): void => {
    if (gatewayListeningLine === undefined || gatewayBoundPort === undefined) return
    const bound = gatewayBoundPort
    const sessionText =
      session === true ? 'minted' : session === false ? 'NOT minted yet (requests answer 401 until it is)' : 'pending'
    const next = [`${gatewayListeningLine}; session ${sessionText}`, ...gatewayExtra]
    const changed = next.join('\n') !== gatewayStatus.join('\n')
    gatewayStatus = next
    live.gateway = {
      configured: true,
      listening: true,
      boundPort: bound,
      ...(live.upstreamPort === undefined ? {} : { upstreamPort: live.upstreamPort }),
      ...(session === undefined ? {} : { sessionMinted: session }),
      urls: gatewayUrls(bound),
      notes: next.map((line) => line.replace('# gateway status: ', '')),
    }
    if (changed) lastKey = undefined
  }

  /** Retry a failed mint slowly: the token may only appear after the listener binds. */
  const syncGatewaySession = (): void => {
    const running = gateway
    if (running === undefined || live.gateway.sessionMinted === true) return
    if (running.sessionReady()) {
      publishGateway(true)
      return
    }
    if (mintAttempts >= 12) return
    if (Date.now() - mintAttemptAt < GATEWAY_RETRY_MS / 2) return
    mintAttemptAt = Date.now()
    mintAttempts += 1
    void running
      .refreshCookie()
      .then((minted) => {
        if (gateway === running) publishGateway(minted)
      })
      .catch(() => {})
  }

  /** Start the gateway when the port is known (restarting on change); failures retry slowly. */
  const ensureGateway = async (upstreamPort: number): Promise<void> => {
    if (gatewayConfig === undefined) return
    if (gateway !== undefined && gatewayUpstreamPort === upstreamPort) return
    if (gatewayStarting) return
    if (Date.now() - gatewayFailedAt < GATEWAY_RETRY_MS) return
    gatewayStarting = true
    try {
      if (gateway !== undefined) {
        await gateway.close()
        gateway = undefined
        gatewayBoundPort = undefined
      }
      const started = startLanGateway({
        listenHost: gatewayConfig.listenHost,
        listenPort: gatewayConfig.listenPort,
        upstreamHost: '127.0.0.1',
        upstreamPort,
        credentialUrl: () => credential.authenticatedUrl(`http://127.0.0.1:${String(upstreamPort)}/`) ?? '',
        allowCidrs: gatewayConfig.allowCidrs,
        allowLoopback: gatewayConfig.allowLoopback,
        username: gatewayConfig.username,
        password: gatewayConfig.password,
        injectHostClaim: gatewayConfig.injectHostClaim,
        log: (level, message) => {
          if (level === 'warn') warn(message)
          else note(message)
        },
      })
      const { port: bound } = await started.ready
      gateway = started
      gatewayBoundPort = bound
      gatewayUpstreamPort = upstreamPort
      note(
        `lan-link gateway: listening on ${gatewayConfig.listenHost}:${String(bound)} -> http://127.0.0.1:${String(upstreamPort)}`,
      )
      for (const url of gatewayUrls(bound)) note(`lan-link gateway: ${url}`)
      const loopbackBind = gatewayConfig.listenHost === '127.0.0.1' || gatewayConfig.listenHost === '::1'
      // Publish now; the cookie mint and seam probe settle in the background.
      gatewayListeningLine = `# gateway status: listening on ${gatewayConfig.listenHost}:${String(bound)} -> http://127.0.0.1:${String(upstreamPort)}`
      gatewayExtra = []
      if (gatewayConfig.allowCidrs.length === 0 && !loopbackBind) {
        const message =
          `lan-link gateway: allowCidrs is empty, so the gateway on ${gatewayConfig.listenHost} admits only this machine; ` +
          'add your LAN range (e.g. 192.168.0.0/24) to admit devices'
        warn(message)
        gatewayExtra = [`# gateway status: WARNING ${message.replace('lan-link gateway: ', '')}`]
      }
      publishGateway(undefined)
      // Hold the retry window while the first attempt is in flight.
      mintAttemptAt = Date.now()
      mintAttempts = 1
      void started
        .refreshCookie()
        .catch(() => false)
        .then((minted) => {
          if (gateway !== started) return
          if (!minted)
            warn('lan-link gateway: the host session cookie could not be minted yet; requests answer 401 until it is')
          publishGateway(minted)
        })
        .catch(() => {})
      if (gatewayConfig.verifySeam) {
        void started
          .probeHostClaimSeam()
          .then(({ ok, reason }) => {
            if (gateway !== started) return
            if (ok) note(`lan-link gateway: host claim verified — ${reason}`)
            else warn(`lan-link gateway: ${reason}`)
            gatewayExtra = [
              ...gatewayExtra,
              `# gateway status: host claim ${ok ? 'verified' : 'NOT verified'} — ${reason}`,
            ]
            publishGateway(started.sessionReady() ? true : undefined)
          })
          .catch(() => {})
      }
    } catch (error) {
      gatewayFailedAt = Date.now()
      const message = error instanceof Error ? error.message : String(error)
      const reason = `could not listen on ${gatewayConfig.listenHost}:${String(gatewayConfig.listenPort)}: ${message}`
      warn(`lan-link gateway: ${reason}`)
      live.gateway = {
        ...emptyGateway(),
        configured: true,
        error: reason,
      }
    } finally {
      gatewayStarting = false
    }
  }

  const tick = async (): Promise<void> => {
    try {
      const webServer = ctx.get?.('webServer') as WebServerLike | undefined
      if (webServer === undefined) return
      const port = Number(webServer.port)
      if (!Number.isSafeInteger(port) || port <= 0) return
      if (live.upstreamPort !== port) live.upstreamPort = port

      if (gatewayConfig !== undefined) {
        await ensureGateway(port)
        syncGatewaySession()
      }

      const linkFor = (address: string): string | undefined => {
        try {
          return credential.authenticatedUrl(`http://${address}:${String(port)}`)
        } catch {
          return undefined
        }
      }

      const loopback = linkFor('127.0.0.1')
      if (loopback === undefined) return
      const lan: Array<{ iface: string; url: string }> = []
      for (const { address, iface } of lanCandidates()) {
        const url = linkFor(address)
        if (url !== undefined) lan.push({ iface, url })
      }

      const gatewayAll = gatewayBoundPort === undefined ? [] : gatewayUrls(gatewayBoundPort)
      const gatewayLan = gatewayAll.filter((url) => !url.startsWith('http://127.0.0.1:'))

      // The settings page and DSH_LAN_LINK work even with file writing off.
      live.links = { loopback, lan }
      lastLanUrl = gatewayLan[0] ?? lan.at(-1)?.url ?? loopback
      registerShellVariable()
      if (!writeFile) return

      // Exclude the timestamp: an unchanged tick must not rewrite the file.
      const key = [
        ownerMarker,
        port,
        loopback,
        ...lan.map(({ iface, url }) => `${iface} ${url}`),
        gatewayBoundPort === undefined ? 'no-gateway' : `gateway ${String(gatewayBoundPort)}`,
        ...gatewayAll,
        ...gatewayStatus,
      ].join('\n')
      if (key === lastKey) return

      const writtenAt = new Date().toISOString()
      const text = [
        HEADER,
        ownerMarker,
        `# written ${writtenAt} (harness port ${port})`,
        '',
        ...(gatewayAll.length === 0
          ? []
          : ['# LAN gateway — open on any allowed device; no token needed', ...gatewayStatus, ...gatewayAll, '']),
        '# harness launch links (token) — sign a device in for 30 days',
        '# loopback, for a browser on this machine',
        loopback,
        '',
        lan.length === 0
          ? '# no local-network address found'
          : '# local network, for a phone (interface above each link)',
        ...lan.flatMap(({ iface, url }) => [`# ${iface}`, url]),
        '',
      ].join('\n')

      await writeOwnerOnly(fileName, text)
      lastKey = key
      live.writtenAt = writtenAt
      note(
        `lan-link: wrote ${fileName} (${String(lan.length)} LAN link(s), gateway ${gatewayBoundPort === undefined ? 'off' : `port ${String(gatewayBoundPort)}`})`,
      )
    } catch (error) {
      // Never rethrow: a convenience must not fail a boot entry.
      warn(`lan-link: ${String(error)}`)
    }
  }

  /** Delete the file only if it still carries this process's owner marker. */
  const removeOwnedFile = async (): Promise<void> => {
    try {
      const text = await readFile(fileName, 'utf8')
      if (!text.includes(ownerMarker)) return
      await unlink(fileName)
      note(`lan-link: removed ${fileName} on shutdown`)
    } catch {
      // Already gone, or another profile owns it now.
    }
  }

  const editor = (): ConfigEditorLike | undefined => ctx.get?.('configEditor') as ConfigEditorLike | undefined
  const entry = ctx.fiber?.entry
  const readOnlyReason = (): 'no-entry' | 'no-editor' | undefined => {
    if (entry === undefined || entry.options?.id === undefined) return 'no-entry'
    if (editor()?.edit === undefined) return 'no-editor'
    return undefined
  }

  const snapshot = (): LanLinkSnapshot => ({
    profile: {
      ...(profile.name === undefined ? {} : { name: profile.name }),
      ...(profile.dir === undefined ? {} : { dir: displayPath(profile.dir) }),
    },
    file: fileName,
    displayFile: displayPath(fileName),
    ...(live.upstreamPort === undefined ? {} : { upstreamPort: live.upstreamPort }),
    links: live.links,
    gateway:
      gatewayConfig === undefined
        ? {
            configured: false,
            listening: false,
            urls: [],
            notes: live.gateway.notes,
            ...(live.gateway.error === undefined ? {} : { error: live.gateway.error }),
          }
        : live.gateway,
    config: {
      writeFile,
      fileName,
      fileNameIsExplicit: resolved.fileNameIsExplicit,
      intervalMs,
      gateway: gatewaySettings,
    },
    ...(live.writtenAt === undefined ? {} : { writtenAt: live.writtenAt }),
    editable: readOnlyReason() === undefined,
    ...(readOnlyReason() === undefined ? {} : { readOnlyReason: readOnlyReason() }),
    ...(live.saveError === undefined ? {} : { saveError: live.saveError }),
  })

  /** Persist a validated settings patch into the running row's profile entry. */
  const saveSettings = async (patch: SettingsPatch): Promise<void> => {
    const row = entry
    const configEditor = editor()
    if (row === undefined || configEditor?.edit === undefined) {
      throw new Error('this profile cannot persist configuration')
    }
    live.saveError = undefined
    try {
      await configEditor.edit(row, (current) => {
        const existing = current.gateway
        const gateway = existing !== null && typeof existing === 'object' ? (existing as Record<string, unknown>) : {}
        const next: Record<string, unknown> = { ...current, gateway: { ...gateway, ...(patch.gateway ?? {}) } }
        if (patch.writeFile !== undefined) next.writeFile = patch.writeFile
        return next
      })
    } catch (error) {
      live.saveError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  registerRoutes(ctx, {
    snapshot,
    save: saveSettings,
    readOnlyReason,
    logger: { info: note, warn },
  })

  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  try {
    ctx.effect?.(
      () => () => {
        clearInterval(timer)
        if (gateway !== undefined) void gateway.close()
        if (writeFile) void removeOwnedFile()
      },
      'lan-link: publish loop',
    )
  } catch {
    // The interval dies with the process anyway.
  }
  void tick()
}
