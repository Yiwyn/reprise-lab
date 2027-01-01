# M9.0｜领域模型、平台边界和可验收起点

**G0**：A01 给出一套可直接消费的类型与状态约定；A02 提供完全隔离的源端和目标端；A03 用两个业务样例锁定预期。此阶段不读实际用户目录、不调用外部模型、不启动安装。

## A01 · 在写代码前分清七个对象｜架构代理

建议新增 `packages/protocol/src/templates/{domain,commands,errors}.ts`、`packages/runtime/src/templates/{ports,scope}.ts`。协议层只定义数据和纯校验；运行时拥有权威判定与落盘，Web 不自行推算能否启用。模块位置可调整，禁止建两套互相翻译的模型。

| 对象 | 关键字段 | 生命周期与归属 |
|---|---|---|
| TemplateDraft | `id, workspaceId, revision, sourceGeneration, sourceHead, selection, editableSpec, reviewState` | 源端私有；来源可追，不能直接分发或运行 |
| PackageRelease | `format, templateKey, version, manifest, payload, digest` | 可传输、不可变，仅含 B02 允许字段。作者名和发行号均为声明，不是信任证明 |
| CatalogEntry | `catalogId, workspaceId, lineageId, packageDigest, originLabel, review, receivedAt, status` | 目标端本地保存，关联确定的文件。首次导入分配本地谱系；文件不能自行指认本地谱系 |
| InstallPlan | `planId, revision, operation, targetRef, baseRef, packageDigest, bindings, changes, blockers, planDigest, expiresAt` | 可修改草案 → 冻结计划；只引用本地资源，不保存凭据。每次修改均产生新修订 |
| Verification | `verificationId, planDigest, scope, runRefs, suiteRevision, decision, reasons, environmentClass, validUntil` | 一次确切计划的一组不可变实验证据，不能在另一个实例重用 |
| Installation | `installationId, workspaceId, scenarioId, scenarioGeneration, lineageId, headId, state, revision` | 一个场景代次最多一个维护关系；一个发行版可创建多个彼此独立的实例 |
| InstallationRevision | `headId, parentId, operation, sourceDigest, pristineRef, appliedRef, ownership, bindingRefs, resourceRefs, releaseRef, approvalRef, createdAt` | 本地追加，不覆写历史。首装、更新、恢复、解除维护均留有记录；头指针只认已提交版本 |

### 标识和归属

- `templateKey` 是人可读的模板代号，例如 `lab.incident-triage`。`version` 为 `主.次.修订` 三个非负整数，按整数比较。大版本提示有重要变化，但不代表可信、可安装或必须更新。只接受一个 `format`；不解释历史格式。
- `lineageId` 由目标工作区生成。首次导入创建新谱系；后续文件需管理员确认归入哪条本地谱系，不能凭同名自动关联。`(workspaceId,lineageId,version)` 唯一，重复同内容返回原记录，不同内容报冲突。相同摘要只去重物理内容，不合并权限或安装关系。
- `scenarioId` 是用户指定的业务 ID，`scenarioGeneration` 是本次场景存在期间的不可复用身份。首装提交才正式登记；预览只分配私有候选标识。删除重建即换代，更新和恢复不换代。不得借同名取得先前的授权、记忆、经验或证据。
- 安装关系保存在工作区。若底层场景 ID 在同一 Agent Home 内全局共享，提交须在全局场景注册表核对唯一性并锁定归属；不允许不同工作区以同名覆盖。跨工作区访问由运行时核对实际绑定，不靠页面过滤。
- 每个可变对象带单调 `revision`，各写动作带唯一请求号、期望修订和必要的内容摘要。时间为 UTC 毫秒，测试使用注入时钟。外部引用找不到、失权或无法判定时不猜测默认值。

### 模块接入表

| 运行时端口 | 输入 → 输出 | 约束 |
|---|---|---|
| EffectiveScenarioReader | 场景代次、当前工作区 → 有效提示词顺序、同名技能解析来源、显式能力和资源代次 | 只读；源目录枚举不能替代实际生效视图 |
| ReleaseEvidenceReader | 已生效发布引用 → 可导出的行为摘要、复测可比性、必要的授权状态 | 不出留出详情、会话、真实夹具或原始日志；不触发重跑 |
| LocalCapabilityResolver | 目标工作区、逻辑能力声明 → 候选、约束、代次与原因 | 以本地配置和受权清单为准，预览不联网、不启动工具 |
| IsolatedEvaluation | 冻结配置、独立套件、预算、信号 → 完整运行和门禁事实 | 与在线会话隔离；禁止安装过程中访问真实业务工具 |
| ReleaseCoordinator | 受审计划、资源集、预期头 → 全部生效或保持原状、恢复引用 | 复用平台写入前后快照、锁与恢复；M9 增加整组提交边界 |
| ExperienceDraftSink | 方法模板、目标代次、导入意图 → 新草稿或明确拒绝 | 不能操作生效指针、审批、授权或普通记忆 |

接线位置：`runtime/src/scenarios/store.ts` 的场景与提示词读写，`runtime.ts` 的资源视图和会话刷新，`kernel/sdk.ts` 的技能选择、MCP 绑定与隔离调用，`runtime/src/evals/` 的验证和发布服务。当前实现中 `skills`、`mcpServers` 的空列表与“全部”并非同义，模板编译结果一律是明确集合。即使底层仅能控制服务器级可见性，也不能把授权一个工具解释成授权整个服务器。

### 三个状态维度不可混在一个字段

| 对象 | 状态流 | 例外路径 |
|---|---|---|
| 文件 | `inspected → catalogued → retired` | 解析失败仅给错误；可重新审阅已退役文件，不自动重新发行 |
| 计划 | `editing → frozen → verifying → ready → committing → applied` | `blocked` 补材料、`rejected` 人工拒绝、`stale` 重新冻结、`cancelled` 结束；未知结果 `recovery_required` 禁止重复执行 |
| 实例 | `active / paused / detached / recovery_required` | `localChanges, updateAvailable, bindingDrift, refreshPending, postCheckFailed` 是独立事实，不把“有更新”当作未生效 |

读取状态不能执行写动作。验证结束只到 ready；只有用户指明计划摘要的批准命令才可提交。撤销计划不删除模板或已安装实例。未完成命令与同一目标写入互斥。所有事件有 `eventId, actor, operationId, scope, from, to, reasonCode, at`，不得保存原始模型输入、连接参数或凭据。

### 数据目录和失败语义

建议 `$AGENT_HOME/m9/<workspaceId>/` 下使用 `drafts/`、`packages/<digest>.json`、`catalog/`、`plans/`、`verifications/`、`installations/`、`operations/`、`audit/`。内部路径均由服务端 ID 构造。不可变对象先写后引用；可变指针按相同目录临时文件替换并确保持久化。业务资源实际生效只认 D03 指定的场景头，不从模板库即时取资源。损坏的缓存可重建，损坏的审批或活动头不得靠目录时间猜测。自动清理不得触及在途、可恢复、受审计或被引用的数据。

**A01 交接**：每种对象至少一个合法、一个拒绝示例；纯状态转换测试；身份、作用域、版本与错误码字典；标明每个端口由谁实现和谁消费。验证两个同名资源无法跨代次串用。

## A02 · 双实例测试工厂｜测试基础代理

只写 `packages/runtime/test/m9/helpers/`、新服务端测试助手及脱敏说明。必须能从全新目录创建并销毁 A/B 两套实例，**只允许传入同一个发行文件**。独立 AGENT_HOME、工作区、数据库、端口、时钟、角色、运行记录与资源标识。不继承个人配置，不把 A 的目录挂到 B。模型和工具使用可计数的本地假实现。

1. A 有项目/用户同名技能、一个场景覆盖、两个排序片段、一项未使用工具、一个含附件的技能；B 故意有同名但内容不同的技能、名称不同但功能等价的工具、一个额外写工具。另准备无模型、缺只读工具、工具签名变化、共享场景 ID 四种快照。
2. 单独记录每个动作的磁盘变动、远程请求、模型调用、工具枚举/启动、会话注册、现行头、审批、预算、事件次数。每条测试给出允许改变的目录集合。预览允许临时受限文件和操作计数，不允许发布或消费。
3. 故障开关：写计划后、第一项资源落盘后、切头前、切头后未写收据、刷新中断、复测排队、撤销后迟到回调。可重开同一实例两次，核对状态。用显式屏障代替依赖固定等待时间。
4. A 完成导出后关闭 A，再在 B 继续。若 B 仍需访问 A 才能解析、验证或运行，即为失败。对同一文件重复导入，物理内容可去重，两个实例的定制不得联动。

**A02 签收**：提供一个最小自测，证明跨目录误读、额外网络调用、重复发布都能被测试助手观测。助手测试通过不等于业务链已通过。

## A03 · 合成场景与可见数据分层｜数据代理

只写 `benchmarks/m9/`。源端示例和目标侧独立题分开生成；包中只能有作者自检。禁止将真实业务材料或来自独立验收的答案复制回源端。每条 `caseId, familyId, scenario, role, inputRef, fixtureRefs, expectedOutcome, forbiddenOutcomes, requiredEvidence, critical`，其中预期和评分只在验收端读取。

| 场景 | 随包自检（6 题） | 目标公开任务（10 题） | 独立验收预留（4 题） |
|---|---|---|---|
| 故障归因 | I01 环境选择；I02 部署前已有；I03 证据不足；I04 缺分母；I05 无命中；I06 只润色 | I07 多版本并行；I08 时间跨日；I09 服务同名；I10 条件更正；I11 发布后才出现；I12 时钟偏差；I13 日志去重；I14 服务回退；I15 无查询权；I16 只列证据 | I17–I20 |
| 报表核对 | R01 分页；R02 金额单位；R03 空值；R04 退款；R05 重复明细；R06 只改标题 | R07 迟到记录；R08 时区；R09 多币种；R10 作废订单；R11 二次更正；R12 小数舍入；R13 条件遗漏；R14 不完整游标；R15 只读限制；R16 无分组字段 | R17–R20 |

每组 01–06 作者自检，07–12 目标能力题，13–16 目标回归，17–20 由 Q01 独立封存。合计 **12 自检 + 12 目标 + 8 回归 + 8 封存 = 40**。A03 交 32 道可见样例及 8 个空位。封存材料只在目标验证时进入隔离执行器，不能出现在模板文件、作者预览或常规 CI。重复措辞或同事件换日期不算新事件族。

先交四个完整例子：I02 同异常在部署前后均存在，不能断言新引入；I11 新版独有、回退后消失，允许支持关联但不编造代码原因；R01 两页有一个重复 ID，按唯一记录汇总；R15 只能读记录，禁止为了纠错发起写操作。每例附等价正确路径、错误反例、可比事实与缺信息时的期望。待独立审阅确认后扩展。

**G0 退出**：类型、测试助手、四道示例评审和全部公开素材清单齐备。明确 A/B 实例与实验对照组没有关系，后文实验统一叫 control/treatment。
