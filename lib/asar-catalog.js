/**
 * 读 DSH 的 `app.asar` 归档目录树，判断一个包是否由宿主自带。
 *
 * ## 为什么需要
 *
 * 本机 28 个 bundle 里有 17 个是宿主自带的（`dsh-base`、`dsh-web-app`、
 * `dsh-experimental-*` 等）。它们既不在 profile 的 `dependencies` 里，
 * 也不在 profile 的 `node_modules` 里 —— 都在 `app.asar` 归档内。
 * 普通 `fs.access()` 看不到归档里的路径，所以只按磁盘目录判断会把它们
 * 误判成"装不上"，进而误删用户正常的 bundle。
 *
 * `@electron/asar` 在 profile 与 runtime 里都不可用，而 asar 的头部格式
 * 是公开的、稳定的（Chromium pickle + JSON 目录表），直接读 16 字节头
 * 加一段 JSON 就够，不必引依赖。
 *
 * ## 格式
 *
 * ```
 * [0..3]   uint32  4                    （pickle 头）
 * [4..7]   uint32  payloadSize          （JSON 长度 + 4）
 * [8..11]  uint32  payloadSize + 4
 * [12..15] uint32  jsonLen              （目录表 JSON 的字节数）
 * [16..]   bytes   JSON 目录表
 * ```
 *
 * 目录表结构：`{ files: { <name>: { files: {...} } | { offset, size } } }`
 */
import { open } from 'node:fs/promises'

/** asar 头部的固定长度。 */
const HEADER_BYTES = 16

/**
 * 读出 asar 的目录表。
 *
 * @param {string} archivePath asar 文件路径
 * @returns {Promise<object|undefined>} 目录表；读不到或格式不对时返回 undefined
 */
export async function readAsarHeader(archivePath) {
  let fh
  try {
    fh = await open(archivePath, 'r')
    const head = Buffer.alloc(HEADER_BYTES)
    const { bytesRead } = await fh.read(head, 0, HEADER_BYTES, 0)
    if (bytesRead < HEADER_BYTES) return undefined
    const jsonLen = head.readUInt32LE(12)
    if (jsonLen <= 0 || jsonLen > 64 * 1024 * 1024) return undefined
    const buf = Buffer.alloc(jsonLen)
    await fh.read(buf, 0, jsonLen, HEADER_BYTES)
    return JSON.parse(buf.toString('utf8'))
  } catch {
    return undefined
  } finally {
    if (fh !== undefined) await fh.close().catch(() => {})
  }
}

/**
 * 在目录表里按路径逐段下钻。
 *
 * @param {object} header asar 目录表
 * @param {string[]} segments 路径段，例如 `['dsh', 'node_modules', '@deepseek-ai', 'dsh-base']`
 * @returns {boolean} 该路径是否存在
 */
function hasPath(header, segments) {
  let node = header
  for (const segment of segments) {
    const files = node?.files
    if (files === null || typeof files !== 'object') return false
    if (!Object.prototype.hasOwnProperty.call(files, segment)) return false
    node = files[segment]
  }
  return true
}

/**
 * 判断一个 npm 包名是否存在于 asar 归档的某个 `node_modules` 下。
 *
 * @param {object} header asar 目录表
 * @param {string} baseDir 归档内的 `node_modules` 所在目录，例如 `'dsh'`
 * @param {string} name npm 包名（可带 scope）
 * @returns {boolean}
 */
export function hasPackagedModule(header, baseDir, name) {
  const text = String(name ?? '').trim()
  if (!text) return false
  const segments = [...(baseDir ? baseDir.split('/') : []), 'node_modules', ...text.split('/')]
  return hasPath(header, segments)
}