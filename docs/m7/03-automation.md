# M7.2 · 单循环自动推进任务书

**出口 G2**：人工指定会话与目标，点击一次即可走到“等待人工审批”或给出可核验的停止理由，不需要浏览器保持打开。自动流程调用现有动作，不绕过手工流程；首版最多尝试一个快速候选，不自动跑多代 GEPA。已有手工演化、检查点和重复失败复查继续可用。

## A01 · 自动推进协议与纯状态机｜协议代理

**落点**：`packages/protocol/src/index.ts` 导出新增 schema；主逻辑新建 `packages/runtime/src/evals/automation.ts` 和 `automation-store.ts`。建议将定义拆入独立文件再由现有入口导出，避免循环导入。现有 `EvalCycle.status` 仍表示业务状态；不能给它塞进一套队列状态，也不能用 `promoted` 表示最近一次自动任务成功。

### 建议契约（字段名冻结后发给 A02、D03、V03）

| 记录 | 必有字段与约束 |
|---|---|
| AutomationAttempt | `id, cycleId, scenarioId, requestId, revision, createdAt, updatedAt, initiatedBy, mode, policyRevision, state, step, budget, usage, replayMode`；可选 `sourceIssueId, jobId, diagnosisId, suiteId, suiteUpdatedAt, baselineRunId, proposalId, fullRunId, reasonCode, nextAction` |
| 运行快照 | 规范化来源会话+轮次/时间、目标摘要、任务修订、评分版本、模型、环境摘要、回放模式/夹具引用。未形成的证据留空；形成后绑定，不接受客户端指定“已通过”。 |
| StepReceipt | `attemptId, step, ordinal, operationKey, state, jobId?, resultRef?, reservedUsage, actualUsage?, startedAt?, settledAt?`。唯一键为 attempt+步骤+序号；恢复时沿用原键，不能按当前时间重建。 |
| 控制事件 | `automation.started / step_scheduled / step_completed / paused / stopped / cancelled / awaiting_approval / taken_over`；事件 ID 可去重，记录 actor、时间、原因和引用，不写提示词或日志正文。 |

`state` 建议 `queued / running / paused / stopping / stopped / cancelled / awaiting_approval / failed`；`step` 用 `analyze / prepare_suite / validate / baseline / quick / full / decide`。`paused` 等人工处理；`stopped` 为有依据的正常结束；`failed` 为系统无法完成。待审批是自动流程终点，用户后续审批仍归 cycle/proposal。一个 cycle 最多一个未结束 attempt；同一请求幂等。归档、放弃不可启动，重开后必须重新授权。已晋升循环可人工显式开启下一轮，不得复用上一轮审批依据。

### 决策顺序：纯函数 `decide(snapshot) → action | stop`

| 步骤 | 成功动作 | 异常或不满足条件 |
|---|---|---|
| 启动/每次续步 | 校验归属、授权、活动状态、当前修订、作业互斥、预算；冻结来源 | 来源缺失/范围不符/环境变化 → 暂停；不支持的操作 → 拒绝且零调用 |
| analyze | 复用明确绑定且来源匹配的诊断，或调用 `analyzeEvalCycleAsync` | 新目标和历史诊断关联不明 → 请人工选择；纯 MCP 根因 → 建议，不改技能；混合/不可行动 → 待确认 |
| prepare_suite | 已有绑定套件原样使用；无则 `createCycleSuiteFromDiagnosis` | 不覆盖人工题；无可观察结果、占位或草稿不完整 → 编辑任务 |
| validate | B02 校准、明确目标、可执行且有授权的精确回放；自动完整验收须有回归和独立留出 | 评分错判/缺回放/无有效 target/无回归或留出 → 暂停补题；不自动编造验收证据 |
| baseline | 复用同模式有效工作基线，否则整套跑一次；锁定基线 ID | 执行错误单列；全部可编辑目标满分 → `not_reproduced`，不生成；缺证据暂停 |
| 辅助模式终点 | 在基线可用后停止，给出建议 | 不进入 quick/full；手工选“继续改进”需新授权 |
| quick | 优先未满分 target，生成一个最小候选；只存草稿 | 机械检查失败、无提升、超时等分别停止；无自动重试。单题满分不代替全局结论 |
| full | 对**同一草稿**调用 `evaluateProposalAsync`，沿用快速模式、工作基线和夹具策略 | 候选被编辑、任务/环境漂移、回放失配 → 暂停，不偷换新实验。留出/回归失败只报未过门禁，不反馈给下一轮生成 |
| decide | 重新读取报告及审批资格，状态 `passed` 且证据仍有效 → `awaiting_approval` | 记录原因/可执行下一步。禁止调用 `approveProposal`，禁止写生效资源 |

新诊断通常不会自带独立留出。应允许绑定经人工确认、适用于该场景的预置评测包作为回归/留出来源，须记录版本和审核人，避免与 target 同源；没有包就停下。第一版可直接使用预先创建且合格的循环套件，不为跑通演示偷偷把同题复制成留出。若仅收到 `tool_failures` 且没有待改行为证据，优先路由建议，不自动消耗反思预算。

**验收**：纯函数表驱动覆盖每行成功和停止分支、旧数据、只读、重复命令、缺人工确认、两个回放模式、二次晋升。相同输入始终返回相同决定，不依赖 UI 轮询、系统时钟或随机数。

## A02 · 预算账本｜运行时代理

**落点**：新增 `evals/budget.ts` 与 store 测试；沿 `center.ts` 的 `completeModelText / executeSuiteRun` 接入。`kernel/sdk.ts` 的 `runIsolated().usage` 是可选的，不能只累加正式 EvalRun，否则诊断、反思和快验都会漏记。内核接缝不够时只在既有适配层扩展。

1. 分两个维度：单次 attempt、场景 UTC 日。建议的**离线试点初值**：并发自动 attempt 每场景 1；每轮最多 1 次新诊断、1 次反思、1 个候选、2 次正式套件执行（基线+全评）、1 次单题候选快验；整体运行上限 15 分钟，按真实任务量预估后配置。快验既有单题 90s、反思 45s、总计 150s 上限只可收紧。快验若需要另跑临时基线也要单独记账。付费 token/日限额**必须显式设置**，未设置禁止无人值守消费；不提供默认无限值。
2. 分清套件次数、隔离任务次数、上游请求次数与 tokens。一次隔离执行可能多次请求模型。发出每个可计费动作前先校验调用次数和时限，按可执行的上界预留；结束按唯一 receipt 核销，失败和取消也计入已发生用量。复用基线不重复扣；请求已发、结果未知时留住预留，明确标 `usage_unknown`，暂停后续。重复回调只能结算一次。
3. 明确硬限制：单靠结果回传 token 无法保证不超支。若适配层不能为每次模型请求约束输入、输出和工具循环上界，界面标明“事后计量”，不得承诺 token 硬封顶；要求硬上限的无人值守模式必须拒绝启动或使用经验证的提供方限额。次数、墙钟和队列前检查仍必须执行。不得为了验收将未知用量记 0。
4. 先做整步预估，剩余额度不足不开始全评；逐任务再查取消/时间和真实余量。单进程按场景串行更新账本，以账本为权威，不能由仍存在的草稿数推算支出。UTC 日按预留发生日结算，跨日新动作查新桶；删循环、改名、重启不能重获额度。暂停恢复延用原限额和已用额度；新 attempt 仍受每日限额。
5. 开始前展示可用上限、复用计划和不可估项。自动复测从独立授权动作扣每日额度，不得导致审批在未授权时触发付费。保留手工 GEPA 原有预算，不因接入本模块取消旧上限。

**验收**：假时钟+同步屏障验证刚好到限、差一个单位、两个并发申请最后一份额度、跨 UTC 日、缺 usage、重复核销、崩溃后未知结果、排队取消零消费、运行中取消实耗不丢。输出可核对逐步明细，账本合计等于明细，不重复统计聚合 usage。

## A03 · 队列外调度、取消与重启｜运行时集成代理

**必读**：`packages/runtime/src/evals/jobs.ts` 的 `enqueue/isInFlight/wait/cancel`；`runtime.ts` 的 `analyzeEvalCycleAsync`；`center.ts` 的 `reconcileInterruptedState / lockedBaseline / generateEvalCycleCandidateAsync / evaluateProposalAsync / pruneRuns`。

1. 新建 coordinator，由 runtime 注入已有服务动作。**禁止把总控作为一个 EvalJob 在内部 enqueue 并 await 子作业**：当前只有一条 Promise 链，这样会自锁。应在队列外读取快照、决定一步、写意图、最多排入一个现有 job，释放锁。在作业真正结束后按 attempt 修订再次调度。同步步骤也要记 receipt；循环有最大步数，不递归空转。
2. `jobId` 与 `operationKey` 在注册作业时一并持久化；解决“作业已保存但 attempt 未关联”的窗口。完成时校验 `jobId + operationKey + revision`；旧回调和重复事件无操作。已发出调用无可靠结果时转人工，不猜测成功也不自动重发。运行结果、夹具、审批、版本和未结束 attempt 引用都需要加入保留集合。
3. 服务启动顺序：现有 job 中断清理 → cycle 中断清理 → 恢复 release 意图（V02 后）→ 核对 receipt、预算、证据 → 标暂停或消费已确认完成的结果。默认重启**不发新的付费调用**，确认恢复后才继续。不得因历史 `running` 状态永久轮询。
4. 停止先持久化 `stopping` 和禁止续步，再取消子作业并传播 AbortSignal。`cancelled` 状态不等于 runner 已退出，必须确认 `isInFlight` 为假再解锁。排队取消不开模型，执行中取消不发布候选为通过。用户接管等收尾后才允许手动编辑；与修改任务、改目标、归档、删除、手动生成或审批争用时返回 409，明确“先停止并接管”。
5. 执行前后都比对场景权限、基线、工作区、评分版本、任务修订、夹具与目标摘要。内容变化时停止，保留可追溯旧结果；修题后从 validate 和新基线开始，不以旧快验继续。无 holdout 明细进入决策提示。既有逐任务评测/演化互斥不削弱。

**验收**：至少注入四个崩溃点（写意图后、job 保存后、模型返回未核销、结果落盘未续步）。每个案例重建服务，核对 receipt/调用计数/草稿/账本；无重复草稿、无额外消费、无永久阻塞。并排排一个正常手工作业，证明自动流程不会锁死队列。

## A04 · 内部接口与四阶段体验｜平台代理

- 新增 `GET /api/evals/cycles/:id/automation`；`POST /api/evals/cycles/:id/automation/{start,pause,resume,cancel,takeover}`，花括号表示各独立动作。start 输入 `requestId, expectedRevision, mode: assist|improve, budget, replayMode`，身份和实际来源由服务端生成。读取返回最新 attempt、步骤、活动 job、预算、停止原因和下一步，不返回原始快照；沿用 `/api/evals/jobs/:id` 查询子作业。无 attempt 的旧循环 GET 明确返回空值。
- `pause` 不再派新步骤，当前步完成后停；`cancel` 中断当前步并终止本次；`takeover` 取消自动续步，收尾完成转手工；`resume` 仅适用可恢复暂停且重新校验授权、余额和证据。界面要明确区别。浏览器刷新只读服务端，不重复提交 start。
- 触点：`runtime/src/types.ts`、`runtime/src/runtime.ts`、`server/src/app.ts`、`web/src/api.ts`、`web/src/evals/{jobs,nextAction}.ts`、新 `components/EvalAutomationPanel.tsx`、`pages/EvalsPage.tsx`、`i18n/zh.ts`。只做窄接线，保持四阶段路由和手动按钮。优先级：只读/接管收尾 → 正在推进 → 证据或预算阻塞 → 待决策 → 原手动建议。
- 示例提示：“已暂停：单独赋值也能通过 U01。未生成候选。查看反例并修题”；“快验通过，完整验收未通过。原版本未变”；“模型用量未知，已停止新调用”。展示当前步骤、已花费、预计下一步、来源和可操作按钮。任务卡不把超时显示为质量零分。

**验收**：`nextAction.test.ts`、`jobs.test.ts`、新增服务测试、`e2e/smoke.mjs` 代表流程和浏览器证据。覆盖双击、两个标签页、切循环时迟到响应、刷新、关闭浏览器、归档、重启、取消恢复、人工拒绝和再次评测。状态机没有审批或写生效目录的调用路径。G2 退回：禁新自动任务，结束在途，保留草稿和已核销账本，手工流程可继续。
