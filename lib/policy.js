/**
 * 用户显式声明的配置意图（单一事实来源）。
 *
 * ## 为什么需要
 *
 * 推断永远有盲区。宿主丢行与用户主动关闭在 `package.json` 里形状完全一样
 * （`dependencies` 有、`node_modules` 有、`bundles` 无）；`modsearch` 的引擎
 * 选择写在用户自己的 `~/.modsearch/config.json` 里，插件重装不会碰它但也没有
 * 任何东西守护它；`compatibility.json` 里的版本豁免会随着包被卸载而变成僵尸。
 *
 * 与其让每个模块各自猜，不如让用户**说出来**：一份声明式策略文件，明确列出
 * 他确认过的配置。策略优先级最高，任何自动逻辑都不得推翻。
 *
 * ## 文件位置
 *
 * `~/.dsh/profiles/<name>/patcher-policy.json` —— 放 profile 根目录而不是插件
 * 目录，这样插件升级（pnpm 重装 node_modules）不会冲掉用户的声明。
 *
 * ```json
 * {
 *   "bundles": { "enabled": [], "disabled": ["dsh-video-storyboard"] },
 *   "web": { "searchProvider": "modsearch", "fetchProvider": "http" },
 *   "search": { "engine": "tavily", "fetchEngine": "", "disabledEngines": ["youcom"] },
 *   "compatibility": { "pruneStale": true }
 * }
 * ```
 *
 * ## 四条硬规则
 *
 * 1. **`apiKey` 永不写入策略，本插件永不改写密钥字段。** 只处理引擎选择与开关。
 * 2. 文件放 profile 根目录，插件重装冲不掉。
 * 3. **没有策略文件时，行为与没有这个模块时完全一致**（不报错、不猜测）。
 * 4. 每次加载**只读一次**，各域共用同一份解析结果。
 *
 * ## 向后兼容
 *
 * 旧版只认 `bundle-policy.json`（只有 bundles 一个域）。两个文件都在时
 * `patcher-policy.json` 优先，并在结果里报 `legacyIgnored: true`，让人看见
 * 自己留了个不再生效的旧文件。只有旧文件时照常工作，不强制迁移。
 *
 * 本模块只做纯计算与磁盘读写，调用方负责挑时机。
 */
import { readFile, writeFile, access, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 新版策略文件名（profile 根目录下）。 */
export const POLICY_FILENAME = 'patcher-policy.json'

/** 旧版策略文件名，仅为向后兼容保留。 */
export const LEGACY_POLICY_FILENAME = 'bundle-policy.json'

/** 默认策略路径。 */
export function defaultPolicyPath(profileDir) {
  return join(profileDir, POLICY_FILENAME)
}

/** 旧版策略路径。 */
export function legacyPolicyPath(profileDir) {
  return join(profileDir, LEGACY_POLICY_FILENAME)
}

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/** 把任意输入收敛成去空白、去空的字符串数组。 */
function stringList(value) {
  return Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter((item) => item !== '')
    : []
}

/** 空的策略形状。所有域都在，调用方不必判 undefined。 */
function emptyPolicy() {
  return {
    bundles: { enabled: [], disabled: [] },
    web: {},
    search: {},
    compatibility: {},
  }
}

/**
 * 读一份策略文件并归一化。
 *
 * @param {string} path
 * @returns {Promise<{policy:object, present:boolean, error?:string}>}
 */
async function readPolicyFile(path) {
  if (!(await exists(path))) return { policy: emptyPolicy(), present: false }

  let parsed
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    return { policy: emptyPolicy(), present: true, error: `invalid JSON: ${error?.message ?? error}` }
  }

  const policy = emptyPolicy()

  // 新版把 bundles 收在 `bundles` 键下；旧版（bundle-policy.json）把
  // enabled/disabled 直接放在顶层。两种都要认，否则迁移期旧文件会读空。
  if (parsed?.bundles !== undefined) {
    policy.bundles = {
      enabled: stringList(parsed.bundles?.enabled),
      disabled: stringList(parsed.bundles?.disabled),
    }
  } else if (parsed?.enabled !== undefined || parsed?.disabled !== undefined) {
    policy.bundles = {
      enabled: stringList(parsed?.enabled),
      disabled: stringList(parsed?.disabled),
    }
  }

  // web 域只接受两个已知键，其他一律忽略 —— 防止手写错别字被静默接受。
  for (const key of ['searchProvider', 'fetchProvider']) {
    const value = parsed?.web?.[key]
    if (typeof value === 'string' && value.trim() !== '') policy.web[key] = value.trim()
  }

  // search 域：engine / fetchEngine 是字符串（空串有意义，表示"自动"），
  // disabledEngines 是引擎名列表。
  for (const key of ['engine', 'fetchEngine']) {
    const value = parsed?.search?.[key]
    if (typeof value === 'string') policy.search[key] = value.trim()
  }
  if (Array.isArray(parsed?.search?.disabledEngines)) {
    policy.search.disabledEngines = stringList(parsed.search.disabledEngines)
  }

  if (typeof parsed?.compatibility?.pruneStale === 'boolean') {
    policy.compatibility.pruneStale = parsed.compatibility.pruneStale
  }

  return { policy, present: true }
}

/**
 * 读 profile 的策略。新版优先，旧版兜底。
 *
 * @param {string} profileDir profile 根目录
 * @returns {Promise<object>} 归一化后的策略，外加 present / legacyIgnored / error
 */
export async function readPolicy(profileDir) {
  const primary = await readPolicyFile(defaultPolicyPath(profileDir))
  const legacy = await readPolicyFile(legacyPolicyPath(profileDir))

  const result = {
    ...primary.policy,
    present: primary.present || legacy.present,
    source: primary.present ? POLICY_FILENAME : (legacy.present ? LEGACY_POLICY_FILENAME : null),
    legacyIgnored: primary.present && legacy.present,
  }
  if (primary.error !== undefined) result.error = primary.error
  if (legacy.error !== undefined && primary.error === undefined) result.error = legacy.error

  // 新版没有 bundles 段时，旧版的 bundles 仍然生效（迁移期两个文件并存的情况）。
  if (primary.present && legacy.present) {
    const primaryHasBundles = primary.policy.bundles.enabled.length > 0
      || primary.policy.bundles.disabled.length > 0
    if (!primaryHasBundles) result.bundles = legacy.policy.bundles
  } else if (!primary.present && legacy.present) {
    result.bundles = legacy.policy.bundles
  }

  return result
}

/**
 * 把策略与当前状态合起来，算出要补什么、要剔什么。
 *
 * @param {object} options
 * @param {string[]} options.current 当前的 bundle 列表
 * @param {{enabled:string[], disabled:string[]}} options.policy bundles 域
 * @returns {{toAdd:string[], toRemove:string[], conflicts:string[]}}
 */
export function planBundles({ current, policy }) {
  const currentSet = new Set(current.map((name) => String(name).trim()))
  const disabledSet = new Set(policy?.disabled ?? [])
  const enabledSet = new Set(policy?.enabled ?? [])

  // 同一个名字同时出现在两边 → 按 disabled 处理，但记下来让人看见。
  const conflicts = [...enabledSet].filter((name) => disabledSet.has(name))

  const toAdd = [...enabledSet].filter((name) => !disabledSet.has(name) && !currentSet.has(name))
  const toRemove = [...disabledSet].filter((name) => currentSet.has(name))

  return { toAdd, toRemove, conflicts }
}

/**
 * 写策略文件（带备份）。只用于本插件自己迁移/初始化，用户手写更常见。
 *
 * @param {object} options
 * @param {string} options.profileDir
 * @param {object} options.policy 完整策略对象
 * @param {boolean} [options.dryRun]
 * @returns {Promise<{state:'written'|'unchanged'|'dry-run', backup?:string}>}
 */
export async function writePolicy({ profileDir, policy, dryRun = false }) {
  const path = defaultPolicyPath(profileDir)
  const next = {
    bundles: {
      enabled: [...new Set(stringList(policy?.bundles?.enabled))],
      disabled: [...new Set(stringList(policy?.bundles?.disabled))],
    },
    web: { ...policy?.web },
    search: { ...policy?.search },
    compatibility: { ...policy?.compatibility },
  }
  const text = `${JSON.stringify(next, null, 2)}\n`

  if (await exists(path)) {
    try {
      if ((await readFile(path, 'utf8')) === text) return { state: 'unchanged' }
    } catch {}
  }
  if (dryRun) return { state: 'dry-run' }

  let backup
  if (await exists(path)) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    backup = `${path}.bak-${stamp}`
    await copyFile(path, backup)
  }
  await writeFile(path, text, 'utf8')
  return { state: 'written', backup }
}