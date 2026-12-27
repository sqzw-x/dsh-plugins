/**
 * Browser half: watches the host stores, feeds the pure alert engine, and posts
 * notifications. The lazy-CJS wrapper is emitted by `tsdown.config.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AlertEngine, type Alert, type AlertConfig, type PendingInteraction } from './engine.ts'
import { VERSION } from './version.ts'

const CONFIG_KEY = 'dshFocusNotify.config'
/** Pre-rename key, read so existing local settings survive the rename. */
const LEGACY_CONFIG_KEY = 'dshAlerts.config'

/** Retry cadence until the stores owned by the soft `sessions` dependency appear. */
const REBIND_INTERVAL_MS = 1500

/** Delay the permission prompt so boot is not interrupted. */
const PERMISSION_PROMPT_DELAY_MS = 3000

/** Lifetime of the hidden raise-window iframe. */
const RAISE_FRAME_LIFETIME_MS = 4000

const DEFAULTS: AlertConfig = {
  enabled: true,
  ignoreSubagent: true,
  language: 'auto',
  sound: false,
}

interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

type OpenSession = (sessionId: SessionId) => void

/**
 * Navigation callable source; `'none'` means this host cannot switch.
 * `'sessions.open'` is legacy-host support kept for shells that still expose it.
 */
type NavigationSource = 'sessions.open' | 'uiWorkspace.openSession' | 'none'

/** Services read lazily so a bare host cannot throw. */
interface HostServices {
  sessionStatus?: Observable<unknown>
  sessionList?: Observable<unknown>
  locale?: { getSnapshot?: () => { active?: string } }
}

/** Runtime surface published as `window.__dshFocusNotify`. */
interface RuntimeApi {
  version: string
  configure(patch: Partial<AlertConfig> | null | undefined): AlertConfig
  debug(): Record<string, unknown>
  test(kind?: 'attention' | 'done'): string
  open(sessionId?: SessionId): string
}

function isObservable(value: unknown): value is Observable<unknown> {
  const candidate = value as Partial<Observable<unknown>> | null
  return !!candidate && typeof candidate.getSnapshot === 'function' && typeof candidate.subscribe === 'function'
}

/**
 * Status-table lookup names. 0.2.3 moved `sessionStatus` out of `uiSession`, and
 * 0.4 renamed its key to `uiSession:sessionStatus`; older spellings stay as
 * fallbacks. Reading by name avoids an `inject` edge that would strand older hosts.
 */
const STATUS_SERVICES = ['uiSession:sessionStatus', 'uiSession.sessionStatus'] as const

/** Resolve the status table across supported host versions. */
function resolveStatus(ctx: { get(name: string): unknown }): Observable<unknown> | undefined {
  for (const name of STATUS_SERVICES) {
    try {
      const service = ctx.get(name)
      if (isObservable(service)) return service
    } catch {
      /* older host lacks this spelling */
    }
  }
  try {
    const uiSession = ctx.get('uiSession') as { sessionStatus?: unknown } | null
    const legacy = uiSession?.sessionStatus
    if (isObservable(legacy)) return legacy
  } catch {
    /* 0.2.3+ throws on this read */
  }
  return undefined
}

/**
 * Only `uiSession` is required; status, list and navigation services are read
 * lazily so the same build keeps working on older or bare hosts.
 */
export const inject = ['uiSession']

/** Mount the plugin; the returned cleanup releases every listener and timer. */
export function apply(ctx: Context): () => void {
  const scope = ctx as unknown as {
    get(name: string): unknown
    effect?(callback: () => (() => void) | void, label?: string): () => void
  }

  const run = (): (() => void) => start(scope)
  if (typeof scope.effect === 'function') {
    try {
      return scope.effect(run, 'dsh-focus-notify: notification watchers')
    } catch {
      return run()
    }
  }
  return run()
}

function start(ctx: { get(name: string): unknown }): () => void {
  const config = readConfig()
  const disposers: Array<() => void> = []
  let disposed = false
  let engine: AlertEngine

  /**
   * Resolve the host's navigation callable. Both candidates are service methods,
   * so they are bound to their instance to keep their receiver.
   */
  function resolveNavigation(): { source: NavigationSource; open?: OpenSession } {
    try {
      const sessions = ctx.get('sessions') as { open?: unknown } | null
      if (typeof sessions?.open === 'function') {
        return { source: 'sessions.open', open: (sessions.open as OpenSession).bind(sessions) }
      }
      const uiWorkspace = ctx.get('uiWorkspace') as { openSession?: unknown } | null
      if (typeof uiWorkspace?.openSession === 'function') {
        return {
          source: 'uiWorkspace.openSession',
          open: (uiWorkspace.openSession as OpenSession).bind(uiWorkspace),
        }
      }
    } catch {
      /* this host cannot navigate */
    }
    return { source: 'none' }
  }

  /** Cache only successful lookups so the retry loop can still find a late provider. */
  let statusTable: Observable<unknown> | undefined
  const statusSource = (): Observable<unknown> | undefined => (statusTable ??= resolveStatus(ctx))

  const services = (): HostServices => {
    const sessions = ctx.get('sessions') as { list?: unknown } | null
    const locale = ctx.get('locale') as HostServices['locale'] | null
    return {
      sessionStatus: statusSource(),
      sessionList: sessions?.list as Observable<unknown> | undefined,
      locale: locale ?? undefined,
    }
  }

  /** A host without `document.hasFocus` counts as focused. */
  const windowHasFocus = (): boolean => (typeof document.hasFocus === 'function' ? document.hasFocus() : true)

  const resolvedLanguage = (): 'zh' | 'en' => {
    if (config.language === 'zh' || config.language === 'en') return config.language
    const active = services().locale?.getSnapshot?.().active
    const seen = active || document.documentElement?.lang || navigator.language || ''
    return /^zh/i.test(seen) ? 'zh' : 'en'
  }

  engine = new AlertEngine({
    config: () => config,
    focused: windowHasFocus,
    canNotify: () => permission() === 'granted',
    language: resolvedLanguage,
  })

  /** Posted notifications still on screen. */
  const live: Array<{ alert: Alert; notification: Notification }> = []
  /** Pending raise-frame removal timers, cleared on teardown. */
  const frameTimers = new Set<number>()
  const counters = { attention: 0, done: 0, clicked: 0, failed: 0, dismissed: 0 }

  const isDesktopShell = (): boolean => location.protocol === 'dsh-app:'

  /**
   * Bring the OS window forward. Browser tabs use `window.focus()`; the desktop
   * shell needs its own `dsh://open` deep link via a hidden iframe (subframe
   * navigation bypasses its will-navigate handler), inside the click's user gesture.
   */
  function raiseWindow(): void {
    try {
      window.focus()
    } catch {
      /* best effort */
    }
    if (!isDesktopShell()) return
    try {
      const frame = document.createElement('iframe')
      frame.setAttribute('aria-hidden', 'true')
      frame.setAttribute('tabindex', '-1')
      frame.style.cssText = 'position:fixed;left:-10px;top:-10px;width:0;height:0;border:0;visibility:hidden'
      frame.src = 'dsh://open'
      ;(document.body ?? document.documentElement).appendChild(frame)
      const timer = window.setTimeout(() => {
        frameTimers.delete(timer)
        frame.remove()
      }, RAISE_FRAME_LIFETIME_MS)
      frameTimers.add(timer)
    } catch {
      /* never break the click */
    }
  }

  /**
   * Switch to the alert's conversation. The service is resolved per call because
   * the host may publish it after bind, and failures are reported, not swallowed.
   */
  function openSession(sessionId: SessionId): boolean {
    const { source, open } = resolveNavigation()
    if (!open) {
      console.warn(
        '[dsh-focus-notify] this host publishes no navigation service (sessions.open / uiWorkspace.openSession)',
      )
      return false
    }
    try {
      open(sessionId)
      return true
    } catch (error) {
      counters.failed += 1
      console.warn(`[dsh-focus-notify] ${source} could not switch to session ${sessionId}:`, error)
      return false
    }
  }

  function post(alert: Alert): boolean {
    let notification: Notification
    try {
      notification = new Notification(alert.title, {
        body: alert.body,
        tag: alert.tag,
        silent: true, // the plugin owns sound (config.sound)
        icon: `${location.origin}/favicon.svg`,
      })
    } catch {
      return false
    }
    const entry = { alert, notification }
    notification.onclick = () => {
      counters.clicked += 1
      raiseWindow()
      openSession(alert.sessionId)
      try {
        notification.close()
      } catch {
        /* already closed */
      }
      // Any residual notification for this conversation is now stale.
      dismissSession(alert.sessionId)
    }
    notification.onclose = () => {
      const index = live.indexOf(entry)
      if (index >= 0) live.splice(index, 1)
    }
    live.push(entry)
    if (live.length > 20) live.splice(0, live.length - 20)
    if (config.sound) chime(alert.kind)
    if (alert.kind === 'attention') counters.attention += 1
    else counters.done += 1
    return true
  }

  /**
   * Close notifications once their conversation is back on screen. Also the only
   * way to clear them on macOS, where toasts stay in Notification Center.
   */
  function dismissSession(sessionId: SessionId): void {
    for (const entry of [...live]) {
      if (entry.alert.sessionId !== sessionId) continue
      try {
        entry.notification.close()
      } catch {
        /* already closed */
      }
      const index = live.indexOf(entry)
      if (index >= 0) live.splice(index, 1)
      counters.dismissed += 1
    }
  }

  /** Reading a conversation retires its alert; a blurred window reads nothing. */
  function dismissCurrent(): void {
    if (disposed || !windowHasFocus()) return
    const current = engine.currentSessionId()
    if (current !== null) dismissSession(current)
  }

  function deliver(alerts: Alert[]): void {
    for (const alert of alerts) if (post(alert)) notify(alert)
  }

  function notify(alert: Alert): void {
    try {
      window.dispatchEvent(new CustomEvent('dsh-focus-notify:alert', { detail: alert }))
    } catch {
      /* best-effort event */
    }
  }

  let statusSub: (() => void) | null = null
  let listSub: (() => void) | null = null

  function bind(): void {
    if (disposed) return
    const resolved = services()
    if (!statusSub && isObservable(resolved.sessionStatus)) {
      const store = resolved.sessionStatus
      const sync = (): void => {
        deliver(engine.onStatus(store.getSnapshot() as never))
        dismissCurrent()
      }
      statusSub = store.subscribe(sync)
      disposers.push(() => statusSub?.())
      sync()
    }
    if (!listSub && isObservable(resolved.sessionList)) {
      const store = resolved.sessionList
      const sync = (): void => {
        engine.onList(store.getSnapshot() as never)
        // Manually switching back to a conversation retires its alert.
        dismissCurrent()
      }
      listSub = store.subscribe(sync)
      disposers.push(() => listSub?.())
      sync()
    }
  }

  /** Losing focus makes the on-screen conversation's wait eligible. */
  const onAway = (): void => {
    if (!disposed) deliver(engine.replay())
  }

  /** Regaining focus or visibility is the manual way back. */
  const onBack = (): void => {
    if (!disposed) dismissCurrent()
  }

  const onGesture = (): void => {
    unlockAudio()
    requestPermission()
  }

  function requestPermission(): void {
    if (disposed) return
    try {
      if (!('Notification' in window)) return
      if (Notification.permission === 'default') void Notification.requestPermission().catch(() => undefined)
    } catch {
      /* denied or unsupported stays silent */
    }
  }

  bind()
  // Stores may activate after this plugin; retry cheaply instead of gating activation.
  const retry = window.setInterval(bind, REBIND_INTERVAL_MS)
  disposers.push(() => window.clearInterval(retry))

  window.addEventListener('blur', onAway)
  // visibilitychange covers hosts that report only visibility.
  window.addEventListener('focus', onBack)
  document.addEventListener('visibilitychange', onAway)
  document.addEventListener('visibilitychange', onBack)
  window.addEventListener('pointerdown', onGesture)
  window.addEventListener('keydown', onGesture)
  disposers.push(() => {
    window.removeEventListener('blur', onAway)
    window.removeEventListener('focus', onBack)
    document.removeEventListener('visibilitychange', onAway)
    document.removeEventListener('visibilitychange', onBack)
    window.removeEventListener('pointerdown', onGesture)
    window.removeEventListener('keydown', onGesture)
  })
  const permissionPrompt = window.setTimeout(requestPermission, PERMISSION_PROMPT_DELAY_MS)
  disposers.push(() => window.clearTimeout(permissionPrompt))
  disposers.push(() => {
    for (const timer of frameTimers) window.clearTimeout(timer)
    frameTimers.clear()
  })

  const api: RuntimeApi = {
    version: VERSION,
    configure(patch) {
      Object.assign(config, sanitize(patch))
      persist()
      return { ...config }
    },
    debug() {
      return {
        version: VERSION,
        bound: { sessionStatus: !!statusSub, sessionList: !!listSub },
        permission: permission(),
        focused: windowHasFocus(),
        language: resolvedLanguage(),
        desktopShell: isDesktopShell(),
        // Which navigation source a notification click would use.
        navigation: resolveNavigation().source,
        config: { ...config },
        counters: { ...counters },
        ...engine.snapshot(),
      }
    },
    test(kind = 'attention') {
      const sessionId = engine.currentSessionId() ?? ('test' as SessionId)
      const alert = engine.forced(kind, sessionId)
      return post(alert) ? 'sent' : `not sent (permission=${permission()})`
    },
    open(sessionId) {
      const target = sessionId ?? engine.currentSessionId()
      if (target === null) return 'no session to open'
      return openSession(target) ? 'opened' : `not opened (navigation=${resolveNavigation().source}, see console)`
    },
  }
  ;(window as unknown as { __dshFocusNotify?: RuntimeApi }).__dshFocusNotify = api

  return () => {
    disposed = true
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* teardown is best effort */
      }
    }
    if ((window as unknown as { __dshFocusNotify?: RuntimeApi }).__dshFocusNotify === api) {
      delete (window as unknown as { __dshFocusNotify?: RuntimeApi }).__dshFocusNotify
    }
    live.splice(0)
  }
}

function readConfig(): AlertConfig {
  const stored: Partial<AlertConfig> = {}
  try {
    const raw = window.localStorage?.getItem(CONFIG_KEY) ?? window.localStorage?.getItem(LEGACY_CONFIG_KEY)
    if (raw) Object.assign(stored, JSON.parse(raw) as Partial<AlertConfig>)
  } catch {
    /* corrupt or unavailable storage uses defaults */
  }
  return { ...DEFAULTS, ...sanitize(stored) }
}

function sanitize(patch: Partial<AlertConfig> | null | undefined): Partial<AlertConfig> {
  const clean: Partial<AlertConfig> = {}
  // `configure()` is callable by hand and storage JSON can be a scalar or null.
  if (typeof patch !== 'object' || patch === null) return clean
  if (typeof patch.enabled === 'boolean') clean.enabled = patch.enabled
  if (typeof patch.ignoreSubagent === 'boolean') clean.ignoreSubagent = patch.ignoreSubagent
  if (typeof patch.sound === 'boolean') clean.sound = patch.sound
  if (patch.language === 'auto' || patch.language === 'zh' || patch.language === 'en') clean.language = patch.language
  return clean
}

function persist(): void {
  try {
    window.localStorage?.setItem(CONFIG_KEY, JSON.stringify(readConfig()))
    window.localStorage?.removeItem(LEGACY_CONFIG_KEY)
  } catch {
    /* storage is optional */
  }
}

function permission(): string {
  try {
    return 'Notification' in window ? Notification.permission : 'unsupported'
  } catch {
    return 'unsupported'
  }
}

let audioContext: AudioContext | null = null

function unlockAudio(): void {
  try {
    const Ctor = window.AudioContext
    if (!Ctor) return
    audioContext ??= new Ctor()
    if (audioContext.state === 'suspended') void audioContext.resume().catch(() => undefined)
  } catch {
    /* audio is optional */
  }
}

function chime(kind: Alert['kind']): void {
  try {
    if (!audioContext || audioContext.state !== 'running') return
    const start = audioContext.currentTime
    const notes = kind === 'attention' ? [880, 1174] : [659]
    notes.forEach((frequency, index) => {
      const oscillator = audioContext!.createOscillator()
      const gain = audioContext!.createGain()
      const at = start + index * 0.16
      oscillator.type = 'sine'
      oscillator.frequency.value = frequency
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18)
      oscillator.connect(gain).connect(audioContext!.destination)
      oscillator.start(at)
      oscillator.stop(at + 0.2)
    })
  } catch {
    /* never break an alert */
  }
}
