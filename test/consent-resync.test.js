import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { disabledInLastRun, resyncConsent } from '../lib/consent-resync.js'

function opLine(runId, target, { enabled = false, phase = 'settled', reason = 'bundle', stage = 'enable' } = {}) {
  return JSON.stringify({
    runId,
    operation: { time: '2026-12-13T12:11:21.000Z', reason, target, stage, enabled, phase },
    transportDropped: 0,
  })
}

test('disabledInLastRun keeps only bundle disables from the newest run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-consent-'))
  try {
    const file = join(dir, 'operations.jsonl')
    await writeFile(file, [
      opLine('run-old', 'old-bundle'),
      opLine('run-new', 'bundle-a'),
      opLine('run-new', 'bundle-b'),
      // Not a bundle disable: a plain install that ended disabled.
      opLine('run-new', 'plain-install', { reason: 'install' }),
      // Started but never settled — the host died mid-write.
      opLine('run-new', 'never-settled', { phase: 'started' }),
      // A user re-enable inside the same run must not count.
      opLine('run-new', 'bundle-a', { enabled: true }),
      // A plugin-row toggle, not a bundle selection.
      opLine('run-new', 'plugin-row', { reason: 'plugin' }),
    ].join('\n') + '\n', 'utf8')

    assert.deepEqual(await disabledInLastRun(file), ['bundle-a', 'bundle-b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('disabledInLastRun tolerates a missing log and torn last line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-consent-'))
  try {
    assert.deepEqual(await disabledInLastRun(join(dir, 'absent.jsonl')), [])

    const file = join(dir, 'torn.jsonl')
    await writeFile(file, `${opLine('run-x', 'bundle-a')}\n{"runId":"run-x","oper`, 'utf8')
    assert.deepEqual(await disabledInLastRun(file), ['bundle-a'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resyncConsent clears records for the named bundles only and leaves the rest alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-consent-'))
  try {
    const statePath = join(dir, 'state.json')
    await writeFile(statePath, JSON.stringify({
      plugins: {
        consent: {
          'dsh:bundle-a': { fingerprint: 'aaa', grantedAt: '2026-12-10T05:46:32.000Z' },
          'dsh:bundle-b': { fingerprint: 'bbb', grantedAt: '2026-12-10T05:46:33.000Z' },
          'dsh:untouched': { fingerprint: 'ccc', grantedAt: '2026-12-10T05:46:34.000Z' },
        },
        slots: { engine: 'bundle-a' },
      },
    }, null, 2), 'utf8')

    const result = await resyncConsent({ statePath, bundles: ['bundle-a', 'bundle-b', 'never-recorded'] })
    assert.deepEqual(result.cleared.map((entry) => entry.name), ['bundle-a', 'bundle-b'])
    assert.deepEqual(result.absent, ['never-recorded'])
    assert.equal(result.skipped, false)

    const after = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(Object.keys(after.plugins.consent), ['dsh:untouched'])
    // Everything outside plugins.consent survives untouched.
    assert.deepEqual(after.plugins.slots, { engine: 'bundle-a' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resyncConsent dry run reports without writing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-consent-'))
  try {
    const statePath = join(dir, 'state.json')
    const original = JSON.stringify({ plugins: { consent: { 'dsh:bundle-a': { fingerprint: 'aaa' } } } }, null, 2)
    await writeFile(statePath, original, 'utf8')

    const result = await resyncConsent({ statePath, bundles: ['bundle-a'], dryRun: true })
    assert.deepEqual(result.cleared.map((entry) => entry.name), ['bundle-a'])
    assert.equal(await readFile(statePath, 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resyncConsent skips a state file with no consent block', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-consent-'))
  try {
    const statePath = join(dir, 'state.json')
    await writeFile(statePath, JSON.stringify({ plugins: { slots: {} } }), 'utf8')
    const result = await resyncConsent({ statePath, bundles: ['bundle-a'] })
    assert.equal(result.skipped, true)
    assert.deepEqual(result.cleared, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})