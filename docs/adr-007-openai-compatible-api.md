# ADR-007 · OpenAI 兼容 API Server（Hermes 风格）

- 状态：**已完成**
- 日期：2026-12-27
- 范围：在 M5 之上新增一层与 OpenAI Chat Completions 协议兼容的 HTTP API（`/v1`），让 OpenAI SDK / Open WebUI / LangChain / curl 等外部客户端可以直接把 pi-agent-web 当作一个带工具与会话记忆的 Agent API Server 使用
- 复用：server 只通过 `AgentService`（`getConfig / createSession / getSession / send / subscribe`）驱动 runtime，不新增内核依赖；会话即普通 runtime 会话（在 Web 侧栏、快照、回放、分叉中可见）
- 验证：单元测试 68 项通过（protocol 11 / runtime 48 / web 9）；e2e 冒烟 180/180 通过（`node e2e/smoke.mjs`）；演示服务实机 curl 验证通过

---

## 1. 交付物（增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `OpenAiChatCompletionRequestSchema`（looseObject：`model?`、`messages[]`、`stream?`、`stream_options.include_usage?`、`conversation_id? / session_id? / thread_id?`、`permission_mode?`，其余 OpenAI 字段宽松透传）；`OpenAiPermissionMode = "deny_ask" \| "auto_allow" \| "wait"` |
| server | `src/openai.ts`（新） | `registerOpenAiRoutes(app, runtime)`：`GET /v1/models`、`GET /v1/models/:id`、`POST /v1/chat/completions`（非流式 JSON / 流式 SSE）；模型解析、消息提取、会话映射、权限自动应答、usage 增量计算、OpenAI 风格错误体与错误码映射、客户端断开时 abort |
| server | `src/app.ts` | 鉴权钩子覆盖 `/v1` 路径且 401 返回 OpenAI 错误体 `{ error: { type: "authentication_error", code: "invalid_api_key" } }`（`/api` 仍保持原 `{ code, message }`）；注册 `/v1` 路由；`notFoundHandler` 对未知 `/v1/*` 返回 JSON 404（不落入 SPA 回退） |
| e2e | `smoke.mjs` | 新增 15 项 OpenAI 兼容检查；`http()` 测试助手支持自定义请求头（`X-Conversation-Id` 测试） |

## 2. 行为约定

### 2.1 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/models` | `{ object: "list", data: [{ id: "<provider>/<modelId>", object: "model", created, owned_by: provider, name }] }` |
| GET | `/v1/models/:id` | 单个模型（`provider/modelId`、`provider:modelId` 或裸 `modelId`）；未知 404 `model_not_found` |
| POST | `/v1/chat/completions` | OpenAI Chat Completions 请求/响应；支持 `stream: true`（SSE） |

- **鉴权**：与 `/api`、`/ws` 共用 `AGENT_TOKEN`（`Authorization: Bearer <token>`；未设置 `AGENT_TOKEN` 时放行，保持本机默认）。未授权时 `/v1` 返回 401 OpenAI 错误体。
- **未知 `/v1/*`**：JSON 404 `{ error: { type: "invalid_request_error", code: "unknown_endpoint" } }`，不会被 SPA 回退吞掉。

### 2.2 模型解析

- 请求 `model` 可为 `provider/modelId`、`provider:modelId` 或唯一裸 `modelId`；缺省用 `config.defaultModel`，再退到第一个可用模型；没有任何模型时 400 `no_model_available`；请求了未知模型 → 404 `model_not_found`。
- 响应里的 `model` 回显请求值（缺省时为默认引用）；`GET /v1/models` 始终列出规范化的 `provider/modelId`。
- 继续已有会话时若请求指定的模型与会话当前模型不同，先发 `setModel` 切换（运行中则 409 `conversation_busy`）；不指定则沿用会话现有模型。

### 2.3 消息与会话映射

- **消息提取**：取最后一条 `role: "user"` 消息的文本作为用户输入（`content` 支持字符串或 `[{ type: "text", text }]` 数组）；缺失或为空 → 400 `invalid_messages`。全部 `system` / `developer` 消息按顺序拼接后以 `\n\n---\n\n` 前置到用户输入（作为本轮的额外指令文本，不写入系统提示词）；`assistant` / `tool` 消息忽略（历史由服务端会话维护）；请求里附带的 `tools`、`tool_choice`、`temperature`、`max_tokens` 等字段被宽松接受但忽略——Agent 使用服务端自己的内置工具 / Skills / MCP / 记忆工具。
- **会话状态（Hermes 风格多轮记忆）**：
  - 请求可通过 body 字段 `conversation_id` / `session_id` / `thread_id` 或请求头 `X-Conversation-Id` / `X-Session-Id` 指定已有会话 → 复用该 runtime 会话（需存在且 `idle`，否则 404 `conversation_not_found` / 409 `conversation_busy`），只发送本轮用户输入，历史由服务端保留；
  - 未指定 → `createSession({ model })` 新建会话；该会话就是普通 runtime 会话，出现在侧栏、快照、回放里；
  - 响应在顶层附带非标准字段 `conversation_id`，并设置响应头 `X-Conversation-Id`（流式为 SSE 响应头），客户端下次带上即可续聊。同一 `conversation_id` 并发请求返回 409 `conversation_busy`。
- **同步语义**：一次 HTTP 请求对应会话里的一次 `prompt` run（内部完成全部工具调用循环后返回）；`run.completed(completed)` 为成功，`error` → 502 `agent_error`，`aborted` → 502 `agent_aborted`；未流式模式支持客户端断开时发送 `abort`。

### 2.4 权限模式（`permission_mode`）

工具权限仍先经过现有策略引擎（`allow` / `deny` 规则始终生效，`allow_session` 缓存照旧）；`permission_mode` 只决定策略判定为 `ask` 时如何处理：

| 值 | 行为 |
| --- | --- |
| `deny_ask`（默认） | 收到 `permission.requested` 立即以 `permission.respond { decision: "deny" }` 回复（工具错误回填给模型，run 正常结束；不会挂起等待人工确认） |
| `auto_allow` | 收到 `permission.requested` 立即以 `decision: "allow"`（单次允许，不写入会话级 `allow_session`） |
| `wait` | 不自动应答，保持挂起（可由 Web 端人工确认或等权限超时），适合人在旁边的场景 |

实现完全通过公开事件与命令（`subscribe` 收到 `permission.requested` → `send(permission.respond)`），未改动内核/权限 Broker。

### 2.5 响应格式

- **非流式**：
  ```json
  {
    "id": "chatcmpl-<hex>",
    "object": "chat.completion",
    "created": 1798354134,
    "model": "mockllm/mock-1",
    "choices": [{ "index": 0, "message": { "role": "assistant", "content": "…" }, "finish_reason": "stop" }],
    "usage": { "prompt_tokens": 123, "completion_tokens": 45, "total_tokens": 168 },
    "conversation_id": "<sessionId>"
  }
  ```
  `content` 为该 run 中所有非空助手文本段按 `\n\n` 连接（工具调用前后的说明文本都保留）；`usage` 是本次 run 前后会话 `usage` 的增量（`inputTokens / outputTokens / totalTokens` 的差值，下限 0）。
- **流式（`stream: true`）**：`content-type: text/event-stream; charset=utf-8`，`x-conversation-id` 响应头。事件序列：
  1. `chat.completion.chunk`：`choices[0].delta = { role: "assistant", content: "" }`
  2. 文本增量 chunk：`choices[0].delta = { content }`（只转发 `message.delta` 的 `text` 通道；思考内容不输出；不同助手消息之间自动补 `\n\n` 分隔以与非流式 `content` 一致；若完成消息文本比分片更长会补齐剩余部分）
  3. 结束 chunk：`choices[0].delta = {}`、`finish_reason: "stop"`
  4. 当 `stream_options.include_usage: true` 时追加一个 `choices: []` + `usage` 的 chunk
  5. `data: [DONE]`
  每 15s 发 `: ping` SSE 注释保活；客户端断开连接会 `abort` 正在进行的 run；run 失败或流中途出错会写一个 `data: {"error": {…}}` 后再发 `[DONE]`。
- **错误体**（所有 `/v1` 错误）：`{ "error": { "message": "...", "type": "invalid_request_error" | "authentication_error" | "server_error", "param?": "...", "code?": "..." } }`；映射：无效 body 400 `invalid_request`、缺 user 消息 400 `invalid_messages`、未知模型 404 `model_not_found`、未知会话 404 `conversation_not_found`、会话运行中 409 `conversation_busy`、无模型 400 `no_model_available`、run 失败 502 `agent_error` / `agent_aborted`、未授权 401 `invalid_api_key`。

### 2.6 使用示例（OpenAI SDK / curl）

```bash
# 列表
curl -s http://127.0.0.1:3000/v1/models -H "Authorization: Bearer $AGENT_TOKEN"

# 单轮（新建会话）
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" -H "Authorization: Bearer $AGENT_TOKEN" \
  -d '{"model":"mockllm/mock-1","messages":[{"role":"user","content":"你好"}]}'

# 多轮续聊：把上次响应里的 conversation_id 带上（或放 X-Conversation-Id 头）
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"conversation_id":"<id>","messages":[{"role":"user","content":"继续"}]}'

# 流式（SSE）
curl -N http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"你好"}]}'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:3000/v1", api_key="unused-or-AGENT_TOKEN")
resp = client.chat.completions.create(model="mockllm/mock-1", messages=[{"role": "user", "content": "你好"}])
conv = resp.model_extra.get("conversation_id")  # 非标准字段，用于续聊
```

## 3. 与设计的差异与说明

1. **定位**：这是 M5 之后的 API 兼容层（非原设计里程碑），按「OpenAI Chat Completions 兼容 + 服务端会话 + SSE + Bearer 鉴权」的 Hermes 风格 Agent API Server 实现；不改变原有 `/api` REST、`/ws` 协议与 `AgentService`。
2. **客户端侧 function calling 未实现**：请求中的 `tools` 会被接受但不生效，响应不会返回 `tool_calls` 让客户端执行；Agent 的工具（内置 read/bash/write/edit、Skills、MCP、记忆）全部在服务端自主执行，HTTP 客户端只看到最终助手文本。需要「由客户端执行工具」的标准 OpenAI tool-calling 循环时需另做协议桥接。
3. **会话即 runtime 会话**：API 建的会话与 Web 会话同一份存储/列表（可在侧栏与回放中看到、分叉、导出），没有独立的「API 线程」命名空间；`conversation_id` 就是 `sessionId`。
4. **system/developer 消息以前置文本方式拼到用户输入**，不改变 pi 会话的系统提示词（系统提示词仍由 SDK 提示词 + 活跃提示词片段构成）；`assistant` / `tool` 历史消息忽略，多轮历史以服务端会话为准。
5. **非流式请求同步等待整个 agent run**（含多次工具调用）；没有额外的 HTTP 超时/取消参数（客户端断开连接会 abort）。流式同样只在 `run.completed` 后结束。
6. **协议兼容范围**：只实现 `GET /v1/models*` 与 `POST /v1/chat/completions`；`/v1/embeddings`、`/v1/responses`、`/v1/images/*`、`n > 1`、logprobs、客户端 `stop`/`temperature`/`max_tokens` 不生效（宽松接受）；思考内容不进入响应流（只输出文本）。
7. **usage 为会话累计值的增量**（单次 run 的输入/输出 token，来自 SDK 统计）；流式默认不附带 usage chunk，需 `stream_options.include_usage: true`。

## 4. 验证记录

### 4.1 单元测试（68 项）

- protocol 11（+1）：`OpenAiChatCompletionRequestSchema` 合法请求（model、多消息 content 数组、stream、stream_options、conversation_id、permission_mode、未知字段宽松透传）、非法 permission_mode、空 messages、非法 role、空白 conversation_id。
- runtime 48 / web 9：未变。

### 4.2 e2e 冒烟（180/180，`node e2e/smoke.mjs`）

在 M5 的 165 项基础上新增 15 项：

- `GET /v1/models` 返回 OpenAI 模型列表（`mockllm/mock-1`、`mockllm/mock-2`，`object: "model"`、`owned_by`）；`GET /v1/models/:id` 单个与未知 404 `model_not_found`。
- 非流式新会话：`chat.completion` 字段（`id: chatcmpl-…`、`model`、`finish_reason: stop`、`message.role/content`）、`conversation_id` 与 `X-Conversation-Id` 头一致、`usage` 非零；该会话出现在 `/api/sessions/:id` 快照（用户/助手消息、`idle`）。
- 多轮：带 `conversation_id` 第二轮回同一会话（快照里 2 条用户 + 2 条助手）；`X-Conversation-Id` 头续聊第三轮，验证 provider 请求中的用户文本含前置的 `SYS_MARKER` 与用户消息、响应 `model` 使用默认模型。
- 不带 `conversation_id` 的新请求创建不同会话；错误映射：未知模型 404 `model_not_found`、空 messages 400、缺 user 消息 400 `invalid_messages`、未知会话 404 `conversation_not_found`；未知 `/v1/does-not-exist` 返回 JSON 404 `unknown_endpoint` 而非 index.html。
- 流式：`stream: true` + `include_usage` 返回 `text/event-stream`、`X-Conversation-Id` 头；chunk 依次包含 role chunk、文本 delta（拼接含 `MOCK-REPLY: stream hello via api`）、`finish_reason: stop` chunk、usage chunk（total>0）、以 `data: [DONE]` 结尾，全部 `object: chat.completion.chunk`；流式会话同样持久化到会话快照。
- 权限模式：默认 `deny_ask` 下 `CALL_MCP` 的权限请求被自动拒绝（返回 200、最终文本含 `Permission denied`、finish_reason stop、会话 `pendingPermissions=[]` 且 `idle`，不挂起）；`permission_mode: "auto_allow"` 下同一工具自动允许并返回 `echo:hi-mcp`。
- 鉴权（`AGENT_TOKEN` 实例）：`/v1/models` 与 `/v1/chat/completions` 无 token 均 401 且为 OpenAI `authentication_error` / `invalid_api_key` 结构；带 Bearer 访问 `/v1/models` 200。

### 4.3 演示服务实机验证（`node e2e/demo.mjs`）

- `curl http://localhost:3000/v1/models` 返回 `mockllm/mock-1`、`mockllm/mock-2`。
- `POST /v1/chat/completions` 非流式返回 `chat.completion` 与 `conversation_id`；带 `conversation_id` 第二轮续聊成功；`stream: true` 返回完整 SSE（role → delta → stop → `[DONE]`）。
- 新建的 API 会话出现在 Web 侧栏与 `/sessions/:id` 中。

## 5. 未纳入 / 已知限制

- 未实现标准 OpenAI tool-calling 回传给客户端执行（见 3.2）；未实现 `/v1/responses`、`/v1/embeddings` 等其它 OpenAI 端点；未做 `n>1`、客户端采样参数透传、思考内容输出。
- 无 API key 管理/多租户/限流；只复用本机 `AGENT_TOKEN`。无流式输出工具调用事件（工具执行只体现在最终文本与 `conversation_id` 会话记录中）。
- 会话列表无「API 来源」标记；API 创建的会话与 Web 会话混排（删除/归档走 `/api/sessions/:id` 或 Web 侧栏）。
- `permission_mode: "wait"` 下请求会一直挂起到 Web 端确认或权限超时（默认 5 分钟）；自动化客户端应使用默认 `deny_ask` 或 `auto_allow`。
