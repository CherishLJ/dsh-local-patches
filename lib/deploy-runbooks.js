/**
 * 把插件自带的 runbook 部署到 `~/.dsh/docs/runbooks/`。
 *
 * ## 为什么 runbook 要放进插件仓
 *
 * 2026-12-13 之前，`~/.dsh/docs/runbooks/` 下的两份踩坑记录（约 35 KB）
 * 不在任何 git 仓库里：没有版本历史、没有备份、改错了无法回滚，
 * 内容跟代码脱节了也没人发现。
 *
 * 它们描述的是**这个插件要解决的问题**——ds-bot 授权闸门、bundle 快照守卫、
 * 策略文件边界——所以跟代码同仓是合理的：改代码时顺手改文档，发布时一起出去。
 *
 * ## 部署策略
 *
 * 按**文件内容**判断，不按版本号：
 *
 *   - 目标文件不存在 → 复制；
 *   - 内容一致 → 跳过（零写入）；
 *   - 内容不同 → **不覆盖**，只在返回值里报 `conflict`。
 *
 * 最后一条是刻意的。runbook 是给人读的笔记，用户很可能在 `~/.dsh/docs/`
 * 那份上直接写批注。自动覆盖会静默丢掉这些批注，而那正是文档最值钱的部分。
 * 冲突时由人决定保留哪一版。
 *
 * 例外：调用方显式传 `force: true` 才覆盖（供"我确认以仓库版为准"的场景）。
 */
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'

/** 插件仓里 runbook 的位置（相对插件根）。 */
export const DOCS_REL = 'docs'
/** 用户级 runbook 目录。 */
export const DOCS_TARGET_REL = join('.dsh', 'docs', 'runbooks')

/** 只有这些前缀的文件会被当作 runbook 部署。 */
const RUNBOOK_PREFIX = 'dsh-'

async function exists(path) {
  try { await stat(path); return true } catch { return false }
}

/**
 * 列出插件里要部署的 runbook。
 *
 * @param {string} pluginRoot
 * @returns {Promise<string[]>} 文件名列表
 */
export async function listRunbooks(pluginRoot) {
  const dir = join(pluginRoot, DOCS_REL)
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return [] }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(RUNBOOK_PREFIX) && name.endsWith('.md'))
    .sort()
}

/**
 * 把 runbook 部署到用户目录。
 *
 * @param {object} options
 * @param {string} options.pluginRoot 插件根目录
 * @param {string} [options.targetRoot] 覆盖目标根（默认 ~），测试用
 * @param {boolean} [options.dryRun]
 * @param {boolean} [options.force] 内容冲突时也覆盖
 * @returns {Promise<{installed:string[], updated:string[], unchanged:string[], conflicts:string[], to:string}>}
 */
export async function deployRunbooks({ pluginRoot, targetRoot, dryRun = false, force = false }) {
  const home = targetRoot || homedir()
  const target = join(home, DOCS_TARGET_REL)
  const result = { installed: [], updated: [], unchanged: [], conflicts: [], to: target }

  const names = await listRunbooks(pluginRoot)
  if (names.length === 0) return result

  if (!dryRun) await mkdir(target, { recursive: true })

  for (const name of names) {
    const source = join(pluginRoot, DOCS_REL, name)
    const dest = join(target, basename(name))

    let sourceText
    try { sourceText = await readFile(source, 'utf8') } catch { continue }

    if (!(await exists(dest))) {
      if (!dryRun) await writeFile(dest, sourceText, 'utf8')
      result.installed.push(name)
      continue
    }

    let destText
    try { destText = await readFile(dest, 'utf8') } catch { destText = undefined }
    if (destText === sourceText) {
      result.unchanged.push(name)
      continue
    }

    // 内容不同：默认不覆盖，交给用户决定。
    if (!force) {
      result.conflicts.push(name)
      continue
    }
    if (!dryRun) await writeFile(dest, sourceText, 'utf8')
    result.updated.push(name)
  }

  return result
}