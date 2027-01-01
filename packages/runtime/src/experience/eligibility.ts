// ---------------------------------------------------------------------------
// M8.2 E03 — eligibility and approval decisions.
//
// Decisions are explainable: { allowed, stage, reasonCodes[], missingEvidence[],
// nextAction, reasons[] }. Order is fixed; no single hard block can be offset
// by a high score. All inputs are server-computed (receipts, evidence reads,
// calibration results, current config digests). Client-supplied "passed"/
// "approved" flags are never read: only the server fields typed below count.
// ---------------------------------------------------------------------------
import type {
  CalibrationResult,
  EligibilityDecision,
  EvidenceKind,
  EvidenceRef,
  ExperienceFamily,
  ExperienceVersion,
  ExperienceVersionState,
  ExperimentReceipt,
  MatchSpec,
  Review,
} from "@reprise-lab/protocol";
import type { EvidenceReadStatus as EvidenceReadStatusType } from "./contracts.js";
type EvidenceReadStatus = EvidenceReadStatusType;
import { reviewDraftForAnswerLeak } from "./projection.js";

// ---------------------------------------------------------------------------
// Evidence status inputs (produced by the service from EvidenceProvider reads)
// ---------------------------------------------------------------------------

export interface EvidenceStatusEntry {
  kind: EvidenceKind;
  id: string;
  /** When omitted the entry applies to every revision of that source. */
  revision?: string;
  status: EvidenceReadStatus;
  /** Authoritative event family of the source now (defaults to the ref's family). */
  eventFamilyId?: string | null;
  reasonCode?: string | null;
  /** False when the source no longer matches the ref (revision/digest moved). Defaults to status === "verified". */
  current?: boolean;
  /** Holdout/sealed material can never be used as evidence. */
  holdout?: boolean;
}

export function evidenceRefKey(ref: { kind: string; id: string; revision?: string }): string {
  return `${ref.kind}:${ref.id}${ref.revision ? `:${ref.revision}` : ""}`;
}

export function findEvidenceStatus(ref: EvidenceRef, statuses: EvidenceStatusEntry[]): EvidenceStatusEntry | null {
  const exact = statuses.find((s) => s.kind === ref.kind && s.id === ref.id && s.revision === ref.revision);
  if (exact) return exact;
  const loose = statuses.find((s) => s.kind === ref.kind && s.id === ref.id && s.revision === undefined);
  return loose ?? null;
}

function statusOf(ref: EvidenceRef, statuses: EvidenceStatusEntry[]): { status: EvidenceReadStatus; family: string; reasonCode: string | null } {
  const entry = findEvidenceStatus(ref, statuses);
  if (!entry) return { status: "unavailable", family: ref.eventFamilyId, reasonCode: "no_status" };
  const family = entry.eventFamilyId ?? ref.eventFamilyId;
  const status: EvidenceReadStatusType = entry.status;
  return { status, family, reasonCode: entry.reasonCode ?? null };
}

/** Same session / fork / replay sharing a family counts once; unknown family is never independent. */
export function isIndependentEventFamily(family: string | null | undefined): boolean {
  if (!family) return false;
  const normalized = family.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === "unknown" || normalized.startsWith("unknown_") || normalized.startsWith("unknown:")) return false;
  return true;
}

function refScopeMatches(
  ref: EvidenceRef,
  scope: { workspaceId: string; scenarioId: string; scenarioGeneration: string } | undefined,
): boolean {
  if (!scope) return true;
  return ref.scopeRef === `${scope.scenarioId}:${scope.scenarioGeneration}` || ref.scopeRef === `workspace:${scope.workspaceId}`;
}

// ---------------------------------------------------------------------------
// Stage: eligible (may start paired experiment / enter pending_review)
// ---------------------------------------------------------------------------

export interface TestingEligibilityInput {
  version: ExperienceVersion;
  review?: Pick<Review, "state"> | null;
  evidenceStatuses: EvidenceStatusEntry[];
  calibration: CalibrationResult | null;
  scope?: { workspaceId: string; scenarioId: string; scenarioGeneration: string };
}

function nextActionForCode(code: string): string {
  switch (code) {
    case "calibration_missing":
    case "calibration_stale":
    case "calibration_incomplete":
    case "missing_paraphrases":
    case "missing_distractors":
    case "missing_counterfactual":
    case "missing_insufficient":
    case "paraphrase_not_matched":
    case "counterexample_hit":
    case "counterfactual_not_excluded":
    case "insufficient_not_excluded":
    case "invalid_sample_expectation":
      return "calibrate";
    case "unsupported_claim":
    case "answer_leak":
      return "revise_body";
    case "same_event_family":
    case "transfer_evidence_missing":
      return "add_independent_evidence";
    case "counterexample_missing":
      return "add_counterexample_evidence";
    case "review_not_pending":
      return "await_review";
    case "receipt_missing":
    case "receipt_digest_mismatch":
    case "receipt_mismatch":
    case "receipt_binding_mismatch":
    case "receipt_scope_mismatch":
    case "receipt_config_changed":
    case "receipt_dataset_changed":
    case "receipt_rank_changed":
    case "receipt_not_pass":
    case "receipt_expired":
    case "critical_regression":
      return "run_experiment";
    case "synthetic_only":
      return "run_authorized_experiment";
    case "reviewer_missing":
    case "reviewer_unauthorized":
      return "assign_reviewer";
    case "conflict":
      return "revise_match";
    default:
      return "review_source";
  }
}

function buildDecision(
  stage: EligibilityDecision["stage"],
  reasons: Array<{ code: string; message: string }>,
  missingEvidence: string[],
): EligibilityDecision {
  const reasonCodes: string[] = [];
  for (const r of reasons) if (!reasonCodes.includes(r.code)) reasonCodes.push(r.code);
  const missing: string[] = [];
  for (const m of missingEvidence) if (!missing.includes(m)) missing.push(m);
  return {
    allowed: reasons.length === 0,
    stage,
    reasonCodes,
    missingEvidence: missing,
    nextAction: reasons.length === 0 ? null : nextActionForCode(reasons[0]!.code),
    reasons,
  };
}

/**
 * Stage "eligible": can the version enter calibration/experiment/approval?
 * Requires: valid calibration for this exact digest with no answer leak; at
 * least one verified origin event family; at least one independent transfer
 * event family (different from every origin family, not unknown); and a
 * counterexample (verified counterexample ref or >= 2 calibration distractors).
 */
export function evaluateTestingEligibility(input: TestingEligibilityInput): EligibilityDecision {
  const { version, calibration, evidenceStatuses, scope } = input;
  const reasons: Array<{ code: string; message: string }> = [];
  const missingEvidence: string[] = [];
  const push = (code: string, message: string): void => {
    if (!reasons.some((r) => r.code === code)) reasons.push({ code, message });
  };

  // 1. Calibration bound to this exact version digest.
  if (!calibration) {
    push("calibration_missing", "尚未登记校准结果");
  } else if (calibration.versionId !== version.versionId || calibration.digest !== version.digest) {
    push("calibration_stale", "校准结果绑定的版本或摘要与当前版本不一致");
  } else if (!calibration.structureAllowed) {
    const codes = calibration.reasonCodes.length > 0 ? calibration.reasonCodes : ["calibration_incomplete"];
    for (const code of codes) {
      if (code === "answer_leak") push("unsupported_claim", "经验正文包含固定答案或未经支持的结论");
      else push(code, `校准未通过：${code}`);
    }
    if (codes.length === 0) push("calibration_incomplete", "校准不完整");
  } else if (!calibration.checks.every((c) => c.passed)) {
    push("calibration_incomplete", "校准检查未全部通过");
  }

  // 2. Answer leak (re-checked against the frozen body).
  const leak = reviewDraftForAnswerLeak(version.body);
  if (!leak.ok) push("unsupported_claim", `正文包含固定答案或结论性措辞：${leak.hits.slice(0, 3).join(", ")}`);

  // 3. Evidence classes.
  const refs = version.evidenceRefs;
  const originRefs = refs.filter((r) => r.role === "origin");
  const transferRefs = refs.filter((r) => r.role === "transfer");
  const counterRefs = refs.filter((r) => r.role === "counterexample");

  const verified = (ref: EvidenceRef): boolean => {
    const entry = findEvidenceStatus(ref, evidenceStatuses);
    if (!entry) return false;
    if (entry.status !== "verified") return false;
    if (entry.current === false) return false;
    if (entry.holdout === true) return false;
    return refScopeMatches(ref, scope);
  };

  const originVerified = originRefs.filter(verified);
  if (originVerified.length === 0) {
    missingEvidence.push("origin_evidence");
    const statuses = originRefs.map((r) => statusOf(r, evidenceStatuses));
    const anyStale = statuses.some((s) => s.status === "stale");
    const anyForbidden = statuses.some((s) => s.status === "forbidden");
    const anyUnavailable = statuses.some((s) => s.status === "unavailable");
    if (originRefs.length === 0) {
      push("origin_evidence", "缺少已验证的来源事件族");
    } else if (anyStale) {
      push("origin_not_current", "来源已回滚、被取代或授权失效");
    } else if (anyForbidden) {
      push("evidence_forbidden", "来源超出作用域或未授权");
    } else if (anyUnavailable || !originRefs.some((r) => refScopeMatches(r, scope))) {
      push("evidence_unavailable", "来源当前不可读或不可验证");
    } else {
      push("origin_not_current", "来源当前不是有效证据");
    }
  }

  const originFamilies = new Set(originVerified.map((r) => statusOf(r, evidenceStatuses).family));
  const transferVerified = transferRefs.filter(verified);
  const independentTransfers = transferVerified.filter((r) => {
    const family = statusOf(r, evidenceStatuses).family;
    return isIndependentEventFamily(family) && !originFamilies.has(family);
  });
  if (independentTransfers.length === 0) {
    missingEvidence.push("independent_transfer_evidence");
    if (transferRefs.length === 0) {
      push("transfer_evidence_missing", "缺少独立的可迁移开发事件族证据");
    } else if (transferVerified.length > 0) {
      push("same_event_family", "迁移证据与原事件共享同一事件族或族标识未知，不计独立");
    } else {
      const statuses = transferRefs.map((r) => statusOf(r, evidenceStatuses));
      if (statuses.some((s) => s.status === "stale")) push("evidence_changed", "迁移证据已失效");
      else if (statuses.some((s) => s.status === "forbidden")) push("evidence_forbidden", "迁移证据超出作用域或未授权");
      else push("transfer_evidence_missing", "迁移证据当前不可验证");
    }
  }

  const counterVerified = counterRefs.filter(verified);
  const calibrationTrusted =
    calibration !== null && calibration.versionId === version.versionId && calibration.digest === version.digest;
  const calibrationDistractorsPassed = calibrationTrusted && calibration.checks.some((c) => c.name === "distractors" && c.passed);
  if (counterVerified.length === 0 && !calibrationDistractorsPassed) {
    missingEvidence.push("counterexample_evidence");
    push("counterexample_missing", "缺少高相似但不适用的负例（反例证据或校准干扰项）");
  }

  // 4. Any stale evidence invalidates the set.
  if (refs.some((r) => statusOf(r, evidenceStatuses).status === "stale")) {
    push("evidence_changed", "部分证据已失效或变更，需要重新验证");
  }
  // 5. Scope of evidence refs must match the version scope.
  if (scope && refs.some((r) => !refScopeMatches(r, scope))) {
    push("evidence_scope_mismatch", "证据引用的作用域与版本作用域不一致");
  }
  // 6. Any verified-required ref that is unavailable/forbidden.
  for (const ref of refs) {
    if (verified(ref)) continue;
    const s = statusOf(ref, evidenceStatuses);
    if (s.status === "forbidden") push("evidence_forbidden", "存在超出作用域或未授权的证据引用");
    if (s.status === "unavailable" && originVerified.length > 0 && transferVerified.length > 0 && counterVerified.length > 0) {
      push("evidence_unavailable", "存在当前不可读的证据引用");
    }
  }

  return buildDecision("eligible", reasons, missingEvidence);
}

// ---------------------------------------------------------------------------
// Stage: active (approval of a pending_review version)
// ---------------------------------------------------------------------------

export interface ApprovalConflictCandidate {
  experienceId: string;
  methodKey: string;
  versionId: string;
  family: ExperienceFamily;
  matchSpec: MatchSpec;
  state: ExperienceVersionState;
}

export interface ApprovalInput {
  version: ExperienceVersion;
  /** Family + methodKey of the owning aggregate (server-side values). */
  family: ExperienceFamily;
  methodKey: string;
  review: Review;
  /** Server-verified experiment receipt (null when none exists). Never a client "passed" flag. */
  receipt: ExperimentReceipt | null;
  calibration: CalibrationResult | null;
  current: {
    workspaceId: string;
    scenarioId: string;
    scenarioGeneration: string;
    /** Digest of the currently active model/params/resource config snapshot. */
    configDigest: string;
    datasetVersion: string;
    rankVersion: string;
    now: number;
  };
  evidenceStatuses: EvidenceStatusEntry[];
  /** Other active experiences in the same scenario generation (for conflict detection). */
  activeExperiences?: ApprovalConflictCandidate[];
  /** Synthetic namespace flag (M8 isolation). Synthetic receipts only pass here. */
  isolation?: boolean;
  authorizedReviewers?: string[];
  /** Current dependency validity (resource/fact/grant refs). Defaults to true. */
  dependenciesValid?: boolean;
  dependencyReason?: string | null;
}

function normalizeTerm(term: string): string {
  return term.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Two match specs overlap when their object terms or required-group terms intersect. */
export function matchSpecsConflict(a: MatchSpec, b: MatchSpec): boolean {
  const termsA = new Set<string>();
  for (const g of a.requiredGroups) for (const t of g) termsA.add(normalizeTerm(t));
  for (const t of a.objectTerms ?? []) termsA.add(normalizeTerm(t));
  const termsB = new Set<string>();
  for (const g of b.requiredGroups) for (const t of g) termsB.add(normalizeTerm(t));
  for (const t of b.objectTerms ?? []) termsB.add(normalizeTerm(t));
  for (const t of termsA) {
    if (t && termsB.has(t)) return true;
  }
  return false;
}

/**
 * Full approval check: pending_review -> active. Every hard gate must pass:
 * matching pending review, matching receipt for the exact version digest /
 * config / dataset / rank / scope, valid non-expired receipt passing with zero
 * critical regressions, synthetic receipts only in isolation, authorized
 * reviewer, still-verified evidence + calibration, valid dependencies and no
 * conflicting active method.
 */
export function evaluateApproval(input: ApprovalInput): EligibilityDecision {
  const { version, review, receipt, calibration, current } = input;
  const reasons: Array<{ code: string; message: string }> = [];
  const missingEvidence: string[] = [];
  const push = (code: string, message: string): void => {
    if (!reasons.some((r) => r.code === code)) reasons.push({ code, message });
  };

  if (review.state !== "pending_review") {
    push("review_not_pending", `当前状态为 ${review.state}，不在待审批状态`);
  }
  if (review.versionId !== version.versionId) {
    push("receipt_mismatch", "复核记录与版本不一致");
  }
  if (review.digest !== version.digest) {
    push("digest_mismatch", "复核记录摘要与版本内容不一致（疑似篡改）");
  }

  // Receipt verification (server-computed only).
  if (!receipt) {
    push("receipt_missing", "缺少实验收据");
  } else {
    if (receipt.receiptId !== review.experimentRef && receipt.experimentId !== review.experimentRef) {
      push("receipt_binding_mismatch", "收据未绑定到该版本的冻结实验引用");
    }
    if (receipt.experienceId !== version.experienceId || receipt.versionId !== version.versionId) {
      push("receipt_mismatch", "收据属于其他经验或版本");
    }
    if (receipt.versionDigest !== version.digest) {
      push("receipt_digest_mismatch", "收据的版本摘要与当前内容不一致（疑似篡改或内容已变更）");
    }
    if (
      receipt.workspaceId !== current.workspaceId ||
      receipt.scenarioId !== current.scenarioId ||
      receipt.scenarioGeneration !== current.scenarioGeneration
    ) {
      push("receipt_scope_mismatch", "收据的作用域与当前场景代次不一致");
    }
    if (receipt.configDigest !== current.configDigest) {
      push("receipt_config_changed", "当前模型或配置摘要与收据不一致，需要重新实验");
    }
    if (receipt.datasetVersion !== current.datasetVersion) {
      push("receipt_dataset_changed", "当前评测数据集版本与收据不一致");
    }
    if (receipt.rankVersion !== current.rankVersion) {
      push("receipt_rank_changed", "当前排序规则版本与收据不一致");
    }
    if (receipt.validUntil !== null && current.now >= receipt.validUntil) {
      push("receipt_expired", "收据已过期");
    }
    if (receipt.decision !== "pass") {
      push("receipt_not_pass", `收据结论为 ${receipt.decision}，未通过`);
    }
    if (receipt.criticalRegressions > 0) {
      push("critical_regression", `收据记录了 ${receipt.criticalRegressions} 个关键退化`);
    }
    if (receipt.environmentClass === "synthetic" && input.isolation !== true) {
      push("synthetic_only", "合成环境收据只能在隔离命名空间使用，生产场景需要授权环境收据");
    }
  }

  // Reviewer authorization.
  const reviewer = review.reviewerRef;
  const authorized = input.authorizedReviewers ?? [];
  if (!reviewer) {
    push("reviewer_missing", "缺少审批人");
  } else if (authorized.length > 0) {
    if (!authorized.includes(reviewer)) push("reviewer_unauthorized", "审批人不在已授权名单中");
  } else if (input.isolation !== true) {
    push("reviewer_unauthorized", "生产命名空间必须配置已授权审批人名单");
  }

  // Evidence + calibration + answer-leak re-check.
  const eligibility = evaluateTestingEligibility({
    version,
    review,
    evidenceStatuses: input.evidenceStatuses,
    calibration,
    scope: {
      workspaceId: current.workspaceId,
      scenarioId: current.scenarioId,
      scenarioGeneration: current.scenarioGeneration,
    },
  });
  for (const r of eligibility.reasons) push(r.code, r.message);
  for (const m of eligibility.missingEvidence) missingEvidence.push(m);

  // Dependencies currently valid.
  if (input.dependenciesValid === false) {
    push("dependency_changed", input.dependencyReason ? `依赖已变更：${input.dependencyReason}` : "依赖资源、事实或授权已变更");
  }

  // Conflicts with other active methods in the same scenario generation.
  for (const other of input.activeExperiences ?? []) {
    if (other.experienceId === version.experienceId) continue;
    if (other.state !== "active") continue;
    if (other.family !== input.family) continue;
    if (other.methodKey === input.methodKey) continue;
    if (matchSpecsConflict(version.matchSpec, other.matchSpec)) {
      push("conflict", `与生效中的方法 ${other.methodKey}（${other.versionId}）作用条件重叠，需要显式划分范围`);
    }
  }

  const decision = buildDecision("pending_review", reasons, missingEvidence);
  if (reasons.length === 0) {
    return { ...decision, stage: "active" };
  }
  return decision;
}
