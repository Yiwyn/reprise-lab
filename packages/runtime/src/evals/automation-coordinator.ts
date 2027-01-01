// ---------------------------------------------------------------------------
// M7.2 A03 — queue-external automation coordinator.
//
// The coordinator is NOT an EvalJob: it reads state, calls pure `decide()`, writes
// durable intent/receipts, enqueues at most one existing EvalCenter job, releases
// its lock and waits for that job to truly exit before deciding the next step.
// Synchronous steps also write receipts. Every step is bounded by maxStepsPerRun.
// Startup recovery never sends new paid calls: it reconciles interrupted jobs,
// receipts and the budget ledger, then pauses the attempt for explicit resume.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { computeHoldoutIndependent, evaluationPackApprovalValid, normalizeTaskPrompt } from "./suite-integrity.js";
import {
  AutomationAttemptSchema,
  AutomationControlEventSchema,
  AutomationRequestRecordSchema,
  AutomationRunSnapshotSchema,
  AutomationUsageSchema,
  StepReceiptSchema,
  EVAL_GRADING_VERSION,
  isPlaceholderEvalCheck,
  type AutomationActor,
  type AutomationAttempt,
  type AutomationBudget,
  type BudgetAttemptBudget,
  type BudgetCounters,
  type AutomationControlEventKind,
  type AutomationMode,
  type AutomationReasonCode,
  type AutomationRunSnapshot,
  type AutomationStep,
  type AutomationUsage,
  type EvalCycle,
  type EvalDiagnosis,
  type EvalJob,
  type EvalMcpReplayMode,
  type EvalPrecheckResult,
  type EvalProposal,
  type EvalRun,
  type EvalSuite,
  type EvalTaskResult,
  type Scenario,
  type StepReceipt,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { automationOperationKey, decide, type AutomationDecisionSnapshot } from "./automation.js";
import {
  AutomationStore,
  automationPayloadDigest,
  isTerminalAutomationState,
} from "./automation-store.js";
import {
  addBudgetCounters,
  effectiveEntryCounters,
  emptyBudgetCounters,
  entryHasUnknownUsage,
  type AutomationBudgetLedger,
} from "./budget.js";
import type {
  EvalJobAutomationApproval,
  EvalJobAutomationContext,
  EvalJobAutomationEnvironment,
} from "./center.js";
import { blockingMechanicalFailures } from "./mechanical.js";

export interface AutomationEnqueueRequest {
  jobId: string;
  operationKey: string;
  automation: EvalJobAutomationContext;
}

/**
 * Runtime-injected existing service actions. Reads are synchronous snapshots;
 * enqueue actions return the existing EvalJob created by EvalCenter/Runtime.
 * The coordinator never calls approveProposal or writes active resources.
 */
export interface AutomationCoordinatorActions {
  getCycle(cycleId: string): EvalCycle | null;
  getScenario(scenarioId: string): Scenario | null;
  getDiagnosis(id: string): EvalDiagnosis | null;
  getSuite(id: string): EvalSuite | null;
  getRun(id: string): EvalRun | null;
  getProposal(id: string): EvalProposal | null;
  getJob(id: string): EvalJob | null;
  precheckSuite(suiteId: string): EvalPrecheckResult;
  approvalFacts(proposalId: string): EvalJobAutomationApproval;
  environment(scenarioId: string, suiteId?: string | null): EvalJobAutomationEnvironment;
  isJobInFlight(jobId: string): boolean;
  waitForJobExit(jobId: string): Promise<EvalJob>;
  cancelJob(jobId: string): EvalJob;
  /** Existing cycle analysis action (enqueues cycle_analyze job, wrapped in budget context). */
  enqueueAnalyze(cycleId: string, request: AutomationEnqueueRequest): EvalJob | Promise<EvalJob>;
  /** Existing createCycleSuiteFromDiagnosis action (synchronous). */
  createSuite(cycleId: string): EvalSuite;
  /** Existing baseline suite run action (EvalCenter.runEvalAsync with baseline update). */
  enqueueBaseline(
    cycleId: string,
    suiteId: string,
    request: AutomationEnqueueRequest & { mcpMock: boolean },
  ): EvalJob | Promise<EvalJob>;
  /** Existing quick candidate action (generateEvalCycleCandidateAsync mode quick). */
  enqueueQuick(cycleId: string, request: AutomationEnqueueRequest): EvalJob | Promise<EvalJob>;
  /** Existing full candidate evaluation action (evaluateProposalAsync). */
  enqueueFull(cycleId: string, proposalId: string, request: AutomationEnqueueRequest): EvalJob | Promise<EvalJob>;
}

export type AutomationCrashPoint =
  | "after_intent"
  | "after_job_saved"
  | "after_job_result"
  | "after_receipt_settled";

export interface AutomationHookInfo {
  attemptId: string;
  step: AutomationStep;
  ordinal: number;
  operationKey: string;
  jobId?: string;
}

export interface AutomationCoordinatorOptions {
  store: AutomationStore;
  ledger: AutomationBudgetLedger;
  actions: AutomationCoordinatorActions;
  now?: () => number;
  /** Hard guard against step dispatch loops (default 40). */
  maxStepsPerRun?: number;
  /** Deterministic failure-injection hook (tests/acceptance); throwing simulates process death. */
  onHook?: (point: AutomationCrashPoint, info: AutomationHookInfo) => void;
}

export interface AutomationStartInput {
  cycleId: string;
  requestId: string;
  expectedRevision?: number;
  mode: AutomationMode;
  replayMode: EvalMcpReplayMode;
  actor?: AutomationActor;
  authorized?: boolean;
  replayAuthorized?: boolean;
  nextRoundAuthorized?: boolean;
  requireHardTokenCap?: boolean;
  /** Optional per-attempt budget override (must not exceed the scenario policy limits). */
  budget?: Partial<BudgetAttemptBudget>;
}

export interface AutomationControlInput {
  attemptId: string;
  requestId: string;
  expectedRevision?: number;
  actor?: AutomationActor;
  authorized?: boolean;
  replayAuthorized?: boolean;
  nextRoundAuthorized?: boolean;
}

export interface AutomationRecoveryItem {
  attemptId: string;
  cycleId: string;
  scenarioId: string;
  action:
    | "consumed_completed"
    | "retryable_intent_paused"
    | "unknown_result_paused"
    | "paused_for_confirmation"
    | "finalized_stopping"
    | "receipt_cancelled";
  state: AutomationAttempt["state"];
  reasonCode?: AutomationReasonCode;
  jobId?: string;
}

export interface AutomationRecoverySummary {
  recovered: AutomationRecoveryItem[];
}

interface CurrentFacts {
  env: EvalJobAutomationEnvironment;
  suite: EvalSuite | null;
  fixtureRefs: string[];
  goalSummary: string;
  currentReplayMode?: EvalMcpReplayMode;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function automationJobIdForOperation(operationKey: string): string {
  return `job_${sha256(operationKey).slice(0, 12)}`;
}

function zeroUsage(): AutomationUsage {
  return AutomationUsageSchema.parse({});
}

function countersToUsage(counters: BudgetCounters, tokensKnown: boolean): AutomationUsage {
  return AutomationUsageSchema.parse({
    diagnoses: counters.diagnoses,
    reflections: counters.reflections,
    candidates: counters.candidates,
    suiteRuns: counters.suiteRuns,
    quickRuns: counters.quickRuns,
    quickBaselineRuns: counters.quickBaselineRuns,
    isolatedTasks: counters.isolatedTasks,
    modelRequests: counters.modelRequests,
    tokens: tokensKnown ? counters.tokens : null,
    durationMs: counters.durationMs,
    usageUnknown: !tokensKnown,
  });
}

function fixtureRefsForSuite(suite: EvalSuite): string[] {
  const refs: string[] = [];
  for (const task of [...suite.tasks].sort((a, b) => a.id.localeCompare(b.id))) {
    const selection = task.mcpReplaySelection;
    if (selection) {
      const included = selection.includeCallIds ? [...selection.includeCallIds].sort().join(",") : "all";
      refs.push(`${task.id}:${selection.mode}:${included}`);
    }
    if (task.mcpReplay && task.mcpReplay.length > 0) {
      const callIds = task.mcpReplay.map((entry, index) => entry.callId ?? `${entry.tool}#${index}`).sort().join(",");
      refs.push(`${task.id}:recorded:${callIds}`);
    }
  }
  return refs.slice(0, 50);
}

function taskSourceKey(task: EvalSuite["tasks"][number]): string {
  const promptKey = normalizeTaskPrompt(task.prompt);
  if (task.source) {
    const range = task.source.turnRange ? `${task.source.turnRange.from}-${task.source.turnRange.to}` : "";
    const time = task.source.timeRange ? `${task.source.timeRange.from}-${task.source.timeRange.to}` : "";
    const entryIds = task.source.entryIds?.length ? task.source.entryIds.join(",") : "";
    if (range || time || entryIds) return `${task.source.sessionId}|${range}|${time}|${entryIds}|prompt:${promptKey}`;
    return `${task.source.sessionId}|prompt:${promptKey}`;
  }
  return `prompt:${promptKey}`;
}

function runStatusForDecision(run: EvalRun): "running" | "completed" | "failed" | "cancelled" {
  if (run.status === "completed") return "completed";
  if (run.status === "running") return "running";
  if (run.error === "已取消" || run.reasonCodes?.includes("cancelled")) return "cancelled";
  return "failed";
}

function replayModeOfRun(run: EvalRun): EvalMcpReplayMode {
  return run.mcpMock ? "baseline_mock" : "recorded";
}

function replayExactOf(replay: NonNullable<EvalRun["replay"]>): boolean {
  return replay.calls === replay.exact && replay.noArgs === 0 && replay.fallback === 0 && replay.misses === 0;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class AutomationCoordinator {
  private readonly store: AutomationStore;
  private readonly ledger: AutomationBudgetLedger;
  private readonly actions: AutomationCoordinatorActions;
  private readonly nowFn: () => number;
  private readonly maxStepsPerRun: number;
  private readonly onHook?: AutomationCoordinatorOptions["onHook"];
  private readonly locks = new Map<string, Promise<void>>();
  private readonly driving = new Map<string, Promise<AutomationAttempt>>();

  constructor(options: AutomationCoordinatorOptions) {
    this.store = options.store;
    this.ledger = options.ledger;
    this.actions = options.actions;
    this.nowFn = options.now ?? (() => Date.now());
    this.maxStepsPerRun = options.maxStepsPerRun ?? 40;
    this.onHook = options.onHook;
  }

  private now(): number {
    return this.nowFn();
  }

  private hook(point: AutomationCrashPoint, info: AutomationHookInfo): void {
    this.onHook?.(point, info);
  }

  private async withLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.locks.set(key, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  // -------------------------------------------------------------------------
  // Read helpers / ledger usage
  // -------------------------------------------------------------------------

  getAttempt(id: string): AutomationAttempt | null {
    return this.store.getAttempt(id);
  }

  listAttemptsForCycle(cycleId: string): AutomationAttempt[] {
    return this.store.listAttemptsForCycle(cycleId);
  }

  private requireAttempt(id: string): AutomationAttempt {
    const attempt = this.store.getAttempt(id);
    if (!attempt) throw new RuntimeError("NOT_FOUND", `自动推进 attempt 不存在：${id}`);
    return attempt;
  }

  /** Ledger-derived attempt usage (authoritative over persisted drafts). */
  private ledgerUsageForAttempt(scenarioId: string, attemptId: string): AutomationUsage {
    const usage = this.ledger.getAttemptUsage(scenarioId, attemptId);
    return countersToUsage(usage.totals, !usage.unknownUsage);
  }

  private stepUsage(scenarioId: string, attemptId: string, step: AutomationStep): AutomationUsage {
    const entries = this.ledger.getAttemptUsage(scenarioId, attemptId).entries.filter((entry) => entry.step === step);
    if (entries.length === 0) return countersToUsage(emptyBudgetCounters(), true);
    let totals = emptyBudgetCounters();
    let unknown = false;
    for (const entry of entries) {
      if (entry.state === "reserved" || entryHasUnknownUsage(entry)) unknown = true;
      else totals = addBudgetCounters(totals, effectiveEntryCounters(entry));
    }
    if (unknown) return countersToUsage(totals, false);
    return countersToUsage(totals, true);
  }

  private withLedgerUsage(attempt: AutomationAttempt): AutomationAttempt {
    return {
      ...attempt,
      usage: this.ledgerUsageForAttempt(attempt.scenarioId, attempt.id),
    };
  }

  private saveAttempt(current: AutomationAttempt | null, next: AutomationAttempt): AutomationAttempt {
    const parsed = AutomationAttemptSchema.parse({
      ...next,
      revision: current ? current.revision + 1 : Math.max(1, next.revision),
      updatedAt: this.now(),
    });
    return this.store.saveAttempt(parsed, current ? { expectedRevision: current.revision } : { expectedRevision: 0 });
  }

  private appendEvent(
    attempt: AutomationAttempt,
    kind: AutomationControlEventKind,
    actor: AutomationActor,
    options: {
      reasonCode?: AutomationReasonCode;
      reason?: string;
      refs?: Array<{ kind: string; id: string }>;
      revision?: number;
    } = {},
  ): void {
    const revision = options.revision ?? attempt.revision + 1;
    const id = `evt_${sha256(`${attempt.id}:${revision}:${kind}:${options.reasonCode ?? ""}:${options.refs?.map((r) => `${r.kind}:${r.id}`).join(",") ?? ""}`).slice(0, 12)}`;
    this.store.appendEvent(AutomationControlEventSchema.parse({
      schemaVersion: 1,
      id,
      attemptId: attempt.id,
      cycleId: attempt.cycleId,
      scenarioId: attempt.scenarioId,
      kind,
      actor,
      ts: this.now(),
      ...(options.reasonCode ? { reasonCode: options.reasonCode } : {}),
      ...(options.reason ? { reason: options.reason.slice(0, 1000) } : {}),
      ...(options.refs && options.refs.length > 0 ? { refs: options.refs.slice(0, 20) } : {}),
    }));
  }

  private eventKindForState(state: AutomationAttempt["state"]): AutomationControlEventKind {
    if (state === "awaiting_approval") return "automation.awaiting_approval";
    if (state === "paused") return "automation.paused";
    if (state === "cancelled") return "automation.cancelled";
    return "automation.stopped";
  }

  private endLedgerAttempt(attempt: AutomationAttempt): void {
    try {
      this.ledger.endAttempt({ scenarioId: attempt.scenarioId, attemptId: attempt.id });
    } catch {
      // Active registration cleanup must not hide the attempt outcome.
    }
  }

  private markReservedLedgerUnknown(attempt: AutomationAttempt, reasonCode: string): void {
    const entries = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id).entries;
    for (const entry of entries) {
      if (entry.state !== "reserved") continue;
      this.ledger.markUnknown({
        scenarioId: attempt.scenarioId,
        operationKey: entry.operationKey,
        reasonCode,
      });
    }
  }

  /** Cancel open zero-usage receipts when frozen evidence no longer matches current content. */
  private cancelOpenReceiptsForStaleEvidence(attempt: AutomationAttempt): void {
    for (const receipt of this.store.listReceipts(attempt.id)) {
      if (receipt.state !== "reserved" && receipt.state !== "running") continue;
      this.store.saveReceipt(StepReceiptSchema.parse({
        ...receipt,
        state: "cancelled",
        reservedUsage: receipt.reservedUsage,
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, receipt.step),
        startedAt: receipt.startedAt ?? this.now(),
        settledAt: this.now(),
      }));
    }
  }

  // -------------------------------------------------------------------------
  // Decision snapshot construction (facts read from store/actions)
  // -------------------------------------------------------------------------

  private buildStartSnapshot(cycle: EvalCycle, replayMode: EvalMcpReplayMode): AutomationRunSnapshot {
    const suite = cycle.suiteId ? this.actions.getSuite(cycle.suiteId) : null;
    const env = this.actions.environment(cycle.scenarioId, suite?.id ?? cycle.suiteId ?? null);
    return AutomationRunSnapshotSchema.parse({
      source: {
        sessionId: cycle.source.sessionId,
        ...(cycle.source.sessionTitle ? { sessionTitle: cycle.source.sessionTitle } : {}),
        ...(cycle.source.turnRange ? { turnRange: cycle.source.turnRange } : {}),
        ...(cycle.source.timeRange ? { timeRange: cycle.source.timeRange } : {}),
      },
      goalSummary: (cycle.goal?.trim() || cycle.title).slice(0, 4000),
      scenarioId: cycle.scenarioId,
      suiteId: suite?.id ?? cycle.suiteId ?? null,
      taskRevision: suite?.updatedAt ?? null,
      gradingVersion: env.gradingVersion,
      model: env.model,
      environmentDigest: env.environmentDigest,
      replayMode,
      fixtureRefs: suite ? fixtureRefsForSuite(suite) : [],
      ...(env.workspace ? { workspace: env.workspace } : {}),
    });
  }

  private currentFacts(cycle: EvalCycle, frozen: AutomationRunSnapshot | undefined): CurrentFacts {
    const suite = cycle.suiteId ? this.actions.getSuite(cycle.suiteId) : null;
    const env = this.actions.environment(cycle.scenarioId, suite?.id ?? cycle.suiteId ?? null);
    const modes = new Set<EvalMcpReplayMode>();
    for (const task of suite?.tasks ?? []) {
      if (task.mcpReplaySelection?.mode) modes.add(task.mcpReplaySelection.mode);
    }
    const currentReplayMode = modes.size === 1 ? [...modes][0] : undefined;
    void frozen;
    return {
      env,
      suite,
      fixtureRefs: suite ? fixtureRefsForSuite(suite) : [],
      goalSummary: (cycle.goal?.trim() || cycle.title).slice(0, 4000),
      ...(currentReplayMode ? { currentReplayMode } : {}),
    };
  }

  private fallbackCycleForAttempt(attempt: AutomationAttempt): EvalCycle {
    const snapshot = attempt.snapshot;
    const source = snapshot?.source ?? { sessionId: attempt.requestId };
    const now = this.now();
    return {
      id: attempt.cycleId,
      title: snapshot?.goalSummary || "自动推进",
      ...(snapshot?.goalSummary ? { goal: snapshot.goalSummary } : {}),
      scenarioId: attempt.scenarioId,
      source: {
        sessionId: source.sessionId,
        ...(source.sessionTitle ? { sessionTitle: source.sessionTitle } : {}),
        ...(source.turnRange ? { turnRange: source.turnRange } : {}),
        ...(source.timeRange ? { timeRange: source.timeRange } : {}),
      },
      ...(attempt.diagnosisId ? { diagnosisId: attempt.diagnosisId } : {}),
      ...(attempt.suiteId ? { suiteId: attempt.suiteId } : {}),
      ...(attempt.baselineRunId ? { baselineRunId: attempt.baselineRunId } : {}),
      workingBaselineRunIds: {},
      evolutionIds: [],
      proposalIds: [],
      status: "archived",
      events: [],
      createdAt: attempt.createdAt,
      updatedAt: now,
    };
  }

  private cycleSnapshot(cycle: EvalCycle): NonNullable<AutomationDecisionSnapshot["cycle"]> {
    return {
      id: cycle.id,
      scenarioId: cycle.scenarioId,
      status: cycle.status,
      source: {
        sessionId: cycle.source.sessionId,
        ...(cycle.source.sessionTitle ? { sessionTitle: cycle.source.sessionTitle } : {}),
        ...(cycle.source.turnRange ? { turnRange: cycle.source.turnRange } : {}),
        ...(cycle.source.timeRange ? { timeRange: cycle.source.timeRange } : {}),
      },
      ...(cycle.goal ? { goal: cycle.goal } : {}),
      ...(cycle.diagnosisId ? { diagnosisId: cycle.diagnosisId } : {}),
      ...(cycle.suiteId ? { suiteId: cycle.suiteId } : {}),
      ...(cycle.baselineRunId ? { baselineRunId: cycle.baselineRunId } : {}),
      workingBaselineRunIds: { ...(cycle.workingBaselineRunIds ?? {}) },
      ...(cycle.workingBaselineStale ? { workingBaselineStale: { ...cycle.workingBaselineStale } } : {}),
      proposalIds: [...cycle.proposalIds],
      ...(cycle.promotedProposalId ? { promotedProposalId: cycle.promotedProposalId } : {}),
      updatedAt: cycle.updatedAt,
    };
  }

  private diagnosisFacts(attempt: AutomationAttempt | null, cycle: EvalCycle): AutomationDecisionSnapshot["diagnosis"] {
    const diagId = cycle.diagnosisId ?? attempt?.diagnosisId;
    if (!diagId) return null;
    const diag = this.actions.getDiagnosis(diagId);
    if (!diag) return null;
    const findings = diag.findings.map((finding) => ({ category: finding.category, rootCause: finding.rootCause }));
    const drafts = diag.taskDrafts ?? [];
    const hasTaskDrafts = drafts.length > 0;
    return {
      id: diag.id,
      scenarioId: diag.scenarioId,
      source: {
        sessionId: diag.source.sessionId,
        ...(diag.source.turnRange ? { turnRange: diag.source.turnRange } : {}),
        ...(diag.source.timeRange ? { timeRange: diag.source.timeRange } : {}),
      },
      bound: cycle.diagnosisId === diag.id || attempt?.diagnosisId === diag.id,
      goalMatches: diag.source.problemNote && cycle.goal
        ? diag.source.problemNote.trim() === cycle.goal.trim()
        : true,
      findings,
      hasTaskDrafts,
      taskDraftsComplete: hasTaskDrafts && drafts.every((task) => task.prompt.trim().length > 0 && task.checks.length > 0),
      taskDraftsObservable: hasTaskDrafts && drafts.every((task) => task.checks.some((check) => !isPlaceholderEvalCheck(check))),
    };
  }

  private suiteFacts(suite: EvalSuite | null): AutomationDecisionSnapshot["suite"] {
    if (!suite) return null;
    let precheckStatus: "eligible" | "needs_review" | "invalid" = "invalid";
    try {
      precheckStatus = this.actions.precheckSuite(suite.id).status;
    } catch {
      precheckStatus = "invalid";
    }
    if (!suite.evaluationPack && suite.retiredPackVersions?.length) precheckStatus = "needs_review";
    const tasks = suite.tasks.map((task) => {
      const expectationsConfirmed = !task.expectations || task.expectations.length === 0
        ? true
        : task.expectations.every((expectation) => expectation.confirmed);
      const hasReplaySelection = Boolean(task.mcpReplaySelection);
      const hasRecordedReplay = Boolean(task.mcpReplay && task.mcpReplay.length > 0);
      const requiresReplay = hasReplaySelection || hasRecordedReplay;
      const selection = task.mcpReplaySelection;
      return {
        id: task.id,
        ...(task.split ? { split: task.split } : {}),
        ...(task.rootCause ? { rootCause: task.rootCause } : {}),
        hasChecks: task.checks.length > 0,
        observableChecks: task.checks.some((check) => !isPlaceholderEvalCheck(check)),
        placeholderOnly: task.checks.length > 0 && task.checks.every((check) => isPlaceholderEvalCheck(check)),
        expectationsConfirmed,
        requiresReplay,
        ...(hasRecordedReplay ? { hasExactReplay: task.mcpReplay!.every((entry) => entry.tool.length > 0) } : {}),
        ...(requiresReplay ? { replayAuthorized: true } : {}),
        ...(selection ? { replaySelectionConfirmed: selection.confirmed } : {}),
        ...(selection?.mode ? { replayMode: selection.mode } : {}),
        sourceKey: taskSourceKey(task),
      };
    });
    const computedIndependent = computeHoldoutIndependent(suite.tasks);
    const holdoutIndependent = computedIndependent !== undefined ? computedIndependent : suite.holdoutIndependent;
    const packFacts = suite.evaluationPack
      ? evaluationPackApprovalValid(suite)
        ? {
            ref: suite.evaluationPack.ref,
            version: suite.evaluationPack.version,
            reviewedBy: suite.evaluationPack.reviewedBy,
          }
        : {
            ref: suite.evaluationPack.ref,
            version: "",
            reviewedBy: suite.evaluationPack.reviewedBy,
          }
      : null;
    return {
      id: suite.id,
      ...(suite.scenarioId ? { scenarioId: suite.scenarioId } : {}),
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
      updatedAt: suite.updatedAt,
      precheckStatus,
      expectationsConfirmed: tasks.every((task) => task.expectationsConfirmed),
      ...(packFacts ? { evaluationPack: packFacts } : {}),
      ...(holdoutIndependent !== undefined ? { holdoutIndependent } : {}),
      tasks,
    };
  }

  private baselineFacts(attempt: AutomationAttempt, cycle: EvalCycle, suite: EvalSuite | null): AutomationDecisionSnapshot["baseline"] {
    const mode = attempt.replayMode;
    const baselineRunId = cycle.workingBaselineRunIds?.[mode] ?? attempt.baselineRunId;
    if (!baselineRunId) return null;
    const run = this.actions.getRun(baselineRunId);
    if (!run) {
      // A referenced baseline disappeared: keep it as an unresolved running fact instead of
      // silently re-running a paid suite.
      return { runId: baselineRunId, status: "running" };
    }
    const targetTasks = (suite?.tasks ?? []).filter(
      (task) => task.split === "target" && task.rootCause !== "mcp",
    );
    const editableTargets = targetTasks
      .map((task) => run.results.find((result) => result.taskId === task.id))
      .filter((result): result is EvalTaskResult => Boolean(result))
      .map((result) => ({
        taskId: result.taskId,
        score: result.score,
        ...(result.outcome ? { outcome: result.outcome } : {}),
      }));
    const allFull = editableTargets.length > 0 && editableTargets.every((item) => item.score >= 1);
    return {
      runId: run.id,
      status: runStatusForDecision(run),
      suiteUpdatedAt: run.suiteUpdatedAt,
      ...(run.gradingVersion !== undefined ? { gradingVersion: run.gradingVersion } : {}),
      ...(run.environmentDigest !== undefined ? { environmentDigest: run.environmentDigest } : {}),
      replayMode: replayModeOfRun(run),
      editableTargets,
      ...(editableTargets.length > 0 ? { allEditableTargetsFull: allFull } : {}),
      ...(run.pendingReviewCount !== undefined ? { pendingReviewCount: run.pendingReviewCount } : {}),
      ...(run.runErrorCount !== undefined ? { runErrorCount: run.runErrorCount } : {}),
      ...(run.reasonCodes ? { reasonCodes: run.reasonCodes } : {}),
    };
  }

  private proposalFacts(attempt: AutomationAttempt, cycle: EvalCycle): AutomationDecisionSnapshot["proposal"] {
    if (!attempt.proposalId) return null;
    const proposal = this.actions.getProposal(attempt.proposalId);
    if (!proposal) return null;
    const mechanicalFailed = proposal.status === "checks_failed" ||
      blockingMechanicalFailures(proposal.mechanicalChecks ?? []).length > 0;
    const quickCheck = proposal.quickCheck
      ? {
          taskId: proposal.quickCheck.taskId,
          baselineScore: proposal.quickCheck.baselineScore,
          candidateScore: proposal.quickCheck.candidateScore,
          passed: proposal.quickCheck.passed,
          reasons: [...proposal.quickCheck.reasons],
          ...(proposal.quickCheck.reasonCodes ? { reasonCodes: [...proposal.quickCheck.reasonCodes] } : {}),
          timeout: [...proposal.quickCheck.reasons, ...(proposal.quickCheck.reasonCodes ?? [])].some(
            (reason) => reason === "model_timeout" || reason.includes("超时"),
          ),
          replayMismatch: [...proposal.quickCheck.reasons, ...(proposal.quickCheck.reasonCodes ?? [])].some(
            (reason) => reason === "replay_mismatch" || reason.includes("回放"),
          ),
          mcpMock: proposal.quickCheck.mcpMock,
        }
      : null;
    return {
      id: proposal.id,
      suiteId: proposal.suiteId,
      status: proposal.status,
      content: proposal.content,
      ...(proposal.quickCheck ? { quickCheckedContent: proposal.content } : {}),
      quickCheck,
      mechanicalFailed,
      mechanicalBlocked: mechanicalFailed,
      ...(proposal.baselineRunId ? { baselineRunId: proposal.baselineRunId } : {}),
      ...(proposal.evalRunId ? { evalRunId: proposal.evalRunId } : {}),
      ...(proposal.gatePassed !== undefined ? { gatePassed: proposal.gatePassed } : {}),
      ...(proposal.gateReasonCodes ? { gateReasonCodes: proposal.gateReasonCodes } : {}),
      ...(proposal.gateReasons ? { gateReasons: proposal.gateReasons } : {}),
      editedAfterQuick: false,
      alreadyPromoted: proposal.status === "promoted" || cycle.promotedProposalId === proposal.id,
    };
  }

  private fullRunFacts(attempt: AutomationAttempt, proposal: AutomationDecisionSnapshot["proposal"]): AutomationDecisionSnapshot["fullRun"] {
    if (!attempt.proposalId) return null;
    const stored = this.actions.getProposal(attempt.proposalId);
    const runId = stored?.evalRunId ?? attempt.fullRunId;
    if (!runId) return null;
    const run = this.actions.getRun(runId);
    if (!run) return null;
    return {
      id: run.id,
      proposalId: stored?.id ?? attempt.proposalId,
      suiteId: run.suiteId,
      status: runStatusForDecision(run),
      ...(run.gradingVersion !== undefined ? { gradingVersion: run.gradingVersion } : {}),
      suiteUpdatedAt: run.suiteUpdatedAt,
      ...(run.environmentDigest !== undefined ? { environmentDigest: run.environmentDigest } : {}),
      replayMode: replayModeOfRun(run),
      // Authoritative gate verdict belongs to the proposal; run.passed alone is suite pass rate.
      passed: proposal?.gatePassed ?? run.passed,
      ...(proposal?.gatePassed !== undefined ? { gatePassed: proposal.gatePassed } : {}),
      ...(proposal?.gateReasonCodes ? { gateReasonCodes: proposal.gateReasonCodes } : {}),
      ...(run.reasonCodes ? { reasonCodes: run.reasonCodes } : {}),
      ...(run.runErrorCount !== undefined ? { runErrorCount: run.runErrorCount } : {}),
      ...(run.pendingReviewCount !== undefined ? { pendingReviewCount: run.pendingReviewCount } : {}),
      ...(run.replay ? { replay: run.replay, replayExact: replayExactOf(run.replay) } : {}),
      results: run.results.map((result) => ({
        taskId: result.taskId,
        ...(result.outcome ? { outcome: result.outcome } : {}),
        score: result.score,
        ...(result.reasonCodes ? { reasonCodes: result.reasonCodes } : {}),
        ...(result.replay ? { replay: result.replay } : {}),
      })),
    };
  }

  private authorizationForAttempt(
    attempt: AutomationAttempt,
    input?: {
      authorized?: boolean;
      replayAuthorized?: boolean;
      nextRoundAuthorized?: boolean;
    },
  ): NonNullable<AutomationDecisionSnapshot["authorization"]> {
    const policy = this.ledger.getPolicy(attempt.scenarioId);
    return {
      authorized: input?.authorized ?? true,
      mode: attempt.mode,
      policyRevision: policy ? policy.revision : attempt.policyRevision + 1,
      replayMode: attempt.replayMode,
      replayAuthorized: input?.replayAuthorized ?? attempt.replayAuthorized ?? true,
      nextRoundAuthorized: input?.nextRoundAuthorized ?? attempt.nextRoundAuthorized ?? false,
    };
  }

  private buildDecisionSnapshot(input: {
    command: AutomationDecisionSnapshot["command"];
    attempt: AutomationAttempt | null;
    cycle: EvalCycle;
    authorization: NonNullable<AutomationDecisionSnapshot["authorization"]>;
    requestId: string;
    actor: AutomationActor;
    expectedRevision?: number;
    snapshotOverride?: AutomationRunSnapshot;
    budgetState?: AutomationDecisionSnapshot["budgetState"];
  }): AutomationDecisionSnapshot {
    const { attempt, cycle, authorization } = input;
    const frozen = input.snapshotOverride ?? attempt?.snapshot ?? this.buildStartSnapshot(cycle, authorization.replayMode);
    const facts = this.currentFacts(cycle, frozen);
    const suite = facts.suite;
    const diagnosis = this.diagnosisFacts(attempt, cycle);
    const suiteFacts = this.suiteFacts(suite);
    const proposal = attempt ? this.proposalFacts(attempt, cycle) : null;
    const baseline = attempt ? this.baselineFacts(attempt, cycle, suite) : null;
    const fullRun = attempt ? this.fullRunFacts(attempt, proposal) : null;
    const proposalRecord = attempt?.proposalId ? this.actions.getProposal(attempt.proposalId) : null;
    const approval = proposalRecord ? this.actions.approvalFacts(proposalRecord.id) : null;
    const jobId = attempt?.jobId;
    const jobRecord = jobId ? this.actions.getJob(jobId) : null;
    const jobInFlight = Boolean(jobId && jobRecord && this.actions.isJobInFlight(jobId));
    const attemptForDecision = attempt ? this.withLedgerUsage(attempt) : null;
    const current = facts.env.scenarioExists
      ? {
          taskRevision: facts.env.taskRevision ?? suite?.updatedAt ?? null,
          gradingVersion: facts.env.gradingVersion,
          model: facts.env.model,
          environmentDigest: facts.env.environmentDigest,
          ...(facts.currentReplayMode ? { replayMode: facts.currentReplayMode } : {}),
          fixtureRefs: facts.fixtureRefs,
        }
      : null;
    return {
      command: input.command,
      now: this.now(),
      requestId: input.requestId,
      actor: input.actor,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      authorization,
      cycle: this.cycleSnapshot(cycle),
      snapshot: frozen,
      attempt: attemptForDecision,
      current,
      diagnosis,
      suite: suiteFacts,
      baseline,
      proposal,
      fullRun,
      approval: approval
        ? {
            eligible: approval.eligible,
            ...(approval.issue !== undefined ? { issue: approval.issue } : {}),
            ...(approval.reasonCode !== undefined ? { reasonCode: approval.reasonCode } : {}),
          }
        : null,
      job: {
        inFlight: jobInFlight,
        ...(jobId ? { id: jobId } : {}),
        ...(jobRecord?.kind ? { kind: jobRecord.kind } : {}),
        ...(attempt ? { attemptId: attempt.id } : {}),
        ...(attempt?.jobOperationKey ? { operationKey: attempt.jobOperationKey } : {}),
      },
      budgetState: input.budgetState ?? { allowed: true },
      history: {
        priorAttemptIds: [...this.store.listAttemptsForCycle(cycle.id).map((item) => item.id)],
      },
    };
  }

  /** Compare frozen snapshot with current environment/goal/workspace/baseline before or after paid steps. */
  private driftIssue(attempt: AutomationAttempt, cycle: EvalCycle, suite: EvalSuite | null): string | null {
    const frozen = attempt.snapshot;
    if (!frozen) return null;
    const env = this.actions.environment(cycle.scenarioId, suite?.id ?? cycle.suiteId ?? null);
    if (!env.scenarioExists) return "场景已不存在或权限归属失效";
    if (frozen.workspace && env.workspace !== frozen.workspace) return "工作区已变化";
    if (frozen.model !== null && env.model !== null && frozen.model !== env.model) return "模型已变化";
    if (frozen.environmentDigest !== null && env.environmentDigest !== null && frozen.environmentDigest !== env.environmentDigest) {
      return "场景配置/权限/技能环境摘要已变化";
    }
    if (frozen.gradingVersion !== null && env.gradingVersion !== frozen.gradingVersion) return "评分版本已变化";
    if (frozen.taskRevision !== null && (env.taskRevision ?? null) !== frozen.taskRevision) return "任务集修订已变化";
    const goalSummary = (cycle.goal?.trim() || cycle.title).slice(0, 4000);
    if (goalSummary !== frozen.goalSummary) return "目标摘要已变化";
    if (suite) {
      const refs = fixtureRefsForSuite(suite);
      if (frozen.fixtureRefs.length !== refs.length || frozen.fixtureRefs.some((ref, index) => ref !== refs[index])) {
        return "夹具引用已变化";
      }
      const modes = new Set<EvalMcpReplayMode>();
      for (const task of suite.tasks) if (task.mcpReplaySelection?.mode) modes.add(task.mcpReplaySelection.mode);
      if (modes.size === 1 && [...modes][0] !== frozen.replayMode) return "回放模式已变化";
    }
    if (attempt.step === "quick" || attempt.step === "full" || attempt.step === "decide") {
      const working = cycle.workingBaselineRunIds?.[attempt.replayMode];
      if (attempt.baselineRunId && working !== attempt.baselineRunId) return "工作基线已更换或缺失";
      if (cycle.workingBaselineStale?.[attempt.replayMode] === true) return "工作基线已过期";
    }
    return null;
  }

  /** Planned executable upper bounds used for pre-step capacity checks (A02 ledger remains authoritative). */
  private plannedCountersForStep(
    attempt: AutomationAttempt,
    step: AutomationStep,
    cycle: EvalCycle,
    suite: EvalSuite | null,
  ): Partial<BudgetCounters> {
    const policy = this.ledger.getPolicy(attempt.scenarioId);
    const perTask = policy?.perAttempt.maxModelRequestsPerIsolatedTask ?? 4;
    const taskCount = Math.max(1, suite?.tasks.length ?? 0);
    switch (step) {
      case "analyze":
        return { diagnoses: 1, modelRequests: 1 };
      case "baseline":
      case "full":
        return { suiteRuns: 1, isolatedTasks: taskCount, modelRequests: taskCount * perTask };
      case "quick":
        return {
          reflections: 1,
          candidates: 1,
          quickRuns: 1,
          isolatedTasks: 2,
          modelRequests: 2,
        };
      case "prepare_suite":
      case "validate":
      case "decide":
        return {};
      default:
        void cycle;
        return {};
    }
  }

  private precheckBudgetForAction(
    attempt: AutomationAttempt,
    step: AutomationStep,
    cycle: EvalCycle,
    suite: EvalSuite | null,
  ): { ok: true } | { ok: false; usageUnknown: boolean; message: string } {
    const planned = this.plannedCountersForStep(attempt, step, cycle, suite);
    const result = this.ledger.checkCapacity({
      scenarioId: attempt.scenarioId,
      attemptId: attempt.id,
      counters: planned,
    });
    if (result.ok) return { ok: true };
    return {
      ok: false,
      usageUnknown: result.reason === "usage_unknown",
      message: result.message,
    };
  }

  // -------------------------------------------------------------------------
  // Receipt / attempt transition helpers
  // -------------------------------------------------------------------------

  private nextOrdinal(attemptId: string, step: AutomationStep): number {
    const existing = this.store.listReceipts(attemptId).filter((receipt) => receipt.step === step);
    return existing.reduce((max, receipt) => Math.max(max, receipt.ordinal), -1) + 1;
  }

  private findOpenReceipt(attemptId: string, jobId?: string): StepReceipt | null {
    return this.store.listReceipts(attemptId).find((receipt) =>
      (receipt.state === "reserved" || receipt.state === "running") &&
      (jobId === undefined || receipt.jobId === jobId)
    ) ?? null;
  }

  private hasTerminalReceipt(attemptId: string, step: AutomationStep): boolean {
    return this.store.listReceipts(attemptId).some((receipt) =>
      receipt.step === step && ["completed", "failed", "cancelled", "unknown"].includes(receipt.state)
    );
  }

  private reservedUsageForStep(
    attempt: AutomationAttempt,
    step: AutomationStep,
    decision: AutomationDecisionSnapshot["proposal"] | null = null,
  ): AutomationUsage {
    void decision;
    if (step === "prepare_suite" || step === "validate" || step === "decide") return zeroUsage();
    const suite = attempt.suiteId ? this.actions.getSuite(attempt.suiteId) : null;
    const taskCount = Math.max(1, suite?.tasks.length ?? 0);
    const policy = this.ledger.getPolicy(attempt.scenarioId);
    const perTask = policy?.perAttempt.maxModelRequestsPerIsolatedTask ?? 4;
    if (step === "analyze") return AutomationUsageSchema.parse({ diagnoses: 1, modelRequests: 1 });
    if (step === "baseline" || step === "full") {
      return AutomationUsageSchema.parse({
        suiteRuns: 1,
        isolatedTasks: taskCount,
        modelRequests: taskCount * perTask,
      });
    }
    return AutomationUsageSchema.parse({
      reflections: 1,
      candidates: 1,
      quickRuns: 1,
      quickBaselineRuns: 1,
      isolatedTasks: 2,
      modelRequests: 1 + 2 * perTask,
    });
  }

  private createReservedReceipt(input: {
    attempt: AutomationAttempt;
    step: AutomationStep;
    ordinal: number;
    operationKey: string;
    jobId?: string;
    attemptRevision?: number;
    reservedUsage: AutomationUsage;
  }): StepReceipt {
    const receipt = StepReceiptSchema.parse({
      schemaVersion: 1,
      attemptId: input.attempt.id,
      step: input.step,
      ordinal: input.ordinal,
      operationKey: input.operationKey,
      state: "reserved",
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.attemptRevision !== undefined ? { attemptRevision: input.attemptRevision } : {}),
      reservedUsage: input.reservedUsage,
    });
    return this.store.saveReceipt(receipt);
  }

  private markReceiptRunning(attemptId: string, step: AutomationStep, ordinal: number): StepReceipt {
    const receipt = this.store.getReceipt(attemptId, step, ordinal);
    if (!receipt) throw new RuntimeError("INVALID_STATE", `步骤收据不存在：${attemptId} ${step}#${ordinal}`);
    if (receipt.state !== "reserved") return receipt;
    return this.store.saveReceipt({ ...receipt, state: "running", startedAt: this.now() });
  }

  private settleReceipt(
    receipt: StepReceipt,
    state: "completed" | "failed" | "cancelled" | "unknown",
    input: {
      resultRef?: StepReceipt["resultRef"];
      actualUsage?: AutomationUsage;
      startedAt?: number;
    } = {},
  ): StepReceipt {
    const current = this.store.getReceipt(receipt.attemptId, receipt.step, receipt.ordinal) ?? receipt;
    if (["completed", "failed", "cancelled", "unknown"].includes(current.state)) return current;
    return this.store.saveReceipt(StepReceiptSchema.parse({
      ...current,
      state,
      ...(input.resultRef ? { resultRef: input.resultRef } : {}),
      ...(input.actualUsage !== undefined ? { actualUsage: input.actualUsage } : {}),
      startedAt: input.startedAt ?? current.startedAt ?? this.now(),
      settledAt: this.now(),
    }));
  }

  private receiptRefForStep(
    attempt: AutomationAttempt,
    step: AutomationStep,
    decision?: { diagnosisId?: string; proposalId?: string },
  ): StepReceipt["resultRef"] | undefined {
    if (step === "analyze") {
      const id = decision?.diagnosisId ?? attempt.diagnosisId;
      return id ? { kind: "eval_diagnosis", id } : undefined;
    }
    if (step === "prepare_suite" || step === "validate") {
      const suiteId = attempt.suiteId ?? this.actions.getCycle(attempt.cycleId)?.suiteId;
      return suiteId ? { kind: "eval_suite", id: suiteId } : undefined;
    }
    if (step === "quick" || step === "full" || step === "decide") {
      const proposalId = decision?.proposalId ?? attempt.proposalId;
      if (!proposalId) return undefined;
      const proposal = this.actions.getProposal(proposalId);
      if (step === "full" && proposal?.evalRunId) return { kind: "eval_run", id: proposal.evalRunId };
      return { kind: "eval_proposal", id: proposalId };
    }
    return undefined;
  }

  private applyResultRef(
    attempt: AutomationAttempt,
    step: AutomationStep,
    ref: { kind: string; id: string },
  ): Partial<AutomationAttempt> {
    if (step === "analyze" && ref.kind === "eval_diagnosis") return { diagnosisId: ref.id };
    if (step === "baseline" && ref.kind === "eval_run") return { baselineRunId: ref.id };
    if (step === "quick" && ref.kind === "eval_proposal") {
      const proposal = this.actions.getProposal(ref.id);
      return {
        proposalId: ref.id,
        ...(proposal?.suiteId ? { suiteId: proposal.suiteId } : {}),
      };
    }
    if (step === "full" && ref.kind === "eval_proposal") {
      const proposal = this.actions.getProposal(ref.id);
      return {
        proposalId: ref.id,
        ...(proposal?.evalRunId ? { fullRunId: proposal.evalRunId } : {}),
      };
    }
    return {};
  }

  private suiteFor(attempt: AutomationAttempt, cycle: EvalCycle): EvalSuite | null {
    const suiteId = attempt.suiteId ?? cycle.suiteId ?? null;
    return suiteId ? this.actions.getSuite(suiteId) : null;
  }

  private clearJobFields(attempt: Omit<AutomationAttempt, "jobId" | "jobOperationKey"> & Partial<Pick<AutomationAttempt, "jobId" | "jobOperationKey">>): AutomationAttempt {
    const { jobId: _jobId, jobOperationKey: _jobOperationKey, ...rest } = attempt;
    return rest as AutomationAttempt;
  }

  private transitionToStepLocked(
    attempt: AutomationAttempt,
    cycle: EvalCycle,
    decision: Extract<ReturnType<typeof decide>, { kind: "action" }>,
  ): AutomationAttempt {
    let current = attempt;
    if (!this.hasTerminalReceipt(attempt.id, attempt.step)) {
      const ordinal = this.nextOrdinal(attempt.id, attempt.step);
      const operationKey = automationOperationKey(attempt.id, attempt.step, ordinal);
      const ref = this.receiptRefForStep(attempt, attempt.step, decision);
      this.createReservedReceipt({
        attempt,
        step: attempt.step,
        ordinal,
        operationKey,
        reservedUsage: zeroUsage(),
      });
      const settled = this.store.saveReceipt(StepReceiptSchema.parse({
        schemaVersion: 1,
        attemptId: attempt.id,
        step: attempt.step,
        ordinal,
        operationKey,
        state: "completed",
        ...(ref ? { resultRef: ref } : {}),
        reservedUsage: zeroUsage(),
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, attempt.step),
        startedAt: this.now(),
        settledAt: this.now(),
      }));
      this.appendEvent(current, "automation.step_completed", { role: "system" }, {
        reason: `${attempt.step}#${ordinal} 完成（状态机复用/校验通过）`,
        ...(ref ? { refs: [ref] } : {}),
        revision: attempt.revision + 1,
      });
      void settled;
    }
    const linkage: Partial<AutomationAttempt> = {};
    if (decision.diagnosisId && !attempt.diagnosisId) linkage.diagnosisId = decision.diagnosisId;
    if (decision.baselineRunId && !attempt.baselineRunId) linkage.baselineRunId = decision.baselineRunId;
    if (decision.proposalId && !attempt.proposalId) linkage.proposalId = decision.proposalId;
    current = this.withLedgerUsage({ ...attempt, ...linkage, step: decision.action });
    const updated = this.saveAttempt(attempt, current);
    return updated;
  }

  private applyStopLocked(
    attempt: AutomationAttempt,
    decision: Extract<ReturnType<typeof decide>, { kind: "stop" }>,
  ): AutomationAttempt {
    let current = attempt;
    // Record a receipt for synchronous/decision-only steps when none exists yet.
    if (["analyze", "prepare_suite", "validate", "decide"].includes(attempt.step) && !this.hasTerminalReceipt(attempt.id, attempt.step)) {
      const ordinal = this.nextOrdinal(attempt.id, attempt.step);
      const operationKey = automationOperationKey(attempt.id, attempt.step, ordinal);
      const validOutcome = decision.state === "awaiting_approval" ||
        decision.reasonCode === "advice_only" ||
        decision.reasonCode === "not_reproduced" ||
        decision.reasonCode === "assist_complete";
      const state: StepReceipt["state"] = validOutcome
        ? "completed"
        : decision.state === "cancelled"
          ? "cancelled"
          : "failed";
      const ref = this.receiptRefForStep(attempt, attempt.step);
      const now = this.now();
      this.createReservedReceipt({
        attempt,
        step: attempt.step,
        ordinal,
        operationKey,
        reservedUsage: zeroUsage(),
      });
      this.store.saveReceipt(StepReceiptSchema.parse({
        schemaVersion: 1,
        attemptId: attempt.id,
        step: attempt.step,
        ordinal,
        operationKey,
        state,
        ...(ref ? { resultRef: ref } : {}),
        reservedUsage: zeroUsage(),
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, attempt.step),
        startedAt: now,
        settledAt: now,
      }));
      if (state === "completed") {
        this.appendEvent(current, "automation.step_completed", { role: "system" }, {
          reason: `${attempt.step}#${ordinal} 完成`,
          ...(ref ? { refs: [ref] } : {}),
          revision: attempt.revision + 1,
        });
      }
    }
    const terminal = isTerminalAutomationState(decision.state);
    const next: AutomationAttempt = this.withLedgerUsage({
      ...(terminal ? this.clearJobFields(attempt) : attempt),
      state: decision.state,
      step: decision.step,
      ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
      ...(decision.nextAction ? { nextAction: decision.nextAction.slice(0, 400) } : {}),
    });
    if (decision.state === "paused" || terminal) {
      const cleaned = { ...next };
      if (!decision.reasonCode) delete cleaned.reasonCode;
      if (!decision.nextAction) delete cleaned.nextAction;
      const updated = this.saveAttempt(attempt, cleaned);
      const eventKind = this.eventKindForState(updated.state);
      this.appendEvent(updated, eventKind, { role: "system" }, {
        ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
        reason: decision.reason,
        revision: updated.revision,
      });
      if (terminal) this.endLedgerAttempt(updated);
      return updated;
    }
    const updated = this.saveAttempt(attempt, next);
    return updated;
  }

  private failLoopLocked(attempt: AutomationAttempt): AutomationAttempt {
    return this.applyStopLocked(attempt, {
      kind: "stop",
      state: "failed",
      step: attempt.step,
      reasonCode: "unsupported_operation",
      reason: `自动推进超过最大步骤数（${this.maxStepsPerRun}），已停止以防空转`,
      nextAction: `自动推进超过最大步骤数（${this.maxStepsPerRun}），已停止；请检查状态机事实是否重复派发同一步骤`,
    });
  }

  private executePrepareSuiteLocked(attempt: AutomationAttempt, cycle: EvalCycle): { kind: "continue"; attempt: AutomationAttempt } | { kind: "done"; attempt: AutomationAttempt } {
    const ordinal = this.nextOrdinal(attempt.id, "prepare_suite");
    const operationKey = automationOperationKey(attempt.id, "prepare_suite", ordinal);
    const receipt = this.createReservedReceipt({
      attempt,
      step: "prepare_suite",
      ordinal,
      operationKey,
      reservedUsage: zeroUsage(),
    });
    this.appendEvent(attempt, "automation.step_scheduled", { role: "system" }, {
      reason: `prepare_suite#${ordinal} 创建任务集`,
      revision: attempt.revision + 1,
    });
    this.hook("after_intent", { attemptId: attempt.id, step: "prepare_suite", ordinal, operationKey });
    try {
      const suite = this.actions.createSuite(cycle.id);
      const ref = { kind: "eval_suite", id: suite.id };
      const settled = this.settleReceipt(receipt, "completed", {
        resultRef: ref,
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, "prepare_suite"),
      });
      void settled;
      this.hook("after_receipt_settled", { attemptId: attempt.id, step: "prepare_suite", ordinal, operationKey });
      const snapshot = attempt.snapshot
        ? AutomationRunSnapshotSchema.parse({
            ...attempt.snapshot,
            suiteId: suite.id,
            taskRevision: suite.updatedAt,
            fixtureRefs: fixtureRefsForSuite(suite),
          })
        : undefined;
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...attempt,
        suiteId: suite.id,
        suiteUpdatedAt: suite.updatedAt,
        step: "prepare_suite",
        ...(snapshot ? { snapshot } : {}),
      }));
      this.appendEvent(updated, "automation.step_completed", { role: "system" }, {
        reason: `prepare_suite#${ordinal} 已创建任务集`,
        refs: [ref],
        revision: updated.revision,
      });
      return { kind: "continue", attempt: updated };
    } catch (err) {
      const message = errorMessage(err);
      this.settleReceipt(receipt, "failed", {
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, "prepare_suite"),
      });
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...attempt,
        state: "failed",
        reasonCode: "tool_error",
        nextAction: `任务集准备失败：${message}`.slice(0, 400),
      }));
      this.appendEvent(updated, "automation.stopped", { role: "system" }, {
        reasonCode: "tool_error",
        reason: `prepare_suite 失败：${message}`,
        revision: updated.revision,
      });
      this.endLedgerAttempt(updated);
      return { kind: "done", attempt: updated };
    }
  }

  private async enqueueForStep(
    attempt: AutomationAttempt,
    cycle: EvalCycle,
    step: Exclude<AutomationStep, "prepare_suite" | "validate" | "decide">,
    request: AutomationEnqueueRequest,
  ): Promise<EvalJob> {
    if (step === "analyze") return await this.actions.enqueueAnalyze(cycle.id, request);
    if (step === "baseline") {
      const suiteId = attempt.suiteId ?? cycle.suiteId;
      if (!suiteId) throw new RuntimeError("INVALID_STATE", "基线步骤缺少绑定任务集");
      return await this.actions.enqueueBaseline(cycle.id, suiteId, {
        ...request,
        mcpMock: attempt.replayMode === "baseline_mock",
      });
    }
    if (step === "quick") return await this.actions.enqueueQuick(cycle.id, request);
    if (!attempt.proposalId) throw new RuntimeError("INVALID_STATE", "完整评测步骤缺少候选草稿");
    return await this.actions.enqueueFull(cycle.id, attempt.proposalId, request);
  }

  private async registerJobLocked(
    attempt: AutomationAttempt,
    cycle: EvalCycle,
    step: Exclude<AutomationStep, "prepare_suite" | "validate" | "decide">,
    input: { ordinal: number; operationKey: string; jobId: string; attemptRevision: number },
  ): Promise<{ kind: "scheduled"; jobId: string } | { kind: "done"; attempt: AutomationAttempt }> {
    const request: AutomationEnqueueRequest = {
      jobId: input.jobId,
      operationKey: input.operationKey,
      automation: {
        ledger: this.ledger,
        attemptId: attempt.id,
        scenarioId: attempt.scenarioId,
        step,
        ordinal: input.ordinal,
        operationKey: input.operationKey,
        attemptRevision: input.attemptRevision,
        quick: step === "quick",
      },
    };
    let job: EvalJob;
    try {
      job = await this.enqueueForStep(attempt, cycle, step, request);
      if (job.id !== input.jobId) {
        throw new RuntimeError("INVALID_STATE", `注册作业 ID 不一致：期望 ${input.jobId}，实际 ${job.id}`);
      }
    } catch (err) {
      const message = errorMessage(err);
      const receipt = this.store.getReceipt(attempt.id, step, input.ordinal);
      if (receipt && (receipt.state === "reserved" || receipt.state === "running")) {
        this.settleReceipt(receipt, "failed", {
          actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, step),
        });
      }
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...this.clearJobFields(attempt),
        state: "failed",
        step,
        reasonCode: "tool_error",
        nextAction: `作业注册失败：${message}`.slice(0, 400),
      }));
      this.appendEvent(updated, "automation.stopped", { role: "system" }, {
        reasonCode: "tool_error",
        reason: `作业注册失败：${message}`,
        revision: updated.revision,
      });
      this.endLedgerAttempt(updated);
      return { kind: "done", attempt: updated };
    }
    // Crash hooks run after the job record is durably saved; their exception simulates an abrupt
    // process death and must not be converted into a handled registration failure.
    this.hook("after_job_saved", {
      attemptId: attempt.id,
      step,
      ordinal: input.ordinal,
      operationKey: input.operationKey,
      jobId: job.id,
    });
    this.markReceiptRunning(attempt.id, step, input.ordinal);
    return { kind: "scheduled", jobId: job.id };
  }

  private async scheduleJobLocked(
    attempt: AutomationAttempt,
    cycle: EvalCycle,
    step: Exclude<AutomationStep, "prepare_suite" | "validate" | "decide">,
    decision: Extract<ReturnType<typeof decide>, { kind: "action" }>,
  ): Promise<{ kind: "scheduled"; jobId: string } | { kind: "done"; attempt: AutomationAttempt }> {
    const ordinal = this.nextOrdinal(attempt.id, step);
    const operationKey = automationOperationKey(attempt.id, step, ordinal);
    const jobId = automationJobIdForOperation(operationKey);
    const attemptRevision = attempt.revision + 1;
    this.createReservedReceipt({
      attempt,
      step,
      ordinal,
      operationKey,
      jobId,
      attemptRevision,
      reservedUsage: this.reservedUsageForStep(attempt, step),
    });
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...attempt,
      step,
      jobId,
      jobOperationKey: operationKey,
      ...(decision.diagnosisId && !attempt.diagnosisId ? { diagnosisId: decision.diagnosisId } : {}),
      ...(decision.baselineRunId && !attempt.baselineRunId ? { baselineRunId: decision.baselineRunId } : {}),
      ...(decision.proposalId && !attempt.proposalId ? { proposalId: decision.proposalId } : {}),
    }));
    this.appendEvent(updated, "automation.step_scheduled", { role: "system" }, {
      reason: `${step}#${ordinal}：${decision.reason}`,
      revision: updated.revision,
    });
    this.hook("after_intent", { attemptId: attempt.id, step, ordinal, operationKey, jobId });
    return await this.registerJobLocked(updated, cycle, step, {
      ordinal,
      operationKey,
      jobId,
      attemptRevision: updated.revision,
    });
  }

  private async scheduleExistingIntentLocked(
    attempt: AutomationAttempt,
    cycle: EvalCycle,
    receipt: StepReceipt,
  ): Promise<{ kind: "scheduled"; jobId: string } | { kind: "done"; attempt: AutomationAttempt }> {
    const step = receipt.step;
    if (!["analyze", "baseline", "quick", "full"].includes(step) || !receipt.jobId) {
      const cancelled = this.cancelOpenSyncReceiptLocked(attempt, receipt);
      return { kind: "done", attempt: cancelled };
    }
    const jobId = receipt.jobId;
    if (receipt.state === "running") {
      this.store.saveReceipt({ ...receipt, state: "reserved" });
    }
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...attempt,
      step,
      jobId,
      jobOperationKey: receipt.operationKey,
    }));
    this.hook("after_intent", {
      attemptId: attempt.id,
      step,
      ordinal: receipt.ordinal,
      operationKey: receipt.operationKey,
      jobId,
    });
    return await this.registerJobLocked(
      updated,
      cycle,
      step as Exclude<AutomationStep, "prepare_suite" | "validate" | "decide">,
      {
        ordinal: receipt.ordinal,
        operationKey: receipt.operationKey,
        jobId,
        attemptRevision: receipt.attemptRevision ?? updated.revision,
      },
    );
  }

  private cancelOpenSyncReceiptLocked(attempt: AutomationAttempt, receipt: StepReceipt): AutomationAttempt {
    const settled = this.store.saveReceipt(StepReceiptSchema.parse({
      ...receipt,
      state: "cancelled",
      reservedUsage: receipt.reservedUsage,
      startedAt: receipt.startedAt ?? this.now(),
      settledAt: this.now(),
    }));
    void settled;
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...this.clearJobFields(attempt),
      state: "paused",
      reasonCode: "restart_required",
      nextAction: "服务重启后中断的同步步骤已取消；确认恢复后重新校验并继续",
    }));
    this.appendEvent(updated, "automation.paused", { role: "system" }, {
      reasonCode: "restart_required",
      reason: `服务重启：取消未完成的同步步骤 ${receipt.step}#${receipt.ordinal}`,
      revision: updated.revision,
    });
    return updated;
  }

  private classifyJobFailure(attempt: AutomationAttempt, error: string): {
    state: AutomationAttempt["state"];
    reasonCode: AutomationReasonCode;
    nextAction: string;
  } {
    const usageUnknown = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id).unknownUsage;
    if (/用量未知|usage_unknown/.test(error) || usageUnknown) {
      return {
        state: "paused",
        reasonCode: "budget_exhausted",
        nextAction: "模型用量未知，已停止新调用；请核对未知用量后再恢复",
      };
    }
    if (/预算不足|预算已用尽|预算已耗尽|未配置自动化预算|未配置.*预算/.test(error)) {
      return { state: "stopped", reasonCode: "budget_exhausted", nextAction: "人工确认预算/额度后再授权新尝试" };
    }
    if (/已取消|cancelled/.test(error)) {
      return { state: "cancelled", reasonCode: "cancelled", nextAction: "本次自动推进已取消；人工手动流程可继续" };
    }
    if (/机械检查/.test(error)) {
      return { state: "stopped", reasonCode: "mechanical_failed", nextAction: "查看机械检查项并人工修订候选或任务后再决定" };
    }
    if (/超时|timeout/i.test(error)) {
      return { state: "failed", reasonCode: "model_timeout", nextAction: "检查模型/超时设置后再决定；超时不计为业务 0 分" };
    }
    if (/基线已过期|任务集已变更|环境摘要|评分规则已更新|环境已变更|目标摘要/.test(error)) {
      return { state: "paused", reasonCode: "stale_evidence", nextAction: "内容/环境已变化，请重新校验并从新基线开始" };
    }
    if (/回放/.test(error)) {
      return { state: "paused", reasonCode: "replay_mismatch", nextAction: "补齐精确回放夹具并确认授权后重新验证" };
    }
    if (/预检|评分条件/.test(error)) {
      return { state: "paused", reasonCode: "criteria_invalid", nextAction: "请人工修题并确认有效校验后重新开始" };
    }
    return { state: "failed", reasonCode: "tool_error", nextAction: `查看运行错误后由人工决定是否重新授权：${error}`.slice(0, 400) };
  }

  private jobMatchesRegistration(
    attempt: AutomationAttempt,
    pendingReceipt: StepReceipt | null,
    job: EvalJob,
  ): boolean {
    const expectedJobId = pendingReceipt?.jobId ?? attempt.jobId;
    if (expectedJobId && job.id !== expectedJobId) return false;
    const expectedOperationKey = pendingReceipt?.operationKey ?? attempt.jobOperationKey;
    if (expectedOperationKey && job.operationKey && job.operationKey !== expectedOperationKey) return false;
    const expectedRevision = pendingReceipt?.attemptRevision;
    if (expectedRevision !== undefined && job.attemptRevision !== undefined && job.attemptRevision !== expectedRevision) {
      return false;
    }
    return true;
  }

  private consumeJobOutcomeLocked(
    attempt: AutomationAttempt,
    job: EvalJob | null,
    pendingReceipt: StepReceipt | null,
  ): AutomationAttempt {
    const step = pendingReceipt?.step ?? attempt.step;
    const ordinal = pendingReceipt?.ordinal ?? this.nextOrdinal(attempt.id, step);
    const operationKey = pendingReceipt?.operationKey ?? automationOperationKey(attempt.id, step, ordinal);
    const jobId = job?.id ?? attempt.jobId;

    if (job && !this.jobMatchesRegistration(attempt, pendingReceipt, job)) {
      // Stale/mismatched callback: never consume its result or settle its receipt.
      this.markReservedLedgerUnknown(attempt, "usage_unknown");
      if (pendingReceipt && (pendingReceipt.state === "reserved" || pendingReceipt.state === "running")) {
        const { actualUsage: _actual, ...rest } = pendingReceipt;
        this.store.saveReceipt(StepReceiptSchema.parse({
          ...rest,
          state: "unknown",
          startedAt: pendingReceipt.startedAt ?? job.startedAt ?? this.now(),
          settledAt: this.now(),
        }));
      }
      const usage = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id);
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...this.clearJobFields(attempt),
        state: "paused",
        reasonCode: usage.unknownUsage ? "budget_exhausted" : "tool_error",
        nextAction: "作业回调与登记的 jobId/operationKey/revision 不一致，未消费结果；请人工核对",
      }));
      this.appendEvent(updated, "automation.paused", { role: "system" }, {
        reasonCode: updated.reasonCode ?? "tool_error",
        reason: `拒绝不匹配的作业回调：${job.id}`,
        revision: updated.revision,
      });
      return updated;
    }

    if (job?.status === "completed" && job.resultRef) {
      this.hook("after_job_result", { attemptId: attempt.id, step, ordinal, operationKey, ...(jobId ? { jobId } : {}) });
      let ref = job.resultRef;
      if (pendingReceipt && (pendingReceipt.state === "reserved" || pendingReceipt.state === "running")) {
        const settled = this.settleReceipt(pendingReceipt, "completed", {
          resultRef: job.resultRef,
          actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, step),
          startedAt: pendingReceipt.startedAt ?? job.startedAt ?? this.now(),
        });
        ref = settled.resultRef ?? ref;
        this.hook("after_receipt_settled", { attemptId: attempt.id, step, ordinal, operationKey, ...(jobId ? { jobId } : {}) });
      } else if (pendingReceipt?.state === "completed" && pendingReceipt.resultRef) {
        ref = pendingReceipt.resultRef;
      }
      const linkage = this.applyResultRef(attempt, step, ref);
      const wasPaused = attempt.state === "paused";
      const base: Omit<AutomationAttempt, "jobId" | "jobOperationKey"> & Partial<Pick<AutomationAttempt, "jobId" | "jobOperationKey">> = {
        ...this.clearJobFields(attempt),
        ...linkage,
      };
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...base,
        ...(wasPaused ? { state: "paused" as const } : {}),
      }));
      this.appendEvent(updated, "automation.step_completed", { role: "system" }, {
        reason: `${step}#${ordinal} 作业完成`,
        refs: [ref],
        revision: updated.revision,
      });
      return updated;
    }

    if (job?.status === "failed") {
      const error = job.error ?? "作业失败";
      const interrupted = error.includes("上次进程中断");
      if (!interrupted) this.hook("after_job_result", { attemptId: attempt.id, step, ordinal, operationKey, ...(jobId ? { jobId } : {}) });
      const usage = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id);
      if (interrupted) {
        this.markReservedLedgerUnknown(attempt, "usage_unknown");
        if (pendingReceipt && (pendingReceipt.state === "reserved" || pendingReceipt.state === "running")) {
          const { actualUsage: _actual, ...rest } = pendingReceipt;
          this.store.saveReceipt(StepReceiptSchema.parse({
            ...rest,
            state: "unknown",
            startedAt: pendingReceipt.startedAt ?? job.startedAt ?? this.now(),
            settledAt: this.now(),
          }));
        }
        const updated = this.saveAttempt(attempt, this.withLedgerUsage({
          ...this.clearJobFields(attempt),
          state: "paused",
          reasonCode: usage.unknownUsage || this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id).unknownUsage ? "budget_exhausted" : "tool_error",
          nextAction: "上次调用结果不可靠，已转人工处理；不会自动重发",
        }));
        this.appendEvent(updated, "automation.paused", { role: "system" }, {
          reasonCode: updated.reasonCode ?? "tool_error",
          reason: "作业在上次进程中中断，结果不可靠",
          revision: updated.revision,
        });
        return updated;
      }
      if (pendingReceipt && (pendingReceipt.state === "reserved" || pendingReceipt.state === "running")) {
        const settled = this.settleReceipt(pendingReceipt, "failed", {
          actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, step),
          startedAt: pendingReceipt.startedAt ?? job.startedAt ?? this.now(),
        });
        this.hook("after_receipt_settled", {
          attemptId: attempt.id,
          step,
          ordinal,
          operationKey,
          ...(jobId ? { jobId } : {}),
        });
        void settled;
      }
      const classified = this.classifyJobFailure(attempt, error);
      const terminal = isTerminalAutomationState(classified.state);
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...(terminal ? this.clearJobFields(attempt) : this.clearJobFields(attempt)),
        state: classified.state,
        step,
        reasonCode: classified.reasonCode,
        nextAction: classified.nextAction,
      }));
      this.appendEvent(updated, this.eventKindForState(updated.state), { role: "system" }, {
        reasonCode: classified.reasonCode,
        reason: `作业失败：${error}`,
        revision: updated.revision,
      });
      if (terminal) this.endLedgerAttempt(updated);
      return updated;
    }

    if (job?.status === "cancelled") {
      this.markReservedLedgerUnknown(attempt, "cancelled_usage_unknown");
      if (pendingReceipt && (pendingReceipt.state === "reserved" || pendingReceipt.state === "running")) {
        this.settleReceipt(pendingReceipt, "cancelled", {
          actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, step),
          startedAt: pendingReceipt.startedAt ?? job.startedAt ?? this.now(),
        });
      }
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...this.clearJobFields(attempt),
        state: "cancelled",
        step,
        reasonCode: "cancelled",
        nextAction: "作业已取消；人工手动流程可继续",
      }));
      this.appendEvent(updated, "automation.cancelled", { role: "system" }, {
        reasonCode: "cancelled",
        reason: "作业已取消",
        revision: updated.revision,
      });
      this.endLedgerAttempt(updated);
      return updated;
    }

    if (!job) {
      // Job record vanished (or never saved). Never guess success; preserve reservation as unknown.
      if (pendingReceipt?.state === "reserved" && !pendingReceipt.jobId && !attempt.jobId) {
        const updated = this.saveAttempt(attempt, this.withLedgerUsage({
          ...attempt,
          state: "paused",
          reasonCode: "restart_required",
          nextAction: "未注册的步骤意图；确认恢复后继续",
        }));
        return updated;
      }
      this.markReservedLedgerUnknown(attempt, "usage_unknown");
      if (pendingReceipt && (pendingReceipt.state === "reserved" || pendingReceipt.state === "running")) {
        const { actualUsage: _actual, ...rest } = pendingReceipt;
        this.store.saveReceipt(StepReceiptSchema.parse({
          ...rest,
          state: "unknown",
          startedAt: pendingReceipt.startedAt ?? this.now(),
          settledAt: this.now(),
        }));
      }
      const usageUnknown = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id).unknownUsage;
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...this.clearJobFields(attempt),
        state: "paused",
        reasonCode: usageUnknown ? "budget_exhausted" : "tool_error",
        nextAction: usageUnknown
          ? "模型用量未知，已停止新调用；请核对未知用量后再恢复"
          : "作业记录缺失，结果不可靠，已转人工处理；不会自动重发",
      }));
      this.appendEvent(updated, "automation.paused", { role: "system" }, {
        reasonCode: updated.reasonCode ?? "tool_error",
        reason: "作业记录缺失，无法确认调用结果",
        revision: updated.revision,
      });
      return updated;
    }

    // Terminal job states with unexpected shape: fail closed.
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...this.clearJobFields(attempt),
      state: "paused",
      reasonCode: "tool_error",
      nextAction: `作业状态无法识别：${job.status}`,
    }));
    this.appendEvent(updated, "automation.paused", { role: "system" }, {
      reasonCode: "tool_error",
      reason: `作业状态异常：${job.status}`,
      revision: updated.revision,
    });
    return updated;
  }

  // -------------------------------------------------------------------------
  // Drive loop (outside EvalJob queue)
  // -------------------------------------------------------------------------

  private driveAttempt(attemptId: string): Promise<AutomationAttempt> {
    const existing = this.driving.get(attemptId);
    if (existing) return existing;
    let promise!: Promise<AutomationAttempt>;
    promise = this.runDrive(attemptId).finally(() => {
      if (this.driving.get(attemptId) === promise) this.driving.delete(attemptId);
    });
    this.driving.set(attemptId, promise);
    return promise;
  }

  private async runDrive(attemptId: string): Promise<AutomationAttempt> {
    let iterations = 0;
    while (true) {
      iterations += 1;
      if (iterations > this.maxStepsPerRun) {
        return await this.withLock(attemptId, () => {
          const attempt = this.requireAttempt(attemptId);
          if (isTerminalAutomationState(attempt.state)) return attempt;
          return this.failLoopLocked(attempt);
        });
      }
      type StepOutcome =
        | { kind: "done"; attempt: AutomationAttempt }
        | { kind: "continue" }
        | { kind: "await_job"; jobId: string }
        | { kind: "scheduled"; jobId: string };
      const outcome = await this.withLock(attemptId, async (): Promise<StepOutcome> => {
        const attempt = this.requireAttempt(attemptId);
        if (isTerminalAutomationState(attempt.state) || attempt.state === "stopping") {
          return { kind: "done", attempt };
        }
        const cycle = this.actions.getCycle(attempt.cycleId) ?? this.fallbackCycleForAttempt(attempt);

        if (attempt.jobId) {
          const jobId = attempt.jobId;
          if (this.actions.isJobInFlight(jobId)) {
            return { kind: "await_job", jobId };
          }
          const job = this.actions.getJob(jobId);
          const pending = this.findOpenReceipt(attempt.id, jobId);
          const updated = this.consumeJobOutcomeLocked(attempt, job, pending);
          if (isTerminalAutomationState(updated.state) || updated.state === "paused" || updated.state === "stopping") {
            return { kind: "done", attempt: updated };
          }
          return { kind: "continue" };
        }

        const pendingReceipt = this.findOpenReceipt(attempt.id);
        if (pendingReceipt) {
          if (pendingReceipt.jobId) {
            const job = this.actions.getJob(pendingReceipt.jobId);
            if (job && this.actions.isJobInFlight(job.id)) {
              const linked = this.saveAttempt(attempt, this.withLedgerUsage({
                ...attempt,
                jobId: job.id,
                jobOperationKey: pendingReceipt.operationKey,
              }));
              void linked;
              return { kind: "await_job", jobId: job.id };
            }
            if (
              job &&
              !(job.status === "failed" && job.startedAt === undefined) &&
              !(job.status === "queued" && !this.actions.isJobInFlight(job.id))
            ) {
              const linked = this.saveAttempt(attempt, this.withLedgerUsage({
                ...attempt,
                jobId: job.id,
                jobOperationKey: pendingReceipt.operationKey,
              }));
              const updated = this.consumeJobOutcomeLocked(linked, job, pendingReceipt);
              if (isTerminalAutomationState(updated.state) || updated.state === "paused" || updated.state === "stopping") {
                return { kind: "done", attempt: updated };
              }
              return { kind: "continue" };
            }
            const pendingSuite = this.suiteFor(attempt, cycle);
            const pendingDrift = this.driftIssue(attempt, cycle, pendingSuite);
            if (pendingDrift) {
              this.cancelOpenReceiptsForStaleEvidence(attempt);
              const stopped = this.applyStopLocked(attempt, {
                kind: "stop",
                state: "paused",
                step: attempt.step,
                reasonCode: "stale_evidence",
                reason: `执行前校验失败：${pendingDrift}`,
                nextAction: "内容/环境已变化，请重新校验并从新基线开始；旧结果仅作历史追溯",
              });
              return { kind: "done", attempt: stopped };
            }
            return await this.scheduleExistingIntentLocked(attempt, cycle, pendingReceipt);
          }
          const cancelled = this.cancelOpenSyncReceiptLocked(attempt, pendingReceipt);
          return { kind: "done", attempt: cancelled };
        }

        if (attempt.state === "paused") return { kind: "done", attempt };
        const suite = this.suiteFor(attempt, cycle);
        const drift = this.driftIssue(attempt, cycle, suite);
        if (drift) {
          const stopped = this.applyStopLocked(attempt, {
            kind: "stop",
            state: "paused",
            step: attempt.step,
            reasonCode: "stale_evidence",
            reason: `执行前校验失败：${drift}`,
            nextAction: "内容/环境已变化，请重新校验并从新基线开始；旧结果仅作历史追溯",
          });
          return { kind: "done", attempt: stopped };
        }

        const decision = decide(this.buildDecisionSnapshot({
          command: "continue",
          attempt,
          cycle,
          authorization: this.authorizationForAttempt(attempt),
          requestId: `auto:${attempt.id}:${attempt.revision}:${attempt.step}`,
          actor: { role: "system" },
        }));
        if (decision.kind === "stop") {
          const stopped = this.applyStopLocked(attempt, decision);
          return { kind: "done", attempt: stopped };
        }
        if (decision.action !== attempt.step) {
          this.transitionToStepLocked(attempt, cycle, decision);
          return { kind: "continue" };
        }
        if (attempt.step === "prepare_suite") {
          const executed = this.executePrepareSuiteLocked(attempt, cycle);
          if (executed.kind === "done") return { kind: "done", attempt: executed.attempt };
          return { kind: "continue" };
        }
        if (attempt.step === "analyze" || attempt.step === "baseline" || attempt.step === "quick" || attempt.step === "full") {
          const capacity = this.precheckBudgetForAction(attempt, attempt.step, cycle, suite);
          if (!capacity.ok) {
            const stopped = this.applyStopLocked(attempt, {
              kind: "stop",
              state: capacity.usageUnknown ? "paused" : "stopped",
              step: attempt.step,
              reasonCode: "budget_exhausted",
              reason: `预算校验未通过：${capacity.message}`,
              nextAction: capacity.usageUnknown
                ? "模型用量未知，已停止新调用；请核对未知用量后再恢复"
                : "人工确认预算/额度后再授权新尝试",
            });
            return { kind: "done", attempt: stopped };
          }
          const scheduled = await this.scheduleJobLocked(attempt, cycle, attempt.step, decision);
          if (scheduled.kind === "done") return { kind: "done", attempt: scheduled.attempt };
          return { kind: "scheduled", jobId: scheduled.jobId };
        }
        const failed = this.applyStopLocked(attempt, {
          kind: "stop",
          state: "failed",
          step: attempt.step,
          reasonCode: "unsupported_operation",
          reason: `步骤 ${attempt.step} 未返回可执行动作`,
          nextAction: "检查状态机与快照事实",
        });
        return { kind: "done", attempt: failed };
      });

      if (outcome.kind === "done") return outcome.attempt;
      if (outcome.kind === "await_job" || outcome.kind === "scheduled") {
        try {
          await this.actions.waitForJobExit(outcome.jobId);
        } catch {
          // The next loop observes a missing job and fails closed instead of guessing success.
        }
        continue;
      }
      // continue
    }
  }

  // -------------------------------------------------------------------------
  // Startup recovery (order: jobs cleaned by EvalJobManager constructor, cycles
  // cleaned by EvalCenter constructor, then receipts/budget/evidence here).
  // Never sends new paid calls; confirmed completed results are consumed and the
  // attempt is paused for explicit resume.
  // -------------------------------------------------------------------------

  recoverOnStartup(): AutomationRecoverySummary {
    const recovered: AutomationRecoveryItem[] = [];
    for (const attempt of this.store.listAttempts()) {
      const needsRecovery = attempt.state === "queued" ||
        attempt.state === "running" ||
        attempt.state === "stopping" ||
        (attempt.state === "paused" && Boolean(attempt.jobId));
      if (!needsRecovery) continue;
      this.recoverAttempt(attempt, recovered);
    }
    return { recovered };
  }

  private settleRecoveryReceiptUnknown(receipt: StepReceipt, job?: EvalJob | null): void {
    const { actualUsage: _actual, ...rest } = receipt;
    if (receipt.state === "unknown") return;
    this.store.saveReceipt(StepReceiptSchema.parse({
      ...rest,
      state: "unknown",
      startedAt: receipt.startedAt ?? job?.startedAt ?? this.now(),
      settledAt: this.now(),
    }));
  }

  private finalizeRecoveryStopping(attempt: AutomationAttempt, pending: StepReceipt | null, job: EvalJob | null, recovered: AutomationRecoveryItem[]): void {
    this.markReservedLedgerUnknown(attempt, "cancelled_interrupted");
    if (pending && (pending.state === "reserved" || pending.state === "running")) {
      this.store.saveReceipt(StepReceiptSchema.parse({
        ...pending,
        state: "cancelled",
        reservedUsage: pending.reservedUsage,
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, pending.step),
        startedAt: pending.startedAt ?? job?.startedAt ?? this.now(),
        settledAt: this.now(),
      }));
    }
    const takeover = attempt.reasonCode === "taken_over";
    const state: AutomationAttempt["state"] = takeover ? "stopped" : "cancelled";
    const reasonCode: AutomationReasonCode = takeover ? "taken_over" : "cancelled_by_user";
    const nextAction = takeover
      ? "人工接管：取消自动续步，转手动流程"
      : "本次自动推进终止；人工手动流程可继续";
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...this.clearJobFields(attempt),
      state,
      reasonCode,
      nextAction,
    }));
    this.appendEvent(updated, takeover ? "automation.taken_over" : "automation.cancelled", { role: "system" }, {
      reasonCode,
      reason: takeover ? "服务重启后完成接管收尾" : "服务重启后完成取消收尾",
      revision: updated.revision,
    });
    this.endLedgerAttempt(updated);
    recovered.push({
      attemptId: updated.id,
      cycleId: updated.cycleId,
      scenarioId: updated.scenarioId,
      action: "finalized_stopping",
      state: updated.state,
      reasonCode,
      ...(attempt.jobId ? { jobId: attempt.jobId } : {}),
    });
  }

  private recoverAttempt(initial: AutomationAttempt, recovered: AutomationRecoveryItem[]): void {
    const attempt = initial;
    try {
      this.store.listReceipts(attempt.id);
    } catch {
      // Corrupt receipts must not be overwritten; pause without guessing.
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...this.clearJobFields(attempt),
        state: "paused",
        reasonCode: "restart_required",
        nextAction: "服务重启后发现损坏的收据记录；请人工核对后再恢复",
      }));
      recovered.push({
        attemptId: updated.id,
        cycleId: updated.cycleId,
        scenarioId: updated.scenarioId,
        action: "paused_for_confirmation",
        state: updated.state,
        reasonCode: "restart_required",
      });
      return;
    }
    const receipts = this.store.listReceipts(attempt.id);
    const pending = receipts.find((receipt) => receipt.state === "reserved" || receipt.state === "running") ?? null;
    const jobId = attempt.jobId ?? pending?.jobId;
    const job = jobId ? this.actions.getJob(jobId) : null;
    const ledgerEntries = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id).entries;
    const reservedEntries = ledgerEntries.filter((entry) => entry.state === "reserved");

    if (attempt.state === "stopping") {
      this.finalizeRecoveryStopping(attempt, pending, job, recovered);
      return;
    }

    // 1) Confirmed completed job result: consume it, then pause for explicit confirmation.
    if (job && job.status === "completed" && job.resultRef && this.jobMatchesRegistration(attempt, pending, job)) {
      this.markReservedLedgerUnknown(attempt, "usage_unknown");
      let receipt = pending;
      if (receipt && (receipt.state === "reserved" || receipt.state === "running")) {
        receipt = this.store.saveReceipt(StepReceiptSchema.parse({
          ...receipt,
          state: "completed",
          resultRef: job.resultRef,
          reservedUsage: receipt.reservedUsage,
          actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, receipt.step),
          startedAt: receipt.startedAt ?? job.startedAt ?? this.now(),
          settledAt: this.now(),
        }));
      }
      const ref = receipt?.resultRef ?? job.resultRef;
      const step = receipt?.step ?? attempt.step;
      const linkage = this.applyResultRef(attempt, step, ref);
      const usage = this.ledgerUsageForAttempt(attempt.scenarioId, attempt.id);
      const updated = this.saveAttempt(attempt, {
        ...this.clearJobFields(attempt),
        ...linkage,
        ...(attempt.suiteId ? {} : {}),
        usage,
        state: "paused",
        reasonCode: "restart_required",
        nextAction: "服务重启后已核对完成结果；确认恢复后继续，不会自动重复调用",
      });
      this.appendEvent(updated, "automation.paused", { role: "system" }, {
        reasonCode: "restart_required",
        reason: "服务重启：消费已确认完成的结果并暂停等待人工确认恢复",
        refs: [ref],
        revision: updated.revision,
      });
      recovered.push({
        attemptId: updated.id,
        cycleId: updated.cycleId,
        scenarioId: updated.scenarioId,
        action: "consumed_completed",
        state: updated.state,
        reasonCode: "restart_required",
        ...(job.id ? { jobId: job.id } : {}),
      });
      return;
    }

    // 2) Intent written / job saved but never started: keep the receipt + jobId for retry on resume.
    const jobSteps = ["analyze", "baseline", "quick", "full"];
    const safeRetryable = Boolean(
      pending &&
      pending.jobId &&
      (pending.state === "reserved" || pending.state === "running") &&
      jobSteps.includes(pending.step) &&
      reservedEntries.length === 0 &&
      (!job ||
        (job.status === "failed" &&
          job.startedAt === undefined &&
          this.jobMatchesRegistration(attempt, pending, job))),
    );
    if (safeRetryable && pending) {
      if (pending.state === "running") this.store.saveReceipt({ ...pending, state: "reserved" });
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...this.clearJobFields(attempt),
        state: "paused",
        reasonCode: "restart_required",
        nextAction: "服务重启后保留未执行的步骤意图；确认恢复后继续（沿用原 operationKey/jobId）",
      }));
      this.appendEvent(updated, "automation.paused", { role: "system" }, {
        reasonCode: "restart_required",
        reason: `服务重启：保留未执行的步骤意图 ${pending.step}#${pending.ordinal}，确认恢复后继续`,
        revision: updated.revision,
      });
      recovered.push({
        attemptId: updated.id,
        cycleId: updated.cycleId,
        scenarioId: updated.scenarioId,
        action: "retryable_intent_paused",
        state: updated.state,
        reasonCode: "restart_required",
        ...(pending.jobId ? { jobId: pending.jobId } : {}),
      });
      return;
    }

    // 3) Open synchronous receipt without a job: cancel it so resume re-validates deterministically.
    if (pending && !pending.jobId) {
      if (reservedEntries.length > 0) {
        this.markReservedLedgerUnknown(attempt, "usage_unknown");
      }
      this.store.saveReceipt(StepReceiptSchema.parse({
        ...pending,
        state: "cancelled",
        reservedUsage: pending.reservedUsage,
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, pending.step),
        startedAt: pending.startedAt ?? this.now(),
        settledAt: this.now(),
      }));
      const usage = this.ledgerUsageForAttempt(attempt.scenarioId, attempt.id);
      const updated = this.saveAttempt(attempt, {
        ...this.clearJobFields(attempt),
        usage,
        state: "paused",
        reasonCode: usage.usageUnknown ? "budget_exhausted" : "restart_required",
        nextAction: usage.usageUnknown
          ? "模型用量未知，已停止新调用；请核对未知用量后再恢复"
          : "服务重启后中断的同步步骤已取消；确认恢复后重新校验并继续",
      });
      this.appendEvent(updated, "automation.paused", { role: "system" }, {
        reasonCode: updated.reasonCode ?? "restart_required",
        reason: `服务重启：取消未完成的同步步骤 ${pending.step}#${pending.ordinal}`,
        revision: updated.revision,
      });
      recovered.push({
        attemptId: updated.id,
        cycleId: updated.cycleId,
        scenarioId: updated.scenarioId,
        action: "receipt_cancelled",
        state: updated.state,
        reasonCode: updated.reasonCode,
      });
      return;
    }

    // 4) Interrupted after a call may have started (or unknown job/missing record): fail to manual.
    if (pending || job || attempt.jobId || reservedEntries.length > 0) {
      this.markReservedLedgerUnknown(attempt, "usage_unknown");
      if (pending && (pending.state === "reserved" || pending.state === "running")) {
        this.settleRecoveryReceiptUnknown(pending, job);
      }
      const usage = this.ledgerUsageForAttempt(attempt.scenarioId, attempt.id);
      const updated = this.saveAttempt(attempt, {
        ...this.clearJobFields(attempt),
        usage,
        state: "paused",
        reasonCode: usage.usageUnknown ? "budget_exhausted" : "tool_error",
        nextAction: usage.usageUnknown
          ? "模型用量未知，已停止新调用；请核对未知用量后再恢复"
          : "上次调用结果不可靠，已转人工处理；不会自动重发",
      });
      this.appendEvent(updated, "automation.paused", { role: "system" }, {
        reasonCode: updated.reasonCode ?? "tool_error",
        reason: "服务重启：调用结果不可靠，转人工处理",
        revision: updated.revision,
      });
      recovered.push({
        attemptId: updated.id,
        cycleId: updated.cycleId,
        scenarioId: updated.scenarioId,
        action: "unknown_result_paused",
        state: updated.state,
        reasonCode: updated.reasonCode,
        ...(job?.id ? { jobId: job.id } : {}),
      });
      return;
    }

    // 5) Active attempt with no pending work at all: pause for explicit confirmation.
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...this.clearJobFields(attempt),
      state: "paused",
      reasonCode: "restart_required",
      nextAction: "服务重启后暂停；确认恢复后继续",
    }));
    this.appendEvent(updated, "automation.paused", { role: "system" }, {
      reasonCode: "restart_required",
      reason: "服务重启：暂停等待人工确认恢复",
      revision: updated.revision,
    });
    recovered.push({
      attemptId: updated.id,
      cycleId: updated.cycleId,
      scenarioId: updated.scenarioId,
      action: "paused_for_confirmation",
      state: updated.state,
      reasonCode: "restart_required",
    });
  }

  // -------------------------------------------------------------------------
  // Start / control commands (called by A04 routes later; zero calls on reject)
  // -------------------------------------------------------------------------

  private resolveAttemptBudget(
    requested: Partial<BudgetAttemptBudget> | undefined,
    policy: { perAttempt: BudgetAttemptBudget },
  ): AutomationBudget {
    const limits = policy.perAttempt as Record<string, number | undefined>;
    const overrides = (requested ?? {}) as Record<string, number | undefined>;
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) continue;
      const limit = limits[key];
      if (limit !== undefined && value > limit) {
        throw new RuntimeError("INVALID_COMMAND", `请求预算超过场景自动化策略上限：${key}=${value} > ${limit}`);
      }
    }
    return { ...policy.perAttempt, ...(requested ?? {}) } as AutomationBudget;
  }

  private async prepareStart(
    input: AutomationStartInput,
  ): Promise<{ attempt: AutomationAttempt; shouldDrive: boolean }> {
    const attemptId = `att_${sha256(`${input.cycleId}:${input.requestId}`).slice(0, 12)}`;
    const scope = { cycleId: input.cycleId, resourceKey: attemptId };
    const payloadDigest = automationPayloadDigest({
      cycleId: input.cycleId,
      mode: input.mode,
      replayMode: input.replayMode,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      authorized: input.authorized ?? true,
      replayAuthorized: input.replayAuthorized ?? true,
      nextRoundAuthorized: input.nextRoundAuthorized ?? false,
      requireHardTokenCap: input.requireHardTokenCap === true,
      ...(input.budget ? { budget: input.budget } : {}),
    });
    const existingRequest = this.store.getRequest(input.requestId);
    if (existingRequest) {
      const check = this.store.checkRequestIdempotency({ requestId: input.requestId, scope, payloadDigest });
      if (check.kind === "replay") {
        const existing = (check.record.attemptId ? this.store.getAttempt(check.record.attemptId) : null) ??
          this.store.findAttemptByRequestId(input.requestId);
        if (existing) return { attempt: existing, shouldDrive: false };
        throw new RuntimeError("INVALID_STATE", `幂等请求记录存在但 attempt 缺失：${input.requestId}`);
      }
    }
    const byRequest = this.store.findAttemptByRequestId(input.requestId);
    if (byRequest) return { attempt: byRequest, shouldDrive: false };

    const cycle = this.actions.getCycle(input.cycleId);
    if (!cycle) throw new RuntimeError("NOT_FOUND", `改进循环不存在：${input.cycleId}`);
    if (!this.actions.getScenario(cycle.scenarioId)) {
      throw new RuntimeError("NOT_FOUND", `场景不存在：${cycle.scenarioId}`);
    }
    const policy = this.ledger.getPolicy(cycle.scenarioId);
    if (!policy) {
      throw new RuntimeError("INVALID_STATE", "场景未配置自动化预算策略（付费 token/日限额必须显式设置，禁止无人值守消费）");
    }
    const attemptBudget = this.resolveAttemptBudget(input.budget, policy);
    const actor = input.actor ?? { role: "user" };
    const snapshot = this.buildStartSnapshot(cycle, input.replayMode);
    const authorization = {
      authorized: input.authorized ?? true,
      mode: input.mode,
      policyRevision: policy.revision,
      replayMode: input.replayMode,
      replayAuthorized: input.replayAuthorized ?? true,
      nextRoundAuthorized: input.nextRoundAuthorized ?? false,
    };
    const preview = this.ledger.previewStart({
      scenarioId: cycle.scenarioId,
      requireHardTokenCap: input.requireHardTokenCap === true,
      reuseBaseline: Boolean(cycle.workingBaselineRunIds?.[input.replayMode]),
    });
    const budgetState = preview.allowed
      ? { allowed: true }
      : {
          allowed: false,
          reasonCode: "budget_exhausted" as AutomationReasonCode,
          reason: preview.message ?? "预算校验未通过",
        };
    const openAttempt = this.store.listOpenAttemptsForCycle(cycle.id)[0] ?? null;
    const history = this.store.listAttemptsForCycle(cycle.id);
    const latestAttempt = history.length > 0 ? history[history.length - 1]! : null;
    const decisionAttempt = openAttempt ??
      (cycle.status === "promoted" && input.nextRoundAuthorized === true ? null : latestAttempt);
    const decision = decide(this.buildDecisionSnapshot({
      command: "start",
      attempt: decisionAttempt,
      cycle,
      authorization,
      requestId: input.requestId,
      actor,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      snapshotOverride: snapshot,
      budgetState,
    }));
    if (decision.kind === "stop") {
      if (decision.reasonCode === "idempotent_replay" && decisionAttempt) {
        return { attempt: decisionAttempt, shouldDrive: false };
      }
      const code = decision.reasonCode === "job_in_flight" || decision.reasonCode === "revision_conflict"
        ? "BUSY"
        : "INVALID_STATE";
      throw new RuntimeError(code, `${decision.reasonCode}: ${decision.reason}`);
    }
    const begun = this.ledger.beginAttempt({
      scenarioId: cycle.scenarioId,
      attemptId,
      requireHardTokenCap: input.requireHardTokenCap === true,
    });
    if (!begun.ok) {
      throw new RuntimeError(begun.reason === "concurrency_limit" ? "BUSY" : "INVALID_STATE", begun.message);
    }
    const now = this.now();
    let saved: AutomationAttempt;
    try {
      saved = this.saveAttempt(null, AutomationAttemptSchema.parse({
        schemaVersion: 1,
        id: attemptId,
        cycleId: cycle.id,
        scenarioId: cycle.scenarioId,
        requestId: input.requestId,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        initiatedBy: actor,
        mode: input.mode,
        policyRevision: policy.revision,
        state: "running",
        step: "analyze",
        budget: attemptBudget,
        usage: this.ledgerUsageForAttempt(cycle.scenarioId, attemptId),
        replayMode: input.replayMode,
        replayAuthorized: input.replayAuthorized ?? true,
        nextRoundAuthorized: input.nextRoundAuthorized ?? false,
        snapshot,
      }));
    } catch (err) {
      this.ledger.endAttempt({ scenarioId: cycle.scenarioId, attemptId });
      throw err;
    }
    this.appendEvent(saved, "automation.started", actor, {
      reason: `开始自动推进（${input.mode}/${input.replayMode}）`,
      revision: saved.revision,
    });
    this.store.saveRequest(AutomationRequestRecordSchema.parse({
      schemaVersion: 1,
      requestId: input.requestId,
      scope,
      payloadDigest,
      status: "accepted",
      attemptId,
      responseRef: { kind: "automation_attempt", id: attemptId },
      createdAt: now,
      updatedAt: now,
    }));
    return { attempt: saved, shouldDrive: true };
  }

  async start(input: AutomationStartInput): Promise<AutomationAttempt> {
    const prepared = await this.prepareStart(input);
    if (!prepared.shouldDrive) return prepared.attempt;
    return await this.driveAttempt(prepared.attempt.id);
  }

  /** Accept start durably and drive in the background (HTTP 202 contract; never awaits model jobs). */
  async startAsync(input: AutomationStartInput): Promise<AutomationAttempt> {
    const prepared = await this.prepareStart(input);
    if (prepared.shouldDrive) {
      void this.driveAttempt(prepared.attempt.id).catch(() => undefined);
    }
    return prepared.attempt;
  }

  private assertExpectedRevision(attempt: AutomationAttempt, expectedRevision?: number): void {
    if (expectedRevision !== undefined && expectedRevision !== attempt.revision) {
      throw new RuntimeError(
        "INVALID_STATE",
        `修订冲突：expectedRevision=${expectedRevision}，当前 attempt revision=${attempt.revision}`,
      );
    }
  }

  async pause(input: AutomationControlInput): Promise<AutomationAttempt> {
    const initial = this.requireAttempt(input.attemptId);
    this.assertExpectedRevision(initial, input.expectedRevision);
    const actor = input.actor ?? { role: "user" };
    return await this.withLock(input.attemptId, () => {
      const attempt = this.requireAttempt(input.attemptId);
      this.assertExpectedRevision(attempt, input.expectedRevision);
      if (isTerminalAutomationState(attempt.state) || attempt.state === "paused" || attempt.state === "stopping") return attempt;
      const cycle = this.actions.getCycle(attempt.cycleId) ?? this.fallbackCycleForAttempt(attempt);
      const decision = decide(this.buildDecisionSnapshot({
        command: "pause",
        attempt,
        cycle,
        authorization: this.authorizationForAttempt(attempt),
        requestId: input.requestId,
        actor,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      }));
      if (decision.kind !== "stop") return attempt;
      if (decision.reasonCode === "revision_conflict") {
        throw new RuntimeError("INVALID_STATE", decision.reason);
      }
      if (decision.idempotent || decision.state !== "paused") return attempt;
      const updated = this.saveAttempt(attempt, this.withLedgerUsage({
        ...attempt,
        state: "paused",
        reasonCode: decision.reasonCode,
        nextAction: (decision.nextAction ?? "等待人工恢复或取消").slice(0, 400),
      }));
      this.appendEvent(updated, "automation.paused", actor, {
        reasonCode: decision.reasonCode,
        reason: decision.reason,
        revision: updated.revision,
      });
      return updated;
    });
  }

  private async prepareResume(
    input: AutomationControlInput,
  ): Promise<{ kind: "done"; attempt: AutomationAttempt } | { kind: "drive"; attempt: AutomationAttempt }> {
    const initial = this.requireAttempt(input.attemptId);
    this.assertExpectedRevision(initial, input.expectedRevision);
    const actor = input.actor ?? { role: "user" };
    return await this.withLock(input.attemptId, () => {
      const attempt = this.requireAttempt(input.attemptId);
      this.assertExpectedRevision(attempt, input.expectedRevision);
      if (attempt.state !== "paused") {
        throw new RuntimeError("INVALID_STATE", `仅可恢复处于暂停状态的自动推进（当前 ${attempt.state}）`);
      }
      const receipts = this.store.listReceipts(attempt.id);
      const usage = this.ledger.getAttemptUsage(attempt.scenarioId, attempt.id);
      if (receipts.some((receipt) => receipt.state === "unknown") || usage.unknownUsage) {
        const stopped = this.applyStopLocked(attempt, {
          kind: "stop",
          state: "paused",
          step: attempt.step,
          reasonCode: usage.unknownUsage ? "budget_exhausted" : "tool_error",
          reason: usage.unknownUsage
            ? "存在用量未知的预留，已暂停后续调用，需人工对账"
            : "存在未核销的未知步骤，需人工接管或取消后再恢复",
          nextAction: usage.unknownUsage
            ? "核对未知用量后再决定是否继续；不得把未知记为 0"
            : "人工核对未知步骤结果后再决定是否恢复",
        });
        return { kind: "done", attempt: stopped };
      }
      const cycle = this.actions.getCycle(attempt.cycleId) ?? this.fallbackCycleForAttempt(attempt);
      const decision = decide(this.buildDecisionSnapshot({
        command: "resume",
        attempt,
        cycle,
        authorization: this.authorizationForAttempt(attempt, {
          ...(input.authorized !== undefined ? { authorized: input.authorized } : {}),
          ...(input.replayAuthorized !== undefined ? { replayAuthorized: input.replayAuthorized } : {}),
          ...(input.nextRoundAuthorized !== undefined ? { nextRoundAuthorized: input.nextRoundAuthorized } : {}),
        }),
        requestId: input.requestId,
        actor,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      }));
      if (decision.kind === "stop") {
        if (decision.reasonCode === "revision_conflict") throw new RuntimeError("INVALID_STATE", decision.reason);
        if (decision.reasonCode === "job_in_flight") throw new RuntimeError("BUSY", decision.reason);
        const stopped = this.applyStopLocked(attempt, decision);
        return { kind: "done", attempt: stopped };
      }
      const suite = this.suiteFor(attempt, cycle);
      const drift = this.driftIssue(attempt, cycle, suite);
      if (drift) {
        this.cancelOpenReceiptsForStaleEvidence(attempt);
        const stopped = this.applyStopLocked(attempt, {
          kind: "stop",
          state: "paused",
          step: attempt.step,
          reasonCode: "stale_evidence",
          reason: `恢复前校验失败：${drift}`,
          nextAction: "内容/环境已变化，请重新校验并从新基线开始；旧结果仅作历史追溯",
        });
        return { kind: "done", attempt: stopped };
      }
      const capacity = this.precheckBudgetForAction(attempt, decision.action, cycle, suite);
      if (!capacity.ok) {
        const stopped = this.applyStopLocked(attempt, {
          kind: "stop",
          state: capacity.usageUnknown ? "paused" : "stopped",
          step: decision.action,
          reasonCode: "budget_exhausted",
          reason: `预算校验未通过：${capacity.message}`,
          nextAction: capacity.usageUnknown
            ? "模型用量未知，已停止新调用；请核对未知用量后再恢复"
            : "人工确认预算/额度后再授权新尝试",
        });
        return { kind: "done", attempt: stopped };
      }
      const cleared = { ...this.withLedgerUsage(attempt), state: "running" as const };
      delete (cleared as Partial<AutomationAttempt>).reasonCode;
      delete (cleared as Partial<AutomationAttempt>).nextAction;
      const updated = this.saveAttempt(attempt, cleared);
      this.appendEvent(updated, "automation.started", actor, {
        reason: "人工确认恢复自动推进",
        revision: updated.revision,
      });
      return { kind: "drive" as const, attempt: updated };
    });
  }

  async resume(input: AutomationControlInput): Promise<AutomationAttempt> {
    const outcome = await this.prepareResume(input);
    if (outcome.kind === "done") return outcome.attempt;
    return await this.driveAttempt(outcome.attempt.id);
  }

  /** Accept resume durably and continue in the background (HTTP 202 contract). */
  async resumeAsync(input: AutomationControlInput): Promise<AutomationAttempt> {
    const outcome = await this.prepareResume(input);
    if (outcome.kind === "drive") {
      void this.driveAttempt(outcome.attempt.id).catch(() => undefined);
    }
    return outcome.attempt;
  }

  private finalizeControlAttempt(
    attempt: AutomationAttempt,
    state: "cancelled" | "stopped",
    reasonCode: AutomationReasonCode,
    nextAction: string,
  ): AutomationAttempt {
    const takeover = state === "stopped";
    this.markReservedLedgerUnknown(attempt, takeover ? "taken_over_usage_unknown" : "cancelled_usage_unknown");
    const receipts = this.store.listReceipts(attempt.id);
    for (const receipt of receipts) {
      if (receipt.state !== "reserved" && receipt.state !== "running") continue;
      this.store.saveReceipt(StepReceiptSchema.parse({
        ...receipt,
        state: "cancelled",
        reservedUsage: receipt.reservedUsage,
        actualUsage: this.stepUsage(attempt.scenarioId, attempt.id, receipt.step),
        startedAt: receipt.startedAt ?? this.now(),
        settledAt: this.now(),
      }));
    }
    const updated = this.saveAttempt(attempt, this.withLedgerUsage({
      ...this.clearJobFields(attempt),
      state,
      reasonCode,
      nextAction: nextAction.slice(0, 400),
    }));
    this.appendEvent(updated, takeover ? "automation.taken_over" : "automation.cancelled", { role: "user" }, {
      reasonCode,
      reason: takeover ? "人工接管：取消自动续步，转手动流程" : "自动推进已取消",
      revision: updated.revision,
    });
    this.endLedgerAttempt(updated);
    return updated;
  }

  private async acceptStop(
    input: AutomationControlInput,
    mode: "cancel" | "takeover",
  ): Promise<
    | { kind: "done"; attempt: AutomationAttempt }
    | { kind: "stopping"; attempt: AutomationAttempt; jobId: string | null }
  > {
    const initial = this.requireAttempt(input.attemptId);
    this.assertExpectedRevision(initial, input.expectedRevision);
    const actor = input.actor ?? { role: "user" };
    return await this.withLock(input.attemptId, () => {
      const attempt = this.requireAttempt(input.attemptId);
      this.assertExpectedRevision(attempt, input.expectedRevision);
      if (isTerminalAutomationState(attempt.state) || attempt.state === "stopping") {
        return { kind: "done" as const, attempt };
      }
      const cycle = this.actions.getCycle(attempt.cycleId) ?? this.fallbackCycleForAttempt(attempt);
      const decision = decide(this.buildDecisionSnapshot({
        command: mode === "cancel" ? "cancel" : "takeover",
        attempt,
        cycle,
        authorization: this.authorizationForAttempt(attempt),
        requestId: input.requestId,
        actor,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      }));
      if (decision.kind !== "stop") return { kind: "done" as const, attempt };
      if (decision.reasonCode === "revision_conflict") {
        throw new RuntimeError("INVALID_STATE", decision.reason);
      }
      if (decision.state === "stopping") {
        const updated = this.saveAttempt(attempt, this.withLedgerUsage({
          ...attempt,
          state: "stopping",
          reasonCode: decision.reasonCode,
          nextAction: (decision.nextAction ?? "等待子作业退出后再解锁").slice(0, 400),
        }));
        return { kind: "stopping" as const, attempt: updated, jobId: attempt.jobId ?? updated.jobId ?? null };
      }
      const finalState: "cancelled" | "stopped" = mode === "cancel" ? "cancelled" : "stopped";
      const reasonCode: AutomationReasonCode = mode === "cancel"
        ? (decision.reasonCode ?? "cancelled_by_user")
        : "taken_over";
      return {
        kind: "done" as const,
        attempt: this.finalizeControlAttempt(
          attempt,
          finalState,
          reasonCode,
          mode === "cancel" ? "本次自动推进终止；人工手动流程可继续" : "人工接管：取消自动续步，转手动流程",
        ),
      };
    });
  }

  private async finishStop(
    attemptId: string,
    jobId: string | null,
    mode: "cancel" | "takeover",
  ): Promise<AutomationAttempt> {
    // stopping persisted: cancel child job and wait until its runner truly exits.
    if (jobId) {
      const job = this.actions.getJob(jobId);
      if (job) {
        try {
          this.actions.cancelJob(jobId);
        } catch {
          // job may already be terminal; still wait for exit below
        }
        try {
          await this.actions.waitForJobExit(jobId);
        } catch {
          // missing job record is reconciled in finalization
        }
      }
      // Extra guard: if the job is somehow still in-flight with no running promise wait loop is bounded.
      for (let i = 0; i < 100 && this.actions.isJobInFlight(jobId); i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    }
    return await this.withLock(attemptId, () => {
      const attempt = this.requireAttempt(attemptId);
      if (isTerminalAutomationState(attempt.state)) return attempt;
      const finalState: "cancelled" | "stopped" = mode === "cancel" ? "cancelled" : "stopped";
      const reasonCode: AutomationReasonCode = mode === "cancel" ? "cancelled_by_user" : "taken_over";
      return this.finalizeControlAttempt(
        attempt,
        finalState,
        reasonCode,
        mode === "cancel" ? "本次自动推进终止；人工手动流程可继续" : "人工接管：取消自动续步，转手动流程",
      );
    });
  }

  private async stopByControl(input: AutomationControlInput, mode: "cancel" | "takeover"): Promise<AutomationAttempt> {
    const first = await this.acceptStop(input, mode);
    if (first.kind === "done") return first.attempt;
    return await this.finishStop(first.attempt.id, first.jobId, mode);
  }

  async cancel(input: AutomationControlInput): Promise<AutomationAttempt> {
    return await this.stopByControl(input, "cancel");
  }

  async takeover(input: AutomationControlInput): Promise<AutomationAttempt> {
    return await this.stopByControl(input, "takeover");
  }

  /** Persist stopping immediately, finish child-job cancellation in the background (HTTP 202 contract). */
  async cancelAsync(input: AutomationControlInput): Promise<AutomationAttempt> {
    return await this.stopAsync(input, "cancel");
  }

  async takeoverAsync(input: AutomationControlInput): Promise<AutomationAttempt> {
    return await this.stopAsync(input, "takeover");
  }

  private async stopAsync(input: AutomationControlInput, mode: "cancel" | "takeover"): Promise<AutomationAttempt> {
    const first = await this.acceptStop(input, mode);
    if (first.kind === "done") return first.attempt;
    void this.finishStop(first.attempt.id, first.jobId, mode).catch(() => undefined);
    return first.attempt;
  }
}
