// M7.2 A02 — automation budget ledger, reservation/settlement, UTC day buckets,
// missing usage handling and EvalCenter seam integration.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AutomationBudgetPolicySchema,
  type AutomationBudgetPolicy,
  type AutomationBudgetQuickLimits,
  type BudgetAttemptBudget,
  type AutomationDailyBudget,
  type SessionEntryView,
} from "@reprise-lab/protocol";
import {
  AutomationBudgetLedger,
  BUDGET_COUNTER_FIELDS,
  addBudgetCounters,
  assertBudgetTimeRemaining,
  budgetModelTimeoutMs,
  budgetTaskTimeoutMs,
  emptyBudgetCounters,
  effectiveEntryCounters,
  utcDayFor,
  withAutomationBudgetContext,
  createOfflinePilotAttemptBudget,
  createOfflinePilotDailyBudget,
} from "../src/index.js";
import { createM7Harness, deferred, fakeReply, hashTree, textReply, type M7Harness } from "./helpers/m7-harness.js";

const harnesses: M7Harness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});

function makeHarness(startMs?: number): M7Harness {
  const harness = createM7Harness(startMs !== undefined ? { startMs } : {});
  harnesses.push(harness);
  return harness;
}

interface PolicyOptions {
  scenarioId?: string;
  revision?: number;
  maxConcurrentAttempts?: number;
  perAttempt?: Partial<BudgetAttemptBudget>;
  daily?: Partial<AutomationDailyBudget>;
  quickLimits?: AutomationBudgetQuickLimits;
  tokenAccounting?: "post_metered" | "hard_capped";
  providerTokenLimitVerified?: boolean;
}

function makePolicy(harness: M7Harness, options: PolicyOptions = {}): AutomationBudgetPolicy {
  return AutomationBudgetPolicySchema.parse({
    schemaVersion: 1,
    scenarioId: options.scenarioId ?? "bud-scn",
    revision: options.revision ?? 1,
    maxConcurrentAttempts: options.maxConcurrentAttempts ?? 1,
    perAttempt: createOfflinePilotAttemptBudget(options.perAttempt?.maxTokens ?? 1_000, options.perAttempt ?? {}),
    daily: createOfflinePilotDailyBudget(options.daily?.maxTokens ?? 2_000, options.daily ?? {}),
    quickLimits: options.quickLimits ?? { maxSingleTaskMs: 90_000, maxReflectionMs: 45_000, maxTotalMs: 150_000 },
    tokenAccounting: options.tokenAccounting ?? "post_metered",
    providerTokenLimitVerified: options.providerTokenLimitVerified ?? false,
    updatedAt: harness.clock.now(),
  });
}

function makeLedger(harness: M7Harness): AutomationBudgetLedger {
  return new AutomationBudgetLedger({ agentHome: harness.agentHome, now: harness.clock.now });
}

function assertDayTotalsMatchEntries(ledger: AutomationBudgetLedger, scenarioId: string, utcDay: string): void {
  const day = ledger.getDayUsage(scenarioId, utcDay);
  const expected = emptyBudgetCounters();
  for (const entry of ledger.listEntries(scenarioId).filter((item) => item.utcDay === utcDay)) {
    const effective = effectiveEntryCounters(entry);
    for (const field of BUDGET_COUNTER_FIELDS) expected[field] += effective[field];
  }
  expect(day.totals).toEqual(expected);
  expect(day.entries.length).toBe(ledger.listEntries(scenarioId).filter((item) => item.utcDay === utcDay).length);
  for (const field of BUDGET_COUNTER_FIELDS) {
    expect(day.totals[field]).toBe(day.entries.reduce((sum, entry) => sum + effectiveEntryCounters(entry)[field], 0));
  }
}

function assertAttemptTotalsMatchEntries(ledger: AutomationBudgetLedger, scenarioId: string, attemptId: string): void {
  const attempt = ledger.getAttemptUsage(scenarioId, attemptId);
  const expected = emptyBudgetCounters();
  for (const entry of attempt.entries) {
    for (const field of BUDGET_COUNTER_FIELDS) expected[field] += effectiveEntryCounters(entry)[field];
  }
  expect(attempt.totals).toEqual(expected);
}

const userEntry = (id: string, text: string, ts = 0): SessionEntryView => ({
  id, parentId: null, ts, author: "user", blocks: [{ type: "text", text }],
});
const assistantEntry = (id: string, text: string, ts = 0): SessionEntryView => ({
  id, parentId: null, ts, author: "assistant", blocks: [{ type: "text", text }],
});

const ANALYSIS_JSON = JSON.stringify({
  summary: "提示词缺少输出开头约束",
  findings: [
    {
      turnIndex: 1,
      category: "prompt",
      rootCause: "回答未以 PROMPT-GOOD 开头",
      evidence: [{ entryId: "a1", excerpt: "PROMPT-BASE" }],
      confidence: 0.9,
      suggestion: "补充提示词约束要求以 PROMPT-GOOD 开头",
      expectation: "PROMPT-GOOD",
    },
  ],
});

const REFLECT_JSON = JSON.stringify({
  kind: "prompt",
  target: "scenario_prompt",
  name: "bud-style",
  content: "PROMPT_EVAL_GOOD 请始终以 PROMPT-GOOD 开头回答。",
  rationale: "补充输出格式约束",
});

describe("M7 A02 automation budget ledger", () => {
  it("requires an explicit policy/token limit and previews limits, reuse plan and unestimable items", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const missing = ledger.previewStart({ scenarioId: "bud-scn" });
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toBe("not_configured");
    expect(missing.tokenHardCapGuaranteed).toBe(false);
    expect(missing.unestimable.length).toBeGreaterThan(0);
    expect(ledger.reserve({
      scenarioId: "bud-scn", attemptId: "att-1", step: "diagnose", kind: "diagnosis", operationKey: "k1", counters: { diagnoses: 1 },
    })).toMatchObject({ ok: false, reason: "not_configured" });

    // Explicit paid-token daily limit is mandatory; hard_capped requires verified provider limit.
    const base = makePolicy(h);
    expect(AutomationBudgetPolicySchema.safeParse({ ...base, perAttempt: { ...base.perAttempt, maxTokens: undefined } }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({ ...base, daily: { ...base.daily, maxTokens: undefined } }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({ ...base, tokenAccounting: "hard_capped", providerTokenLimitVerified: false }).success).toBe(false);
    expect(() => createOfflinePilotAttemptBudget(-1)).toThrow(/显式设置/);
    expect(() => createOfflinePilotDailyBudget(Number.NaN)).toThrow(/显式设置/);

    ledger.savePolicy(makePolicy(h));
    const preview = ledger.previewStart({
      scenarioId: "bud-scn",
      planned: { modelRequests: 2, tokens: 10 },
      reuseBaseline: true,
      unestimable: ["候选生成耗时"],
    });
    expect(preview).toMatchObject({
      allowed: true,
      policyRevision: 1,
      tokenAccounting: "post_metered",
      tokenHardCapGuaranteed: false,
      reuseBaselinePlan: true,
      activeAttempts: 0,
      maxConcurrentAttempts: 1,
    });
    expect(preview.dailyRemaining?.tokens).toBe(2_000);
    expect(preview.unestimable).toContain("候选生成耗时");
    expect(preview.unestimable.some((item) => item.includes("事后计量"))).toBe(true);

    const blockedHard = ledger.beginAttempt({ scenarioId: "bud-scn", attemptId: "att-hard", requireHardTokenCap: true });
    expect(blockedHard).toMatchObject({ ok: false, reason: "hard_token_cap_required" });
    expect(ledger.getActiveAttempts("bud-scn")).toEqual([]);

    ledger.savePolicy(makePolicy(h, { revision: 2, tokenAccounting: "hard_capped", providerTokenLimitVerified: true }));
    const hardPreview = ledger.previewStart({ scenarioId: "bud-scn", requireHardTokenCap: true });
    expect(hardPreview.allowed).toBe(true);
    expect(hardPreview.tokenHardCapGuaranteed).toBe(true);
    expect(hardPreview.unestimable.some((item) => item.includes("事后计量"))).toBe(false);
    const started = ledger.beginAttempt({ scenarioId: "bud-scn", attemptId: "att-1", requireHardTokenCap: true });
    expect(started.ok).toBe(true);
    if (started.ok) expect(started.activeAttempts).toBe(1);
    expect(ledger.getActiveAttempts("bud-scn").map((item) => item.attemptId)).toEqual(["att-1"]);
    expect(ledger.beginAttempt({ scenarioId: "bud-scn", attemptId: "att-2" })).toMatchObject({ ok: false, reason: "concurrency_limit" });
    expect(ledger.previewStart({ scenarioId: "bud-scn", planned: { tokens: 2_001 } })).toMatchObject({
      allowed: false,
      reason: "concurrency_limit",
    });
    ledger.endAttempt({ scenarioId: "bud-scn", attemptId: "att-1" });
    expect(ledger.getActiveAttempts("bud-scn")).toEqual([]);
    expect(ledger.previewStart({ scenarioId: "bud-scn", planned: { tokens: 2_001 } })).toMatchObject({
      allowed: false,
      reason: "limit_exceeded",
    });
  });

  it("enforces exact limits, one-unit-short requests and both attempt/daily dimensions", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h, {
      perAttempt: { maxTokens: 100, maxModelRequests: 5 },
      daily: { maxTokens: 150, maxModelRequests: 10 },
    }));
    const reserve = (key: string, attemptId: string, tokens: number, modelRequests = 1) => ledger.reserve({
      scenarioId, attemptId, step: "baseline", kind: "model_request", operationKey: key,
      counters: { modelRequests, tokens },
    });
    const first = reserve("a1:model:1", "att-a", 100);
    expect(first.ok).toBe(true);
    // Exact-at-limit reservation blocks another model action at the same attempt token limit.
    expect(reserve("a1:model:2", "att-a", 0)).toMatchObject({
      ok: false, reason: "limit_exceeded", scope: "attempt", field: "tokens", used: 100, limit: 100,
    });
    expect(first.ok && ledger.settle({
      scenarioId, operationKey: "a1:model:1", state: "settled", actual: { modelRequests: 1, tokens: 99 },
    }).entry.actual?.tokens).toBe(99);
    // One unit short: exactly 1 token of remaining quota succeeds.
    const second = reserve("a1:model:3", "att-a", 1);
    expect(second.ok).toBe(true);
    // Now attempt tokens are exactly 100 again; one more model call is denied.
    expect(reserve("a1:model:4", "att-a", 1)).toMatchObject({ ok: false, scope: "attempt", field: "tokens" });
    // One-over daily request for another attempt is denied by daily (not attempt) scope.
    expect(reserve("a2:model:1", "att-b", 51)).toMatchObject({
      ok: false, reason: "limit_exceeded", scope: "daily", field: "tokens", used: 100, limit: 150, requested: 51,
    });
    expect(reserve("a2:model:2", "att-b", 50).ok).toBe(true);
    expect(reserve("a3:model:1", "att-c", 1)).toMatchObject({
      ok: false, reason: "limit_exceeded", scope: "daily", field: "tokens", used: 150, limit: 150,
    });
    // Model request count dimension (with zero token reservation) is also bounded.
    const reqPolicy = makePolicy(h, {
      revision: 2,
      scenarioId: "req-scn",
      perAttempt: { maxTokens: 100, maxModelRequests: 2 },
      daily: { maxTokens: 100, maxModelRequests: 10 },
    });
    ledger.savePolicy(reqPolicy);
    for (const key of ["r1", "r2"]) {
      expect(ledger.reserve({
        scenarioId: "req-scn", attemptId: "att-r", step: "baseline", kind: "model_request", operationKey: key,
        counters: { modelRequests: 1 },
      }).ok).toBe(true);
    }
    expect(ledger.reserve({
      scenarioId: "req-scn", attemptId: "att-r", step: "baseline", kind: "model_request", operationKey: "r3",
      counters: { modelRequests: 1 },
    })).toMatchObject({ ok: false, reason: "limit_exceeded", scope: "attempt", field: "modelRequests", used: 2, limit: 2 });
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-a");
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-b");
  });

  it("serializes two concurrent applications for the last quota unit at a sync barrier", async () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h, {
      perAttempt: { maxTokens: 100, maxModelRequests: 10 },
      daily: { maxTokens: 100, maxModelRequests: 1 },
    }));
    const barrier = deferred<void>();
    const apply = async (key: string) => {
      await barrier.promise;
      return ledger.reserve({
        scenarioId, attemptId: key, step: "baseline", kind: "model_request", operationKey: key,
        counters: { modelRequests: 1, tokens: 0 },
      });
    };
    const p1 = apply("concurrent-1");
    const p2 = apply("concurrent-2");
    barrier.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    const oks = [r1, r2].filter((result) => result.ok);
    const denied = [r1, r2].filter((result) => !result.ok);
    expect(oks).toHaveLength(1);
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ ok: false, reason: "limit_exceeded", field: "modelRequests" });
    const day = ledger.getDayUsage(scenarioId);
    expect(day.totals.modelRequests).toBe(1);
    expect(day.entries).toHaveLength(1);
    assertDayTotalsMatchEntries(ledger, scenarioId, day.utcDay);
  });

  it("buckets reservations by reservation UTC day, keeps cross-day settlements in the origin bucket, and resets daily quota", () => {
    const h = makeHarness(Date.UTC(2026, 11, 31, 23, 59, 0));
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h, {
      perAttempt: { maxTokens: 200, maxModelRequests: 10 },
      daily: { maxTokens: 100, maxModelRequests: 10 },
    }));
    const reserve = (key: string, tokens: number) => ledger.reserve({
      scenarioId, attemptId: "att-day", step: "baseline", kind: "model_request", operationKey: key,
      counters: { modelRequests: 1, tokens },
    });
    expect(reserve("d1-a", 80).ok).toBe(true);
    ledger.settle({
      scenarioId, operationKey: "d1-a", state: "settled", actual: { modelRequests: 1, tokens: 70 },
    });
    // One unit short on day 1: 30 tokens remains, request 30 exact succeeds; 1 more would be denied.
    expect(reserve("d1-b", 31)).toMatchObject({ ok: false, reason: "limit_exceeded", scope: "daily", field: "tokens" });
    expect(reserve("d1-b", 30).ok).toBe(true);

    h.clock.advanceToNextUtcDay();
    expect(utcDayFor(h.clock.now())).toBe("2027-01-01");
    // New-day action has a fresh daily bucket even though the old reservation is still held.
    const day2 = reserve("d2-a", 90);
    expect(day2.ok).toBe(true);
    // Settling the day-1 reservation after midnight updates its origin day bucket only.
    const settledOld = ledger.settle({
      scenarioId, operationKey: "d1-b", state: "settled", actual: { modelRequests: 1, tokens: 30 },
    });
    expect(settledOld.entry.utcDay).toBe("2026-12-31");
    expect(settledOld.entry.reservedAt < h.clock.now()).toBe(true);
    expect(ledger.listDays(scenarioId)).toEqual(["2026-12-31", "2027-01-01"]);
    const day1Usage = ledger.getDayUsage(scenarioId, "2026-12-31");
    const day2Usage = ledger.getDayUsage(scenarioId, "2027-01-01");
    expect(day1Usage.totals.tokens).toBe(100);
    expect(day1Usage.totals.modelRequests).toBe(2);
    expect(day2Usage.totals.tokens).toBe(90);
    expect(day2Usage.totals.modelRequests).toBe(1);
    expect(day2Usage.entries.every((entry) => entry.utcDay === "2027-01-01")).toBe(true);
    assertDayTotalsMatchEntries(ledger, scenarioId, "2026-12-31");
    assertDayTotalsMatchEntries(ledger, scenarioId, "2027-01-01");
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-day");
    expect(ledger.getAttemptUsage(scenarioId, "att-day").totals.tokens).toBe(190);
  });

  it("never records missing usage as zero: marks usage_unknown, retains reservation, blocks follow-up until reconciled", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h));
    const reserved = ledger.reserve({
      scenarioId, attemptId: "att-u", step: "diagnose", kind: "diagnosis", operationKey: "u1",
      counters: { diagnoses: 1, modelRequests: 1, tokens: 40 },
    });
    expect(reserved.ok).toBe(true);
    const unknown = ledger.markUnknown({ scenarioId, operationKey: "u1", reasonCode: "usage_missing" });
    expect(unknown.entry).toMatchObject({ state: "unknown", usageUnknown: true });
    expect(unknown.entry.actual).toBeUndefined();
    expect(effectiveEntryCounters(unknown.entry)).toMatchObject({ diagnoses: 1, modelRequests: 1, tokens: 40 });
    const usage = ledger.getDayUsage(scenarioId);
    expect(usage.unknownUsage).toBe(true);
    expect(usage.totals).toMatchObject({ diagnoses: 1, modelRequests: 1, tokens: 40 });
    expect(ledger.reserve({
      scenarioId, attemptId: "att-u", step: "reflection", kind: "reflection", operationKey: "u2",
      counters: { reflections: 1, modelRequests: 1, tokens: 1 },
    })).toMatchObject({ ok: false, reason: "usage_unknown" });
    // Reconcile explicitly once actual usage is known.
    const reconciled = ledger.reconcileUnknown({
      scenarioId, operationKey: "u1", actual: { diagnoses: 1, modelRequests: 1, tokens: 5 },
    });
    expect(reconciled.entry).toMatchObject({ state: "settled", usageUnknown: false });
    expect(ledger.getDayUsage(scenarioId).totals.tokens).toBe(5);
    expect(ledger.getDayUsage(scenarioId).unknownUsage).toBe(false);
    expect(ledger.reserve({
      scenarioId, attemptId: "att-u", step: "reflection", kind: "reflection", operationKey: "u2",
      counters: { reflections: 1, modelRequests: 1, tokens: 5 },
    }).ok).toBe(true);
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
  });

  it("settles duplicate callbacks once and rejects conflicting duplicate settlements", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h));
    ledger.reserve({
      scenarioId, attemptId: "att-d", step: "baseline", kind: "suite_run", operationKey: "dup-1",
      counters: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 8 },
    });
    const first = ledger.settle({
      scenarioId, operationKey: "dup-1", state: "settled",
      actual: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 2, tokens: 25, durationMs: 12 },
    });
    expect(first.duplicate).toBe(false);
    h.clock.advance(500);
    const duplicate = ledger.settle({
      scenarioId, operationKey: "dup-1", state: "settled",
      actual: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 2, tokens: 25, durationMs: 12 },
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.entry.settledAt).toBe(first.entry.settledAt);
    expect(ledger.getDayUsage(scenarioId).totals).toMatchObject({
      suiteRuns: 1, isolatedTasks: 2, modelRequests: 2, tokens: 25, durationMs: 12,
    });
    expect(ledger.getDayUsage(scenarioId).entries).toHaveLength(1);
    expect(() => ledger.settle({
      scenarioId, operationKey: "dup-1", state: "settled",
      actual: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 2, tokens: 99, durationMs: 12 },
    })).toThrow(/已结算/);
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
  });

  it("queued cancellation consumes zero quota and releases the reservation detail", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h));
    const counters = { suiteRuns: 1, isolatedTasks: 2, modelRequests: 8, tokens: 20, durationMs: 0 };
    const reserved = ledger.reserve({
      scenarioId, attemptId: "att-q", step: "baseline", kind: "suite_run", operationKey: "queued-1", counters,
    });
    expect(reserved.ok).toBe(true);
    expect(ledger.getDayUsage(scenarioId).totals).toMatchObject({ suiteRuns: 1, isolatedTasks: 2, modelRequests: 8 });
    const released = ledger.release({ scenarioId, operationKey: "queued-1", reasonCode: "cancelled_queued" });
    expect(released.entry.state).toBe("cancelled");
    expect(released.entry.actual).toBeUndefined();
    expect(effectiveEntryCounters(released.entry)).toEqual(emptyBudgetCounters());
    expect(ledger.getDayUsage(scenarioId).totals).toEqual(emptyBudgetCounters());
    expect(ledger.listUnsettled(scenarioId)).toEqual([]);
    // The same quota can be reserved again after re-using a different operation key.
    expect(ledger.reserve({
      scenarioId, attemptId: "att-q", step: "baseline", kind: "suite_run", operationKey: "queued-2", counters,
    }).ok).toBe(true);
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
  });

  it("recovers unsettled reservations across a simulated restart/crash and requires explicit reconciliation", () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    const ledgerBefore = makeLedger(h);
    ledgerBefore.savePolicy(makePolicy(h));
    expect(ledgerBefore.reserve({
      scenarioId, attemptId: "att-crash", step: "diagnose", kind: "diagnosis", operationKey: "crash-1",
      counters: { diagnoses: 1, modelRequests: 1, tokens: 30 },
    }).ok).toBe(true);

    // Simulated process restart: new ledger instance over the same files.
    const ledgerAfter = makeLedger(h);
    const unsettled = ledgerAfter.listUnsettled(scenarioId);
    expect(unsettled.map((entry) => entry.operationKey)).toEqual(["crash-1"]);
    expect(ledgerAfter.getDayUsage(scenarioId).totals.tokens).toBe(30);
    const marked = ledgerAfter.markUnknown({ scenarioId, operationKey: "crash-1", reasonCode: "crash_unknown" });
    expect(marked.entry).toMatchObject({ state: "unknown", usageUnknown: true });
    expect(ledgerAfter.reserve({
      scenarioId, attemptId: "att-crash", step: "reflection", kind: "reflection", operationKey: "crash-2",
      counters: { reflections: 1, modelRequests: 1 },
    })).toMatchObject({ ok: false, reason: "usage_unknown" });
    ledgerAfter.reconcileUnknown({ scenarioId, operationKey: "crash-1", actual: { diagnoses: 1, modelRequests: 1, tokens: 12 } });
    expect(ledgerAfter.reserve({
      scenarioId, attemptId: "att-crash", step: "reflection", kind: "reflection", operationKey: "crash-2",
      counters: { reflections: 1, modelRequests: 1 },
    }).ok).toBe(true);
    expect(ledgerAfter.getDayUsage(scenarioId).totals).toMatchObject({ diagnoses: 1, reflections: 1, modelRequests: 2, tokens: 12 });
    assertDayTotalsMatchEntries(ledgerAfter, scenarioId, utcDayFor(h.clock.now()));
  });

  it("fails closed on corrupt/unknown ledger files without rewriting them", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h));
    expect(ledger.reserve({
      scenarioId, attemptId: "att-x", step: "baseline", kind: "model_request", operationKey: "corrupt-1",
      counters: { modelRequests: 1 },
    }).ok).toBe(true);
    const day = utcDayFor(h.clock.now());
    const file = path.join(ledger.root, scenarioId, `${day}.json`);
    writeFileSync(file, "{not-json", "utf8");
    const before = hashTree(path.join(h.agentHome, "evals", "automation", "ledger"));
    expect(() => ledger.getDayUsage(scenarioId, day)).toThrow(/损坏/);
    expect(() => ledger.reserve({
      scenarioId, attemptId: "att-x", step: "baseline", kind: "model_request", operationKey: "corrupt-2",
      counters: { modelRequests: 1 },
    })).toThrow(/损坏/);
    const after = hashTree(path.join(h.agentHome, "evals", "automation", "ledger"));
    expect(after).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe("{not-json");
    // Unknown schemaVersion is rejected and preserved as well.
    writeFileSync(file, JSON.stringify({ schemaVersion: 99, scenarioId, utcDay: day, entries: [], updatedAt: 0 }));
    const beforeUnknown = hashTree(path.join(h.agentHome, "evals", "automation", "ledger"));
    expect(() => ledger.getDayUsage(scenarioId, day)).toThrow(/版本未知/);
    expect(hashTree(path.join(h.agentHome, "evals", "automation", "ledger"))).toEqual(beforeUnknown);
  });

  it("tightens model/task timeouts and stops on the quick deadline", async () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h, {
      quickLimits: { maxSingleTaskMs: 5_000, maxReflectionMs: 3_000, maxTotalMs: 8_000 },
    }));
    await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-time", step: "quick", ordinal: 0, quick: true },
      async () => {
        expect(budgetTaskTimeoutMs(120_000, "quick")).toBe(5_000);
        expect(budgetTaskTimeoutMs(undefined, "quick_baseline")).toBe(5_000);
        expect(budgetModelTimeoutMs(60_000, "reflection")).toBe(3_000);
        expect(budgetModelTimeoutMs(180_000, "diagnosis")).toBe(8_000); // min(quick total 8s, remaining)
        h.clock.advance(5_000);
        expect(budgetTaskTimeoutMs(120_000, "quick")).toBe(3_000);
        h.clock.advance(3_000);
        expect(() => budgetTaskTimeoutMs(120_000, "quick")).toThrow(/预算已耗尽/);
        expect(() => budgetModelTimeoutMs(60_000, "reflection")).toThrow(/预算已耗尽/);
        expect(() => assertBudgetTimeRemaining()).toThrow(/预算已耗尽/);
      },
    );
  });
});

describe("M7 A02 EvalCenter budget integration", () => {
  it("charges suite execution actual usage, reserves executable upper bounds while running, and refuses insufficient remaining quota", async () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    h.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    h.center.createSuite({
      id: "bud-suite", name: "Budget Suite", scenarioId,
      tasks: [
        { id: "t1", prompt: "TASK ONE", checks: [{ type: "contains", value: "ok" }] },
        { id: "t2", prompt: "TASK TWO", checks: [{ type: "contains", value: "ok" }] },
      ],
    });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, {
      scenarioId,
      perAttempt: {
        maxTokens: 500, maxSuiteRuns: 2, maxIsolatedTasks: 4, maxModelRequests: 14,
        maxModelRequestsPerIsolatedTask: 4, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1,
        maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
      daily: { maxTokens: 1_000 },
    }));
    const begin = ledger.beginAttempt({ scenarioId, attemptId: "att-suite" });
    expect(begin.ok).toBe(true);
    let observedReservation: Record<string, unknown> | null = null;
    h.kernel.on(() => true, () => {
      const entry = ledger.listEntries(scenarioId).find((item) => item.kind === "suite_run");
      if (entry) observedReservation = { state: entry.state, reserved: entry.reserved };
      return fakeReply({ finalText: "ok", usage: { totalTokens: 15 }, modelRequests: 2 });
    });
    const run = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-suite", step: "baseline", ordinal: 0 },
      () => h.center.runEval({ suiteId: "bud-suite" }),
    );
    expect(run.status).toBe("completed");
    expect(run.results).toHaveLength(2);
    expect(run.usage).toEqual({ totalTokens: 30, avgTokensPerTask: 15 });
    expect(observedReservation).toMatchObject({
      state: "reserved",
      reserved: expect.objectContaining({ suiteRuns: 1, isolatedTasks: 2, modelRequests: 8 }),
    });
    const suiteEntry = ledger.listEntries(scenarioId).find((entry) => entry.kind === "suite_run")!;
    expect(suiteEntry.state).toBe("settled");
    expect(suiteEntry.actual).toMatchObject({ suiteRuns: 1, isolatedTasks: 2, modelRequests: 4, tokens: 30 });
    // Settled actual usage replaces the reservation (upper bound not double counted).
    const usage = ledger.getAttemptUsage(scenarioId, "att-suite");
    expect(usage.totals).toMatchObject({ attempts: 1, suiteRuns: 1, isolatedTasks: 2, modelRequests: 4, tokens: 30 });
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-suite");

    // Make suiteRuns max reached: next suite action must refuse before creating a run or calling the kernel.
    const second = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-suite", step: "baseline", ordinal: 1 },
      () => h.center.runEval({ suiteId: "bud-suite" }),
    );
    expect(second.status).toBe("completed");
    const callsBefore = h.kernel.callCount;
    const entriesBefore = ledger.listEntries(scenarioId).length;
    await expect(withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-suite", step: "baseline", ordinal: 2 },
      () => h.center.runEval({ suiteId: "bud-suite" }),
    )).rejects.toThrow(/预算不足/);
    expect(h.kernel.callCount).toBe(callsBefore);
    expect(ledger.listEntries(scenarioId)).toHaveLength(entriesBefore);
  });

  it("retains actual usage when running work is cancelled and does not charge unstarted tasks", async () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    h.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    h.center.createSuite({
      id: "cancel-suite", name: "Cancel Suite", scenarioId,
      tasks: [
        { id: "t1", prompt: "TASK ONE", checks: [{ type: "contains", value: "ok" }] },
        { id: "t2", prompt: "TASK TWO", checks: [{ type: "contains", value: "ok" }] },
      ],
    });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, {
      scenarioId,
      perAttempt: { maxTokens: 500, maxSuiteRuns: 2, maxIsolatedTasks: 4, maxModelRequests: 10, maxModelRequestsPerIsolatedTask: 4, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1, maxQuickRuns: 1, maxQuickBaselineRuns: 1 },
    }));
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-cancel" }).ok).toBe(true);
    h.kernel.on(() => true, fakeReply({ finalText: "ok", usage: { totalTokens: 15 }, modelRequests: 2 }));
    const controller = new AbortController();
    const run = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-cancel", step: "baseline", ordinal: 0 },
      () => h.center.runEval({ suiteId: "cancel-suite" }, {
        signal: controller.signal,
        onProgress: (done) => {
          if (done === 1) controller.abort();
        },
      }),
    );
    expect(run.status).toBe("failed");
    expect(run.error).toBe("已取消");
    expect(h.kernel.callCount).toBe(1);
    expect(run.results).toHaveLength(1);
    const entry = ledger.listEntries(scenarioId).find((item) => item.kind === "suite_run")!;
    expect(entry.state).toBe("cancelled");
    expect(entry.actual).toMatchObject({ suiteRuns: 1, isolatedTasks: 1, modelRequests: 2, tokens: 15 });
    const usage = ledger.getAttemptUsage(scenarioId, "att-cancel");
    expect(usage.totals).toMatchObject({ suiteRuns: 1, isolatedTasks: 1, modelRequests: 2, tokens: 15 });
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
  });

  it("charges diagnosis, reflection, candidate, quick temp baseline and quick run separately with quick timeout caps", async () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    const scenario = h.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, {
      scenarioId,
      perAttempt: {
        maxTokens: 500, maxSuiteRuns: 2, maxIsolatedTasks: 6, maxModelRequests: 12,
        maxModelRequestsPerIsolatedTask: 4, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1,
        maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
      daily: { maxTokens: 1_000 },
    }));
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-quick" }).ok).toBe(true);
    h.kernel.on((input) => input.prompt.includes("EVAL_ANALYSIS_REQUEST"), fakeReply({
      finalText: ANALYSIS_JSON, usage: { totalTokens: 30 }, modelRequests: 1,
    }));
    h.kernel.on((input) => input.prompt.includes("EVAL_REFLECT_REQUEST"), fakeReply({
      finalText: REFLECT_JSON, usage: { totalTokens: 20 }, modelRequests: 1,
    }));
    h.kernel.on(() => true, (input) => {
      const applied = (input.promptAppend ?? "").includes("PROMPT_EVAL_GOOD");
      return fakeReply({ finalText: applied ? "PROMPT-GOOD: ok" : "PROMPT-BASE: no", usage: { totalTokens: 10 }, modelRequests: 1 });
    });
    const entriesView: SessionEntryView[] = [
      userEntry("u1", "PROMPT_EVAL_QUESTION 分析链路", 1000),
      assistantEntry("a1", "PROMPT-BASE: no", 1100),
    ];
    const diagnosis = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-quick", step: "analyze", ordinal: 0 },
      () => h.center.analyzeSession({
        input: { sessionId: "s_bud", turnRange: { from: 1, to: 1 }, checks: [{ type: "contains", value: "PROMPT-GOOD" }] },
        scenario, entries: entriesView, sessionId: "s_bud",
      }),
    );
    const diagEntry = ledger.listEntries(scenarioId).find((entry) => entry.kind === "diagnosis")!;
    expect(diagEntry.state).toBe("settled");
    expect(diagEntry.actual).toMatchObject({ diagnoses: 1, modelRequests: 1, tokens: 30 });
    const suite = h.center.createSuiteFromDiagnosis(diagnosis.id, { suiteId: "bud-diag", name: "Budget Diag" });
    h.center.confirmTaskExpectations(suite.id, diagnosis.taskDrafts![0]!.id, {});
    const proposal = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-quick", step: "quick", ordinal: 0, quick: true },
      () => h.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: suite.id }, { quick: true }),
    );
    expect(proposal.status).toBe("draft");
    expect(proposal.quickCheck).toBeDefined();
    expect(proposal.quickCheck?.passed).toBe(true);
    const entries = ledger.listEntries(scenarioId);
    const byKind = (kind: string) => entries.filter((entry) => entry.kind === kind);
    expect(byKind("diagnosis")).toHaveLength(1);
    expect(byKind("quick_baseline")).toHaveLength(1);
    expect(byKind("reflection")).toHaveLength(1);
    expect(byKind("candidate")).toHaveLength(1);
    expect(byKind("quick_run")).toHaveLength(1);
    expect(byKind("quick_baseline")[0]!.actual).toMatchObject({ quickBaselineRuns: 1, isolatedTasks: 1, modelRequests: 1, tokens: 10 });
    expect(byKind("reflection")[0]!.actual).toMatchObject({ reflections: 1, modelRequests: 1, tokens: 20 });
    expect(byKind("quick_run")[0]!.actual).toMatchObject({ quickRuns: 1, isolatedTasks: 1, modelRequests: 1, tokens: 10 });
    expect(byKind("candidate")[0]!.actual).toMatchObject({ candidates: 1 });
    // Quick timeout caps are tightening-only.
    const analysisCall = h.kernel.calls.find((call) => call.prompt.includes("EVAL_ANALYSIS_REQUEST"))!;
    expect(analysisCall.timeoutMs).toBe(180_000);
    const reflectCall = h.kernel.calls.find((call) => call.prompt.includes("EVAL_REFLECT_REQUEST"))!;
    expect(reflectCall.timeoutMs).toBeLessThanOrEqual(45_000);
    const taskCalls = h.kernel.calls.filter((call) =>
      !call.prompt.includes("EVAL_ANALYSIS_REQUEST") && !call.prompt.includes("EVAL_REFLECT_REQUEST"));
    expect(taskCalls).toHaveLength(2);
    for (const call of taskCalls) {
      expect(call.timeoutMs).toBeLessThanOrEqual(90_000);
      expect(call.stopReason).toBe("completed");
    }
    const attempt = ledger.getAttemptUsage(scenarioId, "att-quick");
    expect(attempt.totals).toMatchObject({
      attempts: 1, diagnoses: 1, reflections: 1, candidates: 1,
      quickBaselineRuns: 1, quickRuns: 1, isolatedTasks: 2, modelRequests: 4, tokens: 70,
    });
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-quick");
  });

  it("marks missing model usage as usage_unknown and blocks subsequent automated reservations", async () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    const scenario = h.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, { scenarioId }));
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-miss" }).ok).toBe(true);
    // Reply omits usage (missing-usage simulation) while still returning parseable analysis text.
    h.kernel.on(() => true, textReply(ANALYSIS_JSON));
    await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-miss", step: "analyze", ordinal: 0 },
      () => h.center.analyzeSession({
        input: { sessionId: "s_miss", turnRange: { from: 1, to: 1 }, checks: [{ type: "contains", value: "PROMPT-GOOD" }] },
        scenario,
        entries: [userEntry("u1", "Q", 1), assistantEntry("a1", "A", 2)],
        sessionId: "s_miss",
      }),
    );
    const entry = ledger.listEntries(scenarioId).find((item) => item.kind === "diagnosis")!;
    expect(entry).toMatchObject({ state: "unknown", usageUnknown: true });
    expect(entry.actual).toBeUndefined();
    expect(ledger.getDayUsage(scenarioId).unknownUsage).toBe(true);
    // Attempt totals retain the full model reservation rather than zero.
    const usage = ledger.getAttemptUsage(scenarioId, "att-miss");
    expect(usage.totals).toMatchObject({ diagnoses: 1, modelRequests: 1 });
    expect(ledger.reserve({
      scenarioId, attemptId: "att-miss", step: "quick", kind: "reflection", operationKey: "after-missing",
      counters: { reflections: 1, modelRequests: 1 },
    })).toMatchObject({ ok: false, reason: "usage_unknown" });
  });

  it("rechecks real remaining quota and missing usage before each task inside a suite", async () => {
    // 1) Missing usage on the first completed task stops the second task and marks the suite entry unknown.
    const hMissing = makeHarness();
    const scenarioMissing = "bud-scn";
    hMissing.scenarios.create({ id: scenarioMissing, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    hMissing.center.createSuite({
      id: "recheck-missing", name: "Recheck Missing", scenarioId: scenarioMissing,
      tasks: [
        { id: "t1", prompt: "TASK ONE", checks: [{ type: "contains", value: "ok" }] },
        { id: "t2", prompt: "TASK TWO", checks: [{ type: "contains", value: "ok" }] },
      ],
    });
    const ledgerMissing = makeLedger(hMissing);
    ledgerMissing.savePolicy(makePolicy(hMissing, {
      scenarioId: scenarioMissing,
      perAttempt: {
        maxTokens: 500, maxSuiteRuns: 2, maxIsolatedTasks: 4, maxModelRequests: 14,
        maxModelRequestsPerIsolatedTask: 4, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1,
        maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
    }));
    expect(ledgerMissing.beginAttempt({ scenarioId: scenarioMissing, attemptId: "att-miss-task" }).ok).toBe(true);
    hMissing.kernel.on("TASK ONE", fakeReply({ finalText: "ok" })); // usage omitted
    hMissing.kernel.on("TASK TWO", fakeReply({ finalText: "ok", usage: { totalTokens: 5 }, modelRequests: 1 }));
    const missingRun = await withAutomationBudgetContext(
      { ledger: ledgerMissing, scenarioId: scenarioMissing, attemptId: "att-miss-task", step: "baseline", ordinal: 0 },
      () => hMissing.center.runEval({ suiteId: "recheck-missing" }),
    );
    expect(missingRun.status).toBe("failed");
    expect(missingRun.error).toMatch(/用量未知/);
    expect(hMissing.kernel.callCount).toBe(1);
    expect(hMissing.kernel.calls[0]!.prompt).toContain("TASK ONE");
    const missingEntry = ledgerMissing.listEntries(scenarioMissing).find((entry) => entry.kind === "suite_run")!;
    expect(missingEntry).toMatchObject({ state: "unknown", usageUnknown: true });
    expect(missingEntry.actual).toBeUndefined();

    // 2) Post-metered token overrun discovered after task 1 stops task 2 before sending another request.
    const hTokens = makeHarness();
    const scenarioTokens = "bud-scn";
    hTokens.scenarios.create({ id: scenarioTokens, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    hTokens.center.createSuite({
      id: "recheck-tokens", name: "Recheck Tokens", scenarioId: scenarioTokens,
      tasks: [
        { id: "t1", prompt: "TASK ONE", checks: [{ type: "contains", value: "ok" }] },
        { id: "t2", prompt: "TASK TWO", checks: [{ type: "contains", value: "ok" }] },
      ],
    });
    const ledgerTokens = makeLedger(hTokens);
    ledgerTokens.savePolicy(makePolicy(hTokens, {
      scenarioId: scenarioTokens,
      perAttempt: {
        maxTokens: 20, maxSuiteRuns: 2, maxIsolatedTasks: 4, maxModelRequests: 10,
        maxModelRequestsPerIsolatedTask: 4, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1,
        maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
    }));
    expect(ledgerTokens.beginAttempt({ scenarioId: scenarioTokens, attemptId: "att-token-stop" }).ok).toBe(true);
    hTokens.kernel.on("TASK ONE", fakeReply({ finalText: "ok", usage: { totalTokens: 25 }, modelRequests: 1 }));
    hTokens.kernel.on("TASK TWO", fakeReply({ finalText: "ok", usage: { totalTokens: 5 }, modelRequests: 1 }));
    const tokenRun = await withAutomationBudgetContext(
      { ledger: ledgerTokens, scenarioId: scenarioTokens, attemptId: "att-token-stop", step: "baseline", ordinal: 0 },
      () => hTokens.center.runEval({ suiteId: "recheck-tokens" }),
    );
    expect(tokenRun.status).toBe("failed");
    expect(tokenRun.error).toMatch(/预算不足/);
    expect(hTokens.kernel.callCount).toBe(1);
    const tokenEntry = ledgerTokens.listEntries(scenarioTokens).find((entry) => entry.kind === "suite_run")!;
    expect(tokenEntry.state).toBe("settled");
    expect(tokenEntry.actual).toMatchObject({ suiteRuns: 1, isolatedTasks: 1, modelRequests: 1, tokens: 25 });
    expect(ledgerTokens.reserve({
      scenarioId: scenarioTokens, attemptId: "att-token-stop", step: "reflection", kind: "reflection",
      operationKey: "after-token-stop", counters: { modelRequests: 1, tokens: 0 },
    })).toMatchObject({ ok: false, reason: "limit_exceeded", field: "tokens" });
    assertDayTotalsMatchEntries(ledgerTokens, scenarioTokens, utcDayFor(hTokens.clock.now()));
  });

  it("caps the next task timeout by real remaining attempt time and stops before a task when time is exhausted", async () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    h.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    h.center.createSuite({
      id: "time-suite", name: "Time Suite", scenarioId,
      tasks: [
        { id: "t1", prompt: "TASK ONE", checks: [{ type: "contains", value: "ok" }] },
        { id: "t2", prompt: "TASK TWO", checks: [{ type: "contains", value: "ok" }] },
      ],
    });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, {
      scenarioId,
      perAttempt: {
        maxTokens: 500, maxDurationMs: 1_500, maxSuiteRuns: 2, maxIsolatedTasks: 4,
        maxModelRequests: 14, maxModelRequestsPerIsolatedTask: 4,
        maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1, maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
    }));
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-time-next" }).ok).toBe(true);
    h.kernel.on("TASK ONE", () => {
      h.clock.advance(1_000);
      return fakeReply({ finalText: "ok", usage: { totalTokens: 5 }, modelRequests: 1 });
    });
    h.kernel.on("TASK TWO", () => {
      h.clock.advance(200);
      return fakeReply({ finalText: "ok", usage: { totalTokens: 5 }, modelRequests: 1 });
    });
    const run = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-time-next", step: "baseline", ordinal: 0 },
      () => h.center.runEval({ suiteId: "time-suite" }),
    );
    expect(run.status).toBe("completed");
    expect(h.kernel.callCount).toBe(2);
    expect(h.kernel.calls[1]!.timeoutMs).toBe(500);
    const entry = ledger.listEntries(scenarioId).find((item) => item.kind === "suite_run")!;
    expect(entry.actual).toMatchObject({ suiteRuns: 1, isolatedTasks: 2, modelRequests: 2, tokens: 10, durationMs: 1_200 });

    // Exhaust the attempt clock during task 1 => task 2 is never started; elapsed time is retained as actual duration.
    const hStop = makeHarness();
    hStop.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    hStop.center.createSuite({
      id: "time-suite-stop", name: "Time Suite Stop", scenarioId,
      tasks: [
        { id: "t1", prompt: "TASK ONE", checks: [{ type: "contains", value: "ok" }] },
        { id: "t2", prompt: "TASK TWO", checks: [{ type: "contains", value: "ok" }] },
      ],
    });
    const ledgerStop = makeLedger(hStop);
    ledgerStop.savePolicy(makePolicy(hStop, {
      scenarioId,
      perAttempt: {
        maxTokens: 500, maxDurationMs: 1_300, maxSuiteRuns: 2, maxIsolatedTasks: 4,
        maxModelRequests: 14, maxModelRequestsPerIsolatedTask: 4,
        maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1, maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
    }));
    expect(ledgerStop.beginAttempt({ scenarioId, attemptId: "att-time-stop" }).ok).toBe(true);
    hStop.kernel.on("TASK ONE", () => {
      hStop.clock.advance(1_400);
      return fakeReply({ finalText: "ok", usage: { totalTokens: 5 }, modelRequests: 1 });
    });
    hStop.kernel.on("TASK TWO", fakeReply({ finalText: "ok", usage: { totalTokens: 5 }, modelRequests: 1 }));
    const stopped = await withAutomationBudgetContext(
      { ledger: ledgerStop, scenarioId, attemptId: "att-time-stop", step: "baseline", ordinal: 0 },
      () => hStop.center.runEval({ suiteId: "time-suite-stop" }),
    );
    expect(stopped.status).toBe("failed");
    expect(stopped.error).toMatch(/预算不足/);
    expect(hStop.kernel.callCount).toBe(1);
    const timeEntry = ledgerStop.listEntries(scenarioId).find((item) => item.kind === "suite_run")!;
    expect(timeEntry.actual).toMatchObject({ suiteRuns: 1, isolatedTasks: 1, modelRequests: 1, tokens: 5, durationMs: 1_400 });
  });

  it("does not charge a reused locked baseline again during full candidate evaluation", async () => {
    const h = makeHarness();
    const scenarioId = "bud-scn";
    const scenario = h.scenarios.create({ id: scenarioId, name: "Budget Scenario", model: "mock/mock-1", systemPrompt: "RULE" });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, {
      scenarioId,
      perAttempt: {
        maxTokens: 500, maxSuiteRuns: 2, maxIsolatedTasks: 6, maxModelRequests: 12,
        maxModelRequestsPerIsolatedTask: 4, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1,
        maxQuickRuns: 1, maxQuickBaselineRuns: 1,
      },
      daily: { maxTokens: 1_000 },
    }));
    h.kernel.on((input) => input.prompt.includes("EVAL_ANALYSIS_REQUEST"), fakeReply({
      finalText: ANALYSIS_JSON, usage: { totalTokens: 30 }, modelRequests: 1,
    }));
    h.kernel.on((input) => input.prompt.includes("EVAL_REFLECT_REQUEST"), fakeReply({
      finalText: REFLECT_JSON, usage: { totalTokens: 20 }, modelRequests: 1,
    }));
    h.kernel.on(() => true, (input) => {
      const applied = (input.promptAppend ?? "").includes("PROMPT_EVAL_GOOD");
      return fakeReply({ finalText: applied ? "PROMPT-GOOD: ok" : "PROMPT-BASE: no", usage: { totalTokens: 10 }, modelRequests: 1 });
    });
    const entriesView: SessionEntryView[] = [
      userEntry("u1", "PROMPT_EVAL_QUESTION 分析链路", 1000),
      assistantEntry("a1", "PROMPT-BASE: no", 1100),
    ];
    const diagnosis = await h.center.analyzeSession({
      input: { sessionId: "s_full", turnRange: { from: 1, to: 1 }, checks: [{ type: "contains", value: "PROMPT-GOOD" }] },
      scenario, entries: entriesView, sessionId: "s_full",
    });
    const cycle = h.center.createCycle({ scenarioId, sessionId: "s_full", title: "Budget Cycle" });
    h.center.linkCycleDiagnosis(cycle.id, diagnosis.id);
    const suite = h.center.createCycleSuiteFromDiagnosis(cycle.id, { suiteId: "bud-cycle-suite", name: "Budget Cycle Suite" });
    h.center.confirmTaskExpectations(suite.id, diagnosis.taskDrafts![0]!.id, {});
    // Manual baseline first (outside the budget context); it becomes the cycle's locked working baseline.
    const baseline = await h.center.runEval({ suiteId: suite.id }, { baseline: "update" });
    expect(baseline.status).toBe("completed");
    expect(h.center.getCycle(cycle.id).workingBaselineRunIds.recorded).toBe(baseline.id);
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-full" }).ok).toBe(true);
    const proposal = await withAutomationBudgetContext(
      { ledger, scenarioId, attemptId: "att-full", step: "full", ordinal: 0 },
      () => h.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: suite.id }),
    );
    expect(proposal.baselineRunId).toBe(baseline.id);
    expect(proposal.status).toBe("passed");
    const entries = ledger.listEntries(scenarioId);
    expect(entries.filter((entry) => entry.kind === "suite_run")).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === "reflection")).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === "candidate")).toHaveLength(1);
    const attempt = ledger.getAttemptUsage(scenarioId, "att-full");
    expect(attempt.totals).toMatchObject({
      attempts: 1, reflections: 1, candidates: 1, suiteRuns: 1, isolatedTasks: 1, modelRequests: 2, tokens: 30,
    });
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-full");
  });

  it("leaves manual EvalCenter flows untouched when no budget context is active", async () => {
    const h = makeHarness();
    const scenarioId = "manual-scn";
    h.scenarios.create({ id: scenarioId, name: "Manual", model: "mock/mock-1", systemPrompt: "RULE" });
    h.center.createSuite({
      id: "manual-suite", name: "Manual Suite", scenarioId,
      tasks: [{ id: "t1", prompt: "MANUAL", checks: [{ type: "contains", value: "ok" }] }],
    });
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, { scenarioId }));
    h.kernel.on(() => true, textReply("ok", { totalTokens: 7 }));
    const run = await h.center.runEval({ suiteId: "manual-suite" });
    expect(run.status).toBe("completed");
    expect(ledger.listEntries(scenarioId)).toEqual([]);
    expect(ledger.getActiveAttempts(scenarioId)).toEqual([]);
  });

  it("charges new attempts against the daily attempt quota, keeps limits/usage across restarts, and bills post_check independently", () => {
    const h = makeHarness();
    const scenarioId = "bud-attempt-scn";
    const ledger = makeLedger(h);
    ledger.savePolicy(makePolicy(h, {
      scenarioId,
      perAttempt: { maxTokens: 100 },
      daily: { maxTokens: 100, maxAttempts: 2 },
    }));
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-1" }).ok).toBe(true);
    expect(ledger.reserve({
      scenarioId, attemptId: "att-1", step: "diagnose", kind: "diagnosis", operationKey: "att-1:diag",
      counters: { diagnoses: 1, modelRequests: 1, tokens: 60 },
    }).ok).toBe(true);
    ledger.settle({ scenarioId, operationKey: "att-1:diag", state: "settled", actual: { diagnoses: 1, modelRequests: 1, tokens: 60 } });
    ledger.endAttempt({ scenarioId, attemptId: "att-1" });

    // Restart preserves policy limits and already-used usage (pause/resume never resets quota).
    const restarted = makeLedger(h);
    expect(restarted.getPolicy(scenarioId)).toMatchObject({ revision: 1, daily: { maxAttempts: 2, maxTokens: 100 } });
    expect(restarted.getAttemptUsage(scenarioId, "att-1").totals).toMatchObject({ attempts: 1, diagnoses: 1, tokens: 60 });
    expect(restarted.beginAttempt({ scenarioId, attemptId: "att-2" }).ok).toBe(true);
    // New attempt still shares the daily token limit.
    expect(restarted.reserve({
      scenarioId, attemptId: "att-2", step: "baseline", kind: "model_request", operationKey: "att-2:m1",
      counters: { modelRequests: 1, tokens: 41 },
    })).toMatchObject({ ok: false, reason: "limit_exceeded", scope: "daily", field: "tokens", used: 60, limit: 100 });
    expect(restarted.reserve({
      scenarioId, attemptId: "att-2", step: "baseline", kind: "model_request", operationKey: "att-2:m2",
      counters: { modelRequests: 1, tokens: 40 },
    }).ok).toBe(true);
    restarted.settle({ scenarioId, operationKey: "att-2:m2", state: "settled", actual: { modelRequests: 1, tokens: 40 } });
    restarted.endAttempt({ scenarioId, attemptId: "att-2" });
    expect(restarted.beginAttempt({ scenarioId, attemptId: "att-3" })).toMatchObject({
      ok: false, reason: "limit_exceeded", scope: "daily", field: "attempts", used: 2, limit: 2,
    });
    assertDayTotalsMatchEntries(restarted, scenarioId, utcDayFor(h.clock.now()));

    // Automated post-check is charged to the daily bucket as its own authorized entry; no implicit model call happens.
    const postScenario = "bud-post-scn";
    restarted.savePolicy(makePolicy(h, { scenarioId: postScenario, daily: { maxTokens: 100 } }));
    const kernelCallsBefore = h.kernel.callCount;
    const post = restarted.reserve({
      scenarioId: postScenario, attemptId: "att-post", step: "post_check", kind: "post_check",
      operationKey: "att-post:post_check:0", counters: { modelRequests: 1, tokens: 30 },
    });
    expect(post.ok).toBe(true);
    restarted.settle({
      scenarioId: postScenario, operationKey: "att-post:post_check:0", state: "settled",
      actual: { modelRequests: 1, tokens: 30 },
    });
    expect(restarted.getDayUsage(postScenario).totals).toMatchObject({ modelRequests: 1, tokens: 30 });
    expect(restarted.previewStart({ scenarioId: postScenario }).dailyRemaining?.tokens).toBe(70);
    expect(h.kernel.callCount).toBe(kernelCallsBefore);
    assertDayTotalsMatchEntries(restarted, postScenario, utcDayFor(h.clock.now()));
  });

  it("keeps ledger totals equal to entry details across mixed operations", () => {
    const h = makeHarness();
    const ledger = makeLedger(h);
    const scenarioId = "bud-scn";
    ledger.savePolicy(makePolicy(h));
    expect(ledger.beginAttempt({ scenarioId, attemptId: "att-mix" }).ok).toBe(true);
    const add = (key: string, kind: "diagnosis" | "reflection" | "candidate" | "suite_run", counters: Record<string, number>) => {
      const result = ledger.reserve({
        scenarioId, attemptId: "att-mix", step: key, kind, operationKey: key,
        counters,
      });
      expect(result.ok).toBe(true);
    };
    add("mix-1", "diagnosis", { diagnoses: 1, modelRequests: 1 });
    ledger.settle({ scenarioId, operationKey: "mix-1", state: "settled", actual: { diagnoses: 1, modelRequests: 1, tokens: 11, durationMs: 5 } });
    add("mix-2", "suite_run", { suiteRuns: 1, isolatedTasks: 2, modelRequests: 8 });
    ledger.settle({ scenarioId, operationKey: "mix-2", state: "settled", actual: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 3, tokens: 22, durationMs: 9 } });
    add("mix-3", "reflection", { reflections: 1, modelRequests: 1 });
    ledger.release({ scenarioId, operationKey: "mix-3" });
    add("mix-4", "candidate", { candidates: 1 });
    ledger.markUnknown({ scenarioId, operationKey: "mix-4" });
    const day = ledger.getDayUsage(scenarioId);
    expect(day.totals).toMatchObject({
      attempts: 1, diagnoses: 1, suiteRuns: 1, isolatedTasks: 2, modelRequests: 4, tokens: 33, durationMs: 14,
      reflections: 0, candidates: 1, quickRuns: 0, quickBaselineRuns: 0,
    });
    assertDayTotalsMatchEntries(ledger, scenarioId, utcDayFor(h.clock.now()));
    assertAttemptTotalsMatchEntries(ledger, scenarioId, "att-mix");
    // Aggregate equals explicit sum over entry details.
    const summed = ledger.listEntries(scenarioId).reduce(
      (total, entry) => addBudgetCounters(total, effectiveEntryCounters(entry)),
      emptyBudgetCounters(),
    );
    expect(day.totals).toEqual(summed);
  });
});
