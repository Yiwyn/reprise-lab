# ADR-015：记忆召回增强（身份 / 偏好问句扩展与核心画像记忆）

- 状态：已实现（2026-12-27）
- 关联：[design.md](design.md) §6.1 / §9.5；[ADR-005](adr-005-m4-implementation-notes.md)（M4 记忆）
- 数据：`packages/runtime/src/memory/store.ts`、`packages/runtime/src/kernel/sdk.ts`、`packages/runtime/src/runtime.ts`、`packages/runtime/src/index.ts`、`packages/runtime/test/memory.test.ts`、`e2e/smoke.mjs`

## 背景

- 反馈场景：会话 A 中通过 `memory_write` 写入了角色记忆（「角色设定：场景助手」/「用户设定我的角色是「场景助手」…」，tags 含 `角色设定`、`身份`、`偏好`），在会话 B 中问「你是谁」，模型没有体现该记忆。
- 排查结论：记忆写入、workspace 归属（`w_55ee430c`）与 `GET /api/memory` 读取都正常，两个会话属于同一 workspace，不是隔离问题。
- 根因是自动召回只做词面匹配：`tokenizeForRecall` 对「你是谁」切出中文二元组 `你是` / `是谁`，与记忆的标题、正文、tags 没有任何词面重叠，`recall` 返回空，`context` 钩子不追加 `MEMORY-INJECT:`；同时模型也没有主动调用 `memory_search`（其检索同样是词面的）。角色 / 偏好类记忆语义上应当对「你是谁」「你记得我的偏好吗」这类问句生效，但词面检索桥接不了问句与陈述句。

## 决策

### 1. 身份 / 偏好问句的查询扩展

- 新增 `expandRecallTokens(query)`（`memory/store.ts`），在原有 `tokenizeForRecall` 的词元之外按问句意图追加检索词：
  - 身份类问句（`你是谁`、`你叫什么`、`你的名字/身份/角色`、`你是什么`、`自我介绍`、`介绍一下你`、`who are you`、`what are you`、`your name`、`your role`、`introduce yourself`）→ 追加 `角色`、`身份`、`设定`、`名字`、`助手`、`定位`；
  - 记忆 / 偏好类问句（`记得`、`记住`、`记忆`、`偏好`、`习惯`、`喜欢什么`、`我的要求/设定`、`约定`、`规则`、`了解我`、`remember`、`preference`、`profile`）→ 追加 `偏好`、`习惯`、`约定`、`要求`、`设定`、`角色`、`用户`。
- `MemoryStore.search` / `recall` 在原有词元集合上并入扩展词元（去重）；不改变 `tokenizeForRecall` 本身，也不影响不含这些意图的普通查询（如「帮我把这段代码重构一下」仍不命中角色记忆）。

### 2. 核心画像记忆常驻注入

- 新增 `isCoreMemory(record)`：标题或 tags 命中核心画像关键词（`角色`、`身份`、`设定`、`偏好`、`习惯`、`约定`、`规则`、`画像`、`用户`、`core`、`profile`、`identity`、`preference`、`persona`）即视作核心画像记忆。
- `MemoryStore.coreMemories(limit = 2)` 返回当前 workspace 最新的核心画像记忆（最多 2 条）；`MemoryStore` 仍严格按 `workspaceId` 隔离。
- 内核 `KernelMemoryHooks` 增加可选 `coreMemories`，runtime 注入 `coreMemories: (limit) => memory.coreMemories(limit ?? 2)`。
- `injectMemoryContext` 每次请求前合并「词面召回（最多 3 条，含查询扩展）+ 核心画像（最多 2 条）」，按 id 去重后最多注入 4 条；仍以 `MEMORY-INJECT:` 用户消息追加到请求副本，不落会话历史；两类来源分别容错（任一方失败不影响另一方），合并为空时不注入。
- 这样角色 / 偏好类记忆即使与用户问句没有词面重叠、或问句并非「你是谁」（例如普通任务指令），也会随每次请求提供给模型；普通事实型记忆（未打核心标签）仍只在词面命中时注入，避免上下文膨胀。

## 限制

- 核心画像识别基于标题 / tags 关键词启发式，不是语义分类；未打相关标签且标题不含关键词的角色记忆只能靠查询扩展命中。
- 查询扩展只覆盖身份 / 记忆偏好意图的中英文常见说法；没有引入向量 / 语义检索。
- 注入预算固定（核心最多 2 条、合计最多 4 条、单条 400 字符以内），更多核心记忆需按最近写入优先。
- 修复只保证记忆被送到模型上下文；模型是否遵从仍取决于模型本身。

## 验收

- 单元测试：`packages/runtime/test/memory.test.ts` 新增 2 项（身份 / 偏好问句召回与 `coreMemories` / `isCoreMemory` / `expandRecallTokens`；核心画像无词面命中仍注入、与召回去重），`pnpm test` 共 114 项通过（protocol 17 / runtime 88 / web 9）。
- e2e：`e2e/smoke.mjs` 新增跨会话检查（写入角色记忆后新会话问「你是谁」，断言请求含 `MEMORY-INJECT:` 与角色 / 界面偏好记忆且不落盘），`pnpm e2e` 252/252 通过。
- 实机数据复验：复制 `~/.pi-web` 中该 workspace 的真实记忆文件到临时目录，`recall("你是谁")` 与 `coreMemories()` 均返回 `mem_634b41b18595 角色设定：场景助手`，普通指令查询不命中。
