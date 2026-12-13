import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RETIRED_BUNDLES, readBundles, repairBundles } from '../lib/bundle-guard.js'

async function fixture(bundles, deps = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-bundles-'))
  const pkg = {
    name: 'p',
    private: true,
    dependencies: deps,
    dsh: { profile: { bundles } },
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8')
  return dir
}

test('missing bundles are re-attached and verified', async () => {
  const dir = await fixture(['a', 'b'], { a: '1', b: '1', c: '1', d: '1' })
  try {
    const known = ['a', 'b', 'c', 'd']
    const result = await repairBundles({ profileDir: dir, knownGood: known })
    assert.deepEqual(result.missing, ['c', 'd'])
    assert.deepEqual(result.restored, ['c', 'd'])
    assert.deepEqual(await readBundles(dir), ['a', 'b', 'c', 'd'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bundles the host added on its own are never removed', async () => {
  const dir = await fixture(['a', 'b', 'host-added'])
  try {
    const result = await repairBundles({ profileDir: dir, knownGood: ['a', 'b'] })
    assert.deepEqual(result.missing, [])
    assert.deepEqual(await readBundles(dir), ['a', 'b', 'host-added'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dry run reports without writing', async () => {
  // deps must list b too: repairBundles only restores entries it can resolve.
  const dir = await fixture(['a'], { a: '1', b: '1' })
  try {
    const before = await readFile(join(dir, 'package.json'), 'utf8')
    const result = await repairBundles({ profileDir: dir, knownGood: ['a', 'b'], dryRun: true })
    assert.deepEqual(result.missing, ['b'])
    assert.equal(await readFile(join(dir, 'package.json'), 'utf8'), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('last-good file is used when knownGood is omitted', async () => {
  const dir = await fixture(['a'], { a: '1', b: '1' })
  try {
    const lg = join(dir, 'last-good.json')
    await writeFile(lg, JSON.stringify(['a', 'b']), 'utf8')
    const result = await repairBundles({ profileDir: dir, lastGoodPath: lg })
    assert.deepEqual(result.missing, ['b'])
    assert.deepEqual(await readBundles(dir), ['a', 'b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('repeated repairs never duplicate entries', async () => {
  const dir = await fixture(['a', 'b'], { a: '1', b: '1', c: '1', d: '1' })
  try {
    const known = ['a', 'b', 'c', 'd']
    await repairBundles({ profileDir: dir, knownGood: known })
    await repairBundles({ profileDir: dir, knownGood: known })
    const third = await repairBundles({ profileDir: dir, knownGood: known })
    assert.deepEqual(third.missing, [])
    assert.deepEqual(await readBundles(dir), ['a', 'b', 'c', 'd'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('malformed entries such as a stray "@" are removed from package.json', async () => {
  const dir = await fixture(['a', '@', 'b'])
  try {
    const result = await repairBundles({ profileDir: dir, knownGood: ['a', 'b', '@'] })
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.removedInvalid, ['@'])
    assert.deepEqual(await readBundles(dir), ['a', 'b'])
    const raw = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(raw.dsh.profile.bundles, ['a', 'b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dry run reports malformed entries without rewriting them', async () => {
  const dir = await fixture(['a', '@', 'b'])
  try {
    const before = await readFile(join(dir, 'package.json'), 'utf8')
    const result = await repairBundles({ profileDir: dir, knownGood: ['a', 'b'], dryRun: true })
    assert.deepEqual(result.removedInvalid, ['@'])
    assert.equal(await readFile(join(dir, 'package.json'), 'utf8'), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('DSH-retired bundles are cleaned and never re-attached', async () => {
  const retired = '@deepseek-ai/dsh-personalized-recommendations'
  assert.ok(RETIRED_BUNDLES.has(retired))
  const dir = await fixture(['a', retired], { a: '1' })
  try {
    const result = await repairBundles({ profileDir: dir, knownGood: ['a', retired] })
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.removedInvalid, [retired])
    const raw = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(raw.dsh.profile.bundles, ['a'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
