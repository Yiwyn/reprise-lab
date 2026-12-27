# ADR-017：前端迁移到 HeroUI v3 并统一视觉风格

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §7.1 / §7.6 / §7.7；[ADR-014](adr-014-settings-and-model-probe.md)（外观偏好）
- 数据：`packages/web/package.json`、`pnpm-lock.yaml`、`packages/web/src/styles.css`、`packages/web/src/uiPrefs.ts`、`packages/web/src/App.tsx`、`packages/web/src/components/ui.tsx`、`packages/web/src/components/*.tsx`、`packages/web/src/pages/*.tsx`

## 背景

- 此前的界面完全由各页面手写 Tailwind class 字符串拼装：按钮、输入框、下拉框、卡片各自维护一份 class 常量；同类控件在不同页面尺寸、圆角、边框、悬浮与禁用态不一致，整体风格不统一。
- 下拉框用原生 `<select>`、按钮用原生 `<button>`，缺少统一的焦点环、键盘交互与无障碍语义；明暗色块与强调色由自建 CSS 变量硬编码，和设置中心的外观偏好联动有限。
- 因此改用 HeroUI v3（<https://heroui.com/en/docs/react/getting-started>：React Aria Components + Tailwind CSS v4）作为统一组件层，并让所有页面改用同一套语义化设计令牌。

## 决策

### 1. 依赖与样式入口

- 新增 `@heroui/react@3.2.9` 与 `@heroui/styles@3.2.9`，配套 `react-aria@^3.54.0`、`react-aria-components@^1.23.0`、`@internationalized/date@^3.12.4`；图标统一用 `lucide-react`。
- HeroUI v3 不要求 Provider；`styles.css` 顶部按顺序 `@import "tailwindcss";` → `@import "@heroui/styles";`（HeroUI 必须位于 Tailwind 之后）。
- 保留历史 CSS 变量别名（`--bg` / `--panel` / `--panel-2` / `--text` / `--thinking-bg` / `--user-bubble`），统一映射到 HeroUI 语义令牌（`--background` / `--surface` / `--surface-secondary` / `--foreground` 等），供 `ContextMeter`、Markdown 等仍直接引用变量的样式使用。

### 2. 主题与外观偏好桥接

- `uiPrefs.ts` 的 `applyUiPrefs` 现在总是写入解析后的明暗主题（`html[data-theme="dark|light"]` + `.dark` / `.light` class），HeroUI 据此切换整套明暗令牌；`system` 偏好由 `App.tsx` 监听系统配色变化重新应用。
- 强调色预设写入内联 `--accent` 与 `--focus`（HeroUI 的强调色令牌），不再单独写 `--accent-soft` / `--user-bubble`；字号仍通过 `html` 的百分比字号生效。
- 页面不再使用硬编码色板 class，统一使用 HeroUI 语义工具类：`bg-background`、`bg-surface`、`bg-surface-secondary`、`text-foreground`、`text-muted`、`border-separator`、`bg-accent-soft`、`text-danger`、`bg-danger-soft`、`bg-overlay` 等；状态徽标映射到 Chip 的语义色（`success` / `warning` / `danger` / `accent` / `default`）。

### 3. 共享适配组件

- `components/ui.tsx` 提供跨页复用的小适配层：
  - `SelectField`：封装 HeroUI 复合式 `Select`（`Select.Trigger` / `Select.Value` / `Select.Popover` / `ListBox`），对外仍用字符串值（空串代表未选择），并在触发器上保留 `data-testid="<testId>-trigger"`；
  - `CheckboxField`：HeroUI `Checkbox` + Label；
  - `AlertBox`：HeroUI `Alert`（`status` 默认 `danger`）统一错误/提示条；
  - `LoadingState`：`Spinner` + 文案的加载态。
- `SettingsUi.tsx` 重写：`SettingsCard` 基于 HeroUI `Card`，`SettingsRow` 使用语义令牌，`Segmented` 改为 HeroUI `Button`（`secondary` / `ghost` 变体 + `aria-pressed`）。
- `SettingsLayout` 的顶栏、搜索框、下拉、侧栏导航全部改用 HeroUI `Button` / `Input` 与语义令牌。

### 4. 页面与组件迁移

- 所有页面与组件迁移到 HeroUI 组件：`Button`、`Input`、`TextArea`、`Select`、`Checkbox`、`Chip`、`Card`、`Alert`、`Label`、`Spinner`，包括聊天页、回放页、设置中心（常规 / 模型配置 / 场景 / Skills / MCP / API Server）、`/memory`、`/evals`、首页、TokenGate、Composer、Timeline、ThinkingBlock、ToolCallCard、PermissionCard、侧栏。
- 事件与属性按 HeroUI / React Aria 语义改写：`onPress` 取代 `onClick`，`onSelectionChange` 取代原生 select 的 `onChange`，`isDisabled` / `disabled` 按组件类型使用；HeroUI `Button` 不支持 `title`，改用 `aria-label`。
- 既有 `data-testid` 全部保留，保证 e2e 与自动化选择器不受影响；仅设置页的强调色色块保留原生 `<button>`（纯色圆点，需要原生样式）。

## 限制

- 引入 HeroUI 后主包体积增大，Vite 构建提示单个 chunk 超过 500 kB（gzip 约 259 kB）；本地控制台可接受，后续可考虑路由级代码分割。
- `ContextMeter` 仍直接使用旧 CSS 变量（已通过别名指向 HeroUI 令牌），后续可再改写为 HeroUI 组件。
- 组件层依赖 HeroUI v3 的 peer 版本约束（React Aria Components 等），升级时需整体对齐版本。
- 未对 HeroUI 默认调色板与圆角做深度定制，仅通过 `--accent` / `--focus` 跟随外观偏好的强调色。

## 验收

- 类型检查与构建：`pnpm -r typecheck`、`pnpm build` 通过（web 构建成功）。
- 单元测试：`pnpm test` 共 116 项通过（protocol 17 / runtime 90 / web 9）。
- e2e：`pnpm e2e` 260/260 通过（REST / WS / `/v1` / 静态托管无回归）。
- 浏览器实测（`node e2e/demo.mjs`，1440×900）：在浅色与深色主题下逐页检查 `/settings`（外观切换）、`/settings/models`、`/settings/scenarios`（含编辑表单）、`/settings/skills`、`/settings/mcp`、`/settings/api-server`、`/evals`、`/memory`、聊天页（新建会话 → 发送 → mock 回复与思考块）、回放页；验证主题切换、侧栏场景下拉 Popover、表单控件与发送流程，控制台无错误。
