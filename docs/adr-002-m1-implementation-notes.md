# ADR-002 · M1 实现说明与验收记录

- 状态：**已完成**
- 日期：2026-12-27
- 范围：Web 对话 MVP + 最小权限确认（设计文档 v0.3 第 11 节 M1）
- 内核：`@earendil-works/pi-coding-agent@1.12.0`（仅在 `packages/runtime/src/kernel/sdk.ts` 导入）
- 验证：单元测试 29 项通过；e2e 冒烟 41/41 通过（`node e2e/smoke.mjs`）；浏览器实测通过

---

## 1. 交付物

```
pi-agent-web/
├─ packages/
│  ├─ protocol/       @agent/protocol — zod schema + 类型（命令、事件、DTO、WS 帧）
│  ├─ runtime/        @agent/runtime  — AgentService：kernel 适配、EventHub、PermissionBroker、Sidecar
│  ├─ server/         @agent/server   — Fastify：REST + WS(/ws) + 静态托管 + AGENT_TOKEN 鉴权
│  └─ web/            @agent/web      — Vite 8 + React 19 + Zustand + Tailwind v4 + react-markdown/Shiki
├─ e2e/               mock-llm.mjs / smoke.mjs / demo.mjs / results.json
├─ spikes/m0/         M0 接缝验证（未改动）
└─ .claude/launch.json  本地浏览器预览用（启动 e2e/demo.mjs）
```

`kernel/sdk.ts` 是唯一 import pi SDK 的文件；其余 `runtime` 代码只依赖 `@agent/protocol`。

## 2. 运行方式

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 先构建 protocol/runtime/server，再并行起 `tsx watch` 服务端（:3000）与 Vite（:5173，代理 `/api`、`/ws`）。服务端 `AGENT_WORKSPACE` 默认取调用目录（`$INIT_CWD`） |
| `pnpm build && pnpm start` | 全量构建后单进程起服务（`node packages/server/dist/index.js`，默认 `127.0.0.1:3000`，同进程托管 `packages/web/dist`） |
| `pnpm test` | 三个包的 vitest 单元测试（protocol 5 / runtime 18 / web 6） |
| `pnpm e2e` | 对构建产物跑 41 项端到端冒烟（自带 mock LLM，全离线） |
| `node e2e/demo.mjs` | 本地演示：mock LLM + 临时 `AGENT_HOME`/`AGENT_WORKSPACE`，用于浏览器手工验证或 `.claude/launch.json` |
| `pnpm spike` | M0 接缝验证回归（升级 SDK 后重跑） |

环境变量（与设计 6.4 一致）：`PORT`、`HOST`、`AGENT_HOME`（默认 `~/.pi-web`）、`AGENT_WORKSPACE`（默认进程 cwd）、`AGENT_TOKEN`、`AGENT_DEFAULT_MODEL`、`LOG_LEVEL`。`$AGENT_HOME/config.json` 可放 `{ "defaultModel": "...", "permissions": { "allow": [...], "deny": [...] } }`。

真实模型：把凭据放进 `$AGENT_HOME/agent/auth.json` 或环境变量（沿用 pi-ai 约定），或在 `$AGENT_HOME/agent/models.json` 配置兼容端点；`GET /api/config` 会动态列出可用模型。M1 用 mock provider 验证，**真实供应商端到端尚未联调**（列入遗留）。

## 3. 实现要点（与设计文档的对应）

| 设计条目 | 实现 |
| --- | --- |
| 协议 5.2–5.4 | `packages/protocol/src/index.ts`：`SessionCommand`（prompt/steer/followUp/abort/permission.respond）、`SessionEvent`（14 种）、`ClientFrame`/`ServerFrame`、快照与 DTO；zod 校验 |
| EventHub（6.1） | 每会话单调 `seq`、长度 1000 环形缓冲、`message.delta` 50ms 合并（非 delta 事件前强制 flush）、`subscribe(afterSeq)` 返回 `{needSnapshot, replayed}`（缓冲覆盖不到时不给订阅、要求快照） |
| PermissionBroker（6.5 / A1） | 默认 allow `read/grep/find/ls`，其余一律 ask（含 `bash/write/edit/mcp__*`/自定义工具）；deny 列表支持 `*` 通配且优先级最高；ask 挂起 → 发 `permission.requested` → 等 `permission.respond` 或超时（默认 5 分钟，自动 deny）→ 发 `permission.resolved`；`abort` 会取消该会话所有挂起请求 |
| 权限门接入 | `kernel/sdk.ts` 的 `gateFactory` 作为 `extensionFactories` 内联扩展注册 `pi.on("tool_call")`，`await` 宿主决策；异常/拒绝 → `{ block: true, reason }`（fail closed） |
| 内核事件归一化（5.4） | `agent_start`→`run.started`；`message_update` 的 `text_delta`/`thinking_delta`→`message.delta`；`message_end(assistant)`→`message.completed`；`tool_execution_start/update/end`→`tool.started/updated/completed`；`agent_settled`→`usage.updated` + `run.completed`（`aborted`→aborted，`stopReason=error`→error） |
| Runtime 状态机（6.1） | 同会话同刻一个 run；运行中 `prompt` → `BUSY`；`steer`/`followUp` 仅在运行中可用；`abort` 取消待决权限并 `session.abort()`；`prompt` 命令立即 ack（`{accepted:true}`），结果走事件流；空闲会话懒加载（`SessionManager.open` + 同一套内联扩展） |
| 存储（第 8 节） | `$AGENT_HOME/agent/`（SDK `agentDir`：models.json、auth.json、settings.json、skills、mcp.json）；`$AGENT_HOME/sessions/`（`SessionManager.create(cwd, dir)`）；`$AGENT_HOME/sidecar/<sessionId>.jsonl`（run/tool/permission/usage/error 等遥测，不含消息正文）；`artifacts/` 与 `index.sqlite` 尚未启用（M2/M4） |
| 标题 | 服务端 `GET /api/sessions/:id` 从首个用户消息推导标题；`GET /api/sessions` 用 SDK `SessionInfo.name ?? firstMessage`；前端在首条消息到达时即时推导标题 |
| 鉴权（6.5） | 设置 `AGENT_TOKEN` 后：REST 要 `Authorization: Bearer`；WS 接受握手 `?token=` 或 Authorization 头（`onRequest` 钩子拦截 + 路由内兜底 `close(4401)`）。未设置时放行。前端把 token 存 `localStorage`，遇 401/4401 显示令牌输入页（TokenGate） |
| 前端（第 7 节） | React 19 + Vite 8 + Zustand + Tailwind v4 + react-markdown/remark-gfm + Shiki（按需动态加载）；纯函数 reducer（`state/reducer.ts`）负责流式拼接/工具状态/权限队列/中止收尾/去重；侧栏会话列表；聊天页时间线（用户气泡、助手 Markdown、思考折叠、工具卡片、压缩分隔条、权限卡片、错误条）；输入框（Enter 发送、Shift+Enter 换行、IME 兼容、运行中变"停止"）；自动贴底滚动 |

### 3.1 与设计/ADR-001 的差异与小发现

1. **`tool.started` 先于 `permission.requested`**：SDK 的事件顺序是 `tool_execution_start` → `tool_call` 钩子（权限门挂起）→ 执行 → `tool_execution_end`。因此界面在等待确认时已显示一张"执行中"的工具卡片，下方是权限卡片；被拒绝后卡片变"已拒绝"。
2. **新会话尚未落盘时不在 SDK 列表里**：`SessionManager.list()` 不返回还没有消息的空会话。`Runtime.listSessions()` 会把内存中活跃会话合并进列表；前端也会保留刚创建的空会话占位，直到首条消息后服务端列表可见。
3. **TypeScript 固定在 6.x**：npm 默认安装的 TypeScript 7 不提供编译器 API，`tsup --dts`（rollup-plugin-dts）无法生成声明文件，因此根依赖锁定 `typescript@^6.0.3`。
4. **`run.completed` 的 `runId` 可能为空**：若 `prompt()` 在 `agent_start` 之前就抛错，runtime 补发 `error` + `run.completed(stopReason=error, runId="")`，本轮 `run.started` 不会出现。
5. **中止后的持久化**：被中断的那轮不产生"完整助手消息"（半截流式内容只存在于前端，`run.completed` 时收尾为本地条目）；刷新后以 JSONL 为准。`tool.completed` 会带 `isError=true`、`content="Command aborted"`（来自 SDK）。
6. **`session.systemPrompt` getter 仍只反映基础提示词**（同 ADR-001 第 3 节），M1 没有依赖它做 UI。
7. **MCP 扩展未接入**：按里程碑计划放在 M3；M1 的 `DefaultResourceLoader` 只注册权限门内联扩展（项目 `.pi/skills` 会被自动发现，但 M1 没有技能管理 UI/API）。

## 4. 端到端验证（`e2e/smoke.mjs`，41 项）

对构建产物 `packages/server/dist/index.js` + 本地 OpenAI 兼容 mock 模型执行，全部通过：

- REST：`/api/health`、`/api/config`（workspaceId、动态模型列表、默认模型）；创建会话拒绝错误 `workspaceId`（400 `INVALID_COMMAND`）和未知模型（400 `MODEL_NOT_FOUND`）；新空会话立即出现在 `/api/sessions`。
- 对话与流式：WS 订阅 → `prompt` ack 先返回（`accepted`）→ 收到 `user.message, run.started, message.delta(thinking/text), message.completed, usage.updated, run.completed`；`seq` 严格递增；助手文本含 mock 回复；快照与事件 `lastSeq` 一致。
- 权限允许：`prompt` 触发 `permission.requested`（bash，带摘要）；等待期间快照 `runStatus=awaiting_permission` 且 `pendingPermissions=1`；再发 `prompt` 返回 `BUSY`；允许后 `tool.started/tool.completed`（输出含 `mock-bash-ok` 与 workspace 路径）、工作区产生副作用文件、模型看到工具输出、`permission.resolved(allow)`。
- 权限拒绝：拒绝后工具不执行（无副作用文件）、`tool.completed.isError=true` 且内容为 `Permission denied by user`、模型收到拒绝原因并作答。
- 停止：`abort` 在运行中的 `sleep 8` 工具期间 3ms 内以 `stopReason=aborted` 结束；随后同一会话可继续对话。
- 刷新 / 新客户端：快照包含所有轮次（含工具条目）；新 WS 从 `lastSeq` 订阅；`subscribe` 以更早 `afterSeq` 重放环形缓冲事件（`replayed>0, needSnapshot=false`）。
- 会话列表标题、sidecar JSONL 事件种类。
- 静态托管：`/` 返回构建后的 index.html；`/sessions/:id` SPA 回退；未知 `/api/*` 返回 JSON 404。
- 鉴权：设置 `AGENT_TOKEN` 后无 token 的 `/api/config` 返回 401；Bearer 通过；无 token 的 WS 被拒；`?token=` 的 WS 可订阅。
- 进程：`SIGTERM` 优雅退出（exit 0），无残留子进程/临时目录。

**浏览器实测**（`e2e/demo.mjs` + 内置浏览器）：首页 → 新建会话（侧栏即时出现）→ 发送普通消息（流式回复、思考折叠、标题更新）→ 触发 bash 权限卡 → 允许（卡片变"完成"并显示输出，模型给出最终回答）→ 拒绝（卡片"已拒绝"）→ 慢命令允许后点"停止"（卡片"失败 · Command aborted"，输入框恢复"发送"）→ 刷新页面历史完整恢复。界面与交互正常。

## 5. 未纳入 M1（按计划留到后续）

- M2：`allow_session`、策略配置文件/设置页、"本会话允许"、模型切换、上下文占用指示 + `/compact` + 压缩分隔条（时间线已能渲染 summary 条目）、斜杠命令面板（`/api/commands` 目前返回 `[]`）、重命名/归档（`PATCH`/`DELETE` 路由未加）、`needSnapshot` 之外的完整重连体验打磨、工具结果外置（`tool_result` 钩子已由 M0 验证，尚未接入 runtime）。
- M3：MCP（`createMcpExtension` + `direct/deferred/codemode` 配置）、Skills 管理页、回放页、`/fork`（`SessionManager.forkFrom`）。
- M4/M5：记忆、评测、自进化。
- 真实模型供应商联调（需要 API key；协议层与事件映射已由 mock 覆盖）。
- `pnpm dev` 只构建一次 protocol/runtime：修改这两个包后需要重新运行 `pnpm dev` 或 `pnpm build`（服务端 `tsx watch` 只监听 server 源码）。
