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
- 自带 `restart-desktop` 技能并在加载时按版本部署到 `~/.agents/skills/`
- 自带 runbook 并在加载时同步到 `~/.dsh/docs/runbooks/`（仓库版为唯一事实来源，内容不同即覆盖）
- 自带可直接作为 `PreRelaunchScript` 的 bundle 修复钩子（先清 ds-bot 过期授权，再补 bundle 行）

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

**仓库版是唯一事实来源**：内容不一致就覆盖 `~/.dsh/docs/runbooks/` 那份。
要改就改仓库里的，重新加载后自动同步过去 —— 只有一份内容需要维护，
不会出现「两份文件到底哪份是新的」这种问题。

它们此前只存在于 `~/.dsh/docs/`，不在任何 git 仓库里：没有版本历史、没有备份、
改错了无法回滚。放进插件仓是因为它们描述的正是这个插件要解决的问题，
跟代码同仓才不会脱节。

## 开发

```powershell
node --test test/*.test.js
node --check index.js
node --check scripts/manage-compat.mjs
```

详见 [docs/DETAIL.md](docs/DETAIL.md)。

## License

MIT
