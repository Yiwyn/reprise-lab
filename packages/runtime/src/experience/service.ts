// ---------------------------------------------------------------------------
// M8 service layer (integration of K/E/C/F modules into the Runtime).
//
// Responsibilities:
//  - admin ordinary-memory commands delegated to MemoryStore (K01/K02)
//  - experience workbench commands over ExperienceLifecycle + stores (E01–E04)
//  - evidence reading over M7 releases (P03)
//  - kernel experience hooks: prepare (C01/C02) + delivery bookkeeping (C04)
//  - paired experiments (C03) executed through the kernel's isolated runner
//  - scenario policy + stop-all (C04), exposure/use/feedback/preference
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  CalibrateExperienceInput,
  CalibrationResult,
  CreateExperienceFromReleaseInput,
  CreateExperienceInput,
  CreateExperienceResponse,
  CreateMemoryInput,
  EvidenceRef,
  Experience,
  ExperienceBody,
  ExperienceDecisionAction,
  ExperienceDecisionInput,
  ExperienceDetailView,
  ExperienceList,
  ExperienceListQuery,
  ExperiencePolicyView,
  ExperiencePreferenceInput,
  ExperiencePreviewItem,
  ExperiencePreviewResult,
  ExperienceSummary,
  ExperienceUseView,
  ExperienceVersion,
  ExperienceVersionState,
  ExperienceVersionSummary,
  ExperienceVersionView,
  ExperienceVote,
  ExperimentCancelInput,
  ExperimentPair,
  ExperimentReceipt,
  ExperimentSpec,
  ExperimentView,
  GlobalStopView,
  MemoryAdminDetail,
  MemoryAdminList,
  MemoryAdminSummary,
  MemoryEditInput,
  MemoryEffectiveItem,
  MemoryEffectiveView,
  MemoryGovernInput,
  MemoryImpactInput,
  MemoryImpactPreview,
  MemoryInheritInput,
  MemoryListQuery,
  MemoryPauseInput,
  MemoryPromptItem,
  MemoryRecord,
  MemoryRemoveInput,
  MemoryRenewInput,
  MemoryReplaceInput,
  MemoryResumeInput,
  PreviewExperienceInput,
  PurgeExperienceInput,
  PurgePreview,
  PurgeResult,
  PutExperiencePolicyInput,
  ReviseExperienceInput,
  Review,
  StartExperimentInput,
  StopAllExperiencesInput,
  ExperienceFeedbackInput,
  ExperimentKind,
} from "@reprise-lab/protocol";

import { RuntimeError } from "../errors.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult, KernelExperiencePrepared, KernelExperiencePrepareInput, KernelExperienceDeliveredInfo } from "../kernel/sdk.js";
import { memoryContentDigest, type MemoryStore } from "../memory/store.js";
import type { MemoryScopeRef } from "../memory/lifecycle.js";
import type { ScenarioBindingStore } from "../scenarios/bindings.js";
import type { ScenarioStore } from "../scenarios/store.js";
import type { VersionService } from "../evals/version-service.js";
import type { EvalStore } from "../evals/store.js";
import { resourceKeyString, createEvidenceProvider, createVersionServiceEvidenceReader, type EvidenceProviderWithResource } from "./evidence.js";
import { ExperienceStore, canonicalJson, sha256Hex, type ScenarioManifest, type ManifestExperience } from "./store.js";
import { ExperienceLifecycle, type ExperienceScope, type LifecycleResult } from "./lifecycle.js";
import { createManualDraft, draftFromRelease } from "./draft.js";
import { calibrateVersion, persistCalibration } from "./calibrate.js";
import { reviewDraftForAnswerLeak } from "./projection.js";
import {
  evaluateApproval,
  evaluateTestingEligibility,
  type ApprovalConflictCandidate,
  type EvidenceStatusEntry,
} from "./eligibility.js";
import {
  RevocationManager,
  previewPurgeExperience,
  purgeExperience,
  type VersionValidity,
} from "./revoke.js";
import { selectExperiences } from "./match.js";
import { resolveScenarioCapabilities } from "./capabilities.js";
import {
  estimateTokensUpperBound,
  experienceBudget,
  renderExperienceBlockForBudget,
  renderMemoryBlock,
} from "./context.js";
import {
  M8_RANK_VERSION,
  M8_RULE_VERSION,
  type ExperienceCandidate,
  type RecallInput,
  type RecallPolicySnapshot,
  type ResolvedScope,
} from "./contracts.js";
import { PolicyStore, atomicWriteJson, type PolicyCostEstimate } from "./policy.js";
import { ExposureStore } from "./exposure.js";
import {
  computeConfigDigest,
  createExperimentSpec,
  defaultSuccessCriteria,
  experimentDatasetDigest,
  generateExperimentId,
  loadExperimentDataset,
  runExperiment,
  verifyReceipt,
  type ExperimentDataset,
  type ExperimentDriver,
} from "./experiment.js";
import { blindGrade } from "./grading.js";

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ExperienceServiceDeps {
  agentHome: string;
  workspaceId: string;
  workspace: string;
  datasetsDir?: string;
  now?: () => number;
  isolation: boolean;
  memory: MemoryStore;
  bindings: ScenarioBindingStore;
  scenarios: ScenarioStore;
  versions: VersionService;
  evalStore: EvalStore;
  kernel: { runIsolated(input: KernelIsolatedRunInput): Promise<KernelIsolatedRunResult> };
  /** Server-resolved session scope (never inferred from user text). */
  resolveSessionScope(sessionId: string): ResolvedScope;
  sessionExists(sessionId: string): boolean | Promise<boolean>;
  /** True when the current run consumed a "next turn don't use" preference. */
  shouldSkipExperience(sessionId: string, runId: string): boolean;
  currentMcpServerNames(): string[];
  defaultModelRef(): string | null;
  modelParamsDigest(modelRef: string | null): string;
  authorizedReviewers?: string[];
  onInvalidate?: (info: { workspaceId: string; scenarioGeneration: string }) => void;
}

// ---------------------------------------------------------------------------
// Persisted experiment record (M8 service-level view + pairs + receipt)
// ---------------------------------------------------------------------------

interface ExperimentRecordFile {
  schemaVersion: 1;
  view: ExperimentView;
  spec: ExperimentSpec;
  datasetId: string;
  plannedPairs: number;
  pairs: ExperimentPair[];
  receipt: ExperimentReceipt | null;
  reviewerRef: string | null;
  datasetVersion: string;
  datasetDigest: string;
}

interface PreparedBlockInfo {
  sessionId: string;
  runId: string;
  ordinal: number;
  experienceId: string;
  versionId: string;
  methodKey: string;
  addedTokens: number;
  elapsedMs: number;
  ruleVersion: string;
}

const ADMIN_ACTOR = { role: "admin" as const, id: "admin" };
const SYSTEM_ACTOR = { role: "system" as const, id: "m8-service" };
const EXPERIENCE_PREPARE_LIMIT_MS = 50;
const DEFAULT_PER_REQUEST_BUDGET = 384;
const EXPERIMENT_ACTIVE_STATUSES = new Set(["queued", "running"]);

function nowMs(now: () => number): number {
  return now();
}

function asRuntimeError(err: unknown): RuntimeError {
  if (err instanceof RuntimeError) return err;
  return new RuntimeError("INTERNAL", err instanceof Error ? err.message : String(err));
}

// ---------------------------------------------------------------------------
// ExperienceService
// ---------------------------------------------------------------------------

export class ExperienceService {
  readonly store: ExperienceStore;
  readonly lifecycle: ExperienceLifecycle;
  readonly policy: PolicyStore;
  readonly exposure: ExposureStore;
  readonly revocations: RevocationManager;
  readonly evidence: EvidenceProviderWithResource;

  private readonly deps: ExperienceServiceDeps;
  private readonly now: () => number;
  private readonly experimentsDir: string;
  private readonly sandboxRoot: string;
  private readonly jobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly preparedBlocks = new Map<string, PreparedBlockInfo>();
  private readonly runLocks = new Map<string, string>();
  private readonly receiptsFile: string;
  private commandReceipts: Record<string, { payloadDigest: string; result: unknown }> = {};
  private readonly purgePreviews = new Map<string, { experienceId: string; targetsKey: string; expiresAt: number }>();

  constructor(deps: ExperienceServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    const now = this.now;
    this.store = new ExperienceStore({
      agentHome: deps.agentHome,
      workspaceId: deps.workspaceId,
      now,
      isolationMode: deps.isolation,
    });
    this.lifecycle = new ExperienceLifecycle({ store: this.store, now });
    const versionsDir = path.join(this.store.experienceRoot, "experiments");
    this.experimentsDir = versionsDir;
    this.sandboxRoot = path.join(this.store.experienceRoot, "experiment-sandboxes");
    this.receiptsFile = path.join(this.store.experienceRoot, "service-command-receipts.json");

    this.policy = new PolicyStore({
      agentHome: deps.agentHome,
      workspaceId: deps.workspaceId,
      now,
      estimate: (versionIds) => this.estimatePolicyCost(versionIds),
    });
    this.exposure = new ExposureStore({
      agentHome: deps.agentHome,
      workspaceId: deps.workspaceId,
      now,
      titleLookup: (versionId) => this.titleForVersion(versionId),
    });
    this.revocations = new RevocationManager({
      store: this.store,
      lifecycle: this.lifecycle,
      now,
      ...(deps.onInvalidate ? { onInvalidate: deps.onInvalidate } : {}),
    });
    const reader = createVersionServiceEvidenceReader({
      versions: deps.versions,
      evals: deps.evalStore,
      authorize: (_scope, snapshot) => {
        const workspaceOk = snapshot.workspaceId === null || snapshot.workspaceId === deps.workspaceId;
        return {
          authorized: workspaceOk,
          grantRef: workspaceOk ? (deps.isolation ? "m8-isolated-local" : "m8-local-admin") : null,
          validUntil: null,
        };
      },
    });
    this.evidence = createEvidenceProvider(reader, { now });
  }

  async init(): Promise<void> {
    this.store.init();
    try {
      await this.revocations.replayOnRestore();
    } catch {
      // Fail closed: corrupt replay lists must not crash startup; cards stay excluded by validity checks.
    }
    try {
      if (existsSync(this.receiptsFile)) {
        const parsed = JSON.parse(readFileSync(this.receiptsFile, "utf8")) as Record<string, { payloadDigest: string; result: unknown }>;
        if (parsed && typeof parsed === "object") this.commandReceipts = parsed;
      }
    } catch {
      this.commandReceipts = {};
    }
  }

  // =========================================================================
  // Scope helpers
  // =========================================================================

  private requireScenario(scenarioId: string): { id: string; createdAt: number; model: string | null; scenario: ReturnType<ScenarioStore["get"]> } {
    const scenario = this.deps.scenarios.get(scenarioId);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${scenarioId}`, { reasonCode: "scenario_not_found" });
    return { id: scenarioId, createdAt: scenario.createdAt, model: scenario.model, scenario };
  }

  /** Resolve (and lazily bind) the M8 scenario generation for a scenario id. */
  scenarioGeneration(scenarioId: string): string {
    const scenario = this.requireScenario(scenarioId);
    const current = this.deps.bindings.current(scenarioId);
    if (current) return current;
    return this.deps.bindings.ensure(scenarioId, scenario.createdAt).generation;
  }

  private scopeForScenario(scenarioId: string): ExperienceScope {
    return { workspaceId: this.deps.workspaceId, scenarioId, scenarioGeneration: this.scenarioGeneration(scenarioId) };
  }

  private findExperience(experienceId: string): { scope: ExperienceScope; manifest: ScenarioManifest; exp: ManifestExperience } {
    for (const manifest of this.store.listManifests(this.deps.workspaceId)) {
      const exp = manifest.experiences[experienceId];
      if (exp) {
        return {
          scope: { workspaceId: manifest.workspaceId, scenarioId: manifest.scenarioId, scenarioGeneration: manifest.scenarioGeneration },
          manifest,
          exp,
        };
      }
    }
    throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`, { reasonCode: "experience_not_found" });
  }

  private titleForVersion(versionId: string): string | null {
    for (const manifest of this.store.listManifests(this.deps.workspaceId)) {
      for (const exp of Object.values(manifest.experiences)) {
        if (exp.versions[versionId]) {
          const version = this.store.readVersion(exp.id, versionId);
          return version?.body.title ?? null;
        }
      }
    }
    return null;
  }

  // =========================================================================
  // Memory admin (K01/K02) — delegated to MemoryStore
  // =========================================================================

  listMemories(query: MemoryListQuery): MemoryAdminList {
    return this.deps.memory.list(query);
  }

  getMemory(id: string): MemoryAdminDetail {
    return this.deps.memory.getDetail(id);
  }

  getEffectiveMemory(scenarioId: string | null): MemoryEffectiveView {
    if (scenarioId === null) return this.deps.memory.effectiveView(null, null);
    const generation = this.scenarioGeneration(scenarioId);
    return this.deps.memory.effectiveView(scenarioId, generation);
  }

  createMemory(input: CreateMemoryInput): MemoryAdminDetail {
    const scenarioGeneration = input.scope === "scenario" ? this.scenarioGeneration(input.scenarioId as string) : null;
    return this.deps.memory.create(input, { id: ADMIN_ACTOR.id }, { scenarioGeneration, source: "user" });
  }

  previewMemoryImpact(id: string | null, input: MemoryImpactInput): MemoryImpactPreview {
    return this.deps.memory.previewImpact(id, input, { id: ADMIN_ACTOR.id });
  }

  editMemory(id: string, input: MemoryEditInput): MemoryAdminDetail {
    return this.deps.memory.edit(id, input, { id: ADMIN_ACTOR.id });
  }

  governMemory(id: string, input: MemoryGovernInput): MemoryAdminDetail {
    return this.deps.memory.govern(id, input, { id: ADMIN_ACTOR.id });
  }

  pauseMemory(id: string, input: MemoryPauseInput): MemoryAdminDetail {
    return this.deps.memory.pause(id, input, { id: ADMIN_ACTOR.id });
  }

  resumeMemory(id: string, input: MemoryResumeInput): MemoryAdminDetail {
    return this.deps.memory.resume(id, input, { id: ADMIN_ACTOR.id });
  }

  replaceMemory(id: string, input: MemoryReplaceInput): MemoryAdminDetail {
    return this.deps.memory.replace(id, input, { id: ADMIN_ACTOR.id }).record;
  }

  renewMemory(id: string, input: MemoryRenewInput): MemoryAdminDetail {
    return this.deps.memory.renew(id, input, { id: ADMIN_ACTOR.id });
  }

  inheritMemory(id: string, input: MemoryInheritInput): { removedId: string; visibleAfter: MemoryEffectiveItem | null } {
    return this.deps.memory.inherit(id, input, { id: ADMIN_ACTOR.id });
  }

  removeMemory(id: string, input: MemoryRemoveInput): { ok: true } {
    this.deps.memory.remove(id, input, { id: ADMIN_ACTOR.id });
    return { ok: true };
  }

  // =========================================================================
  // Experience workbench (E01–E04)
  // =========================================================================

  private evidenceScopeFor(scope: ExperienceScope, channel: "web" | "api" = "web") {
    return { workspaceId: scope.workspaceId, scenarioId: scope.scenarioId, scenarioGeneration: scope.scenarioGeneration, channel };
  }

  private policyViewFor(scope: ExperienceScope): ExperiencePolicyView {
    const existing = this.policy.getPolicyView(scope.scenarioGeneration, this.now());
    if (existing) return existing;
    const stop = this.policy.getGlobalStop();
    const now = this.now();
    const policy = {
      workspaceId: scope.workspaceId,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
      revision: 0,
      generation: 0,
      mode: "off" as const,
      channels: [] as Array<"web" | "api">,
      allowedVersionIds: [] as string[],
      perRequestBudget: DEFAULT_PER_REQUEST_BUDGET,
      stopEpoch: stop.epoch,
      validUntil: null,
      retentionDays: 14,
      grantRef: null,
      updatedAt: now,
    };
    return {
      policy,
      effectiveMode: "off",
      effectiveReason: "policy_off",
      globalStopEpoch: stop.epoch,
      estimatedTokens: 0,
      estimatedCodePoints: 0,
    };
  }

  private estimatePolicyCost(versionIds: string[]): PolicyCostEstimate {
    let tokens = 0;
    let codePoints = 0;
    for (const versionId of versionIds) {
      const title = this.titleForVersion(versionId);
      if (title === null) continue;
      for (const manifest of this.store.listManifests(this.deps.workspaceId)) {
        for (const exp of Object.values(manifest.experiences)) {
          if (!exp.versions[versionId]) continue;
          const version = this.store.readVersion(exp.id, versionId);
          if (!version) continue;
          const rendered = renderExperienceBlockForBudget(version.body, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
          if (rendered.ok) {
            codePoints += rendered.codePoints;
            tokens += estimateTokensUpperBound(rendered.text);
          }
        }
      }
    }
    return { tokens, codePoints };
  }

  private async enrichSummary(scope: ExperienceScope, manifest: ScenarioManifest, summary: ExperienceSummary): Promise<ExperienceSummary> {
    const exp = manifest.experiences[summary.id];
    if (!exp) return summary;
    const eff = this.policy.effectivePolicy(scope.scenarioGeneration, this.now());
    const activeReview = exp.activeVersionId ? exp.versions[exp.activeVersionId] : null;
    const workingReview = exp.workingVersionId ? exp.versions[exp.workingVersionId] : null;
    const focusVersionId = exp.workingVersionId ?? exp.activeVersionId ?? null;
    const lastUsedAt = focusVersionId ? this.exposure.lastUsedAt(focusVersionId) : null;
    let acceptedCount = 0;
    let rejectedCount = 0;
    for (const review of Object.values(exp.versions)) {
      if (review.state === "active" || review.state === "paused") acceptedCount += 1;
      if (review.state === "rejected") rejectedCount += 1;
    }
    let status = summary.status;
    if (activeReview && activeReview.state === "active" && exp.activeVersionId) {
      const whitelisted = Boolean(eff.policy && eff.policy.allowedVersionIds.includes(exp.activeVersionId));
      if (eff.effectiveMode === "enabled" && whitelisted) status = "effective";
      else if (eff.effectiveMode === "shadow" && whitelisted) status = "observed";
      else status = "approved";
    } else if (activeReview && activeReview.state === "paused") {
      status = "paused";
    } else if (activeReview && activeReview.state !== "superseded") {
      status = activeReview.state;
    } else if (workingReview) {
      status = workingReview.state;
    } else if (activeReview) {
      status = activeReview.state;
    } else {
      status = "draft-combined";
    }
    const versions = Object.values(exp.versions);
    let lastVerifiedAt: number | null = summary.lastVerifiedAt ?? null;
    for (const review of versions) {
      const cal = review.calibrationRef ? this.store.getCalibration(review.calibrationRef) : null;
      if (cal) lastVerifiedAt = Math.max(lastVerifiedAt ?? 0, 0);
      if (review.state === "active" || review.state === "pending_review") {
        const experiment = this.findExperimentRecordByVersion(exp.id, review.versionId);
        if (experiment?.receipt) lastVerifiedAt = Math.max(lastVerifiedAt ?? 0, experiment.receipt.issuedAt);
      }
    }
    return {
      ...summary,
      scenarioId: manifest.scenarioId,
      scenarioGeneration: manifest.scenarioGeneration,
      status,
      lastUsedAt,
      policyMode: eff.effectiveMode,
      acceptedCount,
      rejectedCount,
      lastVerifiedAt,
    };
  }

  async listExperiences(query: ExperienceListQuery): Promise<ExperienceList> {
    const manifests = query.scenarioId
      ? (() => {
          const generation = this.scenarioGeneration(query.scenarioId);
          const manifest = this.store.loadManifest(generation);
          return manifest ? [manifest] : [];
        })()
      : this.store.listManifests(this.deps.workspaceId);
    const all: ExperienceSummary[] = [];
    for (const manifest of manifests) {
      const scope: ExperienceScope = {
        workspaceId: manifest.workspaceId,
        scenarioId: manifest.scenarioId,
        scenarioGeneration: manifest.scenarioGeneration,
      };
      const items = await this.lifecycle.listExperiences(
        { workspaceId: manifest.workspaceId, scenarioGeneration: manifest.scenarioGeneration },
        {
          scenarioId: manifest.scenarioId,
          ...(query.state ? { state: query.state } : {}),
          ...(query.methodKey ? { methodKey: query.methodKey } : {}),
          limit: 100,
        },
      );
      for (const item of items) all.push(await this.enrichSummary(scope, manifest, item));
    }
    all.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    let start = 0;
    if (query.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8")) as { updatedAt?: number; id?: string };
        if (typeof decoded.updatedAt === "number" && typeof decoded.id === "string") {
          const idx = all.findIndex((i) => i.updatedAt < (decoded.updatedAt as number) || (i.updatedAt === decoded.updatedAt && i.id > (decoded.id as string)));
          start = idx < 0 ? all.length : idx;
        }
      } catch {
        start = 0;
      }
    }
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 20)));
    const page = all.slice(start, start + limit);
    const nextCursor =
      start + limit < all.length && page.length > 0
        ? Buffer.from(JSON.stringify({ updatedAt: page[page.length - 1]!.updatedAt, id: page[page.length - 1]!.id }), "utf8").toString("base64url")
        : null;
    return { items: page, nextCursor };
  }

  private findExperimentRecordByVersion(experienceId: string, versionId: string): ExperimentRecordFile | null {
    const records = this.listExperimentRecords().filter((r) => r.spec.experienceId === experienceId && r.spec.versionId === versionId);
    records.sort((a, b) => (b.receipt?.issuedAt ?? b.spec.createdAt) - (a.receipt?.issuedAt ?? a.spec.createdAt));
    return records[0] ?? null;
  }

  private findExperimentRecordByReceipt(receiptId: string): ExperimentRecordFile | null {
    return this.listExperimentRecords().find((r) => r.receipt?.receiptId === receiptId) ?? null;
  }

  private findExperimentRecordByExperimentId(experimentId: string): ExperimentRecordFile | null {
    for (const r of this.listExperimentRecords()) {
      if (r.spec.experimentId === experimentId) return r;
    }
    return null;
  }

  private listExperimentRecords(): ExperimentRecordFile[] {
    if (!existsSync(this.experimentsDir)) return [];
    const out: ExperimentRecordFile[] = [];
    for (const name of readdirSync(this.experimentsDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(this.experimentsDir, name), "utf8")) as ExperimentRecordFile;
        if (parsed && parsed.schemaVersion === 1 && parsed.view && parsed.spec) out.push(parsed);
      } catch {
        // corrupt experiment record: skip
      }
    }
    return out;
  }

  private writeExperimentRecord(record: ExperimentRecordFile): void {
    mkdirSync(this.experimentsDir, { recursive: true });
    atomicWriteJson(path.join(this.experimentsDir, `${record.spec.experimentId}.json`), record);
  }

  private async readEvidenceStatuses(version: ExperienceVersion, scope: ExperienceScope): Promise<EvidenceStatusEntry[]> {
    const entries: EvidenceStatusEntry[] = [];
    for (const ref of version.evidenceRefs) {
      if (this.isSyntheticEvidence(ref, scope)) {
        // Isolated demo namespace: evidence refs recorded on the card are simulated fixtures.
        entries.push({
          kind: ref.kind,
          id: ref.id,
          revision: ref.revision,
          status: "verified",
          reasonCode: null,
          eventFamilyId: ref.eventFamilyId,
          current: true,
        });
        continue;
      }
      const read = await this.evidence.read({ kind: ref.kind, id: ref.id, revision: ref.revision }, this.evidenceScopeFor(scope));
      entries.push({
        kind: ref.kind,
        id: ref.id,
        revision: ref.revision,
        status: read.status,
        reasonCode: read.reasonCode,
        eventFamilyId: read.source?.eventFamilyId ?? ref.eventFamilyId,
        current: read.status === "verified",
      });
    }
    return entries;
  }

  private diffVersions(
    parent: ExperienceVersion | null,
    version: ExperienceVersion,
  ): Array<{ field: string; before: unknown; after: unknown }> {
    const out: Array<{ field: string; before: unknown; after: unknown }> = [];
    if (!parent) return out;
    for (const field of ["title", "when", "method", "limits", "verify"] as const) {
      const before = parent.body[field];
      const after = version.body[field];
      if (canonicalJson(before) !== canonicalJson(after)) out.push({ field: `body.${field}`, before, after });
    }
    if (canonicalJson(parent.matchSpec) !== canonicalJson(version.matchSpec)) {
      out.push({ field: "matchSpec", before: parent.matchSpec, after: version.matchSpec });
    }
    if (canonicalJson(parent.evidenceRefs) !== canonicalJson(version.evidenceRefs)) {
      out.push({ field: "evidenceRefs", before: parent.evidenceRefs, after: version.evidenceRefs });
    }
    if (parent.expiresAt !== version.expiresAt) out.push({ field: "expiresAt", before: parent.expiresAt, after: version.expiresAt });
    return out;
  }

  private buildVersionView(scope: ExperienceScope, manifest: ScenarioManifest, exp: ManifestExperience, versionId: string): ExperienceVersionView | null {
    const review = exp.versions[versionId];
    const version = this.store.readVersion(exp.id, versionId);
    if (!review || !version) return null;
    const parent = version.parentVersionId ? this.store.readVersion(exp.id, version.parentVersionId) : null;
    const calibration = review.calibrationRef ? this.store.getCalibration(review.calibrationRef) : null;
    const receipt = this.findReceiptForReview(review);
    return {
      version,
      review,
      parent: parent ? { versionId: parent.versionId, digest: parent.digest } : null,
      diffFromParent: this.diffVersions(parent, version),
      sourceSummaries: version.evidenceRefs.map((ref) => ({
        ...ref,
        status: "unavailable" as const,
        statusReason: "not_checked",
      })),
      calibration,
      receipt,
    };
  }

  private async enrichVersionView(view: ExperienceVersionView, scope: ExperienceScope): Promise<ExperienceVersionView> {
    const statuses = await this.readEvidenceStatuses(view.version, scope);
    const byKey = new Map(statuses.map((s) => [`${s.kind}:${s.id}:${s.revision ?? ""}`, s]));
    return {
      ...view,
      sourceSummaries: view.version.evidenceRefs.map((ref) => {
        const entry = byKey.get(`${ref.kind}:${ref.id}:${ref.revision}`);
        return {
          ...ref,
          status: entry?.status ?? "unavailable",
          statusReason: entry?.reasonCode ?? "not_checked",
        };
      }),
    };
  }

  private findReceiptForReview(review: Review): ExperimentReceipt | null {
    if (!review.experimentRef) return null;
    const byReceipt = this.findExperimentRecordByReceipt(review.experimentRef);
    if (byReceipt?.receipt) return byReceipt.receipt;
    const record = this.findExperimentRecordByExperimentId(review.experimentRef);
    return record?.receipt ?? null;
  }

  private async computeAllowedActions(
    scope: ExperienceScope,
    manifest: ScenarioManifest,
    exp: ManifestExperience,
  ): Promise<{ allowedActions: ExperienceDetailView["allowedActions"]; blockedReasons: ExperienceDetailView["blockedReasons"] }> {
    const allowedActions: ExperienceDetailView["allowedActions"] = [];
    const blockedReasons: ExperienceDetailView["blockedReasons"] = [];
    const activeReview = exp.activeVersionId ? exp.versions[exp.activeVersionId] : null;
    const workingReview = exp.workingVersionId ? exp.versions[exp.workingVersionId] : null;
    const workingState = workingReview?.state ?? null;
    const activeState = activeReview?.state ?? null;

    allowedActions.push("revise");
    if (exp.workingVersionId && workingState !== null) {
      const editable = ["draft", "eligible", "rejected", "stale", "revoked"].includes(workingState) || workingState === "pending_review";
      if (editable) allowedActions.push("preview");
      if (workingState === "draft") allowedActions.push("calibrate");
      if (workingState === "eligible") allowedActions.push("start_experiment");
      if (workingState === "pending_review") {
        allowedActions.push("reject");
        // Approve is offered only when the server-side approval check passes.
        const approval = await this.checkApproval(scope, manifest, exp, exp.workingVersionId).catch(() => null);
        if (approval && approval.allowed) allowedActions.push("approve");
        else if (approval) {
          for (const reason of approval.reasons.slice(0, 8)) {
            blockedReasons.push({
              code: reason.code,
              message: reason.message,
              nextAction: reason.code === "dependency_changed" ? "review_source" : approval.nextAction,
            });
          }
        }
      }
    }
    if (activeState === "active") allowedActions.push("pause");
    if (activeState === "paused") {
      allowedActions.push("resume");
      const meta = exp.meta[exp.activeVersionId as string];
      if (!meta?.manualPause) {
        blockedReasons.push({ code: "revalidation_required", message: "该版本不是人工暂停，需要重新验证后才能恢复", nextAction: "revise" });
      }
    }
    if (activeState && ["eligible", "testing", "pending_review", "active", "paused"].includes(activeState)) allowedActions.push("revoke");
    if (workingState && ["eligible", "testing", "pending_review", "active", "paused"].includes(workingState) && exp.workingVersionId !== exp.activeVersionId) {
      if (!allowedActions.includes("revoke")) allowedActions.push("revoke");
    }
    allowedActions.push("purge");
    return { allowedActions, blockedReasons };
  }

  async getExperience(experienceId: string): Promise<ExperienceDetailView> {
    const { scope, manifest, exp } = this.findExperience(experienceId);
    const detail = await this.lifecycle.getExperienceView(
      { workspaceId: scope.workspaceId, scenarioGeneration: scope.scenarioGeneration },
      experienceId,
    );
    if (!detail) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`, { reasonCode: "experience_not_found" });
    const summary = await this.enrichSummary(scope, manifest, detail.summary);
    const activeVersionId = exp.activeVersionId ?? detail.activeVersion?.version.versionId ?? null;
    const workingVersionId = exp.workingVersionId ?? detail.workingVersion?.version.versionId ?? null;
    const activeRaw = activeVersionId ? this.buildVersionView(scope, manifest, exp, activeVersionId) : null;
    const workingRaw = workingVersionId ? this.buildVersionView(scope, manifest, exp, workingVersionId) : null;
    const activeVersion = activeRaw ? await this.enrichVersionView(activeRaw, scope) : null;
    const workingVersion = workingRaw ? await this.enrichVersionView(workingRaw, scope) : null;
    const { allowedActions, blockedReasons } = await this.computeAllowedActions(scope, manifest, exp);
    const focusVersionId = workingVersionId ?? activeVersionId;
    const conflicts = focusVersionId ? this.exposure.feedbackConflicts(focusVersionId, this.now()) : null;
    return {
      experience: detail.experience,
      summary,
      activeVersion,
      workingVersion,
      versions: detail.versions,
      allowedActions,
      blockedReasons,
      policy: this.policyViewFor(scope),
      feedbackConflicts: conflicts ? { distinctRuns: conflicts.distinctRuns, reasonCodes: conflicts.reasonCodes } : null,
    };
  }

  async getExperienceVersion(experienceId: string, versionId: string): Promise<ExperienceVersionView> {
    const { scope, manifest, exp } = this.findExperience(experienceId);
    const view = this.buildVersionView(scope, manifest, exp, versionId);
    if (!view) throw new RuntimeError("NOT_FOUND", `版本不存在：${versionId}`, { reasonCode: "version_not_found" });
    return this.enrichVersionView(view, scope);
  }

  async createExperience(input: CreateExperienceInput): Promise<CreateExperienceResponse> {
    const scope = this.scopeForScenario(input.scenarioId);
    return await createManualDraft(
      { store: this.store, lifecycle: this.lifecycle, now: this.now },
      scope,
      {
        requestId: input.requestId,
        family: input.family,
        methodKey: input.methodKey,
        body: input.body,
        matchSpec: input.matchSpec,
        evidenceRefs: input.evidenceRefs ?? [],
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      },
      ADMIN_ACTOR,
    );
  }

  async createExperienceFromRelease(input: CreateExperienceFromReleaseInput): Promise<CreateExperienceResponse> {
    let detail: ReturnType<VersionService["releaseDetail"]>;
    try {
      detail = this.deps.versions.releaseDetail(input.releaseId);
    } catch {
      throw new RuntimeError("NOT_FOUND", `发布不存在：${input.releaseId}`, { reasonCode: "release_not_found" });
    }
    const scenarioId = detail.release.resourceKey.scenarioId;
    if (!scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "全局资源发布不能直接提炼为场景经验，请选择场景内资源", {
        reasonCode: "release_scope_unsupported",
      });
    }
    const scope = this.scopeForScenario(scenarioId);
    return await draftFromRelease(
      {
        store: this.store,
        lifecycle: this.lifecycle,
        evidence: this.evidence,
        now: this.now,
        isolation: this.deps.isolation,
      },
      scope,
      input,
      ADMIN_ACTOR,
    );
  }

  async reviseExperience(experienceId: string, input: ReviseExperienceInput): Promise<CreateExperienceResponse> {
    const { scope } = this.findExperience(experienceId);
    const result = await this.lifecycle.revise(scope, experienceId, {
      requestId: input.requestId,
      expectedRevision: input.expectedRevision,
      parentVersionId: input.parentVersionId,
      parentDigest: input.parentDigest,
      body: input.body,
      matchSpec: input.matchSpec,
      evidenceRefs: input.evidenceRefs,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      author: ADMIN_ACTOR,
    });
    return {
      experienceId: result.experienceId,
      versionId: result.versionId,
      digest: result.digest,
      deduplicated: false,
      mergeSuggested: false,
    };
  }

  async calibrateExperience(experienceId: string, input: CalibrateExperienceInput): Promise<CalibrationResult> {
    const { scope, exp } = this.findExperience(experienceId);
    const version = this.store.readVersion(experienceId, input.versionId);
    const review = exp.versions[input.versionId];
    if (!version || !review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`, { reasonCode: "version_not_found" });
    if (version.digest !== input.digest || review.digest !== input.digest) {
      throw new RuntimeError("CONFLICT", "版本摘要不一致，请刷新后重试", {
        reasonCode: "digest_mismatch",
        nextAction: "reload",
        currentRevision: exp.revision,
      });
    }
    const result = calibrateVersion(
      { now: this.now },
      {
        experience: {
          id: exp.id,
          workspaceId: scope.workspaceId,
          scenarioId: scope.scenarioId,
          scenarioGeneration: scope.scenarioGeneration,
          family: exp.family,
          methodKey: exp.methodKey,
        },
        version,
        review,
        samples: input.samples,
        now: this.now(),
      },
    );
    persistCalibration({ store: this.store }, version, result);
    const answerLeak = reviewDraftForAnswerLeak(version.body);
    await this.lifecycle.recordCalibration(scope, experienceId, {
      requestId: input.requestId,
      versionId: input.versionId,
      digest: input.digest,
      result,
      actor: ADMIN_ACTOR,
      answerLeak: { ok: answerLeak.ok, reasonCodes: answerLeak.reasonCodes },
    });
    return result;
  }

  /**
   * Build a preview candidate for a version under test (allowed only in
   * `preview` mode) and a synthetic recall input, mirroring C01 calibration.
   */
  private previewCandidate(
    scope: ExperienceScope,
    exp: ManifestExperience,
    version: ExperienceVersion,
    review: Review,
  ): ExperienceCandidate {
    return {
      experienceId: exp.id,
      versionId: version.versionId,
      digest: version.digest,
      family: exp.family,
      methodKey: exp.methodKey,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
      body: version.body,
      matchSpec: version.matchSpec,
      expiresAt: version.expiresAt,
      state: review.state,
      isActivePointer: true,
      activeUsable: true,
      dependencyValid: true,
      dependencyReason: null,
      evidenceValid: true,
      evidenceReason: null,
      allowedModes: ["preview"],
    };
  }

  private previewRecallInput(
    scope: ExperienceScope,
    version: ExperienceVersion,
    candidate: ExperienceCandidate,
    sample: NonNullable<PreviewExperienceInput["samples"]>[number],
    channel: "web" | "api",
  ): RecallInput {
    const now = this.now();
    const policySnapshot: RecallPolicySnapshot = {
      mode: "enabled",
      channels: ["web", "api"],
      allowedVersionIds: [version.versionId],
      perRequestBudget: DEFAULT_PER_REQUEST_BUDGET,
      stopEpoch: 0,
      validUntil: null,
      generation: 1,
      revision: 1,
    };
    return {
      query: sample.text,
      taskAnchor: sample.taskAnchor ? { taskKind: null, query: sample.taskAnchor } : null,
      scope: {
        workspaceId: scope.workspaceId,
        scenarioId: scope.scenarioId,
        scenarioGeneration: scope.scenarioGeneration,
        channel,
      },
      policy: policySnapshot,
      globalStopEpoch: 0,
      visibleFacts: [],
      userOverride: sample.userOverride ? { skipExperience: true } : null,
      capabilities: sample.capabilities ?? [...version.matchSpec.requiredCapabilities],
      resourceGenerations: {},
      factValues: {},
      asOf: now,
      ruleVersion: M8_RULE_VERSION,
      rankVersion: M8_RANK_VERSION,
      candidates: [candidate],
      mode: "preview",
      previewVersionId: version.versionId,
      budget: { maxTokens: DEFAULT_PER_REQUEST_BUDGET, maxCodePoints: 600 },
    };
  }

  async previewExperience(experienceId: string, input: PreviewExperienceInput): Promise<ExperiencePreviewResult> {
    const { scope, exp } = this.findExperience(experienceId);
    const version = this.store.readVersion(experienceId, input.versionId);
    const review = exp.versions[input.versionId];
    if (!version || !review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`, { reasonCode: "version_not_found" });
    const candidate = this.previewCandidate(scope, exp, version, review);
    const items: ExperiencePreviewItem[] = [];
    for (const sample of input.samples) {
      const result = selectExperiences(this.previewRecallInput(scope, version, candidate, sample, "web"));
      const selected = result.selected.some((s) => s.versionId === version.versionId);
      const decision = result.decisions.find((d) => d.versionId === version.versionId);
      const reason = selected ? "selected" : (decision?.reason ?? result.gateReason ?? "no_candidates");
      let rendered: string | null = null;
      let blockedReason: string | null = null;
      if (selected) {
        const budget = experienceBudget(1_000_000, DEFAULT_PER_REQUEST_BUDGET);
        const render = renderExperienceBlockForBudget(version.body, budget.maxTokens, budget.maxCodePoints);
        if (render.ok) rendered = render.text;
        else blockedReason = render.reason;
      }
      items.push({
        id: sample.id ?? null,
        text: sample.text,
        matched: selected,
        reason,
        rendered,
        blockedReason,
        score: decision?.score ?? null,
      });
    }
    return { versionId: version.versionId, digest: version.digest, items };
  }

  // -------------------------------------------------------------------------
  // Experiments (C03)
  // -------------------------------------------------------------------------

  private datasetsDir(): string {
    return this.deps.datasetsDir ?? path.join(this.deps.workspace, "benchmarks", "m8", "experiments");
  }

  private datasetPath(datasetId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(datasetId)) {
      throw new RuntimeError("INVALID_COMMAND", "datasetId 不合法", { reasonCode: "invalid_dataset_id" });
    }
    return path.join(this.datasetsDir(), `${datasetId}.json`);
  }

  private loadDataset(datasetId: string): ExperimentDataset {
    const dir = this.datasetsDir();
    const direct = path.join(dir, `${datasetId}.json`);
    const candidates: string[] = [];
    if (existsSync(direct)) candidates.push(direct);
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(dir, name);
        if (file !== direct) candidates.push(file);
      }
    }
    for (const file of candidates) {
      try {
        const dataset = loadExperimentDataset(file);
        if (dataset.datasetId === datasetId) return dataset;
      } catch {
        // skip invalid dataset files while scanning
      }
    }
    throw new RuntimeError("INVALID_COMMAND", `实验数据集不存在或无效：${datasetId}`, { reasonCode: "dataset_not_found" });
  }

  private parseResourceKeyString(key: string): { target: string; workspaceId?: string; scenarioId?: string; name: string } | null {
    const parts = key.split(":");
    if (parts.length < 4) return null;
    const [target, ws, sc, ...nameParts] = parts;
    const name = nameParts.join(":");
    if (!target || !name) return null;
    return {
      target,
      ...(ws && ws !== "_" ? { workspaceId: ws } : {}),
      ...(sc && sc !== "_" ? { scenarioId: sc } : {}),
      name,
    };
  }

  /** Current head revision id + digest for a canonical resource key string. */
  private currentResourceState(keyString: string): { generation: string; digest: string } | null {
    const parsed = this.parseResourceKeyString(keyString);
    if (!parsed) return null;
    try {
      const revisions = this.deps.versions.listRevisions(
        parsed.scenarioId ? { scenarioId: parsed.scenarioId } : {},
      );
      const matches = revisions.filter(
        (r) =>
          r.resourceKey.target === parsed.target &&
          r.resourceKey.name === parsed.name &&
          (r.resourceKey.workspaceId ?? null) === (parsed.workspaceId ?? null) &&
          (r.resourceKey.scenarioId ?? null) === (parsed.scenarioId ?? null),
      );
      const head = matches.find((r) => r.isHead) ?? null;
      if (!head) return null;
      return { generation: head.id, digest: head.contentDigest };
    } catch {
      return null;
    }
  }

  private resourceDependencyKeyFor(version: ExperienceVersion): string | null {
    const dep = version.dependencyRefs.find((d) => d.kind === "resource");
    return dep ? dep.key : null;
  }

  private modelRefForScenario(scenarioId: string): string | null {
    const scenario = this.deps.scenarios.get(scenarioId);
    return scenario?.model ?? this.deps.defaultModelRef();
  }

  private toolSetForScenario(scenarioId: string): string[] {
    const scenario = this.deps.scenarios.get(scenarioId);
    if (!scenario) return [];
    const tools = new Set<string>();
    for (const s of scenario.mcpServers ?? []) tools.add(`mcp:${s}`);
    for (const p of scenario.permissions?.allow ?? []) tools.add(`tool:${p}`);
    return [...tools].sort();
  }

  private async selectContextForExperiment(
    datasetCase: { caseId: string; prompt: string; applicable: boolean },
    kind: ExperimentKind,
    spec: ExperimentSpec,
  ): Promise<string | null> {
    const scope: ExperienceScope = {
      workspaceId: spec.workspaceId,
      scenarioId: spec.scenarioId,
      scenarioGeneration: spec.scenarioGeneration,
    };
    const expRecord = this.findExperience(spec.experienceId);
    const version = this.store.readVersion(spec.experienceId, spec.versionId);
    if (!expRecord || !version) return null;
    if (kind === "method_gain") {
      if (!datasetCase.applicable) return null;
      const budget = experienceBudget(1_000_000, DEFAULT_PER_REQUEST_BUDGET);
      const render = renderExperienceBlockForBudget(version.body, budget.maxTokens, budget.maxCodePoints);
      return render.ok ? render.text : null;
    }
    // end_to_end: real C01/C02 selection on the case prompt.
    const eff = this.policy.effectivePolicy(spec.scenarioGeneration, this.now());
    if (!eff.policy || eff.effectiveMode !== "enabled") return null;
    const policySnapshot: RecallPolicySnapshot = {
      mode: eff.policy.mode,
      channels: eff.policy.channels,
      allowedVersionIds: eff.policy.allowedVersionIds,
      perRequestBudget: eff.policy.perRequestBudget,
      stopEpoch: eff.policy.stopEpoch,
      validUntil: eff.policy.validUntil,
      generation: eff.policy.generation,
      revision: eff.policy.revision,
    };
    if (!policySnapshot.allowedVersionIds.includes(spec.versionId)) {
      // Evaluate with the tested version whitelisted for this experiment.
      policySnapshot.allowedVersionIds = [...policySnapshot.allowedVersionIds, spec.versionId];
    }
    const manifest = this.store.loadManifest(spec.scenarioGeneration);
    if (!manifest) return null;
    const scenario = this.deps.scenarios.get(spec.scenarioId);
    const capabilities = resolveScenarioCapabilities(scenario, this.deps.currentMcpServerNames());
    const candidates = this.buildCandidates(manifest, "online", this.evidenceScopeFor(scope), capabilities);
    const recallInput: RecallInput = {
      query: datasetCase.prompt,
      taskAnchor: null,
      scope: { workspaceId: spec.workspaceId, scenarioId: spec.scenarioId, scenarioGeneration: spec.scenarioGeneration, channel: spec.channel },
      policy: policySnapshot,
      globalStopEpoch: eff.globalStopEpoch,
      visibleFacts: this.visibleFactsFor(scope).facts,
      userOverride: null,
      capabilities,
      resourceGenerations: {},
      factValues: {},
      asOf: this.now(),
      ruleVersion: M8_RULE_VERSION,
      rankVersion: M8_RANK_VERSION,
      candidates,
      mode: "online",
      budget: experienceBudget(1_000_000, eff.policy.perRequestBudget),
    };
    const result = selectExperiences(recallInput);
    const selected = result.selected[0];
    if (!selected) return null;
    const selectedVersion = this.store.readVersion(selected.experienceId, selected.versionId);
    if (!selectedVersion) return null;
    const budget = experienceBudget(1_000_000, eff.policy.perRequestBudget);
    const render = renderExperienceBlockForBudget(selectedVersion.body, budget.maxTokens, budget.maxCodePoints);
    return render.ok ? render.text : null;
  }

  private makeExperimentDriver(record: ExperimentRecordFile, caseTimeoutMs: number): ExperimentDriver {
    const service = this;
    return {
      async run(input) {
        const sandbox = path.join(service.sandboxRoot, input.experimentId, `${input.pairId}-${input.side}`);
        const sessionsDir = path.join(service.sandboxRoot, input.experimentId, `${input.pairId}-${input.side}-sessions`);
        const blocks: Array<{ kind: "experience"; text: string }> = [];
        for (const memory of input.frozenMemory) {
          if (memory.trim().length > 0) blocks.push({ kind: "experience", text: memory });
        }
        if (input.contextBlock) blocks.push({ kind: "experience", text: input.contextBlock });
        const started = Date.now();
        try {
          const result = await service.deps.kernel.runIsolated({
            workspace: sandbox,
            sessionsDir,
            prompt: input.prompt,
            ...(input.modelRef ? { model: input.modelRef } : {}),
            timeoutMs: caseTimeoutMs,
            signal: input.signal,
            ...(blocks.length > 0 ? { contextBlocks: blocks } : {}),
          });
          const latencyMs = Date.now() - started;
          const tokens = typeof result.usage?.totalTokens === "number" && Number.isFinite(result.usage.totalTokens)
            ? result.usage.totalTokens
            : null;
          if (result.stopReason === "timeout") {
            const err = new Error("timeout") as Error & { code?: string };
            err.code = "timeout";
            throw err;
          }
          if (result.stopReason === "aborted") {
            const err = new Error("aborted") as Error & { code?: string };
            err.code = "aborted";
            throw err;
          }
          if (result.stopReason === "error") {
            throw new Error(result.error ?? "model error");
          }
          return { output: result.finalText, tokens, latencyMs };
        } finally {
          try {
            rmSync(sandbox, { recursive: true, force: true });
            rmSync(sessionsDir, { recursive: true, force: true });
          } catch {
            // best-effort cleanup of the per-pair sandbox
          }
        }
      },
      grade(input) {
        return blindGrade(input.criteria, input.first, input.second);
      },
    };
  }

  private async runExperimentJob(record: ExperimentRecordFile, controller: AbortController): Promise<void> {
    const { spec } = record;
    const scope: ExperienceScope = { workspaceId: spec.workspaceId, scenarioId: spec.scenarioId, scenarioGeneration: spec.scenarioGeneration };
    const update = (patch: Partial<ExperimentRecordFile["view"]>, extra?: Partial<ExperimentRecordFile>): void => {
      record.view = { ...record.view, ...patch, updatedAt: this.now() };
      if (extra) Object.assign(record, extra);
      try {
        this.writeExperimentRecord(record);
      } catch {
        // persistence failure is surfaced through the in-memory view
      }
    };
    try {
      const dataset = this.loadDataset(record.datasetId);
      const driver = this.makeExperimentDriver(record, 120_000);
      const frozen = this.frozenMemoryFor(scope);
      const frozenRendered = renderMemoryBlock(frozen.items).text;
      let receiptRef: ExperimentReceipt | null = null;
      const result = await runExperiment({
        spec,
        dataset,
        driver,
        selectContext: (datasetCase, kind, s) => this.selectContextForExperiment(datasetCase, kind, s),
        frozenMemory: frozenRendered ? [frozenRendered] : [],
        signal: controller.signal,
        plannedPairs: record.plannedPairs,
        ...(record.reviewerRef ? { reviewerRef: record.reviewerRef } : {}),
        now: () => this.now(),
        onPair: (pair) => {
          record.pairs = [...record.pairs.filter((p) => p.pairId !== pair.pairId), pair];
          record.view = {
            ...record.view,
            completedPairs: record.pairs.length,
            invalidReasons: result0InvalidReasons(record.pairs),
            updatedAt: this.now(),
          };
          this.writeExperimentRecord(record);
        },
        onProgress: (progress) => {
          record.view = { ...record.view, completedPairs: progress.completedPairs, plannedPairs: progress.plannedPairs, updatedAt: this.now() };
        },
      });
      receiptRef = result.receipt;
      const passed = receiptRef.decision === "pass";
      update(
        {
          status: result.cancelled ? "cancelled" : "completed",
          completedPairs: result.pairs.length,
          plannedPairs: result.plannedPairs,
          unknownSpend: result.unknownSpend,
          invalidReasons: result.invalidReasons,
          receipt: receiptRef,
          cancelled: result.cancelled,
        },
        { pairs: result.pairs, receipt: receiptRef },
      );
      // Move lifecycle state: testing -> pending_review (pass) | eligible (not pass).
      try {
        const current = this.store.loadManifest(scope.scenarioGeneration)?.experiences[spec.experienceId];
        if (current && current.versions[spec.versionId]?.state === "testing") {
          await this.lifecycle.finishTesting(scope, spec.experienceId, {
            requestId: `m8-exp-finish:${spec.experimentId}`,
            expectedRevision: current.revision,
            versionId: spec.versionId,
            experimentId: spec.experimentId,
            receiptId: receiptRef.receiptId,
            passed,
            actor: SYSTEM_ACTOR,
            ...(passed ? {} : { reasonCode: receiptRef.decision === "fail" ? "experiment_failed" : "experiment_inconclusive" }),
          });
        }
      } catch (err) {
        update({ error: `实验已完成但状态切换失败：${err instanceof Error ? err.message : String(err)}` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const aborted = controller.signal.aborted;
      update({ status: aborted ? "cancelled" : "failed", cancelled: aborted, error: message });
      try {
        const current = this.store.loadManifest(scope.scenarioGeneration)?.experiences[spec.experienceId];
        if (current && current.versions[spec.versionId]?.state === "testing") {
          const binding = this.store.getExperiment(spec.experimentId);
          if (binding && binding.state === "in_flight") {
            this.store.writeExperiment({ ...binding, state: "invalid", passed: false, finishedAt: this.now() });
          }
          await this.lifecycle.finishTesting(scope, spec.experienceId, {
            requestId: `m8-exp-finish:${spec.experimentId}`,
            expectedRevision: current.revision,
            versionId: spec.versionId,
            experimentId: spec.experimentId,
            receiptId: "rcp_none",
            passed: false,
            actor: SYSTEM_ACTOR,
            reasonCode: "experiment_failed",
          });
        }
      } catch {
        // lifecycle recovery is best-effort; the record keeps the failure
      }
    } finally {
      this.jobs.delete(spec.experimentId);
    }
  }

  /** Frozen ordinary-memory snapshot for experiments (identical on both sides). */
  private frozenMemoryFor(scope: ExperienceScope): { items: MemoryPromptItem[]; digest: string } {
    const facts = this.visibleFactsFor(scope);
    const items = [...facts.memoryItems]
      .filter((r) => r.state === "active")
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 8)
      .map((r) => ({ id: r.id, title: r.title, content: r.content, kind: r.kind, factKey: r.factKey, scope: r.scope }));
    const digest = sha256Hex(canonicalJson(items.map((i) => ({ id: i.id, content: i.content }))));
    return { items, digest };
  }

  private consumeServiceReceipt(key: string, payloadDigest: string): { hit: true; result: unknown } | { hit: false } {
    const existing = this.commandReceipts[key];
    if (!existing) return { hit: false };
    if (existing.payloadDigest !== payloadDigest) {
      throw new RuntimeError("CONFLICT", "相同请求号对应不同内容", { reasonCode: "request_id_conflict" });
    }
    return { hit: true, result: existing.result };
  }

  private storeServiceReceipt(key: string, payloadDigest: string, result: unknown): void {
    this.commandReceipts[key] = { payloadDigest, result };
    try {
      mkdirSync(path.dirname(this.receiptsFile), { recursive: true });
      atomicWriteJson(this.receiptsFile, this.commandReceipts);
    } catch {
      // best effort; lifecycle receipts remain authoritative
    }
  }

  async startExperiment(experienceId: string, input: StartExperimentInput): Promise<ExperimentView> {
    const payloadDigest = sha256Hex(canonicalJson(input));
    const receiptKey = `start_experiment:${input.requestId}`;
    const cached = this.consumeServiceReceipt(receiptKey, payloadDigest);
    if (cached.hit) {
      const stored = cached.result as { experimentId?: string };
      if (stored && typeof stored.experimentId === "string") {
        const record = this.findExperimentRecordByExperimentId(stored.experimentId);
        if (record) return record.view;
      }
    }
    const { scope, exp } = this.findExperience(experienceId);
    const version = this.store.readVersion(experienceId, input.versionId);
    const review = exp.versions[input.versionId];
    if (!version || !review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`, { reasonCode: "version_not_found" });
    if (review.digest !== input.digest || version.digest !== input.digest) {
      throw new RuntimeError("CONFLICT", "版本摘要不一致，请刷新后重试", {
        reasonCode: "digest_mismatch",
        nextAction: "reload",
        currentRevision: exp.revision,
      });
    }
    if (exp.workingVersionId !== input.versionId || review.state !== "eligible") {
      throw new RuntimeError("INVALID_STATE", "只有已通过校准的当前工作版本可以发起实验", {
        reasonCode: review.state === "testing" ? "experiment_in_flight" : "not_eligible",
        nextAction: review.state === "testing" ? "wait" : "calibrate",
      });
    }
    // Calibration replay must be complete before any paid experiment.
    const calibration = review.calibrationRef ? this.store.getCalibration(review.calibrationRef) : null;
    const evidenceStatuses = await this.readEvidenceStatuses(version, scope);
    const eligibility = evaluateTestingEligibility({ version, review, evidenceStatuses, calibration, scope });
    if (!eligibility.allowed) {
      throw new RuntimeError("CONFLICT", `暂不能发起实验：${eligibility.reasons.map((r) => r.message).join("；")}`, {
        reasonCode: eligibility.reasonCodes[0] ?? "not_eligible",
        nextAction: eligibility.nextAction ?? "review_source",
      });
    }
    const dataset = this.loadDataset(input.datasetId);
    if (dataset.scenarioId !== scope.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "数据集场景与经验场景不一致", { reasonCode: "dataset_mismatch" });
    }
    const declarations = this.deps.scenarios.get(scope.scenarioId);
    const channel = dataset.channel;
    const repetitions = input.repetitions ?? 1;
    const plannedPairs = dataset.cases.length * repetitions;
    const environmentClass = input.environmentClass ?? "synthetic";
    const modelRef = this.modelRefForScenario(scope.scenarioId);
    const modelParamsDigest = this.deps.modelParamsDigest(modelRef);
    const resourceDepKey = this.resourceDependencyKeyFor(version);
    const resourceDep = version.dependencyRefs.find((d) => d.kind === "resource") ?? null;
    const liveResource = resourceDepKey ? this.currentResourceState(resourceDepKey) : null;
    const resourceGeneration = resourceDep?.expectedGeneration ?? liveResource?.generation ?? "none";
    const resourceDigest = resourceDep?.expectedDigest ?? liveResource?.digest ?? "none";
    const frozenMemoryDigest = this.frozenMemoryFor(scope).digest;
    const frozenInputDigest = sha256Hex(canonicalJson({ dataset: dataset.digest, prompts: dataset.cases.map((c) => c.prompt) }));
    const toolSet = this.toolSetForScenario(scope.scenarioId);
    const experimentId = generateExperimentId();
    const spec = createExperimentSpec({
      experimentId,
      workspaceId: scope.workspaceId,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
      channel,
      kind: input.kind,
      experienceId,
      versionId: version.versionId,
      versionDigest: version.digest,
      methodKey: exp.methodKey,
      ruleVersion: M8_RULE_VERSION,
      rankVersion: M8_RANK_VERSION,
      datasetVersion: dataset.datasetVersion,
      datasetDigest: dataset.digest,
      resourceGeneration,
      resourceDigest,
      modelRef,
      modelParamsDigest,
      frozenMemoryDigest,
      frozenInputDigest,
      toolSet,
      budgetLimit: { maxTokens: input.budget.maxTokens, maxPairs: input.budget.maxPairs },
      repetitions,
      successCriteria: defaultSuccessCriteria(environmentClass),
      environmentClass,
      createdAt: this.now(),
      plannedPairs,
    });
    await this.lifecycle.startTesting(scope, experienceId, {
      requestId: `m8-exp-start:${input.requestId}`,
      expectedRevision: exp.revision,
      versionId: version.versionId,
      digest: version.digest,
      experimentId,
      actor: ADMIN_ACTOR,
    });
    const now = this.now();
    const record: ExperimentRecordFile = {
      schemaVersion: 1,
      view: {
        experimentId,
        jobId: experimentId,
        spec,
        status: "running",
        completedPairs: 0,
        plannedPairs,
        unknownSpend: false,
        invalidReasons: {},
        receipt: null,
        error: null,
        cancelled: false,
        createdAt: now,
        updatedAt: now,
      },
      spec,
      datasetId: input.datasetId,
      plannedPairs,
      pairs: [],
      receipt: null,
      reviewerRef: input.reviewerRef ?? null,
      datasetVersion: dataset.datasetVersion,
      datasetDigest: dataset.digest,
    };
    this.writeExperimentRecord(record);
    this.storeServiceReceipt(receiptKey, payloadDigest, { experimentId });
    const controller = new AbortController();
    const job = { controller, promise: Promise.resolve() };
    this.jobs.set(experimentId, job);
    job.promise = this.runExperimentJob(record, controller).catch(() => undefined);
    void declarations;
    return record.view;
  }

  getExperiment(experimentId: string): ExperimentView {
    const record = this.findExperimentRecordByExperimentId(experimentId);
    if (!record) throw new RuntimeError("NOT_FOUND", `实验不存在：${experimentId}`, { reasonCode: "experiment_not_found" });
    return record.view;
  }

  cancelExperiment(experimentId: string, input: ExperimentCancelInput): ExperimentView {
    const record = this.findExperimentRecordByExperimentId(experimentId);
    if (!record) throw new RuntimeError("NOT_FOUND", `实验不存在：${experimentId}`, { reasonCode: "experiment_not_found" });
    const job = this.jobs.get(experimentId);
    if (job) {
      job.controller.abort();
      record.view = { ...record.view, cancelled: true, updatedAt: this.now() };
      this.writeExperimentRecord(record);
      return record.view;
    }
    if (EXPERIMENT_ACTIVE_STATUSES.has(record.view.status)) {
      record.view = { ...record.view, status: "cancelled", cancelled: true, updatedAt: this.now() };
      this.writeExperimentRecord(record);
    }
    void input;
    return record.view;
  }

  // -------------------------------------------------------------------------
  // Approval / decisions (E03 + E01 state machine)
  // -------------------------------------------------------------------------

  private async checkApproval(scope: ExperienceScope, manifest: ScenarioManifest, exp: ManifestExperience, versionId: string) {
    const review = exp.versions[versionId];
    const version = this.store.readVersion(exp.id, versionId);
    if (!review || !version) {
      return {
        allowed: false as const,
        reasonCodes: ["version_missing"],
        nextAction: "reload",
        reasons: [{ code: "version_missing", message: "版本不存在" }],
        missingEvidence: [] as string[],
        stage: "pending_review" as const,
      };
    }
    const record = review.experimentRef ? this.findExperimentRecordByReceipt(review.experimentRef) : null;
    const receipt = record?.receipt ?? null;
    const verified = record && receipt
      ? verifyReceipt(receipt, record.spec, record.pairs, { now: this.now(), plannedPairs: record.plannedPairs })
      : { valid: false, reasonCodes: ["receipt_missing"] };
    if (record && receipt && !verified.valid) {
      return {
        allowed: false as const,
        reasonCodes: verified.reasonCodes,
        nextAction: "run_experiment",
        reasons: verified.reasonCodes.map((code) => ({ code, message: `实验收据校验失败：${code}` })),
        missingEvidence: [] as string[],
        stage: "pending_review" as const,
      };
    }
    // Current live config digest.
    const spec = record?.spec ?? null;
    const currentModelRef = this.modelRefForScenario(scope.scenarioId);
    const modelParamsDigest = this.deps.modelParamsDigest(currentModelRef);
    const resKey = this.resourceDependencyKeyFor(version);
    const liveResource = resKey ? this.currentResourceState(resKey) : null;
    const resourceGeneration = liveResource?.generation ?? spec?.resourceGeneration ?? "none";
    const resourceDigest = liveResource?.digest ?? spec?.resourceDigest ?? "none";
    const frozenMemoryDigest = this.frozenMemoryFor(scope).digest;
    const toolSet = this.toolSetForScenario(scope.scenarioId);
    const datasetVersion = record ? record.datasetVersion : "";
    const configDigest = spec
      ? computeConfigDigest({
          kind: spec.kind,
          versionDigest: version.digest,
          ruleVersion: M8_RULE_VERSION,
          rankVersion: M8_RANK_VERSION,
          datasetVersion: spec.datasetVersion,
          datasetDigest: spec.datasetDigest,
          resourceGeneration,
          resourceDigest,
          modelRef: currentModelRef,
          modelParamsDigest,
          frozenMemoryDigest,
          frozenInputDigest: spec.frozenInputDigest,
          toolSet,
          seed: spec.seed,
          repetitions: spec.repetitions,
          successCriteria: spec.successCriteria,
        })
      : "";
    const calibration = review.calibrationRef ? this.store.getCalibration(review.calibrationRef) : null;
    const evidenceStatuses = await this.readEvidenceStatuses(version, scope);
    const activeExperiences: ApprovalConflictCandidate[] = [];
    for (const other of Object.values(manifest.experiences)) {
      if (other.id === exp.id || !other.activeVersionId) continue;
      const otherReview = other.versions[other.activeVersionId];
      if (!otherReview || (otherReview.state !== "active" && otherReview.state !== "paused")) continue;
      const otherVersion = this.store.readVersion(other.id, other.activeVersionId);
      if (!otherVersion) continue;
      activeExperiences.push({
        experienceId: other.id,
        methodKey: other.methodKey,
        versionId: other.activeVersionId,
        family: other.family,
        matchSpec: otherVersion.matchSpec,
        state: otherReview.state,
      });
    }
    const depCheck = this.checkDependencies(version, scope);
    return evaluateApproval({
      version,
      family: exp.family,
      methodKey: exp.methodKey,
      // The acting admin is the approver being authorized here; the pending review itself has no
      // reviewer yet (lifecycle.approve records the reviewerRef only when approval succeeds).
      review: { ...review, reviewerRef: ADMIN_ACTOR.id },
      receipt,
      calibration,
      current: {
        workspaceId: scope.workspaceId,
        scenarioId: scope.scenarioId,
        scenarioGeneration: scope.scenarioGeneration,
        configDigest,
        datasetVersion,
        rankVersion: M8_RANK_VERSION,
        now: this.now(),
      },
      evidenceStatuses,
      activeExperiences,
      isolation: this.deps.isolation,
      ...(this.deps.authorizedReviewers ? { authorizedReviewers: this.deps.authorizedReviewers } : {}),
      dependenciesValid: depCheck.valid,
      dependencyReason: depCheck.reason,
    });
  }

  async decideExperience(
    experienceId: string,
    action: ExperienceDecisionAction,
    input: ExperienceDecisionInput,
  ): Promise<ExperienceDetailView> {
    const { scope, manifest, exp } = this.findExperience(experienceId);
    const review = exp.versions[input.versionId];
    const version = this.store.readVersion(experienceId, input.versionId);
    if (!review || !version) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`, { reasonCode: "version_not_found" });
    if (input.digest !== review.digest || input.digest !== version.digest) {
      throw new RuntimeError("CONFLICT", "版本摘要不一致，请刷新后重试", {
        reasonCode: "digest_mismatch",
        nextAction: "reload",
        currentRevision: exp.revision,
      });
    }
    switch (action) {
      case "approve": {
        const decision = await this.checkApproval(scope, manifest, exp, input.versionId);
        if (!decision.allowed) {
          throw new RuntimeError("CONFLICT", `不能批准：${decision.reasons.map((r) => r.message).join("；")}`, {
            reasonCode: decision.reasonCodes[0] ?? "review_required",
            nextAction: decision.nextAction ?? "review_source",
            currentRevision: exp.revision,
          });
        }
        const receipt = review.experimentRef
          ? this.findExperimentRecordByReceipt(review.experimentRef)?.receipt ?? null
          : null;
        const experimentRef = receipt?.receiptId ?? review.experimentRef ?? "";
        if (input.experimentRef && input.experimentRef !== experimentRef) {
          throw new RuntimeError("CONFLICT", "实验收据引用不一致", { reasonCode: "experiment_mismatch", nextAction: "reload" });
        }
        await this.lifecycle.approve(scope, experienceId, {
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          versionId: input.versionId,
          digest: input.digest,
          experimentRef,
          reviewerRef: ADMIN_ACTOR.id,
          ...(input.reason ? { reason: input.reason } : {}),
          actor: ADMIN_ACTOR,
        });
        break;
      }
      case "reject": {
        await this.lifecycle.reject(scope, experienceId, {
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          versionId: input.versionId,
          digest: input.digest,
          reason: input.reason ?? "rejected",
          actor: ADMIN_ACTOR,
        });
        break;
      }
      case "pause": {
        await this.lifecycle.pause(scope, experienceId, {
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          versionId: input.versionId,
          digest: input.digest,
          ...(input.reason ? { reason: input.reason } : {}),
          actor: ADMIN_ACTOR,
        });
        break;
      }
      case "resume": {
        await this.lifecycle.resume(scope, experienceId, {
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          versionId: input.versionId,
          digest: input.digest,
          actor: ADMIN_ACTOR,
        });
        break;
      }
      case "revoke": {
        this.requireReason(input.reason);
        await this.lifecycle.revoke(scope, experienceId, {
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          versionId: input.versionId,
          digest: input.digest,
          reason: input.reason as string,
          actor: ADMIN_ACTOR,
        });
        this.deps.onInvalidate?.({ workspaceId: scope.workspaceId, scenarioGeneration: scope.scenarioGeneration });
        break;
      }
      default:
        throw new RuntimeError("INVALID_COMMAND", `未知操作：${String(action)}`);
    }
    return await this.getExperience(experienceId);
  }

  private requireReason(reason: string | undefined): void {
    if (!reason || !reason.trim()) {
      throw new RuntimeError("INVALID_COMMAND", "该操作需要填写理由", { reasonCode: "reason_required" });
    }
  }

  async previewExperiencePurge(experienceId: string): Promise<PurgePreview> {
    const { scope } = this.findExperience(experienceId);
    const preview = await previewPurgeExperience(
      { store: this.store, lifecycle: this.lifecycle, now: this.now },
      experienceId,
      { scope },
    );
    this.purgePreviews.set(preview.previewRef, {
      experienceId,
      targetsKey: sha256Hex(canonicalJson(preview.targets.map((t) => [t.versionId, t.digest, t.state]))),
      expiresAt: preview.expiresAt,
    });
    return preview;
  }

  async purgeExperience(experienceId: string, input: PurgeExperienceInput): Promise<PurgeResult> {
    const { scope } = this.findExperience(experienceId);
    const entry = this.purgePreviews.get(input.previewRef);
    if (!entry || entry.experienceId !== experienceId) {
      throw new RuntimeError("CONFLICT", "清除预览无效，请重新预览", {
        reasonCode: "preview_invalid",
        nextAction: "preview_again",
      });
    }
    if (this.now() >= entry.expiresAt) {
      this.purgePreviews.delete(input.previewRef);
      throw new RuntimeError("CONFLICT", "清除预览已过期，请重新预览", {
        reasonCode: "preview_expired",
        nextAction: "preview_again",
      });
    }
    const fresh = await previewPurgeExperience(
      { store: this.store, lifecycle: this.lifecycle, now: this.now },
      experienceId,
      { scope },
    );
    const freshKey = sha256Hex(canonicalJson(fresh.targets.map((t) => [t.versionId, t.digest, t.state])));
    if (freshKey !== entry.targetsKey) {
      this.purgePreviews.delete(input.previewRef);
      throw new RuntimeError("CONFLICT", "清除目标在预览后发生变化，请重新预览", {
        reasonCode: "preview_invalid",
        nextAction: "preview_again",
      });
    }
    const targetIds = new Set(fresh.targets.map((t) => t.versionId));
    if (input.versionIds && input.versionIds.some((id) => !targetIds.has(id))) {
      throw new RuntimeError("INVALID_COMMAND", "清除目标不在预览范围内", { reasonCode: "preview_invalid", nextAction: "preview_again" });
    }
    this.purgePreviews.delete(input.previewRef);
    const outcome = await purgeExperience(
      { store: this.store, lifecycle: this.lifecycle, now: this.now },
      experienceId,
      {
        requestId: input.requestId,
        ...(input.versionIds ? { versionIds: input.versionIds } : {}),
        actor: ADMIN_ACTOR,
        scope,
      },
    );
    return {
      experienceId: outcome.experienceId,
      revoked: outcome.revoked,
      removedVersionIds: outcome.removedVersionIds,
      remainingVersionIds: outcome.remainingVersionIds,
      complete: outcome.complete,
      nextAction: outcome.nextAction,
    };
  }

  // =========================================================================
  // Policies (C04)
  // =========================================================================

  getExperiencePolicy(scenarioId: string): ExperiencePolicyView {
    const scope = this.scopeForScenario(scenarioId);
    return this.policyViewFor(scope);
  }

  putExperiencePolicy(scenarioId: string, input: PutExperiencePolicyInput): ExperiencePolicyView {
    const scope = this.scopeForScenario(scenarioId);
    if ((input.mode === "enabled" || input.mode === "shadow") && input.allowedVersionIds.length > 0) {
      const manifest = this.store.loadManifest(scope.scenarioGeneration);
      const allowedStates: ExperienceVersionState[] =
        input.mode === "shadow" ? ["active", "eligible", "pending_review", "paused"] : ["active"];
      for (const versionId of input.allowedVersionIds) {
        const exp = manifest ? Object.values(manifest.experiences).find((e) => e.versions[versionId]) : undefined;
        const review = exp?.versions[versionId];
        if (!review || !allowedStates.includes(review.state)) {
          throw new RuntimeError("CONFLICT", `经验版本未处于生效状态，不能加入白名单：${versionId}`, {
            reasonCode: "version_not_active",
            nextAction: "approve_first",
          });
        }
      }
    }
    const result = this.policy.putPolicy({
      workspaceId: this.deps.workspaceId,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
      input,
      actor: ADMIN_ACTOR,
    });
    return result.view;
  }

  stopAllExperiences(input: StopAllExperiencesInput): { stop: GlobalStopView; persisted: boolean } {
    const result = this.policy.stopAll(input);
    for (const job of this.jobs.values()) {
      try {
        job.controller.abort();
      } catch {
        // ignore
      }
    }
    return { stop: result.stop, persisted: result.persisted };
  }

  // =========================================================================
  // Session participant surface (W03)
  // =========================================================================

  async getExperienceUse(sessionId: string, runId: string): Promise<ExperienceUseView> {
    if (!(await this.deps.sessionExists(sessionId))) {
      throw new RuntimeError("SESSION_NOT_FOUND", `会话不存在：${sessionId}`);
    }
    return this.exposure.runUse(sessionId, runId, (versionId) => this.titleForVersion(versionId));
  }

  async putExperiencePreference(
    sessionId: string,
    input: ExperiencePreferenceInput,
  ): Promise<{ preference: "skip_next" | null; revision: number }> {
    if (!(await this.deps.sessionExists(sessionId))) {
      throw new RuntimeError("SESSION_NOT_FOUND", `会话不存在：${sessionId}`);
    }
    const view = this.exposure.setPreference(sessionId, input);
    return { preference: view.preference, revision: view.revision };
  }

  async putExperienceFeedback(
    sessionId: string,
    runId: string,
    input: ExperienceFeedbackInput,
  ): Promise<{ useRef: string; vote: ExperienceVote | null }> {
    if (!(await this.deps.sessionExists(sessionId))) {
      throw new RuntimeError("SESSION_NOT_FOUND", `会话不存在：${sessionId}`);
    }
    const result = this.exposure.putFeedback({
      ...input,
      sessionId,
      runId,
      actorRef: "local-user",
    });
    return { useRef: result.useRef, vote: result.vote };
  }

  // =========================================================================
  // Recall / context (C01 + C02 + C04) — kernel hooks
  // =========================================================================

  private visibleFactsFor(scope: ExperienceScope): { facts: Array<{ factKey: string; value: string; memoryId: string }>; memoryItems: MemoryRecord[] } {
    const memoryScope: MemoryScopeRef = {
      workspaceId: scope.workspaceId,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
    };
    let records: MemoryRecord[] = [];
    try {
      records = this.deps.memory.visibleRecords(memoryScope, this.now());
    } catch {
      records = [];
    }
    const facts: Array<{ factKey: string; value: string; memoryId: string }> = [];
    for (const record of records) {
      if (record.factKey) facts.push({ factKey: record.factKey, value: record.content, memoryId: record.id });
    }
    return { facts, memoryItems: records };
  }

  private checkDependencies(version: ExperienceVersion, scope: ExperienceScope): { valid: boolean; reason: string | null } {
    const facts = this.visibleFactsFor(scope);
    const factDigestByKey = new Map<string, string>();
    for (const fact of facts.facts) factDigestByKey.set(fact.factKey, memoryContentDigest(fact.value));
    for (const dep of version.dependencyRefs) {
      if (dep.kind === "scenario_generation") {
        if (dep.key !== `${scope.scenarioId}:${scope.scenarioGeneration}` && dep.key !== scope.scenarioGeneration) {
          return { valid: false, reason: "scenario_generation" };
        }
        if (dep.expectedGeneration !== null && dep.expectedGeneration !== scope.scenarioGeneration) {
          return { valid: false, reason: "scenario_generation" };
        }
      } else if (dep.kind === "resource") {
        const live = this.currentResourceState(dep.key);
        if (!live) return { valid: false, reason: `resource:${dep.key}` };
        if (dep.expectedGeneration !== null && live.generation !== dep.expectedGeneration) {
          return { valid: false, reason: `resource:${dep.key}` };
        }
      } else if (dep.kind === "fact") {
        const rawKey = dep.key.startsWith("fact:") ? dep.key.slice("fact:".length) : dep.key;
        const current = factDigestByKey.get(rawKey);
        if (current === undefined) return { valid: false, reason: `fact:${rawKey}` };
        const expected = dep.expectedDigest ?? dep.expectedGeneration;
        if (expected !== null && current !== expected) return { valid: false, reason: `fact:${rawKey}` };
      } else if (dep.kind === "capability") {
        const scenario = this.deps.scenarios.get(scope.scenarioId);
        const caps = resolveScenarioCapabilities(scenario, this.deps.currentMcpServerNames());
        if (!caps.includes(dep.key)) return { valid: false, reason: `capability:${dep.key}` };
      } else if (dep.kind === "grant") {
        const eff = this.policy.effectivePolicy(scope.scenarioGeneration, this.now());
        if (!eff.policy || eff.effectiveMode === "off") return { valid: false, reason: `grant:${dep.key}` };
        if (eff.policy.validUntil !== null && this.now() >= eff.policy.validUntil) return { valid: false, reason: `grant:${dep.key}` };
      }
    }
    return { valid: true, reason: null };
  }

  /** In the isolated namespace only, card evidence refs pointing at the same scope are simulated fixtures. */
  private isSyntheticEvidence(ref: EvidenceRef, scope: ExperienceScope): boolean {
    if (!this.deps.isolation) return false;
    return ref.scopeRef === `${scope.scenarioId}:${scope.scenarioGeneration}` || ref.scopeRef === scope.scenarioGeneration;
  }

  private async assessEvidence(version: ExperienceVersion, scope: ExperienceScope, channel: "web" | "api"): Promise<{ valid: boolean; reason: string | null }> {
    const evidenceScope = { workspaceId: scope.workspaceId, scenarioId: scope.scenarioId, scenarioGeneration: scope.scenarioGeneration, channel };
    for (const ref of version.evidenceRefs) {
      if (this.isSyntheticEvidence(ref, scope)) continue;
      try {
        const read = await this.evidence.read({ kind: ref.kind, id: ref.id, revision: ref.revision }, evidenceScope);
        if (read.status !== "verified") return { valid: false, reason: read.reasonCode ?? read.status };
      } catch {
        return { valid: false, reason: "unavailable" };
      }
    }
    return { valid: true, reason: null };
  }

  /**
   * Build matcher candidates for the given execution mode from the manifest.
   * Online: active pointer versions only. Shadow: staged versions in
   * eligible / pending_review (never shown to the model).
   */
  private buildCandidates(
    manifest: ScenarioManifest,
    mode: "online" | "shadow",
    evidenceScope: { workspaceId: string; scenarioId: string; scenarioGeneration: string; channel: "web" | "api" },
    capabilities: string[],
  ): ExperienceCandidate[] {
    const candidates: ExperienceCandidate[] = [];
    for (const exp of Object.values(manifest.experiences)) {
      const versionIds: Array<{ versionId: string; allowedModes: Array<"online" | "shadow"> }> = [];
      if (mode === "online") {
        if (exp.activeVersionId) versionIds.push({ versionId: exp.activeVersionId, allowedModes: ["online"] });
      } else {
        for (const [versionId, review] of Object.entries(exp.versions)) {
          if (review.state === "eligible" || review.state === "pending_review") {
            versionIds.push({ versionId, allowedModes: ["shadow"] });
          }
        }
      }
      for (const { versionId, allowedModes } of versionIds) {
        const review = exp.versions[versionId];
        const version = this.store.readVersion(exp.id, versionId);
        if (!review || !version) continue;
        const scope: ExperienceScope = {
          workspaceId: manifest.workspaceId,
          scenarioId: manifest.scenarioId,
          scenarioGeneration: manifest.scenarioGeneration,
        };
        const deps = this.checkDependencies(version, scope);
        // Evidence is checked synchronously from the provider's cached classification only when
        // the provider supports it; authoritative checks happen in prepareExperience before send.
        const candidate: ExperienceCandidate = {
          experienceId: exp.id,
          versionId,
          digest: version.digest,
          family: exp.family,
          methodKey: exp.methodKey,
          scenarioId: manifest.scenarioId,
          scenarioGeneration: manifest.scenarioGeneration,
          body: version.body,
          matchSpec: version.matchSpec,
          expiresAt: version.expiresAt ?? null,
          state: review.state,
          isActivePointer: exp.activeVersionId === versionId,
          activeUsable: review.state === "active" && exp.activeVersionId === versionId,
          dependencyValid: deps.valid,
          dependencyReason: deps.valid ? null : "dependency_changed",
          evidenceValid: true,
          evidenceReason: null,
          allowedModes,
        };
        candidates.push(candidate);
      }
    }
    void evidenceScope;
    void capabilities;
    return candidates;
  }

  private async applyEvidenceValidity(candidates: ExperienceCandidate[], scope: ExperienceScope, channel: "web" | "api"): Promise<void> {
    for (const candidate of candidates) {
      const version = this.store.readVersion(candidate.experienceId, candidate.versionId);
      if (!version) {
        candidate.evidenceValid = false;
        candidate.evidenceReason = "evidence_unknown";
        continue;
      }
      const evidence = await this.assessEvidence(version, scope, channel);
      if (!evidence.valid) {
        candidate.evidenceValid = false;
        candidate.evidenceReason = "evidence_unknown";
      }
    }
  }

  async prepareExperience(input: KernelExperiencePrepareInput): Promise<KernelExperiencePrepared | null> {
    const startedAt = Date.now();
    try {
      const resolved = this.deps.resolveSessionScope(input.sessionId);
      if (resolved.status !== "scenario") return null;
      const scope: ExperienceScope = {
        workspaceId: resolved.workspaceId,
        scenarioId: resolved.scenarioId,
        scenarioGeneration: resolved.scenarioGeneration,
      };
      const channel = resolved.channel;
      if (!this.exposure.isAuditAvailable()) return null;
      if (this.deps.shouldSkipExperience(input.sessionId, input.runId)) return null;
      const now = this.now();
      const eff = this.policy.effectivePolicy(scope.scenarioGeneration, now);
      if (eff.effectiveMode === "off" || !eff.policy) return null;
      const mode: "online" | "shadow" = eff.effectiveMode === "enabled" ? "online" : "shadow";
      const manifest = this.store.loadManifest(scope.scenarioGeneration);
      if (!manifest) return null;
      const scenario = this.deps.scenarios.get(scope.scenarioId);
      const capabilities = resolveScenarioCapabilities(scenario, this.deps.currentMcpServerNames());
      const candidates = this.buildCandidates(manifest, mode, { ...scope, channel }, capabilities);
      if (candidates.length === 0) return null;
      await this.applyEvidenceValidity(candidates, scope, channel);
      // Per-run version lock: a newer version only takes effect next turn; a withdrawn
      // card is removed from later requests of the same run (never swapped).
      const runKey = `${input.sessionId}:${input.runId}`;
      if (input.ordinal <= 1) this.runLocks.delete(runKey);
      const lockedVersionId = this.runLocks.get(runKey) ?? null;
      const inScopeCandidates = lockedVersionId ? candidates.filter((c) => c.versionId === lockedVersionId) : candidates;
      if (inScopeCandidates.length === 0) return null;
      const facts = this.visibleFactsFor(scope);
      const policy = eff.policy;
      const policySnapshot: RecallPolicySnapshot = {
        mode: policy.mode,
        channels: policy.channels,
        allowedVersionIds: policy.allowedVersionIds,
        perRequestBudget: policy.perRequestBudget,
        stopEpoch: policy.stopEpoch,
        validUntil: policy.validUntil,
        generation: policy.generation,
        revision: policy.revision,
      };
      const budget = experienceBudget(input.remainingInputTokens, policy.perRequestBudget);
      const recallInput: RecallInput = {
        query: input.userText,
        taskAnchor: null,
        scope: { workspaceId: scope.workspaceId, scenarioId: scope.scenarioId, scenarioGeneration: scope.scenarioGeneration, channel },
        policy: policySnapshot,
        globalStopEpoch: eff.globalStopEpoch,
        visibleFacts: facts.facts,
        userOverride: null,
        capabilities,
        resourceGenerations: {},
        factValues: {},
        asOf: now,
        ruleVersion: M8_RULE_VERSION,
        rankVersion: M8_RANK_VERSION,
        candidates: inScopeCandidates,
        mode,
        budget,
      };
      const result = selectExperiences(recallInput);
      const selected = result.selected[0];
      if (!selected) return null;
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > EXPERIENCE_PREPARE_LIMIT_MS) {
        return null;
      }
      if (mode === "shadow") {
        try {
          this.exposure.recordStage({
            workspaceId: scope.workspaceId,
            runId: input.runId,
            modelRequestOrdinal: input.ordinal,
            scenarioId: scope.scenarioId,
            scenarioGeneration: scope.scenarioGeneration,
            channel,
            experienceId: selected.experienceId,
            versionId: selected.versionId,
            ruleVersion: M8_RULE_VERSION,
            stage: "matched",
            reasonCodes: ["shadow"],
            addedTokens: 0,
            elapsedMs,
          });
        } catch {
          // shadow observation must never affect chat
        }
        return null;
      }
      const version = this.store.readVersion(selected.experienceId, selected.versionId);
      if (!version) return null;
      // Authoritative re-check right before rendering (revocation could have happened during awaits).
      if (mode === "online") {
        const fresh = this.store.loadManifest(scope.scenarioGeneration);
        const freshExp = fresh?.experiences[selected.experienceId];
        const freshReview = freshExp?.versions[selected.versionId];
        if (!freshExp || !freshReview || freshReview.state !== "active" || freshExp.activeVersionId !== selected.versionId) {
          return null;
        }
        const effNow = this.policy.effectivePolicy(scope.scenarioGeneration, this.now());
        if (effNow.effectiveMode !== "enabled") return null;
        const depsNow = this.checkDependencies(version, scope);
        if (!depsNow.valid) return null;
      }
      const rendered = renderExperienceBlockForBudget(version.body, budget.maxTokens, budget.maxCodePoints);
      if (!rendered.ok) return null;
      if (Date.now() - startedAt > EXPERIENCE_PREPARE_LIMIT_MS) return null;
      const addedTokens = estimateTokensUpperBound(rendered.text);
      const baseRecord = {
        workspaceId: scope.workspaceId,
        runId: input.runId,
        modelRequestOrdinal: input.ordinal,
        scenarioId: scope.scenarioId,
        scenarioGeneration: scope.scenarioGeneration,
        channel,
        experienceId: selected.experienceId,
        versionId: selected.versionId,
        ruleVersion: M8_RULE_VERSION,
        reasonCodes: ["selected"],
        addedTokens,
        elapsedMs,
      };
      this.exposure.recordStage({ ...baseRecord, stage: "matched" });
      if (!this.exposure.isAuditAvailable()) return null;
      this.exposure.recordStage({ ...baseRecord, stage: "rendered" });
      const preparedRef = `xp_${input.runId}_${input.ordinal}_${selected.versionId}`;
      this.preparedBlocks.set(preparedRef, {
        sessionId: input.sessionId,
        runId: input.runId,
        ordinal: input.ordinal,
        experienceId: selected.experienceId,
        versionId: selected.versionId,
        methodKey: selected.methodKey,
        addedTokens,
        elapsedMs,
        ruleVersion: M8_RULE_VERSION,
      });
      this.runLocks.set(runKey, selected.versionId);
      return {
        preparedRef,
        text: rendered.text,
        experienceId: selected.experienceId,
        versionId: selected.versionId,
        methodKey: selected.methodKey,
        title: version.body.title,
        addedTokens,
      };
    } catch {
      return null;
    }
  }

  onExperienceDelivered(info: KernelExperienceDeliveredInfo): void {
    try {
      const prepared = this.preparedBlocks.get(info.preparedRef);
      if (!prepared || prepared.sessionId !== info.sessionId) return;
      this.preparedBlocks.delete(info.preparedRef);
      const scope = this.deps.resolveSessionScope(info.sessionId);
      if (scope.status !== "scenario") return;
      const channel = scope.channel;
      this.exposure.recordStage({
        workspaceId: scope.workspaceId,
        runId: info.runId,
        modelRequestOrdinal: info.ordinal,
        scenarioId: scope.scenarioId,
        scenarioGeneration: scope.scenarioGeneration,
        channel,
        experienceId: prepared.experienceId,
        versionId: prepared.versionId,
        ruleVersion: prepared.ruleVersion,
        stage: info.outcome === "sent" ? "sent" : "unknown",
        reasonCodes: info.outcome === "sent" ? ["selected"] : ["delivery_unknown"],
        addedTokens: prepared.addedTokens,
        elapsedMs: prepared.elapsedMs,
      });
    } catch {
      // exposure bookkeeping must never break chat
    }
  }

  /** Called by the Runtime when a run ends: clears per-run locks and pending prepared blocks. */
  endRun(sessionId: string, runId: string): void {
    this.runLocks.delete(`${sessionId}:${runId}`);
    for (const [ref, info] of this.preparedBlocks) {
      if (info.sessionId === sessionId && info.runId === runId) this.preparedBlocks.delete(ref);
    }
  }

  // =========================================================================
  // Memory change listener (E04 dependency invalidation)
  // =========================================================================

  dependentsForMemory(ref: { workspaceId: string; memoryId: string; scope: "workspace" | "scenario"; scenarioId: string | null; scenarioGeneration: string | null; factKey: string | null }): Array<{ experienceId: string; versionId: string | null; methodKey: string; dependencyKind: string; reason: string }> {
    if (!ref.factKey) return [];
    const out: Array<{ experienceId: string; versionId: string | null; methodKey: string; dependencyKind: string; reason: string }> = [];
    for (const manifest of this.store.listManifests(this.deps.workspaceId)) {
      if (ref.scope === "scenario") {
        if (manifest.scenarioId !== ref.scenarioId || manifest.scenarioGeneration !== ref.scenarioGeneration) continue;
      }
      for (const exp of Object.values(manifest.experiences)) {
        for (const review of Object.values(exp.versions)) {
          if (!["active", "paused", "pending_review", "testing", "eligible"].includes(review.state)) continue;
          const version = this.store.readVersion(exp.id, review.versionId);
          if (!version) continue;
          const depends = version.dependencyRefs.some((dep) => {
            if (dep.kind !== "fact") return false;
            const key = dep.key.startsWith("fact:") ? dep.key.slice("fact:".length) : dep.key;
            return key === ref.factKey;
          });
          if (depends) {
            out.push({
              experienceId: exp.id,
              versionId: review.versionId,
              methodKey: exp.methodKey,
              dependencyKind: "fact",
              reason: "memory_dependency",
            });
          }
        }
      }
    }
    return out;
  }

  async onMemoryChange(change: {
    kind: string;
    id: string;
    factKey: string | null;
    previousFactKey?: string | null;
    scenarioId: string | null;
    scenarioGeneration: string | null;
    scope: "workspace" | "scenario";
  }): Promise<void> {
    if (!["removed", "replaced", "paused", "governed", "inherited", "invalidated", "edited"].includes(change.kind)) return;
    const keys = [change.factKey, change.previousFactKey].filter((k): k is string => typeof k === "string" && k.length > 0);
    if (keys.length === 0) return;
    const manifests = this.store.listManifests(this.deps.workspaceId);
    for (const manifest of manifests) {
      if (change.scope === "scenario" && (manifest.scenarioId !== change.scenarioId || manifest.scenarioGeneration !== change.scenarioGeneration)) {
        continue;
      }
      for (const key of keys) {
        try {
          await this.revocations.recordDependencyInvalidation({
            scenarioGeneration: manifest.scenarioGeneration,
            kind: "fact",
            key,
            reason: `memory_${change.kind}`,
          });
        } catch {
          // invalidation failures are caught by authoritative per-request dependency checks
        }
      }
    }
  }

  async onScenarioRetired(scenarioId: string, generation: string | null): Promise<void> {
    if (!generation) return;
    try {
      await this.revocations.recordDependencyInvalidation({
        scenarioGeneration: generation,
        kind: "scenario_generation",
        key: `${scenarioId}:${generation}`,
        reason: "scenario_deleted",
        requestId: `scenario-retired:${scenarioId}:${generation}`,
      });
    } catch {
      // the new generation never inherits the old manifest; failures here are non-fatal
    }
  }

  async onResourceChange(scenarioId: string | null, key: string, reason: string): Promise<void> {
    const manifests = this.store.listManifests(this.deps.workspaceId);
    for (const manifest of manifests) {
      if (scenarioId !== null && manifest.scenarioId !== scenarioId) continue;
      try {
        await this.revocations.recordDependencyInvalidation({
          scenarioGeneration: manifest.scenarioGeneration,
          kind: "resource",
          key,
          reason,
        });
      } catch {
        // best effort; validity check still fails closed on resource generation mismatch
      }
    }
  }
}

function result0InvalidReasons(pairs: ExperimentPair[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const pair of pairs) {
    if (pair.status === "invalid" && pair.invalidReason) counts[pair.invalidReason] = (counts[pair.invalidReason] ?? 0) + 1;
  }
  return counts;
}

