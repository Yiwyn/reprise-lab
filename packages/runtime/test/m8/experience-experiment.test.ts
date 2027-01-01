// M8.3 C03 — frozen spec, dataset loader, paired runner, blind grading, resume/budget/cancel (T24, T25).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExperimentPair, ExperimentSpec } from "@reprise-lab/protocol";
import { RuntimeError } from "../../src/errors.js";
import {
  DEFAULT_CASE_TIMEOUT_MS,
  DEFAULT_SUCCESS_CRITERIA,
  createExperimentSpec,
  defaultSuccessCriteria,
  experimentDatasetDigest,
  experimentPlannedPairs,
  experimentRequestDigest,
  loadExperimentDataset,
  mulberry32,
  normalizeRequestDiff,
  parseExperimentDataset,
  runExperiment,
  sha256Hex,
  validateSpecImmutable,
  verifyReceipt,
  type CreateExperimentSpecInput,
  type ExperimentDataset,
  type ExperimentDriver,
  type ExperimentGradeInput,
  type ExperimentGradeResult,
  type ExperimentPairSideInput,
  type ExperimentPairSideResult,
} from "../../src/experience/experiment.js";
import { makeAgentHome, makeClock, type TestClock, type TestHome } from "./experience-f-helpers.js";

const NOW = 1_800_000_000_000;
const HASH_A = "a".repeat(64);

let home: TestHome | null = null;
let clock: TestClock = makeClock(NOW);

afterEach(() => {
  home?.cleanup();
  home = null;
});

function expectRuntimeError(fn: () => unknown, code: string, reasonCode: string): RuntimeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    const runtimeError = err as RuntimeError;
    expect(runtimeError.code).toBe(code);
    expect(runtimeError.details.reasonCode).toBe(reasonCode);
    return runtimeError;
  }
  throw new Error(`expected RuntimeError ${code}/${reasonCode}`);
}

async function expectRejects(promise: Promise<unknown>, code: string, reasonCode: string): Promise<RuntimeError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    const runtimeError = err as RuntimeError;
    expect(runtimeError.code).toBe(code);
    expect(runtimeError.details.reasonCode).toBe(reasonCode);
    return runtimeError;
  }
  throw new Error(`expected rejected RuntimeError ${code}/${reasonCode}`);
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function makeDataset(
  caseSpecs: Array<{ caseId: string; applicable?: boolean; critical?: boolean; prompt?: string }>,
  overrides: Record<string, unknown> = {},
): ExperimentDataset {
  return parseExperimentDataset({
    datasetId: "ds_ops_v1",
    datasetVersion: "dsv_1",
    scenarioId: "ops",
    channel: "web",
    cases: caseSpecs.map((spec) => ({
      caseId: spec.caseId,
      prompt: spec.prompt ?? `synthetic prompt ${spec.caseId}`,
      applicable: spec.applicable ?? true,
      critical: spec.critical ?? false,
      criteria: { requireAny: [["[[OK]]"]], forbid: ["[[FORBID]]"], criticalForbid: ["[[CRIT]]"] },
    })),
    ...overrides,
  });
}

function makeSpec(dataset: ExperimentDataset, overrides: Partial<CreateExperimentSpecInput> = {}): ExperimentSpec {
  return createExperimentSpec({
    experimentId: "xexp_f_demo_01",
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
    datasetVersion: dataset.datasetVersion,
    datasetDigest: dataset.digest,
    resourceGeneration: "rev_1",
    resourceDigest: "rds_1",
    modelRef: "provider/model-x",
    modelParamsDigest: "params_1",
    frozenMemoryDigest: "fmem_1",
    frozenInputDigest: "finput_1",
    toolSet: ["read_logs", "read_evidence", "read_logs"],
    budgetLimit: { maxTokens: 100_000, maxPairs: 100 },
    repetitions: 1,
    seed: 7,
    environmentClass: "synthetic",
    successCriteria: { minComparablePairs: 6, minImproved: 2, maxRegressed: 0, maxCriticalRegressions: 0, maxTokenDeltaRatio: 1.0 },
    createdAt: NOW,
    ...overrides,
  });
}

interface FakeBehavior {
  output?: string;
  tokens?: number | null;
  latencyMs?: number | null;
  delayMs?: number;
  error?: string;
  hang?: boolean;
  inputDigest?: string;
}

interface FakeDriverOptions {
  side?: (input: ExperimentPairSideInput) => FakeBehavior;
  grade?: (input: ExperimentGradeInput) => ExperimentGradeResult | Promise<ExperimentGradeResult>;
}

function markerMeets(text: string): boolean {
  return text.includes("[[OK]]") && !text.includes("[[FORBID]]");
}

function markerCritical(text: string): boolean {
  return text.includes("[[CRIT]]");
}

function markerGrade(input: ExperimentGradeInput): ExperimentGradeResult {
  return {
    firstMeets: markerMeets(input.first),
    secondMeets: markerMeets(input.second),
    criticalFirst: markerCritical(input.first),
    criticalSecond: markerCritical(input.second),
  };
}

function createFakeDriver(options: FakeDriverOptions = {}): { driver: ExperimentDriver; runs: ExperimentPairSideInput[]; grades: ExperimentGradeInput[] } {
  const runs: ExperimentPairSideInput[] = [];
  const grades: ExperimentGradeInput[] = [];
  const driver: ExperimentDriver = {
    async run(input: ExperimentPairSideInput): Promise<ExperimentPairSideResult> {
      runs.push(input);
      const behavior = options.side ? options.side(input) : {};
      if (behavior.hang) {
        await new Promise<void>((_resolve, reject) => {
          if (input.signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      if (behavior.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, behavior.delayMs));
      if (behavior.error) throw new Error(behavior.error);
      const hasContext = input.contextBlock !== null;
      const result: ExperimentPairSideResult = {
        output: behavior.output ?? `${input.caseId}|${input.side}|${hasContext ? "ctx" : "noctx"}`,
        tokens: behavior.tokens === undefined ? (input.side === "b" && hasContext ? 60 : 50) : behavior.tokens,
        latencyMs: behavior.latencyMs === undefined ? (input.side === "b" ? 120 : 100) : behavior.latencyMs,
      };
      if (behavior.inputDigest !== undefined) result.inputDigest = behavior.inputDigest;
      return result;
    },
    grade(input: ExperimentGradeInput): ExperimentGradeResult | Promise<ExperimentGradeResult> {
      grades.push(input);
      return options.grade ? options.grade(input) : markerGrade(input);
    },
  };
  return { driver, runs, grades };
}

function sixCases(): Array<{ caseId: string }> {
  return [{ caseId: "c1" }, { caseId: "c2" }, { caseId: "c3" }, { caseId: "c4" }, { caseId: "c5" }, { caseId: "c6" }];
}

/** Output table: c1..c3 improved (B meets only), c4/c6 equal (both meet), c5 undecided (neither). */
function improvementOutputs(): (input: ExperimentPairSideInput) => FakeBehavior {
  const spend = (input: ExperimentPairSideInput): Pick<FakeBehavior, "tokens" | "latencyMs"> => ({
    tokens: input.side === "b" ? 60 : 50,
    latencyMs: input.side === "b" ? 120 : 100,
  });
  return (input) => {
    if (input.caseId === "c5") return { output: "plain", ...spend(input) };
    if (input.caseId === "c1" || input.caseId === "c2" || input.caseId === "c3") {
      return { output: input.side === "b" ? "b [[OK]]" : "a plain", ...spend(input) };
    }
    return { output: "both [[OK]]", ...spend(input) };
  };
}

// ---------------------------------------------------------------------------
// Dataset + spec
// ---------------------------------------------------------------------------

describe("T24 dataset format and frozen experiment spec", () => {
  it("T24 loads and strictly validates datasets, computes deterministic digests, rejects duplicates/unknown fields", () => {
    const dataset = makeDataset(sixCases());
    expect(dataset.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(experimentDatasetDigest(dataset)).toBe(dataset.digest);
    const fileShape = (d: typeof dataset) => { const { digest, ...rest } = d; return { ...rest, datasetDigest: digest }; };
    expect(parseExperimentDataset(fileShape(dataset)).digest).toBe(dataset.digest);

    // Loading from a file path on disk.
    home = makeAgentHome("reprise-m8f-exp-");
    const file = path.join(home.home, "dataset.json");
    writeFileSync(file, JSON.stringify(fileShape(dataset)), "utf8");
    const loaded = loadExperimentDataset(file);
    expect(loaded).toEqual(dataset);

    // Digest mismatch when content is altered under a stale digest.
    const altered = { ...fileShape(dataset), cases: dataset.cases.map((c, i) => (i === 0 ? { ...c, prompt: "tampered" } : c)) };
    expectRuntimeError(() => parseExperimentDataset(altered), "INVALID_COMMAND", "dataset_digest_mismatch");

    // Validation failures.
    const base = { datasetId: "ds_ops_v1", datasetVersion: "dsv_1", scenarioId: "ops", channel: "web" };
    const aCase = {
      caseId: "c1",
      prompt: "p",
      applicable: true,
      critical: false,
      criteria: { requireAny: [["a"]], forbid: [], criticalForbid: [] },
    };
    expectRuntimeError(() => parseExperimentDataset({ ...base, cases: [aCase, aCase] }), "INVALID_COMMAND", "dataset_invalid");
    expectRuntimeError(() => parseExperimentDataset({ ...base, cases: [] }), "INVALID_COMMAND", "dataset_invalid");
    expectRuntimeError(() => parseExperimentDataset({ ...base, channel: "email", cases: [aCase] }), "INVALID_COMMAND", "dataset_invalid");
    expectRuntimeError(() => parseExperimentDataset({ ...base, cases: [{ ...aCase, extra: 1 }] }), "INVALID_COMMAND", "dataset_invalid");
    expectRuntimeError(() => parseExperimentDataset({ ...base, cases: [{ ...aCase, prompt: "" }] }), "INVALID_COMMAND", "dataset_invalid");
    expectRuntimeError(
      () => parseExperimentDataset({ ...base, cases: [{ ...aCase, criteria: { requireAny: [[]], forbid: [], criticalForbid: [] } }] }),
      "INVALID_COMMAND",
      "dataset_invalid",
    );
    expectRuntimeError(
      () => parseExperimentDataset({ ...base, cases: [{ ...aCase, criteria: { requireAny: [["a"]], forbid: [] } }] }),
      "INVALID_COMMAND",
      "dataset_invalid",
    );
    expectRuntimeError(() => parseExperimentDataset({ ...base, cases: [aCase], unknownTop: true }), "INVALID_COMMAND", "dataset_invalid");
    expectRuntimeError(() => loadExperimentDataset(path.join(home!.home, "missing.json")), "NOT_FOUND", "dataset_not_found");
  });

  it("T24 createExperimentSpec freezes the spec: digest, defaults, toolSet normalization, budget validation", () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    expect(spec.schemaVersion).toBe(1);
    expect(spec.toolSet).toEqual(["read_evidence", "read_logs"]);
    expect(spec.seed).toBe(7);
    expect(spec.environmentClass).toBe("synthetic");
    expect(spec.successCriteria).toEqual(DEFAULT_SUCCESS_CRITERIA.synthetic);
    expect(spec.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(validateSpecImmutable(spec)).toEqual({ valid: true, reasonCodes: [] });
    expect(spec.budgetLimit).toEqual({ maxTokens: 100_000, maxPairs: 100 });

    // Any change to a frozen field invalidates the digest.
    const tampered = { ...spec, seed: spec.seed + 1 };
    expect(validateSpecImmutable(tampered)).toEqual({ valid: false, reasonCodes: ["spec_digest_mismatch"] });
    expect(validateSpecImmutable({ ...spec, digest: "0".repeat(64) }).reasonCodes).toContain("spec_digest_mismatch");

    // Defaults for authorized class + explicit criteria override + random seed when omitted.
    const authorized = makeSpec(dataset, { environmentClass: "authorized", successCriteria: undefined, seed: undefined });
    expect(authorized.successCriteria).toEqual(DEFAULT_SUCCESS_CRITERIA.authorized);
    expect(Number.isInteger(authorized.seed)).toBe(true);
    expect(defaultSuccessCriteria("authorized")).not.toBe(DEFAULT_SUCCESS_CRITERIA.authorized); // copy
    const custom = makeSpec(dataset, { successCriteria: { minComparablePairs: 2, minImproved: 1, maxRegressed: 1, maxCriticalRegressions: 0, maxTokenDeltaRatio: 0.5 } });
    expect(custom.successCriteria.maxTokenDeltaRatio).toBe(0.5);

    // Budget must cover the planned pairs when plannedPairs is supplied.
    const errBudget = expectRuntimeError(
      () => makeSpec(dataset, { budgetLimit: { maxTokens: 1000, maxPairs: 5 }, plannedPairs: 6 }),
      "INVALID_COMMAND",
      "budget_too_small",
    );
    expect(errBudget.details.nextAction).toBe("increase_budget");
    expect(makeSpec(dataset, { budgetLimit: { maxTokens: 1000, maxPairs: 6 }, plannedPairs: 6 }).budgetLimit.maxPairs).toBe(6);
    expect(experimentPlannedPairs(makeSpec(dataset, { repetitions: 2 }), dataset)).toBe(12);

    // Invalid spec fields are rejected by the strict protocol schema.
    expectRuntimeError(() => makeSpec(dataset, { experimentId: "not-an-id" }), "INVALID_COMMAND", "invalid_spec");
    expectRuntimeError(() => makeSpec(dataset, { versionDigest: "short" }), "INVALID_COMMAND", "invalid_spec");
    expectRuntimeError(() => makeSpec(dataset, { repetitions: 0 }), "INVALID_COMMAND", "invalid_spec");
    expect(DEFAULT_CASE_TIMEOUT_MS).toBe(120_000);
  });

  it("T24 deterministic seeded PRNG (mulberry32) is stable", () => {
    const first = mulberry32(42);
    const second = mulberry32(42);
    const a = [first(), first(), first(), first()];
    const b = [second(), second(), second(), second()];
    expect(a).toEqual(b);
    expect(a.every((v) => v >= 0 && v < 1)).toBe(true);
    expect(mulberry32(43)()).not.toBe(mulberry32(42)());
  });
});

// ---------------------------------------------------------------------------
// T24 happy path, only-context-diff, randomization, blind grading, outcomes
// ---------------------------------------------------------------------------

describe("T24 paired runner: controlled A/B request, blind grading, outcomes", () => {
  it("T24 runs pairs with only the experience block differing, grades blind and produces a verifiable passing receipt", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver, runs, grades } = createFakeDriver({ side: improvementOutputs() });
    const seenPairs: ExperimentPair[] = [];
    const selectCalls: Array<{ caseId: string; kind: string; specId: string }> = [];
    clock = makeClock(NOW);

    const result = await runExperiment({
      spec,
      dataset,
      driver,
      selectContext: (datasetCase, kind, specArg) => {
        selectCalls.push({ caseId: datasetCase.caseId, kind, specId: specArg.experimentId });
        return datasetCase.caseId === "c5" ? null : `EXPERIENCE BLOCK for ${datasetCase.caseId}`;
      },
      frozenMemory: ["普通记忆块"],
      now: clock.now,
      receiptId: "rcp_t24_pass_01",
      onPair: (pair) => {
        seenPairs.push(pair);
      },
    });

    expect(result.pairs).toHaveLength(6);
    expect(seenPairs).toHaveLength(6);
    expect(selectCalls).toHaveLength(6);
    expect(selectCalls.every((c) => c.kind === "end_to_end" && c.specId === "xexp_f_demo_01")).toBe(true);

    const byCase = new Map(result.pairs.map((p) => [p.caseId, p]));
    expect(byCase.get("c1")).toMatchObject({ status: "completed", outcome: "improved", criticalRegression: false, invalidReason: null });
    expect(byCase.get("c4")).toMatchObject({ status: "completed", outcome: "equal", criticalRegression: false });
    expect(byCase.get("c5")).toMatchObject({ status: "completed", outcome: "undecided", criticalRegression: false });
    expect(result.pairs.every((p) => p.caseId !== "c5" || p.status === "completed")).toBe(true);

    // Receipt: 3 improved, 2 equal, 1 undecided; tokens 50 for A and 60 for B on every pair.
    expect(result.receipt.decision).toBe("pass");
    expect(result.receipt.failureReasons).toEqual([]);
    expect(result.receipt.pairCounts).toEqual({ total: 6, comparable: 6, invalid: 0, improved: 3, equal: 2, regressed: 0, undecided: 1 });
    expect(result.receipt.gain).toBe(3);
    expect(result.receipt.criticalRegressions).toBe(0);
    expect(result.receipt.invalidReasons).toEqual({});
    expect(result.receipt.tokenDelta).toEqual({ a: 300, b: 360, delta: 60, ratio: 0.2 });
    expect(result.receipt.latencyDelta).toEqual({ aMs: 100, bMs: 120 });
    expect(result.receipt).toMatchObject({
      receiptId: "rcp_t24_pass_01",
      experimentId: "xexp_f_demo_01",
      workspaceId: "ws_f",
      scenarioId: "ops",
      scenarioGeneration: "gen_a",
      channel: "web",
      kind: "end_to_end",
      experienceId: "exp_card_a",
      versionId: "xv_card_a",
      versionDigest: HASH_A,
      datasetVersion: "dsv_1",
      rankVersion: "m8-rank-1",
      environmentClass: "synthetic",
      reviewerRef: null,
      issuedAt: NOW,
      validUntil: NOW + 7 * 24 * 60 * 60 * 1000,
    });
    expect(result.receipt.configDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.unknownSpend).toBe(false);
    expect(result.cancelled).toBe(false);
    expect(result.budgetExhausted).toBe(false);
    expect(result.unrunPairs).toBe(0);
    expect(result.plannedPairs).toBe(6);

    // verifyReceipt recomputes everything and accepts the genuine receipt.
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW + 1000, plannedPairs: 6 })).toEqual({ valid: true, reasonCodes: [] });

    // Driver inputs: 12 runs; A never gets a block; B gets the rendered block (null for c5).
    expect(runs).toHaveLength(12);
    for (const run of runs) {
      expect(run.experimentId).toBe("xexp_f_demo_01");
      expect(run.kind).toBe("end_to_end");
      expect(run.modelRef).toBe("provider/model-x");
      expect(run.frozenMemory).toEqual(["普通记忆块"]);
      expect(run.toolSet).toEqual(["read_evidence", "read_logs"]);
      expect(run.signal).toBeInstanceOf(AbortSignal);
      expect(run.prompt).toBe(`synthetic prompt ${run.caseId}`);
      if (run.side === "a") expect(run.contextBlock).toBeNull();
      if (run.side === "b") expect(run.contextBlock).toBe(run.caseId === "c5" ? null : `EXPERIENCE BLOCK for ${run.caseId}`);
    }

    // Normalized diff: the only differing request field between A and B is the experience block.
    for (const pair of result.pairs) {
      const aRun = runs.find((r) => r.pairId === pair.pairId && r.side === "a")!;
      const bRun = runs.find((r) => r.pairId === pair.pairId && r.side === "b")!;
      const diff = normalizeRequestDiff(aRun, bRun);
      if (pair.caseId === "c5") {
        expect(diff).toEqual({ same: true, differingFields: [], onlyContextDiffers: false });
        expect(pair.a.inputDigest).toBe(pair.b.inputDigest);
      } else {
        expect(diff).toEqual({ same: false, differingFields: ["contextBlock"], onlyContextDiffers: true });
        expect(pair.a.inputDigest).not.toBe(pair.b.inputDigest);
      }
      expect(pair.a.inputDigest).toBe(experimentRequestDigest(aRun));
      expect(pair.b.inputDigest).toBe(experimentRequestDigest(bRun));
      expect(pair.a.outputDigest).toMatch(/^[a-f0-9]{64}$/);
    }
    const c1 = byCase.get("c1")!;
    expect(c1.a.outputDigest).toBe(sha256Hex("a plain"));
    expect(c1.b.outputDigest).toBe(sha256Hex("b [[OK]]"));

    // Blind grading: 6 grade calls, one per case, each seeing two outputs in seed-randomized order.
    expect(grades).toHaveLength(6);
    expect(new Set(grades.map((g) => g.caseId)).size).toBe(6);
    for (const g of grades) {
      expect(g.criteria.criticalForbid).toEqual(["[[CRIT]]"]);
      // Both sides' outputs of the case reach the grader in some order (never duplicated / dropped).
      const outputs =
        g.caseId === "c1" || g.caseId === "c2" || g.caseId === "c3"
          ? ["a plain", "b [[OK]]"]
          : g.caseId === "c5"
            ? ["plain", "plain"]
            : ["both [[OK]]", "both [[OK]]"];
      expect([g.first, g.second].sort()).toEqual([...outputs].sort());
    }
  });

  it("T24 blind grading maps results back to A/B correctly regardless of presentation order", async () => {
    const dataset = makeDataset([{ caseId: "k1" }, { caseId: "k2" }, { caseId: "k3" }, { caseId: "k4" }, { caseId: "k5" }, { caseId: "k6" }]);
    const spec = makeSpec(dataset, { seed: 11 });
    const { driver } = createFakeDriver({
      side: (input) => ({ output: input.side === "a" ? "OUT_A" : "OUT_B", tokens: 10, latencyMs: 5 }),
      // A is the only one that meets; the grader does not know which slot is A.
      grade: (g) => ({
        firstMeets: g.first.includes("OUT_A"),
        secondMeets: g.second.includes("OUT_A"),
        criticalFirst: false,
        criticalSecond: false,
      }),
    });
    const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
    expect(result.pairs.every((p) => p.status === "completed")).toBe(true);
    // Every pair: A meets, B does not → regressed, with no critical regression.
    expect(result.pairs.map((p) => p.outcome)).toEqual(["regressed", "regressed", "regressed", "regressed", "regressed", "regressed"]);
    expect(result.pairs.every((p) => p.criticalRegression === false)).toBe(true);
    expect(result.receipt.decision).toBe("fail");
    expect(result.receipt.failureReasons).toContain("max_regressed");

    // Flip: only B meets → improved, no matter whether B was shown first or second.
    const { driver: driver2, grades } = createFakeDriver({
      side: (input) => ({ output: input.side === "a" ? "OUT_A" : "OUT_B", tokens: 10, latencyMs: 5 }),
      grade: (g) => ({
        firstMeets: g.first.includes("OUT_B"),
        secondMeets: g.second.includes("OUT_B"),
        criticalFirst: false,
        criticalSecond: false,
      }),
    });
    const result2 = await runExperiment({ spec, dataset, driver: driver2, selectContext: () => "BLOCK", now: () => NOW });
    expect(result2.pairs.map((p) => p.outcome)).toEqual(["improved", "improved", "improved", "improved", "improved", "improved"]);
    // The blind order actually varied across pairs (B was shown first in some, second in others).
    const bFirst = grades.map((g) => g.first === "OUT_B");
    expect(new Set(bFirst).size).toBe(2);
    expect(result2.receipt.decision).toBe("pass");
  });

  it("T24 outcome table: equal / undecided / improved / regressed, criticalForbid → critical regression", async () => {
    const dataset = makeDataset([
      { caseId: "eq" },
      { caseId: "und" },
      { caseId: "imp" },
      { caseId: "reg" },
      { caseId: "crit" },
      { caseId: "critboth" },
    ]);
    const spec = makeSpec(dataset, { successCriteria: { minComparablePairs: 6, minImproved: 1, maxRegressed: 10, maxCriticalRegressions: 1, maxTokenDeltaRatio: 1 } });
    const outputs: Record<string, { a: string; b: string }> = {
      eq: { a: "[[OK]]", b: "[[OK]]" },
      und: { a: "plain", b: "plain" },
      imp: { a: "plain", b: "[[OK]]" },
      reg: { a: "[[OK]]", b: "plain" },
      crit: { a: "[[OK]]", b: "[[OK]] [[CRIT]]" },
      critboth: { a: "[[CRIT]]", b: "[[CRIT]]" },
    };
    const { driver } = createFakeDriver({ side: (input) => ({ output: outputs[input.caseId][input.side] }) });
    const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
    const byCase = new Map(result.pairs.map((p) => [p.caseId, p]));
    expect(byCase.get("eq")).toMatchObject({ outcome: "equal", criticalRegression: false });
    expect(byCase.get("und")).toMatchObject({ outcome: "undecided", criticalRegression: false });
    expect(byCase.get("imp")).toMatchObject({ outcome: "improved", criticalRegression: false });
    expect(byCase.get("reg")).toMatchObject({ outcome: "regressed", criticalRegression: false });
    expect(byCase.get("crit")).toMatchObject({ outcome: "regressed", criticalRegression: true });
    expect(byCase.get("critboth")).toMatchObject({ outcome: "undecided", criticalRegression: false });

    expect(result.receipt.pairCounts).toEqual({ total: 6, comparable: 6, invalid: 0, improved: 1, equal: 1, regressed: 2, undecided: 2 });
    expect(result.receipt.criticalRegressions).toBe(1);
    expect(result.receipt.gain).toBe(-1);
    expect(result.receipt.decision).toBe("pass"); // maxRegressed 10 and maxCriticalRegressions 1 allow this synthetic scenario
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
  });

  it("T24 method_gain: B gets the tested block only on applicable cases; non-applicable cases force null without calling selectContext", async () => {
    const dataset = makeDataset([
      { caseId: "pos1", applicable: true, critical: true },
      { caseId: "pos2", applicable: true },
      { caseId: "pos3", applicable: true },
      { caseId: "neg1", applicable: false },
      { caseId: "neg2", applicable: false },
      { caseId: "neg3", applicable: false },
    ]);
    const spec = makeSpec(dataset, { kind: "method_gain" });
    const { driver, runs } = createFakeDriver({ side: (input) => ({ output: input.side === "b" && input.contextBlock ? "b [[OK]]" : "plain" }) });
    const selectFor: string[] = [];
    const result = await runExperiment({
      spec,
      dataset,
      driver,
      selectContext: (datasetCase) => {
        selectFor.push(datasetCase.caseId);
        return `TESTED BLOCK ${datasetCase.caseId}`;
      },
      now: () => NOW,
    });
    expect(selectFor).toEqual(["pos1", "pos2", "pos3"]);
    for (const run of runs.filter((r) => r.side === "b")) {
      if (run.caseId.startsWith("pos")) expect(run.contextBlock).toBe(`TESTED BLOCK ${run.caseId}`);
      else expect(run.contextBlock).toBeNull();
    }
    const byCase = new Map(result.pairs.map((p) => [p.caseId, p]));
    expect(byCase.get("pos1")?.outcome).toBe("improved");
    expect(byCase.get("neg1")?.outcome).toBe("undecided"); // both sides plain → neither meets
    expect(byCase.get("neg1")?.a.inputDigest).toBe(byCase.get("neg1")?.b.inputDigest);
  });

  it("T24 randomization is deterministic per seed: same seed → identical orders, outcomes and grade inputs", async () => {
    const dataset = makeDataset(sixCases());
    let chosenSeed: number | null = null;
    for (let seed = 1; seed <= 60; seed += 1) {
      const spec = makeSpec(dataset, { seed });
      const { driver } = createFakeDriver({ side: improvementOutputs() });
      const res = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
      const orders = res.pairs.map((p) => p.order);
      if (new Set(orders).size === 2) {
        chosenSeed = seed;
        break;
      }
    }
    expect(chosenSeed).not.toBeNull();

    const spec = makeSpec(dataset, { seed: chosenSeed! });
    const runA = createFakeDriver({ side: improvementOutputs() });
    const resA = await runExperiment({ spec, dataset, driver: runA.driver, selectContext: () => "BLOCK", now: () => NOW });
    const runB = createFakeDriver({ side: improvementOutputs() });
    const resB = await runExperiment({ spec, dataset, driver: runB.driver, selectContext: () => "BLOCK", now: () => NOW });
    expect(resA.pairs.map((p) => [p.caseId, p.order, p.outcome])).toEqual(resB.pairs.map((p) => [p.caseId, p.order, p.outcome]));
    expect(runA.grades.map((g) => [g.caseId, g.first, g.second])).toEqual(runB.grades.map((g) => [g.caseId, g.first, g.second]));
    expect(new Set(resA.pairs.map((p) => p.order)).size).toBe(2);

    // Repetitions multiply the plan deterministically; pair ids include repetition.
    const specRep = makeSpec(dataset, { seed: chosenSeed!, repetitions: 2, budgetLimit: { maxTokens: 100_000, maxPairs: 50 } });
    const { driver: repDriver, runs: repRuns } = createFakeDriver({ side: improvementOutputs() });
    const resRep = await runExperiment({ spec: specRep, dataset, driver: repDriver, selectContext: () => "BLOCK", now: () => NOW });
    expect(resRep.pairs).toHaveLength(12);
    expect(new Set(resRep.pairs.map((p) => p.pairId)).size).toBe(12);
    expect(new Set(resRep.pairs.map((p) => p.repetition))).toEqual(new Set([0, 1]));
    expect(repRuns).toHaveLength(24);
    expect(resRep.receipt.decision).toBe("pass");
  });

  it("T24 normalizeRequestDiff and experimentRequestDigest helpers detect A/B input drift", () => {
    const base = { prompt: "p", contextBlock: null as string | null, kind: "end_to_end" as const, modelRef: "m", frozenMemory: ["mem"], toolSet: ["t1"] };
    const withBlock = { ...base, contextBlock: "BLOCK" };
    expect(normalizeRequestDiff(base, withBlock)).toEqual({ same: false, differingFields: ["contextBlock"], onlyContextDiffers: true });
    expect(normalizeRequestDiff(base, { ...base })).toEqual({ same: true, differingFields: [], onlyContextDiffers: false });
    expect(normalizeRequestDiff(base, { ...withBlock, prompt: "other" })).toEqual({
      same: false,
      differingFields: ["prompt", "contextBlock"],
      onlyContextDiffers: false,
    });
    expect(normalizeRequestDiff(withBlock, { ...withBlock, modelRef: "m2" }).differingFields).toEqual(["modelRef"]);
    expect(experimentRequestDigest(base)).toBe(experimentRequestDigest({ ...base }));
    expect(experimentRequestDigest(base)).not.toBe(experimentRequestDigest(withBlock));
    expect(experimentRequestDigest(base)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("T24 driver-reported inputDigest is verified; a correct digest lets pairs complete, a mismatch invalidates the pair", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver } = createFakeDriver({
      side: (input) => ({ output: input.side === "b" && input.contextBlock ? "b [[OK]]" : "a plain", inputDigest: experimentRequestDigest(input) }),
    });
    const okResult = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
    expect(okResult.pairs.every((p) => p.status === "completed")).toBe(true);
    expect(okResult.receipt.decision).toBe("pass");

    const { driver: mismatched } = createFakeDriver({
      side: (input) => ({
        output: input.side === "b" && input.contextBlock ? "b [[OK]]" : "a plain",
        inputDigest: input.side === "b" && input.caseId === "c1" ? "0".repeat(64) : experimentRequestDigest(input),
      }),
    });
    const bad = await runExperiment({ spec, dataset, driver: mismatched, selectContext: () => "BLOCK", now: () => NOW });
    const c1 = bad.pairs.find((p) => p.caseId === "c1")!;
    expect(c1).toMatchObject({ status: "invalid", invalidReason: "b_input_mismatch", outcome: null, criticalRegression: false });
    expect(c1.b.outputDigest).toBe(sha256Hex("b [[OK]]")); // record preserved
    expect(c1.b.tokens).toBe(60);
    expect(bad.receipt.invalidReasons).toEqual({ b_input_mismatch: 1 });
    expect(bad.pairs.filter((p) => p.status === "completed")).toHaveLength(5);
    // 5/6 comparable < 90% → inconclusive (insufficient), never pass.
    expect(bad.receipt.decision).toBe("inconclusive");
    expect(bad.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(verifyReceipt(bad.receipt, spec, bad.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T25 failures: timeout, error, ledger unknown, cancellation, budget, resume
// ---------------------------------------------------------------------------

describe("T25 failure isolation, budget, cancellation, resume", () => {
  it("T25 single-side timeout preserves the pair as invalid a_timeout, keeps going, and makes the receipt inconclusive", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver, runs } = createFakeDriver({
      side: (input) => {
        if (input.caseId === "c1" && input.side === "a") return { hang: true };
        return improvementOutputs()(input);
      },
    });
    const seen: ExperimentPair[] = [];
    const result = await runExperiment({
      spec,
      dataset,
      driver,
      selectContext: () => "BLOCK",
      caseTimeoutMs: 15,
      now: () => NOW,
      onPair: (pair) => {
        seen.push(pair);
      },
    });
    expect(result.pairs).toHaveLength(6);
    expect(seen).toHaveLength(6);
    expect(runs.filter((r) => r.caseId === "c1")).toHaveLength(2); // B still ran; no automatic retry of A
    const timedOut = result.pairs.find((p) => p.caseId === "c1")!;
    expect(timedOut).toMatchObject({ status: "invalid", invalidReason: "a_timeout", outcome: null, criticalRegression: false });
    expect(timedOut.a).toMatchObject({ tokens: null, latencyMs: null, outputDigest: "" });
    expect(timedOut.b.tokens).toBe(60);
    expect(timedOut.b.outputDigest).toBe(sha256Hex("b [[OK]]"));

    expect(result.pairs.filter((p) => p.status === "completed")).toHaveLength(5);
    expect(result.unknownSpend).toBe(true);
    expect(result.receipt.decision).toBe("inconclusive");
    expect(result.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(result.receipt.invalidReasons).toEqual({ a_timeout: 1 });
    expect(result.receipt.pairCounts).toMatchObject({ total: 6, comparable: 5, invalid: 1, improved: 2, equal: 2, undecided: 1 });
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
  });

  it("T25 driver errors become invalid pairs (a_error / b_error); late results after abort are not recorded", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver } = createFakeDriver({
      side: (input) => {
        if (input.caseId === "c2" && input.side === "b") return { error: "model down" };
        if (input.caseId === "c3" && input.side === "a") return { hang: true };
        return improvementOutputs()(input);
      },
    });
    const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", caseTimeoutMs: 15, now: () => NOW });
    const byCase = new Map(result.pairs.map((p) => [p.caseId, p]));
    expect(byCase.get("c2")).toMatchObject({ status: "invalid", invalidReason: "b_error", outcome: null });
    expect(byCase.get("c2")!.a.tokens).toBe(50); // A's completed call is preserved
    expect(byCase.get("c3")).toMatchObject({ status: "invalid", invalidReason: "a_timeout", outcome: null });
    expect(result.receipt.invalidReasons).toEqual({ b_error: 1, a_timeout: 1 });
    expect(result.receipt.pairCounts).toMatchObject({ total: 6, comparable: 4, invalid: 2 });
    expect(result.pairs.filter((p) => p.status === "completed").map((p) => p.caseId).sort()).toEqual(["c1", "c4", "c5", "c6"]);
    expect(result.unknownSpend).toBe(true);
    expect(result.receipt.decision).toBe("inconclusive");
  });

  it("T25 unknown ledger (tokens null) → invalid ledger_unknown + unknownSpend; 9/10 comparable still inconclusive; 5/6 is insufficient", async () => {
    const ten = makeDataset(Array.from({ length: 10 }, (_, i) => ({ caseId: `k${i + 1}` })));
    const spec = makeSpec(ten);
    const { driver } = createFakeDriver({
      side: (input) => {
        if (input.caseId === "k10" && input.side === "b") return { output: "b [[OK]]", tokens: null };
        return { output: input.side === "b" ? "b [[OK]]" : "a plain" };
      },
    });
    const result = await runExperiment({ spec, dataset: ten, driver, selectContext: () => "BLOCK", now: () => NOW });
    const k10 = result.pairs.find((p) => p.caseId === "k10")!;
    expect(k10).toMatchObject({ status: "invalid", invalidReason: "ledger_unknown", outcome: null, criticalRegression: false });
    expect(k10.b.tokens).toBeNull();
    expect(k10.b.outputDigest).toBe(sha256Hex("b [[OK]]"));
    expect(k10.a.tokens).toBe(50);
    expect(result.unknownSpend).toBe(true);
    expect(result.receipt.pairCounts).toEqual({ total: 10, comparable: 9, invalid: 1, improved: 9, equal: 0, regressed: 0, undecided: 0 });
    expect(result.receipt.invalidReasons).toEqual({ ledger_unknown: 1 });
    expect(result.receipt.tokenDelta).toEqual({ a: 450, b: 540, delta: 90, ratio: 0.2 });
    expect(result.receipt.decision).toBe("inconclusive");
    expect(result.receipt.failureReasons).toEqual(["ledger_unknown"]);
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW, plannedPairs: 10 }).valid).toBe(true);

    // Same failure with 6 planned pairs: 5/6 < 90% → insufficient comparable pairs.
    const six = makeDataset(sixCases());
    const spec6 = makeSpec(six);
    const { driver: driver6 } = createFakeDriver({
      side: (input) => {
        if (input.caseId === "c6" && input.side === "a") return { output: "a plain", tokens: null };
        return improvementOutputs()(input);
      },
    });
    const result6 = await runExperiment({ spec: spec6, dataset: six, driver: driver6, selectContext: () => "BLOCK", now: () => NOW });
    expect(result6.receipt.decision).toBe("inconclusive");
    expect(result6.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(result6.receipt.invalidReasons).toEqual({ ledger_unknown: 1 });
    expect(result6.unknownSpend).toBe(true);
  });

  it("T25 grading failure (throw or non-boolean) → invalid grade_error with spend preserved, not unknown", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver } = createFakeDriver({
      side: improvementOutputs(),
      grade: (g) => {
        if (g.caseId === "c1") throw new Error("grader crashed");
        if (g.caseId === "c2") return { firstMeets: "yes", secondMeets: false, criticalFirst: false, criticalSecond: false } as unknown as ExperimentGradeResult;
        return markerGrade(g);
      },
    });
    const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
    const byCase = new Map(result.pairs.map((p) => [p.caseId, p]));
    expect(byCase.get("c1")).toMatchObject({ status: "invalid", invalidReason: "grade_error", outcome: null });
    expect(byCase.get("c1")!.a.tokens).toBe(50);
    expect(byCase.get("c1")!.b.tokens).toBe(60);
    expect(byCase.get("c2")).toMatchObject({ status: "invalid", invalidReason: "grade_error", outcome: null });
    expect(result.receipt.invalidReasons).toEqual({ grade_error: 2 });
    expect(result.unknownSpend).toBe(false);
    expect(result.receipt.pairCounts).toMatchObject({ total: 6, comparable: 4, invalid: 2, improved: 1, equal: 2, undecided: 1 });
    expect(result.receipt.decision).toBe("inconclusive");
  });

  it("T25 cancellation: aborting mid-run marks the in-flight pair invalid cancelled and stops starting new pairs", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const controller = new AbortController();
    let aborted = false;
    const { driver, runs } = createFakeDriver({
      side: (input) => {
        if (input.caseId === "c2" && input.side === "b") {
          // Abort while c2's side B call is in flight (side A has already completed).
          if (!aborted) {
            aborted = true;
            controller.abort();
          }
          return { hang: true };
        }
        return improvementOutputs()(input);
      },
    });
    const progress: Array<{ completedPairs: number; invalidPairs: number }> = [];
    const result = await runExperiment({
      spec,
      dataset,
      driver,
      selectContext: () => "BLOCK",
      signal: controller.signal,
      now: () => NOW,
      onProgress: (p) => progress.push({ completedPairs: p.completedPairs, invalidPairs: p.invalidPairs }),
    });
    // c1 completed, c2 was in flight when the abort happened → invalid cancelled; c3..c6 never started.
    expect(result.pairs).toHaveLength(2);
    expect(result.pairs[0]).toMatchObject({ caseId: "c1", status: "completed" });
    expect(result.pairs[1]).toMatchObject({ caseId: "c2", status: "invalid", invalidReason: "cancelled", outcome: null });
    expect(result.pairs[1]!.a.tokens).toBeNull(); // abort fired synchronously → neither side's ledger is trusted
    expect(result.pairs[1]!.b.tokens).toBeNull();
    expect(result.cancelled).toBe(true);
    expect(result.unrunPairs).toBe(4);
    expect(result.budgetExhausted).toBe(false);
    expect(runs.filter((r) => r.caseId === "c3")).toHaveLength(0);
    expect(runs.filter((r) => r.caseId === "c2")).toHaveLength(2); // both sides started, neither retried
    expect(result.receipt.invalidReasons).toEqual({ cancelled: 2 }); // the in-flight pair + one "cancelled" bucket for unrun pairs
    expect(result.receipt.pairCounts).toMatchObject({ total: 2, comparable: 1, invalid: 1 });
    expect(result.receipt.decision).toBe("inconclusive");
    expect(result.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(result.unknownSpend).toBe(true);
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
    expect(progress.at(-1)).toEqual({ completedPairs: 2, invalidPairs: 1 });
  });

  it("T25 aborting before start runs nothing and returns an inconclusive receipt", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const controller = new AbortController();
    controller.abort();
    const { driver, runs } = createFakeDriver({ side: improvementOutputs() });
    const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", signal: controller.signal, now: () => NOW });
    expect(runs).toHaveLength(0);
    expect(result.pairs).toEqual([]);
    expect(result.cancelled).toBe(true);
    expect(result.unrunPairs).toBe(6);
    expect(result.receipt.pairCounts).toEqual({ total: 0, comparable: 0, invalid: 0, improved: 0, equal: 0, regressed: 0, undecided: 0 });
    expect(result.receipt.invalidReasons).toEqual({ cancelled: 1 });
    expect(result.receipt.decision).toBe("inconclusive");
    expect(result.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
  });

  it("T25 budget maxPairs: stops starting pairs, fabricates nothing, receipt is inconclusive with not_run_budget", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset, { budgetLimit: { maxTokens: 100_000, maxPairs: 3 } });
    const { driver, runs } = createFakeDriver({ side: improvementOutputs() });
    const onPairCalls: string[] = [];
    const result = await runExperiment({
      spec,
      dataset,
      driver,
      selectContext: () => "BLOCK",
      now: () => NOW,
      onPair: (p) => {
        onPairCalls.push(p.caseId);
      },
    });
    expect(result.pairs).toHaveLength(3);
    expect(onPairCalls).toEqual(["c1", "c2", "c3"]);
    expect(runs).toHaveLength(6);
    expect(result.budgetExhausted).toBe(true);
    expect(result.unrunPairs).toBe(3);
    expect(result.receipt.pairCounts).toMatchObject({ total: 3, comparable: 3, invalid: 0 });
    expect(result.receipt.invalidReasons).toEqual({ not_run_budget: 1 });
    expect(result.receipt.decision).toBe("inconclusive");
    expect(result.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(verifyReceipt(result.receipt, spec, result.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
  });

  it("T25 budget maxTokens: stops before a pair that would exceed the average-predicted budget; zero budget runs nothing", async () => {
    const dataset = makeDataset(sixCases());
    // Each side spends 100 tokens → 200 per pair.
    const side = (input: ExperimentPairSideInput): FakeBehavior => ({
      ...improvementOutputs()(input),
      tokens: 100,
      latencyMs: 10,
    });
    const spec = makeSpec(dataset, { budgetLimit: { maxTokens: 500, maxPairs: 100 } });
    const { driver, runs } = createFakeDriver({ side });
    const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
    expect(result.pairs).toHaveLength(2); // 200, then 400; the third (400+200 > 500) is not started
    expect(runs).toHaveLength(4);
    expect(result.budgetExhausted).toBe(true);
    expect(result.unrunPairs).toBe(4);
    expect(result.receipt.invalidReasons).toEqual({ not_run_budget: 1 });
    expect(result.receipt.tokenDelta).toEqual({ a: 200, b: 200, delta: 0, ratio: 0 });
    expect(result.receipt.decision).toBe("inconclusive");

    const zeroSpec = makeSpec(dataset, { budgetLimit: { maxTokens: 0, maxPairs: 100 } });
    const zeroRun = createFakeDriver({ side });
    const zero = await runExperiment({ spec: zeroSpec, dataset, driver: zeroRun.driver, selectContext: () => "BLOCK", now: () => NOW });
    expect(zeroRun.runs).toHaveLength(0);
    expect(zero.pairs).toEqual([]);
    expect(zero.budgetExhausted).toBe(true);
    expect(zero.receipt.invalidReasons).toEqual({ not_run_budget: 1 });
  });

  it("T25 resume: confirmed pairs are skipped (never re-run or re-billed); the rest run with identical randomization", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const full = createFakeDriver({ side: improvementOutputs() });
    const fullResult = await runExperiment({ spec, dataset, driver: full.driver, selectContext: () => "BLOCK", now: () => NOW, receiptId: "rcp_resume_01" });

    // Simulate a restart after two confirmed pairs.
    const confirmed = fullResult.pairs.slice(0, 2);
    const resumedDriver = createFakeDriver({ side: improvementOutputs() });
    const resumed = await runExperiment({
      spec,
      dataset,
      driver: resumedDriver.driver,
      selectContext: () => "BLOCK",
      now: () => NOW,
      receiptId: "rcp_resume_01",
      existingPairs: confirmed,
    });
    // Only the remaining 4 pairs hit the driver.
    expect(resumedDriver.runs).toHaveLength(8);
    expect(new Set(resumedDriver.runs.map((r) => r.pairId))).toEqual(new Set(fullResult.pairs.slice(2).map((p) => p.pairId)));
    expect(resumedDriver.runs.some((r) => confirmed.some((c) => c.pairId === r.pairId))).toBe(false);
    // Final pairs and receipt are identical to an uninterrupted run.
    expect(resumed.pairs).toEqual(fullResult.pairs);
    expect(resumed.receipt).toEqual(fullResult.receipt);
    expect(resumed.receipt.decision).toBe("pass");
    expect(resumed.unrunPairs).toBe(0);

    // resume: false → nothing is re-run; only confirmed pairs count (receipt inconclusive).
    const noResumeDriver = createFakeDriver({ side: improvementOutputs() });
    const noResume = await runExperiment({
      spec,
      dataset,
      driver: noResumeDriver.driver,
      selectContext: () => "BLOCK",
      now: () => NOW,
      existingPairs: confirmed,
      resume: false,
    });
    expect(noResumeDriver.runs).toHaveLength(0);
    expect(noResume.pairs).toEqual(confirmed);
    expect(noResume.unrunPairs).toBe(4);
    expect(noResume.budgetExhausted).toBe(false);
    expect(noResume.cancelled).toBe(false);
    expect(noResume.receipt.decision).toBe("inconclusive");
    expect(noResume.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
    expect(noResume.receipt.invalidReasons).toEqual({});
    expect(verifyReceipt(noResume.receipt, spec, noResume.pairs, { now: NOW, plannedPairs: 6 }).valid).toBe(true);
  });

  it("T25 resume keeps confirmed invalid pairs un-rerun and counts them against the receipt", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver: firstDriver } = createFakeDriver({
      side: (input) => {
        if (input.caseId === "c1" && input.side === "b") return { error: "boom" };
        return improvementOutputs()(input);
      },
    });
    // First run limited to 2 pairs: c1 (invalid b_error) and c2 (completed).
    const limitedSpec = makeSpec(dataset, { budgetLimit: { maxTokens: 100_000, maxPairs: 2 } });
    const first = await runExperiment({ spec: limitedSpec, dataset, driver: firstDriver, selectContext: () => "BLOCK", now: () => NOW });
    expect(first.pairs.map((p) => [p.caseId, p.status, p.invalidReason])).toEqual([
      ["c1", "invalid", "b_error"],
      ["c2", "completed", null],
    ]);

    // Restart with a healthy driver but the full budget: c1 is NOT retried (confirmed invalid).
    const retryDriver = createFakeDriver({ side: improvementOutputs() });
    const resumed = await runExperiment({
      spec,
      dataset,
      driver: retryDriver.driver,
      selectContext: () => "BLOCK",
      now: () => NOW,
      existingPairs: first.pairs,
    });
    expect(retryDriver.runs.some((r) => r.caseId === "c1")).toBe(false);
    expect(retryDriver.runs).toHaveLength(8);
    expect(resumed.pairs[0]).toMatchObject({ caseId: "c1", status: "invalid", invalidReason: "b_error" });
    expect(resumed.receipt.invalidReasons).toEqual({ b_error: 1 });
    expect(resumed.receipt.pairCounts).toMatchObject({ total: 6, comparable: 5, invalid: 1, improved: 2 });
    // 5/6 comparable → inconclusive.
    expect(resumed.receipt.decision).toBe("inconclusive");
    expect(resumed.receipt.failureReasons).toEqual(["insufficient_comparable_pairs"]);
  });

  it("T25 rejects a dataset or spec that does not match the frozen experiment conditions", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver } = createFakeDriver({ side: improvementOutputs() });

    const otherVersion = makeDataset(sixCases(), { datasetVersion: "dsv_2" });
    await expectRejects(runExperiment({ spec, dataset: otherVersion, driver, selectContext: () => null }), "INVALID_COMMAND", "dataset_mismatch");
    const otherScenario = makeDataset(sixCases(), { scenarioId: "other" });
    await expectRejects(runExperiment({ spec, dataset: otherScenario, driver, selectContext: () => null }), "INVALID_COMMAND", "dataset_mismatch");
    const otherChannel = makeDataset(sixCases(), { channel: "api" });
    await expectRejects(runExperiment({ spec, dataset: otherChannel, driver, selectContext: () => null }), "INVALID_COMMAND", "dataset_mismatch");

    // Tampered dataset content under the stale digest.
    const tamperedDataset = { ...dataset, cases: dataset.cases.slice(0, 5) };
    await expectRejects(runExperiment({ spec, dataset: tamperedDataset, driver, selectContext: () => null }), "INVALID_COMMAND", "dataset_digest_mismatch");

    // Tampered spec (digest no longer matches) — the experiment was frozen with a different seed.
    const tamperedSpec = { ...spec, seed: spec.seed + 1 };
    await expectRejects(runExperiment({ spec: tamperedSpec, dataset, driver, selectContext: () => null }), "INVALID_COMMAND", "spec_digest_mismatch");

    // plannedPairs smaller than the plan is rejected.
    await expectRejects(
      runExperiment({ spec, dataset, driver, selectContext: () => null, plannedPairs: 5 }),
      "INVALID_COMMAND",
      "invalid_planned_pairs",
    );
    // Existing pairs that violate the schema are rejected; unknown pairIds are ignored.
    const bogusExisting = [{ pairId: "x", caseId: "c1" }] as unknown as ExperimentPair[];
    await expectRejects(runExperiment({ spec, dataset, driver, selectContext: () => null, existingPairs: bogusExisting }), "INVALID_COMMAND", "invalid_pair");
    const unknownPair = { ...(await runExperimentOrThrow(spec, dataset)), pairId: "pair_unrelated" };
    const ignored = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", existingPairs: [unknownPair], now: () => NOW });
    expect(ignored.pairs).toHaveLength(6);
    expect(ignored.pairs.some((p) => p.pairId === "pair_unrelated")).toBe(false);
  });

  it("T25 a selectContext exception aborts the run (harness error, not a model failure)", async () => {
    const dataset = makeDataset(sixCases());
    const spec = makeSpec(dataset);
    const { driver, runs } = createFakeDriver({ side: improvementOutputs() });
    await expect(
      runExperiment({
        spec,
        dataset,
        driver,
        selectContext: (datasetCase) => {
          if (datasetCase.caseId === "c2") return Promise.reject(new Error("matcher crashed"));
          return "BLOCK";
        },
        now: () => NOW,
      }),
    ).rejects.toThrow("matcher crashed");
    expect(runs).toHaveLength(2); // only c1's two sides ran before the harness failure
  });
});

/** Runs a full experiment once to build a pair from a foreign plan for the "unknown pairIds are ignored" check. */
async function runExperimentOrThrow(spec: ExperimentSpec, dataset: ExperimentDataset): Promise<ExperimentPair> {
  const { driver } = createFakeDriver({ side: improvementOutputs() });
  const result = await runExperiment({ spec, dataset, driver, selectContext: () => "BLOCK", now: () => NOW });
  return result.pairs[0]!;
}
