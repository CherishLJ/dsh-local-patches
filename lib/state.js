/**
 * local-patches 的持久化状态。
 *
 * 状态文件放在 profile 根目录，避免插件升级时被 node_modules 重装冲掉。
 * 只存三类信息：
 *   - checked：上次检查的上游版本与判定，用于避免每次加载都 npm pack；
 *   - retired：已退役补丁，后续加载直接跳过；
 *   - bridge：WorkBuddy 本地兜底的状态。
 */
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export function statePath(profileDir) {
  return join(profileDir, '.local-patches-state.json')
}

export function emptyState() {
  return { version: 1, checked: {}, retired: {}, bridge: {} }
}

export async function readState(profileDir) {
  try {
    const parsed = JSON.parse(await readFile(statePath(profileDir), 'utf8'))
    if (!parsed || parsed.version !== 1) return emptyState()
    return {
      ...emptyState(),
      ...parsed,
      checked: parsed.checked ?? {},
      retired: parsed.retired ?? {},
      bridge: parsed.bridge ?? {},
    }
  } catch {
    return emptyState()
  }
}

export async function writeState(profileDir, state) {
  const file = statePath(profileDir)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  try {
    await rename(tmp, file)
  } catch (error) {
    // Windows 上目标已存在时 rename 可能报 EEXIST/EPERM；删旧再 rename。
    await rm(file, { force: true }).catch(() => {})
    await rename(tmp, file)
  }
}