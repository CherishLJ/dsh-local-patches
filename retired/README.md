# 已退役：profile 配置守卫（2026-12-01）

本目录存放**已退役、但保留作证据**的代码。它们不再被 `index.js` 导入。

## config-guard.js.retired

### 它曾经做什么

自动维护 profile 的 `cordis.patch.yml`，把 `llm-subscriptions` 的 `providers`
收窄成 `[grok, copilot]`，从而让 provider id `antigravity` 归 **dsh-agy-link**。

### 为什么存在（2026-11-30 的真实故障）

两个插件注册同一个 provider id `"antigravity"`：

| 插件 | 显示名 | 注册方式 |
| --- | --- | --- |
| dsh-plugin-subscriptions | `Google Antigravity`（直连 OAuth） | `[...new Set(config.providers ?? [...PROVIDER_IDS])]`，默认含 antigravity |
| dsh-agy-link | `Antigravity (agy CLI)` | `ctx.llm.registerAdapter(["antigravity"], adapter)`，`try/catch` 包着 |

subscriptions 在 `dsh.profile.bundles` 里排序靠前 ⇒ **先注册即占住路由**。
agy-link 的注册失败**只写一行日志**，于是它 `/status` 全绿、`agy_image` 生图可用、
目录里模型都在，**但整组不进模型选择器** —— 所有自检都通过，只有用户看得见的那处不对。

### 为什么退役

`dsh-plugin-subscriptions` 于 **2026-12-01 07:12** 通过插件市场卸载。
冲突的两方只剩一方，前提不复存在：agy-link 现在独占 `antigravity` 路由。

因此：

1. 守卫生成的配置行 `- id: llm-subscriptions` 已成为**孤儿**（加载器报
   "warned and skipped"），已从 profile 删除；
2. 说明那一大段冲突事实的注释也一并清除（它描述的问题已不存在）；
3. `index.js` 不再导入本模块，工具输出里也没有「profile 配置」这一段了。

### 退役前修掉的两个 bug（值得记住）

退役时本模块刚被修过两处，都是**真实故障**而非理论风险：

| bug | 表现 | 修法 |
| --- | --- | --- |
| 维护已卸载插件的配置 | 插件都没了，守卫照旧判 `APPLIED`、照旧「补写」；若某次清理删掉那行，守卫会**把它补回去**并报告成功 | `pluginInstalled()` 查 `node_modules/<plugin>/package.json`，不在就报 `NOT-INSTALLED` 且一个字节都不写 |
| 重复追加同名条目 | 条目存在但没写 `providers` 时，`replaceProvidersValue()` 返回 `null`，代码退回「追加 PAYLOAD」⇒ 文件里两条 `- id: llm-subscriptions` | 加 `insertProvidersValue()` 就地插入 |

### 如果将来要恢复

前提是**重新装上 dsh-plugin-subscriptions**。那时需要先确认冲突是否回归
（读 `subscriptions/lib/index.js` 看 `PROVIDER_IDS` 默认值是否仍含 `antigravity`），
再把 `retired/config-guard.js.retired` 改回 `lib/config-guard.js` 并恢复
`index.js` 里的三处调用（导入、工具报告段、加载时自动补写段）。
`git` 里没有历史 —— 本目录是唯一存档。

### 教训

> 一个「有前置假设」的守卫，必须在假设失效时**自己停手**，否则它会把
> 「维护」变成「制造孤儿配置」。前置假设是「目标插件装着」，检查成本很低
> （一个 `access()`），而漏检的代价是一条永久驻留、没人说得清来历的配置。
