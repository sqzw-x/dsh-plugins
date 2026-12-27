/**
 * Package and bundle contract: display metadata, locale parity, icon, host
 * export shape, and the patch that swaps the stock provider for this one.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assertHostBundle } from 'dsh-plugin-toolkit/test'

const root = new URL('../', import.meta.url)
const read = (path) => readFileSync(fileURLToPath(new URL(path, root)), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('包的运行元数据完整且与当前 DSH 基线兼容', () => {
  assert.equal(pkg.name, 'dsh-parent-reference')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.match(pkg.engines.dsh, />=0\.3\.0-rc\.2 <0\.5\.0-0/)
  assert.equal(pkg.dsh.compatibility.dshReleases['0.3.0-rc.2'], 'compatible')
  assert.equal(pkg.dsh.compatibility.dshReleases['0.4.0-rc.1'], 'compatible')
  assert.equal(pkg.engines.node, '>=22.18')
  assert.ok(pkg.files.includes('lib'))
  assert.ok(pkg.files.includes('locale'))
  assert.ok(pkg.files.includes('README.en.md'))
})

test('bundle 先停用内置 provider，再插入本插件', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /id: file-reference-local\s+disabled: true/u)
  assert.match(patch, /- insert:/u)
  assert.match(patch, /id: parent-reference/u)
  assert.match(patch, /name: 'dsh-parent-reference'/u)
})

test('中英文 locale 的键完全一致并带 meta 标题描述', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))
  assert.deepEqual(Object.keys(zh), Object.keys(en))
  assert.deepEqual(Object.keys(zh.meta), Object.keys(en.meta))
  assert.ok(zh.meta.title && zh.meta.description)
  assert.ok(en.meta.title && en.meta.description)
})

test('图标是自包含的 SVG', () => {
  const icon = read('icon.svg')
  assert.match(icon, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u)
  assert.match(icon, /viewBox="0 0 36 36"/u)
  assert.equal(/<script|<style|<image|foreignObject/u.test(icon), false)
  assert.ok(existsSync(fileURLToPath(new URL('icon.svg', root))))
})

test('host 构建产物导出 apply，能被 loader 装载', async () => {
  const bundle = await assertHostBundle(fileURLToPath(new URL('lib/index.js', root)), {
    name: 'dsh-parent-reference',
  })
  assert.equal(typeof bundle.apply, 'function')
  assert.ok(Array.isArray(bundle.inject))
  assert.ok(bundle.Config)
})
