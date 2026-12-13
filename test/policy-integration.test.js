import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPolicy, writePolicy, defaultPolicyPath, legacyPolicyPath } from '../lib/policy.js'
import { repairBundles, readBundles } from '../lib/bundle-guard.js'

async function makeProfile(dir, { dependencies = {}, installed = [], bundles = [] } = {}) {
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    dependencies,
    dsh: { profile: { bundles } },
  }, null, 2), 'utf8')
  for (const name of installed) {
    await mkdir(join(dir, 'node_modules', name), { recursive: true })
    await writeFile(join(dir, 'node_modules', name, 'package.json'),
      JSON.stringify({ name, version: '1.0.0' }), 'utf8')
  }
}

async function writeFakeAsar(path, names, baseDir = 'dsh') {
  const root = { files: {} }
  let node = root
  for (const segment of [...baseDir.split('/'), 'node_modules']) {
    node.files[segment] = { files: {} }
    node = node.files[segment]
  }
  for (const name of names) {
    const parts = name.split('/')
    let cursor = node
    for (let i = 0; i < parts.length; i++) {
      const isLeaf = i === parts.length - 1
      if (!cursor.files[parts[i]]) cursor.files[parts[i]] = isLeaf ? { offset: '0', size: 1 } : { files: {} }
      cursor = cursor.files[parts[i]]
    }
  }
  const json = Buffer.from(JSON.stringify(root), 'utf8')
  const header = Buffer.alloc(16)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(json.length + 4, 4)
  header.writeUInt32LE(json.length + 8, 8)
  header.writeUInt32LE(json.length, 12)
  await writeFile(path, Buffer.concat([header, json]))
}

test('bundle-guard reads the unified policy file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-unified-'))
  try {
    await makeProfile(dir, {
      dependencies: { 'installed-plugin': '1.0.0' },
      installed: ['installed-plugin'],
      bundles: [],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['installed-plugin']), 'utf8')

    // The unified file says "never turn this one on".
    await writePolicy({
      profileDir: dir,
      policy: { bundles: { enabled: [], disabled: ['installed-plugin'] } },
    })

    const r = await repairBundles({ profileDir: dir, lastGoodPath: lastGood, asarPath })
    assert.equal(r.policyPresent, true)
    assert.deepEqual(r.missing, [])
    assert.deepEqual(await readBundles(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bundle-guard still honours the legacy bundle-policy.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-unified-'))
  try {
    await makeProfile(dir, {
      dependencies: { 'installed-plugin': '1.0.0' },
      installed: ['installed-plugin'],
      bundles: [],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['installed-plugin']), 'utf8')
    // Old format: enabled/disabled at the top level.
    await writeFile(legacyPolicyPath(dir), JSON.stringify({
      enabled: [], disabled: ['installed-plugin'],
    }), 'utf8')

    const r = await repairBundles({ profileDir: dir, lastGoodPath: lastGood, asarPath })
    assert.equal(r.policyPresent, true)
    assert.deepEqual(r.missing, [])
    assert.deepEqual(await readBundles(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bundle-guard adds a policy-enabled bundle that no snapshot ever had', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-unified-'))
  try {
    await makeProfile(dir, {
      dependencies: { wanted: '1.0.0' },
      installed: ['wanted'],
      bundles: [],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    await writePolicy({
      profileDir: dir,
      policy: { bundles: { enabled: ['wanted'], disabled: [] } },
    })

    const r = await repairBundles({ profileDir: dir, asarPath })
    assert.deepEqual(r.policyAdded, ['wanted'])
    assert.deepEqual(await readBundles(dir), ['wanted'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the unified file wins over the legacy one and says so', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-unified-'))
  try {
    await writeFile(legacyPolicyPath(dir), JSON.stringify({ enabled: [], disabled: ['old'] }), 'utf8')
    await writePolicy({
      profileDir: dir,
      policy: { bundles: { enabled: [], disabled: ['new'] } },
    })
    const p = await readPolicy(dir)
    assert.equal(p.legacyIgnored, true)
    assert.deepEqual(p.bundles.disabled, ['new'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})