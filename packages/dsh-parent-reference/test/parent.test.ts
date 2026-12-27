/**
 * Parent-relative completion: pure query resolution, filesystem listing, and
 * integration as the real host `ctx.fileReferences` provider.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { activeAtToken, formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import * as plugin from '../lib/index.js'
import { looksLikeParentQuery, readParentListing, resolveParentQuery, type ParentSearchOptions } from '../lib/index.js'

let base
let grand
let family
let workspace

const options: ParentSearchOptions = {
  maxResults: 50,
  excludedDirectories: ['node_modules', 'dist', '.git'],
}

test.before(async () => {
  base = await mkdtemp(join(tmpdir(), 'dsh-parent-reference-'))
  grand = join(base, 'grand')
  family = join(grand, 'family')
  workspace = join(family, 'workspace')
  await mkdir(join(workspace, 'src'), { recursive: true })
  await writeFile(join(workspace, 'src', 'index.ts'), 'export {}\n')
  await mkdir(join(family, 'sibling'), { recursive: true })
  await writeFile(join(family, 'sibling', 'nested.ts'), 'export {}\n')
  await writeFile(join(family, 'notes.md'), '# notes\n')
  await writeFile(join(family, '.hidden-file'), 'hidden\n')
  await mkdir(join(family, '.hidden-dir'), { recursive: true })
  await mkdir(join(family, 'node_modules'), { recursive: true })
  await mkdir(join(family, 'dist'), { recursive: true })
  if (process.platform !== 'win32') {
    await symlink(join(family, 'sibling'), join(family, 'sibling-link'), 'dir')
  }
})

test.after(async () => {
  await rm(base, { recursive: true, force: true })
})

async function listed(query: string, search: ParentSearchOptions = options) {
  const listing = resolveParentQuery(workspace, query)
  assert.ok(listing, `expected ${JSON.stringify(query)} to be a parent listing`)
  return readParentListing(workspace, listing, search, AbortSignal.timeout(5_000))
}

test('looksLikeParentQuery only claims a standalone .. segment', () => {
  for (const query of ['..', '../', '../sib', '../..', 'src/../..', 'a\\..\\b']) {
    assert.equal(looksLikeParentQuery(query), true, query)
  }
  for (const query of ['', 'foo', '..env', '.config', 'src/', '/abs']) {
    assert.equal(looksLikeParentQuery(query), false, query)
  }
})

test('the shared @ grammar already carries .. queries and their candidates', () => {
  assert.deepEqual(activeAtToken('@../', 4), { prefix: '@../', query: '../', quoted: false })
  assert.deepEqual(activeAtToken('@../si', 6), { prefix: '@../si', query: '../si', quoted: false })
  assert.deepEqual(activeAtToken('@"../two words', 14), {
    prefix: '@"../two words',
    query: '../two words',
    quoted: true,
  })
  assert.equal(formatFileMention({ path: '../sibling', kind: 'directory' }, false), '@../sibling/')
  assert.equal(formatFileMention({ path: '../notes.md', kind: 'file' }, false), '@../notes.md')
})

test('resolveParentQuery handles trailing .. as navigation, not a filter', () => {
  assert.deepEqual(resolveParentQuery(workspace, '..'), {
    directory: '../',
    fragment: '',
    absolute: resolve(family),
  })
  assert.deepEqual(resolveParentQuery(workspace, '../..'), {
    directory: '../../',
    fragment: '',
    absolute: resolve(grand),
  })
  assert.deepEqual(resolveParentQuery(workspace, '../../'), {
    directory: '../../',
    fragment: '',
    absolute: resolve(grand),
  })
  assert.deepEqual(resolveParentQuery(workspace, '../sib'), {
    directory: '../',
    fragment: 'sib',
    absolute: resolve(family),
  })
  assert.deepEqual(resolveParentQuery(workspace, '../sibling/'), {
    directory: '../sibling/',
    fragment: '',
    absolute: resolve(family, 'sibling'),
  })
})

test('resolveParentQuery leaves inside-root, absolute and non-parent queries to the stock provider', () => {
  assert.equal(resolveParentQuery(workspace, 'src/../'), undefined)
  assert.equal(resolveParentQuery(workspace, 'src'), undefined)
  assert.equal(resolveParentQuery(workspace, '..env'), undefined)
  assert.equal(resolveParentQuery(workspace, '/tmp/..'), undefined)
})

test('a bare @.. lists parent entries with directories first and hidden entries omitted', async () => {
  assert.deepEqual(
    (await listed('..')).map((item) => [item.path, item.kind]),
    [
      ['../sibling', 'directory'],
      ['../workspace', 'directory'],
      ['../notes.md', 'file'],
    ],
  )
})

test('parent listings can filter by name and show dotfile matches when asked', async () => {
  const sibling = (await listed('../si')).map((item) => item.path)
  assert.deepEqual(sibling, ['../sibling'], 'symlink directories are not offered')

  const hidden = (await listed('../.hidden')).map((item) => item.path)
  assert.ok(hidden.includes('../.hidden-file'))
  assert.ok(hidden.includes('../.hidden-dir'))
  assert.equal(hidden.includes('../notes.md'), false)
})

test('grandparent and trailing-slash queries list the right directory', async () => {
  const grandparent = (await listed('../../')).map((item) => item.path)
  assert.ok(grandparent.includes('../../family'))
  assert.deepEqual(await listed('../..'), await listed('../../'))

  const sibling = (await listed('../sibling/')).map((item) => item.path)
  assert.deepEqual(sibling, ['../sibling/nested.ts'])
})

test('excluded directory names are neither offered nor entered', async () => {
  const paths = (await listed('..')).map((item) => item.path)
  assert.equal(paths.includes('../node_modules'), false)
  assert.equal(paths.includes('../dist'), false)
  assert.deepEqual(await listed('../node_modules/'), [])
  assert.deepEqual(await listed('../missing/'), [])
})

test('the result limit is honored', async () => {
  const one = await listed('..', { ...options, maxResults: 1 })
  assert.deepEqual(
    one.map((item) => item.path),
    ['../sibling'],
  )
})

test('symlink directories are not followed even when named in the query', async () => {
  if (process.platform === 'win32') return
  assert.deepEqual(await listed('../sibling-link/'), [])
})

test('an aborted lookup stops with the caller reason', async () => {
  const controller = new AbortController()
  controller.abort(new Error('stop looking'))
  const listing = resolveParentQuery(workspace, '..')
  assert.ok(listing)
  await assert.rejects(readParentListing(workspace, listing, options, controller.signal), /stop looking/)
})

class FakeAgents extends Service {
  constructor(ctx) {
    super(ctx, 'agents')
  }

  list() {
    return []
  }

  get() {
    return undefined
  }
}

class FakeWorkingDirectory extends Service {
  constructor(ctx, root) {
    super(ctx, 'workingDirectory')
    this.root = root
  }

  async ensure() {
    return this.root
  }

  get() {
    return this.root
  }

  host() {
    return undefined
  }
}

test('the plugin mounts as the ctx.fileReferences provider and delegates ordinary queries', async () => {
  const ctx = new Context()
  new FakeAgents(ctx)
  new FakeWorkingDirectory(ctx, workspace)
  const fiber = await ctx.plugin(
    {
      name: plugin.name,
      inject: plugin.inject,
      Config: plugin.Config,
      apply: plugin.apply,
    },
    { maxResults: 50, excludedDirectories: options.excludedDirectories },
  )

  const agent = { id: 'agent-test' }
  const signal = AbortSignal.timeout(5_000)
  const parent = await ctx.fileReferences.list(agent, '..', signal)
  assert.ok(parent.some((item) => item.path === '../sibling' && item.kind === 'directory'))
  assert.deepEqual(await ctx.fileReferences.list(agent, '../sibling/', signal), [
    { path: '../sibling/nested.ts', kind: 'file' },
  ])

  const inside = await ctx.fileReferences.list(agent, 'src/', signal)
  assert.deepEqual(inside, [{ path: 'src/index.ts', kind: 'file' }])

  assert.deepEqual(await ctx.fileReferences.list(agent, 'missing/', signal), [])

  await fiber.dispose()
  assert.equal(ctx.get('fileReferences'), undefined)
  await ctx.fiber.dispose()
})
