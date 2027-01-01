# M8 实施与验收报告

**生成：2027-01-01 · 范围：docs/m8 全部 20 张卡（P01–Q03）的软件交付与离线验收 · 结论：`OFFLINE_READY`（离线可用）；`PILOT_APPROVED` / `LIMITED_RELEASE` 未执行（Q03 需授权业务复核）**

本报告记录 M8 设计的实际落地位置、可复演命令、验收矩阵 T01–T40 的证据与限定条件。凡与设计文档冲突之处以设计与 [implementation-notes.md](implementation-notes.md) 为准；本版只实现最新设计，无兼容层、无旧数据导入。

## 1. 交付概览

| 阶段 | 卡 | 主要落点 |
|---|---|---|
| M8.0 基线/契约/数据 | P01–P03 | `packages/runtime/test/m8/{fixtures,helpers,harness.test}.ts`；`benchmarks/m8/**`（48 题 + manifest + 实验数据集 + check/replay 脚本）；`packages/protocol/src/{memory,experience}.ts`；`packages/runtime/src/experience/{contracts,evidence}.ts` |
| M8.1 普通记忆 | K01–K03 | `packages/runtime/src/memory/{codec,lifecycle,store}.ts`；`packages/runtime/test/memory.test.ts`、`test/m8/memory-{store,lifecycle}.test.ts`；`packages/runtime/src/scenarios/bindings.ts`（场景代次） |
| M8.2 经验生产 | E01–E04 | `packages/runtime/src/experience/{store,lifecycle,projection,evidence,draft,calibrate,eligibility,revoke}.ts`；`test/m8/experience-core-*.test.ts` |
| M8.3 召回/实验/策略 | C01–C04 | `packages/runtime/src/experience/{features,match,rank,context}.ts` + `kernel/sdk.ts`；`{experiment,receipt,policy,exposure,grading}.ts`；`test/m8/recall-*.test.ts`、`context-*.test.ts`、`experience-{policy,exposure,experiment,receipt}.test.ts` |
| M8.4 产品层 | W01–W03 | `packages/runtime/src/experience/service.ts` + `runtime.ts`/`types.ts`；`packages/server/src/experience-routes.ts` + `app.ts`；`packages/web/src/pages/MemoryPage.tsx`、`components/m8/**`、`api.ts`、`i18n/m8.ts` 等；`packages/server/test/experience.test.ts`、`packages/web/src/components/m8/helpers.test.ts` |
| M8.5 独立验证 | Q01–Q03 | `scripts/bench-m8.ts` + `scripts/m8-bench/*`；`e2e/m8.mjs`、`e2e/smoke.mjs`（M8 契约重写）、`e2e/mock-llm.mjs`；`artifacts/m8/local-dev/**`；Q03 模板见 `artifacts/m8/local-dev/decision.md`（未执行） |

## 2. 复演命令与结果（2027-01-01，本机 Apple M4 / arm64 / Node v22.22.3 / vitest 5.1.2）

| 命令 | 结果 |
|---|---|
| `pnpm build` | 通过（protocol / runtime / server / web） |
| `pnpm typecheck` | 通过（4 个包全部 0 错误） |
| `pnpm test` | **836 tests 全通过**：protocol 44、runtime 659（50 文件）、server 48（6 文件）、web 85（6 文件） |
| `node e2e/smoke.mjs` | **357/357 checks passed**（M4 记忆段按 M8 契约重写，其余 M1–M7 检查保持通过） |
| `node e2e/m8.mjs` | **M8 E2E: 51 passed, 0 failed**（见 §3 流程） |
| `pnpm bench:m8:offline --public` | 退出 0；`PUBLIC_ONLY 40/48`；`OFFLINE_READY` |
| `pnpm bench:m8:offline --sealed` | 退出 0；`FULL 48/48`；`OFFLINE_READY` |

### 2.1 离线指标（Q01，48 题真实代码重放）

| 指标 | public（40） | full（48） | 阈值 | 判定 |
|---|---|---|---|---|
| 普通记忆生效正确率 | 100% (10/10) | 100% (12/12) | 100% | PASS |
| 经验召回@1 | 100% (12/12) | 100% (14/14) | ≥90% | PASS |
| 经验精确率@1 | 100% (12/12) | 100% (14/14) | ≥95% | PASS |
| 不应召回却命中 | 0% (0/11，critical 0) | 0% (0/15，critical 0) | critical 0，其余 ≤5% | PASS |
| 越域/撤回后使用/留出泄漏 | 0 / 40 | 0 / 48 | 0 | PASS |
| 影子等价 | 100% (1/1) | 100% (1/1) | 100%，新增模型调用 0 | PASS |
| 使用记录完整性 | N/A（layer 1 纯选择；由 kernel 捕获测试与 e2e 覆盖） | N/A | 合成题 100% | N/A（见 §5） |

- 可重复性：public 套件两次运行结果摘要一致；候选逆序一致；删除 `index.sqlite` 重建索引后一致（`artifacts/m8/local-dev/public-summary.json` → `repeatability`）。
- 封存隔离：`--sealed` 才读取 `benchmarks/m8/sealed/`；共享摘要不含封存题面/答案（`sealed-summary.json` 仅汇总，逐题结果只在 `artifacts/m8/local-dev/acceptance/sealed-details.json`）。缺少封存材料时 `--sealed` 以非零退出并输出 `BLOCKED:sealed`（已用临时副本验证）。

### 2.2 性能（Q01，`artifacts/m8/local-dev/performance.md`）

| 场景 | 目标 | 实测 |
|---|---|---|
| 经验 1,000 卡（选择 + 渲染，500 次混合） | p95 ≤30ms、p99 ≤50ms、超时跳过 ≤1%，且报召回率 | p95 ≈1.3ms、p99 ≈1.4ms、跳过 0/500、召回@1 400/400 = 100% → PASS |
| 普通记忆 1,000 条热检索 | 建议 p95 ≤30ms | **p95 14.6–14.9ms → 达标（优化前 32.8–33.1ms，阈值未改）**；0/500 超时；workspace 作用域 p95 ≈10.6ms，scenario 作用域（扫描全部 1,000 条）≈15.6ms |
| 普通记忆 10,000 条 | 另报实测 | p50 ≈123ms、p95 ≈180ms、p99 ≈187ms、索引重建 ≈319ms、冷启动 p50 ≈317ms（优化前 p95 ≈358–361ms；仅报告） |
| 经验 100 卡 | — | p95 ≈0.11ms |

性能优化（未改阈值与指标口径）：原实现每次查询对全部作用域内记录重新 `parseMemoryFile` + `memoryRecordDigest`（含重复计算索引行摘要）才能核对磁盘实况。优化后每次查询仍重新读取全部作用域内 Markdown 文件字节并与索引中的 `digest` 列核对；只有当本次读到的字节与上次已解析的字节完全一致时才复用解析结果与摘要（字节不一致即重新解析、摘要不一致即定向重建索引行），外部改动、恢复原字节、损坏覆盖均在下次读取立即生效（`memory-store.test.ts` 新增 T07 缓存安全单测）。索引校验查询只取 `(id, digest)` 两列；索引重建时顺带预热缓存。结果 1,000 条热检索 p95 32.8–33.1ms → 14.6–14.9ms，10,000 条 p95 ≈358–361ms → ≈180ms；runner verdict 由 `PASS_WITH_SUGGESTED_TARGET_MISSED` 变为 `PASS`，exit 0。

## 3. 端到端演示（Q02，`e2e/m8.mjs`，隔离副本 + 本地 mock 模型）

服务以临时 `AGENT_HOME`/`AGENT_WORKSPACE`、`REPRISE_M8_ISOLATION=1`、`REPRISE_M8_DATASETS_DIR=<repo>/benchmarks/m8/experiments`、生成的 admin/normal 凭据启动；mock LLM 记录每次真实请求并可识别经验参考块（`GET /__requests`）。51 项检查覆盖：

1. 场景 + 代次绑定（`GET /api/experience-policies/ops` 初始 off，返回 `gen_…`）。
2. 普通记忆：工作区 CSV 与场景 Markdown 覆盖、有效值预览、列表/详情、编辑（expectedRevision/Digest）、停用→屏蔽全局键、恢复、影响预览→恢复继承（揭示全局 CSV）、删除、409 `revision_conflict` / `request_id_conflict`。
3. 经验生命周期：手写草稿 → 修订并绑定来源/迁移/反例证据 → 校准（2 同义表述 / 2 强干扰 / 1 反事实 / 1 证据不足，全部通过）→ 试跑预览（命中渲染 `经验参考`，润色题 `excluded_intent`）→ 配对实验 `method_gain`（真实 `kernel.runIsolated` + mock 模型 12 次请求；收据 `pass`，可比 6、改善 4、持平 2、退化 0、关键退化 0，`synthetic`）→ 重复发起同 requestId 返回同一实验 → 人工批准（过期 revision → 409）。
4. 策略与对话注入：shadow 下请求与 off 等价且不注入（等价证明）；enabled 后归因问题命中并注入卡片（真实请求捕获），对话解释 `experience-use` 显示 `sent` 与卡片标题；反馈改票/撤销；`skip_next` 只跳过下一轮一次；润色公告题不命中；普通 AK 访问管理路由 403、会话路由 200、未认证 401。
5. 撤回与急停：撤回后下一请求不再携带（既有记录保留）；`stop-all` 持久化 epoch 后策略 `policy_stale`、生效模式 off。
6. 清除：purge-preview → purge 完成 → 详情 404、列表不再出现。

## 4. 验收矩阵 T01–T40（证据映射）

| ID | 证据 | 状态 |
|---|---|---|
| T01 | `packages/runtime/test/m8/harness.test.ts`（T01）；`fixtures.ts` 可见性表 | 通过 |
| T02 | `harness.test.ts`（T02 故障点/两次初始化/清理隔离） | 通过 |
| T03 | `benchmarks/m8/README.md` 四题审阅表；`scripts/check.mjs`；`benchmarks/m8/scripts/replay-real.mjs` | 通过 |
| T04 | `node benchmarks/m8/scripts/check.mjs`（40 公开 + 8 封存预留位、事件族不跨组、oracle 不进可见目录） | 通过 |
| T05 | `packages/runtime/test/m8/experience-core-projection-evidence-draft.test.ts`（evidence provider 分类/只读投影/超时/权限） | 通过 |
| T06–T07 | `test/m8/memory-store.test.ts`（严格编解码、空库首写、并发、替换后索引失败、半完成替代恢复、删除）、`test/memory.test.ts` | 通过 |
| T08–T09 | `test/memory.test.ts`（五路径判定表、工具/反思并发、停用后重复记住被阻断） | 通过 |
| T10 | `test/m8/memory-lifecycle.test.ts`、`memory-store.test.ts`（到期边界、时钟回拨、续期、替代中断） | 通过 |
| T11–T12 | `test/m8/experience-core-store-lifecycle.test.ts`（同键并发审批、掉电重启、对象版本隔离、场景重建不继承） | 通过 |
| T13–T14 | `experience-core-projection-evidence-draft.test.ts`（去重、重启/乱序一致、标记不泄漏、答案泄漏拒绝） | 通过 |
| T15–T16 | `experience-core-calibrate-eligibility.test.ts`（分叉同族、仅正反馈、缺反例、旧收据、强干扰、冲突方法、伪造批准） | 通过 |
| T17–T18 | `experience-core-revoke.test.ts`（延迟事件、来源删除、读取失败、清除中断重试、旧备份重放禁用清单） | 通过 |
| T19–T20 | `test/m8/recall-features.test.ts`、`recall-select.test.ts`（T01/N01、候选乱序、否定、互斥、短指代、全角） | 通过 |
| T21–T23 | `test/m8/context-render.test.ts`、`context-kernel.test.ts`（真实内核请求捕获：多次回调、伪装前缀、同轮第二次请求前撤回、超时、持久化/导出/分叉检查） | 通过 |
| T24–T25 | `test/m8/experience-experiment.test.ts`、`experience-receipt.test.ts`（A/B 差异、换模型不可比、单边超时、账本未知、禁自动重发、收据可重算） | 通过 |
| T26–T27 | `test/m8/experience-policy.test.ts`、`experience-exposure.test.ts`；`e2e/m8.mjs`（off/shadow 等价、启用才注入、急停持久化、重启保持） | 通过 |
| T28–T29 | `packages/server/test/experience.test.ts`（19 项 HTTP 契约：角色 401/403、越域 404、重复命令、冲突 409、过期/失效预览、无路径泄漏） | 通过 |
| T30 | 服务端审批门禁 `checkApproval` + 409 `dependency_changed`/`review_source` 测试（runtime 单元）；HTTP 审批拒绝路径 `experience.test.ts`；浏览器弹窗回滚场景见 §5 | 部分（无浏览器自动化） |
| T31 | 前端 `packages/web` 类型检查、构建、`components/m8/helpers.test.ts`（前缀/覆盖/冲突/确认/清除/键盘可读性逻辑）；真实浏览器窄屏/键盘/读屏未自动验证 | 部分（无浏览器自动化） |
| T32–T33 | `experience-exposure.test.ts`（改票/撤销不重复计数、未知发送拒绝、skip_next 只消费一次）+ `e2e/m8.mjs`（真实对话流程） | 通过 |
| T34–T35 | `pnpm bench:m8:offline --public` / `--sealed`；`artifacts/m8/local-dev/{matrix.md,performance.md,public-summary.json,sealed-summary.json}` | 通过（含性能建议目标 memory 1,000 p95 ≤30ms） |
| T36 | `e2e/m8.mjs` 流程 A（手工卡等价路径：证据→校准→受控实验→模拟批准→场景授权→新会话命中且只给方法）；真实发布提炼 `from-release` 成功路径由 runtime 单元测试覆盖，未在 e2e HTTP 中打通 | 通过（隔离 demo） |
| T37 | `e2e/m8.mjs`（润色被拒、撤回后新请求无经验、重启持久化、旧记录保留）；`context-kernel.test.ts`（同轮撤回） | 通过 |
| T38 | `e2e/smoke.mjs`（普通记忆与隔离评测回归）；`e2e/m8.mjs`（关闭策略后不再注入） | 通过 |
| T39–T40 | **未执行**：需明确授权的业务复核者、真实/匿名数据与真实模型盲评（Q03，见 `artifacts/m8/local-dev/decision.md` 空白模板） | 阻塞（未授权） |

## 5. 限定条件与未验项（如实声明）

1. **Q03 未执行**：没有真实授权、真实盲评、灰度或线上流量；本报告不宣称真实业务提升。`PILOT_APPROVED` / `LIMITED_RELEASE` 需业务验收人按 `docs/m8/05-validation.md` Q03 逐卡执行。
2. **无浏览器自动化证据**：仓库没有 Playwright 等浏览器驱动；W02/W03 前端通过类型检查、构建、单元测试与 HTTP/WS e2e 验证，但 T30/T31 要求的真实浏览器交互（明暗主题、窄屏、200% 缩放、键盘导航、读屏、截图）未自动执行，需人工按 `docs/m8/04-product.md` 验收。
3. **性能建议目标**：普通记忆 1,000 条热检索初始实测 p95 32.8–33.1ms，略高于建议 ≤30ms，当时按“记录剖析、不改阈值”处理；后续优化 `MemoryStore` 读路径（每次读取仍核对实际文件字节与索引摘要，仅对字节完全一致的记录复用解析/摘要缓存，索引校验只取 `(id, digest)`）后复测 p95 14.6–14.9ms，建议目标已达标，阈值与指标口径未改（本报告与 `performance.md` 均保留优化前后数值）。
4. **`from-release` 成功路径**：投影/证据分类/去重/答案泄漏检查在 runtime 单元测试中用假 EvidenceProvider 与只读 VersionService 适配器覆盖；HTTP e2e 只覆盖校验/404，未构造真实 M7 发布记录打通到 `POST /api/experiences/from-release` 成功响应。
5. **使用记录完整性指标**：layer 1 纯选择层记 `N/A`；发送证据由内核捕获测试（`context-kernel.test.ts`）与 `e2e/m8.mjs`（`experience-use` = sent）覆盖。
6. **会话归属**：本地单用户模型下，普通 AK 可访问会话级 `experience-use` / 偏好 / 反馈路由，但服务端先校验会话真实存在（未知/畸形 id 返回 404 `SESSION_NOT_FOUND`）；不存在多用户租户隔离。
7. **隔离 demo 的合成证据**：`m8Isolation` 命名空间内，卡片上 `scopeRef` 指向本场景代次的证据引用按模拟夹具视为已验证（仅隔离命名空间；生产模式必须经真实证据端口核验）；合成实验收据只在隔离命名空间可批准，生产命名空间要求 `authorized` 收据且审批人位于 `REPRISE_M8_REVIEWERS` 授权名单。

## 6. 设计决策记录（实施期冻结项）

- 存储根 `$AGENT_HOME/m8/<workspaceId>/`：`memory/<id>.md` + `index.sqlite`；`experience/{cards,manifests,receipts,events,experiments,policies,exposure,...}`；`scenario-bindings.json`。
- 场景代次：`ScenarioBindingStore` 绑定 `scenario.createdAt` 创建身份；更名/普通保存不换代；删除前先退役绑定，同名重建必得新代次。
- 错误：`RuntimeError(code, message, {reasonCode, nextAction, currentRevision, retryable})`；HTTP 400/401/403/404/409/503。
- 匹配器新增原因码 `lower_rank`（通过 Top-1 上限后的存活卡），已并入协议 `RECALL_EXCLUSION_REASONS`。
- 实验数据集文件字段 `datasetDigest`（与 `ExperimentSpec.datasetDigest` 一致）；内部解析结果字段 `digest`。
- 审批人 = 执行批准操作的管理员（`admin`）；待审版本本身在批准成功前不记录 `reviewerRef`，审批门禁按“当前操作人是否为已授权审批人”判定。
- 资源依赖：`rollbackEvalRelease` 成功后调用 `m8.onResourceChange` → 受影响卡片按场景代次持久化失效并标 `stale`；其他发布/外部变更路径以每次请求前的权威依赖复核排除（资源代次不符即 `dependency_changed`，不依赖事件到达）。
- 清除预览引用保存在服务进程内存中（绑定经验、目标摘要与过期时间，单次使用）；重启后需重新预览（409 `preview_invalid`/`preview_expired` + `preview_again`）。
