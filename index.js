/**
 * 本地补丁管理插件。
 *
 * ## 它解决什么问题
 *
 * 这个 profile 装了 ds-bot，但它有一处需要本地改的地方：
 *
 * | 改什么 | 为什么上游不做 |
 * | --- | --- |
 * | 放开 delegation 工具的配置开关 | 上游认为子代理进度不进聊天是设计 |
 *
 * 这些改动以前散在 `~/.dsh/plugin-patches/<各一>/{apply.mjs,patch,orig}` 里，
 * 每次 `pnpm install` 升级插件都会把它们冲掉，而**没有任何东西会提醒你**。
 * 本插件把这件事收进一个可见的位置：一个查询工具 + 启动自检。
 *
 * 此外它还带一个**运行时功能**：「会话挂载即开启 Agent Teams」
 * （见 `lib/team-auto-enable.js`）。那部分与文件补丁无关，不写盘、不重启。
 *
 * ## 只做文件补丁
 *
 * ds-bot 那处是模块级 `const`，在插件加载那一刻就固化了，**没有任何运行时
 * 接口能改它** ⇒ 只能改文件，且必须重启宿主才生效。所以本插件的**文件补丁**部分
 * 不挂任何 `llm/stream` 之类的运行时钩子：那个机制原本只服务 marvis 的分类改写，
 * 而 marvis 已于 2026-11-18 弃用（上游账号级风控 `4100404` 整体拦截），
 * 相关代码与钩子一并移除。
 *
 * ## 自动自愈
 *
 * 插件加载时会调用统一自愈引擎：补丁被升级冲掉且锚点仍成立时自动重放；
 * 上游已实现时退役；锚点失效时只报告。WorkBuddy 桥的 `.env` 兜底也走同一入口。
 * 所有写入都是幂等的，DryRun 与状态工具不会写盘。
 *
 * ## 已退役：profile 配置守卫（2026-12-01）
 *
 * 曾有一条守卫自动维护 `cordis.patch.yml` 里的 `llm-subscriptions` 覆盖行，
 * 让 `antigravity` 这个 provider id 归 dsh-agy-link。**整套已退役**：
 * `dsh-plugin-subscriptions` 已从本 profile 卸载，两个插件争同一个 provider id
 * 的前提不复存在，agy-link 现在独占该路由。代码存档在
 * `retired/config-guard.js.retired`，profile 里那一行覆盖与说明注释也已清除。
 * 若日后重装 subscriptions，需要重新评估这条冲突是否回归。
 *
 * Team 模式那部分**不写盘**：它走 DSH 官方的 `agentTeams.setEnabled`，
 * 写的是会话自己的持久化事件，不是别人的 `node_modules`。
 */
import { PATCHES, patchesByPlugin } from './lib/patches.js'
import { selfHeal, APPLIED, APPLICABLE, CONFLICT, MISSING } from './lib/apply.js'
import { installTeamAutoEnable } from './lib/team-auto-enable.js'
import { detectWorkBuddyInstallRoot } from './lib/workbuddy-bridge-heal.js'
import { deployRestartSkill } from './lib/deploy-skill.js'
import { syncWebProviders } from './lib/web-providers.js'
import { readPolicy, planBundles } from './lib/policy.js'
import { pruneCompatibility } from './lib/compat-prune.js'
import { syncModsearchConfig } from './lib/modsearch-sync.js'
import { locateAppAsar } from './lib/bundle-resolvable.js'
import { readBundles } from './lib/bundle-guard.js'
import { fileURLToPath } from 'node:url'

export const name = 'local-patches'

/** 需要的能力：只有工具。缺它就不激活，而不是启动时抛错。 */
export const inject = ['tools']

/**
 * 取当前 profile 的目录。
 *
 * ## 为什么不能只读环境变量（2026-12-01 实测踩坑）
 *
 * 最初这里只认两个来源：工具的 `exec.profileDir` 与 `process.env.DSH_PROFILE_DIR`。
 * 在桌面端 profile 里**两者都不存在** —— 桌面宿主把 profile 目录作为 argv 传给
 * dsh 内核，通过服务而不是环境变量下发：
 *
 * - 工具形参 `exec` 是 `ToolExecutionInput`，字段只有
 *   `callId / rootCallId / name / schema / arguments / agent / toolSet / parent / signal`，
 *   **没有 `profileDir`**；
 * - 环境变量里只有 `DSH_SHELL` / `DSH_SESSION_ID` / `DSH_PTY_SESSION_ID`。
 *   `DSH_PROFILE` 与 `DSH_PROFILE_DIR` 是注册在**工具执行环境**（被 shell 子进程
 *   继承）里的键，不会出现在宿主的 `process.env` 里。
 *
 * 结果是本插件的两个功能都静默失效：`local_patches` 一律返回
 * 「拿不到 profile 目录」，而加载自检因为同一个空值直接跳过 —— 于是
 * **配置守卫从来不会自动补写**，补丁状态也从来没人报。
 *
 * 正确来源是 DSH 自己注入的服务 `profileContext`（`hostCtx.provide('profileContext', …)`），
 * 它带 `dir`（profile 根目录）与 `patchPath`。dshmarket 也用同一处
 * （`ctx.get('profileContext').installAnchor`）。
 *
 * 顺序：服务 → 工具形参 → 环境变量。前三者都是「宿主说它在哪」，
 * 比任何推断都可靠；取不到就返回 `undefined`，由调用方决定怎么报告。
 *
 * @param {object} ctx 插件上下文
 * @param {object} [exec] 工具执行输入
 * @returns {string|undefined} profile 根目录的绝对路径

 */
export function resolveProfileDir(ctx, exec) {
  const fromService = (() => {
    try {
      const value = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
      return typeof value?.dir === 'string' && value.dir !== '' ? value.dir : undefined
    } catch {
      return undefined
    }
  })()
  if (fromService !== undefined) return fromService

  if (typeof exec?.profileDir === 'string' && exec.profileDir !== '') return exec.profileDir

  const fromEnv = process.env.DSH_PROFILE_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return undefined
}
/**
 * WorkBuddy 桌面端的安装根目录。
 *
 * 2026-12-05 实测：WorkBuddy 5.12.3 把真正的 Electron 主程序挪到了
 * `<root>\versions\<版本>\WorkBuddy-app.exe`，外层 `<root>\WorkBuddy.exe`
 * 变成了 launcher。桥/插件按旧布局找不到可执行文件就取不到凭据。
 *
 * 这里只给「安装根」，具体选哪个 exe 由 `lib/workbuddy-bridge-heal.js` 判定。
 */
export async function workBuddyInstallRoot() {
  return detectWorkBuddyInstallRoot()
}

/**
 * 本插件**刻意不导出 `Config`**。
 *
 * cordis 的 `resolveConfig()`（`@deepseek-ai/cordis/lib/index.js`）逻辑是：
 *
 * ```js
 * if (!runtime.Config) return config                        // 无 schema ⇒ 原样放行
 * const result = runtime.Config['~standard'].validate(config) // 有 schema ⇒ 必须实现 Standard Schema
 * ```
 *
 * 也就是「没有 Config」才是合法的「无需配置」写法；而导出 `Config = {}`
 * 会走进第二行，`{}['~standard']` 是 `undefined` ⇒ 激活时抛
 * `TypeError: Cannot read properties of undefined (reading 'validate')`，
 * 整个插件起不来（本次安装实测到的就是这条）。
 *
 * 要真的带配置就必须导出 schemastery schema（`import z from '@deepseek-ai/schemastery'`），
 * 因为它实现了 `~standard`。本插件当前无需任何配置项，故直接不导出。
 */

/** 状态中文名，供工具输出与日志共用。 */
const STATE_TEXT = {
  [APPLIED]: '已应用',
  [APPLICABLE]: '待应用（上游原版）',
  [CONFLICT]: '冲突（锚点不匹配，未改动）',
  [MISSING]: '未安装',
}

/** 把一次 runPlugin 的结果压成一行可读文本。 */
function formatResults(results) {
  return results
    .map((item) => {
      const state = STATE_TEXT[item.state] ?? item.state
      const detail =
        item.state === CONFLICT && Array.isArray(item.broken) && item.broken.length > 0
          ? `（锚点命中异常：${item.broken.map((b) => `#${b.index} find×${b.hits}`).join(', ')}）`
          : ''
      return `${item.title} [${item.file}] — ${state}${detail}`
    })
    .join('\n')
}

export function apply(ctx, _config) {
  // ── 运行时功能：会话挂载即开启 Agent Teams ──────────────────────────────
  //
  // 放在工具注册之前，因为它的 `agent/created` 监听器要尽早挂上 ——
  // 监听器在插件加载时注册，早一个回合就早一个会话能拿到 Team 模式。
  const team = installTeamAutoEnable(ctx)

  // ── 查询 / 应用工具 ────────────────────────────────────────────────────
  ctx.tools.register({
    name: 'local_patches',
    description:
      'Report or re-apply this profile\'s local patches, and report everything else this plugin guards. '
      + 'Without "apply" it only reports; with apply=true it writes pending ds-bot patches (a conflicting patch is never written and must be re-based by hand). '
      + 'The report also covers the declarative policy state (bundles, web providers, search engines, compatibility), Agent Teams auto-enable per live root Session, and stale version exemptions. Read-only unless apply=true.',
    parameters: {
      type: 'object',
      properties: {
        apply: {
          type: 'boolean',
          description:
            'Write the patches that are safe to apply. Omit to only report the current state of every patch.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          plugin: { type: 'string' },
          state: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['plugin', 'state', 'detail'],
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const dryRun = args?.apply !== true
      const profileDir = resolveProfileDir(ctx, exec)
      if (profileDir === undefined) {
        return {
          plugin: 'local-patches',
          state: 'error',
          detail: '拿不到 profile 目录：宿主没有提供 profileContext 服务，'
            + '工具输入与环境变量也都没有 dir。本工具只在带 profile 的宿主里可用。',
        }
      }

      const targets = []
      for (const [, list] of patchesByPlugin()) targets.push(...list)
      const summary = await selfHeal(profileDir, targets, {
        dryRun,
        autoApply: !dryRun,
        includeBridge: true,
      })
      const lines = summary.items.map((item) => {
        const upstream = item.upstream ? ` · 上游 ${item.upstream.installed || '?'} → ${item.upstream.state}` : ''
        return `- ${item.title}：${item.action}${upstream}${item.detail ? `（${item.detail}）` : ''}`
      })
      const worst = summary.conflicts.length > 0
        ? CONFLICT
        : summary.items.some((item) => item.action === 'would-apply' || item.action === 'would-repair')
          ? APPLICABLE
          : APPLIED
      // ── 策略状态（只报告；写盘在加载时已做过） ────────────────────────
      const policy = await readPolicy(profileDir)
      const policyLines = []
      if (policy.present) {
        policyLines.push(`来源：${policy.source}${policy.legacyIgnored ? "（旧 bundle-policy.json 已不生效）" : ""}`)
        if (policy.error !== undefined) policyLines.push(`! 解析失败：${policy.error}`)
        const currentBundles = await readBundles(profileDir)
        const bundlePlan = planBundles({ current: currentBundles, policy: policy.bundles })
        if (bundlePlan.toAdd.length > 0) policyLines.push(`待补 bundle：${bundlePlan.toAdd.join("、")}`)
        if (bundlePlan.toRemove.length > 0) policyLines.push(`待剔 bundle：${bundlePlan.toRemove.join("、")}`)
        if (bundlePlan.conflicts.length > 0) policyLines.push(`! 冲突（同名同时在 enabled 与 disabled，按 disabled 处理）：${bundlePlan.conflicts.join("、")}`)
        if (policy.web.searchProvider !== undefined) policyLines.push(`web：searchProvider=${policy.web.searchProvider}，fetchProvider=${policy.web.fetchProvider ?? "(未声明)"}`)
        if (policy.search.engine !== undefined || Array.isArray(policy.search.disabledEngines)) {
          const parts = []
          if (policy.search.engine !== undefined) parts.push(`engine=${JSON.stringify(policy.search.engine)}`)
          if (policy.search.fetchEngine !== undefined) parts.push(`fetchEngine=${JSON.stringify(policy.search.fetchEngine)}`)
          if (Array.isArray(policy.search.disabledEngines)) parts.push(`禁用 ${policy.search.disabledEngines.join("、")}`)
          policyLines.push(`search：${parts.join("，")}`)
        }
        if (policy.compatibility.pruneStale === true) policyLines.push("compatibility：pruneStale 已启用")
        if (policyLines.length === 1) policyLines.push("（无待办，当前状态已符合声明）")
      } else {
        policyLines.push("（无 patcher-policy.json，策略同步未启用）")
      }

      // ── Agent Teams 自动开启状态 ──────────────────────────────────────
      const teamLines = []
      {
        const agentTeams = typeof ctx.get === "function" ? ctx.get("agentTeams") : undefined
        const subagents = typeof ctx.get === "function" ? ctx.get("subagents") : undefined
        const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined
        if (agentTeams === undefined || subagents === undefined) {
          teamLines.push("（本 profile 无 Agent Teams 服务，自动开启未激活）")
        } else {
          let list = []
          try { list = agents?.list?.() ?? [] } catch { list = [] }
          const rows = []
          for (const agent of list) {
            let isRoot = false
            try { isRoot = subagents.rootOf(agent) === agent } catch { isRoot = false }
            if (!isRoot) continue
            let on = false
            try { on = agentTeams.isEnabled(agent) === true } catch { on = false }
            rows.push({ id: agent.session?.id ?? agent.id, on })
          }
          const off = rows.filter((row) => !row.on)
          const s = team.stats
          teamLines.push(`根会话 ${rows.length} 个，Team 已开 ${rows.length - off.length} 个，未开 ${off.length} 个`)
          teamLines.push(`本插件统计：见到 ${s.seen}，开启 ${s.enabled}，原本已开 ${s.alreadyOn}，失败 ${s.failed}`)
          if (off.length > 0) teamLines.push(`! 未开启：${off.map((row) => row.id).join("、")}`)
        }
      }

      const extra = [
        "## 策略",
        policyLines.join("\n"),
        "",
        "## Agent Teams",
        teamLines.join("\n"),
      ].join("\n")

      const header = dryRun
        ? '以下为当前状态（未改动任何文件）。设置 apply=true 执行安全自愈。'
        : '已执行自愈，以下为实际结果。'
      return {
        plugin: 'local-patches',
        state: worst,
        detail: `${header}\n\n${lines.join('\n')}\n\n${extra}`,
      }
    },
  })

  // ── 加载时自愈：版本感知 + 自动重放 ──────────────────────────────────
  //
  // 过去这里是「只报告，不写盘」：插件被升级冲掉补丁后，要等人跑一次
  // local_patches 才会写回去。事实是「补丁被插件安装冲掉」是**每天**都会
  // 发生的常规事件（维护脚本每天更新插件），不该每天都等人来救。
  //
  // 现在加载时自动做三件事（见 `lib/apply.js` 的 `selfHeal`）：
  //
  // 1. **版本感知**：判定上游是否已经自己实现了同样的功能 → 实现了就退役；
  // 2. **自动重放**：补丁被冲掉且锚点仍成立 → 直接写回去；
  // 3. **冲突不上手**：锚点失效 → 只报告，等人 rebase（硬打会写出坏 JS）。
  const profileDir = resolveProfileDir(ctx)
  if (profileDir !== undefined) {
    /*
     * `restart-desktop` 技能随插件一起分发：它承载了重启前修复钩子
     * （`-PreRelaunchScript`），而 bundle 守卫只能在「进程已停、尚未拉起」
     * 之间执行。技能此前只存在于 ~/.agents/skills，不在任何 git 仓库里 ——
     * 换台机器就失效。这里每次加载按 VERSION 闸部署（同版本跳过）。
     */
    void deployRestartSkill({
      pluginRoot: fileURLToPath(new URL('.', import.meta.url)),
    }).then((deployed) => {
      if (deployed.action === 'installed' || deployed.action === 'updated') {
        const sink = ctx.logger?.info ?? ctx.logger?.('info')
        if (typeof sink === 'function') sink.call(ctx.logger, `local-patches: restart-desktop 技能已部署（${deployed.action}，${deployed.files} 个文件）-> ${deployed.to}`)
      }
    }).catch((error) => {
      const sink = ctx.logger?.warn ?? ctx.logger?.('warn')
      if (typeof sink === 'function') sink.call(ctx.logger, `local-patches: restart-desktop 技能部署失败：${error?.message ?? error}`)
    })


    /*
     * 策略驱动的四域同步。
     *
     * 用户在 `patcher-policy.json` 里声明过的意图，每次加载校验一次：
     *
     *   bundles       —— 必须开 / 必须关的 bundle
     *   web           —— web 行的 searchProvider / fetchProvider
     *   search        —— ~/.modsearch/config.json 的 engine / fetchEngine / 引擎开关
     *   compatibility —— 清掉已卸载包的僵尸版本豁免
     *
     * 没有策略文件的域一律跳过（行为与没有这个功能时完全一致）。
     * 只有真的不一致才写盘，一致则零写入。
     */
    void (async () => {
      const policy = await readPolicy(profileDir)
      if (!policy.present) return

      const notes = []

      // --- web provider ---
      if (policy.web.searchProvider !== undefined || policy.web.fetchProvider !== undefined) {
        const r = await syncWebProviders({ profileDir, desired: policy.web })
        if (r.state === "changed") {
          notes.push(`web provider → ${r.changes.map((c) => `${c.key}=${c.to}`).join(", ")}`)
        }
      }

      // --- modsearch 引擎选择 ---
      if (policy.search.engine !== undefined
          || policy.search.fetchEngine !== undefined
          || Array.isArray(policy.search.disabledEngines)) {
        const r = await syncModsearchConfig({ desired: policy.search })
        if (r.state === "changed") {
          notes.push(`modsearch → ${r.changes.map((c) => `${c.path}=${JSON.stringify(c.to)}`).join(", ")}`)
        } else if (r.state === "error") {
          notes.push(`modsearch 同步失败：${r.reason}`)
        }
      }

      // --- 僵尸版本豁免 ---
      if (policy.compatibility.pruneStale === true) {
        const r = await pruneCompatibility({ profileDir, asarPath: locateAppAsar() })
        if (r.state === "pruned") {
          notes.push(`compatibility 清理 ${r.removed.length} 条僵尸豁免（${r.removed.map((x) => x.key).join(", ")}）`)
        }
      }

      if (notes.length > 0) {
        const line = `local-patches: 策略已校正 —— ${notes.join("；")}；需要重启 DSH 宿主生效。`
        const sink = ctx.logger?.warn ?? ctx.logger?.("warn")
        if (typeof sink === "function") sink.call(ctx.logger, line)
      }
    })().catch((error) => {
      const sink = ctx.logger?.warn ?? ctx.logger?.("warn")
      if (typeof sink === "function") sink.call(ctx.logger, `local-patches: 策略同步失败：${error?.message ?? error}`)
    })

    void (async () => {
      const targets = []
      for (const [, list] of patchesByPlugin()) targets.push(...list)
      const summary = await selfHeal(profileDir, targets, { includeBridge: true })
      const notable = summary.items.filter((o) => !['noop', 'already-correct', 'retired-skip'].includes(o.action))
      if (notable.length > 0 || summary.restartRequired) {
        // ⚠️ 拼接成一条完整字符串再交给 logger，不用 printf 占位符形式：
        //    Cordis 的 logger 签名在各版本间不一致（有的接受 `(level)` 返回
        //    格式化函数，有的是 `ctx.logger.warn`），直接传 `%d/%s` 只会把
        //    占位符原样打进日志。这里把选择器收紧到 `warn` 这一个具体方法。
        const line = `local-patches: 自愈完成 —— ${notable
          .map((o) => `${o.title}：${o.action}${o.detail ? `（${o.detail}）` : ''}`)
          .join('；')}${summary.restartRequired ? '；需要重启 DSH 宿主生效' : ''}。`
        const sink = ctx.logger?.warn ?? ctx.logger?.('warn')
        if (typeof sink === 'function') sink.call(ctx.logger, line)
      }
    })().catch(() => {
      // 自愈失败不影响插件本身可用 —— 它只是补丁维护，不是功能。
    })
  }
}
