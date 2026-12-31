// M7.2 A01 — automation protocol, pure decide() state machine and file store.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AutomationAttemptSchema,
  AutomationControlEventSchema,
  AutomationRequestRecordSchema,
  AutomationRunSnapshotSchema,
  AutomationUsageSchema,
  EVAL_GRADING_VERSION,
  StepReceiptSchema,
  type AutomationAttempt,
  type AutomationBudget,
  type AutomationControlEvent,
  type AutomationRunSnapshot,
  type AutomationStep,
  type AutomationUsage,
} from "@reprise-lab/protocol";
import {
  AutomationStore,
  automationOperationKey,
  automationPayloadDigest,
  decide,
  isAutomationReasonCode,
  isTerminalAutomationState,
  type AutomationAuthorizationSnapshot,
  type AutomationBaselineSnapshot,
  type AutomationCycleSnapshot,
  type AutomationDecisionSnapshot,
  type AutomationDiagnosisSnapshot,
  type AutomationFullRunSnapshot,
  type AutomationProposalSnapshot,
  type AutomationQuickCheckSnapshot,
  type AutomationSuiteSnapshot,
  type AutomationSuiteTaskSnapshot,
} from "../src/index.js";
import { createM7Harness, hashTree, type M7Harness } from "./helpers/m7-harness.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_HOME = path.resolve(TEST_DIR, "fixtures/m7-legacy/agent-home");
const harnesses: M7Harness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});

function makeHarness(): M7Harness {
  const harness = createM7Harness({ startMs: Date.UTC(2026, 11, 31, 0, 0, 0) });
  harnesses.push(harness);
  return harness;
}

function budget(partial: Partial<AutomationBudget> = {}): AutomationBudget {
  return {
    maxDurationMs: 900_000,
    maxDiagnoses: 1,
    maxReflections: 1,
    maxCandidates: 1,
    maxSuiteRuns: 2,
    maxQuickRuns: 1,
    maxModelRequests: 6,
    maxTokens: 10_000,
    ...partial,
  };
}

function usage(partial: Partial<AutomationUsage> = {}): AutomationUsage {
  return AutomationUsageSchema.parse(partial) as AutomationUsage;
}

function runSnapshot(partial: Partial<AutomationRunSnapshot> = {}): AutomationRunSnapshot {
  return {
    source: { sessionId: "sess_auto", turnRange: { from: 1, to: 3 } },
    goalSummary: "修复归因回答",
    scenarioId: "auto-scn",
    suiteId: null,
    taskRevision: 50,
    gradingVersion: EVAL_GRADING_VERSION,
    model: "mock/mock-1",
    environmentDigest: "env-digest",
    replayMode: "recorded",
    fixtureRefs: [],
    ...partial,
  };
}

function auth(partial: Partial<AutomationAuthorizationSnapshot> = {}): AutomationAuthorizationSnapshot {
  return {
    authorized: true,
    mode: "improve",
    policyRevision: 1,
    replayMode: "recorded",
    replayAuthorized: true,
    ...partial,
  };
}

function cycle(partial: Partial<AutomationCycleSnapshot> = {}): AutomationCycleSnapshot {
  return {
    id: "cyc_auto",
    scenarioId: "auto-scn",
    status: "ready",
    source: { sessionId: "sess_auto", turnRange: { from: 1, to: 3 } },
    goal: "修复归因回答",
    updatedAt: 50,
    ...partial,
  };
}

function attempt(step: AutomationStep, partial: Partial<AutomationAttempt> = {}): AutomationAttempt {
  return {
    schemaVersion: 1,
    id: "att_auto",
    cycleId: "cyc_auto",
    scenarioId: "auto-scn",
    requestId: "req_attempt",
    revision: 2,
    createdAt: 100,
    updatedAt: 100,
    initiatedBy: { role: "user", id: "u1" },
    mode: "improve",
    policyRevision: 1,
    state: "running",
    step,
    budget: budget(),
    usage: usage(),
    replayMode: "recorded",
    snapshot: runSnapshot(),
    ...partial,
  };
}

function diag(partial: Partial<AutomationDiagnosisSnapshot> = {}): AutomationDiagnosisSnapshot {
  return {
    id: "diag_1",
    scenarioId: "auto-scn",
    source: { sessionId: "sess_auto", turnRange: { from: 1, to: 3 } },
    bound: true,
    findings: [{ category: "prompt", rootCause: "回答缺少证据" }],
    hasTaskDrafts: true,
    taskDraftsComplete: true,
    taskDraftsObservable: true,
    ...partial,
  };
}

function task(id: string, split: "target" | "regression" | "holdout", partial: Partial<AutomationSuiteTaskSnapshot> = {}): AutomationSuiteTaskSnapshot {
  return {
    id,
    split,
    rootCause: "prompt",
    hasChecks: true,
    observableChecks: true,
    expectationsConfirmed: true,
    requiresReplay: true,
    hasExactReplay: true,
    replayAuthorized: true,
    replaySelectionConfirmed: true,
    sourceKey: `src-${id}`,
    ...partial,
  };
}

function suite(partial: Partial<AutomationSuiteSnapshot> = {}): AutomationSuiteSnapshot {
  return {
    id: "suite_1",
    scenarioId: "auto-scn",
    updatedAt: 50,
    precheckStatus: "eligible",
    expectationsConfirmed: true,
    holdoutIndependent: true,
    tasks: [task("t-target", "target"), task("t-reg", "regression"), task("t-hold", "holdout")],
    ...partial,
  };
}

function baseline(partial: Partial<AutomationBaselineSnapshot> = {}): AutomationBaselineSnapshot {
  return {
    runId: "run_base",
    status: "completed",
    suiteUpdatedAt: 50,
    gradingVersion: EVAL_GRADING_VERSION,
    environmentDigest: "env-digest",
    replayMode: "recorded",
    editableTargets: [{ taskId: "t-target", score: 0.5, outcome: "failed" }],
    pendingReviewCount: 0,
    runErrorCount: 0,
    ...partial,
  };
}

function quickCheck(partial: Partial<AutomationQuickCheckSnapshot> = {}): AutomationQuickCheckSnapshot {
  return { taskId: "t-target", baselineScore: 0.5, candidateScore: 1, passed: true, ...partial };
}

function proposal(partial: Partial<AutomationProposalSnapshot> = {}): AutomationProposalSnapshot {
  return {
    id: "prop_1",
    suiteId: "suite_1",
    status: "draft",
    content: "CAND_CONTENT",
    quickCheckedContent: "CAND_CONTENT",
    quickCheck: quickCheck(),
    ...partial,
  };
}

function fullRun(partial: Partial<AutomationFullRunSnapshot> = {}): AutomationFullRunSnapshot {
  return {
    id: "run_full",
    proposalId: "prop_1",
    suiteId: "suite_1",
    status: "completed",
    gradingVersion: EVAL_GRADING_VERSION,
    suiteUpdatedAt: 50,
    environmentDigest: "env-digest",
    replayMode: "recorded",
    passed: true,
    gatePassed: true,
    gateReasonCodes: [],
    reasonCodes: [],
    runErrorCount: 0,
    pendingReviewCount: 0,
    replayExact: true,
    results: [
      { taskId: "t-target", outcome: "passed", score: 1 },
      { taskId: "t-reg", outcome: "passed", score: 1 },
      { taskId: "t-hold", outcome: "passed", score: 1 },
    ],
    ...partial,
  };
}

function passedProposal(partial: Partial<AutomationProposalSnapshot> = {}): AutomationProposalSnapshot {
  return proposal({ status: "passed", gatePassed: true, evalRunId: "run_full", ...partial });
}

function decisionSnapshot(step: AutomationStep, partial: Partial<AutomationDecisionSnapshot> = {}): AutomationDecisionSnapshot {
  return {
    command: "continue",
    now: 1000,
    requestId: "req-continue",
    actor: { role: "system" },
    authorization: auth(),
    cycle: cycle(),
    snapshot: runSnapshot(),
    attempt: attempt(step),
    ...partial,
  };
}

function startSnapshot(partial: Partial<AutomationDecisionSnapshot> = {}): AutomationDecisionSnapshot {
  return {
    command: "start",
    now: 1000,
    requestId: "req-start",
    actor: { role: "user", id: "u1" },
    expectedRevision: 0,
    authorization: auth(),
    cycle: cycle(),
    snapshot: runSnapshot(),
    attempt: null,
    ...partial,
  };
}

describe("M7.2 A01 automation protocol schemas", () => {
  it("validates attempt, receipt, control event, snapshot and request schemas", () => {
    const parsedAttempt = AutomationAttemptSchema.parse(attempt("baseline"));
    expect(parsedAttempt.schemaVersion).toBe(1);
    expect(parsedAttempt.usage).toEqual(usage());
    expect(AutomationRunSnapshotSchema.parse(runSnapshot()).fixtureRefs).toEqual([]);
    expect(() => AutomationAttemptSchema.parse({ ...attempt("baseline"), mode: "observe" })).toThrow();
    expect(() => AutomationAttemptSchema.parse({ ...attempt("baseline"), schemaVersion: 2 })).toThrow();
    expect(() => AutomationAttemptSchema.parse({ ...attempt("baseline"), budget: { ...budget(), maxTokens: undefined } })).toThrow();
    expect(() => AutomationRunSnapshotSchema.parse(runSnapshot({ source: { sessionId: "s", turnRange: { from: 1, to: 2 }, timeRange: { from: 1, to: 2 } } }))).toThrow();
    const fixtureRoot = path.resolve(TEST_DIR, "fixtures/m7-a01");
    expect(AutomationAttemptSchema.parse(JSON.parse(readFileSync(path.join(fixtureRoot, "attempt.json"), "utf8"))).schemaVersion).toBe(1);
    expect(StepReceiptSchema.parse(JSON.parse(readFileSync(path.join(fixtureRoot, "receipt.json"), "utf8"))).operationKey).toBe("att_sample0001:baseline:0");
    expect(AutomationControlEventSchema.parse(JSON.parse(readFileSync(path.join(fixtureRoot, "event.json"), "utf8"))).kind).toBe("automation.step_scheduled");
    expect(AutomationRequestRecordSchema.parse(JSON.parse(readFileSync(path.join(fixtureRoot, "request.json"), "utf8"))).status).toBe("accepted");

    const receipt = StepReceiptSchema.parse({
      schemaVersion: 1,
      attemptId: "att_auto",
      step: "baseline",
      ordinal: 0,
      operationKey: automationOperationKey("att_auto", "baseline", 0),
      state: "reserved",
      reservedUsage: usage({ modelRequests: 1 }),
    });
    expect(receipt.operationKey).toBe("att_auto:baseline:0");
    expect(() => StepReceiptSchema.parse({ ...receipt, operationKey: "" })).toThrow();

    const event = AutomationControlEventSchema.parse({
      schemaVersion: 1,
      id: "evt_1",
      attemptId: "att_auto",
      cycleId: "cyc_auto",
      scenarioId: "auto-scn",
      kind: "automation.started",
      actor: { role: "user", id: "u1" },
      ts: 1000,
      reasonCode: "ready_for_approval",
    });
    expect(event.kind).toBe("automation.started");
    expect(() => AutomationControlEventSchema.parse({ ...event, kind: "automation.unknown" })).toThrow();
    expect(() => AutomationControlEventSchema.parse({ ...event, prompt: "LOG BODY" })).toThrow();

    const request = AutomationRequestRecordSchema.parse({
      schemaVersion: 1,
      requestId: "req-start",
      scope: { cycleId: "cyc_auto", scenarioId: "auto-scn" },
      payloadDigest: automationPayloadDigest({ mode: "improve" }),
      status: "accepted",
      attemptId: "att_auto",
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(request.requestId).toBe("req-start");
    expect(isAutomationReasonCode("not_reproduced")).toBe(true);
    expect(isAutomationReasonCode("nope")).toBe(false);
  });
});

describe("M7.2 A01 pure decide(): start / continuation validation", () => {
  it("starts a valid attempt with analysis and is deterministic", () => {
    const input = startSnapshot();
    const first = decide(input);
    const second = decide(input);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ kind: "action", action: "analyze", mode: "improve", replayMode: "recorded" });
  });

  it("rejects unsupported commands, unauthorized/archived/inactive/scope/revision/job/budget cases with zero calls", () => {
    expect(decide({ ...startSnapshot(), command: "bogus" as never })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "unsupported_operation" });
    expect(decide(startSnapshot({ authorization: auth({ authorized: false }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "not_authorized" });
    expect(decide(startSnapshot({ cycle: cycle({ status: "archived" }) }))).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "cycle_inactive" });
    expect(decide(startSnapshot({ cycle: cycle({ status: "abandoned" }) }))).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "cycle_inactive" });
    expect(decide(startSnapshot({ snapshot: runSnapshot({ source: { sessionId: "sess_auto", turnRange: { from: 1, to: 4 } } }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "source_invalid" });
    expect(decide(startSnapshot({ snapshot: runSnapshot({ scenarioId: "other-scn" }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "source_invalid" });
    expect(decide(startSnapshot({ expectedRevision: 3 }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "revision_conflict" });
    expect(decide(startSnapshot({ job: { inFlight: true, id: "job_1" } }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "job_in_flight" });
    expect(decide(startSnapshot({ budgetState: { allowed: false, reasonCode: "budget_exhausted", reason: "无额度" } }))).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide(startSnapshot({ authorization: auth({ replayMode: "baseline_mock" }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
  });

  it("replays repeated start idempotently and blocks concurrent/legacy overwrite attempts", () => {
    const existing = attempt("baseline", { requestId: "req-start", state: "running" });
    const repeated = decide(startSnapshot({ attempt: existing }));
    expect(repeated).toMatchObject({ kind: "stop", state: "running", step: "baseline", reasonCode: "idempotent_replay", idempotent: true });
    const concurrent = decide(startSnapshot({ attempt: { ...existing, requestId: "req-other" } }));
    expect(concurrent).toMatchObject({ kind: "stop", state: "paused", reasonCode: "job_in_flight" });
    const historical = decide(startSnapshot({ attempt: { ...existing, requestId: "req-other", state: "stopped" } }));
    expect(historical).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "unsupported_operation" });
  });

  it("checks mode/policy drift, source drift, revision conflicts and current environment changes on continuation", () => {
    const base = decisionSnapshot("baseline", { authorization: auth(), baseline: baseline() });
    expect(decide(base)).toMatchObject({ kind: "action", action: "quick" });
    expect(decide({ ...base, authorization: auth({ mode: "assist" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "not_authorized" });
    expect(decide({ ...base, authorization: auth({ policyRevision: 2 }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "not_authorized" });
    expect(decide({ ...base, expectedRevision: 1 })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "revision_conflict" });
    expect(decide({ ...base, cycle: cycle({ source: { sessionId: "sess_auto", turnRange: { from: 2, to: 3 } } }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "source_invalid" });
    expect(decide({ ...base, current: { taskRevision: 99 } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, current: { gradingVersion: EVAL_GRADING_VERSION + 1 } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, current: { model: "other/model" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, current: { environmentDigest: "env-other" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, current: { replayMode: "baseline_mock" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    const withFixtures = decisionSnapshot("baseline", {
      snapshot: runSnapshot({ fixtureRefs: ["call_1"] }),
      attempt: attempt("baseline", { snapshot: runSnapshot({ fixtureRefs: ["call_1"] }) }),
      baseline: baseline(),
    });
    expect(decide({ ...withFixtures, current: { fixtureRefs: ["call_2"] } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
  });

  it("supports both replay modes and pauses on mode mismatch", () => {
    for (const replayMode of ["recorded", "baseline_mock"] as const) {
      const start = decide(startSnapshot({
        authorization: auth({ replayMode }),
        snapshot: runSnapshot({ replayMode }),
        cycle: cycle(),
      }));
      expect(start).toMatchObject({ kind: "action", action: "analyze", replayMode });
      const cont = decisionSnapshot("validate", {
        authorization: auth({ replayMode }),
        snapshot: runSnapshot({ replayMode }),
        cycle: cycle({ suiteId: "suite_1" }),
        attempt: attempt("validate", { replayMode, snapshot: runSnapshot({ replayMode }) }),
        suite: suite(),
      });
      expect(decide(cont)).toMatchObject({ kind: "action", action: "baseline", replayMode });
    }
  });
});

describe("M7.2 A01 pure decide(): analyze / prepare_suite / validate", () => {
  it("analyze calls analysis when unbound, reuses matching bound diagnosis, and routes pure MCP/mixed/incomplete findings", () => {
    const step = decisionSnapshot("analyze");
    expect(decide(step)).toMatchObject({ kind: "action", action: "analyze" });
    expect(decide({ ...step, attempt: attempt("analyze", { budget: budget({ maxDiagnoses: 0 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });

    const bound = decisionSnapshot("analyze", { cycle: cycle({ diagnosisId: "diag_1" }), diagnosis: diag() });
    expect(decide(bound)).toMatchObject({ kind: "action", action: "prepare_suite", diagnosisId: "diag_1", reuseDiagnosis: true });

    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ goalMatches: false }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_human_selection" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ source: { sessionId: "sess_other", turnRange: { from: 1, to: 3 } } }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "source_invalid" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ scenarioId: "other-scn" }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "source_invalid" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ findings: [{ category: "mcp", rootCause: "工具参数缺失" }] }) }))).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "advice_only" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ findings: [{ category: "mixed" }] }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_confirmation" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ findings: [{ category: "unactionable" }] }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_confirmation" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ findings: [{ category: "mcp" }, { category: "prompt" }] }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_confirmation" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ findings: [] }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide(decisionSnapshot("analyze", { diagnosis: diag({ hasTaskDrafts: false }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_task_edit" });

    const unbound = decisionSnapshot("analyze", { diagnosis: diag({ bound: false }) });
    expect(decide(unbound)).toMatchObject({ kind: "action", action: "analyze" });
    const otherBound = decisionSnapshot("analyze", { cycle: cycle({ diagnosisId: "diag_other" }), diagnosis: diag() });
    expect(decide(otherBound)).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_human_selection" });
  });

  it("prepare_suite reuses existing suites, creates from complete drafts, and pauses incomplete drafts", () => {
    const base = decisionSnapshot("prepare_suite", { cycle: cycle({ diagnosisId: "diag_1" }), diagnosis: diag() });
    expect(decide(base)).toMatchObject({ kind: "action", action: "prepare_suite" });
    const existing = decisionSnapshot("prepare_suite", { cycle: cycle({ suiteId: "suite_1" }), suite: suite() });
    expect(decide(existing)).toMatchObject({ kind: "action", action: "validate" });
    const missingSuite = decisionSnapshot("prepare_suite", { cycle: cycle({ suiteId: "suite_1" }), suite: null });
    expect(decide(missingSuite)).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, diagnosis: diag({ hasTaskDrafts: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_task_edit" });
    expect(decide({ ...base, diagnosis: diag({ taskDraftsComplete: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_task_edit" });
    expect(decide({ ...base, diagnosis: diag({ taskDraftsObservable: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "needs_task_edit" });
    expect(decide(existing ? decisionSnapshot("prepare_suite", { suite: suite({ scenarioId: "other-scn" }) }) : base)).toMatchObject({ kind: "stop", state: "paused", reasonCode: "source_invalid" });
  });

  it("validate enforces precheck, human confirmation, observable targets, exact replay, regression and independent holdout", () => {
    const base = decisionSnapshot("validate", { cycle: cycle({ suiteId: "suite_1" }), suite: suite() });
    expect(decide(base)).toMatchObject({ kind: "action", action: "baseline" });

    expect(decide({ ...base, suite: suite({ precheckStatus: "invalid" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "criteria_invalid" });
    expect(decide({ ...base, suite: suite({ precheckStatus: "needs_review" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ expectationsConfirmed: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-target", "target", { expectationsConfirmed: false }), task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-target", "target", { placeholderOnly: true }), task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "criteria_invalid" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-target", "target", { observableChecks: false }), task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "criteria_invalid" });
    expect(decide({ ...base, authorization: auth({ replayAuthorized: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-target", "target", { hasExactReplay: false }), task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-reg", "regression"), task("t-target", "target")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-target", "target"), task("t-reg", "regression")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ holdoutIndependent: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ holdoutIndependent: undefined, tasks: [task("t-target", "target", { sourceKey: "same-src" }), task("t-reg", "regression"), task("t-hold", "holdout", { sourceKey: "same-src" })] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, suite: suite({ tasks: [task("t-target", "target", { replayMode: "baseline_mock" }), task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, suite: suite({ evaluationPack: { ref: "pack_1", version: "1.0.0", reviewedBy: "reviewer-a" } }) })).toMatchObject({ kind: "action", action: "baseline" });
    expect(decide({ ...base, suite: suite({ evaluationPack: { ref: "pack_1", version: "1.0.0" } }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });

    // assist mode can reach baseline without regression/holdout; improve requires both.
    const assist = decisionSnapshot("validate", {
      authorization: auth({ mode: "assist" }),
      attempt: attempt("validate", { mode: "assist" }),
      cycle: cycle({ suiteId: "suite_1" }),
      suite: suite({ tasks: [task("t-target", "target")] }),
    });
    expect(decide(assist)).toMatchObject({ kind: "action", action: "baseline", mode: "assist" });

    // baseline_mock does not require recorded fixtures, but requires confirmed replay selection.
    const mockMode = decisionSnapshot("validate", {
      authorization: auth({ replayMode: "baseline_mock" }),
      snapshot: runSnapshot({ replayMode: "baseline_mock" }),
      attempt: attempt("validate", { replayMode: "baseline_mock", snapshot: runSnapshot({ replayMode: "baseline_mock" }) }),
      cycle: cycle({ suiteId: "suite_1" }),
      suite: suite({ tasks: [task("t-target", "target", { hasExactReplay: false }), task("t-reg", "regression"), task("t-hold", "holdout")] }),
    });
    expect(decide(mockMode)).toMatchObject({ kind: "action", action: "baseline", replayMode: "baseline_mock" });
    expect(decide({ ...mockMode, suite: suite({ tasks: [task("t-target", "target", { hasExactReplay: false, replaySelectionConfirmed: false }), task("t-reg", "regression"), task("t-hold", "holdout")] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
  });
});

describe("M7.2 A01 pure decide(): baseline / quick / full / decide", () => {
  it("baseline handles missing run, all-full not_reproduced, assist endpoint, reproduction, faults and stale evidence", () => {
    const base = decisionSnapshot("baseline", { suite: suite(), baseline: null });
    expect(decide(base)).toMatchObject({ kind: "action", action: "baseline" });
    expect(decide({ ...base, attempt: attempt("baseline", { budget: budget({ maxSuiteRuns: 0 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, baseline: baseline({ status: "running", runId: "run_base" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, baseline: baseline({ editableTargets: [] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, baseline: baseline({ editableTargets: [{ taskId: "other", score: 0.5 }] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, baseline: baseline({ pendingReviewCount: 1 }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, baseline: baseline({ replayMode: "baseline_mock" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, baseline: baseline({ gradingVersion: EVAL_GRADING_VERSION - 1 }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, baseline: baseline({ suiteUpdatedAt: 49 }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, baseline: baseline({ environmentDigest: "env-old" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });

    const fault = decisionSnapshot("baseline", { suite: suite(), baseline: baseline({ status: "failed", runErrorCount: 1, reasonCodes: ["model_timeout"] }) });
    expect(decide(fault)).toMatchObject({ kind: "stop", state: "failed", reasonCode: "model_timeout" });
    expect(decide({ ...fault, baseline: baseline({ status: "completed", runErrorCount: 1, editableTargets: [{ taskId: "t-target", score: 0, outcome: "run_error" }], reasonCodes: ["tool_error"] }) })).toMatchObject({ kind: "stop", state: "failed", reasonCode: "tool_error" });
    expect(decide({ ...fault, baseline: baseline({ status: "cancelled", runErrorCount: 0, reasonCodes: ["cancelled"] }) })).toMatchObject({ kind: "stop", state: "cancelled", reasonCode: "cancelled" });

    const allFull = decisionSnapshot("baseline", { suite: suite(), baseline: baseline({ editableTargets: [{ taskId: "t-target", score: 1, outcome: "passed" }] }) });
    expect(decide(allFull)).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "not_reproduced" });
    const assist = decisionSnapshot("baseline", {
      authorization: auth({ mode: "assist" }),
      attempt: attempt("baseline", { mode: "assist" }),
      suite: suite(),
      baseline: baseline(),
    });
    expect(decide(assist)).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "assist_complete" });
    const reproduced = decisionSnapshot("baseline", { suite: suite(), baseline: baseline() });
    expect(decide(reproduced)).toMatchObject({ kind: "action", action: "quick", baselineRunId: "run_base" });
    const staleWorking = decisionSnapshot("baseline", {
      cycle: cycle({ workingBaselineStale: { recorded: true } }),
      suite: suite(),
      baseline: baseline(),
    });
    expect(decide(staleWorking)).toMatchObject({ kind: "action", action: "baseline" });
  });

  it("quick generates at most one draft, classifies stop reasons, and forwards the same draft to full", () => {
    const base = decisionSnapshot("quick", { baseline: baseline() });
    expect(decide(base)).toMatchObject({ kind: "action", action: "quick" });
    expect(decide({ ...base, attempt: attempt("quick", { budget: budget({ maxReflections: 0 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, attempt: attempt("quick", { budget: budget({ maxCandidates: 0 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, attempt: attempt("quick", { budget: budget({ maxQuickRuns: 0 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, attempt: attempt("quick", { usage: usage({ usageUnknown: true }) }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, attempt: attempt("quick", { budget: budget({ maxTokens: 0 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, proposal: proposal({ quickCheck: null }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, proposal: proposal({ mechanicalFailed: true, status: "checks_failed" }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "mechanical_failed" });
    expect(decide({ ...base, proposal: proposal({ quickCheck: quickCheck({ passed: false, timeout: true, candidateScore: 0 }) }) })).toMatchObject({ kind: "stop", state: "failed", reasonCode: "model_timeout" });
    expect(decide({ ...base, proposal: proposal({ quickCheck: quickCheck({ passed: false, reasonCodes: ["replay_mismatch"], candidateScore: 0 }) }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: proposal({ quickCheck: quickCheck({ passed: false, baselineScore: 0.5, candidateScore: 0.5 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "no_improvement" });
    expect(decide({ ...base, proposal: proposal({ quickCheck: quickCheck({ passed: false, baselineScore: 0.5, candidateScore: 0.8 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "quality_failure" });
    expect(decide({ ...base, proposal: proposal({ editedAfterQuick: true }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, proposal: proposal({ content: "EDITED" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });

    const passed = proposal();
    expect(decide({ ...base, proposal: passed })).toMatchObject({ kind: "action", action: "full", proposalId: "prop_1" });
    expect(decide({ ...base, attempt: attempt("quick", { budget: budget({ maxSuiteRuns: 1 }), usage: usage({ suiteRuns: 1 }) }), proposal: passed })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
  });

  it("full evaluates the same draft, stops on gate failure without holdout details, and pauses on drift/replay/evidence issues", () => {
    const draft = proposal();
    const base = decisionSnapshot("full", { proposal: draft, fullRun: null });
    expect(decide(base)).toMatchObject({ kind: "action", action: "full", proposalId: "prop_1" });
    expect(decide({ ...base, attempt: attempt("full", { budget: budget({ maxSuiteRuns: 2 }), usage: usage({ suiteRuns: 2 }) }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "budget_exhausted" });
    expect(decide({ ...base, proposal: proposal({ editedAfterQuick: true }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, proposal: proposal({ quickCheck: null }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, proposal: passedProposal({ status: "failed", gatePassed: false, gateReasonCodes: ["quality_failure"] }), fullRun: fullRun({ passed: false, gatePassed: false, gateReasonCodes: ["quality_failure"] }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "quality_failure" });
    const gateFailed = decide({ ...base, proposal: passedProposal({ status: "failed", gatePassed: false, gateReasonCodes: ["quality_failure"] }), fullRun: fullRun({ passed: false, gatePassed: false, gateReasonCodes: ["quality_failure"] }) });
    expect(gateFailed.kind === "stop" ? `${gateFailed.reason} ${gateFailed.nextAction ?? ""}` : "").not.toMatch(/holdout|留出/i);
    expect(decide({ ...base, proposal: passedProposal({ status: "failed", gatePassed: false, gateReasonCodes: ["replay_mismatch"], evalRunId: "run_full" }), fullRun: fullRun({ passed: false, gatePassed: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ runErrorCount: 1, reasonCodes: ["model_timeout"], results: [{ taskId: "t-target", outcome: "run_error", reasonCodes: ["model_timeout"] }] }) })).toMatchObject({ kind: "stop", state: "failed", reasonCode: "model_timeout" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ pendingReviewCount: 1, results: [{ taskId: "t-target", outcome: "needs_review", score: 0 }] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ results: [{ taskId: "t-target", outcome: "needs_review", score: 0 }] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ replayExact: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ replay: { calls: 2, exact: 1, noArgs: 0, fallback: 1, misses: 0 } }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ results: [{ taskId: "t-target", outcome: "failed", score: 0.5, replay: { calls: 1, exact: 0, noArgs: 0, fallback: 1, misses: 0 } }] }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ proposalId: "prop_other" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ gradingVersion: EVAL_GRADING_VERSION - 1 }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ suiteUpdatedAt: 49 }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ environmentDigest: "env-old" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun({ replayMode: "baseline_mock" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: passedProposal(), fullRun: fullRun() })).toMatchObject({ kind: "action", action: "decide", proposalId: "prop_1" });
  });

  it("decide step revalidates approval eligibility, reaches awaiting_approval without approving, and blocks stale or reused promotion evidence", () => {
    const base = decisionSnapshot("decide", {
      proposal: passedProposal(),
      fullRun: fullRun(),
      approval: { eligible: true },
    });
    const reached = decide(base);
    expect(reached).toMatchObject({ kind: "stop", state: "awaiting_approval", step: "decide", reasonCode: "ready_for_approval" });
    expect(JSON.stringify(reached)).not.toContain("approveProposal\"");
    expect(decide({ ...base, approval: { eligible: false, issue: "任务集已变更，请重新评测候选" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, approval: { eligible: false, issue: "回放不精确" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, approval: { eligible: false, issue: "评测结果存在待人工复核项" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, approval: { eligible: false, reasonCode: "tool_error", issue: "x" } })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "tool_error" });
    expect(decide({ ...base, approval: null })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...base, proposal: passedProposal({ status: "failed", gatePassed: false }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "quality_failure" });
    expect(decide({ ...base, proposal: passedProposal({ editedAfterQuick: true }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "stale_evidence" });
    expect(decide({ ...base, fullRun: fullRun({ replayExact: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "replay_mismatch" });
    expect(decide({ ...base, proposal: passedProposal({ alreadyPromoted: true }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "already_promoted" });
    expect(decide({ ...base, cycle: cycle({ status: "promoted", promotedProposalId: "prop_1" }) })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "already_promoted" });
    expect(decide({ ...base, history: { priorPromotedProposalIds: ["prop_1"] } })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "already_promoted" });

    // Second promotion: promoted cycle needs explicit next-round authorization and a new proposal id.
    const nextRound = decisionSnapshot("decide", {
      cycle: cycle({ status: "promoted", promotedProposalId: "prop_prev" }),
      proposal: passedProposal({ id: "prop_new" }),
      fullRun: fullRun({ proposalId: "prop_new" }),
      approval: { eligible: true },
      authorization: auth({ nextRoundAuthorized: true }),
      history: { priorPromotedProposalIds: ["prop_prev"] },
    });
    expect(decide(nextRound)).toMatchObject({ kind: "stop", state: "awaiting_approval", reasonCode: "ready_for_approval" });
    expect(decide({ ...nextRound, authorization: auth() })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "already_promoted" });
    expect(decide(startSnapshot({ cycle: cycle({ status: "promoted", promotedProposalId: "prop_prev" }) }))).toMatchObject({ kind: "stop", state: "paused", reasonCode: "not_authorized" });
    expect(decide(startSnapshot({ cycle: cycle({ status: "promoted", promotedProposalId: "prop_prev" }), authorization: auth({ nextRoundAuthorized: true }) }))).toMatchObject({ kind: "action", action: "analyze" });
  });
});

describe("M7.2 A01 pure decide(): controls and legacy data", () => {
  it("handles pause/resume/cancel/takeover deterministically with revision checks", () => {
    const pauseBase = decisionSnapshot("baseline", { baseline: baseline() });
    expect(decide({ ...pauseBase, command: "pause" })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "paused_by_user" });
    expect(decide({ ...pauseBase, command: "pause", expectedRevision: 1 })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "revision_conflict" });
    expect(decide({ ...pauseBase, command: "pause", attempt: attempt("baseline", { state: "paused" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "paused_by_user", idempotent: true });
    expect(decide({ ...pauseBase, command: "cancel" })).toMatchObject({ kind: "stop", state: "cancelled", reasonCode: "cancelled_by_user" });
    expect(decide({ ...pauseBase, command: "cancel", job: { inFlight: true, id: "job_1" } })).toMatchObject({ kind: "stop", state: "stopping", reasonCode: "cancelled_by_user" });
    expect(decide({ ...pauseBase, command: "cancel", attempt: attempt("baseline", { state: "cancelled" }) })).toMatchObject({ kind: "stop", state: "cancelled", idempotent: true });
    expect(decide({ ...pauseBase, command: "takeover" })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "taken_over" });
    expect(decide({ ...pauseBase, command: "takeover", job: { inFlight: true } })).toMatchObject({ kind: "stop", state: "stopping", reasonCode: "taken_over" });
    expect(decide({ ...pauseBase, command: "resume" })).toMatchObject({ kind: "stop", state: "running", reasonCode: "unsupported_operation" });
    const paused = decisionSnapshot("baseline", {
      command: "resume",
      attempt: attempt("baseline", { state: "paused" }),
      baseline: baseline(),
    });
    expect(decide(paused)).toMatchObject({ kind: "action", action: "quick" });
    expect(decide({ ...paused, authorization: auth({ authorized: false }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "not_authorized" });
    expect(decide({ ...pauseBase, command: "pause", attempt: null })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "unsupported_operation" });
    expect(decide({ ...pauseBase, command: "continue", attempt: attempt("baseline", { state: "paused", reasonCode: "evidence_missing" }) })).toMatchObject({ kind: "stop", state: "paused", reasonCode: "evidence_missing" });
    expect(decide({ ...pauseBase, command: "continue", attempt: attempt("baseline", { state: "awaiting_approval", step: "decide", reasonCode: "ready_for_approval" }) })).toMatchObject({ kind: "stop", state: "awaiting_approval", reasonCode: "ready_for_approval" });
  });

  it("accepts legacy-shaped cycle data without backfilling attempts and readonly cycles stay blocked", () => {
    const legacyCycle: AutomationCycleSnapshot = {
      id: "cyc_legacy_manual_draft",
      scenarioId: "legacy-scn-on",
      status: "draft",
      source: { sessionId: "legacy-session" },
    };
    const legacySnapshot = runSnapshot({
      source: { sessionId: "legacy-session" },
      scenarioId: "legacy-scn-on",
      goalSummary: "旧循环",
      suiteId: null,
      taskRevision: null,
      gradingVersion: null,
      model: null,
      environmentDigest: null,
    });
    const start = startSnapshot({ cycle: legacyCycle, snapshot: legacySnapshot });
    expect(decide(start)).toMatchObject({ kind: "action", action: "analyze" });
    expect(decide({ ...start, cycle: { ...legacyCycle, status: "archived" } })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "cycle_inactive" });
    expect(decide({ ...start, cycle: { ...legacyCycle, status: "abandoned" } })).toMatchObject({ kind: "stop", state: "stopped", reasonCode: "cycle_inactive" });
    expect(isTerminalAutomationState("awaiting_approval")).toBe(true);
    expect(isTerminalAutomationState("running")).toBe(false);
  });
});

describe("M7.2 A01 automation store", () => {
  function makeStore(harness: M7Harness, agentHome = harness.agentHome): AutomationStore {
    return new AutomationStore({ agentHome, now: harness.clock.now });
  }

  function event(id: string, ts: number, partial: Partial<AutomationControlEvent> = {}): AutomationControlEvent {
    return {
      schemaVersion: 1,
      id,
      attemptId: "att_auto",
      cycleId: "cyc_auto",
      scenarioId: "auto-scn",
      kind: "automation.started",
      actor: { role: "user", id: "u1" },
      ts,
      ...partial,
    };
  }

  it("persists attempts, enforces one open attempt per cycle and revision guards", () => {
    const harness = makeHarness();
    const store = makeStore(harness);
    store.init();
    const first = store.saveAttempt(attempt("baseline", { createdAt: 200, updatedAt: 200 }));
    expect(store.getAttempt("att_auto")).toEqual(first);
    expect(store.findAttemptByRequestId("req_attempt")?.id).toBe("att_auto");
    expect(store.listOpenAttemptsForCycle("cyc_auto").map((item) => item.id)).toEqual(["att_auto"]);
    expect(() => store.saveAttempt(attempt("baseline", { id: "att_second", requestId: "req_second" }))).toThrow(/未结束/);
    expect(() => store.saveAttempt({ ...attempt("baseline"), requestId: "changed" })).toThrow(/requestId/);
    expect(() => store.saveAttempt({ ...first, revision: 1 }, { expectedRevision: 2 })).toThrow(/revision/);
    expect(() => store.saveAttempt({ ...first, revision: 1 })).toThrow(/回退/);
    store.saveAttempt({ ...first, state: "stopped", revision: 3, updatedAt: 300 });
    expect(store.listOpenAttemptsForCycle("cyc_auto")).toEqual([]);
    const second = store.saveAttempt(attempt("analyze", {
      id: "att_second",
      requestId: "req_second",
      state: "running",
      createdAt: 400,
      updatedAt: 400,
      snapshot: runSnapshot(),
    }));
    expect(store.listAttempts().map((item) => item.id)).toEqual(["att_auto", "att_second"]);
    expect(store.getAttempt(second.id)?.state).toBe("running");
  });

  it("keeps receipt operation keys stable, settles only once and fails closed on corrupt/unknown records", () => {
    const harness = makeHarness();
    const store = makeStore(harness);
    store.init();
    const operationKey = automationOperationKey("att_auto", "baseline", 0);
    const reserved = StepReceiptSchema.parse({
      schemaVersion: 1,
      attemptId: "att_auto",
      step: "baseline",
      ordinal: 0,
      operationKey,
      state: "reserved",
      jobId: "job_1",
      reservedUsage: usage({ suiteRuns: 1, modelRequests: 1 }),
      startedAt: 100,
    });
    expect(store.saveReceipt(reserved)).toEqual(reserved);
    expect(store.getReceipt("att_auto", "baseline", 0)?.operationKey).toBe(operationKey);
    const running = store.saveReceipt({ ...reserved, state: "running", actualUsage: usage({ suiteRuns: 1, modelRequests: 1 }) });
    expect(running.state).toBe("running");
    expect(running.startedAt).toBe(100);
    store.settleReceipt("att_auto", "baseline", 0, {
      state: "completed",
      actualUsage: usage({ suiteRuns: 1, modelRequests: 1, tokens: 300 }),
      settledAt: 200,
    });
    const settled = store.getReceipt("att_auto", "baseline", 0)!;
    expect(settled.state).toBe("completed");
    expect(store.saveReceipt(settled)).toEqual(settled);
    expect(() => store.settleReceipt("att_auto", "baseline", 0, { state: "failed", settledAt: 300 })).toThrow(/重复结算|已结算/);
    expect(() => store.saveReceipt({ ...reserved, operationKey: automationOperationKey("att_auto", "baseline", 1), state: "reserved" })).toThrow(/operationKey|收据键冲突/);
    expect(() => store.saveReceipt({ ...reserved, step: "quick", ordinal: 0, operationKey: automationOperationKey("att_auto", "quick", 0), state: "completed" })).toThrow(/settledAt/);

    // Restart reuses the same persisted operation key (no time-based rebuild).
    const restarted = makeStore(harness);
    expect(restarted.getReceipt("att_auto", "baseline", 0)?.operationKey).toBe(operationKey);

    // Unknown version / corrupt files preserve bytes and throw.
    const unknownFile = path.join(store.attemptsDir, "att_bad.json");
    const unknownContent = `${JSON.stringify({ ...attempt("baseline"), schemaVersion: 2 }, null, 2)}\n`;
    writeFileSync(unknownFile, unknownContent);
    expect(() => store.getAttempt("att_bad")).toThrow(/版本未知/);
    expect(readFileSync(unknownFile, "utf8")).toBe(unknownContent);
    const corruptFile = path.join(store.attemptsDir, "att_corrupt.json");
    writeFileSync(corruptFile, "{broken");
    expect(() => store.getAttempt("att_corrupt")).toThrow(/损坏/);
    expect(readFileSync(corruptFile, "utf8")).toBe("{broken");
    const badReceipts = path.join(store.receiptsDir, "att_other.json");
    writeFileSync(badReceipts, JSON.stringify({ schemaVersion: 9, attemptId: "att_other", receipts: [] }));
    expect(() => store.listReceipts("att_other")).toThrow(/版本未知/);
    expect(JSON.parse(readFileSync(badReceipts, "utf8")).schemaVersion).toBe(9);
  });

  it("deduplicates control events by id, sorts deterministically, and rejects prompt/log bodies", () => {
    const harness = makeHarness();
    const store = makeStore(harness);
    store.init();
    const later = event("evt_2", 2000, { kind: "automation.paused" });
    const earlier = event("evt_1", 1000, { kind: "automation.started" });
    store.appendEvent(later);
    store.appendEvent(earlier);
    expect(store.listEvents("att_auto").map((item) => item.id)).toEqual(["evt_1", "evt_2"]);
    expect(store.appendEvent(earlier)).toEqual(earlier);
    expect(store.listEvents("att_auto")).toHaveLength(2);
    expect(() => store.appendEvent({ ...earlier, id: "evt_3", prompt: "SECRET PROMPT" } as never)).toThrow(/字段无效/);
    expect(store.listEvents("att_auto")).toHaveLength(2);
    const restarted = makeStore(harness);
    expect(restarted.listEvents("att_auto").map((item) => item.id)).toEqual(["evt_1", "evt_2"]);
  });

  it("replays identical requestIds, conflicts on digest/scope mismatch, and persists across restart", () => {
    const harness = makeHarness();
    const store = makeStore(harness);
    store.init();
    const scope = { cycleId: "cyc_auto", scenarioId: "auto-scn" };
    const payloadDigest = automationPayloadDigest({ mode: "improve", budget: budget() });
    expect(store.checkRequestIdempotency({ requestId: "req-auto", scope, payloadDigest })).toEqual({ kind: "new" });
    const record = store.saveRequest({
      schemaVersion: 1,
      requestId: "req-auto",
      scope,
      payloadDigest,
      status: "accepted",
      attemptId: "att_auto",
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(store.checkRequestIdempotency({ requestId: "req-auto", scope, payloadDigest })).toMatchObject({ kind: "replay", record: { attemptId: "att_auto" } });
    expect(() => store.checkRequestIdempotency({ requestId: "req-auto", scope, payloadDigest: automationPayloadDigest({ mode: "assist" }) })).toThrow(/请求冲突/);
    expect(() => store.checkRequestIdempotency({ requestId: "req-auto", scope: { ...scope, cycleId: "cyc_other" }, payloadDigest })).toThrow(/请求冲突/);
    expect(store.saveRequest(record).attemptId).toBe("att_auto");
    expect(() => store.saveRequest({ ...record, payloadDigest: automationPayloadDigest({ mode: "assist" }) })).toThrow(/请求冲突/);
    const restarted = makeStore(harness);
    expect(restarted.getRequest("req-auto")?.attemptId).toBe("att_auto");
    expect(automationPayloadDigest({ b: 1, a: [2, 1] })).toBe(automationPayloadDigest({ a: [2, 1], b: 1 }));
  });

  it("reads legacy agent-home without creating automation files or backfilling attempts", () => {
    const before = hashTree(LEGACY_HOME);
    const store = new AutomationStore({ agentHome: LEGACY_HOME });
    expect(store.listAttempts()).toEqual([]);
    expect(store.listAttemptsForCycle("cyc_legacy_manual_draft")).toEqual([]);
    expect(store.listOpenAttemptsForCycle("cyc_legacy_manual_draft")).toEqual([]);
    expect(store.findAttemptByRequestId("req-legacy")).toBeNull();
    expect(store.getAttempt("att_missing")).toBeNull();
    expect(existsSync(path.join(LEGACY_HOME, "evals", "automation"))).toBe(false);
    expect(hashTree(LEGACY_HOME)).toEqual(before);
    const legacyCycleFile = path.join(LEGACY_HOME, "evals", "cycles", "cyc_legacy_manual_draft.json");
    const legacyCycle = JSON.parse(readFileSync(legacyCycleFile, "utf8")) as { id: string; scenarioId: string; source: { sessionId: string }; status: string };
    expect(legacyCycle.id).toBe("cyc_legacy_manual_draft");
    expect(legacyCycle.status).toBe("draft");
  });
});
