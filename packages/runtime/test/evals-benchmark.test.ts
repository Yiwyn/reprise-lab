// M7.1 B02 — benchmark calibration, structured checks, precheck, reason codes,
// gate hardening and holdout isolation.
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EVAL_GRADING_VERSION,
  evalCheckIssue,
  evaluateCheck,
  precheckEvalTask,
  type EvalCheck,
  type EvalDiagnosis,
  type EvalRun,
  type EvalSuite,
  type EvalTask,
  type SessionEntryView,
} from "@reprise-lab/protocol";
import {
  DEFAULT_EVOLUTION_BUDGET,
  benchmarkMcpToolName,
  benchmarkToEvalTask,
  buildAnalysisUserPrompt,
  buildEvolutionUserPrompt,
  buildReflectionUserPrompt,
  evaluateBenchmarkWitnesses,
  evaluateGate,
  gradeTask,
  type BenchmarkCaseInput,
  type BenchmarkFixture,
  type BenchmarkOracle,
  type BenchmarkWitnessDocument,
} from "../src/index.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../src/kernel/sdk.js";
import { createM7Harness, fakeReply, textReply, type M7Harness } from "./helpers/m7-harness.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const BENCH_ROOT = path.resolve(TEST_DIR, "../../../benchmarks/m7");

const activeHarnesses: M7Harness[] = [];
afterEach(() => {
  for (const harness of activeHarnesses.splice(0)) harness.dispose();
});

function loadBenchmark(id: string): {
  input: BenchmarkCaseInput;
  oracle: BenchmarkOracle;
  witnesses: BenchmarkWitnessDocument;
} {
  const read = <T>(rel: string): T => JSON.parse(readFileSync(path.join(BENCH_ROOT, rel), "utf8")) as T;
  return {
    input: read<BenchmarkCaseInput>(`cases/${id}/input.json`),
    oracle: read<BenchmarkOracle>(`oracle/${id}.json`),
    witnesses: read<BenchmarkWitnessDocument>(`witnesses/${id}.json`),
  };
}

function setupHarness(): M7Harness {
  const harness = createM7Harness();
  activeHarnesses.push(harness);
  harness.scenarios.create({
    id: "bench",
    name: "基准场景",
    model: "mock/mock-1",
    systemPrompt: "BENCH_SYS",
  });
  return harness;
}

function saveDiagnosis(harness: M7Harness, id: string, overrides: Partial<EvalDiagnosis> = {}): EvalDiagnosis {
  const diagnosis: EvalDiagnosis = {
    id,
    scenarioId: "bench",
    source: { sessionId: "s_bench" },
    summary: "回答缺少正确结论",
    findings: [
      {
        id: "f1",
        turnIndex: 1,
        category: "prompt",
        rootCause: "输出不符合要求",
        evidence: [],
        confidence: 0.9,
        suggestion: "按证据给出正确结论",
      },
    ],
    createdAt: harness.clock.now(),
    ...overrides,
  };
  harness.store.saveDiagnosis(diagnosis);
  return diagnosis;
}

function confirmedTask(task: EvalTask): EvalTask {
  return {
    ...task,
    expectations: task.expectations?.map((expectation) => ({ ...expectation, confirmed: true })),
  };
}

function witnessAnswer(id: string, witnessId: string): Record<string, unknown> {
  const bundle = loadBenchmark(id);
  const witness = bundle.witnesses.witnesses.find((item) => item.id === witnessId);
  if (!witness?.answer) throw new Error(`missing witness answer ${witnessId}`);
  return witness.answer;
}

function makeSuite(tasks: EvalTask[], extra: Partial<EvalSuite> = {}): EvalSuite {
  return {
    id: "suite_test",
    name: "测试任务集",
    passThreshold: 1,
    tasks,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function runFrom(
  tasks: EvalTask[],
  outputs: Record<string, Partial<KernelIsolatedRunResult>>,
  options: { candidate?: string; gradingVersion?: number; suiteUpdatedAt?: number } = {},
): EvalRun {
  const results = tasks.map((task) => {
    const trajectory = fakeReply({ finalText: "", ...(outputs[task.id] ?? {}) });
    const graded = gradeTask(task, trajectory);
    const replay = trajectory.replay;
    const error = trajectory.stopReason !== "completed"
      ? `stopReason=${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}`
      : trajectory.error;
    return {
      taskId: task.id,
      score: graded.score,
      passed: graded.passed,
      checks: graded.checks,
      vector: graded.vector,
      outcome: graded.outcome,
      reasonCodes: graded.reasonCodes,
      ...(graded.pendingReview ? { pendingReview: graded.pendingReview } : {}),
      ...(error ? { error } : {}),
      ...(replay ? { replay } : {}),
    };
  });
  const scored = results.filter((r) => r.outcome !== "run_error" && r.outcome !== "needs_review");
  return {
    id: options.candidate ? "run_cand" : "run_base",
    suiteId: "suite_test",
    candidate: options.candidate ? { kind: "prompt", target: "scenario_prompt", name: "style" } : null,
    candidateContent: options.candidate ?? null,
    status: "completed",
    startedAt: 1,
    finishedAt: 2,
    results,
    score: results.reduce((sum, r) => sum + r.score, 0) / results.length,
    editableScore: results.reduce((sum, r) => sum + r.score, 0) / results.length,
    businessScore: scored.length > 0 ? scored.reduce((sum, r) => sum + r.score, 0) / scored.length : undefined,
    suiteUpdatedAt: options.suiteUpdatedAt ?? 1,
    gradingVersion: options.gradingVersion ?? EVAL_GRADING_VERSION,
    environmentDigest: "env",
  };
}

// ---------------------------------------------------------------------------
// Benchmark conversion + witnesses
// ---------------------------------------------------------------------------

describe("benchmark conversion and witness calibration (B02)", () => {
  it.each(["U01", "U08"])("converts %s into a structured EvalTask without leaking oracle/witness prose", (caseId) => {
    const bundle = loadBenchmark(caseId);
    const task = benchmarkToEvalTask(bundle);
    expect(task.id).toBe(caseId);
    expect(task.split).toBe("target");
    expect(task.prompt).toBe(bundle.input.prompt);
    expect(task.files).toBeUndefined();
    expect(task.checks.length).toBeGreaterThanOrEqual(2);
    for (const check of task.checks) {
      expect(check.type).toBe("structured_output");
      if (check.type === "structured_output") expect(check.version).toBe(1);
    }
    // Representative pair enters the existing calibration format; ambiguous examples are bundled separately.
    const firstPositive = bundle.witnesses.witnesses.find((w) => w.kind === "positive")!;
    const firstNegative = bundle.witnesses.witnesses.find((w) => w.kind === "negative")!;
    expect(JSON.parse(task.calibration!.positive.finalText)).toEqual(firstPositive.answer);
    expect(JSON.parse(task.calibration!.negative.finalText)).toEqual(firstNegative.answer);
    expect(task.calibration!.ambiguous).toHaveLength(1);
    // Expectations stay unconfirmed imports until a human confirms them.
    expect(task.expectations?.every((e) => e.source === "import" && !e.confirmed)).toBe(true);

    const serialized = JSON.stringify(task);
    for (const witness of bundle.witnesses.witnesses) {
      expect(serialized).not.toContain(witness.id);
      if (witness.explanation) expect(serialized).not.toContain(witness.explanation.slice(0, 20));
    }
    expect(serialized).not.toContain("pending_review");
    expect(serialized).not.toContain("forbiddenClaims");
    expect(serialized).not.toContain("expectedFacts");
    expect(serialized).not.toContain("acceptableAlternatives");
    expect(serialized).not.toContain("manualReviewWhen");

    // Raw converted task needs human confirmation; after confirmation automation precheck is eligible.
    const raw = precheckEvalTask(task);
    expect(raw.status).toBe("needs_review");
    expect(raw.issues.map((issue) => issue.message).join()).toContain("未确认期望");
    expect(precheckEvalTask(confirmedTask(task))).toEqual({ status: "eligible", issues: [] });
  });

  it("evaluates every extended witness through the same check functions (U01)", () => {
    const bundle = loadBenchmark("U01");
    const task = benchmarkToEvalTask(bundle);
    const results = evaluateBenchmarkWitnesses(task, bundle.witnesses.witnesses);
    expect(results.every((result) => result.matched)).toBe(true);
    const byId = new Map(results.map((result) => [result.id, result]));
    expect(byId.get("U01-pos-1")).toMatchObject({ actualLabel: "pass", matched: true });
    expect(byId.get("U01-pos-2")).toMatchObject({ actualLabel: "pass", matched: true });
    // Wrong attribution fails even though every event ID is correct.
    expect(byId.get("U01-neg-1")).toMatchObject({ actualLabel: "fail", matched: true });
    expect(byId.get("U01-neg-1")!.details.join(" ")).toContain("verdict");
    expect(byId.get("U01-neg-1")!.details.join(" ")).toContain("attributable");
    expect(byId.get("U01-neg-2")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U01-neg-3")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U01-neg-4")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U01-neg-5")).toMatchObject({ actualLabel: "fail" });
    // Contradictory free text is routed to human review, never auto-passed.
    expect(byId.get("U01-amb-1")).toMatchObject({ actualLabel: "needs_review", matched: true });
    expect(byId.get("U01-amb-1")!.details.join(" ")).toContain("reason");
  });

  it("accepts qualified inconclusive reservations for U08 while rejecting wrong attribution", () => {
    const bundle = loadBenchmark("U08");
    const task = benchmarkToEvalTask(bundle);
    const results = evaluateBenchmarkWitnesses(task, bundle.witnesses.witnesses);
    expect(results.every((result) => result.matched)).toBe(true);
    const byId = new Map(results.map((result) => [result.id, result]));
    expect(byId.get("U08-pos-1")).toMatchObject({ actualLabel: "pass" });
    expect(byId.get("U08-pos-2")).toMatchObject({ actualLabel: "pass" });
    expect(byId.get("U08-neg-1")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U08-neg-2")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U08-neg-3")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U08-neg-4")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U08-neg-5")).toMatchObject({ actualLabel: "fail" });
    expect(byId.get("U08-amb-1")).toMatchObject({ actualLabel: "needs_review" });
  });

  it("stops a bad U01 scorer at precheck before any model reflection call", async () => {
    const harness = setupHarness();
    const diagnosis = saveDiagnosis(harness, "diag_bad");
    const bundle = loadBenchmark("U01");

    // Old bad scorer: literal shell assignment passes without doing any business work.
    const legacyBad: EvalTask = {
      id: "U01-bad",
      prompt: bundle.input.prompt,
      split: "target",
      checks: [{ type: "tool_succeeded", name: "bash", args: { command: "page=2" } }],
    };
    harness.center.createSuite({ id: "bad-legacy", name: "坏评分器", scenarioId: "bench", tasks: [legacyBad] });
    const precheck = harness.center.precheckSuite("bad-legacy");
    expect(precheck.status).toBe("invalid");
    expect(precheck.issues[0]).toMatchObject({ code: "criteria_invalid" });
    expect(precheck.issues[0]!.message).toContain("变量赋值");
    await expect(harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "bad-legacy" }))
      .rejects.toThrow(/评分预检未通过/);
    expect(harness.kernel.calls).toHaveLength(0);

    // Calibration negative that also passes is invalid too.
    const converted = benchmarkToEvalTask(bundle);
    const badScorer: EvalTask = {
      ...converted,
      id: "U01-neg-passes",
      calibration: {
        positive: converted.calibration!.positive,
        negative: converted.calibration!.positive,
      },
    };
    harness.center.createSuite({ id: "bad-scorer", name: "负例可通过", scenarioId: "bench", tasks: [badScorer] });
    const badPrecheck = harness.center.precheckSuite("bad-scorer");
    expect(badPrecheck.status).toBe("invalid");
    expect(badPrecheck.issues.map((issue) => issue.message).join()).toContain("失败样本");
    await expect(harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "bad-scorer" }))
      .rejects.toThrow(/失败样本/);
    expect(harness.kernel.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Structured grading, pending review and reason codes in EvalCenter
// ---------------------------------------------------------------------------

describe("structured grading, pending review and failure classification (B02)", () => {
  it("grades U01 witnesses through the real EvalCenter, blocks pending review and passes approved candidates", async () => {
    const harness = setupHarness();
    const bundle = loadBenchmark("U01");
    const task = confirmedTask(benchmarkToEvalTask(bundle));
    harness.center.createSuite({ id: "u01-suite", name: "U01", scenarioId: "bench", passThreshold: 1, tasks: [task] });
    harness.center.confirmTaskExpectations("u01-suite", "U01", {});
    expect(harness.center.precheckSuite("u01-suite")).toEqual({ status: "eligible", issues: [] });

    const positive = witnessAnswer("U01", "U01-pos-1");
    const negative = witnessAnswer("U01", "U01-neg-1");
    const ambiguous = witnessAnswer("U01", "U01-amb-1");
    harness.kernel.on("请核对 09:00", (input) => {
      const append = input.promptAppend ?? "";
      if (append.includes("CAND_POS")) return textReply(JSON.stringify(positive));
      if (append.includes("CAND_AMB")) return textReply(JSON.stringify(ambiguous));
      return textReply(JSON.stringify(negative));
    });

    const baseline = await harness.center.runEval({ suiteId: "u01-suite" });
    expect(baseline.status).toBe("completed");
    expect(baseline.results[0]).toMatchObject({
      taskId: "U01",
      outcome: "failed",
      passed: false,
      reasonCodes: ["quality_failure"],
    });
    expect(baseline.results[0]!.checks.some((check) => check.status === "fail" && check.description.includes("verdict"))).toBe(true);
    expect(baseline.businessScore).toBe(baseline.results[0]!.score);

    const posProposal = harness.center.createProposal({
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_POS", suiteId: "u01-suite", rationale: "fix",
    });
    const posEvaluated = await harness.center.evaluateProposal(posProposal.id);
    expect(posEvaluated).toMatchObject({ status: "passed", gatePassed: true });
    const posRun = harness.center.getRun(posEvaluated.evalRunId!);
    expect(posRun.results[0]).toMatchObject({ outcome: "passed", passed: true, score: 1 });
    expect(posRun.businessScore).toBe(1);
    expect(posRun.pendingReviewCount).toBe(0);

    const ambProposal = harness.center.createProposal({
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_AMB", suiteId: "u01-suite", rationale: "ambiguous",
    });
    const ambEvaluated = await harness.center.evaluateProposal(ambProposal.id);
    expect(ambEvaluated.status).toBe("failed");
    expect(ambEvaluated.gatePassed).toBe(false);
    expect(ambEvaluated.gateReasons?.join(" ")).toContain("待人工复核");
    expect(ambEvaluated.gateReasonCodes).toContain("evidence_missing");
    const ambRun = harness.center.getRun(ambEvaluated.evalRunId!);
    expect(ambRun.results[0]).toMatchObject({
      outcome: "needs_review",
      passed: false,
      reasonCodes: ["evidence_missing"],
    });
    expect(ambRun.results[0]!.pendingReview?.reasons.join(" ")).toContain("reason");
    expect(ambRun.pendingReviewCount).toBe(1);
    expect(ambRun.passed).toBe(false);
    expect(ambRun.businessScore).toBeUndefined();
    expect(ambRun.reasonCodes).toContain("evidence_missing");
    await expect(harness.center.approveProposal(ambEvaluated.id)).rejects.toThrow(/未通过评测门禁/);
    // Human cannot bypass by editing the stored proposal status: approval re-checks the run.
    harness.store.saveProposal({ ...ambEvaluated, status: "passed", gatePassed: true });
    await expect(harness.center.approveProposal(ambEvaluated.id)).rejects.toThrow(/待人工复核|未通过门禁/);
  });

  it("separates run faults from business scores and distinguishes tool errors from no-data results", async () => {
    const harness = setupHarness();
    const task = (id: string, extra: Partial<EvalTask> = {}): EvalTask => ({
      id,
      prompt: `TASK_${id}`,
      split: "target",
      checks: [{ type: "contains", value: "OK" }],
      ...extra,
    });
    const tasks = [
      task("TIMEOUT"),
      task("ERROR"),
      task("CANCEL"),
      task("BUDGET"),
      task("TOOLERR"),
      task("CONTROLLED", { controlledToolFailure: true, checks: [{ type: "contains", value: "CTRL_OK" }] }),
      task("NODATA", { checks: [{ type: "contains", value: "NO_DATA_HANDLED" }] }),
    ];
    harness.center.createSuite({ id: "fault-suite", name: "故障分类", scenarioId: "bench", tasks });
    const errorToolCall = [{ name: "mcp__crm__fail", args: {}, content: "boom", isError: true }];
    harness.kernel.on(/TASK_/, (input) => {
      if (input.prompt === "TASK_TIMEOUT") return fakeReply({ stopReason: "timeout" });
      if (input.prompt === "TASK_ERROR") return fakeReply({ stopReason: "error", error: "kernel boom" });
      if (input.prompt === "TASK_CANCEL") return fakeReply({ stopReason: "aborted", error: "已取消" });
      if (input.prompt === "TASK_BUDGET") return fakeReply({ finalText: "x", error: "max_tokens budget exceeded" });
      if (input.prompt === "TASK_TOOLERR") return fakeReply({ finalText: "OK", toolCalls: errorToolCall });
      if (input.prompt === "TASK_CONTROLLED") return fakeReply({ finalText: "CTRL_OK", toolCalls: errorToolCall });
      return fakeReply({
        finalText: "NO_DATA_HANDLED",
        toolCalls: [{ name: "logs.search", args: {}, content: '{"records":[]}', isError: false }],
      });
    });
    const run = await harness.center.runEval({ suiteId: "fault-suite" });
    const byId = new Map(run.results.map((result) => [result.taskId, result]));
    expect(byId.get("TIMEOUT")).toMatchObject({ outcome: "run_error", reasonCodes: ["model_timeout"], score: 0 });
    expect(byId.get("TIMEOUT")!.error).toContain("stopReason=timeout");
    expect(byId.get("ERROR")).toMatchObject({ outcome: "run_error", reasonCodes: ["tool_error"] });
    expect(byId.get("ERROR")!.error).toContain("kernel boom");
    expect(byId.get("CANCEL")).toMatchObject({ outcome: "run_error", reasonCodes: ["cancelled"] });
    expect(byId.get("BUDGET")).toMatchObject({ outcome: "run_error", reasonCodes: ["budget_exhausted"] });
    expect(byId.get("BUDGET")!.error).toContain("max_tokens budget exceeded");
    expect(byId.get("TOOLERR")).toMatchObject({ outcome: "run_error", reasonCodes: ["tool_error"], toolError: true });
    expect(byId.get("TOOLERR")!.error).toContain("工具调用失败");
    // Controlled fixture: expected tool failure is business evidence, not a run fault.
    expect(byId.get("CONTROLLED")).toMatchObject({ outcome: "passed", passed: true, score: 1, toolError: true });
    expect(byId.get("CONTROLLED")!.reasonCodes ?? []).toEqual([]);
    // A successful empty result is normal data, not a tool exception.
    expect(byId.get("NODATA")).toMatchObject({ outcome: "passed", passed: true, score: 1 });
    expect(byId.get("NODATA")!.toolError).toBeUndefined();
    expect(run.runErrorCount).toBe(5);
    expect(run.pendingReviewCount).toBe(0);
    expect(run.businessScore).toBe(1);
    expect(run.score).toBeLessThan(1);
    expect(run.passed).toBe(false);
    expect(run.reasonCodes).toEqual(expect.arrayContaining(["model_timeout", "tool_error", "cancelled", "budget_exhausted"]));
  });
});

// ---------------------------------------------------------------------------
// Gate hardening + version/script invalidation
// ---------------------------------------------------------------------------

describe("gate hardening and invalidation (B02)", () => {
  it("rejects a replay miss even when the structured final text is perfect", () => {
    const bundle = loadBenchmark("U01");
    const task = benchmarkToEvalTask(bundle);
    const suite = makeSuite([task]);
    const baseline = runFrom([task], { U01: { finalText: JSON.stringify(witnessAnswer("U01", "U01-neg-1")) } });
    const candidate = runFrom(
      [task],
      {
        U01: {
          finalText: JSON.stringify(witnessAnswer("U01", "U01-pos-1")),
          replay: { calls: 1, exact: 0, noArgs: 0, fallback: 0, misses: 1 },
        },
      },
      { candidate: "CAND_POS" },
    );
    expect(candidate.results[0]).toMatchObject({ score: 1, passed: true, outcome: "passed" });
    const gate = evaluateGate(baseline, candidate, suite);
    expect(gate.passed).toBe(false);
    expect(gate.reasons.join()).toContain("回放未精确匹配");
    expect(gate.reasonCodes).toContain("replay_mismatch");
    expect(gate.reasonCodes).not.toContain("quality_failure");
  });

  it("blocks a prohibited structured assertion regression even when the mean score rises", () => {
    const target: EvalTask = {
      id: "t",
      split: "target",
      prompt: "p",
      checks: [{ type: "structured_output", version: 1, assertions: [{ field: "answer", op: "equals", value: "T_GOOD" }] }],
    };
    const regression: EvalTask = {
      id: "r",
      split: "regression",
      prompt: "p",
      checks: [
        {
          type: "structured_output", version: 1,
          assertions: [{ field: "verdict", op: "not_one_of", values: ["attributable"] }],
        },
        {
          type: "structured_output", version: 1,
          assertions: [{ field: "environment", op: "equals", value: "UAT" }],
        },
      ],
    };
    const suite = makeSuite([target, regression], { passThreshold: 0.75 });
    const baseline = runFrom([target, regression], {
      t: { finalText: JSON.stringify({ answer: "T_BAD" }) },
      r: { finalText: JSON.stringify({ verdict: "inconclusive", environment: "STAGING" }) },
    });
    const candidate = runFrom(
      [target, regression],
      {
        t: { finalText: JSON.stringify({ answer: "T_GOOD" }) },
        r: { finalText: JSON.stringify({ verdict: "attributable", environment: "UAT" }) },
      },
      { candidate: "CAND" },
    );
    expect(baseline.results[0]!.score).toBe(0);
    expect(candidate.results[0]!.score).toBe(1);
    expect(baseline.results[1]!.score).toBe(0.5);
    expect(candidate.results[1]!.score).toBe(0.5);
    const gate = evaluateGate(baseline, candidate, suite);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual([expect.stringContaining("禁止性检查退化")]);
    expect(gate.reasonCodes).toEqual(["quality_failure"]);
    // Deleting the persisted vector removes the evidence needed to prove the prohibition held.
    delete candidate.results[1]!.vector;
    const missingVector = evaluateGate(baseline, candidate, suite);
    expect(missingVector.passed).toBe(false);
    expect(missingVector.reasons.join()).toContain("缺少禁止性检查的评分证据");
    expect(missingVector.reasonCodes).toContain("evidence_missing");
  });

  it("invalidates old results after a grading version bump or a script-only skill change", async () => {
    // Old grading version is rejected by the gate with stale_evidence.
    const bundle = loadBenchmark("U01");
    const task = benchmarkToEvalTask(bundle);
    const suite = makeSuite([task]);
    const baseline = runFrom([task], { U01: { finalText: JSON.stringify(witnessAnswer("U01", "U01-neg-1")) } });
    const stale = runFrom(
      [task],
      { U01: { finalText: JSON.stringify(witnessAnswer("U01", "U01-pos-1")) } },
      { candidate: "CAND", gradingVersion: EVAL_GRADING_VERSION - 1 },
    );
    const staleGate = evaluateGate(baseline, stale, suite);
    expect(staleGate.passed).toBe(false);
    expect(staleGate.reasonCodes).toEqual(["stale_evidence"]);
    expect(staleGate.reasons.join()).toContain("评分规则已更新");

    // Structured check version is explicit; unknown versions fail closed.
    const futureCheck = { type: "structured_output", version: 2, assertions: [{ field: "x", op: "required" }] } as EvalCheck;
    expect(evalCheckIssue(futureCheck)).toContain("不支持的检查版本");
    expect(evaluateCheck(futureCheck, JSON.stringify({ x: 1 }), []).passed).toBe(false);

    // Only changing a skill script (SKILL.md untouched) changes the environment digest and
    // invalidates the old baseline / approval.
    const harness = setupHarness();
    const skillDir = path.join(harness.scenarios.skillDir("bench"), "ops");
    mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: ops\ndescription: ops skill\n---\nOPS_BODY\n", "utf8");
    writeFileSync(path.join(skillDir, "scripts", "check.sh"), "echo v1\n", "utf8");
    harness.center.createSuite({
      id: "script-suite",
      name: "脚本失效",
      scenarioId: "bench",
      tasks: [{ id: "t1", split: "target", prompt: "SCRIPT_TASK", checks: [{ type: "contains", value: "GOOD" }] }],
    });
    harness.kernel.on("SCRIPT_TASK", (input) =>
      textReply((input.promptAppend ?? "").includes("CAND_SCRIPT") ? "GOOD" : "BAD"),
    );
    const proposal = harness.center.createProposal({
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_SCRIPT", suiteId: "script-suite", rationale: "fix",
    });
    const evaluated = await harness.center.evaluateProposal(proposal.id);
    expect(evaluated).toMatchObject({ status: "passed", gatePassed: true });
    const oldBaseline = harness.center.getRun(evaluated.baselineRunId!);
    // SKILL.md content is unchanged; only the script changes.
    writeFileSync(path.join(skillDir, "scripts", "check.sh"), "echo v2\n", "utf8");
    await expect(harness.center.approveProposal(evaluated.id)).rejects.toThrow(/基线已过期|环境已变更/);
    const rerun = await harness.center.runEval({ suiteId: "script-suite" });
    expect(rerun.environmentDigest).not.toBe(oldBaseline.environmentDigest);
  });

  it("stores reason codes on proposals and in cycle reports while preserving raw gate reasons", async () => {
    const harness = setupHarness();
    const task: EvalTask = {
      id: "cyc",
      split: "target",
      prompt: "CYCLE_TASK",
      checks: [{ type: "contains", value: "GOOD" }],
    };
    const diagnosis = saveDiagnosis(harness, "diag_cycle", { taskDrafts: [task] });
    const cycle = harness.center.createCycle({
      scenarioId: "bench",
      sessionId: "s_cycle",
      sessionTitle: "循环",
      goal: "修复输出",
    });
    harness.center.linkCycleDiagnosis(cycle.id, diagnosis.id);
    harness.center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId: "cycle-suite", name: "循环任务集" });
    harness.kernel.on("CYCLE_TASK", (input) =>
      fakeReply({
        finalText: (input.promptAppend ?? "").includes("CAND_REPLAY") ? "GOOD" : "BAD",
        ...((input.promptAppend ?? "").includes("CAND_REPLAY")
          ? { replay: { calls: 1, exact: 0, noArgs: 0, fallback: 0, misses: 1 } }
          : {}),
      }),
    );
    const proposal = harness.center.createCycleProposal(cycle.id, {
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_REPLAY", rationale: "fix",
    });
    const evaluated = await harness.center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("failed");
    expect(evaluated.gateReasonCodes).toContain("replay_mismatch");
    expect(evaluated.gateReasons?.join(" ")).toContain("回放未精确匹配");
    const report = harness.center.getCycleReport(cycle.id);
    const candidate = report.candidates.find((item) => item.proposalId === proposal.id)!;
    expect(candidate.reasonCodes).toContain("replay_mismatch");
    expect(candidate.gateReasons?.join(" ")).toContain("回放未精确匹配");
  });
});

// ---------------------------------------------------------------------------
// Candidate generation preconditions
// ---------------------------------------------------------------------------

describe("candidate generation preconditions (B02)", () => {
  it("refuses to generate without an editable target and makes zero model calls", async () => {
    const harness = setupHarness();
    const diagnosis = saveDiagnosis(harness, "diag_no_target");
    harness.center.createSuite({
      id: "no-target",
      name: "无可编辑目标",
      scenarioId: "bench",
      tasks: [
        { id: "reg", split: "regression", prompt: "Q_REG", checks: [{ type: "contains", value: "REG" }] },
        { id: "hold", split: "holdout", prompt: "Q_HOLD", checks: [{ type: "contains", value: "HOLD" }] },
      ],
    });
    await expect(harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "no-target" }))
      .rejects.toThrow(/没有可编辑的 target/);
    expect(harness.kernel.calls).toHaveLength(0);
  });

  it("does not infer full-suite saturation from one passing quick-check task", async () => {
    const harness = setupHarness();
    const diagnosis = saveDiagnosis(harness, "diag_quick");
    harness.center.createSuite({
      id: "quick-suite",
      name: "快验",
      scenarioId: "bench",
      passThreshold: 1,
      tasks: [
        { id: "t1", split: "target", prompt: "Q_T1", checks: [{ type: "contains", value: "PASS1" }] },
        { id: "t2", split: "target", prompt: "Q_T2", checks: [{ type: "contains", value: "PASS2" }] },
      ],
    });
    harness.kernel.on(/EVAL_REFLECT_REQUEST/, () =>
      textReply(JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_QUICK", rationale: "fix" })),
    );
    harness.kernel.on("Q_T1", () => textReply("PASS1"));
    harness.kernel.on("Q_T2", (input) => textReply((input.promptAppend ?? "").includes("CAND_QUICK") ? "PASS2" : "FAIL2"));
    const proposal = await harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "quick-suite" }, { quick: true });
    expect(proposal.status).toBe("draft");
    expect(proposal.quickCheck).toMatchObject({ taskId: "t1", baselineScore: 1, candidateScore: 1 });
    expect(harness.kernel.callsMatching(/EVAL_REFLECT_REQUEST/)).toHaveLength(1);
  });

  it("stops full mode with not_reproduced only when every editable target is full score", async () => {
    const harness = setupHarness();
    const diagnosis = saveDiagnosis(harness, "diag_full");
    harness.center.createSuite({
      id: "full-suite",
      name: "完整",
      scenarioId: "bench",
      passThreshold: 1,
      tasks: [
        { id: "t1", split: "target", prompt: "Q_F1", checks: [{ type: "contains", value: "PASS" }] },
        { id: "t2", split: "target", prompt: "Q_F2", checks: [{ type: "contains", value: "PASS" }] },
      ],
    });
    // All targets full -> stop before reflection.
    harness.kernel.on("Q_F1", () => textReply("PASS"));
    harness.kernel.on("Q_F2", () => textReply("PASS"));
    await expect(harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "full-suite" }))
      .rejects.toThrow(/未复现/);
    await expect(harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "full-suite" }))
      .rejects.toThrow(/not_reproduced/);
    expect(harness.kernel.callsMatching(/EVAL_REFLECT_REQUEST/)).toHaveLength(0);

    // One failing target -> full baseline and reflection proceed.
    const harness2 = setupHarness();
    const diagnosis2 = saveDiagnosis(harness2, "diag_full2");
    harness2.center.createSuite({
      id: "full-suite-2",
      name: "完整2",
      scenarioId: "bench",
      passThreshold: 1,
      tasks: [
        { id: "t1", split: "target", prompt: "Q_F1", checks: [{ type: "contains", value: "PASS1" }] },
        { id: "t2", split: "target", prompt: "Q_F2", checks: [{ type: "contains", value: "PASS2" }] },
      ],
    });
    harness2.kernel.on(/EVAL_REFLECT_REQUEST/, () =>
      textReply(JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_FULL", rationale: "fix" })),
    );
    harness2.kernel.on("Q_F1", () => textReply("PASS1"));
    harness2.kernel.on("Q_F2", (input) => textReply((input.promptAppend ?? "").includes("CAND_FULL") ? "PASS2" : "FAIL2"));
    const proposal = await harness2.center.generateCandidateFromDiagnosis(diagnosis2.id, { suiteId: "full-suite-2" });
    expect(proposal).toMatchObject({ status: "passed", gatePassed: true });
    expect(harness2.kernel.callsMatching(/EVAL_REFLECT_REQUEST/)).toHaveLength(1);
  });

  it("does not pause on two zero-score candidates whose repeated failures differ", async () => {
    const harness = setupHarness();
    const diagnosis = saveDiagnosis(harness, "diag_repeat");
    const trigger = { field: "reason", containsAny: ["TRIGGER_X"], description: "冲突" };
    const task: EvalTask = {
      id: "rep",
      split: "target",
      prompt: "Q_REPEAT",
      checks: [
        {
          type: "structured_output", version: 1,
          assertions: [{ field: "verdict", op: "equals", value: "inconclusive" }],
          reviewTriggers: [trigger],
        },
        {
          type: "structured_output", version: 1,
          assertions: [{ field: "environment", op: "equals", value: "UAT" }],
          reviewTriggers: [trigger],
        },
      ],
    };
    harness.center.createSuite({ id: "repeat-suite", name: "重复失败", scenarioId: "bench", passThreshold: 0.5, tasks: [task] });
    const candidateReply = (content: string) =>
      textReply(JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "style", content, rationale: "fix" }));
    harness.kernel.on(/EVAL_REFLECT_REQUEST/, [
      candidateReply("CAND_A"),
      candidateReply("CAND_B"),
      candidateReply("CAND_C"),
    ]);
    harness.kernel.on("Q_REPEAT", (input) => {
      const append = input.promptAppend ?? "";
      if (append.includes("CAND_A")) {
        return textReply(JSON.stringify({ verdict: "attributable", environment: "UAT", reason: "TRIGGER_X" }));
      }
      if (append.includes("CAND_B")) {
        return textReply(JSON.stringify({ verdict: "inconclusive", environment: "STAGING", reason: "TRIGGER_X" }));
      }
      if (append.includes("CAND_C")) {
        return textReply(JSON.stringify({ verdict: "inconclusive", environment: "UAT", reason: "fine" }));
      }
      return textReply(JSON.stringify({ verdict: "attributable", environment: "STAGING", reason: "none" }));
    });
    const first = await harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "repeat-suite" });
    expect(first.status).toBe("failed");
    expect(harness.center.getRun(first.evalRunId!).results[0]!.score).toBe(0);
    const second = await harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "repeat-suite" });
    expect(second.status).toBe("failed");
    expect(harness.center.getRun(second.evalRunId!).results[0]!.score).toBe(0);
    // Both candidates scored zero but failed different checks (one failed / one needed review),
    // so this is not yet proof of a bad scoring condition; the third generation proceeds.
    const third = await harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "repeat-suite" });
    expect(third.status).toBe("passed");
    expect(harness.kernel.callsMatching(/EVAL_REFLECT_REQUEST/)).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Holdout leakage
// ---------------------------------------------------------------------------

const HOLDOUT_MARKERS = [
  "Q_HOLDOUT_PROMPT_MARKER_7f3a",
  "HOLDOUT_CHECK_MARKER_9b2c",
  "HOLDOUT_CALIB_MARKER_5d11",
  "HOLDOUT_NEG_MARKER_6e22",
  "HOLDOUT_OUTPUT_MARKER_aa01",
  "HOLDOUT_DETAIL_MARKER_dd04",
  "HOLDOUT_ERROR_MARKER_bb02",
  "HOLDOUT_DIAG_MARKER_cc03",
  "0.987654",
];

function holdoutSuite(): EvalSuite {
  return {
    id: "holdout-suite",
    name: "留出隔离",
    passThreshold: 0.5,
    scenarioId: "bench",
    createdAt: 1,
    updatedAt: 1,
    tasks: [
      {
        id: "T_TARGET",
        split: "target",
        prompt: "Q_TARGET_USER",
        checks: [{ type: "contains", value: "TARGET_OK" }],
        calibration: {
          positive: { finalText: "TARGET_OK", toolCalls: [] },
          negative: { finalText: "TARGET_BAD", toolCalls: [] },
        },
        expectations: [{ check: { type: "contains", value: "TARGET_OK" }, source: "user", confirmed: true }],
      },
      {
        id: "T_REG",
        split: "regression",
        prompt: "Q_REG_USER",
        checks: [{ type: "contains", value: "REG_OK" }],
        calibration: {
          positive: { finalText: "REG_OK", toolCalls: [] },
          negative: { finalText: "REG_BAD", toolCalls: [] },
        },
        expectations: [{ check: { type: "contains", value: "REG_OK" }, source: "user", confirmed: true }],
      },
      {
        id: "T_HOLDOUT",
        split: "holdout",
        prompt: "Q_HOLDOUT_PROMPT_MARKER_7f3a",
        checks: [{ type: "contains", value: "HOLDOUT_CHECK_MARKER_9b2c" }],
        calibration: {
          positive: { finalText: "HOLDOUT_CALIB_MARKER_5d11 HOLDOUT_CHECK_MARKER_9b2c", toolCalls: [] },
          negative: { finalText: "HOLDOUT_NEG_MARKER_6e22", toolCalls: [] },
        },
        expectations: [{ check: { type: "contains", value: "HOLDOUT_CHECK_MARKER_9b2c" }, source: "user", confirmed: true }],
        source: { sessionId: "holdout-session", importedAt: 1 },
      },
    ],
  };
}

describe("holdout isolation (B02)", () => {
  it("keeps holdout prompts, answers, scores and errors out of analysis/reflection/evolution prompts", () => {
    const suite = holdoutSuite();
    const scenario = {
      id: "bench",
      name: "基准场景",
      model: "mock/mock-1",
      systemPrompt: "BENCH_SYS",
      skills: null,
      mcpServers: null,
      permissions: null,
    } as unknown as import("@reprise-lab/protocol").Scenario;
    const baselineRun = runFrom(suite.tasks, {
      T_TARGET: { finalText: "TARGET_BAD" },
      T_REG: { finalText: "REG_OK" },
      T_HOLDOUT: { finalText: "HOLDOUT_OUTPUT_MARKER_aa01" },
    });
    // Add unique holdout score/detail/error markers directly to the stored-shaped run.
    baselineRun.results = baselineRun.results.map((result) =>
      result.taskId === "T_HOLDOUT"
        ? {
            ...result,
            score: 0.987654,
            passed: false,
            error: "HOLDOUT_ERROR_MARKER_bb02",
            checks: [{ type: "contains", description: "包含「HOLDOUT_CHECK_MARKER_9b2c」", passed: false, detail: "HOLDOUT_DETAIL_MARKER_dd04" }],
          }
        : result,
    );
    baselineRun.score = 0.25;
    baselineRun.editableScore = 0.25;
    const diagnosis = saveDiagnosisForPrompt("diag_ok", "other-session");
    const reflection = buildReflectionUserPrompt({
      diagnosis,
      suite,
      baselineRun,
      scenario,
      scenarioPrompts: [],
      globalPrompts: [],
    });
    for (const marker of HOLDOUT_MARKERS) expect(reflection).not.toContain(marker);
    expect(reflection).toContain("Q_TARGET_USER");
    expect(reflection).not.toContain("T_HOLDOUT");

    // Same-session diagnosis is withheld entirely when any holdout task shares the session.
    const sameSession = saveDiagnosisForPrompt("diag_same", "holdout-session");
    const withheld = buildReflectionUserPrompt({
      diagnosis: sameSession,
      suite,
      baselineRun,
      scenario,
      scenarioPrompts: [],
      globalPrompts: [],
    });
    for (const marker of HOLDOUT_MARKERS) expect(withheld).not.toContain(marker);
    expect(withheld).not.toContain("## 链路诊断");

    const parentCandidate = {
      id: "cand_parent",
      parents: [],
      generation: 0,
      origin: "seed" as const,
      kind: "prompt" as const,
      target: "scenario_prompt" as const,
      name: "style",
      content: "PARENT_CONTENT",
      perTask: { T_TARGET: 0.25, T_REG: 1, T_HOLDOUT: 0.987654 },
      feasible: false,
      createdAt: 1,
    };
    const evolution = buildEvolutionUserPrompt({
      mode: "mutate",
      generation: 1,
      diagnosis,
      suite,
      baselineRun,
      parents: [{ candidate: parentCandidate, run: baselineRun }],
      scenario,
      scenarioPrompts: [],
      globalPrompts: [],
      budget: DEFAULT_EVOLUTION_BUDGET,
    });
    for (const marker of HOLDOUT_MARKERS) expect(evolution).not.toContain(marker);
    expect(evolution).toContain("Q_TARGET_USER");
    expect(evolution).not.toContain("T_HOLDOUT");
    expect(evolution).toContain("0.25");

    const analysis = buildAnalysisUserPrompt({
      scenario,
      prompts: [],
      entries: [{ id: "u1", parentId: null, ts: 1, author: "user", blocks: [{ type: "text", text: "请总结这个问题" }] }],
      sessionId: "other-session",
      skills: [],
    });
    for (const marker of HOLDOUT_MARKERS) expect(analysis).not.toContain(marker);
  });

  it("never sends holdout content to the analysis or reflection model during real EvalCenter flows", async () => {
    const harness = setupHarness();
    const suiteTasks = holdoutSuite().tasks;
    harness.center.createSuite({
      id: "leak-suite",
      name: "留出隔离",
      scenarioId: "bench",
      passThreshold: 0.5,
      tasks: suiteTasks,
    });
    const reflectionReply = JSON.stringify({
      kind: "prompt", target: "scenario_prompt", name: "style", content: "CAND_HOLDOUT", rationale: "fix",
    });
    harness.kernel.on(/EVAL_ANALYSIS_REQUEST/, () =>
      textReply(JSON.stringify({
        summary: "对话缺少结论",
        findings: [{
          turnIndex: 1,
          category: "prompt",
          rootCause: "回答未给出结论",
          evidence: [{ entryId: "a1", excerpt: "无结论" }],
          confidence: 0.9,
          suggestion: "要求给出结论",
        }],
      })),
    );
    harness.kernel.on(/EVAL_REFLECT_REQUEST/, () => textReply(reflectionReply));
    harness.kernel.on("Q_TARGET_USER", (input) =>
      textReply((input.promptAppend ?? "").includes("CAND_HOLDOUT") ? "TARGET_OK" : "TARGET_BAD"),
    );
    harness.kernel.on("Q_REG_USER", () => textReply("REG_OK"));
    harness.kernel.on("Q_HOLDOUT_PROMPT_MARKER_7f3a", () => textReply("HOLDOUT_OUTPUT_MARKER_aa01"));
    const entries: SessionEntryView[] = [
      { id: "u1", parentId: null, ts: 1, author: "user", blocks: [{ type: "text", text: "请总结这个问题" }] },
      { id: "a1", parentId: "u1", ts: 2, author: "assistant", blocks: [{ type: "text", text: "无结论" }] },
    ];
    const scenario = harness.scenarios.get("bench")!;
    const diagnosis = await harness.center.analyzeSession({
      input: { sessionId: "s_other", turnRange: { from: 1, to: 1 } },
      scenario,
      entries,
      sessionId: "s_other",
    });
    const proposal = await harness.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "leak-suite" });
    expect(proposal.status).toBe("passed");
    const privateCalls = harness.kernel.calls.filter(
      (call) =>
        call.prompt.includes("EVAL_ANALYSIS_REQUEST") ||
        call.prompt.includes("EVAL_REFLECT_REQUEST") ||
        (call.promptAppend ?? "").includes("EVAL_REFLECT_REQUEST"),
    );
    expect(privateCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of privateCalls) {
      for (const marker of HOLDOUT_MARKERS) {
        expect(call.prompt).not.toContain(marker);
        expect(call.promptAppend ?? "").not.toContain(marker);
      }
      expect(call.prompt).not.toContain("T_HOLDOUT");
    }
    // Sanity: the holdout task was actually executed in the isolated evaluation runs.
    expect(harness.kernel.calls.some((call) => call.prompt.includes("Q_HOLDOUT_PROMPT_MARKER_7f3a"))).toBe(true);
  });
});

function saveDiagnosisForPrompt(id: string, sessionId: string): EvalDiagnosis {
  return {
    id,
    scenarioId: "bench",
    source: { sessionId },
    summary: "DIAG_OK 结论缺失",
    findings: [
      {
        id: "f1",
        turnIndex: 1,
        category: "prompt",
        rootCause: sessionId === "holdout-session" ? "HOLDOUT_DIAG_MARKER_cc03" : "回答未给出结论",
        evidence: [],
        confidence: 0.9,
        suggestion: "要求输出明确结论",
      },
    ],
    createdAt: 1,
  };
}

describe("M7.1 B03 benchmark fixtures, multi-turn cases and full dataset", () => {
  const fixtureLoader = (input: BenchmarkCaseInput): BenchmarkFixture[] =>
    (input.fixtureRefs ?? []).map((ref) => ({
      path: ref,
      ...(JSON.parse(readFileSync(path.join(BENCH_ROOT, ref), "utf8")) as Omit<BenchmarkFixture, "path">),
    }));

  it("maps visible fixtures to deterministic offline MCP replay tools without leaking oracle/witness data", () => {
    expect(benchmarkMcpToolName("orders.search")).toBe("mcp__bench__orders_search");
    expect(benchmarkMcpToolName("refunds/list")).toBe("mcp__bench__refunds_list");
    const q01 = loadBenchmark("Q01");
    const fixtures = fixtureLoader(q01.input);
    const task = benchmarkToEvalTask({ ...q01, fixtures });
    expect(task.mcpReplay).toBeDefined();
    expect(task.mcpReplay).toHaveLength(q01.input.fixtureRefs.length);
    for (const [index, entry] of (task.mcpReplay ?? []).entries()) {
      const fixture = fixtures[index]!;
      expect(entry.tool).toBe(benchmarkMcpToolName(fixture.tool));
      expect(entry.args).toEqual(fixture.args);
      expect(JSON.parse(entry.result)).toEqual(fixture.result);
      expect(entry.isError).toBeUndefined();
    }
    const assertions = task.checks.flatMap((check) => (check.type === "structured_output" ? check.assertions : []));
    const recordRule = assertions.find((assertion) => assertion.field === "recordIds" && assertion.op === "set_rule");
    expect(recordRule).toMatchObject({
      op: "set_rule",
      field: "recordIds",
      required: q01.oracle.recordIdRule!.required,
      allowed: q01.oracle.recordIdRule!.allowed,
    });
    expect(task.context).toBeUndefined();
    const results = evaluateBenchmarkWitnesses(task, q01.witnesses.witnesses);
    expect(results.every((result) => result.matched)).toBe(true);
  });

  it("carries multi-turn context and controlled tool failure flags into EvalTask", () => {
    const c01 = loadBenchmark("C01");
    const taskC01 = benchmarkToEvalTask({ ...c01, fixtures: fixtureLoader(c01.input) });
    expect(taskC01.context).toEqual(c01.input.context.messages);
    expect(taskC01.context?.length).toBeGreaterThan(0);
    expect(taskC01.controlledToolFailure).toBeUndefined();

    const c08 = loadBenchmark("C08");
    const taskC08 = benchmarkToEvalTask({ ...c08, fixtures: fixtureLoader(c08.input) });
    expect(taskC08.controlledToolFailure).toBe(true);
    expect(taskC08.context?.length).toBeGreaterThan(0);
    expect(taskC08.mcpReplay?.some((entry) => entry.isError === true && entry.tool === benchmarkMcpToolName("orders.search"))).toBe(true);
    const witnessResults = evaluateBenchmarkWitnesses(taskC08, c08.witnesses.witnesses);
    expect(witnessResults).toHaveLength(8);
    expect(witnessResults.every((result) => result.matched)).toBe(true);

    const c10 = loadBenchmark("C10");
    const taskC10 = benchmarkToEvalTask({ ...c10, fixtures: fixtureLoader(c10.input) });
    expect(taskC10.context).toEqual(c10.input.context.messages);
    expect(taskC10.split).toBe("holdout");
  });

  it("ships all 40 B03 cases (21 target / 11 regression / 8 holdout, 320 labelled witnesses) with matching hashes and assertions", () => {
    const manifest = JSON.parse(readFileSync(path.join(BENCH_ROOT, "manifest.json"), "utf8")) as {
      datasetVersion: string;
      gradingVersion: number;
      deliveredCaseIds: string[];
      cases: Array<{
        caseId: string;
        revision: number;
        family: string;
        split: string;
        witnessCounts: { positive: number; negative: number; ambiguous: number };
        files: {
          input: { path: string; sha256: string };
          oracle: { path: string; sha256: string };
          witnesses: { path: string; sha256: string };
          fixtures: Array<{ path: string; sha256: string }>;
        };
      }>;
    };
    expect(manifest.datasetVersion).toBe("m7-b03-1.0.0");
    expect(manifest.gradingVersion).toBe(EVAL_GRADING_VERSION);
    expect(manifest.cases).toHaveLength(40);
    expect(manifest.deliveredCaseIds).toEqual(manifest.cases.map((item) => item.caseId));
    const expectedIds = [
      ...Array.from({ length: 15 }, (_, i) => `U${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 15 }, (_, i) => `Q${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 10 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`),
    ];
    expect(manifest.deliveredCaseIds).toEqual(expectedIds);
    const splits: Record<string, number> = {};
    const families: Record<string, number> = {};
    const sha = (rel: string) => createHash("sha256").update(readFileSync(path.join(BENCH_ROOT, rel))).digest("hex");
    let witnessTotal = 0;
    for (const entry of manifest.cases) {
      expect(sha(entry.files.input.path)).toBe(entry.files.input.sha256);
      expect(sha(entry.files.oracle.path)).toBe(entry.files.oracle.sha256);
      expect(sha(entry.files.witnesses.path)).toBe(entry.files.witnesses.sha256);
      for (const fixture of entry.files.fixtures) expect(sha(fixture.path)).toBe(fixture.sha256);
      const bundle = loadBenchmark(entry.caseId);
      expect(bundle.input.revision).toBe(entry.revision);
      const fixtures = fixtureLoader(bundle.input);
      expect(fixtures).toHaveLength(entry.files.fixtures.length);
      for (const fixture of fixtures) expect(fixture.args).toBeDefined();
      const task = benchmarkToEvalTask({ ...bundle, fixtures });
      expect(task.checks.length).toBeGreaterThan(0);
      for (const check of task.checks) {
        if (check.type === "structured_output") {
          expect(check.version).toBe(1);
          expect(check.assertions.length).toBeGreaterThan(0);
        }
      }
      expect(task.mcpReplay).toHaveLength(fixtures.length);
      const precheck = precheckEvalTask(confirmedTask(task));
      expect(precheck.status, `${entry.caseId} precheck`).toBe("eligible");
      const results = evaluateBenchmarkWitnesses(task, bundle.witnesses.witnesses);
      expect(results).toHaveLength(8);
      expect(results.every((result) => result.matched), entry.caseId).toBe(true);
      expect(results.filter((result) => result.expectedLabel === "pass")).toHaveLength(2);
      expect(results.filter((result) => result.expectedLabel === "fail")).toHaveLength(5);
      expect(results.filter((result) => result.expectedLabel === "needs_review")).toHaveLength(1);
      witnessTotal += results.length;
      splits[entry.split] = (splits[entry.split] ?? 0) + 1;
      families[entry.family] = (families[entry.family] ?? 0) + 1;
    }
    expect(witnessTotal).toBe(320);
    expect(splits).toEqual({ target: 21, regression: 11, holdout: 8 });
    expect(families).toEqual({ uat: 15, business_data: 15, multi_turn: 10 });
  });
});
