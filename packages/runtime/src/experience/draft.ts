// ---------------------------------------------------------------------------
// M8.2 E02 — draft creation from verified release evidence + manual drafts.
//
// draftFromRelease():
//   1. reads the release via the P03 EvidenceProvider (never throws; non
//      verified statuses reject with origin_not_current / evidence_stale /
//      evidence_unavailable / evidence_forbidden / not_convertible);
//   2. dedupes by scope + originReleaseId + sourceRevision + methodKey +
//      extractorVersion (content-free extraction record, persisted);
//   3. projects only whitelisted public facts (projectEvidenceForDraft);
//   4. builds a deterministic template draft (default) or performs ONE
//      authorized model pass through deps.modelDraft (never silently calls a
//      model; without it `draftMode:"model"` fails with model_draft_unavailable);
//   5. derives default matchSpec per family from the frozen lexicon (§9.2);
//   6. binds origin evidenceRef + resource/scenario_generation dependencyRefs;
//   7. creates or revises through ExperienceLifecycle (lifecycle computes and
//      stores reviewDraftForAnswerLeak on the draft; an answer_leak block
//      prevents calibration/eligibility).
// Same methodKey + different event → returns the existing version with
// mergeSuggested=true when content is unchanged, or creates a new version via
// revise() when the new evidence changes the draft content.
// ---------------------------------------------------------------------------
import {
  ExperienceBodySchema,
  MatchSpecSchema,
  type CreateExperienceFromReleaseInput,
  type CreateExperienceResponse,
  type DependencyRef,
  type EvidenceRef,
  type ExperienceAuthor,
  type ExperienceBody,
  type ExperienceFamily,
  type ExperienceVersion,
  type MatchSpec,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { EvidenceProvider, EvidenceReadResult, EvidenceScopeRef } from "./contracts.js";
import { projectEvidenceForDraft, type ProjectedDraftFacts } from "./projection.js";
import { canonicalJson, sha256Hex, type ExperienceStore } from "./store.js";
import type { ExperienceLifecycle, ExperienceScope, LifecycleResult } from "./lifecycle.js";
import type { EvidenceProviderWithResource } from "./evidence.js";

export const EXTRACTOR_VERSION = "m8-extractor-1";

export interface DraftDeps {
  store: ExperienceStore;
  lifecycle: ExperienceLifecycle;
  evidence: EvidenceProvider;
  now?: () => number;
  /**
   * Authorized single-pass model drafting. Receives ONLY the whitelisted
   * projection; must return a schema-valid body (and optional matchSpec).
   * Without it, draftMode "model" is rejected with `model_draft_unavailable`.
   */
  modelDraft?: ModelDraftFn;
  isolation?: boolean;
}

export type ModelDraftFn = (
  projection: ProjectedDraftFacts,
  ctx: { scope: ExperienceScope; family: ExperienceFamily; methodKey: string },
) => Promise<{ body: ExperienceBody; matchSpec?: MatchSpec }> | { body: ExperienceBody; matchSpec?: MatchSpec };

// ---------------------------------------------------------------------------
// Default match specs (terms must come from the lexicon in notes §9.2)
// ---------------------------------------------------------------------------

export function defaultMatchSpec(family: ExperienceFamily): MatchSpec {
  switch (family) {
    case "incident_attribution":
      return {
        taskKinds: ["incident_attribution"],
        requiredGroups: [
          ["上线", "发布", "部署", "回滚", "版本"],
          ["报错", "错误", "异常", "故障"],
        ],
        supportingTerms: ["时间窗", "请求量", "回退", "版本"],
        excludedIntents: ["rewrite", "translate", "no_attribution", "no_experience"],
        requiredCapabilities: ["read_incident_evidence"],
      };
    case "data_reconciliation":
      return {
        taskKinds: ["data_reconciliation"],
        requiredGroups: [
          ["对账", "核对", "差异", "合计", "求和"],
          ["口径", "数据", "报表", "汇总", "去重"],
        ],
        supportingTerms: ["多币种", "分页", "去重", "合计"],
        excludedIntents: ["rewrite", "translate", "no_experience"],
        requiredCapabilities: ["read_data_evidence"],
      };
    case "constraint_revision":
      return {
        taskKinds: ["constraint_revision"],
        requiredGroups: [
          ["改成", "换成", "改为", "调整为", "只保留"],
          ["筛选", "条件", "口径", "范围", "列表"],
        ],
        supportingTerms: ["上一轮", "刚才", "继续"],
        excludedIntents: ["rewrite", "translate", "no_experience"],
        requiredCapabilities: [],
      };
  }
}

// ---------------------------------------------------------------------------
// Deterministic template draft (no model call)
// ---------------------------------------------------------------------------

const METHOD_TITLES: Record<string, string> = {
  "compare.actual_deployments": "区分错误首次出现与错误率上升",
  "compare.deployments": "区分错误首次出现与错误率上升",
  "reconcile.by_scope": "核对数据口径与合计差异",
  "revise.constraints": "核对多轮条件变更后的范围",
};

const FAMILY_TITLES: Record<ExperienceFamily, string> = {
  incident_attribution: "核查现象与近期发布变更的关系",
  data_reconciliation: "核对数据口径与合计差异",
  constraint_revision: "核对多轮条件变更后的范围",
};

const FAMILY_WHEN: Record<ExperienceFamily, string> = {
  incident_attribution: "要判断某环境中的错误是否与发布或变更有关",
  data_reconciliation: "要核对多处数据口径或合计差异时",
  constraint_revision: "需求条件在多轮对话中发生变化时",
};

const FAMILY_METHOD: Record<ExperienceFamily, string[]> = {
  incident_attribution: [
    "核对环境、时区和实际部署版本",
    "在可比时间窗比较变更前后的错误和请求量",
    "列出仍能解释该现象的其他变更与前置错误",
  ],
  data_reconciliation: [
    "确认各处数据的统计口径、时间范围与去重规则",
    "分别核对合计与明细，并保留原始分母",
    "对差异列出可验证的假设并逐项排除",
  ],
  constraint_revision: [
    "列出当前仍然生效的条件与已变更的条件",
    "确认本轮改动影响的范围，不沿用已撤销条件",
    "只对受改动影响的部分重新核对",
  ],
};

const CHANGE_KIND_STEPS: Record<"added" | "removed" | "changed", string> = {
  added: "核查新增配置或文件是否影响该现象",
  removed: "核查已移除的配置或文件是否影响该现象",
  changed: "核查已修改的配置或文件与现象的时间关系",
};

const GENERIC_LIMITS = [
  "不能把上次结论当作本次事实",
  "缺少分母不能推断比例变化",
  "结论前先确认证据是否充分",
];

function clipCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("") : text;
}

/** Deterministic template body derived from the whitelisted projection. */
export function templateBody(facts: ProjectedDraftFacts, ctx: { family: ExperienceFamily; methodKey: string }): ExperienceBody {
  const title = METHOD_TITLES[ctx.methodKey] ?? FAMILY_TITLES[ctx.family];
  const when = FAMILY_WHEN[ctx.family];
  const method = [...FAMILY_METHOD[ctx.family]];
  const kinds: Array<"added" | "removed" | "changed"> = [];
  for (const change of facts.behaviorChanges) {
    if (!kinds.includes(change.changeKind)) kinds.push(change.changeKind);
  }
  for (const kind of kinds) {
    if (method.length >= 4) break;
    method.push(CHANGE_KIND_STEPS[kind]);
  }
  return {
    title: clipCodePoints(title, 60),
    when: clipCodePoints(when, 100),
    method: method.slice(0, 4).map((line) => clipCodePoints(line, 100)),
    limits: GENERIC_LIMITS.map((line) => clipCodePoints(line, 100)),
    verify: "结论需区分事实变化与证据不足",
  };
}

// ---------------------------------------------------------------------------
// Dedupe key + helpers
// ---------------------------------------------------------------------------

/** Dedupe key: scope + originReleaseId + sourceRevision + methodKey + extractorVersion. */
export function extractionKey(input: {
  scope: Pick<ExperienceScope, "workspaceId" | "scenarioId" | "scenarioGeneration">;
  originReleaseId: string;
  sourceRevision: string;
  methodKey: string;
  extractorVersion?: string;
}): string {
  return sha256Hex(
    canonicalJson({
      scope: `${input.scope.workspaceId}:${input.scope.scenarioId}:${input.scope.scenarioGeneration}`,
      originReleaseId: input.originReleaseId,
      sourceRevision: input.sourceRevision,
      methodKey: input.methodKey,
      extractorVersion: input.extractorVersion ?? EXTRACTOR_VERSION,
    }),
  );
}

function validateBody(body: unknown): ExperienceBody {
  const parsed = ExperienceBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new RuntimeError("INVALID_COMMAND", `经验正文不符合 schema：${parsed.error.issues[0]?.message ?? "invalid"}`, {
      reasonCode: "invalid_body",
    });
  }
  return parsed.data;
}

function validateSpec(spec: unknown): MatchSpec {
  const parsed = MatchSpecSchema.safeParse(spec);
  if (!parsed.success) {
    throw new RuntimeError("INVALID_COMMAND", `匹配条件不符合 schema：${parsed.error.issues[0]?.message ?? "invalid"}`, {
      reasonCode: "invalid_match_spec",
    });
  }
  return parsed.data;
}

function evidenceError(read: EvidenceReadResult): RuntimeError {
  if (read.status === "forbidden") {
    return new RuntimeError("FORBIDDEN", "无权使用该来源作为经验证据", {
      reasonCode: "evidence_forbidden",
      nextAction: "review_source",
    });
  }
  if (read.status === "stale") {
    const reasonCode =
      read.reasonCode === "origin_rolled_back" || read.reasonCode === "origin_superseded"
        ? "origin_not_current"
        : "evidence_stale";
    return new RuntimeError("CONFLICT", "来源当前不再是有效证据", { reasonCode, nextAction: "review_source" });
  }
  if (read.reasonCode === "not_convertible") {
    return new RuntimeError("INVALID_COMMAND", "来源不能转化为方法卡", {
      reasonCode: "not_convertible",
      nextAction: "choose_other_source",
    });
  }
  return new RuntimeError("UNAVAILABLE", "来源证据当前不可用", {
    reasonCode: "evidence_unavailable",
    retryable: true,
    nextAction: "review_source",
  });
}

function dedupeRefs<T extends { kind: string; key?: string; id?: string; revision?: string; role?: string }>(refs: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const ref of refs) {
    const key = canonicalJson(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

// ---------------------------------------------------------------------------
// draftFromRelease
// ---------------------------------------------------------------------------

export async function draftFromRelease(
  deps: DraftDeps,
  scope: ExperienceScope & { channel?: "web" | "api" },
  input: CreateExperienceFromReleaseInput,
  actor: ExperienceAuthor,
): Promise<CreateExperienceResponse> {
  const now = (deps.now ?? deps.store.now)();
  const evidenceScope: EvidenceScopeRef = {
    workspaceId: scope.workspaceId,
    scenarioId: scope.scenarioId,
    scenarioGeneration: scope.scenarioGeneration,
    channel: scope.channel ?? "web",
  };

  // 1. Evidence read via the P03 port.
  let read: EvidenceReadResult;
  try {
    read = await deps.evidence.read({ kind: "release", id: input.releaseId }, evidenceScope);
  } catch {
    read = { status: "unavailable", source: null, reasonCode: "reader_error" };
  }
  if (read.status !== "verified" || !read.source) throw evidenceError(read);
  const source = read.source;

  // 2. Dedupe: scope + originReleaseId + sourceRevision + methodKey + extractorVersion.
  const key = extractionKey({
    scope,
    originReleaseId: input.releaseId,
    sourceRevision: source.revision,
    methodKey: input.methodKey,
  });
  const existingExtraction = deps.store.readExtraction(key);
  if (existingExtraction && deps.store.versionExists(existingExtraction.experienceId, existingExtraction.versionId)) {
    return {
      experienceId: existingExtraction.experienceId,
      versionId: existingExtraction.versionId,
      digest: existingExtraction.digest,
      deduplicated: true,
      mergeSuggested: existingExtraction.mergeSuggested,
    };
  }

  // 3. Whitelist projection of the verified source.
  const projection = projectEvidenceForDraft(source);
  if (projection.behaviorChanges.length === 0 && projection.checkCategories.length === 0) {
    throw new RuntimeError("INVALID_COMMAND", "来源缺少可公开的行为变化，不能转化为方法卡", {
      reasonCode: "not_convertible",
      nextAction: "complete_manually",
    });
  }

  // 4. Template or one authorized model pass. Admin-provided body/matchSpec override.
  const mode = input.draftMode ?? "template";
  let generated: { body: ExperienceBody; matchSpec?: MatchSpec };
  if (mode === "model") {
    if (!deps.modelDraft) {
      throw new RuntimeError("INVALID_COMMAND", "模型草拟未授权或不可用，请使用模板编辑", {
        reasonCode: "model_draft_unavailable",
        nextAction: "use_template",
      });
    }
    const draft = await deps.modelDraft(projection, { scope: { workspaceId: scope.workspaceId, scenarioId: scope.scenarioId, scenarioGeneration: scope.scenarioGeneration }, family: input.family, methodKey: input.methodKey });
    generated = {
      body: validateBody(draft.body),
      ...(draft.matchSpec !== undefined ? { matchSpec: validateSpec(draft.matchSpec) } : {}),
    };
  } else {
    generated = { body: templateBody(projection, { family: input.family, methodKey: input.methodKey }) };
  }
  const body = input.body !== undefined ? validateBody(input.body) : generated.body;
  const matchSpec =
    input.matchSpec !== undefined ? validateSpec(input.matchSpec) : generated.matchSpec ?? defaultMatchSpec(input.family);
  const expiresAt = input.expiresAt ?? null;

  // 5. Evidence ref (origin) + dependency refs (resource + scenario generation).
  const originRef: EvidenceRef = {
    kind: "release",
    id: source.id,
    revision: source.revision,
    role: "origin",
    eventFamilyId: source.eventFamilyId,
    scopeRef: `${scope.scenarioId}:${scope.scenarioGeneration}`,
    verifiedAt: source.verifiedAt,
    grantRef: source.grantRef,
  };
  const resourceAware = deps.evidence as Partial<EvidenceProviderWithResource>;
  const resourceKey = typeof resourceAware.resourceKey === "function" ? resourceAware.resourceKey({ kind: "release", id: source.id, revision: source.revision }) : null;
  const dependencyRefs: DependencyRef[] = [];
  if (source.dependencySnapshot.resourceGeneration) {
    dependencyRefs.push({
      kind: "resource",
      key: resourceKey ?? `release:${source.id}`,
      expectedGeneration: source.dependencySnapshot.resourceGeneration,
      expectedDigest: source.dependencySnapshot.resourceDigest ?? null,
    });
  }
  dependencyRefs.push({
    kind: "scenario_generation",
    key: `${scope.scenarioId}:${scope.scenarioGeneration}`,
    expectedGeneration: scope.scenarioGeneration,
    expectedDigest: null,
  });

  // 6. Aggregate lookup by methodKey (unique per scenario generation).
  const manifest = deps.store.loadManifest(scope.scenarioGeneration);
  const existing = manifest
    ? Object.values(manifest.experiences).find((e) => e.methodKey === input.methodKey) ?? null
    : null;

  if (existing) {
    const currentVersionId = existing.workingVersionId ?? existing.activeVersionId;
    const currentReview = currentVersionId ? existing.versions[currentVersionId] : undefined;
    const currentVersion = currentVersionId ? deps.store.readVersion(existing.id, currentVersionId) : null;
    if (currentVersionId && currentReview && currentVersion) {
      const sameContent = canonicalJson({ body, matchSpec }) === canonicalJson({ body: currentVersion.body, matchSpec: currentVersion.matchSpec });
      if (sameContent) {
        // Different event, same method content: suggest appending evidence to the original instead of duplicating.
        deps.store.writeExtraction(key, {
          schemaVersion: 1,
          key,
          workspaceId: scope.workspaceId,
          scenarioId: scope.scenarioId,
          scenarioGeneration: scope.scenarioGeneration,
          originReleaseId: input.releaseId,
          sourceRevision: source.revision,
          methodKey: input.methodKey,
          extractorVersion: EXTRACTOR_VERSION,
          experienceId: existing.id,
          versionId: currentVersionId,
          digest: currentReview.digest,
          mergeSuggested: true,
          createdAt: now,
        });
        return {
          experienceId: existing.id,
          versionId: currentVersionId,
          digest: currentReview.digest,
          deduplicated: false,
          mergeSuggested: true,
        };
      }
      // New evidence changes the draft content: revise into a new draft version.
      const lifecycleResult: LifecycleResult = await deps.lifecycle.revise(scope, existing.id, {
        requestId: input.requestId,
        expectedRevision: existing.revision,
        parentVersionId: currentVersionId,
        parentDigest: currentReview.digest,
        body,
        matchSpec,
        evidenceRefs: dedupeRefs([...currentVersion.evidenceRefs, originRef]),
        dependencyRefs: dedupeRefs([...currentVersion.dependencyRefs, ...dependencyRefs]),
        expiresAt,
        author: actor,
      });
      deps.store.writeExtraction(key, {
        schemaVersion: 1,
        key,
        workspaceId: scope.workspaceId,
        scenarioId: scope.scenarioId,
        scenarioGeneration: scope.scenarioGeneration,
        originReleaseId: input.releaseId,
        sourceRevision: source.revision,
        methodKey: input.methodKey,
        extractorVersion: EXTRACTOR_VERSION,
        experienceId: lifecycleResult.experienceId,
        versionId: lifecycleResult.versionId,
        digest: lifecycleResult.digest,
        mergeSuggested: false,
        createdAt: now,
      });
      return {
        experienceId: lifecycleResult.experienceId,
        versionId: lifecycleResult.versionId,
        digest: lifecycleResult.digest,
        deduplicated: false,
        mergeSuggested: false,
      };
    }
  }

  // 7. Create a new aggregate draft.
  const created: LifecycleResult = await deps.lifecycle.createExperience(scope, {
    requestId: input.requestId,
    family: input.family,
    methodKey: input.methodKey,
    body,
    matchSpec,
    evidenceRefs: [originRef],
    dependencyRefs,
    expiresAt,
    author: actor,
  });
  deps.store.writeExtraction(key, {
    schemaVersion: 1,
    key,
    workspaceId: scope.workspaceId,
    scenarioId: scope.scenarioId,
    scenarioGeneration: scope.scenarioGeneration,
    originReleaseId: input.releaseId,
    sourceRevision: source.revision,
    methodKey: input.methodKey,
    extractorVersion: EXTRACTOR_VERSION,
    experienceId: created.experienceId,
    versionId: created.versionId,
    digest: created.digest,
    mergeSuggested: false,
    createdAt: now,
  });
  return {
    experienceId: created.experienceId,
    versionId: created.versionId,
    digest: created.digest,
    deduplicated: false,
    mergeSuggested: false,
  };
}

// ---------------------------------------------------------------------------
// Manual drafts (admin-authored; evidence may be empty at draft time)
// ---------------------------------------------------------------------------

export interface ManualDraftDeps {
  store: ExperienceStore;
  lifecycle: ExperienceLifecycle;
  now?: () => number;
}

export interface ManualDraftInput {
  requestId: string;
  family: ExperienceFamily;
  methodKey: string;
  body: ExperienceBody;
  matchSpec: MatchSpec;
  evidenceRefs?: EvidenceRef[];
  dependencyRefs?: DependencyRef[];
  expiresAt?: number | null;
  /** When revising an existing aggregate: parent version + expected aggregate revision. */
  parentVersionId?: string;
  parentDigest?: string;
  expectedRevision?: number;
}

/**
 * Admin-authored draft. Missing evidence is allowed at draft time (it blocks
 * eligibility/calibration-to-eligible later, never saving the draft).
 */
export async function createManualDraft(
  deps: ManualDraftDeps,
  scope: ExperienceScope,
  input: ManualDraftInput,
  actor: ExperienceAuthor,
): Promise<CreateExperienceResponse> {
  const body = validateBody(input.body);
  const matchSpec = validateSpec(input.matchSpec);
  const manifest = deps.store.loadManifest(scope.scenarioGeneration);
  const existing = manifest
    ? Object.values(manifest.experiences).find((e) => e.methodKey === input.methodKey) ?? null
    : null;

  if (existing && input.parentVersionId) {
    const parentReview = existing.versions[input.parentVersionId];
    const parentDigest = input.parentDigest ?? parentReview?.digest;
    if (!parentReview || !parentDigest) {
      throw new RuntimeError("NOT_FOUND", `父版本不存在：${input.parentVersionId}`);
    }
    const result = await deps.lifecycle.revise(scope, existing.id, {
      requestId: input.requestId,
      expectedRevision: input.expectedRevision ?? existing.revision,
      parentVersionId: input.parentVersionId,
      parentDigest,
      body,
      matchSpec,
      evidenceRefs: input.evidenceRefs ?? [],
      dependencyRefs: input.dependencyRefs ?? [],
      expiresAt: input.expiresAt ?? null,
      author: actor,
    });
    return {
      experienceId: result.experienceId,
      versionId: result.versionId,
      digest: result.digest,
      deduplicated: false,
      mergeSuggested: false,
    };
  }

  const result = await deps.lifecycle.createExperience(scope, {
    requestId: input.requestId,
    family: input.family,
    methodKey: input.methodKey,
    body,
    matchSpec,
    evidenceRefs: input.evidenceRefs ?? [],
    dependencyRefs: input.dependencyRefs ?? [],
    expiresAt: input.expiresAt ?? null,
    author: actor,
  });
  return {
    experienceId: result.experienceId,
    versionId: result.versionId,
    digest: result.digest,
    deduplicated: false,
    mergeSuggested: false,
  };
}
