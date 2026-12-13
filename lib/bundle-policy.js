/**
 * 用户显式声明的 bundle 意图（最高优先级）。
 *
 * ## 为什么需要
 *
 * `repairBundles()` 此前靠**推断**判断该不该恢复一个条目：
 *
 *   - 从快照恢复 —— 但「曾经在」不等于「现在应该恢复」；
 *   - 靠可解析性排除 —— 但「包还在」不等于「用户想要它开」。
 *
 * 两者都只能逼近用户意图，永远存在分不清的窗口：宿主丢行与用户主动关闭
 * 在 `package.json` 里形状完全一样（dependencies 有、node_modules 有、
 * bundles 无）。2026-12-13 实测确认这会导致用户关掉的插件被强行打开。
 *
 * 与其继续推断，不如让用户**说出来**：一份声明式策略文件，明确列出
 * 「这些必须开」「这些必须关」。策略条目优先级最高，任何自动逻辑都不得
 * 推翻它。
 *
 * ## 文件位置
 *
 * `~/.dsh/profiles/<name>/bundle-policy.json` —— 放在 profile 根目录而不是
 * 插件目录里，这样插件升级（pnpm 重装 node_modules）不会冲掉用户的声明。
 *
 * ```json
 * {
 *   "enabled": ["@liustack/modsearch", "dshmarket"],
 *   "disabled": ["dsh-video-storyboard"]
 * }
 * ```
 *
 * ## 语义
 *
 * - `disabled` 优先于 `enabled`：同一个名字同时出现在两边时按 disabled 处理，
 *   并在结果里报 `conflicts`，让人看见自己写错了。
 * - `enabled` 里的条目即使不在快照里也会被补上（这是"我确定要它开"）；
 *   但仍然要过可解析性校验 —— 装不上就是装不上，硬塞进列表只会让宿主报错。
 * - 不在策略里的条目，走原来的快照逻辑。
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, access, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 策略文件名（profile 根目录下）。 */
export const POLICY_FILENAME = 'bundle-policy.json'

/** 策略文件的默认路径。 */
export function defaultPolicyPath(profileDir) {
  return join(profileDir, POLICY_FILENAME)
}

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/**
 * 读策略文件。文件不存在或格式不对时返回空策略（不报错 —— 策略是可选的）。
 *
 * @param {string} policyPath
 * @returns {Promise<{enabled:string[], disabled:string[], present:boolean, error?:string}>}
 */
export async function readPolicy(policyPath) {
  const empty = { enabled: [], disabled: [], present: false }
  if (!(await exists(policyPath))) return empty

  let parsed
  try {
    parsed = JSON.parse(await readFile(policyPath, 'utf8'))
  } catch (error) {
    return { ...empty, present: true, error: `invalid JSON: ${error?.message ?? error}` }
  }

  const list = (value) => Array.isArray(value)
    ? value.map((name) => String(name).trim()).filter((name) => name !== '')
    : []

  return {
    enabled: list(parsed?.enabled),
    disabled: list(parsed?.disabled),
    present: true,
  }
}

/**
 * 把策略与当前状态合起来，算出要补什么、要剔什么。
 *
 * @param {object} options
 * @param {string[]} options.current 当前的 bundle 列表
 * @param {{enabled:string[], disabled:string[]}} options.policy
 * @returns {{toAdd:string[], toRemove:string[], conflicts:string[]}}
 *   `toAdd` 是策略要求但当前缺失的，`toRemove` 是策略禁止但当前存在的。
 */
export function planPolicy({ current, policy }) {
  const currentSet = new Set(current.map((name) => String(name).trim()))
  const disabledSet = new Set(policy.disabled ?? [])
  const enabledSet = new Set(policy.enabled ?? [])

  // 同一个名字同时出现在两边 → 按 disabled 处理，但记下来让人看见。
  const conflicts = [...enabledSet].filter((name) => disabledSet.has(name))

  const toAdd = [...enabledSet].filter((name) => !disabledSet.has(name) && !currentSet.has(name))
  const toRemove = [...disabledSet].filter((name) => currentSet.has(name))

  return { toAdd, toRemove, conflicts }
}

/**
 * 写入策略文件（带备份）。
 *
 * @param {object} options
 * @param {string} options.policyPath
 * @param {{enabled?:string[], disabled?:string[]}} options.policy
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{state:'written'|'unchanged'|'dry-run', backup?:string}>}
 */
export async function writePolicy({ policyPath, policy, dryRun = false }) {
  const next = {
    enabled: [...new Set((policy.enabled ?? []).map((n) => String(n).trim()).filter(Boolean))],
    disabled: [...new Set((policy.disabled ?? []).map((n) => String(n).trim()).filter(Boolean))],
  }
  const text = `${JSON.stringify(next, null, 2)}\n`

  if (await exists(policyPath)) {
    try {
      const currentText = await readFile(policyPath, 'utf8')
      if (currentText === text) return { state: 'unchanged' }
    } catch {}
  }
  if (dryRun) return { state: 'dry-run' }

  let backup
  if (await exists(policyPath)) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    backup = `${policyPath}.bak-${stamp}`
    await copyFile(policyPath, backup)
  }
  await writeFile(policyPath, text, 'utf8')
  return { state: 'written', backup }
}