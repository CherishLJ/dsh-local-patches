# 本地补丁管理

这个插件管**两件事**，形态不同、各自独立，但都在这一处：

| | 运行时功能 | 文件补丁 |
| --- | --- | --- |
| **管什么** | 「会话挂载即开启 Agent Teams」 | 「Bot 可委派子代理」（ds-bot） |
| **怎么实现** | 调 DSH 官方 API `ctx.agentTeams.setEnabled()` | 改 `node_modules/ds-bot/src/host/tools.js` |
| **生效方式** | **热生效**（改插件文件后 HMR 自动重载，下个请求就用上） | **需重启**（Node 模块加载时固化） |
| **升级影响** | 不受影响 | 会被 `pnpm install` 冲掉 → 需重放 |
| **查状态** | 工具 `local_team_status` | 工具 `local_patches` |

两者互不依赖：文件补丁可以全部回退，运行时功能照常工作；反之亦然。

## 为什么需要它

`node_modules` 里的插件每次 `pnpm install`、市场升级或插件更新，都会被换回上游原版。
本地改动因此在升级后**静默消失**——功能看着没坏，只是某个你已经习惯的行为悄悄没了。

在此之前，这些补丁散在 `~/.dsh/plugin-patches/<每个补丁一个目录>/` 下，
每个目录一个 `apply.mjs`、一份 `orig/` 基准和一份 README，需要人记得「升级后去跑一下」。
本插件把这件事收进一个可见入口。

## 包含哪些补丁

| 插件 | 补丁 | 作用 |
| --- | --- | --- |
| ds-bot | Bot 可委派子代理 | 配置 `allowSubagents: true` 时保留 delegation 工具；不配置时与上游默认一致 |

> 群聊防空转补丁（`src/host/groups.js`）已于 2026-11-18 移除。
> profile 配置守卫（subscriptions 让出 antigravity 路由）已于 2026-12-01 退役，
> 见下文「已退役：配置守卫」与 [`retired/README.md`](../retired/README.md)。

## 运行时功能：会话挂载即开启 Agent Teams

### 做什么

会话挂载时检查 Agent Teams（多智能体协同）是否开启，没开就打开。
效果：**只要加载了本插件的会话，都是 Team 态。**

### 为什么需要它

profile 里已经挂了 `agent-team / defaultEnabled: true` 兜底，但上游对它的语义
边界写得很死（`@deepseek-ai/dsh-agent-team` 的实现）：

```js
ctx.on("agent/created", async ({ agent, source, signal }) => {
  if (source !== "startup" || agent.session.header.origin === "subagent") return
  if (this.projection.stateOf(agent.session).enabled !== undefined) return
  await this.setEnabled(agent, true, signal)
})
```

两个缺口：

1. **`source !== "startup"`** ⇒ **恢复（resume）的会话永远拿不到默认值**；
2. **`enabled !== undefined`** ⇒ 任何保存过选择的会话（包括用户手动关掉的）都不会被改写。

第 1 条是实际影响最大的：重启后恢复的会话、ds-bot 恢复的 Bot 会话，都拿不到 Team。

### 怎么做的

- 监听 `agent/created`（**不**按 `source` 过滤，所以 resume 也算）；
- 对**根**会话调 `ctx.agentTeams.setEnabled(root, true)`——Team 模式是整棵子树共享的，
  根写一次即可，给后代写会被 `TEAM_LEAD_REQUIRED` 拒绝；
- 插件加载时补扫一遍已活着的会话（那些不会再触发 `agent/created`）；
- 走 `agentTeams.setEnabled` 而不是自己写 `team/mode` 事件——`team/mode` 是 DSH 的
  **必读事件**，插件不能自己造新的事件类型。

### 验证过的行为

在隔离 profile（`dsh --profile teamtest`）里做的 A/B 对照，`defaultEnabled` 全部为 `false`：

| 场景 | 结果 |
| --- | --- |
| 有插件、新建会话 | 写入 `team/mode {"enabled":true}` ✅ |
| 无插件、新建会话 | **没有** `team/mode` 事件 ✅（对照） |
| 有插件、**恢复**旧会话 | 写入 `team/mode {"enabled":true}` ✅（这正是 `defaultEnabled` 覆盖不到的那一类） |

恢复后该会话的工具表从 23 个变成 29 个，多出 `team_task_create` / `team_task_get` /
`team_task_list` / `team_task_update`，系统提示里也出现了 Team 策略段。

### 查状态

工具 `local_team_status`：列出每个活着的根会话的 Team 开关状态，以及本插件的
处理统计（见到几个 / 开启几个 / 原本已开几个 / 失败几个）。

### 边界

- **不碰委派工具的屏蔽**。ds-bot 上游的设计是「Bot 不派子代理」（#798），
  它把 `subagent` / `workflow` / `ralph` / `send_message` 等委派工具从 Bot 会话里
  屏蔽**并用 guard 拒绝调用**，那段逻辑与 Team 模式**无关**。
  实测（用真实 ds-bot 源码跑四种组合）：Team 开着而 `allowSubagents` 关着时，
  Bot 拿到的工具表里**依然没有** `subagent`，调用它照样被拒绝。
  ⇒ **Team 模式不能替代 `allowSubagents` 补丁**，两者是独立的两件事。
- **会覆盖用户的手动关闭**。本功能被要求「保证所有会话都是 Team 态」，
  所以用户手动关掉的会话会被重新打开。这是设计取舍，不是 bug。
- **缺服务时静默跳过**。`agentTeams` / `subagents` / `agents` 都是可选服务，
  在事件回调里现取，缺哪个跳过哪个，不会让插件整体失效，也不会搞死会话创建
  （监听器跑在 `agent/created` 的串行投递链上，抛错会让整个 Agent 创建失败）。

## 已退役：配置守卫（2026-12-01）

曾有一条「配置守卫」自动维护 `cordis.patch.yml` 里的 `llm-subscriptions` 覆盖行，
让 provider id `antigravity` 归 `dsh-agy-link` 而不是 `dsh-plugin-subscriptions`。
**整套已退役**，原因与细节见 [`retired/README.md`](../retired/README.md)。

一句话：`dsh-plugin-subscriptions` 已于 2026-12-01 07:12 卸载，两个插件争同一个
provider id 的前提不复存在，agy-link 现在独占该路由。因此结合以下动作：

- profile 里的覆盖行 `- id: llm-subscriptions` 已删除（它当时已是孤儿，加载器会
  "warned and skipped"）；
- 描述那场冲突的说明注释一并清除；
- `lib/config-guard.js` 移到 `retired/config-guard.js.retired`；
- `index.js` 不再导入它，`local_patches` 输出里也不再出现「profile 配置」段。

现在这个插件**只管两类事**：ds-bot 的文件补丁（`local_patches`）与
Team 模式自动开启（`local_team_status`）。

> ⚠️ 若日后重装 `dsh-plugin-subscriptions`，先确认冲突是否回归
> （读它的 `lib/index.js` 看 `PROVIDER_IDS` 默认值是否仍含 `antigravity`），
> 再决定是否恢复守卫。`retired/` 里有完整代码与恢复步骤。

## 文件补丁：Bot 可委派子代理

### 它做什么

给 ds-bot 的 `src/host/tools.js` 打一个补丁，让插件配置里的 `allowSubagents: true`
能真的放行委派工具。上游把委派工具无条件藏起来（子代理的进度不进聊天、且随
发起它的会话 part 一起死），补丁把这个行为改成「由配置决定」。

不写 `allowSubagents` 时，补丁态与上游**行为等价**（工具照旧隐藏）。

### 开关在哪配

`cordis.patch.yml` 的 `- id: bot` 行：

```yaml
- id: bot
  disabled: false
  config:
    allowSubagents: true
```

### 为什么必须是文件补丁，不能用运行时做

上游代码里**根本没有** `allowSubagents` 这个键（`HIDDEN_TOOL_GROUPS` 是写死的常量），
所以运行时改 config 对上游版本完全无效。补丁提供的正是这个「开关」本身。

补丁态下 `hiddenGroupsFor(rt)` 与 guard 都是**调用时**读 `rt?.config?.allowSubagents`，
所以理论上插件也能在运行时改 `fiber.config.allowSubagents`（`fiber.config` 与插件
收到的 config 是同一对象引用）。**但当前决定不这么做**，理由：

- 静态配置（`cordis.patch.yml`）是**稳的**——`fiber.update()` 会把 config 重置回
  profile 的值，运行时改是「一次性覆盖」，遇到插件配置更新就被冲掉；
- 运行时改是**按插件**的（`rt.config` 全局一份），做不到「按会话」，
  而 Team 开关是按会话的——两件事的粒度本来就不同，混在一起反而更难推理；
- 补丁已经在跑，`allowSubagents: true` 一行配置就够，不值得再加一层隐式行为。

### 它和 Team 模式的关系

**互相独立，谁也替代不了谁。** 实测（真实 ds-bot 源码跑四种组合）：

| Team | allowSubagents | Bot 拿到 subagent | Bot 拿到 team_task_* |
| --- | --- | --- | --- |
| 关 | 关 | 无 | 无 |
| 关 | 开 | **有** | 无 |
| 开 | 关 | 无 | 无 |
| 开 | 开 | 有 | **有** |

注意 `team_task_*` 也在 ds-bot 的 `DELEGATION_TOOLS` 里 ⇒ **Bot 会话要同时拿到
subagent 和 team_task_*,两个开关都得开**。

而**普通 DSH 会话**（不是 ds-bot 的 Bot 会话）的 subagent 与这个补丁**无关**——
ds-bot 只管 Bot 会话，普通会话的子代理工具一直可用。

## 用法

对 Agent 说「跑一下 local_patches」，或者：

- **只查看**：`local_patches` 不带参数，报告每个补丁的当前状态；
- **应用**：`local_patches` 传 `apply: true`，写入所有「待应用」的补丁。

状态：

| 状态 | 含义 | 自动写盘 |
| --- | --- | --- |
| 已应用 | 目标文件里已有该补丁的标记 | — |
| 待应用 | 是上游原版，锚点唯一 | ✅ `apply: true` 时写入 |
| 冲突 | 锚点命中 0 次或多次 | ❌ **绝不写**，需要人按新版重新对锚点 |
| 未安装 | 目标文件不在本 profile（`node_modules/<plugin>/<file>` 读不到） | — |
| 不适用 | 配置守卫的目标插件整体未安装 | — |

**冲突为什么必须失败关闭**：上游一改结构，硬打会写出半破损的 JS，那个插件在宿主
启动时整个炸掉——比「没打上」严重得多。宁可留原版加一条明确报错。

## 边界与已知限制

1. **不自动写盘**。加载时只做一次自检，用一条 warn 提示「有几处待处理」；
   真正的写入必须显式调用工具。改 `node_modules` 是不可逆的外部副作用，
   而启动时机不确定，失败也没人看得到。
2. **文件补丁需要重启**才生效：`src/host/*.js` 是 Node 侧模块，在插件加载那一刻固化。
3. **写前会 `unlink`**：pnpm hoisted 布局下这些文件可能是 store 的硬链接，
   直接覆写会污染 pnpm store、连带影响其它 profile。
4. 补丁的锚点是与具体上游版本绑定的。上游改结构时状态会变成「冲突」——
   那是预期行为，按报错里的锚点信息重新对一次即可。
5. **profile 目录来自 `profileContext` 服务**（详见下一节）。

## 取 profile 目录（2026-12-01 修）

本插件曾经**在桌面端完全跑不通**，根因就在这一个值上。

### 症状

`local_patches` 一律返回「拿不到 profile 目录」，而加载自检因为同一个空值整段跳过
⇒ 补丁状态从来没人报过，配置守卫（当时还在）也从来不会补写。它并非「上次没触发」，
而是**从来没有运行过**。

### 根因

原实现只认两个来源，而两者在桌面 profile 里都不存在：

| 来源 | 实际情况 |
| --- | --- |
| `exec.profileDir` | `exec` 是 `ToolExecutionInput`，字段只有 `callId / rootCallId / name / schema / arguments / agent / toolSet / parent / signal` —— **没有这个字段** |
| `process.env.DSH_PROFILE_DIR` | 宿主 `process.env` 里只有 `DSH_SHELL` / `DSH_SESSION_ID` / `DSH_PTY_SESSION_ID`。`DSH_PROFILE` 与 `DSH_PROFILE_DIR` 注册在**工具执行环境**（被 shell 子进程继承），宿主进程自己读不到 |

### 正确来源

DSH 内核启动时会把 profile 事实作为服务注入：

```js
hostCtx.provide('profileContext', profileContext)
// profileContext.dir        → C:\Users\<u>\.dsh\profiles\desktop
// profileContext.patchPath  → ...\cordis.patch.yml
```

dshmarket 也从同一处取（`ctx.get('profileContext').installAnchor`）。

`resolveProfileDir(ctx, exec)` 的顺序是 **服务 → 工具输入 → 环境变量**，
都拿不到才返回 `undefined`。工具与加载自检共用它。

> 教训：读「宿主知道的路径」时，优先找**宿主注入的服务**，而不是猜环境变量。
> 环境变量的可见性是分层的 —— 子进程有、宿主进程不一定有。

## 已移除：群聊防空转补丁（2026-11-18）

原先还有一处改 `src/host/groups.js`：把 `IDLE_ACK_WORDS` 里的
`收到|完成|了解` 扩成 `已?收到|已?完成|已?知悉|已?了解`，让 Bot 回一句「已完成」
时算状态帖而不是内容，避免群聊自问自答空转。

**移除原因**：它把本 profile 永久绑在 ds-bot 的一个内部常量上。上游 0.3.8 至今
仍缺这些「已」形（实测：`isIdleRelayText('已完成')` 在上游返回 `false`，
即计入内容），但每逢升级都要重新对一次锚点，收益与成本不成比例。
`src/host/groups.js` 已还原为上游原版（sha256 `22265ba1…`，逐字节一致），
`lib/patches.js` 与旧脚本 `~/.dsh/plugin-patches/ds-bot-subagent-idle-optimized/`
里的对应条目一并删除 —— 否则旧脚本会在下次升级时把那处编辑重新打回去。

**实测代价**（上游 vs 打补丁版，用真实 `isIdleRelayText`）：

| 输入 | 上游原版 | 打补丁版 |
| --- | --- | --- |
| `已完成` / `已收到` / `已知悉` / `已了解` | 计入内容 | 状态帖 |
| `完成` / `收到` / `了解` / `明白` | 状态帖 | 状态帖 |
| `已完成，下一步部署` | 计入内容 | 计入内容（整句锚定，不误判） |

即：移除后，「已完成」这类短回复在群聊里会被当成有内容的发言。
若日后需要恢复，两处（`lib/patches.js` 与旧脚本）必须同时加回。

## 已移除：marvis 相关补丁（2026-11-18）

本插件曾同时管理两处 `dsh-providers-hub` 的 marvis 改动（`4100406` 内容级拦截
与账号风控分开报、换号前重新分类能读到业务码），外加一个 `llm/stream` 运行时钩子。

**移除原因**：marvis 渠道被上游**账号级风控**（`4100404 请求被风控拦截`）整体拦截，
已弃用。判定依据是实测而非推断：

- 5 个账号全部 `4100404`，而同一账号的钱包接口返回 `HTTP 200`、余额 1000 万 tokens、`status: 1`
  ⇒ 账号态正常，只有推理端点被拦；
- **空 JSON `{}` 与只带 `model` 的请求同样被拦** ⇒ 与请求内容无关；
- 换 AgentTag / Scene / UA、删除非必要头、切国内直连，全部仍 `4100404`
  ⇒ 不是请求头或出口 IP 单点问题。

那两处文件补丁已**反向还原为纯净上游**（sha256 与升级前备份逐字节一致），
运行时钩子与 `lib/marvis-stream.js` 一并删除。`node_modules` 里不再留任何
未被本插件追踪的本地改动。

## 新增一个补丁

只改 `lib/patches.js`：往 `PATCHES` 里加一项，写明 `plugin` / `file` / `why`，
以及每条编辑的 `marker`（打完补丁才存在的字符串）、`find`（上游原文）与 `replace`。

⚠️ **`marker` 必须选一个 `find` 与 `replace` 都不包含的稳定片段**。
第一版按「数 `find`/`replace` 命中次数」判定状态，遇到插入型编辑
（`replace` 天然包含 `find`）时会把刚打完的补丁判成冲突——`marker` 是唯一不产生自指的判据。

⚠️ **`replace` 里可以放 `$`，但要清楚它怎么被写入**。
`String.prototype.replace` 会把替换串里的 `$&`、反引号形式、`$'`、`$1` 当成
**替换模式**展开，而不是原样插入。`lib/apply.js` 因此改成传函数
（`next.replace(edit.find, () => edit.replace)`），替换值原样落盘。

这个坑不是假想：2026-12-01 修这个插件时，写文档的脚本用 `String.replace`
拼一段含 `$'` 的说明文字，结果 `$'` 被展开成「匹配位置之后的全文」，
`lib/apply.js` 当场被写坏成两份内容（`node --check` 报
`Identifier 'readFile' has already been declared`）。同一个机制作用在本插件写
`node_modules` 的那条路径上，就会**静默改坏别人的源码**。

## 附：重启宿主的正确姿势（2026-11-30 踩坑）

本 profile 的配置守卫与 provider 路由**都要重启宿主才生效**（provider 在插件加载时
注册并固化）。重启用：

```powershell
& "$env:USERPROFILE\.agents\skills\restart-desktop\scripts\restart-dsh-desktop.ps1" `
  -Mode Restart -AcknowledgeSessionLoss
```

**不要显式传 `-LaunchMethod Process`**。默认 `Auto` 的解析顺序是
`Task → Wmi → Process`，第一项就成功，根本不会用到 `Process`。

`Process` 是**最后回退**，它的工作者**位于 DSH 自己的进程树内**，而重启流程
本身要执行 `taskkill /PID <主进程> /T /F`（`/T` = 连子进程一起杀）—— 于是工作者
刚杀完旧进程，就把自己也杀了，日志停在 `PHASE=KILL`，**新进程永远不会被拉起**。

实测日志（2026-11-30 23:10）：

```
launcher=Process pid=19992（警告：该工作者位于应用进程树内，可能随杀进程一起终止）
PHASE=DELAY 等待 5s 让调用方收尾
PHASE=GRACE CloseMainWindow=True（窗口可能只是隐藏到托盘，等待 8s 后强制结束）
PHASE=KILL taskkill /PID 26360 /T /F
                                        ← 到此为止，没有 PHASE=RELAUNCH
```

脚本**事先就警告了**这一点（日志里那句括号），所以看到「可能随杀进程一起终止」
就该换回默认值。教训：这类带 `Auto` 回退链的工具，**不要手动指定某个具体档位
除非有明确理由**——`Auto` 的价值正是让工具自己去挑能用的那条。

排查时先 `-Mode Verify`（只读）：它会读最近日志给出 `PASS` / `FAIL` / `INCOMPLETE`，
`INCOMPLETE` 就说明工作者中途死了，此时应用通常需要手动拉起。
---

## 自愈：上游版本感知（2026-12-05）

### 问题

本地补丁是对**某个具体上游版本**的改动。上游一升级，补丁的前提就可能失效：

- 锚点变了 → 补丁打不上（`CONFLICT`），功能**静默消失**；
- 上游自己实现了同样的功能 → 补丁变成多余的，甚至互相冲突。

过去这件事只有「每天跑一次维护脚本、看日志里有没有 `skipped-incompatible-patch`」
才能发现，而且要人读日志。插件被升级冲掉补丁更是**每天**都会发生的常规事件 ——
维护脚本每天更新插件，装一次就把补丁覆盖回上游原版。

### 做什么

加载时（以及维护脚本 Step 4b）自动做三件事：

| 动作 | 判据 | 结果 |
| --- | --- | --- |
| **重放** | 补丁被冲掉，但锚点仍成立（`APPLICABLE`） | 直接写回去 |
| **退役** | 上游已自己实现（`obsolete`） | 移进 `retired/`，留说明 |
| **不上手** | 锚点失效（`CONFLICT`） | **不写**，只报告，等人 rebase |

「退役」与「重放」的区别是**前提是否还存在**：锚点坏了说明上游改了结构，
得人来看；上游自己实现了说明这个补丁已经没有存在意义，可以自动归档。

### 怎么判断「上游自己实现了」

不用版本号猜，看**源码事实**：

1. 上游源码里出现 `allowSubagents`（上游认这个配置键了）；
2. 委托工具不再被无条件屏蔽。

两条都成立才算 `obsolete`。

### ⚠️ 一个必须避开的陷阱：自证

判定「上游是否支持」时**不能直接读磁盘上那个文件** —— 它可能已经被本地补丁
改过了，而补丁自己就写入了 `allowSubagents`。拿它判「上游是否支持」会自证：

```
打完补丁的文件必然含 allowSubagents ⇒ 永远判成「上游已实现」⇒ 补丁被误退役
```

（这个 bug 在实现时真的踩到了：第一次跑自愈就把补丁退役了。）

解决办法分两层：

1. 文件里含本地补丁的标记（`LOCAL PATCH:` 注释）⇒ 说明它被改过，
   **不能**用它判断上游行为；
2. 真的需要判断时，去拉 **npm 上的 pristine tarball**（`npm pack`），
   那里才有上游的真实形态。拿不到（离线）时按「仍需补丁」处理 ——
   宁可多留一份补丁，也不要在上游真的实现了之后还乱打。

### 新增的工具

`local_patch_status`（只读）：列出每条补丁的当前状态、上游版本判定结果，
以及 WorkBuddy 桥是否还需要本地兜底。

```
## ds-bot
- Bot 可委派子代理：APPLIED · 上游 0.4.7 → ok（上游原始发布物尚未支持 allowSubagents —— 本地补丁继续保留。）
## workbuddy 桥
- 客户端探测：already-correct —— .env 已指向当前可用的客户端 exe（WorkBuddy-app.exe），无需改动。
```

### WorkBuddy 桥的客户端探测（2026-12-05 新增）

WorkBuddy 5.12.3 改了安装布局：

```
<root>\WorkBuddy.exe                        ← 变成 launcher（545 KB）
<root>\versions\5.12.3\WorkBuddy-app.exe     ← 真正的主程序（204 MB）
```

插件与桥都按旧布局找 exe ⇒ 取不到 `atRestSecretKey` ⇒ 桥在跑但**完全不能用**
（报 `unparsable payload / no local login credential`）。

本插件的处置（`lib/workbuddy-bridge-heal.js`）：

1. **上游已适配** → 什么都不做（首选结局，补丁可退役）；
2. **上游没适配，但本机能算出正确路径** → 写 `.env` 的
   `WORKBUDDY_APP_EXECUTABLE`（插件官方支持的覆盖，最高优先）；
3. **算不出来** → 只报告，不乱写。

为什么走 `.env` 而不是改插件源码：`.env` 是插件**官方支持**的覆盖入口
（`BRIDGE_ENV_PASSTHROUGH` 里有这个键），插件会读它并注入桥子进程；
改 `node_modules` 里的源码则会在下次插件更新时被冲掉 —— 而插件更新是每天发生的。

`.env` 写在 `node_modules/@local/local-patches/../workbuddy-to-dsh/.env`
（插件根），是**按时临时补丁**：版本号写死，WorkBuddy 再更新要跟着改。
长期修复看上游仓库。

### 维护脚本的配合

`Invoke-DailyPluginMaintenance.ps1` 增加了：

- **Step 4b**：更新之后再跑一次自愈（插件加载早于插件更新，插件自愈看不到被冲掉的补丁）；
- **条件重启**：只有「某插件需要重启」或「ds-bot 版本变了 / 补丁状态异常」时才重启。
  之前是**每天无条件重启** —— 多数日子插件都支持热加载，重启纯属白杀，
  而且会打断正在跑的会话（这正是「重启后不能自动接管」的根因）。

开关：`-ForceRestart`（强制重启）/ `-NoRestart`（明确不重启）。

### 新增文件

| 文件 | 作用 |
| --- | --- |
| `lib/upstream.js` | 上游版本感知：读版本号、判定上游是否自己实现了、拉 pristine tarball |
| `lib/workbuddy-bridge-heal.js` | WorkBuddy 桥的客户端探测自愈 |

---

## 统一自愈引擎优化（2026-12-05）

### 职责收口

- `lib/patches.js`：补丁定义的唯一真源。
- `lib/apply.js`：`inspectFile()` 与统一 `selfHeal()` 入口。
- `lib/upstream.js`：按 ds-bot 版本缓存上游判定；版本不变时不再重复 `npm pack`。
- `lib/state.js`：profile 根 `.local-patches-state.json`，保存版本缓存、退役记录和桥状态。
- `lib/workbuddy-bridge-heal.js`：WorkBuddy 新布局探测与 `.env` 临时兜底。

每日维护脚本不再直接调用 `~/.dsh/plugin-patches/.../apply.mjs`：更新前 preflight 与更新后自愈都调用插件自己的 `inspectFile/selfHeal`，避免两份锚点定义漂移。

### 自愈返回结构

`selfHeal()` 返回 `items / changed / wouldChange / restartRequired / conflicts / retired / stateChanged`。

- `changed`：运行时文件或 `.env` 实际变化。
- `wouldChange`：DryRun 下本会变化。
- `restartRequired`：需要重启 DSH 宿主才生效。
- `conflicts`：锚点失效，必须人工 rebase。

### 退役语义

退役记录写入持久化 retired 表，后续加载直接跳过；补丁快照与原因归档到 retired/。手动工具也不会重新应用已退役补丁。

### WorkBuddy 自愈

插件加载与维护脚本都会调用 assessBridge：上游已适配则停止兜底；未适配则修复 .env 的 WORKBUDDY_APP_EXECUTABLE；只写配置并标记 restartRequired，不擅自重启桥。版本目录按数字 semver 排序。

### 维护脚本

Step 4 只检查 ds-bot 版本/配置，然后调用一次统一自愈。DryRun 全链路只读；补丁或 .env 实际写入会触发条件重启；自愈冲突纳入最终状态并返回非零退出码。定时任务已改为按需重启，仍只调用一次脚本。

### Restart handoff (retired 2026-12-13)

DSH 0.3.0-rc.1 ships the official `@deepseek-ai/dsh-session-auto-resume` bundle, which marks running ordinary Sessions and resumes them after a Host restart. The local `pending-continuation.json` consumer and the restart skill handoff writer were retired to avoid duplicate continuation messages. `-ContinueSession` remains accepted as a compatibility no-op; the skill logs a warning and writes no handoff.

---

## DSH 0.3.0-rc.1 兼容与 bundle 清理（v1.4.3）

### 精确版本兼容豁免

`compat/dsh-0.3.0-rc.1.json` 记录四个声明范围滞后、但已通过影子 Host 与浏览器加载验证的插件。`scripts/manage-compat.mjs` 只写 DSH 官方支持的 profile 本地 `compatibility.json`，不改包源码，也不把豁免扩散到其他版本。

### bundle 守卫加固

`lib/bundle-guard.js` 现在不仅过滤读到的非法名字，还会把已经写进 `package.json` 的非法条目清掉，并在返回值中报告 `removedInvalid`。这修复了维护脚本把旧 last-good 中的孤立 `@` 重新写回 profile 的问题。每日维护脚本的 PowerShell 副本也同步使用同一白名单，并把 last-good 写成真正的 JSON 数组。

### dsh-context 0.3.0-rc.1（v1.4.4）

`dsh-context@0.94.0` 仍绑定已移除的 `sessionProjectionCache.cachedSnapshot`，导致 Desktop Host 的两个路由 Fiber 失败。补丁把 heads/snapshot 路由与冷读助手改到 `sessionProjections.getProjections` / `getProjectionsFromCache`。旧 backfill 所需的 `coldSnapshot` 上游尚未提供等价接口，因此 dsh-context 的后台 backfill 保持关闭；面板、snapshot、heads 与冷读详情已验证可用。

### 退役 bundle 与重启钩子 Fail-Closed（v1.4.5）

bundle 守卫现在内置 DSH 0.3 的 `RETIRED_BUNDLES`：旧 profile 或 last-good 中的退役条目会被清理且不再补回，避免与 app-boot 的启动清理反复打架。每日维护脚本的 PowerShell 副本同步更新。

restart-desktop 技能升级到 1.4.1：显式指定的 `PreRelaunchScript` 不存在或退出非零时，工作者直接失败并且不拉起应用，不再静默跳过钩子后假报成功。

### Desktop 0.3 鉴权市场 API（v1.4.6）

0.3 的 Host 对市场 API 要求 owner Peer，旧的未鉴权 loopback 探测会拿到 401。`scripts/desktop-web-url.mjs` 通过本地 inspector 读取 Host 的 `webserver/entry-url`，维护脚本先用它建立 cookie session，再调用市场 API；旧版未鉴权 Host 仍走原路径。

### 可版本化的 PreRelaunch bundle 钩子（v1.5.0）

`scripts/pre-relaunch-bundles.ps1` 与 `scripts/pre-relaunch-bundles.mjs` 随插件分发，直接读取 profile 的 last-good 清单，在进程已停、尚未拉起的窗口修复 bundle，并可通过 `-Require` 强制关键 bundle 必须存在。这避免了每次重启都由临时脚本拼钩子。

### dsh-context 补丁退役（v1.5.0）

用户已卸载 dsh-context，对应的 0.3 Session Projection API 补丁从活动清单移除；需要恢复时可从 v1.4.4 标签取回。
