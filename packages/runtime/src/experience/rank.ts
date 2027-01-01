import type { ExperienceCandidate } from "./contracts.js";
import { matchAlias, normalizeAlias, type QueryFeatures } from "./features.js";

// ---------------------------------------------------------------------------
// C01 — deterministic integer ranking (docs/m8/03-recall.md §3,
// implementation-notes §5.4). Frozen rule version: M8_RANK_VERSION.
//
// Hard-filtered survivors only:
//   explicit task-kind match ............ +50
//   all required groups satisfied ....... +30
//   supporting concepts, 5 each, cap 15 .. +5 × min(distinct concepts hit, 3)
//     (each concept counted once; aliases never stack)
//   current-turn object matches objectTerms +5
// Threshold 80. No popularity / recency / feedback / model signals.
// ---------------------------------------------------------------------------

export const M8_SCORE_THRESHOLD = 80;
export const M8_SCORE_TASK_KIND = 50;
export const M8_SCORE_REQUIRED_GROUPS = 30;
export const M8_SCORE_SUPPORTING_PER_CONCEPT = 5;
export const M8_SCORE_SUPPORTING_MAX_CONCEPTS = 3;
export const M8_SCORE_SUPPORTING_CAP = M8_SCORE_SUPPORTING_PER_CONCEPT * M8_SCORE_SUPPORTING_MAX_CONCEPTS;
export const M8_SCORE_OBJECT_MATCH = 5;

export interface ScoreBreakdown {
  taskKind: number;
  requiredGroups: number;
  supportingConcepts: number;
  supporting: number;
  objectMatch: boolean;
  object: number;
  total: number;
  matchedConcepts: string[];
}

/** Every required group must have at least one alias occurring in the normalized text. */
export function allRequiredGroupsSatisfied(groups: readonly (readonly string[])[], textNormalized: string): boolean {
  for (const group of groups) {
    let hit = false;
    for (const alias of group) {
      if (matchAlias(textNormalized, alias)) {
        hit = true;
        break;
      }
    }
    if (!hit) return false;
  }
  return true;
}

/**
 * Current-turn business object vs. card-approved object terms. A match is a
 * normalized full-phrase containment in either direction (min length 2) so
 * "prod"/"production" and "生产"/"生产环境" pair up.
 */
export function hasObjectMatch(
  cardObjectTerms: readonly string[] | undefined,
  turnObjectTerms: readonly string[],
): boolean {
  if (!cardObjectTerms || cardObjectTerms.length === 0 || turnObjectTerms.length === 0) return false;
  for (const rawCard of cardObjectTerms) {
    const card = normalizeAlias(rawCard);
    if (card.length < 2) continue;
    for (const rawTurn of turnObjectTerms) {
      const turn = normalizeAlias(rawTurn);
      if (turn.length < 2) continue;
      if (turn === card || turn.includes(card) || card.includes(turn)) return true;
    }
  }
  return false;
}

/** Distinct supporting concepts (normalized terms, alias lists deduped) present in the query. */
export function matchedSupportingConcepts(terms: readonly string[], textNormalized: string): string[] {
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const raw of terms) {
    if (matchAlias(textNormalized, raw)) {
      const key = normalizeAlias(raw);
      if (seen.has(key)) continue;
      seen.add(key);
      matched.push(key);
    }
  }
  return matched;
}

/** Score one candidate that already passed the hard filters. */
export function scoreCandidate(candidate: ExperienceCandidate, features: QueryFeatures): ScoreBreakdown {
  const spec = candidate.matchSpec;
  const text = features.normalized;

  const taskKind =
    features.taskKind !== null && spec.taskKinds.includes(features.taskKind) ? M8_SCORE_TASK_KIND : 0;
  const groupsOk = allRequiredGroupsSatisfied(spec.requiredGroups, text);
  const requiredGroups = groupsOk ? M8_SCORE_REQUIRED_GROUPS : 0;
  const matchedConcepts = matchedSupportingConcepts(spec.supportingTerms, text);
  const supportingConcepts = Math.min(matchedConcepts.length, M8_SCORE_SUPPORTING_MAX_CONCEPTS);
  const supporting = supportingConcepts * M8_SCORE_SUPPORTING_PER_CONCEPT;
  const objectMatch = hasObjectMatch(spec.objectTerms, features.objectTerms);
  const object = objectMatch ? M8_SCORE_OBJECT_MATCH : 0;

  return {
    taskKind,
    requiredGroups,
    supportingConcepts,
    supporting,
    objectMatch,
    object,
    total: taskKind + requiredGroups + supporting + object,
    matchedConcepts,
  };
}
