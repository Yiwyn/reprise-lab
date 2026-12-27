# ADR-003 · M2 实现说明与验收记录

- 状态：**已完成**
- 日期：2026-12-27
- 范围：日常可用（设计文档 v0.4 第 11 节 M2）——权限完善、模型切换、上下文占用 + `/compact` + 压缩分隔条、斜杠命令面板、会话重命名/归档、断线重连与 needSnapshot、错误态与重试、设置页
- 内核：`@earendil-works/pi-coding-agent@1.12.0`（仍仅在 `packages/runtime/src/kernel/sdk.ts` 导入）
- 验证：单元测试 37 项通过（protocol 7 / runtime 21 / web 9）；e2e 冒烟 81/81 通过（`node e2e/smoke.mjs`）；浏览器实测通过

---

## 1. 交付物（相对 M1 的增量）

| 层 | 文件 | 内容 |
| --- | --- | --- |
| protocol | `src/index.ts`、`test/schemas.test.ts` | `PermissionDecision` 增加 `allow_session`；`PermissionPolicy` / `UsageInfo` / `UpdateSessionInput` / `UpdateSettingsInput`；`RuntimeConfig.permissions`；`SlashCommandInfo.argumentHint`；`SessionSnapshot.usage`；新命令 `setModel` / `compact` / `setTitle` / `slash`；新事件 `compaction.started` / `compaction.completed`；`usage.updated` 增加 `contextTokens/contextWindow/contextPercent`；`session.updated` 增加 `model` |
| runtime | `kernel/sdk.ts` | 映射 `compaction_start/end`；`getUsage()`（`getSessionStats().tokens/cost` + `getContextUsage()`）；`setModel` / `setTitle`（`setSessionName`，写入 `session_info` 条目）/ `compact` / `sessionName` |
| runtime | `permissions/broker.ts` | 会话级 `allow_session` 白名单（按 `sessionId + tool`）；`setPolicy/getPolicy` 动态策略；`forgetSession`（归档/销毁时清除） |
| runtime | `events/event-hub.ts` | `subscribe` 在 `afterSeq > 当前 seq`（如服务端重启后客户端 seq 超前）时也返回 `needSnapshot: true` |
| runtime | `runtime.ts`、`types.ts`、`sidecar/writer.ts` | 读写 `$AGENT_HOME/config.json`；`updateSettings`；`updateSession` / `archiveSession`；`slash` 分发（/compact、/rename、/model）；快照带 `usage` 与真实标题（`sessionName ?? 推导`）；sidecar 记录 compaction 事件 |
| server | `src/app.ts`、`src/index.ts` | `PATCH/DELETE /api/sessions/:id`、`GET/PUT /api/settings`；环境变量 `AGENT_RING_SIZE`、`AGENT_PERMISSION_TIMEOUT_MS`；`config.json` 由 runtime 统一读取/持久化（env `AGENT_DEFAULT_MODEL` 仍最高优先） |
| web | `api.ts`、`ws.ts`、`i18n/zh.ts`、`state/reducer.ts`、`state/sessionStore.ts` | 新 API 封装；`compact` 命令 180s 超时；reducer 处理 compaction、context usage、`session.updated{title,model}`，状态新增 `compacting` |
| web | `components/` | `PermissionCard` 增加「本会话内允许」；`Composer` 斜杠命令面板（`/` 过滤、↑↓ 选择、Enter/Tab 执行、Esc 关闭）；`ContextMeter`（SVG 占用环）；`Timeline` 错误条增加「重试上一条」；`Sidebar` 重命名/归档按钮 + 设置入口 |
| web | `pages/ChatPage.tsx`、`pages/SettingsPage.tsx`、`App.tsx` | 顶栏模型选择器、压缩按钮、占用环、压缩中指示；重连改为事件级续传（失败再快照）；设置页（默认模型、allow/deny 策略、运行信息），路由 `/settings` 与 `/settings/:section` 别名 |
| e2e | `mock-llm.mjs`、`smoke.mjs`、`demo.mjs` | mock 增加第二模型、压缩摘要请求识别（`<conversation>`）、`TRIGGER_ERROR_ONCE` 首次 500；smoke 从 41 项扩到 81 项；demo 增加 mock-2 与测试用 `settings.json` |

## 2. 行为约定与实现要点

### 2.1 权限完善

- **`allow_session` 语义（澄清并更新设计 6.5）**：授权缓存在 runtime 进程内、按会话隔离、以工具名为粒度（不含参数模式）。**刷新页面/重连不会失效**（授权在服务端会话对象里，不在浏览器）；**归档会话、服务 dispose、服务端重启后失效**。每次调用仍先看策略：**deny 策略优先于会话授权**，allow 策略直接放行，ask 才查会话授权。`abort` 只取消挂起请求，不清除会话授权；归档/销毁调用 `broker.forgetSession()` 一并清除。
- **策略动态更新**：`PUT /api/settings` 更新 `PermissionBroker` 策略立即生效（无需重启），同时写入 `$AGENT_HOME/config.json`（保留文件中未知字段）。
- **超时自动拒绝**：`AGENT_PERMISSION_TIMEOUT_MS` 可调（默认 5 分钟），超时 settle 为 `deny` 并发 `permission.resolved`。
- UI 权限卡三按钮：允许 / 本会话内允许 / 拒绝；提示文案说明了本会话授权的失效时机。

### 2.2 模型切换

- `setModel { provider, modelId }`：空闲时校验 `kernel.hasModel()`（否则 `MODEL_NOT_FOUND`）→ `session.setModel(model)`（SDK 会向 JSONL 追加 `model_change` 条目并切换 thinking level，`persist` 保持 false：只影响当前会话）→ 发 `session.updated { model }`。
- 运行/压缩中切换返回 `INVALID_STATE`。新会话默认模型来自设置（见 2.6）。
- 顶栏 `select` 列出 `config.models`（若当前会话模型不在列表会补一项）；切换后下一条消息的 provider 请求即使用新模型（e2e 断言 mock 收到的 `model === "mock-2"`）。

### 2.3 上下文占用与 `/compact`

- **占用数据**：`usage.updated` 的 `inputTokens/outputTokens/totalTokens/cost` 改为 `session.getSessionStats()` 的**累计值**；新增 `contextTokens/contextWindow/contextPercent` 来自 `session.getContextUsage()`。快照 `usage` 同步。
- **压缩后占用为空**：SDK 在手动压缩后、下一次模型响应前 `getContextUsage()` 返回 `tokens: null, percent: null`（e2e 实测 `{"contextTokens":null,"contextPercent":null}`），前端占用环显示 `--`，下一条回复后恢复。这是 SDK 语义，不做前端估算。
- **`compact` 命令**：空闲时可用（运行/压缩中 `INVALID_STATE`），ack 在压缩真正结束后返回（`{ accepted: true, summary }`）；过程中事件流先发 `compaction.started { reason: "manual" }` → `compaction.completed { reason, aborted, summary?, tokensBefore?, tokensAfter?, errorMessage? }` → `usage.updated`。失败时（如会话太小 / 已压缩）SDK 也发 `compaction.completed{ errorMessage }`，runtime 再以 `KERNEL_ERROR` 拒绝 ack。前端对 compact 命令的 WS 请求超时放宽到 180s（真实模型摘要可能较慢）。
- **摘要落库**：压缩由 SDK 写入会话 JSONL 的 `compaction` 条目；`entries` 视图映射为 `author: "summary"`，时间线渲染为压缩分隔条（可展开）。实时场景下 `compaction.completed{summary}` 由 reducer 追加本地 summary 条目，刷新后以快照为准（位置可能在压缩后保留的最近消息之前）。
- **自定义指令**：`compact { instructions }` 透传给 SDK `session.compact(customInstructions)`（e2e 断言摘要请求体包含指令文本）。
- 自动压缩（threshold/overflow）的 `compaction_start/end` 已同样映射并会推送给客户端。

### 2.4 斜杠命令面板

- 服务端内置命令（`GET /api/commands` 返回 `name/description/argumentHint`）：
  - `/compact [指令]`：无参数或可选指令；面板选中即执行（`argumentHint` 以 `[` 开头的视为可选参数）。
  - `/rename <新标题>`：等价 `setTitle`；面板选中填入 `/rename ` 等待输入参数。
  - `/model <provider/modelId>`：等价 `setModel`；参数必须含 `/`。
- WS 命令 `slash { name, args? }` 在 runtime 内分发到对应内部命令并复用同一套校验；未知命令返回 `INVALID_COMMAND`。
- 前端只把**已注册命令**（`/api/commands`）当斜杠命令执行，其余 `/` 开头的文本按普通 prompt 发送，避免 `/path` 之类误吞。面板支持输入过滤、↑/↓、Enter/Tab、Esc 关闭、鼠标点选。

### 2.5 会话重命名与归档

- `PATCH /api/sessions/:id { title }` → `runtime.updateSession()`：校验非空（zod trim 1..120）→ `session.setSessionName()`（SDK 追加 `session_info` 条目）→ 发 `session.updated { title }` → 返回 `SessionInfo`。SDK 的 `SessionManager.list()` 会优先取 `info.name`，快照标题取 `sessionName ?? 首条用户消息`。
- `DELETE /api/sessions/:id` → `runtime.archiveSession()`：取消挂起权限并清除本会话 `allow_session` → dispose SDK 句柄 → 销毁 EventHub 通道 → flush sidecar → 会话 JSONL 移到 `$AGENT_HOME/sessions/archive/`，sidecar 移到 `$AGENT_HOME/sidecar/archive/`。归档后 `GET/PATCH/DELETE/subscribe` 均返回 `SESSION_NOT_FOUND`，`GET /api/sessions` 不再列出。M2 不提供归档列表/恢复 UI（文件可手工移回 `sessions/`）。
- UI：侧栏每个会话有 ✎ 重命名 / ✕ 归档按钮（原生 `prompt`/`confirm`）；归档当前会话后跳回首页。

### 2.6 设置页与配置文件

- `GET /api/settings` 与 `GET /api/config` 返回同一结构（含 `permissions`）；`PUT /api/settings` 接受 `{ defaultModel?: string|null, permissions?: { allow, deny } }`。
- 优先级：`AGENT_DEFAULT_MODEL` 环境变量 > `$AGENT_HOME/config.json` 的 `defaultModel` > 首个可用模型；`defaultModel: null` 表示恢复运行时默认（kernel 初始默认）。`defaultModel` 更新只影响**之后新建的会话**，已有会话不变。
- runtime 启动时自己读取 `config.json`；`updateSettings` 校验模型（`MODEL_NOT_FOUND`）→ 更新内存设置与 broker 策略 → 写回 `config.json`（写失败回滚内存）。文件中的未知键会保留。
- 前端 `/settings`（及 `/settings/:section` 别名，覆盖设计的 `/settings/models`、`/settings/permissions`）在一个表单里编辑默认模型、allow 列表、deny 列表（每行或逗号分隔，去重），保存后即时更新全局 config 并显示「设置已保存」。

### 2.7 断线重连与 needSnapshot

- 客户端重连流程：WS 重新连上后（`sawDisconnect`）优先发 `session.subscribe { afterSeq: store.lastSeq }`：
  - 服务端若有缓冲覆盖 → ack `{ needSnapshot: false, replayed }`，补发事件经 reducer 按 `seq` 去重续接（不重新拉快照、不丢不重）；
  - 若 `needSnapshot: true`（ring 覆盖不到，或 `afterSeq > hub.seq` 如服务端重启）→ 回退为「拉快照 → 用快照 `lastSeq` 重新订阅」。
  - 重连期间新事件/再次断线用 `pendingResume` 串行化，避免订阅竞态。
- `EventHub.subscribe` 新增 `afterSeq > seq` → `needSnapshot`（修复服务端重启后客户端 seq 超前导致永远忽略新事件的隐患）。
- 服务端环境变量 `AGENT_RING_SIZE` 可调 ring 大小（e2e 用 5 验证 needSnapshot 分支）。

### 2.8 错误态与重试

- 模型调用失败（如 provider 5xx）→ `run.completed { stopReason: "error", error }` → 时间线错误条；空闲时显示「重试上一条」，点击重发最后一条用户消息并清除错误。另保留「关闭」。
- 顶栏模型切换 / 压缩失败若没有由事件带出错误，则在顶栏下方显示一条可关闭的错误条。
- e2e 用 `TRIGGER_ERROR_ONCE` 场景（mock 首次返回 HTTP 500，重发成功）验证：模型失败产生 `run.completed(error)`、重发同文本成功（e2e 的 demo/smoke 将 SDK `retry.enabled` 设为 false，避免 SDK 自动重试掩盖错误态）。

### 2.9 设置页之外的 UI 细节

- 顶栏：`☰ 标题 | pending 徽标 | 压缩中指示 | ContextMeter 占用环 | tokens 累计（md+） | 压缩按钮 | 模型选择器`。
- 占用环按百分比染色（≥70% warning，≥90% danger），`title` 显示 `tokens / window`。
- 侧栏底部：设置入口 + 连接状态；会话行 hover 显示 ✎/✕。

## 3. 与设计的差异与说明

1. **`allow_session` 失效时机**：设计 M2 验收写「刷新/重连后失效」，与 6.5「会话内存、dispose 即失效」有歧义。实现按 6.5：授权在服务端会话对象内存中，刷新/重连仍有效，归档/dispose/服务重启失效；设计文档同步改为该表述。
2. **`usage.updated` 字段名**：设计表格写 `contextLimit, percent`，实现为 `contextTokens, contextWindow, contextPercent`（并保留 M1 的累计 token 字段），快照 `usage` 同构。设计文档已同步。
3. **设置路由**：实现用单一 `/settings` 页 + `/settings/:section` 别名（模型与权限在同一页的分区），未按设计拆成两个独立页面；设置页写入 `$AGENT_HOME/config.json`。
4. **`slash` 命令**：设计 5.2 未列出该命令；为了让斜杠命令由服务端 CommandRegistry 执行（D7），新增 `SessionCommand { type: "slash", name, args? }`，客户端仍只渲染 `/api/commands` 清单。
5. **压缩错误的双重信号**：失败时既有 `compaction.completed{ errorMessage }` 事件，也有 `compact`/`slash compact` 的 ack 失败 `KERNEL_ERROR`；前端优先展事件错误，避免重复提示。
6. **`/compact` 的 ack 语义**：与 `setModel` 等一致为执行完成才 ack，因此前端对 compact 放宽请求超时到 180s（其他命令仍 15s）。
7. **归档 `allow_session` 清理**：`dispose()`（服务关闭）与 `archiveSession()` 都会 `forgetSession`；空闲 LRU 驱逐尚未实现（M1 起就未做），因此当前「dispose」仅发生在归档/关停。
8. **重命名/归档的交互**：使用浏览器原生 `prompt()`/`confirm()`（M2 的最小实现），后续可换自定义对话框。
9. **`steer`/`followUp` 的前端切换开关**：仍只在协议/runtime 层（M1），Composer 未加「排队/插话」切换控件，本次 M2 未纳入。

## 4. 验证记录

### 4.1 单元测试（37 项）

- protocol 7：原有 + `allow_session`/新命令/新事件/设置与重命名入参校验。
- runtime 21：原有 + broker `allow_session` 会话/工具隔离、`cancelSession` 保留授权、`forgetSession` 清除、策略动态更新与 deny 覆盖会话授权、`EventHub` `afterSeq > seq` → needSnapshot。
- web 9：原有 + 压缩生命周期（summary 分隔条追加 / 错误写入 lastError）、`session.updated` 同时更新 title 与 model、快照 usage 复位、usage 上下文字段合并。

### 4.2 e2e 冒烟（81/81，`node e2e/smoke.mjs`）

在 M1 的 41 项基础上新增 40 项，覆盖：

- `/api/commands` 内置命令清单（含 argumentHint）。
- context usage：`usage.updated` 与快照含 `contextWindow/contextPercent/contextTokens`。
- 模型切换：`setModel` ack + `session.updated(model)` + 快照 info.model + 下一条 provider 请求 `model=mock-2`；未知模型 `MODEL_NOT_FOUND`；`/model` 斜杠切回。
- 斜杠命令：`/rename` 更新标题/事件/列表；未知命令 `INVALID_COMMAND`；`/compact` 产生事件 + 摘要 + 持久化 summary 条目；重复压缩干净失败。
- REST 重命名：`PATCH` 返回 SessionInfo、快照同步、非法标题 400、不存在 404。
- `allow_session`：允许并回传 `permission.resolved(allow_session)`；同会话同工具第二次不再请求权限；不同工具仍问；不泄漏到其它会话。
- 手动压缩（带指令）：`compaction.started/completed`、`tokensBefore>0`、`tokensAfter`、指令传给摘要请求、快照含 summary 条目与新 usage（压缩后 `contextTokens=null`）、压缩后可继续对话；sidecar 记录 compaction 事件。
- 断线重连：连接在 run 中途断开 → 完成后新连接 `subscribe(afterSeq=0)` 重放全部事件（`replayed === lastSeq`，含 `run.completed`），无需快照。
- needSnapshot：`AGENT_RING_SIZE=5` 的独立服务上长于缓冲的事件流 → `subscribe(0)` 返回 `needSnapshot:true`；用快照 `lastSeq` 重订阅成功；`afterSeq > lastSeq`（客户端超前）也 `needSnapshot:true`。
- 设置：`GET /api/settings` 默认策略；未知模型 400；更新默认模型后新会话使用 mock-2；`null` 重置；策略写入 `config.json`；allow 策略免弹窗直接执行；deny 策略免弹窗直接拒绝；deny 覆盖既有 `allow_session`；可恢复默认策略。
- 错误/重试：`TRIGGER_ERROR_ONCE` 首次 500 → `run.completed(error)`；重发同文本成功。
- 归档：`DELETE` 返回 `{ok:true}`、文件移入 `sessions/archive/`、列表移除、快照/再次删除/订阅均 `SESSION_NOT_FOUND`。
- 原有 M1 41 项全部保持通过。

### 4.3 浏览器实测（`e2e/demo.mjs` + 内置浏览器预览）

1. 新建会话 → 顶栏显示占用环 `0.0%`、压缩按钮、模型下拉（Mock 1 / Mock 2）。
2. `CALL_BASH ...` → 权限卡三个按钮 → 点「本会话内允许」→ 工具完成 + 最终回复，占用环变为 `168 / 128000`。
3. 再次 `CALL_BASH ...` → 不再弹权限卡，直接执行完成。
4. 顶栏模型下拉切到 Mock 2 → `select` 值变为 `mockllm/mock-2`，后续回复标注 `· mock-2`。
5. 输入 `/` → 命令面板列出 compact/rename/model；输入 `/re` 过滤到 rename；点选后填入 `/rename ` 并聚焦；发送 `/rename Browser Title` → 顶栏与侧栏标题同步更新。
6. 输入 `/comp` 点选 compact → 出现「上下文已压缩」分隔条，占用环暂时 `--`；再发一条普通消息恢复为 `168 / 64000 (0.3%)` 且正常回复。
7. 发送 `TRIGGER_ERROR_ONCE browser` → 错误条 + 「重试上一条」→ 点击后错误消失并收到正常回复。
8. 设置页：改默认模型为 Mock 2、allow 追加 `write` → 保存显示「设置已保存」；新建会话默认 Mock 2；`CALL_WRITE ...` 无权限卡直接完成。
9. 侧栏重命名（stub `window.prompt`）→ 顶栏/侧栏同步改名；归档（stub `window.confirm`）→ 侧栏移除并跳转到其余会话。
10. 刷新页面：标题、模型、占用环、压缩分隔条、历史消息完整恢复。

## 5. 未纳入 M2 / 已知限制

- 归档会话的浏览与恢复（unarchive）UI、归档列表接口。
- 设置页对 allow/deny 的工具名做存在性校验（当前按字符串/通配符原样保存）；仅支持工具名通配，不支持参数级规则。
- 空闲会话 LRU 驱逐（30 分钟）仍未实现；`allow_session` 随进程关闭或归档失效。
- 自动压缩（threshold/overflow）只做了事件映射，e2e 仅验证手动压缩。
- 压缩过程没有进度事件（只有 `compaction.started` / `completed`）。
- `steer` / `followUp` 的前端切换开关（协议与 runtime 已支持）。
- 真实模型供应商联调（含真实摘要模型的 `/compact`）仍需 API key；M2 全部用离线 mock 验证。
