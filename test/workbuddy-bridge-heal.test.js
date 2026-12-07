import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assessBridge } from '../lib/workbuddy-bridge-heal.js'

async function fixture({ adapted, env = '' } = {}) {
  const profileDir = await mkdtemp(join(tmpdir(), 'local-patches-bridge-'))
  const root = join(profileDir, 'node_modules', 'workbuddy-to-dsh')
  await mkdir(join(root, 'lib'), { recursive: true })
  await mkdir(join(root, 'bridge'), { recursive: true })
  if (adapted) {
    await writeFile(join(root, 'lib', 'find-workbuddy.mjs'), "export const p = join(root, 'versions', version, 'WorkBuddy-app.exe')\n", 'utf8')
    await writeFile(join(root, 'bridge', 'workbuddy-bridge.mjs'), "// WorkBuddy-app.exe versions layout\n", 'utf8')
  } else {
    await writeFile(join(root, 'lib', 'find-workbuddy.mjs'), '// legacy layout\n', 'utf8')
    await writeFile(join(root, 'bridge', 'workbuddy-bridge.mjs'), '// legacy layout\n', 'utf8')
  }
  if (env) await writeFile(join(root, '.env'), env, 'utf8')
  return { profileDir, envFile: join(root, '.env') }
}

test('upstream adaptation retires the temporary executable override and preserves other keys', async () => {
  const { profileDir, envFile } = await fixture({
    adapted: true,
    env: '# keep me\nOTHER_KEY=value\n\n# ── local-patches 临时兜底：WorkBuddy 新布局 ───────────────\n# 上游适配 versions/<ver>/WorkBuddy-app.exe 后可删除本行。\nWORKBUDDY_APP_EXECUTABLE=C:\\old\\WorkBuddy-app.exe\n',
  })
  try {
    const result = await assessBridge({ profileDir })
    assert.equal(result.state, 'retired')
    assert.equal(result.upstreamAdapted, true)
    assert.equal(result.changed, true)
    assert.equal(result.restartRequired, true)
    const env = await readFile(envFile, 'utf8')
    assert.equal(env.includes('WORKBUDDY_APP_EXECUTABLE'), false)
    assert.equal(env.includes('local-patches 临时兜底'), false)
    assert.equal(env.includes('OTHER_KEY=value'), true)
    const second = await assessBridge({ profileDir })
    assert.equal(second.state, 'upstream-ok')
    assert.equal(second.changed, false)
  } finally {
    await rm(profileDir, { recursive: true, force: true })
  }
})

test('dry run reports retirement without writing the env file', async () => {
  const original = 'WORKBUDDY_APP_EXECUTABLE=C:\\old\\WorkBuddy-app.exe\n'
  const { profileDir, envFile } = await fixture({ adapted: true, env: original })
  try {
    const result = await assessBridge({ profileDir, dryRun: true })
    assert.equal(result.state, 'would-retire')
    assert.equal(result.changed, false)
    assert.equal(await readFile(envFile, 'utf8'), original)
  } finally {
    await rm(profileDir, { recursive: true, force: true })
  }
})
