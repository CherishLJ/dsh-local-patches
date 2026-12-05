/**
 * 「会话挂载即开启 Agent Teams」。
 *
 * ## 它解决什么问题
 *
 * DSH 的 Agent Teams（多智能体协同）默认**关闭**：会话不带 `team/mode` 选择，
 * 只有用户在「模型与推理等级」菜单里手动打开「启用智能体团队协作」，Team 的
 * 四个任务工具（`team_task_create` / `team_task_get` / `team_task_list` /
 * `team_task_update`）与 `team:policy` 提示词才会出现。
 *
 * profile 里虽然已经挂了 `agent-team / defaultEnabled: true` 兜底，但它的语义
 * 边界很窄 —— DSH 自己的文档原话：
 *
 * > 已有选择优先，恢复 Session 时始终不应用默认值，包括从未保存选择的会话。
 *
 * 对应的实现是（`@deepseek-ai/dsh-agent-team`）：
 *
 * ```js
 * ctx.on("agent/created", async ({ agent, source, signal }) => {
 *   if (source !== "startup" || agent.session.header.origin === "subagent") return
 *   if (this.projection.stateOf(agent.session).enabled !== undefined) return
 *   await this.setEnabled(agent, true, signal)
 * })
 * ```
 *
 * 两个缺口：
 *
 * 1. **`source !== "startup"`** ⇒ 恢复（resume）的会话永远拿不到默认值；
 * 2. **`enabled !== undefined`** ⇒ 任何保存过选择的会话（包括用户手动关掉的）
 *    都不会被改写。
 *
 * 于是「重启后恢复的会话」「被 ds-bot 恢复的 Bot 会话」这类场景拿不到 Team。
 * 本模块改成**按会话判定**：会话一挂载就检查 Team 是否开启，没开就打开。
 *
 * ## 为什么走 `agentTeams.setEnabled` 而不是自己写 `team/mode` 事件
 *
 * `team/mode` 是 DSH 的**必读事件**（`{ enabled: boolean }`），旧读取器会拒绝这个
 * 未知事件类型而无法打开会话。事件类型由 DSH 拥有，插件不能自己造一个新的
 * `type`（见 practices.md「不要用新的 type 追加会话事件」）。
 * `ctx.agentTeams.setEnabled(agent, enabled)` 是官方入口：它追加合法的 `team/mode`
 * 事件并 flush 持久化，语义与用户在界面上点开关完全一致
 * （`if (this.isEnabled(root) !== enabled) root.session.append("team/mode", { enabled })`）。
 *
 * ## 只在根会话上动手
 *
 * Team 模式是**整棵子树共享**的：根的选择决定后代看到什么
 * （`agentTeams.isEnabled(caller)` 读的是 `rootOf(caller)` 的选择）。
 * 所以只对根会话写一次即可；给后代写会被 `setEnabled` 直接拒绝
 * （`TEAM_LEAD_REQUIRED`）。
 *
 * ## 与 ds-bot 的关系（重要，别混淆）
 *
 * ds-bot 上游的既定设计是「Bot 不派子代理」（#798），它把委派工具
 * （`subagent` / `subagent_fork` / `workflow` / `ralph` / `send_message` /
 * `list_agents` / `interrupt_agent` / `spawn_teammate` / `team_task_*` …）从 Bot
 * 会话里屏蔽**并用 guard 拒绝调用**。那个 guard 与 Team 模式**无关**：
 *
 * ```js
 * // ds-bot/src/host/tools.js
 * if (rt?.config?.allowSubagents === true) return undefined
 * return DELEGATION_TOOLS.includes(exec.name) ? DELEGATION_REFUSAL : undefined
 * ```
 *
 * 所以本模块**只管 Team 模式的开关**，不碰委派工具的屏蔽逻辑：
 *
 * - Team 模式开启 ⇒ 会话得到 `team_task_*` 与 `team:policy`；
 * - 但 ds-bot 的 Bot 会话能不能派子代理，仍由它的屏蔽/`allowSubagents` 决定。
 *
 * 两者是**两件独立的事**。把「Team 开着」当成「Bot 能派子代理」是错的 ——
 * 实测见报告：Team 开着而 `allowSubagents` 关着时，Bot 拿到的工具表里
 * 依然没有 `subagent`，调用它照样被拒绝。
 */

/**
 * 读一个可选服务，取不到就返回 `undefined`。
 *
 * `ctx.get(name)` 是 cordis 的 `reflect.get(name, strict = true)`：服务没被提供、
 * 提供方还没激活（`fiber.state !== 2`）或已卸载时返回 `undefined`，不会抛错。
 *
 * 用它取可选服务（`agentTeams` / `subagents` / `agents`）比写进顶层 `inject`
 * 安全 —— 后者会让整个插件在缺服务的 profile 里直接起不来。
 *
 * @param {object} ctx 插件上下文
 * @param {string} name 服务名
 * @returns {unknown} 服务实例或 `undefined`
 */
function service(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * 判定一个 Agent 是否是子代理树的根。
 *
 * `ctx.subagents.rootOf(agent)` 对根返回它自己，对后代返回树根。
 * 独立恢复的子代理没有存活根，`rootOf` 会抛 `SubagentError(UNAUTHORIZED)`。
 *
 * @param {object} agent DSH 的 Agent
 * @param {object} subagents `ctx.subagents` 服务
 * @returns {boolean} 是否是根
 */
function isRootAgent(agent, subagents) {
  if (agent === undefined || subagents === undefined) return false
  try {
    return subagents.rootOf(agent) === agent
  } catch {
    return false
  }
}

/**
 * 读一个根会话当前的 Team 选择。
 *
 * `agentTeams.isEnabled(root)` 读的是根会话投影里的 `enabled` 字段：
 * 缺省即关闭，`true` 即开启。
 *
 * @param {object} root 根 Agent
 * @param {object} agentTeams `ctx.agentTeams` 服务
 * @returns {boolean} Team 是否已开启
 */
function teamEnabled(root, agentTeams) {
  try {
    return agentTeams.isEnabled(root) === true
  } catch {
    return false
  }
}

/**
 * 装上这个功能。
 *
 * ## 为什么监听器挂在插件顶层 ctx 上
 *
 * `agent/created` 是**按 Agent 作用域投递**的事件（`ctx.serial(carrier, ...)`，
 * carrier 是该 Agent 的 scope target）。cordis 的作用域过滤规则是：
 * 「事件向上游流，不向下游流」—— 一个**没有作用域标签**的监听器（顶层插件
 * ctx 就是这样）可以收到所有 Agent 的事件。DSH 自己的 `dsh-agent-team`
 * 用的正是这个挂法，本模块照此办理。
 *
 * ## 为什么服务是「现取」而不是「注入」
 *
 * `agentTeams` / `subagents` / `agents` 都是可选服务。在事件回调里现取，
 * 缺哪个就跳过哪个，不会让插件整体失效。
 *
 * @param {object} ctx 插件上下文
 * @returns {{sweepLiveAgents: () => Promise<number>, stats: object}} 控制句柄
 */
export function installTeamAutoEnable(ctx) {
  /** 统计本次运行的结果，供状态工具与日志使用。 */
  const stats = { seen: 0, enabled: 0, alreadyOn: 0, skipped: 0, failed: 0 }

  /**
   * 给一个根会话打开 Team 模式。
   *
   * 任何一步失败都只记账、不抛错 —— 这个监听器跑在 `agent/created` 的串行
   * 投递链上，抛错会让**整个 Agent 创建失败**。一个「开不开 Team」的辅助功能
   * 不该有能力搞死会话。
   *
   * @param {object} root 根 Agent
   * @param {AbortSignal} [signal] Agent 创建的取消信号
   * @returns {Promise<string>} `enabled` / `already-on` / `skipped` / `failed: …`
   */
  const enableFor = async (root, signal) => {
    const agentTeams = service(ctx, 'agentTeams')
    const subagents = service(ctx, 'subagents')
    if (agentTeams === undefined || subagents === undefined) {
      stats.skipped += 1
      return 'skipped'
    }
    if (!isRootAgent(root, subagents)) {
      stats.skipped += 1
      return 'skipped'
    }
    if (teamEnabled(root, agentTeams)) {
      stats.alreadyOn += 1
      return 'already-on'
    }
    try {
      await agentTeams.setEnabled(root, true, signal)
      stats.enabled += 1
      return 'enabled'
    } catch (error) {
      stats.failed += 1
      const message = error instanceof Error ? error.message : String(error)
      const sink = ctx.logger?.warn ?? ctx.logger?.('warn')
      if (typeof sink === 'function') {
        sink.call(ctx.logger, `local-patches: opening Agent Teams for ${root?.session?.id ?? '?'} failed: ${message}`)
      }
      return `failed: ${message}`
    }
  }

  /**
   * 会话挂载时开启 Team 模式。
   *
   * `agent/created` 在 Agent 进入注册表之后、第一个模型步骤之前触发，
   * 所以此处写入的 `team/mode` 会被该会话的第一个请求看到。
   *
   * 与上游 `defaultEnabled` 的差别正是这里要补的两个缺口：
   *
   * - **不按 `source` 过滤** ⇒ resume 出来的会话也会被开启；
   * - **不按「已保存选择」跳过** ⇒ 用户手动关掉的会话也会被重新打开
   *   （这是本功能被要求的语义：保证所有会话都是 Team 态）。
   */
  ctx.on('agent/created', async ({ agent, signal }) => {
    if (agent === undefined) return
    stats.seen += 1
    await enableFor(agent, signal)
  })

  /**
   * 补一次「已经活着但没开」的会话。
   *
   * `agent/created` 只在新 Agent 创建时触发；插件加载时已经活着的会话不会
   * 再触发一次。而那些会话往往正是 resume 出来的（`defaultEnabled` 从不套用），
   * 所以这里必须显式补一轮。
   *
   * @returns {Promise<number>} 扫描到的活会话数
   */
  const sweepLiveAgents = async () => {
    const agents = service(ctx, 'agents')
    if (agents === undefined) return 0
    let list = []
    try {
      list = agents.list?.() ?? []
    } catch {
      return 0
    }
    for (const agent of list) {
      stats.seen += 1
      await enableFor(agent)
    }
    return list.length
  }

  /**
   * 补扫，但只在服务真的可用时才生效。
   *
   * 插件加载的时机与各服务的激活顺序不一定对齐：如果 `agentTeams` 还没激活，
   * `ctx.get('agentTeams')` 返回 `undefined`，那一轮补扫等于没做。所以这里
   * 最多重试几次，间隔递增，直到三个服务都就位。
   *
   * @returns {Promise<void>}
   */
  const sweepWhenReady = async () => {
    for (const delay of [0, 250, 1000, 3000]) {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay))
      if (service(ctx, 'agentTeams') === undefined) continue
      if (service(ctx, 'subagents') === undefined) continue
      await sweepLiveAgents()
      return
    }
  }

  // 插件加载时立刻补一轮。`ctx.effect` 托管它，插件卸载时自动撤销。
  ctx.effect(() => {
    void sweepWhenReady().catch(() => {
      // 补扫失败不影响插件其它功能（补丁查询/应用）。
    })
    return () => {
      // 监听器随 ctx 卸载，无需额外处理。
    }
  }, 'local-patches.teamAutoEnable')

  return { sweepLiveAgents, stats }
}
