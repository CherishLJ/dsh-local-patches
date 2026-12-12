/**
 * 把插件自带的 `restart-desktop` 技能部署到 `~/.agents/skills/`。
 *
 * ## 为什么技能要放进插件仓
 *
 * `restart-dsh-desktop.ps1` 不只是"重启客户端"：它还承载了**重启前修复**
 * 的钩子（`-PreRelaunchScript`）。桌面宿主在关闭过程中才写 profile 的
 * package.json，所以 `dsh.profile.bundles` 的修复只能在「进程已停、尚未
 * 拉起」之间做 —— 那个窗口就在这个脚本里。
 *
 * 2026-12-12 之前，这个脚本只存在于 `~/.agents/skills/restart-desktop/`，
 * 不在任何 git 仓库里。于是"插件本身能自愈"和"让它跑起来的钩子"分居两处：
 * 换台机器、或那个目录被覆盖，bundle 守卫就静默失效。WSL 侧的
 * `skills/restart-dsh-wsl/` 一直在仓库里，Windows 侧缺了这一块。
 *
 * ## 部署策略
 *
 * 用 `VERSION` 文件做版本闸：仓库版本**高于**已部署版本才覆盖，避免每次
 * 加载都重写用户可能手动调过的脚本；版本相同则跳过。
 */
import { readFile, writeFile, mkdir, readdir, stat, copyFile } from 'node:fs/promises'
import { join, dirname, relative } from 'node:path'
import { homedir } from 'node:os'

/** 插件仓里技能的位置（相对插件根）。 */
export const SKILL_REL = join('skills', 'restart-desktop')
/** 用户级技能目录。 */
export const SKILL_TARGET_REL = join('.agents', 'skills', 'restart-desktop')

function compareVersions(a, b) {
  const aa = String(a).trim().split(/[^0-9]+/).filter(Boolean).map(Number)
  const bb = String(b).trim().split(/[^0-9]+/).filter(Boolean).map(Number)
  for (let i = 0; i < Math.max(aa.length, bb.length); i += 1) {
    const d = (aa[i] ?? 0) - (bb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

async function readVersion(dir) {
  try { return (await readFile(join(dir, 'VERSION'), 'utf8')).trim() } catch { return '' }
}

async function listFiles(root) {
  const out = []
  const walk = async (dir) => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { await walk(full); continue }
      if (entry.isFile()) out.push(full)
    }
  }
  await walk(root)
  return out
}

/**
 * 把插件内的技能部署到用户技能目录。
 *
 * @param {object} options
 * @param {string} options.pluginRoot 插件根目录（node_modules/@local/local-patches）
 * @param {string} [options.targetRoot] 覆盖目标根（默认 ~）
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{action:string, from:string, to:string, files:number}>}
 */
export async function deployRestartSkill({ pluginRoot, targetRoot, dryRun = false }) {
  const source = join(pluginRoot, SKILL_REL)
  const home = targetRoot || homedir()
  const target = join(home, SKILL_TARGET_REL)

  let sourceStat
  try { sourceStat = await stat(source) } catch {
    return { action: 'source-missing', from: source, to: target, files: 0 }
  }
  if (!sourceStat.isDirectory()) {
    return { action: 'source-missing', from: source, to: target, files: 0 }
  }

  const sourceVersion = await readVersion(source)
  const targetVersion = await readVersion(target)
  if (targetVersion && compareVersions(sourceVersion, targetVersion) <= 0) {
    return { action: 'up-to-date', from: source, to: target, files: 0 }
  }
  if (dryRun) {
    const files = await listFiles(source)
    return { action: targetVersion ? 'would-update' : 'would-install', from: source, to: target, files: files.length }
  }

  const files = await listFiles(source)
  for (const file of files) {
    const rel = relative(source, file)
    const dest = join(target, rel)
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(file, dest)
  }
  await writeFile(join(target, 'VERSION'), `${sourceVersion}\n`, 'utf8')
  return { action: targetVersion ? 'updated' : 'installed', from: source, to: target, files: files.length }
}
