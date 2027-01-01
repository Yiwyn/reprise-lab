# M7 实施契约（F03 · 集成底座）

> **M7 阶段状态：已结束（2027-01-01 归档）。** 离线实现与自检完成，验证结果 470 单测 / e2e 351/351 / benchmark 1131/1131；R01 独立验收未签收、B04/R02 真实数据授权项阻塞归档，不视为通过。详见 `ledger.md` 与 `r01-acceptance.md`。

**基线**：`64e6597`（F01/F02 已合入本工作区；本文件由 F03 创建）。  
**适用**：M7.2（A01–A04）、M7.3（D01–D04）、M7.4（V01–V04）及 B02/B03 的测试与接口实现。  
**原则**：本卡只冻结契约、兼容样本与测试助手；**业务 schema 与路由由 A01/D01/V01 分批接入**，不在本卡提前引入空路由或伪造历史记录。既有 `EvalCycle` / `EvalJob` / 四阶段导航 / `/v1` 语义保持不变。

---

## 1. 数据归属（谁是事实来源）

| 记录 | 归属卡 | 管什么 | 不管什么 | 现状 |
| --- | --- | --- | --- | --- |
| `EvalCycle` | 已有（center.ts） | 一条改进循环的**业务生命周期**：来源会话、目标、绑定套件/诊断、工作基线、提案/演化引用、状态（`draft/analyzing/ready/evolving/awaiting_approval/promoted/abandoned/archived`）、业务事件时间线 | 队列状态、当前步骤、自动推进预算/用量、复测调度状态 | 已存在。**不得**把自动化步骤塞进 `EvalCycle.status`，也不得用 `promoted` 表示“最近一次自动任务成功” |
| `EvalJob` | 已有（jobs.ts）/ A03 扩展 | **一次异步执行**：`queued/running/completed/failed/cancelled`、`kind`、`cycleId?`、`targetId`、`progress`、`resultRef`、时间戳；A03 增补可选 `operationKey`、`attemptRevision`（与预分配 `jobId` 在注册时一并持久化） | 业务状态与审批依据；不是可恢复的工作流定义 | 已存在。单进程串行；重启把非终态置 `failed`（`上次进程中断，作业未完成`），保留 `startedAt` 区分未启动/已启动；`cancel` 后以 `isInFlight` 收尾为准，新增 `waitForExit` 等待 runner 真正退出 |
| `AutomationAttempt` | A01 已实现 / A03 扩展 | **一次自动推进**：`schemaVersion:1` + `id, cycleId, scenarioId, requestId, revision, createdAt, updatedAt, initiatedBy, mode, policyRevision, state, step, budget, usage, replayMode`；可选 `sourceIssueId, jobId, jobOperationKey, replayAuthorized, nextRoundAuthorized, diagnosisId, suiteId, suiteUpdatedAt, baselineRunId, proposalId, fullRunId, reasonCode, nextAction, snapshot`（快照可选 `workspace`） | 不复制 `EvalCycle` 历史事件；不从旧循环回填；不自动调用 `approveProposal` 或写生效资源 | 已实现（协议 + `automation-store.ts`）；A03 持久化 `jobId+jobOperationKey` 与授权范围；旧数据无此记录属正常，读取方必须容忍缺失 |
| `StepReceipt` | A01 已实现 / A02 接入 / A03 运行 | 自动推进每一步的幂等收据：`schemaVersion:1` + `attemptId, step, ordinal, operationKey, state, jobId?, attemptRevision?, resultRef?, reservedUsage, actualUsage?, startedAt?, settledAt?`；唯一键 `attemptId + step + ordinal`；`state` 为 `reserved/running/completed/failed/cancelled/unknown` | 不按当前时间重建键；恢复沿用原键；已结算收据不能重复结算 | 已实现协议与 store；A02 预算核销接入；A03 将 `jobId+operationKey+attemptRevision` 写入收据并在 coordinator 中驱动/对账 |
| 控制事件 | A01 已实现 | `automation.started / step_scheduled / step_completed / paused / stopped / cancelled / awaiting_approval / taken_over`；`schemaVersion:1` + `id, attemptId, cycleId, scenarioId, kind, actor, ts, reasonCode?, reason?, refs?`；记录 actor、时间、原因、引用；strict schema 拒绝额外 prompt/日志字段 | 不作为业务时间线唯一来源（`EvalCycle.events` 仍保留业务事件）；`id` 去重 | 已实现（协议 + `automation-store.ts`） |
| `EvalFeedback` | D01 已实现 | 一条 assistant 回复的当前有效反馈：`schemaVersion:1` + 会话/条目/run/场景/工作区引用、`rating(useful|unsolved|null)`、`reasonCode?`、`note?<=500`、`revision`；同 session+entry 唯一记录，撤销置 null | 不复制整段回答/图片/工具返回/请求头；无稳定 runId 不建记录；来源失效标 unavailable 且禁自动分析 | 已实现（`evals/feedback.ts` + HTTP/Web）；`resourceRevisionRefs` 留待 V03 |
| `Signal` | D02 已实现（复用 D01 反馈） | 一次可定位的纠错/反馈/工具故障原始线索；唯一键 = 工作区+场景+session+run/entry+kind+稳定证据 ID；重复投递不增加次数，改票按 `revision` 更新 | 不复制整段会话/图片/请求头；不扫描未授权历史 | 已实现（`DiscoverySignalSchema` + `discovery-store.ts` + `discovery-engine.ts` + `DiscoveryRun`）。已有 `EvalCycle.source.discovery` 仅作**历史证据**保留，不回填为 Signal |
| `Issue` | D02 已实现 | 同一业务问题的证据集合：`open/linked/dismissed/resolved`、`firstSeen/lastSeen/uniqueRuns/sourceRefs/confidenceReason/cycleId?` | 不能凭“你错了”或同工具名跨场景合并；合并/拆分必须可审计 | 已实现（确定性归并、主来源、审计、人工采纳/忽略/重开/合并/拆分）；旧自动草稿循环不会被回填 Issue |
| `Link` | D02 已实现 | `issueId + generation` 唯一的处理周期；先持久化意图再建循环；恢复时先查引用 | 不凭“列表没有”重复建循环 | 已实现（`DiscoveryLinkSchema`/`DiscoveryIntentSchema`，意图→链接→建循环→提交；启动恢复核对实际循环存在性） |
| `ResourceRevision` | 拟新增 · V01 | 生效资源的**不可变快照**引用：版本 ID、资源键 `{target, workspaceId?, scenarioId?, name}`、父版本、时间、操作人、来源、内容摘要、存在性（`missing`/空串/空列表/`null` 分别编码）、快照引用、依赖摘要 | 不把演化环境快照当作生产发布快照；不存通用密钥/认证/会话/环境值/MCP 请求头 | 未实现。旧提案的 `previousContent` 只作历史对照，**不是完整可回滚版本** |
| `Release` | 拟新增 · V02 | 一次发布/回滚操作：`releases` 记录动作（promote/rollback）、前后 revision、提案/循环/基线/评测运行、状态（含 `refresh_pending` / `recovery_required`）、复测引用、回滚再关联 `revertsReleaseId` | 不是绕过审批的发布通道；回滚是**新 release**，不删除原晋升事实 | 未实现 |

### 1.1 记录溯源与资源范围

1. 每条新记录必须带稳定前缀 ID（沿用 `cyc_/run_/prop_/job_/evt_/diag_/evo_` 风格），并能从记录 ID 找回来源：父记录通过显式 ID 字段引用（`attempt.cycleId → EvalCycle.id`、`attempt.jobId → EvalJob.id`、`release.proposalId → EvalProposal.id`、`issue.cycleId → EvalCycle.id`），禁止只存拷贝正文而丢掉来源 ID。
2. 场景/工作区以**实际资源范围**核对：写了 `scenarioId` 的记录必须与当前请求场景及所属循环/套件一致；跨场景或跨工作区引用按“不属当前资源”处理（404，见 §3）。工作区级资源必须使用 `workspaceIdFor(workspace)` 的结果，不得假设 `global_skill` 都是用户级目录（V01）。
3. `EvalCycle` 管业务事实，`AutomationAttempt` 只引用 `EvalCycle.id` / `proposalId` / `runId` 等，不复制其状态机语义；审批资格始终由 `EvalCenter` 现有复核逻辑（`proposalApprovalIssue` 等）重新计算，不能信任缓存字段或 UI 传值。
4. **不回填**：不得为历史循环/提案/晋升伪造 `AutomationAttempt`、`Signal`、`Issue`、`ResourceRevision`、`Release`。UI 与 API 对缺失这些记录的旧数据显示“无记录/仅历史对照”，不显示伪造的“当前版本”。

---

## 2. 存储约定（无数据库改造）

### 2.1 文件布局与版本

- 沿用本地文件 + store 约定；新增数据集中在 `$AGENT_HOME/evals/` 下的**独立命名空间**（建议目录，归属卡落地时不得混入已有 `cycles/`、`runs/` 等目录）：

| 归属卡 | 建议命名空间（`$AGENT_HOME/evals/…`） |
| --- | --- |
| A01/A02/A03 | `automation/attempts/<attemptId>.json`、`automation/receipts/<attemptId>.json`（或内嵌）、`automation/events/<attemptId>.json`、`automation/ledger/<scenarioId>/{policy.json,active.json,<utc-day>.json}` |
| D01 | `feedback/entries/<entryId>.json`、`feedback/by-session/<sessionId>.json`（可选索引，可重建） |
| D02 | `discovery/signals/<signalId>.json`、`discovery/issues/<issueId>.json`、`discovery/links/<issueId>/<generation>.json`、`discovery/intents/<intentId>.json` |
| V01/V02 | `versions/revisions/<revisionId>.json`、`versions/snapshots/<revisionId>/…`、`versions/tombstones/…`、`releases/<releaseId>.json`、`releases/intents/<intentId>.json` |

- 新记录必须在顶层写 `schemaVersion: 1`（整数）。**旧记录没有 `schemaVersion` 时按 legacy v1 读取**，不得为了补字段重写旧文件。
- 读取/解码使用 Zod（与 protocol schema 一致）：未知版本（`schemaVersion` 大于已实现）、损坏 JSON、缺必填字段都按“不可读”处理，进入 §2.3 的保守失败流程。
- 目录扫描一律按文件名排序（F03 已把 `EvalStore` 的 `readCollection` / `readCollectionStrict` 改为 `readdirSync(dir).sort()`），避免同一时间戳下读取顺序不确定。
- A03：`evals/jobs/<jobId>.json` 仍在既有 jobs 目录，仅增加可选 `operationKey/attemptRevision`；自动化收据/事件/尝试沿用 `automation/` 命名空间，运行结果保留由 `EvalStore.referencedRunIds()` 扫描 cycles/proposals/evolutions + automation attempts/receipts/events（含未结束 attempt 与结果引用），损坏或未知版本自动化文件使 `pruneRuns` fail-closed 跳过裁剪。

### 2.2 单文件写入

- 写单个记录：写入**同目录**临时文件（`<file>.tmp-<pid>-<rand>`）→ `rename` 覆盖（现有 `EvalStore`/`ScenarioStore` 已采用此模式）。禁止跨目录/跨设备 rename；不存在“rename 即完整事务”的假设。
- 一次多文件写入（例如创建 Suite + 更新 Cycle，或 Release + Revision + 提案状态）必须按顺序：
  1. **先持久化意图**：在对应命名空间写 `intent`（含 `intentId / requestId / expectedRevision / status: "prepared" / 完整 before / 预期 after / 修改清单 / 关联证据 / createdAt`）。
  2. **再写各项**：逐项写后回读比对；每个写点必须可判定“旧值 / 新值”（例如内容摘要或 revision）。
  3. **最后提交**：全部成功后更新意图为 `committed`（或删除意图并写一条审计事件），再幂等更新引用（提案、cycle、版本头、事件）。
- 跨文件 rename 不是事务；崩溃窗口按意图恢复：全部未改 → 标 `not_executed`；全部已是 after → 幂等补齐引用；混合状态 → 按意图 before/after 恢复已改部分，无法确认则标 `recovery_required` 并锁住该资源写入，保留现场与人工恢复说明，**禁止无条件覆盖未知第三方改动**。
- 写盘失败（磁盘满、权限、rename 失败）不得继续发布或标记成功；保留意图与原件，返回明确错误。

### 2.3 未知版本 / 损坏：阻止相关自动写

- 读到未知版本或损坏记录时：
  - **保留原件不覆盖、不删除、不重命名**；
  - 阻止与该记录/资源相关的**自动写**（自动推进、自动发起、自动复测、回滚等），返回明确错误（`RuntimeError`，消息说明记录种类与 ID，不泄漏内部路径/正文/凭据）；
  - 已有 `EvalStore.referencedRunIds()` 对损坏记录抛错、`pruneRuns` 跳过裁剪的行为保持不变；手工只读查看与用户显式修复入口可继续。
- 不得静默当作“空记录”继续自动消费；不得用“最近 N 条”强清未确认引用的快照（V01：只做占用报告 + 保守不删）。

### 2.4 幂等记录

新增副作用命令的幂等键是 `requestId`（按命令范围/资源归属分桶，避免跨场景串用）：

- 存储（建议随各命名空间 `requests/<requestId>.json` 或等价物）至少包含：`requestId, scope{scenarioId?, cycleId?, resourceKey?}, payloadDigest（规范化请求体 sha256）, status, responseDigest/结果引用, createdAt, updatedAt`。
- 同 `requestId` + 同 `payloadDigest`：**重放原结果**（不再执行副作用、不再扣预算/发模型调用），返回与首次一致的状态码与响应体（异步 202 返回原受理对象）。
- 同 `requestId` + 不同 `payloadDigest`：409（见 §3.2），不执行。
- 记录必须落盘，重启后仍可重放；保留期由归属卡约定（至少覆盖对应 attempt/release 生命周期）。

---

## 3. 内部 API 约定

### 3.1 基础复用

- 输入：`parseJsonSafe(<ZodSchema>, body)`（protocol 现有工具）；非法输入 → 400 `INVALID_COMMAND`，消息为可读中文，不回显凭据。
- 错误：`RuntimeError(code, message)` → `sendError(reply, err)` → `{ code, message }`；未知异常 → 500 `INTERNAL`。不要在路由里自造新的错误包装。
- 鉴权：沿用 `app.ts` 的 `onRequest` 钩子与 `roleForToken`（F02 起：管理员凭据 `AGENT_ADMIN_TOKEN` / 本机引导密钥 → `admin`；普通访问密钥（`AGENT_TOKEN`、`config.json apiServerKey`、普通 AK）→ `normal`）。`/api/evals/*` 默认属于管理员接口，普通凭据 403。WebSocket 复用同一 `roleForToken`。
- 公开 `/v1` 协议与既有四阶段路由不变；新接口只加在内部 `/api/evals/...`（或归属卡明确的 `/api/...`）下。
- 现有异步作业接口（`POST .../evaluate` 等返回 200 + job）保持原样；**新增**的长耗时副作用命令使用 202（见 §3.3）。

### 3.2 新增副作用命令：`requestId` + `expectedRevision`

所有产生副作用的新命令（`POST /api/evals/cycles/:id/automation/{start,pause,resume,cancel,takeover}`、`POST /api/evals/issues/:id/{accept,link,dismiss,reopen,merge,split}`、`POST /api/evals/releases/:id/{rollback-preview,rollback}`、反馈 `PUT /api/evals/feedback/:entryId` 等）必须：

- 请求体带 `requestId`（非空字符串，长度有界）与 `expectedRevision`（读取响应中的修订号/头版本；搜索/只读接口不需要）；
- 读取响应返回当前 `revision`（记录或聚合修订号）供下一次 `expectedRevision` 使用。

**处理顺序（固定）**：

1. **授权与归属**：先做认证/角色（401/403）与资源归属/作用域校验（不存在或不属当前场景/工作区 → 404 `NOT_FOUND`）。不通过不读幂等表、不改版本。
2. **重复请求**：同 `requestId` 查幂等记录——同内容重放原结果（200/202 与首次相同）；同键异内容 → 409。
3. **版本冲突**：`expectedRevision` 与当前修订不一致 → 409，不执行副作用。
4. **输入校验**：Zod 校验失败 → 400 `INVALID_COMMAND`。
5. **执行**：同步完成 200；异步受理 202（返回 `jobId`/`attemptId` 等引用，不返回快照正文）。

| 场景 | HTTP | `code`（JSON 错误体） |
| --- | --- | --- |
| 非法输入 / 缺省必填字段 | 400 | `INVALID_COMMAND` |
| 未认证 / 凭据无效 | 401 | `UNAUTHORIZED`（`/v1` 保持 OpenAI 错误结构） |
| 普通凭据访问管理接口 | 403 | `FORBIDDEN` |
| 记录不存在 / 不属当前资源范围 | 404 | `NOT_FOUND` |
| 幂等键同键异内容 | 409 | `INVALID_STATE`（消息注明“请求冲突：requestId 重放内容不一致”） |
| `expectedRevision` 过期 / 状态机不允许 / 并发写者冲突 | 409 | `INVALID_STATE`（状态机自身拒绝可用 `INVALID_STATE`；正在运行导致的互斥可用 `BUSY`，均映射 409） |
| 异步受理 | 202 | 返回受理对象（不是错误体） |
| 内部错误 | 500 | `INTERNAL`（不泄漏堆栈/路径/凭据） |

> 约定：F03 不改 `ERROR_CODES`；409 统一复用现有 `INVALID_STATE` / `BUSY`（`STATUS_BY_CODE` 已映射 409）。如 A01 等后续卡要新增专用错误码（如 `IDEMPOTENCY_CONFLICT`/`REVISION_CONFLICT`），必须在同一变更中同步 `packages/protocol` 的 `ERROR_CODES`、`packages/server/src/app.ts` 的 `STATUS_BY_CODE`（仍为 409）并更新本表；在此之前下游不得自造未注册 code。

### 3.3 异步 202 约定

- 需要后台推进的新命令（automation start/resume、自动复测、回滚后的刷新等）返回 `202 Accepted` + `{ <记录引用>, jobId?, status, revision }`；不等待模型或文件写完成。
- 子作业进度仍通过既有 `GET /api/evals/jobs/:id` 查询；自动推进自身状态通过 `GET /api/evals/cycles/:id/automation` 查询（完整状态不放在 job 上）。
- 浏览器刷新只读服务端状态，不重复提交 `start`（A04）；同一 `requestId` 重放返回原受理结果。

### 3.4 响应脱敏与禁止泄漏

- 响应不得包含：快照正文、版本快照目录/文件内部路径、`$AGENT_HOME` 绝对路径、凭据/token、未授权会话内容、原始提示词/日志正文（自动推进事件只存引用与摘要）。
- 允许返回：ID、状态、状态机摘要、脱敏预览（沿用 `maskKey` 风格）、修订号、可追溯引用（`proposalId` / `runId` / `releaseId` 等）、错误 `code/message`（消息不含路径/密钥）。
- 读取类接口只展示经允许的文本差异与资源摘要，不提供整包下载（V04）。

---

## 4. 兼容基线与旧数据

### 4.1 兼容金样本 `packages/runtime/test/fixtures/m7-legacy/`

由 [`packages/runtime/test/helpers/m7-legacy-factory.ts`](../packages/runtime/test/helpers/m7-legacy-factory.ts) 通过真实 `EvalCenter`/`ScenarioStore` 流程构造并规范化（稳定 ID、`$AGENT_HOME` 占位路径、可重复构建逐字节一致）。覆盖：

| 样本 | 稳定 ID | 说明 |
| --- | --- | --- |
| 旧场景开/关 discovery | `legacy-scn-on` / `legacy-scn-off` | 前者 `discoveryEnabled: true` 无新策略字段；后者为缺可选字段的最小旧格式 |
| 无新字段的手建草稿 | `cyc_legacy_manual_draft` | 仅含早期必需字段（无 `diagnosisId/suiteId/workingBaselineStale/...`） |
| 已有自动草稿 | `cyc_legacy_auto_draft` | 含 `source.discovery`（correction + 指纹） |
| 归档循环 | `cyc_legacy_archived` / `suite_legacy_archived` / `run_legacy_archived_baseline` | 只读保护样本 |
| 已晋升含复测 | `cyc_legacy_promoted` / `prop_legacy_promoted` / `run_legacy_promoted_baseline` / `run_legacy_promoted_candidate` / `run_legacy_postcheck` / `job_legacy_post_check` | `postCheckComparable === true` |
| 两个工作基线模式 | `cyc_legacy_baselines` / `run_legacy_baselines_recorded` / `run_legacy_baselines_mock` | `workingBaselineRunIds.{recorded,baseline_mock}` 均为非 stale |
| 无完整快照的历史提案 | `prop_legacy_old_promoted`（以及 `prop_legacy_promoted`） | 仅 `previousContent` + `promotedPath`；**不是**完整可回滚版本 |

断言（`packages/runtime/test/m7-legacy.test.ts`）：读取不重写文件（`hashTree` 前后相同）、升级/加载零模型调用、历史全部可读、归档/已晋升只读保护仍在、旧自动草稿仍命中去重、两次加载同一目录业务状态完全一致。

### 4.2 下游必须遵守的兼容规则

- **D03**：按负责人确认的最新设计执行，**不保留**旧 `discoveryEnabled` 兼容例外、双触发器或“仅生成草稿”旧模式；旧开关字段从协议移除并被忽略。场景默认策略 `off`，四模式 `off/observe/assist/improve`；不得存在自动审批或默认开启的自动消费开关。只改名/调预算不改授权起止；删除重建视为新策略。详见 §14。
- **A01/A03**：不得回填或改写旧循环的 `status` 到自动化状态；旧循环无 `AutomationAttempt` 时 `GET .../automation` 返回空值；一个 cycle 最多一个未结束 attempt；归档/放弃不可启动。
- **V01/V02**：旧提案仅 `previousContent` 时可作历史对照，不得伪造完整快照/白名单/附件证据，也不得据此直接回滚；首次纳管已有内容时创建初始快照。
- **B02/B03**：基准样本在 `benchmarks/m7/`（F03 之外），沿用 F02/F03 的离线约束；不得把真实凭据/会话写入夹具或报告。
- **试验性自动开关**：D03 最新设计已删除旧 `discoveryEnabled` 开关与 `createDiscoveredCycle` 兼容路径；场景默认策略为 `off`；后续卡片不得新增默认开启的实验开关，移除任何临时默认值并通过本契约的存储/幂等/脱敏约定。

---

## 5. 测试底座 `m7-harness`

位置：`packages/runtime/test/helpers/m7-harness.ts`。**新测试必须复用它**，不要在各测试文件复制模拟内核或临时目录样板（现有旧测试保持原样，不强制迁移）。

| 导出 | 用途 |
| --- | --- |
| `createM7Harness(options)` | 创建临时 `agent-home/`、`workspace/`；返回 `{ tmp, agentHome, workspace, clock, store, scenarios, kernel, center, restart, dispose }`。`restart({ freshKernel })` 用新的 `EvalStore`/`ScenarioStore`/`EvalCenter` 从同一目录重建（模拟进程重启），`freshKernel` 新建内核以证明重启零调用 |
| `createTestClock(startMs)` | 手动时钟：`now/set/setIso/advance/advanceToNextUtcDay/day`；注入 `EvalCenter(now)`、`ScenarioStore({now})`、`EvalJobManager({now})`（`EvalCenter` 已内部接线） |
| `createFakeKernel(options)` / `FakeKernel` | `on(matcher, reply, {times})` 脚本化（数组按序消费、单值重复）；`hold(matcher)` 可阻塞（`waitUntilEntered/release/releaseAll/pendingCount`，等待中响应 `AbortSignal` 返回 `stopReason: "aborted"` 并标记 `aborted`）；`calls`/`trace()` 记录全局调用序号 `seq`、`prompt`（任务题面即任务标识）、`promptAppend`、`model`、`mcpReplayCount`、`stopReason`、`usageReported`、`defaulted`；`maxConcurrency` 记录峰值并发 |
| `fakeReply(partial)` / `textReply(text, usage?)` | 构造内核返回值；**省略 `usage` 即模拟缺失用量**（当前默认回复与 `textReply(text)` 均不带 usage） |
| `deferred<T>()` / `waitFor(cond, opts)` | 同步屏障与轮询等待（测试确定性握手） |
| `hashTree(dir)` | 目录文件 sha256 映射，断言“读取不重写文件” |
| `canonicalizeIds(value)` | 将随机 `prefix_<12hex>` 依首次出现替换为稳定占位符，比较两次运行的确定性结果 |

**确定性配方（见 `packages/runtime/test/m7-harness.test.ts`，均对同一场景跑两遍并断言规范化结果一致）**：

- 失败：脚本返回 `stopReason: "error"` → 任务结果 `error` 可复现；`enqueueJob` 抛错 → job `failed` + 固定错误信息。
- 取消：`hold` 阻塞运行中任务 → `cancelJob` → `AbortSignal` 触发 → 内核标记 `aborted`、run 保存为 `failed/已取消`、job `cancelled`；排队中取消零模型调用。
- 进程中断：持久化 `running` job + `analyzing` cycle + 带 `generationStage` 的诊断 + `running` evolution → `restart({ freshKernel: true })` → job `failed`（时钟时间戳）、诊断 stage 清理、cycle 恢复并记 `analysis.interrupted`、evolution `failed`、新内核零调用；再次重启不写任何文件。
- 跨 UTC 日：时钟 23:59 → 自动发现同日 3 个配额用尽、第 4 个被拒；`advanceToNextUtcDay()` 后新配额生效且指纹去重仍有效；重启后状态一致、全程零模型调用。
- 并发请求：`Promise.all([runEval, runEval])` 用 `deferred` 屏障让两个调用同时进入内核（`maxConcurrency === 2`），结果可复现；`runEvalAsync` 排队保持串行（`maxConcurrency === 1`）且顺序确定。

**要求**：测试助手必须保留 mock 调用顺序、任务题面（任务 ID 对应关系）、次数与用量；缺失 usage 必须可模拟；任何新测试若需要时间相关断言必须用注入时钟，不得依赖真实 `Date.now()` 或 `sleep` 猜时序。

---

## 6. 文件锁、测试映射与交接

### 6.1 共用文件单写者（同一时段只能有一个写者）

沿用主任务书 §5，并明确本轮已释放情况：

| 文件 | 规则 / 最近写者 |
| --- | --- |
| `packages/protocol/src/index.ts`、`packages/protocol/test/schemas.test.ts` | F02 已释放；A01/D01/V01 分批接入 schema（每次变更同步协议测试） |
| `packages/runtime/src/{types,runtime}.ts`、`evals/center.ts` | F03 已释放（仅新增时钟接缝、store 排序、jobs/center 接线）；A03/A04/D01/D03/V02/V03 需排队接线 |
| `packages/server/src/app.ts` | F02 已释放；A04/D01/D04/V02/V04 路由接线排队 |
| `packages/web/src/{api,i18n/zh}.ts`、`pages/EvalsPage.tsx`、`components/EvalReport.tsx`、`components/EvalCandidates.tsx`、`pages/ScenariosPage.tsx`、`e2e/smoke.mjs` | 页面与冒烟由对应卡整合人单写者接入；不要两个代理同时改同一页面 |
| 新增纯模块/新测试 | 由各卡独立交付；接线由集成人串行合并 |

### 6.2 测试映射（每张卡新增测试必须落到对应文件并覆盖 ≥1 条反例）

| 契约点 | 测试文件（现有 / 新增） |
| --- | --- |
| F01 构建/CI、`verify:offline` | `scripts/verify-offline.mjs`、`artifacts/verify/summary.json`、`.github/workflows/verify.yml` |
| F02 认证分离/引导密钥/脱敏 | `packages/server/test/auth.test.ts`、`e2e/smoke.mjs`（F02 段） |
| F03 兼容金样本 / 读取不重写 / 零调用 / 只读保护 / 两次加载一致 | `packages/runtime/test/m7-legacy.test.ts`、`packages/runtime/test/fixtures/m7-legacy/` |
| F03 测试助手 / 时钟 / 假内核 / 失败·取消·中断·跨日·并发确定性 | `packages/runtime/test/m7-harness.test.ts`、`packages/runtime/test/helpers/m7-harness.ts` |
| B02 评分校准与原因码 | 新增 `packages/runtime/test/evals-benchmark.test.ts`、protocol 相关测试 |
| B03 40 题运行器与对照报告 | `pnpm bench:m7:offline`（`verify:offline` 自动接入）、benchmark 测试 |
| A01/A02/A03 自动化协议/预算/协调器 | 新增 `evals-automation*.test.ts`、`evals-budget.test.ts`、jobs/服务测试 |
| D01/D02/D03 反馈/发现/策略 | 新增 `evals-feedback.test.ts`、`evals-discovery*.test.ts`、策略兼容测试 |
| V01/V02/V03/V04 版本/发布/复测/回滚 | 新增 `evals-versions.test.ts`、`evals-releases.test.ts`、`evals-postcheck*.test.ts` |

### 6.3 串行合并后的验证与交接载荷

每次串行合并后（同一 worktree）按顺序执行关联测试与消费者 typecheck，任一失败即停：

```bash
pnpm build                       # 跨包改 protocol 后必须先构建（dist 类型）
pnpm typecheck
pnpm --filter @reprise-lab/runtime exec vitest run test/m7-legacy.test.ts test/m7-harness.test.ts
pnpm --filter @reprise-lab/server test
pnpm verify:offline              # 全量构建 → 类型检查 → 单测 → HTTP 冒烟（→ B03 benchmark）
```

向下游发包必须包含（主任务书 §5/§6）：

```text
baseSHA + schemaVersion
+ 新旧 JSON 样例（旧=fixtures/m7-legacy 对应记录，新=本卡新增字段的最小完整样例）
+ 错误码表（沿用 §3.2；新增 code 需已注册）
+ fixture 名称（如 m7-legacy / benchmarks/m7/U01）
+ 关联测试命令与结果
```

### 6.4 本卡交接载荷（供 B02/A01/D01/V01 使用）

- `baseSHA`：`64e6597` + F01/F02/F03 工作区改动（未提交，见 `docs/m7/ledger.md`）。
- `schemaVersion`：现有兼容样本均为 legacy v1（无 `schemaVersion` 字段）；新数据结构从 `schemaVersion: 1` 开始。
- 旧样例：`packages/runtime/test/fixtures/m7-legacy/agent-home/evals/**`（见 §4.1 表）；新样例由各归属卡按 §2/§3 补充后写入本契约。
- 错误码：见 §3.2（400 `INVALID_COMMAND` / 401 `UNAUTHORIZED` / 403 `FORBIDDEN` / 404 `NOT_FOUND` / 409 `INVALID_STATE`·`BUSY` / 202 受理 / 500 `INTERNAL`）。
- fixture 名称：`m7-legacy`（兼容样本）、`benchmarks/m7`（B01/B03 基准）、`m7-harness`（测试助手）。
- 测试接入点：`m7-legacy.test.ts`、`m7-harness.test.ts` 已随 `pnpm test` 运行；下游新增测试文件见 §6.2。

---

## 7. 未决项与后续

1. `AutomationAttempt` / `StepReceipt` / 控制事件 / 运行快照已由 A01 落地并回补本文件 §8；`Signal` / `Issue` / `ResourceRevision` / `Release` 仍待 D01/D02/V01/V02 落地。
2. 幂等记录/意图/收据的具体文件名与清理保留期由归属卡确定，但不得违反 §2/§3 语义。
3. A01 若引入专用冲突错误码，须同步 protocol `ERROR_CODES`、server `STATUS_BY_CODE`（409）与本文件 §3.2。
4. 浏览器交互与截图证据在 R01 验证；`pnpm verify:offline` 只证明构建/类型/单测/HTTP 冒烟。


---

## 8. A01 落地回补（自动化协议与纯状态机，`schemaVersion: 1`）

### 8.1 协议导出（`packages/protocol/src/index.ts`）

- 常量：`AUTOMATION_MODES`（`assist/improve`）、`AUTOMATION_STATES`（`queued/running/paused/stopping/stopped/cancelled/awaiting_approval/failed`）、`AUTOMATION_STEPS`（`analyze/prepare_suite/validate/baseline/quick/full/decide`）、`AUTOMATION_RECEIPT_STATES`（`reserved/running/completed/failed/cancelled/unknown`）、`AUTOMATION_CONTROL_EVENT_KINDS`、`AUTOMATION_REASON_CODES`（B02 的 `EVAL_REASON_CODES` + 自动化专用停止原因 `unsupported_operation/not_authorized/source_invalid/cycle_inactive/revision_conflict/request_conflict/idempotent_replay/job_in_flight/needs_human_selection/needs_confirmation/advice_only/needs_task_edit/mechanical_failed/no_improvement/assist_complete/already_promoted/ready_for_approval/paused_by_user/cancelled_by_user/taken_over`）。
- Schema：`AutomationAttemptSchema`、`AutomationRunSnapshotSchema`、`AutomationBudgetSchema`（`maxDurationMs/maxDiagnoses/maxReflections/maxCandidates/maxSuiteRuns/maxQuickRuns/maxModelRequests/maxTokens`，`maxTokens=0` 表示无付费 token 预算而非无限）、`AutomationUsageSchema`（`tokens: null` 表示未知，不强制为 0）、`StepReceiptSchema`、`AutomationControlEventSchema`（strict）、`AutomationRequestRecordSchema`。
- 新记录顶层必须写 `schemaVersion: 1`；旧数据无 `AutomationAttempt` 时读取返回空，不回填、不改写旧循环。
- 最小完整样例：`packages/runtime/test/fixtures/m7-a01/{attempt,receipt,event,request}.json`（合成数据；与 `fixtures/m7-legacy` 的旧记录并存）。

### 8.2 运行模块（`packages/runtime/src/evals/`）

- `automation.ts`：导出 `decide(snapshot)`、`automationOperationKey(attemptId, step, ordinal)`（= `${attemptId}:${step}:${ordinal}`）、`isAutomationReasonCode`、`AUTOMATION_DECISION_COMMANDS`。`decide` 是纯函数，不读系统时钟/随机数/存储/UI，不调用 `approveProposal` 或写生效资源；相同输入始终返回相同 `AutomationDecision`：
  - `{ kind: "action", action: AutomationStep, mode, replayMode, reason, nextAction, diagnosisId?, baselineRunId?, proposalId?, reuseDiagnosis? }`
  - `{ kind: "stop", state, step, reasonCode, reason, nextAction?, idempotent? }`
- `decide` 输入快照（`AutomationDecisionSnapshot`）：`command`（`start/continue/pause/resume/cancel/takeover`）、`now/requestId/actor/expectedRevision`、`authorization`（`authorized/mode/policyRevision/replayMode/replayAuthorized?/nextRoundAuthorized?`）、`cycle`、`snapshot`（冻结来源/目标/任务修订/评分版本/模型/环境摘要/回放模式/夹具引用）、`attempt`、可选事实 `current/diagnosis/suite/baseline/proposal/fullRun/approval/job/budgetState/history`。
- 关键规则：
  - 启动/续步先校验来源与循环/场景归属、授权与策略修订、活动状态、`expectedRevision`、作业互斥、预算与冻结环境（任务修订/评分版本/模型/环境摘要变化 → `stale_evidence`；回放模式/夹具变化 → `replay_mismatch`）。归档/放弃不可启动；重开必须重新授权；已晋升循环需 `authorization.nextRoundAuthorized: true` 才能开启全新 attempt，旧候选/旧审批依据不能复用（`already_promoted`）。
  - `analyze`：绑定且来源匹配的诊断复用；未绑定则 action `analyze`；新目标关联不明 → `needs_human_selection`；纯 MCP 根因 → `advice_only`（停止，零反思）；混合/不可行动 → `needs_confirmation`。
  - `prepare_suite`：已有绑定套件原样复用（action `validate`），否则草稿完整时 action `prepare_suite`，草稿不完整/无可观察/占位 → `needs_task_edit`。
  - `validate`：预检 invalid → `criteria_invalid`；needs_review/未确认期望/缺 target/缺 regression/缺 holdout/留出同源或 `holdoutIndependent:false` → `evidence_missing`；占位/无可观察检查 → `criteria_invalid`；缺精确回放/未授权/回放模式不一致 → `replay_mismatch`；`recorded` 要求录制夹具与授权，`baseline_mock` 要求回放选择已确认且授权；`improve` 必须有 regression 与独立 holdout，`assist` 只需 target；可选 `evaluationPack` 必须带 `ref/version/reviewedBy`。
  - `baseline`：缺同模式基线 → action `baseline`；执行故障（run_error/timeout/cancelled/tool_error）→ 独立 `failed/cancelled`（不记业务 0 分）；待人工复核/缺结果/未覆盖 target → `paused/evidence_missing`；全部可编辑目标满分 → `stopped/not_reproduced`（零反思）；`assist` → `stopped/assist_complete`；`improve` 已复现 → action `quick`（复用基线 ID）。
  - `quick`：无草稿 → action `quick`（单候选、不自动重试）；机械失败 → `mechanical_failed`；超时 → `failed/model_timeout`；回放错配 → `paused/replay_mismatch`；无提升 → `no_improvement`；其余失败 → `quality_failure`；候选被编辑 → `stale_evidence`；通过 → action `full`（同一 `proposalId`）。
  - `full`：未全评 → action `full` 同草稿；候选编辑/任务/环境/评分版本漂移 → `stale_evidence`；回放不匹配/门禁 replay_mismatch → `replay_mismatch`；运行故障单列；待人工复核 → `paused/evidence_missing`；门禁失败 → `stopped/quality_failure`（仅报门禁未过，不输出留出/回归明细，不反馈给下一轮生成）；通过 → action `decide`。
  - `decide`：再次读取报告/审批资格；`approval.eligible !== true` 按 issue 归类为 `stale_evidence/replay_mismatch/tool_error/evidence_missing` 并暂停；通过且证据有效 → `stopped/awaiting_approval` + `ready_for_approval`（自动流程终点，禁止审批/写生效资源）。`pause/cancel/takeover/resume` 有幂等/暂态处理；`cancel` 在作业执行中返回 `stopping`。
  - 预算：按 attempt 计数器检查诊断/反思/候选/整套/快验/模型请求/时长/token 上限；`usageUnknown: true` 暂停后续模型调用；超限 `stopped/budget_exhausted`；`maxTokens<=0` 禁止无人值守消费。
- `automation-store.ts`：`AutomationStore` 命名空间 `$AGENT_HOME/evals/automation/{attempts,receipts,events,requests}/`；所有写入同目录临时文件 + rename；`init()` 显式建目录，读取不建目录/不重写旧文件；未知 `schemaVersion`/损坏记录抛 `RuntimeError("INVALID_STATE", ...)` 并保留原文件。`saveAttempt` 强制一循环最多一个未结束 attempt（`BUSY`）、`expectedRevision` 冲突与 revision 不回退、requestId 不可改写；`saveReceipt` 强制唯一键 `attempt+step+ordinal`、`operationKey` 稳定、已结算收据不可改；`appendEvent` 按 `event.id` 去重并排序；`checkRequestIdempotency/saveRequest` 同 requestId 同 scope+payloadDigest 重放，不同内容抛 `INVALID_STATE("请求冲突：requestId 重放内容不一致")`；`automationPayloadDigest` 对规范化 JSON 做 sha256。

### 8.3 验证

- `packages/runtime/test/evals-automation.test.ts`（20 项）：协议 schema/样例、start/续步校验、两种回放模式、analyze/prepare_suite/validate、baseline/quick/full/decide 表驱动分支、控制命令、旧数据/只读、预算停止、store 持久化/收据唯一键/事件去重/请求幂等/损坏版本 fail-closed/旧 fixture 零写入。
- `packages/protocol/test/schemas.test.ts` 新增 A01 协议 schema 校验（总 36 项）。
- A02 可直接在 `automation.ts` 的预算判定/usage 字段与 `automation-store.ts` 的收据/请求记录上扩展账本；A03 可复用 `decide` 与 `AutomationStore`；A04 可按 §8.1 字段读取最新 attempt 与步骤。

---

## 9. A02 落地回补（自动化预算账本与 EvalCenter 接入，`schemaVersion: 1`）

### 9.1 协议导出（`packages/protocol/src/index.ts`）

- 常量：`BUDGET_ENTRY_KINDS`（`attempt_start/diagnosis/reflection/candidate/suite_run/quick_run/quick_baseline/isolated_task/model_request/post_check`）、`AUTOMATION_TOKEN_ACCOUNTING_MODES`（`post_metered/hard_capped`）。
- Schema：`BudgetCountersSchema`（`attempts/diagnoses/reflections/candidates/suiteRuns/quickRuns/quickBaselineRuns/isolatedTasks/modelRequests/tokens/durationMs`，缺省 0）、`AutomationBudgetSchema`/`AutomationUsageSchema` 增补可选 `maxIsolatedTasks/maxQuickBaselineRuns/maxModelRequestsPerIsolatedTask` 与 `isolatedTasks/quickBaselineRuns`（旧记录可读）、`BudgetAttemptBudgetSchema`、`AutomationDailyBudgetSchema`（全部 `max*` 字段必填，含 `maxTokens`，无默认无限值）、`AutomationBudgetQuickLimitsSchema`（单题 ≤90s、反思 ≤45s、快验总计 ≤150s）、`AutomationBudgetPolicySchema`（`schemaVersion:1, scenarioId, revision, maxConcurrentAttempts, perAttempt, daily, quickLimits, tokenAccounting, providerTokenLimitVerified, updatedAt`；`perAttempt.maxTokens` 与 `daily.maxTokens` 必须显式设置；`hard_capped` 必须 `providerTokenLimitVerified:true`，否则拒绝解析）、`BudgetLedgerEntrySchema`（`state: reserved/settled/cancelled/unknown`，`utcDay: YYYY-MM-DD`，`reserved` 必有，`actual?`，`usageUnknown`，`reservedAt/settledAt?/reasonCode?`）、`BudgetLedgerRecordSchema`、`BudgetActiveAttemptSchema`/`BudgetActiveAttemptsRecordSchema`。

### 9.2 运行模块（`packages/runtime/src/evals/budget.ts`）

- 账本目录：`$AGENT_HOME/evals/automation/ledger/<scenarioId>/{policy.json, active.json, <YYYY-MM-DD>.json}`；严格 `schemaVersion:1`，损坏/未知版本 fail-closed 保留原文件；同步读改写 + 同目录临时文件 rename，按场景串行；读取不建目录/不重写。键按 `scenarioId`，删循环/改名/重启不重置日额度；UTC 日按预留发生日分桶，结算始终更新原预留日文件。
- 有效用量（`effectiveEntryCounters`）：`reserved/unknown` 保留全部 `reserved`；`settled/cancelled` 取 `actual`（无 `actual` 为零，用于排队取消）。合计永远由明细求和，不重复累加聚合 usage。
- `AutomationBudgetLedger`：`savePolicy/getPolicy`、`beginAttempt/endAttempt/getActiveAttempts`（并发上限 `maxConcurrentAttempts`、每日 attempt 额度、`requireHardTokenCap` 时拒绝未验证硬上限策略；新 attempt 仍受每日额度）、`reserve`（未配置策略拒绝；`usage_unknown` 阻塞后续；逐维度检查 attempt/UTC 日计数、token 到限后拒绝新模型动作、时长到限拒绝新动作；`operationKey` 重复同内容幂等返回 `duplicate`、异内容冲突）、`settle`（终态唯一结算，重复同内容幂等、异内容拒绝；`settled` 必须带 `actual`）、`release`（未执行/排队取消零消费）、`markUnknown`（保留预留并标 `usage_unknown`）、`reconcileUnknown`（人工对账后转 settled）、`listUnsettled`、`getDayUsage/getAttemptUsage/listEntries/listDays`、`previewStart`（`allowed/reason/message`、`perAttempt/daily/quickLimits/dailyUsed/dailyRemaining`、`activeAttempts/maxConcurrentAttempts`、`tokenAccounting/tokenHardCapGuaranteed/requireHardTokenCap`、`reuseBaselinePlan`、`planned`、`unestimable` 含 post_metered 时“tokens（事后计量，无法保证硬封顶）”；要求硬上限但未验证时 `allowed:false, reason:"hard_token_cap_required"`）。
- 离线试点初值助手：`createOfflinePilotAttemptBudget(maxTokens, overrides)`（并发/诊断/反思/候选/套件/快验/临时基线/隔离任务/请求/时长与单任务请求上界；`maxTokens` 必须显式传入）与 `createOfflinePilotDailyBudget(maxTokens, overrides)`；不会自动写入未设置 `maxTokens` 的策略。
- 上下文与接缝助手：`withAutomationBudgetContext({ledger, scenarioId, attemptId, step, ordinal, quick?, signal?, maxModelRequestsPerTask?, tokenReservePerModelCall?}, fn)` 及 `getAutomationBudgetContext`；`reserveBudgetModelCall/settleBudgetModelCall`（diagnosis/reflection 计数各一、每个模型调用至少 1 次 `modelRequests` 预留、可用 `tokenReservePerModelCall` 预留 token 上界；结果带 `usage.totalTokens` 时按实际核销，缺失/取消无 usage 标 `usage_unknown` 保留预留；取消且已知实际用量按 `cancelled` 计实际）、`reserveBudgetSuiteRun/settleBudgetSuiteRun`（按 `taskCount × maxModelRequestsPerIsolatedTask` 预留 `isolatedTasks/modelRequests` 与套件/快验/临时基线计数；实际任务数/请求/tokens/时长核销；失败/取消保留已发生；零任务取消零消费）、`reserveBudgetCandidate/settleBudgetCandidate`（候选计数）、`budgetModelTimeoutMs/budgetTaskTimeoutMs`（快验 90s 单题、45s 反思、150s 总时限与 attempt 剩余时长只收紧不放松）、`assertBudgetTimeRemaining`、`assertBudgetTaskContinuation`（下一任务前按权威账本剔除当前预留后复核取消/时长/真实余量/下一任务请求上界；缺失 usage 停止后续任务）。
- 内核接缝：`kernel/sdk.ts` 的 `KernelIsolatedRunResult` 新增可选 `modelRequests`（统计 `message.completed` 的 assistant 消息数）；未改动既有 `usage` 可选语义。`test/helpers/m7-harness.ts` FakeKernel 记录 `timeoutMs` 并默认补 `modelRequests`（aborted 为 0；trace 输出保持旧字段）。

### 9.3 EvalCenter 接入（`packages/runtime/src/evals/center.ts`）

- `completeModelText(..., budgetKind: "diagnosis"|"reflection"|"other")`：调用前按类型预留并应用收紧后的超时，`finally` 用实际 `usage/modelRequests/时长/取消或错误` 核销；未激活上下文时行为不变。`analyzeSession` 标 `diagnosis`，单候选快捷反思标 `reflection`（快验 45s 收紧）。
- `executeSuiteRun`：分类 `transient && candidate === null → quick_baseline`、`transient && candidate !== null → quick_run`、其余 `suite_run`；进入执行前先按整套可执行上界预留，额度不足直接抛错（不创建 run、零内核调用）；逐任务前复核信号/时间/真实余量并收紧单任务超时（含当前套件已耗时）；任务循环记录实际尝试任务、`modelRequests`、tokens 与时长；失败/取消保留实际（任一任务 usage 缺失或请求数缺失 → `unknown` + `usage_unknown` 保留预留并停止后续任务）；取消且零任务启动 → 零消费；实际已发生但非取消的失败按实际结算；未激活上下文时既有手工流程/返回值不变。
- `generateCandidateFromDiagnosis`：在创建草稿提案前预留 `candidates:1`，创建成功核销、失败/取消释放；`evaluateProposal` 复用锁定基线不会调用 `executeSuiteRun`，因此不重复扣基线套件次数；快验若另跑临时基线按 `quick_baseline` 单独记账，候选快验按 `quick_run`。
- 手工 GEPA 演化预算（`cost.reflectionCalls` 等）保留不替换；`post_check` 作为独立授权动作的账本类型计入 UTC 日额度，A03/A04 接入前不会由审批自动触发付费调用。

### 9.4 验证

- `packages/protocol/test/automation-budget.test.ts`（2 项；protocol 总计 38 项）：显式 token 限额/硬上限校验、quick 上限、账本/活动尝试 strict schema。
- `packages/runtime/test/evals-budget.test.ts`（20 项；runtime 总计 306 项）：假时钟 + 同步屏障覆盖刚好到限、差一个单位、两个并发申请最后一份额度、跨 UTC 日、缺 usage、重复核销/冲突、崩溃重启后预留/未知/对账、排队取消零消费、运行中取消实耗不丢、时长与 token 逐任务复核、每日 attempt 额度与 post_check、锁定基线复用不重复扣；`EvalCenter` 接入覆盖诊断/反思/候选/临时基线/快验/正式套件计数及手工流程零影响；账本合计与明细逐字段核对。
- A03 可用 `beginAttempt/endAttempt` + `withAutomationBudgetContext` 包裹现有作业，并从 `AutomationBudgetLedger` 读取 `getDayUsage/getAttemptUsage/previewStart/listUnsettled`；A04 展示 `previewStart` 的限额/复用计划/不可估项与 `tokenAccounting` 标签（post_metered 明示“事后计量”，硬上限模式才可宣称硬封顶）。

---

## 10. A03 落地回补（队列外调度、取消、重启与运行时守卫，`schemaVersion: 1`）

### 10.1 协议增补（`packages/protocol/src/index.ts`）

- `EvalJobSchema`：可选 `operationKey`（`trim min1 max240`）与 `attemptRevision`（非负整数），随预分配 `jobId` 在注册作业时保存。
- `AUTOMATION_REASON_CODES`：追加 `restart_required`（重启后暂停、确认恢复态）。
- `AutomationRunSnapshotSchema`：可选 `workspace`（创建工作区身份冻结，用于执行前后工作区变化检测）。
- `AutomationAttemptSchema`：可选 `jobOperationKey`、`replayAuthorized`、`nextRoundAuthorized`（恢复/续步沿用授权范围与作业关联）。
- `StepReceiptSchema`：可选 `attemptRevision`（与 `jobId/operationKey` 一起登记，完成回调核对）。
- 兼容：以上均为可选字段，A01/A02 既有记录与 fixtures 不改写、仍可解析；未对旧循环回填 attempt。

### 10.2 队列外协调器（`packages/runtime/src/evals/automation-coordinator.ts`）

- `AutomationCoordinator` 由 `runtime.ts` 注入既有服务动作（`AutomationCoordinatorActions`：`getCycle/getScenario/getDiagnosis/getSuite/getRun/getProposal/getJob/precheckSuite/approvalFacts/environment/isJobInFlight/waitForJobExit/cancelJob/enqueueAnalyze/createSuite/enqueueBaseline/enqueueQuick/enqueueFull`），**不把总控作为 EvalJob 入队**；每条 attempt 使用独立 Promise 锁（`withLock`）与单驱动循环（`driving` 去重），每次持锁只读快照 → `decide()` → 写意图/收据 → 最多入队一个既有 job → 释放锁 → 在锁外 `waitForJobExit` 等作业真正退出，再按 attempt 新修订继续。
- 作业注册：`jobId = "job_" + sha256(operationKey).slice(0,12)` 确定；分配 `ordinal`/`operationKey = automationOperationKey(attemptId, step, ordinal)`；先写 `reserved` 收据（含 `jobId/attemptRevision/reservedUsage`）并保存 attempt 的 `jobId+jobOperationKey`/修订与 `automation.step_scheduled` 事件（意图崩溃点），再调用注入动作注册作业；`EvalCenter` 在 `enqueueJob/runEvalAsync/evaluateProposalAsync/generateEvalCycleCandidateAsync/analyzeEvalCycleAsync` 接收 `{jobId, automation}`，把 runner 包在 `withAutomationBudgetContext` 中，并把 `jobId+operationKey+attemptRevision` 写入 `EvalJob`。完成/恢复时校验 `jobId === receipt.jobId`、`job.operationKey === receipt.operationKey`、`job.attemptRevision === receipt.attemptRevision`；不匹配的旧回调/重复事件不消费结果，转人工暂停并保留未知预留。
- 步骤：同步步骤 `analyze`（复用诊断）、`prepare_suite`（调用注入 `createSuite`，写 `completed` 收据与 `resultRef`）、`validate`（预检/授权复核）、状态机决定步骤均写收据；异步步骤 `analyze/baseline/quick/full` 各对应一个既有 job。执行前按 `AutomationBudgetLedger.checkCapacity` 做容量预检（A02 账本仍是唯一权威）；作业结束后按结果/失败分类推进；`decide()` 的停止结果落为 `paused/stopped/failed/cancelled` 并记录原因码；循环有 `maxStepsPerRun`（默认 40）上限，超出转 `failed/unsupported_operation` 并写明确下一步，不递归空转。
- 完成/回调幂等：作业完成先写收据 `settledAt`（`after_receipt_settled` 崩溃点）再更新 attempt 引用（`after_job_result` 崩溃点），重复消费同一 job/收据为 no-op；中断/缺失/未知结果的作业把仍 `reserved` 的账本条目 `markUnknown`（保留预留、置 `usage_unknown`）、收据置 `unknown`、attempt 暂停转人工，不猜测成功也不自动重发。
- 控制：`start` 请求幂等（`AutomationStore` 的 `requestId` scope `{cycleId, resourceKey: attemptId}` + payload digest；重放返回原 attempt 零额外调用，冲突抛错），校验策略/授权/修订/预算/硬上限要求后 `beginAttempt` 并驱动；`pause` 持久化 `paused/paused_by_user`（在飞作业继续完成当前步但不派新步骤）；`resume` 仅接受 `paused`，重新校验未知收据/`usage_unknown`、授权/策略修订、证据漂移与预算后显式继续；`cancel`/`takeover` 先持久化 `stopping`（保留 `jobId`）并禁止续步，再取消子作业、传播 AbortSignal、等待 `waitForJobExit` 与 `isInFlight` 为假，最后释放锁写 `cancelled`/`stopped(taken_over)`、`endAttempt` 并结束账本活动注册；`cancelled` 终态不代表 runner 已退出。重复 control 幂等；`expectedRevision` 冲突抛 `INVALID_STATE`（409）。
- 启动恢复 `recoverOnStartup()`：顺序依赖 `EvalJobManager` 先标记非终态作业失败（保留 `startedAt`）与 `EvalCenter` 先完成 cycle/evolution 中断清理；扫描 `queued/running/stopping` 与带 `jobId` 的 `paused` attempt，核对收据/账本/证据：确认完成的 job 结果只消费一次并置 `paused/restart_required`；未启动/排队被中断且无已预留消费的 `reserved` 意图保留 `jobId+operationKey` 并暂停，等待显式 `resume` 沿用原键重试；已启动/未知/缺失作业把预留标未知、收据标 `unknown`、暂停转人工；同步未完成收据取消；恢复过程不调用 enqueue/wait/cancel、不发任何付费模型调用；二次恢复零写入。`Runtime.create` 构建 `EvalCenter` 后再构造 `AutomationCoordinator` 并调用 `recoverOnStartup()`（顺序：已有 job 清理 → cycle 中断清理 → 收据/预算/证据核对 → 暂停/消费确认结果）。
- 执行前后漂移：冻结快照包含来源/目标摘要/场景/套件/任务修订/评分版本/模型/环境摘要/回放模式/夹具引用/工作区；每次继续/恢复/重新派发前（含恢复出的 pending 意图）比较场景存在与权限归属、工作区、模型、环境摘要、评分版本、任务修订、夹具引用、回放模式、目标摘要与工作基线；变化时 `stale_evidence` 暂停、取消未执行的陈旧收据、保留已完成旧结果（`baselineRunId`/`fullRunId`/收据 `resultRef` 可追溯），修题后必须重新 validate/新基线，不复用旧快验；holdout 明细不进入协调器决策/事件/生成提示。
- 预算：启动走 `previewStart` + `beginAttempt`（拒绝未配置策略/未验证硬上限/并发超限）；每步预检 `checkCapacity`；作业通过 `EvalCenter` 的自动化 runner 使用 `withAutomationBudgetContext` 记账；结束/取消/接管 `endAttempt`；未知预留保留并阻塞后续（`usage_unknown`）。

### 10.3 作业作用域与保留集合（`jobs.ts` / `center.ts` / `store.ts` / `runtime.ts`）

- `jobs.ts`：`enqueue` 支持预分配 `jobId`（安全字符校验）并持久化 `operationKey/attemptRevision`；仅允许覆盖“已失败且 `startedAt===undefined`”的旧排队记录（重启恢复重试同一意图），已启动/完成作业不可覆盖；新增 `waitForExit(id)` 等待队列/运行 Promise 真正退出，既有 `wait` 语义保持不变。
- `center.ts`：新增只读 `automationEnvironment(scenarioId, suiteId?)`（场景存在/模型/环境摘要/评分版本/任务修订/工作区）、`automationApproval(proposalId)`（复用 `proposalApprovalIssue`/原因码映射，含 cycle 非活跃→`cycle_inactive`）、`ownerCycleForSuite(suiteId)`；所有异步作业入口支持 `EvalJobEnqueueOptions`（`jobId`、`automation` 上下文含 `ledger/attemptId/scenarioId/step/ordinal/operationKey/attemptRevision/quick/signal`）并在自动化 `runEvalAsync` 基线失败时返回 `resultRef` 供状态机分类；非自动化调用路径不变。
- `store.ts`：`referencedRunIds()` 增加严格扫描 `automation/{attempts,receipts,events}`（`schemaVersion===1`、字段结构校验；JSON/版本/结构损坏抛错使 `pruneRuns` 跳过裁剪并保留原文件），把 attempt 的 `baselineRunId/fullRunId`、收据 `resultRef.id`、事件 `refs[].id` 加入保留集合；既有 cycles/proposals/evolutions 与未结束引用继续保护；夹具、审批记录与快照文件本身不参与 run 裁剪，其引用/来源不被改写。对应测试覆盖自动化引用 run 保留、收据独占引用保留、旧无引用 run 被裁剪、损坏自动化记录 fail-closed。
- `runtime.ts`：`Runtime.create` 构造 `AutomationStore`、`AutomationBudgetLedger`、注入动作映射（`runtime.analyzeEvalCycleAsync`/`evals.runEvalAsync`/`generateEvalCycleCandidateAsync`/`evaluateProposalAsync`）与 `AutomationCoordinator`，完成启动恢复后暴露 `getAutomationCoordinator()`；`analyzeEvalCycleAsync` 增加可选 `EvalJobEnqueueOptions` 并仅在非自动化调用时做占用守卫。手动竞争守卫（抛 `RuntimeError("BUSY")`，HTTP 映射 409，消息含“请先停止并接管”）：修改/删除任务集、任务期望确认、回放夹具选择、创建/修改/审批/驳回候选、手动评测候选、改目标/归档/放弃/删除循环、手动重新分析、手动生成候选、手动演化、上线后复测；`assertNoActiveAutomationForCycle/Suite/Proposal` 检查非终态 attempt（`awaiting_approval` 等终态视为已结束，可接管）；既有逐任务评测/演化互斥保留。普通手工 `runEvalAsync` 作业不与自动流程共用总控锁，可在自动作业旁排队完成。

### 10.4 验证

- `packages/runtime/test/evals-automation-coordinator.test.ts`（25 项）：
  - 端到端 analyze 复用 → prepare_suite → validate → baseline → quick 草稿 → full → `awaiting_approval`，逐收据/事件/账本合计核对；assist 模式 `assist_complete` 与 `not_reproduced` 零反思；同步 `prepare_suite` 创建套件与收据；真实 `analyze` job 注入动作 + 诊断预算核销。
  - 控制：start 幂等重放/冲突/修订冲突/归档拒绝/并发 BUSY/硬上限未验证拒绝与已验证运行；`maxStepsPerRun` 防空转；`pause` 在飞作业收尾后停 + 显式 `resume`；策略修订后 `resume` → `paused/not_authorized`；执行中任务修订/恢复前目标摘要漂移 → `stale_evidence` 保留旧结果并取消陈旧意图；排队取消零模型调用且 `stopping` 持久化到 runner 退出；执行中取消不发布 passed 候选、已核销实耗保留、未知预留保留；`takeover` 排队作业收尾后解锁并幂等；手工 `runEvalAsync` 作业与自动流程并排完成，证明队列不自锁。
  - 崩溃注入（`onHook`）：`after_intent`（无 job 记录）、`after_job_saved`（排队未启动 job 被重启清理）、`after_job_result`（结果已落盘未核销）、`after_receipt_settled`（收据已结算未续步）、运行中模型调用未返回（未知结果/账本 unknown）、quick 草稿完成但未续步（重启只消费一次、无重复提案）、篡改 `operationKey` 的完成回调被拒绝；每例重建 `EvalCenter/AutomationCoordinator`，核对收据、调用计数、草稿/提案数量、账本实际/未知、二次恢复零写入与无额外消费。
  - 保留：`pruneRuns(1)` 保留 attempt/receipt 引用的 run、裁剪无引用旧 run，损坏 automation JSON 时跳过裁剪。
- `packages/runtime/test/evals-automation-runtime-guards.test.ts`（1 项）：真实 `Runtime.create` 下活跃自动推进与手动改目标/改删任务集/确认期望/手动生成/审批/评测/演化/复测竞争均返回 `RuntimeError("BUSY")` 且消息含“先停止并接管”，零状态变更；终态清理后手动编辑恢复可用。
- 相关既有测试保持通过：`packages/runtime/test/evals-jobs.test.ts`（jobs 等待/取消/串行队列）、`evals-budget.test.ts`（20 项 A02 账本与接入）、`evals-automation.test.ts`（20 项 A01 状态机/store）；`pnpm verify:offline` 全量构建/类型/单测/HTTP 冒烟/benchmark 见 `artifacts/verify/summary.json`。
- 未做/未验证：HTTP GET/POST 自动化路由与 Web 面板属 A04（本卡不接生产入口）；启动顺序中 V02 release 意图恢复待 V02；真实模型/真实业务样本（B04/R02）与浏览器人工点按（R01）不在本卡范围；无任何外部网络/凭据调用。

### 10.5 后续交接

- A04：`Runtime.getAutomationCoordinator()` 已提供 `start/pause/resume/cancel/takeover` 与只读 `store`/`ledger`；路由层按 §3.2 对输入做 `requestId/expectedRevision`、`actor` 服务端生成、`previewStart` 展示；`GET` 只读返回最新 attempt/步骤/活动 job/预算/停止原因/下一步（不返回原始快照），无 attempt 旧循环返回空值；`RuntimeError("BUSY")` 已映射 409 并带“先停止并接管”，`INVALID_STATE` 同 409。审批/写生效目录不在 coordinator 路径中。
- B04/V02/D01：继续遵守只写自己的命名空间与文件锁；保留集合扫描已覆盖 `automation/`，新增版本/发布记录引用 run 时在 `EvalStore.referencedRunIds()` 按严格解析扩展，损坏记录继续 fail-closed 跳过裁剪。

## 11. A04 落地回补（内部接口、四阶段体验与浏览器证据）

### 11.1 协议增补（`packages/protocol/src/index.ts`）

- `EvalAutomationStartBudgetSchema = BudgetAttemptBudgetSchema.partial()`：启动请求只允许显式覆盖单次 attempt 预算子集，完整预算由服务端合并策略 `perAttempt` 后产生（`attempt.budget` 为完整值）；覆盖值高于策略上限时服务端拒绝（`INVALID_COMMAND` → HTTP 400），不产生 attempt。
- `EvalAutomationStartInputSchema`：`requestId`（trim 1–120）、`expectedRevision`（非负整数）、`mode: assist|improve`、`budget`（默认 `{}`）、`replayMode`，可选 `requireHardTokenCap/replayAuthorized/nextRoundAuthorized`；身份 `actor`、来源会话/场景/目标摘要均不从请求体读取，由服务端按循环与运行时注入。
- `EvalAutomationControlInputSchema`：`requestId`、`expectedRevision`，可选 `authorized/replayAuthorized/nextRoundAuthorized`；不接收自由文本/审批字段。
- 视图类型：`EvalAutomationSourceSummary`（sessionId/sessionTitle/scenarioId/scenarioName）、`EvalAutomationAttemptSummary`（仅白名单字段：id/cycleId/scenarioId/requestId/revision/mode/state/step/budget/usage/policyRevision/replayMode/replayAuthorized/nextRoundAuthorized/baselineRunId/quickRunId/fullRunId/proposalId/reasonCode/nextAction/createdAt/updatedAt，**不含原始 `snapshot`**）、`EvalAutomationBudgetView`（policyRevision/perAttempt/activeAttempts/today/remaining/reusePlan/unestimable/tokenAccounting/tokenHardCapGuaranteed/configured/allowed/reasons）、`EvalCycleAutomationView`（cycleId/revision/attempt/state/step/activeJob/budget/reasonCode/nextAction/source）、`EvalAutomationControlResult`（attemptId/status/state/step/revision/jobId?）。全部仅新增导出，不影响 A01–A03 旧记录。

### 11.2 Runtime 与协调器入口（`runtime.ts` / `automation-coordinator.ts`）

- `AutomationCoordinator` 新增异步入口 `startAsync/resumeAsync/cancelAsync/takeoverAsync`：在返回前持久化 attempt/`stopping` 状态与请求记录，把驱动/清理循环放到后台（`void driveAttempt/finishStop(...).catch()`），使 HTTP 202/200 快速返回；既有同步 `start/resume/cancel/takeover` 保持供测试与内嵌调用使用。`resolveAttemptBudget(requested, policy)` 拒绝超过策略 `perAttempt` 的覆盖并合并缺省值；`prepareStart` 将预算纳入 payload digest 并随 attempt 持久化。
- `Runtime` 新增 `getEvalCycleAutomation/startEvalCycleAutomation/pauseEvalCycleAutomation/resumeEvalCycleAutomation/cancelEvalCycleAutomation/takeoverEvalCycleAutomation`；每个循环按 `withAutomationLock(cycleId)` 串行化 start/control，防止双击/多标签竞态。
- `GET` 视图：校验循环存在（未知 404）；调用 `previewStart` 构造预算视图（`configured` 仅在存在策略时 true，`tokenHardCapGuaranteed` 仅在 `hard_capped` 且已验证明细时为 true，`unestimable` 明示事后计量不可硬封顶）；`attempt` 为安全摘要（删除 `snapshot` 字段，不返回冻结环境原始快照）；`activeJob` 仅在子作业 `queued/running` 时给出 id/kind/status/progress；`revision = attempt?.revision ?? 0`；旧循环无 attempt 返回 `attempt:null/state:null/step:null/activeJob:null/reasonCode:null/nextAction:null`；来源优先 attempt 冻结来源，否则循环来源。
- `start`：由运行时注入 `actor={role:"user",id:"platform"}`、`authorized:true`，按输入透传 `replayAuthorized/nextRoundAuthorized/requireHardTokenCap/budget`；重复 `requestId` 同内容返回原 attempt（零额外调用/零模型请求），异内容 409；`expectedRevision` 冲突 409。
- 控制命令：按 `action:attemptId` 作用域与 `{action,cycleId,attemptId,expectedRevision,...}` payload digest 写 `AutomationRequestRecord` 幂等记录；`pause` 只阻止新步骤并让当前步收尾；`resume` 仅接受可恢复的 paused attempt 并重新校验授权/策略/证据/预算；`cancel`/`takeover` 先进入 `stopping` 取消子作业并等待清理，再落 `cancelled`/`stopped(taken_over)`；无 attempt 的控制请求 409 `INVALID_STATE`。
- 状态机/协调器无 `approveProposal` 或写生效提示词目录的调用路径；自动推进只到 `awaiting_approval`，审批仍由既有手工 `cycle/proposal` 流程执行。

### 11.3 内部 HTTP 路由（`packages/server/src/app.ts`）

- `GET /api/evals/cycles/:id/automation` → 200（未知循环 404）。
- `POST /api/evals/cycles/:id/automation/start` → 202 `{attemptId,status:"running",state,step,revision,jobId?}`；先归属/存在性检查（未知循环 404）再 Zod 校验（错误 400 `INVALID_COMMAND`），随后幂等/版本/预算/并发校验（409 `INVALID_STATE`/`BUSY` 或 400 超预算），最后异步受理。
- `POST /api/evals/cycles/:id/automation/pause` → 200；`resume|/cancel|/takeover` → 202；重复 requestId 返回当前 attempt 状态与修订；手动编辑/归档被自动化守卫以 409 `BUSY` 拒绝且消息含“先停止并接管”；终止/取消/接管清理后手动流程恢复可用。全部路由沿用服务端管理员鉴权。

### 11.4 Web API、面板与下一步优先级（`packages/web`）

- `api.ts` 新增对应 GET/5 个 POST 客户端方法。
- `evals/jobs.ts`：`evalJobProgressSummary(job)`（`kind · status（done/total）`）与 `isActiveEvalJob(job)`；`jobs.test.ts` 覆盖进度摘要与活动判定。
- `evals/nextAction.ts`：`NextActionKind` 扩展 `automation-readonly/stopping/running/paused/awaiting-approval/failed`；`NextActionContext.automation`；`buildNextActionContext(..., automation?)`；优先级：只读/接管清理 → stopping（含 `stopping`）→ running → paused/预算或证据阻塞（`budget_exhausted/model_timeout/usage_unknown/quality_failure` 等）→ awaiting_approval → failed → 终态回退原手工建议（stopped 且 `quality_failure` 显示“快验通过，完整验收未通过。原版本未变”，usage unknown 显示“模型用量未知，已停止新调用”，暂停显示“已暂停：…未生成候选。查看反例并修题”，超时不当作 0 分）。`nextAction.test.ts` 覆盖优先级、文案与终态回退。
- `components/EvalAutomationPanel.tsx`：挂载于循环工作区，显示当前步骤、状态/原因、来源/模式/回放、已花费/限额、下一步、活动子作业摘要与进度、预算政策/事后计量/不可估项/复用计划、开始表单（模式/回放/下一步授权）与控制按钮（开始/暂停/恢复/取消/接管，均带 `data-testid`）；仅活动/stopping 状态按 1.5s 轮询，窗口聚焦/可见性恢复时重读；`busyRef` 即时防双击/重复提交；`activeCycleRef+fetchSeqRef` 丢弃切换循环后的迟到响应；`cycleId` 变化重置本地状态；组件只读取服务端状态并在启动时生成一次 requestId，浏览器刷新不会自动重发 start。
- `pages/EvalsPage.tsx`：仅窄接线——读取面板视图作为 `buildNextActionContext` 第四参、重置切换时状态、`onChanged` 触发报告/job 重载、`onViewChange` 仅在关键字段变化时更新；自动化优先动作只滚动到面板（保持当前阶段），四阶段路由与全部手工按钮保留。

### 11.5 验证与浏览器证据

- 单测：protocol 38 / web 44（新增 `jobs.test.ts` 进度、`nextAction.test.ts` 自动化优先级/停止文案/终态回退）/ runtime 332 / server 13 = **427**；`pnpm verify:offline` 通过，e2e **345/345**，benchmark **1131/1131**。
- 服务测试 `packages/server/test/automation.test.ts`（3 项，真实 Fastify + Runtime + 本地合成 mock LLM）：鉴权/未知/坏输入/超预算/修订冲突/requestId 重放与冲突；improve 自动推进至 `awaiting_approval` 并验证无 `snapshot` 字段、预算视图、来源、提案通过但循环未晋升；关闭重建应用后状态保留、重放 start 零额外模型调用；pause→手动编辑/归档 409→resume→终态；cancel/takeover 幂等、空循环 409/旧循环空值。
- E2E `e2e/smoke.mjs` 新增 2 项：真实 HTTP 流程（空视图→start 202→重放同 attempt→第二标签页 409→等待 awaiting_approval 无 snapshot/用量>0/预算合并 10000/提案 gatePassed 且未晋升/未写生效目录→暂停态守卫归档与改目标 409 BUSY“先停止并接管”→cancel 幂等→归档成功→takeover 转 stopped/taken_over）；E2E 共 345 项通过。`e2e/mock-llm.mjs` 增加合成 `AUTO_HTTP_*` 输出分支，仅离线使用。
- 浏览器证据：用 `.claude/launch.json` 的 `reprise-lab`（`e2e/demo.mjs`，本地 mock LLM + 临时 agentHome）在 Browser 面板登录管理员令牌，经页面同源 API 合成 `auto-ui` 场景/来源会话/套件/策略并启动自动推进，打开 `/evals/cycles/<id>/decide` 验证面板展示“待人工审批 / att_… / 当前步骤：审批资格复核 / 修订 r14 / 来源与模式 / 下一步 / 已花费 Tokens 1344/10000 / 预算与可用额度（事后计量、policy r1、今日已用/剩余、单次上限、复用计划、不可估项）/ 下一步建议”，并确认无原始快照展示；截图保存为 `docs/screenshots/m7-a04-automation-panel.jpg`。浏览器点按交互（开始/暂停/恢复/取消/接管按钮、切循环迟到响应、刷新不重发）由面板代码守卫及服务端/E2E 测试覆盖，未引入 Playwright 自动化点击。
- 未做/未验证：未在浏览器中自动点按全部控制按钮与双标签页 UI（由 HTTP 测试 + 面板守卫覆盖）；真实模型/真实业务数据（B04/R02）不涉及；未接 V02 release 意图恢复；G2 退回按运维步骤执行：撤下/禁用启动入口或移除场景策略 `policy.json` 阻止新 start，使用 `pause/cancel/takeover` 结束在途并等待清理，保留自动化 attempts/receipts/ledger 与草稿，随后手工四阶段流程继续可用（`Runtime` 手动守卫在终态清理后放行）。

## 12. D01 落地回补（反馈入口、稳定引用与证据生命周期）

### 12.1 协议与存储（`packages/protocol/src/index.ts` / `evals/feedback.ts`）

- 协议新增：`EvalFeedbackRatingSchema`（`useful/unsolved`）、`EvalFeedbackReasonCodeSchema`（`fact_wrong/missing_evidence/missed_requirement/tool_failure/other`）、`EvalFeedbackInputSchema`（`requestId/sessionId/expectedRevision/rating: useful|unsolved|clear/reasonCode?/note?<=500`；仅 unsolved 可带 reasonCode，clear 不可带 note）、`EvalFeedbackRecordSchema`（`schemaVersion:1` + `feedbackId/scenarioId(null 允许)/workspaceId/sessionId/entryId/runId/rating(null 表示已撤销)/reasonCode?/note?/createdAt/updatedAt/revision/resourceRevisionRefs?`（D01 省略，V03 补运行开始生效资源引用，历史未知保持缺省））、`EvalFeedbackViewSchema`（追加 `sourceStatus: available|unavailable`）、`EvalFeedbackSessionViewSchema`（`sessionId/items/stats`）、`EvalFeedbackStatsSchema`（`useful/unsolved/pending(=active unsolved)/total/unavailable`）、`EvalFeedbackExportSchema`（`generatedAt/totals/byScenario/byReason/retentionDays`）、`EvalFeedbackRequestRecordSchema`（幂等请求记录，响应快照）。
- 稳定引用：常量 `FEEDBACK_RUN_ENTRY_CUSTOM_TYPE = "reprise-lab.run_entry"`；`SessionEntryViewSchema` 增补可选 `runId`；`run.completed` 事件 payload 增补可选 `replyEntryId`。均为可选，旧会话/旧事件零回填。
- 存储命名空间 `$AGENT_HOME/evals/feedback/`：`entries/<sha256(sessionId + "\0" + entryId)>.json` 与 `requests/<sha256(sessionId + "\0" + entryId + "\0" + requestId)>.json`（按会话+条目+请求分桶，避免不同会话相同 entryId/requestId 串用）；同目录临时文件+rename；读取不创建目录、不重写原件；未知 `schemaVersion`/损坏 JSON/字段无效/请求归属不一致抛 `RuntimeError("INVALID_STATE")` 并保留原件。记录只存引用与 ≤500 字备注，不复制整段回答、图片、工具返回或请求头。
- 生命周期：`FeedbackStore.pruneExpired({now, retentionDays=30, keepFeedbackIds})` 删除超期未采纳记录及其幂等请求（备注一并删除）；`keepFeedbackIds` 中的已采纳记录仅去除备注并保留最小审计字段（问题/关联由 D02 提供对应 ID 集合）；默认保留期 30 天为建议值，需负责人上线前确认。

### 12.2 运行时、稳定映射与发现授权（`kernel/sdk.ts` / `sessions/entries.ts` / `runtime.ts`）

- 稳定映射：内核在 `agent_settled` 且 `stopReason=completed` 时从会话持久化条目中找到最后一条最终 assistant 回复（忽略 toolUse/含 toolCall 中间消息与空文本），先 `appendCustomEntry("reprise-lab.run_entry", {runId, entryId})` 再发出 `run.completed`（携带 `replyEntryId`）；持久化失败仅跳过映射，不阻断聊天。重新打开既有会话时从已有 `run_entry` 映射恢复最大 `run_N` 序号，重启后新运行续号为 `run_2` 等，避免 runId 重复。`parseSessionEntriesJsonl` 两遍解析，将映射写入 assistant 条目的 `runId`，忽略未知/无效 custom 条目；旧会话条目无 `runId`，不伪造。
- Runtime 新增 `getEvalFeedback(sessionId)` / `putEvalFeedback(entryId, input)` / `exportEvalFeedback()`；`feedbackLocks` 按 `sessionId+entryId` 串行化投票写入。PUT 顺序：输入校验 → 会话/条目归属与回答角色/文本校验（session 可 active 或 archived；不存在 404；用户条目/错误条目 404；无稳定 `runId` 409 `INVALID_STATE`）→ `requestId` 幂等检查（同 payloadDigest 返回存储的首次响应且零写入，异内容 409 消息含 `requestId`）→ `expectedRevision` 校验（0 表示尚无记录，过期 409 消息含“修订冲突”）→ 生成/更新同一 `feedbackId`（`fb_` + 哈希），`scenarioId` 从会话场景标记且场景仍存在才关联（否则 null，不主动编造），`workspaceId` 取运行时工作区；保存记录与幂等响应（失败回滚并返回 500 `INTERNAL`“保存反馈失败，请稍后重试”，不泄漏路径）。
- 视图与来源状态：GET 按会话返回全部记录（含 `rating:null` 的已撤销记录，供 UI 获取当前 revision）与实时统计；`sourceStatus` 在会话文件仍可定位（active 或 archive 可恢复）且条目仍为 assistant、`entry.runId === record.runId` 且包含非空文本时为 `available`，否则 `unavailable`（“证据不可用”）。来源失效后不得进入自动分析（导出 `isFeedbackEvidenceAvailable(view)`），也不能再新提交反馈；归档不失效、永久删除归档会话后失效。`clear` 将同记录 `rating` 置 null、移除 reasonCode/note、revision+1，统计与 pending 同步减少；不触碰任何已审批版本/发布。
- 导出：`buildFeedbackExport` 仅输出总数、按场景（仅 scenarioId 与计数）和按原因分组计数，不含备注、entryId、sessionId、runId 或回答文本；`exportEvalFeedback` 异步计算来源可用计数（`unavailable`）。
- 发现授权与解耦：活跃会话的旧版 `discoveryEnabled` 观察在 `run.started` 与 `run.completed` 各检查一次；运行中关闭场景或删除场景后不再创建自动草稿循环；关闭/无场景时显式反馈仍可读写；反馈读写、重连订阅不触发扫描、不创建 eval job/run、不调用模型。

### 12.3 内部 HTTP 路由（`packages/server/src/app.ts`）

- `GET /api/evals/feedback?sessionId=<id>` → 200 `{sessionId, items[EvalFeedbackView], stats}`；缺 sessionId 400 `INVALID_COMMAND`；无来源且无记录 404；有记录但来源失效仍返回 200 且条目带 `sourceStatus:"unavailable"`。
- `PUT /api/evals/feedback/:entryId` → 200 `EvalFeedbackView`；body 为 `EvalFeedbackInputSchema`（失败 400）；未知资源/归属错误 404；无稳定引用/幂等冲突/修订冲突 409；存储失败 500 `INTERNAL`（可修正后重试）。全部沿用 `/api/evals` 管理员鉴权（普通 AK 403）。
- `GET /api/evals/feedback/export` → 200 分组统计（无正文/标识）。

### 12.4 Web 交互与现场映射（`Timeline.tsx` / `ChatPage.tsx` / `FeedbackControls.tsx` / `reducer.ts` / `api.ts`）

- 协议类型与 `api.ts` 新增 3 个客户端方法；`reducer.ts` 在 `run.completed`（带 `replyEntryId` 与 `runId`）时把最后一条最终 assistant 文本条目（非 tool_call 过程块）的临时 `m_N` id 替换为持久化稳定 `entryId` 并附上 `runId`；过程条目与无映射历史条目保持无 `runId`。
- `Timeline` 仅在管理员会话（`ChatPage` 传入 `feedbackEnabled = config.accessRole !== "normal"`）为带 `runId` 的最终非过程 assistant 文本回复渲染 `FeedbackControls`；加载失败静默降级不阻塞聊天；按 entry 使用 `feedbackBusyRef` 防双击；PUT 成功更新该条目并清错，失败保留旧视图、显示错误与“重试”按钮并复用同一 `requestId` 重试（网络未知结果也能幂等重放）；不写入聊天全局错误。
- 控件：有用 / 没解决（展开负向面板：5 个原因单选 + 可选备注 500 字上限与计数 + 保存/取消）/ 撤销（仅有效票显示）；`sourceStatus=unavailable` 显示“证据不可用”并禁用提交；`data-testid`：`feedback-useful/unsolved/clear/reason-*/note/submit/cancel/error/retry/unavailable`。刷新只读取服务端状态，不自动产生反馈。

### 12.5 验证与浏览器证据

- 单测与全量：protocol **40**（新增 D01 schema 2 项）/ web **45**（reducer 稳定 entryId+runId）/ runtime **337**（新增 `evals-feedback.test.ts` 5 项：store 隔离/损坏 fail-closed、30 天清理与已采纳去备注、session 解析映射、Runtime 投票/改票/撤销/幂等/跨会话隔离/来源失效/导出去标识、非法输入与零模型/eval 作业）/ server **16**（新增 `feedback.test.ts` 3 项：HTTP 契约、实时聊天稳定映射+运行中关闭场景不发现+反馈存储故障后聊天已完成且重试成功+重连不产生反馈、跨重启 runId 续号与旧反馈来源可验）；`pnpm verify:offline` 通过（**438** 单测；e2e **346/346**；benchmark **1131/1131**）。
- E2E `e2e/smoke.mjs` 新增 1 项 D01 流程：合成场景创建与 WS 运行、`run.completed` 带 `replyEntryId/runId` 与快照一致、空状态→有用→重放→同 requestId 异内容 409→修订冲突 409→没解决+原因+备注→统计/导出无正文与标识→撤销清空统计且关闭场景无自动循环。
- 浏览器证据：`e2e/demo.mjs` 隔离 demo 经 Browser 面板进入合成会话 `/sessions/<id>`，验证“这条回答有帮助吗？”控件仅出现在带稳定 `runId` 的完成回复下；实际点按“有用”（服务端 revision 1）→“没解决”选“缺少证据”填写备注并保存（revision 2，统计 unsolved/pending 1）→刷新页面后仅一个有效记录且状态恢复（未自动产生新反馈）→点“撤销”后统计归零、撤销按钮消失；截图 `docs/screenshots/m7-d01-feedback.jpg`。
- 未做/未验证：未引入 Playwright 自动点击；保存失败重试在服务端测试与控件逻辑中验证，浏览器未自动注入存储故障；D02 的 Signal/Issue/Link 与自动分析消费尚未接入（本卡只提供 `FeedbackStore`/视图与 `isFeedbackEvidenceAvailable` 守门）；V03 负责 `resourceRevisionRefs` 资源版本归因（当前为空/未设，历史 unknown 不回填）；保留期 30 天需负责人确认；未使用真实会话/真实模型（B04/R02）。


## 13. D02 落地回补（信号 → 问题 → 循环）

### 13.1 协议与存储（`packages/protocol/src/index.ts` / `evals/discovery-store.ts`）

- 协议新增并导出：`DISCOVERY_SIGNAL_KINDS`（`correction/feedback/tool_failures`）、`DISCOVERY_ISSUE_STATUSES`（`open/linked/dismissed/resolved`）、`DiscoverySignalKindSchema`、`DiscoveryIssueStatusSchema`、`DiscoverySignalSchema`（**strict**，`schemaVersion:1` + `id/workspaceId/scenarioId/sessionId/runId/entryId/kind/evidenceId/category/objectKey/summary/可选 tool|callIds|errorClass|feedbackId/active/sourceAvailable/observedAt/createdAt/updatedAt/revision/issueId`）、`DiscoverySourceRefSchema`、`DiscoveryIssueAuditSchema`、`DiscoveryPrimarySourceSchema`、`DiscoveryIssueSchema`（+`generation/audit/updatedAt/revision`）、`DiscoveryLinkSchema`（`issueId/generation/intentId/trigger(auto|manual)/status(prepared|linked|failed)/cycleId/error?`）、`DiscoveryIntentSchema`（`intentId/issueId/generation/cycleId/trigger/status(prepared|committed|failed)/error?`）及对应 TS 类型。
- `EvalDiscoveryEvidenceSchema` 改为导出，`kind` 扩展为 `correction|feedback|tool_failures`，新增可选 `errorClass/objectKey/entryId/issueId/generation/intentId/signalIds`（旧字段 `observedAt/runId/fingerprint/tool/callIds` 保持兼容）。Signal/Issue/Link 仅存引用与静态摘要，**不保存整段纠错原文、回答、反馈备注、工具参数或会话内容**；`observedAt/createdAt/updatedAt` 由注入时钟/事件给出。
- 新 `DiscoveryStore`（`$AGENT_HOME/evals/discovery/`）：`signals/<signalId>.json`、`issues/<issueId>.json`、`links/<issueId>/<generation>.json`（`issueId+generation` 由路径唯一）、`intents/<intentId>.json`、`errors.json`（仅 `schemaVersion:1 + counts + updatedAt` 脱敏计数，key 过滤为 `[a-z0-9_]` 且不存错误文本/路径/正文）。写入同目录临时文件+rename；读取不创建目录、不重写原件；`schemaVersion !== 1`、损坏 JSON、字段无效、归属不一致抛 `RuntimeError("INVALID_STATE")` 并保留原件。`DiscoveryEngine.upsertSignal` 在任何自动写入前先读取 signals/issues/links/intents 四个集合，存储损坏时 fail-closed 不产生半写。

### 13.2 识别与确定性归并（`evals/discovery.ts` / `evals/discovery-engine.ts`）

- 复用单一 `DiscoveryRun`（不新增监听器）：`recordToolStarted(tool, callId, args)` 在 live run 捕获工具参数；`recordFailure(tool, callId, {errorClass, objectKey?})` 按 `工具+故障类别` 聚合，仅同一工具同一故障类别出现 **2 个不同 callId** 时产出证据；`evidences(texts)` 返回最多一条 `correction`（首条匹配 `CORRECTION_OPENING` 的文本，sha256 归一化指纹）与每个 `工具+故障类别` 的 `tool_failures` 证据；保留 `evidence(texts)` 返回首条以兼容旧调用。`extractBusinessObject` 仅抽取标识形态（`A-1`/`ORD_123`/`#123`/纯数字≥5 位）并转大写，不保存自由文本；`classifyToolFailure` 分为 `permission/invalid_arguments/timeout/service_unavailable/not_found/rate_limited/tool_error`。
- Signal 唯一键：`sha256(workspaceId, scenarioId, sessionId, runId, entryId, kind, evidenceId)` → `sig_<12hex>`；纠错/工具 `evidenceId` 含指纹/工具+故障类别+callIds，反馈 `evidenceId=feedbackId`。重复投递（`incoming.revision <= existing.revision`）直接返回 `duplicate:true`，不增加信号/问题/循环；反馈改票按 `revision` 更新同一 Signal（`unsolved` 为 active，`clear/useful` 为 inactive），并保留既有 issue 关联与分类；旧反馈改票即使在场景关闭后也允许更新已有 Signal，新被动 Signal 必须 `scenario.discoveryEnabled=true`。
- 归并顺序（先限定 workspace+scenario）：① 同一问题窗口 `now - issue.lastSeen <= windowMs`（默认 7 天）；开放问题或仍关联活动循环（`draft/analyzing/ready/evolving/awaiting_approval/promoted`）的问题可归并；② 同一 `sessionId+runId` 的明确纠错/负反馈归入同一 Issue（一次运行同时点踩+纠正只计一次独立运行）；工具故障不因同 run 合并；③ 跨运行/跨会话必须 `category` 相同且 `objectKey` 非空且相同才归并（工具故障 `category=tool_failure:<tool>:<errorClass>`，故同工具不同故障类别保持独立）；无可靠对象保持独立，可由人工合并/拆分。指纹仅用于去重键与证据引用，不参与归并判断。
- Issue 重算：`firstSeen/lastSeen/uniqueRuns/sourceRefs/primarySource/confidenceReason/suggestedAction`；`uniqueRuns` 按不同 `sessionId+runId` 计数；`confidenceReason` 标注待确认/纯工具优先 EvalAdvice/单条弱信号仅观察/单条明确负向/≥2 独立运行；`suggestedAction` 纯工具为 `advice`，≥2 独立运行且有明确表述为 `create_draft`，否则 `await_evidence`。每个 Issue 从 `issue_created` 起保存审计（`link_prepared/auto_linked/accepted/dismissed/reopened/merged_from/merged_into/split_created/split_out/primary_source_selected/source_invalid/source_restored/cycle_failed/recovered_link/recovery_failed`）。
- 自动发起（D02 旧授权基线，D03 将接策略）：仅 `open` 且无 `cycleId`、场景允许发现、`uniqueRuns>=2`、存在 correction/feedback 明确信号、主来源 Signal 为 active 且 `sourceAvailable` 且 `entryId` 非空、当日（UTC）`trigger=auto` 且非 `failed` 的 Link 数 < 默认 **3**；纯工具故障绝不自动建循环。删除循环后 Link 仍保留，所以不恢复当日自动发起额度；创建失败的 Link 标 `failed` 不占额度。`maxAutoStartsPerUtcDay=0` 表示禁止。
- 采纳/链接保护：`createCycleForIssue` 生成 `generation=max(issue.generation, 既有 links.generation)+1`，依次持久化 Intent（含预分配 `cyc_` ID）→ Link（`prepared`）→ Issue（`link_prepared` 审计，必要时记 `primary_source_selected`），再调用既有 `EvalCenter.createCycle(input, discoveryEvidence, {id: plannedCycleId})`；成功后 Link `linked`/Intent `committed`/Issue `linked+cycleId` 并记 `auto_linked` 或 `accepted`；失败写 `failed` 与 `cycle_failed` 审计并抛 `INTERNAL`。循环输入只带主来源 `sessionId`，其余会话仅留在 `sourceRefs/signalIds`，不拼接多会话上下文；循环目标只使用静态摘要不复制原文。`acceptDiscoveryIssue` 需 active+available+有 `entryId` 的主来源，存储主来源失效或存在多个可用来源时必须显式 `primarySignalId`，否则 `INVALID_STATE`（提示重新选择主来源）；已关联且循环仍存在的重复采纳返回同一 `{cycle, created:false}`，并发调用（同步串行）只产生一个 Link/循环/`accepted` 审计；已关联活动循环的新证据只更新 `uniqueRuns/sourceRefs/confidenceReason`，不修改循环目标、不再建第二个循环；循环已删除/关闭后同对象复发建立新 Issue（需人工重开/采纳确认新一轮）。
- 人工审阅：`dismissDiscoveryIssue`（已关联存活循环不允许；幂等；审计）、`reopenDiscoveryIssue`、`mergeDiscoveryIssues`（同 workspace+scenario 且均 open；活动 Signal 迁移；被合并方 `resolved` + `merged_into`；主方 `merged_from`）、`splitDiscoveryIssue`（仅 open；必须是所属活动 Signal 的真子集并至少留一条；新建 Issue + `split_out/split_created`）、`setSourceAvailability(sessionId, available)`（更新该会话全部 Signal 并重算受影响 Issue，记 `source_invalid/source_restored`）。
- 启动恢复：`recoverOnStartup()` 只检查持久化 Link/Intent 引用，不反扫会话历史、不调用模型或创建循环：`prepared` Link 对应 Intent 的 `cycleId` 实际存在 → 幂等补齐 `linked/committed/issue linked` 并记 `recovered_link`；不存在 → Link/Intent 标 `failed`、Issue 记 `recovery_failed`；仅有 prepared Intent 无 Link 也按实际循环存在性补齐或标失败。中心构造捕获恢复阶段损坏错误并写脱敏计数 `discovery_recovery`，不阻止应用启动或吞掉聊天。

### 13.3 运行时接入（`runtime.ts` / `evals/center.ts` / `index.ts`）

- `runtime.ts`：`run.started` 仅在绑定场景 `discoveryEnabled=true` 时创建/重置单个 `DiscoveryRun`；`tool.started` 记录参数；`tool.completed(isError)` 用 `classifyToolFailure` 记录失败；`run.completed` 再次确认场景仍授权且 `stopReason !== "aborted"` 后调用 `observation.evidences(texts)` 并逐条 `recordDiscoveryEvidence(scenarioId, sessionId, evidence, {entryId: replyEntryId})`（异常捕获后仅 `recordDiscoveryError("ingest_run")`，不打断聊天/收尾）；旧 `createDiscoveredCycle` 保留为零写入兼容路径供旧测试/夹具使用。
- `putEvalFeedback`：反馈与幂等请求保存成功后调用 `ingestFeedbackDiscovery(record, {sourceAvailable:true})`；发现存储失败仅记 `ingest_feedback` 脱敏计数，反馈接口仍返回成功。`restoreArchivedSession`/`deleteArchivedSession` 在文件操作后分别调用 `setDiscoverySourceAvailability(sessionId, true/false)`，失败仅记 `source_restore`/`source_invalidate` 计数。
- `EvalCenter` 新增委托：`recordDiscoveryEvidence/ingestFeedbackDiscovery/listDiscoverySignals/listDiscoveryIssues/getDiscoveryIssue/listDiscoveryLinks/listDiscoveryIntents/getDiscoveryErrors/recordDiscoveryError/acceptDiscoveryIssue/dismissDiscoveryIssue/reopenDiscoveryIssue/mergeDiscoveryIssues/splitDiscoveryIssue/setDiscoverySourceAvailability`；`EvalCenterOptions` 可选 `discoveryWindowMs/discoveryMaxAutoStartsPerUtcDay` 供确定性测试。`packages/runtime/src/index.ts` 导出 `DiscoveryStore/DiscoveryEngine/DISCOVERY_WINDOW_MS/DISCOVERY_MAX_AUTO_STARTS_PER_UTC_DAY`、相关类型与 `DiscoveryRun/classifyToolFailure/extractBusinessObject`。

### 13.4 合成验收数据集（`evals-discovery.test.ts`）

至少 20 条合成事件（覆盖重投、同一 run 两条信号、改票、跨场景同句、同工具不同故障、跨会话同问题、弱信号、主来源失效、删除后再来、并发采纳、配额/跨日/7 天窗口、重启重放）。预期与实测对照：

| 指标 | 预期 | 实测 |
| --- | ---: | ---: |
| Signal 总数（去重后） | 23 | 23 |
| Issue 总数 | 14 | 14 |
| 当前 EvalCycle 数（C1/C3 删除后） | 4 | 4 |
| Link/Intent 处理周期总数 | 6（自动 4 + 人工 2） | 6（自动 4 + 人工 2） |
| 重复投递新增调用/记录 | 0 | 0 |
| 发现/采纳触发的模型/内核调用 | 0 | 0 |

覆盖：① 纠错 A-1 单条观察；② 精确重投忽略；③ 同 run 负反馈归并唯一运行；④ 改票 revision 更新不新增；⑤ 异场景同句隔离；⑥ 第二独立运行自动建 C1（主来源只取 s1）；⑦-⑧ 同工具 timeout/permission 不同故障类别分别建 issue 且 `advice`；⑨ 同故障第二运行 uniqueRuns=2 仍不自动建；⑩-⑪ 无对象弱句跨运行保持独立 `待确认`；⑫-⑭ 主来源 s8 失效阻塞自动，人工显式选 s9 主来源后人工建 C2（`primary_source_selected` + `accepted` 审计）；⑮ 删除 C1 后重投仍忽略；⑯ 删除循环后同对象复发建新 Issue；⑰-⑱ 当日自动额度 3 用满（C3/C4）；⑲ 第四问题 E-5 暂停待审；⑳ 并发采纳只建一个 C5（一次 `created:true`、一次 `created:false`、Link 1、`accepted` 审计 1）；㉑ 删除 C3 不恢复当日额度，F-6 不自动；㉒ UTC 跨日恢复额度建 C6；㉓ 8 天后超出 7 天窗口同对象建新 Issue；㉔ 重启后哈希树不变、重投仍忽略。
- 额外测试覆盖：合并/拆分/忽略/重开审计与跨场景拒绝；同 run 同工具不同故障类别不合并；活动循环新证据只更新证据不改目标；`abandonCycle` 后复发新建 Issue；损坏 Link 启动恢复只记 `discovery_recovery` 不阻止启动；持久化 prepared Link/Intent 对应循环存在时幂等恢复、缺失时标失败且再次采纳用 generation 2；损坏 Signal 文件 fail-closed 且保留原件；`DiscoveryRun` 多证据/对象/故障分类单测；运行时反馈写入/改票/撤销发现接线与存储故障不打断反馈；协议 schema 校验（strict/版本/枚举）。

### 13.5 验证与未做项

- 单测与全量：protocol **41**（新增 D02 schema 1 项）/ web **45** / runtime **346**（新增 `evals-discovery.test.ts` 8 项、`evals-feedback.test.ts` 增 1 项至 6 项）/ server **16** = **448**；`pnpm verify:offline` 通过（e2e **347/347**，benchmark **1131/1131**）。
- E2E `e2e/smoke.mjs` 新增 1 项 D02 实时流程：`discoveryEnabled` 合成场景下两条独立真实 mock LLM 运行的纠错 → 2 个确定性 Signal（同一对象/不同条目）、1 个 Issue（`linked`、`uniqueRuns=2`、主来源为第一条会话）、1 个 committed Intent + linked Link + 1 个 draft EvalCycle（`source.discovery.issueId/generation=1`），发现目录不含原文句子。
- 未做/未验证：D03 场景策略模式（off/observe/assist/improve）、策略授权来源、UTC 配额读取策略值与 `retentionDays` 清理（当前复用旧 `scenario.discoveryEnabled` 与默认 7 天/每日 3 次；Signal 最小去重凭据暂不自动过期，原文从未复制）；D04 线索箱页面与 HTTP `/api/evals/issues` 路由（D02 只提供运行/中心内部方法，不改 `/v1`）；真实中断用持久化 prepared Link/Intent + `m7-harness` 重启模拟，未做进程级 `kill -9` 注入；真实模型/真实业务数据属 B04/R02；未启动新浏览器流程（无前端改动）（注：D03 已按“无兼容/最新设计”移除旧 `discoveryEnabled` 通道与 `createDiscoveredCycle` 并接场景策略，授权、配额与审计见 §14。）

---

## 14. D03 落地回补（场景策略与授权，`schemaVersion: 1`）

基线：`main` 已合入 D02（`24917d8`）。负责人明确要求**不考虑兼容，一律按最新设计实现**，因此本卡移除了 D02 的旧授权与兼容路径；全部为合成数据与离线 mock LLM。

### 14.1 协议（`packages/protocol/src/index.ts`）

- 删除 `ScenarioInputSchema`/`ScenarioSchema` 的 `discoveryEnabled`；`ScenarioSchema.policy` 为必填。
- 新增导出：`SESSION_SOURCES`（`web/api`）、`SESSION_SOURCE_CUSTOM_TYPE = "reprise-lab.session_source"`、`SessionSourceSchema`；`SCENARIO_POLICY_MODES`（`off/observe/assist/improve`）、`ScenarioPolicyModeSchema`、`ScenarioPolicySourceSchema`、`DEFAULT_SCENARIO_POLICY_ALLOWED_SOURCES/DEFAULT_SCENARIO_POLICY_DAILY_BUDGET/DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET`、`ScenarioPolicyInputSchema`、`ScenarioPolicySchema`、`ScenarioPolicyAuditEntrySchema`、`ScenarioPolicyAuditRecordSchema`。
- `ScenarioPolicyInputSchema`（strict；最小输入只需 `mode`，其余可选）：`mode`、`allowedSources?`、`maxStartsPerUtcDay?`、`dailyBudget?`、`perAttemptBudget?`、`approvedEvaluationPackRef?`（可空）、`retentionDays?`；拒绝 `autoApprove` 与任何服务端派生字段；重复来源无效。缺省预算：每日 3 次自动发起 / 100000 tokens / 3 attempts / 3 diagnoses / 3 reflections / 3 candidates / 6 suite runs / 3 quick runs / 3 quick baseline runs / 72 isolated tasks / 144 model requests / 3600000ms；单次 100000 tokens / 900000ms / 1 diagnose / 1 reflection / 1 candidate / 2 suite runs / 1 quick run / 1 quick baseline run / 24 isolated tasks / 48 model requests / 每隔离任务 4 model requests。默认来源 `web/api`，默认 `retentionDays=30`。
- `ScenarioPolicySchema`（strict）必填：`schemaVersion:1`、`mode`、`enabledAt`（`off` 必须为 `null`；其余模式必须为数字）、`policyRevision`（正整数）、`allowedSources`（去重且规范顺序）、`maxStartsPerUtcDay`、`dailyBudget`、`perAttemptBudget`、`approvedEvaluationPackRef?`、`retentionDays`、`updatedAt`。
- `EvalDiscoveryEvidenceSchema` 增补可选 `policyRevision`/`policyMode`。

### 14.2 策略存储与审计（`scenarios/policy.ts` / `scenarios/store.ts`）

- `defaultScenarioPolicy`（`off`）、`buildScenarioPolicy`（创建/更新）、`authorizeScenarioDiscovery`、`scenarioPolicyToBudgetPolicy`。
- 新场景未传 `policy` 时写入默认 `off` 策略并记审计 `policy_defaulted`；显式传策略记 `policy_created`。更新时未传 `policy` 原样保留已有策略（只改名/改配置不递增修订、不改 `enabledAt`、不写审计）；传 `policy` 则 `policyRevision+1` 并记 `policy_updated`。同模式且同来源时保留原 `enabledAt`（仅调预算）；模式或来源变化时 `enabledAt=now`；`off` 时 `enabledAt=null`；重新开启/切换回非 `off` 重置为 `now`，使关闭期间事件不满足 `observedAt >= enabledAt`。
- 读取旧记录缺少 `policy` 字段时只读视为默认 `off`（不采集、无自动循环，不重写原件、不消费旧 `discoveryEnabled`）。
- 最小审计：`$AGENT_HOME/scenarios/<id>/policy-audit.json`（`schemaVersion:1`、`scenarioId`、`entries`，每条 `at/actor/action/policyRevision/mode/allowedSources/maxStartsPerUtcDay/retentionDays`），原子写、最多保留 500 条；`ScenarioStore.listPolicyAudit(id)` 读取并校验，损坏抛 `INVALID_STATE`。`retentionDays` 当前已保存/展示但未接自动清理任务。
- 策略写入与改名/归档/重启兼容：`scenario.json` 与审计独立落盘；技能/提示词创建不改策略；重启从盘重载策略与审计。`POST /api/scenarios` 显式传 `policy` 时同步账本政策；`PUT /api/scenarios/:id` 传 `policy` 时同步账本政策并立即撤销策略发起的活动 attempt；`DELETE /api/scenarios/:id` 先执行该场景紧急停止再删除目录。

### 14.3 可信来源、授权顺序与自动接续（`kernel/sdk.ts` / `evals/discovery-engine.ts` / `runtime.ts` / `center.ts`）

- 来源由服务端可信写入：会话创建时写入 custom entry `reprise-lab.session_source`（`{source:"web"|"api"}`）；`/api/sessions` 传 `web`，OpenAI `/v1/*` 传 `api`；`Kernel.readSessionSource` 读取，缺失/损坏为 `unknown`，`unknown` 来源不被任何策略采集。来源不来自模型输出、候选、会话正文或请求体。
- `authorizeScenarioDiscovery(scenario, {source, observedAt})` 拒绝原因：`scenario_missing / policy_off / before_enabled_at / unknown_source / source_not_allowed`；仅 `assist/improve` 且 `maxStartsPerUtcDay>0` 允许自动建循环。
- `DiscoveryEngine` 所有被动证据（运行纠错/工具故障与反馈）写前先授权；`observe/assist/improve` 自动记录，`off` 不记录；反馈改票只能更新已存在 Signal；关闭期间积压事件在重开后因 `before_enabled_at` 不重放。`off` 下人工反馈仍可保存到反馈存储但不会生成新的被动 Signal；`observe` 起由人工采纳既有人工/自动记录问题建草稿（手动采纳接口本身不因自动授权关闭而被拦截）。
- 自动发起检查顺序：策略关闭 → 来源/时间范围 → 有效证据（active/available/entryId）→ D02 归并/唯一 open issue → 尚无活动循环/无同 issue 并发创建 → UTC 当日该场景非失败自动 Link 数 < `maxStartsPerUtcDay` → A03/A02 可执行预算与并发 → 唯一创建路径 `createCycleForIssue` 调用既有 `createCycle`；Link/Intent 持久化与并发手动采纳同一 issue 复用 D02 链接保护，只落同一循环；删除循环保留 Link（不恢复配额），失败 Link 不占额度；启动恢复幂等按实际已建循环核销。
- 自动建循环后：`EvalCenter` 通过 `onDiscoveryAutoCycleCreated` 回调运行时，运行时以 actor `{role:"policy", id:"scenario_policy"}`、`requestId=policy-auto-<cycleId>`、`replayMode:"recorded"`、`authorized/replayAuthorized=true`、`nextRoundAuthorized=false` 调用 A03 `startAsync`；不自动审批、不自动晋升。
- 四模式停止语义：`off` 无自动记录/无自动循环（人工反馈+手动循环）；`observe` 自动记录，仅人工采纳建草稿；`assist` 自动记录+自动建循环并推进诊断/准备套件/校准/基线，止于证据不足或 `assist_complete`（基线就绪）；`improve` 在 assist 基础上执行单候选快验与完整评测，止于 `awaiting_approval`（`ready_for_approval`）或明确停止原因，自动审批数恒为 0。
- 自动消费逐项对回 A02：`syncScenarioPolicyLedger` 把策略映射为 `AutomationBudgetPolicy`（`revision=policyRevision`、`maxConcurrentAttempts=1`、per-attempt/daily 预算、quick 上限、`post_metered`、`providerTokenLimitVerified=false`）；`assist/improve` 直接写入账本政策，`off/observe` 仅在账本尚无政策时写入种子以保留人工启动能力；所有自动诊断/反思/候选/快验/套件消费经 A03 的 `withAutomationBudgetContext` 记入 A02 账本，测试中逐项核对 `usage` 计数。

### 14.4 降级、关闭与紧急停止

- 策略更新（传 `policy`）后运行时 `revokePolicyAutomation` 取消该场景所有非终态且 `initiatedBy.role === "policy"` 的 attempt（requestId `policy-revoke-<attemptId>-r<revision>`），走 A03 取消：排队作业取消、运行中传播取消并等待子作业退出（`stopping`→终态，`isInFlight=false`），已完成产物保持可读。降级仅撤策略发起的自动工作，**不取消**手动启动的独立授权 attempt。
- 场景删除先调用 `stopAllAutomation({scenarioId})`。
- 新增紧急动作 `Runtime.stopAllAutomation({scenarioId?, requestId?})` 与 `POST /api/evals/automation/stop-all`（管理员鉴权；可选 `scenarioId`/`requestId`，非法 id/长度 400，未知场景 404）：取消所有非终态 attempt（含手动发起），等待清理，返回 `{total, stopped, failed}`；不影响手动聊天与手动反馈。web 场景卡片提供「停止所有自动推进」按钮（二次确认，`scenario-stop-automation`）。

### 14.5 内部 HTTP 与 Web（`packages/server/src/{app,openai,openai-runs}.ts` / `packages/web`）

- `/api/sessions` 以 `{source:"web"}` 建会话；OpenAI `/v1/*` 以 `{source:"api"}` 建会话；`POST /api/evals/automation/stop-all` 接紧急停止。未变更任何公开 `/v1` 请求/响应协议。
- `ScenariosPage.tsx`：场景表单新增「发现与自动推进策略」区（`scenario-policy-mode`、来源勾选 `scenario-policy-source-web/api`、每日自动发起次数、保留天数、每日/单次 token 与尝试次数、反思次数、`approvedEvaluationPackRef`、策略摘要 `scenario-policy-summary`）；仅策略相对初始值有变化时提交 `policy`（改名不增修订）；升级到 `assist/improve` 需二次确认；卡片展示策略模式/修订/来源/每日配额/保留天数与「停止所有自动推进」按钮；`api.ts` 增加 `stopAllAutomation`，`i18n/zh.ts` 补齐策略文案。

### 14.6 验证与未做项

- 单测与全量：`pnpm verify:offline` 通过 —— protocol **42**（`schemas.test.ts` 新增 D03 strict/模式/审计/重复来源等校验）/ web **45** / runtime **352**（新增 `evals-policy.test.ts` 6 项；`evals-discovery.test.ts`、`evals-feedback.test.ts`、`scenarios.test.ts`、`m7-harness.test.ts`、`m7-legacy.test.ts` 迁移到策略语义）/ server **16**（`feedback.test.ts` 播种 assist 策略并在运行中关闭）= **455**；e2e **348/348**；benchmark **1131/1131**。
- `evals-policy.test.ts` 覆盖：① 默认 `off`、修订/`enabledAt`、只改名保留、预算调整保留 `enabledAt`、降级清空、审计、重启、删除重建重置、strict 拒绝 `autoApprove`/重复来源；② 来源/时间范围授权：未知来源不采、未允许来源不采、`enabledAt` 之前不采、关闭期事件重开不重放、手动反馈仍可用；③ 四模式同一合成序列对照（两个独立运行纠错）：`off` 0 信号/0 问题/0 循环/0 诊断/0 反思/0 晋升；`observe` 2 信号/1 问题/0 循环；`assist` 2 信号/1 问题/1 循环 → `assist_complete`（基线就绪，诊断 1，反思 0，账本 diagnoses 1/suiteRuns 1）；`improve` 2 信号/1 问题/1 循环 → `awaiting_approval`（`ready_for_approval`，诊断 1，反思 1，候选 1，快验 1，完整套件 2，`proposal.status="passed"`，晋升 0，提示词未变，账本逐项一致）；④ 移除的 `discoveryEnabled` 输入被忽略且默认 `off`、不触发草稿；⑤ `maxStartsPerUtcDay=1` UTC 跨日重置、循环删除不恢复配额、重启后保留策略与当前循环；⑥ 降级撤销策略发起 attempt、手动 attempt 保留、紧急 `stopAllAutomation` 取消手动 attempt、已完成循环可读、手动聊天/新会话仍可用、未知场景返回 `NOT_FOUND`。
- E2E：`e2e/smoke.mjs` 的 D01 场景移除旧 `discoveryEnabled`；D02 流程改为 `policy:{mode:"observe",allowedSources:["web","api"],maxStartsPerUtcDay:3}`，断言两条纠错产生 2 Signal + 1 open Issue（`uniqueRuns=2`）且无 Link/Intent/循环、无原文；新增 D03 HTTP 检查：创建 `observe` 策略（来源 `web`、配额 1、保留 14 天）、仅改名保留修订/`enabledAt`/字段、升级 `assist` 修订递增且 `enabledAt` 重置、`stop-all` 返回 200 且未知场景 404。
- 浏览器：`e2e/demo.mjs` 场景页卡片展示策略 `off · r1`、来源/配额/保留期与「停止所有自动推进」，编辑弹层显示「发现与自动推进策略」区块与策略摘要（含数据范围、每日/单次预算与停止方式）；已截图核对渲染，未做自动化浏览器点按保存/升级确认流程（由 HTTP E2E 与服务端/运行时测试覆盖）。
- 未做/未验证：`retentionDays` 自动清理任务尚未接入（字段已持久化/展示，Signal/Issue 最小凭据过期清理留待后续）；`approvedEvaluationPackRef` 仅保存与展示，评估包预置审批消费仍由后续卡接入；旧 `docs/m7` 兼容样本保持只读可打开但不再驱动任何自动行为；真实数据/真实模型属 B04/R02。

---

## 15. D04 落地回补（线索箱、原始证据直达与观察期准备）

- 协议（`packages/protocol/src/index.ts`）：新增 `DiscoveryIssueAcceptInputSchema`/`DiscoveryIssueLinkInputSchema`/`DiscoveryIssueReviewInputSchema`/`DiscoveryIssueMergeInputSchema`/`DiscoveryIssueSplitInputSchema`（strict，`requestId` + `expectedRevision`，拒绝伪造 actor）、`DiscoveryIssueRequestRecordSchema` 与类型 `DiscoveryIssueList/View/AcceptResult/LinkResult`。
- 运行时（`runtime.ts` / `discovery-engine.ts` / `discovery-store.ts` / `center.ts`）：`DiscoveryEngine.linkDiscoveryIssueToCycle` 支持关联同场景、非归档已有循环（写 committed Intent + linked Link + `linked_existing` 审计，缺可追溯证据拒绝）；`DiscoveryStore.requests/<sha256(requestId)>` 持久化幂等结果；`Runtime` 新增 `listEvalIssues`（`scenarioId/status/cursor/limit` 稳定分页：`lastSeen desc, id asc`，不透明 base64url cursor）、`getEvalIssue`（信号/链接/循环引用、证据可用性按真实会话文件与条目判定，不返回正文/凭据）、`acceptEvalIssue`/`linkEvalIssue`/`dismissEvalIssue`/`reopenEvalIssue`/`mergeEvalIssue`/`splitEvalIssue`：先授权/占用归属再 requestId 幂等/冲突再 `expectedRevision`（409）最后执行；`off` 缺失证据禁 accept/link/merge/split，dismiss/reopen 仍可用；采纳默认只建 draft；关联循环已删除时问题可重开。`EvalCenter` 增加对应委托与 `getDiscoveryRequest/saveDiscoveryRequest`。
- 内部 HTTP（`packages/server/src/app.ts`）：`GET /api/evals/issues?scenarioId=&status=&cursor=&limit=`、`GET /api/evals/issues/:id`、`POST /api/evals/issues/:id/{accept,link,dismiss,reopen,merge,split}`（管理员鉴权；400/404/409 沿用错误码）。
- Web：新增 `components/EvalIssuesPanel.tsx`，`/evals/issues` 路由与 `/evals`「待审问题」入口（`evals-open-issues`/`issues-back-cycles`）；卡片展示场景、原因、首/最近时间、独立运行数、原轮次链接、建议动作、是否关联；详情仅展示引用/静态摘要，支持主来源选择、来源链接 `/sessions/<id>?entry=<entryId>`、关联已有循环、合并/拆分二次确认、标误报/重开；证据不可用时禁用自动处理并显示提示。`Timeline.tsx` 为消息添加 `entry-<id>` 锚点，`ChatPage.tsx` 读取 `?entry=` 滚动并高亮；采纳/关联成功跳转 `/evals/cycles/<id>/analyze`。
- 合成观察报告与 R02 模板：`packages/runtime/src/evals/observation.ts`（`observationRatio/summarizeObservation`，零分母显示“无样本”，未复核不计正确）与 `docs/m7/d04-observation-report.md`（合成指标预期/实测、`observe → assist → improve → off` 关停演练、G3 离线核对、R02 空白模板与试点开关/回退/紧急停止说明）。
- 验证：protocol 43 / web 45 / runtime 358（新增 `evals-observation.test.ts` 2 项）/ server 20（新增 `issues.test.ts` 2 项）= 466；`pnpm verify:offline` 通过，e2e 350/350（D02 观察流程 + D04 线索箱 HTTP 采纳/重放），benchmark 1131/1131。浏览器实测线索箱列表/证据链接直达高亮/不可用禁采纳/采纳跳转四阶段。未验证/未做：`retentionDays` 自动清理与 `approvedEvaluationPackRef` 消费未接；真实观察由 R02 授权执行。

---

## 16. V01–V04 落地回补（资源版本、发布、回滚、复测与版本面板）

### 16.1 V01 版本与快照存储（`evals/versions.ts` / `evals/version-store.ts` / `packages/protocol`）

- 协议新增 `ResourceKeySchema`/`ResourceSnapshotSchema`（缺 `exists:false`、空字符串、空目录、空列表与 `list:null` 分别编码；目录文件含 path/type/digest/size/mode）、`ResourceRevisionSchema`（schemaVersion 1、resourceKey、parentRevisionId、actor/source、contentDigest、dependencyDigest、snapshotRef）、`ReleaseSchema`（requestId/action/status/before/expectedAfter/beforeRevisionId/afterRevisionId/revertsReleaseId/proposal/cycle/baseline/eval 引用、changes、refreshStatus、postChecks）、`ReleasePostCheckSchema`、`ReleaseList/Detail/Diff/RollbackPreview/ResourceRevisionView/VersionUsageReport/VersionFeedbackStats` 及 `RollbackInputSchema`/`VersionAdoptInputSchema`/`ReleasePostCheckTriggerInputSchema`；`ScenarioPolicyInput/Schema` 增加可选 `autoPostCheck`（默认 false）。
- `VersionStore`（`$AGENT_HOME/evals/versions/`）：`snapshots` 不可变快照（含私有 restore 内容，不公开）、`revisions`、`heads`、`releases`、`requests`、`live-runs`；原子写、未知版本/损坏 fail-closed；`usageReport` 仅报告占用与无引用快照，`pruneUnreferencedSnapshots` 保守不自动调用。
- 快照范围：`scenario_system_prompt` 仅 systemPrompt（不覆盖 policy 或无关字段）；`scenario_prompt` 存在性/内容；`scenario_skill` 同名目录完整清单（SKILL.md/脚本/参考资料）、白名单增量、继承来源；`global_skill` 实际作用域（项目级带 workspaceId、用户级不带）与受影响场景；`global_prompt` 活动槽位。符号链接/不支持的目录项/超 5MB 上限在写入前拒绝；旧提案仅 `previousContent` 不伪造完整快照（无快照时 diff 标不可比）。

### 16.2 V02 统一写入、回滚与恢复（`evals/version-service.ts` / `center.ts` / `runtime.ts` / `server/src/app.ts`）

- `VersionService.performRelease`：按 resourceKey 串行锁 → requestId 幂等（同 payload 重放、异 payload 409）→ 持久化 `prepared` intent、before/expected-after 快照与 changes → 执行写入 → 回读比对（不一致标 `recovery_required` 并拒绝宣告成功）→ 保存 after 修订与新头 → 刷新会话（失败标 `refresh_pending`，`retryRefresh` 只重试刷新不重发）；首次纳管建 initial 修订；live 与 head 不一致时写入前保留 `external_adopt` 外部修订标记。`recoverOnStartup` 处理 prepared（匹配 before 标 `aborted`、匹配 after 幂等补齐并 `committed`、混合/未知标 `recovery_required`）、applied 补齐头/提交、统计 refresh_pending/recovery_required。
- 写入接入：`EvalCenter.approveProposal` 经 `performRelease`（保留既有门禁/提案状态/previousContent/git 行为，写后刷新）；`Runtime` 手工创建/编辑/删除/覆盖上传/删除全局或场景技能与提示词、场景 systemPrompt 修改均经同一入口。回滚 epoch 在发生 rollback 后计入环境摘要（仅 epoch>0 时附加，旧夹具摘要不变），防止内容回到旧摘要时复活旧审批。
- 人工回滚：`rollbackPreview` 仅当前头发布可直接回到其直接前态，校验实况与 head（外部编辑/陈旧 head/缺快照返回不可恢复原因），生成 5 分钟确认 token，不写文件/不评测；`rollbackRelease` 校验 token/head/实况/期望头修订，幂等重放返回同一结果，成功后新增 rollback release（`revertsReleaseId`）与新修订，保留原晋升/报告/历史，不改原提案状态；场景技能恢复按目标快照恢复目录并在白名单上仅施加本次技能增删增量；首个新增技能回滚撤销本次覆盖/附件与白名单增量。存在外部编辑时须显式 `adoptExternal`。
- HTTP：`GET /api/evals/versions?scenarioId=&target=`、`GET /api/evals/versions/usage`、`GET /api/evals/versions/stats`、`POST /api/evals/versions/adopt-external`、`GET /api/evals/releases?scenarioId=&target=&cursor=&limit=`、`GET /api/evals/releases/:id`、`GET /api/evals/releases/:id/diff?against=`、`POST /api/evals/releases/:id/{rollback-preview,rollback,retry-refresh,post-check}`（管理员）。

### 16.3 V03 发布后复测与版本归因（`runtime.ts` / `center.ts` / `version-store.ts`）

- 晋升（`approveEvalProposal`）与回滚成功后按 `releaseId + checkKind` 幂等登记 `ReleasePostCheck`：默认/未启用 `autoPostCheck`/策略非 `assist|improve`/账本无预算策略/无比较套件时状态 `waiting_manual` 并带原因；仅明确启用且授权与预算有效时 `queued` 并在队列外异步执行。执行前/后核对资源头仍为 `release.afterRevisionId`，否则标 `superseded` 不归属；晋升比较 `promotion_baseline`（候选上线前基线），回滚比较 `rollback_target`（原发布保留的基线/证据，缺则 `incomparable`）；失败/超时只标 `failed`，不撤销发布、不自动回滚；只有晋升且循环仍指向该提案时回写 `cycle.postPromotionRunId`，回滚不覆盖。手动 `POST /api/evals/releases/:id/post-check` 新增 `manual-*` 记录，不覆盖历史。
- 版本归因：`EvalRun` 新增可选 `resourceRevisionRefs`，运行开始时记录当前头修订集合；`Runtime` 在 live 会话加载/创建时记录活跃修订，`run.started` 写入 `versions/live-runs/<runId>.json`，`putEvalFeedback` 把该 run 的 `resourceRevisionRefs` 写入反馈记录（缺失保持未知，旧会话刷新前沿用原版本）。`GET /api/evals/versions/stats` 返回窗口内独立运行数、已反馈运行数、负反馈、纠错/工具错误、采集覆盖率（零分母“无样本”）、未知版本运行数、样本不足、同期配置变化与观察性声明；耗时/用量未采集时保持 0/未知。
- 局限：自动复测的成功/失败队列路径已实现并有等待手动/不可比/幂等调度覆盖，但未补真实/mock 模型端到端自动复测完成用例；耗时与 token 归因当前未采集，按未知处理。

### 16.4 V04 版本面板与演练（`web/src/components/VersionHistoryPanel.tsx` 等）

- 面板接入 `ScenariosPage.tsx`（全部资源/场景过滤）、`EvalReport.tsx` 的 `PostCheckPanel` 与 `EvalCandidates.tsx` 的 `CandidateWorkbench`；展示当前生效头修订、外部编辑、刷新待完成、历史已晋升/编辑、已被回滚、复测等待/进行/失败/被取代/不可比；仅已记录/已发布版本，不混入未上线候选。
- 支持同资源修订选择对比（`version-compare-*`）并展示正文/文件增删改、白名单、继承与影响范围；恢复前展示影响场景、将移除/恢复文件与白名单变化，不可恢复列出原因；确认后提交防重复，409/失败清空预览并重读要求重新预览。场景表单增加 `autoPostCheck` 勾选项与摘要说明。
- 浏览器实测（`e2e/demo.mjs`）：创建/编辑场景提示词后在场景页版本面板查看当前头与两条历史、打开恢复预览、确认回滚后显示“已被回滚”与新头/等待手动复测；截图 `docs/screenshots/m7-v04-version-panel.jpg`。演练记录见 `docs/m7/v04-version-drill.md`；`docs/deployment.md` 补充停调度、等在途、备份、隔离恢复、确认引用与重新开放步骤。

### 16.5 验证与未做项

- `pnpm verify:offline` 通过：protocol **43** / web **45** / runtime **358**（新增 `evals-versions.test.ts` 4 项；V01/V02 快照/五资源/缺省编码/回滚/外部编辑/跨资源/中断恢复/刷新重试；V03 逻辑）/ server **20**（新增 `versions.test.ts` 2 项：版本 HTTP/回滚/外部采纳/手动复测等待/技能文件+白名单恢复；`issues.test.ts` 2 项）= **466**；e2e **350/350**；benchmark **1131/1131**。
- 未做/未验证：自动复测排队执行的成功/失败 mock LLM 端到端用例、真实耗时/token 采集、V04 浏览器点击对比选择器与合并/拆分确认的自动化点按（语义由测试/HTTP 覆盖）；真实模型/真实数据属 B04/R02；旧 `docs/m7` 兼容样本保持只读可打开。

---

## 17. M7 离线收尾补齐（自动复测、归因、保留期、预置评估包）

- **V03 自动复测端到端**：`e2e/smoke.mjs` 在场景技能晋升前将 `rsi-demo` 策略设为 `assist + autoPostCheck:true`（预算账本策略随场景更新同步），晋升后轮询发布列表验证自动登记 `promotion` 复测并完成 `completed`、绑定 `runId` 与 `baselineRunId`（`promotion_baseline`）；`packages/server/test/versions.test.ts` 增加执行失败用例（运行抛错时复测标 `failed`、原因保留、原 release 仍 `committed` 且不自动回滚）。默认关闭/无授权/缺套件仍为 `waiting_manual`。
- **V03 真实耗时/token 归因**：`VersionStore.recordLiveRun` 在 live run 完成时保存 `durationMs` 与基于 `kernel.getUsage()` 前后差值的 token 增量（输入/输出/总量；缺失保持未知不记 0），并在运行中保留原有修订引用；`getEvalVersionStats` 改为按独立运行汇总已知 `knownDurationRuns/totalDurationMs/knownTokenRuns/totalTokens`，未知版本运行仍单列，零反馈覆盖率不报 100%。
- **D03 `retentionDays` 自动清理**：`FeedbackStore.pruneExpired` 支持 `retentionDaysByScenario` 按场景策略保留期清理；`EvalCenter.pruneDiscoveryRetention` 删除过期 `dismissed/resolved` 问题及链接、删除无问题引用的过期 Signal，保留仍挂在问题上的 Signal 最小去重引用并返回需保留的已采纳 `feedbackId`（只去备注保留最小审计记录）；`Runtime.pruneEvalRetention(now?)` 串联两者并在 `Runtime.create` 启动时执行一次，另每 6 小时 unref 定时器自动执行（错误 best-effort 不阻断聊天/启动，损坏记录由存储 fail-closed 保留原件）；版本快照仍只做保守占用报告不自动删除。
- **D03 `approvedEvaluationPackRef` 预置评估包消费**：协议 `EvalSuiteInputSchema/EvalSuiteSchema` 新增可选 `evaluationPack:{ref?,version,reviewedBy}`（`ref` 缺省为套件自身 ID）与 `holdoutIndependent`；创建循环套件（`createCycleSuiteFromDiagnosis` / `createCycleSuiteFromTasks`）时若场景策略设置了 `approvedEvaluationPackRef`，解析对应已审核套件（须同场景、有版本与审核人、同时含 regression 与 holdout），拒绝与 target 同源（按 `task.source` 推导来源身份），以冲突安全 ID 合并其 regression/holdout 任务并写入 `evaluationPack` 来源与 `holdoutIndependent:true`；包缺失/缺审核人/缺留出/同源均 fail-closed 报错。协调器 `suiteFacts` 透传预置包来源与独立性供 A01 `decideValidate` 使用。
- **验证**：`pnpm verify:offline` PASSED — protocol **43** / web **45** / runtime **361**（新增 `evals-retention-pack.test.ts` 3 项）/ server **21**（versions 新增失败复测用例与耗时/token 统计断言）= **470**；e2e **351/351**（新增自动复测成功检查）；benchmark **1131/1131**。未做/仍阻塞：独立验收人签收、真实部署/远端 CI、B04 真实样本授权、R02 真实观察与 L1 放行。

---

## 18. 独立复核返工修复（b0440c9 复核报告，历史记录；以下三处以 §19 为准）

- **P0-1 选区范围隔离**：`evals/analyze.ts` 新增 `selectAnalysisScope(entries, range)`（按原轮次/时间段切出唯一条目集合、保留原始轮次偏移 `turnOrdinalOffset` 与选区 `entryIds`）和 `turnOrdinalForEntryId`（把原始 entryId 映射到所属用户轮次，工具结果归入其用户轮次）。`EvalCenter.analyzeSession` 只把选区条目送入诊断提示、出题、校准与证据过滤（模型若引用选区外 entryId 会被剔除），禁用了无范围时对自动线索的整会话放宽；`extractEvalTasksFromSession` 新增 `turnOrdinalOffset` 使 task id/校准仍用原始轮次号，任务上下文只来自选区条目。`Runtime.analyzeEvalCycle` 对 `source.discovery` 自动线索按 `discovery.entryId` 推导单轮 `turnRange`，缺少或无法定位 entryId 时在零模型调用前失败并提示选择范围。测试：`m7-rework-scope.test.ts` 覆盖轮次范围、时间窗口、工具结果、空范围零调用与 entryId→原始轮次映射。
- **P0-2 自动复测预算与停止**：`scheduleReleasePostCheck`（自动复测）在排队前的锁内按 `scenario + postcheck:<releaseId>:<kind>` 独立操作号向 `AutomationBudgetLedger` 预留 `kind:"post_check"`（`suiteRuns/isolatedTasks/modelRequests` 上界），每日/单次预算不足、用量未知或缺少预算策略时保持发布事实不变并标 `waiting_manual` 及原因，不发起模型调用；并发/重复调度返回同一条记录。`runReleasePostCheck` 运行时维护 AbortController，`runEval` 新增 `beforeTask` 守卫逐题校验撤权（场景策略/预算策略失效）与取消；`stopAllAutomation` 先中止并等待在途自动/手动复测并返回 `stoppedPostChecks`；场景策略降级/关闭 `autoPostCheck` 时 `revokePolicyAutomation` 立即中止在途复测（非阻塞避免自锁）；结束时按实际任务/token 幂等结算（缺失 usage 标 `usage_unknown` 保留预留；取消/撤权/无任务零用量结算），启动时 `reconcileReleasePostChecksOnStartup` 将遗留未结算 `post_check` 预留标用量未知并把卡住的复测记录标失败。晋升与回滚复测都走该路径。测试：`packages/server/test/versions.test.ts` 新增 0 额度无调用、正常额度仅一条已结算账本、重复/并发调度幂等、回滚复测独立操作号、stop-all 取消、策略撤权后 task 守卫停止且后续零调用、重启对账、未知用量阻断；另用复核补丁的零预算 e2e 变体实测 `351/351` 通过（原正向 e2e 保留）。
- **P1-3 评测包与留出独立性完整性**：新增 `evals/suite-integrity.ts`：`evaluationPackDigest(scenarioId, tasks)` 绑定不可变内容摘要并存入 `EvalSuite.evaluationPack.contentDigest`（协议可选字段）；`computeHoldoutIndependent(tasks)` 由服务端按当前题面、来源、entryIds、轮次/时间区间重叠实时计算，不信任旧布尔值；`suiteIntegrityIssue(suite)` 校验包摘要/审核人及 holdout 独立性。`createSuite/updateSuite` 内容变更即撤销旧 `evaluationPack` 审批（除非显式提交新版本+审核人重新审核）并重算独立性；`applyApprovedEvaluationPack` 校验包摘要与当前内容一致且合并后目标/留出不同源/轮次不重叠；`assertCriteria`（全评、候选运行、人工批准等入口）与协调器 `suiteFacts`/A01 `decideValidate` 都重新校验，协调器 `taskSourceKey` 附带题面标识以检测同题复制。测试：`evals-retention-pack.test.ts` 扩充到 5 项，覆盖修改包后校验失败/重新审核、已绑定套件复制留出后独立性失效且全评拒绝、同题复制/同源/轮次重叠拒绝及真实独立题通过。
- **验证**：`pnpm verify:offline` PASSED — protocol 43 / web 45 / runtime **366** / server **22** = **476** 单测；e2e **351/351**；benchmark **1131/1131**。验收记录 `docs/m7/r01-acceptance.md` 已同步修正 T04 与 T10 区分（T04 离线审题自行核对为 PARTIAL，T10 真实数据 BLOCKED）、T26 改 PARTIAL（未注入磁盘写满/kill -9）、T31 改为 PASS（预算/关停反例已补），并注明独立验收/真实部署/B04/R02 仍未完成。


## 19. 第二轮返工（基于 be9a0c3）

- **选区**：`selectAnalysisScope` 按会话次序遍历，以每轮用户消息的时间决定整轮是否命中；不对消息重新排序，不用首尾位置推断连续区间。`originalOrdinals` 从选中片段内的用户消息位置映射到原始轮号。诊断、任务、来源、前序上下文及校准只消费命中轮次。
- **自动复测**：排队前仍按发布和复测类型预留一次，`withAutomationBudgetContext` 将同一条 `post_check` 预留交给套件执行器，不再另扣一次。逐题检查撤权、取消、已知用量和剩余额度。日或单次 token 用尽不再启动下一题；只结算已发生的任务、请求和 token。请求数或 token 未知时中止并保留未知预留待对账，不发布完整复测成功结论。零额度排队前拒绝为 `waiting_manual`；已运行但被预算中止的复测为 `failed` 并给原因，不撤销已生效发布。此为事后计量，不是单次调用硬上限。
- **编辑与重新审核**：已有任务集的 PUT 不再授予审核资格。任务集、检查项确认、回放选择改变经审内容时，撤销 `evaluationPack` 并记录 `retiredPackVersions`，重算留出独立性；未重新审核时不能把它当作未受管的新套件继续自动推进或审批。管理端审阅当前套件后，独立调用 `POST /api/evals/suites/:id/review-pack`，请求体仅含 `expectedUpdatedAt`（当前套件 `updatedAt`）、`version`（未用过的非空版本号）、`reviewedBy`（非空审核人）。版本重复 400，修订过期 409；成功返回套件及服务端根据当前场景和任务生成的审核摘要。首次创建时的预置包元数据仍由创建入口处理。
- 实测数据及签收范围见 [R01 §2.2](r01-acceptance.md)。
