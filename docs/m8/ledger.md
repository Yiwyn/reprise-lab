# M8 任务台账与代理交接模板

**阶段状态：离线实施与验收完成（2027-01-01，结论 `OFFLINE_READY`；Q03 阻塞·未授权，未签收）。** 本台账已在实施完成后回填：除 Q03 外 19 张卡均已交付并有可复演证据，W02 记为“部分通过”（无浏览器自动化），Q01 性能建议目标经读路径优化后达标（阈值未改）。每卡由独立验收人对照 [验收矩阵](05-validation.md) 与 [实施与验收报告](acceptance-report.md) 签收；Q03 需要授权的真实业务复核保持阻塞，`PILOT_APPROVED` / `LIMITED_RELEASE` 未执行。任务依赖以 [派工总册](README.md) 为准；实现约定见 [implementation-notes.md](implementation-notes.md)。

状态：待接 → 执行中 → 待验收 → 通过；有问题标阻塞或退回。`—` 表示未填写，不表示已验证。标准工时为实施估算，表中合计 43–68 人日，不含等待授权和观察期。证据一栏指向可复演测试/命令；“通过”仅指该卡的离线软件交付验收，不代表真实流量收益。

| ID | 交付物 | 验收编号 | 人日 | 负责人 / 验收人 | 基线 / 文件锁 | 状态 | 证据 / 阻塞 |
|---|---|---|---|---|---|---|---|
| P01 | 空库、作用域样例和故障工厂 | T01–T02 | 1–2 | 实施 / 独立复核 | runtime 测试目录 | 通过 | `test/m8/{fixtures,helpers,harness.test}.ts`（15 tests）；`artifacts/m8/local-dev/baseline.md` |
| P02 | 40 份公开材料和 8 个封存位 | T03–T04 | 3–4 | 实施 / 独立复核 | `benchmarks/m8/` | 通过 | 48 题（24 开发 + 16 回归 + 8 封存）；`node benchmarks/m8/scripts/check.mjs`；`replay-real.mjs` 48/48 |
| P03 | 版本化协议和证据投影 | T05 | 1–2 | 实施 / 独立复核 | `protocol/src/{memory,experience}.ts`、`experience/contracts.ts`、`experience/evidence.ts` | 通过 | `experience-core-projection-evidence-draft.test.ts`（18 tests） |
| K01 | 单一记录格式、修订与恢复 | T06–T07 | 2–4 | 实施 / 独立复核 | `runtime/src/memory/{codec,store}.ts` | 通过 | `test/m8/memory-store.test.ts`（37 tests） |
| K02 | 五个入口的统一生效规则 | T08–T09 | 3–4 | 实施 / 独立复核 | `runtime/src/memory/lifecycle.ts`、`store.ts`、`runtime.ts` hooks | 通过 | `test/memory.test.ts`（24 tests）、`memory-lifecycle.test.ts`（22 tests） |
| K03 | 冷启动、故障与遗忘演练 | T10 | 1–2 | 实施 / 独立复核 | 同上 | 通过 | `memory-store/lifecycle` 故障窗口/时钟回拨/替代中断；P01 试验台复跑 |
| E01 | 经验卡和版本状态机 | T11–T12 | 3–4 | 实施 / 独立复核 | `experience/{store,lifecycle}.ts` | 通过 | `experience-core-store-lifecycle.test.ts`（13 tests） |
| E02 | 制卡、证据去重与脱敏 | T13–T14 | 2–4 | 实施 / 独立复核 | `experience/{evidence,draft,projection}.ts` | 通过 | `experience-core-projection-evidence-draft.test.ts`；证据适配只读 VersionService |
| E03 | 校准与审批判定 | T15–T16 | 2–3 | 实施 / 独立复核 | `experience/{calibrate,eligibility}.ts` | 通过 | `experience-core-calibrate-eligibility.test.ts`（13 tests）；审批人=操作管理员 |
| E04 | 撤销、失效与清除 | T17–T18 | 2–3 | 实施 / 独立复核 | `experience/revoke.ts` | 通过 | `experience-core-revoke.test.ts`（10 tests）；清除预览单次绑定 |
| C01 | 确定性检索与排除解释 | T19–T20 | 2–4 | 实施 / 独立复核 | `experience/{features,match,rank}.ts` | 通过 | `recall-features.test.ts` + `recall-select.test.ts`（46 tests）；基准 48/48 |
| C02 | 请求级上下文和撤回边界 | T21–T23 | 3–5 | 实施 / 独立复核 | `experience/context.ts`、`kernel/sdk.ts` | 通过 | `context-render.test.ts` + `context-kernel.test.ts`（31 tests，真实请求捕获） |
| C03 | 配对实验和签收凭据 | T24–T25 | 3–5 | 实施 / 独立复核 | `experience/{experiment,receipt}.ts` | 通过 | `experience-experiment.test.ts` + `experience-receipt.test.ts`（39 tests）；`e2e/m8.mjs` 实验 pass 收据 |
| C04 | 策略、使用收据与急停 | T26–T27 | 2–3 | 实施 / 独立复核 | `experience/{policy,exposure}.ts` | 通过 | `experience-policy.test.ts` + `experience-exposure.test.ts`（40 tests）；`e2e/m8.mjs` |
| W01 | 内部服务和并发前提 | T28–T29 | 2–3 | 实施 / 独立复核 | `server/src/experience-routes.ts`、`runtime/src/experience/service.ts` | 通过 | `server/test/experience.test.ts`（19 tests） |
| W02 | 管理与审核台 | T30–T31 | 3–4 | 实施 / 独立复核 | `web/src/pages/MemoryPage.tsx`、`components/m8/**` | 部分通过 | typecheck/build、`helpers.test.ts`；真实浏览器交互（T30/T31）无自动化驱动，未自动验证 |
| W03 | 对话解释与使用反馈 | T32–T33 | 2–3 | 实施 / 独立复核 | `web` 聊天/场景策略/发布入口 | 通过 | `e2e/m8.mjs`（解释/反馈/跳过/策略/入口请求）；前端构建通过 |
| Q01 | 独立验收题和性能报告 | T34–T35 | 2–3 | 实施 / 独立复核 | `scripts/bench-m8.ts`、`scripts/m8-bench/*` | 通过 | `--public` 40/48、`--sealed` 48/48、全部指标 PASS；性能建议目标 memory 1,000 热检索 p95 14.6–14.9ms ≤30ms（优化前 32.8–33.1ms，阈值未改）；`memory-store.test.ts` 新增 T07 缓存安全单测 |
| Q02 | 集成回归与恢复签收 | T36–T38 | 2–3 | 实施 / 独立复核 | `e2e/{smoke,m8}.mjs`、mock-llm | 通过（离线） | smoke 357/357、M8 E2E 51/51；`artifacts/m8/local-dev/{environment,recovery,matrix}.md` |
| Q03 | 真实盲评与试点决定 | T39–T40 | 2–3 | — | — | 阻塞（未授权） | 无真实授权/盲评/灰度；空白模板 `artifacts/m8/local-dev/decision.md`，不得标“通过” |

## 每批如何交给下一个代理

- **数据线**：P01 先给测试工厂使用方式和预期可见集合；P02 先审四题再扩充，交公开材料给检索开发者。独立 QA 保留封存输入、标签和具体结果，不能让开发者先看再调参。
- **运行时线**：P03 交样例和错误码。K、E 两线按总册并行，E03 交结构化校准断言和判定函数，不依赖尚未完成的检索实现。C01 回填实测匹配，C03 签发隔离收据；E03 的测试样例不能充当真实凭证。
- **应用线**：W01 冻结请求响应和冲突示例，W02 管普通记忆与审核，W03 管对话与场景策略。公共 API、翻译和入口按锁排队。Q01 不等 UI，Q02 必须验完整产品。
- **真实放行**：Q03 仅由有明确授权的业务验收人执行。没有授权时只交空白观察记录和待办，不得标“通过”。

## 建议首批任务提示词

### P01 可直接发

```text
你只负责 Reprise Lab M8 P01。读 docs/m8/README.md、00-baseline.md 的 P01、05-validation.md 的 T01–T02 和 ledger.md。从空目录建立作用域样例、可控时钟、故障点、模型入口捕获和性能负载数据。仅新增测试与脱敏报告，不改业务逻辑，不读个人运行数据或调用真实模型，不提交推送。证明新增测试实际被执行，按交接单回复；其他卡不在本次范围。
```

### P02 可直接发

```text
你只负责 Reprise Lab M8 P02。读 docs/m8/README.md、00-baseline.md 的 P02、05-validation.md 的 T03–T04 和 ledger.md。仅在 benchmarks/m8/ 准备合成材料。先做 F03、T01、N01、L04，提出判定与反例供独立审阅；审题通过再扩展至 40 个公开案例和 8 个预留位。封存答案不由你编写。核对事件族、可见输入、期望与禁止集合；不读真实会话、不调用外部服务、不提交推送。按交接单写明进度与未验项。
```

注意：`F/T/N/L + 两位数字` 在 **benchmarks** 中指四类样例；本台账 `T01–T40` 指验收编号。交接时分别写 `case:T01`、`check:T01`，不要混用。

## 每卡交接单（复制后填写）

```text
任务编号 / 负责人 / 独立验收人 / 日期：
基线版本、依赖版本、交付补丁位置：
本卡范围、实际改动文件、已释放的共享入口：
本版协议、输入输出示例、空库初始化行为：
失败复现 → 最小修复 → 通过证据：
验收编号、案例编号、命令、退出码、通过/失败数、证据相对路径：
使用数据与服务：合成 / 已获准真实；范围、已知花费与未知量：
异常、撤销、重启和并发写入的实际表现：
停用步骤、恢复步骤、不可逆操作及需保留的记录：
未执行、阻塞原因、需要的决定：
可交给哪些下游卡、哪些还不能开始：
实施人结论：待验收 / 阻塞。独立验收人签字：通过 / 退回。
```

## 单卡试点决策单（Q03）

```text
场景代次 / 渠道 / 方法键与版本摘要 / 评审人：
允许的数据及模型范围、费用上限、保留期、失效时间：
冻结规则、对照资源与评测版本：
影子样本总数 / 应命中 / 实际正确 / 强负控错误 / 未判定：
独立配对总数 / 可比数 / 改善 / 持平 / 退化 / 关键违规 / 不可比：
额外 token、耗时、未知用量、数据缺口：
结论与下一步：拒绝 / 继续观察 / 单范围试点 / 原范围延长。
批准范围、使用上限、自动停止条件、急停负责人、复核日期：
```
