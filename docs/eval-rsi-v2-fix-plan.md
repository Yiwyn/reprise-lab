# 评测 RSI v2 修复方案与验收清单

**状态：已实施（2026-12-30）** · 审查范围 `44ed44f..beec93b`（10 个提交，55 个文件）

本文覆盖评测与自进化、场景技能、Web 交互和 OpenAI 兼容接口。**建议先保护审批证据和已保存的数据，再修复操作流程与展示。** 首要验收用例是：同一循环连续晋升两次，每次都能说明“和哪次基线比、用了哪些任务和技能、为什么允许上线”，且第一次上线前的记录仍能查到。

**范围：只支持修复后的当前协议和存储格式。** 不适配旧客户端，不做旧数据迁移、字段推断或双格式读写。当前版本产生的评测历史、审批证据和中断检查点仍须保留。本文不要求删除任何现有数据。

- **原审查 31 项，本次实施 30 项。** R14（旧提案缺少 `target`）仅涉及旧格式，排除在修复与验收之外。新建提案继续[显式指定目标](../packages/protocol/src/index.ts#L1045)。其余编号沿用原报告，方便对照。
- 实施范围：`important` 21 项、`pre_existing` 1 项（X01）、`nit` 8 项。X01 在全新环境累积足够多运行后也会触发，因此保留。
- 代码链接指向 `beec93b` 时的行号。下文的字段、错误处理和测试是**建议方案**，不是已上线行为。当前基线见[验证与放行](#验证与放行)。
- 设计依据：[ADR-022 显式改进循环](adr-022-eval-rsi-v2.md)、[评测与自进化优化方案](evals-autonomous-improvement-plan.md)、[系统设计 §6.10.1](design.md#L597)、[变更记录](eval-rsi-v2-change-report.md)。

## 实施顺序与责任边界

| 批次 | 主要改动 | 对应项 | 本批必须证明的结果 |
| --- | --- | --- | --- |
| A · 数据归属与保留 | Runtime / Store | [X08](#x08-禁止提案跨循环漂移) · [X03](#x03-保护已绑定的任务集) · [X13](#x13-只读循环禁止修改回放) · [X01](#x01-保护仍被引用的运行记录) | 不写错循环，不删除仍需审批、恢复或复测的证据 |
| B · 作业与生命周期 | Runtime / Kernel / Web | [R03](#r03-重分析失败时恢复真实状态) · [R04](#r04-重启后清理中断状态) · [R05](#r05-取消排队中的演化) · [R11](#r11-删除循环与在途作业互斥) · [R12](#r12-删除诊断后恢复演化) · [X04](#x04-回收中止监听器) | 取消、中断和重启后状态一致，不重复消费预算 |
| C · 技能与环境 | Kernel / Runtime / Web | [X02](#x02-统一同名技能的解析顺序) · [R09](#r09-让环境摘要反映实际执行的技能) · [R10](#r10-为分析提供可见技能清单) · [R15](#r15-按场景生成技能白名单) · [X09](#x09-按作用域更新技能卡片) | 管理、分析、评测和会话使用相同的有效技能 |
| D · 基线与晋升 | Protocol / Runtime / Web | [R01](#r01-晋升后的再次审批) · [R02](#r02-隔离普通与模拟回放基线) · [R07](#r07-已上线循环的下一步) | 两次晋升可闭环；切换回放模式不使另一组候选无故过期 |
| E · 任务与导入 | Protocol / Runtime / Web | [R06](#r06-检查项与校准样本一起修订) · [R13](#r13-修复唯一的占位任务) · [X05](#x05-整体覆盖会话导入范围) · [X16](#x16-让机械检查断言真正生效) | 坏题能修，未修复前不放行，来源范围准确 |
| F · 报告可信度 | Runtime / Web | [X14](#x14-限制历史基线选择) · [R08](#r08-统一候选增量的评分口径) · [X15](#x15-统一帕累托图的基线坐标) | 同一比较在列表、详情、图表和报告中数值一致 |
| G · 图片请求 | Server | [X06](#x06-拒绝请求前不保存图片) | 无效请求不留下附件或空会话 |
| H · 页面交互 | Web | [X07](#x07-只用本循环的作业控制基线按钮) · [X10](#x10-关闭详情后忽略迟到响应) · [X11](#x11-被取消的会话预览允许重试) · [X12](#x12-原样显示失败原因) | 跨循环、切换场景和重开弹窗不串状态 |

**建议拆分方式：** A、B 先落地，C 确定有效环境后再接 D，F 依赖 D 的比较规则。E 可独立开发，G 可单独先发，H 与 B 共用作业验收。多批次都会改 `center.ts`，按批次串行合并；每批先加能复现问题的测试，再改实现。

**贯穿各批的约束**

1. 平台页面的禁用按钮只是提示。通用 API、循环 API、异步入队和实际执行都必须经过同一套业务校验。沿用 [HTTP 错误映射](../packages/server/src/app.ts#L83)：输入不合法 `400 INVALID_COMMAND`，记录不存在 `404 NOT_FOUND`，当前状态不允许操作 `409 INVALID_STATE`。`/v1/*` 保持原 OpenAI 错误结构。
2. 对缺失、过期或不可比较的证据，显示具体原因并提供重评、重跑或查看历史的入口。**不能把缺失视为零分，不能用跳过校验来恢复审批。** 保留[逐任务无回归、阈值、目标提升](../packages/runtime/src/evals/gate.ts#L23)、机械检查、留出集隔离与人工审批。
3. `archived` / `abandoned` 只读，重开须走明确入口；`promotedProposalId` 表示发生过晋升，不能因为临时状态变成 `analyzing` 而忘记这一事实。诊断、任务集、提案、演化、运行和附件的生命周期不同，不能靠级联删除解决引用问题。

## A 数据归属与保留

### X08 禁止提案跨循环漂移

**复现与原因。** 循环 A 的提案改用循环 B 的任务集。即使两个循环属于同一场景，[修改](../packages/runtime/src/evals/center.ts#L1371)、[评测](../packages/runtime/src/evals/center.ts#L1410)会写入新 `suiteId`，而[异步作业](../packages/runtime/src/evals/center.ts#L4112)和[晋升事件](../packages/runtime/src/evals/center.ts#L3364)仍按旧 `cycleId` 归属。可能出现 B 的运行让 A 显示“已上线”。

**修复。** 默认不支持跨循环移动。提取归属校验，比较提案 `cycleId`、原任务集归属、目标任务集归属和场景。任一侧有循环时，必须是同一循环绑定的同一任务集；跨循环、从有归属改为无归属或反向操作均在写入或入队前返回 409。确需复制时，在目标循环创建新草稿，不继承评测或审批记录。两个独立任务集仍保留原有的合法修改路径。审批时再次核对归属，防止评测后发生错配。

**验收。** 用同场景的 A/B 两个循环分别调用 `PATCH /api/evals/proposals/:id`、`POST /api/evals/proposals/:id/evaluate` 传 B 的 `suiteId`。两者均拒绝，作业数、两个循环的 `proposalIds`、时间线和提案内容不变。原任务集内改正文仍回到 `draft`，旧门禁结果清空。

### X03 保护已绑定的任务集

**复现与原因。** [deleteSuite](../packages/runtime/src/evals/center.ts#L687) 删除文件后，循环仍保留 `suiteId`；[再次建任务集](../packages/runtime/src/evals/center.ts#L3485)会报“已绑定任务集”。这是 [ADR-022 取舍第 7 条](adr-022-eval-rsi-v2.md#L110)已记录的现状，不是漏掉一行归档检查就能解决。

**修复。** 建议调整删除契约：只要仍有循环绑定，`DELETE /api/evals/suites/:id` 一律返回 409，提示先保留历史或删除循环。复用 `cycleForSuite` 双向查找，不能仅判断 `suite.cycleId` 非空，也不能只调 `assertSuiteCycleActive`，后者仍允许删除活动循环的任务集。已删除循环留下的独立任务集按现有保留约定处理。文件缺失时明确报错，不按同名任务集自动重绑。

**验收。** 活动、已晋升、已归档、已放弃四种循环都拒绝删除；独立任务集可删除。把[现有测试里通过业务接口制造缺失](../packages/runtime/test/evals-cycle.test.ts#L566)改为两例：业务删除返回 409；通过测试用 Store 模拟任务集文件缺失，复测仍明确报错。同步更新 ADR，不删掉缺失记录的防御测试。

### X13 只读循环禁止修改回放

**复现与原因。** [confirmRecordedMcpReplay](../packages/runtime/src/evals/center.ts#L1230) 会保存夹具、改任务选择并递增任务集版本，但没有执行同级编辑入口的只读校验。

**修复。** 在 `requireSuite` 之后、生成夹具或写文件之前执行 `assertSuiteCycleActive(suiteId, "修改任务集")`。页面只读时隐藏或禁用确认按钮，保留查看已选调用的能力。

**验收。** 对归档和放弃循环调用 [replay-selection](../packages/server/src/app.ts#L1064) 均返回 409；`fixtures/` 文件数、`updatedAt`、选中 ID 和基线均不变。重开后可确认一次，任务版本递增，旧基线按规则失效。

### X01 保护仍被引用的运行记录

**复现与原因。** [saveRun / pruneRuns](../packages/runtime/src/evals/store.ts#L151) 每次保存都按开始时间裁剪，默认保留 200 条，同时删除轨迹文件。这是既有问题；增加循环、复测和检查点后，旧运行更常成为仍需引用的证据。

**修复。** 将保留集合定义为“最新 `maxRuns` 条 **并集** 仍被引用或正在执行的运行”。先按现有规则找超限候选，再排除下列 ID，最后同步删除无引用运行及其轨迹：

- 循环的 `baselineRunId`、`postPromotionRunId`，以及 D 批引入的工作基线；提案的 `baselineRunId`、`evalRunId`。
- 演化的 `baselineRunId`、每个 `candidate.runId`；仍在执行和刚完成但尚未写入上述对象的运行。尤其要覆盖“基线已保存，候选正在跑，提案还没写回”的窗口。
- 对未完成的流程用短期引用保护，在最终关联写入或异常收尾后解除。引用扫描异常时跳过本轮删除并记录原因，不把读取失败当作无引用。受保护记录多于上限时允许超出并提示占用，不静默强删。

**验收。** 扩展[裁剪测试](../packages/runtime/test/evals-v2.test.ts#L848)，用 `maxRuns=2` 和不同 `startedAt` 构造超过上限的记录。旧基线、复测、候选及轨迹可读，审批、恢复和报告正常；无引用旧记录及轨迹被清理。解除引用后再裁剪可回收，连续执行不重复删除。已丢失的轨迹不能凭摘要还原。

## B 作业与生命周期

### R03 重分析失败时恢复真实状态

**复现与原因。** 在待审批或已上线循环重跑分析，取消或使模型调用失败。[异常分支](../packages/runtime/src/runtime.ts#L2337)调用 [abortCycleAnalysis](../packages/runtime/src/evals/center.ts#L3479)，只按有无任务集写回 `ready/draft`。此后本应保留的上线前基线可能被覆盖。

**修复。** 分析开始时记录操作身份；退出时仅处理仍属于本次分析的 `analyzing`。正常完成、失败、取消和启动恢复共用一次状态推导。先保护已归档、已放弃、已删除或已被新作业接管的记录，再按下表恢复。保留失败前的 `diagnosisId` 和所有晋升、复测引用。注意 [refreshCycleStatus](../packages/runtime/src/evals/center.ts#L3328) 的 `force` 会绕过只读检查，且旧的通过提案排在晋升之前；不能无条件调用 `force: true`。

| 退出分析后仍存在的事实 | 预期处理 |
| --- | --- |
| 循环已删除、已归档、已放弃，或另一次分析持有当前操作 | 旧回调不得写入 |
| 已有 `promotedProposalId` | 保留已上线事实和固定基线；后续工作进度独立显示，不让旧的通过提案覆盖晋升 |
| 尚未晋升，有排队或执行中的演化 | `evolving` |
| 尚未晋升，有通过提案或待物化的可行候选 | `awaiting_approval`；能否审批仍由门禁决定 |
| 无上述状态 | 有任务集为 `ready`，否则 `draft` |

**验收。** 对 `draft / ready / awaiting_approval / promoted` 分别模拟取消、模型异常和成功。重点构造“已晋升 A，另有旧通过提案 B”，失败后仍显示已上线，重跑普通基线不能替换上线前记录；分析期间归档，迟到回调不重开循环。

### R04 重启后清理中断状态

**复现与原因。** [作业管理器启动时](../packages/runtime/src/evals/jobs.ts#L39)已把遗留作业标成失败，[循环中心](../packages/runtime/src/evals/center.ts#L361)只处理未结束的演化。旧的 `cycle.status=analyzing`、`diagnosis.generationStage` 或 `candidate.evaluating` 仍可让页面持续轮询或显示“评估中”。

**修复。** 在接受新作业前，按以下顺序对同一 Store 做一次可重复执行的恢复：

1. 沿用作业中断标记，识别上个进程未结束的任务。不要自动补跑模型请求。
2. 处理未完成的演化，清除 `stage` 及候选 `evaluating`；若进程在写入失败状态后、清理标记前中断，重启也要完成清理。保留已完成候选、预算消耗、基线和快照。没有完整运行证据的候选不能标为可行。
3. 清除无在途生成作业的 `generationStage`，按 R03 重算受影响循环，包括作业记录缺失但临时标记仍在的情况。只在状态真正发生变化时写中断事件。
4. [页面轮询](../packages/web/src/pages/EvalsPage.tsx#L798)在没有其他活动工作时结束；分析可重试，有有效检查点的演化可手动恢复。

**验收。** 在临时目录分别预写上述三种中断记录，连续创建两次 `EvalCenter`。第一次恢复后作业与业务状态一致，第二次没有重复事件、预算变化或模型调用；历史已归档记录保持只读。扩展[现有启动恢复测试](../packages/runtime/test/evals-phase3.test.ts#L726)。

### R05 取消排队中的演化

**复现与原因。** A 的基线运行占住串行队列，B 已保存 `EvolutionRun(status=queued)`。通过作业卡取消 B，[execute](../packages/runtime/src/evals/jobs.ts#L87) 跳过 runner，[cancelJob](../packages/runtime/src/evals/center.ts#L4056) 没有更新演化，B 仍显示“演化中”。

**修复。** 让作业取消与[演化取消](../packages/runtime/src/evals/center.ts#L2950)共享一个按 `jobId` 幂等的收尾函数，不要让两个公开方法相互调用。

| 取消时机 | 需要做的事 |
| --- | --- |
| 尚未执行 | 取消作业；按 `job.targetId` 取演化并确认 `evolution.jobId === job.id`。写 `cancelled`、`stopReason`、`finishedAt`，清阶段，发一次 `evolution.finished` 并刷新循环，不调用 runner |
| 正在执行 | 发送 abort，等实际执行路径保存候选与预算再收尾；在途期间不允许旧回调覆盖新一次恢复 |
| 已结束、重复取消或作业 ID 已更换 | 返回当前结果，不改新作业，不重复记事件 |

排队早退也要释放控制器、取消标记及已完成 Promise 引用。没有任何候选检查点时应提示“重新启动”，不要承诺能从空检查点恢复。

**验收。** 用可手动释放的 Promise 阻塞 A，B 入队后从两个入口分别取消，再释放 A。B 的模型调用次数为 0，作业与演化均已取消，循环不再 `evolving`，后续 C 正常执行。保留[运行中取消测试](../packages/runtime/test/evals-cycle.test.ts#L937)，新增“恢复作业排队后取消一次，旧作业再次取消”的用例。

### R11 删除循环与在途作业互斥

**复现与原因。** [deleteCycle](../packages/runtime/src/evals/center.ts#L3298) 只删除循环文件。演化可能继续消耗预算；复测的[成功和失败回调](../packages/runtime/src/evals/center.ts#L3603)使用 `getCycle(cycleId) ?? cycle`，能把已删除循环重新写回来。

**修复。** 删除前检查本循环排队、运行和取消收尾中的作业，以及仍在执行的分析、演化和同步写入。存在活动工作返回 409，提示先取消并等待结束。检查和删除之间不跨异步等待；入队前如刚经历异步读取，重新确认循环存在。复测两条回调均去掉旧对象兜底，只对仍存在、仍指向同一次晋升的循环写结果。列表和工作区的删除按钮按**目标循环**禁用。

**边界。** [jobs.wait](../packages/runtime/src/evals/jobs.ts#L139) 对已标 `cancelled` 的作业可立即返回，不能拿它当作 runner 已退出的证明。用执行中的 Promise 或明确的收尾标记判断。正常删除循环仍保留历史任务集、诊断和提案，不做级联删除。

**验收。** 分别阻塞分析、候选、演化和复测，删除均返回 409；取消已请求但 runner 未退出时仍拒绝。结束后删除成功。测试中模拟记录已消失再触发复测成功/失败，均不重建文件。另一个空闲循环不受影响。

### R12 删除诊断后恢复演化

**复现与原因。** [删除诊断](../packages/runtime/src/evals/center.ts#L1790)有意保留演化；[resumeEvolution](../packages/runtime/src/evals/center.ts#L2996) 却强制 `requireDiagnosis`。即便已有检查点，删除原诊断后恢复也报 404。

**修复。** 保留“已完成、正在运行、无检查点不可恢复”的判断。已有检查点时按可选引用加载诊断；存在则仍校验场景，不存在则传 `null`，保留原 `analysisId` 作为来源说明，不重新生成种子。继续校验任务版本、基线、快照和剩余预算；新建依赖诊断的演化仍要求有效诊断。

**验收。** 启动带诊断的演化，在至少一个候选完成后暂停，删除诊断，恢复成功；首个候选不重评，原基线不重跑，预算不归零。无候选、基线缺失或场景错配仍拒绝。复用[断点恢复测试](../packages/runtime/test/evals-phase3.test.ts#L667)。

### X04 回收中止监听器

**复现与原因。** 同一作业的多个隔离调用复用一个 `AbortSignal`。[runIsolated](../packages/runtime/src/kernel/sdk.ts#L2675) 为 `abortPromise` 添加匿名回调，`finally` 只移除 `onAbort`。正常结束时 `once: true` 不会替它注销。

**修复。** 将会话中止和唤醒竞争 Promise 合并到一个具名回调，或保存两个引用并在同一 `finally` 移除；预先已中止的信号不启动新请求。保持超时和主动取消的结果语义不同。

**验收。** 在同一信号上连续完成 50 次隔离调用，使用 Node 的 `getEventListeners(signal, 'abort')` 比较每次前后数量；成功、异常、超时、预先中止和运行中取消都恢复到原值，单次取消只触发一次会话中止。

## C 技能与环境

### X02 统一同名技能的解析顺序

**复现与原因。** 用户目录和项目目录都有 `shared`。[管理列表](../packages/runtime/src/kernel/sdk.ts#L1837)先传用户目录，底层加载器先到先得；[在线会话](../packages/runtime/src/kernel/sdk.ts#L2315)用后覆盖前的 `overlaySkills`。设置页可能改了用户副本，实际执行的是项目副本。

**修复。** 提取一个解析有效技能的函数，返回名称、作用域、实际目录及启用状态。建议以当前在线行为为准：**候选覆盖层 > 当前场景 > 项目 > 用户**；不带场景的管理操作只在项目和用户之间解析，带 `scenarioId` 精确读取对应场景。读、写、删除、摘要、普通隔离运行与冻结快照使用一致的选择规则。不能把普通沙箱复制来的项目文件一概视为候选覆盖层。

**契约差异。** [ADR-022](adr-022-eval-rsi-v2.md#L33) 写的是“项目 > 场景 > 用户”，但 [overlaySkills](../packages/runtime/src/kernel/sdk.ts#L100) 与在线调用顺序实际是“场景 > 项目 > 用户”。实施前将采用的顺序写成测试并同步 ADR 与设计文档，不能为了修设置页悄悄改变线上优先级。

**验收。** 同名技能三份内容分别写入 `USER/PROJECT/SCENARIO`，再加候选 `CANDIDATE`。无场景读写项目副本，场景会话运行场景副本，评测候选最高。删除项目副本只移除该目录并重新解析用户副本。扩展[覆盖顺序测试](../packages/runtime/test/skill-overlay.test.ts#L53)和[管理接口测试](../packages/runtime/test/skills-mcp-config.test.ts#L85)。

### R09 让环境摘要反映实际执行的技能

**复现与原因。** [skillContentsFor](../packages/runtime/src/evals/center.ts#L415) 只读取 `SKILL.md`，[摘要](../packages/runtime/src/evals/center.ts#L502)未反映禁用状态或脚本资源。实际运行却[复制整个目录](../packages/runtime/src/evals/center.ts#L878)并按[内核禁用集合](../packages/runtime/src/kernel/sdk.ts#L2571)过滤。停用技能或只修改脚本后，旧基线仍可能被复用。

**修复。**

1. 用 X02 的解析结果生成有效清单。将当前范围内的启停状态、作用域和可执行资源纳入环境标识；保留模型、系统提示词、片段、场景白名单、MCP 和权限维度。候选正文仍单独绑定，不混入基线环境。
2. 按规范化相对路径排序，纳入每个生效技能目录中实际随运行复制的文件（包括 `scripts/`、`references/`）及内容摘要。不要用绝对路径、目录遍历顺序或单独的修改时间作为身份。无法可靠读取时停止复用并说明原因。列表计算可在一次请求内按相同环境复用结果，审批写入前必须重新核实。
3. [冻结快照](../packages/runtime/src/evals/center.ts#L563)先复制，再从实际副本计算摘要并保存版本。运行中不混入后来修改的文件；若出现新的禁用限制，应明确停止并要求重新评测，不能静默换一套技能继续，也不能强行启用已禁用技能。
4. 恢复演化只接受当前格式且摘要校验通过的快照。快照缺失、格式不符或摘要不一致时要求重新演化，不用线上目录补造快照或改写原成绩。

**验收。** 分别切换启停、仅改脚本、仅改引用文件、增删文件：有效环境变化时旧候选审批被拒，重测引用新基线。只改被遮蔽副本、遍历顺序或临时路径不应使当前环境误过期。扩展[冻结环境测试](../packages/runtime/test/evals-phase3.test.ts#L773)，验证已启动演化不受线上正文修改污染，但晋升仍校验当前环境。

### R10 为分析提供可见技能清单

**复现与原因。** [分析提示词](../packages/runtime/src/evals/analyze.ts#L235) 在 `scenario.skills=null` 时只显示“全部”，[调用方](../packages/runtime/src/evals/center.ts#L1870)未传入当前技能清单。模型可以建议新技能，但没有可靠依据区分已有名称和新名称；建议名还可能成为后续强制目标。

**修复。** 给 `AnalysisPromptInput` 增加可见技能输入。先给出有效名称和作用域，再复用 [formatSkillContents](../packages/runtime/src/evals/analyze.ts#L275) 输出受限的相关正文。除单技能截断外增加总长度限制，优先保留名称索引。只提供本场景可用信息，不传其他场景、被禁用技能、脚本全文或本地路径。明确区分“修改已有”和“建议新建”，未命中清单的名称不能当作已存在的确定目标。

**验收。** 使用捕获输入的假内核，场景允许全部、只允许指定项、空白名单和同名覆盖分别断言可见内容；转录不出现 `crm-order` 时，允许该技能的分析输入仍含其真实名称。按[现有反思测试](../packages/runtime/test/evals-phase2.test.ts#L614)增加分析阶段测试，断言输入和结构化解析，不依赖模型碰巧输出某句话。

### R15 按场景生成技能白名单

**复现与原因。** [getSkills](../packages/runtime/src/runtime.ts#L1272) 返回所有场景的私有技能。[编辑表单](../packages/web/src/pages/ScenariosPage.tsx#L1117)不但收集全部技能，还遍历所有场景的历史白名单。仅过滤第一处，仍可能把 A 的私有项带到 B。

**修复。** 白名单候选 = 非场景技能 + `scenarioId === editingId` 的场景技能 + 当前表单已选名称；删除遍历其他场景白名单的逻辑。新建时不继承任何私有项。当前表单里无法解析的历史名称标注“当前不可用”，允许主动移除，不静默丢弃。保留 `null` 表示全部、`[]` 表示不选任何技能的区别。

**验收。** A 独有 `a-only`，B 独有 `b-only`，另有全局 `common`。新建只见 `common`，编辑 B 只见 `b-only/common` 和 B 自己的历史项；A 把 `a-only` 写入白名单后仍不能出现在 B 的新增选项中。

### X09 按作用域更新技能卡片

**复现与原因。** [toggleEnabled](../packages/web/src/pages/SkillsPage.tsx#L149) 按名称替换列表中所有同名对象，将场景卡片也替换成普通技能，造成重复 React key。

**修复。** 按 [skillKey](../packages/web/src/pages/SkillsPage.tsx#L20) 匹配更新对象。当前内核按名称管理启停；如同名场景条目的 `enabled` 也需变化，重新读取列表或仅更新该布尔值，绝不替换 `source/scenarioId/filePath`。场景卡仍为只读。

**验收。** 普通技能和两个场景各有一个同名技能，连续关、开两次，始终有三个唯一 key，详情各自读取正确路径，刷新前后启停显示一致。

## D 基线与晋升

### R01 晋升后的再次审批

**复现与原因。** A 以基线 `B0` 晋升后，生效提示词改变。[recordBaselineRun](../packages/runtime/src/evals/center.ts#L3417) 正确地保留了上线前基线。后续 B 在新环境跑出 `B1`，但[审批](../packages/runtime/src/evals/center.ts#L1620)和[客户端兜底](../packages/web/src/evals/nextAction.ts#L74)仍要求引用 `B0`。重评只会得到又一个不同的 ID。

**建议把“用于回顾的基线”和“允许审批的基线”分开。** 继续支持同循环后续改进，不要求每次上线后都重建循环；直接调整循环结构，按用途引用运行 ID，不复制运行记录。下面是建议的字段职责，需同步 [EvalCycleSchema](../packages/protocol/src/index.ts#L1599)、Store 读写、报告及前端派生逻辑。

| 引用 | 含义 | 何时能改 |
| --- | --- | --- |
| `cycle.baselineRunId / baselineScore` | 默认报告的上线前参照 | 首次晋升前跟随普通基线；首次晋升后固定。只有 mock 证据时可固定真实的 mock 运行并显式标注模式 |
| `cycle.workingBaselineRunIds`（新增必填对象，创建时为 `{}`） | 当前改进轮按 `recorded`、`baseline_mock` 分开的审批依据 | 同模式显式重跑或旧证据失效后更新；每次晋升后清空，下一轮按需建立 |
| `proposal.baselineRunId`、`evolution.baselineRunId` | 产生该候选评测结论的实际运行 | 本次评测完成时确定；不得因查看报告或切换模式被替换 |
| `promotedProposalId` → 该提案的 `baselineRunId` | 最近一次晋升的复测参照 | 新晋升时更新，同时清空上一轮 `postPromotionRunId`；上一轮引用保留在历史提案和事件中 |
| 报告查询 `?baselineRunId=` | 只读历史视图 | 仅影响这次查询，不写回循环，不改变任何审批依据 |

**修复步骤。**

1. 提取按用途读取/登记基线的逻辑，替代分散的 `update/if-missing` 判断。接入 [runEval](../packages/runtime/src/evals/center.ts#L1132)、[手动提案](../packages/runtime/src/evals/center.ts#L1402)、[诊断生成](../packages/runtime/src/evals/center.ts#L2005)、[演化](../packages/runtime/src/evals/center.ts#L2349)和[物化](../packages/runtime/src/evals/center.ts#L3030)。复测继续走 `skip`，不充当下次审批的基线。
2. 只登记已完成、非候选、无执行错误、同任务集版本、同评分版本、同环境和正确模式的运行。异常、取消、来自旧任务版本的迟到结果不得覆盖已登记的有效记录。**基线业务评分未通过并不等于运行失败。**
3. 审批按提案所用模式核对当前工作基线 ID，再核对运行内容、目标、版本、环境、机械检查和 `evaluateGate`。缺失引用或基线被显式换过仍拒绝，并给出重评入口。报告 `approvalIssue`、物化前检查和前端列表兜底用同一规则，不把 `cycle.baselineStale` 无条件套在所有模式上。
4. 晋升完成时按上表切换引用；复测保存结果时确认 `promotedProposalId` 未变。工作基线只从 `workingBaselineRunIds` 的对应模式读取。该模式尚无记录时先运行基线，不从固定参照或最近一次运行推断。

**验收：两次晋升的最小剧本。** 用两条目标检查和可满足的通过阈值构造逐步改善，避免第一次就满分而触发“目标已饱和”。

| 步骤 | 预期证据 |
| --- | --- |
| `B0=0`，A 得 `0.5`，阈值 `0.5`，无其他回归，批准 A | 默认参照 `B0` 固定，A 的提案仍引用 `B0`；首次复测记为 `P0` |
| 同循环继续，当前环境中新基线 `B1=0.5`，B 得 `1` | B 引用 `B1`，报告不再误报“循环基线已更换”；晋升前的其他候选不能沿用旧证据 |
| 显式重跑同模式基线得到 `B2` | B 暂不可批；重评复用 `B2` 后可批，防止以“晋升过”为由放宽校验 |
| 批准 B，再做复测 `P1` | 第二次复测参照 `B2`，不把 `P0` 当作 B 的结果；仍能在历史中查看 `B0`、A 和 `P0` |

保留[上线前基线锁定](../packages/runtime/test/evals-cycle.test.ts#L359)、[显式更换基线后拒绝旧提案](../packages/runtime/test/evals-cycle.test.ts#L701)和[修题后更新工作基线](../packages/runtime/test/evals-cycle.test.ts#L722)三条现有约束。

### R02 隔离普通与模拟回放基线

**复现与原因。** 已有普通基线和通过提案时，开启 MCP mock 评测另一提案。[单候选](../packages/runtime/src/evals/center.ts#L1489)和[演化](../packages/runtime/src/evals/center.ts#L2381)都以 `update` 写同一个槽位，普通提案无故失效。只改成 `if-missing` 会让 mock 提案反过来因 ID 不符无法审批。

**修复。** 使用 R01 的两个工作槽位；每次按实际 `run.mcpMock` 和运行来源选槽，普通回放与 mock 都是离线评测。mock 运行须关联本次捕获的基线与按任务区分的 `fixtureSetIds`；校验夹具来自该基线，必要时给夹具增加来源运行 ID。[fixtureKeyForRun](../packages/runtime/src/evals/center.ts#L3660) 的 `baseline_mock` 是展示分组，不足以证明不同批次的夹具相同。只建立 mock 基线时仍要能审查该模式的有效候选，不能因普通槽为空卡住。

**验收。** 先普通后 mock、先 mock 后普通，各用提案和演化重复一遍。切换开关不改变另一槽的 ID、分数和审批状态；同模式显式换基线只使该模式的旧证据待重评。复测若无法重现对应夹具，显示“不可直接比较”，不得展示跨模式增量。保留[每个候选使用同批夹具](../packages/runtime/test/evals-phase3.test.ts#L606)的测试。

### R07 已上线循环的下一步

**复现与原因。** 已上线后修题或更换评分版本，[cycleSummary](../packages/runtime/src/evals/center.ts#L3186) 会标记旧参照过期，[getNextAction](../packages/web/src/evals/nextAction.ts#L305) 优先提示重跑，但该参照按设计不会被覆盖。

**修复。** 按用途判断“过期”：历史参照不可比、工作基线需更新、待审批提案需重评是三种状态。只读、执行中、缺任务集和无效评分条件仍优先处理。已上线且未开始新改进时，优先显示本次复测或查看复测；任务/评分版本变化时说明前后不可比，允许对当前版本另建工作基线，不让用户反复重跑固定参照。已有下一轮有效候选时仍能进入审批。同步列表 `cycleOutcome`、默认路由、操作栏和报告。

**验收。** 扩展[下一步测试](../packages/web/src/evals/nextAction.test.ts#L240)：覆盖晋升未复测、已复测、修题、升级评分、生成后续候选、归档后重开。每个可执行的“重跑基线”完成后，刷新页面必须能推进，不能因同一历史参照再次要求重跑。

## E 任务与导入

### R06 检查项与校准样本一起修订

**复现与原因。** 把任务条件从“已取消”改为“已退款”。[confirmTaskExpectations](../packages/runtime/src/evals/center.ts#L709) 继承旧 `calibration`，[预检](../packages/protocol/src/index.ts#L719)仍用旧样本检验新条件。页面既看不到反例也不能换样本。另一方面，[已有测试](../packages/runtime/test/evals-cycle.test.ts#L626)明确要求保留校准失败的草稿，防止把坏题自动确认为有效。

**修复。** 优先让用户看见冲突并修订证据，不默认删除校准。

- 编辑器显示正例、反例和未通过的条件；复用协议内的检查逻辑预览“正例通过、反例不通过”。工具样本只是证据，不执行示例里的命令。
- 扩展 [expectations 请求](../packages/protocol/src/index.ts#L1225)以支持同次提交检查和替换后的样本。省略样本表示保留；旧样本不再适用时允许明确选择移除并人工确认新条件。不能仅因提交了 `checks` 就清空样本。检查不变、只调分组或重新确认时也应保留。
- [saveTaskEdit](../packages/web/src/pages/EvalsPage.tsx#L1349) 目前可能先 PUT 再 PATCH。建议把 `split/rootCause/checks/calibration` 的本次变更合成一次任务更新，区分“未传”和“清空”，服务端统一校验后只递增一次版本。全量 `updateSuite` 也要执行相同的校准规则。草稿可保留未确认的反例；冲突未解决时不得报告确认成功或进入候选门禁。

**验收。** 有效样本仅改 `split` 不丢失；错误正例或反例误通过会显示原因，失败提交不部分写入；改正样本或明确移除并换成真实可计分条件后预检通过，旧基线失效。保留无效分析草稿的反例和未确认状态。`rootCause=mcp` 继续按独立建议处理。

### R13 修复唯一的占位任务

**复现与原因。** 非 MCP 任务仅含 `.*`、`.+` 或 `[\s\S]+` 时，[编辑按钮](../packages/web/src/pages/EvalsPage.tsx#L2279)被隐藏；只有一道题时也不能移除。此时评分预检又要求至少一条真实检查。

**修复。** 可写循环始终提供“编辑检查项”，唯一任务提示“请替换占位检查”，保留至少一个任务的协议约束。多任务仍可移除坏题；保存前先[去除混合检查中的占位项](../packages/protocol/src/index.ts#L587)，只有占位项时引导补充真实条件，不能把恒真正则当作有效确认。`confirm-tasks` 应能定位到具体问题任务。

**验收。** 在当前版本创建单题任务集，将唯一检查设为正则 `.*`，再从页面改成 `contains("已退款")`，保存后基线按钮可用；混合检查仅保留真实项。还只有占位条件时仍不能进入评测主流程，归档循环不能编辑，不允许提交空任务集。

### X05 整体覆盖会话导入范围

**复现与原因。** 循环保存了 `turnRange`，本次只传 `timeRange`。[importEvalCycleSession](../packages/runtime/src/runtime.ts#L2381) 分别回退两个字段，导致[提取函数](../packages/runtime/src/evals/from-session.ts#L188)收到互斥范围。

**修复。** 把范围作为整体选择，而不是分别做空值回退。请求本身同时传两种范围则返回 400；只传一种则完全覆盖来源范围；明确选择全部轮次且没有显式范围时不继承范围；未指定选择时才继承同一来源会话的范围。切换会话时不沿用旧会话下标，仍校验场景。创建循环和导入协议共用互斥及边界校验。

**验收。** 准备三轮、时间戳不同且带明确检查项的会话。分别验证轮次覆盖时间、时间覆盖轮次、默认继承、全部轮次、换会话、双范围、反向范围和含首尾边界。核对实际任务 ID 及 `task.source` 中只记录所用范围，失败请求不绑定任务集。覆盖 [Runtime 入口](../packages/runtime/src/runtime.ts#L2375)，不能只测底层提取函数。

### X16 让机械检查断言真正生效

**复现与原因。** [第 168 行](../packages/runtime/test/evals-cycle.test.ts#L168) 过滤 `preserves_section`，真实 ID 是 [preserves_sections](../packages/runtime/src/evals/mechanical.ts#L98)。上一行已有 `warn` 断言，问题是这一条过滤没有验证到目标，不是整组测试失效。

**修复与验收。** 保留完整检查中 `level=warn, passed=false` 的断言；把阻断项映射成 ID 后明确断言不含 `preserves_sections`。另用确定会失败的 `changed_from_active` 作为正对照，证明阻断列表不是恒空。只改测试，不改标题保留规则。

## F 报告可信度

### X14 限制历史基线选择

**复现与原因。** [报告覆盖参数](../packages/runtime/src/evals/center.ts#L4007)只排除候选和部分跨任务集记录；[下拉框](../packages/web/src/pages/EvalsPage.tsx#L2921)也未筛选状态。运行会在[开始和执行途中落盘](../packages/runtime/src/evals/center.ts#L994)，选择未完成记录可能把“尚无分数”显示成零分。

**修复。** 共享历史基线可展示条件，先过滤再截取最近 20 条。显式覆盖参数必须指向当前循环实际存在的任务集、非候选、`completed`、无运行或任务级执行错误、有完整结果及有效分数的记录。无绑定、外部任务集、候选或不存在的 ID 延用 404；同任务集但尚未完成或有执行错误建议返回 409。默认参照缺失时报告仍可打开，显示证据缺失，不自动挑另一条。

**区分两种用途。** 历史记录可以因业务得分低而 `passed=false`，仍可查看。同一循环修题前后的任务数可能不同，按运行时的任务清单判断完整性。任务集修订号不同只展示原记录，不据此计算当前任务命中、增量或审批。切换 `?baselineRunId=` 不得改变工作基线或审批资格。

**验收。** 同任务集的有效零分可选；`running/failed`、有 `result.error`、候选运行、跨任务集、无绑定循环都不能充当有效基线。直接传查询参数和页面下拉两条路径分别验证，历史查看后重新读取循环，持久化字段不变。

### R08 统一候选增量的评分口径

**复现与原因。** [手动评测](../packages/runtime/src/evals/center.ts#L1526)和[演化物化](../packages/runtime/src/evals/center.ts#L3080)保存全量分数。[报告提案](../packages/runtime/src/evals/center.ts#L3820)与[演化候选](../packages/runtime/src/evals/center.ts#L3899)将其当作可编辑基线，界面却用排除 `rootCause=mcp` 的候选分数相减。这里修的是比较展示，不是改变审批阈值。

**修复。** `EvalRun.score` 只表示全量均分。构建报告时按候选自己的 `baselineRunId` 解析对应运行，基线和候选统一使用 `editableScore`，不回退到全量分数。同步修改 `baselineMetrics`、报告候选和推荐计算。任一方缺少可编辑分数时不计算增量，界面显示 `—`。不能用逻辑或把有效的 0 替换掉。

- [候选卡与详情](../packages/web/src/components/EvalCandidates.tsx#L520)、[候选矩阵](../packages/web/src/components/EvalReport.tsx#L521)显示“相对评测时基线”的增量；缺失自身基线时不拿另一条历史参照补位。
- [历史对比表](../packages/web/src/components/EvalReport.tsx#L670)明确标注所选运行。任务/评分版本或回放依据不兼容时不显示增量；[推荐理由](../packages/runtime/src/evals/center.ts#L3943)也应注明所用参照，不能把另一个分组的基线当作候选的晋升依据。

**验收。** 一道 MCP 题基线得 1，一道可编辑题基线得 0，候选可编辑题仍得 0。全量基线为 `0.50`，可编辑基线为 `0.00`，增量应为 `0.00`，不是 `-0.50`。交换两题分数再测，排除虚假提升。手动、演化未物化和已物化三条路径结果相同。

### X15 统一帕累托图的基线坐标

**复现与原因。** [ParetoPanel](../packages/web/src/components/EvalReport.tsx#L862) 的候选纵坐标优先用可编辑均分，基线点却取 `avgScore`，同分候选会落在基线的上方或下方。

**修复与验收。** 与 R08 共用可比较分数的取值逻辑；基线只取 `baselineMetrics.editableScore`，候选只取 `candidate.editableScore`。坐标范围、菱形位置和标题都用同一个值。沿用 R08 的混合任务，基线点应在 `0.00` 而非 `0.50`，且与同分候选等高；换横轴不改变纵坐标。无可比较基线时不画伪造的零分点。

## G 图片请求

### X06 拒绝请求前不保存图片

**复现与原因。** `POST /v1/chat/completions` 带合法图片但未传场景时，[storeOpenAiImages](../packages/server/src/openai.ts#L440) 先于[场景校验](../packages/server/src/openai.ts#L448)写入附件。客户端收到 `400 scenario_required`，本地却可能留下没有会话引用的图片。

**修复。** 把请求处理拆成只读校验和有副作用的提交两段：

1. 校验请求结构、`scenario_id` 或 `X-Scenario-Id`；先判定场景，再解析可能需要获取内容的图片。读取现有会话并检查忙碌状态与所属场景，解析目标模型。此阶段不创建会话、不切模型、不写附件。
2. 用解析出的图片数量而非已落盘的引用调用 [checkModelImageSupport](../packages/server/src/openai.ts#L209)，完成全部图片校验后才保存并发送。若中途失败，只处理本请求独占且未被引用的临时文件，不能按内容 ID 直接删除可能共享的附件。
3. [异步 Runs 入口](../packages/server/src/openai-runs.ts#L205)已先校验场景，但也在模型能力检查前写图。复用相同的前置校验，保持两条接口各自的错误格式、流式行为和成功路径。

**验收。** 用从未保存过的小图片，在临时 `AGENT_HOME` 比较前后附件清单，并断言拒绝请求的 `saveAttachment` 调用次数为 0。覆盖缺场景、场景不存在、会话忙碌、场景不符、未知模型和不支持图片；已有会话模型不变，不新增空会话。合法的 body 和 header 场景都成功，图像可在会话重读，重复使用同一图片不破坏已有引用。复用 [图片成功用例](../e2e/smoke.mjs#L2744)与[缺场景用例](../e2e/smoke.mjs#L3702)。

## H 页面交互

### X07 只用本循环的作业控制基线按钮

**复现与原因。** [baselineJob](../packages/web/src/pages/EvalsPage.tsx#L787) 从所有活动作业中取第一条 `eval_run`。A 跑基线时打开 B，B 也显示运行中，[runBaseline](../packages/web/src/pages/EvalsPage.tsx#L1300) 直接返回。

**修复。** 在 `cycleJobs` 内按 `kind` 和 `targetId === cycle.suiteId` 查找，统一驱动操作栏、按钮、计时和点击保护。列表卡片按自己的循环 ID 派生。全局活动作业可继续驱动轮询，不能决定当前循环的运行状态。后端串行调度不变，B 可以排队，不宣称并行执行。

**验收。** A 运行时切换 B，B 初始按钮可用；提交一次后只显示 B 的排队状态，不能重复提交。A 结束后 B 正常开始。切回 A 时不显示 B 的进度。

### X10 关闭详情后忽略迟到响应

**复现与原因。** [openView](../packages/web/src/pages/ScenariosPage.tsx#L1142) 在异步读取后直接设置场景对象。关闭弹窗或切到 B 后，A 的迟到响应仍可重开弹窗、覆写资源或关闭 B 的加载状态。

**修复。** 打开时生成请求序号；关闭、进入编辑、切换场景及卸载时使原序号失效。成功、异常、`finally` 和资源更新回调都校验请求身份与当前场景。若 API 支持取消，可同时中止旧请求，但仍保留身份校验。

**验收。** 用两个可控 Promise 依次打开 A、关闭、打开 B，先返回 B 再返回 A；只显示 B。关闭后再返回成功不能重开，迟到失败不能显示旧错误，同一场景快速重开也只接受最新响应。

### X11 被取消的会话预览允许重试

**复现与原因。** [新建循环预览](../packages/web/src/pages/EvalsPage.tsx#L949) 把最多 20 个 ID 一次标记为已请求，之后串行获取；关闭、切场景或轮询更新 `sessions` 会丢弃整批结果，标记却不释放。

**修复。** 把“正在请求”和“已有可用预览”分开。按场景与会话 ID 管理在途请求，成功后逐条写缓存，失败和取消释放本次占用；清理旧批次不能删除新批次的占用。避免因轮询产生内容相同的新数组就重启整批读取。失败项可在下次打开或显式重试时再取，不能无限立即重试。

**验收。** 加载第 2 条时关闭，重新打开后第 1 条可复用，其余条目会继续加载。再覆盖切场景返回、单条失败、预览耗时超过轮询周期，确认轮次和末条用户文本无需刷新页面即可恢复，不串到其他场景。

### X12 原样显示失败原因

**复现与原因。** [evalJobNotice](../packages/web/src/evals/jobs.ts#L53) 用字符串作为 `replace` 的替换值。错误消息中的 `$&`、`$$` 等会被 JavaScript 解释为替换模式。

**修复与验收。** 将原因替换改为 `.replace("{reason}", () => job.error ?? "未知错误")`。在 [jobs.test.ts](../packages/web/src/evals/jobs.test.ts) 验证 `x$&y` 和 `bad $$` 原样显示，缺省错误保留兜底，成功和取消提示不变。

## 部署边界

`protocol`、`runtime`、`server` 和 `web` 按同一版本构建、测试和发布，不做新旧版本混跑。使用全新的隔离评测目录验收，不读取或改写旧版评测目录。重启恢复测试则复用本次测试创建的目录，以验证当前版本的运行记录和审批证据能跨进程保存。

## 验证与放行

**现有基线。** 审查期间在 `beec93b` 重建工作区包后，类型检查通过，单元测试 **264/264**（protocol 27、runtime 201、web 36）。这是修复前的结果，不能证明本文用例已覆盖。本次只编写方案，没有执行修复或新一轮应用测试。

### 测试落点

| 测试层 | 建议在此扩展 | 关键断言 |
| --- | --- | --- |
| 协议 | [schemas.test.ts](../packages/protocol/test/schemas.test.ts) | 工作基线对象初始化、目标必填、范围互斥、校准的保留与显式移除 |
| 循环和作业 | [evals-cycle.test.ts](../packages/runtime/test/evals-cycle.test.ts)、[evals-phase3.test.ts](../packages/runtime/test/evals-phase3.test.ts) | 两次晋升、模拟回放、取消前后、重启两次、复测迟到、检查点与预算 |
| 运行证据 | [evals-v2.test.ts](../packages/runtime/test/evals-v2.test.ts)、[evals-phase2.test.ts](../packages/runtime/test/evals-phase2.test.ts) | 裁剪与轨迹、正反样本、范围、分析输入、夹具归属 |
| 技能与场景 | [skill-overlay.test.ts](../packages/runtime/test/skill-overlay.test.ts)、[skills-mcp-config.test.ts](../packages/runtime/test/skills-mcp-config.test.ts)、[scenario-evals.test.ts](../packages/runtime/test/scenario-evals.test.ts) | 三层同名、副本选择、启停和场景边界 |
| Web | [nextAction.test.ts](../packages/web/src/evals/nextAction.test.ts)、[jobs.test.ts](../packages/web/src/evals/jobs.test.ts) | 操作选择、分数与增量纯函数、作业范围；弹窗和预览需补真实交互验证，不能只测纯函数 |
| HTTP | [smoke.mjs](../e2e/smoke.mjs#L5681) | 直接调用 API 验证 400/404/409，等待异步作业终态并重读记录，核对拒绝请求无磁盘副作用 |

### 建议执行命令

在仓库根目录使用项目声明的 Node.js 与 pnpm 版本。跨包类型和运行时代码从 `dist` 加载，改动 protocol 或 runtime 后先重建；不要用带截断管道的退出码代替实际测试结果。

```bash
pnpm build:pkgs
```

```bash
pnpm typecheck
```

```bash
pnpm test
```

```bash
pnpm build
```

```bash
pnpm e2e
```

### 发布检查表

- [ ] 30 项实施条目均有修复前可复现的条件及修复后的断言；不能自动化的交互附浏览器验证记录。旧测试若因契约调整而修改，保留原异常路径的覆盖。
- [ ] 用隔离目录走完“建循环 → 分析或导入 → 校准 → 基线 → 单候选与演化 → 人工晋升 → 复测 → 同循环第二次晋升”。核对每次的任务版本、基线 ID、回放模式、候选运行 ID 和复测 ID。
- [ ] 负向用例通过：换基线、改技能脚本、修题或切换评分版本后，旧证据均不能放行；归档写入、错归属、在途删除和无效图片请求均无意外写入。
- [ ] 触发排队取消、执行中取消、重启、恢复及乱序响应，观察没有重复事件、额外模型消耗、永久轮询或已删除记录重现。
- [ ] 混合 MCP 任务、真实零分、不可比较夹具、缺失证据分别核对报告、列表和图表；留出集不进入反思或父代选择。
- [ ] 从空评测目录启动，完成一次晋升后重启，核对当前循环、提案、运行与复测的引用一致。构建、类型检查、单元测试、HTTP 冒烟及浏览器主流程均通过后再发布。
