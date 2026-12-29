# ADR-013：场景 RSI 与 MCP 离线回放（场景绑定评测集、从场景会话导入与场景目录晋升）

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §5.1 / §6.1 / §6.2 / §6.5 / §6.7 / §7.2 / §8 / §9.6；[ADR-006](adr-006-m5-implementation-notes.md)（评测与自进化）、[ADR-010](adr-010-scenarios.md)（场景配置）
- 数据：`packages/protocol/src/index.ts`、`packages/runtime/src/evals/replay.ts`（新）、`packages/runtime/src/evals/from-session.ts`（新）、`packages/runtime/src/evals/center.ts`、`packages/runtime/src/scenarios/store.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/runtime.ts`、`packages/runtime/src/types.ts`、`packages/runtime/src/index.ts`、`packages/server/src/app.ts`、`packages/web/src/api.ts`、`packages/web/src/pages/EvalsPage.tsx`、`packages/web/src/i18n/zh.ts`

## 背景

M5 的评测与自进化（ADR-006）是全局形态的：任务集只使用工作区技能/活跃提示词，提案晋升到 `.pi/skills/` 与 `$AGENT_HOME/agent/prompts/`，隔离沙箱不接场景，也没有从真实对话记录构造评测任务的能力。

场景（ADR-010）把「业务系统 A 的 MCP + 我组织的 Skill + 规则 + 模型」打包为一个场景。用户希望在该场景的**对话记录**上做场景内 RSI（Recursive Self-Improvement）：以场景的对话记录为评测来源，候选版本仍在该场景上下文里对比基线，并且**不连接真实业务系统**——历史记录中 MCP 工具调用拿到的业务系统返回值要被离线回放给评测期间的模型。

## 决策

### 1. 评测集绑定场景（`scenarioId`）

- `EvalSuiteInputSchema` / `EvalSuiteSchema` 新增可选 `scenarioId`（`null`/缺省 = 全局任务集，行为与 M5 一致）；`EvalRun`、`EvalProposal` 记录 `scenarioId` 便于列表/筛选。
- 创建/更新任务集时校验场景存在（未知场景 404 `NOT_FOUND`「场景不存在：…」）；提案创建与评测时同步任务的 `scenarioId`（`evaluate` 从任务集回填；更新提案时随任务集同步）。场景之后被删除时，绑定任务集保留但运行返回 404 `NOT_FOUND`「场景不存在：…」，需编辑任务集改绑或清除 `scenarioId`。
- `EvalCenter` 新增注入项：`scenarios: ScenarioStore`、`refreshScenarioSessions(scenarioId)`（晋升后重建空闲场景会话）、`resolveModel(scenario)`（场景有 `model` 时用它，否则回退运行时默认模型 `settings.defaultModel ?? kernel.defaultModel`）。
- 场景绑定的运行（基线/候选/提案评测）在原有隔离沙箱基础上叠加场景上下文：
  - **模型**：`input.model = resolveModel(scenario)`；
  - **技能**：`scenarioSkills = scenario.skills`（有限白名单）∪ 候选技能名（`candidate.kind === "skill"` 时），`null` 白名单表示不限制；`scenarioSkillDir = $AGENT_HOME/scenarios/<id>/skills` 作为 `additionalSkillPaths` 加载场景目录技能。`runIsolated` 的 `skillsOverride` 按该集合过滤（全局禁用仍生效，作用于所有隔离评测）；
  - **提示词追加顺序**（`buildPromptAppend`，`\n\n` 连接）：全局活跃提示词（跳过与候选同名的片段）→ `scenario.systemPrompt` → 场景提示词片段 `$AGENT_HOME/scenarios/<id>/prompts/<name>.md`（排序后读取，跳过与候选同名的片段）→ 候选内容；
  - 沙箱仍**自动允许**所有工具（权限策略不在评测内强制执行），不连接真实 MCP、不加载记忆工具；任务 fixture 写入、沙箱用后即删等隔离保证不变。

### 2. 离线 MCP 回放（`mcpReplay`）

- `EvalMcpReplay`（protocol）：`{ tool, args?, result, isError?, description? }`。`tool` 须匹配 `^[A-Za-z_][A-Za-z0-9_]{0,79}$`（`mcp__<server>__<tool>` 形式）；`result` ≤ 200000 字符；`EvalTask.mcpReplay` 最多 50 条。任务集校验非法工具名返回 400 `INVALID_COMMAND`。
- `McpReplaySession`（`runtime/src/evals/replay.ts`）：按工具分组的有状态分发器。
  - `toolSpecs()`：每个录制工具生成一个桩工具定义；参数 schema 从录制参数推断属性类型（object，`additionalProperties: true`），描述优先取录制条目的 `description`，否则为「离线回放 MCP 工具 …（不访问真实 MCP 服务）」。
  - `call(tool, args)` 匹配顺序：参数稳定 JSON 完全一致（score 2）→ 录制时无参数条目（score 1）→ 同工具其他条目（score 0）；同级优先使用次数最少者，再按脱敏后的录制顺序轮转（round-robin）。未知工具返回 `{ text: "离线回放中没有录制工具 <tool> 的返回值", isError: true, matched: false }`。
- `kernel.runIsolated` 在存在 `mcpReplay` 时：
  - 为每个 `toolSpec` 调用 `pi.registerTool`（`exposure: "direct"`，`execute` 返回 `{ content: [{ type: "text", text }], details: { replay: true, tool, matched }, isError? }`）；
  - 不创建任何 MCP 连接/子进程；桩工具与内置工具一样走 `tool_call` 事件和轨迹收集，`tool_called *` 检查照常评分；
  - 回放状态（使用次数/轮转位置）仅存在于该任务的单次隔离运行内。

### 3. 从场景会话导入评测（`POST /api/evals/suites/from-session`）

- 请求：`CreateEvalSuiteFromSessionInput` `{ sessionId, suiteId, name, description?, passThreshold?, checks?, includeAllTurns? }`；`AgentService.createEvalSuiteFromSession(input)`（runtime）→ `EvalSuite`。
- 校验顺序：会话不存在 404 `NOT_FOUND`「会话不存在：…」；会话 JSONL 无 `pi-agent-web.scenario` 自定义条目 → 400 `INVALID_COMMAND`「会话未绑定场景，无法用于场景 RSI：…」；场景不存在 404 `NOT_FOUND`；提取不到用户消息 → 400 `INVALID_COMMAND`「会话中没有可用的用户消息，无法生成评测任务」；最终以 `scenarioId = 场景 id` 创建任务集（任务集 id 校验/重复规则同普通创建）。
- 任务提取（`extractEvalTasksFromSession`，`runtime/src/evals/from-session.ts`）：
  - 按 `SessionEntryView` 遍历，非空用户消息按序编号（`turn-1`…）；默认只取**最后一个用户轮次**，`includeAllTurns: true` 时每个轮次各生成一个任务；轮次段落到下一个用户消息（或结尾）为止；
  - 段内收集助手 `tool_call` 块中 `name` 以 `mcp__` 开头的调用，按 `toolCallId` 与工具结果条目（`toolName` 以 `mcp__` 开头）配对；没有录制结果的调用跳过；同一工具多次调用按出现顺序各自保留（重复条目也保留）；
  - `result` 超过 200000 字符截断并追加 `…[truncated]`；每个任务最多 50 条 `mcpReplay`；
  - 任务 `{ id: "turn-N", name: "第 N 轮", prompt: 用户文本, mcpReplay?, checks }`；`checks` = 调用方提供的 `checks` + 每个去重后的录制 MCP 工具一条 `{ type: "tool_called", name }`（按 JSON 去重，总数 ≤ 50）；若最终为空则回退为 `{ type: "regex", pattern: "[\\s\\S]+" }`（输出非空）；
  - 未提供 `description` 时生成 `从场景「<场景名>」会话 <sessionId> 导入：<N> 个任务，离线回放 <M> 次 MCP 调用`。
- 注意：导入是对会话 JSONL 的**快照**（此刻录制的返回值写入任务集）；之后会话变化不会回写任务集。`/v1/runs`、`/v1/chat/completions`、Web 会话均是普通 runtime 会话，只要绑定了场景都可用于导入。

### 4. 场景提示词目录与场景内晋升

- 场景目录新增 `$AGENT_HOME/scenarios/<id>/prompts/<name>.md`；`ScenarioStore.create` 同时创建 `prompts/` 目录，新增 `promptsDir / listPrompts / readPrompt / writePrompt / readSkill / writeSkill`（名称须满足 `EVAL_NAME_PATTERN` 且不含 `..`）。
- 场景在线会话：`scenarioKernelConfig` 传入 `promptsDir`；`createSession` 的 `before_agent_start` 每次 agent loop 重新读取片段，追加顺序为 全局活跃提示词 → `scenario.systemPrompt` → 场景提示词片段（场景会话与场景评测一致）。
- 提案晋升（`approveProposal`）按**任务集是否绑定场景**分流：
  - 绑定场景：`kind=skill` → 写入 `$AGENT_HOME/scenarios/<id>/skills/<name>/SKILL.md`；若场景 `skills` 是有限白名单且不含该技能名，自动追加进白名单并重建空闲场景会话（否则仅 reload 空闲会话）；`kind=prompt` → 写入 `$AGENT_HOME/scenarios/<id>/prompts/<name>.md`（下一轮 agent loop 自动生效）。`previousContent` 来自对应场景目录文件；**不做 git 提交**（文件在 `$AGENT_HOME` 下，不在工作区仓库内），`gitCommit` 省略；写入不影响全局 `.pi/skills/` 与 `$AGENT_HOME/agent/prompts/`。
  - 全局任务集：保持 M5 行为不变（工作区 `.pi/skills/` + git 提交；`$AGENT_HOME/agent/prompts/`）。
- 门禁不变：提案必须 `passed`（候选套件通过且 `evalScore ≥ baselineScore`）且回查评测记录一致；基线/候选两次运行都携带同一 `scenarioId`。场景目录技能晋升后成为场景基线的一部分（后续基线/候选都能看到）。

### 5. Web `/evals`（ADR-013）

- 场景筛选下拉（`evals-scenario-filter`）：全部场景 / 各具体场景（显示 `名称（id）`）/ 全局（未绑定场景）；任务集、运行、提案三块同步筛选。
- 「从场景对话记录导入评测（离线回放）」表单（`eval-import-section`）：场景下拉（仅有绑定会话的场景可选）、该场景的会话下拉（显示标题与 id 前缀）、任务集 ID（自动建议 `rsi-<scenarioId>-<sessionId 前 8 位>`）与名称（`<场景名> · <会话标题>`）、额外期望关键词（每行一个 → `contains`，大小写不敏感）、「每个用户轮次生成一个任务」复选框；提交调用 `createEvalSuiteFromSession` 并刷新列表；错误内联展示。
- 任务集卡片场景徽标「场景：<名称>」，展开任务显示「离线回放 MCP：<工具列表>（N 次调用）」；运行卡片场景徽标；提案表单的任务集选项带 `[场景名] ` 前缀，提案卡片显示场景徽标与「晋升目标：场景目录（技能 → 场景 skills/，提示词 → 场景 prompts/）」，晋升后展示 `promotedPath`。

## 限制

- 评测沙箱仍不强制执行场景权限（自动允许所有工具），也不连接真实 MCP；只回放录制到任务里的 `mcp__*` 工具结果，非 MCP 工具（`read`/`bash` 等）与任务 `files` 不自动从会话采集。
- `includeAllTurns` 生成的任务彼此独立，不携带前序轮次上下文（没有按会话前缀回放多轮）。
- 回放匹配是启发式：优先参数完全一致，否则按录制顺序轮转；没有语义匹配/参数模糊匹配，重复条目按次数循环。
- 回放夹具是导入时刻的快照，修改夹具需编辑任务集（`PUT /api/evals/suites/:id`）；尚未实现自动轨迹挖掘/自动生成提案（RSI 入口仍为「导入会话 → 提案表单/API → 评测 → 人工批准」）。
- 场景内晋升不产生 git 提交，也不支持把场景任务集的提案晋升到全局目录（反之亦然）；场景删除后绑定任务集需手动改绑。
- 场景提示词片段与场景技能的管理 API 为 `POST/PUT/DELETE /api/scenarios/:id/prompts[/:name]` 与 `.../skills[/:name]`（供「设置 → 场景 → 查看」弹窗内增删改；新增技能在有限白名单下自动追加并刷新场景会话），只读查看通过 `GET /api/scenarios/:id/resources` 提供；提案晋升流程仍直接写场景目录。

## 验收

- 单元测试：`pnpm -r test` → protocol 16 / runtime 80 / web 9，共 105。新增：
  - `packages/protocol/test/schemas.test.ts`：场景绑定任务集、`EvalMcpReplay`（工具名/长度限制）、`CreateEvalSuiteFromSessionInput` 用例；
  - `packages/runtime/test/scenario-evals.test.ts`：`McpReplaySession`（工具规格推断、参数精确匹配优先、轮转、错误标记、未录制工具）、`extractEvalTasksFromSession`（末轮/全部轮次、跳过无结果调用、自动/自定义/回退检查项）、`EvalCenter`（场景模型/技能白名单与目录/规则与提示词顺序/离线回放透传、无白名单与无模型回退、场景技能候选纳入白名单并晋升到场景目录且失败候选被门禁拦截、场景提示词晋升替换同名片段并成为新基线、未知/已删除场景报错）、`Runtime.createEvalSuiteFromSession`（读取合成场景会话 JSONL 生成任务集、未绑定/不存在会话报错）。
- 端到端：`node e2e/smoke.mjs` → 248/248（新增 ADR-013 段 11 项）：场景创建 `prompts/` 目录与场景目录技能；场景会话录制真实 MCP 调用（`echo:hi-mcp`）且场景规则与场景提示词生效；改写会话 JSONL 为 `OFFLINE-RECORDED-777` 后导入校验（未知会话 404、未绑定场景 400、非法 id 400、非法回放工具 400、未知场景 404）；`POST /api/evals/suites/from-session` 生成绑定场景的任务集（`mcpReplay` 夹具、自动 `tool_called` + 自定义 `contains`、描述含「1 次 MCP 调用」）；基线运行以场景模型 `mock-2`、场景规则/提示词、技能白名单（`rsi-base`/`e2e-skill` 可见、`eval-skill` 被过滤）离线回放 `OFFLINE-RECORDED-777` 并得分 1；场景技能提案评测（候选可见 `rsi-skill`，基线 0 → 候选 1）晋升到 `$AGENT_HOME/scenarios/rsi-demo/skills/rsi-skill/SKILL.md`、白名单自动追加、无 git 提交、不写工作区，之后基线改为 1；场景提示词提案评测（基线 0 → 候选 1，候选可见 `RSI_PROMPT_GOOD` 且不含旧片段）晋升到 `$AGENT_HOME/scenarios/rsi-demo/prompts/rsi-style.md`（`previousContent` 为旧内容）；新场景会话实时应用晋升后的提示词与技能；列表暴露 `scenarioId`（全局任务集保持未绑定）；删除场景后绑定任务集运行 404「场景不存在」。
- 实机与浏览器验证（`node e2e/demo.mjs`，:3000）：
  - 通过 `/v1/chat/completions` 指定 `scenario_id: crm-demo` 产生带真实 MCP 调用（`mcp__mcphttp__echo_tool` → `echo:http-hi`）的场景会话；
  - `/evals` 页场景筛选下拉包含全部场景/CRM 演示场景/全局；导入表单自动选中场景与会话并预填任务集 ID/名称，填写额外关键词后提交成功，任务集卡片出现「场景：CRM 演示场景」与「离线回放 1 次 MCP 调用」，展开任务显示「离线回放 MCP：mcp__mcphttp__echo_tool（1 次调用）」；
  - 点击「运行基线」后运行卡片显示场景徽标、已完成、分数 1.00、通过，检查项 ✓ 包含「echo:http-hi」与 ✓ 调用工具 `mcp__mcphttp__echo_tool`；
  - 提案表单任务集选项带 `[CRM 演示场景]` 前缀；创建场景提示词提案后卡片显示场景徽标与晋升目标提示；评测通过门禁（1.00 → 1.00）后批准晋升，卡片显示已晋升到 `$AGENT_HOME/scenarios/crm-demo/prompts/rsi-style.md`；
  - 新建场景会话（`/v1/chat/completions` `scenario_id: crm-demo`）收到「RSI-PROMPT-GOOD: scenario prompt applied」，证明场景提示词已实时生效；场景/全局筛选分别只显示对应任务集、运行与提案；浏览器控制台无错误。
