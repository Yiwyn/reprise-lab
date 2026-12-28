# ADR-020：项目级技能迁移到 `$AGENT_HOME/workspaces/<workspaceId>/skills`

- 日期：2026-12-28
- 状态：已采纳
- 关联：[ADR-004](adr-004-m3-implementation-notes.md)（Skills）、[ADR-018](adr-018-skills-mcp-page-config.md)（页面内配置 Skills / MCP）、[ADR-019](adr-019-dotenv-and-reprise-lab-home.md)（数据目录 `~/.reprise-lab`）

## 背景

- ADR-019 把运行时数据目录统一到 `$AGENT_HOME`（默认 `~/.reprise-lab`），但项目级技能仍沿用 SDK 约定放在 `$AGENT_WORKSPACE/.pi/skills/`。
- 当 `AGENT_WORKSPACE` 是一个真实代码仓库（例如 `reprise-lab` 本身）时，`.pi/skills/` 会散落在仓库里成为未跟踪文件，与「运行时数据都在 `$AGENT_HOME`」的心智模型不一致；页面/API 的「项目级」与「用户级」作用域也分处两个位置。
- 工作区里可能存在来自其他工具的 `.pi/skills/`，继续读取会与 Reprise Lab 管理的项目级技能混淆。

## 决策

1. **项目级技能目录改为 `$AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md`**，`workspaceId = w_<sha256(resolve(workspace))[:8]>`（与记忆 `memory/<workspaceId>/` 同一算法），按工作区隔离、跨项目共享同一个 `$AGENT_HOME`。
2. **不保留兼容**：工作区 `.pi/skills/` 不再被列出、加载、写入或删除；SDK `DefaultResourceLoader` 默认发现的工作区 `.pi/skills` 在实时会话的 `skillsOverride` 中被显式过滤掉。
3. 用户级技能（`$AGENT_HOME/agent/skills/`）、场景专属技能（`$AGENT_HOME/scenarios/<id>/skills/`）与项目级 MCP 配置（`$AGENT_WORKSPACE/.pi/mcp.json`）保持不变。
4. 评测沙箱仍使用一次性的 `<sandbox>/.pi/skills` 布局（基线复制自新的项目级目录，候选技能写入沙箱），不改动隔离边界。
5. 全局（非场景）技能提案晋升写入新的项目级目录；文件位于 `$AGENT_HOME` 下、不在工作区 git 仓库内，因此不再自动产生工作区 git 提交（与场景内晋升一致）。
6. `EvalStore.skillsDir` 同步指向新目录；Skills API（列表 / 新建 / 编辑 / 删除 / 上传）的 `source: "project"` 与 `filePath` 均为新路径。

## 后果

- 工作区不再出现由 Reprise Lab 生成的 `.pi/skills/`；旧目录里的技能不会被加载，需要手动迁移到 `$AGENT_HOME/workspaces/<workspaceId>/skills/`（`workspaceId` 可从 `GET /api/config` 获取）。
- `/api/skills`、Skills 页面文案、README、`docs/design.md` 与测试（runtime 单测、`e2e/smoke.mjs`、`e2e/demo.mjs`）同步更新；`/api/evals/proposals/:id/approve` 的全局技能晋升不再返回 `gitCommit`。
