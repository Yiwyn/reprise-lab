# `m7-legacy` 兼容金样本（F03）

由测试工厂 [`packages/runtime/test/helpers/m7-legacy-factory.ts`](../../../helpers/m7-legacy-factory.ts) 通过真实的 `EvalCenter` / `ScenarioStore` 流程构造并规范化：

```bash
pnpm --filter @reprise-lab/runtime exec tsx test/helpers/m7-legacy-factory.ts
```

- 全部为**合成数据**（合成 ID、假时间 2026-01-10/15 UTC、mock 模型），不含任何真实会话、凭据或密钥。
- 生成后可重复构建：两次运行产物逐字节一致；随机生成的运行/提案/事件 ID 已替换为稳定 ID（`cyc_legacy_*` / `run_legacy_*` 等），绝对路径已替换为 `$AGENT_HOME` 占位符。
- `manifest.json` 记录样本清单与稳定 ID；`workspace/.gitkeep` 仅为空工作区占位。

## 样本清单

| 样本 | 文件 / ID | 覆盖点 |
| --- | --- | --- |
| 旧场景（开启 discovery） | `agent-home/scenarios/legacy-scn-on/scenario.json` | 旧版 `discoveryEnabled: true`，无新策略字段（仅生成草稿的受限行为） |
| 旧场景（关闭 discovery，最小旧格式） | `agent-home/scenarios/legacy-scn-off/scenario.json` | 缺失可选字段的旧记录仍可读、读取不重写文件 |
| 无新字段的手建草稿 | `agent-home/evals/cycles/cyc_legacy_manual_draft.json` | 仅含早期必需字段；缺 `diagnosisId/suiteId/workingBaselineStale/...` |
| 已有自动草稿 | `agent-home/evals/cycles/cyc_legacy_auto_draft.json` | `source.discovery`（correction + 指纹）；与 `legacy-scn-on` 组合验证去重 |
| 归档循环 | `cyc_legacy_archived` / `suite_legacy_archived` / `run_legacy_archived_baseline` | 历史可读；归档后只读保护（改题/改循环/建候选均被拒绝） |
| 已晋升含复测 | `cyc_legacy_promoted` / `prop_legacy_promoted` / `run_legacy_promoted_baseline` / `run_legacy_promoted_candidate` / `run_legacy_postcheck` / `job_legacy_post_check` | 晋升事实、上线后复测与 `postCheckComparable`、已晋升提案不可修改 |
| 两个工作基线模式 | `cyc_legacy_baselines` / `run_legacy_baselines_recorded` / `run_legacy_baselines_mock` | `workingBaselineRunIds.recorded` 与 `.baseline_mock` 同时有效（非 stale） |
| 无完整快照的历史提案 | `agent-home/evals/proposals/prop_legacy_old_promoted.json` | 仅 `previousContent` + `promotedPath`，没有目录/附件/白名单快照；不得当作可完整回滚版本（V01/V02 输入） |

## 兼容断言（见 `packages/runtime/test/m7-legacy.test.ts`）

1. **读取不重写文件**：用 `skipInit` 加载后，样本目录所有文件哈希不变。
2. **升级不启动模型**：加载与 `listCycles/getCycleReport/getProposal` 等只读调用期间假内核调用次数为 0。
3. **历史可读**：旧场景 discovery 开关、手建/自动草稿、归档/已晋升循环报告、两种工作基线模式、历史提案均可读取。
4. **只读保护仍在**：归档循环拒绝修改循环/任务集/新建候选/确认期望；已晋升提案拒绝编辑/再次批准/驳回；自动草稿命中旧去重且不写盘。
5. **两次加载同一目录产生相同业务状态**：两份独立副本加载后的业务状态（规范化后）完全一致，且各自零模型调用。
