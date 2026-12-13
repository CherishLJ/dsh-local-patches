import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readPolicy,
  planBundles,
  writePolicy,
  defaultPolicyPath,
  legacyPolicyPath,
  POLICY_FILENAME,
  LEGACY_POLICY_FILENAME,
} from '../lib/policy.js'

async function dir() {
  return mkdtemp(join(tmpdir(), 'local-patches-policy2-'))
}

test('readPolicy returns empty domains when no file exists', async () => {
  const d = await dir()
  try {
    const p = await readPolicy(d)
    assert.equal(p.present, false)
    assert.equal(p.source, null)
    assert.deepEqual(p.bundles, { enabled: [], disabled: [] })
    assert.deepEqual(p.web, {})
    assert.deepEqual(p.search, {})
    assert.deepEqual(p.compatibility, {})
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('readPolicy normalises all four domains from the new file', async () => {
  const d = await dir()
  try {
    await writeFile(defaultPolicyPath(d), JSON.stringify({
      bundles: { enabled: [' a ', ''], disabled: ['b'] },
      web: { searchProvider: 'modsearch', fetchProvider: 'http', bogus: 'ignored' },
      search: { engine: 'tavily', fetchEngine: '', disabledEngines: ['youcom'] },
      compatibility: { pruneStale: true },
    }), 'utf8')
    const p = await readPolicy(d)
    assert.equal(p.present, true)
    assert.equal(p.source, POLICY_FILENAME)
    assert.deepEqual(p.bundles, { enabled: ['a'], disabled: ['b'] })
    assert.deepEqual(p.web, { searchProvider: 'modsearch', fetchProvider: 'http' })
    assert.equal(p.search.engine, 'tavily')
    // An empty string is meaningful: it means "automatic", not "unset".
    assert.equal(p.search.fetchEngine, '')
    assert.deepEqual(p.search.disabledEngines, ['youcom'])
    assert.equal(p.compatibility.pruneStale, true)
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('readPolicy ignores unknown web keys so a typo is not silently accepted', async () => {
  const d = await dir()
  try {
    await writeFile(defaultPolicyPath(d), JSON.stringify({
      web: { searchprovider: 'modsearch' },
    }), 'utf8')
    const p = await readPolicy(d)
    assert.deepEqual(p.web, {})
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('readPolicy reports malformed JSON without throwing', async () => {
  const d = await dir()
  try {
    await writeFile(defaultPolicyPath(d), '{ nope', 'utf8')
    const p = await readPolicy(d)
    assert.equal(p.present, true)
    assert.match(p.error, /invalid JSON/)
    assert.deepEqual(p.bundles, { enabled: [], disabled: [] })
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('readPolicy falls back to the legacy file when the new one is absent', async () => {
  const d = await dir()
  try {
    await writeFile(legacyPolicyPath(d), JSON.stringify({
      enabled: [], disabled: ['dsh-video-storyboard'],
    }), 'utf8')
    const p = await readPolicy(d)
    assert.equal(p.present, true)
    assert.equal(p.source, LEGACY_POLICY_FILENAME)
    assert.equal(p.legacyIgnored, false)
    assert.deepEqual(p.bundles.disabled, ['dsh-video-storyboard'])
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('readPolicy prefers the new file and flags the ignored legacy one', async () => {
  const d = await dir()
  try {
    await writeFile(legacyPolicyPath(d), JSON.stringify({ enabled: [], disabled: ['old'] }), 'utf8')
    await writeFile(defaultPolicyPath(d), JSON.stringify({
      bundles: { enabled: [], disabled: ['new'] },
    }), 'utf8')
    const p = await readPolicy(d)
    assert.equal(p.source, POLICY_FILENAME)
    assert.equal(p.legacyIgnored, true)
    assert.deepEqual(p.bundles.disabled, ['new'])
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('readPolicy keeps legacy bundles when the new file omits that domain', async () => {
  const d = await dir()
  try {
    await writeFile(legacyPolicyPath(d), JSON.stringify({ enabled: [], disabled: ['legacy-only'] }), 'utf8')
    await writeFile(defaultPolicyPath(d), JSON.stringify({
      web: { searchProvider: 'modsearch' },
    }), 'utf8')
    const p = await readPolicy(d)
    // Migration window: new file adds domains one at a time without losing bundles.
    assert.deepEqual(p.bundles.disabled, ['legacy-only'])
    assert.equal(p.web.searchProvider, 'modsearch')
    assert.equal(p.legacyIgnored, true)
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('planBundles computes additions, removals and conflicts', () => {
  const plan = planBundles({
    current: ['a', 'b'],
    policy: { enabled: ['a', 'c', 'x'], disabled: ['b', 'x'] },
  })
  assert.deepEqual(plan.toAdd, ['c'])
  assert.deepEqual(plan.toRemove, ['b'])
  assert.deepEqual(plan.conflicts, ['x'])
})

test('planBundles is a no-op when current already matches the policy', () => {
  const plan = planBundles({ current: ['a'], policy: { enabled: ['a'], disabled: ['b'] } })
  assert.deepEqual(plan, { toAdd: [], toRemove: [], conflicts: [] })
})

test('writePolicy is idempotent and backs up before overwriting', async () => {
  const d = await dir()
  try {
    const policy = {
      bundles: { enabled: ['a'], disabled: [] },
      web: { searchProvider: 'modsearch' },
      search: { engine: 'tavily' },
      compatibility: { pruneStale: true },
    }
    const first = await writePolicy({ profileDir: d, policy })
    assert.equal(first.state, 'written')

    const second = await writePolicy({ profileDir: d, policy })
    assert.equal(second.state, 'unchanged')

    const third = await writePolicy({
      profileDir: d,
      policy: { ...policy, bundles: { enabled: ['a', 'b'], disabled: [] } },
    })
    assert.equal(third.state, 'written')
    assert.ok(third.backup)
    const saved = JSON.parse(await readFile(defaultPolicyPath(d), 'utf8'))
    assert.deepEqual(saved.bundles.enabled, ['a', 'b'])
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

test('writePolicy dry run leaves the file untouched', async () => {
  const d = await dir()
  try {
    const r = await writePolicy({
      profileDir: d,
      policy: { bundles: { enabled: [], disabled: [] } },
      dryRun: true,
    })
    assert.equal(r.state, 'dry-run')
    await assert.rejects(readFile(defaultPolicyPath(d), 'utf8'))
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})