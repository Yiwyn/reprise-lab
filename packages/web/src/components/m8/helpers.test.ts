import { describe, expect, it } from "vitest";
import type {
  ExperienceDetailView,
  ExperiencePolicyView,
  ExperienceSummary,
  ExperienceUseView,
  ExperienceVersionView,
  ExperimentReceipt,
  MemoryAdminDetail,
  MemoryImpactPreview,
} from "@reprise-lab/protocol";
import { ApiError, apiErrorInfo } from "../../api";
import {
  calibrationPassed,
  describeError,
  describeMemoryImpact,
  experimentIsActive,
  experimentPairSummary,
  experimentStatusLabel,
  experienceActionBlockedReason,
  experienceStatusView,
  experienceUseDisplay,
  experienceVersionRows,
  memoryActionRequiresConfirm,
  memoryActionRequiresPreview,
  memoryAvailableActions,
  parseDraftFields,
  pickInspectedVersion,
  pickReviewTargetVersion,
  policyEffectiveReasonText,
  policyIsGloballyStopped,
  purgeIsComplete,
  reviewPriority,
  selectReviewCandidates,
  summarizePolicyExpansion,
  validateDraftMethodKey,
  validateFactKey,
  type PolicyDraft,
} from "./helpers";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function versionSummary(overrides: Partial<NonNullable<ExperienceSummary["active"]>> = {}): NonNullable<ExperienceSummary["active"]> {
  return {
    versionId: "xv_1",
    parentVersionId: null,
    state: "active",
    title: "区分首次错误与错误率上升",
    when: "上线后错误率上升时",
    expiresAt: null,
    author: { role: "admin", id: "admin" },
    createdAt: 1,
    digest: "a".repeat(64),
    evidenceCount: 1,
    independentEventFamilies: 1,
    hasCounterexample: false,
    calibrationRef: null,
    experimentRef: null,
    reviewerRef: null,
    reasonCodes: [],
    decidedAt: null,
    ...overrides,
  };
}

function summary(overrides: Partial<ExperienceSummary> = {}): ExperienceSummary {
  return {
    id: "exp_1",
    workspaceId: "w1",
    scenarioId: "ops",
    scenarioGeneration: "gen_1",
    family: "incident_attribution",
    methodKey: "incident.first_error",
    revision: 1,
    activeVersionId: "xv_1",
    workingVersionId: "xv_1",
    createdAt: 1,
    updatedAt: 10,
    status: "effective",
    active: versionSummary(),
    working: versionSummary(),
    lastVerifiedAt: null,
    lastUsedAt: null,
    policyMode: "enabled",
    acceptedCount: 0,
    rejectedCount: 0,
    ...overrides,
  };
}

function versionView(state: ExperienceVersionView["review"]["state"], versionId = "xv_1"): ExperienceVersionView {
  return {
    version: {
      versionId,
      experienceId: "exp_1",
      parentVersionId: null,
      schemaVersion: 1,
      body: { title: "标题", when: "适用", method: ["步骤一"], limits: ["限制一"], verify: "核对" },
      matchSpec: {
        taskKinds: ["incident_attribution"],
        requiredGroups: [["上线"]],
        supportingTerms: [],
        excludedIntents: [],
        requiredCapabilities: [],
      },
      evidenceRefs: [],
      dependencyRefs: [],
      expiresAt: null,
      author: { role: "admin", id: "admin" },
      createdAt: 1,
      digest: "b".repeat(64),
    },
    review: {
      versionId,
      digest: "b".repeat(64),
      state,
      revision: 1,
      calibrationRef: null,
      experimentRef: null,
      reviewerRef: null,
      reasonCodes: [],
      decidedAt: null,
    },
    parent: null,
    diffFromParent: [],
    sourceSummaries: [],
    calibration: null,
    receipt: null,
  };
}

function policyView(overrides: Partial<ExperiencePolicyView> = {}): ExperiencePolicyView {
  const policy = {
    workspaceId: "w1",
    scenarioId: "ops",
    scenarioGeneration: "gen_1",
    revision: 3,
    generation: 1,
    mode: "off" as const,
    channels: ["web"] as Array<"web" | "api">,
    allowedVersionIds: ["xv_1"],
    perRequestBudget: 384,
    stopEpoch: 0,
    validUntil: null,
    retentionDays: 30,
    grantRef: null,
    updatedAt: 1,
  };
  return {
    policy: { ...policy, ...(overrides.policy ?? {}) },
    effectiveMode: "off",
    effectiveReason: null,
    globalStopEpoch: 0,
    estimatedTokens: 100,
    estimatedCodePoints: 300,
    ...overrides,
  };
}

function receipt(overrides: Partial<ExperimentReceipt> = {}): ExperimentReceipt {
  return {
    schemaVersion: 1,
    receiptId: "rcp_1",
    experimentId: "xexp_1",
    workspaceId: "w1",
    scenarioId: "ops",
    scenarioGeneration: "gen_1",
    channel: "web",
    kind: "method_gain",
    experienceId: "exp_1",
    versionId: "xv_1",
    versionDigest: "b".repeat(64),
    configDigest: "cfg",
    datasetVersion: "1",
    rankVersion: "m8-rank-1",
    environmentClass: "synthetic",
    pairCounts: { total: 8, comparable: 6, invalid: 1, improved: 2, equal: 2, regressed: 1, undecided: 1 },
    invalidReasons: {},
    criticalRegressions: 0,
    gain: 1,
    tokenDelta: { a: 100, b: 120, delta: 20, ratio: 0.2 },
    latencyDelta: { aMs: 1000, bMs: 1100 },
    decision: "fail",
    failureReasons: ["max_regressed"],
    reviewerRef: null,
    issuedAt: 1,
    validUntil: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

describe("apiErrorInfo / describeError", () => {
  it("preserves structured server error fields", () => {
    const err = new ApiError("CONFLICT", "来源已回滚", 409, {
      reasonCode: "dependency_changed",
      nextAction: "review_source",
      currentRevision: 8,
      retryable: false,
    });
    const info = apiErrorInfo(err);
    expect(info).toMatchObject({
      code: "CONFLICT",
      message: "来源已回滚",
      reasonCode: "dependency_changed",
      nextAction: "review_source",
      currentRevision: 8,
      retryable: false,
      status: 409,
    });
  });

  it("normalises non-ApiError values", () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(apiErrorInfo(abort)).toMatchObject({ code: "ABORTED", status: 0 });
    expect(apiErrorInfo("boom")).toMatchObject({ code: "UNKNOWN", message: "boom" });
  });

  it("maps dependency_changed + review_source to refresh-not-retry copy", () => {
    const d = describeError(new ApiError("CONFLICT", "来源已回滚", 409, { reasonCode: "dependency_changed", nextAction: "review_source" }));
    expect(d.headline).toBe("来源已变更，请刷新并重新制证");
    expect(d.needsRefresh).toBe(true);
    expect(d.hint).toContain("不会自动重试");
  });

  it("maps preview expiry, revision conflict, expired and release reason codes", () => {
    expect(describeError(new ApiError("CONFLICT", "x", 409, { reasonCode: "preview_expired" })).needsRefresh).toBe(true);
    expect(describeError(new ApiError("CONFLICT", "x", 409, { reasonCode: "revision_conflict", currentRevision: 5 })).headline).toBe(
      "内容已被其他人修改",
    );
    expect(describeError(new ApiError("CONFLICT", "x", 409, { reasonCode: "expired" })).headline).toBe("该记忆已过期");
    expect(describeError(new ApiError("CONFLICT", "x", 409, { reasonCode: "origin_not_current" })).headline).toContain(
      "不能提炼为经验",
    );
    expect(describeError(new ApiError("INVALID_COMMAND", "x", 400, { reasonCode: "evidence_stale" })).headline).toBe(
      "来源证据已过期",
    );
  });

  it("maps transport and status fallbacks", () => {
    expect(describeError(new ApiError("NETWORK", "offline", 0)).headline).toBe("网络已断开");
    expect(describeError(new ApiError("UNAVAILABLE", "down", 503)).headline).toBe("依赖服务暂时不可用");
    expect(describeError(new ApiError("FORBIDDEN", "no", 403)).headline).toBe("没有权限执行此操作");
    expect(describeError(new ApiError("CONFLICT", "x", 409, { reasonCode: "confirmation_required" })).headline).toContain(
      "显式确认",
    );
  });
});

// ---------------------------------------------------------------------------
// Ordinary memory gating + impact narrative
// ---------------------------------------------------------------------------

describe("memory action gating", () => {
  const base = {
    state: "active" as const,
    effectiveState: "active" as const,
    scope: "workspace" as const,
    expiresAt: null as number | null,
  };

  it("offers edit/govern/replace/remove for active workspace records without inherit or renew", () => {
    const actions = memoryAvailableActions(base);
    expect(actions).toEqual(["edit", "govern", "pause", "replace", "remove"]);
    expect(actions).not.toContain("resume");
    expect(actions).not.toContain("inherit");
    expect(actions).not.toContain("renew");
  });

  it("offers resume for paused records, renew for expiring/expired records, inherit for scenario records", () => {
    expect(memoryAvailableActions({ ...base, state: "paused", effectiveState: "paused" })).toContain("resume");
    expect(memoryAvailableActions({ ...base, state: "paused", effectiveState: "paused" })).not.toContain("pause");
    expect(memoryAvailableActions({ ...base, expiresAt: 123 })).toContain("renew");
    expect(memoryAvailableActions({ ...base, effectiveState: "expired", expiresAt: null })).toContain("renew");
    expect(memoryAvailableActions({ ...base, scope: "scenario" })).toContain("inherit");
  });

  it("only allows remove for superseded records", () => {
    expect(memoryAvailableActions({ ...base, state: "superseded", effectiveState: "superseded" })).toEqual(["remove"]);
    expect(memoryAvailableActions({ ...base, state: "superseded", effectiveState: "superseded", expiresAt: 5 })).toEqual([
      "renew",
      "remove",
    ]);
  });

  it("requires impact preview for replace/inherit/remove (and edit/govern) but not pause/resume/renew", () => {
    for (const action of ["replace", "inherit", "remove"] as const) {
      expect(memoryActionRequiresPreview(action)).toBe(true);
      expect(memoryActionRequiresConfirm(action)).toBe(true);
    }
    expect(memoryActionRequiresPreview("edit")).toBe(true);
    expect(memoryActionRequiresConfirm("edit")).toBe(false);
    expect(memoryActionRequiresPreview("govern")).toBe(true);
    for (const action of ["pause", "resume", "renew"] as const) {
      expect(memoryActionRequiresPreview(action)).toBe(false);
      expect(memoryActionRequiresConfirm(action)).toBe(false);
    }
  });
});

describe("describeMemoryImpact", () => {
  function preview(overrides: Partial<MemoryImpactPreview> = {}): MemoryImpactPreview {
    return {
      previewRef: "prev_12345678",
      action: "remove",
      targetId: "mem_scenario",
      scenarioGeneration: "gen_1",
      affected: [],
      currentValue: { memoryId: "mem_scenario", title: "Markdown 偏好", contentPreview: "输出用 Markdown", scope: "scenario" },
      resultValue: null,
      inheritsGlobal: false,
      revealsGlobal: false,
      dependentExperiences: [],
      requiresConfirmation: true,
      expiresAt: 1800000000000,
      ...overrides,
    };
  }

  it("produces concrete post-action facts when a scenario override is removed but the global value stays blocked", () => {
    const lines = describeMemoryImpact(preview(), {
      globalSameKey: { id: "mem_global", title: "CSV 偏好", contentPreview: "输出用 CSV", effectiveState: "active" },
    });
    const text = lines.join("\n");
    expect(text).toContain("这里的「Markdown 偏好」将停用。");
    expect(text).toContain("全局「CSV 偏好」仍被屏蔽。若要重新使用「CSV 偏好」，请选择恢复继承。");
    expect(lines.some((line) => line.startsWith("影响预览确认有效至"))).toBe(true);
  });

  it("mentions revealing the global value and dependent experiences", () => {
    const lines = describeMemoryImpact(
      preview({
        action: "inherit",
        revealsGlobal: true,
        resultValue: { memoryId: "mem_global", title: "CSV 偏好", contentPreview: "输出用 CSV", scope: "workspace" },
        affected: [{ id: "mem_scenario", title: "Markdown 偏好", scope: "scenario", scenarioId: "ops", state: "active", effectiveState: "active", role: "target" }],
        dependentExperiences: [{ experienceId: "exp_1", versionId: "xv_1", methodKey: "report.format", dependencyKind: "fact", reason: "fact_digest_changed" }],
      }),
    );
    const text = lines.join("\n");
    expect(text).toContain("操作后将恢复显示全局值「CSV 偏好」");
    expect(text).toContain("影响记录");
    expect(text).not.toContain("仍被屏蔽");
    expect(text).toContain("report.format[xv_1]");
  });

  it("notes when the global same-key record is not active so it will not take effect", () => {
    const lines = describeMemoryImpact(preview(), {
      globalSameKey: { id: "mem_global", title: "CSV 偏好", contentPreview: "输出用 CSV", effectiveState: "paused" },
    });
    expect(lines.join("\n")).toContain("不会因此生效");
  });
});

// ---------------------------------------------------------------------------
// Experience status labels + gating
// ---------------------------------------------------------------------------

describe("experience status labels", () => {
  it("distinguishes effective / observed / approved-but-closed / draft", () => {
    expect(experienceStatusView(summary({ status: "effective" })).label).toBe("实际生效");
    expect(experienceStatusView(summary({ status: "observed", policyMode: "shadow" })).label).toBe("仅观察");
    expect(experienceStatusView(summary({ status: "approved", policyMode: "off" })).label).toBe("已批准但场景关闭");
    expect(experienceStatusView(summary({ status: "off", policyMode: "off" })).label).toBe("已批准但场景关闭");
    expect(
      experienceStatusView(summary({ status: "draft-combined", active: null, working: versionSummary({ state: "draft", versionId: "xv_d" }) })).label,
    ).toBe("草稿");
  });

  it("shows pending review, revoked and stale from version states", () => {
    expect(experienceStatusView(summary({ status: "approved", active: null, working: versionSummary({ state: "pending_review" }) })).label).toBe(
      "待审核",
    );
    expect(experienceStatusView(summary({ active: versionSummary({ state: "revoked" }) })).label).toBe("已撤回");
    expect(experienceStatusView(summary({ active: versionSummary({ state: "stale" }) })).label).toBe("已过期(stale)");
    expect(experienceStatusView(summary({ status: "effective", active: null, working: versionSummary({ state: "pending_review" }) })).label).toBe(
      "待审核",
    );
  });

  it("renders active and working versions as separate rows without masking live state", () => {
    const rows = experienceVersionRows(
      summary({
        active: versionSummary({ versionId: "xv_active", state: "active" }),
        working: versionSummary({ versionId: "xv_pending", state: "pending_review" }),
      }),
    );
    expect(rows.active).toMatchObject({ versionId: "xv_active", label: "实际生效" });
    expect(rows.working).toMatchObject({ versionId: "xv_pending", label: "待审核" });
  });

  it("does not duplicate the working row when it is the active version", () => {
    const rows = experienceVersionRows(summary({ active: versionSummary({ versionId: "xv_1" }), working: versionSummary({ versionId: "xv_1" }) }));
    expect(rows.active?.versionId).toBe("xv_1");
    expect(rows.working).toBeNull();
  });
});

describe("experience action gating", () => {
  const detail = {
    allowedActions: ["calibrate", "preview"] as ExperienceDetailView["allowedActions"],
    blockedReasons: [{ code: "experiment_missing", message: "缺少实验收据", nextAction: "start_experiment" }],
  };

  it("returns null for allowed actions", () => {
    expect(experienceActionBlockedReason(detail, "calibrate")).toBeNull();
  });

  it("returns the blocked reason with a nextAction hint for disallowed actions", () => {
    const reason = experienceActionBlockedReason(detail, "approve");
    expect(reason).toContain("缺少实验收据");
    expect(reason).toContain("请先发起并完成配对实验");
  });

  it("falls back to a generic message when no blocked reason is supplied", () => {
    expect(experienceActionBlockedReason({ allowedActions: [], blockedReasons: [] }, "revoke")).toBe("当前状态不允许此操作。");
  });

  it("picks pending-review/target versions deterministically", () => {
    const active = versionView("active", "xv_a");
    const pending = versionView("pending_review", "xv_p");
    expect(pickInspectedVersion({ activeVersion: active, workingVersion: pending })?.version.versionId).toBe("xv_p");
    expect(pickInspectedVersion({ activeVersion: active, workingVersion: versionView("draft", "xv_d") })?.version.versionId).toBe("xv_a");
    expect(pickReviewTargetVersion({ activeVersion: active, workingVersion: pending })?.version.versionId).toBe("xv_p");
    expect(pickReviewTargetVersion({ activeVersion: active, workingVersion: null })?.version.versionId).toBe("xv_a");
  });

  it("validates calibration pass from structure, completeness, checks and replay", () => {
    const result = {
      calibrationRef: "cal_1",
      versionId: "xv_1",
      digest: "b".repeat(64),
      structureAllowed: true,
      complete: true,
      checks: [{ name: "labels", passed: true, reasonCode: null, detail: "ok" }],
      reasonCodes: [],
      missing: [],
      nextAction: null,
      replay: [{ sampleId: "s1", expected: "match" as const, actual: "match" as const, reason: "selected", passed: true }],
    };
    expect(calibrationPassed(result)).toBe(true);
    expect(calibrationPassed({ ...result, replay: [{ ...result.replay[0]!, passed: false }] })).toBe(false);
    expect(calibrationPassed({ ...result, missing: ["distractor"] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Experiment receipt / purge
// ---------------------------------------------------------------------------

describe("experiment helpers", () => {
  it("keeps explicit denominators and unknown outcomes", () => {
    const s = experimentPairSummary(receipt());
    expect(s).toMatchObject({ total: 8, comparable: 6, invalid: 1, unknown: 1, improved: 2, equal: 2, regressed: 1, undecided: 1 });
    expect(s.decision).toBe("fail");
    expect(s.decisionLabel).toBe("未通过（fail）");
    expect(s.failureReasons).toEqual(["max_regressed"]);
  });

  it("never reports a negative unknown count", () => {
    const s = experimentPairSummary(receipt({ pairCounts: { total: 4, comparable: 3, invalid: 2, improved: 0, equal: 0, regressed: 0, undecided: 0 } }));
    expect(s.unknown).toBe(0);
  });

  it("maps experiment statuses and active polling states", () => {
    expect(experimentStatusLabel("queued")).toBe("排队中");
    expect(experimentStatusLabel("running")).toBe("运行中");
    expect(experimentIsActive("queued")).toBe(true);
    expect(experimentIsActive("running")).toBe(true);
    expect(experimentIsActive("completed")).toBe(false);
    expect(experimentIsActive("cancelled")).toBe(false);
  });

  it("treats a purge as success only when complete with no remaining versions", () => {
    expect(purgeIsComplete({ complete: true, remainingVersionIds: [] })).toBe(true);
    expect(purgeIsComplete({ complete: false, remainingVersionIds: ["xv_2"] })).toBe(false);
    expect(purgeIsComplete({ complete: true, remainingVersionIds: ["xv_2"] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Policy expansion
// ---------------------------------------------------------------------------

describe("summarizePolicyExpansion", () => {
  const draft = (overrides: Partial<PolicyDraft> = {}): PolicyDraft => ({
    mode: "off",
    channels: ["web"],
    allowedVersionIds: ["xv_1"],
    perRequestBudget: 384,
    validUntil: null,
    retentionDays: 30,
    grantRef: null,
    ...overrides,
  });

  it("flags widening of mode, channels and allowed versions", () => {
    const current = policyView({ policy: { ...policyView().policy, mode: "off" } });
    const s = summarizePolicyExpansion(current, draft({ mode: "enabled", channels: ["web", "api"], allowedVersionIds: ["xv_1", "xv_2"] }));
    expect(s.widening).toBe(true);
    expect(s.items.some((i) => i.includes("模式提升"))).toBe(true);
    expect(s.items.some((i) => i.includes("新增渠道"))).toBe(true);
    expect(s.items.some((i) => i.includes("xv_2"))).toBe(true);
  });

  it("does not flag narrowing, shrinking or unchanged drafts", () => {
    const enabled = policyView({
      policy: { ...policyView().policy, mode: "enabled", channels: ["web", "api"], allowedVersionIds: ["xv_1", "xv_2"] },
      effectiveMode: "enabled",
    });
    expect(summarizePolicyExpansion(enabled, draft({ mode: "shadow", channels: ["web"], allowedVersionIds: ["xv_1"] })).widening).toBe(false);
    expect(summarizePolicyExpansion(enabled, draft({ mode: "off", channels: [], allowedVersionIds: [] })).widening).toBe(false);
    const s = summarizePolicyExpansion(enabled, draft({ mode: "enabled", channels: ["web", "api"], allowedVersionIds: ["xv_1", "xv_2"] }));
    expect(s).toEqual({ widening: false, items: [] });
  });

  it("treats enabling a globally stopped policy as widening (effective mode is off)", () => {
    const stopped = policyView({
      policy: { ...policyView().policy, mode: "enabled", allowedVersionIds: ["xv_1"] },
      effectiveMode: "off",
      effectiveReason: "global_stop",
      globalStopEpoch: 2,
    });
    const s = summarizePolicyExpansion(stopped, draft({ mode: "enabled", channels: ["web"], allowedVersionIds: ["xv_1"] }));
    expect(s.widening).toBe(true);
    expect(policyIsGloballyStopped(stopped)).toBe(true);
    expect(policyEffectiveReasonText(stopped)).toBe("全局急停覆盖（停止纪元高于策略）");
  });

  it("reports off→shadow and shadow→enabled separately", () => {
    const off = policyView();
    expect(summarizePolicyExpansion(off, draft({ mode: "shadow" })).widening).toBe(true);
    const shadow = policyView({ policy: { ...policyView().policy, mode: "shadow" }, effectiveMode: "shadow" });
    expect(summarizePolicyExpansion(shadow, draft({ mode: "enabled" })).widening).toBe(true);
    expect(summarizePolicyExpansion(shadow, draft({ mode: "shadow" })).widening).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Chat: experience use gating
// ---------------------------------------------------------------------------

describe("experienceUseDisplay", () => {
  const view = (overrides: Partial<ExperienceUseView> = {}): ExperienceUseView => ({
    runId: "run_1",
    used: true,
    status: "sent",
    items: [{ title: "区分首次错误与错误率上升", useRef: "use_1", vote: null }],
    reasonCodes: ["selected"],
    ...overrides,
  });

  it("shows 本轮参考了 with titles only for used + sent", () => {
    const d = experienceUseDisplay(view());
    expect(d.showReference).toBe(true);
    expect(d.referenceLabel).toBe("本轮参考了：区分首次错误与错误率上升");
    expect(d.feedbackEnabled).toBe(true);
    expect(d.reasonLabels).toEqual(["匹配成功并已注入"]);
  });

  it("never claims usage for matched_only, shadow, none or sent-without-used", () => {
    for (const status of ["matched_only", "shadow", "none"] as const) {
      const d = experienceUseDisplay(view({ status, used: false, items: [] }));
      expect(d.showReference).toBe(false);
      expect(d.referenceLabel).toBeNull();
      expect(d.feedbackEnabled).toBe(false);
      expect(d.feedbackDisabledReason).toBeTruthy();
    }
    const inconsistent = experienceUseDisplay(view({ status: "sent", used: false }));
    expect(inconsistent.showReference).toBe(false);
    expect(inconsistent.unknown).toBe(true);
    expect(inconsistent.statusLabel).toBe("状态不确定");
  });

  it("marks unknown state as 状态不确定 and disables feedback", () => {
    const d = experienceUseDisplay(view({ status: "unknown", used: false, items: [] }));
    expect(d.unknown).toBe(true);
    expect(d.showReference).toBe(false);
    expect(d.statusLabel).toBe("状态不确定");
    expect(d.feedbackEnabled).toBe(false);
  });

  it("treats a missing view as unknown", () => {
    const d = experienceUseDisplay(null);
    expect(d.unknown).toBe(true);
    expect(d.showReference).toBe(false);
    expect(d.feedbackEnabled).toBe(false);
    expect(experienceUseDisplay(undefined).statusLabel).toBe("状态不确定");
  });

  it("translates reason codes to human-readable labels", () => {
    const d = experienceUseDisplay(view({ used: false, status: "matched_only", items: [], reasonCodes: ["low_score", "policy_off"] }));
    expect(d.reasonLabels).toEqual(["相关度不足", "场景经验策略已关闭"]);
  });
});

// ---------------------------------------------------------------------------
// Review ordering + draft parsing
// ---------------------------------------------------------------------------

describe("review workbench ordering", () => {
  it("prioritizes feedback-flagged pending reviews, then pending reviews, then testing", () => {
    const flagged = summary({
      id: "exp_flagged",
      status: "approved",
      active: null,
      working: versionSummary({ state: "pending_review", reasonCodes: ["feedback_conflict"] }),
    });
    const pending = summary({ id: "exp_pending", status: "approved", active: null, working: versionSummary({ state: "pending_review" }) });
    const testing = summary({ id: "exp_testing", status: "draft-combined", active: null, working: versionSummary({ state: "testing" }) });
    const draft = summary({ id: "exp_draft", status: "draft-combined", active: null, working: versionSummary({ state: "draft" }) });
    const live = summary({ id: "exp_live", status: "effective" });
    expect(reviewPriority(flagged)).toBe(0);
    expect(reviewPriority(pending)).toBe(1);
    expect(reviewPriority(testing)).toBe(2);
    expect(reviewPriority(live)).toBe(3);
    const ordered = selectReviewCandidates([testing, pending, live, draft, flagged]);
    expect(ordered.map((item) => item.id)).toEqual(["exp_flagged", "exp_pending", "exp_testing"]);
  });
});

describe("draft parsing", () => {
  const body = { title: "标题", when: "上线后", methodText: "第一步\n第二步", limitsText: "不要用于翻译", verify: "核对日志" };
  const match = {
    taskKinds: ["incident_attribution" as const],
    requiredGroupsText: "上线, 发布\n错误率, 报错",
    supportingTermsText: "回滚, 版本",
    excludedIntents: ["translate" as const],
    requiredCapabilitiesText: "read_incident_evidence",
    objectTermsText: "部署",
  };

  it("builds body + matchSpec from free-form fields", () => {
    const parsed = parseDraftFields(body, match);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.body).toEqual({ title: "标题", when: "上线后", method: ["第一步", "第二步"], limits: ["不要用于翻译"], verify: "核对日志" });
    expect(parsed.value.matchSpec).toEqual({
      taskKinds: ["incident_attribution"],
      requiredGroups: [["上线", "发布"], ["错误率", "报错"]],
      supportingTerms: ["回滚", "版本"],
      excludedIntents: ["translate"],
      requiredCapabilities: ["read_incident_evidence"],
      objectTerms: ["部署"],
    });
  });

  it("localizes errors to the failing field", () => {
    expect(parseDraftFields({ ...body, title: "" }, match)).toMatchObject({ ok: false, error: "请完整填写标题、适用条件、方法、限制与验证步骤。" });
    expect(parseDraftFields({ ...body, methodText: "1\n2\n3\n4\n5" }, match)).toMatchObject({ ok: false, error: "方法步骤需要 1–4 条。" });
    expect(parseDraftFields({ ...body, limitsText: "" }, match)).toMatchObject({ ok: false });
    expect(parseDraftFields(body, { ...match, requiredGroupsText: "" })).toMatchObject({ ok: false, error: "至少填写一组必要条件，每组至少一个词。" });
    expect(parseDraftFields(body, { ...match, taskKinds: [] })).toMatchObject({ ok: false, error: "至少选择一个任务类型。" });
    expect(parseDraftFields(body, { ...match, requiredCapabilitiesText: "Bad Cap" })).toMatchObject({ ok: false });
  });

  it("validates methodKey and factKey formats", () => {
    expect(validateDraftMethodKey("incident.first_error")).toBeNull();
    expect(validateDraftMethodKey("Bad Key")).not.toBeNull();
    expect(validateDraftMethodKey("a")).not.toBeNull();
    expect(validateFactKey("report.format")).toBeNull();
    expect(validateFactKey("Report")).not.toBeNull();
  });
});
