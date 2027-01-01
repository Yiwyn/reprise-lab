export { createRuntime, Runtime } from "./runtime.js";
export { RuntimeError, toErrorPayload } from "./errors.js";
export { applyDotenvFiles, parseDotenv } from "./env.js";
export type { DotenvLoadResult, DotenvParseResult } from "./env.js";
export { projectSkillsDirFor, workspaceIdFor } from "./skills/dirs.js";
export { EventHub } from "./events/event-hub.js";
export {
  AttachmentStore,
  attachmentIdForBytes,
  decodeBase64Image,
  normalizeImageMime,
  sniffImageMime,
} from "./attachments/store.js";
export type { StoredAttachment } from "./attachments/store.js";
export { renderSessionMarkdown } from "./sessions/export.js";
export {
  PermissionBroker,
  DEFAULT_PERMISSION_POLICY,
  evaluatePolicy,
  matchesToolPattern,
  summarizeToolCall,
} from "./permissions/broker.js";
export type { PermissionPolicyConfig, PermissionPolicyOverlay, PolicyDecision } from "./permissions/broker.js";
export { ScenarioStore } from "./scenarios/store.js";
export type { ScenarioStoreOptions } from "./scenarios/store.js";
export {
  authorizeScenarioDiscovery,
  buildScenarioPolicy,
  defaultScenarioPolicy,
  scenarioPolicyToBudgetPolicy,
} from "./scenarios/policy.js";
export type { DiscoveryAuthorization } from "./scenarios/policy.js";
export { ModelConfigStore, isChatModelEntry } from "./models/store.js";
export type { ModelBaseEntry, ModelConfigStoreOptions, ModelsFileSnapshot } from "./models/store.js";
export { MASKED_SECRET, classifyApiKey, isSensitiveHeader, maskHeaders, mergeMaskedHeaders } from "./models/format.js";
export {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  parseModelsResponse,
  probeEndpointFor,
  probeModels,
  resolveConfigValue,
} from "./models/probe.js";
export type { ProbeHttpResult, ProbeStyle, RawDiscoveredModel } from "./models/probe.js";
export type { ApiKeyClassification, ApiKeySource } from "./models/format.js";
export {
  KernelInputError,
  injectMemoryContext,
  buildLiveContextMessages,
  prepareExperienceWithTimeout,
  collectMemoryItems,
  createKernelExperienceRunState,
  nextModelRequestOrdinal,
  recordKernelExperiencePrepared,
  applyKernelExperienceDraft,
  flushKernelExperiencePending,
  EXPERIENCE_PREPARE_TIMEOUT_MS,
} from "./kernel/sdk.js";
export type {
  KernelExperienceHooks,
  KernelExperiencePrepared,
  KernelExperiencePrepareInput,
  KernelExperienceDeliveredInfo,
  KernelExperienceDelivery,
  KernelExperienceRunState,
} from "./kernel/sdk.js";
export {
  MemoryStore,
  deriveMemoryTitle,
  normalizeMemoryTags,
  tokenizeForRecall,
  rankMemories,
  normalizeQuery,
  memoryContentDigest,
  memoryRecordDigest,
  normalizeMemoryContent,
} from "./memory/store.js";
export type {
  MemoryStoreOptions,
  MemoryFaultInjector,
  MemoryFaultDetail,
  MemoryAnomaly,
  MemoryRebuildResult,
  MemoryRecoverResult,
  MemoryChange,
  MemoryChangeKind,
  MemoryDependentRef,
  MemoryDependentLookup,
  MemoryCreateOptions,
  MemoryWriteToolInput,
  MemoryWriteReflectionInput,
  MemoryWriteResult,
  MemoryReflectionWriteResult,
  MemoryReplaceResult,
  MemoryInheritResult,
} from "./memory/store.js";
export {
  workspaceScopeFor,
  scenarioScopeFor,
  classifyMemoryScope,
  deriveEffectiveState,
  decideMemoryVisibility,
  resolveSingleValue,
  effectiveVisible,
} from "./memory/lifecycle.js";
export type { MemoryScopeRef, MemoryKeyState } from "./memory/lifecycle.js";
export {
  serializeMemoryFile,
  parseMemoryRecord,
  parseMemoryFile,
  canonicalJson as memoryCanonicalJson,
} from "./memory/codec.js";
export { ScenarioBindingStore, isScenarioGeneration } from "./scenarios/bindings.js";
export type { ScenarioBindingRecord, ScenarioBindingStoreOptions } from "./scenarios/bindings.js";
export { ExperienceService } from "./experience/service.js";
export type { ExperienceServiceDeps } from "./experience/service.js";
export {
  selectExperiences,
  LOWER_RANK_REASON,
  M8_RULE_VERSION,
  M8_RANK_VERSION,
} from "./experience/match.js";
export { M8_LEXICON_VERSION, classifyQuery, normalizeText, TASK_KEYWORDS, EXCLUDED_INTENT_KEYWORDS } from "./experience/features.js";
export { resolveScenarioCapabilities, CAPABILITY_GRANT_PREFIX } from "./experience/capabilities.js";
export {
  renderExperienceBlock,
  renderExperienceBlockForBudget,
  renderMemoryBlock,
  experienceBudget,
  estimateTokensUpperBound,
  EXPERIENCE_BLOCK_HEADER,
  REPRISE_INJECTED_KEY,
} from "./experience/context.js";
export type { RecallInput, RecallEngineOutput, ExperienceCandidate, ResolvedScope, EvidenceProvider, ProjectedEvidenceSource, EvidenceReadResult } from "./experience/contracts.js";
export { ExperienceStore, computeVersionDigest } from "./experience/store.js";
export type { ScenarioManifest, ManifestExperience, VersionMeta, ExperimentBinding, CommandReceipt } from "./experience/store.js";
export { ExperienceLifecycle, createIdFactory, computeWorkingVersionId } from "./experience/lifecycle.js";
export type { ExperienceScope, LifecycleResult } from "./experience/lifecycle.js";
export {
  createEvidenceProvider,
  createVersionServiceEvidenceReader,
  eventFamilyIdFor,
  resourceKeyString,
} from "./experience/evidence.js";
export { draftFromRelease, createManualDraft, defaultMatchSpec, EXTRACTOR_VERSION } from "./experience/draft.js";
export { projectEvidenceForDraft, reviewDraftForAnswerLeak, counterfactualReview } from "./experience/projection.js";
export { calibrateVersion, calibrationRefFor, calibrationCandidate } from "./experience/calibrate.js";
export { evaluateTestingEligibility, evaluateApproval, matchSpecsConflict } from "./experience/eligibility.js";
export { RevocationManager, buildReverseIndex, checkVersionValidity, previewPurgeExperience, purgeExperience } from "./experience/revoke.js";
export { PolicyStore, PolicyConfirmationRequiredError, computePolicyExpansion } from "./experience/policy.js";
export { ExposureStore } from "./experience/exposure.js";
export {
  createExperimentSpec,
  runExperiment,
  computeReceipt,
  verifyReceipt,
  computeConfigDigest,
  defaultSuccessCriteria,
  loadExperimentDataset,
  parseExperimentDataset,
  generateExperimentId,
  experimentRequestDigest,
  normalizeRequestDiff,
} from "./experience/experiment.js";
export type { ExperimentDriver, ExperimentDataset, ExperimentDatasetCase, ExperimentPairSideInput, ExperimentPairSideResult } from "./experience/experiment.js";
export { blindGrade, gradeOutput } from "./experience/grading.js";
export { extractRememberContent } from "./memory/reflect.js";
export {
  MAX_FORWARD_HEADER_VALUE,
  currentRequestHeaders,
  headersFingerprint,
  interpolateEnv,
  mergeHeaders,
  normalizeIncomingHeaders,
  parseMcpForwardConfig,
  resolveForwardedHeaders,
  runWithRequestHeaders,
} from "./mcp/forward.js";
export type { McpForwardConfigResult, McpForwardRule } from "./mcp/forward.js";
export {
  EvalCenter,
  isSafeRelativePath,
  resolveCandidateTarget,
  validateSuiteInput,
} from "./evals/center.js";
export type {
  EvalCenterKernel,
  EvalCenterOptions,
  EvalJobAutomationApproval,
  EvalJobAutomationContext,
  EvalJobAutomationEnvironment,
  EvalJobEnqueueOptions,
  EvalRunAsyncOptions,
  ResolvedEvalCandidate,
} from "./evals/center.js";
export { AutomationCoordinator } from "./evals/automation-coordinator.js";
export type {
  AutomationControlInput,
  AutomationCoordinatorActions,
  AutomationCoordinatorOptions,
  AutomationCrashPoint,
  AutomationEnqueueRequest,
  AutomationHookInfo,
  AutomationRecoveryItem,
  AutomationRecoverySummary,
  AutomationStartInput,
} from "./evals/automation-coordinator.js";
export { DiscoveryStore } from "./evals/discovery-store.js";
export type { DiscoveryStoreOptions } from "./evals/discovery-store.js";
export {
  DiscoveryEngine,
  DISCOVERY_MAX_AUTO_STARTS_PER_UTC_DAY,
  DISCOVERY_WINDOW_MS,
  discoverySignalIdForKey,
} from "./evals/discovery-engine.js";
export type {
  DiscoveryAcceptResult,
  DiscoveryAutoCycleInfo,
  DiscoveryEngineOptions,
  DiscoveryIngestResult,
  DiscoveryRecoveryResult,
  DiscoveryReviewInput,
} from "./evals/discovery-engine.js";
export { DiscoveryRun, classifyToolFailure, extractBusinessObject } from "./evals/discovery.js";
export { observationRatio, summarizeObservation } from "./evals/observation.js";
export { VersionService } from "./evals/version-service.js";
export { VersionStore, canonicalJson, resourceKeyHash, sha256Hex } from "./evals/version-store.js";
export {
  diffResourceSnapshots,
  normalizeResourceKey,
  snapshotContentDigest,
  snapshotDependencyDigest,
  snapshotImpact,
  snapshotsEqual,
} from "./evals/versions.js";
export type { ObservationIssueReview, ObservationRatio, ObservationSummary } from "./evals/observation.js";
export {
  FeedbackStore,
  DEFAULT_FEEDBACK_RETENTION_DAYS,
  buildFeedbackExport,
  feedbackIdFor,
  feedbackPayloadDigest,
  feedbackView,
  isFeedbackEvidenceAvailable,
  summarizeFeedbackViews,
} from "./evals/feedback.js";
export type { FeedbackPruneResult, FeedbackStoreOptions } from "./evals/feedback.js";
export { EvalStore, isSafeEvalId } from "./evals/store.js";
export type { EvalStoreOptions } from "./evals/store.js";
export { AUTOMATION_DECISION_COMMANDS, automationOperationKey, decide, isAutomationReasonCode } from "./evals/automation.js";
export type {
  AutomationActionDecision,
  AutomationApprovalSnapshot,
  AutomationAuthorizationSnapshot,
  AutomationBaselineResultSnapshot,
  AutomationBaselineSnapshot,
  AutomationBudgetStateSnapshot,
  AutomationCurrentEnvironmentSnapshot,
  AutomationCycleSnapshot,
  AutomationDecision,
  AutomationDecisionCommand,
  AutomationDecisionSnapshot,
  AutomationDiagnosisSnapshot,
  AutomationFullRunSnapshot,
  AutomationJobSnapshot,
  AutomationProposalSnapshot,
  AutomationQuickCheckSnapshot,
  AutomationRunResultSnapshot,
  AutomationSourceSnapshotInput,
  AutomationStopDecision,
  AutomationSuiteSnapshot,
  AutomationSuiteTaskSnapshot,
} from "./evals/automation.js";
export { AutomationStore, automationPayloadDigest, isTerminalAutomationState } from "./evals/automation-store.js";
export type { AutomationStoreOptions } from "./evals/automation-store.js";
export {
  AutomationBudgetLedger,
  BUDGET_COUNTER_FIELDS,
  addBudgetCounters,
  assertBudgetTaskContinuation,
  assertBudgetTimeRemaining,
  budgetIsQuickContext,
  budgetModelTimeoutMs,
  budgetQuickDeadlineAt,
  budgetTaskTimeoutMs,
  createOfflinePilotAttemptBudget,
  createOfflinePilotDailyBudget,
  effectiveEntryCounters,
  emptyBudgetCounters,
  entryHasUnknownUsage,
  getAutomationBudgetContext,
  normalizeBudgetCounters,
  reserveBudgetCandidate,
  reserveBudgetModelCall,
  reserveBudgetSuiteRun,
  settleBudgetCandidate,
  settleBudgetModelCall,
  settleBudgetSuiteRun,
  utcDayFor,
  withAutomationBudgetContext,
} from "./evals/budget.js";
export type {
  AutomationBudgetContextOptions,
  AutomationBudgetLedgerOptions,
  BudgetCandidateReservation,
  BudgetCapacityResult,
  BudgetCounterField,
  BudgetDenyReason,
  BudgetDenyResult,
  BudgetModelReservation,
  BudgetPreviewResult,
  BudgetReserveResult,
  BudgetReserveResultOk,
  BudgetSettleResult,
  BudgetSuiteReservation,
  PromotionBudgetState,
} from "./evals/budget.js";
export { McpReplaySession } from "./evals/replay.js";
export type { ReplayToolSpec, ReplayStats } from "./evals/replay.js";
export { extractEvalTasksFromSession } from "./evals/from-session.js";
export type { ExtractSessionTasksOptions } from "./evals/from-session.js";
export { classifyStopReason, describeCheck, gradeTask } from "./evals/grader.js";
export type { GradedTask } from "./evals/grader.js";
export { EVAL_GATE_EPSILON, editableTasks, evaluateGate } from "./evals/gate.js";
export type { EvalGateResult } from "./evals/gate.js";
export { benchmarkMcpToolName, benchmarkToEvalTask, benchmarkWitnessExample, evaluateBenchmarkWitnesses } from "./evals/benchmark.js";
export type {
  BenchmarkCaseInput,
  BenchmarkFixture,
  BenchmarkOracle,
  BenchmarkWitness,
  BenchmarkWitnessDocument,
  BenchmarkWitnessResult,
} from "./evals/benchmark.js";
export {
  PROMPT_CANDIDATE_MAX_CHARS,
  SKILL_CANDIDATE_MAX_CHARS,
  blockingMechanicalFailures,
  formatMechanicalFailures,
  runMechanicalChecks,
} from "./evals/mechanical.js";
export type { MechanicalCheckInput } from "./evals/mechanical.js";
export { EvalAdviceManager } from "./evals/advice.js";
export type { EvalAdviceManagerOptions } from "./evals/advice.js";
export { EvalJobManager } from "./evals/jobs.js";
export type { EvalJobContext, EvalJobResultRef } from "./evals/jobs.js";
export {
  EVAL_ANALYSIS_MARKER,
  EVAL_REFLECT_MARKER,
  buildAnalysisSystemPrompt,
  buildAnalysisUserPrompt,
  buildDiagnosisTaskDrafts,
  buildReflectionSystemPrompt,
  buildReflectionUserPrompt,
  extractJsonObject,
  formatTranscript,
  parseAnalysisResponse,
  parseReflectionResponse,
  selectAnalysisEntryIds,
  suggestedTargetsForFinding,
} from "./evals/analyze.js";
export type {
  AnalysisLlmAdvice,
  AnalysisPromptInput,
  ParsedAnalysis,
  ParsedAnalysisFinding,
  ParsedCandidate,
  ReflectionPromptInput,
} from "./evals/analyze.js";
export {
  EVOLUTION_REFLECT_MARKER,
  DEFAULT_EVOLUTION_BUDGET,
  DEFAULT_EVOLUTION_OBJECTIVE,
  buildEvolutionSystemPrompt,
  buildEvolutionUserPrompt,
  computeCandidateMetrics,
  computeEditableScore,
  computeParetoFrontier,
  editableTaskIds,
  pickBestCandidate,
  resolveEvolutionBudget,
  resolveEvolutionObjective,
} from "./evals/evolution.js";
export type { EvolutionPromptInput, ResolvedEvolutionChild } from "./evals/evolution.js";
// Re-export protocol types so consumers only need @reprise-lab/runtime for the service surface.
export type * from "@reprise-lab/protocol";
export type { AgentService, RuntimeOptions, Subscription, SendResult, SessionExport } from "./types.js";
