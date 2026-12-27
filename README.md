# Reprise Lab（原名 pi-agent-web）

Web 优先的自研 Agent 控制台，内核采用 `@earendil-works/pi-coding-agent@1.12.0`（TypeScript / Node）。
当前已实现 **M5：评测与自进化** —— 在 M1–M4（流式对话、权限与策略、模型切换、上下文占用与 `/compact`、斜杠命令、重命名/归档、重连续传、回放 `/replay/:id`、分叉、导出、Skills、MCP、长期记忆、`/memory` 页）之上，新增：黄金任务集与确定性评分器（contains/not_contains/regex/tool_called/tool_not_called）、技能/提示词候选的沙箱隔离评测（独立会话与工作区、运行结束清理）、提案 → 同套件基线/候选对比评测 → 人工审批 → 写入生效目录（工作区 git 仓库内自动提交）、活跃提示词片段追加，以及 `/evals` 管理页与 REST `/api/evals/*`。

此外新增 **OpenAI 兼容 API（Hermes 风格）**：`GET /v1/models`、`GET /v1/models/:id`、`POST /v1/chat/completions`（非流式 JSON 或 SSE 流式）。OpenAI SDK / Open WebUI / LangChain / curl 可把 `base_url` 指向 `http://127.0.0.1:3000/v1`，`model` 用 `provider/modelId`（缺省用默认模型）；通过 `conversation_id` 字段或 `X-Conversation-Id` 头续聊（会话即普通 runtime 会话，在 Web 侧栏可见）；`permission_mode` 控制策略为 ask 的工具调用（`deny_ask` 默认自动拒绝 / `auto_allow` 自动单次允许 / `wait` 等人工确认）。详见 [docs/adr-007-openai-compatible-api.md](docs/adr-007-openai-compatible-api.md)。

并新增 **轻量异步 Runs API**：`POST /v1/runs` 受理后立即返回 `202` + `run_id`（与 chat completions 并存），`GET /v1/runs/:id` 轮询状态与输出，`GET /v1/runs/:id/events` 订阅 SSE 事件流（`run` / `message.delta` / `tool` / `done`，支持 `Last-Event-ID` / `?after=` 回放），`POST /v1/runs/:id/cancel` 取消运行中的任务，`GET /v1/runs` 列表过滤；run 记录持久化在 `$AGENT_HOME/api/runs/`。详见 [docs/adr-008-async-runs-api.md](docs/adr-008-async-runs-api.md)。

同时补上了 **MCP 请求头透传与配置热加载**：HTTP MCP 服务器可配置 `forwardHeaders` / `headersFromRequest` 白名单，把 `/v1/chat/completions` 与 `POST /v1/runs` 调用方的请求头（如租户/用户/业务 token）按身份隔离的连接池透传给业务 MCP，`AGENT_TOKEN` 永不转发且头不落盘；`mcp.json` 的 `url` / `headers` / `env` 支持字符串内 `${VAR}` 插值；`POST /api/mcp/reload`（或 MCP 页「重载配置」）热加载增删/变更的服务器。详见 [docs/adr-009-mcp-request-headers.md](docs/adr-009-mcp-request-headers.md)。

并新增 **场景配置（Scenario）**：按场景打包默认模型、可用 MCP 服务器子集、技能白名单（支持 `$AGENT_HOME/scenarios/<id>/skills/` 场景专属技能）、权限追加（allow/deny，deny 优先）与系统提示词规则；新建会话时绑定场景（持久化在会话 JSONL，分叉继承），`/v1/chat/completions` 与 `/v1/runs` 支持 `scenario_id` / `X-Scenario-Id`；Web 端 `/settings/scenarios` 管理场景，侧栏新会话下方可选择场景。详见 [docs/adr-010-scenarios.md](docs/adr-010-scenarios.md)。

并新增 **模型配置管理**：以 SDK 原生 `$AGENT_HOME/agent/models.json` 为存储，提供模型与 Provider 的查询 / 新增 / 编辑 / 删除 / 设为默认；每次保存都经 SDK 校验后原子写入并热刷新 `ModelRuntime`（无需重启），立即影响 `/api/config`、`/v1/models`、新会话、模型切换、场景校验与 `/v1/chat/completions`、`/v1/runs`；`apiKey` 与敏感请求头在 API 响应中脱敏（`apiKey` 永不回传明文，敏感头字面量显示为 `••••`，回传占位符保持原密文）。Web 端 `/settings/models` 提供模型与 Provider 管理页。详见 [docs/adr-011-model-configuration.md](docs/adr-011-model-configuration.md)。

并新增 **API Server 访问密钥管理**：可在 Web `/settings/api-server` 页面或 `GET/PUT /api/api-server` 查看认证状态、设置自定义密钥、生成随机密钥（`pi_` 开头）或关闭认证；密钥持久化在 `$AGENT_HOME/config.json` 的 `apiServerKey`，保存后立即对 `/api`、`/ws` 与 `/v1` 热生效（无需重启）；`AGENT_TOKEN` 环境变量优先于页面配置（此时页面只读）；`GET /api/api-server` 仅返回脱敏预览，完整密钥只在设置/生成的响应中出现一次。详见 [docs/adr-012-api-server-key.md](docs/adr-012-api-server-key.md)。

并新增 **场景 RSI 与 MCP 离线回放**：评测任务集可绑定场景（`scenarioId`），基线/候选/提案都在该场景的默认模型、技能白名单与场景技能目录、规则与场景提示词下评测；`POST /api/evals/suites/from-session`（或 `/evals` 页「从场景对话记录导入评测」）把绑定场景的对话会话转为评测任务，会话中录制的 `mcp__*` 工具调用及业务系统返回值写入任务 `mcpReplay`，评测时由桩工具离线回放（不连接真实 MCP）；场景任务集的提案晋升写入 `$AGENT_HOME/scenarios/<id>/skills/` 或 `prompts/`（有限白名单自动追加技能），不触碰全局目录。详见 [docs/adr-013-scenario-rsi.md](docs/adr-013-scenario-rsi.md)。

并新增 **magpie 风格设置中心与模型检测能力**：所有设置页共用左侧分组导航（通用 / 模型 / 能力 / 数据）+ 面包屑 + 「查找设置」搜索 + 卡片行式布局；`/settings` 新增外观偏好（主题跟随系统/浅色/深色、7 种强调色、100%–150% 字号，保存在浏览器 `localStorage`）。模型配置新增「检测」（验证 Provider 连通性与鉴权）、「获取模型」（从上游 `GET /models` 拉取模型列表并可一键添加）、「自动获取上下文」（按 Provider 元数据 → 模型目录 → 默认 `128000/16384` 自动填充上下文窗口、最大输出、推理、图片输入与费用），并支持先对未保存的 Provider 表单做检测。详见 [docs/adr-014-settings-and-model-probe.md](docs/adr-014-settings-and-model-probe.md)。

## 快速开始

```bash
# 1. 安装依赖并构建
pnpm install
pnpm build

# 2. 本地演示（本地 mock 模型 + 临时数据目录，不需要 API key）
node e2e/demo.mjs
# 打开 http://127.0.0.1:3000

# 3. 使用真实模型：把凭据放到 $AGENT_HOME/agent/auth.json 或环境变量，
#    或在 $AGENT_HOME/agent/models.json 配置兼容端点，然后：
AGENT_WORKSPACE=/path/to/your/project pnpm start
```

常用环境变量：`PORT`（3000）、`HOST`（127.0.0.1）、`AGENT_HOME`（`~/.pi-web`）、`AGENT_WORKSPACE`（默认启动目录）、`AGENT_TOKEN`（设置后 REST/WS/`/v1` 都需要令牌，优先于页面设置的 API Server 密钥）、`AGENT_DEFAULT_MODEL`（`provider/modelId`，优先于配置文件）、`AGENT_RING_SIZE`（EventHub 环形缓冲，默认 1000）、`AGENT_PERMISSION_TIMEOUT_MS`（权限超时，默认 300000）。`$AGENT_HOME/config.json` 保存 `{ "defaultModel": "...", "permissions": { "allow": [...], "deny": [...] }, "disabledSkills": [...], "apiServerKey": "..." }`，可在设置页修改（服务端读取并写回；`apiServerKey` 在 API Server 设置页管理）。

MCP 服务器配置：`$AGENT_HOME/agent/mcp.json`（全局）与 `$AGENT_WORKSPACE/.pi/mcp.json`（项目覆盖），使用 `mcpServers` 结构（`command/args/env/cwd` 或 `url/headers`，`enabled` 可启停）。`url`、`headers` 与 stdio `env` 的值支持字符串内 `${VAR}` 环境变量插值（如 `"Authorization": "Bearer ${CRM_TOKEN}"`，未设置会明确报错）。HTTP 服务器还支持请求头透传：

```json
{
  "mcpServers": {
    "crm": {
      "type": "http",
      "url": "https://crm.example.com/mcp",
      "headers": { "Authorization": "Bearer ${CRM_TOKEN}", "X-Tenant-Id": "default" },
      "forwardHeaders": ["X-Tenant-Id", "X-User-Id"],
      "headersFromRequest": { "X-Crm-Auth": "x-corp-token", "Authorization": "x-corp-token" }
    }
  }
}
```

`forwardHeaders` 同名透传入站请求头；`headersFromRequest` 把入站头映射为发出头名（`Authorization` 只能这样映射，`AGENT_TOKEN` 不会被转发）；转发头覆盖同名静态头；`/v1/chat/completions` 与 `POST /v1/runs` 生效（Web 会话无入站头，仅用静态头）。解析出转发头时按身份指纹使用独立 MCP 连接池（共享连接仍用于无转发头的请求）。修改 `mcp.json` 后调用 `POST /api/mcp/reload` 或在 MCP 页点「重载配置」即可热加载，无需重启。Skills 放在 `$AGENT_HOME/agent/skills/` 或 `$AGENT_WORKSPACE/.pi/skills/`（`<name>/SKILL.md`）。

OpenAI 兼容 API 示例：

```bash
# 模型列表
curl -s http://127.0.0.1:3000/v1/models

# 对话（新建会话；响应里的 conversation_id 用于续聊）
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"mockllm/mock-1","messages":[{"role":"user","content":"你好"}]}'

# 续聊
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"conversation_id":"<id>","messages":[{"role":"user","content":"继续"}]}'

# SSE 流式
curl -N http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"你好"}]}'

# 异步 run：提交后立即返回 202（响应里是 run 对象，id 形如 run_xxxx）
curl -s http://127.0.0.1:3000/v1/runs \
  -H "Content-Type: application/json" \
  -d '{"input":"帮我看一下 README","permission_mode":"auto_allow"}'

# 轮询状态与最终输出
curl -s http://127.0.0.1:3000/v1/runs/<run_id>

# 订阅事件流（从头回放并跟随；断线重连用 -H "Last-Event-ID: <seq>" 或 ?after=<seq>）
curl -N http://127.0.0.1:3000/v1/runs/<run_id>/events

# 取消运行中的 run
curl -s -X POST http://127.0.0.1:3000/v1/runs/<run_id>/cancel

# 续聊：带上 run 的 conversation_id（与 chat/completions 共用同一会话空间）
curl -s http://127.0.0.1:3000/v1/runs \
  -H "Content-Type: application/json" \
  -d '{"conversation_id":"<conversation_id>","input":"继续"}'
```

设置 `AGENT_TOKEN` 后，`/v1` 与 `/api`、`/ws` 一样要求 `Authorization: Bearer <token>`（OpenAI SDK 的 `api_key` 填该 token 即可）。也可以不设环境变量，在 Web 的「设置 → API Server」（`/settings/api-server`）或通过接口管理访问密钥（写入 `config.json` 的 `apiServerKey`，立即热生效；`AGENT_TOKEN` 设置时优先且页面只读）：

```bash
# 查看 API Server 认证状态与脱敏预览
curl -s http://127.0.0.1:3000/api/api-server

# 设置自定义访问密钥（8–256 个字符，不含空白；或 {"action":"generate"} 生成 pi_ 随机密钥；{"action":"disable"} 关闭认证）
curl -s -X PUT http://127.0.0.1:3000/api/api-server \
  -H "Content-Type: application/json" -d '{"action":"set","key":"my-api-server-key"}'

# 启用后，/v1 与 /api、/ws 都需要该密钥
curl -s http://127.0.0.1:3000/v1/models -H "Authorization: Bearer my-api-server-key"
```

`GET /api/api-server` 只返回认证状态、来源（`env` / `config`）与脱敏预览（如 `my-a••••-key`），完整密钥只在 `PUT` 设置/生成的响应中出现一次；`generate` 轮换后旧密钥立即失效。

场景示例（场景存于 `$AGENT_HOME/scenarios/<id>/scenario.json`，专属技能放 `scenarios/<id>/skills/`，提示词片段放 `scenarios/<id>/prompts/`）：

```bash
# 创建场景：mock-2 + 只用 mcphttp + 技能白名单 + 权限追加 + 场景规则
curl -s http://127.0.0.1:3000/api/scenarios -H "Content-Type: application/json" -d '{
  "id":"crm","name":"CRM 助手","model":"mockllm/mock-2","mcpServers":["mcphttp"],
  "skills":["crm-only"],"permissions":{"allow":["mcp__mcphttp__*"],"deny":["bash"]},
  "systemPrompt":"只回答 CRM 相关问题"
}'

# Web/自定义调用：创建绑定场景的会话
curl -s http://127.0.0.1:3000/api/sessions -H "Content-Type: application/json" -d '{"scenarioId":"crm"}'

# OpenAI API：新会话指定场景（或请求头 X-Scenario-Id: crm）
curl -s http://127.0.0.1:3000/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"scenario_id":"crm","messages":[{"role":"user","content":"你好"}]}'

# 异步 run 指定场景
curl -s http://127.0.0.1:3000/v1/runs -H "Content-Type: application/json" \
  -d '{"scenario_id":"crm","input":"查一下今天的跟进任务"}'
```

模型配置示例（存储为 `$AGENT_HOME/agent/models.json`，也可在 Web `/settings/models` 页面操作；未设凭据的 Provider 下模型会标记 `available: false`，不进入 `/v1/models` 与会话可选项）：

```bash
# 查看模型目录（模型详情 + Provider 状态/脱敏信息 + 默认模型）
curl -s http://127.0.0.1:3000/api/models

# 新增聊天模型（同时创建/更新自定义 Provider 配置）
curl -s http://127.0.0.1:3000/api/models -H "Content-Type: application/json" -d '{
  "provider":"my-gateway","id":"org/model-a","name":"My Model",
  "contextWindow":128000,"maxTokens":8192,"reasoning":true,"input":["text"],
  "providerConfig":{"name":"My Gateway","baseUrl":"https://api.example.com/v1","api":"openai-completions","apiKey":"$GATEWAY_KEY"}
}'

# 更新模型（部分字段；含 / 的模型 ID 在路径中 URL 编码为单段）
curl -s -X PUT "http://127.0.0.1:3000/api/models/my-gateway/org%2Fmodel-a" \
  -H "Content-Type: application/json" -d '{"name":"My Model v2","contextWindow":64000}'

# 更新 Provider（apiKey 省略=保持，null=清除；敏感请求头传 •••• 表示保持原密文）
curl -s -X PUT http://127.0.0.1:3000/api/model-providers/my-gateway \
  -H "Content-Type: application/json" -d '{"headers":{"X-Tenant":"acme"}}'

# 删除模型 / Provider 配置（被场景引用的模型会被拒绝）
curl -s -X DELETE "http://127.0.0.1:3000/api/models/my-gateway/org%2Fmodel-a"
curl -s -X DELETE http://127.0.0.1:3000/api/model-providers/my-gateway
```

记忆存储：Markdown 文件位于 `$AGENT_HOME/memory/<workspaceId>/<id>.md`（事实来源，frontmatter 元数据 + 正文），检索索引在 `$AGENT_HOME/index.sqlite`（可从 Markdown 重建）；按 `AGENT_WORKSPACE` 派生的 `workspaceId` 隔离，共享同一 `AGENT_HOME` 的不同项目互不可见。默认权限策略允许 `memory_read / memory_search / memory_write`，可在设置页调整。

评测与自进化：任务集/运行/提案存于 `$AGENT_HOME/evals/{suites,runs,proposals}/`，评测沙箱在 `$AGENT_HOME/evals/sandbox/<runId>/` 下创建并在运行结束后删除。技能候选晋升写入 `$AGENT_WORKSPACE/.pi/skills/<name>/SKILL.md`（工作区为 git 仓库时自动 `git add` + `git commit`），提示词候选晋升写入 `$AGENT_HOME/agent/prompts/<name>.md` 并对所有会话追加到系统提示词。只有评测门禁通过（候选套件通过且分数不低于同套件基线）的提案才能被批准晋升。

场景 RSI 与离线回放：任务集带 `scenarioId` 时在场景上下文（场景模型、技能白名单与 `scenarios/<id>/skills/`、规则与 `scenarios/<id>/prompts/*.md`）中评测；绑定场景的会话可一键导入为任务集，录制的 MCP 返回值保存在任务的 `mcpReplay` 中由桩工具离线回放；场景任务集的提案晋升写入 `$AGENT_HOME/scenarios/<id>/skills/` 或 `prompts/`（无 git 提交，有限白名单自动追加技能）。

```bash
# 从绑定场景的会话导入评测（录制到的 MCP 返回值写入 mcpReplay，离线回放不访问真实业务系统）
curl -s http://127.0.0.1:3000/api/evals/suites/from-session -H "Content-Type: application/json" -d '{
  "sessionId":"<绑定了场景的会话 id>","suiteId":"crm-rsi","name":"CRM 记录回放",
  "checks":[{"type":"contains","value":"已发货"}]
}'

# 在场景上下文中运行（绑定场景的任务集自动带上 scenarioId）
curl -s http://127.0.0.1:3000/api/evals/runs -H "Content-Type: application/json" -d '{"suiteId":"crm-rsi"}'
```

## 命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 构建 protocol/runtime/server 后并行启动服务端（:3000，`tsx watch`）与 Vite（:5173，代理 `/api`、`/ws`） |
| `pnpm build && pnpm start` | 全量构建后单进程启动；同一进程托管 `packages/web/dist` |
| `pnpm test` | 单元测试（protocol 17 / runtime 90 / web 9，共 116） |
| `pnpm e2e` | 端到端冒烟（260 项，自带离线 mock LLM、mock MCP stdio 与 HTTP 服务器） |
| `node e2e/demo.mjs` | 浏览器演示用服务（mock LLM + 临时 `AGENT_HOME`/`AGENT_WORKSPACE`，默认 :3000） |
| `pnpm spike` | M0 接缝验证回归（升级 SDK 后重跑） |

## 目录结构

```
packages/
  protocol/   @reprise-lab/protocol — zod schema + 类型（命令、事件、DTO、WS 帧）
  runtime/    @reprise-lab/runtime  — AgentService：kernel 适配（仅 src/kernel/sdk.ts 导入 pi SDK 与 pi-mcp）、
                                 EventHub、PermissionBroker、SidecarWriter、斜杠命令与设置持久化、fork/导出、Skills、MCP 管理、
                                 memory/（MemoryStore：Markdown + node:sqlite 索引，工作区 + 场景作用域，会话反思规则）、
                                 evals/（EvalStore + 评分器 + EvalCenter：任务集、隔离运行、提案门禁与晋升；场景绑定评测、离线 MCP 回放 McpReplaySession 与 from-session 导入）、
                                 mcp/（请求头透传/环境变量插值/头指纹等工具函数与请求上下文）、
                                 models/（ModelConfigStore：models.json 读写/校验/回滚 + API Key/请求头脱敏与占位合并；probe.ts：Provider 检测/获取模型/元数据解析）、
                                 scenarios/（ScenarioStore：场景定义、场景专属技能目录与场景提示词目录）
  server/     @reprise-lab/server   — Fastify：REST + WS(/ws) + OpenAI 兼容 /v1（src/openai.ts）+ 异步 runs（src/openai-runs.ts）+ 静态托管 + 访问密钥鉴权（AGENT_TOKEN / config.json apiServerKey）
  web/        @reprise-lab/web      — Vite + React 19 + Zustand + Tailwind v4 + react-markdown/Shiki
e2e/          mock-llm.mjs / mock-mcp-server.mjs / mock-mcp-http.mjs / smoke.mjs / demo.mjs
spikes/m0/    M0 接缝验证（mock 模型 / mock MCP / 内联扩展 / 48 项检查）
docs/         设计文档与 ADR
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/design.md](docs/design.md) | 设计文档 v0.19：需求清单、关键决策、总体架构、协议与接口（含 §6.6 OpenAI 兼容 `/v1`、异步 `/v1/runs` 与 MCP 请求头透传；§6.7 场景配置；§6.8 模型配置管理；§6.9 API Server 访问密钥管理；§6.10 场景 RSI 与离线 MCP 回放；§6.11 模型检测/获取模型/上下文默认值；§9.5 记忆召回增强与场景级记忆作用域）、前后端设计、存储、里程碑、已确认决策 |
| [docs/adr-001-seams.md](docs/adr-001-seams.md) | ADR-001：M0 接缝验证结论（SDK 1.12.0 实测，48/48） |
| [docs/adr-002-m1-implementation-notes.md](docs/adr-002-m1-implementation-notes.md) | ADR-002：M1 实现说明、与设计的差异、验收记录（单元 29 + e2e 41 + 浏览器实测） |
| [docs/adr-003-m2-implementation-notes.md](docs/adr-003-m2-implementation-notes.md) | ADR-003：M2 实现说明、口径澄清（`allow_session`、上下文占用字段、设置路由）、验收记录（单元 37 + e2e 81 + 浏览器实测） |
| [docs/adr-004-m3-implementation-notes.md](docs/adr-004-m3-implementation-notes.md) | ADR-004：M3 实现说明（回放/分叉/导出/Skills/MCP 管理）、差异与限制、验收记录（单元 41 + e2e 111 + 浏览器实测） |
| [docs/adr-005-m4-implementation-notes.md](docs/adr-005-m4-implementation-notes.md) | ADR-005：M4 实现说明（MemoryStore、记忆工具、context 注入、反思、`/memory`、REST）、差异与限制、验收记录（单元 55 + e2e 138 + 浏览器实测） |
| [docs/adr-006-m5-implementation-notes.md](docs/adr-006-m5-implementation-notes.md) | ADR-006：M5 实现说明（黄金任务集与评分器、隔离评测、提案门禁与 git 晋升、活跃提示词、`/evals`、REST）、差异与限制、验收记录（单元 67 + e2e 165 + 浏览器实测） |
| [docs/adr-007-openai-compatible-api.md](docs/adr-007-openai-compatible-api.md) | ADR-007：OpenAI 兼容 API（Hermes 风格 `/v1/models`、`/v1/chat/completions`、SSE、`conversation_id` 多轮、`permission_mode`、鉴权与错误体）、限制与验收记录（单元 68 + e2e 180 + 实机 curl） |
| [docs/adr-008-async-runs-api.md](docs/adr-008-async-runs-api.md) | ADR-008：轻量异步 Runs API（`POST /v1/runs`、`GET /v1/runs[/:id]`、`/events` SSE 事件流与回放、`/cancel`、`permission_mode`、持久化与重启清理）、限制与验收记录（单元 69 + e2e 193 + 实机验证） |
| [docs/adr-009-mcp-request-headers.md](docs/adr-009-mcp-request-headers.md) | ADR-009：MCP 请求头透传（`forwardHeaders` / `headersFromRequest`、请求上下文、按身份连接池、`prepareForRequest` 预热）、`${VAR}` 内联插值、`POST /api/mcp/reload` 热加载、限制与验收记录（单元 79 + e2e 203 + 实机验证） |
| [docs/adr-010-scenarios.md](docs/adr-010-scenarios.md) | ADR-010：场景配置（Scenario 存储与 CRUD、模型/MCP 子集/技能白名单与专属目录/权限覆盖/规则文本、会话绑定与 JSONL 持久化、`/v1` 场景选择、Web 管理页与选择器）、限制与验收记录（单元 83 + e2e 215 + 实机与浏览器验证） |
| [docs/adr-011-model-configuration.md](docs/adr-011-model-configuration.md) | ADR-011：模型配置管理（models.json 存储与校验/回滚、内核 `refreshModels` 热刷新与内置识别、目录/Provider 接口、密钥与请求头脱敏及占位合并、默认模型回退与场景引用保护、`/settings/models` 管理页）、限制与验收记录（单元 93 + e2e 229 + 实机与浏览器验证） |
| [docs/adr-012-api-server-key.md](docs/adr-012-api-server-key.md) | ADR-012：API Server 访问密钥管理（`config.json` 的 `apiServerKey` 与 `AGENT_TOKEN` 优先级、`GET/PUT /api/api-server` 设置/生成/关闭、热生效常量时间鉴权与脱敏预览、`/settings/api-server` 管理页与浏览器令牌/WS 同步）、限制与验收记录（单元 95 + e2e 237 + 实机与浏览器验证） |
| [docs/adr-013-scenario-rsi.md](docs/adr-013-scenario-rsi.md) | ADR-013：场景 RSI 与 MCP 离线回放（任务集绑定场景与场景上下文评测、`mcpReplay` 离线回放桩工具、`POST /api/evals/suites/from-session` 从场景会话导入、场景提示词目录与场景目录晋升、`/evals` 场景筛选/导入/徽标）、限制与验收记录（单元 105 + e2e 248 + 实机与浏览器验证） |
| [docs/adr-014-settings-and-model-probe.md](docs/adr-014-settings-and-model-probe.md) | ADR-014：设置中心（magpie 风格）与模型检测 / 获取模型 / 上下文默认值（共享 `SettingsLayout` 分组导航与卡片行式布局、主题/强调色/字号外观偏好、`POST /api/models/probe` 与 `/api/models/defaults`、OpenAI/Anthropic/Google 模型列表探测与元数据归一化、`/settings/models` 检测/获取模型/自动填充）、限制与验收记录（单元 112 + e2e 251 + 实机与浏览器验证） |
| [docs/adr-015-memory-recall-profile.md](docs/adr-015-memory-recall-profile.md) | ADR-015：记忆召回增强（身份 / 偏好问句查询扩展 `expandRecallTokens`、核心画像记忆 `coreMemories` 与 `MEMORY-INJECT:` 合并注入、去重与条数上限、不影响普通查询）、限制与验收记录（单元 114 + e2e 252 + 真实记忆复验） |
| [docs/adr-016-scenario-memory.md](docs/adr-016-scenario-memory.md) | ADR-016：场景级记忆（`MemoryRecord.scenarioId` 全局 / 场景专属、Markdown + SQLite `scenario_id` 迁移、场景会话可见自身场景 + 全局、工具/召回/核心画像/反思按会话作用域、`GET/POST/PATCH /api/memory` 场景筛选与归属、`/memory` 场景筛选与作用域徽标）、限制与验收记录（单元 116 + e2e 260 + 真实数据副本迁移复验） |

## 当前状态

- ✅ M0 接缝验证
- ✅ M1 Web 对话 MVP + 最小权限确认
- ✅ M2 日常可用（本会话允许 / 策略设置 / 模型切换 / 上下文占用与 `/compact` / 斜杠命令面板 / 重命名归档 / 重连续传 / 错误重试）
- ✅ M3 回放与控制面 v1（只读回放 `/replay/:id` / 从条目分叉 / 导出 JSONL·Markdown / Skills 页与 `/skill:<name>` / MCP 状态·工具·启停·重连）
- ✅ M4 记忆 v1（记忆工具 write/search/read / Markdown + SQLite 索引 / 自动召回注入 / 会话反思 / `/memory` 页）
- ✅ M5 评测与自进化（黄金任务集与评分器 / 技能·提示词候选隔离评测 / 提案 → 评测门禁 → 人工审批 → 生效目录与 git 晋升 / 活跃提示词 / `/evals` 页）
- ✅ OpenAI 兼容 API（`/v1/models`、`/v1/chat/completions` 非流式 + SSE、`conversation_id` 多轮、`permission_mode`、Bearer 鉴权）
- ✅ 轻量异步 Runs API（`POST /v1/runs` 立即返回 run id、`GET /v1/runs/:id` 轮询、`/events` SSE 事件流与 `Last-Event-ID` 回放、`/cancel` 取消、列表过滤、`$AGENT_HOME/api/runs/` 持久化）
- ✅ MCP 请求头透传与热加载（`forwardHeaders` / `headersFromRequest`、按身份连接池与请求头预热、`${VAR}` 内联插值、`POST /api/mcp/reload`、MCP 页「重载配置」）
- ✅ 场景配置（Scenario：默认模型 / MCP 子集 / 技能白名单与场景专属技能 / 权限追加覆盖 / 规则文本；会话绑定持久化；`/v1` `scenario_id` 与 `X-Scenario-Id`；`/settings/scenarios` 管理页与侧栏场景选择器）
- ✅ 模型配置管理（`/api/models` 目录与模型 CRUD、`/api/model-providers` Provider 配置、`models.json` 经 SDK 校验与原子写入、`ModelRuntime` 热刷新、API Key/敏感请求头脱敏、默认模型回退、场景引用保护、`/settings/models` 管理页）
- ✅ API Server 访问密钥管理（`config.json` 的 `apiServerKey`、`AGENT_TOKEN` 优先、`GET/PUT /api/api-server` 设置/生成/关闭密钥、脱敏预览、`/api`/`/ws`/`/v1` 热生效常量时间鉴权、`/settings/api-server` 管理页与浏览器令牌/WS 同步）
- ✅ 场景 RSI 与 MCP 离线回放（任务集绑定场景并在场景模型/技能白名单与场景技能目录/规则与场景提示词下评测；`POST /api/evals/suites/from-session` 从场景会话导入任务与 `mcpReplay` 夹具；隔离沙箱桩工具离线回放录制的 MCP 返回值；场景任务集提案晋升到 `scenarios/<id>/skills/` 或 `prompts/`；`/evals` 场景筛选、导入表单与场景徽标）
- ✅ 设置中心与模型检测（magpie 风格设置布局：面包屑 + 查找设置 + 左侧分组导航 + 卡片行式设置项；主题/强调色/字号外观偏好；模型 Provider 检测、获取模型列表、自动获取模型上下文默认值（Provider 元数据 → 模型目录 → 默认 128000/16384），支持未保存 Provider 表单检测）
- ✅ 记忆召回增强（「你是谁」等身份/偏好问句的查询扩展；角色/身份/偏好类核心画像记忆常驻 `MEMORY-INJECT:` 注入并按 workspace 隔离，词面召回与核心画像合并且去重、最多 4 条）
- ✅ 场景级记忆（全局记忆 + 场景专属记忆；场景会话只读写自身场景与全局、场景间互不可见；`memory_write`/反思按会话场景落入对应作用域，搜索/读取/自动召回/核心画像按会话作用域过滤；`/memory` 支持场景筛选、作用域徽标与归属编辑）
- ⏭ M5+：轨迹挖掘自动生成提案、LLM 评审等演进项（R-12 后续）
