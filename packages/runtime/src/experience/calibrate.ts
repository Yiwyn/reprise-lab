// ---------------------------------------------------------------------------
// M8.2 E03 — calibration over the frozen deterministic matcher (C01).
//
// calibrateVersion() replays the supplied CalibrationSamples through
// selectExperiences() in `preview` mode (synthetic policy facts, candidates =
// [the version under test]) and checks the required sample classes:
//   - >= 2 paraphrase samples (expected match, actually selected)
//   - >= 2 distractor samples (expected exclude, excluded at selection layer
//     with a real reason — never `insufficient_budget`)
//   - >= 1 counterfactual sample that changes the conclusion -> excluded
//   - >= 1 insufficient sample (missing capability/evidence) -> excluded
//   - reviewDraftForAnswerLeak(version.body) passes
// The result carries replay evidence per sample and is persisted as a receipt
// under experience/receipts/calibrations/<calibrationRef>.json.
// ---------------------------------------------------------------------------
import type {
  CalibrationCheck,
  CalibrationResult,
  CalibrationSample,
  Experience,
  ExperienceVersion,
  ExperienceVersionState,
  Review,
} from "@reprise-lab/protocol";
import {
  M8_RANK_VERSION,
  M8_RULE_VERSION,
  type ExperienceCandidate,
  type RecallInput,
  type RecallPolicySnapshot,
} from "./contracts.js";
import { selectExperiences } from "./match.js";
import { reviewDraftForAnswerLeak } from "./projection.js";
import { canonicalJson, sha256Hex, type ExperienceStore } from "./store.js";

export interface CalibrationDeps {
  /** Optional clock override (sample replay uses the `now` passed per call). */
  now?: () => number;
}

export interface CalibrationInput {
  experience: Pick<Experience, "id" | "workspaceId" | "scenarioId" | "scenarioGeneration" | "family" | "methodKey">;
  version: ExperienceVersion;
  /** Current review state (defaults to "draft"). Used only as candidate metadata. */
  review?: Pick<Review, "state"> | null;
  samples: CalibrationSample[];
  now: number;
}

const SYNTHETIC_POLICY: RecallPolicySnapshot = {
  mode: "enabled",
  channels: ["web", "api"],
  allowedVersionIds: [],
  perRequestBudget: 384,
  stopEpoch: 0,
  validUntil: null,
  generation: 1,
  revision: 1,
};

export function calibrationRefFor(version: Pick<ExperienceVersion, "versionId" | "digest">, samples: CalibrationSample[]): string {
  return `cal_${sha256Hex(canonicalJson({ versionId: version.versionId, digest: version.digest, samples })).slice(0, 16)}`;
}

/** Build the preview candidate for the version under test. */
export function calibrationCandidate(
  experience: CalibrationInput["experience"],
  version: ExperienceVersion,
  state: ExperienceVersionState,
): ExperienceCandidate {
  return {
    experienceId: experience.id,
    versionId: version.versionId,
    digest: version.digest,
    family: experience.family,
    methodKey: experience.methodKey,
    scenarioId: experience.scenarioId,
    scenarioGeneration: experience.scenarioGeneration,
    body: version.body,
    matchSpec: version.matchSpec,
    expiresAt: version.expiresAt,
    state,
    isActivePointer: true,
    activeUsable: true,
    dependencyValid: true,
    dependencyReason: null,
    evidenceValid: true,
    evidenceReason: null,
    allowedModes: ["preview"],
  };
}

function buildRecallInput(
  experience: CalibrationInput["experience"],
  version: ExperienceVersion,
  candidate: ExperienceCandidate,
  sample: CalibrationSample,
  now: number,
): RecallInput {
  const resourceGenerations: Record<string, string> = {};
  const factValues: Record<string, string> = {};
  for (const dep of version.dependencyRefs) {
    if (dep.kind === "resource") resourceGenerations[`resource:${dep.key}`] = dep.expectedGeneration ?? "";
    if (dep.kind === "fact") factValues[`fact:${dep.key}`] = dep.expectedDigest ?? dep.expectedGeneration ?? "";
  }
  return {
    query: sample.text,
    taskAnchor: sample.taskAnchor ? { taskKind: null, query: sample.taskAnchor } : null,
    scope: {
      workspaceId: experience.workspaceId,
      scenarioId: experience.scenarioId,
      scenarioGeneration: experience.scenarioGeneration,
      channel: "web",
    },
    policy: { ...SYNTHETIC_POLICY, allowedVersionIds: [version.versionId] },
    globalStopEpoch: 0,
    visibleFacts: [],
    userOverride: sample.userOverride ? { skipExperience: true } : null,
    // Sample capabilities default to the card's required capabilities (a normal
    // scenario where they are present). Pass `capabilities: []` to simulate a
    // missing capability for an "insufficient" sample.
    capabilities: sample.capabilities ?? [...version.matchSpec.requiredCapabilities],
    resourceGenerations,
    factValues,
    asOf: now,
    ruleVersion: M8_RULE_VERSION,
    rankVersion: M8_RANK_VERSION,
    candidates: [candidate],
    mode: "preview",
    previewVersionId: version.versionId,
    budget: { maxTokens: 384, maxCodePoints: 600 },
  };
}

/**
 * Replay calibration samples through the deterministic matcher and validate
 * structure, labels, expectations and answer-leak safety.
 */
export function calibrateVersion(deps: CalibrationDeps, input: CalibrationInput): CalibrationResult {
  void deps;
  const { experience, version, samples, now } = input;
  const state: ExperienceVersionState = input.review?.state ?? "draft";
  const candidate = calibrationCandidate(experience, version, state);

  const replay: CalibrationResult["replay"] = [];
  const actualById = new Map<string, { actual: "match" | "exclude"; reason: string }>();

  for (const sample of samples) {
    let actual: "match" | "exclude" = "exclude";
    let reason = "internal_error";
    try {
      const output = selectExperiences(buildRecallInput(experience, version, candidate, sample, now));
      const selected = output.selected.some((s) => s.versionId === version.versionId);
      actual = selected ? "match" : "exclude";
      if (selected) {
        reason = "selected";
      } else {
        const decision = output.decisions.find((d) => d.versionId === version.versionId);
        reason = decision?.reason ?? output.gateReason ?? "no_candidates";
      }
    } catch {
      actual = "exclude";
      reason = "internal_error";
    }
    actualById.set(sample.id, { actual, reason });
    replay.push({
      sampleId: sample.id,
      expected: sample.expectedOutcome,
      actual,
      reason,
      passed: actual === sample.expectedOutcome,
    });
  }

  const byLabel = (label: CalibrationSample["label"]): CalibrationSample[] => samples.filter((s) => s.label === label);
  const actualOf = (id: string) => actualById.get(id) ?? { actual: "exclude" as const, reason: "internal_error" };

  const paraphrases = byLabel("paraphrase");
  const distractors = byLabel("distractor");
  const counterfactuals = byLabel("counterfactual");
  const insufficient = byLabel("insufficient");

  const paraphraseExpected = paraphrases.filter((s) => s.expectedOutcome === "match");
  const paraphraseMatched = paraphraseExpected.filter((s) => actualOf(s.id).actual === "match");
  const distractorsExpected = distractors.filter((s) => s.expectedOutcome === "exclude");
  const distractorExcludedReal = distractorsExpected.filter((s) => {
    const r = actualOf(s.id);
    return r.actual === "exclude" && r.reason !== "insufficient_budget";
  });
  const distractorHit = distractorsExpected.filter((s) => actualOf(s.id).actual === "match");
  const counterExpected = counterfactuals.filter((s) => s.expectedOutcome === "exclude");
  const counterExcluded = counterExpected.filter((s) => actualOf(s.id).actual === "exclude");
  const insufficientExpected = insufficient.filter((s) => s.expectedOutcome === "exclude");
  const insufficientExcluded = insufficientExpected.filter((s) => actualOf(s.id).actual === "exclude");

  const expectationMismatches =
    paraphrases.filter((s) => s.expectedOutcome !== "match").length +
    distractors.filter((s) => s.expectedOutcome !== "exclude").length +
    counterfactuals.filter((s) => s.expectedOutcome !== "exclude").length +
    insufficient.filter((s) => s.expectedOutcome !== "exclude").length;

  const leak = reviewDraftForAnswerLeak(version.body);

  const checks: CalibrationCheck[] = [];
  const addCheck = (name: string, passed: boolean, reasonCode: string | null, detail: string): void => {
    checks.push({ name, passed, reasonCode: passed ? null : reasonCode, detail });
  };

  // 1. paraphrases
  {
    const missing = paraphraseExpected.length < 2;
    const failed = !missing && paraphraseMatched.length < paraphraseExpected.length;
    const code = missing ? "missing_paraphrases" : failed ? "paraphrase_not_matched" : null;
    addCheck("paraphrases", !missing && !failed, code, `matched ${paraphraseMatched.length}/${paraphraseExpected.length} (need >= 2)`);
  }
  // 2. distractors
  {
    const missing = distractorExcludedReal.length < 2;
    const code = distractorHit.length > 0 ? "counterexample_hit" : missing ? "missing_distractors" : null;
    addCheck("distractors", !missing && distractorHit.length === 0, code, `excluded ${distractorExcludedReal.length}/${distractorsExpected.length} with real reason, hits ${distractorHit.length} (need >= 2 excluded)`);
  }
  // 3. counterfactual
  {
    const missing = counterExpected.length < 1;
    const leaked = !missing && counterExcluded.length < counterExpected.length;
    const code = missing ? "missing_counterfactual" : leaked ? "counterfactual_not_excluded" : null;
    addCheck("counterfactual", !missing && !leaked, code, `excluded ${counterExcluded.length}/${counterExpected.length} (need >= 1)`);
  }
  // 4. insufficient
  {
    const missing = insufficientExpected.length < 1;
    const leaked = !missing && insufficientExcluded.length < insufficientExpected.length;
    const code = missing ? "missing_insufficient" : leaked ? "insufficient_not_excluded" : null;
    addCheck("insufficient", !missing && !leaked, code, `excluded ${insufficientExcluded.length}/${insufficientExpected.length} (need >= 1)`);
  }
  // 5. answer leak
  addCheck("answer_leak", leak.ok, "answer_leak", leak.ok ? "no definitive answer phrases" : leak.hits.join(", "));
  // 6. sample expectations consistent with labels
  addCheck("sample_expectations", expectationMismatches === 0, "invalid_sample_expectation", expectationMismatches === 0 ? "labels match expectations" : `${expectationMismatches} sample(s) have unexpected expectedOutcome`);

  const complete =
    paraphraseExpected.length >= 2 &&
    distractorsExpected.length >= 2 &&
    counterExpected.length >= 1 &&
    insufficientExpected.length >= 1;
  const missing: string[] = [];
  if (paraphraseExpected.length < 2) missing.push("paraphrase");
  if (distractorsExpected.length < 2) missing.push("distractor");
  if (counterExpected.length < 1) missing.push("counterfactual");
  if (insufficientExpected.length < 1) missing.push("insufficient");

  const reasonCodes: string[] = [];
  for (const check of checks) {
    if (check.reasonCode && !reasonCodes.includes(check.reasonCode)) reasonCodes.push(check.reasonCode);
  }
  const structureAllowed = complete && checks.every((c) => c.passed);

  let nextAction: string | null = null;
  if (!complete) {
    if (missing.includes("paraphrase")) nextAction = "add_paraphrase_samples";
    else if (missing.includes("distractor")) nextAction = "add_distractor_samples";
    else if (missing.includes("counterfactual")) nextAction = "add_counterfactual_samples";
    else nextAction = "add_insufficient_samples";
  } else if (!leak.ok) {
    nextAction = "revise_body";
  } else if (reasonCodes.some((c) => c !== "answer_leak" && c !== "invalid_sample_expectation")) {
    nextAction = "revise_match";
  } else if (expectationMismatches > 0) {
    nextAction = "fix_sample_expectations";
  }

  return {
    calibrationRef: calibrationRefFor(version, samples),
    versionId: version.versionId,
    digest: version.digest,
    structureAllowed,
    complete,
    checks,
    reasonCodes,
    missing,
    nextAction,
    replay,
  };
}

/** Persist a calibration result as a receipt under receipts/calibrations/<calibrationRef>.json. */
export function persistCalibration(deps: { store: ExperienceStore }, version: Pick<ExperienceVersion, "versionId" | "digest">, result: CalibrationResult): CalibrationResult {
  if (result.versionId !== version.versionId || result.digest !== version.digest) {
    throw new Error("calibration result does not bind the version digest");
  }
  const persisted: CalibrationResult = {
    ...result,
    calibrationRef: result.calibrationRef ?? `cal_${sha256Hex(canonicalJson({ ...result, calibrationRef: null })).slice(0, 16)}`,
  };
  deps.store.writeCalibration(persisted);
  return persisted;
}
