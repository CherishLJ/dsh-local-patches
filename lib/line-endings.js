/**
 * WorkBuddy 插件包的换行符归一化。
 *
 * ## 为什么需要它
 *
 * `workbuddy-to-dsh` 的桥进程用**脚本内容**算构建指纹：
 *
 *   sha256(bridge/workbuddy-bridge.mjs).slice(0, 16)
 *
 * 插件侧则用**本地磁盘上同一个文件**算期望值。两边算出不同哈希时，插件就
 * 报「桥进程还是旧构建」。这在 WSL + Windows 组合下是**必然**发生的：
 *
 * | 侧 | 依赖形式 | 换行符 |
 * | --- | --- | --- |
 * | Windows | `git+https://`（git checkout，受 `core.autocrlf` 影响） | CRLF |
 * | WSL | `github:`（codeload tarball） | LF |
 *
 * 两边代码同源（同一个 tag / commit），但字节不同 → 指纹不同 → 误报。
 * 真正被判定为「旧构建」的桥其实是刚装好的新桥，而提示里的「重启桥」在
 * 纯客户端侧（`autoStart: false`）根本无法执行 —— 桥在另一台机器上。
 *
 * ## 本模块做什么
 *
 * 把插件目录下的文本文件统一成 LF，使 Windows 侧的指纹与 tarball 一致。
 *
 * ## 为什么用「归一化」而不是「改依赖形式」
 *
 * 依赖形式（`github:` vs `git+https://`）由市场/pnpm 决定，本插件不该去改
 * 用户的 package.json；而换行符只是 checkout 的副产物，归一化它既达到目的，
 * 又不影响任何逻辑。
 *
 * ## 为什么排除二进制
 *
 * 只处理能安全解码为 UTF-8 的文本文件；含 NUL 字节的按二进制跳过。
 */
import { readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { join, extname } from 'node:path'

export const WORKBUDDY_PLUGIN = 'workbuddy-to-dsh'

/** 只处理这些扩展名；其余一律不动。 */
const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.json', '.jsonc', '.yml', '.yaml', '.md', '.txt', '.example', '.env',
  '.css', '.html', '.htm', '.svg', '.sh', '.cmd', '.ps1', '.toml', '.ini',
])

const MAX_BYTES = 8 * 1024 * 1024

function looksBinary(buffer) {
  const limit = Math.min(buffer.length, 4096)
  for (let i = 0; i < limit; i += 1) if (buffer[i] === 0) return true
  return false
}

async function collectTextFiles(root) {
  const out = []
  const walk = async (dir) => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      const ext = extname(entry.name).toLowerCase()
      if (!TEXT_EXTENSIONS.has(ext) && !entry.name.startsWith('.env')) continue
      out.push(full)
    }
  }
  await walk(root)
  return out
}

/**
 * 把插件目录下的 CRLF 文本文件归一化成 LF。
 *
 * @param {string} pluginDir 插件根目录（node_modules/workbuddy-to-dsh）
 * @param {object} [options]
 * @param {boolean} [options.dryRun] true 时只统计不写盘
 * @returns {Promise<{converted: string[], checked: number, skipped: number}>}
 *   `converted` 是**将会**被转换的文件；dry run 下它等于待转换清单。
 */
export async function normalizeLineEndings(pluginDir, { dryRun = false } = {}) {
  const converted = []
  let checked = 0
  let skipped = 0
  const files = await collectTextFiles(pluginDir)
  for (const file of files) {
    let info
    try { info = await stat(file) } catch { skipped += 1; continue }
    if (info.size > MAX_BYTES) { skipped += 1; continue }
    let buffer
    try { buffer = await readFile(file) } catch { skipped += 1; continue }
    checked += 1
    if (looksBinary(buffer)) { skipped += 1; continue }
    if (!buffer.includes(13)) continue
    const text = buffer.toString('utf8')
    const next = text.replace(/\r\n/g, '\n')
    if (next === text) continue
    if (!dryRun) await writeFile(file, next, 'utf8')
    converted.push(file)
  }
  return { converted, checked, skipped }
}
