# ADR-009 · MCP 请求头透传、环境变量插值与配置热加载

- 状态：**已完成**
- 日期：2026-12-27
- 范围：为公司业务系统 MCP（Streamable HTTP）集成打基础——把 `/v1` API 调用方的请求头按配置白名单透传给 MCP 服务器；补齐 `mcp.json` 的 `${VAR}` 内联插值与缺变量报错；按身份（转发头指纹）隔离 MCP 连接池；支持 `mcp.json` 热加载（`POST /api/mcp/reload` + Web 端「重载配置」按钮）
- 复用：仍只通过 pi-mcp 的 `StreamableHttpTransport` / `McpClient`；请求头通过 `AsyncLocalStorage` 从 HTTP 入口传到 MCP 工具调用，不落盘、不进事件流；不改 protocol schema
- 验证：单元测试 79 项通过（protocol 12 / runtime 58 / web 9，新增 10 项 MCP 头工具函数测试）；e2e 冒烟 203/203 通过（`node e2e/smoke.mjs`，新增 10 项）；演示服务实机验证通过

---

## 1. 交付物（增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| runtime | `src/mcp/forward.ts`（新） | 纯函数：`interpolateEnv`（字符串内 `${VAR}` 全量替换，未设置变量抛错）、`parseMcpForwardConfig`（校验并编译 `forwardHeaders` / `headersFromRequest`）、`resolveForwardedHeaders`、`normalizeIncomingHeaders`、`mergeHeaders`、`headersFingerprint`；以及 `AsyncLocalStorage` 封装 `runWithRequestHeaders` / `currentRequestHeaders` |
| runtime | `src/kernel/sdk.ts` | `McpManager`：加载时编译转发规则并校验（非法条目记入配置错误并跳过）；url / headers / env 改为内联插值；按转发头指纹的连接池（懒建、`prepareForRequest` 预热、TTL/LRU 清理、关闭时机）；`reload()` 重读配置并 diff 增删/重连；`buildToolDefinition`/`callTool` 在工具调用时按当前请求上下文选择共享连接或身份连接池 |
| runtime | `src/runtime.ts`、`src/types.ts`、`src/index.ts` | `AgentService` 新增 `withRequestHeaders(headers, fn)`（规范化头 → 预热转发 MCP 连接 → 在该上下文执行 `fn`）与 `reloadMcp()`（重读配置 + 重载空闲在线会话）；导出 forward 工具函数供单测使用 |
| server | `src/openai.ts` | `captureRequestHeaders(request)`；`POST /v1/chat/completions` 在 `runtime.withRequestHeaders(...)` 内发送 prompt（客户端断开 abort 行为不变） |
| server | `src/openai-runs.ts` | `POST /v1/runs` 在 `runtime.withRequestHeaders(...)` 内调用 `manager.createRun`，使异步 run 的整个执行链都带着提交时的请求头；`registerOpenAiRunRoutes(app, runtime, manager)` 增加 `runtime` 参数 |
| server | `src/app.ts` | 新增 `POST /api/mcp/reload`（返回最新 `McpStatus`） |
| web | `src/pages/McpPage.tsx`、`src/api.ts`、`src/i18n/zh.ts` | MCP 页新增「重载配置」按钮（`data-testid="mcp-reload-config"`），提示文案补充透传字段说明 |
| e2e | `mock-mcp-http.mjs`（新）、`smoke.mjs`、`mock-llm.mjs`、`demo.mjs` | 可记录请求头的 Streamable HTTP MCP mock（可配置强制 `Authorization`）；`CALL_MCP_HTTP` / `CALL_MCP_AUTH` 场景；10 项新检查；演示脚本增加带转发配置的 `mcphttp` 服务器 |

## 2. 配置与行为约定

### 2.1 `mcp.json` 服务器条目的新字段（仅 HTTP）

```json
{
  "mcpServers": {
    "crm": {
      "type": "http",
      "url": "https://crm.example.com/mcp?env=${CRM_ENV}",
      "headers": {
        "X-Api-Version": "v1-${CRM_ENV}",
        "Authorization": "Bearer ${CRM_STATIC_TOKEN}",
        "X-Tenant-Id": "static-default"
      },
      "forwardHeaders": ["X-Tenant-Id", "X-User-Id"],
      "headersFromRequest": {
        "X-Crm-Auth": "x-corp-token",
        "Authorization": "x-corp-token"
      }
    }
  }
}
```

- **`forwardHeaders`**：来源请求头名数组，入站请求中存在且非空时原样（同名）发往 MCP。
- **`headersFromRequest`**：`{ 发出请求头名: 来源请求头名 }` 映射，用于改名（如把 `X-Corp-Token` 映射成 `Authorization`）。
- **优先级**：同一发出头同时被两者命中时 `headersFromRequest` 生效；转发/映射值覆盖静态 `headers` 中的同名头（大小写不敏感）。
- **校验**（`loadMcpEntries` 时执行，失败条目记入 `McpStatus.errors` 并从服务器列表跳过）：
  - 仅 HTTP 服务器可配置；stdio 条目出现这些字段会报错。
  - 来源头不得是 `authorization`、`proxy-authorization`、`cookie` 及 HTTP/MCP 传输头（`host`、`connection`、`content-type`、`accept`、`mcp-session-id` 等）——避免把 `AGENT_TOKEN` 或会话凭据带给 MCP。
  - 发出头不得是传输自有头（`host`、`content-length`、`content-type`、`accept`、`mcp-session-id`、`mcp-protocol-version` 等）；`Authorization` 可以作为发出头（必须由其他来源头映射）。
  - 头名须为合法 token、每类最多 64 项。
- **环境变量插值**：`url`、每个 `headers` 值、每个 stdio `env` 值都支持字符串内任意位置的 `${VAR}`（如 `Bearer ${TOKEN}`，可多个）；引用的变量未设置时抛错——HTTP 服务器表现为该服务器连接 `failed` 且 `error` 指出变量名，不再静默替换成空串。

### 2.2 入站请求头如何进入 MCP

- **来源入口**：仅 `/v1` 的对话入口——`POST /v1/chat/completions`（含流式）与 `POST /v1/runs`。Web/WS 会话没有入站 HTTP 请求头，只使用静态 `headers`。
- **生命周期**：
  - `chat/completions`：捕获请求头后在请求处理链内发送 prompt，run 全程的工具调用都携带这组头；
  - `runs`：在提交时捕获（`POST /v1/runs` 内），整个异步 run（含 `permission_mode: "wait"` 等待确认后继续执行）都携带提交时的头；后续轮询 / 取消 / 事件流请求不需要重复带头；同一会话的下一轮以新一轮请求的头为准（不粘滞）。
- **规范化与安全**：入站头统一小写；数组值以 `", "` 连接；丢弃 `authorization` / `proxy-authorization` / `cookie` 及传输头；值超过 8KB 丢弃。头只保存在内存 `AsyncLocalStorage` 中随请求/run 生命周期存在，**不写入**会话 JSONL、sidecar、runs JSON、事件或日志（e2e 扫描整个 `$AGENT_HOME` 验证）。
- **`AGENT_TOKEN` 永不转发**：入站 `Authorization` 在规范化阶段即被丢弃；来源头白名单也禁止 `authorization` / `cookie`。e2e 验证带 `AGENT_TOKEN` 时 MCP 收到的仍是静态 `Authorization`，不含 API bearer token。

### 2.3 连接模型（共享连接 + 按身份连接池）

| 情形 | 使用的连接 |
| --- | --- |
| 本轮没有需要转发的头（未配置规则、Web/WS 会话、或入站请求未带被白名单命中的头） | 启动时建立的共享连接（仅静态 `headers`）；未连接则报「未连接」，与旧行为一致 |
| 本轮解析出至少一个转发头 | 该身份专属的连接池连接：连接参数 = 静态 `headers` 与转发头合并（转发头覆盖同名静态头），`initialize` / `tools/list` / `tools/call` 全部携带 |

- **池键**：`sha256(按小写头名排序的 转发头集合)`，原始头值不作为键名；同一身份复用连接，不同身份互不共享 MCP 会话。入口仍按 `mcp__<server>__<tool>` 注册与调用，模型无感知。
- **懒建与预热**：共享连接正常时，身份连接在首次工具调用时建立；若某转发服务器启动时未连上（例如要求每请求凭据、`initialize` 即 401），`withRequestHeaders` 会在发 prompt 前调用 `prepareMcpForRequest`，用本次入站请求头建立身份连接、拉取工具清单并注册进会话（同一请求内不重复），使该次请求即可调用其工具；成功后服务器状态转为 `connected` 并显示工具。
- **池管理**：空闲 5 分钟回收（每 60s 清理）、每服务器最多 32 个身份连接（LRU 淘汰）；身份连接不打开长连 GET SSE 流（`openGetStream: false`）；重连 / 停用 / 重载 / 进程关闭时关闭全部池连接。
- **状态**：`GET /api/mcp/status` 结构不变；身份连接池不可用时仍以共享连接状态/错误为准，转发配置错误在 `errors` 中展示。

### 2.4 配置热加载

- `POST /api/mcp/reload`（及 MCP 页「重载配置」）重新读取全局与项目 `mcp.json`：
  - 新服务器 → 加入并连接（启用时）；
  - 删除的服务器 → 断开连接、关闭其连接池并移出列表；
  - 配置变化（除 `enabled` 外任意字段，稳定序列化比较）→ 更新并重连；
  - 仅 `enabled` 变化 → 按启用/停用处理，不重连；
  - 配置错误列表刷新；随后重载空闲的在线会话，使工具清单变化生效（运行中的会话在下次空闲重载或新会话生效）。
- 响应为最新 `McpStatus`（新服务器可能仍处于 `connecting`，客户端可轮询 `/api/mcp/status`）。

## 3. 与设计的差异与说明

1. **仅 HTTP 服务器支持透传**：stdio MCP 进程只在启动时拉起一次，无法按请求改环境变量/参数；stdio 仍支持 `${VAR}` 插值（`env`）。
2. **`Authorization` 不能作为 `forwardHeaders` 来源或直接透传**：必须通过 `headersFromRequest` 从业务专用入站头映射（如 `"Authorization": "x-corp-token"`），防止把 `AGENT_TOKEN` 或无关凭据带给 MCP。调用方传业务 token 时建议单独起头（如 `X-Corp-Token: Bearer xxx`）。
3. **静态头里的 `${VAR}` 只做整段文本替换**，没有默认值语法、没有从请求头插值；缺变量在建立连接时报错（服务器状态 `failed`），不会在首次请求时才暴露。热加载只比对文件内容，进程环境变量变化需重连/重载触发。
4. **身份连接池的连接与共享连接并存**：共享连接仍会在启动时按静态头连接一次；若服务器对未带凭据的握手返回 401，该服务器初始状态为 `failed`，直到第一个带合规请求头的 `/v1` 请求将其预热为 `connected`。Web/WS 会话没有入站请求头，因此在「必须每请求凭据」的服务器上无法从 Web 使用其工具（除非静态头本身可用）。
5. **请求头只在同一次 API 请求/run 内有效**：多轮续聊需要在每一轮重新携带；不会把上一轮的头缓存到会话。`/v1/runs` 的事件订阅与轮询接口不需要也不读取业务头。
6. **同身份连接串行/并发共享**：同一指纹的并发工具调用复用同一个 MCP 客户端连接（pi-mcp 客户端按 JSON-RPC id 复用）；不同指纹完全隔离。
7. **未接 OAuth**：pi-mcp 支持 OAuth 登录流与 `authProvider`，本次仍未接入；需要 OAuth 的公司 MCP 可先在网关注入静态 token 或等待后续迭代。
8. **移除服务器的工具**：SDK 扩展 API 没有注销工具的方法，因此删除服务器/改名/改工具清单后，已在线会话中的旧工具名要等空闲会话重载（`reloadMcp` 自动触发）或新会话才消失；运行中的会话保持旧工具直到空闲重载。

## 4. 验证记录

### 4.1 单元测试（79 项）

- runtime 58（+10，`test/mcp-forward.test.ts`）：`interpolateEnv` 内联/多变量/空值/缺变量报错；`parseMcpForwardConfig` 无配置、合法组合与映射优先、stdio 拒绝、来源/发出头禁用名单、非法名称/类型；`resolveForwardedHeaders` 大小写与空值过滤；`normalizeIncomingHeaders` 小写/数组连接/丢弃敏感与超长头；`mergeHeaders` 大小写覆盖；`headersFingerprint` 键序/大小写无关与值敏感；`AsyncLocalStorage` 跨 `setTimeout` 传播并在外部清空。
- protocol 12 / web 9：未变。

### 4.2 e2e 冒烟（203/203，`node e2e/smoke.mjs`）

在 ADR-008 的 193 项基础上新增 10 项：

- `mcphttp` HTTP mock 连接成功：`url` 与 `headers` 的 `${VAR}` 内联插值（`?env=alpha`、`X-Api-Version: v1-alpha`、`Authorization: Bearer static-secret`、静态默认 `X-Tenant-Id: static-default`）并列出 `mcp__mcphttp__echo_tool`。
- `/v1/chat/completions`（`auto_allow`）带 `X-Tenant-Id` / `X-User-Id` / `X-Corp-Token` / `X-Not-Forwarded`：MCP 收到的 `tools/call` 与 `initialize` 头为 `x-tenant-id: tenant-A`、`x-user-id: user-1`、`x-crm-auth: Bearer corp-abc`，静态头保留、默认 `x-tenant-id` 被覆盖、未列入的 `x-not-forwarded` 未发出；返回 `echo:http-hi`。
- `/v1/runs` 提交时带 `X-Tenant-Id: tenant-B` / `X-Corp-Token: Bearer corp-run`：异步 run 全程携带该组头（新身份连接），`x-user-id` 不存在；输出 `echo:http-hi`。
- 同一 `conversation_id` 第二轮改带 `X-Tenant-Id: tenant-C` / `X-User-Id: user-3`：使用自己的新身份连接，不粘滞上一轮头、不再带 `x-crm-auth`。
- 不带转发头的 `/v1/chat/completions` 走共享静态连接（`x-tenant-id: static-default`，无 `x-crm-auth` / `x-user-id`）。
- 递归扫描 `$AGENT_HOME` 下全部文件：`corp-abc` / `corp-run` / `tenant-A|B|C` / `user-3` 均未落盘（会话 JSONL、sidecar、runs JSON 等）。
- `mcphttpauth`（mock 要求所有请求 `Authorization: Bearer user-ok`）：启动时静态连接 `failed`（`initialize` 无 Authorization）；带 `X-Corp-Token: Bearer user-ok` 的 `/v1/runs` 通过 `prepareForRequest` 预热身份连接（`initialize` 与 `tools/call` 均带 `Authorization: Bearer user-ok`），工具注册成功、run 完成输出 `echo:auth-hi`、服务器状态变为 `connected` 并列出工具。
- 热加载：改写 `mcp.json` 新增 `mcphttp_added`（成功连接并列出工具）、`badenv`（`${E2E_MCP_MISSING}` 未设置 → `failed`，错误含变量名）、`badfwd`（`forwardHeaders: ["authorization"]` 被拒）、`badstdio`（stdio 配透传被拒）；`POST /api/mcp/reload` 返回 200，非法条目不在服务器列表且 `errors` 给出原因。
- 还原 `mcp.json` 再重载：被删服务器从列表消失、配置错误清空、`mcphttp` / `mock` 保持连接。
- `AGENT_TOKEN` 实例：带 bearer token 访问 `/v1/chat/completions` 并带业务头，MCP 收到 `x-tenant-id: tenant-auth` / `x-crm-auth: Bearer corp-auth` / 静态 `Authorization: Bearer static-secret`，不含 `s3cret-token`。

### 4.3 演示服务实机验证（`node e2e/demo.mjs`）

- 演示脚本新增带 `forwardHeaders` / `headersFromRequest` 与 `${DEMO_MCP_TAG}` 静态插值的 `mcphttp` 服务器；`GET /api/mcp/status` 显示 `mcphttp` 与 `mock` 均 `connected` 且列出工具。
- `POST /v1/chat/completions`（带 `X-Tenant-Id: live-tenant`、`X-Corp-Token: Bearer live-secret`，`auto_allow`）调用 `mcp__mcphttp__echo_tool` 返回 `MOCK-FINAL: tool said -> echo:http-hi`。
- `POST /api/mcp/reload` 返回 200、无配置错误；MCP 页面显示「重载配置」按钮与 `mcphttp` 连接状态/工具列表。

## 5. 未纳入 / 已知限制

- 不做场景级配置（MCP/Skills/规则按场景隔离）——本次仅完成请求头透传这一期；场景配置将复用同一套 `withRequestHeaders` 上下文。
- 不支持 stdio 每请求环境变量、请求头模板插值（如从静态头引用 `X-User-Id`）、OAuth 登录流、MCP `x-mcp-header` 参数映射（pi-mcp 自带但对业务鉴权场景较少用）。
- 身份连接池的 TTL/LRU 参数写死为常量（5 分钟 / 32）；未暴露到配置或 UI。
- 服务重启后连接池与请求上下文全部丢失，MCP 连接按启动流程重建。
- 工具调用参数/结果日志不涉及请求头；若上层反向代理把敏感头写入访问日志，需要代理侧自行脱敏（本服务不记录入站头）。
