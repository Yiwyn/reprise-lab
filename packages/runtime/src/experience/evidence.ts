// ---------------------------------------------------------------------------
// M8.2 E02 — evidence port usage + release evidence reading/projection helper.
//
// `createEvidenceProvider(reader, options)` turns a narrow, read-only
// ReleaseEvidenceReader (raw M7 facts) into the frozen P03 EvidenceProvider:
//   read(sourceRef, scope) -> { status, source, reasonCode }
//
// verified  only when ALL hold:
//   - scope matches (workspace + scenario/generation; global resources apply
//     to every scenario in the workspace)
//   - authorization present (and not expired)
//   - committed release with a convertible action (promote/create/manual_edit/
//     upload; never rollback/delete/external_adopt/aborted/failed)
//   - still in effect: afterRevision is the resource head and no later
//     committed rollback reverted it
//   - full evaluation passed (never quick eval / likes-only feedback)
//   - comparable, non-regressed retest exists (comparison promotion_baseline or
//     rollback_target, no critical regression, improvement != regressed/unknown)
// Never triggers new evaluation or release. Never throws.
//
// `createVersionServiceEvidenceReader({ versions, evals, authorize? })` is the
// read-only adapter over M7's VersionService (evals/version-service.ts) and
// EvalStore (evals/store.ts). The integrator injects `authorize` for grant
// checks and may inject `checkCategoriesFor`.
// ---------------------------------------------------------------------------
import {
  type EvalProposal,
  type EvalRun,
  type Release,
  type ReleaseAction,
  type ReleaseDetailView,
  type ReleasePostCheck,
  type ReleaseStatus,
  type ResourceKey,
  type ResourceRevisionView,
} from "@reprise-lab/protocol";
import type {
  EvidenceProvider,
  EvidenceReadResult,
  EvidenceScopeRef,
  ProjectedEvidenceSource,
} from "./contracts.js";
import { canonicalJson } from "./store.js";

export const EVIDENCE_PROVIDER_VERSION = "m8-evidence-1";
export const DEFAULT_EVIDENCE_TIMEOUT_MS = 250;
export const CONVERTIBLE_RELEASE_ACTIONS: readonly ReleaseAction[] = ["promote", "create", "manual_edit", "upload"];

// ---------------------------------------------------------------------------
// Reader contract (raw M7 facts, already read-only)
// ---------------------------------------------------------------------------

export interface ReleaseEvidenceSnapshot {
  releaseId: string;
  action: ReleaseAction;
  status: ReleaseStatus;
  workspaceId: string | null;
  /** Scenario that owns the resource; null for workspace-global resources. */
  scenarioId: string | null;
  /** Scenarios a global resource applies to (from snapshot metadata), if known. */
  affectedScenarios: string[];
  /** Canonical string form of the release's ResourceKey. */
  resourceKey: string;
  afterRevisionId: string | null;
  beforeRevisionId: string | null;
  revertsReleaseId: string | null;
  afterDigest: string | null;
  committedAt: number | null;
  createdAt: number;
  /** True when afterRevisionId is still the head revision for resourceKey. */
  isHead: boolean;
  /** Non-null when a later committed rollback reverted this release's effect. */
  rolledBackByReleaseId: string | null;
  /** Only presence/absence is used; concrete before/after values never cross the boundary. */
  changes: Array<{ path: string; beforePresent: boolean; afterPresent: boolean }>;
  checkCategories: string[];
  evaluation: {
    evalRunId: string | null;
    suiteId: string | null;
    runStatus: "running" | "completed" | "failed" | null;
    passed: boolean | null;
    /** "full" = full suite evaluation; "quick" = quick check only; "none" = no evaluation. */
    kind: "full" | "quick" | "none";
    proposalStatus: string | null;
  };
  retest: {
    postCheckId: string;
    status: ReleasePostCheck["status"];
    comparison: ReleasePostCheck["comparison"] | null;
    runId: string | null;
    baselineRunId: string | null;
    runStatus: "running" | "completed" | "failed" | null;
    outcome: "improved" | "equal" | "regressed" | "unknown";
    criticalRegression: boolean;
  } | null;
  authorization: { grantRef: string | null; validUntil: number | null; authorized: boolean };
}

export interface ReleaseEvidenceReader {
  /** Authoritative read of one release. Returns null when unknown; may throw when unavailable. */
  readRelease(releaseId: string): Promise<ReleaseEvidenceSnapshot | null> | ReleaseEvidenceSnapshot | null;
  /** Optional authorization callback for the requesting scope (grant checks). */
  authorize?(
    scope: EvidenceScopeRef,
    snapshot: ReleaseEvidenceSnapshot,
  ):
    | Promise<{ authorized: boolean; grantRef: string | null; validUntil: number | null }>
    | { authorized: boolean; grantRef: string | null; validUntil: number | null };
}

export interface EvidenceProviderOptions {
  now?: () => number;
  timeoutMs?: number;
}

/** Provider returned by createEvidenceProvider: P03 port plus the resource key lookup needed for dependencyRefs. */
export interface EvidenceProviderWithResource extends EvidenceProvider {
  resourceKey(sourceRef: { kind: ProjectedEvidenceSource["kind"]; id: string; revision?: string }): string | null;
  /** Last classification reason for diagnostics (never required by the port). */
  lastReasonCode?(sourceRef: { kind: string; id: string }): string | null;
}

// ---------------------------------------------------------------------------
// Deterministic ids
// ---------------------------------------------------------------------------

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 84) || "unknown";
}

/** Deterministic event family per source: distinct revisions of the same source share a family. */
export function eventFamilyIdFor(kind: ProjectedEvidenceSource["kind"], id: string): string {
  return `evt_${sanitizeSegment(kind)}_${sanitizeSegment(id)}`;
}

/** Canonical scope ref for evidence refs: `<scenarioId>:<scenarioGeneration>` or `workspace:<workspaceId>`. */
export function scopeRefFor(scope: EvidenceScopeRef): string {
  if (scope.scenarioId && scope.scenarioGeneration) return `${scope.scenarioId}:${scope.scenarioGeneration}`;
  return `workspace:${scope.workspaceId}`;
}

/** Canonical string form of an M7 ResourceKey (used as dependencyRefs resource key). */
export function resourceKeyString(key: ResourceKey): string {
  return `${key.target}:${key.workspaceId ?? "_"}:${key.scenarioId ?? "_"}:${key.name}`;
}

export function evidenceRefKey(ref: { kind: string; id: string }): string {
  return `${ref.kind}:${ref.id}`;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

interface Classified {
  status: EvidenceReadResult["status"];
  reasonCode: string | null;
}

/** Pure classification of raw facts against the requesting scope at `now`. */
export function classifyReleaseEvidence(
  snapshot: ReleaseEvidenceSnapshot,
  scope: EvidenceScopeRef,
  now: number,
): Classified {
  // 1. Scope: workspace + scenario.
  if (snapshot.workspaceId !== null && snapshot.workspaceId !== scope.workspaceId) {
    return { status: "forbidden", reasonCode: "out_of_scope" };
  }
  if (!scope.scenarioId || !scope.scenarioGeneration) {
    return { status: "forbidden", reasonCode: "scope_unresolved" };
  }
  if (snapshot.scenarioId !== null) {
    if (snapshot.scenarioId !== scope.scenarioId) return { status: "forbidden", reasonCode: "out_of_scope" };
  } else if (snapshot.affectedScenarios.length > 0 && !snapshot.affectedScenarios.includes(scope.scenarioId)) {
    return { status: "forbidden", reasonCode: "out_of_scope" };
  }
  // 2. Authorization.
  if (snapshot.authorization.authorized !== true) {
    return { status: "forbidden", reasonCode: "unauthorized" };
  }
  if (snapshot.authorization.validUntil !== null && now >= snapshot.authorization.validUntil) {
    return { status: "stale", reasonCode: "authorization_expired" };
  }
  // 3. Release itself must be committed, applied and convertible.
  if (snapshot.status !== "committed") {
    return { status: "unavailable", reasonCode: "release_not_committed" };
  }
  if (!CONVERTIBLE_RELEASE_ACTIONS.includes(snapshot.action)) {
    return { status: "unavailable", reasonCode: "not_convertible" };
  }
  if (!snapshot.afterRevisionId) {
    return { status: "unavailable", reasonCode: "release_not_applied" };
  }
  // 4. Still in effect.
  if (snapshot.rolledBackByReleaseId !== null) {
    return { status: "stale", reasonCode: "origin_rolled_back" };
  }
  if (!snapshot.isHead) {
    return { status: "stale", reasonCode: "origin_superseded" };
  }
  // 5. Full evaluation passed.
  if (snapshot.evaluation.kind !== "full") {
    return { status: "stale", reasonCode: "evaluation_not_full" };
  }
  if (snapshot.evaluation.runStatus !== "completed") {
    return { status: "stale", reasonCode: "evaluation_incomplete" };
  }
  if (snapshot.evaluation.passed !== true) {
    return { status: "stale", reasonCode: "evaluation_failed" };
  }
  // 6. Comparable non-regressed retest exists.
  const retest = snapshot.retest;
  if (!retest) return { status: "stale", reasonCode: "retest_missing" };
  if (retest.status !== "completed") return { status: "stale", reasonCode: "retest_incomplete" };
  if (retest.comparison !== "promotion_baseline" && retest.comparison !== "rollback_target") {
    return { status: "stale", reasonCode: "retest_incomparable" };
  }
  if (!retest.runId) return { status: "stale", reasonCode: "retest_missing_run" };
  if (retest.runStatus !== "completed") return { status: "stale", reasonCode: "retest_incomplete" };
  if (retest.criticalRegression) return { status: "stale", reasonCode: "retest_critical_regression" };
  if (retest.outcome === "regressed") return { status: "stale", reasonCode: "retest_regressed" };
  if (retest.outcome === "unknown") return { status: "stale", reasonCode: "retest_unknown" };
  return { status: "verified", reasonCode: null };
}

function buildProjectedSource(
  snapshot: ReleaseEvidenceSnapshot,
  scope: EvidenceScopeRef,
  verifiedAt: number,
): ProjectedEvidenceSource {
  const retest = snapshot.retest!;
  return {
    kind: "release",
    id: snapshot.releaseId,
    revision: snapshot.afterRevisionId!,
    scopeRef: scopeRefFor(scope),
    eventFamilyId: eventFamilyIdFor("release", snapshot.releaseId),
    verifiedAt,
    grantRef: snapshot.authorization.grantRef,
    behaviorChanges: snapshot.changes.map((change) => {
      const changeKind: "added" | "removed" | "changed" =
        !change.beforePresent && change.afterPresent
          ? "added"
          : change.beforePresent && !change.afterPresent
            ? "removed"
            : "changed";
      return {
        path: change.path,
        changeKind,
        checkCategories: [...snapshot.checkCategories],
        // Neutral, generated summary: never copies before/after values.
        summary: `${changeKind} behavior: ${change.path}`,
      };
    }),
    comparableRetest: {
      revision: retest.runId ?? retest.postCheckId,
      comparable: true,
      criticalRegression: false,
      improvement: retest.outcome,
    },
    authorization: { grantRef: snapshot.authorization.grantRef, validUntil: snapshot.authorization.validUntil },
    dependencySnapshot: { resourceGeneration: snapshot.afterRevisionId, resourceDigest: snapshot.afterDigest },
  };
}

const TIMEOUT = Symbol("timeout");

async function withTimeout<T>(value: Promise<T> | T, timeoutMs: number): Promise<T | typeof TIMEOUT> {
  if (!(value instanceof Promise)) return value;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      value,
      new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
        if (typeof timer === "object" && timer && "unref" in timer) (timer as { unref(): void }).unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Create the P03 EvidenceProvider over a ReleaseEvidenceReader. `read` never
 * throws: missing/unknown/timeout/errored reads return `unavailable`.
 */
export function createEvidenceProvider(reader: ReleaseEvidenceReader, options: EvidenceProviderOptions = {}): EvidenceProviderWithResource {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_EVIDENCE_TIMEOUT_MS;
  const resourceKeys = new Map<string, string>();
  const reasons = new Map<string, string>();

  return {
    async read(sourceRef, scope): Promise<EvidenceReadResult> {
      const key = evidenceRefKey(sourceRef);
      try {
        const snapshot = await withTimeout(Promise.resolve(reader.readRelease(sourceRef.id)), timeoutMs);
        if (snapshot === TIMEOUT) {
          reasons.set(key, "timeout");
          return { status: "unavailable", source: null, reasonCode: "timeout" };
        }
        if (!snapshot) {
          reasons.set(key, "not_found");
          return { status: "unavailable", source: null, reasonCode: "not_found" };
        }
        resourceKeys.set(snapshot.releaseId, snapshot.resourceKey);
        let effective: ReleaseEvidenceSnapshot = snapshot;
        if (reader.authorize) {
          const grant = await withTimeout(Promise.resolve(reader.authorize(scope, snapshot)), timeoutMs);
          if (grant === TIMEOUT) {
            reasons.set(key, "timeout");
            return { status: "unavailable", source: null, reasonCode: "timeout" };
          }
          effective = { ...snapshot, authorization: grant };
        }
        const at = now();
        const verdict = classifyReleaseEvidence(effective, scope, at);
        reasons.set(key, verdict.reasonCode ?? "verified");
        if (verdict.status !== "verified") {
          return { status: verdict.status, source: null, reasonCode: verdict.reasonCode };
        }
        return { status: "verified", source: buildProjectedSource(effective, scope, at), reasonCode: null };
      } catch {
        reasons.set(key, "reader_error");
        return { status: "unavailable", source: null, reasonCode: "reader_error" };
      }
    },
    resourceKey(sourceRef): string | null {
      return resourceKeys.get(sourceRef.id) ?? null;
    },
    lastReasonCode(sourceRef): string | null {
      return reasons.get(evidenceRefKey(sourceRef)) ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// M7 adapter: VersionService (evals/version-service.ts) + EvalStore (evals/store.ts)
// ---------------------------------------------------------------------------

/** Narrow structural view of M7 VersionService (read-only methods used here). */
export interface VersionServiceLike {
  releaseDetail(id: string): ReleaseDetailView;
  listRevisions(filter?: { scenarioId?: string; target?: string }): ResourceRevisionView[];
}

/** Narrow structural view of M7 EvalStore (read-only methods used here). */
export interface EvalStoreLike {
  getRun(id: string): EvalRun | null;
  getProposal(id: string): EvalProposal | null;
}

export interface VersionServiceEvidenceReaderOptions {
  versions: VersionServiceLike;
  evals: EvalStoreLike;
  /** Authorization hook injected by the integrator (grant validity / reuse permission). */
  authorize?: ReleaseEvidenceReader["authorize"];
  /** Optional public check-category mapping for a release (never holdout details). */
  checkCategoriesFor?: (release: Release) => string[];
}

function runScore(run: EvalRun | null): number | null {
  if (!run) return null;
  if (typeof run.businessScore === "number" && Number.isFinite(run.businessScore)) return run.businessScore;
  if (typeof run.score === "number" && Number.isFinite(run.score)) return run.score;
  return null;
}

function retestOutcome(run: EvalRun | null, baseline: EvalRun | null): {
  outcome: "improved" | "equal" | "regressed" | "unknown";
  criticalRegression: boolean;
} {
  if (!run || !baseline) return { outcome: "unknown", criticalRegression: false };
  if (run.status !== "completed" || baseline.status !== "completed") return { outcome: "unknown", criticalRegression: false };
  let criticalRegression = false;
  const runByTask = new Map(run.results.map((r) => [r.taskId, r]));
  for (const baseTask of baseline.results) {
    const after = runByTask.get(baseTask.taskId);
    if (after && baseTask.passed === true && after.passed === false) {
      criticalRegression = true;
      break;
    }
  }
  if (!criticalRegression && run.passed === false && baseline.passed === true && run.results.length <= baseline.results.length) {
    criticalRegression = true;
  }
  const a = runScore(run);
  const b = runScore(baseline);
  if (a === null || b === null) return { outcome: "unknown", criticalRegression };
  return { outcome: a > b ? "improved" : a === b ? "equal" : "regressed", criticalRegression };
}

/**
 * Read-only adapter over M7 VersionService + EvalStore. Only uses
 * releaseDetail/listRevisions/getProposal/getRun; never triggers eval, release,
 * rollback or any other write.
 */
export function createVersionServiceEvidenceReader(options: VersionServiceEvidenceReaderOptions): ReleaseEvidenceReader {
  const { versions, evals } = options;
  return {
    readRelease(releaseId: string): ReleaseEvidenceSnapshot | null {
      let detail: ReleaseDetailView;
      try {
        detail = versions.releaseDetail(releaseId);
      } catch {
        return null;
      }
      const release = detail.release;
      let rolledBackByReleaseId: string | null = null;
      try {
        const revisions = versions.listRevisions();
        const sameKey = revisions.filter((r) => canonicalJson(r.resourceKey) === canonicalJson(release.resourceKey));
        const after = sameKey.find((r) => r.id === release.afterRevisionId);
        rolledBackByReleaseId = after?.rolledBackByReleaseId ?? null;
      } catch {
        rolledBackByReleaseId = null;
      }
      const isHead = release.afterRevisionId !== null && detail.headRevisionId === release.afterRevisionId;

      const proposal = release.proposalId ? evals.getProposal(release.proposalId) : null;
      const evalRunId = proposal?.evalRunId ?? release.evalRunId ?? null;
      const run = evalRunId ? evals.getRun(evalRunId) : null;
      const kind: "full" | "quick" | "none" = proposal
        ? proposal.evalRunId
          ? "full"
          : proposal.quickCheck
            ? "quick"
            : "none"
        : evalRunId
          ? "full"
          : "none";
      let passed: boolean | null = null;
      if (proposal) {
        passed =
          proposal.gatePassed === true &&
          (proposal.status === "passed" || proposal.status === "promoted") &&
          run !== null &&
          run.status === "completed" &&
          run.passed === true;
      } else if (run) {
        passed = run.status === "completed" && run.passed === true;
      }

      const checks = [...(release.postChecks ?? [])];
      const primaryKind = release.action === "rollback" ? "rollback" : "promotion";
      const rank = (c: ReleasePostCheck): number => {
        let score = 0;
        if (c.status === "completed" && (c.comparison === "promotion_baseline" || c.comparison === "rollback_target")) score += 4;
        else if (c.status === "completed") score += 2;
        if (c.checkKind === primaryKind) score += 1;
        return score;
      };
      checks.sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      const chosen = checks[0] ?? null;
      let retest: ReleaseEvidenceSnapshot["retest"] = null;
      if (chosen) {
        const runId = chosen.runId ?? null;
        const baselineRunId = chosen.baselineRunId ?? null;
        const retestRun = runId ? evals.getRun(runId) : null;
        const baselineRun = baselineRunId ? evals.getRun(baselineRunId) : null;
        const { outcome, criticalRegression } = retestOutcome(retestRun, baselineRun);
        retest = {
          postCheckId: chosen.id,
          status: chosen.status,
          comparison: chosen.comparison ?? null,
          runId,
          baselineRunId,
          runStatus: retestRun ? retestRun.status : null,
          outcome,
          criticalRegression,
        };
      }

      const metadata = detail.after?.snapshot?.metadata ?? detail.before?.snapshot?.metadata ?? null;
      const affectedScenarios = metadata?.affectedScenarios ?? [];

      return {
        releaseId: release.id,
        action: release.action,
        status: release.status,
        workspaceId: release.resourceKey.workspaceId ?? null,
        scenarioId: release.resourceKey.scenarioId ?? null,
        affectedScenarios: [...affectedScenarios],
        resourceKey: resourceKeyString(release.resourceKey),
        afterRevisionId: release.afterRevisionId ?? null,
        beforeRevisionId: release.beforeRevisionId ?? null,
        revertsReleaseId: release.revertsReleaseId ?? null,
        afterDigest: detail.after?.revision?.contentDigest ?? null,
        committedAt: release.committedAt ?? null,
        createdAt: release.createdAt,
        isHead,
        rolledBackByReleaseId,
        changes: release.changes.map((change) => ({
          path: change.path,
          beforePresent: change.before !== null && change.before !== undefined,
          afterPresent: change.after !== null && change.after !== undefined,
        })),
        checkCategories: options.checkCategoriesFor ? options.checkCategoriesFor(release) : ["target_behavior"],
        evaluation: {
          evalRunId,
          suiteId: proposal?.suiteId ?? run?.suiteId ?? null,
          runStatus: run ? run.status : null,
          passed,
          kind,
          proposalStatus: proposal?.status ?? null,
        },
        retest,
        // Default authorization: present until the integrator injects `authorize`.
        authorization: { grantRef: null, validUntil: null, authorized: true },
      };
    },
    ...(options.authorize ? { authorize: options.authorize } : {}),
  };
}
