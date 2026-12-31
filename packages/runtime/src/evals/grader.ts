// ---------------------------------------------------------------------------
// Eval grader — deterministic checks over a task trajectory (final answer +
// tool calls). Task score = passed checks / total checks; run faults
// (timeout/cancel/tool error) are classified separately from business score
// and unprovable answers are marked pendingReview instead of passing silently.
// ---------------------------------------------------------------------------
import {
  EVAL_GRADING_VERSION,
  countsForScore,
  describeEvalCheck,
  evaluateCheckOutcome,
} from "@reprise-lab/protocol";
import type {
  EvalCheck,
  EvalCheckResult,
  EvalReasonCode,
  EvalRun,
  EvalTask,
  EvalTaskOutcome,
} from "@reprise-lab/protocol";
import type { KernelIsolatedRunResult } from "../kernel/sdk.js";

export interface GradedTask {
  score: number;
  passed: boolean;
  checks: EvalCheckResult[];
  /** Per-check score vector keyed by "<index>:<type>" (1 = passed, 0 = failed). */
  vector: Record<string, number>;
  outcome: EvalTaskOutcome;
  reasonCodes: EvalReasonCode[];
  pendingReview?: { reasons: string[] };
}

export function describeCheck(check: EvalCheck): string {
  return describeEvalCheck(check);
}

/** Runs recorded before the current grading version must be re-run before gating or approval. */
export function gradingIsCurrent(run: EvalRun): boolean {
  return run.gradingVersion === EVAL_GRADING_VERSION;
}

/** Map a kernel stopReason/raw error to the unified run-fault reason code. */
export function classifyStopReason(stopReason: string, error?: string): EvalReasonCode {
  const reason = stopReason.toLowerCase();
  const text = `${stopReason} ${error ?? ""}`;
  if (reason === "cancelled" || reason === "aborted" || /已取消|取消|cancelled|canceled|aborted/.test(text)) {
    return "cancelled";
  }
  if (reason === "timeout" || /超时|timeout|timed out/i.test(text)) return "model_timeout";
  if (/budget|max_tokens|token.?limit|预算/.test(text)) return "budget_exhausted";
  return "tool_error";
}

export function gradeTask(task: EvalTask, trajectory: KernelIsolatedRunResult): GradedTask {
  const failedRun = trajectory.stopReason !== "completed" || Boolean(trajectory.error);
  const scored = task.checks.map((check, index) => ({ check, index }))
    .filter(({ check }) => countsForScore(task, check));
  const vector: Record<string, number> = {};
  const rawReasons: string[] = [];
  let runnerOutcome: EvalTaskOutcome = "passed";
  let runCode: EvalReasonCode | undefined;

  if (failedRun) {
    runCode = classifyStopReason(trajectory.stopReason, trajectory.error);
  } else if (trajectory.toolCalls.some((call) => call.isError) && !task.controlledToolFailure) {
    runCode = "tool_error";
    runnerOutcome = "run_error";
  }

  if (failedRun) {
    const detail = `运行未完成（${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}）`;
    const checks: EvalCheckResult[] = scored.map(({ check, index }) => {
      vector[`${index}:${check.type}`] = 0;
      return {
        type: check.type,
        description: describeCheck(check),
        passed: false,
        status: "fail",
        detail,
      };
    });
    if (!scored.length && task.checks[0]) {
      checks.push({
        type: task.checks[0].type,
        description: "缺少可评分的检查项",
        passed: false,
        status: "fail",
        detail: "请添加可验证的行为检查或确认具体的输出要求。",
      });
    }
    return {
      score: 0,
      passed: false,
      checks,
      vector,
      outcome: "run_error",
      reasonCodes: [runCode!],
    };
  }

  let hasFail = false;
  let hasReview = false;
  const checks: EvalCheckResult[] = scored.map(({ check, index }) => {
    const outcome = evaluateCheckOutcome(check, trajectory.finalText, trajectory.toolCalls);
    const status = outcome.status;
    if (status === "fail") hasFail = true;
    if (status === "needs_review") {
      hasReview = true;
      rawReasons.push(...(outcome.reviewReasons ?? [outcome.detail ?? "需要人工复核"]));
    }
    vector[`${index}:${check.type}`] = status === "pass" ? 1 : 0;
    return {
      type: check.type,
      description: describeCheck(check),
      passed: status === "pass",
      status,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    };
  });
  if (!scored.length && task.checks[0]) {
    hasFail = true;
    checks.push({
      type: task.checks[0].type,
      description: "缺少可评分的检查项",
      passed: false,
      status: "fail",
      detail: "请添加可验证的行为检查或确认具体的输出要求。",
    });
  }
  const passedCount = checks.filter((c) => c.passed).length;
  const rawScore = checks.length === 0 ? 0 : passedCount / checks.length;
  const rounded = Math.round(rawScore * 10000) / 10000;

  if (runCode) {
    // Expected tool exceptions handled by a controlled-fixture task stay business outcomes;
    // otherwise an uncontrolled tool exception is a run fault, not a business 0 score.
    return {
      score: 0,
      passed: false,
      checks,
      vector,
      outcome: "run_error",
      reasonCodes: [runCode],
    };
  }
  if (hasFail) {
    return {
      score: rounded,
      passed: false,
      checks,
      vector,
      outcome: "failed",
      reasonCodes: ["quality_failure"],
    };
  }
  if (hasReview) {
    const reasons = [...new Set(rawReasons)];
    return {
      score: rounded,
      passed: false,
      checks,
      vector,
      outcome: "needs_review",
      reasonCodes: ["evidence_missing"],
      pendingReview: { reasons },
    };
  }
  return {
    score: rounded,
    passed: checks.length > 0 && passedCount === checks.length,
    checks,
    vector,
    outcome: runnerOutcome === "run_error" ? "run_error" : checks.length > 0 && passedCount === checks.length ? "passed" : "failed",
    reasonCodes: runnerOutcome === "run_error" ? ["tool_error"] : checks.length > 0 && passedCount === checks.length ? [] : ["quality_failure"],
  };
}
