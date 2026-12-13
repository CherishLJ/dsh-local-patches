import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { consumeRestartHandoff, handoffPath } from '../lib/restart-handoff.js'

test('handoff path is derived from profile when DSH_HOME is absent', () => {
  const previous = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    const path = handoffPath('C:\\Users\\test\\.dsh\\profiles\\desktop')
    assert.equal(path.replace(/\\/g, '/'), 'C:/Users/test/.dsh/logs/restart-desktop/pending-continuation.json')
  } finally {
    if (previous !== undefined) process.env.DSH_HOME = previous
  }
})

test('handoff path tolerates trailing whitespace in the desktop host profile argument', () => {
  const previous = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    const path = handoffPath('C:\\Users\\test\\.dsh\\profiles\\desktop ')
    assert.equal(path.replace(/\\/g, '/'), 'C:/Users/test/.dsh/logs/restart-desktop/pending-continuation.json')
  } finally {
    if (previous !== undefined) process.env.DSH_HOME = previous
  }
})

test('continuation matches the same profile despite trailing whitespace and delivers once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-handoff-'))
  const file = join(dir, 'pending-continuation.json')
  const profileDir = 'C:\\Users\\test\\.dsh\\profiles\\desktop'
  const sessionId = 'session-test-continuation'
  await writeFile(file, JSON.stringify({
    version: 1,
    profileDir: `${profileDir} `,
    sessionId,
    prompt: '继续上次任务',
  }), 'utf8')

  const requests = []
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return { prompt: async (request) => { requests.push(request) } }
      }
      return undefined
    },
  }

  try {
    const result = await consumeRestartHandoff(ctx, profileDir, { file })
    assert.equal(result.state, 'delivered')
    assert.equal(result.sessionId, sessionId)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].sessionId, sessionId)
    assert.equal(requests[0].content[0].text, '继续上次任务')
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    const second = await consumeRestartHandoff(ctx, profileDir, { file })
    assert.equal(second.state, 'none')
    assert.equal(requests.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('continuation accepts a UTF-8 BOM written by Windows PowerShell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-handoff-bom-'))
  const file = join(dir, 'pending-continuation.json')
  const profileDir = 'C:\\Users\\test\\.dsh\\profiles\\desktop'
  const sessionId = 'session-test-bom'
  await writeFile(file, `\uFEFF${JSON.stringify({
    version: 1,
    profileDir,
    sessionId,
    prompt: '继续',
  })}`, 'utf8')

  const requests = []
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return { prompt: async (request) => { requests.push(request) } }
      }
      return undefined
    },
  }

  try {
    const result = await consumeRestartHandoff(ctx, profileDir, { file })
    assert.equal(result.state, 'delivered')
    assert.equal(requests.length, 1)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
