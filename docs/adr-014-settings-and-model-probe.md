# ADR-014：设置中心（magpie 风格）与模型检测 / 获取模型 / 上下文默认值

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §5.1 / §6.2 / §6.8 / §6.11 / §7.2 / §7.6 / §8 / §9.8；[ADR-011](adr-011-model-configuration.md)（模型配置管理）
- 数据：`packages/protocol/src/index.ts`、`packages/runtime/src/models/probe.ts`（新）、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/runtime.ts`、`packages/runtime/src/types.ts`、`packages/runtime/src/index.ts`、`packages/server/src/app.ts`、`packages/web/src/uiPrefs.ts`（新）、`packages/web/src/styles.css`、`packages/web/src/main.tsx`、`packages/web/src/App.tsx`、`packages/web/src/api.ts`、`packages/web/src/components/SettingsLayout.tsx`（新）、`packages/web/src/components/SettingsUi.tsx`（新）、`packages/web/src/components/SettingsNav.tsx`（删除）、`packages/web/src/pages/SettingsPage.tsx`、`packages/web/src/pages/ModelsPage.tsx`、`packages/web/src/pages/SkillsPage.tsx`、`packages/web/src/pages/McpPage.tsx`、`packages/web/src/pages/ScenariosPage.tsx`、`packages/web/src/pages/ApiServerPage.tsx`、`packages/web/src/i18n/zh.ts`、`e2e/mock-llm.mjs`、`e2e/smoke.mjs`

## 背景

- 设置页此前是「顶部一行横向胶囊 Tab + 纵向散卡片」的朴素布局，没有统一的设置中心框架，也没有任何界面外观偏好（主题、强调色、字号）。
- 模型配置（ADR-011）虽然可以手工填写 Provider（baseUrl / api / apiKey / headers）与模型的上下文窗口、最大输出、费用等，但缺少：
  1. **检测**：保存前/后验证 Base URL 与 API Key 是否连通、鉴权是否通过；
  2. **获取模型**：从 Provider 的模型列表接口拉取可用模型 ID，而不是手输；
  3. **默认获取模型上下文**：新增/编辑模型时自动带出上下文窗口、最大输出、推理能力、图片输入、费用等元数据，避免用户凭记忆填写 `128000` / `16384`。

## 决策

### 1. 设置中心布局（参考 magpie）

- 新增共享组件 `SettingsLayout`（替换原 `SettingsNav` 横向 Tab），所有设置页（常规、模型配置、场景、Skills、MCP、API Server）统一使用：
  - 顶栏：侧栏折叠按钮、面包屑 `设置 / <当前页>`、右上角「查找设置」搜索框（下拉匹配设置项并跳转）、页面操作区（各页刷新/新建按钮）、「返回」链接；
  - 左侧分组导航（`settings-nav`）：**通用**（常规）· **模型**（模型配置）· **能力**（场景 / Skills / MCP / API Server）· **数据**（记忆 / 评测与自进化）；当前项高亮（`aria-current="page"`）；
  - 右侧滚动区：居中的卡片列；新增 `SettingsCard` / `SettingsRow` / `Segmented` 原语（圆角卡片、标题+说明、左右行式标签/控件、分段选择器）。
- `/settings` 常规页重组为四张卡片：**外观**（主题 / 强调色 / 文字大小 / 语言）、**默认模型**、**权限策略**、**运行信息**；保留既有 `data-testid`（`settings-page`、`settings-default-model`、`settings-allow`、`settings-deny`、`settings-save`、`settings-saved`、`settings-error` 等）。

### 2. 外观偏好（浏览器本地）

- `packages/web/src/uiPrefs.ts`：`UiPrefs { theme: "system" | "light" | "dark"; accent: presetId; fontSize: "100" | "110" | "115" | "120" | "125" | "150" }`，默认 `system / blue / 100`，持久化在 `localStorage` 键 `reprise-lab.uiPrefs`（仅当前浏览器，不写服务端）。
- 应用方式：`applyUiPrefs` 在 `<html>` 上设置 `data-theme`（`system` 时移除该属性）、内联 CSS 变量 `--accent`（深色主题使用预设的深色变体）、`--accent-soft`（`color-mix(in srgb, accent 18%, transparent)`）、`--user-bubble`，以及 `html { font-size: <percent>% }`；`styles.css` 将 `body` 字号改为 `0.875rem`（Tailwind 的 rem 字号随之缩放），并同时支持 `:root[data-theme="dark"]` 与 `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }`；`main.tsx` 在渲染前应用，`App.tsx` 监听系统配色变化并在「跟随系统」时重算强调色。
- 强调色预设（7 个）：靛蓝、蓝色、青绿、绿色、橙色、粉色、紫色（亮/暗各一档）；不做自定义取色器、背景图片、字体选择、色盲模式等。

### 3. 协议与接口（只读，不写 `models.json`）

- `ModelProbeInputSchema`：`{ provider?, baseUrl?, api?, apiKey?, headers?, timeoutMs? }`。`provider` 指向已保存的 Provider（复用 `models.json` 中的 raw 配置）；其他字段为表单覆盖值；`apiKey` 支持字面量、`$ENV`/`${ENV}`、`!command`；`headers` 中的掩码占位 `••••` 表示沿用已保存的密文；`timeoutMs` 500–30000。
- `DiscoveredModelSchema`：`{ id, name?, contextWindow, maxTokens, contextSource: "provider" | "catalog" | "default", reasoning?, input?, cost? }`；`ModelProbeResultSchema`：`{ ok, endpoint, status: number | null, latencyMs, message, models[] }`（上游/网络失败也返回 200 + `ok: false`，错误信息包含 HTTP 状态与上游错误摘要，不包含密钥）。
- `ModelDefaultsInputSchema`：`{ provider, id }`；`ModelDefaultsSchema`：`{ provider, id, name?, contextWindow, maxTokens, source: "catalog" | "default", reasoning?, input?, cost? }`。
- `AgentService` 新增：
  ```ts
  probeModelProvider(input: ModelProbeInput): Promise<ModelProbeResult>;
  resolveModelDefaults(input: ModelDefaultsInput): Promise<ModelDefaults>;
  ```
- REST：
  - `POST /api/models/probe` → `ModelProbeResult`（参数校验失败 400 `INVALID_COMMAND`；缺少 `baseUrl`/`api` 无法探测 400 `INVALID_COMMAND`）；
  - `POST /api/models/defaults` → `ModelDefaults`。
- Kernel 新增 `getProviderEndpointDefaults(providerId)`（SDK 内置 Provider 的默认 `baseUrl`/`api`）与 `resolveProviderAuth(providerId)`（`ModelRuntime.getAuth` 解析 models.json / 环境变量 / 存储凭据得到的 `apiKey`、`headers`、`baseUrl`）。

### 4. 探测实现（`runtime/src/models/probe.ts`）

- **值解析** `resolveConfigValue`：镜像 SDK 的 `resolve-config-value` 语义——`!command`（10s 超时取 stdout）、`$NAME`/`${NAME}` 环境变量插值、`$$`/`$!` 转义；无法解析返回 `undefined`（运行时据此给出「环境变量未设置 / 命令执行失败」提示）。
- **端点推导** `probeEndpointFor(baseUrl, api)`：
  - `openai-completions` / `openai-responses` / `mistral-conversations` 及其他：`GET ${baseUrl}/models`，`Authorization: Bearer <key>`；
  - `anthropic-messages`：`GET ${baseUrl}/models`（`baseUrl` 不以 `/v1` 结尾时补 `/v1`），`x-api-key` + `anthropic-version: 2023-06-01`；
  - `google-generative-ai`：`GET ${baseUrl}/models`，`x-goog-api-key`；
  - `google-vertex` / `bedrock-converse-stream` / `azure-openai-responses` / `openai-codex-responses`：返回 `ok: false`「当前 API 协议暂不支持自动检测与获取模型」。
- **凭据与请求头优先级**（`Runtime.probeModelProvider`）：`baseUrl`/`api`：表单覆盖 → models.json raw → SDK auth `baseUrl` → SDK Provider 默认值；`apiKey`：表单覆盖 → models.json raw（解析引用）→ SDK auth；`headers`：SDK auth headers ← models.json raw headers ← 表单 headers（`••••` 保留 raw 值），逐项解析引用后合并。
- **网络请求**：`GET`，默认 10s 超时（`AbortSignal.timeout`），非 2xx 提取 `error.message`/`message` 形成 `HTTP <status>：<detail>`，网络错误形成 `连接失败：…`/`请求超时（N ms）`；成功解析 `data[]` / `models[]`（Google）并去重。
- **元数据解析**（`parseModelsResponse`）：
  - 上下文窗口：`context_length` / `context_window` / `max_context_length` / `max_input_tokens` / `input_token_limit` / `inputTokenLimit` / `max_model_len` / `limits.*` / `top_provider.*` 等；
  - 最大输出：`max_completion_tokens` / `max_output_tokens` / `max_tokens` / `output_token_limit` / `outputTokenLimit` / `limits.max_output_tokens` / `top_provider.max_completion_tokens` 等；
  - 推理：布尔 `reasoning` / `capabilities.reasoning` / `supported_parameters` 含 `reason`;
  - 图片输入：`architecture.input_modalities` / `input_modalities` / `modalities.input` / `supported_input_modalities` / `capabilities.input`；
  - 费用：OpenRouter 风格 `pricing.prompt/completion/input_cache_read/input_cache_write`（每 token 美元字符串 × 10^6）或显式每百万 tokens 的 `cost` 对象；
  - 名称：`display_name` / `displayName` / 与 id 不同的 `name`。
- **上下文来源枚举**：上游元数据优先（`contextSource: "provider"`）；缺失时查 SDK 模型目录/已配置模型（`kernel.getModelRecords`，`contextSource: "catalog"`）；再缺省用 `128000` / `16384`（`"default"`）。`resolveModelDefaults` 只做本地目录查找（不触网），查不到返回 `source: "default"` 与 `128000` / `16384`。

### 5. Web 模型配置页（`/settings/models`）

- Provider 卡片新增「检测」「获取模型」按钮：
  - 检测：`POST /api/models/probe { provider }`，卡片内显示结果摘要（连接成功/失败、消息、耗时 ms、HTTP 状态、发现模型数、请求地址）；
  - 获取模型：同一接口，在页面顶部展开「获取到的模型 · <provider>」面板（搜索、模型 ID/名称、上下文/最大输出徽标、来源徽标、添加/关闭）；点「添加」打开已预填 Provider、模型 ID、名称、上下文窗口、最大输出、推理、图片输入、费用的模型表单，并显示上下文来源提示。
- Provider 表单（新建/编辑）新增「检测」按钮：使用表单当前值（可附已保存 Provider 的密钥/掩码请求头）调用 probe，内联展示结果，无需先保存。
- 模型表单（创建、已有 Provider）：
  - 「获取模型列表」按钮 → `probeModels({ provider })`，以下拉框列出上游模型（`id · 上下文 · 最大输出`）；选择后自动填充模型 ID、名称、上下文、最大输出、推理、图片输入与费用，并显示「自动填充来源」；
  - 「自动获取上下文」按钮 → 优先使用已获取/面板中的同名模型元数据，否则调用 `POST /api/models/defaults`（本地目录/默认值）填充，手动修改上下文/最大输出会清除来源提示；
  - 新建 Provider 时仍需先保存 Provider 再获取模型（面板/表单会提示），模型表单编辑模式也可用「自动获取上下文」。

## 限制

- 检测仅通过模型列表接口（`GET /models`）验证端点可达性、鉴权与列表能力，不发送聊天补全（不消耗 tokens，也不验证具体模型推理权限）；部分网关未实现 `/models` 时会检测失败，但仍可手工填写模型。
- 自动获取模型仅支持 OpenAI 兼容、Anthropic Messages、Google Generative AI 三种列表协议；Vertex、Bedrock、Azure、OpenAI Codex 等返回「暂不支持」，需手工配置。
- 上游元数据字段命名不统一，解析覆盖常见字段；未提供上下文的网关回退到 SDK 目录或 `128000` / `16384` 默认值（需用户自行核对）。
- 外观偏好仅保存在浏览器 `localStorage`（换浏览器不同步）；不提供自定义强调色、字体、背景图、色盲模式、减弱动态效果等 magpie 中的其他外观项；语言固定中文。
- `contextSource: "catalog"` 既可能来自 SDK 内置目录，也可能来自 `models.json` 已配置模型条目，界面统一显示为「模型目录」。
- 探测接口不会修改 `models.json`；保存模型/Provider 仍走原有 `POST /api/models`、`PUT /api/model-providers/:id` 等校验与热刷新流程。

## 验收

- 单元测试：`pnpm -r test` → protocol 17 / runtime 86 / web 9，共 112。新增：
  - `packages/protocol/test/schemas.test.ts`：`ModelProbeInputSchema` / `ModelProbeResultSchema` / `ModelDefaultsInputSchema` / `ModelDefaultsSchema` 往返与非法输入；
  - `packages/runtime/test/model-probe.test.ts`：`resolveConfigValue`（字面量、`$ENV`、`${ENV}`、转义、缺失变量、`!command`）、`probeEndpointFor`（OpenAI/Anthropic/Google/不支持协议）、`parseModelsResponse`（OpenRouter 风格元数据与定价、Google 列表、去重、字符串条目）、`probeModels`（鉴权头、HTTP 401 错误摘要不泄漏密钥、网络失败、Anthropic 头）；`Runtime.probeModelProvider`（已保存 Provider 的密钥/请求头、环境变量覆盖、掩码请求头保留密文、错误密钥、未保存表单值、缺少端点校验）、`Runtime.resolveModelDefaults`（SDK 目录 `openai/gpt-4o`、未知模型默认 128000/16384）。
- 端到端：`node e2e/smoke.mjs` → 251/251（新增 3 项 ADR-014 检查）：对已保存 Provider `mockllm` 探测（`GET {baseUrl}/models`，401/200、3 个模型：`mock-1` 来自目录 128000/4096、`mock-2` 来自 Provider 元数据 64000/2048 + reasoning + image + pricing、`mock-discovered` 默认 128000/16384；`models.json` 字节不变）；错误密钥 401 且不回显密钥、缺失环境变量提示、未保存表单值可探测、未知 Provider 400、非法 baseUrl 400、不支持协议 `ok:false`；`POST /api/models/defaults` 对已配置模型返回目录元数据、未知模型返回 `default` 128000/16384、内置模型 `openai/gpt-4o` 返回 `catalog`、非法 Provider 400。
- 实机与浏览器验证（`node e2e/demo.mjs`，:3000）：`/settings` 呈现 magpie 风格设置中心（面包屑、查找设置搜索、左侧分组导航、卡片行式布局）；切换深色主题（`html[data-theme=dark]`、背景 `rgb(15,17,21)`）、紫色强调色（`--accent: #a78bfa`）、120% 字号（`html` 字号 120% 并写入 `localStorage`）；`/settings/models` 对 `mockllm` 点「检测」显示「连接成功，发现 3 个模型 · 耗时 4 ms · HTTP 状态 200」；点「获取模型」面板列出三种上下文来源；点 `mock-discovered` 的「添加」打开预填表单并提示「上下文 128000 · 最大输出 16384 · 自动填充来源：默认值」，保存成功；新建模型点「获取模型列表」下拉选择 `mock-2` 后自动填充 `64000 / 2048`、费用 1/2、推理与图片输入，来源提示「Provider 元数据」；编辑 Provider 表单点「检测」返回「连接成功，发现 3 个模型」；`/settings/scenarios`、`/settings/skills`、`/settings/mcp`、`/settings/api-server` 均正确渲染新布局与高亮导航；浏览器控制台无错误。
