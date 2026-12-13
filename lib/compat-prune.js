/**
 * `compatibility.json` 里僵尸版本豁免的清理。
 *
 * ## 问题
 *
 * DSH 的版本豁免按**精确的** `包名@版本` 键存，值是允许的 DSH 版本列表。
 * 包被卸载后，键还留在文件里 —— 它永远不会再匹配任何东西，但会让人以为
 * 那个包还在用。
 *
 * 2026-12-13 实测本机 `compatibility.json`：
 *
 * ```json
 * {
 *   "@moguiyu/dsh-tavily@0.3.9": ["0.3.0-rc.1"],   // 包已卸载
 *   "@mrweicodes/dsh-loop-guard@1.0.12": [...],    // 还在用，要留
 *   "dsh-notify-me@1.28.10": ["0.3.0-rc.1"]        // 包已卸载
 * }
 * ```
 *
 * 三条里有两条是僵尸。这和 bundle 快照那个 bug 同源：**记录比现实活得久**。
 *
 * ## 判定
 *
 * | 情况 | 处理 | 理由 |
 * | :-- | :-- | :-- |
 * | 装着，版本与键一致 | 保留 | 豁免正在生效 |
 * | 装着，版本不同 | 剔除 | 豁免是精确匹配，对不上就是无效的，留着掩盖"升级后要重新验证" |
 * | 没装，但在 `dependencies` 里 | 剔除 | 声明了却没装，豁免无从谈起 |
 * | 没装，不在 `dependencies`，但在 `app.asar` 里 | 保留 | 宿主自带，看不见不代表不存在 |
 * | 没装，哪都不在 | 剔除 | 用户卸载了 |
 *
 * 最后一条正是这个模块存在的理由。
 *
 * ## 安全边界
 *
 * asar 读不到时，最后两种情况无法区分 —— 那时**一律保留**。误删宿主自带包的
 * 豁免可能让宿主拒绝加载，比留一条僵尸危险得多。
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, access, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readAsarHeader, hasPackagedModule } from './asar-catalog.js'
import { readDependencyNames } from './bundle-resolvable.js'

/** 兼容性文件名（profile 根目录）。 */
export const COMPAT_FILENAME = 'compatibility.json'

/** 默认路径。 */
export function defaultCompatPath(profileDir) {
  return join(profileDir, COMPAT_FILENAME)
}

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/** 读一个已安装包的版本；读不到返回 undefined。 */
async function installedVersion(profileDir, name) {
  try {
    const pkg = JSON.parse(await readFile(join(profileDir, 'node_modules', name, 'package.json'), 'utf8'))
    return typeof pkg?.version === 'string' ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** 把 `@scope/name@1.2.3` 或 `name@1.2.3` 切成 [name, version]。 */
function splitKey(key) {
  const at = key.lastIndexOf('@')
  if (at <= 0) return undefined
  return [key.slice(0, at), key.slice(at + 1)]
}

/**
 * 算出哪些豁免该剔除。
 *
 * @param {object} options
 * @param {string} options.profileDir
 * @param {Record<string,string[]>} options.exemptions 当前豁免表
 * @param {string} [options.asarPath] DSH 的 app.asar；给了才能区分"宿主自带"与"已卸载"
 * @returns {Promise<{keep:Record<string,string[]>, remove:{key:string,reason:string}[], unknown:string[]}>}
 */
export async function planCompatPrune({ profileDir, exemptions, asarPath }) {
  const keep = {}
  const remove = []
  const unknown = []

  const dependencies = await readDependencyNames(join(profileDir, 'package.json'))
  const asarHeader = asarPath !== undefined ? await readAsarHeader(asarPath) : undefined

  for (const [key, versions] of Object.entries(exemptions ?? {})) {
    const parts = splitKey(key)
    if (parts === undefined) {
      keep[key] = versions
      unknown.push(key)
      continue
    }
    const [name, version] = parts

    const installed = await installedVersion(profileDir, name)
    if (installed !== undefined) {
      if (installed === version) keep[key] = versions
      else remove.push({ key, reason: `installed version is ${installed}` })
      continue
    }

    // 没装。它在 dependencies 里说明用户声明了却没装上，豁免无从谈起。
    if (dependencies.has(name)) {
      remove.push({ key, reason: 'declared in dependencies but not installed' })
      continue
    }

    // 没装也不在 dependencies。可能是宿主自带（在 app.asar 里），也可能已卸载。
    if (asarHeader === undefined) {
      keep[key] = versions
      unknown.push(key)
      continue
    }
    if (hasPackagedModule(asarHeader, 'dsh', name)) {
      keep[key] = versions
      unknown.push(key)
      continue
    }
    remove.push({ key, reason: 'not installed and not shipped with the host' })
  }

  return { keep, remove, unknown }
}

/**
 * 清理僵尸豁免。
 *
 * @param {object} options
 * @param {string} options.profileDir
 * @param {string} [options.asarPath]
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{state:'pruned'|'unchanged'|'missing'|'error', removed:object[], kept:number, unknown:string[], backup?:string, reason?:string}>}
 */
export async function pruneCompatibility({ profileDir, asarPath, dryRun = false }) {
  const path = defaultCompatPath(profileDir)
  if (!(await exists(path))) return { state: 'missing', removed: [], kept: 0, unknown: [], reason: 'no-file' }

  let exemptions
  try {
    exemptions = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    return { state: 'error', removed: [], kept: 0, unknown: [], reason: `invalid JSON: ${error?.message ?? error}` }
  }
  if (exemptions === null || typeof exemptions !== 'object' || Array.isArray(exemptions)) {
    return { state: 'error', removed: [], kept: 0, unknown: [], reason: 'not an object' }
  }

  const plan = await planCompatPrune({ profileDir, exemptions, asarPath })
  const keptCount = Object.keys(plan.keep).length
  if (plan.remove.length === 0) {
    return { state: 'unchanged', removed: [], kept: keptCount, unknown: plan.unknown }
  }
  if (dryRun) {
    return { state: 'pruned', removed: plan.remove, kept: keptCount, unknown: plan.unknown }
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = `${path}.bak-compat-prune-${stamp}`
  await copyFile(path, backup)
  await writeFile(path, `${JSON.stringify(plan.keep, null, 2)}\n`, 'utf8')
  return { state: 'pruned', removed: plan.remove, kept: keptCount, unknown: plan.unknown, backup }
}