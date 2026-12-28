# ADR-021：项目级 MCP 配置迁移到 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`，停止读取工作区 `.pi/`

- 日期：2026-12-28
- 状态：已采纳
- 关联：[ADR-009](adr-009-mcp-request-headers.md)（MCP 请求头与热加载）、[ADR-018](adr-018-skills-mcp-page-config.md)（页面内配置 Skills / MCP）、[ADR-020](adr-020-project-skills-in-agent-home.md)（项目级技能迁移到 `$AGENT_HOME`）

## 背景

- ADR-020 把项目级技能迁到 `$AGENT_HOME/workspaces/<workspaceId>/skills` 后，项目级 MCP 配置仍保存在 `$AGENT_WORKSPACE/.pi/mcp.json`，MCP 页面文案、README 与 `docs/design.md` 仍显示工作区 `.pi/mcp.json`，与「运行时数据都在 `$AGENT_HOME`」不一致。
- 实时会话的 SDK `DefaultResourceLoader` 以 `resolveProjectTrust: async () => true` 加载，仍会读取工作区 `.pi/` 下的 extensions / prompts / themes / SYSTEM.md / settings.json 等项目资源；评测沙箱也沿用 `<sandbox>/.pi/skills` 布局。

## 决策

1. **项目级 MCP 配置改为 `$AGENT_HOME/workspaces/<workspaceId>/mcp.json`**（与项目级技能同一 `workspaceId` 目录）；全局 MCP 配置保持 `$AGENT_HOME/agent/mcp.json`。新建 / 编辑 / 删除 / 启用停用 / 热加载均读写新路径。
2. **不保留兼容**：工作区 `.pi/mcp.json` 不再被读取或写入，同名旧配置需手动迁移到新路径。
3. **关闭项目信任**：实时会话与评测沙箱的 `DefaultResourceLoader.reload()` 均传 `resolveProjectTrust: async () => false`，不读取工作区 `.pi/` 下的 skills / extensions / prompts / themes / SYSTEM.md / settings.json；工作区 `AGENTS.md` / `CLAUDE.md` 上下文文件不受影响。
4. **评测沙箱**：基线技能快照与候选技能写入 `<sandbox>/skills/<name>/SKILL.md`（不再使用 `<sandbox>/.pi/skills`），通过 `additionalSkillPaths` 显式加载；沙箱项目信任同样关闭。
5. MCP 页面文案、README、`docs/design.md` 与测试（runtime 单测、`e2e/smoke.mjs`）同步更新。

## 后果

- 工作区不再出现由 Reprise Lab 读取或写入的任何 `.pi/` 路径；应用托管的项目级数据全部位于 `$AGENT_HOME/workspaces/<workspaceId>/`（`skills/`、`mcp.json`）。
- `/api/mcp/status` 中 `source: "project"` 的服务器来自新文件；旧 `.pi/mcp.json` 中的手写配置不会生效。
- 评测隔离边界不变：每个沙箱一次性创建 `<sandbox>/skills`，运行结束即删除。
- 项目级 SDK 设置（`.pi/settings.json`）与项目 `.pi/extensions` 不再生效（应用未提供对应管理入口，M1 起也未依赖）。
