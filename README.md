# 供应商模型直连

把 Powertools 中已经配置的自定义供应商模型（WorkBuddy、百度搭子等）直接注入 Antigravity 聊天框的原生模型选择列表，并在模型选择面板与右侧统一控制台内提供**混合协作双开关**、**模型健康探测与冷却自动降级**以及 **MCP 第三方子 Agent 工具循环**。

## 安装

直接克隆本仓库到 Antigravity 插件目录（或下载 [Releases](https://github.com/holoiallo/agy-supplier-models/releases) 压缩包解压至对应目录）：

```powershell
# Windows
$plugins = Join-Path $HOME '.gemini\config\plugins'
git clone https://github.com/holoiallo/agy-supplier-models.git (Join-Path $plugins 'agy-supplier-models')
```

```sh
# macOS / Linux / WSL
git clone https://github.com/holoiallo/agy-supplier-models.git "$HOME/.gemini/config/plugins/agy-supplier-models"
```

然后在 Antigravity 的插件列表中启用 `agy-supplier-models`，并重启客户端。

## 一键混合协作开关（模型选择器 / 控制台）

打开聊天输入框左下角模型选择器或右侧「供应商模型控制台」即可切换两个开关（原生模型状态下按钮右上角绿点提示已开启）：

1. **多模型并发盲评混合第三方**
   - 开启后，主力原生模型遇到复杂方案设计、Code Review、疑难排障或高风险改动时，会自动择机挑选健康且未冷却的第三方模型并发调用 `supplier_parallel` 盲评，再综合去重裁决。
2. **蜂群模式混合启用第三方**
   - 开启后，主力模型在执行 `/swarm`（蜂群）或多智能体并行任务时，会自动将部分调研/审计或独立编码子任务委派给 `supplier_agent_run`（或用 `supplier_parallel` 做阶段验收），与原生 Gemini 工人混合协同。
3. **团队协作（`/teamwork` 混合 + 直连）与自由指认**
   - **方案 A（直连聊天框 `/teamwork`，零消耗原生额度）**：在聊天框选中任意外接模型并输入 `/teamwork [skip-interview] [lead=模型] [workers=模型1,模型2] [team=角色:模型,...] 你的需求`（或在正文自然语言指认），当前模型自动作为 Team Lead，通过 `team_spawn_worker` / `team_wait_workers` / `team_merge_worker` / `team_parallel_review` 调度多个内部工人在独立 worktree 并发干活，并实时显示在右侧内部工人抽屉中；发送 `/teamwork-exit` 可退出团队模式。
   - **方案 B（原生主控混合 `/teamwork`）**：开启「团队协作」开关后，原生主力模型执行团队任务或收到用户指认模型分工时，会亲自担任 Team Lead 并发调度内部工人池并遵循用户在控制台或对话中指认的「角色 → 模型」映射。

开关状态持久化保存并通过插件的 `PreInvocation` Hook 自动同步给主力模型，且会自动标注冷却中模型提醒主力模型避开。

## 聊天框直连使用（零消耗原生 Gemini 额度）

1. 用带远程调试端口的方式启动 Antigravity（安装 Powertools 后桌面会生成「Antigravity (代理)」快捷方式；未安装 Powertools 时可给 Antigravity 快捷方式添加 `--remote-debugging-port=9222` 启动参数）。首次启动后 sidecar 可能延迟一至两分钟拉起；右侧「供应商模型控制台」显示模型数后即已就绪。
2. 打开任意会话或「新会话首页」，点击输入框下方的模型选择器。
3. 在列表底部「供应商模型」分组可直接点选任意外接模型；选中后自动跨新会话记住当前外接模型，并支持切换 **「直连工具」**（`关闭` / `联网+只读` [默认] / `联网+读写`）与按实际模型动态显示的 **「推理强度」**（优先读取 `modelMeta[model].reasoningEfforts` 或按模型族自动推断，支持 `关闭 / 极低 / 低 / 中 / 高 / 极高 / 最高`，无思考模型自动隐藏调节控件）：
   - 开启直连工具后，聊天框直接选中第三方模型也可自主调用 `web_search` / `web_fetch`（支持 Bing → DuckDuckGo → Wikipedia 自动回退）及按权限读写工作区文件与执行命令；遇到不支持 `tools` 的极简网关会自动回退纯文本流式对话。
4. 正常输入并按 Enter（或点发送），**直接向第三方供应商发请求，不消耗 Antigravity 原生 Gemini 额度**；支持粘贴图片（自动按 OpenAI / Responses / Anthropic / Gemini 四协议转发，不支持视觉的网关自动回退纯文本）、Markdown（标题、表格、任务清单、分割线、删除线、引用、代码块语言与单块复制）、流式输出与思考/回复耗时统计。
5. 生成中输入框自动切换为原生风格停止按钮，也可直接按 `Esc` 中止请求（若后台断连 2.5 秒内自动本地兜底解锁）；完成后可一键复制用户消息、回答正文、思考过程或代码块，并支持「重试」与「删除」。
6. 如果当前停留在「新会话首页」，插件会自动继承所选项目并创建真实会话、同步侧栏标题，且保持所选外接模型不会跳回原生模型。

## 常见问题（FAQ）

- **为什么启用了混合开关后，对话还是消耗 Gemini 额度？**
  - 「多模型并发盲评混合第三方」与「蜂群模式混合启用第三方」是给**原生主力模型**使用的协作 Hook，会让原生模型通过 MCP 调度第三方模型帮忙复核或分工，因此主对话本身仍走原生额度。
  - 若想**完全使用第三方模型且不花原生额度**，请直接打开输入框左下角模型选择器，点选底部分组里的第三方模型（按钮出现绿点标记即已切入直连模式）。
- **是否支持 Swarm、Teamwork 与 Orchestrator？**
  - **Swarm（蜂群）**：已原生支持。打开「蜂群模式混合启用第三方」后，`/swarm` 与多智能体会把子任务自动混合委派给 `supplier_agent_run` / `supplier_parallel`（支持在 `mix-settings.json` 中通过 `swarmPreferred` / `blindReviewPreferred` / `excludeFromAutoMix` 预设优先级）。
  - **Teamwork（`/teamwork` 团队协作）**：同时支持**直连聊天框 `/teamwork`（全内部工人、零原生额度）**与**原生主控混合团队（`teamworkMix`）**，支持在控制台预设「默认总管」和任意「角色 → 模型」指认，或在指令中用 `[lead=...]` / `[workers=...]` / `[team=角色:模型]` / 自然语言随时覆盖。
  - **Orchestrator**：Antigravity 原生 Orchestrator 由服务端托管编排，插件暂不能直接替换其内部模型槽位；建议开启混合开关协作，或在聊天框直选外接模型并启用「联网+读写」直连工具循环 / `/teamwork`。

## 多语言（简体中文 / English / Tiếng Việt）

插件默认跟随客户端/Powertools 界面语言自动切换（支持 `zh-CN`、`en`、`vi`，其他语言回退简体中文），也可在 `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` 中手动固定：

```json
{
  "locale": "en"
}
```

## 原生模型与第三方模型协作（MCP + 子 Agent 工具循环）

插件内置 `supplier_models` stdio MCP 服务（[mcp_config.json](mcp_config.json)）：

- `supplier_list_models`：列出可用供应商、模型 `ref`、健康度/EWMA 延迟/冷却状态与混合开关状态。
- `supplier_ask`：单轮直答；默认不回传冗长思考正文（仅返 `reasoningChars`，可通过 `includeReasoning: true` 开启），支持 `timeoutMs` 与冷却/503 自动降级 `autoFallback`。
- `supplier_parallel`：多模型并发同题作答；支持 `timeoutMs`、达标早停 `quorum`、自动降级与精简返回。
- `supplier_agent_run` / `supplier_agent_continue` / `supplier_agent_status`：带**多轮工具循环**的第三方子 Agent：
  - 会话自动持久化落盘到 `~/.gemini/antigravity/plugin_data/agy-supplier-models/sessions/`，支持跨重启续接；
  - 支持 MCP `notifications/progress` 实时工具轮次进度推送；
  - 返回 `filesModified` 与紧凑 `fileDiffs` 摘要；
  - 开启 `allowCommands: true` 后会经过 `checkCommandPolicy` 安全闸门、剥离敏感环境变量并写入 `command-audit.jsonl` 审计日志。

## 统一控制台（右侧面板）

右侧「供应商模型控制台」提供：
- 调试端口状态、已注入页面数、最近直连调用与错误详情；
- 实时切换「并发盲评混合」与「蜂群混合第三方」双开关；
- 「全部测速」/ 单模型「测速」/「清除冷却」健康看板；
- 近期第三方子 Agent 会话状态、步数与修改文件概览。

## 模型来源与测试

按以下顺序合并，重复 `provider.id` 后出现的本地配置覆盖共享配置：

- `~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`
- `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json`

可在 `config.json` 中通过可选字段屏蔽共享配置中的冗余供应商或单条模型，而无需修改 Powertools 共享文件：
- `excludeSharedAll`: 设为 `true` 时忽略所有来自 Powertools 的共享供应商；
- `excludeSharedIds`: 字符串数组，按供应商 `id` 屏蔽指定的共享供应商；
- `excludeRefs`: 字符串数组（格式 `providerId::model`），隐藏指定的模型条目（若某供应商下所有模型均被排除，则不展示该分组）。

可在插件自己的 `config.json` 中添加 `"locale": "en"`、`"locale": "vi"` 或 `"locale": "zh-CN"`，在下次启动 sidecar 时生效。未配置或不支持的值会跟随界面语言；不支持的界面语言回退到简体中文。不影响搜索区域、模型提示词或已保存的对话。

在 `sidecars/supplier_models` 目录执行自动化测试：

```bash
npm test
```
