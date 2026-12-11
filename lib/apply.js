/** 补丁执行器 + 统一自愈入口。 */
import { readFile, writeFile, unlink, access, stat, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readState, writeState } from './state.js'
import { assessBridge } from './workbuddy-bridge-heal.js'

export const APPLICABLE = 'APPLICABLE'
export const APPLIED = 'APPLIED'
export const CONFLICT = 'CONFLICT'
export const MISSING = 'MISSING'

function countOf(haystack, needle) {
  if (!needle) return 0
  let count = 0, index = haystack.indexOf(needle)
  while (index !== -1) { count++; index = haystack.indexOf(needle, index + needle.length) }
  return count
}
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

export function inspectFile(target, source) {
  const pending = [], applied = [], broken = []
  for (const [index, edit] of target.edits.entries()) {
    if (source.includes(edit.marker)) { applied.push(index); continue }
    const hits = countOf(source, edit.find)
    if (hits === 1) pending.push(index)
    else broken.push({ index, hits, marker: edit.marker.slice(0, 48) })
  }
  if (broken.length) return { state: CONFLICT, pending, applied, broken }
  if (pending.length && applied.length) return { state: CONFLICT, pending, applied, broken }
  if (pending.length) return { state: APPLICABLE, pending, applied, broken }
  return { state: APPLIED, pending, applied, broken }
}

function transform(target, source) {
  let next = source
  for (const edit of target.edits) {
    if (!next.includes(edit.find)) throw new Error(`anchors changed mid-transform: ${target.id}`)
    next = next.replace(edit.find, edit.replace)
  }
  return next
}

async function writeDetached(path, content) {
  let existed = true
  try { await access(path) } catch { existed = false }
  if (existed) await unlink(path)
  await writeFile(path, content, 'utf8')
}

export async function runPlugin(profileDir, plugin, targets, { dryRun = false } = {}) {
  const results = []
  for (const target of targets) {
    const path = join(profileDir, 'node_modules', plugin, target.file)
    let source
    try { source = await readFile(path, 'utf8') }
    catch { results.push({ id: target.id, title: target.title, file: target.file, state: MISSING }); continue }
    const verdict = inspectFile(target, source)
    const base = { id: target.id, title: target.title, file: target.file, why: target.why, state: verdict.state }
    if (verdict.state !== APPLICABLE) { results.push({ ...base, broken: verdict.broken }); continue }
    if (dryRun) { results.push({ ...base, wouldWrite: true }); continue }
    const next = transform(target, source)
    await writeDetached(path, next)
    const after = inspectFile(target, await readFile(path, 'utf8'))
    results.push({ ...base, state: after.state, wrote: after.state === APPLIED, sha256: sha256(next).slice(0, 16) })
  }
  return results
}

export async function describeFile(profileDir, plugin, file) {
  const path = join(profileDir, 'node_modules', plugin, file)
  try {
    const [source, stats] = await Promise.all([readFile(path, 'utf8'), stat(path)])
    return { exists: true, bytes: stats.size, sha256: sha256(source).slice(0, 16) }
  } catch { return { exists: false } }
}

async function retirePatch(profileDir, target, reason) {
  const dir = join(profileDir, 'node_modules', '@local', 'local-patches', 'retired')
  await mkdir(dir, { recursive: true })
  const name = target.id.replace(/[\\/]/g, '_')
  const stamp = new Date().toISOString().slice(0, 10)
  const snapshot = { id: target.id, title: target.title, retiredAt: new Date().toISOString(), reason, patch: target }
  await writeFile(join(dir, `${name}.retired.json`), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  await writeFile(join(dir, `${name}.retired.md`), [
    `# 已退役：${target.title}（${stamp})`, '', '## 原因', '', reason, '',
    '## 恢复', '', '删除 profile 根 `.local-patches-state.json` 中对应的 retired 记录，并确认上游当前仍需此补丁。',
  ].join('\n'), 'utf8')
  return join(dir, `${name}.retired.json`)
}

/**
 * 统一自愈入口。返回结构化摘要，供插件加载、状态工具和维护脚本共用。
 * changed/restartRequired 只表示运行时文件或 .env 是否实际变化。
 */
export async function selfHeal(profileDir, targets, { dryRun = false, autoApply = true, includeBridge = false, installRoot = '' } = {}) {
  const state = await readState(profileDir)
  const items = []
  const conflicts = []
  const retired = []
  let changed = false
  let wouldChange = false
  let stateChanged = false

  for (const target of targets) {
    const entry = { id: target.id, title: target.title, plugin: target.plugin }
    if (state.retired[target.id]) {
      entry.action = 'retired-skip'
      entry.detail = state.retired[target.id].reason
      items.push(entry)
      retired.push(target.id)
      continue
    }

    if (typeof target.upstream?.assess === 'function') {
      let upstream
      try { upstream = await target.upstream.assess(profileDir, state.checked[target.plugin] ?? null) }
      catch (error) { upstream = { state: 'unknown', reason: `上游判定失败：${error?.message ?? error}` } }
      entry.upstream = upstream
      if (upstream.cache) {
        const before = state.checked[target.plugin]
        if (!before || JSON.stringify(before) !== JSON.stringify(upstream.cache)) {
          state.checked[target.plugin] = upstream.cache
          stateChanged = true
        }
      }
      if (upstream.state === 'obsolete') {
        if (dryRun) {
          entry.action = 'would-retire'
          entry.detail = upstream.reason
        } else {
          const dest = await retirePatch(profileDir, target, upstream.reason)
          state.retired[target.id] = { reason: upstream.reason, retiredAt: new Date().toISOString(), dest }
          entry.action = 'retired'
          entry.detail = `${upstream.reason} 已归档到 ${dest}`
          stateChanged = true
        }
        items.push(entry)
        retired.push(target.id)
        continue
      }
    }

    const results = await runPlugin(profileDir, target.plugin, [target], { dryRun: dryRun || !autoApply })
    const result = results[0]
    entry.state = result.state
    if (result.state === APPLICABLE) {
      if (dryRun || !autoApply) {
        entry.action = 'would-apply'
        entry.detail = '补丁待重放。'
        wouldChange = true
      } else if (result.wrote) {
        entry.action = 'applied'
        entry.detail = `已重放（${result.sha256 ?? ''}）。`
        changed = true
      } else {
        entry.action = 'noop'
        entry.detail = '补丁已在位。'
      }
    } else if (result.state === APPLIED) {
      entry.action = result.wrote ? 'applied' : 'noop'
      entry.detail = result.wrote ? `已重放（${result.sha256 ?? ''}）。` : '补丁已在位。'
      if (result.wrote) changed = true
    } else if (result.state === CONFLICT) {
      entry.action = 'conflict'
      entry.detail = '锚点失效，未写入，需要人工 rebase。'
      conflicts.push(target.id)
    } else {
      entry.action = 'missing'
      entry.detail = '目标文件不存在。'
    }
    items.push(entry)
  }

  if (includeBridge) {
    const bridge = await assessBridge({ profileDir, installRoot, dryRun })
    items.push({ id: 'workbuddy/bridge-exe', title: 'WorkBuddy 桥客户端探测', action: bridge.state, ...bridge })
    if (bridge.changed) changed = true
    if (bridge.restartRequired) wouldChange = true
    // 换行符归一化改动了桥脚本 → 桥进程的构建指纹会变 → 必须重启桥才生效，
    // 而桥由 DSH 宿主托管，所以要重启宿主。
    const lfConverted = bridge.lineEndings?.converted ?? 0
    if (lfConverted > 0 && !dryRun) {
      changed = true
      wouldChange = true
      bridge.restartRequired = true
    }
    if (bridge.state === 'upstream-ok' && !state.bridge.retired) {
      state.bridge.retired = true
      stateChanged = true
    }
  }

  if (!dryRun && stateChanged) await writeState(profileDir, state)
  return {
    items,
    changed,
    wouldChange,
    restartRequired: changed || wouldChange,
    conflicts,
    retired,
    stateChanged: !dryRun && stateChanged,
  }
}