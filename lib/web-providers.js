/**
 * profile patch 层（`cordis.patch.yml`）里 `- id: web` 这一行的 provider 选择。
 *
 * ## 为什么需要它
 *
 * `@liustack/modsearch` 的 bundle 层把 `searchProvider` 设为 `modsearch`，
 * 但 profile patch 后应用、且**整体替换**目标行的 `config` —— 只要 profile
 * 里写过一次 `searchProvider: deepseek-official`，modsearch 就再也不会接管搜索。
 *
 * 2026-12-13 实测：profile 里这一行停在 `deepseek-official`（2026-10-29 为
 * WorkBuddy 搜索桥加的），导致标准 preset 的 `web_search` 走 DeepSeek Messages
 * 搜索而不是 modsearch。同一 query 对比，deepseek-official 返回三条几乎重复的
 * 页面、没有摘要；modsearch 返回官方博客 + GitHub + 生命周期站点，带摘要。
 *
 * 现在 WorkBuddy 的 `autoWebSearch` 已经是 false，当初的理由不再成立。
 *
 * ## 语义
 *
 * 只改 `searchProvider` / `fetchProvider` 两个键，**不动同一行的其他键**：
 * 那一行是 profile 的长期配置，可能有用户自己加的字段，重写整块会丢东西。
 *
 * 目标值：
 *
 *   searchProvider: modsearch   —— 搜索交给 modsearch 的引擎链
 *   fetchProvider:  http        —— 抓取留在本地：免费、不限次；
 *                                  modsearch 的云端读取与搜索共用免注册额度
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, access, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 本插件维护的 provider 选择。改这里就是改期望状态。 */
export const DESIRED_PROVIDERS = Object.freeze({
  searchProvider: 'modsearch',
  fetchProvider: 'http',
})

/** profile patch 文件名。 */
export const PATCH_FILENAME = 'cordis.patch.yml'

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/** 从一行里取出 `key: value`。返回 undefined 表示不是键值行。 */
function parseKeyValue(line) {
  const m = /^(\s*)([A-Za-z_][\w.-]*):(?:\s+(.*?))?\s*$/.exec(line)
  if (m === null) return undefined
  let value = m[3] ?? ''
  const hash = value.indexOf(' #')
  if (hash >= 0) value = value.slice(0, hash).trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1)
  }
  return { indent: m[1], key: m[2], value }
}

/**
 * 定位 `- id: web` 这一行及其 `config:` 块。
 *
 * @param {string[]} lines
 * @returns {{rowStart:number, configStart:number, configEnd:number}|undefined}
 */
export function locateWebRow(lines) {
  let rowStart = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s+id:\s*web\s*(?:#.*)?$/.test(lines[i])) { rowStart = i; break }
  }
  if (rowStart < 0) return undefined

  let rowEnd = lines.length
  for (let i = rowStart + 1; i < lines.length; i++) {
    if (/^-\s/.test(lines[i])) { rowEnd = i; break }
  }

  let configStart = -1
  for (let i = rowStart + 1; i < rowEnd; i++) {
    const kv = parseKeyValue(lines[i])
    if (kv !== undefined && kv.key === 'config' && kv.indent.length === 2) { configStart = i; break }
  }
  if (configStart < 0) return undefined

  let configEnd = rowEnd
  for (let i = configStart + 1; i < rowEnd; i++) {
    if (lines[i].trim() === '') continue
    const kv = parseKeyValue(lines[i])
    if (kv === undefined || kv.indent.length <= 2) { configEnd = i; break }
  }
  return { rowStart, configStart, configEnd }
}

/**
 * 算出把 provider 改成期望值需要做的最小改动。
 *
 * 对每个期望键：存在就改值，不存在就追加到 config 块末尾。
 *
 * @param {string} text 文件全文
 * @param {Record<string,string>} [desired]
 * @returns {{changed:boolean, changes:{key:string,from:string|null,to:string}[], text:string, reason?:string}}
 */
export function planProviderFix(text, desired = DESIRED_PROVIDERS) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let lines = text.split(/\r?\n/)
  const changes = []

  for (const [key, want] of Object.entries(desired)) {
    const located = locateWebRow(lines)
    if (located === undefined) return { changed: false, changes: [], text, reason: 'no-web-row' }
    const { configStart, configEnd } = located

    let foundAt = -1
    let current = null
    for (let i = configStart + 1; i < configEnd; i++) {
      const kv = parseKeyValue(lines[i])
      if (kv !== undefined && kv.key === key) { foundAt = i; current = kv.value; break }
    }

    if (foundAt >= 0) {
      if (current === want) continue
      const kv = parseKeyValue(lines[foundAt])
      lines[foundAt] = `${kv.indent}${key}: ${want}`
      changes.push({ key, from: current, to: want })
      continue
    }

    // 键不存在：插到 config 块最后一个非空行之后，沿用块内缩进
    let siblingIndent = '    '
    let insertAt = configStart + 1
    for (let i = configStart + 1; i < configEnd; i++) {
      const kv = parseKeyValue(lines[i])
      if (kv !== undefined) { siblingIndent = kv.indent; insertAt = i + 1 }
    }
    lines.splice(insertAt, 0, `${siblingIndent}${key}: ${want}`)
    changes.push({ key, from: null, to: want })
  }

  return { changed: changes.length > 0, changes, text: lines.join(eol) }
}

/**
 * 把 profile patch 里的 provider 选择改成期望值。
 *
 * @param {object} options
 * @param {string} options.profileDir profile 根目录
 * @param {boolean} [options.dryRun] true 时只报告不写盘
 * @param {Record<string,string>} [options.desired]
 * @returns {Promise<{state:'changed'|'unchanged'|'missing', changes:object[], backup?:string, reason?:string}>}
 */
export async function syncWebProviders({ profileDir, dryRun = false, desired = DESIRED_PROVIDERS }) {
  const file = join(profileDir, PATCH_FILENAME)
  if (!(await exists(file))) return { state: 'missing', changes: [], reason: 'no-patch-file' }

  const text = await readFile(file, 'utf8')
  const plan = planProviderFix(text, desired)
  if (plan.reason !== undefined) return { state: 'missing', changes: [], reason: plan.reason }
  if (!plan.changed) return { state: 'unchanged', changes: [] }
  if (dryRun) return { state: 'changed', changes: plan.changes }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = `${file}.bak-web-providers-${stamp}`
  await copyFile(file, backup)
  await writeFile(file, plan.text, 'utf8')
  return { state: 'changed', changes: plan.changes, backup }
}