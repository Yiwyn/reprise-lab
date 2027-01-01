# M7 · R01 离线验收记录（本地自检，待独立验收人签收）

> **M7 阶段状态：已结束（2027-01-01 归档）。** 本记录作为离线交付自检证据随阶段归档；独立验收未签收、B04/R02 授权阻塞未关闭，不视为正式通过。
> 记录日期：2027-01-01。候选提交：`0dc556d`（D04/V01–V04）+ 本次收尾文档/验证提交。
> 范围：仅离线、合成数据、本地 mock；未使用真实凭据、真实模型、真实业务系统或网络。
> 本文件是**实施方自检记录，不是独立验收结论**。R01 任务书要求先指定独立验收人和固定候选版本；负责人未指定独立验收人，以下状态标记为自检结果，真实项（T10/T32）保持 BLOCKED。

## 1. 执行命令与结果

| 检查 | 实际输出 |
| --- | --- |
| `pnpm verify:offline` | PASSED in 31.4s（见 `/tmp/verify-r01.log`；2027-01-01 收尾后重跑） |
| 单测合计 | protocol 43 / web 45 / runtime 361 / server 21 = **470** 全通过 |
| `pnpm e2e` | **351/351** 通过（含 D02 观察流程、D03 策略 CRUD/stop-all、D04 线索箱、V02/V03 发布/回滚/复测等待与自动复测成功） |
| `pnpm bench:m7:offline` | **1131/1131** checks，320/320 夹具断言，8/8 场景 |
| 浏览器（隔离 demo，合成数据） | 本地预览登录，`/evals/issues` 桌面与 390×844 深色模式渲染无横向溢出；此前已实测线索箱列表、证据直达高亮、不可用禁采纳、采纳跳转，以及版本面板对比/恢复预览/确认回滚/等待手动复测（截图 `docs/screenshots/m7-v04-version-panel.jpg`） |
| 控制台 | 仅登录前 401（预期），登录后无新增错误 |

## 2. T01–T31 离线矩阵自检

状态：`PASS`（有自动化/浏览器证据）、`PARTIAL`（核心语义有测试，但缺少指定浏览器项/独立验收/真实环境）、`BLOCKED`（需授权或真实环境）。

| ID | 自检状态 | 证据/说明 |
| --- | --- | --- |
| T01 | PASS | `verify:offline` 全量构建 + 单测/冒烟；F01 曾验证干净/旧 dist 与失败注入 |
| T02 | PASS | `packages/server/test/auth.test.ts` 10 项；非回环无凭据启动拒绝、管理员脱敏 |
| T03 | PASS | `m7-legacy.test.ts` 5 项：只读、零模型调用、重启一致 |
| T04 | BLOCKED（真实复核） | B01 离线夹具存在；独立人工复核（B04）未做；benchmark U01/U08 1131/1131 通过 |
| T05 | PASS | B02 grader/gate 测试与 benchmark 反例 |
| T06 | PASS | B02 等价路径/回放失配/歧义待审测试 |
| T07 | PASS | B03 双跑 `summary.stable` 一致，1131/1131 |
| T08 | PASS | B03 快验/全评/门禁测试，基线与正式记录隔离 |
| T09 | PASS | B03 留出隔离投影与父代选择断言 |
| T10 | BLOCKED | B04 需要负责人书面数据授权与真实样本，`BLOCKED:data`，未执行 |
| T11 | PASS | A01 `evals-automation.test.ts` 20 项表驱动 |
| T12 | PARTIAL | A02 20 项假时钟/并发/跨日/未知 usage/账本一致性通过；无外部真实预算环境 |
| T13 | PASS | A03 coordinator 25 项 + 服务端 automation 3 项 + e2e |
| T14 | PASS | A03 取消/接管/在途收尾测试 + e2e |
| T15 | PASS | A03 四个崩溃点注入/重启重建测试 |
| T16 | PASS | A03 五类漂移失效断言 |
| T17 | PARTIAL | A04 HTTP/e2e 覆盖到等待审批与守卫；未做关闭页面后台推进的浏览器实测 |
| T18 | PASS | D01 反馈测试 + server feedback 测试 + 浏览器曾验点击/刷新/撤销 |
| T19 | PASS | D02 20+ 合成事件确定性计数、并发采纳、重启恢复 |
| T20 | PASS | D03 四模式同序列对照与旧开关移除；无兼容路径 |
| T21 | PASS | D03 降级/紧急停止/配额/删除不恢复测试；策略 UI 渲染已核对，未自动点按保存升级确认 |
| T22 | PASS | D04 server issues 2 项 + e2e + 浏览器实测列表/证据直达/不可用禁采纳/采纳跳转；合并/拆分语义有测试，未逐项浏览器点按 |
| T23 | PASS | V01 `evals-versions.test.ts`：五类资源/缺省编码/摘要/保留报告；`evals-retention-pack.test.ts` 验证按场景 `retentionDays` 清理反馈/Discovery 并保留已采纳最小审计引用 |
| T24 | PASS | V02 runtime 4 项 + server versions（含技能文件/白名单回滚），五类目标逐个覆盖；`evals-retention-pack.test.ts` 验证 `approvedEvaluationPackRef` 合并预置包 regression/holdout、来源与审核人记录、缺失/同源 fail-closed |
| T25 | PASS | 两次批准/陈旧 head 409/token 复用 409/重复确认幂等 |
| T26 | PASS | prepared 中断恢复、refresh_pending 重试、recovery_required 路径测试；未做进程级 kill -9/磁盘满注入 |
| T27 | PASS | 默认 waiting_manual、手动复测不覆盖、回滚比较基线、postPromotionRunId 不被回滚覆盖；e2e 新增 `autoPostCheck=true` 自动排队成功（绑定 runId/baseline）；server 新增复测执行失败标 failed 且不撤销发布不自动回滚 |
| T28 | PASS | 反馈版本归因、未知版本单列、零样本“无样本”；live run 完成时记录真实耗时与 token 增量，统计按已知运行汇总且缺失保持未知，server 测试断言 knownDurationRuns/knownTokenRuns/totalDurationMs/totalTokens/unknownVersionRuns |
| T29 | PARTIAL | V04 版本面板浏览器实测对比/恢复预览/确认回滚/等待手动复测；未自动点按全部对比选项、未做亮色主题与键盘全流程截图 |
| T30 | PARTIAL | 手工四阶段/二次晋升/重启由既有 e2e 与测试覆盖；未按 R01 脚本录制完整浏览器证据链 |
| T31 | PARTIAL | 自动全流程、紧急停止、晋升/复测/回滚由 e2e 与服务测试覆盖；自动复测成功路径缺 mock LLM 端到端用例 |

## 3. 分层结论与未完成项

- **离线可交付**：D04 与 V01–V04 实现、离线单测、E2E、benchmark、合成演练文档均已齐备；原列出的四个离线小项（自动复测成功/失败用例、真实耗时/token 归因、`retentionDays` 自动清理、`approvedEvaluationPackRef` 预置评估包消费）已补齐并有测试覆盖；由独立验收人按本记录复跑后可签收 R01 的离线部分。
- **不能宣称**：R01 已由独立验收人签收、B04 已通过、R02 已放行、L1+ 试点可开启、真实部署环境/远端 CI 已验证。T10/T32 为 `BLOCKED`，不视为通过。
- **仍待人工/外部条件**：独立验收人签收；真实部署配置与 GitHub 远端 CI 运行；V04 全量浏览器键盘/明暗主题回归与关闭页面后台推进的浏览器实测（服务端/E2E 语义已覆盖）。
- **R02 受控放行**：未开始。需要负责人书面数据授权、指定试点责任人/保留期/关停动作，并完成 B04 与 R01 独立验收后才能进入 L1 观察；本轮不代替负责人做放行决定。
