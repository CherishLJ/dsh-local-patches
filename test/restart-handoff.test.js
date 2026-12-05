import assert from 'node:assert/strict'
import test from 'node:test'
import { handoffPath } from '../lib/restart-handoff.js'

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
