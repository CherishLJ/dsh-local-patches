import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAsarHeader, hasPackagedModule } from '../lib/asar-catalog.js'
import {
  isResolvableBundle,
  partitionResolvable,
  readDependencyNames,
  locateAppAsar,
} from '../lib/bundle-resolvable.js'
import { repairBundles } from '../lib/bundle-guard.js'

/** Build a minimal but valid asar archive holding the given module names. */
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

test('readAsarHeader parses a synthetic archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-asar-'))
  try {
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base', 'dsh-web-app'])
    const header = await readAsarHeader(asarPath)
    assert.ok(header)
    assert.equal(hasPackagedModule(header, 'dsh', '@deepseek-ai/dsh-base'), true)
    assert.equal(hasPackagedModule(header, 'dsh', 'dsh-web-app'), true)
    assert.equal(hasPackagedModule(header, 'dsh', 'dsh-notify-me'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readAsarHeader returns undefined for a missing or malformed file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-asar-'))
  try {
    assert.equal(await readAsarHeader(join(dir, 'absent.asar')), undefined)
    const junk = join(dir, 'junk.asar')
    await writeFile(junk, 'not an asar', 'utf8')
    assert.equal(await readAsarHeader(junk), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('isResolvableBundle accepts dependencies, installed modules and host bundles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-resolve-'))
  try {
    await makeProfile(dir, { dependencies: { '@liustack/modsearch': '1.0.0' }, installed: ['dshmarket'] })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const header = await readAsarHeader(asarPath)

    assert.equal(await isResolvableBundle({ name: '@liustack/modsearch', profileDir: dir, asarHeader: header }), true)
    assert.equal(await isResolvableBundle({ name: 'dshmarket', profileDir: dir, asarHeader: header }), true)
    assert.equal(await isResolvableBundle({ name: '@deepseek-ai/dsh-base', profileDir: dir, asarHeader: header }), true)
    // The whole point: an uninstalled plugin that is in neither place.
    assert.equal(await isResolvableBundle({ name: 'dsh-notify-me', profileDir: dir, asarHeader: header }), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('partitionResolvable separates host bundles from genuinely missing ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-resolve-'))
  try {
    await makeProfile(dir, { dependencies: { dsbot: '1.0.0' }, installed: [] })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    const result = await partitionResolvable({
      names: ['dsbot', '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-notify-me'],
      profileDir: dir,
      asarPath,
    })
    assert.deepEqual(result.resolvable, ['dsbot', '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    assert.deepEqual(result.unresolvable, ['dsh-notify-me'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readDependencyNames tolerates a missing or shapeless manifest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-resolve-'))
  try {
    assert.equal((await readDependencyNames(join(dir, 'nope.json'))).size, 0)
    const odd = join(dir, 'odd.json')
    await writeFile(odd, JSON.stringify({ dependencies: ['a', 'b'] }), 'utf8')
    assert.equal((await readDependencyNames(odd)).size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('locateAppAsar prefers an explicit resources dir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-resolve-'))
  try {
    await writeFile(join(dir, 'app.asar'), 'x', 'utf8')
    assert.equal(locateAppAsar({ resourcesDir: dir }), join(dir, 'app.asar'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repairBundles never restores a snapshot entry that cannot be resolved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-guard-'))
  try {
    await makeProfile(dir, { dependencies: { 'keep-me': '1.0.0' }, installed: ['keep-me'], bundles: ['keep-me'] })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const lastGood = join(dir, 'last-good.json')
    // The snapshot still lists an uninstalled plugin — the dsh-notify-me shape.
    await writeFile(lastGood, JSON.stringify(['keep-me', 'uninstalled-plugin']), 'utf8')

    const result = await repairBundles({ profileDir: dir, lastGoodPath: lastGood, asarPath })
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.restored, [])
    assert.deepEqual(result.skippedUnresolvable, ['uninstalled-plugin'])

    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, ['keep-me'])

    // The rewritten snapshot must not carry the orphan forward.
    const snapshot = JSON.parse(await readFile(lastGood, 'utf8'))
    assert.deepEqual(snapshot, ['keep-me'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repairBundles prunes an orphan already sitting in the bundle list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-guard-'))
  try {
    await makeProfile(dir, {
      dependencies: { 'keep-me': '1.0.0' },
      installed: ['keep-me'],
      bundles: ['keep-me', 'uninstalled-plugin'],
    })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['keep-me', 'uninstalled-plugin']), 'utf8')

    const result = await repairBundles({ profileDir: dir, lastGoodPath: lastGood, asarPath })
    assert.deepEqual(result.prunedAway, ['uninstalled-plugin'])

    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, ['keep-me'])
    assert.deepEqual(JSON.parse(await readFile(lastGood, 'utf8')), ['keep-me'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repairBundles still restores a resolvable entry the host dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-guard-'))
  try {
    await makeProfile(dir, { dependencies: { 'keep-me': '1.0.0' }, installed: ['keep-me'], bundles: [] })
    const asarPath = join(dir, 'app.asar')
    await writeFakeAsar(asarPath, ['@deepseek-ai/dsh-base'])
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['keep-me', '@deepseek-ai/dsh-base']), 'utf8')

    const result = await repairBundles({ profileDir: dir, lastGoodPath: lastGood, asarPath })
    assert.deepEqual(result.restored, ['keep-me', '@deepseek-ai/dsh-base'])

    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, ['keep-me', '@deepseek-ai/dsh-base'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repairBundles keeps every entry when the asar cannot be read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-guard-'))
  try {
    // No asarPath at all: host bundles are indistinguishable, so nothing is pruned.
    await makeProfile(dir, {
      dependencies: { 'keep-me': '1.0.0' },
      installed: ['keep-me'],
      bundles: ['keep-me', 'possibly-host-bundle'],
    })
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['keep-me', 'possibly-host-bundle']), 'utf8')

    const result = await repairBundles({ profileDir: dir, lastGoodPath: lastGood })
    assert.deepEqual(result.prunedAway, [])

    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, ['keep-me', 'possibly-host-bundle'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})