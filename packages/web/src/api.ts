import type {
  AccessKeyCreateInput,
  AccessKeyList,
  ApiServerKeyUpdate,
  ApiServerKeyUpdateResult,
  ApiServerSettings,
  AttachmentInfo,
  AttachmentUpload,
  CreateEvalDiagnosisInput,
  CreateEvalProposalInput,
  CreateEvalRunInput,
  CreateEvalSuiteFromDiagnosisInput,
  CreateEvalSuiteFromSessionInput,
  ConfirmEvalTaskExpectationsInput,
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
  Release,
  ReleaseDetailView,
  ReleaseDiff,
  ReleaseList,
  ReleasePostCheck,
  ResourceRevision,
  ResourceRevisionView,
  RollbackInput,
  RollbackPreview,
  VersionFeedbackStats,
  VersionUsageReport,
  CreateEvolutionRunInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreateSessionInput,
  CreateSkillInput,
  EvalAdvice,
  CreateEvalCycleInput,
  CreateEvalCycleProposalInput,
  CreateEvalCycleSuiteInput,
  EvalCycle,
  EvalCycleAutomationView,
  EvalCycleReport,
  EvalAutomationControlInput,
  EvalAutomationControlResult,
  EvalAutomationStartInput,
  EvalFeedbackExport,
  EvalFeedbackInput,
  EvalFeedbackSessionView,
  EvalFeedbackView,
  ImportEvalCycleSessionInput,
  StartEvalCycleEvolutionInput,
  UpdateEvalCycleInput,
  EvalCandidateKind,
  EvalCheck,
  EvalDiagnosis,
  EvalJob,
  EvalProposal,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  EvolutionRun,
  ExportFormat,
  GenerateEvalCandidateInput,
  McpFixtureSet,
  McpProbeInput,
  McpProbeResult,
  McpServerConfigInput,
  McpStatus,
  MemoryAdminDetail,
  MemoryAdminList,
  MemoryEditInput,
  MemoryEffectiveItem,
  MemoryEffectiveView,
  MemoryGovernInput,
  MemoryImpactInput,
  MemoryImpactPreview,
  MemoryInheritInput,
  MemoryListQuery,
  MemoryPauseInput,
  MemoryRemoveInput,
  MemoryRenewInput,
  MemoryReplaceInput,
  MemoryResumeInput,
  CalibrationResult,
  CalibrateExperienceInput,
  CreateExperienceFromReleaseInput,
  CreateExperienceInput,
  CreateExperienceResponse,
  ExperienceDecisionAction,
  ExperienceDecisionInput,
  ExperienceDetailView,
  ExperienceFeedbackInput,
  ExperienceList,
  ExperienceListQuery,
  ExperiencePolicyView,
  ExperiencePreferenceInput,
  ExperiencePreviewResult,
  ExperienceUseView,
  ExperienceVersionView,
  ExperimentCancelInput,
  ExperimentView,
  GlobalStopView,
  PreviewExperienceInput,
  PurgeExperienceInput,
  PurgePreview,
  PurgeResult,
  PutExperiencePolicyInput,
  ReviseExperienceInput,
  StartExperimentInput,
  StopAllExperiencesInput,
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
  RuntimeConfig,
  Scenario,
  ScenarioInput,
  ScenarioPromptInput,
  ScenarioPromptUpdateInput,
  ScenarioResources,
  ScenarioSkillInput,
  ScenarioSkillUpdateInput,
  SessionCommand,
  SessionInfo,
  SessionSnapshot,
  SessionSummary,
  SkillDetail,
  SkillInfo,
  SlashCommandInfo,
  UpdateEvalAdviceStatusInput,
  UpdateEvalProposalInput,
  UpdateSettingsInput,
  UploadSkillsInput,
  UploadSkillsResult,
} from "@reprise-lab/protocol";

const TOKEN_KEY = "reprise-lab.token";

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // storage unavailable — ignore
  }
}

export interface ApiErrorDetails {
  reasonCode?: string | null;
  nextAction?: string | null;
  currentRevision?: number | null;
  retryable?: boolean | null;
}

/** Structured error payload from the server (M8): `{code, message, reasonCode?, nextAction?, currentRevision?, retryable?}`. */
export class ApiError extends Error {
  public readonly reasonCode: string | null;
  public readonly nextAction: string | null;
  public readonly currentRevision: number | null;
  public readonly retryable: boolean | null;
  /** True for transport-level failures (offline / timeout) where the server never answered. */
  public readonly transport: boolean;

  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    details: ApiErrorDetails = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.reasonCode = details.reasonCode ?? null;
    this.nextAction = details.nextAction ?? null;
    this.currentRevision = details.currentRevision ?? null;
    this.retryable = details.retryable ?? null;
    this.transport = code === "NETWORK" || code === "TIMEOUT" || code === "ABORTED";
  }
}

export interface ApiErrorInfo {
  code: string;
  message: string;
  reasonCode: string | null;
  nextAction: string | null;
  currentRevision: number | null;
  retryable: boolean | null;
  status: number;
}

/** Normalise any thrown value into the fields components switch on. */
export function apiErrorInfo(err: unknown): ApiErrorInfo {
  if (err instanceof ApiError) {
    return {
      code: err.code,
      message: err.message,
      reasonCode: err.reasonCode,
      nextAction: err.nextAction,
      currentRevision: err.currentRevision,
      retryable: err.retryable,
      status: err.status,
    };
  }
  if (err instanceof Error) {
    const name = err.name;
    if (name === "AbortError") {
      return { code: "ABORTED", message: "请求已取消", reasonCode: null, nextAction: null, currentRevision: null, retryable: null, status: 0 };
    }
    if (name === "TimeoutError") {
      return { code: "TIMEOUT", message: "请求超时，请稍后重试", reasonCode: null, nextAction: null, currentRevision: null, retryable: true, status: 0 };
    }
    return { code: "UNKNOWN", message: err.message, reasonCode: null, nextAction: null, currentRevision: null, retryable: null, status: 0 };
  }
  return { code: "UNKNOWN", message: String(err), reasonCode: null, nextAction: null, currentRevision: null, retryable: null, status: 0 };
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function throwApiError(res: Response): Promise<never> {
  let code = "INTERNAL";
  let message = `HTTP ${res.status}`;
  const details: ApiErrorDetails = {};
  try {
    const data = (await res.json()) as Record<string, unknown>;
    if (typeof data.code === "string") code = data.code;
    if (typeof data.message === "string") message = data.message;
    details.reasonCode = optionalString(data.reasonCode);
    details.nextAction = optionalString(data.nextAction);
    details.currentRevision = typeof data.currentRevision === "number" ? data.currentRevision : null;
    details.retryable = typeof data.retryable === "boolean" ? data.retryable : null;
  } catch {
    // keep defaults
  }
  throw new ApiError(code, message, res.status, details);
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined) headers.set("Content-Type", "application/json");
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch (err) {
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
      throw new ApiError(err.name === "TimeoutError" ? "TIMEOUT" : "ABORTED", err.name === "TimeoutError" ? "请求超时，请稍后重试" : "请求已取消", 0);
    }
    throw new ApiError("NETWORK", err instanceof Error ? err.message : "网络错误", 0);
  }
  if (!res.ok) await throwApiError(res);
  return (await res.json()) as T;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function withQuery(path: string, params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
}

export interface TextDownload {
  content: string;
  filename: string | null;
  contentType: string;
}

async function apiFetchText(path: string): Promise<TextDownload> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(path, { headers });
  } catch (err) {
    throw new ApiError("NETWORK", err instanceof Error ? err.message : "网络错误", 0);
  }
  if (!res.ok) await throwApiError(res);
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  return {
    content: await res.text(),
    filename: match?.[1] ?? null,
    contentType: res.headers.get("content-type") ?? "text/plain; charset=utf-8",
  };
}

export const api = {
  getConfig: () => apiFetch<RuntimeConfig>("/api/config"),
  getSettings: () => apiFetch<RuntimeConfig>("/api/settings"),
  updateSettings: (input: UpdateSettingsInput) =>
    apiFetch<RuntimeConfig>("/api/settings", { method: "PUT", body: JSON.stringify(input) }),
  listCommands: () => apiFetch<SlashCommandInfo[]>("/api/commands"),
  uploadAttachment: (input: AttachmentUpload) =>
    apiFetch<AttachmentInfo>("/api/attachments", { method: "POST", body: JSON.stringify(input) }),
  getAttachmentBlob: async (id: string): Promise<Blob> => {
    const headers = new Headers();
    const token = getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(`/api/attachments/${encodeURIComponent(id)}`, { headers });
    } catch (err) {
      throw new ApiError("NETWORK", err instanceof Error ? err.message : "网络错误", 0);
    }
    if (!res.ok) await throwApiError(res);
    return await res.blob();
  },
  listSessions: () => apiFetch<SessionSummary[]>("/api/sessions"),
  createSession: (input: CreateSessionInput = {}) =>
    apiFetch<SessionInfo>("/api/sessions", { method: "POST", body: JSON.stringify(input) }),
  getSession: (id: string) => apiFetch<SessionSnapshot>(`/api/sessions/${encodeURIComponent(id)}`),
  renameSession: (id: string, title: string) =>
    apiFetch<SessionInfo>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  archiveSession: (id: string) =>
    apiFetch<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listArchivedSessions: () => apiFetch<SessionSummary[]>("/api/sessions/archived"),
  restoreArchivedSession: (id: string) =>
    apiFetch<SessionInfo>(`/api/sessions/archived/${encodeURIComponent(id)}/restore`, { method: "POST" }),
  deleteArchivedSession: (id: string) =>
    apiFetch<{ ok: true }>(`/api/sessions/archived/${encodeURIComponent(id)}`, { method: "DELETE" }),
  forkSession: (id: string, entryId: string) =>
    apiFetch<SessionInfo>(`/api/sessions/${encodeURIComponent(id)}/fork`, {
      method: "POST",
      body: JSON.stringify({ entryId }),
    }),
  exportSession: (id: string, format: ExportFormat) =>
    apiFetchText(`/api/sessions/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`),
  getSkills: () => apiFetch<SkillInfo[]>("/api/skills"),
  getSkill: (name: string, scenarioId?: string) =>
    apiFetch<SkillDetail>(
      `/api/skills/${encodeURIComponent(name)}${scenarioId ? `?scenarioId=${encodeURIComponent(scenarioId)}` : ""}`,
    ),
  updateSkillEnabled: (name: string, enabled: boolean) =>
    apiFetch<SkillInfo>(`/api/skills/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  createSkill: (input: CreateSkillInput) =>
    apiFetch<SkillDetail>("/api/skills", { method: "POST", body: JSON.stringify(input) }),
  updateSkillContent: (name: string, content: string) =>
    apiFetch<SkillDetail>(`/api/skills/${encodeURIComponent(name)}/content`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  deleteSkill: (name: string) =>
    apiFetch<{ ok: true }>(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  uploadSkills: (input: UploadSkillsInput) =>
    apiFetch<UploadSkillsResult>("/api/skills/upload", { method: "POST", body: JSON.stringify(input) }),
  getMcpStatus: () => apiFetch<McpStatus>("/api/mcp/status"),
  setMcpEnabled: (name: string, enabled: boolean) =>
    apiFetch<McpStatus>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  createMcpServer: (input: CreateMcpServerInput) =>
    apiFetch<McpStatus>("/api/mcp/servers", { method: "POST", body: JSON.stringify(input) }),
  updateMcpServer: (name: string, input: McpServerConfigInput) =>
    apiFetch<McpStatus>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteMcpServer: (name: string) =>
    apiFetch<McpStatus>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: "DELETE" }),
  reconnectMcp: (name: string) =>
    apiFetch<McpStatus>(`/api/mcp/servers/${encodeURIComponent(name)}/reconnect`, { method: "POST" }),
  reloadMcp: () => apiFetch<McpStatus>("/api/mcp/reload", { method: "POST" }),
  probeMcp: (input: McpProbeInput) =>
    apiFetch<McpProbeResult>("/api/mcp/probe", { method: "POST", body: JSON.stringify(input) }),
  listScenarios: () => apiFetch<Scenario[]>("/api/scenarios"),
  getScenario: (id: string) => apiFetch<Scenario>(`/api/scenarios/${encodeURIComponent(id)}`),
  getScenarioResources: (id: string) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/resources`),
  createScenarioSkill: (id: string, input: ScenarioSkillInput) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/skills`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateScenarioSkill: (id: string, name: string, input: ScenarioSkillUpdateInput) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteScenarioSkill: (id: string, name: string) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  createScenarioPrompt: (id: string, input: ScenarioPromptInput) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/prompts`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateScenarioPrompt: (id: string, name: string, input: ScenarioPromptUpdateInput) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/prompts/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteScenarioPrompt: (id: string, name: string) =>
    apiFetch<ScenarioResources>(`/api/scenarios/${encodeURIComponent(id)}/prompts/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  createScenario: (input: ScenarioInput) =>
    apiFetch<Scenario>("/api/scenarios", { method: "POST", body: JSON.stringify(input) }),
  updateScenario: (id: string, input: ScenarioInput) =>
    apiFetch<Scenario>(`/api/scenarios/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteScenario: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/scenarios/${encodeURIComponent(id)}`, { method: "DELETE" }),
  stopAllAutomation: (input: { scenarioId?: string; requestId?: string } = {}) =>
    apiFetch<{ total: number; stopped: unknown[]; failed: Array<{ attemptId: string; error: string }> }>(
      "/api/evals/automation/stop-all",
      { method: "POST", body: JSON.stringify(input) },
    ),
  getModelCatalog: () => apiFetch<ModelCatalog>("/api/models"),
  probeModels: (input: ModelProbeInput) =>
    apiFetch<ModelProbeResult>("/api/models/probe", { method: "POST", body: JSON.stringify(input) }),
  getModelDefaults: (input: ModelDefaultsInput) =>
    apiFetch<ModelDefaults>("/api/models/defaults", { method: "POST", body: JSON.stringify(input) }),
  getModel: (provider: string, id: string) =>
    apiFetch<ModelDetail>(`/api/models/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`),
  createModel: (input: ModelInput) =>
    apiFetch<ModelDetail>("/api/models", { method: "POST", body: JSON.stringify(input) }),
  updateModel: (provider: string, id: string, input: ModelUpdateInput) =>
    apiFetch<ModelDetail>(`/api/models/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteModel: (provider: string, id: string) =>
    apiFetch<{ ok: boolean }>(`/api/models/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`, { method: "DELETE" }),
  updateModelProvider: (providerId: string, input: ModelProviderInput) =>
    apiFetch<ModelProviderInfo>(`/api/model-providers/${encodeURIComponent(providerId)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteModelProvider: (providerId: string) =>
    apiFetch<{ ok: boolean }>(`/api/model-providers/${encodeURIComponent(providerId)}`, { method: "DELETE" }),
  getApiServerSettings: () => apiFetch<ApiServerSettings>("/api/api-server"),
  updateApiServerKey: (input: ApiServerKeyUpdate) =>
    apiFetch<ApiServerKeyUpdateResult>("/api/api-server", { method: "PUT", body: JSON.stringify(input) }),
  listAccessKeys: () => apiFetch<AccessKeyList>("/api/access-keys"),
  createAccessKey: (input: AccessKeyCreateInput) =>
    apiFetch<AccessKeyList>("/api/access-keys", { method: "POST", body: JSON.stringify(input) }),
  deleteAccessKey: (key: string) =>
    apiFetch<AccessKeyList>(`/api/access-keys/${encodeURIComponent(key)}`, { method: "DELETE" }),
  // -------------------------------------------------------------------------
  // M8 ordinary memory (admin)
  // -------------------------------------------------------------------------
  listMemories: (query: MemoryListQuery, opts?: RequestOptions) =>
    apiFetch<MemoryAdminList>(
      withQuery("/api/memory", {
        scope: query.scope,
        scenarioId: query.scope === "workspace" ? undefined : query.scenarioId,
        q: query.q,
        tag: query.tag,
        kind: query.kind,
        state: query.state,
        factKey: query.factKey,
        cursor: query.cursor,
        limit: query.limit,
      }),
      { signal: opts?.signal },
    ),
  getEffectiveMemory: (scenarioId: string | null, opts?: RequestOptions) =>
    apiFetch<MemoryEffectiveView>(
      withQuery("/api/memory/effective", { scenarioId: scenarioId ?? undefined }),
      { signal: opts?.signal },
    ),
  getMemory: (id: string, opts?: RequestOptions) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}`, { signal: opts?.signal }),
  createMemory: (input: CreateMemoryInput) =>
    apiFetch<MemoryAdminDetail>("/api/memory", { method: "POST", body: JSON.stringify(input) }),
  /** Read-only impact preview. `id === null` (create) posts to `/api/memory/impact`. */
  previewMemoryImpact: (id: string | null, input: MemoryImpactInput, opts?: RequestOptions) =>
    apiFetch<MemoryImpactPreview>(id === null ? "/api/memory/impact" : `/api/memory/${enc(id)}/impact`, {
      method: "POST",
      body: JSON.stringify(input),
      signal: opts?.signal,
    }),
  editMemory: (id: string, input: MemoryEditInput) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}/edit`, { method: "POST", body: JSON.stringify(input) }),
  governMemory: (id: string, input: MemoryGovernInput) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}/govern`, { method: "POST", body: JSON.stringify(input) }),
  pauseMemory: (id: string, input: MemoryPauseInput) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}/pause`, { method: "POST", body: JSON.stringify(input) }),
  resumeMemory: (id: string, input: MemoryResumeInput) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}/resume`, { method: "POST", body: JSON.stringify(input) }),
  replaceMemory: (id: string, input: MemoryReplaceInput) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}/replace`, { method: "POST", body: JSON.stringify(input) }),
  renewMemory: (id: string, input: MemoryRenewInput) =>
    apiFetch<MemoryAdminDetail>(`/api/memory/${enc(id)}/renew`, { method: "POST", body: JSON.stringify(input) }),
  inheritMemory: (id: string, input: MemoryInheritInput) =>
    apiFetch<{ removedId: string; visibleAfter: MemoryEffectiveItem | null }>(`/api/memory/${enc(id)}/inherit`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  removeMemory: (id: string, input: MemoryRemoveInput) =>
    apiFetch<{ ok: true }>(`/api/memory/${enc(id)}/remove`, { method: "POST", body: JSON.stringify(input) }),

  // -------------------------------------------------------------------------
  // M8 experiences (admin)
  // -------------------------------------------------------------------------
  listExperiences: (query: ExperienceListQuery, opts?: RequestOptions) =>
    apiFetch<ExperienceList>(
      withQuery("/api/experiences", {
        scenarioId: query.scenarioId,
        state: query.state,
        methodKey: query.methodKey,
        cursor: query.cursor,
        limit: query.limit,
      }),
      { signal: opts?.signal },
    ),
  getExperience: (id: string, opts?: RequestOptions) =>
    apiFetch<ExperienceDetailView>(`/api/experiences/${enc(id)}`, { signal: opts?.signal }),
  getExperienceVersion: (id: string, versionId: string) =>
    apiFetch<ExperienceVersionView>(`/api/experiences/${enc(id)}/versions/${enc(versionId)}`),
  createExperience: (input: CreateExperienceInput) =>
    apiFetch<CreateExperienceResponse>("/api/experiences", { method: "POST", body: JSON.stringify(input) }),
  createExperienceFromRelease: (input: CreateExperienceFromReleaseInput) =>
    apiFetch<CreateExperienceResponse>("/api/experiences/from-release", { method: "POST", body: JSON.stringify(input) }),
  reviseExperience: (id: string, input: ReviseExperienceInput) =>
    apiFetch<CreateExperienceResponse>(`/api/experiences/${enc(id)}/versions`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  calibrateExperience: (id: string, input: CalibrateExperienceInput) =>
    apiFetch<CalibrationResult>(`/api/experiences/${enc(id)}/calibrate`, { method: "POST", body: JSON.stringify(input) }),
  previewExperience: (id: string, input: PreviewExperienceInput, opts?: RequestOptions) =>
    apiFetch<ExperiencePreviewResult>(`/api/experiences/${enc(id)}/preview`, {
      method: "POST",
      body: JSON.stringify(input),
      signal: opts?.signal,
    }),
  startExperiment: (id: string, input: StartExperimentInput) =>
    apiFetch<ExperimentView>(`/api/experiences/${enc(id)}/experiments`, { method: "POST", body: JSON.stringify(input) }),
  getExperiment: (experimentId: string, opts?: RequestOptions) =>
    apiFetch<ExperimentView>(`/api/experience-experiments/${enc(experimentId)}`, { signal: opts?.signal }),
  cancelExperiment: (experimentId: string, input: ExperimentCancelInput) =>
    apiFetch<ExperimentView>(`/api/experience-experiments/${enc(experimentId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  decideExperience: (id: string, action: ExperienceDecisionAction, input: ExperienceDecisionInput) =>
    apiFetch<ExperienceDetailView>(`/api/experiences/${enc(id)}/${action}`, { method: "POST", body: JSON.stringify(input) }),
  previewExperiencePurge: (id: string) =>
    apiFetch<PurgePreview>(`/api/experiences/${enc(id)}/purge-preview`, { method: "POST" }),
  purgeExperience: (id: string, input: PurgeExperienceInput) =>
    apiFetch<PurgeResult>(`/api/experiences/${enc(id)}/purge`, { method: "POST", body: JSON.stringify(input) }),

  // M8 experience policy
  getExperiencePolicy: (scenarioId: string, opts?: RequestOptions) =>
    apiFetch<ExperiencePolicyView>(`/api/experience-policies/${enc(scenarioId)}`, { signal: opts?.signal }),
  putExperiencePolicy: (scenarioId: string, input: PutExperiencePolicyInput) =>
    apiFetch<ExperiencePolicyView>(`/api/experience-policies/${enc(scenarioId)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  stopAllExperiences: (input: StopAllExperiencesInput) =>
    apiFetch<{ stop: GlobalStopView; persisted: boolean }>("/api/experience-policies/stop-all", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // M8 per-session experience use (available to ordinary session participants)
  getExperienceUse: (sessionId: string, runId: string, opts?: RequestOptions) =>
    apiFetch<ExperienceUseView>(`/api/sessions/${enc(sessionId)}/runs/${enc(runId)}/experience-use`, {
      signal: opts?.signal,
    }),
  putExperiencePreference: (sessionId: string, input: ExperiencePreferenceInput) =>
    apiFetch<{ preference: "skip_next" | null; revision: number }>(`/api/sessions/${enc(sessionId)}/experience-preference`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  putExperienceFeedback: (sessionId: string, runId: string, input: ExperienceFeedbackInput) =>
    apiFetch<{ useRef: string; vote: ExperienceFeedbackInput["vote"] | null }>(
      `/api/sessions/${enc(sessionId)}/runs/${enc(runId)}/experience-feedback`,
      { method: "PUT", body: JSON.stringify(input) },
    ),
  listEvalSuites: () => apiFetch<EvalSuite[]>("/api/evals/suites"),
  createEvalSuite: (input: EvalSuiteInput) =>
    apiFetch<EvalSuite>("/api/evals/suites", { method: "POST", body: JSON.stringify(input) }),
  createEvalSuiteFromSession: (input: CreateEvalSuiteFromSessionInput) =>
    apiFetch<EvalSuite>("/api/evals/suites/from-session", { method: "POST", body: JSON.stringify(input) }),
  updateEvalSuite: (id: string, input: EvalSuiteInput) =>
    apiFetch<EvalSuite>(`/api/evals/suites/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteEvalSuite: (id: string) =>
    apiFetch<{ ok: true }>(`/api/evals/suites/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // Platform-internal routes (evals v2; interaction-only, consumed by /evals, not part of the public API contract)
  confirmEvalTaskExpectations: (suiteId: string, taskId: string, input: ConfirmEvalTaskExpectationsInput = {}) =>
    apiFetch<EvalSuite>(`/api/evals/suites/${encodeURIComponent(suiteId)}/tasks/${encodeURIComponent(taskId)}/expectations`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  confirmRecordedMcpReplay: (suiteId: string, taskId: string, includeCallIds?: string[]) =>
    apiFetch<McpFixtureSet>(`/api/evals/suites/${encodeURIComponent(suiteId)}/tasks/${encodeURIComponent(taskId)}/replay-selection`, {
      method: "POST",
      body: JSON.stringify(includeCallIds ? { includeCallIds } : {}),
    }),
  listEvalAdvice: (scenarioId?: string) =>
    apiFetch<EvalAdvice[]>(`/api/evals/advice${scenarioId ? `?scenarioId=${encodeURIComponent(scenarioId)}` : ""}`),
  updateEvalAdviceStatus: (id: string, input: UpdateEvalAdviceStatusInput) =>
    apiFetch<EvalAdvice>(`/api/evals/advice/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  applyEvalAdvice: (id: string) =>
    apiFetch<EvalAdvice>(`/api/evals/advice/${encodeURIComponent(id)}/apply`, { method: "POST" }),
  analyzeEvalSession: (input: CreateEvalDiagnosisInput) =>
    apiFetch<EvalDiagnosis>("/api/evals/analyses", { method: "POST", body: JSON.stringify(input) }),
  listEvalDiagnoses: () => apiFetch<EvalDiagnosis[]>("/api/evals/analyses"),
  listEvalCycles: () => apiFetch<EvalCycle[]>("/api/evals/cycles"),
  getEvalCycle: (id: string) => apiFetch<EvalCycle>(`/api/evals/cycles/${encodeURIComponent(id)}`),
  createEvalCycle: (input: CreateEvalCycleInput) =>
    apiFetch<EvalCycle>("/api/evals/cycles", { method: "POST", body: JSON.stringify(input) }),
  updateEvalCycle: (id: string, input: UpdateEvalCycleInput) =>
    apiFetch<EvalCycle>(`/api/evals/cycles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteEvalCycle: (id: string) =>
    apiFetch<{ ok: true }>(`/api/evals/cycles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  archiveEvalCycle: (id: string) =>
    apiFetch<EvalCycle>(`/api/evals/cycles/${encodeURIComponent(id)}/archive`, { method: "POST" }),
  abandonEvalCycle: (id: string) =>
    apiFetch<EvalCycle>(`/api/evals/cycles/${encodeURIComponent(id)}/abandon`, { method: "POST" }),
  reopenEvalCycle: (id: string) =>
    apiFetch<EvalCycle>(`/api/evals/cycles/${encodeURIComponent(id)}/reopen`, { method: "POST" }),
  analyzeEvalCycle: (id: string) =>
    apiFetch<{ job: EvalJob }>(`/api/evals/cycles/${encodeURIComponent(id)}/analyze`, { method: "POST" }),
  createEvalCycleSuite: (id: string, input: CreateEvalCycleSuiteInput = {}) =>
    apiFetch<EvalSuite>(`/api/evals/cycles/${encodeURIComponent(id)}/suite`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  importEvalCycleSession: (id: string, input: ImportEvalCycleSessionInput) =>
    apiFetch<EvalSuite>(`/api/evals/cycles/${encodeURIComponent(id)}/import`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createEvalCycleProposal: (id: string, input: CreateEvalCycleProposalInput) =>
    apiFetch<EvalProposal>(`/api/evals/cycles/${encodeURIComponent(id)}/proposals`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  generateEvalCycleCandidate: (id: string, mode: "quick" | "full") =>
    apiFetch<{ job: EvalJob }>(`/api/evals/cycles/${encodeURIComponent(id)}/candidates`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  startEvalCycleEvolution: (id: string, input: StartEvalCycleEvolutionInput) =>
    apiFetch<{ job: EvalJob; evolution: EvolutionRun }>(`/api/evals/cycles/${encodeURIComponent(id)}/evolutions`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getEvalCycleReport: (id: string, baselineRunId?: string) =>
    apiFetch<EvalCycleReport>(
      `/api/evals/cycles/${encodeURIComponent(id)}/report${baselineRunId ? `?baselineRunId=${encodeURIComponent(baselineRunId)}` : ""}`,
    ),
  startEvalCyclePostCheck: (id: string) =>
    apiFetch<{ job: EvalJob; cycle: EvalCycle }>(`/api/evals/cycles/${encodeURIComponent(id)}/post-check`, {
      method: "POST",
    }),
  getEvalCycleAutomation: (id: string) =>
    apiFetch<EvalCycleAutomationView>(`/api/evals/cycles/${encodeURIComponent(id)}/automation`),
  startEvalCycleAutomation: (id: string, input: EvalAutomationStartInput) =>
    apiFetch<EvalAutomationControlResult>(`/api/evals/cycles/${encodeURIComponent(id)}/automation/start`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  pauseEvalCycleAutomation: (id: string, input: EvalAutomationControlInput) =>
    apiFetch<EvalAutomationControlResult>(`/api/evals/cycles/${encodeURIComponent(id)}/automation/pause`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  resumeEvalCycleAutomation: (id: string, input: EvalAutomationControlInput) =>
    apiFetch<EvalAutomationControlResult>(`/api/evals/cycles/${encodeURIComponent(id)}/automation/resume`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  cancelEvalCycleAutomation: (id: string, input: EvalAutomationControlInput) =>
    apiFetch<EvalAutomationControlResult>(`/api/evals/cycles/${encodeURIComponent(id)}/automation/cancel`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  takeoverEvalCycleAutomation: (id: string, input: EvalAutomationControlInput) =>
    apiFetch<EvalAutomationControlResult>(`/api/evals/cycles/${encodeURIComponent(id)}/automation/takeover`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getEvalFeedback: (sessionId: string) =>
    apiFetch<EvalFeedbackSessionView>(`/api/evals/feedback?sessionId=${encodeURIComponent(sessionId)}`),
  putEvalFeedback: (entryId: string, input: EvalFeedbackInput) =>
    apiFetch<EvalFeedbackView>(`/api/evals/feedback/${encodeURIComponent(entryId)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  exportEvalFeedback: () => apiFetch<EvalFeedbackExport>("/api/evals/feedback/export"),
  listEvalIssues: (query: { scenarioId?: string; status?: string; cursor?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.scenarioId) params.set("scenarioId", query.scenarioId);
    if (query.status) params.set("status", query.status);
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<DiscoveryIssueList>(`/api/evals/issues${suffix}`);
  },
  getEvalIssue: (id: string) => apiFetch<DiscoveryIssueView>(`/api/evals/issues/${encodeURIComponent(id)}`),
  acceptEvalIssue: (id: string, input: DiscoveryIssueAcceptInput) =>
    apiFetch<DiscoveryIssueAcceptResult>(`/api/evals/issues/${encodeURIComponent(id)}/accept`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  linkEvalIssue: (id: string, input: DiscoveryIssueLinkInput) =>
    apiFetch<DiscoveryIssueLinkResult>(`/api/evals/issues/${encodeURIComponent(id)}/link`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  dismissEvalIssue: (id: string, input: DiscoveryIssueReviewInput) =>
    apiFetch<DiscoveryIssue>(`/api/evals/issues/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reopenEvalIssue: (id: string, input: DiscoveryIssueReviewInput) =>
    apiFetch<DiscoveryIssue>(`/api/evals/issues/${encodeURIComponent(id)}/reopen`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  mergeEvalIssue: (id: string, input: DiscoveryIssueMergeInput) =>
    apiFetch<{ issue: DiscoveryIssue; absorbed: DiscoveryIssue }>(`/api/evals/issues/${encodeURIComponent(id)}/merge`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  splitEvalIssue: (id: string, input: DiscoveryIssueSplitInput) =>
    apiFetch<{ issue: DiscoveryIssue; created: DiscoveryIssue }>(`/api/evals/issues/${encodeURIComponent(id)}/split`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listEvalVersions: (query: { scenarioId?: string; target?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.scenarioId) params.set("scenarioId", query.scenarioId);
    if (query.target) params.set("target", query.target);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<ResourceRevisionView[]>(`/api/evals/versions${suffix}`);
  },
  listEvalReleases: (query: { scenarioId?: string; target?: string; cursor?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.scenarioId) params.set("scenarioId", query.scenarioId);
    if (query.target) params.set("target", query.target);
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<ReleaseList>(`/api/evals/releases${suffix}`);
  },
  getEvalRelease: (id: string) => apiFetch<ReleaseDetailView>(`/api/evals/releases/${encodeURIComponent(id)}`),
  diffEvalRelease: (id: string, against: string) =>
    apiFetch<ReleaseDiff>(`/api/evals/releases/${encodeURIComponent(id)}/diff?against=${encodeURIComponent(against)}`),
  previewEvalReleaseRollback: (id: string) =>
    apiFetch<RollbackPreview>(`/api/evals/releases/${encodeURIComponent(id)}/rollback-preview`, { method: "POST" }),
  rollbackEvalRelease: (id: string, input: RollbackInput) =>
    apiFetch<{ release: Release; revision: ResourceRevision | null }>(`/api/evals/releases/${encodeURIComponent(id)}/rollback`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  retryEvalReleaseRefresh: (id: string) =>
    apiFetch<Release>(`/api/evals/releases/${encodeURIComponent(id)}/retry-refresh`, { method: "POST" }),
  requestEvalReleasePostCheck: (id: string) =>
    apiFetch<ReleasePostCheck>(`/api/evals/releases/${encodeURIComponent(id)}/post-check`, { method: "POST", body: JSON.stringify({}) }),
  adoptExternalEvalVersion: (input: { requestId: string; target: string; scenarioId?: string; name: string }) =>
    apiFetch<{ release: Release; revision: ResourceRevision | null }>("/api/evals/versions/adopt-external", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getEvalVersionUsage: () => apiFetch<VersionUsageReport>("/api/evals/versions/usage"),
  getEvalVersionStats: (query: { scenarioId?: string; from?: number; to?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.scenarioId) params.set("scenarioId", query.scenarioId);
    if (query.from !== undefined) params.set("from", String(query.from));
    if (query.to !== undefined) params.set("to", String(query.to));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<VersionFeedbackStats>(`/api/evals/versions/stats${suffix}`);
  },
  getEvalDiagnosis: (id: string) => apiFetch<EvalDiagnosis>(`/api/evals/analyses/${encodeURIComponent(id)}`),
  deleteEvalDiagnosis: (id: string) =>
    apiFetch<{ ok: true }>(`/api/evals/analyses/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createEvalSuiteFromDiagnosis: (diagnosisId: string, input: CreateEvalSuiteFromDiagnosisInput) =>
    apiFetch<EvalSuite>(`/api/evals/analyses/${encodeURIComponent(diagnosisId)}/suites`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  generateEvalCandidate: (diagnosisId: string, input: GenerateEvalCandidateInput) =>
    apiFetch<EvalProposal>(`/api/evals/analyses/${encodeURIComponent(diagnosisId)}/candidates`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  startEvalEvolution: (input: CreateEvolutionRunInput) =>
    apiFetch<{ job: EvalJob; evolution: EvolutionRun }>("/api/evals/evolutions", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listEvalEvolutions: () => apiFetch<EvolutionRun[]>("/api/evals/evolutions"),
  getEvalEvolution: (id: string) => apiFetch<EvolutionRun>(`/api/evals/evolutions/${encodeURIComponent(id)}`),
  cancelEvalEvolution: (id: string) =>
    apiFetch<EvolutionRun>(`/api/evals/evolutions/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  resumeEvalEvolution: (id: string) =>
    apiFetch<{ job: EvalJob; evolution: EvolutionRun }>(`/api/evals/evolutions/${encodeURIComponent(id)}/resume`, {
      method: "POST",
    }),
  materializeEvalEvolutionCandidate: (evolutionId: string, candidateId: string) =>
    apiFetch<EvalProposal>(
      `/api/evals/evolutions/${encodeURIComponent(evolutionId)}/candidates/${encodeURIComponent(candidateId)}/proposal`,
      { method: "POST" },
    ),
  listEvalRuns: (cycleId?: string) =>
    apiFetch<EvalRun[]>(`/api/evals/runs${cycleId ? `?cycleId=${encodeURIComponent(cycleId)}` : ""}`),
  runEval: (input: CreateEvalRunInput) =>
    apiFetch<{ job: EvalJob }>("/api/evals/runs", { method: "POST", body: JSON.stringify(input) }),
  getEvalRun: (id: string) => apiFetch<EvalRun>(`/api/evals/runs/${encodeURIComponent(id)}`),
  listEvalJobs: (cycleId?: string) =>
    apiFetch<EvalJob[]>(`/api/evals/jobs${cycleId ? `?cycleId=${encodeURIComponent(cycleId)}` : ""}`),
  getEvalJob: (id: string) => apiFetch<EvalJob>(`/api/evals/jobs/${encodeURIComponent(id)}`),
  cancelEvalJob: (id: string) =>
    apiFetch<EvalJob>(`/api/evals/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  listEvalProposals: () => apiFetch<EvalProposal[]>("/api/evals/proposals"),
  createEvalProposal: (input: CreateEvalProposalInput) =>
    apiFetch<EvalProposal>("/api/evals/proposals", { method: "POST", body: JSON.stringify(input) }),
  updateEvalProposal: (id: string, input: UpdateEvalProposalInput) =>
    apiFetch<EvalProposal>(`/api/evals/proposals/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  evaluateEvalProposal: (id: string, options?: { suiteId?: string; mcpMock?: boolean }) =>
    apiFetch<{ job: EvalJob }>(`/api/evals/proposals/${encodeURIComponent(id)}/evaluate`, {
      method: "POST",
      body: JSON.stringify({
        ...(options?.suiteId ? { suiteId: options.suiteId } : {}),
        ...(options?.mcpMock ? { mcpMock: true } : {}),
      }),
    }),
  approveEvalProposal: (id: string) =>
    apiFetch<EvalProposal>(`/api/evals/proposals/${encodeURIComponent(id)}/approve`, { method: "POST" }),
  rejectEvalProposal: (id: string, reason?: string) =>
    apiFetch<EvalProposal>(`/api/evals/proposals/${encodeURIComponent(id)}/reject`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),
};

export type { EvalCandidateKind, SessionCommand };
