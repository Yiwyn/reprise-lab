/**
 * Pure M8.4 product-layer helpers: error mapping, status labels, action gating,
 * impact-confirmation rules, policy expansion summary and chat use-status gating.
 * No React / DOM here so vitest (node) can cover them directly.
 */
import type {
  CalibrationLabel,
  CalibrationResult,
  ExperienceAction,
  ExperienceBlockedReason,
  ExperienceBody,
  ExperienceChannel,
  ExperienceDetailView,
  ExperienceExcludedIntent,
  EvidenceKind,
  EvidenceRole,
  ExperienceFamily,
  ExperienceMode,
  ExperiencePolicyView,
  ExperienceSummary,
  ExperienceTaskKind,
  ExperienceUseView,
  ExperienceVersionState,
  ExperienceVote,
  ExperimentReceipt,
  ExperimentStatus,
  MatchSpec,
  MemoryAdminDetail,
  MemoryBlockReason,
  MemoryEffectiveState,
  MemoryImpactPreview,
  MemoryKind,
  MemoryScopeKind,
  MemorySource,
  MemoryStoredState,
  PurgeResult,
} from "@reprise-lab/protocol";
import { apiErrorInfo, type ApiErrorInfo } from "../../api";
import { zh } from "../../i18n/zh";

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export function newRequestId(prefix: string): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `ui-${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    // fall through
  }
  return `ui-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatTimestamp(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return "—";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

/** Format UTC ms into a value usable by `<input type="datetime-local">` (local time). */
export function toDateTimeLocalValue(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Parse `<input type="datetime-local">` value (local time) into UTC ms, or null when empty/invalid. */
export function parseDateTimeLocalValue(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function splitTags(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

export function splitLines(raw: string): string[] {
  return raw
    .split(/\n/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/** Split by comma (ASCII/CJK) or newline; used for term arrays. */
export function splitList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

export function toggleInList<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

const NEXT_ACTION_HINTS: Record<string, string> = {
  review_source: zh.m8NextReviewSource,
  recalibrate: zh.m8NextRecalibrate,
  calibrate: zh.m8NextCalibrate,
  start_experiment: zh.m8NextStartExperiment,
  run_experiment: zh.m8NextStartExperiment,
  review_feedback: zh.m8NextReviewFeedback,
  enable_policy: zh.m8NextEnablePolicy,
  update_policy: zh.m8NextUpdatePolicy,
  renew: zh.m8NextRenew,
  retry: zh.m8NextRetry,
  purge: zh.m8NextPurge,
};

export function nextActionHint(nextAction: string | null): string | null {
  if (!nextAction) return null;
  if (nextAction === "none") return null;
  return NEXT_ACTION_HINTS[nextAction] ?? null;
}

export interface ErrorDisplay extends ApiErrorInfo {
  /** Specific, human-readable headline for well-known reason codes; null when only the server message applies. */
  headline: string | null;
  /** What the UI/user should do next. */
  hint: string | null;
  /** The user should refresh/re-preview instead of blindly retrying the same command. */
  needsRefresh: boolean;
}

/** Map any error (ApiError or otherwise) to product copy + handling flags. */
export function describeError(err: unknown): ErrorDisplay {
  const info = apiErrorInfo(err);
  let headline: string | null = null;
  let hint: string | null = null;
  let needsRefresh = false;
  const reason = info.reasonCode;
  if (reason === "dependency_changed" && info.nextAction === "review_source") {
    headline = zh.m8ErrDependencyReviewSource;
    hint = zh.m8ErrDependencyReviewSourceHint;
    needsRefresh = true;
  } else if (reason === "dependency_changed") {
    headline = zh.m8ErrDependencyChanged;
    hint = nextActionHint(info.nextAction);
    needsRefresh = true;
  } else if (reason === "preview_expired" || reason === "preview_invalid") {
    headline = zh.m8ErrPreviewExpired;
    hint = zh.m8ErrPreviewExpiredHint;
    needsRefresh = true;
  } else if (reason === "revision_conflict") {
    headline = zh.m8ErrRevisionConflict;
    hint = zh.m8ErrRevisionConflictHint;
    needsRefresh = true;
  } else if (reason === "expired") {
    headline = zh.m8ErrExpired;
    hint = zh.m8ErrExpiredHint;
  } else if (reason === "confirmation_required") {
    headline = zh.m8ErrConfirmationRequired;
    hint = zh.m8ErrConfirmationRequiredHint;
  } else if (reason === "origin_not_current") {
    headline = zh.m8ErrOriginNotCurrent;
    hint = zh.m8ErrOriginNotCurrentHint;
  } else if (reason === "evidence_stale") {
    headline = zh.m8ErrEvidenceStale;
    hint = zh.m8ErrEvidenceStaleHint;
  } else if (reason === "evidence_unavailable") {
    headline = zh.m8ErrEvidenceUnavailable;
    hint = zh.m8ErrEvidenceUnavailableHint;
  } else if (reason === "evidence_forbidden") {
    headline = zh.m8ErrEvidenceForbidden;
    hint = zh.m8ErrEvidenceForbiddenHint;
  } else if (reason === "not_convertible") {
    headline = zh.m8ErrNotConvertible;
    hint = zh.m8ErrNotConvertibleHint;
  } else if (info.code === "FORBIDDEN" || info.status === 403) {
    headline = zh.m8ErrForbidden;
    hint = zh.m8ErrForbiddenHint;
  } else if (info.code === "NOT_FOUND" || info.code === "SESSION_NOT_FOUND" || info.status === 404) {
    headline = zh.m8ErrNotFound;
    hint = zh.m8ErrNotFoundHint;
  } else if (info.code === "UNAVAILABLE" || info.status === 503) {
    headline = zh.m8ErrUnavailable;
    hint = zh.m8ErrUnavailableHint;
  } else if (info.code === "INVALID_STATE" || info.code === "BUSY") {
    headline = info.code === "BUSY" ? zh.m8ErrBusy : zh.m8ErrInvalidState;
  } else if (info.code === "NETWORK") {
    headline = zh.m8ErrNetwork;
    hint = zh.m8ErrNetworkHint;
  } else if (info.code === "TIMEOUT") {
    headline = zh.m8ErrTimeout;
    hint = zh.m8ErrTimeoutHint;
  } else if (info.code === "ABORTED") {
    headline = zh.m8RequestCancelled;
  }
  return { ...info, headline, hint, needsRefresh };
}

/** Single-line rendering: specific headline + server message + hint. */
export function errorText(err: unknown): string {
  const d = describeError(err);
  const parts: string[] = [];
  if (d.headline) parts.push(d.headline);
  if (d.message && d.message !== d.headline) parts.push(d.message);
  let text = parts.join("：");
  if (d.hint) text = text ? `${text}。${d.hint}` : d.hint;
  return text || zh.m8ErrInvalidState;
}

// ---------------------------------------------------------------------------
// Ordinary memory
// ---------------------------------------------------------------------------

export function memoryEffectiveStateLabel(state: MemoryEffectiveState): string {
  switch (state) {
    case "active":
      return zh.m8MemEffectiveActive;
    case "paused":
      return zh.m8MemEffectivePaused;
    case "disputed":
      return zh.m8MemEffectiveDisputed;
    case "superseded":
      return zh.m8MemEffectiveSuperseded;
    case "expired":
      return zh.m8MemEffectiveExpired;
    case "invalid":
      return zh.m8MemEffectiveInvalid;
  }
}

export function memoryStoredStateLabel(state: MemoryStoredState): string {
  switch (state) {
    case "active":
      return zh.m8MemStoredActive;
    case "paused":
      return zh.m8MemStoredPaused;
    case "disputed":
      return zh.m8MemStoredDisputed;
    case "superseded":
      return zh.m8MemStoredSuperseded;
  }
}

export function memoryBlockReasonLabel(reason: MemoryBlockReason | string): string {
  switch (reason) {
    case "paused":
      return zh.m8MemBlockPaused;
    case "disputed":
      return zh.m8MemBlockDisputed;
    case "superseded":
      return zh.m8MemBlockSuperseded;
    case "expired":
      return zh.m8MemBlockExpired;
    case "invalid":
      return zh.m8MemBlockInvalid;
    case "deleted":
      return zh.m8MemBlockDeleted;
    case "scope":
      return zh.m8MemBlockScope;
    case "key_overridden":
      return zh.m8MemBlockKeyOverridden;
    case "key_blocked":
      return zh.m8MemBlockKeyBlocked;
    case "not_found":
      return zh.m8MemBlockNotFound;
    default:
      return reason;
  }
}

export function memoryKindLabel(kind: MemoryKind): string {
  switch (kind) {
    case "general":
      return zh.m8MemKindGeneral;
    case "profile":
      return zh.m8MemKindProfile;
    case "preference":
      return zh.m8MemKindPreference;
    case "fact":
      return zh.m8MemKindFact;
  }
}

export function memorySourceLabel(source: MemorySource): string {
  switch (source) {
    case "user":
      return zh.m8MemSourceUser;
    case "tool":
      return zh.m8MemSourceTool;
    case "reflection":
      return zh.m8MemSourceReflection;
  }
}

export function memoryScopeLabel(scope: MemoryScopeKind): string {
  return scope === "workspace" ? zh.m8MemScopeWorkspace : zh.m8MemScopeScenario;
}

export function memoryAffectedRoleLabel(role: "target" | "same_key" | "override" | "global_same_key"): string {
  switch (role) {
    case "target":
      return zh.m8MemRoleTarget;
    case "same_key":
      return zh.m8MemRoleSameKey;
    case "override":
      return zh.m8MemRoleOverride;
    case "global_same_key":
      return zh.m8MemRoleGlobalSameKey;
  }
}

export type MemoryAction = "edit" | "govern" | "pause" | "resume" | "replace" | "renew" | "inherit" | "remove";

export const MEMORY_ACTIONS_ORDER: MemoryAction[] = [
  "edit",
  "govern",
  "pause",
  "resume",
  "replace",
  "renew",
  "inherit",
  "remove",
];

export function memoryActionLabel(action: MemoryAction): string {
  switch (action) {
    case "edit":
      return zh.m8MemActionEdit;
    case "govern":
      return zh.m8MemActionGovern;
    case "pause":
      return zh.m8MemActionPause;
    case "resume":
      return zh.m8MemActionResume;
    case "replace":
      return zh.m8MemActionReplace;
    case "renew":
      return zh.m8MemActionRenew;
    case "inherit":
      return zh.m8MemActionInherit;
    case "remove":
      return zh.m8MemActionRemove;
  }
}

/** Actions available from the record's server-provided state (no guessing). */
export function memoryAvailableActions(
  record: Pick<MemoryAdminDetail, "state" | "effectiveState" | "scope" | "expiresAt">,
): MemoryAction[] {
  const actions: MemoryAction[] = [];
  const superseded = record.state === "superseded" || record.effectiveState === "superseded";
  if (!superseded) {
    actions.push("edit", "govern", "replace");
  }
  if (record.state === "active" || record.state === "disputed") actions.push("pause");
  if (record.state === "paused" || record.state === "disputed") actions.push("resume");
  if (record.expiresAt !== null || record.effectiveState === "expired") actions.push("renew");
  if (record.scope === "scenario" && !superseded) actions.push("inherit");
  actions.push("remove");
  return MEMORY_ACTIONS_ORDER.filter((action) => actions.includes(action));
}

/** Actions that must go through `POST /api/memory/:id/impact` before submitting. */
export function memoryActionRequiresPreview(action: MemoryAction): boolean {
  return action === "edit" || action === "govern" || action === "replace" || action === "inherit" || action === "remove";
}

/** Actions whose impact preview MUST be explicitly confirmed and whose `previewRef` is sent as `impactRef`. */
export function memoryActionRequiresConfirm(action: MemoryAction): boolean {
  return action === "replace" || action === "inherit" || action === "remove";
}

/**
 * Concrete post-action facts for a memory impact preview (not a vague "confirm changes?").
 * Example: 「这里的「Markdown 偏好」将停用。全局「CSV 偏好」仍被屏蔽。若要重新使用「CSV 偏好」，请选择恢复继承。」
 */
export function describeMemoryImpact(
  preview: MemoryImpactPreview,
  context?: { globalSameKey?: MemoryAdminDetail["globalSameKey"] | null },
): string[] {
  const lines: string[] = [];
  const cur = preview.currentValue;
  const res = preview.resultValue;
  const globalSameKey = context?.globalSameKey ?? null;
  const deactivates =
    (preview.action === "pause" || preview.action === "remove" || preview.action === "inherit") && !!cur && !res;
  if (deactivates && cur) {
    lines.push(`这里的「${cur.title}」将停用。`);
  } else if (cur) {
    lines.push(`当前生效值：「${cur.title}」${cur.scope ? `（${memoryScopeLabel(cur.scope)}）` : ""}。`);
  } else {
    lines.push("当前没有生效值。");
  }
  if (res) {
    lines.push(`操作后生效值：「${res.title}」${res.scope ? `（${memoryScopeLabel(res.scope)}）` : ""}。`);
  } else if (!deactivates) {
    lines.push("操作后当前范围不提供值。");
  }
  if (preview.inheritsGlobal && res) {
    lines.push(`将继承全局值「${res.title}」。`);
  }
  if (preview.revealsGlobal && res) {
    lines.push(`操作后将恢复显示全局值「${res.title}」。`);
  }
  if (!preview.revealsGlobal && deactivates && globalSameKey) {
    if (globalSameKey.effectiveState === "active") {
      lines.push(`全局「${globalSameKey.title}」仍被屏蔽。若要重新使用「${globalSameKey.title}」，请选择恢复继承。`);
    } else {
      lines.push(
        `全局同名键「${globalSameKey.title}」当前为${memoryEffectiveStateLabel(globalSameKey.effectiveState)}，不会因此生效。`,
      );
    }
  }
  if (preview.affected.length > 0) {
    lines.push(
      `受影响记录：${preview.affected.map((a) => `${a.title}（${memoryAffectedRoleLabel(a.role)}）`).join("、")}。`,
    );
  }
  if (preview.dependentExperiences.length > 0) {
    lines.push(
      `以下经验卡依赖这张记忆，可能失效或需复核：${preview.dependentExperiences
        .map((d) => `${d.methodKey}[${d.versionId ?? "—"}]`)
        .join("、")}。`,
    );
  }
  lines.push(`影响预览确认有效至 ${formatTimestamp(preview.expiresAt)}。`);
  return lines;
}

// ---------------------------------------------------------------------------
// Experience labels / gating
// ---------------------------------------------------------------------------

export type ChipTone = "success" | "warning" | "accent" | "default" | "danger";

export function experienceVersionStateLabel(state: ExperienceVersionState): string {
  switch (state) {
    case "draft":
      return zh.m8ExpStatusDraft;
    case "eligible":
      return zh.m8ExpStatusEligible;
    case "testing":
      return zh.m8ExpStatusTesting;
    case "pending_review":
      return zh.m8ExpStatusPendingReview;
    case "active":
      return zh.m8ExpStatusEffective;
    case "paused":
      return zh.m8ExpStatusPaused;
    case "superseded":
      return zh.m8ExpStatusSuperseded;
    case "stale":
      return zh.m8ExpStatusStale;
    case "revoked":
      return zh.m8ExpStatusRevoked;
    case "rejected":
      return zh.m8ExpStatusRejected;
  }
}

export function experienceVersionStateTone(state: ExperienceVersionState): ChipTone {
  switch (state) {
    case "active":
      return "success";
    case "pending_review":
    case "paused":
    case "stale":
      return "warning";
    case "eligible":
    case "testing":
      return "accent";
    case "revoked":
    case "rejected":
      return "danger";
    default:
      return "default";
  }
}

export function experienceFamilyLabel(family: ExperienceFamily): string {
  switch (family) {
    case "incident_attribution":
      return zh.m8ExpFamilyIncident;
    case "data_reconciliation":
      return zh.m8ExpFamilyReconciliation;
    case "constraint_revision":
      return zh.m8ExpFamilyConstraint;
  }
}

export function excludedIntentLabel(intent: ExperienceExcludedIntent): string {
  switch (intent) {
    case "rewrite":
      return zh.m8ExpIntentRewrite;
    case "translate":
      return zh.m8ExpIntentTranslate;
    case "no_attribution":
      return zh.m8ExpIntentNoAttribution;
    case "no_experience":
      return zh.m8ExpIntentNoExperience;
    case "list_only":
      return zh.m8ExpIntentListOnly;
    case "other_task":
      return zh.m8ExpIntentOtherTask;
  }
}

export function experienceActionLabel(action: ExperienceAction): string {
  switch (action) {
    case "revise":
      return zh.m8ExpActionRevise;
    case "calibrate":
      return zh.m8ExpActionCalibrate;
    case "preview":
      return zh.m8ExpActionPreview;
    case "start_experiment":
      return zh.m8ExpActionStartExperiment;
    case "approve":
      return zh.m8ExpActionApprove;
    case "reject":
      return zh.m8ExpActionReject;
    case "pause":
      return zh.m8ExpActionPause;
    case "resume":
      return zh.m8ExpActionResume;
    case "revoke":
      return zh.m8ExpActionRevoke;
    case "purge":
      return zh.m8ExpActionPurge;
    case "archive":
      return zh.m8ExpActionArchive;
  }
}

export const EXPERIENCE_ACTION_ORDER: ExperienceAction[] = [
  "revise",
  "calibrate",
  "preview",
  "start_experiment",
  "approve",
  "reject",
  "pause",
  "resume",
  "revoke",
  "purge",
  "archive",
];

export interface ExperienceStatusView {
  key: string;
  label: string;
  tone: ChipTone;
}

/**
 * Row label for an experience card. Distinguishes 已批准但场景关闭 / 仅观察 / 实际生效 /
 * 草稿 / 待审核 / 已撤回 / 已过期(stale). The server-provided `summary.status` is the
 * primary source; version states refine terminal cases.
 */
export function experienceStatusView(
  summary: Pick<ExperienceSummary, "status" | "policyMode" | "active" | "working">,
): ExperienceStatusView {
  const activeState = summary.active?.state ?? null;
  const workingState = summary.working?.state ?? null;
  if (activeState === "revoked") return { key: "revoked", label: zh.m8ExpStatusRevoked, tone: "danger" };
  if (activeState === "stale") return { key: "stale", label: zh.m8ExpStatusStale, tone: "warning" };
  if (activeState === "paused") return { key: "paused", label: zh.m8ExpStatusPaused, tone: "warning" };
  if (summary.status === "effective" && summary.active) {
    return { key: "effective", label: zh.m8ExpStatusEffective, tone: "success" };
  }
  if (summary.status === "observed" && summary.active) {
    return { key: "observed", label: zh.m8ExpStatusObserved, tone: "accent" };
  }
  if (summary.status === "approved" || summary.status === "off") {
    if (!summary.active && workingState === "pending_review") {
      return { key: "pending_review", label: zh.m8ExpStatusPendingReview, tone: "warning" };
    }
    if (!summary.active && workingState === "testing") {
      return { key: "testing", label: zh.m8ExpStatusTesting, tone: "accent" };
    }
    if (!summary.active && workingState === "draft") {
      return { key: "draft", label: zh.m8ExpStatusDraft, tone: "default" };
    }
    return { key: "approved", label: zh.m8ExpStatusApprovedClosed, tone: "warning" };
  }
  if (workingState === "pending_review" || activeState === "pending_review") {
    return { key: "pending_review", label: zh.m8ExpStatusPendingReview, tone: "warning" };
  }
  if (workingState === "testing" || activeState === "testing") {
    return { key: "testing", label: zh.m8ExpStatusTesting, tone: "accent" };
  }
  if (workingState === "rejected") return { key: "rejected", label: zh.m8ExpStatusRejected, tone: "danger" };
  if (summary.status === "draft-combined" || workingState === "draft" || workingState === "eligible") {
    return { key: "draft", label: zh.m8ExpStatusDraft, tone: "default" };
  }
  return { key: summary.status || "unknown", label: zh.m8ExpStatusUnknown, tone: "default" };
}

export interface ExperienceVersionRow {
  versionId: string;
  state: ExperienceVersionState;
  label: string;
  tone: ChipTone;
}

/** Active and working versions rendered as separate rows so draft state never masks live state. */
export function experienceVersionRows(
  summary: Pick<ExperienceSummary, "active" | "working">,
): { active: ExperienceVersionRow | null; working: ExperienceVersionRow | null } {
  const active = summary.active
    ? {
        versionId: summary.active.versionId,
        state: summary.active.state,
        label: experienceVersionStateLabel(summary.active.state),
        tone: experienceVersionStateTone(summary.active.state),
      }
    : null;
  const working =
    summary.working && summary.working.versionId !== summary.active?.versionId
      ? {
          versionId: summary.working.versionId,
          state: summary.working.state,
          label: experienceVersionStateLabel(summary.working.state),
          tone: experienceVersionStateTone(summary.working.state),
        }
      : null;
  return { active, working };
}

export function experienceActionAllowed(
  detail: Pick<ExperienceDetailView, "allowedActions">,
  action: ExperienceAction,
): boolean {
  return detail.allowedActions.includes(action);
}

export function describeBlockedReason(reason: ExperienceBlockedReason): string {
  const hint = nextActionHint(reason.nextAction);
  return hint ? `${reason.message}（${hint}）` : reason.message;
}

/** Null when the action is allowed; otherwise the human-readable reason (+ nextAction hint). */
export function experienceActionBlockedReason(
  detail: Pick<ExperienceDetailView, "allowedActions" | "blockedReasons">,
  action: ExperienceAction,
): string | null {
  if (experienceActionAllowed(detail, action)) return null;
  const first = detail.blockedReasons[0];
  if (first) return describeBlockedReason(first);
  return zh.m8ExpActionBlockedGeneric;
}

export function evidenceKindLabel(kind: EvidenceKind): string {
  switch (kind) {
    case "release":
      return zh.m8ExpEvKindRelease;
    case "eval_run":
      return zh.m8ExpEvKindEvalRun;
    case "comparable_retest":
      return zh.m8ExpEvKindRetest;
    case "feedback":
      return zh.m8ExpEvKindFeedback;
    case "manual":
      return zh.m8ExpEvKindManual;
  }
}

export function evidenceRoleLabel(role: EvidenceRole): string {
  switch (role) {
    case "origin":
      return zh.m8ExpEvidenceRoleOrigin;
    case "transfer":
      return zh.m8ExpEvidenceRoleTransfer;
    case "counterexample":
      return zh.m8ExpEvidenceRoleCounterexample;
  }
}

export function evidenceStatusLabel(status: "verified" | "stale" | "unavailable" | "forbidden"): string {
  switch (status) {
    case "verified":
      return zh.m8ExpEvidenceStatusVerified;
    case "stale":
      return zh.m8ExpEvidenceStatusStale;
    case "unavailable":
      return zh.m8ExpEvidenceStatusUnavailable;
    case "forbidden":
      return zh.m8ExpEvidenceStatusForbidden;
  }
}

export function evidenceStatusTone(status: "verified" | "stale" | "unavailable" | "forbidden"): ChipTone {
  return status === "verified" ? "success" : status === "stale" ? "warning" : status === "forbidden" ? "danger" : "default";
}

export function calibrationLabelText(label: CalibrationLabel): string {
  switch (label) {
    case "paraphrase":
      return zh.m8CalLabelParaphrase;
    case "distractor":
      return zh.m8CalLabelDistractor;
    case "counterfactual":
      return zh.m8CalLabelCounterfactual;
    case "insufficient":
      return zh.m8CalLabelInsufficient;
  }
}

export function calibrationPassed(result: CalibrationResult): boolean {
  return (
    result.structureAllowed &&
    result.complete &&
    result.missing.length === 0 &&
    result.reasonCodes.length === 0 &&
    result.checks.every((check) => check.passed) &&
    result.replay.every((item) => item.passed)
  );
}

export function experimentStatusLabel(status: ExperimentStatus): string {
  switch (status) {
    case "queued":
      return zh.m8ExpRunStatusQueued;
    case "running":
      return zh.m8ExpRunStatusRunning;
    case "completed":
      return zh.m8ExpRunStatusCompleted;
    case "cancelled":
      return zh.m8ExpRunStatusCancelled;
    case "stale":
      return zh.m8ExpRunStatusStale;
    case "failed":
      return zh.m8ExpRunStatusFailed;
  }
}

/** Queued/running experiments are the only states worth polling. */
export function experimentIsActive(status: ExperimentStatus): boolean {
  return status === "queued" || status === "running";
}

export function receiptDecisionLabel(decision: ExperimentReceipt["decision"]): string {
  switch (decision) {
    case "pass":
      return zh.m8ExpPairDecisionPass;
    case "fail":
      return zh.m8ExpPairDecisionFail;
    case "inconclusive":
      return zh.m8ExpPairDecisionInconclusive;
    case "invalid":
      return zh.m8ExpPairDecisionInvalid;
  }
}

export interface PairResultDisplay {
  total: number;
  comparable: number;
  invalid: number;
  /** Pairs whose outcome is unknown (not comparable and not counted invalid). */
  unknown: number;
  improved: number;
  equal: number;
  regressed: number;
  undecided: number;
  criticalRegressions: number;
  tokenDelta: number;
  tokenDeltaRatio: number | null;
  tokenA: number;
  tokenB: number;
  latencyAms: number;
  latencyBms: number;
  decision: ExperimentReceipt["decision"];
  decisionLabel: string;
  failureReasons: string[];
}

/** Pair results with explicit sample denominators — never a single "success rate". */
export function experimentPairSummary(receipt: ExperimentReceipt): PairResultDisplay {
  const counts = receipt.pairCounts;
  const known = counts.comparable + counts.invalid;
  const unknown = Math.max(0, counts.total - known);
  return {
    total: counts.total,
    comparable: counts.comparable,
    invalid: counts.invalid,
    unknown,
    improved: counts.improved,
    equal: counts.equal,
    regressed: counts.regressed,
    undecided: counts.undecided,
    criticalRegressions: receipt.criticalRegressions,
    tokenDelta: receipt.tokenDelta.delta,
    tokenDeltaRatio: receipt.tokenDelta.ratio,
    tokenA: receipt.tokenDelta.a,
    tokenB: receipt.tokenDelta.b,
    latencyAms: receipt.latencyDelta.aMs,
    latencyBms: receipt.latencyDelta.bMs,
    decision: receipt.decision,
    decisionLabel: receiptDecisionLabel(receipt.decision),
    failureReasons: receipt.failureReasons,
  };
}

/** A purge only counts as success when the server reports complete and no targets remain. */
export function purgeIsComplete(result: Pick<PurgeResult, "complete" | "remainingVersionIds">): boolean {
  return result.complete && result.remainingVersionIds.length === 0;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export interface PolicyDraft {
  mode: ExperienceMode;
  channels: ExperienceChannel[];
  allowedVersionIds: string[];
  perRequestBudget: number;
  validUntil: number | null;
  retentionDays: number;
  grantRef: string | null;
}

export function modeRank(mode: ExperienceMode): number {
  return mode === "off" ? 0 : mode === "shadow" ? 1 : 2;
}

export function policyModeLabel(mode: ExperienceMode): string {
  return mode === "off" ? zh.m8ExpPolicyOff : mode === "shadow" ? zh.m8ExpPolicyShadow : zh.m8ExpPolicyEnabled;
}

export function policyDraftFromView(view: ExperiencePolicyView): PolicyDraft {
  return {
    mode: view.policy.mode,
    channels: [...view.policy.channels],
    allowedVersionIds: [...view.policy.allowedVersionIds],
    perRequestBudget: view.policy.perRequestBudget,
    validUntil: view.policy.validUntil,
    retentionDays: view.policy.retentionDays,
    grantRef: view.policy.grantRef,
  };
}

export interface PolicyExpansionSummary {
  widening: boolean;
  items: string[];
}

/**
 * Widening = raising the effective mode, adding channels, or adding allowed versions.
 * The server requires `confirmExpansion` for these changes; the UI asks for an explicit checkbox.
 */
export function summarizePolicyExpansion(
  current: ExperiencePolicyView | null,
  draft: PolicyDraft,
): PolicyExpansionSummary {
  const items: string[] = [];
  if (!current) {
    if (draft.mode !== "off") items.push(zh.m8PolicyExpansionMode.replace("{from}", "off").replace("{to}", draft.mode));
    return { widening: items.length > 0, items };
  }
  const effectiveRank = modeRank(current.effectiveMode);
  if (modeRank(draft.mode) > effectiveRank) {
    const from = current.effectiveMode === "off" ? zh.m8PolicyStatusOff : current.effectiveMode === "shadow" ? zh.m8PolicyStatusShadow : zh.m8PolicyStatusEnabled;
    const to = draft.mode === "shadow" ? zh.m8PolicyStatusShadow : zh.m8PolicyStatusEnabled;
    items.push(zh.m8PolicyExpansionMode.replace("{from}", from).replace("{to}", to));
  }
  if (draft.mode !== "off") {
    for (const channel of draft.channels) {
      if (!current.policy.channels.includes(channel)) {
        items.push(zh.m8PolicyExpansionChannel.replace("{channel}", channel === "web" ? zh.m8PolicyChannelWeb : zh.m8PolicyChannelApi));
      }
    }
    for (const versionId of draft.allowedVersionIds) {
      if (!current.policy.allowedVersionIds.includes(versionId)) {
        items.push(zh.m8PolicyExpansionVersion.replace("{versionId}", versionId));
      }
    }
  }
  return { widening: items.length > 0, items };
}

export function policyReasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  switch (reason) {
    case "global_stop":
    case "stop_epoch":
    case "global_stop_epoch":
    case "stop_epoch_mismatch":
      return zh.m8PolicyReasonGlobalStop;
    case "expired":
    case "valid_until":
    case "valid_until_expired":
      return zh.m8PolicyReasonExpired;
    case "policy_off":
    case "mode_off":
      return zh.m8PolicyReasonOff;
    case "generation":
    case "generation_changed":
    case "policy_stale":
    case "stale_generation":
      return zh.m8PolicyReasonGeneration;
    default:
      return reason;
  }
}

export function policyEffectiveReasonText(
  view: Pick<ExperiencePolicyView, "effectiveReason" | "effectiveMode" | "globalStopEpoch" | "policy">,
): string {
  const reason = policyReasonLabel(view.effectiveReason);
  if (reason) return reason;
  if (view.effectiveMode === "off") return zh.m8PolicyReasonOff;
  return zh.m8PolicyEffectiveReasonNone;
}

export function policyIsGloballyStopped(view: Pick<ExperiencePolicyView, "globalStopEpoch" | "policy">): boolean {
  return view.globalStopEpoch !== view.policy.stopEpoch && view.globalStopEpoch > 0;
}

// ---------------------------------------------------------------------------
// Chat: experience use + feedback gating
// ---------------------------------------------------------------------------

const USE_REASON_LABELS: Record<string, string> = {
  selected: zh.m8ReasonSelected,
  policy_off: zh.m8ReasonPolicyOff,
  policy_stale: zh.m8ReasonPolicyStale,
  channel_not_allowed: zh.m8ReasonChannelNotAllowed,
  scope_unresolved: zh.m8ReasonScopeUnresolved,
  not_active: zh.m8ReasonNotActive,
  version_not_allowed: zh.m8ReasonVersionNotAllowed,
  expired: zh.m8ReasonExpired,
  revoked: zh.m8ReasonRevoked,
  dependency_changed: zh.m8ReasonDependencyChanged,
  evidence_unknown: zh.m8ReasonEvidenceUnknown,
  capability_missing: zh.m8ReasonCapabilityMissing,
  fact_conflict: zh.m8ReasonFactConflict,
  user_override: zh.m8ReasonUserOverride,
  task_mismatch: zh.m8ReasonTaskMismatch,
  excluded_intent: zh.m8ReasonExcludedIntent,
  ambiguous_task: zh.m8ReasonAmbiguousTask,
  required_missing: zh.m8ReasonRequiredMissing,
  conflict: zh.m8ReasonConflict,
  duplicate: zh.m8ReasonDuplicate,
  insufficient_budget: zh.m8ReasonInsufficientBudget,
  invalidated_before_send: zh.m8ReasonInvalidatedBeforeSend,
  low_score: zh.m8ReasonLowScore,
  no_candidates: zh.m8ReasonNoCandidates,
  timeout: zh.m8ReasonTimeout,
  global_stop: zh.m8ReasonGlobalStop,
};

export function experienceReasonLabel(code: string): string {
  return USE_REASON_LABELS[code] ?? code;
}

export function experienceVoteLabel(vote: ExperienceVote | null | undefined): string {
  switch (vote) {
    case "useful":
      return zh.m8VoteUseful;
    case "irrelevant":
      return zh.m8VoteIrrelevant;
    case "outdated":
      return zh.m8VoteOutdated;
    case "contradiction":
      return zh.m8VoteContradiction;
    case "clear":
      return zh.m8VoteClear;
    default:
      return zh.m8UseFeedbackNone;
  }
}

export interface ExperienceUseDisplay {
  statusKey: ExperienceUseView["status"] | "missing";
  statusLabel: string;
  /** Only true when the server recorded an actual send (`used === true && status === "sent"`). */
  showReference: boolean;
  /** "本轮参考了：<title>" only when `showReference`; otherwise null. */
  referenceLabel: string | null;
  usedTitles: string[];
  /** Feedback actions are only enabled for actually sent experience with a useRef. */
  feedbackEnabled: boolean;
  feedbackDisabledReason: string | null;
  reasonLabels: string[];
  /** Unknown state must render "状态不确定" and never claim usage. */
  unknown: boolean;
}

export function experienceUseDisplay(view: ExperienceUseView | null | undefined): ExperienceUseDisplay {
  if (!view) {
    return {
      statusKey: "missing",
      statusLabel: zh.m8UseStatusUnknown,
      showReference: false,
      referenceLabel: null,
      usedTitles: [],
      feedbackEnabled: false,
      feedbackDisabledReason: zh.m8UseUnknownNotice,
      reasonLabels: [],
      unknown: true,
    };
  }
  const reasonLabels = view.reasonCodes.map(experienceReasonLabel);
  const usedTitles = view.items.map((item) => item.title);
  const sent = view.used === true && view.status === "sent";
  if (sent) {
    const titleList = usedTitles.join("、");
    return {
      statusKey: "sent",
      statusLabel: zh.m8UseStatusSent,
      showReference: true,
      referenceLabel: titleList ? `${zh.m8UseReferencePrefix}${titleList}` : zh.m8UseReferenceFallback,
      usedTitles,
      feedbackEnabled: view.items.length > 0,
      feedbackDisabledReason: view.items.length > 0 ? null : zh.m8UseFeedbackDisabledEmpty,
      reasonLabels,
      unknown: false,
    };
  }
  const base = {
    showReference: false as const,
    referenceLabel: null,
    usedTitles: [] as string[],
    feedbackEnabled: false,
    reasonLabels,
    unknown: false,
  };
  switch (view.status) {
    case "matched_only":
      return {
        ...base,
        statusKey: "matched_only",
        statusLabel: zh.m8UseStatusMatchedOnly,
        feedbackDisabledReason: zh.m8UseFeedbackDisabledNotUsed,
      };
    case "shadow":
      return {
        ...base,
        statusKey: "shadow",
        statusLabel: zh.m8UseStatusShadow,
        feedbackDisabledReason: zh.m8UseFeedbackDisabledNotUsed,
      };
    case "none":
      return {
        ...base,
        statusKey: "none",
        statusLabel: zh.m8UseStatusNone,
        feedbackDisabledReason: zh.m8UseFeedbackDisabledNotUsed,
      };
    case "unknown":
      return {
        ...base,
        statusKey: "unknown",
        statusLabel: zh.m8UseStatusUnknown,
        feedbackDisabledReason: zh.m8UseFeedbackDisabledUnknown,
        unknown: true,
      };
    default:
      // `sent` without `used === true` is treated as unknown — never claim usage.
      return {
        ...base,
        statusKey: "unknown",
        statusLabel: zh.m8UseStatusUnknown,
        feedbackDisabledReason: zh.m8UseFeedbackDisabledUnknown,
        unknown: true,
      };
  }
}

/** Whether the auxiliary experience-use area should render anything for a reply. */
export function shouldShowExperienceUseAux(display: ExperienceUseDisplay): boolean {
  return display.showReference || display.unknown;
}

// ---------------------------------------------------------------------------
// Draft form parsing → protocol input shapes
// ---------------------------------------------------------------------------

export const METHOD_KEY_RE = /^[a-z][a-z0-9_.-]{1,79}$/;
export const FACT_KEY_RE = /^[a-z][a-z0-9._-]{0,79}$/;
export const CAPABILITY_RE = /^[a-z][a-z0-9_]{1,63}$/;

export interface DraftBodyFields {
  title: string;
  when: string;
  methodText: string;
  limitsText: string;
  verify: string;
}

export type DraftParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateDraftMethodKey(methodKey: string): string | null {
  return METHOD_KEY_RE.test(methodKey.trim()) ? null : zh.m8DraftErrorMethodKey;
}

export function validateFactKey(factKey: string): string | null {
  return FACT_KEY_RE.test(factKey.trim()) ? null : zh.m8MemoryFactKeyInvalid;
}

export function parseCapabilities(raw: string): DraftParseResult<string[]> {
  const values = splitList(raw);
  for (const value of values) {
    if (!CAPABILITY_RE.test(value)) return { ok: false, error: zh.m8DraftErrorCapability.replace("{value}", value) };
  }
  return { ok: true, value: values };
}

export interface ParsedDraftContent {
  body: ExperienceBody;
  matchSpec: MatchSpec;
}

export interface DraftMatchFields {
  taskKinds: ExperienceTaskKind[];
  requiredGroupsText: string;
  supportingTermsText: string;
  excludedIntents: ExperienceExcludedIntent[];
  requiredCapabilitiesText: string;
  objectTermsText: string;
}

/** Validate + convert free-form draft fields; returns the first actionable field error. */
export function parseDraftFields(
  body: DraftBodyFields,
  match: DraftMatchFields,
): DraftParseResult<ParsedDraftContent> {
  const title = body.title.trim();
  const when = body.when.trim();
  const method = splitLines(body.methodText);
  const limits = splitLines(body.limitsText);
  const verify = body.verify.trim();
  if (!title || !when || !verify || method.length === 0 || limits.length === 0) {
    return { ok: false, error: zh.m8DraftErrorBody };
  }
  if (method.length > 4) return { ok: false, error: zh.m8DraftErrorMethodCount };
  if (limits.length > 3) return { ok: false, error: zh.m8DraftErrorLimitsCount };
  if (match.taskKinds.length === 0) return { ok: false, error: zh.m8DraftErrorTaskKinds };
  const requiredGroups = splitLines(match.requiredGroupsText).map((line) => splitList(line));
  if (requiredGroups.length === 0 || requiredGroups.some((group) => group.length === 0)) {
    return { ok: false, error: zh.m8DraftErrorRequiredGroups };
  }
  if (requiredGroups.length > 6) return { ok: false, error: zh.m8DraftErrorRequiredGroups };
  const caps = parseCapabilities(match.requiredCapabilitiesText);
  if (!caps.ok) return caps;
  return {
    ok: true,
    value: {
      body: { title, when, method, limits, verify },
      matchSpec: {
        taskKinds: match.taskKinds,
        requiredGroups,
        supportingTerms: splitList(match.supportingTermsText),
        excludedIntents: match.excludedIntents,
        requiredCapabilities: caps.value,
        objectTerms: splitList(match.objectTermsText),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Release → experience
// ---------------------------------------------------------------------------

export const RELEASE_FAMILIES: ExperienceFamily[] = [
  "incident_attribution",
  "data_reconciliation",
  "constraint_revision",
];

export function releaseToExperienceRequestId(releaseId: string): string {
  return newRequestId(`release-${releaseId.slice(0, 16)}`);
}

// ---------------------------------------------------------------------------
// Experience detail view selection
// ---------------------------------------------------------------------------

/** Which version to inspect by default: a pending/testing working version first, else active, else working. */
export function pickInspectedVersion(
  detail: Pick<ExperienceDetailView, "activeVersion" | "workingVersion">,
): ExperienceDetailView["activeVersion"] {
  const working = detail.workingVersion;
  const active = detail.activeVersion;
  if (working && (working.review.state === "pending_review" || working.review.state === "testing")) return working;
  return active ?? working ?? null;
}

/** Version the approve/reject panel operates on: pending review first, then working, then active. */
export function pickReviewTargetVersion(
  detail: Pick<ExperienceDetailView, "activeVersion" | "workingVersion">,
): ExperienceDetailView["activeVersion"] {
  const candidates = [detail.workingVersion, detail.activeVersion];
  const pending = candidates.find((v) => v && v.review.state === "pending_review");
  return pending ?? detail.workingVersion ?? detail.activeVersion ?? null;
}

export function formatDiffValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "—";
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export function countIndependentEventFamilies(
  refs: Array<{ eventFamilyId: string }>,
): number {
  return new Set(refs.map((ref) => ref.eventFamilyId)).size;
}

/** Review-workbench ordering: feedback-flagged pending reviews first, then pending reviews, then testing. */
export function reviewPriority(
  summary: Pick<ExperienceSummary, "active" | "working">,
): number {
  const states = [summary.working?.state, summary.active?.state].filter(Boolean) as ExperienceVersionState[];
  const reasons = [...(summary.working?.reasonCodes ?? []), ...(summary.active?.reasonCodes ?? [])];
  const feedbackFlag = reasons.some((code) => code.includes("feedback"));
  if (states.includes("pending_review")) return feedbackFlag ? 0 : 1;
  if (states.includes("testing")) return 2;
  return 3;
}

export function selectReviewCandidates(items: ExperienceSummary[]): ExperienceSummary[] {
  return items
    .filter((item) => reviewPriority(item) < 3)
    .sort((a, b) => reviewPriority(a) - reviewPriority(b) || b.updatedAt - a.updatedAt);
}
