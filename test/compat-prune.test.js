import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planCompatPrune, pruneCompatibility, defaultCompatPath } from '../lib/compat-prune.js'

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

async function makeProfile(dir, { dependencies = {}, installed = {} } = {}) {
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies }, null, 2), 'utf8')
  for (const [name, version] of Object.entries(installed)) {
    await mkdir(join(dir, 'node_modules', name), { recursive: true })
    await writeFile(join(dir, 'node_modules', name, 'package.json'),
      JSON.stringify({ name, version }), 'utf8')
  }
}

test('keeps an exemption whose installed version matches exactly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, { installed: { 'plugin-a': '1.0.0' } })
    const r = await planCompatPrune({ profileDir: dir, exemptions: { 'plugin-a@1.0.0': ['0.3.0-rc.1'] } })
    assert.deepEqual(r.keep, { 'plugin-a@1.0.0': ['0.3.0-rc.1'] })
    assert.deepEqual(r.remove, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('removes an exemption whose installed version drifted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, { installed: { 'plugin-a': '1.0.1' } })
    const r = await planCompatPrune({ profileDir: dir, exemptions: { 'plugin-a@1.0.0': ['0.3.0-rc.1'] } })
    assert.deepEqual(r.keep, {})
    assert.deepEqual(r.remove, [{ key: 'plugin-a@1.0.0', reason: 'installed version is 1.0.1' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('removes an exemption for a package that is declared but never installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, { dependencies: { 'plugin-b': '2.0.0' } })
    const r = await planCompatPrune({ profileDir: dir, exemptions: { 'plugin-b@2.0.0': ['0.3.0-rc.1'] } })
    assert.deepEqual(r.remove, [{ key: 'plugin-b@2.0.0', reason: 'declared in dependencies but not installed' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('keeps an exemption for a host-shipped bundle found inside the asar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, {})
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const r = await planCompatPrune({
      profileDir: dir,
      exemptions: { '@deepseek-ai/dsh-base@0.3.0-rc.1': ['0.3.0-rc.1'] },
      asarPath,
    })
    assert.deepEqual(r.keep, { '@deepseek-ai/dsh-base@0.3.0-rc.1': ['0.3.0-rc.1'] })
    assert.deepEqual(r.remove, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('removes an exemption for a package that is gone from every location', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, {})
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const r = await planCompatPrune({
      profileDir: dir,
      exemptions: { 'uninstalled-plugin@1.0.0': ['0.3.0-rc.1'] },
      asarPath,
    })
    assert.deepEqual(r.remove, [
      { key: 'uninstalled-plugin@1.0.0', reason: 'not installed and not shipped with the host' },
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('keeps everything and reports unknown when the asar cannot be read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, {})
    const r = await planCompatPrune({ profileDir: dir, exemptions: { 'maybe-host@1.0.0': ['0.3.0-rc.1'] } })
    // No asarPath: host bundles are indistinguishable from uninstalled ones, so keep.
    assert.deepEqual(r.keep, { 'maybe-host@1.0.0': ['0.3.0-rc.1'] })
    assert.deepEqual(r.remove, [])
    assert.deepEqual(r.unknown, ['maybe-host@1.0.0'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pruneCompatibility writes a backup and keeps the survivors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, { installed: { 'keep-me': '1.0.0' } })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, [])
    const path = defaultCompatPath(dir)
    const original = {
      'keep-me@1.0.0': ['0.3.0-rc.1'],
      'gone@2.0.0': ['0.3.0-rc.1'],
    }
    await writeFile(path, JSON.stringify(original, null, 2), 'utf8')

    const r = await pruneCompatibility({ profileDir: dir, asarPath })
    assert.equal(r.state, 'pruned')
    assert.equal(r.removed.length, 1)
    assert.ok(r.backup)
    assert.deepEqual(JSON.parse(await readFile(r.backup, 'utf8')), original)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { 'keep-me@1.0.0': ['0.3.0-rc.1'] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pruneCompatibility is a no-op when nothing is stale', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, { installed: { 'keep-me': '1.0.0' } })
    const path = defaultCompatPath(dir)
    await writeFile(path, JSON.stringify({ 'keep-me@1.0.0': ['0.3.0-rc.1'] }), 'utf8')
    const r = await pruneCompatibility({ profileDir: dir, asarPath: join(dir, 'missing.asar') })
    assert.equal(r.state, 'unchanged')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pruneCompatibility reports a missing file and malformed JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    assert.equal((await pruneCompatibility({ profileDir: dir })).state, 'missing')
    await writeFile(defaultCompatPath(dir), '{ bad', 'utf8')
    const r = await pruneCompatibility({ profileDir: dir })
    assert.equal(r.state, 'error')
    assert.match(r.reason, /invalid JSON/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dry run reports removals without touching the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    await makeProfile(dir, {})
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, [])
    const path = defaultCompatPath(dir)
    const original = JSON.stringify({ 'gone@1.0.0': ['0.3.0-rc.1'] }, null, 2)
    await writeFile(path, original, 'utf8')
    const r = await pruneCompatibility({ profileDir: dir, asarPath, dryRun: true })
    assert.equal(r.state, 'pruned')
    assert.equal(r.backup, undefined)
    assert.equal(await readFile(path, 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})