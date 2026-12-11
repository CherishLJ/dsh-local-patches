/** WorkBuddy 本机桥的临时兜底：新布局探测、.env 修复、上游适配后退役。 */
import { readFile, writeFile, access, mkdir, readdir } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { normalizeLineEndings } from './line-endings.js'

export const WORKBUDDY_PLUGIN = 'workbuddy-to-dsh'
export const pluginRoot = (profileDir) => join(profileDir, 'node_modules', WORKBUDDY_PLUGIN)
export const envFilePath = (profileDir) => join(pluginRoot(profileDir), '.env')

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

function compareVersions(a, b) {
  const aa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number)
  const bb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number)
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    const d = (aa[i] ?? 0) - (bb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** 上游是否已适配 versions/<ver>/WorkBuddy-app.exe 布局。 */
export async function upstreamAdapted(profileDir) {
  const files = [
    join(pluginRoot(profileDir), 'lib', 'find-workbuddy.mjs'),
    join(pluginRoot(profileDir), 'bridge', 'workbuddy-bridge.mjs'),
  ]
  for (const file of files) {
    try {
      const source = await readFile(file, 'utf8')
      const hasAppExe = /WorkBuddy-app(?:\.exe)?/i.test(source)
      const hasVersionedLayout = /['"`]versions['"`]/i.test(source)
        && /(?:join|resolve)\([^)]*versions/i.test(source)
      if (hasAppExe && hasVersionedLayout) return true
    } catch {}
  }
  return false
}

/** 从显式环境变量或默认安装位置推导 WorkBuddy 安装根。 */
export async function detectWorkBuddyInstallRoot() {
  const explicit = process.env.WORKBUDDY_INSTALL_ROOT
  if (explicit && await exists(explicit)) return explicit
  const exe = process.env.WORKBUDDY_APP_EXECUTABLE
  if (exe && await exists(exe)) {
    const parent = dirname(exe)
    if (basename(dirname(parent)).toLowerCase() === 'versions') return dirname(dirname(parent))
    return parent
  }
  const candidates = []
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy'))
  if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'WorkBuddy'))
  for (const candidate of candidates) if (await exists(candidate)) return candidate
  return candidates[0] ?? ''
}

/** 找到真正的 Electron 主程序；版本按数字 semver 排序。 */
export async function detectRealExe(installRoot) {
  if (!installRoot) return ''
  const versionsDir = join(installRoot, 'versions')
  if (await exists(versionsDir)) {
    let versions = []
    try {
      versions = (await readdir(versionsDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort(compareVersions)
        .reverse()
    } catch {}
    for (const version of versions) {
      const dir = join(versionsDir, version)
      const exact = join(dir, 'WorkBuddy-app.exe')
      if (await exists(exact)) return exact
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        const app = entries.find((e) => e.isFile() && /-app\.exe$/i.test(e.name))
        if (app) return join(dir, app.name)
      } catch {}
    }
  }
  const legacy = join(installRoot, 'WorkBuddy.exe')
  return await exists(legacy) ? legacy : ''
}

export async function readEnvKey(file, key) {
  try {
    const text = await readFile(file, 'utf8')
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const body = line.replace(/^export\s+/u, '')
      const eq = body.indexOf('=')
      if (eq <= 0 || body.slice(0, eq).trim() !== key) continue
      let value = body.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
      return value
    }
  } catch {}
  return ''
}

export async function writeEnvKey(file, key, value, note = []) {
  let text = ''
  try { text = await readFile(file, 'utf8') } catch {}
  const out = []
  let replaced = false
  for (const line of text.split(/\r?\n/)) {
    const body = line.trim().replace(/^export\s+/u, '')
    if (body.startsWith(`${key}=`)) {
      if (!replaced) {
        out.push(...note, `${key}=${value}`)
        replaced = true
      }
      continue
    }
    out.push(line)
  }
  if (!replaced) {
    if (out.length && out[out.length - 1] !== '') out.push('')
    out.push(...note, `${key}=${value}`)
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${out.join('\n').replace(/\n+$/, '')}\n`, 'utf8')
}

async function removeEnvKey(file, key) {
  let text
  try { text = await readFile(file, 'utf8') } catch { return false }
  const out = []
  let removed = false
  for (const line of text.split(/\r?\n/)) {
    const body = line.trim().replace(/^export\s+/u, '')
    if (body.startsWith(`${key}=`)) {
      removed = true
      continue
    }
    if (body.startsWith('# ── local-patches 临时兜底：WorkBuddy 新布局')
      || body.startsWith('# 上游适配 versions/<ver>/WorkBuddy-app.exe 后可删除本行。')) {
      continue
    }
    out.push(line)
  }
  if (!removed) return false
  const next = `${out.join('\n').replace(/\n+$/, '')}\n`
  if (next !== text) await writeFile(file, next, 'utf8')
  return true
}

/** 评估并修复桥的客户端探测；不负责启动/重启桥。 */
export async function assessBridge({ profileDir, installRoot, dryRun = false }) {
  // 换行符归一化放在最前面：它与「上游是否已适配」无关，是纯粹的跨平台一致性修复。
  const lf = await normalizeLineEndings(pluginRoot(profileDir), { dryRun })
  const lineEndings = {
    converted: lf.converted.length,
    checked: lf.checked,
    skipped: lf.skipped,
  }
  if (await upstreamAdapted(profileDir)) {
    const envFile = envFilePath(profileDir)
    const hasOverride = Boolean(await readEnvKey(envFile, 'WORKBUDDY_APP_EXECUTABLE'))
    if (!hasOverride) {
      return { state: 'upstream-ok', detail: '上游已适配新布局，本地桥兜底已退役。', exe: '', changed: false, restartRequired: false, upstreamAdapted: true, lineEndings }
    }
    if (dryRun) {
      return { state: 'would-retire', detail: '上游已适配新布局；将删除临时 WORKBUDDY_APP_EXECUTABLE 覆盖（dry run）。', exe: '', changed: false, restartRequired: true, upstreamAdapted: true, lineEndings }
    }
    await removeEnvKey(envFile, 'WORKBUDDY_APP_EXECUTABLE')
    return { state: 'retired', detail: '上游已适配新布局，已删除临时 WORKBUDDY_APP_EXECUTABLE 覆盖；需重启 DSH 宿主生效。', exe: '', changed: true, restartRequired: true, upstreamAdapted: true, lineEndings }
  }
  const root = installRoot || await detectWorkBuddyInstallRoot()
  const envFile = envFilePath(profileDir)
  const current = await readEnvKey(envFile, 'WORKBUDDY_APP_EXECUTABLE')
  const detected = await detectRealExe(root)
  if (!detected) {
    return { state: 'needs-manual', detail: `在 ${root || '(未知安装根)'} 下找不到真实客户端 exe。`, exe: current, changed: false, restartRequired: false, upstreamAdapted: false, lineEndings }
  }
  if (current && current.toLowerCase() === detected.toLowerCase() && await exists(current)) {
    return { state: 'already-correct', detail: `.env 已指向当前客户端 exe（${basename(detected)}）。`, exe: detected, changed: false, restartRequired: false, upstreamAdapted: false, lineEndings }
  }
  if (dryRun) {
    return { state: 'would-repair', detail: `将把 WORKBUDDY_APP_EXECUTABLE 改为 ${detected}（dry run）。`, exe: detected, changed: false, restartRequired: true, upstreamAdapted: false, lineEndings }
  }
  await writeEnvKey(envFile, 'WORKBUDDY_APP_EXECUTABLE', detected, [
    '# ── local-patches 临时兜底：WorkBuddy 新布局 ───────────────',
    '# 上游适配 versions/<ver>/WorkBuddy-app.exe 后可删除本行。',
  ])
  return { state: 'repaired', detail: `已修复 WORKBUDDY_APP_EXECUTABLE=${detected}；需重启 DSH 宿主生效。`, exe: detected, changed: true, restartRequired: true, upstreamAdapted: false, lineEndings }
}