/**
 * dsh-lan-link tests — the publisher must never throw, must wait for a bound
 * port, must write once per real change (port or address set), and must stay
 * owner-only.
 *
 * Run: node --test test/lan-link.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name } from '../lib/index.js'

/** Minimal Cordis-context double covering exactly what the plugin touches. */
function fakeContext({ webServer, connection, shellEnv, profile, emit, on } = {}) {
  const services = new Map()
  if (webServer !== undefined) services.set('webServer', webServer)
  if (connection !== undefined) services.set('connection', connection)
  if (shellEnv !== undefined) services.set('shellEnv', shellEnv)
  if (profile !== undefined) services.set('profileContext', profile)
  const effects = []
  return {
    get: (service) => services.get(service),
    effect: (register) => {
      effects.push(register())
    },
    // Set LAN_LINK_DEBUG=1 to see the plugin's own warnings while a test runs.
    logger: {
      info() {},
      warn(message) {
        if (process.env.LAN_LINK_DEBUG !== undefined) console.error('[lan-link warning]', message)
      },
    },
    ...(emit === undefined ? {} : { emit }),
    ...(on === undefined ? {} : { on }),
    dispose: () => {
      for (const disposer of effects) disposer?.()
    },
  }
}

function machineLanAddresses() {
  const found = new Set()
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const entry of interfaces ?? []) {
      if (entry.family === 'IPv4' && entry.internal === false) found.add(entry.address)
    }
  }
  return [...found].sort()
}

async function withHarnessHome(run) {
  const home = await mkdtemp(join(tmpdir(), 'lan-link-home-'))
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

async function waitForFile(file, budgetMs = 3000) {
  const until = Date.now() + budgetMs
  for (;;) {
    try {
      return await readFile(file, 'utf8')
    } catch {
      if (Date.now() > until) return undefined
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

/**
 * Read a file until it contains `needle`.
 *
 * The publisher writes the launch links first and appends the gateway section
 * only after its loopback self-check finishes, so waiting for the file alone
 * races the second write on a slow runner. Returns the matching snapshot, or
 * `undefined` when the budget runs out.
 */
async function waitForText(file, needle, budgetMs = 5000) {
  const until = Date.now() + budgetMs
  for (;;) {
    try {
      const text = await readFile(file, 'utf8')
      if (text.includes(needle)) return text
    } catch {}
    if (Date.now() > until) return undefined
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const workingConnection = { authenticatedUrl: (base) => `${base}/?token=fake-token` }

test('exports the stable plugin name', () => {
  assert.equal(name, 'lan-link')
})

test('stays silent — and never throws — without its services', async () => {
  await withHarnessHome(async (home) => {
    const ctx = fakeContext()
    try {
      assert.doesNotThrow(() => apply(ctx, { writeFile: true, intervalMs: 20 }))
      assert.equal(await waitForFile(join(home, 'lan-link.txt'), 200), undefined)
    } finally {
      ctx.dispose()
    }
  })
})

test('waits for a bound port before writing', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    const webServer = { port: 0 }
    const ctx = fakeContext({ webServer, connection: workingConnection })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      assert.equal(await waitForFile(file, 200), undefined)
      webServer.port = 19387
      assert.ok((await waitForFile(file)) !== undefined, 'file appears once the port is bound')
    } finally {
      ctx.dispose()
    }
  })
})

test('writes one link per address, 0600, and registers DSH_LAN_LINK once', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    const registered = []
    const shellEnv = { register: (entry) => registered.push(entry) }
    const ctx = fakeContext({ webServer: { port: 19387 }, connection: workingConnection, shellEnv })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      const text = await waitForFile(file)
      assert.ok(text !== undefined, 'file is written')
      assert.match(text, /http:\/\/127\.0\.0\.1:19387\/\?token=fake-token/)
      for (const address of machineLanAddresses()) {
        assert.match(text, new RegExp(`http://${address.replaceAll('.', '\\.')}:19387/\\?token=fake-token`))
      }
      assert.equal((await stat(file)).mode & 0o777, 0o600, 'credential file is owner-only')

      assert.equal(registered.length, 1, 'shellEnv registered exactly once')
      assert.equal(registered[0].name, 'lan-link')
      assert.ok(Object.hasOwn(registered[0].variables, 'DSH_LAN_LINK'))
      const expectedLast = machineLanAddresses().at(-1)
      assert.equal(
        registered[0].resolve().DSH_LAN_LINK,
        expectedLast === undefined
          ? 'http://127.0.0.1:19387/?token=fake-token'
          : `http://${expectedLast}:19387/?token=fake-token`,
      )

      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(registered.length, 1, 'later ticks do not re-register')
    } finally {
      ctx.dispose()
    }
  })
})

test('does not rewrite the file while nothing changes, and rewrites on a port change', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    const webServer = { port: 19387 }
    const ctx = fakeContext({ webServer, connection: workingConnection })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      assert.ok((await waitForFile(file)) !== undefined)
      const before = (await stat(file)).mtimeMs
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal((await stat(file)).mtimeMs, before, 'unchanged state must not touch the file')

      webServer.port = 19388
      const until = Date.now() + 2000
      let text
      for (;;) {
        text = await readFile(file, 'utf8')
        if (text.includes(':19388/') || Date.now() > until) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.match(text, /:19388\/\?token=fake-token/)
    } finally {
      ctx.dispose()
    }
  })
})

test('accepts an absolute fileName outside the harness home', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lan-link-abs-'))
  const file = join(directory, 'nested', 'lan-link.txt')
  const ctx = fakeContext({ webServer: { port: 19387 }, connection: workingConnection })
  try {
    apply(ctx, { writeFile: true, fileName: file, intervalMs: 20 })
    assert.ok((await waitForFile(file)) !== undefined, 'absolute path is honoured')
  } finally {
    ctx.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

test('survives a throwing connection service', async () => {
  await withHarnessHome(async (home) => {
    const ctx = fakeContext({
      webServer: { port: 19387 },
      connection: {
        authenticatedUrl: () => {
          throw new Error('no connection')
        },
      },
    })
    try {
      assert.doesNotThrow(() => apply(ctx, { writeFile: true, intervalMs: 20 }))
      assert.equal(await waitForFile(join(home, 'lan-link.txt'), 200), undefined)
    } finally {
      ctx.dispose()
    }
  })
})

test('gateway: starts on the requested interface, publishes its link first, and serves documents', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    let minted = 0
    const upstream = (await import('node:http')).createServer((req, res) => {
      if (req.url?.startsWith('/?token=')) {
        minted += 1
        res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-test=SESSION; Path=/' })
        res.end()
        return
      }
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><head><title>harness</title></head><body>ok</body></html>')
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = upstream.address().port

    const registered = []
    const ctx = fakeContext({
      webServer: { port: upstreamPort },
      // Mimics the real service: appends the launch token to any authority.
      connection: { authenticatedUrl: (base) => `${base.replace(/\/$/, '')}/?token=fake-token` },
      shellEnv: { register: (entry) => registered.push(entry) },
    })
    try {
      // The production shape: every interface, with the allow list narrowing
      // admission to the range the owner controls (here: this machine only).
      apply(ctx, {
        writeFile: true,
        intervalMs: 20,
        gateway: {
          enabled: true,
          listenHost: '0.0.0.0',
          listenPort: 0,
          allowCidrs: ['127.0.0.0/8'],
          verifySeam: false,
        },
      })

      // The listener is published first and the session exchange settles just
      // after, so wait for the settled line rather than for the section itself.
      const text = await waitForText(file, 'session minted')
      assert.ok(text !== undefined, 'the gateway section is written once its self-check finishes')
      assert.ok(text.includes('# LAN gateway'), 'the gateway section is labelled')
      assert.match(
        text,
        /# gateway status: listening on 0\.0\.0\.0:\d+ -> http:\/\/127\.0\.0\.1:\d+; session minted/,
        'the file reports the gateway self-check',
      )
      assert.ok(text.includes('?token=fake-token'), 'the token links are kept alongside it')
      assert.equal(minted, 1, 'the gateway minted its own session over loopback')

      const gatewayLines = text.split('\n').filter((line) => /^http:\/\/[\d.]+:\d+\/$/.test(line))
      assert.ok(gatewayLines.length > 0, 'at least one tokenless gateway link is published')
      const localGateway = gatewayLines.find((line) => line.startsWith('http://127.0.0.1:'))
      assert.ok(localGateway !== undefined, 'the loopback gateway link is published too')

      const response = await fetch(localGateway)
      const body = await response.text()
      assert.equal(response.status, 200, 'a device needs no token to load the page')
      assert.ok(body.includes('__DSH_TRANSPORT__={ownsHost:true}'), 'the host-claim flag reaches the device')
      assert.ok(body.includes('crypto.randomUUID=function'), 'the polyfill reaches the device')

      const published = gatewayLines.filter((line) => !line.startsWith('http://127.0.0.1:'))
      assert.equal(
        registered[0].resolve().DSH_LAN_LINK,
        published[0] ?? localGateway,
        'DSH_LAN_LINK prefers a device-reachable gateway link',
      )
    } finally {
      ctx.dispose()
      await new Promise((resolve) => {
        upstream.closeAllConnections?.()
        upstream.close(resolve)
      })
    }
  })
})
test('defaults the file to the running profile, never the shared harness home', async () => {
  await withHarnessHome(async (home) => {
    const profileDir = await mkdtemp(join(tmpdir(), 'lan-link-profile-'))
    const ctx = fakeContext({
      webServer: { port: 19387 },
      connection: workingConnection,
      profile: { name: 'web', dir: profileDir },
    })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      const text = await waitForFile(join(profileDir, 'lan-link.txt'))
      assert.ok(text !== undefined, 'the profile owns the file')
      assert.match(text, /# owner: profile web \(pid \d+\)/)
      assert.equal(await waitForFile(join(home, 'lan-link.txt'), 200), undefined, 'two profiles never share one file')
    } finally {
      ctx.dispose()
      await rm(profileDir, { recursive: true, force: true })
    }
  })
})

test('a relative fileName resolves under the profile as well', async () => {
  await withHarnessHome(async (home) => {
    const profileDir = await mkdtemp(join(tmpdir(), 'lan-link-profile-'))
    const ctx = fakeContext({
      webServer: { port: 19387 },
      connection: workingConnection,
      profile: { name: 'web', dir: profileDir },
    })
    try {
      apply(ctx, { writeFile: true, fileName: 'custom-links.txt', intervalMs: 20 })
      assert.ok((await waitForFile(join(profileDir, 'custom-links.txt'))) !== undefined)
      assert.equal(await waitForFile(join(home, 'custom-links.txt'), 200), undefined)
    } finally {
      ctx.dispose()
      await rm(profileDir, { recursive: true, force: true })
    }
  })
})

test("deletes its own file on shutdown, and leaves another process's alone", async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    const ctx = fakeContext({ webServer: { port: 19387 }, connection: workingConnection })
    apply(ctx, { writeFile: true, intervalMs: 20 })
    assert.ok((await waitForFile(file)) !== undefined)
    ctx.dispose()
    const until = Date.now() + 2000
    while (Date.now() < until) {
      if ((await waitForFile(file, 20)) === undefined) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(await waitForFile(file, 100), undefined, 'a dead credential file does not linger')
  })

  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    await (
      await import('node:fs/promises')
    ).writeFile(file, '# owner: profile web (pid 999999)\nhttp://127.0.0.1:1/?token=other\n')
    const ctx = fakeContext({ webServer: { port: 0 } })
    apply(ctx, { writeFile: true, intervalMs: 20 })
    ctx.dispose()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok((await waitForFile(file, 100)) !== undefined, "another process's file is not deleted")
  })
})

test('takes its token from the entry-url event when the connection service has none', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    // DSH 0.2.3+: the Connection service has no URL accessor at all; the token
    // arrives only through the event the web app emits.
    const emit = (service, event, base, entries) => {
      if (event !== 'webserver/entry-url') return
      entries.push({ label: 'dsh web', url: `${String(base).replace(/\/$/, '')}/?token=entry-token` })
    }
    const ctx = fakeContext({ webServer: { port: 19387 }, emit })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      const text = await waitForFile(file)
      assert.ok(text !== undefined, 'the publisher still works without the legacy accessor')
      assert.match(text, /http:\/\/127\.0\.0\.1:19387\/\?token=entry-token/)
      for (const address of machineLanAddresses()) {
        assert.match(text, new RegExp(`http://${address.replaceAll('.', '\\.')}:19387/\\?token=entry-token`))
      }
    } finally {
      ctx.dispose()
    }
  })
})

test('uses a token captured from a passive entry-url listener', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    const listeners = []
    const on = (event, listener) => {
      if (event === 'webserver/entry-url') listeners.push(listener)
    }
    const ctx = fakeContext({ webServer: { port: 19387 }, on })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      assert.equal(await waitForFile(file, 150), undefined, 'nothing to publish before a token exists')
      for (const listener of listeners) {
        listener('http://127.0.0.1:19387/', [{ label: 'dsh web', url: 'http://127.0.0.1:19387/?token=captured' }])
      }
      const text = await waitForFile(file)
      assert.ok(text !== undefined)
      assert.match(text, /\?token=captured/)
    } finally {
      ctx.dispose()
    }
  })
})
test('calls the connection accessor with its receiver', async () => {
  await withHarnessHome(async (home) => {
    const file = join(home, 'lan-link.txt')
    // A method that reads `this`, like the real service: a detached call would
    // throw and be swallowed into "no token".
    const connection = {
      token: 'receiver-token',
      authenticatedUrl(base) {
        return `${base}/?token=${this.token}`
      },
    }
    const ctx = fakeContext({ webServer: { port: 19387 }, connection })
    try {
      apply(ctx, { writeFile: true, intervalMs: 20 })
      const text = await waitForFile(file)
      assert.ok(text !== undefined, 'the publisher still gets a link')
      assert.match(text, /\?token=receiver-token/)
    } finally {
      ctx.dispose()
    }
  })
})
test('writes nothing by default, while still publishing the shell entry point', async () => {
  await withHarnessHome(async (home) => {
    const registered = []
    const ctx = fakeContext({
      webServer: { port: 19387 },
      connection: workingConnection,
      shellEnv: { register: (entry) => registered.push(entry) },
    })
    try {
      apply(ctx, { intervalMs: 20 })
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(await waitForFile(join(home, 'lan-link.txt'), 50), undefined, 'the file is opt-in')
      assert.equal(registered.length, 1, 'DSH_LAN_LINK is still published')
      assert.match(registered[0].resolve().DSH_LAN_LINK, /\?token=fake-token$/)
    } finally {
      ctx.dispose()
    }
  })
})
