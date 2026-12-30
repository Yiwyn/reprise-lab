import { EVAL_GRADING_VERSION } from "@reprise-lab/protocol";
import type { EvalRun, EvalSuite } from "@reprise-lab/protocol";

/**
 * Whether a run can be offered as a historical comparison baseline for the report.
 * Mirrors the runtime validation for explicit `baselineRunId` overrides: completed,
 * no run/task execution errors, complete results for its runtime task list and a valid score.
 */
export function isReportBaselineOption(run: EvalRun, suite: EvalSuite): boolean {
  if (run.candidate || run.suiteId !== suite.id) return false;
  if (run.status !== "completed" || run.error) return false;
  if (run.results.some((result) => Boolean(result.error))) return false;
  const resultIds = new Set(run.results.map((result) => result.taskId));
  if (run.results.length === 0 || resultIds.size !== run.results.length) return false;
  if (run.scoreVector) {
    const vectorIds = Object.keys(run.scoreVector);
    if (vectorIds.length !== resultIds.size || vectorIds.some((taskId) => !resultIds.has(taskId))) return false;
  } else if (run.suiteUpdatedAt === suite.updatedAt) {
    if (!suite.tasks.every((task) => resultIds.has(task.id))) return false;
  }
  if (!run.results.every((result) => Number.isFinite(result.score))) return false;
  if (run.score === undefined || !Number.isFinite(run.score) || run.score < 0 || run.score > 1) return false;
  return true;
}

/** A historical baseline only supports current-task hits / deltas when revision and grading rules match. */
export function reportBaselineComparableToSuite(
  run: EvalRun | null | undefined,
  suite: EvalSuite | null | undefined,
): boolean {
  if (!run || !suite) return false;
  return run.suiteUpdatedAt === suite.updatedAt && run.gradingVersion === EVAL_GRADING_VERSION;
}

/** Editable-score delta; a missing editable score on either side yields no delta (never falls back to full scores). */
export function editableDelta(score: number | undefined, baseline: number | undefined): number | undefined {
  if (score === undefined || baseline === undefined) return undefined;
  return score - baseline;
}
