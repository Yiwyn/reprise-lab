// M7.2 A02 — automation budget policy & ledger schemas.
import { describe, expect, it } from "vitest";
import {
  AutomationBudgetPolicySchema,
  AutomationBudgetSchema,
  AutomationDailyBudgetSchema,
  AutomationUsageSchema,
  BudgetActiveAttemptsRecordSchema,
  BudgetAttemptBudgetSchema,
  BudgetCountersSchema,
  BudgetLedgerEntrySchema,
  BudgetLedgerRecordSchema,
} from "../src/index.js";

const perAttempt = {
  maxDurationMs: 900_000,
  maxDiagnoses: 1,
  maxReflections: 1,
  maxCandidates: 1,
  maxSuiteRuns: 2,
  maxQuickRuns: 1,
  maxQuickBaselineRuns: 1,
  maxIsolatedTasks: 24,
  maxModelRequests: 48,
  maxModelRequestsPerIsolatedTask: 4,
  maxTokens: 10_000,
};

const daily = {
  maxAttempts: 3,
  maxDiagnoses: 3,
  maxReflections: 3,
  maxCandidates: 3,
  maxSuiteRuns: 6,
  maxQuickRuns: 3,
  maxQuickBaselineRuns: 3,
  maxIsolatedTasks: 72,
  maxModelRequests: 144,
  maxTokens: 20_000,
  maxDurationMs: 3_600_000,
};

const policy = {
  schemaVersion: 1,
  scenarioId: "scn-1",
  revision: 1,
  maxConcurrentAttempts: 1,
  perAttempt,
  daily,
  quickLimits: { maxSingleTaskMs: 90_000, maxReflectionMs: 45_000, maxTotalMs: 150_000 },
  tokenAccounting: "post_metered",
  providerTokenLimitVerified: false,
  updatedAt: 1_700_000_000_000,
};

describe("M7 A02 budget schemas", () => {
  it("parses a valid policy and requires explicit token limits and quick caps", () => {
    expect(AutomationBudgetPolicySchema.parse(policy).perAttempt.maxTokens).toBe(10_000);
    expect(AutomationBudgetPolicySchema.safeParse({ ...policy, perAttempt: { ...perAttempt, maxTokens: undefined } }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({ ...policy, daily: { ...daily, maxTokens: undefined } }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({ ...policy, perAttempt: { ...perAttempt, maxTokens: -1 } }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({
      ...policy,
      quickLimits: { maxSingleTaskMs: 90_001, maxReflectionMs: 45_000, maxTotalMs: 150_000 },
    }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({
      ...policy,
      quickLimits: { maxSingleTaskMs: 90_000, maxReflectionMs: 45_001, maxTotalMs: 150_000 },
    }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({
      ...policy,
      quickLimits: { maxSingleTaskMs: 90_000, maxReflectionMs: 45_000, maxTotalMs: 150_001 },
    }).success).toBe(false);
    // Hard token cap mode requires a verified provider limit.
    expect(AutomationBudgetPolicySchema.safeParse({
      ...policy, tokenAccounting: "hard_capped", providerTokenLimitVerified: false,
    }).success).toBe(false);
    expect(AutomationBudgetPolicySchema.safeParse({
      ...policy, tokenAccounting: "hard_capped", providerTokenLimitVerified: true,
    }).success).toBe(true);
    expect(AutomationBudgetPolicySchema.safeParse({ ...policy, schemaVersion: 2 }).success).toBe(false);
  });

  it("parses attempt/daily budgets, counters and ledger records with strict day/kind/state fields", () => {
    expect(BudgetAttemptBudgetSchema.parse(perAttempt)).toMatchObject({ maxIsolatedTasks: 24, maxModelRequestsPerIsolatedTask: 4 });
    expect(AutomationDailyBudgetSchema.parse(daily).maxAttempts).toBe(3);
    expect(BudgetCountersSchema.parse({}).tokens).toBe(0);
    expect(BudgetCountersSchema.safeParse({ tokens: -1 }).success).toBe(false);

    // A01 AutomationBudget/Usage accept the new optional counters for compatibility.
    expect(AutomationBudgetSchema.parse({ ...perAttempt }).maxQuickBaselineRuns).toBe(1);
    expect(AutomationUsageSchema.parse({ quickBaselineRuns: 2 }).quickBaselineRuns).toBe(2);

    const entry = BudgetLedgerEntrySchema.parse({
      schemaVersion: 1,
      entryId: "bud_0123456789abcdef",
      operationKey: "att-1:baseline:0:suite:suite_run:1",
      attemptId: "att-1",
      scenarioId: "scn-1",
      utcDay: "2027-01-01",
      kind: "suite_run",
      step: "baseline",
      state: "reserved",
      reserved: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 8 },
      reservedAt: 1_700_000_000_000,
    });
    expect(entry.usageUnknown).toBe(false);
    expect(entry.reserved.tokens).toBe(0);
    expect(BudgetLedgerEntrySchema.safeParse({ ...entry, utcDay: "2027/01/01" }).success).toBe(false);
    expect(BudgetLedgerEntrySchema.safeParse({ ...entry, kind: "unknown_kind" }).success).toBe(false);
    expect(BudgetLedgerEntrySchema.safeParse({ ...entry, state: "refunded" }).success).toBe(false);
    expect(BudgetLedgerEntrySchema.safeParse({ ...entry, schemaVersion: 2 }).success).toBe(false);
    const settled = BudgetLedgerEntrySchema.parse({
      ...entry,
      state: "settled",
      actual: { suiteRuns: 1, isolatedTasks: 2, modelRequests: 2, tokens: 25 },
      settledAt: 1_700_000_000_500,
      reasonCode: "ok",
    });
    expect(settled.actual?.tokens).toBe(25);
    const unknown = BudgetLedgerEntrySchema.parse({
      ...entry, state: "unknown", usageUnknown: true, settledAt: 1_700_000_000_600,
    });
    expect(unknown.actual).toBeUndefined();

    const record = BudgetLedgerRecordSchema.parse({
      schemaVersion: 1, scenarioId: "scn-1", utcDay: "2027-01-01", entries: [entry], updatedAt: 1_700_000_000_000,
    });
    expect(record.entries).toHaveLength(1);
    expect(BudgetLedgerRecordSchema.safeParse({ ...record, scenarioId: "" }).success).toBe(false);
    const active = BudgetActiveAttemptsRecordSchema.parse({
      schemaVersion: 1,
      scenarioId: "scn-1",
      attempts: [{ attemptId: "att-1", startedAt: 1_700_000_000_000, startedUtcDay: "2027-01-01" }],
      updatedAt: 1_700_000_000_000,
    });
    expect(active.attempts[0]?.startedUtcDay).toBe("2027-01-01");
    expect(BudgetActiveAttemptsRecordSchema.safeParse({ ...active, schemaVersion: 2 }).success).toBe(false);
  });
});
