import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)

test('local restart handoff stays retired in favor of official session-auto-resume', async () => {
  const index = await readFile(new URL('index.js', root), 'utf8')
  assert.equal(index.includes('consumeRestartHandoff'), false)
  assert.equal(index.includes('restart-handoff'), false)

  const skill = await readFile(new URL('skills/restart-desktop/scripts/restart-dsh-desktop.ps1', root), 'utf8')
  assert.equal(skill.includes('WriteAllText($handoffPath'), false)
  assert.equal(skill.includes('ContinueSession is retired'), true)
})
