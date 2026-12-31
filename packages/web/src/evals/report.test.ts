import { describe, expect, it } from "vitest";
import type { EvalRun, EvalSuite } from "@reprise-lab/protocol";
import { EVAL_GRADING_VERSION } from "@reprise-lab/protocol";
import { editableDelta, isReportBaselineOption, reportBaselineComparableToSuite } from "./report";

const suite = {
  id: "suite-1",
  name: "任务集",
  scenarioId: "camp",
  tasks: [{ id: "t1", prompt: "Q", checks: [{ type: "contains", value: "OK" }] }],
  passThreshold: 1,
  updatedAt: 10,
  createdAt: 1,
} as unknown as EvalSuite;

const run = {
  id: "run-1",
  suiteId: "suite-1",
  candidate: null,
  status: "completed",
  startedAt: 1,
  score: 0,
  editableScore: 0,
  results: [{ taskId: "t1", taskName: "t1", score: 0, passed: false, checks: [] }],
  scoreVector: { t1: 0 },
  suiteUpdatedAt: 10,
  gradingVersion: EVAL_GRADING_VERSION,
} as unknown as EvalRun;

describe("report baseline helpers", () => {
  it("accepts a completed zero-score run of the same suite and rejects invalid historical baselines", () => {
    expect(isReportBaselineOption(run, suite)).toBe(true);
    expect(isReportBaselineOption({ ...run, status: "running" } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, status: "failed", error: "boom" } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, error: "run error" } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({
      ...run,
      results: [{ ...run.results[0]!, error: "task error" }],
    } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({
      ...run,
      candidate: { kind: "prompt", target: "scenario_prompt", name: "style" },
    } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, suiteId: "other" } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, results: [], scoreVector: {} } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, scoreVector: { t1: 0, t2: 0 } } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, score: undefined } as EvalRun, suite)).toBe(false);
    expect(isReportBaselineOption({ ...run, score: 1.5 } as EvalRun, suite)).toBe(false);
    // A historical run from a different suite revision is still viewable when its own results are complete.
    expect(isReportBaselineOption({ ...run, suiteUpdatedAt: 9 } as EvalRun, suite)).toBe(true);
  });

  it("computes editable deltas without falling back and treats zero as a valid score", () => {
    expect(editableDelta(0, 0)).toBe(0);
    expect(editableDelta(1, 0)).toBe(1);
    expect(editableDelta(0, undefined)).toBeUndefined();
    expect(editableDelta(undefined, 0)).toBeUndefined();
  });

  it("only treats revision- and grading-compatible baselines as comparable to the current suite", () => {
    expect(reportBaselineComparableToSuite(run, suite)).toBe(true);
    expect(reportBaselineComparableToSuite({ ...run, suiteUpdatedAt: 9 } as EvalRun, suite)).toBe(false);
    expect(reportBaselineComparableToSuite({ ...run, gradingVersion: 1 } as unknown as EvalRun, suite)).toBe(false);
    expect(reportBaselineComparableToSuite(run, { ...suite, updatedAt: 11 } as EvalSuite)).toBe(false);
    expect(reportBaselineComparableToSuite(null, suite)).toBe(false);
  });
});
