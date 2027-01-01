// M8.3 C03 — deterministic receipt computation + verification (four failure receipts, forgery, expiry).
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  ExperimentKind,
  ExperimentPair,
  ExperimentPairOutcome,
  ExperimentReceipt,
  ExperimentSpec,
  ExperimentSuccessCriteria,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../../src/errors.js";
import {
  CANONICAL_FIELD_NOTE,
  EXTRA_INVALID_REASONS,
  RECEIPT_DEFAULT_VALID_FOR_MS,
  canonicalJson,
  computeConfigDigest,
  computeReceipt,
  computeSpecDigest,
  sha256Hex,
  validateSpecImmutable,
  verifyReceipt,
  type ComputeReceiptOptions,
  type ExperimentConfigParts,
} from "../../src/experience/receipt.js";
import { createExperimentSpec, type CreateExperimentSpecInput } from "../../src/experience/experiment.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const HASH_A = "a".repeat(64);

const STANDARD_CRITERIA: ExperimentSuccessCriteria = {
  minComparablePairs: 6,
  minImproved: 2,
  maxRegressed: 1,
  maxCriticalRegressions: 0,
  maxTokenDeltaRatio: 1.0,
};

function makeSpec(overrides: Partial<CreateExperimentSpecInput> = {}): ExperimentSpec {
  return createExperimentSpec({
    experimentId: "xexp_rcpt_01",
    workspaceId: "ws_f",
    scenarioId: "ops",
    scenarioGeneration: "gen_a",
    channel: "web",
    kind: "end_to_end",
    experienceId: "exp_card_a",
    versionId: "xv_card_a",
    versionDigest: HASH_A,
    methodKey: "m.card_a",
    ruleVersion: "m8-rule-1",
    rankVersion: "m8-rank-1",
    datasetVersion: "dsv_1",
    datasetDigest: "dataset_digest_1",
    resourceGeneration: "rev_1",
    resourceDigest: "rds_1",
    modelRef: "provider/model-x",
    modelParamsDigest: "params_1",
    frozenMemoryDigest: "fmem_1",
    frozenInputDigest: "finput_1",
    toolSet: ["read_logs"],
    budgetLimit: { maxTokens: 1_000_000, maxPairs: 100 },
    repetitions: 1,
    seed: 7,
    successCriteria: STANDARD_CRITERIA,
    environmentClass: "synthetic",
    createdAt: NOW,
    ...overrides,
  });
}

interface PairOptions {
  status?: "completed" | "invalid";
  invalidReason?: string | null;
  critical?: boolean;
  aTokens?: number | null;
  bTokens?: number | null;
  aLatency?: number | null;
  bLatency?: number | null;
  caseId?: string;
}

let pairCounter = 0;
function pair(outcome: ExperimentPairOutcome | null, opts: PairOptions = {}): ExperimentPair {
  pairCounter += 1;
  const id = opts.caseId ?? `case_${String(pairCounter).padStart(2, "0")}`;
  const status = opts.status ?? (outcome === null ? "invalid" : "completed");
  return {
    pairId: `pair_${id}`,
    caseId: id,
    repetition: 0,
    order: "ab",
    status,
    invalidReason: opts.invalidReason ?? null,
    outcome: status === "invalid" ? null : outcome,
    criticalRegression: opts.critical ?? false,
    a: {
      tokens: opts.aTokens === undefined ? 100 : opts.aTokens,
      latencyMs: opts.aLatency === undefined ? 200 : opts.aLatency,
      inputDigest: "1".repeat(64),
      outputDigest: "2".repeat(64),
    },
    b: {
      tokens: opts.bTokens === undefined ? 120 : opts.bTokens,
      latencyMs: opts.bLatency === undefined ? 260 : opts.bLatency,
      inputDigest: "3".repeat(64),
      outputDigest: "4".repeat(64),
    },
  };
}

function pairsFrom(outcomes: ExperimentPairOutcome[], opts: PairOptions = {}): ExperimentPair[] {
  return outcomes.map((outcome) => pair(outcome, opts));
}

function compute(spec: ExperimentSpec, pairs: ExperimentPair[], opts: Partial<ComputeReceiptOptions> = {}): ExperimentReceipt {
  return computeReceipt(spec, pairs, { now: NOW, reviewerRef: "reviewer_1", receiptId: "rcp_test_0001", ...opts });
}

function expectRuntimeError(fn: () => unknown, code: string, reasonCode: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    expect((err as RuntimeError).code).toBe(code);
    expect((err as RuntimeError).details.reasonCode).toBe(reasonCode);
    return;
  }
  throw new Error(`expected RuntimeError ${code}/${reasonCode}`);
}

describe("config digest, spec digest and canonical encoding", () => {
  it("computeConfigDigest covers the documented frozen fields and is order-insensitive for toolSet", () => {
    const parts: ExperimentConfigParts = {
      kind: "end_to_end",
      versionDigest: HASH_A,
      ruleVersion: "m8-rule-1",
      rankVersion: "m8-rank-1",
      datasetVersion: "dsv_1",
      datasetDigest: "dataset_digest_1",
      resourceGeneration: "rev_1",
      resourceDigest: "rds_1",
      modelRef: "provider/model-x",
      modelParamsDigest: "params_1",
      frozenMemoryDigest: "fmem_1",
      frozenInputDigest: "finput_1",
      toolSet: ["b_tool", "a_tool"],
      seed: 7,
      repetitions: 1,
      successCriteria: STANDARD_CRITERIA,
    };
    const digest = computeConfigDigest(parts);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).toBe(computeConfigDigest({ ...parts, toolSet: ["a_tool", "b_tool"] }));
    expect(digest).toBe(computeConfigDigest({ ...parts, toolSet: ["a_tool", "b_tool", "a_tool"] }));

    // Exact documented encoding: sha256 over canonical JSON of these fields.
    const expected = crypto
      .createHash("sha256")
      .update(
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
          toolSet: ["a_tool", "b_tool"],
          seed: parts.seed,
          repetitions: parts.repetitions,
          successCriteria: {
            minComparablePairs: 6,
            minImproved: 2,
            maxRegressed: 1,
            maxCriticalRegressions: 0,
            maxTokenDeltaRatio: 1.0,
          },
        }),
      )
      .digest("hex");
    expect(digest).toBe(expected);

    const mutations: Array<Partial<ExperimentConfigParts>> = [
      { kind: "method_gain" as ExperimentKind },
      { versionDigest: "b".repeat(64) },
      { ruleVersion: "m8-rule-2" },
      { rankVersion: "m8-rank-2" },
      { datasetVersion: "dsv_2" },
      { datasetDigest: "dataset_digest_2" },
      { resourceGeneration: "rev_2" },
      { resourceDigest: "rds_2" },
      { modelRef: "provider/model-y" },
      { modelRef: null },
      { modelParamsDigest: "params_2" },
      { frozenMemoryDigest: "fmem_2" },
      { frozenInputDigest: "finput_2" },
      { toolSet: ["a_tool"] },
      { seed: 8 },
      { repetitions: 2 },
      { successCriteria: { ...STANDARD_CRITERIA, minImproved: 3 } },
      { successCriteria: { ...STANDARD_CRITERIA, maxTokenDeltaRatio: 0.5 } },
    ];
    for (const mutation of mutations) {
      expect(computeConfigDigest({ ...parts, ...mutation })).not.toBe(digest);
    }
    expect(canonicalJson({ b: 1, a: [1, { d: null, c: "x" }], z: undefined })).toBe('{"a":[1,{"c":"x","d":null}],"b":1}');
    expect(CANONICAL_FIELD_NOTE).toContain("toolSet");
  });

  it("spec digest is immutable: validateSpecImmutable recomputes digest and schema; receipt configDigest matches the spec", () => {
    const spec = makeSpec({ toolSet: ["read_logs", "read_evidence"] });
    expect(computeSpecDigest(spec)).toBe(spec.digest);
    expect(computeSpecDigest({ ...spec, digest: undefined } as unknown as ExperimentSpec)).toBe(spec.digest);
    expect(validateSpecImmutable(spec)).toEqual({ valid: true, reasonCodes: [] });
    expect(validateSpecImmutable({ ...spec, budgetLimit: { maxTokens: 1, maxPairs: 100 } })).toEqual({
      valid: false,
      reasonCodes: ["spec_digest_mismatch"],
    });
    expect(validateSpecImmutable({ ...spec, seed: 8 }).valid).toBe(false);
    expect(validateSpecImmutable({ ...spec, digest: "not-a-digest" }).reasonCodes).toEqual(["spec_schema_invalid"]);

    const receipt = compute(spec, pairsFrom(["improved", "improved"]));
    expect(receipt.configDigest).toBe(computeConfigDigest(spec));
    expect(receipt.versionDigest).toBe(spec.versionDigest);
    expect(receipt.rankVersion).toBe(spec.rankVersion);
    expect(receipt.datasetVersion).toBe(spec.datasetVersion);
  });
});

describe("computeReceipt decisions", () => {
  it("pass: all criteria met, token ratio within limits, 7-day validity by default", () => {
    const spec = makeSpec();
    const pairs = pairsFrom(["improved", "improved", "improved", "equal", "equal", "equal", "equal", "equal", "undecided", "regressed"]);
    const receipt = compute(spec, pairs);
    expect(receipt.decision).toBe("pass");
    expect(receipt.failureReasons).toEqual([]);
    expect(receipt.pairCounts).toEqual({ total: 10, comparable: 10, invalid: 0, improved: 3, equal: 5, regressed: 1, undecided: 1 });
    expect(receipt.invalidReasons).toEqual({});
    expect(receipt.criticalRegressions).toBe(0);
    expect(receipt.gain).toBe(2);
    expect(receipt.tokenDelta).toEqual({ a: 1000, b: 1200, delta: 200, ratio: 0.2 });
    expect(receipt.latencyDelta).toEqual({ aMs: 200, bMs: 260 });
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      receiptId: "rcp_test_0001",
      experimentId: "xexp_rcpt_01",
      workspaceId: "ws_f",
      scenarioId: "ops",
      scenarioGeneration: "gen_a",
      channel: "web",
      kind: "end_to_end",
      experienceId: "exp_card_a",
      versionId: "xv_card_a",
      environmentClass: "synthetic",
      reviewerRef: "reviewer_1",
      issuedAt: NOW,
      validUntil: NOW + 7 * DAY,
    });
    expect(RECEIPT_DEFAULT_VALID_FOR_MS).toBe(7 * DAY);
    expect(verifyReceipt(receipt, spec, pairs, { now: NOW, plannedPairs: 10 })).toEqual({ valid: true, reasonCodes: [] });
    expect(verifyReceipt(receipt, spec, pairs, { now: NOW + 7 * DAY - 1 }).valid).toBe(true);
  });

  it("method effective but recall wrong: end_to_end positive gains are outweighed by negative-case regressions → fail", () => {
    const spec = makeSpec({ kind: "end_to_end" });
    // 6 improved on applicable positive cases, 1 equal, 3 regressed on distractor/negative cases; one critical regression.
    const pairs = [
      ...pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved", "equal"]),
      pair("regressed", { critical: true }),
      pair("regressed"),
      pair("regressed"),
    ];
    const receipt = compute(spec, pairs);
    expect(receipt.decision).toBe("fail");
    expect(receipt.failureReasons).toEqual(["max_regressed", "critical_regressions"]);
    expect(receipt.gain).toBe(3);
    expect(receipt.criticalRegressions).toBe(1);
    expect(receipt.pairCounts).toMatchObject({ improved: 6, equal: 1, regressed: 3 });
    const verified = verifyReceipt(receipt, spec, pairs, { now: NOW, plannedPairs: 10 });
    expect(verified).toEqual({ valid: true, reasonCodes: [] }); // a genuine fail receipt verifies, it just cannot approve
  });

  it("no gain high cost: token ratio above maxTokenDeltaRatio → fail; exactly at the limit passes", () => {
    const spec = makeSpec();
    const noGain = [
      ...pairsFrom(["improved", "improved", "equal", "equal", "equal", "equal", "equal", "equal", "equal", "equal"], { aTokens: 100, bTokens: 300 }),
    ];
    const receipt = compute(spec, noGain);
    expect(receipt.decision).toBe("fail");
    expect(receipt.failureReasons).toEqual(["token_delta"]);
    expect(receipt.gain).toBe(2);
    expect(receipt.tokenDelta).toEqual({ a: 1000, b: 3000, delta: 2000, ratio: 2 });
    expect(verifyReceipt(receipt, spec, noGain, { now: NOW, plannedPairs: 10 }).valid).toBe(true);

    // Ratio exactly 1.0 is allowed (maxTokenDeltaRatio is inclusive).
    const atLimit = pairsFrom(["improved", "improved", "equal", "equal", "equal", "equal", "equal", "equal", "equal", "equal"], { aTokens: 100, bTokens: 200 });
    const atLimitReceipt = compute(spec, atLimit);
    expect(atLimitReceipt.tokenDelta.ratio).toBe(1);
    expect(atLimitReceipt.decision).toBe("pass");
  });

  it("missed half pairs: comparable / plannedPairs below 90% → inconclusive regardless of outcomes", () => {
    const spec = makeSpec();
    const sixImproved = pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved"]);
    const half = compute(spec, sixImproved, { plannedPairs: 12 });
    expect(half.decision).toBe("inconclusive");
    expect(half.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(half.pairCounts).toMatchObject({ total: 6, comparable: 6, invalid: 0 });
    expect(verifyReceipt(half, spec, sixImproved, { now: NOW, plannedPairs: 12 }).valid).toBe(true);

    // Boundary: 9 / 10 = 90% is enough; 8 / 10 is not.
    const nine = compute(spec, sixImproved.concat(pairsFrom(["equal", "equal", "equal"])), { plannedPairs: 10 });
    expect(nine.decision).toBe("pass");
    const eight = compute(spec, sixImproved.concat(pairsFrom(["equal", "equal"])), { plannedPairs: 10 });
    expect(eight.decision).toBe("inconclusive");
    expect(eight.failureReasons).toEqual(["insufficient_comparable_pairs"]);

    // No planned pairs at all → inconclusive.
    expect(compute(spec, [], { plannedPairs: 0 }).decision).toBe("inconclusive");
    expect(compute(spec, [], { plannedPairs: 6 }).decision).toBe("inconclusive");
  });

  it("zero-token and unknown token ratio: 0/0 → ratio 0; a=0,b>0 → ratio null → inconclusive token_delta_unknown (or fail with other violations)", () => {
    const spec = makeSpec();
    const zeros = pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved"], { aTokens: 0, bTokens: 0 });
    const zeroReceipt = compute(spec, zeros);
    expect(zeroReceipt.tokenDelta).toEqual({ a: 0, b: 0, delta: 0, ratio: 0 });
    expect(zeroReceipt.decision).toBe("pass");

    const unknownRatio = pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved"], { aTokens: 0, bTokens: 50 });
    const unknownReceipt = compute(spec, unknownRatio);
    expect(unknownReceipt.tokenDelta.ratio).toBeNull();
    expect(unknownReceipt.decision).toBe("inconclusive");
    expect(unknownReceipt.failureReasons).toEqual(["token_delta_unknown"]);
    expect(verifyReceipt(unknownReceipt, spec, unknownRatio, { now: NOW, plannedPairs: 6 }).valid).toBe(true);

    // Other criteria violated too → fail, listing both.
    const lowImprovement = pairsFrom(["improved", "equal", "equal", "equal", "equal", "equal"], { aTokens: 0, bTokens: 50 });
    const lowReceipt = compute(spec, lowImprovement);
    expect(lowReceipt.decision).toBe("fail");
    expect(lowReceipt.failureReasons).toEqual(["min_improved", "token_delta_unknown"]);
  });

  it("lists every violated criterion: min_comparable, min_improved, max_regressed, critical_regressions, token_delta", () => {
    const strict = makeSpec({
      successCriteria: { minComparablePairs: 10, minImproved: 4, maxRegressed: 0, maxCriticalRegressions: 0, maxTokenDeltaRatio: 0.5 },
    });
    // 9 comparable of 10 planned (exactly 90%) → completeness is fine, so every criterion is evaluated.
    // B spends 160 tokens vs A's 100 → ratio 0.6 > 0.5.
    const cheap = { bTokens: 160 };
    const pairs = [
      pair("equal", cheap),
      pair("equal", cheap),
      pair("equal", cheap),
      pair("equal", cheap),
      pair("equal", cheap),
      pair("equal", cheap),
      pair("improved", cheap),
      pair("regressed", { ...cheap, critical: true }),
      pair("regressed", cheap),
      pair(null, { status: "invalid", invalidReason: "a_timeout", aTokens: null, bTokens: null }),
    ];
    const receipt = compute(strict, pairs, { plannedPairs: 10 });
    expect(receipt.decision).toBe("fail");
    expect(receipt.failureReasons).toEqual([
      "min_comparable",
      "min_improved",
      "max_regressed",
      "critical_regressions",
      "token_delta",
    ]);
    expect(receipt.criticalRegressions).toBe(1);
    expect(receipt.gain).toBe(-1);
    expect(receipt.tokenDelta.ratio).toBeGreaterThan(0.5);
    expect(verifyReceipt(receipt, strict, pairs, { now: NOW, plannedPairs: 10 }).valid).toBe(true);
  });

  it("ledger_unknown completed pairs (null tokens) are excluded as invalid and block a pass; 5/6 is insufficient", () => {
    const spec = makeSpec();
    const pairs = [
      ...pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved", "improved", "improved", "improved", "improved"]),
    ];
    pairs[9] = { ...pairs[9], b: { ...pairs[9].b, tokens: null } };
    const receipt = compute(spec, pairs);
    expect(receipt.decision).toBe("inconclusive");
    expect(receipt.failureReasons).toEqual(["ledger_unknown"]);
    expect(receipt.invalidReasons).toEqual({ ledger_unknown: 1 });
    expect(receipt.pairCounts).toEqual({ total: 10, comparable: 9, invalid: 1, improved: 9, equal: 0, regressed: 0, undecided: 0 });
    expect(receipt.tokenDelta).toEqual({ a: 900, b: 1080, delta: 180, ratio: 0.2 });
    expect(verifyReceipt(receipt, spec, pairs, { now: NOW, plannedPairs: 10 }).valid).toBe(true);

    const six = pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved"]);
    six[5] = { ...six[5], a: { ...six[5].a, tokens: null } };
    const sixReceipt = compute(spec, six);
    expect(sixReceipt.decision).toBe("inconclusive");
    expect(sixReceipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(sixReceipt.invalidReasons).toEqual({ ledger_unknown: 1 });
  });

  it("completed pair without outcome → invalid outcome_missing; invalid pairs tally reasons and extraInvalidReasons", () => {
    const spec = makeSpec();
    const pairs: ExperimentPair[] = [
      pair(null, { status: "invalid", invalidReason: "a_timeout", aTokens: null, bTokens: null }),
      pair(null, { status: "invalid", invalidReason: "b_error", aTokens: 100, bTokens: null }),
      pair(null, { status: "invalid", invalidReason: null, aTokens: null, bTokens: null }),
      pair(null, { status: "completed", invalidReason: null }),
      pair("improved"),
    ];
    const receipt = compute(spec, pairs, { plannedPairs: 6, extraInvalidReasons: ["not_run_budget"] });
    expect(receipt.invalidReasons).toEqual({ a_timeout: 1, b_error: 1, unspecified: 1, outcome_missing: 1, not_run_budget: 1 });
    expect(receipt.pairCounts).toEqual({ total: 5, comparable: 1, invalid: 4, improved: 1, equal: 0, regressed: 0, undecided: 0 });
    expect(receipt.decision).toBe("inconclusive");
    expect(receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(verifyReceipt(receipt, spec, pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
    expect(EXTRA_INVALID_REASONS).toContain("not_run_budget");
  });

  it("A/B input differs (pair invalidated as a_input_mismatch / b_input_mismatch) can never pass", () => {
    const spec = makeSpec();
    const base = pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved", "improved", "improved", "improved", "improved"]);
    const withMismatch = [...base.slice(0, 9), pair(null, { status: "invalid", invalidReason: "a_input_mismatch", aTokens: null, bTokens: null })];
    const receipt = compute(spec, withMismatch);
    expect(receipt.pairCounts).toMatchObject({ total: 10, comparable: 9, invalid: 1, improved: 9 });
    expect(receipt.decision).toBe("inconclusive");
    expect(receipt.failureReasons).toEqual(["a_input_mismatch"]);
    expect(verifyReceipt(receipt, spec, withMismatch, { now: NOW, plannedPairs: 10 }).valid).toBe(true);

    const bMismatch = [...base.slice(0, 9), pair(null, { status: "invalid", invalidReason: "b_input_mismatch", aTokens: 100, bTokens: 120 })];
    const bReceipt = compute(spec, bMismatch);
    expect(bReceipt.decision).toBe("inconclusive");
    expect(bReceipt.failureReasons).toEqual(["b_input_mismatch"]);

    // ... and when criteria are also violated the decision is fail, never pass.
    // 9 comparable of 10 (1 input mismatch) with only 1 improvement → min_improved violated → fail.
    const failingMismatch = [
      ...base.slice(0, 1),
      ...pairsFrom(["equal", "equal", "equal", "equal", "equal", "equal", "equal", "equal"]),
      pair(null, { status: "invalid", invalidReason: "a_input_mismatch" }),
    ];
    expect(failingMismatch).toHaveLength(10);
    const failReceipt = compute(spec, failingMismatch);
    expect(failReceipt.pairCounts).toMatchObject({ total: 10, comparable: 9, invalid: 1, improved: 1 });
    expect(failReceipt.decision).toBe("fail");
    expect(failReceipt.failureReasons).toEqual(["min_improved"]);
  });

  it("is deterministic: identical inputs and receiptId reproduce an identical receipt; validUntil null never expires", () => {
    const spec = makeSpec();
    const pairs = pairsFrom(["improved", "improved", "improved", "equal", "equal", "equal"]);
    const a = compute(spec, pairs);
    const b = compute(spec, pairs);
    expect(canonicalJson(a)).toBe(canonicalJson(b));

    const forever = compute(spec, pairs, { validForMs: null });
    expect(forever.validUntil).toBeNull();
    expect(verifyReceipt(forever, spec, pairs, { now: NOW + 1000 * DAY, validForMs: null }).valid).toBe(true);
    const shortLived = compute(spec, pairs, { validForMs: 1000 });
    expect(shortLived.validUntil).toBe(NOW + 1000);
    expect(verifyReceipt(shortLived, spec, pairs, { now: NOW + 999, validForMs: 1000 }).valid).toBe(true);
    expect(verifyReceipt(shortLived, spec, pairs, { now: NOW + 1000, validForMs: 1000 })).toEqual({ valid: false, reasonCodes: ["receipt_expired"] });
    // Verified against the default 7-day window the shortened validity looks forged.
    expect(verifyReceipt(shortLived, spec, pairs, { now: NOW }).reasonCodes).toContain("valid_until_mismatch");

    // Different reviewer → recomputation with the receipt's own reviewerRef stays consistent; tamper detection below.
    const reviewed = compute(spec, pairs, { reviewerRef: "reviewer_2" });
    expect(reviewed.reviewerRef).toBe("reviewer_2");
    expect(verifyReceipt(reviewed, spec, pairs, { now: NOW }).valid).toBe(true);
  });

  it("rejects malformed pair records and invalid options", () => {
    const spec = makeSpec();
    expectRuntimeError(() => compute(spec, [{ pairId: "x" } as unknown as ExperimentPair]), "INVALID_COMMAND", "invalid_pair");
    expectRuntimeError(() => compute(spec, pairsFrom(["improved"]), { plannedPairs: -1 }), "INVALID_COMMAND", "invalid_planned_pairs");
    expectRuntimeError(() => compute(spec, pairsFrom(["improved"]), { validForMs: -5 }), "INVALID_COMMAND", "invalid_valid_for");
  });
});

describe("verifyReceipt: recomputation, forgery and expiry detection", () => {
  it("rejects forged fields on a failing receipt (never trusts a client-supplied pass)", () => {
    const spec = makeSpec();
    const pairs = [
      ...pairsFrom(["improved", "improved", "improved", "equal", "equal", "equal"]),
      pair("regressed"),
      pair("regressed"),
      pair("regressed"),
      pair("regressed"),
    ];
    const failing = compute(spec, pairs);
    expect(failing.decision).toBe("fail");
    expect(failing.failureReasons).toEqual(["max_regressed"]);

    const forged: Array<[string, Partial<ExperimentReceipt>, string]> = [
      ["decision → pass", { decision: "pass" }, "decision_mismatch"],
      ["failureReasons emptied", { failureReasons: [] }, "failure_reasons_mismatch"],
      ["gain", { gain: 10 }, "gain_mismatch"],
      ["pairCounts.regressed", { pairCounts: { ...failing.pairCounts, regressed: 0, improved: 7 } }, "pair_counts_mismatch"],
      ["criticalRegressions", { criticalRegressions: 1 }, "critical_regressions_mismatch"],
      ["tokenDelta", { tokenDelta: { ...failing.tokenDelta, ratio: 0 } }, "token_delta_mismatch"],
      ["latencyDelta", { latencyDelta: { aMs: 1, bMs: 2 } }, "latency_delta_mismatch"],
      ["versionDigest", { versionDigest: "b".repeat(64) }, "version_mismatch"],
      ["versionId", { versionId: "xv_other_01" }, "version_mismatch"],
      ["experienceId", { experienceId: "exp_other" }, "version_mismatch"],
      ["configDigest", { configDigest: "f".repeat(64) }, "config_digest_mismatch"],
      ["rankVersion", { rankVersion: "m8-rank-9" }, "rank_version_mismatch"],
      ["datasetVersion", { datasetVersion: "dsv_9" }, "dataset_version_mismatch"],
      ["environmentClass", { environmentClass: "authorized" }, "environment_class_mismatch"],
      ["scenarioId", { scenarioId: "other" }, "scope_mismatch"],
      ["workspaceId", { workspaceId: "ws_other" }, "scope_mismatch"],
      ["channel", { channel: "api" }, "scope_mismatch"],
      ["kind", { kind: "method_gain" }, "scope_mismatch"],
      ["experimentId", { experimentId: "xexp_other_01" }, "experiment_id_mismatch"],
      ["validUntil", { validUntil: failing.validUntil! + 1 }, "valid_until_mismatch"],
      ["validUntil before issuedAt", { validUntil: failing.issuedAt - 1 }, "valid_until_invalid"],
    ];
    for (const [label, patch, reasonCode] of forged) {
      const result = verifyReceipt({ ...failing, ...patch }, spec, pairs, { now: NOW, plannedPairs: 10 });
      expect(result.valid, label).toBe(false);
      expect(result.reasonCodes, label).toContain(reasonCode);
    }

    // Forged invalidReasons: inventing a bucket, inflating a derived bucket, dropping a derived bucket.
    const forgedInvalidReasons: Array<Record<string, number>> = [
      { ...failing.invalidReasons, ledger_unknown: 1 },
      { ...failing.invalidReasons, made_up: 1 },
    ];
    for (const invalidReasons of forgedInvalidReasons) {
      const result = verifyReceipt({ ...failing, invalidReasons }, spec, pairs, { now: NOW, plannedPairs: 10 });
      expect(result.valid).toBe(false);
      expect(result.reasonCodes).toContain("invalid_reasons_mismatch");
    }

    const withInvalid = [
      pair(null, { status: "invalid", invalidReason: "a_timeout" }),
      pair("improved"),
      pair("improved"),
      pair("improved"),
      pair("improved"),
      pair("improved"),
      pair("improved"),
      pair("improved"),
      pair("improved"),
      pair("improved"),
    ];
    const genuine = compute(spec, withInvalid);
    expect(genuine.invalidReasons).toEqual({ a_timeout: 1 });
    expect(verifyReceipt(genuine, spec, withInvalid, { now: NOW, plannedPairs: 10 }).valid).toBe(true);
    const forgedVariants: Array<Record<string, number>> = [
      { a_timeout: 2 },
      { a_timeout: 1, not_run_budget: 200 },
      { a_timeout: 0 },
      {},
      { a_timeout: 1, b_error: 1 },
    ];
    for (const invalidReasons of forgedVariants) {
      const result = verifyReceipt({ ...genuine, invalidReasons }, spec, withInvalid, { now: NOW, plannedPairs: 10 });
      expect(result.valid).toBe(false);
      expect(result.reasonCodes).toContain("invalid_reasons_mismatch");
    }
    // A known allowlisted extra bucket is accepted only with the matching recomputation.
    const withExtra = compute(spec, withInvalid, { plannedPairs: 10, extraInvalidReasons: ["not_run_budget"] });
    expect(verifyReceipt(withExtra, spec, withInvalid, { now: NOW, plannedPairs: 10 }).valid).toBe(true);
  });

  it("rejects a genuine receipt presented with a different pair list or wrong plannedPairs", () => {
    const spec = makeSpec();
    const ten = pairsFrom(["improved", "improved", "improved", "improved", "improved", "improved", "equal", "equal", "equal", "equal"]);
    const receipt = compute(spec, ten, { plannedPairs: 10 });
    expect(receipt.decision).toBe("pass");

    // Drop two pairs (e.g. the regressed ones were removed) → counts no longer recompute.
    const dropped = ten.slice(0, 8);
    const r1 = verifyReceipt(receipt, spec, dropped, { now: NOW, plannedPairs: 10 });
    expect(r1.valid).toBe(false);
    expect(r1.reasonCodes).toContain("pair_counts_mismatch");

    // Same pairs, but verified as if only 8 were planned → decision recomputes differently.
    const r2 = verifyReceipt(receipt, spec, dropped, { now: NOW, plannedPairs: 8 });
    expect(r2.valid).toBe(false);

    // Duplicate pairIds inflate counts.
    const duplicated = [...dropped, dropped[0]];
    const r3 = verifyReceipt(receipt, spec, duplicated, { now: NOW, plannedPairs: 10 });
    expect(r3.valid).toBe(false);
    expect(r3.reasonCodes).toContain("duplicate_pair_ids");

    // Wrong plannedPairs changes the completeness decision.
    const r4 = verifyReceipt(receipt, spec, ten, { now: NOW, plannedPairs: 20 });
    expect(r4.valid).toBe(false);
    expect(r4.reasonCodes).toContain("decision_mismatch");
  });

  it("rejects expired receipts, unsupported schema versions, tampered specs and bad pair records", () => {
    const spec = makeSpec();
    const pairs = pairsFrom(["improved", "improved", "improved", "equal", "equal", "equal"]);
    const receipt = compute(spec, pairs);

    expect(verifyReceipt(receipt, spec, pairs, { now: NOW }).valid).toBe(true);
    expect(verifyReceipt(receipt, spec, pairs, { now: receipt.validUntil! - 1 }).valid).toBe(true);
    const expired = verifyReceipt(receipt, spec, pairs, { now: receipt.validUntil! });
    expect(expired).toEqual({ valid: false, reasonCodes: ["receipt_expired"] });

    const v2 = verifyReceipt({ ...receipt, schemaVersion: 2 } as unknown as ExperimentReceipt, spec, pairs, { now: NOW });
    expect(v2).toEqual({ valid: false, reasonCodes: ["schema_version_unsupported"] });
    const broken = verifyReceipt({ ...receipt, receiptId: "bad id" } as unknown as ExperimentReceipt, spec, pairs, { now: NOW });
    expect(broken).toEqual({ valid: false, reasonCodes: ["receipt_schema_invalid"] });

    // Tampered spec: its digest no longer matches its fields → verifier refuses even if the receipt matches it.
    const tamperedSpec = { ...spec, seed: spec.seed + 1 };
    const tamperedReceipt = compute(tamperedSpec, pairs);
    const specResult = verifyReceipt(tamperedReceipt, tamperedSpec, pairs, { now: NOW });
    expect(specResult.valid).toBe(false);
    expect(specResult.reasonCodes).toContain("spec_digest_mismatch");

    const badPairs = verifyReceipt(receipt, spec, [{ pairId: "broken" } as unknown as ExperimentPair], { now: NOW });
    expect(badPairs).toEqual({ valid: false, reasonCodes: ["pair_schema_invalid"] });
  });

  it("recomputes the receipt a server would issue for the same pairs (service integration shape)", () => {
    const spec = makeSpec({ datasetVersion: "dsv_9" });
    const pairs = pairsFrom(["improved", "improved", "improved", "improved", "equal", "equal", "equal", "undecided"]);
    const issued = computeReceipt(spec, pairs, { now: NOW + 5000, reviewerRef: "reviewer_final", receiptId: "rcp_recomputed_1" });
    const serverRecomputed = computeReceipt(spec, pairs, { now: issued.issuedAt, reviewerRef: "reviewer_final", receiptId: issued.receiptId });
    expect(canonicalJson(serverRecomputed)).toBe(canonicalJson(issued));
    expect(issued.decision).toBe("pass");
    expect(verifyReceipt(issued, spec, pairs, { now: NOW + 5000 }).valid).toBe(true);
    // SHA-256 helper matches Node's crypto.
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
