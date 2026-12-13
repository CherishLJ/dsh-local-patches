# Runbook：DSH git 类插件手动升级（dsh-providers-hub / 原 dsh-codearts-auth）

> 来源：2026-10-13 创建、2026-10-14 加固（87→94 行）、2026-10-16 删除技能 `codearts-auth-upgrade` 时迁出为本文档。
> 目的：本机 desktop profile 里那个 **git 依赖插件**只能手动 pin 提交升级——市场按钮对它不可信。
> 相关记忆：pitfall `9a4b0a2c`（市场假新版本 + 通用 git 判定法）、项目记忆 `2324ecd3`（改名迁移）、`e818eb5a`（2026-10-15 三插件更新）。

## 0. 边界与红线

- 只操作用户确认的 Windows 官方桌面 profile（本机固定：`C:\Users\15651\.dsh\profiles\desktop`）；不操作 WSL、不启动替代 Web 服务、不修改市场桥接源码。
- 区分「插件安装到新提交」与「市场更新按钮修复」：完成前者不代表后者解决。
- 用户只问原因时保持只读；收到升级请求后才执行安装。手动安装前说明这是**有备份**的维护操作，并确认没有其他插件安装/市场回滚在跑。
- 不杀进程、不自动重启桌面端、不读凭据、不改账号/代理/证书/全局包管理器设置。
- **版本号与提交号没有绑定关系**：实测 `0.2.0-rc.10` 在两个相隔 12 个提交（含一整个新 provider）的目标上逐字相同。一律以 `git ls-remote` 拿到的提交号判断，不用版本号、时间戳或 changelog。
- 每次重新读配置；不复用历史文件内容、提交号或包管理器路径。优先 read/glob/grep/edit，不用 shell 读文本替代 read。

## 1. 现状身份（2026-10-16 15:16 实测快照，下次先复核再采信）

| 位置 | 提交 | 包内 name | version |
|---|---|---|---|
| profile 已装 | `iJetLi#0225f08ae6db4b5b2e8d3df71061c9660dee0ddb`（2026-10-16 13:18） | dsh-providers-hub | 0.2.0-rc.11 |
| pighouse `providers-hub-rc11` | `2350a4d6…`（旧 pin，新提交的祖先） | dsh-providers-hub | 0.2.0-rc.11 |
| pighouse master | `3df9711…`（自 2026-10-14 未动） | dsh-codearts-auth | 0.2.0-rc.10 |
| iJetLi master | `0225f08…`＝当前主线 | dsh-providers-hub | 0.2.0-rc.11 |

- **源已从 pighouse 切到 iJetLi**：`0225f08` 只在 iJetLi（实测对该 SHA 执行 `git fetch <pighouse>` 报 `upload-pack: not our ref`）。iJetLi master 含旧 pin `2350a4d6`，属纯快进（+22 提交、97 个文件变更），两仓库共享历史，仅 master 指向不同。
- **陷阱仍在**：市场对 git 依赖只比较「已装 SHA ≠ 远端 HEAD」，所以会一直把 pighouse `master#3df9711` 报成「有新版本」——那是**回退**（包内 name 变回 dsh-codearts-auth），装上后 DSH 下次启动会拒绝该 profile。判定前必须先读目标根 `package.json` 的 `name`，并用 `git merge-base --is-ancestor` 确认是快进。
- **「又有更新」可能是假象**：market 的 `discovery-compatibility-v1.json` 里没有这个 git 依赖的条目，`log.ndjson` 也无新事件。先 ls-remote 两边 master、读目标根 package.json，再按 §2.6 判快进。

## 2. 确认环境与目标

1. 通过环境确认 Windows 用户目录；候选 profile `%USERPROFILE%\.dsh\profiles\desktop`，必须验证实际路径与启动实例一致；多实例时问用户。
2. 读该目录 `package.json`、`pnpm-workspace.yaml`，以及锁文件里该依赖的 importer / resolution / snapshot 条目，记录旧依赖目标与实际锁定提交；两者冲突先调查。
3. 核对依赖键名与已装包内 `name` 一致（现为 `dsh-providers-hub`）。若用户已换源或插件未安装，不擅自替换、不转成首次安装。
4. `load_workspace_dependencies` 取配套 Node 与 pnpm 脚本绝对路径；确认 Git 可用、pnpm bin 下有 `pnpm.cmd`。不装第二套 pnpm、不改全局 PATH。
5. 取远端引用并解析 40 位 SHA（联网需代理 `http://127.0.0.1:7890`）：

```powershell
git ls-remote --symref https://gitee.com/pighouse/deepseek-harness-codearts.git HEAD
```

解析 `ref: refs/heads/... HEAD` 与完整 SHA，用 `^[0-9a-f]{40}\s+HEAD$` 精确匹配并校验 LEN=40（历史上曾把 40 位手数成 39 位差点弃用）。失败/空/歧义就停，不猜提交、不拿缓存提交冒充最新。用户指定分支/标签/提交时先确认可解析。旧锁定提交 == 目标且用户没要求重装 ⇒ 报告已是最新。

6. **是否快进**：`git ls-remote` 不给祖先关系。需要时在临时目录浅克隆（depth-1）再 `git fetch` 旧提交，跑 `git merge-base --is-ancestor <旧> <新>`：是祖先 ⇒ 快进可直接装；不是 ⇒ 分叉/强推，让用户决策，不自行选边。用后删临时目录。

## 3. 备份与构建策略

1. 备份到 profile 下 `.manual-update-backups\<名>-<yyyyMMdd-HHmmss>-<随机后缀>\`，复制 `package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`（必要时 `cordis.yml`、`.dsh-pending-updates.json`）。记录绝对路径与校验值；它不是完整 node_modules 快照，不保证离线回滚。
2. profile 级持久策略（已获用户授权，保持原样）：

```yaml
dangerouslyAllowAllBuilds: true
```

3. 只确保该顶层字段存在，**保留其他设置**（`minimumReleaseAgeExclude`、`nodeLinker`、`autoInstallPeers`、旧 `allowBuilds` 白名单块）。本机 `dangerouslyAllowAllBuilds` 与 `allowBuilds` 并存是有意的：pnpm 11.7.0 `dist/pnpm.mjs` 的 `createAllowBuildFunction` 首分支就是 `if (opts.dangerouslyAllowAllBuilds) return () => true;`，后面的 `allowBuilds: false` 已是死键，删它只是无谓改动用户配置。
4. ⚠️ **不要顺手加 `minimumReleaseAge` 字段**：显式设置且未给 `minimumReleaseAgeStrict` 会连带开启 strict，安装随即撞 `STRICT_MIN_RELEASE_AGE_REQUIRES_SAVE`。本机配置只写 `minimumReleaseAgeExclude` 白名单。
5. 新版本若要进安装，需把 `包名@新版本` 合并进对应的白名单行（避免重复行）；pnpm 在 `--trust-lockfile` 路径下还可能**自动追加** `minimumReleaseAgeExclude` 条目，属预期副作用。
6. 只把 `dependencies["<键名>"]` 改成 `git+<url>#<刚解析的SHA>`；保留 `dsh.profile.bundles` 注册项与所有无关依赖。改前再确认文件没被外部改动，冲突就重读重合并。
7. 两道独立闸门：① 消费方 profile 的 `dangerouslyAllowAllBuilds` 决定 pnpm 肯不肯跑 git 依赖的 `prepare`；② `prepare` 内部还会再跑一次 `pnpm install`，读的是**仓库自带**的 `pnpm-workspace.yaml`（上游只有 `allowBuilds: {esbuild: true}`，并警告不要写 `包名@git+<URL>` 形式键）。内层失败时不要只盯 profile 配置。

## 4. 安装

```powershell
$nodeExe   = '<load_workspace_dependencies 的 node.exe>'
$pnpmScript= '<load_workspace_dependencies 的 pnpm.mjs>'
$env:PATH  = "$(Split-Path -Parent $pnpmScript);$(Split-Path -Parent $nodeExe);$env:PATH"
$env:HTTP_PROXY='http://127.0.0.1:7890'; $env:HTTPS_PROXY='http://127.0.0.1:7890'
& $nodeExe $pnpmScript install --config.confirmModulesPurge=false
exit $LASTEXITCODE
```

- 不跑全量 `update` / `--latest`；不删锁文件、不清 node_modules、不关 SSL、不改系统 PATH。**不要拿 `dsh plugin --profile desktop update` 当回退**：只支持 `add`/`remove` 的是市场进程内的桥（`dshmarket\lib\official-desktop.js` 里 `if (command !== 'add' && command !== 'remove')` 返回 exit 127），不是 `dsh plugin` CLI 本身（它是 pnpm 直通）。未来版本须重新核实。
- 保留完整输出与退出码，别只截尾部；长任务转后台时记 job id，收集完再判断，不并行重复安装。
- 成功应看到 git 包 prepare、TypeScript、资产与客户端构建成功（脚本随上游变化）；构建成功只证明构建，不代表运行中的应用已加载。

## 5. 验证（缺一不可）

1. 安装进程退出码 0。
2. 锁文件里 git spec 内嵌 commit 出现在**四处**，逐处核对：importer 的 `specifier:`、importer 的 `version:`、`packages:` 段 `resolution: {commit: …}`、`snapshots:` 段键名（含 peer 后缀，形如 `dsh-providers-hub@git+…#<SHA>(@deepseek-ai/cordis@…)`）。漏 snapshot 段键名就漏一处真实引用。
3. 已装包名正确、入口存在且非空。⚠️ **「文件存在且非空」不足以证明装的是新提交**——失败升级会留下旧产物，照样全部通过。必须做**内容级身份校验**，任选：① 在 `git diff --name-status <旧> <新>` 里挑新提交独有标记（新 provider 名、新源文件名），在已装 `lib\` 里 grep 其出现次数，旧提交应为 0；② 与新鲜构建的 `lib\` 做文件清单集合比较。
4. ⚠️ 上游已知坑：`tsc` **不清理源文件删除后的旧产物**（改名/删文件后 `lib\` 会留下旧 `.js`/`.d.ts`/`.map`，随拷贝式安装进 profile）。本次 diff 含 `D`/`R` 时，额外比较「已装有、新鲜构建没有」的集合，非空即陈旧残留。
5. 对比备份：只有该插件的直接依赖目标发生预期变化；所有直接依赖仍在，bundles 未被误改；解释锁文件里的额外变化（目录存在 ≠ 插件功能无损）。
6. 构建策略正确、其他 profile 设置保留；记录 peer/弃用警告但不误报为失败。冻结锁文件复验：`install --frozen-lockfile --config.confirmModulesPurge=false` 应返回 `Already up to date`。

## 6. 失败恢复

- pnpm 在 prepare 里找不到：确认本次进程 PATH 同时含配套 pnpm bin 与 Node bin、`pnpm.cmd` 存在，再重试；不改全局环境。
- 网络/远端失败：不换源、不猜版本，留日志报告。
- 构建权限报错：核实配置所在 profile、字段是否被覆盖、pnpm 版本，不重复扩大权限。
- 安装失败后停止后续更新；恢复前比较文件与本次修改后状态，确认无并发变更，有冲突请用户决策，禁止整文件覆盖。
- 无并发变更时恢复备份三文件，再用同一运行时 `install --frozen-lockfile` 重建旧依赖。若因旧权限/网络/缓存失败，准确报告「配置已恢复，旧安装未验证」，不宣称回滚成功。回滚成功要求退出码 0 + 旧提交一致 + 旧产物存在。不无条件删缓存/备份/安装目录。
- ⚠️ 并发误报识别：桌面端**启动时会自己重装 profile**（`package.json`、`pnpm-lock.yaml`、`node_modules\.modules.yaml`、`cordis.yml` 在进程启动后数十秒内被改写）。判据：① 文件 mtime 晚于桌面进程启动且集中成批 ⇒ 启动重装；② 查是否有存活 pnpm/node 安装进程；③ 查 profile 根是否有 DSH 写者锁 `<文件>.lock`（正常空闲 0 个）。桌面端**运行中不阻断**本技能的直连 pnpm 路径，它只与宿主自己的插件管理器互斥。

## 7. 交付与重启

- 报告中给出旧/新 SHA、配置作用域、安装与验证结果、备份路径、未验证项，并明确：本次把依赖钉在精确提交以保证可复现，下次升级需重新解析；本流程**不使市场按钮自动恢复正常**；只有实测过的运行功能才算通过。
- 提醒用户完整退出并重启桌面端；**重启时机由用户决定，助手不主动重启**。若使用 `restart-dsh-desktop.ps1 -Mode Restart`：它经任务计划工作者杀掉整个应用进程树，执行该命令的 agent shell/runner 是 dsh host 后代，会被一并终止（约 5–60 秒窗口），之后步骤不执行 ⇒ 报告必须在重启前落盘。

## 8. 相关文档

- 本机插件维护的其他坑（市场按钮三种失败根因、`ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`、年龄门白名单）：见记忆库 pitfall/project 条目与 `C:\Users\15651\.dsh\memory\*.md`。

## 9. 本地补丁登记（2026-11-02）

`workbuddy-to-dsh@1.21.0` 有一个本地补丁：企业/教育公益版账号（登录凭据含
`enterprise_id`）的积分余额恒显示 0，根因是 `fetchQuota()` 只查个人套餐端点
（`p_tcaca`），企业额度在 `get-enterprise-user-usage`。

- 补丁与说明：`C:\Users\15651\.dsh\plugin-patches\README.md`
  （参考文件 `workbuddy-bridge-1.21.0-enterprise-quota.mjs`，diff
  `workbuddy-to-dsh-1.21.0-enterprise-quota.patch`）
- 上游 PR：https://github.com/Ianzhyh/workbuddy-to-dsh/pull/22
- 升级本插件前先读该 README。升级后检查新版
  `bridge/workbuddy-bridge.mjs` 是否已含 `get-enterprise-user-usage`：
  - 已含 ⇒ 上游已修，补丁退役；删除 `plugin-patches` 下对应参考文件与
    patch，不再手工重放。
  - 未含 ⇒ 按 README 重放补丁，并把版本号/哈希更新到新版本。
