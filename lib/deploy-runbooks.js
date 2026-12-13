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
 * **仓库版是唯一事实来源。** 目标文件内容不一致就覆盖。
 *
 * `~/.dsh/docs/runbooks/` 是阅读位置，不是编辑位置。要改就改仓库里的，
 * 重新加载后自动同步过去。这样只有一份内容需要维护，不会出现
 * 「两份文件到底哪份是新的」这种问题。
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
 * 把 runbook 部署到用户目录，内容不一致即覆盖。
 *
 * @param {object} options
 * @param {string} options.pluginRoot 插件根目录
 * @param {string} [options.targetRoot] 覆盖目标根（默认 ~），测试用
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{installed:string[], updated:string[], unchanged:string[], to:string}>}
 */
export async function deployRunbooks({ pluginRoot, targetRoot, dryRun = false }) {
  const home = targetRoot || homedir()
  const target = join(home, DOCS_TARGET_REL)
  const result = { installed: [], updated: [], unchanged: [], to: target }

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

    if (!dryRun) await writeFile(dest, sourceText, 'utf8')
    result.updated.push(name)
  }

  return result
}