# ADR-018：页面内直接配置 Skills 与 MCP，Skills 支持拖拽上传

- 状态：已实现（2026-12-28）
- 关联：[design.md](design.md) §6.12 / §7.2；[ADR-004](adr-004-m3-implementation-notes.md)（Skills / MCP 管理基础）、[ADR-009](adr-009-mcp-request-headers.md)（MCP 请求头透传）、[ADR-011](adr-011-model-configuration.md)（密文脱敏占位符模式）
- 数据：`packages/protocol/src/index.ts`、`packages/runtime/src/skills/manage.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/runtime.ts`、`packages/runtime/src/types.ts`、`packages/server/src/app.ts`、`packages/web/src/api.ts`、`packages/web/src/i18n/zh.ts`、`packages/web/src/pages/SkillsPage.tsx`、`packages/web/src/pages/McpPage.tsx`、`packages/runtime/test/skills-mcp-config.test.ts`、`packages/protocol/test/schemas.test.ts`、`e2e/smoke.mjs`

## 背景

- Skills 此前只能在磁盘上手写：`$AGENT_WORKSPACE/.pi/skills/<name>/SKILL.md` 或 `$AGENT_HOME/agent/skills/<name>/SKILL.md`；页面只能查看、启停。
- MCP 此前只能在 `$AGENT_HOME/agent/mcp.json` / `$AGENT_WORKSPACE/.pi/mcp.json` 中手写 `mcpServers`；页面只能启停、重连、重载，且状态 DTO 不含配置内容，无法在页面内编辑。
- 希望「mcp 和 skill 直接在页面配置」，并且「skill 直接页面拖拽上传」。

## 决策

### 1. Skills：页面 CRUD

- 协议：
  - `CreateSkillInput { name, description, content?, scope: "project" | "global" }`（`POST /api/skills` → 201 `SkillDetail`）：由表单生成 frontmatter（`name` / `description`）并写入 `<scope>/<name>/SKILL.md`；技能名遵循 Agent Skills 规范（小写字母、数字、单连字符，≤ 64 字符），跨作用域唯一。
  - `UpdateSkillContentInput { content }`（`PUT /api/skills/:name/content` → `SkillDetail`）：保存 SKILL.md 全文；校验 frontmatter（`description` 必填、`name` 必须等于路径中的技能名），避免改名或损坏导致技能消失。
  - `DELETE /api/skills/:name` → `{ ok: true }`：仅允许删除 project / global 作用域内由页面管理的技能目录（根级 `.md` 技能删除该文件）；同时从 `config.json` 的 `disabledSkills` 移除该名称。
- Kernel（`sdk.ts`）负责落盘与校验，Runtime 包装错误码（`NOT_FOUND` / `INVALID_COMMAND`），每次变更后 `reloadLiveSessions()` 让空闲在线会话重新加载技能与斜杠命令。

### 2. Skills：拖拽上传

- 浏览器端（`SkillsPage.tsx`）：
  - 拖拽区支持文件夹拖拽（`DataTransferItem.webkitGetAsEntry()` 递归读取目录，保留相对路径）、`<input webkitdirectory>` 文件夹选择与多文件选择；
  - 文件读取为 base64，过滤 `.DS_Store` / `Thumbs.db` / `__MACOSX` 等；客户端先校验数量（≤ 100）、单文件大小（≤ 256 KB）与总量（≤ 2 MB）。
- 协议：`UploadSkillsInput { scope, overwrite?, files: [{ path, contentBase64 }] }` → `{ skills, overwritten }`；`POST /api/skills/upload` 单独设置路由级 `bodyLimit` 4 MB（其余路由保持 1 MB）。
- 服务端分组（`runtime/src/skills/manage.ts`，纯函数可测）：
  - `my-skill/SKILL.md`（含脚本、参考资料等支撑文件）→ 一个技能，落盘 `<scope>/<name>/`，保留相对目录结构；
  - 拖入包含多个技能子目录的父文件夹 → 每个技能一个；
  - 直接拖入 `SKILL.md` 或散落的 `.md` → 以 frontmatter `name`（或文件名）命名，写成 `SKILL.md`；
  - frontmatter 缺少 `name` 时回退到文件夹名；`description` 必填（≤ 1024 字符）；名称不合法直接报错。
- 安全与冲突：路径拒绝 `..` 并忽略隐藏文件 / 目录、`__MACOSX`、`node_modules`；写入先进入 `<scope>/.upload-<name>-<rand>` 临时目录再 `rename` 原子替换；同名技能需 `overwrite: true` 才覆盖（覆盖会删除旧目录 / 根级 `.md` 文件，避免残留旧文件），与另一作用域同名直接冲突；单次上传内同名也报错。
- Web 上传区提供作用域选择（项目级 / 用户级，默认项目级）与「同名时覆盖」开关（默认关闭）。

### 3. MCP：页面内配置

- 状态 DTO：`McpServerStatus.config`（`McpServerConfigView`）返回**生效配置**（项目覆盖已合并），敏感请求头 / 环境变量字面量以 `••••` 脱敏，`${VAR}` 与环境变量引用保持可见；`GET /api/mcp/status` 直接携带，页面无需额外请求。
- 协议与接口：
  - `CreateMcpServerInput { name, scope?, transport, description?, timeout?, command?, args?, cwd?, env?, url?, headers?, forwardHeaders?, headersFromRequest?, enabled? }`（`POST /api/mcp/servers` → 201 `McpStatus`）；`scope` 缺省为 `project`，写入 `$AGENT_WORKSPACE/.pi/mcp.json`（global 写入 `$AGENT_HOME/agent/mcp.json`）。
  - `McpServerConfigInput`（同上去掉 `name`；`PUT /api/mcp/servers/:name` → `McpStatus`）：更新现有条目，`scope` 缺省保持原作用域，修改 `scope` 时将条目迁移到另一文件；目标作用域已有同名时报冲突。
  - `DELETE /api/mcp/servers/:name` → `McpStatus`：从 global 与 project 两个文件中同时移除同名条目（覆盖式配置也能彻底删除）。
  - 协议层 `superRefine` 校验：stdio 必须有 `command` 且不能带请求头透传字段；HTTP 必须有 http/https `url`。
- 落盘语义（`McpManager`）：
  - 写入前经 SDK `validateMcpServerConfig` 与 `parseMcpForwardConfig` 校验；
  - 更新时以现有生效配置为基底，保留未知字段（如 `oauth`、`protocol`），删除与新传输方式不匹配的旧字段；`••••` 占位符通过 `mergeMaskedHeaders` 保留已存密文，删除整行可清除该键；
  - 写回 mcp.json 时保留顶层其他字段与同文件其他服务器；每次增删改后 `reload()` 重连 / 重注册，并 `reloadLiveSessions()`。
  - 不新增「明文回显」接口：密文只在服务端文件中，页面只能看到脱敏值或保持原值。
- Web（`McpPage.tsx`）：右上角「添加服务器」打开展开式表单（名称、作用域、stdio / HTTP 传输、描述、超时、命令 / 参数 / 工作目录 / 环境变量或 URL / 请求头 / forwardHeaders / headersFromRequest、启用开关）；卡片新增「编辑」「删除」（行内二次确认），并显示描述与连接目标（URL 或命令行）；保留原有启停、重连、重载与工具清单。

## 限制

- 仅管理 project / global 作用域的 Skills；场景专属技能（`$AGENT_HOME/scenarios/<id>/skills/`）仍通过场景管理 / 磁盘维护。
- 上传不走 multipart，而是 JSON + base64（避免新增 `@fastify/multipart` 依赖），因此设了 2 MB 总量上限；不支持直接拖入 `.zip`（需先解压为文件夹）。
- 根级散落的多个同名 `SKILL.md`（浏览器只给同名路径）无法区分，需以文件夹形式拖入。
- 若 `mcp.json` 本身不是合法 JSON，无法在页面中编辑该文件内的条目，需修复配置错误后重载（状态页仍会显示配置错误）。
- 带 `oauth` 等页面未展示字段的条目：编辑会保留原字段，但不会在表单中修改。

## 验收

- 单元测试：新增 `packages/runtime/test/skills-mcp-config.test.ts`（上传分组 / 路径安全 / frontmatter 校验、Skills 创建 / 编辑 / 删除 / 禁用清理 / 上传覆盖与跨作用域冲突、MCP 创建 / 脱敏 / 密文保留 / 传输切换 / 作用域迁移 / 双文件删除 / 持久化）与 `packages/protocol/test/schemas.test.ts` 的管理 schema 用例。`pnpm test` 共 123 项通过（protocol 18 / runtime 96 / web 9）。
- e2e：`e2e/smoke.mjs` 新增 14 项检查（MCP 创建 / 落盘 / 更新保留密文 / 校验与重名 / 删除 / 未知 404；Skills 创建 / 内容保存 / name 不一致拒绝 / 上传支撑文件 / 冲突与覆盖 / 路径穿越拒绝 / 删除 / 未知 404），`pnpm e2e` 274/274 通过。
- 浏览器实测（demo 服务，1440×900）：Skills 页拖放 `SKILL.md` 上传成功、新建表单创建并展示、行内编辑保存、删除二次确认；MCP 页添加 HTTP 服务器（作用域 / 传输下拉、请求头与透传配置、密文脱敏显示）、编辑后密文保留（检查 mcp.json 原文）、删除生效；控制台无错误。
