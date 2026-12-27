# ADR-019：默认数据目录改为 ~/.reprise-lab 与 .env 密钥加载

- 状态：已实现（2026-12-28）
- 关联：[design.md](design.md) §6.4 / §8；[ADR-009](adr-009-mcp-request-headers.md)（MCP `${VAR}` 插值）、[ADR-018](adr-018-skills-mcp-page-config.md)（页面内 MCP / Skills 配置）
- 数据：`packages/server/src/index.ts`、`packages/runtime/src/env.ts`、`packages/runtime/src/index.ts`、`packages/runtime/test/env.test.ts`、`packages/web/src/i18n/zh.ts`、`e2e/smoke.mjs`、`.env.example`、`.gitignore`、`README.md`、`docs/design.md`

## 背景

- `AGENT_HOME` 的缺省值一直是 `~/.pi-web`（历史项目名遗留），日常使用中容易与当前项目 Reprise Lab 混淆；希望默认目录改为 `~/.reprise-lab`（仍可由 `AGENT_HOME` 覆盖）。
- MCP 配置（`mcp.json` 或页面的 headers / url / env）已支持 `${VAR}` 插值、技能中的 bash 命令也继承服务进程环境变量，但此前密钥只能通过 shell 环境变量传入，没法集中放在本地文件里管理；希望有一个 `.env` 文件让后面的 Skill / MCP 直接读取密钥。

## 决策

### 1. 默认数据目录 `~/.reprise-lab`

- `packages/server/src/index.ts`：`AGENT_HOME` 缺省值由 `~/.pi-web` 改为 `~/.reprise-lab`；显式设置 `AGENT_HOME` 仍然生效（优先级不变）。
- 旧数据迁移不在启动时自动做（避免误动用户目录）：停服务后 `mv ~/.pi-web ~/.reprise-lab` 即可，整个目录自包含（`config.json`、`agent/`、`sessions/`、`sidecar/`、`memory/`、`index.sqlite*`、`evals/`、`scenarios/`、`api/runs/` 都跟着 `AGENT_HOME` 走，内部没有写死路径）。本次已对当前机器完成迁移。
- `workspaceId`（工作区路径哈希）与项目级 `.pi/`（MCP / Skills）不受目录改名影响。

### 2. `.env` 加载

- 新增 `packages/runtime/src/env.ts`（`parseDotenv` / `applyDotenvFiles`，无第三方依赖），服务启动时在读取 `PORT` / `HOST` / `AGENT_TOKEN` 等变量**之前**按顺序读取：
  1. `$AGENT_HOME/.env`（默认 `~/.reprise-lab/.env`，跨项目共享）
  2. `$AGENT_WORKSPACE/.env`（当前项目根目录）
- 优先级：**进程真实环境变量 > 工作区 `.env` > `$AGENT_HOME/.env`**。只补齐尚未定义的环境变量；同一文件内后面的赋值覆盖前面的。
- 解析规则：`KEY=VALUE`、可选 `export ` 前缀、`#` 行注释；双引号值支持 `\n` `\r` `\t` `\"` `\\`；单引号值为字面量；未加引号的值在 ` #`（空白 + #）处截断行内注释并去除首尾空白；**不做变量嵌套展开**（值原样保留，例如 `Bearer ${X}` 仍是字面量，交给 MCP 的 `${VAR}` 插值处理）。非法行（缺少 `=`、变量名不合法、引号未闭合 / 引号后有多余内容）按文件名 + 行号输出警告并跳过该行，其余变量照常生效。
- 安全：`.env` 的值只写入服务端 `process.env`，不通过任何 API 返回，也不写日志（启动日志仅输出加载的文件、应用了多少个变量、多少个被真实环境变量覆盖，以及格式警告）；`.env` 继续被 `.gitignore` 忽略，新增 `!.env.example` 以跟踪不含真实密钥的模板，仓库根提供 `.env.example`，本地 `.env` 只含注释占位。

### 3. 生效范围

- **MCP**：`mcp.json` / 页面配置里的 `${VAR}`（`headers`、`url`、stdio `env` 等）在连接时经 `interpolateEnv(process.env)` 解析，因此可读取 `.env` 中的密钥；stdio 子进程由 SDK `StdioTransport` 继承 `process.env`（并叠加配置的 `env`），也会拿到这些变量。
- **Skills**：技能里的 bash 命令由 SDK bash 工具以 `{ ...process.env }` 作为 shell 环境启动，可直接使用 `$VAR` / `${VAR}`；技能正文只需写 `curl -H "Authorization: Bearer $CRM_TOKEN" ...` 之类的指令。
- `pnpm start`、`pnpm dev`（`tsx watch`）、直接 `node packages/server/dist/index.js` 都走同一个入口，均会加载 `.env`；`e2e/demo.mjs` 使用临时目录，只读取临时目录里的 `.env`。
- 修改 `.env` 后需要**重启服务**生效（运行期修改不会热加载）。

## 限制

- `.env` 仅在启动时加载一次；MCP 页的「重载配置」只重读 `mcp.json`，不会重读 `.env`。
- `AGENT_HOME` 与 `AGENT_WORKSPACE` 本身不能用 `.env` 设置（它们决定去哪些目录找 `.env`，先于加载计算）；`PORT`、`HOST`、`AGENT_TOKEN`、`AGENT_DEFAULT_MODEL` 等其余变量可以。
- 不支持多行值（跨行引号）、变量嵌套展开与命令替换；值里如需保留 `#`，请使用引号。
- 运行服务的用户与 Agent 的 bash 工具共享这些环境变量：请只把需要给技能 / MCP 使用的密钥放进 `.env`，并注意文件权限。

## 验收

- 单元测试：新增 `packages/runtime/test/env.test.ts`（解析注释 / `export` / 引号转义 / 行内注释 / 非法行；文件顺序覆盖、真实环境变量优先、缺失文件跳过、错误汇总）。
- e2e：`e2e/smoke.mjs` 在临时工作区与 `$AGENT_HOME` 写入 `.env`，新增 2 项检查（MCP 服务器 headers 中的 `${E2E_DOTENV_TOKEN}` / `${E2E_DOTENV_HOME}` / `${E2E_MCP_TOKEN}` 解析结果验证工作区覆盖 `$AGENT_HOME`、真实环境变量优先；带 `.env` 的服务器可删除），`pnpm e2e` 276/276 通过。
- 实机：`~/.pi-web` 已迁移到 `~/.reprise-lab`；用默认配置重启 `:3000` 服务，启动日志显示 `home=/Users/yiwyn/.reprise-lab` 与 `loaded .env: .../pi-agent-web/.env`，`/api/config` 的 workspace / 默认模型与会话数据保持原样。
