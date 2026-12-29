import { describe, expect, it } from "vitest";
import type { EvalCycle, EvalDiagnosis, EvalProposal, EvalSuite, EvolutionRun } from "@reprise-lab/protocol";
import { getNextAction, type NextActionContext } from "./nextAction";

function cycle(partial: Partial<EvalCycle> = {}): EvalCycle {
  return {
    id: "cyc_test",
    title: "测试循环",
    scenarioId: "scn",
    source: { sessionId: "s1" },
    evolutionIds: [],
    proposalIds: [],
    status: "draft",
    events: [],
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  };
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
    expect(action.label).toContain("1");
    expect(action.secondary).toEqual([]);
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
      baselineStale: true,
      status: "ready",
    });
    expect(getNextAction(stale, ctx({ diagnosis: diagnosis(), suite: suite() }))).toMatchObject({
      stage: "tasks",
      kind: "run-baseline",
    });
  });

  it("generates a candidate once the baseline is fresh", () => {
    const ready = cycle({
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
    const base = cycle({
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
    const failedCycle = cycle({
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
    const ready = cycle({ suiteId: "suite_1", baselineRunId: "run_1", baselineScore: 0, status: "ready" });
    const action = getNextAction(ready, ctx({ suite: suite() }));
    expect(action).toMatchObject({ stage: "analyze", kind: "run-analysis" });
    expect(action.secondary.map((s) => s.kind)).toContain("manual-proposal");
  });

  it("returns no action for archived cycles", () => {
    expect(getNextAction(cycle({ status: "archived" }), ctx())).toMatchObject({ kind: "none" });
  });
});
