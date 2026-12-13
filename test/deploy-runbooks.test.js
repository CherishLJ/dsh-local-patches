import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployRunbooks, listRunbooks, DOCS_TARGET_REL } from '../lib/deploy-runbooks.js'

async function makePlugin(dir, files) {
  await mkdir(join(dir, 'docs'), { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, 'docs', name), text, 'utf8')
  }
}

test('listRunbooks returns only dsh-*.md files, sorted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    await makePlugin(dir, {
      'dsh-b.md': 'b',
      'dsh-a.md': 'a',
      'DETAIL.md': 'not a runbook',
      'notes.txt': 'not markdown',
      'dsh-c.txt': 'wrong extension',
    })
    assert.deepEqual(await listRunbooks(dir), ['dsh-a.md', 'dsh-b.md'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listRunbooks returns empty when the docs directory is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    assert.deepEqual(await listRunbooks(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deployRunbooks installs into the user runbook directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    const pluginRoot = join(dir, 'plugin')
    const targetRoot = join(dir, 'home')
    await makePlugin(pluginRoot, { 'dsh-one.md': '# one\n' })

    const r = await deployRunbooks({ pluginRoot, targetRoot })
    assert.deepEqual(r.installed, ['dsh-one.md'])
    assert.deepEqual(r.conflicts, [])
    assert.equal(r.to, join(targetRoot, DOCS_TARGET_REL))
    assert.equal(await readFile(join(r.to, 'dsh-one.md'), 'utf8'), '# one\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deployRunbooks is a no-op when the content already matches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    const pluginRoot = join(dir, 'plugin')
    const targetRoot = join(dir, 'home')
    await makePlugin(pluginRoot, { 'dsh-one.md': '# one\n' })
    await deployRunbooks({ pluginRoot, targetRoot })
    const second = await deployRunbooks({ pluginRoot, targetRoot })
    assert.deepEqual(second.unchanged, ['dsh-one.md'])
    assert.deepEqual(second.installed, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deployRunbooks never overwrites a locally edited runbook', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    const pluginRoot = join(dir, 'plugin')
    const targetRoot = join(dir, 'home')
    await makePlugin(pluginRoot, { 'dsh-one.md': 'shipped version\n' })
    await deployRunbooks({ pluginRoot, targetRoot })

    // The user annotates their copy.
    const dest = join(targetRoot, DOCS_TARGET_REL, 'dsh-one.md')
    await writeFile(dest, 'shipped version\n\nmy note\n', 'utf8')

    const r = await deployRunbooks({ pluginRoot, targetRoot })
    assert.deepEqual(r.conflicts, ['dsh-one.md'])
    // The annotation survives.
    assert.equal(await readFile(dest, 'utf8'), 'shipped version\n\nmy note\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deployRunbooks overwrites a conflict only when force is set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    const pluginRoot = join(dir, 'plugin')
    const targetRoot = join(dir, 'home')
    await makePlugin(pluginRoot, { 'dsh-one.md': 'shipped\n' })
    await deployRunbooks({ pluginRoot, targetRoot })
    const dest = join(targetRoot, DOCS_TARGET_REL, 'dsh-one.md')
    await writeFile(dest, 'local edit\n', 'utf8')

    const r = await deployRunbooks({ pluginRoot, targetRoot, force: true })
    assert.deepEqual(r.updated, ['dsh-one.md'])
    assert.equal(await readFile(dest, 'utf8'), 'shipped\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deployRunbooks dry run writes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-runbook-'))
  try {
    const pluginRoot = join(dir, 'plugin')
    const targetRoot = join(dir, 'home')
    await makePlugin(pluginRoot, { 'dsh-one.md': '# one\n' })
    const r = await deployRunbooks({ pluginRoot, targetRoot, dryRun: true })
    assert.deepEqual(r.installed, ['dsh-one.md'])
    await assert.rejects(readFile(join(targetRoot, DOCS_TARGET_REL, 'dsh-one.md'), 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})