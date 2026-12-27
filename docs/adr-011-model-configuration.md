# ADR-011：模型配置管理（models.json CRUD、动态刷新与 Web 管理页）

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §5.1 / §6.8 / §7.2 / §8；[ADR-007](adr-007-openai-compatible-api.md)（`/v1/models`、模型解析）；[ADR-010](adr-010-scenarios.md)（场景默认模型）
- 数据：`packages/protocol/src/index.ts`、`packages/runtime/src/models/{store,format}.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/runtime.ts`、`packages/server/src/app.ts`、`packages/web/src/pages/ModelsPage.tsx`

## 背景

pi-coding-agent 原生用 `$AGENT_HOME/agent/models.json` 定义自定义 Provider 与聊天模型（也支持覆盖内置 Provider/模型），`ModelRuntime` 负责把 `models.json`、内置目录与 `auth.json`/环境变量组合成可用模型目录。此前只能手工编辑该文件并重启服务；`/api/config`、`/v1/models` 与会话可选项都来自启动时的一次性快照。需求是「添加配置模型，需要支持获取模型等操作」：提供模型与 Provider 的查询、新增、编辑、删除，并让修改立即生效。

## 决策

### 1. 以 SDK 原生 `models.json` 为唯一存储

- `ModelConfigStore`（`packages/runtime/src/models/store.ts`）读写 `$AGENT_HOME/agent/models.json`，不引入第二份存储。
- 保留未知顶层字段、`$schema`、Provider 块中的未知字段，以及 `type: "image" | "classifier"` 等非聊天模型条目；只管理聊天模型（`type` 缺省或为 `"chat"`）。
- 每次修改：读取原文（严格 JSON；含注释/非法 JSON 时拒绝写入并提示）→ 在副本上变更 → 写出临时文件 → 通过内核委派给 SDK（`ModelRuntime.create({ refreshOnCreate: false })` + `getError()`）做 schema 与 provider 组合校验（错误信息中的临时路径替换为真实 `models.json` 路径）→ 原子 rename 覆盖。校验失败不落盘。
- 运行时在 `models.json` 变更后若本地校验/刷新失败会回滚到变更前原文并重新刷新。

### 2. 内核动态刷新（`packages/runtime/src/kernel/sdk.ts`）

- 启动时用一次不含 `models.json` 的探针 runtime 记录内置 Provider 集合与内置模型 ref 集合（`provider/modelId`），用于区分「内置 / models.json 配置 / 覆盖内置」，不触网。
- `kernel.refreshModels()`：`ModelRuntime.refresh({ allowNetwork: false })` → 重算 `getAvailable()` → 更新 `kernel.models`（可用模型列表，供 `/api/config`、`/v1/models`、会话默认模型下拉使用）与 `kernel.defaultModel`（优先初始/配置默认模型，否则第一个可用模型）。
- `kernel.validateModelsJson(content)`：用临时文件 + `ModelRuntime.create({ refreshOnCreate: false })` 校验候选内容，返回错误文本或 `null`。
- 新增 `kernel.getModelRecords(refs)`（解析有效目录模型，含内置 + models.json）、`getProviderAuth(id)`（`getProviderAuthStatus`）、`isBuiltinProvider/isBuiltinModel/getBuiltinProviderIds`、`getModelRuntimeError()`。
- 已存在的在线会话持有旧模型对象，不强制重建；新会话、`setModel`、场景校验、评测隔离运行与 `/v1` 请求使用刷新后的目录。

### 3. 目录语义（`ModelCatalog`）

`GET /api/models` 的返回：

- `models: ModelDetail[]`：可用模型（Provider 凭据就绪，即 `getAvailable()`）+ models.json 中显式配置的聊天模型（即使缺少凭据也会列出）。字段：`provider/id/ref/name/api/baseUrl/reasoning/input/contextWindow/maxTokens/cost`、`available`（凭据就绪，可选择/被 `/v1/models` 列出）、`configured`（models.json 中存在聊天模型条目）、`builtin`（SDK 内置目录包含该模型）、`headers`（模型级请求头，敏感值脱敏）。
- `providers: ModelProviderInfo[]`：内置 Provider（SDK 内置目录，约 45 个）+ models.json 中出现的 Provider + 模型引用的 Provider。字段：`id/name/baseUrl/api/builtin/configured`、`apiKeySet/apiKeySource/apiKeyRef`、`headers`（脱敏）、`authConfigured/authSource`（来自 `getProviderAuthStatus`）、`modelCount`。排序：已配置 → 有模型/凭据 → 其余内置。
- `defaultModel`：当前生效默认模型（`settings.defaultModel ?? kernel.defaultModel`）。
- `error`：`models.json` 解析错误或 SDK 组合/可用性错误；正常为 `null`。

「可用（available）」与「已配置（configured）」分离：给无凭据的自定义 Provider 添加模型会保存成功，但显示 `available: false`，不进入 `/api/config.models` 与 `/v1/models`，直到通过 `apiKey`（字面量、`$ENV`/`${ENV}`、`!command`）或 `auth.json` 提供凭据。

### 4. REST API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/models` | 模型目录 → `ModelCatalog` |
| POST | `/api/models` | 新增聊天模型：`{ provider, id, name?, api?, baseUrl?, reasoning?, input?, contextWindow?, maxTokens?, cost?, headers?, providerConfig? }`。`providerConfig` 可同时写入/合并 Provider 配置（新 Provider 建议携带 `baseUrl` + `api`，`apiKey?`、`name?`、`headers?` 可选）。模型已存在（含内置）400 `INVALID_COMMAND`；非内置 Provider 缺 `baseUrl`/`api`（Provider 或模型级）400 `INVALID_COMMAND` |
| GET | `/api/models/:provider/:modelId` | 单个模型 → `ModelDetail`；未知 404 `NOT_FOUND`（含 `/` 的模型 ID 需 URL 编码为单段，如 `org%2Fmodel-a`） |
| PUT | `/api/models/:provider/:modelId` | 部分更新（`name/api/baseUrl/reasoning/input/contextWindow/maxTokens/cost/headers`，`null` 表示清除可清除字段）。对仅存在于内置目录的模型，首次更新会用有效字段生成完整覆盖条目并写入 `models.json`。未知 404 `NOT_FOUND` |
| DELETE | `/api/models/:provider/:modelId` | 删除 models.json 中的聊天模型条目；内置模型删除覆盖后回退内置目录；仅内置未配置的模型 400 `INVALID_COMMAND`；被场景 `model` 引用且删除后会消失的模型 400 `INVALID_COMMAND`；未知 404 `NOT_FOUND` |
| GET | `/api/model-providers` | Provider 列表（同目录 `providers`） |
| PUT | `/api/model-providers/:providerId` | 新建/更新 Provider：`{ name?, baseUrl?, api?, apiKey?, headers? }`。`apiKey` 省略 = 保持原值，`null`/`""` = 清除，字符串 = 写入；`headers` 省略 = 保持，`null` = 清除，对象 = 替换（脱敏占位值保留原密文）。自定义 Provider 必须最终具备 Provider 级或模型级 `baseUrl` + `api`；内置 Provider 可只写 `apiKey` 等覆盖项。清除全部字段会删除该 Provider 块（内置 Provider 回退默认） |
| DELETE | `/api/model-providers/:providerId` | 删除 models.json 中的 Provider 块（内置 Provider 回退默认）；其下将消失的模型若被场景引用则 400 `INVALID_COMMAND`；未配置 404 `NOT_FOUND` |

保存后立即：刷新内核目录 → 若当前默认模型不再可用（被删或失去凭据）则回退到 `kernel.defaultModel` 并写回 `config.json` → `/api/config`、`/v1/models`、`/v1/chat/completions`、`/v1/runs`、场景模型校验与新建立/切换模型立刻使用新目录。

### 5. 密钥与脱敏

- `apiKey` 永远不回传明文：仅返回 `apiKeySet`、`apiKeySource`（`literal | env | command`）与 `apiKeyRef`（仅 `$ENV`/`${ENV}`/`!command` 引用原文，字面量为 `null`）。Provider 编辑时留空保持原值，「清除」复选框发送 `null`。
- 模型级/Provider 级 `headers`：名称匹配 `authorization|api[-_]?key|token|secret|cookie|password|credential` 的敏感头，字面量值返回占位符 `••••`，`$ENV`/`!command` 引用保留原文；非敏感头原样返回。更新时客户端回传 `••••` 表示保留已存密文（`mergeMaskedHeaders`），不会用占位符覆盖真实密钥。
- 错误信息只含 schema 路径/组合错误，不含密钥值。

### 6. Web 管理页

- 新增 `/settings/models` → `ModelsPage`（原 `/settings`、`/settings/permissions` 仍为通用设置页），设置导航新增「模型」页签。
- 模型区：搜索、Provider 过滤、默认模型展示、模型卡片（可用/缺少凭据、models.json、内置/覆盖内置、默认徽标；api/baseUrl/上下文/费用/请求头摘要），操作：设为默认（`PUT /api/settings`）、编辑、删除（仅已配置条目）。新增/编辑表单支持 Provider 选择或新建 Provider（内联配置 name/baseUrl/api/apiKey）、模型 ID/名称/API/Base URL/上下文窗口/最大输出/费用/推理/图片输入/自定义请求头。
- Provider 区：活跃 Provider 卡片（内置/自定义、models.json、凭据状态与来源、baseUrl/api、API Key 来源、请求头键）+ 折叠的「其他内置 Provider」；Provider 编辑表单（名称/Base URL/API/API Key 留空保持或清除/请求头）；新增 Provider。
- 侧栏设置入口与 `SettingsPage` 的默认模型下拉继续使用 `/api/config.models`（可用模型），因此新增且带凭据的模型会立即出现。

### 7. 关键限制

- 只管理聊天模型（`type` 缺省/`"chat"`）；image/classifier 条目原样保留但不可通过 API 编辑。
- 不支持 OAuth 登录流程 / `auth.json` 管理；凭据来源仍为 `models.json` 的 `apiKey` 与 `auth.json`/环境变量（只读状态）。
- `models.json` 需为严格 JSON（无注释）；含注释的文件通过 API 修改会返回解析错误，需手工移除注释（SDK 读取本身兼容注释）。
- SDK 不在配置加载时校验未知 `api` 字符串（请求时才失败）；表单提供常见 API 候选列表。
- 内存级 `runtime` 正在运行的会话不会被强制切换模型；删除/改名的模型只影响后续解析。
- 默认模型的本地覆盖仅通过 `PUT /api/settings` 设置；模型删除、Provider 删除/更新（例如清除 `apiKey`）使当前默认模型不再可用时，会回退到 `kernel.defaultModel` 并尽力写回 `config.json`（若 `kernel.defaultModel` 仍指向同一模型则保持不变，例如没有任何可用模型时）。

## 验收

- 单元测试：`pnpm test` → protocol 14 / runtime 70 / web 9，共 93。新增 `packages/protocol/test/schemas.test.ts` 模型配置 schema 用例与 `packages/runtime/test/models.test.ts`（脱敏与占位合并、`ModelConfigStore` 新增/更新/删除/Provider/内置覆盖/非法 JSON/校验回滚、内核 `refreshModels`/内置识别/默认模型回退/内置覆盖回退）。
- 端到端：`node e2e/smoke.mjs` → 229/229（新增 ADR-011 段 14 项）：目录与脱敏、单模型查询、输入校验、创建自定义 Provider+模型（含 `/` 的 ID）、目录/`/api/config`/`/v1/models` 热生效、模型更新与占位密文保留、Provider 更新保留 apiKey、新增模型 chat 请求头与 apiKey 到达 mock 端点、清除 apiKey 后模型不可用再恢复、内置模型覆盖与回退、场景引用保护与默认模型回退、Provider 删除、已有 Provider 下新增模型经 `/v1/runs` 使用并删除；`/settings/models` SPA fallback。
- 实机与浏览器验证（`node e2e/demo.mjs`，:3000）：
  - 实机 API：`GET /api/models` 返回 `mockllm/mock-1`、`mockllm/mock-2` 与 45 个 Provider（`mockllm` 已配置、`authConfigured: true`、`apiKeySource: literal`、`modelCount: 2`），响应中不含 `mock-key` 明文；`POST /api/models` 用 `providerConfig` 创建 `livegw/org/live-model`，响应 `headers` 中 `X-Api-Key` 为 `••••` 且不含任何明文密钥，`/v1/models` 立即出现 `livegw/org/live-model`，`/v1/chat/completions` 指定该模型返回 `MOCK-REPLY` 且 `model` 为 `livegw/org/live-model`，`GET /api/models/livegw/org%2Flive-model` 可读取。
  - 浏览器 `/settings/models`：页面展示默认模型、模型卡片（可用/models.json/设为默认/编辑/删除）与 Provider 卡片（已隐藏的 API Key 来源、凭据就绪）。通过 UI 完成：在已有 Provider `mockllm` 下添加 `mockllm/mock-ui`（行出现且可用）→ 编辑改名为 `UI Model Edited`；在添加模型表单中选择「新建 Provider」创建 `ui-gw/m1`（Provider 卡片显示「已配置（字面量，已隐藏）」「凭据就绪（models_json_key）」，页面无明文泄漏）→ 编辑 Provider 改名为 `UI Gateway Renamed`（API Key 输入框占位「留空保持不变」，保存后仍为已配置）→ 点击「设为默认」（默认模型与徽标切换为 `ui-gw/m1`）→ 删除模型（行消失，默认模型自动回退 `mockllm/mock-1`）→ 删除 Provider（卡片消失）。
