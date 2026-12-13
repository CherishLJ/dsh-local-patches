/** 重启交接：客户端起来后，把原会话的续跑提示词送还给同一个 Session。 */
import { readFile, rename, rm, access } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

function dshHomeFromProfile(profileDir) {
  if (!profileDir) return ''
  try {
    const normalized = resolve(String(profileDir).trim())
    const parent = dirname(normalized)
    return basename(parent).toLowerCase() === 'profiles' ? dirname(parent) : ''
  } catch {
    return ''
  }
}

export function handoffPath(profileDir) {
  const home = process.env.DSH_HOME || dshHomeFromProfile(profileDir)
    || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
  return join(home, 'logs', 'restart-desktop', 'pending-continuation.json')
}

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/**
 * 消费一次重启交接。
 * 只有 profileDir 与交接记录一致时才处理，避免多 profile 串台。
 * @param {object} ctx Cordis 上下文
 * @param {string} profileDir 当前 profile 根目录
 * @param {object} [options]
 * @param {string} [options.file] 测试用交接文件路径
 */
export async function consumeRestartHandoff(ctx, profileDir, { file = handoffPath(profileDir) } = {}) {
  if (!(await exists(file))) return { state: 'none' }
  let handoff
  try {
    const raw = await readFile(file, 'utf8')
    // Windows PowerShell 5.1 writes a UTF-8 BOM with `-Encoding UTF8`.
    handoff = JSON.parse(raw.replace(/^\uFEFF/, ''))
  }
  catch { return { state: 'invalid', file } }
  if (handoff.version !== 1 || !handoff.sessionId || !handoff.prompt) return { state: 'invalid', file }
  const norm = (p) => String(p || '').trim().replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  if (handoff.profileDir && norm(handoff.profileDir) !== norm(profileDir)) return { state: 'other-profile', file }

  // 先claim，避免插件重复加载时重复发送。
  const claimed = `${file}.processing-${process.pid}-${Date.now()}`
  try { await rename(file, claimed) } catch { return { state: 'claim-failed', file } }

  let sessionController
  for (const delay of [0, 250, 1000, 3000, 7000, 15000, 30000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    sessionController = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    if (sessionController?.prompt) break
  }
  if (!sessionController?.prompt) {
    // 服务还没就绪：把文件还原，留给下次启动。
    await rename(claimed, file).catch(() => {})
    return { state: 'waiting', file }
  }

  try {
    await sessionController.prompt({
      requestId: randomUUID(),
      sessionId: handoff.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: handoff.prompt }],
    }, new AbortController().signal)
    await rm(claimed, { force: true }).catch(() => {})
    return { state: 'delivered', sessionId: handoff.sessionId, file }
  } catch (error) {
    const failed = `${file}.failed-${Date.now()}`
    await rename(claimed, failed).catch(() => {})
    return { state: 'failed', sessionId: handoff.sessionId, file: failed, error: error?.message ?? String(error) }
  }
}