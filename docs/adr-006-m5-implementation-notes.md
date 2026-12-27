# ADR-006 · M5 实现说明与验收记录

- 状态：**已完成**
- 日期：2026-12-27
- 范围：评测与自进化 v1（设计文档 v0.7 第 11 节 M5）——黄金轨迹任务集与评分器、任意候选版本（技能/提示词）的隔离评测、提案 → 沙箱评测 → 人工审批 → git 晋升、`/evals` 管理页
- 内核：`@earendil-works/pi-coding-agent@1.12.0`（隔离评测会话复用 `createAgentSession` + `DefaultResourceLoader` + 内联 `before_agent_start` / `tool_call` 钩子）
- 验证：单元测试 67 项通过（protocol 10 / runtime 48 / web 9）；e2e 冒烟 165/165 通过（`node e2e/smoke.mjs`）；浏览器实测通过

---

## 1. 交付物（相对 M4 的增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `EvalCheck`（contains / not_contains / regex / tool_called / tool_not_called）、`EvalTask`、`EvalSuiteInput` / `EvalSuite`、`EvalCandidate`（kind: skill \| prompt）、`EvalRun` / `EvalTaskResult` / `EvalCheckResult` / `CreateEvalRunInput`、`EvalProposal`（draft/passed/failed/promoted/rejected）/ `CreateEvalProposalInput` / `UpdateEvalProposalInput` / `EvaluateProposalInput` / `RejectProposalInput` 等 schema 与类型；`RuntimeConfig.features.evals` 语义置为可用 |
| runtime | `src/evals/store.ts`（新） | `EvalStore`：`$AGENT_HOME/evals/{suites,runs,proposals,sandbox}` 的原子 JSON 读写；活跃提示词 `$AGENT_HOME/agent/prompts/<name>.md` 与工作区技能 `.pi/skills/<name>/SKILL.md` 的读取/写入；id 防穿越校验 |
| runtime | `src/evals/grader.ts`（新） | `gradeTask` / `describeCheck`：确定性检查评分（任务得分 = 通过检查数 / 检查总数；运行未完成则 0 分且全部失败）；失败时给出实际输出/实际调用工具等 detail |
| runtime | `src/evals/center.ts`（新） | `EvalCenter`：任务集 CRUD 与校验（任务 id 唯一、正则可编译、沙箱文件路径必须为安全相对路径）；`runEval` 组装沙箱（复制项目技能 + 候选技能覆盖 + 任务 fixture）、按任务调用 `kernel.runIsolated`、评分并落盘、清理沙箱；提案 CRUD / 编辑重置 / `evaluateProposal`（同任务集跑基线 + 候选）/ `approveProposal`（重验门禁 + 写入生效目录 + git 提交）/ `rejectProposal` |
| runtime | `src/kernel/sdk.ts` | `Kernel.runIsolated(input)`：在沙箱工作区创建独立 SDK 会话（独立 sessions 目录、自动允许 `tool_call`、`before_agent_start` 追加 `promptAppend`、不注册 MCP/记忆工具），收集 `finalText` 与 `toolCalls`、处理超时（`timeoutMs`）并释放会话；活跃提示词：每个会话的 `before_agent_start` 读取 `$AGENT_HOME/agent/prompts/*.md` 并按名字排序追加到系统提示词（每次 agent loop 生效，晋升后下一轮即生效） |
| runtime | `src/runtime.ts`、`src/types.ts`、`src/index.ts` | `AgentService` 新增评测方法（套件/运行/提案共 14 个）；`Runtime` 构造 `EvalStore` + `EvalCenter`（注入 `reloadLiveSessions`）；`features.evals = true`；导出 `EvalCenter` / `EvalStore` / `gradeTask` 等 |
| server | `src/app.ts` | `/api/evals/suites`（GET/POST、GET/PUT/DELETE `/:id`）、`/api/evals/runs`（GET/POST、GET `/:id`）、`/api/evals/proposals`（GET/POST、GET/PATCH `/:id`、POST `/:id/evaluate`、`/:id/approve`、`/:id/reject`） |
| web | `pages/EvalsPage.tsx`（新） | `/evals`：黄金任务集卡片（查看任务与检查项、运行基线）、评测运行列表（状态/分数/通过徽标、逐任务检查结果、轨迹与输出折叠）、提案创建表单（类型/名称/任务集/内容/理由）与提案卡片（状态徽标、基线→候选分数与门禁、评测/批准晋升/驳回按钮、晋升路径与 git 提交） |
| web | `components/Sidebar.tsx`、`App.tsx`、`api.ts`、`i18n/zh.ts` | 侧栏底部「评测」入口（`data-testid="evals-link"`，位于「记忆」上方）；路由 `/evals`；API 封装与类型；中文文案 |
| e2e | `mock-llm.mjs`、`smoke.mjs`、`demo.mjs` | mock LLM 新增 `EVAL_SKILL_GOOD` / `EVAL_SKILL_BAD` / `CALL_EVAL_READ` / `PROMPT_EVAL_QUESTION`（按系统提示词是否含 `PROMPT_EVAL_GOOD` 选择回答）场景；smoke 初始化一个 git 仓库并新增基线 `eval-skill`，从 138 项扩到 165 项（+27）；demo 预置演示任务集 `demo` / `demo-prompt` |

## 2. 行为约定与实现要点

### 2.1 黄金任务集与评分器

- **任务集**：`EvalSuite { id, name, description?, passThreshold (0..1, 默认 1), tasks[], createdAt, updatedAt }` 存于 `$AGENT_HOME/evals/suites/<id>.json`。`id` 正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$` 且不含 `..`（防路径穿越）。创建/更新时额外校验：任务 id 不重复、`regex` 检查能编译、`files` 键必须是安全相对路径（无绝对路径/`..`/空段/空字节）。
- **任务**：`{ id, name?, prompt, skill?, files?, checks[], timeoutMs? }`。
  - `skill`：若设置，实际提示词为 `/skill:<skill> <prompt>`（若 `prompt` 已以 `/skill:` 开头则原样），由 SDK 展开 `<skill>` 块；技能不存在/无效时 SDK 原样透传（基线新技能因此通常失败）。`files`：运行时写入沙箱工作区的相对路径文件（如 fixture）。
  - `checks`（至少 1 个，全部确定性）：`contains` / `not_contains`（`caseSensitive` 默认 true，可设 false）、`regex`（pattern + flags）、`tool_called`、`tool_not_called`（按工具名匹配）。**评分**：任务得分 = 通过的检查数 / 检查总数（0..1，四位小数）；`passed` = 运行完成且全部检查通过；若轨迹 `stopReason !== "completed"` 或带 `error`，所有检查强制失败、得分 0 并在 detail 注明原因。
  - 每条检查结果 `{ type, description, passed, detail? }`；失败 detail 带「实际输出：…」/「实际调用：…」/「输出包含被禁止的内容」等，便于定位。
- **套件得分**：各任务得分的平均值；**套件通过** = 任务结果完整、无任务级运行错误且得分 ≥ `passThreshold`（默认 1 即全部检查通过）。基线/候选的分数可直接横向对比（e2e：基线 0.5、候选 v2 1.0、候选 v3 0.5）。

### 2.2 隔离评测（沙箱）

- 每次 `POST /api/evals/runs` 生成 `run_<12hex>`，在 `$AGENT_HOME/evals/sandbox/<runId>/task-<n>/{workspace,sessions}` 为每个任务建立一次性沙箱：
  1. 把当前工作区 `.pi/skills/` 整体复制进 `<workspace>/.pi/skills/`（基线技能快照）；
  2. 若候选是技能：用候选内容覆盖/新增 `<workspace>/.pi/skills/<name>/SKILL.md`；候选是提示词则不写文件，而是进入系统提示词追加内容；
  3. 写入任务的 `files`；
- 内核 `runIsolated` 在沙箱目录上新建独立的 `SettingsManager`、`DefaultResourceLoader`、`ModelRuntime`（复用共享的 `models.json`）与 `SessionManager(sandbox, sandbox/sessions)`，即**不共享**活跃会话文件、会话列表、内存与 MCP 状态：
  - 权限门替换为自动允许所有工具（`pi.on("tool_call")` 返回 undefined），不经过 `PermissionBroker`，不产生 `permission.requested`；
  - 不注册记忆工具与记忆注入，不连接 MCP 服务器；
  - 系统提示词追加内容（`promptAppend`）= 活跃提示词列表中除同名外的全部内容 + 候选提示词（若有）；
  - 订阅会话事件收集：最后一条非空助手文本 → `finalText`；`tool_execution_start/end` → `toolCalls[{name,args,content,isError}]`；`agent_settled` → `stopReason/error`；
  - `timeoutMs`（默认 60s，任务可设 1s..600s）超时则 `session.abort()` 并记为 `stopReason: "timeout"`。
- 运行结束（成功或失败）`finally` 递归删除本次 `<runId>` 沙箱目录，不残留会话/文件；e2e 断言：活跃会话数不变、工作区无 fixture 文件、沙箱目录已删、工作区技能文件仍是基线内容（未被评测改写）。
- **提示词候选**的生效路径：活跃提示词片段存放于 `$AGENT_HOME/agent/prompts/<name>.md`；内核在每个会话的 `before_agent_start`（每次 agent loop 开始）读取目录内全部 `.md`（按文件名排序、trim 后以空行连接），通过 `{ systemPrompt: base + "\n\n" + snippets }` 追加——因此提示词晋升后无需重启/重建会话，下一次对话即生效（e2e 验证既有会话下一轮回复变为 `PROMPT-GOOD: prompt applied`）。评测基线同样包含活跃提示词；候选同名时替换之（`buildPromptAppend`），保证「同名新旧版本」可比。

### 2.3 评测运行（REST 同步）

- `POST /api/evals/runs { suiteId, candidate? }`：v1 同步执行（请求在全部任务跑完后返回；过程中运行记录以 `status: "running"` 落盘，任务逐个追加结果并保存，异常/中断时 `status: "failed"` + `error`）。响应体即完整 `EvalRun`：
  `{ id, suiteId, suiteName, candidate: { kind, name } \| null, candidateContent, status, startedAt, finishedAt?, score?, passed?, error?, results: EvalTaskResult[] }`；`EvalTaskResult { taskId, taskName?, score, passed, checks[], finalText?, toolCalls?: string[]（工具名，错误标 "(error)"）, error?, durationMs? }`。
- 运行记录存 `$AGENT_HOME/evals/runs/<runId>.json`，`GET /api/evals/runs` 按开始时间倒序；`GET /api/evals/runs/:id` 取单条；未知 id 404 `NOT_FOUND`。
- 记录 `candidateContent` 用于审批时核对内容一致性（见 2.4）。

### 2.4 提案、门禁与晋升

- **提案**：`EvalProposal { id: prop_<12hex>, kind: "skill" | "prompt", name, content, rationale?, suiteId, status, baselineRunId?, evalRunId?, baselineScore?, evalScore?, gatePassed?, createdAt, updatedAt, evaluatedAt?, promotedAt?, promotedPath?, gitCommit?, gitError?, previousContent?, rejectReason? }` 存 `$AGENT_HOME/evals/proposals/<id>.json`。
- 创建：`POST /api/evals/proposals { kind, name, content, suiteId, rationale? }`；校验名称 slug（`[A-Za-z0-9][A-Za-z0-9._-]{0,59}`、不含 `..`）与任务集存在（否则 404）。初始状态 `draft`。
- 编辑：`PATCH /api/evals/proposals/:id { name?, content?, suiteId?, rationale? }`；已 `promoted`/`rejected` 的提案 409 `INVALID_STATE`；任何编辑都会清空 `baselineRunId/evalRunId/baselineScore/evalScore/gatePassed/evaluatedAt` 并重置为 `draft`，必须重新评测（防止「评测通过后改内容再晋升」）。
- **评测**：`POST /api/evals/proposals/:id/evaluate { suiteId? }`（同步）：在提案任务集上先跑一次基线（`candidate: null`）再跑一次候选（`{ kind: proposal.kind, name: proposal.name, content: proposal.content }`），记录 `baselineRunId / evalRunId / baselineScore / evalScore`；
  **门禁 `gatePassed` = 候选运行 `completed` 且 `passed === true`（套件得分 ≥ 阈值且无运行错误）且 `evalScore >= baselineScore`（不得低于当前生效版本）**；通过 → `status: "passed"`，否则 `status: "failed"`。已 `promoted`/`rejected` 的提案不可评测（409）。
- **批准晋升**：`POST /api/evals/proposals/:id/approve` 仅当 `status === "passed"` 且 `gatePassed === true`；并再次回查落盘的评测记录：`status === "completed" && passed === true`、`candidate` 的 `kind/name` 与 `candidateContent` 必须与当前提案一致、`score >= baselineScore`；任一不满足 → 409 `INVALID_STATE`（草稿未评测、评测失败、已驳回、已晋升同样 409）。通过后：
  - 记录 `previousContent`（当前生效内容，不存在则 null）与 `promotedAt`；
  - `kind: "skill"`：写入 `<workspace>/.pi/skills/<name>/SKILL.md`（mkdir），调用 `reloadLiveSessions()` 让空闲活跃会话 reload 技能集；若 `<workspace>/.git` 存在，则 `git add -- <相对路径>` + `git commit -m "promote(skill): <name> (<proposalId>)" -- <相对路径>`（使用环境注入的 `pi-agent-web <pi-agent-web@localhost>` 身份，不依赖用户 git 配置），成功后记录 `gitCommit`（HEAD sha）；git 失败或 nothing-to-commit 记录 `gitError`/忽略但不阻止文件生效（晋升结果仍返回）；
  - `kind: "prompt"`：写入 `$AGENT_HOME/agent/prompts/<name>.md`（不涉及工作区 git 提交，活跃提示词下一轮对话自动生效）；
  - `status: "promoted"`，`promotedPath` 为被写入文件的绝对路径。
- **驳回**：`POST /api/evals/proposals/:id/reject { reason? }` → `status: "rejected"` + `rejectReason`；已晋升/已驳回再次驳回 409。
- e2e 验证门禁：草稿批准 409；好候选基线 0.5 → 1.0 通过并晋升（文件变为 `EVAL_SKILL_GOOD`、`git log` 最新提交包含 `.pi/skills/eval-skill/SKILL.md`、`/api/skills/eval-skill` 立即返回新内容、`previousContent` 含旧内容）；坏候选基线 1.0 → 0.5 失败，批准 409 且技能文件保持 `EVAL_SKILL_GOOD` 未被覆盖；驳回后全部操作 409；编辑已通过提案重置为 draft 并重新阻止晋升；提示词候选晋升写 `$AGENT_HOME/agent/prompts/eval-style.md`、既有会话下一轮生效；晋升后的提示词成为后续提案基线（回归候选 1.0 → 0 失败）。

### 2.5 安全边界

- 所有沙箱会话 `cwd` 为一次性沙箱目录（位于 `$AGENT_HOME/evals/sandbox/`，不是工作区），任务 `files` 与候选技能只写入沙箱；`EvalStore` 的 suite/proposal/run 文件名与 `prompts/*.md` 名称、技能写入路径均经过 slug + 无 `..` 校验；任务文件路径校验阻止越出沙箱。
- 评测会话不注册记忆/MCP 工具且不触碰 PermissionBroker；晋升只由显式 `POST .../approve` 触发，且要求当前提案与通过的评测记录内容严格一致；晋升前不会写入生效目录（e2e 断言失败提案无法写入）。
- 活跃提示词是**全局**（`$AGENT_HOME/agent/prompts`，跨工作区生效，与 `agent/skills` 类似）；技能候选晋升只影响当前工作区 `.pi/skills`。
- `/api/evals/*` 沿用 `AGENT_TOKEN` 鉴权中间件（无需额外处理）。

### 2.6 `/evals` 页面

- 侧栏底部新增「评测」入口（`data-testid="evals-link"`，在「记忆」上方）→ `/evals`（SPA 回退 e2e 验证）。
- 页面结构（`data-testid="evals-page"`）：说明 → 任务集卡片（`eval-suite-card[data-suite]`，展开任务 `eval-suite-task`、`eval-run-baseline` 运行基线）→ 评测运行列表（`eval-run-card[data-run][data-status]`、`eval-run-score`、`eval-run-passed`、`eval-task-result`，检查项 ✓/✗ 与 detail，「轨迹与输出」折叠显示工具链和最终输出）→ 提案表单（`eval-proposal-form` / `eval-proposal-kind` / `eval-proposal-name` / `eval-proposal-suite` / `eval-proposal-content` / `eval-proposal-rationale` / `eval-proposal-create`）与提案卡片（`eval-proposal-card[data-proposal][data-status]`、`proposal-status`、`proposal-evaluate` / `proposal-approve` / `proposal-reject`、`proposal-eval-summary` 显示基线→候选分数与门禁、`proposal-promoted` 显示晋升路径/git 提交）。每 2.5s 静默刷新 + 手动「刷新」。审批按钮仅在 `status === "passed"` 时可点；驳回前 `window.confirm`。
- `$AGENT_HOME/config.json` 结构不变；`/api/config` 的 `features.evals` 现运行为 `true`。

## 3. 与设计的差异与说明

1. **评测运行为同步 REST**（`POST /api/evals/runs` / `.../evaluate` 等待完成后返回）：v1 简化了客户端状态机；运行记录仍以 `running → completed/failed` 落盘，逐任务保存进度，接口异常可留下 `failed` 记录。任务按顺序串行执行（未并发）。
2. **评分器仅做确定性检查**（contains / not_contains / regex / tool_called / tool_not_called），未引入 LLM 评审或与参考轨迹的相似度评分；「黄金轨迹」体现为任务集 + 检查项 + 运行记录中的最终输出与工具调用序列。
3. **会话结束反思之外的「轨迹挖掘」未自动化**（R-12 的 M5+ 部分）：M5 提供提案的创建/评测/审批/晋升完整闭环与 API/UI，但提案内容由用户或外部流程提供；未实现从历史会话自动挖掘生成提案（后续里程碑）。
4. **提示词晋升为全局活跃片段**（`$AGENT_HOME/agent/prompts/<name>.md`），而技能晋升到当前工作区 `.pi/skills`；提示词无 git 提交（文件在 `$AGENT_HOME` 下，通常不在工作区 git 仓库内），仅工作区内的技能晋升会尝试 git commit。
5. **git 晋升是尽力而为**：工作区不是 git 仓库时直接跳过（`gitCommit` 缺省）；仓库存在但提交失败时把错误记录在 `gitError`，文件生效不回滚（e2e 在 git 仓库中验证了提交成功的情况）。
6. **同名提案不覆盖历史生效内容之外的备份**：`previousContent` 随提案记录保存，但无「回滚/撤销晋升」API（M5 未包含）。
7. **运行记录无限保留**（无清理/归档 UI）；`evals/runs/*.json` 会随运行累积，后续可加保留策略。

## 4. 验证记录

### 4.1 单元测试（67 项）

- protocol 10（+1）：`EvalCheck` / `EvalTask` / `EvalSuiteInput`（id 规则、空任务、阈值范围）/ `EvalCandidate`（kind、名称 slug）/ `CreateEvalRunInput` / `CreateEvalProposalInput` / `UpdateEvalProposalInput` / `EvalProposal` / `EvalRun` 校验。
- runtime 48（+11，`test/evals.test.ts`）：`gradeTask`（contains 大小写、not_contains、regex、无效正则、tool_called/not_called、部分得分、运行失败/超时归零、describeCheck）；路径/任务集校验（重复任务 id、无效正则、非法文件路径）；`EvalCenter`（fake kernel）：基线沙箱隔离与清理（沙箱复制技能/任务 fixture、prompt 前缀 `/skill:`、结束后沙箱删除、不触碰工作区）、两版技能可比分数与门禁（0.5 → 1.0 通过晋升、文件与 previousContent、reload 调用；坏候选 1.0 → 0.5 失败不可晋升、文件不变）、草稿不可批准/编辑重置、提示词候选（基线 0 → 候选 1、写入 `agent/prompts`、活跃提示词作为后续基线、同名替换与叠加）、任务集 CRUD/阈值/404。
- web 9：未变（`EvalsPage` 为纯展示/交互页，接口与 reducer 未改）。

### 4.2 e2e 冒烟（165/165，`node e2e/smoke.mjs`）

在 M4 的 138 项基础上新增 27 项（另加强既有 `/api/config` 检查：`features.evals === true`）：

- 任务集：初始为空；非法 id / 空任务 / 重复任务 id 400；创建 `golden`（2 任务）与 `golden-prompt`；重复 id 400；列表 2 条；`PUT` 更新与 body/path id 不一致 400；未知 suite / run 404。
- 基线与评分器：`POST /api/evals/runs` 基线 `completed`、`candidate=null`、score `0.5`、`passed=false`；技能任务 0 分（输出 `EVAL-BAD`，contains 检查失败带 detail）；fixture 任务 1 分（`toolCalls: ["read"]`、输出含 `fixture-content`）；`GET /api/evals/runs/:id` 与列表持久化；隔离性：活跃会话数不变、工作区无 `fixture.txt`、沙箱目录已清理、活跃技能文件仍为 `EVAL_SKILL_BAD`。
- 候选对比：同套件 ad-hoc 好候选 1.0（passed）/坏候选 0.5（failed）且 `candidateContent` 留存。
- 提案与门禁：创建草稿（`prop_...`）、非法名称 400、未知任务集 404；草稿直接 approve 409；评测好候选 `baselineScore 0.5 → evalScore 1`、`gatePassed`、状态 passed；approve 后 `promoted`、`promotedPath` 指向工作区 `SKILL.md`、`previousContent` 含旧内容、`gitCommit === HEAD` 且 `git log --name-only` 含 `.pi/skills/eval-skill/SKILL.md`、`/api/skills/eval-skill` 立即含 `EVAL_SKILL_GOOD`；已晋升不可再批准/评测（409）；坏候选 `1.0 → 0.5` failed，approve 409 且技能文件未被改写；reject 后 reject/approve/evaluate 全 409；编辑已通过提案 → draft、evalScore 清空、again approve 409。
- 提示词：候选 `eval-style` 基线 0 → 候选 1、passed；approve 写入 `$AGENT_HOME/agent/prompts/eval-style.md`、`previousContent=null`；主会话下一轮回复变为 `PROMPT-GOOD: prompt applied`（活跃提示词生效于既有会话）；随后回归候选 `eval-style` 基线 1.0 → 候选 0、failed、gatePassed false。
- 列表与删除：提案列表含 promoted/rejected/failed 状态；临时任务集 DELETE 返回 `{ok:true}` 后再 GET/DELETE 404；`/evals` SPA 回退返回 index.html；原 138 项全部保持通过。

### 4.3 浏览器实测（`e2e/demo.mjs` + 内置浏览器）

1. 侧栏「评测」入口 → `/evals`：显示两套预置任务集（`demo`、`demo-prompt`），运行/提案区空态；展开任务显示任务 id、prompt、检查项描述。
2. 点 `demo` 的「运行基线」→ 运行卡片显示「基线 · 已完成 · 分数 1.00 · 通过」，两个任务结果与「轨迹与输出」折叠可见。
3. 提案表单创建提示词候选（`eval-style` / `demo-prompt` / 含 `PROMPT_EVAL_GOOD` 的内容 / 理由）→ 卡片为「草稿」，批准晋升按钮禁用。
4. 点「评测」→ 等待后卡片变为「已通过门禁」，摘要「基线 0.00 → 候选 1.00 门禁：通过」，运行列表新增基线（0.00 未通过）与候选（1.00 通过）两条可对比记录；「批准晋升」可点。
5. 点「批准晋升」→ 状态「已晋升」，显示写入路径 `$AGENT_HOME/agent/prompts/eval-style.md`，三个操作按钮全部禁用。
6. 新建坏提示词提案 → 评测后「未通过门禁」（基线 1.00 → 候选 0.00），批准仍禁用；点「驳回」→ 状态「已驳回」并锁定。控制台无错误。

## 5. 未纳入 M5 / 已知限制

- 无自动轨迹挖掘/提案生成（R-12 的 M5+ 演进部分）；无 LLM-as-judge、无参考轨迹相似度评分、无多候选横向对比矩阵/图表。
- 评测运行同步串行执行；无取消正在运行的评测、无并发任务池、无运行记录保留/清理策略、无提案删除或撤销晋升 API。
- 活跃提示词作用于 `$AGENT_HOME` 下所有工作区（全局）；提示词晋升不产生 git 提交（位于工作区仓库之外）。技能晋升的 git 提交仅在工作区是 git 仓库时进行，且失败不阻止文件生效（记录 `gitError`）。
- 评测沙箱复制的是当前工作区 `.pi/skills/` 快照与任务 `files`，不复制工作区其它源码/`AGENTS.md`/MCP 配置；评测会话不加载用户级/项目级 MCP 与记忆工具；全局 `$AGENT_HOME/agent/skills` 仍会被 SDK 的默认技能加载发现（与线上会话一致）。
- 任务 `checks` 仅覆盖确定性断言；多轮对话/复杂工具参数断言不在 v1 范围内。
- 真实模型下的评测成本与耗时取决于模型；M5 全部由离线 mock（mock LLM）验证。
