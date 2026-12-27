# ADR-001 · M0 接缝验证结论

- 状态：**已采纳**
- 日期：2026-12-27
- 验证对象：`@earendil-works/pi-coding-agent@1.12.0`（精确锁定）、`@earendil-works/pi-ai@1.12.0`、`@earendil-works/pi-agent-core@1.12.0`
- 运行环境：Node v22.22.3、pnpm 11.4.0、macOS
- 验证代码：`spikes/m0/`（`spike.mjs`、`mock-openai-server.mjs`、`mock-mcp-server.mjs`、`seam-extension.mjs`）
- 结果记录：`spikes/m0/results.json`、`spikes/m0/spike.log`
- 复现方式：`cd spikes/m0 && PI_OFFLINE=1 node spike.mjs`（全离线，不需要 API key）
- 结果：**48 / 48 项检查通过**

---

## 0. 背景与方法

M0 的目标是在写任何业务代码前，验证 v0.2 设计赖以成立的五个接缝是否真实可用：

| 接缝 | 问题 |
| --- | --- |
| S1 无头运行 | 能否不启 TUI、进程内 `createAgentSession()` 跑完任务并拿到流式事件 |
| S2 隔离 | `agentDir` / 技能目录 / MCP 配置 / 系统提示词能否按会话隔离覆盖 |
| S3 逐轮拦截 | 工具调用前能否否决、工具结果能否改写、请求前能否注入内容 |
| S4 回放素材 | 会话 JSONL 是否记全；能否用本地 mock provider 驱动 |
| S5 自定义条目 | 能否写入自定义条目，并可靠关联 `entryId` |

验证方式：

- 不依赖任何真实模型供应商：本地起一个 OpenAI Chat Completions 兼容的 mock 服务（`mock-openai-server.mjs`），通过 `agentDir/models.json` 注册成自定义 provider `mockllm/mock-1`（`api: "openai-completions"`，`apiKey` 为占位值，`baseUrl` 指向 `127.0.0.1`）。它根据最后一条用户消息决定返回文本还是工具调用，并记录收到的完整请求体。
- 所有会话、技能、MCP 配置都建在临时目录里（`agentDir`、`workspace` 各自隔离），不触碰 `~/.pi`。
- 权限门、注入、改写、自定义工具、自定义条目全部通过 `DefaultResourceLoader({ extensionFactories: [...] })` 的**内联扩展**实现（`seam-extension.mjs`）。
- MCP 用一个手写的最小 stdio JSON-RPC 服务（`mock-mcp-server.mjs`），经项目 `.pi/mcp.json` 配置。

---

## 1. 结论总表

| 接缝 | 结论 | 关键依据 | 对设计的影响 |
| --- | --- | --- | --- |
| S1 无头运行 | **通过** | `createAgentSession()` 返回 `{ session, extensionsResult, modelFallbackMessage }`；`session.subscribe()` 收到 `agent_start → turn_start → message_start → message_update(thinking/text deltas) → message_end → tool_execution_* → turn_end → agent_end → agent_settled`；`prompt()` 在 run 结束时 resolve | 事件归一化改为围绕 `session.subscribe()`；最终空闲用 `agent_settled` 而不是 `agent_end` |
| S2 隔离 | **通过** | `agentDir`、`cwd`、`modelRuntime`、`settingsManager`、`resourceLoader`、`sessionManager` 均可按会话传入；`models.json` 自定义 provider 生效；项目 `.pi/skills` 与 `agentDir/skills` 均被发现且只注入 name/description；两个会话可在同一进程**并发**运行且不串扰；MCP 工具按会话注册 | 多会话同进程可行；一实例一项目的约束保留，但协议里预留的 `workspaceId` 将来可放开为多项目 |
| S3 逐轮拦截 | **通过** | `tool_call` 钩子对内置工具、自定义工具、MCP 工具一视同仁：可 `return { block: true, reason }` 阻止执行（无副作用，拒绝原因作为工具错误回填给模型）；`tool_result` 可改写结果（改写后的内容才被持久化并发送给模型）；`context` 可注入消息；`before_agent_start` 可改系统提示词；`before_provider_request` 可读取并替换完整请求体 | 权限门 = 内联扩展的 `tool_call` 钩子（不再需要"包装工具"回退）；工具结果外置 = `tool_result`；记忆召回注入 = `context` |
| S4 回放素材 | **通过** | 会话 JSONL v3：`session` 头（`version/id/cwd`）+ 树形条目（`id/parentId/timestamp`）；`system` 消息记录完整 `sections`（preamble/tools/rules/docs/skills/model/cwd）与 `toolsAdded`；`assistant` 消息含 `provider/model/api/usage/stopReason/thinkingLevel/durationMs` 与 `thinking`（带 `thinkingSignature`）/`text`/`toolCall` 块；`toolResult` 含 `toolCallId/toolName/content/isError/durationMs`；`SessionManager.open()` 恢复后 23/23 条消息一致、sessionId 不变、续聊时完整历史回放给 provider | 会话文件可作为唯一事实来源；离线回放/评测可以直接在 mock provider 上跑；真实供应商仍需另做一次联调 |
| S5 自定义条目 | **通过（有一处 API 细节）** | `pi.appendEntry(customType, data)` 写入 `{"type":"custom","customType":...,"data":...}`，**返回 `void`**；要拿 id 用 `ctx.sessionManager.appendCustomEntry(customType, data)`（同步返回 id，已验证与 JSONL 一致），或监听 `entry_appended` 事件；`turn_end` 边界钩子给出 `messageEntryId` 与 `toolResultEntryIds`（11 轮共 16 个 id 全部存在于 JSONL）；`toolCallId` 可把 `tool_execution_*`/钩子事件关联到 `toolResult` 条目 | sidecar 关联方案确定：对话消息用 `turn_end` 的 entry id + `toolCallId`；扩展自写条目用 `ctx.sessionManager.appendCustomEntry` |

---

## 2. 逐条结论

### S1 · 无头运行与事件流

**验证结果**：通过。

- 入口：`createAgentSession(options)`，返回 `{ session, extensionsResult, modelFallbackMessage }`（不是单个 session）。
- 必须显式调用 `await session.bindExtensions({})` 才会触发 `session_start`（MCP 连接等依赖它；见 SDK 包内 `docs/sdk.md` 示例 14）。
- `session.prompt(text)` 在 run 结束时 resolve；`session.messages` 可取全部消息。
- `session.subscribe(listener)` 实际收到的事件（本次观测）：
  `agent_start`、`turn_start`、`message_start`、`message_update`、`message_end`、`tool_execution_start/update/end`、`turn_end`、`entry_appended`、`agent_end`、`agent_settled`。
- `message_update.assistantMessageEvent.type` 观测到：`thinking_start`、`thinking_delta`、`thinking_end`、`text_start`、`text_delta`、`text_end`（工具调用参数流还应有 `toolcall_*` 子事件，未单独断言）。
- `agent_end` 带 `willRetry`，**不是最终空闲信号**；自动重试、自动压缩重试、排队消息之后仍可能继续。最终空闲用 `agent_settled`（带 `aborted`）。
- 相关 API 都在（来自类型声明，未逐一运行）：`session.steer()` / `session.followUp()` / `session.abort()` / `session.waitForIdle()`；运行中直接 `prompt()` 不带 `streamingBehavior: "steer" | "followUp"` 会被拒绝而不是猜测。

**影响**：`runtime` 的 `SessionRuntime` 状态机的"结束"以 `agent_settled` 为准；`prompt` 命令在 `running` 状态下返回 `BUSY` 或显式转成 `followUp`/`steer`。

### S2 · 配置隔离

**验证结果**：通过（附三个注意点）。

已验证：

- 模型：`ModelRuntime.create({ modelsPath, authPath, allowModelNetwork: false })` 读取隔离的 `models.json`，`getModel("mockllm", "mock-1")` 返回可用模型；`createAgentSession({ model, modelRuntime, ... })` 直接使用。
- 技能：`<workspace>/.pi/skills/<name>/SKILL.md` 与 `<agentDir>/skills/<name>/SKILL.md` 都被 `DefaultResourceLoader` 发现；系统提示词里只有 `name` + `description`，不包含正文（渐进披露成立）；第二个会话（各自 `workspace`/`agentDir`/`resourceLoader`）只看到自己的技能。
- 系统提示词：`before_agent_start` 返回 `{ systemPrompt }` 对**该次请求**生效（mock 收到的请求体里带标记）；但 `session.systemPrompt` getter 不反映这个 per-run 改写，只返回基础提示词——UI/测试验证要看请求体或 `ctx.getSystemPrompt()`，不能只看 getter。
- 并发：同一进程里两个隔离会话同时 `prompt()`，各自请求各自拿到自己的系统提示词与注入内容，无串扰。
- `cwd`：`createAgentSession({ cwd })` 让内置工具（`bash`、`write`）落在该目录（`echo` 的 `pwd` 与 `write` 写出的文件均在 workspace）。
- MCP：SDK 会话默认不加载 MCP。`DefaultResourceLoader({ extensionFactories: [createMcpExtension()] })` + `session.bindExtensions({})` 后，读取 `<workspace>/.pi/mcp.json`（及 `agentDir/mcp.json`），以 `mcp__<server>__<tool>` 注册工具（实测 `mcp__mock__echo_tool` 可在第一次请求就被声明并成功调用）；不注册 MCP 扩展的会话没有这些工具。
- 模型/工具声明：请求体 `tools` 为 `read,bash,edit,write,remember,mcp__mock__echo_tool`（默认内置工具 + `pi.registerTool` 自定义工具 + MCP 工具）。

注意点：

1. **项目信任默认是"信任"**：`DefaultResourceLoader.reload()` 不传 `resolveProjectTrust` 时，项目 `.pi/skills` 会被加载；传 `{ resolveProjectTrust: async () => false }` 才不加载。`resolveProjectTrust` 是 `reload()` 的参数，不是构造函数参数。→ 信任决策归宿主（我们的 runtime）所有，必须显式传。
2. **MCP 工具暴露级别**：`direct` 才会直接在请求里声明工具；默认是 `codemode`，另有 `deferred`（需 `tool_search` 发现）与 `hidden`，并支持 `toolExposure` 按工具名/通配符覆盖（见 SDK `docs/mcp.md`）。使用 `codemode`/`deferred` 时还需把 `createCodemodeExtension()` / `createToolSearchExtension()` 加进 `extensionFactories`，并在 settings 里启用（SDK 示例 14）。本次只实测了 `direct`，懒加载接线留到 M3。
3. 全局目录是 `agentDir`（默认 `~/.pi/agent`，可被 `PI_CODING_AGENT_DIR` 改）：`skills/`、`mcp.json`、`models.json`、`auth.json`、`sessions/` 都在其下。会话目录可用 `SessionManager.create(cwd, customSessionDir)` 指到我们自己的 `AGENT_HOME/sessions`（已验证）。

### S3 · 逐轮拦截

**验证结果**：通过，扩展钩子全部够用。

| 需求 | 钩子 | 实测 |
| --- | --- | --- |
| 工具调用前否决 | `tool_call`（可 block） | 内置 `bash`、自定义 `remember`、MCP `mcp__mock__echo_tool` 均进入钩子；`return { block: true, reason }` 后命令未执行（文件未创建），拒绝原因作为工具结果回填给模型并出现在下一次请求的 `tool` 消息里 |
| 改写工具入参 | `tool_call` 中就地修改 `event.input` | 文档保证（本次仅读取未修改） |
| 改写工具结果 | `tool_result`（返回 patch） | `bash` 结果被改成 `[rewritten-by-tool_result] …`；改写后的文本既发给模型也写进 JSONL；被 block 的调用不触发 `tool_result` |
| 每轮注入上下文 | `context`（返回 `{ messages }`） | 追加的 `MEMORY-INJECT:…` 消息出现在每一次 provider 请求里，且不写进会话历史 |
| 改系统提示词 / 注入持久消息 | `before_agent_start`（返回 `{ systemPrompt, message? }`） | per-run 系统提示词改写生效于请求体 |
| 读取 / 替换完整请求体 | `before_provider_request` | 返回新对象替换 payload 生效（mock 收到 `temperature: 0.42`）；另有 `before_provider_headers`、`after_provider_response`、`provider_stream_event` |
| 替换最终消息 | `message_end`（返回 `{ message }`） | 文档保证，未实测 |

**决策**：权限门做成 `runtime` 里的**内联扩展**（`extensionFactories`），不放进项目 `.pi/extensions`，避免被工作区里的文件替换或绕过；`tool_call` 处理器里 `await` 宿主的异步决策（WebSocket 往返），拒绝时 `block: true`。权限门是策略/体验门，不是沙箱（扩展与工具都在同一进程权限下运行，SDK 安全文档明确说明）。

### S4 · 会话记录与离线回放

**验证结果**：通过。

一次包含多轮工具调用的会话，其 JSONL（v3）结构实测：

```
{"type":"session","version":3,"id":"<uuid>","cwd":"<workspace>"}
{"type":"model_change","id","parentId","provider":"mockllm","modelId":"mock-1"}
{"type":"thinking_level_change",...,"thinkingLevel":"medium"}
{"type":"message",...,"message":{"role":"system","sections":{"preamble","tools","rules","docs","skills","model","cwd"},"toolsAdded":[...]}}
{"type":"message",...,"message":{"role":"user","content":[{"type":"text","text":"..."}]}}
{"type":"message",...,"message":{"role":"assistant","provider":"mockllm","model":"mock-1","api":"openai-completions",
  "content":[{"type":"thinking","thinking":"...","thinkingSignature":"reasoning_content"},{"type":"toolCall","id":"call_…","name":"bash","arguments":{...}}],
  "usage":{"input":123,"output":45,"reasoning":0,"totalTokens":168,"cost":{...}},"stopReason":"toolUse","thinkingLevel":"medium",...}}
{"type":"message",...,"message":{"role":"toolResult","toolCallId":"call_…","toolName":"bash","content":[…],"isError":false,"durationMs":5,...}}
{"type":"custom",...,"customType":"sidecar-m0","data":{...}}
```

- `SessionManager.open(sessionFile, sessionDir)` 恢复后：`sessionId` 不变、消息数 23/23、继续 `prompt()` 时旧历史全部进入请求体；新会话的扩展状态（系统提示词标记、记忆注入）来自新的 loader，不与旧会话共享。
- 离线 mock：本地 OpenAI 兼容服务 + `models.json` 自定义 provider 可以让整个 SDK 闭环（含工具调用）离线运行；这正是后续评测/回放/E2E 想要的内核。`before_provider_request` 提供了录制/替换完整请求体的位置。
- 未在本次实现：按录制响应逐条回放（counterfactual replay）。可选的实现路径有 `pi.registerProvider` 自定义 `streamSimple`、或在更上层注入 `streamFn`；留到 M3/M5 做回放页与评测时再验证。

### S5 · 自定义条目与 entryId 关联

**验证结果**：通过（记录一处 API 细节）。

- `pi.appendEntry(customType, data)`：写入 JSONL 的 `custom` 条目（不进入 LLM 上下文），但**返回 `void`**，拿不到 id。
- `ctx.sessionManager.appendCustomEntry(customType, data)`：同步返回条目 id；实测与 JSONL 中的 `custom` 条目 id 一致。
- `entry_appended` 会话事件：只在扩展主动追加类条目（`custom`、`usage`、`context_edit`、边界草稿等）时触发；**普通 `message` 条目不会触发**（本次 6 次全是自定义条目）。因此不能用它跟踪每条消息。
- `turn_end` 边界钩子（`pi.on("turn_end")`）提供 `messageEntryId` 与 `toolResultEntryIds`——助手消息与工具结果消息落库后的精确 id；11 个 turn 的 16 个 id 全部能在 JSONL 里找到。
- 工具执行事件与钩子里的 `toolCallId` 与 JSONL 中 `toolResult.message.toolCallId` 一一对应。
- `pi.appendEntry` 在 `agent_settled` 里被调用 6 次（每次 settle 一次）——写自己的扩展时要注意只追加一次。

**决策（sidecar 关联方案）**：

- 对话正文只认 JSONL；sidecar 不复制消息正文。
- 每条 sidecar 记录带 `sessionId`；与工具相关用 `toolCallId` 关联；需要精确到消息条目时用 `turn_end` 的 `messageEntryId` / `toolResultEntryIds`；自研扩展写自有状态用 `ctx.sessionManager.appendCustomEntry()` 拿同步 id。

---

## 3. 与 v0.2 设计文档的差异（已同步到 v0.3）

1. **包名与版本**：`@mariozechner/pi-coding-agent@0.73.1` 已被 npm 标记为 deprecated，提示迁往 `@earendil-works/pi-coding-agent`；新 scope 当前版本 `1.12.0`，文档与类型以它为准。旧文档里的 `@badlogic/...` 也已过时。
2. **Node 版本**：SDK `engines.node >= 22.19.0`（v0.2 写的是 Node 22 LTS，需要 22.19+）。
3. **`createAgentSession` 返回形状**：`{ session, extensionsResult, modelFallbackMessage }`，`session` 是 `AgentSession`。
4. **订阅接口**：统一是 `session.subscribe()`（`AgentSession` 自己有 `agent` 属性，但不需要再分别订阅 `.agent` / `.pi`）。
5. **最终空闲事件**：用 `agent_settled`，不是 `agent_end`；`agent_end.willRetry` 表示可能继续。
6. **运行中发送**：`session.prompt()` 在 streaming 时必须带 `streamingBehavior`，否则拒绝；有 `steer()` / `followUp()`。
7. **MCP 需要显式接入**：SDK 会话不自动加载 MCP；把 `createMcpExtension()` 放进 `extensionFactories` 并 `await session.bindExtensions({})`。`mcp.json` 读取 `<cwd>/.pi/mcp.json` 与 `<agentDir>/mcp.json`。工具暴露有 `direct / deferred / codemode / hidden` 与 `toolExposure` 通配符，懒加载是内建的（`codemode` 默认）。
8. **项目信任**：`DefaultResourceLoader.reload({ resolveProjectTrust })` 由宿主决定；不传则默认信任。我们的 runtime 对配置的 `AGENT_WORKSPACE` 显式传 `true`。
9. **技能/全局目录**：`agentDir` 下的 `skills/`、`mcp.json`、`models.json`、`auth.json`；对应到 `AGENT_HOME` 布局时，`agentDir = $AGENT_HOME/agent`，会话目录用 `SessionManager.create(cwd, $AGENT_HOME/sessions)` 指定。
10. **`session.systemPrompt` getter** 不含 per-run 的 `before_agent_start` 改写；要验证实际生效的提示词看注入的 provider 请求或 `ctx.getSystemPrompt()`。
11. **回放**：回放数据源（JSONL v3）确认可用；离线 mock provider 已证明可按需接管模型；`before_provider_request` 可替换请求体。回放适配器本身在 M3 再实现。

---

## 4. 决议

| 编号 | 决议 |
| --- | --- |
| A1 | 权限门 = 内联扩展 `pi.on("tool_call")`，`await` `PermissionBroker` 的决策，拒绝时 `{ block: true, reason }`；fail closed；不依赖项目 `.pi/extensions` |
| A2 | 工具结果外置/截断 = `pi.on("tool_result")` 返回 `{ content }` 补丁 |
| A3 | 记忆等上下文注入 = `pi.on("context")`（每请求，非持久）；需要持久的用 `before_agent_start` 的 `message` 或 `ctx.sessionManager.appendCustomEntry` + 下次 `context` 读取 |
| A4 | 测试与后续评测统一用本地 OpenAI 兼容 mock provider（`models.json` 自定义 provider），不花 token；真实供应商首次联调列入 M1 遗留项 |
| A5 | sidecar 关联：`turn_end` 的 `messageEntryId` / `toolResultEntryIds` + `toolCallId`；自写条目用 `ctx.sessionManager.appendCustomEntry` 同步拿 id |
| A6 | 信任：runtime 显式 `reload({ resolveProjectTrust: async () => true })` 信任 `AGENT_WORKSPACE`（用户配置的单一工作区）；界面/文档注明其后果（项目 `.pi/extensions`、`.pi/mcp.json` 会被加载） |
| A7 | 依赖：`@earendil-works/pi-coding-agent`、`pi-ai`、`pi-agent-core` 全部精确锁定 `1.12.0`；所有 SDK import 限制在 `runtime/src/kernel/` |

---

## 5. 遗留验证项（后续里程碑）

- 真实模型供应商端到端（需要用户配置 key 或网关）；验证 thinking 灰度、usage 计费字段、429/重试事件。
- 流式运行中的 `steer` / `followUp` / `abort` 行为与事件序列。
- 权限门的异步等待（WS 往返、超时自动拒绝）与 `abort` 的竞态。
- `session.compact()`、`session.setModel()`、`SessionManager.forkFrom()`、`navigateTree()` 的行为与事件（`compaction_start/end`）。
- MCP `deferred` / `codemode` + `tool_search` 的接线，以及 `mcp.json` 的 `enabled/exposure` 热更新。
- `context` 注入对 prompt cache 命中的影响（用 `before_provider_request` 对比请求体）。
- 长会话 / 大工具输出下 `tool_result` 改写与截断的外部化（artifact store）。
- 进程退出与 `session.dispose()` 对 MCP 子进程的回收（本次运行无残留进程，但服务端仍需显式清理与测试）。
