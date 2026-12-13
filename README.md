# dsh-local-patches

Windows DSH Desktop 使用的本地补丁插件：自动维护 ds-bot 子代理补丁、WorkBuddy 本机桥临时兜底、Agent Teams 自动开启，并兼容官方会话续跑。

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
- 自带 `restart-desktop` 技能并在加载时按版本部署到 `~/.agents/skills/`
- 自带可直接作为 `PreRelaunchScript` 的 bundle 修复钩子
- Desktop Host 认证入口读取助手（供维护脚本使用 0.3 的鉴权市场 API）
- 版本化的 DSH 精确版本兼容豁免（见下节）
- 会话挂载即开启 Agent Teams
- 已退役：桌面重启后的原会话续跑改由官方 `@deepseek-ai/dsh-session-auto-resume` 负责；本插件不再写或消费 `pending-continuation.json`
- 工具：`local_patches`、`local_patch_status`、`local_team_status`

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
local_patch_status
local_team_status
```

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
