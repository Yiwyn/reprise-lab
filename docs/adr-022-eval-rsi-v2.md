# ADR-022：评测 RSI v2 与显式改进循环（EvalCycle）

- 状态：已实现（2026-12-29；同日按 Option B 重构为显式改进循环工作流，不保留旧 Campaign 模型与兼容）
- 2026-12-30 按审查修复 30 项：工作基线与审批证据、恢复与作业互斥、统一技能解析与环境摘要、检查项与校准样本修订、报告可编辑分口径与历史基线校验、OpenAI 图片请求前置校验、页面交互与会话预览重试（见 [eval-rsi-v2-fix-plan.md](eval-rsi-v2-fix-plan.md)）
- 关联：[design.md](design.md) §2（R-12）/ §6.10.1 / §8 / §9.7.1 / §11（M6）；[ADR-006](adr-006-m5-implementation-notes.md)（评测与自进化）；[ADR-013](adr-013-scenario-rsi.md)（场景 RSI 与 MCP 离线回放）；[eval-rsi-v2-change-report.md](eval-rsi-v2-change-report.md)（Phase 1–3 与后续重构记录）；[evals-campaign-report-design.md](evals-campaign-report-design.md)（改进循环设计与最终实现记录）
- 数据与代码：`packages/protocol/src/index.ts`、`packages/runtime/src/evals/{center,store,grader,gate,replay,from-session,analyze,evolution,jobs,advice,mechanical}.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/{runtime,types,index}.ts`、`packages/server/src/app.ts`、`packages/web/src/{api.ts,pages/EvalsPage.tsx,components/EvalReport.tsx,components/EvalsLayout.tsx,i18n/zh.ts}`

## 背景

M5 的评测是「黄金任务集 → 隔离评测 → 提案 → 人工审批」，ADR-013 增加了场景绑定与 MCP 离线回放，但仍缺少：从真实失败会话定位问题并自动生成候选、对多候选做逐任务 Pareto 比较与演化、对 MCP 类问题给出可审计的建议、以及把一次改进过程沉淀为可回顾的报告。

初版把诊断 / 任务集 / 提案 / 演化按 `suiteId` / `analysisId` 隐式挂到一个「改进循环 Campaign」聚合对象上，并在分析对话时自动创建循环，导致：分析对话还不等于发起改进循环、循环无独立目标与生命周期、同一诊断的任务集归属靠启发式、页面顶部常驻循环选择器令人困惑、历史记录无法整理。最终设计改为 **显式改进循环（EvalCycle）工作流对象**：用户先新建循环（选场景会话 + 填写目标），后续四步操作全部归属并限定在该循环内，不隐式创建、不兼容旧 Campaign。

## 决策

### 1. 分层与边界

| 层 | 职责 | 落点 |
| --- | --- | --- |
| 评测底座 | 任务集、隔离运行、确定性评分、回放、用例划分 | `center.ts` / `grader.ts` / `gate.ts` / `replay.ts` / `from-session.ts` / `sdk.ts#runIsolated` |
| 链路分析 | 会话片段 → 结构化诊断（根因、证据、期望草稿、任务草稿、MCP 建议），可被多个循环复用为输入快照 | `analyze.ts`、`center.ts#analyzeSession` |
| 演化 | 候选池、GEPA 反思变异 / 合并、Pareto 前沿、预算、检查点、取消与恢复 | `evolution.ts`、`center.ts#executeEvolutionRecord` |
| 治理 | 提案、门禁、机械检查、人工审批、晋升、上线后复测、改进循环时间线 | `center.ts`、`mechanical.ts`、`advice.ts` |
| 工作流 | 显式 `EvalCycle` 生命周期、循环范围路由编排、报告聚合 | `center.ts#createCycle` 等、`runtime.ts#analyzeEvalCycle/importEvalCycleSession`、`EvalReport.tsx`、`EvalsLayout.tsx` |

- **不扩展对外 `/v1/*` 契约**：新增能力全部走平台端内部路由 `/api/evals/*` 与 runtime 内部服务。
- **MCP 只出建议**：评测沙箱不连真实 MCP、不执行场景权限，MCP 根因任务（`rootCause: "mcp"`）仅生成 `EvalAdvice` 与诊断说明，不计入可编辑适应度与门禁；安全子集（`scenario.mcpServers` / `scenario.permissions`）可人工一键应用，连接 / 凭证类只读。
- **人工最终确认不变**：任何 skill / prompt 修改必须经过隔离评测门禁与人工批准，晋升写入 `$AGENT_HOME` 下对应目录并记录 `previousContent`。

### 2. 候选与任务模型

- 候选目标槽位 `EvalCandidate.target`：`scenario_skill` / `scenario_prompt` / `scenario_system_prompt` / `global_skill` / `global_prompt`；缺省按任务集是否绑定场景 + `kind` 推导。
- 场景 `systemPrompt` 候选在 `buildPromptAppend` 中原位替换并参与基线对比；晋升通过 `ScenarioStore.update` + `refreshScenarioSessions` 生效。
- 同名技能覆盖顺序：**场景目录 > 项目级 > 用户级**；隔离评测中沙箱候选技能最高（`overlaySkills`）。管理列表 / 读写 / 删除、链路分析可见技能、普通会话、隔离评测与环境摘要统一使用 `loadEffectiveSkills` / `overlaySkills` 的解析结果（无场景管理操作只在项目级与用户级间解析）；技能候选评测与晋升会复制当前生效技能的 scripts / references 等同级资源（`seedSkillDirectory`）。
- 任务可选字段：`context`（前序轮次）、`source`（会话证据）、`split`（`target` / `regression` / `holdout`）、`rootCause`、`expectations`（人工确认后生效）、`calibration`（正例 / 反例校准样本）、`mcpReplaySelection`（`recorded` / `baseline_mock`）。非 MCP 任务必须至少有一条非占位可计分检查；编辑检查项与校准样本通过 `confirmEvalTaskExpectations` 一次合并提交（`checks`、`calibration` 省略保留 / `null` 清除 / 新值替换、`split` / `rootCause` 同理），`updateSuite` 执行相同校准校验；占位任务可直接在页面编辑补充真实条件。
- 结果与运行：`EvalTaskResult` 增加 `vector`、`replay` 统计、`traceRef`（完整轨迹 artifact）、`usage`；`EvalRun` 增加 `scoreVector`、`editableScore`（排除 MCP 根因任务）、`blockedByMcp`、`usage`、`mcpReplaySource`、`mcpMock`、`fixtureSetIds`、`capturedMcpReplay`。

### 3. 门禁与机械检查

- `evaluateGate(base, candidate, suite, ε=0.02)`：在可编辑任务上逐任务无回归 + 可编辑均分 ≥ `passThreshold` + 存在 `split=target` 时 target 均分严格提升。基线已通过的计分禁止项（`not_contains` / `tool_not_called`）必须继续通过，不能被同题其他检查的加分抵消；缺少对应逐项评分证据时需重跑。
- 可编辑任务上的 MCP 回放必须精确匹配录制参数。基线或候选出现无录制参数、参数错配或无匹配记录时，运行分数仍可用于排查，但不能作为门禁通过证据。`approveProposal` 要求保留基线与候选运行记录，按当前规则复算门禁，不直接采信历史通过状态。
- `mechanical.ts` 确定性检查：
  - **阻断**：正文非空；长度限制（prompt / systemPrompt ≤ 8000，skill ≤ 100000）；与当前生效内容**去除全部空白**后不同；SKILL.md frontmatter 合法（name 与候选一致或省略、description 非空）。
  - **警告**：当前版本一 / 二级标题保留 ≥ 50%。
- 阻断失败不消耗评测运行：`generateCandidateFromDiagnosis` 直接失败并记录 `candidate.rejected_by_checks`；`evaluateProposal` 置提案状态 `checks_failed`（`gatePassed=false`、`gateReasons` 记录原因）且不执行基线 / 候选；演化候选标记 `error` / `eliminatedBy="mechanical_checks"` 并跳过评测；`approveProposal` 晋升前再次复核阻断项。报告状态映射中阻断失败优先于 passed / failed，推荐排除带机械阻断的候选。

### 4. 链路分析与 GEPA 演化

- **链路分析**：底层 `analyzeSession` 读取会话 JSONL 的 `SessionEntryView`（文本、`tool_call` / `tool_result`），以一次性隔离会话调用模型（`EVAL_ANALYSIS_REQUEST` 标记），提示词包含当前生效技能清单与内容，手动解析 / 校验 JSON（支持代码围栏），落盘 `EvalDiagnosis`（`diag_<12hex>`，`$AGENT_HOME/evals/analyses/`）。可编辑发现（skill / prompt / mixed）按 `turnIndex` 匹配选区任务草稿；mcp / mixed 发现生成 `EvalAdvice`（`source.analysisId + findingId`）；unactionable 仅保留在诊断。循环通过 `POST /api/evals/cycles/:id/analyze` 编排：`beginCycleAnalysis` → 校验会话存在且场景一致 → `analyzeSession`（goal 作为 `problemNote`，使用循环来源的轮次 / 时间段）→ `linkCycleDiagnosis`；失败调用 `abortCycleAnalysis` 恢复状态。通用 `/api/evals/analyses` 仅保留为内部能力，不再隐式创建循环。
- **单候选反思**：`generateCandidateFromDiagnosis` 先跑基线获取失败反馈（`baseline: "if-missing"`），再由反思模型（`EVAL_REFLECT_REQUEST`）输出单个候选；通过机械检查后物化为提案并评测；阶段写入 `EvalDiagnosis.generationStage`（baseline / reflection / evaluation），结束或异常时清除。循环通过 `POST /api/evals/cycles/:id/candidates` 调用。
- **快速验证**：循环候选接口接受 `{ "mode": "quick" }`，默认完整模式不变。快验优先从有效的工作基线选一道未满分的可编辑目标题；缺少该题的有效基线时只跑该题。反思提出一个最小改动，候选只复跑该题，单题最多 90 秒、反思最多 45 秒、整次快验 150 秒触发中止，不重试。快验不写正式运行、轨迹或工作基线，只把结果存在候选草稿上；完整回归和留出用例仍是晋升前必经步骤。
- **GEPA 演化**：`POST /api/evals/evolutions` 或 `POST /api/evals/cycles/:id/evolutions`（异步作业 `evolution_run`）持久化 `EvolutionRun`（`evo_<12hex>`，`$AGENT_HOME/evals/evolutions/`，循环内启动的带 `cycleId`）。每个候选在全部任务（target / regression / holdout）上隔离评测（固定消耗 1 次 `evalRuns`）；按可编辑任务逐任务分数向量计算非支配前沿（可行候选优先，同分互不支配）；奇数代前沿 ≥ 2 时合并（merge），否则变异（reflection）；`perTask` / `editableScore` / `metrics` / `replay` / `mechanicalChecks` 随候选落盘；`stage`（baseline / seed / reflection / evaluation / finalizing + message + evalRuns/maxEvalRuns）与 `evaluating` 标记实时更新；预算硬上限 `maxGenerations / maxEvalRuns / maxCandidates / maxReflectionCalls / wallClockMs`，连续 2 代前沿不变早停（`plateau`）；支持取消与检查点恢复（复用基线、不重评已评测候选）。物化 `POST .../candidates/:candidateId/proposal` 仅允许可行且无 error 的已评测候选，复用其运行记录重新校验门禁并创建 `status=passed` 提案。

### 5. MCP 回放与 MCP mock

- `McpFixtureSet`（`fix_<12hex>`，`$AGENT_HOME/evals/fixtures/`）来源 `session_recorded` 或 `baseline`；任务可回放当时录制内容并人工勾选条目（`POST /api/evals/suites/:id/tasks/:taskId/replay-selection`）。
- MCP mock：基线运行捕获 `mcp__*` 调用与返回（`capturedMcpReplay`）生成按任务的基线夹具集，所有候选统一以基线夹具回放（`fixtureSetIds`），不连接真实 MCP；`EvalReportCandidate.fixtureKey` / `EvalBaselineMetrics.fixtureKey` 标记回放分组（`recorded` / `baseline_mock` / 夹具集 id），对比表按夹具集分组且与基线不同不计算 Δ。

### 6. 显式改进循环（EvalCycle）

- 实体 `EvalCycle`（`cyc_<12hex>`，`$AGENT_HOME/evals/cycles/<cycId>.json`）：
  `{ id, title, goal?, scenarioId, source: { sessionId, sessionTitle?, turnRange?, timeRange? }, diagnosisId?, suiteId?, baselineRunId?, baselineScore?, workingBaselineRunIds: { recorded?, baseline_mock? }, workingBaselineStale?, analysisOperationId?, evolutionIds[], proposalIds[], promotedProposalId?, postPromotionRunId?, status, events[], latestActivityAt?, createdAt, updatedAt }`（`workingBaselineRunIds` 必填，创建时初始化为 `{}`）。
- 事件 `EvalCycleEvent = { id, ts, kind, actor: "user" | "model" | "system", message, ref? }`（最多保留 300 条），覆盖 `cycle.created / updated / archived / abandoned / reopened`、`analysis.started`、`diagnosis.linked`、`suite.created`、`baseline.run`、`candidate.created / materialized / rejected_by_checks`、`proposal.evaluated / promoted / rejected`、`evolution.started / resumed / finished`、`post_check.run / failed`。
- **显式创建与归属**：
  - 只有 `POST /api/evals/cycles` 创建循环（`scenarioId`、`sessionId`、可选 `sessionTitle` / `title` / `goal` / 轮次与时间段）；默认标题为 `「场景名 · 目标或会话或改进循环」`；`analysis`、创建任务集、创建提案、演化、导入会话都**不会隐式创建循环**。
  - 一个循环最多绑定一个任务集（`EvalSuite.cycleId`、`EvalCycle.suiteId`）；重复创建 / 导入第二个任务集返回 409 `INVALID_STATE`；任务集场景必须等于循环场景。
  - 提案与演化在所属循环内创建时带 `cycleId`；无循环的任务集提案 / 演化仍可通过通用内部接口工作，但不属于任何循环。
  - 诊断是独立的可复用输入快照：循环只保存 `diagnosisId`；删除诊断时清除引用而不删除循环 / 任务集 / 提案。
- **状态生命周期**：`draft | analyzing | ready | evolving | awaiting_approval | promoted | abandoned | archived`。
  - 创建 → `draft`；分析中 → `analyzing`（失败 / 中止恢复为 `draft` 或 `ready`）；绑定任务集 → `ready`；演化运行中 → `evolving`；存在已通过提案或已完成演化中未物化的可行候选 → `awaiting_approval`；晋升 → `promoted`；用户放弃 / 归档 → `abandoned` / `archived`。
  - 非终态由 `refreshCycleStatus` 依据提案 / 演化状态重算（驳回 / 机械驳回后无待审批提案回到 `ready`）；`promoted`、`analyzing`、`abandoned`、`archived` 不由常规刷新覆盖；`reopenCycle` 重置为 `ready` / `draft` 后强制重算。
  - `archived` / `abandoned` 为只读：服务端在分析、创建 / 导入任务集、创建 / 修改 / 评测 / 审批 / 驳回提案、启动 / 恢复演化、物化候选、复测、重命名 / 更新目标上均校验并返回 409 `INVALID_STATE`；可重新打开。
- **工作基线与上线前参照**：工作基线按评测模式（`recorded` / `baseline_mock`）记录在 `workingBaselineRunIds`，`workingBaselineStale` 由服务端计算并在报告摘要中提供；`baselineRunId` 保留为默认参照（晋升后固定为上线前基线）。
  - `recordBaselineRun(suite, run, "update" | "if-missing" | "skip")`：外部显式基线运行为 `update`（晋升后只追加「上线后运行基线（保留上线前基线）」事件，不覆盖 `baselineRunId`）；内部基线（候选评测 / 演化 / 单候选反思）为 `if-missing`（仅在该模式尚无有效工作基线时写入，不重复记事件）；`startCyclePostCheck` 为 `skip`，由复测写入 `postPromotionRunId` 与 `post_check.run` / `post_check.failed` 事件。
  - 每次晋升清空 `workingBaselineRunIds` 并清空 `postPromotionRunId`，下一轮候选评测 / 演化需按模式重新运行基线；`proposalApprovalIssue` 要求提案 `baselineRunId` 等于对应模式工作基线，否则提示“循环基线已更换，请重新评测候选 / 演化”；物化演化候选同样校验工作基线。
  - 普通（`recorded`）与 MCP 模拟（`baseline_mock`）互不覆盖；已上线循环再次晋升后仍保留最新上线前参照，同时支持复测对比最近一次晋升基线（`postCheckBaselineRunId` / `postCheckBaselineMetrics` / `postCheckComparable`）。
  - 环境摘要（版本 2）包含模型、系统提示词、片段、场景白名单、MCP / 权限、生效技能及所有随运行复制的技能目录文件（`skillResources`，含 scripts / references）和停用技能列表（`disabledSkills`）；冻结快照先复制再从副本计算摘要，运行前校验停用状态未变化。
- **报告聚合** `GET /api/evals/cycles/:id/report`（可选 `?baselineRunId=` 选择历史基线运行）：
  - 覆盖参数必须指向当前循环实际存在的任务集、非候选、`completed`、无运行 / 任务级执行错误、结果完整（按运行时任务清单校验）且分数有效的记录；无绑定 / 外部任务集 / 候选 / 不存在返回 404，同任务集未完成或有执行错误返回 409。默认参照缺失时报告仍可打开并显示证据缺失，不自动挑选其他运行。历史运行所在任务集修订与当前不同时只展示原记录，不计算当前任务命中、增量或审批；切换历史基线不修改循环持久化字段或审批资格。
  - `cycle` 摘要、`diagnosis`、`suite`、`baselineRun`、`baselineMetrics`（taskCount、passRate、avgScore 全量均分、editableScore 可编辑均分、fixtureKey、平均延迟 / 工具调用 / Tokens；`EvalRun.score` 只表示全量均分）、`issues`（基线期望检查失败命中、按 finding 统计的 `adviceCount`、按 kind / 类别匹配的 `relatedCandidateKeys`）、`candidates`（提案与演化候选统一按创建时间编号 A/B/C…，含来源、目标、状态、可编辑分 / 评测分 / 通过率、逐任务分数、成本、机械检查、门禁原因、`fixtureKey`、`activeContent`；候选的 `editableScore` 与按自身 `baselineRunId` 解析的 `baselineScore` 均为可编辑口径，不回退全量均分）、`pareto`、确定性 `recommendation`（可行且无机械阻断 → 可编辑分 → 延迟 / 工具调用 / Tokens → 创建时间；推荐理由注明候选自身基线参照运行，不使用另一分组基线）、`postCheckRun` / `postCheckBaselineRunId` / `postCheckBaselineMetrics` / `postCheckComparable`、`timeline`。对比表与 Pareto 使用同一可编辑口径，任一可编辑分缺失时不计算增量。
- **平台端内部路由**：
  - `GET /api/evals/cycles`、`POST /api/evals/cycles`（`turnRange` 与 `timeRange` 互斥；导入循环会话时显式范围整体覆盖来源范围，仅未指定选择时继承同一来源会话范围，切换会话不沿用旧范围）
  - `GET /api/evals/cycles/:id`、`PATCH /api/evals/cycles/:id`、`DELETE /api/evals/cycles/:id`
  - `POST /api/evals/cycles/:id/archive`、`/abandon`、`/reopen`
  - `POST /api/evals/cycles/:id/analyze`
  - `POST /api/evals/cycles/:id/suite`、`/import`（默认从循环来源会话导入为任务集）
  - `POST /api/evals/cycles/:id/candidates`、`/proposals`、`/evolutions`
  - `GET /api/evals/cycles/:id/report`、`POST /api/evals/cycles/:id/post-check`
  - 通用任务集 / 运行 / 提案 / 分析 / 演化 / 建议路由继续保留为内部能力，但页面主流程只通过循环范围路由操作。

### 7. Web

- 评测与自进化仍为与设置平级的一级入口，但导航按上下文变化：
  - `/evals`：改进循环列表页，含场景筛选、新建表单（场景 / 会话 / 可选标题 / 目标）、进行中循环卡片（标题、状态、场景、目标、来源会话、基线分、建议下一步、打开 / 归档 / 放弃 / 删除）、历史记录区（已放弃 / 已归档，重新打开 / 删除）。
  - `/evals/cycles/:cycleId/:stage?`（`analyze | tasks | evolve | approve`，缺省阶段按 `suggestedStage(cycle)` 重定向）：循环工作区。`EvalsLayout` 二级菜单为流程四步（链接带循环 id）+ 记录与管理（改进循环 / 运行记录 / 诊断管理），面包屑为「评测与自进化 / 循环标题 / 阶段」。
  - `/evals/runs`：全部运行记录（场景筛选 + 运行卡片）。
  - `/evals/diagnoses`：诊断管理（场景筛选 + 诊断详情 / 折叠 / 删除 + 关联改进循环链接）；不再提供跨循环直接建任务集 / 生成候选 / 启动演化操作。
- 循环工作区头部卡片：标题行内重命名、状态徽标、场景 / 循环 id、目标、来源会话、基线分、建议下一步、更新时间；操作：运行基线、重命名、归档、放弃（非 promoted）、重新打开（终态）、删除；终态显示只读横幅并禁用修改操作。
- 四阶段内容：
  - `analyze`：链路分析卡片（开始 / 重新分析、进行中提示）、诊断卡片（摘要 / 根因发现 / 证据 / 任务草稿 / MCP 建议数 / 实时生成阶段；无任务集时「用任务草稿创建任务集」，已有任务集时进入任务集）、无任务集时可直接展开会话导入表单、问题清单报告。
  - `tasks`：循环绑定任务集卡片（查看任务、确认期望、离线回放选择、运行 / 最近基线）、基线指标卡（可切换历史基线）与推荐卡；无任务集时引导回分析页。
  - `evolve`：循环内演化 / 单候选启动卡（诊断与任务集固定）、预算与 MCP mock 配置、演化卡片（实时阶段进度、候选池、取消 / 恢复 / 物化）、候选矩阵、Pareto（前沿 ≥2 可「从当前前沿继续演化」）、回测对比表、推荐。
  - `approve`：循环内提案列表（评测 / 批准晋升 / 驳回、对比明细）、手动新建提案（固定绑定循环任务集）、推荐、候选详情（行级 LCS diff、机械检查、门禁原因、逐任务得分）、上线后复测（成本类指标反向着色）、循环时间线、该循环诊断关联的 MCP 建议。
- 各阶段底部提供「下一步」引导卡：分析页任务集就绪时引导去「确认任务集」；任务集页未运行基线时引导先运行基线，基线完成且无候选时提供「去第 3 步：生成与演化」与「生成单候选并评测」（有诊断时），已有提案时引导去「审批与建议」；演化页已启动 / 已物化时引导去审批。
- 报告章节组件保留：`ReportIssuesPanel`、`BaselineMetricsPanel`、`CandidateMatrix`、`ParetoPanel`、`ComparisonTable`、`RecommendationCard`、`CandidateDetailPanel`、`PostCheckPanel`、`CycleTimeline`；旧的 `CampaignBar` / 循环选择器已移除。
- 任务编辑面板支持同时修订 `split / rootCause / checks / calibration`（显示正例 / 反例预览），仅含占位检查的唯一任务也可编辑补充真实条件；历史基线下拉先按同一有效性条件过滤再取最近 20 条并标注所选运行；基线按钮 / 进度只受本循环作业驱动；删除按钮在目标循环有活动作业时禁用；场景详情与新建循环会话预览使用请求身份校验与按场景 / 会话管理的在途缓存（失败可重试，关闭后不串状态）；作业失败原因原样显示（`$&` / `$$` 不被替换展开）。
- OpenAI 兼容接口（`/v1/chat/completions` 与 `/v1/runs`）先完成请求结构、场景、图片解析 / 校验、会话状态与模型能力校验，再保存附件、创建会话或切换模型；被拒绝的请求不留下附件、空会话或模型变更。

## 实现取舍与偏差

1. 链路分析 / 反思 / 演化反思复用 `kernel.runIsolated` 的一次性隔离会话调用模型（不新增独立客户端），模型默认 `resolveModel(scenario)`；`resolveAnalysisModel` 预留独立配置入口，设置页未暴露。
2. 演化每个候选在全量任务上评估而非小批量抽样，保证 `perTask`、可行性与物化门禁使用同一结果；每个候选固定消耗 1 次 `evalRuns`（基线计入 `maxEvalRuns`）。
3. `EvolutionRun.fixtureSetIds` 与 `EvalRun.fixtureSetIds` 为 `Record<taskId, fixtureSetId>`（按任务隔离夹具，避免同工具同参数串味）。
4. 机械检查不改变评分器语义；阻断项只覆盖确定性高、低风险的规则，标题保留只做警告。
5. 工作基线按评测模式保存在 `workingBaselineRunIds`，每次晋升清空后需重跑；`baselineRunId` 作为上线前默认参照保持不变。历史基线切换仅接受同任务集已完成且无执行错误的运行，只影响当次报告展示，不改变工作基线或审批资格。
6. 改进循环不做旧 Campaign 数据迁移或兼容路由：旧 `campaigns/` 目录不读取，旧 `/api/evals/campaigns*` 返回 404，旧 `/evals/:stage` 阶段路由与 `CampaignBar` 移除；不保留隐式循环创建。
7. 删除循环保留诊断 / 任务集 / 提案记录；删除任务集不会自动解绑循环（后续复测按「任务集不存在」报错），删除诊断只清除循环的 `diagnosisId`。
8. 不包含：rubric / LLM-as-judge 检查、线上采样反馈、自动化 MCP 配置变更、多文件技能包候选（候选仍为单个 SKILL.md / 提示词文本）、场景任务集与全局任务集互相迁移。

## 测试与验收

- `pnpm typecheck` / `pnpm build`：通过。
- `pnpm test`：protocol 23 / runtime 161 / web 13。新增 / 更新：
  - `packages/runtime/test/evals-cycle.test.ts`（10 项）覆盖机械检查规则、显式循环创建（不隐式创建）、分析状态开始 / 中止 / 关联、任务集绑定与报告聚合、晋升与上线后复测、基线锁定 / 历史基线切换、演化接入循环与候选物化、候选机械检查阻断（不消耗运行）、驳回状态重置、诊断删除解绑、一循环一任务集 / 场景不一致、重命名 / 归档 / 放弃 / 重开 / 删除与只读校验、按 finding 建议计数。
  - `packages/runtime/test/evals-v2.test.ts`、`evals-phase2.test.ts`、`evals-phase3.test.ts`、`evals.test.ts`、`skill-overlay.test.ts` 保持通过。
- `node e2e/smoke.mjs`：325/325 通过（新增 / 替换改进循环检查：通用创建任务集不隐式创建循环、创建 / 列表 / 详情 404、PATCH 重命名与目标、空报告、无诊断不能建任务集、缺失会话分析 / 导入中止、分析并关联诊断、绑定唯一任务集且第二次 409、显式基线写入与报告指标 / 命中、单候选评测并进入报告与推荐、审批晋升与基线锁定、复测作业与 `post_check.run`、放弃 / 归档 / 重开 / 删除与只读 409、旧 `/api/evals/campaigns` 返回 404）。
- 浏览器 / demo 实例验证：`/evals` 新建循环表单创建并跳转 `/evals/cycles/:id/analyze`；分析 → 用任务草稿创建任务集 → 运行基线 → 生成单候选并评测 → 审批晋升 → 运行上线后复测；行内重命名、归档只读横幅 / 禁用按钮、重新打开、放弃后历史记录区展示与重新打开 / 删除；运行记录、诊断管理（关联循环链接）与导航面包屑渲染无报错。
