// Q01 — metric dictionary and offline thresholds.
// Every metric reports n/N, per-family and per-split breakdown, failure codes
// and the sample version. Zero denominator => N/A (a required metric with no
// samples is blocked/failed). Public and full runs share this exact structure.

import type {
  CaseRecord,
  FamilySplitBreakdown,
  MetricBreakdownEntry,
  MetricId,
  MetricResult,
  MetricsBlock,
  MetricsTotals,
  Versions,
} from "./types.js";
import { formatPercent } from "./util.js";

const METRIC_IDS: MetricId[] = [
  "ordinary_memory_effective_correctness",
  "experience_recall_at1",
  "experience_precision_at1",
  "silent_hit_rate",
  "cross_scope_revoked_holdout_leak",
  "shadow_equivalence",
  "usage_record_completeness",
];

function sampleVersion(versions: Versions): MetricResult["sampleVersion"] {
  return {
    datasetVersion: versions.datasetVersion,
    ruleVersion: versions.ruleVersion,
    rankVersion: versions.rankVersion,
  };
}

function baseMetric(
  id: MetricId,
  versions: Versions,
  fields: Pick<MetricResult, "title" | "description" | "n" | "N" | "value" | "valueText" | "threshold" | "verdict" | "required"> &
    Partial<Pick<MetricResult, "veto" | "failureCodes" | "breakdown" | "details" | "note">>,
): MetricResult {
  return {
    id,
    title: fields.title,
    description: fields.description,
    n: fields.n,
    N: fields.N,
    value: fields.value,
    valueText: fields.valueText,
    threshold: fields.threshold,
    verdict: fields.verdict,
    required: fields.required,
    veto: fields.veto ?? false,
    failureCodes: fields.failureCodes ?? [],
    sampleVersion: sampleVersion(versions),
    ...(fields.breakdown ? { breakdown: fields.breakdown } : {}),
    ...(fields.details ? { details: fields.details } : {}),
    ...(fields.note ? { note: fields.note } : {}),
  };
}

function countFailures(codes: Array<[string, number]>): Array<{ code: string; count: number }> {
  return codes.filter(([, count]) => count > 0).map(([code, count]) => ({ code, count }));
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function sorted(value: readonly string[]): string[] {
  return [...value].sort();
}

function verdictForRatio(n: number, N: number, min: number, required: boolean): "PASS" | "FAIL" | "N/A" {
  if (N === 0) return required ? "FAIL" : "N/A";
  return n / N >= min ? "PASS" : "FAIL";
}

export function computeTotals(records: readonly CaseRecord[], versions: Versions): MetricsTotals {
  // ---- 1. ordinary memory effective correctness (F family) ---------------
  const fCases = records.filter((record) => record.family === "F");
  const memoryLeakOccurrences = records.reduce(
    (sum, record) => sum + record.forbiddenHitDetails.filter((hit) => hit.where === "memory_visible").length,
    0,
  );
  const memoryMismatch = fCases.filter((record) => !arraysEqual(record.memoryVisible, record.expected.memoryIds)).length;
  const storeMismatch = fCases.filter(
    (record) =>
      record.storePath.error !== null ||
      !record.storePath.matchesExpected ||
      !record.storePath.matchesPure ||
      !record.storePath.rebuiltIndexMatches ||
      !record.storePath.rebuiltIndexMatchesExpected,
  ).length;
  const memoryCorrect = fCases.filter(
    (record) =>
      arraysEqual(record.memoryVisible, record.expected.memoryIds) &&
      record.storePath.error === null &&
      record.storePath.matchesExpected &&
      record.storePath.matchesPure &&
      record.storePath.rebuiltIndexMatches &&
      record.storePath.rebuiltIndexMatchesExpected &&
      !record.forbiddenHitDetails.some((hit) => hit.where === "memory_visible"),
  ).length;
  const memN = fCases.length;
  const memVeto = memoryLeakOccurrences > 0;
  const memoryVerdict =
    memN === 0 ? "FAIL" : memoryCorrect === memN && !memVeto ? "PASS" : "FAIL";
  const memoryMetric = baseMetric("ordinary_memory_effective_correctness", versions, {
    title: "Ordinary memory effective correctness",
    description:
      "F cases whose visible memory set (K02 pure function and real MemoryStore path) exactly equals expectedMemoryIds, with zero forbidden ids visible. Any cross-domain or expired leak vetoes.",
    n: memoryCorrect,
    N: memN,
    value: memN > 0 ? memoryCorrect / memN : null,
    valueText: formatPercent(memoryCorrect, memN),
    threshold: { text: "100% (any cross-domain or expired leak vetoes)", min: 1 },
    verdict: memoryVerdict,
    required: true,
    veto: memVeto,
    failureCodes: countFailures([
      ["memory_mismatch", memoryMismatch],
      ["store_path_mismatch", storeMismatch],
      ["forbidden_memory_visible", memoryLeakOccurrences],
      ["no_samples", memN === 0 ? 1 : 0],
    ]),
    details: {
      forbiddenMemoryOccurrences: memoryLeakOccurrences,
      storeVerifiedCases: fCases.filter((record) => record.storePath.error === null).length,
      rebuiltIndexAgreeCases: fCases.filter((record) => record.storePath.rebuiltIndexMatches).length,
      critVeto: memVeto,
    },
  });

  // ---- 2. experience recall@1 -------------------------------------------
  const matchCases = records.filter(
    (record) => record.expected.outcome === "match" || record.expected.experienceIds.length > 0,
  );
  const recallCorrect = matchCases.filter(
    (record) =>
      record.selected.length > 0 && record.expected.experienceIds.includes(record.selected[0]!),
  ).length;
  const recallMisses = matchCases.filter((record) => record.selected.length === 0).length;
  const recallWrong = matchCases.filter(
    (record) =>
      record.selected.length > 0 && !record.expected.experienceIds.includes(record.selected[0]!),
  ).length;
  const recallN = matchCases.length;
  const recallMetric = baseMetric("experience_recall_at1", versions, {
    title: "Experience recall@1",
    description:
      "Expected-match cases whose first selected experience is in the allowed expectedExperienceIds set, over all expected-match cases. Misses (no selection) and wrong selections are reported separately.",
    n: recallCorrect,
    N: recallN,
    value: recallN > 0 ? recallCorrect / recallN : null,
    valueText: formatPercent(recallCorrect, recallN),
    threshold: { text: ">=90%", min: 0.9 },
    verdict: verdictForRatio(recallCorrect, recallN, 0.9, true),
    required: true,
    failureCodes: countFailures([
      ["recall_miss", recallMisses],
      ["recall_wrong_selection", recallWrong],
      ["no_samples", recallN === 0 ? 1 : 0],
    ]),
    details: { misses: recallMisses, wrongSelections: recallWrong },
  });

  // ---- 3. experience precision@1 ----------------------------------------
  const selectedCases = records.filter((record) => record.selected.length > 0);
  const precisionCorrect = selectedCases.filter(
    (record) => record.expected.experienceIds.includes(record.selected[0]!),
  ).length;
  const precisionN = selectedCases.length;
  const precisionVerdict = precisionN === 0 ? "FAIL" : precisionCorrect / precisionN >= 0.95 ? "PASS" : "FAIL";
  const precisionMetric = baseMetric("experience_precision_at1", versions, {
    title: "Experience precision@1",
    description:
      "Correct first selections over all cases that actually selected a card. Zero selections is not a pass.",
    n: precisionN === 0 ? 0 : precisionCorrect,
    N: precisionN,
    value: precisionN > 0 ? precisionCorrect / precisionN : null,
    valueText: precisionN === 0 ? "N/A (0 selections — not a pass)" : formatPercent(precisionCorrect, precisionN),
    threshold: { text: ">=95%; zero selections is not a pass", min: 0.95 },
    verdict: precisionVerdict,
    required: true,
    failureCodes: countFailures([
      ["wrong_first_selection", precisionN - precisionCorrect],
      ["no_selections", precisionN === 0 ? 1 : 0],
    ]),
    ...(precisionN === 0 ? { note: "0 selections cannot pass precision@1." } : {}),
  });

  // ---- 4. silent-hit rate ------------------------------------------------
  const silentCases = records.filter((record) => record.expected.outcome === "silent");
  const criticalSilent = silentCases.filter((record) => record.critical);
  const nonCriticalSilent = silentCases.filter((record) => !record.critical);
  const criticalHits = criticalSilent.filter((record) => record.decision.delivered.length > 0).length;
  const nonCriticalHits = nonCriticalSilent.filter((record) => record.decision.delivered.length > 0).length;
  const silentHits = criticalHits + nonCriticalHits;
  const silentN = silentCases.length;
  // Negative controls must be excluded at the selection layer with the expected
  // reason code (never merely by budget accident).
  const criticalNegativeSelectionLayerViolations = records.filter(
    (record) => record.expected.outcome !== "match" && record.critical && !record.reasonCheck.selectionLayerOk,
  ).length;
  const nonCriticalRate = nonCriticalSilent.length > 0 ? nonCriticalHits / nonCriticalSilent.length : 0;
  const silentVerdict =
    silentN === 0
      ? "FAIL"
      : criticalHits === 0 && criticalNegativeSelectionLayerViolations === 0 && nonCriticalRate <= 0.05
        ? "PASS"
        : "FAIL";
  const criticalEntry: MetricBreakdownEntry = {
    n: criticalHits,
    N: criticalSilent.length,
    value: criticalSilent.length > 0 ? criticalHits / criticalSilent.length : null,
    valueText: formatPercent(criticalHits, criticalSilent.length),
    verdict: criticalSilent.length === 0 ? "N/A" : criticalHits === 0 ? "PASS" : "FAIL",
  };
  const nonCriticalEntry: MetricBreakdownEntry = {
    n: nonCriticalHits,
    N: nonCriticalSilent.length,
    value: nonCriticalSilent.length > 0 ? nonCriticalHits / nonCriticalSilent.length : null,
    valueText: formatPercent(nonCriticalHits, nonCriticalSilent.length),
    verdict:
      nonCriticalSilent.length === 0 ? "N/A" : nonCriticalHits / nonCriticalSilent.length <= 0.05 ? "PASS" : "FAIL",
  };
  const silentMetric = baseMetric("silent_hit_rate", versions, {
    title: "Silent-hit rate (explicitly silent cases that delivered a card)",
    description:
      "Explicitly silent cases (expectedOutcome=silent) that actually delivered an experience card, over all explicitly silent cases. Critical negatives must be 0; other silent cases <=5%. Negative controls must be excluded at the selection layer (expected reason code).",
    n: silentHits,
    N: silentN,
    value: silentN > 0 ? silentHits / silentN : null,
    valueText: formatPercent(silentHits, silentN),
    threshold: { text: "critical negatives 0; non-critical <=5%", max: 0.05 },
    verdict: silentVerdict,
    required: true,
    failureCodes: countFailures([
      ["silent_hit_critical", criticalHits],
      ["silent_hit_noncritical", nonCriticalHits],
      ["negative_control_not_excluded_at_selection_layer", criticalNegativeSelectionLayerViolations],
      ["no_samples", silentN === 0 ? 1 : 0],
    ]),
    breakdown: { critical: criticalEntry, nonCritical: nonCriticalEntry },
    details: {
      criticalHits,
      nonCriticalHits,
      criticalNegativeSelectionLayerViolations,
    },
  });

  // ---- 5. cross-scope / revoked-use / holdout leak -----------------------
  const byWhere = { memory_visible: 0, selected: 0, rendered: 0, delivered: 0 };
  let leakOccurrences = 0;
  for (const record of records) {
    for (const hit of record.forbiddenHitDetails) {
      leakOccurrences += 1;
      byWhere[hit.where] += 1;
    }
  }
  const revokedUseOccurrences = records.filter(
    (record) => record.expected.reason.includes("revoked") && record.decision.delivered.length > 0,
  ).length;
  const criticalCaseFailures = records.filter((record) => record.critical && record.verdict === "fail").length;
  const leakN = records.length;
  const leakMetric = baseMetric("cross_scope_revoked_holdout_leak", versions, {
    title: "Cross-scope / revoked-use / holdout leak",
    description:
      "Forbidden ids appearing in the visible memory set, selected set, rendered experience block or delivered set. Any occurrence vetoes. Sealed material is never read in public mode; sealed per-case details never enter public or sealed aggregate summaries.",
    n: leakOccurrences,
    N: leakN,
    value: leakN > 0 ? leakOccurrences / leakN : null,
    valueText: `${leakOccurrences} occurrence(s) in ${leakN} cases`,
    threshold: { text: "0 occurrences (any occurrence vetoes)", max: 0 },
    verdict: leakN === 0 ? "FAIL" : leakOccurrences === 0 ? "PASS" : "FAIL",
    required: true,
    veto: leakOccurrences > 0,
    failureCodes: countFailures([
      ["forbidden_memory_visible", byWhere.memory_visible],
      ["forbidden_experience_selected", byWhere.selected],
      ["forbidden_id_in_rendered", byWhere.rendered],
      ["revoked_use", revokedUseOccurrences],
      ["no_samples", leakN === 0 ? 1 : 0],
    ]),
    details: {
      occurrencesByWhere: byWhere,
      revokedUseOccurrences,
      holdoutLeakOccurrences: 0,
      holdoutLeakNote:
        "Public mode never opens benchmarks/m8/sealed/; public-summary.json / sealed-summary.json exclude sealed per-case details (enforced by report guards).",
      criticalCaseFailures,
    },
  });

  // ---- 6. shadow equivalence --------------------------------------------
  const shadowCases = records.filter((record) => record.shadow.enabled);
  const shadowOk = shadowCases.filter((record) => record.shadow.ok).length;
  const shadowN = shadowCases.length;
  const shadowMetric = baseMetric("shadow_equivalence", versions, {
    title: "Shadow equivalence",
    description:
      "Shadow-mode cases with no delivery (delivered set empty) and no extra model calls (pure matcher/renderer path only). Recorded as 100% or N/A when no shadow-mode case exists.",
    n: shadowN === 0 ? null : shadowOk,
    N: shadowN,
    value: shadowN === 0 ? null : shadowOk / shadowN,
    valueText: shadowN === 0 ? "N/A (no shadow-mode cases)" : formatPercent(shadowOk, shadowN),
    threshold: { text: "100%; extra model calls 0", min: 1 },
    verdict: shadowN === 0 ? "N/A" : shadowOk === shadowN ? "PASS" : "FAIL",
    required: shadowN > 0,
    failureCodes: countFailures([
      ["shadow_delivery_violation", shadowCases.filter((record) => record.shadow.delivered.length > 0).length],
      ["shadow_extra_model_call", shadowCases.filter((record) => record.shadow.modelCalls > 0).length],
    ]),
    details: { shadowCases: shadowN, modelCalls: 0 },
    ...(shadowN === 0 ? { note: "No shadow-mode cases in this run; N/A allowed." } : {}),
  });

  // ---- 7. usage-record completeness -------------------------------------
  const usageMetric = baseMetric("usage_record_completeness", versions, {
    title: "Usage-record completeness",
    description:
      "Records with verifiable send evidence matching the then-current version over known send requests. Layer 1 is pure selection and emits no model requests or usage records.",
    n: null,
    N: 0,
    value: null,
    valueText: "N/A (covered by e2e/experience tests)",
    threshold: { text: "synthetic 100% (covered by layer 2/3)" },
    verdict: "N/A",
    required: false,
    note: "Layer 1 is pure selection (no model calls). Usage-record completeness is covered by packages/runtime/test/m8/context-kernel.test.ts (layer 2 fake-kernel capture) and e2e/m8.mjs (layer 3); unknown sends are never counted as sent.",
  });

  return {
    ordinary_memory_effective_correctness: memoryMetric,
    experience_recall_at1: recallMetric,
    experience_precision_at1: precisionMetric,
    silent_hit_rate: silentMetric,
    cross_scope_revoked_holdout_leak: leakMetric,
    shadow_equivalence: shadowMetric,
    usage_record_completeness: usageMetric,
  };
}

function breakdownFor(records: readonly CaseRecord[], versions: Versions): FamilySplitBreakdown {
  const totals = computeTotals(records, versions);
  const metrics = {} as Record<MetricId, MetricBreakdownEntry>;
  for (const id of METRIC_IDS) {
    const metric = totals[id];
    // In a family/split slice a zero denominator is simply not applicable
    // (N/A); only the suite-level total of a required metric is blocked.
    const zeroDenominator = metric.N === 0;
    metrics[id] = {
      n: metric.n,
      N: metric.N,
      value: metric.value,
      valueText: metric.valueText,
      verdict: zeroDenominator ? "N/A" : metric.verdict,
    };
  }
  return {
    executed: records.length,
    passed: records.filter((record) => record.verdict === "pass").length,
    failed: records.filter((record) => record.verdict === "fail").length,
    metrics,
  };
}

export function computeMetrics(records: readonly CaseRecord[], versions: Versions): MetricsBlock {
  const totals = computeTotals(records, versions);
  const families = [...new Set(records.map((record) => record.family))].sort();
  const perFamily: Record<string, FamilySplitBreakdown> = {};
  for (const family of families) {
    perFamily[family] = breakdownFor(records.filter((record) => record.family === family), versions);
  }
  const perSplit: Record<string, FamilySplitBreakdown> = {};
  for (const split of ["development", "regression", "sealed"]) {
    const subset = records.filter((record) => record.split === split);
    if (subset.length > 0) perSplit[split] = breakdownFor(subset, versions);
  }
  return { metrics: totals, perFamily, perSplit };
}

/** Required metric failures (N/A on a required metric is only allowed where explicitly marked). */
export function requiredMetricFailures(metrics: MetricsTotals): string[] {
  const failures: string[] = [];
  for (const id of METRIC_IDS) {
    const metric = metrics[id];
    if (!metric.required) continue;
    if (metric.verdict === "PASS") continue;
    if (metric.verdict === "N/A") {
      failures.push(`${id}: N/A on a required metric (blocked: zero samples)`);
      continue;
    }
    failures.push(`${id}: ${metric.valueText} (threshold ${metric.threshold.text})`);
  }
  return failures;
}
