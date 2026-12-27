---
name: supplier-agent
description: 通过 supplier_models MCP 工具让 Gemini 原生模型（主代理、/swarm 蜂群或 run_workflow）与第三方供应商模型协作：支持单模型直答、多模型并行评审，以及带联网搜索/抓取和受控工作区文件/命令工具循环的第三方子 Agent。
---

# 第三方供应商模型与子 Agent 协作指南

当用户在聊天框模型选择器中打开了 **「多模型并发盲评混合第三方」** 或 **「蜂群模式混合启用第三方」** 开关时，系统会在每轮对话前自动注入当前生效的混合策略及可用模型清单；**此时由你（主力模型）全权自主判断何时调度与如何分工，无需反问用户手动指定模型。** 当用户显式点名要求某模型协作时也按本指南执行。

## 一键混合开关的自主调度规则

1. **多模型并发盲评混合第三方（`blindReviewMix` 开启时）**
   - 对复杂架构设计、Code Review、疑难排障、多方案权衡、高风险改动或对比评审任务，**主动**从可用模型中挑选 2–3 个互补第三方模型调用 `supplier_parallel` 并发盲评，再交叉去重并由你做最终裁决。
2. **蜂群模式混合启用第三方（`swarmMix` 开启时）**
   - 在 `/swarm`、多智能体并行或 `run_workflow` 任务中，**主动**采用「Gemini 原生智能体 + 第三方模型」混合编排：
     - 委派给 `supplier_agent_run`（默认开放 `web_search` / `web_fetch` 联网工具 + `list_dir` / `find_files` / `search_files` / `read_file`；`mode: "workspace_write"` 开放 `write_file` / `edit_file` / `delete_file`；按需传 `allowCommands: true` 开放 `run_command`）；
     - 若只需纯联网检索/调研，可不传 `cwd` 直接调用 `supplier_agent_run`。

## 优先级预设与自动调度排除

- 当 `mix-settings.json` 配置了 `blindReviewPreferred` 或 `swarmPreferred` 时，并发盲评与蜂群自动派单优先按预设顺序挑选健康未冷却的模型，遇冷却或故障自动顺延。
- 列入 `excludeFromAutoMix` 的轻量模型仅保留给用户手动点名使用，自动盲评与蜂群调度不得擅自派发。

## 工具清单

| 工具 | 用途 | 适用场景 |
|---|---|---|
| `supplier_list_models` | 列出可用供应商、`ref`、健康状态与混合开关 | 查看当前模型目录、冷却与开关 |
| `supplier_ask` | 单轮直答（无工具） | 让第三方模型给建议、翻译、总结或审查片段 |
| `supplier_parallel` | 多模型并发同题作答 | 方案对比、多模型交叉 Code Review、盲评表决（支持 `quorum` 早停） |
| `supplier_agent_run` | **带联网+文件/命令+外部 MCP 桥接工具循环的子 Agent** | 联网检索/抓网页 + 读写工作区代码/跑命令 + 调用 `labview` 等外部 MCP；支持 `ask_advisor` / `ask_main_agent` 升级求助（同步钳位 ≤155s，长任务用 `start`） |
| `supplier_agent_start` | **异步并发启动**第三方子 Agent 工人 | 立即返回 `sessionId`，支持 `role`、`mcpServers`、`isolateWorktree: true`、`queueOnQuota` 与双层顾问（`advisorRef` / `enableAskMain`）；同额度组 `codex/*` 超并发上限自动进入 `queued` 排队 |
| `supplier_agent_wait` | 批量等待多个异步子 Agent 完成 | 默认 `detail: "compact"`（运行中不重复传 `fileDiffs` 显著省上下文；可选 `minimal` / `full`；已完成/求助返回完整交付），默认 `wakeOnAdvisor: true` 遇 `waiting_advisor` 立即唤醒，区分 `completed` / `incomplete` / `summarizing` / `queued` |
| `supplier_agent_message` | 向运行中工人投递纠偏或收尾指令 | 无需取消或打断上下文，工人下一轮调用前读取并返回 `ackedMessages` 回执；传 `priority: "wrap_up"` 平滑转入无工具最终汇总 |
| `supplier_agent_merge` | 预检/合入/丢弃隔离 worktree 改动 | 支持 `dryRun: true` 冲突预检、`cleanup: true` 合入清理与 `discard: true` 丢弃 |
| `supplier_agent_cancel` | 中止或暂停并总结异步子 Agent | 支持 `requestSummary: true` 由原进程原地接管进入 `summarizing` 并保留完整未压缩上下文快速汇总（批量传 `async: true` 配合 `wait` 回收） |
| `supplier_agent_continue` | 续接已有子 Agent 会话 | 基于 `sessionId` 追问或要求子 Agent 修复问题（自动保留已挂载的 `mcpServers`） |
| `supplier_agent_status` | 查询会话轨迹、Diff 或列出会话 | 查看工具调用记录、`fileDiffs` 与状态 |

## 外部 MCP 工具桥接（如 LabVIEW MCP）

- 子 Agent（`supplier_agent_run` / `supplier_agent_start`）和聊天框直连支持通过内置懒加载 MCP 桥接（`mcp_list_servers` / `mcp_list_tools` / `mcp_tool_schema` / `mcp_call_tool`）调用 Antigravity 已安装的外部 MCP 服务（例如 `labview` / `labview-mcp_labview`、`mnemon` 等），按需拉取工具 Schema、不膨胀上下文，并自动屏蔽自身与外部 Agent 递归调用。
- 省略 `mcpServers` 参数时，自动继承右侧/左侧控制台「MCP 工具桥接」的默认勾选项（例如 `labview-mcp_labview`）；也可按次显式传 `mcpServers: ["labview"]`、`["labview", "mnemon"]`、`["*"]` 或 `[]`（禁用）。
- 派发 LabVIEW 生成/测试等长任务时，可按需提高 `timeoutMs`（最高支持 3600000 ms = 60 分钟；单次 `mcp_call_tool` 最高支持 900000 ms = 15 分钟）。

> 若需采用「原生主力总指挥 + 第三方并发工人池 + git worktree 隔离」的混合 Orchestrator 编排工作流，可一并参阅 `supplier-orchestrator` 技能。

## Jev 思考强度定档（与 `jev-model-router` 联动）

- 派发非平凡任务给 `supplier_ask` / `supplier_parallel` / `supplier_agent_run` / `supplier_agent_start` 前，先调用 `jev` 的 `jev_decide` 评估所需思考强度（简单 ping 或单句问答可直接 `reasoning: "low"`，跳过 Jev）。
- 候选档位必须严格取自 `supplier_list_models` 返回的 `reasoningEfforts`（如 DeepSeek / GLM：`minimal/low/medium/high/max`；MiniMax / SenseNova：`low/medium/high/xhigh`；Gemini：`minimal/low/medium/high`；`supplier_parallel` 混用多家族模型时取交集或拆开调用）。
- 按 Jev 推荐档位传入 `reasoning`，并在最终回复中附带「Jev 推荐 vs 实际执行」对照表；无需将 `jev` 桥接进子 Agent 内部。

## 写边界与安全规范

- **多会话防串台（必传 `conversationId`）**：调用 `supplier_ask` / `supplier_parallel` / `supplier_agent_run` / `supplier_agent_start` 时，**务必显式传入当前主会话的 `conversationId`**（以及目标工作区绝对路径 `cwd`）。若省略 `conversationId` 且检测到多个会话同时活跃：未传 `cwd` 会直接报错拒绝猜测，传了 `cwd` 且同工作区多会话活跃则不绑定具体会话并产生告警。
- 在本地项目改动时，`cwd` 传目标工作区的**绝对路径**（工具内部已做 `realpathSync` 路径逃逸校验与命令安全闸，同时兼容 Windows `&&` 与 PowerShell）。
- 子 Agent 处于 `workspace_write` 运行期间，主代理与原生蜂群工人不要同时编辑同一批文件；任务返回后检查 `filesModified` / `fileDiffs` 并独立复核结果。
- 严禁在 Prompt 中把 Antigravity 原生凭据、Token 或与任务无关的敏感密钥交给第三方供应商。
