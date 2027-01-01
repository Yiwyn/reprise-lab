import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AutomationAttemptSchema,
  ScenarioInputSchema,
  ScenarioPolicyInputSchema,
  type AutomationAttempt,
  type EvalCheck,
  type EvalTask,
  type ScenarioPolicyMode,
  type SessionEntryView,
} from "@reprise-lab/protocol";
import {
  AutomationBudgetLedger,
  AutomationCoordinator,
  AutomationStore,
  DiscoveryRun,
  EvalCenter,
  EvalStore,
  RuntimeError,
  ScenarioStore,
  createOfflinePilotAttemptBudget,
  createOfflinePilotDailyBudget,
  createRuntime,
  scenarioPolicyToBudgetPolicy,
  type AgentService,
  type AutomationCoordinatorActions,
  type AutomationStartInput,
} from "../src/index.js";
import { createM7Harness, fakeReply, waitFor, type M7Harness as Harness, type M7HarnessOptions } from "./helpers/m7-harness.js";

const harnesses: Harness[] = [];
const runtimes: AgentService[] = [];
const temps: string[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) h.dispose();
  for (const rt of runtimes.splice(0)) await rt.dispose().catch(() => undefined);
  for (const tmp of temps.splice(0)) await rm(tmp, { recursive: true, force: true });
});

function makeHarness(centerOptions?: M7HarnessOptions["centerOptions"]): Harness {
  const h = createM7Harness({
    startMs: Date.UTC(2027, 0, 1, 9, 0, 0),
    ...(centerOptions ? { centerOptions } : {}),
  });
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
    source: { sessionId: "s1", importedAt: 1 },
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

function installAutoModel(h: Harness): void {
  h.kernel.on((input) => input.prompt.includes("EVAL_ANALYSIS_REQUEST"), fakeReply({
    finalText: ANALYSIS_JSON,
    usage: { totalTokens: 30 },
    modelRequests: 1,
  }));
  h.kernel.on((input) => input.prompt.includes("EVAL_REFLECT_REQUEST"), fakeReply({
    finalText: REFLECT_JSON,
    usage: { totalTokens: 20 },
    modelRequests: 1,
  }));
  h.kernel.on(() => true, (input) => {
    const candidateApplied = (input.promptAppend ?? "").includes("CANDIDATE_GOOD");
    let answer = "BAD";
    if (candidateApplied) answer = "GOOD";
    else if (!input.prompt.includes("TASK TARGET")) answer = "GOOD";
    return fakeReply({
      finalText: JSON.stringify({ answer }),
      usage: { totalTokens: 10 },
      modelRequests: 1,
    });
  });
}

function actionsFor(h: Harness, scenarioId: string, entries: SessionEntryView[]): AutomationCoordinatorActions {
  const safe = <T,>(fn: () => T): T | null => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  return {
    getCycle: (cycleId) => safe(() => h.center.getCycle(cycleId)),
    getScenario: (id) => h.scenarios.get(id) ?? null,
    getDiagnosis: (id) => safe(() => h.center.getDiagnosis(id)),
    getSuite: (id) => safe(() => h.center.getSuite(id)),
    getRun: (id) => h.store.getRun(id),
    getProposal: (id) => safe(() => h.center.getProposal(id)),
    getJob: (id) => h.center.findJob(id),
    precheckSuite: (suiteId) => h.center.precheckSuite(suiteId),
    approvalFacts: (proposalId) => h.center.automationApproval(proposalId),
    environment: (id, suiteId) => h.center.automationEnvironment(id, suiteId),
    isJobInFlight: (jobId) => h.center.isJobInFlight(jobId),
    waitForJobExit: (jobId) => h.center.waitForJobExit(jobId),
    cancelJob: (jobId) => h.center.cancelJob(jobId),
    enqueueAnalyze: (cycleId, request) => h.center.enqueueJob(
      "cycle_analyze",
      async (ctx) => {
        const scenario = h.scenarios.get(scenarioId);
        if (!scenario) throw new Error("missing scenario");
        const diagnosis = await h.center.analyzeSession({
          input: { sessionId: "s1", problemNote: h.center.getCycle(cycleId)?.goal ?? "" },
          scenario,
          entries,
          sessionId: "s1",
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
        h.store.saveDiagnosis(confirmed);
        h.center.linkCycleDiagnosis(cycleId, confirmed.id);
        return { kind: "eval_diagnosis", id: confirmed.id };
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
  };
}

describe("D03 scenario policy storage and authorization", () => {
  it("defaults to off, revisions enabledAt, preserves policy on rename, audits changes and survives restart", () => {
    const tmp = path.resolve(os.tmpdir(), `d03-policy-store-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const clock = { now: Date.UTC(2027, 0, 1, 9, 0, 0) };
    const store = new ScenarioStore({ agentHome: tmp, now: () => clock.now });
    store.init();
    try {
      const created = store.create({ id: "pilot", name: "Pilot" });
      expect(created.policy).toMatchObject({
        schemaVersion: 1,
        mode: "off",
        enabledAt: null,
        policyRevision: 1,
        allowedSources: ["web", "api"],
        maxStartsPerUtcDay: 3,
        retentionDays: 30,
      });
      expect(store.listPolicyAudit("pilot")).toEqual([
        expect.objectContaining({ action: "policy_defaulted", policyRevision: 1, mode: "off" }),
      ]);

      clock.now += 1000;
      const observed = store.update("pilot", {
        id: "pilot",
        name: "Pilot",
        policy: { mode: "observe", allowedSources: ["api", "web"] },
      });
      expect(observed.policy).toMatchObject({ mode: "observe", policyRevision: 2, enabledAt: clock.now, allowedSources: ["web", "api"] });
      // Rename without the policy field keeps the policy record untouched (same revision, enabledAt, audit count).
      clock.now += 1000;
      const renamed = store.update("pilot", { id: "pilot", name: "Renamed" });
      expect(renamed.policy).toEqual(observed.policy);
      expect(store.listPolicyAudit("pilot")).toHaveLength(2);

      // Same mode/sources budget edit increments revision but keeps effective authorization time.
      clock.now += 1000;
      const tuned = store.update("pilot", {
        id: "pilot",
        name: "Renamed",
        policy: { mode: "observe", allowedSources: ["web", "api"], maxStartsPerUtcDay: 1, retentionDays: 7 },
      });
      expect(tuned.policy).toMatchObject({
        policyRevision: 3,
        enabledAt: observed.policy.enabledAt,
        maxStartsPerUtcDay: 1,
        retentionDays: 7,
      });
      // Switching mode resets enabledAt; downgrade to off clears it.
      clock.now += 1000;
      const assist = store.update("pilot", {
        id: "pilot",
        name: "Renamed",
        policy: { mode: "assist", allowedSources: ["web", "api"], maxStartsPerUtcDay: 1, retentionDays: 7 },
      });
      expect(assist.policy).toMatchObject({ mode: "assist", policyRevision: 4, enabledAt: clock.now });
      clock.now += 1000;
      const off = store.update("pilot", { id: "pilot", name: "Renamed", policy: { mode: "off" } });
      expect(off.policy).toMatchObject({ mode: "off", policyRevision: 5, enabledAt: null });
      expect(store.listPolicyAudit("pilot").map((entry) => entry.action)).toEqual([
        "policy_defaulted",
        "policy_updated",
        "policy_updated",
        "policy_updated",
        "policy_updated",
      ]);

      // Restart reloads policy and audit from disk; invalid/forbidden policy inputs fail closed.
      const restarted = new ScenarioStore({ agentHome: tmp, now: () => clock.now });
      expect(restarted.get("pilot")?.policy).toEqual(off.policy);
      expect(restarted.listPolicyAudit("pilot")).toHaveLength(5);
      // Deleting and recreating a scenario starts a fresh policy revision, enabledAt and audit log.
      clock.now += 1000;
      expect(restarted.delete("pilot")).toBe(true);
      const recreated = restarted.create({ id: "pilot", name: "Recreated", policy: { mode: "observe", allowedSources: ["web"] } });
      expect(recreated.policy).toMatchObject({ mode: "observe", policyRevision: 1, enabledAt: clock.now, allowedSources: ["web"] });
      expect(restarted.listPolicyAudit("pilot").map((entry) => entry.action)).toEqual(["policy_created"]);
      expect(() => restarted.create({ id: "bad-auto", name: "Bad", policy: { mode: "observe", autoApprove: true } as never })).toThrow(RuntimeError);
      expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", allowedSources: ["web", "web"] }).success).toBe(false);
      expect(ScenarioInputSchema.safeParse({ id: "bad", name: "x", policy: { mode: "off", autoApprove: true } }).success).toBe(false);
    } finally {
      void rm(tmp, { recursive: true, force: true });
    }
  });

  it("collects only from allowed known sources after enabledAt and does not replay closed-period backlog", () => {
    const h = makeHarness();
    const scenario = h.scenarios.create({
      id: "pilot",
      name: "Pilot",
      policy: { mode: "assist", allowedSources: ["web"], maxStartsPerUtcDay: 3 },
    });
    const enabledAt = scenario.policy.enabledAt!;
    const evidence = (runId: string, observedAt: number) =>
      new DiscoveryRun(runId, observedAt).evidence(["不对，订单 A-1 状态错了"])!;
    const record = (sessionId: string, runId: string, observedAt: number, source: string) =>
      h.center.recordDiscoveryEvidence("pilot", sessionId, evidence(runId, observedAt), {
        entryId: `e_${runId}`,
        source,
      });
    // Before authorization, disallowed source, unknown source: all ignored.
    expect(record("s-old", "run_old", enabledAt - 1, "web").ignored).toBe(true);
    expect(record("s-api", "run_api", enabledAt + 10, "api").ignored).toBe(true);
    expect(record("s-unknown", "run_unknown", enabledAt + 10, "unknown").ignored).toBe(true);
    expect(record("s1", "run_1", enabledAt + 20, "web").ignored).toBe(false);
    expect(h.center.listDiscoverySignals()).toHaveLength(1);

    // Close while observations happen, then reopen: closed-period evidence is before the new enabledAt and ignored.
    h.clock.advance(1000);
    h.scenarios.update("pilot", { id: "pilot", name: "Pilot", policy: { mode: "off" } });
    expect(record("s2", "run_closed", enabledAt + 500, "web").ignored).toBe(true);
    h.clock.advance(1000);
    const reopenedAt = h.clock.now();
    const reopened = h.scenarios.update("pilot", {
      id: "pilot",
      name: "Pilot",
      policy: { mode: "observe", allowedSources: ["web"], maxStartsPerUtcDay: 3 },
    });
    expect(reopened.policy.enabledAt).toBe(reopenedAt);
    expect(record("s3", "run_backlog", reopenedAt - 500, "web").ignored).toBe(true);
    expect(record("s4", "run_new", reopenedAt + 50, "web").ignored).toBe(false);
    expect(h.center.listDiscoverySignals()).toHaveLength(2);
    expect(h.kernel.callCount).toBe(0);
  });
});

describe("D03 policy modes + legacy removal", () => {
  it("runs the same sequence in off/observe/assist/improve and matches signal/cycle/diagnosis/reflection/approval counts", async () => {
    const results: Record<ScenarioPolicyMode, Record<string, unknown>> = {} as never;
    for (const mode of ["off", "observe", "assist", "improve"] as const) {
      const hookErrors: string[] = [];
      const autoInfos: Array<{ mode: string; policyRevision: number }> = [];
      let coordinator: AutomationCoordinator | null = null;
      const h = makeHarness({
        onDiscoveryAutoCycleCreated: (cycle, info) => {
          autoInfos.push({ mode: info.mode, policyRevision: info.policyRevision });
          const current = coordinator;
          if (!current) return;
          const input: AutomationStartInput = {
            cycleId: cycle.id,
            requestId: `policy-auto-${cycle.id}`,
            expectedRevision: 0,
            mode: info.mode,
            replayMode: "recorded",
            actor: { role: "policy", id: "scenario_policy" },
            authorized: true,
            replayAuthorized: true,
            nextRoundAuthorized: false,
          };
          void current.startAsync(input).catch((err) => hookErrors.push(String(err)));
        },
      });
      installAutoModel(h);
      h.scenarios.create({
        id: "policy-scn",
        name: `Policy ${mode}`,
        model: "mock/mock-1",
        policy: { mode, allowedSources: ["web"], maxStartsPerUtcDay: 3 },
      });
      const scenario = h.scenarios.get("policy-scn")!;
      const ledger = new AutomationBudgetLedger({ agentHome: h.agentHome, now: h.clock.now });
      ledger.savePolicy(scenarioPolicyToBudgetPolicy(scenario));
      const automationStore = new AutomationStore({ agentHome: h.agentHome, now: h.clock.now });
      const entries: SessionEntryView[] = [
        { id: "u1", parentId: null, ts: 1000, author: "user", blocks: [{ type: "text", text: "PROMPT_EVAL_QUESTION 分析链路" }] },
        { id: "a1", parentId: null, ts: 1100, author: "assistant", blocks: [{ type: "text", text: "BAD" }] },
      ];
      coordinator = new AutomationCoordinator({
        store: automationStore,
        ledger,
        actions: actionsFor(h, "policy-scn", entries),
        now: h.clock.now,
      });

      const observe = (sessionId: string, runId: string) => {
        const now = h.clock.now();
        const evidence = new DiscoveryRun(runId, now).evidence(["不对，订单 A-1 状态错了"])!;
        return h.center.recordDiscoveryEvidence("policy-scn", sessionId, evidence, {
          entryId: `e_${runId}`,
          source: "web",
        });
      };
      const promptBefore = scenario.systemPrompt;
      observe("s1", "run_1");
      h.clock.advance(10);
      observe("s2", "run_2");
      if (mode === "assist" || mode === "improve") {
        await waitFor(() => {
          const attempts = automationStore.listAttempts();
          return attempts.length === 1 && ["stopped", "cancelled", "awaiting_approval", "failed"].includes(attempts[0]!.state);
        }, { timeoutMs: 5000, label: `mode ${mode} terminal` });
      }
      const attempt = automationStore.listAttempts()[0];
      const usage = attempt ? ledger.getAttemptUsage("policy-scn", attempt.id) : null;
      const proposals = h.center.listProposals();
      const result = {
        signals: h.center.listDiscoverySignals().length,
        issues: h.center.listDiscoveryIssues().length,
        cycles: h.center.listCycles().length,
        attempts: automationStore.listAttempts().length,
        attemptState: attempt?.state ?? null,
        attemptReason: attempt?.reasonCode ?? null,
        attemptStep: attempt?.step ?? null,
        diagnosisCalls: h.kernel.calls.filter((call) => call.prompt.includes("EVAL_ANALYSIS_REQUEST")).length,
        reflectionCalls: h.kernel.calls.filter((call) => call.prompt.includes("EVAL_REFLECT_REQUEST")).length,
        promoted: proposals.filter((proposal) => proposal.status === "promoted").length,
        proposalStatuses: proposals.map((proposal) => proposal.status),
        activeAttempts: ledger.getActiveAttempts("policy-scn").length,
        usageTotals: usage?.totals ?? null,
        usageUnknown: usage?.unknownUsage ?? false,
        attemptUsage: attempt?.usage ?? null,
        promptUnchanged: h.scenarios.get("policy-scn")?.systemPrompt === promptBefore,
        autoInfos,
        hookErrors,
      };
      results[mode] = result;
      if (mode === "off") {
        expect(result).toMatchObject({
          signals: 0, issues: 0, cycles: 0, attempts: 0, diagnosisCalls: 0, reflectionCalls: 0, promoted: 0,
        });
      } else if (mode === "observe") {
        expect(result).toMatchObject({
          signals: 2, issues: 1, cycles: 0, attempts: 0, diagnosisCalls: 0, reflectionCalls: 0, promoted: 0,
        });
      } else if (mode === "assist") {
        expect(result).toMatchObject({
          signals: 2, issues: 1, cycles: 1, attempts: 1,
          attemptState: "stopped", attemptReason: "assist_complete", attemptStep: "baseline",
          diagnosisCalls: 1, reflectionCalls: 0, promoted: 0, activeAttempts: 0, usageUnknown: false, hookErrors: [],
          autoInfos: [{ mode: "assist", policyRevision: 1 }],
        });
        expect(result.usageTotals).toMatchObject({ diagnoses: 1, reflections: 0, candidates: 0, quickRuns: 0, suiteRuns: 1 });
        expect(result.attemptUsage).toMatchObject({ diagnoses: 1, reflections: 0, candidates: 0, quickRuns: 0, suiteRuns: 1 });
      } else {
        expect(result).toMatchObject({
          signals: 2, issues: 1, cycles: 1, attempts: 1,
          attemptState: "awaiting_approval", attemptReason: "ready_for_approval", attemptStep: "decide",
          diagnosisCalls: 1, reflectionCalls: 1, promoted: 0, activeAttempts: 0, usageUnknown: false, hookErrors: [],
          autoInfos: [{ mode: "improve", policyRevision: 1 }],
        });
        expect(result.proposalStatuses).toEqual(["passed"]);
        expect(result.promptUnchanged).toBe(true);
        expect(result.usageTotals).toMatchObject({ diagnoses: 1, reflections: 1, candidates: 1, quickRuns: 1, suiteRuns: 2 });
        expect(result.attemptUsage).toMatchObject({ diagnoses: 1, reflections: 1, candidates: 1, quickRuns: 1, suiteRuns: 2 });
      }
    }
    // Same sequence comparison snapshot (signals/cycles/calls per mode).
    expect(
      Object.fromEntries(Object.entries(results).map(([mode, row]) => [mode, {
        signals: row.signals,
        issues: row.issues,
        cycles: row.cycles,
        diagnosisCalls: row.diagnosisCalls,
        reflectionCalls: row.reflectionCalls,
        promoted: row.promoted,
      }])),
    ).toEqual({
      off: { signals: 0, issues: 0, cycles: 0, diagnosisCalls: 0, reflectionCalls: 0, promoted: 0 },
      observe: { signals: 2, issues: 1, cycles: 0, diagnosisCalls: 0, reflectionCalls: 0, promoted: 0 },
      assist: { signals: 2, issues: 1, cycles: 1, diagnosisCalls: 1, reflectionCalls: 0, promoted: 0 },
      improve: { signals: 2, issues: 1, cycles: 1, diagnosisCalls: 1, reflectionCalls: 1, promoted: 0 },
    });
  });

  it("ignores removed discoveryEnabled input in the latest schema (off by default, no draft trigger)", () => {
    const h = makeHarness();
    const scenario = h.scenarios.create({ id: "legacy-flag", name: "Legacy flag", discoveryEnabled: true } as never);
    expect(scenario.policy.mode).toBe("off");
    expect("discoveryEnabled" in scenario).toBe(false);
    const evidence = new DiscoveryRun("run_1", h.clock.now()).evidence(["不对，订单 A-1 状态错了"])!;
    expect(
      h.center.recordDiscoveryEvidence("legacy-flag", "s1", evidence, { entryId: "e1", source: "web" }).ignored,
    ).toBe(true);
    expect(h.center.listDiscoverySignals()).toHaveLength(0);
    expect(h.center.listCycles()).toHaveLength(0);
  });
});

describe("D03 quota, downgrade, emergency stop and A02 accounting", () => {
  it("uses policy maxStartsPerUtcDay, resets only on UTC day and does not restore quota after deleting a cycle", () => {
    const h = makeHarness();
    h.scenarios.create({
      id: "pilot",
      name: "Pilot",
      policy: { mode: "assist", allowedSources: ["web"], maxStartsPerUtcDay: 1 },
    });
    const observe = (objectKey: string, sessionId: string, runId: string) => {
      h.clock.advance(100);
      const evidence = new DiscoveryRun(runId, h.clock.now()).evidence([`不对，订单 ${objectKey} 状态错了`])!;
      return h.center.recordDiscoveryEvidence("pilot", sessionId, evidence, { entryId: `e_${runId}`, source: "web" });
    };
    observe("A-1", "s1a", "r1a");
    const first = observe("A-1", "s1b", "r1b");
    expect(first.cycle).toBeDefined();
    // Same UTC day, different object: blocked by maxStartsPerUtcDay=1.
    observe("B-2", "s2a", "r2a");
    const blocked = observe("B-2", "s2b", "r2b");
    expect(blocked.issue?.uniqueRuns).toBe(2);
    expect(blocked.cycle).toBeUndefined();
    // Deleting the cycle keeps the link and does not restore the quota.
    h.center.deleteCycle(first.cycle!.id);
    observe("C-3", "s3a", "r3a");
    const stillBlocked = observe("C-3", "s3b", "r3b");
    expect(stillBlocked.issue?.uniqueRuns).toBe(2);
    expect(stillBlocked.cycle).toBeUndefined();
    expect(h.center.listDiscoveryLinks().filter((link) => link.trigger === "auto")).toHaveLength(1);
    // Next UTC day restores quota.
    h.clock.advanceToNextUtcDay();
    observe("D-4", "s4a", "r4a");
    const nextDay = observe("D-4", "s4b", "r4b");
    expect(nextDay.cycle).toBeDefined();
    expect(h.clock.now() >= h.clock.startMs).toBe(true);
    // Restart keeps policy and cycles without new writes/calls.
    const rebuilt = h.restart({ freshKernel: true });
    expect(rebuilt.listCycles()).toHaveLength(1);
    expect(h.scenarios.get("pilot")?.policy).toMatchObject({ maxStartsPerUtcDay: 1, mode: "assist" });
    expect(h.kernel.callCount).toBe(0);
  });

  it("revokes policy-initiated attempts on downgrade, keeps manual attempts and lets emergency stop cancel all", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "d03-runtime-policy-"));
    temps.push(tmp);
    const agentHome = path.join(tmp, "agent-home");
    const workspace = path.join(tmp, "workspace");
    await mkdir(path.join(agentHome, "agent"), { recursive: true });
    await mkdir(workspace, { recursive: true });
    const rt = await createRuntime({ workspace, agentHome });
    runtimes.push(rt);
    const scenario = await rt.createScenario({
      id: "policy-rt",
      name: "Policy RT",
      skills: [],
      policy: { mode: "assist", allowedSources: ["web"], maxStartsPerUtcDay: 2 },
    });
    expect(scenario.policy.policyRevision).toBe(1);
    // Skill whitelist update without policy field preserves policy revision/authorization.
    const resources = await rt.createScenarioSkill("policy-rt", {
      name: "helper",
      description: "Helper skill",
      content: "BODY",
    });
    expect(resources.scenario.policy).toEqual(scenario.policy);

    const cyclePolicy = await rt.createEvalCycle({ scenarioId: "policy-rt", sessionId: "sess_policy" });
    const cycleManual = await rt.createEvalCycle({ scenarioId: "policy-rt", sessionId: "sess_manual" });
    const store = new AutomationStore({ agentHome });
    const ledger = new AutomationBudgetLedger({ agentHome });
    const now = Date.now();
    const makeAttempt = (
      id: string,
      cycleId: string,
      role: "policy" | "user",
    ): AutomationAttempt =>
      AutomationAttemptSchema.parse({
        schemaVersion: 1,
        id,
        cycleId,
        scenarioId: "policy-rt",
        requestId: `seed-${id}`,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        initiatedBy: { role, id: role === "policy" ? "scenario_policy" : "platform" },
        mode: "assist",
        policyRevision: 1,
        state: "running",
        step: "analyze",
        budget: scenario.policy.perAttemptBudget,
        usage: {},
        replayMode: "recorded",
        replayAuthorized: true,
        nextRoundAuthorized: false,
      });
    store.saveAttempt(makeAttempt("att_policyseed01", cyclePolicy.id, "policy"));
    store.saveAttempt(makeAttempt("att_manualseed1", cycleManual.id, "user"));
    // Need active ledger attempt records for cancel finalization bookkeeping.
    ledger.beginAttempt({ scenarioId: "policy-rt", attemptId: "att_policyseed01" });
    ledger.beginAttempt({ scenarioId: "policy-rt", attemptId: "att_manualseed1" });

    const downgraded = await rt.updateScenario("policy-rt", {
      id: "policy-rt",
      name: "Policy RT",
      policy: { mode: "observe", allowedSources: ["web"], maxStartsPerUtcDay: 2 },
    });
    expect(downgraded.policy).toMatchObject({ mode: "observe", policyRevision: 2 });
    expect(store.getAttempt("att_policyseed01")?.state).toBe("cancelled");
    expect(store.getAttempt("att_manualseed1")?.state).toBe("running");

    const stopped = await rt.stopAllAutomation({ scenarioId: "policy-rt", requestId: "emergency-d03" });
    expect(stopped.total).toBe(1);
    expect(stopped.failed).toEqual([]);
    expect(stopped.stopped[0]).toMatchObject({ id: "att_manualseed1", state: "cancelled" });
    expect(store.getAttempt("att_manualseed1")?.state).toBe("cancelled");
    expect((await rt.getEvalCycle(cyclePolicy.id)).id).toBe(cyclePolicy.id);
    expect((await rt.getEvalCycle(cycleManual.id)).id).toBe(cycleManual.id);
    // Manual chat API remains usable (manual session creation unaffected by emergency stop).
    const session = await rt.createSession({ scenarioId: "policy-rt" }, { source: "web" });
    expect(session.scenarioId).toBe("policy-rt");
    await expect(rt.stopAllAutomation({ scenarioId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
