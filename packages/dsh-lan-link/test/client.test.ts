/**
 * The browser half's artifact contract, its slot seats, and its two
 * dictionaries.
 *
 * Everything asserted here has a silent failure mode: a bundle without the
 * module-table wrapper never loads, a missing slot key leaves the page blank
 * with no error, and a key present in only one language renders an empty label.
 *
 * Run: node --test test/client.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assertClientBundle } from 'dsh-plugin-toolkit/test'
import { en, zh } from '../src/locale.ts'

const bundlePath = fileURLToPath(new URL('../lib/client.js', import.meta.url))

test('the client bundle is the module-table entry the page loads', () => {
  const source = assertClientBundle(bundlePath, 'dsh-lan-link')
  assert.match(source, /["']sidebar\.panellist["']/, 'registers the left-column row')
  assert.match(source, /name:\s*["']main["']/, 'registers the page body')
  assert.ok(
    source.includes('/state`') || source.includes('/state"') || source.includes("/state'"),
    'reads the host status route',
  )
  assert.ok(
    source.includes('/config`') || source.includes('/config"') || source.includes("/config'"),
    'posts the settings route',
  )
})

test('the page stylesheet only reads theme tokens', () => {
  const source = readFileSync(bundlePath, 'utf8')
  assert.ok(source.includes('--dsw-alias-'), 'uses the shell token vocabulary')
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?\b/, 'no literal colours')
  assert.doesNotMatch(source, /\b(rgb|rgba|hsl|hsla)\(/, 'no functional colour literals')
})

test('both dictionaries carry exactly the same keys', () => {
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const [key, value] of Object.entries(zh)) {
    assert.notEqual(value.trim(), '', `zh.${key} is empty`)
    assert.notEqual(en[key]?.trim(), '', `en.${key} is empty`)
  }
})

test('no dictionary value leaves a placeholder unfilled by code', () => {
  // Placeholders must be either filled by `format()` or absent; a stray brace
  // pair is invisible in review and shows up as text on the page.
  for (const [key, value] of [...Object.entries(zh), ...Object.entries(en)]) {
    const placeholders = [...value.matchAll(/\{([a-z][a-z0-9]*)\}/gi)].map((match) => match[1])
    for (const name of placeholders) {
      assert.ok(['value'].includes(name), `${key} references {${name}}, which nothing fills`)
    }
  }
})
