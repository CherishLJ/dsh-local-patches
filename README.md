# dsh-local-patches

Windows DSH Desktop 使用的本地补丁插件：自动维护 ds-bot 子代理补丁、WorkBuddy 本机桥临时兜底、Agent Teams 自动开启。

## 代码仓与版本

本插件**不在本机维护代码仓**。源码与发布都在 GitHub：

- 仓库：<https://github.com/CherishLJ/dsh-local-patches>
- 安装：`dsh plugin --profile desktop add github:CherishLJ/dsh-local-patches`

任何改动都会发布新版本号；**大版本号与次版本号由 agent 自主决定**（行为不兼容或移除既有能力 → 升大版本号；新增能力或修 bug → 升次版本号）。

## 功能

- ds-bot `allowSubagents: true` 文件补丁
- 按 ds-bot 版本缓存上游判定，升级后自动复验/重放
- 上游实现相同功能后自动退役
- WorkBuddy 5.12+ 新安装布局的 `.env` 临时兜底
- WorkBuddy 插件包换行符归一化（Windows 侧统一 LF，与 WSL 侧桥指纹一致）
- `dsh.profile.bundles` 守卫：修复宿主更新时丢掉的 bundle 行，清除非法条目，并尊重 DSH 已退役 bundle（在拉起前窗口执行）
- ds-bot 授权指纹重同步：清掉 ds-bot 因内容指纹漂移而批量禁用 bundle 时留下的过期授权记录，让它们回到 `baseline` 并在下次激活重新记录（与上面的守卫同一窗口执行）
- 统一策略文件 `patcher-policy.json`：四个域（bundles / web / search / compatibility）的声明式意图，优先级最高
- web 行 provider 校正：把 `searchProvider` / `fetchProvider` 钉到策略值，防止 profile 里遗留的旧覆盖让 modsearch 静默失效
- 僵尸版本豁免清理：包已卸载或版本漂移的 `compatibility.json` 记录自动剔除，宿主自带的包保留
- bundle 可解析性校验：恢复快照条目、清理 `bundles` 孤儿之前，先确认它真的能解析（`dependencies` / profile `node_modules` / DSH `app.asar`），避免把已卸载的插件反复加回去
- 自带 `restart-desktop` 技能并在加载时按版本部署到 `~/.agents/skills/`
- 自带 runbook 并在加载时同步到 `~/.dsh/docs/runbooks/`（内容不同时**不覆盖**，避免丢掉本地批注）
- 自带可直接作为 `PreRelaunchScript` 的 bundle 修复钩子（先清 ds-bot 过期授权，再补 bundle 行）

## 策略文件：用户确认的配置意图（最高优先级）

推断永远有盲区。宿主丢行与用户主动关闭在 `package.json` 里形状完全一样；
`compatibility.json`
的版本豁免会随着包被卸载变成僵尸。与其让每个模块各自猜，不如让用户**说出来**。

`~/.dsh/profiles/<name>/patcher-policy.json`：

```json
{
  "bundles": { "enabled": [], "disabled": ["dsh-video-storyboard"] },
  "web": { "searchProvider": "modsearch", "fetchProvider": "http" },
  "compatibility": { "pruneStale": true }
}
```

| 域 | 作用 | 写到哪里 |
| :-- | :-- | :-- |
| `bundles` | 必须开 / 必须关的 bundle | `dsh.profile.bundles` |
| `web` | web 行的 search / fetch provider | `cordis.patch.yml` |
| `compatibility` | 清掉已卸载包的僵尸版本豁免 | `compatibility.json` |

规则：

- **策略优先级最高**，任何自动逻辑都不得推翻。
- `bundles.disabled` 优先于 `bundles.enabled`；同名两边都有时按 `disabled` 处理并在结果里报 `policyConflicts`。
- **不碰任何密钥文件。** `~/.modsearch/config.json` 归用户独占，本插件从不读写；默认搜索引擎由 `web.searchProvider` 指向 modsearch 来保证。
- 文件放 **profile 根目录**，pnpm 重装 `node_modules` 冲不掉。
- **没有策略文件时，行为与没有这个功能时完全一致。**
- 每次加载只读一次，四个域共用同一份解析结果；只有真的不一致才写盘。

### 向后兼容

旧版只认 `bundle-policy.json`（只有 bundles 一个域）。两个文件都在时
`patcher-policy.json` 优先，并在结果里报 `legacyIgnored: true`。只有旧文件时照常工作，
不强制迁移。旧格式（`enabled`/`disabled` 在顶层）也能读。

### 什么时候**不需要**写进 policy

policy 只用来表达**磁盘无法推断**的意图。如果包已经卸载，可解析性校验会自动挡住它：

| 情况 | 靠什么挡住 | 要写 policy 吗 |
| :-- | :-- | :-- |
| 已卸载（`dependencies` 与 `node_modules` 都没了） | 可解析性校验 → `skippedUnresolvable` | ❌ 不用 |
| 装着但想关掉 | **只有 policy 能表达** | ✅ 要写 |

判断方法：

```powershell
$pd = "$env:USERPROFILE\.dsh\profiles\desktop"
$j = Get-Content "$pd\package.json" -Raw | ConvertFrom-Json
$deps = @($j.dependencies.PSObject.Properties.Name)
$bundles = @($j.dsh.profile.bundles)

# 装了但没启用 —— 这些才需要 policy
$deps | Where-Object { $bundles -notcontains $_ }
```

### 为什么这是必要的

2026-12-13 实测：`dsh-video-storyboard` 已安装但被用户关闭。只要快照里留着它，
`repairBundles()` 就会把它恢复 —— **用户关掉的插件被强行打开**，且写回快照时
又固化，每次重启都重来一次。可解析性校验拦不住（包确实还在），操作日志也拦不住
（`reason: "bundle"` 不区分谁发起的）。只有显式声明能拦住。

## bundle 可解析性校验

快照（`last-good-bundles.json`）此前被当成"曾经出现过的名字"清单。用户卸载一个插件后
（`dependencies` 与 `node_modules` 都删了），快照里还留着它，于是：

1. `repairBundles()` 判定它"曾经在、现在不在" → 加回 `dsh.profile.bundles`；
2. 写回快照时又把这条孤儿固化 → 下次重启再恢复一次。

结果每次重启都恢复一个装不上的包，插件页报
`cannot resolve profile bundle "dsh-notify-me"`。

现在快照的语义是「上次**验证通过且确实能解析**的 bundle」。恢复或保留一个条目之前，
先确认它满足任一条件：

| 判定 | 含义 |
| :-- | :-- |
| 在 profile 的 `dependencies` 里 | pnpm 管它 |
| `node_modules/<name>/package.json` 存在 | 已经装好 |
| DSH 的 `app.asar` 归档里有它 | 宿主自带 |

第三条不能省：本机 27 个 bundle 里有 17 个是宿主自带的，它们既不在 `dependencies`
也不在 profile 的 `node_modules` 里。`@electron/asar` 在 profile 与 runtime 里都不可用，
所以直接读 asar 的 16 字节头加目录表 JSON（格式公开且稳定，见
[`lib/asar-catalog.js`](lib/asar-catalog.js)）。

**asar 读不到时不清理任何条目** —— 那时无法区分"宿主自带"和"装不上"，误删用户正常
bundle 比漏修危险得多。
## web 行 provider 校正

`@liustack/modsearch` 的 bundle 层声明 `searchProvider: modsearch`，但 profile patch
**后应用且整体替换目标行的 `config`**。所以 profile 里只要写过一次别的值，modsearch
就再也不会接管搜索，而且没有任何报错。

2026-10-29 为 WorkBuddy 搜索桥在 profile 里把 `searchProvider` 改成了
`deepseek-official`，这一行留到 2026-12-13。期间标准 preset 的 `web_search` 一直走
DeepSeek Messages 搜索。同一 query 对比：

| | `deepseek-official` | `modsearch` |
| :-- | :-- | :-- |
| 第 1 条 | `nodejs.org/fr/download/releases` | GitHub - nodejs/Release |
| 第 2 条 | `nodejs.org/en/download/releases` | **Node.js 26.13.0 (LTS)** 官方博客 |
| 第 3 条 | `http://www.nodejs.org/en/download/releases/` | endoflife.date/nodejs |
| 摘要 | 空 | Keenable 排序结果 |

WorkBuddy 的 `autoWebSearch` 现在是 `false`，当初的理由已不成立。

插件每次加载校验一次，不一致就改回来：

```yaml
- id: web
  config:
    searchProvider: modsearch   # 搜索交给 modsearch 的引擎链
    fetchProvider: http         # 抓取留在本地：免费、不限次
```

只改这两个键，**不动同一行的其他字段**；一致时零写入。改完需要重启 DSH 宿主生效。

`fetchProvider` 选 `http` 而不是 `modsearch`：本地抓取免费且不限次，而 modsearch 的
云端读取与搜索共用免注册额度。
## ds-bot 授权指纹重同步

ds-bot 的 `enforceBundleGateAlignment()` 为每个非系统 bundle 计算内容指纹
（文件哈希 + 版本 + 执行层级 + 能力声明 + 槽位），与 `bot/state.json` 的
`plugins.consent` 比对；不一致就判定 `consent-required` 并直接
`setBundleEnabled(name, false)`。

设计意图是「插件变了必须重新授权」，但它不区分「用户主动更新」与「恶意篡改」，
所以**每次正常升级**都会触发一轮批量禁用。2026-12-13 实测：11 秒内 15 个
bundle 被逐个禁用，bundle 列表从 30 掉到 17。

钩子做两件事，顺序不能反：

1. 从 Desktop 的 `plugin-operations/operations.jsonl` 读出**最后一次**运行中
   被 ds-bot 禁用的 bundle，删掉它们在 `plugins.consent` 里的记录。删掉后状态回到
   `baseline`，不触发 `required`；下次激活按当前字节重新记录基线。
2. 从 last-good 快照补回丢失的 bundle 行。

只删授权记录就够：kill-list 与不可校验文件的判定走另一条路，不受影响。

```powershell
# 手动检查（只读）
node scripts/pre-relaunch-bundles.mjs --profile-dir "$env:USERPROFILE\.dsh\profiles\desktop" --last-good "$env:USERPROFILE\.dsh\logs\daily-plugin-maintenance\last-good-bundles.json"

# 跳过授权清理，只修 bundle 行
node scripts/pre-relaunch-bundles.mjs --profile-dir ... --skip-consent
```

必须在「进程已停、尚未拉起」的窗口执行：`bot/state.json` 归 ds-bot 所有，
运行中的宿主会重写它。
- Desktop Host 认证入口读取助手（供维护脚本使用 0.3 的鉴权市场 API）
- 版本化的 DSH 精确版本兼容豁免（见下节）
- 会话挂载即开启 Agent Teams
- 工具：`local_patches`（报告 + 按需应用；策略状态、Agent Teams 统计、僵尸豁免清理结果都在这一份输出里）

## 安装

在 DSH Desktop profile 中执行：

```powershell
dsh plugin --profile desktop add github:CherishLJ/dsh-local-patches
```

或下载 Release 中的插件包后安装：

```powershell
dsh plugin --profile desktop add .\local-local-patches-1.5.0.tgz
```

## 配置

在 profile 的 `cordis.patch.yml` 中启用 ds-bot 子代理：

```yaml
- id: bot
  config:
    allowSubagents: true
```

WorkBuddy 新布局兜底由插件自动写入 `workbuddy-to-dsh/.env`；上游适配后会停止兜底。

## DSH 0.3.0-rc.1 兼容豁免

0.3.0-rc.1 会在插件加载前检查 `engines.dsh` 与 DSH peer 范围。当前有三个插件只是声明范围滞后，影子 profile 已验证它们在实际运行时与浏览器端均可加载。豁免按 DSH 官方格式写入 profile 的 `compatibility.json`，只对精确插件版本与精确 DSH 版本生效：

```powershell
node .\scripts\manage-compat.mjs --profile-dir C:\Users\15651\.dsh\profiles\desktop --dry-run
node .\scripts\manage-compat.mjs --profile-dir C:\Users\15651\.dsh\profiles\desktop
```

清单在 [`compat/dsh-0.3.0-rc.1.json`](compat/dsh-0.3.0-rc.1.json)。升级到其他 DSH 版本后不要沿用旧豁免；用 `--revoke` 撤销，或为新版本重新做运行时验证。

## 状态

```powershell
local_patches
local_patches
```

## Runbook

`docs/` 下两份踩坑记录随插件一起分发，加载时同步到 `~/.dsh/docs/runbooks/`：

| 文件 | 内容 |
| :-- | :-- |
| [`dsh-0.3.0-rc1-upgrade-lessons.md`](docs/dsh-0.3.0-rc1-upgrade-lessons.md) | DSH 0.3.0-rc.1 升级经验：ds-bot 授权闸门、bundle 快照守卫、策略文件边界、上下文瘦身实测 |
| [`dsh-git-plugin-manual-upgrade.md`](docs/dsh-git-plugin-manual-upgrade.md) | git 插件的半手动升级流程 |

**内容不同时不会覆盖本地版本**，只在 `local_patches` 的输出里报冲突。
runbook 是给人读的笔记，用户很可能在 `~/.dsh/docs/` 那份上直接写批注，
自动覆盖会静默丢掉它们。要以仓库版为准时，显式传 `force: true`。

它们此前只存在于 `~/.dsh/docs/`，不在任何 git 仓库里：没有版本历史、没有备份、
改错了无法回滚。放进插件仓是因为它们描述的正是这个插件要解决的问题，
跟代码同仓才不会脱节。

## 开发

```powershell
node --test test/*.test.js
node --check index.js
node --check lib/bundle-guard.js
node --check scripts/manage-compat.mjs
```

详见 [docs/DETAIL.md](docs/DETAIL.md)。

## License

MIT
