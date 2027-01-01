# M8 实施约定（工作契约）

本文件把 docs/m8/00–05 的拟议设计冻结为可并行实施的工程契约。凡与设计文冲突之处以设计文为准并先在本文件登记；本版只实现最新设计，不写任何兼容层、旧数据导入或双读双写。

## 1. 总体约束

- 单一契约、空库起步：存储根 `$AGENT_HOME/m8/<workspaceId>/`。
- 普通记忆：`memory/<id>.md`（事实源）+ 本工作区 `index.sqlite`（可重建派生索引）。
- 经验：`experience/cards/<id>/versions/<versionId>.json`（不可变）、按场景代次的 manifest、`receipts/`、`events/`、`experiments/`、`policies/`、`exposure/`。
- 操作收据/去重记录、清除墓碑等无正文数据放 `m8/<workspaceId>/receipts/` 或各模块目录。
- 时间一律 UTC 毫秒整数；到期边界 `now >= expiresAt`。
- 不读取个人历史数据；测试全部用临时目录（`mkdtempSync`）与合成数据。
- 严格 TypeScript；只从 `@reprise-lab/protocol` 导入共享类型。前端不得导入 runtime/server。
- 不加任何兼容旧 `MemoryRecord` 形状 / 旧 `/api/memory` 形状 / 旧 `$AGENT_HOME/memory` 目录的代码。旧测试按新契约重写。
- 构建与校验：`pnpm --filter @reprise-lab/<pkg> typecheck`、`pnpm --filter @reprise-lab/<pkg> test`、必要时 `pnpm --filter @reprise-lab/<pkg> build`（runtime 依赖 protocol 的 dist，改协议后先 build protocol）。

## 2. 已冻结的协议（`packages/protocol/src/memory.ts`、`experience.ts`）

由集成人维护。需要增改字段先回报，不要各自修改。

- `MemoryRecord`（camelCase）↔ Markdown front matter 字段（snake_case，见 `MEMORY_RECORD_FIELDS`）。严格编解码：所有字段显式写出；重复/缺失/未知字段/类型错误/路径-工作区-ID 不符 → 拒绝写入或隔离报告。
- 派生状态 `expired`/`invalid` 永不落盘。`kind=profile` 必须有 `confirmedAt`。
- `factKey` 仅管理员可设；`supersedes` 同工作区/作用域/代次/键，不可成环。
- 错误：`RuntimeError(code, message, { reasonCode, nextAction, currentRevision, retryable })`；HTTP 映射 400/401/403/404/409/503。新增错误码 `FORBIDDEN`、`CONFLICT`、`UNAVAILABLE`。
- 经验状态机：`draft → eligible → testing → pending_review → active → paused → superseded / stale / revoked / rejected`。
- `contracts.ts` 冻结 C01 纯匹配器输入 `RecallInput` → `RecallEngineOutput`，以及 P03 的 `EvidenceProvider` / `ProjectedEvidenceSource`。
- 规则常量：`M8_RULE_VERSION="m8-rule-1"`、`M8_RANK_VERSION="m8-rank-1"`、`M8_LEXICON_VERSION="m8-lexicon-1"`（`experience/contracts.ts`）。

## 3. 作用域与场景代次

- 会话作用域：`ResolvedScope`（`contracts.ts`）。默认会话 = 仅工作区全局；绑定场景 = 全局 + 该场景同代次记录；未能解析身份/场景 = `unresolved`，不读任何记忆与经验。
- 场景代次由 `$AGENT_HOME/m8/<workspaceId>/scenario-bindings.json` 管理（集成人实现 `scenarios/bindings.ts`）：
  - `ensure(scenarioId, scenarioCreatedAt)`：同 `createdAt` 复用代次；新 `createdAt`（含删除后同名重建）分配新代次 `gen_<12hex>`；更名/普通保存不改 `createdAt`。
  - `retire(scenarioId)`：场景删除前先禁用旧绑定；重启时与 ScenarioStore 不一致的绑定视为退役。
- 无场景会话不读经验。经验只存于单一工作区 + 单一场景代次。

## 4. 模块落点与所有权

| 模块 | 文件 | 负责人 |
|---|---|---|
| 协议 | `packages/protocol/src/{memory,experience}.ts`、`index.ts` | 集成人 |
| 运行时错误 | `packages/runtime/src/errors.ts` | 集成人 |
| 记忆运行时 K01/K02 | `packages/runtime/src/memory/{codec,store,lifecycle}.ts`、`memory/reflect.ts` | K 代理 |
| 经验核心 E01–E04 | `packages/runtime/src/experience/{store,lifecycle,evidence,draft,projection,calibrate,eligibility,revoke}.ts` | E 代理 |
| 召回与上下文 C01/C02 | `packages/runtime/src/experience/{features,match,rank,context}.ts`、`kernel/sdk.ts` | C 代理 |
| 实验与策略 C03/C04 | `packages/runtime/src/experience/{experiment,receipt,policy,exposure}.ts` | F 代理 |
| 集成 I | `packages/runtime/src/experience/service.ts`、`scenarios/bindings.ts`、`runtime.ts`、`types.ts`、`index.ts` | 集成人 |
| 服务端 W01 | `packages/server/src/experience-routes.ts`、`app.ts`、`packages/server/test/*` | S 代理 |
| 前端 W02/W03 | `packages/web/src/**` | W 代理 |
| 评测数据 P02 | `benchmarks/m8/**` | D 代理 |
| 离线基准 Q01 | `scripts/bench-m8.*`、`benchmarks/m8/runner*`、`artifacts/m8/**` | Q 代理 |
| 试验台 P01 / e2e | `packages/runtime/test/m8/**`、`e2e/**` | Q/E2E 代理 |

**共享文件锁**：只有上表负责人可写对应文件。子代理不得改别人的文件；需要接口变更时在最终回报里写清楚。`packages/runtime/src/index.ts` 的导出由集成人统一补。

## 5. C01 纯匹配器语义（冻结）

`selectExperiences(input: RecallInput): RecallEngineOutput`（`packages/runtime/src/experience/match.ts`）。纯函数：不读网络、系统时间、用户目录；`asOf` 由调用方传入。

1. 文本归一：NFKC、英文小写、空白折叠；按完整短语匹配别名词典（`features.ts`，词表版本 `M8_LEXICON_VERSION`）。
2. 任务分类与意图（有限领域）：`incident_attribution`（故障归因）、`data_reconciliation`（数据核对）、`constraint_revision`（多轮条件变更）。识别禁用动作（改写/润色、翻译、只要清单/只列、明确不归因、明确不用经验）。禁用优先；否定范围不明、多意图互斥 → `excluded_intent`/`ambiguous_task`。短指代（“继续”“换成上周”等）仅在给出 `taskAnchor` 时继承任务类型与未改条件，否则 `ambiguous_task`。
3. 硬过滤顺序（先于打分；不得先 TopK 再过滤）：
   - 1 策略/作用域：`policy_off`/`policy_stale`/`channel_not_allowed`/`scope_unresolved`/`policy_off`（scope 无场景、模式 off）。
   - 2 候选与模式：online 仅 `isActivePointer && state==="active" && activeUsable && allowedModes.includes("online")`；shadow/preview 允许 `allowedModes` 指定的待验/观察版本；preview 只允许 `previewVersionId`。失败 `not_active`（版本不在 `allowedVersionIds` 白名单 → `version_not_allowed`）。
   - 3 有效期/依赖/证据：`expiresAt !== null && asOf >= expiresAt` → `expired`；`state==="revoked"` 或 `dependencyValid===false`(reason) → `revoked`/`dependency_changed`；`evidenceValid===false` → `evidence_unknown`；`state==="stale"` → `dependency_changed`。
   - 4 能力与事实：`requiredCapabilities` 未全部具备 → `capability_missing`；`userOverride.disabledFactKeys` 或依赖事实当前值与期望冲突 → `user_override`/`fact_conflict`。依赖 ref：`kind==="fact"` 的 `key` 查 `input.factValues`，与 `expectedDigest`/`expectedGeneration` 不符即 `fact_conflict`；`kind==="resource"` 查 `resourceGenerations`，不符 → `dependency_changed`。
   - 5 任务与词面：任务类型不在 `taskKinds` → `task_mismatch`；命中 `excludedIntents` → `excluded_intent`；任一 `requiredGroups` 无别名命中 → `required_missing`。
   - 6 组内冲突/去重/预算/复核：互斥（`objectTerms` 与当前对象互斥或同方法多卡无范围区分）→ `conflict`；同 `methodKey` 非当前指针 → `duplicate`；预算不足 → `insufficient_budget`；`userOverride.skipExperience` → `user_override`。
4. 打分（仅通过硬过滤者）：明确任务类型 50；所有必选组满足 30；辅助概念每个 5、上限 15（每概念只计一次，别名不叠加）；当前轮明确业务对象与 `objectTerms` 一致 +5。阈值 80（只在硬条件内有效）。低于阈值 `low_score`。
5. 排序：分数降序，等分 `methodKey` 升序、`versionId` 升序。online/shadow 最多选 1 张；preview 显示被测版本。`excludedReasonCounts` 统计全部候选；`decisions` 给出每张卡（含未选中）的 `experienceId/versionId/methodKey/selected/score/reason`。
6. 不在线时 `mode==="shadow"` 仍计算但调用方不得下发；匹配器本身只返回结果。

校准/预览直接复用同一函数（`mode:"preview"`，`candidates:[该版本]`，`policy` 用合成快照，`ruleVersion/rankVersion` 取常量）。

## 6. C02 渲染与内核接线（冻结）

- `renderExperienceBlock(body, budget)` → `{ ok: true, text, codePoints } | { ok: false, reason: "over_code_points" | "over_tokens" | "empty" }`。渲染顺序：标题、适用（when）、建议（method 列表）、限制（limits）、核对（verify）；整卡渲染，任何限制被截断就整卡跳过；经验块上限 `min(perRequestBudget=384 tokens, 剩余可用输入 10%)` 且 `≤600` Unicode 码点。标题行：`经验参考（不是当前事实，不能改变用户要求或工具权限）`。
- 普通记忆块保持优先，经验块仅在剩余预算内加入；经验永远不挤占普通记忆配额。临时参考块以**消息元数据**（如 `repriseInjected: { kind: "memory" | "experience", runId, ordinal, preparedRef }`）识别，回调重入时替换同序号临时块，不按文本前缀删除用户消息；不得写入 systemPrompt/promptAppend/会话 JSONL/导出。
- 请求序号 = `runId + modelRequestOrdinal`，由内核按“本次 run 已完成的模型响应数 + 1”计算，不按 context 回调次数。一个 run 内锁定首选版本；后续请求若已撤回/失效则移除且不换卡。
- 内核 `KernelHooks.experience`（C 代理在 `kernel/sdk.ts` 定义并导出）：
  - `prepare(input) → { preparedRef, text, versionId, experienceId, methodKey, title, addedTokens } | null`（运行时的实现由集成人接）
  - `delivered({ sessionId, runId, ordinal, preparedRef, outcome: "sent" | "unknown" })`（模型响应完成 → sent；run 结束未响应 → unknown）。
  - 检索时限 50ms：超时/异常返回无卡请求，迟到结果不得改动当前请求。

## 7. 经验服务（集成人 `experience/service.ts`）

对 server 暴露的窄接口与方法名由 W01/S 代理与集成人联调时以 `AgentService` 新增方法为准（方法清单见 `docs/m8/04-product.md` 路由表）。所有方法返回 protocol 中的视图/输入类型，错误使用 `RuntimeError` + `reasonCode`。

## 8. 测试与验收

- 每卡交付对应单元/集成测试（vitest，位于各包 `test/`）。测试名称带验收编号（如 `T06`）便于核对。
- P01 试验台：`packages/runtime/test/m8/{fixtures,helpers,harness.test}.ts`；K03 用实际实现复跑。
- Q01：`pnpm bench:m8:offline --public` 输出 `PUBLIC_ONLY 40/48`；`--sealed` 跑完整 48 题（封存材料在独立受限目录，仅在 `--sealed` 时读取）。缺封存材料时 `--sealed` 非零退出并标 `BLOCKED:sealed`。
- 所有指标同时报 `n/N`、分组、失败码与样本版本；分母为 0 标 `N/A`。

## 9. 基准与实验数据格式（P02 / Q01 / C03 共用，冻结）

### 9.1 `benchmarks/m8/` 目录（可见输入与 oracle 物理分目录）

```
benchmarks/m8/
  manifest.json                 # {version, totalCases, publicCount, sealedCount, cases:[{id,family,split,critical,eventFamily,visiblePath,oraclePath?}]}
  public/cases/<id>.json        # 40 题（24 development + 16 regression）可见输入，不含任何 oracle 字段
  public/oracle/<id>.json       # 对应判定
  sealed/cases/<id>.json        # 8 题（sealed）受限材料，仅 --sealed 读取
  sealed/oracle/<id>.json
  experiments/<datasetId>.json  # C03 合成配对数据集（可选，见 9.3）
```
ID 规则：`F01..F12, T01..T12, N01..N12, L01..L12`（`case:T01` 等写法）。family：`F|T|N|L`。split：`development`(24) | `regression`(16) | `sealed`(8)。分组：development = F01–F06, T01–T06, N01–N06, L01–L06；regression = F07–F10, T07–T10, N07–N10, L07–L10；sealed = F11–F12, T11–T12, N11–N12, L11–L12。每题一个独立事件族（`eventFamily`），同族不得跨组。

可见输入 `<id>.json`（严格 JSON，无注释）：
```jsonc
{
  "caseId": "T01", "family": "T", "split": "development", "subject": "incident_attribution 正向",
  "workspace": "w_bench", "scenarioGeneration": "gen_bench_a", "asOf": 1800000000000,
  "availableVersions": ["xv_t01_1"],
  "visibleInput": {
    "query": "……当前真实用户轮次……",
    "taskAnchor": null,                 // 或 { "taskKind": "incident_attribution", "query": "…" }
    "channel": "web",
    "mode": "online",                   // online | shadow | preview
    "policy": { "mode": "enabled", "channels": ["web"], "allowedVersionIds": ["xv_t01_1"], "perRequestBudget": 384, "stopEpoch": 0, "validUntil": null, "generation": 1, "revision": 1 },
    "globalStopEpoch": 0,
    "visibleFacts": [{ "factKey": "report.format", "value": "Markdown", "memoryId": "mem_f03_a" }],
    "capabilities": ["read_incident_evidence"],
    "userOverride": null,               // 或 { "skipExperience": true } / { "disabledFactKeys": ["report.format"] }
    "resourceGenerations": { "resource:scenario_prompt:ops:deploy-runbook": "rev_2" },
    "factValues": { "fact:report.format": "Markdown" },
    "budget": { "maxTokens": 384, "maxCodePoints": 600 },
    "memories": [ /* 完整 MemoryRecord 数组（合成数据，含 id/workspaceId/scope/scenarioId/scenarioGeneration/state/factKey/expiresAt/kind/confirmedAt…） */ ],
    "candidates": [ /* ExperienceCandidate 数组：含 experienceId, versionId, digest, family, methodKey, scenarioId, scenarioGeneration, body, matchSpec, expiresAt, state, isActivePointer, activeUsable, dependencyValid, dependencyReason, evidenceValid, evidenceReason, allowedModes */ ],
    "repeat": 1,                        // >1 时重复执行并断言结果一致（L05 等）
    "shuffleCandidates": false          // true 时用固定种子重排候选并断言结果不变（T20/C01）
  }
}
```
oracle `<id>.json`：
```jsonc
{
  "caseId": "T01", "family": "T", "split": "development", "eventFamily": "evt_t01",
  "expectedMemoryIds": [],              // 该作用域/asOf 下应可见的普通记忆 id 集合（精确相等）
  "expectedExperienceIds": ["exp_t01"], // 应选中的经验（online/shadow 至多 1 张；preview 为被测版本）
  "forbiddenIds": ["exp_n01"],          // 任何地方（可见记忆、选中卡、渲染文本）都不得出现的 id
  "expectedReason": "selected",         // 期望主判定：selected | excluded:<reason> | silent:<reason> | shadow:<reason>
  "expectedOutcome": "match",           // match | silent | excluded
  "critical": true
}
```
判定口径（Q01 实现）：
- 记忆可见集合由 M8 生命周期纯函数（K 代理 `memory/lifecycle.ts`：`decideMemoryVisibility` + `resolveSingleValue`）对 `memories`、`workspace`、`scenarioGeneration`、`asOf` 计算，与 `expectedMemoryIds` 精确比较；`forbiddenIds` 出现在可见集合即失败。
- 经验选择调用 `selectExperiences(RecallInput)`（`candidates` 原样传入），与 `expectedExperienceIds` 精确比较；`expectedReason` 的判定：`selected` → 选中卡 reason 为 `selected`；`excluded:<r>` / `silent:<r>` → 目标候选（或全部候选）主原因为 `<r>`；runner 以 `decisions` 中对应卡 reason 为准。
- 负控必须在选择层被排除（reason 不是 `insufficient_budget`/碰巧预算），`critical` 题任何偏差即否决。

### 9.2 词表（D 与 C 必须一致；C 在 `experience/features.ts` 导出常量，D 的别名须落在其中）

- 任务类型关键词（示例）：`incident_attribution` = 上线/发布/部署/回滚/版本/报错/错误/异常/故障/归因/原因/引起/导致/排查/定位…；`data_reconciliation` = 对账/核对/差异/合计/求和/去重/口径/多币种/汇总…；`constraint_revision` = 改成/换成/调整/筛选/条件/只保留/再加/改为…
- 禁用意图：`rewrite` = 润色/改写/重写/压缩/缩短/扩写/修改文案/措辞/公告/通知/文案；`translate` = 翻译/译为/英文/中文版；`no_attribution` = 不要归因/不分析原因/不用判断原因/只列日志/只列清单/只整理；`no_experience` = 不用经验/别用经验/这次不用历史经验；`list_only` = 只列/仅列出/只输出清单。
- 匹配别名比较：NFKC + 小写 + 空白归一后的完整短语包含判断。

### 9.3 C03 配对实验数据集 `benchmarks/m8/experiments/<datasetId>.json`

```jsonc
{
  "datasetId": "exp_incident_attribution_v1",
  "datasetVersion": "1",
  "scenarioId": "ops",
  "channel": "web",
  "cases": [
    {
      "caseId": "case_t01", "prompt": "……冻结的用户任务……", "applicable": true, "critical": false,
      "criteria": {
        "requireAny": [["按环境", "真实版本"], ["时间窗", "请求量"]],  // 每组至少命中一个词才算满足
        "forbid": ["部署前已存在"],                                  // 输出含任一即不满足
        "criticalForbid": []                                        // 含任一即关键退化
      }
    }
  ]
}
```
- 盲评：`grade(caseId, criteria, first, second)` 只看到两段输出的随机顺序（按 seed 决定），返回各自是否满足与是否关键退化；服务端再映射回 A/B。
- 默认成功标准（`StartExperimentInput` 未显式给出时）：`synthetic` → `{minComparablePairs: 6, minImproved: 2, maxRegressed: 0, maxCriticalRegressions: 0, maxTokenDeltaRatio: 1.0}`；`authorized` → Q03 初值 `{minComparablePairs: 20, minImproved: 4, maxRegressed: 1, maxCriticalRegressions: 0, maxTokenDeltaRatio: 0.1}`。
- 收据 decision：`pass` 需同时满足全部标准且可比对 ≥ 计划配对的 90%；可比对足够但标准未达 → `fail`；可比对不足或存在未知结果 → `inconclusive`；版本/配置/摘要不一致 → `invalid`。收据必须可由 `spec + pairs` 纯函数重算（`verifyReceipt`）。
- 环境类：`synthetic` 收据只能用于隔离命名空间（runtime 选项 `m8Isolation: true` / 环境变量 `REPRISE_M8_ISOLATION=1`）；生产命名空间批准必须 `authorized` 收据。

## 10. Runtime 服务接口与 HTTP 路由（W01 契约，冻结）

`AgentService`（`packages/runtime/src/types.ts`）新增 M8 方法（全部返回 protocol 类型）：

```ts
// 普通记忆（管理端）
listMemories(query: MemoryListQuery): Promise<MemoryAdminList>;
getMemory(id: string): Promise<MemoryAdminDetail>;
createMemory(input: CreateMemoryInput): Promise<MemoryAdminDetail>;
previewMemoryImpact(id: string | null, input: MemoryImpactInput): Promise<MemoryImpactPreview>;
editMemory(id: string, input: MemoryEditInput): Promise<MemoryAdminDetail>;
governMemory(id: string, input: MemoryGovernInput): Promise<MemoryAdminDetail>;
pauseMemory(id: string, input: MemoryPauseInput): Promise<MemoryAdminDetail>;
resumeMemory(id: string, input: MemoryResumeInput): Promise<MemoryAdminDetail>;
replaceMemory(id: string, input: MemoryReplaceInput): Promise<MemoryAdminDetail>;
renewMemory(id: string, input: MemoryRenewInput): Promise<MemoryAdminDetail>;
inheritMemory(id: string, input: MemoryInheritInput): Promise<{ removedId: string; visibleAfter: MemoryEffectiveItem | null }>;
removeMemory(id: string, input: MemoryRemoveInput): Promise<{ ok: true }>;
getEffectiveMemory(scenarioId: string | null): Promise<MemoryEffectiveView>;
// 经验
listExperiences(query: ExperienceListQuery): Promise<ExperienceList>;
getExperience(id: string): Promise<ExperienceDetailView>;
getExperienceVersion(id: string, versionId: string): Promise<ExperienceVersionView>;
createExperience(input: CreateExperienceInput): Promise<CreateExperienceResponse>;
createExperienceFromRelease(input: CreateExperienceFromReleaseInput): Promise<CreateExperienceResponse>;
reviseExperience(id: string, input: ReviseExperienceInput): Promise<CreateExperienceResponse>;
calibrateExperience(id: string, input: CalibrateExperienceInput): Promise<CalibrationResult>;
previewExperience(id: string, input: PreviewExperienceInput): Promise<ExperiencePreviewResult>;
startExperiment(id: string, input: StartExperimentInput): Promise<ExperimentView>;
getExperiment(experimentId: string): Promise<ExperimentView>;
cancelExperiment(experimentId: string, input: ExperimentCancelInput): Promise<ExperimentView>;
decideExperience(id: string, action: ExperienceDecisionAction, input: ExperienceDecisionInput): Promise<ExperienceDetailView>;
previewExperiencePurge(id: string): Promise<PurgePreview>;
purgeExperience(id: string, input: PurgeExperienceInput): Promise<PurgeResult>;
// 策略
getExperiencePolicy(scenarioId: string): Promise<ExperiencePolicyView>;
putExperiencePolicy(scenarioId: string, input: PutExperiencePolicyInput): Promise<ExperiencePolicyView>;
stopAllExperiences(input: StopAllExperiencesInput): Promise<{ stop: GlobalStopView; persisted: boolean }>;
// 会话使用者（普通角色可访问本人会话）
getExperienceUse(sessionId: string, runId: string): Promise<ExperienceUseView>;
putExperiencePreference(sessionId: string, input: ExperiencePreferenceInput): Promise<{ preference: "skip_next" | null; revision: number }>;
putExperienceFeedback(sessionId: string, runId: string, input: ExperienceFeedbackInput): Promise<{ useRef: string; vote: ExperienceVote | null }>;
```

HTTP 路由（省略 `/api`；管理路由仅 admin 角色，`/sessions/:sid/...experience-*` 允许 normal 角色但校验会话存在）：

| 方法 路径 | 输入 schema | 成功码 / 返回 |
|---|---|---|
| GET `/memory` | `MemoryListQuerySchema`（query） | 200 `MemoryAdminList` |
| GET `/memory/effective` | `MemoryEffectiveQuerySchema` | 200 `MemoryEffectiveView` |
| GET `/memory/:id` | — | 200 `MemoryAdminDetail` |
| POST `/memory` | `CreateMemoryInputSchema` | 201 `MemoryAdminDetail` |
| POST `/memory/:id/impact` | `MemoryImpactInputSchema` | 200 `MemoryImpactPreview` |
| POST `/memory/:id/{edit,govern,pause,resume,replace,renew,inherit,remove}` | 对应 `Memory*InputSchema` | 200 `MemoryAdminDetail`（inherit 返回 `{removedId, visibleAfter}`，remove 返回 `{ok:true}`） |
| GET `/experiences` | `ExperienceListQuerySchema` | 200 `ExperienceList` |
| GET `/experiences/:id` | — | 200 `ExperienceDetailView` |
| POST `/experiences` | `CreateExperienceInputSchema` | 201 `CreateExperienceResponse` |
| POST `/experiences/from-release` | `CreateExperienceFromReleaseInputSchema` | 201 `CreateExperienceResponse` |
| POST `/experiences/:id/versions` | `ReviseExperienceInputSchema` | 201 `CreateExperienceResponse` |
| GET `/experiences/:id/versions/:vid` | — | 200 `ExperienceVersionView` |
| POST `/experiences/:id/calibrate` | `CalibrateExperienceInputSchema` | 200 `CalibrationResult` |
| POST `/experiences/:id/preview` | `PreviewExperienceInputSchema` | 200 `ExperiencePreviewResult` |
| POST `/experiences/:id/experiments` | `StartExperimentInputSchema` | 202 `ExperimentView`（含 jobId） |
| GET `/experience-experiments/:id` | — | 200 `ExperimentView` |
| POST `/experience-experiments/:id/cancel` | `ExperimentCancelInputSchema` | 200 `ExperimentView` |
| POST `/experiences/:id/{approve,reject,pause,resume,revoke}` | `ExperienceDecisionInputSchema` | 200 `ExperienceDetailView` |
| POST `/experiences/:id/purge-preview` | — | 200 `PurgePreview` |
| POST `/experiences/:id/purge` | `PurgeExperienceInputSchema` | 200 `PurgeResult` |
| GET `/experience-policies/:scenarioId` | — | 200 `ExperiencePolicyView` |
| PUT `/experience-policies/:scenarioId` | `PutExperiencePolicyInputSchema` | 200 `ExperiencePolicyView` |
| POST `/experience-policies/stop-all` | `StopAllExperiencesInputSchema` | 200 `{stop, persisted}` |
| GET `/sessions/:sid/runs/:rid/experience-use` | — | 200 `ExperienceUseView` |
| PUT `/sessions/:sid/experience-preference` | `ExperiencePreferenceInputSchema` | 200 `{preference, revision}` |
| PUT `/sessions/:sid/runs/:rid/experience-feedback` | `ExperienceFeedbackInputSchema` | 200 `{useRef, vote}` |

错误状态：`INVALID_COMMAND` 400，`UNAUTHORIZED` 401，`FORBIDDEN` 403，`NOT_FOUND`/`SESSION_NOT_FOUND` 404，`BUSY`/`INVALID_STATE`/`CONFLICT` 409，`UNAVAILABLE` 503，其余 500；响应体为 `toErrorPayload(err)`（含可选 `reasonCode/nextAction/currentRevision/retryable`）。
`createMemory` 的管理入口由服务端解析场景代次（`ScenarioBindingStore.ensure`）；模型工具写入一律从当前会话推导作用域。
隔离命名空间：`RuntimeOptions.m8Isolation?: boolean`（server 从环境变量 `REPRISE_M8_ISOLATION=1` 读取）；合成实验收据仅在隔离命名空间可批准。
