// ---------------------------------------------------------------------------
// M8.2 E01 — experience lifecycle state machine.
//
// All state transitions are server-side commands over ExperienceStore. Each
// command:
//   - takes a `requestId` (idempotent: same payload -> same receipt/result,
//     different payload -> CONFLICT request_conflict);
//   - locks the (workspace -> scenarioGeneration -> methodKey) queue;
//   - checks `expectedRevision` (CONFLICT revision_conflict, nextAction reload)
//     and version `digest` (CONFLICT digest_mismatch);
//   - writes the immutable version file BEFORE the manifest swap (explicit
//     commands), commits the manifest atomically, then appends events.
//
// Pointer semantics (documented contract):
//   activeVersionId  - set only while the pointed review state is "active" or
//                      "paused". approve() sets it; pause() keeps it (so
//                      resume() can restore); supersede / revoke / markStale
//                      clear or move it.
//   workingVersionId - the single current working version: the one version in
//                      draft|eligible|testing|pending_review when present,
//                      otherwise the active/paused pointer, otherwise null.
//                      A rejected/superseded/revoked/stale version is never a
//                      working draft; revise() is the only way to start a new
//                      draft.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import {
  ExperienceBodySchema,
  MatchSpecSchema,
  type CalibrationResult,
  type DecisionEvent,
  type Experience,
  type ExperienceAction,
  type ExperienceAuthor,
  type ExperienceBody,
  type ExperienceDetailView,
  type ExperienceFamily,
  type ExperienceList,
  type ExperienceSummary,
  type ExperienceVersion,
  type ExperienceVersionState,
  type ExperienceVersionSummary,
  type ExperienceVersionView,
  type EvidenceRef,
  type DependencyRef,
  type MatchSpec,
  type PurgePreview,
  type PurgeResult,
  type Review,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import {
  canonicalJson,
  computeVersionDigest,
  sha256Hex,
  type CommandReceipt,
  type ExperienceStore,
  type ManifestExperience,
  type ScenarioManifest,
  type VersionMeta,
} from "./store.js";
import { reviewDraftForAnswerLeak } from "./projection.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ExperienceScope {
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
}

export interface IdFactory {
  experienceId(): string;
  versionId(): string;
  eventId(commandId: string, versionId: string, to: string): string;
}

/** Deterministic id factory for tests and reproducible runs. */
export function createIdFactory(seed = "m8"): IdFactory {
  const clean = seed.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "m8";
  let expCounter = 0;
  let verCounter = 0;
  return {
    experienceId(): string {
      expCounter += 1;
      return `exp_${clean}_${expCounter}`;
    },
    versionId(): string {
      verCounter += 1;
      return `xv_${clean}_${verCounter}`;
    },
    eventId(commandId: string, versionId: string, to: string): string {
      return `evt_${sha256Hex(`${commandId}:${versionId}:${to}`).slice(0, 20)}`;
    },
  };
}

export interface ExperienceLifecycleOptions {
  store: ExperienceStore;
  now?: () => number;
  idFactory?: IdFactory;
  /** Test-only fault injection for resumable purge. */
  purgeHooks?: {
    beforeDeleteVersionFile?: (experienceId: string, versionId: string) => void;
  };
}

export interface LifecycleResult {
  experienceId: string;
  versionId: string;
  digest: string;
  state: ExperienceVersionState;
  /** Aggregate concurrency revision after the command. */
  revision: number;
  manifestRevision: number;
  review: Review;
}

export interface CreateExperienceCommand {
  requestId: string;
  family: ExperienceFamily;
  methodKey: string;
  body: ExperienceBody;
  matchSpec: MatchSpec;
  evidenceRefs?: EvidenceRef[];
  dependencyRefs?: DependencyRef[];
  expiresAt?: number | null;
  author: ExperienceAuthor;
}

export interface ReviseCommand {
  requestId: string;
  expectedRevision: number;
  parentVersionId: string;
  parentDigest: string;
  body: ExperienceBody;
  matchSpec: MatchSpec;
  evidenceRefs?: EvidenceRef[];
  dependencyRefs?: DependencyRef[];
  expiresAt?: number | null;
  author: ExperienceAuthor;
}

export interface RecordCalibrationCommand {
  requestId: string;
  versionId: string;
  digest: string;
  result: CalibrationResult;
  actor: ExperienceAuthor;
  /** Optional explicit answer-leak verdict; recomputed from the version body when omitted. */
  answerLeak?: { ok: boolean; reasonCodes: string[] };
}

export interface StartTestingCommand {
  requestId: string;
  expectedRevision: number;
  versionId: string;
  digest: string;
  experimentId: string;
  actor: ExperienceAuthor;
}

export interface FinishTestingCommand {
  requestId: string;
  expectedRevision: number;
  versionId: string;
  experimentId: string;
  receiptId: string;
  passed: boolean;
  actor: ExperienceAuthor;
  reasonCode?: string;
}

export interface ApproveCommand {
  requestId: string;
  expectedRevision: number;
  versionId: string;
  digest: string;
  experimentRef: string;
  reviewerRef: string;
  reason?: string;
  actor: ExperienceAuthor;
}

export interface RejectCommand {
  requestId: string;
  expectedRevision: number;
  versionId: string;
  digest: string;
  reason: string;
  actor: ExperienceAuthor;
}

export interface PauseCommand {
  requestId: string;
  expectedRevision: number;
  versionId?: string;
  digest?: string;
  reason?: string;
  actor: ExperienceAuthor;
}

export interface ResumeCommand {
  requestId: string;
  expectedRevision: number;
  versionId?: string;
  digest?: string;
  actor: ExperienceAuthor;
}

export interface RevokeCommand {
  requestId: string;
  expectedRevision?: number;
  versionId: string;
  digest?: string;
  reason: string;
  actor: ExperienceAuthor;
}

export interface PurgeCommand {
  requestId: string;
  versionIds?: string[];
  actor: ExperienceAuthor;
}

export interface PurgeOutcome extends PurgeResult {
  /** Targets the purge will remove (or did remove). */
  targetVersionIds: string[];
}

const WORKING_STATES: ReadonlySet<ExperienceVersionState> = new Set(["draft", "eligible", "testing", "pending_review"]);
const USABLE_OR_IN_REVIEW: ReadonlySet<ExperienceVersionState> = new Set([
  "eligible",
  "testing",
  "pending_review",
  "active",
  "paused",
]);

function clampText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function clampCodes(codes: string[]): string[] {
  const out: string[] = [];
  for (const raw of codes) {
    const code = clampText(raw, 80);
    if (!out.includes(code)) out.push(code);
    if (out.length >= 20) break;
  }
  return out;
}

/** Authoritative working-pointer computation (see header). */
export function computeWorkingVersionId(exp: Pick<ManifestExperience, "versions" | "activeVersionId">): string | null {
  const working = Object.entries(exp.versions)
    .filter(([, review]) => WORKING_STATES.has(review.state))
    .sort((a, b) => a[1].revision - b[1].revision || a[0].localeCompare(b[0]));
  if (working.length > 0) return working[working.length - 1]![0];
  if (exp.activeVersionId) {
    const active = exp.versions[exp.activeVersionId];
    if (active && (active.state === "active" || active.state === "paused")) return exp.activeVersionId;
  }
  return null;
}

/** Throws INTERNAL when the per-aggregate invariants do not hold. */
export function assertManifestInvariants(exp: ManifestExperience): void {
  const rows = Object.entries(exp.versions);
  const activeRows = rows.filter(([, r]) => r.state === "active");
  const fail = (detail: string): never => {
    throw new RuntimeError("INTERNAL", `经验聚合不变量被破坏：${detail}`, { reasonCode: "invariant_violation" });
  };
  if (activeRows.length > 1) fail("同一方法键存在多个 active 版本");
  if (exp.activeVersionId !== null) {
    const active = exp.versions[exp.activeVersionId];
    if (!active) fail("activeVersionId 指向不存在的版本");
    else if (active.state !== "active" && active.state !== "paused") fail("activeVersionId 指向的版本状态不是 active/paused");
    if (activeRows.length === 1 && activeRows[0]![0] !== exp.activeVersionId) fail("activeVersionId 与 active 版本不一致");
  } else if (activeRows.length > 0) {
    fail("存在 active 版本但 activeVersionId 为空");
  }
  const workingRows = rows.filter(([, r]) => WORKING_STATES.has(r.state));
  if (workingRows.length > 1) fail("同一方法键存在多份当前工作草稿");
  if (exp.workingVersionId !== computeWorkingVersionId(exp)) fail("workingVersionId 与状态不一致");
}

function commandPayloadDigest(command: string, scope: ExperienceScope, extra: unknown): string {
  const { requestId: _ignored, ...rest } = (extra ?? {}) as Record<string, unknown>;
  return sha256Hex(canonicalJson({ command, workspaceId: scope.workspaceId, scenarioId: scope.scenarioId, scenarioGeneration: scope.scenarioGeneration, extra: rest }));
}

// ---------------------------------------------------------------------------
// ExperienceLifecycle
// ---------------------------------------------------------------------------

export class ExperienceLifecycle {
  readonly store: ExperienceStore;
  readonly now: () => number;
  readonly idFactory: IdFactory;
  readonly purgeHooks: NonNullable<ExperienceLifecycleOptions["purgeHooks"]>;

  constructor(options: ExperienceLifecycleOptions) {
    this.store = options.store;
    this.now = options.now ?? options.store.now;
    this.idFactory = options.idFactory ?? createIdFactory();
    this.purgeHooks = options.purgeHooks ?? {};
  }

  // ------------------------------ plumbing -------------------------------

  private checkReceipt<T>(requestId: string, command: string, payloadDigest: string, generation: string): T | null {
    const existing = this.store.getReceipt(requestId, generation);
    if (!existing) return null;
    if (existing.command !== command || existing.payloadDigest !== payloadDigest) {
      throw new RuntimeError("CONFLICT", "requestId 已用于不同的命令载荷", { reasonCode: "request_conflict" });
    }
    return existing.result as T;
  }

  private conflictRevision(exp: ManifestExperience, expected: number): void {
    if (exp.revision !== expected) {
      throw new RuntimeError("CONFLICT", "经验聚合并发修订冲突", {
        reasonCode: "revision_conflict",
        currentRevision: exp.revision,
        nextAction: "reload",
      });
    }
  }

  private conflictDigest(message: string, currentRevision?: number): never {
    throw new RuntimeError("CONFLICT", message, {
      reasonCode: "digest_mismatch",
      ...(currentRevision !== undefined ? { currentRevision } : {}),
      nextAction: "reload",
    });
  }

  private makeEvent(
    commandId: string,
    versionId: string,
    from: ExperienceVersionState | null,
    to: ExperienceVersionState,
    actor: ExperienceAuthor,
    reasonCode: string,
    at: number,
  ): DecisionEvent {
    return {
      eventId: this.idFactory.eventId(commandId, versionId, to),
      commandId,
      versionId,
      from,
      to,
      actor,
      reasonCode: clampText(reasonCode, 80),
      at,
    };
  }

  /**
   * Commit a manifest swap carrying the receipt + events, then append events and
   * write the receipt (best effort). If appending fails the pending markers stay
   * in the manifest and are replayed idempotently on next open/restart.
   */
  private finalize(
    manifest: ScenarioManifest,
    base: {
      requestId: string;
      command: string;
      payloadDigest: string;
      experienceId: string | null;
      result: unknown;
      createdAt: number;
    },
    events: DecisionEvent[],
    hooks?: { beforeCommit?: () => void },
  ): CommandReceipt {
    const receipt: CommandReceipt = {
      schemaVersion: 1,
      requestId: base.requestId,
      command: base.command,
      payloadDigest: base.payloadDigest,
      workspaceId: this.store.workspaceId,
      scenarioId: manifest.scenarioId,
      scenarioGeneration: manifest.scenarioGeneration,
      experienceId: base.experienceId,
      result: base.result,
      eventIds: events.map((e) => e.eventId),
      createdAt: base.createdAt,
    };
    const mergedEvents = [...(manifest.pendingEvents ?? []), ...events];
    const mergedReceipts = { ...(manifest.pendingReceipts ?? {}), [receipt.requestId]: receipt };
    manifest.pendingEvents = mergedEvents;
    manifest.pendingReceipts = mergedReceipts;
    hooks?.beforeCommit?.();
    this.store.commitManifest(manifest);
    try {
      for (const event of events) this.store.appendEvent(manifest.scenarioGeneration, event);
      this.store.writeReceipt(receipt);
      // Clear only the pending entries written by this command.
      const remainingEvents = (manifest.pendingEvents ?? []).filter((e) => !events.some((x) => x.eventId === e.eventId));
      const remainingReceipts = { ...(manifest.pendingReceipts ?? {}) };
      delete remainingReceipts[receipt.requestId];
      if (remainingEvents.length > 0) manifest.pendingEvents = remainingEvents;
      else delete manifest.pendingEvents;
      if (Object.keys(remainingReceipts).length > 0) manifest.pendingReceipts = remainingReceipts;
      else delete manifest.pendingReceipts;
      this.store.commitManifestClean(manifest);
    } catch {
      // Pending events/receipts remain inside the manifest for replay on next open.
    }
    return receipt;
  }

  private emptyManifest(scope: ExperienceScope, now: number): ScenarioManifest {
    return {
      schemaVersion: 1,
      workspaceId: scope.workspaceId,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
      revision: 0,
      revokeEpoch: 0,
      updatedAt: now,
      experiences: {},
    };
  }

  private loadManifestForScope(scope: ExperienceScope): ScenarioManifest | null {
    const manifest = this.store.loadManifest(scope.scenarioGeneration);
    if (manifest && manifest.scenarioId !== scope.scenarioId) {
      throw new RuntimeError("CONFLICT", "场景代次与场景不一致", { reasonCode: "scenario_generation_mismatch" });
    }
    return manifest;
  }

  private findExperience(manifest: ScenarioManifest, experienceId: string): ManifestExperience {
    const exp = manifest.experiences[experienceId];
    if (!exp) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
    return exp;
  }

  /** Resolve the per-method lock key for a command that only knows the experienceId. */
  private async lockForExperience<T>(scope: ExperienceScope, experienceId: string, fn: () => Promise<T>): Promise<T> {
    let methodKey: string | undefined;
    try {
      const manifest = this.store.loadManifest(scope.scenarioGeneration);
      methodKey = manifest?.experiences[experienceId]?.methodKey;
    } catch {
      methodKey = undefined;
    }
    return await this.store.lock(this.store.lockKey(scope.scenarioGeneration, methodKey), fn);
  }

  private resultOf(
    manifest: ScenarioManifest,
    exp: ManifestExperience,
    version: { versionId: string; digest: string },
  ): LifecycleResult {
    const review = exp.versions[version.versionId];
    if (!review) throw new RuntimeError("INTERNAL", "命令结果缺少复核记录");
    return {
      experienceId: exp.id,
      versionId: version.versionId,
      digest: version.digest,
      state: review.state,
      revision: exp.revision,
      manifestRevision: manifest.revision,
      review,
    };
  }

  private metaOf(exp: ManifestExperience, versionId: string): VersionMeta {
    const existing = exp.meta[versionId];
    if (existing) return existing;
    const created: VersionMeta = {};
    exp.meta[versionId] = created;
    return created;
  }

  private validateBodyAndSpec(body: unknown, matchSpec: unknown): { body: ExperienceBody; matchSpec: MatchSpec } {
    const b = ExperienceBodySchema.safeParse(body);
    if (!b.success) {
      throw new RuntimeError("INVALID_COMMAND", `经验正文不符合 schema：${b.error.issues[0]?.message ?? "invalid"}`);
    }
    const m = MatchSpecSchema.safeParse(matchSpec);
    if (!m.success) {
      throw new RuntimeError("INVALID_COMMAND", `匹配条件不符合 schema：${m.error.issues[0]?.message ?? "invalid"}`);
    }
    return { body: b.data, matchSpec: m.data };
  }

  private buildVersion(input: {
    experienceId: string;
    versionId: string;
    parentVersionId: string | null;
    body: ExperienceBody;
    matchSpec: MatchSpec;
    evidenceRefs: EvidenceRef[];
    dependencyRefs: DependencyRef[];
    expiresAt: number | null;
    author: ExperienceAuthor;
    createdAt: number;
  }): ExperienceVersion {
    const base = {
      versionId: input.versionId,
      experienceId: input.experienceId,
      parentVersionId: input.parentVersionId,
      schemaVersion: 1 as const,
      body: input.body,
      matchSpec: input.matchSpec,
      evidenceRefs: input.evidenceRefs,
      dependencyRefs: input.dependencyRefs,
      expiresAt: input.expiresAt,
      author: input.author,
      createdAt: input.createdAt,
    };
    return { ...base, digest: computeVersionDigest(base) };
  }

  private draftReview(version: ExperienceVersion): Review {
    return {
      versionId: version.versionId,
      digest: version.digest,
      state: "draft",
      revision: 1,
      calibrationRef: null,
      experimentRef: null,
      reviewerRef: null,
      reasonCodes: [],
      decidedAt: null,
    };
  }

  // ------------------------------ create ---------------------------------

  async createExperience(scope: ExperienceScope, input: CreateExperienceCommand): Promise<LifecycleResult> {
    const { body, matchSpec } = this.validateBodyAndSpec(input.body, input.matchSpec);
    const payloadDigest = commandPayloadDigest("createExperience", scope, input);
    return await this.store.lock(this.store.lockKey(scope.scenarioGeneration, input.methodKey), async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "createExperience", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope) ?? this.emptyManifest(scope, now);
      const existing = Object.values(manifest.experiences).find((e) => e.methodKey === input.methodKey);
      let exp: ManifestExperience;
      let parentVersionId: string | null = null;
      if (existing) {
        exp = existing;
        parentVersionId = exp.workingVersionId ?? exp.activeVersionId ?? null;
      } else {
        exp = {
          id: this.idFactory.experienceId(),
          family: input.family,
          methodKey: input.methodKey,
          revision: 0,
          activeVersionId: null,
          workingVersionId: null,
          createdAt: now,
          updatedAt: now,
          meta: {},
          versions: {},
        };
        if (manifest.experiences[exp.id]) {
          throw new RuntimeError("CONFLICT", "experienceId 冲突", { reasonCode: "id_conflict" });
        }
      }
      const versionId = this.idFactory.versionId();
      const version = this.buildVersion({
        experienceId: exp.id,
        versionId,
        parentVersionId,
        body,
        matchSpec,
        evidenceRefs: input.evidenceRefs ?? [],
        dependencyRefs: input.dependencyRefs ?? [],
        expiresAt: input.expiresAt ?? null,
        author: input.author,
        createdAt: now,
      });
      // Immutable version file first (orphans stay isolated if the manifest swap never happens).
      this.store.writeVersion(version);
      const events: DecisionEvent[] = [];
      // Supersede a previous non-active working version (active versions keep serving).
      if (exp.workingVersionId && exp.workingVersionId !== exp.activeVersionId) {
        const previous = exp.versions[exp.workingVersionId];
        if (previous && WORKING_STATES.has(previous.state)) {
          exp.versions[previous.versionId] = {
            ...previous,
            state: "superseded",
            revision: previous.revision + 1,
            decidedAt: now,
          };
          events.push(this.makeEvent(input.requestId, previous.versionId, previous.state, "superseded", input.author, "superseded_by_revision", now));
        }
      }
      exp.versions[versionId] = this.draftReview(version);
      this.metaOf(exp, versionId).answerLeak = reviewDraftForAnswerLeak(body);
      exp.revision += 1;
      exp.updatedAt = now;
      exp.workingVersionId = computeWorkingVersionId(exp);
      manifest.experiences[exp.id] = exp;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      events.push(this.makeEvent(input.requestId, versionId, null, "draft", input.author, existing ? "revised" : "created", now));
      const result = this.resultOf(manifest, exp, version);
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "createExperience",
        payloadDigest,
        experienceId: exp.id,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // ------------------------------ revise ---------------------------------

  async revise(scope: ExperienceScope, experienceId: string, input: ReviseCommand): Promise<LifecycleResult> {
    const { body, matchSpec } = this.validateBodyAndSpec(input.body, input.matchSpec);
    const payloadDigest = commandPayloadDigest("revise", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "revise", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const parentReview = exp.versions[input.parentVersionId];
      if (!parentReview) throw new RuntimeError("NOT_FOUND", `父版本不存在：${input.parentVersionId}`);
      if (parentReview.digest !== input.parentDigest) this.conflictDigest("父版本摘要不一致", exp.revision);
      const parentVersion = this.store.readVersion(experienceId, input.parentVersionId);
      if (!parentVersion) throw new RuntimeError("NOT_FOUND", `父版本文件不存在：${input.parentVersionId}`);
      if (parentVersion.digest !== input.parentDigest || parentVersion.digest !== parentReview.digest) {
        this.conflictDigest("父版本内容摘要不一致", exp.revision);
      }
      const versionId = this.idFactory.versionId();
      const version = this.buildVersion({
        experienceId,
        versionId,
        parentVersionId: input.parentVersionId,
        body,
        matchSpec,
        evidenceRefs: input.evidenceRefs ?? [],
        dependencyRefs: input.dependencyRefs ?? [],
        expiresAt: input.expiresAt ?? null,
        author: input.author,
        createdAt: now,
      });
      this.store.writeVersion(version);
      const events: DecisionEvent[] = [];
      // Previous working version (if different from the active pointer) becomes superseded.
      const previousWorkingId = exp.workingVersionId;
      if (previousWorkingId && previousWorkingId !== exp.activeVersionId) {
        const previous = exp.versions[previousWorkingId];
        if (previous && WORKING_STATES.has(previous.state)) {
          exp.versions[previousWorkingId] = {
            ...previous,
            state: "superseded",
            revision: previous.revision + 1,
            decidedAt: now,
          };
          events.push(this.makeEvent(input.requestId, previousWorkingId, previous.state, "superseded", input.author, "superseded_by_revision", now));
        }
      }
      exp.versions[versionId] = this.draftReview(version);
      this.metaOf(exp, versionId).answerLeak = reviewDraftForAnswerLeak(body);
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      events.push(this.makeEvent(input.requestId, versionId, null, "draft", input.author, "revised", now));
      const result = this.resultOf(manifest, exp, version);
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "revise",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // --------------------------- recordCalibration -------------------------

  async recordCalibration(scope: ExperienceScope, experienceId: string, input: RecordCalibrationCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("recordCalibration", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "recordCalibration", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      const review = exp.versions[input.versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`);
      if (exp.workingVersionId !== input.versionId || review.state !== "draft") {
        throw new RuntimeError("INVALID_STATE", "只有当前草稿版本可以登记校准结果", { reasonCode: "not_draft" });
      }
      if (
        review.digest !== input.digest ||
        input.result.versionId !== input.versionId ||
        input.result.digest !== input.digest
      ) {
        this.conflictDigest("校准结果与版本摘要不一致", exp.revision);
      }
      const version = this.store.readVersion(experienceId, input.versionId);
      if (!version) throw new RuntimeError("NOT_FOUND", `版本文件不存在：${input.versionId}`);
      if (version.digest !== input.digest) this.conflictDigest("版本文件摘要不一致", exp.revision);
      // Persist the calibration receipt first (content-free result + replay evidence).
      const calibration: CalibrationResult = {
        ...input.result,
        calibrationRef:
          input.result.calibrationRef ??
          `cal_${sha256Hex(canonicalJson({ ...input.result, calibrationRef: null })).slice(0, 16)}`,
      };
      this.store.writeCalibration(calibration);
      const meta = this.metaOf(exp, input.versionId);
      const answerLeak = input.answerLeak ?? meta.answerLeak ?? reviewDraftForAnswerLeak(version.body);
      meta.answerLeak = { ok: answerLeak.ok, reasonCodes: answerLeak.reasonCodes };
      const checksPassed = calibration.checks.every((c) => c.passed);
      const passed =
        calibration.structureAllowed &&
        calibration.complete &&
        checksPassed &&
        calibration.reasonCodes.length === 0 &&
        answerLeak.ok;
      const from = review.state;
      const next: Review = {
        ...review,
        calibrationRef: calibration.calibrationRef,
        revision: review.revision + 1,
        decidedAt: now,
        state: passed ? "eligible" : "draft",
        reasonCodes: passed
          ? []
          : clampCodes([
              ...calibration.reasonCodes,
              ...(answerLeak.ok ? [] : ["answer_leak"]),
            ]),
      };
      exp.versions[input.versionId] = next;
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [
        this.makeEvent(
          input.requestId,
          input.versionId,
          from,
          next.state,
          input.actor,
          passed ? "calibration_passed" : (next.reasonCodes[0] ?? "calibration_failed"),
          now,
        ),
      ];
      const result = this.resultOf(manifest, exp, version);
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "recordCalibration",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // --------------------------- startTesting ------------------------------

  async startTesting(scope: ExperienceScope, experienceId: string, input: StartTestingCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("startTesting", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "startTesting", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const review = exp.versions[input.versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`);
      if (exp.workingVersionId !== input.versionId) {
        throw new RuntimeError("INVALID_STATE", "只能对当前工作版本开始实验", { reasonCode: "not_working_version" });
      }
      if (review.state !== "eligible") {
        throw new RuntimeError("INVALID_STATE", "版本尚未通过校准，不能开始实验", { reasonCode: "not_eligible" });
      }
      if (review.digest !== input.digest) this.conflictDigest("版本摘要不一致", exp.revision);
      const inFlight = this.store
        .listExperiments(scope.scenarioGeneration)
        .find((e) => e.versionId === input.versionId && e.state === "in_flight");
      if (inFlight) {
        throw new RuntimeError("CONFLICT", "同一版本已有在途实验", { reasonCode: "IN_FLIGHT", retryable: true });
      }
      const existingBinding = this.store.getExperiment(input.experimentId);
      if (existingBinding && (existingBinding.versionId !== input.versionId || existingBinding.experienceId !== experienceId)) {
        throw new RuntimeError("CONFLICT", "experimentId 已绑定其他版本", { reasonCode: "experiment_conflict" });
      }
      this.store.writeExperiment({
        schemaVersion: 1,
        experimentId: input.experimentId,
        experienceId,
        versionId: input.versionId,
        digest: input.digest,
        state: "in_flight",
        receiptId: null,
        passed: null,
        startedAt: now,
        finishedAt: null,
        workspaceId: scope.workspaceId,
        scenarioId: scope.scenarioId,
        scenarioGeneration: scope.scenarioGeneration,
      });
      const from = review.state;
      exp.versions[input.versionId] = {
        ...review,
        state: "testing",
        experimentRef: input.experimentId,
        revision: review.revision + 1,
      };
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [this.makeEvent(input.requestId, input.versionId, from, "testing", input.actor, "experiment_started", now)];
      const result = { ...this.resultOf(manifest, exp, { versionId: input.versionId, digest: review.digest }) };
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "startTesting",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // --------------------------- finishTesting ------------------------------

  async finishTesting(scope: ExperienceScope, experienceId: string, input: FinishTestingCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("finishTesting", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "finishTesting", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const review = exp.versions[input.versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`);
      if (review.state !== "testing") {
        throw new RuntimeError("INVALID_STATE", "版本不在实验中", { reasonCode: "not_testing" });
      }
      if (review.experimentRef !== input.experimentId) {
        throw new RuntimeError("CONFLICT", "实验编号与冻结的实验引用不一致", { reasonCode: "experiment_mismatch" });
      }
      const binding = this.store.getExperiment(input.experimentId);
      if (!binding || binding.versionId !== input.versionId || binding.experienceId !== experienceId) {
        throw new RuntimeError("CONFLICT", "实验绑定不存在或与版本不匹配", { reasonCode: "experiment_mismatch" });
      }
      if (binding.state !== "in_flight") {
        throw new RuntimeError("CONFLICT", "实验绑定已结束", { reasonCode: "experiment_mismatch" });
      }
      this.store.writeExperiment({
        ...binding,
        state: "completed",
        receiptId: input.receiptId,
        passed: input.passed,
        finishedAt: now,
      });
      const meta = this.metaOf(exp, input.versionId);
      const from = review.state;
      const next: Review = input.passed
        ? {
            ...review,
            state: "pending_review",
            experimentRef: input.receiptId,
            revision: review.revision + 1,
            reasonCodes: [],
          }
        : {
            ...review,
            state: "eligible",
            experimentRef: null,
            revision: review.revision + 1,
            reasonCodes: ["experiment_failed"],
          };
      if (!input.passed) {
        meta.failedExperiment = { experimentId: input.experimentId, receiptId: input.receiptId, at: now };
      }
      exp.versions[input.versionId] = next;
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [
        this.makeEvent(
          input.requestId,
          input.versionId,
          from,
          next.state,
          input.actor,
          input.passed ? "experiment_passed" : (input.reasonCode ?? "experiment_failed"),
          now,
        ),
      ];
      const result = this.resultOf(manifest, exp, { versionId: input.versionId, digest: review.digest });
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "finishTesting",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // ------------------------------ approve --------------------------------

  async approve(scope: ExperienceScope, experienceId: string, input: ApproveCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("approve", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "approve", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const review = exp.versions[input.versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`);
      if (exp.workingVersionId !== input.versionId) {
        throw new RuntimeError("INVALID_STATE", "只能批准当前工作版本", { reasonCode: "not_working_version" });
      }
      if (review.state !== "pending_review") {
        throw new RuntimeError("INVALID_STATE", "版本不在待审批状态", { reasonCode: "not_pending_review" });
      }
      const version = this.store.readVersion(experienceId, input.versionId);
      if (!version) throw new RuntimeError("NOT_FOUND", `版本文件不存在：${input.versionId}`);
      if (review.digest !== input.digest || version.digest !== input.digest || computeVersionDigest(version) !== input.digest) {
        this.conflictDigest("审批摘要与当前版本内容不一致", exp.revision);
      }
      if (review.experimentRef === null || input.experimentRef !== review.experimentRef) {
        throw new RuntimeError("CONFLICT", "实验收据引用与冻结的实验引用不一致", { reasonCode: "experiment_mismatch" });
      }
      const events: DecisionEvent[] = [];
      const previousActiveId = exp.activeVersionId;
      if (previousActiveId && previousActiveId !== input.versionId) {
        const previous = exp.versions[previousActiveId];
        if (previous && (previous.state === "active" || previous.state === "paused")) {
          exp.versions[previousActiveId] = {
            ...previous,
            state: "superseded",
            revision: previous.revision + 1,
            decidedAt: now,
          };
          const previousMeta = exp.meta[previousActiveId];
          if (previousMeta) delete previousMeta.manualPause;
          events.push(this.makeEvent(input.requestId, previousActiveId, previous.state, "superseded", input.actor, "superseded_by_approval", now));
        }
      }
      const meta = this.metaOf(exp, input.versionId);
      delete meta.manualPause;
      if (input.reason) meta.approvalReason = clampText(input.reason, 300);
      exp.versions[input.versionId] = {
        ...review,
        state: "active",
        reviewerRef: input.reviewerRef,
        reasonCodes: [],
        decidedAt: now,
        revision: review.revision + 1,
      };
      exp.activeVersionId = input.versionId;
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      events.push(this.makeEvent(input.requestId, input.versionId, review.state, "active", input.actor, "approved", now));
      const result = this.resultOf(manifest, exp, { versionId: input.versionId, digest: review.digest });
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "approve",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // ------------------------------ reject ---------------------------------

  async reject(scope: ExperienceScope, experienceId: string, input: RejectCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("reject", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "reject", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const review = exp.versions[input.versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`);
      if (exp.workingVersionId !== input.versionId) {
        throw new RuntimeError("INVALID_STATE", "只能否决当前工作版本", { reasonCode: "not_working_version" });
      }
      if (review.state !== "pending_review") {
        throw new RuntimeError("INVALID_STATE", "版本不在待审批状态", { reasonCode: "not_pending_review" });
      }
      if (review.digest !== input.digest) this.conflictDigest("版本摘要不一致", exp.revision);
      const meta = this.metaOf(exp, input.versionId);
      meta.rejectedReason = clampText(input.reason, 300);
      exp.versions[input.versionId] = {
        ...review,
        state: "rejected",
        reasonCodes: ["rejected"],
        decidedAt: now,
        revision: review.revision + 1,
      };
      // Rejected is not a draft: working pointer is cleared (or falls back to active pointer).
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [this.makeEvent(input.requestId, input.versionId, review.state, "rejected", input.actor, "rejected", now)];
      const result = this.resultOf(manifest, exp, { versionId: input.versionId, digest: review.digest });
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "reject",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // ------------------------------ pause ----------------------------------

  async pause(scope: ExperienceScope, experienceId: string, input: PauseCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("pause", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "pause", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const versionId = input.versionId ?? exp.activeVersionId;
      if (!versionId) throw new RuntimeError("INVALID_STATE", "没有可暂停的生效版本", { reasonCode: "not_active" });
      const review = exp.versions[versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${versionId}`);
      if (exp.activeVersionId !== versionId || review.state !== "active") {
        throw new RuntimeError("INVALID_STATE", "只有生效版本可以暂停", { reasonCode: "not_active" });
      }
      if (input.digest !== undefined && input.digest !== review.digest) this.conflictDigest("版本摘要不一致", exp.revision);
      const meta = this.metaOf(exp, versionId);
      meta.manualPause = true;
      if (input.reason) meta.pauseReason = clampText(input.reason, 300);
      exp.versions[versionId] = {
        ...review,
        state: "paused",
        reasonCodes: ["manual_pause"],
        revision: review.revision + 1,
      };
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [this.makeEvent(input.requestId, versionId, "active", "paused", input.actor, "paused", now)];
      const result = this.resultOf(manifest, exp, { versionId, digest: review.digest });
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "pause",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // ------------------------------ resume ---------------------------------

  async resume(scope: ExperienceScope, experienceId: string, input: ResumeCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("resume", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "resume", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      this.conflictRevision(exp, input.expectedRevision);
      const versionId = input.versionId ?? exp.activeVersionId;
      if (!versionId) throw new RuntimeError("INVALID_STATE", "没有可恢复的暂停版本", { reasonCode: "not_paused" });
      const review = exp.versions[versionId];
      if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${versionId}`);
      if (review.state !== "paused") {
        throw new RuntimeError("INVALID_STATE", "只有暂停版本可以恢复", { reasonCode: "not_paused" });
      }
      if (input.digest !== undefined && input.digest !== review.digest) this.conflictDigest("版本摘要不一致", exp.revision);
      const newerActive = Object.entries(exp.versions).find(([vid, r]) => vid !== versionId && r.state === "active");
      if (newerActive) {
        throw new RuntimeError("CONFLICT", "已有新生效版本，不能恢复旧版本", { reasonCode: "newer_active_version" });
      }
      if (exp.activeVersionId !== versionId) {
        throw new RuntimeError("CONFLICT", "暂停版本不再是生效指针", { reasonCode: "newer_active_version" });
      }
      const meta = this.metaOf(exp, versionId);
      if (meta.manualPause !== true) {
        throw new RuntimeError("CONFLICT", "该暂停不是手动暂停，需要重新验证后才能恢复", {
          reasonCode: "revalidation_required",
          nextAction: "revalidate",
        });
      }
      delete meta.manualPause;
      exp.versions[versionId] = {
        ...review,
        state: "active",
        reasonCodes: [],
        revision: review.revision + 1,
      };
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [this.makeEvent(input.requestId, versionId, "paused", "active", input.actor, "resumed", now)];
      const result = this.resultOf(manifest, exp, { versionId, digest: review.digest });
      this.finalize(manifest, {
        requestId: input.requestId,
        command: "resume",
        payloadDigest,
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  // ------------------------------ revoke ---------------------------------

  async revoke(scope: ExperienceScope, experienceId: string, input: RevokeCommand): Promise<LifecycleResult> {
    const payloadDigest = commandPayloadDigest("revoke", scope, { experienceId, ...input });
    return await this.lockForExperience(scope, experienceId, async () => {
      const cached = this.checkReceipt<LifecycleResult>(input.requestId, "revoke", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      const exp = this.findExperience(manifest, experienceId);
      return await this.revokeLocked(scope, manifest, exp, input, payloadDigest, "revoke");
    });
  }

  /** Revoke under an already-held lock. Persists the revocation list entry BEFORE the manifest swap. */
  private async revokeLocked(
    scope: ExperienceScope,
    manifest: ScenarioManifest,
    exp: ManifestExperience,
    input: RevokeCommand,
    payloadDigest: string,
    command: string,
  ): Promise<LifecycleResult> {
    const now = this.now();
    if (input.expectedRevision !== undefined) this.conflictRevision(exp, input.expectedRevision);
    const review = exp.versions[input.versionId];
    if (!review) throw new RuntimeError("NOT_FOUND", `版本不存在：${input.versionId}`);
    if (review.state === "revoked") {
      throw new RuntimeError("INVALID_STATE", "版本已撤回，撤回不可重复或恢复", { reasonCode: "already_revoked" });
    }
    if (!USABLE_OR_IN_REVIEW.has(review.state)) {
      throw new RuntimeError("INVALID_STATE", "当前状态不允许撤回", { reasonCode: "revoke_not_allowed" });
    }
    if (input.digest !== undefined && input.digest !== review.digest) this.conflictDigest("版本摘要不一致", exp.revision);
    const meta = this.metaOf(exp, input.versionId);
    // Durable revocation list entry first: backup restore replays it so revoked versions never revive.
    this.store.appendRevocation(scope.scenarioGeneration, {
      experienceId: exp.id,
      versionId: input.versionId,
      reason: clampText(input.reason, 300),
      at: now,
      requestId: input.requestId,
    });
    const events: DecisionEvent[] = [];
    if (review.state === "testing") {
      // In-flight experiment loses eligibility; the receipt is kept and marked invalid.
      const experimentId = review.experimentRef;
      if (experimentId) {
        const binding = this.store.getExperiment(experimentId);
        if (binding && binding.state === "in_flight") {
          this.store.writeExperiment({ ...binding, state: "invalid", finishedAt: now, note: "revoked" });
        }
        meta.invalidatedReceipts = clampCodes([...(meta.invalidatedReceipts ?? []), experimentId]);
      }
    }
    delete meta.manualPause;
    exp.versions[input.versionId] = {
      ...review,
      state: "revoked",
      reasonCodes: ["revoked"],
      decidedAt: now,
      revision: review.revision + 1,
    };
    manifest.revokeEpoch += 1;
    if (exp.activeVersionId === input.versionId) exp.activeVersionId = null;
    exp.workingVersionId = computeWorkingVersionId(exp);
    exp.revision += 1;
    exp.updatedAt = now;
    manifest.revision += 1;
    manifest.updatedAt = now;
    assertManifestInvariants(exp);
    events.push(this.makeEvent(input.requestId, input.versionId, review.state, "revoked", input.actor, "revoked", now));
    const result = this.resultOf(manifest, exp, { versionId: input.versionId, digest: review.digest });
    this.finalize(manifest, {
      requestId: input.requestId,
      command,
      payloadDigest,
      experienceId: exp.id,
      result,
      createdAt: now,
    }, events);
    return result;
  }

  // ------------------------------ markStale ------------------------------

  /**
   * E04 invalidation: active|paused|pending_review|testing|eligible -> stale.
   * draft/rejected/superseded/revoked are unchanged (returns the current view).
   */
  async markStale(
    scope: ExperienceScope,
    experienceId: string,
    versionId: string,
    reasonCode: string,
    actor?: ExperienceAuthor,
    requestId?: string,
  ): Promise<LifecycleResult | null> {
    return await this.lockForExperience(scope, experienceId, async () => {
      const now = this.now();
      const manifest = this.loadManifestForScope(scope);
      if (!manifest) return null;
      const exp = manifest.experiences[experienceId];
      if (!exp) return null;
      const review = exp.versions[versionId];
      if (!review) return null;
      if (!USABLE_OR_IN_REVIEW.has(review.state)) {
        return this.resultOf(manifest, exp, { versionId, digest: review.digest });
      }
      const commandId = requestId ?? `stale:${experienceId}:${versionId}:${reasonCode}:${review.revision}`;
      const meta = this.metaOf(exp, versionId);
      if (review.state === "testing") {
        const experimentId = review.experimentRef;
        if (experimentId) {
          const binding = this.store.getExperiment(experimentId);
          if (binding && binding.state === "in_flight") {
            this.store.writeExperiment({ ...binding, state: "invalid", finishedAt: now, note: `stale:${reasonCode}` });
          }
          meta.invalidatedReceipts = clampCodes([...(meta.invalidatedReceipts ?? []), experimentId]);
        }
      }
      meta.staleReason = clampText(reasonCode, 80);
      delete meta.manualPause;
      exp.versions[versionId] = {
        ...review,
        state: "stale",
        reasonCodes: [clampText(reasonCode, 80)],
        decidedAt: now,
        revision: review.revision + 1,
      };
      if (exp.activeVersionId === versionId) exp.activeVersionId = null;
      exp.workingVersionId = computeWorkingVersionId(exp);
      exp.revision += 1;
      exp.updatedAt = now;
      manifest.revision += 1;
      manifest.updatedAt = now;
      assertManifestInvariants(exp);
      const events = [
        this.makeEvent(
          commandId,
          versionId,
          review.state,
          "stale",
          actor ?? { role: "system", id: "m8-invalidator" },
          reasonCode,
          now,
        ),
      ];
      const result = this.resultOf(manifest, exp, { versionId, digest: review.digest });
      this.finalize(manifest, {
        requestId: commandId,
        command: "markStale",
        payloadDigest: commandPayloadDigest("markStale", scope, { experienceId, versionId, reasonCode }),
        experienceId,
        result,
        createdAt: now,
      }, events);
      return result;
    });
  }

  /**
   * Observe expiry: persist `stale` with reason `expired` for versions whose
   * effective expiry has passed. Effective expiry is still computed by callers
   * on every request (now >= expiresAt); this only materializes the state.
   */
  async expireObserved(
    scope: { workspaceId: string; scenarioGeneration: string },
    at: number,
    actor?: ExperienceAuthor,
  ): Promise<{ staleVersionIds: string[] }> {
    const manifest = this.store.loadManifest(scope.scenarioGeneration);
    const stale: string[] = [];
    if (!manifest) return { staleVersionIds: stale };
    const fullScope: ExperienceScope = {
      workspaceId: manifest.workspaceId,
      scenarioId: manifest.scenarioId,
      scenarioGeneration: manifest.scenarioGeneration,
    };
    for (const exp of Object.values(manifest.experiences)) {
      for (const [versionId, review] of Object.entries(exp.versions)) {
        if (!USABLE_OR_IN_REVIEW.has(review.state)) continue;
        let version: ExperienceVersion | null = null;
        try {
          version = this.store.readVersion(exp.id, versionId);
        } catch {
          version = null;
        }
        if (!version || version.expiresAt === null) continue;
        if (at >= version.expiresAt) {
          await this.markStale(fullScope, exp.id, versionId, "expired", actor, `expire:${exp.id}:${versionId}:${version.expiresAt}`);
          stale.push(versionId);
        }
      }
    }
    return { staleVersionIds: stale };
  }

  // ------------------------------ views ----------------------------------

  private buildVersionSummary(version: ExperienceVersion | null, review: Review): ExperienceVersionSummary {
    const refs = version?.evidenceRefs ?? [];
    const originFamilies = new Set(refs.filter((r) => r.role === "origin").map((r) => r.eventFamilyId));
    const independent = new Set(
      refs
        .filter((r) => r.role !== "origin")
        .map((r) => r.eventFamilyId)
        .filter((f) => f.length > 0 && f !== "unknown" && !originFamilies.has(f)),
    );
    return {
      versionId: review.versionId,
      parentVersionId: version?.parentVersionId ?? null,
      state: review.state,
      title: version?.body.title ?? "",
      when: version?.body.when ?? "",
      expiresAt: version?.expiresAt ?? null,
      author: version?.author ?? { role: "system", id: "unknown" },
      createdAt: version?.createdAt ?? 0,
      digest: review.digest,
      evidenceCount: refs.length,
      independentEventFamilies: independent.size,
      hasCounterexample: refs.some((r) => r.role === "counterexample"),
      calibrationRef: review.calibrationRef,
      experimentRef: review.experimentRef,
      reviewerRef: review.reviewerRef,
      reasonCodes: review.reasonCodes,
      decidedAt: review.decidedAt,
    };
  }

  private readVersionSafe(experienceId: string, versionId: string): ExperienceVersion | null {
    try {
      return this.store.readVersion(experienceId, versionId);
    } catch {
      return null;
    }
  }

  private statusLabel(exp: ManifestExperience): string {
    const active = exp.activeVersionId ? exp.versions[exp.activeVersionId] : undefined;
    if (active?.state === "active") return "approved";
    if (active?.state === "paused") return "paused";
    if (exp.workingVersionId) {
      const working = exp.versions[exp.workingVersionId];
      if (working && WORKING_STATES.has(working.state)) return working.state;
    }
    const states = Object.values(exp.versions).map((r) => r.state);
    for (const candidate of ["pending_review", "testing", "eligible", "stale", "revoked", "rejected", "superseded"] as const) {
      if (states.includes(candidate)) return candidate;
    }
    return "draft";
  }

  private allowedActions(exp: ManifestExperience): ExperienceAction[] {
    const actions = new Set<ExperienceAction>(["revise", "archive"]);
    const states: ExperienceVersionState[] = [];
    if (exp.activeVersionId && exp.versions[exp.activeVersionId]) states.push(exp.versions[exp.activeVersionId]!.state);
    if (exp.workingVersionId && exp.versions[exp.workingVersionId]) states.push(exp.versions[exp.workingVersionId]!.state);
    for (const state of states) {
      if (state === "draft") {
        actions.add("calibrate");
        actions.add("preview");
      } else if (state === "eligible") {
        actions.add("preview");
        actions.add("start_experiment");
        actions.add("revoke");
      } else if (state === "testing") {
        actions.add("revoke");
      } else if (state === "pending_review") {
        actions.add("approve");
        actions.add("reject");
        actions.add("revoke");
      } else if (state === "active") {
        actions.add("pause");
        actions.add("revoke");
      } else if (state === "paused") {
        actions.add("resume");
        actions.add("revoke");
      }
    }
    return [...actions];
  }

  private buildSummary(exp: ManifestExperience, versions: Map<string, ExperienceVersion | null>): ExperienceSummary {
    const activeVersion = exp.activeVersionId ? exp.versions[exp.activeVersionId] ?? null : null;
    const workingVersion = exp.workingVersionId ? exp.versions[exp.workingVersionId] ?? null : null;
    let lastVerifiedAt: number | null = null;
    for (const version of versions.values()) {
      if (!version) continue;
      for (const ref of version.evidenceRefs) {
        if (lastVerifiedAt === null || ref.verifiedAt > lastVerifiedAt) lastVerifiedAt = ref.verifiedAt;
      }
    }
    return {
      id: exp.id,
      workspaceId: this.store.workspaceId,
      scenarioId: "",
      scenarioGeneration: "",
      family: exp.family,
      methodKey: exp.methodKey,
      revision: exp.revision,
      activeVersionId: exp.activeVersionId,
      workingVersionId: exp.workingVersionId,
      createdAt: exp.createdAt,
      updatedAt: exp.updatedAt,
      status: this.statusLabel(exp),
      active: activeVersion ? this.buildVersionSummary(versions.get(activeVersion.versionId) ?? null, activeVersion) : null,
      working: workingVersion ? this.buildVersionSummary(versions.get(workingVersion.versionId) ?? null, workingVersion) : null,
      lastVerifiedAt,
      lastUsedAt: null,
      policyMode: "off",
      acceptedCount: 0,
      rejectedCount: 0,
    };
  }

  private readVersionsFor(exp: ManifestExperience): Map<string, ExperienceVersion | null> {
    const map = new Map<string, ExperienceVersion | null>();
    for (const versionId of Object.keys(exp.versions)) {
      map.set(versionId, this.readVersionSafe(exp.id, versionId));
    }
    return map;
  }

  private summaryFor(manifest: ScenarioManifest, exp: ManifestExperience, versions: Map<string, ExperienceVersion | null>): ExperienceSummary {
    const summary = this.buildSummary(exp, versions);
    summary.scenarioId = manifest.scenarioId;
    summary.scenarioGeneration = manifest.scenarioGeneration;
    return summary;
  }

  async listExperiences(
    scope: { workspaceId: string; scenarioGeneration: string },
    query: { scenarioId?: string; state?: ExperienceVersionState; methodKey?: string; cursor?: string; limit?: number } = {},
  ): Promise<ExperienceSummary[]> {
    const manifest = this.store.loadManifest(scope.scenarioGeneration);
    if (!manifest) return [];
    if (query.scenarioId && manifest.scenarioId !== query.scenarioId) return [];
    let cursorId: string | null = null;
    if (query.cursor) {
      try {
        cursorId = Buffer.from(query.cursor, "base64url").toString("utf8");
      } catch {
        cursorId = null;
      }
    }
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 100)));
    const items: ExperienceSummary[] = [];
    for (const exp of Object.values(manifest.experiences).sort((a, b) => a.id.localeCompare(b.id))) {
      if (query.methodKey && exp.methodKey !== query.methodKey) continue;
      if (query.state && !Object.values(exp.versions).some((r) => r.state === query.state)) continue;
      if (cursorId !== null && exp.id <= cursorId) continue;
      items.push(this.summaryFor(manifest, exp, this.readVersionsFor(exp)));
      if (items.length >= limit) break;
    }
    return items;
  }

  async getExperienceView(scope: { workspaceId: string; scenarioGeneration: string }, experienceId: string): Promise<ExperienceDetailView | null> {
    const manifest = this.store.loadManifest(scope.scenarioGeneration);
    if (!manifest) return null;
    const exp = manifest.experiences[experienceId];
    if (!exp) return null;
    const versions = this.readVersionsFor(exp);
    const summary = this.summaryFor(manifest, exp, versions);
    const experience: Experience = {
      id: exp.id,
      workspaceId: manifest.workspaceId,
      scenarioId: manifest.scenarioId,
      scenarioGeneration: manifest.scenarioGeneration,
      family: exp.family,
      methodKey: exp.methodKey,
      revision: exp.revision,
      activeVersionId: exp.activeVersionId,
      workingVersionId: exp.workingVersionId,
      createdAt: exp.createdAt,
      updatedAt: exp.updatedAt,
    };
    const versionSummaries = Object.values(exp.versions)
      .sort((a, b) => (versions.get(a.versionId)?.createdAt ?? 0) - (versions.get(b.versionId)?.createdAt ?? 0) || a.versionId.localeCompare(b.versionId))
      .map((review) => this.buildVersionSummary(versions.get(review.versionId) ?? null, review));
    const buildView = (versionId: string | null): ExperienceVersionView | null => {
      if (!versionId) return null;
      const review = exp.versions[versionId];
      const version = versions.get(versionId) ?? null;
      if (!review || !version) return null;
      let parent: { versionId: string; digest: string } | null = null;
      if (version.parentVersionId) {
        const parentReview = exp.versions[version.parentVersionId];
        const parentVersion = versions.get(version.parentVersionId) ?? this.readVersionSafe(exp.id, version.parentVersionId);
        const digest = parentReview?.digest ?? parentVersion?.digest;
        if (digest) parent = { versionId: version.parentVersionId, digest };
      }
      const parentVersion = version.parentVersionId
        ? versions.get(version.parentVersionId) ?? this.readVersionSafe(exp.id, version.parentVersionId)
        : null;
      const diffFromParent: Array<{ field: string; before: unknown; after: unknown }> = [];
      if (parentVersion) {
        const fields: Array<{ field: string; before: unknown; after: unknown }> = [
          { field: "body.title", before: parentVersion.body.title, after: version.body.title },
          { field: "body.when", before: parentVersion.body.when, after: version.body.when },
          { field: "body.method", before: parentVersion.body.method, after: version.body.method },
          { field: "body.limits", before: parentVersion.body.limits, after: version.body.limits },
          { field: "body.verify", before: parentVersion.body.verify, after: version.body.verify },
          { field: "matchSpec", before: parentVersion.matchSpec, after: version.matchSpec },
          { field: "evidenceRefs", before: parentVersion.evidenceRefs, after: version.evidenceRefs },
          { field: "dependencyRefs", before: parentVersion.dependencyRefs, after: version.dependencyRefs },
          { field: "expiresAt", before: parentVersion.expiresAt, after: version.expiresAt },
        ];
        for (const f of fields) {
          if (canonicalJson(f.before) !== canonicalJson(f.after)) diffFromParent.push(f);
        }
      }
      return {
        version,
        review,
        parent,
        diffFromParent,
        // Evidence status is enriched by the service layer via the EvidenceProvider.
        sourceSummaries: version.evidenceRefs.map((ref) => ({ ...ref, status: "unavailable" as const, statusReason: "not_verified" })),
        calibration: review.calibrationRef ? this.store.getCalibration(review.calibrationRef) : null,
        receipt: null,
      };
    };
    return {
      experience,
      summary,
      activeVersion: buildView(exp.activeVersionId),
      workingVersion: buildView(exp.workingVersionId),
      versions: versionSummaries,
      allowedActions: this.allowedActions(exp),
      blockedReasons: [],
      policy: null,
      feedbackConflicts: null,
    };
  }

  // ------------------------------ purge ----------------------------------

  private purgeTargetVersionIds(experienceId: string, exp: ManifestExperience | null, requested?: string[]): string[] {
    const known = new Set<string>([...(exp ? Object.keys(exp.versions) : []), ...this.store.listVersionFiles(experienceId)]);
    if (requested) return [...new Set(requested)].filter((id) => known.has(id)).sort();
    return [...known].sort();
  }

  private releaseIdsFor(experienceId: string, versionIds: string[], exp: ManifestExperience | null): string[] {
    const ids = new Set<string>();
    for (const versionId of versionIds) {
      const version = this.readVersionSafe(experienceId, versionId);
      const refs = version?.evidenceRefs ?? [];
      for (const ref of refs) {
        if (ref.kind === "release") ids.add(ref.id);
      }
      void exp;
    }
    return [...ids].sort();
  }

  async previewPurge(
    scope: ExperienceScope,
    experienceId: string,
    options: { versionIds?: string[] } = {},
  ): Promise<PurgePreview> {
    const now = this.now();
    const manifest = this.loadManifestForScope(scope);
    const exp = manifest?.experiences[experienceId] ?? null;
    const tombstone = this.store.readTombstone(experienceId);
    if (!exp && !tombstone) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
    const targets = this.purgeTargetVersionIds(experienceId, exp, options.versionIds ?? tombstone?.purgedVersionIds);
    const targetRows = targets.map((versionId) => {
      const review = exp?.versions[versionId];
      const version = this.readVersionSafe(experienceId, versionId);
      return {
        versionId,
        state: (review?.state ?? "draft") as ExperienceVersionState,
        title: version?.body.title ?? "",
        digest: review?.digest ?? version?.digest ?? "0".repeat(64),
      };
    });
    const retainedReleases = this.releaseIdsFor(experienceId, targets, exp);
    const previewRef = `pp_${sha256Hex(canonicalJson({ experienceId, targets, now })).slice(0, 20)}`;
    return {
      previewRef,
      experienceId,
      targets: targetRows,
      retained: [
        `tombstones/${experienceId}.json`,
        `receipts/purges/purge-${sha256Hex(options.versionIds ? "partial" : "full").slice(0, 8)}.json`,
        `events/${scope.scenarioGeneration}.jsonl`,
        "revocations/<scenarioGeneration>.json",
      ],
      retainedReleases,
      expiresAt: now + 10 * 60 * 1000,
    };
  }

  /**
   * E04 purge: revokes first (if needed), persists a purge intent (resumable),
   * removes version files / calibration receipts / experiment bindings /
   * extraction records / caches, and keeps a minimal content-free tombstone +
   * operation receipt. Independent release records are never touched.
   */
  async purge(scope: ExperienceScope, experienceId: string, input: PurgeCommand): Promise<PurgeOutcome> {
    const payloadDigest = commandPayloadDigest("purge", scope, { experienceId, ...input });
    const intentForKey = this.store.readPurgeRecord(input.requestId);
    const manifestForKey = this.store.loadManifest(scope.scenarioGeneration);
    const methodKey = manifestForKey?.experiences[experienceId]?.methodKey ?? intentForKey?.methodKey;
    return await this.store.lock(this.store.lockKey(scope.scenarioGeneration, methodKey), async () => {
      const cached = this.checkReceipt<PurgeOutcome>(input.requestId, "purge", payloadDigest, scope.scenarioGeneration);
      if (cached) return cached;
      const now = this.now();
      const intent = this.store.readPurgeRecord(input.requestId);
      if (intent && (intent.experienceId !== experienceId || (intent.workspaceId !== scope.workspaceId))) {
        throw new RuntimeError("CONFLICT", "requestId 已用于其他清除目标", { reasonCode: "request_conflict" });
      }
      const manifest = this.loadManifestForScope(scope);
      const exp = manifest?.experiences[experienceId] ?? null;
      const tombstone = this.store.readTombstone(experienceId);
      if (!exp && !intent && !tombstone) {
        throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
      }
      const targets = intent
        ? [...intent.targets].sort()
        : this.purgeTargetVersionIds(experienceId, exp, input.versionIds);
      let revoked = intent?.revoked ?? false;
      const startedAt = intent?.startedAt ?? now;

      // 1. Revoke any usable/in-review target version first (durable revocation list).
      if (exp && manifest) {
        for (const versionId of targets) {
          const review = exp.versions[versionId];
          if (!review || !USABLE_OR_IN_REVIEW.has(review.state)) continue;
          const internalRequestId = `${input.requestId}#revoke:${versionId}`;
          const internalDigest = commandPayloadDigest("revoke", scope, {
            experienceId,
            versionId,
            expectedRevision: exp.revision,
            reason: "purge",
            actor: input.actor,
          });
          // Internal revocations always run under the held lock (no nested lock acquisition).
          const already = this.store.getReceipt(internalRequestId, scope.scenarioGeneration);
          if (!already) {
            await this.revokeLocked(
              scope,
              manifest,
              exp,
              { requestId: internalRequestId, versionId, reason: "purge", actor: input.actor },
              internalDigest,
              "revoke",
            );
          }
          revoked = true;
        }
        // Persist intent BEFORE any deletion (resumable).
        this.store.writePurgeRecord({
          schemaVersion: 1,
          requestId: input.requestId,
          experienceId,
          workspaceId: scope.workspaceId,
          scenarioId: scope.scenarioId,
          scenarioGeneration: scope.scenarioGeneration,
          methodKey: exp.methodKey,
          targets,
          revoked,
          startedAt,
          status: "in_progress",
          completedAt: null,
          result: null,
        });
        // 2. Atomically remove the target versions from the manifest (cards become unreachable).
        const purgedCalibrations: string[] = [];
        for (const versionId of targets) {
          const review = exp.versions[versionId];
          if (review?.calibrationRef) purgedCalibrations.push(review.calibrationRef);
          delete exp.versions[versionId];
          delete exp.meta[versionId];
        }
        if (exp.activeVersionId && targets.includes(exp.activeVersionId)) exp.activeVersionId = null;
        exp.workingVersionId = computeWorkingVersionId(exp);
        const remainingInManifest = Object.keys(exp.versions).length;
        if (remainingInManifest === 0 && !exp.activeVersionId) {
          delete manifest.experiences[experienceId];
        } else {
          exp.revision += 1;
          exp.updatedAt = now;
          manifest.experiences[experienceId] = exp;
        }
        manifest.revision += 1;
        manifest.updatedAt = now;
        this.store.commitManifest(manifest);
        // 3. Content-free tombstone.
        const retainedReleases = [...new Set([...(tombstone?.retainedReleases ?? []), ...this.releaseIdsFor(experienceId, targets, exp)])].sort();
        this.store.writeTombstone({
          schemaVersion: 1,
          experienceId,
          workspaceId: scope.workspaceId,
          scenarioId: scope.scenarioId,
          scenarioGeneration: scope.scenarioGeneration,
          methodKey: exp.methodKey,
          purgedVersionIds: [...new Set([...(tombstone?.purgedVersionIds ?? []), ...targets])].sort(),
          retainedReleases,
          purgedAt: now,
        });
        // 4. Delete content: version files, calibration receipts, experiment bindings, extraction records.
        for (const versionId of targets) {
          this.purgeHooks.beforeDeleteVersionFile?.(experienceId, versionId);
          this.store.deleteVersionFile(experienceId, versionId);
        }
        for (const ref of purgedCalibrations) this.store.deleteCalibration(ref);
        this.purgeAuxiliaryRecords(experienceId, targets);
        if (remainingInManifest === 0 && !exp.activeVersionId) {
          this.store.removeExperienceCardDir(experienceId);
        }
      } else {
        // Resume path: the manifest entry is already gone; finish file cleanup from the intent/tombstone.
        for (const versionId of targets) {
          if (!this.store.versionExists(experienceId, versionId)) continue;
          this.purgeHooks.beforeDeleteVersionFile?.(experienceId, versionId);
          this.store.deleteVersionFile(experienceId, versionId);
        }
        this.purgeAuxiliaryRecords(experienceId, targets);
        if (targets.every((v) => !this.store.versionExists(experienceId, v))) {
          this.store.removeExperienceCardDir(experienceId);
        }
      }

      // 5. Compute what remains and finalize.
      const currentManifest = this.loadManifestForScope(scope);
      const currentExp = currentManifest?.experiences[experienceId] ?? null;
      const remainingVersionIds = targets.filter(
        (versionId) => this.store.versionExists(experienceId, versionId) || Boolean(currentExp?.versions[versionId]),
      );
      const removedVersionIds = targets.filter((v) => !remainingVersionIds.includes(v));
      const complete = remainingVersionIds.length === 0;
      const result: PurgeOutcome = {
        experienceId,
        revoked,
        removedVersionIds,
        remainingVersionIds,
        complete,
        nextAction: complete ? null : "retry_purge",
        targetVersionIds: targets,
      };
      if (complete) {
        this.store.writePurgeRecord({
          schemaVersion: 1,
          requestId: input.requestId,
          experienceId,
          workspaceId: scope.workspaceId,
          scenarioId: scope.scenarioId,
          scenarioGeneration: scope.scenarioGeneration,
          methodKey: intent?.methodKey ?? exp?.methodKey,
          targets,
          revoked,
          startedAt,
          status: "complete",
          completedAt: now,
          result,
        });
        this.store.writeReceipt({
          schemaVersion: 1,
          requestId: input.requestId,
          command: "purge",
          payloadDigest,
          workspaceId: scope.workspaceId,
          scenarioId: scope.scenarioId,
          scenarioGeneration: scope.scenarioGeneration,
          experienceId,
          result,
          eventIds: [],
          createdAt: now,
        });
      }
      return result;
    });
  }

  /** Remove experiment bindings + extraction records that reference purged versions. */
  private purgeAuxiliaryRecords(experienceId: string, versionIds: string[]): void {
    const targets = new Set(versionIds);
    for (const binding of this.store.listExperiments()) {
      if (binding.experienceId === experienceId && targets.has(binding.versionId)) {
        this.store.deleteExperiment(binding.experimentId);
      }
    }
    for (const record of this.store.listExtractions()) {
      if (record.experienceId === experienceId && targets.has(record.versionId)) {
        this.store.deleteExtraction(record.key);
      }
    }
  }
}
