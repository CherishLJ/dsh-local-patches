import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyCompatibility, mergeCompatibility } from '../scripts/manage-compat.mjs'

const manifest = {
  runtime: '0.3.0-rc.1',
  exemptions: {
    'plugin-a@1.0.0': ['0.3.0-rc.1'],
    'plugin-b@2.0.0': ['0.3.0-rc.1'],
  },
}

test('compat grants merge idempotently and preserve unrelated records', () => {
  const before = { 'other@1.0.0': ['0.2.2-rc.5'], 'plugin-a@1.0.0': ['0.2.2-rc.5'] }
  const once = mergeCompatibility(before, manifest)
  const twice = mergeCompatibility(once, manifest)
  assert.deepEqual(twice, once)
  assert.deepEqual(twice['plugin-a@1.0.0'], ['0.2.2-rc.5', '0.3.0-rc.1'])
  assert.deepEqual(twice['other@1.0.0'], ['0.2.2-rc.5'])
})

test('compat revoke removes only the manifest runtimes', () => {
  const before = {
    'plugin-a@1.0.0': ['0.2.2-rc.5', '0.3.0-rc.1'],
    'plugin-b@2.0.0': ['0.3.0-rc.1'],
  }
  assert.deepEqual(mergeCompatibility(before, manifest, { revoke: true }), {
    'plugin-a@1.0.0': ['0.2.2-rc.5'],
  })
})

test('applyCompatibility writes the official profile-local file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-compat-'))
  try {
    const manifestPath = join(dir, 'manifest.json')
    await writeFile(manifestPath, JSON.stringify(manifest), 'utf8')
    const result = await applyCompatibility({ profileDir: dir, manifestPath })
    assert.equal(result.changed, true)
    const saved = JSON.parse(await readFile(join(dir, 'compatibility.json'), 'utf8'))
    assert.deepEqual(saved, result.after)
    const second = await applyCompatibility({ profileDir: dir, manifestPath })
    assert.equal(second.changed, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
