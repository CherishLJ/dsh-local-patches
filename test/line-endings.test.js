import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeLineEndings } from '../lib/line-endings.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-lf-'))
  await mkdir(join(dir, 'bridge'), { recursive: true })
  await mkdir(join(dir, 'nested'), { recursive: true })
  return dir
}

test('CRLF text files are converted to LF', async () => {
  const dir = await fixture()
  try {
    const target = join(dir, 'bridge', 'workbuddy-bridge.mjs')
    await writeFile(target, 'const a = 1\r\nconst b = 2\r\n', 'utf8')
    const result = await normalizeLineEndings(dir)
    assert.equal(result.converted.length, 1)
    assert.equal(await readFile(target, 'utf8'), 'const a = 1\nconst b = 2\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('already-LF files are left untouched', async () => {
  const dir = await fixture()
  try {
    const target = join(dir, 'bridge', 'workbuddy-bridge.mjs')
    const original = 'const a = 1\nconst b = 2\n'
    await writeFile(target, original, 'utf8')
    const result = await normalizeLineEndings(dir)
    assert.equal(result.converted.length, 0)
    assert.equal(await readFile(target, 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('binary files are skipped', async () => {
  const dir = await fixture()
  try {
    const target = join(dir, 'data.json')
    await writeFile(target, Buffer.from([0x00, 0x01, 0x02, 0x0d, 0x0a, 0x00]))
    const result = await normalizeLineEndings(dir)
    assert.equal(result.converted.length, 0)
    assert.equal(result.skipped >= 1, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unknown extensions are not rewritten', async () => {
  const dir = await fixture()
  try {
    const target = join(dir, 'thing.bin')
    await writeFile(target, 'a\r\nb\r\n', 'utf8')
    const result = await normalizeLineEndings(dir)
    assert.equal(result.converted.length, 0)
    assert.equal(await readFile(target, 'utf8'), 'a\r\nb\r\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('dry run reports the files without writing them', async () => {
  const dir = await fixture()
  try {
    const target = join(dir, 'bridge', 'workbuddy-bridge.mjs')
    const original = 'const a = 1\r\nconst b = 2\r\n'
    await writeFile(target, original, 'utf8')
    const result = await normalizeLineEndings(dir, { dryRun: true })
    assert.equal(result.converted.length, 1)
    assert.equal(await readFile(target, 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
