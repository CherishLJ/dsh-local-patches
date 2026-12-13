import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)

test('pre-relaunch bundle hook restores missing entries and enforces required bundles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-pre-relaunch-'))
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { a: '1', b: '1' }, dsh: { profile: { bundles: ['a'] } } }), 'utf8')
    const lastGood = join(dir, 'last-good.json')
    await writeFile(lastGood, JSON.stringify(['a', 'b']), 'utf8')
    const script = fileURLToPath(new URL('../scripts/pre-relaunch-bundles.mjs', import.meta.url))
    const { stdout } = await execFileAsync(process.execPath, [
      script,
      '--profile-dir', dir,
      '--last-good', lastGood,
      '--require', 'a',
      '--require', 'b',
    ])
    const result = JSON.parse(stdout)
    assert.deepEqual(result.restored, ['b'])
    assert.deepEqual(result.missingRequired, [])
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, ['a', 'b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('PowerShell wrapper resolves default paths from DSH_HOME without overwriting read-only $HOME', { skip: process.platform !== 'win32' }, async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'local-patches-pre-relaunch-ps-'))
  try {
    const profileDir = join(fakeHome, 'profiles', 'desktop')
    const logDir = join(fakeHome, 'logs', 'daily-plugin-maintenance')
    await mkdir(profileDir, { recursive: true })
    await mkdir(logDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { a: '1', b: '1' }, dsh: { profile: { bundles: ['a'] } } }), 'utf8')
    await writeFile(join(logDir, 'last-good-bundles.json'), JSON.stringify(['a', 'b']), 'utf8')
    const psScript = fileURLToPath(new URL('../scripts/pre-relaunch-bundles.ps1', import.meta.url))
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', psScript,
    ], {
      env: { ...process.env, DSH_HOME: fakeHome },
    })
    const result = JSON.parse(stdout)
    assert.deepEqual(result.restored, ['b'])
    const pkg = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dsh.profile.bundles, ['a', 'b'])
  } finally {
    await rm(fakeHome, { recursive: true, force: true })
  }
})
