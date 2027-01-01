import type {
  ApiServerKeyUpdate,
  AttachmentInfo,
  AttachmentUpload,
  CreateEvalAdviceInput,
  CreateEvalProposalInput,
  CreateEvalRunInput,
  CreateEvalDiagnosisInput,
  CreateEvalSuiteFromDiagnosisInput,
  CreateEvalSuiteFromSessionInput,
  ConfirmEvalTaskExpectationsInput,
  CreateEvolutionRunInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  MemoryAdminList,
  MemoryAdminDetail,
  MemoryEffectiveView,
  MemoryEffectiveItem,
  MemoryImpactPreview,
  MemoryImpactInput,
  MemoryEditInput,
  MemoryGovernInput,
  MemoryPauseInput,
  MemoryResumeInput,
  MemoryReplaceInput,
  MemoryRenewInput,
  MemoryInheritInput,
  MemoryRemoveInput,
  MemoryListQuery,
  ExperienceList,
  ExperienceListQuery,
  ExperienceDetailView,
  ExperienceVersionView,
  CreateExperienceInput,
  CreateExperienceFromReleaseInput,
  ReviseExperienceInput,
  CreateExperienceResponse,
  CalibrateExperienceInput,
  CalibrationResult,
  PreviewExperienceInput,
  ExperiencePreviewResult,
  StartExperimentInput,
  ExperimentView,
  ExperimentCancelInput,
  ExperienceDecisionAction,
  ExperienceDecisionInput,
  PurgePreview,
  PurgeExperienceInput,
  PurgeResult,
  ExperiencePolicyView,
  PutExperiencePolicyInput,
  StopAllExperiencesInput,
  GlobalStopView,
  ExperienceUseView,
  ExperiencePreferenceInput,
  ExperienceFeedbackInput,
  ExperienceVote,
  CreateSessionInput,
  CreateSkillInput,
  AutomationAttempt,
  EvalAdvice,
  CreateEvalCycleInput,
  CreateEvalCycleProposalInput,
  CreateEvalCycleSuiteInput,
  EvalCycle,
  EvalCycleAutomationView,
  EvalCycleReport,
  EvalFeedbackExport,
  EvalFeedbackInput,
  EvalFeedbackSessionView,
  EvalFeedbackView,
  EvalAutomationControlInput,
  EvalAutomationControlResult,
  EvalAutomationStartInput,
  Release,
  ReleaseDetailView,
  ReleaseDiff,
  ReleaseList,
  ReleaseListQuery,
  ReleasePostCheck,
  ReleasePostCheckTriggerInput,
  ResourceRevision,
  ResourceRevisionView,
  RollbackInput,
  RollbackPreview,
  VersionAdoptInput,
  VersionFeedbackStats,
  VersionUsageReport,
  DiscoveryIssue,
  DiscoveryIssueAcceptInput,
  DiscoveryIssueAcceptResult,
  DiscoveryIssueLinkInput,
  DiscoveryIssueLinkResult,
  DiscoveryIssueList,
  DiscoveryIssueMergeInput,
  DiscoveryIssueReviewInput,
  DiscoveryIssueSplitInput,
  DiscoveryIssueView,
  ImportEvalCycleSessionInput,
  StartEvalCycleEvolutionInput,
  UpdateEvalCycleInput,
  EvalCheck,
  EvalDiagnosis,
  EvalJob,
  EvalProposal,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  ReviewEvaluationPackInput,
  EvaluateProposalInput,
  EvolutionRun,
  GenerateEvalCandidateInput,
  GenerateEvalCycleCandidateInput,
  ExportFormat,
  ForkSessionInput,
  McpFixtureSet,
  McpProbeInput,
  McpProbeResult,
  McpServerConfigInput,
  McpStatus,
  ModelCatalog,
  ModelDefaults,
  ModelDefaultsInput,
  ModelDetail,
  ModelInput,
  ModelProbeInput,
  ModelProbeResult,
  ModelProviderInfo,
  ModelProviderInput,
  ModelUpdateInput,
  RejectProposalInput,
  RuntimeConfig,
  Scenario,
  ScenarioInput,
  ScenarioPromptInput,
  ScenarioPromptUpdateInput,
  ScenarioResources,
  ScenarioSkillInput,
  ScenarioSkillUpdateInput,
  SessionCommand,
  SessionEvent,
  SessionInfo,
  SessionSource,
  SessionSnapshot,
  SessionSummary,
  SkillDetail,
  SkillInfo,
  SlashCommandInfo,
  UpdateEvalAdviceStatusInput,
  UpdateEvalProposalInput,
  UpdateSessionInput,
  UpdateSettingsInput,
  UploadSkillsInput,
  UploadSkillsResult,
} from "@reprise-lab/protocol";

export interface Subscription {
  unsubscribe(): void;
  needSnapshot: boolean;
  replayed: number;
}

export interface SendResult {
  accepted: true;
  [key: string]: unknown;
}

export interface SessionExport {
  filename: string;
  contentType: string;
  content: string;
}

export interface AgentService {
  createSession(input: CreateSessionInput, options?: { source?: SessionSource }): Promise<SessionInfo>;
  listSessions(): Promise<SessionSummary[]>;
  getSession(sessionId: string): Promise<SessionSnapshot>;
  updateSession(sessionId: string, input: UpdateSessionInput): Promise<SessionInfo>;
  archiveSession(sessionId: string): Promise<void>;
  listArchivedSessions(): Promise<SessionSummary[]>;
  restoreArchivedSession(sessionId: string): Promise<SessionInfo>;
  deleteArchivedSession(sessionId: string): Promise<void>;
  forkSession(sessionId: string, input: ForkSessionInput): Promise<SessionInfo>;
  exportSession(sessionId: string, format: ExportFormat): Promise<SessionExport>;
  subscribe(sessionId: string, afterSeq: number, listener: (event: SessionEvent) => void): Promise<Subscription>;
  send(sessionId: string, command: SessionCommand): Promise<SendResult>;
  /** Store an uploaded image (base64 or data URL) and return its content-addressed attachment info. */
  saveAttachment(input: AttachmentUpload): Promise<AttachmentInfo>;
  /** Read a stored image attachment for display / multimodal input. */
  getAttachment(id: string): Promise<{ data: Buffer; mimeType: string; size: number }>;
  getConfig(): Promise<RuntimeConfig>;
  updateSettings(input: UpdateSettingsInput): Promise<RuntimeConfig>;
  listCommands(): Promise<SlashCommandInfo[]>;
  getSkills(): Promise<SkillInfo[]>;
  getSkill(name: string, scenarioId?: string): Promise<SkillDetail>;
  setSkillEnabled(name: string, enabled: boolean): Promise<SkillInfo>;
  createSkill(input: CreateSkillInput): Promise<SkillDetail>;
  updateSkillContent(name: string, content: string): Promise<SkillDetail>;
  deleteSkill(name: string): Promise<void>;
  uploadSkills(input: UploadSkillsInput): Promise<UploadSkillsResult>;
  getMcpStatus(): Promise<McpStatus>;
  setMcpEnabled(name: string, enabled: boolean): Promise<McpStatus>;
  reconnectMcp(name: string): Promise<McpStatus>;
  reloadMcp(): Promise<McpStatus>;
  createMcpServer(input: CreateMcpServerInput): Promise<McpStatus>;
  updateMcpServer(name: string, input: McpServerConfigInput): Promise<McpStatus>;
  deleteMcpServer(name: string): Promise<McpStatus>;
  // API Server 访问密钥（ADR-012；持久化在 config.json 的 apiServerKey）
  getApiServerKey(): Promise<string | null>;
  updateApiServerKey(input: ApiServerKeyUpdate): Promise<{ key: string | null }>;
  // 模型配置（ADR-011）
  getModelCatalog(): Promise<ModelCatalog>;
  getModel(provider: string, id: string): Promise<ModelDetail>;
  createModel(input: ModelInput): Promise<ModelDetail>;
  updateModel(provider: string, id: string, input: ModelUpdateInput): Promise<ModelDetail>;
  deleteModel(provider: string, id: string): Promise<void>;
  upsertModelProvider(providerId: string, input: ModelProviderInput): Promise<ModelProviderInfo>;
  deleteModelProvider(providerId: string): Promise<void>;
  // 模型检测 / 获取模型 / 上下文默认值（ADR-014；只读，不写入 models.json）
  probeModelProvider(input: ModelProbeInput): Promise<ModelProbeResult>;
  // MCP 检测（只读，不写入 mcp.json）：使用表单当前配置连接并列出全部工具
  probeMcpServer(input: McpProbeInput): Promise<McpProbeResult>;
  resolveModelDefaults(input: ModelDefaultsInput): Promise<ModelDefaults>;
  // 场景配置（ADR-010）
  listScenarios(): Promise<Scenario[]>;
  getScenario(id: string): Promise<Scenario>;
  /** Scenario-owned skills (with SKILL.md content) and prompt snippets under $AGENT_HOME/scenarios/<id>/. */
  getScenarioResources(id: string): Promise<ScenarioResources>;
  createScenarioSkill(id: string, input: ScenarioSkillInput): Promise<ScenarioResources>;
  updateScenarioSkill(id: string, name: string, input: ScenarioSkillUpdateInput): Promise<ScenarioResources>;
  deleteScenarioSkill(id: string, name: string): Promise<ScenarioResources>;
  createScenarioPrompt(id: string, input: ScenarioPromptInput): Promise<ScenarioResources>;
  updateScenarioPrompt(id: string, name: string, input: ScenarioPromptUpdateInput): Promise<ScenarioResources>;
  deleteScenarioPrompt(id: string, name: string): Promise<ScenarioResources>;
  createScenario(input: ScenarioInput): Promise<Scenario>;
  updateScenario(id: string, input: ScenarioInput): Promise<Scenario>;
  deleteScenario(id: string): Promise<void>;
  /**
   * Run `fn` with inbound request headers available to MCP forwarding rules for tool calls started
   * inside it. Headers stay in memory for the duration of the request/run only.
   */
  withRequestHeaders<T>(headers: Record<string, string>, fn: () => Promise<T>): Promise<T>;
  // M8.1 ordinary memory admin surface (docs/m8/implementation-notes.md §10)
  listMemories(query: MemoryListQuery): Promise<MemoryAdminList>;
  getMemory(id: string): Promise<MemoryAdminDetail>;
  createMemory(input: CreateMemoryInput): Promise<MemoryAdminDetail>;
  previewMemoryImpact(id: string | null, input: MemoryImpactInput): Promise<MemoryImpactPreview>;
  editMemory(id: string, input: MemoryEditInput): Promise<MemoryAdminDetail>;
  governMemory(id: string, input: MemoryGovernInput): Promise<MemoryAdminDetail>;
  pauseMemory(id: string, input: MemoryPauseInput): Promise<MemoryAdminDetail>;
  resumeMemory(id: string, input: MemoryResumeInput): Promise<MemoryAdminDetail>;
  replaceMemory(id: string, input: MemoryReplaceInput): Promise<MemoryAdminDetail>;
  renewMemory(id: string, input: MemoryRenewInput): Promise<MemoryAdminDetail>;
  inheritMemory(id: string, input: MemoryInheritInput): Promise<{ removedId: string; visibleAfter: MemoryEffectiveItem | null }>;
  removeMemory(id: string, input: MemoryRemoveInput): Promise<{ ok: true }>;
  getEffectiveMemory(scenarioId: string | null): Promise<MemoryEffectiveView>;
  // M8.2–M8.4 experience surface
  listExperiences(query: ExperienceListQuery): Promise<ExperienceList>;
  getExperience(id: string): Promise<ExperienceDetailView>;
  getExperienceVersion(id: string, versionId: string): Promise<ExperienceVersionView>;
  createExperience(input: CreateExperienceInput): Promise<CreateExperienceResponse>;
  createExperienceFromRelease(input: CreateExperienceFromReleaseInput): Promise<CreateExperienceResponse>;
  reviseExperience(id: string, input: ReviseExperienceInput): Promise<CreateExperienceResponse>;
  calibrateExperience(id: string, input: CalibrateExperienceInput): Promise<CalibrationResult>;
  previewExperience(id: string, input: PreviewExperienceInput): Promise<ExperiencePreviewResult>;
  startExperiment(id: string, input: StartExperimentInput): Promise<ExperimentView>;
  getExperiment(experimentId: string): Promise<ExperimentView>;
  cancelExperiment(experimentId: string, input: ExperimentCancelInput): Promise<ExperimentView>;
  decideExperience(id: string, action: ExperienceDecisionAction, input: ExperienceDecisionInput): Promise<ExperienceDetailView>;
  previewExperiencePurge(id: string): Promise<PurgePreview>;
  purgeExperience(id: string, input: PurgeExperienceInput): Promise<PurgeResult>;
  getExperiencePolicy(scenarioId: string): Promise<ExperiencePolicyView>;
  putExperiencePolicy(scenarioId: string, input: PutExperiencePolicyInput): Promise<ExperiencePolicyView>;
  stopAllExperiences(input: StopAllExperiencesInput): Promise<{ stop: GlobalStopView; persisted: boolean }>;
  getExperienceUse(sessionId: string, runId: string): Promise<ExperienceUseView>;
  putExperiencePreference(sessionId: string, input: ExperiencePreferenceInput): Promise<{ preference: "skip_next" | null; revision: number }>;
  putExperienceFeedback(sessionId: string, runId: string, input: ExperienceFeedbackInput): Promise<{ useRef: string; vote: ExperienceVote | null }>;
  // 评测与自进化（M5）
  listEvalSuites(): Promise<EvalSuite[]>;
  getEvalSuite(id: string): Promise<EvalSuite>;
  createEvalSuite(input: EvalSuiteInput): Promise<EvalSuite>;
  /** Build a scenario-bound eval suite from a recorded scenario conversation (with offline MCP replay fixtures). */
  createEvalSuiteFromSession(input: CreateEvalSuiteFromSessionInput): Promise<EvalSuite>;
  updateEvalSuite(id: string, input: EvalSuiteInput): Promise<EvalSuite>;
  reviewEvaluationPack(id: string, input: ReviewEvaluationPackInput): Promise<EvalSuite>;
  deleteEvalSuite(id: string): Promise<void>;
  listEvalRuns(): Promise<EvalRun[]>;
  getEvalRun(id: string): Promise<EvalRun>;
  listEvalProposals(): Promise<EvalProposal[]>;
  getEvalProposal(id: string): Promise<EvalProposal>;
  createEvalProposal(input: CreateEvalProposalInput): Promise<EvalProposal>;
  updateEvalProposal(id: string, input: UpdateEvalProposalInput): Promise<EvalProposal>;
  approveEvalProposal(id: string): Promise<EvalProposal>;
  rejectEvalProposal(id: string, input?: RejectProposalInput): Promise<EvalProposal>;
  // 评测底座 v2（平台端内部服务；不扩展对外 server · API）
  analyzeEvalSession(input: CreateEvalDiagnosisInput): Promise<EvalDiagnosis>;
  listEvalDiagnoses(): Promise<EvalDiagnosis[]>;
  getEvalDiagnosis(id: string): Promise<EvalDiagnosis>;
  deleteEvalDiagnosis(id: string): Promise<void>;
  createEvalSuiteFromDiagnosis(diagnosisId: string, input: CreateEvalSuiteFromDiagnosisInput): Promise<EvalSuite>;
  generateEvalCandidate(diagnosisId: string, input: GenerateEvalCandidateInput): Promise<EvalProposal>;
  listEvalCycles(): Promise<EvalCycle[]>;
  getEvalCycle(id: string): Promise<EvalCycle>;
  createEvalCycle(input: CreateEvalCycleInput): Promise<EvalCycle>;
  updateEvalCycle(id: string, input: UpdateEvalCycleInput): Promise<EvalCycle>;
  archiveEvalCycle(id: string): Promise<EvalCycle>;
  abandonEvalCycle(id: string): Promise<EvalCycle>;
  reopenEvalCycle(id: string): Promise<EvalCycle>;
  deleteEvalCycle(id: string): Promise<void>;
  analyzeEvalCycleAsync(id: string): Promise<EvalJob>;
  createEvalCycleSuite(cycleId: string, input?: CreateEvalCycleSuiteInput): Promise<EvalSuite>;
  importEvalCycleSession(cycleId: string, input: ImportEvalCycleSessionInput): Promise<EvalSuite>;
  createEvalCycleProposal(cycleId: string, input: CreateEvalCycleProposalInput): Promise<EvalProposal>;
  generateEvalCycleCandidateAsync(cycleId: string, input?: GenerateEvalCycleCandidateInput): Promise<EvalJob>;
  startEvalCycleEvolution(cycleId: string, input: StartEvalCycleEvolutionInput): Promise<{ job: EvalJob; evolution: EvolutionRun }>;
  getEvalCycleReport(id: string, options?: { baselineRunId?: string }): Promise<EvalCycleReport>;
  startEvalCyclePostCheck(id: string): Promise<{ job: EvalJob; cycle: EvalCycle }>;
  // Automation control surface (A04; internal platform API)
  getEvalCycleAutomation(cycleId: string): Promise<EvalCycleAutomationView>;
  startEvalCycleAutomation(cycleId: string, input: EvalAutomationStartInput): Promise<EvalAutomationControlResult>;
  pauseEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult>;
  resumeEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult>;
  cancelEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult>;
  takeoverEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult>;
  /** D03 emergency stop: cancel all active automation attempts (optionally limited to one scenario). */
  stopAllAutomation(input?: { scenarioId?: string; requestId?: string }): Promise<{
    total: number;
    stopped: AutomationAttempt[];
    failed: Array<{ attemptId: string; error: string }>;
    stoppedPostChecks?: string[];
  }>;
  // D01 feedback / evidence lifecycle
  getEvalFeedback(sessionId: string): Promise<EvalFeedbackSessionView>;
  putEvalFeedback(entryId: string, input: EvalFeedbackInput): Promise<EvalFeedbackView>;
  exportEvalFeedback(): Promise<EvalFeedbackExport>;
  // D04 issue inbox / review actions (internal platform API)
  listEvalIssues(query?: {
    scenarioId?: string;
    status?: DiscoveryIssue["status"];
    cursor?: string;
    limit?: number;
  }): Promise<DiscoveryIssueList>;
  getEvalIssue(id: string): Promise<DiscoveryIssueView>;
  acceptEvalIssue(id: string, input: DiscoveryIssueAcceptInput): Promise<DiscoveryIssueAcceptResult>;
  linkEvalIssue(id: string, input: DiscoveryIssueLinkInput): Promise<DiscoveryIssueLinkResult>;
  dismissEvalIssue(id: string, input: DiscoveryIssueReviewInput): Promise<DiscoveryIssue>;
  reopenEvalIssue(id: string, input: DiscoveryIssueReviewInput): Promise<DiscoveryIssue>;
  mergeEvalIssue(id: string, input: DiscoveryIssueMergeInput): Promise<{ issue: DiscoveryIssue; absorbed: DiscoveryIssue }>;
  splitEvalIssue(id: string, input: DiscoveryIssueSplitInput): Promise<{ issue: DiscoveryIssue; created: DiscoveryIssue }>;
  // M7.4 V01/V02 resource versions and releases
  listEvalVersions(query?: { scenarioId?: string; target?: Release["resourceKey"]["target"] }): Promise<ResourceRevisionView[]>;
  listEvalReleases(query?: ReleaseListQuery): Promise<ReleaseList>;
  getEvalRelease(id: string): Promise<ReleaseDetailView>;
  diffEvalRelease(id: string, against: string): Promise<ReleaseDiff>;
  previewEvalReleaseRollback(id: string): Promise<RollbackPreview>;
  rollbackEvalRelease(id: string, input: RollbackInput): Promise<{ release: Release; revision: ResourceRevision | null }>;
  retryEvalReleaseRefresh(id: string): Promise<Release>;
  adoptExternalEvalVersion(input: VersionAdoptInput): Promise<{ release: Release; revision: ResourceRevision | null }>;
  getEvalVersionUsage(): Promise<VersionUsageReport>;
  requestEvalReleasePostCheck(releaseId: string, input?: ReleasePostCheckTriggerInput): Promise<ReleasePostCheck>;
  waitEvalReleasePostCheck(releaseId: string, postCheckId?: string): Promise<ReleasePostCheck>;
  getEvalVersionStats(query?: { scenarioId?: string; from?: number; to?: number }): Promise<VersionFeedbackStats>;
  startEvalEvolution(input: CreateEvolutionRunInput): Promise<{ job: EvalJob; evolution: EvolutionRun }>;
  listEvalEvolutions(): Promise<EvolutionRun[]>;
  getEvalEvolution(id: string): Promise<EvolutionRun>;
  cancelEvalEvolution(id: string): Promise<EvolutionRun>;
  resumeEvalEvolution(id: string): Promise<{ job: EvalJob; evolution: EvolutionRun }>;
  materializeEvalEvolutionCandidate(evolutionId: string, candidateId: string): Promise<EvalProposal>;
  confirmEvalTaskExpectations(suiteId: string, taskId: string, input?: ConfirmEvalTaskExpectationsInput): Promise<EvalSuite>;
  confirmRecordedMcpReplay(suiteId: string, taskId: string, includeCallIds?: string[]): Promise<McpFixtureSet>;
  listMcpFixtureSets(): Promise<McpFixtureSet[]>;
  getMcpFixtureSet(id: string): Promise<McpFixtureSet>;
  captureBaselineMockFixtures(baselineRunId: string): Promise<McpFixtureSet[]>;
  listEvalAdvice(scenarioId?: string): Promise<EvalAdvice[]>;
  getEvalAdvice(id: string): Promise<EvalAdvice>;
  createEvalAdvice(input: CreateEvalAdviceInput): Promise<EvalAdvice>;
  updateEvalAdviceStatus(id: string, input: UpdateEvalAdviceStatusInput): Promise<EvalAdvice>;
  applyEvalAdvice(id: string): Promise<EvalAdvice>;
  listEvalJobs(): Promise<EvalJob[]>;
  getEvalJob(id: string): Promise<EvalJob>;
  cancelEvalJob(id: string): Promise<EvalJob>;
  runEvalAsync(input: CreateEvalRunInput): Promise<EvalJob>;
  evaluateEvalProposalAsync(id: string, input?: EvaluateProposalInput): Promise<EvalJob>;
  waitEvalJob(id: string): Promise<EvalJob>;
  pruneEvalRuns(maxRuns?: number): Promise<string[]>;
  pruneEvalRetention(now?: number): {
    feedbackRemoved: number;
    feedbackRedacted: number;
    requestsRemoved: number;
    signalsRemoved: number;
    issuesRemoved: number;
    linksRemoved: number;
    errors: number;
  };
  dispose(): Promise<void>;
}

export interface PermissionPolicyOptions {
  allow?: string[];
  deny?: string[];
}

export interface RuntimeOptions {
  workspace: string;
  agentHome: string;
  defaultModel?: string | null;
  permissionTimeoutMs?: number;
  permissions?: PermissionPolicyOptions;
  deltaFlushMs?: number;
  ringSize?: number;
  /** Max eval run records kept under $AGENT_HOME/evals/runs (default 200; oldest runs + artifacts pruned). */
  evalMaxRuns?: number;
  /** M8 isolated namespace: synthetic experiment receipts may be approved here only (never in production). */
  m8Isolation?: boolean;
  /** Directory holding M8 C03 experiment datasets (default `<workspace>/benchmarks/m8/experiments`). */
  m8DatasetsDir?: string;
}
