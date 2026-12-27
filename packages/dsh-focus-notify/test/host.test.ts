/**
 * Integration against a **real cordis Context**.
 *
 * `client.test.ts` drives the bundle with a hand-written context stub. That is
 * fast and precise, but the stub answers `get()` from a plain map — it cannot
 * say anything about how the framework resolves a service the plugin never
 * declared in `inject`, nor about a plugin registered as a fiber.
 *
 * That gap is exactly where the click-to-navigate bug lived: the plugin handed
 * out `uiWorkspace.openSession` as a detached function, so the service instance
 * was lost and the method threw on `this`. Here the host services are real
 * cordis `Service` instances with prototype methods, registered the way the
 * shipped `UiWorkspaceService` is.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { createHost, currentRow, row } from './harness.ts'

/** Stand-in for `ui-session`, whose `sessionStatus` store the engine watches. */
class UiSessionService extends Service {
  constructor(ctx, statusStore) {
    super(ctx, 'uiSession')
    this.sessionStatus = statusStore
  }
}

/** The 0.2.3+ split: `ui-session` carries no table; a sibling row provides it. */
class SplitUiSessionService extends Service {
  constructor(ctx) {
    super(ctx, 'uiSession')
  }
}

/** Stand-in for `@deepseek-ai/dsh-client-ui-session-status`, the 0.2.3+ provider. */
class UiSessionStatusService extends Service {
  constructor(ctx, statusStore, serviceName = 'uiSession:sessionStatus') {
    super(ctx, serviceName)
    this.getSnapshot = () => statusStore.getSnapshot()
    this.subscribe = (listener) => statusStore.subscribe(listener)
  }
}

/** Stand-in for `dsh-api-session-controller`: the shipped face has no `open()`. */
class SessionsService extends Service {
  constructor(ctx, listStore) {
    super(ctx, 'sessions')
    this.list = listStore
  }
}

/** Stand-in for the shipped `UiWorkspaceService`: prototype method, reaches `this`. */
class UiWorkspaceService extends Service {
  constructor(ctx, opened) {
    super(ctx, 'uiWorkspace')
    this.opened = opened
    this.lifetime = { signal: null }
  }
  replaceMain(target) {
    this.opened.push(target)
  }
  openSession(target) {
    this.replaceMain(target)
  }
}

/** A real context with those three services, and the navigation log they fill. */
async function realHost() {
  const root = new Context()
  const opened = []
  const host = createHost({
    focused: false,
    context: root,
    setup(ctx, { statusStore, listStore }) {
      new UiSessionService(ctx, statusStore)
      new SessionsService(ctx, listStore)
      new UiWorkspaceService(ctx, opened)
    },
  })
  await host.ready
  host.publishList({ 's-current': currentRow('当前这个对话'), 's-other': row('别的对话') })
  // First non-empty snapshot is the baseline; the second one is what alerts.
  host.publishStatus({ 's-current': { running: false }, 's-other': { running: false } })
  return { opened, host }
}

const wait = (key, sessionId = 's-other') => ({ key, kind: 'approval', sessionId })

test('真实 cordis 宿主：插件作为 fiber 装载，服务照常解析', async () => {
  const { host } = await realHost()
  const debug = host.api.debug()
  assert.equal(debug.bound.sessionStatus, true, 'uiSession 由 inject 等到后绑定')
  assert.equal(debug.bound.sessionList, true)
  assert.equal(debug.navigation, 'uiWorkspace.openSession', '未注入的服务也能 get() 到')
  host.dispose()
})

test('真实 cordis 宿主：点击通知把会话切到 uiWorkspace 上（接收者不丢）', async () => {
  const { opened, host } = await realHost()
  host.publishStatus({
    's-current': { running: false },
    's-other': { running: true, pendingInteraction: wait('approval:real') },
  })
  const notification = host.last()
  assert.ok(notification, '别的会话的等待应该弹出来')

  notification.onclick()
  assert.deepEqual(opened, ['s-other'], '真实服务实例收到了导航调用')
  assert.equal(host.api.debug().counters.failed, 0)
  assert.equal(notification.closed, true)

  host.dispose()
})

test('真实 cordis 宿主：__dshFocusNotify.open() 走同一条路', async () => {
  const { opened, host } = await realHost()
  assert.equal(host.api.open('s-other'), 'opened')
  assert.equal(host.api.open('s-current'), 'opened')
  assert.deepEqual(opened, ['s-other', 's-current'])
  host.dispose()
})

/**
 * A real context whose services are each their own plugin row, like the Web
 * composition. Root-level services are ancestors of the plugin fiber, so the
 * plugin may read them without an `inject` edge; the 0.2.3 break only shows up
 * when the status table is a *sibling* row, which is how the Harness page
 * composes `ui-session` and `ui-session-status`.
 */
async function fiberHost({ splitStatus, statusServiceName = 'uiSession:sessionStatus' }) {
  const root = new Context()
  const opened = []
  const host = createHost({
    focused: false,
    context: root,
    setup(ctx, { statusStore, listStore }) {
      ctx.plugin({
        name: 'ui-session',
        apply: (fiber) => {
          if (splitStatus) new SplitUiSessionService(fiber)
          else new UiSessionService(fiber, statusStore)
        },
      })
      if (splitStatus) {
        ctx.plugin({
          name: 'ui-session-status',
          apply: (fiber) => {
            new UiSessionStatusService(fiber, statusStore, statusServiceName)
          },
        })
      }
      ctx.plugin({
        name: 'sessions',
        apply: (fiber) => {
          new SessionsService(fiber, listStore)
        },
      })
      ctx.plugin({
        name: 'ui-workspace',
        apply: (fiber) => {
          new UiWorkspaceService(fiber, opened)
        },
      })
    },
  })
  await host.ready
  // The provider row may still be activating when the plugin's first bind runs.
  // Production relies on the plugin's own rebind interval; the test drives it.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    for (const { fn } of host.intervalHandlers) fn()
    if (host.api.debug().bound.sessionStatus) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  host.publishList({ 's-current': currentRow('当前这个对话'), 's-other': row('别的对话') })
  host.publishStatus({ 's-current': { running: false }, 's-other': { running: false } })
  return { opened, host }
}

test('0.4 真实 cordis 宿主：状态表由兄弟行提供，插件照常绑定', async () => {
  const { host } = await fiberHost({ splitStatus: true })
  assert.equal(host.api.debug().bound.sessionStatus, true, '独立服务被解析到')
  assert.equal(host.api.debug().bound.sessionList, true)

  host.publishStatus({ 's-other': { running: true, pendingInteraction: wait('approval:fiber-split') } })
  assert.ok(host.last(), '别的会话的等待应该弹出来')
  host.dispose()
})

test('0.3 真实 cordis 宿主：状态表以旧点号服务键提供，插件照常绑定', async () => {
  const { host } = await fiberHost({ splitStatus: true, statusServiceName: 'uiSession.sessionStatus' })
  assert.equal(host.api.debug().bound.sessionStatus, true, '旧点号服务键被解析到')
  host.dispose()
})

test('0.2.2 真实 cordis 宿主：状态表还在 uiSession 的字段上，插件照常绑定', async () => {
  const { host } = await fiberHost({ splitStatus: false })
  assert.equal(host.api.debug().bound.sessionStatus, true, '字段回退绑上了')
  host.publishStatus({ 's-other': { running: true, pendingInteraction: wait('approval:fiber-legacy') } })
  assert.ok(host.last())
  host.dispose()
})
