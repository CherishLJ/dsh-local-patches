/**
 * 本 profile 对第三方插件所做本地改动的**唯一定义**。
 *
 * 当前包含两处：
 *
 * 1. ds-bot 的子代理开关（`src/host/tools.js`）—— 让配置里的
 *    `allowSubagents: true` 能放行委托工具；
 * 2. WorkBuddy 本机桥的客户端探测（`.env` 的 `WORKBUDDY_APP_EXECUTABLE`）
 *    —— 见 `lib/workbuddy-bridge-heal.js`，不在这里（它不写 node_modules）。
 *
 * marvis 相关的补丁已于 2026-11-18 移除：该渠道被上游账号级风控（`4100404`）
 * 整体拦截，已弃用，相关改动一并撤销。
 * 群聊防空转补丁（`src/host/groups.js`）同日在 2026-11-18 移除：上游已把
 * 「已收到/已完成」等「已」形补进自己的状态词表，本地补丁失去意义，且每次
 * 升级都要重新对锚点。
 *
 * 每个补丁是一份纯数据描述：目标文件 + 一组编辑。`apply.js` 只负责执行，
 * 不含任何针对具体插件的分支 —— 加新补丁只改这个文件。
 *
 * ## 每条编辑必须自带 `marker`
 *
 * 状态判定**不靠数 `find` 命中次数**，而是靠一个只有打完补丁才存在的字符串：
 *
 * | 状态 | 判据 | 动作 |
 * | --- | --- | --- |
 * | 已应用 | 文件含 `marker` | 跳过 |
 * | 可应用 | 不含 `marker`，且 `find` 恰好命中 1 次 | 写入 |
 * | 冲突 | 不含 `marker`，但 `find` 命中 0 次或多次 | **不写**，报告 |
 *
 * ⚠️ **为什么必须这样**（踩过的真坑）：插入型编辑的 `replace` 天然包含
 * `find`（在 A 前面插入一行 ⇒ `replace` = 新行 + A）。若用「find 命中 + replace
 * 命中 ⇒ 冲突」来判定，那么**刚打完的补丁会被自己判成冲突**，第二次检查就报错。
 * 第一版就是按命中数写的，e2e 里当场暴露。`marker` 是唯一不产生这种自指的判据。
 *
 * ## 冲突必须失败关闭
 *
 * 上游改了结构时硬打会写出半破损的 JS，插件在宿主启动时整个炸掉 ——
 * 那比「没打上」严重得多。宁可留原版加一条明确报错。
 */
import { assessUpstream } from './upstream.js'

const DSBOT_SUBAGENTS = {
  id: 'ds-bot/subagents',
  title: 'Bot 可委派子代理',
  plugin: 'ds-bot',
  file: 'src/host/tools.js',
  why: 'allowSubagents: true 时保留 delegation 工具；不配置时与上游默认一致',
  /*
   * 上游版本监控：这份补丁对**具体上游版本**成立。上游一升级，
   * 锚点可能失效（打不上）或上游自己实现了（补丁多余）。
   *
   * `upstream` 段描述「怎么判断」：
   * - `assess` 判定上游是否已经自己实现了同样的功能 → 实现了就该退役；
   * - `version` 记录上次确认成立的上游版本 → 版本变了就重新验证并重放。
   *
   * 详见 `lib/upstream.js`。
   */
  upstream: {
    assess: (profileDir, previous = null) => assessUpstream({
      profileDir,
      plugin: 'ds-bot',
      file: 'src/host/tools.js',
      previous,
    }),
  },
  edits: [
    {
      // 0.4.3 起上游把发布包里的注释剥掉了（tools.js 注释行 221→37），三个声明变成
      // 连续三行；锚点因此不再包含注释，与 ~/.dsh/plugin-patches/.../apply.mjs 逐字一致。
      // 替换后 HIDDEN_TOOLS / HIDDEN_SECTIONS 物理消失、不留残骸。
      marker: 'const BASE_HIDDEN_GROUPS = [[BLOCKING_QUESTION_TOOL, ...GOAL_TOOLS]]',
      find: [
        'const HIDDEN_TOOL_GROUPS = [[BLOCKING_QUESTION_TOOL, ...GOAL_TOOLS], DELEGATION_TOOLS]',
        'const HIDDEN_TOOLS = HIDDEN_TOOL_GROUPS.flat()',
        "const HIDDEN_SECTIONS = new Set([...HIDDEN_TOOLS.map(name => `tool:${name}`), 'tool:goal', 'team:policy'])",
      ].join('\n'),
      replace: [
        '// LOCAL PATCH: `allowSubagents: true` in the plugin config lets a Bot delegate to',
        '// subagents. Without it the upstream default stands — delegation tools stay hidden,',
        "// because a child agent's progress is not surfaced in the chat and it dies with the",
        '// part that started it.',
        'const BASE_HIDDEN_GROUPS = [[BLOCKING_QUESTION_TOOL, ...GOAL_TOOLS]]',
        'const HIDDEN_TOOL_GROUPS = [...BASE_HIDDEN_GROUPS, DELEGATION_TOOLS]',
        'const hiddenGroupsFor = (rt) => (rt?.config?.allowSubagents === true ? BASE_HIDDEN_GROUPS : HIDDEN_TOOL_GROUPS)',
        'const hiddenListFor = (rt) => hiddenGroupsFor(rt).flat()',
        'const hiddenSetFor = (rt) => new Set(hiddenListFor(rt))',
        'const hiddenSectionsFor = (rt) => {',
        '  // The guidance DSH writes into the prompt for the hidden tools. Agent Teams makes',
        '  // every root Session a Team Lead and tells it to spawn teammates in `team:policy`;',
        '  // its `team:identity` context is required, so DSH puts it back after any filter.',
        "  return new Set([...hiddenListFor(rt).map(name => `tool:${name}`), 'tool:goal', 'team:policy'])",
        '}',
      ].join('\n'),
    },
    {
      // 0.4.6 起上游把这一行拆成链式多行（.map/.filter 各自一行）。
      // 锚点必须逐字匹配上游的**当前**形态，否则 --check 判锚点失效。
      marker: 'const groups = hiddenGroupsFor(rt)',
      find: [
        '    const groups = HIDDEN_TOOL_GROUPS',
        '      .map(group => group.filter(name => !denied.has(name) && !held.added?.has(name)',
        '        && (initial ? (served === undefined || served.has(name)) : pending.has(name))))',
        '      .filter(group => group.length > 0)',
      ].join('\n'),
      replace: [
        '    const groups = hiddenGroupsFor(rt)',
        '      .map(group => group.filter(name => !denied.has(name) && !held.added?.has(name)',
        '        && (initial ? (served === undefined || served.has(name)) : pending.has(name))))',
        '      .filter(group => group.length > 0)',
      ].join('\n'),
    },
    {
      marker: 'if (rt?.config?.allowSubagents === true) return undefined',
      find: '    return DELEGATION_TOOLS.includes(exec.name) ? DELEGATION_REFUSAL : undefined',
      replace:
        '    if (rt?.config?.allowSubagents === true) return undefined\n'
        + '    return DELEGATION_TOOLS.includes(exec.name) ? DELEGATION_REFUSAL : undefined',
    },
    {
      marker: "[...hiddenSetFor(rt)].join(', ')",
      find: "      rt.warn('ds-bot: hiding %s on agent/created failed: %s', HIDDEN_TOOLS.join(', '), error)",
      replace: "      rt.warn('ds-bot: hiding %s on agent/created failed: %s', [...hiddenSetFor(rt)].join(', '), error)",
    },
    {
      marker: 'const hidden = new Set([...hiddenSetFor(rt)',
      find: '    const hidden = new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])',
      replace: '    const hidden = new Set([...hiddenSetFor(rt), ...hiddenSessionTools(id)])',
    },
    {
      marker: 'hiddenSectionsFor(rt).has(name)',
      find: '    if (HIDDEN_SECTIONS.has(name)) return true',
      replace: '      if (hiddenSectionsFor(rt).has(name)) return true',
    },
    {
      marker: 'const hiddenToolsFor = id => new Set([...hiddenSetFor(rt)',
      find: '  const hiddenToolsFor = id => new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])',
      replace: '  const hiddenToolsFor = id => new Set([...hiddenSetFor(rt), ...hiddenSessionTools(id)])',
    },
  ],
}


const DSH_CONTEXT_PROJECTION_API = {
  id: 'dsh-context/session-projection-api-0.3.0',
  title: 'dsh-context 0.3 Session Projection API 兼容',
  plugin: 'dsh-context',
  file: 'lib/index.js',
  why: '0.3.0-rc.1 将缓存读取迁到 sessionProjections.getProjectionsFromCache；旧 cachedSnapshot 绑定会让 dsh-context 的两个路由 Fiber 启动失败。',
  edits: [
    {
      marker: '/*LOCAL_PATCH_DSH_CONTEXT_030_HEADS*/',
      find: 'p=c.snapshot.bind(c),m=s.cachedSnapshot.bind(s)',
      replace: '/*LOCAL_PATCH_DSH_CONTEXT_030_HEADS*/p=(e,t)=>c.getProjections(e,t),m=(e,t)=>c.getProjectionsFromCache(e,t,{acceptLowerFormatVersion:!0})',
    },
    {
      marker: '/*LOCAL_PATCH_DSH_CONTEXT_030_SNAPSHOT*/',
      find: 'u=s.snapshot.bind(s),d=o.cachedSnapshot.bind(o)',
      replace: '/*LOCAL_PATCH_DSH_CONTEXT_030_SNAPSHOT*/u=(e,t)=>s.getProjections(e,t),d=(e,t)=>s.getProjectionsFromCache(e,t,{acceptLowerFormatVersion:!0})',
    },
    {
      marker: '/*LOCAL_PATCH_DSH_CONTEXT_030_SU*/',
      find: 'function su(e,t){if(e?.snapshot===void 0)return{};try{return ou(e.snapshot.call(e,t,ql))}catch{return{}}}',
      replace: '/*LOCAL_PATCH_DSH_CONTEXT_030_SU*/function su(e,t){if(e?.getProjections===void 0)return{};try{return ou(e.getProjections.call(e,t,ql))}catch{return{}}}',
    },
    {
      marker: '/*LOCAL_PATCH_DSH_CONTEXT_030_CU*/',
      find: 'function cu(e,t){if(e?.cachedSnapshot===void 0||t===void 0)return{};try{return ou(e.cachedSnapshot.call(e,t,ql))}catch{return{}}}',
      replace: '/*LOCAL_PATCH_DSH_CONTEXT_030_CU*/function cu(e,t){if(e?.getProjectionsFromCache===void 0||t===void 0)return{};try{return ou(e.getProjectionsFromCache.call(e,t,ql,{acceptLowerFormatVersion:!0}))}catch{return{}}}',
    },
    {
      marker: '/*LOCAL_PATCH_DSH_CONTEXT_030_CU_CALL*/',
      find: 'cu(e.get(`sessionProjectionCache`),a.header)',
      replace: '/*LOCAL_PATCH_DSH_CONTEXT_030_CU_CALL*/cu(e.get(`sessionProjections`),a.header)',
    },
    {
      marker: '/*LOCAL_PATCH_DSH_CONTEXT_030_JS*/',
      find: 'i=e.live?n.snapshot(e.session,Fs):t.cachedSnapshot(e.header,Fs)',
      replace: '/*LOCAL_PATCH_DSH_CONTEXT_030_JS*/i=e.live?n.getProjections(e.session,Fs):n.getProjectionsFromCache(e.header,Fs,{acceptLowerFormatVersion:!0})',
    },
  ],
}

/**
 * 全部补丁。新增补丁只往这里加一项。
 */
export const PATCHES = [DSBOT_SUBAGENTS, DSH_CONTEXT_PROJECTION_API]
/** 按插件分组的摘要，供工具输出与日志使用。 */
export function patchesByPlugin() {
  const out = new Map()
  for (const patch of PATCHES) {
    const list = out.get(patch.plugin) ?? []
    list.push(patch)
    out.set(patch.plugin, list)
  }
  return out
}