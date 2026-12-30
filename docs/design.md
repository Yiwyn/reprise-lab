# Reprise Lab · 设计文档（v0.27）

- 状态：**M0、M1、M2、M3、M4、M5 已完成**（设计里程碑全部达成；R-12 的轨迹挖掘等 M5+ 演进项继续迭代），并新增 OpenAI 兼容 API 层（`/v1`，[ADR-007](adr-007-openai-compatible-api.md)）、轻量异步 Runs API（`/v1/runs`，[ADR-008](adr-008-async-runs-api.md)）、MCP 请求头透传 / 热加载（[ADR-009](adr-009-mcp-request-headers.md)）、场景配置（[ADR-010](adr-010-scenarios.md)）、模型配置管理（[ADR-011](adr-011-model-configuration.md)）、API Server 访问密钥管理（[ADR-012](adr-012-api-server-key.md)）、场景 RSI / MCP 离线回放（[ADR-013](adr-013-scenario-rsi.md)）、设置中心 / 模型检测（[ADR-014](adr-014-settings-and-model-probe.md)）、记忆召回增强（[ADR-015](adr-015-memory-recall-profile.md)）与场景级记忆隔离（[ADR-016](adr-016-scenario-memory.md)），将前端迁移到 HeroUI v3 统一样式（[ADR-017](adr-017-hero-ui.md)），支持在页面内直接配置 MCP 与 Skills（Skills 支持拖拽上传，[ADR-018](adr-018-skills-mcp-page-config.md)），并将默认数据目录改为 `~/.reprise-lab`、支持 `.env` 密钥加载（[ADR-019](adr-019-dotenv-and-reprise-lab-home.md)）；并在 M5 / ADR-013 基础上完成评测与自进化 RSI v2（链路分析、单候选反思、GEPA 演化、MCP 建议、异步作业、机械检查）与显式改进循环 EvalCycle（显式创建工作流、循环工作区四阶段、重命名 / 归档 / 放弃 / 重开 / 删除、Pareto、上线后复测、版本时间线，[ADR-022](adr-022-eval-rsi-v2.md)）；核心设计已定稿
- 日期：2026-12-27
- 前置决策：内核采用 `@earendil-works/pi-coding-agent@1.12.0`（TypeScript / Node），Web 优先，不内置 TUI / CLI
- 版本记录：v0.1 初稿 → v0.2 定稿（第 13 节默认决策）→ v0.3 同步 M0 接缝验证结论（[ADR-001](adr-001-seams.md)）→ v0.4 同步 M1 实现与验收（[ADR-002](adr-002-m1-implementation-notes.md)）→ v0.5 同步 M2 实现与验收（[ADR-003](adr-003-m2-implementation-notes.md)）→ v0.6 同步 M3 实现与验收（[ADR-004](adr-004-m3-implementation-notes.md)）→ v0.7 同步 M4 实现与验收（[ADR-005](adr-005-m4-implementation-notes.md)）→ v0.8 同步 M5 实现与验收（[ADR-006](adr-006-m5-implementation-notes.md)）→ v0.9 新增 OpenAI 兼容 API 层（`/v1`，[ADR-007](adr-007-openai-compatible-api.md)）→ v0.10 新增轻量异步 Runs API（`/v1/runs`，[ADR-008](adr-008-async-runs-api.md)）→ v0.11 新增 MCP 请求头透传、`${VAR}` 内联插值与配置热加载（[ADR-009](adr-009-mcp-request-headers.md)）→ v0.12 新增场景配置（Scenario，[ADR-010](adr-010-scenarios.md)）→ v0.13 新增模型配置管理（models.json CRUD、动态刷新与 `/settings/models` 页，[ADR-011](adr-011-model-configuration.md)）→ v0.14 新增 API Server 访问密钥管理（`config.json` 的 `apiServerKey`、热生效鉴权与 `/settings/api-server` 页，[ADR-012](adr-012-api-server-key.md)）→ v0.15 新增场景 RSI 与 MCP 离线回放（场景绑定评测集、从场景会话导入、离线回放桩工具与场景目录晋升，[ADR-013](adr-013-scenario-rsi.md)）→ v0.16 项目更名为 Reprise Lab，根包 `reprise-lab`、内部包改为 `@reprise-lab/*`（`~/.pi-web` 数据目录、`AGENT_*` 环境变量与 `pi-agent-web.scenario` 会话标记保持不变以兼容旧数据）→ v0.17 新增 magpie 风格设置中心与外观偏好、模型检测 / 获取模型 / 上下文默认值（[ADR-014](adr-014-settings-and-model-probe.md)）→ v0.18 记忆召回增强：身份 / 偏好问句查询扩展与核心画像记忆常驻注入（[ADR-015](adr-015-memory-recall-profile.md)）→ v0.19 记忆按场景区分：全局记忆 + 场景专属记忆，场景会话读写仅限自身场景与全局、场景间互不可见（[ADR-016](adr-016-scenario-memory.md)）→ v0.20 前端迁移到 HeroUI v3 并统一各页面视觉与交互组件（语义化令牌、共享适配层、明暗主题桥接，[ADR-017](adr-017-hero-ui.md)）→ v0.21 页面内直接配置 MCP 与 Skills：MCP 服务器增删改（全局 / 项目作用域、密文脱敏保留）、Skills 新建 / 编辑 / 删除与拖拽上传（文件夹 / SKILL.md / .md，[ADR-018](adr-018-skills-mcp-page-config.md)）→ v0.22 默认数据目录由 `~/.pi-web` 改为 `~/.reprise-lab`；启动时加载 `$AGENT_HOME/.env` 与 `$AGENT_WORKSPACE/.env`（真实环境变量优先），供 MCP `${VAR}` 插值与技能 bash 命令读取密钥（[ADR-019](adr-019-dotenv-and-reprise-lab-home.md)）→ v0.23 项目级技能迁移到 `$AGENT_HOME/workspaces/<workspaceId>/skills`，不再读取/写入工作区 `.pi/skills`（[ADR-020](adr-020-project-skills-in-agent-home.md)）→ v0.24 项目级 MCP 配置迁移到 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`，关闭项目信任不再读取工作区 `.pi/`（[ADR-021](adr-021-project-mcp-config-in-agent-home.md)）→ v0.25 评测与自进化 RSI v2 + 报告式改进循环：会话选区与链路分析、单候选反思、GEPA 演化（Pareto / 预算 / 取消恢复）、MCP 建议、机械检查、异步作业、Campaign 报告（基线指标 / 问题清单 / 候选矩阵 / 回测对比 / Pareto / 推荐 / 审批 / 上线后复测 / 时间线）、`/evals/:stage` 一级入口（[ADR-022](adr-022-eval-rsi-v2.md)）→ v0.26 按 Option B 重构为显式改进循环 EvalCycle：显式创建工作流、独立生命周期（draft / analyzing / ready / evolving / awaiting_approval / promoted / abandoned / archived）、`/evals` 循环列表与 `/evals/cycles/:id/:stage` 四阶段工作区、`/api/evals/cycles*` 路由、一循环一任务集、只读终态保护、报告与时间线归属循环（不保留旧 Campaign） → v0.27 Skills 页只读展示场景技能（`GET /api/skills` 附带 `source=scenario` 条目，`?scenarioId=` 读取详情），移除 Skills 页顶部说明文案

---

## 1. 目标与边界

### 1.1 一句话

一个本地运行的 Web Agent 控制台：浏览器里完成对话与所有交互，服务端进程内嵌 pi-coding-agent SDK 做引擎，自研控制面负责记忆、回放、评测与自进化。

### 1.2 产品最终形态

- 对话：流式输出（含思考过程）、工具调用可视化、运行中中断/追问、权限确认。
- 复用 pi-coding-agent 的原生能力：会话 JSONL、上下文压缩、Skills、MCP、扩展机制、多模型供应商。
- 自研能力：记忆、对话回放/分叉、评测与 RSI 自进化。
- 所有能力只通过一套与 UI 无关的协议和运行时暴露，Web 只是第一个客户端。

### 1.3 非目标（v1 明确不做）

- 不内置 TUI、CLI 产品（但协议与运行时必须为它们留好口子，见 5.5）。
- 不做多用户、团队协作、云端多租户（v1 假设本机单用户）。
- 不自研 Agent 循环、压缩算法、Skills 加载器、MCP 客户端——这些用 pi-coding-agent 的。
- 不做移动端适配、国际化（中文优先）。

### 1.4 已确认的约束

1. 可以没有 TUI / CLI，直接提供 Web 页面；但要给 TUI 等留口子。
2. 前端使用 Vite；框架在 React / Vue 中选定为 **React**（理由见 D3）。
3. 内核为 `@earendil-works/pi-coding-agent@1.12.0`（精确锁定版本），进程内嵌入；旧的 `@mariozechner/pi-coding-agent` 已被 npm 标记 deprecated。
4. 项目名 Reprise Lab（原名 pi-agent-web；根包 `reprise-lab`），内部包名 `@reprise-lab/protocol`、`@reprise-lab/runtime`、`@reprise-lab/server`、`@reprise-lab/web`。
5. 使用形态：v1 本机单用户，只监听 `127.0.0.1`；鉴权中间件从 M1 起写入，`AGENT_TOKEN` 未设置时放行、设置后强制校验；不做多用户与账号体系。
6. 工作区：一个服务实例绑定一个 `AGENT_WORKSPACE`；协议预留 `workspaceId`，多项目用多实例。
7. 模型供应商不写死，按已配置凭据动态列出；界面中文优先，不引 i18n 库。
8. 部署：Node ≥ 22.19（22 LTS，SDK engines 要求）+ pnpm，`pnpm build && pnpm start` 单进程运行；v1 不做 Docker。

---

## 2. 需求清单

优先级用里程碑表示：M1/M2 为第一批可用版本，越往后越靠后。

| 编号 | 需求 | 关键点 | 里程碑 |
| --- | --- | --- | --- |
| R-01 | Web 对话 | 新建会话、发送消息、流式输出文本与思考、工具调用卡片 | M1 |
| R-02 | 会话管理 | 会话列表、历史加载、重命名、归档/删除 | M1 / M2 |
| R-03 | 运行控制 | 停止生成；运行中插话（steer）与排队（follow-up），取决于接缝验证结果 | M1（abort + steer/followUp 协议）/ 前端切换开关随后续迭代 |
| R-04 | 工具权限 | 危险工具内联确认：最小版（允许 / 拒绝）随 M1 上线；本会话允许、策略配置页、超时自动拒绝在 M2 | M1（最小）/ M2（完善） |
| R-05 | 模型切换 | 会话级切换 provider / model，顶部展示当前模型 | M2 |
| R-06 | 上下文管理界面 | 上下文占用指示、`/compact`、压缩分隔条（摘要可展开） | M2 |
| R-07 | Skills | 用户级 `$AGENT_HOME/agent/skills` + 项目级 `$AGENT_HOME/workspaces/<workspaceId>/skills`（ADR-020）；列表、查看、启停、斜杠命令触发 | M3 |
| R-08 | MCP | 全局 `$AGENT_HOME/agent/mcp.json` + 项目 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`（ADR-021）；server 状态、工具清单、启停、重连 | M3 |
| R-09 | 对话回放 | 只读回放时间线、导出；从任意节点分叉出新会话；对照复跑（远期） | M3（回放/分叉）/ M5（对照） |
| R-10 | 记忆 | 记忆读写工具、Markdown 存储、SQLite 检索、会话结束反思、记忆管理页 | M4 |
| R-11 | 评测 | 黄金轨迹任务集与评分器，作为自进化的地基 | M5 |
| R-12 | RSI 自进化 | 会话选区与链路分析 → skill/prompt 候选（target 槽位）与 MCP 建议 → 重跑与 Pareto 门禁 → GEPA 演化 → 人工审批晋升 → 显式改进循环（EvalCycle）工作流、报告与上线后复测 | M5+ / M6（ADR-022） |
| R-13 | 多端口子 | 协议、运行时与 Web 解耦；TUI/CLI 将来可远程接入或进程内嵌 | 从 M1 起持续遵守 |

非功能需求见第 10 节。

---

## 3. 关键决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D1 | 内核用 `@earendil-works/pi-coding-agent@1.12.0`，**服务端进程内**嵌入，`createAgentSession()` 为入口（返回 `{ session, extensionsResult, modelFallbackMessage }`）；SDK 表达不了的地方通过 `session.agent`（底层 pi-agent-core）下钻。适配细节全部封在 `runtime/src/kernel/` | 复用会话 JSONL、压缩、Skills、MCP、扩展、内置工具；避免跨进程桥接；M0 已验证（[ADR-001](adr-001-seams.md)） |
| D2 | **Web 只是第一个客户端**：服务端拆成 `runtime`（无 UI 的 AgentService）+ `server`（HTTP/WS 适配层）+ `web`（React） | 满足"给 TUI 留口子"；见 5.5 |
| D3 | 前端 **Vite + React + TypeScript** | AI 对话/流式渲染相关组件与示例生态 React 更多；团队/模型对 React 更熟；不需要 Vue 的模板优势 |
| D4 | 单 Node 进程：Fastify 同时提供 REST + WebSocket + 托管打包后的 Web 静态资源 | 本地工具部署最简单；I/O 密集场景单进程足够；多会话并发靠异步 |
| D5 | 交互统一走 **WebSocket + 带序号的领域事件**；REST 只做 CRUD 与快照 | 需要双向实时（流式、权限应答、中断）；带 seq 支持断线续传 |
| D6 | 会话记录本体的唯一事实来源是 **pi 的会话 JSONL**；自研运行时遥测写入 sidecar 日志，用 `sessionId + entryId` 关联，不双写消息正文 | 避免两份日志不一致 |
| D7 | 斜杠命令、权限策略等**全部在服务端实现**（CommandRegistry），客户端只发命令、渲染事件 | 任何客户端（Web/TUI/CLI）行为一致 |
| D8 | 先单包多目录（runtime 内部），边界稳定后再拆 `memory` / `replay` / `evals` / `evolve` 独立包 | 避免过早拆包 |

---

## 4. 总体架构

```
┌──────────────────────────────────────────────────────────────┐
│  Browser（Vite + React）                                      │
│  聊天页 / 回放页 / 设置页        ← packages/web                │
└───────────────┬──────────────────────────────────────────────┘
                │ HTTP(REST) + WebSocket(JSON 协议)
┌───────────────▼──────────────────────────────────────────────┐
│  Server（Fastify）               ← packages/server             │
│  静态资源托管 · REST 路由 · WS Hub · OpenAI /v1 + runs · 鉴权  │
└───────────────┬──────────────────────────────────────────────┘
                │ 进程内函数调用（protocol 类型约束）
┌───────────────▼──────────────────────────────────────────────┐
│  Runtime（无 UI）                ← packages/runtime            │
│  SessionManager · PermissionBroker · CommandRegistry          │
│  EventHub · SidecarWriter · MemoryStore （未来：replay/evolve）│
└───────────────┬──────────────────────────────────────────────┘
                │ 四个接缝：自定义工具 / 扩展钩子 / 事件订阅 / 会话文件
┌───────────────▼──────────────────────────────────────────────┐
│  pi-coding-agent SDK（AgentSession）                          │
│  Agent loop · 内置工具 · 压缩 · Skills · MCP · Extensions      │
│  └─ pi-ai：多模型供应商                                        │
└───────────────┬──────────────────────────────────────────────┘
                │ 读写
   AGENT_HOME/（sessions · sidecar · memory · workspaces/<id>/{skills,mcp.json} · artifacts · index.sqlite）
   WORKSPACE/（项目源码；不存放运行时配置）
```

### 4.1 仓库与包结构

```
reprise-lab/
├─ package.json              # pnpm workspace 根
├─ pnpm-workspace.yaml
├─ tsconfig.base.json
├─ docs/
│  └─ design.md
└─ packages/
   ├─ protocol/              # 命令、事件、DTO 的 zod schema + TS 类型（零依赖运行时）
   ├─ runtime/               # AgentService 实现：内核适配、会话管理、权限、命令、事件
   │  └─ src/
   │     ├─ kernel/          # pi-coding-agent SDK 适配（唯一 import SDK 的地方）
   │     ├─ session/         # SessionManager、SessionRuntime 状态机
   │     ├─ events/          # EventHub、事件归一化、节流
   │     ├─ commands/        # CommandRegistry、内置斜杠命令
   │     ├─ permissions/     # 策略引擎 + PermissionBroker
   │     ├─ memory/          # MemoryStore（Markdown + SQLite 索引）、会话反思规则（M4）
   │     └─ sidecar/         # sidecar 遥测写入
   ├─ server/                # Fastify：REST + WS + 静态托管（依赖 runtime + protocol）
   └─ web/                   # Vite + React 前端（只依赖 protocol 的类型与 schema）
```

未来模块（`replay/`、`evolve/`）先作为 `runtime/src/` 子目录存在，接口稳定后再升为独立包；`memory/` 与 `evals/` 已分别于 M4/M5 作为 `runtime/src/memory/`、`runtime/src/evals/` 落地（[ADR-005](adr-005-m4-implementation-notes.md)、[ADR-006](adr-006-m5-implementation-notes.md)）。

### 4.2 职责边界（必须守住的规则）

| 层 | 可以知道 | 绝不可以知道 |
| --- | --- | --- |
| `kernel/` | pi-coding-agent SDK 的 API 与事件 | HTTP、WS、React、会话元数据 |
| `runtime/` | protocol 类型、文件系统、内核门面 | HTTP 框架、WS 细节、任何前端概念 |
| `server/` | Fastify、runtime、protocol | 会话内部状态（只通过 AgentService 访问） |
| `web/` | protocol、HTTP/WS | pi SDK、文件系统、Node API |

所有 pi SDK 的 import 只能出现在 `runtime/src/kernel/` 下，其他任何地方引用 SDK 类型直接视为设计违规（用 lint 规则约束）。

---

## 5. 核心抽象（protocol 包）

### 5.1 AgentService：运行时对外的唯一门面

```ts
export interface AgentService {
  // 会话
  createSession(input: CreateSessionInput): Promise<SessionInfo>;
  listSessions(query?: ListSessionsQuery): Promise<SessionSummary[]>;
  getSession(sessionId: string): Promise<SessionSnapshot>; // 元信息 + 归一化后的条目 + lastSeq + usage
  updateSession(sessionId: string, patch: { title: string }): Promise<SessionInfo>;
  archiveSession(sessionId: string): Promise<void>;
  forkSession(sessionId: string, input: { entryId: string }): Promise<SessionInfo>; // 从条目分叉新会话
  exportSession(sessionId: string, format: "jsonl" | "md"): Promise<SessionExport>; // { filename, contentType, content }

  // 实时
  subscribe(sessionId: string, afterSeq: number, listener: (e: SessionEvent) => void): Promise<Subscription>; // { unsubscribe, needSnapshot, replayed }

  // 命令（对话、控制、权限应答都走这里）
  send(sessionId: string, command: SessionCommand): Promise<SendResult>;

  // 能力与配置
  getConfig(): Promise<RuntimeConfig>;      // models、workspace、defaultModel、permissions、features
  updateSettings(input: UpdateSettingsInput): Promise<RuntimeConfig>; // defaultModel?、permissions?；落盘 config.json
  listCommands(): Promise<SlashCommandInfo[]>; // 内置命令 + 已启用技能（skill:<name>）
  getSkills(): Promise<SkillInfo[]>;
  getSkill(name: string): Promise<SkillDetail>; // 附 SKILL.md 原文
  setSkillEnabled(name: string, enabled: boolean): Promise<SkillInfo>; // 持久化 disabledSkills 并 reload 空闲会话
  getMcpStatus(): Promise<McpStatus>;
  setMcpEnabled(name: string, enabled: boolean): Promise<McpStatus>; // 写回 mcp.json 的 enabled
  reconnectMcp(name: string): Promise<McpStatus>;
  reloadMcp(): Promise<McpStatus>; // 重读 mcp.json（增删/重连/配置错误）并 reload 空闲会话（ADR-009）
  withRequestHeaders<T>(headers: Record<string, string>, fn: () => Promise<T>): Promise<T>; // 请求头上下文 → MCP 转发规则，仅内存（ADR-009）
  // API Server 访问密钥（ADR-012；持久化在 config.json 的 apiServerKey）
  getApiServerKey(): Promise<string | null>;
  updateApiServerKey(input: ApiServerKeyUpdate): Promise<{ key: string | null }>; // set | generate | disable；set/generate 返回完整新密钥一次
  // 模型配置（ADR-011；读写 $AGENT_HOME/agent/models.json 并热刷新 SDK ModelRuntime）
  getModelCatalog(): Promise<ModelCatalog>; // 可用模型 + models.json 已配置模型 + Provider 状态/脱敏信息
  getModel(provider: string, id: string): Promise<ModelDetail>;
  createModel(input: ModelInput): Promise<ModelDetail>; // 可携带 providerConfig 一并创建/更新 Provider
  updateModel(provider: string, id: string, input: ModelUpdateInput): Promise<ModelDetail>; // 内置模型首次更新生成覆盖条目
  deleteModel(provider: string, id: string): Promise<void>; // 内置模型回退内置目录；被场景引用则拒绝
  upsertModelProvider(providerId: string, input: ModelProviderInput): Promise<ModelProviderInfo>; // apiKey 省略保持 / null 清除
  deleteModelProvider(providerId: string): Promise<void>; // 内置 Provider 回退默认；被场景引用则拒绝
  // 模型检测 / 获取模型 / 上下文默认值（ADR-014；只读，不写入 models.json）
  probeModelProvider(input: ModelProbeInput): Promise<ModelProbeResult>;
  resolveModelDefaults(input: ModelDefaultsInput): Promise<ModelDefaults>;
  // 场景配置（ADR-010）
  listScenarios(): Promise<Scenario[]>;
  getScenario(id: string): Promise<Scenario>;
  createScenario(input: ScenarioInput): Promise<Scenario>;
  updateScenario(id: string, input: ScenarioInput): Promise<Scenario>; // 重建空闲在线会话
  deleteScenario(id: string): Promise<void>; // 删除目录（含场景技能与场景提示词）并重建空闲在线会话
  // 记忆（M4）
  listMemories(query?: MemoryQuery): Promise<MemoryRecord[]>; // { q?, tag? }
  getMemory(id: string): Promise<MemoryRecord>;
  createMemory(input: CreateMemoryInput): Promise<MemoryRecord>; // { title?, content, tags? }
  updateMemory(id: string, input: UpdateMemoryInput): Promise<MemoryRecord>;
  deleteMemory(id: string): Promise<void>;
  // 评测与自进化（M5）
  listEvalSuites(): Promise<EvalSuite[]>;
  getEvalSuite(id: string): Promise<EvalSuite>;
  createEvalSuite(input: EvalSuiteInput): Promise<EvalSuite>;
  createEvalSuiteFromSession(input: CreateEvalSuiteFromSessionInput): Promise<EvalSuite>; // 从绑定场景的会话导入任务与离线 MCP 回放夹具（ADR-013）
  updateEvalSuite(id: string, input: EvalSuiteInput): Promise<EvalSuite>;
  deleteEvalSuite(id: string): Promise<void>;
  listEvalRuns(): Promise<EvalRun[]>;
  getEvalRun(id: string): Promise<EvalRun>;
  runEval(input: CreateEvalRunInput): Promise<EvalRun>; // 基线或 ad-hoc 候选，隔离沙箱同步执行
  listEvalProposals(): Promise<EvalProposal[]>;
  getEvalProposal(id: string): Promise<EvalProposal>;
  createEvalProposal(input: CreateEvalProposalInput): Promise<EvalProposal>;
  updateEvalProposal(id: string, input: UpdateEvalProposalInput): Promise<EvalProposal>; // 编辑重置为 draft
  evaluateEvalProposal(id: string, input?: EvaluateProposalInput): Promise<EvalProposal>; // 同套件跑基线 + 候选
  approveEvalProposal(id: string): Promise<EvalProposal>; // 门禁通过后写入生效目录（全局：+ git 提交；场景：写入场景目录，ADR-013）
  rejectEvalProposal(id: string, input?: RejectProposalInput): Promise<EvalProposal>;
  dispose(): Promise<void>;
}
```

- `CreateSessionInput = { model?: string; workspaceId?: string }`。v1 一个实例只绑定一个工作区：`workspaceId` 传给服务端时必须等于当前实例的工作区 id，否则返回 `INVALID_COMMAND`；字段预留给将来的多项目形态（当前多项目用多实例）。
- `protocol` 包只包含 zod schema 与由它推导出的 TS 类型。
- `runtime` 导出 `createRuntime(options): Promise<AgentService>`，不依赖任何 HTTP / UI。
- `server` 与未来的 CLI / TUI（进程内嵌模式）都只调这一个接口。

### 5.2 会话命令 SessionCommand

```ts
export type SessionCommand =
  | { type: "prompt"; text: string; attachments?: AttachmentRef[] }
  | { type: "steer"; text: string }        // 运行中插话（若内核暴露）
  | { type: "followUp"; text: string }     // 运行中排队，当前 run 结束后继续
  | { type: "abort" }
  | { type: "permission.respond"; requestId: string; decision: PermissionDecision }
  | { type: "setModel"; provider: string; modelId: string }
  | { type: "compact"; instructions?: string }
  | { type: "setTitle"; title: string }
  | { type: "slash"; name: string; args?: string }; // 服务端 CommandRegistry 分发（/compact、/rename、/model）

export type PermissionDecision = "allow" | "allow_session" | "deny";
```

- `setModel` / `compact` / `setTitle` / `slash` 的 ack 表示执行结果（出错则 ack 失败）；`prompt`/`steer`/`followUp` 的 ack 只表示受理。

### 5.3 会话事件 SessionEvent

```ts
export interface SessionEvent<T = unknown> {
  seq: number;            // 每会话单调递增；进程内有效，重启后客户端按快照重建
  ts: number;
  sessionId: string;
  type: SessionEventType;
  payload: T;
  entryId?: string;       // 对应 pi 会话条目 id（可回查 JSONL）
}
```

| 事件 type | payload 要点 | 是否落 sidecar |
| --- | --- | --- |
| `run.started` | `runId, model` | 是 |
| `message.delta` | `messageId, channel: "text" \| "thinking", delta` | 否（节流合并，仅实时） |
| `message.completed` | `messageId, role, blocks[], usage?` | 否（本体在 JSONL） |
| `tool.started` | `callId, tool, args` | 是 |
| `tool.updated` | `callId, partialOutput` | 否 |
| `tool.completed` | `callId, tool, result, isError, durationMs` | 是（摘要） |
| `permission.requested` | `requestId, tool, args, summary` | 是 |
| `permission.resolved` | `requestId, decision: "allow" \| "allow_session" \| "deny"` | 是 |
| `compaction.started` | `reason: "manual" \| "threshold" \| "overflow"` | 是 |
| `compaction.completed` | `reason, aborted, summary?, tokensBefore?, tokensAfter?, errorMessage?` | 是 |
| `usage.updated` | `inputTokens, outputTokens, totalTokens, cost?, contextTokens?, contextWindow?, contextPercent?`（累计 token + 当前上下文占用） | 是（仅末次） |
| `session.updated` | `title?, model?` | 是 |
| `run.completed` | `runId, stopReason: "completed" \| "aborted" \| "error", error?` | 是 |
| `error` | `code, message, retryable` | 是 |
| `memory.written`（M4） | `id, title, source: "user" \| "tool" \| "reflection", tags[]` | 是（仅工具/反思写入；REST 手动 CRUD 不发事件） |
| `skill.*`（M3+） | 由自研扩展产生（预留） | 是 |

> v0.5：`usage.updated` 的上下文占用字段以 ADR-003 为准（`contextTokens/contextWindow/contextPercent`）；手动压缩后、下一条模型响应前 SDK 的 `getContextUsage()` 返回 `null`，UI 显示 `--`。

### 5.4 pi 事件 → SessionEvent 映射（M0 已按 1.12.0 实测核对）

通过 `session.subscribe(listener)` 订阅 `AgentSession` 事件（不需要再分别订阅 `.agent` / `.pi`）。完整钩子清单与实测依据见 [ADR-001](adr-001-seams.md)。

| pi / SDK 事件 | 归一化后 | 备注 |
| --- | --- | --- |
| `agent_start` | `run.started` | |
| `agent_settled`（带 `aborted`） | `run.completed` | **最终空闲信号**；`agent_end` 带 `willRetry`，之后仍可能有自动重试、压缩重试或排队消息，不能当作结束 |
| `turn_start` / `turn_end` | 不上送 UI | `turn_end` 边界钩子提供 `messageEntryId` / `toolResultEntryIds`，供 sidecar 关联 |
| `message_start` | `message.started` | |
| `message_update` | `message.delta` 或 `tool.updated` | 按 `assistantMessageEvent.type` 分流：`thinking_start/delta/end`、`text_start/delta/end`、`toolcall_*` |
| `message_end` | `message.completed` | 权威的完成消息（含 thinking / toolCall 块） |
| `tool_execution_start` | `tool.started` | 经权限门时先发 `permission.requested`，由 `tool_call` 钩子决定是否 block |
| `tool_execution_update` | `tool.updated` | |
| `tool_execution_end` | `tool.completed` | 每个最终确定的调用都会触发（含被 block 的调用） |
| `compaction_start` / `compaction_end` | `compaction.started` / `compaction.completed` | `reason: manual \| threshold \| overflow` |
| `entry_appended` | 不上送 UI | 仅扩展主动追加类条目（`custom` / `usage` / `context_edit` 等）触发；**普通消息条目不触发** |
| `queue_update` / `auto_retry_start` / `auto_retry_end` | 可选 `run.queued` / `run.retrying` | 按 UI 需要映射 |

运行中追加输入：`session.prompt()` 在 streaming 时必须带 `streamingBehavior: "steer" | "followUp"`，否则拒绝；`steer()` / `followUp()` 是直接入口。

### 5.5 给 TUI / CLI 留的口子（对应已确认需求 1）

现在不做，但结构上保证将来有三种接入方式，且都不需要改 `runtime`：

| 将来形态 | 接入方式 | 现在要保证的事 |
| --- | --- | --- |
| 远程 TUI / CLI | 作为 WS 客户端连 `/ws`，与 Web 用同一套协议帧 | protocol 包独立发布；服务端不依赖 Cookie/浏览器特性；鉴权支持 header 或首帧 |
| 进程内嵌 CLI | 直接 `import { createRuntime } from "@reprise-lab/runtime"`，不启 server | runtime 无 Fastify / DOM 依赖；配置通过参数注入而非环境变量硬读 |
| 自动化 / 脚本 | 调 `AgentService.send()` 或 WS | 所有能力都能命令化，不存在只有 React 能触发的行为 |

为此现在就定下的三条纪律：

1. 斜杠命令（`/compact`、`/model`、`/fork`…）由服务端 `CommandRegistry` 实现，`GET /api/commands` 把清单给到各客户端；前端只负责展示和选择。
2. 事件是领域事件（`tool.started`），不是 UI 指令（不要出现 `show_tool_card` 之类）。
3. 任何新功能先问："它在 `AgentService` + protocol 里长什么样？" 答不上来就不该写。

---

## 6. 后端设计

### 6.1 Runtime 内部

```
AgentService (facade)
 └─ Runtime
     ├─ SessionManager      会话注册表：id → SessionRuntime，懒加载、LRU 驱逐
     ├─ SessionRuntime      每会话：SDK 句柄、seq 计数、订阅者、运行状态、待决权限
     ├─ EventHub            事件归一化 + 节流 + 每会话 ring buffer（默认 1000 条）
     ├─ PermissionBroker    挂起权限请求、超时、策略决策
     ├─ CommandRegistry     斜杠命令与命令分发
     ├─ MemoryStore         工作区级记忆：Markdown 文件（事实来源）+ index.sqlite 索引 + 检索/召回打分（M4）
     ├─ EvalCenter          评测与自进化：EvalStore（evals/ 文件持久化）+ 评分器 + 隔离沙箱 runner + 提案门禁/晋升（M5）
     └─ SidecarWriter       异步追加写 sidecar JSONL
```

**SessionRuntime 状态机**

```
idle ──prompt──▶ running ──permission.requested──▶ awaiting_permission
  ▲                 │                                      │
  │                 ▼◀─────────permission.resolved─────────┘
  │            run.completed / run.completed(aborted|error)
  └─────────────────┘
```

- 同一会话同一时刻只有一个 run；`running` 时收到 `prompt` → 按配置返回 `BUSY` 错误（或自动转为 `followUp`）；`steer` / `followUp` 在 `running` 下有效（SDK 侧对应 `session.prompt(text, { streamingBehavior })`，不带该参数会被 SDK 拒绝）。
- `awaiting_permission` 时仅接受 `permission.respond` 与 `abort`。
- 权限请求超时（默认 5 分钟）自动 `deny` 并记事件。
- 空闲超过 30 分钟的会话 `dispose()` 释放 SDK 句柄；`running` 与 `awaiting_permission` 不驱逐。

**Kernel 适配要点（M0 实测，1.12.0）**

- 创建：`createAgentSession({ cwd, agentDir, model, modelRuntime, settingsManager, resourceLoader, sessionManager, thinkingLevel })` → `{ session, extensionsResult, modelFallbackMessage }`；创建后必须 `await session.bindExtensions({})` 才会触发 `session_start`（MCP 连接依赖它）。
- 订阅：`session.subscribe(listener)` 收到全部事件（见 5.4）；收到 `agent_settled` 才把状态置回 `idle`。
- 输入：运行中用 `session.prompt(text, { streamingBehavior: "steer" | "followUp" })`，或 `session.steer()` / `session.followUp()`；`abort()` 等空闲用 `waitForIdle()`。
- 隔离：每个会话有独立的 `DefaultResourceLoader`（`cwd`、`agentDir`、`extensionFactories`，`reload({ resolveProjectTrust })`）与 `ModelRuntime`（`modelsPath = $AGENT_HOME/agent/models.json`、`allowModelNetwork: false`）；M0 已验证同进程两个会话可并发且互不串扰。
- 权限门 / 遥测 / 记忆注入都是**内联扩展**（`extensionFactories`），不使用工作区 `.pi/extensions/`，避免被工作区文件替换或绕过。
- Skills / MCP（M3，[ADR-004](adr-004-m3-implementation-notes.md)）：技能列表/启停用 SDK `loadSkills` + `skillsOverride`（禁用名单存 `config.json.disabledSkills`，斜杠命令 `/skill:<name>` 由 SDK 展开）；MCP 用 `@earendil-works/pi-mcp@1.12.0` 自研轻量 `McpManager`（全局 `$AGENT_HOME/agent/mcp.json` + 项目 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`，工具以 `mcp__<server>__<tool>` 经 `pi.registerTool` 注册进各会话，走同一套权限门与事件流；支持状态/工具清单/启停/重连；未启用 SDK 内置 MCP 扩展的 codemode/deferred/resources/OAuth 特性）。SDK / pi-mcp 仍只在 `kernel/sdk.ts` 导入。
- 记忆（M4，[ADR-005](adr-005-m4-implementation-notes.md)）：内核同样以 `pi.registerTool` 注册 `memory_write / memory_search / memory_read`（走权限门与事件流），以 `pi.on("context")` 追加 `MEMORY-INJECT:` 召回消息（不落会话历史；ADR-015 起合并词面召回与核心画像记忆，见 §9.5）；记忆可按场景区分（ADR-016）：内核记忆钩子携带 `sessionId`，runtime 按会话绑定的场景解析作用域（全局 + 当前场景 / 默认会话仅全局）；`MemoryStore`（`runtime/src/memory/`，用 Node 内置 `node:sqlite`）按 `workspaceId` 分目录存 Markdown、索引存 `$AGENT_HOME/index.sqlite`；`run.completed(completed)` 后由 runtime 对显式「记住 X」做确定性反思抽取（v1 不额外调用 LLM）。
- 评测与自进化（M5，[ADR-006](adr-006-m5-implementation-notes.md)）：`kernel.runIsolated` 在一次性的沙箱工作区创建独立 SDK 会话（独立 sessions 目录、自动允许 `tool_call`、不加载 MCP/记忆工具、`before_agent_start` 追加活跃提示词与候选提示词），收集最终输出与工具调用；活跃提示词放在 `$AGENT_HOME/agent/prompts/*.md`，对每个会话的每次 agent loop 追加到系统提示词（晋升后下一轮生效）。场景绑定的评测（ADR-013）额外使用场景默认模型、技能白名单与场景技能目录、场景规则与 `$AGENT_HOME/scenarios/<id>/prompts/*.md`，并为任务的 `mcpReplay` 注册离线回放桩工具（`McpReplaySession`，不连接真实 MCP）。
- MCP 请求头透传与热加载（ADR-009）：HTTP MCP 条目可配 `forwardHeaders` / `headersFromRequest` 白名单（入站 `authorization`/`cookie` 与传输头禁用，`headersFromRequest` 可把业务头映射为 `Authorization`）；`/v1/chat/completions` 与 `POST /v1/runs` 在 `withRequestHeaders`（`AsyncLocalStorage`，仅内存、不落盘/不记录）内运行，工具调用时按转发头指纹选择身份连接池（默认共享静态连接；启动连不上时由请求头预热发现工具）；`url`/`headers`/`env` 支持字符串内 `${VAR}` 插值，缺变量显式报错；`POST /api/mcp/reload`（及 MCP 页「重载配置」）重读 `mcp.json` 增删/重连服务器。

**进程重启后的语义**：所有会话按 JSONL 懒加载为 `idle`；重启前正在跑的 run 不自动续跑，Web 端看到最后一条完整消息与一个"上次运行被中断"的提示（由 `run.started` 无对应 `run.completed` 推导，或启动时补写 `run.interrupted` 事件到 sidecar）。

**EventHub**

- 每个会话维护 `seq` 计数器与长度为 1000 的环形缓冲。
- `message.delta` 按 50ms 合并发送（单条里 delta 拼接），`message.completed` 前强制 flush，保证顺序。
- 订阅者慢消费不阻塞主流程（每个 WS 连接有发送队列，超限丢弃 delta 并标记，客户端收到 completed 后对齐）。

### 6.2 HTTP API（REST，只做快照与 CRUD）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 存活检查 |
| GET | `/api/config` | 工作区、模型清单、默认模型、权限策略、feature flags |
| GET | `/api/settings` | 同 `/api/config`（含 `permissions`） |
| PUT | `/api/settings` | 更新 `{ defaultModel?, permissions? }`，立即生效并写入 `$AGENT_HOME/config.json` → RuntimeConfig |
| GET | `/api/commands` | 可用斜杠命令（服务端注册表导出：`name/description/argumentHint?`） |
| GET | `/api/sessions` | 会话摘要列表（标题、更新时间、状态） |
| POST | `/api/sessions` | 新建会话 `{ model?, workspaceId? }` → SessionInfo |
| GET | `/api/sessions/:id` | 快照：`{ info, entries: SessionEntryView[], lastSeq, runStatus, pendingPermissions, usage }` |
| PATCH | `/api/sessions/:id` | 改标题 `{ title }` → SessionInfo（SDK `setSessionName`，发 `session.updated`） |
| DELETE | `/api/sessions/:id` | 归档：dispose 会话、清理待决权限与会话授权、会话文件移入 `sessions/archive/`（M2 无恢复 UI） |
| POST | `/api/sessions/:id/fork` | 从 `entryId` 分叉出新会话：复制到该条目的分支前缀（助手 tool_call 处会自动带上其 tool_result），返回新 SessionInfo（M3，见 ADR-004） |
| GET | `/api/sessions/:id/export?format=jsonl\|md` | 导出原始 JSONL 或渲染后的 Markdown 附件（M3） |
| GET | `/api/skills`、`GET /api/skills/:name`、`PATCH /api/skills/:name` | 技能列表（来源/启用状态）、SKILL.md 原文、启停 `{ enabled }`（写 `config.json.disabledSkills` 并 reload 空闲会话）（M3） |
| GET | `/api/mcp/status` | MCP 服务器状态：`{ servers: [{ name, transport, source, enabled, state, error?, tools: [{ name, description?, permission }] }], errors }`（M3） |
| PATCH | `/api/mcp/servers/:name` | 启停 `{ enabled }`，写回定义该服务器的 `mcp.json`（M3） |
| POST | `/api/mcp/servers/:name/reconnect` | 重连服务器并返回最新 `McpStatus`（M3） |
| POST | `/api/mcp/reload` | 重读全局/项目 `mcp.json`：新增/删除/变更服务器生效、配置错误刷新，重载空闲在线会话，返回最新 `McpStatus`（ADR-009） |
| GET / POST | `/api/models` | 模型目录 `ModelCatalog`（模型详情、Provider 状态、默认模型、配置错误）/ 新增聊天模型 `ModelInput`（可带 `providerConfig`）（ADR-011，见 §6.8） |
| GET / PUT / DELETE | `/api/models/:provider/:modelId` | 读取单个模型 / 部分更新（内置模型首改生成覆盖条目）/ 删除配置条目（被场景引用则拒绝）（ADR-011） |
| GET | `/api/model-providers` | Provider 列表 |
| PUT / DELETE | `/api/model-providers/:providerId` | 新建/更新 Provider 配置（`apiKey`、`headers` 脱敏语义见 §6.8）/ 删除配置块（ADR-011） |
| POST | `/api/models/probe` | 检测 Provider 连通性并获取上游模型列表 `ModelProbeInput` → `ModelProbeResult`（OpenAI 兼容 / Anthropic / Google 的 `GET /models`；支持已保存 Provider 与表单覆盖值、掩码请求头；失败返回 `ok:false` 与状态/消息且不泄漏密钥；ADR-014，见 §6.11） |
| POST | `/api/models/defaults` | 解析模型上下文默认值 `{ provider, id }` → `ModelDefaults`（SDK/已配置目录 → `catalog`，否则 `128000/16384` → `default`；不触网；ADR-014） |
| GET / PUT | `/api/api-server` | 读取 API Server 访问密钥设置（脱敏预览、来源、`envOverride`）/ 设置、生成或关闭密钥（`action: set \| generate \| disable`；返回完整新密钥一次；`AGENT_TOKEN` 已设置时 400）（ADR-012，见 §6.9） |
| GET | `/api/memory?q=&tag=` | 当前工作区记忆列表（`q` 按标题/内容/标签子串过滤，`tag` 精确过滤，按更新时间倒序）（M4） |
| POST | `/api/memory` | 新建手动记忆 `{ title?, content, tags? }` → `MemoryRecord`（`source: "user"`）（M4） |
| GET / PATCH / DELETE | `/api/memory/:id` | 读取 / 修改（`title?/content?/tags?`）/ 删除一条记忆；未知 id 404 `NOT_FOUND`（M4） |
| GET / POST | `/api/evals/suites` | 黄金任务集列表 / 创建 `{ id, name, description?, passThreshold?, scenarioId?, tasks[] }`（任务含 prompt、可选 skill/files/checks/timeoutMs 与 `mcpReplay[]` 离线回放夹具；`scenarioId` 绑定场景；M5 / ADR-013） |
| POST | `/api/evals/suites/from-session` | 从绑定场景的对话会话导入任务集 `{ sessionId, suiteId, name, description?, passThreshold?, checks?, includeAllTurns? }`：用户轮次 → 任务，录制到的 `mcp__*` 调用结果 → `mcpReplay` 夹具 + 自动 `tool_called` 检查（会话未绑定场景 400，会话/场景不存在 404；ADR-013，见 §6.10） |
| GET / PUT / DELETE | `/api/evals/suites/:id` | 读取 / 整体更新（body id 需与路径一致；可改绑/清除 `scenarioId`）/ 删除任务集（M5 / ADR-013） |
| GET / POST | `/api/evals/runs` | 评测运行列表 / 触发运行 `{ suiteId, candidate?: { kind: "skill"\|"prompt", name, content } }`（同步返回完整 `EvalRun`；候选省略即基线；绑定场景的任务集带 `scenarioId` 在场景上下文与离线回放中运行；M5 / ADR-013） |
| GET | `/api/evals/runs/:id` | 单次运行结果（逐任务分数、检查明细、最终输出与工具调用轨迹；M5） |
| GET / POST | `/api/evals/proposals` | 提案列表 / 创建草稿 `{ kind, name, content, suiteId, rationale? }`（M5） |
| GET / PATCH | `/api/evals/proposals/:id` | 读取 / 编辑提案（任何编辑重置为 draft 并清空评测结果；已晋升/驳回不可改；M5） |
| POST | `/api/evals/proposals/:id/evaluate` | 在同一任务集上跑基线 + 候选，比较分数并计算门禁（`gatePassed`）；状态变为 passed/failed（M5） |
| POST | `/api/evals/proposals/:id/approve` | 仅已通过门禁的提案可晋升：全局任务集 → 技能写入 `$AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md`（文件在 `$AGENT_HOME` 下，不做 git 提交），提示词写入 `$AGENT_HOME/agent/prompts/<name>.md`；绑定场景的任务集 → 写入 `$AGENT_HOME/scenarios/<id>/skills/<name>/SKILL.md`（有限白名单自动追加并重建空闲场景会话）或 `$AGENT_HOME/scenarios/<id>/prompts/<name>.md`（无 git 提交）；未通过/草稿/已驳回 409 `INVALID_STATE`（M5 / ADR-013） |
| POST | `/api/evals/proposals/:id/reject` | 驳回提案 `{ reason? }` 并锁定（M5） |

**归一化后的会话条目视图**（前端渲染用，由内核适配层从 pi JSONL 生成，对 pi 格式变化容忍）：

```ts
export interface SessionEntryView {
  id: string;
  parentId: string | null;
  ts: number;
  author: "user" | "assistant" | "tool" | "system";
  blocks: ContentBlock[]; // text | thinking | tool_call | tool_result | summary
  meta?: { model?: string; usage?: Usage; isError?: boolean };
}

export interface SessionSnapshot {
  info: SessionInfo;
  entries: SessionEntryView[];
  lastSeq: number;
  runStatus: "idle" | "running" | "awaiting_permission";
  pendingPermissions: PermissionRequest[];
  usage: UsageInfo | null; // 累计 tokens + contextTokens/contextWindow/contextPercent
}
```

### 6.3 WebSocket 协议（`/ws`）

**帧格式（客户端 → 服务端）**

```ts
type ClientFrame =
  | { id: string; type: "session.subscribe"; sessionId: string; afterSeq: number }
  | { id: string; type: "session.unsubscribe"; sessionId: string }
  | { id: string; type: "session.command"; sessionId: string; command: SessionCommand }
  | { id: string; type: "ping" };
```

**帧格式（服务端 → 客户端）**

```ts
type ServerFrame =
  | { id: string; type: "ack"; ok: true; result?: unknown }
  | { id: string; type: "ack"; ok: false; error: { code: ErrorCode; message: string } }
  | { type: "event"; event: SessionEvent }
  | { id: string; type: "pong" };
```

**错误码**：`SESSION_NOT_FOUND`、`BUSY`、`INVALID_COMMAND`、`INVALID_STATE`、`KERNEL_ERROR`、`PERMISSION_NOT_FOUND`、`UNAUTHORIZED`、`MODEL_NOT_FOUND`、`NOT_FOUND`、`INTERNAL`。

**连接与恢复流程**

1. 页面打开：`GET /api/sessions/:id` 拿快照（含 `lastSeq`、`usage`）→ 渲染历史。
2. 建 WS → 发 `session.subscribe { afterSeq: lastSeq }`。
3. 服务端：若 `afterSeq` 仍在 ring buffer 覆盖范围内，补发缺失事件并 ack；若缓冲覆盖不到或 `afterSeq > 当前 seq`（如服务端重启后客户端 seq 超前），ack `{ needSnapshot: true }`，客户端回到第 1 步（带退避，最多重试 3 次）。
4. 断线重连：客户端指数退避重连（0.5s → 5s），重连后**优先事件级续传**：发 `session.subscribe { afterSeq: 客户端最后应用的 seq }`；服务端补发缺失事件（reducer 按 seq 去重续接）；只有返回 `needSnapshot: true` 才回退为第 1 步拉快照；期间 UI 顶部显示"重连中"。
5. 心跳：客户端每 20s 发 ping，服务端回 pong；连接断开后请求立即失败并重试。

**连接与订阅的关系**：一条 WS 可订阅多个会话（多标签页/多会话并行查看）；`session.command` 不必先 subscribe。

**命令应答**：`prompt` 的 ack 只表示"已受理并开始处理"，结果通过事件流返回；`abort`、`permission.respond`、`setModel`、`setTitle`、`slash`、`compact` 的 ack 表示执行结果（`compact` 等待摘要完成，前端对其 WS 请求超时为 180s，其余默认 15s）。

### 6.4 配置与环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 服务端口 |
| `HOST` | `127.0.0.1` | 默认仅本机；改 `0.0.0.0` 必须同时设 `AGENT_TOKEN` |
| `AGENT_HOME` | `~/.reprise-lab` | 运行时数据根目录（sessions、sidecar、artifacts、index.sqlite、全局配置）；SDK 的 `agentDir` 指向 `$AGENT_HOME/agent`（放 `models.json`、`auth.json`、`skills/`、`mcp.json`、`settings.json`），会话目录经 `SessionManager.create(cwd, $AGENT_HOME/sessions)` 指定 |
| `AGENT_WORKSPACE` | 进程 cwd | Agent 的工作目录（工具的 cwd）；工作区不存放应用托管的运行时配置，项目级技能 / MCP 配置在 `$AGENT_HOME/workspaces/<workspaceId>/` |
| `AGENT_TOKEN` | 空 | 设置后 REST/WS/`/v1` 需带 Bearer token；优先于 `config.json` 的 `apiServerKey`；本地默认不设 |
| `AGENT_DEFAULT_MODEL` | 配置文件 | 形如 `provider/modelId`；优先级高于 `config.json` |
| `AGENT_RING_SIZE` | `1000` | EventHub 每会话环形缓冲大小（越小越容易触发 needSnapshot） |
| `AGENT_PERMISSION_TIMEOUT_MS` | `300000` | 权限请求超时（毫秒），超时自动 deny |
| 模型密钥 | — | 沿用 pi-ai 约定（如 `ANTHROPIC_API_KEY` 等，以 SDK 为准） |

文件配置：`$AGENT_HOME/config.json`（我们自己的配置：`defaultModel`、`permissions: { allow, deny }`、`disabledSkills`、`apiServerKey`，由 runtime 读取并持久化，未知字段保留）；SDK 的全局设置文件是 `$AGENT_HOME/agent/settings.json`；项目级 SDK 设置（`$AGENT_WORKSPACE/.pi/settings.json`）不再读取（项目信任关闭，ADR-021）。

`.env` 文件（ADR-019）：服务启动时在读取其他环境变量之前，按顺序加载 `$AGENT_HOME/.env`（默认 `~/.reprise-lab/.env`）与 `$AGENT_WORKSPACE/.env` 到 `process.env`；优先级为 进程真实环境变量 > 工作区 `.env` > `$AGENT_HOME/.env`。仅补齐未定义变量，值不回显、不写日志（启动日志只报告文件与数量）；修改后需重启生效。加载后的变量可供 MCP 配置 `${VAR}` 插值（`headers` / `url` / stdio `env`）与技能中的 bash 命令（`$VAR` / `${VAR}`）使用；仓库提供 `.env.example` 模板，`.env` 保持被 `.gitignore` 忽略。

### 6.5 安全

- 默认监听 `127.0.0.1`；不改 `HOST` 就是本机单用户形态。对外暴露必须同时开启 `AGENT_TOKEN`。
- 鉴权中间件从 M1 起就存在，REST 与 WS 及 `/v1` 全部经过它：有效密钥 = `AGENT_TOKEN`（优先）或 `config.json` 的 `apiServerKey`（ADR-012，可在 `/settings/api-server` 设置/生成/关闭并热生效）；两者都未设置时放行（本机默认）；设置后 REST/`/v1` 要求 `Authorization: Bearer <token>`，WS 握手 query 带 token；比较使用 SHA-256 + 常量时间比较；不启用 Cookie，方便 TUI/CLI 等非浏览器客户端。`/api/health` 始终公开。
- Web 侧不做任何工具执行；所有工具在服务端由 SDK 执行。
- 权限门（`runtime/src/permissions`）：按工具名与参数模式匹配 `allow / ask / deny`。默认策略：只读类 allow；记忆工具 `memory_read/memory_search/memory_write` allow（M4，只读写 `$AGENT_HOME/memory/` 下的本工作区记忆，可在设置页移出 allow 或 deny）；shell、写文件、删除类 ask；MCP 工具 ask（可按 server 配置）；deny 列表最高优先。策略通过设置页（`PUT /api/settings`）动态更新，写入 `$AGENT_HOME/config.json`。
- 记忆隔离（M4，ADR-005）：记忆目录 `$AGENT_HOME/memory/<workspaceId>/` 与索引表 `workspace_id` 均按 `AGENT_WORKSPACE` 派生 id 隔离；`index.sqlite` 的所有查询/更新/删除都带工作区条件，启动时只从本工作区 Markdown 重建索引行，因此共享同一 `AGENT_HOME` 的不同项目实例互不可见。上下文注入只作用于单次 provider 请求（不落 JSONL）。
- `allow_session`（ADR-003 澄清）：按 `sessionId + 工具名` 缓存在 runtime 进程内（不在浏览器），**刷新页面/重连仍有效**；**归档会话、会话 dispose、服务端重启后失效**。每次调用仍先评估策略：deny 策略优先于会话授权；`abort` 只取消挂起请求，不清除会话授权。
- 权限门实现（ADR-001 A1）：作为**内联扩展**（`extensionFactories`）注册 `pi.on("tool_call")`，`await` `PermissionBroker` 的决策（经 WS 往返），拒绝时返回 `{ block: true, reason }`。M0 实测对内置工具、自定义工具、MCP 工具均生效；被 block 的调用不执行、不触发 `tool_result`，拒绝原因作为工具错误回填给模型。fail closed：钩子异常或超时按 deny 处理。权限门是策略与体验门，不是沙箱（工具在服务端进程权限下运行）。
- 项目信任（ADR-001 A6 / ADR-021）：SDK 的 `DefaultResourceLoader.reload()` 不传 `resolveProjectTrust` 时**默认信任**项目资源；runtime 加载时显式传 `resolveProjectTrust: async () => false`，不读取工作区 `.pi/` 下的 skills / extensions / prompts / themes / SYSTEM.md / settings.json——应用托管的项目级数据都在 `$AGENT_HOME/workspaces/<workspaceId>/`（ADR-020 / ADR-021）；工作区的 AGENTS.md / CLAUDE.md 上下文仍按 SDK 规则加载。
- 上下文注入（ADR-001 A3）：记忆召回等用 `pi.on("context")` 在每次 provider 请求前追加/裁剪消息（不落会话历史）；要持久写入用 `before_agent_start` 返回的 `message`，或 `ctx.sessionManager.appendCustomEntry` 自存状态；工具结果外置用 `pi.on("tool_result")` 改写 `content`（改写后的内容才落库与回给模型）。
- 评测隔离与晋升门禁（M5，ADR-006）：评测会话运行在 `$AGENT_HOME/evals/sandbox/<runId>/task-<n>/` 的一次性沙箱中（复制工作区技能快照 + 候选覆盖 + 任务 fixture），自动允许工具但不加载 MCP/记忆工具，不触碰真实会话/工作区，结束后删除沙箱；任务文件路径必须为安全相对路径（拒绝绝对路径/`..`）。提案晋升要求 `status=passed` 且回查评测记录与提案内容严格一致，未通过门禁的改动静止于提案记录，无法写入生效目录；git 提交为尽力而为（仅工作区内文件、无仓库时跳过）。场景绑定评测（ADR-013）额外读取 `$AGENT_HOME/scenarios/<id>/` 下的场景技能目录与提示词目录，并通过桩工具离线回放录制的 MCP 返回值，仍不连接真实 MCP；场景内晋升只写场景目录，不触碰工作区与全局提示词。
- 离线回放/测试内核（ADR-001 A4）：`$AGENT_HOME/agent/models.json` 注册一个指向本地 OpenAI 兼容 mock 服务的自定义 provider，可全离线跑通 SDK 闭环（`spikes/m0` 已验证）；真实供应商凭据走 `auth.json` 或环境变量。
- CORS：仅开发模式放开 Vite dev server 源；生产同源托管不需要 CORS。
- 请求体大小限制、WS 消息大小限制（默认 1MB）。

### 6.6 OpenAI 兼容 API（`/v1`，Hermes 风格；ADR-007）与异步 Runs API（`/v1/runs`；ADR-008）

为外部客户端（OpenAI SDK / Open WebUI / LangChain / curl / 脚本）提供与 OpenAI Chat Completions 兼容的 Agent API Server，并额外提供轻量异步运行端点，复用同一访问密钥鉴权（`AGENT_TOKEN` 环境变量优先，或 `config.json` 的 `apiServerKey`，见 §6.9）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/models`、`/v1/models/:id` | 以 OpenAI `model` 对象列出运行时可用的 `provider/modelId`（`owned_by` 为 provider） |
| POST | `/v1/chat/completions` | 请求体为 OpenAI Chat Completions（宽松接受未知字段）；支持 `stream: true` 的 SSE 流式（role/delta/finish_reason、`stream_options.include_usage` 的 usage chunk、`[DONE]`） |
| POST | `/v1/runs` | 异步提交一次运行（`input` 字符串或消息数组、`model?`、`conversation_id?`、`permission_mode?`、`instructions?`、`metadata?`），受理后立即返回 `202` + run 对象（`X-Run-Id` / `X-Conversation-Id` 头） |
| GET | `/v1/runs` | 列出 run（`conversation_id` / `status` / `limit` 过滤，最新在前） |
| GET | `/v1/runs/:id` | 轮询 run 状态 / `output` / `usage` / `tool_calls` / `error`；未知 id 404 `run_not_found` |
| POST | `/v1/runs/:id/cancel` | 取消运行中的 run（`abort` 会话，最多等 3s 进入 `cancelled`；终态幂等返回） |
| GET | `/v1/runs/:id/events` | SSE 事件流：`run`（run 快照）、`message.delta`（文本增量）、`tool`（`started` / `completed`）、`done`；支持 `Last-Event-ID` / `?after=` 回放，`done` 后关闭 |

- 请求映射：取最后一条 `user` 消息（文本或 `[{type:"text"}]`）作为本轮 prompt；`system`/`developer` 消息前置拼接到用户输入；`model` 可为 `provider/modelId`、`provider:modelId` 或裸 id（缺省用默认模型）；未知模型 404 `model_not_found`。
- 会话映射：body 的 `conversation_id` / `session_id` / `thread_id` 或请求头 `X-Conversation-Id` / `X-Session-Id` 复用已有 runtime 会话（服务端保存多轮历史），不传则新建会话；响应顶层附带 `conversation_id` + 响应头 `X-Conversation-Id`。会话就是普通 runtime 会话（Web 侧栏/快照/回放可见）。
- 权限：沿用策略引擎（allow/deny 规则始终生效）；`permission_mode` 控制策略为 `ask` 时：`deny_ask`（默认，自动拒绝，工具错误回填给模型）、`auto_allow`（自动单次允许）、`wait`（挂起等 Web/人工确认）。
- 响应：非流式返回 `chat.completion`（`choices[0].message.content` 为本次 run 所有助手文本段，`finish_reason: "stop"`，`usage` 为本次 run 的 token 增量）；流式仅转发文本 delta，客户端断开时 abort 运行。
- 错误：统一 OpenAI 错误体 `{ error: { message, type, param?, code? } }`；未授权 401 `invalid_api_key`；未知 `/v1/*` 返回 JSON 404 而非 SPA。
- 请求头透传（ADR-009）：`/v1/chat/completions` 与 `POST /v1/runs` 会把入站请求头带入 MCP 转发上下文（仅内存）；MCP 服务器在 `mcp.json` 中配置 `forwardHeaders` / `headersFromRequest` 后，对应头会发往 HTTP MCP（`Authorization` 只能由业务头映射，API 的 `AGENT_TOKEN` 永不转发）；解析出转发头时使用按身份隔离的连接池，无转发头时使用共享静态连接。Web/WS 会话不携带入站头。
- 场景选择（ADR-010）：请求必须用 body `scenario_id` 或请求头 `X-Scenario-Id` 指定场景，缺失返回 400 `scenario_required`（`param: "scenario_id"`）。新会话按 `model ?? scenario.model ?? 默认模型` 选模型并绑定场景；已有会话携带不一致的场景（含无场景旧会话）返回 409 `scenario_mismatch`，未知场景 404 `scenario_not_found`；未指定 `model` 续聊时保持会话当前模型。chat 响应带 `scenario_id` 与 `X-Scenario-Id`，run 对象记录 `scenario_id`。

### 6.7 场景配置（Scenario；ADR-010）

场景（Scenario）把一组按场景复用的配置打包：默认模型、可用 MCP 服务器、技能白名单、权限规则覆盖与系统提示词规则；会话创建时绑定场景，绑定关系写入会话 JSONL 自定义条目 `reprise-lab.scenario`（分叉可继承）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/scenarios` | 场景列表 |
| POST | `/api/scenarios` | 创建场景 `{ id, name, description?, model?, mcpServers?, skills?, permissions?, systemPrompt? }`（重复 id 400 `INVALID_COMMAND`；未知模型 400 `MODEL_NOT_FOUND`） |
| GET | `/api/scenarios/:id` | 读取场景；未知 404 `NOT_FOUND` |
| GET | `/api/scenarios/:id/resources` | 场景内容查看：`{ scenario, skills, prompts }`（场景专属技能含 SKILL.md 内容 + 提示词片段）；未知 404 `NOT_FOUND` |
| POST | `/api/scenarios/:id/skills` | 新增场景技能（写入 `scenarios/<id>/skills/<name>/SKILL.md`，frontmatter 自动生成；有限白名单自动追加该技能并刷新场景会话）；重复/非法 400 `INVALID_COMMAND` |
| PUT | `/api/scenarios/:id/skills/:name` | 替换场景技能 SKILL.md 内容（frontmatter name 必须一致，刷新场景会话）；未知 404 `NOT_FOUND` |
| DELETE | `/api/scenarios/:id/skills/:name` | 删除场景技能目录并从有限白名单移除；未知 404 `NOT_FOUND` |
| POST | `/api/scenarios/:id/prompts` | 新增提示词片段 `{ name, content }` → `scenarios/<id>/prompts/<name>.md`；重复/非法 400 `INVALID_COMMAND` |
| PUT | `/api/scenarios/:id/prompts/:name` | 更新提示词片段内容；未知 404 `NOT_FOUND` |
| DELETE | `/api/scenarios/:id/prompts/:name` | 删除提示词片段；未知 404 `NOT_FOUND` |
| PUT | `/api/scenarios/:id` | 全量更新（body id 必须与路径一致）；空闲绑定会话立即重建生效，运行中的会话在 run 结束后生效 |
| DELETE | `/api/scenarios/:id` | 删除场景目录（含 `skills/` 与 `prompts/`）与配置；原会话回退为无场景（`scenarioId: null`）；绑定该场景的评测任务集之后运行返回 404 `NOT_FOUND`（ADR-013） |

- 存储：`$AGENT_HOME/scenarios/<id>/scenario.json` + 场景专属技能目录 `$AGENT_HOME/scenarios/<id>/skills/<skill>/SKILL.md` + 场景提示词目录 `$AGENT_HOME/scenarios/<id>/prompts/<name>.md`（ADR-013）。
- 字段语义：`model` 仅作为该场景新会话默认模型；`mcpServers` 为 `null` 时用全部 MCP 服务器，数组时只把列出的服务器工具绑定到会话（`[]` 为无 MCP）；`skills` 为白名单（`null` = 全部全局启用技能，场景目录技能同样受白名单约束，全局禁用始终生效）；`permissions.allow/deny` 与全局策略取并集（追加模式，deny 优先，按会话实时计算）；`systemPrompt` 与场景提示词片段（`prompts/*.md`，按名称排序）每次 agent loop 追加在全局活跃提示词之后（`systemPrompt` 在前、片段在后，ADR-013）。
- 会话 API：`POST /api/sessions { scenarioId }`；`SessionInfo` / 列表 / 快照返回 `scenarioId`。
- Web：`/settings/scenarios` 管理页（列表/新建/编辑/删除均使用弹窗；查看弹窗展示场景规则、场景专属技能与提示词片段，并可添加/编辑/删除场景技能与提示词片段）；侧栏新会话下方场景下拉只列出场景（不再提供「无场景」选项，选择存 `localStorage`），会话行显示场景名；聊天页显示场景徽标。必须有场景才能对话：未选择场景时草稿页提示先选场景并禁用输入框，未绑定场景的旧会话只读并提示无法继续对话。
- 限制：无场景专属 `AGENTS.md`/多文件规则；`mcpServers` 不校验存在性；场景删除不级联删除场景记忆（记忆保留原 `scenarioId`，可在 `/memory` 查看、改归属或删除）。场景绑定的评测见 §6.10；场景级记忆见 §9.5（ADR-016）。
- 限制：客户端 `tools` 不生效（Agent 使用服务端工具自主执行，响应不返回 `tool_calls`）；`/v1/responses`、`/v1/embeddings`、`n>1`、采样参数透传未实现。
- 异步 runs（ADR-008）：run 状态 `queued → in_progress → completed | failed | cancelled`，字段含 `conversation_id / model / input / output / usage / error / permission_mode / tool_calls / metadata?` 与 `created_at / started_at / completed_at / failed_at / cancelled_at`；持久化在 `$AGENT_HOME/api/runs/<runId>.json`，启动时把遗留的非终态 run 标记为 `failed`（`server_restarted`）。权限模式、输出拼接、usage 增量口径与 chat completions 一致；事件仅保留内存缓冲（每 run 最多 5000 条），重启后不可回放。同一会话同时只允许一个活跃 run（否则 409 `conversation_busy`）；未实现 OpenAI Assistants/Threads 完整对象模型、steps 与客户端工具回调。

### 6.8 模型配置管理（ADR-011）

以 SDK 原生 `$AGENT_HOME/agent/models.json` 为唯一存储，通过 REST 与 Web 页面管理 Provider 与聊天模型，保存后热刷新 `ModelRuntime`，立即影响新会话、模型切换、场景校验、评测与 `/v1` 接口。

- **存储与校验**：`ModelConfigStore` 保留未知字段/`$schema`/非聊天（image、classifier）条目；每次写入前用 SDK（临时文件 + `ModelRuntime.create({ refreshOnCreate: false })`）校验 schema 与 Provider 组合，失败不落盘；原子写（临时文件 + rename）；运行时在校验后刷新失败则回滚原文并重新刷新。`models.json` 须为严格 JSON（不保留注释）。
- **动态刷新**：`kernel.refreshModels()` = `ModelRuntime.refresh({ allowNetwork: false })` + 重算 `getAvailable()`/`kernel.models`/`kernel.defaultModel`。启动时用无 `models.json` 的探针 runtime 记录内置 Provider 与内置模型 ref 集合，用于标记 `builtin`（不触网）。在线旧会话保留旧模型对象，不强制重建。
- **目录语义**：`models` = 可用模型（Provider 凭据就绪，`getAvailable()`）∪ models.json 中显式配置的聊天模型；字段 `available`（凭据就绪，可被会话/`/v1/models` 使用）、`configured`（models.json 条目）、`builtin`（SDK 内置目录包含）、`headers`（脱敏）、`cost`、`input`、`contextWindow`、`maxTokens` 等。`providers` = 内置 Provider（约 45 个）+ models.json Provider + 模型引用的 Provider，字段含 `builtin/configured/apiKeySet/apiKeySource/apiKeyRef/headers(脱敏)/authConfigured/authSource/modelCount`。无凭据的自定义 Provider 下模型保存成功但 `available: false`，不进入 `/api/config.models` 与 `/v1/models`。
- **输入校验**：Provider ID `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；模型 ID 1–200 字符且不含空白/控制字符（可含 `/`，REST 路径中需 URL 编码为单段，如 `org%2Fmodel-a`）；`baseUrl` 须 `http(s)://`；`api` 1–64 字符（表单给出常见候选：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 等）；`contextWindow/maxTokens` 正整数；`cost` 四项非负数（$/百万 tokens）；`headers` 名称符合 HTTP token 且最多 50 个。自定义 Provider（非内置）最终必须具有 Provider 级或模型级 `baseUrl` + `api`。重复模型（含内置）400 `INVALID_COMMAND`；未知模型/Provider 404 `NOT_FOUND`（会话/场景创建时未知模型仍为 400 `MODEL_NOT_FOUND`）。
- **更新语义**：`PUT /api/models/:provider/:modelId` 为部分更新；对仅存在于内置目录的模型，首次更新以当前有效值（name/api/baseUrl/reasoning/input/contextWindow/maxTokens/cost）生成完整覆盖条目再应用补丁；删除覆盖条目后回退内置目录（无凭据的内置模型随之从目录隐藏）。删除/删 Provider 时若会让被场景 `model` 引用的模型消失则拒绝并列出场景 id。
- **默认模型回退**：模型删除或凭据清除导致当前默认模型不再可用时，回退到 `kernel.defaultModel` 并写回 `config.json`。
- **密钥脱敏**：`apiKey` 永不回传明文，仅 `apiKeySet` + `apiKeySource`（`literal | env | command`）+ `apiKeyRef`（`$ENV`/`${ENV}`/`!command` 引用原文，字面量为 `null`）；`headers` 中匹配 `authorization|api[-_]?key|token|secret|cookie|password|credential` 的敏感头字面量值显示为 `••••`（env/command 引用保留）。更新时回传 `••••` 视为保留已有密文；`apiKey` 省略保持、`null`/空串清除。
- **检测 / 获取模型 / 上下文默认值（ADR-014）**：`POST /api/models/probe` 与 `POST /api/models/defaults` 为只读探测，不修改 `models.json`；依次合并表单覆盖、models.json raw、SDK auth/默认端点，解析 `$ENV`/`!command` 密钥与请求头（`••••` 保留密文），调用上游 `GET /models` 并把上下文/最大输出/推理/图片/费用与模型目录合并（来源 `provider | catalog | default`）。
- **Web**：`/settings/models` → `ModelsPage`：模型列表（搜索、Provider 过滤、可用/配置/内置/默认徽标、费用与请求头摘要；设为默认/编辑/删除）+ 新建/编辑表单（可选已有 Provider 或新建 Provider 并填 baseUrl/api/apiKey）；Provider 区（活跃卡片含凭据状态与来源、API Key 来源、请求头；折叠的「其他内置 Provider」；新增/编辑/删除配置，API Key 留空保持或勾选清除）。
- **限制**：不管理 image/classifier 模型与 `auth.json`/OAuth 登录流程；SDK 不在加载时校验未知 `api` 字符串；运行中的在线会话不热切换模型；`models.json` 含注释时 API 修改会报解析错误。

### 6.9 API Server 访问密钥管理（ADR-012）

- **有效密钥优先级**：`AGENT_TOKEN` 环境变量（非空时优先，页面只读 `envOverride: true`）→ `config.json` 的 `apiServerKey` → 未设置（本机放行）。`AGENT_TOKEN` 存在时 `PUT /api/api-server` 返回 400 `INVALID_COMMAND`。
- **接口**：`GET /api/api-server` → `{ authEnabled, keySource: "env" | "config" | null, envOverride, keyPreview }`（`keyPreview`：长度 ≥ 16 时为前 4 位 + `••••` + 后 4 位，否则 `••••`；绝不返回完整密钥）。`PUT /api/api-server` 请求体 `{ action: "set", key }`（trim 后 8–256 字符、不含空白）、`{ action: "generate" }`（`pi_` + 24 字节随机数 base64url，共 35 字符）或 `{ action: "disable" }`；成功返回同 GET 字段 + `key`（set/generate 返回完整新密钥一次；disable 为 `null`）。启用认证后这两个接口自身也需要 Bearer 密钥。
- **热生效**：服务端启动时读取 env 与配置密钥并维护有效密钥；`PUT` 成功后同步内存中的 `configKey`，旧密钥立即失效（无宽限期）；`disable` 立即关闭认证并从 `config.json` 删除字段。`/api/*`（除 `/api/health`）、`/ws`（4401）、`/v1/*`（OpenAI 401 `invalid_api_key`）全部生效。
- **Web**：`/settings/api-server` → `ApiServerPage`：Base URL 与复制、接口列表；认证状态、脱敏预览、来源、`AGENT_TOKEN` 只读说明；自定义密钥输入 + 保存、生成新密钥（已有密钥时确认）、关闭认证（确认）；「新密钥（仅显示一次）」+ 复制；`curl` 示例。变更成功后页面调用 `setToken` 同步 `localStorage` 并 `wsClient.reconnect()` 重连 WS，`disable` 清空本地令牌。`TokenGate` 提示更新为访问密钥或 `AGENT_TOKEN`。
- **限制**：单一共享密钥（无多密钥/作用域/轮换宽限期）；密钥在 `config.json` 中明文保存；手工修改配置文件需重启；既有 WS 连接不会被主动断开。

### 6.10 场景 RSI 与离线 MCP 回放（ADR-013）

- **场景绑定评测**：`EvalSuite.scenarioId` 可选；`EvalRun` / `EvalProposal` 记录 `scenarioId`。绑定的任务集在隔离沙箱中叠加场景上下文：模型 = 场景 `model` ?? 运行时默认模型；技能 = 场景白名单（有限时；候选技能评测时并入候选名）+ `$AGENT_HOME/scenarios/<id>/skills`；提示词追加顺序 = 全局活跃提示词 → 场景 `systemPrompt` → 场景提示词片段（`prompts/*.md`）→ 候选内容（同名片段被候选替换）。沙箱仍自动允许工具、不连接真实 MCP/记忆，权限策略不在评测中强制执行。场景被删除后绑定任务集运行返回 404 `NOT_FOUND`（「场景不存在：…」）。
- **离线 MCP 回放**：任务可带 `mcpReplay: [{ tool, args?, result, isError?, description? }]`（`tool` 匹配 `^[A-Za-z_][A-Za-z0-9_]{0,79}$`，`result` ≤ 200000 字符，最多 50 条）。隔离内核为每个录制工具注册桩工具（参数 schema 从录制参数推断，`additionalProperties: true`），执行时由 `McpReplaySession` 返回录制文本：优先参数完全一致，其次无参数录制条目，否则同工具条目按使用次数最少 + 录制顺序轮转；未录制工具返回错误文本。桩工具走同一轨迹收集，`tool_called` 检查照常评分。
- **从场景会话导入**：`POST /api/evals/suites/from-session`（`createEvalSuiteFromSession`）读取会话 JSONL（须含 `reprise-lab.scenario` 绑定条目）：默认取最后一个用户轮次（`includeAllTurns: true` 每轮一个任务），段内配对 `mcp__*` 工具调用与录制结果（无结果的调用跳过，重复调用保留，超过 200000 字符截断），生成任务 `turn-N` / 「第 N 轮」、`mcpReplay` 夹具与检查项（调用方 `checks` + 去重后的录制工具 `tool_called`；为空时回退输出非空正则）。导入为导入时刻的快照，之后修改会话需重新导入。
- **场景内晋升**：绑定场景的任务集提案批准后：技能写入 `$AGENT_HOME/scenarios/<id>/skills/<name>/SKILL.md`，有限白名单自动追加该技能并重建空闲场景会话；提示词写入 `$AGENT_HOME/scenarios/<id>/prompts/<name>.md`（下一轮 agent loop 生效）。不写项目级技能目录与 `$AGENT_HOME/agent/prompts/`、不做 git 提交；全局任务集提案晋升到 `$AGENT_HOME/workspaces/<workspaceId>/skills/`（ADR-020，同样不做 git 提交）。
- **Web**：`/evals` 增加场景筛选（全部 / 具体场景 / 全局）、从场景对话记录导入表单（场景 → 会话 → 任务集 ID/名称 → 额外关键词 / 全部轮次）、任务集/运行/提案场景徽标、任务「离线回放 MCP：…（N 次调用）」摘要、提案场景晋升目标提示。
- **限制**：不采集非 MCP 工具与任务 `files`；多轮任务不携带前序上下文；回放匹配为参数精确/顺序轮转的启发式；尚未自动挖掘轨迹生成提案；场景任务集不能晋升到全局目录（反之亦然）；场景删除后需手动改绑任务集。

### 6.10.1 评测 RSI v2 与显式改进循环（ADR-022）

- **会话选区与链路分析**：`POST /api/evals/analyses`（`analyzeEvalSession`）读取场景会话的轮次范围 / 时间段，隔离调用模型输出结构化 `EvalDiagnosis`（summary、findings、taskDrafts、adviceIds）；mcp / mixed 发现生成 `EvalAdvice`（`source.analysisId + findingId`），不进评测门禁。改进循环通过 `POST /api/evals/cycles/:id/analyze` 编排：`beginCycleAnalysis` → 校验会话存在且场景一致 → `analyzeSession`（循环 goal 作为 `problemNote`，来源轮次 / 时间段）→ `linkCycleDiagnosis`，失败调用 `abortCycleAnalysis` 恢复状态；通用分析接口不隐式创建循环。`DELETE /api/evals/analyses/:id` 删除诊断（相关任务集 / 提案 / 建议保留，循环清除 `diagnosisId`）。
- **候选目标槽位**：`EvalCandidate.target` ∈ `scenario_skill` / `scenario_prompt` / `scenario_system_prompt` / `global_skill` / `global_prompt`；`buildPromptAppend` 对 `scenario_system_prompt` 原位替换、对同名片段替换；晋升按槽位落盘（场景 systemPrompt 更新后 `refreshScenarioSessions`；场景技能写入并追加白名单；全局目标不产生工作区 git 提交）。同名技能覆盖优先级：场景目录 > 项目级 > 用户级，隔离评测中沙箱候选技能最高（`overlaySkills`）；管理列表 / 读写 / 删除、链路分析可见技能、普通会话、隔离评测与环境摘要都使用同一套有效技能解析（`loadEffectiveSkills`），无场景管理操作只在项目级与用户级间解析；技能候选与晋升会从当前生效技能目录复制 scripts / references 等同级资源。
- **任务与评分**：`EvalTask` 支持 `context` 前序上下文、`source` 证据、`split`（target / regression / holdout）、`rootCause`、`expectations`（人工确认后生效）、`mcpReplaySelection`；`EvalTaskResult` 记录 `vector`、`replay` 统计、`traceRef`（完整轨迹 artifact）、`usage`（tokens）；`EvalRun` 记录 `scoreVector`、`editableScore`（排除 `rootCause=mcp` 任务）、`blockedByMcp`、`usage { totalTokens, avgTokensPerTask }`、`mcpReplaySource`、`mcpMock`、`fixtureSetIds`、`capturedMcpReplay`。演示/回放夹具：`McpFixtureSet` 支持当时录制人工勾选（`POST /api/evals/suites/:id/tasks/:taskId/replay-selection`）与基线捕获（MCP mock）。
- **门禁与 Pareto**：`evaluateGate`（ε = 0.02）在可编辑任务上做逐任务无回归 + 可编辑均分 ≥ `passThreshold` + 存在 `split=target` 时 target 均分严格提升；`approveProposal` 回查评测记录并复算同一门禁。GEPA 演化以逐任务分数向量计算非支配前沿（可行候选优先，全部同分互不支配），`feasible` 由门禁决定，MCP 根因任务不计入适应度。
- **机械检查（评测前确定性校验）**：`runtime/src/evals/mechanical.ts` —— 正文非空、长度限制（prompt/systemPrompt ≤ 8000，skill ≤ 100000）、与当前生效内容去空白后不同、SKILL.md frontmatter 合法（name 一致 / description 非空）为阻断项；章节标题保留 < 50% 为警告。阻断失败不消耗评测运行：`generateCandidateFromDiagnosis` 直接失败并记录事件，`evaluateProposal` 置提案状态 `checks_failed` 且不跑评测，演化候选标记 error / `mechanical_checks` 并跳过评测，`approveProposal` 再次复核阻断项并拒绝晋升。
- **GEPA 演化**：`POST /api/evals/evolutions`（异步作业 `evolution_run`）持久化 `EvolutionRun`（种子 / 反思 / 合并、代际、谱系、逐任务分数、成本 `evalRuns / reflectionCalls / tokens / wallClockMs`、`stage` 实时阶段、`evaluating` 候选、stopReason），支持取消与检查点恢复（不重跑基线、不重评已评测候选）；预算硬上限 `maxGenerations / maxEvalRuns / maxCandidates / maxReflectionCalls / wallClockMs`；连续 2 代前沿不变早停。仅可行的已评测候选可物化为 `EvalProposal` 并走审批晋升。
- **显式改进循环 EvalCycle**：`EvalCycle`（`cyc_<12hex>`，`$AGENT_HOME/evals/cycles/<cycId>.json`）字段 `{ title, goal?, scenarioId, source{sessionId,sessionTitle?,turnRange?,timeRange?}, diagnosisId?, suiteId?, baselineRunId?, baselineScore?, workingBaselineRunIds: { recorded?, baseline_mock? }, workingBaselineStale?, analysisOperationId?, evolutionIds[], proposalIds[], promotedProposalId?, postPromotionRunId?, status, events[], latestActivityAt?, createdAt, updatedAt }`，事件最多 300 条（`cycle.created/updated/archived/abandoned/reopened`、`analysis.started/interrupted`、`diagnosis.linked`、`suite.created`、`baseline.run`、`candidate.created/materialized/rejected_by_checks`、`proposal.evaluated/promoted/rejected`、`evolution.started/resumed/finished`、`post_check.run/failed`）。仅 `POST /api/evals/cycles` 显式创建；一个循环最多绑定一个任务集（`EvalSuite.cycleId`，重复 409 `INVALID_STATE`，场景必须一致；绑定中的任务集不可删除，删除返回 409）；提案 / 演化归属循环时带 `cycleId`，不能通过修改 / 评测移动到其他循环；诊断是可复用输入快照，不随循环创建或删除。状态：`draft | analyzing | ready | evolving | awaiting_approval | promoted | abandoned | archived`，非终态由 `refreshCycleStatus` 依据提案 / 演化状态重算；分析用 `analysisOperationId` 防止迟到回调覆盖状态，重启时清理中断的 `analyzing` / `generationStage` / `evaluating` 并保留已上线事实；`archived` / `abandoned` 为只读（分析、任务集 / 导入、回放选择、提案创建 / 修改 / 评测 / 审批 / 驳回、演化启动 / 恢复、物化、复测、重命名均 409），可 `reopen`。**工作基线与上线前参照**：`workingBaselineRunIds` 按评测模式分别保存当前工作基线（`recorded` / `baseline_mock`），`workingBaselineStale` 由服务端计算；晋升后清空两组工作基线（并清除 `postPromotionRunId`），下一次候选评测 / 演化按模式重跑基线；`baselineRunId` 固定保留上线前参照，晋升后运行基线只追加事件「上线后运行基线（保留上线前基线）」，仅在尚无记录时才回填。审批要求提案 `baselineRunId` 等于对应模式的工作基线。删除循环前需取消并等待本循环在途作业 / 分析 / 演化结束，复测迟到回调不会重建已删除循环。
- **上线后复测**：`POST /api/evals/cycles/:id/post-check`（异步作业 `cycle_post_check`）先校验循环可操作、任务集存在且已有晋升提案，以同一任务集重跑基线（`baseline: "skip"`）写入 `postPromotionRunId` 与 `post_check.run` 事件，失败写入 `post_check.failed`；不覆盖上线前基线。
- **报告聚合**：`GET /api/evals/cycles/:id/report`（可选 `?baselineRunId=` 选择同任务集的历史基线运行：仅允许非候选、`completed`、无运行 / 任务级错误、结果完整且分数有效的运行；无绑定 / 跨任务集 / 候选 / 不存在返回 404，同任务集未完成或有执行错误返回 409；默认参照缺失时报告仍可打开并显示证据缺失）返回 `cycle`、`diagnosis`、`suite`、`baselineRun`、`baselineMetrics`（taskCount / passRate / avgScore 全量均分 / editableScore 可编辑均分 / fixtureKey / 平均延迟 / 平均工具调用 / 平均 Tokens）、`issues`（基线期望命中、按 finding 关联的建议数、关联候选编号；基线来自不同任务集修订或评分规则时不计算当前任务命中）、`candidates`（提案与演化候选统一编号 A/B/C…，含可编辑分、评测分、相对自身评测时基线的可编辑分基线分、passRate、fixtureKey、activeContent、机械检查、门禁原因、逐任务分数、成本）、`pareto`、确定性 `recommendation`（可行且无机械阻断 → 可编辑分 → 延迟 / 工具调用 / Tokens → 创建时间；推荐理由注明候选自身基线参照运行）、`postCheckRun` / `postCheckBaselineRunId` / `postCheckBaselineMetrics` / `postCheckComparable` 与 `timeline`（循环事件）。候选增量与 Pareto 纵坐标统一使用 `editableScore`（不回退全量均分；任一方缺失显示 `—`；任务集修订 / 评分版本 / 回放夹具不兼容时不计算增量）。
- **平台端内部路由**（仅供 `/evals` 页面使用，不作为对外契约）：`PATCH /api/evals/suites/:id/tasks/:taskId/expectations`、`POST /api/evals/suites/:id/tasks/:taskId/replay-selection`、`/api/evals/advice*`、`/api/evals/analyses*`（含 DELETE）、`/api/evals/evolutions*`、`/api/evals/cycles*`（列表 / 创建 / 详情 / 更新 / 删除 / archive / abandon / reopen / analyze / suite / import / candidates / proposals / evolutions / report / post-check）；旧 `/api/evals/campaigns*` 已移除（404）。
- **Web**：评测与自进化提升为与设置平级的一级入口。`/evals` 为改进循环列表与新建（场景 / 会话 / 可选标题 / 目标；进行中循环卡片含状态、目标、基线分、建议下一步与打开 / 归档 / 放弃 / 删除；历史区含已放弃 / 已归档与重开 / 删除；场景筛选）；`/evals/cycles/:id/:stage` 为循环工作区（阶段 `analyze | tasks | evolve | approve`，缺省按 `suggestedStage` 重定向），`EvalsLayout` 二级菜单为四阶段（链接带循环 id）+ 改进循环 / 运行记录 / 诊断管理，面包屑「评测与自进化 / 循环标题 / 阶段」。工作区头部支持行内重命名、重开 / 归档 / 放弃 / 删除、运行基线，终态显示只读横幅并禁用修改。四阶段嵌入对应报告章节：问题清单、基线指标与逐任务表（可切换同任务集历史基线）、候选矩阵、Pareto（X 轴延迟 / 工具调用 / Tokens，前沿虚线，≥2 前沿时「从当前前沿继续演化」）、回测对比表（可编辑均分 / 目标均分 / 通过率 / 逐任务 / 成本 / Δ / 门禁；按夹具集分组，与基线夹具集不同不计算 Δ）、推荐、候选详情（相对当前生效内容的行级 diff、机械检查、门禁原因、逐任务得分）、上线后复测（成本类指标增加标红、降低标绿）与循环时间线。各阶段底部有「下一步」引导卡（分析完成→确认任务集；无基线→运行基线；基线完成无候选→去第 3 步生成与演化 / 生成单候选并评测；已有候选→去第 4 步审批与建议）。诊断管理页仅保留查看 / 收起 / 删除 / 关联循环跳转，不再提供跨循环操作。
- **限制**：不引入 rubric / LLM-as-judge 检查；不自动应用候选或 MCP 建议；MCP 回放仍为参数精确 / 轮转启发式；场景内晋升不产生 git 提交，场景任务集与全局任务集不互相迁移；候选仍为单个 SKILL.md / 提示词文本（不打包多文件 diff）；历史基线切换仅限同任务集已完成且无执行错误的运行，且不改变工作基线或审批资格。

### 6.11 模型检测 / 获取模型 / 上下文默认值（ADR-014）

- **接口**：`POST /api/models/probe`（`ModelProbeInput → ModelProbeResult`）与 `POST /api/models/defaults`（`{ provider, id } → ModelDefaults`），均为只读操作，不写 `models.json`。
- **协议支持**：`probeEndpointFor` 支持 OpenAI 兼容（`GET {baseUrl}/models` + Bearer）、`anthropic-messages`（`/v1/models` + `x-api-key` + `anthropic-version: 2023-06-01`）与 `google-generative-ai`（`/models` + `x-goog-api-key`）；Vertex / Bedrock / Azure / OpenAI Codex 返回 `ok:false`「暂不支持」。默认 10s 超时；非 2xx 返回 `HTTP <status>：<detail>`，网络错误返回 `连接失败` / `请求超时`，不包含密钥。
- **配置解析**：`baseUrl`/`api` 优先级 表单覆盖 → models.json raw → SDK auth `baseUrl` → SDK Provider 默认端点（`kernel.getProviderEndpointDefaults`）；`apiKey` 为 表单覆盖 → models.json raw → SDK auth（`kernel.resolveProviderAuth`）；`headers` 合并 SDK auth、models.json raw 与表单值（`••••` 保留 raw 密文）；`$ENV`/`${ENV}` 与 `!command` 引用由 `resolveConfigValue` 解析（与 SDK 一致），解析失败直接返回 `ok:false` 与原因。
- **元数据解析与默认值**：`parseModelsResponse` 归一化 `data[]` / Google `models[]`（id、名称、上下文窗口、最大输出、推理、图片输入、OpenRouter 风格定价/每百万 tokens 费用）；随后 `probeModelProvider` 用 `kernel.getModelRecords` 补全缺失字段并给出 `contextSource`：上游元数据 `provider` → 模型目录 `catalog` → 默认 `128000 / 16384` `default`。`resolveModelDefaults` 仅查本地目录（不触网），查不到返回 `default`。


### 6.12 页面内 Skills / MCP 配置与拖拽上传（ADR-018）

- **Skills**：
  - `POST /api/skills`（`CreateSkillInput { name, description, content?, scope: "project" | "global" }`）→ 201 `SkillDetail`：生成 frontmatter（`name` / `description`）写入 `<scope>/<name>/SKILL.md`（project = `$AGENT_HOME/workspaces/<workspaceId>/skills`，global = `$AGENT_HOME/agent/skills`）；技能名遵循 Agent Skills 规范（小写字母、数字、连字符，≤ 64 字符），跨作用域名唯一。
  - `PUT /api/skills/:name/content`（`{ content }`）→ `SkillDetail`：校验 frontmatter（`description` 必填、`name` 必须等于路径中的技能名）后覆盖 `SKILL.md`。
  - `DELETE /api/skills/:name` → `{ ok: true }`：仅允许删除 project / global 作用域内由页面管理的技能目录（根级 `.md` 技能则删除该文件），同时清理 `config.json` 的 `disabledSkills`。
  - `POST /api/skills/upload`（路由级 `bodyLimit` 4 MB；`{ scope, overwrite?, files: [{ path, contentBase64 }] }`，单文件 ≤ 256 KB、单次 ≤ 100 个文件 / 2 MB 解码后）→ `{ skills, overwritten }`。按落点目录分组：技能文件夹（`my-skill/SKILL.md` + 支撑文件）→ 一个技能；含多个技能子目录的父文件夹 → 每个技能一个；直接拖入 `SKILL.md` / `.md` → 以 frontmatter `name`（或文件名）命名。路径拒绝 `..` 并忽略 `__MACOSX`、隐藏文件 / 目录与 `node_modules`；同名技能需 `overwrite: true` 才覆盖（跨作用域同名直接冲突），写入采用临时目录 + 重命名，覆盖时清理旧目录。
  - 以上操作完成后 `reloadLiveSessions()` 使空闲在线会话重新加载技能与斜杠命令。
- **MCP**：
  - `GET /api/mcp/status` 的每个服务器新增 `config`（`McpServerConfigView`，按生效配置合并并脱敏：敏感请求头 / 环境变量字面量显示 `••••`，`${VAR}` 与环境变量引用保持可见）。
  - `POST /api/mcp/servers`（`CreateMcpServerInput { name, scope?, transport, ... }`）→ 201 `McpStatus`；`PUT /api/mcp/servers/:name`（`McpServerConfigInput`）→ `McpStatus`；`DELETE /api/mcp/servers/:name` → `McpStatus`（同时移除 global / project 两个文件中的同名项）。`scope` 新建默认 project、更新默认保持原作用域，修改 `scope` 会迁移配置；写入前经 `validateMcpServerConfig` 与 `parseMcpForwardConfig` 校验，保留已有条目中的未知字段，`••••` 占位符保留已存密文，`enabled` 缺省沿用原值（新建为 true）；`mcp.json` 顶层其他字段与同文件其他服务器保持不变。
  - 每次增删改后 `McpManager.reload()` 重连 / 重注册并 `reloadLiveSessions()`。
- **Web**：`/settings/skills` 新增拖拽上传区（文件夹拖拽、`webkitdirectory` 文件夹选择、多文件选择、作用域选择与「同名时覆盖」）、新建技能表单、SKILL.md 行内编辑与删除确认；`/settings/mcp` 新增「添加服务器」/ 编辑表单（stdio / HTTP、参数、环境变量、请求头、forwardHeaders、headersFromRequest、启用开关）、密文提示与删除确认。

---

## 7. 前端设计（Vite + React + HeroUI）

### 7.1 技术选型

| 用途 | 选型 | 说明 |
| --- | --- | --- |
| 构建 | Vite（最新稳定版）+ TypeScript strict | 开发态 HMR，`/api`、`/ws` 代理到 3000 |
| UI 框架 | React 19 | 见 D3 |
| 路由 | React Router（data mode） | `/sessions/:id`、`/replay/:id`、`/settings/*` |
| 客户端状态 | Zustand | 按会话切片的 store，WS 事件 reducer 驱动 |
| 服务端数据 | 轻量 fetch 封装（可选 TanStack Query） | 只有快照与 CRUD，不重 |
| Markdown | react-markdown + remark-gfm | 代码块用 Shiki 高亮 |
| 样式 | Tailwind CSS v4 + `@heroui/styles` 语义令牌 | 支持明暗主题（`html[data-theme]` + `.dark`/`.light`），旧 CSS 变量别名映射到 HeroUI 令牌（ADR-017） |
| 基础组件 | HeroUI v3（`@heroui/react`，基于 React Aria Components）+ `lucide-react` 图标 | 统一 Button / Input / TextArea / Select / Checkbox / Chip / Card / Alert / Spinner；跨页适配层见 `components/ui.tsx`（ADR-017） |
| 文案 | 中文优先，集中在 `src/i18n/zh.ts` 字典 | 不引 i18n 库；将来加英文只需新增字典 |
| 测试 | Vitest + Testing Library；E2E 用 Playwright | reducer 与事件回放用 fixture 驱动 |

### 7.2 路由与页面

| 路由 | 页面 | 里程碑 |
| --- | --- | --- |
| `/` | 重定向到最近会话或新会话 | M1 |
| `/sessions/:id` | 聊天工作台（核心页面） | M1 |
| `/replay/:id` | 回放视图（只读时间线、逐条「从此分叉」、导出 Markdown/JSONL） | M3 ✅ |
| `/settings`（及 `/settings/permissions` 别名） | 设置中心·常规：外观（主题 跟随系统/浅色/深色、强调色、文字大小）、默认模型、allow/deny 权限策略、运行信息（`/settings/permissions` 保留为别名） | M2 / ADR-014 ✅ |
| `/settings/models` | 模型配置：模型列表（可用/缺少凭据、内置/覆盖内置/默认徽标）、新增/编辑/删除模型、设为默认；Provider 列表与配置（baseUrl/api/apiKey/headers，密钥脱敏）；Provider 卡片「检测」「获取模型」、Provider 表单「检测」、模型表单「获取模型列表」与「自动获取上下文」 | ADR-011 ✅ / ADR-014 ✅ |
| `/settings/skills` | Skills 列表（项目级 / 用户级可管理 + 场景技能只读展示与查看内容）、查看 / 编辑 SKILL.md、启停、新建、删除与拖拽上传（技能文件夹 / SKILL.md / .md，可选作用域与同名覆盖）、斜杠命令触发 | M3 ✅ / ADR-018 |
| `/settings/mcp` | MCP server 状态、工具清单（含权限）、页面内新增 / 编辑 / 删除配置（stdio / HTTP、参数、环境变量、请求头、请求头透传，密文脱敏保留）、启停、重连、重载配置（热加载 `mcp.json`） | M3 ✅ / ADR-009 / ADR-018 |
| `/settings/scenarios` | 场景列表、弹窗新建/编辑/删除/查看（默认模型、MCP 子集、技能白名单、权限覆盖、规则；查看弹窗展示场景规则、场景专属技能与提示词片段，并支持添加/编辑/删除场景技能与提示词片段） | ADR-010 |
| `/settings/api-server` | API Server 访问密钥：认证状态、脱敏预览、来源（`AGENT_TOKEN` 只读优先 / `config.json` / 未设置）、设置自定义密钥、生成新密钥（仅显示一次 + 复制）、关闭认证、Base URL 与 `curl` 示例 | ADR-012 ✅ |
| `/memory` | 记忆浏览、搜索、新建/编辑/删除（来源徽标、标签） | M4 ✅ |
| `/evals`、`/evals/cycles/:id/:stage`、`/evals/runs`、`/evals/diagnoses` | 评测与自进化一级入口：`/evals` 改进循环列表与新建 / 历史区；`/evals/cycles/:cycleId/:stage` 循环工作区（分析对话 / 确认任务集 / 生成与演化 / 审批与建议，未指定 stage 按循环状态推荐阶段；工作区头部支持重命名 / 归档 / 放弃 / 重开 / 删除 / 运行基线）；`/evals/runs` 运行记录；`/evals/diagnoses` 诊断管理（含关联循环链接） | M5 ✅ / ADR-013 ✅ / ADR-022 ✅ |

### 7.3 聊天页布局

```
┌────────────┬──────────────────────────────────────────────────┐
│ 侧栏        │ 顶栏：标题 · 模型选择器 · 上下文占用环 · 连接状态     │
│ ＋ 新会话   ├──────────────────────────────────────────────────┤
│ 会话列表    │ 消息时间线（自动贴底，上滑时暂停）                    │
│ (状态徽标)  │   用户消息 / 助手消息(思考折叠 + Markdown)            │
│            │   ToolCallCard / PermissionCard / 压缩分隔条         │
│            ├──────────────────────────────────────────────────┤
│ 设置入口    │ 输入框：斜杠命令面板(/) · 发送/停止按钮 · 排队/插话切换  │
└────────────┴──────────────────────────────────────────────────┘
```

**时间线块组件**

| 块 | 事件来源 | 交互 |
| --- | --- | --- |
| `UserMessage` | 快照条目 / 本地乐观更新 | 复制、编辑重发（P2） |
| `AssistantMessage` | `message.delta` + `message.completed` | 流式 Markdown；思考块默认折叠可展开；复制 |
| `ToolCallCard` | `tool.started` → `tool.updated` → `tool.completed` | 状态点（运行/成功/失败）、参数折叠、输出截断可展开、耗时、错误高亮 |
| `PermissionCard` | `permission.requested` | 允许一次 / 本会话允许 / 拒绝；等待时输入框锁定为非插话命令 |
| `CompactionDivider` | `compaction.*` / 快照 summary 条目 | 一行分隔条，展开看摘要 |
| `ErrorBanner` | `error` / `run.completed(error)` | 失败原因、重试按钮（重发上一条） |
| `SkillChip` / `MemoryChip` | `skill.*` / `memory.*`（M3+） | 轻量展示命中的技能/记忆 |

**输入框行为**

- Enter 发送，Shift+Enter 换行；输入法组合键期间不触发发送（`isComposing` 判断）。
- 空闲时按钮为"发送"；运行中变为"停止"（发 `abort`）。运行中输入并发送时按开关决定发 `followUp`（排队）还是 `steer`（插话），默认排队。
- 输入 `/` 弹出命令面板，条目来自 `GET /api/commands`；执行即发对应 `SessionCommand`（`/new`、`/compact`、`/model` 等）。
- 运行中草稿不丢；切换会话保留每会话草稿（localStorage）。

### 7.4 事件 → UI 归约

客户端核心是一个纯函数 reducer：`(state: SessionViewState, event: SessionEvent) => SessionViewState`，便于用录制的事件流写单测与回放。

```
state = {
  info: SessionInfo,
  entries: SessionEntryView[],        // 已完成的条目
  streaming: { messageId, text, thinking } | null,
  tools: Record<callId, ToolView>,    // 运行中的工具卡片状态
  pendingPermissions: PermissionRequest[],   // 队列，逐个弹卡片
  usage: UsageInfo | null,            // 累计 tokens + contextTokens/contextWindow/contextPercent
  lastSeq: number,
  runStatus: "idle" | "running",
  compacting: "manual" | "threshold" | "overflow" | null,
  connection: "connected" | "reconnecting" | "offline",
}
```

- 收到 `message.delta`：写入 `streaming`；`message.completed`：转成正式条目并清空 streaming（若 completed 早于 delta 到达，以 completed 为准）。
- 去重：按 `seq` 单调推进，`seq <= lastSeq` 的事件丢弃（重连补发时防重复）。
- 刷新后以快照重建；重连先以 `afterSeq = lastSeq` 事件级续传，服务端返回 `needSnapshot` 时才回退为「拉快照 → 用新 `lastSeq` 重新订阅」。
- `compaction.started/completed` 维护 `compacting` 状态，完成时追加 `summary` 条目（压缩分隔条）；`session.updated` 同时更新 `info.title` 与 `info.model`。

### 7.5 WebSocket 客户端模块

- 单例 `wsClient`：连接、指数退避重连、心跳、按会话分发订阅、未 ack 请求超时（10s）。
- 页面隐藏（`visibilitychange`）不主动断开；服务端超时清理由心跳决定。
- 开发态：Vite `server.proxy` 把 `/api` 与 `/ws`（`ws: true`）代理到 `http://127.0.0.1:3000`。

### 7.6 设置中心与外观偏好（ADR-014）

- 所有设置页（常规、模型配置、场景、Skills、MCP、API Server）共用 `SettingsLayout`：顶栏面包屑 `设置 / <当前页>` + 「查找设置」下拉搜索 + 页面操作 + 返回；左侧分组导航（通用 / 模型 / 能力 / 数据）；右侧卡片列。`SettingsCard` / `SettingsRow` / `Segmented` 提供 magpie 风格的行式设置项与分段控件。
- 外观偏好（`uiPrefs.ts`，仅 `localStorage` 键 `reprise-lab.uiPrefs`）：`theme`（`system | light | dark` → 解析后写 `html[data-theme="dark|light"]` 与 `.dark`/`.light` class，供 HeroUI 切换明暗令牌）、`accent`（7 个预设，写内联 `--accent` / `--focus`）、`fontSize`（100/110/115/120/125/150% → `html` 字号百分比，body 改用 rem）。`main.tsx` 启动前应用，`App.tsx` 监听系统配色变化。

### 7.7 HeroUI 组件层与统一样式（ADR-017）

- 所有页面与组件使用 HeroUI v3 组件（`Button` / `Input` / `TextArea` / `Select` / `Checkbox` / `Chip` / `Card` / `Alert` / `Label` / `Spinner`），图标统一 `lucide-react`；按钮用 `onPress`、下拉用 `onSelectionChange`，不再手写原生控件与每页独立的 class 常量。
- 颜色一律走 HeroUI 语义工具类（`bg-background` / `bg-surface` / `bg-surface-secondary` / `text-foreground` / `text-muted` / `border-separator` / `bg-accent-soft` / `text-danger` / `bg-danger-soft` 等）；状态 Chip 使用 `success` / `warning` / `danger` / `accent` / `default` 语义色。
- `components/ui.tsx` 提供 `SelectField`（复合 Select + Popover + ListBox 的字符串值适配）、`CheckboxField`、`AlertBox`、`LoadingState`；`SettingsUi.tsx` 的 `SettingsCard` / `SettingsRow` / `Segmented` 基于 HeroUI `Card` 与 `Button`。
- `styles.css` 入口顺序为 `@import "tailwindcss";` → `@import "@heroui/styles";`；历史变量（`--bg` / `--panel` / `--panel-2` / `--text` 等）作为别名指向 HeroUI 令牌。
- 所有既有 `data-testid` 保持不变（e2e 与自动化兼容）；仅设置页强调色色块保留原生 `<button>`。

---

## 8. 存储与目录

```
$AGENT_HOME（默认 ~/.reprise-lab）          # 运行时数据，跨项目共享
├─ .env                                     # 本地密钥 / 环境变量（可选，git 忽略；ADR-019）
├─ config.json                              # 我们自己的配置：默认模型、权限策略、disabledSkills、apiServerKey、UI 偏好
├─ agent/                                   # 传给 SDK 的 agentDir（全局资源与凭据）
│  ├─ models.json                           # 自定义 provider / 模型覆盖
│  ├─ auth.json                             # 凭据（或走环境变量）
│  ├─ settings.json                         # SDK 设置（默认工具、信任等）
│  ├─ skills/                               # 用户级技能
│  └─ mcp.json                              # 用户级 MCP server
├─ sessions/                                # 会话 JSONL（事实来源；经 SessionManager.create(cwd, 此目录)）
├─ sidecar/<sessionId>.jsonl                # 自研遥测事件（与 entryId / toolCallId 关联）
├─ artifacts/<sha256>                       # 大输出、原始 payload 外置
├─ memory/<workspaceId>/<id>.md             # 工作区级记忆（事实来源，frontmatter 元数据 + 正文；M4）
├─ index.sqlite                             # 记忆检索索引（memories 表按 workspace_id 隔离，可从 Markdown 重建；M4）
├─ evals/                                   # 评测与自进化（M5 / ADR-013 / ADR-022）
│  ├─ suites/<id>.json                      # 黄金任务集（scenarioId、mcpReplay、split / rootCause / expectations / mcpReplaySelection）
│  ├─ runs/<runId>.json                     # 评测运行结果（分数、scoreVector、editableScore、usage、replay、fixtureSetIds、capturedMcpReplay、candidateContent）
│  ├─ proposals/<propId>.json               # 进化提案（target、状态含 checks_failed、门禁与 gateReasons、mechanicalChecks、晋升路径、previousContent）
│  ├─ analyses/<diagId>.json                # 链路诊断（findings、taskDrafts、adviceIds、generationStage）
│  ├─ evolutions/<evoId>.json               # GEPA 演化运行（候选池、谱系、前沿、成本、stage、stopReason）
│  ├─ fixtures/<fixtureSetId>.json          # MCP 回放夹具集（session_recorded / baseline，人工选择与确认状态）
│  ├─ advice/<adviceId>.json                # MCP 调整建议（source.analysisId + findingId、状态、安全 configPatch）
│  ├─ jobs/<jobId>.json                     # 异步作业（eval_run / proposal_evaluate / evolution_run / cycle_post_check）
│  ├─ artifacts/<runId>/task-<n>.json       # 完整轨迹与 grader 反馈 artifact
│  ├─ cycles/<cycId>.json                   # 显式改进循环（标题 / 目标 / 来源 / 关联实体 / 状态 / 事件时间线 / 基线锁定 / 复测）
│  └─ sandbox/<runId>/task-<n>/             # 一次性评测沙箱（运行结束即删除）
├─ scenarios/<id>/scenario.json             # 场景定义（model / mcpServers / skills 白名单 / permissions / systemPrompt；ADR-010）
├─ scenarios/<id>/skills/<name>/SKILL.md    # 场景专属技能（ADR-010；场景内提案晋升目标，ADR-013）
└─ scenarios/<id>/prompts/<name>.md         # 场景提示词片段（ADR-013；场景会话与场景评测追加，场景内提案晋升目标）

$AGENT_HOME/agent/prompts/<name>.md         # 生效的提示词片段（M5，晋升后放在 agentDir 下，对所有会话追加到系统提示词）

$AGENT_HOME/workspaces/<workspaceId>/       # 项目级数据（ADR-020 / ADR-021；按工作区隔离，不写入工作区）
├─ skills/<name>/SKILL.md                   # 项目级技能
└─ mcp.json                                 # 项目级 MCP server

$AGENT_WORKSPACE（默认进程 cwd）             # 项目目录，随 git 管理；不存放应用托管的运行时配置（不读取 .pi/，ADR-021）
```

**归属规则**

- 消息、工具调用、压缩摘要的**本体只存在于 pi 的会话 JSONL**。
- sidecar 只写"pi 没记的运行时事实"：`runId`、权限决策、耗时、模型、提示词/技能版本（git sha）、记忆操作、评测标签。每行 `{ v, sessionId, seq, ts, kind, payload, versions? }`。
- 区分两种 id：`sessionId`（与 pi 会话文件头 `id` 对应）与 `entryId`（pi 条目 id，8 位十六进制或 UUID）。sidecar 关联规则（ADR-001 A5）：工具相关用 `toolCallId`；消息条目用 `turn_end` 钩子的 `messageEntryId` / `toolResultEntryIds`；自研扩展写自有条目用 `ctx.sessionManager.appendCustomEntry()`（同步返回 id；`pi.appendEntry()` 写入但不返回 id）。
- 大内容（超过 32KB 的工具输出、原始 provider payload）写 `artifacts/`，按 sha256 引用。
- `agent/models.json` 由模型配置 API/页面（ADR-011）读写并热刷新；明文 `apiKey`/敏感请求头仅存服务端文件，API 响应只返回来源分类或 `••••` 占位。
- 浏览器本地偏好：`localStorage` 的 `reprise-lab.uiPrefs`（主题 / 强调色 / 字号，ADR-014）与 `reprise-lab.token`、`reprise-lab.scenario` 仅存在浏览器，不写入服务端。
- 场景目录（ADR-010/ADR-013）：`scenarios/<id>/` 下 `scenario.json`、`skills/`、`prompts/`；场景内提案晋升只写该目录（无 git 提交），删除场景会连同目录一起移除。
- `config.json` 的 `apiServerKey` 由 API Server 设置页/接口（ADR-012）管理，用于 `/api`、`/ws`、`/v1` 的 Bearer 鉴权；`GET /api/api-server` 只返回脱敏预览，完整密钥仅在设置/生成的 PUT 响应中出现一次；`AGENT_TOKEN` 环境变量优先。
- `sessions/` 下的 `*.jsonl` 就是回放与分叉的数据源；归档 = 移动到 `sessions/archive/`（对应 sidecar 移到 `sidecar/archive/`；归档会话不再出现在列表，也不可再通过 API 访问，M2 无恢复 UI）。

---

## 9. 关键流程

### 9.1 一次普通对话

1. 用户点"新会话"：`POST /api/sessions` → runtime `createSession()` → SDK `createAgentSession()` → 返回 `SessionInfo`。
2. 前端跳 `/sessions/:id`，建 WS 并 `session.subscribe { afterSeq: 0 }`。
3. 用户输入发送：WS `session.command { command: { type: "prompt", text } }` → ack 受理。
4. Runtime 把文本喂给 SDK → SDK 跑 agent loop → 内核适配层把 pi 事件归一化成 `SessionEvent` → EventHub 分配 seq、节流、广播给订阅者。
5. 前端 reducer 依次消费：`run.started` → `message.delta…` → `tool.started` → `permission.requested`（若需要）→ `tool.completed` → `message.delta…` → `message.completed` → `usage.updated` → `run.completed`。
6. 消息本体由 SDK 写入会话 JSONL；sidecar 异步落盘。

### 9.2 工具权限请求

1. 内核适配层在工具执行前调用 `PermissionBroker.check(tool, args)`：策略为 `allow`/`deny` 直接给结论（发 `permission.resolved`）；为 `ask` 则挂起，发 `permission.requested`。
2. 前端在时间线对应工具卡片位置显示 `PermissionCard`。
3. 用户点击 → WS `session.command { type: "permission.respond", requestId, decision }` → ack → Broker 兑现挂起的 Promise → 内核继续或返回拒绝结果（拒绝结果作为工具错误回填给模型，让模型知道被拒）。
4. `allow_session`：Broker 在当前 SessionRuntime 的会话级白名单里记下该工具（或工具+模式），后续同类调用直接放行。
5. 超时 / 用户中断 / 连接断开超时 → 自动 `deny`。

### 9.3 刷新页面 / 断线恢复

见 6.3 的 1–5 步；核心原则：**快照 + afterSeq 续传**，客户端 reducer 幂等。

### 9.4 分叉与回放（M3，提前说明数据流）

- 回放页：`GET /api/sessions/:id`（带快照）→ 只读时间线 + 序号/时间轴；数据完全来自会话 JSONL，不依赖 sidecar。
- 分叉：`POST /api/sessions/:id/fork { entryId }` → 复制到该 entry 为止的 JSONL 前缀、生成新 sessionId 与新文件 → 返回新会话 → 正常打开、继续对话。原会话不受影响。
- 对照复跑（M5）：在分叉点上替换提示词/技能/模型后重跑；模型层可由 `models.json` 自定义 provider（或 `pi.registerProvider` 的 `streamSimple`）接管，`before_provider_request` 可录制/替换完整请求体（M0 已验证离线 mock provider 闭环）；按录制响应逐条回放的适配器留到 M3/M5 实现。

### 9.5 记忆

- 写入有三条路径：① 模型调用 `memory_write` 工具（默认 allow，`source: "tool"`，发 `memory.written`）；② 一轮 `run.completed(completed)` 后 runtime 对显式「记住 X」请求做规则抽取（`source: "reflection"`，`tags: ["reflection"]`，发 `memory.written`）；③ `/memory` 页面或 REST 手动创建/编辑/删除（`source: "user"`）。工具与反思写入按内容去重（去重按作用域：全局与各场景之间互不去重）。
- 场景作用域（[ADR-016](adr-016-scenario-memory.md)）：`MemoryRecord.scenarioId` 为 `null` 表示全局（工作区级，所有场景可见），为场景 id 表示场景专属。**默认（无场景）会话只读写全局记忆**；**绑定场景 S 的会话可见全局 + S 专属记忆，读不到也写不到其他场景的记忆**（工具、自动召回、核心画像、`memory_read` 一致）。场景会话中的 `memory_write` 与「记住…」反思写入 `scenarioId = S`，默认会话写入全局；`memory_read` 对不可见 id 返回「未找到记忆」。存储层先按 `workspaceId` 隔离，再按场景隔离。
- 管理接口：`GET /api/memory` 的 `scenarioId` 省略 = 全部、空串 = 仅全局、具体 id = 该场景；`POST/PATCH /api/memory` 支持 `scenarioId`（`null` 为全局；未知场景 404 `NOT_FOUND`；PATCH 可改归属），`/memory` 页提供场景筛选下拉、所属场景徽标与表单作用域选择。
- 读取：模型可调用 `memory_search` / `memory_read`（只返回当前会话可见作用域）；另外每次 provider 请求前内核 `context` 钩子用最后一条真实用户消息 `recall` 最多 3 条记忆（词面命中，场景专属记忆在同分时优先），并合并最多 2 条核心画像记忆（标题或 tags 命中 `角色/身份/设定/偏好/习惯/约定/规则/画像/用户` 等关键词，场景专属优先于全局、各自按最近写入优先），按 id 去重后最多 4 条，以 `MEMORY-INJECT:` 用户消息追加到请求副本（不落会话历史）。
- 查询扩展（[ADR-015](adr-015-memory-recall-profile.md)）：`expandRecallTokens` 对身份类问句（「你是谁」「你叫什么」「自我介绍」等）追加 `角色/身份/设定/名字/助手/定位`，对记忆 / 偏好类问句（「记得」「偏好」「习惯」「约定」等）追加 `偏好/习惯/约定/要求/设定/角色/用户`，与原有词面词元合并后参与 `search` / `recall` 评分，解决问句与陈述句无词面重叠导致召回为空的问题；普通查询行为不变。
- 存储：Markdown 文件为事实来源（frontmatter 含 `scenario_id`，旧文件缺省视为 `null` 全局），`index.sqlite` 为可重建索引（`memories.scenario_id` 列，启动时对旧库 `ALTER TABLE` 迁移并重建索引）；严格按 `workspaceId` 隔离，场景作用域在其内生效。

### 9.6 评测与晋升（M5）

1. 定义黄金任务集（`POST /api/evals/suites` 或 `/evals` 查看）：任务 prompt（可指定 `skill` 自动加 `/skill:<name>`、`files` 沙箱 fixture）与确定性检查项。
2. 运行基线或 ad-hoc 候选：`POST /api/evals/runs` → 每个任务在独立沙箱中跑一个隔离 SDK 会话（内部先 `session.prompt`，收集最终文本与工具调用，超时 abort）→ `gradeTask` 打分 → 任务得分平均为套件得分，`passThreshold`（默认 1）决定套件通过。
3. 提案：`POST /api/evals/proposals` 创建草稿；`POST .../evaluate` 在同一套件跑「基线（当前生效技能/活跃提示词）」与「候选」，`gatePassed = 候选套件通过且 evalScore ≥ baselineScore`。
4. 人工审批：`POST .../approve` 仅对 `passed` 且回查评测记录一致的提案生效 → 技能写入 `$AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md`（文件在 `$AGENT_HOME` 下，不产生工作区 git 提交）并 reload 空闲会话；提示词写入 `$AGENT_HOME/agent/prompts/<name>.md`（下一次 agent loop 自动生效）。`POST .../reject` 锁定提案。任何编辑都会把提案重置为草稿、要求重新评测。

### 9.7 场景 RSI 与离线回放（ADR-013）

1. 在场景内产生对话（Web 场景会话、`/v1/chat/completions` 或 `/v1/runs` 带 `scenario_id`），MCP 调用与返回结果记录在会话 JSONL。
2. `POST /api/evals/suites/from-session`（或 `/evals` 导入表单）把会话最后一个用户轮次（或全部轮次）转为任务：`mcpReplay` 保存录制返回值，检查项为录制到的 MCP 工具 `tool_called` + 可选关键词。
3. `POST /api/evals/runs` 在隔离沙箱中按场景模型、技能白名单/场景技能目录、场景规则与提示词片段运行；桩工具离线回放 `mcpReplay`，不访问真实业务系统。
4. 提交技能/提示词提案 → `.../evaluate` 在同一场景任务集上对比基线/候选 → `.../approve` 写入 `$AGENT_HOME/scenarios/<id>/skills/` 或 `prompts/`（有限白名单自动追加技能并重建空闲场景会话），新场景会话下一轮即生效。

### 9.7.1 RSI v2 与显式改进循环（ADR-022）

1. **新建改进循环**：在 `/evals` 选择场景与会话并填写标题 / 目标 → `POST /api/evals/cycles` → 进入 `/evals/cycles/:id/analyze`；循环有独立标题、目标、状态与事件时间线，后续操作都限定在该循环内（分析 / 建任务集不会隐式创建循环）。
2. **分析对话**：在循环内「开始链路分析」（或重新分析）→ 生成并关联 `EvalDiagnosis`（findings、任务草稿、MCP 建议）；用任务草稿创建唯一任务集，或无诊断时直接把来源会话导入为任务集；诊断管理页可查看 / 删除诊断（删除只清除循环引用）。
3. **确认任务集**：查看循环绑定的任务集、确认期望检查项、选择 MCP 回放条目；运行 / 切换基线，查看基线指标与逐任务表。
4. **生成与演化**：生成单候选并评测（先做机械检查，阻断则不消耗评测运行）或启动 GEPA 演化（实时阶段进度、候选池、Pareto 前沿、成本、取消 / 恢复）；候选矩阵 + 回测对比（按夹具集分组）+ Pareto（可从前沿继续演化）+ 确定性推荐。
5. **审批与建议**：候选详情（相对当前生效内容的 diff、机械检查、门禁原因、逐任务得分）→ 批准 / 驳回（批准前复核机械检查与评测记录）；上线后运行复测（保留上线前基线，对比分数 / 通过率 / 延迟 / 工具调用 / Tokens）；处理本循环诊断关联的 MCP 建议（安全子集可应用，连接 / 凭证类仅建议）；所有操作进入循环时间线。终态（已归档 / 已放弃）只读，可在列表页或工作区重新打开、归档、放弃或删除循环。

### 9.8 模型检测 / 获取模型 / 上下文默认值（ADR-014）

1. 在 `/settings/models` 的 Provider 卡片或 Provider 表单点「检测」/「获取模型」→ `POST /api/models/probe`：服务端解析有效端点、密钥与请求头（可复用已保存配置或表单覆盖值），请求上游 `GET /models`，返回连通结果、耗时、模型数量与归一化模型列表（含上下文/最大输出/推理/图片/费用与来源 `provider | catalog | default`）。
2. 「获取模型」面板列出上游模型；点「添加」自动预填模型表单（上下文、最大输出、费用等）。
3. 模型表单「获取模型列表」选择上游模型自动填充元数据；「自动获取上下文」优先使用已获取元数据，否则调用 `POST /api/models/defaults`（本地目录 → 默认 `128000/16384`）。
4. 保存仍走 `POST /api/models` / `PUT /api/model-providers/:providerId`，经 SDK 校验后写入并热刷新；探测与默认值接口不修改 `models.json`。

---

## 10. 非功能需求与测试

| 类别 | 要求 |
| --- | --- |
| 部署 | Node 22 LTS + pnpm；`pnpm build && pnpm start` 单进程起服务，浏览器打开 `http://127.0.0.1:3000`；不依赖外部数据库；v1 不做 Docker |
| 性能 | delta 节流 50ms；首屏快照 1000 条消息内 < 300ms；空闲会话内存可回收 |
| 可靠性 | 进程崩溃重启后会话不丢（JSONL 为准）；进行中的 run 标记为中断，不自动续跑 |
| 可观测性 | 服务端结构化日志（pino）；sidecar 记录关键运行时事件；`/api/health` |
| 安全 | 见 6.5；前端不渲染未清洗的 HTML（Markdown 默认不启用 raw HTML） |
| 无障碍 | 键盘可完成发送/停止/权限确认；对话框有焦点管理 |

**测试策略**

- `protocol`：zod schema 往返与非法输入测试。
- `runtime`：用 `ReplayKernel`（录制事件回放）或假的 `streamFn` 驱动，测 SessionRuntime 状态机、权限 Broker、EventHub 节流与 seq、sidecar 写入。
- `server`：supertest / fastify.inject 测 REST；WS 用内存客户端测订阅、补发、needSnapshot 分支。
- `web`：reducer 纯函数测试（fixture 事件流）；关键组件 Testing Library；Playwright 跑一条"新建会话 → 对话 → 工具卡片 → 权限确认 → 刷新恢复"的 E2E（后端用回放内核，不花 token）。
- 静态检查：`tsc --noEmit`、ESLint（含"kernel 外禁止 import SDK"规则）、Prettier。

---

## 11. 里程碑与验收

| 里程碑 | 内容 | 验收标准 |
| --- | --- | --- |
| **M0 · 接缝验证** ✅ 已完成（2026-12-27） | 对 `@earendil-works/pi-coding-agent@1.12.0` 验证五个接缝（无头运行、配置隔离、逐轮拦截、会话记录/离线 mock、自定义条目关联）。产出 [ADR-001](adr-001-seams.md)，验证代码 `spikes/m0/`（`pnpm spike`），**48/48 项通过** | 五条全部通过；权限门确定为内联扩展 `tool_call` 钩子，工具结果外置用 `tool_result`，注入用 `context`；无回退方案启用 |
| **M1 · Web 对话 MVP + 最小权限确认** ✅ 已完成（2026-12-27） | protocol、runtime（单会话流式、事件归一化、状态机、PermissionBroker）、server（REST + WS + 静态托管 + `AGENT_TOKEN` 鉴权中间件）、web 聊天页（流式文本、思考折叠、工具卡片、停止、最小权限卡：允许 / 拒绝）、会话列表与历史恢复、`pnpm dev` 一键起 | 全部达成：单元测试 29 项通过；e2e 41/41 通过（`node e2e/smoke.mjs`）；浏览器实测通过（新建会话/流式回复/权限允许与拒绝/停止/刷新恢复）。实现说明与偏差见 [ADR-002](adr-002-m1-implementation-notes.md) |
| **M2 · 日常可用** ✅ 已完成（2026-12-27） | 权限完善（`allow_session`、策略配置文件、设置页权限策略、超时自动拒绝）、模型切换、上下文占用 + `/compact` + 压缩分隔条、斜杠命令面板、会话重命名/归档、断线重连与 needSnapshot、错误态与重试、设置页（模型/权限） | 全部达成：单元测试 37 项通过；e2e 81/81 通过（`node e2e/smoke.mjs`）；浏览器实测通过（权限三按钮/本会话允许复用/模型切换/斜杠面板/压缩分隔条/错误重试/设置页/重命名归档/刷新恢复）。实现说明、口径澄清与差异见 [ADR-003](adr-003-m2-implementation-notes.md) |
| **M3 · 回放与控制面 v1** ✅ 已完成（2026-12-27） | `/replay/:id` 只读时间线、逐条分叉（`POST /api/sessions/:id/fork`）、导出 JSONL/Markdown、Skills 页（列表/查看/启停/`/skill:<name>` 触发）、MCP 状态页（stdio/HTTP、状态、工具清单与权限、启停写回 `mcp.json`、重连） | 全部达成：单元测试 41 项通过；e2e 111/111 通过；浏览器实测通过（MCP 工具权限流/回放页/导出/从条目分叉并继续对话/Skills 查看与启停/MCP 重连与启停）。实现说明、差异与限制见 [ADR-004](adr-004-m3-implementation-notes.md) |
| **M4 · 记忆 v1** ✅ 已完成（2026-12-27） | 记忆工具（`memory_write/search/read`）、Markdown 存储（按工作区）+ SQLite 索引、`pi.on("context")` 自动召回注入、会话结束反思（显式「记住 X」规则抽取）、`/memory` 页（搜索/新建/编辑/删除）、REST `/api/memory` | 全部达成：明确"记住 X"后新会话可检索到（工具 + 上下文注入双路径）；记忆可查看/编辑/删除；项目间互不泄漏（同 `AGENT_HOME` 双工作区 e2e 验证）。单元测试 55 项通过；e2e 138/138 通过；浏览器实测通过。实现说明、差异与限制见 [ADR-005](adr-005-m4-implementation-notes.md) |
| **M5 · 评测与自进化** ✅ 已完成（2026-12-27） | 黄金任务集与确定性评分器（contains/not_contains/regex/tool_called/tool_not_called）、技能/提示词候选的沙箱隔离评测（`kernel.runIsolated`）、提案 → 同套件基线/候选对比评测 → 人工审批 → 写入生效目录 + git 提交、活跃提示词追加、`/evals` 页与 REST `/api/evals/*` | 全部达成：同一任务集上两版技能/提示词给出可对比分数（如基线 0.5 → 候选 1.0 / 回归 1.0 → 0）；未通过门禁或未经评测的提案无法进入生效技能目录（e2e 验证 409 且文件保持不变）。单元测试 67 项通过；e2e 165/165 通过；浏览器实测通过。实现说明、差异与限制见 [ADR-006](adr-006-m5-implementation-notes.md) |
| **M6 · 评测 RSI v2 与改进循环** ✅ 已完成（2026-12-29） | 链路分析 / 单候选反思 / GEPA 演化（Pareto、预算、取消与恢复）/ MCP 建议 / 异步作业 / 机械检查 / 候选 target 槽位与场景 systemPrompt 晋升 / 任务 split·context·expectations / MCP 回放夹具与 mock / 显式改进循环 EvalCycle（新建 / 列表 / 重命名 / 归档 / 放弃 / 重开 / 删除、`/evals/cycles/:id/:stage` 四阶段工作区、一循环一任务集、只读终态、报告聚合、上线后复测、时间线）/ `/evals` 一级入口 | 全部达成：类型检查、构建、单测（protocol 23 / runtime 161 / web 13）与 e2e 冒烟 325/325 通过；实现细节、偏差与限制见 [ADR-022](adr-022-eval-rsi-v2.md) |

---

## 12. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| SDK 接缝深度不够（权限无法拦截内置工具、不能按会话覆盖配置、JSONL 信息不全） | 权限、隔离评测、回放做不了或要改走 `session.agent` / fork | ✅ M0 已验证全部通过（ADR-001，48/48），无回退方案启用；后续升级 SDK 版本时重跑 `spikes/m0` |
| SDK 迭代快、API 变动 | 升级成本 | 锁定确切版本；SDK 只在 `runtime/src/kernel/` 出现；kernel 接口用自有类型 |
| 双份日志不一致（JSONL 与 sidecar） | 回放/统计口径混乱 | 正文只认 JSONL；sidecar 仅追加遥测；entryId 可空且不做外键 |
| WS 事件风暴（高频 delta） | 前端卡顿、内存涨 | 服务端 50ms 合并、客户端 rAF 批量渲染、慢消费者丢弃 delta 以 completed 对齐 |
| 权限模型遗漏（MCP 工具、shell 绕过） | 本地文件风险 | 默认 ask + deny 优先；`allow_session` 仅内存有效；对外暴露强制 token |
| 单进程崩溃正在进行中的会话 | 当前 run 丢失 | 会话本体已落 JSONL；重启后标记中断、可重发上一条；后续再考虑进程守护 |

---

## 13. 已确认决策（v0.2 定稿）

以下 7 项已按默认建议确认；后续若需变更，走 ADR 记录，不直接改本文档语义。

| # | 议题 | 决策 | 落点 |
| --- | --- | --- | --- |
| 1 | 项目名与目录 | 项目名 Reprise Lab（原名 pi-agent-web），根包 `reprise-lab`，内部包 `@reprise-lab/protocol`、`@reprise-lab/runtime`、`@reprise-lab/server`、`@reprise-lab/web`；本地仓库目录为 `reprise-lab` | 4.1 |
| 2 | 使用形态 | 本机单用户，只监听 `127.0.0.1`；鉴权中间件从 M1 起存在，`AGENT_TOKEN` 未设放行、设置后强制 token；不做多用户与账号体系；远程访问将来靠 token + 反向代理 | 6.4 / 6.5 |
| 3 | 工作区模型 | 一个服务实例绑定一个 `AGENT_WORKSPACE`；`CreateSessionInput.workspaceId` 预留并校验；多项目用多实例 | 5.1 / 6.2 |
| 4 | 模型供应商 | 不写死；`/api/config` 从 pi 已配置凭据的 provider 动态列出，`AGENT_DEFAULT_MODEL` 设默认。首个真实使用的 provider 以本地已配置凭据为准（推荐 Anthropic，多模型对比用 OpenRouter）；开发与测试用回放内核不耗 token | 6.2 / 6.4 |
| 5 | 界面语言 | 中文优先，不引 i18n 库；文案集中 `web/src/i18n/zh.ts` | 7.1 |
| 6 | M1 范围 | 最小权限确认（允许 / 拒绝）纳入 M1；本会话允许、策略配置页留 M2 | 第 2 节 / 第 11 节 |
| 7 | 部署 | Node ≥ 22.19（22 LTS）+ pnpm，`pnpm build && pnpm start` 单进程本地跑；v1 不做 Docker | 6.4 / 第 10 节 |
