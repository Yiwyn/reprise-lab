// ---------------------------------------------------------------------------
// M8.2 E04 — reverse references, invalidation, authority validity checks,
// purge and backup-restore replay.
//
//  - buildReverseIndex(store) maps source / resource / fact / grant /
//    capability / scenario_generation -> affected versions.
//  - RevocationManager.recordDependencyInvalidation(): durable invalidation
//    list + persisted invalidationEpoch + markStale on affected versions +
//    cache-clear hook (onInvalidate).
//  - RevocationManager.replayOnRestore(): re-applies revocation and
//    invalidation lists to manifests after a backup/restore, so old versions
//    never revive even when the manifest predates the revoke.
//  - checkVersionValidity(): authoritative per-request check (expiry, revoked,
//    resource/fact/grant/capability deps, evidence re-read). Fail closed:
//    timeout/unavailable -> evidence_unknown, skip the card, never block chat.
//  - purgeExperience(): preview + revoke + resumable content removal with a
//    content-free tombstone and operation receipt. Independent release records
//    are never removed.
// ---------------------------------------------------------------------------
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  Experience,
  ExperienceAuthor,
  ExperienceVersion,
  ExperienceVersionState,
  PurgePreview,
  PurgeResult,
  RecallExclusionReason,
  Review,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { EvidenceProvider, EvidenceScopeRef } from "./contracts.js";
import {
  ExperienceLifecycle,
  computeWorkingVersionId,
  type ExperienceLifecycleOptions,
  type ExperienceScope,
  type PurgeOutcome,
} from "./lifecycle.js";
import type { ExperienceStore, InvalidationEntry, InvalidationKind } from "./store.js";

const USABLE_OR_IN_REVIEW: ReadonlySet<ExperienceVersionState> = new Set([
  "eligible",
  "testing",
  "pending_review",
  "active",
  "paused",
]);

// ---------------------------------------------------------------------------
// Reverse index
// ---------------------------------------------------------------------------

export interface ReverseRef {
  experienceId: string;
  versionId: string;
  scenarioId: string;
  scenarioGeneration: string;
  methodKey: string;
  state: ExperienceVersionState;
}

export interface ReverseIndex {
  bySource: Map<string, ReverseRef[]>;
  byResource: Map<string, ReverseRef[]>;
  byFact: Map<string, ReverseRef[]>;
  byGrant: Map<string, ReverseRef[]>;
  byCapability: Map<string, ReverseRef[]>;
  byScenarioGeneration: Map<string, ReverseRef[]>;
}

function addRef(map: Map<string, ReverseRef[]>, key: string, ref: ReverseRef): void {
  if (!key) return;
  const list = map.get(key);
  if (!list) {
    map.set(key, [ref]);
    return;
  }
  // One entry per (experienceId, versionId) per bucket even when several refs point at the same key.
  if (list.some((r) => r.experienceId === ref.experienceId && r.versionId === ref.versionId)) return;
  list.push(ref);
}

function readVersionSafe(store: ExperienceStore, experienceId: string, versionId: string): ExperienceVersion | null {
  try {
    return store.readVersion(experienceId, versionId);
  } catch {
    return null;
  }
}

/**
 * Build the reverse-reference index for a workspace:
 *   evidence source (`<kind>:<id>`) / dependency resource key / fact key /
 *   grant key / capability key / scenario generation -> affected versions.
 */
export function buildReverseIndex(store: ExperienceStore, workspaceId?: string): ReverseIndex {
  const index: ReverseIndex = {
    bySource: new Map(),
    byResource: new Map(),
    byFact: new Map(),
    byGrant: new Map(),
    byCapability: new Map(),
    byScenarioGeneration: new Map(),
  };
  for (const manifest of store.listManifests(workspaceId)) {
    for (const exp of Object.values(manifest.experiences)) {
      for (const [versionId, review] of Object.entries(exp.versions)) {
        const version = readVersionSafe(store, exp.id, versionId);
        if (!version) continue;
        const ref: ReverseRef = {
          experienceId: exp.id,
          versionId,
          scenarioId: manifest.scenarioId,
          scenarioGeneration: manifest.scenarioGeneration,
          methodKey: exp.methodKey,
          state: review.state,
        };
        for (const ev of version.evidenceRefs) {
          addRef(index.bySource, `${ev.kind}:${ev.id}`, ref);
          if (ev.grantRef) addRef(index.byGrant, ev.grantRef, ref);
        }
        for (const dep of version.dependencyRefs) {
          if (dep.kind === "resource") addRef(index.byResource, dep.key, ref);
          else if (dep.kind === "fact") addRef(index.byFact, dep.key, ref);
          else if (dep.kind === "grant") addRef(index.byGrant, dep.key, ref);
          else if (dep.kind === "capability") addRef(index.byCapability, dep.key, ref);
          else if (dep.kind === "scenario_generation") addRef(index.byScenarioGeneration, dep.key, ref);
        }
        addRef(index.byScenarioGeneration, manifest.scenarioGeneration, ref);
        addRef(index.byScenarioGeneration, `${manifest.scenarioId}:${manifest.scenarioGeneration}`, ref);
      }
    }
  }
  return index;
}

/** Entries in an index bucket that are still usable or in review. */
export function usableAffected(entries: ReverseRef[] | undefined, scenarioGeneration?: string): ReverseRef[] {
  return (entries ?? []).filter(
    (e) => USABLE_OR_IN_REVIEW.has(e.state) && (!scenarioGeneration || e.scenarioGeneration === scenarioGeneration),
  );
}

// ---------------------------------------------------------------------------
// Authoritative per-request validity check
// ---------------------------------------------------------------------------

export interface GrantStatus {
  validUntil?: number | null;
  revoked?: boolean;
}

export interface VersionValidityInput {
  version: ExperienceVersion;
  experience: Pick<Experience, "id" | "workspaceId" | "scenarioId" | "scenarioGeneration" | "family" | "methodKey">;
  review?: Pick<Review, "state"> | null;
  state?: ExperienceVersionState;
  scope: { workspaceId: string; scenarioId: string | null; scenarioGeneration: string | null; channel: "web" | "api" };
  now: number;
  evidence: EvidenceProvider;
  /** Current resource generations keyed `resource:<key>` (or bare `<key>`). */
  resourceStatus?: Record<string, string>;
  /** Current fact values/digests keyed `fact:<key>` (or bare `<key>`). */
  factValues?: Record<string, string>;
  grants?: Record<string, GrantStatus>;
  capabilities?: string[];
  timeoutMs?: number;
}

export interface VersionValidity {
  valid: boolean;
  reason: RecallExclusionReason | null;
  detail?: string | null;
}

const DEFAULT_VALIDITY_TIMEOUT_MS = 200;

async function readEvidenceWithTimeout(
  evidence: EvidenceProvider,
  sourceRef: { kind: "release" | "eval_run" | "comparable_retest" | "feedback" | "manual"; id: string; revision?: string },
  scope: EvidenceScopeRef,
  timeoutMs: number,
): Promise<"verified" | "not_verified"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = Promise.resolve()
      .then(() => evidence.read(sourceRef, scope))
      .then((r) => (r && r.status === "verified" ? ("verified" as const) : ("not_verified" as const)))
      .catch(() => "not_verified" as const);
    const timeout = new Promise<"not_verified">((resolve) => {
      timer = setTimeout(() => resolve("not_verified"), timeoutMs);
      if (typeof timer === "object" && timer && "unref" in timer) (timer as { unref(): void }).unref();
    });
    return await Promise.race([read, timeout]);
  } catch {
    return "not_verified";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Authoritative per-request check. Never throws; fail closed (skip the card,
 * never block chat). Returns `{ valid, reason }` where reason is a
 * RecallExclusionReason.
 */
export async function checkVersionValidity(input: VersionValidityInput): Promise<VersionValidity> {
  try {
    const { version, experience, scope, now } = input;
    // 0. Scope must be the exact workspace + scenario generation of the card.
    if (
      scope.workspaceId !== experience.workspaceId ||
      scope.scenarioId !== experience.scenarioId ||
      scope.scenarioGeneration !== experience.scenarioGeneration
    ) {
      return { valid: false, reason: "scope_unresolved", detail: "scope" };
    }
    // 1. Review state.
    const state = input.state ?? input.review?.state ?? "draft";
    if (state === "revoked") return { valid: false, reason: "revoked", detail: "revoked" };
    if (state === "stale") return { valid: false, reason: "dependency_changed", detail: "stale" };
    if (state !== "active") return { valid: false, reason: "not_active", detail: state };

    // 2. Expiry boundary: now >= expiresAt.
    if (version.expiresAt !== null && now >= version.expiresAt) {
      return { valid: false, reason: "expired", detail: "version_expired" };
    }

    // 3. Dependency refs.
    for (const dep of version.dependencyRefs) {
      if (dep.kind === "scenario_generation") {
        const expected = dep.expectedGeneration ?? experience.scenarioGeneration;
        if (dep.key !== `${experience.scenarioId}:${experience.scenarioGeneration}` && dep.key !== experience.scenarioGeneration) {
          return { valid: false, reason: "dependency_changed", detail: "scenario_generation" };
        }
        if (expected !== experience.scenarioGeneration) {
          return { valid: false, reason: "dependency_changed", detail: "scenario_generation" };
        }
      } else if (dep.kind === "resource") {
        const current = input.resourceStatus?.[`resource:${dep.key}`] ?? input.resourceStatus?.[dep.key];
        if (current === undefined) return { valid: false, reason: "dependency_changed", detail: `resource:${dep.key}` };
        if (dep.expectedGeneration !== null && current !== dep.expectedGeneration) {
          return { valid: false, reason: "dependency_changed", detail: `resource:${dep.key}` };
        }
      } else if (dep.kind === "fact") {
        const current = input.factValues?.[`fact:${dep.key}`] ?? input.factValues?.[dep.key];
        if (current === undefined) return { valid: false, reason: "dependency_changed", detail: `fact:${dep.key}` };
        const expected = dep.expectedDigest ?? dep.expectedGeneration;
        if (expected !== null && current !== expected) {
          return { valid: false, reason: "dependency_changed", detail: `fact:${dep.key}` };
        }
      } else if (dep.kind === "capability") {
        if (!(input.capabilities ?? []).includes(dep.key)) {
          return { valid: false, reason: "capability_missing", detail: `capability:${dep.key}` };
        }
      } else if (dep.kind === "grant") {
        const grant = input.grants?.[dep.key];
        if (!grant) return { valid: false, reason: "dependency_changed", detail: `grant:${dep.key}` };
        if (grant.revoked === true) return { valid: false, reason: "revoked", detail: `grant:${dep.key}` };
        if (grant.validUntil !== undefined && grant.validUntil !== null && now >= grant.validUntil) {
          return { valid: false, reason: "expired", detail: `grant:${dep.key}` };
        }
      }
    }

    // 4. Evidence re-read (authoritative; timeout/unavailable -> evidence_unknown).
    const evidenceScope: EvidenceScopeRef = {
      workspaceId: scope.workspaceId,
      scenarioId: scope.scenarioId,
      scenarioGeneration: scope.scenarioGeneration,
      channel: scope.channel,
    };
    const timeoutMs = input.timeoutMs ?? DEFAULT_VALIDITY_TIMEOUT_MS;
    for (const ref of version.evidenceRefs) {
      const verdict = await readEvidenceWithTimeout(
        input.evidence,
        { kind: ref.kind, id: ref.id, revision: ref.revision },
        evidenceScope,
        timeoutMs,
      );
      if (verdict !== "verified") {
        return { valid: false, reason: "evidence_unknown", detail: `evidence:${ref.kind}:${ref.id}` };
      }
    }
    return { valid: true, reason: null, detail: null };
  } catch {
    return { valid: false, reason: "evidence_unknown", detail: "validity_error" };
  }
}

// ---------------------------------------------------------------------------
// RevocationManager
// ---------------------------------------------------------------------------

export interface RevocationManagerDeps {
  store: ExperienceStore;
  lifecycle?: ExperienceLifecycle;
  now?: () => number;
  /** Cache invalidation hook (called after durable invalidation / revocation). */
  onInvalidate?: (info: { workspaceId: string; scenarioGeneration: string; experienceId?: string }) => void;
  purgeHooks?: ExperienceLifecycleOptions["purgeHooks"];
}

export interface DependencyInvalidationInput {
  scenarioGeneration: string;
  kind: InvalidationKind;
  key: string;
  reason: string;
  /** e.g. the new resource generation for `scenario_generation` invalidations. */
  generation?: string;
  requestId?: string;
}

export interface DependencyInvalidationResult {
  invalidationEpoch: number;
  affected: Array<{ experienceId: string; versionId: string }>;
  staleVersionIds: string[];
}

export class RevocationManager {
  readonly store: ExperienceStore;
  readonly lifecycle: ExperienceLifecycle;
  readonly now: () => number;
  readonly onInvalidate: RevocationManagerDeps["onInvalidate"];

  constructor(deps: RevocationManagerDeps) {
    this.store = deps.store;
    this.now = deps.now ?? deps.store.now;
    this.onInvalidate = deps.onInvalidate;
    this.lifecycle =
      deps.lifecycle ?? new ExperienceLifecycle({ store: deps.store, now: this.now, purgeHooks: deps.purgeHooks });
  }

  /**
   * Record a dependency/source/fact/grant/capability invalidation: append to
   * the durable invalidation list (increments invalidationEpoch), mark affected
   * non-terminal versions stale via lifecycle, and clear caches via onInvalidate.
   */
  async recordDependencyInvalidation(input: DependencyInvalidationInput): Promise<DependencyInvalidationResult> {
    const at = this.now();
    const entry: InvalidationEntry = {
      kind: input.kind,
      key: input.key,
      reason: input.reason,
      ...(input.generation !== undefined ? { generation: input.generation } : {}),
      at,
      requestId: input.requestId ?? `inval:${input.kind}:${input.key}:${input.reason}`,
    };
    const list = this.store.appendInvalidation(input.scenarioGeneration, entry);
    const index = buildReverseIndex(this.store);
    let affected: ReverseRef[] = [];
    if (input.kind === "source") affected = usableAffected(index.bySource.get(input.key), input.scenarioGeneration);
    else if (input.kind === "resource") affected = usableAffected(index.byResource.get(input.key), input.scenarioGeneration);
    else if (input.kind === "fact") affected = usableAffected(index.byFact.get(input.key), input.scenarioGeneration);
    else if (input.kind === "grant") affected = usableAffected(index.byGrant.get(input.key), input.scenarioGeneration);
    else if (input.kind === "capability") affected = usableAffected(index.byCapability.get(input.key), input.scenarioGeneration);
    else if (input.kind === "scenario_generation") {
      const byKey = usableAffected(index.byScenarioGeneration.get(input.key), input.scenarioGeneration);
      const byGen = usableAffected(index.byScenarioGeneration.get(input.scenarioGeneration), input.scenarioGeneration);
      const seen = new Set<string>();
      affected = [...byKey, ...byGen].filter((r) => {
        const k = `${r.experienceId}:${r.versionId}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }
    // Deduplicate affected entries.
    const seen = new Set<string>();
    affected = affected.filter((r) => {
      const k = `${r.experienceId}:${r.versionId}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const staleVersionIds: string[] = [];
    for (const ref of affected) {
      const scope: ExperienceScope = {
        workspaceId: this.store.workspaceId,
        scenarioId: ref.scenarioId,
        scenarioGeneration: ref.scenarioGeneration,
      };
      const result = await this.lifecycle.markStale(
        scope,
        ref.experienceId,
        ref.versionId,
        input.reason,
        { role: "system", id: "m8-invalidator" },
        `inval:${input.requestId ?? input.key}:${ref.experienceId}:${ref.versionId}`,
      );
      if (result && result.state === "stale") staleVersionIds.push(ref.versionId);
    }
    this.onInvalidate?.({ workspaceId: this.store.workspaceId, scenarioGeneration: input.scenarioGeneration });
    return {
      invalidationEpoch: list.invalidationEpoch,
      affected: affected.map((r) => ({ experienceId: r.experienceId, versionId: r.versionId })),
      staleVersionIds,
    };
  }

  /**
   * Durable revocation list entry (`revocations/<generation>.json`). Used by
   * lifecycle.revoke and by restore flows. Revokes the manifest version when it
   * is still usable/in review; otherwise only the durable list entry is added.
   */
  async recordRevocation(input: {
    scenarioGeneration: string;
    experienceId: string;
    versionId: string;
    reason: string;
    requestId?: string;
  }): Promise<{ applied: boolean; stored: boolean }> {
    const at = this.now();
    const requestId = input.requestId ?? `revocation-list:${input.experienceId}:${input.versionId}`;
    let manifest = null;
    try {
      manifest = this.store.loadManifest(input.scenarioGeneration);
    } catch {
      manifest = null;
    }
    const exp = manifest?.experiences[input.experienceId];
    const review = exp?.versions[input.versionId];
    if (manifest && exp && review && USABLE_OR_IN_REVIEW.has(review.state)) {
      await this.lifecycle.revoke(
        { workspaceId: this.store.workspaceId, scenarioId: manifest.scenarioId, scenarioGeneration: manifest.scenarioGeneration },
        input.experienceId,
        { requestId, versionId: input.versionId, reason: input.reason, actor: { role: "system", id: "m8-revoker" } },
      );
      this.onInvalidate?.({ workspaceId: this.store.workspaceId, scenarioGeneration: input.scenarioGeneration, experienceId: input.experienceId });
      return { applied: true, stored: true };
    }
    this.store.appendRevocation(input.scenarioGeneration, {
      experienceId: input.experienceId,
      versionId: input.versionId,
      reason: input.reason,
      at,
      requestId,
    });
    this.onInvalidate?.({ workspaceId: this.store.workspaceId, scenarioGeneration: input.scenarioGeneration, experienceId: input.experienceId });
    return { applied: false, stored: true };
  }

  /**
   * Replay revocation + invalidation lists onto manifests (after backup
   * restore / restart). Old versions never revive: a revocation list entry
   * forces the version to "revoked" even when the manifest still says active.
   * Invalidation entries stale versions created at or before the invalidation.
   */
  async replayOnRestore(): Promise<{ revocationsApplied: number; invalidationsApplied: number; purgedApplied: number; scenarios: string[] }> {
    let revocationsApplied = 0;
    let invalidationsApplied = 0;
    let purgedApplied = 0;
    const scenarios: string[] = [];
    for (const listed of this.store.listManifests()) {
      const generation = listed.scenarioGeneration;
      await this.store.lock(this.store.lockKey(generation, "*"), async () => {
        let manifest;
        try {
          manifest = this.store.loadManifest(generation);
        } catch {
          return;
        }
        if (!manifest) return;
        let revocations: ReturnType<ExperienceStore["readRevocations"]>;
        let invalidations: ReturnType<ExperienceStore["readInvalidations"]>;
        try {
          revocations = this.store.readRevocations(generation);
          invalidations = this.store.readInvalidations(generation);
        } catch {
          return;
        }
        const at = this.now();
        let changed = false;
        for (const entry of revocations.entries) {
          const exp = manifest.experiences[entry.experienceId];
          const review = exp?.versions[entry.versionId];
          if (!exp || !review) continue;
          if (review.state === "revoked" || !USABLE_OR_IN_REVIEW.has(review.state)) continue;
          exp.versions[entry.versionId] = {
            ...review,
            state: "revoked",
            reasonCodes: ["revoked"],
            revision: review.revision + 1,
            decidedAt: entry.at,
          };
          const meta = exp.meta[entry.versionId];
          if (meta) {
            delete meta.manualPause;
            if (review.state === "testing" && review.experimentRef) {
              meta.invalidatedReceipts = [...new Set([...(meta.invalidatedReceipts ?? []), review.experimentRef])];
            }
          }
          if (exp.activeVersionId === entry.versionId) exp.activeVersionId = null;
          manifest.revokeEpoch += 1;
          revocationsApplied += 1;
          changed = true;
        }
        for (const entry of invalidations.entries) {
          for (const exp of Object.values(manifest.experiences)) {
            for (const [versionId, review] of Object.entries(exp.versions)) {
              if (!USABLE_OR_IN_REVIEW.has(review.state)) continue;
              const version = readVersionSafe(this.store, exp.id, versionId);
              if (!version) continue;
              // Versions created after the invalidation are fresh drafts and are not affected.
              if (version.createdAt > entry.at) continue;
              let matches = false;
              if (entry.kind === "source") matches = version.evidenceRefs.some((r) => `${r.kind}:${r.id}` === entry.key);
              else if (entry.kind === "resource") matches = version.dependencyRefs.some((d) => d.kind === "resource" && d.key === entry.key);
              else if (entry.kind === "fact") matches = version.dependencyRefs.some((d) => d.kind === "fact" && d.key === entry.key);
              else if (entry.kind === "capability") matches = version.dependencyRefs.some((d) => d.kind === "capability" && d.key === entry.key);
              else if (entry.kind === "grant") {
                matches =
                  version.dependencyRefs.some((d) => d.kind === "grant" && d.key === entry.key) ||
                  version.evidenceRefs.some((r) => r.grantRef === entry.key);
              } else if (entry.kind === "scenario_generation") {
                matches =
                  manifest.scenarioGeneration === entry.key ||
                  version.dependencyRefs.some((d) => d.kind === "scenario_generation" && d.key === entry.key);
              }
              if (!matches) continue;
              exp.versions[versionId] = {
                ...review,
                state: "stale",
                reasonCodes: [entry.reason],
                revision: review.revision + 1,
                decidedAt: entry.at,
              };
              const meta = exp.meta[versionId];
              if (meta) {
                meta.staleReason = entry.reason;
                delete meta.manualPause;
              }
              if (exp.activeVersionId === versionId) exp.activeVersionId = null;
              invalidationsApplied += 1;
              changed = true;
            }
          }
        }
        // Purge tombstones: an old manifest restored from backup must not revive purged versions.
        for (const exp of Object.values(manifest.experiences)) {
          let tombstone: ReturnType<ExperienceStore["readTombstone"]> = null;
          try {
            tombstone = this.store.readTombstone(exp.id);
          } catch {
            tombstone = null;
          }
          if (!tombstone) continue;
          const purged = tombstone.purgedVersionIds.filter((versionId) => exp.versions[versionId] !== undefined);
          if (purged.length === 0) continue;
          for (const versionId of purged) {
            delete exp.versions[versionId];
            delete exp.meta[versionId];
            this.store.deleteVersionFile(exp.id, versionId);
          }
          if (exp.activeVersionId && purged.includes(exp.activeVersionId)) exp.activeVersionId = null;
          exp.workingVersionId = computeWorkingVersionId(exp);
          if (Object.keys(exp.versions).length === 0) {
            delete manifest.experiences[exp.id];
            this.store.removeExperienceCardDir(exp.id);
          } else {
            exp.revision += 1;
            exp.updatedAt = at;
          }
          manifest.revision += 1;
          purgedApplied += purged.length;
          changed = true;
        }
        if (changed) {
          for (const exp of Object.values(manifest.experiences)) {
            exp.workingVersionId = computeWorkingVersionId(exp);
          }
          manifest.revision += 1;
          manifest.updatedAt = at;
          this.store.commitManifestClean(manifest);
          scenarios.push(generation);
          this.onInvalidate?.({ workspaceId: this.store.workspaceId, scenarioGeneration: generation });
        }
      });
    }
    return { revocationsApplied, invalidationsApplied, purgedApplied, scenarios };
  }

  /** Delegate to the standalone authoritative validity check. */
  async checkVersionValidity(input: Omit<VersionValidityInput, "evidence"> & { evidence?: EvidenceProvider }): Promise<VersionValidity> {
    if (!input.evidence) return { valid: false, reason: "evidence_unknown", detail: "no_evidence_provider" };
    return await checkVersionValidity({ ...input, evidence: input.evidence });
  }
}

// ---------------------------------------------------------------------------
// Purge (preview + resumable content removal)
// ---------------------------------------------------------------------------

export interface PurgeDeps {
  store: ExperienceStore;
  lifecycle?: ExperienceLifecycle;
  now?: () => number;
  onInvalidate?: (info: { workspaceId: string; scenarioGeneration: string; experienceId: string }) => void;
  purgeHooks?: ExperienceLifecycleOptions["purgeHooks"];
}

export interface PurgeExperienceOptions {
  requestId: string;
  versionIds?: string[];
  actor?: ExperienceAuthor;
  scope?: ExperienceScope;
}

function resolvePurgeScope(store: ExperienceStore, experienceId: string, explicit: ExperienceScope | undefined, requestId: string): ExperienceScope | null {
  if (explicit) return explicit;
  for (const manifest of store.listManifests()) {
    if (manifest.experiences[experienceId]) {
      return { workspaceId: manifest.workspaceId, scenarioId: manifest.scenarioId, scenarioGeneration: manifest.scenarioGeneration };
    }
  }
  const intent = store.readPurgeRecord(requestId);
  if (intent && intent.experienceId === experienceId && intent.scenarioGeneration) {
    return { workspaceId: intent.workspaceId, scenarioId: intent.scenarioId ?? "", scenarioGeneration: intent.scenarioGeneration };
  }
  const tombstone = store.readTombstone(experienceId);
  if (tombstone) {
    return { workspaceId: tombstone.workspaceId, scenarioId: tombstone.scenarioId, scenarioGeneration: tombstone.scenarioGeneration };
  }
  return null;
}

/** Preview the purge impact: targets, retained content-free records, retained releases. */
export async function previewPurgeExperience(
  deps: PurgeDeps,
  experienceId: string,
  options: { versionIds?: string[]; scope?: ExperienceScope } = {},
): Promise<PurgePreview> {
  const scope = resolvePurgeScope(deps.store, experienceId, options.scope, `preview:${experienceId}`);
  if (!scope) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
  const lifecycle = deps.lifecycle ?? new ExperienceLifecycle({ store: deps.store, now: deps.now, purgeHooks: deps.purgeHooks });
  return await lifecycle.previewPurge(scope, experienceId, { versionIds: options.versionIds });
}

/**
 * Purge an experience's content: revoke first (if any target is usable/in
 * review), persist a resumable intent, remove version files / calibration
 * receipts / experiment bindings / extraction records / caches, keep a
 * minimal content-free tombstone + operation receipt. Never removes
 * independent release records. Safe to retry after interruption.
 */
export async function purgeExperience(
  deps: PurgeDeps,
  experienceId: string,
  options: PurgeExperienceOptions,
): Promise<PurgeOutcome> {
  const store = deps.store;
  const scope = resolvePurgeScope(store, experienceId, options.scope, options.requestId);
  if (!scope) throw new RuntimeError("NOT_FOUND", `经验不存在：${experienceId}`);
  const lifecycle = deps.lifecycle ?? new ExperienceLifecycle({ store, now: deps.now, purgeHooks: deps.purgeHooks });
  const result = await lifecycle.purge(scope, experienceId, {
    requestId: options.requestId,
    versionIds: options.versionIds,
    actor: options.actor ?? { role: "system", id: "m8-purge" },
  });
  // Clear caches (match cache, search summaries) regardless of partial completion.
  deps.onInvalidate?.({ workspaceId: store.workspaceId, scenarioGeneration: scope.scenarioGeneration, experienceId });
  return result;
}

// ---------------------------------------------------------------------------
// Backup / restore simulation helpers (tests + restore verification)
// ---------------------------------------------------------------------------

/** Copy the whole experience data dir into `destDir` (simulates a backup snapshot). */
export function backupExperienceData(store: ExperienceStore, destDir: string): void {
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(store.experienceRoot, destDir, { recursive: true });
}

/**
 * Restore an experience data dir from a backup snapshot. By default the live
 * revocation / invalidation lists and tombstones are preserved (revocations
 * are durable facts separate from manifests) and then replayOnRestore()
 * re-applies them so an old manifest can never revive a revoked card.
 */
export function restoreExperienceData(
  store: ExperienceStore,
  backupDir: string,
  options: { preserveLists?: boolean } = {},
): void {
  const preserveLists = options.preserveLists !== false;
  const preservedDirs = ["revocations", "dependency-invalidations", "tombstones"].map((name) => path.join(store.experienceRoot, name));
  const preserved = new Map<string, Map<string, Buffer>>();
  if (preserveLists) {
    for (const dir of preservedDirs) {
      const files = new Map<string, Buffer>();
      if (existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          const file = path.join(dir, name);
          try {
            files.set(name, readFileSync(file));
          } catch {
            // skip unreadable
          }
        }
      }
      preserved.set(dir, files);
    }
  }
  if (existsSync(store.experienceRoot)) rmSync(store.experienceRoot, { recursive: true, force: true });
  mkdirSync(path.dirname(store.experienceRoot), { recursive: true });
  cpSync(backupDir, store.experienceRoot, { recursive: true });
  if (preserveLists) {
    for (const [dir, files] of preserved) {
      if (files.size === 0) continue;
      mkdirSync(dir, { recursive: true });
      for (const [name, data] of files) writeFileSync(path.join(dir, name), data);
    }
  }
}
