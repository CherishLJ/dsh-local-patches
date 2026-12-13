# DSH 0.3.0-rc.1 升级经验

> 记录时间：2026-12-13
> 环境：Windows 11 · DSH Desktop 0.3.0-rc.1 · ds-bot 0.4.12 · `@local/local-patches` 2.1.0
> profile：`desktop`，28 个 bundle，34 个模型工具（约 8.5k tokens/请求）

## 1. 最大的坑：ds-bot 授权指纹闸门批量禁用 bundle

### 症状

点进插件页、或每次正常升级后，一批第三方/实验性 bundle 变成"已禁用"，手动重开约 1 秒又被关回。bundle 列表从 30 掉到 17。

### 根因

`ds-bot` 的 `enforceBundleGateAlignment()`（`src/host/plugins/index.js:1878`）对每个非系统 bundle 计算内容指纹：

```
文件哈希 + 版本 + 执行层级 + 能力声明 + 槽位
```

与 `bot/state.json` 的 `plugins.consent` 比对。不匹配 → 判定 `consent-required` → 直接 `pm.setBundleEnabled(name, false)`。

设计意图是"插件变了必须重新授权"，但它**不区分用户主动更新与恶意篡改**。所以每次正常升级都会触发：

| 时间 | 禁用操作数 | 涉及 bundle |
| --- | ---: | ---: |
| 2026-12-12 16:18 | 60 | 16 |
| 2026-12-13 07:01 | 10 | 10 |
| 2026-12-13 07:04 | 23 | 15 |
| 2026-12-13 07:57 | 15 | 15 |
| 2026-12-13 08:42 | 16 | 16 |
| 2026-12-13 09:05 | 16 | 16 |
| 2026-12-13 12:11 | 16 | 14 |

（操作数 ≥ bundle 数：同一次运行里 `dshmarket` 等会被反复开关。）

12:11 那次：**11 秒内 14 个 `setBundleEnabled(false)`，每秒一个**。

### 为什么手动重开无效

`plugin-manager/changed` 事件会触发 250ms 防抖后的 `refreshBundles()` + `reconcileAll()`，再次执行同一个禁用循环。

### 修法（不改宿主代码）

`evaluateConsent()` 是三态，只有 `required` 才禁用：

```js
if (!record?.fingerprint) return { state: 'baseline' }        // 不触发
return record.fingerprint === fingerprint
  ? { state: 'granted' }
  : { state: 'required' }                                     // 触发禁用
```

**删掉 `plugins.consent` 里对应的记录** → 回到 `baseline` → 下次激活按当前字节重新记录基线。

kill-list 与不可哈希文件的判定走另一条路（`killHitForInputs()` / `hashError`），不受影响。

### 顺序是关键

**必须先清授权记录，再补 bundle 列表。** 先补列表会被下一轮 enforcement 立刻削掉。

### 已集成为 local-patches 2.1.0

- `lib/consent-resync.js` — `disabledInLastRun()` / `resyncConsent()`
- `scripts/pre-relaunch-bundles.mjs` — 先清授权、再修列表
- 挂在「进程已停、尚未拉起」窗口执行（`bot/state.json` 归 ds-bot 所有，运行中的宿主会重写）

```powershell
# 只读检查
node "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\local-patches\scripts\pre-relaunch-bundles.mjs" `
  --profile-dir "$env:USERPROFILE\.dsh\profiles\desktop" `
  --last-good "$env:USERPROFILE\.dsh\logs\daily-plugin-maintenance\last-good-bundles.json"

# 跳过授权清理，只修 bundle 行
# 加 --skip-consent
```

### 上游状态

- Issue：<https://github.com/Fei-Craft/DS-Bot/issues/3604>（P1 / area/host）
- 修复分支：`fix/3604-dsh-plugin-coexistence`（commit `530bcc7`）
- 我的 Windows 实测补充：<https://github.com/Fei-Craft/DS-Bot/issues/3604#issuecomment-7672903848>

### 诊断入口

`%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`

按 `runId` 分组，`stage: "enable"` + `enabled: false` + `phase: "settled"` 的条目就是一次禁用。

## 2. `tool-web` 被禁用不是故障

`dsh-web-app` 的 `cordis.patch.yml` 明确禁用顶层 `tool-web`：

```yaml
- id: tool-web
  disabled: true
```

它改为**按 agent preset 组合**。5 个 preset 的差异：

| preset | `tool-web` | 备注 |
| --- | --- | --- |
| standard | 有 | 完整工具集 |
| chat | 有 | 只有 tool-web |
| ptc | 有 | standard + tool-registry-ptc |
| cordis | 有 | standard + tool-cordis |
| **minimal** | **没有** | 只有 tool-fs（读写全关）+ persistent-shell + compaction |

所以看到 `web_search` 不存在时，**先查会话用的哪个 preset**：

```python
# 会话头
{"type":"session", ..., "agentPreset":"minimal"}
```

`minimal` 不给 `web_search`，与装没装搜索插件无关。

### 排查顺序

1. `ctx.get('web').searchReady(provider)` — provider 层是否就绪
2. `pm.listPlugins()` 里 `include:tool-web` 的 `enabled` / `fiberPhase`
3. 会话头 `agentPreset` 字段
4. 对应 preset 的 `presets/<name>.patch.yml` 里有没有 `tool-web`

### 注意

`ctx.get('tools').definitions()` 是**全局注册表**，包含被 preset 过滤掉的工具。要看模型真正拿到什么，必须读会话日志里的 `request/header` 事件。

## 2.4 一次自伤：修复脚本把已卸载的插件反复加回去

### 现象

插件页里 `dsh-notify-me` 一行报红：

```
dsh: cannot resolve profile bundle "dsh-notify-me" from the dsh installation or
C:\Users\15651\.dsh\profiles\desktop; run 'dsh plugin --profile desktop install'
if its dependency is not installed
```

它标记为「未运行」「未安装」，但开关是打开的。

### 根因：三环叠加

**① 用户卸载时没清快照**

`dsh-notify-me` 从 `dependencies` 和 `node_modules` 都删了，但
`last-good-bundles.json` 里还留着它。

**② 守卫把快照当权威清单**

```js
const missing = known.filter((name) => !currentSet.has(name))
```

判定它「曾经在、现在不在」→ 加回 `dsh.profile.bundles`。

**③ 写回快照时把孤儿固化**

```js
const verified = await readBundles(profileDir)   // 现在包含 dsh-notify-me
await writeFile(lastGoodPath, JSON.stringify(verified, ...))
```

于是每次重启都恢复一次，**无限循环**。

### 修法（v2.2.1）

快照的语义从「曾经出现过的名字」改成「上次**验证通过且确实能解析**的 bundle」。
恢复或保留一个条目之前，先确认它满足任一条件：

| 判定 | 含义 |
| :-- | :-- |
| 在 profile 的 `dependencies` 里 | pnpm 管它 |
| `node_modules/<name>/package.json` 存在 | 已经装好 |
| DSH 的 `app.asar` 归档里有它 | 宿主自带 |

**第三条不能省**：本机 27 个 bundle 里有 **17 个是宿主自带的**（`dsh-base`、
`dsh-web-app`、`dsh-experimental-*` 等），它们既不在 `dependencies` 也不在
profile 的 `node_modules` 里。少了这条，17 个全部被误删。

`@electron/asar` 在 profile 与 runtime 里都不可用，所以 `lib/asar-catalog.js`
直接读归档的 16 字节头 + 目录表 JSON：

```
[0..3]   uint32  4
[4..7]   uint32  payloadSize
[8..11]  uint32  payloadSize + 4
[12..15] uint32  jsonLen
[16..]   bytes   JSON 目录表
```

### 安全边界

**asar 读不到时不清理任何条目。** 那时无法区分「宿主自带」和「装不上」，
而误删用户正常 bundle 比漏修危险得多。

### 教训

**「曾经在」不等于「现在应该恢复」。** 快照机制天然记住「曾经的好状态」，
但用户的卸载意图不会被记录 —— 必须靠外部证据（包是否还在）间接推断。

同类风险见下一节。
## 2.5 快照守卫的边界：分不清「宿主丢行」和「用户关掉」

`repairBundles()` 从快照恢复丢失的 bundle 行。它能修「宿主在安装/更新时静默丢掉行」，
但**无法区分**下面两种情况 —— 两者在 `package.json` 里形状完全一样：

| 情况 | `dependencies` | `node_modules` | `dsh.profile.bundles` |
| :-- | :-- | :-- | :-- |
| 宿主丢行（**该修**） | 有 | 有 | 无 |
| 用户主动关闭（**不该修**） | 有 | 有 | 无 |

2026-12-13 实测确认这是活 bug，不是理论边界：

```js
// 快照里留着 dsh-video-storyboard（用户已关闭），dry run 结果：
would restore: ["dsh-video-storyboard"]
=> 用户关掉的插件会被强行打开吗: true
```

### 后果

用户关闭插件 → 下次重启前钩子从快照恢复它 → 关闭意图被撤销。且写回快照时
又把它固化，于是**每次重启都重新打开一次**。

### 为什么操作日志也救不了

`plugin-operations/operations.jsonl` 里 `reason: "bundle"` + `enabled: false` 的记录，
用户手动关闭与 ds-bot 授权闸门自动禁用**长得一模一样**：

```json
{ "reason": "bundle", "stage": "enable", "enabled": false,
  "phase": "settled", "application": "applied", "changed": true }
```

没有字段能标识「谁发起的」。

### 当前状态与缓解

快照在每次修复后写成 `readBundles()` 的结果，所以**关掉一次之后、只要跑过一轮修复，
快照就不再有它**，下一轮不会再被打开。真正危险的窗口是「关闭 → 立即重启」这一轮。

本机 2026-12-13 实测状态：快照 27 项与 bundle 列表完全一致，
`dsh-video-storyboard` 不在快照里 —— 已越过危险窗口。

### 判断自己有没有踩到

```powershell
# 已安装但已关闭的包
$j = Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\package.json" -Raw | ConvertFrom-Json
$deps = @($j.dependencies.PSObject.Properties.Name)
$bundles = @($j.dsh.profile.bundles)
$deps | Where-Object { $bundles -notcontains $_ }

# 这些包有没有出现在快照里（出现了就是踩到了）
$lg = @(Get-Content "$env:USERPROFILE\.dsh\logs\daily-plugin-maintenance\last-good-bundles.json" -Raw | ConvertFrom-Json)
($deps | Where-Object { $bundles -notcontains $_ }) | Where-Object { $lg -contains $_ }
```

第二条命令**有输出就说明下次重启会把它们打开**。修法：从快照里删掉那些条目。

### 已经彻底修了：声明式策略（v2.3.0）

与其继续推断，不如让用户**说出来**。profile 根目录放一份 `bundle-policy.json`：

```json
{
  "enabled": [],
  "disabled": ["dsh-video-storyboard", "dsh-notify-me"]
}
```

| 字段 | 语义 |
| :-- | :-- |
| `enabled` | 必须开。即使不在快照里也补上（仍过可解析性校验） |
| `disabled` | 必须关。不从快照恢复，已在列表里的剔除 |

规则：

- **策略优先级最高**，任何自动逻辑都不得推翻
- `disabled` 优先于 `enabled`；同名两边都有时按 `disabled` 处理并在
  `policyConflicts` 里报出来
- 放 **profile 根目录**而非插件目录 —— pnpm 重装 `node_modules` 冲不掉它
- 没有策略文件时行为与之前完全一致
- 策略里 `enabled` 的条目仍要过可解析性校验；装不上就落进 `skippedUnresolvable`，
  而不是硬塞进列表让宿主报错

修复结果的 JSON 新增 `policyPresent` / `policyAdded` / `policyRemoved` /
`policyConflicts` 四个字段，用来确认策略真的生效了。

**回归验证**：快照里重新塞入 `dsh-video-storyboard`，修复结果 `would restore: []`
—— 已关闭的插件不再被打开。

### 为什么这是必要的（而不是可选）

可解析性校验只能证明「包还在」，证明不了「用户想要它开」。操作日志只能证明
「有人改了」，证明不了「谁改的」。两条路都堵死，唯一可靠的信息源是用户自己的声明。

### 早期方案（未采用）

曾考虑用「最近一轮 run 里有 install/remove 操作」来区分宿主丢行与用户关闭。
问题是判定依赖日志格式，日志被轮转或清空时会退化成「不修复」——
把正确性寄托在一份会被清理的日志上，不如让用户显式声明。
### 如果要彻底修

可用的鉴别信号只有「最近的安装/更新操作」——宿主丢行发生在 install/update 期间，
而用户关闭不会。把恢复条件从「快照有、当前没有」收紧为「快照有、当前没有、
**且最近一轮 run 里有 install/remove 操作**」，能覆盖宿主丢行而不误碰用户意图。

代价：判定依赖日志格式，日志被轮转或清空时会退化成「不修复」。尚未实施。
## 2.6 三条自我修正（2026-12-13 整理 patcher 时踩的）

这一节记的不是宿主的问题，是**我自己在修宿主问题时犯的错**。共同点：改动看起来做完了，
实际上要么多余、要么没接上、要么越界。

### ① 给已卸载的包写 policy

`dsh-notify-me` 已经卸载（`dependencies`、`node_modules`、`bundles` 三处都没有），
我却把它写进了 `bundle-policy.json` 的 `disabled`。

**多余**：可解析性校验本来就会挡住它，落进 `skippedUnresolvable`。写进 policy
不改变任何行为，只会让人以为「这条靠 policy 管着」，实际删掉它也没差别。

**判据**：policy 只表达**磁盘推断不出来**的意图。

| 情况 | 靠什么挡住 | 要写 policy 吗 |
| :-- | :-- | :-- |
| 已卸载 | 可解析性校验 | ❌ |
| 装着但想关 | **只有 policy 能表达** | ✅ |

```powershell
# 装了但没启用 —— 这才是该写进 policy 的名单
$j = Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\package.json" -Raw | ConvertFrom-Json
$deps = @($j.dependencies.PSObject.Properties.Name)
$bundles = @($j.dsh.profile.bundles)
$deps | Where-Object { $bundles -notcontains $_ }
```

### ② 加了配置域却没接执行路径（**最容易复发**）

统一策略文件里我加了 `bundles` 域，报告里也正常显示「待补 / 待剔」，
但**实际执行路径没接**——`bundle-guard.js` 还在读旧的 `bundle-policy.js`。

后果：我删掉旧 `bundle-policy.json` 之后，`dsh-video-storyboard` 的保护会**静默失效**。
报告照常显示策略存在，看不出任何异常。

**为什么容易复发**：报告路径和执行路径是两段代码，写报告时会顺手把状态打出来，
看起来功能齐了；但真正改盘的那段可能压根没调用新模块。

**检查方法**：加完一个配置域后，grep 它的消费者，确认「读策略」和「写盘」都指向同一份来源。

```powershell
# 域名叫 bundles，就搜谁真的用了它
Select-String -Path lib\*.js -Pattern 'policy\.bundles|planBundles|repairBundles'
```

如果只在报告里出现、没在写盘路径出现，就是没接上。

**已修**：`bundle-guard.js` 改用统一策略，补 4 项集成测试锁定行为。

### ③ 越界维护别人的密钥文件

`~/.modsearch/config.json` 里有 6 个 tavily key。我给它加了「钉住引擎选择」的同步，
只碰 `engine` / `fetchEngine` / `engines.<name>.enabled`，走 `0600` 原子写。

**技术上没写错，但根本不该做。** 默认搜索引擎由 `web.searchProvider` 指向
`modsearch` 就控制了，那是正确的控制点。去改写一个装满密钥的文件，
是拿风险换零收益——哪怕白名单只有三个键。

**判据**：一个文件里有别人的凭据，就不要让自动逻辑碰它，无论白名单多窄。
找真正的控制点（这里是 `cordis.patch.yml` 的 `web` 行），在那里改。

**已修**：整个模块、11 项测试、策略里的 `search` 域全部删除。
验证 `~/.modsearch/config.json` 的 mtime 从头到尾没变。

### 共同教训

三次都是同一个模式：**动作做完了，但没验证它真的产生了预期效果。**

- ① 没问「不写会怎样」
- ② 没问「这段代码真的被执行吗」
- ③ 没问「这件事该不该由我做」

加功能前先问这三句，能挡掉大部分。
## 3. 插件页保存会重写 bundle 列表

`dsh-plugin-manager` 的 `reconcile()`（`lib/types/operations.js`）会剔除不在 `dependencies` 里的 bundle：

```js
const bundles = previous.filter((name) => {
  if (!beforeDeps.has(name) && !dependencies.includes(name)) return true
  return dependencies.includes(name) && bundleManifest(name, ...) !== undefined
})
```

`dsh.profile.bundles` 里如果有包不在 `dependencies` 中，保存时会被静默移除。

**规避**：改 bundle 列表直接编辑 `package.json`，不要走插件页开关。

## 4. 上下文体积实测

按 `request/header` 的 tools 数组计算（不是 `definitions()`）：

| 阶段 | 工具数 | 完整 JSON 字符 | 约 tokens |
| --- | --- | --- | --- |
| 初始 | 69 | 63,913 | ~16k |
| 关 Forge/Ralph/CUA/Timeline/WorkBuddy/KB/choro | 44 | 37,960 | ~9.5k |
| 关 Inspector/持久终端/Tavily | 34 | 34,150 | ~8.5k |

当前分布：

| 来源 | 工具数 | 约 tokens |
| --- | --- | --- |
| 记忆 `dsh-mneme` | 12 | 4,292 |
| 会话查询 | 5 | 968 |
| Agent Teams | 4 | 693 |
| 内置 | 6 | 1,043 |
| agy | 2 | 437 |
| local-patches | 3 | 310 |
| worktree | 2 | 254 |

### 各插件的工具开销

| 插件 | 工具数 | 约 tokens | 说明 |
| --- | --- | --- | --- |
| `dsh-mneme` | 12（+3 kb +3 choro） | 4,292 | 最大头；`memory_register_document` 单条 958 |
| Tavily | 6 | 1,611 | `crawl`/`map` 几乎不用 |
| Timeline | 5 | 1,400 | 另有定时报告的后台模型调用 |
| WorkBuddy | 10 | 1,375 | 视频/图片生成占约 950 |
| CUA | 2 | 1,306 | `cua_run_code` 单条 1,164 |
| 持久终端 | 8 | 782 | |
| Agent Teams | 4 | 693 | |
| Inspector | 0 | 0 | 只有 UI，不注册工具 |
| Forge | 2 | 254 | PR 面板本身不进模型上下文 |
| Ralph | 1 | 198 | |

### 零上下文插件

`dsh-notify-me`、`dsh-session-auto-resume`、`dsh-experimental-liveshare`、`dsh-office-frame-forwarding-bundle`、`dsh-client-ui-exec-host`（默认 `allowHostSwitch=false`）都不注册模型工具。

`dsh-experimental-auto-review` 每次工具调用前额外发一次审查请求，成本按调用次数计，不占固定 schema。

## 5. 搜索栈现状

三个独立层：

1. **宿主 `web_search` / `web_fetch`**（`dsh-tool-web`）— 按 preset 挂载，走 `ctx.web` provider
2. **modsearch** — 替换 provider，读 `~/.modsearch/config.json`
3. **`dsh-tavily` 插件** — 自己注册 6 个 `tavily_*` 工具，也读同一份 config

### `~/.modsearch/config.json` 是单一凭据源

Windows 与 WSL 两边**逐字节相同**：

| Provider | 数量 |
| --- | --- |
| tavily | 6 |
| firecrawl | 1 |
| keenable | 4 |

`dsh-tavily` 不自己存 key。

### profile patch 会覆盖 modsearch 的搜索 provider

modsearch 的 bundle 层声明 `searchProvider: modsearch`，但 profile patch **后应用且整体替换目标行的 `config`**。profile 里只要写过一次别的值，modsearch 就静默失效——没有日志、没有报错。

本机 2026-10-29 为 WorkBuddy 搜索桥改成 `deepseek-official`，留到 2026-12-13。同 query 实测：

| | `deepseek-official` | `modsearch` |
| :-- | :-- | :-- |
| 第 1 条 | `nodejs.org/fr/download/releases` | GitHub - nodejs/Release |
| 第 2 条 | `nodejs.org/en/download/releases` | **Node.js 26.13.0 (LTS)** 官方博客 |
| 第 3 条 | `http://www.nodejs.org/en/download/releases/` | endoflife.date/nodejs |
| 摘要 | 空 | Keenable 排序结果 |

正确配置（local-patches 2.2.0 每次加载自动校正，只动这两个键）：

```yaml
- id: web
  config:
    searchProvider: modsearch
    fetchProvider: http
```

`fetchProvider` 用 `http` 不用 `modsearch`：本地抓取免费不限次，云端读取与搜索共用免注册额度。

诊断：`web.config.searchProvider.get()` 或 `web.selectSearchProvider(route)` 看实际选中的 provider。
### 引擎链

搜索顺序：`firecrawl` → `keenable` → `youcom` → `antigravity-cli` → `tavily` → `exa`
抓取顺序：`firecrawl` → `keenable` → `antigravity-cli` → `local`

`youcom` 免注册、每 IP 每天 100 次、**不进冷却**，额度耗尽后每次都会先失败一次再换引擎。已在 Windows 与 WSL 两边禁用：

```json
"youcom": { "enabled": false }
```

`-e youcom` 单次强制仍可用。

### Tavily 工具实际用量

| 工具 | Windows | WSL |
| --- | ---: | ---: |
| `tavily_search` | 539 | 1155 |
| `tavily_extract` | 255 | 348 |
| `tavily_map` | 0 | 11 |
| `tavily_crawl` | 0 | 0 |
| `tavily_research` | 1 | 1 |
| `tavily_get_research` | 1 | 0 |

`crawl` 零使用，`map` 几乎零。插件不支持工具级开关（作者明确移除过两次，因为出过 bug）。

## 6. 其他验证过的点

- **官方会话续跑**：`@deepseek-ai/dsh-session-auto-resume` 生效，Host 记 `session_auto_resume.runs` 的 `status: "resumed"`。手动消息可能顶掉排队的续跑提示（`agent/inbox/spliced removedCount:1`）——重启后等 2–3 秒再输入。
- **`dsh-cua-mcp` 独立 profile**：`dsh --profile cua-mcp --dump-config` 退出码 0，MCP `initialize` 返回 `serverInfo: dsh_cua 0.3.0-rc.1`。
- **6 个独立 profile bundle**（`acp-app`、`headless`、`sdk-app`、`sdk-minimal`、`sdk-preset`、`cua-mcp`）不是桌面插件，不应在插件页开启。
- **Inspector 的 4 个 `session_*` 工具**实际来自 `@deepseek-ai/dsh-tool-session-query`（`dsh-experimental-session-search` bundle），不是 Inspector。关 Inspector 省 0 个模型工具。

## 7. 关键路径速查

| 用途 | 路径 |
| --- | --- |
| profile 清单 | `~/.dsh/profiles/desktop/package.json` |
| profile 补丁层 | `~/.dsh/profiles/desktop/cordis.patch.yml` |
| bundle 快照 | `~/.dsh/logs/daily-plugin-maintenance/last-good-bundles.json` |
| 插件操作日志 | `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl` |
| ds-bot 状态（含 consent） | `~/.dsh/bot/state.json` |
| modsearch 配置 | `~/.modsearch/config.json` |
| 会话日志 | `~/.dsh/sessions/**/session.v4.jsonl.zstd` |
| 重启日志 | `~/.dsh/logs/restart-desktop/restart-*.log` |

### 读会话日志

```python
import zstandard as zstd, json
dctx = zstd.ZstdDecompressor()
with open(path, 'rb') as f:
    data = dctx.stream_reader(f, read_across_frames=True).read()
# 事件类型：session / request/header / tool/call / assistant/message / compaction/summary
```

`request/header` 里的 `data.header.tools` 是模型真正收到的工具 schema。

## 8. 重启与修复

```powershell
& "$env:USERPROFILE\.agents\skills\restart-desktop\scripts\restart-dsh-desktop.ps1" `
  -Mode Restart -LaunchMethod Explorer -AcknowledgeSessionLoss -DelaySeconds 5 `
  -PreRelaunchScript "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\local-patches\scripts\pre-relaunch-bundles.ps1"
```

每日维护脚本 `~/.dsh/scripts/Invoke-DailyPluginMaintenance.ps1` 已自动挂这个钩子。