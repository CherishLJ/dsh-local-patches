import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planProviderFix, locateWebRow, syncWebProviders, DESIRED_PROVIDERS } from '../lib/web-providers.js'

const PROFILE = `- id: web-search-auto
  disabled: false
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: deepseek-official
    fetchProvider: modsearch
- id: web-search-deepseek
  name: "@deepseek-ai/dsh-web-search-deepseek"
  config:
    apiKeyEnv: WORKBUDDY_SEARCH_BRIDGE_KEY
`

test('planProviderFix rewrites only the two provider keys', () => {
  const plan = planProviderFix(PROFILE)
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.changes, [
    { key: 'searchProvider', from: 'deepseek-official', to: 'modsearch' },
    { key: 'fetchProvider', from: 'modsearch', to: 'http' },
  ])

  // Line count and every other line must be byte-identical.
  const before = PROFILE.split('\n')
  const after = plan.text.split('\n')
  assert.equal(after.length, before.length)
  const diff = before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null)
  assert.deepEqual(diff, [5, 6])

  // Neighbouring rows keep their own providers untouched.
  assert.match(plan.text, /- id: web-search-deepseek\n {2}name: "@deepseek-ai\/dsh-web-search-deepseek"/)
})

test('planProviderFix is idempotent once the file matches the desired state', () => {
  const once = planProviderFix(PROFILE)
  const twice = planProviderFix(once.text)
  assert.equal(twice.changed, false)
  assert.deepEqual(twice.changes, [])
  assert.equal(twice.text, once.text)
})

test('planProviderFix appends a missing key inside the config block', () => {
  const partial = `- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    fetchProvider: http
- id: next
  config:
    a: 1
`
  const plan = planProviderFix(partial)
  assert.deepEqual(plan.changes, [{ key: 'searchProvider', from: null, to: 'modsearch' }])
  assert.match(plan.text, /config:\n {4}fetchProvider: http\n {4}searchProvider: modsearch\n- id: next/)
  // The following row must not absorb the new key.
  assert.match(plan.text, /- id: next\n {2}config:\n {4}a: 1/)
})

test('planProviderFix strips quotes and trailing comments when comparing', () => {
  const commented = `- id: web
  config:
    searchProvider: "deepseek-official"  # 2026-10-29 WorkBuddy bridge
    fetchProvider: modsearch
`
  const plan = planProviderFix(commented)
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.changes.map((c) => c.key), ['searchProvider', 'fetchProvider'])
  assert.match(plan.text, /searchProvider: modsearch/)
})

test('planProviderFix reports a missing web row instead of guessing', () => {
  const plan = planProviderFix('- id: other\n  config:\n    x: 1\n')
  assert.equal(plan.changed, false)
  assert.equal(plan.reason, 'no-web-row')
  assert.deepEqual(plan.changes, [])
})

test('locateWebRow finds the row and bounds its config block', () => {
  const lines = PROFILE.split('\n')
  const located = locateWebRow(lines)
  assert.ok(located)
  assert.equal(lines[located.rowStart], '- id: web')
  assert.equal(lines[located.configStart].trim(), 'config:')
  // configEnd points at the next row, not into it.
  assert.equal(lines[located.configEnd], '- id: web-search-deepseek')
})

test('locateWebRow ignores rows whose id merely starts with "web"', () => {
  const lines = ['- id: web-search-auto', '  config:', '    a: 1', '- id: web', '  config:', '    b: 2']
  const located = locateWebRow(lines)
  assert.ok(located)
  assert.equal(located.rowStart, 3)
})

test('syncWebProviders writes once, backs up, then reports unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-web-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    await writeFile(file, PROFILE, 'utf8')

    const first = await syncWebProviders({ profileDir: dir })
    assert.equal(first.state, 'changed')
    assert.ok(first.backup)
    assert.equal(await readFile(first.backup, 'utf8'), PROFILE)

    const written = await readFile(file, 'utf8')
    assert.match(written, /searchProvider: modsearch/)
    assert.match(written, /fetchProvider: http/)

    const second = await syncWebProviders({ profileDir: dir })
    assert.equal(second.state, 'unchanged')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncWebProviders dry run reports without touching the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-web-'))
  try {
    const file = join(dir, 'cordis.patch.yml')
    await writeFile(file, PROFILE, 'utf8')
    const result = await syncWebProviders({ profileDir: dir, dryRun: true })
    assert.equal(result.state, 'changed')
    assert.equal(result.backup, undefined)
    assert.equal(await readFile(file, 'utf8'), PROFILE)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncWebProviders reports missing when the profile has no patch file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-web-'))
  try {
    const result = await syncWebProviders({ profileDir: dir })
    assert.equal(result.state, 'missing')
    assert.equal(result.reason, 'no-patch-file')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DESIRED_PROVIDERS keeps search on modsearch and fetch local', () => {
  assert.equal(DESIRED_PROVIDERS.searchProvider, 'modsearch')
  assert.equal(DESIRED_PROVIDERS.fetchProvider, 'http')
})