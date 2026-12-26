---
name: supplier-teamwork
description: 混合与直连 `/teamwork` 多智能体团队协作工作流：支持原生主力模型带队 + 内部工人池并发执行（方案 B），也支持聊天框直选内部工人直接运行 `/teamwork` 零消耗原生额度（方案 A），全流程支持按角色/模型自由指认。当用户开启「团队协作」开关、在 `/teamwork` 中指认第三方模型或角色分工，或要求混合团队并行开发与审查时激活。
---

# 内部工人 `/teamwork` 团队协作规范（A + B 双模式 · 自由指认）

本插件同时提供两种 `/teamwork` 团队模式，并且支持**任意指认队长（Lead）与各角色对应模型**：

## 1. 自由指认语法（A / B 两种模式通用）

用户可以通过**方括号参数**、**自然语言**或**右侧控制台「团队角色自由指认」**自由指定任意模型或角色分工，优先级为：**当场消息指认 > 控制台预设 > 健康模型自动补位**。

常用示例：
- 跳过访谈直接开工：`/teamwork [skip-interview] 重构登录与单测`
- 临时指定队长与工人池：`/teamwork [lead=minimax-m4] [workers=deepseek-v4-flash,minimax-m3.1-flash] 实现数据导出`
- 按角色精准指认：`/teamwork [team=前端:minimax-m4,后端:deepseek-v4-flash,审查:minimax-m3.1-flash] 实现用户权限模块`
- 简写与别名：支持模型短名（如 `minimax-m4`、`deepseek-v4-flash`、`m3.1`）、完整 `provider::model`、或编号别名（`内部工人1`、`内部工人2`、`内部工人3`）
- 自然语言指认：直接在需求正文里写“让 MiniMax M4 写后端，DeepSeek 写测试，M3.1 做审查”即可。
- 退出直连团队模式：发送 `/teamwork-exit` 恢复普通直连对话。

## 2. 方案 A：聊天框直选内部工人直接跑 `/teamwork`（零原生额度）

- 在聊天框左下角选中任意外接模型并输入 `/teamwork ...`，Sidecar 自动将当前模型（或 `[lead=...]` / 控制台 `teamworkLead` 指定模型）切换为 **Team Lead**，并挂载 `team_list_models`、`team_spawn_worker`、`team_wait_workers`、`team_continue_worker`、`team_parallel_review`、`team_merge_worker`、`team_cancel_worker`。
- 多轮跟进（回答访谈、确认计划、改派模型）自动保持团队编排工具在线；所有子工人实时同步展示在主窗口右侧 **Worker 抽屉与 Diff 卡片**。
- 需子工人修改代码或运行命令时，请将直连操作权限切为 **「联网读写」**（只读模式下仅开放 `read_only` 调研/设计/审查工人）。

## 3. 方案 B：原生主力模型带队 + 内部工人混合团队（`teamworkMix`）

当原生主力模型在主会话收到 `/teamwork` 或团队开发请求，且「团队协作」开关已开启或用户明确要求纳入内部工人/指认模型分工时：
1. **由主力模型亲自担任 Team Lead**（不要盲目交给封闭内置 `teamwork` 子智能体，否则无法按用户指认调度内部工人）。
2. **需求访谈与分工确认**：未带 `[skip-interview]` 且需求存在范围或分工歧义时，先做 1 轮极简访谈（2–4 个关键问题 + 拟定角色与模型分工表）；带 `[skip-interview]` 或需求已明确则直接进入派单。
3. **同轮并发派单**：
   - 所有 `supplier_*` 工具须通过 `call_mcp_tool`（`ServerName: "agy-supplier-models_supplier_models"`）调用，勿裸写工具名；
   - 内部工人用 `supplier_agent_start` 并发拉起（只读调研/审计 `mode: "read_only"`；写代码 `mode: "workspace_write"` + `isolateWorktree: true` + 按需 `allowCommands: true`，互不重叠文件范围）；**省略 `timeoutMs` 与 `maxTurns`** 以继承默认 30 分钟预算、180s 活跃度滑动超时与控制台轮次设置，切勿手动传 `180000` 短超时；
   - **纯代码只读审计或无需外部 MCP 时显式传 `mcpServers: []`**，避免挂载无关重型 MCP 拖慢上下文；**同一时间最多运行 1 个 `codex/*` 重型工人**，避免并发打穿 5 小时额度上限（HTTP 429）；
   - 必要时可与原生 `invoke_subagent` 并行互补。
4. **等待、不半路腰斩、异步返工与盲评**：用 `supplier_agent_wait`（默认 120s、上限 150s 防 3 分钟 MCP 宿主超时）收集结果；返回 `timedOut: true` 仅为分片心跳、不代表卡死——**只要 `idleSec` 较低且轮次/工具仍在推进，直接继续 `wait` 等其自然完工，勿半路打断健康工人**；仅当长期停滞（`idleSec ≥ 120s`）、反复同一报错或明显跑偏时再调 `supplier_agent_cancel`（带 `requestSummary: true` 会自动临时降推理档位快速总结，批量暂停务必加 `async: true` 后统一 wait）；批量续跑或返工多个工人时务必传 `supplier_agent_continue({ sessionId, prompt, async: true })` 并行唤醒后再统一 wait；高风险改动可用 `supplier_parallel` 交叉复核。
5. **先预检后合入**：对每个写工人先调 `supplier_agent_merge({ sessionId, dryRun: true })`，无冲突再 `dryRun: false, cleanup: true` 落盘回主工作区，最后在主工作区运行完整测试验收。
