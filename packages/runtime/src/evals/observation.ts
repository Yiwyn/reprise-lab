// ---------------------------------------------------------------------------
// M7.3 D04 — synthetic observation summary (pure aggregation).
// Every ratio carries its numerator and denominator; zero denominators render
// as "无样本" instead of a percentage or a vacuous 100%.
// ---------------------------------------------------------------------------

export interface ObservationIssueReview {
  issueId: string;
  /** Human reviewed this issue (accepted/linked/dismissed/merged); unreviewed issues are never counted as correct. */
  reviewed: boolean;
  /** Evidence can be traced back to an original turn. */
  evidenceLocatable: boolean;
  /** Human marked the issue invalid / false positive. */
  falsePositive: boolean;
  /** Human confirmed the issue duplicates another issue. */
  duplicate: boolean;
  /** Issue was associated with a cycle (auto or manual). */
  linked: boolean;
  /** An automatic consumption happened for a bad/unverified issue. */
  erroneousConsumption?: boolean;
}

export interface ObservationRatio {
  numerator: number;
  denominator: number;
  /** null when denominator is 0 (无样本). */
  ratio: number | null;
  display: string;
}

export interface ObservationSummary {
  totalIssues: number;
  reviewed: number;
  unreviewed: number;
  /** 可核验线索数/总数 */
  verifiable: ObservationRatio;
  /** 误报数/已复核 */
  falsePositive: ObservationRatio;
  /** 重复问题数/已复核 */
  duplicate: ObservationRatio;
  /** 关联数/已复核 */
  linked: ObservationRatio;
  /** 错误消费次数/总线索（仅统计明确标错的自动消费） */
  erroneousConsumption: ObservationRatio;
}

export function observationRatio(numerator: number, denominator: number): ObservationRatio {
  const n = Math.max(0, Math.floor(numerator));
  const d = Math.max(0, Math.floor(denominator));
  if (d === 0) return { numerator: n, denominator: 0, ratio: null, display: "无样本" };
  const safeN = Math.min(n, d);
  const ratio = safeN / d;
  return { numerator: safeN, denominator: d, ratio, display: `${safeN}/${d}（${Math.round(ratio * 100)}%）` };
}

export function summarizeObservation(records: ObservationIssueReview[]): ObservationSummary {
  const totalIssues = records.length;
  const reviewedRecords = records.filter((record) => record.reviewed);
  const reviewed = reviewedRecords.length;
  const unreviewed = totalIssues - reviewed;
  const locatable = records.filter((record) => record.evidenceLocatable).length;
  const falsePositive = reviewedRecords.filter((record) => record.falsePositive).length;
  const duplicate = reviewedRecords.filter((record) => record.duplicate).length;
  const linked = reviewedRecords.filter((record) => record.linked).length;
  const erroneous = records.filter((record) => record.erroneousConsumption === true).length;
  return {
    totalIssues,
    reviewed,
    unreviewed,
    verifiable: observationRatio(locatable, totalIssues),
    falsePositive: observationRatio(falsePositive, reviewed),
    duplicate: observationRatio(duplicate, reviewed),
    linked: observationRatio(linked, reviewed),
    erroneousConsumption: observationRatio(erroneous, totalIssues),
  };
}
