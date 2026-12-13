/**
 * bundle 是否**真的能解析**——用于判定快照里的条目该不该恢复。
 *
 * ## 为什么需要
 *
 * 2026-12-13 实测：`dsh-notify-me` 被用户卸载（`dependencies` 与
 * `node_modules` 都删了），但 `last-good-bundles.json` 里还留着它。
 * `repairBundles()` 把快照当权威清单，判定它"曾经在、现在不在"就加回
 * `dsh.profile.bundles`；写回快照时又把这条孤儿固化 —— 于是每次重启都
 * 恢复一次，宿主解析失败，插件页报
 * `cannot resolve profile bundle "dsh-notify-me"`。
 *
 * 快照的语义应该是「上次**验证通过且确实能解析**的 bundle」，不是
 * 「曾经出现过的名字」。「曾经在」不等于「现在应该恢复」。
 *
 * ## 三条判定
 *
 * 一个 bundle 能被宿主解析，只要满足任一：
 *
 *   1. 在 profile 的 `dependencies` 里 —— pnpm 管它；
 *   2. profile 的 `node_modules/<name>/package.json` 存在 —— 已经装好；
 *   3. DSH 的 `app.asar` 归档里有它 —— 宿主自带。
 *
 * 第 3 条不能省：本机 28 个 bundle 里有 17 个是宿主自带的，它们既不在
 * `dependencies` 也不在 profile 的 `node_modules` 里。只按磁盘判断会把
 * 它们误判成"装不上"，进而误删用户正常的 bundle。
 */
import { readFile, access } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readAsarHeader, hasPackagedModule } from './asar-catalog.js'

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/**
 * 读取一个 package.json 的 `dependencies` 键名集合。
 *
 * @param {string} packageJsonPath
 * @returns {Promise<Set<string>>} 读不到时返回空集合
 */
export async function readDependencyNames(packageJsonPath) {
  try {
    const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'))
    const deps = pkg?.dependencies
    return deps !== null && typeof deps === 'object' && !Array.isArray(deps)
      ? new Set(Object.keys(deps))
      : new Set()
  } catch {
    return new Set()
  }
}

/**
 * 定位 DSH 的 `app.asar`。
 *
 * 从可执行文件路径推导：`<install>/resources/app.asar`。
 *
 * @param {object} options
 * @param {string} [options.exePath] DSH 可执行文件；缺省读环境变量
 * @param {string} [options.resourcesDir] 直接给 `resources` 目录
 * @returns {string|undefined}
 */
/**
 * 定位 DSH 的 `app.asar`。
 *
 * 重启钩子跑在独立 PowerShell 里，`DSH_APP_EXECUTABLE` 通常不存在，
 * 所以按顺序探测：显式参数 → 环境变量 → 常见安装目录。
 *
 * 探测失败返回 undefined，调用方据此退化成「不清理孤儿」——
 * 误删用户正常 bundle 比漏修危险得多。
 */
export function locateAppAsar({ exePath, resourcesDir } = {}) {
  if (resourcesDir) {
    const direct = join(resourcesDir, 'app.asar')
    if (existsSync(direct)) return direct
  }

  const exe = exePath ?? process.env.DSH_APP_EXECUTABLE
  if (exe) {
    const fromExe = join(exe, '..', 'resources', 'app.asar')
    if (existsSync(fromExe)) return fromExe
  }

  const roots = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'DeepSeek Harness'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, '(x86)', 'DeepSeek Harness'),
  ].filter(Boolean)

  for (const root of roots) {
    const candidate = join(root, 'resources', 'app.asar')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * 判断一个 bundle 名是否可能被解析到。
 *
 * @param {object} options
 * @param {string} options.name bundle 包名
 * @param {string} options.profileDir profile 根目录
 * @param {Set<string>} [options.dependencies] profile 的 dependencies 键名；缺省时现读
 * @param {object} [options.asarHeader] 已读好的 asar 目录表；缺省时按 asarPath 现读
 * @param {string} [options.asarPath] DSH 的 app.asar 路径
 * @returns {Promise<boolean>}
 */
export async function isResolvableBundle({ name, profileDir, dependencies, asarHeader, asarPath }) {
  const text = String(name ?? '').trim()
  if (!text) return false

  const deps = dependencies ?? (await readDependencyNames(join(profileDir, 'package.json')))
  if (deps.has(text)) return true

  if (await exists(join(profileDir, 'node_modules', text, 'package.json'))) return true

  const header = asarHeader ?? (asarPath !== undefined ? await readAsarHeader(asarPath) : undefined)
  if (header !== undefined && hasPackagedModule(header, 'dsh', text)) return true

  return false
}

/**
 * 把一批 bundle 名分成「能解析」与「不能解析」两组。
 *
 * @param {object} options
 * @param {string[]} options.names
 * @param {string} options.profileDir
 * @param {string} [options.asarPath] DSH 的 app.asar 路径
 * @returns {Promise<{resolvable:string[], unresolvable:string[]}>}
 */
export async function partitionResolvable({ names, profileDir, asarPath }) {
  const deps = await readDependencyNames(join(profileDir, 'package.json'))
  const asarHeader = asarPath !== undefined ? await readAsarHeader(asarPath) : undefined
  const resolvable = []
  const unresolvable = []
  for (const name of names) {
    const ok = await isResolvableBundle({ name, profileDir, dependencies: deps, asarHeader })
    ;(ok ? resolvable : unresolvable).push(name)
  }
  return { resolvable, unresolvable }
}