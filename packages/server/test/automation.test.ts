import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import {
  AutomationBudgetLedger,
  AutomationStore,
  EvalStore,
  ScenarioStore,
  createOfflinePilotAttemptBudget,
  createOfflinePilotDailyBudget,
} from "@reprise-lab/runtime";
import {
  AutomationAttemptSchema,
  EVAL_GRADING_VERSION,
  type EvalCheck,
  type EvalCycle,
  type EvalDiagnosis,
  type EvalSuite,
  type EvalTask,
} from "@reprise-lab/protocol";
// @ts-ignore - plain ESM helper shared with e2e (local synthetic HTTP mock only)
import { startMockLLM } from "../../../e2e/mock-llm.mjs";

const ADMIN = "test-admin-token-0123456789abcdef";
const NORMAL = "test-normal-token-0123456789abcdef";
const sessions: Array<{ built: BuiltApp; mock: { close(): Promise<void> }; tmp: string }> = [];

afterEach(async () => {
  for (const item of sessions.splice(0)) {
    await item.built.app.close().catch(() => undefined);
    await item.mock.close().catch(() => undefined);
    rmSync(item.tmp, { recursive: true, force: true });
  }
});

const STRUCTURED_CHECK: EvalCheck = {
  type: "structured_output",
  version: 1,
  assertions: [{ field: "answer", op: "equals", value: "GOOD" }],
};

function makeTask(id: string, split: "target" | "regression" | "holdout", prompt: string, good: string, bad: string): EvalTask {
  return {
    id,
    name: id,
    prompt,
    split,
    checks: [STRUCTURED_CHECK],
    calibration: {
      positive: { finalText: JSON.stringify({ answer: good }), toolCalls: [] },
      negative: { finalText: JSON.stringify({ answer: bad }), toolCalls: [] },
    },
    expectations: [{ check: STRUCTURED_CHECK, source: "user", confirmed: true }],
    source: { sessionId: "sess-auto", importedAt: 1, entryIds: [`entry-${id}`] },
  };
}

interface SeededEnv {
  tmp: string;
  agentHome: string;
  workspace: string;
  scenarioId: string;
  cycleId: string;
  diagnosisId: string;
  suiteId: string;
  store: EvalStore;
  cycle: EvalCycle;
  suite: EvalSuite;
}

function seedSearchScenario(agentHome: string, workspace: string, scenarioId = "auto-http"): SeededEnv {
  const now = Date.now();
  const scenarios = new ScenarioStore({ agentHome });
  scenarios.init();
  scenarios.create({
    id: scenarioId,
    name: "Automation HTTP Scenario",
    model: "mockllm/mock-1",
    systemPrompt: "P2_RULE",
  });
  const store = new EvalStore({ agentHome, workspace });
  store.init();
  const ledger = new AutomationBudgetLedger({ agentHome });
  ledger.savePolicy({
    schemaVersion: 1,
    scenarioId,
    revision: 1,
    maxConcurrentAttempts: 1,
    perAttempt: createOfflinePilotAttemptBudget(20_000),
    daily: createOfflinePilotDailyBudget(100_000, { maxAttempts: 6, maxSuiteRuns: 12, maxQuickRuns: 6 }),
    quickLimits: { maxSingleTaskMs: 90_000, maxReflectionMs: 45_000, maxTotalMs: 150_000 },
    tokenAccounting: "post_metered",
    providerTokenLimitVerified: false,
    updatedAt: now,
  });
  const tasks = [
    makeTask("t-target", "target", "AUTO_HTTP_TARGET target", "GOOD", "BAD"),
    makeTask("t-regression", "regression", "AUTO_HTTP_REGRESSION regression", "GOOD", "BAD"),
    makeTask("t-holdout", "holdout", "AUTO_HTTP_HOLDOUT holdout", "GOOD", "BAD"),
  ];
  const cycleId = `cyc_${scenarioId.replace(/[^a-z0-9]/g, "")}`.slice(0, 30);
  const suiteId = `${scenarioId}-suite`;
  const diagnosis: EvalDiagnosis = {
    id: "diag_autohttp01",
    scenarioId,
    source: { sessionId: "sess-auto", problemNote: "修复 P2 结构化输出" },
    model: "mockllm/mock-1",
    summary: "提示词缺少输出格式约束",
    findings: [{
      id: "f1",
      turnIndex: 1,
      category: "prompt",
      rootCause: "回答未以 P2-GOOD 开头",
      evidence: [{ entryId: "a1", excerpt: "P2-BASE: prompt not applied" }],
      confidence: 0.9,
      suggestion: "补充 P2-GOOD 提示词",
      expectation: "P2-GOOD",
    }],
    taskDrafts: [tasks[0]!],
    createdAt: now,
  };
  store.saveDiagnosis(diagnosis);
  const suite: EvalSuite = {
    id: suiteId,
    name: "Auto HTTP Suite",
    scenarioId,
    cycleId,
    passThreshold: 1,
    tasks,
    createdAt: now,
    updatedAt: now,
  };
  store.saveSuite(suite);
  const cycle: EvalCycle = {
    id: cycleId,
    title: "自动推进 HTTP 循环",
    goal: "修复 P2 结构化输出",
    scenarioId,
    source: { sessionId: "sess-auto", sessionTitle: "自动会话" },
    diagnosisId: diagnosis.id,
    suiteId,
    workingBaselineRunIds: {},
    evolutionIds: [],
    proposalIds: [],
    status: "ready",
    events: [],
    createdAt: now,
    updatedAt: now,
  };
  store.saveCycle(cycle);
  return { tmp: "", agentHome, workspace, scenarioId, cycleId, diagnosisId: diagnosis.id, suiteId, store, cycle, suite };
}

function extraCycle(env: SeededEnv, suffix: string, withSuite: boolean): { cycle: EvalCycle; suite: EvalSuite | null } {
  const now = Date.now() + 10;
  const cycleId = `cyc_extra_${suffix}`;
  const suiteId = `extra-suite-${suffix}`;
  let suite: EvalSuite | null = null;
  if (withSuite) {
    suite = {
      id: suiteId,
      name: `Extra Suite ${suffix}`,
      scenarioId: env.scenarioId,
      cycleId,
      passThreshold: 1,
      tasks: env.suite.tasks.map((task) => ({ ...task })),
      createdAt: now,
      updatedAt: now,
    };
    env.store.saveSuite(suite);
  }
  const cycle: EvalCycle = {
    id: cycleId,
    title: `Extra cycle ${suffix}`,
    goal: "修复 P2 结构化输出",
    scenarioId: env.scenarioId,
    source: { sessionId: "sess-auto" },
    ...(withSuite ? { diagnosisId: env.diagnosisId, suiteId } : {}),
    workingBaselineRunIds: {},
    evolutionIds: [],
    proposalIds: [],
    status: withSuite ? "ready" : "draft",
    events: [],
    createdAt: now,
    updatedAt: now + 1,
    ...(withSuite ? {} : {}),
  };
  env.store.saveCycle(cycle);
  return { cycle, suite };
}

function seedAttempt(agentHome: string, input: {
  id: string;
  cycle: EvalCycle;
  state: "running" | "paused";
  mode?: "assist" | "improve";
  snapshot?: boolean;
  suite?: EvalSuite | null;
}): void {
  const now = Date.now();
  const store = new AutomationStore({ agentHome });
  store.saveAttempt(AutomationAttemptSchema.parse({
    schemaVersion: 1,
    id: input.id,
    cycleId: input.cycle.id,
    scenarioId: input.cycle.scenarioId,
    requestId: `seed-${input.id}`,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    initiatedBy: { role: "user", id: "platform" },
    mode: input.mode ?? "assist",
    policyRevision: 1,
    state: input.state,
    step: "analyze",
    budget: createOfflinePilotAttemptBudget(20_000),
    usage: {
      diagnoses: 0, reflections: 0, candidates: 0, suiteRuns: 0, quickRuns: 0,
      modelRequests: 0, tokens: null, durationMs: 0, usageUnknown: false,
    },
    replayMode: "recorded",
    replayAuthorized: true,
    nextRoundAuthorized: false,
    ...(input.snapshot && input.suite ? {
      diagnosisId: input.cycle.diagnosisId,
      suiteId: input.suite.id,
      snapshot: {
        source: { sessionId: "sess-auto" },
        goalSummary: input.cycle.goal ?? input.cycle.title,
        scenarioId: input.cycle.scenarioId,
        suiteId: input.suite.id,
        taskRevision: input.suite.updatedAt,
        gradingVersion: EVAL_GRADING_VERSION,
        model: "mockllm/mock-1",
        environmentDigest: null,
        replayMode: "recorded",
        fixtureRefs: [],
      },
    } : {}),
  }));
}

async function startEnv(seed: (env: SeededEnv) => void = () => undefined): Promise<SeededEnv & { built: BuiltApp; mock: { requests: unknown[]; close(): Promise<void> } }> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-a04-server-"));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  // @ts-ignore - plain ESM helper shared with e2e
  const mock = await startMockLLM();
  writeFileSync(path.join(agentHome, "agent", "models.json"), JSON.stringify({
    providers: {
      mockllm: {
        baseUrl: mock.baseUrl,
        api: "openai-completions",
        apiKey: "mock-key",
        models: [{ id: "mock-1", name: "Mock 1", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }, null, 2));
  writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  const env = seedSearchScenario(agentHome, workspace);
  env.tmp = tmp;
  seed(env);
  const built = await buildApp({
    runtimeOptions: { agentHome, workspace, defaultModel: "mockllm/mock-1" },
    agentAdminToken: ADMIN,
    agentToken: NORMAL,
    logger: false,
  });
  await built.app.ready();
  sessions.push({ built, mock, tmp });
  return { ...env, built, mock };
}

async function inject(
  built: BuiltApp,
  method: "GET" | "POST" | "PATCH" | "PUT",
  url: string,
  payload?: unknown,
  token: string | null = ADMIN,
): Promise<{ status: number; json: any }> {
  const res = await built.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
  let json: any = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    // non-json
  }
  return { status: res.statusCode, json };
}

async function waitAutomation(
  built: BuiltApp,
  cycleId: string,
  predicate: (view: any) => boolean,
  timeoutMs = 8000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await inject(built, "GET", `/api/evals/cycles/${cycleId}/automation`);
    last = res.json;
    if (res.status === 200 && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`automation wait timeout: ${JSON.stringify(last)}`);
}

describe("A04 automation HTTP routes", () => {
  it("serves the read view, validates auth/input, runs start idempotently to awaiting_approval and survives restart", async () => {
    const env = await startEnv();
    const base = `/api/evals/cycles/${env.cycleId}/automation`;
    expect((await inject(env.built, "GET", base, undefined, null)).status).toBe(401);
    expect((await inject(env.built, "GET", base, undefined, NORMAL)).status).toBe(403);
    expect((await inject(env.built, "GET", "/api/evals/cycles/cyc_missing/automation")).status).toBe(404);

    const empty = await inject(env.built, "GET", base);
    expect(empty.status).toBe(200);
    expect(empty.json).toMatchObject({
      cycleId: env.cycleId,
      revision: 0,
      attempt: null,
      state: null,
      step: null,
      activeJob: null,
      reasonCode: null,
      nextAction: null,
    });
    expect(empty.json.budget).toMatchObject({ configured: true, allowed: true, tokenHardCapGuaranteed: false });
    expect(empty.json.budget.unestimable.join("|")).toContain("事后计量");
    expect(empty.json.source).toMatchObject({ sessionId: "sess-auto" });
    expect(empty.json.attempt).toBeNull();

    const badUnknown = await inject(env.built, "POST", "/api/evals/cycles/cyc_missing/automation/start", {});
    expect(badUnknown.status).toBe(404);
    const badBody = await inject(env.built, "POST", `${base}/start`, { expectedRevision: 0 });
    expect(badBody.status).toBe(400);
    expect(badBody.json.code).toBe("INVALID_COMMAND");
    const badRevision = await inject(env.built, "POST", `${base}/start`, {
      requestId: "http-start-bad-rev", expectedRevision: 5, mode: "improve", replayMode: "recorded", budget: {},
    });
    expect(badRevision.status).toBe(409);
    const overBudget = await inject(env.built, "POST", `${base}/start`, {
      requestId: "http-start-over-budget", expectedRevision: 0, mode: "improve", replayMode: "recorded", budget: { maxTokens: 999_999 },
    });
    expect(overBudget.status).toBe(400);
    expect(overBudget.json.code).toBe("INVALID_COMMAND");
    expect(overBudget.json.message).toContain("策略上限");
    expect((await inject(env.built, "GET", base)).json.attempt).toBeNull();

    const startBody = {
      requestId: "http-start-1",
      expectedRevision: 0,
      mode: "improve",
      replayMode: "recorded",
      budget: { maxTokens: 5000 },
    };
    const started = await inject(env.built, "POST", `${base}/start`, startBody);
    expect(started.status).toBe(202);
    expect(started.json.attemptId).toMatch(/^att_/);
    expect(started.json).toMatchObject({ status: "running", state: "running", step: "analyze" });
    expect(started.json.snapshot).toBeUndefined();
    const replay = await inject(env.built, "POST", `${base}/start`, startBody);
    expect(replay.status).toBe(202);
    expect(replay.json.attemptId).toBe(started.json.attemptId);
    const conflict = await inject(env.built, "POST", `${base}/start`, { ...startBody, mode: "assist" });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe("INVALID_STATE");
    expect(conflict.json.message).toContain("requestId");

    const awaiting = await waitAutomation(env.built, env.cycleId, (view) => view.state === "awaiting_approval");
    expect(awaiting).toMatchObject({
      cycleId: env.cycleId,
      state: "awaiting_approval",
      step: "decide",
      reasonCode: "ready_for_approval",
      activeJob: null,
    });
    expect(awaiting.revision).toBeGreaterThanOrEqual(1);
    expect(awaiting.attempt.id).toBe(started.json.attemptId);
    expect(awaiting.attempt.snapshot).toBeUndefined();
    expect(awaiting.attempt.budget.maxTokens).toBe(5000);
    expect(awaiting.attempt.usage.tokens).toBeGreaterThan(0);
    expect(awaiting.budget.dailyUsed.tokens).toBeGreaterThan(0);
    expect(awaiting.source).toMatchObject({ sessionId: "sess-auto" });
    expect(typeof awaiting.nextAction).toBe("string");
    expect(JSON.stringify(awaiting)).not.toContain("\"snapshot\"");

    const proposals = await inject(env.built, "GET", "/api/evals/proposals");
    const passed = proposals.json.filter((p: any) => p.suiteId === env.suiteId);
    expect(passed).toHaveLength(1);
    expect(passed[0]).toMatchObject({ status: "passed", gatePassed: true });
    const cycleAfter = await inject(env.built, "GET", `/api/evals/cycles/${env.cycleId}`);
    expect(cycleAfter.json.status).not.toBe("promoted");

    // Restart: persisted awaiting state survives, replaying start returns the same attempt without new model calls.
    const callsBeforeRestart = env.mock.requests.length;
    await env.built.app.close();
    const rebuilt = await buildApp({
      runtimeOptions: { agentHome: env.agentHome, workspace: env.workspace, defaultModel: "mockllm/mock-1" },
      agentAdminToken: ADMIN,
      agentToken: NORMAL,
      logger: false,
    });
    await rebuilt.app.ready();
    sessions[sessions.length - 1]!.built = rebuilt;
    const afterRestart = await inject(rebuilt, "GET", base);
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.json).toMatchObject({ state: "awaiting_approval", revision: awaiting.revision, reasonCode: "ready_for_approval" });
    const replayAfterRestart = await inject(rebuilt, "POST", `${base}/start`, startBody);
    expect(replayAfterRestart.status).toBe(202);
    expect(replayAfterRestart.json.attemptId).toBe(started.json.attemptId);
    expect(env.mock.requests.length).toBe(callsBeforeRestart);
  });

  it("pauses, resumes and enforces idempotency/revision/manual-edit guards for control commands", async () => {
    let resumeCycle: EvalCycle | null = null;
    let resumeSuite: EvalSuite | null = null;
    const env = await startEnv((seeded) => {
      const created = extraCycle(seeded, "resume", true);
      resumeCycle = created.cycle;
      resumeSuite = created.suite;
    });
    seedAttempt(env.agentHome, {
      id: "att_http_resume",
      cycle: resumeCycle!,
      state: "running",
      mode: "assist",
      snapshot: true,
      suite: resumeSuite,
    });
    const cycleId = resumeCycle!.id;
    const base = `/api/evals/cycles/${cycleId}/automation`;
    const initial = await inject(env.built, "GET", base);
    expect(initial.status).toBe(200);
    expect(initial.json).toMatchObject({ state: "running", step: "analyze", revision: 1, activeJob: null });

    const badPauseRev = await inject(env.built, "POST", `${base}/pause`, {
      requestId: "pause-bad-rev", expectedRevision: 99,
    });
    expect(badPauseRev.status).toBe(409);

    const paused = await inject(env.built, "POST", `${base}/pause`, {
      requestId: "pause-1", expectedRevision: 1,
    });
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ attemptId: "att_http_resume", status: "paused", state: "paused", revision: 2 });
    const pauseReplay = await inject(env.built, "POST", `${base}/pause`, {
      requestId: "pause-1", expectedRevision: 1,
    });
    expect(pauseReplay.status).toBe(200);
    expect(pauseReplay.json).toMatchObject({ state: "paused", revision: 2 });
    const pauseConflict = await inject(env.built, "POST", `${base}/pause`, {
      requestId: "pause-1", expectedRevision: 2,
    });
    expect(pauseConflict.status).toBe(409);
    expect(pauseConflict.json.message).toContain("requestId");
    const pausedView = await inject(env.built, "GET", base);
    expect(pausedView.json).toMatchObject({ state: "paused", step: "analyze", revision: 2, reasonCode: "paused_by_user" });

    // Manual edit while paused is rejected with 409 and the takeover hint.
    const editBlocked = await inject(env.built, "PATCH", `/api/evals/cycles/${cycleId}`, { goal: "暂停时不能改目标" });
    expect(editBlocked.status).toBe(409);
    expect(editBlocked.json.code).toBe("BUSY");
    expect(editBlocked.json.message).toContain("先停止并接管");

    const badResumeRev = await inject(env.built, "POST", `${base}/resume`, {
      requestId: "resume-bad-rev", expectedRevision: 1,
    });
    expect(badResumeRev.status).toBe(409);
    const resumeBody = { requestId: "resume-1", expectedRevision: 2 };
    const resumed = await inject(env.built, "POST", `${base}/resume`, resumeBody);
    expect(resumed.status).toBe(202);
    expect(resumed.json).toMatchObject({ attemptId: "att_http_resume", state: "running", revision: 3 });
    const resumeReplay = await inject(env.built, "POST", `${base}/resume`, resumeBody);
    expect(resumeReplay.status).toBe(202);
    expect(resumeReplay.json.attemptId).toBe("att_http_resume");

    const stopped = await waitAutomation(env.built, cycleId, (view) => view.state === "stopped");
    expect(stopped.reasonCode).toBe("assist_complete");
    expect(stopped.attempt.usage.suiteRuns).toBe(1);
    expect(stopped.attempt.usage.tokens).toBeGreaterThan(0);
    expect(stopped.attempt.snapshot).toBeUndefined();

    // After terminal cleanup manual editing works again.
    const editAllowed = await inject(env.built, "PATCH", `/api/evals/cycles/${cycleId}`, { goal: "接管后的新目标" });
    expect(editAllowed.status).toBe(200);
    expect(editAllowed.json.goal).toBe("接管后的新目标");
  });

  it("cancels and takes over paused attempts idempotently, and rejects controls when no automation exists", async () => {
    let cancelCycle: EvalCycle | null = null;
    let takeoverCycle: EvalCycle | null = null;
    let emptyCycle: EvalCycle | null = null;
    const env = await startEnv((seeded) => {
      cancelCycle = extraCycle(seeded, "cancel", false).cycle;
      takeoverCycle = extraCycle(seeded, "takeover", false).cycle;
      emptyCycle = extraCycle(seeded, "empty", false).cycle;
      seedAttempt(seeded.agentHome, { id: "att_http_cancel", cycle: cancelCycle, state: "paused" });
      seedAttempt(seeded.agentHome, { id: "att_http_takeover", cycle: takeoverCycle, state: "paused" });
    });
    const cancelBase = `/api/evals/cycles/${cancelCycle!.id}/automation`;
    const cancel = await inject(env.built, "POST", `${cancelBase}/cancel`, { requestId: "cancel-1", expectedRevision: 1 });
    expect(cancel.status).toBe(202);
    expect(cancel.json).toMatchObject({ attemptId: "att_http_cancel", status: "cancelled", state: "cancelled", revision: 2 });
    const cancelReplay = await inject(env.built, "POST", `${cancelBase}/cancel`, { requestId: "cancel-1", expectedRevision: 1 });
    expect(cancelReplay.status).toBe(202);
    expect(cancelReplay.json).toMatchObject({ state: "cancelled", revision: 2 });
    const cancelledView = await inject(env.built, "GET", cancelBase);
    expect(cancelledView.json).toMatchObject({ state: "cancelled", reasonCode: "cancelled_by_user", activeJob: null });

    const takeoverBase = `/api/evals/cycles/${takeoverCycle!.id}/automation`;
    const takeover = await inject(env.built, "POST", `${takeoverBase}/takeover`, { requestId: "takeover-1", expectedRevision: 1 });
    expect(takeover.status).toBe(202);
    expect(takeover.json).toMatchObject({ attemptId: "att_http_takeover", status: "stopped", state: "stopped", revision: 2 });
    expect((await inject(env.built, "GET", takeoverBase)).json.reasonCode).toBe("taken_over");

    const emptyBase = `/api/evals/cycles/${emptyCycle!.id}/automation`;
    const emptyGet = await inject(env.built, "GET", emptyBase);
    expect(emptyGet.status).toBe(200);
    expect(emptyGet.json.attempt).toBeNull();
    const emptyCancel = await inject(env.built, "POST", `${emptyBase}/cancel`, { requestId: "cancel-empty", expectedRevision: 0 });
    expect(emptyCancel.status).toBe(409);
    expect(emptyCancel.json.code).toBe("INVALID_STATE");
    const badControl = await inject(env.built, "POST", `${emptyBase}/pause`, { requestId: "", expectedRevision: 0 });
    expect(badControl.status).toBe(400);
    expect(badControl.json.code).toBe("INVALID_COMMAND");
    const unknownControl = await inject(env.built, "POST", "/api/evals/cycles/cyc_missing/automation/takeover", {
      requestId: "missing", expectedRevision: 0,
    });
    expect(unknownControl.status).toBe(404);
  });
});
