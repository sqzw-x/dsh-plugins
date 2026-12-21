/**
 * The settings routes: what the page may read, what it may write, and the
 * guards in front of both.
 *
 * The write path is the interesting one — it answers `202` before touching the
 * profile, because the write restarts the very row serving the request.
 *
 * Run: node --test test/routes.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callRoute, makeRequest, makeResponse, tick } from 'dsh-plugin-toolkit/test'
import { apply, CONFIG_PATH, STATE_PATH } from '../lib/index.js'

/** A host double: one web server that records routes, optional editor/profile. */
function harness({ editor, profile = { name: 'web', dir: '' }, config = { intervalMs: 5000 } } = {}) {
  const routes = []
  const disposers = []
  const services = new Map()
  const webServer = {
    port: 19387,
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  services.set('webServer', webServer)
  services.set('profileContext', profile)
  if (editor !== undefined) services.set('configEditor', editor)
  const entry = { options: { id: 'lan-link', config } }
  const ctx = {
    get: (name) => services.get(name),
    effect: (register) => {
      disposers.push(register())
    },
    logger: { info() {}, warn() {} },
    fiber: { entry },
  }
  apply(ctx, config)
  const route = (path) => {
    const found = routes.find((candidate) => candidate.path === path)
    assert.ok(found !== undefined, `route ${path} is registered`)
    return found
  }
  return {
    routes,
    entry,
    state: () => callRoute(route(STATE_PATH), 'GET'),
    config: (body, headers) => callRoute(route(CONFIG_PATH), 'POST', body, headers),
    configRaw: (request) => {
      const response = makeResponse()
      return { response, call: () => route(CONFIG_PATH).handler(request, response) }
    },
    dispose: () => {
      for (const disposer of disposers) disposer?.()
    },
  }
}

async function withHome(run) {
  const home = await mkdtemp(join(tmpdir(), 'lan-link-routes-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

test('GET /state answers the page with the effective configuration', async () => {
  await withHome(async () => {
    const host = harness()
    try {
      const result = await host.state()
      assert.equal(result.status, 200)
      const body = result.json as Record<string, unknown>
      assert.equal(body.ok, true)
      assert.equal(body.upstreamPort, 19387)
      const config = body.config as { gateway: { listenPort: number; allowCidrs: string[] } }
      assert.equal(config.gateway.listenPort, 3081, 'defaults are filled in for the form')
      assert.deepEqual(config.gateway.allowCidrs, [])
      assert.equal((body.config as { writeFile: boolean }).writeFile, false, 'the file is off by default')
      assert.equal(body.editable, false, 'no config editor means the form is read-only')
      assert.equal(body.readOnlyReason, 'no-editor')
    } finally {
      host.dispose()
    }
  })
})

test('GET /state refuses a cross-origin caller and a non-GET method', async () => {
  await withHome(async () => {
    const host = harness()
    try {
      const cross = await callRoute(
        host.routes.find((route) => route.path === STATE_PATH),
        'GET',
        undefined,
        {
          origin: 'http://evil.example',
        },
      )
      assert.equal(cross.status, 403)
      const post = await callRoute(
        host.routes.find((route) => route.path === STATE_PATH),
        'POST',
        {},
      )
      assert.equal(post.status, 405)
    } finally {
      host.dispose()
    }
  })
})

test('POST /config validates before it touches the profile', async () => {
  await withHome(async () => {
    const edits = []
    const editor = {
      edit: async (entry, change) => {
        edits.push(change(entry.options.config))
      },
    }
    const host = harness({ editor })
    try {
      const bad = await host.config({ gateway: { listenPort: 70000 } })
      assert.equal(bad.status, 422)
      const body = bad.json as { error: { code: string; issues: Array<{ field: string }> } }
      assert.equal(body.error.code, 'invalid-settings')
      assert.equal(body.error.issues[0]?.field, 'gateway.listenPort')

      const badRange = await host.config({ gateway: { allowCidrs: ['not-a-range'] } })
      assert.equal(badRange.status, 422, 'an unparsable range is rejected, not stored')
      await tick(60)
      assert.deepEqual(edits, [], 'nothing was written')
    } finally {
      host.dispose()
    }
  })
})

test('POST /config answers first, then merges the patch into the row', async () => {
  await withHome(async () => {
    const edits = []
    const editor = {
      edit: async (entry, change) => {
        edits.push(change(entry.options.config))
      },
    }
    const host = harness({
      editor,
      config: { intervalMs: 5000, gateway: { enabled: true, listenPort: 3081, allowCidrs: ['10.0.0.0/8'] } },
    })
    try {
      const result = await host.config({
        writeFile: true,
        gateway: { listenPort: 3090, allowCidrs: '192.168.0.0/24\n192.168.1.0/24', allowLoopback: true },
      })
      assert.equal(result.status, 202, 'the answer is sent before the row reloads')
      await tick(80)
      assert.equal(edits.length, 1)
      const next = edits[0] as { intervalMs: number; gateway: Record<string, unknown> }
      assert.equal(next.intervalMs, 5000, 'fields the page did not send are preserved')
      assert.equal(next.gateway.listenPort, 3090)
      assert.deepEqual(next.gateway.allowCidrs, ['192.168.0.0/24', '192.168.1.0/24'], 'a textarea body is split')
      assert.equal(next.gateway.enabled, true, 'untouched fields stay as they were')
      assert.equal((next as { writeFile?: boolean }).writeFile, true, 'the file switch is written as a top-level field')
    } finally {
      host.dispose()
    }
  })
})

test('POST /config reports a rejected write on the next read', async () => {
  await withHome(async () => {
    const editor = {
      edit: async () => {
        throw new Error('a higher layer overrides this row')
      },
    }
    const host = harness({ editor, config: { gateway: { enabled: true, listenPort: 3081 } } })
    try {
      const result = await host.config({ gateway: { listenPort: 3090 } })
      assert.equal(result.status, 202)
      await tick(80)
      const state = await host.state()
      const body = state.json as { saveError?: string }
      assert.match(body.saveError ?? '', /overrides this row/)
    } finally {
      host.dispose()
    }
  })
})

test('POST /config refuses a read-only profile and a non-JSON body', async () => {
  await withHome(async () => {
    const noEditor = harness()
    try {
      const result = await noEditor.config({ gateway: { listenPort: 3090 } })
      assert.equal(result.status, 409)
      const body = result.json as { error: { code: string } }
      assert.equal(body.error.code, 'read-only')
    } finally {
      noEditor.dispose()
    }

    const host = harness({ editor: { edit: async () => {} } })
    try {
      const { call, response } = host.configRaw(makeRequest('POST', undefined, { 'content-type': 'text/plain' }))
      await call()
      assert.equal(response.captured.status, 415)
    } finally {
      host.dispose()
    }
  })
})
