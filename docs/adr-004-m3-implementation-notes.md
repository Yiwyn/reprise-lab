# ADR-004 · M3 实现说明与验收记录

- 状态：**已完成**
- 日期：2026-12-27
- 范围：回放与控制面 v1（设计文档 v0.5 第 11 节 M3）——只读回放页、导出、从任意条目分叉、Skills 页、MCP 状态页
- 内核：`@earendil-works/pi-coding-agent@1.12.0` + 新增直接依赖 `@earendil-works/pi-mcp@1.12.0`（都只在 `packages/runtime/src/kernel/sdk.ts` 导入）
- 验证：单元测试 41 项通过（protocol 8 / runtime 24 / web 9）；e2e 冒烟 111/111 通过（`node e2e/smoke.mjs`）；浏览器实测通过

---

## 1. 交付物（相对 M2 的增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `ForkSessionInput`、`ExportFormat`、`SkillInfo/SkillDetail/UpdateSkillInput`、`McpStatus/McpServerStatus/McpToolInfo/UpdateMcpServerInput` 等 schema 与类型 |
| runtime | `kernel/sdk.ts` | 内核级技能列表/读取/启停（`loadSkills` + `skillsOverride` 动态过滤）；`forkFromEntry`（JSONL 分支前缀 + 工具结果收尾）；`McpManager`（基于 `@earendil-works/pi-mcp` 的连接/状态/工具注册/启停/重连）；`KernelSession.reload()`；`KernelInputError(kind)` |
| runtime | `runtime.ts`、`types.ts`、`sessions/export.ts`、`sessions/entries.ts` | `forkSession` / `exportSession`（JSONL + Markdown）/ `getSkills` / `getSkill` / `setSkillEnabled` / `getMcpStatus` / `setMcpEnabled` / `reconnectMcp`；`config.json` 新增 `disabledSkills` 持久化；`/api/commands` 动态包含已启用技能（`skill:<name>`）；`slash` 处理 `skill:<name>`；`renderSessionMarkdown()`；把 SDK 展开后的 `<skill>` 用户消息归一化回 `/skill:<name> 参数` 供展示 |
| server | `src/app.ts` | `POST /api/sessions/:id/fork`、`GET /api/sessions/:id/export?format=jsonl\|md`、`GET /api/skills`、`GET /api/skills/:name`、`PATCH /api/skills/:name`、`GET /api/mcp/status`、`PATCH /api/mcp/servers/:name`、`POST /api/mcp/servers/:name/reconnect` |
| web | `pages/ReplayPage.tsx`、`pages/SkillsPage.tsx`、`pages/McpPage.tsx`、`components/SettingsNav.tsx` | 只读回放页（可展开的工具/思考、逐条「从此分叉」、导出 Markdown/JSONL）；Skills 页（列表/来源/查看内容/启停）；MCP 页（状态/工具/权限徽标/重连/启停，2.5s 轮询 + 手动刷新）；设置页导航标签 |
| web | `components/Timeline.tsx`、`api.ts`、`App.tsx`、`pages/ChatPage.tsx`、`pages/SettingsPage.tsx`、`i18n/zh.ts` | 抽出 `EntriesView` 供实时时间线与回放页共用（可选的「从此分叉」按钮）；API 封装（含带鉴权的文件文本下载）；路由 `/replay/:id`、`/settings/skills`、`/settings/mcp`（保留 `/settings/models`、`/settings/permissions` 别名指向通用设置）；聊天页顶栏「回放」入口；斜杠匹配保留原始大小写；中文文案 |
| 依赖 | `packages/runtime/package.json` | 新增 `@earendil-works/pi-mcp@1.12.0`（与 SDK 依赖版本一致），tsup 标记为 external |
| e2e | `mock-mcp-server.mjs`、`mock-llm.mjs`、`smoke.mjs`、`demo.mjs` | 复用最小 stdio MCP 服务器（`echo_tool`）；mock LLM 新增 `CALL_MCP` 场景；smoke 从 81 项扩到 111 项；demo 写入 `mcp.json` |

## 2. 行为约定与实现要点

### 2.1 只读回放页 `/replay/:id`

- 数据只来自 `GET /api/sessions/:id` 快照（不建 WS）；复用 `EntriesView` 渲染用户/助手消息、思考折叠、工具卡片、压缩分隔条，不显示输入框和运行控制。
- 顶栏：标题 + 「只读回放」徽标 + 模型 + 「返回聊天」+ 「导出 Markdown」/「导出 JSONL」。
- 每条用户/助手消息旁有「⑂ 从此分叉」按钮（`data-testid="fork-entry"`），分叉成功直接跳到新会话 `/sessions/:id`。
- 聊天页顶栏新增「回放」入口链接到 `/replay/:id`；SPA 回退对 `/replay/*` 生效（e2e 验证）。

### 2.2 导出 `GET /api/sessions/:id/export?format=jsonl|md`

- `jsonl`：原样返回会话 JSONL 文件，`content-type: application/x-ndjson; charset=utf-8`，`content-disposition: attachment; filename="<sessionId>.jsonl"`。
- `md`（默认）：`renderSessionMarkdown(snapshot)` 生成独立 Markdown——标题（`info.title ?? 未命名会话`）、会话 ID/模型/时间/条目数，随后按条目渲染：用户文本、助手（思考折叠为 `<details>`、文本、工具调用 JSON 围栏）、工具结果（自动使用比内容里反引号更长的围栏）、压缩摘要。空条目跳过。
- 不支持格式 → 400 `INVALID_COMMAND`；未知会话 → 404 `SESSION_NOT_FOUND`。
- 前端用 `fetch` 带 `Authorization` 头取文本再 `Blob` 下载，因此开启 `AGENT_TOKEN` 时导出同样可用；失败在回放页顶部显示可关闭错误条。

### 2.3 分叉 `POST /api/sessions/:id/fork { entryId }`

- **未使用 SDK 的 `SessionManager.forkFrom`**：它只支持整份文件复制，不能截断到某个条目。实现放在 `kernel/sdk.ts` 的 `forkFromEntry`：
  1. 解析源会话 JSONL，按 `parentId` 链从目标条目回溯到根得到分支前缀（对线性日志即前缀，对将来树形导航也成立）；
  2. 若切点落在带工具调用的助手消息上，继续带上紧随其后的 `toolResult` 子条目（`parentId` 接在已复制链尾），避免分叉出「有 tool_call 无结果」的残缺历史；
  3. 以新 UUID 作为会话 id 写新文件 `$AGENT_HOME/sessions/<时间戳>_<id>.jsonl`：新会话头（`version` 沿用源文件 / `CURRENT_SESSION_VERSION`，`cwd = AGENT_WORKSPACE`，`parentSession = 源文件路径`）加上前缀条目（保留原条目 id）。
- 校验：`entryId` 必须存在于源文件，否则 400 `INVALID_COMMAND`；源会话不存在 404 `SESSION_NOT_FOUND`；`entryId` 为空被 zod 拒绝或 400。
- 返回新会话的 `SessionInfo`（`getSession()` 生成），新会话随即出现在 `GET /api/sessions` 且可继续对话；源会话不变（e2e 断言条目数不变、前缀 id 完全一致、分叉会话含目标 tool_call 的 tool_result）。
- 前缀中的 `session_info` / `model_change` / `compaction` 条目会原样复制（因此可能继承原标题/模型/压缩摘要）。不复制 sidecar；不为分叉单独写遥测事件。

### 2.4 Skills

- **发现**：`loadSkills({ cwd: workspace, agentDir, skillPaths: [], includeDefaults: true })`——用户级 `$AGENT_HOME/agent/skills` 与项目级 `<workspace>/.pi/skills`；按路径归类 `source: project | global | other`，按项目级优先排序。
- **接口**：`GET /api/skills`（列表：`name/description/source/filePath/enabled/disableModelInvocation`）、`GET /api/skills/:name`（附 `content` 原文）、`PATCH /api/skills/:name { enabled }`；未知技能 404 `NOT_FOUND`。
- **启停**：禁用名单保存在 `$AGENT_HOME/config.json` 的 `disabledSkills: string[]`（按技能名）。每个会话的 `DefaultResourceLoader` 构造时传入 `skillsOverride`，用内核共享的 `Set` 实时过滤被禁用的技能；`setSkillEnabled` 先更新集合并持久化（写失败回滚），再对空闲的活跃会话调用 `AgentSession.reload()` 让新技能集合立即生效（运行中/压缩中的会话跳过，下次 reload 或新会话生效）。
  - e2e 验证：禁用后 `/api/commands` 不再列出该技能、`slash skill:<name>` 返回 `INVALID_COMMAND`、实时会话里直接发 `/skill:e2e-skill ...` 不再展开（最后一条用户消息保持字面量）；reload 之后 `tool_call` 权限门仍生效（`CALL_WRITE` 仍弹权限请求）。
- **斜杠命令触发**：`GET /api/commands` = 内置命令 + 已启用技能（`name: "skill:<技能名>"`, `description`, `argumentHint: "[任务]"`）；WS `slash { name: "skill:<名>", args }` 由 runtime 校验技能存在且启用，然后以 `prompt` 发送 `/skill:<名> [args]`，由 SDK 的 `_expandSkillCommand` 展开为 `<skill name=... location=...>...</skill>` 块（e2e 断言最后一条用户消息包含 SKILL.md 正文与参数）。
- **展示归一化**：`entries.ts` 把以 `<skill name="...">...</skill>` 开头的用户消息显示为 `/skill:<名> [args]`，避免刷新后时间线出现整段技能正文；实时 `user.message` 事件本来就是原始 `/skill:...` 文本。
- `disable-model-invocation: true` 的技能在列表中透出标记，行为沿用 SDK（不进系统提示，只能显式 `/skill:` 调用）。

### 2.5 MCP

- **未直接使用 SDK 内置的 `createMcpExtension`**：它的连接状态、工具清单、启停、重连只暴露在交互式 `/mcp` 界面内部，headless 下没有查询/控制 API。改为在 `kernel/sdk.ts` 里实现轻量 `McpManager`，直接使用 SDK 同版本的 `@earendil-works/pi-mcp@1.12.0`，并通过 pi 扩展 API（`pi.registerTool`、`session_start`/`session_shutdown`）把工具接入每个会话的 pi 工具管线——因此 `tool_call` 权限门、事件流、工具卡片与内置工具完全一致。
- **配置**：读取 `$AGENT_HOME/agent/mcp.json`（全局）与 `$AGENT_WORKSPACE/.pi/mcp.json`（项目）；同名项目项覆盖全局项；只有 `enabled/exposure/...` 且无 `command/url/type` 的项目项视为对全局项的覆盖合并；条目用 `validateMcpServerConfig` 校验，错误收集到 `status.errors`。支持字段：`command/args/env/cwd`（stdio）与 `url/headers`（Streamable HTTP）、`enabled`；`env`/`headers` 的值支持 `${ENV_VAR}` 替换。`exposure`/`toolExposure`/`timeout` 等暂不生效。
- **连接**：内核创建时后台连接所有已启用服务器（不阻塞启动）；`McpClient`（10s 连接超时、30s 请求超时）→ `listTools`；状态 `disabled | connecting | connected | failed | disconnected`（连接意外关闭 → `disconnected`）；错误写入 `error`。
- **工具注册**：连接到工具列表后，向所有已绑定会话（`session_start` 时登记；`session_shutdown` 时注销，覆盖 `session.reload()` 场景）注册 `mcp__<server>__<tool>`（`createMcpToolName`，`namespace = mcpNamespace(server)`，`exposure: "direct"`，参数 schema 经 `normalizeMcpInputSchema` 归一化）。执行调用 `client.callTool`，结果经 `toMcpModelContent` 转成文本/图片块，`isError` 透传。
  - 服务器停用或断开时工具定义保留在会话里，但执行直接抛出 `MCP 服务器 "x" 未连接（当前状态：disabled）`（模型收到工具错误，e2e 验证）；重新启用/重连后新工具对象会重新注册。
- **状态接口**：`GET /api/mcp/status` → `{ servers: [{ name, transport: "stdio"|"http", source: "global"|"project", enabled, state, error?, tools: [{ name, description?, permission }] }], errors }`；`permission` 由 runtime 用当前策略 `evaluatePolicy` 计算（默认 MCP 工具为 `ask`，可用 `mcp__*` / `mcp__mock__*` 通配 allow/deny）。
- **启停**：`PATCH /api/mcp/servers/:name { enabled }` —— 把 `enabled` 写回定义该服务器的 `mcp.json`（项目文件里有同名项则写项目文件，否则写全局文件，保留其它键与缩进）；停用立即关闭客户端并置 `disabled`；启用会等待连接完成后返回最新状态。未知服务器 404 `NOT_FOUND`。
- **重连**：`POST /api/mcp/servers/:name/reconnect` —— 已停用时 400 `INVALID_COMMAND`；否则关闭旧客户端重新连接并等待结果返回（失败体现在 `state=failed` + `error`，HTTP 仍 200 返回状态）。
- **权限**：MCP 工具走真实 pi 工具管线，e2e 验证 `permission.requested`（`tool: "mcp__mock__echo_tool"`，摘要「调用 MCP 工具：…」）→ 允许后 `tool.completed` 返回 `echo:hi-mcp`；通配 allow 下无需弹窗直接执行。
- **未实现**：codemode / deferred / tool_search 暴露方式、MCP resources 工具、OAuth 登录（无 Authorization 头的 HTTP 服务器可能 `failed`/`needs-auth` 类错误）、工具 `list_changed` 增量刷新（重连时刷新）、MCP 配置编辑 UI（启停虽写回 `enabled`，新增/删除服务器仍需手改 `mcp.json`）。

### 2.6 设置页导航

- `SettingsNav` 标签：模型与权限（`/settings`，别名 `/settings/models`、`/settings/permissions` 同页）、Skills（`/settings/skills`）、MCP（`/settings/mcp`）。
- `/api/config` 与 `RuntimeConfig` 结构未变；`$AGENT_HOME/config.json` 新增可选 `disabledSkills: string[]`，由 runtime 读取并随 `updateSettings`/`setSkillEnabled` 一起写回（保留未知键）。

## 3. 与设计的差异与说明

1. **分叉未用 `SessionManager.forkFrom`**：改为自行按 `parentId` 前缀复制（见 2.3）；切点在带工具调用的助手消息时会自动附上其 `toolResult` 子条目，保证分叉出的是完整回合。`entryId` 接受任意存在的条目（含工具结果、压缩条目）。
2. **MCP 为自研轻量管理**（基于 `@earendil-works/pi-mcp`），未启用 SDK 内置 MCP 扩展的 codemode/deferred/resources/OAuth 等高级特性；`exposure` 配置被忽略，工具一律以 `direct` 注册。
3. **Skills 启停基于 `config.json` 的 `disabledSkills` + `skillsOverride`**，不改写 SDK 的 `agent/settings.json`；对活跃会话通过 `AgentSession.reload()` 即时生效（运行中会话延后）。
4. **回放页复用聊天时间线组件**（`EntriesView`），回放页本身不建 WebSocket。
5. **`/skill:<name>` 归一化展示**：会话 JSONL 中保存的是 SDK 展开后的完整技能块（事实来源不改），仅在 `SessionEntryView` 展示层还原为 `/skill:<name> [args]`。

## 4. 验证记录

### 4.1 单元测试（41 项）

- protocol 8：新增 fork/export/skills/MCP DTO 校验。
- runtime 24：新增 `renderSessionMarkdown` 测试（头部元数据、思考折叠、工具调用/结果围栏、摘要、空条目跳过、占位标题）与 `<skill>` 块展示归一化测试。
- web 9：未变。

### 4.2 e2e 冒烟（111/111，`node e2e/smoke.mjs`）

在 M2 的 81 项基础上新增 30 项：

- MCP：`GET /api/mcp/status` 显示 `mock` 服务器 `connected`、`stdio`、`global`、工具 `mcp__mock__echo_tool`（`permission: ask`）；`CALL_MCP` 触发权限门 → 允许 → `tool.completed` 返回 `echo:hi-mcp`；`PATCH` 停用写回 `mcp.json` 的 `enabled:false` 且状态 `disabled`；通配 allow `mcp__mock__*` 下调用已停用服务器直接得到工具错误；重新启用后回到 `connected` 且工具重新列出；`POST .../reconnect` 返回 `connected`；未知服务器 404。
- Skills：`GET /api/skills` 列出项目级 `e2e-skill`（enabled）；`GET /api/skills/:name` 返回含 `E2E_SKILL_BODY` 的内容；`/api/commands` 含 `skill:e2e-skill`；`slash skill:e2e-skill please summarize` 使最后一条 provider 用户消息包含 SKILL.md 正文与参数；快照中该用户消息被归一化为 `/skill:e2e-skill please summarize`；禁用后写入 `config.json.disabledSkills`、命令列表移除、slash 被拒 `INVALID_COMMAND`、实时会话中直接发 `/skill:...` 不再展开；重新启用；reload 后权限门仍对 `CALL_WRITE` 弹出权限请求；未知技能 404。
- Fork：`POST /api/sessions/:id/fork` 返回新 `SessionInfo`；分叉会话条目数 = 目标下标 + 1 + 紧随的 tool_result 数，且前缀条目 id 与源一致；出现在会话列表；可继续对话（`forked hello` 正常回复）；源会话条目数不变；未知 `entryId` 400；未知会话 404。
- Export：JSONL 带 `application/x-ndjson` 与 attachment 头且为合法 JSONL；Markdown 以 `# Renamed Via REST` 开头并包含消息、工具调用、回复、压缩摘要；非法格式 400；未知会话 404。
- 静态托管：`/replay/:id` SPA 回退返回 index.html。
- 原 81 项全部保持通过。

### 4.3 浏览器实测（`e2e/demo.mjs` + 内置浏览器）

1. 新建会话 → 发普通消息（回复正常）→ `CALL_MCP browser` 弹出权限卡（工具 `mcp__mock__echo_tool`，摘要「调用 MCP 工具：…」）→ 允许 → 工具卡完成显示 `echo:hi-mcp`，模型给出最终回复。
2. 点顶栏「回放」→ `/replay/:id` 显示「只读回放」徽标、标题、完整历史（无输入框），每条用户/助手消息旁有「从此分叉」按钮；点击「导出 Markdown」无错误提示。
3. 点第一条用户消息的「从此分叉」→ 跳到新会话 `/sessions/<newId>`：时间线只含 `hello browser replay` 一条用户消息，侧栏同时出现两条会话；在新会话发送 `forked continuation` 正常收到回复。
4. 设置 → Skills：显示 `demo-skill`（项目级、已启用、路径）；点「查看」展开 SKILL.md 全文；点「停用」状态变「已停用」、按钮变「启用」；再点恢复启用。
5. 设置 → MCP：卡片显示 `mock`（stdio、全局、已连接）与工具 `mcp__mock__echo_tool`（需确认徽标 + 描述）；点「重连」仍为已连接；点「停用」→「已停用」，重连按钮禁用；再点「启用」→ 恢复「已连接」并重新列出工具。

## 5. 未纳入 M3 / 已知限制

- 归档会话的列表/恢复 UI（仍未做）。
- 分叉不复制 sidecar 遥测，也没有「分叉自某会话」的展示；分叉前缀会继承源会话的 `session_info` 标题。
- MCP：codemode/deferred 暴露、resources 工具、OAuth 登录、工具列表变更热刷新、配置编辑 UI 未实现；`exposure` 字段被忽略；HTTP 服务器仅支持 headers 鉴权。
- Skills：仅列出默认目录（`$AGENT_HOME/agent/skills` 与工作区 `.pi/skills`），不解析 SDK 包管理器的额外技能路径；`disable-model-invocation` 无独立开关（沿用 SDK 语义）。
- MCP/技能启停对运行中会话的生效时机：MCP 立即（执行时检查状态）；技能在会话空闲 reload 后生效，运行中会话延后。
- 真实模型 / 真实 MCP 服务器联调仍需凭据与环境；M3 全部由离线 mock（mock LLM + stdio mock MCP）验证。
