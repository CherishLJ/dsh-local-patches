import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployRestartSkill, SKILL_REL, SKILL_TARGET_REL } from '../lib/deploy-skill.js'

async function fixture(skillVersion) {
  const pluginRoot = await mkdtemp(join(tmpdir(), 'local-patches-skill-src-'))
  const home = await mkdtemp(join(tmpdir(), 'local-patches-skill-home-'))
  const skillDir = join(pluginRoot, SKILL_REL)
  await mkdir(join(skillDir, 'scripts'), { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '# skill\n', 'utf8')
  await writeFile(join(skillDir, 'scripts', 'restart.ps1'), 'Write-Output ok\n', 'utf8')
  if (skillVersion) await writeFile(join(skillDir, 'VERSION'), `${skillVersion}\n`, 'utf8')
  return { pluginRoot, home }
}

test('installs the skill when the target is absent', async () => {
  const { pluginRoot, home } = await fixture('1.4.0')
  try {
    const result = await deployRestartSkill({ pluginRoot, targetRoot: home })
    assert.equal(result.action, 'installed')
    assert.equal(await readFile(join(home, SKILL_TARGET_REL, 'SKILL.md'), 'utf8'), '# skill\n')
    assert.equal((await readFile(join(home, SKILL_TARGET_REL, 'VERSION'), 'utf8')).trim(), '1.4.0')
  } finally {
    await rm(pluginRoot, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('same version is a no-op', async () => {
  const { pluginRoot, home } = await fixture('1.4.0')
  try {
    await deployRestartSkill({ pluginRoot, targetRoot: home })
    const second = await deployRestartSkill({ pluginRoot, targetRoot: home })
    assert.equal(second.action, 'up-to-date')
  } finally {
    await rm(pluginRoot, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('a newer version overwrites the deployed skill', async () => {
  const { pluginRoot, home } = await fixture('1.4.0')
  try {
    const target = join(home, SKILL_TARGET_REL)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'VERSION'), '1.0.0\n', 'utf8')
    await writeFile(join(target, 'SKILL.md'), 'stale\n', 'utf8')
    const result = await deployRestartSkill({ pluginRoot, targetRoot: home })
    assert.equal(result.action, 'updated')
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), '# skill\n')
    assert.equal((await readFile(join(target, 'VERSION'), 'utf8')).trim(), '1.4.0')
  } finally {
    await rm(pluginRoot, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('dry run does not write', async () => {
  const { pluginRoot, home } = await fixture('1.4.0')
  try {
    const result = await deployRestartSkill({ pluginRoot, targetRoot: home, dryRun: true })
    assert.equal(result.action, 'would-install')
    await assert.rejects(readFile(join(home, SKILL_TARGET_REL, 'SKILL.md'), 'utf8'), { code: 'ENOENT' })
  } finally {
    await rm(pluginRoot, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})
