// ---------------------------------------------------------------------------
// M7.2 A02 — automation budget ledger (per-attempt + scenario UTC day).
//
// File layout under $AGENT_HOME/evals/automation/ledger/<scenarioId>/:
//   policy.json            automation budget policy (explicit limits, token mode)
//   active.json            active attempt registrations (concurrency)
//   <YYYY-MM-DD>.json      UTC day ledger entries (reservation origin bucket)
//
// Ledger totals are always derived from entry details (effective counters):
//   reserved / unknown -> hold reserved counters (unknown keeps reservation)
//   settled / cancelled -> actual counters (absent actual = zero for a
//                          reservation cancelled before execution)
// Every mutation is synchronous read-modify-write with same-directory temp +
// rename; reads never create directories or rewrite files.
// ---------------------------------------------------------------------------
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AutomationBudgetPolicySchema,
  AutomationDailyBudgetSchema,
  BudgetActiveAttemptsRecordSchema,
  BudgetAttemptBudgetSchema,
  BudgetCountersSchema,
  BudgetLedgerEntrySchema,
  BudgetLedgerRecordSchema,
  type AutomationBudgetPolicy,
  type AutomationBudgetQuickLimits,
  type AutomationDailyBudget,
  type AutomationStep,
  type AutomationTokenAccounting,
  type BudgetActiveAttempt,
  type BudgetActiveAttemptsRecord,
  type BudgetAttemptBudget,
  type BudgetCounters,
  type BudgetEntryKind,
  type BudgetLedgerEntry,
  type BudgetLedgerEntryState,
  type BudgetLedgerRecord,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { isSafeEvalId } from "./store.js";

export const BUDGET_COUNTER_FIELDS = [
  "attempts",
  "diagnoses",
  "reflections",
  "candidates",
  "suiteRuns",
  "quickRuns",
  "quickBaselineRuns",
  "isolatedTasks",
  "modelRequests",
  "tokens",
  "durationMs",
] as const;
export type BudgetCounterField = (typeof BUDGET_COUNTER_FIELDS)[number];

const DAILY_LIMIT_FIELD: Record<BudgetCounterField, keyof AutomationDailyBudget> = {
  attempts: "maxAttempts",
  diagnoses: "maxDiagnoses",
  reflections: "maxReflections",
  candidates: "maxCandidates",
  suiteRuns: "maxSuiteRuns",
  quickRuns: "maxQuickRuns",
  quickBaselineRuns: "maxQuickBaselineRuns",
  isolatedTasks: "maxIsolatedTasks",
  modelRequests: "maxModelRequests",
  tokens: "maxTokens",
  durationMs: "maxDurationMs",
};

const ATTEMPT_LIMIT_FIELD: Partial<Record<BudgetCounterField, keyof BudgetAttemptBudget>> = {
  diagnoses: "maxDiagnoses",
  reflections: "maxReflections",
  candidates: "maxCandidates",
  suiteRuns: "maxSuiteRuns",
  quickRuns: "maxQuickRuns",
  quickBaselineRuns: "maxQuickBaselineRuns",
  isolatedTasks: "maxIsolatedTasks",
  modelRequests: "maxModelRequests",
  tokens: "maxTokens",
  durationMs: "maxDurationMs",
};

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}\.json$/;

export type BudgetDenyReason =
  | "not_configured"
  | "usage_unknown"
  | "limit_exceeded"
  | "concurrency_limit"
  | "attempt_already_started"
  | "hard_token_cap_required"
  | "operation_conflict"
  | "not_found";

export interface BudgetDenyResult {
  ok: false;
  reason: BudgetDenyReason;
  message: string;
  scope?: "daily" | "attempt";
  field?: BudgetCounterField;
  used?: number;
  limit?: number;
  requested?: number;
}

export interface BudgetReserveResultOk {
  ok: true;
  entry: BudgetLedgerEntry;
  duplicate?: boolean;
}

export type BudgetReserveResult = BudgetReserveResultOk | BudgetDenyResult;

export type BudgetCapacityResult = { ok: true } | BudgetDenyResult;

export interface BudgetSettleResult {
  ok: true;
  entry: BudgetLedgerEntry;
  duplicate: boolean;
}

export interface BudgetPreviewResult {
  scenarioId: string;
  allowed: boolean;
  reason?: BudgetDenyReason;
  message?: string;
  policyRevision?: number;
  perAttempt?: BudgetAttemptBudget;
  daily?: AutomationDailyBudget;
  quickLimits?: AutomationBudgetQuickLimits;
  dailyUsed: BudgetCounters;
  dailyRemaining?: BudgetCounters;
  activeAttempts: number;
  maxConcurrentAttempts?: number;
  tokenAccounting?: AutomationTokenAccounting;
  tokenHardCapGuaranteed: boolean;
  requireHardTokenCap: boolean;
  reuseBaselinePlan: boolean;
  planned?: BudgetCounters;
  unestimable: string[];
}

export interface PromotionBudgetState {
  scenarioId: string;
  attemptId: string;
  step: AutomationStep | "post_check";
  ordinal: number;
  quick?: boolean;
  signal?: AbortSignal;
  maxModelRequestsPerTask?: number;
  tokenReservePerModelCall?: number;
  /** Single-use reservation acquired before queuing a release post-check. */
  postCheck?: BudgetLedgerEntry;
}

export interface AutomationBudgetContextOptions extends PromotionBudgetState {
  ledger: AutomationBudgetLedger;
}

interface BudgetContextState extends PromotionBudgetState {
  ledger: AutomationBudgetLedger;
  policy: AutomationBudgetPolicy;
  startedAt: number;
  quickDeadlineAt: number | null;
  seq: Record<string, number>;
}

const contextStorage = new AsyncLocalStorage<BudgetContextState>();

function schemaParseError(issues?: Array<{ message?: string }>): string {
  return issues?.[0]?.message ?? "无效字段";
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

export function utcDayFor(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function emptyBudgetCounters(): BudgetCounters {
  return {
    attempts: 0,
    diagnoses: 0,
    reflections: 0,
    candidates: 0,
    suiteRuns: 0,
    quickRuns: 0,
    quickBaselineRuns: 0,
    isolatedTasks: 0,
    modelRequests: 0,
    tokens: 0,
    durationMs: 0,
  };
}

export function normalizeBudgetCounters(partial: Partial<BudgetCounters> = {}): BudgetCounters {
  const parsed = BudgetCountersSchema.safeParse(partial);
  if (!parsed.success) {
    throw new RuntimeError("INVALID_COMMAND", `预算计数无效：${schemaParseError(parsed.error.issues)}`);
  }
  return parsed.data;
}

export function addBudgetCounters(a: BudgetCounters, b: BudgetCounters): BudgetCounters {
  const out = emptyBudgetCounters();
  for (const field of BUDGET_COUNTER_FIELDS) out[field] = a[field] + b[field];
  return out;
}

/** Effective ledger usage for one entry; unknown/reserved entries keep their full reservation. */
export function effectiveEntryCounters(entry: BudgetLedgerEntry): BudgetCounters {
  if (entry.state === "reserved" || entry.state === "unknown") return normalizeBudgetCounters({ ...entry.reserved });
  return normalizeBudgetCounters({ ...(entry.actual ?? {}) });
}

export function entryHasUnknownUsage(entry: BudgetLedgerEntry): boolean {
  return entry.state === "unknown" || entry.usageUnknown === true;
}

function countersEqual(a: BudgetCounters, b: BudgetCounters): boolean {
  return BUDGET_COUNTER_FIELDS.every((field) => a[field] === b[field]);
}

function entryIdFor(operationKey: string): string {
  return `bud_${sha256(operationKey).slice(0, 16)}`;
}

export function createOfflinePilotAttemptBudget(
  maxTokens: number,
  overrides: Partial<BudgetAttemptBudget> = {},
): BudgetAttemptBudget {
  if (!Number.isFinite(maxTokens) || maxTokens < 0) {
    throw new RuntimeError("INVALID_COMMAND", "付费 token 预算必须显式设置且为非负数");
  }
  const parsed = BudgetAttemptBudgetSchema.safeParse({
    maxDurationMs: 900_000,
    maxDiagnoses: 1,
    maxReflections: 1,
    maxCandidates: 1,
    maxSuiteRuns: 2,
    maxQuickRuns: 1,
    maxQuickBaselineRuns: 1,
    maxIsolatedTasks: 24,
    maxModelRequests: 48,
    maxTokens,
    maxModelRequestsPerIsolatedTask: 4,
    ...overrides,
  });
  if (!parsed.success) throw new RuntimeError("INVALID_COMMAND", `单次 attempt 预算无效：${schemaParseError(parsed.error.issues)}`);
  return parsed.data;
}

export function createOfflinePilotDailyBudget(
  maxTokens: number,
  overrides: Partial<AutomationDailyBudget> = {},
): AutomationDailyBudget {
  if (!Number.isFinite(maxTokens) || maxTokens < 0) {
    throw new RuntimeError("INVALID_COMMAND", "每日付费 token 预算必须显式设置且为非负数");
  }
  const parsed = AutomationDailyBudgetSchema.safeParse({
    maxAttempts: 3,
    maxDiagnoses: 3,
    maxReflections: 3,
    maxCandidates: 3,
    maxSuiteRuns: 6,
    maxQuickRuns: 3,
    maxQuickBaselineRuns: 3,
    maxIsolatedTasks: 72,
    maxModelRequests: 144,
    maxTokens,
    maxDurationMs: 3_600_000,
    ...overrides,
  });
  if (!parsed.success) throw new RuntimeError("INVALID_COMMAND", `场景 UTC 日预算无效：${schemaParseError(parsed.error.issues)}`);
  return parsed.data;
}

export interface AutomationBudgetLedgerOptions {
  agentHome: string;
  /** Clock hook (tests / F03 harness). Defaults to Date.now. */
  now?: () => number;
}

export class AutomationBudgetLedger {
  readonly root: string;
  private readonly nowFn: () => number;

  constructor(options: AutomationBudgetLedgerOptions) {
    this.root = path.join(path.resolve(options.agentHome), "evals", "automation", "ledger");
    this.nowFn = options.now ?? (() => Date.now());
  }

  nowMs(): number {
    return this.nowFn();
  }

  private scenarioDir(scenarioId: string): string {
    if (!isSafeEvalId(scenarioId)) throw new RuntimeError("INVALID_COMMAND", "场景 ID 无效（预算账本）");
    return path.join(this.root, scenarioId);
  }

  private readRaw(file: string, label: string): unknown {
    if (!existsSync(file)) return null;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new RuntimeError("INVALID_STATE", `${label}不可读`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new RuntimeError("INVALID_STATE", `${label}损坏：JSON 无法解析`);
    }
  }

  private decode<T>(
    raw: unknown,
    schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
    label: string,
    id: string,
  ): T {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RuntimeError("INVALID_STATE", `${label}记录格式无效：${id}`);
    }
    const version = (raw as { schemaVersion?: unknown }).schemaVersion;
    if (version !== 1) throw new RuntimeError("INVALID_STATE", `${label}记录版本未知：${id}（schemaVersion=${String(version)}）`);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new RuntimeError("INVALID_STATE", `${label}记录字段无效：${id}`);
    return parsed.data;
  }

  private policyPath(scenarioId: string): string {
    return path.join(this.scenarioDir(scenarioId), "policy.json");
  }

  private activePath(scenarioId: string): string {
    return path.join(this.scenarioDir(scenarioId), "active.json");
  }

  private dayPath(scenarioId: string, utcDay: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) throw new RuntimeError("INVALID_COMMAND", "UTC 日期格式无效（YYYY-MM-DD）");
    return path.join(this.scenarioDir(scenarioId), `${utcDay}.json`);
  }

  getPolicy(scenarioId: string): AutomationBudgetPolicy | null {
    const raw = this.readRaw(this.policyPath(scenarioId), "自动化预算策略");
    if (raw === null) return null;
    const policy = this.decode(raw, AutomationBudgetPolicySchema, "自动化预算策略", scenarioId);
    if (policy.scenarioId !== scenarioId) throw new RuntimeError("INVALID_STATE", `自动化预算策略归属不一致：${scenarioId}`);
    return policy;
  }

  savePolicy(policy: AutomationBudgetPolicy): AutomationBudgetPolicy {
    const parsed = AutomationBudgetPolicySchema.safeParse(policy);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `自动化预算策略无效：${schemaParseError(parsed.error.issues)}`);
    }
    const next = parsed.data;
    this.scenarioDir(next.scenarioId);
    atomicWriteJson(this.policyPath(next.scenarioId), next);
    return next;
  }

  getActiveAttempts(scenarioId: string): BudgetActiveAttempt[] {
    const raw = this.readRaw(this.activePath(scenarioId), "自动化预算活动尝试");
    if (raw === null) return [];
    const record = this.decode(raw, BudgetActiveAttemptsRecordSchema, "自动化预算活动尝试", scenarioId);
    if (record.scenarioId !== scenarioId) throw new RuntimeError("INVALID_STATE", `自动化预算活动尝试归属不一致：${scenarioId}`);
    return record.attempts;
  }

  private saveActiveAttempts(scenarioId: string, attempts: BudgetActiveAttempt[]): void {
    const record: BudgetActiveAttemptsRecord = {
      schemaVersion: 1,
      scenarioId,
      attempts: [...attempts].sort((a, b) => a.startedAt - b.startedAt || a.attemptId.localeCompare(b.attemptId)),
      updatedAt: this.nowMs(),
    };
    atomicWriteJson(this.activePath(scenarioId), record);
  }

  listDays(scenarioId: string): string[] {
    const dir = this.scenarioDir(scenarioId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => DAY_PATTERN.test(name))
      .map((name) => name.slice(0, -".json".length))
      .sort();
  }

  private readDayRecord(scenarioId: string, utcDay: string): BudgetLedgerRecord {
    const raw = this.readRaw(this.dayPath(scenarioId, utcDay), "自动化预算账本");
    if (raw === null) {
      return { schemaVersion: 1, scenarioId, utcDay, entries: [], updatedAt: this.nowMs() };
    }
    const record = this.decode(raw, BudgetLedgerRecordSchema, "自动化预算账本", `${scenarioId}/${utcDay}`);
    if (record.scenarioId !== scenarioId || record.utcDay !== utcDay) {
      throw new RuntimeError("INVALID_STATE", `自动化预算账本归属不一致：${scenarioId}/${utcDay}`);
    }
    return record;
  }

  private writeDayRecord(record: BudgetLedgerRecord): void {
    atomicWriteJson(this.dayPath(record.scenarioId, record.utcDay), {
      ...record,
      entries: [...record.entries].sort((a, b) => a.reservedAt - b.reservedAt || a.operationKey.localeCompare(b.operationKey)),
    });
  }

  private allEntries(scenarioId: string): Array<{ day: string; entry: BudgetLedgerEntry }> {
    const out: Array<{ day: string; entry: BudgetLedgerEntry }> = [];
    for (const day of this.listDays(scenarioId)) {
      for (const entry of this.readDayRecord(scenarioId, day).entries) out.push({ day, entry });
    }
    return out;
  }

  private findEntry(scenarioId: string, operationKey: string): { day: string; record: BudgetLedgerRecord; index: number; entry: BudgetLedgerEntry } | null {
    for (const day of this.listDays(scenarioId)) {
      const record = this.readDayRecord(scenarioId, day);
      const index = record.entries.findIndex((entry) => entry.operationKey === operationKey);
      if (index >= 0) return { day, record, index, entry: record.entries[index]! };
    }
    return null;
  }

  effectiveTotals(entries: BudgetLedgerEntry[]): BudgetCounters {
    let totals = emptyBudgetCounters();
    for (const entry of entries) totals = addBudgetCounters(totals, effectiveEntryCounters(entry));
    return totals;
  }

  getDayUsage(scenarioId: string, utcDay = utcDayFor(this.nowMs())): {
    scenarioId: string;
    utcDay: string;
    totals: BudgetCounters;
    entries: BudgetLedgerEntry[];
    unknownUsage: boolean;
  } {
    const record = this.readDayRecord(scenarioId, utcDay);
    return {
      scenarioId,
      utcDay,
      totals: this.effectiveTotals(record.entries),
      entries: record.entries,
      unknownUsage: record.entries.some(entryHasUnknownUsage),
    };
  }

  getAttemptUsage(scenarioId: string, attemptId: string): {
    scenarioId: string;
    attemptId: string;
    totals: BudgetCounters;
    entries: BudgetLedgerEntry[];
    unknownUsage: boolean;
  } {
    const entries = this.allEntries(scenarioId).filter((item) => item.entry.attemptId === attemptId).map((item) => item.entry);
    return {
      scenarioId,
      attemptId,
      totals: this.effectiveTotals(entries),
      entries,
      unknownUsage: entries.some(entryHasUnknownUsage),
    };
  }

  listEntries(scenarioId: string): BudgetLedgerEntry[] {
    return this.allEntries(scenarioId).map((item) => item.entry);
  }

  private checkLimits(
    requested: BudgetCounters,
    dailyUsed: BudgetCounters,
    attemptUsed: BudgetCounters,
    daily: AutomationDailyBudget,
    perAttempt: BudgetAttemptBudget,
  ): BudgetDenyResult | null {
    for (const field of BUDGET_COUNTER_FIELDS) {
      const limit = daily[DAILY_LIMIT_FIELD[field]];
      if (dailyUsed[field] + requested[field] > limit) {
        return {
          ok: false,
          reason: "limit_exceeded",
          scope: "daily",
          field,
          used: dailyUsed[field],
          limit,
          requested: requested[field],
          message: `场景 UTC 日预算不足：${field} 已用 ${dailyUsed[field]}，申请 ${requested[field]}，上限 ${limit}`,
        };
      }
      if (field === "tokens" && requested.modelRequests > 0 && requested.tokens === 0 && dailyUsed.tokens >= limit) {
        return {
          ok: false,
          reason: "limit_exceeded",
          scope: "daily",
          field: "tokens",
          used: dailyUsed.tokens,
          limit,
          requested: 0,
          message: `场景 UTC 日 token 预算已用尽（${dailyUsed.tokens}/${limit}），不再发起模型调用`,
        };
      }
      if (field === "durationMs" && dailyUsed.durationMs >= limit) {
        return {
          ok: false,
          reason: "limit_exceeded",
          scope: "daily",
          field: "durationMs",
          used: dailyUsed.durationMs,
          limit,
          requested: requested.durationMs,
          message: `场景 UTC 日时长预算已用尽（${dailyUsed.durationMs}/${limit}ms），不再发起新动作`,
        };
      }
    }
    for (const field of BUDGET_COUNTER_FIELDS) {
      const limitField = ATTEMPT_LIMIT_FIELD[field];
      if (!limitField) continue;
      const limit = perAttempt[limitField];
      if (attemptUsed[field] + requested[field] > limit) {
        return {
          ok: false,
          reason: "limit_exceeded",
          scope: "attempt",
          field,
          used: attemptUsed[field],
          limit,
          requested: requested[field],
          message: `单次 attempt 预算不足：${field} 已用 ${attemptUsed[field]}，申请 ${requested[field]}，上限 ${limit}`,
        };
      }
      if (field === "tokens" && requested.modelRequests > 0 && requested.tokens === 0 && attemptUsed.tokens >= limit) {
        return {
          ok: false,
          reason: "limit_exceeded",
          scope: "attempt",
          field: "tokens",
          used: attemptUsed.tokens,
          limit,
          requested: 0,
          message: `单次 attempt token 预算已用尽（${attemptUsed.tokens}/${limit}），不再发起模型调用`,
        };
      }
      if (field === "durationMs" && attemptUsed.durationMs >= limit) {
        return {
          ok: false,
          reason: "limit_exceeded",
          scope: "attempt",
          field: "durationMs",
          used: attemptUsed.durationMs,
          limit,
          requested: requested.durationMs,
          message: `单次 attempt 时长预算已用尽（${attemptUsed.durationMs}/${limit}ms），不再发起新动作`,
        };
      }
    }
    return null;
  }

  /**
   * Reserve one billable action. Synchronous, authoritative read-modify-write so two concurrent
   * callers in the same process serialize and cannot both take the last unit.
   */
  reserve(input: {
    scenarioId: string;
    attemptId: string;
    step: string;
    kind: BudgetEntryKind;
    operationKey: string;
    counters: Partial<BudgetCounters>;
  }): BudgetReserveResult {
    if (!isSafeEvalId(input.attemptId)) throw new RuntimeError("INVALID_COMMAND", "attempt ID 无效（预算账本）");
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/.test(input.operationKey)) {
      throw new RuntimeError("INVALID_COMMAND", "预算操作键无效");
    }
    const requested = normalizeBudgetCounters(input.counters);
    const policy = this.getPolicy(input.scenarioId);
    if (!policy) {
      return { ok: false, reason: "not_configured", message: `场景 ${input.scenarioId} 未配置自动化预算策略（付费 token 上限必须显式设置）` };
    }
    const now = this.nowMs();
    const utcDay = utcDayFor(now);
    const existing = this.findEntry(input.scenarioId, input.operationKey);
    if (existing) {
      const same = existing.entry.attemptId === input.attemptId &&
        existing.entry.kind === input.kind &&
        existing.entry.step === input.step &&
        countersEqual(existing.entry.reserved, requested);
      if (!same) throw new RuntimeError("INVALID_STATE", `预算操作键冲突：${input.operationKey} 已用于其他预留内容`);
      return { ok: true, entry: existing.entry, duplicate: true };
    }
    const dayRecord = this.readDayRecord(input.scenarioId, utcDay);
    const all = this.allEntries(input.scenarioId);
    if (dayRecord.entries.some(entryHasUnknownUsage) || all.some((item) => item.entry.attemptId === input.attemptId && entryHasUnknownUsage(item.entry))) {
      return { ok: false, reason: "usage_unknown", message: "存在用量未知的预留，已暂停后续调用，需人工对账" };
    }
    const dayUsed = this.effectiveTotals(dayRecord.entries);
    const attemptUsed = this.effectiveTotals(all.filter((item) => item.entry.attemptId === input.attemptId).map((item) => item.entry));
    const denied = this.checkLimits(requested, dayUsed, attemptUsed, policy.daily, policy.perAttempt);
    if (denied) return denied;
    const entry = BudgetLedgerEntrySchema.parse({
      schemaVersion: 1,
      entryId: entryIdFor(input.operationKey),
      operationKey: input.operationKey,
      attemptId: input.attemptId,
      scenarioId: input.scenarioId,
      utcDay,
      kind: input.kind,
      step: input.step,
      state: "reserved",
      reserved: requested,
      usageUnknown: false,
      reservedAt: now,
    });
    dayRecord.entries.push(entry);
    dayRecord.updatedAt = now;
    this.writeDayRecord(dayRecord);
    return { ok: true, entry };
  }

  /**
   * Dry-run capacity check (no mutation): verifies a planned billable action against the
   * authoritative attempt/day ledger, including unknown-usage blocking and token/duration
   * exhaustion boundaries. Used by the coordinator before scheduling a step.
   */
  checkCapacity(input: {
    scenarioId: string;
    attemptId: string;
    counters?: Partial<BudgetCounters>;
  }): BudgetCapacityResult {
    const requested = normalizeBudgetCounters(input.counters ?? {});
    const policy = this.getPolicy(input.scenarioId);
    if (!policy) {
      return { ok: false, reason: "not_configured", message: `场景 ${input.scenarioId} 未配置自动化预算策略` };
    }
    const utcDay = utcDayFor(this.nowMs());
    const dayRecord = this.readDayRecord(input.scenarioId, utcDay);
    const all = this.allEntries(input.scenarioId);
    if (
      dayRecord.entries.some(entryHasUnknownUsage) ||
      all.some((item) => item.entry.attemptId === input.attemptId && entryHasUnknownUsage(item.entry))
    ) {
      return { ok: false, reason: "usage_unknown", message: "存在用量未知的预留，已暂停后续调用，需人工对账" };
    }
    const dayUsed = this.effectiveTotals(dayRecord.entries);
    const attemptUsed = this.effectiveTotals(
      all.filter((item) => item.entry.attemptId === input.attemptId).map((item) => item.entry),
    );
    const denied = this.checkLimits(requested, dayUsed, attemptUsed, policy.daily, policy.perAttempt);
    return denied ?? { ok: true };
  }

  /**
   * Settle one reservation exactly once. Settlement always updates the entry's original
   * reservation UTC day bucket. Duplicate identical callbacks are no-ops.
   */
  settle(input: {
    scenarioId: string;
    operationKey: string;
    state: Extract<BudgetLedgerEntryState, "settled" | "cancelled" | "unknown">;
    actual?: Partial<BudgetCounters>;
    usageUnknown?: boolean;
    reasonCode?: string;
  }): BudgetSettleResult {
    const found = this.findEntry(input.scenarioId, input.operationKey);
    if (!found) throw new RuntimeError("NOT_FOUND", `预算预留不存在：${input.operationKey}`);
    const now = this.nowMs();
    const usageUnknown = input.usageUnknown === true || input.state === "unknown";
    const normalizedState: BudgetLedgerEntryState = usageUnknown ? "unknown" : input.state;
    if (normalizedState === "settled" && input.actual === undefined) {
      throw new RuntimeError("INVALID_COMMAND", "预算结算必须提供实际用量");
    }
    const actual = input.actual !== undefined ? normalizeBudgetCounters(input.actual) : undefined;
    const existing = found.entry;
    if (existing.state !== "reserved") {
      const same = existing.state === normalizedState &&
        Boolean(existing.usageUnknown) === usageUnknown &&
        stableJson(existing.actual ?? null) === stableJson(actual ?? null);
      if (same) return { ok: true, entry: existing, duplicate: true };
      throw new RuntimeError("INVALID_STATE", `预算预留已结算，不能重复结算：${input.operationKey}`);
    }
    const updated: BudgetLedgerEntry = BudgetLedgerEntrySchema.parse({
      ...existing,
      state: normalizedState,
      ...(actual !== undefined ? { actual } : {}),
      usageUnknown,
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      settledAt: now,
    });
    found.record.entries[found.index] = updated;
    found.record.updatedAt = now;
    this.writeDayRecord(found.record);
    return { ok: true, entry: updated, duplicate: false };
  }

  /** Release a reservation cancelled before execution (queued cancel: zero consumption). */
  release(input: { scenarioId: string; operationKey: string; reasonCode?: string }): BudgetSettleResult {
    return this.settle({
      scenarioId: input.scenarioId,
      operationKey: input.operationKey,
      state: "cancelled",
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    });
  }

  /** Mark an unsettled reservation (e.g. after crash/interrupted request) as usage_unknown. */
  markUnknown(input: { scenarioId: string; operationKey: string; reasonCode?: string; actual?: Partial<BudgetCounters> }): BudgetSettleResult {
    return this.settle({
      scenarioId: input.scenarioId,
      operationKey: input.operationKey,
      state: "unknown",
      usageUnknown: true,
      ...(input.actual !== undefined ? { actual: input.actual } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    });
  }

  /** Explicit manual reconciliation of an unknown entry once actual usage becomes known. */
  reconcileUnknown(input: {
    scenarioId: string;
    operationKey: string;
    actual: Partial<BudgetCounters>;
    reasonCode?: string;
  }): BudgetSettleResult {
    const found = this.findEntry(input.scenarioId, input.operationKey);
    if (!found) throw new RuntimeError("NOT_FOUND", `预算预留不存在：${input.operationKey}`);
    const existing = found.entry;
    const actual = normalizeBudgetCounters(input.actual);
    if (existing.state !== "unknown") {
      if (existing.state === "settled" && !existing.usageUnknown && stableJson(existing.actual ?? null) === stableJson(actual)) {
        return { ok: true, entry: existing, duplicate: true };
      }
      throw new RuntimeError("INVALID_STATE", `仅可对账 usage_unknown 条目：${input.operationKey}`);
    }
    const now = this.nowMs();
    const updated: BudgetLedgerEntry = BudgetLedgerEntrySchema.parse({
      ...existing,
      state: "settled",
      actual,
      usageUnknown: false,
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      settledAt: now,
    });
    found.record.entries[found.index] = updated;
    found.record.updatedAt = now;
    this.writeDayRecord(found.record);
    return { ok: true, entry: updated, duplicate: false };
  }

  /** List reservations left in reserved state (crash recovery candidates). */
  listUnsettled(scenarioId: string): BudgetLedgerEntry[] {
    return this.listEntries(scenarioId).filter((entry) => entry.state === "reserved");
  }

  /** Preview limits, remaining daily budget, reuse plan, and unestimable items before starting. */
  previewStart(input: {
    scenarioId: string;
    planned?: Partial<BudgetCounters>;
    requireHardTokenCap?: boolean;
    reuseBaseline?: boolean;
    unestimable?: string[];
  }): BudgetPreviewResult {
    const policy = this.getPolicy(input.scenarioId);
    const active = this.getActiveAttempts(input.scenarioId);
    const now = this.nowMs();
    const dayUsage = this.getDayUsage(input.scenarioId, utcDayFor(now));
    const requireHardTokenCap = input.requireHardTokenCap === true;
    const base: BudgetPreviewResult = {
      scenarioId: input.scenarioId,
      allowed: true,
      dailyUsed: dayUsage.totals,
      activeAttempts: active.length,
      tokenHardCapGuaranteed: false,
      requireHardTokenCap,
      reuseBaselinePlan: input.reuseBaseline === true,
      ...(input.planned ? { planned: normalizeBudgetCounters(input.planned) } : {}),
      unestimable: [...(input.unestimable ?? [])],
    };
    if (!policy) {
      return { ...base, allowed: false, reason: "not_configured", message: `场景 ${input.scenarioId} 未配置自动化预算策略`, unestimable: [...base.unestimable, "所有计费上限（未配置）"] };
    }
    const guaranteed = policy.tokenAccounting === "hard_capped" && policy.providerTokenLimitVerified;
    const dailyRemaining = emptyBudgetCounters();
    for (const field of BUDGET_COUNTER_FIELDS) {
      const limit = policy.daily[DAILY_LIMIT_FIELD[field]];
      dailyRemaining[field] = Math.max(0, limit - dayUsage.totals[field]);
    }
    const unestimable = [...base.unestimable];
    if (!guaranteed) unestimable.push("tokens（事后计量，无法保证硬封顶）");
    const result: BudgetPreviewResult = {
      ...base,
      policyRevision: policy.revision,
      perAttempt: policy.perAttempt,
      daily: policy.daily,
      quickLimits: policy.quickLimits,
      dailyRemaining,
      maxConcurrentAttempts: policy.maxConcurrentAttempts,
      tokenAccounting: policy.tokenAccounting,
      tokenHardCapGuaranteed: guaranteed,
      unestimable,
    };
    if (requireHardTokenCap && !guaranteed) {
      return { ...result, allowed: false, reason: "hard_token_cap_required", message: "要求 token 硬上限，但当前仅事后计量或提供方限额未验证，拒绝启动无人值守自动推进" };
    }
    if (dayUsage.unknownUsage) {
      return { ...result, allowed: false, reason: "usage_unknown", message: "存在用量未知的预留，需人工对账后才能继续" };
    }
    if (active.length >= policy.maxConcurrentAttempts) {
      return { ...result, allowed: false, reason: "concurrency_limit", message: `场景已有 ${active.length} 个活动自动尝试（上限 ${policy.maxConcurrentAttempts}）` };
    }
    if (input.planned) {
      const planned = normalizeBudgetCounters(input.planned);
      const denied = this.checkLimits(planned, dayUsage.totals, emptyBudgetCounters(), policy.daily, policy.perAttempt);
      if (denied) return { ...result, allowed: false, reason: denied.reason, message: denied.message };
    }
    return result;
  }

  /** Reserve/register attempt start: enforces concurrency, explicit daily attempt quota, and token cap policy. */
  beginAttempt(input: {
    scenarioId: string;
    attemptId: string;
    requireHardTokenCap?: boolean;
  }): { ok: true; entry: BudgetLedgerEntry; activeAttempts: number; duplicate?: boolean } | BudgetDenyResult {
    if (!isSafeEvalId(input.attemptId)) throw new RuntimeError("INVALID_COMMAND", "attempt ID 无效");
    const policy = this.getPolicy(input.scenarioId);
    if (!policy) return { ok: false, reason: "not_configured", message: `场景 ${input.scenarioId} 未配置自动化预算策略` };
    if (input.requireHardTokenCap === true && !(policy.tokenAccounting === "hard_capped" && policy.providerTokenLimitVerified)) {
      return { ok: false, reason: "hard_token_cap_required", message: "要求 token 硬上限，但当前仅事后计量或提供方限额未验证，拒绝启动" };
    }
    const active = this.getActiveAttempts(input.scenarioId);
    if (active.some((item) => item.attemptId === input.attemptId)) {
      const existing = this.findEntry(input.scenarioId, `${input.attemptId}:attempt:start`);
      if (existing) return { ok: true, entry: existing.entry, activeAttempts: active.length, duplicate: true };
      return { ok: false, reason: "attempt_already_started", message: "attempt 已登记为活动状态" };
    }
    if (active.length >= policy.maxConcurrentAttempts) {
      return {
        ok: false,
        reason: "concurrency_limit",
        message: `场景 ${input.scenarioId} 已有 ${active.length} 个活动自动尝试（上限 ${policy.maxConcurrentAttempts}）`,
      };
    }
    const operationKey = `${input.attemptId}:attempt:start`;
    const existing = this.findEntry(input.scenarioId, operationKey);
    if (existing) {
      return { ok: false, reason: "attempt_already_started", message: "该 attempt 已使用过启动额度；新 attempt 需新 ID" };
    }
    const reservation = this.reserve({
      scenarioId: input.scenarioId,
      attemptId: input.attemptId,
      step: "start",
      kind: "attempt_start",
      operationKey,
      counters: { attempts: 1 },
    });
    if (!reservation.ok) return reservation;
    const settled = this.settle({
      scenarioId: input.scenarioId,
      operationKey,
      state: "settled",
      actual: { attempts: 1 },
    });
    const record: BudgetActiveAttempt = {
      attemptId: input.attemptId,
      startedAt: this.nowMs(),
      startedUtcDay: utcDayFor(this.nowMs()),
    };
    const next = [...active, record];
    this.saveActiveAttempts(input.scenarioId, next);
    return { ok: true, entry: settled.entry, activeAttempts: next.length };
  }

  endAttempt(input: { scenarioId: string; attemptId: string }): { activeAttempts: number } {
    const active = this.getActiveAttempts(input.scenarioId);
    const next = active.filter((item) => item.attemptId !== input.attemptId);
    if (next.length !== active.length) this.saveActiveAttempts(input.scenarioId, next);
    return { activeAttempts: next.length };
  }
}

// ---------------------------------------------------------------------------
// Context plumbing for EvalCenter billable seams (completeModelText /
// executeSuiteRun / candidate generation). Manual flows without a context are
// untouched; A03 wraps automation executions with these helpers.
// ---------------------------------------------------------------------------
function currentContext(): BudgetContextState | null {
  return contextStorage.getStore() ?? null;
}

function nextSubSeq(ctx: BudgetContextState, name: string): number {
  const next = (ctx.seq[name] ?? 0) + 1;
  ctx.seq[name] = next;
  return next;
}

function baseOperationKey(ctx: BudgetContextState): string {
  return `${ctx.attemptId}:${ctx.step}:${ctx.ordinal}`;
}

function activeBudgetSignal(ctx: BudgetContextState): AbortSignal | undefined {
  return ctx.signal;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RuntimeError("INVALID_STATE", "自动推进已取消，停止发起计费动作");
}

/** Remaining wall-clock budget for the attempt and (in quick mode) the quick step total. */
function remainingBudgetMs(ctx: BudgetContextState, extraElapsedMs = 0): number {
  const now = ctx.ledger.nowMs();
  const attemptUsage = ctx.ledger.getAttemptUsage(ctx.scenarioId, ctx.attemptId);
  const attemptLeft = ctx.policy.perAttempt.maxDurationMs - attemptUsage.totals.durationMs - Math.max(0, extraElapsedMs);
  let left = attemptLeft;
  if (ctx.quickDeadlineAt !== null) left = Math.min(left, ctx.quickDeadlineAt - now);
  return left;
}

export function withAutomationBudgetContext<T>(
  options: AutomationBudgetContextOptions,
  fn: () => Promise<T> | T,
): Promise<T> {
  const policy = options.ledger.getPolicy(options.scenarioId);
  if (!policy) {
    return Promise.reject(new RuntimeError(
      "INVALID_STATE",
      `场景 ${options.scenarioId} 未配置自动化预算策略；付费 token 上限必须显式设置，禁止无人值守消费`,
    ));
  }
  const now = options.ledger.nowMs();
  const quick = options.quick ?? options.step === "quick";
  const state: BudgetContextState = {
    ...options,
    policy,
    quick,
    startedAt: now,
    quickDeadlineAt: quick ? now + policy.quickLimits.maxTotalMs : null,
    seq: {},
  };
  return contextStorage.run(state, async () => fn());
}

export function getAutomationBudgetContext(): Readonly<{
  scenarioId: string;
  attemptId: string;
  step: AutomationStep | "post_check";
  ordinal: number;
  quick: boolean;
  policy: AutomationBudgetPolicy;
}> | null {
  const ctx = currentContext();
  if (!ctx) return null;
  return {
    scenarioId: ctx.scenarioId,
    attemptId: ctx.attemptId,
    step: ctx.step,
    ordinal: ctx.ordinal,
    quick: ctx.quick === true,
    policy: ctx.policy,
  };
}

/**
 * Effective timeout for a model call under an active budget context, applying
 * quick-step caps (reflection <= 45s, quick total <= 150s) and attempt wallclock
 * only as tightening (never extending a caller-provided timeout).
 */
export function budgetModelTimeoutMs(
  timeoutMs: number,
  kind: "diagnosis" | "reflection" | "other" = "other",
  extraElapsedMs = 0,
): number {
  const ctx = currentContext();
  if (!ctx) return timeoutMs;
  assertNotAborted(activeBudgetSignal(ctx));
  const remaining = remainingBudgetMs(ctx, extraElapsedMs);
  if (remaining <= 0) throw new RuntimeError("INVALID_STATE", "自动推进预算已耗尽（时长上限或快速验证总时限），停止发起模型调用");
  let capped = timeoutMs;
  if (ctx.quick || ctx.step === "quick") {
    capped = Math.min(capped, ctx.policy.quickLimits.maxTotalMs);
    if (kind === "reflection") capped = Math.min(capped, ctx.policy.quickLimits.maxReflectionMs);
  }
  capped = Math.min(capped, remaining);
  return Math.max(1, Math.floor(capped));
}

/**
 * Effective per-task timeout under an active budget context. Quick single-task
 * runs are capped at 90s, and never exceed the quick total / attempt remaining.
 */
export function budgetTaskTimeoutMs(
  requestedTimeoutMs: number | undefined,
  kind: "suite" | "quick" | "quick_baseline" = "suite",
  extraElapsedMs = 0,
): number {
  const ctx = currentContext();
  const base = requestedTimeoutMs ?? 180_000;
  if (!ctx) return base;
  assertNotAborted(activeBudgetSignal(ctx));
  const remaining = remainingBudgetMs(ctx, extraElapsedMs);
  if (remaining <= 0) throw new RuntimeError("INVALID_STATE", "自动推进预算已耗尽（时长上限），停止发起任务");
  let capped = base;
  if (ctx.quick || ctx.step === "quick" || kind !== "suite") {
    capped = Math.min(capped, ctx.policy.quickLimits.maxSingleTaskMs);
  }
  capped = Math.min(capped, remaining);
  return Math.max(1, Math.floor(capped));
}

export function budgetQuickDeadlineAt(): number | null {
  return currentContext()?.quickDeadlineAt ?? null;
}

export function budgetIsQuickContext(): boolean {
  const ctx = currentContext();
  return ctx ? ctx.quick === true || ctx.step === "quick" : false;
}

export interface BudgetModelReservation {
  ledger: AutomationBudgetLedger;
  scenarioId: string;
  attemptId: string;
  operationKey: string;
  kind: "diagnosis" | "reflection" | "other";
  entry: BudgetLedgerEntry;
}

/** Reserve one model text call (diagnosis/reflection/other) before sending it. */
export function reserveBudgetModelCall(
  kind: "diagnosis" | "reflection" | "other",
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): BudgetModelReservation | null {
  const ctx = currentContext();
  if (!ctx) return null;
  assertNotAborted(options.signal ?? activeBudgetSignal(ctx));
  const remaining = remainingBudgetMs(ctx);
  if (remaining <= 0) throw new RuntimeError("INVALID_STATE", "自动推进预算已耗尽（时长上限），停止发起模型调用");
  const seq = nextSubSeq(ctx, `model:${kind}:${options.timeoutMs ?? "default"}`);
  const operationKey = `${baseOperationKey(ctx)}:model:${kind}:${seq}`;
  const counters: Partial<BudgetCounters> = { modelRequests: 1 };
  if (kind === "diagnosis") counters.diagnoses = 1;
  if (kind === "reflection") counters.reflections = 1;
  if (ctx.tokenReservePerModelCall !== undefined && ctx.tokenReservePerModelCall > 0) {
    counters.tokens = ctx.tokenReservePerModelCall;
  }
  const result = ctx.ledger.reserve({
    scenarioId: ctx.scenarioId,
    attemptId: ctx.attemptId,
    step: ctx.step,
    kind: kind === "diagnosis" ? "diagnosis" : kind === "reflection" ? "reflection" : "model_request",
    operationKey,
    counters,
  });
  if (!result.ok) {
    throw new RuntimeError("INVALID_STATE", result.message);
  }
  if (result.duplicate && result.entry.state !== "reserved") {
    throw new RuntimeError("INVALID_STATE", `预算操作已完成，拒绝重复执行：${operationKey}`);
  }
  return {
    ledger: ctx.ledger,
    scenarioId: ctx.scenarioId,
    attemptId: ctx.attemptId,
    operationKey,
    kind,
    entry: result.entry,
  };
}

/** Settle a model call with actual counts/tokens; missing token usage never becomes zero. */
export function settleBudgetModelCall(
  reservation: BudgetModelReservation | null,
  outcome: {
    result?: { usage?: { totalTokens?: number } | null; stopReason?: string; error?: string; modelRequests?: number } | null;
    error?: unknown;
    aborted?: boolean;
    durationMs: number;
  },
): BudgetLedgerEntry | null {
  if (!reservation) return null;
  const reserved = reservation.entry.reserved;
  const result = outcome.result ?? null;
  const tokensKnown = result?.usage?.totalTokens !== undefined && result.usage.totalTokens !== null &&
    Number.isFinite(result.usage.totalTokens);
  const actualRequests = result?.modelRequests !== undefined && result.modelRequests >= 0
    ? result.modelRequests
    : result === null && outcome.error !== undefined && !outcome.aborted
      ? 0
      : reserved.modelRequests;
  const baseActual: Partial<BudgetCounters> = {
    diagnoses: reserved.diagnoses,
    reflections: reserved.reflections,
    modelRequests: actualRequests,
    durationMs: Math.max(0, Math.round(outcome.durationMs)),
  };
  const aborted = outcome.aborted === true || result?.stopReason === "aborted";
  if (!tokensKnown) {
    // Unknown token usage retains the full reservation and blocks subsequent calls.
    const settled = reservation.ledger.settle({
      scenarioId: reservation.scenarioId,
      operationKey: reservation.operationKey,
      state: "unknown",
      usageUnknown: true,
      reasonCode: aborted ? "cancelled_usage_unknown" : "usage_missing",
    });
    return settled.entry;
  }
  const actual = normalizeBudgetCounters({ ...baseActual, tokens: result?.usage?.totalTokens ?? 0 });
  const settled = reservation.ledger.settle({
    scenarioId: reservation.scenarioId,
    operationKey: reservation.operationKey,
    state: aborted ? "cancelled" : "settled",
    actual,
    reasonCode: aborted
      ? "cancelled"
      : outcome.error !== undefined || result?.error
        ? "model_error"
        : result?.stopReason !== "completed"
          ? `stop_${result?.stopReason ?? "unknown"}`
          : undefined,
  });
  return settled.entry;
}

export interface BudgetSuiteReservation {
  ledger: AutomationBudgetLedger;
  scenarioId: string;
  attemptId: string;
  operationKey: string;
  kind: "suite_run" | "quick_run" | "quick_baseline";
  taskCount: number;
  perTaskRequestUpperBound: number;
  entry: BudgetLedgerEntry;
}

/** Reserve a suite / quick / quick-baseline execution before its first task starts. */
export function reserveBudgetSuiteRun(
  kind: "suite_run" | "quick_run" | "quick_baseline",
  taskCount: number,
  options: { signal?: AbortSignal } = {},
): BudgetSuiteReservation | null {
  const ctx = currentContext();
  if (!ctx) return null;
  assertNotAborted(options.signal ?? activeBudgetSignal(ctx));
  const remaining = remainingBudgetMs(ctx);
  if (remaining <= 0) throw new RuntimeError("INVALID_STATE", "自动推进预算已耗尽（时长上限），停止发起套件执行");
  if (!Number.isInteger(taskCount) || taskCount <= 0) {
    throw new RuntimeError("INVALID_COMMAND", "预算预留需要正整数任务数");
  }
  const upper = ctx.maxModelRequestsPerTask ?? ctx.policy.perAttempt.maxModelRequestsPerIsolatedTask;
  if (!Number.isInteger(upper) || upper <= 0) {
    throw new RuntimeError("INVALID_COMMAND", "单任务模型请求上界无效");
  }
  if (ctx.step === "post_check") {
    const entry = ctx.postCheck;
    if (!entry || kind !== "suite_run" || entry.kind !== "post_check" || entry.state !== "reserved" ||
        entry.scenarioId !== ctx.scenarioId || entry.attemptId !== ctx.attemptId ||
        entry.reserved.isolatedTasks !== taskCount || entry.reserved.modelRequests !== taskCount * upper) {
      throw new RuntimeError("INVALID_STATE", "复测预算预留与当前套件不匹配，请重新确认");
    }
    // The regular suite runner owns continuation checks and settlement from here on.
    delete ctx.postCheck;
    return {
      ledger: ctx.ledger, scenarioId: ctx.scenarioId, attemptId: ctx.attemptId,
      operationKey: entry.operationKey, kind, taskCount, perTaskRequestUpperBound: upper, entry,
    };
  }
  const seq = nextSubSeq(ctx, `suite:${kind}`);
  const operationKey = `${baseOperationKey(ctx)}:suite:${kind}:${seq}`;
  const counters: Partial<BudgetCounters> = {
    isolatedTasks: taskCount,
    modelRequests: taskCount * upper,
  };
  if (kind === "suite_run") counters.suiteRuns = 1;
  if (kind === "quick_run") counters.quickRuns = 1;
  if (kind === "quick_baseline") counters.quickBaselineRuns = 1;
  const result = ctx.ledger.reserve({
    scenarioId: ctx.scenarioId,
    attemptId: ctx.attemptId,
    step: ctx.step,
    kind,
    operationKey,
    counters,
  });
  if (!result.ok) throw new RuntimeError("INVALID_STATE", result.message);
  if (result.duplicate && result.entry.state !== "reserved") {
    throw new RuntimeError("INVALID_STATE", `预算操作已完成，拒绝重复执行：${operationKey}`);
  }
  return {
    ledger: ctx.ledger,
    scenarioId: ctx.scenarioId,
    attemptId: ctx.attemptId,
    operationKey,
    kind,
    taskCount,
    perTaskRequestUpperBound: upper,
    entry: result.entry,
  };
}

/** Settle a suite reservation with actual tasks/requests/tokens; failures/cancels keep actual usage. */
export function settleBudgetSuiteRun(
  reservation: BudgetSuiteReservation | null,
  outcome: {
    startedTasks: number;
    modelRequests: number;
    tokensKnown: boolean;
    tokens?: number;
    durationMs: number;
    aborted?: boolean;
    failed?: boolean;
    reasonCode?: string;
    zeroUsage?: boolean;
  },
): BudgetLedgerEntry | null {
  if (!reservation) return null;
  const reserved = reservation.entry.reserved;
  if (outcome.zeroUsage === true) {
    // A reservation cancelled/rejected before any task ran returns all quota (zero consumption).
    const settled = reservation.ledger.settle({
      scenarioId: reservation.scenarioId,
      operationKey: reservation.operationKey,
      state: outcome.aborted ? "cancelled" : "settled",
      actual: emptyBudgetCounters(),
      reasonCode: outcome.reasonCode ?? (outcome.aborted ? "cancelled_before_start" : "failed_before_start"),
    });
    return settled.entry;
  }
  if (!outcome.tokensKnown) {
    const settled = reservation.ledger.settle({
      scenarioId: reservation.scenarioId,
      operationKey: reservation.operationKey,
      state: "unknown",
      usageUnknown: true,
      reasonCode: outcome.reasonCode ?? "usage_missing",
    });
    return settled.entry;
  }
  const actual: BudgetCounters = {
    ...emptyBudgetCounters(),
    suiteRuns: reserved.suiteRuns,
    quickRuns: reserved.quickRuns,
    quickBaselineRuns: reserved.quickBaselineRuns,
    isolatedTasks: Math.max(0, outcome.startedTasks),
    modelRequests: Math.max(0, outcome.modelRequests),
    tokens: Math.max(0, outcome.tokens ?? 0),
    durationMs: Math.max(0, Math.round(outcome.durationMs)),
  };
  const settled = reservation.ledger.settle({
    scenarioId: reservation.scenarioId,
    operationKey: reservation.operationKey,
    state: outcome.aborted ? "cancelled" : "settled",
    actual,
    reasonCode: outcome.reasonCode ?? (outcome.aborted ? "cancelled" : outcome.failed ? "failed" : undefined),
  });
  return settled.entry;
}

export interface BudgetCandidateReservation {
  ledger: AutomationBudgetLedger;
  scenarioId: string;
  attemptId: string;
  operationKey: string;
  entry: BudgetLedgerEntry;
}

/** Reserve one candidate generation proposal action. */
export function reserveBudgetCandidate(): BudgetCandidateReservation | null {
  const ctx = currentContext();
  if (!ctx) return null;
  assertNotAborted(activeBudgetSignal(ctx));
  const remaining = remainingBudgetMs(ctx);
  if (remaining <= 0) throw new RuntimeError("INVALID_STATE", "自动推进预算已耗尽（时长上限），停止生成候选");
  const seq = nextSubSeq(ctx, "candidate");
  const operationKey = `${baseOperationKey(ctx)}:candidate:${seq}`;
  const result = ctx.ledger.reserve({
    scenarioId: ctx.scenarioId,
    attemptId: ctx.attemptId,
    step: ctx.step,
    kind: "candidate",
    operationKey,
    counters: { candidates: 1 },
  });
  if (!result.ok) throw new RuntimeError("INVALID_STATE", result.message);
  if (result.duplicate && result.entry.state !== "reserved") {
    throw new RuntimeError("INVALID_STATE", `预算操作已完成，拒绝重复执行：${operationKey}`);
  }
  return { ledger: ctx.ledger, scenarioId: ctx.scenarioId, attemptId: ctx.attemptId, operationKey, entry: result.entry };
}

export function settleBudgetCandidate(
  reservation: BudgetCandidateReservation | null,
  outcome: { created: boolean; aborted?: boolean; reasonCode?: string },
): BudgetLedgerEntry | null {
  if (!reservation) return null;
  const settled = reservation.ledger.settle({
    scenarioId: reservation.scenarioId,
    operationKey: reservation.operationKey,
    state: outcome.created ? "settled" : "cancelled",
    actual: { candidates: outcome.created ? 1 : 0 },
    reasonCode: outcome.reasonCode ?? (outcome.aborted ? "cancelled" : outcome.created ? undefined : "not_created"),
  });
  return settled.entry;
}

/** Check the active attempt/quick deadline inside task loops without mutating state. */
export function assertBudgetTimeRemaining(extraElapsedMs = 0): void {
  const ctx = currentContext();
  if (!ctx) return;
  assertNotAborted(activeBudgetSignal(ctx));
  const remaining = remainingBudgetMs(ctx, extraElapsedMs);
  if (remaining <= 0) {
    throw new RuntimeError("INVALID_STATE", "自动推进预算已耗尽（时长上限或快速验证总时限），停止后续任务");
  }
}

function subtractBudgetCounters(a: BudgetCounters, b: BudgetCounters): BudgetCounters {
  const out = emptyBudgetCounters();
  for (const field of BUDGET_COUNTER_FIELDS) out[field] = Math.max(0, a[field] - b[field]);
  return out;
}

/**
 * Per-task recheck before starting the next isolated task inside a suite-like reservation:
 * checks real remaining quota from the authoritative ledger (excluding the current still-held
 * reservation), cancel/profile time and next-task executable upper bound. Never records usage.
 */
export function assertBudgetTaskContinuation(input: {
  reservationOperationKey: string;
  startedTasks: number;
  modelRequestsSoFar: number;
  tokensSoFar: number;
  tokensKnown: boolean;
  extraElapsedMs?: number;
}): void {
  const ctx = currentContext();
  if (!ctx) return;
  assertNotAborted(activeBudgetSignal(ctx));
  if (!input.tokensKnown) {
    throw new RuntimeError("INVALID_STATE", "模型用量未知，停止后续任务并保留预留，等待人工对账");
  }
  const attemptUsage = ctx.ledger.getAttemptUsage(ctx.scenarioId, ctx.attemptId);
  const reservation = attemptUsage.entries.find((entry) => entry.operationKey === input.reservationOperationKey);
  if (!reservation || reservation.state !== "reserved") {
    throw new RuntimeError("INVALID_STATE", "当前套件预算预留不存在，停止后续任务");
  }
  const reservedEffective = effectiveEntryCounters(reservation);
  const dayUsage = ctx.ledger.getDayUsage(ctx.scenarioId, reservation.utcDay);
  if (dayUsage.unknownUsage || attemptUsage.unknownUsage) {
    throw new RuntimeError("INVALID_STATE", "存在用量未知的预留，停止后续任务，等待人工对账");
  }
  const baseDaily = subtractBudgetCounters(dayUsage.totals, reservedEffective);
  const baseAttempt = subtractBudgetCounters(attemptUsage.totals, reservedEffective);
  const upper = ctx.maxModelRequestsPerTask ?? ctx.policy.perAttempt.maxModelRequestsPerIsolatedTask;
  const extra: BudgetCounters = {
    ...emptyBudgetCounters(),
    suiteRuns: reservedEffective.suiteRuns,
    quickRuns: reservedEffective.quickRuns,
    quickBaselineRuns: reservedEffective.quickBaselineRuns,
    isolatedTasks: input.startedTasks + 1,
    modelRequests: input.modelRequestsSoFar + upper,
    tokens: input.tokensSoFar,
    durationMs: Math.max(0, Math.round(input.extraElapsedMs ?? 0)),
  };
  const projectedDaily = addBudgetCounters(baseDaily, extra);
  const projectedAttempt = addBudgetCounters(baseAttempt, extra);
  for (const field of BUDGET_COUNTER_FIELDS) {
    const dailyLimit = ctx.policy.daily[DAILY_LIMIT_FIELD[field]];
    if (projectedDaily[field] > dailyLimit || (field === "tokens" && projectedDaily.tokens >= dailyLimit) ||
        (field === "durationMs" && projectedDaily.durationMs >= dailyLimit)) {
      throw new RuntimeError(
        "INVALID_STATE",
        `场景 UTC 日预算不足（任务 ${input.startedTasks + 1} 前复核）：${field} 预计 ${projectedDaily[field]}，上限 ${dailyLimit}`,
      );
    }
    const limitField = ATTEMPT_LIMIT_FIELD[field];
    if (!limitField) continue;
    const attemptLimit = ctx.policy.perAttempt[limitField];
    if (projectedAttempt[field] > attemptLimit || (field === "tokens" && projectedAttempt.tokens >= attemptLimit) ||
        (field === "durationMs" && projectedAttempt.durationMs >= attemptLimit)) {
      throw new RuntimeError(
        "INVALID_STATE",
        `单次 attempt 预算不足（任务 ${input.startedTasks + 1} 前复核）：${field} 预计 ${projectedAttempt[field]}，上限 ${attemptLimit}`,
      );
    }
  }
}

