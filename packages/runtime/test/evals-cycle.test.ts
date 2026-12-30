import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalDiagnosis, EvalJob, EvalSuiteInput, SessionEntryView } from "@reprise-lab/protocol";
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
import type { KernelIsolatedRunResult } from "../src/kernel/sdk.js";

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
}

function setup(options: SetupOptions = {}) {
  const store = new EvalStore({ agentHome, workspace });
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
    async runIsolated(input) {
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
  return { store, scenarios, center };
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
    expect(blockingMechanicalFailures(checks).filter((c) => c.id === "preserves_section" || c.id === "changed_from_active")).toHaveLength(0);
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
    center.deleteSuite("advice-suite");
    expect(() => center.startCyclePostCheck(cycle.id)).toThrow(/任务集不存在/);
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
