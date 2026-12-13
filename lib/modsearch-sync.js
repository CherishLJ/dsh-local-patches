/**
 * 把 `~/.modsearch/config.json` 里的引擎选择钉到用户确认的值。
 *
 * ## 为什么需要
 *
 * modsearch 的引擎选择写在用户自己的 `~/.modsearch/config.json` 里。插件重装
 * 不碰这个文件，但**也没有任何东西守护它**：设置卡片、CLI、手动编辑都能改，
 * 改错了没有任何提示，只会表现为"搜索结果质量突然变差"。
 *
 * 2026-12-13 实测：这个文件的 `engine` 在用户没动它的情况下变成了 `tavily`
 * （原本是空，表示自动），mtime 紧跟在一次 `cordis.patch.yml` 改动之后。
 * 无论那次是谁写的，结论一样：**需要有人钉住它**。
 *
 * ## 只碰三个键
 *
 * | 键 | 类型 | 语义 |
 * | :-- | :-- | :-- |
 * | `engine` | string | 搜索引擎；空串表示自动 |
 * | `fetchEngine` | string | 抓取引擎；空串表示跟随 engine |
 * | `engines.<name>.enabled` | boolean | 该引擎是否参与自动路由 |
 *
 * **`apiKey` / `baseURL` / `keylessFetch` / `cooldown` / `bin` / `model`
 * 一律不读不写。** 密钥由用户独占，程序改写它没有任何好处，只有丢密钥的风险。
 *
 * ## 写盘方式
 *
 * 照抄 modsearch 自己的做法：先写 0600 临时文件再 rename 覆盖。这样即使写到
 * 一半断电，原文件也还是完整的；而且不会因为临时把权限放宽而泄露密钥。
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, rename, access, copyFile, unlink, stat, chmod } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

/** modsearch 的全局配置文件位置（与 dsh profile 无关，全机共用）。 */
export function defaultModsearchConfigPath(home = homedir()) {
  return join(home, '.modsearch', 'config.json')
}

/** 本模块允许触碰的顶层键。其余一律原样带过。 */
export const MANAGED_TOP_KEYS = Object.freeze(['engine', 'fetchEngine'])

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/**
 * 读配置。文件不存在或损坏时返回 undefined（调用方据此跳过）。
 *
 * @param {string} path
 * @returns {Promise<object|undefined>}
 */
export async function readModsearchConfig(path) {
  if (!(await exists(path))) return undefined
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/**
 * 算出把引擎选择改成期望值需要做的最小改动。
 *
 * @param {object} config 当前配置（会被深拷贝，不修改入参）
 * @param {object} desired 期望值
 * @param {string} [desired.engine]
 * @param {string} [desired.fetchEngine]
 * @param {string[]} [desired.disabledEngines] 这些引擎写成 enabled:false
 * @returns {{changed:boolean, changes:{path:string,from:any,to:any}[], next:object}}
 */
export function planModsearchSync(config, desired) {
  const next = JSON.parse(JSON.stringify(config ?? {}))
  const changes = []

  for (const key of MANAGED_TOP_KEYS) {
    if (desired?.[key] === undefined) continue
    const want = String(desired[key])
    const have = typeof next[key] === 'string' ? next[key] : ''
    if (have === want) continue
    next[key] = want
    changes.push({ path: key, from: have, to: want })
  }

  if (Array.isArray(desired?.disabledEngines)) {
    if (next.engines === null || typeof next.engines !== 'object' || Array.isArray(next.engines)) {
      next.engines = {}
    }
    for (const name of desired.disabledEngines) {
      const engine = next.engines[name]
      if (engine === null || typeof engine !== 'object' || Array.isArray(engine)) {
        next.engines[name] = { enabled: false }
        changes.push({ path: `engines.${name}.enabled`, from: undefined, to: false })
        continue
      }
      if (engine.enabled === false) continue
      changes.push({ path: `engines.${name}.enabled`, from: engine.enabled, to: false })
      engine.enabled = false
    }
  }

  return { changed: changes.length > 0, changes, next }
}

/**
 * 原子写：先写 0600 临时文件再 rename。
 *
 * @param {string} path
 * @param {object} value
 */
async function writeAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { await chmod(tmp, 0o600) } catch {}
  await rename(tmp, path)
}

/**
 * 把引擎选择钉到期望值。
 *
 * @param {object} options
 * @param {string} [options.configPath] 默认 {@link defaultModsearchConfigPath}
 * @param {object} options.desired
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{state:'changed'|'unchanged'|'missing'|'error', changes:object[], backup?:string, reason?:string}>}
 */
export async function syncModsearchConfig({ configPath, desired, dryRun = false }) {
  const path = configPath ?? defaultModsearchConfigPath()
  if (!(await exists(path))) return { state: 'missing', changes: [], reason: 'no-config-file' }

  const config = await readModsearchConfig(path)
  if (config === undefined) return { state: 'error', changes: [], reason: 'unreadable-or-invalid' }

  const plan = planModsearchSync(config, desired)
  if (!plan.changed) return { state: 'unchanged', changes: [] }
  if (dryRun) return { state: 'changed', changes: plan.changes }

  // 备份保留原文件的权限位，别把密钥文件的权限改松。
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = `${path}.bak-modsearch-${stamp}`
  await copyFile(path, backup)
  try {
    const info = await stat(path)
    await chmod(backup, info.mode & 0o777)
  } catch {}

  await writeAtomic(path, plan.next)
  return { state: 'changed', changes: plan.changes, backup }
}

/** 供测试清理用：删掉可能残留的临时文件。 */
export async function cleanupTempFiles(path) {
  const dir = dirname(path)
  try {
    const { readdir } = await import('node:fs/promises')
    for (const name of await readdir(dir)) {
      if (name.startsWith(`${path.split(/[\\/]/).pop()}.tmp-`)) {
        await unlink(join(dir, name)).catch(() => {})
      }
    }
  } catch {}
}