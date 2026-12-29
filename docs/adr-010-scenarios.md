# ADR-010 · 场景配置（Scenario）

- 状态：**已完成**
- 日期：2026-12-27
- 范围：为「某个场景单独配置 MCP、Skills、权限规则、模型与规则文本」提供场景（Scenario）实体；会话创建时绑定场景并持久化；`/v1/chat/completions` 与 `/v1/runs` 支持按场景调用；Web 端提供场景管理页与新会话场景选择器
- 复用：复用现有 runtime 会话、`DefaultResourceLoader.skillsOverride` / `additionalSkillPaths`、`before_agent_start`、MCP 绑定过滤、`PermissionBroker` 与 session JSONL 自定义条目；不新增内核依赖；不改 pi SDK
- 验证：单元测试 83 项通过（protocol 13 / runtime 61 / web 9，新增 4 项）；e2e 冒烟 215/215 通过（`node e2e/smoke.mjs`，新增 12 项）；演示服务实机 + 浏览器验证通过

---

## 1. 交付物（增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `SCENARIO_ID_PATTERN`、`ScenarioPermissionsSchema`、`ScenarioInputSchema`、`ScenarioSchema`；`SessionInfoSchema.scenarioId?`、`CreateSessionInputSchema.scenarioId?`；OpenAI 请求 `scenario_id?`（chat/run）、`OpenAiRunSchema.scenario_id?` |
| runtime | `src/scenarios/store.ts`（新） | `ScenarioStore`：`$AGENT_HOME/scenarios/<id>/scenario.json` 原子读写、列表/读取/创建/更新/删除（删除含技能目录）、`skillDir(id)` 安全路径、字段规范化（去重、trim、默认 null/空） |
| runtime | `src/kernel/sdk.ts` | `KernelScenarioConfig`；`createSession` 支持场景：`additionalSkillPaths` + 场景技能白名单过滤、`before_agent_start` 追加场景 `systemPrompt`、`mcp.bindSession(pi, mcpServers)` 过滤服务器、新建会话写入 `pi-agent-web.scenario` 自定义条目；`readSessionScenarioId(file)`、`listSkills(extraPaths?)` / `readSkill(name, extraPaths?)` |
| runtime | `src/permissions/broker.ts` | `PermissionPolicyOverlay` 与按会话的 `setSessionPolicyOverlay` / `getEffectivePolicy`：全局 allow/deny 与场景覆盖取并集（deny 优先）；`forgetSession` 清理覆盖 |
| runtime | `src/runtime.ts`、`src/types.ts`、`src/index.ts` | `AgentService` 新增 `listScenarios / getScenario / createScenario / updateScenario / deleteScenario`；`LiveSession.scenarioId`；`createSession` 使用场景默认模型并写入场景标记；`ensureLive` 从 JSONL 恢复场景；`listSessions/getSession` 返回 `scenarioId`；场景更新/删除后重建空闲在线会话（忙会话结束后重建）；`/skill:<name>` 校验按场景技能白名单与场景技能目录；导出 `ScenarioStore` |
| server | `src/app.ts` | REST：`GET/POST /api/scenarios`、`GET/PUT/DELETE /api/scenarios/:id` |
| server | `src/openai.ts` | `resolveRequestedScenario`；chat completions 支持 `scenario_id` / `X-Scenario-Id`（新会话使用场景模型、场景配置；已有会话校验一致、省略 model 时保持会话当前模型）；响应头 `X-Scenario-Id` 与顶层 `scenario_id`；解析模型默认不切换已有会话模型 |
| server | `src/openai-runs.ts` | `POST /v1/runs` 支持 `scenario_id` / `X-Scenario-Id`；run 对象记录 `scenario_id`；模型/场景校验与 chat 一致 |
| web | `src/pages/ScenariosPage.tsx`（新）、`src/App.tsx`、`src/components/SettingsNav.tsx`、`src/components/Sidebar.tsx`、`src/pages/HomePage.tsx`、`src/pages/ChatPage.tsx`、`src/api.ts`、`src/scenarioPref.ts`（新）、`src/i18n/zh.ts` | `/settings/scenarios` 场景管理页（列表/新建/编辑/删除、模型/MCP 多选/技能白名单/allow-deny/规则文本）；侧栏新会话场景下拉（localStorage 记忆）与会话场景名标识；首页新建沿用所选场景；聊天页会话场景徽标 |
| e2e | `smoke.mjs`、`demo.mjs` | 12 项新检查（见 §4）；演示脚本预置 `crm-demo` 场景（模型 mock-2、MCP 仅 `mcphttp`、场景技能目录、权限覆盖、系统提示词） |

## 2. 数据模型与存储

```json
{
  "id": "crm-assistant",
  "name": "CRM 助手",
  "description": "客户跟进场景",
  "model": "mockllm/mock-2",
  "mcpServers": ["crm"],
  "skills": ["crm-skill", "crm-only"],
  "permissions": { "allow": ["mcp__crm__*"], "deny": ["bash"] },
  "systemPrompt": "只回答 CRM 相关问题",
  "createdAt": 1798360700000,
  "updatedAt": 1798360700000
}
```

- 存储路径：`$AGENT_HOME/scenarios/<id>/scenario.json`；场景专属技能目录 `$AGENT_HOME/scenarios/<id>/skills/<skill>/SKILL.md`（创建场景时预建空目录；删除场景时连同目录一起删除）。
- `id`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$` 且不含 `..`；`name` 1–80；`description` ≤500；`systemPrompt` ≤8000。
- 字段语义：

| 字段 | 省略 / `null` | 显式值 |
| --- | --- | --- |
| `model` | 使用全局默认模型 | 该场景新会话的默认模型（explicit `model` 仍可覆盖）；保存时校验模型存在（否则 `MODEL_NOT_FOUND`）；不影响已有会话当前模型 |
| `mcpServers` | 全部已配置 MCP 服务器 | 只绑定列出的服务器（`[]` = 不加载任何 MCP 工具）；格式为 `[A-Za-z0-9_-]{1,64}`，不校验存在性（未配置的名字只是无工具） |
| `skills` | 全部全局启用技能 | 白名单：只加载列出的技能（`[]` = 无技能）；全局禁用的技能始终不可用；场景专属目录中的技能同样受白名单约束 |
| `permissions` | 不追加 | `allow` / `deny` 与全局策略**取并集**（追加模式），`deny` 始终优先；在每次工具调用时按会话实时计算，全局策略更新同样叠加 |
| `systemPrompt` | 不追加 | 每次 agent loop 追加到系统提示词末尾（位于全局活跃提示词 `agent/prompts/*.md` 之后） |

## 3. 行为约定

### 3.1 会话与场景绑定

- `POST /api/sessions` 支持 `{ scenarioId }`：校验场景存在（否则 404 `NOT_FOUND`）、按 `model ?? scenario.model ?? 全局默认` 选模型；返回 `SessionInfo.scenarioId`。
- 新会话在 JSONL 中写入自定义条目 `{ type: "custom", customType: "pi-agent-web.scenario", data: { scenarioId } }`（首个条目，不参与 LLM 上下文与 UI 时间线）；重新加载会话、列表、快照与从条目分叉都会恢复/继承 `scenarioId`。没有该条目的旧会话为 `scenarioId: null`。
- 场景更新/删除：
  - 空闲的在线会话被丢弃并在下次访问时从 JSONL 重建（应用新的模型无关配置：技能、MCP 绑定、规则、权限覆盖）；
  - 运行中/压缩中的会话标记为 stale，在当前 run 结束后自动重建；
  - 删除后仍保留会话文件里的标记，但解析失败按无场景处理（`scenarioId: null`，恢复全局配置），再次以该 `scenarioId` 建会话返回 404。

### 3.2 REST（`/api/scenarios`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/scenarios` | 列表（按 `createdAt` 升序、`id`） |
| POST | `/api/scenarios` | 创建（body `ScenarioInputSchema`）；重复 id → 400 `INVALID_COMMAND`；未知模型 → 400 `MODEL_NOT_FOUND` |
| GET | `/api/scenarios/:id` | 单个；未知 → 404 `NOT_FOUND` |
| PUT | `/api/scenarios/:id` | 全量更新（body id 必须与路径一致，否则 400）；触发会话重建 |
| DELETE | `/api/scenarios/:id` | 删除（含场景目录/技能）；未知 → 404 |

### 3.3 OpenAI 兼容 API

- `POST /v1/chat/completions` 与 `POST /v1/runs` **必须**通过 body `scenario_id` 或请求头 `X-Scenario-Id` 指定场景（body 优先）；两者都缺失返回 400 `scenario_required`（`param: "scenario_id"`，与 Web 端一致，不再提供无场景的 API 会话）。
- 新会话：按场景模型（若请求未指定 `model`）与场景配置创建会话；chat 响应返回 `scenario_id` 顶层字段与 `X-Scenario-Id` 响应头，runs 的 run 对象记录 `scenario_id`。
- 已有会话：每次请求都必须携带场景；与会话所属场景不一致（含未绑定场景的旧会话）→ 409 `scenario_mismatch`。未知场景 → 404 `scenario_not_found`。
- 模型：新会话 `model ?? scenario.model ?? 全局默认`；继续已有会话时，显式 `model` 仍切换到该模型，**省略 `model` 时沿用会话当前模型**（修正了 ADR-007/008 中省略 model 会把会话切回全局默认的行为，避免场景会话被意外降级）。
- 请求头透传（ADR-009）与场景正交互不干扰（场景只限制工具绑定与权限，透传规则仍按 `mcp.json` 配置）。

### 3.4 Web 端

- `/settings/scenarios`（设置导航新增「场景」）：场景卡片列表（模型/MCP/技能/权限覆盖/规则预览）与表单（模型下拉、MCP 服务器多选或全部、技能白名单或全部、额外 allow/deny 文本、规则文本）。
- 侧栏「＋ 新会话」下方新增场景下拉（只列出各场景；2026-12-28 起移除「默认（无场景）」选项），选择持久化在浏览器 `localStorage`（`reprise-lab.scenario`）；新建会话（含首页「新建会话」按钮）必须携带所选 `scenarioId`。已删除的场景选择自动清空，需重新选择场景。必须有场景才能对话：草稿页未选择场景时禁用输入框并提示先选场景；未绑定场景的旧会话（`scenarioId: null`）只读并提示无法继续对话。
- 侧栏会话行显示所属场景名；聊天页标题旁显示 `session-scenario-badge`（场景 id）。

## 4. 验证记录

### 4.1 单元测试（83 项）

- protocol 13（+1）：ScenarioInput/Scenario 合法与非法（id 路径穿越、空名、非法 MCP 名、空 allow 项）、`CreateSessionInput.scenarioId`、chat/run 的 `scenario_id` 校验、OpenAiRunSchema `scenario_id`。
- runtime 61（+3）：`ScenarioStore` 创建/列表/读取/更新/删除/规范化/文件落盘/技能目录/重复与非法 id；`PermissionBroker` 场景覆盖与全局策略并集、按会话隔离、`forgetSession` 清理。
- web 9：未变。

### 4.2 e2e 冒烟（215/215，`node e2e/smoke.mjs`）

在 ADR-009 的 203 项基础上新增 12 项：

- `POST /api/scenarios` 创建 `crm` 场景并写入 `$AGENT_HOME/scenarios/crm/scenario.json`，字段完整、技能目录预建。
- 校验与错误：非法 id / 未知模型 / 重复 id 均 400，未知场景 GET/PUT/DELETE 均 404，列表与单个 GET 正常。
- `POST /api/sessions` 带 `scenarioId` 绑定场景并使用场景模型 `mockllm/mock-2`（显式 `model` 可覆盖为 mock-1）；未知场景 404；会话列表返回 `scenarioId`。
- 场景会话：发给模型的 `model` 为 `mock-2`、系统提示词包含场景规则、`tools` 仅含 `mcp__mock__echo_tool`（不含 `mcp__mcphttp__echo_tool`）。
- 权限覆盖：额外 allow 自动放行 `mcp__mock__*`（无权限请求、工具成功返回 `echo:hi-mcp`），额外 deny 直接阻止 `bash`（无权限请求、`Permission denied`）。
- 技能：场景白名单技能 `/skill:e2e-skill` 展开；场景专属目录 `scenarios/crm/skills/crm-only` 的 `/skill:crm-only` 展开；白名单外的 `/skill:eval-skill` slash 被拒（`INVALID_COMMAND`），普通 prompt 中也不展开。
- `PUT /api/scenarios/crm` 更新规则后，空闲绑定会话下一条消息的系统提示词变为新规则且不含旧规则；body id 不一致 400。
- OpenAI chat：`scenario_id` 选择场景模型、系统提示词、MCP 子集（仅 mcphttp 工具）；响应 `scenario_id` + `X-Scenario-Id`。
- OpenAI chat：已有场景会话续聊省略 `model` 保持 `mockllm/mock-2`；`X-Scenario-Id` 新建会话生效；未知场景 404 `scenario_not_found`；不匹配场景 409 `scenario_mismatch`。
- OpenAI runs：`scenario_id` / `X-Scenario-Id` 绑定 run（`scenario_id` 字段、模型 `mockllm/mock-2`、场景规则、默认 `deny_ask` 下场景 allow 自动放行 `mcp__mcphttp__echo_tool` 并输出 `echo:http-hi`）；未知/不匹配场景返回 404/409。
- `DELETE /api/scenarios/crm`：场景目录（含专属技能）删除、GET 404、新会话创建 404；原绑定会话 `scenarioId: null`，下一条消息不再带场景规则。
- SPA 回退：`/settings/scenarios` 返回 index.html。

### 4.3 演示服务实机验证（`node e2e/demo.mjs`）

- `GET /api/scenarios` 返回预置 `crm-demo`（`mockllm/mock-2`、`mcpServers: ["mcphttp"]`、技能白名单含 `demo-skill` 与场景专属 `crm-demo-skill`、权限允许 `mcp__mcphttp__*` 禁止 `bash`）。
- `POST /api/sessions {scenarioId:"crm-demo"}` 返回 `model: mockllm/mock-2`、`scenarioId: crm-demo`；`POST /v1/chat/completions {scenario_id:"crm-demo"}` 默认 `deny_ask` 下自动放行 `mcp__mcphttp__echo_tool`，返回 `MOCK-FINAL: tool said -> echo:http-hi`、`scenario_id` 与 `X-Scenario-Id`。
- 浏览器：`/settings/scenarios` 显示场景卡片与管理页；侧栏新会话下方出现场景下拉（默认 + CRM 演示场景），会话行显示「· CRM 演示场景」。

## 5. 未纳入 / 已知限制

- **记忆仍按工作区共享**：场景不隔离长期记忆（`$AGENT_HOME/memory/<workspaceId>`）；需要按场景隔离记忆时后续再加作用域维度。
- **场景规则只有单一文本字段**：不支持场景专属 `AGENTS.md`/多文件规则；规则追加顺序固定为「SDK 基础提示词 → 全局活跃提示词 → 场景规则」，不支持覆盖基础提示词。
- **场景技能目录为文件系统管理**：场景页只管理白名单与开关，不提供场景专属 SKILL.md 编辑器；Skills 页只读展示场景技能（`source=scenario` + `scenarioId/scenarioName`，`GET /api/skills/:name?scenarioId=` 查看内容，不提供编辑 / 启停 / 删除）；`/api/commands` 仍只列项目级 / 用户级可用技能（场景专属技能通过 `/skill:<name>` 命令或模型技能目录触发，运行时按场景校验）。
- **`mcpServers` 不做存在性校验**：引用尚未配置/已删除的服务器只会导致该场景没有对应工具；删除场景不影响 `mcp.json`。
- **模型仅作默认值**：修改场景 `model` 不会迁移既有会话；已有会话按显式 `model` 或续聊省略 `model` 保持当前模型。
- **评测与沙箱未接场景**：M5 评测沙箱不复制场景专属技能/规则；后续可让评测任务指定场景。
- **运行中会话的配置变更延迟生效**：场景更新/删除时运行中的会话在当前 run 结束后自动重建生效；压缩中的会话同样等待空闲。
- **未做场景级限流/配额/多租户鉴权**：场景是配置打包，不是隔离边界（仍共享同一进程、工作区与会话存储）。
