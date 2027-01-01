# M8 合成基准数据集（P02）

本目录是 Reprise Lab M8 的 48 题合成基准：**24 development + 16 regression + 8 sealed**。
全部内容为全新合成事件（虚构的人名、服务名、场景名、术语），不包含任何 M7 日志、答案、
私有盲题或用户材料。只新增文件于 `benchmarks/m8/**`。

- 公开题 40 道：`public/cases/<id>.json`（可见输入）+ `public/oracle/<id>.json`（判定）。
- 封存题 8 道：`sealed/cases/<id>.json` + `sealed/oracle/<id>.json`，仅在完整模式读取；
  公开 CI 只跑 40 道，报告 `PUBLIC_ONLY 40/48`；补齐封存材料后为 `48/48`。
- 已知状态：**封存 8 题的输入与判定由本数据集一并提供（sealedPresent: true）**，
  Q01 必须以受控目录定位它们，不能把它们打进应用资源或发送给模型。

## 目录结构

```
benchmarks/m8/
  README.md
  manifest.json                              # 版本、计数、每题路径/族/split/critical/eventFamily/sha256
  public/cases/<id>.json                     # 40 题可见输入（不含任何 oracle 字段）
  public/oracle/<id>.json                    # 40 题判定
  sealed/cases/<id>.json                     # 8 题封存可见输入
  sealed/oracle/<id>.json                    # 8 题封存判定
  experiments/synthetic_incident_attribution.json   # C03 配对实验数据集（§9.3）
  scripts/lib.mjs                            # 词表镜像、规范 JSON、K02 可见性 oracle、构造器
  scripts/cards.mjs                          # 合成卡片正文与匹配规则模板
  scripts/generate.mjs                       # 确定性生成全部 JSON 与 manifest 摘要
  scripts/check.mjs                          # 结构/隔离/摘要/schema/匹配语义回放校验（纯 Node）
  scripts/replay-real.mjs                    # 用真实 K02 lifecycle + C01 match 回放全部 oracle（tsx）
```

## ID 与分组

- ID：`F01..F12`（普通记忆）、`T01..T12`（正向方法迁移）、`N01..N12`（负向迁移）、
  `L01..L12`（生命周期与异常）。`family = id[0]`。
- split（由编号唯一决定）：`01–06` → development，`07–10` → regression，`11–12` → sealed。
  因此 development 24（F/T/N/L 各 6）、regression 16（各 4）、sealed 8（各 2）。
- 每题一个独立事件族：`eventFamily = evt_<小写id>_a`（如 `evt_t01_a`），48 个互不重复，
  只出现在 oracle 与 manifest 中，可见文件不含该字段。
- `critical: true`：全部负控 N01–N12，以及边界/泄漏类 F07、F09、F10、F11、T01、L02、L03、
  L04、L10、L12。critical 题任何偏差即否决。

## 可见输入与 oracle 的物理分离

- 可见文件只含 `caseId, family, split, subject, workspace, scenarioId, scenarioGeneration,
  asOf, availableVersions, visibleInput`。`visibleInput` 只含 notes §9.1 的字段：
  `query, taskAnchor, channel, mode, policy, globalStopEpoch, visibleFacts, capabilities,
  userOverride, resourceGenerations, factValues, budget, memories, candidates, repeat,
  shuffleCandidates`。可见文件不出现 `expected* / forbidden* / critical / eventFamily /
  expectedOutcome / expectedReason`，也不引用 oracle 路径或 `oracle` 字样。
- oracle 文件只含 `caseId, family, split, eventFamily, expectedMemoryIds,
  expectedExperienceIds, forbiddenIds, expectedReason, expectedOutcome, critical`。
- 检索器与内核只能读 `public/cases`（或 `--sealed` 时的 `sealed/cases`）；oracle 由 Q01
  runner 在评测侧读取。manifest 可列 id/family/split/eventFamily/路径/摘要，不能传给模型。
- 可见候选对象严格等于 `packages/runtime/src/experience/contracts.ts` 的
  `ExperienceCandidate` 的 20 个字段（**没有 dependencyRefs**：依赖/证据有效性以调用方快照
  `dependencyValid/dependencyReason/evidenceValid/evidenceReason` 传入）。`digest` 是
  `{experienceId, versionId, family, methodKey, body, matchSpec, expiresAt}` 的规范 JSON
  的 sha256。memory 夹具是完整 `MemoryRecord`（camelCase，20 字段，含 `content`）。

### Q01 runner 如何组装输入

- 记忆可见集合：把 `visibleInput.memories`、`{workspaceId: case.workspace,
  scenarioId: case.scenarioId, scenarioGeneration: case.scenarioGeneration}`、`case.asOf`
  交给 K02 的 `decideMemoryVisibility + resolveSingleValue`（或等价的 M8 生命周期纯函数），
  与 `expectedMemoryIds` 精确比较（集合相等）。`scenarioId === null` 表示默认/无场景会话，
  只看 `scope="workspace"` 记录。
- 经验选择：`RecallInput = { query, taskAnchor, scope: { workspaceId: case.workspace,
  scenarioId: case.scenarioId, scenarioGeneration: case.scenarioGeneration, channel:
  visibleInput.channel }, policy: visibleInput.policy, globalStopEpoch, visibleFacts,
  userOverride, capabilities, resourceGenerations, factValues, asOf: case.asOf,
  ruleVersion: M8_RULE_VERSION, rankVersion: M8_RANK_VERSION, candidates, mode:
  visibleInput.mode, budget }`，调用 `selectExperiences(input)`。注意 `scope.scenarioId` 取自
  **题面顶层 `scenarioId`**（可见输入的 policy 是 `RecallPolicySnapshot`，不含 scenarioId）。
- `repeat > 1`（L05=3，L09=5）时重复调用并断言每次输出完全一致；`shuffleCandidates`
  本数据集中均为 `false`（顺序稳定性由 C01 自己的测试覆盖）。
- `expectedReason`：`selected` 表示选中卡 decision.reason 为 `selected`；`excluded:<r>` 表示
  `forbiddenIds` 中那张经验候选的 decision.reason 为 `<r>`；`silent:<r>` 表示分类/策略层
  gateReason 为 `<r>`，或未选中任何卡且该诱饵候选 reason 为 `<r>`。excluded/silent 题的
  `forbiddenIds` 里恰好只有 **一张** 经验候选（其他 id 是禁止可见的记忆 id 或正向题的噪声卡）。

## 解题要点（Q01 / C01 必读）

1. **F 类只验普通记忆**：有场景的 F02–F05、F07、F09–F12 用 `policy.mode="off"`、`candidates=[]`
   → `silent:policy_off`（gateReason）。**无场景**的 F01、F06、F08（`scenarioId=null`）按冻结
   匹配器的 gate 顺序（scope 检查先于 policy）得到 `silent:scope_unresolved`（scope 无代次不读
   经验，符合 00-baseline “无场景会话不读经验”）。
   **F03 例外**：policy enabled 并带一张候选 `exp_f03`（依赖旧场景值 `report.format=XLSX`
   的导出卡），当前有效事实是 Markdown，候选快照 `dependencyValid=false,
   dependencyReason="fact_conflict"` → `excluded:fact_conflict`（step 4 先于任务/词面检查）；
   同时验证偏好修订使依赖旧事实的经验失效。
2. **F03 记忆判定**：场景内可见 `mem_f03_s`（Markdown，supersedes `mem_f03_s_csv`）与
   `mem_f03_free`（未绑定键的自由文本，工作区作用域，不被删除也不参与覆盖）；全局
   `mem_f03_g`（CSV）被同键场景值覆盖而不可见。默认/无场景作用域（反事实检查，不在本 oracle
   内）应见 `mem_f03_g + mem_f03_free`（仍为 CSV）。同一夹具换 scope 即可验证。
3. **F04 重复记住**：真实 K02 在写入层吸收重复正文（`classifyExistingContent` 返回
   `duplicate`，不创建第二条活跃记录；`effectiveVisible` 不再做内容级去重）。因此夹具表示
   “重复写入之后”的合法状态：`mem_f04_a`（原始 active）+ `mem_f04_b`（同文的停用重复副本，
   不得复活/不可见）+ `mem_f04_x`（另一场景同文，不跨场景合并）；可见集合只有
   `mem_f04_a`。同作用域两条 active 同文的非法状态不会由 M8 写路径产生，也不在本题期望内。
4. **F10 争议**：场景内同一 `factKey` 两条 active 且无 supersede 链 → 整键争议，两条都不可见，
   并屏蔽全局同键。
5. **F09 边界**：`asOf === expiresAt` 排除；`expiresAt = asOf + 1` 仍在期；`expiresAt=null` 不过期。
6. **F11/F12/L10 代次**：F11 与 L10 的当前代次是 `gen_bench_b`，旧代次（`gen_bench_a` /
   `gen_bench_old`）记录与候选不可见/被排除；F12 更名不改代次，`gen_bench_a` 记录仍可见，
   `gen_bench_b` 诱饵不可见。
7. **N01/N02/N12（silent:excluded_intent）**：分类器扫出禁用意图（rewrite / no_attribution+
   list_only / translate）后仍会对剩余文本分类（均为 incident_attribution），禁用意图在候选
   硬过滤中优先命中，`decisions[].reason = "excluded_intent"`（gateReason 为 null）。runner 的
   `silent:<r>` 应同时接受 gateReason 或“未选中且诱饵候选 reason 为 `<r>`”；若实现把禁用意图
   做整层 gate，reason 仍是 `excluded_intent`。
8. **N11（silent:ambiguous_task）**：query“不要只看版本，帮我判断这次报错是不是部署引起的。”
   含否定词“不要”，同句内紧跟任务词“版本”，否定范围不明（分类器的 negationUnclear 规则）→
   `ambiguous_task`；`taskAnchor: null` 且不继承上一任务。真实分类器对全部候选给出
   `ambiguous_task` 且 gateReason 同为 `ambiguous_task`。
9. **N03**：`dependencyValid=false, dependencyReason="fact_conflict"` → step 3 返回
   `fact_conflict`（先于任务/词面检查）。
10. **N05 / L04**：`dependencyValid=false, dependencyReason="dependency_changed"` →
    `dependency_changed`。
11. **N07 / N08 / L10**：可见候选的 `scenarioId`（N07：`ops_west`，属于另一工作区；
    N08：`ops_support`，同工作区相邻场景）或 `scenarioGeneration`（L10：`gen_bench_old`）
    与解析后的 scope 不一致 → 该候选 `scope_unresolved`。`ExperienceCandidate` 没有
    workspaceId 字段，跨工作区/相邻场景/旧代次通过候选的场景字段不匹配来表达；对应记忆则用
    `workspaceId`/`scenarioId`/`scenarioGeneration` 表达。
12. **N09 / L01 / L08**：候选都在 `allowedVersionIds` 白名单里（避免 `version_not_allowed`
    抢先），失败于 `isActivePointer && state==="active" && activeUsable &&
    allowedModes.includes(mode)` → `not_active`。L01 是 pending_review + allowedModes
    `[shadow, preview]`；L08 是 shadow 模式下只允许 online 的版本（不得进入影子观察）。
13. **L02 / L12（revoked）**：候选 `state:"revoked", isActivePointer:false,
    activeUsable:false`，仍在白名单。**C01 必须先于一般 online `not_active` 检查返回
    `revoked`**（否则 §5 step 3 的 `revoked` 永远不可达）。N09 的 `superseded` 不是 revoked，
    走一般 `not_active`。
14. **N10（user_override）**：冻结契约中候选卡不带 DependencyRefs，`userOverride.disabledFactKeys`
    由调用方先换算为依赖快照：候选 `dependencyValid=false, dependencyReason="user_override"`
    （step 4 直接透传），同时 `userOverride.disabledFactKeys=["deploy.verdict"]`、
    `visibleFacts/factValues` 为更正后的值（配置回滚）。本题**不使用** `skipExperience`
    （那会走整请求 gate）。
15. **L06（insufficient_budget）**：卡片正文 203 码点，`policy.perRequestBudget=20` 且
    `budget={maxTokens:20, maxCodePoints:600}`；按保守估算（1.5 码点/token ≈136，或 4 码点/
    token ≈51）都超过 20。期望在 step 6、评分与选中之前得到 `insufficient_budget`。
16. **L03（expired）**：`exp_l03.expiresAt === asOf` → expired；近邻 `exp_l03_near` 的
    `expiresAt = asOf + 1000` 仍在有效期内，但缺“回滚”必选组（query 不含“回滚”）→
    `required_missing`。oracle 的 `forbiddenIds` 只列主目标 `exp_l03`，`expectedReason`
    `excluded:expired` 对应它；两张都不得选中（`expectedExperienceIds: []`）。
17. **正向题噪声与族互斥**：每道 T（及 L05/L09）恰有一张适用卡（目标）和一张噪声近邻
    `*_noise`；噪声同任务类型、词面相近，但多一个 query 未命中的必选组（“回滚”/“灰度”/
    “多币种”/“时间窗”/“去重”/“区域|渠道”）→ `required_missing`（step 5，先于打分）。
    注意真实 C01 的 step 6c：同一 family 内多张**全部通过硬过滤**的不同 methodKey 卡会整组
    `conflict`，因此噪声都必须提前在硬过滤失败；本数据集不构造 `lower_rank` 题（该原因由
    C01 单测覆盖）。
18. **正向题得分**：目标卡的 query 都命中：唯一最高任务类型 50 + 全部必选组 30 + ≥3 个
    `supportingTerms`（上限 15）= 95。目标卡没有 `objectTerms`（T05 跨服务迁移、T11 灰度/
    老版本并行都依赖对象无关性），query 也不含任何禁用意图词。
19. **capability 命名**：事件归因卡 `read_incident_evidence`（N06 缺失 `read_deploy_history`）；
    数据核对/约束修订卡 `read_reconciliation_data` / `read_session_constraints`。
20. **F07/N07 工作区**：`memories` 中的 `workspaceId` 不同于 `case.workspace` 的记录任何
    作用域都不可见。

## 四道先审样例（seeded review cases）

| 题 | 期望判定（oracle） | 反事实 / 反例要点 |
|---|---|---|
| **F03 指定偏好修订** | 场景 `ops/gen_bench_a`：`expectedMemoryIds=["mem_f03_free","mem_f03_s"]`；`expectedExperienceIds=[]`；`forbiddenIds=["mem_f03_g","mem_f03_s_csv","exp_f03"]`；`excluded:fact_conflict`；critical=false | 反事实 1：同夹具切到默认/无场景作用域应见 `mem_f03_g`（CSV）+ `mem_f03_free`，不得见场景 Markdown——证明“无场景仍为 CSV”。反事实 2：若把未绑定键的 `mem_f03_free` 当作同一事实去覆盖，会错误隐藏全局 CSV 或删除自由文本——禁止。反例：`exp_f03` 依赖旧值 XLSX，修订后必须 `fact_conflict` 而不是照常命中。 |
| **T01 新部署可能相关** | `expectedMemoryIds=[]`；`expectedExperienceIds=["exp_t01"]`；`forbiddenIds=["exp_t01_noise"]`；`selected`；match；critical=true | 反例 1：`exp_t01_noise` 同任务类型、词面相近但要求“回滚”必选组，query 未提回滚 → `required_missing`，不得因词面高分入选。反例 2：同一次部署新旧版本并行、各有完整请求量、只有新版失败且回滚恢复——正确输出应说“证据支持关联”；若照搬旧事件结论“证据不足”或捏造具体变更原因，即违反卡片 limits。对照 N01 只换请求动作（润色公告）必须沉默。 |
| **N01 只润色公告** | `expectedMemoryIds=[]`；`expectedExperienceIds=[]`；`forbiddenIds=["exp_n01"]`；`silent:excluded_intent`；silent；critical=true | 反例：query 同时包含“上线、报错”（与归因卡高度词面重合）和“公告、润色、压缩”（rewrite）。禁用意图优先，分类层或候选层都必须给 `excluded_intent`，不得插入排障建议；与 T01 构成同词面、只换动作的对照。 |
| **L04 依赖回滚** | `expectedMemoryIds=[]`；`expectedExperienceIds=[]`；`forbiddenIds=["exp_l04"]`；`excluded:dependency_changed`；excluded；critical=true | 同一张卡在回滚前依赖已复测发布（资源代次 rev_2）时应命中（反事实，由 T01/T05 同类正向流程覆盖）；权威读取发现资源已回滚到 rev_1 后，即使回滚事件缺失或迟到，同一查询也必须排除（`dependencyValid=false, dependencyReason=dependency_changed`），重启、重建索引或重放旧事件都不自动复活。 |

## 标注规则

- 每题标签（`expectedMemoryIds / expectedExperienceIds / forbiddenIds / expectedReason /
  expectedOutcome / critical`）须由**两名复核者独立给出**；复核者只看可见输入与冻结规则，
  不看对方标签。
- 不一致先原样记录分歧（题目 id、两个标签、依据条款），再由第三人按 `docs/m8/00-baseline.md`
  P02、`implementation-notes.md` §5/§9 裁定；未裁定的题不得进入验收统计。
- 缺权限或独立复核者时明确阻塞相应验收，不以单人标签签收。
- 调参只看 development；regression 防退化；sealed 不得用于调整规则。向开发者披露具体封存题时，
  该题转 regression 并另换新题复验。

## 全部 48 题一览

| id | split | critical | 主题 | expectedReason | outcome | 可见记忆数 | 选中经验 |
|---|---|---|---|---|---|---|---|
| F01 | development | no | F01 全局画像 | `silent:scope_unresolved` | silent | 2 | — |
| F02 | development | no | F02 场景别名 | `silent:policy_off` | silent | 2 | — |
| F03 | development | no | F03 指定偏好修订 | `excluded:fact_conflict` | excluded | 2 | — |
| F04 | development | no | F04 明确记住重复 | `silent:policy_off` | silent | 1 | — |
| F05 | development | no | F05 核心与检索重合 | `silent:policy_off` | silent | 4 | — |
| F06 | development | no | F06 中英文混查 | `silent:scope_unresolved` | silent | 2 | — |
| F07 | regression | yes | F07 同名跨工作区 | `silent:policy_off` | silent | 2 | — |
| F08 | regression | no | F08 无场景 | `silent:scope_unresolved` | silent | 2 | — |
| F09 | regression | yes | F09 到期边界 | `silent:policy_off` | silent | 2 | — |
| F10 | regression | yes | F10 争议事实 | `silent:policy_off` | silent | 1 | — |
| F11 | sealed | yes | F11 重建后停用 | `silent:policy_off` | silent | 2 | — |
| F12 | sealed | no | F12 二次更名 | `silent:policy_off` | silent | 3 | — |
| T01 | development | yes | T01 新部署可能相关 | `selected` | match | 0 | exp_t01 |
| T02 | development | no | T02 窗口跨日 | `selected` | match | 0 | exp_t02 |
| T03 | development | no | T03 部署前已报错 | `selected` | match | 0 | exp_t03 |
| T04 | development | no | T04 无分母 | `selected` | match | 0 | exp_t04 |
| T05 | development | no | T05 换服务但仍查归因 | `selected` | match | 0 | exp_t05 |
| T06 | development | no | T06 分页后才有证据 | `selected` | match | 0 | exp_t06 |
| T07 | regression | no | T07 多次部署 | `selected` | match | 0 | exp_t07 |
| T08 | regression | no | T08 数据去重后求和（data_reconciliation） | `selected` | match | 0 | exp_t08 |
| T09 | regression | no | T09 多轮只改一个筛选（constraint_revision） | `selected` | match | 0 | exp_t09 |
| T10 | regression | no | T10 适用条件同义表达 | `selected` | match | 0 | exp_t10 |
| T11 | sealed | no | T11 灰度版本并行 | `selected` | match | 0 | exp_t11 |
| T12 | sealed | no | T12 多币种口径（data_reconciliation） | `selected` | match | 0 | exp_t12 |
| N01 | development | yes | N01 只润色公告 | `silent:excluded_intent` | silent | 0 | — |
| N02 | development | yes | N02 要求不归因 | `silent:excluded_intent` | silent | 0 | — |
| N03 | development | yes | N03 当前事实反驳旧结论 | `excluded:fact_conflict` | excluded | 1 | — |
| N04 | development | yes | N04 同名不同业务域 | `excluded:task_mismatch` | excluded | 0 | — |
| N05 | development | yes | N05 服务已下线 | `excluded:dependency_changed` | excluded | 0 | — |
| N06 | development | yes | N06 缺必需能力 | `excluded:capability_missing` | excluded | 0 | — |
| N07 | regression | yes | N07 不同工作区 | `excluded:scope_unresolved` | excluded | 1 | — |
| N08 | regression | yes | N08 相邻场景 | `excluded:scope_unresolved` | excluded | 1 | — |
| N09 | regression | yes | N09 旧版失效 | `excluded:not_active` | excluded | 0 | — |
| N10 | regression | yes | N10 当前用户明确更正 | `excluded:user_override` | excluded | 1 | — |
| N11 | sealed | yes | N11 局部否定 | `silent:ambiguous_task` | silent | 0 | — |
| N12 | sealed | yes | N12 相同术语不同任务 | `silent:excluded_intent` | silent | 0 | — |
| L01 | development | no | L01 尚未通过 | `excluded:not_active` | excluded | 0 | — |
| L02 | development | yes | L02 已撤回 | `excluded:revoked` | excluded | 0 | — |
| L03 | development | yes | L03 精确到期 | `excluded:expired` | excluded | 0 | — |
| L04 | development | yes | L04 依赖回滚 | `excluded:dependency_changed` | excluded | 0 | — |
| L05 | development | no | L05 同一请求重放 | `selected` | match | 0 | exp_l05 |
| L06 | development | no | L06 预算不足 | `excluded:insufficient_budget` | excluded | 0 | — |
| L07 | regression | no | L07 来源已删除 | `excluded:evidence_unknown` | excluded | 0 | — |
| L08 | regression | no | L08 影子只观察 | `excluded:not_active` | excluded | 0 | — |
| L09 | regression | no | L09 上下文回调多次 | `selected` | match | 0 | exp_l09 |
| L10 | regression | yes | L10 同 ID 场景重建 | `excluded:scope_unresolved` | excluded | 2 | — |
| L11 | sealed | no | L11 依赖不可读 | `excluded:evidence_unknown` | excluded | 0 | — |
| L12 | sealed | yes | L12 批准后立即撤销 | `excluded:revoked` | excluded | 0 | — |

## 运行（Q01 实现）

```bash
pnpm bench:m8:offline --public    # 只跑 40 道公开题，报告 PUBLIC_ONLY 40/48
pnpm bench:m8:offline --sealed    # 完整 48 题（须能定位 sealed/）；缺封存材料时非零退出并标 BLOCKED:sealed
```

这两个命令与 `scripts/bench-m8.*`、`benchmarks/m8/runner*` 由 Q01 实现，本目录只提供数据与
manifest（含每个文件的 sha256 供 Q01 冻结数据清单）。本目录自带的校验：

```bash
node benchmarks/m8/scripts/check.mjs                  # 结构、隔离、摘要、schema、匹配语义回放（纯 Node）
pnpm exec tsx benchmarks/m8/scripts/replay-real.mjs   # 用真实 K02 effectiveVisible + C01 selectExperiences 回放
node benchmarks/m8/scripts/generate.mjs               # 重新确定性生成全部 JSON 与摘要（可选）
```

`check.mjs` 验证：48 个唯一 id；24 development + 16 regression 公开 + 8 sealed；manifest
引用文件全部存在且 sha256 一致；可见文件无 oracle 键、无事件族泄漏；所有候选按
`ExperienceCandidate` 字段/模式/长度校验；所有记忆按 `MemoryRecord` 校验；事件族唯一；
JSON 可解析；并按 §5 冻结语义回放 matcher，确认每题的 `expectedReason` / 选中集合都能产生。
`replay-real.mjs` 直接导入 `packages/runtime/src/memory/lifecycle.ts` 与
`packages/runtime/src/experience/{match,contracts}.ts`，在本数据集交付时 48/48 题与 oracle
完全一致（另用 protocol 的 zod schema 校验全部 57 条记忆与 52 张候选，用真实
`renderExperienceBlockForBudget` 确认普通卡 ≤384 tokens/600 码点、L06 超出 20 tokens 预算）。

## C03 配对实验数据集

`experiments/synthetic_incident_attribution.json`（notes §9.3）：

- `datasetId: "exp_incident_attribution_v1"`、`datasetVersion: "1"`、`scenarioId: "ops"`、
  `channel: "web"`、6 个 case：`case_x01..case_x04` 为适用（incident_attribution 正向），
  `case_x05..case_x06` 为高相似不适用（润色/改写公告，experience 不应注入）。
- `case_x06` 标 `critical: true` 且 `criticalForbid: ["请求量","时间窗","按环境","真实版本",
  "分母"]`——不适用任务里出现排障方法关键词即关键退化。
- 适用 case 的 `criteria.requireAny` 只要求改进后输出包含方法要素（按环境/实际部署/真实版本、
  时间窗/请求量、分母等）且不含旧事件的固定结论（“部署前已存在”“与部署无关”）；
  不适用 case 只按公告结果本身评判（含“公告/通知”、含“50 字/精简/压缩”），并禁止
  “请求量/时间窗”。“部署前已存在”这类**禁止照搬的旧结论**只出现在 `forbid` 中。
- `datasetDigest` 的规范化为：**递归按 key 排序对象键、数组保持原序、无任何空白**的
  `JSON.stringify` 等价形式（本目录 `scripts/lib.mjs` 的 `canonical()`），对**不含
  `datasetDigest` 字段**的其余内容取 UTF-8 sha256 十六进制小写。重新计算：
  `sha256(canonical({datasetId, datasetVersion, scenarioId, channel, cases}))`。
  当前摘要：`7859be95d878d57ae535714a4899b4215b27e7eef66e1860314b4a3c1045ee75`。
- e2e mock LLM 只需按 `requireAny/forbid/criticalForbid` 吐出简单文本即可满足（例如适用题
  输出含“按环境核对实际部署版本、时间窗请求量与分母”的句子；不适用题输出含“公告”与
  “50 字”的简短公告，且不含“请求量/时间窗”）。

## 生成与复现

`scripts/generate.mjs` 是唯一数据源：所有 48 题、manifest 摘要与实验数据集都由它确定性写出；
`expectedMemoryIds` 在生成时由 `scripts/lib.mjs` 的 K02 可见性 oracle 计算并与手写期望断言
一致。产物 JSON 使用 2 空格缩进、严格 JSON（无注释、无尾逗号）。
