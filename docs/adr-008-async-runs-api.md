# ADR-008 · 轻量异步 Runs API（`/v1/runs`）

- 状态：**已完成**
- 日期：2026-12-27
- 范围：在 ADR-007 的 OpenAI 兼容层之上，新增一组轻量异步运行端点（`POST /v1/runs`、`GET /v1/runs`、`GET /v1/runs/:id`、`POST /v1/runs/:id/cancel`、`GET /v1/runs/:id/events`），让客户端可以先提交任务立即拿到 `run_id`，再轮询状态或订阅 SSE 事件流，并支持取消；与现有 `POST /v1/chat/completions` 并存
- 复用：同样只通过 `AgentService` 驱动 runtime；`conversation_id` 就是普通 runtime 会话 id；每个 run 对应会话里的一次 `prompt` run
- 验证：单元测试 69 项通过（protocol 12 / runtime 48 / web 9）；e2e 冒烟 193/193 通过（`node e2e/smoke.mjs`）；演示服务实机验证通过

---

## 1. 交付物（增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `OpenAiRunStatusSchema`（`queued \| in_progress \| completed \| failed \| cancelled`）、`OpenAiRunInputMessageSchema`（字符串或 `{ role?: system\|developer\|user, content? }` 宽松对象）、`CreateOpenAiRunInputSchema`（`input` 为非空字符串或消息数组，`model?`、`conversation_id? / session_id? / thread_id?`、`permission_mode?`、`instructions?`、`metadata?`）、`OpenAiRunSchema`（run 对象全部字段） |
| server | `src/openai.ts` | 导出共享助手：`resolveModel`、`buildPromptFromMessages`、`mapRuntimeError`、`sendOpenAiError`、`openAiErrorBody`、`contentToText`、`firstHeader`、`deltaUsage`，供 chat completions 与 runs 复用 |
| server | `src/openai-runs.ts`（新） | `OpenAiRunManager`（内存索引 + `$AGENT_HOME/api/runs/<runId>.json` 持久化、重启清理、事件缓冲与订阅回放、创建/完成/失败/取消生命周期、权限自动应答、usage 增量与工具调用收集）与 `registerOpenAiRunRoutes(app, manager)`（5 个路由，含 SSE 事件流） |
| server | `src/app.ts` | `buildApp` 中初始化 `OpenAiRunManager`（`init` 读取历史 run 并标记重启前遗留的活跃 run）并注册 runs 路由；`/v1` 鉴权与 JSON 404 钩子沿用 ADR-007 |
| e2e | `smoke.mjs` | 新增 13 项 runs API 检查（创建/轮询/持久化、SSE 事件与回放、多轮与 `instructions`、列表过滤、错误、权限模式、取消与幂等、重启清理、鉴权） |

## 2. 行为约定

### 2.1 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/runs` | 提交一次运行，受理后立即返回 `202` + run 对象（响应头 `X-Run-Id`、`X-Conversation-Id`）；`status` 初始为 `in_progress`（受理失败返回 OpenAI 错误体，不产生 run） |
| GET | `/v1/runs` | 列出 run：`{ object: "list", data: [run...] }`，按创建时间倒序（同秒按提交顺序），支持查询参数 `conversation_id`、`status`、`limit`（默认 50，最大 200） |
| GET | `/v1/runs/:id` | 查询单个 run；未知 id → 404 `run_not_found` |
| POST | `/v1/runs/:id/cancel` | 取消运行中的 run：发送会话 `abort` 并等待进入终态（最多 3s），返回最新 run；已处于终态时幂等返回原 run；未知 id → 404 `run_not_found` |
| GET | `/v1/runs/:id/events` | SSE 事件流（`text/event-stream`）；可从头回放或从 `Last-Event-ID` 头 / `?after=<seq>` 之后续传；收到 `done` 后服务端关闭连接；每 15s 发 `: ping` 保活 |

- **鉴权**：沿用 `AGENT_TOKEN`（`Authorization: Bearer <token>` 或 `?token=`），未授权 401 OpenAI `authentication_error` / `invalid_api_key`。
- **输入**：`input` 可以是字符串（作为用户输入），或消息数组（`string` 项等价于 `role: "user"`；数组中的 `system` / `developer` 文本与 `instructions` 依次前置，最后一条 `user` 消息作为本轮用户输入，拼接方式与 chat completions 一致：`\n\n---\n\n` 分隔）；缺少 user 文本 → 400 `invalid_messages`。
- **模型**：`model` 解析规则与 chat completions 相同（`provider/modelId`、`provider:modelId`、唯一裸 id、缺省默认模型）；继续已有会话时若模型不同先发 `setModel`。
- **会话**：body 的 `conversation_id` / `session_id` / `thread_id` 或请求头 `X-Conversation-Id` / `X-Session-Id` 复用已有会话（需 `idle`，否则 409 `conversation_busy`；不存在 404 `conversation_not_found`）；不传则新建会话。run 的 `conversation_id` 即 runtime 会话 id，Web 侧栏可见。
- **权限模式**：`permission_mode` 含义与 chat completions 相同（`deny_ask` 默认自动拒绝、`auto_allow` 自动单次允许、`wait` 挂起）。

### 2.2 run 对象

```json
{
  "id": "run_a1b2c3d4e5f6",
  "object": "run",
  "status": "completed",
  "created_at": 1798354693,
  "started_at": 1798354693,
  "completed_at": 1798354694,
  "failed_at": null,
  "cancelled_at": null,
  "conversation_id": "<sessionId>",
  "model": "mockllm/mock-1",
  "input": "…最终发送给会话的 prompt 文本…",
  "output": "…所有非空助手文本段以 \\n\\n 连接…",
  "usage": { "prompt_tokens": 123, "completion_tokens": 45, "total_tokens": 168 },
  "error": null,
  "permission_mode": "deny_ask",
  "tool_calls": [{ "name": "read", "is_error": false }],
  "metadata": { "…": "原样回显提交时的 metadata（可选字段）" }
}
```

- 状态：`queued` → `in_progress` → `completed` / `failed` / `cancelled`。时间戳为 Unix 秒或 `null`。
- `output`：`completed` 时为助手文本（无文本时为空字符串）；`cancelled` / `failed` 时保留已产生的文本或为 `null`。
- `usage`：本次 run 前后会话 `usage` 的增量（`prompt_tokens = inputTokens` 差值、`completion_tokens = outputTokens` 差值、`total_tokens` 差值，下限 0）；终态前为 `null`。
- `tool_calls`：本次 run 触发的工具调用（`name` 与最终 `is_error`），按开始顺序。
- `error`：`failed` 时为 `{ message, code? }`（如模型/会话错误、`agent_error`、`server_restarted`），其余为 `null`。
- `input` 为实际发送给会话的 prompt 文本（若带 `instructions` / system 消息则包含拼接后的结果）。

### 2.3 事件流（SSE）

响应头 `X-Run-Id`、`X-Conversation-Id`；每个事件带递增 `id:`（`seq` 从 1 开始），格式：

```
id: 3
event: message.delta
data: {"run_id":"run_…","delta":"…"}
```

| event | data | 触发时机 |
| --- | --- | --- |
| `run` | 完整 run 对象 | run 状态变化（创建/开始/终态）以及每次持久化更新 |
| `message.delta` | `{ run_id, delta }` | 流式文本增量（仅 text 通道；工具调用前后的助手文本之间补 `"\n\n"` 分隔，与 `output` 完全一致） |
| `tool` | `{ run_id, call_id, tool, phase: "started" \| "completed", is_error? }` | 工具开始/完成 |
| `done` | `{ run_id, status }` | run 进入终态（每个 run 恰好一次），随后服务端关闭连接 |

- 回放：每个 run 的内存事件缓冲最多保留 5000 条；连接时从头或从 `after` 之后依次补发，再转为实时推送。若 run 已终态但缓冲中无 `done`（例如服务重启后加载的历史 run），连接会合成一条最新 `run` 快照与 `done` 后关闭。
- 订阅在 `done` 或客户端断开后清理；不支持 WebSocket，仅 SSE。

### 2.4 持久化、重启与取消

- 每次状态变化写入 `$AGENT_HOME/api/runs/<runId>.json`（临时文件 + rename 原子写），服务启动时加载全部 run；加载到非终态（`queued` / `in_progress`）的遗留 run 会被标记为 `failed`，`error = { message: "服务端重启，运行被中断", code: "server_restarted" }`，`failed_at` 为当前时间。
- 取消：`POST /v1/runs/:id/cancel` 对活跃 run 发送 `abort` 并等待 `run.completed`（≤3s）；收到终止事件后 run 记 `cancelled`、`cancelled_at = completed_at = 当前秒`，`output` 保留已产生文本或 `null`；会话回到 `idle`，之后可继续提交新 run。若 3s 内未收到终止事件则返回当前状态（通常为 `in_progress`），客户端可轮询。
- 事件缓冲区仅驻留内存（按需为活跃/查询到的 run 建立），服务重启后不保留历史事件流细节，仅保留 run 快照。

### 2.5 错误码（OpenAI 错误体）

与 ADR-007 共用结构 `{ error: { message, type, param?, code? } }`：无效 body 400 `invalid_request`、缺 user 文本 400 `invalid_messages`、未知模型 404 `model_not_found`、未知会话 404 `conversation_not_found`、会话运行中 409 `conversation_busy`、无模型 400 `no_model_available`、未知 run 404 `run_not_found`、未授权 401 `invalid_api_key`、运行时错误 502（`agent_error` 等）。

### 2.6 使用示例

```bash
# 1) 提交（立即返回 202 + run id）
curl -s http://127.0.0.1:3000/v1/runs \
  -H "Content-Type: application/json" \
  -d '{"input":"帮我看一下 README","permission_mode":"auto_allow"}'

# 2) 轮询
curl -s http://127.0.0.1:3000/v1/runs/<run_id>

# 3) 或订阅事件流（支持 Last-Event-ID 续传）
curl -N http://127.0.0.1:3000/v1/runs/<run_id>/events          # 从头回放并跟随
curl -N "http://127.0.0.1:3000/v1/runs/<run_id>/events?after=3" # 只看 seq > 3

# 4) 取消
curl -s -X POST http://127.0.0.1:3000/v1/runs/<run_id>/cancel

# 5) 续聊：把 run 的 conversation_id 带上
curl -s http://127.0.0.1:3000/v1/runs \
  -H "Content-Type: application/json" \
  -d '{"conversation_id":"<conversation_id>","input":"继续"}'

# 6) 列表与过滤
curl -s "http://127.0.0.1:3000/v1/runs?conversation_id=<id>&status=completed&limit=20"
```

## 3. 与设计的差异与说明

1. **定位**：轻量异步封装，不是完整的 OpenAI Assistants / Runs 协议（没有 threads、assistant 对象、steps、tool 回调客户端执行、流式工具输出等）；只提供提交、轮询、SSE、取消、列表五种交互形态。`conversation_id` 即会话 id，与 chat completions 共享同一会话空间（同一个会话可交替用两种端点）。
2. **输入简化**：`input` 为纯文本或消息数组，都会折叠成一次 prompt 文本（同 chat completions 的拼接规则）；`assistant` / `tool` 消息不在 run 输入中处理，多轮历史以服务端会话为准。
3. **同步受理**：`POST /v1/runs` 会等待会话受理 prompt（`runtime.send` 的 ack）后再返回 202，因此返回时 run 已经是 `in_progress`（`queued` 只在持久化/重启语义中保留，正常 API 流程不会观测到）；模型/会话校验错误在提交阶段直接返回 4xx，不创建 run。
4. **`wait` 权限模式**：run 会挂起在 `awaiting_permission`，不会自动超时结束（除权限超时策略外）；自动化场景请用默认 `deny_ask` 或 `auto_allow`。`cancel` 会发送 `abort`，可取消挂起中的 run。
5. **事件缓冲**：事件只保存在内存（最多 5000 条/run），重启后不可回放；run 快照持久化在 `$AGENT_HOME/api/runs/`，无自动清理策略（数量多时需手工清理）。
6. **usage / output 口径**与 chat completions 保持一致（会话累计 usage 的增量；多段助手文本以 `\n\n` 连接；思考内容不进入 `output` 与 `message.delta`）。

## 4. 验证记录

### 4.1 单元测试（69 项）

- protocol 12（+1）：`CreateOpenAiRunInputSchema`（字符串 / 消息数组 / `instructions` / `metadata` / 宽松透传、空 `input` 被拒）与 `OpenAiRunSchema`（完整 run 对象、终态时间戳与错误字段）。
- runtime 48 / web 9：未变。

### 4.2 e2e 冒烟（193/193，`node e2e/smoke.mjs`）

在 ADR-007 的 180 项基础上新增 13 项：

- `POST /v1/runs` 返回 202、`run_<12hex>` id、`X-Run-Id` / `X-Conversation-Id` 响应头、`object: "run"`、`started_at`、默认 `deny_ask` 与空输出；轮询 `GET /v1/runs/:id` 到 `completed`，`output` 含预期回复、`usage` 非零、`completed_at` 有值且 `failed_at` / `cancelled_at` / `error` 为 `null`。
- run 持久化到 `$AGENT_HOME/api/runs/<id>.json` 且与 API 返回一致；对应 runtime 会话为 `idle` 且包含助手回复。
- `GET /v1/runs/:id/events` 返回 `text/event-stream`，事件带递增 `id`，首事件为 `run`，`message.delta` 拼接等于 `output`，以 `done`（`run_id` / `status: "completed"`）结尾并关闭；`?after=<seq>` 与 `Last-Event-ID` 均只回放更新的 `run` / `done`。
- 带 `conversation_id` + `instructions` + 消息数组的 run 续聊同一会话（快照 2 用户 + 2 助手），发给模型的最新用户文本包含 instructions 与用户消息。
- `GET /v1/runs` 列表过滤：`conversation_id` + `limit=1` 返回最新 run、全量含两个 run、`status=completed` 过滤有效。
- 错误：空 `input` / 缺失 `input` 400、未知模型 404 `model_not_found`、仅 system 输入 400 `invalid_messages`、未知会话 404 `conversation_not_found`、未知 run 的 GET / cancel / events 均 404 `run_not_found`。
- 默认 `deny_ask` 的 `CALL_MCP` run 完成且 `tool_calls` 记录 `{ name: "mcp__mock__echo_tool", is_error: true }`、输出含 `Permission denied`、会话无挂起权限且 `idle`；`auto_allow` 输出含 `echo:hi-mcp`、`is_error: false`，事件流含对应的 `tool started` / `tool completed`。
- `CALL_BASH_SLOW` + `auto_allow` 的 run 取消：取消前会话 `running`，`POST /v1/runs/:id/cancel` 返回 `cancelled` 与 `cancelled_at` / `completed_at`，轮询一致，会话回到 `idle` 且无挂起权限，事件流以 `done: cancelled` 结尾；对终态 run 再取消幂等（时间戳不变、`output: null`），同一会话随后可继续提交并完成新 run。
- 带 `AGENT_TOKEN` 的实例：`/v1/runs`（GET/POST）无 token 401 且为 OpenAI 认证错误体，带 Bearer 列表 200；启动前写入的非终态遗留 run 文件在启动后被标记 `failed` / `server_restarted`，同时出现在列表中。

### 4.3 演示服务实机验证（`node e2e/demo.mjs`）

- `POST /v1/runs` 返回 `202` 与 `in_progress` 的 run（`X-Run-Id` 一致）；轮询到 `completed`，`output` 为 `MOCK-REPLY: hello live runs api`，`usage` 为 `168` tokens；`GET /v1/runs/:id/events` 回放 `run × 3 → message.delta → run → done`。
- `CALL_BASH_SLOW` + `auto_allow` 的 run 在会话 `running` 时取消：返回 `cancelled`、`tool_calls` 记录失败的 bash，会话回到 `idle`；列表按最新在前返回 `cancelled` / `completed` 两条。

## 5. 未纳入 / 已知限制

- 未实现 OpenAI Assistants/Threads 完整对象模型、steps 列表、客户端工具回调、`/v1/runs/:id/submit_tool_outputs`；未实现 run 历史自动清理与跨重启事件回放。
- 每个 run 的进度事件基于 runtime 会话事件转换而来（`message.delta` 仅文本通道），工具参数/输出不出现在 SSE 中（只记录工具名与是否失败）。
- `metadata` 仅原样保存回显，不参与查询过滤；`wait` 权限模式需要人工在 Web 端确认或依赖权限超时。
- 并发：同一会话同时只允许一个活跃 run（第二个提交 409 `conversation_busy`）；不同会话可并行。
