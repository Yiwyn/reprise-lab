import type {
  ExperienceBody,
  ExperienceFamily,
  ExperienceTaskKind,
  ExperienceVersionState,
  MatchSpec,
  RecallExclusionReason,
  RecallResult,
} from "@reprise-lab/protocol";

// ---------------------------------------------------------------------------
// M8 shared runtime contracts (P03 / C01 / C02 / C03 boundaries).
// Frozen shapes every M8 runtime module codes against.
// ---------------------------------------------------------------------------

export const M8_RULE_VERSION = "m8-rule-1";
export const M8_RANK_VERSION = "m8-rank-1";
export const M8_LEXICON_VERSION = "m8-lexicon-1";

/** The single scope type shared by ordinary memory and experience. */
export type ResolvedScope =
  | { status: "workspace"; workspaceId: string; scenarioId: null; scenarioGeneration: null; channel: "web" | "api" }
  | {
      status: "scenario";
      workspaceId: string;
      scenarioId: string;
      scenarioGeneration: string;
      channel: "web" | "api";
    }
  | { status: "unresolved"; workspaceId: string; scenarioId: string | null; scenarioGeneration: null; channel: "web" | "api" };

export type M8Channel = "web" | "api";

/** Candidate card handed to the pure matcher. No I/O: validity was snapshotted by the caller. */
export interface ExperienceCandidate {
  experienceId: string;
  versionId: string;
  digest: string;
  family: ExperienceFamily;
  methodKey: string;
  scenarioId: string;
  scenarioGeneration: string;
  body: ExperienceBody;
  matchSpec: MatchSpec;
  expiresAt: number | null;
  /** Review state recorded on the manifest. */
  state: ExperienceVersionState;
  /** True when the manifest's activeVersionId points at this version. */
  isActivePointer: boolean;
  /** True when state === "active" and all review/grant checks passed at snapshot time. */
  activeUsable: boolean;
  /** Caller-verified dependency/evidence validity (E04). */
  dependencyValid: boolean;
  dependencyReason: RecallExclusionReason | null;
  evidenceValid: boolean;
  evidenceReason: RecallExclusionReason | null;
  /** Allowed execution modes this candidate may enter (online needs active; shadow/preview may observe staged versions). */
  allowedModes: Array<"online" | "shadow" | "preview">;
}

export interface RecallPolicySnapshot {
  mode: "off" | "shadow" | "enabled";
  channels: M8Channel[];
  allowedVersionIds: string[];
  perRequestBudget: number;
  stopEpoch: number;
  validUntil: number | null;
  generation: number;
  revision: number;
}

export interface CurrentFact {
  factKey: string;
  value: string;
  memoryId: string;
}

export interface RecallInput {
  /** The current real user turn only (never tool output, model output or injected history). */
  query: string;
  /** Structured task anchor for short follow-ups (only when the session has an unchanged anchor). */
  taskAnchor?: { taskKind: ExperienceTaskKind | null; query?: string } | null;
  scope: { workspaceId: string; scenarioId: string | null; scenarioGeneration: string | null; channel: M8Channel };
  policy: RecallPolicySnapshot | null;
  /** Current global stop-all epoch (from C04). */
  globalStopEpoch: number;
  /** Currently effective ordinary-memory facts for this scope. */
  visibleFacts: CurrentFact[];
  /** Current-turn explicit override (UI "next turn don't use" or structured opposite value). */
  userOverride?: { skipExperience?: boolean; disabledFactKeys?: string[] } | null;
  /** Read-only capabilities currently available to the scenario (server-maintained mapping). */
  capabilities: string[];
  /** Current authoritative generations for dependency keys (`kind:key`). */
  resourceGenerations: Record<string, string>;
  /** Current authoritative fact generations for dependency keys. */
  factValues: Record<string, string>;
  asOf: number;
  ruleVersion: string;
  rankVersion: string;
  candidates: ExperienceCandidate[];
  /** Execution mode. `online` only considers active pointers; `shadow` observes; `preview` evaluates one staged version. */
  mode: "online" | "shadow" | "preview";
  /** For preview calibration: the version under test. */
  previewVersionId?: string;
  /** Token/code-point budget for the experience block (computed by C02 from the model context). */
  budget?: { maxTokens: number; maxCodePoints: number };
}

export interface RecallEngineOutput extends RecallResult {
  /** Selected cards in order (max 1 for online/shadow; preview may show the tested card). */
  selected: RecallResult["selected"];
  /** Reason for not running at all (e.g. policy off / no task classification). */
  gateReason: RecallExclusionReason | null;
}

/** P03 read-only evidence projection port (no holdout details ever cross this boundary). */
export type EvidenceReadStatus = "verified" | "stale" | "unavailable" | "forbidden";

export interface ProjectedEvidenceSource {
  kind: "release" | "eval_run" | "comparable_retest" | "feedback" | "manual";
  id: string;
  revision: string;
  scopeRef: string;
  eventFamilyId: string;
  verifiedAt: number;
  grantRef: string | null;
  behaviorChanges: Array<{
    path: string;
    changeKind: "added" | "removed" | "changed";
    checkCategories: string[];
    summary: string;
  }>;
  comparableRetest: {
    revision: string;
    comparable: boolean;
    criticalRegression: boolean;
    improvement: "improved" | "equal" | "regressed" | "unknown";
  } | null;
  authorization: { grantRef: string | null; validUntil: number | null };
  dependencySnapshot: { resourceGeneration: string | null; resourceDigest: string | null };
}

export interface EvidenceReadResult {
  status: EvidenceReadStatus;
  source: ProjectedEvidenceSource | null;
  reasonCode: string | null;
}

export interface EvidenceScopeRef {
  workspaceId: string;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  channel: M8Channel;
}

/** P03 EvidenceProvider port: `sourceRef` is a committed release id or evidence reference. */
export interface EvidenceProvider {
  read(
    sourceRef: { kind: ProjectedEvidenceSource["kind"]; id: string; revision?: string },
    scope: EvidenceScopeRef,
  ): Promise<EvidenceReadResult>;
}
