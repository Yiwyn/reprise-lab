// ---------------------------------------------------------------------------
// Eval gate (evals v2): trusted replay evidence, blocking assertion regression,
// per-task score regression and target improvement.
// Tasks whose rootCause is "mcp" are not editable by skill/prompt candidates
// and are excluded from the gate (D8).
// ---------------------------------------------------------------------------
import { countsForScore, type EvalRun, type EvalSuite, type EvalTask } from "@reprise-lab/protocol";

import { describeCheck, gradingIsCurrent } from "./grader.js";

/** Regression tolerance ε used to compare per-task scores (noise allowance). */
export const EVAL_GATE_EPSILON = 0.02;

export interface EvalGateResult {
  passed: boolean;
  reasons: string[];
}

export function editableTasks(suite: EvalSuite): EvalTask[] {
  return suite.tasks.filter((task) => task.rootCause !== "mcp");
}

export function evaluateGate(
  baselineRun: EvalRun,
  candidateRun: EvalRun,
  suite: EvalSuite,
  epsilon: number = EVAL_GATE_EPSILON,
): EvalGateResult {
  const reasons: string[] = [];
  if (!gradingIsCurrent(baselineRun) || !gradingIsCurrent(candidateRun)) {
    return { passed: false, reasons: ["评分规则已更新，请重新运行评测"] };
  }
  if (candidateRun.status !== "completed") {
    return { passed: false, reasons: [`候选运行未完成（${candidateRun.status}）`] };
  }
  const editable = editableTasks(suite);
  if (editable.length === 0) {
    return { passed: false, reasons: ["没有可编辑任务（全部为 MCP 根因）"] };
  }
  const baseById = new Map(baselineRun.results.map((r) => [r.taskId, r]));
  const candById = new Map(candidateRun.results.map((r) => [r.taskId, r]));
  let sum = 0;
  let hasError = false;
  let targetCount = 0;
  let targetBase = 0;
  let targetCand = 0;

  for (const task of editable) {
    const base = baseById.get(task.id);
    const cand = candById.get(task.id);
    if (!cand) {
      reasons.push(`候选缺少任务结果：${task.id}`);
      continue;
    }
    if (!base) {
      reasons.push(`基线缺少任务结果：${task.id}`);
      continue;
    }
    for (const [label, result] of [["基线", base], ["候选", cand]] as const) {
      const replay = result.replay;
      if (replay && (replay.noArgs > 0 || replay.fallback > 0 || replay.misses > 0)) {
        reasons.push(`任务 ${task.id} 的${label} MCP 回放未精确匹配（无录制参数 ${replay.noArgs}，参数错配 ${replay.fallback}，无匹配记录 ${replay.misses}），请补齐匹配的回放记录后重跑`);
      }
    }
    // A previously satisfied prohibition must not be traded for a better score
    // elsewhere in the task. Use the persisted check index, not the task mean.
    for (const [index, check] of task.checks.entries()) {
      if ((check.type !== "not_contains" && check.type !== "tool_not_called") || !countsForScore(task, check)) continue;
      const key = `${index}:${check.type}`;
      const before = base.vector?.[key];
      const after = cand.vector?.[key];
      if (before === undefined || after === undefined) {
        reasons.push(`任务 ${task.id} 缺少禁止性检查的评分证据，请重新运行评测：${describeCheck(check)}`);
      } else if (before === 1 && after !== 1) {
        reasons.push(`任务 ${task.id} 的禁止性检查退化：${describeCheck(check)}`);
      }
    }
    if (cand.error) hasError = true;
    sum += cand.score;
    if (cand.score < base.score - epsilon) {
      reasons.push(`任务 ${task.id} 退化（基线 ${base.score.toFixed(2)} → 候选 ${cand.score.toFixed(2)}）`);
    }
    if (task.split === "target") {
      targetCount += 1;
      targetBase += base.score;
      targetCand += cand.score;
    }
  }

  const mean = sum / editable.length;
  const threshold = suite.passThreshold ?? 1;
  if (hasError) reasons.push("候选存在任务级运行错误");
  if (mean + 1e-9 < threshold) reasons.push(`候选可编辑均分 ${mean.toFixed(4)} 低于通过阈值 ${threshold}`);
  if (targetCount > 0) {
    const baseMean = targetBase / targetCount;
    const candMean = targetCand / targetCount;
    if (!(candMean > baseMean + 1e-9)) {
      reasons.push(`target 用例未提升（基线 ${baseMean.toFixed(4)} → 候选 ${candMean.toFixed(4)}）`);
    }
  }
  return { passed: reasons.length === 0, reasons };
}
