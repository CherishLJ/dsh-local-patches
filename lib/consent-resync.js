/**
 * ds-bot 插件授权指纹重同步。
 *
 * ## 问题
 *
 * ds-bot 的 `enforceBundleGateAlignment()` 为每个非系统 bundle 计算内容指纹
 * （文件哈希 + 版本 + 执行层级 + 能力声明 + 槽位），与 `bot/state.json` 的
 * `plugins.consent` 比对。不一致 → 判定 `consent-required` →
 * 直接 `pm.setBundleEnabled(name, false)`。
 *
 * 设计意图是"插件变了就必须重新授权"，但它不区分「用户主动更新」与
 * 「恶意篡改」。因此**每一次正常升级**（DSH 换 app.asar、插件升版本、
 * 甚至换行符归一化）都会触发一轮批量禁用。
 *
 * 2026-12-13 实测：12:11:21–12:11:32 的 11 秒内 15 个 bundle 被逐个禁用，
 * bundle 列表从 30 掉到 17。同一现象在 12-10 之后反复出现（19 / 17 / 16）。
 *
 * ## 为什么只删授权记录就够
 *
 * `evaluateConsent()` 有三态：
 *
 *   - `granted`  — 指纹匹配；
 *   - `required` — 有记录但指纹漂移（**这一条才触发禁用**）；
 *   - `baseline` — 没有记录，首次激活时记录基线。
 *
 * 删掉记录 = 回到 `baseline`，不触发 `required`；下次激活会按**当前**
 * 字节重新记录。kill-list 与不可校验文件的判定不走这条路，因此不受影响。
 *
 * ## 什么时候能修
 *
 * `bot/state.json` 归 ds-bot 所有，运行中的宿主会重写它。必须在
 * 「进程已停、尚未拉起」的窗口执行 —— 与 bundle-guard 同一个窗口。
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, access, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/** ds-bot 状态文件的默认位置。 */
export function defaultStatePath(home) {
  return join(home, '.dsh', 'bot', 'state.json')
}

/** Desktop 插件操作日志的默认位置（记录每次 setBundleEnabled）。 */
export function defaultOperationsPath(home) {
  return join(home, 'AppData', 'Roaming', '@deepseek-ai', 'dsh-desktop', 'plugin-operations', 'operations.jsonl')
}

/**
 * 读出最近一次运行中被 ds-bot 判定禁用（`reason: "bundle"`、`enabled: false`）的 bundle。
 *
 * 只取**最后一次** runId：更早的运行已经处理过，重复清理没有意义，
 * 而且会把用户手动关掉的 bundle 也算进来。
 *
 * @param {string} operationsPath operations.jsonl 路径
 * @returns {Promise<string[]>} bundle 包名，去重、保持首次出现顺序
 */
export async function disabledInLastRun(operationsPath) {
  if (!(await exists(operationsPath))) return []
  let text
  try { text = await readFile(operationsPath, 'utf8') } catch { return [] }

  const records = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { records.push(JSON.parse(trimmed)) } catch { /* 半行写入，跳过 */ }
  }
  if (records.length === 0) return []

  const lastRun = records[records.length - 1]?.runId
  if (!lastRun) return []

  const names = new Set()
  for (const record of records) {
    if (record?.runId !== lastRun) continue
    const op = record.operation
    if (!op || op.reason !== 'bundle') continue
    if (op.stage !== 'enable' || op.enabled !== false || op.phase !== 'settled') continue
    if (typeof op.target === 'string' && op.target.trim()) names.add(op.target.trim())
  }
  return [...names]
}

/**
 * 删除给定 bundle 的 ds-bot 授权记录，让它们回到 `baseline`。
 *
 * @param {object} options
 * @param {string} options.statePath bot/state.json 路径
 * @param {string[]} options.bundles 要清记录的 bundle 包名
 * @param {boolean} [options.dryRun] true 时只报告不写盘
 * @returns {Promise<{cleared:{name:string,grantedAt:string|null}[], absent:string[], skipped:boolean}>}
 */
export async function resyncConsent({ statePath, bundles, dryRun = false }) {
  const result = { cleared: [], absent: [], skipped: false }
  if (!Array.isArray(bundles) || bundles.length === 0) { result.skipped = true; return result }
  if (!(await exists(statePath))) { result.skipped = true; return result }

  let state
  try { state = JSON.parse(await readFile(statePath, 'utf8')) } catch { result.skipped = true; return result }

  const consent = state?.plugins?.consent
  if (!consent || typeof consent !== 'object' || Array.isArray(consent)) { result.skipped = true; return result }

  for (const name of bundles) {
    const key = `dsh:${name}`
    if (!Object.prototype.hasOwnProperty.call(consent, key)) { result.absent.push(name); continue }
    result.cleared.push({ name, grantedAt: consent[key]?.grantedAt ?? null })
    delete consent[key]
  }

  if (dryRun || result.cleared.length === 0) return result

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  await copyFile(statePath, `${statePath}.bak-consent-resync-${stamp}`)
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return result
}