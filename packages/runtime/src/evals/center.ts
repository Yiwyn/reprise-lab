// ---------------------------------------------------------------------------
// Eval center — golden task suites, isolated candidate evaluation, proposals,
// approval gate and promotion (ADR-006). Kernel adapter performs the sandboxed
// pi session run via `kernel.runIsolated`.
// Phase 1 (evals v2): candidate target slots (incl. scenario systemPrompt),
// multi-turn segment tasks, expectations, per-task score vectors + Pareto
// gate, full trajectory artifacts, MCP replay stats, fixture selection and
// MCP mock (baseline capture), advice management and async job foundation.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  CreateEvalAdviceInput,
  CreateEvalDiagnosisInput,
  CreateEvalProposalInput,
  CreateEvalRunInput,
  CreateEvalSuiteFromDiagnosisInput,
  CreateEvolutionRunInput,
  EvalAdvice,
  EvalAdviceLayer,
  EvalBaselineMetrics,
  ConfirmEvalTaskExpectationsInput,
  AutomationReasonCode,
  AutomationStep,
  CreateEvalCycleInput,
  CreateEvalCycleProposalInput,
  CreateEvalCycleSuiteInput,
  EvalCycle,
  EvalCycleEvent,
  EvalCycleEventActor,
  EvalDiscoveryEvidence,
  EvalFeedbackRecord,
  EvalCycleReport,
  DiscoveryIntent,
  DiscoveryIssue,
  DiscoveryIssueRequestRecord,
  DiscoveryLink,
  DiscoverySignal,
  EvalCycleStatus,
  ResourceSnapshot,
  StartEvalCycleEvolutionInput,
  UpdateEvalCycleInput,
  EvalDiagnosis,
  EvalDiagnosisFinding,
  EvalDiagnosisStage,
  EvalCandidate,
  EvalCandidateKind,
  EvalCandidateTarget,
  EvalCheck,
  EvalJob,
  EvalJobKind,
  EvalMcpReplay,
  EvalMcpReplayMode,
  EvalProposal,
  EvalPrecheckResult,
  EvalReasonCode,
  EvalReplayStats,
  EvalReportCandidate,
  EvalReportIssue,
  EvalReportRecommendation,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  ReviewEvaluationPackInput,
  EvalTask,
  EvalTaskExpectation,
  EvalTaskResult,
  EvaluateProposalInput,
  EvolutionCandidate,
  EvolutionCandidateOrigin,
  EvolutionEvent,
  EvolutionRun,
  EvolutionSeedCandidate,
  EvolutionStage,
  EvolutionStagePhase,
  EvolutionStopReason,
  GenerateEvalCandidateInput,
  GenerateEvalCycleCandidateInput,
  McpFixtureSet,
  MechanicalCheckResult,
  RejectProposalInput,
  Scenario,
  SessionEntryView,
  UpdateEvalAdviceStatusInput,
  UpdateEvalProposalInput,
} from "@reprise-lab/protocol";
import { EVAL_GRADING_VERSION, EVAL_MCP_REPLAY_TOOL_PATTERN, EVAL_NAME_PATTERN, evalCalibrationIssue, evalCriteriaIssue, dropPlaceholderEvalChecks, isPlaceholderEvalCheck, precheckEvalSuite } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../kernel/sdk.js";
import { ScenarioStore } from "../scenarios/store.js";
import { EvalAdviceManager } from "./advice.js";
import {
  assertBudgetTaskContinuation,
  assertBudgetTimeRemaining,
  budgetModelTimeoutMs,
  budgetTaskTimeoutMs,
  getAutomationBudgetContext,
  reserveBudgetCandidate,
  reserveBudgetModelCall,
  reserveBudgetSuiteRun,
  settleBudgetCandidate,
  settleBudgetModelCall,
  settleBudgetSuiteRun,
  withAutomationBudgetContext,
  type AutomationBudgetLedger,
} from "./budget.js";
import {
  type AnalysisLlmAdvice,
  type SkillPromptContent,
  buildAnalysisSystemPrompt,
  buildAnalysisUserPrompt,
  buildDiagnosisTaskDrafts,
  buildReflectionSystemPrompt,
  buildReflectionUserPrompt,
  canUseReflectionDiagnosis,
  reflectionSuite,
  parseAnalysisResponse,
  parseReflectionResponse,
  selectAnalysisScope,
  suggestedTargetsForFinding,
} from "./analyze.js";
import { extractEvalTasksFromSession } from "./from-session.js";
import {
  buildEvolutionSystemPrompt,
  buildEvolutionUserPrompt,
  computeCandidateMetrics,
  computeEditableScore,
  computeParetoFrontier,
  pickBestCandidate,
  resolveEvolutionBudget,
  resolveEvolutionObjective,
  type ResolvedEvolutionChild,
} from "./evolution.js";
import { evaluateGate } from "./gate.js";
import { describeCheck, gradeTask, gradingIsCurrent } from "./grader.js";
import { blockingMechanicalFailures, formatMechanicalFailures, runMechanicalChecks } from "./mechanical.js";
import { EvalJobManager, type EvalJobContext, type EvalJobResultRef } from "./jobs.js";
import { EvalStore, isSafeEvalId } from "./store.js";
import { DiscoveryStore } from "./discovery-store.js";
import {
  DiscoveryEngine,
  type DiscoveryAcceptResult,
  type DiscoveryAutoCycleInfo,
  type DiscoveryIngestResult,
  type DiscoveryReviewInput,
} from "./discovery-engine.js";
import { authorizeScenarioDiscovery } from "../scenarios/policy.js";
import { VersionService } from "./version-service.js";
import {
  computeHoldoutIndependent,
  evaluationPackApprovalValid,
  evaluationPackDigest,
  suiteIntegrityIssue,
} from "./suite-integrity.js";
import { workspaceIdFor } from "../skills/dirs.js";

export interface EvalJobAutomationContext {
  ledger: AutomationBudgetLedger;
  attemptId: string;
  scenarioId: string;
  step: AutomationStep;
  ordinal: number;
  operationKey: string;
  /** Attempt revision captured at registration; persisted on the job for completion validation. */
  attemptRevision?: number;
  quick?: boolean;
  signal?: AbortSignal;
}

export interface EvalJobEnqueueOptions {
  /** Pre-allocated job id persisted with the attempt/receipt at registration. */
  jobId?: string;
  /** Wrap the job runner in an automation budget context (A02/A03). */
  automation?: EvalJobAutomationContext;
}

export interface EvalRunAsyncOptions extends EvalJobEnqueueOptions {
  baseline?: "update" | "if-missing" | "skip";
}

export interface EvalJobAutomationApproval {
  proposal: EvalProposal | null;
  eligible: boolean;
  issue?: string;
  reasonCode?: AutomationReasonCode;
}

export interface EvalJobAutomationEnvironment {
  scenarioExists: boolean;
  model: string | null;
  environmentDigest: string | null;
  gradingVersion: number;
  taskRevision: number | null;
  workspace: string;
}

export interface EvalCenterKernel {
  workspace: string;
  agentHome: string;
  defaultModel: string | null;
  runIsolated(input: KernelIsolatedRunInput): Promise<KernelIsolatedRunResult>;
  /** Names of skills disabled in runtime settings; part of the effective eval environment. */
  disabledSkillNames?: () => string[];
}

export interface EvalCenterOptions {
  kernel: EvalCenterKernel;
  store: EvalStore;
  reloadLiveSessions: () => Promise<void>;
  /** Scenario store used by scenario-bound suites and promotions (ADR-013). */
  scenarios?: ScenarioStore;
  /** Rebuild idle live sessions of a scenario after its config changes (ADR-013). */
  refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
  /** Effective model ref for an eval run: scenario.model ?? current runtime default. */
  resolveModel?: (scenario: Scenario | null) => string | null;
  /** Model ref for chain analysis / single-candidate reflection (defaults to resolveModel). */
  resolveAnalysisModel?: (scenario: Scenario | null) => string | null;
  /** Clock hook (tests). */
  now?: () => number;
  /** D02 discovery tuning (defaults: 7-day rolling window; quota comes from scenario policy). */
  discoveryWindowMs?: number;
  /** D03 hook invoked after an authorized auto cycle is link-committed (runtime starts A03 policy attempt). */
  onDiscoveryAutoCycleCreated?: (cycle: EvalCycle, info: DiscoveryAutoCycleInfo) => void;
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function formatEvolutionCandidateRef(candidate: {
  kind: EvalCandidateKind;
  target: EvalCandidateTarget;
  name?: string;
}): string {
  return `${candidate.kind === "skill" ? "技能" : "提示词"} ${candidate.target}${candidate.name ? `「${candidate.name}」` : ""}`;
}

function evolutionStatusText(status: EvolutionRun["status"]): string {
  if (status === "completed") return "完成";
  if (status === "cancelled") return "已取消";
  if (status === "paused") return "已暂停（待复查）";
  return "失败";
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function isSafeRelativePath(rel: string): boolean {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 400) return false;
  if (rel.includes("\0")) return false;
  if (path.isAbsolute(rel)) return false;
  const segments = rel.split(/[\\/]/);
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  return true;
}

function validateTaskChecks(taskId: string, checks: EvalCheck[]): void {
  for (const check of checks) {
    if (check.type === "regex") {
      try {
        new RegExp(check.pattern, check.flags);
      } catch (err) {
        throw new RuntimeError("INVALID_COMMAND", `任务 ${taskId} 的正则无效：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

export function validateSuiteInput(input: EvalSuiteInput): void {
  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (seen.has(task.id)) throw new RuntimeError("INVALID_COMMAND", `任务 id 重复：${task.id}`);
    seen.add(task.id);
    validateTaskChecks(task.id, task.checks);
    for (const expectation of task.expectations ?? []) {
      validateTaskChecks(task.id, [expectation.check]);
    }
    if (task.files) {
      for (const rel of Object.keys(task.files)) {
        if (!isSafeRelativePath(rel)) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的文件路径不合法：${rel}`);
      }
    }
    if (task.mcpReplay) {
      if (task.mcpReplay.length > 50) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的离线回放条目不能超过 50 个`);
      for (const replay of task.mcpReplay) {
        if (!EVAL_MCP_REPLAY_TOOL_PATTERN.test(replay.tool)) {
          throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的离线回放工具名不合法：${replay.tool}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Candidate target slots (Phase 1)
// ---------------------------------------------------------------------------

const PROMPT_CANDIDATE_TARGETS: ReadonlySet<EvalCandidateTarget> = new Set([
  "scenario_prompt",
  "scenario_system_prompt",
  "global_prompt",
]);

export interface ResolvedEvalCandidate {
  kind: EvalCandidateKind;
  target: EvalCandidateTarget;
  name: string;
  content: string;
}

export function resolveCandidateTarget(
  suite: Pick<EvalSuite, "scenarioId">,
  candidate: Pick<EvalCandidate, "kind" | "target" | "content"> & { name?: string },
): ResolvedEvalCandidate {
  const target = candidate.target;
  const bound = Boolean(suite.scenarioId);
  const isScenarioTarget = target.startsWith("scenario_");
  if (bound && !isScenarioTarget) {
    throw new RuntimeError("INVALID_COMMAND", "场景任务集的候选只能使用场景目标（scenario_*）");
  }
  if (!bound && isScenarioTarget) {
    throw new RuntimeError("INVALID_COMMAND", "全局任务集的候选不能使用场景目标（scenario_*）");
  }
  const isPromptTarget = PROMPT_CANDIDATE_TARGETS.has(target);
  if (isPromptTarget && candidate.kind !== "prompt") {
    throw new RuntimeError("INVALID_COMMAND", "提示词目标只能用于 prompt 类型候选");
  }
  if (!isPromptTarget && candidate.kind !== "skill") {
    throw new RuntimeError("INVALID_COMMAND", "技能目标只能用于 skill 类型候选");
  }
  const rawName = candidate.name?.trim() ?? "";
  if (target !== "scenario_system_prompt" && !rawName) {
    throw new RuntimeError("INVALID_COMMAND", "候选名称不能为空");
  }
  const name = target === "scenario_system_prompt" ? rawName || "system-prompt" : rawName;
  if (!EVAL_NAME_PATTERN.test(name) || name.includes("..")) {
    throw new RuntimeError("INVALID_COMMAND", `候选名称不合法：${name}`);
  }
  if (target === "scenario_system_prompt" && candidate.content.length > 8000) {
    throw new RuntimeError("INVALID_COMMAND", "场景 systemPrompt 候选内容不能超过 8000 字符");
  }
  return { kind: candidate.kind, target, name, content: candidate.content };
}

function composeTaskPrompt(task: EvalTask): string {
  const target = task.skill
    ? task.prompt.startsWith("/skill:")
      ? task.prompt
      : `/skill:${task.skill} ${task.prompt}`
    : task.prompt;
  if (!task.context || task.context.length === 0) return target;
  const lines = task.context.map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.text}`);
  return `以下是之前的对话上下文：\n${lines.join("\n")}\n\n当前请求：\n${target}`;
}

function filterReplayEntries(entries: EvalMcpReplay[] | undefined, includeCallIds?: string[]): EvalMcpReplay[] | undefined {
  if (!entries || entries.length === 0) return undefined;
  if (!includeCallIds) return entries;
  const wanted = new Set(includeCallIds);
  const filtered = entries.filter((entry) => entry.callId !== undefined && wanted.has(entry.callId));
  return filtered.length > 0 ? filtered : undefined;
}

function captureMcpReplay(toolCalls: KernelIsolatedRunResult["toolCalls"]): EvalMcpReplay[] {
  const out: EvalMcpReplay[] = [];
  for (const call of toolCalls) {
    if (!call.name.startsWith("mcp__") || call.verifiedResult === false) continue;
    out.push({
      tool: call.name,
      ...(call.args !== undefined ? { args: call.args } : {}),
      result: call.content,
      ...(call.isError ? { isError: true } : {}),
    });
  }
  return out;
}

function addReplayStats(target: EvalReplayStats, stats: EvalReplayStats): void {
  target.calls += stats.calls;
  target.exact += stats.exact;
  target.noArgs += stats.noArgs;
  target.fallback += stats.fallback;
  target.misses += stats.misses;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function errorText(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : typeof e.stderr === "string" ? e.stderr : "";
    if (stderr.trim()) return stderr.trim().split("\n").slice(-3).join(" | ");
    if (typeof e.message === "string") return e.message;
  }
  return String(err);
}

/** Mixed findings only produce an MCP advice record when the structured advice targets MCP config. */
function isMcpAdvice(advice: AnalysisLlmAdvice): boolean {
  if (advice.layer === "server" || advice.layer === "tool" || advice.layer === "permission") return true;
  if (advice.server || advice.tool) return true;
  const patch = advice.configPatch;
  if (patch && typeof patch === "object" && !Array.isArray(patch)) {
    const keys = Object.keys(patch as Record<string, unknown>);
    if (keys.some((key) => key === "mcpServers" || key === "permissions")) return true;
  }
  return false;
}

interface EvolutionEnvironmentSnapshot {
  dir: string;
  skillsDir: string;
  digest: string;
  model: string | null;
  scenario: Scenario | null;
  scenarioPrompts: Array<{ name: string; content: string }>;
  globalPrompts: Array<{ name: string; content: string }>;
  skills: SkillPromptContent[];
  disabledSkills: string[];
}

export class EvalCenter {
  private readonly discovery: DiscoveryEngine;
  private readonly kernel: EvalCenterKernel;
  private readonly store: EvalStore;
  private readonly reloadLiveSessions: () => Promise<void>;
  private readonly scenarios?: ScenarioStore;
  private readonly refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
  private readonly resolveModel: (scenario: Scenario | null) => string | null;
  private readonly resolveAnalysisModel: (scenario: Scenario | null) => string | null;
  private readonly nowFn: () => number;
  private readonly advice: EvalAdviceManager;
  private readonly jobs: EvalJobManager;
  readonly versions: VersionService;

  constructor(options: EvalCenterOptions) {
    this.kernel = options.kernel;
    this.store = options.store;
    this.reloadLiveSessions = options.reloadLiveSessions;
    this.scenarios = options.scenarios;
    this.refreshScenarioSessions = options.refreshScenarioSessions;
    this.resolveModel = options.resolveModel ?? ((scenario) => scenario?.model ?? null);
    this.resolveAnalysisModel = options.resolveAnalysisModel ?? this.resolveModel;
    this.nowFn = options.now ?? (() => Date.now());
    this.versions = new VersionService({
      agentHome: options.kernel.agentHome,
      workspace: options.kernel.workspace,
      workspaceId: workspaceIdFor(options.kernel.workspace),
      scenarios: options.scenarios ?? new ScenarioStore({ agentHome: options.kernel.agentHome, now: () => this.now() }),
      evalStore: options.store,
      now: () => this.now(),
      reloadLiveSessions: options.reloadLiveSessions,
      ...(options.refreshScenarioSessions ? { refreshScenarioSessions: options.refreshScenarioSessions } : {}),
    });
    this.advice = new EvalAdviceManager({
      store: options.store,
      scenarios: options.scenarios,
      refreshScenarioSessions: options.refreshScenarioSessions,
    });
    this.jobs = new EvalJobManager(options.store, { now: () => this.now() });
    this.discovery = new DiscoveryEngine({
      store: new DiscoveryStore({ rootDir: path.join(this.store.root, "discovery") }),
      workspaceId: workspaceIdFor(this.kernel.workspace),
      now: () => this.now(),
      authorizeDiscovery: (scenarioId, request) =>
        authorizeScenarioDiscovery(this.scenarios?.get(scenarioId), request),
      scenarioPolicyMeta: (scenarioId) => {
        const scenario = this.scenarios?.get(scenarioId);
        return scenario ? { mode: scenario.policy.mode, policyRevision: scenario.policy.policyRevision } : null;
      },
      ...(options.onDiscoveryAutoCycleCreated ? { onAutoCycleCreated: options.onDiscoveryAutoCycleCreated } : {}),
      scenarioExists: (scenarioId) => Boolean(this.scenarios?.get(scenarioId)),
      createCycle: (input, evidence, plannedCycleId) => this.createCycle(input, evidence, { id: plannedCycleId }),
      getCycle: (cycleId) => this.store.getCycle(cycleId),
      ...(options.discoveryWindowMs !== undefined ? { windowMs: options.discoveryWindowMs } : {}),
    });
    this.reconcileInterruptedState();
    try {
      this.discovery.recoverOnStartup();
    } catch {
      // Corrupt discovery records must not prevent the app from starting or swallow chat sessions;
      // automatic discovery writes fail closed and only a sanitized counter is recorded.
      this.discovery.recordError("discovery_recovery");
    }
    try {
      this.versions.recoverOnStartup();
    } catch {
      // Corrupt version records fail closed at versioned writes; startup itself stays available for manual recovery.
    }
  }

  /**
   * Startup recovery: restore state left behind by a previous process. All persisted jobs have
   * already been marked failed by EvalJobManager, so no runner from the old process is alive.
   * Recovery is idempotent — a second EvalCenter over the same store writes nothing.
   */
  private reconcileInterruptedState(): void {
    this.reconcileInterruptedEvolutions();
    // Clear stale candidate-generation stage markers that no live job owns.
    const activeCandidateCycles = new Set(
      this.jobs
        .list()
        .filter((job) => (job.status === "queued" || job.status === "running") && job.kind === "cycle_candidate")
        .map((job) => job.targetId),
    );
    const busyDiagnosisIds = new Set<string>();
    for (const cycleId of activeCandidateCycles) {
      const diagnosisId = this.store.getCycle(cycleId)?.diagnosisId;
      if (diagnosisId) busyDiagnosisIds.add(diagnosisId);
    }
    for (const diagnosis of this.store.listDiagnoses()) {
      if (!diagnosis.generationStage || busyDiagnosisIds.has(diagnosis.id)) continue;
      const cleared: EvalDiagnosis = { ...diagnosis };
      delete cleared.generationStage;
      this.store.saveDiagnosis(cleared);
    }
    // Restore cycles whose analysis was interrupted, then drop stale analysis operation markers.
    const activeAnalyzeCycles = new Set(
      this.jobs
        .list()
        .filter((job) => (job.status === "queued" || job.status === "running") && job.kind === "cycle_analyze")
        .map((job) => job.targetId),
    );
    for (const cycle of this.store.listCycles()) {
      if (cycle.status === "analyzing" && !activeAnalyzeCycles.has(cycle.id)) {
        const status = this.cycleStatusAfterAnalysis(cycle);
        this.updateCycle(
          cycle.id,
          { status, analysisOperationId: undefined },
          {
            kind: "analysis.interrupted",
            actor: "system",
            message: "链路分析未完成（服务端重启或作业中断），已恢复循环状态",
          },
        );
      } else if (cycle.analysisOperationId && cycle.status !== "analyzing") {
        this.updateCycle(cycle.id, { analysisOperationId: undefined });
      }
    }
  }

  /**
   * Evolutions persisted as queued/running belong to a previous process (the in-memory runner
   * cannot survive a restart). Mark them failed with an explicit stage-free record so the UI
   * never shows a dead run as eternally active; candidates checkpointed before the crash stay
   * available for explicit resume. A terminal evolution left with a stale stage or evaluating
   * marker is cleaned without changing its status or adding events.
   */
  private reconcileInterruptedEvolutions(): void {
    for (const evolution of this.store.listEvolutions()) {
      const interrupted = evolution.status === "queued" || evolution.status === "running";
      const staleMarkers = Boolean(evolution.stage) || evolution.candidates.some((c) => c.evaluating);
      if (!interrupted && !staleMarkers) continue;
      const now = this.now();
      const candidates = evolution.candidates.map((c) => {
        if (!c.evaluating) return c;
        const { evaluating: _evaluating, ...rest } = c;
        return rest as EvolutionCandidate;
      });
      if (!interrupted) {
        const cleaned: EvolutionRun = { ...evolution, candidates };
        delete cleaned.stage;
        this.store.saveEvolution(cleaned);
        continue;
      }
      const message = "服务端重启或上次进程中断，演化未完成";
      const event: EvolutionEvent = {
        id: genId("evt"),
        ts: now,
        phase: "finalizing",
        message: `演化中断：${message}（候选 ${candidates.length} 个，可行 ${candidates.filter((c) => c.feasible).length} 个）`,
      };
      const events = [...(evolution.events ?? []), event].slice(-200);
      const updated: EvolutionRun = {
        ...evolution,
        candidates,
        status: "failed",
        stopReason: "failed",
        error: message,
        finishedAt: now,
        events,
      };
      delete updated.stage;
      this.store.saveEvolution(updated);
      this.attachEvolutionToCycle(updated, {
        kind: "evolution.finished",
        actor: "system",
        message: `演化失败（failed）：${message}；候选 ${updated.candidates.length} 个，可行 ${updated.candidates.filter((c) => c.feasible).length} 个`,
      });
    }
  }

  private now(): number {
    return this.nowFn();
  }

  private requireScenario(id: string): Scenario {
    const scenario = this.scenarios?.get(id) ?? null;
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    return scenario;
  }

  private scenarioPrompts(scenarioId: string): Array<{ name: string; content: string }> {
    return this.scenarios ? this.scenarios.listPrompts(scenarioId) : [];
  }

  /** Current skill contents visible to the scenario / global suite, used by reflection and evolution prompts. */
  private skillContentsFor(scenario: Scenario | null): SkillPromptContent[] {
    const result: SkillPromptContent[] = [];
    const seen = new Set<string>();
    const disabled = new Set(this.kernel.disabledSkillNames?.() ?? []);
    const allowed = scenario && scenario.skills !== null ? new Set(scenario.skills) : null;
    const loadDir = (dir: string, scope: SkillPromptContent["scope"]) => {
      if (!existsSync(dir)) return;
      let names: string[] = [];
      try {
        names = readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (seen.has(name) || disabled.has(name) || (allowed && !allowed.has(name))) continue;
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(name) || name.includes("..")) continue;
        const file = path.join(dir, name, "SKILL.md");
        if (!existsSync(file)) continue;
        try {
          const content = readFileSync(file, "utf8").trim();
          if (!content) continue;
          seen.add(name);
          result.push({ name, scope, content });
        } catch {
          // skip unreadable skill
        }
      }
    };
    if (scenario && this.scenarios) loadDir(this.scenarios.skillDir(scenario.id), "scenario");
    loadDir(this.store.skillsDir, "project");
    loadDir(path.join(this.kernel.agentHome, "agent", "skills"), "user");
    return result;
  }

  /** Content digest of a whole skill directory (SKILL.md plus scripts/references and any other resource files). */
  private digestSkillDirectory(dir: string | null): string {
    if (!dir || !existsSync(dir)) return "missing";
    const hash = crypto.createHash("sha256");
    const files: string[] = [];
    let unreadable: string | null = null;
    const walk = (abs: string, rel: string) => {
      let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch (err) {
        unreadable = `${rel || "."}：${err instanceof Error ? err.message : String(err)}`;
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const childAbs = path.join(abs, entry.name);
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(childAbs, childRel);
        else if (entry.isFile()) files.push(childRel);
      }
    };
    walk(dir, "");
    if (unreadable) {
      throw new RuntimeError("INVALID_STATE", `无法读取技能目录内容（${unreadable}），无法校验评测环境`);
    }
    for (const rel of files) {
      try {
        hash.update(rel);
        hash.update("\0");
        hash.update(readFileSync(path.join(dir, rel)));
        hash.update("\0");
      } catch (err) {
        throw new RuntimeError(
          "INVALID_STATE",
          `无法读取技能文件 ${rel}：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return hash.digest("hex");
  }

  private disabledSkillNamesSnapshot(): string[] {
    return [...new Set(this.kernel.disabledSkillNames?.() ?? [])].sort();
  }

  // -------------------------------------------------------------------------
  // Suites
  // -------------------------------------------------------------------------

  listSuites(): EvalSuite[] {
    return this.store.listSuites();
  }

  private requireSuite(id: string): EvalSuite {
    const suite = this.store.getSuite(id);
    if (!suite) throw new RuntimeError("NOT_FOUND", `任务集不存在：${id}`);
    return suite;
  }

  getSuite(id: string): EvalSuite {
    return this.requireSuite(id);
  }

  createSuite(input: EvalSuiteInput): EvalSuite {
    validateSuiteInput(input);
    const scenarioId = input.scenarioId ?? null;
    if (scenarioId) this.requireScenario(scenarioId);
    if (this.store.getSuite(input.id)) {
      throw new RuntimeError("INVALID_COMMAND", `任务集已存在：${input.id}`);
    }
    const now = this.now();
    const suite: EvalSuite = {
      id: input.id,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      passThreshold: input.passThreshold ?? 1,
      ...(scenarioId ? { scenarioId } : {}),
      ...(input.evaluationPack
        ? {
            evaluationPack: {
              ref: input.evaluationPack.ref ?? input.id,
              version: input.evaluationPack.version,
              reviewedBy: input.evaluationPack.reviewedBy,
              contentDigest: evaluationPackDigest(scenarioId, input.tasks),
            },
          }
        : {}),
      ...(() => {
        const computed = computeHoldoutIndependent(input.tasks);
        return computed !== undefined ? { holdoutIndependent: computed } : {};
      })(),
      tasks: input.tasks,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSuite(suite);
    return suite;
  }

  /** Monotonic suite revision: every mutation changes updatedAt even within the same millisecond. */
  private nextRevision(previous: number): number {
    const now = this.now();
    return now > previous ? now : previous + 1;
  }

  private assertCriteria(suite: EvalSuite): void {
    const integrityIssue = suiteIntegrityIssue(suite);
    if (integrityIssue) throw new RuntimeError("INVALID_STATE", integrityIssue);
    const precheck = precheckEvalSuite(suite);
    if (precheck.status === "invalid") {
      throw new RuntimeError(
        "INVALID_STATE",
        `评分预检未通过：${precheck.issues.map((issue) => `[${issue.code}] ${issue.message}`).join("；")}`,
      );
    }
    const issue = evalCriteriaIssue(suite);
    if (issue) throw new RuntimeError("INVALID_STATE", issue);
  }

  /** Automation preflight (eligible / needs_review / invalid) for a stored suite. */
  precheckSuite(suiteId: string): EvalPrecheckResult {
    return precheckEvalSuite(this.requireSuite(suiteId));
  }

  /** Read-only environment facts for the automation decision snapshot (A03). */
  automationEnvironment(scenarioId: string, suiteId?: string | null): EvalJobAutomationEnvironment {
    const scenario = this.scenarios?.get(scenarioId) ?? null;
    const suite = suiteId ? this.store.getSuite(suiteId) : null;
    let environmentDigest: string | null = null;
    let model: string | null = null;
    if (scenario) {
      try {
        environmentDigest = this.environmentDigest(scenario);
      } catch {
        environmentDigest = null;
      }
      model = this.resolveModel(scenario) ?? this.kernel.defaultModel ?? null;
    }
    return {
      scenarioExists: Boolean(scenario),
      model,
      environmentDigest,
      gradingVersion: EVAL_GRADING_VERSION,
      taskRevision: suite?.updatedAt ?? null,
      workspace: this.store.workspace,
    };
  }

  /** Read-only approval eligibility facts for automation decide(); never approves or writes. */
  automationApproval(proposalId: string): EvalJobAutomationApproval {
    const proposal = this.store.getProposal(proposalId);
    if (!proposal) return { proposal: null, eligible: false, issue: `提案不存在：${proposalId}`, reasonCode: "evidence_missing" };
    if (proposal.status === "promoted") {
      return { proposal, eligible: false, issue: "提案已晋升过", reasonCode: "already_promoted" };
    }
    if (proposal.status === "rejected") {
      return { proposal, eligible: false, issue: "提案已驳回", reasonCode: "evidence_missing" };
    }
    if (proposal.status === "checks_failed") {
      return { proposal, eligible: false, issue: "提案未通过机械检查", reasonCode: "mechanical_failed" };
    }
    if (proposal.status !== "passed" || proposal.gatePassed !== true || !proposal.evalRunId) {
      return {
        proposal,
        eligible: false,
        issue: "提案未通过评测门禁或缺少完整评测记录",
        reasonCode: proposal.status === "draft" ? "evidence_missing" : "quality_failure",
      };
    }
    try {
      const suite = this.requireSuite(proposal.suiteId);
      const issue = this.proposalApprovalIssue(proposal, suite);
      if (issue) {
        const code = classifyApprovalIssueReasonCodes(issue)[0] ?? "evidence_missing";
        return { proposal, eligible: false, issue, reasonCode: code };
      }
      const cycle = this.cycleForSuite(suite.id);
      if (cycle && (cycle.status === "archived" || cycle.status === "abandoned")) {
        return { proposal, eligible: false, issue: "改进循环已归档或放弃，无法晋升", reasonCode: "cycle_inactive" };
      }
      return { proposal, eligible: true };
    } catch (err) {
      return { proposal, eligible: false, issue: errorText(err), reasonCode: "evidence_missing" };
    }
  }

  /** Owning cycle of a task suite, exposed read-only for runtime automation guards. */
  ownerCycleForSuite(suiteId: string): EvalCycle | null {
    return this.cycleForSuite(suiteId);
  }

  private computeEnvironmentDigest(
    scenario: Scenario | null,
    scenarioPrompts: Array<{ name: string; content: string }>,
    globalPrompts: Array<{ name: string; content: string }>,
    skills: SkillPromptContent[],
    model: string | null,
    skillResources: Array<{ name: string; scope: string; digest: string }>,
    disabledSkills: string[],
  ): string {
    const rollbackEpoch = this.versions ? this.versions.rollbackEpochForScenario(scenario?.id ?? null) : 0;
    const environment = {
      digestVersion: 2,
      model,
      system: this.buildPromptAppend(null, scenario, { scenarioPrompts, globalPrompts }),
      skills,
      skillResources,
      disabledSkills,
      whitelist: scenario?.skills,
      servers: scenario?.mcpServers,
      permissions: scenario?.permissions,
      ...(rollbackEpoch > 0 ? { rollbackEpoch } : {}),
    };
    return crypto.createHash("sha256").update(JSON.stringify(environment)).digest("hex");
  }

  private environmentDigest(scenario: Scenario | null, snapshot?: EvolutionEnvironmentSnapshot | null): string {
    if (snapshot) return snapshot.digest;
    const skills = this.skillContentsFor(scenario);
    return this.computeEnvironmentDigest(
      scenario,
      scenario ? this.scenarioPrompts(scenario.id) : [],
      this.store.listActivePrompts(),
      skills,
      (scenario && this.resolveModel(scenario)) || this.kernel.defaultModel,
      skills.map((skill) => ({
        name: skill.name,
        scope: skill.scope,
        digest: this.digestSkillDirectory(this.snapshotSkillPath(skill, scenario, skill.name)),
      })),
      this.disabledSkillNamesSnapshot(),
    );
  }

  private snapshotSkillPath(skill: SkillPromptContent, scenario: Scenario | null, name: string): string | null {
    if (skill.scope === "scenario" && scenario && this.scenarios) return path.join(this.scenarios.skillDir(scenario.id), name);
    if (skill.scope === "project") return path.join(this.store.skillsDir, name);
    if (skill.scope === "user") return path.join(this.kernel.agentHome, "agent", "skills", name);
    return null;
  }

  private loadEvolutionSnapshot(id: string): EvolutionEnvironmentSnapshot | null {
    if (!isSafeEvalId(id)) return null;
    const dir = path.join(this.store.snapshotsDir, id);
    const file = path.join(dir, "snapshot.json");
    if (!existsSync(file)) return null;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<EvolutionEnvironmentSnapshot> & { version?: number };
      if (raw.version !== 2 || typeof raw.digest !== "string" || !Array.isArray(raw.skills) ||
        !Array.isArray(raw.scenarioPrompts) || !Array.isArray(raw.globalPrompts) ||
        !Array.isArray(raw.disabledSkills)) return null;
      return {
        dir,
        skillsDir: path.join(dir, "skills"),
        digest: raw.digest,
        model: raw.model ?? null,
        scenario: raw.scenario ?? null,
        scenarioPrompts: raw.scenarioPrompts,
        globalPrompts: raw.globalPrompts,
        skills: raw.skills,
        disabledSkills: raw.disabledSkills,
      };
    } catch {
      return null;
    }
  }

  /** Freeze live scenario resources once per evolution; resume always reuses the persisted copy. */
  private captureEvolutionSnapshot(id: string, liveScenario: Scenario | null): EvolutionEnvironmentSnapshot {
    const existing = this.loadEvolutionSnapshot(id);
    if (existing) return existing;
    const dir = path.join(this.store.snapshotsDir, id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const scenario = liveScenario ? JSON.parse(JSON.stringify(liveScenario)) as Scenario : null;
    const scenarioPrompts = liveScenario ? this.scenarioPrompts(liveScenario.id) : [];
    const globalPrompts = this.store.listActivePrompts();
    const skills = this.skillContentsFor(liveScenario);
    const model = (liveScenario && this.resolveModel(liveScenario)) || this.kernel.defaultModel;
    const skillsDir = path.join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    for (const skill of skills) {
      const source = this.snapshotSkillPath(skill, liveScenario, skill.name);
      if (source && existsSync(source)) cpSync(source, path.join(skillsDir, skill.name), { recursive: true });
    }
    const disabledSkills = this.disabledSkillNamesSnapshot();
    // Digest is computed from the frozen copies actually used by the sandbox, not live paths.
    const skillResources = skills.map((skill) => ({
      name: skill.name,
      scope: skill.scope,
      digest: this.digestSkillDirectory(path.join(skillsDir, skill.name)),
    }));
    const digest = this.computeEnvironmentDigest(
      scenario,
      scenarioPrompts,
      globalPrompts,
      skills,
      model,
      skillResources,
      disabledSkills,
    );
    const payload = { version: 2, digest, model, scenario, scenarioPrompts, globalPrompts, skills, disabledSkills };
    writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify(payload, null, 2), "utf8");
    return { dir, skillsDir, digest, model, scenario, scenarioPrompts, globalPrompts, skills, disabledSkills };
  }

  private snapshotDisabledSkillsMatch(snapshot: EvolutionEnvironmentSnapshot): boolean {
    const current = this.disabledSkillNamesSnapshot();
    return current.length === snapshot.disabledSkills.length && current.every((name, index) => name === snapshot.disabledSkills[index]);
  }

  private baselineModeOf(run: EvalRun): "recorded" | "baseline_mock" {
    return run.mcpMock ? "baseline_mock" : "recorded";
  }

  /** Locked working baseline for a suite in the given eval mode; null when absent or stale. */
  private lockedBaseline(suite: EvalSuite, mcpMock = false): EvalRun | null {
    const cycle = this.cycleForSuite(suite.id);
    const mode = mcpMock ? "baseline_mock" : "recorded";
    const id = cycle?.workingBaselineRunIds?.[mode];
    const run = id ? this.store.getRun(id) : null;
    if (!run) return null;
    if (this.baselineModeOf(run) !== mode) return null;
    return this.canReuseBaseline(run, suite) ? run : null;
  }

  private canReuseBaseline(run: EvalRun, suite: EvalSuite): boolean {
    return !this.baselineStaleReason(run, suite);
  }

  /** Why a stored baseline can no longer be compared against the current suite; undefined when reusable. */
  private baselineStaleReason(run: EvalRun, suite: EvalSuite): string | undefined {
    if (run.candidate || run.suiteId !== suite.id) return "基线记录与当前任务集不匹配";
    const error = this.baselineError(run);
    if (error) return error;
    if (run.suiteUpdatedAt !== suite.updatedAt) return "任务集已变更";
    if (!gradingIsCurrent(run)) return "评分规则已更新";
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    let currentDigest: string;
    try {
      currentDigest = this.environmentDigest(scenario);
    } catch (err) {
      // Cannot read the effective skill environment reliably: refuse to reuse the baseline.
      return errorText(err);
    }
    if (run.environmentDigest !== currentDigest) return "场景配置、提示词、技能或模型环境已变更";
    return undefined;
  }

  private baselineError(baseline: EvalRun): string | undefined {
    if (baseline.status !== "completed") return `基线运行失败：${baseline.error ?? baseline.status}`;
    const failed = baseline.results.find(result => result.error);
    if (failed) return `基线任务 ${failed.taskId} 运行失败：${failed.error}`;
  }

  /**
   * Editable target tasks: split=target, or legacy tasks without a split (manual flow tasks).
   * Regression and holdout tasks never become generation targets; MCP rootCause is not editable.
   */
  private editableTargets(suite: EvalSuite): EvalTask[] {
    return suite.tasks.filter(
      (task) => task.rootCause !== "mcp" && task.split !== "regression" && task.split !== "holdout",
    );
  }

  /**
   * True only when the run contains a scored result for every editable target task and all are
   * full score. A single-task quick baseline can therefore never prove the whole suite saturated.
   */
  private targetSaturated(baseline: EvalRun, suite: EvalSuite): boolean {
    const targets = this.editableTargets(suite);
    if (targets.length === 0) return false;
    return targets.every((task) => {
      const result = baseline.results.find((r) => r.taskId === task.id);
      return Boolean(result) && result!.outcome !== "run_error" && !result!.error && result!.score === 1;
    });
  }

  /**
   * True when the two latest distinct, error-free candidate runs made no target improvement
   * over the baseline and failed the same target check that the baseline also failed.
   * `runIds` must be chronological (oldest first); execution errors are filtered out.
   * Two zero scores alone are never enough: the same failed check must repeat.
   */
  private repeatedTargetFailure(baseline: EvalRun, suite: EvalSuite, runIds: Array<string | undefined>): boolean {
    const targets = this.editableTargets(suite);
    const visibleIds = new Set(suite.tasks.filter(task => task.split !== "holdout").map(task => task.id));
    const contents = new Set<string>();
    const clean: EvalRun[] = [];
    for (const id of runIds) {
      const run = id ? this.store.getRun(id) : null;
      if (!run?.candidateContent || run.status !== "completed") continue;
      const content = run.candidateContent.trim();
      if (contents.has(content)) continue;
      if (run.results.some(result => visibleIds.has(result.taskId) && (result.error || result.outcome === "run_error"))) continue;
      contents.add(content);
      clean.push(run);
    }
    const pair = clean.slice(-2);
    if (pair.length < 2) return false;
    const sharedFailures = pair.map((run) => {
      const failures: string[] = [];
      for (const task of targets) {
        const base = baseline.results.find(result => result.taskId === task.id);
        const result = run.results.find(r => r.taskId === task.id);
        if (!base || !result || result.score > base.score) return null;
        result.checks.forEach((check, index) => {
          // Pending-review checks are not deterministic failures; two zero scores alone
          // (e.g. one failed check and one pending review) are not proof of a bad task.
          if (check.status === "needs_review") return;
          const baseCheck = base.checks[index];
          if (!check.passed && baseCheck?.passed === false && baseCheck.status !== "needs_review") {
            failures.push(`${task.id}:${index}`);
          }
        });
      }
      return failures.length > 0 ? failures : null;
    });
    const [first, second] = sharedFailures;
    return Boolean(first && second && second.some(failure => first.includes(failure)));
  }

  private isSuiteRevisionFresh(run: EvalRun | null | undefined, suite: EvalSuite): boolean {
    if (!run || run.candidate || run.status !== "completed" || run.suiteId !== suite.id) return false;
    return run.suiteUpdatedAt === suite.updatedAt && gradingIsCurrent(run);
  }

  updateSuite(id: string, input: EvalSuiteInput): EvalSuite {
    if (input.id !== id) throw new RuntimeError("INVALID_COMMAND", "请求体 id 与路径不一致");
    const existing = this.requireSuite(id);
    this.assertSuiteCycleActive(id, "修改任务集");
    validateSuiteInput(input);
    const scenarioId = input.scenarioId ?? null;
    if (existing.cycleId && scenarioId !== (existing.scenarioId ?? null)) {
      throw new RuntimeError("INVALID_COMMAND", "改进循环的任务集不能更换绑定场景");
    }
    if (scenarioId) this.requireScenario(scenarioId);
    // Same calibration rule as task confirmation: a changed task must not re-introduce
    // witnesses that fail against its checks (unchanged diagnosis drafts stay saveable).
    for (const task of input.tasks) {
      const previous = existing.tasks.find((t) => t.id === task.id);
      const unchanged =
        previous && isDeepStrictEqual(previous.checks, task.checks) && isDeepStrictEqual(previous.calibration, task.calibration);
      if (unchanged) continue;
      const calibrationIssue = evalCalibrationIssue(task);
      if (calibrationIssue) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id}：${calibrationIssue}`);
    }
    const suite: EvalSuite = {
      ...existing,
      id: input.id,
      name: input.name,
      description: input.description || undefined,
      passThreshold: input.passThreshold ?? 1,
      tasks: input.tasks,
      updatedAt: this.nextRevision(existing.updatedAt),
    };
    if (!suite.description) delete suite.description;
    if (scenarioId) suite.scenarioId = scenarioId;
    else delete suite.scenarioId;
    // An edit never signs its own contents, even when the caller echoes approval metadata.
    return this.saveSuiteEdit(suite);
  }

  private saveSuiteEdit(suite: EvalSuite): EvalSuite {
    if (suite.evaluationPack && !evaluationPackApprovalValid(suite)) {
      suite.retiredPackVersions = [...(suite.retiredPackVersions ?? []), suite.evaluationPack.version];
      delete suite.evaluationPack;
    }
    const independent = computeHoldoutIndependent(suite.tasks);
    if (independent === undefined) delete suite.holdoutIndependent;
    else suite.holdoutIndependent = independent;
    this.store.saveSuite(suite);
    return suite;
  }

  reviewEvaluationPack(id: string, input: ReviewEvaluationPackInput): EvalSuite {
    const suite = this.requireSuite(id);
    this.assertSuiteCycleActive(id, "审核评测包");
    if (input.expectedUpdatedAt !== suite.updatedAt) {
      throw new RuntimeError("INVALID_STATE", "任务集已变更，请刷新后重新审核");
    }
    const version = input.version.trim();
    const reviewedBy = input.reviewedBy.trim();
    if (!version || !reviewedBy || suite.retiredPackVersions?.includes(version) || suite.evaluationPack?.version === version) {
      throw new RuntimeError("INVALID_COMMAND", "重新审核需要未使用的新版本号和审核人");
    }
    if (!suite.tasks.some(t => t.split === "regression") || !suite.tasks.some(t => t.split === "holdout") ||
        computeHoldoutIndependent(suite.tasks) === false) {
      throw new RuntimeError("INVALID_COMMAND", "审核需要回归题和独立留出题，不能与目标题同源");
    }
    if (suite.evaluationPack) {
      suite.retiredPackVersions = [...(suite.retiredPackVersions ?? []), suite.evaluationPack.version];
    }
    suite.evaluationPack = {
      ref: suite.id, version, reviewedBy, contentDigest: evaluationPackDigest(suite.scenarioId, suite.tasks),
    };
    suite.updatedAt = this.nextRevision(suite.updatedAt);
    return this.saveSuiteEdit(suite);
  }

  deleteSuite(id: string): void {
    this.requireSuite(id);
    const cycle = this.cycleForSuite(id);
    if (cycle) {
      throw new RuntimeError("INVALID_STATE", `任务集已绑定改进循环 ${cycle.id}，无法删除；请保留历史记录或删除改进循环`);
    }
    if (!this.store.deleteSuite(id)) throw new RuntimeError("NOT_FOUND", `任务集不存在：${id}`);
  }

  /** Confirm (or replace) expected checks for one task; unconfirmed import-derived expectations become confirmed. */
  confirmTaskExpectations(suiteId: string, taskId: string, input: ConfirmEvalTaskExpectationsInput = {}): EvalSuite {
    const suite = this.requireSuite(suiteId);
    this.assertSuiteCycleActive(suiteId, "修改任务集");
    const task = suite.tasks.find((t) => t.id === taskId);
    if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
    const now = this.now();
    const nextTask: EvalTask = { ...task };
    if (input.split !== undefined) {
      if (input.split === null) delete nextTask.split;
      else nextTask.split = input.split;
    }
    if (input.rootCause !== undefined) {
      if (input.rootCause === null) delete nextTask.rootCause;
      else nextTask.rootCause = input.rootCause;
    }
    if (input.calibration !== undefined) {
      if (input.calibration === null) delete nextTask.calibration;
      else nextTask.calibration = input.calibration;
    }
    if (input.checks) {
      if (input.checks.length === 0) throw new RuntimeError("INVALID_COMMAND", "至少保留一个检查项");
      const checks = dropPlaceholderEvalChecks(input.checks);
      validateTaskChecks(taskId, checks);
      if (nextTask.rootCause !== "mcp" && checks.every((check) => isPlaceholderEvalCheck(check))) {
        throw new RuntimeError("INVALID_COMMAND", `任务 ${taskId}：只有占位检查，请补充可验证的完成标准`);
      }
      nextTask.checks = checks;
      nextTask.expectations = checks.map((check) => ({
        check,
        source: "user",
        confirmed: true,
        confirmedAt: now,
      }));
    } else {
      const checks = dropPlaceholderEvalChecks(task.checks);
      const expectations: EvalTaskExpectation[] = checks.map((check) => {
        const existing = task.expectations?.find((e) => JSON.stringify(e.check) === JSON.stringify(check));
        return existing ? { ...existing, confirmed: true, confirmedAt: now } : { check, source: "import", confirmed: true, confirmedAt: now };
      });
      nextTask.checks = checks;
      nextTask.expectations = expectations;
    }
    // Refuse to confirm a task whose criteria or calibration witnesses do not validate.
    const criteriaIssue = evalCriteriaIssue({ tasks: [nextTask] });
    if (criteriaIssue) throw new RuntimeError("INVALID_COMMAND", criteriaIssue);
    const updated: EvalSuite = {
      ...suite,
      tasks: suite.tasks.map((t) => (t.id === taskId ? nextTask : t)),
      updatedAt: this.nextRevision(suite.updatedAt),
    };
    return this.saveSuiteEdit(updated);
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  listRuns(): EvalRun[] {
    return this.store.listRuns();
  }

  getRun(id: string): EvalRun {
    const run = this.store.getRun(id);
    if (!run) throw new RuntimeError("NOT_FOUND", `评测运行不存在：${id}`);
    return run;
  }

  pruneRuns(maxRuns?: number): string[] {
    return this.store.pruneRuns(maxRuns);
  }

  private buildPromptAppend(
    candidate: ResolvedEvalCandidate | null,
    scenario: Scenario | null,
    resources?: { scenarioPrompts: Array<{ name: string; content: string }>; globalPrompts: Array<{ name: string; content: string }> },
  ): string {
    const parts: string[] = [];
    const replacesSystemPrompt = candidate?.target === "scenario_system_prompt";
    const replacesScenarioSnippet = candidate?.target === "scenario_prompt";
    for (const active of resources?.globalPrompts ?? this.store.listActivePrompts()) {
      if (candidate && !replacesSystemPrompt && active.name === candidate.name) continue;
      const content = active.content.trim();
      if (content) parts.push(content);
    }
    if (scenario) {
      const rule = replacesSystemPrompt && candidate ? candidate.content.trim() : scenario.systemPrompt.trim();
      if (rule) parts.push(rule);
      for (const snippet of (resources?.scenarioPrompts ?? this.scenarioPrompts(scenario.id))) {
        if (candidate && replacesScenarioSnippet && snippet.name === candidate.name) continue;
        const content = snippet.content.trim();
        if (content) parts.push(content);
      }
    }
    if (candidate && !replacesSystemPrompt) {
      const content = candidate.content.trim();
      if (content) parts.push(content);
    }
    return parts.join("\n\n");
  }

  /** Copy sibling skill resources (scripts / references / …) from the currently effective skill dir. */
  private seedSkillDirectory(targetDir: string, sourceDirs: Array<string | null | undefined>): void {
    if (existsSync(path.join(targetDir, "SKILL.md"))) return;
    for (const src of sourceDirs) {
      if (!src) continue;
      if (existsSync(path.join(src, "SKILL.md"))) {
        mkdirSync(targetDir, { recursive: true });
        cpSync(src, targetDir, { recursive: true });
        return;
      }
    }
  }

  private readUserSkill(name: string): string | null {
    try {
      const file = path.join(this.kernel.agentHome, "agent", "skills", name, "SKILL.md");
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    } catch {
      return null;
    }
  }

  /** Currently effective content for the candidate's target slot (for mechanical checks / diffs). */
  private activeContentForCandidate(target: EvalCandidateTarget, name: string, scenario: Scenario | null, snapshot?: EvolutionEnvironmentSnapshot | null): string | null {
    switch (target) {
      case "scenario_system_prompt":
        return (snapshot ? snapshot.scenario : scenario)?.systemPrompt ?? null;
      case "scenario_prompt": {
        if (snapshot) return snapshot.scenarioPrompts.find((item) => item.name === name)?.content ?? null;
        return scenario && this.scenarios ? this.scenarios.readPrompt(scenario.id, name) : null;
      }
      case "scenario_skill":
        if (snapshot) return snapshot.skills.find((item) => item.name === name)?.content ?? null;
        return (
          (scenario && this.scenarios ? this.scenarios.readSkill(scenario.id, name) : null) ??
          this.store.readSkill(name) ??
          this.readUserSkill(name)
        );
      case "global_skill":
        if (snapshot) return snapshot.skills.find((item) => item.scope !== "scenario" && item.name === name)?.content ?? null;
        return this.store.readSkill(name) ?? this.readUserSkill(name);
      case "global_prompt":
      default:
        if (snapshot) return snapshot.globalPrompts.find((item) => item.name === name)?.content ?? null;
        return this.store.readActivePrompt(name);
    }
  }

  mechanicalChecksFor(
    resolved: ResolvedEvalCandidate,
    scenario: Scenario | null,
    snapshot?: EvolutionEnvironmentSnapshot | null,
  ): MechanicalCheckResult[] {
    return runMechanicalChecks({
      kind: resolved.kind,
      target: resolved.target,
      name: resolved.name,
      content: resolved.content,
      activeContent: this.activeContentForCandidate(resolved.target, resolved.name, snapshot ? snapshot.scenario : scenario, snapshot),
    });
  }

  /**
   * Authored skills may reference their live skill directory by absolute path or `~/…`.
   * Inside the sandbox every skill lives under `skillsDir`, so rewrite whole path tokens in the
   * throwaway sandbox copies only (persisted skill and candidate content stay untouched). The
   * lookahead keeps sibling paths with the same prefix (e.g. `skills-old/...`) intact.
   */
  private rewriteSnapshotSkillRoots(skillsDir: string, scenario: Scenario | null): void {
    const roots: string[] = [];
    if (scenario && this.scenarios) roots.push(this.scenarios.skillDir(scenario.id));
    roots.push(this.store.skillsDir, path.join(this.kernel.agentHome, "agent", "skills"));
    const home = path.dirname(this.kernel.agentHome);
    const sources: string[] = [];
    for (const root of roots.map((item) => path.resolve(item))) {
      sources.push(root);
      const rel = path.relative(home, root);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) sources.push(`~/${rel.split(path.sep).join("/")}`);
    }
    // Most specific source first so a parent directory never partially rewrites a child root.
    const replacements = [...new Set(sources)]
      .sort((a, b) => b.length - a.length)
      .map((from) => [new RegExp(`${escapeRegExp(from)}(?![A-Za-z0-9_-])`, "g"), skillsDir] as const);
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(skillsDir, entry.name, "SKILL.md");
      if (!existsSync(file)) continue;
      const original = readFileSync(file, "utf8");
      let content = original;
      for (const [pattern, to] of replacements) content = content.replace(pattern, () => to);
      if (content !== original) writeFileSync(file, content, "utf8");
    }
  }

  private prepareSandbox(
    sandbox: string,
    task: EvalTask,
    candidate: ResolvedEvalCandidate | null,
    scenario: Scenario | null = null,
    snapshot?: EvolutionEnvironmentSnapshot | null,
  ): void {
    mkdirSync(sandbox, { recursive: true });
    // Freeze: snapshot skills replace every live skill source. Without one, keep the legacy live copy.
    const sandboxSkillsDir = path.join(sandbox, "skills");
    if (snapshot) {
      if (existsSync(snapshot.skillsDir)) cpSync(snapshot.skillsDir, sandboxSkillsDir, { recursive: true });
    } else {
      // Copy only the effective skills (scenario > project > user) so shadowed copies never leak into the sandbox.
      for (const skill of this.skillContentsFor(scenario)) {
        const source = this.snapshotSkillPath(skill, scenario, skill.name);
        if (!source || !existsSync(source)) continue;
        mkdirSync(sandboxSkillsDir, { recursive: true });
        cpSync(source, path.join(sandboxSkillsDir, skill.name), { recursive: true });
      }
    }
    if (candidate?.kind === "skill") {
      const candidateDir = path.join(sandboxSkillsDir, candidate.name);
      // A candidate usually only carries SKILL.md; keep the base skill's scripts/references so
      // relative paths in the skill instructions still work inside the sandbox.
      this.seedSkillDirectory(candidateDir, [
        snapshot ? path.join(snapshot.skillsDir, candidate.name) : scenario && this.scenarios ? path.join(this.scenarios.skillDir(scenario.id), candidate.name) : null,
        path.join(this.store.skillsDir, candidate.name),
        path.join(this.kernel.agentHome, "agent", "skills", candidate.name),
      ]);
      const file = path.join(candidateDir, "SKILL.md");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, candidate.content, "utf8");
    }
    if (snapshot) this.rewriteSnapshotSkillRoots(sandboxSkillsDir, scenario);
    if (task.files) {
      for (const [rel, content] of Object.entries(task.files)) {
        if (!isSafeRelativePath(rel)) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的文件路径不合法：${rel}`);
        const file = path.join(sandbox, rel);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content, "utf8");
      }
    }
  }

  private buildTaskResult(
    runId: string,
    taskIndex: number,
    task: EvalTask,
    trajectory: KernelIsolatedRunResult,
    durationMs: number,
    persist: boolean,
  ): EvalTaskResult {
    const graded = gradeTask(task, trajectory);
    const toolErrorNames = trajectory.toolCalls.filter((call) => call.isError).map((call) => call.name);
    const errorText =
      trajectory.stopReason !== "completed"
        ? `stopReason=${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}`
        : trajectory.error ??
          (graded.outcome === "run_error" && toolErrorNames.length > 0
            ? `工具调用失败：${toolErrorNames.join(", ")}`
            : undefined);
    const finalText = trajectory.finalText.trim();
    const traceRef = persist ? this.store.writeArtifact(runId, taskIndex, {
      runId,
      taskId: task.id,
      taskName: task.name,
      prompt: task.prompt,
      context: task.context,
      stopReason: trajectory.stopReason,
      error: trajectory.error,
      finalText: trajectory.finalText,
      toolCalls: trajectory.toolCalls,
      checks: graded.checks,
      score: graded.score,
      passed: graded.passed,
      outcome: graded.outcome,
      reasonCodes: graded.reasonCodes,
      ...(graded.pendingReview ? { pendingReview: graded.pendingReview } : {}),
      vector: graded.vector,
      durationMs,
    }) : undefined;
    const captured = captureMcpReplay(trajectory.toolCalls);
    return {
      taskId: task.id,
      ...(task.name ? { taskName: task.name } : {}),
      score: graded.score,
      passed: graded.passed,
      checks: graded.checks,
      outcome: graded.outcome,
      ...(graded.reasonCodes.length > 0 ? { reasonCodes: graded.reasonCodes } : {}),
      ...(graded.pendingReview ? { pendingReview: graded.pendingReview } : {}),
      ...(finalText ? { finalText: finalText.length > 4000 ? `${finalText.slice(0, 4000)}…` : finalText } : {}),
      ...(trajectory.toolCalls.length > 0
        ? { toolCalls: trajectory.toolCalls.map((c) => `${c.name}${c.isError ? " (error)" : ""}`) }
        : {}),
      ...(trajectory.toolCalls.some((c) => c.isError) ? { toolError: true } : {}),
      ...(errorText ? { error: errorText } : {}),
      durationMs,
      ...(task.rootCause ? { rootCause: task.rootCause } : {}),
      vector: graded.vector,
      ...(trajectory.replay ? { replay: trajectory.replay } : {}),
      ...(traceRef ? { traceRef } : {}),
      ...(captured.length > 0 ? { capturedMcpReplay: captured } : {}),
      ...(trajectory.usage ? { usage: trajectory.usage } : {}),
    };
  }

  private async executeSuiteRun(
    suite: EvalSuite,
    scenario: Scenario | null,
    candidate: ResolvedEvalCandidate | null,
    opts: {
      fixtureSetIds?: Record<string, string>;
      fixtureMode?: "recorded" | "baseline";
      /** Single-case quick checks do not publish runs, artifacts or fixture sets. */
      transient?: { baselineReplay?: EvalMcpReplay[] };
      mcpMock?: boolean;
      evolutionRunId?: string;
      candidateId?: string;
      snapshot?: EvolutionEnvironmentSnapshot;
      signal?: AbortSignal;
      onTaskStart?: (taskId: string, index: number, total: number) => void;
      beforeTask?: (taskId: string, index: number, total: number) => void;
      onProgress?: (done: number, total: number, taskId: string) => void;
    } = {},
  ): Promise<EvalRun> {
    const snapshot = opts.snapshot ?? null;
    if (snapshot && !this.snapshotDisabledSkillsMatch(snapshot)) {
      throw new RuntimeError("INVALID_STATE", "技能停用状态已变更，冻结环境不再有效，请重新演化");
    }
    const budgetKind = opts.transient ? (candidate === null ? "quick_baseline" : "quick_run") : "suite_run";
    const budgetReservation = reserveBudgetSuiteRun(
      budgetKind,
      suite.tasks.length,
      opts.signal ? { signal: opts.signal } : {},
    );
    let budgetStartedTasks = 0;
    let budgetModelRequests = 0;
    let budgetRequestsKnown = true;
    let budgetTokens = 0;
    let budgetTokensKnown = true;
    let budgetAborted = false;
    const effectiveScenario = snapshot ? snapshot.scenario : scenario;
    const activeRevisionRefs = this.versions.currentRevisionRefs(scenario?.id ?? null);
    const run: EvalRun = {
      id: genId("run"),
      suiteId: suite.id,
      suiteName: suite.name,
      ...(scenario ? { scenarioId: scenario.id } : {}),
      candidate: candidate ? { kind: candidate.kind, target: candidate.target, name: candidate.name } : null,
      candidateContent: candidate ? candidate.content : null,
      status: "running",
      startedAt: this.now(),
      suiteUpdatedAt: suite.updatedAt,
      gradingVersion: EVAL_GRADING_VERSION,
      environmentDigest: this.environmentDigest(scenario, snapshot),
      ...(activeRevisionRefs.length > 0 ? { resourceRevisionRefs: activeRevisionRefs } : {}),
      results: [],
      ...(opts.mcpMock ? { mcpMock: true } : {}),
      ...(opts.evolutionRunId ? { evolutionRunId: opts.evolutionRunId } : {}),
      ...(opts.candidateId ? { candidateId: opts.candidateId } : {}),
    };
    const persist = !opts.transient;
    if (persist) this.store.saveRun(run);
    const runDir = path.join(this.store.sandboxDir, run.id);
    try {
      mkdirSync(runDir, { recursive: true });
      const promptAppend = this.buildPromptAppend(
        candidate && candidate.kind === "prompt" ? candidate : null,
        effectiveScenario,
        snapshot ? { scenarioPrompts: snapshot.scenarioPrompts, globalPrompts: snapshot.globalPrompts } : undefined,
      );
      const modelRef = snapshot ? snapshot.model : scenario ? this.resolveModel(scenario) : null;
      // A scenario's skill whitelist also admits the candidate skill so it can be evaluated before promotion.
      const candidateSkill = candidate?.kind === "skill" ? [candidate.name] : [];
      const scenarioSkills = snapshot
        ? [...new Set([...snapshot.skills.map((skill) => skill.name), ...candidateSkill])]
        : effectiveScenario && effectiveScenario.skills !== null
          ? [...new Set([...effectiveScenario.skills, ...candidateSkill])]
          : null;
      const scenarioSkillDir = snapshot
        ? null
        : effectiveScenario && this.scenarios
          ? this.scenarios.skillDir(effectiveScenario.id)
          : null;
      const fixtureSetIds: Record<string, string> = {};
      const sources = new Set<"session_recorded" | "baseline">();
      for (let index = 0; index < suite.tasks.length; index++) {
        if (opts.signal?.aborted) {
          budgetAborted = true;
          throw new Error("已取消");
        }
        const suiteElapsedMs = this.now() - run.startedAt;
        if (getAutomationBudgetContext()) assertBudgetTimeRemaining(suiteElapsedMs);
        const task = suite.tasks[index]!;
        // Caller-supplied pre-task guard (e.g. post-check revocation/cancellation) must abort
        // the whole run before the next task starts, outside the per-task error capture below.
        opts.beforeTask?.(task.id, index, suite.tasks.length);
        const taskDir = path.join(runDir, `task-${index + 1}`);
        const sandbox = path.join(taskDir, "workspace");
        const sessionsDir = path.join(taskDir, "sessions");
        const started = this.now();
        // Resolve MCP replay fixtures for this task (recorded selection or baseline mock).
        let fixtures: EvalMcpReplay[] | undefined;
        const explicitSetId = opts.fixtureSetIds?.[task.id];
        if (opts.transient?.baselineReplay) {
          fixtures = opts.transient.baselineReplay.length > 0 ? opts.transient.baselineReplay : undefined;
        } else if (explicitSetId) {
          const set = this.store.getFixtureSet(explicitSetId);
          if (!set) throw new RuntimeError("NOT_FOUND", `MCP 回放夹具集不存在：${explicitSetId}`);
          fixtures = set.entries.length > 0 ? set.entries : undefined;
          if (fixtures) sources.add(set.source === "baseline" ? "baseline" : "session_recorded");
          fixtureSetIds[task.id] = set.id;
        } else if (opts.fixtureMode === "baseline") {
          // Baseline mock: if the baseline captured no MCP returns for this task, no MCP fixtures are replayed.
          fixtures = undefined;
        } else {
          if (candidate && task.mcpReplaySelection?.mode === "baseline_mock") {
            throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 选择了基线 MCP 回放（baseline_mock），请开启 MCP mock 后运行`);
          }
          fixtures = filterReplayEntries(task.mcpReplay, task.mcpReplaySelection?.includeCallIds);
          if (fixtures) sources.add("session_recorded");
        }
        const budgetCtxActive = getAutomationBudgetContext() !== null;
        let taskTimeoutMs = task.timeoutMs;
        if (budgetCtxActive) {
          const elapsed = this.now() - run.startedAt;
          assertBudgetTimeRemaining(elapsed);
          taskTimeoutMs = budgetTaskTimeoutMs(
            task.timeoutMs,
            budgetKind === "suite_run" ? "suite" : budgetKind === "quick_run" ? "quick" : "quick_baseline",
            elapsed,
          );
        }
        let trajectory: KernelIsolatedRunResult;
        let attemptedKernel = false;
        try {
          opts.onTaskStart?.(task.id, index, suite.tasks.length);
          this.prepareSandbox(sandbox, task, candidate, effectiveScenario, snapshot);
          const prompt = composeTaskPrompt(task);
          attemptedKernel = true;
          budgetStartedTasks += 1;
          trajectory = await this.kernel.runIsolated({
            workspace: sandbox,
            sessionsDir,
            prompt,
            ...(promptAppend ? { promptAppend } : {}),
            ...(modelRef ? { model: modelRef } : {}),
            ...(effectiveScenario || snapshot ? { scenarioSkills, scenarioSkillDir } : {}),
            ...(fixtures ? { mcpReplay: fixtures } : {}),
            ...(taskTimeoutMs !== undefined ? { timeoutMs: taskTimeoutMs } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
        } catch (err) {
          if (opts.signal?.aborted) {
            budgetAborted = true;
            if (attemptedKernel) {
              budgetRequestsKnown = false;
              budgetTokensKnown = false;
            }
            throw new Error("已取消");
          }
          trajectory = {
            stopReason: "error",
            error: err instanceof Error ? err.message : String(err),
            finalText: "",
            toolCalls: [],
          };
        }
        if (attemptedKernel) {
          if (trajectory.modelRequests === undefined) budgetRequestsKnown = false;
          else budgetModelRequests += trajectory.modelRequests;
          const totalTokens = trajectory.usage?.totalTokens;
          if (totalTokens === undefined) budgetTokensKnown = false;
          else budgetTokens += totalTokens;
        }
        if (opts.signal?.aborted) {
          budgetAborted = true;
          throw new Error("已取消");
        }
        run.results.push(this.buildTaskResult(run.id, index, task, trajectory, this.now() - started, persist));
        if (persist) this.store.saveRun(run);
        opts.onProgress?.(index + 1, suite.tasks.length, task.id);
        if (budgetReservation?.entry.kind === "post_check" && (!budgetTokensKnown || !budgetRequestsKnown)) {
          throw new RuntimeError("INVALID_STATE", "模型用量未知，停止自动复测并保留预留，等待人工对账");
        }
        if (budgetReservation && getAutomationBudgetContext() && index < suite.tasks.length - 1) {
          assertBudgetTaskContinuation({
            reservationOperationKey: budgetReservation.operationKey,
            startedTasks: budgetStartedTasks,
            modelRequestsSoFar: budgetModelRequests,
            tokensSoFar: budgetTokens,
            tokensKnown: budgetTokensKnown && budgetRequestsKnown,
            extraElapsedMs: this.now() - run.startedAt,
          });
        }
      }
      const total = run.results.length > 0 ? run.results.reduce((sum, r) => sum + r.score, 0) / run.results.length : 0;
      const score = round4(total);
      const runErrorCount = run.results.filter((r) => r.outcome === "run_error" || Boolean(r.error)).length;
      const pendingReviewCount = run.results.filter((r) => r.outcome === "needs_review" || Boolean(r.pendingReview)).length;
      const business = run.results.filter(
        (r) => r.outcome !== "run_error" && r.outcome !== "needs_review" && !r.pendingReview && !r.error,
      );
      const businessScore = business.length > 0 ? round4(business.reduce((sum, r) => sum + r.score, 0) / business.length) : undefined;
      const passed =
        run.results.length === suite.tasks.length &&
        !run.results.some((r) => Boolean(r.error)) &&
        runErrorCount === 0 &&
        pendingReviewCount === 0 &&
        score >= (suite.passThreshold ?? 1);
      const editable = suite.tasks.filter((t) => t.rootCause !== "mcp");
      const scoreVector: Record<string, number> = {};
      for (const result of run.results) scoreVector[result.taskId] = result.score;
      const editableScores = editable.map((t) => scoreVector[t.id] ?? 0);
      const editableScore =
        editable.length > 0 ? round4(editableScores.reduce((sum, value) => sum + value, 0) / editableScores.length) : undefined;
      const reasonCodes = new Set<EvalReasonCode>();
      for (const result of run.results) {
        for (const code of result.reasonCodes ?? []) reasonCodes.add(code);
      }
      let replayAggregate: EvalReplayStats | undefined;
      for (const result of run.results) {
        if (!result.replay) continue;
        if (!replayAggregate) replayAggregate = { calls: 0, exact: 0, noArgs: 0, fallback: 0, misses: 0 };
        addReplayStats(replayAggregate, result.replay);
      }
      if (replayAggregate && (replayAggregate.noArgs > 0 || replayAggregate.fallback > 0 || replayAggregate.misses > 0)) {
        reasonCodes.add("replay_mismatch");
      }
      const capturedAll: EvalMcpReplay[] = [];
      for (const result of run.results) {
        if (result.capturedMcpReplay) capturedAll.push(...result.capturedMcpReplay);
      }
      run.score = score;
      run.passed = passed;
      if (businessScore !== undefined) run.businessScore = businessScore;
      run.runErrorCount = runErrorCount;
      run.pendingReviewCount = pendingReviewCount;
      if (reasonCodes.size > 0) run.reasonCodes = [...reasonCodes];
      run.scoreVector = scoreVector;
      if (editableScore !== undefined) run.editableScore = editableScore;
      run.blockedByMcp = suite.tasks.filter((t) => t.rootCause === "mcp").map((t) => t.id);
      if (replayAggregate) run.replay = replayAggregate;
      run.mcpReplaySource = sources.has("baseline") ? "baseline" : sources.has("session_recorded") ? "session_recorded" : "none";
      if (Object.keys(fixtureSetIds).length > 0) run.fixtureSetIds = fixtureSetIds;
      if (capturedAll.length > 0) run.capturedMcpReplay = capturedAll;
      let usageTotal = 0;
      let usageCount = 0;
      for (const result of run.results) {
        if (result.usage?.totalTokens !== undefined) {
          usageTotal += result.usage.totalTokens;
          usageCount += 1;
        }
      }
      if (usageCount > 0) run.usage = { totalTokens: usageTotal, avgTokensPerTask: Math.round(usageTotal / usageCount) };
      run.status = "completed";
      run.finishedAt = this.now();
    } catch (err) {
      run.status = "failed";
      run.error = err instanceof Error ? err.message : String(err);
      run.finishedAt = this.now();
      if (opts.signal?.aborted || (err instanceof Error && err.message === "已取消")) budgetAborted = true;
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      if (budgetReservation) {
        const zeroUsage = budgetAborted && budgetStartedTasks === 0;
        settleBudgetSuiteRun(budgetReservation, {
          startedTasks: budgetStartedTasks,
          modelRequests: budgetModelRequests,
          tokensKnown: budgetStartedTasks === 0 ? true : budgetTokensKnown && budgetRequestsKnown,
          tokens: budgetTokens,
          durationMs: (run.finishedAt ?? this.now()) - run.startedAt,
          aborted: budgetAborted,
          failed: run.status === "failed",
          ...(run.error ? { reasonCode: budgetAborted ? "cancelled" : run.error.slice(0, 80) } : {}),
          ...(zeroUsage ? { zeroUsage: true } : {}),
        });
      }
    }
    if (persist) this.store.saveRun(run);
    return run;
  }

  /**
   * Run an evaluation suite. Baseline runs update the owning cycle's baseline by default;
   * internal baselines (candidate evaluation, reflection feedback) pass `"if-missing"` so they
   * only establish the first baseline, and post-promotion checks pass `"skip"`.
   */
  async runEval(
    input: CreateEvalRunInput,
    options: {
      baseline?: "update" | "if-missing" | "skip";
      signal?: AbortSignal;
      onProgress?: (done: number, total: number, message?: string) => void;
      beforeTask?: (taskId: string, index: number, total: number) => void;
    } = {},
  ): Promise<EvalRun> {
    const suite = this.requireSuite(input.suiteId);
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    if (input.candidate) this.assertCriteria(suite);
    const resolved = input.candidate ? resolveCandidateTarget(suite, input.candidate) : null;
    const baselineMode = options.baseline ?? "update";
    const taskCount = suite.tasks.length;
    const signalOpt = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.beforeTask ? { beforeTask: options.beforeTask } : {}),
    };
    if (input.mcpMock && resolved) {
      // MCP mock: run baseline first, capture its MCP returns, then replay them for the candidate.
      const total = taskCount * 2;
      const baseline = await this.executeSuiteRun(suite, scenario, null, {
        fixtureMode: "recorded",
        ...signalOpt,
        ...(options.onProgress
          ? { onProgress: (done: number, _total: number, taskId: string) => options.onProgress?.(done, total, `基线任务 ${taskId}`) }
          : {}),
      });
      const baselineError = this.baselineError(baseline);
      if (baselineError) throw new RuntimeError("INVALID_STATE", baselineError);
      const sets = this.captureBaselineFixtures(baseline, suite);
      const fixtureMap: Record<string, string> = {};
      for (const set of sets) {
        if (set.taskId) fixtureMap[set.taskId] = set.id;
      }
      return this.executeSuiteRun(suite, scenario, resolved, {
        fixtureMode: "baseline",
        fixtureSetIds: fixtureMap,
        mcpMock: true,
        ...signalOpt,
        ...(options.onProgress
          ? {
              onProgress: (done: number, _total: number, taskId: string) =>
                options.onProgress?.(taskCount + done, total, `候选任务 ${taskId}`),
            }
          : {}),
      });
    }
    const run = await this.executeSuiteRun(suite, scenario, resolved, {
      ...(input.mcpMock ? { mcpMock: true } : {}),
      ...signalOpt,
      ...(options.onProgress
        ? { onProgress: (done: number, _total: number, taskId: string) => options.onProgress?.(done, taskCount, `任务 ${taskId}`) }
        : {}),
    });
    if (input.mcpMock && !resolved && run.status === "completed") {
      this.captureBaselineFixtures(run, suite);
    }
    if (!resolved && baselineMode !== "skip") this.recordBaselineRun(suite, run, baselineMode);
    return run;
  }

  // -------------------------------------------------------------------------
  // MCP replay fixtures & MCP mock (Phase 1)
  // -------------------------------------------------------------------------

  private captureBaselineFixtures(baselineRun: EvalRun, suite: EvalSuite, evolutionRunId?: string): McpFixtureSet[] {
    const out: McpFixtureSet[] = [];
    const now = this.now();
    for (const result of baselineRun.results) {
      if (!result.capturedMcpReplay || result.capturedMcpReplay.length === 0) continue;
      const task = suite.tasks.find((t) => t.id === result.taskId);
      const set: McpFixtureSet = {
        id: genId("fix"),
        source: "baseline",
        scenarioId: suite.scenarioId ?? null,
        ...(task?.source?.sessionId ? { sessionId: task.source.sessionId } : {}),
        taskId: result.taskId,
        ...(evolutionRunId ? { evolutionRunId } : {}),
        createdAt: now,
        entries: result.capturedMcpReplay,
        selection: { confirmed: true, confirmedAt: now },
      };
      this.store.saveFixtureSet(set);
      out.push(set);
    }
    return out;
  }

  /** Capture baseline MCP returns (from an existing baseline run) into baseline fixture sets. */
  captureBaselineMockFixtures(baselineRunId: string): McpFixtureSet[] {
    const run = this.getRun(baselineRunId);
    if (run.candidate) throw new RuntimeError("INVALID_COMMAND", "只有基线运行可以捕获 MCP mock 夹具");
    const suite = this.requireSuite(run.suiteId);
    return this.captureBaselineFixtures(run, suite);
  }

  /**
   * Human selection before rerun: pick which recorded MCP calls (callIds) to replay from the source
   * session, persist a confirmed `session_recorded` fixture set and record the selection on the task.
   */
  confirmRecordedMcpReplay(suiteId: string, taskId: string, includeCallIds?: string[]): McpFixtureSet {
    const suite = this.requireSuite(suiteId);
    this.assertSuiteCycleActive(suiteId, "修改任务集");
    const task = suite.tasks.find((t) => t.id === taskId);
    if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
    const entries = task.mcpReplay ?? [];
    if (entries.length === 0) throw new RuntimeError("INVALID_COMMAND", `任务 ${taskId} 没有录制的 MCP 内容可回放`);
    let filtered = entries;
    let include: string[] | undefined;
    if (includeCallIds) {
      const known = new Set(entries.map((entry) => entry.callId).filter((id): id is string => Boolean(id)));
      const unknown = includeCallIds.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new RuntimeError("INVALID_COMMAND", `未找到录制的 MCP 调用：${unknown.join(", ")}`);
      }
      const wanted = new Set(includeCallIds);
      filtered = entries.filter((entry) => entry.callId !== undefined && wanted.has(entry.callId));
      include = [...new Set(includeCallIds)];
    }
    if (filtered.length === 0) throw new RuntimeError("INVALID_COMMAND", "至少选择一条 MCP 回放内容");
    const now = this.now();
    const set: McpFixtureSet = {
      id: genId("fix"),
      source: "session_recorded",
      scenarioId: suite.scenarioId ?? null,
      ...(task.source?.sessionId ? { sessionId: task.source.sessionId } : {}),
      taskId,
      createdAt: now,
      entries: filtered,
      selection: { ...(include ? { includeCallIds: include } : {}), confirmed: true, confirmedAt: now },
    };
    this.store.saveFixtureSet(set);
    const nextSuite: EvalSuite = {
      ...suite,
      tasks: suite.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              mcpReplaySelection: {
                mode: "recorded",
                ...(include ? { includeCallIds: include } : {}),
                confirmed: true,
                confirmedAt: now,
              },
            }
          : t,
      ),
      updatedAt: this.nextRevision(suite.updatedAt),
    };
    this.saveSuiteEdit(nextSuite);
    return set;
  }

  listFixtureSets(): McpFixtureSet[] {
    return this.store.listFixtureSets();
  }

  getFixtureSet(id: string): McpFixtureSet {
    const set = this.store.getFixtureSet(id);
    if (!set) throw new RuntimeError("NOT_FOUND", `MCP 回放夹具集不存在：${id}`);
    return set;
  }

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------

  listProposals(): EvalProposal[] {
    return this.store.listProposals();
  }

  private requireProposal(id: string): EvalProposal {
    const proposal = this.store.getProposal(id);
    if (!proposal) throw new RuntimeError("NOT_FOUND", `提案不存在：${id}`);
    return proposal;
  }

  getProposal(id: string): EvalProposal {
    return this.requireProposal(id);
  }

  createProposal(input: CreateEvalProposalInput): EvalProposal {
    const suite = this.requireSuite(input.suiteId);
    this.assertSuiteCycleActive(suite.id, "创建候选");
    const resolved = resolveCandidateTarget(suite, {
      kind: input.kind,
      target: input.target,
      ...(input.name !== undefined ? { name: input.name } : {}),
      content: input.content,
    });
    const now = this.now();
    const proposal: EvalProposal = {
      id: genId("prop"),
      kind: resolved.kind,
      target: resolved.target,
      name: resolved.name,
      content: resolved.content,
      ...(input.rationale ? { rationale: input.rationale } : {}),
      suiteId: input.suiteId,
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
      ...(suite.scenarioId ? { scenarioId: suite.scenarioId } : {}),
      ...(input.origin ? { origin: { ...input.origin } } : {}),
      status: "draft",
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveProposal(proposal);
    const origin = proposal.origin;
    let message = `手动新建候选提案：${proposal.kind}/${proposal.name}`;
    let actor: EvalCycleEventActor = "user";
    if (origin?.evolutionRunId) {
      message = `演化候选物化为提案：${proposal.kind}/${proposal.name}`;
      actor = "system";
    } else if (origin?.analysisId) {
      message = `反思生成候选提案：${proposal.kind}/${proposal.name}`;
      actor = "model";
    }
    this.attachProposalToCycle(proposal, { kind: "candidate.created", actor, message });
    return proposal;
  }

  updateProposal(id: string, input: UpdateEvalProposalInput): EvalProposal {
    const existing = this.requireProposal(id);
    if (existing.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不可修改");
    if (existing.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不可修改");
    const next: EvalProposal = { ...existing };
    const suiteId = input.suiteId ?? existing.suiteId;
    this.assertSuiteCycleActive(existing.suiteId, "修改提案");
    const suite = this.requireSuite(suiteId);
    this.assertSuiteCycleActive(suiteId, "修改提案");
    this.assertProposalSuiteAllowed(existing, suiteId, "修改提案");
    const content = input.content ?? existing.content;
    const requestedTarget = input.target ?? existing.target;
    const requestedName = input.name ?? existing.name;
    const resolved = resolveCandidateTarget(suite, {
      kind: existing.kind,
      target: requestedTarget,
      ...(requestedName !== undefined ? { name: requestedName } : {}),
      content,
    });
    next.name = resolved.name;
    next.target = resolved.target;
    if (input.content !== undefined) next.content = input.content;
    next.suiteId = suiteId;
    if (suite.scenarioId) next.scenarioId = suite.scenarioId;
    else delete next.scenarioId;
    if (input.rationale !== undefined) {
      if (input.rationale) next.rationale = input.rationale;
      else delete next.rationale;
    }
    // Any edit invalidates the previous evaluation; the proposal must be re-evaluated.
    next.status = "draft";
    delete next.quickCheck;
    delete next.baselineRunId;
    delete next.evalRunId;
    delete next.baselineScore;
    delete next.evalScore;
    delete next.gatePassed;
    delete next.gateReasons;
    delete next.gateReasonCodes;
    delete next.mechanicalChecks;
    delete next.evaluatedAt;
    next.updatedAt = this.now();
    this.store.saveProposal(next);
    // Editing invalidates any previous evaluation; recompute the owning cycle's status/timeline.
    const cycleId = existing.cycleId;
    if (cycleId && this.store.getCycle(cycleId)) {
      this.attachProposalToCycle(next, {
        kind: "proposal.updated",
        actor: "user",
        message: `编辑候选提案：${next.kind}/${next.name}（需重新评测）`,
      });
    }
    return next;
  }

  async evaluateProposal(
    id: string,
    input: EvaluateProposalInput = {},
    opts: { baselineRun?: EvalRun; signal?: AbortSignal; onProgress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvalProposal> {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不能重复评测");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不能评测");
    const suiteId = input.suiteId ?? proposal.suiteId;
    const suite = this.requireSuite(suiteId);
    this.assertProposalSuiteAllowed(proposal, suiteId, "评测提案");
    this.assertCriteria(suite);
    this.assertSuiteCycleActive(suiteId, "评测提案");
    const resolved = resolveCandidateTarget(suite, {
      kind: proposal.kind,
      target: proposal.target,
      name: proposal.name,
      content: proposal.content,
    });
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const mechanicalChecks = this.mechanicalChecksFor(resolved, scenario);
    const blocking = blockingMechanicalFailures(mechanicalChecks);
    if (blocking.length > 0) {
      // Blocking mechanical failures never consume evaluation runs (design §4.4).
      const now = this.now();
      const rejected: EvalProposal = {
        ...proposal,
        target: resolved.target,
        name: resolved.name,
        suiteId,
        status: "checks_failed",
        gatePassed: false,
        gateReasons: [`机械检查未通过：${formatMechanicalFailures(blocking)}`],
        mechanicalChecks,
        evaluatedAt: now,
        updatedAt: now,
      };
      delete rejected.baselineRunId;
      delete rejected.evalRunId;
      delete rejected.baselineScore;
      delete rejected.evalScore;
      delete rejected.gateReasonCodes;
      if (suite.scenarioId) rejected.scenarioId = suite.scenarioId;
      else delete rejected.scenarioId;
      this.store.saveProposal(rejected);
      this.attachProposalToCycle(rejected, {
        kind: "candidate.rejected_by_checks",
        actor: "system",
        message: `候选 ${rejected.kind}/${rejected.name} 未通过机械检查：${formatMechanicalFailures(blocking)}`,
      });
      return rejected;
    }
    if (opts.signal?.aborted) throw new Error("已取消");
    const taskCount = suite.tasks.length;
    const total = taskCount * 2;
    const signalOpt = opts.signal ? { signal: opts.signal } : {};
    const progress = opts.onProgress;
    let baselineRun: EvalRun;
    let candidateRun: EvalRun;
    if (input.mcpMock) {
      baselineRun = this.lockedBaseline(suite, true) ?? await this.executeSuiteRun(suite, scenario, null, {
        fixtureMode: "recorded",
        mcpMock: true,
        ...signalOpt,
        ...(progress
          ? { onProgress: (done: number, _total: number, taskId: string) => progress(done, total, `基线任务 ${taskId}`) }
          : {}),
      });
      if (opts.signal?.aborted || baselineRun.error === "已取消") throw new Error("已取消");
      const baselineError = this.baselineError(baselineRun);
      if (baselineError) throw new RuntimeError("INVALID_STATE", baselineError);
      const sets = this.captureBaselineFixtures(baselineRun, suite);
      const fixtureMap: Record<string, string> = {};
      for (const set of sets) {
        if (set.taskId) fixtureMap[set.taskId] = set.id;
      }
      candidateRun = await this.executeSuiteRun(suite, scenario, resolved, {
        fixtureMode: "baseline",
        fixtureSetIds: fixtureMap,
        mcpMock: true,
        ...signalOpt,
        ...(progress
          ? {
              onProgress: (done: number, _total: number, taskId: string) =>
                progress(taskCount + done, total, `候选任务 ${taskId}`),
            }
          : {}),
      });
      if (opts.signal?.aborted || candidateRun.error === "已取消") throw new Error("已取消");
      this.recordBaselineRun(suite, baselineRun, "if-missing");
    } else {
      // Reuse the cycle's locked working baseline for this mode when it was captured at the
      // current suite revision so baseline, gate reasons, report deltas and approval all
      // reference the exact same run.
      const lockedBaseline = opts.baselineRun ?? this.lockedBaseline(suite);
      const staleReason = lockedBaseline ? this.baselineStaleReason(lockedBaseline, suite) : undefined;
      if (staleReason) {
        throw new RuntimeError("INVALID_STATE", `基线已过期（${staleReason}），请重新运行基线或重新生成候选`);
      }
      if (lockedBaseline) {
        baselineRun = lockedBaseline;
        progress?.(taskCount, total, "复用循环锁定基线");
      } else {
        baselineRun = await this.executeSuiteRun(suite, scenario, null, {
          ...signalOpt,
          ...(progress
            ? { onProgress: (done: number, _total: number, taskId: string) => progress(done, total, `基线任务 ${taskId}`) }
            : {}),
        });
        if (opts.signal?.aborted || baselineRun.error === "已取消") throw new Error("已取消");
        this.recordBaselineRun(suite, baselineRun, "if-missing");
      }
      const baselineError = this.baselineError(baselineRun);
      if (baselineError) throw new RuntimeError("INVALID_STATE", baselineError);
      candidateRun = await this.executeSuiteRun(suite, scenario, resolved, {
        ...signalOpt,
        ...(progress
          ? {
              onProgress: (done: number, _total: number, taskId: string) =>
                progress(taskCount + done, total, `候选任务 ${taskId}`),
            }
          : {}),
      });
      if (opts.signal?.aborted || candidateRun.error === "已取消") throw new Error("已取消");
    }
    progress?.(total, total, "评测完成");
    const baselineScore = baselineRun.score ?? 0;
    const evalScore = candidateRun.score ?? 0;
    if (baselineRun.environmentDigest !== candidateRun.environmentDigest) {
      throw new RuntimeError("INVALID_STATE", "评测环境已变更，请重新运行基线和候选");
    }
    const gate = evaluateGate(baselineRun, candidateRun, suite);
    const gatePassed = gate.passed;
    const now = this.now();
    const updated: EvalProposal = {
      ...proposal,
      target: resolved.target,
      name: resolved.name,
      suiteId,
      status: gatePassed ? "passed" : "failed",
      baselineRunId: baselineRun.id,
      evalRunId: candidateRun.id,
      baselineScore,
      evalScore,
      gatePassed,
      ...(gate.reasons.length > 0 ? { gateReasons: gate.reasons } : {}),
      ...(gate.reasonCodes.length > 0 ? { gateReasonCodes: gate.reasonCodes } : {}),
      mechanicalChecks,
      evaluatedAt: now,
      updatedAt: now,
    };
    if (gate.reasonCodes.length === 0) delete updated.gateReasonCodes;
    if (suite.scenarioId) updated.scenarioId = suite.scenarioId;
    else delete updated.scenarioId;
    this.store.saveProposal(updated);
    this.attachProposalToCycle(updated, {
      kind: "proposal.evaluated",
      actor: "system",
      message: `候选 ${updated.kind}/${updated.name} 评测：基线 ${baselineScore.toFixed(2)} → 候选 ${evalScore.toFixed(2)}，门禁${gatePassed ? "通过" : "未通过"}${gate.reasons.length > 0 && !gatePassed ? `（${gate.reasons.join("；")}）` : ""}`,
    });
    return updated;
  }

  private tryGitPromote(absPath: string, message: string): { commit?: string; error?: string } {
    const workspace = this.kernel.workspace;
    const rel = path.relative(workspace, absPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return {};
    if (!existsSync(path.join(workspace, ".git"))) return {};
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "reprise-lab",
      GIT_AUTHOR_EMAIL: "reprise-lab@localhost",
      GIT_COMMITTER_NAME: "reprise-lab",
      GIT_COMMITTER_EMAIL: "reprise-lab@localhost",
    };
    try {
      execFileSync("git", ["add", "--", rel], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      execFileSync("git", ["commit", "-m", message, "--", rel], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, env, encoding: "utf8" }).trim();
      return sha ? { commit: sha } : {};
    } catch (err) {
      const text = errorText(err);
      if (/nothing to commit|no changes added/i.test(text)) return {};
      return { error: text };
    }
  }

  /**
   * First reason a passed proposal cannot be promoted right now (stale baseline, changed
   * environment, mismatched evaluation, failed gate); undefined when approval can proceed.
   * Shared by approveProposal and the cycle report so the UI offers re-evaluation for
   * exactly the cases the backend would reject.
   */
  private proposalApprovalIssue(proposal: EvalProposal, suite: EvalSuite): string | undefined {
    if (proposal.status !== "passed" || proposal.gatePassed !== true || !proposal.evalRunId) {
      return "提案未通过评测门禁，不能晋升（请先评测通过）";
    }
    const run = this.store.getRun(proposal.evalRunId);
    const hasMcpBlocked = suite.tasks.some((t) => t.rootCause === "mcp");
    if (!run || run.status !== "completed") {
      return "评测记录未通过门禁，不能晋升";
    }
    const pendingReview = run.results.filter((result) => result.outcome === "needs_review" || Boolean(result.pendingReview));
    if (pendingReview.length > 0 || (run.pendingReviewCount ?? 0) > 0) {
      const detail = pendingReview
        .map((result) => `${result.taskId}${result.pendingReview?.reasons.length ? `（${result.pendingReview.reasons.join("；")}）` : ""}`)
        .join("、");
      return `评测结果存在待人工复核项，不能晋升${detail ? `：${detail}` : ""}（需人工复核并重新评测）`;
    }
    const runErrors = run.results.filter((result) => result.outcome === "run_error");
    if (runErrors.length > 0 || (run.runErrorCount ?? 0) > 0) {
      return `评测结果存在运行故障，不能晋升：${runErrors.map((result) => `${result.taskId}${result.error ? `（${result.error}）` : ""}`).join("、") || "运行错误"}`;
    }
    if (!hasMcpBlocked && run.passed !== true) {
      return "评测记录未通过门禁，不能晋升";
    }
    if (!gradingIsCurrent(run)) return "评分规则已更新，请重新评测候选";
    if (run.suiteUpdatedAt !== suite.updatedAt) return "任务集已变更，请重新评测候选";
    const resolved = resolveCandidateTarget(suite, {
      kind: proposal.kind,
      target: proposal.target,
      name: proposal.name,
      content: proposal.content,
    });
    const runTarget = run.candidate ? run.candidate.target : undefined;
    if (
      !run.candidate ||
      run.candidate.kind !== resolved.kind ||
      run.candidate.name !== resolved.name ||
      runTarget !== resolved.target ||
      run.candidateContent !== proposal.content
    ) {
      return "评测记录与当前提案内容不一致，请重新评测";
    }
    const cycle = this.cycleForSuite(suite.id);
    const baselineRun = proposal.baselineRunId ? this.store.getRun(proposal.baselineRunId) : null;
    if (!baselineRun) return "基线记录缺失，请重新评测";
    if (cycle) {
      // Approval compares against the current working baseline of the proposal's own eval mode.
      const locked = this.lockedBaseline(suite, this.baselineModeOf(baselineRun) === "baseline_mock");
      if (locked?.id !== baselineRun.id) return "循环基线已更换，请重新评测候选";
    }
    const staleReason = this.baselineStaleReason(baselineRun, suite);
    if (staleReason) return `基线已过期（${staleReason}），请重新评测`;
    if (run.environmentDigest !== baselineRun.environmentDigest) return "评测环境与基线不一致，请重新评测";
    const gate = evaluateGate(baselineRun, run, suite);
    if (!gate.passed) return `评测记录未通过门禁，不能晋升：${gate.reasons.join("；") || "未通过"}`;
    return undefined;
  }

  async approveProposal(id: string): Promise<EvalProposal> {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "提案已晋升");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "提案已驳回，不能晋升");
    if (proposal.status !== "passed" || proposal.gatePassed !== true || !proposal.evalRunId) {
      throw new RuntimeError("INVALID_STATE", "提案未通过评测门禁，不能晋升（请先评测通过）");
    }
    const suite = this.requireSuite(proposal.suiteId);
    this.assertProposalSuiteAllowed(proposal, proposal.suiteId, "批准晋升");
    this.assertCriteria(suite);
    this.assertSuiteCycleActive(suite.id, "批准晋升");
    const approvalIssue = this.proposalApprovalIssue(proposal, suite);
    if (approvalIssue) throw new RuntimeError("INVALID_STATE", approvalIssue);
    const resolved = resolveCandidateTarget(suite, {
      kind: proposal.kind,
      target: proposal.target,
      name: proposal.name,
      content: proposal.content,
    });
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const mechanical = this.mechanicalChecksFor(resolved, scenario);
    const mechanicalFailures = blockingMechanicalFailures(mechanical);
    if (mechanicalFailures.length > 0) {
      throw new RuntimeError(
        "INVALID_STATE",
        `机械检查未通过，不能晋升：${formatMechanicalFailures(mechanicalFailures)}`,
      );
    }
    let promotedPath = "";
    let previousContent: string | null = null;
    let gitCommit: string | undefined;
    let gitError: string | undefined;
    let scenarioWhitelistChanged = false;
    const cycleForProposal = this.cycleForSuite(suite.id);
    const cycleId = cycleForProposal?.id ?? suite.cycleId;
    const resourceKey = this.versions.resourceKey(resolved.target, resolved.name, scenario?.id);
    const expectedAfter: ResourceSnapshot = this.versions.expectedAfterContent(resourceKey, resolved.content);
    const writeResult = await this.versions.performRelease({
      requestId: `promote-${proposal.id}`,
      action: "promote",
      resourceKey,
      expectedAfter,
      source: {
        kind: "promotion",
        proposalId: proposal.id,
        ...(cycleId ? { cycleId } : {}),
        ...(proposal.baselineRunId ? { baselineRunId: proposal.baselineRunId } : {}),
        ...(proposal.evalRunId ? { evalRunId: proposal.evalRunId } : {}),
      },
      actor: { role: "user", id: "platform" },
      proposalId: proposal.id,
      ...(cycleId ? { cycleId } : {}),
      ...(proposal.baselineRunId ? { baselineRunId: proposal.baselineRunId } : {}),
      ...(proposal.evalRunId ? { evalRunId: proposal.evalRunId } : {}),
      apply: async () => {
        if (resolved.target === "scenario_system_prompt") {
          if (!scenario || !this.scenarios) throw new RuntimeError("NOT_FOUND", "场景不存在，无法晋升 systemPrompt");
          previousContent = scenario.systemPrompt;
          this.scenarios.update(scenario.id, {
            id: scenario.id,
            name: scenario.name,
            description: scenario.description,
            model: scenario.model,
            mcpServers: scenario.mcpServers,
            skills: scenario.skills,
            permissions: scenario.permissions,
            systemPrompt: resolved.content,
          });
          promotedPath = `${path.join(this.kernel.agentHome, "scenarios", scenario.id, "scenario.json")}#systemPrompt`;
        } else if (resolved.target === "scenario_skill") {
          if (!scenario || !this.scenarios) throw new RuntimeError("NOT_FOUND", "场景不存在，无法晋升技能");
          previousContent = this.scenarios.readSkill(scenario.id, resolved.name);
          // When a scenario overrides a project/user-level skill, carry its scripts/references along.
          this.seedSkillDirectory(path.join(this.scenarios.skillDir(scenario.id), resolved.name), [
            path.join(this.store.skillsDir, resolved.name),
            path.join(this.kernel.agentHome, "agent", "skills", resolved.name),
          ]);
          promotedPath = this.scenarios.writeSkill(scenario.id, resolved.name, resolved.content);
          if (scenario.skills !== null && !scenario.skills.includes(resolved.name)) {
            // A promoted skill must be visible in a whitelist-restricted scenario.
            this.scenarios.update(scenario.id, {
              id: scenario.id,
              name: scenario.name,
              description: scenario.description,
              model: scenario.model,
              mcpServers: scenario.mcpServers,
              skills: [...scenario.skills, resolved.name],
              permissions: scenario.permissions,
              systemPrompt: scenario.systemPrompt,
            });
            scenarioWhitelistChanged = true;
          }
        } else if (resolved.target === "scenario_prompt") {
          if (!scenario || !this.scenarios) throw new RuntimeError("NOT_FOUND", "场景不存在，无法晋升提示词");
          previousContent = this.scenarios.readPrompt(scenario.id, resolved.name);
          promotedPath = this.scenarios.writePrompt(scenario.id, resolved.name, resolved.content);
        } else if (resolved.target === "global_skill") {
          previousContent = this.store.readSkill(resolved.name);
          this.seedSkillDirectory(path.join(this.store.skillsDir, resolved.name), [
            path.join(this.kernel.agentHome, "agent", "skills", resolved.name),
          ]);
          promotedPath = this.store.writeSkill(resolved.name, resolved.content);
          const git = this.tryGitPromote(promotedPath, `promote(skill): ${resolved.name} (${proposal.id})`);
          if (git.commit) gitCommit = git.commit;
          if (git.error) gitError = git.error;
        } else {
          previousContent = this.store.readActivePrompt(resolved.name);
          promotedPath = this.store.writeActivePrompt(resolved.name, resolved.content);
        }
        return { promotedPath, previousContent, ...(gitCommit ? { gitCommit } : {}), ...(gitError ? { gitError } : {}) };
      },
      refresh: async () => {
        if (resolved.target === "scenario_prompt") return; // scenario snippets are read per agent loop (hot)
        if (resolved.target === "scenario_system_prompt" || resolved.target === "scenario_skill") {
          if (!scenario || !this.scenarios) return;
          if (resolved.target === "scenario_skill" && !scenarioWhitelistChanged) {
            await this.reloadLiveSessions();
          } else if (this.refreshScenarioSessions) {
            await this.refreshScenarioSessions(scenario.id);
          } else {
            await this.reloadLiveSessions();
          }
          return;
        }
        await this.reloadLiveSessions();
      },
    });
    const writeMeta = (writeResult.meta ?? {}) as {
      promotedPath?: string;
      previousContent?: string | null;
      gitCommit?: string;
      gitError?: string;
    };
    promotedPath = writeMeta.promotedPath ?? promotedPath;
    previousContent = writeMeta.previousContent !== undefined ? writeMeta.previousContent : previousContent;
    if (writeMeta.gitCommit) gitCommit = writeMeta.gitCommit;
    if (writeMeta.gitError) gitError = writeMeta.gitError;
    const updated: EvalProposal = {
      ...proposal,
      target: resolved.target,
      name: resolved.name,
      status: "promoted",
      promotedAt: this.now(),
      promotedPath,
      previousContent,
      updatedAt: this.now(),
      ...(gitCommit ? { gitCommit } : {}),
      ...(gitError ? { gitError } : {}),
    };
    this.store.saveProposal(updated);
    this.attachProposalToCycle(updated, {
      kind: "proposal.promoted",
      actor: "user",
      message: `批准晋升 ${updated.kind}/${updated.name} → ${promotedPath}`,
    });
    return updated;
  }

  rejectProposal(id: string, input: RejectProposalInput = {}): EvalProposal {
    const proposal = this.requireProposal(id);
    this.assertSuiteCycleActive(proposal.suiteId, "驳回提案");
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "提案已晋升，不能驳回");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "提案已驳回");
    const reason = input.reason?.trim();
    const updated: EvalProposal = {
      ...proposal,
      status: "rejected",
      ...(reason ? { rejectReason: reason } : {}),
      updatedAt: this.now(),
    };
    this.store.saveProposal(updated);
    this.attachProposalToCycle(updated, {
      kind: "proposal.rejected",
      actor: "user",
      message: `驳回候选 ${updated.kind}/${updated.name}${reason ? `：${reason}` : ""}`,
    });
    return updated;
  }

  // -------------------------------------------------------------------------
  // Chain analysis + single-candidate reflection (Phase 2)
  // -------------------------------------------------------------------------

  listDiagnoses(): EvalDiagnosis[] {
    return this.store.listDiagnoses();
  }

  private requireDiagnosis(id: string): EvalDiagnosis {
    const diagnosis = this.store.getDiagnosis(id);
    if (!diagnosis) throw new RuntimeError("NOT_FOUND", `诊断不存在：${id}`);
    return diagnosis;
  }

  getDiagnosis(id: string): EvalDiagnosis {
    return this.requireDiagnosis(id);
  }

  /** Delete one persisted diagnosis. Related suites / proposals / evolutions are kept; cycles drop the diagnosis link. */
  deleteDiagnosis(id: string): void {
    this.requireDiagnosis(id);
    if (!this.store.deleteDiagnosis(id)) throw new RuntimeError("NOT_FOUND", `诊断不存在：${id}`);
    for (const cycle of this.store.listCycles()) {
      if (cycle.diagnosisId !== id) continue;
      const next: EvalCycle = { ...cycle, updatedAt: this.now() };
      delete next.diagnosisId;
      this.store.saveCycle(next);
    }
  }

  /** One-off isolated model call used by analysis / reflection; never touches live sessions or MCP. */
  private async completeModelText(
    modelRef: string | null,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs = 180_000,
    signal?: AbortSignal,
    budgetKind: "diagnosis" | "reflection" | "other" = "other",
  ): Promise<string> {
    const effectiveTimeout = budgetModelTimeoutMs(timeoutMs, budgetKind);
    const budgetReservation = reserveBudgetModelCall(budgetKind, {
      timeoutMs: effectiveTimeout,
      ...(signal ? { signal } : {}),
    });
    const scratch = path.join(this.store.sandboxDir, `analysis-${crypto.randomBytes(4).toString("hex")}`);
    const sandbox = path.join(scratch, "workspace");
    const sessionsDir = path.join(scratch, "sessions");
    const startedAt = this.now();
    let result: KernelIsolatedRunResult | null = null;
    let failure: unknown;
    let aborted = false;
    try {
      result = await this.kernel.runIsolated({
        workspace: sandbox,
        sessionsDir,
        prompt: userPrompt,
        promptAppend: systemPrompt,
        ...(modelRef ? { model: modelRef } : {}),
        timeoutMs: effectiveTimeout,
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted || (result.stopReason === "aborted" && signal)) {
        aborted = true;
        throw new Error("已取消");
      }
      if (result.stopReason !== "completed" || result.error) {
        throw new RuntimeError(
          "KERNEL_ERROR",
          `模型调用失败：${result.stopReason}${result.error ? `：${result.error}` : ""}`,
        );
      }
      return result.finalText ?? "";
    } catch (err) {
      failure = err;
      if (signal?.aborted || (err instanceof Error && err.message === "已取消")) aborted = true;
      throw err;
    } finally {
      settleBudgetModelCall(budgetReservation, {
        result,
        ...(failure !== undefined ? { error: failure } : {}),
        aborted,
        durationMs: this.now() - startedAt,
      });
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Analyze a selected slice of a recorded scenario session with the configured analysis model.
   * Produces a persisted structured diagnosis, MCP advice drafts and unconfirmed target task drafts.
   */
  async analyzeSession(params: {
    input: CreateEvalDiagnosisInput;
    scenario: Scenario;
    entries: SessionEntryView[];
    sessionId: string;
    signal?: AbortSignal;
  }): Promise<EvalDiagnosis> {
    const { input, scenario, entries, sessionId, signal } = params;
    if (input.turnRange && input.timeRange) {
      throw new RuntimeError("INVALID_COMMAND", "不能同时指定轮次范围与时间段");
    }
    const now = this.now();
    const range =
      input.turnRange || input.timeRange
        ? {
            ...(input.turnRange ? { turnRange: input.turnRange } : {}),
            ...(input.timeRange ? { timeRange: input.timeRange } : {}),
          }
        : undefined;
    const scope = selectAnalysisScope(entries, range);
    if (scope.entries.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "所选范围没有可用的对话条目，无法进行链路分析");
    }
    const extractOptions = {
      sessionId,
      split: "target" as const,
      ...(input.checks && input.checks.length > 0 ? { checks: input.checks } : {}),
      ...(input.turnRange
        ? { turnRange: input.turnRange }
        : input.timeRange
          ? { timeRange: input.timeRange }
          : { includeAllTurns: true }),
      now,
      originalOrdinals: scope.originalOrdinals,
    };
    const selectedTasks = extractEvalTasksFromSession(scope.entries, { ...extractOptions, includeUnchecked: true });
    if (selectedTasks.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "会话中没有可用的用户消息，无法进行链路分析");
    }
    const prompts = [...this.scenarioPrompts(scenario.id), ...this.store.listActivePrompts()];
    const systemPrompt = buildAnalysisSystemPrompt();
    const userPrompt = buildAnalysisUserPrompt({
      scenario,
      prompts,
      entries: scope.entries,
      originalOrdinals: scope.originalOrdinals,
      sessionId,
      skills: this.skillContentsFor(scenario),
      ...(input.problemNote?.trim() ? { problemNote: input.problemNote.trim() } : {}),
    });
    const modelRef = this.resolveAnalysisModel(scenario);
    const text = await this.completeModelText(modelRef, systemPrompt, userPrompt, 180_000, signal, "diagnosis");
    if (signal?.aborted) throw new Error("已取消");
    const parsed = parseAnalysisResponse(text);
    const diagnosisId = genId("diag");
    const scopedEntryIds = new Set(scope.entryIds);
    const findings: EvalDiagnosisFinding[] = parsed.findings.map((item, index) => {
      const scopedEvidence = item.finding.evidence.filter(
        (evidence) => !evidence.entryId || scopedEntryIds.has(evidence.entryId),
      );
      const finding: EvalDiagnosisFinding = {
        id: `f${index + 1}`,
        ...item.finding,
        evidence: scopedEvidence,
      };
      const suggestedTargets = suggestedTargetsForFinding(item.finding, true);
      if (suggestedTargets.length > 0) finding.suggestedTargets = suggestedTargets;
      else delete finding.suggestedTargets;
      return finding;
    });
    const adviceIds: string[] = [];
    parsed.findings.forEach((item, index) => {
      const finding = findings[index]!;
      const wantsAdvice =
        finding.category === "mcp" ||
        (finding.category === "mixed" && item.advice !== undefined && isMcpAdvice(item.advice));
      if (!wantsAdvice) return;
      const advice = item.advice ?? {};
      const layer: EvalAdviceLayer = advice.layer ?? "tool";
      const suggestion = (advice.suggestion ?? finding.suggestion ?? finding.rootCause).trim() || finding.rootCause;
      const entryIds = finding.evidence
        .map((e) => e.entryId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      const created = this.advice.create({
        scenarioId: scenario.id,
        source: {
          sessionId,
          ...(entryIds.length > 0 ? { entryIds } : {}),
          analysisId: diagnosisId,
          findingId: finding.id,
        },
        layer,
        ...(advice.server ? { server: advice.server } : {}),
        ...(advice.tool ? { tool: advice.tool } : {}),
        category: (advice.category ?? (finding.category === "mcp" ? "mcp_issue" : "mixed_mcp_issue")).slice(0, 80),
        finding: finding.rootCause.slice(0, 4000),
        suggestion: suggestion.slice(0, 4000),
        ...(advice.configPatch !== undefined ? { configPatch: advice.configPatch } : {}),
        evidence: finding.evidence.map((e) => ({
          sessionId,
          ...(e.entryId ? { entryId: e.entryId } : {}),
          excerpt: e.excerpt,
        })),
        confidence: finding.confidence,
      });
      adviceIds.push(created.id);
    });
    const taskDrafts = buildDiagnosisTaskDrafts(
      selectedTasks,
      findings,
      diagnosisId,
      sessionId,
      now,
      scope.entries,
      scope.originalOrdinals,
    );
    const entryIds = scope.entryIds;
    const diagnosis: EvalDiagnosis = {
      id: diagnosisId,
      scenarioId: scenario.id,
      source: {
        sessionId,
        ...(input.turnRange ? { turnRange: input.turnRange } : {}),
        ...(input.timeRange ? { timeRange: input.timeRange } : {}),
        ...(entryIds.length > 0 ? { entryIds } : {}),
        ...(input.problemNote?.trim() ? { problemNote: input.problemNote.trim() } : {}),
      },
      ...(modelRef ? { model: modelRef } : {}),
      summary: parsed.summary,
      findings,
      ...(taskDrafts.length > 0 ? { taskDrafts } : {}),
      ...(adviceIds.length > 0 ? { adviceIds } : {}),
      createdAt: now,
    };
    this.store.saveDiagnosis(diagnosis);
    return diagnosis;
  }

  createSuiteFromDiagnosis(diagnosisId: string, input: CreateEvalSuiteFromDiagnosisInput): EvalSuite {
    const diagnosis = this.requireDiagnosis(diagnosisId);
    if (!diagnosis.taskDrafts || diagnosis.taskDrafts.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "该诊断没有可用的任务草稿（仅 MCP 或不可改进发现时不会生成任务草稿）");
    }
    const description =
      input.description?.trim() ||
      `来自链路诊断 ${diagnosis.id}（场景 ${diagnosis.scenarioId}）：${diagnosis.summary.slice(0, 300)}`;
    return this.createSuite({
      id: input.suiteId,
      name: input.name,
      description,
      ...(input.passThreshold !== undefined ? { passThreshold: input.passThreshold } : {}),
      scenarioId: diagnosis.scenarioId,
      tasks: diagnosis.taskDrafts,
    });
  }

  /**
   * Single-candidate reflection loop (Phase 2, non-iterative): run baseline on the suite for feedback,
   * ask the analysis model for one candidate edit, materialize a proposal draft (origin.analysisId),
   * then evaluate it on target + regression + holdout through the normal gate.
   */
  async generateCandidateFromDiagnosis(
    diagnosisId: string,
    input: GenerateEvalCandidateInput,
    opts: {
      quick?: boolean;
      /** Automatic progression must take a full working baseline before a quick check. */
      requireFullBaseline?: boolean;
      signal?: AbortSignal;
      onProgress?: (done: number, total: number, message?: string) => void;
    } = {},
  ): Promise<EvalProposal> {
    const diagnosis = this.requireDiagnosis(diagnosisId);
    const suite = this.requireSuite(input.suiteId);
    if (!suite.scenarioId || suite.scenarioId !== diagnosis.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "候选生成需要绑定到诊断对应场景的任务集");
    }
    this.assertCriteria(suite);
    reflectionSuite(suite);
    const editableTargets = this.editableTargets(suite);
    if (editableTargets.length === 0) {
      throw new RuntimeError("INVALID_STATE", "没有可编辑的 target 用例，无法生成候选（请补充 split=target 的任务）");
    }
    const scenario = this.requireScenario(suite.scenarioId);
    const quickDeadline = opts.quick ? AbortSignal.timeout(150_000) : undefined;
    const signal = quickDeadline && opts.signal ? AbortSignal.any([quickDeadline, opts.signal]) : quickDeadline ?? opts.signal;
    const signalOpt = signal ? { signal } : {};
    // Use the full suite's replay mode so a quick result previews the same fixture policy as full evaluation.
    const quickMock = Boolean(opts.quick && suite.tasks.some(task => task.mcpReplaySelection?.mode === "baseline_mock"));
    let quickBaseline = opts.quick ? this.lockedBaseline(suite, quickMock) : null;
    if (opts.quick && !quickBaseline && opts.requireFullBaseline) {
      // Auto progression: never infer suite saturation from a single quick task baseline.
      if (signal?.aborted) throw new Error("已取消");
      const fullBaseline = await this.runEval(
        { suiteId: suite.id, ...(quickMock ? { mcpMock: true } : {}) },
        { baseline: "if-missing", ...signalOpt },
      );
      if (signal?.aborted || fullBaseline.error === "已取消") throw new Error("已取消");
      const fullError = this.baselineError(fullBaseline);
      if (fullError) throw new RuntimeError("INVALID_STATE", fullError);
      quickBaseline = this.lockedBaseline(suite, quickMock) ?? fullBaseline;
    }
    const targets = opts.quick ? editableTargets : [];
    const focus = targets.find(task => quickBaseline?.results.find(result => result.taskId === task.id)?.score !== 1) ?? targets[0];
    if (opts.quick && !focus) throw new RuntimeError("INVALID_COMMAND", "快速验证需要至少一个可编辑的目标用例（target）");
    const quickSuite = focus ? { ...suite, tasks: [{ ...focus, timeoutMs: Math.min(focus.timeoutMs ?? 90_000, 90_000) }] } : null;
    const setStage = (phase: EvalDiagnosisStage["phase"], message: string, done = 0) => {
      this.store.saveDiagnosis({ ...diagnosis, generationStage: { phase, message, updatedAt: this.now() } });
      opts.onProgress?.(done, 3, message);
    };
    try {
      if (signal?.aborted) throw new Error("已取消");
      setStage("baseline", focus ? `快速验证：获取目标用例 ${focus.id} 的基线` : "运行基线获取失败反馈（隔离评测中）", 0);
      const prior = quickSuite ? [] : this.store.listProposals().filter(p => p.suiteId === suite.id && p.origin?.analysisId === diagnosis.id)
        .sort((a, b) => (b.evaluatedAt ?? 0) - (a.evaluatedAt ?? 0));
      const priorId = prior.find(p => p.baselineRunId)?.baselineRunId;
      const priorBaseline = !this.cycleForSuite(suite.id) && priorId ? this.store.getRun(priorId) : null;
      const baselineRun = quickSuite && focus
        ? (quickBaseline?.results.some(result => result.taskId === focus.id) ? quickBaseline
          : await this.executeSuiteRun(quickSuite, scenario, null, { transient: {}, ...signalOpt }))
        : this.lockedBaseline(suite) ?? (priorBaseline && !priorBaseline.mcpMock &&
          this.canReuseBaseline(priorBaseline, suite) ? priorBaseline
          : await this.runEval({ suiteId: suite.id }, { baseline: "if-missing", ...signalOpt }));
      if (signal?.aborted || baselineRun.error === "已取消") throw new Error("已取消");
      const baselineError = this.baselineError(baselineRun);
      if (baselineError) throw new RuntimeError("INVALID_STATE", baselineError);
      // Full mode requires every editable target to be full score; quick mode can only judge
      // saturation when the run actually covered the full suite (a single passing task is not enough).
      const baselineCoversSuite = suite.tasks.every(task => baselineRun.results.some(result => result.taskId === task.id));
      if ((!opts.quick || baselineCoversSuite) && this.targetSaturated(baselineRun, suite)) {
        throw new RuntimeError("INVALID_STATE", "基线全部可编辑目标用例已满分，当前问题未复现（not_reproduced），请复查任务集");
      }
      const sameBaseline = prior.filter(p => p.baselineRunId === baselineRun.id);
      if (this.repeatedTargetFailure(baselineRun, suite, sameBaseline.map(p => p.evalRunId).reverse())) {
        throw new RuntimeError("INVALID_STATE", "两个不同候选在同一目标检查上未改善，请复查评分条件或修订任务");
      }
      opts.onProgress?.(1, 3, "基线运行完成");
      setStage("reflection", "反思模型生成候选（模型调用中）", 1);
      const systemPrompt = buildReflectionSystemPrompt();
      const userPrompt = buildReflectionUserPrompt({
        diagnosis,
        suite,
        ...(focus ? { focusTaskId: focus.id } : {}),
        baselineRun,
        scenario,
        scenarioPrompts: this.scenarioPrompts(scenario.id),
        globalPrompts: this.store.listActivePrompts(),
        skills: this.skillContentsFor(scenario),
      });
      const text = await this.completeModelText(
        this.resolveAnalysisModel(scenario),
        systemPrompt,
        userPrompt,
        quickSuite ? 45_000 : 180_000,
        signal,
        "reflection",
      );
      if (signal?.aborted) throw new Error("已取消");
      const draft = parseReflectionResponse(text);
      const resolvedDraft = resolveCandidateTarget(suite, draft);
      const blocking = blockingMechanicalFailures(this.mechanicalChecksFor(resolvedDraft, scenario));
      if (blocking.length > 0) {
        const cycle = this.cycleForSuite(suite.id);
        if (cycle) {
          this.updateCycle(cycle.id, {}, {
            kind: "candidate.rejected_by_checks",
            actor: "system",
            message: `候选未通过机械检查：${formatMechanicalFailures(blocking)}`,
            ref: { type: "eval_suite", id: suite.id },
          });
        }
        throw new RuntimeError("INVALID_COMMAND", `机械检查未通过：${formatMechanicalFailures(blocking)}`);
      }
      const proposalInput: CreateEvalProposalInput = {
        kind: draft.kind,
        target: draft.target,
        ...(draft.name !== undefined ? { name: draft.name } : {}),
        content: draft.content,
        suiteId: suite.id,
        ...(draft.rationale ? { rationale: draft.rationale } : {}),
        origin: { analysisId: diagnosis.id },
      };
      const createReservedProposal = (): EvalProposal => {
        const reservation = reserveBudgetCandidate();
        let proposal: EvalProposal;
        try {
          proposal = this.createProposal(proposalInput);
        } catch (err) {
          settleBudgetCandidate(reservation, { created: false, aborted: signal?.aborted });
          throw err;
        }
        settleBudgetCandidate(reservation, { created: true });
        return proposal;
      };
      if (focus && quickSuite) {
        const baselineResult = baselineRun.results.find(result => result.taskId === focus.id)!;
        setStage("evaluation", `快速验证：隔离运行候选，仅测 ${focus.id}`, 2);
        const candidateRun = await this.executeSuiteRun(quickSuite, scenario, resolvedDraft, {
          transient: quickMock ? { baselineReplay: baselineResult.capturedMcpReplay ?? [] } : {},
          ...signalOpt,
        });
        if (signal?.aborted) throw new Error("已取消");
        const result = candidateRun.results[0];
        if (candidateRun.status !== "completed" || !result || result.error) {
          throw new RuntimeError("KERNEL_ERROR", `快速验证未完成：${result?.error ?? candidateRun.error ?? candidateRun.status}`);
        }
        const boundCycle = this.cycleForSuite(suite.id);
        if (this.baselineStaleReason(baselineRun, this.requireSuite(suite.id)) ||
            candidateRun.environmentDigest !== baselineRun.environmentDigest ||
            (boundCycle !== null && boundCycle !== undefined && boundCycle.diagnosisId !== diagnosis.id)) {
          throw new RuntimeError("INVALID_STATE", "快速验证期间任务集、环境或诊断已变更，请重试");
        }
        const gate = evaluateGate(baselineRun, candidateRun, quickSuite);
        const proposal = createReservedProposal();
        proposal.quickCheck = {
          taskId: focus.id, baselineScore: baselineResult.score, candidateScore: result.score,
          passed: gate.passed, reasons: gate.reasons,
          ...(gate.reasonCodes.length > 0 ? { reasonCodes: gate.reasonCodes } : {}),
          mcpMock: quickMock,
        };
        this.store.saveProposal(proposal);
        opts.onProgress?.(3, 3, "快速验证完成，候选仍为草稿");
        return proposal;
      }
      const proposal = createReservedProposal();
      setStage("evaluation", "评测候选（基线 + 候选对比，隔离评测中）", 2);
      const evaluated = await this.evaluateProposal(proposal.id, {}, {
        baselineRun,
        ...signalOpt,
        ...(opts.onProgress
          ? { onProgress: (done: number, total: number) => opts.onProgress?.(2, 3, `评测候选 ${done}/${total}`) }
          : {}),
      });
      opts.onProgress?.(3, 3, "候选评测完成");
      return evaluated;
    } catch (err) {
      if (quickDeadline?.aborted && !opts.signal?.aborted) {
        throw new RuntimeError("KERNEL_ERROR", "快速验证超过 150 秒，已停止，不会自动重试");
      }
      throw err;
    } finally {
      const latest = this.store.getDiagnosis(diagnosisId);
      if (latest?.generationStage) {
        const cleared: EvalDiagnosis = { ...latest };
        delete cleared.generationStage;
        this.store.saveDiagnosis(cleared);
      }
    }
  }

  // -------------------------------------------------------------------------
  // GEPA evolution (Phase 3)
  // -------------------------------------------------------------------------

  listEvolutions(): EvolutionRun[] {
    return this.store.listEvolutions();
  }

  private requireEvolution(id: string): EvolutionRun {
    const evolution = this.store.getEvolution(id);
    if (!evolution) throw new RuntimeError("NOT_FOUND", `演化运行不存在：${id}`);
    return evolution;
  }

  getEvolution(id: string): EvolutionRun {
    return this.requireEvolution(id);
  }

  private prepareEvolution(input: CreateEvolutionRunInput): {
    suite: EvalSuite;
    scenario: Scenario | null;
    diagnosis: EvalDiagnosis | null;
    seeds?: EvolutionSeedCandidate[];
  } {
    if (!input.analysisId && (!input.seeds || input.seeds.length === 0)) {
      throw new RuntimeError("INVALID_COMMAND", "演化需要 analysisId 或至少一个种子候选（seeds）");
    }
    const suite = this.requireSuite(input.suiteId);
    this.assertCriteria(suite);
    reflectionSuite(suite);
    this.assertSuiteCycleActive(suite.id, "启动演化");
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    let diagnosis: EvalDiagnosis | null = null;
    if (input.analysisId) {
      diagnosis = this.requireDiagnosis(input.analysisId);
      if (!suite.scenarioId || diagnosis.scenarioId !== suite.scenarioId) {
        throw new RuntimeError("INVALID_COMMAND", "诊断与任务集必须绑定到同一场景");
      }
    }
    if (input.seeds) {
      for (const seed of input.seeds) {
        resolveCandidateTarget(suite, seed);
      }
    }
    if (!input.mcpMock && suite.tasks.some((task) => task.mcpReplaySelection?.mode === "baseline_mock")) {
      throw new RuntimeError("INVALID_COMMAND", "任务集包含需要基线 MCP 回放（baseline_mock）的任务，请开启 MCP mock 后演化");
    }
    return { suite, scenario, diagnosis, ...(input.seeds ? { seeds: input.seeds } : {}) };
  }

  private newEvolutionRecord(
    input: CreateEvolutionRunInput,
    scenario: Scenario | null,
    status: "queued" | "running",
  ): EvolutionRun {
    const now = this.now();
    return {
      id: genId("evo"),
      ...(scenario ? { scenarioId: scenario.id } : {}),
      suiteId: input.suiteId,
      ...(input.analysisId ? { analysisId: input.analysisId } : {}),
      mcpMock: Boolean(input.mcpMock),
      status,
      objective: resolveEvolutionObjective(input.objective),
      budget: resolveEvolutionBudget(input.budget),
      generation: 0,
      candidates: [],
      frontier: [],
      events: [],
      startedAt: now,
    };
  }

  /**
   * Core GEPA loop (also used by resume): baseline (with optional MCP mock fixture capture),
   * seed pool (explicit seeds and/or a diagnosis-derived analysis seed), generations of
   * Pareto-front parent selection + reflection mutation/merge + isolated full-suite evaluation,
   * Pareto frontier maintenance, budget/early-stop/cancel handling and persisted checkpoints.
   */
  private async executeEvolutionRecord(
    evolution: EvolutionRun,
    suite: EvalSuite,
    scenario: Scenario | null,
    diagnosis: EvalDiagnosis | null,
    seedInputs: EvolutionSeedCandidate[] | undefined,
    opts: {
      signal?: AbortSignal;
      progress?: (done: number, total: number, message?: string) => void;
      resume?: boolean;
    } = {},
  ): Promise<EvolutionRun> {
    const signal = opts.signal;
    const wallStart = Date.now();
    const stored = this.store.getEvolution(evolution.id) ?? evolution;
    let current: EvolutionRun = {
      ...stored,
      status: "running",
      events: [...(stored.events ?? [])],
      ...(stored.startedAt ? {} : { startedAt: this.now() }),
    };
    delete current.finishedAt;
    delete current.error;
    delete current.stopReason;
    const wallBase = stored.cost?.wallClockMs ?? 0;
    const elapsedWall = () => wallBase + (Date.now() - wallStart);
    const cost: { evalRuns: number; reflectionCalls: number; tokens?: number; wallClockMs?: number } = stored.cost
      ? { ...stored.cost }
      : {
          evalRuns: (stored.baselineRunId ? 1 : 0) + stored.candidates.filter((c) => c.runId).length,
          reflectionCalls:
            stored.candidates.filter((c) => c.origin === "reflection" || c.origin === "merge").length +
            (stored.candidates.some((c) => c.origin === "analysis") ? 1 : 0),
        };
    const maxGenerations = current.budget.maxGenerations;
    const maxEvalRuns = current.budget.maxEvalRuns;
    const maxCandidates = current.budget.maxCandidates ?? 20;
    const maxReflectionCalls = current.budget.maxReflectionCalls ?? Number.POSITIVE_INFINITY;
    const wallClockMs = current.budget.wallClockMs ?? Number.POSITIVE_INFINITY;

    class StopEvolution extends Error {
      constructor(public readonly reason: EvolutionStopReason) {
        super(reason);
      }
    }
    const throwIfAborted = () => {
      if (signal?.aborted) throw new StopEvolution("cancelled");
    };
    const save = () => {
      cost.wallClockMs = elapsedWall();
      current = { ...current, cost: { ...cost } };
      this.store.saveEvolution(current);
    };
    const appendEvent = (
      phase: EvolutionStagePhase,
      message: string,
      extra: { generation?: number; candidateId?: string; taskId?: string } = {},
    ) => {
      const event: EvolutionEvent = {
        id: genId("evt"),
        ts: this.now(),
        phase,
        message,
        ...(extra.generation !== undefined ? { generation: extra.generation } : {}),
        ...(extra.candidateId ? { candidateId: extra.candidateId } : {}),
        ...(extra.taskId ? { taskId: extra.taskId } : {}),
      };
      const list = [...(current.events ?? []), event];
      current.events = list.length > 200 ? list.slice(list.length - 200) : list;
    };
    const setStage = (
      phase: EvolutionStagePhase,
      message: string,
      extra: { generation?: number; candidateId?: string } = {},
    ) => {
      const now = this.now();
      current.stage = {
        phase,
        message,
        updatedAt: now,
        stepStartedAt: now,
        ...(extra.generation !== undefined ? { generation: extra.generation } : {}),
        ...(extra.candidateId ? { candidateId: extra.candidateId } : {}),
        evalRuns: cost.evalRuns,
        maxEvalRuns,
      };
      appendEvent(phase, message, extra);
      save();
      opts.progress?.(cost.evalRuns, maxEvalRuns, message);
    };
    const updateStage = (
      message: string,
      patch: {
        generation?: number;
        candidateId?: string;
        taskId?: string;
        taskIndex?: number;
        taskTotal?: number;
        clearTask?: boolean;
      } = {},
    ) => {
      if (!current.stage) return;
      const base: EvolutionStage = {
        ...current.stage,
        message,
        updatedAt: this.now(),
        stepStartedAt: current.stage.stepStartedAt ?? current.stage.updatedAt,
        ...(patch.generation !== undefined ? { generation: patch.generation } : {}),
        ...(patch.candidateId ? { candidateId: patch.candidateId } : {}),
        evalRuns: cost.evalRuns,
        maxEvalRuns,
      };
      if (patch.clearTask) {
        delete base.taskId;
        delete base.taskIndex;
        delete base.taskTotal;
      } else {
        if (patch.taskId !== undefined) base.taskId = patch.taskId;
        if (patch.taskIndex !== undefined) base.taskIndex = patch.taskIndex;
        if (patch.taskTotal !== undefined) base.taskTotal = patch.taskTotal;
      }
      current.stage = base;
      appendEvent(base.phase, message, {
        ...(base.generation !== undefined ? { generation: base.generation } : {}),
        ...(base.candidateId ? { candidateId: base.candidateId } : {}),
        ...(patch.taskId ? { taskId: patch.taskId } : {}),
      });
      save();
      opts.progress?.(cost.evalRuns, maxEvalRuns, message);
    };
    const visibleSuite = reflectionSuite(suite);
    const hasHoldout = visibleSuite.tasks.length < suite.tasks.length;
    const searchCandidates = new Map<string, EvolutionCandidate>();
    let baselineRun: EvalRun | null = null;
    const refreshDerived = () => {
      // Persist the search frontier as well: it supplies seeds when a user
      // continues an evolution. Full-suite gate results remain on the candidates.
      if (hasHoldout && baselineRun) {
        for (const candidate of current.candidates) {
          if (!candidate.runId || searchCandidates.has(candidate.id)) continue;
          const run = this.store.getRun(candidate.runId);
          if (!run) continue;
          searchCandidates.set(candidate.id, {
            ...candidate,
            feasible: evaluateGate(baselineRun, run, visibleSuite, current.objective.epsilon).passed,
            editableScore: computeEditableScore(candidate.perTask, visibleSuite),
          });
        }
        current.frontier = computeParetoFrontier([...searchCandidates.values()], visibleSuite);
      } else {
        current.frontier = computeParetoFrontier(current.candidates, visibleSuite);
      }
      const best = pickBestCandidate(current.candidates, current.frontier);
      if (best) current.bestCandidateId = best;
      else delete current.bestCandidateId;
      save();
    };

    if (opts.resume) {
      setStage(
        "baseline",
        `恢复演化：已载入检查点（已有候选 ${current.candidates.length} 个，${current.baselineRunId ? "复用已有基线" : "重跑基线"}）`,
      );
    } else {
      appendEvent("baseline", `演化开始：预算代数 ${maxGenerations} / 评测 ${maxEvalRuns} / 候选 ${maxCandidates}`);
      save();
    }
    try {
      // Freeze the live environment at the first run. Every baseline, seed, generation and
      // resumed run for this evolution reads this snapshot rather than mutable live files.
      const snapshot = this.loadEvolutionSnapshot(current.id) ?? this.captureEvolutionSnapshot(current.id, scenario);
      const evolutionScenario = snapshot.scenario;
      // --- Baseline (reused on resume; MCP mock fixture sets pinned for every candidate) ---
      let fixtureMap: Record<string, string> = { ...(current.fixtureSetIds ?? {}) };
      if (opts.resume && current.baselineRunId) {
        baselineRun = this.store.getRun(current.baselineRunId);
        if (!baselineRun || baselineRun.status !== "completed") {
          throw new RuntimeError("INVALID_STATE", "基线运行不存在或未完成，无法恢复演化");
        }
        if (!this.isSuiteRevisionFresh(baselineRun, suite) || this.baselineError(baselineRun) || baselineRun.environmentDigest !== snapshot.digest) {
          throw new RuntimeError("INVALID_STATE", "演化快照或评分规则与基线不一致，请重新启动演化");
        }
        appendEvent("baseline", `复用已完成的演化基线 ${baselineRun.id}（得分 ${baselineRun.score ?? "-"}）`);
        save();
      } else {
        throwIfAborted();
        setStage(
          "baseline",
          `${current.mcpMock ? "运行演化基线（MCP mock 捕获中）" : "运行演化基线（隔离评测中）"}：共 ${suite.tasks.length} 个任务`,
        );
        const reusableLocked = this.lockedBaseline(suite, Boolean(current.mcpMock));
        const locked = reusableLocked && reusableLocked.environmentDigest === snapshot.digest ? reusableLocked : null;
        const baseline = locked ?? await this.executeSuiteRun(suite, evolutionScenario, null, {
          fixtureMode: "recorded",
          snapshot,
          evolutionRunId: current.id,
          ...(current.mcpMock ? { mcpMock: true } : {}),
          ...(signal ? { signal } : {}),
          onTaskStart: (taskId, index, total) => {
            updateStage(`演化基线：任务 ${taskId} 执行中（${index + 1}/${total}，模型调用中）`, {
              taskId,
              taskIndex: index,
              taskTotal: total,
            });
          },
          onProgress: (done, total, taskId) => {
            updateStage(`演化基线：任务 ${taskId} 完成（${done}/${total}）`, {
              taskId,
              taskIndex: Math.max(0, done - 1),
              taskTotal: total,
            });
          },
        });
        throwIfAborted();
        if (!locked) cost.evalRuns += 1;
        if (!locked && baseline.usage?.totalTokens !== undefined) cost.tokens = (cost.tokens ?? 0) + baseline.usage.totalTokens;
        if (baseline.status !== "completed" || baseline.results.some((result) => Boolean(result.error))) {
          const firstError = baseline.results.find((result) => result.error)?.error;
          throw new Error(`基线运行失败：${baseline.error ?? firstError ?? baseline.status}`);
        }
        baselineRun = baseline;
        current.baselineRunId = baseline.id;
        if (!locked) this.recordBaselineRun(suite, baseline, "if-missing");
        if (current.mcpMock) {
          const sets = this.captureBaselineFixtures(baseline, suite, current.id);
          fixtureMap = {};
          for (const set of sets) {
            if (set.taskId) fixtureMap[set.taskId] = set.id;
          }
          current.fixtureSetIds = fixtureMap;
        }
        updateStage(`演化基线完成：得分 ${baseline.score ?? "-"}，任务 ${baseline.results.length}/${suite.tasks.length}`);
      }
      if (current.mcpMock && baselineRun && (!current.fixtureSetIds || Object.keys(current.fixtureSetIds).length === 0)) {
        const sets = this.captureBaselineFixtures(baselineRun, suite, current.id);
        const map: Record<string, string> = {};
        for (const set of sets) {
          if (set.taskId) map[set.taskId] = set.id;
        }
        current.fixtureSetIds = map;
        fixtureMap = map;
        save();
      }
      const baseline = baselineRun!;
      const baselineError = this.baselineError(baseline);
      if (baselineError) throw new RuntimeError("INVALID_STATE", baselineError);
      if (this.targetSaturated(baseline, suite)) {
        appendEvent("baseline", "基线目标用例已满分，当前问题未复现（not_reproduced），请复查任务集");
        throw new StopEvolution("completed");
      }

      const evaluateCandidate = async (candidate: EvolutionCandidate): Promise<void> => {
        if (cost.evalRuns >= maxEvalRuns) {
          candidate.error = "评测预算已用尽";
          candidate.feasible = false;
          candidate.eliminatedBy = "eval_budget";
          delete candidate.evaluating;
          appendEvent("evaluation", `候选 ${candidate.id} 跳过评估：评测预算已用尽（${cost.evalRuns}/${maxEvalRuns}）`, {
            generation: candidate.generation,
            candidateId: candidate.id,
          });
          save();
          return;
        }
        try {
          throwIfAborted();
          setStage(
            "evaluation",
            `评估候选 ${candidate.id}（${formatEvolutionCandidateRef(candidate)}，${candidate.origin}，第 ${candidate.generation} 代）`,
            {
              generation: candidate.generation,
              candidateId: candidate.id,
            },
          );
          const resolved = resolveCandidateTarget(suite, {
            kind: candidate.kind,
            target: candidate.target,
            ...(candidate.name !== undefined ? { name: candidate.name } : {}),
            content: candidate.content,
          });
          const checks = this.mechanicalChecksFor(resolved, evolutionScenario, snapshot);
          candidate.mechanicalChecks = checks;
          const blocking = blockingMechanicalFailures(checks);
          if (blocking.length > 0) {
            candidate.error = `机械检查未通过：${formatMechanicalFailures(blocking)}`;
            candidate.feasible = false;
            candidate.eliminatedBy = "mechanical_checks";
            delete candidate.evaluating;
            updateStage(`候选 ${candidate.id} 机械检查未通过：${formatMechanicalFailures(blocking)}`, {
              generation: candidate.generation,
              candidateId: candidate.id,
              clearTask: true,
            });
            return;
          }
          const run = await this.executeSuiteRun(suite, evolutionScenario, resolved, {
            ...(current.mcpMock
              ? { fixtureMode: "baseline" as const, fixtureSetIds: fixtureMap, mcpMock: true }
              : {}),
            snapshot,
            evolutionRunId: current.id,
            candidateId: candidate.id,
            ...(signal ? { signal } : {}),
            onTaskStart: (taskId, index, total) => {
              updateStage(`候选 ${candidate.id}：任务 ${taskId} 执行中（${index + 1}/${total}，模型调用中）`, {
                generation: candidate.generation,
                candidateId: candidate.id,
                taskId,
                taskIndex: index,
                taskTotal: total,
              });
            },
            onProgress: (done, total, taskId) => {
              updateStage(`候选 ${candidate.id}：任务 ${taskId} 完成（${done}/${total}）`, {
                generation: candidate.generation,
                candidateId: candidate.id,
                taskId,
                taskIndex: Math.max(0, done - 1),
                taskTotal: total,
              });
            },
          });
          throwIfAborted();
          cost.evalRuns += 1;
          if (run.usage?.totalTokens !== undefined) cost.tokens = (cost.tokens ?? 0) + run.usage.totalTokens;
          candidate.runId = run.id;
          candidate.perTask = { ...(run.scoreVector ?? {}) };
          if (Object.keys(candidate.perTask).length === 0) {
            for (const result of run.results) candidate.perTask[result.taskId] = result.score;
          }
          const editableScore = run.editableScore ?? computeEditableScore(candidate.perTask, suite);
          if (editableScore !== undefined) candidate.editableScore = editableScore;
          const metrics = computeCandidateMetrics(editableScore, run);
          if (metrics) candidate.metrics = metrics;
          if (run.replay) candidate.replay = run.replay;
          if (run.environmentDigest !== baseline.environmentDigest) {
            throw new RuntimeError("INVALID_STATE", "评测环境已变更，请重新启动演化");
          }
          const gate = evaluateGate(baseline, run, suite, current.objective.epsilon);
          candidate.feasible = run.status === "completed" && gate.passed;
          if (run.status !== "completed" || run.error) {
            candidate.error = run.error ?? `运行状态：${run.status}`;
          }
          if (!gate.passed && gate.reasons.length > 0) candidate.eliminatedBy = gate.reasons.join("；");
          delete candidate.evaluating;
          updateStage(
            `候选 ${candidate.id} 评估完成：${formatEvolutionCandidateRef(candidate)}，可编辑均分 ${candidate.editableScore?.toFixed(2) ?? "-"}（${candidate.feasible ? "可行" : "不可行"}${candidate.eliminatedBy ? `：${candidate.eliminatedBy}` : ""}）`,
            { generation: candidate.generation, candidateId: candidate.id, clearTask: true },
          );
        } finally {
          delete candidate.evaluating;
        }
      };
      const evaluateCandidateForCheckpoint = async (candidate: EvolutionCandidate): Promise<void> => {
        try {
          await evaluateCandidate(candidate);
          if (this.repeatedTargetFailure(baseline, suite, current.candidates.map(c => c.runId))) {
            current.generation = candidate.generation;
            appendEvent("evaluation", "两个不同候选在同一目标检查上未改善，已暂停演化，请复查评分条件或修订任务");
            throw new StopEvolution("needs_review");
          }
        } catch (err) {
          if (err instanceof StopEvolution && err.reason === "cancelled") {
            current.candidates = current.candidates.filter((item) => item.id !== candidate.id);
          }
          throw err;
        }
      };

      // --- Seed pool ---
      if (current.candidates.length === 0) {
        const seedCandidates: Array<{
          kind: EvalCandidateKind;
          target: EvalCandidateTarget;
          name: string;
          content: string;
          rationale?: string;
          origin: "seed" | "analysis";
        }> = [];
        if (seedInputs) {
          for (const seed of seedInputs) {
            const resolved = resolveCandidateTarget(suite, seed);
            seedCandidates.push({
              kind: resolved.kind,
              target: resolved.target,
              name: resolved.name,
              content: resolved.content,
              ...(seed.rationale ? { rationale: seed.rationale } : {}),
              origin: "seed",
            });
          }
        }
        if (diagnosis) {
          const slots: Array<{ target: EvalCandidateTarget; name?: string }> = [];
          const seenSlots = new Set<string>();
          for (const finding of canUseReflectionDiagnosis(suite, diagnosis) ? diagnosis.findings : []) {
            for (const slot of suggestedTargetsForFinding(finding, Boolean(suite.scenarioId))) {
              const key = `${slot.target}:${slot.name ?? ""}`;
              if (seenSlots.has(key)) continue;
              seenSlots.add(key);
              slots.push(slot);
              if (slots.length >= 4) break;
            }
            if (slots.length >= 4) break;
          }
          if (slots.length === 0) {
            slots.push({ target: suite.scenarioId ? "scenario_prompt" : "global_prompt" });
          }
          const seedSkillContents = snapshot.skills;
          let seedError: unknown = null;
          for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
            const slot = slots[slotIndex]!;
            if (seedCandidates.length >= maxCandidates) break;
            if (cost.reflectionCalls >= maxReflectionCalls) {
              if (seedCandidates.length === 0) {
                throw new RuntimeError("INVALID_COMMAND", "反思预算不足，无法由诊断生成分析种子候选");
              }
              break;
            }
            throwIfAborted();
            const slotLabel = `${slot.target}${slot.name ? `/${slot.name}` : ""}`;
            setStage(
              "seed",
              `生成分析种子候选（${slotLabel}，第 ${slotIndex + 1}/${slots.length} 个槽位，反思模型调用中）`,
            );
            cost.reflectionCalls += 1;
            try {
              const text = await this.completeModelText(
                this.resolveAnalysisModel(evolutionScenario),
                buildReflectionSystemPrompt(),
                buildReflectionUserPrompt({
                  diagnosis,
                  suite,
                  baselineRun: baseline,
                  scenario: evolutionScenario,
                  scenarioPrompts: snapshot.scenarioPrompts,
                  globalPrompts: snapshot.globalPrompts,
                  skills: seedSkillContents,
                  targetSlot: slot,
                }),
                180_000,
                signal,
              );
              throwIfAborted();
              const parsed = parseReflectionResponse(text);
              const targetKind = slot.target.endsWith("_skill") ? "skill" : "prompt";
              const slotName = slot.name ?? parsed.name;
              const resolved = resolveCandidateTarget(suite, {
                kind: targetKind,
                target: slot.target,
                ...(slotName && slot.target !== "scenario_system_prompt" ? { name: slotName } : {}),
                content: parsed.content,
              });
              const duplicate = seedCandidates.some(
                (s) =>
                  s.kind === resolved.kind &&
                  s.target === resolved.target &&
                  s.name === resolved.name &&
                  s.content.trim() === resolved.content.trim(),
              );
              if (!duplicate) {
                seedCandidates.push({
                  kind: resolved.kind,
                  target: resolved.target,
                  name: resolved.name,
                  content: resolved.content,
                  ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
                  origin: "analysis",
                });
                appendEvent("seed", `种子候选已生成（${slotLabel}）：${formatEvolutionCandidateRef(resolved)}`);
              } else {
                appendEvent("seed", `种子候选与已有候选重复，跳过（${slotLabel}）`);
              }
              save();
            } catch (err) {
              if (err instanceof StopEvolution) throw err;
              if (signal?.aborted) throw new StopEvolution("cancelled");
              appendEvent(
                "seed",
                `种子候选生成失败（${slotLabel}）：${err instanceof Error ? err.message : String(err)}`,
              );
              save();
              if (seedError === null) seedError = err;
            }
          }
          if (seedCandidates.length === 0 && seedError !== null) throw seedError;
        }
        if (seedCandidates.length === 0) {
          throw new RuntimeError("INVALID_COMMAND", "没有可用的种子候选（请提供 seeds 或有效的 analysisId）");
        }
        for (const seed of seedCandidates) {
          throwIfAborted();
          if (current.candidates.length >= maxCandidates) break;
          const candidate: EvolutionCandidate = {
            id: genId("cand"),
            parents: [],
            generation: 0,
            origin: seed.origin,
            kind: seed.kind,
            target: seed.target,
            name: seed.name,
            content: seed.content,
            ...(seed.rationale ? { rationale: seed.rationale } : {}),
            perTask: {},
            feasible: false,
            evaluating: true,
            createdAt: this.now(),
          };
          current.candidates.push(candidate);
          await evaluateCandidateForCheckpoint(candidate);
          refreshDerived();
          throwIfAborted();
        }
      }

      // --- Generations (GEPA: Pareto front parent selection -> reflection mutate/merge -> evaluate) ---
      let stagnant = 0;
      while (true) {
        throwIfAborted();
        if (current.generation >= maxGenerations) {
          current.stopReason = "max_generations";
          break;
        }
        if (elapsedWall() >= wallClockMs) {
          current.stopReason = "wall_clock";
          break;
        }
        if (cost.evalRuns >= maxEvalRuns) {
          current.stopReason = "eval_budget";
          break;
        }
        if (current.candidates.length >= maxCandidates) {
          current.stopReason = "candidate_budget";
          break;
        }
        if (cost.reflectionCalls >= maxReflectionCalls) {
          current.stopReason = "reflection_budget";
          break;
        }
        refreshDerived();
        if (current.frontier.length === 0) {
          current.stopReason = "completed";
          break;
        }
        const frontierCandidates = current.frontier
          .map((id) => current.candidates.find((c) => c.id === id))
          .filter((c): c is EvolutionCandidate => Boolean(c));
        if (frontierCandidates.length === 0) {
          current.stopReason = "completed";
          break;
        }
        const generation = current.generation + 1;
        let mode: "mutate" | "merge" = "mutate";
        let parents: EvolutionCandidate[] = [frontierCandidates[0]!];
        if (frontierCandidates.length >= 2 && current.generation % 2 === 1) {
          const p1 = frontierCandidates[current.generation % frontierCandidates.length]!;
          let p2 = frontierCandidates[(current.generation + 1) % frontierCandidates.length]!;
          if (p2.id === p1.id) p2 = frontierCandidates[(current.generation + 2) % frontierCandidates.length]!;
          if (p2 && p2.id !== p1.id) {
            mode = "merge";
            parents = [p1, p2];
          }
        }
        const parentIds = parents.map((p) => p.id);
        const parentRuns = parents.map((p) => ({
          candidate: p,
          run: p.runId ? this.store.getRun(p.runId) : null,
        }));
        setStage(
          "reflection",
          `第 ${generation} 代反思生成（${mode === "merge" ? "合并" : "变异"}，父代 ${parentIds.join("、")}，模型调用中）`,
          { generation },
        );
        let childContent: ResolvedEvolutionChild | null = null;
        let reflectionError: string | null = null;
        cost.reflectionCalls += 1;
        try {
          throwIfAborted();
          const text = await this.completeModelText(
            this.resolveAnalysisModel(evolutionScenario),
            buildEvolutionSystemPrompt(),
            buildEvolutionUserPrompt({
              mode,
              generation,
              diagnosis,
              suite,
              baselineRun: baseline,
              parents: parentRuns,
              scenario: evolutionScenario,
              scenarioPrompts: snapshot.scenarioPrompts,
              globalPrompts: snapshot.globalPrompts,
              skills: snapshot.skills,
              budget: current.budget,
            }),
            180_000,
            signal,
          );
          throwIfAborted();
          const parsed = parseReflectionResponse(text);
          const resolved = resolveCandidateTarget(suite, parsed);
          childContent = {
            ...resolved,
            ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
          };
          appendEvent(
            "reflection",
            `第 ${generation} 代反思完成：生成 ${formatEvolutionCandidateRef(childContent)}`,
            { generation },
          );
        } catch (err) {
          if (err instanceof StopEvolution) throw err;
          if (signal?.aborted) throw new StopEvolution("cancelled");
          reflectionError = err instanceof Error ? err.message : String(err);
          appendEvent("reflection", `第 ${generation} 代反思生成失败：${reflectionError}`, { generation });
        }
        const origin: EvolutionCandidateOrigin = mode === "merge" ? "merge" : "reflection";
        if (reflectionError || !childContent) {
          const fallback = parents[0]!;
          current.candidates.push({
            id: genId("cand"),
            parents: parentIds,
            generation,
            origin,
            kind: fallback.kind,
            target: fallback.target,
            ...(fallback.name !== undefined ? { name: fallback.name } : {}),
            content: fallback.content,
            rationale: "反思生成失败",
            perTask: {},
            feasible: false,
            error: `反思生成失败：${reflectionError ?? "无响应"}`,
            createdAt: this.now(),
          });
          current.generation = generation;
          stagnant += 1;
          refreshDerived();
          if (stagnant >= 2) {
            current.stopReason = "plateau";
            break;
          }
          continue;
        }
        const duplicate = current.candidates.some(
          (c) =>
            !c.error &&
            c.kind === childContent!.kind &&
            c.target === childContent!.target &&
            (c.name ?? "") === childContent!.name &&
            c.content.trim() === childContent!.content.trim(),
        );
        if (duplicate) {
          appendEvent(
            "reflection",
            `第 ${generation} 代候选与已有候选重复，跳过评估：${formatEvolutionCandidateRef(childContent)}`,
            { generation },
          );
          current.candidates.push({
            id: genId("cand"),
            parents: parentIds,
            generation,
            origin,
            kind: childContent.kind,
            target: childContent.target,
            ...(childContent.name ? { name: childContent.name } : {}),
            content: childContent.content,
            ...(childContent.rationale ? { rationale: childContent.rationale } : {}),
            perTask: {},
            feasible: false,
            error: "候选与已有候选重复，跳过评估",
            createdAt: this.now(),
          });
          current.generation = generation;
          stagnant += 1;
          refreshDerived();
          if (stagnant >= 2) {
            current.stopReason = "plateau";
            break;
          }
          continue;
        }
        throwIfAborted();
        const child: EvolutionCandidate = {
          id: genId("cand"),
          parents: parentIds,
          generation,
          origin,
          kind: childContent.kind,
          target: childContent.target,
          ...(childContent.name ? { name: childContent.name } : {}),
          content: childContent.content,
          ...(childContent.rationale ? { rationale: childContent.rationale } : {}),
          perTask: {},
          feasible: false,
          evaluating: true,
          createdAt: this.now(),
        };
        const frontierBefore = current.frontier.join(",");
        current.candidates.push(child);
        await evaluateCandidateForCheckpoint(child);
        current.generation = generation;
        refreshDerived();
        if (current.frontier.join(",") === frontierBefore) stagnant += 1;
        else stagnant = 0;
        save();
        if (stagnant >= 2) {
          current.stopReason = "plateau";
          break;
        }
      }
      if (!current.stopReason) current.stopReason = "completed";
      current.status = "completed";
    } catch (err) {
      if (err instanceof StopEvolution) {
        current.status =
          err.reason === "cancelled" ? "cancelled" :
          err.reason === "needs_review" ? "paused" :
          err.reason === "plateau" || err.reason === "completed" ? "completed" : "failed";
        current.stopReason = err.reason;
        if (current.status === "failed") current.error = err.message;
      } else {
        current.status = "failed";
        current.stopReason = "failed";
        current.error = err instanceof Error ? err.message : String(err);
      }
    }
    appendEvent(
      "finalizing",
      `演化${evolutionStatusText(current.status)}${current.stopReason ? `（${current.stopReason}）` : ""}：候选 ${current.candidates.length} 个，可行 ${current.candidates.filter((c) => c.feasible).length} 个${current.error ? `，错误：${current.error.slice(0, 200)}` : ""}`,
    );
    delete current.stage;
    refreshDerived();
    cost.wallClockMs = elapsedWall();
    current.cost = { ...cost };
    current.finishedAt = this.now();
    this.store.saveEvolution(current);
    this.attachEvolutionToCycle(current, {
      kind: "evolution.finished",
      actor: "system",
      message: `演化${evolutionStatusText(current.status)}${current.stopReason ? `（${current.stopReason}）` : ""}：候选 ${current.candidates.length} 个，可行 ${current.candidates.filter((c) => c.feasible).length} 个${current.error ? `，错误：${current.error.slice(0, 160)}` : ""}`,
    });
    return current;
  }

  async runEvolution(
    input: CreateEvolutionRunInput,
    opts: { signal?: AbortSignal; progress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvolutionRun> {
    const { suite, scenario, diagnosis, seeds } = this.prepareEvolution(input);
    const evolution = {
      ...this.newEvolutionRecord(input, scenario, "running"),
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
    };
    this.store.saveEvolution(evolution);
    this.attachEvolutionToCycle(evolution, {
      kind: "evolution.started",
      actor: "user",
      message: `开始 GEPA 演化：预算代数 ${evolution.budget.maxGenerations} / 评测 ${evolution.budget.maxEvalRuns}${input.mcpMock ? " / MCP mock" : ""}`,
    });
    return this.executeEvolutionRecord(evolution, suite, scenario, diagnosis, seeds, opts);
  }

  startEvolution(input: CreateEvolutionRunInput): { job: EvalJob; evolution: EvolutionRun } {
    const { suite, scenario, diagnosis, seeds } = this.prepareEvolution(input);
    const evolution = {
      ...this.newEvolutionRecord(input, scenario, "queued"),
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
    };
    this.store.saveEvolution(evolution);
    let record = evolution;
    const job = this.jobs.enqueue("evolution_run", async (ctx) => {
      ctx.progress(0, evolution.budget.maxEvalRuns, "演化排队/运行中");
      const done = await this.executeEvolutionRecord(record, suite, scenario, diagnosis, seeds, {
        signal: ctx.signal,
        progress: (doneCount, total, message) => ctx.progress(doneCount, total, message),
      });
      if (done.status === "failed") throw new RuntimeError("KERNEL_ERROR", done.error ?? "演化失败");
      return { kind: "eval_evolution", id: done.id };
    }, {
      ...(evolution.cycleId ? { cycleId: evolution.cycleId } : {}),
      targetId: evolution.id,
    });
    record = { ...evolution, jobId: job.id };
    this.store.saveEvolution(record);
    this.attachEvolutionToCycle(record, {
      kind: "evolution.started",
      actor: "user",
      message: `开始 GEPA 演化：预算代数 ${record.budget.maxGenerations} / 评测 ${record.budget.maxEvalRuns}${input.mcpMock ? " / MCP mock" : ""}`,
    });
    return { job, evolution: record };
  }

  cancelEvolution(id: string): EvolutionRun {
    const evolution = this.requireEvolution(id);
    if (evolution.status === "completed" || evolution.status === "failed" || evolution.status === "cancelled") {
      return evolution;
    }
    let queuedJobId: string | null = null;
    if (evolution.jobId) {
      try {
        const job = this.jobs.get(evolution.jobId);
        if (job.status === "queued") queuedJobId = job.id;
      } catch {
        // job record may be gone; still mark the evolution cancelled
      }
      try {
        this.jobs.cancel(evolution.jobId);
      } catch {
        // job record may be gone; still mark the evolution cancelled
      }
    }
    if (queuedJobId) {
      // The runner will never start for a cancelled queued job, so finalize the record here.
      this.finalizeQueuedEvolutionCancel(evolution.id, queuedJobId);
      return this.requireEvolution(evolution.id);
    }
    const updated: EvolutionRun = {
      ...evolution,
      status: "cancelled",
      stopReason: "cancelled",
      finishedAt: this.now(),
      cost: evolution.cost,
    };
    if (!updated.cost) delete updated.cost;
    this.store.saveEvolution(updated);
    if (evolution.status === "queued") {
      // No live runner owns this record (its job is missing or already finished); close the cycle loop.
      this.attachEvolutionToCycle(updated, {
        kind: "evolution.finished",
        actor: "user",
        message: `演化取消（cancelled）：候选 ${updated.candidates.length} 个，可行 ${updated.candidates.filter((c) => c.feasible).length} 个`,
      });
    }
    return updated;
  }

  /** Finalize an evolution whose job was cancelled before its runner ever started. */
  private finalizeQueuedEvolutionCancel(evolutionId: string, jobId: string): void {
    const evolution = this.store.getEvolution(evolutionId);
    if (!evolution) return;
    if (evolution.jobId !== jobId) return; // a newer resume job owns the record
    if (evolution.status === "completed" || evolution.status === "failed" || evolution.status === "cancelled") return;
    const candidates = evolution.candidates.map((c) => {
      if (!c.evaluating) return c;
      const { evaluating: _evaluating, ...rest } = c;
      return rest as EvolutionCandidate;
    });
    const updated: EvolutionRun = {
      ...evolution,
      candidates,
      status: "cancelled",
      stopReason: "cancelled",
      finishedAt: this.now(),
    };
    delete updated.stage;
    if (!updated.cost) delete updated.cost;
    this.store.saveEvolution(updated);
    this.attachEvolutionToCycle(updated, {
      kind: "evolution.finished",
      actor: "user",
      message: `演化取消（cancelled）：候选 ${updated.candidates.length} 个，可行 ${updated.candidates.filter((c) => c.feasible).length} 个`,
    });
  }

  resumeEvolution(id: string): { job: EvalJob; evolution: EvolutionRun } {
    const existing = this.requireEvolution(id);
    if (existing.status === "queued" || existing.status === "running") {
      throw new RuntimeError("INVALID_STATE", "演化正在运行，无需恢复");
    }
    if (existing.status === "completed") {
      throw new RuntimeError("INVALID_STATE", "已完成的演化不能恢复");
    }
    if (existing.candidates.length === 0) {
      throw new RuntimeError("INVALID_STATE", "演化没有可恢复的候选检查点");
    }
    const suite = this.requireSuite(existing.suiteId);
    this.assertCriteria(suite);
    this.assertSuiteCycleActive(suite.id, "恢复演化");
    const baseline = existing.baselineRunId ? this.store.getRun(existing.baselineRunId) : null;
    if (!baseline) throw new RuntimeError("INVALID_STATE", "基线记录缺失，请重新启动演化");
    const staleReason = this.baselineStaleReason(baseline, suite);
    if (staleReason) throw new RuntimeError("INVALID_STATE", `基线已过期（${staleReason}），请重新启动演化`);
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    if (existing.scenarioId && scenario?.id !== existing.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "演化场景与任务集不一致");
    }
    const diagnosis = existing.analysisId ? this.store.getDiagnosis(existing.analysisId) : null;
    if (diagnosis && diagnosis.scenarioId !== suite.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "诊断与任务集必须绑定到同一场景");
    }
    const reset: EvolutionRun = { ...existing, status: "queued" };
    delete reset.finishedAt;
    delete reset.error;
    delete reset.stopReason;
    delete reset.jobId;
    this.store.saveEvolution(reset);
    let record = reset;
    const job = this.jobs.enqueue("evolution_run", async (ctx) => {
      ctx.progress(0, reset.budget.maxEvalRuns, "恢复演化");
      const done = await this.executeEvolutionRecord(record, suite, scenario, diagnosis, undefined, {
        signal: ctx.signal,
        progress: (doneCount, total, message) => ctx.progress(doneCount, total, message),
        resume: true,
      });
      if (done.status === "failed") throw new RuntimeError("KERNEL_ERROR", done.error ?? "演化失败");
      return { kind: "eval_evolution", id: done.id };
    }, {
      ...(reset.cycleId ? { cycleId: reset.cycleId } : {}),
      targetId: reset.id,
    });
    record = { ...reset, jobId: job.id };
    this.store.saveEvolution(record);
    this.attachEvolutionToCycle(record, {
      kind: "evolution.resumed",
      actor: "user",
      message: `恢复演化 ${record.id}（已有候选 ${record.candidates.length} 个）`,
    });
    return { job, evolution: record };
  }

  materializeEvolutionCandidate(evolutionId: string, candidateId: string): EvalProposal {
    const evolution = this.requireEvolution(evolutionId);
    const suite = this.requireSuite(evolution.suiteId);
    this.assertCriteria(suite);
    const candidate = evolution.candidates.find((c) => c.id === candidateId);
    if (!candidate) throw new RuntimeError("NOT_FOUND", `演化候选不存在：${candidateId}`);
    if (candidate.proposalId) {
      const existing = this.store.getProposal(candidate.proposalId);
      if (existing) return existing;
    }
    if (!candidate.feasible || candidate.error || !candidate.runId) {
      throw new RuntimeError("INVALID_STATE", "只能物化已评测通过的可行候选");
    }
    this.assertSuiteCycleActive(suite.id, "物化演化候选");
    const baselineRun = evolution.baselineRunId ? this.store.getRun(evolution.baselineRunId) : null;
    const run = this.store.getRun(candidate.runId);
    if (!baselineRun || !run) {
      throw new RuntimeError("INVALID_STATE", "候选或基线评测记录缺失，无法物化提案");
    }
    const staleReason = this.baselineStaleReason(baselineRun, suite);
    if (staleReason || run.environmentDigest !== baselineRun.environmentDigest) {
      throw new RuntimeError("INVALID_STATE", `基线已过期（${staleReason ?? "评测环境与基线不一致"}），请重新演化`);
    }
    if (this.cycleForSuite(suite.id)) {
      const locked = this.lockedBaseline(suite, this.baselineModeOf(baselineRun) === "baseline_mock");
      if (!locked || locked.id !== baselineRun.id) {
        throw new RuntimeError("INVALID_STATE", "循环基线已更换，请重新演化");
      }
    }
    const gate = evaluateGate(baselineRun, run, suite, evolution.objective.epsilon);
    if (!gate.passed) {
      throw new RuntimeError("INVALID_STATE", `候选未通过门禁：${gate.reasons.join("；") || "未通过"}`);
    }
    const rationaleParts = [
      candidate.rationale?.trim() ?? "",
      `演化 ${evolution.id} 候选 ${candidate.id}（${candidate.origin}，第 ${candidate.generation} 代）`,
    ].filter(Boolean);
    const proposal = this.createProposal({
      kind: candidate.kind,
      target: candidate.target,
      ...(candidate.name !== undefined ? { name: candidate.name } : {}),
      content: candidate.content,
      suiteId: suite.id,
      rationale: rationaleParts.join("；").slice(0, 4000),
      origin: {
        evolutionRunId: evolution.id,
        candidateId: candidate.id,
        ...(evolution.analysisId ? { analysisId: evolution.analysisId } : {}),
      },
    });
    const now = this.now();
    const evaluated: EvalProposal = {
      ...proposal,
      status: "passed",
      baselineRunId: baselineRun.id,
      evalRunId: run.id,
      baselineScore: baselineRun.score ?? 0,
      evalScore: run.score ?? 0,
      gatePassed: true,
      evaluatedAt: now,
      updatedAt: now,
    };
    this.store.saveProposal(evaluated);
    const updatedEvolution: EvolutionRun = {
      ...evolution,
      candidates: evolution.candidates.map((c) => (c.id === candidate.id ? { ...c, proposalId: proposal.id } : c)),
    };
    this.store.saveEvolution(updatedEvolution);
    this.attachProposalToCycle(evaluated, {
      kind: "candidate.materialized",
      actor: "user",
      message: `物化演化候选 ${candidate.id}（${candidate.kind}/${candidate.name ?? ""}）为提案 ${evaluated.id}`,
    });
    return evaluated;
  }

  // -------------------------------------------------------------------------
  // Advice (MCP root-cause recommendations; advisory only)
  // -------------------------------------------------------------------------

  listAdvice(scenarioId?: string): EvalAdvice[] {
    return this.advice.list(scenarioId);
  }

  getAdvice(id: string): EvalAdvice {
    return this.advice.get(id);
  }

  createAdvice(input: CreateEvalAdviceInput): EvalAdvice {
    return this.advice.create(input);
  }

  updateAdviceStatus(id: string, input: UpdateEvalAdviceStatusInput): EvalAdvice {
    return this.advice.updateStatus(id, input);
  }

  applyAdvice(id: string): Promise<EvalAdvice> {
    return this.advice.apply(id);
  }

  // -------------------------------------------------------------------------
  // Eval cycles (explicit improvement-loop workflow objects)
  // -------------------------------------------------------------------------

  private cycleEvent(
    kind: string,
    actor: EvalCycleEventActor,
    message: string,
    ref?: { type: string; id: string },
  ): EvalCycleEvent {
    return { id: genId("evt"), ts: this.now(), kind, actor, message, ...(ref ? { ref } : {}) };
  }

  private appendCycleEvent(
    cycle: EvalCycle,
    kind: string,
    actor: EvalCycleEventActor,
    message: string,
    ref?: { type: string; id: string },
  ): EvalCycle {
    const now = this.now();
    const updated: EvalCycle = {
      ...cycle,
      events: [...cycle.events, this.cycleEvent(kind, actor, message, ref)].slice(-300),
      updatedAt: now,
    };
    this.store.saveCycle(updated);
    return updated;
  }

  private updateCycle(
    id: string,
    patch: Partial<EvalCycle>,
    event?: { kind: string; actor: EvalCycleEventActor; message: string; ref?: { type: string; id: string } },
  ): EvalCycle | null {
    const existing = this.store.getCycle(id);
    if (!existing) return null;
    const now = this.now();
    let updated: EvalCycle = { ...existing, ...patch, id: existing.id, updatedAt: now };
    for (const key of Object.keys(patch) as Array<keyof EvalCycle>) {
      if (patch[key] === undefined) delete (updated as unknown as Record<string, unknown>)[key];
    }
    if (event) {
      updated = {
        ...updated,
        events: [...updated.events, this.cycleEvent(event.kind, event.actor, event.message, event.ref)].slice(-300),
      };
    }
    this.store.saveCycle(updated);
    return updated;
  }

  private requireCycle(id: string): EvalCycle {
    const cycle = this.store.getCycle(id);
    if (!cycle) throw new RuntimeError("NOT_FOUND", `改进循环不存在：${id}`);
    return cycle;
  }

  private cycleSummary(cycle: EvalCycle): EvalCycle {
    const latestEventTs = cycle.events.length > 0 ? cycle.events[cycle.events.length - 1]!.ts : 0;
    const suite = cycle.suiteId ? this.store.getSuite(cycle.suiteId) : null;
    const baselineRun = cycle.baselineRunId ? this.store.getRun(cycle.baselineRunId) : null;
    // Promoted cycles intentionally retain their pre-promotion environment.
    const active = !["promoted", "archived", "abandoned"].includes(cycle.status);
    const scenario = suite?.scenarioId ? this.scenarios?.get(suite.scenarioId) : null;
    let baselineStale = Boolean(suite && baselineRun && !this.isSuiteRevisionFresh(baselineRun, suite));
    if (!baselineStale && suite && baselineRun && active) {
      try {
        baselineStale = baselineRun.environmentDigest !== this.environmentDigest(scenario ?? null);
      } catch {
        // Effective skill environment cannot be verified: treat the baseline as stale.
        baselineStale = true;
      }
    }
    const summary: EvalCycle = { ...cycle, latestActivityAt: Math.max(cycle.updatedAt, latestEventTs) };
    if (suite) {
      const workingStale: NonNullable<EvalCycle["workingBaselineStale"]> = {};
      for (const mode of ["recorded", "baseline_mock"] as const) {
        const id = cycle.workingBaselineRunIds?.[mode];
        const run = id ? this.store.getRun(id) : null;
        workingStale[mode] = !run || this.baselineModeOf(run) !== mode || Boolean(this.baselineStaleReason(run, suite));
      }
      summary.workingBaselineStale = workingStale;
    }
    if (baselineStale) summary.baselineStale = true;
    else delete summary.baselineStale;
    return summary;
  }

  listCycles(): EvalCycle[] {
    return this.store.listCycles().map((cycle) => this.cycleSummary(cycle));
  }

  getCycle(id: string): EvalCycle {
    return this.cycleSummary(this.requireCycle(id));
  }

  // -------------------------------------------------------------------------
  // D02 discovery: signals -> issues -> link/intent-protected draft cycles
  // -------------------------------------------------------------------------

  recordDiscoveryEvidence(
    scenarioId: string,
    sessionId: string,
    evidence: EvalDiscoveryEvidence,
    options: { entryId?: string | null; sourceAvailable?: boolean; source?: string | null } = {},
  ): DiscoveryIngestResult {
    return this.discovery.ingestRunEvidence(scenarioId, sessionId, evidence, options);
  }

  ingestFeedbackDiscovery(
    record: EvalFeedbackRecord,
    options: { sourceAvailable?: boolean; source?: string | null } = {},
  ): DiscoveryIngestResult {
    return this.discovery.ingestFeedback(record, options);
  }

  listDiscoverySignals(): DiscoverySignal[] {
    return this.discovery.listSignals();
  }

  listDiscoveryIssues(filter: { scenarioId?: string; status?: DiscoveryIssue["status"] } = {}): DiscoveryIssue[] {
    return this.discovery.listIssues(filter);
  }

  getDiscoveryIssue(id: string): DiscoveryIssue | null {
    return this.discovery.getIssue(id);
  }

  listDiscoveryLinks(issueId?: string): DiscoveryLink[] {
    return this.discovery.listLinks(issueId);
  }

  listDiscoveryIntents(): DiscoveryIntent[] {
    return this.discovery.listIntents();
  }

  /**
   * D03 retention cleanup: remove stale dismissed/resolved issues (and links), remove unreferenced
   * stale signals, and keep minimal dedup references for signals still attached to an issue.
   */
  pruneDiscoveryRetention(options: {
    now: number;
    retentionDaysByScenario: Record<string, number>;
    defaultRetentionDays?: number;
  }): { signalsRemoved: number; issuesRemoved: number; linksRemoved: number; keptFeedbackIds: string[] } {
    const store = this.discovery.store;
    const daysFor = (scenarioId: string): number => {
      const configured = options.retentionDaysByScenario[scenarioId];
      return typeof configured === "number" && Number.isFinite(configured) && configured >= 1
        ? Math.floor(configured)
        : options.defaultRetentionDays ?? 30;
    };
    const issues = store.listIssues();
    const removedIssueIds = new Set<string>();
    let linksRemoved = 0;
    for (const issue of issues) {
      if (issue.status !== "dismissed" && issue.status !== "resolved") continue;
      const cutoff = options.now - daysFor(issue.scenarioId) * 86_400_000;
      if (issue.updatedAt >= cutoff) continue;
      linksRemoved += store.countLinks(issue.id);
      if (store.deleteIssue(issue.id)) removedIssueIds.add(issue.id);
    }
    const remainingIssues = new Map(
      issues.filter((issue) => !removedIssueIds.has(issue.id)).map((issue) => [issue.id, issue] as const),
    );
    const signals = store.listSignals();
    let signalsRemoved = 0;
    for (const signal of signals) {
      if (signal.issueId && remainingIssues.has(signal.issueId)) continue;
      const cutoff = options.now - daysFor(signal.scenarioId) * 86_400_000;
      const effectiveUpdated = Math.max(signal.updatedAt, signal.observedAt);
      if (effectiveUpdated >= cutoff) continue;
      if (store.deleteSignal(signal.id)) signalsRemoved += 1;
    }
    const keptFeedbackIds = new Set<string>();
    for (const signal of signals) {
      if (signal.feedbackId && signal.issueId && remainingIssues.has(signal.issueId)) {
        keptFeedbackIds.add(signal.feedbackId);
      }
    }
    return {
      signalsRemoved,
      issuesRemoved: removedIssueIds.size,
      linksRemoved,
      keptFeedbackIds: [...keptFeedbackIds].sort(),
    };
  }

  getDiscoveryErrors(): ReturnType<DiscoveryEngine["store"]["listErrors"]> {
    return this.discovery.store.listErrors();
  }

  recordDiscoveryError(kind: string): void {
    this.discovery.recordError(kind);
  }

  acceptDiscoveryIssue(
    issueId: string,
    options: { actorId?: string; primarySignalId?: string } = {},
  ): DiscoveryAcceptResult {
    return this.discovery.acceptDiscoveryIssue(issueId, options);
  }

  dismissDiscoveryIssue(issueId: string, input: DiscoveryReviewInput = {}): DiscoveryIssue {
    return this.discovery.dismissDiscoveryIssue(issueId, input);
  }

  reopenDiscoveryIssue(issueId: string, input: DiscoveryReviewInput = {}): DiscoveryIssue {
    return this.discovery.reopenDiscoveryIssue(issueId, input);
  }

  mergeDiscoveryIssues(
    primaryId: string,
    otherId: string,
    input: DiscoveryReviewInput = {},
  ): { issue: DiscoveryIssue; absorbed: DiscoveryIssue } {
    return this.discovery.mergeDiscoveryIssues(primaryId, otherId, input);
  }

  splitDiscoveryIssue(
    issueId: string,
    signalIds: string[],
    input: DiscoveryReviewInput = {},
  ): { issue: DiscoveryIssue; created: DiscoveryIssue } {
    return this.discovery.splitDiscoveryIssue(issueId, signalIds, input);
  }

  linkDiscoveryIssueToCycle(
    issueId: string,
    cycleId: string,
    options: { actorId?: string } = {},
  ): { issue: DiscoveryIssue; cycle: EvalCycle; link: DiscoveryLink } {
    return this.discovery.linkDiscoveryIssueToCycle(issueId, cycleId, options);
  }

  getDiscoveryRequest(requestId: string): DiscoveryIssueRequestRecord | null {
    return this.discovery.store.getRequest(requestId);
  }

  saveDiscoveryRequest(record: DiscoveryIssueRequestRecord): DiscoveryIssueRequestRecord {
    return this.discovery.store.saveRequest(record);
  }

  setDiscoverySourceAvailability(sessionId: string, available: boolean): number {
    return this.discovery.setSourceAvailability(sessionId, available);
  }

  createCycle(
    input: CreateEvalCycleInput,
    discovery?: EvalDiscoveryEvidence,
    options: { id?: string } = {},
  ): EvalCycle {
    const scenario = this.requireScenario(input.scenarioId);
    const now = this.now();
    const id = options.id ?? genId("cyc");
    if (!isSafeEvalId(id)) throw new RuntimeError("INVALID_COMMAND", "循环 ID 无效");
    if (options.id && this.store.getCycle(id)) throw new RuntimeError("INVALID_STATE", `循环已存在：${id}`);
    const goal = input.goal?.trim();
    const sessionTitle = input.sessionTitle?.trim();
    const baseTitle = goal || sessionTitle || "改进循环";
    const title = (input.title?.trim() || `${scenario.name} · ${baseTitle.slice(0, 40)}`).slice(0, 120);
    const cycle: EvalCycle = {
      id,
      title,
      ...(goal ? { goal } : {}),
      scenarioId: scenario.id,
      source: {
        sessionId: input.sessionId,
        ...(discovery ? { discovery } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(input.turnRange ? { turnRange: input.turnRange } : {}),
        ...(input.timeRange ? { timeRange: input.timeRange } : {}),
      },
      evolutionIds: [],
      proposalIds: [],
      workingBaselineRunIds: {},
      status: "draft",
      events: [this.cycleEvent("cycle.created", discovery ? "system" : "user", `新建改进循环：${title}`, { type: "eval_cycle", id })],
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveCycle(cycle);
    return this.cycleSummary(cycle);
  }

  updateCycleFields(id: string, input: UpdateEvalCycleInput): EvalCycle {
    const cycle = this.requireCycle(id);
    this.assertCycleActive(cycle, "修改");
    const patch: Partial<EvalCycle> = {};
    if (input.title !== undefined) patch.title = input.title.trim().slice(0, 120);
    if (input.goal !== undefined) {
      const nextGoal = input.goal.trim();
      if (nextGoal) patch.goal = nextGoal;
      else patch.goal = undefined;
    }
    if (Object.keys(patch).length === 0) return this.cycleSummary(cycle);
    const updated = this.updateCycle(id, patch, {
      kind: "cycle.updated",
      actor: "user",
      message: `更新改进循环：${patch.title ?? cycle.title}`,
    });
    return this.cycleSummary(updated ?? cycle);
  }

  archiveCycle(id: string): EvalCycle {
    const cycle = this.requireCycle(id);
    if (cycle.status === "archived") return this.cycleSummary(cycle);
    const updated = this.updateCycle(
      id,
      { status: "archived" },
      { kind: "cycle.archived", actor: "user", message: "归档改进循环" },
    );
    return this.cycleSummary(updated ?? cycle);
  }

  abandonCycle(id: string): EvalCycle {
    const cycle = this.requireCycle(id);
    if (cycle.status === "abandoned" || cycle.status === "archived") return this.cycleSummary(cycle);
    const updated = this.updateCycle(
      id,
      { status: "abandoned" },
      { kind: "cycle.abandoned", actor: "user", message: "放弃改进循环" },
    );
    return this.cycleSummary(updated ?? cycle);
  }

  reopenCycle(id: string): EvalCycle {
    const cycle = this.requireCycle(id);
    if (cycle.status !== "abandoned" && cycle.status !== "archived") return this.cycleSummary(cycle);
    this.updateCycle(
      id,
      { status: cycle.suiteId ? "ready" : "draft" },
      { kind: "cycle.reopened", actor: "user", message: "重新打开改进循环" },
    );
    this.refreshCycleStatus(id, { force: true });
    return this.getCycle(id);
  }

  deleteCycle(id: string): void {
    const cycle = this.requireCycle(id);
    if (cycle.status === "analyzing") {
      throw new RuntimeError("INVALID_STATE", "改进循环正在分析中，请先取消分析并等待结束，再删除循环");
    }
    const activeJob = this.jobs
      .list()
      .find((job) => job.cycleId === id && (job.status === "queued" || job.status === "running" || this.jobs.isInFlight(job.id)));
    if (activeJob) {
      throw new RuntimeError("INVALID_STATE", `改进循环仍有进行中的作业（${activeJob.kind}），请先取消并等待结束：${activeJob.id}`);
    }
    const activeEvolution = this.store
      .listEvolutions()
      .find((evolution) => evolution.cycleId === id && (evolution.status === "queued" || evolution.status === "running"));
    if (activeEvolution) {
      throw new RuntimeError("INVALID_STATE", `改进循环仍有进行中的演化，请先取消并等待结束：${activeEvolution.id}`);
    }
    if (!this.store.deleteCycle(id)) throw new RuntimeError("NOT_FOUND", `改进循环不存在：${id}`);
  }

  /** Owning cycle of a task suite (deterministic via suite.cycleId). */
  private cycleForSuite(suiteId: string): EvalCycle | null {
    const suite = this.store.getSuite(suiteId);
    if (suite?.cycleId) {
      const cycle = this.store.getCycle(suite.cycleId);
      if (cycle) return cycle;
    }
    return this.store.listCycles().find((c) => c.suiteId === suiteId) ?? null;
  }

  private assertCycleActive(cycle: EvalCycle, action: string): void {
    if (cycle.status === "archived" || cycle.status === "abandoned") {
      throw new RuntimeError(
        "INVALID_STATE",
        `改进循环已${cycle.status === "archived" ? "归档" : "放弃"}，无法${action}；请先重新打开`,
      );
    }
  }

  private assertSuiteCycleActive(suiteId: string, action: string): void {
    const cycle = this.cycleForSuite(suiteId);
    if (cycle) this.assertCycleActive(cycle, action);
  }

  /** A proposal belongs to the cycle/suite it was created for; cycle-bound proposals cannot move across cycles. */
  private assertProposalSuiteAllowed(proposal: EvalProposal, suiteId: string, action: string): void {
    const targetCycle = this.cycleForSuite(suiteId)?.id;
    const originalCycle = proposal.cycleId ?? this.cycleForSuite(proposal.suiteId)?.id;
    if (proposal.suiteId !== suiteId && (originalCycle || targetCycle)) {
      throw new RuntimeError("INVALID_STATE", `提案不能跨改进循环移动任务集，无法${action}`);
    }
    if (originalCycle && targetCycle && originalCycle !== targetCycle) {
      throw new RuntimeError("INVALID_STATE", `提案所属改进循环与任务集不一致，无法${action}`);
    }
    if (proposal.cycleId && !targetCycle) {
      throw new RuntimeError("INVALID_STATE", `提案所属改进循环的任务集不存在，无法${action}`);
    }
  }

  /** Recompute non-terminal cycle status from its proposals / evolutions. */
  private refreshCycleStatus(cycleId: string, options: { force?: boolean } = {}): void {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    if (
      !options.force &&
      (cycle.status === "archived" ||
        cycle.status === "abandoned" ||
        cycle.status === "promoted" ||
        cycle.status === "analyzing")
    ) {
      return;
    }
    const proposals = cycle.proposalIds
      .map((id) => this.store.getProposal(id))
      .filter((p): p is EvalProposal => Boolean(p));
    const evolutions = cycle.evolutionIds
      .map((id) => this.store.getEvolution(id))
      .filter((e): e is EvolutionRun => Boolean(e));
    const evolutionActive = evolutions.some((e) => e.status === "queued" || e.status === "running");
    const awaitingProposal = proposals.some((p) => p.status === "passed");
    const feasibleEvolution = evolutions.some(
      (e) => (e.status === "completed" || e.status === "paused") && e.candidates.some((c) => c.feasible && !c.error && !c.proposalId),
    );
    let status: EvalCycleStatus;
    if (evolutionActive) status = "evolving";
    else if (awaitingProposal || feasibleEvolution) status = "awaiting_approval";
    else if (cycle.promotedProposalId) status = "promoted";
    else if (cycle.suiteId) status = "ready";
    else status = "draft";
    if (status !== cycle.status) this.updateCycle(cycleId, { status });
  }

  private attachProposalToCycle(
    proposal: EvalProposal,
    event: { kind: string; actor: EvalCycleEventActor; message: string },
  ): void {
    const cycleId = proposal.cycleId;
    if (!cycleId) return;
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    const proposalIds = cycle.proposalIds.includes(proposal.id) ? cycle.proposalIds : [...cycle.proposalIds, proposal.id];
    const patch: Partial<EvalCycle> = { proposalIds };
    if (event.kind === "proposal.promoted") {
      patch.promotedProposalId = proposal.id;
      patch.status = "promoted";
      // A new promotion opens a fresh improvement round: clear working baselines and the previous
      // post-check result. Earlier references remain on historical proposals and cycle events.
      patch.workingBaselineRunIds = {};
      patch.postPromotionRunId = undefined;
    }
    this.updateCycle(cycle.id, patch, {
      ...event,
      ref: { type: "eval_proposal", id: proposal.id },
    });
    if (event.kind !== "proposal.promoted") this.refreshCycleStatus(cycle.id);
  }

  private attachEvolutionToCycle(
    evolution: EvolutionRun,
    event: { kind: string; actor: EvalCycleEventActor; message: string },
  ): void {
    const cycleId = evolution.cycleId;
    if (!cycleId) return;
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    if (event.kind === "evolution.started" && cycle.evolutionIds.includes(evolution.id)) return;
    const evolutionIds = cycle.evolutionIds.includes(evolution.id)
      ? cycle.evolutionIds
      : [...cycle.evolutionIds, evolution.id];
    this.updateCycle(
      cycle.id,
      { evolutionIds },
      { ...event, ref: { type: "evolution_run", id: evolution.id } },
    );
    if (event.kind === "evolution.started" || event.kind === "evolution.resumed") {
      if (cycle.status !== "archived" && cycle.status !== "abandoned" && cycle.status !== "promoted") {
        this.updateCycle(cycle.id, { status: "evolving" });
      }
    } else if (event.kind === "evolution.finished") {
      this.refreshCycleStatus(cycle.id);
    }
  }

  /**
   * Record a baseline run on the owning cycle.
   * - "skip": never registers (post-check runs live on postPromotionRunId).
   * - "update": explicit rerun replaces the working baseline for the run's mode.
   * - "if-missing": internal baselines fill/replace the working slot only when it has no currently
   *   reusable baseline for that mode.
   * Before the first promotion the recorded-mode working baseline also becomes the default report
   * reference (baselineRunId/baselineScore); a mock baseline only fills that reference when no
   * recorded baseline exists. After promotion baselineRunId stays pinned to the pre-promotion run.
   */
  private recordBaselineRun(suite: EvalSuite, run: EvalRun, mode: "update" | "if-missing" | "skip"): void {
    if (mode === "skip") return;
    const cycle = this.cycleForSuite(suite.id);
    if (!cycle) return;
    if (cycle.status === "archived" || cycle.status === "abandoned") return;
    if (run.candidate || run.suiteId !== suite.id) return;
    if (run.status !== "completed" || run.results.some((result) => Boolean(result.error))) return;
    if (this.baselineStaleReason(run, suite)) return;
    const slot = this.baselineModeOf(run);
    if (mode === "if-missing" && this.lockedBaseline(suite, slot === "baseline_mock")) return;
    const promoted = Boolean(cycle.promotedProposalId);
    const patch: Partial<EvalCycle> = {
      workingBaselineRunIds: { ...(cycle.workingBaselineRunIds ?? {}), [slot]: run.id },
    };
    const updatesDefault = !promoted && (slot === "recorded" || !cycle.baselineRunId);
    if (updatesDefault) {
      patch.baselineRunId = run.id;
      if (run.score !== undefined) patch.baselineScore = run.score;
    }
    const unchanged =
      cycle.workingBaselineRunIds?.[slot] === run.id && (patch.baselineRunId === undefined || cycle.baselineRunId === run.id);
    if (unchanged) return;
    const scoreText = run.score !== undefined ? run.score.toFixed(2) : "-";
    const pinnedNote = promoted && slot === "recorded";
    this.updateCycle(cycle.id, patch, {
      kind: "baseline.run",
      actor: "user",
      message: `${pinnedNote ? "上线后运行基线（保留上线前基线）" : "运行基线"}：分数 ${scoreText}（${run.passed ? "通过" : "未通过"}）`,
      ref: { type: "eval_run", id: run.id },
    });
  }

  // -------------------------------------------------------------------------
  // Eval cycle workflow operations
  // -------------------------------------------------------------------------

  beginCycleAnalysis(cycleId: string): EvalCycle {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "重新分析");
    const operationId = genId("anl");
    const updated = this.updateCycle(
      cycleId,
      { status: "analyzing", analysisOperationId: operationId },
      { kind: "analysis.started", actor: "user", message: "开始链路分析" },
    );
    return this.cycleSummary(updated ?? cycle);
  }

  /** True while `operationId` still owns the cycle's in-flight analysis. */
  private ownsAnalysisOperation(cycle: EvalCycle, operationId: string): boolean {
    return cycle.status === "analyzing" && cycle.analysisOperationId === operationId;
  }

  /**
   * Status a cycle should have once an analysis attempt exits (success, failure, cancel or
   * restart recovery). A promoted cycle keeps its promoted status and pinned baseline, because
   * promotion is a historical fact that an analysis attempt must not erase; older passed
   * proposals do not override it here. Otherwise derive from active evolutions and candidates.
   */
  private cycleStatusAfterAnalysis(cycle: EvalCycle): EvalCycleStatus {
    if (cycle.promotedProposalId) return "promoted";
    const proposals = cycle.proposalIds
      .map((id) => this.store.getProposal(id))
      .filter((p): p is EvalProposal => Boolean(p));
    const evolutions = cycle.evolutionIds
      .map((id) => this.store.getEvolution(id))
      .filter((e): e is EvolutionRun => Boolean(e));
    if (evolutions.some((e) => e.status === "queued" || e.status === "running")) return "evolving";
    const feasibleEvolution = evolutions.some(
      (e) => (e.status === "completed" || e.status === "paused") && e.candidates.some((c) => c.feasible && !c.error && !c.proposalId),
    );
    if (proposals.some((p) => p.status === "passed") || feasibleEvolution) return "awaiting_approval";
    return cycle.suiteId ? "ready" : "draft";
  }

  linkCycleDiagnosis(cycleId: string, diagnosisId: string, operationId?: string): EvalCycle {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) throw new RuntimeError("NOT_FOUND", `改进循环不存在：${cycleId}`);
    if (operationId !== undefined && !this.ownsAnalysisOperation(cycle, operationId)) {
      // Stale callback from an analysis that no longer owns the cycle: never write.
      return this.cycleSummary(cycle);
    }
    if (operationId === undefined) this.assertCycleActive(cycle, "关联诊断");
    const diagnosis = this.requireDiagnosis(diagnosisId);
    if (diagnosis.scenarioId !== cycle.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "诊断与改进循环的场景不一致");
    }
    const status = this.cycleStatusAfterAnalysis(cycle);
    this.updateCycle(
      cycleId,
      { diagnosisId, status, analysisOperationId: undefined },
      {
        kind: "diagnosis.linked",
        actor: "model",
        message: `链路分析完成：${diagnosis.summary.slice(0, 120)}`,
        ref: { type: "diagnosis", id: diagnosisId },
      },
    );
    return this.getCycle(cycleId);
  }

  abortCycleAnalysis(cycleId: string, operationId?: string): void {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    if (cycle.status === "archived" || cycle.status === "abandoned") return;
    if (operationId !== undefined && !this.ownsAnalysisOperation(cycle, operationId)) return;
    if (cycle.status !== "analyzing") return;
    const status = this.cycleStatusAfterAnalysis(cycle);
    this.updateCycle(cycleId, { status, analysisOperationId: undefined });
  }

  createCycleSuiteFromDiagnosis(cycleId: string, input: CreateEvalCycleSuiteInput = {}): EvalSuite {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "创建任务集");
    if (cycle.suiteId) throw new RuntimeError("INVALID_STATE", "改进循环已绑定任务集");
    if (!cycle.diagnosisId) {
      throw new RuntimeError("INVALID_COMMAND", "改进循环还没有诊断结果，请先完成链路分析或直接导入会话");
    }
    const diagnosis = this.requireDiagnosis(cycle.diagnosisId);
    if (!diagnosis.taskDrafts || diagnosis.taskDrafts.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "该诊断没有可用的任务草稿（仅 MCP 或不可改进发现时不会生成任务草稿）");
    }
    const scenario = this.requireScenario(cycle.scenarioId);
    const suiteId = input.suiteId ?? `cycle-${cycle.id.replace(/^cyc_/, "")}`;
    const name = input.name?.trim() || `${scenario.name} · ${diagnosis.summary.trim().slice(0, 40) || "任务集"}`;
    const description =
      input.description?.trim() ||
      `来自改进循环 ${cycle.id}（诊断 ${diagnosis.id}）：${diagnosis.summary.slice(0, 300)}`;
    const packed = this.applyApprovedEvaluationPack(scenario, diagnosis.taskDrafts);
    return this.bindCycleSuite(cycle, {
      id: suiteId,
      name,
      description,
      ...(input.passThreshold !== undefined ? { passThreshold: input.passThreshold } : {}),
      scenarioId: scenario.id,
      ...(packed.evaluationPack ? { evaluationPack: packed.evaluationPack } : {}),
      ...(packed.holdoutIndependent !== undefined ? { holdoutIndependent: packed.holdoutIndependent } : {}),
      tasks: packed.tasks,
    });
  }

  /** Bind an externally extracted task list (e.g. session import) to a cycle. */
  createCycleSuiteFromTasks(cycleId: string, input: EvalSuiteInput): EvalSuite {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "创建任务集");
    if (cycle.suiteId) throw new RuntimeError("INVALID_STATE", "改进循环已绑定任务集");
    if (input.scenarioId !== cycle.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "任务集场景与改进循环不一致");
    }
    const scenario = this.requireScenario(cycle.scenarioId);
    const packed = this.applyApprovedEvaluationPack(scenario, input.tasks);
    return this.bindCycleSuite(cycle, {
      ...input,
      scenarioId: cycle.scenarioId,
      ...(packed.evaluationPack ? { evaluationPack: packed.evaluationPack } : {}),
      ...(packed.holdoutIndependent !== undefined ? { holdoutIndependent: packed.holdoutIndependent } : {}),
      tasks: packed.tasks,
    });
  }

  /**
   * Consume the scenario policy's approvedEvaluationPackRef when creating a cycle suite:
   * resolve the referenced approved suite (same scenario, version + reviewer recorded), merge its
   * regression and holdout tasks (with collision-safe ids), and stamp provenance on the new suite.
   */
  private applyApprovedEvaluationPack(
    scenario: Scenario,
    tasks: EvalSuiteInput["tasks"],
  ): {
    tasks: EvalSuiteInput["tasks"];
    evaluationPack?: { version: string; reviewedBy: string; ref: string; contentDigest: string };
    holdoutIndependent?: boolean;
  } {
    const ref = scenario.policy.approvedEvaluationPackRef?.trim();
    if (!ref) return { tasks };
    let pack: EvalSuite | null = null;
    try {
      pack = this.store.getSuite(ref);
    } catch {
      pack = null;
    }
    if (!pack) {
      throw new RuntimeError("NOT_FOUND", `场景策略绑定的预置评测包不存在：${ref}`);
    }
    if (pack.scenarioId && pack.scenarioId !== scenario.id) {
      throw new RuntimeError("INVALID_COMMAND", `预置评测包 ${ref} 不属于当前场景`);
    }
    const meta = pack.evaluationPack;
    if (!meta || !meta.version.trim() || !meta.reviewedBy.trim()) {
      throw new RuntimeError("INVALID_COMMAND", `预置评测包 ${ref} 缺少版本或审核人记录，不能作为回归/留出来源`);
    }
    if (!evaluationPackApprovalValid(pack)) {
      throw new RuntimeError("INVALID_COMMAND", `预置评测包 ${ref} 的内容已变更或缺少审核摘要，请重新审核`);
    }
    const packRegression = pack.tasks.filter((task) => task.split === "regression");
    const packHoldout = pack.tasks.filter((task) => task.split === "holdout");
    if (packRegression.length === 0 || packHoldout.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", `预置评测包 ${ref} 必须同时包含 regression 与 holdout 用例`);
    }
    const usedIds = new Set(tasks.map((task) => task.id));
    const merged = [...tasks];
    for (const task of [...packRegression, ...packHoldout]) {
      let id = task.id;
      if (usedIds.has(id)) {
        const suffix = "-pack";
        const base = id.slice(0, Math.max(1, 60 - suffix.length));
        id = `${base}${suffix}`;
        let n = 2;
        while (usedIds.has(id)) {
          const tail = `-pack${n++}`;
          id = `${base.slice(0, Math.max(1, 60 - tail.length))}${tail}`;
        }
      }
      usedIds.add(id);
      merged.push({ ...task, id });
    }
    const independent = computeHoldoutIndependent(merged);
    if (independent !== true) {
      throw new RuntimeError(
        "INVALID_COMMAND",
        `预置评测包 ${ref} 的 holdout 与 target 同源（题面或来源/轮次重叠），不能作为独立留出`,
      );
    }
    return {
      tasks: merged,
      evaluationPack: {
        ref: pack.id,
        version: meta.version,
        reviewedBy: meta.reviewedBy,
        contentDigest: evaluationPackDigest(scenario.id, merged),
      },
      holdoutIndependent: true,
    };
  }

  private bindCycleSuite(cycle: EvalCycle, input: EvalSuiteInput): EvalSuite {
    const suite = this.createSuite(input);
    const bound: EvalSuite = { ...suite, cycleId: cycle.id };
    this.store.saveSuite(bound);
    this.updateCycle(
      cycle.id,
      { suiteId: suite.id, ...(cycle.status === "promoted" ? {} : { status: "ready" as EvalCycleStatus }) },
      {
        kind: "suite.created",
        actor: "user",
        message: `创建任务集：${suite.name}（${suite.id}）`,
        ref: { type: "eval_suite", id: suite.id },
      },
    );
    return bound;
  }

  createCycleProposal(cycleId: string, input: CreateEvalCycleProposalInput): EvalProposal {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "创建候选");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    return this.createProposal({ ...input, suiteId: cycle.suiteId });
  }

  async generateCycleCandidate(
    cycleId: string,
    opts: { quick?: boolean; signal?: AbortSignal; onProgress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvalProposal> {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "生成候选");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    if (!cycle.diagnosisId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有诊断结果，无法生成分析候选");
    return this.generateCandidateFromDiagnosis(
      cycle.diagnosisId,
      { suiteId: cycle.suiteId },
      opts.quick ? { ...opts, requireFullBaseline: true } : opts,
    );
  }

  startCycleEvolution(
    cycleId: string,
    input: StartEvalCycleEvolutionInput = {},
  ): { job: EvalJob; evolution: EvolutionRun } {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "启动演化");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    const hasSeeds = Boolean(input.seeds && input.seeds.length > 0);
    const analysisId = hasSeeds ? undefined : cycle.diagnosisId;
    if (!analysisId && !hasSeeds) {
      throw new RuntimeError("INVALID_COMMAND", "需要诊断结果或至少一个种子候选（seeds）");
    }
    return this.startEvolution({
      suiteId: cycle.suiteId,
      ...(analysisId ? { analysisId } : {}),
      ...(input.seeds ? { seeds: input.seeds } : {}),
      ...(input.mcpMock !== undefined ? { mcpMock: input.mcpMock } : {}),
      ...(input.objective ? { objective: input.objective } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
    });
  }

  /** V03: attach a release-bound post-check run to the latest promotion (never for rollback). */
  attachReleasePostCheckRun(cycleId: string, proposalId: string | undefined, run: EvalRun): boolean {
    const latest = this.store.getCycle(cycleId);
    if (!latest) return false;
    if (proposalId && latest.promotedProposalId !== proposalId) return false;
    if (!latest.promotedProposalId) return false;
    const withRun: EvalCycle = { ...latest, postPromotionRunId: run.id, updatedAt: this.now() };
    this.appendCycleEvent(
      withRun,
      "post_check.run",
      "system",
      `上线后复测：分数 ${run.score !== undefined ? run.score.toFixed(2) : "-"}（${run.passed ? "通过" : "未通过"}）`,
      { type: "eval_run", id: run.id },
    );
    return true;
  }

  /** Re-run the suite baseline after promotion to measure the online effect of the promoted candidate. */
  startCyclePostCheck(cycleId: string): { job: EvalJob; cycle: EvalCycle } {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "上线后复测");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集，无法上线后复测");
    if (!cycle.promotedProposalId) throw new RuntimeError("INVALID_STATE", "尚无已晋升提案，无法上线后复测");
    const suite = this.requireSuite(cycle.suiteId);
    const taskCount = Math.max(1, suite.tasks.length);
    const promotedProposalId = cycle.promotedProposalId;
    const job = this.jobs.enqueue("cycle_post_check", async (ctx) => {
      ctx.progress(0, taskCount, "上线后复测运行中");
      try {
        const run = await this.runEval(
          { suiteId: suite.id },
          {
            baseline: "skip",
            signal: ctx.signal,
            onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message ?? "上线后复测"),
          },
        );
        if (ctx.signal.aborted || run.error === "已取消") throw new Error("已取消");
        if (run.status !== "completed") {
          throw new RuntimeError("KERNEL_ERROR", run.error ?? `上线后复测运行失败：${run.status}`);
        }
        const latest = this.store.getCycle(cycleId);
        if (!latest || latest.promotedProposalId !== promotedProposalId) {
          throw new RuntimeError("INVALID_STATE", "改进循环已变更或已删除，复测结果不再适用于当前晋升");
        }
        const withRun: EvalCycle = { ...latest, postPromotionRunId: run.id, updatedAt: this.now() };
        this.appendCycleEvent(
          withRun,
          "post_check.run",
          "system",
          `上线后复测：分数 ${run.score !== undefined ? run.score.toFixed(2) : "-"}（${run.passed ? "通过" : "未通过"}）`,
          { type: "eval_run", id: run.id },
        );
        ctx.progress(taskCount, taskCount);
        return { kind: "eval_cycle", id: cycleId };
      } catch (err) {
        if (!ctx.signal.aborted && !(err instanceof Error && err.message === "已取消")) {
          const latest = this.store.getCycle(cycleId);
          if (latest && latest.promotedProposalId === promotedProposalId) {
            this.appendCycleEvent(
              latest,
              "post_check.failed",
              "system",
              `上线后复测失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        throw err;
      }
    }, { cycleId, targetId: cycleId });
    return { job, cycle: this.cycleSummary(cycle) };
  }

  private runMetrics(run: EvalRun | null | undefined): {
    avgLatencyMs?: number;
    avgToolCalls?: number;
    avgTokens?: number;
    totalTokens?: number;
  } {
    if (!run || run.results.length === 0) return {};
    const results = run.results;
    const durations = results.map((r) => r.durationMs).filter((v): v is number => typeof v === "number");
    const avgLatencyMs = durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : undefined;
    const avgToolCalls =
      Math.round((results.reduce((sum, r) => sum + (r.toolCalls?.length ?? 0), 0) / results.length) * 100) / 100;
    let totalTokens = run.usage?.totalTokens;
    let avgTokens = run.usage?.avgTokensPerTask;
    if (totalTokens === undefined) {
      const values = results.map((r) => r.usage?.totalTokens).filter((v): v is number => typeof v === "number");
      if (values.length > 0) {
        totalTokens = values.reduce((a, b) => a + b, 0);
        avgTokens = Math.round(totalTokens / values.length);
      }
    }
    return {
      ...(avgLatencyMs !== undefined ? { avgLatencyMs } : {}),
      avgToolCalls,
      ...(avgTokens !== undefined ? { avgTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
  }

  /** Replay fixture grouping key: baseline-mock runs share one group, recorded runs another. */
  private fixtureKeyForRun(run: EvalRun): string {
    if (run.mcpMock) return "baseline_mock";
    const ids = Object.values(run.fixtureSetIds ?? {});
    if (ids.length > 0) return [...new Set(ids)].sort().join("+");
    return "recorded";
  }

  private runPassRate(run: EvalRun | null | undefined): number | undefined {
    if (!run || run.results.length === 0) return undefined;
    return round4(run.results.filter((r) => r.passed).length / run.results.length);
  }

  private baselineMetrics(run: EvalRun): EvalBaselineMetrics {
    const results = run.results;
    const passed = results.filter((r) => r.passed).length;
    const metrics = this.runMetrics(run);
    return {
      runId: run.id,
      taskCount: results.length,
      passRate: results.length > 0 ? round4(passed / results.length) : 0,
      avgScore: run.score ?? 0,
      // Editable score never falls back to the full (all-task) score.
      ...(run.editableScore !== undefined ? { editableScore: run.editableScore } : {}),
      fixtureKey: this.fixtureKeyForRun(run),
      ...(metrics.avgLatencyMs !== undefined ? { avgLatencyMs: metrics.avgLatencyMs } : {}),
      ...(metrics.avgToolCalls !== undefined ? { avgToolCalls: metrics.avgToolCalls } : {}),
      ...(metrics.avgTokens !== undefined ? { avgTokens: metrics.avgTokens } : {}),
      ...(metrics.totalTokens !== undefined ? { totalTokens: metrics.totalTokens } : {}),
    };
  }

  private buildReportIssues(
    diagnosis: EvalDiagnosis | null,
    suite: EvalSuite | null,
    baselineRun: EvalRun | null,
    candidates: EvalReportCandidate[],
  ): EvalReportIssue[] {
    if (!diagnosis) return [];
    const adviceList = (diagnosis.adviceIds ?? [])
      .map((id) => this.store.getAdvice(id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    return diagnosis.findings.map((finding) => {
      let baselineHits: { failed: number; total: number } | undefined;
      const exp = finding.expectation?.trim();
      // Current-task hits only make sense when the baseline ran the same suite revision and grading rules.
      if ((finding.observableCheck || exp) && suite && baselineRun
        && baselineRun.suiteUpdatedAt === suite.updatedAt && gradingIsCurrent(baselineRun)) {
        const outcomes: boolean[] = [];
        for (const task of suite.tasks) {
          const index = task.checks.findIndex((check) => finding.observableCheck
            ? isDeepStrictEqual(check, finding.observableCheck)
            : check.type === "contains" && check.value.trim().toLowerCase() === exp?.toLowerCase());
          const result = baselineRun.results.find((entry) => entry.taskId === task.id);
          if (index < 0 || !result) continue;
          const score = result.vector?.[`${index}:${task.checks[index]!.type}`];
          if (score !== undefined) outcomes.push(score === 1 && !result.error);
        }
        if (outcomes.length) baselineHits = { failed: outcomes.filter((passed) => !passed).length, total: outcomes.length };
      }
      const wantsAdvice = finding.category === "mcp" || finding.category === "mixed";
      const adviceCount = wantsAdvice
        ? adviceList.filter((item) => item.source?.findingId === finding.id).length
        : 0;
      const relatedCandidateKeys = candidates
        .filter((candidate) => {
          if (finding.category === "mixed") return true;
          if (finding.category === "skill") return candidate.kind === "skill";
          if (finding.category === "prompt") return candidate.kind === "prompt";
          return false;
        })
        .map((candidate) => candidate.key);
      return {
        id: finding.id,
        category: finding.category,
        turnIndex: finding.turnIndex,
        rootCause: finding.rootCause,
        ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
        evidence: finding.evidence,
        confidence: finding.confidence,
        ...(finding.observableCheck ? { expectation: describeCheck(finding.observableCheck) } : exp ? { expectation: exp } : {}),
        ...(baselineHits ? { baselineHits } : {}),
        adviceCount,
        ...(relatedCandidateKeys.length > 0 ? { relatedCandidateKeys } : {}),
      };
    });
  }

  private buildReportCandidates(cycle: EvalCycle, suite: EvalSuite | null): EvalReportCandidate[] {
    const proposals = cycle.proposalIds
      .map((id) => this.store.getProposal(id))
      .filter((p): p is EvalProposal => Boolean(p));
    const evolutionCandidates: Array<{ evolution: EvolutionRun; candidate: EvolutionCandidate }> = [];
    for (const evoId of cycle.evolutionIds) {
      const evo = this.store.getEvolution(evoId);
      if (!evo) continue;
      for (const candidate of evo.candidates) {
        if (candidate.proposalId && proposals.some((p) => p.id === candidate.proposalId)) continue;
        evolutionCandidates.push({ evolution: evo, candidate });
      }
    }
    const scenario = suite?.scenarioId && this.scenarios ? this.scenarios.get(suite.scenarioId) : null;
    type Entry = Omit<EvalReportCandidate, "label">;
    const entries: Entry[] = [];
    for (const proposal of proposals) {
      const evalRun = proposal.evalRunId ? this.store.getRun(proposal.evalRunId) : null;
      let checks: MechanicalCheckResult[] = proposal.mechanicalChecks ?? [];
      const target = proposal.target;
      if (checks.length === 0) {
        const resolved = resolveCandidateTarget(
          { scenarioId: proposal.scenarioId ?? suite?.scenarioId ?? null },
          {
            kind: proposal.kind,
            target: proposal.target,
            name: proposal.name,
            content: proposal.content,
          },
        );
        checks = this.mechanicalChecksFor(resolved, scenario);
      }
      let source: EvalReportCandidate["source"] = "manual";
      if (proposal.origin?.evolutionRunId && proposal.origin.candidateId) {
        const evo = this.store.getEvolution(proposal.origin.evolutionRunId);
        const ec = evo?.candidates.find((c) => c.id === proposal.origin?.candidateId);
        source = ec?.origin ?? "manual";
      } else if (proposal.origin?.analysisId) {
        source = "analysis";
      }
      const metrics = this.runMetrics(evalRun);
      const blockingFailed = blockingMechanicalFailures(checks).length > 0;
      let approvalIssue: string | undefined;
      if (proposal.status === "passed") {
        if (!suite) approvalIssue = "任务集不存在，无法上线";
        else {
          try {
            approvalIssue = this.proposalApprovalIssue(proposal, suite);
          } catch (err) {
            approvalIssue = errorText(err);
          }
        }
      }
      let status: EvalReportCandidate["status"] = "draft";
      if (proposal.status === "promoted") status = "promoted";
      else if (proposal.status === "rejected") status = "rejected";
      else if (blockingFailed || proposal.status === "checks_failed") status = "checks_failed";
      else if (proposal.status === "passed") status = "feasible";
      else if (proposal.status === "failed") status = "infeasible";
      const gateReasons: string[] | undefined =
        proposal.gateReasons && proposal.gateReasons.length > 0 ? proposal.gateReasons : undefined;
      const reasonCodes = [...new Set([
        ...(proposal.gateReasonCodes ?? []),
        ...(evalRun?.reasonCodes ?? []),
        ...(approvalIssue ? classifyApprovalIssueReasonCodes(approvalIssue) : []),
      ])];
      // Resolve the candidate's own evaluation-time baseline; never substitute another reference.
      const ownBaselineRun = proposal.baselineRunId ? this.store.getRun(proposal.baselineRunId) : null;
      const evalFixtureKey = evalRun ? this.fixtureKeyForRun(evalRun) : undefined;
      const ownBaselineScore = ownBaselineRun && evalFixtureKey && this.fixtureKeyForRun(ownBaselineRun) === evalFixtureKey
        ? ownBaselineRun.editableScore
        : undefined;
      const editableScore = evalRun?.editableScore;
      entries.push({
        key: proposal.id,
        id: proposal.origin?.candidateId ?? proposal.id,
        source,
        kind: proposal.kind,
        target,
        name: proposal.name,
        content: proposal.content,
        ...(proposal.rationale ? { rationale: proposal.rationale } : {}),
        status,
        ...(proposal.origin?.evolutionRunId ? { evolutionId: proposal.origin.evolutionRunId } : {}),
        proposalId: proposal.id,
        ...(editableScore !== undefined ? { editableScore } : {}),
        ...(evalRun?.score !== undefined || proposal.evalScore !== undefined
          ? { evalScore: evalRun?.score ?? proposal.evalScore }
          : {}),
        ...(ownBaselineScore !== undefined ? { baselineScore: ownBaselineScore } : {}),
        ...(this.runPassRate(evalRun) !== undefined ? { passRate: this.runPassRate(evalRun)! } : {}),
        ...(evalRun?.scoreVector ? { perTask: evalRun.scoreVector } : {}),
        ...(proposal.gatePassed !== undefined ? { gatePassed: proposal.gatePassed } : {}),
        ...(gateReasons ? { gateReasons } : {}),
        ...(reasonCodes.length > 0 ? { reasonCodes } : {}),
        ...(proposal.evalRunId ? { runId: proposal.evalRunId } : {}),
        ...(proposal.baselineRunId ? { baselineRunId: proposal.baselineRunId } : {}),
        ...(approvalIssue ? { approvalIssue } : {}),
        ...metrics,
        mechanicalChecks: checks,
        ...(evalFixtureKey ? { fixtureKey: evalFixtureKey } : {}),
        activeContent: this.activeContentForCandidate(target, proposal.name, scenario),
        createdAt: proposal.createdAt,
      });
    }
    for (const { evolution, candidate } of evolutionCandidates) {
      const run = candidate.runId ? this.store.getRun(candidate.runId) : null;
      let checks = candidate.mechanicalChecks ?? [];
      let target = candidate.target;
      try {
        const resolved = resolveCandidateTarget(
          { scenarioId: evolution.scenarioId ?? suite?.scenarioId ?? null },
          {
            kind: candidate.kind,
            target: candidate.target,
            ...(candidate.name !== undefined ? { name: candidate.name } : {}),
            content: candidate.content,
          },
        );
        target = resolved.target;
        if (checks.length === 0) checks = this.mechanicalChecksFor(resolved, scenario);
      } catch {
        // keep stored target / checks
      }
      const metrics = this.runMetrics(run);
      const evolutionBaseline = evolution.baselineRunId ? this.store.getRun(evolution.baselineRunId) : null;
      let approvalIssue: string | undefined;
      if (candidate.feasible && !candidate.proposalId && !candidate.error) {
        if (!suite) approvalIssue = "任务集不存在，无法上线";
        else if (!run) approvalIssue = "候选评测记录缺失，请重新演化";
        else if (!evolutionBaseline) approvalIssue = "基线评测记录缺失，请重新演化";
        else {
          try {
            const cycle = this.cycleForSuite(suite.id);
            const locked = cycle ? this.lockedBaseline(suite, this.baselineModeOf(evolutionBaseline) === "baseline_mock") : null;
            if (cycle && (!locked || locked.id !== evolutionBaseline.id)) {
              approvalIssue = "循环基线已更换，请重新演化";
            } else {
              const staleReason = this.baselineStaleReason(evolutionBaseline, suite);
              if (staleReason) approvalIssue = `基线已过期（${staleReason}），请重新演化`;
              else if (run.environmentDigest !== evolutionBaseline.environmentDigest) approvalIssue = "评测环境与基线不一致，请重新演化";
              else {
                const gate = evaluateGate(evolutionBaseline, run, suite, evolution.objective.epsilon);
                if (!gate.passed) approvalIssue = `候选未通过门禁：${gate.reasons.join("；") || "未通过"}`;
              }
            }
          } catch (err) {
            approvalIssue = errorText(err);
          }
        }
      }
      let status: EvalReportCandidate["status"] = "draft";
      if (candidate.evaluating) status = "evaluating";
      else if (candidate.proposalId) status = "feasible";
      else if (candidate.error && (candidate.eliminatedBy === "mechanical_checks" || candidate.error.startsWith("机械检查未通过")))
        status = "checks_failed";
      else if (candidate.feasible) status = "feasible";
      else if (candidate.runId || candidate.error) status = "infeasible";
      const runFixtureKey = run ? this.fixtureKeyForRun(run) : undefined;
      const ownBaselineScore = evolutionBaseline && runFixtureKey && this.fixtureKeyForRun(evolutionBaseline) === runFixtureKey
        ? evolutionBaseline.editableScore
        : undefined;
      const editableScore = run?.editableScore ?? candidate.editableScore;
      entries.push({
        key: `${evolution.id}#${candidate.id}`,
        id: candidate.id,
        source: candidate.origin,
        kind: candidate.kind,
        target,
        name: candidate.name ?? "",
        content: candidate.content,
        ...(candidate.rationale ? { rationale: candidate.rationale } : {}),
        status,
        generation: candidate.generation,
        parents: candidate.parents,
        evolutionId: evolution.id,
        ...(candidate.proposalId ? { proposalId: candidate.proposalId } : {}),
        ...(editableScore !== undefined ? { editableScore } : {}),
        ...(run?.score !== undefined ? { evalScore: run.score } : {}),
        ...(ownBaselineScore !== undefined ? { baselineScore: ownBaselineScore } : {}),
        ...(this.runPassRate(run) !== undefined ? { passRate: this.runPassRate(run)! } : {}),
        ...(Object.keys(candidate.perTask).length > 0 ? { perTask: candidate.perTask } : {}),
        gatePassed: candidate.feasible,
        ...(candidate.eliminatedBy ? { gateReasons: [candidate.eliminatedBy] } : {}),
        ...(() => {
          const codes = [...new Set([
            ...(run?.reasonCodes ?? []),
            ...(approvalIssue ? classifyApprovalIssueReasonCodes(approvalIssue) : []),
          ])];
          return codes.length > 0 ? { reasonCodes: codes } : {};
        })(),
        ...(candidate.runId ? { runId: candidate.runId } : {}),
        ...(evolution.baselineRunId ? { baselineRunId: evolution.baselineRunId } : {}),
        ...(approvalIssue ? { approvalIssue } : {}),
        ...metrics,
        mechanicalChecks: checks,
        ...(runFixtureKey ? { fixtureKey: runFixtureKey } : {}),
        activeContent: this.activeContentForCandidate(target, candidate.name ?? "", scenario),
        ...(candidate.evaluating ? { evaluating: true } : {}),
        ...(candidate.error ? { error: candidate.error } : {}),
        createdAt: candidate.createdAt,
      });
    }
    entries.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key));
    return entries.map((entry, index) => ({ ...entry, label: reportCandidateLabel(index) }));
  }

  private buildRecommendation(candidates: EvalReportCandidate[]): EvalReportRecommendation {
    const scoreOf = (candidate: EvalReportCandidate): number | undefined => candidate.editableScore;
    const fmtScore = (value: number | undefined): string => (value === undefined ? "—" : value.toFixed(2));
    const compareScore = (a: EvalReportCandidate, b: EvalReportCandidate): number => {
      const left = scoreOf(a);
      const right = scoreOf(b);
      if (left === undefined && right === undefined) return 0;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return right - left;
    };
    const pooled = candidates.filter(
      (c) =>
        (c.status === "feasible" || c.status === "promoted") &&
        !c.error &&
        !c.approvalIssue &&
        blockingMechanicalFailures(c.mechanicalChecks).length === 0,
    );
    const available = pooled.filter((c) => c.status === "feasible");
    // Prefer a new candidate still waiting for approval; fall back to the already promoted one.
    const feasible = available.length > 0 ? available : pooled;
    feasible.sort(
      (a, b) =>
        compareScore(a, b) ||
        (a.avgLatencyMs ?? Number.POSITIVE_INFINITY) - (b.avgLatencyMs ?? Number.POSITIVE_INFINITY) ||
        (a.avgToolCalls ?? Number.POSITIVE_INFINITY) - (b.avgToolCalls ?? Number.POSITIVE_INFINITY) ||
        (a.avgTokens ?? Number.POSITIVE_INFINITY) - (b.avgTokens ?? Number.POSITIVE_INFINITY) ||
        a.createdAt - b.createdAt,
    );
    if (feasible.length > 0) {
      const best = feasible[0]!;
      // Use the candidate's own evaluation-time baseline (never another grouping's baseline).
      const ownBaseline = best.baselineScore;
      const bestScore = scoreOf(best);
      const delta = bestScore !== undefined && ownBaseline !== undefined ? bestScore - ownBaseline : undefined;
      const baselineSummary = ownBaseline !== undefined
        ? `${ownBaseline.toFixed(2)}${delta !== undefined ? `（${delta >= 0 ? "+" : ""}${delta.toFixed(2)}）` : ""}`
        : "—";
      const referenceSummary = best.baselineRunId ? `参照运行 ${best.baselineRunId}` : "参照运行缺失";
      const reasons: string[] = [];
      reasons.push(`可行候选 ${feasible.length} 个，按可编辑均分排序（同分比较延迟 / 工具调用 / Tokens）`);
      reasons.push(
        `候选 ${best.label}（${best.name}）可编辑均分 ${fmtScore(scoreOf(best))}，基线 ${baselineSummary}（${referenceSummary}）`,
      );
      if (best.avgLatencyMs !== undefined) reasons.push(`平均延迟 ${best.avgLatencyMs}ms`);
      if (best.avgToolCalls !== undefined) reasons.push(`平均工具调用 ${best.avgToolCalls.toFixed(2)} 次`);
      if (best.avgTokens !== undefined) reasons.push(`平均 Tokens ≈ ${best.avgTokens}`);
      const others = feasible
        .slice(1)
        .map((c) => `${c.label}（${fmtScore(scoreOf(c))}）`)
        .join("、");
      if (others) reasons.push(`其它可行候选：${others}`);
      const promotedOnly = best.status === "promoted";
      return {
        candidateKey: best.key,
        label: best.label,
        text: promotedOnly
          ? `当前线上版本 ${best.label}：可编辑均分 ${fmtScore(scoreOf(best))}（基线 ${baselineSummary}）`
          : `推荐候选 ${best.label}：可编辑均分 ${fmtScore(scoreOf(best))}（基线 ${baselineSummary}）`,
        reasons: promotedOnly
          ? ["暂无新的可上线候选", ...reasons.slice(1)]
          : reasons,
      };
    }
    const failures = new Map<string, number>();
    for (const candidate of candidates) {
      if (candidate.status === "evaluating") continue;
      const list =
        candidate.approvalIssue
          ? [candidate.approvalIssue]
          : candidate.gateReasons && candidate.gateReasons.length > 0
            ? candidate.gateReasons
            : candidate.error
              ? [candidate.error]
              : candidate.status === "infeasible"
                ? ["门禁未通过（历史评测记录缺少原因）"]
                : [];
      for (const reason of list) failures.set(reason, (failures.get(reason) ?? 0) + 1);
    }
    const top = [...failures.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([reason, count]) => `${reason}（${count} 个候选）`);
    return {
      text:
        candidates.length === 0
          ? "还没有候选：可先生成单候选并评测，或启动 GEPA 演化"
          : "暂无通过门禁的可行候选",
      reasons: top.length > 0 ? top : candidates.length > 0 ? ["候选尚未完成评测"] : [],
    };
  }

  /** Validate a historical run selected for report comparison (never used as the cycle working baseline). */
  private historicalBaselineIssue(
    run: EvalRun,
    suite: EvalSuite,
  ): { code: "NOT_FOUND" | "INVALID_STATE"; message: string } | undefined {
    if (run.suiteId !== suite.id) {
      return { code: "NOT_FOUND", message: `基线运行不属于该循环的任务集：${run.id}` };
    }
    if (run.status !== "completed") {
      return { code: "INVALID_STATE", message: `只能选择已完成的评测运行作为历史基线（当前状态：${run.status}）` };
    }
    if (run.error) {
      return { code: "INVALID_STATE", message: "历史基线运行存在执行错误，不能用于对比" };
    }
    const errored = run.results.filter((result) => Boolean(result.error));
    if (errored.length > 0) {
      return { code: "INVALID_STATE", message: `历史基线运行存在任务执行错误（${errored.map((r) => r.taskId).join("、")}），不能用于对比` };
    }
    const resultIds = new Set(run.results.map((result) => result.taskId));
    let complete = run.results.length > 0 && resultIds.size === run.results.length;
    if (complete && run.scoreVector) {
      const vectorIds = Object.keys(run.scoreVector);
      complete = vectorIds.length === resultIds.size && vectorIds.every((taskId) => resultIds.has(taskId));
    } else if (complete && run.suiteUpdatedAt === suite.updatedAt) {
      // Same suite revision: verify against the current task list.
      complete = suite.tasks.every((task) => resultIds.has(task.id));
    }
    if (!complete || !run.results.every((result) => Number.isFinite(result.score))) {
      return { code: "INVALID_STATE", message: "历史基线运行缺少完整结果，不能用于对比" };
    }
    if (run.score === undefined || !Number.isFinite(run.score) || run.score < 0 || run.score > 1) {
      return { code: "INVALID_STATE", message: "历史基线运行缺少有效分数，不能用于对比" };
    }
    return undefined;
  }

  getCycleReport(id: string, options: { baselineRunId?: string } = {}): EvalCycleReport {
    const cycle = this.requireCycle(id);
    const diagnosis = cycle.diagnosisId ? this.store.getDiagnosis(cycle.diagnosisId) ?? null : null;
    const suite = cycle.suiteId ? this.store.getSuite(cycle.suiteId) ?? null : null;
    let baselineRun: EvalRun | null = cycle.baselineRunId ? this.store.getRun(cycle.baselineRunId) : null;
    if (options.baselineRunId) {
      const override = this.store.getRun(options.baselineRunId);
      if (!override || !suite || !cycle.suiteId || override.candidate || override.suiteId !== cycle.suiteId) {
        throw new RuntimeError("NOT_FOUND", `基线运行不存在或不属于该循环的任务集：${options.baselineRunId}`);
      }
      const issue = this.historicalBaselineIssue(override, suite);
      if (issue) throw new RuntimeError(issue.code, issue.message);
      baselineRun = override;
    }
    const baselineMetrics = baselineRun ? this.baselineMetrics(baselineRun) : null;
    const candidates = this.buildReportCandidates(cycle, suite);
    const issues = this.buildReportIssues(diagnosis, suite, baselineRun, candidates);
    const latestEvolution = [...cycle.evolutionIds]
      .reverse()
      .map((evoId) => this.store.getEvolution(evoId))
      .find((evo): evo is EvolutionRun => Boolean(evo));
    const pareto = latestEvolution
      ? {
          evolutionId: latestEvolution.id,
          frontier: [...latestEvolution.frontier],
          ...(latestEvolution.bestCandidateId ? { bestCandidateId: latestEvolution.bestCandidateId } : {}),
        }
      : { frontier: [] };
    const recommendation = this.buildRecommendation(candidates);
    const promotedProposal = cycle.promotedProposalId ? this.store.getProposal(cycle.promotedProposalId) ?? null : null;
    const postCheckBaselineRunId = promotedProposal?.baselineRunId;
    const postCheckBaselineRun = postCheckBaselineRunId ? this.store.getRun(postCheckBaselineRunId) : null;
    const postCheckBaselineMetrics = postCheckBaselineRun ? this.baselineMetrics(postCheckBaselineRun) : null;
    const postCheckRun = cycle.postPromotionRunId ? this.store.getRun(cycle.postPromotionRunId) : null;
    let postCheckComparable: boolean | undefined;
    if (postCheckRun) {
      postCheckComparable = Boolean(
        postCheckBaselineRun &&
          postCheckBaselineRun.id !== postCheckRun.id &&
          !postCheckBaselineRun.candidate &&
          !postCheckRun.candidate &&
          postCheckRun.status === "completed" &&
          postCheckRun.suiteId === postCheckBaselineRun.suiteId &&
          postCheckRun.suiteUpdatedAt === postCheckBaselineRun.suiteUpdatedAt &&
          gradingIsCurrent(postCheckBaselineRun) &&
          gradingIsCurrent(postCheckRun) &&
          Boolean(postCheckRun.mcpMock) === Boolean(postCheckBaselineRun.mcpMock) &&
          this.fixtureKeyForRun(postCheckRun) === this.fixtureKeyForRun(postCheckBaselineRun),
      );
    }
    const timeline = [...cycle.events].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    return {
      cycle: this.cycleSummary(cycle),
      diagnosis,
      suite,
      baselineRun,
      baselineMetrics,
      issues,
      candidates,
      pareto,
      recommendation,
      postCheckRun,
      ...(postCheckBaselineRunId ? { postCheckBaselineRunId } : {}),
      postCheckBaselineMetrics,
      ...(postCheckComparable !== undefined ? { postCheckComparable } : {}),
      timeline,
    };
  }

  // -------------------------------------------------------------------------
  // Async jobs (platform-internal foundation)
  // -------------------------------------------------------------------------

  listJobs(): EvalJob[] {
    return this.jobs.list();
  }

  getJob(id: string): EvalJob {
    return this.jobs.get(id);
  }

  cancelJob(id: string): EvalJob {
    const existing = this.jobs.get(id);
    const job = this.jobs.cancel(id);
    if (existing.status === "queued" && job.kind === "evolution_run") {
      // Cancelled before its runner started: the execution path will never finalize the record.
      this.finalizeQueuedEvolutionCancel(job.targetId, job.id);
    }
    return job;
  }

  waitForJob(id: string): Promise<EvalJob> {
    return this.jobs.wait(id);
  }

  /** Wait until a job's queued/running promise truly exits (even after cancel marks it terminal). */
  waitForJobExit(id: string): Promise<EvalJob> {
    return this.jobs.waitForExit(id);
  }

  isJobInFlight(id: string): boolean {
    return this.jobs.isInFlight(id);
  }

  findJob(id: string): EvalJob | null {
    return this.store.getJob(id);
  }

  private wrapAutomationRunner(
    runner: (ctx: EvalJobContext) => Promise<EvalJobResultRef>,
    automation?: EvalJobAutomationContext,
  ): (ctx: EvalJobContext) => Promise<EvalJobResultRef> {
    if (!automation) return runner;
    return (ctx) =>
      withAutomationBudgetContext(
        {
          ledger: automation.ledger,
          attemptId: automation.attemptId,
          scenarioId: automation.scenarioId,
          step: automation.step,
          ordinal: automation.ordinal,
          ...(automation.quick !== undefined ? { quick: automation.quick } : {}),
          signal: ctx.signal,
        },
        () => runner(ctx),
      );
  }

  private jobRegistrationMeta(
    options: EvalJobEnqueueOptions | undefined,
  ): { jobId?: string; operationKey?: string; attemptRevision?: number } {
    return {
      ...(options?.jobId ? { jobId: options.jobId } : {}),
      ...(options?.automation?.operationKey ? { operationKey: options.automation.operationKey } : {}),
      ...(options?.automation?.attemptRevision !== undefined
        ? { attemptRevision: options.automation.attemptRevision }
        : {}),
    };
  }

  /** Enqueue a custom job (used by runtime-level analysis jobs) with cycle attribution. */
  enqueueJob(
    kind: EvalJobKind,
    runner: (ctx: EvalJobContext) => Promise<EvalJobResultRef>,
    meta: { cycleId?: string; targetId: string },
    options: EvalJobEnqueueOptions = {},
  ): EvalJob {
    return this.jobs.enqueue(kind, this.wrapAutomationRunner(runner, options.automation), {
      ...meta,
      ...this.jobRegistrationMeta(options),
    });
  }

  runEvalAsync(input: CreateEvalRunInput, options: EvalRunAsyncOptions = {}): EvalJob {
    const suite = this.requireSuite(input.suiteId);
    if (suite.scenarioId) this.requireScenario(suite.scenarioId);
    if (input.candidate) resolveCandidateTarget(suite, input.candidate);
    const cycleId = this.cycleForSuite(input.suiteId)?.id;
    const taskCount = Math.max(1, suite.tasks.length);
    const runner: (ctx: EvalJobContext) => Promise<EvalJobResultRef> = async (ctx) => {
      ctx.progress(0, taskCount, "准备评测");
      const run = await this.runEval(input, {
        baseline: options.baseline ?? "update",
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message ?? "评测运行中"),
      });
      if (ctx.signal.aborted || run.error === "已取消") throw new Error("已取消");
      if (options.automation) {
        // Baseline execution faults are persisted runs for the decision machine to classify,
        // not job crashes; return the run reference so receipts/attempts can link it.
        ctx.progress(taskCount, taskCount, run.status === "completed" ? "评测完成" : "评测结束");
        return { kind: "eval_run", id: run.id };
      }
      if (run.status !== "completed") {
        throw new RuntimeError("KERNEL_ERROR", run.error ?? `评测运行未完成：${run.status}`);
      }
      ctx.progress(taskCount, taskCount, "评测完成");
      return { kind: "eval_run", id: run.id };
    };
    return this.jobs.enqueue("eval_run", this.wrapAutomationRunner(runner, options.automation), {
      ...(cycleId ? { cycleId } : {}),
      targetId: input.suiteId,
      ...this.jobRegistrationMeta(options),
    });
  }

  evaluateProposalAsync(id: string, input: EvaluateProposalInput = {}, options: EvalJobEnqueueOptions = {}): EvalJob {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不能重复评测");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不能评测");
    const suiteId = input.suiteId ?? proposal.suiteId;
    const suite = this.requireSuite(suiteId);
    this.assertProposalSuiteAllowed(proposal, suiteId, "评测提案");
    this.assertCriteria(suite);
    this.assertSuiteCycleActive(suiteId, "评测提案");
    if (suite.scenarioId) this.requireScenario(suite.scenarioId);
    resolveCandidateTarget(suite, {
      kind: proposal.kind,
      target: proposal.target,
      name: proposal.name,
      content: proposal.content,
    });
    const cycleId = proposal.cycleId ?? this.cycleForSuite(suiteId)?.id;
    const runner: (ctx: EvalJobContext) => Promise<EvalJobResultRef> = async (ctx) => {
      ctx.progress(0, 1, "候选评测中");
      const result = await this.evaluateProposal(id, input, {
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message ?? "候选评测中"),
      });
      if (ctx.signal.aborted) throw new Error("已取消");
      return { kind: "eval_proposal", id: result.id };
    };
    return this.jobs.enqueue("proposal_evaluate", this.wrapAutomationRunner(runner, options.automation), {
      ...(cycleId ? { cycleId } : {}),
      targetId: id,
      ...this.jobRegistrationMeta(options),
    });
  }

  generateEvalCycleCandidateAsync(
    cycleId: string,
    input: GenerateEvalCycleCandidateInput = {},
    options: EvalJobEnqueueOptions = {},
  ): EvalJob {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "生成候选");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    if (!cycle.diagnosisId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有诊断结果，无法生成分析候选");
    const quick = input.mode === "quick";
    const runner: (ctx: EvalJobContext) => Promise<EvalJobResultRef> = async (ctx) => {
      ctx.progress(0, 3, quick ? "准备快速验证" : "准备生成候选");
      const proposal = await this.generateCycleCandidate(cycleId, {
        quick,
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message),
      });
      if (ctx.signal.aborted) throw new Error("已取消");
      return { kind: "eval_proposal", id: proposal.id };
    };
    return this.jobs.enqueue("cycle_candidate", this.wrapAutomationRunner(runner, options.automation), {
      cycleId,
      targetId: cycleId,
      ...this.jobRegistrationMeta(options),
    });
  }
}

/** Map report approval/issue text to unified reason codes (raw text remains on approvalIssue/gateReasons). */
function classifyApprovalIssueReasonCodes(issue: string): EvalReasonCode[] {
  if (/待人工复核/.test(issue)) return ["evidence_missing"];
  if (/缺失/.test(issue)) return ["evidence_missing"];
  if (/过期|已更新|已变更|不一致|更换/.test(issue)) return ["stale_evidence"];
  if (/运行故障|运行失败|超时|取消/.test(issue)) return ["tool_error"];
  if (/门禁|阈值|退化|未提升|未通过/.test(issue)) return ["quality_failure"];
  return [];
}

/** Report display label: 0 → A, 1 → B, … 25 → Z, 26 → AA. */
function reportCandidateLabel(index: number): string {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}
