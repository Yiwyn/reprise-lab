# M7 · R01 离线验收记录（本地自检，待独立验收人签收）

> **M7 阶段状态：已结束（2027-01-01 归档）。** 本记录作为离线交付自检证据随阶段归档；独立验收未签收、B04/R02 授权阻塞未关闭，不视为正式通过。
> 记录日期：2027-01-01。候选初始提交：`0dc556d`（D04/V01–V04）+ 收尾提交 `808edc7` + 复核返工提交。
> 范围：仅离线、合成数据、本地 mock；未使用真实凭据、真实模型、真实业务系统或网络。
> 本文件是**实施方自检记录，不是独立验收结论**。R01 任务书要求先指定独立验收人和固定候选版本；负责人未指定独立验收人，以下状态标记为自检结果，真实项（T10/T32）保持 BLOCKED。

## 1. 执行命令与结果

| 检查 | 实际输出 |
| --- | --- |
| `pnpm verify:offline` | PASSED in 31.8s（见 `/tmp/verify-rework.log`；复核返工三项修复后重跑） |
| 单测合计 | protocol 43 / web 45 / runtime 366 / server 22 = **476** 全通过 |
| `pnpm e2e` | **351/351** 通过（含 D02 观察流程、D03 策略 CRUD/stop-all、D04 线索箱、V02/V03 发布/回滚/复测等待与自动复测成功；另用复核补丁的零预算变体实测 351/351 通过，
  `/tmp/e2e-zero.log`） |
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
| T04 | PARTIAL（离线样例审题） | 离线样例自检：U01 在 09:20 部署前后均有同类 UAT 错误，缺分母与分版本错误率；U08 只有 PROD 的 DEP-9，缺 UAT 部署证据；两题保留意见合理。U01 第二正例称按 ID 查询，但夹具只有分页日志，不能证明按 ID 精确工具回放已跑通（独立验收未签收）。**与 T10 真实数据授权分开，不再标为同一阻塞。** |
| T05 | PASS | B02 grader/gate 测试与 benchmark 反例 |
| T06 | PASS | B02 等价路径/回放失配/歧义待审测试 |
| T07 | PASS | B03 双跑 `summary.stable` 一致，1131/1131 |
| T08 | PASS | B03 快验/全评/门禁测试，基线与正式记录隔离 |
| T09 | PASS | B03 留出隔离投影与父代选择断言；返工后 `suite-integrity.ts` 按当前题面/来源实时判定独立留出（同题复制/同源/轮次重叠拒绝） |
| T10 | BLOCKED | B04 需要负责人书面数据授权与真实样本，`BLOCKED:data`，未执行 |
| T11 | PASS | A01 `evals-automation.test.ts` 20 项表驱动；返工后 decideValidate 始终复核来源/题面重叠，不信任旧独立性布尔 |
| T12 | PARTIAL | A02 20 项假时钟/并发/跨日/未知 usage/账本一致性通过；无外部真实预算环境 |
| T13 | PASS | A03 coordinator 25 项 + 服务端 automation 3 项 + e2e |
| T14 | PASS | A03 取消/接管/在途收尾测试 + e2e |
| T15 | PASS | A03 四个崩溃点注入/重启重建测试 |
| T16 | PASS | A03 五类漂移失效断言；返工后评测包内容摘要（题面/检查/分组/来源/上下文/校准/夹具）变化会撤销审批并拒绝未重审绑定 |
| T17 | PARTIAL | A04 HTTP/e2e 覆盖到等待审批与守卫；未做关闭页面后台推进的浏览器实测 |
| T18 | PASS | D01 反馈测试 + server feedback 测试 + 浏览器曾验点击/刷新/撤销 |
| T19 | PASS | D02 20+ 合成事件确定性计数、并发采纳、重启恢复 |
| T20 | PASS | D03 四模式同序列对照与旧开关移除；无兼容路径 |
| T21 | PASS | D03 降级/紧急停止/配额/删除不恢复测试；策略 UI 渲染已核对，未自动点按保存升级确认 |
| T22 | PASS | D04 server issues 2 项 + e2e + 浏览器实测列表/证据直达/不可用禁采纳/采纳跳转；合并/拆分语义有测试，未逐项浏览器点按 |
| T23 | PASS | V01 `evals-versions.test.ts`：五类资源/缺省编码/摘要/保留报告；`evals-retention-pack.test.ts` 验证按场景 `retentionDays` 清理反馈/Discovery 并保留已采纳最小审计引用 |
| T24 | PASS | V02 runtime 4 项 + server versions（含技能文件/白名单回滚），五类目标逐个覆盖；`evals-retention-pack.test.ts`（5 项）验证 `approvedEvaluationPackRef` 合并预置包 regression/holdout、审核内容摘要与实时独立性，修改包或复制留出后 fail-closed，真实独立题通过 |
| T25 | PASS | 两次批准/陈旧 head 409/token 复用 409/重复确认幂等 |
| T26 | PARTIAL | prepared 中断恢复（已写→committed、未写→aborted）、refresh_pending 重试、recovery_required 路径有测试；**未注入磁盘写满/权限错误与进程级 kill -9**，不标 PASS。 |
| T27 | PASS | 默认 waiting_manual、手动复测不覆盖、回滚比较基线、postPromotionRunId 不被回滚覆盖；e2e `autoPostCheck=true` 自动排队成功；server 新增失败不撤销发布；返工后自动复测登记独立预算操作号并预留/结算，0 额度无模型调用，stop-all/撤权/重启/未知用量反例由 `versions.test.ts` 覆盖，复核零预算 e2e 变体 351/351 通过 |
| T28 | PASS | 反馈版本归因、未知版本单列、零样本“无样本”；live run 完成时记录真实耗时与 token 增量，统计按已知运行汇总且缺失保持未知，server 测试断言 knownDurationRuns/knownTokenRuns/totalDurationMs/totalTokens/unknownVersionRuns |
| T29 | PARTIAL | V04 版本面板浏览器实测对比/恢复预览/确认回滚/等待手动复测；未自动点按全部对比选项、未做亮色主题与键盘全流程截图 |
| T30 | PARTIAL | 手工四阶段/二次晋升/重启由既有 e2e 与测试覆盖；未按 R01 脚本录制完整浏览器证据链 |
| T31 | PASS | 自动全流程、紧急停止、晋升/复测/回滚由 e2e 与服务测试覆盖；自动复测成功路径 e2e 覆盖，预算/停止/撤权/重启反例由 server `versions.test.ts`（第 4 项）覆盖；浏览器完整链仍属外部人工验收项（见 T17/T29/T30） |

## 2.1 独立复核返工（b0440c9 报告）

- **P0-1**：诊断/出题/校准/来源引用统一消费 `selectAnalysisScope` 选区；自动线索按 `discovery.entryId` 绑定原始轮次（无法定位零调用失败）。测试 `m7-rework-scope.test.ts` 3 项通过（轮次范围、时间窗口、工具结果、空范围、entryId 映射）。
- **P0-2**：自动复测按 `postcheck:<releaseId>:<kind>` 独立预留场景预算并幂等结算；零额度/撤权/stop-all/重启/未知用量/并发/回滚均有测试；复核补丁的零预算 e2e 变体 351/351 通过，正向自动复测用例保留。
- **P1-3**：评测包审批绑定内容摘要；修改包/已绑定套件复制留出/同源/轮次重叠均撤销或拒绝并需重新审核；`assertCriteria`、协调器与 `decideValidate` 均校验。
- 复跑：`pnpm verify:offline` PASSED（476 单测 / e2e 351/351 / benchmark 1131/1131）；未改台账/业务源码的独立复核结论仍由验收人复跑确认。

## 3. 分层结论与未完成项

- **离线可交付**：D04 与 V01–V04 实现、离线单测、E2E、benchmark、合成演练文档均已齐备；原列出的四个离线小项（自动复测成功/失败用例、真实耗时/token 归因、`retentionDays` 自动清理、`approvedEvaluationPackRef` 预置评估包消费）已补齐并有测试覆盖；由独立验收人按本记录复跑后可签收 R01 的离线部分。
- **不能宣称**：R01 已由独立验收人签收、B04 已通过、R02 已放行、L1+ 试点可开启、真实部署环境/远端 CI 已验证。T10/T32 为 `BLOCKED`，T04/T12/T17/T26/T29/T30 为 PARTIAL，不视为全部通过。
- **仍待人工/外部条件**：独立验收人签收；真实部署配置与 GitHub 远端 CI 运行；V04 全量浏览器键盘/明暗主题回归与关闭页面后台推进的浏览器实测（服务端/E2E 语义已覆盖）。
- **R02 受控放行**：未开始。需要负责人书面数据授权、指定试点责任人/保留期/关停动作，并完成 B04 与 R01 独立验收后才能进入 L1 观察；本轮不代替负责人做放行决定。
