import { describe, expect, it } from "vitest";
import type { EvalCycle, EvalDiagnosis, EvalProposal, EvalRun, EvalSuite, EvolutionRun } from "@reprise-lab/protocol";
import { EVAL_GRADING_VERSION } from "@reprise-lab/protocol";
import { buildNextActionContext, cycleOutcome, getNextAction, type NextActionContext } from "./nextAction";

function cycle(partial: Partial<EvalCycle> = {}): EvalCycle {
  return {
    id: "cyc_test",
    title: "测试循环",
    scenarioId: "scn",
    source: { sessionId: "s1" },
    evolutionIds: [],
    proposalIds: [],
    workingBaselineRunIds: {},
    status: "draft",
    events: [],
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  };
}

/** Cycle with a usable recorded working baseline run `id`. */
function withWorkingBaseline(id: string, partial: Partial<EvalCycle> = {}): EvalCycle {
  return cycle({
    workingBaselineRunIds: { recorded: id },
    workingBaselineStale: { recorded: false, baseline_mock: false },
    ...partial,
  });
}

function suite(partial: Partial<EvalSuite> = {}): EvalSuite {
  return {
    id: "suite_1",
    name: "任务集",
    passThreshold: 1,
    scenarioId: "scn",
    tasks: [
      {
        id: "t1",
        prompt: "p",
        split: "target",
        checks: [{ type: "contains", value: "GOOD" }],
        expectations: [{ check: { type: "contains", value: "GOOD" }, source: "analysis", confirmed: true }],
      },
    ],
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  };
}

function proposal(partial: Partial<EvalProposal> = {}): EvalProposal {
  return {
    id: "prop_1",
    kind: "prompt",
    target: "scenario_prompt",
    name: "style",
    content: "CAND_GOOD",
    suiteId: "suite_1",
    status: "passed",
    gatePassed: true,
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  };
}

function diagnosis(partial: Partial<EvalDiagnosis> = {}): EvalDiagnosis {
  return {
    id: "diag_1",
    scenarioId: "scn",
    source: { sessionId: "s1" },
    summary: "缺格式",
    findings: [],
    createdAt: 1,
    ...partial,
  };
}

function evolution(partial: Partial<EvolutionRun> = {}): EvolutionRun {
  return {
    id: "evo_1",
    suiteId: "suite_1",
    status: "completed",
    candidates: [],
    frontier: [],
    budget: { maxGenerations: 2, maxEvalRuns: 6 },
    objective: { metric: "editableScore", epsilon: 0.02 },
    cost: { evalRuns: 2, reflectionCalls: 1 },
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  } as EvolutionRun;
}

function ctx(partial: Partial<NextActionContext> = {}): NextActionContext {
  return { diagnosis: null, suite: null, proposals: [], evolutions: [], ...partial };
}

describe("getNextAction", () => {
  it("starts with analysis when there is no diagnosis or suite", () => {
    const action = getNextAction(cycle(), ctx());
    expect(action).toMatchObject({ stage: "analyze", kind: "run-analysis" });
    expect(action.secondary.map((s) => s.kind)).toContain("import-session");
  });

  it("creates a suite from diagnosis drafts when available", () => {
    const diag = diagnosis({ taskDrafts: suite().tasks });
    const action = getNextAction(cycle({ diagnosisId: "diag_1" }), ctx({ diagnosis: diag }));
    expect(action).toMatchObject({ stage: "analyze", kind: "create-suite" });
    expect(action.label).toContain("1");
  });

  it("points MCP-only diagnoses to their advice instead of a suite dead-end", () => {
    const diag = diagnosis({ taskDrafts: [], adviceIds: ["adv_1", "adv_2"] });
    const action = getNextAction(cycle({ diagnosisId: "diag_1" }), ctx({ diagnosis: diag }));
    expect(action).toMatchObject({ stage: "analyze", kind: "view-advice" });
    expect(action.label).toContain("2");
  });

  it("asks to confirm pending checks or placeholder-only tasks before the baseline", () => {
    const pending = suite({
      tasks: [
        {
          id: "t1",
          prompt: "p",
          checks: [{ type: "contains", value: "GOOD" }],
          expectations: [{ check: { type: "contains", value: "GOOD" }, source: "analysis", confirmed: false }],
        },
      ],
    });
    expect(getNextAction(cycle({ diagnosisId: "diag_1", suiteId: "suite_1", status: "ready" }), ctx({ diagnosis: diagnosis(), suite: pending }))).toMatchObject({
      stage: "tasks",
      kind: "confirm-tasks",
    });
    const placeholder = suite({
      tasks: [{ id: "t1", prompt: "p", checks: [{ type: "regex", pattern: "[\\s\\S]+" }] }],
    });
    const action = getNextAction(cycle({ suiteId: "suite_1", status: "ready" }), ctx({ suite: placeholder }));
    expect(action).toMatchObject({ stage: "tasks", kind: "confirm-tasks" });
    expect(action.hint).toContain("t1");
    expect(action.secondary).toEqual([]);
  });

  it("routes historical runs with a shell-assignment criterion back to the task editor", () => {
    const invalid = suite({ tasks: [{
      id: "logs", prompt: "查找最新报错", split: "target",
      checks: [{ type: "tool_succeeded", name: "bash", args: { command: "page=2" } }],
    }] });
    const action = getNextAction(cycle({ suiteId: invalid.id, baselineRunId: "old", status: "ready" }),
      ctx({ suite: invalid, proposals: [proposal({ status: "failed" })] }));
    expect(action).toMatchObject({ stage: "tasks", kind: "confirm-tasks", secondary: [] });
    expect(action.hint).toContain("logs");
  });

  it("requires a completed current target baseline before reporting saturation", () => {
    const tasks = suite();
    const base = withWorkingBaseline("baseline", { suiteId: tasks.id, diagnosisId: "d", baselineRunId: "baseline" });
    const baseline: EvalRun = { id: "baseline", suiteId: tasks.id, candidate: null,
      suiteUpdatedAt: tasks.updatedAt, startedAt: 1, status: "completed",
      results: [{ taskId: "t1", passed: true, score: 1, checks: [] }] };
    expect(getNextAction(base, ctx({ suite: tasks, baseline })).kind).toBe("confirm-tasks");
    expect(getNextAction(base, ctx({ suite: tasks, baseline: { ...baseline, suiteUpdatedAt: 0 } })).kind).toBe("generate-candidate");
  });

  it("runs the baseline before generating candidates, and reruns it when stale", () => {
    const ready = cycle({ diagnosisId: "diag_1", suiteId: "suite_1", status: "ready" });
    expect(getNextAction(ready, ctx({ diagnosis: diagnosis(), suite: suite() }))).toMatchObject({
      stage: "tasks",
      kind: "run-baseline",
    });
    const stale = cycle({
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineScore: 0,
      workingBaselineRunIds: { recorded: "run_1" },
      workingBaselineStale: { recorded: true },
      status: "ready",
    });
    expect(getNextAction(stale, ctx({ diagnosis: diagnosis(), suite: suite() }))).toMatchObject({
      stage: "tasks",
      kind: "run-baseline",
    });

    // A promoted cycle keeps its pinned pre-promotion baseline even when the suite was edited;
    // it must not loop on "rerun stale baseline".
    const promoted = withWorkingBaseline("run_1", {
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineStale: true,
      promotedProposalId: "prop_1",
      proposalIds: ["prop_1"],
      status: "promoted",
    });
    const promotedProposal = proposal({ status: "promoted" });
    expect(getNextAction(promoted, ctx({ diagnosis: diagnosis(), suite: suite(), proposals: [promotedProposal] }))).toMatchObject({
      stage: "approve",
      kind: "post-check",
    });
    expect(getNextAction(promoted, ctx({ diagnosis: diagnosis(), suite: suite(), proposals: [promotedProposal] })).kind).not.toBe("run-baseline");
  });

  it("generates a candidate once the baseline is fresh", () => {
    const ready = withWorkingBaseline("run_1", {
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineScore: 0,
      status: "ready",
    });
    const action = getNextAction(ready, ctx({ diagnosis: diagnosis(), suite: suite() }));
    expect(action).toMatchObject({ stage: "evolve", kind: "generate-candidate" });
    expect(action.secondary.map((s) => s.kind)).toEqual(expect.arrayContaining(["open-evolve", "manual-proposal"]));
  });

  it("routes passed proposals and feasible evolution candidates to approval", () => {
    const base = withWorkingBaseline("run_1", {
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineScore: 0,
      proposalIds: ["prop_1"],
      evolutionIds: ["evo_1"],
      status: "awaiting_approval",
    });
    expect(
      getNextAction(base, ctx({ diagnosis: diagnosis(), suite: suite(), proposals: [proposal()] })),
    ).toMatchObject({ stage: "approve", kind: "review-candidates" });
    const evolutionWithFeasible = evolution({
      candidates: [
        {
          id: "cand_1",
          parents: [],
          generation: 1,
          origin: "analysis",
          kind: "prompt",
          target: "scenario_prompt",
          content: "CAND_GOOD",
          perTask: {},
          feasible: true,
          createdAt: 1,
        },
      ],
    });
    expect(
      getNextAction(base, ctx({ diagnosis: diagnosis(), suite: suite(), evolutions: [evolutionWithFeasible] })),
    ).toMatchObject({ stage: "approve", kind: "review-candidates" });
  });

  it("routes failed-only candidates to review/adjust instead of a dead end", () => {
    const failedCycle = withWorkingBaseline("run_1", {
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineScore: 0,
      proposalIds: ["prop_1"],
      status: "ready",
    });
    const action = getNextAction(
      failedCycle,
      ctx({ diagnosis: diagnosis(), suite: suite(), proposals: [proposal({ status: "failed", gatePassed: false })] }),
    );
    expect(action).toMatchObject({ stage: "approve", kind: "review-candidates" });
    expect(action.secondary.map((s) => s.kind)).toContain("generate-candidate");
  });

  it("moves from promotion to post-check and then to the completed result", () => {
    const promoted = cycle({
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineScore: 0,
      proposalIds: ["prop_1"],
      promotedProposalId: "prop_1",
      status: "promoted",
    });
    const promotedProposal = proposal({ status: "promoted" });
    expect(
      getNextAction(promoted, ctx({ diagnosis: diagnosis(), suite: suite(), proposals: [promotedProposal] })),
    ).toMatchObject({ stage: "approve", kind: "post-check" });
    const checked = { ...promoted, postPromotionRunId: "run_2" };
    expect(
      getNextAction(checked, ctx({ diagnosis: diagnosis(), suite: suite(), proposals: [promotedProposal] })),
    ).toMatchObject({ stage: "approve", kind: "review-candidates" });
  });

  it("reports running evolution without suggesting a new generation", () => {
    const running = cycle({
      diagnosisId: "diag_1",
      suiteId: "suite_1",
      baselineRunId: "run_1",
      baselineScore: 0,
      evolutionIds: ["evo_1"],
      status: "evolving",
    });
    const action = getNextAction(
      running,
      ctx({ diagnosis: diagnosis(), suite: suite(), evolutions: [evolution({ status: "running" })] }),
    );
    expect(action).toMatchObject({ stage: "evolve", kind: "none" });
    expect(action.secondary.map((s) => s.kind)).toContain("open-evolve");
  });

  it("asks for analysis when the suite was created without a diagnosis", () => {
    const ready = withWorkingBaseline("run_1", { suiteId: "suite_1", baselineRunId: "run_1", baselineScore: 0, status: "ready" });
    const action = getNextAction(ready, ctx({ suite: suite() }));
    expect(action).toMatchObject({ stage: "analyze", kind: "run-analysis" });
    expect(action.secondary.map((s) => s.kind)).toContain("manual-proposal");
  });

  it("returns no action for archived cycles", () => {
    expect(getNextAction(cycle({ status: "archived" }), ctx())).toMatchObject({ kind: "none" });
  });
});

describe("cycleOutcome", () => {
  it("uses four plain steps and explicit stop reasons", () => {
    expect(cycleOutcome(cycle(), ctx()).label).toBe("待复现");
    const ready = withWorkingBaseline("run_1", { suiteId: "suite_1", baselineRunId: "run_1", status: "ready" });
    expect(cycleOutcome(ready, ctx({ suite: suite() })).label).toBe("修复中");
    expect(cycleOutcome(cycle({ suiteId: "suite_1", proposalIds: ["prop_1"], status: "awaiting_approval" }),
      ctx({ suite: suite(), proposals: [proposal()] })).label).toBe("待决策");
    expect(cycleOutcome(cycle({ suiteId: "suite_1", status: "promoted" }), ctx({ suite: suite() })).label).toBe("已上线");
  });

  it("routes stale approvals to re-evaluation instead of decision", () => {
    const passed = proposal({ status: "passed" });
    const ready = withWorkingBaseline("run_1", { suiteId: "suite_1", baselineRunId: "run_1", status: "awaiting_approval" });
    const baseline: EvalRun = { id: "run_1", suiteId: "suite_1", candidate: null, suiteUpdatedAt: 1, startedAt: 1, status: "completed", results: [] };
    const staleCtx = ctx({ suite: suite(), proposals: [passed], baseline,
      approvalIssues: { prop_1: "循环基线已更换，请重新评测候选" } });
    expect(cycleOutcome(ready, staleCtx).label).toBe("需重新评测");
    const action = getNextAction(ready, staleCtx);
    expect(action).toMatchObject({ stage: "approve", kind: "review-candidates", label: "重新评测过期的候选" });
    expect(action.hint).toContain("循环基线已更换");
    const fresh = getNextAction(ready, ctx({ suite: suite(), proposals: [passed], baseline, approvalIssues: {} }));
    expect(fresh.label).toContain("审批候选");
  });

  it("derives stale approval issues from loaded lists when no report override is provided", () => {
    const taskSuite = suite();
    const staleCycle = withWorkingBaseline("base_new", { suiteId: "suite_1", baselineRunId: "base_new", status: "awaiting_approval", proposalIds: ["prop_1"] });
    const staleProposal = proposal({ status: "passed", evalRunId: "eval_1", baselineRunId: "base_old", content: "CAND_GOOD" });
    const baseOld: EvalRun = {
      id: "base_old", suiteId: "suite_1", candidate: null, status: "completed", startedAt: 1,
      suiteUpdatedAt: taskSuite.updatedAt, gradingVersion: EVAL_GRADING_VERSION, environmentDigest: "env", results: [],
    };
    const baseNew = { ...baseOld, id: "base_new" };
    const evalRun: EvalRun = {
      id: "eval_1", suiteId: "suite_1",
      candidate: { kind: "prompt", target: "scenario_prompt", name: "style" }, candidateContent: "CAND_GOOD",
      status: "completed", startedAt: 2, suiteUpdatedAt: taskSuite.updatedAt, gradingVersion: EVAL_GRADING_VERSION,
      environmentDigest: "env", results: [],
    };
    const built = buildNextActionContext(staleCycle, {
      runs: [baseOld, baseNew, evalRun], diagnoses: [], suites: [taskSuite], proposals: [staleProposal], evolutions: [],
    });
    expect(built.approvalIssues?.prop_1).toContain("循环基线已更换");
    expect(cycleOutcome(staleCycle, built).label).toBe("需重新评测");

    // Matching working baseline: approval issue clears.
    const matching = withWorkingBaseline("base_old", { suiteId: "suite_1", baselineRunId: "base_new", status: "awaiting_approval", proposalIds: ["prop_1"] });
    const okBuilt = buildNextActionContext(matching, {
      runs: [baseOld, baseNew, evalRun], diagnoses: [], suites: [taskSuite], proposals: [staleProposal], evolutions: [],
    });
    expect(okBuilt.approvalIssues).toBeUndefined();

    // Server-marked stale working baseline invalidates the proposal.
    const staleMarked = cycle({
      suiteId: "suite_1", status: "awaiting_approval", proposalIds: ["prop_1"],
      workingBaselineRunIds: { recorded: "base_old" }, workingBaselineStale: { recorded: true },
    });
    const staleBuilt = buildNextActionContext(staleMarked, {
      runs: [baseOld, baseNew, evalRun], diagnoses: [], suites: [taskSuite], proposals: [staleProposal], evolutions: [],
    });
    expect(staleBuilt.approvalIssues?.prop_1).toContain("基线已过期");
  });

  it("checks the working baseline of the proposal's own eval mode (recorded vs baseline_mock)", () => {
    const taskSuite = suite();
    const run = (id: string, extra: Partial<EvalRun> = {}): EvalRun => ({
      id, suiteId: "suite_1", candidate: null, status: "completed", startedAt: 1,
      suiteUpdatedAt: taskSuite.updatedAt, gradingVersion: EVAL_GRADING_VERSION, environmentDigest: "env", results: [], ...extra,
    });
    const recordedBase = run("base_rec");
    const mockBase = run("base_mock", { mcpMock: true });
    const mockProposal = proposal({ id: "prop_mock", status: "passed", evalRunId: "eval_mock", baselineRunId: "base_mock" });
    const recordedProposal = proposal({ id: "prop_rec", status: "passed", evalRunId: "eval_rec", baselineRunId: "base_rec" });
    const evalMock = run("eval_mock", {
      candidate: { kind: "prompt", target: "scenario_prompt", name: "style" }, candidateContent: "CAND_GOOD", mcpMock: true,
    });
    const evalRec = run("eval_rec", {
      candidate: { kind: "prompt", target: "scenario_prompt", name: "style" }, candidateContent: "CAND_GOOD",
    });
    const fresh = cycle({
      suiteId: "suite_1", status: "awaiting_approval", proposalIds: ["prop_mock", "prop_rec"],
      workingBaselineRunIds: { recorded: "base_rec", baseline_mock: "base_mock" },
      workingBaselineStale: { recorded: false, baseline_mock: false },
    });
    const sources = { runs: [recordedBase, mockBase, evalMock, evalRec], diagnoses: [], suites: [taskSuite], proposals: [mockProposal, recordedProposal], evolutions: [] };
    expect(buildNextActionContext(fresh, sources).approvalIssues).toBeUndefined();

    // Replacing the mock working baseline only invalidates the mock-mode proposal.
    const mockReplaced = cycle({
      suiteId: "suite_1", status: "awaiting_approval", proposalIds: ["prop_mock", "prop_rec"],
      workingBaselineRunIds: { recorded: "base_rec", baseline_mock: "base_mock_2" },
      workingBaselineStale: { recorded: false, baseline_mock: false },
    });
    const built = buildNextActionContext(mockReplaced, sources);
    expect(built.approvalIssues?.prop_mock).toContain("循环基线已更换");
    expect(built.approvalIssues?.prop_rec).toBeUndefined();
  });

  it("shows a paused evolution as needing review", () => {
    const paused = { ...evolution(), status: "paused" as const, candidates: [] };
    expect(cycleOutcome(withWorkingBaseline("run_1", { suiteId: "suite_1", baselineRunId: "run_1", status: "ready" }),
      ctx({ suite: suite(), baseline: { id: "run_1", suiteId: "suite_1", candidate: null, suiteUpdatedAt: 1, startedAt: 1, status: "completed", results: [] }, evolutions: [paused] })).label)
      .toBe("待复查");
  });

  it("reports invalid cases and unreproduced failures separately", () => {
    const invalid = suite({ tasks: [{ id: "logs", prompt: "p", checks: [{ type: "tool_succeeded", name: "bash", args: { command: "page=2" } }] }] });
    expect(cycleOutcome(cycle({ suiteId: invalid.id }), ctx({ suite: invalid })).label).toBe("题目无法验证");
    const tasks = suite();
    const baseline: EvalRun = { id: "base", suiteId: tasks.id, candidate: null, suiteUpdatedAt: tasks.updatedAt,
      startedAt: 1, status: "completed", results: [{ taskId: "t1", passed: true, score: 1, checks: [] }] };
    expect(cycleOutcome(withWorkingBaseline("base", { suiteId: tasks.id, baselineRunId: "base" }), ctx({ suite: tasks, baseline })).label).toBe("未复现");
  });
});
