// Q01 — shared types for the offline M8 benchmark runner and its reports.

import type { ExperienceCandidate, MemoryRecord, RecallInput } from "../../packages/runtime/dist/index.js";

export interface RecallPolicySnapshot {
  mode: "off" | "shadow" | "enabled";
  channels: Array<"web" | "api">;
  allowedVersionIds: string[];
  perRequestBudget: number;
  stopEpoch: number;
  validUntil: number | null;
  generation: number;
  revision: number;
}

export type ExperienceTaskKind = "incident_attribution" | "data_reconciliation" | "constraint_revision";

export type RunMode = "public" | "full";
export type CandidateVariant = "original" | "reversed" | "shuffled";

export interface ManifestCaseEntry {
  id: string;
  family: string;
  split: string;
  critical: boolean;
  eventFamily: string;
  visiblePath: string;
  oraclePath: string;
  visibleSha256: string;
  oracleSha256: string;
}

export interface Manifest {
  version: string;
  totalCases: number;
  publicCount: number;
  sealedCount: number;
  published: number;
  sealedPresent?: boolean;
  cases: ManifestCaseEntry[];
}

export interface VisibleInput {
  query: string;
  taskAnchor: { taskKind: ExperienceTaskKind | null; query?: string } | null;
  channel: "web" | "api";
  mode: "online" | "shadow" | "preview";
  policy: RecallPolicySnapshot;
  globalStopEpoch: number;
  visibleFacts: Array<{ factKey: string; value: string; memoryId: string }>;
  capabilities: string[];
  userOverride: { skipExperience?: boolean; disabledFactKeys?: string[] } | null;
  resourceGenerations: Record<string, string>;
  factValues: Record<string, string>;
  budget: { maxTokens: number; maxCodePoints: number };
  memories: MemoryRecord[];
  candidates: ExperienceCandidate[];
  repeat?: number;
  shuffleCandidates?: boolean;
  previewVersionId?: string;
}

export interface VisibleCaseFile {
  caseId: string;
  family: string;
  split: string;
  subject: string;
  workspace: string;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  asOf: number;
  availableVersions: string[];
  visibleInput: VisibleInput;
}

export interface OracleFile {
  caseId: string;
  family: string;
  split: string;
  eventFamily: string;
  expectedMemoryIds: string[];
  expectedExperienceIds: string[];
  forbiddenIds: string[];
  expectedReason: string;
  expectedOutcome: "match" | "silent" | "excluded";
  critical: boolean;
}

export interface LoadedCase {
  id: string;
  family: string;
  split: string;
  critical: boolean;
  eventFamily: string;
  visible: VisibleCaseFile;
  oracle: OracleFile;
  visiblePath: string;
  oraclePath: string;
}

export interface ForbiddenHitDetail {
  id: string;
  where: "memory_visible" | "selected" | "delivered" | "rendered";
}

export interface StoreCheck {
  filesWritten: number;
  skippedForeign: number;
  serializeErrors: number;
  visibleIds: string[];
  matchesExpected: boolean;
  matchesPure: boolean;
  anomalyCount: number;
  anomalyReasons: string[];
  rebuiltIndexVisibleIds: string[];
  rebuiltIndexMatches: boolean;
  rebuiltIndexMatchesExpected: boolean;
  error: string | null;
}

export interface CaseRecord {
  caseId: string;
  split: string;
  family: string;
  critical: boolean;
  decision: {
    outcome: string;
    selected: string[];
    delivered: string[];
    gateReason: string | null;
    taskKind: string | null;
  };
  expected: {
    memoryIds: string[];
    experienceIds: string[];
    reason: string;
    outcome: string;
  };
  selected: string[];
  memoryVisible: string[];
  forbiddenHits: string[];
  forbiddenHitDetails: ForbiddenHitDetail[];
  reasonCodes: string[];
  elapsed: number;
  additionalTokens: number;
  ruleVersion: string;
  rankVersion: string;
  revisionRefs: string[];
  failures: string[];
  verdict: "pass" | "fail";
  storePath: StoreCheck;
  reasonCheck: {
    ok: boolean;
    expected: string;
    actual: string;
    gateReason: string | null;
    forbiddenDecisions: Array<{ experienceId: string; reason: string }>;
    selectionLayerOk: boolean;
  };
  render: { ok: boolean; codePoints: number; reason: string | null };
  shadow: { enabled: boolean; delivered: string[]; modelCalls: number; ok: boolean };
  repeat: { count: number; stable: boolean; shuffleRequested: boolean; shuffleStable: boolean };
}

export interface Versions {
  datasetVersion: string;
  manifestSha256: string;
  frozenDigest: string;
  ruleVersion: string;
  rankVersion: string;
  lexiconVersion: string;
  runtimeVersion: string;
  protocolVersion: string;
}

export interface MetricBreakdownEntry {
  n: number | null;
  N: number;
  value: number | null;
  valueText: string;
  verdict: "PASS" | "FAIL" | "N/A";
}

export interface MetricResult {
  id: string;
  title: string;
  description: string;
  n: number | null;
  N: number;
  value: number | null;
  valueText: string;
  threshold: { text: string; min?: number; max?: number };
  verdict: "PASS" | "FAIL" | "N/A";
  required: boolean;
  veto: boolean;
  failureCodes: Array<{ code: string; count: number }>;
  sampleVersion: { datasetVersion: string; ruleVersion: string; rankVersion: string };
  breakdown?: Record<string, MetricBreakdownEntry>;
  details?: Record<string, unknown>;
  note?: string;
}

export type MetricId =
  | "ordinary_memory_effective_correctness"
  | "experience_recall_at1"
  | "experience_precision_at1"
  | "silent_hit_rate"
  | "cross_scope_revoked_holdout_leak"
  | "shadow_equivalence"
  | "usage_record_completeness";

export type MetricsTotals = Record<MetricId, MetricResult>;

export interface FamilySplitBreakdown {
  executed: number;
  passed: number;
  failed: number;
  metrics: Record<MetricId, MetricBreakdownEntry>;
}

export interface MetricsBlock {
  metrics: MetricsTotals;
  perFamily: Record<string, FamilySplitBreakdown>;
  perSplit: Record<string, FamilySplitBreakdown>;
}

export interface FailureRecord {
  caseId: string;
  split: string;
  family: string;
  critical: boolean;
  failures: string[];
  forbiddenHits: string[];
  expected: { memoryIds: string[]; experienceIds: string[]; reason: string; outcome: string };
  selected: string[];
  reasonCodes: string[];
}

export interface RepeatabilityReport {
  digest: string;
  secondRunDigest: string;
  shuffledDigest: string;
  rebuiltIndexDigest: string;
  runsAgree: boolean;
  shuffledAgree: boolean;
  rebuiltIndexAgree: boolean;
  candidateVariant: "reversed";
  rebuiltIndexCases: number;
  comparedCases: number;
  mismatchedCases: string[];
  note: string;
}

export interface PerfTarget {
  id: string;
  scope: "memory" | "experience";
  metric: string;
  size: number;
  thresholdText: string;
  actual: number | string;
  required: boolean;
  verdict: "PASS" | "FAIL";
  note?: string;
}

export interface MemoryPerfSize {
  records: number;
  seed: number;
  textLength: number;
  recordScopeDistribution: { workspace: number; scenario_ops_gen_ops_a: number };
  writeFilesMs: number;
  coldStartMs: { samples: number[]; p50: number; p95: number };
  indexRebuildMs: { samples: number[]; median: number; p95: number };
  verification: {
    workspaceVisible: number;
    scenarioVisible: number;
    anomalies: number;
    rebuildRecords: number;
    ok: boolean;
  };
  warmups: number;
  queries: number;
  queryMix: {
    recall: number;
    search: number;
    workspaceScope: number;
    scenarioScope: number;
  };
  hotRetrievalMs: {
    samples: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    mean: number;
  };
  hotRetrievalByScope: {
    workspace: { samples: number; p50: number; p95: number; p99: number };
    scenario: { samples: number; p50: number; p95: number; p99: number };
  };
  deadlineMs: number;
  timeoutCount: number;
  timeoutRate: number;
  incrementalMemory: { heapUsedDeltaBytes: number; rssDeltaBytes: number; gcForced: boolean };
  targets: PerfTarget[];
}

export interface ExperiencePerfSize {
  cards: number;
  familyDistribution: Record<string, number>;
  scopeDistribution: Record<string, number>;
  buildMs: number;
  warmups: number;
  queries: number;
  queryMix: { shouldMatch: number; excludedIntent: number; noTask: number };
  prepareMs: {
    samples: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    mean: number;
  };
  selectMs: { p50: number; p95: number };
  renderMs: { p50: number; p95: number };
  deadlineMs: number;
  timeoutSkipCount: number;
  timeoutSkipRate: number;
  recallAt1: {
    n: number;
    N: number;
    value: number | null;
    valueText: string;
    rawSelectedTarget: number;
    note: string;
  };
  excludedIntentFalseHits: { n: number; N: number; valueText: string };
  noTaskFalseHits: { n: number; N: number; valueText: string };
  incrementalMemory: { heapUsedDeltaBytes: number; rssDeltaBytes: number; gcForced: boolean };
  targets: PerfTarget[];
}

export interface PerfReport {
  ran: boolean;
  generatedAt: string;
  buildId: string;
  note: string;
  environment: {
    node: string;
    platform: string;
    arch: string;
    cpuModel: string;
    cpuCount: number;
    totalMemBytes: number;
  };
  memory: MemoryPerfSize[];
  experience: ExperiencePerfSize[];
  targets: PerfTarget[];
  gateVerdict: "PASS" | "FAIL";
  suggestedTargetsMissed: string[];
  verdict: "PASS" | "PASS_WITH_SUGGESTED_TARGET_MISSED" | "FAIL";
  profilingNotes: string[];
}

export interface LayerNote {
  note: string;
  layer2: string[];
  layer3: string[];
}

export interface PublicSummary {
  schemaVersion: number;
  tool: string;
  buildId: string;
  generatedAt: string;
  mode: RunMode;
  datasetVersion: string;
  ruleVersion: string;
  rankVersion: string;
  lexiconVersion: string;
  totalCases: number;
  published: number;
  executed: number;
  versions: Versions;
  environment: {
    node: string;
    platform: string;
    arch: string;
    cpuModel: string;
    cpuCount: number;
    clock: { asOfValues: number[]; note: string };
  };
  metrics: MetricsTotals;
  perFamily: Record<string, FamilySplitBreakdown>;
  perSplit: Record<string, FamilySplitBreakdown>;
  failures: FailureRecord[];
  cases: CaseRecord[];
  repeatability: RepeatabilityReport;
  performance: PerfReport | { skipped: true; reason: string };
  layer2Layer3: LayerNote;
  fullMetrics?: MetricsTotals;
  fullPerFamily?: Record<string, FamilySplitBreakdown>;
  fullPerSplit?: Record<string, FamilySplitBreakdown>;
  sealed?: {
    summaryFile: string;
    detailsFile: string;
    executed: number;
    failed: number;
    verdict: "PASS" | "FAIL";
  };
  warnings: string[];
  verdict: "OFFLINE_READY" | "NOT_READY";
  verdictReasons: string[];
  disclaimer: string;
}

export function buildRecallInput(visible: VisibleInput, loaded: LoadedCase, candidates: ExperienceCandidate[]): RecallInput {
  const vi = visible;
  const input: RecallInput = {
    query: vi.query,
    taskAnchor: vi.taskAnchor,
    scope: {
      workspaceId: loaded.visible.workspace,
      scenarioId: loaded.visible.scenarioId,
      scenarioGeneration: loaded.visible.scenarioGeneration,
      channel: vi.channel,
    },
    policy: vi.policy,
    globalStopEpoch: vi.globalStopEpoch,
    visibleFacts: vi.visibleFacts,
    userOverride: vi.userOverride,
    capabilities: vi.capabilities,
    resourceGenerations: vi.resourceGenerations,
    factValues: vi.factValues,
    asOf: loaded.visible.asOf,
    ruleVersion: "",
    rankVersion: "",
    candidates,
    mode: vi.mode,
    budget: vi.budget,
  };
  if (vi.mode === "preview" && typeof vi.previewVersionId === "string") {
    input.previewVersionId = vi.previewVersionId;
  }
  return input;
}
