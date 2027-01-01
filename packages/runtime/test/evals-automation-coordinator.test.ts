// M7.2 A03 — queue-external automation coordinator, receipts, recovery and guards.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AutomationBudgetPolicySchema,
  StepReceiptSchema,
  type AutomationBudgetPolicy,
  type AutomationBudgetQuickLimits,
  type AutomationDailyBudget,
  type BudgetAttemptBudget,
  type EvalCheck,
  type EvalDiagnosis,
  type EvalSuiteInput,
  type EvalTask,
  type Scenario,
  type SessionEntryView,
  type StepReceipt,
} from "@reprise-lab/protocol";
import {
  AutomationBudgetLedger,
  AutomationCoordinator,
  AutomationStore,
  createOfflinePilotAttemptBudget,
  createOfflinePilotDailyBudget,
  type AutomationCoordinatorActions,
  type AutomationEnqueueRequest,
  type AutomationStartInput,
} from "../src/index.js";
import { createM7Harness, deferred, fakeReply, hashTree, waitFor, type M7Harness } from "./helpers/m7-harness.js";

const harnesses: M7Harness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});

function makeHarness(startMs = Date.UTC(2027, 0, 1, 9, 0, 0)): M7Harness {
  const h = createM7Harness({ startMs });
  harnesses.push(h);
  return h;
}

const STRUCTURED_CHECK: EvalCheck = {
  type: "structured_output",
  version: 1,
  assertions: [{ field: "answer", op: "equals", value: "GOOD" }],
};

function makeTask(id: string, prompt: string, split: EvalTask["split"]): EvalTask {
  return {
    id,
    name: id,
    prompt,
    split,
    checks: [STRUCTURED_CHECK],
    calibration: {
      positive: { finalText: JSON.stringify({ answer: "GOOD" }), toolCalls: [] },
      negative: { finalText: JSON.stringify({ answer: "BAD" }), toolCalls: [] },
    },
    expectations: [{ check: STRUCTURED_CHECK, source: "user", confirmed: true }],
    source: { sessionId: "sess_auto", importedAt: 1 },
  };
}

const REFLECT_JSON = JSON.stringify({
  kind: "prompt",
  target: "scenario_prompt",
  name: "auto-style",
  content: "CANDIDATE_GOOD 请始终输出 JSON：{\"answer\":\"GOOD\"}。",
  rationale: "根据诊断补充输出约束",
});

const ANALYSIS_JSON = JSON.stringify({
  summary: "输出格式未约束",
  findings: [{
    turnIndex: 1,
    category: "prompt",
    rootCause: "回答未输出结构化 GOOD",
    evidence: [{ entryId: "a1", excerpt: "BAD" }],
    confidence: 0.9,
    suggestion: "补充提示词约束",
    expectation: "GOOD",
  }],
});

interface WorldOptions {
  policy?: Partial<BudgetAttemptBudget>;
  daily?: Partial<AutomationDailyBudget>;
  tokenAccounting?: "post_metered" | "hard_capped";
  providerTokenLimitVerified?: boolean;
  maxTokens?: number;
  cycleOnly?: boolean;
  requireTasks?: boolean;
}

interface World {
  h: M7Harness;
  scenario: Scenario;
  cycleId: string;
  suiteId: string;
  diagnosisId: string;
  ledger: AutomationBudgetLedger;
  store: AutomationStore;
  actions: AutomationCoordinatorActions;
  coordinator: (
    onHook?: ConstructorParameters<typeof AutomationCoordinator>[0]["onHook"],
    options?: { maxStepsPerRun?: number },
  ) => AutomationCoordinator;
}

function makePolicy(h: M7Harness, scenarioId: string, options: WorldOptions = {}): AutomationBudgetPolicy {
  return AutomationBudgetPolicySchema.parse({
    schemaVersion: 1,
    scenarioId,
    revision: 1,
    maxConcurrentAttempts: 1,
    perAttempt: createOfflinePilotAttemptBudget(options.maxTokens ?? 1_000, options.policy ?? {}),
    daily: createOfflinePilotDailyBudget(options.daily?.maxTokens ?? 2_000, options.daily ?? {}),
    quickLimits: { maxSingleTaskMs: 90_000, maxReflectionMs: 45_000, maxTotalMs: 150_000 },
    tokenAccounting: options.tokenAccounting ?? "post_metered",
    providerTokenLimitVerified: options.providerTokenLimitVerified ?? false,
    updatedAt: h.clock.now(),
  });
}

function makeActions(h: M7Harness, overrides: Partial<AutomationCoordinatorActions> = {}): AutomationCoordinatorActions {
  const safe = <T,>(fn: () => T): T | null => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  return {
    getCycle: (cycleId) => safe(() => h.center.getCycle(cycleId)),
    getScenario: (scenarioId) => h.scenarios.get(scenarioId) ?? null,
    getDiagnosis: (id) => safe(() => h.center.getDiagnosis(id)),
    getSuite: (id) => safe(() => h.center.getSuite(id)),
    getRun: (id) => h.store.getRun(id),
    getProposal: (id) => safe(() => h.center.getProposal(id)),
    getJob: (id) => h.center.findJob(id),
    precheckSuite: (suiteId) => h.center.precheckSuite(suiteId),
    approvalFacts: (proposalId) => h.center.automationApproval(proposalId),
    environment: (scenarioId, suiteId) => h.center.automationEnvironment(scenarioId, suiteId),
    isJobInFlight: (jobId) => h.center.isJobInFlight(jobId),
    waitForJobExit: (jobId) => h.center.waitForJobExit(jobId),
    cancelJob: (jobId) => h.center.cancelJob(jobId),
    enqueueAnalyze: (cycleId, request) => h.center.enqueueJob(
      "cycle_analyze",
      async () => {
        throw new Error("test analyze action not configured");
      },
      { cycleId, targetId: cycleId },
      { jobId: request.jobId, automation: request.automation },
    ),
    createSuite: (cycleId) => h.center.createCycleSuiteFromDiagnosis(cycleId, {}),
    enqueueBaseline: (_cycleId, suiteId, request) => h.center.runEvalAsync(
      { suiteId, ...(request.mcpMock ? { mcpMock: true } : {}) },
      { baseline: "update", jobId: request.jobId, automation: request.automation },
    ),
    enqueueQuick: (cycleId, request) => h.center.generateEvalCycleCandidateAsync(
      cycleId,
      { mode: "quick" },
      { jobId: request.jobId, automation: request.automation },
    ),
    enqueueFull: (_cycleId, proposalId, request) => h.center.evaluateProposalAsync(
      proposalId,
      {},
      { jobId: request.jobId, automation: request.automation },
    ),
    ...overrides,
  };
}

function makeWorld(options: WorldOptions = {}): World {
  const h = makeHarness();
  const scenario = h.scenarios.create({
    id: "auto-scn",
    name: "Auto Scenario",
    model: "mock/mock-1",
    systemPrompt: "RULE",
  });
  const now = h.clock.now();
  const cycle = h.center.createCycle({
    scenarioId: scenario.id,
    sessionId: "sess_auto",
    sessionTitle: "自动推进会话",
    goal: "修复结构化输出",
  });
  const diagnosis: EvalDiagnosis = {
    id: "diag_auto",
    scenarioId: scenario.id,
    source: { sessionId: "sess_auto", problemNote: cycle.goal },
    model: "mock/mock-1",
    summary: "输出格式未约束",
    findings: [{
      id: "f1",
      turnIndex: 1,
      category: "prompt",
      rootCause: "回答未输出结构化 GOOD",
      evidence: [{ entryId: "a1", excerpt: "BAD" }],
      confidence: 0.9,
      suggestion: "补充提示词约束",
      expectation: "GOOD",
    }],
    taskDrafts: [makeTask("turn-1", "TASK TARGET", "target")],
    createdAt: now,
  };
  h.store.saveDiagnosis(diagnosis);
  h.center.linkCycleDiagnosis(cycle.id, diagnosis.id);
  let suiteId = "auto-suite";
  if (options.requireTasks !== false) {
    const tasks = [
      makeTask("t-target", "TASK TARGET", "target"),
      makeTask("t-regression", "TASK REGRESSION", "regression"),
      makeTask("t-holdout", "TASK HOLDOUT", "holdout"),
    ];
    const suite = h.center.createCycleSuiteFromTasks(cycle.id, {
      id: suiteId,
      name: "Auto Suite",
      scenarioId: scenario.id,
      tasks,
    });
    suiteId = suite.id;
  }
  const ledger = new AutomationBudgetLedger({ agentHome: h.agentHome, now: h.clock.now });
  ledger.savePolicy(makePolicy(h, scenario.id, options));
  const store = new AutomationStore({ agentHome: h.agentHome, now: h.clock.now });
  const actions = makeActions(h);
  const coordinator = (
    onHook?: ConstructorParameters<typeof AutomationCoordinator>[0]["onHook"],
    options: { maxStepsPerRun?: number } = {},
  ) =>
    new AutomationCoordinator({
      store,
      ledger,
      actions,
      now: h.clock.now,
      ...(onHook ? { onHook } : {}),
      ...(options.maxStepsPerRun !== undefined ? { maxStepsPerRun: options.maxStepsPerRun } : {}),
    });
  return {
    h,
    scenario,
    cycleId: cycle.id,
    suiteId,
    diagnosisId: diagnosis.id,
    ledger,
    store,
    actions,
    coordinator,
  };
}

function installAutoModel(
  h: M7Harness,
  options: { reflectReply?: string; failTarget?: boolean; targetPasses?: boolean } = {},
): void {
  h.kernel.on((input) => input.prompt.includes("EVAL_ANALYSIS_REQUEST"), fakeReply({
    finalText: ANALYSIS_JSON,
    usage: { totalTokens: 30 },
    modelRequests: 1,
  }));
  h.kernel.on((input) => input.prompt.includes("EVAL_REFLECT_REQUEST"), fakeReply({
    finalText: options.reflectReply ?? REFLECT_JSON,
    usage: { totalTokens: 20 },
    modelRequests: 1,
  }));
  h.kernel.on(() => true, (input) => {
    const candidateApplied = (input.promptAppend ?? "").includes("CANDIDATE_GOOD");
    let answer = "BAD";
    if (options.targetPasses) answer = "GOOD";
    else if (candidateApplied) answer = "GOOD";
    else if (!options.failTarget && !input.prompt.includes("TASK TARGET")) answer = "GOOD";
    return fakeReply({
      finalText: JSON.stringify({ answer }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    });
  });
}

function startInput(cycleId: string, partial: Partial<AutomationStartInput> = {}): AutomationStartInput {
  return {
    cycleId,
    requestId: "req-auto-1",
    expectedRevision: 0,
    mode: "improve",
    replayMode: "recorded",
    actor: { role: "user", id: "tester" },
    ...partial,
  };
}

async function waitAttempt(
  world: World,
  predicate: (attempt: NonNullable<ReturnType<AutomationStore["listAttemptsForCycle"]>[number]>) => boolean = () => true,
) {
  let found: ReturnType<AutomationStore["listAttemptsForCycle"]>[number] | undefined;
  await waitFor(() => {
    found = world.store.listAttemptsForCycle(world.cycleId).find(predicate);
    return Boolean(found);
  });
  return found!;
}

describe("M7 A03 automation coordinator", () => {
  it("runs analyze reuse → validate → baseline → quick draft → full → awaiting approval with receipts and ledger totals", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const coordinator = world.coordinator();
    const attempt = await coordinator.start(startInput(world.cycleId));
    expect(attempt.state).toBe("awaiting_approval");
    expect(attempt.reasonCode).toBe("ready_for_approval");
    expect(attempt.step).toBe("decide");
    expect(attempt.jobId).toBeUndefined();
    expect(attempt.proposalId).toBeTruthy();
    expect(attempt.fullRunId).toBeTruthy();
    const receipts = world.store.listReceipts(attempt.id);
    expect(receipts.map((receipt) => `${receipt.step}#${receipt.ordinal}:${receipt.state}`)).toEqual([
      "analyze#0:completed",
      "prepare_suite#0:completed",
      "validate#0:completed",
      "baseline#0:completed",
      "quick#0:completed",
      "full#0:completed",
      "decide#0:completed",
    ]);
    for (const receipt of receipts) {
      expect(receipt.operationKey).toBe(`${attempt.id}:${receipt.step}:${receipt.ordinal}`);
      expect(receipt.settledAt).toBeTypeOf("number");
    }
    const proposal = world.h.center.getProposal(attempt.proposalId!);
    expect(proposal.status).toBe("passed");
    expect(proposal.gatePassed).toBe(true);
    expect(proposal.quickCheck?.passed).toBe(true);
    const usage = world.ledger.getAttemptUsage(attempt.scenarioId, attempt.id);
    expect(usage.unknownUsage).toBe(false);
    expect(usage.totals).toMatchObject({
      suiteRuns: 2,
      quickRuns: 1,
      reflections: 1,
      candidates: 1,
      isolatedTasks: 7,
      modelRequests: 8,
      tokens: 90,
    });
    expect(attempt.usage).toMatchObject({
      suiteRuns: 2,
      quickRuns: 1,
      reflections: 1,
      candidates: 1,
      tokens: 90,
      usageUnknown: false,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
    const events = world.store.listEvents(attempt.id);
    expect(events.some((event) => event.kind === "automation.started")).toBe(true);
    expect(events.some((event) => event.kind === "automation.step_scheduled")).toBe(true);
    expect(events.some((event) => event.kind === "automation.awaiting_approval")).toBe(true);
  });
  it("assist mode stops after baseline with assist_complete and no candidate", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const coordinator = world.coordinator();
    const attempt = await coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-assist" }));
    expect(attempt.state).toBe("stopped");
    expect(attempt.reasonCode).toBe("assist_complete");
    expect(attempt.step).toBe("baseline");
    expect(attempt.baselineRunId).toBeTruthy();
    expect(attempt.proposalId).toBeUndefined();
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.h.center.listProposals()).toEqual([]);
    expect(world.store.listReceipts(attempt.id).map((receipt) => `${receipt.step}:${receipt.state}`)).toEqual([
      "analyze:completed",
      "prepare_suite:completed",
      "validate:completed",
      "baseline:completed",
    ]);
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals).toMatchObject({
      suiteRuns: 1,
      isolatedTasks: 3,
      modelRequests: 3,
      tokens: 30,
      quickRuns: 0,
      candidates: 0,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("stops with not_reproduced when all editable targets already pass, without reflection spend", async () => {
    const world = makeWorld();
    installAutoModel(world.h, { targetPasses: true });
    const coordinator = world.coordinator();
    const attempt = await coordinator.start(startInput(world.cycleId, { mode: "improve", requestId: "req-not-repro" }));
    expect(attempt.state).toBe("stopped");
    expect(attempt.reasonCode).toBe("not_reproduced");
    expect(attempt.proposalId).toBeUndefined();
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.h.center.listProposals()).toEqual([]);
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals).toMatchObject({
      suiteRuns: 1,
      reflections: 0,
      candidates: 0,
      tokens: 30,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("creates the suite synchronously in prepare_suite with a settled receipt", async () => {
    const world = makeWorld({ requireTasks: false });
    const diagnosis = world.h.center.getDiagnosis(world.diagnosisId)!;
    world.h.store.saveDiagnosis({
      ...diagnosis,
      taskDrafts: [
        makeTask("turn-1", "TASK TARGET", "target"),
        makeTask("turn-2", "TASK REGRESSION", "regression"),
        makeTask("turn-3", "TASK HOLDOUT", "holdout"),
      ],
    });
    installAutoModel(world.h);
    const coordinator = world.coordinator();
    const attempt = await coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-prepare" }));
    expect(attempt.state).toBe("stopped");
    expect(attempt.reasonCode).toBe("assist_complete");
    const cycle = world.h.center.getCycle(world.cycleId)!;
    expect(cycle.suiteId).toBeTruthy();
    expect(attempt.suiteId).toBe(cycle.suiteId);
    const receipt = world.store.listReceipts(attempt.id).find((item) => item.step === "prepare_suite")!;
    expect(receipt.state).toBe("completed");
    expect(receipt.resultRef).toEqual({ kind: "eval_suite", id: cycle.suiteId });
    expect(receipt.settledAt).toBeTypeOf("number");
    expect(world.h.center.getSuite(cycle.suiteId!)!.tasks).toHaveLength(3);
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("idempotently replays start, rejects conflicting payloads/revisions/archived cycles and requires hard cap", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const coordinator = world.coordinator();
    await expect(coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-bad-rev",
      expectedRevision: 1,
    }))).rejects.toThrow(/revision_conflict|修订/);
    expect(world.store.listAttemptsForCycle(world.cycleId)).toHaveLength(0);
    expect(world.h.kernel.callCount).toBe(0);

    await expect(coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-hard-cap",
      requireHardTokenCap: true,
    }))).rejects.toThrow();
    expect(world.store.listAttemptsForCycle(world.cycleId)).toHaveLength(0);
    expect(world.h.kernel.callCount).toBe(0);
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);

    const first = await coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-idem" }));
    expect(first.state).toBe("stopped");
    const calls = world.h.kernel.callCount;
    const receipts = world.store.listReceipts(first.id);
    const replay = await coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-idem" }));
    expect(replay.id).toBe(first.id);
    expect(replay.revision).toBe(first.revision);
    expect(world.h.kernel.callCount).toBe(calls);
    expect(world.store.listReceipts(first.id)).toEqual(receipts);
    expect(world.ledger.getAttemptUsage(world.scenario.id, first.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    await expect(coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-idem",
      replayMode: "baseline_mock",
    }))).rejects.toThrow(/请求冲突|不一致/);
    expect(world.store.listAttemptsForCycle(world.cycleId)).toHaveLength(1);
    expect(world.h.kernel.callCount).toBe(calls);

    // A new request cannot start a fresh attempt for a cycle with history; archived cycles are rejected.
    await expect(coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-second",
    }))).rejects.toThrow();
    expect(world.store.listAttemptsForCycle(world.cycleId)).toHaveLength(1);

    const archivedWorld = makeWorld();
    installAutoModel(archivedWorld.h);
    archivedWorld.h.center.archiveCycle(archivedWorld.cycleId);
    await expect(archivedWorld.coordinator().start(startInput(archivedWorld.cycleId, {
      mode: "assist",
      requestId: "req-archived",
    }))).rejects.toThrow(/cycle_inactive|归档/);
    expect(archivedWorld.store.listAttemptsForCycle(archivedWorld.cycleId)).toHaveLength(0);
    expect(archivedWorld.h.kernel.callCount).toBe(0);
  });

  it("starts with requireHardTokenCap when provider accounting is verified hard-capped", async () => {
    const world = makeWorld({ tokenAccounting: "hard_capped", providerTokenLimitVerified: true });
    installAutoModel(world.h);
    const coordinator = world.coordinator();
    const attempt = await coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-hard-ok",
      requireHardTokenCap: true,
    }));
    expect(attempt.state).toBe("stopped");
    expect(attempt.reasonCode).toBe("assist_complete");
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals.tokens).toBe(30);
  });

  it("rejects a second active start with BUSY without extra calls", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const gate = world.h.kernel.hold("TASK TARGET");
    const coordinator = world.coordinator();
    const firstPromise = coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-active-1" }));
    await gate.waitUntilEntered();
    const active = await waitAttempt(world, (attempt) => Boolean(attempt.jobId));
    await expect(coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-active-2",
    }))).rejects.toThrow(/job_in_flight|已有/);
    expect(world.store.listAttemptsForCycle(world.cycleId)).toHaveLength(1);
    expect(world.h.kernel.callCount).toBe(1);
    gate.release(fakeReply({
      finalText: JSON.stringify({ answer: "BAD" }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    }));
    const finished = await firstPromise;
    expect(finished.id).toBe(active.id);
    expect(finished.state).toBe("stopped");
    expect(finished.reasonCode).toBe("assist_complete");
    expect(world.h.kernel.callCount).toBe(3);
  });

  it("guards the drive loop with maxStepsPerRun and never spins forever", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const coordinator = world.coordinator(undefined, { maxStepsPerRun: 1 });
    const attempt = await coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-loop" }));
    expect(attempt.state).toBe("failed");
    expect(attempt.reasonCode).toBe("unsupported_operation");
    expect(attempt.nextAction ?? "").toMatch(/最大步骤数/);
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
    const events = world.store.listEvents(attempt.id);
    expect(events.some((event) => (event.reason ?? "").includes("最大步骤数"))).toBe(true);
  });

  it("runs a manual eval job alongside automation without locking the job queue", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    let targetCalls = 0;
    const gate = world.h.kernel.hold((input) => {
      if (!input.prompt.includes("TASK TARGET")) return false;
      targetCalls += 1;
      return targetCalls === 1;
    });
    const coordinator = world.coordinator();
    const autoPromise = coordinator.start(startInput(world.cycleId, { mode: "assist", requestId: "req-manual-parallel" }));
    await gate.waitUntilEntered();
    const active = await waitAttempt(world, (attempt) => Boolean(attempt.jobId));
    const manualJob = world.h.center.runEvalAsync({ suiteId: world.suiteId });
    expect(manualJob.id).not.toBe(active.jobId);
    expect(world.h.center.isJobInFlight(manualJob.id)).toBe(true);
    gate.release(fakeReply({
      finalText: JSON.stringify({ answer: "BAD" }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    }));
    const autoResult = await autoPromise;
    const manualResult = await world.h.center.waitForJobExit(manualJob.id);
    expect(autoResult.state).toBe("stopped");
    expect(autoResult.reasonCode).toBe("assist_complete");
    expect(manualResult.status).toBe("completed");
    expect(manualResult.kind).toBe("eval_run");
    expect(world.h.kernel.callCount).toBe(6);
    expect(world.ledger.getAttemptUsage(world.scenario.id, autoResult.id).totals.tokens).toBe(30);
    expect(world.h.center.isJobInFlight(manualResult.id)).toBe(false);
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("crash after_intent keeps the reserved receipt/jobId with zero calls and resumes the same intent", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const crashed = world.coordinator((point) => {
      if (point === "after_intent") throw new Error("boom-after-intent");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-crash-intent",
    }))).rejects.toThrow("boom-after-intent");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    expect(before.state).toBe("running");
    expect(before.step).toBe("baseline");
    const baselineReceipt = world.store.listReceipts(before.id).find((receipt) => receipt.step === "baseline")!;
    expect(baselineReceipt.state).toBe("reserved");
    expect(baselineReceipt.jobId).toBeTruthy();
    expect(baselineReceipt.operationKey).toBe(`${before.id}:baseline:0`);
    expect(baselineReceipt.attemptRevision).toBe(before.revision);
    expect(world.h.center.findJob(baselineReceipt.jobId!)).toBeNull();
    expect(world.h.kernel.callCount).toBe(0);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).unknownUsage).toBe(false);

    world.h.restart();
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: before.id,
      action: "retryable_intent_paused",
      state: "paused",
      reasonCode: "restart_required",
      jobId: baselineReceipt.jobId,
    })]);
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.reasonCode).toBe("restart_required");
    expect(paused.jobId).toBeUndefined();
    expect(world.store.getReceipt(before.id, "baseline", 0)!.jobId).toBe(baselineReceipt.jobId);
    expect(world.h.kernel.callCount).toBe(0);

    const treeBefore = hashTree(world.h.agentHome);
    expect(recovered.recoverOnStartup().recovered).toEqual([]);
    expect(hashTree(world.h.agentHome)).toEqual(treeBefore);

    const resumed = await recovered.resume({
      attemptId: before.id,
      requestId: "resume-intent",
      expectedRevision: paused.revision,
    });
    expect(resumed.state).toBe("stopped");
    expect(resumed.reasonCode).toBe("assist_complete");
    expect(world.h.kernel.callCount).toBe(3);
    const baselineJobs = world.h.store.listJobs().filter((job) => job.id === baselineReceipt.jobId);
    expect(baselineJobs).toHaveLength(1);
    expect(baselineJobs[0]).toMatchObject({
      status: "completed",
      operationKey: baselineReceipt.operationKey,
      attemptRevision: baselineReceipt.attemptRevision,
    });
    const receipts = world.store.listReceipts(before.id);
    expect(receipts.filter((receipt) => receipt.step === "baseline")).toHaveLength(1);
    expect(receipts.find((receipt) => receipt.step === "baseline")!.state).toBe("completed");
    expect(receipts.find((receipt) => receipt.step === "baseline")!.operationKey).toBe(baselineReceipt.operationKey);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("crash after_job_saved keeps a queued job unstarted, then recovery retries the same jobId/operationKey", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const blockerGate = deferred<void>();
    const blockerStarted = deferred<void>();
    const blocker = world.h.center.enqueueJob(
      "eval_run",
      async () => {
        blockerStarted.resolve();
        await blockerGate.promise;
        return { kind: "eval_run", id: "run_blocker_keep" };
      },
      { targetId: "blocker" },
    );
    await blockerStarted.promise;
    expect(world.h.center.findJob(blocker.id)!.status).toBe("running");
    const crashed = world.coordinator((point) => {
      if (point === "after_job_saved") throw new Error("boom-after-job-saved");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-crash-job-saved",
    }))).rejects.toThrow("boom-after-job-saved");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    expect(before.state).toBe("running");
    const baselineReceipt = world.store.listReceipts(before.id).find((receipt) => receipt.step === "baseline")!;
    expect(baselineReceipt.state).toBe("reserved");
    const savedJob = world.h.center.findJob(baselineReceipt.jobId!)!;
    expect(savedJob.status).toBe("queued");
    expect(savedJob.startedAt).toBeUndefined();
    expect(savedJob.operationKey).toBe(baselineReceipt.operationKey);
    expect(savedJob.attemptRevision).toBe(baselineReceipt.attemptRevision);
    expect(world.h.kernel.callCount).toBe(0);

    world.h.restart();
    const interrupted = world.h.store.getJob(baselineReceipt.jobId!)!;
    expect(interrupted.status).toBe("failed");
    expect(interrupted.startedAt).toBeUndefined();
    expect(interrupted.error).toContain("上次进程中断");
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: before.id,
      action: "retryable_intent_paused",
      state: "paused",
      reasonCode: "restart_required",
      jobId: baselineReceipt.jobId,
    })]);
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.jobId).toBeUndefined();
    expect(world.h.kernel.callCount).toBe(0);

    const resumed = await recovered.resume({
      attemptId: before.id,
      requestId: "resume-job-saved",
      expectedRevision: paused.revision,
    });
    expect(resumed.state).toBe("stopped");
    expect(resumed.reasonCode).toBe("assist_complete");
    expect(world.h.kernel.callCount).toBe(3);
    const finalJob = world.h.center.findJob(baselineReceipt.jobId!)!;
    expect(finalJob.status).toBe("completed");
    expect(finalJob.operationKey).toBe(baselineReceipt.operationKey);
    expect(finalJob.attemptRevision).toBe(baselineReceipt.attemptRevision);
    expect(world.h.store.listJobs().filter((job) => job.id === baselineReceipt.jobId)).toHaveLength(1);
    expect(world.store.listReceipts(before.id).filter((receipt) => receipt.step === "baseline")).toHaveLength(1);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
    // Old process's blocker stays parked; nothing from the rebuilt service is blocked on it.
    expect(blockerGate.settled()).toBe(false);
  });

  it("crash after_job_result reconciles the persisted completed result without new calls or duplicate drafts", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const crashed = world.coordinator((point, info) => {
      if (point === "after_job_result" && info.step === "baseline") throw new Error("boom-after-job-result");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-crash-result",
    }))).rejects.toThrow("boom-after-job-result");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    const receiptBefore = world.store.listReceipts(before.id).find((receipt) => receipt.step === "baseline")!;
    expect(receiptBefore.state).toBe("running");
    const job = world.h.center.findJob(before.jobId!)!;
    expect(job.status).toBe("completed");
    expect(job.resultRef).toBeTruthy();
    expect(before.baselineRunId).toBeUndefined();
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });

    world.h.restart();
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: before.id,
      action: "consumed_completed",
      state: "paused",
      reasonCode: "restart_required",
      jobId: job.id,
    })]);
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.reasonCode).toBe("restart_required");
    expect(paused.jobId).toBeUndefined();
    expect(paused.baselineRunId).toBe(job.resultRef!.id);
    const receiptAfter = world.store.getReceipt(before.id, "baseline", 0)!;
    expect(receiptAfter.state).toBe("completed");
    expect(receiptAfter.resultRef).toEqual(job.resultRef);
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals.tokens).toBe(30);
    const tree = hashTree(world.h.agentHome);
    expect(recovered.recoverOnStartup().recovered).toEqual([]);
    expect(hashTree(world.h.agentHome)).toEqual(tree);

    const resumed = await recovered.resume({
      attemptId: before.id,
      requestId: "resume-completed",
      expectedRevision: paused.revision,
    });
    expect(resumed.state).toBe("stopped");
    expect(resumed.reasonCode).toBe("assist_complete");
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.store.getReceipt(before.id, "baseline", 0)!.settledAt).toBe(receiptAfter.settledAt);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    expect(world.h.center.listProposals()).toEqual([]);
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("crash after_receipt_settled leaves the result unlinked yet idempotently recovered without duplicate calls", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const crashed = world.coordinator((point, info) => {
      if (point === "after_receipt_settled" && info.step === "baseline") throw new Error("boom-after-settled");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-crash-settled",
    }))).rejects.toThrow("boom-after-settled");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    const receiptBefore = world.store.listReceipts(before.id).find((receipt) => receipt.step === "baseline")!;
    expect(receiptBefore.state).toBe("completed");
    expect(receiptBefore.settledAt).toBeTypeOf("number");
    const job = world.h.center.findJob(before.jobId!)!;
    expect(job.status).toBe("completed");
    expect(before.baselineRunId).toBeUndefined();
    expect(world.h.kernel.callCount).toBe(3);

    world.h.restart();
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: before.id,
      action: "consumed_completed",
      state: "paused",
      reasonCode: "restart_required",
    })]);
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.baselineRunId).toBe(job.resultRef!.id);
    expect(paused.jobId).toBeUndefined();
    const receiptAfter = world.store.getReceipt(before.id, "baseline", 0)!;
    expect(receiptAfter.state).toBe("completed");
    expect(receiptAfter.settledAt).toBe(receiptBefore.settledAt);
    expect(receiptAfter.resultRef).toEqual(job.resultRef);
    expect(world.h.kernel.callCount).toBe(3);

    const resumed = await recovered.resume({
      attemptId: before.id,
      requestId: "resume-settled",
      expectedRevision: paused.revision,
    });
    expect(resumed.state).toBe("stopped");
    expect(resumed.reasonCode).toBe("assist_complete");
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.store.listReceipts(before.id).filter((receipt) => receipt.step === "baseline")).toHaveLength(1);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("crash with the model call in flight fails closed: ledger unknown, receipt unknown and no automatic resend", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const gate = world.h.kernel.hold("TASK TARGET");
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-crash-inflight",
    }));
    startPromise.catch(() => undefined);
    await gate.waitUntilEntered();
    const attempt = await waitAttempt(world, (item) => Boolean(item.jobId));
    const jobId = attempt.jobId!;
    const receiptBefore = world.store.listReceipts(attempt.id).find((receipt) => receipt.step === "baseline")!;
    expect(receiptBefore.state).toBe("running");
    const usageBefore = world.ledger.getAttemptUsage(world.scenario.id, attempt.id);
    expect(usageBefore.unknownUsage).toBe(false);
    expect(usageBefore.entries.some((entry) => entry.state === "reserved")).toBe(true);

    // Simulated process death while the model call never returned: rebuild with a fresh kernel.
    world.h.restart({ freshKernel: true });
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: attempt.id,
      action: "unknown_result_paused",
      state: "paused",
      reasonCode: "budget_exhausted",
      jobId,
    })]);
    const paused = world.store.getAttempt(attempt.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.reasonCode).toBe("budget_exhausted");
    expect(paused.jobId).toBeUndefined();
    expect(paused.baselineRunId).toBeUndefined();
    expect(paused.usage.usageUnknown).toBe(true);
    expect(paused.usage.tokens).toBeNull();
    expect(world.store.getReceipt(attempt.id, "baseline", 0)!.state).toBe("unknown");
    const usage = world.ledger.getAttemptUsage(world.scenario.id, attempt.id);
    expect(usage.unknownUsage).toBe(true);
    expect(usage.entries.some((entry) => entry.state === "unknown")).toBe(true);
    expect(usage.entries.some((entry) =>
      entry.state === "unknown" && ((entry.reserved.modelRequests ?? 0) > 0 || (entry.reserved.isolatedTasks ?? 0) > 0)
    )).toBe(true);
    expect(world.h.kernel.callCount).toBe(0);

    const resumeBlocked = await recovered.resume({
      attemptId: attempt.id,
      requestId: "resume-unknown",
      expectedRevision: paused.revision,
    });
    expect(resumeBlocked.state).toBe("paused");
    expect(resumeBlocked.reasonCode).toBe("budget_exhausted");
    expect(world.h.kernel.callCount).toBe(0);

    const taken = await recovered.takeover({
      attemptId: attempt.id,
      requestId: "takeover-unknown",
      expectedRevision: resumeBlocked.revision,
    });
    expect(taken.state).toBe("stopped");
    expect(taken.reasonCode).toBe("taken_over");
    expect(taken.jobId).toBeUndefined();
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
    const capacity = world.ledger.checkCapacity({
      scenarioId: world.scenario.id,
      attemptId: "att_new_probe",
    });
    expect(capacity.ok).toBe(false);
    if (!capacity.ok) expect(capacity.reason).toBe("usage_unknown");
    await expect(recovered.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-after-takeover",
    }))).rejects.toThrow();
    expect(world.h.kernel.callCount).toBe(0);
  });

  it("refuses to consume a completed job whose operationKey/revision no longer match the receipt", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const crashed = world.coordinator((point, info) => {
      if (point === "after_job_result" && info.step === "baseline") throw new Error("boom-tamper");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-tamper",
    }))).rejects.toThrow("boom-tamper");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    const job = world.h.center.findJob(before.jobId!)!;
    world.h.store.saveJob({ ...job, operationKey: "att_foreign:baseline:0" });
    world.h.restart();
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: before.id,
      action: "unknown_result_paused",
      state: "paused",
    })]);
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.baselineRunId).toBeUndefined();
    expect(world.store.getReceipt(before.id, "baseline", 0)!.state).toBe("unknown");
    expect(world.h.kernel.callCount).toBe(3);
    // A late duplicate start replay returns the stored attempt without touching calls or receipts.
    const replay = await recovered.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-tamper",
    }));
    expect(replay.id).toBe(before.id);
    expect(world.h.kernel.callCount).toBe(3);
  });

  it("cancels a queued baseline job with zero model calls, persisting stopping until the runner exits", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const blockerGate = deferred<void>();
    const blockerStarted = deferred<void>();
    world.h.center.enqueueJob(
      "eval_run",
      async () => {
        blockerStarted.resolve();
        await blockerGate.promise;
        return { kind: "eval_run", id: "run_blocker_queued" };
      },
      { targetId: "blocker-queued" },
    );
    await blockerStarted.promise;
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-queued-cancel",
    }));
    startPromise.catch(() => undefined);
    const attempt = await waitAttempt(world, (item) => Boolean(item.jobId));
    const jobId = attempt.jobId!;
    await waitFor(() => world.h.center.findJob(jobId)?.status === "queued");
    const receiptBefore = world.store.listReceipts(attempt.id).find((receipt) => receipt.step === "baseline")!;
    expect(["reserved", "running"]).toContain(receiptBefore.state);
    expect(world.h.kernel.callCount).toBe(0);

    const cancelPromise = coordinator.cancel({ attemptId: attempt.id, requestId: "cancel-queued", expectedRevision: attempt.revision });
    await waitFor(() => world.store.getAttempt(attempt.id)?.state === "stopping");
    const stopping = world.store.getAttempt(attempt.id)!;
    expect(stopping.state).toBe("stopping");
    expect(stopping.jobId).toBe(jobId);
    expect(world.h.center.findJob(jobId)!.status).toBe("cancelled");
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals.suiteRuns).toBe(0);
    expect(world.h.kernel.callCount).toBe(0);

    blockerGate.resolve();
    const cancelled = await cancelPromise;
    await startPromise;
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.reasonCode).toBe("cancelled_by_user");
    const final = world.store.getAttempt(attempt.id)!;
    expect(final.state).toBe("cancelled");
    expect(final.jobId).toBeUndefined();
    expect(world.h.center.isJobInFlight(jobId)).toBe(false);
    expect(world.h.center.findJob(jobId)!.status).toBe("cancelled");
    expect(world.h.kernel.callCount).toBe(0);
    const receipt = world.store.getReceipt(attempt.id, "baseline", 0)!;
    expect(receipt.state).toBe("cancelled");
    expect(receipt.actualUsage?.tokens).toBe(0);
    const usage = world.ledger.getAttemptUsage(world.scenario.id, attempt.id);
    expect(usage.unknownUsage).toBe(false);
    expect(usage.totals).toMatchObject({ suiteRuns: 0, tokens: 0, modelRequests: 0 });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("cancels a running quick job: settled actual usage is kept, unknown remainder retained, no candidate passed", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const candidateGate = world.h.kernel.hold((input) => (input.promptAppend ?? "").includes("CANDIDATE_GOOD"));
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "improve",
      requestId: "req-running-cancel",
    }));
    startPromise.catch(() => undefined);
    await candidateGate.waitUntilEntered();
    const attempt = await waitAttempt(world, (item) => Boolean(item.jobId) && item.step === "quick");
    const jobId = attempt.jobId!;
    const before = world.store.getAttempt(attempt.id)!;
    expect(before.state).toBe("running");
    const callsBefore = world.h.kernel.callCount;

    const cancelled = await coordinator.cancel({
      attemptId: attempt.id,
      requestId: "cancel-running",
      expectedRevision: before.revision,
    });
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.reasonCode).toBe("cancelled_by_user");
    await startPromise;
    const final = world.store.getAttempt(attempt.id)!;
    expect(final.state).toBe("cancelled");
    expect(final.jobId).toBeUndefined();
    expect(world.h.center.isJobInFlight(jobId)).toBe(false);
    expect(world.h.center.findJob(jobId)!.status).toBe("cancelled");
    expect(world.h.kernel.callCount).toBe(callsBefore);
    const quickReceipt = world.store.listReceipts(attempt.id).find((receipt) => receipt.step === "quick")!;
    expect(quickReceipt.state).toBe("cancelled");
    const proposals = world.h.center.listProposals().filter((proposal) => proposal.cycleId === world.cycleId);
    expect(proposals.every((proposal) => proposal.status !== "passed" && proposal.gatePassed !== true)).toBe(true);
    const usage = world.ledger.getAttemptUsage(world.scenario.id, attempt.id);
    const entries = usage.entries;
    expect(entries.some((entry) => entry.state === "settled" && entry.actual?.tokens === 30)).toBe(true);
    expect(entries.some((entry) => entry.state === "settled" && entry.actual?.tokens === 20)).toBe(true);
    expect(usage.unknownUsage).toBe(true);
    expect(entries.some((entry) =>
      entry.state === "unknown" && ((entry.reserved.modelRequests ?? 0) > 0 || (entry.reserved.isolatedTasks ?? 0) > 0)
    )).toBe(true);
    expect(final.usage.usageUnknown).toBe(true);
    expect(final.usage.tokens).toBeNull();
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("pauses in-flight work until the current step finishes, then resumes after explicit confirmation", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const gate = world.h.kernel.hold("TASK TARGET");
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-pause",
    }));
    await gate.waitUntilEntered();
    const running = await waitAttempt(world, (item) => Boolean(item.jobId));
    const paused = await coordinator.pause({
      attemptId: running.id,
      requestId: "pause-1",
      expectedRevision: running.revision,
    });
    expect(paused.state).toBe("paused");
    expect(paused.reasonCode).toBe("paused_by_user");
    expect(paused.jobId).toBe(running.jobId);
    expect(world.store.getAttempt(running.id)!.state).toBe("paused");
    gate.release(fakeReply({
      finalText: JSON.stringify({ answer: "BAD" }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    }));
    const afterStart = await startPromise;
    const settled = world.store.getAttempt(running.id)!;
    expect(afterStart.id).toBe(running.id);
    expect(settled.state).toBe("paused");
    expect(settled.reasonCode).toBe("paused_by_user");
    expect(settled.jobId).toBeUndefined();
    expect(settled.baselineRunId).toBeTruthy();
    expect(world.store.getReceipt(running.id, "baseline", 0)!.state).toBe("completed");
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, running.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    // Duplicate pause is idempotent and does not rewrite revision.
    const pausedAgain = await coordinator.pause({ attemptId: running.id, requestId: "pause-2" });
    expect(pausedAgain.revision).toBe(settled.revision);
    expect(world.h.kernel.callCount).toBe(3);

    const resumed = await coordinator.resume({
      attemptId: running.id,
      requestId: "resume-1",
      expectedRevision: settled.revision,
    });
    expect(resumed.state).toBe("stopped");
    expect(resumed.reasonCode).toBe("assist_complete");
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, running.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("resume revalidates policy authorization and stops paused not_authorized without calls", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const gate = world.h.kernel.hold("TASK TARGET");
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-policy-change",
    }));
    await gate.waitUntilEntered();
    const running = await waitAttempt(world, (item) => Boolean(item.jobId));
    await coordinator.pause({ attemptId: running.id, requestId: "pause-policy" });
    gate.release(fakeReply({
      finalText: JSON.stringify({ answer: "BAD" }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    }));
    await startPromise;
    const paused = world.store.getAttempt(running.id)!;
    expect(paused.state).toBe("paused");
    const policy = world.ledger.getPolicy(world.scenario.id)!;
    world.ledger.savePolicy({ ...policy, revision: 2, updatedAt: world.h.clock.now() });
    const result = await coordinator.resume({
      attemptId: running.id,
      requestId: "resume-policy",
      expectedRevision: paused.revision,
    });
    expect(result.state).toBe("paused");
    expect(result.reasonCode).toBe("not_authorized");
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, running.id).totals.tokens).toBe(30);
  });

  it("stops stale_evidence after a task revision change during a running baseline while preserving the old result", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const gate = world.h.kernel.hold("TASK TARGET");
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "improve",
      requestId: "req-drift-after-job",
    }));
    await gate.waitUntilEntered();
    const running = await waitAttempt(world, (item) => Boolean(item.jobId));
    const suite = world.h.center.getSuite(world.suiteId)!;
    const updatedSuite = world.h.center.updateSuite(suite.id, {
      id: suite.id,
      name: `${suite.name} v2`,
      scenarioId: suite.scenarioId!,
      tasks: suite.tasks,
    });
    expect(updatedSuite.updatedAt).not.toBe(suite.updatedAt);
    gate.release(fakeReply({
      finalText: JSON.stringify({ answer: "BAD" }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    }));
    const final = await startPromise;
    expect(final.state).toBe("paused");
    expect(final.reasonCode).toBe("stale_evidence");
    expect(final.jobId).toBeUndefined();
    expect(final.baselineRunId).toBeTruthy();
    expect(final.proposalId).toBeUndefined();
    const baselineReceipt = world.store.getReceipt(running.id, "baseline", 0)!;
    expect(baselineReceipt.state).toBe("completed");
    expect(baselineReceipt.resultRef?.id).toBe(final.baselineRunId);
    expect(world.h.store.getRun(final.baselineRunId!)).toBeTruthy();
    expect(world.h.kernel.callCount).toBe(3);
    expect(world.ledger.getAttemptUsage(world.scenario.id, running.id).totals).toMatchObject({
      suiteRuns: 1,
      tokens: 30,
      quickRuns: 0,
    });
  });

  it("stops stale_evidence when the goal changes before a recovered pending intent resumes", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const crashed = world.coordinator((point) => {
      if (point === "after_intent") throw new Error("boom-goal-intent");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-drift-before",
    }))).rejects.toThrow("boom-goal-intent");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    world.h.restart();
    const recovered = world.coordinator();
    recovered.recoverOnStartup();
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    world.h.center.updateCycleFields(world.cycleId, { goal: "目标摘要已改变" });
    const result = await recovered.resume({
      attemptId: before.id,
      requestId: "resume-stale",
      expectedRevision: paused.revision,
    });
    expect(result.state).toBe("paused");
    expect(result.reasonCode).toBe("stale_evidence");
    expect(result.jobId).toBeUndefined();
    expect(world.h.kernel.callCount).toBe(0);
    const baselineReceipt = world.store.getReceipt(before.id, "baseline", 0)!;
    expect(baselineReceipt.state).toBe("cancelled");
    expect(baselineReceipt.actualUsage?.tokens).toBe(0);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 0,
      tokens: 0,
    });
    const taken = await recovered.takeover({
      attemptId: before.id,
      requestId: "takeover-stale",
      expectedRevision: result.revision,
    });
    expect(taken.state).toBe("stopped");
    expect(taken.reasonCode).toBe("taken_over");
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

  it("protects automation-referenced runs from pruning and skips pruning when automation records are corrupt", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const attempt = await world.coordinator().start(startInput(world.cycleId, {
      mode: "improve",
      requestId: "req-retention",
    }));
    expect(attempt.state).toBe("awaiting_approval");
    const baselineRun = world.h.store.getRun(attempt.baselineRunId!)!;
    const fullRun = world.h.store.getRun(attempt.fullRunId!)!;
    const oldRunId = "run_old_dummy0001";
    const receiptOnlyRunId = "run_receiptonly01";
    world.h.store.saveRun({
      ...baselineRun,
      id: oldRunId,
      startedAt: baselineRun.startedAt - 500_000,
      finishedAt: (baselineRun.finishedAt ?? baselineRun.startedAt) - 500_000,
    });
    world.h.store.saveRun({
      ...baselineRun,
      id: receiptOnlyRunId,
      startedAt: baselineRun.startedAt - 400_000,
      finishedAt: (baselineRun.finishedAt ?? baselineRun.startedAt) - 400_000,
    });
    const baselineReceipt = world.store.listReceipts(attempt.id).find((receipt) => receipt.step === "baseline")!;
    const { jobId: _jobId, ...receiptRest } = baselineReceipt;
    world.store.saveReceipt(StepReceiptSchema.parse({
      ...receiptRest,
      attemptId: "att_retention",
      operationKey: "att_retention:baseline:0",
      resultRef: { kind: "eval_run", id: receiptOnlyRunId },
    }));
    const removed = world.h.store.pruneRuns(1);
    expect(removed).toContain(oldRunId);
    expect(removed).not.toContain(attempt.baselineRunId);
    expect(removed).not.toContain(attempt.fullRunId);
    expect(removed).not.toContain(receiptOnlyRunId);
    const remaining = world.h.store.listRuns().map((run) => run.id);
    expect(remaining).toContain(attempt.baselineRunId);
    expect(remaining).toContain(attempt.fullRunId);
    expect(remaining).toContain(fullRun.id);
    expect(remaining).toContain(receiptOnlyRunId);
    expect(remaining).not.toContain(oldRunId);

    writeFileSync(path.join(world.store.root, "attempts", "corrupt.json"), "{ not-json", "utf8");
    const corruptOldId = "run_corrupt_old01";
    world.h.store.saveRun({
      ...baselineRun,
      id: corruptOldId,
      startedAt: baselineRun.startedAt - 600_000,
      finishedAt: (baselineRun.finishedAt ?? baselineRun.startedAt) - 600_000,
    });
    const beforePrune = world.h.store.listRuns().map((run) => run.id);
    expect(world.h.store.pruneRuns(1)).toEqual([]);
    expect(world.h.store.listRuns().map((run) => run.id)).toEqual(beforePrune);
    expect(world.h.store.listRuns().some((run) => run.id === corruptOldId)).toBe(true);
  });

  it("runs an analyze job through the injected action, settles diagnosis budget, then prepares the suite", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const freshCycle = world.h.center.createCycle({
      scenarioId: world.scenario.id,
      sessionId: "sess_fresh",
      sessionTitle: "新会话",
      goal: "修复结构化输出",
    });
    const entries: SessionEntryView[] = [
      { id: "u1", parentId: null, ts: 1000, author: "user", blocks: [{ type: "text", text: "PROMPT_EVAL_QUESTION 分析链路" }] },
      { id: "a1", parentId: null, ts: 1100, author: "assistant", blocks: [{ type: "text", text: "BAD" }] },
    ];
    const actions: AutomationCoordinatorActions = {
      ...world.actions,
      enqueueAnalyze: (cycleId, request) => world.h.center.enqueueJob(
        "cycle_analyze",
        async (ctx) => {
          const diagnosis = await world.h.center.analyzeSession({
            input: { sessionId: "sess_fresh", problemNote: "修复结构化输出" },
            scenario: world.h.scenarios.get(world.scenario.id)!,
            entries,
            sessionId: "sess_fresh",
            signal: ctx.signal,
          });
          if (ctx.signal.aborted) throw new Error("已取消");
          const confirmed = {
            ...diagnosis,
            taskDrafts: [
              makeTask("turn-1", "TASK TARGET", "target"),
              makeTask("turn-2", "TASK REGRESSION", "regression"),
              makeTask("turn-3", "TASK HOLDOUT", "holdout"),
            ],
          };
          world.h.store.saveDiagnosis(confirmed);
          world.h.center.linkCycleDiagnosis(cycleId, confirmed.id);
          return { kind: "eval_diagnosis", id: confirmed.id };
        },
        { cycleId, targetId: cycleId },
        { jobId: request.jobId, automation: request.automation },
      ),
    };
    const coordinator = new AutomationCoordinator({
      store: world.store,
      ledger: world.ledger,
      actions,
      now: world.h.clock.now,
    });
    const attempt = await coordinator.start(startInput(freshCycle.id, {
      mode: "assist",
      requestId: "req-analyze-job",
    }));
    expect(attempt.state).toBe("stopped");
    expect(attempt.reasonCode).toBe("assist_complete");
    expect(attempt.diagnosisId).toBeTruthy();
    const analyzeReceipt = world.store.listReceipts(attempt.id).find((receipt) => receipt.step === "analyze")!;
    expect(analyzeReceipt.state).toBe("completed");
    expect(analyzeReceipt.resultRef).toEqual({ kind: "eval_diagnosis", id: attempt.diagnosisId });
    const analyzeJob = world.h.center.findJob(analyzeReceipt.jobId!)!;
    expect(analyzeJob).toMatchObject({
      kind: "cycle_analyze",
      status: "completed",
      cycleId: freshCycle.id,
      operationKey: `${attempt.id}:analyze:0`,
    });
    expect(analyzeJob.resultRef).toEqual({ kind: "eval_diagnosis", id: attempt.diagnosisId });
    expect(world.h.kernel.callCount).toBe(4);
    expect(world.h.kernel.callsMatching("EVAL_ANALYSIS_REQUEST")).toHaveLength(1);
    const usage = world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals;
    expect(usage).toMatchObject({
      diagnoses: 1,
      suiteRuns: 1,
      isolatedTasks: 3,
      tokens: 60,
    });
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).unknownUsage).toBe(false);
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
    const cycle = world.h.center.getCycle(freshCycle.id)!;
    expect(cycle.diagnosisId).toBe(attempt.diagnosisId);
    expect(cycle.suiteId).toBeTruthy();
    expect(world.store.listReceipts(attempt.id).map((receipt) => `${receipt.step}:${receipt.state}`)).toEqual([
      "analyze:completed",
      "prepare_suite:completed",
      "validate:completed",
      "baseline:completed",
    ]);
  });

  it("takeover on a queued job persists stopping until runner exit, then unlocks with taken_over", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const blockerGate = deferred<void>();
    const blockerStarted = deferred<void>();
    world.h.center.enqueueJob(
      "eval_run",
      async () => {
        blockerStarted.resolve();
        await blockerGate.promise;
        return { kind: "eval_run", id: "run_blocker_takeover" };
      },
      { targetId: "blocker-takeover" },
    );
    await blockerStarted.promise;
    const coordinator = world.coordinator();
    const startPromise = coordinator.start(startInput(world.cycleId, {
      mode: "assist",
      requestId: "req-takeover-queued",
    }));
    startPromise.catch(() => undefined);
    const attempt = await waitAttempt(world, (item) => Boolean(item.jobId));
    const jobId = attempt.jobId!;
    await waitFor(() => world.h.center.findJob(jobId)?.status === "queued");
    const takeoverPromise = coordinator.takeover({
      attemptId: attempt.id,
      requestId: "takeover-queued",
      expectedRevision: attempt.revision,
    });
    await waitFor(() => world.store.getAttempt(attempt.id)?.state === "stopping");
    const stopping = world.store.getAttempt(attempt.id)!;
    expect(stopping.state).toBe("stopping");
    expect(stopping.reasonCode).toBe("taken_over");
    expect(stopping.jobId).toBe(jobId);
    blockerGate.resolve();
    const taken = await takeoverPromise;
    await startPromise;
    expect(taken.state).toBe("stopped");
    expect(taken.reasonCode).toBe("taken_over");
    expect(taken.jobId).toBeUndefined();
    expect(world.h.center.isJobInFlight(jobId)).toBe(false);
    expect(world.h.center.findJob(jobId)!.status).toBe("cancelled");
    expect(world.h.kernel.callCount).toBe(0);
    expect(world.ledger.getAttemptUsage(world.scenario.id, attempt.id).totals).toMatchObject({
      suiteRuns: 0,
      tokens: 0,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
    // Duplicate takeover is idempotent and does not rewrite state/revision.
    const duplicate = await coordinator.takeover({ attemptId: attempt.id, requestId: "takeover-queued-2" });
    expect(duplicate.revision).toBe(taken.revision);
    expect(duplicate.state).toBe("stopped");
  });

  it("crash after a completed quick job recovers the existing draft once and finishes full without duplicate proposals", async () => {
    const world = makeWorld();
    installAutoModel(world.h);
    const crashed = world.coordinator((point, info) => {
      if (point === "after_job_result" && info.step === "quick") throw new Error("boom-quick-draft");
    });
    await expect(crashed.start(startInput(world.cycleId, {
      mode: "improve",
      requestId: "req-crash-quick",
    }))).rejects.toThrow("boom-quick-draft");
    const before = world.store.listAttemptsForCycle(world.cycleId)[0]!;
    expect(before.step).toBe("quick");
    const quickReceiptBefore = world.store.listReceipts(before.id).find((receipt) => receipt.step === "quick")!;
    expect(quickReceiptBefore.state).toBe("running");
    const quickJob = world.h.center.findJob(before.jobId!)!;
    expect(quickJob.status).toBe("completed");
    expect(quickJob.resultRef).toBeTruthy();
    const proposalsBefore = world.h.center.listProposals().filter((proposal) => proposal.cycleId === world.cycleId);
    expect(proposalsBefore).toHaveLength(1);
    const draftId = proposalsBefore[0]!.id;
    expect(quickJob.resultRef).toEqual({ kind: "eval_proposal", id: draftId });
    const callsAfterQuick = world.h.kernel.callCount;
    expect(callsAfterQuick).toBeGreaterThan(3);

    world.h.restart();
    const recovered = world.coordinator();
    const summary = recovered.recoverOnStartup();
    expect(summary.recovered).toEqual([expect.objectContaining({
      attemptId: before.id,
      action: "consumed_completed",
      state: "paused",
      reasonCode: "restart_required",
    })]);
    const paused = world.store.getAttempt(before.id)!;
    expect(paused.state).toBe("paused");
    expect(paused.proposalId).toBe(draftId);
    expect(paused.jobId).toBeUndefined();
    expect(world.store.getReceipt(before.id, "quick", 0)!.state).toBe("completed");
    expect(world.h.center.listProposals().filter((proposal) => proposal.cycleId === world.cycleId)).toHaveLength(1);
    expect(world.h.kernel.callCount).toBe(callsAfterQuick);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).unknownUsage).toBe(false);

    const resumed = await recovered.resume({
      attemptId: before.id,
      requestId: "resume-quick-draft",
      expectedRevision: paused.revision,
    });
    expect(resumed.state).toBe("awaiting_approval");
    expect(resumed.reasonCode).toBe("ready_for_approval");
    expect(resumed.proposalId).toBe(draftId);
    expect(resumed.fullRunId).toBeTruthy();
    const proposalsAfter = world.h.center.listProposals().filter((proposal) => proposal.cycleId === world.cycleId);
    expect(proposalsAfter).toHaveLength(1);
    expect(proposalsAfter[0]!.id).toBe(draftId);
    expect(proposalsAfter[0]!.status).toBe("passed");
    expect(proposalsAfter[0]!.gatePassed).toBe(true);
    expect(world.store.listReceipts(before.id).filter((receipt) => receipt.step === "quick")).toHaveLength(1);
    expect(world.store.listReceipts(before.id).filter((receipt) => receipt.step === "full")).toHaveLength(1);
    expect(world.ledger.getAttemptUsage(world.scenario.id, before.id).totals).toMatchObject({
      suiteRuns: 2,
      quickRuns: 1,
      reflections: 1,
      candidates: 1,
      tokens: 90,
    });
    expect(world.ledger.getActiveAttempts(world.scenario.id)).toEqual([]);
  });

});
