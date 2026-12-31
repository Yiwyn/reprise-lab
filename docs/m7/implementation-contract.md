# M7 实施契约（F03 · 集成底座）

**基线**：`64e6597`（F01/F02 已合入本工作区；本文件由 F03 创建）。  
**适用**：M7.2（A01–A04）、M7.3（D01–D04）、M7.4（V01–V04）及 B02/B03 的测试与接口实现。  
**原则**：本卡只冻结契约、兼容样本与测试助手；**业务 schema 与路由由 A01/D01/V01 分批接入**，不在本卡提前引入空路由或伪造历史记录。既有 `EvalCycle` / `EvalJob` / 四阶段导航 / `/v1` 语义保持不变。

---

## 1. 数据归属（谁是事实来源）

| 记录 | 归属卡 | 管什么 | 不管什么 | 现状 |
| --- | --- | --- | --- | --- |
| `EvalCycle` | 已有（center.ts） | 一条改进循环的**业务生命周期**：来源会话、目标、绑定套件/诊断、工作基线、提案/演化引用、状态（`draft/analyzing/ready/evolving/awaiting_approval/promoted/abandoned/archived`）、业务事件时间线 | 队列状态、当前步骤、自动推进预算/用量、复测调度状态 | 已存在。**不得**把自动化步骤塞进 `EvalCycle.status`，也不得用 `promoted` 表示“最近一次自动任务成功” |
| `EvalJob` | 已有（jobs.ts） | **一次异步执行**：`queued/running/completed/failed/cancelled`、`kind`、`cycleId?`、`targetId`、`progress`、`resultRef`、时间戳 | 业务状态与审批依据；不是可恢复的工作流定义 | 已存在。单进程串行；重启把非终态置 `failed`（`上次进程中断，作业未完成`）；`cancel` 后以 `isInFlight` 收尾为准 |
| `AutomationAttempt` | 拟新增 · A01 | **一次自动推进**：`id, cycleId, scenarioId, requestId, revision, createdAt, updatedAt, initiatedBy, mode, policyRevision, state, step, budget, usage, replayMode`；可选 `sourceIssueId, jobId, diagnosisId, suiteId, suiteUpdatedAt, baselineRunId, proposalId, fullRunId, reasonCode, nextAction` | 不复制 `EvalCycle` 历史事件；不从旧循环回填；不自动调用 `approveProposal` 或写生效资源 | **未实现**。旧数据无此记录属正常，读取方必须容忍缺失 |
| `StepReceipt` | 拟新增 · A01/A02 | 自动推进每一步的幂等收据：`attemptId, step, ordinal, operationKey, state, jobId?, resultRef?, reservedUsage, actualUsage?, startedAt?, settledAt?`；唯一键 `attemptId + step + ordinal` | 不按当前时间重建键；恢复沿用原键 | 未实现 |
| 控制事件 | 拟新增 · A01 | `automation.started / step_scheduled / step_completed / paused / stopped / cancelled / awaiting_approval / taken_over`；记录 actor、时间、原因、引用；不写提示词或日志正文 | 不作为业务时间线唯一来源（`EvalCycle.events` 仍保留业务事件） | 未实现 |
| `Signal` | 拟新增 · D01/D02 | 一次可定位的纠错/反馈/工具故障原始线索；唯一键 = 工作区+场景+session+run/entry+kind+稳定证据 ID；重复投递不增加次数，改票按 `revision` 更新 | 不复制整段会话/图片/请求头；不扫描未授权历史 | 未实现。已有 `EvalCycle.source.discovery` 仅作**历史证据**保留，不回填为 Signal |
| `Issue` | 拟新增 · D02 | 同一业务问题的证据集合：`open/linked/dismissed/resolved`、`firstSeen/lastSeen/uniqueRuns/sourceRefs/confidenceReason/cycleId?` | 不能凭“你错了”或同工具名跨场景合并；合并/拆分必须可审计 | 未实现。旧自动草稿循环不会被回填 Issue |
| `Link` | 拟新增 · D02 | `issueId + generation` 唯一的处理周期；先持久化意图再建循环；恢复时先查引用 | 不凭“列表没有”重复建循环 | 未实现 |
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
| A01/A02/A03 | `automation/attempts/<attemptId>.json`、`automation/receipts/<attemptId>.json`（或内嵌）、`automation/events/<attemptId>.json`、`automation/ledger/<scenarioId>/<utc-day>.json` |
| D01 | `feedback/entries/<entryId>.json`、`feedback/by-session/<sessionId>.json`（可选索引，可重建） |
| D02 | `discovery/signals/<signalId>.json`、`discovery/issues/<issueId>.json`、`discovery/links/<issueId>/<generation>.json`、`discovery/intents/<intentId>.json` |
| V01/V02 | `versions/revisions/<revisionId>.json`、`versions/snapshots/<revisionId>/…`、`versions/tombstones/…`、`releases/<releaseId>.json`、`releases/intents/<intentId>.json` |

- 新记录必须在顶层写 `schemaVersion: 1`（整数）。**旧记录没有 `schemaVersion` 时按 legacy v1 读取**，不得为了补字段重写旧文件。
- 读取/解码使用 Zod（与 protocol schema 一致）：未知版本（`schemaVersion` 大于已实现）、损坏 JSON、缺必填字段都按“不可读”处理，进入 §2.3 的保守失败流程。
- 目录扫描一律按文件名排序（F03 已把 `EvalStore` 的 `readCollection` / `readCollectionStrict` 改为 `readdirSync(dir).sort()`），避免同一时间戳下读取顺序不确定。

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

- **D03**：旧 `discoveryEnabled=true` 且无新策略字段 → 保留旧“仅建草稿”受限行为（界面显示“旧版：仅生成草稿”，绝不自动升为可消费模式）；`false`/缺字段视为 `off`；只改名不改授权；有显式新策略时旧客户端缺字段不得抹掉它。新策略默认关闭，四模式 `off/observe/assist/improve`，不得存在自动审批或默认开启的自动消费开关。
- **A01/A03**：不得回填或改写旧循环的 `status` 到自动化状态；旧循环无 `AutomationAttempt` 时 `GET .../automation` 返回空值；一个 cycle 最多一个未结束 attempt；归档/放弃不可启动。
- **V01/V02**：旧提案仅 `previousContent` 时可作历史对照，不得伪造完整快照/白名单/附件证据，也不得据此直接回滚；首次纳管已有内容时创建初始快照。
- **B02/B03**：基准样本在 `benchmarks/m7/`（F03 之外），沿用 F02/F03 的离线约束；不得把真实凭据/会话写入夹具或报告。
- **试验性自动开关**：当前代码不存在默认开启的自动开关（`discoveryEnabled` 默认 `false`）；后续卡片不得新增默认开启的实验开关，移除任何临时默认值并通过本契约的存储/幂等/脱敏约定。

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

1. `AutomationAttempt` / `Signal` / `Issue` / `ResourceRevision` / `Release` 的 schema 尚未实现；字段名在本契约冻结后由 A01/D01/V01 落地并回补本文件样例。
2. 幂等记录/意图/收据的具体文件名与清理保留期由归属卡确定，但不得违反 §2/§3 语义。
3. A01 若引入专用冲突错误码，须同步 protocol `ERROR_CODES`、server `STATUS_BY_CODE`（409）与本文件 §3.2。
4. 浏览器交互与截图证据在 R01 验证；`pnpm verify:offline` 只证明构建/类型/单测/HTTP 冒烟。
