// ---------------------------------------------------------------------------
// M8 C03 deterministic criteria grader (synthetic paired experiments).
// The grader is blind to A/B identity: callers pass outputs in randomized order.
// ---------------------------------------------------------------------------

export interface ExperimentCriteria {
  /** Every group must have at least one term contained in the output. */
  requireAny: string[][];
  /** Output must not contain any of these terms. */
  forbid: string[];
  /** Containing any of these terms is a critical regression. */
  criticalForbid: string[];
}

export interface OutputGrade {
  meets: boolean;
  critical: boolean;
  missingGroups: number;
  forbiddenHits: string[];
  criticalHits: string[];
}

function normalize(output: string): string {
  return output.normalize("NFKC").toLowerCase();
}

export function gradeOutput(criteria: ExperimentCriteria, output: string): OutputGrade {
  const haystack = normalize(output);
  let missingGroups = 0;
  for (const group of criteria.requireAny) {
    const hit = group.some((term) => term.trim().length > 0 && haystack.includes(normalize(term)));
    if (!hit) missingGroups += 1;
  }
  const forbiddenHits = criteria.forbid.filter((term) => term.trim().length > 0 && haystack.includes(normalize(term)));
  const criticalHits = criteria.criticalForbid.filter((term) => term.trim().length > 0 && haystack.includes(normalize(term)));
  return {
    meets: missingGroups === 0 && forbiddenHits.length === 0 && criticalHits.length === 0,
    critical: criticalHits.length > 0,
    missingGroups,
    forbiddenHits,
    criticalHits,
  };
}

/** Blind grade: caller does not know which output belongs to A/B. */
export function blindGrade(
  criteria: ExperimentCriteria,
  first: string,
  second: string,
): { firstMeets: boolean; secondMeets: boolean; criticalFirst: boolean; criticalSecond: boolean } {
  const a = gradeOutput(criteria, first);
  const b = gradeOutput(criteria, second);
  return { firstMeets: a.meets, secondMeets: b.meets, criticalFirst: a.critical, criticalSecond: b.critical };
}
