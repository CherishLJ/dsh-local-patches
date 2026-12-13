import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPolicy, planPolicy, writePolicy, defaultPolicyPath } from '../lib/bundle-policy.js'
import { repairBundles, readBundles } from '../lib/bundle-guard.js'

async function makeProfile(dir, { dependencies = {}, installed = [], bundles = [] } = {}) {
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    dependencies,
    dsh: { profile: { bundles } },
  }, null, 2), 'utf8')
  for (const name of installed) {
    await mkdir(join(dir, 'node_modules', name), { recursive: true })
    await writeFile(join(dir, 'node_modules', name, 'package.json'), '{"name":"' + name + '"}', 'utf8')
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

test('readPolicy returns an empty policy when the file is absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    const policy = await readPolicy(join(dir, 'absent.json'))
    assert.deepEqual(policy, { enabled: [], disabled: [], present: false })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readPolicy reports malformed JSON instead of throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    const file = join(dir, 'bundle-policy.json')
    await writeFile(file, '{ not json', 'utf8')
    const policy = await readPolicy(file)
    assert.equal(policy.present, true)
    assert.deepEqual(policy.enabled, [])
    assert.deepEqual(policy.disabled, [])
    assert.match(policy.error, /invalid JSON/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('planPolicy computes additions, removals and reports conflicts', () => {
  const plan = planPolicy({
    current: ['a', 'b'],
    policy: { enabled: ['a', 'c', 'x'], disabled: ['b', 'x'] },
  })
  // c is wanted and absent; x is in both lists so disabled wins and is reported.
  assert.deepEqual(plan.toAdd, ['c'])
  assert.deepEqual(plan.toRemove, ['b'])
  assert.deepEqual(plan.conflicts, ['x'])
})

test('writePolicy is idempotent and backs up an existing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    const file = join(dir, 'bundle-policy.json')
    const first = await writePolicy({ policyPath: file, policy: { enabled: ['a'], disabled: [] } })
    assert.equal(first.state, 'written')
    const second = await writePolicy({ policyPath: file, policy: { enabled: ['a'], disabled: [] } })
    assert.equal(second.state, 'unchanged')

    const third = await writePolicy({ policyPath: file, policy: { enabled: ['a', 'b'], disabled: [] } })
    assert.equal(third.state, 'written')
    assert.ok(third.backup)
    assert.match(await readFile(third.backup, 'utf8'), /"a"/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a policy-disabled bundle is never restored from the snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    // installed-plugin is installed and resolvable, but the user declared it off.
    await makeProfile(dir, {
      dependencies: { 'installed-plugin': '1.0.0' },
      installed: ['installed-plugin'],
      bundles: [],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['installed-plugin']), 'utf8')
    const policyPath = defaultPolicyPath(dir)
    await writePolicy({ policyPath, policy: { enabled: [], disabled: ['installed-plugin'] } })

    const result = await repairBundles({ profileDir: dir, lastGoodPath: lastGood, asarPath })
    assert.deepEqual(result.missing, [])
    assert.deepEqual(await readBundles(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a policy-disabled bundle already in the list is removed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    await makeProfile(dir, {
      dependencies: { keep: '1.0.0', drop: '1.0.0' },
      installed: ['keep', 'drop'],
      bundles: ['keep', 'drop'],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const policyPath = defaultPolicyPath(dir)
    await writePolicy({ policyPath, policy: { enabled: [], disabled: ['drop'] } })

    const result = await repairBundles({ profileDir: dir, asarPath })
    assert.deepEqual(result.policyRemoved, ['drop'])
    assert.deepEqual(await readBundles(dir), ['keep'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a policy-enabled bundle is added even when the snapshot never had it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    await makeProfile(dir, {
      dependencies: { wanted: '1.0.0' },
      installed: ['wanted'],
      bundles: [],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const policyPath = defaultPolicyPath(dir)
    await writePolicy({ policyPath, policy: { enabled: ['wanted'], disabled: [] } })

    const result = await repairBundles({ profileDir: dir, asarPath })
    assert.deepEqual(result.policyAdded, ['wanted'])
    assert.deepEqual(await readBundles(dir), ['wanted'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a policy-enabled bundle that cannot be resolved is skipped, not forced in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    await makeProfile(dir, { dependencies: {}, installed: [], bundles: [] })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const policyPath = defaultPolicyPath(dir)
    await writePolicy({ policyPath, policy: { enabled: ['never-installed'], disabled: [] } })

    const result = await repairBundles({ profileDir: dir, asarPath })
    assert.deepEqual(result.policyAdded, [])
    assert.ok(result.skippedUnresolvable.includes('never-installed'))
    assert.deepEqual(await readBundles(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the policy survives where the plugin itself does not', async () => {
  // The policy lives in the profile root, so a plugin reinstall cannot remove it.
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-policy-'))
  try {
    const policyPath = defaultPolicyPath(dir)
    assert.equal(policyPath, join(dir, 'bundle-policy.json'))
    await writePolicy({ policyPath, policy: { enabled: ['a'], disabled: ['b'] } })
    assert.deepEqual(await readPolicy(policyPath), { enabled: ['a'], disabled: ['b'], present: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})