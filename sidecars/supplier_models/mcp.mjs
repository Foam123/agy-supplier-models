import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  cancelSupplierAgent,
  clearFinishedAgentSessions,
  continueSupplierAgent,
  defaultLiveAsksDir,
  getAgentSession,
  listAgentSessions,
  mergeSupplierAgentWorktree,
  pauseAndSummarizeSupplierAgent,
  runSupplierAgent,
  saveLiveAskRecord,
  sendSupplierAgentMessage,
  startSupplierAgent,
  summarizeWorkerDiagnostics,
  waitSupplierAgents,
} from './agent.mjs'
import { DEFAULT_PAUSE_SUMMARY_PROMPT } from './teamwork.mjs'
import { CONSOLE_APP_URI, renderConsoleAppHtml } from './console_app.mjs'
import { pruneOrphanUiState } from './history_store.mjs'
import { defaultHealthStore, getEffectiveHealthEntry, isCoolingDown, loadHealthStore, pickFallbackModel, pruneOrphanHealthEntries, recordFailure, recordSuccess, resetHealth, summarizeHealthTelemetry } from './health.mjs'
import { defaultMcpBridge, discoverMcpServers, publicMcpCatalog } from './mcp_bridge.mjs'
import { loadActiveConversation, loadActiveWorkspace, loadMixConfig, normalizeConversationId, pickMixConfigPatch, pruneOrphanMixSettings, resolveEffectivePermissions, resolveImplicitConversation, saveMixConfig } from './mix_settings.mjs'
import { inferContextWindow, loadCatalog, probeModel, publicCatalog, redactText, resolveModelRef, streamCompletion } from './provider.mjs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const DEFAULT_CALL_TIMEOUT_MS = 60_000
const DEFAULT_MCP_WAIT_TIMEOUT_MS = 120_000
const MAX_MCP_WAIT_TIMEOUT_MS = 150_000
const DEFAULT_MCP_SYNC_AGENT_TIMEOUT_MS = 150_000
const MAX_MCP_SYNC_AGENT_TIMEOUT_MS = 155_000
const APP_ONLY_META = { ui: { visibility: ['app'] } }
const CONSOLE_PANEL_META = {
  ui: { resourceUri: CONSOLE_APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'global', title: '供应商模型' },
      { type: 'aux_pane', title: '供应商模型控制台' },
    ],
  },
}

const TOOLS = [
  {
    name: 'supplier_open_console',
    title: '供应商模型控制台',
    description: '打开供应商模型控制台面板（管理外接模型测速、MCP 工具桥接开关、混合协作开关、工作区与子 Agent 记录）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: CONSOLE_PANEL_META,
  },
  {
    name: 'supplier_list_models',
    description: '列出当前已配置的第三方供应商与模型列表（含健康度/延迟/冷却状态与混合开关状态，不含密钥）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'supplier_ask',
    description: '向指定第三方供应商模型发起单轮直答（无本地工具），支持单请求超时、冷却自动降级与精简返回。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '模型标识（如 "prov_id::glm-5.3" 或无歧义模型名 "glm-5.3"）。' },
        prompt: { type: 'string', description: '发送给第三方模型的提示词或问题。' },
        system: { type: 'string', description: '可选系统提示词。' },
        reasoning: { type: 'string', enum: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选推理强度。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流正文（默认 false，仅返回 reasoningChars 以节省主上下文）。' },
        timeoutMs: { type: 'integer', description: '单请求超时毫秒数（5000-300000，默认 60000）。' },
        autoFallback: { type: 'boolean', description: '遇冷却或 429/503/超时 时是否自动降级到同族或健康备选模型（默认 true）。' },
        conversationId: { type: 'string', description: '强烈建议传入当前主会话 Conversation ID；多会话并行时可防归属串台或未绑定。' },
      },
      required: ['ref', 'prompt'],
    },
  },
  {
    name: 'supplier_parallel',
    description: '并发向多个第三方模型发送同一问题并汇总结果，支持单模型超时、quorum 达标早停、冷却自动降级与精简输出。',
    inputSchema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '要并发询问的模型标识列表（1-8 个）。' },
        prompt: { type: 'string', description: '发送给所有模型的统一提示词。' },
        system: { type: 'string', description: '可选系统提示词。' },
        reasoning: { type: 'string', enum: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选推理强度。' },
        includeReasoning: { type: 'boolean', description: '是否返回每个模型的完整思考流（默认 false）。' },
        timeoutMs: { type: 'integer', description: '单模型超时毫秒数（5000-300000，默认 60000）。' },
        quorum: { type: 'integer', description: '可选达标早停数量（如 3 个里成功 2 个即返回，取消慢尾请求）。' },
        autoFallback: { type: 'boolean', description: '冷却/故障时是否自动替换或降级到健康备选模型（默认 true）。' },
        conversationId: { type: 'string', description: '强烈建议传入当前主会话 Conversation ID；多会话并行时可防归属串台或未绑定。' },
      },
      required: ['refs', 'prompt'],
    },
  },
  {
    name: 'supplier_agent_run',
    description: '同步运行带工具循环的第三方子 Agent（支持联网搜索、工作区文件/命令与外部 MCP 桥接）。因受 Antigravity 单次 MCP 调用 3 分钟硬上限约束，同步模式自动钳位在 155s 内并在到期前优雅收尾；多文件审查/长编码任务请优先使用 supplier_agent_start + supplier_agent_wait。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '模型标识（如 "prov_id::glm-5.3" 或模型名）。' },
        task: { type: 'string', description: '明确的子任务目标、文件范围与验收标准。' },
        cwd: { type: 'string', description: '可选：目标工作区绝对路径（多会话并行时建议显式传入，避免全局活跃工作区被覆盖；传 "" 表示纯联网模式）。' },
        conversationId: { type: 'string', description: '强烈建议传入当前主会话 Conversation ID；多会话并行时可防右侧栏工人归属串台（未传且同时有多个活跃会话且未传 cwd 时会拒绝猜测并报错）。' },
        mode: { type: 'string', enum: ['read_only', 'workspace_write'], description: '权限模式：read_only（默认）或 workspace_write。' },
        allowCommands: { type: 'boolean', description: '是否在 workspace_write 模式下允许执行 run_command（默认 false）。' },
        allowWeb: { type: 'boolean', description: '是否启用联网工具 web_search 与 web_fetch（默认 true）。' },
        allowExternalPaths: { type: 'boolean', description: '是否允许跨工作区读写全盘文件（省略时自动跟随主会话 Turbo/跨目录权限）。' },
        mcpServers: { type: 'array', items: { type: 'string' }, description: '可选：挂载给该子 Agent 的外部 MCP 服务名或别名列表（如 ["labview"]、["labview","mnemon"] 或 ["*"]；传 [] 禁用；省略时继承控制台默认配置）。' },
        autoFallback: { type: 'boolean', description: '所选模型处于冷却或首轮不可用（404/429/503）时是否自动降级到健康备选模型（默认 true）。' },
        reasoning: { type: 'string', enum: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选推理强度。' },
        system: { type: 'string', description: '可选覆盖默认系统提示词。' },
        maxTurns: { type: 'integer', description: '最大工具调用轮次（-1 表示不限，1-200；省略则继承控制台「工具轮次上限」设置）。' },
        advisorRef: { type: 'string', description: '可选：子代理内置 ask_advisor 工具咨询的强顾问模型（省略时自动继承控制台独立顾问或「顾问」角色；无明确理由切勿传 "none"，仅在确需禁用时传 "none"）。' },
        advisorReasoning: { type: 'string', enum: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：顾问模型的推理强度（默认 high）。' },
        advisorMaxUses: { type: 'integer', description: '可选：单任务允许子代理调用 ask_advisor 的最大次数（0-10，默认 3）。' },
        advisorFallbackPolicy: { type: 'string', enum: ['strict', 'same_provider', 'allowlist', 'auto'], description: '可选：顾问不可用时的切换策略；显式指定 advisorRef 或 autoFallback=false 时默认 strict（绝不静默切换）。' },
        advisorFallbackAllowlist: { type: 'array', items: { type: 'string' }, description: '可选：advisorFallbackPolicy="allowlist" 时允许降级到的顾问模型列表。' },
        enableAskMain: { type: 'boolean', description: '是否允许子代理在遇硬阻塞/需求歧义或需要申请拆分/接力新子代理时调用 ask_main_agent 挂起（status=waiting_advisor）求助主代理（默认 true）。' },
        timeoutMs: { type: 'integer', description: '同步总超时毫秒数（5000-155000，默认 150000；长任务请改用 supplier_agent_start）。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流（默认 false）。' },
      },
      required: ['ref', 'task'],
    },
  },
  {
    name: 'supplier_agent_continue',
    description: '基于已有 sessionId 续接第三方子 Agent 会话（支持跨进程恢复持久化的历史会话与已挂载 MCP）。批量续跑多个工人或长任务返工时，强烈建议传 async: true（立即在后台并行续跑，再用一次 supplier_agent_wait 统一收集），避免同步调用串行卡满 3 分钟 MCP 超时。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'supplier_agent_run / supplier_agent_start 返回的 sessionId。' },
        prompt: { type: 'string', description: '追加指令或返工要求。' },
        async: { type: 'boolean', description: 'true 时立即在后台异步续跑并返回 running（默认 false 同步等待）；续跑 ≥2 个工人时务必设为 true 并配合 supplier_agent_wait。' },
        disableTools: { type: 'boolean', description: 'true 时禁止本轮继续调用工具，直接基于已有上下文输出纯总结（默认 false）。' },
        maxTurns: { type: 'integer', description: '本轮最大工具轮次（-1 表示不限，1-200；省略则继承控制台「工具轮次上限」设置）。' },
        timeoutMs: { type: 'integer', description: '本轮超时毫秒数（async=true 默认 1800000 即 30 分钟，上限 3600000；async=false 默认 150000 且上限 155000 以防 MCP 超时）。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流（默认 false）。' },
      },
      required: ['sessionId', 'prompt'],
    },
  },
  {
    name: 'supplier_agent_status',
    description: '查询指定第三方子 Agent 会话的实时状态、思考尾段、工具画像（toolBreakdown/recentTools）、客观异常信号（signals）、累计 Token、fileDiffs 与修改文件列表，或列出最近会话。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选；传入则返回该会话详情及完整实时体检信息，不传则列出最近会话概览。' },
      },
    },
  },
  {
    name: 'supplier_agent_start',
    description: '异步启动后台第三方子 Agent 工人（立即返回 sessionId，用于并发编排多个第三方工人；支持 isolateWorktree=true 创建独立 git worktree 隔离编辑）。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '模型标识（如 "prov_id::glm-5.3" 或模型名）。' },
        task: { type: 'string', description: '明确的子任务目标、负责文件范围与验收标准。' },
        role: { type: 'string', description: '可选角色标签（如 "Frontend Worker"、"Security Auditor"），用于控制台进度展示。' },
        cwd: { type: 'string', description: '可选：目标工作区绝对路径（多会话并行时建议显式传入，避免全局活跃工作区被覆盖；开启 isolateWorktree 时须为 Git 仓库）。' },
        conversationId: { type: 'string', description: '强烈建议传入当前主会话 Conversation ID；多会话并行时可防右侧栏工人归属串台（未传且同时有多个活跃会话且未传 cwd 时会拒绝猜测并报错）。' },
        mode: { type: 'string', enum: ['read_only', 'workspace_write'], description: '权限模式：read_only（默认）或 workspace_write。' },
        allowCommands: { type: 'boolean', description: '是否在 workspace_write 模式下允许执行 run_command（默认 false）。' },
        allowWeb: { type: 'boolean', description: '是否启用联网工具 web_search 与 web_fetch（默认 true）。' },
        allowExternalPaths: { type: 'boolean', description: '是否允许跨工作区读写全盘文件（省略时自动跟随主会话 Turbo/跨目录权限；开启 isolateWorktree 时自动关闭以保证隔离）。' },
        mcpServers: { type: 'array', items: { type: 'string' }, description: '可选：挂载给该子 Agent 的外部 MCP 服务名或别名列表（如 ["labview"]、["*"]；纯代码只读审计/开发无需外部 MCP 时建议显式传 [] 以降低上下文负担；省略时继承控制台默认配置）。' },
        isolateWorktree: { type: 'boolean', description: '是否为该工人创建独立 git worktree 隔离写操作（多工人并发改代码时建议开启，默认 false）。' },
        autoFallback: { type: 'boolean', description: '所选模型处于冷却期时是否自动降级到健康备选模型（默认 true；显式点名固定模型时传 false 绝不静默切换）。' },
        queueOnQuota: { type: 'boolean', description: '模型或共享额度组处于冷却中时，是否进入 queued 排队等待恢复而非报错（默认 false；同组重型 Codex 超并发上限时自动排队）。' },
        reasoning: { type: 'string', enum: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选推理强度。' },
        system: { type: 'string', description: '可选覆盖默认系统提示词。' },
        maxTurns: { type: 'integer', description: '最大工具调用轮次（-1 表示不限，1-200；省略则继承控制台「工具轮次上限」设置）。' },
        advisorRef: { type: 'string', description: '可选：子代理内置 ask_advisor 工具咨询的强顾问模型（省略时自动继承控制台独立顾问或「顾问」角色；无明确理由切勿传 "none"，仅在确需禁用时传 "none"）。' },
        advisorReasoning: { type: 'string', enum: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：顾问模型的推理强度（默认 high）。' },
        advisorMaxUses: { type: 'integer', description: '可选：单任务允许子代理调用 ask_advisor 的最大次数（0-10，默认 3）。' },
        advisorFallbackPolicy: { type: 'string', enum: ['strict', 'same_provider', 'allowlist', 'auto'], description: '可选：顾问不可用时的切换策略；显式指定 advisorRef 或 autoFallback=false 时默认 strict（绝不静默切换）。' },
        advisorFallbackAllowlist: { type: 'array', items: { type: 'string' }, description: '可选：advisorFallbackPolicy="allowlist" 时允许降级到的顾问模型列表。' },
        enableAskMain: { type: 'boolean', description: '是否允许子代理在遇硬阻塞/需求歧义或需要申请拆分/接力新子代理时调用 ask_main_agent 挂起（status=waiting_advisor）求助主代理（默认 true）。' },
        timeoutMs: { type: 'integer', description: '后台总运行时间上限毫秒数（5000-3600000，默认 1800000 即 30 分钟；内置 180s 活跃度空闲检测与软超时收尾，普通多文件任务请省略此项，切勿传 180000 等短超时）。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流（默认 false）。' },
      },
      required: ['ref', 'task'],
    },
  },
  {
    name: 'supplier_agent_wait',
    description: '批量等待一个或多个异步启动的第三方子 Agent 完成并返回结果（默认 detail="compact" 轻量模式：运行中工人不重复返回 fileDiffs 等大字段以大幅节省主上下文，已完成/求助工人返回完整交付）。支持新求助（waiting_advisor）立即唤醒（wakeOnAdvisor 默认 true），单次等待自动钳位 ≤150 秒以避开 MCP 3 分钟硬超时。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionIds: { type: 'array', items: { type: 'string' }, description: '要等待的 sessionId 列表（1-12 个）。' },
        waitAll: { type: 'boolean', description: 'true 等待全部完成（默认），false 任一完成即返回。' },
        detail: { type: 'string', enum: ['compact', 'minimal', 'full'], description: '运行中工人回包粒度：compact（默认，省略 fileDiffs/旧答复，保留精简进度与异常信号）、minimal（极简心跳）、full（完整实时详情）；已结束/求助工人始终返回完整交付。' },
        wakeOnAdvisor: { type: 'boolean', description: 'true（默认）时只要任一工人处于或新进入 waiting_advisor 求助状态即立刻唤醒返回，无需等完 150s 窗口。' },
        timeoutMs: { type: 'integer', description: '单次最长等待毫秒数（1000-150000，默认 120000；超过 150000 会自动钳位为 150000 防 MCP 客户端超时）。' },
      },
      required: ['sessionIds'],
    },
  },
  {
    name: 'supplier_agent_message',
    description: '向正在运行（running / queued）的异步子 Agent 投递运行中指令，无需取消或打断当前上下文。工人会在下一轮模型调用前读取并在 wait/status 中返回 ackedMessages 回执；传 priority="wrap_up" 可通知工人完成当前工具后平滑转入无工具最终汇总。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标运行中子 Agent 的 sessionId。' },
        message: { type: 'string', description: '要传递给工人的纠偏、补充需求或收尾指令。' },
        priority: { type: 'string', enum: ['normal', 'high', 'wrap_up'], description: '消息优先级：normal（默认）、high（高优纠偏）、wrap_up（通知工人平滑停止新增调研/改动并直接整理最终报告）。' },
      },
      required: ['sessionId', 'message'],
    },
  },
  {
    name: 'supplier_agent_merge',
    description: '预检、合入或丢弃隔离 git worktree（isolateWorktree=true）子 Agent 的代码改动回主工作区。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '开启了 isolateWorktree 的子 Agent sessionId。' },
        dryRun: { type: 'boolean', description: 'true 时仅执行 git apply --check 预检与补丁预览，不改动主工作区（默认 false）。' },
        cleanup: { type: 'boolean', description: '合入成功后是否自动清理该隔离 worktree 目录（默认 true）。' },
        discard: { type: 'boolean', description: 'true 时直接放弃改动并清理隔离 worktree（默认 false）。' },
        includePatch: { type: 'boolean', description: '合入成功时是否内联 patchPreview（默认 false，返回精简结构化回执避免宿主日志截断；查看补丁预览请传 true 或先用 dryRun=true）。' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'supplier_agent_cancel',
    description: '中止正在运行的异步第三方子 Agent；支持 requestSummary=true 优雅暂停其工具循环并保留上下文，自动临时降推理档位快速输出无工具阶段性总结（不改变原会话推理档位，后续仍可用 supplier_agent_continue 续跑）；批量暂停多个工人时建议传 async=true 避免串行阻塞。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要中止/暂停的子 Agent sessionId。' },
        requestSummary: { type: 'boolean', description: 'true 时先暂停工具循环并保留上下文，自动临时降档要求子 Agent 不调工具快速输出阶段性总结（默认 false 直接硬中止）。' },
        async: { type: 'boolean', description: '仅在 requestSummary=true 时生效：true 时异步启动无工具总结并立即返回 sessionId，随后用 supplier_agent_wait 统一回收，避免批量暂停串行阻塞（默认 false）。' },
        summaryPrompt: { type: 'string', description: '可选：requestSummary=true 时的自定义总结指令。' },
        cleanupWorktree: { type: 'boolean', description: '中止后是否清理关联的隔离 worktree（默认 false；requestSummary=true 时自动忽略以保留工作树）。' },
      },
      required: ['sessionId'],
    },
  },
  // App-only tools for the MCP App Console UI (hidden from models)
  {
    name: 'supplier_app_status',
    description: 'Internal console status snapshot.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'supplier_app_mix',
    description: 'Internal console mix-settings update.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'supplier_app_probe',
    description: 'Internal console model probe.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' } } },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_health_reset',
    description: 'Internal console health reset.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' } } },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_detail',
    description: 'Internal console session detail.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_merge',
    description: 'Internal console worktree merge.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, dryRun: { type: 'boolean' }, cleanup: { type: 'boolean' } }, required: ['sessionId'] },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_discard',
    description: 'Internal console worktree discard.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_cancel',
    description: 'Internal console worker cancel.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    _meta: APP_ONLY_META,
  },
]

function clampTimeout(ms, fallback = DEFAULT_CALL_TIMEOUT_MS) {
  const n = Number(ms)
  if (!Number.isFinite(n)) return fallback
  return Math.max(5000, Math.min(300_000, Math.floor(n)))
}

function isFallbackEligible(errText) {
  return /\b(?:404|429|500|502|503|504)\b|not_found_error|model_not_found|unrecognized_model|switched off|is not served|no_available_account|冷却|rate[ _-]?limit|overloaded|timeout|timed out|aborted|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|terminated/i.test(String(errText || ''))
}

async function askSingleWithFallback({
  ref,
  prompt,
  system = '',
  reasoning = '',
  includeReasoning = false,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  autoFallback = true,
  excludeRefs = new Set(),
  providers,
  signal,
  healthStore = defaultHealthStore(),
  kind = 'ask',
  role = '',
  conversationId = '',
  liveAsksDir = defaultLiveAsksDir(),
}) {
  const resolved = resolveModelRef(ref, providers)
  const initialRef = `${resolved.id}::${resolved.model}`
  let activeRef = initialRef
  let fallbackFrom = ''

  if (autoFallback && isCoolingDown(initialRef, healthStore).cooling) {
    const fb = pickFallbackModel(initialRef, providers, { excludeRefs, storePath: healthStore })
    if (fb) {
      fallbackFrom = initialRef
      activeRef = fb.ref
      excludeRefs.add(fb.ref)
    }
  }

  const askId = `ask_${randomUUID().slice(0, 8)}`
  const parentConversationId = normalizeConversationId(
    conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || resolveImplicitConversation().conversationId,
  )
  const createdAt = Date.now()
  const askRec = {
    id: askId,
    kind: kind === 'parallel' ? 'parallel' : 'ask',
    role: role || (kind === 'parallel' ? '并发盲评' : '单轮直答'),
    ref: activeRef,
    fallbackFrom,
    parentConversationId,
    prompt: String(prompt || '').slice(0, 6000),
    status: 'running',
    reasoningEffort: String(reasoning || ''),
    reasoning: '',
    answer: '',
    lastError: '',
    metrics: null,
    live: { turn: 1, phase: 'connecting', thinking: '', text: '', activeTools: [], startedAt: createdAt, updatedAt: createdAt },
    createdAt,
    updatedAt: createdAt,
  }
  let askPersistTimer = null
  const flushAsk = () => {
    if (askPersistTimer) { clearTimeout(askPersistTimer); askPersistTimer = null }
    askRec.updatedAt = Date.now()
    if (askRec.live) askRec.live.updatedAt = askRec.updatedAt
    saveLiveAskRecord(askRec, liveAsksDir)
  }
  const scheduleAsk = () => {
    if (askPersistTimer) return
    askPersistTimer = setTimeout(() => {
      askPersistTimer = null
      if (askRec.status !== 'running') return
      askRec.updatedAt = Date.now()
      if (askRec.live) askRec.live.updatedAt = askRec.updatedAt
      saveLiveAskRecord(askRec, liveAsksDir)
    }, 320)
    askPersistTimer.unref?.()
  }
  flushAsk()

  const runOnce = async targetRef => {
    const perCallTimeout = AbortSignal.timeout(clampTimeout(timeoutMs))
    const combinedSignal = signal ? AbortSignal.any([signal, perCallTimeout]) : perCallTimeout
    const t0 = Date.now()
    let firstTokenAt = 0
    let fullReasoning = ''
    let targetProvider = null
    try { targetProvider = resolveModelRef(targetRef, providers) } catch {}
    askRec.ref = targetRef
    askRec.fallbackFrom = fallbackFrom
    askRec.live = { turn: 1, phase: 'connecting', thinking: '', text: '', activeTools: [], startedAt: t0, updatedAt: t0 }
    flushAsk()

    let usageObj = null
    const computeMetrics = () => {
      if (!usageObj) return null
      const inp = Number(usageObj.inputTokens) || 0
      const out = Number(usageObj.outputTokens) || 0
      const cached = Number(usageObj.cachedTokens) || 0
      const reas = Number(usageObj.reasoningTokens) || 0
      const cw = inferContextWindow(
        targetProvider,
        targetProvider?.model || targetRef.split('::').slice(1).join('::'),
        loadMixConfig().contextWindows,
      )
      const ctxTok = inp + out
      const genMs = Math.max(1, Date.now() - (firstTokenAt || t0))
      return {
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cached,
        reasoningTokens: reas,
        contextTokens: ctxTok,
        contextWindow: cw,
        contextPct: cw > 0 && ctxTok > 0 ? Math.round((ctxTok / cw) * 1000) / 10 : 0,
        cacheHitPct: !usageObj.cacheUnknown && inp > 0 ? Math.min(100, Math.round((cached / inp) * 1000) / 10) : null,
        tokPerSec: out > 0 ? Math.round((out / Math.max(0.05, genMs / 1000)) * 10) / 10 : 0,
        genMs,
      }
    }

    try {
      const answer = await streamCompletion({
        ref: targetRef,
        messages: [{ role: 'user', content: prompt }],
        system,
        reasoning,
        signal: combinedSignal,
        providers,
        onReasoning: (chunk, fullR) => {
          if (!firstTokenAt) firstTokenAt = Date.now()
          fullReasoning = fullR
          if (askRec.live) {
            askRec.live.phase = 'thinking'
            if (askRec.live.thinking.length < 16_000) askRec.live.thinking += chunk
          }
          scheduleAsk()
        },
        onDelta: chunk => {
          if (!firstTokenAt) firstTokenAt = Date.now()
          if (askRec.live) {
            askRec.live.phase = 'responding'
            if (askRec.live.text.length < 32_000) askRec.live.text += chunk
          }
          scheduleAsk()
        },
        onUsage: u => {
          usageObj = u
          askRec.metrics = computeMetrics()
          scheduleAsk()
        },
      })
      const ms = Date.now() - t0
      recordSuccess(targetRef, ms, healthStore)
      const metrics = computeMetrics()
      askRec.status = 'completed'
      askRec.live = null
      askRec.reasoning = fullReasoning.slice(0, 16_000)
      askRec.answer = String(answer || '').slice(0, 32_000)
      askRec.metrics = metrics
      flushAsk()
      return {
        ref: targetRef,
        ...(fallbackFrom ? { fallbackFrom } : {}),
        ok: true,
        answer,
        ...(includeReasoning ? { reasoning: fullReasoning } : {}),
        reasoningChars: fullReasoning.length,
        ...(metrics ? { metrics } : {}),
        ms,
      }
    } catch (error) {
      if (signal?.aborted) {
        askRec.status = 'cancelled'
        askRec.live = null
        askRec.lastError = String(signal.reason || 'cancelled')
        flushAsk()
        throw error
      }
      const errMsg = redactText(error?.message || error, providers)
      recordFailure(targetRef, errMsg, healthStore)
      throw new Error(errMsg)
    }
  }

  try {
    return await runOnce(activeRef)
  } catch (err) {
    if (signal?.aborted) throw err
    const errMsg = redactText(err?.message || err, providers)
    if (autoFallback && !fallbackFrom && isFallbackEligible(errMsg)) {
      const fb = pickFallbackModel(activeRef, providers, { excludeRefs, storePath: healthStore })
      if (fb) {
        fallbackFrom = activeRef
        excludeRefs.add(fb.ref)
        try {
          return await runOnce(fb.ref)
        } catch (fbErr) {
          askRec.status = 'error'
          askRec.live = null
          askRec.lastError = redactText(fbErr?.message || fbErr, providers)
          flushAsk()
          throw fbErr
        }
      }
    }
    askRec.status = 'error'
    askRec.live = null
    askRec.lastError = errMsg
    flushAsk()
    throw new Error(errMsg)
  } finally {
    if (askPersistTimer) {
      clearTimeout(askPersistTimer)
      askPersistTimer = null
    }
  }
}

async function probeAllCatalog(providers) {
  const targets = publicCatalog(providers).flatMap(p => p.models.map(m => m.ref))
  const results = new Array(targets.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(4, Math.max(1, targets.length)) }, async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      results[idx] = await probeModel(targets[idx], { providers })
    }
  })
  await Promise.all(workers)
  return results
}

function buildConsoleSnapshot(providers, healthStore) {
  const health = loadHealthStore(healthStore)
  const telemetry = summarizeHealthTelemetry(healthStore)
  const mixConfig = loadMixConfig()
  const pub = publicCatalog(providers, mixConfig.contextWindows)
  const effectivePermissions = resolveEffectivePermissions(mixConfig)
  return {
    version: VERSION,
    providers: pub.length,
    models: pub.reduce((sum, p) => sum + p.models.length, 0),
    activeWorkspace: loadActiveWorkspace() || mixConfig.defaultWorkspace || '',
    mixConfig,
    effectivePermissions,
    availableMcpServers: publicMcpCatalog(discoverMcpServers()),
    catalog: pub,
    health,
    telemetry,
    sessions: listAgentSessions({ limit: 12 }),
  }
}

async function callTool(name, args = {}, { onProgress, conversationId: metaConversationId = '' } = {}) {
  const effectiveConvId = normalizeConversationId(args.conversationId || metaConversationId || '') || undefined
  const providers = loadCatalog()
  const healthStore = defaultHealthStore()
  if (name === 'supplier_open_console' || name === 'supplier_app_status') {
    return buildConsoleSnapshot(providers, healthStore)
  }
  if (name === 'supplier_app_mix') {
    const mixConfig = saveMixConfig(pickMixConfigPatch(args))
    return { ok: true, mixConfig }
  }
  if (name === 'supplier_app_probe') {
    if (args.ref) {
      const single = await probeModel(String(args.ref), { providers })
      return { ok: true, results: [single], health: loadHealthStore(healthStore) }
    }
    const results = await probeAllCatalog(providers)
    return { ok: true, results, health: loadHealthStore(healthStore) }
  }
  if (name === 'app_health_reset' || name === 'supplier_app_health_reset') {
    return { ok: true, health: resetHealth(String(args.ref || ''), healthStore) }
  }
  if (name === 'app_session_detail' || name === 'supplier_app_session_detail') {
    const session = getAgentSession(String(args.sessionId || ''), { includeConversation: true })
    return { ok: Boolean(session), session }
  }
  if (name === 'app_session_merge' || name === 'supplier_app_session_merge') {
    return mergeSupplierAgentWorktree(String(args.sessionId || ''), {
      dryRun: Boolean(args.dryRun),
      cleanup: args.cleanup !== false,
    })
  }
  if (name === 'app_session_discard' || name === 'supplier_app_session_discard') {
    return mergeSupplierAgentWorktree(String(args.sessionId || ''), { discard: true })
  }
  if (name === 'app_session_cancel' || name === 'supplier_app_session_cancel') {
    return cancelSupplierAgent(String(args.sessionId || ''))
  }
  if (name === 'supplier_list_models') {
    if (providers.length > 0) {
      try { pruneOrphanHealthEntries(providers, healthStore) } catch {}
      try { pruneOrphanMixSettings(providers) } catch {}
      try { pruneOrphanUiState(providers) } catch {}
    }
    const healthMap = loadHealthStore(healthStore)
    const now = Date.now()
    const mixConfig = loadMixConfig()
    const catalog = publicCatalog(providers, mixConfig.contextWindows).map(p => ({
      ...p,
      models: p.models.map(m => {
        const h = healthMap[m.ref]
        const eff = getEffectiveHealthEntry(m.ref, healthMap, { storePath: healthStore, now })
        const ts = h?.taskStats && Number(h.taskStats.total) > 0
          ? {
            tasks: Number(h.taskStats.total) || 0,
            completed: Number(h.taskStats.completed) || 0,
            incomplete: Number(h.taskStats.incomplete) || 0,
            completionRatePct: Math.round(((Number(h.taskStats.completed) || 0) / Math.max(1, Number(h.taskStats.total) || 1)) * 1000) / 10,
            avgDurationMs: Number(h.taskStats.avgDurationMs) || 0,
            totalInputTokens: Number(h.taskStats.totalInputTokens) || 0,
            totalOutputTokens: Number(h.taskStats.totalOutputTokens) || 0,
          }
          : null
        return {
          ...m,
          health: (h || eff.cooling) ? {
            status: eff.cooling ? 'cooldown' : (h?.status || 'ok'),
            ewmaMs: h?.ewmaMs || 0,
            cooldownRemainingMs: eff.remainingMs,
            ...(eff.cooling ? {
              cooldownKind: eff.cooldownKind,
              resetAtIso: eff.resetAtIso,
              humanRemaining: eff.humanRemaining,
              ...(eff.quotaGroup ? { quotaGroup: eff.quotaGroup } : {}),
              ...(eff.sharedFromRef ? { sharedFromRef: eff.sharedFromRef } : {}),
            } : (eff.quotaGroup ? { quotaGroup: eff.quotaGroup } : {})),
            ...(ts ? { taskStats: ts } : {}),
            lastError: eff.lastError || h?.lastError || '',
          } : { status: 'untested', ewmaMs: 0, cooldownRemainingMs: 0 },
        }
      }),
    }))
    const effectivePermissions = resolveEffectivePermissions(mixConfig)
    return {
      providers: catalog.length,
      models: catalog.reduce((sum, p) => sum + p.models.length, 0),
      activeWorkspace: loadActiveWorkspace() || mixConfig.defaultWorkspace || '',
      mixConfig,
      effectivePermissions,
      availableMcpServers: publicMcpCatalog(discoverMcpServers()),
      telemetry: summarizeHealthTelemetry(healthStore, now),
      catalog,
    }
  }
  if (name === 'supplier_ask') {
    const prompt = String(args.prompt || '').trim()
    if (!prompt) throw new Error('prompt 不能为空')
    return askSingleWithFallback({
      ref: args.ref,
      prompt,
      system: String(args.system || ''),
      reasoning: String(args.reasoning || ''),
      includeReasoning: Boolean(args.includeReasoning),
      timeoutMs: args.timeoutMs,
      autoFallback: args.autoFallback !== false,
      conversationId: effectiveConvId,
      providers,
      healthStore,
    })
  }
  if (name === 'supplier_parallel') {
    const refs = Array.isArray(args.refs) ? args.refs.map(String).filter(Boolean).slice(0, 8) : []
    const prompt = String(args.prompt || '').trim()
    if (!refs.length) throw new Error('refs 不能为空')
    if (!prompt) throw new Error('prompt 不能为空')
    const includeReasoning = Boolean(args.includeReasoning)
    const autoFallback = args.autoFallback !== false
    const quorum = Number(args.quorum) > 0 ? Math.min(refs.length, Math.floor(Number(args.quorum))) : 0

    const excludeRefs = new Set()
    for (const r of refs) {
      try {
        const res = resolveModelRef(r, providers)
        excludeRefs.add(`${res.id}::${res.model}`)
      } catch {}
    }

    const controllers = refs.map(() => new AbortController())
    const results = new Array(refs.length)
    let succeeded = 0
    let quorumAborted = false

    await Promise.all(refs.map(async (ref, idx) => {
      onProgress?.({ progress: idx + 1, total: refs.length, message: `并发询问 ${ref}` })
      try {
        const res = await askSingleWithFallback({
          ref,
          prompt,
          system: String(args.system || ''),
          reasoning: String(args.reasoning || ''),
          includeReasoning,
          timeoutMs: args.timeoutMs,
          autoFallback,
          excludeRefs,
          providers,
          signal: controllers[idx].signal,
          healthStore,
          kind: 'parallel',
          conversationId: effectiveConvId,
        })
        results[idx] = res
        succeeded++
        if (quorum && succeeded >= quorum && !quorumAborted) {
          quorumAborted = true
          controllers.forEach((c, j) => { if (j !== idx && !results[j]) c.abort('quorum_reached') })
        }
      } catch (err) {
        if (controllers[idx].signal.aborted && controllers[idx].signal.reason === 'quorum_reached') {
          results[idx] = { ref, ok: false, skipped: 'quorum_reached' }
        } else {
          results[idx] = { ref, ok: false, error: redactText(err?.message || err, providers) }
        }
      }
    }))

    return {
      ...(quorum ? { quorum, quorumReached: succeeded >= quorum } : {}),
      results,
    }
  }
  if (name === 'supplier_agent_run') {
    const syncTimeout = Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0
      ? Math.max(5000, Math.min(MAX_MCP_SYNC_AGENT_TIMEOUT_MS, Math.floor(Number(args.timeoutMs))))
      : DEFAULT_MCP_SYNC_AGENT_TIMEOUT_MS
    return runSupplierAgent({
      ...args,
      conversationId: effectiveConvId,
      timeoutMs: syncTimeout,
      allowExternalPaths: typeof args.allowExternalPaths === 'boolean' ? args.allowExternalPaths : undefined,
      autoFallback: args.autoFallback !== false,
      includeReasoning: Boolean(args.includeReasoning),
      providers,
      onProgress,
      healthStore,
    })
  }
  if (name === 'supplier_agent_continue') {
    const runAsync = Boolean(args.async)
    const effectiveTimeout = runAsync
      ? args.timeoutMs
      : (Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0
        ? Math.max(5000, Math.min(MAX_MCP_SYNC_AGENT_TIMEOUT_MS, Math.floor(Number(args.timeoutMs))))
        : DEFAULT_MCP_SYNC_AGENT_TIMEOUT_MS)
    return continueSupplierAgent({
      ...args,
      async: runAsync,
      disableTools: Boolean(args.disableTools),
      timeoutMs: effectiveTimeout,
      includeReasoning: Boolean(args.includeReasoning),
      providers,
      onProgress,
      healthStore,
    })
  }
  if (name === 'supplier_agent_status') {
    const now = Date.now()
    if (args.sessionId) {
      const session = getAgentSession(args.sessionId)
      if (!session) throw new Error(`session not found: ${args.sessionId}`)
      const diag = summarizeWorkerDiagnostics(session, { recentLimit: 10 })
      const thinkingStr = session.status === 'running' && typeof session.live?.thinking === 'string' ? session.live.thinking : ''
      const elapsedSec = session.createdAt ? Math.max(0, Math.round((now - Number(session.createdAt)) / 1000)) : 0
      const idleSec = session.updatedAt ? Math.max(0, Math.round((now - Number(session.updatedAt)) / 1000)) : 0
      return {
        ...session,
        elapsedSec,
        idleSec,
        diagnostics: diag,
        ...(thinkingStr ? { thinkingChars: thinkingStr.length, recentThinking: thinkingStr.slice(-600) } : {}),
      }
    }
    const sessions = listAgentSessions().map(s => {
      const elapsedSec = s.createdAt ? Math.max(0, Math.round((now - Number(s.createdAt)) / 1000)) : 0
      const idleSec = s.updatedAt ? Math.max(0, Math.round((now - Number(s.updatedAt)) / 1000)) : 0
      if (s.status !== 'running') return { ...s, elapsedSec, idleSec }
      const full = getAgentSession(s.sessionId)
      const diag = full ? summarizeWorkerDiagnostics(full, { recentLimit: 5 }) : null
      const thinkingStr = typeof full?.live?.thinking === 'string' ? full.live.thinking : ''
      return {
        ...s,
        elapsedSec,
        idleSec,
        ...(diag ? { diagnostics: diag } : {}),
        ...(thinkingStr ? { thinkingChars: thinkingStr.length, recentThinking: thinkingStr.slice(-350) } : {}),
      }
    })
    return { sessions }
  }
  if (name === 'supplier_agent_start') {
    return startSupplierAgent({
      ...args,
      conversationId: effectiveConvId,
      allowExternalPaths: typeof args.allowExternalPaths === 'boolean' ? args.allowExternalPaths : undefined,
      autoFallback: args.autoFallback !== false,
      includeReasoning: Boolean(args.includeReasoning),
      providers,
      onProgress,
      healthStore,
    })
  }
  if (name === 'supplier_agent_wait') {
    const rawWait = Number(args.timeoutMs)
    const safeWaitMs = Number.isFinite(rawWait) && rawWait > 0
      ? Math.max(1000, Math.min(MAX_MCP_WAIT_TIMEOUT_MS, Math.floor(rawWait)))
      : DEFAULT_MCP_WAIT_TIMEOUT_MS
    const res = await waitSupplierAgents({
      sessionIds: args.sessionIds,
      waitAll: args.waitAll !== false,
      detail: typeof args.detail === 'string' ? args.detail : 'compact',
      wakeOnAdvisor: args.wakeOnAdvisor !== false,
      timeoutMs: safeWaitMs,
    })
    // Collect ALL pending action categories and merge them into a single nextAction instead of
    // early-returning on the first (e.g. waiting_advisor) and dropping incomplete/stillRunning hints.
    const actionHints = []
    let delegateIds = []
    if (res.waitingAdvisorIds?.length) {
      delegateIds = (res.results || [])
        .filter(r => r.status === 'waiting_advisor' && (r.advisorRequest?.urgency === 'delegate' || (Array.isArray(r.advisorRequest?.proposedSubtasks) && r.advisorRequest.proposedSubtasks.length > 0)))
        .map(r => r.sessionId)
      const normalIds = res.waitingAdvisorIds.filter(id => !delegateIds.includes(id))
      if (delegateIds.length) {
        actionHints.push(`有 ${delegateIds.length} 个子 Agent（${delegateIds.join(', ')}）发起了「拆分/接力子代理申请」（waiting_advisor · urgency=delegate）。请核查 advisorRequest.proposedSubtasks 的文件边界、独占资源（如 LabVIEW 须串行）与用户模型约束后统一裁决：① 批准并行拆分：由你调用 supplier_agent_start 拉起平级新工人，再调 supplier_agent_continue 缩小原工人范围；② 批准串行接力（换干净上下文）：先调 supplier_agent_continue({ disableTools: true }) 让原工人收尾交接，再拉起新工人接手剩余项；③ 部分批准或驳回：直接调 supplier_agent_continue 指示原工人继续完成。`)
      }
      if (normalIds.length) {
        actionHints.push(`有 ${normalIds.length} 个子 Agent（${normalIds.join(', ')}）主动发起求助进入 waiting_advisor 状态；请查看结果中的 advisorRequest，然后调用 supplier_agent_continue（传入你的指导意见，批量可用 async: true）恢复其执行。`)
      }
    }
    if (res.incompleteIds?.length) {
      actionHints.push(`有 ${res.incompleteIds.length} 个子 Agent（${res.incompleteIds.join(', ')}）状态为 incomplete（收尾汇总失败或返回空白/原始工具标记，已自动保留完整上下文与工作树）。请调用 supplier_agent_continue({ sessionId, prompt: "请基于已完成工作输出结构化最终报告", disableTools: true }) 补交报告，切勿直接视为验收通过。`)
    }
    if (res.timedOut && res.stillRunningIds?.length) {
      actionHints.push('部分子 Agent 仍在后台运行/排队/总结中（timedOut=true 仅表示单次 150s 等待分片到期，不代表卡死）。请检查 idleSec、modelTurns/toolCallCount 与 signals：只要健康推进请继续 wait，勿半路打断健康工人；需纠偏或提醒收尾可直接调 supplier_agent_message（priority="high" 或 "wrap_up"）而无需取消；仅长期停滞（idleSec≥120s）或明显跑偏时再调 supplier_agent_cancel({ requestSummary: true, async: true })。')
    }
    if (actionHints.length) {
      return {
        ...res,
        ...(delegateIds.length ? { delegateRequestIds: delegateIds } : {}),
        waitedMsCap: safeWaitMs,
        nextAction: actionHints.join(' '),
      }
    }
    return res
  }
  if (name === 'supplier_agent_message') {
    return sendSupplierAgentMessage(args.sessionId, {
      message: args.message,
      priority: args.priority,
    })
  }
  if (name === 'supplier_agent_merge') {
    const dryRun = Boolean(args.dryRun)
    const discard = Boolean(args.discard)
    const includePatch = Boolean(args.includePatch)
    const mergeRes = await mergeSupplierAgentWorktree(args.sessionId, {
      dryRun,
      cleanup: args.cleanup !== false,
      discard,
      includePatch,
    })
    if (!dryRun && !discard && !includePatch && mergeRes?.ok) {
      const { patch, patchPreview, ...rest } = mergeRes
      const patchLen = typeof patch === 'string'
        ? patch.length
        : (typeof patchPreview === 'string' ? patchPreview.length : 0)
      if (patchLen > 0) {
        return { ...rest, patchPreviewChars: patchLen, patchOmittedOnApply: true }
      }
      return rest
    }
    return mergeRes
  }
  if (name === 'supplier_agent_cancel') {
    const requestSummary = Boolean(args.requestSummary)
    const runAsyncSummary = requestSummary && Boolean(args.async)
    if (!requestSummary) {
      return cancelSupplierAgent(args.sessionId, {
        cleanupWorktree: Boolean(args.cleanupWorktree),
      })
    }
    const summaryPrompt = String(args.summaryPrompt || '').trim() || DEFAULT_PAUSE_SUMMARY_PROMPT
    return pauseAndSummarizeSupplierAgent(args.sessionId, {
      prompt: summaryPrompt,
      async: runAsyncSummary,
      timeoutMs: runAsyncSummary ? undefined : MAX_MCP_SYNC_AGENT_TIMEOUT_MS,
      providers,
      onProgress,
      healthStore,
    })
  }
  throw new Error(`Unknown tool: ${name}`)
}

function sendMessage(msg, framing = 'line') {
  const json = JSON.stringify(msg)
  if (framing === 'cl') {
    const body = Buffer.from(json, 'utf8')
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
    process.stdout.write(body)
  } else {
    process.stdout.write(`${json}\n`)
  }
}

async function handleRequest(msg, framing) {
  if (!msg || typeof msg !== 'object') return
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined
  const method = msg.method
  if (!hasId) return

  try {
    if (method === 'initialize') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'agy-supplier-models', version: VERSION },
        },
      }, framing)
      return
    }
    if (method === 'resources/list') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          resources: [
            {
              uri: CONSOLE_APP_URI,
              name: 'supplier-models-console',
              title: '供应商模型控制台',
              description: '供应商模型与外部 MCP 工具桥接交互式控制台',
              mimeType: 'text/html;profile=mcp-app',
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      }, framing)
      return
    }
    if (method === 'resources/read') {
      const uri = String(msg.params?.uri || '')
      if (uri !== CONSOLE_APP_URI) {
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: `Resource not found: ${uri}` },
        }, framing)
        return
      }
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          contents: [
            {
              uri: CONSOLE_APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: renderConsoleAppHtml(VERSION),
            },
          ],
        },
      }, framing)
      return
    }
    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, framing)
      return
    }
    if (method === 'tools/list') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: TOOLS },
      }, framing)
      return
    }
    if (method === 'tools/call') {
      const toolName = msg.params?.name
      const toolArgs = msg.params?.arguments || {}
      const progressToken = msg.params?._meta?.progressToken
      const onProgress = (progressToken !== undefined && progressToken !== null)
        ? ({ progress, total, message }) => {
          sendMessage({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress, total, message },
          }, framing)
        }
        : undefined
      const metaConversationId = normalizeConversationId(
        msg.params?._meta?.conversationId || msg.params?._meta?.parentConversationId || '',
      )
      try {
        const result = await callTool(toolName, toolArgs, { onProgress, conversationId: metaConversationId })
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            ...(result && typeof result === 'object' ? { structuredContent: result } : {}),
            isError: false,
          },
        }, framing)
      } catch (error) {
        const errText = redactText(error?.message || error)
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: errText }],
            isError: true,
          },
        }, framing)
      }
      return
    }
    sendMessage({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }, framing)
  } catch (error) {
    sendMessage({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: redactText(error?.message || error) },
    }, framing)
  }
}

export function startMcpServer() {
  let buffer = Buffer.alloc(0)
  const drain = () => {
    while (buffer.length > 0) {
      let start = 0
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) start++
      if (start > 0) buffer = buffer.subarray(start)
      if (!buffer.length) break

      if (buffer.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sepIdx = buffer.indexOf('\r\n\r\n')
        const lfSepIdx = sepIdx === -1 ? buffer.indexOf('\n\n') : -1
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx
        const sepLen = sepIdx !== -1 ? 4 : 2
        if (headerEnd === -1) return
        const header = buffer.subarray(0, headerEnd).toString('ascii')
        const m = header.match(/content-length:\s*(\d+)/i)
        if (!m) {
          buffer = buffer.subarray(headerEnd + sepLen)
          continue
        }
        const len = Number(m[1])
        const total = headerEnd + sepLen + len
        if (buffer.length < total) return
        const body = buffer.subarray(headerEnd + sepLen, total).toString('utf8')
        buffer = buffer.subarray(total)
        try {
          void handleRequest(JSON.parse(body), 'cl')
        } catch (err) {
          console.error('[agy-supplier-mcp] invalid Content-Length JSON:', err?.message || err)
        }
        continue
      }

      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (!line) continue
      try {
        void handleRequest(JSON.parse(line), 'line')
      } catch (err) {
        console.error('[agy-supplier-mcp] invalid JSON line:', err?.message || err)
      }
    }
  }

  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    drain()
  })
  process.stdin.on('end', () => {
    defaultMcpBridge.closeAll()
    process.exit(0)
  })
}

startMcpServer()
