import type { ExperienceExcludedIntent, RecallDecision, RecallExclusionReason } from "@reprise-lab/protocol";
import {
  M8_RANK_VERSION,
  M8_RULE_VERSION,
  type ExperienceCandidate,
  type RecallEngineOutput,
  type RecallInput,
} from "./contracts.js";
import { renderExperienceBlockForBudget } from "./context.js";
import { classifyQuery, matchAlias, type QueryFeatures } from "./features.js";
import { hasObjectMatch, M8_SCORE_THRESHOLD, scoreCandidate } from "./rank.js";

export { M8_RULE_VERSION, M8_RANK_VERSION };

/**
 * Reason recorded for survivors that passed every hard filter and the score
 * threshold but lost the per-request selection cap (online/shadow keep at most
 * one card). Not part of the protocol enum `RECALL_EXCLUSION_REASONS`;
 * `RecallDecision.reason` and `excludedReasonCounts` are plain strings and
 * carry it verbatim.
 */
export const LOWER_RANK_REASON = "lower_rank";

// ---------------------------------------------------------------------------
// C01 — deterministic experience matching (docs/m8/03-recall.md §2–§3,
// implementation-notes §5). Pure: no network, no Date.now(), no filesystem.
// Deterministic regardless of candidate array order (candidates are sorted on
// a copy by methodKey, versionId, experienceId before processing and the
// decisions output uses the same stable order).
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareCandidates(a: ExperienceCandidate, b: ExperienceCandidate): number {
  return (
    compareStrings(a.methodKey, b.methodKey) ||
    compareStrings(a.versionId, b.versionId) ||
    compareStrings(a.experienceId, b.experienceId)
  );
}

function makeDecision(
  candidate: ExperienceCandidate,
  selected: boolean,
  score: number | null,
  reason: string,
): RecallDecision {
  return {
    experienceId: candidate.experienceId,
    versionId: candidate.versionId,
    methodKey: candidate.methodKey,
    selected,
    score,
    reason,
  };
}

function countReasons(decisions: readonly RecallDecision[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const d of decisions) {
    if (d.selected) continue;
    counts[d.reason] = (counts[d.reason] ?? 0) + 1;
  }
  return counts;
}

function emptyGate(
  gateReason: RecallExclusionReason,
  ruleVersion: string,
  taskKind: string | null,
): RecallEngineOutput {
  return {
    selected: [],
    excludedReasonCounts: {},
    decisions: [],
    ruleVersion,
    taskKind,
    elapsedMs: 0,
    gateReason,
  };
}

/** Complete list of candidate decisions all sharing one gate reason. */
function uniformGate(
  gateReason: RecallExclusionReason,
  candidates: readonly ExperienceCandidate[],
  ruleVersion: string,
  taskKind: string | null,
): RecallEngineOutput {
  const decisions = candidates.map((c) => makeDecision(c, false, null, gateReason));
  return {
    selected: [],
    excludedReasonCounts: countReasons(decisions),
    decisions,
    ruleVersion,
    taskKind,
    elapsedMs: 0,
    gateReason,
  };
}

function intersectsExcluded(
  classified: readonly ExperienceExcludedIntent[],
  cardExcluded: readonly ExperienceExcludedIntent[],
): boolean {
  for (const intent of classified) {
    if (cardExcluded.includes(intent)) return true;
  }
  return false;
}

/**
 * Step 1 gate: scope + policy. No candidates are evaluated (their bodies are
 * not loaded) when this gate fails, so `decisions` stays empty.
 */
function policyAndScopeGate(input: RecallInput): RecallExclusionReason | null {
  const scope = input.scope;
  if (!scope || typeof scope.workspaceId !== "string" || scope.workspaceId.length === 0) {
    return "scope_unresolved";
  }
  if (scope.scenarioId === null || scope.scenarioGeneration === null) {
    // Online/shadow/preview all require a bound scenario generation; a
    // default (workspace-only) or unresolved session never reads experience.
    return "scope_unresolved";
  }
  const policy = input.policy;
  if (!policy) return "policy_off";
  if (policy.mode === "off") return "policy_off";
  if (policy.stopEpoch !== input.globalStopEpoch) return "policy_stale";
  if (policy.validUntil !== null && input.asOf >= policy.validUntil) return "policy_stale";
  if (!Array.isArray(policy.channels) || !policy.channels.includes(scope.channel)) return "channel_not_allowed";
  if (input.mode === "online" && policy.mode !== "enabled") return "policy_off";
  if (input.mode === "shadow" && policy.mode !== "shadow") return "policy_off";
  return null;
}

interface CandidateOutcome {
  candidate: ExperienceCandidate;
  reason: string | null;
  score: number | null;
}

/**
 * Hard filters for one candidate. Returns the FIRST failing reason:
 * scope → revoked/stale → pointer/mode/whitelist → expired/dependency/evidence
 * → capabilities → excluded intent / task / requiredGroups. Step 6 (threshold
 * / duplicate / budget / conflict / selection) runs over the survivors
 * afterwards.
 */
function filterCandidate(
  input: RecallInput,
  features: QueryFeatures,
  matchText: string,
  candidate: ExperienceCandidate,
): RecallExclusionReason | null {
  const scope = input.scope;
  const policy = input.policy!;

  // --- 1. Candidate scope must equal the resolved scenario generation -----
  if (
    candidate.scenarioId !== scope.scenarioId ||
    candidate.scenarioGeneration !== scope.scenarioGeneration
  ) {
    return "scope_unresolved";
  }

  // --- 2. Terminal review states: revoked / stale ------------------------
  // Checked before pointer/mode so the authoritative revocation reason is
  // not masked by `not_active` once the manifest pointer has already moved.
  if (candidate.state === "revoked") return "revoked";
  if (candidate.state === "stale") return "dependency_changed";

  // --- 3. Pointer / state / execution mode --------------------------------
  if (input.mode === "preview") {
    if (input.previewVersionId === undefined || candidate.versionId !== input.previewVersionId) {
      return "not_active";
    }
  } else if (input.mode === "shadow") {
    if (!candidate.allowedModes.includes("shadow")) return "not_active";
    if (!policy.allowedVersionIds.includes(candidate.versionId)) return "version_not_allowed";
  } else {
    const onlineEligible =
      candidate.isActivePointer &&
      candidate.state === "active" &&
      candidate.activeUsable &&
      candidate.allowedModes.includes("online");
    if (!onlineEligible) return "not_active";
    if (!policy.allowedVersionIds.includes(candidate.versionId)) return "version_not_allowed";
  }

  // --- 4. Validity: expiry / dependency / evidence ------------------------
  if (candidate.expiresAt !== null && input.asOf >= candidate.expiresAt) return "expired";
  if (!candidate.dependencyValid) return candidate.dependencyReason ?? "dependency_changed";
  if (!candidate.evidenceValid) return candidate.evidenceReason ?? "evidence_unknown";

  // --- 5. Capabilities + facts -------------------------------------------
  // Candidate cards do not carry DependencyRefs in the frozen contract; the
  // caller snapshots fact/resource conflicts into dependencyValid=false with
  // dependencyReason "fact_conflict" / "user_override" / "dependency_changed",
  // which is passed through above. `userOverride.disabledFactKeys` therefore
  // has no candidate-level effect here unless the caller encoded it that way;
  // `skipExperience` is handled as a whole-request gate.
  const capabilities = new Set(input.capabilities ?? []);
  for (const cap of candidate.matchSpec.requiredCapabilities) {
    if (!capabilities.has(cap)) return "capability_missing";
  }

  // --- 6. Task + lexical (excluded intents win over matching) ------------
  if (intersectsExcluded(features.excludedIntents, candidate.matchSpec.excludedIntents)) {
    return "excluded_intent";
  }
  if (features.taskKind === null || !candidate.matchSpec.taskKinds.includes(features.taskKind)) {
    return "task_mismatch";
  }
  for (const group of candidate.matchSpec.requiredGroups) {
    let hit = false;
    for (const alias of group) {
      if (matchAlias(matchText, alias)) {
        hit = true;
        break;
      }
    }
    if (!hit) return "required_missing";
  }

  return null;
}

/**
 * Pure deterministic selector: `RecallInput → RecallEngineOutput`.
 *
 * Order:
 *   gate  (scope/policy) → no candidates loaded → no_candidates →
 *   userOverride.skipExperience → classification gates (excluded intent /
 *   ambiguous_task / task_mismatch) → per-candidate hard filters 1–5 in the
 *   documented order → score (threshold 80) → duplicate (same methodKey keeps
 *   the manifest pointer) → budget (whole-card render) → mutually exclusive
 *   family conflict (resolved only by current-turn objectTerms) → selection
 *   (online/shadow at most 1; preview selects the tested version).
 */
export function selectExperiences(input: RecallInput): RecallEngineOutput {
  const ruleVersion = input.ruleVersion || M8_RULE_VERSION;

  // ---- Gate: scope + policy (no candidate evaluation) ---------------------
  const policyGate = policyAndScopeGate(input);
  if (policyGate) return emptyGate(policyGate, ruleVersion, null);

  const candidates = [...(input.candidates ?? [])].sort(compareCandidates);
  if (candidates.length === 0) return emptyGate("no_candidates", ruleVersion, null);

  const features = classifyQuery(input.query, input.taskAnchor ?? null);
  const taskKindOut = features.taskKind;

  // ---- Gate: user override (“this turn don’t use experience”) -------------
  if (input.userOverride?.skipExperience) {
    return uniformGate("user_override", candidates, ruleVersion, taskKindOut);
  }

  // ---- Gate: classification ----------------------------------------------
  // Excluded intents always win over matching. `no_experience` vetoes every
  // card; other excluded intents veto cards that declare them.
  const noExperience = features.excludedIntents.includes("no_experience");
  if (noExperience || features.ambiguous || features.taskKind === null) {
    const decisions = candidates.map((c) => {
      const excluded = noExperience || intersectsExcluded(features.excludedIntents, c.matchSpec.excludedIntents);
      let reason: RecallExclusionReason;
      if (excluded) reason = "excluded_intent";
      else if (features.ambiguous) reason = "ambiguous_task";
      else reason = "task_mismatch";
      return makeDecision(c, false, null, reason);
    });
    const reasons = new Set(decisions.map((d) => d.reason));
    let gateReason: RecallExclusionReason;
    if (reasons.size === 1) gateReason = [...reasons][0] as RecallExclusionReason;
    else if (features.ambiguous) gateReason = "ambiguous_task";
    else if (features.taskKind === null) gateReason = "task_mismatch";
    else gateReason = "excluded_intent";
    return {
      selected: [],
      excludedReasonCounts: countReasons(decisions),
      decisions,
      ruleVersion,
      taskKind: taskKindOut,
      elapsedMs: 0,
      gateReason,
    };
  }

  // `features.normalized` keeps quoted spans (referenced material may satisfy
  // card aliases) and includes the inherited anchor query when applicable.
  const matchText = features.normalized;

  // ---- Hard filters per candidate ----------------------------------------
  const outcomes: CandidateOutcome[] = candidates.map((candidate) => {
    const fail = filterCandidate(input, features, matchText, candidate);
    if (fail) return { candidate, reason: fail, score: null };
    const breakdown = scoreCandidate(candidate, features);
    if (breakdown.total < M8_SCORE_THRESHOLD) {
      return { candidate, reason: "low_score", score: breakdown.total };
    }
    return { candidate, reason: null, score: breakdown.total };
  });

  // ---- Step 6a: same methodKey keeps the manifest pointer ----------------
  const byMethodKey = new Map<string, CandidateOutcome[]>();
  for (const o of outcomes) {
    if (o.reason !== null) continue;
    const list = byMethodKey.get(o.candidate.methodKey);
    if (list) list.push(o);
    else byMethodKey.set(o.candidate.methodKey, [o]);
  }
  for (const group of byMethodKey.values()) {
    if (group.length <= 1) continue;
    const pointers = group.filter((o) => o.candidate.isActivePointer);
    if (pointers.length === 0) continue;
    for (const o of group) {
      if (!o.candidate.isActivePointer) o.reason = "duplicate";
    }
  }

  // ---- Step 6b: budget (whole-card render) --------------------------------
  if (input.budget) {
    const { maxTokens, maxCodePoints } = input.budget;
    for (const o of outcomes) {
      if (o.reason !== null) continue;
      const rendered = renderExperienceBlockForBudget(o.candidate.body, maxTokens, maxCodePoints);
      if (!rendered.ok) o.reason = "insufficient_budget";
    }
  }

  // ---- Step 6c: mutually exclusive family conflict ------------------------
  // Several applicable cards of the same family (different methodKeys) are
  // mutually exclusive unless the current turn's explicit business objects
  // single out exactly one of them. No auto-resolution by score.
  const byFamily = new Map<string, CandidateOutcome[]>();
  for (const o of outcomes) {
    if (o.reason !== null) continue;
    const list = byFamily.get(o.candidate.family);
    if (list) list.push(o);
    else byFamily.set(o.candidate.family, [o]);
  }
  for (const group of byFamily.values()) {
    if (group.length <= 1) continue;
    const distinctMethodKeys = new Set(group.map((o) => o.candidate.methodKey));
    if (distinctMethodKeys.size <= 1) continue;
    const matching = group.filter((o) =>
      hasObjectMatch(o.candidate.matchSpec.objectTerms, features.objectTerms),
    );
    if (matching.length === 1) {
      for (const o of group) {
        if (o !== matching[0]) o.reason = "conflict";
      }
    } else {
      for (const o of group) o.reason = "conflict";
    }
  }

  // ---- Step 6d: selection (rank order) ------------------------------------
  const survivors = outcomes
    .filter((o) => o.reason === null)
    .sort(
      (a, b) =>
        (b.score ?? 0) - (a.score ?? 0) ||
        compareStrings(a.candidate.methodKey, b.candidate.methodKey) ||
        compareStrings(a.candidate.versionId, b.candidate.versionId),
    );
  let chosen: CandidateOutcome | null = null;
  if (survivors.length > 0) {
    if (input.mode === "preview") {
      chosen =
        survivors.find((o) => o.candidate.versionId === input.previewVersionId) ?? survivors[0]!;
    } else {
      chosen = survivors[0]!;
    }
    for (const o of survivors) {
      if (o !== chosen) o.reason = LOWER_RANK_REASON;
    }
  }

  // ---- Assemble decisions in stable candidate order -----------------------
  const decisions: RecallDecision[] = outcomes.map((o) => {
    if (o === chosen) {
      return makeDecision(o.candidate, true, o.score, "selected");
    }
    return makeDecision(o.candidate, false, o.score, o.reason ?? "low_score");
  });

  const selected = chosen
    ? [
        {
          experienceId: chosen.candidate.experienceId,
          versionId: chosen.candidate.versionId,
          methodKey: chosen.candidate.methodKey,
          score: chosen.score ?? 0,
          title: chosen.candidate.body.title,
        },
      ]
    : [];

  return {
    selected,
    excludedReasonCounts: countReasons(decisions),
    decisions,
    ruleVersion,
    taskKind: taskKindOut,
    elapsedMs: 0,
    gateReason: null,
  };
}
