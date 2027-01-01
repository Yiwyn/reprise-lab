// ---------------------------------------------------------------------------
// M8.3 C03 — frozen experiment spec, dataset loader, paired runner (driver
// port), blind grading and receipt production.
//
// The runner is deterministic: pair order and blind grading order are drawn
// from two mulberry32 streams seeded by spec.seed, in plan order, so resuming
// only skipped (already confirmed) pairs yields the same randomization.
//
// Driver port (implemented by the integrator with kernel.runIsolated):
//   run(sideInput)  one isolated sandbox call for side A (no experience block)
//                   or side B (contextBlock = selectContext(...) or null)
//   grade({caseId, criteria, first, second})  blind: first/second are the two
//                   outputs in seed-randomized order; the runner maps the
//                   result back to A/B.
//
// Failure isolation (never drops a started pair, never fabricates unrun pairs):
//   - timeout / abort / driver error → invalid pair a_timeout | b_timeout |
//     a_error | b_error | cancelled (preserved with whatever partial data exists)
//   - tokens null on a returned result → invalid "ledger_unknown", unknownSpend
//   - grading threw / returned non-booleans → invalid "grade_error"
//   - optional driver-reported inputDigest differs from the runner's digest →
//     invalid "a_input_mismatch" | "b_input_mismatch"
//   - budget exhausted / cancellation stops starting new pairs; unrun pairs are
//     not fabricated — receipts compare comparable / plannedPairs and add
//     "not_run_budget" / "cancelled" to invalidReasons.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import {
  ExperimentPairSchema,
  ExperimentSpecSchema,
  type ExperimentKind,
  type ExperimentPair,
  type ExperimentPairOutcome,
  type ExperimentReceipt,
  type ExperimentSpec,
  type ExperimentSuccessCriteria,
  type EnvironmentClass,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import {
  canonicalJson,
  computeReceipt,
  computeSpecDigest,
  sha256Hex,
  validateSpecImmutable,
  type ExperimentSpecBody,
} from "./receipt.js";

export { canonicalJson, computeConfigDigest, computeReceipt, computeSpecDigest, sha256Hex, validateSpecImmutable, verifyReceipt } from "./receipt.js";
export type {
  ComputeReceiptOptions,
  ExperimentConfigParts,
  ExperimentSpecBody,
  VerifyReceiptOptions,
  VerifyReceiptResult,
} from "./receipt.js";

export const DEFAULT_CASE_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Dataset (docs/m8/implementation-notes.md §9.3)
// ---------------------------------------------------------------------------

export interface ExperimentDatasetCriteria {
  /** Each group: at least one phrase must appear for the output to qualify. */
  requireAny: string[][];
  /** Output containing any phrase does not qualify. */
  forbid: string[];
  /** Output containing any phrase is a critical regression. */
  criticalForbid: string[];
}

export interface ExperimentDatasetCase {
  caseId: string;
  prompt: string;
  applicable: boolean;
  critical: boolean;
  criteria: ExperimentDatasetCriteria;
}

export interface ExperimentDataset {
  datasetId: string;
  datasetVersion: string;
  scenarioId: string;
  channel: "web" | "api";
  cases: ExperimentDatasetCase[];
  /** sha256 over canonical JSON of the dataset content without `digest`. */
  digest: string;
}

function datasetInvalid(message: string): RuntimeError {
  return new RuntimeError("INVALID_COMMAND", message, { reasonCode: "dataset_invalid" });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expectKeys(record: Record<string, unknown>, allowed: readonly string[], required: readonly string[], what: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw datasetInvalid(`${what} 含未知字段 ${key}`);
  }
  for (const key of required) {
    if (!(key in record)) throw datasetInvalid(`${what} 缺少字段 ${key}`);
  }
}

function expectString(value: unknown, what: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > maxLength || (!allowEmpty && value.trim().length === 0)) {
    throw datasetInvalid(`${what} 不是合法字符串`);
  }
  return value;
}

function expectStringArray(value: unknown, what: string, options: { allowEmptyStrings?: boolean } = {}): string[] {
  if (!Array.isArray(value)) throw datasetInvalid(`${what} 必须是字符串数组`);
  return value.map((item, index) => expectString(item, `${what}[${index}]`, 200, options.allowEmptyStrings === true));
}

function parseCriteria(value: unknown, what: string): ExperimentDatasetCriteria {
  if (!isPlainObject(value)) throw datasetInvalid(`${what} 必须是对象`);
  expectKeys(value, ["requireAny", "forbid", "criticalForbid"], ["requireAny", "forbid", "criticalForbid"], what);
  if (!Array.isArray(value.requireAny)) throw datasetInvalid(`${what}.requireAny 必须是数组`);
  const requireAny = value.requireAny.map((group, groupIndex) => {
    const phrases = expectStringArray(group, `${what}.requireAny[${groupIndex}]`);
    if (phrases.length === 0) throw datasetInvalid(`${what}.requireAny[${groupIndex}] 不能为空组`);
    return phrases;
  });
  return {
    requireAny,
    forbid: expectStringArray(value.forbid, `${what}.forbid`),
    criticalForbid: expectStringArray(value.criticalForbid, `${what}.criticalForbid`),
  };
}

const CASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;

function parseCase(value: unknown, index: number): ExperimentDatasetCase {
  const what = `cases[${index}]`;
  if (!isPlainObject(value)) throw datasetInvalid(`${what} 必须是对象`);
  expectKeys(value, ["caseId", "prompt", "applicable", "critical", "criteria"], ["caseId", "prompt", "applicable", "critical", "criteria"], what);
  const caseId = expectString(value.caseId, `${what}.caseId`, 120);
  if (!CASE_ID_PATTERN.test(caseId)) throw datasetInvalid(`${what}.caseId 不合法`);
  if (typeof value.applicable !== "boolean") throw datasetInvalid(`${what}.applicable 必须是布尔值`);
  if (typeof value.critical !== "boolean") throw datasetInvalid(`${what}.critical 必须是布尔值`);
  return {
    caseId,
    prompt: expectString(value.prompt, `${what}.prompt`, 20_000),
    applicable: value.applicable,
    critical: value.critical,
    criteria: parseCriteria(value.criteria, `${what}.criteria`),
  };
}

/** sha256 over canonical JSON of {datasetId, datasetVersion, scenarioId, channel, cases} (digest excluded). */
export function experimentDatasetDigest(dataset: Omit<ExperimentDataset, "digest"> | ExperimentDataset): string {
  const { digest: _digest, ...content } = dataset as ExperimentDataset;
  return sha256Hex(
    canonicalJson({
      datasetId: content.datasetId,
      datasetVersion: content.datasetVersion,
      scenarioId: content.scenarioId,
      channel: content.channel,
      cases: content.cases,
    }),
  );
}

/** Strictly validate a dataset object and verify (or compute) its digest. */
export function parseExperimentDataset(value: unknown): ExperimentDataset {
  if (!isPlainObject(value)) throw datasetInvalid("数据集必须是对象");
  expectKeys(
    value,
    ["datasetId", "datasetVersion", "scenarioId", "channel", "cases", "datasetDigest"],
    ["datasetId", "datasetVersion", "scenarioId", "channel", "cases"],
    "dataset",
  );
  if (value.channel !== "web" && value.channel !== "api") throw datasetInvalid("dataset.channel 必须是 web 或 api");
  const channel: "web" | "api" = value.channel === "api" ? "api" : "web";
  if (!Array.isArray(value.cases) || value.cases.length === 0) throw datasetInvalid("dataset.cases 必须是非空数组");
  const cases = value.cases.map(parseCase);
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.caseId)) throw datasetInvalid(`dataset.cases 含重复 caseId ${c.caseId}`);
    seen.add(c.caseId);
  }
  const body = {
    datasetId: expectString(value.datasetId, "dataset.datasetId", 120),
    datasetVersion: expectString(value.datasetVersion, "dataset.datasetVersion", 120),
    scenarioId: expectString(value.scenarioId, "dataset.scenarioId", 60),
    channel,
    cases,
  };
  const digest = experimentDatasetDigest(body);
  if (value.datasetDigest !== undefined) {
    if (typeof value.datasetDigest !== "string" || value.datasetDigest.length > 120) throw datasetInvalid("dataset.datasetDigest 不合法");
    if (value.datasetDigest !== digest) {
      throw new RuntimeError("INVALID_COMMAND", "数据集摘要与内容不一致", { reasonCode: "dataset_digest_mismatch" });
    }
  }
  return { ...body, digest };
}

/** Load a dataset from a JSON file path or an already-parsed object. */
export function loadExperimentDataset(pathOrObject: string | unknown): ExperimentDataset {
  if (typeof pathOrObject !== "string") return parseExperimentDataset(pathOrObject);
  let raw: string;
  try {
    raw = readFileSync(pathOrObject, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new RuntimeError("NOT_FOUND", "实验数据集不存在", { reasonCode: "dataset_not_found" });
    }
    throw datasetInvalid(`无法读取数据集: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw datasetInvalid("数据集不是合法 JSON");
  }
  return parseExperimentDataset(parsed);
}

export function experimentPlannedPairs(spec: Pick<ExperimentSpec, "repetitions">, dataset: Pick<ExperimentDataset, "cases">): number {
  return dataset.cases.length * spec.repetitions;
}

// ---------------------------------------------------------------------------
// Default success criteria (implementation-notes §9.3)
// ---------------------------------------------------------------------------

export const DEFAULT_SUCCESS_CRITERIA: Record<EnvironmentClass, ExperimentSuccessCriteria> = {
  synthetic: { minComparablePairs: 6, minImproved: 2, maxRegressed: 0, maxCriticalRegressions: 0, maxTokenDeltaRatio: 1.0 },
  authorized: { minComparablePairs: 20, minImproved: 4, maxRegressed: 1, maxCriticalRegressions: 0, maxTokenDeltaRatio: 0.1 },
};

export function defaultSuccessCriteria(environmentClass: EnvironmentClass): ExperimentSuccessCriteria {
  return { ...DEFAULT_SUCCESS_CRITERIA[environmentClass] };
}

// ---------------------------------------------------------------------------
// Spec creation
// ---------------------------------------------------------------------------

export interface CreateExperimentSpecInput {
  experimentId: string;
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  channel: "web" | "api";
  kind: ExperimentKind;
  experienceId: string;
  versionId: string;
  versionDigest: string;
  methodKey: string;
  ruleVersion: string;
  rankVersion: string;
  datasetVersion: string;
  datasetDigest: string;
  resourceGeneration: string;
  resourceDigest: string;
  modelRef: string | null;
  modelParamsDigest: string;
  frozenMemoryDigest: string;
  frozenInputDigest: string;
  toolSet: string[];
  budgetLimit: { maxTokens: number; maxPairs: number };
  repetitions: number;
  /** Defaults to a crypto-random int32. Recorded in the spec and drives randomization. */
  seed?: number;
  successCriteria?: ExperimentSuccessCriteria;
  /** Defaults to "synthetic". */
  environmentClass?: EnvironmentClass;
  /** Defaults to Date.now(). */
  createdAt?: number;
  /** When given (dataset cases × repetitions), rejects specs whose maxPairs cannot cover the plan. */
  plannedPairs?: number;
}

export function generateExperimentId(): string {
  return `xexp_${crypto.randomBytes(8).toString("hex")}`;
}

export function generateExperimentSeed(): number {
  return crypto.randomBytes(4).readInt32BE(0);
}

/**
 * Build and freeze an ExperimentSpec. The spec is immutable once created:
 * `digest` covers every other field (see computeSpecDigest). toolSet is
 * normalized to unique sorted entries. Rejects a budget that cannot cover the
 * planned pairs (budget_too_small / nextAction increase_budget).
 */
export function createExperimentSpec(input: CreateExperimentSpecInput): ExperimentSpec {
  const environmentClass: EnvironmentClass = input.environmentClass ?? "synthetic";
  const toolSet = [...new Set(input.toolSet)].sort();
  const seed = input.seed ?? generateExperimentSeed();
  const createdAt = input.createdAt ?? Date.now();
  const successCriteria = input.successCriteria ?? defaultSuccessCriteria(environmentClass);
  const body: ExperimentSpecBody = {
    schemaVersion: 1,
    experimentId: input.experimentId,
    workspaceId: input.workspaceId,
    scenarioId: input.scenarioId,
    scenarioGeneration: input.scenarioGeneration,
    channel: input.channel,
    kind: input.kind,
    experienceId: input.experienceId,
    versionId: input.versionId,
    versionDigest: input.versionDigest,
    methodKey: input.methodKey,
    ruleVersion: input.ruleVersion,
    rankVersion: input.rankVersion,
    datasetVersion: input.datasetVersion,
    datasetDigest: input.datasetDigest,
    resourceGeneration: input.resourceGeneration,
    resourceDigest: input.resourceDigest,
    modelRef: input.modelRef,
    modelParamsDigest: input.modelParamsDigest,
    frozenMemoryDigest: input.frozenMemoryDigest,
    frozenInputDigest: input.frozenInputDigest,
    toolSet,
    budgetLimit: { maxTokens: input.budgetLimit.maxTokens, maxPairs: input.budgetLimit.maxPairs },
    repetitions: input.repetitions,
    seed,
    successCriteria,
    environmentClass,
    createdAt,
  };
  const candidate = { ...body, digest: computeSpecDigest(body) };
  const parsed = ExperimentSpecSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new RuntimeError("INVALID_COMMAND", "实验规格不合法", { reasonCode: "invalid_spec" });
  }
  if (input.plannedPairs !== undefined) {
    if (!Number.isInteger(input.plannedPairs) || input.plannedPairs < 0) {
      throw new RuntimeError("INVALID_COMMAND", "plannedPairs 不合法", { reasonCode: "invalid_planned_pairs" });
    }
    if (input.plannedPairs > parsed.data.budgetLimit.maxPairs) {
      throw new RuntimeError("INVALID_COMMAND", "预算上限不足以覆盖计划配对数", {
        reasonCode: "budget_too_small",
        nextAction: "increase_budget",
      });
    }
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Driver port
// ---------------------------------------------------------------------------

export interface ExperimentPairSideInput {
  experimentId: string;
  pairId: string;
  side: "a" | "b";
  caseId: string;
  prompt: string;
  /** Side A: always null. Side B: rendered experience block or null. */
  contextBlock: string | null;
  kind: ExperimentKind;
  modelRef: string | null;
  frozenMemory: string[];
  toolSet: string[];
  signal: AbortSignal;
}

export interface ExperimentPairSideResult {
  output: string;
  /** Total tokens consumed by this side; null when the ledger is unknown. */
  tokens: number | null;
  latencyMs: number | null;
  /**
   * Optional: the driver's own digest of the exact assembled request. When
   * present and different from the runner's digest, the pair is invalid
   * (a_input_mismatch / b_input_mismatch) so A/B input drift can never pass.
   */
  inputDigest?: string;
}

export interface ExperimentGradeInput {
  caseId: string;
  criteria: ExperimentDatasetCriteria;
  first: string;
  second: string;
}

export interface ExperimentGradeResult {
  firstMeets: boolean;
  secondMeets: boolean;
  criticalFirst: boolean;
  criticalSecond: boolean;
}

export interface ExperimentDriver {
  run(input: ExperimentPairSideInput): Promise<ExperimentPairSideResult>;
  /** Blind grading: sees only the two outputs in the given (seed-randomized) order. */
  grade(input: ExperimentGradeInput): ExperimentGradeResult | Promise<ExperimentGradeResult>;
  now?(): number;
}

// ---------------------------------------------------------------------------
// Request digests & normalized diff
// ---------------------------------------------------------------------------

export interface ExperimentRequestView {
  prompt: string;
  contextBlock: string | null;
  kind: ExperimentKind;
  modelRef: string | null;
  frozenMemory: string[];
  toolSet: string[];
}

export const EXPERIMENT_REQUEST_DIFF_FIELDS = ["prompt", "contextBlock", "kind", "modelRef", "frozenMemory", "toolSet"] as const;

/** Digest of one side's assembled request (everything the driver is asked to send). */
export function experimentRequestDigest(view: ExperimentRequestView): string {
  return sha256Hex(
    canonicalJson({
      prompt: view.prompt,
      contextBlock: view.contextBlock,
      kind: view.kind,
      modelRef: view.modelRef,
      frozenMemory: view.frozenMemory,
      toolSet: view.toolSet,
    }),
  );
}

/** Normalized diff: which request fields differ. onlyContextDiffers = the only difference is the experience block. */
export function normalizeRequestDiff(
  a: ExperimentRequestView,
  b: ExperimentRequestView,
): { same: boolean; differingFields: string[]; onlyContextDiffers: boolean } {
  const differingFields = EXPERIMENT_REQUEST_DIFF_FIELDS.filter((field) => canonicalJson(a[field]) !== canonicalJson(b[field]));
  return {
    same: differingFields.length === 0,
    differingFields,
    onlyContextDiffers: differingFields.length === 1 && differingFields[0] === "contextBlock",
  };
}

// ---------------------------------------------------------------------------
// Seeded PRNG
// ---------------------------------------------------------------------------

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunExperimentProgress {
  /** Pairs finished (completed or invalid), including resumed pairs. */
  completedPairs: number;
  plannedPairs: number;
  invalidPairs: number;
}

export interface RunExperimentOptions {
  spec: ExperimentSpec;
  dataset: ExperimentDataset;
  driver: ExperimentDriver;
  /**
   * Produces side B's experience block for a case. For method_gain only the
   * tested version may be rendered (single approved version, positive cases
   * only — the runner forces null on non-applicable cases). For end_to_end
   * this should run the full C01/C02 selection on the case prompt.
   */
  selectContext: (datasetCase: ExperimentDatasetCase, kind: ExperimentKind, spec: ExperimentSpec) => string | null | Promise<string | null>;
  frozenMemory?: string[];
  signal?: AbortSignal;
  /** Called after every pair completes or is marked invalid (persist here). */
  onPair?: (pair: ExperimentPair) => void | Promise<void>;
  onProgress?: (progress: RunExperimentProgress) => void;
  now?: () => number;
  caseTimeoutMs?: number;
  /** Already-confirmed pairs from a previous run: skipped, never re-run or re-billed. */
  existingPairs?: ExperimentPair[];
  /** Default true. When false no pair is run; only existingPairs are returned (restart without re-send). */
  resume?: boolean;
  /** Defaults to dataset.cases.length × spec.repetitions. */
  plannedPairs?: number;
  reviewerRef?: string | null;
  validForMs?: number | null;
  receiptId?: string;
}

export interface RunExperimentResult {
  /** Confirmed pairs in plan order (completed + invalid). Unrun pairs are not fabricated. */
  pairs: ExperimentPair[];
  receipt: ExperimentReceipt;
  plannedPairs: number;
  /** True when some paid call's spend could not be confirmed (timeout/error/cancel/unknown ledger). */
  unknownSpend: boolean;
  cancelled: boolean;
  budgetExhausted: boolean;
  invalidReasons: Record<string, number>;
  unrunPairs: number;
}

const UNKNOWN_SPEND_REASONS: ReadonlySet<string> = new Set([
  "a_timeout",
  "b_timeout",
  "a_error",
  "b_error",
  "cancelled",
  "ledger_unknown",
]);

interface PlannedPair {
  pairId: string;
  case: ExperimentDatasetCase;
  repetition: number;
  order: "ab" | "ba";
  gradeOrder: "ab" | "ba";
}

interface NormalizedSideResult {
  output: string;
  tokens: number | null;
  latencyMs: number | null;
  inputDigest: string | null;
}

type SideFailureReason = "timeout" | "cancelled" | "error";
type SideOutcome = { ok: true; result: NormalizedSideResult } | { ok: false; reason: SideFailureReason };

function normalizeSideResult(raw: unknown): NormalizedSideResult | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<ExperimentPairSideResult>;
  if (typeof value.output !== "string") return null;
  let tokens: number | null;
  if (value.tokens === null) tokens = null;
  else if (typeof value.tokens === "number" && Number.isInteger(value.tokens) && value.tokens >= 0) tokens = value.tokens;
  else return null;
  let latencyMs: number | null = null;
  if (value.latencyMs !== null && value.latencyMs !== undefined) {
    if (typeof value.latencyMs !== "number" || !Number.isFinite(value.latencyMs) || value.latencyMs < 0) return null;
    latencyMs = Math.round(value.latencyMs);
  }
  return { output: value.output, tokens, latencyMs, inputDigest: typeof value.inputDigest === "string" ? value.inputDigest : null };
}

function runSide(driver: ExperimentDriver, input: ExperimentPairSideInput, timeoutMs: number, runSignal: AbortSignal): Promise<SideOutcome> {
  const controller = new AbortController();
  return new Promise<SideOutcome>((resolve) => {
    let settled = false;
    let abortReason: SideFailureReason | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    function finish(outcome: SideOutcome): void {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      runSignal.removeEventListener("abort", onRunAbort);
      resolve(outcome);
    }
    function trigger(reason: SideFailureReason): void {
      if (abortReason !== null) return;
      abortReason = reason;
      controller.abort();
      finish({ ok: false, reason });
    }
    function onRunAbort(): void {
      trigger("cancelled");
    }
    if (runSignal.aborted) {
      finish({ ok: false, reason: "cancelled" });
      return;
    }
    runSignal.addEventListener("abort", onRunAbort, { once: true });
    timer = setTimeout(() => trigger("timeout"), timeoutMs);
    let pending: Promise<ExperimentPairSideResult>;
    try {
      pending = Promise.resolve(driver.run({ ...input, signal: controller.signal }));
    } catch {
      finish({ ok: false, reason: "error" });
      return;
    }
    pending.then(
      (raw) => {
        if (settled) return;
        const normalized = normalizeSideResult(raw);
        if (!normalized) {
          finish({ ok: false, reason: "error" });
          return;
        }
        finish({ ok: true, result: normalized });
      },
      () => {
        finish({ ok: false, reason: abortReason ?? "error" });
      },
    );
  });
}

function isValidGrade(value: unknown): value is ExperimentGradeResult {
  if (!value || typeof value !== "object") return false;
  const g = value as Record<string, unknown>;
  return (
    typeof g.firstMeets === "boolean" &&
    typeof g.secondMeets === "boolean" &&
    typeof g.criticalFirst === "boolean" &&
    typeof g.criticalSecond === "boolean"
  );
}

function buildPair(
  item: PlannedPair,
  fields: {
    status: "completed" | "invalid";
    invalidReason: string | null;
    outcome: ExperimentPairOutcome | null;
    criticalRegression: boolean;
    a: ExperimentPair["a"];
    b: ExperimentPair["b"];
  },
): ExperimentPair {
  const candidate = {
    pairId: item.pairId,
    caseId: item.case.caseId,
    repetition: item.repetition,
    order: item.order,
    status: fields.status,
    invalidReason: fields.invalidReason,
    outcome: fields.outcome,
    criticalRegression: fields.criticalRegression,
    a: fields.a,
    b: fields.b,
  };
  const parsed = ExperimentPairSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new RuntimeError("INVALID_COMMAND", "生成的配对记录不合法", { reasonCode: "invalid_pair_generated" });
  }
  return parsed.data;
}

interface PairContext {
  spec: ExperimentSpec;
  driver: ExperimentDriver;
  selectContext: RunExperimentOptions["selectContext"];
  frozenMemory: string[];
  toolSet: string[];
  timeoutMs: number;
  runSignal: AbortSignal;
}

async function runPair(ctx: PairContext, item: PlannedPair): Promise<ExperimentPair> {
  const { spec, driver, frozenMemory, toolSet, timeoutMs, runSignal } = ctx;

  // Side B context: method_gain renders only on applicable (positive) cases;
  // end_to_end asks the injected selector for the full C01/C02 decision.
  let contextBlock: string | null = null;
  if (!(spec.kind === "method_gain" && !item.case.applicable)) {
    const selected = await ctx.selectContext(item.case, spec.kind, spec);
    contextBlock = typeof selected === "string" && selected.length > 0 ? selected : null;
  }

  const baseView = { prompt: item.case.prompt, kind: spec.kind, modelRef: spec.modelRef, frozenMemory, toolSet };
  const aDigest = experimentRequestDigest({ ...baseView, contextBlock: null });
  const bDigest = experimentRequestDigest({ ...baseView, contextBlock });
  const emptySide = (inputDigest: string): ExperimentPair["a"] => ({ tokens: null, latencyMs: null, inputDigest, outputDigest: "" });

  if (runSignal.aborted) {
    return buildPair(item, {
      status: "invalid",
      invalidReason: "cancelled",
      outcome: null,
      criticalRegression: false,
      a: emptySide(aDigest),
      b: emptySide(bDigest),
    });
  }

  const baseInput = {
    experimentId: spec.experimentId,
    pairId: item.pairId,
    caseId: item.case.caseId,
    prompt: item.case.prompt,
    kind: spec.kind,
    modelRef: spec.modelRef,
    frozenMemory,
    toolSet,
  };
  const [aOut, bOut] = await Promise.all([
    runSide(driver, { ...baseInput, side: "a", contextBlock: null, signal: new AbortController().signal }, timeoutMs, runSignal),
    runSide(driver, { ...baseInput, side: "b", contextBlock, signal: new AbortController().signal }, timeoutMs, runSignal),
  ]);

  const sideOf = (out: SideOutcome, digest: string): ExperimentPair["a"] =>
    out.ok
      ? { tokens: out.result.tokens, latencyMs: out.result.latencyMs, inputDigest: digest, outputDigest: sha256Hex(out.result.output) }
      : emptySide(digest);

  // Side failures: cancellation wins, then side A's failure, then side B's.
  const failureReason = (side: "a" | "b", out: SideOutcome): string => (out.ok ? "" : out.reason === "cancelled" ? "cancelled" : `${side}_${out.reason}`);
  let sideFailure: string | null = null;
  if (!aOut.ok && aOut.reason === "cancelled") sideFailure = "cancelled";
  else if (!bOut.ok && bOut.reason === "cancelled") sideFailure = "cancelled";
  else if (!aOut.ok) sideFailure = failureReason("a", aOut);
  else if (!bOut.ok) sideFailure = failureReason("b", bOut);
  if (sideFailure) {
    return buildPair(item, {
      status: "invalid",
      invalidReason: sideFailure,
      outcome: null,
      criticalRegression: false,
      a: sideOf(aOut, aDigest),
      b: sideOf(bOut, bDigest),
    });
  }
  if (!aOut.ok || !bOut.ok) throw new Error("unreachable");
  const a = aOut.result;
  const b = bOut.result;

  // Driver-reported request digests must match the runner's frozen inputs.
  let mismatch: string | null = null;
  if (a.inputDigest !== null && a.inputDigest !== aDigest) mismatch = "a_input_mismatch";
  else if (b.inputDigest !== null && b.inputDigest !== bDigest) mismatch = "b_input_mismatch";
  if (mismatch) {
    return buildPair(item, {
      status: "invalid",
      invalidReason: mismatch,
      outcome: null,
      criticalRegression: false,
      a: sideOf(aOut, aDigest),
      b: sideOf(bOut, bDigest),
    });
  }

  const aSide: ExperimentPair["a"] = { tokens: a.tokens, latencyMs: a.latencyMs, inputDigest: aDigest, outputDigest: sha256Hex(a.output) };
  const bSide: ExperimentPair["b"] = { tokens: b.tokens, latencyMs: b.latencyMs, inputDigest: bDigest, outputDigest: sha256Hex(b.output) };

  if (a.tokens === null || b.tokens === null) {
    return buildPair(item, {
      status: "invalid",
      invalidReason: "ledger_unknown",
      outcome: null,
      criticalRegression: false,
      a: aSide,
      b: bSide,
    });
  }

  // Blind grading: first/second are assigned by the independent grade RNG stream.
  const first = item.gradeOrder === "ab" ? a.output : b.output;
  const second = item.gradeOrder === "ab" ? b.output : a.output;
  let grade: ExperimentGradeResult;
  try {
    const raw = await driver.grade({ caseId: item.case.caseId, criteria: item.case.criteria, first, second });
    if (!isValidGrade(raw)) {
      return buildPair(item, { status: "invalid", invalidReason: "grade_error", outcome: null, criticalRegression: false, a: aSide, b: bSide });
    }
    grade = raw;
  } catch {
    return buildPair(item, { status: "invalid", invalidReason: "grade_error", outcome: null, criticalRegression: false, a: aSide, b: bSide });
  }
  const firstIsA = item.gradeOrder === "ab";
  const aMeets = firstIsA ? grade.firstMeets : grade.secondMeets;
  const bMeets = firstIsA ? grade.secondMeets : grade.firstMeets;
  const aCritical = firstIsA ? grade.criticalFirst : grade.criticalSecond;
  const bCritical = firstIsA ? grade.criticalSecond : grade.criticalFirst;

  const criticalRegression = bCritical && !aCritical;
  const outcome: ExperimentPairOutcome = criticalRegression
    ? "regressed"
    : aMeets && !bMeets
      ? "regressed"
      : bMeets && !aMeets
        ? "improved"
        : aMeets && bMeets
          ? "equal"
          : "undecided";
  return buildPair(item, { status: "completed", invalidReason: null, outcome, criticalRegression, a: aSide, b: bSide });
}

/**
 * Run (or resume) a paired experiment against an injected driver and compute
 * its receipt. Throws INVALID_COMMAND on spec/dataset mismatch (dataset_mismatch,
 * dataset_digest_mismatch, spec_digest_mismatch). Driver failures never throw:
 * they become preserved invalid pairs.
 */
export async function runExperiment(options: RunExperimentOptions): Promise<RunExperimentResult> {
  const { spec, dataset, driver, selectContext } = options;
  const specCheck = validateSpecImmutable(spec);
  if (!specCheck.valid) {
    throw new RuntimeError("INVALID_COMMAND", "实验规格不可变校验失败", { reasonCode: specCheck.reasonCodes[0] ?? "invalid_spec" });
  }
  if (experimentDatasetDigest(dataset) !== dataset.digest) {
    throw new RuntimeError("INVALID_COMMAND", "数据集摘要与内容不一致", { reasonCode: "dataset_digest_mismatch" });
  }
  if (
    dataset.datasetVersion !== spec.datasetVersion ||
    dataset.digest !== spec.datasetDigest ||
    dataset.scenarioId !== spec.scenarioId ||
    dataset.channel !== spec.channel
  ) {
    throw new RuntimeError("INVALID_COMMAND", "数据集与实验冻结条件不匹配", { reasonCode: "dataset_mismatch" });
  }
  const timeoutMs = options.caseTimeoutMs ?? DEFAULT_CASE_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RuntimeError("INVALID_COMMAND", "caseTimeoutMs 不合法", { reasonCode: "invalid_timeout" });
  }
  const now = options.now ?? driver.now ?? (() => Date.now());
  const frozenMemory = [...(options.frozenMemory ?? [])];
  const toolSet = [...spec.toolSet];
  const runSignal = options.signal ?? new AbortController().signal;

  // Plan + deterministic randomization (two independent mulberry32 streams).
  const orderRng = mulberry32(spec.seed >>> 0);
  const gradeRng = mulberry32((spec.seed ^ 0x5bd1e995) >>> 0);
  const plan: PlannedPair[] = [];
  for (let repetition = 0; repetition < spec.repetitions; repetition += 1) {
    for (const datasetCase of dataset.cases) {
      const order = orderRng() < 0.5 ? "ab" : "ba";
      const gradeOrder = gradeRng() < 0.5 ? "ab" : "ba";
      const pairId = `pair_${sha256Hex(`${spec.experimentId}|${datasetCase.caseId}|${repetition}`).slice(0, 24)}`;
      plan.push({ pairId, case: datasetCase, repetition, order, gradeOrder });
    }
  }
  const plannedPairs = options.plannedPairs ?? plan.length;
  if (!Number.isInteger(plannedPairs) || plannedPairs < plan.length) {
    throw new RuntimeError("INVALID_COMMAND", "plannedPairs 不能小于数据集计划配对数", { reasonCode: "invalid_planned_pairs" });
  }

  // Resume: only confirmed pairs whose pairId is in this plan are reused.
  const existingById = new Map<string, ExperimentPair>();
  const planIds = new Set(plan.map((item) => item.pairId));
  for (const pair of options.existingPairs ?? []) {
    const parsed = ExperimentPairSchema.safeParse(pair);
    if (!parsed.success) throw new RuntimeError("INVALID_COMMAND", "已确认的配对记录不合法", { reasonCode: "invalid_pair" });
    if (!planIds.has(parsed.data.pairId)) continue;
    if (existingById.has(parsed.data.pairId)) throw new RuntimeError("INVALID_COMMAND", "已确认的配对记录重复", { reasonCode: "duplicate_pair" });
    existingById.set(parsed.data.pairId, parsed.data);
  }
  const results = new Map<string, ExperimentPair>();
  for (const item of plan) {
    const existing = existingById.get(item.pairId);
    if (existing) results.set(item.pairId, existing);
  }

  const budget = spec.budgetLimit;
  let spentTokens = 0;
  for (const pair of results.values()) spentTokens += (pair.a.tokens ?? 0) + (pair.b.tokens ?? 0);
  const budgetBlocked = (): boolean => {
    const attempted = results.size;
    if (attempted >= budget.maxPairs) return true;
    if (spentTokens >= budget.maxTokens) return true;
    if (attempted > 0 && spentTokens + spentTokens / attempted > budget.maxTokens) return true;
    return false;
  };

  const ctx: PairContext = { spec, driver, selectContext, frozenMemory, toolSet, timeoutMs, runSignal };
  let budgetExhausted = false;
  const resume = options.resume !== false;
  if (resume) {
    for (const item of plan) {
      if (results.has(item.pairId)) continue;
      if (runSignal.aborted) break;
      if (budgetBlocked()) {
        budgetExhausted = true;
        break;
      }
      const pair = await runPair(ctx, item);
      results.set(item.pairId, pair);
      spentTokens += (pair.a.tokens ?? 0) + (pair.b.tokens ?? 0);
      await options.onPair?.(pair);
      options.onProgress?.(progressOf(results, plannedPairs));
      if (pair.status === "invalid" && pair.invalidReason === "cancelled") break;
    }
  }

  const pairs = plan.map((item) => results.get(item.pairId)).filter((pair): pair is ExperimentPair => pair !== undefined);
  const unrunPairs = plan.length - pairs.length;
  let cancelled = pairs.some((pair) => pair.status === "invalid" && pair.invalidReason === "cancelled");
  if (!cancelled && unrunPairs > 0 && runSignal.aborted) cancelled = true;

  const extraInvalidReasons: string[] = [];
  if (unrunPairs > 0 && budgetExhausted) extraInvalidReasons.push("not_run_budget");
  if (unrunPairs > 0 && cancelled && !budgetExhausted) extraInvalidReasons.push("cancelled");

  const receipt = computeReceipt(spec, pairs, {
    now: now(),
    reviewerRef: options.reviewerRef ?? null,
    validForMs: options.validForMs,
    receiptId: options.receiptId,
    extraInvalidReasons,
    plannedPairs,
  });
  const unknownSpend = pairs.some(
    (pair) =>
      (pair.status === "invalid" && pair.invalidReason !== null && UNKNOWN_SPEND_REASONS.has(pair.invalidReason)) ||
      (pair.status === "completed" && (pair.a.tokens === null || pair.b.tokens === null)),
  );
  return {
    pairs,
    receipt,
    plannedPairs,
    unknownSpend,
    cancelled,
    budgetExhausted,
    invalidReasons: receipt.invalidReasons,
    unrunPairs,
  };
}

function progressOf(results: Map<string, ExperimentPair>, plannedPairs: number): RunExperimentProgress {
  let invalidPairs = 0;
  for (const pair of results.values()) if (pair.status === "invalid") invalidPairs += 1;
  return { completedPairs: results.size, plannedPairs, invalidPairs };
}

export type { ExperimentSpecBody as ExperimentSpecWithoutDigest };
