import crypto from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ApiServerKeyUpdate,
  AttachmentInfo,
  AttachmentUpload,
  CreateEvalAdviceInput,
  CreateEvalDiagnosisInput,
  CreateEvalProposalInput,
  CreateEvalRunInput,
  CreateEvalSuiteFromDiagnosisInput,
  CreateEvalSuiteFromSessionInput,
  ConfirmEvalTaskExpectationsInput,
  CreateEvolutionRunInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreateSessionInput,
  CreateSkillInput,
  CreateEvalCycleInput,
  CreateEvalCycleProposalInput,
  CreateEvalCycleSuiteInput,
  EvalAdvice,
  EvalCheck,
  EvalCycle,
  EvalCycleReport,
  EvalFeedbackExport,
  EvalFeedbackInput,
  EvalFeedbackRecord,
  EvalFeedbackSessionView,
  EvalFeedbackView,
  EvalDiagnosis,
  EvalJob,
  EvalPrecheckResult,
  EvalProposal,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  EvaluateProposalInput,
  EvolutionRun,
  ExportFormat,
  GenerateEvalCandidateInput,
  GenerateEvalCycleCandidateInput,
  ForkSessionInput,
  ImageAttachmentRef,
  ImportEvalCycleSessionInput,
  McpFixtureSet,
  McpProbeInput,
  McpProbeResult,
  McpServerConfigInput,
  McpStatus,
  MemoryQuery,
  MemoryRecord,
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
  PermissionRequest,
  QueuedMessage,
  RejectProposalInput,
  RunStatus,
  RuntimeConfig,
  Scenario,
  ScenarioInput,
  ScenarioPolicy,
  ScenarioPromptInput,
  ScenarioPromptUpdateInput,
  ScenarioResources,
  ScenarioSkillInput,
  ScenarioSkillUpdateInput,
  SessionCommand,
  SessionEvent,
  SessionEntryView,
  SessionInfo,
  SessionSource,
  SessionSnapshot,
  SessionSummary,
  SkillDetail,
  StartEvalCycleEvolutionInput,
  SkillInfo,
  SlashCommandInfo,
  UpdateEvalAdviceStatusInput,
  UpdateEvalCycleInput,
  UpdateEvalProposalInput,
  UpdateMemoryInput,
  UpdateSessionInput,
  UpdateSettingsInput,
  UploadSkillsInput,
  UploadSkillsResult,
} from "@reprise-lab/protocol";
import { ModelProviderIdSchema } from "@reprise-lab/protocol";
import type {
  AutomationAttempt,
  AutomationStep,
  EvalAutomationAttemptSummary,
  EvalAutomationBudgetView,
  EvalAutomationControlInput,
  EvalAutomationControlResult,
  EvalAutomationSourceSummary,
  EvalAutomationStartInput,
  EvalCycleAutomationView,
} from "@reprise-lab/protocol";
import {
  EvalFeedbackInputSchema,
  ScenarioPromptInputSchema,
  ScenarioPromptUpdateInputSchema,
  ScenarioSkillInputSchema,
  ScenarioSkillUpdateInputSchema,
} from "@reprise-lab/protocol";
import { RuntimeError } from "./errors.js";
import { AttachmentStore } from "./attachments/store.js";
import { DiscoveryRun, classifyToolFailure } from "./evals/discovery.js";
import { EvalCenter, type EvalJobEnqueueOptions } from "./evals/center.js";
import { AutomationBudgetLedger } from "./evals/budget.js";
import { AutomationCoordinator, type AutomationCoordinatorActions } from "./evals/automation-coordinator.js";
import { AutomationStore, automationPayloadDigest, isTerminalAutomationState } from "./evals/automation-store.js";
import { extractEvalTasksFromSession } from "./evals/from-session.js";
import {
  FeedbackStore,
  buildFeedbackExport,
  feedbackIdFor,
  feedbackPayloadDigest,
  feedbackView,
  summarizeFeedbackViews,
} from "./evals/feedback.js";
import { EvalStore } from "./evals/store.js";
import { EventHub } from "./events/event-hub.js";
import {
  createSdkKernel,
  KernelInputError,
  type Kernel,
  type KernelGateDecision,
  type KernelGateRequest,
  type KernelHooks,
  type KernelImageInput,
  type KernelMemoryWriteInput,
  type KernelScenarioConfig,
  type KernelSession,
} from "./kernel/sdk.js";
import { extractRememberContent } from "./memory/reflect.js";
import { MemoryStore } from "./memory/store.js";
import { normalizeIncomingHeaders, runWithRequestHeaders } from "./mcp/forward.js";
import { classifyApiKey, maskHeaders, MASKED_SECRET } from "./models/format.js";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, probeModels, resolveConfigValue } from "./models/probe.js";
import { ModelConfigStore, type JsonObject } from "./models/store.js";
import { ScenarioStore } from "./scenarios/store.js";
import { scenarioPolicyToBudgetPolicy } from "./scenarios/policy.js";
import { buildSkillMarkdown, parseSkillMarkdown } from "./skills/manage.js";
import { DEFAULT_PERMISSION_POLICY, evaluatePolicy, PermissionBroker, type PermissionPolicyConfig } from "./permissions/broker.js";
import { SidecarWriter } from "./sidecar/writer.js";
import { renderSessionMarkdown } from "./sessions/export.js";
import { readSessionEntriesFile, titleFromEntries } from "./sessions/entries.js";
import type { AgentService, RuntimeOptions, SendResult, SessionExport, Subscription } from "./types.js";

interface QueuedInput {
  id: string;
  text: string;
  /** Attachment refs echoed back to clients in user.message events. */
  images: ImageAttachmentRef[];
  /** Resolved image payloads passed to the kernel when the input is delivered. */
  kernelImages: KernelImageInput[];
  mode: "steer" | "followUp";
  ts: number;
  /** Monotonic order in which steer inputs were handed to the SDK steering queue. */
  steerSeq?: number;
  /** True while kernel.steer() is still in flight (excluded from delivery matching). */
  inflight?: boolean;
}

interface LiveSession {
  discoveryRun?: DiscoveryRun;
  kernel: KernelSession;
  /** Trusted request origin recorded at session creation (unknown never feeds policy collection). */
  source: SessionSource | "unknown";
  running: boolean;
  compacting: boolean;
  /** User texts that belong to the current/next run, used for session-end reflection. */
  userTexts: string[];
  /** Resolved scenario id bound to this session (null = default). */
  scenarioId: string | null;
  /** Set when the bound scenario changed while the session was busy; the session is rebuilt once idle. */
  scenarioStale?: boolean;
  /** Pending user inputs accepted while the session is running (steer + followUp). */
  queue: QueuedInput[];
  /** Monotonic counter assigning steer delivery order. */
  steerSeq: number;
}

interface RuntimeSettings {
  defaultModel: string | null;
  permissions: PermissionPolicyConfig;
  disabledSkills: string[];
  /** API Server access key persisted to config.json (ADR-012); null = auth disabled unless AGENT_TOKEN is set. */
  apiServerKey: string | null;
}

const SIDECAR_DIR = "sidecar";

const SLASH_COMMANDS: readonly SlashCommandInfo[] = [
  { name: "compact", description: "压缩上下文（可附带自定义指令）", argumentHint: "[指令]" },
  { name: "rename", description: "重命名当前会话", argumentHint: "<新标题>" },
  { name: "model", description: "切换当前会话使用的模型", argumentHint: "<provider/modelId>" },
];

async function readConfigFile(file: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function policyFromRaw(raw: unknown): PermissionPolicyConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const allow = Array.isArray(obj.allow) ? obj.allow.filter((x): x is string => typeof x === "string") : undefined;
  const deny = Array.isArray(obj.deny) ? obj.deny.filter((x): x is string => typeof x === "string") : undefined;
  if (allow === undefined && deny === undefined) return null;
  return {
    allow: allow ?? [...DEFAULT_PERMISSION_POLICY.allow],
    deny: deny ?? [...DEFAULT_PERMISSION_POLICY.deny],
  };
}

function clonePolicy(policy: PermissionPolicyConfig): PermissionPolicyConfig {
  return { allow: [...policy.allow], deny: [...policy.deny] };
}

export class Runtime implements AgentService {
  private readonly loading = new Map<string, Promise<LiveSession>>();
  private settings: RuntimeSettings;
  private rawConfig: Record<string, unknown>;
  private modelOpQueue: Promise<unknown> = Promise.resolve();
  private readonly automationLocks = new Map<string, Promise<void>>();
  private readonly feedbackLocks = new Map<string, Promise<void>>();

  private constructor(
    private readonly kernel: Kernel,
    private readonly hub: EventHub,
    private readonly broker: PermissionBroker,
    private readonly sidecar: SidecarWriter,
    private readonly memory: MemoryStore,
    private readonly evals: EvalCenter,
    private readonly scenarios: ScenarioStore,
    private readonly modelStore: ModelConfigStore,
    private readonly attachments: AttachmentStore,
    private readonly live: Map<string, LiveSession>,
    private readonly configPath: string,
    rawConfig: Record<string, unknown>,
    settings: RuntimeSettings,
    private readonly automationLedger: AutomationBudgetLedger,
    private readonly automationStore: AutomationStore,
    private readonly automationCoordinator: AutomationCoordinator,
    private readonly feedbackStore: FeedbackStore,
  ) {
    this.rawConfig = rawConfig;
    this.settings = settings;
  }

  static async create(options: RuntimeOptions): Promise<Runtime> {
    const agentHome = path.resolve(options.agentHome);
    const configPath = path.join(agentHome, "config.json");
    const rawConfig = await readConfigFile(configPath);
    const fileDefaultModel = typeof rawConfig.defaultModel === "string" ? rawConfig.defaultModel : null;
    const requestedDefault = options.defaultModel ?? fileDefaultModel;
    const disabledSkills = Array.isArray(rawConfig.disabledSkills)
      ? rawConfig.disabledSkills.filter((x): x is string => typeof x === "string")
      : [];
    const rawApiServerKey = typeof rawConfig.apiServerKey === "string" ? rawConfig.apiServerKey.trim() : "";

    const kernel = await createSdkKernel({
      workspace: options.workspace,
      agentHome: options.agentHome,
      defaultModel: requestedDefault,
      disabledSkills,
    });
    const sidecar = new SidecarWriter(path.join(kernel.agentHome, SIDECAR_DIR));
    await sidecar.init();
    const memory = new MemoryStore({ agentHome: kernel.agentHome, workspaceId: kernel.workspaceId });
    memory.init();
    const evalStore = new EvalStore({
      agentHome: kernel.agentHome,
      workspace: kernel.workspace,
      ...(options.evalMaxRuns !== undefined ? { maxRuns: options.evalMaxRuns } : {}),
    });
    evalStore.init();
    const scenarios = new ScenarioStore({ agentHome: kernel.agentHome });
    scenarios.init();
    const modelStore = new ModelConfigStore({
      agentDir: kernel.agentDir,
      validate: (content) => kernel.validateModelsJson(content),
    });
    let runtime!: Runtime;
    let automationCoordinatorRef: AutomationCoordinator | null = null;
    const evals = new EvalCenter({
      kernel,
      store: evalStore,
      scenarios,
      reloadLiveSessions: () => runtime.reloadLiveSessions(),
      refreshScenarioSessions: (scenarioId) => runtime.refreshScenarioSessions(scenarioId),
      resolveModel: (scenario) => scenario?.model ?? runtime.settings.defaultModel ?? kernel.defaultModel,
      onDiscoveryAutoCycleCreated: (cycle, info) => {
        const coordinator = automationCoordinatorRef;
        if (!coordinator) return;
        void coordinator.startAsync({
          cycleId: cycle.id,
          requestId: `policy-auto-${cycle.id}`,
          expectedRevision: 0,
          mode: info.mode,
          replayMode: "recorded",
          actor: { role: "policy", id: "scenario_policy" },
          authorized: true,
          replayAuthorized: true,
          nextRoundAuthorized: false,
        }).catch(() => undefined);
      },
    });
    const hub = new EventHub({
      ringSize: options.ringSize,
      deltaFlushMs: options.deltaFlushMs,
      onEvent: (event) => runtime?.recordSidecar(event),
    });

    const optionPolicy: PermissionPolicyConfig | null = options.permissions
      ? {
          allow: options.permissions.allow ?? [...DEFAULT_PERMISSION_POLICY.allow],
          deny: options.permissions.deny ?? [...DEFAULT_PERMISSION_POLICY.deny],
        }
      : null;
    const initialPolicy =
      optionPolicy ??
      policyFromRaw(rawConfig.permissions) ?? {
        allow: [...DEFAULT_PERMISSION_POLICY.allow],
        deny: [...DEFAULT_PERMISSION_POLICY.deny],
      };
    const settings: RuntimeSettings = {
      defaultModel: kernel.defaultModel,
      permissions: initialPolicy,
      disabledSkills,
      apiServerKey: rawApiServerKey || null,
    };

    const broker = new PermissionBroker({
      hub,
      policy: initialPolicy,
      timeoutMs: options.permissionTimeoutMs,
    });
    const attachments = new AttachmentStore(path.join(kernel.agentHome, "attachments"));
    const automationStore = new AutomationStore({ agentHome: kernel.agentHome });
    const automationLedger = new AutomationBudgetLedger({ agentHome: kernel.agentHome });
    const safeRead = <T,>(fn: () => T): T | null => {
      try {
        return fn();
      } catch {
        return null;
      }
    };
    const automationActions: AutomationCoordinatorActions = {
      getCycle: (cycleId) => {
        const raw = evalStore.getCycle(cycleId);
        if (!raw) return null;
        return safeRead(() => evals.getCycle(cycleId));
      },
      getScenario: (scenarioId) => scenarios.get(scenarioId) ?? null,
      getDiagnosis: (id) => safeRead(() => evals.getDiagnosis(id)),
      getSuite: (id) => safeRead(() => evals.getSuite(id)),
      getRun: (id) => evalStore.getRun(id),
      getProposal: (id) => safeRead(() => evals.getProposal(id)),
      getJob: (id) => evals.findJob(id),
      precheckSuite: (suiteId) => evals.precheckSuite(suiteId),
      approvalFacts: (proposalId) => evals.automationApproval(proposalId),
      environment: (scenarioId, suiteId) => evals.automationEnvironment(scenarioId, suiteId),
      isJobInFlight: (jobId) => evals.isJobInFlight(jobId),
      waitForJobExit: (jobId) => evals.waitForJobExit(jobId),
      cancelJob: (jobId) => evals.cancelJob(jobId),
      enqueueAnalyze: (cycleId, request) => runtime.analyzeEvalCycleAsync(cycleId, {
        jobId: request.jobId,
        automation: request.automation,
      }),
      createSuite: (cycleId) => evals.createCycleSuiteFromDiagnosis(cycleId, {}),
      enqueueBaseline: (_cycleId, suiteId, request) => evals.runEvalAsync(
        { suiteId, ...(request.mcpMock ? { mcpMock: true } : {}) },
        { baseline: "update", jobId: request.jobId, automation: request.automation },
      ),
      enqueueQuick: (cycleId, request) => evals.generateEvalCycleCandidateAsync(
        cycleId,
        { mode: "quick" },
        { jobId: request.jobId, automation: request.automation },
      ),
      enqueueFull: (_cycleId, proposalId, request) => evals.evaluateProposalAsync(
        proposalId,
        {},
        { jobId: request.jobId, automation: request.automation },
      ),
    };
    const automationCoordinator = new AutomationCoordinator({
      store: automationStore,
      ledger: automationLedger,
      actions: automationActions,
      now: () => Date.now(),
    });
    automationCoordinatorRef = automationCoordinator;
    const feedbackStore = new FeedbackStore({ agentHome: kernel.agentHome });
    runtime = new Runtime(
      kernel, hub, broker, sidecar, memory, evals, scenarios, modelStore, attachments,
      new Map(), configPath, rawConfig, settings, automationLedger, automationStore, automationCoordinator, feedbackStore,
    );
    // D03: assist/improve policies own the automation budget ledger policy; sync idempotently.
    for (const scenario of scenarios.list()) {
      if (scenario.policy.mode === "assist" || scenario.policy.mode === "improve") {
        try {
          const derived = scenarioPolicyToBudgetPolicy(scenario);
          const current = automationLedger.getPolicy(scenario.id);
          if (!current || JSON.stringify(current) !== JSON.stringify(derived)) {
            automationLedger.savePolicy(derived);
          }
        } catch {
          // Corrupt ledger policy fails closed later at coordinator start; never crash startup.
        }
      }
    }
    // Startup order: EvalCenter constructed first (old jobs/cycles cleaned above), then
    // automation receipts/budget/evidence reconciliation; recovery never sends paid calls.
    automationCoordinator.recoverOnStartup();
    return runtime;
  }

  /** Access to the runtime-injected automation coordinator (A04 wires HTTP controls). */
  getAutomationCoordinator(): AutomationCoordinator {
    return this.automationCoordinator;
  }

  private async withAutomationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.automationLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.automationLocks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.automationLocks.get(key) === chained) this.automationLocks.delete(key);
    }
  }

  private latestAutomationAttempt(cycleId: string): AutomationAttempt | null {
    const attempts = this.automationStore.listAttemptsForCycle(cycleId);
    return attempts.find((attempt) => !isTerminalAutomationState(attempt.state)) ??
      attempts[attempts.length - 1] ??
      null;
  }

  private automationControlResult(attempt: AutomationAttempt): EvalAutomationControlResult {
    return {
      attemptId: attempt.id,
      status: attempt.state,
      state: attempt.state,
      step: attempt.step,
      revision: attempt.revision,
      ...(attempt.jobId ? { jobId: attempt.jobId } : {}),
    };
  }

  private automationNextAction(attempt: AutomationAttempt): string {
    if (attempt.nextAction) return attempt.nextAction;
    const stepHint: Record<AutomationStep, string> = {
      analyze: "分析来源会话并绑定诊断",
      prepare_suite: "准备并绑定任务集",
      validate: "校验任务集、校准与回放条件",
      baseline: "运行或复用同回放模式基线",
      quick: "生成一个最小候选并执行单题快验",
      full: "对同一候选执行完整验收",
      decide: "复核报告与审批资格，等待人工审批",
    };
    if (attempt.state === "stopping") return "正在收尾：等待子作业真正退出后解锁";
    if (attempt.state === "paused") return "等待人工处理后显式恢复或取消";
    if (attempt.state === "awaiting_approval") return "等待人工审批；自动流程不写入生效资源";
    if (attempt.state === "running" || attempt.state === "queued") {
      return `下一步：${stepHint[attempt.step]}`;
    }
    if (attempt.state === "failed") return "自动推进失败；查看原因后转人工处理";
    if (attempt.state === "cancelled") return "本次自动推进已取消；人工手动流程可继续";
    return attempt.reasonCode === "assist_complete"
      ? "辅助模式已完成；人工确认后可重新授权继续改进"
      : "本次自动推进已停止；可按手动建议继续";
  }

  async getEvalCycleAutomation(cycleId: string): Promise<EvalCycleAutomationView> {
    const cycle = this.evals.getCycle(cycleId);
    const attempt = this.latestAutomationAttempt(cycleId);
    const preview = this.automationLedger.previewStart({
      scenarioId: cycle.scenarioId,
      reuseBaseline: Boolean(cycle.workingBaselineRunIds?.[attempt?.replayMode ?? "recorded"]),
    });
    const budget: EvalAutomationBudgetView = {
      configured: preview.policyRevision !== undefined,
      allowed: preview.allowed,
      ...(preview.reason ? { reason: preview.reason } : {}),
      ...(preview.message ? { message: preview.message } : {}),
      ...(preview.policyRevision !== undefined ? { policyRevision: preview.policyRevision } : {}),
      ...(preview.perAttempt ? { perAttempt: preview.perAttempt } : {}),
      ...(preview.daily ? { daily: preview.daily } : {}),
      ...(preview.quickLimits ? { quickLimits: preview.quickLimits } : {}),
      dailyUsed: preview.dailyUsed,
      ...(preview.dailyRemaining ? { dailyRemaining: preview.dailyRemaining } : {}),
      activeAttempts: preview.activeAttempts,
      ...(preview.maxConcurrentAttempts !== undefined ? { maxConcurrentAttempts: preview.maxConcurrentAttempts } : {}),
      ...(preview.tokenAccounting ? { tokenAccounting: preview.tokenAccounting } : {}),
      tokenHardCapGuaranteed: preview.tokenHardCapGuaranteed,
      requireHardTokenCap: preview.requireHardTokenCap,
      reuseBaselinePlan: preview.reuseBaselinePlan,
      unestimable: [...preview.unestimable],
    };
    const snapshotSource = attempt?.snapshot?.source ?? cycle.source;
    const source: EvalAutomationSourceSummary = {
      sessionId: snapshotSource.sessionId,
      ...(snapshotSource.sessionTitle ? { sessionTitle: snapshotSource.sessionTitle } : {}),
      ...(snapshotSource.turnRange ? { turnRange: { ...snapshotSource.turnRange } } : {}),
      ...(snapshotSource.timeRange ? { timeRange: { ...snapshotSource.timeRange } } : {}),
    };
    if (!attempt) {
      return {
        cycleId,
        revision: 0,
        attempt: null,
        state: null,
        step: null,
        activeJob: null,
        budget,
        reasonCode: null,
        nextAction: null,
        source,
      };
    }
    const summary: EvalAutomationAttemptSummary = {
      id: attempt.id,
      cycleId: attempt.cycleId,
      scenarioId: attempt.scenarioId,
      requestId: attempt.requestId,
      revision: attempt.revision,
      state: attempt.state,
      step: attempt.step,
      mode: attempt.mode,
      replayMode: attempt.replayMode,
      policyRevision: attempt.policyRevision,
      createdAt: attempt.createdAt,
      updatedAt: attempt.updatedAt,
      initiatedBy: attempt.initiatedBy,
      budget: attempt.budget,
      usage: attempt.usage,
      ...(attempt.reasonCode ? { reasonCode: attempt.reasonCode } : {}),
      ...(attempt.nextAction ? { nextAction: attempt.nextAction } : {}),
      ...(attempt.diagnosisId ? { diagnosisId: attempt.diagnosisId } : {}),
      ...(attempt.suiteId ? { suiteId: attempt.suiteId } : {}),
      ...(attempt.suiteUpdatedAt !== undefined ? { suiteUpdatedAt: attempt.suiteUpdatedAt } : {}),
      ...(attempt.baselineRunId ? { baselineRunId: attempt.baselineRunId } : {}),
      ...(attempt.proposalId ? { proposalId: attempt.proposalId } : {}),
      ...(attempt.fullRunId ? { fullRunId: attempt.fullRunId } : {}),
      ...(attempt.jobId ? { jobId: attempt.jobId } : {}),
      ...(attempt.jobOperationKey ? { jobOperationKey: attempt.jobOperationKey } : {}),
      ...(attempt.replayAuthorized !== undefined ? { replayAuthorized: attempt.replayAuthorized } : {}),
      ...(attempt.nextRoundAuthorized !== undefined ? { nextRoundAuthorized: attempt.nextRoundAuthorized } : {}),
    };
    const job = attempt.jobId ? this.evals.findJob(attempt.jobId) : null;
    const activeJob = job && (job.status === "queued" || job.status === "running") ? job : null;
    return {
      cycleId,
      revision: attempt.revision,
      attempt: summary,
      state: attempt.state,
      step: attempt.step,
      activeJob,
      budget,
      reasonCode: attempt.reasonCode ?? null,
      nextAction: this.automationNextAction(attempt),
      source,
    };
  }

  async startEvalCycleAutomation(
    cycleId: string,
    input: EvalAutomationStartInput,
  ): Promise<EvalAutomationControlResult> {
    return await this.withAutomationLock(`automation:${cycleId}`, async () => {
      this.evals.getCycle(cycleId);
      const actor = { role: "user" as const, id: "platform" };
      const attempt = await this.automationCoordinator.startAsync({
        cycleId,
        requestId: input.requestId,
        expectedRevision: input.expectedRevision,
        mode: input.mode,
        replayMode: input.replayMode,
        actor,
        authorized: true,
        replayAuthorized: input.replayAuthorized ?? true,
        nextRoundAuthorized: input.nextRoundAuthorized ?? false,
        requireHardTokenCap: input.requireHardTokenCap === true,
        budget: input.budget,
      });
      return this.automationControlResult(attempt);
    });
  }

  private async controlEvalCycleAutomation(
    cycleId: string,
    action: "pause" | "resume" | "cancel" | "takeover",
    input: EvalAutomationControlInput,
  ): Promise<EvalAutomationControlResult> {
    return await this.withAutomationLock(`automation:${cycleId}`, async () => {
      this.evals.getCycle(cycleId);
      const attempt = this.latestAutomationAttempt(cycleId);
      if (!attempt) {
        throw new RuntimeError("INVALID_STATE", "该循环尚无自动推进记录，无需执行该控制操作");
      }
      const actor = { role: "user" as const, id: "platform" };
      const scope = { cycleId, resourceKey: `${action}:${attempt.id}` };
      const payloadDigest = automationPayloadDigest({
        action,
        cycleId,
        attemptId: attempt.id,
        expectedRevision: input.expectedRevision,
        ...(action === "resume"
          ? {
              authorized: input.authorized ?? true,
              replayAuthorized: input.replayAuthorized ?? attempt.replayAuthorized ?? true,
              nextRoundAuthorized: input.nextRoundAuthorized ?? attempt.nextRoundAuthorized ?? false,
            }
          : {}),
      });
      const existing = this.automationStore.getRequest(input.requestId);
      if (existing) {
        const check = this.automationStore.checkRequestIdempotency({
          requestId: input.requestId,
          scope,
          payloadDigest,
        });
        if (check.kind === "replay") {
          const current = (check.record.attemptId ? this.automationStore.getAttempt(check.record.attemptId) : null) ?? attempt;
          return this.automationControlResult(current);
        }
      }
      let updated: AutomationAttempt;
      if (action === "pause") {
        updated = await this.automationCoordinator.pause({
          attemptId: attempt.id,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          actor,
        });
      } else if (action === "resume") {
        updated = await this.automationCoordinator.resumeAsync({
          attemptId: attempt.id,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          actor,
          authorized: input.authorized ?? true,
          replayAuthorized: input.replayAuthorized ?? attempt.replayAuthorized ?? true,
          nextRoundAuthorized: input.nextRoundAuthorized ?? attempt.nextRoundAuthorized ?? false,
        });
      } else if (action === "cancel") {
        updated = await this.automationCoordinator.cancelAsync({
          attemptId: attempt.id,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          actor,
        });
      } else {
        updated = await this.automationCoordinator.takeoverAsync({
          attemptId: attempt.id,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          actor,
        });
      }
      const now = Date.now();
      this.automationStore.saveRequest({
        schemaVersion: 1,
        requestId: input.requestId,
        scope,
        payloadDigest,
        status: "accepted",
        attemptId: attempt.id,
        responseRef: { kind: "automation_attempt", id: attempt.id },
        createdAt: now,
        updatedAt: now,
      });
      return this.automationControlResult(updated);
    });
  }

  async pauseEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult> {
    return await this.controlEvalCycleAutomation(cycleId, "pause", input);
  }

  async resumeEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult> {
    return await this.controlEvalCycleAutomation(cycleId, "resume", input);
  }

  async cancelEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult> {
    return await this.controlEvalCycleAutomation(cycleId, "cancel", input);
  }

  async takeoverEvalCycleAutomation(cycleId: string, input: EvalAutomationControlInput): Promise<EvalAutomationControlResult> {
    return await this.controlEvalCycleAutomation(cycleId, "takeover", input);
  }

  private async withFeedbackLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.feedbackLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.feedbackLocks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.feedbackLocks.get(key) === chained) this.feedbackLocks.delete(key);
    }
  }

  private async readFeedbackSource(sessionId: string): Promise<{
    exists: boolean;
    entries: Map<string, SessionEntryView>;
    scenarioId: string | null;
    source: SessionSource | "unknown";
  }> {
    let file: string | null = null;
    try {
      file = (await this.kernel.findSessionFile(sessionId)) ?? (await this.kernel.findArchivedSessionFile(sessionId)) ?? null;
    } catch {
      file = null;
    }
    const live = this.live.get(sessionId);
    if (!file && live?.kernel.file) file = live.kernel.file;
    if (!file) {
      return { exists: Boolean(live), entries: new Map(), scenarioId: null, source: live?.source ?? "unknown" };
    }
    let entries: SessionEntryView[] = [];
    try {
      entries = await this.readEntries(file);
    } catch {
      entries = [];
    }
    let marker: string | null = null;
    try {
      marker = await this.kernel.readSessionScenarioId(file);
    } catch {
      marker = null;
    }
    const scenarioId = marker && this.scenarios.get(marker) ? marker : null;
    let fileSource: SessionSource | "unknown" = "unknown";
    try {
      fileSource = await this.kernel.readSessionSource(file);
    } catch {
      fileSource = "unknown";
    }
    return {
      exists: true,
      entries: new Map(entries.map((entry) => [entry.id, entry])),
      scenarioId,
      source: live?.source ?? fileSource,
    };
  }

  private feedbackSourceAvailable(
    record: Pick<EvalFeedbackRecord, "entryId" | "runId">,
    source: { exists: boolean; entries: Map<string, SessionEntryView> },
  ): boolean {
    if (!source.exists) return false;
    const entry = source.entries.get(record.entryId);
    if (!entry || entry.author !== "assistant" || entry.runId !== record.runId) return false;
    return entry.blocks.some((block) => block.type === "text" && block.text.trim().length > 0);
  }

  async getEvalFeedback(sessionId: string): Promise<EvalFeedbackSessionView> {
    const id = (sessionId ?? "").trim();
    if (!id || id.length > 120) throw new RuntimeError("INVALID_COMMAND", "sessionId 无效");
    const records = this.feedbackStore.listRecords().filter((record) => record.sessionId === id);
    const source = await this.readFeedbackSource(id);
    if (!source.exists && records.length === 0) throw new RuntimeError("NOT_FOUND", `会话不存在：${id}`);
    const items: EvalFeedbackView[] = records
      .map((record) =>
        feedbackView(record, this.feedbackSourceAvailable(record, source) ? "available" : "unavailable"),
      )
      .sort((a, b) => a.entryId.localeCompare(b.entryId));
    return { sessionId: id, items, stats: summarizeFeedbackViews(items) };
  }

  async putEvalFeedback(entryId: string, rawInput: EvalFeedbackInput): Promise<EvalFeedbackView> {
    const entry = (entryId ?? "").trim();
    if (!entry || entry.length > 240) throw new RuntimeError("INVALID_COMMAND", "entryId 无效");
    const parsed = EvalFeedbackInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new RuntimeError(
        "INVALID_COMMAND",
        `反馈输入无效：${parsed.error.issues[0]?.message ?? "invalid"}`,
      );
    }
    const input = parsed.data;
    return await this.withFeedbackLock(`${input.sessionId}\0${entry}`, async () => {
      const source = await this.readFeedbackSource(input.sessionId);
      if (!source.exists) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
      const target = source.entries.get(entry);
      if (!target || target.author !== "assistant") {
        throw new RuntimeError("NOT_FOUND", "回答不存在或不属于该会话");
      }
      if (!target.blocks.some((block) => block.type === "text" && block.text.trim().length > 0)) {
        throw new RuntimeError("NOT_FOUND", "回答不存在或不属于该会话");
      }
      const runId = target.runId;
      if (!runId) throw new RuntimeError("INVALID_STATE", "该回答缺少稳定运行引用，无法记录反馈");

      const digest = feedbackPayloadDigest(input.sessionId, entry, input);
      const priorRequest = this.feedbackStore.getRequest(input.sessionId, entry, input.requestId);
      if (priorRequest) {
        if (priorRequest.payloadDigest !== digest) {
          throw new RuntimeError("INVALID_STATE", "请求冲突：requestId 重放内容不一致");
        }
        return priorRequest.response;
      }

      const existing = this.feedbackStore.getRecord(input.sessionId, entry);
      const currentRevision = existing?.revision ?? 0;
      if (input.expectedRevision !== currentRevision) {
        throw new RuntimeError(
          "INVALID_STATE",
          `修订冲突：反馈期望 revision=${input.expectedRevision}，当前=${currentRevision}`,
        );
      }
      const now = Date.now();
      const rating = input.rating === "clear" ? null : input.rating;
      const reasonCode = input.rating === "unsolved" ? input.reasonCode : undefined;
      const note = input.rating === "clear" ? undefined : input.note?.trim() ? input.note.trim() : undefined;
      const record: EvalFeedbackRecord = {
        schemaVersion: 1,
        feedbackId: existing?.feedbackId ?? feedbackIdFor(input.sessionId, entry),
        scenarioId: source.scenarioId,
        workspaceId: this.kernel.workspaceId,
        sessionId: input.sessionId,
        entryId: entry,
        runId,
        rating,
        ...(reasonCode !== undefined ? { reasonCode } : {}),
        ...(note !== undefined ? { note } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        revision: currentRevision + 1,
      };
      const response = feedbackView(record, "available");
      const requestRecord = {
        schemaVersion: 1 as const,
        requestId: input.requestId,
        scope: { sessionId: input.sessionId, entryId: entry },
        payloadDigest: digest,
        status: "completed" as const,
        response,
        createdAt: now,
        updatedAt: now,
      };
      let recordSaved = false;
      try {
        this.feedbackStore.saveRecord(record);
        recordSaved = true;
        this.feedbackStore.saveRequest(requestRecord);
      } catch {
        if (recordSaved) {
          try {
            if (existing) this.feedbackStore.saveRecord(existing);
            else this.feedbackStore.deleteRecord(input.sessionId, entry);
          } catch {
            // best-effort rollback; original error is reported below
          }
        }
        throw new RuntimeError("INTERNAL", "保存反馈失败，请稍后重试");
      }
      try {
        // Deterministic D02 ingestion; feedback persistence already succeeded and chat is unaffected on failure.
        this.evals.ingestFeedbackDiscovery(record, { sourceAvailable: true, source: source.source });
      } catch {
        try {
          this.evals.recordDiscoveryError("ingest_feedback");
        } catch {
          // best-effort counter
        }
      }
      return response;
    });
  }

  async exportEvalFeedback(): Promise<EvalFeedbackExport> {
    const records = this.feedbackStore.listRecords();
    const sources = new Map<string, { exists: boolean; entries: Map<string, SessionEntryView>; scenarioId: string | null }>();
    for (const record of records) {
      if (!sources.has(record.sessionId)) {
        sources.set(record.sessionId, await this.readFeedbackSource(record.sessionId));
      }
    }
    const views = records.map((record) => {
      const source = sources.get(record.sessionId);
      const available = source ? this.feedbackSourceAvailable(record, source) : false;
      return feedbackView(record, available ? "available" : "unavailable");
    });
    return buildFeedbackExport(views, Date.now());
  }

  private assertNoActiveAutomationForCycle(cycleId: string | null | undefined, action: string): void {
    if (!cycleId) return;
    const open = this.automationStore.listOpenAttemptsForCycle(cycleId);
    if (open.length === 0) return;
    throw new RuntimeError(
      "BUSY",
      `自动推进 ${open[0]!.id} 尚未结束，无法${action}；请先停止并接管`,
    );
  }

  private assertNoActiveAutomationForSuite(suiteId: string, action: string): void {
    const cycle = this.evals.ownerCycleForSuite(suiteId);
    if (cycle) {
      this.assertNoActiveAutomationForCycle(cycle.id, action);
      return;
    }
    const open = this.automationStore.listAttempts().find(
      (attempt) => attempt.suiteId === suiteId && !isTerminalAutomationState(attempt.state),
    );
    if (open) {
      throw new RuntimeError(
        "BUSY",
        `自动推进 ${open.id} 尚未结束，无法${action}；请先停止并接管`,
      );
    }
  }

  private assertNoActiveAutomationForProposal(proposalId: string, action: string): void {
    let proposal: EvalProposal | null = null;
    try {
      proposal = this.evals.getProposal(proposalId);
    } catch {
      proposal = null;
    }
    if (!proposal) return;
    const cycleId = proposal.cycleId ?? this.evals.ownerCycleForSuite(proposal.suiteId)?.id;
    this.assertNoActiveAutomationForCycle(cycleId, action);
  }

  private recordSidecar(event: SessionEvent): void {
    if (!this.sidecar.shouldRecord(event)) return;
    this.sidecar.record(event.sessionId, event);
  }

  private get kernelHooks(): KernelHooks {
    return {
      gate: (sessionId, req) => this.handleGate(sessionId, req),
      emit: (sessionId, draft) => this.handleDraft(sessionId, draft),
      onUserMessage: (sessionId, text) => this.handleKernelUserMessage(sessionId, text),
      memory: {
        write: async (sessionId, input) => this.writeMemoryFromTool(sessionId, input),
        search: async (sessionId, query, limit) =>
          this.memory.search(query, limit ?? 5, { scenarioId: this.scenarioIdForSession(sessionId) }),
        read: async (sessionId, id) => this.memory.getVisible(id, this.scenarioIdForSession(sessionId)),
        recall: async (sessionId, text, limit) =>
          this.memory.recall(text, limit ?? 3, { scenarioId: this.scenarioIdForSession(sessionId) }),
        coreMemories: async (sessionId, limit) =>
          this.memory.coreMemories(limit ?? 2, { scenarioId: this.scenarioIdForSession(sessionId) }),
      },
    };
  }

  /** Memory scope of a live session: its bound scenario id, or null for default (global-only) sessions. */
  private scenarioIdForSession(sessionId: string): string | null {
    const live = this.live.get(sessionId);
    return live ? live.scenarioId : null;
  }

  private resolveMemoryScenario(scenarioId: string | null | undefined): string | null {
    if (scenarioId === undefined || scenarioId === null) return null;
    const id = scenarioId.trim();
    if (!id) return null;
    if (!this.scenarios.get(id)) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    return id;
  }

  private async handleGate(sessionId: string, req: KernelGateRequest): Promise<KernelGateDecision> {
    const allow = await this.broker.authorize(sessionId, req);
    return allow ? { allow: true } : { allow: false, reason: "Permission denied by user" };
  }

  private handleDraft(sessionId: string, draft: Parameters<EventHub["emit"]>[1]): void {
    let reflectionTexts: string[] = [];
    let reflectionScenarioId: string | null = null;
    let staleLive: LiveSession | null = null;
    let nextQueued: QueuedInput | null = null;
    const active = this.live.get(sessionId);
    if (active && draft.type === "run.started") {
      delete active.discoveryRun;
      const scenario = active.scenarioId ? this.scenarios.get(active.scenarioId) : null;
      if (scenario && scenario.policy.mode !== "off") {
        active.discoveryRun = new DiscoveryRun(draft.payload.runId);
      }
    } else if (draft.type === "tool.started") {
      active?.discoveryRun?.recordToolStarted(draft.payload.tool, draft.payload.callId, draft.payload.args);
    } else if (draft.type === "tool.completed" && draft.payload.isError) {
      active?.discoveryRun?.recordFailure(draft.payload.tool, draft.payload.callId, {
        errorClass: classifyToolFailure(draft.payload.content),
      });
    }
    if (draft.type === "run.completed") {
      const live = this.live.get(sessionId);
      if (live) {
        live.running = false;
        const texts = live.userTexts;
        live.userTexts = [];
        const observation = live.discoveryRun;
        delete live.discoveryRun;
        if (
          live.scenarioId &&
          observation?.runId === draft.payload.runId &&
          draft.payload.stopReason !== "aborted"
        ) {
          try {
            // Single pipeline: policy authorization is rechecked at completion; source comes from the session marker.
            const evidences = observation.evidences(texts);
            for (const evidence of evidences) {
              this.evals.recordDiscoveryEvidence(live.scenarioId, sessionId, evidence, {
                entryId: draft.payload.replyEntryId ?? evidence.entryId ?? null,
                source: live.source,
              });
            }
          } catch {
            // Discovery storage failures only bump a sanitized counter and never interrupt the chat.
            try {
              this.evals.recordDiscoveryError("ingest_run");
            } catch {
              // best-effort counter
            }
          }
        }
        // Steering inputs still in the queue were never delivered into the run; drop them and
        // clear the SDK-side queue so nothing leaks into the next run.
        const leftoverSteer = live.queue.some((q) => q.mode === "steer");
        if (leftoverSteer) {
          live.queue = live.queue.filter((q) => q.mode !== "steer");
          this.clearKernelQueue(live);
          this.emitQueue(sessionId, live);
        }
        if (draft.payload.stopReason === "completed") {
          reflectionTexts = texts;
          reflectionScenarioId = live.scenarioId;
          nextQueued = live.queue.find((q) => q.mode === "followUp") ?? null;
          if (!nextQueued && live.scenarioStale) {
            live.scenarioStale = false;
            staleLive = live;
          }
        } else {
          // Aborted / failed runs drop pending queue entries so nothing leaks into the next run.
          if (live.queue.length > 0) {
            live.queue = [];
            this.emitQueue(sessionId, live);
          }
          if (live.scenarioStale) {
            live.scenarioStale = false;
            staleLive = live;
          }
        }
      }
    }
    this.hub.emit(sessionId, draft);
    if (nextQueued) this.startQueuedRun(sessionId, nextQueued.id);
    if (staleLive) {
      const stale = staleLive;
      setTimeout(() => {
        void this.recreateLive(sessionId, stale);
      }, 0);
    }
    if (reflectionTexts.length > 0) this.scheduleReflection(sessionId, reflectionTexts, reflectionScenarioId);
  }

  private newQueueId(): string {
    return `q_${crypto.randomBytes(6).toString("hex")}`;
  }

  private queueView(live: LiveSession): QueuedMessage[] {
    return live.queue.map((q) => ({
      id: q.id,
      text: q.text,
      mode: q.mode,
      ts: q.ts,
      ...(q.images.length > 0 ? { images: q.images } : {}),
    }));
  }

  private emitQueue(sessionId: string, live: LiveSession): void {
    this.hub.emit(sessionId, { type: "queue.updated", payload: { items: this.queueView(live) } });
  }

  private clearKernelQueue(live: LiveSession): void {
    try {
      live.kernel.clearQueue();
    } catch {
      // clearing an idle / disposed kernel queue is a no-op
    }
  }

  /**
   * The SDK emits `message_start` for every user message it puts into the transcript: the initial
   * prompt of a run and each steering input it delivers at a turn boundary. A matching committed
   * steer has now been delivered, so surface it as a user.message and include it in run reflection.
   */
  private handleKernelUserMessage(sessionId: string, text: string): void {
    const live = this.live.get(sessionId);
    if (!live) return;
    const committed = live.queue
      .filter((q) => q.mode === "steer" && !q.inflight)
      .sort((a, b) => (a.steerSeq ?? 0) - (b.steerSeq ?? 0));
    if (committed.length === 0) return;
    // Prefer the text match so concurrent inflight commits resolve to the right entry.
    const item = committed.find((q) => q.text === text) ?? committed[0];
    live.queue = live.queue.filter((q) => q.id !== item.id);
    live.userTexts.push(item.text);
    this.hub.emit(sessionId, {
      type: "user.message",
      payload: { text: item.text, ...(item.images.length > 0 ? { images: item.images } : {}) },
    });
    this.emitQueue(sessionId, live);
  }

  /** Hand a queued input to the SDK steering queue. */
  private async submitSteer(sessionId: string, live: LiveSession, item: QueuedInput): Promise<void> {
    try {
      const disposition = await live.kernel.steer(item.text, item.kernelImages);
      if (disposition === "handled") {
        // An extension consumed the input; no user message will be delivered.
        live.queue = live.queue.filter((q) => q.id !== item.id);
        this.emitQueue(sessionId, live);
        return;
      }
      item.inflight = false;
    } catch (err) {
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
  }

  /** Start the next queued follow-up input as its own run once the previous run completed. */
  private startQueuedRun(sessionId: string, queueId: string): void {
    const live = this.live.get(sessionId);
    if (!live || live.running) return;
    const idx = live.queue.findIndex((q) => q.id === queueId && q.mode === "followUp");
    if (idx < 0) return;
    const [item] = live.queue.splice(idx, 1);
    live.running = true;
    live.userTexts = [item.text];
    this.hub.emit(sessionId, {
      type: "user.message",
      payload: { text: item.text, ...(item.images.length > 0 ? { images: item.images } : {}) },
    });
    this.emitQueue(sessionId, live);
    void this.runPrompt(sessionId, live, item.text, item.kernelImages);
  }

  private scenarioKernelConfig(scenario: Scenario): KernelScenarioConfig {
    return {
      id: scenario.id,
      name: scenario.name,
      systemPrompt: scenario.systemPrompt,
      promptsDir: this.scenarios.promptsDir(scenario.id),
      skills: scenario.skills,
      mcpServers: scenario.mcpServers,
      skillDir: this.scenarios.skillDir(scenario.id),
    };
  }

  private applyScenarioOverlay(sessionId: string, scenario: Scenario | null): void {
    this.broker.setSessionPolicyOverlay(sessionId, scenario?.permissions ?? null);
  }

  /** Drop an idle live session so the next access rebuilds it from disk with current scenario config. */
  private async recreateLive(sessionId: string, live: LiveSession): Promise<void> {
    if (this.live.get(sessionId) !== live) return;
    this.live.delete(sessionId);
    this.broker.setSessionPolicyOverlay(sessionId, null);
    try {
      live.kernel.dispose();
    } catch {
      // ignore dispose failures
    }
  }

  private async refreshScenarioSessions(scenarioId: string): Promise<void> {
    for (const [sessionId, live] of [...this.live]) {
      if (live.scenarioId !== scenarioId) continue;
      if (live.running || live.compacting) {
        live.scenarioStale = true;
        continue;
      }
      await this.recreateLive(sessionId, live);
    }
  }

  private emitMemoryWritten(sessionId: string, record: MemoryRecord): void {
    this.hub.emit(sessionId, {
      type: "memory.written",
      payload: { id: record.id, title: record.title, source: record.source, tags: record.tags },
    });
  }

  private writeMemoryFromTool(sessionId: string, input: KernelMemoryWriteInput): MemoryRecord {
    const content = input.content.trim();
    const scenarioId = this.scenarioIdForSession(sessionId);
    const existing = this.memory.findByContent(content, scenarioId);
    if (existing) return existing;
    const record = this.memory.create({
      content,
      title: input.title,
      tags: input.tags,
      source: "tool",
      sourceSessionId: sessionId,
      scenarioId,
    });
    this.emitMemoryWritten(sessionId, record);
    return record;
  }

  /**
   * Session-end reflection (M4 v1): after a completed run, extract explicit
   * "记住 X" requests from the run's user texts and persist them as memories.
   */
  private scheduleReflection(sessionId: string, texts: string[], scenarioId: string | null): void {
    const items: string[] = [];
    for (const text of texts) {
      const content = extractRememberContent(text);
      if (content && !items.includes(content)) items.push(content);
    }
    if (items.length === 0) return;
    setTimeout(() => {
      for (const content of items) {
        try {
          if (this.memory.findByContent(content, scenarioId)) continue;
          const record = this.memory.create({
            content,
            source: "reflection",
            sourceSessionId: sessionId,
            tags: ["reflection"],
            scenarioId,
          });
          this.emitMemoryWritten(sessionId, record);
        } catch {
          // reflection must never break a session
        }
      }
    }, 0);
  }

  private async fileTimes(file: string | undefined): Promise<{ createdAt: number; updatedAt: number }> {
    if (!file) {
      const now = Date.now();
      return { createdAt: now, updatedAt: now };
    }
    try {
      const s = await stat(file);
      return { createdAt: s.birthtimeMs || s.mtimeMs || Date.now(), updatedAt: s.mtimeMs || Date.now() };
    } catch {
      const now = Date.now();
      return { createdAt: now, updatedAt: now };
    }
  }

  private async ensureLive(sessionId: string): Promise<LiveSession> {
    const existing = this.live.get(sessionId);
    if (existing) return existing;
    const inflight = this.loading.get(sessionId);
    if (inflight) return inflight;
    const promise = (async (): Promise<LiveSession> => {
      const file = await this.kernel.findSessionFile(sessionId);
      if (!file) throw new RuntimeError("SESSION_NOT_FOUND", `会话不存在：${sessionId}`);
      const markerScenarioId = await this.kernel.readSessionScenarioId(file);
      const scenario = markerScenarioId ? this.scenarios.get(markerScenarioId) : null;
      const sessionSource = await this.kernel.readSessionSource(file);
      let ks: KernelSession;
      try {
        ks = await this.kernel.createSession({
          sessionFile: file,
          hooks: this.kernelHooks,
          scenario: scenario ? this.scenarioKernelConfig(scenario) : null,
        });
      } catch (err) {
        throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
      }
      if (ks.id !== sessionId) {
        ks.dispose();
        throw new RuntimeError("KERNEL_ERROR", `会话 id 不一致：${ks.id} != ${sessionId}`);
      }
      const live: LiveSession = {
        kernel: ks,
        source: sessionSource,
        running: false,
        compacting: false,
        userTexts: [],
        scenarioId: scenario?.id ?? null,
        queue: [],
        steerSeq: 0,
      };
      this.applyScenarioOverlay(sessionId, scenario);
      this.live.set(sessionId, live);
      return live;
    })();
    this.loading.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      this.loading.delete(sessionId);
    }
  }

  async createSession(input: CreateSessionInput, options: { source?: SessionSource } = {}): Promise<SessionInfo> {
    if (input.workspaceId && input.workspaceId !== this.kernel.workspaceId) {
      throw new RuntimeError("INVALID_COMMAND", `workspaceId 不匹配（当前实例工作区：${this.kernel.workspaceId}）`);
    }
    let scenario: Scenario | null = null;
    if (input.scenarioId) {
      scenario = this.scenarios.get(input.scenarioId);
      if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${input.scenarioId}`);
    }
    const ref = input.model ?? scenario?.model ?? this.settings.defaultModel ?? undefined;
    if (ref && !this.kernel.hasModel(ref)) {
      throw new RuntimeError("MODEL_NOT_FOUND", `未找到模型：${ref}`);
    }
    let ks: KernelSession;
    try {
      ks = await this.kernel.createSession({
        model: ref ?? null,
        hooks: this.kernelHooks,
        scenario: scenario ? this.scenarioKernelConfig(scenario) : null,
        ...(options.source ? { source: options.source } : {}),
      });
    } catch (err) {
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
    this.live.set(ks.id, {
      kernel: ks,
      source: options.source ?? "unknown",
      running: false,
      compacting: false,
      userTexts: [],
      scenarioId: scenario?.id ?? null,
      queue: [],
      steerSeq: 0,
    });
    this.applyScenarioOverlay(ks.id, scenario);
    const times = await this.fileTimes(ks.file);
    return {
      id: ks.id,
      title: null,
      createdAt: times.createdAt,
      updatedAt: times.updatedAt,
      model: ks.modelLabel,
      scenarioId: scenario?.id ?? null,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const metas = await this.kernel.listSessions();
    const out: SessionSummary[] = [];
    for (const m of metas) {
      const live = this.live.get(m.id);
      let scenarioId: string | null = live ? live.scenarioId : null;
      if (!live) {
        const marker = await this.kernel.readSessionScenarioId(m.file);
        scenarioId = marker && this.scenarios.get(marker) ? marker : null;
      }
      out.push({
        id: m.id,
        title: m.title,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        model: m.model,
        entryCount: m.messageCount,
        scenarioId,
      });
    }
    // Freshly created sessions are not flushed to disk until the first message, so the
    // SDK's directory scan misses them. Surface live in-memory sessions too.
    const seen = new Set(out.map((s) => s.id));
    for (const [id, live] of this.live) {
      if (seen.has(id)) continue;
      const times = await this.fileTimes(live.kernel.file);
      out.push({
        id,
        title: live.kernel.sessionName,
        createdAt: times.createdAt,
        updatedAt: times.updatedAt,
        model: live.kernel.modelLabel,
        entryCount: 0,
        scenarioId: live.scenarioId,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getSession(sessionId: string): Promise<SessionSnapshot> {
    const live = await this.ensureLive(sessionId);
    const file = live.kernel.file;
    const entries = file ? await this.readEntries(file) : [];
    const times = await this.fileTimes(file);
    const pending: PermissionRequest[] = this.broker.listPending(sessionId);
    const runStatus: RunStatus = live.running ? (pending.length > 0 ? "awaiting_permission" : "running") : "idle";
    return {
      info: {
        id: sessionId,
        title: live.kernel.sessionName ?? titleFromEntries(entries),
        createdAt: times.createdAt,
        updatedAt: times.updatedAt,
        model: live.kernel.modelLabel,
        scenarioId: live.scenarioId,
      },
      entries,
      lastSeq: this.hub.lastSeq(sessionId),
      runStatus,
      pendingPermissions: pending,
      queuedMessages: this.queueView(live),
      usage: live.kernel.getUsage(),
    };
  }

  async updateSession(sessionId: string, input: UpdateSessionInput): Promise<SessionInfo> {
    const title = (input.title ?? "").trim();
    if (!title) throw new RuntimeError("INVALID_COMMAND", "标题不能为空");
    const live = await this.ensureLive(sessionId);
    try {
      live.kernel.setTitle(title);
    } catch (err) {
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
    this.hub.emit(sessionId, { type: "session.updated", payload: { title } });
    const snap = await this.getSession(sessionId);
    return snap.info;
  }

  async archiveSession(sessionId: string): Promise<void> {
    const live = await this.ensureLive(sessionId);
    const file = live.kernel.file ?? (await this.kernel.findSessionFile(sessionId));
    this.broker.forgetSession(sessionId);
    this.live.delete(sessionId);
    try {
      live.kernel.dispose();
    } catch {
      // keep archiving
    }
    this.hub.disposeSession(sessionId);
    await this.sidecar.flush().catch(() => {});

    if (file) {
      const archiveDir = path.join(this.kernel.sessionsDir, "archive");
      try {
        await mkdir(archiveDir, { recursive: true });
        await rename(file, path.join(archiveDir, path.basename(file)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new RuntimeError("INTERNAL", `归档会话文件失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const sidecarFile = path.join(this.kernel.agentHome, SIDECAR_DIR, `${sessionId}.jsonl`);
    const sidecarArchiveDir = path.join(this.kernel.agentHome, SIDECAR_DIR, "archive");
    try {
      await mkdir(sidecarArchiveDir, { recursive: true });
      await rename(sidecarFile, path.join(sidecarArchiveDir, `${sessionId}.jsonl`));
    } catch {
      // sidecar is optional
    }
  }

  async listArchivedSessions(): Promise<SessionSummary[]> {
    const metas = await this.kernel.listArchivedSessions();
    const out: SessionSummary[] = [];
    for (const m of metas) {
      const marker = await this.kernel.readSessionScenarioId(m.file);
      out.push({
        id: m.id,
        title: m.title,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        model: m.model,
        entryCount: m.messageCount,
        scenarioId: marker && this.scenarios.get(marker) ? marker : null,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async restoreArchivedSession(sessionId: string): Promise<SessionInfo> {
    if (this.live.has(sessionId)) {
      throw new RuntimeError("INVALID_COMMAND", `会话正在使用中：${sessionId}`);
    }
    const archived = (await this.kernel.listArchivedSessions()).find((m) => m.id === sessionId);
    const archivedFile = archived?.file ?? (await this.kernel.findArchivedSessionFile(sessionId));
    if (!archivedFile) throw new RuntimeError("SESSION_NOT_FOUND", `归档会话不存在：${sessionId}`);
    const activeFile = await this.kernel.findSessionFile(sessionId);
    if (activeFile) throw new RuntimeError("INVALID_COMMAND", `会话列表中已存在同一会话：${sessionId}`);
    const restoredFile = path.join(this.kernel.sessionsDir, path.basename(archivedFile));
    try {
      await mkdir(this.kernel.sessionsDir, { recursive: true });
      await rename(archivedFile, restoredFile);
    } catch (err) {
      throw new RuntimeError("INTERNAL", `恢复会话文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const sidecarArchiveFile = path.join(this.kernel.agentHome, SIDECAR_DIR, "archive", `${sessionId}.jsonl`);
    const sidecarFile = path.join(this.kernel.agentHome, SIDECAR_DIR, `${sessionId}.jsonl`);
    try {
      await mkdir(path.dirname(sidecarFile), { recursive: true });
      await rename(sidecarArchiveFile, sidecarFile);
    } catch {
      // sidecar is optional
    }
    try {
      this.evals.setDiscoverySourceAvailability(sessionId, true);
    } catch {
      try {
        this.evals.recordDiscoveryError("source_restore");
      } catch {
        // best-effort counter
      }
    }
    const times = await this.fileTimes(restoredFile);
    const marker = await this.kernel.readSessionScenarioId(restoredFile);
    const title = archived?.title ?? titleFromEntries(await this.readEntries(restoredFile));
    return {
      id: sessionId,
      title,
      createdAt: times.createdAt,
      updatedAt: times.updatedAt,
      model: archived?.model ?? null,
      scenarioId: marker && this.scenarios.get(marker) ? marker : null,
    };
  }

  async deleteArchivedSession(sessionId: string): Promise<void> {
    if (this.live.has(sessionId)) {
      throw new RuntimeError("INVALID_COMMAND", `会话正在使用中：${sessionId}`);
    }
    const archivedFile = await this.kernel.findArchivedSessionFile(sessionId);
    if (!archivedFile) throw new RuntimeError("SESSION_NOT_FOUND", `归档会话不存在：${sessionId}`);
    await rm(archivedFile, { force: true });
    const sidecarArchiveFile = path.join(this.kernel.agentHome, SIDECAR_DIR, "archive", `${sessionId}.jsonl`);
    await rm(sidecarArchiveFile, { force: true });
    try {
      this.evals.setDiscoverySourceAvailability(sessionId, false);
    } catch {
      try {
        this.evals.recordDiscoveryError("source_invalidate");
      } catch {
        // best-effort counter
      }
    }
  }

  async forkSession(sessionId: string, input: ForkSessionInput): Promise<SessionInfo> {
    const live = await this.ensureLive(sessionId);
    const file = live.kernel.file ?? (await this.kernel.findSessionFile(sessionId));
    if (!file) throw new RuntimeError("SESSION_NOT_FOUND", `会话不存在：${sessionId}`);
    const entryId = (input.entryId ?? "").trim();
    if (!entryId) throw new RuntimeError("INVALID_COMMAND", "entryId 不能为空");
    let forked: { id: string; file: string };
    try {
      forked = await this.kernel.forkFromEntry(file, entryId);
    } catch (err) {
      if (err instanceof KernelInputError) throw new RuntimeError("INVALID_COMMAND", err.message);
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
    const snapshot = await this.getSession(forked.id);
    return snapshot.info;
  }

  async exportSession(sessionId: string, format: ExportFormat): Promise<SessionExport> {
    const live = await this.ensureLive(sessionId);
    const file = live.kernel.file ?? (await this.kernel.findSessionFile(sessionId));
    if (format === "jsonl") {
      let content = "";
      if (file) {
        try {
          content = await readFile(file, "utf8");
        } catch {
          content = "";
        }
      }
      return { filename: `${sessionId}.jsonl`, contentType: "application/x-ndjson; charset=utf-8", content };
    }
    if (format === "md") {
      const snapshot = await this.getSession(sessionId);
      return { filename: `${sessionId}.md`, contentType: "text/markdown; charset=utf-8", content: renderSessionMarkdown(snapshot) };
    }
    throw new RuntimeError("INVALID_COMMAND", `不支持的导出格式：${String(format)}`);
  }

  async subscribe(sessionId: string, afterSeq: number, listener: (event: SessionEvent) => void): Promise<Subscription> {
    await this.ensureLive(sessionId);
    return this.hub.subscribe(sessionId, afterSeq, listener);
  }

  /** Resolve image attachment refs into pi kernel image inputs plus event metadata. */
  private async resolveImages(images: ImageAttachmentRef[] | undefined): Promise<{
    kernelImages: KernelImageInput[];
    metas: ImageAttachmentRef[];
  }> {
    if (!images || images.length === 0) return { kernelImages: [], metas: [] };
    const kernelImages: KernelImageInput[] = [];
    const metas: ImageAttachmentRef[] = [];
    for (const ref of images) {
      let stored: { data: Buffer; mimeType: string };
      try {
        stored = await this.attachments.read(ref.attachmentId);
      } catch {
        throw new RuntimeError("INVALID_COMMAND", `图片附件不存在或已失效：${ref.attachmentId}`);
      }
      kernelImages.push({ data: stored.data.toString("base64"), mimeType: stored.mimeType });
      metas.push({
        attachmentId: ref.attachmentId,
        mimeType: stored.mimeType,
        ...(ref.name ? { name: ref.name } : {}),
      });
    }
    return { kernelImages, metas };
  }

  private requireImageCapable(live: LiveSession, imageCount: number): void {
    if (imageCount === 0) return;
    if (live.kernel.modelLabel && !live.kernel.supportsImages) {
      throw new RuntimeError("INVALID_COMMAND", "当前模型不支持图片输入，请切换到支持图像输入的模型");
    }
  }

  /** Read session entries from disk, ensuring images referenced inside the JSONL exist in the attachment store. */
  private async readEntries(file: string): Promise<SessionEntryView[]> {
    return readSessionEntriesFile(file, async (image) => {
      try {
        await this.attachments.ensureBase64(image.data, image.mimeType);
      } catch {
        // ignore corrupted / oversized historical images
      }
    });
  }

  async saveAttachment(input: AttachmentUpload): Promise<AttachmentInfo> {
    return this.attachments.saveBase64(input.data, input.mimeType, input.name);
  }

  async getAttachment(id: string): Promise<{ data: Buffer; mimeType: string; size: number }> {
    return this.attachments.read(id);
  }

  async send(sessionId: string, command: SessionCommand): Promise<SendResult> {
    const live = await this.ensureLive(sessionId);
    switch (command.type) {
      case "prompt": {
        if (live.running || live.compacting) {
          throw new RuntimeError("BUSY", live.compacting ? "正在压缩上下文，请稍候" : "会话正在运行，请等待完成或先停止");
        }
        const text = command.text;
        const { kernelImages, metas } = await this.resolveImages(command.images);
        if (!text.trim() && kernelImages.length === 0) {
          throw new RuntimeError("INVALID_COMMAND", "消息不能为空");
        }
        this.requireImageCapable(live, kernelImages.length);
        live.running = true;
        live.userTexts = [text];
        this.hub.emit(sessionId, {
          type: "user.message",
          payload: { text, ...(metas.length > 0 ? { images: metas } : {}) },
        });
        void this.runPrompt(sessionId, live, text, kernelImages);
        return { accepted: true };
      }
      case "steer": {
        const { kernelImages, metas } = await this.resolveImages(command.images);
        // Re-check after the await: the run may have finished while images were being resolved.
        if (!live.running) {
          throw new RuntimeError("INVALID_STATE", "会话当前空闲，无法插话或排队");
        }
        const text = command.text;
        if (!text.trim() && kernelImages.length === 0) {
          throw new RuntimeError("INVALID_COMMAND", "消息不能为空");
        }
        this.requireImageCapable(live, kernelImages.length);
        const item: QueuedInput = {
          id: this.newQueueId(),
          text,
          images: metas,
          kernelImages,
          mode: "steer",
          ts: Date.now(),
          steerSeq: ++live.steerSeq,
          inflight: true,
        };
        live.queue.push(item);
        this.emitQueue(sessionId, live);
        try {
          await this.submitSteer(sessionId, live, item);
        } catch (err) {
          live.queue = live.queue.filter((q) => q.id !== item.id);
          this.emitQueue(sessionId, live);
          throw err;
        }
        return { accepted: true };
      }
      case "followUp": {
        const { kernelImages, metas } = await this.resolveImages(command.images);
        if (!live.running) {
          throw new RuntimeError("INVALID_STATE", "会话当前空闲，无法插话或排队");
        }
        const text = command.text;
        if (!text.trim() && kernelImages.length === 0) {
          throw new RuntimeError("INVALID_COMMAND", "消息不能为空");
        }
        this.requireImageCapable(live, kernelImages.length);
        // Follow-ups wait in the runtime queue; they are delivered after the current run settles
        // (or immediately promoted to steer via queue.steer).
        live.queue.push({
          id: this.newQueueId(),
          text,
          images: metas,
          kernelImages,
          mode: "followUp",
          ts: Date.now(),
        });
        this.emitQueue(sessionId, live);
        return { accepted: true };
      }
      case "queue.steer": {
        if (!live.running) {
          throw new RuntimeError("INVALID_STATE", "会话当前空闲，无法引导对话");
        }
        const item = live.queue.find((q) => q.id === command.id);
        if (!item || item.mode === "steer") return { accepted: true };
        this.requireImageCapable(live, item.kernelImages.length);
        item.mode = "steer";
        item.steerSeq = ++live.steerSeq;
        item.inflight = true;
        this.emitQueue(sessionId, live);
        try {
          await this.submitSteer(sessionId, live, item);
        } catch (err) {
          if (live.queue.some((q) => q.id === item.id)) {
            item.mode = "followUp";
            item.inflight = false;
            delete item.steerSeq;
            this.emitQueue(sessionId, live);
          }
          throw err;
        }
        return { accepted: true };
      }
      case "queue.remove": {
        const idx = live.queue.findIndex((q) => q.id === command.id);
        if (idx < 0) return { accepted: true };
        if (live.queue[idx].mode === "steer") {
          throw new RuntimeError("INVALID_STATE", "该消息正在引导当前对话，无法移除");
        }
        live.queue.splice(idx, 1);
        this.emitQueue(sessionId, live);
        return { accepted: true };
      }
      case "abort": {
        if (live.queue.length > 0) {
          live.queue = [];
          this.emitQueue(sessionId, live);
        }
        this.clearKernelQueue(live);
        this.broker.cancelSession(sessionId);
        try {
          await live.kernel.abort();
        } catch {
          // aborting an idle session is a no-op
        }
        return { accepted: true };
      }
      case "permission.respond": {
        const ok = this.broker.respond(sessionId, command.requestId, command.decision);
        if (!ok) throw new RuntimeError("PERMISSION_NOT_FOUND", "权限请求不存在或已处理");
        return { accepted: true };
      }
      case "setModel": {
        if (live.running || live.compacting) {
          throw new RuntimeError("INVALID_STATE", "会话正在运行，暂时无法切换模型");
        }
        const ref = `${command.provider}/${command.modelId}`;
        if (!this.kernel.hasModel(ref)) {
          throw new RuntimeError("MODEL_NOT_FOUND", `未找到模型：${ref}`);
        }
        try {
          await live.kernel.setModel(ref);
        } catch (err) {
          throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
        }
        this.hub.emit(sessionId, { type: "session.updated", payload: { model: ref } });
        return { accepted: true };
      }
      case "setTitle": {
        const title = command.title.trim();
        if (!title) throw new RuntimeError("INVALID_COMMAND", "标题不能为空");
        try {
          live.kernel.setTitle(title);
        } catch (err) {
          throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
        }
        this.hub.emit(sessionId, { type: "session.updated", payload: { title } });
        return { accepted: true };
      }
      case "compact": {
        if (live.running || live.compacting) {
          throw new RuntimeError("INVALID_STATE", "会话正在运行，无法压缩上下文");
        }
        live.compacting = true;
        try {
          const result = await live.kernel.compact(command.instructions?.trim() || undefined);
          return { accepted: true, summary: result.summary };
        } catch (err) {
          throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
        } finally {
          live.compacting = false;
        }
      }
      case "slash": {
        return await this.runSlash(sessionId, command.name, command.args);
      }
      default: {
        throw new RuntimeError("INVALID_COMMAND", "不支持的命令");
      }
    }
  }

  private async runSlash(sessionId: string, name: string, args?: string): Promise<SendResult> {
    const rawName = name.trim();
    const cmd = rawName.toLowerCase();
    const argText = (args ?? "").trim();
    if (cmd.startsWith("skill:")) {
      const skillName = rawName.slice("skill:".length);
      const live = await this.ensureLive(sessionId);
      const scenario = live.scenarioId ? this.scenarios.get(live.scenarioId) : null;
      const extraPaths = scenario ? [this.scenarios.skillDir(scenario.id)] : [];
      const skill = this.kernel.listSkills(extraPaths).find((s) => {
        if (s.name !== skillName || !s.enabled) return false;
        if (scenario?.skills && !scenario.skills.includes(s.name)) return false;
        return true;
      });
      if (!skill) throw new RuntimeError("INVALID_COMMAND", `技能不存在或已禁用：${skillName}`);
      const text = argText ? `/skill:${skillName} ${argText}` : `/skill:${skillName}`;
      return this.send(sessionId, { type: "prompt", text });
    }
    switch (cmd) {
      case "compact":
        return this.send(sessionId, { type: "compact", instructions: argText || undefined });
      case "rename":
        if (!argText) throw new RuntimeError("INVALID_COMMAND", "用法：/rename <新标题>");
        return this.send(sessionId, { type: "setTitle", title: argText.slice(0, 120) });
      case "model": {
        if (!argText) throw new RuntimeError("INVALID_COMMAND", "用法：/model <provider/modelId>");
        const idx = argText.indexOf("/");
        if (idx <= 0 || idx === argText.length - 1) {
          throw new RuntimeError("INVALID_COMMAND", "模型格式应为 provider/modelId");
        }
        return this.send(sessionId, { type: "setModel", provider: argText.slice(0, idx), modelId: argText.slice(idx + 1) });
      }
      default:
        throw new RuntimeError("INVALID_COMMAND", `未知命令：/${name}`);
    }
  }

  private async runPrompt(sessionId: string, live: LiveSession, text: string, images: KernelImageInput[] = []): Promise<void> {
    try {
      // Some providers reject empty text blocks; send a single space alongside image-only turns.
      const promptText = images.length > 0 && !text.trim() ? " " : text;
      await live.kernel.prompt(promptText, images.length > 0 ? images : undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.hub.emit(sessionId, { type: "error", payload: { code: "KERNEL_ERROR", message } });
      if (live.running) {
        this.broker.cancelSession(sessionId);
        // Go through handleDraft so the same run.completed cleanup runs as for SDK-completed runs
        // (drop the queue, reset scenario staleness, reset running state).
        this.handleDraft(sessionId, {
          type: "run.completed",
          payload: { runId: "", stopReason: "error", error: { code: "KERNEL_ERROR", message } },
        });
      }
    }
  }

  async getConfig(): Promise<RuntimeConfig> {
    return {
      workspaceId: this.kernel.workspaceId,
      workspace: this.kernel.workspace,
      agentHome: this.kernel.agentHome,
      models: this.kernel.models,
      defaultModel: this.settings.defaultModel ?? this.kernel.defaultModel,
      permissions: clonePolicy(this.settings.permissions),
      features: { permissions: true, memory: true, replay: false, evals: true },
    };
  }

  async updateSettings(input: UpdateSettingsInput): Promise<RuntimeConfig> {
    let defaultModel = this.settings.defaultModel;
    if (input.defaultModel !== undefined) {
      if (input.defaultModel === null) {
        defaultModel = this.kernel.defaultModel;
      } else {
        if (!this.kernel.hasModel(input.defaultModel)) {
          throw new RuntimeError("MODEL_NOT_FOUND", `未找到模型：${input.defaultModel}`);
        }
        defaultModel = input.defaultModel;
      }
    }
    const permissions = input.permissions ? clonePolicy(input.permissions) : clonePolicy(this.settings.permissions);
    const prev = this.settings;
    this.settings = { ...prev, defaultModel, permissions };
    this.broker.setPolicy(permissions);
    try {
      await this.persistConfig();
    } catch (err) {
      this.settings = prev;
      this.broker.setPolicy(prev.permissions);
      throw err;
    }
    return this.getConfig();
  }

  private async persistConfig(): Promise<void> {
    const next: Record<string, unknown> = {
      ...this.rawConfig,
      defaultModel: this.settings.defaultModel,
      permissions: clonePolicy(this.settings.permissions),
      disabledSkills: [...this.settings.disabledSkills],
    };
    if (this.settings.apiServerKey) next.apiServerKey = this.settings.apiServerKey;
    else delete next.apiServerKey;
    try {
      await writeFile(this.configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    } catch (err) {
      throw new RuntimeError("INTERNAL", `写入配置失败：${err instanceof Error ? err.message : String(err)}`);
    }
    this.rawConfig = next;
  }

  async listCommands(): Promise<SlashCommandInfo[]> {
    const skillCommands: SlashCommandInfo[] = this.kernel
      .listSkills()
      .filter((s) => s.enabled)
      .map((s) => ({
        name: `skill:${s.name}`,
        description: s.description || `技能 ${s.name}`,
        argumentHint: "[任务]",
      }));
    return [...SLASH_COMMANDS.map((c) => ({ ...c })), ...skillCommands];
  }

  async getSkills(): Promise<SkillInfo[]> {
    const managed = this.kernel.listSkills();
    const scenarioSkills: SkillInfo[] = [];
    for (const scenario of this.scenarios.list()) {
      for (const skill of this.kernel.listSkillsInDir(this.scenarios.skillDir(scenario.id))) {
        scenarioSkills.push({
          ...skill,
          source: "scenario",
          scenarioId: scenario.id,
          scenarioName: scenario.name,
        });
      }
    }
    scenarioSkills.sort((a, b) => {
      const byScenario = (a.scenarioName ?? a.scenarioId ?? "").localeCompare(b.scenarioName ?? b.scenarioId ?? "");
      return byScenario !== 0 ? byScenario : a.name.localeCompare(b.name);
    });
    return [...managed, ...scenarioSkills];
  }

  async getSkill(name: string, scenarioId?: string): Promise<SkillDetail> {
    if (scenarioId) {
      const scenario = this.scenarios.get(scenarioId);
      if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${scenarioId}`);
      const info = this.kernel.listSkillsInDir(this.scenarios.skillDir(scenario.id)).find((s) => s.name === name);
      if (!info) throw new RuntimeError("NOT_FOUND", `场景技能不存在：${name}`);
      let content = "";
      try {
        content = await readFile(info.filePath, "utf8");
      } catch {
        content = "";
      }
      return {
        ...info,
        source: "scenario",
        scenarioId: scenario.id,
        scenarioName: scenario.name,
        content,
      };
    }
    const skill = this.kernel.readSkill(name);
    if (!skill) throw new RuntimeError("NOT_FOUND", `技能不存在：${name}`);
    return skill;
  }

  private async reloadLiveSessions(): Promise<void> {
    await Promise.all(
      [...this.live.values()].map(async (live) => {
        if (live.running || live.compacting) return;
        try {
          await live.kernel.reload();
        } catch {
          // busy or transient reload failure: the next toggle or a fresh session picks it up
        }
      }),
    );
  }

  async setSkillEnabled(name: string, enabled: boolean): Promise<SkillInfo> {
    const prev = this.settings.disabledSkills;
    if (!this.kernel.setSkillEnabled(name, enabled)) {
      throw new RuntimeError("NOT_FOUND", `技能不存在：${name}`);
    }
    const next = enabled ? prev.filter((n) => n !== name) : [...new Set([...prev, name])];
    this.settings = { ...this.settings, disabledSkills: next };
    try {
      await this.persistConfig();
    } catch (err) {
      this.kernel.setSkillEnabled(name, !enabled);
      this.settings = { ...this.settings, disabledSkills: prev };
      throw err;
    }
    await this.reloadLiveSessions();
    const info = this.kernel.listSkills().find((s) => s.name === name);
    if (!info) throw new RuntimeError("NOT_FOUND", `技能不存在：${name}`);
    return info;
  }

  /** Map kernel input errors onto runtime error codes (not_found → 404, invalid → 400). */
  private rethrowKernelError(err: unknown): never {
    if (err instanceof KernelInputError) {
      throw new RuntimeError(err.kind === "not_found" ? "NOT_FOUND" : "INVALID_COMMAND", err.message);
    }
    throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
  }

  // ---- Page-side skill management (ADR-018) --------------------------------

  async createSkill(input: CreateSkillInput): Promise<SkillDetail> {
    try {
      const detail = this.kernel.createSkill(input);
      await this.reloadLiveSessions();
      return detail;
    } catch (err) {
      this.rethrowKernelError(err);
    }
  }

  async updateSkillContent(name: string, content: string): Promise<SkillDetail> {
    try {
      const detail = this.kernel.updateSkillContent(name, content);
      await this.reloadLiveSessions();
      return detail;
    } catch (err) {
      this.rethrowKernelError(err);
    }
  }

  async deleteSkill(name: string): Promise<void> {
    try {
      this.kernel.deleteSkill(name);
    } catch (err) {
      this.rethrowKernelError(err);
    }
    const prev = this.settings.disabledSkills;
    if (prev.includes(name)) {
      this.settings = { ...this.settings, disabledSkills: prev.filter((n) => n !== name) };
      await this.persistConfig().catch(() => undefined);
    }
    await this.reloadLiveSessions();
  }

  async uploadSkills(input: UploadSkillsInput): Promise<UploadSkillsResult> {
    try {
      const result = this.kernel.uploadSkills(input);
      await this.reloadLiveSessions();
      return result;
    } catch (err) {
      this.rethrowKernelError(err);
    }
  }

  async getMcpStatus(): Promise<McpStatus> {
    const status = this.kernel.getMcpStatus();
    const policy = this.broker.getPolicy();
    return {
      ...status,
      servers: status.servers.map((s) => ({
        ...s,
        tools: s.tools.map((t) => ({ ...t, permission: evaluatePolicy(t.name, policy) })),
      })),
    };
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<McpStatus> {
    try {
      await this.kernel.setMcpEnabled(name, enabled);
    } catch (err) {
      if (err instanceof KernelInputError) {
        throw new RuntimeError(err.kind === "not_found" ? "NOT_FOUND" : "INVALID_COMMAND", err.message);
      }
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
    return this.getMcpStatus();
  }

  async reconnectMcp(name: string): Promise<McpStatus> {
    try {
      await this.kernel.reconnectMcp(name);
    } catch (err) {
      if (err instanceof KernelInputError) {
        throw new RuntimeError(err.kind === "not_found" ? "NOT_FOUND" : "INVALID_COMMAND", err.message);
      }
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
    return this.getMcpStatus();
  }

  async reloadMcp(): Promise<McpStatus> {
    try {
      await this.kernel.reloadMcp();
    } catch (err) {
      if (err instanceof KernelInputError) {
        throw new RuntimeError(err.kind === "not_found" ? "NOT_FOUND" : "INVALID_COMMAND", err.message);
      }
      throw new RuntimeError("KERNEL_ERROR", err instanceof Error ? err.message : String(err));
    }
    await this.reloadLiveSessions();
    return this.getMcpStatus();
  }

  // ---- Page-side MCP configuration (ADR-018) ------------------------------

  async createMcpServer(input: CreateMcpServerInput): Promise<McpStatus> {
    try {
      await this.kernel.createMcpServer(input);
    } catch (err) {
      this.rethrowKernelError(err);
    }
    await this.reloadLiveSessions();
    return this.getMcpStatus();
  }

  async updateMcpServer(name: string, input: McpServerConfigInput): Promise<McpStatus> {
    try {
      await this.kernel.updateMcpServer(name, input);
    } catch (err) {
      this.rethrowKernelError(err);
    }
    await this.reloadLiveSessions();
    return this.getMcpStatus();
  }

  async deleteMcpServer(name: string): Promise<McpStatus> {
    try {
      await this.kernel.deleteMcpServer(name);
    } catch (err) {
      this.rethrowKernelError(err);
    }
    await this.reloadLiveSessions();
    return this.getMcpStatus();
  }

  /** Read-only MCP probe: connect with the given (possibly unsaved) config, list every tool, disconnect. */
  async probeMcpServer(input: McpProbeInput): Promise<McpProbeResult> {
    let result: McpProbeResult;
    try {
      result = await this.kernel.probeMcpServer(input);
    } catch (err) {
      this.rethrowKernelError(err);
    }
    const policy = this.broker.getPolicy();
    return {
      ...result,
      tools: result.tools.map((t) => ({ ...t, permission: evaluatePolicy(t.name, policy) })),
    };
  }

  // ---- API Server access key (ADR-012) -----------------------------------

  async getApiServerKey(): Promise<string | null> {
    return this.settings.apiServerKey;
  }

  async updateApiServerKey(input: ApiServerKeyUpdate): Promise<{ key: string | null }> {
    let nextKey: string | null = null;
    if (input.action === "generate") {
      nextKey = `pi_${crypto.randomBytes(24).toString("base64url")}`;
    } else if (input.action === "set") {
      const key = input.key.trim();
      if (key.length < 8 || key.length > 256 || /\s/.test(key)) {
        throw new RuntimeError("INVALID_COMMAND", "API Server 访问密钥需为 8–256 个字符且不能包含空白字符");
      }
      nextKey = key;
    }
    const prev = this.settings;
    this.settings = { ...prev, apiServerKey: nextKey };
    try {
      await this.persistConfig();
    } catch (err) {
      this.settings = prev;
      throw err;
    }
    return { key: nextKey };
  }

  // ---- Model configuration (ADR-011) -------------------------------------

  private enqueueModelOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.modelOpQueue.then(fn, fn);
    this.modelOpQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Serializes a models.json mutation and restores the previous file + runtime state if it fails midway. */
  private withModelRollback<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueueModelOp(async () => {
      const beforeRaw = await this.modelStore.readRawText();
      try {
        return await fn();
      } catch (err) {
        try {
          const afterRaw = await this.modelStore.readRawText();
          if (afterRaw !== beforeRaw) {
            await this.modelStore.restoreRawText(beforeRaw);
            await this.kernel.refreshModels();
          }
        } catch {
          // best-effort rollback; surface the original error
        }
        throw err;
      }
    });
  }

  private isModelAvailable(ref: string): boolean {
    return this.kernel.models.some((m) => `${m.provider}/${m.id}` === ref);
  }

  /** Drops an effective default model that disappeared (or lost auth) and falls back to the runtime default. */
  private async reconcileDefaultModel(): Promise<void> {
    const current = this.settings.defaultModel;
    if (!current || this.isModelAvailable(current)) return;
    const next = this.kernel.defaultModel;
    if (!next || next === current) return;
    this.settings = { ...this.settings, defaultModel: next };
    try {
      await this.persistConfig();
    } catch {
      // best-effort persistence; the in-memory default is already consistent
    }
  }

  async getModelCatalog(): Promise<ModelCatalog> {
    const snap = await this.modelStore.snapshot();
    const availableRefs = new Set(this.kernel.models.map((m) => `${m.provider}/${m.id}`));
    const wanted = new Map<string, { provider: string; id: string }>();
    for (const m of this.kernel.models) wanted.set(`${m.provider}/${m.id}`, { provider: m.provider, id: m.id });
    const configuredEntries = new Map<string, JsonObject>();
    for (const m of snap.chatModels) {
      const ref = `${m.provider}/${m.id}`;
      if (!wanted.has(ref)) wanted.set(ref, { provider: m.provider, id: m.id });
      configuredEntries.set(ref, m.entry);
    }
    const records = this.kernel.getModelRecords([...wanted.values()]);
    const models: ModelDetail[] = records.map((r) => {
      const ref = `${r.provider}/${r.id}`;
      const entry = configuredEntries.get(ref);
      return {
        provider: r.provider,
        id: r.id,
        ref,
        name: r.name,
        api: r.api,
        baseUrl: r.baseUrl,
        reasoning: r.reasoning,
        input: r.input,
        contextWindow: r.contextWindow,
        maxTokens: r.maxTokens,
        cost: r.cost,
        available: availableRefs.has(ref),
        configured: Boolean(entry),
        builtin: this.kernel.isBuiltinModel(ref),
        headers: maskHeaders(entry?.headers),
      };
    });
    models.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

    const modelCounts = new Map<string, number>();
    for (const m of models) modelCounts.set(m.provider, (modelCounts.get(m.provider) ?? 0) + 1);

    const providerIds = new Set<string>();
    if (snap.ok) for (const id of Object.keys(snap.providers)) providerIds.add(id);
    for (const id of this.kernel.getBuiltinProviderIds()) providerIds.add(id);
    for (const m of models) providerIds.add(m.provider);

    const providers: ModelProviderInfo[] = [...providerIds].map((id) => {
      const rawBlock = snap.ok && snap.providers[id] ? snap.providers[id] : undefined;
      const configured = Boolean(rawBlock);
      const builtin = this.kernel.isBuiltinProvider(id);
      const auth = this.kernel.getProviderAuth(id);
      const keyInfo = classifyApiKey(rawBlock?.apiKey);
      return {
        id,
        name: typeof rawBlock?.name === "string" ? rawBlock.name : null,
        baseUrl: typeof rawBlock?.baseUrl === "string" ? rawBlock.baseUrl : null,
        api: typeof rawBlock?.api === "string" ? rawBlock.api : null,
        builtin,
        configured,
        apiKeySet: keyInfo.apiKeySet,
        apiKeySource: keyInfo.apiKeySource,
        apiKeyRef: keyInfo.apiKeyRef,
        headers: maskHeaders(rawBlock?.headers),
        authConfigured: auth.configured,
        authSource: auth.source ?? null,
        modelCount: modelCounts.get(id) ?? 0,
      };
    });
    providers.sort((a, b) => {
      const rank = (p: ModelProviderInfo) => (p.configured ? 0 : p.authConfigured || p.modelCount > 0 ? 1 : 2);
      return rank(a) - rank(b) || a.id.localeCompare(b.id);
    });

    return {
      models,
      providers,
      defaultModel: this.settings.defaultModel ?? this.kernel.defaultModel,
      error: snap.error ?? this.kernel.getModelRuntimeError(),
    };
  }

  async getModel(provider: string, id: string): Promise<ModelDetail> {
    const catalog = await this.getModelCatalog();
    const found = catalog.models.find((m) => m.provider === provider && m.id === id);
    if (!found) throw new RuntimeError("NOT_FOUND", `模型不存在：${provider}/${id}`);
    return found;
  }

  async createModel(input: ModelInput): Promise<ModelDetail> {
    return this.withModelRollback(async () => {
      const ref = `${input.provider}/${input.id}`;
      if (this.kernel.hasModel(ref)) {
        throw new RuntimeError("INVALID_COMMAND", `模型已存在：${ref}`);
      }
      await this.modelStore.addModel(input, { builtinProvider: this.kernel.isBuiltinProvider(input.provider) });
      await this.kernel.refreshModels();
      const record = this.kernel.getModelRecords([{ provider: input.provider, id: input.id }])[0];
      if (!record) throw new RuntimeError("INVALID_COMMAND", `模型配置无效：无法解析 ${ref}`);
      await this.reconcileDefaultModel();
      return this.getModel(input.provider, input.id);
    });
  }

  async updateModel(provider: string, id: string, input: ModelUpdateInput): Promise<ModelDetail> {
    return this.withModelRollback(async () => {
      const ref = `${provider}/${id}`;
      const snap = await this.modelStore.snapshot();
      if (!snap.ok) throw new RuntimeError("INVALID_COMMAND", snap.error ?? "models.json 无法解析");
      const configured = snap.chatModels.some((m) => m.provider === provider && m.id === id);
      const base = this.kernel.getModelRecords([{ provider, id }])[0] ?? null;
      if (!configured && !base) throw new RuntimeError("NOT_FOUND", `模型不存在：${ref}`);
      await this.modelStore.updateModel(provider, id, input, base);
      await this.kernel.refreshModels();
      const after = this.kernel.getModelRecords([{ provider, id }])[0];
      if (!after) throw new RuntimeError("INVALID_COMMAND", `模型配置无效：无法解析 ${ref}`);
      await this.reconcileDefaultModel();
      return this.getModel(provider, id);
    });
  }

  async deleteModel(provider: string, id: string): Promise<void> {
    await this.withModelRollback(async () => {
      const ref = `${provider}/${id}`;
      const snap = await this.modelStore.snapshot();
      if (!snap.ok) throw new RuntimeError("INVALID_COMMAND", snap.error ?? "models.json 无法解析");
      const configured = snap.chatModels.some((m) => m.provider === provider && m.id === id);
      if (!configured) {
        if (this.kernel.isBuiltinModel(ref) || this.kernel.hasModel(ref)) {
          throw new RuntimeError("INVALID_COMMAND", `模型未在 models.json 中配置，无需删除（内置模型）：${ref}`);
        }
        throw new RuntimeError("NOT_FOUND", `模型不存在：${ref}`);
      }
      const remainsAsBuiltin = this.kernel.isBuiltinModel(ref);
      if (!remainsAsBuiltin) {
        const usedBy = this.scenarios.list().filter((s) => s.model === ref).map((s) => s.id);
        if (usedBy.length > 0) {
          throw new RuntimeError("INVALID_COMMAND", `模型被场景引用，无法删除：${ref}（${usedBy.join("、")}）`);
        }
      }
      await this.modelStore.deleteModel(provider, id, { builtinProvider: this.kernel.isBuiltinProvider(provider) });
      await this.kernel.refreshModels();
      await this.reconcileDefaultModel();
    });
  }

  async upsertModelProvider(providerId: string, input: ModelProviderInput): Promise<ModelProviderInfo> {
    const parsedId = ModelProviderIdSchema.safeParse(providerId);
    if (!parsedId.success) {
      throw new RuntimeError("INVALID_COMMAND", parsedId.error.issues[0]?.message ?? "无效的 Provider ID");
    }
    return this.withModelRollback(async () => {
      const builtin = this.kernel.isBuiltinProvider(providerId);
      await this.modelStore.upsertProvider(providerId, input, { builtin });
      await this.kernel.refreshModels();
      await this.reconcileDefaultModel();
      const catalog = await this.getModelCatalog();
      const info = catalog.providers.find((p) => p.id === providerId);
      if (!info) throw new RuntimeError("INVALID_COMMAND", `Provider 配置无效：${providerId}`);
      return info;
    });
  }

  async deleteModelProvider(providerId: string): Promise<void> {
    await this.withModelRollback(async () => {
      const snap = await this.modelStore.snapshot();
      if (!snap.ok) throw new RuntimeError("INVALID_COMMAND", snap.error ?? "models.json 无法解析");
      if (!snap.providers[providerId]) {
        throw new RuntimeError("NOT_FOUND", `Provider 未在 models.json 中配置：${providerId}`);
      }
      const disappearing = new Set<string>();
      for (const m of snap.chatModels) {
        if (m.provider !== providerId) continue;
        const ref = `${m.provider}/${m.id}`;
        if (!this.kernel.isBuiltinModel(ref)) disappearing.add(ref);
      }
      if (disappearing.size > 0) {
        const usedBy = this.scenarios.list().filter((s) => s.model && disappearing.has(s.model)).map((s) => s.id);
        if (usedBy.length > 0) {
          throw new RuntimeError(
            "INVALID_COMMAND",
            `Provider 下的模型被场景引用，无法删除：${providerId}（${usedBy.join("、")}）`,
          );
        }
      }
      await this.modelStore.deleteProvider(providerId);
      await this.kernel.refreshModels();
      await this.reconcileDefaultModel();
    });
  }

  async probeModelProvider(input: ModelProbeInput): Promise<ModelProbeResult> {
    const snap = await this.modelStore.snapshot();
    const rawBlock =
      input.provider && snap.ok && snap.providers[input.provider] && typeof snap.providers[input.provider] === "object"
        ? (snap.providers[input.provider] as Record<string, unknown>)
        : undefined;
    const defaults = input.provider ? this.kernel.getProviderEndpointDefaults(input.provider) : { baseUrl: null, api: null };
    const auth = input.provider ? await this.kernel.resolveProviderAuth(input.provider) : null;
    const storedBaseUrl = typeof rawBlock?.baseUrl === "string" ? rawBlock.baseUrl : undefined;
    const storedApi = typeof rawBlock?.api === "string" ? rawBlock.api : undefined;
    const baseUrl = (input.baseUrl ?? storedBaseUrl ?? auth?.baseUrl ?? defaults.baseUrl ?? "").trim();
    const api = (input.api ?? storedApi ?? defaults.api ?? "").trim();
    if (!baseUrl || !api) throw new RuntimeError("INVALID_COMMAND", "缺少 baseUrl 或 api，无法检测");

    let apiKey: string | undefined;
    const rawKey = input.apiKey?.trim() ? input.apiKey.trim() : typeof rawBlock?.apiKey === "string" ? rawBlock.apiKey.trim() : "";
    if (rawKey) {
      const resolved = resolveConfigValue(rawKey);
      if (resolved === undefined) {
        const cls = classifyApiKey(rawKey);
        const message =
          cls.apiKeySource === "env"
            ? `无法解析 API Key：环境变量未设置（${cls.apiKeyRef}）`
            : cls.apiKeySource === "command"
              ? `无法解析 API Key：命令执行失败（${cls.apiKeyRef}）`
              : "无法解析 API Key";
        return { ok: false, endpoint: "", status: null, latencyMs: 0, message, models: [] };
      }
      apiKey = resolved;
    } else if (auth?.apiKey) {
      apiKey = auth.apiKey;
    }

    // Headers: SDK auth headers first, then stored provider headers, then form overrides
    // (the mask sentinel "••••" keeps the stored literal value for that header).
    const headers: Record<string, string> = { ...(auth?.headers ?? {}) };
    const merged: Record<string, unknown> = {};
    const storedHeaders = rawBlock?.headers && typeof rawBlock.headers === "object" && !Array.isArray(rawBlock.headers)
      ? (rawBlock.headers as Record<string, unknown>)
      : {};
    Object.assign(merged, storedHeaders);
    if (input.headers) {
      for (const [key, value] of Object.entries(input.headers)) {
        if (value === MASKED_SECRET) continue;
        merged[key] = value;
      }
    }
    for (const [key, value] of Object.entries(merged)) {
      if (typeof value !== "string") continue;
      const resolved = resolveConfigValue(value);
      if (resolved !== undefined && resolved !== "") headers[key] = resolved;
    }

    const probe = await probeModels({ baseUrl, api, apiKey, headers }, { timeoutMs: input.timeoutMs });
    if (!probe.ok) {
      return { ok: false, endpoint: probe.endpoint, status: probe.status, latencyMs: probe.latencyMs, message: probe.message, models: [] };
    }
    const providerId = input.provider;
    const records = providerId
      ? new Map(
          this.kernel
            .getModelRecords(probe.rawModels.map((m) => ({ provider: providerId, id: m.id })))
            .map((r) => [`${r.provider}/${r.id}`, r]),
        )
      : new Map();
    const models = probe.rawModels.map((raw) => {
      const catalog = providerId ? records.get(`${providerId}/${raw.id}`) : undefined;
      const contextWindow = raw.contextWindow ?? catalog?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const maxTokens = raw.maxTokens ?? catalog?.maxTokens ?? DEFAULT_MAX_TOKENS;
      const contextSource: ModelProbeResult["models"][number]["contextSource"] =
        raw.contextWindow !== undefined || raw.maxTokens !== undefined ? "provider" : catalog ? "catalog" : "default";
      const name = raw.name ?? catalog?.name;
      const reasoning = raw.reasoning ?? catalog?.reasoning;
      const inputModalities = raw.input ?? catalog?.input;
      const cost = raw.cost ?? catalog?.cost;
      return {
        id: raw.id,
        ...(name ? { name } : {}),
        contextWindow,
        maxTokens,
        contextSource,
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(inputModalities !== undefined ? { input: inputModalities } : {}),
        ...(cost !== undefined ? { cost } : {}),
      };
    });
    return {
      ok: true,
      endpoint: probe.endpoint,
      status: probe.status,
      latencyMs: probe.latencyMs,
      message: models.length > 0 ? `连接成功，发现 ${models.length} 个模型` : probe.message,
      models,
    };
  }

  async resolveModelDefaults(input: ModelDefaultsInput): Promise<ModelDefaults> {
    const record = this.kernel.getModelRecords([{ provider: input.provider, id: input.id }])[0];
    if (record) {
      return {
        provider: record.provider,
        id: record.id,
        ...(record.name ? { name: record.name } : {}),
        contextWindow: record.contextWindow,
        maxTokens: record.maxTokens,
        source: "catalog",
        reasoning: record.reasoning,
        input: record.input,
        cost: record.cost,
      };
    }
    return {
      provider: input.provider,
      id: input.id,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      source: "default",
    };
  }

  async withRequestHeaders<T>(headers: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const normalized = normalizeIncomingHeaders(headers);
    try {
      await this.kernel.prepareMcpForRequest(normalized);
    } catch {
      // best-effort warm-up: a failed preparation must not block the request itself
    }
    return runWithRequestHeaders(normalized, fn);
  }

  async listScenarios(): Promise<Scenario[]> {
    return this.scenarios.list();
  }

  async getScenario(id: string): Promise<Scenario> {
    const scenario = this.scenarios.get(id);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    return scenario;
  }

  private scenarioInputOf(scenario: Scenario): ScenarioInput {
    return {
      id: scenario.id,
      name: scenario.name,
      description: scenario.description,
      model: scenario.model,
      mcpServers: scenario.mcpServers,
      skills: scenario.skills,
      permissions: scenario.permissions,
      systemPrompt: scenario.systemPrompt,
    };
  }

  private async readScenarioSkillDetails(scenario: Scenario): Promise<SkillDetail[]> {
    const skillDir = this.scenarios.skillDir(scenario.id);
    const skills: SkillDetail[] = [];
    for (const info of this.kernel.listSkillsInDir(skillDir)) {
      let content = "";
      try {
        content = await readFile(info.filePath, "utf8");
      } catch {
        content = "";
      }
      skills.push({
        ...info,
        source: "scenario" as const,
        scenarioId: scenario.id,
        scenarioName: scenario.name,
        content,
      });
    }
    return skills;
  }

  private async scenarioResources(scenario: Scenario): Promise<ScenarioResources> {
    return {
      scenario,
      skills: await this.readScenarioSkillDetails(scenario),
      prompts: this.scenarios.listPrompts(scenario.id),
    };
  }

  async getScenarioResources(id: string): Promise<ScenarioResources> {
    return this.scenarioResources(await this.getScenario(id));
  }

  async createScenarioSkill(id: string, input: ScenarioSkillInput): Promise<ScenarioResources> {
    const scenario = await this.getScenario(id);
    const parsed = ScenarioSkillInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的技能配置");
    }
    const { name, description, content } = parsed.data;
    if (this.kernel.listSkillsInDir(this.scenarios.skillDir(scenario.id)).some((s) => s.name === name)) {
      throw new RuntimeError("INVALID_COMMAND", `场景技能已存在：${name}`);
    }
    try {
      this.scenarios.writeSkill(scenario.id, name, buildSkillMarkdown(name, description, content));
    } catch (err) {
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError("INTERNAL", `写入场景技能失败：${err instanceof Error ? err.message : String(err)}`);
    }
    let updated = scenario;
    if (scenario.skills !== null && !scenario.skills.includes(name)) {
      // A manually added scenario skill must be visible when the scenario uses a finite whitelist.
      updated = this.scenarios.update(scenario.id, {
        ...this.scenarioInputOf(scenario),
        skills: [...scenario.skills, name],
      });
    }
    await this.refreshScenarioSessions(scenario.id);
    return this.scenarioResources(updated);
  }

  async updateScenarioSkill(id: string, name: string, input: ScenarioSkillUpdateInput): Promise<ScenarioResources> {
    const scenario = await this.getScenario(id);
    const parsed = ScenarioSkillUpdateInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的技能内容");
    }
    const info = this.kernel.listSkillsInDir(this.scenarios.skillDir(scenario.id)).find((s) => s.name === name);
    if (!info) throw new RuntimeError("NOT_FOUND", `场景技能不存在：${name}`);
    const normalized = parsed.data.content.replace(/\r\n/g, "\n");
    let parsedSkill: ReturnType<typeof parseSkillMarkdown>;
    try {
      parsedSkill = parseSkillMarkdown(normalized);
    } catch (err) {
      throw new RuntimeError("INVALID_COMMAND", err instanceof Error ? err.message : String(err));
    }
    if (!parsedSkill.name || parsedSkill.name !== name) {
      throw new RuntimeError("INVALID_COMMAND", `SKILL.md frontmatter 的 name 必须是 "${name}"`);
    }
    try {
      await writeFile(info.filePath, normalized.endsWith("\n") ? normalized : `${normalized}\n`, "utf8");
    } catch (err) {
      throw new RuntimeError("INTERNAL", `保存场景技能失败：${err instanceof Error ? err.message : String(err)}`);
    }
    await this.refreshScenarioSessions(scenario.id);
    return this.scenarioResources(scenario);
  }

  async deleteScenarioSkill(id: string, name: string): Promise<ScenarioResources> {
    const scenario = await this.getScenario(id);
    if (!this.scenarios.deleteSkill(scenario.id, name)) {
      throw new RuntimeError("NOT_FOUND", `场景技能不存在：${name}`);
    }
    let updated = scenario;
    if (scenario.skills !== null && scenario.skills.includes(name)) {
      updated = this.scenarios.update(scenario.id, {
        ...this.scenarioInputOf(scenario),
        skills: scenario.skills.filter((n) => n !== name),
      });
    }
    await this.refreshScenarioSessions(scenario.id);
    return this.scenarioResources(updated);
  }

  async createScenarioPrompt(id: string, input: ScenarioPromptInput): Promise<ScenarioResources> {
    const scenario = await this.getScenario(id);
    const parsed = ScenarioPromptInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的提示词配置");
    }
    const { name, content } = parsed.data;
    if (this.scenarios.readPrompt(scenario.id, name) !== null) {
      throw new RuntimeError("INVALID_COMMAND", `提示词片段已存在：${name}`);
    }
    this.scenarios.writePrompt(scenario.id, name, content);
    return this.scenarioResources(scenario);
  }

  async updateScenarioPrompt(id: string, name: string, input: ScenarioPromptUpdateInput): Promise<ScenarioResources> {
    const scenario = await this.getScenario(id);
    const parsed = ScenarioPromptUpdateInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的提示词内容");
    }
    if (this.scenarios.readPrompt(scenario.id, name) === null) {
      throw new RuntimeError("NOT_FOUND", `提示词片段不存在：${name}`);
    }
    this.scenarios.writePrompt(scenario.id, name, parsed.data.content);
    return this.scenarioResources(scenario);
  }

  async deleteScenarioPrompt(id: string, name: string): Promise<ScenarioResources> {
    const scenario = await this.getScenario(id);
    if (!this.scenarios.deletePrompt(scenario.id, name)) {
      throw new RuntimeError("NOT_FOUND", `提示词片段不存在：${name}`);
    }
    return this.scenarioResources(scenario);
  }

  private validateScenarioModel(input: ScenarioInput): void {
    if (input.model && !this.kernel.hasModel(input.model)) {
      throw new RuntimeError("MODEL_NOT_FOUND", `未找到模型：${input.model}`);
    }
  }

  async createScenario(input: ScenarioInput): Promise<Scenario> {
    this.validateScenarioModel(input);
    const scenario = this.scenarios.create(input);
    if (input.policy !== undefined) this.syncScenarioPolicyLedger(scenario);
    return scenario;
  }

  async updateScenario(id: string, input: ScenarioInput): Promise<Scenario> {
    if (input.id !== id) throw new RuntimeError("INVALID_COMMAND", "请求体 id 与路径不一致");
    this.validateScenarioModel(input);
    const scenario = this.scenarios.update(id, input);
    if (input.policy !== undefined) {
      this.syncScenarioPolicyLedger(scenario);
      await this.revokePolicyAutomation(id, scenario.policy.policyRevision);
    }
    await this.refreshScenarioSessions(id);
    return scenario;
  }

  async deleteScenario(id: string): Promise<void> {
    if (!this.scenarios.get(id)) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    await this.stopAllAutomation({ scenarioId: id, requestId: `delete-scenario-${id}` });
    const existed = this.scenarios.delete(id);
    if (!existed) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    await this.refreshScenarioSessions(id);
  }

  /** D03: assist/improve policies own the automation budget ledger policy; off/observe only
   * seed a ledger policy when none exists so manual cycles can still be started independently. */
  private syncScenarioPolicyLedger(scenario: Scenario): void {
    const mode = scenario.policy.mode;
    try {
      if (mode === "assist" || mode === "improve") {
        this.automationLedger.savePolicy(scenarioPolicyToBudgetPolicy(scenario));
        return;
      }
      if (!this.automationLedger.getPolicy(scenario.id)) {
        this.automationLedger.savePolicy(scenarioPolicyToBudgetPolicy(scenario));
      }
    } catch {
      // Corrupt ledger records fail closed at automation start; policy save itself still succeeds.
    }
  }

  /** D03: policy revision changes immediately revoke policy-initiated automation; manual attempts
   * started by the user are independent authorization and are not cancelled by passive discovery changes. */
  private async revokePolicyAutomation(scenarioId: string, policyRevision: number): Promise<void> {
    const active = this.automationStore
      .listAttempts()
      .filter(
        (attempt) =>
          attempt.scenarioId === scenarioId &&
          attempt.initiatedBy.role === "policy" &&
          !isTerminalAutomationState(attempt.state),
      );
    for (const attempt of active) {
      try {
        await this.automationCoordinator.cancel({
          attemptId: attempt.id,
          requestId: `policy-revoke-${attempt.id}-r${policyRevision}`,
          actor: { role: "policy", id: "scenario_policy" },
        });
      } catch {
        // Best-effort immediate revocation; coordinator recovery/decision guards still enforce revision.
      }
    }
  }

  /** D03 emergency action: stop all active automatic advancement attempts (policy or manual),
   * cancelling queued/running child jobs and waiting for exit; manual chat is untouched. */
  async stopAllAutomation(
    input: { scenarioId?: string; requestId?: string } = {},
  ): Promise<{
    total: number;
    stopped: AutomationAttempt[];
    failed: Array<{ attemptId: string; error: string }>;
  }> {
    const scenarioId = typeof input.scenarioId === "string" && input.scenarioId.trim() ? input.scenarioId.trim() : undefined;
    if (scenarioId && !this.scenarios.get(scenarioId)) {
      throw new RuntimeError("NOT_FOUND", `场景不存在：${scenarioId}`);
    }
    const baseRequestId =
      input.requestId?.trim().replace(/[^A-Za-z0-9._-]/g, "-") || `stop-all-${Date.now()}`;
    const active = this.automationStore
      .listAttempts()
      .filter((attempt) => !isTerminalAutomationState(attempt.state) && (!scenarioId || attempt.scenarioId === scenarioId));
    const stopped: AutomationAttempt[] = [];
    const failed: Array<{ attemptId: string; error: string }> = [];
    for (const attempt of active) {
      try {
        const ended = await this.automationCoordinator.cancel({
          attemptId: attempt.id,
          requestId: `${baseRequestId}-${attempt.id}`,
          actor: { role: "user", id: "platform" },
        });
        stopped.push(ended);
      } catch (err) {
        failed.push({ attemptId: attempt.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { total: active.length, stopped, failed };
  }

  async listMemories(query: MemoryQuery = {}): Promise<MemoryRecord[]> {
    return this.memory.list(query);
  }

  async getMemory(id: string): Promise<MemoryRecord> {
    const record = this.memory.get(id);
    if (!record) throw new RuntimeError("NOT_FOUND", `记忆不存在：${id}`);
    return record;
  }

  async createMemory(input: CreateMemoryInput): Promise<MemoryRecord> {
    const content = input.content.trim();
    if (!content) throw new RuntimeError("INVALID_COMMAND", "记忆内容不能为空");
    const scenarioId = this.resolveMemoryScenario(input.scenarioId);
    try {
      return this.memory.create({
        content,
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        source: "user",
        scenarioId,
      });
    } catch (err) {
      throw new RuntimeError("INTERNAL", `写入记忆失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async updateMemory(id: string, input: UpdateMemoryInput): Promise<MemoryRecord> {
    const scenarioId =
      input.scenarioId !== undefined ? this.resolveMemoryScenario(input.scenarioId) : undefined;
    let record: MemoryRecord | null;
    try {
      record = this.memory.update(id, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(scenarioId !== undefined ? { scenarioId } : {}),
      });
    } catch (err) {
      throw new RuntimeError("INTERNAL", `更新记忆失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!record) throw new RuntimeError("NOT_FOUND", `记忆不存在：${id}`);
    return record;
  }

  async deleteMemory(id: string): Promise<void> {
    if (!this.memory.delete(id)) throw new RuntimeError("NOT_FOUND", `记忆不存在：${id}`);
  }

  async listEvalSuites(): Promise<EvalSuite[]> {
    return this.evals.listSuites();
  }

  async getEvalSuite(id: string): Promise<EvalSuite> {
    return this.evals.getSuite(id);
  }

  async createEvalSuite(input: EvalSuiteInput): Promise<EvalSuite> {
    return this.evals.createSuite(input);
  }

  /** Read a scenario session and extract suite tasks + metadata (shared by suite import and cycle import). */
  private async extractSessionSuiteData(
    sessionId: string,
    options: Omit<CreateEvalSuiteFromSessionInput, "sessionId" | "suiteId" | "name">,
  ): Promise<{ scenario: Scenario; tasks: Awaited<ReturnType<typeof extractEvalTasksFromSession>>; description: string }> {
    const file = await this.kernel.findSessionFile(sessionId);
    if (!file) throw new RuntimeError("NOT_FOUND", `会话不存在：${sessionId}`);
    const scenarioId = await this.kernel.readSessionScenarioId(file);
    if (!scenarioId) throw new RuntimeError("INVALID_COMMAND", `会话未绑定场景，无法用于场景 RSI：${sessionId}`);
    const scenario = this.scenarios.get(scenarioId);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${scenarioId}`);
    const entries = await this.readEntries(file);
    const tasks = extractEvalTasksFromSession(entries, {
      sessionId,
      now: Date.now(),
      ...(options.checks && options.checks.length > 0 ? { checks: options.checks } : {}),
      ...(options.includeAllTurns ? { includeAllTurns: true } : {}),
      ...(options.turnRange ? { turnRange: options.turnRange } : {}),
      ...(options.timeRange ? { timeRange: options.timeRange } : {}),
      ...(options.split ? { split: options.split } : {}),
    });
    if (tasks.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "没有可验证的评测任务：请选择包含可观察结果（例如成功工具调用）的一轮，或提供明确的验收条件");
    }
    const replayCount = tasks.reduce((n, t) => n + (t.mcpReplay?.length ?? 0), 0);
    const description = options.description?.trim()
      ? options.description.trim()
      : `从场景「${scenario.name}」会话 ${sessionId} 导入：${tasks.length} 个任务，离线回放 ${replayCount} 次 MCP 调用`;
    return { scenario, tasks, description };
  }

  /** Build a scenario-bound eval suite from a recorded scenario session (ADR-013). */
  async createEvalSuiteFromSession(input: CreateEvalSuiteFromSessionInput): Promise<EvalSuite> {
    const data = await this.extractSessionSuiteData(input.sessionId, input);
    return this.evals.createSuite({
      id: input.suiteId,
      name: input.name,
      description: data.description,
      ...(input.passThreshold !== undefined ? { passThreshold: input.passThreshold } : {}),
      scenarioId: data.scenario.id,
      tasks: data.tasks,
    });
  }

  async updateEvalSuite(id: string, input: EvalSuiteInput): Promise<EvalSuite> {
    this.assertNoActiveAutomationForSuite(id, "修改任务集");
    return this.evals.updateSuite(id, input);
  }

  async deleteEvalSuite(id: string): Promise<void> {
    this.assertNoActiveAutomationForSuite(id, "删除任务集");
    this.evals.deleteSuite(id);
  }

  async listEvalRuns(): Promise<EvalRun[]> {
    return this.evals.listRuns();
  }

  async getEvalRun(id: string): Promise<EvalRun> {
    return this.evals.getRun(id);
  }

  async listEvalProposals(): Promise<EvalProposal[]> {
    return this.evals.listProposals();
  }

  async getEvalProposal(id: string): Promise<EvalProposal> {
    return this.evals.getProposal(id);
  }

  async createEvalProposal(input: CreateEvalProposalInput): Promise<EvalProposal> {
    const cycle = this.evals.ownerCycleForSuite(input.suiteId);
    this.assertNoActiveAutomationForCycle(cycle?.id, "手动创建候选");
    return this.evals.createProposal(input);
  }

  async updateEvalProposal(id: string, input: UpdateEvalProposalInput): Promise<EvalProposal> {
    this.assertNoActiveAutomationForProposal(id, "修改候选");
    return this.evals.updateProposal(id, input);
  }

  async approveEvalProposal(id: string): Promise<EvalProposal> {
    this.assertNoActiveAutomationForProposal(id, "审批候选");
    return this.evals.approveProposal(id);
  }

  async rejectEvalProposal(id: string, input: RejectProposalInput = {}): Promise<EvalProposal> {
    this.assertNoActiveAutomationForProposal(id, "驳回候选");
    return this.evals.rejectProposal(id, input);
  }

  // --- Evals v2 platform-side services (not exposed as public server API) ---

  async analyzeEvalSession(input: CreateEvalDiagnosisInput): Promise<EvalDiagnosis> {
    const file = await this.kernel.findSessionFile(input.sessionId);
    if (!file) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
    const scenarioId = await this.kernel.readSessionScenarioId(file);
    if (!scenarioId) throw new RuntimeError("INVALID_COMMAND", `会话未绑定场景，无法进行链路分析：${input.sessionId}`);
    const scenario = this.scenarios.get(scenarioId);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${scenarioId}`);
    const entries = await this.readEntries(file);
    return this.evals.analyzeSession({ input, scenario, entries, sessionId: input.sessionId });
  }

  async listEvalDiagnoses(): Promise<EvalDiagnosis[]> {
    return this.evals.listDiagnoses();
  }

  async getEvalDiagnosis(id: string): Promise<EvalDiagnosis> {
    return this.evals.getDiagnosis(id);
  }

  async deleteEvalDiagnosis(id: string): Promise<void> {
    this.evals.deleteDiagnosis(id);
  }

  async createEvalSuiteFromDiagnosis(
    diagnosisId: string,
    input: CreateEvalSuiteFromDiagnosisInput,
  ): Promise<EvalSuite> {
    return this.evals.createSuiteFromDiagnosis(diagnosisId, input);
  }

  async generateEvalCandidate(diagnosisId: string, input: GenerateEvalCandidateInput): Promise<EvalProposal> {
    return this.evals.generateCandidateFromDiagnosis(diagnosisId, input);
  }

  // --- Explicit improvement cycles (EvalCycle workflow objects) ---

  async listEvalCycles(): Promise<EvalCycle[]> {
    return this.evals.listCycles();
  }

  async getEvalCycle(id: string): Promise<EvalCycle> {
    return this.evals.getCycle(id);
  }

  async createEvalCycle(input: CreateEvalCycleInput): Promise<EvalCycle> {
    const scenario = this.scenarios.get(input.scenarioId);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${input.scenarioId}`);
    return this.evals.createCycle(input);
  }

  async updateEvalCycle(id: string, input: UpdateEvalCycleInput): Promise<EvalCycle> {
    this.assertNoActiveAutomationForCycle(id, "修改循环目标");
    return this.evals.updateCycleFields(id, input);
  }

  async archiveEvalCycle(id: string): Promise<EvalCycle> {
    this.assertNoActiveAutomationForCycle(id, "归档改进循环");
    return this.evals.archiveCycle(id);
  }

  async abandonEvalCycle(id: string): Promise<EvalCycle> {
    this.assertNoActiveAutomationForCycle(id, "放弃改进循环");
    return this.evals.abandonCycle(id);
  }

  async reopenEvalCycle(id: string): Promise<EvalCycle> {
    return this.evals.reopenCycle(id);
  }

  async deleteEvalCycle(id: string): Promise<void> {
    this.assertNoActiveAutomationForCycle(id, "删除改进循环");
    this.evals.deleteCycle(id);
  }

  private async analyzeEvalCycle(
    cycleId: string,
    opts: { signal?: AbortSignal; onProgress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvalDiagnosis> {
    const cycle = this.evals.getCycle(cycleId);
    const scenario = this.scenarios.get(cycle.scenarioId);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${cycle.scenarioId}`);
    if (opts.signal?.aborted) throw new Error("已取消");
    const started = this.evals.beginCycleAnalysis(cycleId);
    const operationId = started.analysisOperationId;
    opts.onProgress?.(0, 1, "链路分析中");
    try {
      const file = await this.kernel.findSessionFile(cycle.source.sessionId);
      if (!file) throw new RuntimeError("NOT_FOUND", `会话不存在：${cycle.source.sessionId}`);
      const sessionScenarioId = await this.kernel.readSessionScenarioId(file);
      if (!sessionScenarioId) {
        throw new RuntimeError("INVALID_COMMAND", `会话未绑定场景，无法进行链路分析：${cycle.source.sessionId}`);
      }
      if (sessionScenarioId !== cycle.scenarioId) {
        throw new RuntimeError("INVALID_COMMAND", `会话所属场景与改进循环不一致：${sessionScenarioId}`);
      }
      const entries = await this.readEntries(file);
      const diagnosis = await this.evals.analyzeSession({
        input: {
          sessionId: cycle.source.sessionId,
          ...(cycle.goal ? { problemNote: cycle.goal } : {}),
          ...(cycle.source.turnRange ? { turnRange: cycle.source.turnRange } : {}),
          ...(cycle.source.timeRange ? { timeRange: cycle.source.timeRange } : {}),
        },
        scenario,
        entries,
        sessionId: cycle.source.sessionId,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (opts.signal?.aborted) throw new Error("已取消");
      this.evals.linkCycleDiagnosis(cycleId, diagnosis.id, operationId);
      opts.onProgress?.(1, 1, "链路分析完成");
      return diagnosis;
    } catch (err) {
      this.evals.abortCycleAnalysis(cycleId, operationId);
      throw err;
    }
  }

  async analyzeEvalCycleAsync(cycleId: string, options: EvalJobEnqueueOptions = {}): Promise<EvalJob> {
    if (!options.automation) this.assertNoActiveAutomationForCycle(cycleId, "手动重新分析");
    const cycle = this.evals.getCycle(cycleId);
    if (cycle.status === "archived" || cycle.status === "abandoned") {
      throw new RuntimeError("INVALID_STATE", "改进循环已归档或放弃，无法重新分析；请先重新打开");
    }
    if (!this.scenarios.get(cycle.scenarioId)) {
      throw new RuntimeError("NOT_FOUND", `场景不存在：${cycle.scenarioId}`);
    }
    const file = await this.kernel.findSessionFile(cycle.source.sessionId);
    if (!file) throw new RuntimeError("NOT_FOUND", `会话不存在：${cycle.source.sessionId}`);
    const sessionScenarioId = await this.kernel.readSessionScenarioId(file);
    if (!sessionScenarioId) {
      throw new RuntimeError("INVALID_COMMAND", `会话未绑定场景，无法进行链路分析：${cycle.source.sessionId}`);
    }
    if (sessionScenarioId !== cycle.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", `会话所属场景与改进循环不一致：${sessionScenarioId}`);
    }
    // Re-confirm the cycle after the async reads above; it may have been deleted or closed.
    const latestCycle = this.evals.getCycle(cycleId);
    if (latestCycle.status === "archived" || latestCycle.status === "abandoned") {
      throw new RuntimeError("INVALID_STATE", "改进循环已归档或放弃，无法重新分析；请先重新打开");
    }
    return this.evals.enqueueJob("cycle_analyze", async (ctx) => {
      ctx.progress(0, 1, "链路分析中");
      const diagnosis = await this.analyzeEvalCycle(cycleId, {
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message),
      });
      if (ctx.signal.aborted) throw new Error("已取消");
      ctx.progress(1, 1, "链路分析完成");
      return { kind: "eval_diagnosis", id: diagnosis.id };
    }, { cycleId, targetId: cycleId }, options);
  }

  async createEvalCycleSuite(cycleId: string, input: CreateEvalCycleSuiteInput = {}): Promise<EvalSuite> {
    return this.evals.createCycleSuiteFromDiagnosis(cycleId, input);
  }

  async importEvalCycleSession(cycleId: string, input: ImportEvalCycleSessionInput = {}): Promise<EvalSuite> {
    const cycle = this.evals.getCycle(cycleId);
    if (cycle.status === "archived" || cycle.status === "abandoned") {
      throw new RuntimeError("INVALID_STATE", "改进循环已归档或放弃，无法导入任务集；请先重新打开");
    }
    const sessionId = input.sessionId ?? cycle.source.sessionId;
    if (input.turnRange && input.timeRange) {
      throw new RuntimeError("INVALID_COMMAND", "不能同时指定轮次范围与时间段");
    }
    // The range is selected as a whole: an explicit range (or explicit "all turns") replaces the
    // stored source range; only an unspecified selection inherits the same source session's range.
    const explicitRange = Boolean(input.turnRange || input.timeRange);
    const sameSession = sessionId === cycle.source.sessionId;
    let turnRange: { from: number; to: number } | undefined;
    let timeRange: { from: number; to: number } | undefined;
    let includeAllTurns = false;
    if (explicitRange) {
      turnRange = input.turnRange;
      timeRange = input.timeRange;
    } else if (input.includeAllTurns) {
      includeAllTurns = true;
    } else if (sameSession) {
      turnRange = cycle.source.turnRange;
      timeRange = cycle.source.timeRange;
    }
    const data = await this.extractSessionSuiteData(sessionId, {
      ...(input.checks ? { checks: input.checks } : {}),
      ...(includeAllTurns ? { includeAllTurns: true } : {}),
      ...(turnRange ? { turnRange } : {}),
      ...(timeRange ? { timeRange } : {}),
      ...(input.split ? { split: input.split } : {}),
      ...(input.description ? { description: input.description } : {}),
    });
    if (data.scenario.id !== cycle.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", `会话所属场景与改进循环不一致：${data.scenario.id}`);
    }
    const suiteId = input.suiteId ?? `cycle-${cycleId.replace(/^cyc_/, "")}`;
    const name = input.name?.trim() || `${data.scenario.name} · ${cycle.title}`.slice(0, 120);
    return this.evals.createCycleSuiteFromTasks(cycleId, {
      id: suiteId,
      name,
      description: data.description,
      ...(input.passThreshold !== undefined ? { passThreshold: input.passThreshold } : {}),
      scenarioId: data.scenario.id,
      tasks: data.tasks,
    });
  }

  async createEvalCycleProposal(cycleId: string, input: CreateEvalCycleProposalInput): Promise<EvalProposal> {
    this.assertNoActiveAutomationForCycle(cycleId, "手动创建候选");
    return this.evals.createCycleProposal(cycleId, input);
  }

  async precheckEvalSuite(suiteId: string): Promise<EvalPrecheckResult> {
    return this.evals.precheckSuite(suiteId);
  }

  async generateEvalCycleCandidateAsync(cycleId: string, input: GenerateEvalCycleCandidateInput = {}): Promise<EvalJob> {
    this.assertNoActiveAutomationForCycle(cycleId, "手动生成候选");
    return this.evals.generateEvalCycleCandidateAsync(cycleId, input);
  }

  async startEvalCycleEvolution(
    cycleId: string,
    input: StartEvalCycleEvolutionInput = {},
  ): Promise<{ job: EvalJob; evolution: EvolutionRun }> {
    this.assertNoActiveAutomationForCycle(cycleId, "手动启动演化");
    return this.evals.startCycleEvolution(cycleId, input);
  }

  async getEvalCycleReport(id: string, options?: { baselineRunId?: string }): Promise<EvalCycleReport> {
    return this.evals.getCycleReport(id, options);
  }

  async startEvalCyclePostCheck(id: string): Promise<{ job: EvalJob; cycle: EvalCycle }> {
    this.assertNoActiveAutomationForCycle(id, "手动上线后复测");
    return this.evals.startCyclePostCheck(id);
  }

  async startEvalEvolution(input: CreateEvolutionRunInput): Promise<{ job: EvalJob; evolution: EvolutionRun }> {
    return this.evals.startEvolution(input);
  }

  async listEvalEvolutions(): Promise<EvolutionRun[]> {
    return this.evals.listEvolutions();
  }

  async getEvalEvolution(id: string): Promise<EvolutionRun> {
    return this.evals.getEvolution(id);
  }

  async cancelEvalEvolution(id: string): Promise<EvolutionRun> {
    return this.evals.cancelEvolution(id);
  }

  async resumeEvalEvolution(id: string): Promise<{ job: EvalJob; evolution: EvolutionRun }> {
    return this.evals.resumeEvolution(id);
  }

  async materializeEvalEvolutionCandidate(evolutionId: string, candidateId: string): Promise<EvalProposal> {
    return this.evals.materializeEvolutionCandidate(evolutionId, candidateId);
  }

  async confirmEvalTaskExpectations(suiteId: string, taskId: string, input: ConfirmEvalTaskExpectationsInput = {}): Promise<EvalSuite> {
    this.assertNoActiveAutomationForSuite(suiteId, "修改任务期望");
    return this.evals.confirmTaskExpectations(suiteId, taskId, input);
  }

  async confirmRecordedMcpReplay(suiteId: string, taskId: string, includeCallIds?: string[]): Promise<McpFixtureSet> {
    this.assertNoActiveAutomationForSuite(suiteId, "修改回放夹具选择");
    return this.evals.confirmRecordedMcpReplay(suiteId, taskId, includeCallIds);
  }

  async listMcpFixtureSets(): Promise<McpFixtureSet[]> {
    return this.evals.listFixtureSets();
  }

  async getMcpFixtureSet(id: string): Promise<McpFixtureSet> {
    return this.evals.getFixtureSet(id);
  }

  async captureBaselineMockFixtures(baselineRunId: string): Promise<McpFixtureSet[]> {
    return this.evals.captureBaselineMockFixtures(baselineRunId);
  }

  async listEvalAdvice(scenarioId?: string): Promise<EvalAdvice[]> {
    return this.evals.listAdvice(scenarioId);
  }

  async getEvalAdvice(id: string): Promise<EvalAdvice> {
    return this.evals.getAdvice(id);
  }

  async createEvalAdvice(input: CreateEvalAdviceInput): Promise<EvalAdvice> {
    return this.evals.createAdvice(input);
  }

  async updateEvalAdviceStatus(id: string, input: UpdateEvalAdviceStatusInput): Promise<EvalAdvice> {
    return this.evals.updateAdviceStatus(id, input);
  }

  async applyEvalAdvice(id: string): Promise<EvalAdvice> {
    return this.evals.applyAdvice(id);
  }

  async listEvalJobs(): Promise<EvalJob[]> {
    return this.evals.listJobs();
  }

  async getEvalJob(id: string): Promise<EvalJob> {
    return this.evals.getJob(id);
  }

  async cancelEvalJob(id: string): Promise<EvalJob> {
    return this.evals.cancelJob(id);
  }

  async runEvalAsync(input: CreateEvalRunInput): Promise<EvalJob> {
    return this.evals.runEvalAsync(input);
  }

  async evaluateEvalProposalAsync(id: string, input: EvaluateProposalInput = {}): Promise<EvalJob> {
    this.assertNoActiveAutomationForProposal(id, "手动评测候选");
    return this.evals.evaluateProposalAsync(id, input);
  }

  async waitEvalJob(id: string): Promise<EvalJob> {
    return this.evals.waitForJob(id);
  }

  async pruneEvalRuns(maxRuns?: number): Promise<string[]> {
    return this.evals.pruneRuns(maxRuns);
  }

  async dispose(): Promise<void> {
    for (const [sessionId, live] of this.live) {
      this.broker.forgetSession(sessionId);
      try {
        live.kernel.dispose();
      } catch {
        // keep disposing the rest
      }
    }
    this.live.clear();
    this.hub.disposeAll();
    await this.sidecar.flush().catch(() => {});
    await this.kernel.dispose().catch(() => {});
    this.memory.dispose();
  }
}

export async function createRuntime(options: RuntimeOptions): Promise<AgentService> {
  return Runtime.create(options);
}
