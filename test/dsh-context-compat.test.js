import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PATCHES } from '../lib/patches.js'
import { APPLIED, runPlugin } from '../lib/apply.js'

test('dsh-context 0.3 projection API patch applies every anchor exactly once', async () => {
  const patch = PATCHES.find((item) => item.id === 'dsh-context/session-projection-api-0.3.0')
  assert.ok(patch)
  const dir = await mkdtemp(join(tmpdir(), 'local-patches-dsh-context-'))
  try {
    const file = join(dir, 'node_modules', 'dsh-context', 'lib', 'index.js')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, patch.edits.map((edit) => edit.find).join('\n'), 'utf8')
    const [result] = await runPlugin(dir, 'dsh-context', [patch])
    assert.equal(result.state, APPLIED)
    assert.equal(result.wrote, true)
    const after = await readFile(file, 'utf8')
    for (const edit of patch.edits) assert.ok(after.includes(edit.marker), edit.marker)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
