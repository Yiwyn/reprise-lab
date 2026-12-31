import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalDiagnosis, EvalJob, EvalRun, EvalSuiteInput, EvolutionRun, SessionEntryView } from "@reprise-lab/protocol";
import { evalCriteriaIssue } from "@reprise-lab/protocol";
import {
  EvalCenter,
  EvalStore,
  ScenarioStore,
  blockingMechanicalFailures,
  buildDiagnosisTaskDrafts,
  runMechanicalChecks,
  type EvalCenterKernel,
} from "../src/index.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../src/kernel/sdk.js";

function trajectory(partial: Partial<KernelIsolatedRunResult>): KernelIsolatedRunResult {
  return { stopReason: "completed", finalText: "", toolCalls: [], ...partial };
}

let tmp: string;
let agentHome: string;
let workspace: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "evals-cycle-test-"));
  agentHome = path.join(tmp, "agent-home");
  workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const diagId = "diag_cycle0000001";
const tasks: EvalSuiteInput["tasks"] = [
  {
    id: "target",
    prompt: "T_QUESTION",
    split: "target",
    checks: [{ type: "contains", value: "GOOD" }],
    source: { sessionId: "s_cycle", importedAt: 10, analysisId: diagId },
  },
];

function diagnosis(partial: Partial<EvalDiagnosis> = {}): EvalDiagnosis {
  return {
    id: diagId,
    scenarioId: "camp",
    source: { sessionId: "s_cycle" },
    summary: "回答缺少 GOOD 结论",
    findings: [
      {
        id: "f1",
        turnIndex: 1,
        category: "prompt",
        rootCause: "输出不符合要求",
        evidence: [],
        confidence: 0.9,
        suggestion: "要求输出 GOOD",
        expectation: "GOOD",
      },
    ],
    taskDrafts: tasks,
    createdAt: 10,
    ...partial,
  };
}

interface SetupOptions {
  replies?: string[];
  seedReply?: string;
  isolatedOverride?: (input: KernelIsolatedRunInput) => KernelIsolatedRunResult | undefined;
  maxRuns?: number;
  disabledSkills?: string[];
}

function setup(options: SetupOptions = {}) {
  const store = new EvalStore({ agentHome, workspace, ...(options.maxRuns !== undefined ? { maxRuns: options.maxRuns } : {}) });
  store.init();
  const scenarios = new ScenarioStore({ agentHome });
  scenarios.init();
  scenarios.create({ id: "camp", name: "循环场景", model: "mock/mock-1", systemPrompt: "SCN_SYS" });
  scenarios.create({ id: "other", name: "其他场景", model: "mock/mock-1", systemPrompt: "OTHER_SYS" });
  let replyIndex = 0;
  const kernel: EvalCenterKernel = {
    workspace,
    agentHome,
    defaultModel: "mock/mock-1",
    disabledSkillNames: () => options.disabledSkills ?? [],
    async runIsolated(input) {
      const override = options.isolatedOverride?.(input);
      if (override) return override;
      const prompt = input.prompt ?? "";
      if (prompt.includes("EVAL_REFLECT_REQUEST")) {
        return trajectory({
          finalText: options.seedReply ?? JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD", rationale: "seed" }),
          usage: { totalTokens: 40 },
        });
      }
      if (prompt.includes("EVOLUTION_REFLECT_REQUEST")) {
        const reply = options.replies?.[replyIndex++];
        if (!reply) return trajectory({ stopReason: "error", error: "no scripted reply" });
        return trajectory({ finalText: reply, usage: { totalTokens: 50 } });
      }
      if (prompt === "T_QUESTION") {
        const sys = input.promptAppend ?? "";
        return trajectory({
          finalText: sys.includes("CAND") || sys.includes("GOOD_EDIT") ? "GOOD" : "BAD",
          toolCalls: [{ name: "read", args: {}, content: "x", isError: false }],
          usage: { totalTokens: 100 },
        });
      }
      return trajectory({ finalText: prompt, usage: { totalTokens: 10 } });
    },
  };
  const center = new EvalCenter({
    kernel,
    store,
    scenarios,
    reloadLiveSessions: async () => {},
    refreshScenarioSessions: async () => {},
    resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
  });
  const restart = () =>
    new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
      resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    });
  return { store, scenarios, center, restart };
}

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function waitJob(center: EvalCenter, job: EvalJob): Promise<void> {
  await waitUntil(() => {
    const current = center.getJob(job.id);
    return current.status === "completed" || current.status === "failed" || current.status === "cancelled";
  });
}

function createCycleWithSuite(center: EvalCenter, store: EvalStore, suiteId: string, suiteName = "循环任务集") {
  store.saveDiagnosis(diagnosis());
  const cycle = center.createCycle({
    scenarioId: "camp",
    sessionId: "s_cycle",
    sessionTitle: "退款咨询",
    goal: "修复输出",
  });
  center.linkCycleDiagnosis(cycle.id, diagId);
  center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId, name: suiteName });
  return { cycle: center.getCycle(cycle.id), suiteId };
}

describe("mechanical candidate checks", () => {
  it("blocks empty, oversized, unchanged and invalid skill candidates; warns on section loss", () => {
    expect(blockingMechanicalFailures(runMechanicalChecks({ kind: "prompt", target: "global_prompt", name: "style", content: "   ", activeContent: "old" })).map((c) => c.id)).toContain("content_nonempty");
    expect(blockingMechanicalFailures(runMechanicalChecks({ kind: "prompt", target: "global_prompt", name: "style", content: "x".repeat(8001), activeContent: null })).map((c) => c.id)).toContain("content_length");
    expect(blockingMechanicalFailures(runMechanicalChecks({ kind: "prompt", target: "global_prompt", name: "style", content: "same\n", activeContent: "same" })).map((c) => c.id)).toContain("changed_from_active");
    const badSkill = runMechanicalChecks({ kind: "skill", target: "global_skill", name: "demo", content: "no frontmatter", activeContent: null });
    expect(blockingMechanicalFailures(badSkill).map((c) => c.id)).toContain("skill_frontmatter");
    const checks = runMechanicalChecks({
      kind: "prompt",
      target: "global_prompt",
      name: "style",
      content: "## Keep\nnew",
      activeContent: "## Keep\n## A\n## B\nold",
    });
    const warn = checks.find((c) => c.id === "preserves_sections");
    expect(warn).toMatchObject({ level: "warn", passed: false });
    // Only blocking checks appear in the blocking list; preserves_sections stays a warning.
    const blockingIds = blockingMechanicalFailures(checks).map((c) => c.id);
    expect(blockingIds).not.toContain("preserves_sections");
    expect(blockingIds).not.toContain("changed_from_active");
    // Positive control: an unchanged candidate is reported as blocking with its real id.
    const unchanged = runMechanicalChecks({
      kind: "prompt",
      target: "global_prompt",
      name: "style",
      content: "## Keep\nnew",
      activeContent: "## Keep\nnew",
    });
    expect(blockingMechanicalFailures(unchanged).map((c) => c.id)).toEqual(["changed_from_active"]);
  });
});

describe("explicit improvement cycles", () => {
  it("creates a cycle only explicitly and runs diagnosis -> suite -> baseline -> candidate -> promote -> post-check", async () => {
    const { store, center } = setup();
    store.saveDiagnosis(diagnosis());
    expect(center.listCycles()).toHaveLength(0);
    // Analyzing or creating a suite outside a cycle never creates a cycle implicitly.
    const orphan = center.createSuiteFromDiagnosis(diagId, { suiteId: "orphan-suite", name: "无循环任务集" });
    expect(orphan.cycleId).toBeUndefined();
    expect(center.listCycles()).toHaveLength(0);

    const cycle = center.createCycle({
      scenarioId: "camp",
      sessionId: "s_cycle",
      sessionTitle: "退款咨询",
      goal: "修复输出",
    });
    expect(cycle.status).toBe("draft");
    expect(cycle.title).toBe("循环场景 · 修复输出");
    expect(cycle.goal).toBe("修复输出");
    expect(cycle.events.map((e) => e.kind)).toEqual(["cycle.created"]);
    expect(center.listCycles().map((c) => c.id)).toEqual([cycle.id]);

    const analyzing = center.beginCycleAnalysis(cycle.id);
    expect(analyzing.status).toBe("analyzing");
    center.abortCycleAnalysis(cycle.id);
    expect(center.getCycle(cycle.id).status).toBe("draft");

    const linked = center.linkCycleDiagnosis(cycle.id, diagId);
    expect(linked.diagnosisId).toBe(diagId);
    expect(linked.status).toBe("draft");

    const suite = center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId: "cycle-suite", name: "循环任务集" });
    expect(suite.scenarioId).toBe("camp");
    expect(suite.cycleId).toBe(cycle.id);
    let current = center.getCycle(cycle.id);
    expect(current.suiteId).toBe("cycle-suite");
    expect(current.status).toBe("ready");
    expect(current.events.map((e) => e.kind)).toEqual(expect.arrayContaining(["analysis.started", "diagnosis.linked", "suite.created"]));

    const baseline = await center.runEval({ suiteId: "cycle-suite" });
    expect(baseline.status).toBe("completed");
    expect(baseline.passed).toBe(false);
    expect(baseline.usage).toEqual({ totalTokens: 100, avgTokensPerTask: 100 });
    current = center.getCycle(cycle.id);
    expect(current.baselineRunId).toBe(baseline.id);
    expect(current.baselineScore).toBe(0);

    let report = center.getCycleReport(cycle.id);
    expect(report.cycle.id).toBe(cycle.id);
    expect(report.diagnosis?.id).toBe(diagId);
    expect(report.suite?.id).toBe("cycle-suite");
    expect(report.baselineRun?.id).toBe(baseline.id);
    expect(report.baselineMetrics).toMatchObject({ taskCount: 1, passRate: 0, avgScore: 0, avgTokens: 100, avgToolCalls: 1 });
    expect(report.baselineMetrics?.avgLatencyMs).toBeGreaterThanOrEqual(0);
    expect(report.issues[0]).toMatchObject({ id: "f1", baselineHits: { failed: 1, total: 1 }, adviceCount: 0 });
    expect(report.candidates).toHaveLength(0);
    expect(report.recommendation.text).toContain("还没有候选");
    expect(report.timeline.map((e) => e.kind)).toContain("baseline.run");

    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
      rationale: "manual fix",
    });
    expect(proposal.cycleId).toBe(cycle.id);
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.mechanicalChecks?.every((c) => c.passed)).toBe(true);

    report = center.getCycleReport(cycle.id);
    expect(report.cycle.status).toBe("awaiting_approval");
    expect(report.cycle.proposalIds).toEqual([proposal.id]);
    expect(report.candidates).toHaveLength(1);
    const candidate = report.candidates[0]!;
    expect(candidate).toMatchObject({ label: "A", source: "manual", status: "feasible", gatePassed: true, target: "scenario_prompt" });
    expect(candidate.editableScore).toBe(1);
    expect(candidate.gateReasons).toBeUndefined();
    expect(candidate.mechanicalChecks.length).toBeGreaterThan(0);
    expect(candidate.perTask).toEqual({ target: 1 });
    expect(report.recommendation.candidateKey).toBe(candidate.key);
    expect(report.recommendation.label).toBe("A");
    expect(report.pareto.frontier).toEqual([]);

    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    report = center.getCycleReport(cycle.id);
    expect(report.cycle.status).toBe("promoted");
    expect(report.cycle.promotedProposalId).toBe(proposal.id);
    expect(report.candidates[0]!.status).toBe("promoted");
    expect(report.timeline.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["candidate.created", "proposal.evaluated", "proposal.promoted"]),
    );

    const baselineIdBefore = report.cycle.baselineRunId;
    const started = center.startCyclePostCheck(cycle.id);
    expect(started.job.kind).toBe("cycle_post_check");
    await waitJob(center, started.job);
    report = center.getCycleReport(cycle.id);
    expect(report.postCheckRun?.status).toBe("completed");
    expect(report.postCheckRun?.passed).toBe(true);
    expect(report.postCheckRun?.score).toBe(1);
    expect(report.cycle.postPromotionRunId).toBe(report.postCheckRun?.id);
    expect(report.cycle.baselineRunId).toBe(baselineIdBefore);
    expect(report.baselineMetrics?.avgScore).toBe(0);
    expect(report.timeline.map((e) => e.kind)).toContain("post_check.run");
  });

  it("links evolution runs to the cycle and reports evolution candidates with labels and Pareto frontier", async () => {
    const { store, center } = setup({
      seedReply: JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD", rationale: "seed" }),
      replies: [JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD", rationale: "same" })],
    });
    const { cycle, suiteId } = createCycleWithSuite(center, store, "evo-cycle-suite", "演化任务集");

    const { job, evolution: started } = center.startCycleEvolution(cycle.id, {
      budget: { maxGenerations: 1, maxEvalRuns: 6, maxReflectionCalls: 6 },
    });
    expect(started.cycleId).toBe(cycle.id);
    await waitJob(center, job);
    const evolution = center.getEvolution(started.id);
    expect(evolution.status).toBe("completed");
    expect(center.getCycle(cycle.id).evolutionIds).toEqual([evolution.id]);

    const report = center.getCycleReport(cycle.id);
    expect(report.cycle.status).toBe("awaiting_approval");
    expect(report.candidates.length).toBeGreaterThanOrEqual(2);
    expect(report.candidates.map((c) => c.label).slice(0, 2)).toEqual(["A", "B"]);
    const feasible = report.candidates.filter((c) => c.status === "feasible");
    expect(feasible.length).toBeGreaterThanOrEqual(1);
    expect(feasible[0]!.mechanicalChecks.every((c) => c.passed)).toBe(true);
    expect(feasible[0]!.avgTokens).toBe(100);
    expect(report.pareto.evolutionId).toBe(evolution.id);
    expect(report.pareto.frontier.length).toBeGreaterThanOrEqual(1);
    expect(report.recommendation.candidateKey).toBe(feasible.sort((a, b) => a.createdAt - b.createdAt)[0]!.key);
    expect(report.timeline.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["evolution.started", "evolution.finished"]),
    );

    // Materializing an evolution candidate creates a cycle proposal and is visible in the report.
    const materialized = center.materializeEvolutionCandidate(evolution.id, feasible.sort((a, b) => a.createdAt - b.createdAt)[0]!.id);
    expect(materialized.cycleId).toBe(cycle.id);
    expect(center.getCycle(cycle.id).proposalIds).toContain(materialized.id);
    expect(center.getCycleReport(cycle.id).candidates.some((c) => c.proposalId === materialized.id)).toBe(true);
    expect(center.getRun(evolution.baselineRunId ?? "")).toBeDefined();
  });

  it("rejects a generated candidate that fails mechanical checks and records the cycle event", async () => {
    const { store, center } = setup({
      seedReply: JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "   ", rationale: "empty" }),
    });
    const { cycle } = createCycleWithSuite(center, store, "mech-suite", "机械检查任务集");
    const runsBefore = store.listRuns().length;
    await expect(center.generateCycleCandidate(cycle.id)).rejects.toThrow(/机械检查未通过/);
    // Only the internal baseline ran; the blocked candidate consumed no evaluation run.
    expect(store.listRuns().length).toBe(runsBefore + 1);
    const events = center.getCycleReport(cycle.id).timeline;
    expect(events.map((e) => e.kind)).toContain("candidate.rejected_by_checks");
    expect(center.getCycle(cycle.id).baselineRunId).toBeDefined();
  });

  it("blocks manual proposals with failing mechanical checks without consuming evaluation runs", async () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "mech-manual", "机械检查任务集");
    const runsBefore = store.listRuns().length;
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_system_prompt",
      content: "SCN_SYS",
      rationale: "unchanged",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("checks_failed");
    expect(evaluated.gatePassed).toBe(false);
    expect(evaluated.evalRunId).toBeUndefined();
    expect(evaluated.baselineRunId).toBeUndefined();
    expect(evaluated.gateReasons?.[0]).toContain("机械检查未通过");
    expect(store.listRuns().length).toBe(runsBefore);
    const report = center.getCycleReport(cycle.id);
    expect(report.candidates[0]).toMatchObject({ status: "checks_failed" });
    expect(report.candidates[0]!.gatePassed).toBe(false);
    expect(report.recommendation.candidateKey).toBeUndefined();
    expect(report.timeline.map((e) => e.kind)).toContain("candidate.rejected_by_checks");
    await expect(center.approveProposal(proposal.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("pins the pre-promotion baseline, exposes pass rate / editable score / active content and supports baseline override", async () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "pinned-suite", "基线保护任务集");
    const firstBaseline = await center.runEval({ suiteId: "pinned-suite" });
    expect(firstBaseline.score).toBe(0);
    expect(center.getCycle(cycle.id).baselineRunId).toBe(firstBaseline.id);

    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
      rationale: "fix",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");

    let report = center.getCycleReport(cycle.id);
    expect(report.cycle.baselineRunId).toBe(firstBaseline.id);
    expect(report.baselineMetrics).toMatchObject({ avgScore: 0, editableScore: 0, passRate: 0, fixtureKey: "recorded" });
    const candidate = report.candidates[0]!;
    expect(candidate).toMatchObject({ passRate: 1, fixtureKey: "recorded", activeContent: null, status: "feasible" });
    expect(candidate.editableScore).toBe(1);
    expect(report.issues[0]!.relatedCandidateKeys).toEqual([candidate.key]);

    await center.approveProposal(proposal.id);
    // A baseline run after promotion must not overwrite the pre-promotion baseline.
    const postBaseline = await center.runEval({ suiteId: "pinned-suite" });
    expect(postBaseline.score).toBe(1);
    report = center.getCycleReport(cycle.id);
    expect(report.cycle.baselineRunId).toBe(firstBaseline.id);
    expect(report.baselineMetrics).toMatchObject({ avgScore: 0, editableScore: 0 });
    expect(report.timeline.some((e) => e.kind === "baseline.run" && e.message.includes("保留上线前基线"))).toBe(true);

    // Historical / alternative baseline can be selected for comparison.
    const overridden = center.getCycleReport(cycle.id, { baselineRunId: postBaseline.id });
    expect(overridden.baselineMetrics).toMatchObject({ avgScore: 1, editableScore: 1, passRate: 1 });
    expect(overridden.issues[0]!.baselineHits).toEqual({ failed: 0, total: 1 });
    expect(() => center.getCycleReport(cycle.id, { baselineRunId: "run_missing" })).toThrow(/基线运行不存在/);
  });

  it("resets cycle status after rejecting a proposal and clears the diagnosis link when deleting a diagnosis", async () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "reject-suite", "驳回任务集");
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    expect(center.getCycle(cycle.id).status).toBe("awaiting_approval");
    center.rejectProposal(proposal.id, { reason: "not now" });
    expect(center.getCycle(cycle.id).status).toBe("ready");

    center.deleteDiagnosis(diagId);
    const kept = center.getCycle(cycle.id);
    expect(kept.id).toBe(cycle.id);
    expect(kept.diagnosisId).toBeUndefined();
    expect(kept.suiteId).toBe("reject-suite");
    expect(kept.status).toBe("ready");
    const report = center.getCycleReport(cycle.id);
    expect(report.diagnosis).toBeNull();
    expect(report.suite?.id).toBe("reject-suite");
  });

  it("enforces one suite per cycle, rejects mismatched scenarios and rejects a second suite", () => {
    const { store, center } = setup();
    store.saveDiagnosis(diagnosis());
    const cycle = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle" });
    center.linkCycleDiagnosis(cycle.id, diagId);
    const suite = center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId: "only-suite", name: "唯一任务集" });
    expect(suite.cycleId).toBe(cycle.id);
    expect(() => center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId: "second-suite", name: "第二个" })).toThrow(/已绑定任务集/);
    expect(() =>
      center.createCycleSuiteFromTasks(cycle.id, {
        id: "second-tasks",
        name: "第二任务集",
        scenarioId: "camp",
        tasks,
      }),
    ).toThrow(/已绑定任务集/);

    const cycle2 = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle" });
    expect(() =>
      center.createCycleSuiteFromTasks(cycle2.id, {
        id: "wrong-scenario",
        name: "错场景任务集",
        scenarioId: "other",
        tasks,
      }),
    ).toThrow(/场景与改进循环不一致/);

    // Diagnoses from another scenario cannot be linked to a cycle.
    store.saveDiagnosis(diagnosis({ id: "diag_other", scenarioId: "other" }));
    expect(() => center.linkCycleDiagnosis(cycle2.id, "diag_other")).toThrow(/场景不一致/);
    expect(() => center.createCycle({ scenarioId: "missing", sessionId: "s_cycle" })).toThrow(/场景不存在/);
  });

  it("supports rename, archive, abandon, reopen and delete lifecycle transitions", async () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "life-suite", "生命周期任务集");

    const renamed = center.updateCycleFields(cycle.id, { title: "新标题", goal: "新目标" });
    expect(renamed.title).toBe("新标题");
    expect(renamed.goal).toBe("新目标");
    expect(renamed.events.map((e) => e.kind)).toContain("cycle.updated");

    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    expect(center.getCycle(cycle.id).status).toBe("awaiting_approval");

    const archived = center.archiveCycle(cycle.id);
    expect(archived.status).toBe("archived");
    expect(archived.events.map((e) => e.kind)).toContain("cycle.archived");
    expect(() => center.createCycleSuiteFromDiagnosis(cycle.id)).toThrow(/归档/);
    expect(() => center.createCycleProposal(cycle.id, { kind: "prompt", content: "CAND_GOOD", target: "scenario_prompt", name: "style" })).toThrow(/归档/);
    await expect(center.evaluateProposal(proposal.id)).rejects.toThrow(/归档/);
    await expect(center.approveProposal(proposal.id)).rejects.toThrow(/归档/);
    expect(() => center.rejectProposal(proposal.id)).toThrow(/归档/);
    expect(() => center.startCyclePostCheck(cycle.id)).toThrow(/归档/);

    // Reopening recomputes the status from existing proposals.
    const reopened = center.reopenCycle(cycle.id);
    expect(reopened.status).toBe("awaiting_approval");
    expect(reopened.events.map((e) => e.kind)).toContain("cycle.reopened");

    const abandoned = center.abandonCycle(cycle.id);
    expect(abandoned.status).toBe("abandoned");
    expect(abandoned.events.map((e) => e.kind)).toContain("cycle.abandoned");
    expect(() => center.createCycleProposal(cycle.id, { kind: "prompt", content: "CAND_GOOD", target: "scenario_prompt", name: "style" })).toThrow(/放弃/);
    expect(center.reopenCycle(cycle.id).status).toBe("awaiting_approval");

    // Rejecting the passed proposal brings the open cycle back to ready.
    center.rejectProposal(proposal.id, { reason: "later" });
    expect(center.getCycle(cycle.id).status).toBe("ready");

    center.deleteCycle(cycle.id);
    expect(center.listCycles().map((c) => c.id)).not.toContain(cycle.id);
    expect(() => center.getCycle(cycle.id)).toThrow(/不存在/);
    // Deleting a cycle leaves the diagnosis and suite records intact.
    expect(store.getSuite("life-suite")).toBeDefined();
    expect(store.getDiagnosis(diagId)).toBeDefined();
  });

  it("restores the real cycle status after analysis exits in every state", async () => {
    const { store, center } = setup();
    const draft = center.createCycle({ scenarioId: "camp", sessionId: "s_draft" });
    expect(center.beginCycleAnalysis(draft.id).status).toBe("analyzing");
    center.abortCycleAnalysis(draft.id);
    expect(center.getCycle(draft.id).status).toBe("draft");
    expect(center.getCycle(draft.id).analysisOperationId).toBeUndefined();

    const { cycle: ready, suiteId } = createCycleWithSuite(center, store, "status-suite");
    expect(ready.status).toBe("ready");
    center.beginCycleAnalysis(ready.id);
    center.abortCycleAnalysis(ready.id);
    expect(center.getCycle(ready.id).status).toBe("ready");

    const proposalA = center.createCycleProposal(ready.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    const proposalB = center.createCycleProposal(ready.id, {
      kind: "prompt", target: "scenario_prompt", name: "style-b", content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposalB.id);
    expect(center.getCycle(ready.id).status).toBe("awaiting_approval");
    center.beginCycleAnalysis(ready.id);
    center.abortCycleAnalysis(ready.id);
    expect(center.getCycle(ready.id).status).toBe("awaiting_approval");

    // Promote A while B is still an older passed proposal.
    await center.evaluateProposal(proposalA.id);
    await center.approveProposal(proposalA.id);
    expect(center.getCycle(ready.id).status).toBe("promoted");
    expect(center.getProposal(proposalB.id).status).toBe("passed");
    const pinned = center.getCycle(ready.id).baselineRunId;
    center.beginCycleAnalysis(ready.id);
    expect(center.getCycle(ready.id).status).toBe("analyzing");
    center.abortCycleAnalysis(ready.id);
    expect(center.getCycle(ready.id).status).toBe("promoted");
    const postBaseline = await center.runEval({ suiteId });
    expect(postBaseline.id).not.toBe(pinned);
    expect(center.getCycle(ready.id).baselineRunId).toBe(pinned);
  });

  it("ignores stale analysis callbacks and never reopens an archived cycle", async () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "stale-op-suite");
    store.saveDiagnosis(diagnosis({ id: "diag_stale_0000002" }));
    const first = center.beginCycleAnalysis(cycle.id);
    const firstOp = first.analysisOperationId!;
    expect(firstOp).toBeTruthy();
    const second = center.beginCycleAnalysis(cycle.id);
    const secondOp = second.analysisOperationId!;
    expect(secondOp).not.toBe(firstOp);

    center.abortCycleAnalysis(cycle.id, firstOp);
    expect(center.getCycle(cycle.id).status).toBe("analyzing");
    const staleLinked = center.linkCycleDiagnosis(cycle.id, "diag_stale_0000002", firstOp);
    expect(staleLinked.diagnosisId).toBe(diagId);
    expect(center.getCycle(cycle.id).status).toBe("analyzing");

    const linked = center.linkCycleDiagnosis(cycle.id, "diag_stale_0000002", secondOp);
    expect(linked.diagnosisId).toBe("diag_stale_0000002");
    expect(linked.status).toBe("ready");
    expect(linked.analysisOperationId).toBeUndefined();

    const third = center.beginCycleAnalysis(cycle.id);
    const thirdOp = third.analysisOperationId!;
    center.archiveCycle(cycle.id);
    center.abortCycleAnalysis(cycle.id, thirdOp);
    expect(center.getCycle(cycle.id).status).toBe("archived");
    center.linkCycleDiagnosis(cycle.id, "diag_stale_0000002", thirdOp);
    expect(center.getCycle(cycle.id).status).toBe("archived");
  });

  it("reconciles interrupted analysis, generation stage and evolution markers on startup idempotently", () => {
    const { store, center, restart } = setup();
    const { cycle } = createCycleWithSuite(center, store, "recover-suite");
    store.saveDiagnosis(diagnosis({
      id: "diag_stage_00000001",
      generationStage: { phase: "reflection", message: "生成中", updatedAt: 1 },
    }));
    center.beginCycleAnalysis(cycle.id);
    const evolution: EvolutionRun = {
      id: "evo_interrupted0001",
      suiteId: "recover-suite",
      cycleId: cycle.id,
      mcpMock: false,
      status: "running",
      objective: { metrics: ["task_score"], epsilon: 0.02 },
      budget: { maxGenerations: 1, maxEvalRuns: 4 },
      generation: 0,
      candidates: [{
        id: "cand_eval", parents: [], generation: 0, origin: "seed", kind: "prompt",
        target: "scenario_prompt", name: "style", content: "CAND_GOOD", perTask: {},
        feasible: false, evaluating: true, createdAt: 1,
      }],
      frontier: [],
      stage: { phase: "evaluation", message: "评估中", updatedAt: 1 },
      startedAt: 1,
    };
    store.saveEvolution(evolution);
    const archived = center.createCycle({ scenarioId: "camp", sessionId: "s_arch" });
    center.beginCycleAnalysis(archived.id);
    center.archiveCycle(archived.id);

    const restarted = restart();
    const recoveredCycle = restarted.getCycle(cycle.id);
    expect(recoveredCycle.status).toBe("ready");
    expect(recoveredCycle.analysisOperationId).toBeUndefined();
    expect(recoveredCycle.events.filter((e) => e.kind === "analysis.interrupted")).toHaveLength(1);
    const recoveredEvolution = restarted.getEvolution(evolution.id);
    expect(recoveredEvolution.status).toBe("failed");
    expect(recoveredEvolution.stage).toBeUndefined();
    expect(recoveredEvolution.candidates[0]!.evaluating).toBeUndefined();
    expect(restarted.getDiagnosis("diag_stage_00000001").generationStage).toBeUndefined();
    const archivedCycle = restarted.getCycle(archived.id);
    expect(archivedCycle.status).toBe("archived");
    expect(archivedCycle.analysisOperationId).toBeUndefined();
    expect(archivedCycle.events.some((e) => e.kind === "analysis.interrupted")).toBe(false);

    const eventCount = restarted.getCycle(cycle.id).events.length;
    const second = restart();
    expect(second.getCycle(cycle.id).events).toHaveLength(eventCount);
    expect(second.getCycle(cycle.id).status).toBe("ready");
    expect(second.getEvolution(evolution.id).status).toBe("failed");
  });

  it("cancelling a queued evolution job finalizes the evolution and frees the cycle", async () => {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({ id: "camp", name: "循环场景", model: "mock/mock-1", systemPrompt: "SCN_SYS" });
    scenarios.create({ id: "other", name: "其他场景", model: "mock/mock-1", systemPrompt: "OTHER_SYS" });
    let release: (() => void) | null = null;
    let calls = 0;
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        calls += 1;
        if (calls === 1) {
          return await new Promise<KernelIsolatedRunResult>((resolve) => {
            release = () => resolve(trajectory({ finalText: "BAD" }));
            input.signal?.addEventListener("abort", () => resolve(trajectory({ stopReason: "aborted", error: "评测已取消" })), { once: true });
          });
        }
        const sys = input.promptAppend ?? "";
        return trajectory({ finalText: input.prompt === "T_QUESTION" ? (sys.includes("CAND") ? "GOOD" : "BAD") : (input.prompt ?? "") });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
      resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    });
    const { cycle, suiteId } = createCycleWithSuite(center, store, "queue-evo-suite");
    const blockingJob = center.runEvalAsync({ suiteId });
    await waitUntil(() => calls === 1);
    const started = center.startCycleEvolution(cycle.id, {
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD" }],
      budget: { maxGenerations: 1, maxEvalRuns: 4 },
    });
    expect(started.job.status).toBe("queued");
    expect(center.getCycle(cycle.id).status).toBe("evolving");

    const cancelled = center.cancelJob(started.job.id);
    expect(cancelled.status).toBe("cancelled");
    const evolution = center.getEvolution(started.evolution.id);
    expect(evolution.status).toBe("cancelled");
    expect(evolution.stopReason).toBe("cancelled");
    expect(center.getCycle(cycle.id).status).not.toBe("evolving");
    expect(center.getCycle(cycle.id).events.filter((e) => e.kind === "evolution.finished")).toHaveLength(1);
    expect(center.cancelJob(started.job.id).status).toBe("cancelled");
    expect(center.getCycle(cycle.id).events.filter((e) => e.kind === "evolution.finished")).toHaveLength(1);
    expect(() => center.resumeEvolution(evolution.id)).toThrow(/没有可恢复的候选检查点/);

    // cancelEvolution on another queued evolution takes the same path
    const started2 = center.startCycleEvolution(cycle.id, {
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD" }],
      budget: { maxGenerations: 1, maxEvalRuns: 4 },
    });
    expect(started2.job.status).toBe("queued");
    expect(center.cancelEvolution(started2.evolution.id).status).toBe("cancelled");
    expect(center.getJob(started2.job.id).status).toBe("cancelled");
    expect(center.getCycle(cycle.id).events.filter((e) => e.kind === "evolution.finished")).toHaveLength(2);

    release!();
    await waitJob(center, blockingJob);
    expect(calls).toBe(1);
  });

  it("blocks deleting a cycle while work is in flight and does not resurrect it on late post-check", async () => {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({ id: "camp", name: "循环场景", model: "mock/mock-1", systemPrompt: "SCN_SYS" });
    scenarios.create({ id: "other", name: "其他场景", model: "mock/mock-1", systemPrompt: "OTHER_SYS" });
    let release: (() => void) | null = null;
    let blockNext = false;
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        if (blockNext) {
          blockNext = false;
          return await new Promise<KernelIsolatedRunResult>((resolve) => {
            release = () => resolve(trajectory({ finalText: "BAD" }));
            input.signal?.addEventListener("abort", () => resolve(trajectory({ stopReason: "aborted", error: "评测已取消" })), { once: true });
          });
        }
        const sys = input.promptAppend ?? "";
        return trajectory({ finalText: input.prompt === "T_QUESTION" ? (sys.includes("CAND") ? "GOOD" : "BAD") : (input.prompt ?? "") });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
      resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    });
    const { cycle } = createCycleWithSuite(center, store, "delete-guard-suite");
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    await center.approveProposal(proposal.id);
    const postCheck = center.startCyclePostCheck(cycle.id);
    // Simulate the cycle record disappearing while the post-check runner is still in flight.
    store.deleteCycle(cycle.id);
    const job = await center.waitForJob(postCheck.job.id);
    expect(job.status).toBe("failed");
    expect(store.getCycle(cycle.id)).toBeNull();

    // Active job blocks deletion.
    const { cycle: busy, suiteId: busySuite } = createCycleWithSuite(center, store, "delete-blocked-suite");
    blockNext = true;
    const evalJob = center.runEvalAsync({ suiteId: busySuite });
    await waitUntil(() => release !== null);
    expect(() => center.deleteCycle(busy.id)).toThrow(/进行中/);
    center.cancelJob(evalJob.id);
    await waitJob(center, evalJob);
    await waitUntil(() => {
      try {
        center.deleteCycle(busy.id);
        return true;
      } catch (err) {
        // Already deleted by an earlier poll iteration.
        return err instanceof Error && err.message.includes("不存在");
      }
    });
    expect(store.getCycle(busy.id)).toBeNull();
  });

  it("resumes an evolution whose diagnosis was deleted once checkpoints exist", async () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "resume-diag-suite");
    const baseline = await center.runEval({ suiteId });
    const evolution: EvolutionRun = {
      id: "evo_deleted_diag001",
      scenarioId: "camp",
      suiteId,
      cycleId: cycle.id,
      analysisId: diagId,
      mcpMock: false,
      baselineRunId: baseline.id,
      status: "paused",
      stopReason: "needs_review",
      objective: { metrics: ["task_score"], epsilon: 0.02 },
      budget: { maxGenerations: 0, maxEvalRuns: 1 },
      generation: 0,
      candidates: [{
        id: "cand_checkpoint", parents: [], generation: 0, origin: "seed", kind: "prompt",
        target: "scenario_prompt", name: "style", content: "CAND_GOOD", perTask: {},
        feasible: false, createdAt: 1,
      }],
      frontier: [],
      startedAt: 1,
    };
    store.saveEvolution(evolution);
    center.deleteDiagnosis(diagId);
    expect(store.getDiagnosis(diagId)).toBeNull();
    const resumed = center.resumeEvolution(evolution.id);
    const finished = await center.waitForJob(resumed.job.id);
    expect(finished.status).toBe("completed");
    const done = center.getEvolution(evolution.id);
    expect(done.status).toBe("completed");
    expect(done.candidates).toHaveLength(1);
    expect(done.baselineRunId).toBe(baseline.id);
    expect(store.listRuns()).toHaveLength(1);
  });

  it("treats disabled skills and skill resource changes as environment changes", async () => {
    const disabled: string[] = [];
    const { store, scenarios, center } = setup({ disabledSkills: disabled });
    const { cycle, suiteId } = createCycleWithSuite(center, store, "digest-suite");
    const scenarioSkillDir = scenarios.skillDir("camp");
    mkdirSync(path.join(scenarioSkillDir, "flows", "scripts"), { recursive: true });
    writeFileSync(
      path.join(scenarioSkillDir, "flows", "SKILL.md"),
      "---\nname: flows\ndescription: flows\n---\n\nFLOWS_BODY\n",
      "utf8",
    );
    writeFileSync(path.join(scenarioSkillDir, "flows", "scripts", "run.sh"), "echo v1\n", "utf8");
    await center.runEval({ suiteId });
    expect(center.getCycle(cycle.id).baselineStale).toBeUndefined();

    writeFileSync(path.join(scenarioSkillDir, "flows", "scripts", "run.sh"), "echo v2\n", "utf8");
    expect(center.getCycle(cycle.id).baselineStale).toBe(true);
    writeFileSync(path.join(scenarioSkillDir, "flows", "scripts", "run.sh"), "echo v1\n", "utf8");
    expect(center.getCycle(cycle.id).baselineStale).toBeUndefined();

    disabled.push("flows");
    expect(center.getCycle(cycle.id).baselineStale).toBe(true);
    disabled.length = 0;
    expect(center.getCycle(cycle.id).baselineStale).toBeUndefined();
  });

  it("supports consecutive promotions in one cycle, each against its own working baseline", async () => {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({ id: "camp", name: "循环场景", model: "mock/mock-1", systemPrompt: "SCN_SYS" });
    scenarios.create({ id: "other", name: "其他场景", model: "mock/mock-1", systemPrompt: "OTHER_SYS" });
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        const sys = input.promptAppend ?? "";
        const finalText = sys.includes("LEVEL2") ? "GOOD MORE" : sys.includes("LEVEL1") ? "GOOD" : "BAD";
        return trajectory({ finalText });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
      resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    });
    store.saveDiagnosis(diagnosis());
    const cycle = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle" });
    center.linkCycleDiagnosis(cycle.id, diagId);
    center.createCycleSuiteFromTasks(cycle.id, {
      id: "two-step-suite",
      name: "两步任务集",
      scenarioId: "camp",
      passThreshold: 0.5,
      tasks: [{
        id: "target",
        prompt: "T_QUESTION",
        split: "target",
        checks: [{ type: "contains", value: "GOOD" }, { type: "contains", value: "MORE" }],
      }],
    });
    const suiteId = "two-step-suite";

    // Round 1: baseline 0, proposal A reaches 0.5 → approved.
    const baseline0 = await center.runEval({ suiteId });
    expect(baseline0.score).toBe(0);
    const propA = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "LEVEL1",
    });
    const evaluatedA = await center.evaluateProposal(propA.id);
    expect(evaluatedA.status).toBe("passed");
    expect(evaluatedA.baselineRunId).toBe(baseline0.id);
    await center.approveProposal(propA.id);
    let report = center.getCycleReport(cycle.id);
    expect(report.cycle.status).toBe("promoted");
    expect(report.cycle.baselineRunId).toBe(baseline0.id);
    expect(report.cycle.workingBaselineRunIds).toEqual({});
    expect(report.postCheckBaselineRunId).toBe(baseline0.id);
    expect(report.postCheckBaselineMetrics?.editableScore).toBe(0);

    // Post-check for A.
    const checkA = await center.waitForJob(center.startCyclePostCheck(cycle.id).job.id);
    expect(checkA.status).toBe("completed");
    report = center.getCycleReport(cycle.id);
    const postRunA = report.postCheckRun!;
    expect(postRunA.score).toBe(0.5);
    expect(report.postCheckComparable).toBe(true);

    // Round 2: evaluating B runs a fresh baseline in the promoted environment.
    const propB = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style-b", content: "LEVEL2",
    });
    const evaluatedB = await center.evaluateProposal(propB.id);
    expect(evaluatedB.status).toBe("passed");
    const workingB1 = center.getCycle(cycle.id).workingBaselineRunIds.recorded!;
    expect(workingB1).not.toBe(baseline0.id);
    expect(evaluatedB.baselineRunId).toBe(workingB1);
    expect(center.getCycle(cycle.id).baselineRunId).toBe(baseline0.id);
    report = center.getCycleReport(cycle.id);
    expect(report.candidates.find((c) => c.proposalId === propB.id)?.approvalIssue).toBeUndefined();
    // Older passed proposals keep their own baseline but are no longer approvable.
    expect(report.candidates.find((c) => c.proposalId === propA.id)?.status).toBe("promoted");

    // Explicit same-mode baseline rerun invalidates B until re-evaluation reuses the new baseline.
    const rerunB = await center.runEval({ suiteId });
    expect(rerunB.id).not.toBe(workingB1);
    expect(center.getCycle(cycle.id).workingBaselineRunIds.recorded).toBe(rerunB.id);
    expect(center.getCycle(cycle.id).baselineRunId).toBe(baseline0.id);
    expect(center.getCycleReport(cycle.id).candidates.find((c) => c.proposalId === propB.id)?.approvalIssue).toBe(
      "循环基线已更换，请重新评测候选",
    );
    await expect(center.approveProposal(propB.id)).rejects.toThrow(/循环基线已更换/);
    const reevaluatedB = await center.evaluateProposal(propB.id);
    expect(reevaluatedB.baselineRunId).toBe(rerunB.id);
    expect(reevaluatedB.status).toBe("passed");

    // Promote B: pinned report baseline stays B0, post-check reference switches to B's baseline.
    await center.approveProposal(propB.id);
    report = center.getCycleReport(cycle.id);
    expect(report.cycle.promotedProposalId).toBe(propB.id);
    expect(report.cycle.baselineRunId).toBe(baseline0.id);
    expect(report.cycle.workingBaselineRunIds).toEqual({});
    expect(report.cycle.postPromotionRunId).toBeUndefined();
    expect(report.postCheckRun).toBeNull();
    expect(report.postCheckBaselineRunId).toBe(rerunB.id);
    expect(report.postCheckBaselineMetrics?.editableScore).toBe(0.5);

    const checkB = await center.waitForJob(center.startCyclePostCheck(cycle.id).job.id);
    expect(checkB.status).toBe("completed");
    report = center.getCycleReport(cycle.id);
    expect(report.postCheckRun!.score).toBe(1);
    expect(report.postCheckComparable).toBe(true);
    expect(report.postCheckRun!.id).not.toBe(postRunA.id);
  });

  it("keeps recorded and MCP-mock working baselines independent", async () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "mock-baseline-suite");
    const recordedBase = await center.runEval({ suiteId });
    expect(center.getCycle(cycle.id).workingBaselineRunIds).toEqual({ recorded: recordedBase.id });

    const prop1 = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    const eval1 = await center.evaluateProposal(prop1.id);
    expect(eval1.status).toBe("passed");
    expect(eval1.baselineRunId).toBe(recordedBase.id);

    const prop2 = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style-mock", content: "CAND_GOOD",
    });
    const eval2 = await center.evaluateProposal(prop2.id, { mcpMock: true });
    expect(eval2.status).toBe("passed");
    const mockBase = eval2.baselineRunId!;
    expect(store.getRun(mockBase)?.mcpMock).toBe(true);
    const cycleAfterMock = center.getCycle(cycle.id);
    expect(cycleAfterMock.baselineRunId).toBe(recordedBase.id);
    expect(cycleAfterMock.workingBaselineRunIds).toEqual({ recorded: recordedBase.id, baseline_mock: mockBase });
    let report = center.getCycleReport(cycle.id);
    expect(report.candidates.find((c) => c.proposalId === prop1.id)?.approvalIssue).toBeUndefined();
    expect(report.candidates.find((c) => c.proposalId === prop2.id)?.approvalIssue).toBeUndefined();

    // Replacing the mock baseline leaves the recorded proposal alone and invalidates the mock one.
    const rerunMock = await center.runEval({ suiteId, mcpMock: true });
    expect(rerunMock.mcpMock).toBe(true);
    expect(rerunMock.id).not.toBe(mockBase);
    const cycleAfterRerun = center.getCycle(cycle.id);
    expect(cycleAfterRerun.baselineRunId).toBe(recordedBase.id);
    expect(cycleAfterRerun.workingBaselineRunIds).toEqual({ recorded: recordedBase.id, baseline_mock: rerunMock.id });
    report = center.getCycleReport(cycle.id);
    expect(report.candidates.find((c) => c.proposalId === prop1.id)?.approvalIssue).toBeUndefined();
    expect(report.candidates.find((c) => c.proposalId === prop2.id)?.approvalIssue).toBe("循环基线已更换，请重新评测候选");
    const reevaluated2 = await center.evaluateProposal(prop2.id, { mcpMock: true });
    expect(reevaluated2.status).toBe("passed");
    expect(reevaluated2.baselineRunId).toBe(rerunMock.id);
  });

  it("counts advice per finding and rejects post-check on an unpromoted or missing-suite cycle", async () => {
    const { store, center } = setup();
    const baseFinding = diagnosis().findings[0]!;
    const baseAdvice = {
      id: "adv_1",
      scenarioId: "camp",
      source: { analysisId: diagId, findingId: "f1" },
      layer: "tool" as const,
      category: "mcp_issue",
      finding: "工具参数错误",
      suggestion: "调整工具说明",
      evidence: [],
      status: "open" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    store.saveAdvice(baseAdvice);
    store.saveAdvice({ ...baseAdvice, id: "adv_2", source: { analysisId: diagId } });
    store.saveDiagnosis(
      diagnosis({
        findings: [{ ...baseFinding, category: "mcp" }],
        adviceIds: ["adv_1", "adv_2"],
      }),
    );
    const cycle = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle" });
    center.linkCycleDiagnosis(cycle.id, diagId);
    center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId: "advice-suite", name: "建议任务集" });
    let report = center.getCycleReport(cycle.id);
    expect(report.issues[0]!.adviceCount).toBe(1);
    expect(() => center.startCyclePostCheck(cycle.id)).toThrow(/尚无已晋升提案/);

    // A finding without its own advice link does not inherit the total count.
    store.saveDiagnosis(
      diagnosis({
        id: "diag_cycle0000002",
        findings: [{ ...baseFinding, category: "mcp" }],
        adviceIds: ["adv_2"],
        taskDrafts: tasks.map((task) => ({
          ...task,
          source: { ...task.source!, analysisId: "diag_cycle0000002" },
        })),
      }),
    );
    const cycle2 = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle" });
    center.linkCycleDiagnosis(cycle2.id, "diag_cycle0000002");
    center.createCycleSuiteFromDiagnosis(cycle2.id, { suiteId: "advice-suite-2", name: "建议任务集 2" });
    report = center.getCycleReport(cycle2.id);
    expect(report.issues[0]!.adviceCount).toBe(0);

    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    await center.approveProposal(proposal.id);
    expect(() => center.deleteSuite("advice-suite")).toThrow(/绑定改进循环/);
    // Simulate a missing suite file (manual removal): post-check still fails with a clear message.
    rmSync(path.join(agentHome, "evals", "suites", "advice-suite.json"), { force: true });
    expect(() => center.startCyclePostCheck(cycle.id)).toThrow(/任务集不存在/);
  });

  it("rejects moving a proposal to another cycle's suite and allows edits within its own cycle", async () => {
    const { store, center } = setup();
    const { cycle: cycleA, suiteId: suiteA } = createCycleWithSuite(center, store, "own-suite-a", "A 任务集");
    const cycleB = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle_b", goal: "第二轮" });
    center.createCycleSuiteFromTasks(cycleB.id, { id: "own-suite-b", name: "B 任务集", scenarioId: "camp", tasks });
    const propA = center.createCycleProposal(cycleA.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    expect(() => center.updateProposal(propA.id, { suiteId: "own-suite-b" })).toThrow(/跨改进循环/);
    await expect(center.evaluateProposal(propA.id, { suiteId: "own-suite-b" })).rejects.toThrow(/跨改进循环/);
    expect(() => center.evaluateProposalAsync(propA.id, { suiteId: "own-suite-b" })).toThrow(/跨改进循环/);
    expect(center.getProposal(propA.id).suiteId).toBe(suiteA);
    expect(center.getProposal(propA.id).cycleId).toBe(cycleA.id);
    expect(center.listJobs().some((job) => job.kind === "proposal_evaluate")).toBe(false);

    // Standalone proposals cannot be pulled into a cycle, but can move between standalone suites.
    center.createSuite({ id: "free-a", name: "独立 A", scenarioId: "camp", tasks });
    center.createSuite({ id: "free-b", name: "独立 B", scenarioId: "camp", tasks });
    const freeProp = center.createProposal({
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD", suiteId: "free-a",
    });
    expect(() => center.updateProposal(freeProp.id, { suiteId: suiteA })).toThrow(/跨改进循环/);
    expect(center.updateProposal(freeProp.id, { suiteId: "free-b" }).suiteId).toBe("free-b");

    const edited = center.updateProposal(propA.id, { content: "CAND_GOOD_V2" });
    expect(edited.status).toBe("draft");
    expect(edited.cycleId).toBe(cycleA.id);
  });

  it("refuses to delete a cycle-bound suite until the cycle itself is deleted", () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "bound-suite", "绑定任务集");
    expect(() => center.deleteSuite(suiteId)).toThrow(/绑定改进循环/);
    center.archiveCycle(cycle.id);
    expect(() => center.deleteSuite(suiteId)).toThrow(/绑定改进循环/);
    expect(center.getSuite(suiteId).id).toBe(suiteId);
    center.deleteCycle(cycle.id);
    center.deleteSuite(suiteId);
    expect(() => center.getSuite(suiteId)).toThrow(/不存在/);
  });

  it("blocks replay-selection edits on archived cycles and allows them after reopening", () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "replay-suite", "回放任务集");
    center.updateSuite("replay-suite", {
      id: "replay-suite",
      name: "回放任务集",
      scenarioId: "camp",
      tasks: tasks.map((task) => ({
        ...task,
        mcpReplay: [{ tool: "mcp__crm__get_order", callId: "c1", result: "OK" }],
      })),
    });
    center.archiveCycle(cycle.id);
    const before = center.getSuite("replay-suite").updatedAt;
    expect(() => center.confirmRecordedMcpReplay("replay-suite", "target", ["c1"])).toThrow(/归档/);
    expect(center.listFixtureSets()).toHaveLength(0);
    expect(center.getSuite("replay-suite").updatedAt).toBe(before);
    center.reopenCycle(cycle.id);
    const fixture = center.confirmRecordedMcpReplay("replay-suite", "target", ["c1"]);
    expect(fixture.taskId).toBe("target");
    expect(center.getSuite("replay-suite").updatedAt).toBeGreaterThan(before);
  });

  it("keeps runs referenced by cycles and proposals when pruning and skips pruning on corrupt records", async () => {
    const { store, center } = setup({ maxRuns: 2 });
    const { cycle, suiteId } = createCycleWithSuite(center, store, "prune-suite", "裁剪任务集");
    const baseline = await center.runEval({ suiteId });
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(center.getCycle(cycle.id).baselineRunId).toBe(baseline.id);
    expect(evaluated.evalRunId).toBeDefined();

    const makeRun = (id: string, startedAt: number, status: "completed" | "running"): EvalRun => ({
      id, suiteId, candidate: null, status, startedAt, suiteUpdatedAt: 1, results: [],
    });
    const baseTime = baseline.startedAt + 1000;
    store.saveRun(makeRun("run_free_1", baseTime + 1, "completed"));
    store.saveRun(makeRun("run_free_2", baseTime + 2, "completed"));
    store.saveRun(makeRun("run_free_3", baseTime + 3, "completed"));
    store.saveRun(makeRun("run_old_running", 1, "running"));
    const ids = store.listRuns().map((run) => run.id);
    expect(ids).toEqual(expect.arrayContaining([baseline.id, evaluated.evalRunId!, "run_free_2", "run_free_3", "run_old_running"]));
    expect(ids).not.toContain("run_free_1");
    expect(store.getRun(baseline.id)).not.toBeNull();
    expect(store.getRun(evaluated.evalRunId!)).not.toBeNull();

    writeFileSync(path.join(store.cyclesDir, "broken.json"), "{oops", "utf8");
    store.saveRun(makeRun("run_free_4", baseTime + 4, "completed"));
    expect(store.getRun("run_free_2")).not.toBeNull();
    rmSync(path.join(store.cyclesDir, "broken.json"), { force: true });
    expect(store.pruneRuns(2)).toEqual(["run_free_2"]);
    expect(store.getRun("run_free_3")).not.toBeNull();
    expect(store.getRun(baseline.id)).not.toBeNull();
  });

  it("drops the always-true regex fallback when a real analysis check is added", () => {
    const [draft] = buildDiagnosisTaskDrafts(
      [
        {
          id: "turn-1",
          prompt: "P2_EVAL_QUESTION",
          checks: [{ type: "regex", pattern: "[\\s\\S]+" }],
          expectations: [{ check: { type: "regex", pattern: "[\\s\\S]+" }, source: "import", confirmed: true }],
        },
      ],
      [{ turnIndex: 1, category: "prompt", rootCause: "缺格式约束", evidence: [], confidence: 0.9, expectation: "GOOD" }],
      "diag_test",
      "s_test",
      1,
    );
    expect(draft!.checks).toEqual([{ type: "contains", value: "GOOD", caseSensitive: false }]);
    expect(draft!.expectations).toHaveLength(1);
    expect(draft!.expectations![0]).toMatchObject({ source: "analysis", confirmed: false });

    // Without a real check, no unusable placeholder task is drafted.
    const placeholderOnly = buildDiagnosisTaskDrafts(
      [{ id: "turn-1", prompt: "Q", checks: [{ type: "regex", pattern: "[\\s\\S]+" }] }],
      [{ turnIndex: 1, category: "prompt", rootCause: "缺格式约束", evidence: [], confidence: 0.9 }],
      "diag_test",
      "s_test",
      1,
    );
    expect(placeholderOnly).toEqual([]);
  });

  it("skips diagnosis expectations that are not short literal keywords when drafting tasks", () => {
    const [draft] = buildDiagnosisTaskDrafts(
      [{ id: "turn-1", prompt: "Q", checks: [{ type: "contains", value: "BASE" }] }],
      [
        {
          turnIndex: 1,
          category: "prompt",
          rootCause: "期望过长",
          evidence: [],
          confidence: 0.9,
          expectation: "报告包含 UAT 实际部署 commit、逐报错 14 天趋势对比及 12-28/12-29 偏差与下降原因说明",
        },
        { turnIndex: 1, category: "skill", rootCause: "有效关键词", evidence: [], confidence: 0.9, expectation: "release-20261230" },
      ],
      "diag_test",
      "s_test",
      1,
    );
    expect(draft!.checks).toEqual([
      { type: "contains", value: "BASE" },
      { type: "contains", value: "release-20261230", caseSensitive: false },
    ]);
    expect(draft!.expectations).toHaveLength(1);
    expect(draft!.expectations![0]).toMatchObject({ source: "analysis", confirmed: false });
  });

  it("stores calibration on the task and only auto-confirms expectations when it validates", () => {
    const entries: SessionEntryView[] = [
      { id: "u1", parentId: null, ts: 1, author: "user", blocks: [{ type: "text", text: "Q" }] },
      { id: "a1", parentId: "u1", ts: 2, author: "assistant", blocks: [{ type: "text", text: "旧回答" }] },
    ];
    const task = { id: "turn-1", prompt: "Q", checks: [{ type: "regex" as const, pattern: "[\\s\\S]+" }] };
    const finding = {
      turnIndex: 1, category: "prompt" as const, rootCause: "缺关键词", evidence: [], confidence: 0.9,
      expectation: "GOOD",
    };
    const [valid] = buildDiagnosisTaskDrafts([task], [{ ...finding,
      positiveExample: { finalText: "新回答 GOOD", toolCalls: [] },
    }], "diag_test", "s_test", 1, entries);
    expect(valid!.source).toEqual({ sessionId: "s_test", importedAt: 1, analysisId: "diag_test" });
    expect(valid!.calibration?.negative.finalText).toBe("旧回答");
    expect(valid!.expectations?.[0]).toMatchObject({ source: "analysis", confirmed: true });
    expect(evalCriteriaIssue({ tasks: [valid!] })).toBeUndefined();

    const [invalid] = buildDiagnosisTaskDrafts([task], [{ ...finding,
      positiveExample: { finalText: "新回答没有关键词", toolCalls: [] },
    }], "diag_test", "s_test", 1, entries);
    expect(invalid!.calibration).toBeDefined();
    expect(invalid!.expectations?.[0]).toMatchObject({ source: "analysis", confirmed: false });
    expect(evalCriteriaIssue({ tasks: [invalid!] })).toMatch(/可接受样本未通过/);
  });

  it("normalizes placeholder checks on confirmation and rejects suite edits on archived cycles", () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "placeholder-suite", "占位检查任务集");
    const updated = center.confirmTaskExpectations(suiteId, "target", {
      checks: [{ type: "regex", pattern: "[\\s\\S]+" }, { type: "contains", value: "GOOD" }],
    });
    expect(updated.tasks[0]!.checks).toEqual([{ type: "contains", value: "GOOD" }]);
    expect(updated.tasks[0]!.expectations?.every((e) => e.confirmed && e.source === "user")).toBe(true);
    const withSplit = center.updateSuite(suiteId, {
      id: suiteId,
      name: "占位检查任务集",
      scenarioId: "camp",
      tasks: updated.tasks.map((t) => ({ ...t, split: "regression" as const })),
    });
    expect(withSplit.tasks[0]!.split).toBe("regression");
    expect(() =>
      center.updateSuite(suiteId, { id: suiteId, name: "x", scenarioId: "other", tasks: withSplit.tasks }),
    ).toThrow(/不能更换绑定场景/);
    center.archiveCycle(cycle.id);
    expect(() =>
      center.confirmTaskExpectations(suiteId, "target", { checks: [{ type: "contains", value: "GOOD" }] }),
    ).toThrow(/无法修改任务集/);
    expect(() =>
      center.updateSuite(suiteId, { id: suiteId, name: "x", scenarioId: "camp", tasks: withSplit.tasks }),
    ).toThrow(/无法修改任务集/);
  });

  it("revises checks and calibration witnesses together in one confirmed update without partial writes", async () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "r06-suite", "校准任务集");
    const calibration = {
      positive: { finalText: "GOOD", toolCalls: [] },
      negative: { finalText: "BAD", toolCalls: [] },
    };
    const calibrated = center.confirmTaskExpectations(suiteId, "target", { calibration });
    expect(calibrated.tasks[0]!.calibration).toEqual(calibration);

    // Split-only update keeps valid witnesses and bumps the revision once.
    const revBeforeSplit = calibrated.updatedAt;
    const splitOnly = center.confirmTaskExpectations(suiteId, "target", { split: "regression" });
    expect(splitOnly.tasks[0]!.split).toBe("regression");
    expect(splitOnly.tasks[0]!.calibration).toEqual(calibration);
    expect(splitOnly.updatedAt).toBeGreaterThan(revBeforeSplit);

    // Changing checks while inheriting a now-conflicting witness fails without partial writes.
    const revBeforeConflict = splitOnly.updatedAt;
    expect(() => center.confirmTaskExpectations(suiteId, "target", {
      split: "holdout",
      checks: [{ type: "contains", value: "BAD" }],
    })).toThrow(/已知失败样本也能通过/);
    const afterConflict = store.getSuite(suiteId)!;
    expect(afterConflict.updatedAt).toBe(revBeforeConflict);
    expect(afterConflict.tasks[0]).toMatchObject({ split: "regression", checks: [{ type: "contains", value: "GOOD" }], calibration });

    // Full updateSuite applies the same calibration rule.
    expect(() => center.updateSuite(suiteId, {
      id: suiteId,
      name: "校准任务集",
      scenarioId: "camp",
      tasks: afterConflict.tasks.map((task) => ({ ...task, checks: [{ type: "contains" as const, value: "BAD" }] })),
    })).toThrow(/已知失败样本也能通过/);
    expect(store.getSuite(suiteId)!.tasks[0]!.checks).toEqual([{ type: "contains", value: "GOOD" }]);

    // Baseline exists before the correction; editing the criteria makes it stale.
    await center.runEval({ suiteId });
    expect(center.getCycle(cycle.id).baselineStale).toBeUndefined();

    // Explicitly replacing the witnesses together with the checks validates and confirms in one revision.
    const revBeforeReplace = store.getSuite(suiteId)!.updatedAt;
    const replaced = center.confirmTaskExpectations(suiteId, "target", {
      checks: [{ type: "contains", value: "已退款" }],
      calibration: {
        positive: { finalText: "已退款", toolCalls: [] },
        negative: { finalText: "已取消", toolCalls: [] },
      },
    });
    expect(replaced.updatedAt).toBeGreaterThan(revBeforeReplace);
    expect(replaced.tasks[0]!.checks).toEqual([{ type: "contains", value: "已退款" }]);
    expect(replaced.tasks[0]!.calibration?.positive.finalText).toBe("已退款");
    expect(replaced.tasks[0]!.expectations?.every((e) => e.confirmed && e.source === "user")).toBe(true);
    expect(center.getCycle(cycle.id).baselineStale).toBe(true);

    // Explicit removal of witnesses is allowed when new real checks are supplied.
    const removed = center.confirmTaskExpectations(suiteId, "target", {
      checks: [{ type: "contains", value: "退款" }],
      calibration: null,
    });
    expect(removed.tasks[0]!.calibration).toBeUndefined();
    expect(removed.tasks[0]!.checks).toEqual([{ type: "contains", value: "退款" }]);

    // rootCause=mcp still follows the independent advice path with placeholder checks allowed.
    const mcpTask = center.confirmTaskExpectations(suiteId, "target", {
      rootCause: "mcp",
      checks: [{ type: "regex", pattern: ".*" }],
    });
    expect(mcpTask.tasks[0]!.rootCause).toBe("mcp");
  });

  it("requires a new baseline and evaluation when scenario prompts change", async () => {
    const { store, scenarios, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "environment-suite");
    const baseline = await center.runEval({ suiteId });
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    scenarios.writePrompt("camp", "extra", "Updated scenario guidance");
    const staleReport = center.getCycleReport(cycle.id);
    expect(staleReport.candidates.find((c) => c.proposalId === proposal.id)?.approvalIssue).toMatch(/重新评测/);
    expect(staleReport.recommendation.candidateKey).toBeUndefined();
    expect(staleReport.recommendation.reasons.join("；")).toMatch(/重新评测/);
    await expect(center.approveProposal(proposal.id)).rejects.toThrow(/重新评测/);
    const reevaluated = await center.evaluateProposal(proposal.id);
    expect(reevaluated.baselineRunId).not.toBe(baseline.id);
    expect(reevaluated.status).toBe("passed");
    const freshReport = center.getCycleReport(cycle.id);
    expect(freshReport.candidates.find((c) => c.proposalId === proposal.id)?.approvalIssue).toBeUndefined();
    expect(freshReport.recommendation.candidateKey).toBe(proposal.id);
  });

  it("flags passed proposals in the report when the cycle baseline was replaced", async () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "baseline-change-suite");
    await center.runEval({ suiteId });
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    expect(center.getCycleReport(cycle.id).candidates.find((c) => c.proposalId === proposal.id)?.approvalIssue).toBeUndefined();
    const newerBaseline = await center.runEval({ suiteId });
    const report = center.getCycleReport(cycle.id);
    const candidate = report.candidates.find((c) => c.proposalId === proposal.id)!;
    expect(candidate.approvalIssue).toBe("循环基线已更换，请重新评测候选");
    expect(report.recommendation.candidateKey).toBeUndefined();
    await expect(center.approveProposal(proposal.id)).rejects.toThrow(/循环基线已更换/);
    const reevaluated = await center.evaluateProposal(proposal.id);
    expect(reevaluated.baselineRunId).toBe(newerBaseline.id);
    expect(reevaluated.status).toBe("passed");
    expect(center.getCycleReport(cycle.id).candidates.find((c) => c.proposalId === proposal.id)?.approvalIssue).toBeUndefined();
  });

  it("reuses the locked cycle baseline when evaluating proposals and flags it stale after suite edits", async () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "reuse-suite", "基线复用任务集");
    const baseline = await center.runEval({ suiteId });
    expect(center.getCycle(cycle.id).baselineStale).toBeUndefined();

    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    const runsBefore = store.listRuns().length;
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.baselineRunId).toBe(baseline.id);
    expect(evaluated.baselineScore).toBe(baseline.score);
    // Only the candidate run is added; the fresh locked baseline is reused.
    expect(store.listRuns().length).toBe(runsBefore + 1);

    // Editing task checks marks the locked baseline stale and forces a fresh baseline next time.
    center.confirmTaskExpectations(suiteId, "target", {
      checks: [{ type: "contains", value: "GOOD" }, { type: "contains", value: "OK" }],
    });
    expect(center.getCycle(cycle.id).baselineStale).toBe(true);
    const proposal2 = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style2",
      content: "CAND_GOOD",
    });
    const runsBeforeStale = store.listRuns().length;
    const evaluated2 = await center.evaluateProposal(proposal2.id);
    expect(evaluated2.baselineRunId).not.toBe(baseline.id);
    expect(store.listRuns().length).toBe(runsBeforeStale + 2);
    const refreshed = center.getCycle(cycle.id);
    expect(refreshed.baselineRunId).toBe(evaluated2.baselineRunId);
    expect(refreshed.baselineStale).toBeUndefined();
  });

  it("refreshes cycle status and timeline when a passed proposal is edited", async () => {
    const { store, center } = setup();
    const { cycle } = createCycleWithSuite(center, store, "edit-suite", "编辑提案任务集");
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    await center.evaluateProposal(proposal.id);
    expect(center.getCycle(cycle.id).status).toBe("awaiting_approval");
    const edited = center.updateProposal(proposal.id, { content: "CAND_GOOD edited" });
    expect(edited.status).toBe("draft");
    expect(center.getCycle(cycle.id).status).toBe("ready");
    expect(center.getCycleReport(cycle.id).timeline.map((e) => e.kind)).toContain("proposal.updated");
  });
});

function setupAbortableKernel() {
  const store = new EvalStore({ agentHome, workspace });
  store.init();
  const scenarios = new ScenarioStore({ agentHome });
  scenarios.init();
  scenarios.create({ id: "camp", name: "循环场景", model: "mock/mock-1", systemPrompt: "SCN_SYS" });
  const kernel: EvalCenterKernel = {
    workspace,
    agentHome,
    defaultModel: "mock/mock-1",
    async runIsolated(input) {
      if (input.signal?.aborted) return trajectory({ stopReason: "aborted", error: "评测已取消" });
      return await new Promise<KernelIsolatedRunResult>((resolve) => {
        input.signal?.addEventListener(
          "abort",
          () => resolve(trajectory({ stopReason: "aborted", error: "评测已取消" })),
          { once: true },
        );
      });
    },
  };
  const center = new EvalCenter({
    kernel,
    store,
    scenarios,
    reloadLiveSessions: async () => {},
    refreshScenarioSessions: async () => {},
    resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
  });
  return { store, scenarios, center };
}

describe("async eval jobs", () => {
  it("runEvalAsync records cycle attribution, per-task progress and resultRef", async () => {
    const { center, store } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "job-suite", "异步任务集");
    const job = center.runEvalAsync({ suiteId });
    expect(job).toMatchObject({ kind: "eval_run", cycleId: cycle.id, targetId: suiteId });
    await waitJob(center, job);
    const done = center.getJob(job.id);
    expect(done.status).toBe("completed");
    expect(done.progress).toMatchObject({ done: 1, total: 1 });
    expect(done.resultRef?.kind).toBe("eval_run");
    expect(center.getCycle(cycle.id).baselineRunId).toBe(done.resultRef?.id);
    expect(center.listJobs().some((item) => item.id === job.id)).toBe(true);
  });

  it("evaluateProposalAsync records cycle attribution and completes with a resultRef", async () => {
    const { center, store } = setup();
    const { cycle } = createCycleWithSuite(center, store, "job-prop-suite", "提案任务集");
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
      rationale: "fix",
    });
    const job = center.evaluateProposalAsync(proposal.id);
    expect(job).toMatchObject({ kind: "proposal_evaluate", cycleId: cycle.id, targetId: proposal.id });
    await waitJob(center, job);
    const done = center.getJob(job.id);
    expect(done.status).toBe("completed");
    expect(done.resultRef).toEqual({ kind: "eval_proposal", id: proposal.id });
    expect(center.getProposal(proposal.id).status).toBe("passed");
  });

  it("generateEvalCycleCandidateAsync runs as a cycle_candidate job with staged progress", async () => {
    const { center, store } = setup();
    const { cycle } = createCycleWithSuite(center, store, "job-cand-suite", "候选任务集");
    const job = center.generateEvalCycleCandidateAsync(cycle.id);
    expect(job).toMatchObject({ kind: "cycle_candidate", cycleId: cycle.id, targetId: cycle.id });
    await waitJob(center, job);
    const done = center.getJob(job.id);
    expect(done.status).toBe("completed");
    expect(done.resultRef?.kind).toBe("eval_proposal");
    expect(done.progress?.done).toBe(3);
    expect(center.getProposal(done.resultRef!.id).status).toBe("passed");
  });

  it.each([false, true])("quick-checks one target without publishing evidence (warm baseline: %s)", async (warm) => {
    const calls: KernelIsolatedRunInput[] = [];
    const { center, store } = setup({ isolatedOverride(input) {
      calls.push(input);
      if (input.prompt === "HOLDOUT_CASE" && input.promptAppend?.includes("CAND_GOOD")) return trajectory({ finalText: "BROKEN" });
      return undefined;
    } });
    const { cycle, suiteId } = createCycleWithSuite(center, store, "quick-suite");
    const suite = center.getCycleReport(cycle.id).suite!;
    center.updateSuite(suiteId, { ...suite, tasks: [
      ...suite.tasks,
      { id: "extra", split: "target", prompt: "EXTRA_CASE", checks: [{ type: "contains", value: "EXTRA_CASE" }] },
      { id: "reg", split: "regression", prompt: "REGRESSION_CASE", checks: [{ type: "contains", value: "REGRESSION_CASE" }] },
      { id: "hold", split: "holdout", prompt: "HOLDOUT_CASE", checks: [{ type: "contains", value: "HOLDOUT_CASE" }],
        source: { sessionId: "s_cycle", importedAt: 10 } },
    ] });
    const baseline = warm ? await center.runEval({ suiteId }) : null;
    calls.length = 0;
    const job = await center.waitForJob(center.generateEvalCycleCandidateAsync(cycle.id, { mode: "quick" }).id);
    expect(job.status, job.error).toBe("completed");
    const reflection = calls.find(call => call.prompt.includes("EVAL_REFLECT_REQUEST"))!;
    expect(reflection.prompt).not.toMatch(/REGRESSION_CASE|HOLDOUT_CASE|EXTRA_CASE|回答缺少 GOOD 结论/);
    expect(reflection.timeoutMs).toBe(45_000);
    const evals = calls.filter(call => call !== reflection);
    // Auto progression takes a full working baseline first (all suite tasks); a warm baseline
    // only runs the single quick-check candidate task.
    expect(evals.map(call => [call.prompt, call.timeoutMs])).toEqual(
      warm
        ? [["T_QUESTION", 90_000]]
        : [
            ["T_QUESTION", undefined],
            ["EXTRA_CASE", undefined],
            ["REGRESSION_CASE", undefined],
            ["HOLDOUT_CASE", undefined],
            ["T_QUESTION", 90_000],
          ],
    );
    const proposal = center.getProposal(job.resultRef!.id);
    expect(proposal).toMatchObject({ status: "draft", quickCheck: { taskId: "target", passed: true, baselineScore: 0, candidateScore: 1 } });
    expect(proposal).not.toHaveProperty("evalRunId");
    expect(proposal).not.toHaveProperty("gatePassed");
    // Exactly one published full baseline run; the quick candidate run stays transient.
    expect(store.listRuns()).toHaveLength(1);
    expect(store.listRuns()[0]).toMatchObject({ candidate: null, results: expect.any(Array) });
    expect(store.listRuns()[0]!.results).toHaveLength(4);
    expect(center.getCycle(cycle.id).baselineRunId).toBe(store.listRuns()[0]!.id);
    await expect(center.approveProposal(proposal.id)).rejects.toThrow(/未通过评测门禁/);

    const full = await center.evaluateProposal(proposal.id);
    expect(full.status).toBe("failed");
    expect(full.gateReasons?.join(" ")).toContain("任务 hold 退化");
    const updated = center.updateProposal(proposal.id, { content: "updated" });
    expect(updated.quickCheck).toBeUndefined();
  });

  it("stops a timed-out quick check without creating a proposal or a candidate run", async () => {
    const calls: KernelIsolatedRunInput[] = [];
    const { center, store } = setup({ isolatedOverride(input) {
      calls.push(input);
      if (input.prompt === "T_QUESTION" && input.promptAppend?.includes("CAND_GOOD")) {
        return trajectory({ stopReason: "timeout", error: "评测任务超时" });
      }
      return undefined;
    } });
    const { cycle } = createCycleWithSuite(center, store, "quick-timeout-suite");
    const job = await center.waitForJob(center.generateEvalCycleCandidateAsync(cycle.id, { mode: "quick" }).id);
    expect(job).toMatchObject({ status: "failed", error: expect.stringContaining("超时") });
    expect(calls).toHaveLength(3);
    // The full working baseline run is published; the timed-out quick candidate run is not.
    expect(store.listRuns()).toHaveLength(1);
    expect(store.listRuns()[0]).toMatchObject({ candidate: null });
    expect(store.listProposals()).toEqual([]);
    expect(store.getDiagnosis(diagId)?.generationStage).toBeUndefined();
  });

  it("cancelling an active run aborts the isolated task and leaves the baseline untouched", async () => {
    const { center, store } = setupAbortableKernel();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "job-cancel-suite", "取消任务集");
    const job = center.runEvalAsync({ suiteId });
    await waitUntil(() => center.getJob(job.id).status === "running");
    const cancelled = center.cancelJob(job.id);
    expect(cancelled.status).toBe("cancelled");
    await waitJob(center, job);
    expect(center.getJob(job.id).status).toBe("cancelled");
    expect(store.listRuns()[0]).toMatchObject({ status: "failed", error: "已取消" });
    expect(center.getCycle(cycle.id).baselineRunId).toBeUndefined();
  });

  it("rejects invalid targets synchronously instead of enqueueing failing jobs", () => {
    const { center } = setup();
    const before = center.listJobs().length;
    expect(() => center.runEvalAsync({ suiteId: "missing-suite" })).toThrow(/任务集不存在/);
    expect(() => center.evaluateProposalAsync("prop_missing")).toThrow(/提案不存在/);
    expect(() => center.generateEvalCycleCandidateAsync("cyc_missing")).toThrow(/改进循环不存在/);
    expect(center.listJobs()).toHaveLength(before);
  });

  it("cancelling a proposal evaluation leaves the proposal un-evaluated", async () => {
    const { center, store } = setupAbortableKernel();
    const { cycle } = createCycleWithSuite(center, store, "job-cancel-prop", "取消提案任务集");
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    const job = center.evaluateProposalAsync(proposal.id);
    await waitUntil(() => center.getJob(job.id).status === "running");
    center.cancelJob(job.id);
    await waitJob(center, job);
    expect(center.getJob(job.id).status).toBe("cancelled");
    const latest = center.getProposal(proposal.id);
    expect(latest.status).toBe("draft");
    expect(latest.evalRunId).toBeUndefined();
  });
});

function setupControlledEvolutionKernel(...hangCalls: number[]) {
  const store = new EvalStore({ agentHome, workspace });
  store.init();
  const scenarios = new ScenarioStore({ agentHome });
  scenarios.init();
  scenarios.create({ id: "camp", name: "循环场景", model: "mock/mock-1", systemPrompt: "SCN_SYS" });
  const calls: Array<{ prompt: string; hasSignal: boolean }> = [];
  const kernel: EvalCenterKernel = {
    workspace,
    agentHome,
    defaultModel: "mock/mock-1",
    async runIsolated(input) {
      calls.push({ prompt: input.prompt ?? "", hasSignal: Boolean(input.signal) });
      if (hangCalls.includes(calls.length)) {
        return await new Promise<KernelIsolatedRunResult>((resolve) => {
          input.signal?.addEventListener(
            "abort",
            () => resolve(trajectory({ stopReason: "aborted", error: "评测已取消" })),
            { once: true },
          );
        });
      }
      return trajectory({ finalText: "baseline misses target" });
    },
  };
  const center = new EvalCenter({
    kernel,
    store,
    scenarios,
    reloadLiveSessions: async () => {},
    refreshScenarioSessions: async () => {},
    resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
  });
  return { store, scenarios, center, calls };
}

describe("evolution cancellation", () => {
  it("cancelling an evolution job aborts the in-flight baseline task and frees the job queue", async () => {
    const { center, calls } = setupControlledEvolutionKernel(1);
    center.createSuite({
      id: "evo-cancel-suite",
      name: "取消演化任务集",
      scenarioId: "camp",
      tasks: [
        { id: "t1", prompt: "T_QUESTION", checks: [{ type: "contains", value: "GOOD" }] },
        { id: "t2", prompt: "T_QUESTION", checks: [{ type: "contains", value: "GOOD" }] },
      ],
    });
    const started = center.startEvolution({
      suiteId: "evo-cancel-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD" }],
      budget: { maxGenerations: 1, maxEvalRuns: 4 },
    });
    await waitUntil(() => calls.length === 1);
    expect(calls[0]!.hasSignal).toBe(true);
    center.cancelJob(started.job.id);
    await waitUntil(() => center.getEvolution(started.evolution.id).status === "cancelled", 1500);
    expect(center.getEvolution(started.evolution.id).stopReason).toBe("cancelled");
    // The remaining task in the suite was never started.
    expect(calls).toHaveLength(1);

    const nextJob = center.runEvalAsync({ suiteId: "evo-cancel-suite" });
    await waitUntil(() => center.getJob(nextJob.id).status === "completed", 1500);
    expect(calls).toHaveLength(3); // next baseline ran its two tasks after the cancelled run released the queue
  });

  it("cancelling during candidate evaluation aborts the in-flight candidate run", async () => {
    const { center, calls } = setupControlledEvolutionKernel(2);
    center.createSuite({
      id: "evo-cancel-candidate",
      name: "取消候选演化任务集",
      scenarioId: "camp",
      tasks: [{ id: "t1", prompt: "T_QUESTION", checks: [{ type: "contains", value: "GOOD" }] }],
    });
    const started = center.startEvolution({
      suiteId: "evo-cancel-candidate",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD" }],
      budget: { maxGenerations: 1, maxEvalRuns: 4 },
    });
    await waitUntil(() => calls.length === 2);
    expect(calls[0]!.hasSignal).toBe(true);
    expect(calls[1]!.hasSignal).toBe(true);
    center.cancelJob(started.job.id);
    await waitUntil(() => center.getEvolution(started.evolution.id).status === "cancelled", 1500);
    expect(center.getEvolution(started.evolution.id).stopReason).toBe("cancelled");
    expect(center.getEvolution(started.evolution.id).candidates).toHaveLength(0);
    expect(calls).toHaveLength(2);
  });

  it("cancelling during evolution reflection aborts the in-flight model call", async () => {
    const { center, store, calls } = setupControlledEvolutionKernel(2);
    store.saveDiagnosis(diagnosis());
    center.createSuite({
      id: "evo-cancel-reflect",
      name: "取消反思演化任务集",
      scenarioId: "camp",
      tasks,
    });
    const started = center.startEvolution({
      suiteId: "evo-cancel-reflect",
      analysisId: diagId,
      budget: { maxGenerations: 1, maxEvalRuns: 4, maxReflectionCalls: 2 },
    });
    await waitUntil(() => calls.length === 2);
    expect(calls[0]!.hasSignal).toBe(true);
    expect(calls[1]!.hasSignal).toBe(true);
    expect(calls[1]!.prompt).toContain("REFLECT_REQUEST");
    center.cancelJob(started.job.id);
    await waitUntil(() => center.getEvolution(started.evolution.id).status === "cancelled", 1500);
    expect(center.getEvolution(started.evolution.id).stopReason).toBe("cancelled");
    expect(calls).toHaveLength(2);
  });
});

describe("report baselines and editable score deltas", () => {
  function mixedCycle(center: EvalCenter, store: EvalStore, suiteId: string, swapped = false) {
    store.saveDiagnosis(diagnosis());
    const cycle = center.createCycle({
      scenarioId: "camp",
      sessionId: "s_cycle",
      sessionTitle: "退款咨询",
      goal: "修复输出",
    });
    center.linkCycleDiagnosis(cycle.id, diagId);
    const suiteTasks: EvalSuiteInput["tasks"] = swapped
      ? [
          { id: "mcp-task", prompt: "T_MCP", split: "regression", rootCause: "mcp", checks: [{ type: "contains", value: "NEVER" }] },
          { id: "edit-task", prompt: "T_ANY", split: "regression", rootCause: "skill", checks: [{ type: "contains", value: "T_ANY" }] },
        ]
      : [
          { id: "mcp-task", prompt: "T_MCP", split: "regression", rootCause: "mcp", checks: [{ type: "contains", value: "T_MCP" }] },
          { id: "edit-task", prompt: "T_QUESTION", split: "regression", rootCause: "skill", checks: [{ type: "contains", value: "NEVER" }] },
        ];
    const suite = center.createCycleSuiteFromTasks(cycle.id, {
      id: suiteId,
      name: "混合任务集",
      passThreshold: 0,
      scenarioId: "camp",
      tasks: suiteTasks,
    });
    return { cycle: center.getCycle(cycle.id), suite };
  }

  it("uses editable scores for report candidates, baselines and recommendation across manual and evolution paths", async () => {
    const { store, center } = setup({
      seedReply: JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD", rationale: "seed" }),
      replies: [JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_GOOD", rationale: "same" })],
    });
    const { cycle } = mixedCycle(center, store, "r08-mixed");

    // Manual proposal: MCP task passes, editable task fails in both baseline and candidate.
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    const report = center.getCycleReport(cycle.id);
    expect(report.baselineMetrics).toMatchObject({ avgScore: 0.5, editableScore: 0 });
    const manual = report.candidates.find((c) => c.key === proposal.id)!;
    expect(manual).toMatchObject({ editableScore: 0, baselineScore: 0, evalScore: 0.5 });
    const reasons = report.recommendation.reasons.join("；");
    expect(reasons).toContain("基线 0.00（+0.00）");
    expect(reasons).toContain(`参照运行 ${evaluated.baselineRunId}`);

    // Evolution (unmaterialized, then materialized): the same editable-score comparison applies.
    const { job, evolution: started } = center.startCycleEvolution(cycle.id, {
      budget: { maxGenerations: 1, maxEvalRuns: 6, maxReflectionCalls: 6 },
    });
    await waitJob(center, job);
    const evolution = center.getEvolution(started.id);
    expect(evolution.status).toBe("completed");
    expect(evolution.baselineRunId).toBeDefined();
    const evolutionReport = center.getCycleReport(cycle.id);
    const unmaterialized = evolutionReport.candidates.filter(
      (c) => c.evolutionId === evolution.id && !c.proposalId && c.status === "feasible",
    );
    expect(unmaterialized.length).toBeGreaterThanOrEqual(1);
    for (const candidate of unmaterialized) {
      expect(candidate).toMatchObject({ editableScore: 0, baselineScore: 0, evalScore: 0.5, baselineRunId: evolution.baselineRunId });
    }
    const materialized = center.materializeEvolutionCandidate(evolution.id, unmaterialized[0]!.id);
    const materializedReport = center.getCycleReport(cycle.id);
    const materializedCandidate = materializedReport.candidates.find((c) => c.key === materialized.id)!;
    expect(materializedCandidate).toMatchObject({ editableScore: 0, baselineScore: 0, evalScore: 0.5, baselineRunId: evolution.baselineRunId });
  });

  it("does not turn a full-score baseline into a fake improvement when task scores are swapped", async () => {
    const { store, center } = setup();
    const { cycle } = mixedCycle(center, store, "r08-swapped", true);
    const baseline = await center.runEval({ suiteId: "r08-swapped" });
    expect(baseline).toMatchObject({ score: 0.5, editableScore: 1 });
    const proposal = center.createCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "CAND_GOOD",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    const report = center.getCycleReport(cycle.id);
    expect(report.baselineMetrics).toMatchObject({ avgScore: 0.5, editableScore: 1 });
    const candidate = report.candidates.find((c) => c.key === proposal.id)!;
    expect(candidate).toMatchObject({ editableScore: 1, baselineScore: 1, evalScore: 0.5 });
    const reasons = report.recommendation.reasons.join("；");
    expect(reasons).toContain("基线 1.00（+0.00）");
    expect(reasons).not.toContain("+0.50");
  });

  it("validates explicit historical report baselines without mutating the cycle or its approval evidence", async () => {
    const { store, center } = setup();
    const { cycle, suiteId } = createCycleWithSuite(center, store, "x14-suite", "基线选择任务集");
    const zero = await center.runEval({ suiteId });
    expect(zero.score).toBe(0);
    // A valid zero-score run from the same suite is selectable.
    const zeroReport = center.getCycleReport(cycle.id, { baselineRunId: zero.id });
    expect(zeroReport.baselineMetrics).toMatchObject({ avgScore: 0, editableScore: 0 });
    expect(zeroReport.issues[0]!.baselineHits).toEqual({ failed: 1, total: 1 });

    const craft = (id: string, partial: Partial<EvalRun>): EvalRun => {
      const run: EvalRun = { ...zero, id, ...partial };
      store.saveRun(run);
      return run;
    };
    craft("run_x14_running", { status: "running" });
    craft("run_x14_failed", { status: "failed", error: "boom" });
    craft("run_x14_task_error", { results: zero.results.map((r) => ({ ...r, error: "task boom" })) });
    craft("run_x14_candidate", { candidate: { kind: "prompt", target: "scenario_prompt", name: "style" } });
    craft("run_x14_incomplete", { results: [], scoreVector: {} });
    craft("run_x14_no_score", { score: undefined });
    center.createSuite({
      id: "x14-other-suite",
      name: "其他任务集",
      scenarioId: "camp",
      tasks,
    });
    const otherRun = await center.runEval({ suiteId: "x14-other-suite" });
    const bareCycle = center.createCycle({ scenarioId: "camp", sessionId: "s_cycle" });

    const codeOf = (fn: () => unknown): string | undefined => {
      try {
        fn();
        return undefined;
      } catch (err) {
        return (err as { code?: string }).code;
      }
    };
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_running" }))).toBe("INVALID_STATE");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_failed" }))).toBe("INVALID_STATE");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_task_error" }))).toBe("INVALID_STATE");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_incomplete" }))).toBe("INVALID_STATE");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_no_score" }))).toBe("INVALID_STATE");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_candidate" }))).toBe("NOT_FOUND");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: otherRun.id }))).toBe("NOT_FOUND");
    expect(codeOf(() => center.getCycleReport(cycle.id, { baselineRunId: "run_x14_missing" }))).toBe("NOT_FOUND");
    expect(codeOf(() => center.getCycleReport(bareCycle.id, { baselineRunId: zero.id }))).toBe("NOT_FOUND");

    // Switching the historical baseline never mutates the persisted cycle / working baseline / approval evidence.
    const postBaseline = await center.runEval({ suiteId });
    const persistedBefore = JSON.stringify(store.getCycle(cycle.id));
    const overrideReport = center.getCycleReport(cycle.id, { baselineRunId: postBaseline.id });
    expect(overrideReport.baselineRun?.id).toBe(postBaseline.id);
    expect(JSON.stringify(store.getCycle(cycle.id))).toBe(persistedBefore);

    // Editing the suite changes the revision: the old run remains viewable but yields no current-task hits.
    center.confirmTaskExpectations(suiteId, "target", {
      checks: [{ type: "contains", value: "GOOD" }, { type: "contains", value: "OK" }],
    });
    const editedDefault = center.getCycleReport(cycle.id);
    expect(editedDefault.baselineRun?.id).toBe(postBaseline.id);
    expect(editedDefault.issues[0]!.baselineHits).toBeUndefined();
    const editedOverride = center.getCycleReport(cycle.id, { baselineRunId: zero.id });
    expect(editedOverride.baselineRun?.id).toBe(zero.id);
    expect(editedOverride.baselineMetrics).toMatchObject({ avgScore: 0, editableScore: 0 });
    expect(editedOverride.issues[0]!.baselineHits).toBeUndefined();

    // A missing default baseline still opens the report with missing evidence instead of picking another run.
    const stored = store.getCycle(cycle.id)!;
    store.saveCycle({ ...stored, baselineRunId: "run_x14_missing" });
    const missing = center.getCycleReport(cycle.id);
    expect(missing.baselineRun).toBeNull();
    expect(missing.baselineMetrics).toBeNull();
  });
});
