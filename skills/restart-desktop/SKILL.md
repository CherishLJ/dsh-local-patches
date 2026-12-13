---
name: restart-desktop
description: 重启 Windows 官方 DSH 桌面客户端（DeepSeek Harness.exe），也可只退出不重启。默认只做只读探测；真正重启交给独立于应用进程树的“任务计划程序”工作者执行，因此调用它的 DSH 会话被结束时重启仍会跑完。仅用于 Windows 桌面 profile。
---

# restart-desktop

用来自动化「干净地重启 Windows 侧 DSH 桌面客户端」：升级插件、改配置、客户端卡住或需要释放文件句柄时用。

本技能**不**碰 WSL、不启动替代 Web 服务、不改市场桥接源码、不改任何配置/凭据；只做「结束应用进程 → 重新拉起同一个 exe」。

## 0. 最重要的一件事

调用重启的那个会话（通常就是 DSH 里的 agent shell）**一定会被一起杀掉**。因此：

- 在 DSH 会话内执行 `-Mode Restart` / `-Mode Stop` 必须显式加 `-AcknowledgeSessionLoss`，否则脚本拒绝执行；
- agent 不得在用户没有明确要求时执行 Restart/Stop；
- 真实重启的"结果"只能由**重启之后**的 `-Mode Verify` 读取，不能指望 Restart 的返回。

无副作用、可随时执行的是：`Status`、`DryRun`、`SelfTest`、`Verify`。

## 1. 关键事实（2026-10-03 在 Windows 桌面 profile 实测）

- 安装位置默认 `%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe`，快捷方式无启动参数、工作目录＝安装目录。
- 进程模型：Electron 主进程（命令行不含 `--type=`，父进程是 explorer.exe）＋ GPU / renderer / utility 子进程 ＋ **dsh host**（命令行含 `dsh-desktop-host`，持有 `127.0.0.1:19387` 监听）＋ 每个 shell 作业的 **runner** 进程（命令行含 `subprocess-local\lib\runner.js`）。
- **agent 的 shell 是 host 进程的后代**：`taskkill /PID <主进程> /T /F` 会连带结束当前回合，工具调用不会返回。
- `%APPDATA%\@deepseek-ai\dsh-desktop\lockfile` 是 Electron 单实例锁；`background-close-confirmed` 表明关窗通常只是隐藏到托盘，所以 `CloseMainWindow()` 即使返回 True 也不代表退出，必须强制结束。桌面端有托盘图标。
- **任务计划程序是本机唯一可靠的分离启动方式**：无需提权，主体为 `<域>\<用户>`、`LogonType=Interactive`、`RunLevel=Limited`，实际运行在 session 1、父链为 `svchost.exe`，且**能创建子进程**（脚本自检里为 `child_marker_exists=True`）→ 杀完能重新拉起 GUI。
- **WMI 不可靠**：`Invoke-CimMethod Win32_Process Create` 能创建进程（ReturnValue=0），但该进程再去创建子进程会被拒绝（实测 `拒绝访问。`、退出码 5，自检中表现为"标记文件未出现"）。只能当第三回退。
- 端口/URL 从 host 进程的监听端口解析（本机 19387），不要硬编码。

## 2. 脚本与用法

脚本：`scripts\restart-dsh-desktop.ps1`（Windows PowerShell 5.1 兼容）。以下示例先设：

```powershell
$script = 'C:\Users\15651\.agents\skills\restart-desktop\scripts\restart-dsh-desktop.ps1'
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
```

```powershell
# 0) 环境自检：日志目录、exe 解析、任务计划往返 + 子进程创建能力（无副作用）
& $ps -NoProfile -ExecutionPolicy Bypass -File $script -Mode SelfTest

# 1) 只读现状：实例、进程树、端口、日志目录
& $ps -NoProfile -ExecutionPolicy Bypass -File $script -Mode Status

# 2) 预演：打印将要执行的全部动作（无副作用）
& $ps -NoProfile -ExecutionPolicy Bypass -File $script -Mode DryRun -PreviewAction Restart

# 3) 真正重启（会终止当前会话！必须先得到用户明确要求）
& $ps -NoProfile -ExecutionPolicy Bypass -File $script -Mode Restart -AcknowledgeSessionLoss

# 4) 重启并重新打开客户端之后：读取结论
& $ps -NoProfile -ExecutionPolicy Bypass -File $script -Mode Verify
```

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `-Mode` | `Status` | `Status` / `DryRun` / `SelfTest` / `Restart` / `Stop` / `Worker` / `Verify` |
| `-PreviewAction` | `Restart` | 仅影响 DryRun 的预演内容（`Restart` / `Stop`） |
| `-DelaySeconds` | `5` | 工作者在动手前等待的时间，留给调用方收尾 |
| `-GracefulSeconds` | `8` | `CloseMainWindow` 之后等待优雅退出的上限 |
| `-TimeoutSeconds` | `150` | 重新拉起后等待「进程存在 + 端口监听」的超时 |
| `-LogRoot` | `%DSH_HOME%\logs\restart-desktop` | 日志/计划文件目录 |
| `-AcknowledgeSessionLoss` | 关 | 处于 DSH 会话内时执行 Restart/Stop 的必填确认 |
| `-ContinueSession` | 关 | **已退役（兼容保留，无效果）**；续跑由官方 `@deepseek-ai/dsh-session-auto-resume` 负责，不再写 `pending-continuation.json` |
| `-SessionId` | 环境变量 `DSH_SESSION_ID` | 显式指定要接管续跑的原 Session |
| `-ContinuationPrompt` | `客户端已重启，请从上次中断处继续。` | 重启后送回原 Session 的提示词 |
| `-LaunchMethod` | `Auto` | `Auto`＝Task→Wmi→Process 依次回退；也可强制 `Task`/`Wmi`/`Process` |
| `-TestWmi` | 关 | SelfTest 时额外探测 WMI 路径（约多 45 秒） |
| `-TailLines` | `40` | Verify 显示的日志尾部行数 |

退出码：`0` 正常；`3` 可执行文件不在受信任位置；`4` 缺少 `-AcknowledgeSessionLoss`；`5` 三种分离启动方式全部失败（此时**没有**做任何破坏性操作）。

## 3. 为什么是「任务计划 + 分离工作者」

调用者会被杀，所以脚本把"杀 + 拉起"交给一个由任务计划启动的独立工作者（任务名 `dsh-restart-desktop-worker`）：

1. `Restart` 解析实例 → 写 `plan-<ts>.json` 与 `restart-<ts>.log` → 注册并立即启动任务计划（动作：`conhost.exe --headless powershell.exe …`，全程完全静默、无黑窗口）→ 打印交接信息后退出；
2. 工作者（独立于应用进程树，headless 静默运行）→ 延时 → `CloseMainWindow` → 仍存活则 `taskkill /PID <主进程> /T /F` → 按 exe 路径清理残留 → 等端口释放 → 通过 Windows Explorer (Desktop COM) 重新拉起 `<exe>`（父进程归属为 `explorer.exe`，彻底与控制台及任务计划 Job Object 解耦，即便关闭任何窗口也绝不影响客户端）→ 校验新主进程/端口/主窗口（最多 30 秒）→ 写 `RESULT=OK|FAIL` → 在 `finally` 里立即删除任务计划。

日志里每步都写 `PHASE=…`，所以即使工作者被中途终止，也能从最后的 PHASE 看出卡在哪一步；`Verify` 会据此判 `PASS` / `FAIL` / `INCOMPLETE`。

`-LaunchMethod Process` 只作最后回退：该工作者位于应用进程树内，很可能在杀进程时一起消失，日志会停在 `PHASE=START/DELAY`，`Verify` 判为 INCOMPLETE。

## 4. 安全护栏

- 只操作路径位于 `%LOCALAPPDATA%\Programs\` 下、文件名为 `DeepSeek Harness.exe` 的进程（`Test-TrustedDshExe` 校验路径＋文件名）；不接受其它 exe。
- 结束范围＝解析出的应用进程树 + 同名可执行文件残留进程；不碰其它 node/侧车进程（但应用自己拉起的侧车（如 billion-context）会随应用一起结束）。
- 不自动提权、不改配置、不读凭据、不改任务计划以外的系统状态（临时任务在结束时自删）。
- `Stop` 模式＝只退出不重启，护栏与 `Restart` 相同。

## 5. 失败恢复

| 现象 | 处置 |
| --- | --- |
| 应用未重新出现 | 日志里已写出手动命令：`Start-Process -FilePath "<exe>" -WorkingDirectory "<安装目录>"`；也可直接双击桌面/开始菜单快捷方式 |
| 端口仍被占用 | `Get-NetTCPConnection -State Listen -LocalPort <port>` 查持有者；残留应用进程可用 `taskkill /PID <pid> /T /F` |
| 侧车端口冲突（如 18787） | 之前的侧车可能变成孤儿进程（父进程已消失），按需结束后再重启 |
| `taskkill` 报"拒绝访问" | 应用可能以管理员身份运行：换管理员 PowerShell 手动执行同样的命令，再手动启动 |
| 工作者中途消失 | 用 `-LaunchMethod Task` 重试；确认没有残留任务 `dsh-restart-desktop-worker`（`Get-ScheduledTask`） |
| 任务计划被策略禁用 | 退回 `-LaunchMethod Wmi`（可能仍失败，见 §1），最后才试 `Process` |
| 只是想验证机制 | 只跑 `SelfTest` + `DryRun`，不要跑 `Restart` |

## 6. 维护注意（重要）

脚本内含中文，**必须保存为带 BOM 的 UTF-8**。Windows PowerShell 5.1 对没有 BOM 的 `.ps1` 按 ANSI(GBK) 解析，中文会变成乱码并直接报 `Unexpected token`（PowerShell 7 不会，容易误判）。任何编辑之后执行：

```powershell
& $ps -NoProfile -ExecutionPolicy Bypass -File 'C:\Users\15651\.agents\skills\restart-desktop\scripts\ensure-bom.ps1' -Path 'C:\Users\15651\.agents\skills\restart-desktop\scripts\restart-dsh-desktop.ps1'
& $ps -NoProfile -ExecutionPolicy Bypass -File 'C:\Users\15651\.agents\skills\restart-desktop\scripts\restart-dsh-desktop.ps1' -Mode Status   # 冒烟验证
```

读取日志/计划文件时始终带 `-Encoding UTF8`（脚本已如此），否则 5.1 会按 ANSI 读出乱码。

### 6.1 怎样安全自测 Worker（不要拿真应用试）

Worker 的「杀进程」路径可以用**诱饵进程树**验证，全程不碰真应用：

1. 起一个诱饵父进程（隐藏的 `powershell.exe`，用 `-EncodedCommand` 传命令，避免 `Start-Process -ArgumentList` 不加引号导致的命令截断），让它再拉起一个隐藏的 `ping.exe` 子进程；**必须把诱饵的 stdout/stderr 重定向到文件**，否则它会占住调用方的输出管道，实测会让工具调用一直等到超时并被强制终止。
2. 写一个计划文件：`MainPid`＝诱饵父 PID、`ExePath`＝**真实 exe 路径以外**的任意路径（填成真实路径会让兜底清理把真应用一起杀掉）、`Port=null`、`Relaunch=false`、`DelaySeconds=0`、`GracefulSeconds=2`、`TaskName`＝不存在的任务名、`ScriptPath`＝本脚本。
3. 运行 `-Mode Worker -PlanFile <plan>`，校验：诱饵父子都消失、真实应用进程数与 PID 完全不变、日志出现 `PHASE=GRACE` → `PHASE=KILL taskkill` → `RESULT=OK`。
4. 判定逻辑可用合成日志离线检验：`-Mode Verify -LogRoot <自制日志目录>`（含 `RESULT=OK` 判 PASS；只有 `PHASE=START` 判 INCOMPLETE）。
5. **不要从 agent 的 shell 里前台等待 Worker 跑完**：实测反复这样调用会让工具调用直接以 exit `-1`（4294967295）结束且输出全部丢失。把自测写成脚本，用 `Start-Process -WindowStyle Hidden -RedirectStandardOutput/-RedirectStandardError` 分离启动，脚本每步向文件追加进度，再轮询该文件读取结果。

## 7. 交付报告要求

用中文报告，至少包含：旧主进程 PID 与端口/URL → 使用的启动方式（Task/Wmi/Process）→ 日志与计划文件路径 →（重启后）`Verify` 的结论与 PID/端口对比 → 未验证项（如界面功能、插件行为需用户自行确认）→ 提醒用户重新打开客户端后自行检查关键功能。


## 6.2 Original-session continuation (retired 2026-12-13)

DSH 0.3.0-rc.1 ships the official `@deepseek-ai/dsh-session-auto-resume` bundle, which marks every running ordinary Session and resumes it after a Host restart. That is now the single continuation mechanism. The local `pending-continuation.json` handoff and its consumer were retired to avoid duplicate continuation messages.

`-ContinueSession` remains accepted for compatibility with old scripts, but it is a no-op: the script logs a warning and does not write a handoff file. Use the official bundle instead; it is enabled in the desktop profile by default.