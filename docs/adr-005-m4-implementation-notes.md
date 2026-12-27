# ADR-005 · M4 实现说明与验收记录

- 状态：**已完成**
- 日期：2026-12-27
- 范围：记忆 v1（设计文档 v0.6 第 11 节 M4）——记忆工具（write/search/read）、Markdown 存储 + SQLite 索引、会话结束反思任务、`/memory` 管理页
- 内核：`@earendil-works/pi-coding-agent@1.12.0`；SQLite 使用 Node 22 内置 `node:sqlite`（`DatabaseSync`，无需原生依赖）
- 验证：单元测试 55 项通过（protocol 9 / runtime 37 / web 9）；e2e 冒烟 138/138 通过（`node e2e/smoke.mjs`）；浏览器实测通过

---

## 1. 交付物（相对 M3 的增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `MemorySource`、`MemoryRecord`、`MemoryQuery`、`CreateMemoryInput`、`UpdateMemoryInput` schema/类型；事件 `memory.written { id, title, source, tags }` |
| runtime | `src/memory/store.ts`（新） | `MemoryStore`：按工作区隔离的 Markdown 存储（`$AGENT_HOME/memory/<workspaceId>/<id>.md`，frontmatter 元数据）+ `$AGENT_HOME/index.sqlite` 索引（建表/upsert/删除/启动时从 Markdown 重建）；`list(query)`、`get`、`findByContent`、`create`、`update`、`delete`、`search`、`recall`；`deriveMemoryTitle`、`normalizeMemoryTags`、`tokenizeForRecall` |
| runtime | `src/memory/reflect.ts`（新） | `extractRememberContent(text)`：确定性提取显式「记住/记一下/记下/记得/别忘了/remember that …」请求内容 |
| runtime | `src/kernel/sdk.ts` | `KernelMemoryHooks`；通过 `pi.registerTool` 注册 `memory_write` / `memory_search` / `memory_read`（参数 schema 用 `normalizeMcpInputSchema`）；`pi.on("context")` 自动召回注入（`MEMORY-INJECT:` 前缀、不落会话历史）；`injectMemoryContext` 导出供单测 |
| runtime | `src/runtime.ts`、`src/types.ts` | 创建并持有 `MemoryStore`；`AgentService` 新增 `listMemories / getMemory / createMemory / updateMemory / deleteMemory`；`LiveSession.userTexts` 收集本轮用户输入（prompt/steer/followUp）并在 `run.completed(completed)` 后触发反思；工具写入/反思写入发 `memory.written` 事件；`features.memory = true` |
| runtime | `src/permissions/broker.ts`、`src/sidecar/writer.ts`、`src/index.ts` | 默认 allow 增加 `memory_read` / `memory_search` / `memory_write`；sidecar 记录 `memory.written`；导出 `MemoryStore` / 辅助函数 / `extractRememberContent` / `injectMemoryContext` |
| server | `src/app.ts` | `GET /api/memory?q=&tag=`、`POST /api/memory`、`GET /api/memory/:id`、`PATCH /api/memory/:id`、`DELETE /api/memory/:id` |
| web | `pages/MemoryPage.tsx`（新） | `/memory`：搜索（防抖 180ms）、新建/内联编辑（title/content/tags）、删除（确认）、来源徽标（手动/工具/反思）、标签与更新时间；`data-testid` 覆盖 memory-page/search/new/form/save/cancel/item/edit/delete/empty/error 等 |
| web | `components/Sidebar.tsx`、`App.tsx`、`api.ts`、`i18n/zh.ts` | 侧栏底部「记忆」入口（`data-testid="memory-link"`）；路由 `/memory`；API 封装；中文文案 |
| e2e | `mock-llm.mjs`、`smoke.mjs` | mock LLM 新增 `CALL_MEMORY_WRITE`、`CALL_MEMORY_SEARCH [query]`、`CALL_MEMORY_READ <id>` 场景；smoke 从 111 项扩到 138 项（+27） |

## 2. 行为约定与实现要点

### 2.1 存储与项目隔离

- **Markdown 是事实来源**：每条记忆一个文件 `$AGENT_HOME/memory/<workspaceId>/<id>.md`（`id` 形如 `mem_<12位 hex>`），frontmatter 用 JSON 值保存 `id / title / tags / created_at / updated_at / source / source_session_id`，正文是记忆内容（`---` 分隔，正文内的 `---` 行不影响解析，因为只取第一对分隔符）。标题/标签里的引号、冒号由 JSON 编码安全保存。
- **SQLite 是可重建索引**：`$AGENT_HOME/index.sqlite` 表 `memories(id PK, workspace_id, title, content, tags JSON, created_at, updated_at, source, source_session_id)` + `workspace_id` 索引；`PRAGMA journal_mode=WAL`、`busy_timeout=3000` 允许同一 `AGENT_HOME` 的多个服务实例（不同工作区）并发读写。`MemoryStore.init()` 会扫描本工作区的 Markdown 目录，逐文件 upsert 并删除本工作区在本目录中已无对应文件的索引行——删除 `index.sqlite` 后重启可完整重建（单测覆盖），损坏或 id 与文件名不符的 Markdown 被忽略。
- **项目间互不泄漏**：`workspaceId` 沿用内核的 `w_<sha256(AGENT_WORKSPACE 绝对路径) 前 8 位>`。Markdown 目录按 `workspaceId` 分目录；`memories` 表的所有查询/更新/删除都带 `WHERE workspace_id = ?`（`get/update/delete/findByContent/list/search/recall` 均不可跨工作区命中）；每个实例启动时的重建只清理自己 `workspace_id` 的行。e2e 用同一个 `AGENT_HOME` 启动第二个不同 `AGENT_WORKSPACE` 的服务实例验证双向不可见。
- **为什么不用 FTS5**：FTS5 默认分词器对中文几乎不起作用（整段中文被当作一个 token），而 `LIKE '%q%'` 对中文子串可靠；检索排序由 JS 里的「字面匹配 + 中文二元组」打分完成（见 2.2），索引表只承担工作区过滤与关键词初筛，规模（本地个人记忆）足够。
- Node 内置 `node:sqlite` 为实验特性（stderr 会打印一次 `ExperimentalWarning`，不影响功能）。运行时打包（tsup/esbuild）会把 `import ... from "node:sqlite"` 改写成裸 `"sqlite"` 导致启动失败，因此 store 通过 `createRequire(import.meta.url)("node:sqlite")` 加载（单测与构建产物均已验证）。

### 2.2 数据模型、CRUD 与检索

- `MemoryRecord = { id, title, content, tags[], createdAt, updatedAt, source: "user" | "tool" | "reflection", sourceSessionId? }`。
- 创建：`content` 必填（trim 后 1..20000 字符）；`title` 可选，缺省取内容首个非空行（折叠空白，最多 40 字符 + `…`）；`tags` 去空、去重、最多 20 个、每个最多 40 字符。
- 列表：`updated_at DESC, created_at DESC, rowid DESC`（`rowid` 保证同一毫秒内创建的条目按插入顺序稳定倒序）。`q` 在 `title/content/tags` 上做大小写不敏感（ASCII）`LIKE` 子串匹配并转义 `% _ \`；`tag` 在结果上按标签精确匹配。
- 更新：只改传入字段，`updatedAt = max(now, old + 1)` 保证单调递增；`title` 传空串会被 zod 拒绝（`UpdateMemoryInput.title` 至少 1 字符）；`content` 不可改为空。删除同时移除 Markdown 文件与索引行。
- **去重语义**：`MemoryStore.create` 本身不去重（REST 手动创建允许同内容多条）；工具写入与反思写入先 `findByContent(content)`，命中则直接返回已有记录、不新建也不重复发事件。
- **检索 `search(query, limit=5)`**（memory_search 工具）：在所有本工作区记忆上打分——查询原文字面命中 +10；查询切分为 ASCII 词（≥2 字符）与中文二元组（去停用词：什么/怎么/如何/一下/…/the/and/…），每个命中的 token +2 且标题再 +1；按分数降序、`updatedAt` 降序取前 N；空查询返回最近 N 条。
- **召回 `recall(text, limit=3)`**（自动注入用）：`text.length < 2` 返回空，否则复用 `search`。例：记忆「项目代号是凤凰」可被「项目代号是什么？」召回（二元组 `项目/目代/代号/号是` 命中）；无关问题（「天气怎么样」）不命中。
- REST：`GET /api/memory?q=&tag=` → `MemoryRecord[]`；`POST /api/memory { title?, content, tags? }`（`source: "user"`）→ `MemoryRecord`；`GET/PATCH/DELETE /api/memory/:id`；未知 id → 404 `NOT_FOUND`；校验失败 → 400 `INVALID_COMMAND`；删除成功返回 `{ ok: true }`。`PATCH` 不改 `source/createdAt`。

### 2.3 记忆工具（`memory_write` / `memory_search` / `memory_read`）

- 作为**内联扩展**在 `kernel/sdk.ts` 的 `gateFactory` 中通过 `pi.registerTool` 注册（与 MCP 工具同一条 pi 工具管线，因此同样经过 `tool_call` 权限门，事件流里表现为普通 `tool.started / tool.completed`）。参数 schema 由 `normalizeMcpInputSchema` 从 JSON Schema 归一化（复用 pi-mcp 依赖，不新增 typebox 依赖）。
- `memory_write { content, title?, tags? }` → 调用 runtime 的 memory hook：去重 → 以 `source: "tool"`、`sourceSessionId = 当前会话` 创建 → 发出 `memory.written` 事件 → 返回「已写入记忆 [id] 标题（标签：…）」。
- `memory_search { query, limit? }` → 返回「找到 N 条相关记忆：」+ 每条 `- [id] 标题（标签：…）：内容摘要`（内容截断 300 字符）；无结果返回「没有找到与“q”相关的记忆。」。
- `memory_read { id }` → 返回完整元数据与正文；不存在时 `isError: true`「未找到记忆：id」。
- 权限：默认策略 `allow = ["read","grep","find","ls","memory_read","memory_search","memory_write"]`（记忆工具只读写本实例自己的记忆目录）；已有 `config.json` 里显式写了 allow 列表的用户仍按自己的列表走（不包含时记忆工具会弹权限卡/被 deny 规则拦截）。`summarizeToolCall` 对其余工具仍按通用「调用工具：memory_write」展示。
- 参数校验在工具内手动完成（缺 `content/query/id` 返回 `isError` 工具错误，不抛异常），确保模型能收到可纠正的反馈。

### 2.4 自动召回注入（`pi.on("context")`）

- 每次 provider 请求前，内核的 `context` 钩子从消息列表末尾向前找**最后一条真实用户消息**（跳过 `MEMORY-INJECT:` 开头的注入消息与空文本；字符串或文本块数组都支持），调用 `memory.recall(text, 3)`；命中时按 M0 验证过的形态**追加**一条 `{ role: "user", content: [{ type: "text", text: "MEMORY-INJECT: 以下是本项目长期记忆中的相关条目，仅在相关时参考，不要逐字复述：\n- [标题] 内容…" }] }`（每条内容截断 400 字符）。无命中或 hook 异常时不改动消息、不影响本次请求。
- 注入只存在于该次 provider 请求的消息副本里，**不写入会话 JSONL / 快照**（e2e 断言快照条目无 `MEMORY-INJECT:`；mock LLM 定位最后一条用户消息时会跳过 `MEMORY-INJECT:` 消息）。

### 2.5 会话结束反思任务

- 触发时机：runtime 的 `LiveSession.userTexts` 记录当前 run 的用户输入（`prompt` 开始新 run 时重置，运行中的 `steer` / `followUp` 追加）；当 `run.completed` 的 `stopReason === "completed"` 时取走这些文本，在 `run.completed` 事件发出后用 `setTimeout(0)` 异步执行；`aborted` / `error` 的 run 不反思（文本丢弃）。反思异常全部吞掉，不影响会话。
- 提取规则（`extractRememberContent`，v1 为确定性规则，不额外调用 LLM）：先匹配句首（可带「请/请你/请帮我/帮我/麻烦/麻烦你」前缀）的 `记住 / 记一下 / 记下 / 记得 / 别忘了 / remember [that]`，否则在句中找带标点/空白分隔的「记住…」或英文 `remember that …`；去掉前导标点和结尾标点，长度须 ≥2、上限 2000 字符。例：「请记住：项目代号是凤凰」→「项目代号是凤凰」；「记住我喜欢深色主题」→「我喜欢深色主题」；「别忘了带钥匙」→「带钥匙」；普通聊天 /「我记不住这些东西」不匹配。
- 落库：每条内容先 `findByContent` 去重；新记录 `source: "reflection"`、`tags: ["reflection"]`、`sourceSessionId = 会话 id`，并发出 `memory.written` 事件。e2e 验证：完成一轮「请记住：项目代号是凤凰」后记忆出现（`source=reflection`）、`memory.written` 事件到达、重复发送不产生重复条目、普通聊天不产生记忆。
- 之所以先用规则而非额外 LLM 调用：反思跑在每个 run 结束后，用同一模型再做一次抽取会增加延迟与费用并引入失败面；M4 验收要求「明确“记住 X”后新会话可检索到」，规则 v1 已确定性满足，助手自发 `memory_write` 工具写入作为补充路径并存。

### 2.6 事件、sidecar 与配置

- 新事件 `memory.written { id, title, source, tags }`：仅由工具写入与反思写入在对应会话上发出；`SidecarWriter` 记录它（`kind: "memory.written"`）。REST 手动 CRUD 不属于某个会话，不发 WS 事件也不写 sidecar；前端 reducer 忽略该事件（`/memory` 页通过 REST 读取）。
- `/api/config` 与 `/api/settings` 的 `features.memory` 由 `false` 改为 `true`。
- `config.json` 结构不变（`disabledSkills` 等同前）。

### 2.7 `/memory` 页面

- 路由 `/memory`，侧栏底部「记忆」入口（在「设置」上方）；顶栏「刷新」与「＋ 新建记忆」。
- 搜索框输入 180ms 防抖后调用 `GET /api/memory?q=`；无结果区分「还没有记忆」与「没有匹配的记忆」。
- 新建/编辑共用表单（标题、内容多行、逗号分隔标签）；内容为空前端提示「记忆内容不能为空」；保存成功后刷新列表。编辑时标题留空则提交时不带 `title`（保留原标题）。
- 删除前 `window.confirm`；来源徽标：手动（user）/ 工具（tool）/ 反思（reflection）。

## 3. 与设计的差异与说明

1. **反思任务为规则抽取而非 LLM 摘要**（见 2.5）：M4 v1 不产生额外模型调用，只处理显式「记住 X」表达；助手主动写入走 `memory_write` 工具。后续可在 M5 引入模型反思/归并。
2. **检索用 `LIKE` + JS 打分（字面 + 中文二元组），未启用 SQLite FTS5**：保证中文子串/模糊召回在无分词依赖下可用；索引表仍是工作区过滤与数据权威副本的查询入口。
3. **记忆范围仅工作区级**：没有跨工作区的「全局记忆」；同一工作区的所有会话共享同一份记忆（符合「项目间互不泄漏」验收）。
4. **记忆工具默认自动允许**：与 M2「只读类 allow、危险写入 ask」相比，`memory_write` 被列入默认 allow——它只写入 `$AGENT_HOME/memory/<workspaceId>/`，不触碰工作区文件；用户可在设置页把 `memory_write` 移出 allow 或加入 deny，策略仍优先。
5. **SQLite 使用 Node 内置 `node:sqlite`**：会打印一次 ExperimentalWarning；不引入原生编译依赖。通过 `createRequire` 规避打包器对 `node:sqlite` 说明符的改写。
6. **REST 创建不去重、工具/反思写入去重**：手动创建视为用户显式意图；自动路径避免重复条目。
7. **没有记忆编辑的并发版本控制/历史**：`PATCH` 直接覆盖，`updatedAt` 单调递增；Markdown 文件是唯一历史。

## 4. 验证记录

### 4.1 单元测试（55 项）

- protocol 9（+1）：`MemorySource` / `MemoryRecord` / `CreateMemoryInput` / `UpdateMemoryInput` 校验与 `memory.written` 事件信封。
- runtime 37（+13，`test/memory.test.ts`）：MemoryStore 创建/文件 frontmatter、标题派生、列表顺序与 `q`/`tag` 过滤（含中文子串）、字面+二元组打分与 `recall`、更新/删除（文件与索引同步）、删除索引后从 Markdown 重建、损坏/错配 id 文件忽略、跨工作区隔离（同 `AGENT_HOME` 共享索引，读写删搜均不可跨区；空工作区重建不误删其它工作区行）、含 `---`/引号/反斜杠内容往返；`normalizeMemoryTags`/`tokenizeForRecall`、`extractRememberContent`（中英文、句中、否定/超短不触发）、`injectMemoryContext`（命中追加且不重复自触发、无命中返回 null）。
- web 9：未变（reducer 对未知事件默认忽略，`memory.written` 不需要处理）。

### 4.2 e2e 冒烟（138/138，`node e2e/smoke.mjs`）

在 M3 的 111 项基础上新增 27 项（另有 2 项既有检查加强：`/api/config.features.memory === true`、默认权限策略包含 `memory_write`）：

- 反思：主会话发送「请记住：项目代号是凤凰」→ `run.completed` 后 `GET /api/memory?q=凤凰` 出现 `content="项目代号是凤凰"`、`source=reflection`、`tags=["reflection"]`、`title="项目代号是凤凰"`；WS 收到 `memory.written(source=reflection)`；重复发送不产生第 2 条；普通聊天不产生记忆。
- 记忆工具（默认 allow 下无权限弹窗）：`CALL_MEMORY_WRITE` → `memory_write` 工具完成内容含「已写入记忆」，WS 收到 `memory.written(source=tool)`，`GET /api/memory?tag=preference` 返回标题「界面偏好」、`source=tool`、`sourceSessionId=主会话`。
- 新会话检索：新建会话 → `CALL_MEMORY_SEARCH 凤凰` 返回反思记忆（含 id 与内容）；`CALL_MEMORY_SEARCH 深色主题` 返回工具写入的记忆；`CALL_MEMORY_READ <id>` 返回完整内容；`CALL_MEMORY_READ mem_missing` 返回 `isError` +「未找到记忆」。
- 上下文注入：新会话发送「项目代号是什么？」→ mock LLM 收到的 provider 请求里存在以 `MEMORY-INJECT:` 开头的用户消息且包含「项目代号是凤凰」；随后拉快照，所有条目都不含 `MEMORY-INJECT:`（不落会话历史）。
- REST：`GET /api/memory` 列表；`POST` 空内容/缺内容 400 `INVALID_COMMAND`；`POST` 手动创建（`source=user`、标题/标签正确）；`GET /:id`；`PATCH` 改标题/内容/标签且 `updatedAt` 不回退；`?q=beta` 命中、`?q=alpha` 不再命中；`?tag=manual` 精确过滤；未知 id 的 GET/PATCH/DELETE 均 404 `NOT_FOUND`；`PATCH {title:""}` 400；`DELETE` 返回 `{ok:true}` 且此后 GET 404、搜索不到。
- 存储与遥测：`$AGENT_HOME/memory/<workspaceId>/<id>.md` 含反思与工具两条记忆文件，frontmatter 含 `source`、正文含内容；`$AGENT_HOME/index.sqlite` 存在；sidecar 含 `"kind":"memory.written"` 且同时有 `source: reflection` 与 `source: tool`。
- 项目隔离：用同一 `AGENT_HOME`、不同 `AGENT_WORKSPACE` 启动第二个服务实例：`workspaceId` 不同、`GET /api/memory` 为空、搜索「凤凰」为空；在第二实例创建「B 工作区私有记忆：青龙」后，主实例搜索「青龙」为空、第二实例列表恰有 1 条。
- 静态托管：`/memory` SPA 回退返回 index.html。

### 4.3 浏览器实测（`e2e/demo.mjs` + 内置浏览器）

1. 侧栏出现「记忆」入口 → 点击进入 `/memory`：显示说明、搜索框、空态文案。
2. 新建记忆（标题「手动笔记」、内容「手动内容 alpha 偏好」、标签 `manual, ui`）→ 列表出现条目，来源徽标「手动」，标签 `#manual #ui`。
3. 编辑该条（改标题与内容）→ 保存后列表显示新标题/新内容；搜索 `beta` 命中、搜索 `zzz-nomatch` 显示「没有匹配的记忆」；确认删除后回到空态。
4. 新会话发送「请记住：项目代号是凤凰」→ 收到回复；再发 `CALL_MEMORY_WRITE` → 工具卡显示 memory_write 参数与「已写入记忆 …」，**未弹权限卡**。
5. 回到 `/memory`：显示两条记忆——「界面偏好」（工具、`#preference`）在前，「项目代号是凤凰」（反思、`#reflection`）在后；截图布局正常，控制台无错误。

## 5. 未纳入 M4 / 已知限制

- 反思只识别显式「记住 X」表达（中英文若干模式），不理解隐含偏好；不调用模型做总结、归并或冲突消解，也不自动清理过期记忆。
- 无全局（跨工作区）记忆、无记忆导入/导出、无标签管理 UI（标签仅作为文本与过滤条件）、无版本历史/撤销。
- 检索为字面 + 中文二元组启发式：单字中文查询、拼音/同义词、语义相似不覆盖；数据量大时打分全表扫描（本地单用户规模下可接受）。
- REST 手动创建/编辑/删除不写 sidecar，也不发 `memory.written` 事件（事件只绑定会话内的工具/反思写入）。
- `memory_write` 默认自动允许（见 3.4）；如用户显式保存过不含记忆工具的 allow 列表，则记忆工具会按策略弹权限卡。
- `node:sqlite` 仍标记为 Node 实验 API，启动时 stderr 有 ExperimentalWarning；升级 Node 版本时需留意其 API 变动。
- 真实模型下的记忆工具调用意愿依赖模型本身（由工具描述引导），M4 的 e2e 全部由离线 mock 验证。
