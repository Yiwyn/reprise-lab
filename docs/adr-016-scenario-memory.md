# ADR-016：场景级记忆（全局 + 场景专属作用域）

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §6.1 / §6.7 / §9.5；[ADR-005](adr-005-m4-implementation-notes.md)（M4 记忆）、[ADR-010](adr-010-scenarios.md)（场景配置）、[ADR-015](adr-015-memory-recall-profile.md)（记忆召回增强）
- 数据：`packages/protocol/src/index.ts`、`packages/runtime/src/memory/store.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/runtime.ts`、`packages/runtime/src/index.ts`、`packages/server/src/app.ts`、`packages/web/src/api.ts`、`packages/web/src/pages/MemoryPage.tsx`、`packages/web/src/i18n/zh.ts`、`packages/protocol/test/schemas.test.ts`、`packages/runtime/test/memory.test.ts`、`e2e/smoke.mjs`

## 背景

- 记忆此前只按 `workspaceId` 隔离：同一工作区下所有会话（无论是否绑定场景）共享同一份长期记忆。
- 场景（ADR-010）已经把模型、MCP、技能、权限和规则按业务场景打包，但场景会话里写入的记忆（例如业务系统 A 的约定、称呼、业务事实）会泄漏到场景 B 与默认会话的观察范围和自动注入里；反过来，场景 B 的专属核心画像也会影响场景 A。
- 因此需要「记忆也区分场景」，同时保留跨场景通用的全局记忆（例如用户为整个工作区设定的角色 / 语言偏好，以及升级前已存在的历史记忆）。

## 决策

### 1. 数据模型与迁移

- `MemoryRecord.scenarioId: string | null`：`null` = 全局（工作区级，所有场景共享）；场景 id = 该场景专属。
- Markdown 事实来源的 frontmatter 增加 `scenario_id`（旧文件缺省解析为 `null`）；SQLite 索引 `memories` 表增加 `scenario_id TEXT` 列与 `(workspace_id, scenario_id)` 索引。`MemoryStore.init()` 对旧库执行 `PRAGMA table_info` 检查后 `ALTER TABLE memories ADD COLUMN scenario_id TEXT`，随后由 Markdown `reconcile()` 回填，升级无需手工迁移，历史记忆自动成为全局记忆。
- `MemoryQuery` / `CreateMemoryInput` / `UpdateMemoryInput` 增加 `scenarioId`（按 `SCENARIO_ID_PATTERN` 校验，`null` 合法）；REST 创建/更新时 runtime 校验场景存在性（未知场景 404 `NOT_FOUND`），PATCH 可改归属（含移回全局）。

### 2. 可见性与读写语义

- 作用域规则 `isMemoryVisible(record, sessionScenarioId)`：
  - 全局记忆（`scenarioId = null`）：所有会话可见；
  - 场景专属记忆：**仅绑定同一场景的会话可见**；
  - 默认（无场景）会话的 `sessionScenarioId = null`，因此只可见全局记忆。
- 会话作用域由 runtime 按 `LiveSession.scenarioId` 解析（创建时绑定或从会话 JSONL 的 `pi-agent-web.scenario` 标记恢复）；`/v1/chat/completions`、`/v1/runs` 等 API 会话同样绑定场景，语义一致；隔离评测不加载记忆工具/钩子，不受影响。
- 写入：
  - `memory_write` 工具：场景会话写入当前场景（`scenarioId = S`），默认会话写入全局（`null`）；工具描述与返回文本标明作用域（「场景「名称」」/「全局」）。
  - 反思抽取（「记住 …」）：在 `run.completed` 时捕获会话当时的场景并写入同一作用域。
  - 内容去重改为按作用域：`findByContent(content, scenarioId)`，全局与各场景可以各自保存相同内容，互不覆盖。
- 读取：
  - `memory_search` 工具、自动召回 `recall`、核心画像 `coreMemories`、`memory_read` 全部走会话作用域；`memory_read` 读取其他场景的 id 返回「未找到记忆」，不泄漏存在性。
  - 内核 `KernelMemoryHooks` 的方法增加 `sessionId` 参数（`search(sessionId, query, limit)` / `read(sessionId, id)` / `recall(sessionId, text, limit)` / `coreMemories(sessionId, limit)`），内核对记忆语义保持无感知，由 runtime 映射到存储作用域。

### 3. 召回排序与注入

- 场景会话内，词面命中的场景专属记忆加 3 分（仅在基础分 > 0 时），同分优先于全局记忆；不改变无命中时的结果（不会因为属于当前场景而无条件召回）。
- `coreMemories(limit, { scenarioId })`：可见范围内先排场景专属、再排全局，各自按最近写入；默认会话只取全局核心画像。
- `MEMORY-INJECT:` 合并逻辑保持 ADR-015：词面召回最多 3 条 + 核心画像最多 2 条，按 id 去重后最多 4 条，不落会话历史；只是候选集被限制在会话可见作用域内。

### 4. 管理接口与 Web

- `GET /api/memory`：`scenarioId` 省略 = 全部作用域；`scenarioId=`（空串）= 仅全局；`scenarioId=<id>` = 该场景精确筛选；可与 `q` / `tag` 组合。
- `/memory` 页：新增场景筛选下拉（全部场景 / 全局 / 各场景）、记录上的作用域徽标（全局或「场景：名称（id）」）、新建/编辑表单的「所属场景」下拉（默认全局；按当前筛选预选场景）。场景已不存在但记录保留时显示「未知场景」占位，可改归属或删除。

## 限制

- 场景删除不级联删除其记忆：记录保留原 `scenarioId`，在 `/memory` 中可见并可改归属/删除；若之后重建同 id 场景，旧记忆会重新归属该场景。
- 作用域只有两级（全局 + 单个场景），没有嵌套或跨场景共享组。
- 全局记忆从默认会话写入、对所有场景可见是有意设计；若希望某个场景完全隔离，请不要把该场景内容写入默认会话。
- 核心画像识别仍是标题 / tags 关键词启发式（ADR-015），与场景无关。

## 验收

- 单元测试：`packages/runtime/test/memory.test.ts` 新增场景作用域用例（列表筛选、可见性、`getVisible`、作用域搜索/召回/核心画像与优先级、作用域去重、Markdown 持久化与重开、PATCH 改归属）与旧索引迁移用例；`packages/protocol/test/schemas.test.ts` 补充 `scenarioId` 校验。`pnpm test` 共 116 项通过（protocol 17 / runtime 90 / web 9）。
- e2e：`e2e/smoke.mjs` 新增 8 项检查（REST 场景作用域创建/筛选/校验/文件、场景会话 `memory_search` / `memory_read` / `memory_write` 隔离与去重、反思写入场景、核心画像注入隔离、自动召回注入隔离、默认会话不泄漏场景记忆），`pnpm e2e` 260/260 通过。
- 实机：对 `~/.pi-web` 数据副本验证旧 `index.sqlite` 迁移后历史记忆 `scenarioId = null`，在默认会话仍可按「你是谁」召回。
