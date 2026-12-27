# ADR-012：API Server 访问密钥管理（config.json 持久化、热生效鉴权与 `/settings/api-server`）

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §5.1 / §6.2 / §6.4 / §6.5 / §6.9 / §7.2 / §8；[ADR-007](adr-007-openai-compatible-api.md)（`/v1` 鉴权与错误体）
- 数据：`packages/protocol/src/index.ts`、`packages/runtime/src/runtime.ts`、`packages/runtime/src/types.ts`、`packages/server/src/app.ts`、`packages/web/src/pages/ApiServerPage.tsx`、`packages/web/src/ws.ts`

## 背景

OpenAI 兼容 API Server（`/v1/models`、`/v1/chat/completions`、`/v1/runs` 等）此前的访问令牌只能通过进程启动时的 `AGENT_TOKEN` 环境变量提供：没有页面或接口可以查看认证状态、设置/生成/轮换/关闭密钥，修改必须改环境变量并重启。需要为 API Server 提供一个配置访问密钥的地方，并保持热生效。

## 决策

### 1. 存储与优先级

- 密钥持久化在 `$AGENT_HOME/config.json` 的顶层字段 `apiServerKey`（字符串；未启用时字段不存在）。
- 有效访问密钥（effective token）= `AGENT_TOKEN` 环境变量（trim 后非空时优先）→ 否则 `config.json` 的 `apiServerKey` → 否则空（不启用认证，本机放行）。与 `AGENT_DEFAULT_MODEL` 对 `defaultModel` 的优先级约定一致。
- 当 `AGENT_TOKEN` 已设置时，页面为只读展示（`envOverride: true`、`keySource: "env"`），`PUT /api/api-server` 返回 400 `INVALID_COMMAND`（提示移除环境变量并重启）；避免出现「页面改了但实际不生效」。
- Runtime 在创建时读取 `apiServerKey` 到 `RuntimeSettings`，`persistConfig()` 保留其余字段并把 `apiServerKey` 写回（禁用时删除字段）；`updateSettings`、模型操作的配置持久化不会丢失该字段。

### 2. Runtime 接口（AgentService / AgentService 实现）

```ts
getApiServerKey(): Promise<string | null>;
updateApiServerKey(input: ApiServerKeyUpdate): Promise<{ key: string | null }>;
```

- `ApiServerKeyUpdateSchema`（protocol，zod discriminatedUnion）：
  - `{ action: "set", key: string }`：trim 后 8–256 个字符且不含空白；
  - `{ action: "generate" }`：生成 `pi_` + 24 字节随机数 base64url（32 字符，共 35 字符）；
  - `{ action: "disable" }`：清除密钥（返回 `key: null`）。
- `updateApiServerKey` 先在内存校验并更新设置，再 `persistConfig()`；写盘失败回滚内存设置并抛出错误。`set` / `generate` 返回完整新密钥（供调用方展示一次），`disable` 返回 `null`。

### 3. 服务端鉴权（`packages/server/src/app.ts`）

- `buildApp` 在启动时读取 `envToken = (AGENT_TOKEN ?? "").trim()` 与 `configKey = await runtime.getApiServerKey()`，维护 `effectiveToken = envToken || configKey || ""`；`PUT /api/api-server` 成功后同步更新 `configKey`（热生效，无需重启）。
- `onRequest` 钩子对 `/api/*`（`/api/health` 除外）、`/ws`、`/v1/*` 校验 `Authorization: Bearer <key>`（REST 兼容既有 `?token=` 查询参数，供浏览器 WS 握手使用）。比较前对双方做 SHA-256 再 `timingSafeEqual`，避免长度侧信道。未启用密钥时全部放行。
- 错误体保持不变：`/v1/*` 401 `{ error: { type: "authentication_error", code: "invalid_api_key", ... } }`；REST 401 `{ code: "UNAUTHORIZED", ... }`；WS 握手后 `close(4401)`。`/api/health` 始终公开。
- 密钥不会出现在响应、日志或 MCP 转发头中（入站 `Authorization` 在 MCP 转发白名单层被拒绝；`forwardHeaders` 不会转发 `Authorization`）。

### 4. REST API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/api-server` | 返回 `ApiServerSettings`：`{ authEnabled, keySource: "env" \| "config" \| null, envOverride, keyPreview }`。`keyPreview` 为脱敏预览：有效密钥长度 ≥ 16 时为前 4 位 + `••••` + 后 4 位，否则 `••••`；**从不返回完整密钥** |
| PUT | `/api/api-server` | 请求体 `ApiServerKeyUpdate`（`action: "set" \| "generate" \| "disable"`，`set` 需 `key`）。返回 `ApiServerKeyUpdateResult`：同 GET 字段 + `key`（set/generate 返回完整新密钥一次；disable 为 `null`）。`AGENT_TOKEN` 已设置时 400 `INVALID_COMMAND`；格式错误 400 `INVALID_COMMAND`；写盘失败 500 `INTERNAL` |

- 启用认证后，这两个接口同属 `/api/*`，同样需要 Bearer 密钥访问。
- `set` / `generate` 立即生效：旧密钥在响应返回后即失效（无宽限期）；`disable` 立即关闭认证。
- 密钥仅存于服务端 `config.json`；`GET /api/api-server` 只暴露脱敏预览，完整密钥只在设置/生成的 PUT 响应中出现一次（与模型 Provider 的 `apiKey` 脱敏原则一致）。

### 5. Web 管理页与浏览器令牌同步

- 新增 `/settings/api-server` → `ApiServerPage`，设置导航新增「API Server」页签：
  - 端点区：Base URL（`${location.origin}/v1`）与复制按钮、接口列表；
  - 访问密钥区：认证状态徽标（认证已启用 / 未启用认证（本机放行））、密钥预览、密钥来源（环境变量 `AGENT_TOKEN` / `config.json` / 未设置）、配置文件提示；`AGENT_TOKEN` 优先时显示只读说明并隐藏编辑控件；
  - 编辑控件：自定义密钥输入 +「保存密钥」；「生成新密钥」（已有密钥时确认）；「关闭认证」（确认）；设置/生成成功后显示「新密钥（仅显示一次）」区域与复制按钮，离开或刷新后只显示脱敏预览；
  - 调用示例：带 `Authorization: Bearer $API_SERVER_KEY` 的 `curl` 片段；
  - 操作结果提示与错误展示。
- 浏览器令牌同步：`set` / `generate` 成功后页面把新密钥写入 `localStorage`（`setToken`）并调用新增的 `wsClient.reconnect()` 用新密钥重新建立 WS；`disable` 后清空本地令牌并重连。`WsClient.reconnect()` 会忽略被替换旧 socket 的 `onclose`，避免重复重连。
- 未持有密钥的浏览器访问时沿用 `TokenGate`；提示文案更新为「服务端已启用访问密钥（API Server 密钥或 AGENT_TOKEN），请输入后继续」。
- `$AGENT_HOME/config.json` 中保存的密钥可在丢失时通过删除该字段并重启，或设置 `AGENT_TOKEN` 覆盖来恢复访问。

### 6. 限制

- 单一共享访问密钥；不支持多个命名密钥、按客户端/作用域授权、权限粒度或轮换宽限期（旧密钥立即失效）。
- `config.json` 中的密钥为明文（与现有 `models.json` 的 `apiKey` 相同）；依赖本机文件权限保护，v1 不引入外部密钥库。
- `config.json` 仅在启动时读取；手工修改文件中的 `apiServerKey` 需重启，页面/接口的修改热生效。
- 已建立的既有 WS 连接不会在密钥变更时被服务端主动断开；新连接需要新密钥（页面在变更后会立即重连自身连接）。
- 忘记密钥后只能通过修改 `config.json` / 环境变量恢复，没有「找回」功能（设计如此）。

## 验收

- 单元测试：`pnpm test` → protocol 15 / runtime 71 / web 9，共 95。新增 `packages/protocol/test/schemas.test.ts` 的 API Server 密钥 schema 用例与 `packages/runtime/test/api-server-key.test.ts`（生成/自定义/trim/非法输入/禁用/`config.json` 持久化/重启加载/与 `updateSettings` 共存）。
- 端到端：`node e2e/smoke.mjs` → 237/237（新增 8 项）：初始未启用、输入校验、设置自定义密钥后 `config.json.apiServerKey` 落盘且 `/api`、`/v1` 无密钥/错密钥 401、正确密钥 200、`/api/health` 保持公开、GET 仅返回脱敏预览、开启后 WS 需密钥、`generate` 轮换后旧密钥立即 401、`disable` 清除字段并关闭认证；`AGENT_TOKEN` 段新增校验：`/api/api-server` 报告 `keySource: env`、`envOverride: true`、需鉴权、拒绝页面侧修改；`/settings/api-server` SPA fallback。
- 实机与浏览器验证（`node e2e/demo.mjs`，:3000）：
  - 页面初始显示「未启用认证（本机放行）」、预览 `—`、无「关闭认证」按钮。
  - 点击「生成新密钥」得到 `pi_…`（35 字符），页面显示「认证已启用」、预览 `pi_S••••UoVk`、新密钥仅显示一次，`localStorage` 自动写入该密钥且 WS 显示已连接；`curl` 无密钥访问 `/api/config` 与 `/v1/models` 返回 401，带密钥返回 200，`/api/health` 无密钥仍 200；`GET /api/api-server` 仅返回脱敏预览、不含完整密钥。
  - 清除 `localStorage` 并刷新后出现 `TokenGate`（新提示文案），输入密钥后回到 `/settings/api-server`，仅显示脱敏预览，WS 已连接。
  - 点击「生成新密钥」轮换后，旧密钥请求 `/api/config` 返回 401、新密钥返回 200，`localStorage` 同步为新密钥；点击「关闭认证」后状态回到未启用、`localStorage` 令牌清空；随后输入自定义密钥 `my-custom-ui-key-9876` 保存成功（预览 `my-c••••9876`）并可正常认证，再关闭认证恢复本机放行。
