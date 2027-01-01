<div align="center">

# Reprise Lab

**Web 优先的开源 Agent 控制台** —— 在 `pi-coding-agent` 内核之上，提供场景化配置、长期记忆、评测与自进化，以及 OpenAI 兼容 API。

[![Node](https://img.shields.io/badge/Node-%E2%89%A522.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)](https://pnpm.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=0b0b0b)](https://react.dev)
[![HeroUI](https://img.shields.io/badge/UI-HeroUI%20v3-006FEE)](https://www.heroui.com)
[![OpenAI compatible](https://img.shields.io/badge/API-OpenAI--compatible-10a37f)](docs/adr-007-openai-compatible-api.md)
[![Verify](https://img.shields.io/badge/verify-pnpm%20verify%3Aoffline-3fb950)](#测试)

![Reprise Lab 聊天工作台（深色主题）](docs/screenshots/chat-dark.jpg)

</div>

## 这是什么

Reprise Lab 把编码 Agent 的内核（`@earendil-works/pi-coding-agent`）包装成一个**面向业务场景的 Agent 平台**：

- **在浏览器里对话**：流式回复、思考过程折叠、工具调用卡片、权限确认、上下文占用、`/compact`、斜杠命令、断线续传、回放与分叉；
- **按场景组织能力**：一个场景 = 默认模型 + MCP 服务器子集 + 技能白名单 + 权限策略 + 系统提示词；会话与 API 调用都可以绑定场景；
- **让 Agent 记得住**：Markdown 为事实来源、SQLite 为可重建索引的普通记忆（工作区全局 / 场景专属作用域、有效期、停用与恢复继承、修订冲突检测、影响预览与依赖失效）；
- **让经验可复用**：可迁移的方法以版本化经验卡沉淀（证据、校准、配对实验收据、人工审批、场景策略 off/shadow/enabled、全局急停、对话内解释与反馈），确定性匹配且注入不落历史；离线验收 `OFFLINE_READY`（真实盲评未执行）；
- **让 Agent 越用越好**：黄金任务集评测、技能/提示词候选的隔离评测、人工审批后晋升生效，还支持从场景对话记录导入评测并离线回放录制的 MCP 返回值；
- **给程序调用**：OpenAI 兼容的 `/v1/chat/completions`（JSON / SSE）与异步 `/v1/runs`（SSE 事件流、取消、轮询），并支持按调用方透传业务请求头到 MCP。

单进程、零外部数据库依赖（SQLite 为 Node 内置模块），`pnpm build && pnpm start` 即可本地运行。

## 界面预览

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/chat-light.jpg" alt="聊天工作台（浅色）" /><br /><sub>聊天工作台（浅色）</sub></td>
    <td width="50%"><img src="docs/screenshots/settings-appearance.jpg" alt="设置 · 外观" /><br /><sub>设置中心 · 外观（主题 / 强调色 / 字号）</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/models.jpg" alt="模型配置" /><br /><sub>模型配置：检测、获取模型、自动上下文</sub></td>
    <td width="50%"><img src="docs/screenshots/scenarios.jpg" alt="场景配置" /><br /><sub>场景：模型 / MCP / 技能 / 权限 / 规则</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/memory.jpg" alt="记忆" /><br /><sub>长期记忆：场景筛选与作用域</sub></td>
    <td width="50%"><img src="docs/screenshots/evals.jpg" alt="评测与自进化" /><br /><sub>评测与自进化：任务集 / 运行 / 提案</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/mcp.jpg" alt="MCP" /><br /><sub>MCP 服务器状态与工具</sub></td>
    <td width="50%"><img src="docs/screenshots/replay.jpg" alt="回放" /><br /><sub>回放与从此分叉</sub></td>
  </tr>
</table>

> 截图来自本地演示模式（`node e2e/demo.mjs`，使用 mock 模型与示例数据）。

## 功能特性

### 💬 对话工作台
- SSE/WebSocket 流式输出，思考块默认折叠，Markdown + Shiki 代码高亮
- 工具调用卡片（运行中 / 成功 / 失败、参数与输出可展开）
- 权限确认卡片：允许一次 / 本会话允许 / 拒绝，超时自动拒绝
- 多模态输入：支持选择、拖拽或粘贴 PNG / JPEG / GIF / WebP 图片（单张 ≤ 10MB，最多 4 张），随消息发送给支持图像输入的模型；历史、回放与导出中保留图片附件
- 模型切换、上下文占用可视化、手动 `/compact`、斜杠命令面板
- 会话重命名、归档、断线重连与事件级续传、失败重试
- 只读回放 `/replay/:id`、从任意条目分叉、导出 JSONL / Markdown

### 🧭 场景（Scenario）
- 每个场景打包：默认模型、可用 MCP 服务器子集、技能白名单（支持场景专属技能目录）、权限追加（allow / deny，deny 优先）、系统提示词规则
- 新建会话时选择场景并持久化；`/v1/chat/completions` 与 `/v1/runs` 必须通过 `scenario_id` / `X-Scenario-Id` 指定场景（缺失返回 400 `scenario_required`）
- Web 端 `/settings/scenarios` 可视化管理

### 🧠 记忆与经验（M8）
- 普通记忆：内置 `memory_write` / `memory_search` / `memory_read` 工具；Markdown 事实源 + SQLite 可重建检索索引，存储于 `$AGENT_HOME/m8/<workspaceId>/`
- 作用域为工作区全局或场景专属（绑定场景代次 `gen_…`）；支持停用、恢复继承、续期 / 替换、有效期、修订冲突（`expectedRevision` / 摘要）与影响预览
- 经验与普通记忆分开存储：版本化经验卡（适用 / 排除条件、来源证据、反例、校准、待实验 / 待审 / 生效 / 暂停 / 过期 / 撤回），不通过记忆工具修改
- 确定性匹配器（无 LLM 打分）按作用域、场景代次、策略与预算筛选并给出排除原因；注入带消息元数据标记，不落会话历史
- 场景策略 `off` / `shadow` / `enabled` 与全局急停；`shadow` 请求等价但不注入；配对实验由服务端计算并校验收据
- `/memory` 页面提供记录 / 经验 / 审核三视图：记忆治理与影响预览、经验工作台（草稿、预览、校准、实验、审批）、场景策略与急停；对话中显示使用解释与偏好控制

### 🧪 评测与自进化
- 黄金任务集与确定性评分器：`contains` / `not_contains` / `regex` / `tool_called` / `tool_not_called`；任务支持前序上下文、target / regression / holdout 划分、根因分类与人工确认的期望检查项
- 技能 / 提示词候选在隔离沙箱中评测（独立会话与工作区，运行结束清理）；候选支持场景技能 / 场景提示词 / 场景 `systemPrompt` / 全局技能 / 全局提示词槽位，同名场景技能覆盖用户级技能并保留脚本等同级资源
- 链路分析：选取场景会话轮次范围或时间段 → 结构化 `EvalDiagnosis`（findings、任务草稿、MCP 建议）；单候选反思生成并评测；MCP 问题只生成建议、不进评测门禁
- GEPA 演化：候选池 / 谱系 / 反思变异与合并 / Pareto 前沿 / 预算硬上限 / 取消与检查点恢复（异步作业，实时阶段进度）
- 机械检查：正文非空、长度限制、与当前生效版本去空白后不同、SKILL.md frontmatter 合法为阻断项（不消耗评测运行，审批前复核）；章节保留率为警告
- 改进循环（EvalCycle）：显式创建工作流（选场景会话、填写目标），独立标题 / 状态 / 时间线；四阶段工作区 `/evals/cycles/:id/:stage` 内完成分析、任务集、演化与审批；支持重命名、归档、放弃、重新打开、删除与只读保护；循环报告含基线指标（含 tokens）/ 问题清单 / 候选矩阵 A·B·C / 回测对比（通过率、逐任务、成本、按夹具集分组）/ Pareto / 确定性推荐 / 候选 diff / 上线后复测 / 版本时间线；晋升后锁定上线前基线
- 提案流程：创建 → 基线 / 候选对比评测 → 人工审批 → 写入生效目录（`$AGENT_HOME` 下，不做工作区 git 提交）；上线后复测对比上线前后指标
- 场景任务集：在场景上下文中评测；可从绑定场景的会话导入任务，录制的 MCP 返回值作为 `mcpReplay` 夹具离线回放（支持人工勾选回放条目与 MCP mock 基线夹具）
- `/evals` 一级入口（改进循环列表与新建；循环工作区 `/evals/cycles/:id/:stage` 四阶段：分析对话 / 确认任务集 / 生成与演化 / 审批与建议；记录与管理：运行记录 / 诊断管理）与平台端内部 REST API

### 🛠 Skills 与 MCP
- Skills：`$AGENT_HOME/agent/skills/`（用户级）与 `$AGENT_HOME/workspaces/<workspaceId>/skills/`（项目级，按工作区隔离，不写入工作区），支持查看、启停与 `/skill:<name>` 触发
- **Skills 页面直接管理**：新建、行内编辑 SKILL.md、删除；把技能文件夹（含 SKILL.md 与脚本 / 参考资料）或 SKILL.md / `.md` 文件**拖拽到页面即可上传**，也支持选择文件 / 文件夹，可选项目级或用户级作用域与同名覆盖
- MCP：stdio / Streamable HTTP，状态、工具清单、启停、重连
- **MCP 页面直接配置**：添加、编辑、删除服务器（作用域、传输方式、命令 / 参数 / 环境变量或 URL / 请求头 / 请求头透传 / 启用开关），保存即写回对应 `mcp.json` 并热加载；敏感值脱敏显示（`••••`），表单保持占位符即保留原密文
- HTTP MCP 支持请求头透传：`forwardHeaders` / `headersFromRequest`，按调用方身份隔离连接池，`AGENT_TOKEN` 永不转发
- `mcp.json` 支持 `${VAR}` 环境变量插值，`POST /api/mcp/reload` 热加载

### 🔌 OpenAI 兼容 API 与异步 Runs
- `GET /v1/models`、`GET /v1/models/:id`、`POST /v1/chat/completions`（JSON 或 SSE 流式），支持 OpenAI `image_url` 多模态内容（base64 data URL 或 http(s) 图片地址）
- `conversation_id` / `X-Conversation-Id` 多轮续聊，`permission_mode` 控制 `ask` 类工具策略
- 异步 `POST /v1/runs`（立即返回 `run_id`）、`GET /v1/runs/:id`、`GET /v1/runs/:id/events`（SSE，支持 `Last-Event-ID` 回放）、`POST /v1/runs/:id/cancel`
- 访问凭据：普通访问密钥（`AGENT_TOKEN` 环境变量或 `/settings/api-server` 页面配置的 `config.json` `apiServerKey`，热生效、脱敏展示）与独立的管理员凭据（`AGENT_ADMIN_TOKEN` 环境变量，或本机回环首次启动自动生成的 `$AGENT_HOME/local-admin-key.json`）分离；`/api`、`/ws`、`/v1` 统一鉴权，普通密钥不会获得管理权限

### 🎨 现代化界面
- 基于 **HeroUI v3**（React Aria Components + Tailwind CSS v4）与 `lucide-react` 图标
- 明暗主题（跟随系统 / 浅色 / 深色）、7 种强调色、100%–150% 字号
- 统一的设置中心布局：面包屑 + 查找设置 + 分组导航 + 卡片行式设置项
- 模型配置内置 Provider 检测、上游模型列表获取、上下文窗口等默认值推断

## 快速开始

**环境要求**：Node.js ≥ 22.19（22 LTS）、pnpm 11。

```bash
# 1. 安装依赖并构建
pnpm install
pnpm build

# 2. 本地演示（mock 模型 + 临时数据目录，无需 API Key）
node e2e/demo.mjs
# 终端会打印本次演示生成的管理员登录 AK（generated admin credential）；打开 http://127.0.0.1:3000 后填入

# 3. 使用真实模型（本机监听、未配置凭据时，首次启动自动生成 $AGENT_HOME/local-admin-key.json 作为登录 AK）
AGENT_WORKSPACE=/path/to/your/project pnpm start
```

> 访问凭据分为两类：管理员凭据（`AGENT_ADMIN_TOKEN`，或本机回环监听的引导密钥 `$AGENT_HOME/local-admin-key.json`）可使用全部管理与页面功能；普通访问密钥（`AGENT_TOKEN`、页面配置的 `apiServerKey`、普通 AK）只能对话与调用 `/v1`。非本机监听（如 `HOST=0.0.0.0`）未配置任何凭据时会拒绝启动；旧的内置默认管理员 AK 已移除，迁移见[部署手册 §3.4](docs/deployment.md#34-访问控制)。

使用真实模型前，把凭据放到 `$AGENT_HOME/agent/auth.json` 或设置为环境变量，也可以在 Web 的「设置 → 模型配置」（`/settings/models`）中添加 OpenAI / Anthropic / Google 兼容端点，或直接编辑 `$AGENT_HOME/agent/models.json`。

> 服务器 / 生产部署（systemd、端口暴露与 HTTPS、备份升级、安全清单）见 [部署手册](docs/deployment.md)。

### 常用环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 服务监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（默认仅本机） |
| `AGENT_HOME` | `~/.reprise-lab` | 运行时数据目录（配置、会话、记忆、评测等）；同时加载 `$AGENT_HOME/.env` |
| `AGENT_WORKSPACE` | 启动目录 | Agent 工作区，同时决定记忆的 `workspaceId` |
| `AGENT_TOKEN` | 未设置 | 普通访问密钥（普通角色）：设置后 `/api`、`/ws`、`/v1` 都需要 `Bearer` 令牌；优先并覆盖页面配置的 `apiServerKey`；不授予管理权限；修改需重启 |
| `AGENT_ADMIN_TOKEN` | 未设置 | 管理员凭据（仅服务端读取）：可使用全部管理接口与页面；修改需重启。本机回环监听且未设置时自动使用 `$AGENT_HOME/local-admin-key.json`；非本机监听未配置任何凭据时拒绝启动 |
| `AGENT_DEFAULT_MODEL` | 取自配置 | `provider/modelId`，优先于配置文件中的默认模型 |
| `AGENT_RING_SIZE` | `1000` | EventHub 环形缓冲大小 |
| `AGENT_PERMISSION_TIMEOUT_MS` | `300000` | 权限确认超时（毫秒），超时自动拒绝 |

### 数据目录

```
$AGENT_HOME（默认 ~/.reprise-lab） # 运行时数据，跨项目共享
├─ config.json                    # 默认模型、权限策略、disabledSkills、apiServerKey（普通访问密钥）
├─ local-admin-key.json           # 本机回环引导管理员密钥（自动生成，权限 600；删除并重启可轮换）
├─ access-keys.json               # 普通 AK 列表
├─ agent/                         # 传给内核的 agentDir
│  ├─ models.json                 # 自定义 Provider / 模型
│  ├─ auth.json                   # 凭据（或走环境变量）
│  ├─ skills/                     # 用户级技能
│  └─ mcp.json                    # 用户级 MCP 服务器
├─ workspaces/<workspaceId>/       # 项目级数据（按工作区隔离，不写入工作区）
│  ├─ skills/                      # 项目级技能
│  └─ mcp.json                     # 项目级 MCP 服务器
├─ sessions/                      # 会话 JSONL（事实来源）
├─ sidecar/                       # 遥测事件（与 entryId / toolCallId 关联）
├─ memory/<workspaceId>/<id>.md   # 记忆 Markdown（事实来源）
├─ index.sqlite                   # 记忆检索索引（可从 Markdown 重建）
├─ evals/                         # 任务集、运行、提案与沙箱
├─ scenarios/<id>/                # 场景定义、专属技能与提示词
└─ api/runs/                      # 异步 run 记录
```

## 配置示例

### 密钥与环境变量（.env）

把密钥写进工作区根目录的 `.env`（或 `$AGENT_HOME/.env` 供所有项目共享），服务启动时会自动加载到进程环境变量里：

```bash
cp .env.example .env   # 仓库已提供模板
# 编辑 .env，取消注释并填入真实值：
# CRM_TOKEN=your-crm-token
```

- 优先级：**进程环境变量 > 工作区 `.env` > `$AGENT_HOME/.env`**；不支持变量嵌套展开。
- **MCP**：配置中的 `${VAR}`（请求头、URL、stdio 环境变量）会在连接时解析，例如 `"Authorization": "Bearer ${CRM_TOKEN}"`。
- **Skills**：技能里的 bash 命令可直接使用 `$CRM_TOKEN` / `${CRM_TOKEN}`。
- `.env` 已被 `.gitignore` 忽略，值不会在 API 或日志中回显；修改后需要重启服务生效。

### MCP 服务器

`$AGENT_HOME/agent/mcp.json`（全局）与 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`（项目覆盖）：

```json
{
  "mcpServers": {
    "crm": {
      "type": "http",
      "url": "https://crm.example.com/mcp",
      "headers": { "Authorization": "Bearer ${CRM_TOKEN}", "X-Tenant-Id": "default" },
      "forwardHeaders": ["X-Tenant-Id", "X-User-Id"],
      "headersFromRequest": { "X-Crm-Auth": "x-corp-token", "Authorization": "x-corp-token" }
    },
    "local-tools": {
      "command": "node",
      "args": ["path/to/mcp-server.js"],
      "env": { "API_BASE": "${TOOLS_API_BASE}" }
    }
  }
}
```

`forwardHeaders` 把入站同名请求头透传给 MCP；`headersFromRequest` 把入站头映射为发出头名（`Authorization` 只能用这种方式映射，`AGENT_TOKEN` 永不转发）。`url`、`headers` 与 stdio `env` 的值支持字符串内 `${VAR}` 插值，未设置会明确报错。修改 `mcp.json` 后调用 `POST /api/mcp/reload` 或在 MCP 页点「重载配置」即可热加载。

### 使用 OpenAI 兼容 API

```bash
# 模型列表
curl -s http://127.0.0.1:3000/v1/models

# 对话（新建会话；必须指定场景，可用 body scenario_id 或请求头 X-Scenario-Id: crm；响应里的 conversation_id 用于续聊）
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"scenario_id":"crm","model":"mockllm/mock-1","messages":[{"role":"user","content":"你好"}]}'

# SSE 流式
curl -N http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"scenario_id":"crm","stream":true,"messages":[{"role":"user","content":"你好"}]}'

# 异步 run：提交后立即返回 202（响应里是 run 对象，id 形如 run_xxxx；同样必须指定场景）
curl -s http://127.0.0.1:3000/v1/runs \
  -H "Content-Type: application/json" \
  -d '{"scenario_id":"crm","input":"帮我看一下 README","permission_mode":"auto_allow"}'

# 轮询状态 / 订阅事件流（断线重连用 Last-Event-ID 或 ?after=<seq>）/ 取消
curl -s http://127.0.0.1:3000/v1/runs/<run_id>
curl -N http://127.0.0.1:3000/v1/runs/<run_id>/events
curl -s -X POST http://127.0.0.1:3000/v1/runs/<run_id>/cancel
```

完整接口说明见 [ADR-007](docs/adr-007-openai-compatible-api.md) 与 [ADR-008](docs/adr-008-async-runs-api.md)。

### 访问凭据

访问凭据分为两类，普通凭据不会被自动提升为管理员：

| 类型 | 来源 | 能力 |
| --- | --- | --- |
| 管理员凭据 | `AGENT_ADMIN_TOKEN` 环境变量（仅服务端读取，修改后需重启）；或本机回环监听时自动生成的 `$AGENT_HOME/local-admin-key.json`（权限 600） | 全部页面与管理接口（评测、记忆、设置、模型、Skills、MCP、访问密钥、API Server 设置等），也可调用 `/v1` |
| 普通访问密钥 | `AGENT_TOKEN` 环境变量（优先并覆盖页面配置，修改后需重启）；`/settings/api-server` 页面配置的 `config.json` `apiServerKey`（热生效）；页面添加的普通 AK（`access-keys.json`，热生效） | 对话、会话、`/v1` 等普通接口；管理接口返回 403 |

- 所有 `/api`（`/api/health` 除外）、`/ws`、`/v1` 都需要 `Authorization: Bearer <token>`（WS 可用 `?token=`；OpenAI SDK 的 `api_key` 填令牌）。前端静态文件无需令牌且不包含任何凭据。
- **本机回环监听**（`HOST` 为 `127.0.0.1` / `localhost` / `::1`）：未设置 `AGENT_ADMIN_TOKEN` 时，首次启动自动生成 `$AGENT_HOME/local-admin-key.json`（权限 600），启动日志打印文件路径（不打印密钥）；在登录页输入该文件中的 `key` 字段即可。删除该文件并重启会轮换密钥；设置 `AGENT_ADMIN_TOKEN` 后以环境变量为准（需重启）。
- **非本机监听**（如 `HOST=0.0.0.0`）：不会生成本机引导密钥；如果没有任何显式凭据（`AGENT_ADMIN_TOKEN`、`AGENT_TOKEN`、`config.json` 的 `apiServerKey` 或已有普通 AK），启动直接失败并提示需要设置哪些变量。仅设置 `AGENT_TOKEN` 时服务可用但管理功能关闭（管理接口 403），需要管理时请显式设置 `AGENT_ADMIN_TOKEN`。
- 旧的内置固定管理员 AK 已移除；旧版中的 `AGENT_TOKEN` / `apiServerKey` / 内置 AK 升级后不再具有管理权限，迁移步骤见[部署手册 §3.4](docs/deployment.md#34-访问控制)。
- `GET /api/api-server` 只返回来源与脱敏预览（`keyPreview` / `adminPreview` / `adminSource` / `keySource`），完整密钥只在设置 / 生成的响应中出现一次；`generate` 轮换后旧普通密钥立即失效。`disable` 只移除页面配置的普通访问密钥，访问仍需管理员凭据或其他已配置密钥，不会变成无认证状态。

```bash
# 管理员凭据：AGENT_ADMIN_TOKEN，或本机引导密钥文件 $AGENT_HOME/local-admin-key.json 的 key 字段
ADMIN_KEY='<管理员凭据>'

# 查看凭据来源与脱敏预览（需管理员凭据）
curl -s http://127.0.0.1:3000/api/api-server -H "Authorization: Bearer $ADMIN_KEY"

# 设置自定义普通访问密钥（8–256 个字符，不含空白）/ 生成 pi_ 随机普通密钥 / 移除页面配置的普通密钥
curl -s -X PUT http://127.0.0.1:3000/api/api-server \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" -d '{"action":"set","key":"my-api-server-key"}'
curl -s -X PUT http://127.0.0.1:3000/api/api-server \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" -d '{"action":"generate"}'
curl -s -X PUT http://127.0.0.1:3000/api/api-server \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" -d '{"action":"disable"}'
```

## 开发

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 构建 protocol/runtime/server 后并行启动服务端（:3000，`tsx watch`）与 Vite（:5173，代理 `/api`、`/ws`） |
| `pnpm build && pnpm start` | 全量构建后单进程启动；同一进程托管 `packages/web/dist` |
| `pnpm typecheck` | 全工作区 TypeScript 类型检查（跨包改协议后须先 `pnpm build`，见下方「测试」） |
| `pnpm test` | 全工作区单元测试（计数以命令输出为准） |
| `pnpm e2e` | HTTP 端到端冒烟（离线 mock LLM / MCP、临时目录、独立端口；`e2e/smoke.mjs` + `e2e/m8.mjs`；计数以命令输出为准） |
| `pnpm verify:offline` | 离线验证入口：全量构建 → 类型检查 → 单元测试 → HTTP 冒烟 → M7 离线基准；失败即停，摘要写入 `artifacts/verify/summary.json` |
| `pnpm bench:m7:offline` | M7 离线基准（40 题 / 320 witness / 8 场景 / 本地 HTTP 冒烟；`--case U01` 可单跑；首次需 `pnpm build`）：固定时钟、假模型、精确工具回放、隔离目录、禁止外部网络；报告写入 `artifacts/m7/<runId>/{summary.json,report.md}` |
| `pnpm bench:m8:offline` | M8 离线基准（48 题：`--public` 运行 40 道公开题输出 `PUBLIC_ONLY 40/48`，`--sealed` 运行含 8 道封存题的完整集输出 `FULL 48/48`；失败或缺失封存材料非零退出）：记忆 / 召回 / 精确率 / 静默 / 越域泄漏 / 影子等价 + 性能分档；报告写入 `artifacts/m8/local-dev/` |
| `node e2e/demo.mjs` | 浏览器演示用服务（mock LLM + 临时 `AGENT_HOME` / `AGENT_WORKSPACE`，默认 :3000） |
| `pnpm spike` | M0 接缝验证回归（升级内核版本后重跑） |

### 项目结构

```
packages/
  protocol/   @reprise-lab/protocol — zod schema + 类型（命令、事件、DTO、WS 帧）
  runtime/    @reprise-lab/runtime  — AgentService：内核适配（仅 src/kernel/sdk.ts 导入 pi SDK 与 pi-mcp）、
                                      EventHub、PermissionBroker、SidecarWriter、斜杠命令与设置持久化、
                                      fork / 导出、Skills、MCP 管理、memory/、evals/、models/、scenarios/、env（.env 加载）
  server/     @reprise-lab/server   — Fastify：REST + WS(/ws) + OpenAI 兼容 /v1 + 异步 runs + 静态托管 + 鉴权
  web/        @reprise-lab/web      — Vite + React 19 + HeroUI v3 + Zustand + Tailwind v4 + react-markdown / Shiki
.env.example  本地密钥 / 环境变量模板（复制为 .env 使用；.env 不入库）
e2e/          mock-llm.mjs / mock-mcp-server.mjs / mock-mcp-http.mjs / smoke.mjs / demo.mjs
spikes/m0/    M0 接缝验证（mock 模型 / mock MCP / 内联扩展）
docs/         设计文档、ADR 与界面截图
```

### 技术栈

- **内核**：[`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 1.12.0（TypeScript / Node，锁定确切版本）
- **后端**：Node.js ≥ 22.19、Fastify、`node:sqlite`、tsup
- **前端**：React 19、Vite、HeroUI v3（React Aria Components）、Tailwind CSS v4、Zustand、lucide-react、react-markdown + Shiki
- **测试**：Vitest、端到端冒烟脚本（离线 mock，不消耗 token）

### 测试

```bash
pnpm verify:offline   # 离线验证入口：构建 → 类型检查 → 单测 → HTTP 冒烟 → M7 离线基准
```

也可以分步执行（按顺序）：

```bash
pnpm build
pnpm typecheck
pnpm test          # 单元测试；各包计数以输出为准
pnpm e2e           # HTTP 冒烟（smoke.mjs + m8.mjs，离线 mock LLM / MCP）；计数以输出为准
pnpm bench:m7:offline  # M7 离线基准（全量 40 题）；可用 --case U01 单跑
pnpm bench:m8:offline --sealed  # M8 离线基准（48 题完整集；--public 只跑 40 道公开题）
```

- **跨包改协议后须先构建**：`@reprise-lab/protocol` 的包导出（含 `types`）指向 `dist/`，`runtime` / `server` / `web` 的类型检查与测试会读取构建产物。只改 `packages/protocol/src` 而不先 `pnpm build`（或 `pnpm build:pkgs`）时，下游看到的是旧声明文件；`pnpm verify:offline` 已固定按「构建 → 类型检查 → 单测 → 冒烟」顺序执行。
- `verify:offline` 会清除子进程里的个人运行时变量与模型密钥（`AGENT_HOME` / `AGENT_WORKSPACE` / `AGENT_TOKEN` / 各类 API key）；E2E 只使用临时 `AGENT_HOME` / `AGENT_WORKSPACE` 与本地 mock，不读取仓库根 `.env`。
- E2E 子进程按进程组管理，正常结束、失败或收到 `SIGINT` / `SIGTERM` 时都会回收服务进程与临时目录。
- CI：`.github/workflows/verify.yml` 在 Node 22.19 / pnpm 11.4.0 上执行 `pnpm install --frozen-lockfile` 与 `pnpm verify:offline`，仅上传脱敏摘要 `artifacts/verify/summary.json`（同分支新任务会取消旧任务）。HTTP 冒烟不等于浏览器测试，浏览器流程在独立验收中验证。

## 文档

- [设计文档](docs/design.md)（v0.22）：需求、架构、协议与接口、前后端设计、存储、里程碑与决策记录
- 架构决策记录（ADR）：

<details>
<summary>ADR 列表（001–019）</summary>

| 编号 | 主题 |
| --- | --- |
| [ADR-001](docs/adr-001-seams.md) | M0 接缝验证结论 |
| [ADR-002](docs/adr-002-m1-implementation-notes.md) | M1：Web 对话 MVP 与最小权限确认 |
| [ADR-003](docs/adr-003-m2-implementation-notes.md) | M2：日常可用 |
| [ADR-004](docs/adr-004-m3-implementation-notes.md) | M3：回放与控制面 v1 |
| [ADR-005](docs/adr-005-m4-implementation-notes.md) | M4：记忆 v1 |
| [ADR-006](docs/adr-006-m5-implementation-notes.md) | M5：评测与自进化 |
| [ADR-007](docs/adr-007-openai-compatible-api.md) | OpenAI 兼容 API |
| [ADR-008](docs/adr-008-async-runs-api.md) | 轻量异步 Runs API |
| [ADR-009](docs/adr-009-mcp-request-headers.md) | MCP 请求头透传与热加载 |
| [ADR-010](docs/adr-010-scenarios.md) | 场景配置 |
| [ADR-011](docs/adr-011-model-configuration.md) | 模型配置管理 |
| [ADR-012](docs/adr-012-api-server-key.md) | API Server 访问密钥管理 |
| [ADR-013](docs/adr-013-scenario-rsi.md) | 场景 RSI 与 MCP 离线回放 |
| [ADR-014](docs/adr-014-settings-and-model-probe.md) | 设置中心与模型检测 |
| [ADR-015](docs/adr-015-memory-recall-profile.md) | 记忆召回增强 |
| [ADR-016](docs/adr-016-scenario-memory.md) | 场景级记忆 |
| [ADR-017](docs/adr-017-hero-ui.md) | 前端迁移 HeroUI v3 与统一样式 |
| [ADR-018](docs/adr-018-skills-mcp-page-config.md) | 页面内配置 Skills / MCP 与 Skills 拖拽上传 |
| [ADR-019](docs/adr-019-dotenv-and-reprise-lab-home.md) | 默认数据目录改为 `~/.reprise-lab` 与 `.env` 密钥加载 |
| [ADR-020](docs/adr-020-project-skills-in-agent-home.md) | 项目级技能迁移到 `$AGENT_HOME/workspaces/<workspaceId>/skills` |
| [ADR-021](docs/adr-021-project-mcp-config-in-agent-home.md) | 项目级 MCP 配置迁移到 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`，停止读取工作区 `.pi/` |
| [ADR-022](docs/adr-022-eval-rsi-v2.md) | 评测 RSI v2（链路分析 / 候选槽位 / 机械检查 / GEPA 演化 / MCP 建议）与显式改进循环（EvalCycle） |

</details>

## 路线图

- [x] M0 接缝验证
- [x] M1 Web 对话 MVP + 最小权限确认
- [x] M2 日常可用（模型切换 / 上下文占用与 `/compact` / 斜杠命令 / 重命名归档 / 重连续传 / 错误重试）
- [x] M3 回放与控制面 v1（回放 / 分叉 / 导出 / Skills / MCP）
- [x] M4 记忆 v1（记忆工具 / Markdown + SQLite / 自动召回 / 反思 / `/memory`）
- [x] M5 评测与自进化（任务集 / 隔离评测 / 提案门禁与晋升 / 活跃提示词 / `/evals`）
- [x] OpenAI 兼容 API 与异步 Runs API
- [x] MCP 请求头透传、`${VAR}` 插值与配置热加载
- [x] 场景配置、模型配置管理、API Server 访问密钥管理
- [x] 场景 RSI 与 MCP 离线回放
- [x] 设置中心、外观偏好、模型检测与上下文默认值
- [x] 记忆召回增强与场景级记忆
- [x] 前端 HeroUI v3 统一组件与样式
- [x] 页面内直接配置 MCP 与 Skills（拖拽上传）
- [x] 默认数据目录迁移到 `~/.reprise-lab`，支持 `.env` 密钥加载
- [x] M6 评测 RSI v2：链路分析、候选 target 槽位、机械检查、多轮选区任务、逐任务 Pareto 门禁、MCP 回放夹具与 MCP mock、异步作业
- [x] 显式改进循环（EvalCycle）：新建 / 列表（进行中与历史）/ 重命名 / 归档 / 放弃 / 重开 / 删除；循环工作区四阶段与报告（基线指标、问题清单、候选矩阵、回测对比、Pareto、综合推荐、上线后复测、版本时间线）
- [x] M8 记忆与经验沉淀（离线验收 `OFFLINE_READY`）：普通记忆治理与场景代次、版本化经验卡、确定性召回与注入标记、配对实验与收据、场景策略与急停、管理 / 审核 / 对话反馈界面、48 题离线基准；真实盲评（Q03）需授权，未执行，故不宣称真实流量收益
- [ ] 可选演进项：LLM-as-judge 检查、线上采样反馈、MCP 建议自动应用

## 参与贡献

欢迎提交 Issue 与 Pull Request！

1. Fork 本仓库并创建特性分支
2. 修改代码并补充相应测试
3. 提交前运行 `pnpm verify:offline`（等价于 `pnpm build && pnpm typecheck && pnpm test && pnpm e2e && pnpm bench:m7:offline`）
4. 提交 Pull Request 并说明改动动机与验证方式

## 致谢

- 内核：[pi-coding-agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
- 界面：[HeroUI](https://www.heroui.com)、[React Aria](https://react-spectrum.adobe.com/react-aria/)、[Tailwind CSS](https://tailwindcss.com)、[lucide](https://lucide.dev)
- 其他：[React](https://react.dev)、[Vite](https://vite.dev)、[Fastify](https://fastify.dev)、[Zustand](https://zustand.docs.pmnd.rs)、[Shiki](https://shiki.style)
