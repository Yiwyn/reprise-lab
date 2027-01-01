import { z } from "zod";

// ---------------------------------------------------------------------------
// M8.2–M8.4 — experience cards: versioned methods, evidence, review, recall,
// paired experiments, scenario policy, exposure & feedback, admin API views.
// Single data definition for docs/m8/02-experience.md, 03-recall.md, 04-product.md.
// ---------------------------------------------------------------------------

export const EXPERIENCE_SCHEMA_VERSION = 1 as const;

export const EXPERIENCE_FAMILIES = ["incident_attribution", "data_reconciliation", "constraint_revision"] as const;
export const ExperienceFamilySchema = z.enum(EXPERIENCE_FAMILIES);
export type ExperienceFamily = z.infer<typeof ExperienceFamilySchema>;

/** Finite, versioned task-kind dictionary (C01). New domains need their own lexicon version. */
export const EXPERIENCE_TASK_KINDS = EXPERIENCE_FAMILIES;
export const ExperienceTaskKindSchema = ExperienceFamilySchema;
export type ExperienceTaskKind = z.infer<typeof ExperienceTaskKindSchema>;

/** Request-level actions that veto recall even when lexical overlap is high. */
export const EXPERIENCE_EXCLUDED_INTENTS = [
  "rewrite",
  "translate",
  "no_attribution",
  "no_experience",
  "list_only",
  "other_task",
] as const;
export const ExperienceExcludedIntentSchema = z.enum(EXPERIENCE_EXCLUDED_INTENTS);
export type ExperienceExcludedIntent = z.infer<typeof ExperienceExcludedIntentSchema>;

export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
export const CapabilityIdSchema = z.string().regex(CAPABILITY_ID_PATTERN, "无效的能力标识");
export const METHOD_KEY_PATTERN = /^[a-z][a-z0-9_.-]{1,79}$/;
export const MethodKeySchema = z.string().regex(METHOD_KEY_PATTERN, "无效的 methodKey");
export const EXPERIENCE_ID_PATTERN = /^exp_[A-Za-z0-9_-]{3,60}$/;
export const VERSION_ID_PATTERN = /^xv_[A-Za-z0-9_-]{3,60}$/;
export const RECEIPT_ID_PATTERN = /^rcp_[A-Za-z0-9_-]{3,60}$/;
export const EXPERIMENT_ID_PATTERN = /^xexp_[A-Za-z0-9_-]{3,60}$/;

// ---------------------------------------------------------------------------
// Card body + match spec
// ---------------------------------------------------------------------------

export const ExperienceBodySchema = z.strictObject({
  title: z.string().trim().min(1).max(60),
  when: z.string().trim().min(1).max(100),
  method: z.array(z.string().trim().min(1).max(100)).min(1).max(4),
  limits: z.array(z.string().trim().min(1).max(100)).min(1).max(3),
  verify: z.string().trim().min(1).max(100),
});
export type ExperienceBody = z.infer<typeof ExperienceBodySchema>;

export const MatchSpecSchema = z.strictObject({
  taskKinds: z.array(ExperienceTaskKindSchema).min(1).max(3),
  /** Every group must match at least one alias (case/width-normalized literal phrase). */
  requiredGroups: z.array(z.array(z.string().trim().min(1).max(40)).min(1).max(30)).min(1).max(6),
  supportingTerms: z.array(z.string().trim().min(1).max(40)).max(30),
  excludedIntents: z.array(ExperienceExcludedIntentSchema).max(10),
  requiredCapabilities: z.array(CapabilityIdSchema).max(10),
  /** Business-object terms the card is approved for (current-turn object match adds +5). */
  objectTerms: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});
export type MatchSpec = z.infer<typeof MatchSpecSchema>;

// ---------------------------------------------------------------------------
// Evidence, dependencies, versions, reviews, decisions
// ---------------------------------------------------------------------------

export const EVIDENCE_KINDS = ["release", "eval_run", "comparable_retest", "feedback", "manual"] as const;
export const EvidenceKindSchema = z.enum(EVIDENCE_KINDS);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const EVIDENCE_ROLES = ["origin", "transfer", "counterexample"] as const;
export const EvidenceRoleSchema = z.enum(EVIDENCE_ROLES);
export type EvidenceRole = z.infer<typeof EvidenceRoleSchema>;

export const EvidenceRefSchema = z.strictObject({
  kind: EvidenceKindSchema,
  id: z.string().min(1).max(120),
  revision: z.string().min(1).max(120),
  role: EvidenceRoleSchema,
  eventFamilyId: z.string().min(1).max(120),
  scopeRef: z.string().min(1).max(160),
  verifiedAt: z.number().int(),
  grantRef: z.string().min(1).max(120).nullable(),
});
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const DEPENDENCY_KINDS = ["resource", "fact", "scenario_generation", "grant", "capability"] as const;
export const DependencyKindSchema = z.enum(DEPENDENCY_KINDS);
export type DependencyKind = z.infer<typeof DependencyKindSchema>;

export const DependencyRefSchema = z.strictObject({
  kind: DependencyKindSchema,
  key: z.string().min(1).max(200),
  expectedGeneration: z.string().min(1).max(120).nullable(),
  expectedDigest: z.string().min(1).max(120).nullable(),
});
export type DependencyRef = z.infer<typeof DependencyRefSchema>;

export const EXPERIENCE_VERSION_STATES = [
  "draft",
  "eligible",
  "testing",
  "pending_review",
  "active",
  "paused",
  "superseded",
  "stale",
  "revoked",
  "rejected",
] as const;
export const ExperienceVersionStateSchema = z.enum(EXPERIENCE_VERSION_STATES);
export type ExperienceVersionState = z.infer<typeof ExperienceVersionStateSchema>;

export const ExperienceAuthorSchema = z.strictObject({
  role: z.enum(["admin", "system", "user"]),
  id: z.string().min(1).max(120),
});
export type ExperienceAuthor = z.infer<typeof ExperienceAuthorSchema>;

export const ExperienceVersionSchema = z.strictObject({
  versionId: z.string().regex(VERSION_ID_PATTERN),
  experienceId: z.string().regex(EXPERIENCE_ID_PATTERN),
  parentVersionId: z.string().regex(VERSION_ID_PATTERN).nullable(),
  schemaVersion: z.literal(EXPERIENCE_SCHEMA_VERSION),
  body: ExperienceBodySchema,
  matchSpec: MatchSpecSchema,
  evidenceRefs: z.array(EvidenceRefSchema).max(50),
  dependencyRefs: z.array(DependencyRefSchema).max(50),
  expiresAt: z.number().int().nullable(),
  author: ExperienceAuthorSchema,
  createdAt: z.number().int(),
  /** sha256 over the immutable content fields (approval/counters never enter the digest). */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ExperienceVersion = z.infer<typeof ExperienceVersionSchema>;

export const ExperienceSchema = z.strictObject({
  id: z.string().regex(EXPERIENCE_ID_PATTERN),
  workspaceId: z.string().min(1).max(120),
  scenarioId: z.string().min(1).max(60),
  scenarioGeneration: z.string().min(1).max(60),
  family: ExperienceFamilySchema,
  methodKey: MethodKeySchema,
  /** Aggregate concurrency revision. */
  revision: z.number().int().min(1),
  activeVersionId: z.string().regex(VERSION_ID_PATTERN).nullable(),
  workingVersionId: z.string().regex(VERSION_ID_PATTERN).nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Experience = z.infer<typeof ExperienceSchema>;

export const ReviewSchema = z.strictObject({
  versionId: z.string().regex(VERSION_ID_PATTERN),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  state: ExperienceVersionStateSchema,
  revision: z.number().int().min(1),
  calibrationRef: z.string().max(120).nullable(),
  experimentRef: z.string().max(120).nullable(),
  reviewerRef: z.string().max(120).nullable(),
  reasonCodes: z.array(z.string().max(80)).max(20),
  decidedAt: z.number().int().nullable(),
});
export type Review = z.infer<typeof ReviewSchema>;

export const DecisionEventSchema = z.strictObject({
  eventId: z.string().min(1).max(120),
  commandId: z.string().min(1).max(120),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  from: ExperienceVersionStateSchema.nullable(),
  to: ExperienceVersionStateSchema,
  actor: ExperienceAuthorSchema,
  reasonCode: z.string().max(80),
  at: z.number().int(),
});
export type DecisionEvent = z.infer<typeof DecisionEventSchema>;

// ---------------------------------------------------------------------------
// Recall explanation (admin diagnostics + runtime decisions)
// ---------------------------------------------------------------------------

export const RECALL_EXCLUSION_REASONS = [
  "policy_off",
  "policy_stale",
  "channel_not_allowed",
  "scope_unresolved",
  "not_active",
  "version_not_allowed",
  "expired",
  "revoked",
  "dependency_changed",
  "evidence_unknown",
  "capability_missing",
  "fact_conflict",
  "user_override",
  "task_mismatch",
  "excluded_intent",
  "ambiguous_task",
  "required_missing",
  "conflict",
  "duplicate",
  "insufficient_budget",
  "invalidated_before_send",
  "low_score",
  "lower_rank",
  "no_candidates",
  "timeout",
] as const;
export const RecallExclusionReasonSchema = z.enum(RECALL_EXCLUSION_REASONS);
export type RecallExclusionReason = z.infer<typeof RecallExclusionReasonSchema>;

export const RecallDecisionSchema = z.strictObject({
  experienceId: z.string(),
  versionId: z.string().nullable(),
  methodKey: z.string(),
  selected: z.boolean(),
  score: z.number().int().nullable(),
  reason: z.string(),
});
export type RecallDecision = z.infer<typeof RecallDecisionSchema>;

export interface RecallResult {
  selected: Array<{ experienceId: string; versionId: string; methodKey: string; score: number; title: string }>;
  excludedReasonCounts: Record<string, number>;
  decisions: RecallDecision[];
  ruleVersion: string;
  /** Request task classification (administrative diagnostics). */
  taskKind: string | null;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Calibration (E03)
// ---------------------------------------------------------------------------

export const CALIBRATION_LABELS = ["paraphrase", "distractor", "counterfactual", "insufficient"] as const;
export const CalibrationLabelSchema = z.enum(CALIBRATION_LABELS);
export type CalibrationLabel = z.infer<typeof CalibrationLabelSchema>;

export const CalibrationSampleSchema = z.strictObject({
  id: z.string().trim().min(1).max(60),
  label: CalibrationLabelSchema,
  text: z.string().trim().min(1).max(2000),
  /** Expected selector outcome for this sample. */
  expectedOutcome: z.enum(["match", "exclude"]),
  capabilities: z.array(CapabilityIdSchema).max(10).optional(),
  objectTerms: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  userOverride: z.boolean().optional(),
  /** Dialogue anchor for short follow-ups (optional). */
  taskAnchor: z.string().max(60).optional(),
});
export type CalibrationSample = z.infer<typeof CalibrationSampleSchema>;

export interface CalibrationCheck {
  name: string;
  passed: boolean;
  reasonCode: string | null;
  detail: string;
}

export interface CalibrationResult {
  calibrationRef: string | null;
  versionId: string;
  digest: string;
  /** Structure/label validation passed (E03 part 1). */
  structureAllowed: boolean;
  /** All required sample classes present. */
  complete: boolean;
  checks: CalibrationCheck[];
  reasonCodes: string[];
  missing: string[];
  nextAction: string | null;
  /** Replay result against the actual deterministic matcher (C01). */
  replay: Array<{ sampleId: string; expected: "match" | "exclude"; actual: "match" | "exclude"; reason: string; passed: boolean }>;
}

// ---------------------------------------------------------------------------
// Eligibility (E03)
// ---------------------------------------------------------------------------

export const ELIGIBILITY_STAGES = ["draft", "eligible", "testing", "pending_review", "active"] as const;

export interface EligibilityDecision {
  allowed: boolean;
  stage: (typeof ELIGIBILITY_STAGES)[number];
  reasonCodes: string[];
  missingEvidence: string[];
  nextAction: string | null;
  /** Human-readable, ordered reasons (for the review workbench). */
  reasons: Array<{ code: string; message: string }>;
}

// ---------------------------------------------------------------------------
// Experiments (C03)
// ---------------------------------------------------------------------------

export const EXPERIMENT_KINDS = ["method_gain", "end_to_end"] as const;
export const ExperimentKindSchema = z.enum(EXPERIMENT_KINDS);
export type ExperimentKind = z.infer<typeof ExperimentKindSchema>;

export const ENVIRONMENT_CLASSES = ["synthetic", "authorized"] as const;
export const EnvironmentClassSchema = z.enum(ENVIRONMENT_CLASSES);
export type EnvironmentClass = z.infer<typeof EnvironmentClassSchema>;

export const ExperimentSuccessCriteriaSchema = z.strictObject({
  minComparablePairs: z.number().int().min(1),
  minImproved: z.number().int().min(0),
  maxRegressed: z.number().int().min(0),
  maxCriticalRegressions: z.number().int().min(0),
  maxTokenDeltaRatio: z.number().min(0).max(10),
});
export type ExperimentSuccessCriteria = z.infer<typeof ExperimentSuccessCriteriaSchema>;

export const ExperimentSpecSchema = z.strictObject({
  schemaVersion: z.literal(1),
  experimentId: z.string().regex(EXPERIMENT_ID_PATTERN),
  workspaceId: z.string().min(1).max(120),
  scenarioId: z.string().min(1).max(60),
  scenarioGeneration: z.string().min(1).max(60),
  channel: z.enum(["web", "api"]),
  kind: ExperimentKindSchema,
  experienceId: z.string().regex(EXPERIENCE_ID_PATTERN),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  versionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  methodKey: MethodKeySchema,
  ruleVersion: z.string().min(1).max(60),
  rankVersion: z.string().min(1).max(60),
  datasetVersion: z.string().min(1).max(120),
  datasetDigest: z.string().min(1).max(120),
  resourceGeneration: z.string().min(1).max(120),
  resourceDigest: z.string().min(1).max(120),
  modelRef: z.string().min(1).max(200).nullable(),
  modelParamsDigest: z.string().min(1).max(120),
  frozenMemoryDigest: z.string().min(1).max(120),
  frozenInputDigest: z.string().min(1).max(120),
  toolSet: z.array(z.string().min(1).max(120)).max(100),
  budgetLimit: z.strictObject({
    maxTokens: z.number().int().min(0),
    maxPairs: z.number().int().min(1),
  }),
  repetitions: z.number().int().min(1).max(10),
  seed: z.number().int(),
  successCriteria: ExperimentSuccessCriteriaSchema,
  environmentClass: EnvironmentClassSchema,
  createdAt: z.number().int(),
  /** Immutable digest over the frozen spec (excluding this field). */
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ExperimentSpec = z.infer<typeof ExperimentSpecSchema>;

export const EXPERIMENT_PAIR_OUTCOMES = ["improved", "equal", "regressed", "undecided"] as const;
export const ExperimentPairOutcomeSchema = z.enum(EXPERIMENT_PAIR_OUTCOMES);
export type ExperimentPairOutcome = z.infer<typeof ExperimentPairOutcomeSchema>;

export const ExperimentPairSchema = z.strictObject({
  pairId: z.string().min(1).max(120),
  caseId: z.string().min(1).max(120),
  repetition: z.number().int().min(0),
  order: z.enum(["ab", "ba"]),
  status: z.enum(["completed", "invalid"]),
  invalidReason: z.string().max(120).nullable(),
  outcome: ExperimentPairOutcomeSchema.nullable(),
  criticalRegression: z.boolean(),
  a: z.strictObject({
    tokens: z.number().int().min(0).nullable(),
    latencyMs: z.number().int().min(0).nullable(),
    inputDigest: z.string().max(120),
    outputDigest: z.string().max(120),
  }),
  b: z.strictObject({
    tokens: z.number().int().min(0).nullable(),
    latencyMs: z.number().int().min(0).nullable(),
    inputDigest: z.string().max(120),
    outputDigest: z.string().max(120),
  }),
});
export type ExperimentPair = z.infer<typeof ExperimentPairSchema>;

export const ExperimentReceiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  receiptId: z.string().regex(RECEIPT_ID_PATTERN),
  experimentId: z.string().regex(EXPERIMENT_ID_PATTERN),
  workspaceId: z.string().min(1).max(120),
  scenarioId: z.string().min(1).max(60),
  scenarioGeneration: z.string().min(1).max(60),
  channel: z.enum(["web", "api"]),
  kind: ExperimentKindSchema,
  experienceId: z.string().regex(EXPERIENCE_ID_PATTERN),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  versionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  configDigest: z.string().min(1).max(120),
  datasetVersion: z.string().min(1).max(120),
  rankVersion: z.string().min(1).max(60),
  environmentClass: EnvironmentClassSchema,
  pairCounts: z.strictObject({
    total: z.number().int().min(0),
    comparable: z.number().int().min(0),
    invalid: z.number().int().min(0),
    improved: z.number().int().min(0),
    equal: z.number().int().min(0),
    regressed: z.number().int().min(0),
    undecided: z.number().int().min(0),
  }),
  invalidReasons: z.record(z.string(), z.number().int().min(0)),
  criticalRegressions: z.number().int().min(0),
  gain: z.number().int(),
  tokenDelta: z.strictObject({
    a: z.number().int().min(0),
    b: z.number().int().min(0),
    delta: z.number().int(),
    ratio: z.number().nullable(),
  }),
  latencyDelta: z.strictObject({ aMs: z.number().int().min(0), bMs: z.number().int().min(0) }),
  decision: z.enum(["pass", "fail", "inconclusive", "invalid"]),
  failureReasons: z.array(z.string().max(80)),
  reviewerRef: z.string().max(120).nullable(),
  issuedAt: z.number().int(),
  validUntil: z.number().int().nullable(),
});
export type ExperimentReceipt = z.infer<typeof ExperimentReceiptSchema>;

export const EXPERIMENT_STATUSES = ["queued", "running", "completed", "cancelled", "stale", "failed"] as const;
export const ExperimentStatusSchema = z.enum(EXPERIMENT_STATUSES);
export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;

export interface ExperimentView {
  experimentId: string;
  jobId: string;
  spec: ExperimentSpec;
  status: ExperimentStatus;
  /** Actual progress: completed pairs / planned pairs. */
  completedPairs: number;
  plannedPairs: number;
  unknownSpend: boolean;
  invalidReasons: Record<string, number>;
  receipt: ExperimentReceipt | null;
  error: string | null;
  cancelled: boolean;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Policy (C04)
// ---------------------------------------------------------------------------

export const EXPERIENCE_MODES = ["off", "shadow", "enabled"] as const;
export const ExperienceModeSchema = z.enum(EXPERIENCE_MODES);
export type ExperienceMode = z.infer<typeof ExperienceModeSchema>;

export const EXPERIENCE_CHANNELS = ["web", "api"] as const;
export const ExperienceChannelSchema = z.enum(EXPERIENCE_CHANNELS);
export type ExperienceChannel = z.infer<typeof ExperienceChannelSchema>;

export const ExperiencePolicySchema = z.strictObject({
  workspaceId: z.string().min(1).max(120),
  scenarioId: z.string().min(1).max(60),
  scenarioGeneration: z.string().min(1).max(60),
  revision: z.number().int().min(0),
  generation: z.number().int().min(0),
  mode: ExperienceModeSchema,
  channels: z.array(ExperienceChannelSchema).max(2),
  allowedVersionIds: z.array(z.string().regex(VERSION_ID_PATTERN)).max(200),
  perRequestBudget: z.number().int().min(0).max(8192),
  /** Must equal the current global stop epoch for the policy to take effect. */
  stopEpoch: z.number().int().min(0),
  validUntil: z.number().int().nullable(),
  retentionDays: z.number().int().min(1).max(3650),
  grantRef: z.string().max(120).nullable(),
  updatedAt: z.number().int(),
});
export type ExperiencePolicy = z.infer<typeof ExperiencePolicySchema>;

export interface ExperiencePolicyView {
  policy: ExperiencePolicy;
  /** Effective mode after global stop, expiry and generation checks. */
  effectiveMode: "off" | "shadow" | "enabled";
  effectiveReason: string | null;
  globalStopEpoch: number;
  /** Estimated context cost per request for the allowed versions (tokens, code points). */
  estimatedTokens: number;
  estimatedCodePoints: number;
}

export const PutExperiencePolicyInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  expectedRevision: z.number().int().min(0),
  mode: ExperienceModeSchema,
  channels: z.array(ExperienceChannelSchema).max(2),
  allowedVersionIds: z.array(z.string().regex(VERSION_ID_PATTERN)).max(200),
  perRequestBudget: z.number().int().min(0).max(8192).optional(),
  validUntil: z.number().int().nullable(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  grantRef: z.string().max(120).nullable().optional(),
  /** Required when widening mode/channels/versions beyond the current effective grant. */
  confirmExpansion: z.boolean().optional(),
});
export type PutExperiencePolicyInput = z.infer<typeof PutExperiencePolicyInputSchema>;

export const StopAllExperiencesInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(300),
});
export type StopAllExperiencesInput = z.infer<typeof StopAllExperiencesInputSchema>;

export interface GlobalStopView {
  epoch: number;
  stoppedAt: number;
  reason: string;
  requestId: string;
}

// ---------------------------------------------------------------------------
// Exposure, use explanation, feedback (C04 / W03)
// ---------------------------------------------------------------------------

export const EXPERIENCE_USE_STAGES = ["matched", "rendered", "sent", "feedback", "unknown"] as const;
export const ExperienceUseStageSchema = z.enum(EXPERIENCE_USE_STAGES);
export type ExperienceUseStage = z.infer<typeof ExperienceUseStageSchema>;

/** Minimal exposure record: never stores query text, card body, or full user identity. */
export const ExperienceExposureRecordSchema = z.strictObject({
  workspaceId: z.string().min(1).max(120),
  runId: z.string().min(1).max(120),
  modelRequestOrdinal: z.number().int().min(1),
  scenarioId: z.string().min(1).max(60),
  scenarioGeneration: z.string().min(1).max(60),
  channel: ExperienceChannelSchema,
  experienceId: z.string().regex(EXPERIENCE_ID_PATTERN),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  ruleVersion: z.string().max(60),
  stage: ExperienceUseStageSchema,
  reasonCodes: z.array(z.string().max(80)).max(10),
  addedTokens: z.number().int().min(0),
  elapsedMs: z.number().int().min(0),
  at: z.number().int(),
});
export type ExperienceExposureRecord = z.infer<typeof ExperienceExposureRecordSchema>;

export const EXPERIENCE_VOTES = ["useful", "irrelevant", "outdated", "contradiction", "clear"] as const;
export const ExperienceVoteSchema = z.enum(EXPERIENCE_VOTES);
export type ExperienceVote = z.infer<typeof ExperienceVoteSchema>;

/** What a normal chat participant may see about experience use in one of their runs. */
export interface ExperienceUseView {
  runId: string;
  used: boolean;
  status: "sent" | "matched_only" | "shadow" | "none" | "unknown";
  items: Array<{ title: string; useRef: string; vote: ExperienceVote | null }>;
  reasonCodes: string[];
}

export const ExperienceFeedbackInputSchema = z.strictObject({
  useRef: z.string().min(8).max(200),
  vote: ExperienceVoteSchema,
  requestId: z.string().trim().min(1).max(100),
});
export type ExperienceFeedbackInput = z.infer<typeof ExperienceFeedbackInputSchema>;

export const ExperiencePreferenceInputSchema = z.strictObject({
  preference: z.enum(["skip_next", "reset"]),
  requestId: z.string().trim().min(1).max(100),
  expectedRevision: z.number().int().min(0).optional(),
});
export type ExperiencePreferenceInput = z.infer<typeof ExperiencePreferenceInputSchema>;

// ---------------------------------------------------------------------------
// Admin API inputs
// ---------------------------------------------------------------------------

export const CreateExperienceInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  scenarioId: z.string().trim().min(1).max(60),
  family: ExperienceFamilySchema,
  methodKey: MethodKeySchema,
  body: ExperienceBodySchema,
  matchSpec: MatchSpecSchema,
  evidenceRefs: z.array(EvidenceRefSchema).max(50).optional(),
  expiresAt: z.number().int().nullable().optional(),
});
export type CreateExperienceInput = z.infer<typeof CreateExperienceInputSchema>;

export const CreateExperienceFromReleaseInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  releaseId: z.string().trim().min(1).max(120),
  family: ExperienceFamilySchema,
  methodKey: MethodKeySchema,
  /** Deterministic template (default) or one authorized model draft pass. */
  draftMode: z.enum(["template", "model"]).optional(),
  /** Optional administrator edits applied after projection. */
  body: ExperienceBodySchema.optional(),
  matchSpec: MatchSpecSchema.optional(),
  expiresAt: z.number().int().nullable().optional(),
});
export type CreateExperienceFromReleaseInput = z.infer<typeof CreateExperienceFromReleaseInputSchema>;

export const ReviseExperienceInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  expectedRevision: z.number().int().min(1),
  parentVersionId: z.string().regex(VERSION_ID_PATTERN),
  parentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  body: ExperienceBodySchema,
  matchSpec: MatchSpecSchema,
  evidenceRefs: z.array(EvidenceRefSchema).max(50),
  expiresAt: z.number().int().nullable().optional(),
});
export type ReviseExperienceInput = z.infer<typeof ReviseExperienceInputSchema>;

export const CalibrateExperienceInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  samples: z.array(CalibrationSampleSchema).min(1).max(60),
});
export type CalibrateExperienceInput = z.infer<typeof CalibrateExperienceInputSchema>;

export const PreviewExperienceInputSchema = z.strictObject({
  versionId: z.string().regex(VERSION_ID_PATTERN),
  samples: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(60).optional(),
        text: z.string().trim().min(1).max(2000),
        capabilities: z.array(CapabilityIdSchema).max(10).optional(),
        objectTerms: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
        userOverride: z.boolean().optional(),
        taskAnchor: z.string().max(60).optional(),
      }),
    )
    .min(1)
    .max(20),
});
export type PreviewExperienceInput = z.infer<typeof PreviewExperienceInputSchema>;

export interface ExperiencePreviewItem {
  id: string | null;
  text: string;
  matched: boolean;
  reason: string;
  /** Rendered prompt block that would be injected (only when matched and renderable). */
  rendered: string | null;
  /** Budget/over-length block reason when matched but not renderable. */
  blockedReason: string | null;
  score: number | null;
}

export interface ExperiencePreviewResult {
  versionId: string;
  digest: string;
  items: ExperiencePreviewItem[];
}

export const StartExperimentInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  kind: ExperimentKindSchema,
  datasetId: z.string().trim().min(1).max(120),
  budget: z.strictObject({
    maxTokens: z.number().int().min(0).max(100_000_000),
    maxPairs: z.number().int().min(1).max(1000),
  }),
  repetitions: z.number().int().min(1).max(10).optional(),
  environmentClass: EnvironmentClassSchema.optional(),
  reviewerRef: z.string().trim().min(1).max(120).optional(),
});
export type StartExperimentInput = z.infer<typeof StartExperimentInputSchema>;

export const EXPERIENCE_DECISION_ACTIONS = ["approve", "reject", "pause", "resume", "revoke"] as const;
export const ExperienceDecisionActionSchema = z.enum(EXPERIENCE_DECISION_ACTIONS);
export type ExperienceDecisionAction = z.infer<typeof ExperienceDecisionActionSchema>;

export const ExperienceDecisionInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  expectedRevision: z.number().int().min(1),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().max(300).optional(),
  experimentRef: z.string().regex(RECEIPT_ID_PATTERN).nullable().optional(),
});
export type ExperienceDecisionInput = z.infer<typeof ExperienceDecisionInputSchema>;

export const ExperimentCancelInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  reason: z.string().trim().max(300).optional(),
});
export type ExperimentCancelInput = z.infer<typeof ExperimentCancelInputSchema>;

export const PurgeExperienceInputSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(100),
  previewRef: z.string().min(8).max(200),
  versionIds: z.array(z.string().regex(VERSION_ID_PATTERN)).min(1).max(100).optional(),
});
export type PurgeExperienceInput = z.infer<typeof PurgeExperienceInputSchema>;

export interface PurgePreview {
  previewRef: string;
  experienceId: string;
  /** Versions whose content would be removed. */
  targets: Array<{ versionId: string; state: ExperienceVersionState; title: string; digest: string }>;
  /** Minimal tombstones/operation receipts that are retained (content-free). */
  retained: string[];
  /** Independent release records are never removed. */
  retainedReleases: string[];
  expiresAt: number;
}

export interface PurgeResult {
  experienceId: string;
  revoked: boolean;
  removedVersionIds: string[];
  /** Remaining targets when partially completed (interrupted); empty when done. */
  remainingVersionIds: string[];
  complete: boolean;
  nextAction: string | null;
}

// ---------------------------------------------------------------------------
// Admin views
// ---------------------------------------------------------------------------

export const EXPERIENCE_ACTIONS = [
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
] as const;
export const ExperienceActionSchema = z.enum(EXPERIENCE_ACTIONS);
export type ExperienceAction = z.infer<typeof ExperienceActionSchema>;

export interface ExperienceVersionSummary {
  versionId: string;
  parentVersionId: string | null;
  state: ExperienceVersionState;
  title: string;
  when: string;
  expiresAt: number | null;
  author: ExperienceAuthor;
  createdAt: number;
  digest: string;
  evidenceCount: number;
  independentEventFamilies: number;
  hasCounterexample: boolean;
  calibrationRef: string | null;
  experimentRef: string | null;
  reviewerRef: string | null;
  reasonCodes: string[];
  decidedAt: number | null;
}

export interface ExperienceVersionView {
  version: ExperienceVersion;
  review: Review;
  parent: { versionId: string; digest: string } | null;
  diffFromParent: Array<{ field: string; before: unknown; after: unknown }>;
  sourceSummaries: Array<{
    kind: EvidenceKind;
    id: string;
    revision: string;
    role: EvidenceRole;
    eventFamilyId: string;
    scopeRef: string;
    verifiedAt: number;
    grantRef: string | null;
    status: "verified" | "stale" | "unavailable" | "forbidden";
    statusReason: string | null;
  }>;
  calibration: CalibrationResult | null;
  receipt: ExperimentReceipt | null;
}

export interface ExperienceBlockedReason {
  code: string;
  message: string;
  nextAction: string | null;
}

export interface ExperienceSummary {
  id: string;
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  family: ExperienceFamily;
  methodKey: string;
  revision: number;
  activeVersionId: string | null;
  workingVersionId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Row label for the workbench: effective/approved/observed/off/draft-combined. */
  status: string;
  active: ExperienceVersionSummary | null;
  working: ExperienceVersionSummary | null;
  lastVerifiedAt: number | null;
  lastUsedAt: number | null;
  policyMode: ExperienceMode;
  acceptedCount: number;
  rejectedCount: number;
}

export interface ExperienceDetailView {
  experience: Experience;
  summary: ExperienceSummary;
  activeVersion: ExperienceVersionView | null;
  workingVersion: ExperienceVersionView | null;
  versions: ExperienceVersionSummary[];
  allowedActions: ExperienceAction[];
  blockedReasons: ExperienceBlockedReason[];
  policy: ExperiencePolicyView | null;
  /** Pending review flags: at least 2 conflicting feedback votes from distinct runs in 7 days. */
  feedbackConflicts: { distinctRuns: number; reasonCodes: string[] } | null;
}

export interface ExperienceListQuery {
  scenarioId?: string;
  state?: ExperienceVersionState;
  methodKey?: string;
  cursor?: string;
  limit?: number;
}

export interface ExperienceList {
  items: ExperienceSummary[];
  nextCursor: string | null;
}

export interface ExperienceVersionDiff {
  version: ExperienceVersionView;
}

export const ExperienceListQuerySchema = z.strictObject({
  scenarioId: z.string().trim().min(1).max(60).optional(),
  state: ExperienceVersionStateSchema.optional(),
  methodKey: MethodKeySchema.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const CreateExperienceResponseSchema = z.strictObject({
  experienceId: z.string().regex(EXPERIENCE_ID_PATTERN),
  versionId: z.string().regex(VERSION_ID_PATTERN),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  deduplicated: z.boolean(),
  mergeSuggested: z.boolean(),
});
export type CreateExperienceResponse = z.infer<typeof CreateExperienceResponseSchema>;
