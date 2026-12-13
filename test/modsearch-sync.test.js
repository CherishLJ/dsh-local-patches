import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  planModsearchSync,
  syncModsearchConfig,
  readModsearchConfig,
  MANAGED_TOP_KEYS,
} from '../lib/modsearch-sync.js'

const KEYS = 'tvly-secret-key-one,tvly-secret-key-two'
const BASE = {
  engines: {
    firecrawl: { apiKey: 'fc-abc' },
    tavily: { apiKey: KEYS },
    keenable: { apiKey: 'keen-xyz' },
    youcom: {},
  },
  engine: '',
  fetchEngine: 'antigravity-cli',
}

test('planModsearchSync rewrites only the engine keys', () => {
  const plan = planModsearchSync(BASE, { engine: 'tavily', fetchEngine: '' })
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.changes, [
    { path: 'engine', from: '', to: 'tavily' },
    { path: 'fetchEngine', from: 'antigravity-cli', to: '' },
  ])
  assert.equal(plan.next.engine, 'tavily')
  assert.equal(plan.next.fetchEngine, '')
})

test('planModsearchSync never touches apiKey or other engine fields', () => {
  const plan = planModsearchSync(BASE, {
    engine: 'tavily',
    fetchEngine: '',
    disabledEngines: ['youcom'],
  })
  // The whole point: keys survive byte for byte.
  assert.equal(plan.next.engines.tavily.apiKey, KEYS)
  assert.equal(plan.next.engines.firecrawl.apiKey, 'fc-abc')
  assert.equal(plan.next.engines.keenable.apiKey, 'keen-xyz')
  assert.equal(plan.next.engines.youcom.enabled, false)
})

test('planModsearchSync does not mutate its input', () => {
  const input = JSON.parse(JSON.stringify(BASE))
  planModsearchSync(input, { engine: 'tavily' })
  assert.equal(input.engine, '')
})

test('planModsearchSync is a no-op when values already match', () => {
  const plan = planModsearchSync(BASE, { engine: '', fetchEngine: 'antigravity-cli' })
  assert.equal(plan.changed, false)
  assert.deepEqual(plan.changes, [])
})

test('planModsearchSync creates the engines entry when disabling an unknown engine', () => {
  const plan = planModsearchSync({ engines: {} }, { disabledEngines: ['exa'] })
  assert.deepEqual(plan.changes, [{ path: 'engines.exa.enabled', from: undefined, to: false }])
  assert.equal(plan.next.engines.exa.enabled, false)
})

test('MANAGED_TOP_KEYS is exactly engine and fetchEngine', () => {
  assert.deepEqual([...MANAGED_TOP_KEYS].sort(), ['engine', 'fetchEngine'])
})

test('syncModsearchConfig writes atomically, preserves keys and backs up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-modsearch-'))
  try {
    const path = join(dir, 'config.json')
    await writeFile(path, JSON.stringify(BASE, null, 2), 'utf8')
    await chmod(path, 0o600)

    const r = await syncModsearchConfig({
      configPath: path,
      desired: { engine: 'tavily', fetchEngine: '', disabledEngines: ['youcom'] },
    })
    assert.equal(r.state, 'changed')
    assert.ok(r.backup)

    const after = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(after.engine, 'tavily')
    assert.equal(after.fetchEngine, '')
    assert.equal(after.engines.tavily.apiKey, KEYS)
    assert.equal(after.engines.youcom.enabled, false)

    // The backup is the pre-change content, byte-identical.
    const backup = JSON.parse(await readFile(r.backup, 'utf8'))
    assert.deepEqual(backup, BASE)

    // Permissions stay tight on POSIX. Windows has no POSIX mode bits --
    // chmod there only toggles the read-only flag -- so this assertion is
    // skipped rather than asserted against a value the OS cannot represent.
    if (process.platform !== 'win32') {
      const info = await stat(path)
      assert.equal(info.mode & 0o777, 0o600)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncModsearchConfig reports unchanged on a second run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-modsearch-'))
  try {
    const path = join(dir, 'config.json')
    await writeFile(path, JSON.stringify(BASE, null, 2), 'utf8')
    const desired = { engine: 'tavily', fetchEngine: '', disabledEngines: ['youcom'] }
    assert.equal((await syncModsearchConfig({ configPath: path, desired })).state, 'changed')
    assert.equal((await syncModsearchConfig({ configPath: path, desired })).state, 'unchanged')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncModsearchConfig dry run leaves the file untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-modsearch-'))
  try {
    const path = join(dir, 'config.json')
    const original = JSON.stringify(BASE, null, 2)
    await writeFile(path, original, 'utf8')
    const r = await syncModsearchConfig({ configPath: path, desired: { engine: 'tavily' }, dryRun: true })
    assert.equal(r.state, 'changed')
    assert.equal(r.backup, undefined)
    assert.equal(await readFile(path, 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncModsearchConfig reports a missing file and unreadable JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-modsearch-'))
  try {
    assert.equal((await syncModsearchConfig({ configPath: join(dir, 'nope.json'), desired: {} })).state, 'missing')
    const bad = join(dir, 'bad.json')
    await writeFile(bad, '{ nope', 'utf8')
    const r = await syncModsearchConfig({ configPath: bad, desired: { engine: 'tavily' } })
    assert.equal(r.state, 'error')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readModsearchConfig rejects arrays and scalars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-modsearch-'))
  try {
    const p1 = join(dir, 'a.json')
    await writeFile(p1, '[1,2]', 'utf8')
    assert.equal(await readModsearchConfig(p1), undefined)
    const p2 = join(dir, 'b.json')
    await writeFile(p2, '"str"', 'utf8')
    assert.equal(await readModsearchConfig(p2), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})