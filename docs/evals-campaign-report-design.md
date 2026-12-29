# 评测与自进化：改进循环设计（EvalCycle）

- 状态：已实现（2026-12-29，最终设计为显式改进循环 EvalCycle：用户创建工作流对象、独立生命周期与循环工作区，见 §11；§9–§10 为初版实现与修复历史记录；线上采样反馈为后续可选项）
- 参考：用户提供的「Prompt 自我改进闭环」报告（只作方向参考，不照搬文案与结构）
- 关联：[eval-rsi-v2-change-report.md](eval-rsi-v2-change-report.md)（现有 Phase 1–3 实现）、[adr-013-scenario-rsi.md](adr-013-scenario-rsi.md)、`packages/runtime/src/evals/*`、`packages/web/src/pages/EvalsPage.tsx`

## 1. 目标与非目标

**目标**

1. 把一次自进化做成**用户显式创建的改进循环（EvalCycle）**：有独立标题、目标、状态、来源会话与事件时间线；诊断、任务集、提案、演化、基线、晋升与复测都归属循环并可审计。
2. 循环列表页（`/evals`）负责新建与整理：进行中的循环按建议下一步打开，历史区（已放弃 / 已归档）可重新打开或删除；循环工作区（`/evals/cycles/:id/:stage`）内四阶段围绕同一循环展开，不再需要顶部循环选择器。
3. 报告按循环聚合：基线 → 问题清单 → 候选 → 机械检查 → 回测对比 → Pareto 前沿 → 综合评估 → 审批上线 → 上线后复测 → 时间线。
4. 补齐关键数据：逐任务 token 用量、基线汇总指标、门禁失败原因、候选机械检查、上线后复测。
5. 保持现有能力边界：确定性评分、隔离沙箱、离线回放、人工审批晋升；MCP 仍只出建议、不进评测门禁。

**非目标（本期）**

- 不做 LLM-as-judge / 人工标注平台。
- 不自动晋升、不绕过人工审批。
- 不改变对外 `/v1/*` 契约；新增的都是平台端内部路由。
- 不改评分器语义（任务分 = 通过检查数 / 检查数，套件分 = 各任务均值，门禁逻辑沿用 `gate.ts`）。
- 不为旧 Campaign 数据、路由或隐式创建行为做兼容（已整体移除）。

## 2. 核心概念：显式改进循环 EvalCycle

改进循环是用户创建的**工作流对象**（`EvalCycle`，`cyc_<12hex>`，`$AGENT_HOME/evals/cycles/<cycId>.json`）：

```
EvalCycle
  id: cyc_<12hex>
  title / goal?
  scenarioId
  source: { sessionId, sessionTitle?, turnRange?, timeRange? }
  diagnosisId?          // 链路诊断快照（可复用；删除诊断只清除引用）
  suiteId?              // 本循环唯一绑定的任务集（EvalSuite.cycleId 双向确定）
  baselineRunId? / baselineScore?
  evolutionIds: []      // 本循环内发起的 GEPA 演化（EvolutionRun.cycleId）
  proposalIds: []       // 本循环产出的提案（EvalProposal.cycleId）
  promotedProposalId?
  postPromotionRunId?
  status: draft | analyzing | ready | evolving | awaiting_approval | promoted | abandoned | archived
  events: EvalCycleEvent[]  // 时间线 / 审计，最多 300 条
  latestActivityAt?, createdAt, updatedAt
```

`EvalCycleEvent = { id, ts, kind, actor: "user" | "model" | "system", message, ref?: { type, id } }`
事件种类：`cycle.created`、`cycle.updated`、`cycle.archived`、`cycle.abandoned`、`cycle.reopened`、`analysis.started`、`diagnosis.linked`、`suite.created`、`baseline.run`、`candidate.created`、`candidate.materialized`、`candidate.rejected_by_checks`、`proposal.evaluated`、`proposal.promoted`、`proposal.rejected`、`evolution.started`、`evolution.resumed`、`evolution.finished`、`post_check.run`、`post_check.failed`。

**规则**

- **显式创建**：只有 `POST /api/evals/cycles` 创建循环；分析、创建任务集、导入会话、生成候选、启动演化都不会隐式创建循环。
- **一循环一任务集**：一个循环最多绑定一个任务集（`suite.cycleId` / `cycle.suiteId`）；第二次创建或导入返回 409 `INVALID_STATE`；任务集场景必须等于循环场景。
- **诊断是可复用输入快照**：循环保存 `diagnosisId`；同一诊断可被多个循环引用；删除诊断时清除循环 `diagnosisId`，保留循环 / 任务集 / 提案。
- **状态重算**：非终态由 `refreshCycleStatus` 依据提案 / 演化状态重算：运行中演化 → `evolving`；存在已通过提案或已完成演化中未物化的可行候选 → `awaiting_approval`；有任务集 → `ready`；否则 `draft`；晋升 → `promoted`（固定）；`archived` / `abandoned` 为终态只读，`reopen` 后强制重算。
- **只读终态**：服务端拒绝在 `archived` / `abandoned` 循环上执行分析、建任务集 / 导入、创建 / 修改 / 评测 / 审批 / 驳回提案、启动 / 恢复演化、物化候选、复测与重命名 / 更新目标（409 `INVALID_STATE`）。
- **基线锁定**：晋升后显式运行基线只追加「上线后运行基线（保留上线前基线）」事件，不覆盖 `baselineRunId`；内部评测基线仅在无基线时回填（`if-missing`）；复测使用 `skip` 并写入 `postPromotionRunId`。

**生命周期与用户操作的对应**

| 用户操作 | 对 EvalCycle 的影响 |
| --- | --- |
| `/evals` 点击「创建改进循环」 | 新建 `status=draft`，事件 `cycle.created`，跳到 `/evals/cycles/:id/analyze` |
| 工作区「开始链路分析 / 重新分析」 | `status=analyzing` → 成功后关联 `diagnosisId` 并回到 `draft` / `ready`（失败恢复原状态） |
| 「用任务草稿创建任务集」/「导入为任务集」 | 绑定唯一 `suiteId`，事件 `suite.created`，`status=ready` |
| 「运行基线」 | 更新 `baselineRunId / baselineScore`（晋升后只记事件不覆盖），事件 `baseline.run` |
| 「生成单候选并评测」/ 手动建提案 | 新建 Proposal（带 `cycleId`）→ `proposalIds`；评测通过进入 `awaiting_approval` |
| 「开始 GEPA 演化」/ 从 Pareto 前沿继续演化 | 新建 EvolutionRun（带 `cycleId`）→ `evolutionIds`；`status=evolving`，完成后按可行候选重算 |
| 「批准晋升 / 驳回」 | 写入 `promotedProposalId` / 事件；`status=promoted` 或按剩余候选重算 |
| 「上线后复测」 | 对绑定任务集重跑基线（不覆盖基线上线前值）→ `postPromotionRunId` |
| 重命名 / 归档 / 放弃 / 重新打开 / 删除 | `PATCH` / `archive` / `abandon` / `reopen` / `DELETE`；归档 / 放弃后只读；删除保留诊断 / 任务集 / 提案记录 |

## 3. 信息架构与页面

「评测与自进化」为与「设置」平级的一级入口，路由：

```
评测与自进化
├─ /evals                         改进循环列表 + 新建表单 + 历史区
├─ /evals/cycles/:id/:stage       循环工作区（analyze | tasks | evolve | approve）
│    └─ EvalsLayout 二级菜单：流程四步（链接带循环 id）+ 记录与管理（改进循环 / 运行记录 / 诊断管理）
├─ /evals/runs                    运行记录
└─ /evals/diagnoses               诊断管理（含关联循环跳转）
```

- **循环列表 `/evals`**：场景筛选；新建表单（场景 → 会话 → 可选标题 → 目标 / 问题描述）；进行中的循环卡片（标题、状态徽标、场景、目标、来源会话、基线分、建议下一步、打开 / 归档 / 放弃 / 删除）；历史区（已放弃 / 已归档卡片：打开 / 重新打开 / 删除）。删除需确认。
- **循环工作区 `/evals/cycles/:id/:stage`**（缺省 stage 按 `suggestedStage(cycle)` 重定向）：面包屑「评测与自进化 / 循环标题 / 阶段」；头部卡片展示循环标题（行内重命名）、状态、场景 / 循环 id、目标、来源会话、基线分、建议下一步、更新时间；操作：运行基线、重命名、归档、放弃（非 promoted）、重新打开（终态）、删除；终态显示只读横幅并禁用修改；不存在显示提示并可返回列表。
- 阶段内容：
  - `analyze`：链路分析卡片（开始 / 重新分析、进行中提示、错误）→ 诊断卡片（摘要 / 来源 / 实时阶段 / 根因发现 / 证据 / 任务草稿 / MCP 建议数；无任务集时「用任务草稿创建任务集」，已有任务集时进入任务集）→ 无任务集时可直接展开会话导入表单（跳过分析）→ 问题清单报告。
  - `tasks`：循环唯一任务集卡片（任务列表、确认期望、离线回放勾选、运行 / 最近基线结果）、基线指标卡（可切换同任务集历史基线）、推荐卡；无任务集时引导回分析页。
  - `evolve`：循环内演化 / 单候选启动卡（诊断与任务集固定）、预算与 MCP mock 配置、演化卡片（阶段进度、候选池、取消 / 恢复 / 物化）、候选矩阵、Pareto（前沿 ≥2 时可「从当前前沿继续演化」）、回测对比表、推荐；缺少诊断 / 任务集时给对应引导。
  - `approve`：循环内提案列表（评测 / 批准晋升 / 驳回、对比明细）、手动新建提案（固定绑定循环任务集）、推荐、候选详情 diff、上线后复测、循环时间线、该循环诊断关联的 MCP 建议。
- **运行记录**展示全部可见运行；**诊断管理**仅展示诊断详情 / 折叠 / 删除 / 关联循环链接，不再提供跨循环直接建任务集 / 生成候选 / 启动演化操作。

## 4. 报告区块与数据口径

### 4.1 基线（Baseline）

数据：`cycle.baselineRunId` 对应的 `EvalRun`（支持在报告请求中按同任务集已完成基线运行覆盖 `baselineRunId`）。

指标卡（全确定性计算）：

- **一次通过率** = `results.filter(passed).length / results.length`
- **平均得分** = `run.score`
- **平均延迟** = `avg(results.durationMs)`
- **平均工具调用** = `avg(results.toolCalls.length)`
- **平均 Tokens** = `avg(results.usage.totalTokens)`（新增采集，见 §5）
- **样本数** = 任务数（任务集任务数；基线运行可在同一任务集的已完成基线运行中切换，`report?baselineRunId=`）

逐任务表：任务（id / 名称 / split / 根因）、结果 ✓/✗、得分、检查项（✓/✗ + detail 折叠）、耗时、工具调用数、Tokens、结论摘要（`finalText` 前 80 字）。

### 4.2 问题清单（来自诊断，聚合展示）

数据：`cycle.diagnosis?.findings[]`。每项显示：

- 类别（skill / prompt / mcp / mixed / unactionable）、轮次、置信度；
- `rootCause`、`suggestion`、`evidence`（折叠）；
- **命中情况**（确定性聚合）：finding 的 `expectation` 对应任务检查项（`contains(value=expectation, caseSensitive=false)`）；命中数 = 基线中该项检查失败的任务数 / 任务总数（例如「命中 1/1 任务」）；无 expectation 或无基线时显示「未计算」；
- **关联候选**：按候选 kind / 目标槽位与 finding 类别匹配（skill → skill 候选、prompt → prompt 候选、mixed → 全部候选），在问题项显示候选编号（A/B/C…，`relatedCandidateKeys`）；
- mcp / mixed 且有建议的 finding 显示该 finding 关联的 MCP 建议数量（`EvalAdvice.source.analysisId + findingId`）。

### 4.3 候选（Candidate）

统一视图 `ReportCandidate`（从 Proposal 与 EvolutionCandidate 归一化）：

| 字段 | 来源 |
| --- | --- |
| 编号 A/B/C… | 按创建时间排序（稳定、仅在报告内使用） |
| 来源 | `proposal`（手写）/ `analysis`（分析种子）/ `reflection`（变异）/ `merge`（合并） |
| 目标 | `kind` + `target` + `name`（场景技能 / 场景提示词 / systemPrompt / 全局） |
| 代数 / 父代 | EvolutionCandidate.generation / parents |
| 状态 | draft / checks_failed / evaluating / feasible / infeasible / promoted / rejected |
| 分数 | `evalScore` / `editableScore`，逐任务 `perTask` |
| 成本指标 | 候选运行的平均延迟、平均工具调用、平均 Tokens |
| 改动说明 | rationale |
| 内容 | content（用于 diff 与详情抽屉） |

并排卡片展示：编号 + 名称 + 状态徽标 + 可编辑均分 + 相对基线的 delta + 成本指标 + rationale 摘要；点击展开详情（完整内容 diff、逐检查结果、门禁原因）。演化未结束时的「评估中」候选也出现在矩阵里（带 spinner）。

### 4.4 机械检查（评测前确定性校验）

在候选进入昂贵评测（或物化为提案）前计算，结果随报告返回并可持久化到候选项上：

| 检查 | 规则 | 级别 |
| --- | --- | --- |
| 正文非空 | `content.trim().length > 0` | 阻断 |
| 长度限制 | prompt/systemPrompt ≤ 8000；skill ≤ 100000 | 阻断 |
| 与当前生效版本有差异 | 与当前生效内容（用户级技能 / 场景技能 / 活动提示词 / 场景提示词片段 / scenario.systemPrompt）比较，去除全部空白后不同 | 阻断 |
| 技能 frontmatter | 仅 kind=skill：能解析 frontmatter，`name` 与候选名称一致，`description` 非空 | 阻断 |
| 保留结构 | 当前生效版本的一级/二级标题至少有 50% 仍出现在候选中（若当前版本无标题则跳过） | 警告 |

阻断项失败：**不消耗评测运行**（单候选生成直接失败并展示原因；手工提案评测置为 `checks_failed` 且不跑基线/候选；演化候选标记 `error` 并跳过评测；审批晋升前再次复核阻断项），结果写入报告并通过事件记录。警告项只提示。

### 4.5 回测对比表

列 = 基线 + 每个**已评测**候选（按编号）；行：

- 可编辑均分、target 均分、通过率（候选与基线均带 `passRate` / `editableScore`）；
- 逐任务分数矩阵（任务 × 候选）；
- 平均延迟、平均工具调用、平均 Tokens；
- 相对基线的 delta（提升/持平/退化，按 ε=0.02）；
- 门禁：通过 / 未通过 + 原因（新增 `gateReasons`，来自 `evaluateGate`）。

表头注明「同一任务集、同一夹具集、同一模型」保证可比；候选按回放夹具集分组（`fixtureKey`：`recorded` / `baseline_mock` / 夹具集 id），与基线夹具集不同的组标注且不计算 Δ。

### 4.6 Pareto 前沿与组合经验

数据：`EvolutionRun.candidates`（含 `perTask`、`editableScore`、`metrics` 已有 `latency_ms` / `tool_calls`、`frontier`、`bestCandidateId`），基线点来自基线运行。

- 前端 SVG 散点图：Y = 可编辑均分；X 可切换（平均延迟 / 工具调用 / Tokens）；可行候选在前沿点连虚线，不可行灰色/叉号；点悬停显示名字与数值。
- 右侧前沿列表：每个前沿候选的来源、代数、父代、指标；标出「推荐」。
- **组合经验**：显示最优候选的父代谱系与 rationale；若前沿 ≥2 个非支配候选，展示「合并建议」与「从当前前沿继续演化」按钮（以当前前沿候选为 seeds 启动新的 GEPA 演化，不自动执行）。

### 4.7 综合评估与推荐

确定性规则（不调 LLM），输出一行推荐语 + 理由列表：

1. 过滤 `feasible === true` 且无 error 的候选；
2. 按可编辑均分降序；
3. 同分时比较成本指标（延迟 + 工具调用 + Tokens 的排序，越低越好）；
4. 仍并列按创建时间更早；
5. 输出：「推荐候选 B：可编辑均分 1.00（基线 0.33），target 提升 +0.67，平均延迟 41s；候选 A 同样可行但均分较低。」
6. 没有可行候选时输出未通过门禁的共同原因（按出现频次）与下一步建议（检查期望、开启 MCP mock、继续演化）。

### 4.8 审批与上线

- 选定候选：展示 diff（`activeContent` 与候选内容按行 LCS 的 +/-/空格 diff，超长截断）、门禁原因、逐任务得分；
- 「批准晋升」沿用现有 `approveProposal`；成功后记录 `promotedProposalId`，事件入时间线；
- **上线后复测**：`POST /api/evals/cycles/:id/post-check` 对绑定 suite 跑一次基线（异步作业 `cycle_post_check`，`baseline: "skip"`），记录 `postPromotionRunId` 与 `post_check.run` 事件（失败记录 `post_check.failed`）；展示上线前基线 vs 上线后复测的指标 delta（分数、通过率、延迟、工具调用、Tokens；成本类指标增加标红、降低标绿）。晋升后 `baselineRunId` 锁定为上线前基线，后续基线运行不覆盖。

### 4.9 版本时间线与审计记录

按时间正序渲染 `EvalCycle.events`（时间、actor、内容、关联实体 id）；也可切换倒序。包含诊断、任务集、基线运行、候选生成/淘汰、演化、提案评测/审批/驳回/晋升、复测。

## 5. 数据与协议改动

### 5.1 采集 Tokens

- `kernel.runIsolated`：在 `session.dispose()` 之前调用 `readUsage(session)`（已有 `getSessionStats().tokens`），把 `usage?: { inputTokens, outputTokens, totalTokens, cost? }` 放入 `KernelIsolatedRunResult`。
- `EvalTaskResult.usage?: { inputTokens?, outputTokens?, totalTokens?, cost? }`；`EvalRun` 汇总 `usage?: { totalTokens, avgTokensPerTask }`（可选，旧记录缺失时前端显示 "—"）。
- 演化 `cost.tokens` 顺带累加（`EvolutionCostSchema.tokens` 已有字段）。

### 5.2 提案/运行补充字段

- `EvalProposal.gateReasons?: string[]`（`evaluateProposal` 与 `approveProposal` 复用 `evaluateGate` 的 reasons）。
- `EvalProposal.mechanicalChecks?: MechanicalCheckResult[]`（评测时计算；亦可按需重算）。
- 机械检查规则实现于 `runtime/src/evals/mechanical.ts`（纯函数，便于单测）：
  `runMechanicalChecks(input: { kind, target, name, content, currentContent: string | null }): MechanicalCheckResult[]`。
  当前生效内容的读取沿用现有工具（场景技能/提示词/store 的活动提示词/workspace 技能）。

### 5.3 新实体与存储

- `$AGENT_HOME/evals/cycles/<cyc_id>.json`（`EvalStore` 的 `listCycles / getCycle / saveCycle / deleteCycle`，原子写）。
- 协议新增 `EvalCycleSchema`、`EvalCycleStatusSchema`、`EvalCycleEventSchema`、`EvalCycleSourceSchema`、`Create/UpdateEvalCycleInputSchema`、`CreateEvalCycleSuiteInputSchema`、`ImportEvalCycleSessionInputSchema`、`CreateEvalCycleProposalInputSchema`、`StartEvalCycleEvolutionInputSchema`、`EvalCycleReportSchema`、`MechanicalCheckResultSchema`、`EvalReportCandidateSchema` 及报告相关 schema。
- `EvalSuite / EvalProposal / EvolutionRun` 增加可选 `cycleId`；任务集归属由 `suite.cycleId` 确定，提案 / 演化挂接优先使用自身 `cycleId` 或所属任务集 `cycleId`。
- 运行时：`EvalCenter` 负责循环存储 / 状态机 / 报告 / 工作流步骤；`Runtime` 新增 `analyzeEvalCycle`（读取会话并校验场景后编排分析）与 `importEvalCycleSession`（从循环来源会话或指定会话导入任务集）及循环 CRUD / 工作流服务。
- `EvalJobKind` 中复测类型为 `cycle_post_check`。

## 6. 接口（平台端内部路由，不属于对外契约）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/evals/cycles` | 改进循环列表（带 `baselineScore`、`latestActivityAt` 摘要） |
| POST | `/api/evals/cycles` | 显式创建循环（`scenarioId`、`sessionId`、可选 `sessionTitle` / `title` / `goal` / `turnRange` / `timeRange`） |
| GET / PATCH / DELETE | `/api/evals/cycles/:id` | 读取（404 `NOT_FOUND`）/ 更新标题与目标（终态 409）/ 删除循环（保留诊断 / 任务集 / 提案） |
| POST | `/api/evals/cycles/:id/archive` / `abandon` / `reopen` | 生命周期：归档 / 放弃（只读）/ 重新打开（按现有提案 / 演化重算状态） |
| POST | `/api/evals/cycles/:id/analyze` | 基于来源会话与目标运行链路分析并关联诊断（`diagnosisId`；失败中止并恢复状态） |
| POST | `/api/evals/cycles/:id/suite` | 用循环诊断任务草稿创建唯一任务集（已有任务集 / 已归档 409；无诊断 400） |
| POST | `/api/evals/cycles/:id/import` | 从循环来源会话（可覆盖 `sessionId` 或提供导入选项）导入为唯一任务集 |
| POST | `/api/evals/cycles/:id/candidates` | 生成单候选并评测（需诊断 + 任务集） |
| POST | `/api/evals/cycles/:id/proposals` | 在循环内手动新建提案（固定绑定循环任务集） |
| POST | `/api/evals/cycles/:id/evolutions` | 在循环内启动 GEPA 演化（缺省使用循环诊断；可带 seeds / 预算 / MCP mock） |
| GET | `/api/evals/cycles/:id/report` | 完整报告聚合（`cycle`、`diagnosis`、`suite`、`baselineRun`、`baselineMetrics`、`issues`、`candidates`、`pareto`、`recommendation`、`postCheckRun`、`timeline`）；可选 `?baselineRunId=` 选择同任务集历史基线运行 |
| POST | `/api/evals/cycles/:id/post-check` | 上线后复测（异步作业 `cycle_post_check`，返回 `{ job, cycle }`） |
| GET/POST/PATCH/DELETE 等 | `/api/evals/{suites,runs,proposals,analyses,evolutions,advice}*` | 通用内部能力保留（任务集 / 运行 / 提案评测与晋升 / 演化取消恢复物化 / 诊断删除 / 建议处理）；不再隐式创建或挂接循环之外的对象，旧 `/api/evals/campaigns*` 已移除 |

## 7. 分阶段实施

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **A. 数据底座** | `runIsolated` 采集 usage → `EvalTaskResult.usage`；`gateReasons`；`mechanical.ts`；`EvalCycle` 存储、状态机与事件追加；循环报告聚合 API | 单测：token 记录、机械检查规则、循环生命周期与报告聚合；e2e 冒烟新增循环 API 检查 |
| **B. 显式循环工作流与 UI** | `/evals` 列表与新建 / 历史区；`/evals/cycles/:id/:stage` 四阶段工作区；头部重命名 / 归档 / 放弃 / 重开 / 删除 / 只读保护；动态 `EvalsLayout` 导航；问题清单、基线指标卡 / 逐任务表、候选并排卡、回测对比表、综合评估、时间线；既有操作全部收进循环 | 浏览器验证：新建循环 → 分析 → 创建任务集 → 基线 → 单候选 → 对比表/推荐 → 审批 → 复测 → 时间线；归档 / 重开 / 放弃 / 删除 |
| **C. 演化可视化** | Pareto SVG 散点图（X 指标切换）+ 前沿列表 + 组合建议；演化候选与单候选统一进候选矩阵；循环内「从当前前沿继续演化」 | 单测 / 冒烟：演化 `cycleId` 归属、报告候选编号与 Pareto；浏览器验证演化卡片与推荐 |
| **D. 上线后复测与线上反馈** | `cycle_post_check` 异步作业；上线前后指标对比卡；后续可选：按晋升时间采样新场景会话并用 expectations 自动判定，展示线上通过率 | e2e 验证复测运行、基线锁定与报告字段 |

## 8. 风险与取舍

- **Tokens 口径**：SDK 的 `getSessionStats().tokens` 是累计值（含工具/多轮）；评测沙箱一次任务内可累计，但与线上计费口径可能有差异，界面标注「约」。
- **历史数据**：旧 run 无 usage；表格显示「—」，不阻塞报告。
- **Compare fairness**：按 suite + 夹具集 + 模型分组比较；不满足同组的候选在对比表分组标题中分开显示。
- **机械检查误伤**：阻断项只放确定性高、低风险的规则（空、超长、未改动、frontmatter 无效）；结构保留只做警告。
- **显式循环与手工操作**：通用接口仍允许对无循环任务集建提案 / 演化（不属于任何循环，报告只读聚合旧能力）；页面主流程要求先创建循环，所有操作限定在循环内。删除诊断只解除循环引用；删除任务集不会自动解绑循环，复测按「任务集不存在」报错。
- **性能**：报告聚合一次读 cycle/suite/diagnosis/runs/proposals/evolutions 文件；任务集 ≤100、候选 ≤20，数据量小；演化进行中轮询 `report` 与现有 2.5s 轮询频率一致即可。


## 9. 实现落点（初版 Campaign，2026-12-29；已由 §11 显式 EvalCycle 重构取代）

> 注：本节记录初版 Campaign 实现历史；`evals/campaigns/`、`/api/evals/campaigns*`、`CampaignBar` 与隐式循环创建均已在 §11 中移除。

- **数据底座 A**
  - `kernel.runIsolated` 在 dispose 前采集会话 usage 并写入 `KernelIsolatedRunResult.usage`；`EvalTaskResult.usage` 持久化；`executeSuiteRun` 汇总 `EvalRun.usage { totalTokens, avgTokensPerTask }`；演化 `cost.tokens` 累加基线与候选 tokens。
  - `packages/runtime/src/evals/mechanical.ts`：`content_nonempty` / `content_length` / `changed_from_active` / `skill_frontmatter`（阻断）与 `preserves_sections`（警告）；单候选生成在机械检查未通过时直接失败并记录 `candidate.rejected_by_checks` 事件（不消耗评测）；演化候选失败标记 `checks_failed` 并跳过评测；提案评测结果持久化 `mechanicalChecks` 与 `gateReasons`。
  - `EvalStore` 新增 `campaigns/` 读写；`EvalCenter` 新增 Campaign 生命周期（`analyzeSession` 创建 diagnosis campaign；`createSuite` / `createSuiteFromDiagnosis` 关联 suite；`runEval` 基线记录 `baseline.run`；`createProposal` / `evaluateProposal` / `approveProposal` / `rejectProposal` 挂接提案并记录事件；`startEvolution` / `runEvolution` / `resumeEvolution` / `executeEvolutionRecord` / `materializeEvolutionCandidate` 挂接演化；`startPostCheck` 复测不覆盖 `baselineRunId`）。
  - 旧数据惰性重建：`syncLegacyCampaigns` 在读取/建任务集时按 `analysisId` / `suiteId` 补齐缺失 campaign 与关联（不重复写事件）；历史失败提案按已有基线/评测运行重新计算 `gateReasons`。
  - 平台路由：`GET /api/evals/campaigns`、`GET /api/evals/campaigns/:id`、`GET /api/evals/campaigns/:id/report`、`POST /api/evals/campaigns/:id/post-check`（异步作业 `campaign_post_check`）。
- **报告 UI B / C / D**
  - 新组件 `packages/web/src/components/EvalReport.tsx`：CampaignBar（循环选择器 + 四阶段进度 + 基线分/最优候选/待审批 + 运行基线）、基线指标卡与逐任务结果表、问题清单（基线命中聚合 / MCP 建议数）、候选矩阵（A/B/C 统一编号、来源/状态/分数/Δ/成本/机械检查/门禁原因）、回测对比表（基线 + 已评测候选、逐任务矩阵、Δ、门禁）、Pareto SVG 散点图（X 可切换延迟/工具调用/Tokens、虚线前沿、基线点、前沿列表、组合建议）、综合评估与推荐卡、上线后复测面板与前后对比表、候选详情面板、版本时间线（正/倒序切换）。
  - `EvalsPage` 顶部新增 CampaignBar（4 个流程页显示）；各阶段页嵌入对应章节：① 问题清单；② 基线指标与逐任务表 + 推荐；③ 候选矩阵 + Pareto + 对比表 + 推荐；④ 推荐 + 候选详情 + 上线后复测 + 时间线；所有既有操作与提案/演化列表保留。操作后自动选中对应循环（按 suiteId / diagnosisId），报告随 2.5s 轮询刷新。
- **测试与验证**：`packages/runtime/test/evals-campaign.test.ts`（机械检查规则、campaign 生命周期/报告聚合/推荐/上线后复测基线不被覆盖/演化候选标签与 Pareto/机械检查失败跳过评测）；`pnpm build`、`pnpm typecheck`、`pnpm test`（protocol 23 / runtime 155 / web 13）、`node e2e/smoke.mjs`（313/313）；dev 实例浏览器验证 CampaignBar、问题清单命中、基线指标与逐任务表、候选矩阵与回测表、Pareto 区域、审批页候选详情/上线后复测提示/时间线渲染无报错。

---

## 10. 修复记录（2026-12-29，初版 Campaign 审查修复；语义保留并在 §11 迁移到 EvalCycle）

- **基线锁定**：`recordBaselineRun(suite, run, "update" | "if-missing" | "skip")`；晋升后运行基线只记录事件、不覆盖 `baselineRunId`；`evaluateProposal` / `generateCandidateFromDiagnosis` 内部基线使用 `if-missing` 且不再产生重复 `baseline.run` 事件；`getCampaignReport` 可选 `baselineRunId` 切换历史基线，不再扫描全部运行。
- **机械检查阻断**：`evaluateProposal` 阻断失败直接置 `checks_failed`（不消耗运行），`approveProposal` 复核阻断项，报告状态优先级改为阻断失败优先于 passed/failed，推荐排除带机械阻断的候选；`changed_from_active` 比较去除全部空白。
- **Campaign 生命周期**：移除每次读取全量重建的 `syncLegacyCampaigns`；`ensureCampaignForSuite` 只在诊断 Campaign 未绑定任务集时关联，否则创建独立 Campaign（同一诊断多个任务集不再互抢）；提案 / 演化挂接优先按 `suiteId`；新增 `refreshCampaignStatus`（驳回 / 驳回机械检查后回到 ready，演化完成后按可行候选或已通过提案回到 awaiting_approval）；`deleteDiagnosis` 清理或解绑 Campaign；`GET /campaigns/:id` 不存在返回 404；`post-check` 先校验任务集存在。
- **报告字段**：`EvalBaselineMetrics.editableScore / fixtureKey`；`EvalReportCandidate.passRate / fixtureKey / activeContent`；`EvalReportIssue.relatedCandidateKeys` 与按 finding 统计的 `adviceCount`（`EvalAdvice.source.findingId`）。
- **前端**：复测成本类 delta 反向着色；候选矩阵 / 对比表 / 推荐统一以基线 `editableScore` 计算 Δ；对比表新增通过率行并按夹具集分组；问题清单显示「未计算」与关联候选；基线指标卡支持切换历史基线；候选详情展示行级 diff；Pareto 前沿 ≥2 时提供「从当前前沿继续演化」；`CampaignBar` 与报告面板随场景筛选联动、切换循环时不再闪现旧报告，待审批只统计已物化提案；复测轮询可识别 `post_check.failed` 与超时。
- **测试**：`packages/runtime/test/evals-campaign.test.ts` 新增 5 项（机械检查阻断手工提案、基线锁定与历史基线切换、驳回状态与诊断删除、同诊断多任务集、按 finding 建议数与已删任务集复测前置校验）；`e2e/smoke.mjs` 新增 Campaign 列表 / 详情 / 报告 / post-check 前置校验 4 项。

---

## 11. Option B 重构：显式改进循环 EvalCycle（2026-12-29）

按评审结论整体重做，不保留旧 Campaign 模型、路由与兼容：

- **实体与存储**：`EvalCampaign` 替换为 `EvalCycle`（`evals/cycles/<cycId>.json`），新增 `title / goal / source{sessionId, sessionTitle?, turnRange?, timeRange?}`、`status` 八状态（`draft / analyzing / ready / evolving / awaiting_approval / promoted / abandoned / archived`）、事件 `EvalCycleEvent`（含 `cycle.*` / `analysis.*` / `diagnosis.linked` / `candidate.materialized` / `proposal.promoted` 等）。`EvalSuite / EvalProposal / EvolutionRun` 增加 `cycleId`；`EvalBaselineMetrics / EvalReportIssue / EvalReportCandidate / EvalReportPareto / EvalReportRecommendation` 保留，`EvalCycleReport` 改用 `cycle` 字段与 `timeline: EvalCycleEvent[]`；复测作业类型 `cycle_post_check`。
- **规则**：仅 `POST /api/evals/cycles` 显式创建循环；一循环一任务集；分析 / 导入由循环范围接口编排（Runtime 校验会话场景，失败中止并恢复状态）；诊断独立可复用，删除只清除循环 `diagnosisId`；终态只读在服务端所有变更入口校验（409 `INVALID_STATE`），可 `reopen`；晋升后基线锁定、报告支持同任务集历史基线覆盖。
- **接口**：`/api/evals/cycles*` 全套路由（列表 / 创建 / 详情 / 更新 / 删除 / archive / abandon / reopen / analyze / suite / import / candidates / proposals / evolutions / report / post-check）；旧 `/api/evals/campaigns*` 移除返回 404；通用 suites / runs / proposals / evolutions / analyses / advice 内部路由保留。
- **Web**：移除 `CampaignBar`；新增 `/evals` 改进循环列表（新建表单、进行中卡片、历史区、场景筛选、打开 / 归档 / 放弃 / 重开 / 删除）；新增 `/evals/cycles/:cycleId/:stage?` 循环工作区与动态 `EvalsLayout`（流程四步链接带循环 id、面包屑显示循环标题与阶段、记录与管理含「改进循环」）；头部支持行内重命名、运行基线、归档 / 放弃 / 重开 / 删除与只读横幅；四阶段内容与报告章节（问题清单、基线指标与历史基线、候选矩阵、Pareto、回测对比、推荐、候选详情 diff、上线后复测、循环时间线、循环关联 MCP 建议）全部归属循环；诊断管理页保留查看 / 折叠 / 删除 / 关联循环跳转，移除跨循环操作按钮；`App.tsx` 路由改为 `/evals`、`/evals/runs`、`/evals/diagnoses`、`/evals/cycles/:cycleId/:stage?`。
- **测试与验证**：`packages/runtime/test/evals-campaign.test.ts` 替换为 `evals-cycle.test.ts`（10 项：机械检查、显式创建不隐式、分析状态 / 诊断关联、任务集唯一绑定与报告、晋升与复测基线锁定、演化归属与候选物化、机械阻断不消耗运行、驳回状态重置与诊断删除解绑、场景 / 绑定校验、生命周期与只读、按 finding 建议计数与复测前置校验）；`pnpm typecheck`、`pnpm build`、`pnpm test`（protocol 23 / runtime 161 / web 13）、`node e2e/smoke.mjs`（325/325，替换为 14 项循环检查，含旧 campaigns 路由 404）；浏览器 demo 验证新建循环 → 分析 → 创建任务集 → 基线 → 单候选 → 审批晋升 → 上线后复测、重命名 / 归档只读 / 重开 / 放弃 / 删除及运行记录 / 诊断管理页。
