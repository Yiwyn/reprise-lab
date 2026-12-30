// ---------------------------------------------------------------------------
// Eval grader — deterministic checks over a task trajectory (final answer +
// tool calls). Task score = passed checks / total checks (0 when the run did
// not complete).
// ---------------------------------------------------------------------------
import { EVAL_GRADING_VERSION, evaluateCheck, countsForScore } from "@reprise-lab/protocol";
import type { EvalCheck, EvalCheckResult, EvalRun, EvalTask } from "@reprise-lab/protocol";
import type { KernelIsolatedRunResult } from "../kernel/sdk.js";

export interface GradedTask {
  score: number;
  passed: boolean;
  checks: EvalCheckResult[];
  /** Per-check score vector keyed by "<index>:<type>" (1 = passed, 0 = failed). */
  vector: Record<string, number>;
}

export function describeCheck(check: EvalCheck): string {
  switch (check.type) {
    case "contains":
      return `包含「${check.value}」`;
    case "not_contains":
      return `不包含「${check.value}」`;
    case "regex":
      return `匹配 /${check.pattern}/${check.flags ?? ""}`;
    case "tool_succeeded":
      return `成功调用工具 ${check.name}${check.args ? " " + JSON.stringify(check.args) : ""}`;
    case "tool_called":
      return `调用工具 ${check.name}`;
    case "tool_not_called":
      return `未调用工具 ${check.name}`;
  }
}

/** Runs recorded before the current grading version must be re-run before gating or approval. */
export function gradingIsCurrent(run: EvalRun): boolean {
  return run.gradingVersion === EVAL_GRADING_VERSION;
}

export function gradeTask(task: EvalTask, trajectory: KernelIsolatedRunResult): GradedTask {
  const failedRun = trajectory.stopReason !== "completed" || Boolean(trajectory.error);
  const scored = task.checks.map((check, index) => ({ check, index }))
    .filter(({ check }) => countsForScore(task, check));
  const checks: EvalCheckResult[] = scored.map(({ check }) => {
    const base = evaluateCheck(check, trajectory.finalText, trajectory.toolCalls);
    let passed = base.passed;
    let detail = base.detail;
    if (failedRun) {
      passed = false;
      detail = `运行未完成（${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}）`;
    }
    return {
      type: check.type,
      description: describeCheck(check),
      passed,
      ...(detail ? { detail } : {}),
    };
  });
  const passedCount = checks.filter((c) => c.passed).length;
  const passed = !failedRun && checks.length > 0 && passedCount === checks.length;
  const rawScore = failedRun || checks.length === 0 ? 0 : passedCount / checks.length;
  const vector: Record<string, number> = {};
  scored.forEach(({ check, index }, resultIndex) => {
    vector[`${index}:${check.type}`] = checks[resultIndex]?.passed ? 1 : 0;
  });
  if (!scored.length && task.checks[0]) {
    checks.push({ type: task.checks[0].type, description: "缺少可评分的检查项", passed: false,
      detail: "请添加可验证的行为检查或确认具体的输出要求。" });
  }
  return { score: Math.round(rawScore * 10000) / 10000, passed, checks, vector };
}
