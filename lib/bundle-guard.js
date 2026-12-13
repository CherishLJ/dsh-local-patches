/**
 * profile 的 `dsh.profile.bundles` 守卫。
 *
 * ## 问题
 *
 * 桌面的 install/enable 步骤会重写 profile 的 package.json，把
 * `dsh.profile.bundles` 里**不在本次更新目标里**的行悄悄丢掉。插件仍在
 * `dependencies` 里，但不在 bundles 里就**不会加载**。
 *
 * 2026-12-12 实测（两次）：dsh-context 更新后，`@local/local-patches`、
 * `workbuddy-to-dsh`、`@michengai/dsh-archive-manager`、`dsh-context`、
 * `dshmarket` 五行全部消失。后果是连锁的：
 *
 *   1. `@local/local-patches` 不加载 → ds-bot 补丁、WorkBuddy 桥自愈与 Team 默认开启全部失效；
 *   2. `dshmarket` 不加载 → 市场 API 路由消失（/dsh-market/... 返回 404）
 *      → 维护脚本连不上市场，**一个插件都更新不了**；
 *   3. `workbuddy-to-dsh` 不加载 → 本机桥不再被托管。
 *
 * 市场能事后发现（日志事件 `update-bundles-dropped`，上游 issue #720），
 * 但它明确说"该变更不是市场写的"，所以不会替我们改回来。
 *
 * ## 什么时候能修
 *
 * 宿主**在关闭过程中**才写 package.json（实测：kill 之后、relaunch 之前，
 * 2026-12-12 15:01:15 那次就落在这个窗口）。所以：
 *
 *   - 宿主机**运行中**修 → 下一次关闭又会被覆盖掉；
 *   - 正确窗口是「进程已停、尚未拉起」之间。
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { isResolvableBundle, readDependencyNames } from './bundle-resolvable.js'
import { readPolicy, planBundles, defaultPolicyPath } from './policy.js'

/**
 * 一个合法的 bundle 名：`name` 或 `@scope/name`，只含 npm 允许的字符。
 *
 * 为什么需要：2026-12-12 实测，bundle 列表里混进过一条孤立的 `"@"`，
 * 它让市场更新直接失败（`orphanBundles:["@"]`）。条目来自拼接/切分，
 * 所以在写入前必须过一遍白名单，而不是相信上游数组。
 */
export function isBundleName(name) {
  return /^(@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(String(name ?? '').trim())
}

/** Bundles DSH 0.3 retired and removes from profiles during boot. */
export const RETIRED_BUNDLES = new Set([
  '@deepseek-ai/dsh-experimental-schedule-bundle',
  '@deepseek-ai/dsh-experimental-agent-team-profile',
  '@deepseek-ai/dsh-personalized-recommendations',
  '@deepseek-ai/dsh-deepseek-chat-import',
])

export function isRepairableBundleName(name) {
  const text = String(name ?? '').trim()
  return isBundleName(text) && !RETIRED_BUNDLES.has(text)
}

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/** 读 package.json 里的 bundle 列表；结构不对时返回空数组。 */
export async function readBundles(profileDir) {
  const file = join(profileDir, 'package.json')
  if (!(await exists(file))) return []
  let pkg
  try { pkg = JSON.parse(await readFile(file, 'utf8')) } catch { return [] }
  const list = pkg?.dsh?.profile?.bundles
  return Array.isArray(list) ? list.map(String).map((x) => x.trim()).filter(isRepairableBundleName) : []
}

/**
 * 把曾经在、现在不在的 bundle 条目补回去。
 *
 * @param {object} options
 * @param {string} options.profileDir profile 根目录
 * @param {string[]} [options.knownGood] 权威清单；缺省读 lastGoodPath
 * @param {string} [options.lastGoodPath] 上次已知良好清单的落盘位置
 * @param {boolean} [options.dryRun] true 时只报告不写盘
 * @returns {Promise<{missing:string[], restored:string[], current:number, verified:number}>}
 */
export async function repairBundles({ profileDir, knownGood, lastGoodPath, dryRun = false, asarPath, policyPath }) {
  const file = join(profileDir, 'package.json')
  const current = await readBundles(profileDir)
  // 空列表有两种含义：宿主把行全丢了（该修），或 profile 本来就是空的（不该动）。
  // 有快照可依据时才当成"丢了"处理；没有快照就什么都不做。
  if (current.length === 0) {
    const hasSnapshot = Array.isArray(knownGood) && knownGood.length > 0
      || (lastGoodPath !== undefined && await exists(lastGoodPath))
    // 策略文件本身也是「该继续处理」的依据：用户可能显式声明了要开某些
    // 条目，即使 profile 当前是空列表、也没有快照。
    const policyPathForEarly = policyPath ?? defaultPolicyPath(profileDir)
    const hasPolicy = await exists(policyPathForEarly)
      || await exists(join(profileDir, 'bundle-policy.json'))
    if (!hasSnapshot && !hasPolicy) return { missing: [], restored: [], removedInvalid: [], prunedAway: [], policyRemoved: [], policyAdded: [], policyConflicts: [], policyPresent: false, skippedUnresolvable: [], current: 0, verified: 0 }
  }

  // `readBundles()` deliberately exposes only valid names. Inspect the raw list
  // as well so an already-poisoned profile (for example a stray "@") is
  // cleaned instead of being left in place forever.
  let invalidCurrent = []
  try {
    const rawPkg = JSON.parse(await readFile(file, 'utf8'))
    const rawList = rawPkg?.dsh?.profile?.bundles
    if (Array.isArray(rawList)) {
      invalidCurrent = rawList
        .map(String)
        .map((name) => name.trim())
        .filter((name) => name !== '' && !isRepairableBundleName(name))
    }
  } catch {}

  let known = Array.isArray(knownGood) ? knownGood.map(String) : []
  if (known.length === 0 && lastGoodPath && await exists(lastGoodPath)) {
    try {
      const parsed = JSON.parse(await readFile(lastGoodPath, 'utf8'))
      known = Array.isArray(parsed) ? parsed.map(String) : []
    } catch { known = [] }
  }

  // knownGood 同样要过白名单：调用方可能从旧文件里读到脏条目。
  known = known.filter(isRepairableBundleName)

  // 用户显式声明的意图优先于任何推断。
  //
  // 策略文件放在 profile 根目录，插件升级（pnpm 重装 node_modules）不会冲掉它。
  // 没有策略文件时 policy 为空，行为与之前完全一致。
  // readPolicy 现在接 profileDir：它同时认 patcher-policy.json 与旧的
  // bundle-policy.json，并归一化成 { bundles: { enabled, disabled } }。
  const policy = await readPolicy(profileDir)
  const policyPlan = planBundles({ current, policy: policy.bundles })

  const currentSet = new Set(current)
  // 只补「曾经在、现在不在」的；**不**反向删除任何条目 —— 宿主自己管理的
  // 增删（例如市场 shim 挂载的纯客户端插件）必须尊重。
  //
  // 但「曾经在」不等于「现在应该恢复」：快照里的条目可能已经被用户卸载
  // （2026-12-13 实测 dsh-notify-me：dependencies 与 node_modules 都删了，
  // 快照还留着）。把这类条目补回去会让宿主解析失败，插件页报
  // `cannot resolve profile bundle`。所以恢复前先验一遍可解析性。
  const policyDisabled = new Set(policy.bundles.disabled)
  const candidates = known.filter((name) => !currentSet.has(name) && !policyDisabled.has(name))
  const dependencies = await readDependencyNames(join(profileDir, 'package.json'))
  const missing = []
  const skippedUnresolvable = []
  for (const name of candidates) {
    const ok = await isResolvableBundle({ name, profileDir, dependencies, asarPath })
    if (ok) missing.push(name)
    else skippedUnresolvable.push(name)
  }

  // current 里也可能有装不上的条目（快照被污染的上一轮遗留）。一并剔除，
  // 否则写回快照时又把它固化下来。
  //
  // 只有**能验证**时才剔除：asar 读不到就无法判断宿主自带的 bundle，
  // 那时宁可全部保留 —— 误删用户正常 bundle 比漏修危险得多。
  const asarReadable = asarPath !== undefined
  const prunedCurrent = []
  const prunedAway = []
  for (const name of current) {
    if (asarReadable && !(await isResolvableBundle({ name, profileDir, dependencies, asarPath }))) {
      prunedAway.push(name)
      continue
    }
    prunedCurrent.push(name)
  }
  for (const name of prunedAway) {
    if (!skippedUnresolvable.includes(name)) skippedUnresolvable.push(name)
  }

  // 策略要求开启、但当前缺失的条目也要补 —— 这正是用户单方面声明
  // 「我确定要它开」的场景。仍然过可解析性校验：装不上就是装不上，
  // 硬塞进列表只会让宿主报错。
  const policyAddable = []
  for (const name of policyPlan.toAdd) {
    if (!(await isResolvableBundle({ name, profileDir, dependencies, asarPath }))) {
      if (!skippedUnresolvable.includes(name)) skippedUnresolvable.push(name)
      continue
    }
    policyAddable.push(name)
    if (!missing.includes(name)) missing.push(name)
  }

  // 策略要求关闭的条目：从当前列表剔除，且不允许快照把它带回来。
  const policyRemoved = policyPlan.toRemove
  const policyRemovedSet = new Set(policyRemoved)
  const keptCurrent = prunedCurrent.filter((name) => !policyRemovedSet.has(name))
  if (missing.length === 0 && invalidCurrent.length === 0 && prunedAway.length === 0 && policyRemoved.length === 0) {
    if (!dryRun && lastGoodPath) {
      await writeFile(lastGoodPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
    }
    return { missing: [], restored: [], removedInvalid: [], prunedAway, policyRemoved: [], policyAdded: [], policyConflicts: policyPlan.conflicts, policyPresent: policy.present, skippedUnresolvable, current: current.length, verified: current.length }
  }
  if (dryRun) {
    return { missing, restored: [], removedInvalid: invalidCurrent, prunedAway, policyRemoved, policyAdded: policyAddable, policyConflicts: policyPlan.conflicts, policyPresent: policy.present, skippedUnresolvable, current: current.length, verified: current.length }
  }

  const pkg = JSON.parse(await readFile(file, 'utf8'))
  // 去重：调用方可能在宿主回写前后重试，重复 append 会把同一个条目加多遍
  // （2026-12-12 实测：4 个条目重复 4 次，24 项涨到 40 项）。
  const seen = new Set()
  const merged = []
  for (const name of [...keptCurrent, ...missing]) {
    const text = String(name).trim()
    if (!isRepairableBundleName(text) || seen.has(text)) continue
    seen.add(text)
    merged.push(text)
  }
  pkg.dsh.profile.bundles = merged
  await writeFile(file, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

  const verified = await readBundles(profileDir)
  if (lastGoodPath) {
    await writeFile(lastGoodPath, `${JSON.stringify(verified, null, 2)}\n`, 'utf8')
  }
  return { missing, restored: missing, removedInvalid: invalidCurrent, prunedAway, policyRemoved, policyAdded: policyAddable, policyConflicts: policyPlan.conflicts, policyPresent: policy.present, skippedUnresolvable, current: current.length, verified: verified.length }
}
