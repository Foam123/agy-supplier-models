---
name: supplier-orchestrator
description: 混合 Orchestrator 编排工作流：由 Antigravity 原生主力模型担任总指挥（规划拆解、Diff 裁决与最终验证），并发调度多个第三方模型工人（supplier_agent_start / supplier_agent_wait / supplier_agent_merge / supplier_agent_cancel）在隔离 git worktree 中并行调研、编码、测试与交叉审查。当用户要求"模仿/启用 Orchestrator 模式"、"并行拆任务给第三方模型"或进行多模块协同开发时激活。
---

# 混合 Orchestrator 编排规范（原生总指挥 + 第三方并发工人池）

本工作流采用**「原生强模型掌舵规划与裁决 + 第三方模型异步并发执行与互审」**架构：主力模型无需消耗大量原生额度去逐个读文件、写样板或跑盲评，而是通过 `supplier_agent_start` / `supplier_agent_wait` / `supplier_agent_merge` 调度第三方工人池并行推进。

## 标准五步编排流程

### 1. 读取配置与工作区权限
- 先调用 `supplier_list_models` 查看健康模型、`activeWorkspace` 与 `effectivePermissions`：
  - **规划由左下角当前模型负责**（原生主模型或官方 Orchestrator 直接统筹规划，不另设第二套规划入口）；
  - **外接执行模型（`effectivePermissions.executor`）**：可在聊天框左下角模型面板「外接执行」二级菜单中指定；派发第三方子任务时优先使用该执行模型（为空或冷却时自动从健康模型中挑选）；
  - 省略 `cwd`（或传 `activeWorkspace`）时自动跟随主会话当前工作区；主会话开启 Turbo（`allowExternalPaths: true`）时，非 worktree 工人默认继承全盘读写（敏感凭据路径仍受保护）。
- 将需求拆分为互不重叠的子任务：
  - **只读调研/审计**：`mode: "read_only"`（无需 `isolateWorktree`）；
  - **并行代码改动/单测**：`mode: "workspace_write"` + **`isolateWorktree: true`**（按需 `allowCommands: true`；开启 `isolateWorktree` 时会自动锁定在工作树内防串写），并给每个工人明确划定只允许修改的文件范围，从根源避免合入冲突；
  - **LabVIEW / 外部 MCP 子任务**：可通过 `mcpServers: ["labview"]`（或省略以继承控制台默认配置）让子智能体直接调用 `labview-mcp`（内置 `mcp_list_tools` / `mcp_tool_schema` / `mcp_call_tool` 懒加载桥接，单次 MCP 调用最长 15 分钟，任务总超时最高 60 分钟）；涉及同一 LabVIEW IDE 实例的写操作建议串行派发以避免 ActiveX 争抢。

### 2. 同轮并发派单（`supplier_agent_start`）
- 在同一轮工具调用中通过 `call_mcp_tool`（`ServerName: "agy-supplier-models_supplier_models"`）并发发起多个 `supplier_agent_start`，为每个工人指定清晰的 `role`（例如 `"API Worker"`、`"Test Worker"`、`"Security Auditor"`），便于在右侧控制台实时跟踪轮次和状态：
  - `cwd` 传入目标 Git 仓库绝对路径，并**显式传入当前主会话的 `conversationId`**（防多会话并行时右侧栏工人归属串台或触发多会话歧义拦截）；
  - 默认省略 `timeoutMs` 与 `maxTurns`（自动使用 30 分钟上限 + 180s 活跃滑动超时 + 软超时收尾，切勿传 180000 短超时）；
  - 开启 `isolateWorktree: true` 时，插件会为每个工人创建独立的 `git worktree`，互不干扰且不污染主工作区。

### 3. 批量等待与局部返工（`supplier_agent_wait` / `continue` / `cancel`）
- 调用 `supplier_agent_wait({ sessionIds: [...], waitAll: true })` 批量等待结果（默认等待 120s、上限 150s 以避开 3 分钟 MCP 客户端超时；若返回 `timedOut: true` 且 `stillRunningIds` 非空，直接再次调用继续等待即可；长任务也可设 `waitAll: false` 先处理先完成的工人）。
- 若某个工人未完全达标，使用 `supplier_agent_continue({ sessionId, prompt })` 在同一隔离 worktree 内继续返工修复；**若同时续跑 ≥2 个工人，务必传 `async: true` 并行唤醒再用一次 `supplier_agent_wait` 收集**，避免同步调用串行超时；若某工人跑偏或卡死，调用 `supplier_agent_cancel({ sessionId, cleanupWorktree: true })` 中止。

### 4. 可选交叉盲评验收（`supplier_parallel`）
- 对高风险改动或架构决策，可抽选 2 个未参与编写该模块的第三方模型，调用 `supplier_parallel` 审查收集到的 `fileDiffs` 与测试证据，再由你综合裁决。

### 5. 安全预检、合入与主区验证（`supplier_agent_merge`）
- **先预检后合入**：逐个调用 `supplier_agent_merge({ sessionId, dryRun: true })` 检查 `canApply` 与补丁预览；确认无冲突后再调用 `supplier_agent_merge({ sessionId, dryRun: false, cleanup: true })` 落盘回主工作区并清理临时 worktree。
- 若多个工人意外改到同一行触发 `conflict: true`，主控应手动裁决并执行 `supplier_agent_merge({ sessionId, discard: true })` 清理该工作树，避免强行覆盖。
- 全部合入后，由原生主力模型在主工作区运行完整测试/构建命令做最终验收。
