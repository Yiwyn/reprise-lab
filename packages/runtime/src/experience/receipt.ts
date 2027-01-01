// ---------------------------------------------------------------------------
// M8.3 C03 — deterministic experiment receipt computation + verification.
//
// Everything here is a pure function of (spec, pairs, plannedPairs): the
// service layer recomputes receipts from immutable results and never trusts a
// client-supplied decision. See docs/m8/implementation-notes.md §9.3.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import {
  ExperimentPairSchema,
  ExperimentReceiptSchema,
  ExperimentSpecSchema,
  type ExperimentKind,
  type ExperimentPair,
  type ExperimentReceipt,
  type ExperimentSpec,
  type ExperimentSuccessCriteria,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";

export const RECEIPT_DEFAULT_VALID_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Non-pair invalid-reason buckets runExperiment may add (budget / cancellation).
 * verifyReceipt accepts exactly these as "extra" invalidReasons on top of the
 * buckets derivable from the pair list itself.
 */
export const EXTRA_INVALID_REASONS = ["not_run_budget", "cancelled", "not_run_cancelled", "not_started_budget"] as const;
const EXTRA_INVALID_REASON_SET: ReadonlySet<string> = new Set(EXTRA_INVALID_REASONS);
/** Upper bound on how many extra (non-pair-derived) invalid reasons a receipt may carry. */
const MAX_EXTRA_INVALID_REASON_COUNT = 100;

// ---------------------------------------------------------------------------
// Canonical JSON + hashing
// ---------------------------------------------------------------------------

/** Stable JSON serialization (object keys sorted, `undefined` object values dropped, arrays keep order). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Config digest & spec digest
// ---------------------------------------------------------------------------

/**
 * Exact fields covered by `configDigest` (in addition to the canonical-JSON
 * encoding). `toolSet` is sorted (set semantics) before hashing.
 */
export const EXPERIMENT_CONFIG_DIGEST_FIELDS = [
  "kind",
  "versionDigest",
  "ruleVersion",
  "rankVersion",
  "datasetVersion",
  "datasetDigest",
  "resourceGeneration",
  "resourceDigest",
  "modelRef",
  "modelParamsDigest",
  "frozenMemoryDigest",
  "frozenInputDigest",
  "toolSet",
  "seed",
  "repetitions",
  "successCriteria",
] as const;
export const CANONICAL_FIELD_NOTE =
  "configDigest = sha256(canonicalJson({kind, versionDigest, ruleVersion, rankVersion, datasetVersion, datasetDigest, " +
  "resourceGeneration, resourceDigest, modelRef, modelParamsDigest, frozenMemoryDigest, frozenInputDigest, " +
  "toolSet (sorted), seed, repetitions, successCriteria}))";

export interface ExperimentConfigParts {
  kind: ExperimentKind;
  versionDigest: string;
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
  seed: number;
  repetitions: number;
  successCriteria: ExperimentSuccessCriteria;
}

/** sha256 over canonical JSON of the frozen comparison conditions (see EXPERIMENT_CONFIG_DIGEST_FIELDS). */
export function computeConfigDigest(parts: ExperimentConfigParts): string {
  const criteria = parts.successCriteria;
  return sha256Hex(
    canonicalJson({
      kind: parts.kind,
      versionDigest: parts.versionDigest,
      ruleVersion: parts.ruleVersion,
      rankVersion: parts.rankVersion,
      datasetVersion: parts.datasetVersion,
      datasetDigest: parts.datasetDigest,
      resourceGeneration: parts.resourceGeneration,
      resourceDigest: parts.resourceDigest,
      modelRef: parts.modelRef,
      modelParamsDigest: parts.modelParamsDigest,
      frozenMemoryDigest: parts.frozenMemoryDigest,
      frozenInputDigest: parts.frozenInputDigest,
      toolSet: [...new Set(parts.toolSet)].sort(),
      seed: parts.seed,
      repetitions: parts.repetitions,
      successCriteria: {
        minComparablePairs: criteria.minComparablePairs,
        minImproved: criteria.minImproved,
        maxRegressed: criteria.maxRegressed,
        maxCriticalRegressions: criteria.maxCriticalRegressions,
        maxTokenDeltaRatio: criteria.maxTokenDeltaRatio,
      },
    }),
  );
}

export type ExperimentSpecBody = Omit<ExperimentSpec, "digest">;

/** sha256 over canonical JSON of the spec body (every field except `digest`). */
export function computeSpecDigest(spec: ExperimentSpecBody | ExperimentSpec): string {
  const { digest: _digest, ...body } = spec as ExperimentSpec;
  return sha256Hex(canonicalJson(body));
}

/** A spec is immutable once created: validate strict schema + recompute its digest. */
export function validateSpecImmutable(spec: ExperimentSpec): { valid: boolean; reasonCodes: string[] } {
  const parsed = ExperimentSpecSchema.safeParse(spec);
  if (!parsed.success) return { valid: false, reasonCodes: ["spec_schema_invalid"] };
  const reasonCodes: string[] = [];
  if (computeSpecDigest(parsed.data) !== parsed.data.digest) reasonCodes.push("spec_digest_mismatch");
  return { valid: reasonCodes.length === 0, reasonCodes };
}

// ---------------------------------------------------------------------------
// Receipt computation
// ---------------------------------------------------------------------------

export interface ComputeReceiptOptions {
  now: number;
  reviewerRef: string | null;
  /** Validity window in ms from `now`. Default 7 days; `null` = no expiry. */
  validForMs?: number | null;
  receiptId?: string;
  /** Extra invalid-reason buckets (e.g. "not_run_budget", "cancelled") counted once each. */
  extraInvalidReasons?: string[];
  /** Planned pairs = dataset cases × repetitions. Defaults to pairs.length (no missed pairs). */
  plannedPairs?: number;
}

function parsePairsForReceipt(pairs: ExperimentPair[]): ExperimentPair[] {
  return pairs.map((pair, index) => {
    const parsed = ExperimentPairSchema.safeParse(pair);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `配对记录 #${index} 不合法`, { reasonCode: "invalid_pair" });
    }
    return parsed.data;
  });
}

/** Invalid-reason tally derivable from the pair list alone (completed pairs with null tokens → ledger_unknown). */
function derivePairInvalidReasons(pairs: ExperimentPair[]): Record<string, number> {
  const reasons: Record<string, number> = {};
  const add = (reason: string): void => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };
  for (const pair of pairs) {
    if (pair.status === "invalid") {
      add(pair.invalidReason ?? "unspecified");
      continue;
    }
    if (pair.outcome === null) {
      add("outcome_missing");
      continue;
    }
    if (pair.a.tokens === null || pair.b.tokens === null) add("ledger_unknown");
  }
  return reasons;
}

/**
 * Pure receipt computation from frozen spec + recorded pairs.
 *
 * - `total` = pairs.length (attempted pairs: completed + invalid).
 * - `comparable` = completed pairs with an outcome and known token ledgers;
 *   split into improved / equal / regressed / undecided.
 * - `invalid` = total - comparable (invalid pairs + completed pairs with
 *   outcome_missing or ledger_unknown).
 * - `tokenDelta.ratio` = (b - a) / a when a > 0, 0 when both are 0, null otherwise.
 * - `latencyDelta` = rounded mean latency over completed pairs with a known latency.
 * - decision:
 *   - comparable / plannedPairs < 0.9 (integer-exact 10·comparable < 9·planned)
 *     → "inconclusive" ["insufficient_comparable_pairs"];
 *   - any violated success criterion → "fail" with the violated criterion codes
 *     (min_comparable, min_improved, max_regressed, critical_regressions,
 *     token_delta; token ratio undeterminable alongside another violation adds
 *     token_delta_unknown);
 *   - criteria met but a pair was invalidated by A/B input drift → "inconclusive"
 *     ["a_input_mismatch" | "b_input_mismatch"];
 *   - criteria met but some pair had an unknown ledger → "inconclusive" ["ledger_unknown"];
 *   - criteria met but token ratio undeterminable → "inconclusive" ["token_delta_unknown"];
 *   - otherwise → "pass".
 */
export function computeReceipt(spec: ExperimentSpec, pairs: ExperimentPair[], opts: ComputeReceiptOptions): ExperimentReceipt {
  const parsedPairs = parsePairsForReceipt(pairs);

  const invalidReasons: Record<string, number> = {};
  const addReason = (reason: string): void => {
    invalidReasons[reason] = (invalidReasons[reason] ?? 0) + 1;
  };
  const completed: ExperimentPair[] = [];
  for (const pair of parsedPairs) {
    if (pair.status === "invalid") {
      addReason(pair.invalidReason ?? "unspecified");
      continue;
    }
    if (pair.outcome === null) {
      addReason("outcome_missing");
      continue;
    }
    if (pair.a.tokens === null || pair.b.tokens === null) {
      addReason("ledger_unknown");
      continue;
    }
    completed.push(pair);
  }
  for (const extra of opts.extraInvalidReasons ?? []) addReason(extra);

  let improved = 0;
  let equal = 0;
  let regressed = 0;
  let undecided = 0;
  let criticalRegressions = 0;
  let aTokens = 0;
  let bTokens = 0;
  let aLatencySum = 0;
  let bLatencySum = 0;
  let aLatencyCount = 0;
  let bLatencyCount = 0;
  for (const pair of completed) {
    switch (pair.outcome) {
      case "improved":
        improved += 1;
        break;
      case "equal":
        equal += 1;
        break;
      case "regressed":
        regressed += 1;
        break;
      default:
        undecided += 1;
    }
    if (pair.criticalRegression) criticalRegressions += 1;
    aTokens += pair.a.tokens ?? 0;
    bTokens += pair.b.tokens ?? 0;
    if (pair.a.latencyMs !== null) {
      aLatencySum += pair.a.latencyMs;
      aLatencyCount += 1;
    }
    if (pair.b.latencyMs !== null) {
      bLatencySum += pair.b.latencyMs;
      bLatencyCount += 1;
    }
  }

  const total = parsedPairs.length;
  const comparable = completed.length;
  const invalid = total - comparable;
  const gain = improved - regressed;
  const delta = bTokens - aTokens;
  const ratio = aTokens > 0 ? delta / aTokens : bTokens === 0 ? 0 : null;
  const aMs = aLatencyCount > 0 ? Math.round(aLatencySum / aLatencyCount) : 0;
  const bMs = bLatencyCount > 0 ? Math.round(bLatencySum / bLatencyCount) : 0;

  const plannedPairs = opts.plannedPairs ?? total;
  if (!Number.isInteger(plannedPairs) || plannedPairs < 0) {
    throw new RuntimeError("INVALID_COMMAND", "plannedPairs 不合法", { reasonCode: "invalid_planned_pairs" });
  }

  const failureReasons: string[] = [];
  let decision: ExperimentReceipt["decision"];
  if (plannedPairs === 0 || comparable * 10 < plannedPairs * 9) {
    decision = "inconclusive";
    failureReasons.push("insufficient_comparable_pairs");
  } else {
    const criteria = spec.successCriteria;
    const violations: string[] = [];
    if (comparable < criteria.minComparablePairs) violations.push("min_comparable");
    if (improved < criteria.minImproved) violations.push("min_improved");
    if (regressed > criteria.maxRegressed) violations.push("max_regressed");
    if (criticalRegressions > criteria.maxCriticalRegressions) violations.push("critical_regressions");
    const tokenUnknown = ratio === null;
    if (!tokenUnknown && ratio > criteria.maxTokenDeltaRatio) violations.push("token_delta");
    const ledgerUnknown = (invalidReasons.ledger_unknown ?? 0) > 0;
    const inputMismatch = (invalidReasons.a_input_mismatch ?? 0) + (invalidReasons.b_input_mismatch ?? 0) > 0;
    if (violations.length > 0) {
      decision = "fail";
      failureReasons.push(...violations);
      if (tokenUnknown) failureReasons.push("token_delta_unknown");
    } else if (inputMismatch) {
      // A/B request drift is an integrity failure: never pass, never just "insufficient".
      decision = "inconclusive";
      failureReasons.push((invalidReasons.a_input_mismatch ?? 0) > 0 ? "a_input_mismatch" : "b_input_mismatch");
    } else if (ledgerUnknown) {
      decision = "inconclusive";
      failureReasons.push("ledger_unknown");
    } else if (tokenUnknown) {
      decision = "inconclusive";
      failureReasons.push("token_delta_unknown");
    } else {
      decision = "pass";
    }
  }

  const validForMs = opts.validForMs === undefined ? RECEIPT_DEFAULT_VALID_FOR_MS : opts.validForMs;
  if (validForMs !== null && (!Number.isFinite(validForMs) || validForMs < 0)) {
    throw new RuntimeError("INVALID_COMMAND", "validForMs 不合法", { reasonCode: "invalid_valid_for" });
  }
  const validUntil = validForMs === null ? null : opts.now + validForMs;
  const receiptId = opts.receiptId ?? `rcp_${crypto.randomBytes(12).toString("hex")}`;

  const receipt: ExperimentReceipt = {
    schemaVersion: 1,
    receiptId,
    experimentId: spec.experimentId,
    workspaceId: spec.workspaceId,
    scenarioId: spec.scenarioId,
    scenarioGeneration: spec.scenarioGeneration,
    channel: spec.channel,
    kind: spec.kind,
    experienceId: spec.experienceId,
    versionId: spec.versionId,
    versionDigest: spec.versionDigest,
    configDigest: computeConfigDigest(spec),
    datasetVersion: spec.datasetVersion,
    rankVersion: spec.rankVersion,
    environmentClass: spec.environmentClass,
    pairCounts: { total, comparable, invalid, improved, equal, regressed, undecided },
    invalidReasons,
    criticalRegressions,
    gain,
    tokenDelta: { a: aTokens, b: bTokens, delta, ratio },
    latencyDelta: { aMs, bMs },
    decision,
    failureReasons,
    reviewerRef: opts.reviewerRef,
    issuedAt: opts.now,
    validUntil,
  };
  const parsedReceipt = ExperimentReceiptSchema.safeParse(receipt);
  if (!parsedReceipt.success) {
    throw new RuntimeError("INVALID_COMMAND", "收据字段不合法", { reasonCode: "invalid_receipt_fields" });
  }
  return parsedReceipt.data;
}

// ---------------------------------------------------------------------------
// Receipt verification (server-side recomputation)
// ---------------------------------------------------------------------------

export interface VerifyReceiptOptions {
  now: number;
  /** Planned pairs the receipt was issued against (dataset cases × repetitions). Defaults to pairs.length. */
  plannedPairs?: number;
  /**
   * Validity window the receipt must carry: expected validUntil = issuedAt + validForMs.
   * Defaults to 7 days (RECEIPT_DEFAULT_VALID_FOR_MS); null = no expiry. Pass the
   * same value used at issuance so an extended validUntil is detected as forged.
   */
  validForMs?: number | null;
}

export interface VerifyReceiptResult {
  valid: boolean;
  reasonCodes: string[];
}

/**
 * Recompute the receipt from (spec, pairs, plannedPairs) and compare every
 * derived field. Also checks receipt expiry (`now >= validUntil`) and that the
 * pair ids are unique. Never consults any client-supplied "passed" flag.
 */
export function verifyReceipt(
  receipt: ExperimentReceipt,
  spec: ExperimentSpec,
  pairs: ExperimentPair[],
  opts: VerifyReceiptOptions,
): VerifyReceiptResult {
  const reasons: string[] = [];
  const rawSchemaVersion = (receipt as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (rawSchemaVersion !== undefined && rawSchemaVersion !== 1) {
    return { valid: false, reasonCodes: ["schema_version_unsupported"] };
  }
  const parsedReceipt = ExperimentReceiptSchema.safeParse(receipt);
  const parsedSpec = ExperimentSpecSchema.safeParse(spec);
  if (!parsedSpec.success) return { valid: false, reasonCodes: ["spec_schema_invalid"] };
  const specCheck = validateSpecImmutable(parsedSpec.data);
  if (!specCheck.valid) reasons.push(...specCheck.reasonCodes);
  if (!parsedReceipt.success) return { valid: false, reasonCodes: [...new Set([...reasons, "receipt_schema_invalid"])] };
  const r = parsedReceipt.data;

  const parsedPairs: ExperimentPair[] = [];
  for (const pair of pairs) {
    const p = ExperimentPairSchema.safeParse(pair);
    if (!p.success) return { valid: false, reasonCodes: [...new Set([...reasons, "pair_schema_invalid"])] };
    parsedPairs.push(p.data);
  }
  const pairIds = new Set<string>();
  for (const pair of parsedPairs) {
    if (pairIds.has(pair.pairId)) reasons.push("duplicate_pair_ids");
    pairIds.add(pair.pairId);
  }

  // Extra (non-pair-derived) invalid reasons must be a known subset; anything else is forged.
  const baseInvalidReasons = derivePairInvalidReasons(parsedPairs);
  const extraInvalidReasons: string[] = [];
  let invalidReasonsForged = false;
  for (const [key, count] of Object.entries(r.invalidReasons)) {
    const base = baseInvalidReasons[key] ?? 0;
    if (!Number.isInteger(count) || count < 0 || count < base) {
      invalidReasonsForged = true;
      continue;
    }
    const extra = count - base;
    if (extra === 0) continue;
    if (!EXTRA_INVALID_REASON_SET.has(key) || extra > MAX_EXTRA_INVALID_REASON_COUNT) {
      invalidReasonsForged = true;
      continue;
    }
    for (let i = 0; i < extra; i += 1) extraInvalidReasons.push(key);
  }
  for (const [key, base] of Object.entries(baseInvalidReasons)) {
    if ((r.invalidReasons[key] ?? 0) < base) invalidReasonsForged = true;
  }
  if (invalidReasonsForged) reasons.push("invalid_reasons_mismatch");

  let validUntilInvalid = false;
  if (r.validUntil !== null && r.validUntil < r.issuedAt) validUntilInvalid = true;
  if (validUntilInvalid) reasons.push("valid_until_invalid");

  const expectedValidForMs = opts.validForMs === undefined ? RECEIPT_DEFAULT_VALID_FOR_MS : opts.validForMs;
  const expected = computeReceipt(parsedSpec.data, parsedPairs, {
    now: r.issuedAt,
    reviewerRef: r.reviewerRef,
    validForMs: expectedValidForMs,
    receiptId: r.receiptId,
    extraInvalidReasons,
    plannedPairs: opts.plannedPairs ?? parsedPairs.length,
  });

  const compare = (code: string, actual: unknown, wanted: unknown): void => {
    if (canonicalJson(actual) !== canonicalJson(wanted)) reasons.push(code);
  };
  compare("experiment_id_mismatch", r.experimentId, expected.experimentId);
  compare(
    "scope_mismatch",
    [r.workspaceId, r.scenarioId, r.scenarioGeneration, r.channel, r.kind],
    [expected.workspaceId, expected.scenarioId, expected.scenarioGeneration, expected.channel, expected.kind],
  );
  compare(
    "version_mismatch",
    [r.experienceId, r.versionId, r.versionDigest],
    [expected.experienceId, expected.versionId, expected.versionDigest],
  );
  compare("config_digest_mismatch", r.configDigest, expected.configDigest);
  compare("dataset_version_mismatch", r.datasetVersion, expected.datasetVersion);
  compare("rank_version_mismatch", r.rankVersion, expected.rankVersion);
  compare("environment_class_mismatch", r.environmentClass, expected.environmentClass);
  compare("pair_counts_mismatch", r.pairCounts, expected.pairCounts);
  compare("invalid_reasons_mismatch", r.invalidReasons, expected.invalidReasons);
  compare("critical_regressions_mismatch", r.criticalRegressions, expected.criticalRegressions);
  compare("gain_mismatch", r.gain, expected.gain);
  compare("token_delta_mismatch", r.tokenDelta, expected.tokenDelta);
  compare("latency_delta_mismatch", r.latencyDelta, expected.latencyDelta);
  compare("decision_mismatch", r.decision, expected.decision);
  compare("failure_reasons_mismatch", r.failureReasons, expected.failureReasons);
  compare("reviewer_ref_mismatch", r.reviewerRef, expected.reviewerRef);
  compare("valid_until_mismatch", r.validUntil, expected.validUntil);

  if (r.validUntil !== null && opts.now >= r.validUntil) reasons.push("receipt_expired");

  const reasonCodes = [...new Set(reasons)];
  return { valid: reasonCodes.length === 0, reasonCodes };
}
