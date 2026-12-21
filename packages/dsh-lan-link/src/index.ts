/**
 * dsh-lan-link — publish this harness process's authenticated LAN access for
 * phones and other devices, and (optionally) serve that access locally.
 *
 * The harness mints one random launch token per process and prints it exactly
 * once, at startup, as `dsh web: http://<host>:<port>/?token=…`. That root
 * exchange is the only way to obtain the authority-bound browser-session cookie
 * every `/api` call and WebSocket upgrade needs, and the token is never
 * persisted. The packaged Desktop app pipes the line to its own stdout, which
 * macOS points at /dev/null for a Finder-launched bundle — so on the Desktop
 * app the link is effectively unobservable, and a phone pointed at its LAN
 * address has no way to sign in.
 *
 * A host plugin runs inside the same process as the web server, so it can
 * simply ask for the authenticated URL of any authority — including the
 * machine's own LAN addresses. This plugin waits until the web server has bound,
 * writes one link per address to `<profile dir>/lan-link.txt` (mode 0600), and
 * registers `DSH_LAN_LINK` in the shell environment so later commands can read
 * it back.
 *
 * ## Profile isolation
 *
 * The file belongs to ONE profile: a relative name resolves under the running
 * profile's directory, and an absolute name is used as given. Before that rule,
 * every profile wrote `<harness home>/lan-link.txt`, so two running profiles
 * overwrote each other and the survivor described a process the reader was not
 * talking to. Each revision also carries an owner line (profile and pid), and
 * unloading the plugin row deletes the revision this process wrote — so a stale
 * file is distinguishable from a live one instead of silently lying. (A process
 * that is killed outright runs no disposers; the owner line then names a pid
 * that is gone.)
 *
 * ## Gateway
 *
 * Publishing links only helps a device that can reach the harness listener. On
 * the Desktop app it cannot: the listener is loopback-only by design, and the
 * app itself needs it there. Enabling `gateway` adds a second listener on this
 * machine's network address that terminates device connections and re-issues
 * them over loopback as the host's own browser would — including the host's
 * session cookie, so a device needs no token at all. `src/gateway.ts` documents
 * that trade in full; read it before turning the option on, because everything
 * that reaches that port is treated as this machine's user.
 *
 * ## Settings page
 *
 * `src/routes.ts` serves `/dsh-lan-link/state` and `/dsh-lan-link/config`, and
 * `src/client.ts` draws the page that uses them: the interface, the port, and
 * the allow list can be edited from the front end, and the write goes through
 * the host's config editor, so it lands in the profile patch the user owns —
 * never in a file this plugin maintains behind their back.
 *
 * The written file is a credential either way: a token link mints a session
 * that reaches the whole tool-capable API, and a gateway link needs no token
 * because it carries the same power already. There is no per-device revocation
 * on the host — revoking means deleting the `client-connection/browser-session`
 * record in `.credentials.yaml` and restarting. Treat the file accordingly, and
 * delete it when it is not needed.
 *
 * @module dsh-lan-link
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_GATEWAY_PORT,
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

/** Stable Cordis plugin name. */
export const name = 'lan-link'

/** The row configuration schema (also what the editor form is generated from). */
export { Config }

/** Exported so a deployment can start the gateway directly (tests, scripts). */
export { startLanGateway }

/** The routes the settings page talks to (also the seam the tests drive). */
export { CONFIG_PATH, ROUTE_PREFIX, STATE_PATH } from './routes.js'

/** Explanatory header, written verbatim at the top of every revision. */
const HEADER = [
  '# dsh-lan-link — authenticated LAN access for this harness process.',
  "# Gateway links need no token: the gateway holds this process's browser",
  '# session and presents it for the device. Token links sign one device in for',
  '# 30 days and only work where the harness listener itself is reachable.',
  '# Either kind grants the same access as a shell on this machine, and the host',
  '# cannot revoke a single device. Delete this file when it is not needed.',
  '',
].join('\n')

/** The live status the settings page reads. */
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

/** Counter making each temporary file name unique within this process. */
let writeSequence = 0

/**
 * Write one file atomically, owner-only.
 * @param path - destination path.
 * @param text - complete file content.
 */
async function writeOwnerOnly(path: string, text: string): Promise<void> {
  const directory = join(path, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  // A unique temporary: two ticks can overlap while one awaits the gateway, and
  // a shared name would let the second rename race the first one away.
  const temporary = `${path}.${String(process.pid)}.${String(writeSequence++)}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
  await chmod(path, 0o600).catch(() => {})
}

/**
 * Mount the publisher, the optional gateway, and the settings routes.
 *
 * Deliberately declares no `inject`: the row activates immediately and finds its
 * services lazily, so a missing optional service can never leave this entry
 * pending or failed and take the browser boot with it.
 *
 * @param ctx - plugin context.
 * @param config - optional `{ fileName, intervalMs, gateway }`.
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
  // Status lines are published into the file: on the packaged Desktop app the
  // plugin's log output goes to a stdout nobody reads, so the file is the only
  // place a human can see whether the gateway and its self-checks are healthy.
  let gatewayStatus: string[] = []
  /** The `listening on …` line, kept so the session line can be updated alone. */
  let gatewayListeningLine: string | undefined
  /** Status lines that do not belong to the session (allow-list warning, probe). */
  let gatewayExtra: string[] = []
  /** When the last on-demand mint attempt ran, so a failure is not retried per tick. */
  let mintAttemptAt = 0
  /** Attempts spent on this listener; a missing token is not worth retrying forever. */
  let mintAttempts = 0

  const live: LiveState = { links: { lan: [] }, gateway: emptyGateway() }

  const warn = (message: string): void => {
    try {
      if (ctx.logger?.warn !== undefined) ctx.logger.warn(message)
      else console.error(message)
    } catch {
      /* a plugin must never fail because logging failed */
    }
  }
  const note = (message: string): void => {
    try {
      if (ctx.logger?.info !== undefined) ctx.logger.info(message)
    } catch {
      /* ignore */
    }
  }

  const credential = new CredentialResolver(ctx, { warn })
  credential.start()

  /** Register `DSH_LAN_LINK` once, after the first link is known. */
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

  /**
   * Addresses the gateway advertises: the LAN addresses when it listens on
   * every interface, otherwise exactly the interface it was told to bind.
   * @param boundPort - the port the gateway actually bound.
   * @returns URLs, best first.
   */
  const gatewayUrls = (boundPort: number): string[] => {
    if (gatewayConfig === undefined) return []
    const addresses =
      gatewayConfig.listenHost === '0.0.0.0' || gatewayConfig.listenHost === '::'
        ? ['127.0.0.1', ...lanCandidates().map(({ address }) => address)]
        : [gatewayConfig.listenHost]
    return addresses.map((address) => `http://${address}:${String(boundPort)}/`)
  }

  /**
   * Publish the gateway's current state into the status document and the file.
   *
   * Idempotent: an unchanged set of lines leaves the revision key alone, so a
   * periodic call does not rewrite the file.
   *
   * @param session - whether the host session cookie is held, when known.
   */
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

  /**
   * Make sure the gateway holds a session, retrying a failed mint on a slow
   * cadence: the token only becomes available once the web app has advertised
   * its entry URL, which can happen just after the listener binds.
   */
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

  /**
   * Start the gateway once the harness port is known, and restart it if that
   * port ever moves. Failures are logged and retried on a slow cadence: a
   * convenience must never take the boot down.
   * @param upstreamPort - the harness web server port.
   */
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
      // Publish the listener NOW and let the session exchange settle in the
      // background: the mint is one loopback round-trip, and a slow (or
      // blocked) upstream must not hold back the file that says the gateway is
      // up. When it lands, the status line changes and the tick rewrites.
      // The listener is up; the session exchange and the seam probe settle
      // afterwards. Publishing now keeps a slow loopback round-trip from
      // holding back the file that says the gateway exists.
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
      // Hold the retry window while this first attempt is in flight.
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

      // The live view and the shell variable do not depend on the file: the
      // settings page reads them, and a shell still wants one entry point.
      live.links = { loopback, lan }
      lastLanUrl = gatewayLan[0] ?? lan.at(-1)?.url ?? loopback
      registerShellVariable()
      if (!writeFile) return

      // The revision key deliberately excludes the timestamp: a tick that
      // changed nothing must not touch the file, or the publisher would write
      // once per interval forever.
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
      // Never rethrow: a convenience must not be able to fail a boot entry.
      warn(`lan-link: ${String(error)}`)
    }
  }

  /** Remove the file if it is still this process's own revision. */
  const removeOwnedFile = async (): Promise<void> => {
    try {
      const text = await readFile(fileName, 'utf8')
      if (!text.includes(ownerMarker)) return
      await unlink(fileName)
      note(`lan-link: removed ${fileName} on shutdown`)
    } catch {
      /* the file is already gone, or another profile owns it now */
    }
  }

  /** The config editor, when this profile can persist changes. */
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

  /**
   * Persist a settings patch into the running row's profile entry.
   * @param patch - validated fields from the settings page.
   */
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
    /* ignore: the interval dies with the process anyway */
  }
  void tick()
}
