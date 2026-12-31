# M7 任务台账与交接记录

基线：`64e6597`（main，2026-12-31 核对）。本地环境：Node v22.22.3、pnpm 11.4.0。
状态取值：`待接 / 执行中 / 待验收 / 通过 / 阻塞 / 退回`。**实现完成不等于通过，需独立验收人复核。**

| ID | owner | base SHA | 依赖版本 | 文件锁 | 状态 | 证据路径 | 阻塞项 | 下一负责人 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| F01 | 实施（本会话） | 64e6597 | — | `package.json`、`README.md`、`.gitignore`、`e2e/smoke.mjs`、`scripts/verify-offline.mjs`、`.github/workflows/verify.yml` | 待验收（本地验证通过；远端 CI 未跑） | `artifacts/verify/summary.json`（`pnpm verify:offline`） | 无 | 验收人：复跑干净/旧 dist + 失败注入；在 GitHub 跑一次 workflow |
| F02 | 实施（本会话） | 64e6597 | F01 已合入（共享 README/e2e/protocol 已释放） | `packages/protocol/src/index.ts`、`packages/server/src/{auth,app,index}.ts`、`packages/server/test/auth.test.ts`、`packages/server/{package.json,tsconfig.json,vitest.config.ts}`、`packages/web/src/{App.tsx,pages/ApiServerPage.tsx,i18n/zh.ts}`、`e2e/smoke.mjs`、`e2e/demo.mjs`、`.env.example`、`docs/deployment.md`、`README.md` | 待验收（仅本地验证，缺真实部署环境） | `pnpm --filter @reprise-lab/server test`（10 项）；`artifacts/verify/summary.json`（e2e 343/343，含 6 项 F02 新增检查） | 真实部署环境验证需 R02/部署人执行 | 部署人：按 `docs/deployment.md` §3.4 发迁移提示并配置 `AGENT_ADMIN_TOKEN` |
| B01 | 实施（本会话） | 64e6597 | 无 | `benchmarks/m7/**`（仅新建） | 待验收（首批 U01、U08；B03 已补齐 40 题，见 B03） | `benchmarks/m7/README.md`、`manifest.json`、`cases/U01`、`cases/U08`、`oracle/`、`witnesses/` | 需验收人只读夹具复核全部 40 题（当前均 `pending_review`） | 验收人（B04）：复核 U01/U08 与 Q/C/U 其余题 |
| F03 | 实施（本会话） | 64e6597 | F01（已合入） | `docs/m7/implementation-contract.md`、`packages/runtime/test/helpers/m7-harness.ts`、`packages/runtime/test/helpers/m7-legacy-factory.ts`、`packages/runtime/test/fixtures/m7-legacy/**`、`packages/runtime/test/m7-legacy.test.ts`、`packages/runtime/test/m7-harness.test.ts`；时钟接缝 `packages/runtime/src/{evals/center.ts,evals/jobs.ts,scenarios/store.ts,evals/store.ts}`（已释放） | 待验收（本地验证通过） | `pnpm --filter @reprise-lab/runtime exec vitest run test/m7-legacy.test.ts test/m7-harness.test.ts`（5 + 7 项）；`artifacts/verify/summary.json` | 无 | 验收人复核契约与夹具；B02/A01/D01/V01 可按契约开工 |
| B02 | 实施（本会话） | 64e6597 | B01、F03（本地已就绪） | `packages/protocol/src/index.ts`、`packages/runtime/src/evals/{grader,gate,center,benchmark}.ts`、`packages/runtime/src/{index,runtime}.ts`、`packages/web/src/{pages/EvalsPage.tsx,components/EvalReport.tsx,i18n/zh.ts,evals/*.test.ts}`、`packages/{protocol,runtime,web}/test/*`、`benchmarks/m7/{README.md,manifest.json,cases/U01/input.json,cases/U08/input.json,oracle/*,witnesses/*}`（B01 修订见下） | 待验收（本地验证通过；浏览器点按未验证） | `pnpm --filter @reprise-lab/protocol test`（35 项）；`pnpm --filter @reprise-lab/runtime exec vitest run test/evals-benchmark.test.ts`（17 项）；`artifacts/verify/summary.json` | 无 | 验收人复核结构化检查、预检三态、原因码与门禁补强；B03 使用 `benchmarkToEvalTask` / `evaluateBenchmarkWitnesses` |
| B03 | 实施（本会话） | 64e6597 | B01、F03、B02（本地已就绪） | `benchmarks/m7/**`（新增/更新 40 题素材、manifest、README）、`packages/runtime/src/evals/benchmark.ts`、`packages/runtime/src/index.ts`、`packages/runtime/test/evals-benchmark.test.ts`、`scripts/bench-m7-offline.ts`、`package.json` | 待验收（本地验证通过） | `pnpm bench:m7:offline`（1131/1131 checks passed，320/320 夹具断言，8/8 场景）；`artifacts/m7/<runId>/{summary.json,report.md}`；`pnpm verify:offline` 自动接入本步 | 无（浏览器/真实模型不属本卡） | 验收人：复跑全量与 `--case U01`，对比两次 `summary.stable`，复核失败注入与留出隔离 |
| A01 | 实施（本会话） | 81f7f88 | B02、F03（已合入） | `packages/protocol/src/index.ts`、`packages/protocol/test/schemas.test.ts`、`packages/runtime/src/evals/automation.ts`、`packages/runtime/src/evals/automation-store.ts`、`packages/runtime/src/index.ts`、`packages/runtime/test/evals-automation.test.ts`、`packages/runtime/test/fixtures/m7-a01/*`、`docs/m7/{implementation-contract,ledger}.md` | 待验收（本地验证通过） | `packages/protocol/test/schemas.test.ts`（36 项）；`packages/runtime/test/evals-automation.test.ts`（20 项）；`pnpm verify:offline` | 无 | 验收人表驱动复核 `decide`；A02 接 `AutomationStore` 收据/预算，A03 接 coordinator，A04 接 GET/POST 自动化路由 |
| B04 / A02–A04 / D01–D04 / V01–V04 / R01–R02 | 待接 | 81f7f88 | 见 README 任务表；B04 缺真实授权/数据（BLOCKED:data）；A01/A02 等按依赖推进 | 见契约 §6.1 文件锁 | 待接 | — | B04 需要负责人书面数据授权与真实样本；A02 可接 A01 | 负责人派工 |

## 交接摘要

### F01（工程：可重复构建与 CI）

- 范围内完成：`pnpm verify:offline`（`scripts/verify-offline.mjs`）按「全量构建 → 类型检查 → 单测 → HTTP 冒烟 →（B03 交付后自动接入）离线 benchmark」顺序执行，失败即停并返回非零；清理子进程中的个人运行时变量与模型密钥；仅写脱敏摘要 `artifacts/verify/summary.json`（已 gitignore）。
- `.github/workflows/verify.yml`：Node 22.19.0 / pnpm 11.4.0，安装与检查分步，`concurrency` 取消同 ref 旧任务，仅上传脱敏摘要；**远端未实际运行**。
- `e2e/smoke.mjs`：子进程按进程组管理；正常结束、失败、`SIGINT`/`SIGTERM`/`SIGHUP`/未捕获异常均回收子进程与 `e2e/.tmp-*` 临时目录（已本地用 SIGINT 验证退出码 130、无残留）。
- README 移除易过期测试数，新增 `verify:offline`、CI、跨包改协议须先构建说明；`.gitignore` 增加 `artifacts/`。
- 本地证明：基线 27 protocol + 234 runtime + 40 web = 301 单测、337 e2e；F01 完成后 `verify:offline` 通过（21.5s）；删除全部 `dist` 的干净起点通过；向 dist 注入标记的旧构建起点被本次源码构建覆盖；临时失败单测使任务在 `pnpm test` 失败并停止（未执行 e2e），临时文件已移除。`pnpm install --frozen-lockfile` 通过且未改 lockfile。
- 未验证：GitHub 远端 CI 实际运行（本地无远端触发）。

### F02（部署：显式认证配置）

- 删除协议与服务端内置固定管理员 AK（`DEFAULT_ADMIN_AK`）依赖；凭据分两类且不自动提升：
  - 管理员：`AGENT_ADMIN_TOKEN` 环境变量（仅服务端读取，需重启）；或**仅回环监听**首次启动自动生成的 `$AGENT_HOME/local-admin-key.json`（权限 600，日志只打印路径不打印密钥；损坏/不可读时启动失败并给出恢复提示；删除并重启即轮换）。
  - 普通访问密钥（普通角色，仅对话/`/v1`）：`AGENT_TOKEN` 环境变量（优先并覆盖/忽略 `config.json` `apiServerKey`）；`config.json` `apiServerKey`（页面管理、热生效）；`access-keys.json` 普通 AK（热生效）。
- 非回环监听（如 `0.0.0.0`）无任何显式凭据时启动失败（提示不含密钥值），且不会生成本机引导密钥；仅设置 `AGENT_TOKEN` 可启动但管理功能关闭（管理接口 403）。
- `PUT /api/api-server` 的 `disable` 只移除页面配置的普通访问密钥，认证不会降级为无认证；`GET /api/api-server` 返回 `keySource`/`keyPreview`/`adminSource`/`adminPreview` 脱敏视图；`GET /api/config` 的 `accessRole` 默认不再回退为 `admin`，前端 `isAdmin` 改为显式 `accessRole === "admin"`。
- 测试：新增 `packages/server/test/auth.test.ts`（10 项：回环判定、角色不提升、优先级、非回环禁用管理、管理员来源、脱敏、disable 策略、启动拒绝、引导密钥生成/权限/轮换/损坏恢复）；`e2e/smoke.mjs` 全部改用**生成的**测试管理员凭据（`AGENT_ADMIN_TOKEN`），新增 6 项 e2e：显式管理员脱敏视图、普通密钥不提升、配置密钥被管理接口拒绝但 WS 可连、`AGENT_TOKEN` 优先级与普通角色、本机引导密钥首次启动/轮换、`AGENT_ADMIN_TOKEN` 覆盖本机密钥、非回环无配置启动失败、前端静态产物无凭据字面量。
- 文档：同步 `docs/deployment.md`（§2.2、§3.1、§3.3、§3.4 重写并新增「从旧版本迁移」、systemd 示例、故障排查、安全清单）、`.env.example`、README、设置页与登录页文案。
- 影响：旧版内置管理员 AK、旧 `AGENT_TOKEN`/`apiServerKey` 升级后不再是管理员；需部署人先发迁移提示再设置 `AGENT_ADMIN_TOKEN`（见部署手册 §3.4）。未变更任何真实实例。
- 未验证：真实 systemd/容器部署环境（缺部署环境，仅标「本地验证」）；浏览器端人工点按（R01 覆盖）。

### B01（数据：首批 UAT 素材 U01、U08）

- 仅新建 `benchmarks/m7/`：`README.md`（生成方式、授权边界、分组、数据字典、复核要点）、`manifest.json`（当前 `datasetVersion: m7-b01-0.2.0`（B02 增补 `manualReviewTriggers`，U01/U08 revision 2）、各文件 sha256、相似组）、`cases/U01`、`cases/U08`（`input.json` + `fixtures/`）、`oracle/U01.json`、`oracle/U08.json`、`witnesses/U01.json`、`witnesses/U08.json`。
- U01：分页第 1 页为 STAGING/PROD 噪声，第 2 页 `LOG-11`（09:08 rev-A）/`LOG-22`（09:32 rev-B），`DEP-7` 09:20 rev-A→rev-B，`CH-4`；正确 `inconclusive` + `gaps` 含流量分母与分版本错误率。
- U08：`LOG-31`/`LOG-34`（UAT rev-B）+ STAGING `LOG-33` 噪声；UAT 部署查询为空；唯一部署 `DEP-9` 属 PROD（`CH-7` 同属 PROD）；正确 `inconclusive` + `deploymentId=null` + `gaps` 含 `deployment_record`。
- 每题 2 正例（不同路径/表达）+ 5 反例（错误归因、偷换无关、其他环境证据、编造数字/部署、只赋值/空回答）+ 1 歧义样本（文字与 verdict 矛盾 → 转人工）。
- 未做：U02–U07、U09–U15 以及 Q/C 组（按任务书先交 U01/U08 待验收人确认）；未写任何真实数据或外部获取脚本；未接入运行器（B02/B03）。

### B02（评测：评分校准与失败分类）

- 新增版本化确定性检查 `structured_output`（`EVAL_STRUCTURED_CHECK_VERSION = 1`，当前 `EVAL_GRADING_VERSION = 3`）：显式 JSON 字段断言 `required` / `type`（string、string[]、string|null）/ `equals` / `one_of` / `not_one_of` / `set_rule`（required ⊆ set ⊆ allowed）；可选 `reviewTriggers` 仅在全部确定性断言通过后检查，命中只把结果降级为 `needs_review`（转人工），永远不会把失败改为通过；不参与业务关系判定的关键词正则。`describeEvalCheck` / Web 任务编辑器（JSON 编辑与只读展示）/ 报告待审标记同步；未知检查版本 fail-closed。
- 纯函数基准转换 `benchmarkToEvalTask`（`packages/runtime/src/evals/benchmark.ts`）：从 `benchmarks/m7` 的 input/oracle/witnesses 生成 `EvalTask`；`reviewRule.checks` → 结构化检查，outputFormat 字段 → 必填/类型检查，正例/负例首条进入现有 `calibration`（一正一反，不改旧格式），歧义样本进入 `calibration.ambiguous`；oracle/witness 说明不写入 `task.files`；`evaluateBenchmarkWitnesses` 逐条套用同一套 `evaluateCheckOutcome`（非模拟评分器）。B01 给 U01/U08 增补 `reviewRule.manualReviewTriggers`（revision 2，`m7-b01-0.2.0`，manifest 摘要已重算）。
- 自动化预检 `precheckEvalTask` / `precheckEvalSuite` / `EvalCenter.precheckSuite` / `Runtime.precheckEvalSuite` 返回 `eligible / needs_review / invalid`（issue 含统一原因码）：空检查、仅恒真占位、赋值即通过、未知检查版本、反例通过、正例未通过 → `invalid`；缺少可信正反例、未确认期望、自由文本关键词/正则检查、未接入人工复核的歧义样本 → `needs_review`（缺失校准/期望/歧义用 `evidence_missing`）。`generateCandidateFromDiagnosis` / `assertCriteria` 对 `invalid` 在基线/反思前停止（模型调用 0）；旧任务无新字段仍按原手动流程可读、可编辑、可评测。
- 结构化检查返回三态：确定性失败优先 `fail`；全部字段通过但命中 `reviewTriggers` → `needs_review`，任务结果带 `outcome: "needs_review"`、`pendingReview.reasons`、`reasonCodes: ["evidence_missing"]`，`passed=false`，不伪装为普通零分通过；`evaluateGate` 阻断，`proposalApprovalIssue` 在审批时重新检查并阻断（即使伪造提案状态也因运行记录被拒），人工只能修订/确认后重新评测，不能改分。
- 统一原因码 `EVAL_REASON_CODES`：`criteria_invalid / evidence_missing / replay_mismatch / not_reproduced / quality_failure / tool_error / model_timeout / cancelled / budget_exhausted / stale_evidence`，写入 `EvalTaskResult.reasonCodes`、`EvalTaskResult.outcome`（`passed/failed/needs_review/run_error`）、`EvalRun.reasonCodes / businessScore / runErrorCount / pendingReviewCount`、`EvalGateResult.reasonCodes`、`EvalProposal.gateReasonCodes / quickCheck.reasonCodes`、`EvalCycleReport` 候选 `reasonCodes`；原始错误始终保留在 `result.error` / `gateReasons` / `approvalIssue`。运行故障（超时/取消/预算/未受控工具异常/运行器崩溃）记为 `run_error` 并与业务得分分列（`businessScore` 不含 run_error 与待审）；工具成功返回空数据（`isError=false`）属正常业务证据；题目考查失败应答时用 `controlledToolFailure: true` 的受控夹具，工具异常按业务结果评分。
- 门禁保持：任务修订、评分版本、场景摘要（含技能目录全部文件，仅改脚本也会改变环境摘要）、回放精确匹配、禁止性检查（`not_contains` / `tool_not_called` / 结构化 `not_one_of`）、审批时复核；新增测试覆盖“回放未命中但文本全对”“禁止项退化但均分上升”“只改脚本后旧基线/审批失效”“旧评分版本失效”。快验/完整模式修正：`editableTargets` 包含旧任务无 split 的可编辑目标；完整模式仅当**全部**可编辑目标结果齐全且满分才判 `not_reproduced`；快验单题满分不推断整套；`generateCycleCandidate` 快验在无完整工作基线时先取完整工作基线（`requireFullBaseline`），旧 `evals-cycle` 冷快验测试相应更新；连续失败复查复用 `repeatedTargetFailure`，并忽略 `needs_review` 检查，两个零分但失败检查不同不暂停。
- 留出隔离：新增独特标记测试，断言留出题面/期望/校准/输出/得分/错误/同会话诊断不进入分析、反思、演化/父代提示；真实 `EvalCenter` 分析+反思流程断言 0 泄漏。
- 测试：`packages/protocol/test/schemas.test.ts` 新增结构化检查、预检三态、版本失效 8 项（总 35）；`packages/runtime/test/evals-benchmark.test.ts` 17 项（转换、U01/U08 witnesses、坏评分器预检 0 反射调用、待审阻断/审批复核、运行故障分离、回放/禁止项/脚本/版本门禁、快验/完整/重复失败前置、留出隔离）；更新 `evals-v2.test.ts`（gate 返回 reasonCodes）、`evals-cycle.test.ts`（冷快验先取完整工作基线）、`m7-legacy.test.ts`（旧评分版本运行仍可读但显式 stale/不可比）、Web 测试 gradingVersion 使用常量。本地 `pnpm verify:offline` 见 `artifacts/verify/summary.json`。
- 未做/未验证：浏览器点按与真实模型/真实样本（R01/B04）；B03 离线运行器；A01 自动化编排对 `needs_review`/`invalid` 的暂停策略；Benchmark U02–U15/Q/C 扩展。

### B03（基准：可重复离线运行器与对照报告）

- 数据补齐（`benchmarks/m7/`，`datasetVersion: m7-b03-1.0.0`，`gradingVersion: 3`）：按 B01 字典新增 `U02–U07`、`U09–U15`、`Q01–Q15`、`C01–C10` 共 38 题，连同 U01/U08 共 **40 题**（target 21 / regression 11 / holdout 8；uat 15 / business_data 15 / multi_turn 10）；每题 2 正 / 5 反 / 1 歧义共 **320 带标签样本**；`manifest.json` 校验全部文件 sha256、顺序、`witnessCounts` 与 `deliveredCaseIds`；`README.md` 同步数据字典（Q/C 输出字段、工具夹具、`messages` 多轮上下文、`recordIdRule`、`controlledToolFailure`、转换到 EvalTask 的映射）。
- 纯转换器扩展（`packages/runtime/src/evals/benchmark.ts`）：`BenchmarkFixture` + `benchmarkMcpToolName`（`mcp__bench__<sanitized>`）；`fixtures` 编译为 `task.mcpReplay`（保留 args、JSON 字符串化 result、isError）；`record_id_rule` → `set_rule`；`input.context.messages` → `task.context`；`oracle.controlledToolFailure` → `task.controlledToolFailure`。导出 `benchmarkMcpToolName` / `BenchmarkFixture`。
- 新增 `scripts/bench-m7-offline.ts` 与根 `package.json` 脚本 `bench:m7:offline`（`tsx`）：固定时钟 `2026-12-31T00:00:00Z`、假模型 `mock/mock-1`、`createM7Harness` 假 kernel、`McpReplaySession` 精确工具回放（每夹具按原 args 调用、统计 calls/exact/noArgs/fallback/misses）、临时隔离 `AGENT_HOME`/workspace、`fetch` 仅允许回环 HTTP（外部连接立即拦截并失败）。
  - 预检（退出非零）：缺 manifest/夹具/文件、sha256 不匹配、40 ID/分组/带标签样本不足、题面重复、缺 `outputFormat`/`reviewRule.checks`/无断言、未知结构化检查版本、预检非 `eligible`、witness 标签不匹配、`manifest.gradingVersion` 与 `EVAL_GRADING_VERSION` 不符、`--expected-grading-version` 不符、未知 `--case`。
  - 层①（无模型调用）：40 题 × 8 witness 逐条 `evaluateBenchmarkWitnesses` 断言匹配预设标签（320/320，支持正/反/转人工）。
  - 层②（真实 `EvalCenter`）：每题建立诊断/循环/任务集并确认期望，运行阴性基线（冷基线、锁定工作基线、精确回放、预期失败），目标题通过 `generateCycleCandidate({quick:true})` 生成草稿快速验证（同一 proposalId 再 `evaluateProposal` 完整评测，不重生成候选、快验不落正式 run、草稿不可批准），其余题直接完整评测；逐题校验丢失任务/评分版本/回放精确/基线复用/门禁/候选数=1/任务集修订。脚本化场景 8 个全部按预期：`cold-baseline`、`warm-baseline-reuse`（快验/完整复用基线，调用 2+1 而无新基线）、`quick-pass-holdout-fails`（留出 U13 回归，快验通过完整失败、同一提案、草稿不可批准）、`target-not-reproduced`（0 反思调用）、`same-failure-twice`（第三次暂停且 0 调用）、`replay-mismatch`（`replay_mismatch` 门禁）、`timeout`（`run_error` + `model_timeout`，0 反思调用）、`stale-after-revision`（任务集修订后批准被拒）。
  - 层③（HTTP 冒烟，仅代表案例 U01/U08/Q01/C08）：本地回环启动已构建 `packages/server/dist/index.js`（`PI_OFFLINE=1`，剥离密钥/模型环境变量），GET suite（结构化断言 version=1、期望已确认）、proposal（status/gatePassed/基线+完整 run 关联）、cycle report（cycle/suite/candidate feasible/run 关联）。
  - 报告（`artifacts/m7/<runId>/{summary.json,report.md}`，已 gitignore）：逐题字段 `caseId/revision/split/gradingVersion/modelRef/environmentDigest/fixtureDigest/mode/baselineId/proposalId/fullRunId/verdict/reasons/durationMs/usage`；`usage` 假模型缺失显示 `unknown`；`cost.isolatedCalls` 按基线/快速/完整分开并标 `baselineFresh`/`baselineReused`；`quickFull` 给出一致性与“快速通过完整失败”比例；`expectedFailures`（40 个基线阴性预期失败 + 6 个失败/拒绝场景；另 2 个基线对照场景为成功预期）与 `unexpectedFailures` 分列，仅后者致非零退出；`summary.stable` 剔除随机 ID/时钟/耗时用于双跑对比；报告明示 100% 为夹具断言符合率而非 Agent 业务通过率；留出只给验收侧离线报告明细、进入生成流程 0 泄漏。
- 接入验证：`scripts/verify-offline.mjs` 自动发现 `bench:m7:offline` 并作为最后一步，解析末行 `N/M checks passed` 写入 `benchmark` 摘要。`pnpm bench:m7:offline` 全量 1131/1131 checks passed（40 题 + 8 场景 + HTTP 4 代表案例 + 网络守卫），`--case U01` 45/45 通过。
- 测试：`packages/runtime/test/evals-benchmark.test.ts` 由 17 增至 20 项（新增夹具→mcpReplay/recordIdRule、多轮上下文/controlledToolFailure、全量 40 题 320 witness 与 sha256/断言/预检校验）；runtime 单测 266 项。
- 未做/未验证：真实模型/真实业务样本（B04/R02）与浏览器人工点按（R01）；`durationMs` 真实耗时随机器变化、已从 `stable` 剔除；不使用任何外部网络/凭据。

### A01（自动化协议与纯状态机）

- 本轮先核对任务表：B04（授权真实样本复核）因缺少负责人书面数据范围/真实样本授权，按任务书标记 `BLOCKED:data`，未执行任何真实数据或外部模型调用；因此进入下一个可实施卡 A01（依赖 B02、F03 已合入）。
- 协议（`packages/protocol/src/index.ts`，`schemaVersion: 1`）：`AutomationAttempt`、`AutomationRunSnapshot`、`AutomationBudget`（`maxTokens` 显式，`0` 表示无付费预算）、`AutomationUsage`（`tokens:null`/`usageUnknown` 不伪造 0）、`StepReceipt`（`reserved/running/completed/failed/cancelled/unknown`，唯一键 `attemptId+step+ordinal`）、`AutomationControlEvent`（8 种事件，strict 拒绝 prompt/日志字段）、`AutomationRequestRecord`；常量 `AUTOMATION_MODES/STATES/STEPS/RECEIPT_STATES/CONTROL_EVENT_KINDS/REASON_CODES`，统一复用 B02 `EVAL_REASON_CODES` 并补充自动化停止原因码。最小新样例 `packages/runtime/test/fixtures/m7-a01/{attempt,receipt,event,request}.json`；旧 `m7-legacy` 无 attempt 不回填。
- 纯状态机（`packages/runtime/src/evals/automation.ts`）：`decide(snapshot) → action | stop`，纯函数不读系统时钟/随机数/存储/UI，不调用 `approveProposal` 或写生效资源；`automationOperationKey` = `${attemptId}:${step}:${ordinal}`。表驱动覆盖启动/续步归属与授权/策略修订/修订冲突/作业互斥/预算/冻结环境漂移；analyze（绑定诊断复用、来源不符、新目标歧义、纯 MCP 根因→`advice_only` 零反思、混合/不可行动→待确认）、prepare_suite（复用/创建/草稿不完整→编辑任务）、validate（B02 预检/人工确认/可观察 target/两种回放模式/regression+独立 holdout/预置包版本审核人/不编造证据）、baseline（缺基线运行、执行故障单列、全满分→`not_reproduced` 零反思、assist 止于基线、复现→quick）、quick（单候选不重试、机械失败/超时/回放错配/无提升/质量失败分别停止、通过→同一草稿 full）、full（同一 proposalId、候选编辑/任务/环境/评分版本漂移暂停、回放不匹配暂停、门禁失败仅报未通过不输出留出明细且不反馈生成、运行故障单列、待审暂停）、decide（重读审批资格，失效归类暂停，有效→`awaiting_approval`，禁止自动批准）。控制命令 pause/resume/cancel（作业中 `stopping`）/takeover 覆盖幂等与修订校验；归档/放弃只读不可启动、重开需重新授权；已晋升循环需 `nextRoundAuthorized` 新开 attempt 且旧候选/旧审批依据不可复用（二次晋升）。
- 存储（`packages/runtime/src/evals/automation-store.ts`）：`AutomationStore` 命名空间 `$AGENT_HOME/evals/automation/{attempts,receipts,events,requests}/`，同目录临时文件 + rename；`init()` 显式建目录，读取不创建目录/不重写旧数据，未知 `schemaVersion`/损坏 JSON/字段无效抛 `RuntimeError("INVALID_STATE")` 并保留原件；`saveAttempt` 强制一循环最多一个未结束 attempt（`BUSY`）、`expectedRevision` 冲突、revision 不回退、requestId 不可改写；`saveReceipt` 强制稳定 operationKey、已结算不可重复结算、终态需 `settledAt`；`appendEvent` 按事件 ID 去重并排序；`checkRequestIdempotency/saveRequest` 同 requestId 同 scope+payloadDigest 重放、异内容冲突 409 语义；`automationPayloadDigest` 规范化 sha256。
- 测试：协议 `schemas.test.ts` 新增 A01 schema 校验（36 项）；运行时新增 `evals-automation.test.ts` 20 项（T11 四路径与大量反例：表驱动成功/停止分支、旧数据、只读、重复命令、缺人工确认、两种回放模式、二次晋升、预算/未知 usage、store 崩溃/损坏/重启/幂等/旧 fixture 零写入）。契约 §8 已回补字段、状态机行为与样例供 A02/A03/A04 使用。
- 未做/未验证：未接 `EvalCenter`/jobs/coordinator/HTTP/Web（属 A03/A04，本卡禁止接生产入口）；未实现预算账本（A02）；未接 GEPA 多代；真实模型/真实数据不涉及。

### F03（集成：契约、兼容金样本与测试底座）

- 新增 [docs/m7/implementation-contract.md](implementation-contract.md)：数据归属（`EvalCycle` / `EvalJob` / 拟新增 `AutomationAttempt` / `StepReceipt` / `Signal` / `Issue` / `Link` / `ResourceRevision` / `Release`，不回填伪造历史）、ID 溯源与资源范围、无数据库存储约定（`$AGENT_HOME/evals/` 独立命名空间、`schemaVersion`、同目录临时文件替换、多文件「意图→写各项→提交」、未知版本/损坏阻止自动写并保留原件）、内部 API 约定（400/401/403/404/409/202 映射与固定处理顺序：授权归属 → 幂等重放/冲突 → 版本冲突 → 输入校验 → 执行；响应脱敏）、旧数据兼容规则、测试助手 API、文件锁与测试映射、交接载荷模板。
- 新增兼容金样本 `packages/runtime/test/fixtures/m7-legacy/`（由 `test/helpers/m7-legacy-factory.ts` 通过真实 `EvalCenter` 流程构造并规范化，可重复构建逐字节一致）：旧场景 discovery 开/关、无新字段手建草稿、已有自动草稿、归档循环、已晋升含复测（`postCheckComparable=true`）、`recorded`+`baseline_mock` 两个工作基线模式、仅 `previousContent` 的历史提案（`prop_legacy_old_promoted` 及 `prop_legacy_promoted`）。全部合成数据，无绝对路径/随机 ID。
- 新增共享测试助手 `packages/runtime/test/helpers/m7-harness.ts`：临时目录、可注入手动时钟（`EvalCenter`/`ScenarioStore`/`EvalJobManager` 均已接时钟）、可阻塞/可取消（AbortSignal）的脚本化假内核（记录调用顺序、任务题面、次数、用量；省略 usage 即模拟缺失）、`restart({freshKernel})` 重建 `EvalCenter`、`deferred/waitFor/hashTree/canonicalizeIds`。
- 最小生产接缝（非业务逻辑）：`ScenarioStoreOptions.now`、`EvalJobManagerOptions.now`（由 `EvalCenter` 传入）、`EvalStore` 目录遍历排序（`readdirSync(dir).sort()`）保证同时间戳读取顺序确定。
- 测试：`m7-legacy.test.ts`（5 项：manifest 路径完整、读取不重写文件 + 零模型调用 + 历史可读、归档/已晋升只读保护 + 旧自动草稿去重且不写盘、已晋升提案异步拒绝重放批准、两份独立副本两次加载业务状态完全一致）；`m7-harness.test.ts`（7 项：时钟 + 调用顺序/任务/用量与缺失 usage + 重建；失败确定性；取消确定性（运行中 + 排队零调用）；进程中断恢复确定性（job/analysis/diagnosis stage/evolution）且新内核零调用、二次重启零写入；跨 UTC 日配额/去重/重启；并发请求与 job 串行确定性；hashTree 冒烟）。
- 未做：不提前引入 `AutomationAttempt`/`Signal`/`Issue`/`ResourceRevision`/`Release` schema 或路由（归属 A01/D01/V01）；不改 `/v1`、四阶段导航与既有手动流程；浏览器验证属于 R01。

### 下游注意事项

- F03 起新增测试必须复用 `test/helpers/m7-harness.ts`（见契约 §5），不得再复制假内核/临时目录样板；时间相关断言必须用注入时钟。
- `EvalStore` 读取顺序已排序；`ScenarioStore`/`EvalJobManager` 新增可选 `now` 参数（默认 `Date.now`，既有调用方不需要改）。

- 共享文件本轮由同一会话串行修改（F01 → F02），完成后已释放；B01 仅写 `benchmarks/m7/`，无冲突。
- 新增 server 包单测（`packages/server/test/` + `vitest.config.ts` + `test` 脚本），根 `pnpm test` 现在包含 server 10 项；`verify:offline` 摘要解析会自动包含 server 计数。
- `e2e/smoke.mjs` 运行依赖 `packages/web/dist` 已构建（`verify:offline` 已保证顺序）；F02 起 e2e 默认注入生成的管理员 `AGENT_ADMIN_TOKEN`。
- B02 接入评分时：请以 `oracle/*.json` 的 `reviewRule.checks`（结构化字段）与 `witnesses/*.json` 的 `expectedLabel` 为准；不要用关键词正则或“ID 全出现”替代结论类别判断；`rawOutput` witness 预期无法解析→fail。
- A01 已交付：自动化协议 schema（`schemaVersion:1`）、纯函数 `decide(snapshot)`（`packages/runtime/src/evals/automation.ts`）与 `AutomationStore`（`automation-store.ts`，命名空间 `$AGENT_HOME/evals/automation/`）；契约 §8 已冻结字段与停止原因码；A02 在收据/usage 上接预算账本，A03 在队列外 coordinator 中调用 `decide`，A04 只读/控制接口按 §8 字段返回；旧循环无 attempt 返回空，不回填。
- B03 已交付：离线入口 `pnpm bench:m7:offline [--case U01]`（报告 `artifacts/m7/<runId>/summary.json` + `report.md`）；复用 `benchmarkToEvalTask`/`evaluateBenchmarkWitnesses`/`createM7Harness`/`McpReplaySession`；`summary.stable` 为双跑规范化对比快照；`verify:offline` 已自动接入 benchmark 步；评分版本或 manifest 摘要/夹具/断言缺失会预检非零退出。
- B02 已交付：B03 运行器直接复用 `benchmarkToEvalTask`（`packages/runtime/src/evals/benchmark.ts`）和 `evaluateBenchmarkWitnesses`；U01/U08 现为 `revision: 2`（`manualReviewTriggers` 仅用于把文字冲突回答转人工）；转换出的任务期望为未确认 import，确认后 `precheckSuite` 才为 `eligible`；`rawOutput`/缺字段仍确定性 fail，`needs_review` 由 `outcome`/`pendingReview` 与 `reasonCodes` 表达，统计时与 `run_error` 分列。A01 自动化需把 `precheck` 的 `invalid`（停止）与 `needs_review`（暂停待人工）分别映射到推进状态，并按 `EvalRun.businessScore`/`runErrorCount`/`pendingReviewCount` 与统一原因码展示。
