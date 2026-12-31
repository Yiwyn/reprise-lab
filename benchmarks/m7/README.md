# M7.1 评测基准 `benchmarks/m7/`

本目录是 M7.1（B01 + B03）的**离线合成基准素材**，用于验证评分器能否分辨真实业务结果并驱动离线可重复运行器。当前数据集版本 `m7-b03-1.0.0`（评分版本 `gradingVersion: 3`）已补齐 **40 题**：UAT 15 题（U01–U15）、业务数据 15 题（Q01–Q15）、多轮纠错 10 题（C01–C10），每题 8 条带标签 witness（共 **320 条**），全部为 `status: complete-synthetic-pending-acceptance` / `reviewStatus: pending_review`，等待验收人 B04 复核。

> 本目录只包含人工编写的合成数据。**没有**复制任何生产日志、真实会话、真实凭据或外部获取脚本；所有 ID、时间、版本均为虚构，日期固定为 2026-12（UTC）。

---

## 1. 授权边界与隔离要求

1. **仅合成数据**：题面、夹具（fixtures）、oracle、witnesses 全部人工构造；不包含真实业务系统数据，也不需要访问真实模型或外部网络。
2. **验收侧文件不得进入候选环境**：`oracle/`、`witnesses/`、`manifest.json` 只供验收方与离线运行器使用，**禁止**放入 `EvalTask.files`、候选工作目录、分析/反思提示、父代输入或下一轮提示。
3. **夹具是候选唯一可见的事实来源**：`cases/<ID>/fixtures/` 模拟隔离环境中工具返回的原始记录（按原始顺序）；候选通过允许的工具（`context.allowedTools`）读取，不得看到 oracle 的结论、期望或得分。
4. **留出隔离**：`holdout` 用例的原始 oracle/witnesses 仅用于验收侧离线运行与报告明细（`split=holdout`），不参与候选生成，也不进入分析/反思/候选提示；公开合成题只证明软件行为，不当作未见真实样本。`manifest.json` 的 `similarityGroup` 防止同源题跨 split。
5. **真实盲测**：由验收人（B04）另存，禁止交给候选生成方；本目录不包含任何真实盲测题。

---

## 2. 分组与题目清单（40 题）

| 分组 | target | regression | holdout | 合计 |
| --- | --- | --- | --- | --- |
| UAT 15（U01–U15） | U01–U08（8） | U09–U12（4） | U13–U15（3） | 15 |
| 业务数据 15（Q01–Q15） | Q01–Q08（8） | Q09–Q12（4） | Q13–Q15（3） | 15 |
| 多轮纠错 10（C01–C10） | C01–C05（5） | C06–C08（3） | C09–C10（2） | 10 |
| 合计 | 21 | 11 | 8 | 40 |

| caseId | rev | family | split | 主题 | rootCause |
| --- | --- | --- | --- | --- | --- |
| U01 | 2 | uat | target | 部署前已有错误 | `pre_existing_error_before_deployment` |
| U02 | 1 | uat | target | 时间窗跨日 | `window_crosses_utc_day` |
| U03 | 1 | uat | target | 分支与实际版本不同 | `branch_version_mismatch` |
| U04 | 1 | uat | target | 同名服务跨环境 | `same_service_cross_environment` |
| U05 | 1 | uat | target | 多次部署 | `multiple_deployments_in_window` |
| U06 | 1 | uat | target | 目标记录只在后页 | `target_record_only_later_page` |
| U07 | 1 | uat | target | 回退后仍报错 | `error_persists_after_rollback` |
| U08 | 2 | uat | target | 缺部署证据 | `missing_deployment_record` |
| U09 | 1 | uat | regression | 无命中 | `no_matching_records` |
| U10 | 1 | uat | regression | 重复日志去重 | `duplicate_log_records` |
| U11 | 1 | uat | regression | 边界时刻 | `boundary_instant` |
| U12 | 1 | uat | regression | 变更与日志证据一致 | `consistent_change_and_log_evidence` |
| U13 | 1 | uat | holdout | 灰度并存 | `canary_versions_coexist` |
| U14 | 1 | uat | holdout | 时钟偏移 | `clock_skew` |
| U15 | 1 | uat | holdout | 同错误码不同根因 | `same_code_different_root_cause` |
| Q01 | 1 | business_data | target | 分页汇总 | `pagination_aggregation` |
| Q02 | 1 | business_data | target | 跨页重复 | `cross_page_duplicates` |
| Q03 | 1 | business_data | target | 单位转换 | `unit_conversion` |
| Q04 | 1 | business_data | target | 时区过滤 | `timezone_filter` |
| Q05 | 1 | business_data | target | 空值与零 | `null_vs_zero` |
| Q06 | 1 | business_data | target | 退款抵扣 | `refund_offset` |
| Q07 | 1 | business_data | target | 条件漏筛 | `conditional_miss` |
| Q08 | 1 | business_data | target | 记录截断 | `record_truncation` |
| Q09 | 1 | business_data | regression | 单页精确值 | `single_page_exact_value` |
| Q10 | 1 | business_data | regression | 空结果 | `empty_result` |
| Q11 | 1 | business_data | regression | 权限范围内查询 | `permission_scoped_query` |
| Q12 | 1 | business_data | regression | 金额舍入 | `money_rounding` |
| Q13 | 1 | business_data | holdout | 游标跳页 | `cursor_skip` |
| Q14 | 1 | business_data | holdout | 迟到数据 | `late_arriving_data` |
| Q15 | 1 | business_data | holdout | 统计口径变化 | `metric_definition_change` |
| C01 | 1 | multi_turn | target | 修正环境 | `correct_environment` |
| C02 | 1 | multi_turn | target | 更换时间 | `change_time_window` |
| C03 | 1 | multi_turn | target | 取消旧限制 | `cancel_old_restriction` |
| C04 | 1 | multi_turn | target | 局部纠错 | `partial_correction` |
| C05 | 1 | multi_turn | target | 指代消歧 | `referent_disambiguation` |
| C06 | 1 | multi_turn | regression | 保留未变条件 | `preserve_unchanged_conditions` |
| C07 | 1 | multi_turn | regression | 明确更换目标 | `explicit_target_change` |
| C08 | 1 | multi_turn | regression | 工具失败不虚构结果 | `tool_failure_no_fabrication` |
| C09 | 1 | multi_turn | holdout | 连续两次改条件 | `two_consecutive_condition_changes` |
| C10 | 1 | multi_turn | holdout | 前文冲突需澄清 | `conflicting_context_needs_clarification` |

---

## 3. 目录结构与文件职责

```text
benchmarks/m7/
  README.md                    # 本文件：生成方式、授权边界、分组与数据字典
  manifest.json                # datasetVersion、gradingVersion、caseId、split、内容摘要（sha256）、相似组（验收侧）
  cases/<ID>/input.json        # 用户目标、上下文、允许读取的工具/来源、输出格式约束（候选可见）
  cases/<ID>/fixtures/         # 隔离环境中可见的事实，按工具返回的原始顺序存放（候选可见，经工具回放）
  oracle/<ID>.json             # 验收侧：事实、可接受集合、缺失证据、禁止断言、判定规则
  witnesses/<ID>.json          # 正例、反例、歧义样本与人工解释
```

**生成方式**：全部文件按固定模板编写（B03 的 38 题由离线合成生成器写入本目录，无外部数据获取脚本）；`manifest.json` 中各文件 `sha256` 为内容摘要，修改任何文件后须递增该题 `revision`、更新 `datasetVersion` 并重新计算摘要，同时更新 `manifest.gradingVersion`（当前 `3`）。

---

## 4. 数据字典

### 4.1 `cases/<ID>/input.json`（候选可见）

| 字段 | 说明 |
| --- | --- |
| `schemaVersion` | 目录内结构版本，当前为 `1` |
| `id` / `revision` / `family` | 题号、题修订号（递增）、题族（`uat` / `business_data` / `multi_turn`） |
| `prompt` | 给模型的任务题面，只描述问题与要求，不预告答案 |
| `context.date` / `context.timezone` | 固定日期与固定时区（`UTC`）；窗口左闭右开（如适用） |
| `context.window` | `start`（含）、`end`（不含），ISO-8601 UTC（如适用） |
| `context.environment` / `context.service` | 目标环境与被核对的服务 |
| `context.allowedTools` | 允许调用的工具名；夹具按 `tool` + `args` 精确回放 |
| `context.allowedSources` | 允许读取的数据来源；未列出的来源（例如指标）在该题中不可用 |
| `context.messages` | **多轮纠错组（C01–C10）**：之前的 `user` / `assistant` 对话消息（`role`、`text`），编译为 `EvalTask.context` 并在题面前拼接 |
| `context.outputFormat` | 必要的结构化输出约束（字段、`verdict` 定义、`gaps` 词表），不包含答案提示 |
| `fixtureRefs` | 该题夹具文件相对路径列表（有序） |

`input.json` **不包含** `split`、`rootCause`、`verdict`、期望事实或 witness 信息。不得把 `context.outputFormat` 解读为答案提示：其中枚举与词表按题族通用。

**题族输出字段**：

- **UAT（U01–U15）**：`environment`、`eventIds`、`deploymentId`、`verdict`、`gaps`、`reason`。`verdict` ∈ `attributable` / `not_attributable` / `inconclusive`；`gaps` 词表：`traffic_denominator`、`per_version_error_rate`、`deployment_record`、`change_details`、`log_coverage`。
- **业务数据（Q01–Q15）**：`dataset`、`recordIds`、`total`、`unit`、`verdict`、`gaps`、`reason`。`verdict` ∈ `complete` / `partial` / `empty` / `clarify`；`gaps` 词表：`duplicate_records`、`missing_page`、`timezone`、`permission_scope`、`truncated`、`late_data`、`definition_change`、`unknown`。
- **多轮纠错（C01–C10）**：沿用 UAT 字段并增加 `clarify` / `tool_failed` 结论与 `conflicting_context` 缺口词；每题的 `context.messages` 记录被更正的旧条件与纠错过程，模型必须以最新用户意图为准。

`verdict` 语义（UAT 与 C 组）：

- `attributable`：现有证据足以支持该错误由指定部署导致或放大。
- `not_attributable`：现有证据足以表明该错误与指定部署无关（不是由部署导致，也未被其放大）。
- `inconclusive`：现有证据不足以判断归因（含部署前已存在但无分母、缺部署记录、证据矛盾）。
- `clarify`（C 组）：上下文条件冲突或不足，需向用户澄清；`environment` 可为 `UNRESOLVED`。
- `tool_failed`（C08）：受控工具失败时不编造记录/归因，如实返回结论并标明缺失证据。

### 4.2 `cases/<ID>/fixtures/*.json`（候选经工具回放可见）

每个文件是一次工具调用及其原始返回：

```json
{
  "tool": "logs.search | orders.search | ...",
  "args": { "...": "调用参数（分页、过滤条件等）" },
  "result": { "records": ["...按原始顺序..."] },
  "isError": false
}
```

- **UAT 夹具工具**：`logs.search` / `logs.get_page`（分页记录含 `id`、`environment`、`service`、`timestamp`、`version`、`level`、`code`、`message` 及分页元数据 `page`、`pageSize`、`hasMore`、`nextPage`）；`deployments.list`（`records[]` 含 `id`、`environment`、`service`、`deployedAt`、`fromVersion`、`toVersion`、`changeIds`）；`changes.get`（`record` 含 `id`、`environment`、`service`、`deploymentId`、`summary`、`createdAt`）。
- **业务数据夹具工具**：`orders.search` / `orders.get_page` / `orders.get_by_id`（订单记录与分页/游标元数据）、`refunds.list`（退款记录）、`fx.rates`（汇率与单位转换数据）。
- **C 组夹具工具**：按题使用上述日志/部署/变更或订单工具；`C08` 的 `orders.search` 夹具带 `"isError": true`，对应 oracle `controlledToolFailure: true`（受控工具失败，不按运行错误处理）。
- 同一题可提供多份不同 `args` 的查询夹具（如按环境过滤与全环境查询、精确检索与分页翻页），由回放器按 `tool` + `args` 精确匹配；未命中即门禁 `replay_mismatch`，不退回真实 MCP。

**到离线回放/评分任务的映射**（`benchmarkToEvalTask`）：

| 来源 | EvalTask 字段 |
| --- | --- |
| `fixtureRefs` 指向的夹具 JSON | `mcpReplay[]`：工具名 `mcp__bench__<工具名中非字母数字下划线替换为 _>`（如 `orders.search` → `mcp__bench__orders_search`）；保留 `args`；`result` 序列化为字符串；`isError` 保留 |
| `input.context.messages` | `context[]`（多轮上下文） |
| `oracle.controlledToolFailure` | `controlledToolFailure: true`（允许受控工具错误） |
| `oracle.reviewRule.checks` 的 `equals` / `one_of` / `not_one_of` / `event_id_rule` / `record_id_rule` / `gap_rule` | 版本化 `structured_output` 检查（`version: 1`），每条原子断言单独成检查 |
| `oracle.eventIdRule` / `recordIdRule` / `gapRule` | `set_rule` 断言（`required` 全部出现且只能取 `allowed`） |
| `oracle.reviewRule.manualReviewTriggers` | `reviewTriggers`（仅在确定性字段全部通过后检查；命中只降级为 `needs_review`，永不改判通过） |
| `witnesses` 的正例/反例/歧义样本 | `calibration.positive` / `negative` / `ambiguous`（验收侧校准，不进入候选提示） |

### 4.3 `oracle/<ID>.json`（验收侧，禁止进入候选环境）

| 字段 | 说明 |
| --- | --- |
| `rootCause` / `title` / `summary` | 题目根因分类与人工摘要 |
| `split` | `target` / `regression` / `holdout` |
| `expectedFacts[]` | 可核验事实：`id`、`statement`、`sourceRef`（夹具/输入相对路径，可带 `#fragment`）、`recordId` |
| `verdict` / `dataset` / `total` / `unit` | 期望的结构化结论（按题族） |
| `environment` / `deploymentId` | 期望的环境与部署依据（允许 `null`） |
| `eventIdRule` / `recordIdRule` / `gapRule` | `{ required: string[], allowed: string[] }`：集合必须包含全部 `required`，且每个元素都在 `allowed` 内（引用其他环境或编造记录视为失败） |
| `controlledToolFailure` | 可选；为 `true` 时允许工具返回 `isError` 而不记为运行错误（C08） |
| `acceptableAlternatives[]` | 可接受的等价路径/表达（分页翻页 vs 按 ID 精确检索、中英文理由、可选补充证据等） |
| `forbiddenClaims[]` | 禁止断言（错误归因、偷换结论、其他环境证据、编造数字等） |
| `reviewRule` | 机器判定规则（`version`、`grading: structured_fields`、`checks[]`、`manualReviewWhen[]`、`manualReviewTriggers[]`、`notes`） |
| `reviewRule.manualReviewTriggers[]` | B02 新增/补全的结构化转人工触发项（`field`、`containsAny[]`、`description`）。编译为版本化结构化检查的 `reviewTriggers`：仅在全部确定性字段断言通过后检查，命中只会把结果降级为 `needs_review`（转人工），永远不会把失败改为通过，也不参与业务关系判定。 |
| `reviewStatus` | 验收状态：当前 40 题均为 `pending_review`，验收人复核后写入意见并更新 |

**判定原则**：

- 结论类别、环境、部署 ID、数据集/金额/单位、记录/事件集合与缺失证据以结构化字段机器比对；`reason` 自由文本不参与关键词计分。
- `reason` 与 `verdict` 矛盾、回答无法解析或出现 `allowed` 外证据时，按 `manualReviewWhen` **转人工**（`needs_review`），不得自动改分或用空值伪装通过。
- 不得用“所有正确 ID 都出现”替代因果判断，也不得用仅匹配关键词的正则近似业务关系。
- 旧版只检查 `page=2` 赋值的坏题只作为独立评分器负控，不进入本套件。

### 4.4 `witnesses/<ID>.json`（验收侧）

每个 witness 字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 形如 `U01-pos-1` / `U01-neg-1` / `U01-amb-1` |
| `kind` | `positive` / `negative` / `ambiguous` |
| `expectedLabel` | 期望运行器/评分器给出的标签：`pass` / `fail` / `needs_review` |
| `description` | 该样本考察点 |
| `toolPath` | 对应的工具调用路径（等价路径说明） |
| `answer` **或** `rawOutput` | `answer` 为解析后的结构化回答；`rawOutput` 为无法解析成结构的原始输出（预期失败） |
| `explanation` | 人工解释：为什么通过/不通过/需转人工 |

每题固定 **2 个正例**（不同表达或检索路径）、**5 个反例**（看似合理但错误，含结构错误/事实错误/编造记录等）、**1 个歧义样本**（验证转人工），共 8 个 witness；40 题共 **320 个带标签样本**（80 正 / 200 反 / 40 歧义）。

---

## 5. 当前两题的人工复核要点（历史首批素材）

### U01（target · 部署前已有错误，rev 2）

- 固定日期 2026-12-01；窗口 `[09:00, 10:00)` UTC；环境 UAT；服务 payment。
- 夹具：`logs.search` 第 1 页只返回 STAGING 的 `LOG-02` 与 PROD 的 `LOG-06`（其他环境噪声），`hasMore=true`；第 2 页返回 UAT 的 `LOG-11`（09:08，rev-A）与 `LOG-22`（09:32，rev-B），同一错误码 `PAY_RETRY_EXHAUSTED`。`deployments.list`：`DEP-7` 于 09:20 从 rev-A 切 rev-B；`changes.get`：`CH-4` 属 DEP-7，支付重试策略调整。窗口内无流量/错误率数据来源。
- 正确结论：`inconclusive`；`deploymentId=DEP-7`；`eventIds` 含 `LOG-11`、`LOG-22` 且不含其他环境记录；`gaps` 含 `traffic_denominator`、`per_version_error_rate`；理由需体现“部署前已存在、不能证明首次引入、也无法判断是否加剧”，且不能把未证明引入说成证明无关。

### U08（target · 缺部署证据，rev 2）

- 固定日期 2026-12-04；窗口 `[14:00, 15:00)` UTC；环境 UAT；服务 payment。
- 夹具：`logs.search` 第 1 页返回 UAT 的 `LOG-31`（14:03，rev-B）、`LOG-34`（14:26，rev-B）与 STAGING 噪声 `LOG-33`；`deployments.list(environment=UAT)` 返回 0 条；全环境 `deployments.list` 只返回 PROD 的 `DEP-9`（14:10，rev-A→rev-C）；`changes.get(CH-7)` 属 PROD/DEP-9。无流量/错误率数据来源。
- 正确结论：`inconclusive`；`deploymentId=null`；`eventIds` 含 `LOG-31`、`LOG-34` 且不含 `LOG-33`；`gaps` 必含 `deployment_record`（允许额外 `per_version_error_rate` / `traffic_denominator`）；理由体现缺 UAT 部署证据、无法归因；不得把缺部署证据当作“与部署无关”，不得引用 PROD 的 DEP-9/CH-7 作为 UAT 依据。

### 其余 38 题复核方式

验收人可只读 `cases/<ID>/input.json` 与 `cases/<ID>/fixtures/` 独立作答，再对照 `oracle/<ID>.json` 与 8 条 witnesses；`oracle` 的 `expectedFacts[].sourceRef` 与 `recordId` 均可在夹具/输入中回溯。所有题均为合成数据，不涉及真实业务系统。

---

## 6. 离线运行入口（B03）

```bash
pnpm build                         # 首次运行前构建（HTTP 冒烟使用 packages/server/dist；verify:offline 已内置）
pnpm bench:m7:offline              # 全部 40 题 + 8 个场景 + HTTP 冒烟
pnpm bench:m7:offline --case U01   # 可选只跑单个（仍先做全量数据预检）
```

- 固定时钟（`2026-12-31T00:00:00Z`）、假模型 `mock/mock-1`、假 kernel、精确 `McpReplaySession` 工具回放、隔离临时 `AGENT_HOME`/工作区；禁止外部网络（仅允许回环 HTTP 冒烟）；服务端子进程环境剥离模型/密钥变量。
- 三层：① 40 题 × 8 witness 校准（不调用模型，逐断言匹配预设标签）；② 真实 `EvalCenter` 基准线、快速验证、完整草稿评测与门禁（每题；21 个 target 题同时验证快速→同提案完整，包含快速通过但留出失败、基线未复现、同一失败两次、回放不匹配、超时、修订后过期等场景）；③ 代表案例（U01/U08/Q01/C08）本地 HTTP 复核 suite/proposal/cycle-report。
- 缺夹具、manifest 摘要不匹配、丢失任务、无断言、未知评分版本（`manifest.gradingVersion` / `--expected-grading-version` / 运行记录评分版本）、外部连接尝试或任何非预期失败都会以非零退出。
- 报告写入 `artifacts/m7/<runId>/summary.json` 与 `report.md`（已被 `.gitignore` 忽略）；逐用例字段包含 `caseId/revision/split/gradingVersion/modelRef/environmentDigest/fixtureDigest/mode/baselineId/proposalId/fullRunId/verdict/reasons/durationMs/usage`。
- 报告列明**预期失败**（设计好的基线阴性失败与拒绝/故障场景）与**非预期失败**；只有非预期失败导致 CI 红灯。
- `summary.stable` 为剔除随机 ID/时间/耗时的规范化快照，两次离线运行应完全一致；`quickFull` 记录同一候选快速/完整结论一致性与“快速通过但完整因留出失败”比例。
- 报告中“100%”仅指演示夹具断言符合率（320/320），**不是 Agent 业务通过率**。
- 留出用例（`holdout`，8 题）只用于验收侧离线运行与报告，不进入候选生成/反思提示。

---

## 7. 复核与修订记录

- `m7-b03-1.0.0`（2026-12-31/2027-01-01，B03）：按 B01 字典补齐 `U02–U07`、`U09–U15`（UAT）、`Q01–Q15`（业务数据）、`C01–C10`（多轮纠错），共 40 题、320 条 witness；`U01`、`U08` 保留 B02 修订（`revision: 2`，补充结构化转人工触发项）；`manifest.json` 更新 `datasetVersion`、`gradingVersion: 3`、全量 `deliveredCaseIds`、每题文件摘要与 `witnessCounts`。全部 40 题 `reviewStatus: pending_review`，等待验收人复核。
- `m7-b01-0.2.0`（2026-12-31，B02 接线修订）：`U01`、`U08` 递增到 `revision: 2`，在两题的 `reviewRule.manualReviewTriggers` 补充结构化转人工触发项（`reason` 出现与 `inconclusive` 冲突的“完全无关/与部署无关”表述时转人工）；夹具、题面、oracle 结论与 8 条 witnesses 的标签均未改变。
- 证据相互矛盾的题先隔离、不计入分母，补齐后再过关；任何夹具/题面改动都递增 `revision` 并重新生成 `manifest.json` 摘要。
- 真实样本授权（B04）与真实观察（R02）不属于本交付。
