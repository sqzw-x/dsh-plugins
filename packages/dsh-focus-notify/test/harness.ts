/** Load the built client bundle through the module table into a fake host. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const BUNDLE = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const SOURCE = readFileSync(BUNDLE, 'utf8')

/** Recording stand-in for the browser Notification constructor. */
export class FakeNotification {
  static instances = []
  static permission = 'granted'
  static requestPermission() {
    return Promise.resolve('granted')
  }
  static reset() {
    FakeNotification.instances = []
    FakeNotification.permission = 'granted'
  }
  constructor(title, options) {
    this.title = title
    this.options = options ?? {}
    this.closed = false
    FakeNotification.instances.push(this)
  }
  close() {
    this.closed = true
    this.onclose?.()
  }
}

/** Minimal observable store with the shape the Harness publishes. */
export function createStore(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    publish(next) {
      value = next
      for (const listener of [...listeners]) listener(value)
    },
    get listenerCount() {
      return listeners.size
    },
  }
}

/** A session-list row; `currentRow` marks the conversation on screen. */
export const row = (displayTitle, extra = {}) => ({ ...extra, displayTitle, retainedBy: {} })
export const currentRow = (displayTitle, extra = {}) => ({ ...extra, displayTitle, retainedBy: { mainView: 1 } })

/** Shipped navigation owner: `openSession` is a prototype method reaching its peer through `this`. */
export class FakeUiWorkspace {
  constructor(opened, options = {}) {
    this.opened = opened
    this.throwing = options.throwing === true
    this.lifetime = { signal: null }
  }
  replaceMain(target) {
    if (this.throwing) throw new Error('navigation exploded')
    this.opened.push(target)
  }
  openSession(target) {
    this.replaceMain(target)
  }
}

/** Older bridge publishing `sessions.open`; also `this`-reaching. */
export class FakeSessions {
  constructor(list, opened) {
    this.list = list
    this.opened = opened
  }
  open(target) {
    this.opened.push(target)
  }
}

/** Load the built bundle and instantiate the plugin against a fake context. */
export function createHost(options = {}) {
  const protocol = options.protocol ?? 'dsh-app:'
  const statusStore = createStore(new Map())
  const listStore = createStore({ ids: [], byId: {} })
  const opened = []
  // Navigation source: uiWorkspace by default, legacy sessions.open, none, or throwing.
  const navigation = options.navigation ?? 'uiWorkspace'
  // 0.2.3 split the status table out of uiSession and 0.4 renamed its service key.
  // The legacy field throws on newer hosts unless the fiber declares an inject edge;
  // `statusShape: 'dot'` exercises the pre-0.4 key.
  const statusShape = options.statusShape ?? 'split'
  const throwOnStatusField = Object.defineProperty({}, 'sessionStatus', {
    get() {
      throw new Error('cannot get property "uiSession.sessionStatus" without inject')
    },
  })
  const services = {
    uiSession: statusShape === 'legacy' ? { sessionStatus: statusStore } : throwOnStatusField,
    ...(statusShape === 'legacy'
      ? {}
      : { [statusShape === 'dot' ? 'uiSession.sessionStatus' : 'uiSession:sessionStatus']: statusStore }),
    // The shipped sessions face has no open(); navigation falls through to uiWorkspace.
    sessions: navigation === 'sessions' ? new FakeSessions(listStore, opened) : { list: listStore },
    ...(navigation === 'none'
      ? {}
      : { uiWorkspace: new FakeUiWorkspace(opened, { throwing: navigation === 'throwing' }) }),
    ...(options.services ?? {}),
  }

  const iframes = []
  /** Timer handles share one counter, as on a real host, so teardown checks are exact. */
  const timeouts = []
  const intervals = []
  const clearedTimeouts = []
  const clearedIntervals = []
  const timeoutHandlers = []
  const intervalHandlers = []
  let nextTimerId = 0
  const listeners = new Map()
  const documentListeners = new Map()
  let focused = options.focused ?? true
  let focusCalls = 0
  let effectCount = 0
  let loaded = null

  const add = (map) => (type, handler) => {
    const set = map.get(type) ?? new Set()
    set.add(handler)
    map.set(type, set)
  }
  const remove = (map) => (type, handler) => map.get(type)?.delete(handler)

  const documentStub = {
    documentElement: { lang: options.lang ?? 'zh' },
    hasFocus: () => focused,
    createElement() {
      const node = {
        tagName: 'iframe',
        src: '',
        style: {},
        attributes: {},
        parentNode: null,
        setAttribute(name, value) {
          this.attributes[name] = value
        },
        remove() {
          this.parentNode = null
        },
      }
      iframes.push(node)
      return node
    },
    body: {
      appendChild(node) {
        node.parentNode = this
      },
    },
    addEventListener: add(documentListeners),
    removeEventListener: remove(documentListeners),
  }

  const sandbox = {
    console,
    document: documentStub,
    Notification: options.notificationClass ?? FakeNotification,
    navigator: { language: options.navigatorLanguage ?? 'zh-CN' },
    location: {
      origin: protocol === 'dsh-app:' ? 'dsh-app://app' : 'http://127.0.0.1:19387',
      protocol,
      href: `${protocol}//app`,
    },
    localStorage: {
      store: new Map(),
      getItem(key) {
        return this.store.has(key) ? this.store.get(key) : null
      },
      setItem(key, value) {
        this.store.set(key, String(value))
      },
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    },
    dispatchEvent: () => true,
    addEventListener: add(listeners),
    removeEventListener: remove(listeners),
    focus() {
      focusCalls += 1
    },
    setTimeout(fn, ms) {
      const handle = ++nextTimerId
      timeouts.push(handle)
      timeoutHandlers.push({ handle, fn, ms })
      return handle
    },
    setInterval(fn, ms) {
      const handle = ++nextTimerId
      intervals.push(handle)
      intervalHandlers.push({ handle, fn, ms })
      return handle
    },
    clearInterval(handle) {
      clearedIntervals.push(handle)
    },
    // Record clears so teardown is observable instead of swallowed by the disposer try/catch.
    clearTimeout(handle) {
      clearedTimeouts.push(handle)
    },
    __ModuleLoader__: {
      load(spec) {
        loaded = spec
      },
    },
  }
  sandbox.window = sandbox

  const context = vm.createContext(sandbox)
  vm.runInContext(SOURCE, context, { filename: 'lib/client.js' })
  if (!loaded) throw new Error('bundle did not register a module factory')
  if (loaded.id !== 'dsh-focus-notify') throw new Error(`unexpected module id: ${loaded.id}`)

  const plugin = loaded.factory()
  // A real cordis Context when provided; the map stub below cannot show framework resolution.
  const ctx = options.context ?? {
    get: (name) => services[name] ?? null,
    reflect: { get: () => null },
    effect(fn) {
      effectCount += 1
      return fn()
    },
  }
  if (options.context) options.setup?.(ctx, { statusStore, listStore, sandbox })
  // Cordis applies inject and owns teardown; the stub uses the plugin's returned disposer.
  const fiber = options.context
    ? ctx.plugin({ name: 'dsh-focus-notify', inject: plugin.inject, apply: plugin.apply })
    : null
  const dispose = fiber === null ? plugin.apply(ctx) : () => void fiber.dispose()
  // Cordis fibers activate asynchronously; real-context tests await `ready`.
  const readiness = fiber === null ? Promise.resolve() : Promise.resolve(fiber).then(() => undefined)

  return {
    module: plugin,
    ctx,
    dispose,
    statusStore,
    listStore,
    opened,
    iframes,
    timeouts,
    intervals,
    clearedTimeouts,
    clearedIntervals,
    timeoutHandlers,
    intervalHandlers,
    get api() {
      return sandbox.__dshFocusNotify
    },
    ready: readiness,
    notifications: () => FakeNotification.instances,
    last: () => FakeNotification.instances.at(-1),
    setFocus(next) {
      focused = next
    },
    get focusCalls() {
      return focusCalls
    },
    get effectCount() {
      return effectCount
    },
    fireWindow(type) {
      for (const handler of [...(listeners.get(type) ?? [])]) handler({ type })
    },
    fireDocument(type) {
      for (const handler of [...(documentListeners.get(type) ?? [])]) handler({ type })
    },
    publishStatus(entries) {
      statusStore.publish(new Map(Object.entries(entries)))
    },
    publishList(rows) {
      listStore.publish({ ids: Object.keys(rows), byId: rows })
    },
    /** Simulate switching conversations by hand. */
    switchTo(sessionId) {
      const state = listStore.getSnapshot()
      const byId = {}
      for (const [id, entry] of Object.entries(state.byId)) {
        byId[id] = id === sessionId ? currentRow(entry.displayTitle, entry) : row(entry.displayTitle, entry)
      }
      this.publishList(byId)
    },
  }
}
