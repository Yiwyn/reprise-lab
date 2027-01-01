import { describe, expect, it } from "vitest";
import type {
  CalibrationResult,
  CalibrationSample,
  ExperienceVersion,
  ExperimentReceipt,
  Review,
} from "@reprise-lab/protocol";
import { calibrateVersion, persistCalibration } from "../../src/experience/calibrate.js";
import { evaluateApproval, evaluateTestingEligibility, matchSpecsConflict, type EvidenceStatusEntry } from "../../src/experience/eligibility.js";
import { defaultMatchSpec } from "../../src/experience/draft.js";
import { buildVersion, cleanup, incidentMatchSpec, makeEnv, sampleBody, scopeOf, T0 } from "./experience-helpers.js";

const scope = scopeOf();
const ORIGIN_FAMILY = "evt_release_rel_origin";

const goodSamples: CalibrationSample[] = [
  { id: "p1", label: "paraphrase", text: "上线后系统报错，请按时间窗比较请求量并帮我排查原因", expectedOutcome: "match" },
  { id: "p2", label: "paraphrase", text: "这次发布后出现故障，请按时间窗比较部署版本与回退情况并定位原因", expectedOutcome: "match" },
  { id: "d1", label: "distractor", text: "帮我把这份上线通知润色成 50 字文案", expectedOutcome: "exclude" },
  { id: "d2", label: "distractor", text: "把这段发布说明翻译成英文", expectedOutcome: "exclude" },
  { id: "cf1", label: "counterfactual", text: "上线后报错，请按时间窗比较请求量和版本，帮我定位原因", expectedOutcome: "exclude", userOverride: true },
  { id: "i1", label: "insufficient", text: "上线后报错，请按时间窗比较请求量和版本，帮我定位原因", expectedOutcome: "exclude", capabilities: [] },
];

function versionFor(overrides: Partial<Parameters<typeof buildVersion>[0]> = {}): ExperienceVersion {
  return buildVersion({
    experienceId: "exp_cal_1",
    versionId: "xv_cal_1",
    createdAt: T0,
    ...overrides,
  });
}

function goodCalibration(version: ExperienceVersion): CalibrationResult {
  return calibrateVersion({}, { experience: { id: version.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution", methodKey: "compare.actual_deployments" }, version, samples: goodSamples, now: T0 });
}

function refsFor(version: ExperienceVersion): ExperienceVersion["evidenceRefs"] {
  return [
    { kind: "release", id: "rel_origin", revision: "rev_1", role: "origin", eventFamilyId: ORIGIN_FAMILY, scopeRef: "ops:gen_test_1", verifiedAt: T0, grantRef: "grant_1" },
    { kind: "release", id: "rel_transfer", revision: "rev_1", role: "transfer", eventFamilyId: "evt_release_rel_transfer", scopeRef: "ops:gen_test_1", verifiedAt: T0, grantRef: "grant_1" },
    { kind: "release", id: "rel_counter", revision: "rev_1", role: "counterexample", eventFamilyId: "evt_release_rel_counter", scopeRef: "ops:gen_test_1", verifiedAt: T0, grantRef: "grant_1" },
  ];
}

function statusesFor(version: ExperienceVersion, overrides: Partial<Record<string, Partial<EvidenceStatusEntry>>> = {}): EvidenceStatusEntry[] {
  return version.evidenceRefs.map((ref) => ({
    kind: ref.kind,
    id: ref.id,
    revision: ref.revision,
    status: "verified",
    eventFamilyId: ref.eventFamilyId,
    ...(overrides[ref.id] ?? {}),
  }));
}

function pendingReview(overrides: Partial<Review> = {}): Review {
  return {
    versionId: "xv_cal_1",
    digest: "pending",
    state: "pending_review",
    revision: 5,
    calibrationRef: "cal_1",
    experimentRef: "rcp_exp_1",
    reviewerRef: "reviewer_ok",
    reasonCodes: [],
    decidedAt: null,
    ...overrides,
  };
}

function receiptFor(version: ExperienceVersion, overrides: Partial<ExperimentReceipt> = {}): ExperimentReceipt {
  return {
    schemaVersion: 1,
    receiptId: "rcp_exp_1",
    experimentId: "xexp_1",
    workspaceId: "ws_test",
    scenarioId: "ops",
    scenarioGeneration: "gen_test_1",
    channel: "web",
    kind: "method_gain",
    experienceId: version.experienceId,
    versionId: version.versionId,
    versionDigest: version.digest,
    configDigest: "cfg_1",
    datasetVersion: "ds_1",
    rankVersion: "m8-rank-1",
    environmentClass: "authorized",
    pairCounts: { total: 24, comparable: 24, invalid: 0, improved: 6, equal: 17, regressed: 1, undecided: 0 },
    invalidReasons: {},
    criticalRegressions: 0,
    gain: 5,
    tokenDelta: { a: 1000, b: 1010, delta: 10, ratio: 0.01 },
    latencyDelta: { aMs: 100, bMs: 105 },
    decision: "pass",
    failureReasons: [],
    reviewerRef: "reviewer_ok",
    issuedAt: T0,
    validUntil: T0 + 86_400_000,
    ...overrides,
  };
}

function approvalBase(version: ExperienceVersion) {
  return {
    version,
    family: "incident_attribution" as const,
    methodKey: "compare.actual_deployments",
    review: pendingReview({ digest: version.digest }),
    receipt: receiptFor(version),
    calibration: goodCalibration(version),
    current: {
      workspaceId: "ws_test",
      scenarioId: "ops",
      scenarioGeneration: "gen_test_1",
      configDigest: "cfg_1",
      datasetVersion: "ds_1",
      rankVersion: "m8-rank-1",
      now: T0 + 1000,
    },
    evidenceStatuses: statusesFor(version),
    activeExperiences: [],
    authorizedReviewers: ["reviewer_ok"],
    dependenciesValid: true,
  };
}

describe("E03 calibration against the deterministic matcher", () => {
  it("T17 complete calibration passes: 2 paraphrases, 2 distractors, counterfactual, insufficient, no answer leak", () => {
    const version = versionFor();
    const result = calibrateVersion({}, {
      experience: { id: version.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution", methodKey: "compare.actual_deployments" },
      version,
      samples: goodSamples,
      now: T0,
    });
    expect(result.complete).toBe(true);
    expect(result.structureAllowed).toBe(true);
    expect(result.reasonCodes).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.nextAction).toBeNull();
    expect(result.calibrationRef).toMatch(/^cal_[a-f0-9]{16}$/);
    expect(result.versionId).toBe(version.versionId);
    expect(result.digest).toBe(version.digest);
    expect(result.replay).toHaveLength(goodSamples.length);
    expect(result.replay.every((r) => r.passed)).toBe(true);
    const byId = Object.fromEntries(result.replay.map((r) => [r.sampleId, r]));
    expect(byId.p1!.reason).toBe("selected");
    expect(byId.d1!.reason).not.toBe("insufficient_budget");
    expect(byId.d1!.reason).not.toBe("selected");
    expect(byId.cf1!.actual).toBe("exclude");
    expect(byId.i1!.actual).toBe("exclude");
    for (const check of result.checks) expect(check.passed, `${check.name}: ${check.detail}`).toBe(true);
    // Deterministic replay.
    const again = calibrateVersion({}, {
      experience: { id: version.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution", methodKey: "compare.actual_deployments" },
      version,
      samples: goodSamples,
      now: T0,
    });
    expect(again).toEqual(result);
  });

  it("T17 missing sample classes are reported with reason codes, missing[], nextAction", () => {
    const version = versionFor();
    const result = calibrateVersion({}, {
      experience: { id: version.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution", methodKey: "compare.actual_deployments" },
      version,
      samples: goodSamples.slice(0, 2),
      now: T0,
    });
    expect(result.complete).toBe(false);
    expect(result.structureAllowed).toBe(false);
    expect(result.missing).toEqual(["distractor", "counterfactual", "insufficient"]);
    expect(result.reasonCodes).toEqual(expect.arrayContaining(["missing_distractors", "missing_counterfactual", "missing_insufficient"]));
    expect(result.nextAction).toBe("add_distractor_samples");
  });

  it("T17 paraphrase_not_matched, counterexample_hit, counterfactual_not_excluded, insufficient_not_excluded, answer_leak", () => {
    const exp = { id: "exp_cal_1", workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution" as const, methodKey: "compare.actual_deployments" };
    const version = versionFor();
    const p1 = calibrateVersion({}, {
      experience: exp,
      version,
      samples: [...goodSamples, { id: "p3", label: "paraphrase", text: "今天天气怎么样", expectedOutcome: "match" }],
      now: T0,
    });
    expect(p1.complete).toBe(true);
    expect(p1.reasonCodes).toContain("paraphrase_not_matched");
    expect(p1.nextAction).toBe("revise_match");
    const single = calibrateVersion({}, { experience: exp, version, samples: [{ id: "p1", label: "paraphrase", text: "今天天气怎么样", expectedOutcome: "match" }], now: T0 });
    expect(single.reasonCodes).toContain("missing_paraphrases");
    expect(single.missing).toEqual(["paraphrase", "distractor", "counterfactual", "insufficient"]);

    const hitSamples = goodSamples.map((s) => (s.id === "d1" ? { ...s, text: "上线后报错，请按时间窗比较请求量和版本，帮我定位原因" } : s));
    const p2 = calibrateVersion({}, { experience: exp, version, samples: hitSamples, now: T0 });
    expect(p2.reasonCodes).toContain("counterexample_hit");
    expect(p2.structureAllowed).toBe(false);

    const cfSamples = goodSamples.map((s) => (s.id === "cf1" ? { ...s, userOverride: false } : s));
    const p3 = calibrateVersion({}, { experience: exp, version, samples: cfSamples, now: T0 });
    expect(p3.reasonCodes).toContain("counterfactual_not_excluded");

    const insSamples = goodSamples.map((s) => (s.id === "i1" ? { ...s, capabilities: ["read_incident_evidence"] } : s));
    const p4 = calibrateVersion({}, { experience: exp, version, samples: insSamples, now: T0 });
    expect(p4.reasonCodes).toContain("insufficient_not_excluded");

    const leaky = versionFor({ body: { ...sampleBody, verify: "结论必然是部署导致错误" } });
    const p5 = calibrateVersion({}, { experience: exp, version: leaky, samples: goodSamples, now: T0 });
    expect(p5.reasonCodes).toContain("answer_leak");
    expect(p5.structureAllowed).toBe(false);
    expect(p5.nextAction).toBe("revise_body");
  });

  it("T17 persistCalibration writes a receipt and recordCalibration turns a passing calibration into eligible", async () => {
    const env = makeEnv();
    try {
      const created = await env.lifecycle.createExperience(scope, {
        requestId: "cal_create",
        family: "incident_attribution",
        methodKey: "compare.actual_deployments",
        body: sampleBody,
        matchSpec: incidentMatchSpec,
        author: { role: "admin", id: "admin_1" },
      });
      const version = env.store.readVersion(created.experienceId, created.versionId)!;
      const result = calibrateVersion({}, {
        experience: { id: created.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution", methodKey: "compare.actual_deployments" },
        version,
        samples: goodSamples,
        now: T0,
      });
      const persisted = persistCalibration({ store: env.store }, version, result);
      expect(env.store.getCalibration(persisted.calibrationRef!)?.versionId).toBe(version.versionId);
      const recorded = await env.lifecycle.recordCalibration(scope, created.experienceId, {
        requestId: "cal_record",
        versionId: version.versionId,
        digest: version.digest,
        result: persisted,
        actor: { role: "admin", id: "admin_1" },
      });
      expect(recorded.state).toBe("eligible");
      expect(recorded.review.calibrationRef).toBe(persisted.calibrationRef);

      // A failing calibration on a fresh draft keeps it draft with reason codes.
      const other = await env.lifecycle.createExperience(scope, {
        requestId: "cal_create2",
        family: "incident_attribution",
        methodKey: "compare.other_method",
        body: sampleBody,
        matchSpec: incidentMatchSpec,
        author: { role: "admin", id: "admin_1" },
      });
      const otherVersion = env.store.readVersion(other.experienceId, other.versionId)!;
      const failResult = calibrateVersion({}, {
        experience: { id: other.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution", methodKey: "compare.other_method" },
        version: otherVersion,
        samples: goodSamples.slice(0, 2),
        now: T0,
      });
      persistCalibration({ store: env.store }, otherVersion, failResult);
      const failed = await env.lifecycle.recordCalibration(scope, other.experienceId, {
        requestId: "cal_record2",
        versionId: otherVersion.versionId,
        digest: otherVersion.digest,
        result: failResult,
        actor: { role: "admin", id: "admin_1" },
      });
      expect(failed.state).toBe("draft");
      expect(failed.review.reasonCodes).toEqual(expect.arrayContaining(["missing_distractors"]));
    } finally {
      cleanup(env.dir);
    }
  });
});

describe("E03 eligibility: eligible stage", () => {
  it("T17 accepts origin + independent transfer family + counterexample with a passing calibration", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const decision = evaluateTestingEligibility({ version, evidenceStatuses: statusesFor(version), calibration: goodCalibration(version), scope });
    expect(decision.allowed).toBe(true);
    expect(decision.stage).toBe("eligible");
    expect(decision.reasons).toEqual([]);
    expect(decision.reasonCodes).toEqual([]);
    expect(decision.missingEvidence).toEqual([]);
    expect(decision.nextAction).toBeNull();
  });

  it("T17 same-source fork masquerading as independent (same eventFamilyId) is rejected; unknown family never independent", () => {
    const version = versionFor();
    const withRefs = { ...version, evidenceRefs: refsFor(version) };
    // Transfer shares the origin event family (session fork/replay) -> same_event_family.
    const forked = evaluateTestingEligibility({
      version: withRefs,
      evidenceStatuses: statusesFor(withRefs, { rel_transfer: { eventFamilyId: ORIGIN_FAMILY } }),
      calibration: goodCalibration(withRefs),
      scope,
    });
    expect(forked.allowed).toBe(false);
    expect(forked.reasonCodes).toContain("same_event_family");
    expect(forked.missingEvidence).toContain("independent_transfer_evidence");
    expect(forked.nextAction).toBe("add_independent_evidence");

    const unknownFamily = evaluateTestingEligibility({
      version: withRefs,
      evidenceStatuses: statusesFor(withRefs, { rel_transfer: { eventFamilyId: "unknown" } }),
      calibration: goodCalibration(withRefs),
      scope,
    });
    expect(unknownFamily.allowed).toBe(false);
    expect(unknownFamily.reasonCodes).toContain("same_event_family");

    // Only positive feedback: no transfer evidence at all.
    const onlyPositive = versionFor({ evidenceRefs: [refsFor(versionFor())[0]!] });
    const noTransfer = evaluateTestingEligibility({ version: onlyPositive, evidenceStatuses: statusesFor(onlyPositive), calibration: goodCalibration(onlyPositive), scope });
    expect(noTransfer.allowed).toBe(false);
    // Counterexample requirement is satisfied by the passing calibration distractors; transfer is not.
    expect(noTransfer.missingEvidence).toEqual(["independent_transfer_evidence"]);
    expect(noTransfer.reasonCodes).toContain("transfer_evidence_missing");
    expect(noTransfer.nextAction).toBe("add_independent_evidence");
  });

  it("T17 deleted/rolled-back source: stale evidence yields origin_not_current + evidence_changed", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const decision = evaluateTestingEligibility({
      version,
      evidenceStatuses: statusesFor(version, { rel_origin: { status: "stale", reasonCode: "origin_rolled_back" } }),
      calibration: goodCalibration(version),
      scope,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCodes).toContain("origin_not_current");
    expect(decision.reasonCodes).toContain("evidence_changed");
    expect(decision.missingEvidence).toContain("origin_evidence");
    expect(decision.nextAction).toBe("review_source");

    // Without calibration distractors, a deleted counterexample evidence ref blocks eligibility.
    const calWithoutDistractors = { ...goodCalibration(version), checks: goodCalibration(version).checks.filter((c) => c.name !== "distractors") };
    const deleted = evaluateTestingEligibility({
      version,
      evidenceStatuses: statusesFor(version, { rel_counter: { status: "unavailable" } }),
      calibration: calWithoutDistractors,
      scope,
    });
    expect(deleted.allowed).toBe(false);
    expect(deleted.reasonCodes).toContain("counterexample_missing");
    expect(deleted.missingEvidence).toContain("counterexample_evidence");
  });

  it("T17 calibration distractor checks can satisfy the counterexample requirement; missing/stale calibration and answer leak block", () => {
    const twoRefs = versionFor({ evidenceRefs: refsFor(versionFor()).slice(0, 2) });
    const cal = goodCalibration(twoRefs);
    expect(cal.checks.some((c) => c.name === "distractors" && c.passed)).toBe(true);
    const ok = evaluateTestingEligibility({ version: twoRefs, evidenceStatuses: statusesFor(twoRefs), calibration: cal, scope });
    expect(ok.allowed).toBe(true);

    const noCal = evaluateTestingEligibility({ version: twoRefs, evidenceStatuses: statusesFor(twoRefs), calibration: null, scope });
    expect(noCal.reasonCodes).toContain("calibration_missing");
    expect(noCal.nextAction).toBe("calibrate");

    const staleCal = evaluateTestingEligibility({
      version: twoRefs,
      evidenceStatuses: statusesFor(twoRefs),
      calibration: { ...cal, digest: "0".repeat(64) },
      scope,
    });
    expect(staleCal.reasonCodes).toContain("calibration_stale");

    const leaky = versionFor({ body: { ...sampleBody, verify: "必然是部署导致错误" }, evidenceRefs: refsFor(versionFor()) });
    const leakDecision = evaluateTestingEligibility({ version: leaky, evidenceStatuses: statusesFor(leaky), calibration: goodCalibration(leaky), scope });
    expect(leakDecision.allowed).toBe(false);
    expect(leakDecision.reasonCodes).toContain("unsupported_claim");
    expect(leakDecision.nextAction).toBe("revise_body");

    // Evidence ref from another scope is not accepted.
    const foreignRefs = refsFor(versionFor()).map((r) => ({ ...r, scopeRef: "billing:gen_other" }));
    const foreign = versionFor({ evidenceRefs: foreignRefs });
    const foreignDecision = evaluateTestingEligibility({ version: foreign, evidenceStatuses: statusesFor(foreign), calibration: goodCalibration(foreign), scope });
    expect(foreignDecision.allowed).toBe(false);
    expect(foreignDecision.reasonCodes).toContain("evidence_scope_mismatch");

    // Holdout/sealed material can never count as evidence.
    const holdout = evaluateTestingEligibility({
      version: twoRefs,
      evidenceStatuses: statusesFor(twoRefs, { rel_transfer: { holdout: true } }),
      calibration: cal,
      scope,
    });
    expect(holdout.allowed).toBe(false);
  });
});

describe("E03 eligibility: approval matrix", () => {
  it("T18 only a fully matching receipt proceeds to approval (stage active)", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const decision = evaluateApproval(approvalBase(version));
    expect(decision.allowed).toBe(true);
    expect(decision.stage).toBe("active");
    expect(decision.reasons).toEqual([]);
    expect(decision.nextAction).toBeNull();
  });

  it("T18 rejection matrix: tampered digest, old receipt, new model/config, deleted source, conflict, forged flags, synthetic in production", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const cases: Array<{ name: string; patch: (base: ReturnType<typeof approvalBase>) => unknown; code: string }> = [
      { name: "tampered receipt digest", patch: (b) => ({ ...b, receipt: receiptFor(version, { versionDigest: "a".repeat(64) }) }), code: "receipt_digest_mismatch" },
      { name: "tampered review digest", patch: (b) => ({ ...b, review: pendingReview({ digest: "b".repeat(64) }) }), code: "digest_mismatch" },
      { name: "receipt bound to another version", patch: (b) => ({ ...b, receipt: receiptFor(version, { versionId: "xv_other_9" }) }), code: "receipt_mismatch" },
      { name: "receipt binding mismatch", patch: (b) => ({ ...b, review: pendingReview({ digest: version.digest, experimentRef: "rcp_other" }) }), code: "receipt_binding_mismatch" },
      { name: "old expired receipt", patch: (b) => ({ ...b, receipt: receiptFor(version, { validUntil: T0 + 500 }), current: { ...b.current, now: T0 + 500 } }), code: "receipt_expired" },
      { name: "new model/config", patch: (b) => ({ ...b, current: { ...b.current, configDigest: "cfg_2" } }), code: "receipt_config_changed" },
      { name: "dataset changed", patch: (b) => ({ ...b, current: { ...b.current, datasetVersion: "ds_2" } }), code: "receipt_dataset_changed" },
      { name: "rank version changed", patch: (b) => ({ ...b, current: { ...b.current, rankVersion: "m8-rank-2" } }), code: "receipt_rank_changed" },
      { name: "receipt not pass", patch: (b) => ({ ...b, receipt: receiptFor(version, { decision: "fail" }) }), code: "receipt_not_pass" },
      { name: "receipt inconclusive", patch: (b) => ({ ...b, receipt: receiptFor(version, { decision: "inconclusive" }) }), code: "receipt_not_pass" },
      { name: "critical regression", patch: (b) => ({ ...b, receipt: receiptFor(version, { criticalRegressions: 1 }) }), code: "critical_regression" },
      { name: "synthetic receipt in production", patch: (b) => ({ ...b, receipt: receiptFor(version, { environmentClass: "synthetic" }), isolation: false }), code: "synthetic_only" },
      { name: "receipt scope mismatch", patch: (b) => ({ ...b, receipt: receiptFor(version, { scenarioGeneration: "gen_test_2" }) }), code: "receipt_scope_mismatch" },
      { name: "reviewer unauthorized", patch: (b) => ({ ...b, review: pendingReview({ digest: version.digest, reviewerRef: "mallory" }) }), code: "reviewer_unauthorized" },
      { name: "no authorized reviewer list in production", patch: (b) => ({ ...b, authorizedReviewers: [] }), code: "reviewer_unauthorized" },
      { name: "missing reviewer", patch: (b) => ({ ...b, review: pendingReview({ digest: version.digest, reviewerRef: null }) }), code: "reviewer_missing" },
      { name: "review not pending", patch: (b) => ({ ...b, review: pendingReview({ digest: version.digest, state: "active" }) }), code: "review_not_pending" },
      { name: "deleted source (stale evidence)", patch: (b) => ({ ...b, evidenceStatuses: statusesFor(version, { rel_origin: { status: "stale" } }) }), code: "origin_not_current" },
      { name: "evidence unavailable", patch: (b) => ({ ...b, evidenceStatuses: statusesFor(version, { rel_transfer: { status: "unavailable" } }) }), code: "transfer_evidence_missing" },
      { name: "counterexample stale", patch: (b) => ({ ...b, evidenceStatuses: statusesFor(version, { rel_counter: { status: "stale" } }), calibration: { ...goodCalibration(version), checks: goodCalibration(version).checks.filter((c) => c.name !== "distractors") } }), code: "evidence_changed" },
      { name: "dependencies changed", patch: (b) => ({ ...b, dependenciesValid: false }), code: "dependency_changed" },
      { name: "missing receipt", patch: (b) => ({ ...b, receipt: null }), code: "receipt_missing" },
      { name: "calibration stale", patch: (b) => ({ ...b, calibration: { ...goodCalibration(version), digest: "c".repeat(64) } }), code: "calibration_stale" },
    ];
    for (const c of cases) {
      const base = approvalBase(version);
      const decision = evaluateApproval(c.patch(base) as never);
      expect(decision.allowed, c.name).toBe(false);
      expect(decision.reasonCodes, c.name).toContain(c.code);
      expect(decision.reasons.length, c.name).toBeGreaterThan(0);
      expect(decision.nextAction, c.name).not.toBeNull();
    }
  });

  it("T18 synthetic receipt is usable only in the isolation namespace (with any non-empty reviewer)", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const production = evaluateApproval({
      ...approvalBase(version),
      receipt: receiptFor(version, { environmentClass: "synthetic" }),
      isolation: false,
    });
    expect(production.allowed).toBe(false);
    expect(production.reasonCodes).toEqual(["synthetic_only"]);

    const isolated = evaluateApproval({
      ...approvalBase(version),
      receipt: receiptFor(version, { environmentClass: "synthetic" }),
      isolation: true,
      authorizedReviewers: [],
    });
    expect(isolated.allowed).toBe(true);
    expect(isolated.stage).toBe("active");
    expect(isolated.reasonCodes).not.toContain("synthetic_only");
    expect(isolated.reasonCodes).not.toContain("reviewer_unauthorized");

    // Production namespace with an empty authorized-reviewer list is always rejected.
    const prodNoList = evaluateApproval({ ...approvalBase(version), authorizedReviewers: [] });
    expect(prodNoList.allowed).toBe(false);
    expect(prodNoList.reasonCodes).toContain("reviewer_unauthorized");
  });

  it("T18 forged approval flags are never trusted: only server-computed fields count", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const forged = {
      ...approvalBase(version),
      receipt: null,
      review: pendingReview({ digest: version.digest, state: "active", decidedAt: T0 }),
      passed: true,
      approved: true,
      reviewState: "active",
      decision: "pass",
      experimentPassed: true,
      criticalRegressions: 0,
      receiptDecision: "pass",
    };
    const decision = evaluateApproval(forged as never);
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCodes).toContain("receipt_missing");
    expect(decision.reasonCodes).toContain("review_not_pending");

    const forgedReceipt = { ...receiptFor(version), decision: "fail" } as ExperimentReceipt & { passed?: boolean; approved?: boolean };
    forgedReceipt.passed = true;
    forgedReceipt.approved = true;
    const decision2 = evaluateApproval({ ...approvalBase(version), receipt: forgedReceipt });
    expect(decision2.allowed).toBe(false);
    expect(decision2.reasonCodes).toContain("receipt_not_pass");
  });

  it("T18 conflicting active methods in the same scenario generation are rejected; disjoint or other-family methods are not", () => {
    const version = versionFor({ evidenceRefs: refsFor(versionFor()) });
    const conflicting = {
      experienceId: "exp_other",
      methodKey: "check.other_method",
      versionId: "xv_other_1",
      family: "incident_attribution" as const,
      matchSpec: { ...defaultMatchSpec("incident_attribution"), objectTerms: ["上线"] },
      state: "active" as const,
    };
    const conflict = evaluateApproval({ ...approvalBase(version), activeExperiences: [conflicting] });
    expect(conflict.allowed).toBe(false);
    expect(conflict.reasonCodes).toContain("conflict");
    expect(conflict.nextAction).toBe("revise_match");

    // Same experience (replacement of its own active version) is never a conflict.
    const self = evaluateApproval({
      ...approvalBase(version),
      activeExperiences: [{ ...conflicting, experienceId: version.experienceId, methodKey: "compare.actual_deployments" }],
    });
    expect(self.allowed).toBe(true);

    // Different family never conflicts.
    const otherFamily = evaluateApproval({
      ...approvalBase(version),
      activeExperiences: [{ ...conflicting, family: "data_reconciliation" }],
    });
    expect(otherFamily.allowed).toBe(true);

    // Disjoint required groups / object terms do not overlap.
    const disjointSpec = {
      taskKinds: ["incident_attribution" as const],
      requiredGroups: [["灰度"], ["延迟"]],
      supportingTerms: [],
      excludedIntents: [],
      requiredCapabilities: [],
    };
    expect(matchSpecsConflict(defaultMatchSpec("incident_attribution"), disjointSpec)).toBe(false);
    expect(matchSpecsConflict(defaultMatchSpec("incident_attribution"), conflicting.matchSpec)).toBe(true);
    const disjoint = evaluateApproval({
      ...approvalBase(version),
      activeExperiences: [{ ...conflicting, matchSpec: disjointSpec }],
    });
    expect(disjoint.allowed).toBe(true);
    // Inactive experiences do not count.
    const inactive = evaluateApproval({ ...approvalBase(version), activeExperiences: [{ ...conflicting, state: "paused" }] });
    expect(inactive.allowed).toBe(true);
  });
});
