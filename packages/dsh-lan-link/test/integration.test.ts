/**
 * Mount the plugin the way the loader does: a real Cordis context, the real
 * `Config` schema, and the toolkit's web-server double in place of a listener.
 *
 * The unit tests call `apply()` with plain objects, which cannot catch a
 * service method that loses its receiver or a schema default that never lands.
 * This file is the one place that can.
 *
 * Run: node --test test/integration.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FakeWebServer, callRoute, tick } from 'dsh-plugin-toolkit/test'
import * as plugin from '../lib/index.js'
import { CONFIG_PATH, STATE_PATH } from '../lib/index.js'

test('mounts in a real context, applies schema defaults, and disposes cleanly', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lan-link-cordis-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = new Context()
  await ctx.plugin(FakeWebServer)
  const fiber = await ctx.plugin(plugin, { gateway: { listenPort: 3090 } })
  try {
    await tick(160)
    const webServer = ctx.get('webServer') as FakeWebServer
    const paths = webServer.routes.map((route) => route.path).sort()
    assert.deepEqual(paths, [CONFIG_PATH, STATE_PATH].sort())

    const state = await callRoute(webServer.route(STATE_PATH), 'GET')
    assert.equal(state.status, 200)
    const body = state.json as {
      ok: boolean
      editable: boolean
      readOnlyReason: string
      config: {
        intervalMs: number
        gateway: { listenPort: number; listenHost: string; allowCidrs: string[]; enabled: boolean }
      }
    }
    assert.equal(body.ok, true)
    assert.equal(body.config.gateway.listenPort, 3090, 'the row config wins over the default')
    assert.equal(body.config.gateway.listenHost, '0.0.0.0', 'schema defaults reach apply')
    assert.deepEqual(body.config.gateway.allowCidrs, [])
    assert.equal(body.config.intervalMs, 1000)
    assert.equal(body.editable, false, 'a directly mounted fiber has no loader entry')
    assert.equal(body.readOnlyReason, 'no-entry')
  } finally {
    await fiber.dispose()
    await tick(40)
    assert.deepEqual((ctx.get('webServer') as FakeWebServer).routes, [], 'disposal removes the routes')
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
