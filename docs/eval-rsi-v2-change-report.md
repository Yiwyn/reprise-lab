# 评测与自进化模块重构报告（场景 RSI v2）

- 状态：**Phase 1、Phase 2、Phase 3 已实现（2026-12-28）**
- 日期：2026-12-28
- 范围：评测模块重构；场景 RSI 闭环（会话选区 → 链路分析 → 候选 → 重跑/综合得分 → GEPA 演化 → 人工确认）
- 关联：`docs/design.md` §2（R-11 / R-12）、§6.10、§9.6、§9.7、§11；[ADR-006](adr-006-m5-implementation-notes.md)；[ADR-013](adr-013-scenario-rsi.md)；README「路线图」

---

## 1. 摘要

在场景内的真实对话中选中多轮（或某时间段）→ 做**链路分析**定位问题与根因 → 生成候选 → 针对问题用例重跑并用**逐任务分数向量 + Pareto** 评价 → 用 **GEPA（Genetic-Pareto）** 演化候选 → 人工最终确认 → 落到场景配置。

三类优化目标采取不同策略：

| 目标 | 策略 | 理由 |
| --- | --- | --- |
| **skill** | 可直接更新（评测门禁 + 人工确认后写入场景技能目录） | 文本可编辑、可在隔离沙箱中作为候选覆盖并评测 |
| **prompt**（提示词片段 / 场景 `systemPrompt` / 全局提示词） | 可直接更新（同上） | 同上；`systemPrompt` 需原位替换与场景会话刷新 |
| **MCP** | **只生成调整建议**，不进入评测门禁、不自动改配置 | 评测沙箱不连接真实 MCP、不执行场景权限，MCP 配置改动无法离线评测 |

本次改造沿用现有「隔离评测 + 确定性评分 + 人工审批晋升」底座，向上补「轨迹挖掘 / 链路分析 / 候选生成 / Pareto 门禁 / GEPA 演化 / MCP 建议」层。

**改动边界（与初版报告的差异）**：

- **不扩展对外 server · API**：对外 `/v1/*`（OpenAI 兼容）与既有公开契约保持现状；平台端所需交互通过**平台端内部路由**（`/api/evals/*` 内部路由，仅供 `/evals` 平台页面使用，不作为对外 API 文档化）与 runtime 内部服务实现。
- **重跑链路支持 MCP 回放**：默认回放**当时会话中录制的 MCP 内容**，回放前可**人工选择**纳入回放的条目；若开启 **MCP mock**，则采用**基线中的 MCP 返回信息**作为回放的 MCP 返回。

---

## 2. 现状与问题

当前实现（M5 / ADR-006 + ADR-013）：

| 能力 | 实现位置 | 现状 |
| --- | --- | --- |
| 任务集 / 运行 / 提案模型 | [protocol/src/index.ts](../packages/protocol/src/index.ts) | `EvalCheck`（5 种确定性检查）、`EvalTask`（单条 `prompt`）、`EvalSuite`（可绑定 `scenarioId`）、`EvalRun`、`EvalProposal`（skill / prompt） |
| 评测编排与提案 | [runtime/src/evals/center.ts](../packages/runtime/src/evals/center.ts) | `EvalCenter` 同时承担任务集校验、沙箱装配、执行、评分汇总、提案状态机、门禁、晋升写文件 |
| 持久化 | [runtime/src/evals/store.ts](../packages/runtime/src/evals/store.ts) | `$AGENT_HOME/evals/{suites,runs,proposals,sandbox}`；全局提示词 `agent/prompts/`；工作区技能目录 |
| 评分 | [runtime/src/evals/grader.ts](../packages/runtime/src/evals/grader.ts) | 确定性检查，任务分 = 通过数 / 总数，套件分 = 各任务均值 |
| 会话导入 | [runtime/src/evals/from-session.ts](../packages/runtime/src/evals/from-session.ts) | 仅「最后一轮」或「每轮一个独立任务」；自动按录制 MCP 工具生成 `tool_called` 检查 |
| 离线 MCP 回放 | [runtime/src/evals/replay.ts](../packages/runtime/src/evals/replay.ts) | 参数精确匹配 → 无参条目 → 同工具轮转；启发式 |
| 隔离运行 | [runtime/src/kernel/sdk.ts](../packages/runtime/src/kernel/sdk.ts) `runIsolated` | 一次性沙箱、独立会话、自动放行工具、不连 MCP / 不加载记忆、`before_agent_start` 追加提示词、超时 abort |
| API / Web | [server/src/app.ts](../packages/server/src/app.ts)、[web/src/pages/EvalsPage.tsx](../packages/web/src/pages/EvalsPage.tsx) | `/api/evals/*` 全同步串行；`/evals` 单页 + 2.5s 轮询 |

主要问题：

1. **无自动轨迹挖掘与候选生成**：提案全靠人写（ADR-006 §3.3、ADR-013「限制」已登记）。
2. **会话导入粒度不足**：`includeAllTurns` 生成的任务彼此独立、不携带前序上下文；不支持按轮次/时间段选择片段。
3. **失败轨迹的检查项风险**：`extractEvalTasksFromSession` 默认给录制到的每个 `mcp__*` 工具加 `tool_called`。对**失败**会话，录制行为可能正是错误行为，自动加检查会把错误固化为 golden。
4. **单标量均值 + 均值门禁**：`gatePassed` 只比较 `evalScore >= baselineScore`，多任务可此消彼长（`passThreshold < 1` 时尤其明显）；无可选多目标（成本、延迟、工具调用数）。
5. **反思信号不足**：`detail` 截断 120 字符、`finalText` 截断 4000、`toolCalls` 只存工具名，无法支撑链路分析/反思。
6. **同步串行执行**：`POST /api/evals/runs` 与 `evaluate` 等全部任务结束才返回；无取消、无并发、无进度、无断点续跑；`evaluate` 串行跑基线 + 候选两遍全套件。
7. **优化目标缺口**：候选只有 `skill` / `prompt` 两类，`prompt` 晋升到场景提示词片段 `prompts/<name>.md`；**`scenario.systemPrompt` 无候选通道**。MCP 不可优化也无法验证。
8. **评测边界**：`runIsolated` 不连接 MCP、自动放行工具、不执行 `scenario.permissions` → MCP 配置/权限改动无法在评测中体现。
9. **运行记录无限保留**，`listRuns` 每次全量读目录。

---

## 3. 路线图对应关系

本次改进**已在路线图中有对应项**，但只是泛化表述，细节尚未写入：

| 位置 | 现有表述 | 与本次的关系 |
| --- | --- | --- |
| `docs/design.md` §2 R-12（[design.md:60](design.md)） | 「RSI 自进化：轨迹挖掘 → 技能/提示词提案 → 沙箱评测 → 人工审批晋升 \| M5+」 | 本次补全「轨迹挖掘」并加入 GEPA/Pareto 演化、MCP 建议、prompt 槽位 |
| `README.md` 路线图（[README.md:346](../README.md)） | `- [ ] 轨迹挖掘自动生成提案、LLM 评审等演进项` | 对应本次改动；建议拆成可勾选的具体子项（见 §12） |
| `docs/adr-006-m5-implementation-notes.md` §3.3 / §5 | 「未实现从历史会话自动挖掘生成提案（后续里程碑）」「无 LLM-as-judge、无多候选横向对比」 | 本次补自动挖掘；LLM judge 仅作为可选检查（人工确认 + holdout） |
| `docs/adr-013-scenario-rsi.md`「限制」 | 「尚未实现自动轨迹挖掘/自动生成提案（RSI 入口仍为导入会话 → 提案表单/API → 评测 → 人工批准）」「多轮任务不携带前序上下文」「回放匹配是启发式」 | 本次逐条处理：自动挖掘、多轮片段、回放失配统计 |

**尚未在路线图中出现、需要同步的细节**：GEPA / Pareto、多轮片段选区、MCP 调整建议、场景 `systemPrompt` 候选槽位、target / regression / holdout 划分、异步作业。报告 §12 给出建议的路线图更新文字。

---

## 4. 目标架构

```
场景会话 JSONL（$AGENT_HOME/sessions/）
  │
  ├─(1) 会话选区 + 问题标注（轮次范围 / 时间段 / 问题描述）
  │        → 问题片段（segment）
  │
  ├─(2) 链路分析（LLM 结构化输出，只读会话）
  │        → Diagnosis：定位 / 根因分类 / 证据 / 期望草稿 / 建议
  │
  │     ┌──────────────────────────────────────────────────────────┐
  │     │ 根因分类                                                 │
  │     ├─ skill / prompt / mixed → 可编辑候选（进入评测与演化）   │
  │     ├─ mcp                   → EvalAdvice（仅建议，不进评测）  │
  │     └─ unactionable          → 诊断报告（模型/数据/用户问题）   │
  │     └──────────────────────────────────────────────────────────┘
  │
  ├─(3) 用例构建：target（问题）+ regression（保留）+ holdout（只做门禁）
  │        · 期望/检查项由人确认，不从失败轨迹盲取
  │        · MCP 回放夹具：人工选择当时会话录制的 MCP 内容；开启 MCP mock 时改用基线捕获的 MCP 返回
  │
  ├─(4) 候选与 GEPA 演化（仅 skill / prompt 可编辑目标）
  │        · 候选池 / 代数 / 谱系（parents）
  │        · 开启 MCP mock：先跑基线捕获 MCP 返回 → 以基线夹具集评估所有候选
  │        · 小批量评估 + 反思变异 / 合并（GEPA）
  │        · 逐任务分数向量 → Pareto 非支配前沿
  │        · 预算：最大代数 / 评测次数 / 墙钟；可取消、可断点
  │
  ├─(5) 综合得分与门禁
  │        · 可编辑任务得分（Pareto / 无回归）与 MCP 待处理项分开展示
  │        · 候选 → Proposal 草稿（target 槽位 + 内容 + 逐任务结果）
  │
  └─(6) 人工最终确认
           ├─ skill              → 写 $AGENT_HOME/scenarios/<id>/skills/<name>/SKILL.md
           │                        （白名单按需追加 + 刷新空闲场景会话）
           ├─ prompt 片段        → 写 $AGENT_HOME/scenarios/<id>/prompts/<name>.md（下一轮生效）
           ├─ scenario.systemPrompt → ScenarioStore.update + refreshScenarioSessions
           └─ MCP 建议           → 人工审阅；安全子集（场景白名单/权限）可一键采纳，
                                   连接/凭证类只给建议；采纳后由新会话再验证
```

分层职责：

| 层 | 职责 | 与现有代码的关系 |
| --- | --- | --- |
| 评测底座（eval） | 任务集、隔离运行、评分、回放、用例划分 | 复用并改造 `center.ts` / `grader.ts` / `replay.ts` / `from-session.ts` / `sdk.ts#runIsolated` |
| 链路分析（analyze） | 会话片段 → 结构化诊断（根因、证据、期望草稿、建议） | 新增 |
| 演化（evolve） | 候选池、GEPA 反思/合并、Pareto 前沿、预算、作业 | 新增（D8 预留的 `evolve` 方向） |
| 治理（governance） | 提案、门禁、人工审批、晋升、回滚、建议状态 | 扩展现有 `EvalProposal` / `approveProposal` |

---

## 5. 关键设计决策

| 编号 | 决策 | 理由 / 影响 |
| --- | --- | --- |
| D1 | 三类目标分流：skill、prompt 可评测可更新；**MCP 仅产出建议** | `runIsolated` 不连 MCP、不执行场景 permissions（自动放行工具），MCP 改动无法离线评分；只出建议避免「不可验证的自动修改」 |
| D2 | 候选增加**目标槽位 `target`**：场景技能 / 场景提示词片段 / 场景 `systemPrompt` / 全局提示词 / 全局技能；缺省按任务集与 kind 推导以兼容旧数据 | 现有 `kind: "prompt"` 只能写场景提示词片段，`systemPrompt` 无通道；槽位决定评测注入方式与晋升路径 |
| D3 | 会话选区支持**轮次范围**与**时间段**，多轮任务携带前序上下文（`context` 前缀 + 目标 `prompt`） | 解决 `includeAllTurns` 任务彼此独立、无上下文的问题；`SessionEntryView` 已有 `id/parentId/ts/blocks/meta` 可供切片 |
| D4 | **期望/检查项不由失败轨迹自动生成**：失败用例需人工确认期望（关键词/规则/工具约束/rubric），或 LLM 生成后经人工确认；`from-session` 对失败导入默认不再自动 `tool_called` | 现有自动 `tool_called` 会把失败时刻的录制行为固化为 golden；评分方向必须由人或确认过的标准定义 |
| D5 | 评分从「单标量均值」升级为**逐任务分数向量 + Pareto**：保留均值作展示，门禁比较逐任务向量；可选成本 / 延迟 / 工具调用次数目标 | 避免均值比较掩盖单任务退化；与 GEPA 的 Pareto 前沿天然对齐 |
| D6 | 用例三分：**target**（问题）/ **regression**（守旧）/ **holdout**（不参与演化，只用于门禁与最终确认）；门禁 = target 提升且 regression/holdout 无任务级回归（容差 ε） | 只优化问题用例会破坏以前正常的行为；holdout 防过拟合 / Goodhart |
| D7 | **GEPA 演化层**独立于单次评测：候选池、generation、谱系（parents）、小批量评估、反思变异/合并、Pareto 前沿、预算与早停、可取消、可恢复 | 现有提案是「人手写的单候选 vs 基线单点比较」，没有候选生成与多代搜索 |
| D8 | **根因隔离适应度**：任务标 `rootCause: skill \| prompt \| mcp \| mixed \| unactionable`；MCP 根因任务不计入可编辑候选的 Pareto/适应度，单独汇总为建议 | 任何 skill/prompt 候选都修不好 MCP 根因任务，留在适应度里会持续拖分、干扰前沿 |
| D9 | **MCP 建议独立实体 `EvalAdvice`**：分层（scenario / server / tool / permission）、类别、证据、建议（可含 configPatch）、状态；不进入 `EvalRun` / `gatePassed` | 与候选体系解耦；保留人工采纳与审计；混合归因允许同一问题同时产出建议与候选 |
| D10 | 长耗时流程改为**异步作业**（分析、演化）：`POST` 返回 job，`GET` 轮询/SSE 进度，`POST .../cancel` 取消；单次 suite 运行保持同步兼容 | 现有 REST 同步串行，多代演化会长时间占住请求且无法取消 |
| D11 | 保留**人工最终确认**：skill/prompt 经门禁 + 人工批准后落盘，记录 `previousContent` 可回滚；MCP 建议人工审阅，安全子集可一键采纳，连接/凭证类只给建议 | 与 M5「提案 → 人工审批晋升」一致；`systemPrompt` 影响整个场景，需会话刷新与回滚记录 |
| D12 | `systemPrompt` 候选必须在**原位替换**并参与基线对比；晋升后调用 `refreshScenarioSessions` | 现有 `buildPromptAppend` 只把候选追加到末尾并跳过同名片段；场景 `systemPrompt` 在会话创建时被闭包捕获（[sdk.ts:2117](../packages/runtime/src/kernel/sdk.ts)），不刷新不生效 |
| D13 | **重跑链路的 MCP 回放 = 当时会话录制的 MCP 内容**（工具调用参数 + 返回文本 + isError），**回放前由人工选择**纳入哪些条目（默认全选已录制段内条目）；提供 **MCP mock** 开关：开启后先运行基线，捕获基线中 MCP 工具调用的返回信息（`tool / args / result / isError`）形成基线夹具集，所有候选重跑均以基线 MCP 返回作为回放返回；同一轮比较中基线与候选必须使用同一夹具集 | 重跑必须带真实业务返回才能还原链路；人工选择避免错误/无关的录制内容进入夹具；MCP mock 保证基线/候选看到完全一致的业务返回值，分数差异只来自候选修改，且避免重复调用真实 MCP |
| D14 | **不扩展对外 server · API 契约**：不新增对外的 REST/OpenAI 兼容接口；分析、演化、回放选择、建议等只在平台端（runtime 内部服务 + `/evals` 平台页面）实现，平台页面交互走单独标注的**平台端内部路由**（`/api/evals/*`，不作为对外 API 文档化） | 控制对外接口面与兼容成本；平台端内部能力可独立迭代 |

---

## 6. 数据模型改动（protocol）

### 6.1 候选与目标槽位

```ts
export const EvalCandidateKindSchema = z.enum(["skill", "prompt"]); // 不变
export const EvalCandidateTargetSchema = z.enum([
  "scenario_skill",          // $AGENT_HOME/scenarios/<id>/skills/<name>/SKILL.md
  "scenario_prompt",         // $AGENT_HOME/scenarios/<id>/prompts/<name>.md
  "scenario_system_prompt",  // scenario.systemPrompt（整段替换，name 可省略）
  "global_skill",            // $AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md
  "global_prompt",           // $AGENT_HOME/agent/prompts/<name>.md
]);
export const EvalCandidateSchema = z.object({
  kind: EvalCandidateKindSchema,
  /** 缺省按「任务集是否绑定场景 + kind」推导（兼容 M5 数据） */
  target: EvalCandidateTargetSchema.optional(),
  name: EvalCandidateNameSchema.optional(), // scenario_system_prompt 可省略
  content: z.string().min(1).max(100_000),
});
```

`EvalProposal` 同步增加 `target`、`origin?: { analysisId?, evolutionRunId?, candidateId? }`；`EvalRun` 增加 `candidate.target`、`evolutionRunId?`、`candidateId?`。

### 6.2 任务（多轮片段 / 用例来源 / 划分 / 根因）

```ts
export const EvalContextMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
});
export const EvalTaskSchema = z.object({
  id, name?, prompt, skill?, files?, mcpReplay?, checks, timeoutMs?, // 原有
  /** 多轮片段的前序上下文（目标轮次仍是 prompt）；用于重放带上下文的任务 */
  context: z.array(EvalContextMessageSchema).max(200).optional(),
  /** 来源与会话证据（导入/分析产生） */
  source: z.object({
    sessionId: z.string(),
    entryIds: z.array(z.string()).optional(),
    turnRange: z.object({ from: z.number().int(), to: z.number().int() }).optional(),
    timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
    importedAt: z.number(),
    analysisId: z.string().optional(),
  }).optional(),
  /** 用例划分：target 参与演化；regression 守旧；holdout 只用于门禁/确认 */
  split: z.enum(["target", "regression", "holdout"]).optional(),
  /** 根因分类（分析产生或人工标注） */
  rootCause: z.enum(["skill", "prompt", "mcp", "mixed", "unactionable"]).optional(),
  /** 期望检查项的来源与确认状态 */
  expectations: z.array(z.object({
    check: EvalCheckSchema,
    source: z.enum(["user", "analysis", "import"]),
    confirmed: z.boolean(),
    confirmedAt: z.number().optional(),
  })).optional(),
  /** MCP 回放选择（回放前人工确认）：当时会话录制 / 基线 mock */
  mcpReplaySelection: z.object({
    mode: z.enum(["recorded", "baseline_mock"]), // recorded = 回放当时录制的 MCP 内容；baseline_mock = 使用基线 MCP 返回
    includeCallIds: z.array(z.string()).optional(), // 未给出 = 全部录制条目；人工可勾选纳入回放的调用/结果
    confirmed: z.boolean(),
    confirmedAt: z.number().optional(),
  }).optional(),
});
```

检查项扩展（可选，人工确认后启用）：

```ts
// EvalCheckSchema 追加分支（现有 5 种确定性检查不变）
z.object({
  type: z.literal("rubric"),       // LLM 评审（rubric）
  criteria: z.string().min(1).max(4000),
  minScore: z.number().min(0).max(1).optional(), // 默认 1
  judgeModel: z.string().optional(),
  samples: z.number().int().min(1).max(5).optional(), // 默认 1，降方差
})
// 结果中增加 rationale / judgeScore，供反思使用
```

### 6.3 运行结果与反馈

```ts
export const EvalTaskResultSchema = z.object({
  taskId, taskName?, score, passed, checks, finalText?, toolCalls?, error?, durationMs?, // 原有
  rootCause: EvalTaskRootCauseSchema.optional(),
  /** 逐任务分数向量明细（供 Pareto / 对比展示） */
  vector: z.record(z.string(), z.number()).optional(),
  /** 离线回放质量：精确/无参/兜底/未命中次数，失配高则分数不可信 */
  replay: z.object({
    calls: z.number(), exact: z.number(), noArgs: z.number(),
    fallback: z.number(), misses: z.number(),
  }).optional(),
  /** 供分析/反思的完整轨迹引用（落盘 artifacts，而不是截断在结果里） */
  traceRef: z.string().optional(),
});
```

运行结果不再只存截断文本：完整轨迹（消息块、工具调用参数/结果、grader detail）写入 `$AGENT_HOME/evals/artifacts/<runId>/<taskId>.json`（或复用 `$AGENT_HOME/artifacts/<sha256>`），`EvalRun` 保存引用；`EvalRun` 增加 `scoreVector`（按任务）、`editableScore`（排除 MCP 根因任务）与 `blockedByMcp[]` 汇总。

`EvalRun` 同时记录 MCP 回放来源与基线捕获：

```ts
// EvalRun 追加字段
mcpReplaySource: z.enum(["none", "session_recorded", "baseline"]), // 本次运行使用的回放来源
fixtureSetId: z.string().optional(),        // 使用的夹具集 id
capturedMcpReplay: z.array(EvalMcpReplaySchema).optional(), // 基线运行捕获到的 MCP 调用与返回（供 MCP mock）
```

### 6.4 新实体：诊断 / 演化 / 建议

```ts
export const EvalDiagnosisSchema = z.object({
  id: z.string(),                 // diag_<12hex>
  scenarioId: z.string(),
  source: z.object({
    sessionId: z.string(),
    turnRange: z.object({ from: z.number().int(), to: z.number().int() }).optional(),
    timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
    entryIds: z.array(z.string()).optional(),
    problemNote: z.string().max(4000).optional(),
  }),
  model: z.string().optional(),   // 分析所用模型
  summary: z.string(),
  findings: z.array(z.object({
    id: z.string(),
    turnIndex: z.number().int(),
    category: z.enum(["skill", "prompt", "mcp", "mixed", "unactionable"]),
    rootCause: z.string(),        // 人类可读归因
    evidence: z.array(z.object({ entryId: z.string().optional(), excerpt: z.string().max(2000) })),
    confidence: z.number().min(0).max(1),
    suggestion: z.string().optional(),
  })),
  taskDrafts: z.array(EvalTaskSchema).optional(), // 待人工确认期望的用例草稿
  adviceIds: z.array(z.string()).optional(),
  createdAt: z.number(),
});

export const EvolutionRunSchema = z.object({
  id: z.string(),                 // evo_<12hex>
  scenarioId: z.string(),
  suiteId: z.string(),
  analysisId: z.string().optional(),
  /** 是否开启 MCP mock：开启时先跑基线，捕获基线 MCP 返回作为所有候选的回放返回 */
  mcpMock: z.boolean(),
  baselineRunId: z.string().optional(), // MCP mock 时基线运行 id（捕获来源）
  fixtureSetId: z.string().optional(),  // 本轮评估使用的 MCP 夹具集
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  objective: z.object({
    metrics: z.array(z.string()), // 默认 ["task_score"]；可选 "latency_ms" | "tool_calls" | "cost"
    epsilon: z.number(),          // 回归容差，默认 0.02
  }),
  budget: z.object({
    maxGenerations: z.number().int(), maxEvalRuns: z.number().int(),
    maxJudgeCalls: z.number().int().optional(), wallClockMs: z.number().int().optional(),
  }),
  generation: z.number().int(),
  candidates: z.array(z.object({
    id: z.string(), parents: z.array(z.string()), generation: z.number().int(),
    origin: z.enum(["seed", "analysis", "reflection", "merge"]),
    kind: z.enum(["skill", "prompt"]), target: EvalCandidateTargetSchema,
    name: z.string().optional(), content: z.string(), rationale: z.string().optional(),
    perTask: z.record(z.string(), z.number()), // taskId → score
    feasible: z.boolean(), error: z.string().optional(),
    proposalId: z.string().optional(),
  })),
  frontier: z.array(z.string()),  // 非支配候选 id
  bestCandidateId: z.string().optional(),
  cost: z.object({ evalRuns: z.number().int(), judgeCalls: z.number().int(), tokens: z.number().int().optional() }).optional(),
  startedAt: z.number(), finishedAt: z.number().optional(), error: z.string().optional(),
});

/** MCP 回放夹具集：来源为当时会话录制（人工选择确认）或基线捕获（MCP mock） */
export const McpFixtureSetSchema = z.object({
  id: z.string(),                 // fix_<12hex>
  source: z.enum(["session_recorded", "baseline"]),
  scenarioId: z.string(),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
  evolutionRunId: z.string().optional(),
  entries: z.array(EvalMcpReplaySchema), // 回放时按 tool/args 精确匹配 → 无参 → 轮转分发
  selection: z.object({
    includeCallIds: z.array(z.string()).optional(), // 人工回放前勾选纳入的 MCP 调用/结果
    confirmed: z.boolean(),
    confirmedAt: z.number().optional(),
  }),
  createdAt: z.number(),
});

export const EvalAdviceSchema = z.object({
  id: z.string(),                 // adv_<12hex>
  scenarioId: z.string(),
  source: z.object({ sessionId: z.string().optional(), entryIds: z.array(z.string()).optional(), analysisId: z.string().optional(), evolutionRunId: z.string().optional() }),
  layer: z.enum(["scenario", "server", "tool", "permission"]),
  server: z.string().optional(), tool: z.string().optional(),
  category: z.string(),           // missing_server | disabled_server | tool_not_selected | tool_description_unclear | auth_headers | timeout | permission_denied | wrong_args ...
  finding: z.string(),
  suggestion: z.string(),
  /** 仅安全子集允许一键应用：如 scenario.mcpServers 白名单、scenario.permissions */
  configPatch: z.unknown().optional(),
  evidence: z.array(z.object({ sessionId: z.string(), entryId: z.string().optional(), excerpt: z.string().max(2000) })),
  confidence: z.number().min(0).max(1).optional(),
  status: z.enum(["open", "accepted", "dismissed", "applied"]),
  createdAt: z.number(), updatedAt: z.number(),
});
```

### 6.5 存储布局

```
$AGENT_HOME/evals/
  suites/<id>.json              # 既有（EvalTask 新字段向后兼容）
  runs/<runId>.json             # 既有（新增 target / vector / replay / rootCause）
  proposals/<propId>.json       # 既有（新增 target / origin）
  sandbox/<runId>/              # 既有，运行结束即删
  analyses/<analysisId>.json    # 新增：EvalDiagnosis
  evolutions/<evoId>.json       # 新增：EvolutionRun（含候选池与前沿、mcpMock、fixtureSetId）
  fixtures/<fixtureSetId>.json  # 新增：McpFixtureSet（当时会话录制 + 人工选择，或基线捕获的 MCP 返回）
  advice/<adviceId>.json        # 新增：EvalAdvice
  artifacts/<runId>/<taskId>.json  # 新增：完整轨迹与 grader 反馈（供分析/反思）
  jobs/<jobId>.json             # 新增：异步作业状态（分析 / 演化）
```

原有目录结构、id 规则（`isSafeEvalId`）与路径校验（`isSafeRelativePath`）保持不变；新增实体沿用 12 位十六进制短 id。补充运行/演化的保留策略（如按数量或时间清理，可在 Phase 1 做成配置项）。

---

## 7. 按层改动清单

### 7.1 runtime · 评测底座

| 文件 | 改动 |
| --- | --- |
| `evals/from-session.ts` | 支持轮次范围（`fromTurn/toTurn`）与时间段（`from/to`）选区；生成带 `context` 前缀的片段任务；记录 `source` 证据；**失败导入不再默认自动 `tool_called`**（改为显式选项 `autoChecks: "recorded_tools" \| "none"`）；支持人工提供的期望检查项 |
| `evals/grader.ts` | 保留 5 种确定性检查；新增 `rubric` 检查（LLM judge，可选、多次采样）；失败 detail 产出结构化反馈而不是 120 字符截断；输出逐任务分数向量；计算 `replay` 统计 |
| `evals/replay.ts` | `McpReplaySession.call` 返回匹配方式（exact / noArgs / fallback / miss）；整个 segment 内按录制时间线保序分发（现为每任务独立）；失配计入 `replay` 统计；从 `McpFixtureSet` 加载（`session_recorded` 或 `baseline`） |
| `evals/fixtures.ts`（新） | MCP 回放夹具管理：从所选会话片段提取「当时的 MCP 内容」（工具调用参数 + 返回文本 + isError），生成可**人工勾选**的回放清单（回放前确认）；基线运行结束后从 `capturedMcpReplay` 生成 `source: "baseline"` 的夹具集（MCP mock）；记录来源、选择与确认状态 |
| `evals/center.ts` | 拆分职责：`EvalCenter` 保留任务集/运行/评分/生命周期；提案状态机与晋升路径抽到独立模块（如 `evals/proposals.ts` + `evals/promote.ts`），按 `target` 路由晋升；`buildPromptAppend` 支持槽位原位替换（`scenario_system_prompt` 替换原 `systemPrompt` 位置；`scenario_prompt` 替代同名片段）；`runEval` 支持 `target`、per-task 向量、保存完整轨迹 artifact、写入 `rootCause`、按夹具集回放 MCP 并记录 `mcpReplaySource / fixtureSetId / capturedMcpReplay` |
| `evals/promote.ts`（新） | 按 `target` 落盘：场景技能（`writeSkill` + 白名单追加 + `refreshScenarioSessions`）；场景提示词片段（`writePrompt`，热生效）；场景 `systemPrompt`（`ScenarioStore.update` + `refreshScenarioSessions`）；全局目标保持 M5 行为；记录 `previousContent` 用于回滚 |
| `evals/analyze.ts`（新） | 会话片段 → `EvalDiagnosis`：读取会话 JSONL 的 `SessionEntryView`（含非 MCP 工具调用/结果），调用 LLM 结构化输出；根因分类（skill/prompt/mcp/mixed/unactionable）、证据 entry 引用、期望草稿、任务草稿、MCP 建议草稿；分析模型独立配置 |
| `evals/evolution.ts`（新） | GEPA 演化引擎：候选池初始化（基线 / 分析草稿）、小批量评估（按 target 用例抽样）、反思变异/合并（读取 `artifacts` 轨迹 + grader 反馈）、Pareto 非支配前沿维护、预算与早停、取消、checkpoint 恢复；MCP 根因任务排除出适应度；**开启 `mcpMock` 时先运行基线并从其 `capturedMcpReplay` 生成基线夹具集，所有候选统一使用该夹具集回放 MCP，校验基线与候选 `fixtureSetId` 一致** |
| `evals/jobs.ts`（新） | 异步作业：`queued/running/completed/failed/cancelled`，进度事件，取消，进程重启后恢复/标记中断（与 ADR-006 限制「同步串行」对应） |
| `evals/advice.ts`（新） | `EvalAdvice` CRUD、状态流转（open → accepted/dismissed/applied）、安全子集 `apply`（仅 `scenario.mcpServers` / `scenario.permissions`），连接/凭证类只读建议 |
| `evals/store.ts` | 新增 `analysesDir / evolutionsDir / adviceDir / artifactsDir / jobsDir` 读写；保留策略；`listRuns` 轻量化（可按需加载轨迹） |
| `kernel/sdk.ts` `runIsolated` | 输入增加 `context`（前序轮次）与 `target`（由调用方传入已组装好的 `promptAppend` 即可，核心是 `buildPromptAppend` 槽位替换）；返回 `replayStats`；MCP 回放由夹具集驱动（`McpReplaySession`）；返回的 `toolCalls`（含 `name/args/content/isError`）直接用于基线运行捕获 MCP 返回；行为不变：沙箱隔离、自动放行、不连 MCP、超时 abort |
| `runtime.ts` / `types.ts` / `index.ts` | 平台内部服务增加：分析、演化作业、建议、任务期望确认、MCP 回放选择与 MCP mock、选区导入等方法（仅平台端内部使用，不扩展对外 server · API）；`Runtime` 装配新模块（注入分析/反思模型配置、`refreshScenarioSessions` 等）；导出新类型 |

### 7.2 server · 平台端内部路由（仅交互相关，供 `/evals` 平台页面使用，不属于对外 API 契约）

对外 `/v1/*`（OpenAI 兼容）与既有公开契约保持不变；平台端只暴露**交互相关**的内部路由（在 `packages/server/src/app.ts` 的「平台端内部路由（evals v2）」区块标注），其余非交互能力（夹具集列表/捕获、建议创建、异步作业等）只保留在 runtime 内部服务中，不暴露 HTTP 路由：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| PATCH | `/api/evals/suites/:id/tasks/:taskId/expectations` | 确认/替换任务期望（`{ checks? }` → `EvalSuite`） |
| POST | `/api/evals/suites/:id/tasks/:taskId/replay-selection` | 人工选择当时录制的 MCP 回放内容（`{ includeCallIds? }` → `McpFixtureSet`） |
| GET | `/api/evals/advice?scenarioId=` | MCP 建议列表（建议面板展示） |
| PATCH | `/api/evals/advice/:id` | 采纳 / 忽略（`{ status: accepted \| dismissed \| open }`） |
| POST | `/api/evals/advice/:id/apply` | 应用安全子集（场景 `mcpServers` / `permissions`） |
| POST | `/api/evals/analyses` | 触发链路分析（`CreateEvalDiagnosisInput` → `EvalDiagnosis`，Phase 2） |
| GET | `/api/evals/analyses` | 诊断列表（Phase 2） |
| GET | `/api/evals/analyses/:id` | 诊断详情（Phase 2） |
| POST | `/api/evals/analyses/:id/suites` | 用诊断的任务草稿创建场景任务集（Phase 2） |
| POST | `/api/evals/analyses/:id/candidates` | 单候选反思生成并评测、物化 proposal 草稿（Phase 2） |
| POST | `/api/evals/evolutions` | 启动 GEPA 演化异步作业（`CreateEvolutionRunInput` → `{ job, evolution }`，Phase 3） |
| GET | `/api/evals/evolutions` | 演化运行列表（Phase 3） |
| GET | `/api/evals/evolutions/:id` | 演化运行详情（候选池/前沿/成本，Phase 3） |
| POST | `/api/evals/evolutions/:id/cancel` | 取消演化（Phase 3） |
| POST | `/api/evals/evolutions/:id/resume` | 从持久化检查点恢复演化（Phase 3） |
| POST | `/api/evals/evolutions/:id/candidates/:candidateId/proposal` | 将可行演化候选物化为 proposal 草稿（Phase 3） |

既有 `/api/evals/suites`、`/runs`、`/proposals` 请求 schema 仅增加交互可用的可选字段（`turnRange` / `timeRange` / `autoChecks` / `split` / `target` / `mcpMock`），向后兼容旧客户端；鉴权沿用 `AGENT_TOKEN` 中间件与既有错误码。MCP mock 的基线捕获在 `runEval({ mcpMock })` / `evaluateProposal({ mcpMock })` 内部自动完成，不需要单独路由。

### 7.3 web · `/evals` 页面

| 区域 | 改动 |
| --- | --- |
| 会话选区与导入 | 现有导入表单升级：场景 → 会话 → 轮次选择（多选/范围）/ 时间段 → 问题描述 → 「开始分析」；保留简单导入（整段任务集） |
| MCP 回放选择 & MCP mock | `eval-mcp-replay-picker`：重跑前展示所选片段**当时录制的 MCP 调用与返回**，支持逐条勾选纳入回放（默认全选）、查看返回内容摘要、确认后生成夹具集（`McpFixtureSet`）；提供「MCP mock」开关（开启后先跑基线，展示从基线捕获的 MCP 返回并作为回放返回）；演化运行与候选评估中显示夹具来源（当时录制 / 基线）与确认状态 |
| 诊断卡片 | `eval-diagnosis-card`：摘要、findings（分类徽标 skill/prompt/mcp/unactionable、证据条目、confidence）、用任务草稿创建任务集、选择绑定任务集并生成单候选评测、关联建议（Phase 2 已实现） |
| 任务期望确认 | 任务草稿编辑检查项并确认（未确认不能进入演化）；`split`（target / regression / holdout）标记 |
| 演化运行 | `eval-evolution-card`：状态、代数、预算/成本、候选列表、Pareto 前沿、逐任务分数矩阵、谱系展示、取消/恢复、物化提案（Phase 3 已实现） |
| MCP 建议 | `eval-advice-card`：层/服务器/工具、finding、建议、证据、状态操作（采纳/忽略；安全项显示「一键应用」）、跳转 MCP/场景配置 |
| 运行卡片扩展 | 根因徽标、逐任务分数向量、回放失配统计、综合得分拆成「可编辑任务」与「MCP 待处理」 |
| 提案卡片扩展 | 目标槽位标签（场景技能 / 场景提示词片段 / 场景 `systemPrompt` / 全局）、来源演化运行与候选、diff 展示、平均分 + 向量对比 |
| 会话页 / 回放页 | 提供「分析所选对话片段」入口（深链到 `/evals` 并预填选区） |
| 轮询 | 演化/分析作业沿用 2.5s 静默刷新或 SSE 进度事件 |

### 7.4 文档

- `docs/design.md`：版本记录 v0.25；§2 R-12 关键点扩写；§6.10 / §9.7 补充新流程；§8 存储树增加 `analyses/ evolutions/ advice/ artifacts/ jobs/`；§11 增加 M6 里程碑（见 §12）。
- `README.md` 路线图：拆分未勾选项（见 §12）。
- 实现完成后新增 `docs/adr-022-eval-rsi-v2.md`（按 ADR-006 / ADR-013 的「实现说明与验收」体例）。

---

## 8. 新端到端流程

1. **选区与标注**：用户在场景会话中选中多轮（如第 3–7 轮）或时间段，补充问题描述（可选）。
2. **链路分析**：读取会话 JSONL 的 `SessionEntryView`（助手文本、`tool_call` / `tool_result` 块、元数据），LLM 输出结构化 `EvalDiagnosis`：问题轮次/步骤、根因分类、证据、期望草稿、候选方向 / MCP 建议草稿。
   - 根因为 `mcp` 的发现只生成 `EvalAdvice` 草稿；`unactionable` 只出诊断说明。
3. **用例构建与 MCP 回放准备**：
   - target：问题片段（带 `context` 前缀 + 目标轮次 `prompt`）；
   - MCP 回放：默认回放**当时会话录制的 MCP 内容**（`tool / args / result / isError`），**回放前由人工选择**纳入回放的条目（默认全选，可逐条排除/确认），确认后生成 `McpFixtureSet(source: "session_recorded")`；
   - **MCP mock**（可选开关）：开启后先以当前生效版本运行基线，捕获基线中 MCP 工具调用的返回信息（`capturedMcpReplay`）生成 `McpFixtureSet(source: "baseline")`，后续候选重跑一律使用基线 MCP 返回作为回放返回；
   - regression：该场景/任务集中已通过的用例（人工挑选或自动取历史通过任务）；
   - holdout：不参与演化、只用于门禁与最终确认的样例；
   - 期望检查项经人工确认后生效；`rootCause` 写入任务。
4. **候选生成与 GEPA 演化**（仅 skill / prompt）：
   - 种子候选来自诊断建议（可多个：不同槽位/不同改法）；
   - 若开启 MCP mock：先跑基线并完成基线夹具捕获（失败则报错，不进入演化）；
   - 每代：从 Pareto 前沿/候选中选父代 → 把父代内容、逐任务失败反馈与轨迹摘要喂给反思模型 → 生成变异或合并候选（同一槽位优先；允许跨槽位？见 §15 待确认）→ 在 target 小批量上评估 → 更新逐任务分数向量与前沿 → 预算/早停判断；
   - 所有评估走现有隔离沙箱 + MCP 回放（夹具来源为当时录制或基线 mock）；同一轮比较中基线与候选使用同一夹具集（`fixtureSetId` 一致），不触碰真实 MCP；记录 `replay` 失配统计；
   - 整个循环作为异步作业，可取消、可恢复。
5. **综合得分与门禁**：
   - 可编辑任务综合得分（逐任务向量 + 均值展示）；MCP 根因任务不计入门禁比较，单列「MCP 待处理」；
   - 候选可行（feasible）= 在 regression/holdout 上无任务级回归（`score >= baseline - ε`）且 target 有提升（或达到套件阈值）；前沿按多目标非支配排序；
   - 将选定候选物化为 `EvalProposal` 草稿（`target`、`content`、`origin`）；`candidateContent` 仍用于审批一致性核对。
6. **人工最终确认与落地**：
   - 批准：`approveProposal` 按 `target` 路由落盘：
     - 场景技能：写场景技能目录；有限白名单自动追加；`refreshScenarioSessions`；
     - 场景提示词片段：写 `prompts/<name>.md`（下一轮 agent loop 自动生效）；
     - 场景 `systemPrompt`：`ScenarioStore.update({ systemPrompt })` + `refreshScenarioSessions`（空闲场景会话重建）；
     - 全局目标保持 M5 行为；
     - 记录 `previousContent`、`promotedPath`、`promotedAt`，支持回滚。
   - MCP 建议：人工审阅 `EvalAdvice`；安全子集（场景 `mcpServers` 白名单、`permissions`）可一键应用，连接/认证/命令类仅展示建议（由人在 MCP 配置页手工修改）；采纳后由新的真实会话产生新轨迹，再导入/分析验证。
7. **验证追踪**：后续新会话的轨迹可再次导入选区分析；对比采纳前后的诊断结果与得分。

---

## 9. 安全与治理

- **人工最终确认不变**：skill / prompt 落盘前必须经过门禁 + 批准；批准时回查评测记录与提案内容一致（沿用现有 `approveProposal` 校验）。
- **MCP 不自动改**：连接/凭证/命令类配置只出建议；安全子集应用也需显式调用并记录状态。
- **隔离边界不变**：评测沙箱仍在 `$AGENT_HOME/evals/sandbox/<runId>/`，自动放行工具、不连 MCP、不加载记忆；路径校验（`isSafeRelativePath` / `isSafeEvalId`）沿用；新增实体 id 同规则。
- **防过拟合 / Goodhart**：holdout 不参与演化；期望检查项需人工确认；rubric 检查需人工确认且多次采样；指标改进阈值 ε 大于测得的噪声。
- **可审计**：演化候选保留谱系（parents/generation/反思模型）、逐任务分数、淘汰原因；提案关联 `origin`；MCP 建议保留证据与会话条目。
- **回滚**：`previousContent` 记录生效前内容（含场景 `systemPrompt`）；可后续提供回滚接口（本期记录，接口可选）。

---

## 10. 测试与验收

### 10.1 单元测试

- **protocol**：新 schema（`target`、`context`、`split`、`expectations`、`rubric`、`EvalDiagnosis`、`EvolutionRun`、`EvalAdvice`）往返与非法输入；旧数据（无 `target`）反序列化与缺省推导。
- **runtime / evals**：
  - 选区切片（轮次范围、时间段）→ 多轮 `context` 任务；
  - 失败导入不自动生成 `tool_called`；期望确认流程；
  - `buildPromptAppend` 槽位替换（`systemPrompt` 原位、片段同名替换、顺序与基线/候选可比）；
  - 逐任务分数向量与 Pareto 非支配/回归门禁（ε）；
  - 回放失配统计；
  - 回放夹具人工选择（当时录制内容的勾选/排除、`includeCallIds`、确认状态）与 `McpFixtureSet` 读写；
  - **MCP mock**：基线运行捕获 `capturedMcpReplay` → 生成基线夹具集 → 候选重跑使用基线 MCP 返回；基线与候选 `fixtureSetId` 一致性校验；基线捕获失败时不进入演化；
  - `approveProposal` 各 `target` 落盘路径（含场景 `systemPrompt` 触发 `refreshScenarioSessions`、`previousContent`）；
  - `EvalAdvice` 状态流转与安全子集应用（mock `ScenarioStore`）；
  - GEPA 引擎（fake kernel + fake 反思模型）：前沿维护、预算早停、取消、断点恢复、MCP 根因任务不计入适应度；
  - 异步作业状态机。
- **web**：诊断/演化/建议渲染纯函数或组件测试。

### 10.2 e2e 冒烟（`e2e/smoke.mjs` + mock LLM）

- 选区导入多轮片段任务（带上下文）→ 分析（mock 分析器）产出诊断与 MCP 建议；
- 演化运行（mock 反思模型）产出候选、前沿、逐任务向量；物化提案 → 批准 → 检查场景技能/提示词片段/`systemPrompt` 各自落盘并生效（`systemPrompt` 后既有场景会话重建并收到新规则）；
- MCP 建议：不在评测门禁中、不自动改配置；安全子集 apply 后场景 `mcpServers` 变化；连接类建议只读；
- 回归守卫：只修 target 但破坏 regression 的候选被判不可行；
- MCP 回放：选区后人工勾选当时会话录制的 MCP 内容 → 重跑回放命中并记录失配统计；开启 MCP mock → 先跑基线捕获 MCP 返回 → 候选使用基线 MCP 返回回放；
- 失败导入默认不生成录制工具 `tool_called` 检查；
- 既有 M5 / ADR-013 用例全部保持通过（向后兼容）。

### 10.3 质量校准（Phase 2 出口）

在真实会话小样本上记录：

- 链路分析根因分类准确率（人工抽检）；
- 期望/检查项人工确认率与后续被推翻率；
- 回放失配率（`fallback + misses / calls`）与高分失配任务占比；
- 同候选多次评估的得分方差（用于设定 ε）；
- 单次演化成本（评测次数、token、墙钟）与预算默认值校准。

---

## 11. 分期实施

| 阶段 | 内容 | 出口标准 |
| --- | --- | --- |
| **Phase 1 · 评测底座 v2** | 候选 `target` 槽位（含 `scenario_system_prompt` 原位替换与晋升刷新）；多轮选区任务（`context`/`source`/`split`）；期望确认（失败用例不盲加检查）；逐任务分数向量 + Pareto 门禁；完整轨迹 artifact 与回放统计；MCP 回放夹具人工选择（当时录制）与 MCP mock（基线捕获）；异步作业基础；`EvalAdvice` 存储/平台端管理/安全子集应用；运行保留策略 | 既有单测/e2e 全绿；新单测覆盖槽位、选区、向量门禁、MCP 回放/mock、建议；`/evals` 可展示新字段 |
| **Phase 2 · 链路分析 + 单轮候选闭环**（已实现，见 §18） | `analyze.ts` 结构化诊断；任务草稿与期望确认 UI；MCP 建议生成；单候选反思生成（非循环）在 target + regression + holdout 上评估 → 物化 proposal 草稿 → 人工确认 | mock 分析器/反思器 e2e 通过；校准指标可采集；未上自动循环 |
| **Phase 3 · GEPA 演化**（已实现，见 §19） | 候选池、generation、谱系、小批量评估、变异/合并、Pareto 前沿、预算/早停/取消/恢复；演化 UI（分数矩阵、前沿、成本）；物化 → 审批 → 晋升全链路 | 演化 e2e（mock）通过；预算硬上限生效；候选谱系可审计；现有审批/回滚记录完整 |

---

## 12. 路线图与文档更新建议

现状：路线图已有 R-12（M5+）与 README 未勾选项「轨迹挖掘自动生成提案、LLM 评审等演进项」，但缺少 GEPA/Pareto、多轮选区、MCP 建议、`systemPrompt` 槽位等具体表述。建议同步更新：

- `docs/design.md` §2 R-12 关键点扩写为：
  「会话片段选区与链路分析 → skill/prompt 候选（直接更新）与 MCP 调整建议（人工应用）→ 重跑与 Pareto 综合得分 → GEPA 演化 → 人工确认晋升 | M6（M5+）」
- `docs/design.md` §11 增加 M6 里程碑（按本报告 §11 的 Phase 1–3 拆分或合并为 M6 一条，验收以「选区分析 → 演化 → 人工确认落盘」端到端通过为准）。
- `README.md` 路线图将未勾选项拆为：
  - `- [ ] M6 评测底座 v2（多轮片段任务 / 期望确认 / 逐任务 Pareto / 异步作业）`
  - `- [ ] 链路分析与候选生成（skill / prompt 可更新，MCP 仅建议）`
  - `- [ ] GEPA 演化循环（候选池 / Pareto 前沿 / 预算）与人工确认晋升`
- 实现完成后补 `docs/adr-022-eval-rsi-v2.md`；`docs/design.md` 版本记录推进到 v0.25，§6.10 / §9.7 / §8 存储树同步。

---

## 13. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 失败轨迹被当成 golden（自动 `tool_called`） | 候选被引导去复现错误行为 | 失败导入不自动加录制工具检查；期望检查项人工确认（D4） |
| 只优化问题用例导致回归 | 修好一处、坏掉一片 | target / regression / holdout 三分；无回归门禁 + ε；Pareto 向量比较（D6） |
| MCP 根因任务污染适应度 | 演化被无法改善的用例拖累，前沿失真 | `rootCause` 隔离，MCP 任务不计入可编辑适应度（D8） |
| MCP 建议无法离线验证 | 采纳后效果未知 | 建议只作建议、不自动改连接/凭证；安全子集人工一键应用；采纳后靠新会话再验证 |
| 回放启发式失真 | 候选改了工具参数时拿到不匹配的录制结果，分数虚高/虚低 | 返回匹配方式并统计失配率；失配高的任务在门禁/展示中标注，必要时重建夹具 |
| 回放内容缺失/错误或候选与基线 MCP 环境不一致 | 重跑脱离真实链路，分数不可比 | 重跑前必须带上当时录制的 MCP 内容并由人工确认选择；开启 MCP mock 时统一采用基线捕获的 MCP 返回作为回放返回，并校验基线与候选 `fixtureSetId` 一致；基线捕获失败不进入演化 |
| LLM 随机性与 rubric 偏差 | 得分方差大、优化噪声 | 固定温度/多次采样；ε 大于测得方差；rubric 需人工确认 + holdout；分析/反思模型独立配置 |
| 过拟合评测集（Goodhart） | 演化出只对用例/检查有效的文本 | holdout 不参与演化；确定性检查为主；人工最终确认；防止关键词堆砌（rubric 多维度） |
| 成本与耗时失控 | 多代 × 用例 × 模型调用昂贵 | 显式预算（代数/评测次数/token/墙钟）、早停、结果缓存、异步作业可取消 |
| 递归自确认（分析与反思同源偏差） | 诊断/候选带系统偏差 | 分析与反思模型可独立配置；证据必须引用会话条目；人工抽检与校准指标 |
| `systemPrompt` 影响面大 | 改坏整个场景所有会话 | 原位替换评测、门禁 + 人工确认、记录 `previousContent`、晋升后 `refreshScenarioSessions` |
| 同步请求阻塞 / 崩溃丢进度 | 长演化不可用、进度丢失 | 异步作业 + 状态落盘 + 取消/恢复；单次运行保留同步兼容 |
| 运行记录无限增长 | 磁盘与列表性能 | Phase 1 增加保留/清理策略与轻量列表 |

---

## 14. 非目标（本期不做）

- 不自动应用 skill / prompt 修改（必须人工最终确认）。
- 不自动修改 MCP 连接、认证、命令等配置；不连接真实 MCP 做在线评测。
- 不把 LLM judge 作为唯一门禁；holdout 不参与演化。
- 不支持多文件技能包/脚本资产的候选（候选仍为 `SKILL.md` 文本，后续可扩展为目录 diff）。
- 不做跨场景/全局任务集与场景任务集之间的迁移晋升（沿用 ADR-013 限制）。
- 不实现多用户/权限体系；沿用本机单用户与 `AGENT_TOKEN`。

---

## 15. 待确认事项

1. **prompt 默认目标**：建议场景提示词片段为默认、`systemPrompt` 作为显式槽位；是否同意？
2. **MCP 安全子集一键应用**：是否允许对 `scenario.mcpServers` 白名单与 `scenario.permissions` 一键应用？连接/凭证类仅建议。
3. **分析与反思模型**：独立配置一个优化模型，还是默认复用场景模型（可覆盖）？——Phase 2 默认复用 `resolveModel(scenario)`（场景模型→运行时默认），并通过 `EvalCenterOptions.resolveAnalysisModel` 预留覆盖入口，设置页尚未独立配置。
4. **rubric / LLM judge 检查**：是否在 Phase 2 引入（仅人工确认后启用）？——Phase 2 未引入，继续以确定性检查为准。
5. **预算与保留策略默认值**：最大代数、最大评测次数、运行保留条数/天数。
6. **多文件技能**：是否纳入本期候选表示，还是先只支持 `SKILL.md`？
7. **MCP mock 细节**：默认是否关闭（按需开启）？基线捕获的 MCP 返回默认来自当时录制的回放夹具（沙箱不连真实 MCP），是否需要额外支持连接真实 MCP 的基线运行？

---

## 16. 结论

- 本改动是现有路线图 R-12（M5+）与 README 未勾选项的具体化，不改变 M5 已有承诺；M6 为在其上新增的里程碑。
- 保留现有隔离评测、确定性检查与人工审批晋升为底座，向上新增「选区 → 链路分析 → 候选 → Pareto 重跑 → GEPA 演化 → 人工确认」层，并将 MCP 拆为独立的建议体系、从演化适应度中隔离。
- Phase 1 的底座改动（`target` 槽位、多轮片段任务、期望确认、逐任务向量/Pareto 门禁、MCP 回放人工选择与 MCP mock、异步作业、建议实体）可以独立交付并立即改善现有评测；Phase 2 验证分析与检查可信度后再上 Phase 3 的 GEPA 循环。
- **边界**：不扩展对外 server · API；平台端页面交互通过单独标注的平台端内部路由（`/api/evals/*` 内部路由，仅 `/evals` 使用）；重跑链路必须带当时录制的 MCP 内容回放（回放前人工选择），开启 MCP mock 时以基线中的 MCP 返回作为回放返回。

---

## 17. Phase 1 实现记录（2026-12-28）

### 17.1 已实现

| 项 | 实现位置 | 说明 |
| --- | --- | --- |
| 候选 `target` 槽位 | `protocol`（`EvalCandidateTargetSchema`、`EvalCandidateSchema`、`EvalProposal`/`EvalRunCandidateRef` 增加 `target`）；`runtime/evals/center.ts`（`inferCandidateTarget` / `resolveCandidateTarget` / `buildPromptAppend` / `approveProposal`） | 支持 `scenario_skill` / `scenario_prompt` / `scenario_system_prompt` / `global_skill` / `global_prompt`；缺省按任务集绑定与 kind 推导（兼容 M5）；`scenario_system_prompt` 在 `buildPromptAppend` 原位替换，晋升写 `ScenarioStore.update` 并 `refreshScenarioSessions`，记录 `previousContent`，`promotedPath = <agentHome>/scenarios/<id>/scenario.json#systemPrompt`；内容 ≤ 8000；目标与任务集绑定/kind 不一致报 `INVALID_COMMAND` |
| 多轮选区任务 | `runtime/evals/from-session.ts`、`runtime/runtime.ts#createEvalSuiteFromSession`、`protocol`（`EvalContextMessageSchema`、`EvalTaskSourceSchema`、`EvalTaskSplitSchema`、`EvalTaskExpectationSchema`、`EvalMcpReplaySelectionSchema`） | `turnRange` / `timeRange` 选区生成带 `context` 前缀的片段任务，`source` 记录 sessionId/entryIds/范围/importedAt，`split` 标注用例划分；选区导入的 `mcpReplay` 带 `callId`；`checks` + `expectations`（user 已确认 / import 自动项未确认）；`autoChecks` 显式 `recorded_tools \| none`，`split:"target"` 默认 `none`；**无选区/无 split 的既有导入保持 ADR-013 原行为与输出形状**（向后兼容） |
| 期望确认 | `EvalCenter.confirmTaskExpectations`、`AgentService.confirmEvalTaskExpectations` | 确认导入期望或替换 `checks`（记录 `source/confirmed/confirmedAt`）；校验正则 |
| 逐任务分数向量 + Pareto 门禁 | `runtime/evals/grader.ts`（`GradedTask.vector`）、`runtime/evals/gate.ts`（`evaluateGate`、`EVAL_GATE_EPSILON = 0.02`）、`center.ts` | `EvalTaskResult.vector`、`EvalRun.scoreVector / editableScore / blockedByMcp`；门禁在**可编辑任务**（排除 `rootCause:"mcp"`）上做逐任务无回归（ε=0.02）+ 可编辑均分 ≥ `passThreshold` + 存在 `split:"target"` 时要求 target 均分严格提升；`approveProposal` 回查时复用同一门禁；存在 MCP 根因任务时审批不再被全量 `run.passed` 阻断 |
| 完整轨迹 artifact 与回放统计 | `runtime/evals/store.ts`（`artifacts/<runId>/task-<n>.json` 写入/读取/清理）、`center.ts#buildTaskResult`、`replay.ts`（`McpReplaySession.stats()`）、`kernel/sdk.ts#runIsolated`（返回 `replay`） | 结果保留截断字段并带 `traceRef`；artifact 存完整 `finalText`、`toolCalls`、`checks`、`vector`；回放统计 `{calls, exact, noArgs, fallback, misses}` 汇总到任务与运行（不改变 `call()` 既有返回形状） |
| MCP 回放夹具人工选择（当时录制） | `runtime/evals/center.ts#confirmRecordedMcpReplay`、`listFixtureSets`、`getFixtureSet`、`store.fixtures/` | 按 `callId` 勾选纳入回放的条目（未给 = 全部）；生成 `McpFixtureSet(source:"session_recorded")` 并把 `mcpReplaySelection` 写回任务；运行时按 selection 过滤夹具；未知 callId 报错 |
| MCP mock（基线捕获） | `center.ts#captureBaselineFixtures`、`captureBaselineMockFixtures`、`runEval({mcpMock})`、`evaluateProposal({mcpMock})`、`EvalRun.mcpReplaySource / mcpMock / fixtureSetIds / capturedMcpReplay` | 基线运行捕获 `mcp__*` 工具调用与返回；按任务生成 `McpFixtureSet(source:"baseline")`；候选 run 以基线捕获返回作为 `mcpReplay`，记录 `fixtureSetIds`；任务选择 `mode:"baseline_mock"` 但未开启 mcpMock 时运行失败并提示 |
| `EvalAdvice` 存储/管理/安全子集应用 | `runtime/evals/advice.ts`、`store.advice/`、`EvalCenter` 与 `AgentService` 对应方法 | CRUD、状态流转（open/accepted/dismissed/applied）、证据与 `configPatch`；`applyAdvice` 仅允许 `layer:"scenario"` 且 `configPatch` 仅含 `mcpServers` / `permissions`（校验后写 `ScenarioStore.update` + `refreshScenarioSessions`），连接/凭证/工具类仅保留为建议；已 applied 不可改、dismissed 不可应用 |
| 异步作业基础 | `runtime/evals/jobs.ts`、`store.jobs/`、`EvalCenter.runEvalAsync / evaluateProposalAsync / waitForJob / cancelJob`、`AgentService` 对应方法 | 持久化 `EvalJob`（queued/running/completed/failed/cancelled）、进度、`resultRef`、取消（标记 cancelled + AbortSignal）、失败记录、进程重启恢复（非终态标记 failed）；串行队列 |
| 运行保留策略 | `EvalStore`（`maxRuns`，默认 `DEFAULT_MAX_EVAL_RUNS = 200`；`pruneRuns` / `deleteRun`）、`RuntimeOptions.evalMaxRuns` | 保存运行后自动裁剪最旧记录并删除对应 `artifacts/<runId>/` |
| `/evals` 平台页面展示 | `web/src/pages/EvalsPage.tsx`、`web/src/i18n/zh.ts` | 导入表单支持起止轮次与「问题用例（target）」标记；任务卡片展示 split / 根因 / 上下文 / 期望状态 / 回放选择；运行卡片展示回放来源、MCP mock、MCP 待处理、可编辑得分、回放质量；任务结果展示根因与回放统计；提案表单支持目标槽位选择（systemPrompt 名称可留空），提案卡片展示目标标签与 systemPrompt 晋升说明 |
| server · 平台端内部路由（仅交互相关） | `packages/server/src/app.ts`（「平台端内部路由（evals v2）」区块）；`packages/protocol` 增加 `ConfirmEvalTaskExpectationsInputSchema`、`ConfirmRecordedMcpReplayInputSchema`；`packages/web/src/api.ts` 对应封装 | 仅暴露 `/evals` 页面交互所需的 5 条内部路由：expectations、replay-selection、advice 列表 / 状态 / 安全应用；夹具集列表与捕获、建议创建、异步作业等非交互能力只保留在 runtime 内部服务方法中，不暴露 HTTP 路由；对外 `/v1/*` 与既有公开契约不变；既有 `/api/evals/*` 仅增加可选字段（向后兼容） |

### 17.2 实现取舍与偏差

1. **按任务的夹具映射**：`EvalRun` 使用 `fixtureSetIds: Record<taskId, fixtureSetId>`（每个任务一份 `McpFixtureSet`，基线捕获也按任务生成），而不是设计稿中的单一 `fixtureSetId`，避免多任务间相同工具/参数的录制结果互相串味；Phase 3 的 `EvolutionRun` 沿用该偏差，使用 `fixtureSetIds: Record<taskId, fixtureSetId>`（见 §19）。
2. **失败导入默认不加工具检查的触发条件**：仅当使用新选区/片段导入（`turnRange` / `timeRange` / `split` / `autoChecks`）时生效（`split:"target"` 默认 `autoChecks:"none"`）；不传任何新选项的既有导入保持 ADR-013 行为（自动 `recorded_tools` 检查、无 `context`/`source`/`expectations`），以兼容既有数据、测试与 e2e。显式 `autoChecks:"recorded_tools"` 可给片段任务加回录制工具检查（对应期望标记为 `source:"import", confirmed:false`）。
3. **门禁细节**：`EVAL_GATE_EPSILON = 0.02`；`EvalRun.passed` 仍按全部任务的均值与阈值计算（保持既有语义），提案门禁与审批改用可编辑任务子集；存在 `split:"target"` 任务时要求 target 均分严格提升，否则保持「逐任务无回归 + 可编辑均分 ≥ passThreshold」。
4. **未纳入 Phase 1**：`rubric`/LLM 评审检查（待确认事项 #4）、链路分析器与 GEPA 演化（Phase 2/3，其中链路分析与单轮候选闭环已在 §18 补齐）、运行取消对底层 `runIsolated` 的强制中断（当前取消为协作式：立即标记 cancelled 并 abort signal，底层评测运行可能继续完成）。平台页面已通过平台端内部路由接入：MCP 回放人工选择器（`eval-replay-picker`）、期望确认按钮（`eval-task-confirm-expectations`）、MCP 建议面板（`eval-advice-section`，采纳/忽略/安全应用）与提案评测的 MCP mock 开关（`eval-proposal-mcp-mock`）。
5. **兼容性保持**：`McpReplaySession.call()` 返回形状不变（新增独立 `stats()`）；`EvalProposal` 新建时总会写入 `target`（由缺省推导），既有 `EvalRun` / `EvalProposal` 数据缺失 `target` 时按缺省规则推断；`EvalTaskResult` 新增字段均可选。

### 17.3 验证

- `pnpm build`、`pnpm typecheck`：通过（protocol / runtime / server / web）。
- `pnpm test`：**154 项通过**——protocol 19（新增 1 项 evals v2 schema 测试）、runtime 124（新增 `test/evals-v2.test.ts` 19 项：选区/上下文/期望、向量与 artifact、Pareto 门禁、systemPrompt 槽位、MCP 夹具选择与 mock、建议/作业/保留策略）、web 11（未改）。
- `node e2e/smoke.mjs`：**282/282 通过**（既有 M5 / ADR-013 场景 RSI 等全部保持通过；新增 5 项检查：选区导入、回放选择、期望确认、MCP mock 捕获回放、建议交互路由与安全应用，并验证非交互路由（fixtures / jobs / advice 创建）未暴露 404）。
- 新增/修改文件：
  - 新增：`packages/runtime/src/evals/gate.ts`、`packages/runtime/src/evals/jobs.ts`、`packages/runtime/src/evals/advice.ts`、`packages/runtime/test/evals-v2.test.ts`
  - 修改：`packages/protocol/src/index.ts`、`packages/protocol/test/schemas.test.ts`、`packages/runtime/src/evals/{center,store,grader,replay,from-session}.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/{runtime,types,index}.ts`、`packages/server/src/app.ts`（平台端内部路由）、`packages/web/src/api.ts`、`packages/web/src/pages/EvalsPage.tsx`、`packages/web/src/i18n/zh.ts`、`e2e/smoke.mjs`

---

## 18. Phase 2 实现记录（2026-12-28）

### 18.1 已实现

| 项 | 实现位置 | 说明 |
| --- | --- | --- |
| 诊断数据模型与 schema | `packages/protocol/src/index.ts`（`EvalDiagnosisFindingSchema`、`EvalDiagnosisSourceSchema`、`EvalDiagnosisSchema`、`CreateEvalDiagnosisInputSchema`、`CreateEvalSuiteFromDiagnosisInputSchema`、`GenerateEvalCandidateInputSchema`；`CreateEvalProposalInputSchema` 增加可选 `origin`） | `EvalDiagnosis` 含 `id`（`diag_<12hex>`）、`scenarioId`、`source`（sessionId / turnRange / timeRange / entryIds / problemNote）、`model`、`summary`、`findings`（turnIndex 1-based、category skill/prompt/mcp/mixed/unactionable、evidence、confidence、suggestion、expectation）、`taskDrafts`、`adviceIds`、`createdAt`；proposal `origin.analysisId` 记录诊断来源 |
| 链路分析器 | `packages/runtime/src/evals/analyze.ts`（`buildAnalysisSystemPrompt` / `buildAnalysisUserPrompt` / `formatTranscript` / `selectAnalysisEntryIds` / `parseAnalysisResponse`）、`packages/runtime/src/evals/center.ts#analyzeSession`、`completeModelText` | 读取会话 `SessionEntryView` 全部块（文本、`tool_call`、`tool_result`，标记 entryId 与 1-based 轮次）及场景配置/提示词片段；user prompt 带 `EVAL_ANALYSIS_REQUEST` 标记；经 `kernel.runIsolated` 以一次性隔离会话调用模型（临时沙箱位于 `evals/sandbox/analysis-<rand>`，结束后清理，不加载场景技能/实时 MCP）；响应手动校验 JSON（支持代码围栏提取），解析/校验失败报 `INVALID_COMMAND`，模型调用失败/非 completed 报 `KERNEL_ERROR`；不产生落盘诊断 |
| 诊断派生：任务草稿 / MCP 建议 / 存储 | `analyze.ts#buildDiagnosisTaskDrafts`、`center.ts#analyzeSession`、`store.ts`（`analyses/<id>.json`、`listDiagnoses` / `getDiagnosis` / `saveDiagnosis`） | 可编辑发现（skill/prompt/mixed）按 `turnIndex` 匹配选中轮次的任务草稿：`split:"target"`、来源带 `analysisId`，`expectation` 生成不区分大小写的 `contains` 检查并追加 `source:"analysis", confirmed:false` 期望；mcp 发现及带 advice 的 mixed 发现调用 `EvalAdviceManager.create` 生成建议（`source.analysisId`、证据、可选安全 `configPatch`）；unactionable 仅保留在诊断；无草稿/无建议时不写对应字段 |
| 诊断服务方法 | `packages/runtime/src/runtime.ts#analyzeEvalSession / listEvalDiagnoses / getEvalDiagnosis / createEvalSuiteFromDiagnosis / generateEvalCandidate`、`types.ts#AgentService` | `analyzeEvalSession` 校验会话存在（404）、会话绑定场景（`INVALID_COMMAND`）与场景存在；`createEvalSuiteFromDiagnosis` 用 `taskDrafts` 创建绑定诊断场景的任务集（无草稿报 `INVALID_COMMAND`）；`generateEvalCandidate` 校验任务集与诊断同场景 |
| 单候选反思闭环（非循环） | `analyze.ts`（`buildReflectionSystemPrompt` / `buildReflectionUserPrompt` / `parseReflectionResponse`）、`center.ts#generateCandidateFromDiagnosis` | 先跑一次基线获取任务失败检查项/最终回答/工具调用反馈；经隔离模型调用（`EVAL_REFLECT_REQUEST`）生成单个 `{kind,target,name,content,rationale}` 候选；`createProposal` 记录 `origin.analysisId` 物化 proposal 草稿，再走既有 `evaluateProposal`（target + regression + holdout 与门禁）；解析失败不物化提案；候选仍需人工 `approve` 才写入场景提示词/技能 |
| server · 平台端内部路由（Phase 2 新增 5 条，仅交互） | `packages/server/src/app.ts`；`packages/web/src/api.ts` 对应封装 | `POST /api/evals/analyses`、`GET /api/evals/analyses`、`GET /api/evals/analyses/:id`、`POST /api/evals/analyses/:id/suites`、`POST /api/evals/analyses/:id/candidates`；均为 `/evals` 页面交互动作；诊断存储/LLM 调用/建议创建/任务集与候选生成逻辑保留在 runtime 内部服务 |
| `/evals` 链路分析 UI | `packages/web/src/pages/EvalsPage.tsx`、`packages/web/src/i18n/zh.ts` | 导入表单新增问题描述输入与「开始链路分析」按钮（复用场景/会话/轮次范围，未填轮次时分析整个会话）；诊断区块 `eval-diagnosis-section` 展示摘要、来源、findings（分类、轮次、置信度、证据、建议、期望关键词）、任务草稿状态、关联建议数；支持「用任务草稿创建任务集」、选择同场景任务集「生成单候选并评测」；提案卡片显示来源诊断；分析产生的建议直接进入既有建议面板；期望确认复用既有任务「确认期望」按钮 |
| 测试 | `packages/runtime/test/evals-phase2.test.ts`（8 项）、`packages/protocol/test/schemas.test.ts`（新增 1 项）、`e2e/mock-llm.mjs`（`EVAL_ANALYSIS_REQUEST` / `EVAL_REFLECT_REQUEST` / `P2_EVAL_QUESTION` mock 分支）、`e2e/smoke.mjs`（新增 6 项检查） | 覆盖选区诊断、全量诊断、MCP-only 仅建议、畸形/失败响应、围栏 JSON 解析、诊断建任务集、候选生成+门禁+晋升、场景不匹配、反思畸形输出不物化；e2e 覆盖 mock 分析器/反思器全链路（未绑定场景拒绝、诊断列表/详情、由分析生成的建议读取、任务集创建与期望确认、单候选评测通过、提案审批晋升） |

### 18.2 实现取舍与偏差

1. **一次性模型调用复用 `kernel.runIsolated`**：分析器/反思器未新增独立模型客户端，而是以临时沙箱中的一次性隔离会话实现（不加载场景技能/实时 MCP，无工具依赖），因此 mock LLM e2e 可直接验证；模型默认沿用 `resolveModel(scenario)`（场景模型 → 运行时默认），`EvalCenterOptions.resolveAnalysisModel` 已预留独立配置入口，设置页暂未暴露独立分析模型配置（待确认事项 #3 仍未定）。
2. **诊断 → 任务集 → 候选保持人工分步**：分析只落盘 `EvalDiagnosis` 与 `taskDrafts`，不自动创建任务集；由交互路由/按钮用任务草稿创建绑定场景的任务集；分析派生的期望默认为未确认（`source:"analysis", confirmed:false`），沿用 Phase 1 期望确认流程人工确认后再生成候选。
3. **单候选反馈基线暂未复用**：`generateCandidateFromDiagnosis` 先跑一次基线生成反思反馈，`evaluateProposal` 内部按既有流程再跑基线+候选（共 3 次套件运行）；Phase 3 演化时可在同一次演化中复用基线与缓存。
4. **单轮非循环**：每次调用只生成 1 个候选并立即评测、物化 proposal（失败也可人工修改后重新评测/驳回）；未做候选修复迭代。`mixed` 发现同时进入任务草稿与建议（提供 advice 时）；`unactionable` 只保留诊断；MCP 仍只给建议、不进入可编辑门禁。
5. **分析与候选生成暂为同步调用**：未挂到 Phase 1 的 `EvalJobManager` 异步作业（长分析请求会等待 HTTP 返回）；后续可接入作业队列与进度展示。
6. **校准指标**：诊断 findings/evidence/confidence、期望 `source/confirmed`、`proposal.origin.analysisId`、`EvalRun.scoreVector` 与回放统计均已落盘，可离线统计（根因分布、期望确认率、回放失配率、分数向量）；人工抽检准确率录入、同候选多次评估方差与单次成本采集未做独立界面/字段，留待 Phase 3 演化预算与观测。

### 18.3 验证

- `pnpm build`、`pnpm typecheck`：通过（protocol / runtime / server / web）。
- `pnpm test`：**163 项通过**——protocol 20（新增 1 项 Phase 2 schema 测试）、runtime 132（新增 `test/evals-phase2.test.ts` 8 项）、web 11。
- `node e2e/smoke.mjs`：**288/288 通过**（新增 6 项 Phase 2 检查：场景会话基线失败、mock 分析器诊断含 findings/taskDrafts/MCP 建议、诊断列表/详情与建议联动、任务草稿创建任务集与期望确认、单候选反思评测通过、审批晋升场景提示词片段；未绑定场景分析 400；既有 282 项全部保持通过）。
- 新增/修改文件：
  - 新增：`packages/runtime/src/evals/analyze.ts`、`packages/runtime/test/evals-phase2.test.ts`
  - 修改：`packages/protocol/src/index.ts`、`packages/protocol/test/schemas.test.ts`、`packages/runtime/src/evals/{center,store}.ts`、`packages/runtime/src/{runtime,types,index}.ts`、`packages/server/src/app.ts`、`packages/web/src/api.ts`、`packages/web/src/pages/EvalsPage.tsx`、`packages/web/src/i18n/zh.ts`、`e2e/mock-llm.mjs`、`e2e/smoke.mjs`、`docs/eval-rsi-v2-change-report.md`

---

## 19. Phase 3 实现记录（2026-12-28）

### 19.1 已实现

| 项 | 实现位置 | 说明 |
| --- | --- | --- |
| 演化数据模型与 schema | `packages/protocol/src/index.ts`（`EvolutionObjectiveSchema`、`EvolutionBudgetSchema`/`EvolutionBudgetInputSchema`、`EvolutionCandidateSchema`、`EvolutionStatusSchema`、`EvolutionStopReasonSchema`、`EvolutionCostSchema`、`EvolutionRunSchema`、`EvolutionSeedCandidateSchema`、`CreateEvolutionRunInputSchema`）；`EvalRun` 增加 `evolutionRunId?` / `candidateId?`；`McpFixtureSet` 增加 `evolutionRunId?`；`EvalJobKindSchema` 增加 `evolution_run` | 候选含 `id`（`cand_<12hex>`）、`parents`、`generation`、`origin`（seed / analysis / reflection / merge）、`kind/target/name/content/rationale`、`perTask`、`editableScore`、`metrics`、`feasible`、`error`、`eliminatedBy`、`runId`、`proposalId`、`replay`、`createdAt`；演化运行含 `id`（`evo_<12hex>`）、`scenarioId`、`suiteId`、`analysisId?`、`mcpMock`、`baselineRunId?`、`fixtureSetIds?`、`status`、`objective`、`budget`、`generation`、`candidates`、`frontier`、`bestCandidateId?`、`cost`、`stopReason?`、`jobId?`；创建输入要求 `analysisId` 或 `seeds` 至少一项 |
| GEPA 演化辅助与反思提示词 | `packages/runtime/src/evals/evolution.ts`（`computeParetoFrontier`、`pickBestCandidate`、`computeEditableScore`、`computeCandidateMetrics`、`editableTaskIds`、默认预算/目标、`buildEvolutionSystemPrompt` / `buildEvolutionUserPrompt`） | Pareto 前沿按可编辑任务（排除 `rootCause:"mcp"`）的逐任务分数向量非支配排序，同分向量互不支配；优先可行候选，无可行候选时回退到已评测候选；`bestCandidateId` 优先可行 + 最高可编辑均分；反思提示词带 `EVOLUTION_REFLECT_REQUEST` 标记，包含诊断、任务集、基线反馈、父代内容/逐任务分数/失败反馈、当前场景配置，支持 mutation 与 merge 两种模式并要求输出同一候选 JSON 结构 |
| GEPA 演化引擎 | `packages/runtime/src/evals/center.ts#runEvolution / startEvolution / executeEvolutionRecord / cancelEvolution / resumeEvolution / materializeEvolutionCandidate`、`store.ts`（`evolutions/<id>.json` 读写） | 1) 运行基线（MCP mock 时先按当时录制回放跑基线并捕获 `capturedMcpReplay`，生成 `McpFixtureSet(source:"baseline", evolutionRunId)`，后续所有候选统一使用该夹具集；基线失败或任务报错时演化失败且不进入候选评估）；2) 种子池：显式 `seeds`（origin `seed`）+ `analysisId` 反思生成的分析种子（origin `analysis`）；3) 每代按 Pareto 前沿选父代：前沿不少于 2 且当前代数为奇数时合并（`merge`），否则取前沿最优变异（`reflection`）；4) 反思模型生成子代后隔离评测，更新 `perTask`/`editableScore`/`metrics`/`replay`，用 `evaluateGate(baseline, candidate, suite, epsilon)` 判定 `feasible` 并记录 `eliminatedBy`；5) 每步落盘检查点；6) 预算硬上限：`maxGenerations`、`maxEvalRuns`（包含基线）、`maxCandidates`、`maxReflectionCalls`、`wallClockMs`，并记录 `stopReason`（`max_generations` / `eval_budget` / `reflection_budget` / `candidate_budget` / `wall_clock` / `plateau` / `cancelled` / `failed` / `completed`）与 `cost`（`evalRuns` / `reflectionCalls` / `wallClockMs`）；7) 连续 2 代无前沿变化早停（`plateau`）；反思失败/重复候选记录为带 `error` 的候选并继续 |
| 取消、检查点恢复与异步作业 | `EvalJobManager`（`evolution_run`）、`center.ts#startEvolution / cancelEvolution / resumeEvolution` | `startEvolution` 先持久化 queued 演化记录再入队作业并记录 `jobId`；`cancelEvolution` 取消作业（abort signal）并标记演化 cancelled；`resumeEvolution` 从失败/取消且已有候选检查点的演化恢复：复用同一 `baselineRunId` 与基线夹具集、跳过种子重评（不重跑基线）、从 `generation` 继续消耗剩余预算；`evolution.failed` 时作业以 `KERNEL_ERROR` 失败 |
| 物化提案与人工审批 | `center.ts#materializeEvolutionCandidate` | 仅允许已评测通过的可行候选（否则 `INVALID_STATE`）；复用演化中的基线运行与候选运行重新执行门禁校验后创建 `EvalProposal`：写入 `target/name/content/rationale`、`origin { evolutionRunId, candidateId, analysisId? }`、`baselineRunId/evalRunId/baselineScore/evalScore/gatePassed`，状态直接置为 `passed` 并可走既有 `approveProposal` 晋升/刷新/回滚记录；候选记录 `proposalId`，重复物化幂等返回同一提案 |
| 运行时服务接口 | `packages/runtime/src/runtime.ts`、`types.ts`、`index.ts` | `AgentService` 增加 `startEvalEvolution / listEvalEvolutions / getEvalEvolution / cancelEvalEvolution / resumeEvalEvolution / materializeEvalEvolutionCandidate`；导出演化辅助函数与类型；全部仅平台端内部使用 |
| server · 平台端内部路由（Phase 3 新增 6 条，仅交互） | `packages/server/src/app.ts`；`packages/web/src/api.ts` 对应封装 | `POST /api/evals/evolutions`（返回 `{ job, evolution }`）、`GET /api/evals/evolutions`、`GET /api/evals/evolutions/:id`、`POST /api/evals/evolutions/:id/cancel`、`POST /api/evals/evolutions/:id/resume`、`POST /api/evals/evolutions/:id/candidates/:candidateId/proposal` |
| `/evals` 演化 UI | `packages/web/src/pages/EvalsPage.tsx`、`packages/web/src/i18n/zh.ts` | 诊断卡片新增「开始 GEPA 演化」按钮（使用所选绑定任务集）；演化配置卡支持最大代数、最大评测运行数（含基线）、MCP mock 开关；演化卡片 `eval-evolution-card` 展示状态、代数/预算、成本、停止原因、基线运行与 MCP 夹具、Pareto 前沿、最优候选、候选池（origin、代数、父代、目标槽位、可编辑均分、逐任务分数、可行性、淘汰原因、错误、已物化提案）；支持取消、从检查点恢复、将可行候选物化为提案；提案卡片来源展示 `来源演化 + 候选 id` |
| 测试 | `packages/runtime/test/evals-phase3.test.ts`（10 项）、`packages/protocol/test/schemas.test.ts`（新增 1 项）、`e2e/mock-llm.mjs`（`EVOLUTION_REFLECT_REQUEST` 与 P3 评测分支）、`e2e/smoke.mjs`（新增 4 项检查） | 单测覆盖 Pareto 前沿/可行优先/排除 MCP、可编辑均分与最优选择、分析种子 + 变异/合并 + 回归守卫 + 谱系 + 物化审批、`maxEvalRuns` 硬上限、反思预算、输入前置校验、反思失败/重复候选、基线失败不进入演化、MCP mock 基线夹具捕获与全候选复用、异步作业取消+检查点恢复（不重跑基线）+完成；e2e 覆盖异步演化作业、前沿/合并/回归守卫/预算硬上限、运行审计字段、物化路由与审批晋升生效 |

### 19.2 实现取舍与偏差

1. **全量任务评估而非小批量抽样**：当前每个候选都在任务集全部任务（含 target / regression / holdout）上隔离评测，确保演化中 `perTask` 向量、可行性与最终物化门禁使用同一套结果，避免抽样排名与最终门禁不一致；每个候选固定消耗 1 次 `evalRuns`（基线也计入 `maxEvalRuns` 硬上限）。后续可在不改变门禁的前提下对 target 子集抽样缓存。
2. **Pareto 前沿定义**：按可编辑任务的逐任务分数向量做非支配比较（`objective.metrics` 目前记录 `task_score`/`latency_ms`/`tool_calls` 供审计，前沿主判据为任务向量）；可行候选存在时仅从可行候选中取前沿，否则回退到全部已评测候选以便继续演化；同分向量互不支配（都保留在前沿）。`stopReason` 扩展了 `plateau` / `candidate_budget` / `wall_clock` 等枚举。
3. **按任务夹具映射延续**：`EvolutionRun` 使用 `fixtureSetIds: Record<taskId, fixtureSetId>`；MCP mock 基线捕获的 `McpFixtureSet` 写入 `evolutionRunId`；无 `mcpMock` 时任务集若包含 `mcpReplaySelection.mode === "baseline_mock"` 的任务会在启动前被拒绝（`INVALID_COMMAND`）。
4. **检查点恢复范围**：`resumeEvolution` 面向失败/取消且已有候选检查点的演化（至少完成基线+种子评估）；从基线之前中断的演化没有检查点，需要新建；恢复时不重跑基线与已评测候选，继续从当前 `generation` 按剩余预算运行。
5. **子代生成失败与重复候选**：反思模型返回非法 JSON/非法目标时不使整轮失败，而是记录带 `error` 的候选（不消耗评测运行）并继续/计入 plateau 早停；与已有候选完全相同的候选记录为「重复，跳过评估」。种子反射失败且无显式 seeds 时演化失败并记录错误。
6. **同步/异步双入口**：`startEvolution` 是页面使用的异步作业入口；`runEvolution` 保留同步执行入口（供内部/测试使用），两者的前置校验（suite/scenario/诊断同场景/seed 校验/baseline_mock 需 mcpMock）在创建记录前抛出 `INVALID_COMMAND`。
7. **预算默认值**：`maxGenerations=3`、`maxEvalRuns=12`、`maxCandidates=20`、`maxReflectionCalls=8`、`wallClockMs=600000`；物化提案复用演化内已有运行，不额外消耗评测运行。

### 19.3 验证

- `pnpm build`、`pnpm typecheck`：通过（protocol / runtime / server / web）。
- `pnpm test`：**174 项通过**——protocol 21（新增 1 项 Phase 3 schema 测试）、runtime 142（新增 `test/evals-phase3.test.ts` 10 项）、web 11。
- `node e2e/smoke.mjs`：**292/292 通过**（新增 4 项 Phase 3 检查：异步 GEPA 演化含 Pareto 前沿/变异+合并/回归守卫/预算硬上限；候选运行审计与可编辑分数排除 MCP 根因任务；仅可行候选可物化且关联演化谱系；审批晋升场景提示词并新建会话生效；既有 288 项全部保持通过）。
- 新增/修改文件：
  - 新增：`packages/runtime/src/evals/evolution.ts`、`packages/runtime/test/evals-phase3.test.ts`
  - 修改：`packages/protocol/src/index.ts`、`packages/protocol/test/schemas.test.ts`、`packages/runtime/src/evals/{center,store}.ts`、`packages/runtime/src/{runtime,types,index}.ts`、`packages/server/src/app.ts`、`packages/web/src/api.ts`、`packages/web/src/pages/EvalsPage.tsx`、`packages/web/src/i18n/zh.ts`、`e2e/mock-llm.mjs`、`e2e/smoke.mjs`、`docs/eval-rsi-v2-change-report.md`

---

## 20. 实际使用问题修复（2026-12-29）

| 问题 | 修复 |
| --- | --- |
| 诊断链路结果没有管理 | 新增 `DELETE /api/evals/analyses/:id`（`EvalStore.deleteDiagnosis` / `EvalCenter.deleteDiagnosis` / `Runtime.deleteEvalDiagnosis`，相关任务集、提案、建议保留）；`/evals` 诊断卡片新增创建时间、收起/展开（`diagnosis-toggle`）与删除诊断（`diagnosis-delete`，需确认） |
| 「确认任务集」里查看任务 / 运行基线点击后无可见反馈 | 套件展开按钮改为原生 `button`（`onClick`，带 `aria-expanded`）；基线运行使用独立状态（不再受其它异步动作的 `busy` 影响），运行中在卡片内显示计时提示（`eval-suite-baseline-running`）；完成后在卡片内展示最近基线结果（`eval-suite-latest-baseline`：状态/分数/通过/耗时 + 可展开逐任务检查详情）；任务集区块顶部内联显示错误 |
| 「生成与演化」看不到进度与候选，只有评测运行 | 协议新增 `EvolutionRun.stage`（`phase: baseline/seed/reflection/evaluation/finalizing`、`message`、`updatedAt`、`evalRuns/maxEvalRuns`、可选 `generation`/`candidateId`）与 `EvolutionCandidate.evaluating`；演化引擎每个阶段（基线、分析种子、第 N 代反思、候选评估）实时 `setStage` 落盘并同步作业进度，候选在评测开始前即写入检查点并标记 `evaluating`，终态清除 `stage`；`/evals` 演化卡片显示阶段消息、进度条、已用时间、完成/评估中候选数，候选显示「评估中…」并可展开查看候选内容；「生成与演化」页新增启动卡片（选择诊断 + 同场景任务集，直接「开始 GEPA 演化」或「生成单候选并评测」），不再必须回到第 1 步 |

- 测试：`packages/runtime/test/evals-phase2.test.ts` 增加诊断删除断言；`packages/runtime/test/evals-phase3.test.ts` 增加运行中阶段进度与 `evaluating` 标记断言。
- 验证：`pnpm typecheck`、`pnpm test`（protocol 23 / runtime 147 / web 13）、`node e2e/smoke.mjs`（313/313）通过；`node e2e/demo.mjs` 浏览器验证诊断折叠/删除、任务集展开与基线内联结果、演化从第 3 步启动并展示候选与可物化提案。

---

## 21. 单候选评测问题修复：技能候选未生效 + 生成阶段进度（2026-12-29）

实际使用中发现「生成单候选并评测」的候选（`scenario_skill`：`gitlab-code-retrieve`）与基线得分完全相同且页面只在按钮上显示「生成并评测中…」：

1. **候选技能没有生效（根因）**：`gitlab-code-retrieve` 是用户级技能（`$AGENT_HOME/agent/skills/`），而同名场景技能候选写在评测沙箱 `<sandbox>/skills/<name>/SKILL.md`。核心 `loadSkills` 按名字冲突时先到先得，用户级技能排在 `additionalSkillPaths`（沙箱 / 场景目录）之前，候选被静默丢弃，评测读到的始终是原始 SKILL.md（artifact 中 read 路径为 `agent/skills/...`）。实时会话中同名「场景技能覆盖用户级技能」也有同样问题。
   - 修复（[sdk.ts](../packages/runtime/src/kernel/sdk.ts)）：新增 `overlaySkills`，在 `skillsOverride` 中按优先级重新叠加 `projectSkillsDir → scenarioSkillDir`（实时会话）与 `scenarioSkillDir → <sandbox>/skills`（隔离评测），较高优先级同名技能覆盖底层技能（之后再应用 disabled/场景白名单过滤）。
   - 资源文件：候选通常只含 `SKILL.md`；[center.ts](../packages/runtime/src/evals/center.ts) 在准备沙箱与晋升（`scenario_skill` / `global_skill`）时从当前生效技能目录复制 scripts / references 等同级资源（`seedSkillDirectory`），避免覆盖后脚本找不到。
2. **单候选生成无阶段进度**：协议 `EvalDiagnosis.generationStage`（`baseline` / `reflection` / `evaluation` + message + updatedAt）；`generateCandidateFromDiagnosis` 每个阶段写入诊断记录并在结束/异常时清除；`/evals` 诊断卡片与第 3 步启动卡片实时展示阶段、消息与本阶段已用时间（随 2.5s 轮询刷新，并启用 1s 计时）。
3. **评测默认超时 60s 过短**：真实任务单次约 50s、候选评测多次触发 60s 超时（出现 0 分基线记录），`runIsolated` 默认 `timeoutMs` 调为 **180s**（任务显式 `timeoutMs` 仍优先）。
4. **提案对比视图（参考「Prompt 自我改进闭环」报告的对比表方向）**：提案卡片新增「查看基线 vs 候选对比」：逐任务基线/候选分数与变化（提升/退化/持平）、两侧运行分数 / 耗时 / 工具调用次数、候选侧逐检查项明细。

- 测试：`packages/runtime/test/evals.test.ts` 新增场景技能候选覆盖 + 沙箱/晋升资源复制测试；`packages/runtime/test/evals-phase2.test.ts` 新增阶段进度写入/清除测试；`packages/runtime/test/skill-overlay.test.ts` 直接验证 `overlaySkills`（同名覆盖、目录顺序优先级、保留其它技能）。最终 `pnpm test`（protocol 23 / runtime 151 / web 13）、`pnpm typecheck`、`node e2e/smoke.mjs`（313/313）通过；另在临时 demo 实例上端到端验证：诊断管理（收起/展开/删除）、创建任务集与基线内联结果、删除任务集、第 3 步启动 GEPA 演化（3 候选/前沿/物化）、审批对比表与晋升、运行记录/诊断管理页、设置页不再包含评测项、侧栏入口跳转 `/evals/analyze`。

---

## 22. 评测与自进化提升为一级入口（2026-12-29）

- 新增顶层布局 `components/EvalsLayout.tsx`：页头面包屑「评测与自进化 / 当前阶段」+ 二级菜单（流程：分析对话 `/evals/analyze`、确认任务集 `/evals/tasks`、生成与演化 `/evals/evolve`、审批与建议 `/evals/approve`；记录与管理：运行记录 `/evals/runs`、诊断管理 `/evals/diagnoses`），与「设置」平级的独立二级导航，不再复用 `SettingsLayout`。
- 路由：`/evals` 重定向到 `/evals/analyze`；`/evals/:stage` 渲染 `EvalsPage`，当前阶段由路径推导（`evalTabFromPathname`），4 步卡片点击改为路由跳转。
- 侧栏：「评测与自进化」入口保持独立于设置，文案改为完整名称；设置中心导航组移除「评测」项，不再作为设置子页。
- 新页面：「运行记录」展示全部可见运行（原演化页折叠区，演化页改为跳转按钮）；「诊断管理」集中展示诊断卡片（可收起/展开/删除），与第 1 步共用同一诊断卡片渲染。
- 提案卡片新增「基线 vs 候选对比」：逐任务分数变化、两侧运行分数/耗时/工具调用数、候选逐检查项明细（参考「Prompt 自我改进闭环」报告方向的第一步）。


---

## 23. 报告式改进循环（Campaign）实现：数据底座 + 报告 UI + Pareto + 上线后复测（2026-12-29）

按 [evals-campaign-report-design.md](evals-campaign-report-design.md) 完成 Phase A–D：

1. **数据底座**
   - Kernel 采集 tokens：`runIsolated` 在 dispose 前读取会话 usage；`EvalTaskResult.usage` 与 `EvalRun.usage { totalTokens, avgTokensPerTask }`；演化 `cost.tokens` 累加。
   - 协议扩展：`MechanicalCheckResult`、`EvalReportCandidate`（统一提案与演化候选，A/B/C 编号/来源/状态/分数/成本/机械检查/门禁原因）、`EvalBaselineMetrics`、`EvalReportIssue`（基线命中）、`EvalReportPareto`、`EvalReportRecommendation`、`EvalCampaign` / `CampaignEvent` / `EvalCampaignReport`；`EvalProposal.gateReasons` / `mechanicalChecks`、`EvolutionCandidate.mechanicalChecks`、作业类型 `campaign_post_check`。
   - 机械检查 `evals/mechanical.ts`：阻断（空 / 超长 / 未改动 / 技能 frontmatter 非法）与警告（标题保留 <50%）；单候选生成与演化候选在评测前执行，失败不消耗评测运行并写入事件/候选错误。
   - `EvalStore` 新增 `evals/campaigns/<cyc_...>.json`；`EvalCenter` 新增 Campaign 生命周期与事件时间线（诊断创建、任务集确认、基线运行、候选创建/物化/评测/晋升/驳回、演化开始/恢复/完成、复测），旧数据在读取时惰性重建并按 `diagnosisId` / `suiteId` / 演化来源关联。
   - 平台路由：`GET /api/evals/campaigns`、`GET /api/evals/campaigns/:id/report`、`POST /api/evals/campaigns/:id/post-check`；运行时新增 `listEvalCampaigns` / `getEvalCampaignReport` / `startEvalCampaignPostCheck` 与 Web API 方法。上线后复测使用 `recordBaseline` 关闭基线覆盖，保留晋升前基线用于前后对比。
2. **报告 UI**
   - 新组件 `components/EvalReport.tsx`：CampaignBar（循环选择、四阶段进度与计数、基线分/最优候选/待审批、运行基线/刷新）、基线指标卡 + 逐任务结果表、问题清单（期望检查命中 `x/y 任务`、MCP 建议数、证据折叠）、候选矩阵（并排卡 + 机械检查徽标 + 评估中/门禁原因）、回测对比表（基线 + 已评测候选逐任务分数/成本/Δ/门禁）、Pareto SVG 散点图（X 切换延迟/工具调用/Tokens、前沿虚线、基线菱形、前沿列表、最优谱系、组合建议）、综合评估与推荐（确定性规则：可行优先 → 可编辑均分 → 成本 → 创建时间；不可行时聚合门禁原因）、上线后复测面板（上线前 vs 复测指标对比）、候选详情（内容/机械检查/门禁原因/逐任务得分）、版本时间线（正倒序切换）。
   - `EvalsPage`：移除原顶部 4 步导航卡片与 CampaignBar 内的重复阶段条（阶段导航统一由左侧二级菜单承担），CampaignBar 精简为「循环选择 + 状态 + 基线分/最优候选/待审批 + 运行基线」一行式上下文条；① 分析页嵌入问题清单；② 任务集页嵌入基线指标/逐任务表与推荐；③ 演化页嵌入候选矩阵、Pareto、对比表、推荐；④ 审批页嵌入推荐、候选详情、上线后复测、时间线。操作后按 suiteId/diagnosisId 自动切换循环；报告随现有 2.5s 轮询刷新；原有全部操作保留。
3. **测试与验证**
   - 新增 `packages/runtime/test/evals-campaign.test.ts`：机械检查规则、campaign 生命周期与报告（基线指标/命中/候选/推荐/晋升/时间线/复测且基线不被覆盖）、演化候选统一编号与 Pareto、机械检查失败跳过评测。
   - 验证：`pnpm build`、`pnpm typecheck`、`pnpm test`（protocol 23 / runtime 155 / web 13）、`node e2e/smoke.mjs`（313/313）通过；dev 实例浏览器验证 CampaignBar/问题清单/基线指标与逐任务表/候选矩阵/回测表/Pareto/审批页详情/复测提示/时间线渲染正常，历史提案门禁原因与推荐理由按评测运行补齐。

---

## 24. 审查修复：报告口径、Campaign 生命周期与机械检查（2026-12-29）

按审查结论整体修复（不保留旧数据 / 旧行为兼容）：

- **基线**：`runEval` 增加 `baseline: "update" | "if-missing" | "skip"`；晋升后 `recordBaselineRun` 不再覆盖 `baselineRunId`（仅记录「上线后运行基线（保留上线前基线）」事件）；`evaluateProposal` / `generateCandidateFromDiagnosis` 内部基线使用 `if-missing` 且不重复追加事件；`post-check` 使用 `skip`，复用 `runEval` 并在失败时写入 `post_check.failed` 事件；`getCampaignReport(id, { baselineRunId? })` 支持同任务集历史基线切换；`GET /api/evals/campaigns/:id/report?baselineRunId=` 透传。
- **机械检查**：`evaluateProposal` 阻断失败 → 提案状态新增 `checks_failed`（不执行基线 / 候选、记录 `candidate.rejected_by_checks` 事件）；`approveProposal` 晋升前复核阻断项；报告状态映射阻断优先于 passed / failed，推荐排除带机械阻断的候选；`changed_from_active` 改为去除全部空白后比较。
- **Campaign 生命周期**：移除每次列表 / 报告读取全量重建的 `syncLegacyCampaigns`；`ensureCampaignForSuite` 仅在诊断 Campaign 未绑定任务集时关联，否则创建独立 Campaign；提案 / 演化挂接优先按 `suiteId`；新增 `refreshCampaignStatus`（驳回 / 机械驳回后回到 `ready`，演化完成按可行候选或已通过提案进入 `awaiting_approval`，运行中为 `evolving`）；`deleteDiagnosis` 清理或解绑 Campaign；`GET /api/evals/campaigns/:id` 不存在返回 404；`startPostCheck` 先校验任务集存在；`listCampaigns` 附带 `baselineScore` 与 `latestActivityAt`。
- **报告字段**：`EvalBaselineMetrics.editableScore / fixtureKey`；`EvalReportCandidate.passRate / fixtureKey / activeContent`；`EvalReportIssue.relatedCandidateKeys` 与按 finding 统计的 `adviceCount`（`EvalAdvice.source.findingId`）。
- **Web**：复测成本类 delta 反向着色（增加标红、降低标绿）；候选矩阵 / 对比表 / 推荐统一用基线 `editableScore` 计算 Δ；对比表新增通过率行并按 `fixtureKey` 分组（与基线夹具集不同不计算 Δ）；问题清单显示「未计算」与关联候选；基线指标卡支持切换历史基线；候选详情展示相对当前生效内容的行级 LCS diff；Pareto 前沿 ≥2 时提供「从当前前沿继续演化」（以当前前沿候选为 seeds 启动新演化）；`CampaignBar` 与报告面板随场景筛选联动，切换循环不闪现旧报告，待审批只统计已物化提案；复测轮询识别 `post_check.failed` 与超时。
- **文档**：`docs/design.md` 更新至 v0.25（§2 R-12、§6.10.1、§7.2、§8 存储树、§9.7.1、§11 M6）；README 评测能力 / 路线图 / ADR 列表同步；新增 `docs/adr-022-eval-rsi-v2.md`；`docs/evals-campaign-report-design.md` 与实现对齐并补充 §10 修复记录。
- **验证**：`pnpm typecheck`、`pnpm build`、`pnpm test`（protocol 23 / runtime 160 / web 13）、`node e2e/smoke.mjs`（317/317，新增 4 项 Campaign API 检查）通过；新增 `packages/runtime/test/evals-campaign.test.ts` 5 项回归用例。

---

## 25. Option B 重构：显式改进循环 EvalCycle（2026-12-29）

按评审结论整体重做（不保留旧 Campaign 模型、路由与兼容）：

- **协议与存储**
  - `packages/protocol/src/index.ts`：移除 `EvalCampaign*` / `CampaignEvent*`；新增 `EvalCycle`（`id, title, goal?, scenarioId, source, diagnosisId?, suiteId?, baselineRunId?, baselineScore?, evolutionIds[], proposalIds[], promotedProposalId?, postPromotionRunId?, status, events[], latestActivityAt?, createdAt, updatedAt`）与 `EvalCycleStatus`（`draft / analyzing / ready / evolving / awaiting_approval / promoted / abandoned / archived`）、`EvalCycleEvent`、创建 / 更新 / 循环任务集 / 导入会话 / 提案 / 演化输入 schema、`EvalCycleReport`（`cycle` 字段 + `timeline`）；`EvalSuite / EvalProposal / EvolutionRun` 增加可选 `cycleId`；作业类型 `campaign_post_check` → `cycle_post_check`。
  - `EvalStore`：`campaigns/` 改为 `cycles/`（`listCycles / getCycle / saveCycle / deleteCycle`）。
- **运行时与服务**
  - `EvalCenter`：移除全部 Campaign 方法与隐式挂接；新增显式循环生命周期（`createCycle / updateCycleFields / archiveCycle / abandonCycle / reopenCycle / deleteCycle / listCycles / getCycle`）、`refreshCycleStatus`、`assertCycleActive / assertSuiteCycleActive`（归档 / 放弃只读：分析、任务集 / 导入、提案创建 / 修改 / 评测 / 审批 / 驳回、演化启动 / 恢复、物化、复测、重命名均 409）、`cycleForSuite`（按 `suite.cycleId` 确定归属）；工作流 `beginCycleAnalysis / linkCycleDiagnosis / abortCycleAnalysis`、`createCycleSuiteFromDiagnosis / createCycleSuiteFromTasks`（一循环一任务集，重复 409，场景一致校验）、`createCycleProposal`、`generateCycleCandidate`、`startCycleEvolution`、`startCyclePostCheck`（先校验活跃、任务集存在、已晋升提案）、`getCycleReport`；提案与演化挂接使用自身 / 任务集 `cycleId`；晋升后基线锁定与历史基线覆盖保持；删除诊断只清除循环 `diagnosisId`。
  - `Runtime / types.ts`：移除 Campaign 服务，新增 `list/get/create/update/delete/archive/abandon/reopenEvalCycle`、`analyzeEvalCycle`（读取来源会话、校验场景一致后编排 `analyzeSession`，失败中止恢复状态）、`createEvalCycleSuite`、`importEvalCycleSession`（来源会话或指定会话导入为唯一任务集，默认 suiteId `cycle-<id>`）、`createEvalCycleProposal`、`generateEvalCycleCandidate`、`startEvalCycleEvolution`、`getEvalCycleReport`、`startEvalCyclePostCheck`；`createEvalSuiteFromSession` 与循环导入共享会话任务提取逻辑。
  - `packages/server/src/app.ts`：移除 `/api/evals/campaigns*`；新增 `/api/evals/cycles`（GET/POST）、`/cycles/:id`（GET/PATCH/DELETE）、`/archive`、`/abandon`、`/reopen`、`/analyze`、`/suite`、`/import`、`/candidates`、`/proposals`、`/evolutions`、`/report`、`/post-check`；通用内部路由保留。
- **Web**
  - `api.ts` 增加全部循环方法；`EvalReport.tsx` 切到 `EvalCycleReport`、`cycleStatusLabel/Color`、`CycleTimeline`，移除 `CampaignBar`；`EvalsLayout.tsx` 支持动态菜单 `navGroups` 与多段面包屑，新增默认菜单与 `cycleNavGroups(cycleId)`；`App.tsx` 路由改为 `/evals`、`/evals/runs`、`/evals/diagnoses`、`/evals/cycles/:cycleId/:stage?`。
  - `EvalsPage.tsx` 重写：`/evals` 改进循环列表（场景筛选、新建表单：场景 / 会话 / 标题 / 目标 → 创建后进入分析页、进行中卡片含状态 / 目标 / 来源 / 基线 / 建议下一步 / 打开 / 归档 / 放弃 / 删除、历史区重开 / 删除）；循环工作区（头部行内重命名、状态 / 目标 / 来源 / 基线 / 建议下一步 / 更新时间、运行基线、重命名、归档、放弃、重开、删除、只读横幅；四阶段：分析（分析 / 重新分析、诊断卡片、创建唯一任务集、导入表单、问题清单）、任务集（唯一任务集、任务 / 期望 / 回放、基线运行与最近结果、基线指标与历史基线、推荐）、演化（循环内单候选 / GEPA 启动、预算 / MCP mock、演化卡片、候选矩阵、Pareto 与前沿继续演化、回测对比、推荐）、审批（循环内提案、手动提案、候选详情、复测、循环时间线、循环诊断关联的 MCP 建议））；诊断管理页简化为详情 / 折叠 / 删除 / 关联循环跳转；`zh.ts` 新增循环与状态文案并清理旧 CampaignBar 文案。
- **测试与验证**
  - `packages/runtime/test/evals-campaign.test.ts` 替换为 `evals-cycle.test.ts`（10 项：机械检查规则；显式创建且不隐式创建；分析状态 / 诊断关联 / 报告聚合 / 晋升 / 复测基线锁定；演化接入与候选物化；机械阻断不消耗运行；手工提案机械阻断；基线锁定与历史基线 / 报告字段；驳回状态重置与诊断删除；一循环一任务集 / 场景不一致；重命名 / 归档 / 放弃 / 重开 / 删除与只读；按 finding 建议计数与复测前置校验）。
  - `e2e/smoke.mjs` 原 Campaign 检查替换为循环 API 检查（通用创建任务集不隐式创建循环；循环创建 / 列表 / 详情 404；PATCH 重命名与目标；空报告结构；无诊断不能建任务集且缺失会话分析 / 导入中止；分析关联诊断；绑定唯一任务集且第二次 409、未晋升复测 409；显式基线写入与报告指标 / 命中；单候选评测与报告推荐；审批晋升与基线锁定；复测作业 `cycle_post_check` 与 `post_check.run`；生命周期与只读 409；旧 `/api/evals/campaigns` 404）。
  - 验证：`pnpm build`、`pnpm typecheck`、`pnpm test`（protocol 23 / runtime 161 / web 13）、`node e2e/smoke.mjs`（325/325）通过；浏览器 demo 实例验证 `/evals` 新建循环、分析 → 创建任务集 → 运行基线 → 生成单候选并评测 → 审批晋升 → 上线后复测、行内重命名、归档只读 / 重开、放弃历史区 / 删除、运行记录与诊断管理（关联循环链接）及导航面包屑无报错。
- **文档**：`docs/design.md` 至 v0.26、README、`docs/adr-022-eval-rsi-v2.md`（标题与 §6/§7/取舍/验收改写为显式 EvalCycle）、`docs/evals-campaign-report-design.md`（同步最终设计并新增 §11）均已对齐；不保留旧 Campaign 文档描述（历史章节标明为已取代记录）。

---

## 26. 改进循环各阶段增加「下一步」引导（2026-12-29）

实际使用中反馈「确认任务集页不知道下一步是什么」：任务集页虽有基线指标与推荐文案（「还没有候选：可先生成单候选并评测，或启动 GEPA 演化」），但缺少可点击的后续入口。

- **改动**（`packages/web/src/pages/EvalsPage.tsx`、`i18n/zh.ts`）：各循环阶段底部新增 `cycle-next-step` 引导卡：
  - `analyze`：任务集就绪时显示「下一步：确认任务集」按钮（跳转 `tasks`）；未建任务集时提示先用诊断草稿创建或直接导入会话。
  - `tasks`：未运行基线时提示并直接提供「运行基线」；基线完成且无候选时显示主按钮「去第 3 步：生成与演化」，有诊断且尚未启动演化时提供次按钮「生成单候选并评测」；已有提案时引导「去第 4 步：审批与建议」；仅演化已启动时提示去演化页物化候选。
  - `evolve`：已有演化或提案时显示下一步引导与「去第 4 步：审批与建议」。
- **验证**：`pnpm --filter @reprise-lab/web typecheck`、`pnpm build`、web 测试通过；demo 实例浏览器验证任务集页出现引导卡（含基线完成后的「去第 3 步：生成与演化」与「生成单候选并评测」），点击「生成单候选并评测」后跳转审批页并生成 `passed` 提案，控制台无报错。


---

## 27. 驳回后的下一步引导（2026-12-29）

- `i18n/zh.ts`：驳回确认文案补充「驳回后不可恢复，需要重新生成或新建提案」；新增驳回锁定提示与下一步引导文案。
- `EvalsPage.tsx`：已驳回提案卡片显示锁定提示（`proposal-rejected-hint`）；当循环内提案全部为 `rejected` 时，「审批与建议」页显示「提案已驳回，下一步」引导卡（`cycle-rejected-next-step`），说明驳回为终态，并提供「去第 3 步：生成与演化」按钮（`cycle-rejected-go-evolve`），提示可重新生成单候选 / 启动 GEPA 演化 / 继续前沿演化，或使用上方手动新建提案。
- 验证：web typecheck / build 通过；demo 实例浏览器验证通过稿提案驳回答辩后状态变为 `已驳回`、评测与批准按钮禁用、出现锁定提示与下一步引导卡，点击后跳转 `/evals/cycles/:id/evolve`，无控制台报错。

---

## 28. 澄清场景技能晋升落点（2026-12-29）

- 排查确认：`prop_e72167cab9a5`（`gitlab-code-retrieve`，目标 `scenario_skill`）批准后已写入 `~/.reprise-lab/scenarios/dev-qa/skills/gitlab-code-retrieve/SKILL.md`（内容与提案一致，版本 2.2.1），同时复制 scripts / references；全局技能 `~/.reprise-lab/agent/skills/gitlab-code-retrieve/SKILL.md` 仍为 2.0.1 是既有设计（场景技能只覆盖该场景，不修改全局技能；「设置 → Skills」页只列全局 / 项目技能）。
- 为减少误解，已晋升的场景目标提案卡片新增提示（`proposal-promoted-scope-note`）：仅对该场景生效，写入场景专属目录，不修改「设置 → Skills」中的全局技能，该场景的新会话或已刷新会话会直接使用新版本。

---

## 29. Skills 页展示场景技能 + 移除顶部说明（2026-12-29）

- **协议**：`SkillSource` 增加 `"scenario"`；`SkillInfo` 增加可选 `scenarioId / scenarioName`。
- **内核 / 运行时 / 服务端**：`Kernel.listSkillsInDir(dir)` 只读取单个场景技能目录（不走全局 / 项目同名去重）；`Runtime.getSkills()` 在项目级 / 用户级技能后追加各场景目录技能（`source=scenario`、`scenarioId/scenarioName`、按场景名排序）；`Runtime.getSkill(name, scenarioId?)` 支持读取场景技能详情（场景不存在 / 技能不存在返回 404）；`GET /api/skills/:name?scenarioId=<id>` 透传；`GET /api/skills` 列表附带场景技能。场景技能在 Skills 页只读显示（场景徽标、文件路径、只读说明、仅「查看」按钮），不提供编辑 / 启停 / 删除。
- **Web**：`SkillsPage` 以 `scenario:<scenarioId>:<name>` 作为卡片 key（允许同名场景技能与全局技能并存）；详情请求带 `scenarioId`；移除 Skills 页顶部那段长说明文案（`zh.skillsHint` 一并删除）。
- **测试与验证**：`packages/runtime/test/skills-mcp-config.test.ts` 新增 1 项（场景技能列表元数据 / 同名不冲突 / 详情按 scenarioId 读取 / 未知场景与未知技能 404），runtime 162 项通过；`e2e/smoke.mjs` 新增 1 项（场景技能晋升后 `/api/skills` 出现 `source=scenario` 条目，`?scenarioId=rsi-demo` 读取内容，无名查询 404），326/326 通过；`pnpm typecheck`、`pnpm build` 通过；demo 浏览器验证 Skills 页显示「场景：CRM 演示场景」卡片、只读查看内容正常、顶部说明已移除、无控制台报错。

