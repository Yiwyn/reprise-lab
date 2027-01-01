// ---------------------------------------------------------------------------
// M7.2 A01 — pure single-cycle automation decision state machine.
//
// `decide(snapshot)` is deterministic and side-effect free: same input always
// returns the same action/stop. It never reads the system clock, random values,
// UI state or storage; callers supply a frozen snapshot (with `now`, revision
// and facts). It never calls approveProposal or writes active resources.
// ---------------------------------------------------------------------------
import {
  AUTOMATION_REASON_CODES,
  AUTOMATION_STEPS,
  type AutomationActor,
  type AutomationAttempt,
  type AutomationReasonCode,
  type AutomationRunSnapshot,
  type AutomationState,
  type AutomationStep,
  type EvalCycleStatus,
  type EvalMcpReplayMode,
  type EvalProposalStatus,
  type EvalTaskRootCause,
} from "@reprise-lab/protocol";

export const AUTOMATION_DECISION_COMMANDS = ["start", "continue", "pause", "resume", "cancel", "takeover"] as const;
export type AutomationDecisionCommand = (typeof AUTOMATION_DECISION_COMMANDS)[number];

const REASON_CODE_SET = new Set<string>(AUTOMATION_REASON_CODES);
const STEP_SET = new Set<string>(AUTOMATION_STEPS);

export function isAutomationReasonCode(value: unknown): value is AutomationReasonCode {
  return typeof value === "string" && REASON_CODE_SET.has(value);
}

export interface AutomationSourceSnapshotInput {
  sessionId: string;
  sessionTitle?: string;
  turnRange?: { from: number; to: number };
  timeRange?: { from: number; to: number };
}

export interface AutomationCycleSnapshot {
  id: string;
  scenarioId: string;
  status: EvalCycleStatus;
  source: AutomationSourceSnapshotInput;
  goal?: string;
  diagnosisId?: string;
  suiteId?: string;
  baselineRunId?: string;
  workingBaselineRunIds?: { recorded?: string; baseline_mock?: string };
  workingBaselineStale?: { recorded?: boolean; baseline_mock?: boolean };
  proposalIds?: string[];
  promotedProposalId?: string;
  updatedAt?: number;
}

export interface AutomationDiagnosisSnapshot {
  id: string;
  scenarioId: string;
  source?: AutomationSourceSnapshotInput;
  /** Explicitly bound to this cycle/attempt diagnosis, or matched by id. */
  bound?: boolean;
  /** False when a new goal cannot be clearly tied to this historical diagnosis. */
  goalMatches?: boolean;
  findings?: Array<{ category?: EvalTaskRootCause | string; rootCause?: string }>;
  hasTaskDrafts?: boolean;
  taskDraftsComplete?: boolean;
  taskDraftsObservable?: boolean;
}

export interface AutomationSuiteTaskSnapshot {
  id: string;
  split?: "target" | "regression" | "holdout";
  rootCause?: EvalTaskRootCause | string;
  hasChecks?: boolean;
  observableChecks?: boolean;
  placeholderOnly?: boolean;
  expectationsConfirmed?: boolean;
  requiresReplay?: boolean;
  hasExactReplay?: boolean;
  replayAuthorized?: boolean;
  replaySelectionConfirmed?: boolean;
  replayMode?: EvalMcpReplayMode;
  /** Stable source identity used only to detect target/holdout same-origin copies. */
  sourceKey?: string;
}

export interface AutomationSuiteSnapshot {
  id: string;
  scenarioId?: string;
  cycleId?: string;
  updatedAt?: number;
  precheckStatus?: "eligible" | "needs_review" | "invalid";
  expectationsConfirmed?: boolean;
  /** Human-confirmed preset evaluation pack (optional regression/holdout provenance). */
  evaluationPack?: { ref: string; version?: string; reviewedBy?: string } | null;
  holdoutIndependent?: boolean;
  tasks: AutomationSuiteTaskSnapshot[];
}

export interface AutomationBaselineResultSnapshot {
  taskId: string;
  score: number;
  outcome?: "passed" | "failed" | "needs_review" | "run_error";
}

export interface AutomationBaselineSnapshot {
  runId?: string | null;
  status?: "missing" | "running" | "completed" | "failed" | "cancelled";
  suiteUpdatedAt?: number;
  gradingVersion?: number;
  environmentDigest?: string;
  replayMode?: EvalMcpReplayMode;
  editableTargets?: AutomationBaselineResultSnapshot[];
  allEditableTargetsFull?: boolean;
  pendingReviewCount?: number;
  runErrorCount?: number;
  reasonCodes?: string[];
}

export interface AutomationQuickCheckSnapshot {
  taskId?: string;
  baselineScore?: number;
  candidateScore?: number;
  passed: boolean;
  reasons?: string[];
  reasonCodes?: string[];
  timeout?: boolean;
  replayMismatch?: boolean;
  mcpMock?: boolean;
}

export interface AutomationProposalSnapshot {
  id: string;
  suiteId?: string;
  status: EvalProposalStatus;
  content?: string;
  quickCheckedContent?: string;
  quickCheck?: AutomationQuickCheckSnapshot | null;
  mechanicalFailed?: boolean;
  mechanicalBlocked?: boolean;
  baselineRunId?: string;
  evalRunId?: string;
  gatePassed?: boolean;
  gateReasonCodes?: string[];
  gateReasons?: string[];
  editedAfterQuick?: boolean;
  alreadyPromoted?: boolean;
}

export interface AutomationRunResultSnapshot {
  taskId: string;
  outcome?: "passed" | "failed" | "needs_review" | "run_error" | string;
  score?: number;
  reasonCodes?: string[];
  replay?: { calls: number; exact: number; noArgs: number; fallback: number; misses: number };
}

export interface AutomationFullRunSnapshot {
  id: string;
  proposalId?: string;
  suiteId?: string;
  status?: "running" | "completed" | "failed" | "cancelled";
  gradingVersion?: number;
  suiteUpdatedAt?: number;
  environmentDigest?: string;
  replayMode?: EvalMcpReplayMode;
  passed?: boolean;
  gatePassed?: boolean;
  gateReasonCodes?: string[];
  reasonCodes?: string[];
  runErrorCount?: number;
  pendingReviewCount?: number;
  replayExact?: boolean;
  replay?: { calls: number; exact: number; noArgs: number; fallback: number; misses: number };
  results?: AutomationRunResultSnapshot[];
}

export interface AutomationApprovalSnapshot {
  eligible: boolean;
  issue?: string | null;
  reasonCode?: AutomationReasonCode | null;
}

export interface AutomationJobSnapshot {
  inFlight: boolean;
  id?: string;
  kind?: string;
  attemptId?: string;
  operationKey?: string;
}

export interface AutomationBudgetStateSnapshot {
  allowed: boolean;
  reasonCode?: AutomationReasonCode;
  reason?: string;
}

export interface AutomationCurrentEnvironmentSnapshot {
  taskRevision?: number | null;
  gradingVersion?: number | null;
  model?: string | null;
  environmentDigest?: string | null;
  replayMode?: EvalMcpReplayMode;
  fixtureRefs?: string[];
}

export interface AutomationAuthorizationSnapshot {
  authorized: boolean;
  mode: "assist" | "improve";
  policyRevision: number;
  replayMode: EvalMcpReplayMode;
  replayAuthorized?: boolean;
  /** Explicit human authorization required to start a new round after promotion. */
  nextRoundAuthorized?: boolean;
}

export interface AutomationDecisionSnapshot {
  command: AutomationDecisionCommand;
  now: number;
  requestId: string;
  actor: AutomationActor;
  expectedRevision?: number;
  authorization: AutomationAuthorizationSnapshot;
  cycle: AutomationCycleSnapshot;
  snapshot: AutomationRunSnapshot;
  attempt: AutomationAttempt | null;
  current?: AutomationCurrentEnvironmentSnapshot | null;
  diagnosis?: AutomationDiagnosisSnapshot | null;
  suite?: AutomationSuiteSnapshot | null;
  baseline?: AutomationBaselineSnapshot | null;
  proposal?: AutomationProposalSnapshot | null;
  fullRun?: AutomationFullRunSnapshot | null;
  approval?: AutomationApprovalSnapshot | null;
  job?: AutomationJobSnapshot | null;
  budgetState?: AutomationBudgetStateSnapshot | null;
  history?: { priorPromotedProposalIds?: string[]; priorAttemptIds?: string[] } | null;
}

export interface AutomationActionDecision {
  kind: "action";
  action: AutomationStep;
  reason: string;
  nextAction: string;
  mode: "assist" | "improve";
  replayMode: EvalMcpReplayMode;
  diagnosisId?: string;
  baselineRunId?: string;
  proposalId?: string;
  reuseDiagnosis?: boolean;
}

export interface AutomationStopDecision {
  kind: "stop";
  state: AutomationState;
  step: AutomationStep;
  reasonCode: AutomationReasonCode;
  reason: string;
  nextAction?: string;
  /** True when an identical command replays an existing attempt without mutation/calls. */
  idempotent?: boolean;
}

export type AutomationDecision = AutomationActionDecision | AutomationStopDecision;

function action(
  snapshot: AutomationDecisionSnapshot,
  step: AutomationStep,
  reason: string,
  nextAction: string,
  extra: Partial<AutomationActionDecision> = {},
): AutomationActionDecision {
  return {
    kind: "action",
    action: step,
    reason,
    nextAction,
    mode: snapshot.authorization.mode,
    replayMode: snapshot.authorization.replayMode,
    ...extra,
  };
}

function stop(
  state: AutomationState,
  step: AutomationStep,
  reasonCode: AutomationReasonCode,
  reason: string,
  nextAction?: string,
  extra: Partial<AutomationStopDecision> = {},
): AutomationStopDecision {
  return {
    kind: "stop",
    state,
    step,
    reasonCode,
    reason,
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...extra,
  };
}

function sameRange(
  a: { from: number; to: number } | undefined,
  b: { from: number; to: number } | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.from === b.from && a.to === b.to;
}

function sameSource(a: AutomationSourceSnapshotInput | undefined, b: AutomationSourceSnapshotInput | undefined): boolean {
  if (!a || !b) return false;
  return a.sessionId === b.sessionId && sameRange(a.turnRange, b.turnRange) && sameRange(a.timeRange, b.timeRange);
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((value, index) => value === sb[index]);
}

function pickReasonCode(codes: unknown, fallback: AutomationReasonCode): AutomationReasonCode {
  if (Array.isArray(codes)) {
    for (const code of codes) {
      if (isAutomationReasonCode(code)) return code;
    }
  }
  return fallback;
}

function hasReplayProblem(replay: { calls: number; exact: number; noArgs: number; fallback: number; misses: number } | undefined): boolean {
  if (!replay) return false;
  return replay.noArgs > 0 || replay.fallback > 0 || replay.misses > 0 || replay.calls !== replay.exact;
}

const TERMINAL_ATTEMPT_STATES = new Set<AutomationState>(["stopped", "cancelled", "awaiting_approval", "failed"]);

function revisionConflict(snapshot: AutomationDecisionSnapshot, attempt: AutomationAttempt): AutomationStopDecision | null {
  if (snapshot.expectedRevision !== undefined && snapshot.expectedRevision !== attempt.revision) {
    return stop("paused", attempt.step, "revision_conflict", "修订冲突：expectedRevision 与当前 attempt 修订不一致", "重新读取最新 attempt 后再提交命令");
  }
  return null;
}

function validateContinuation(
  snapshot: AutomationDecisionSnapshot,
  frozen: AutomationRunSnapshot,
  step: AutomationStep,
): AutomationStopDecision | null {
  const { cycle, authorization, attempt } = snapshot;
  if (!frozen.source || !frozen.source.sessionId) {
    return stop("paused", step, "source_invalid", "运行快照缺少来源会话", "补齐来源会话与轮次后再启动");
  }
  if (cycle.status === "archived" || cycle.status === "abandoned") {
    return stop("stopped", step, "cycle_inactive", `循环状态为 ${cycle.status}，不能启动或继续自动推进`, "归档/放弃的循环只读；重开后必须重新授权");
  }
  if (!cycle.id || cycle.scenarioId !== frozen.scenarioId) {
    return stop("paused", step, "source_invalid", "来源快照场景与循环场景不一致", "核对资源归属后重新创建自动推进");
  }
  if (attempt && (attempt.cycleId !== cycle.id || attempt.scenarioId !== cycle.scenarioId)) {
    return stop("paused", step, "source_invalid", "attempt 归属与当前循环/场景不一致", "只允许在当前场景与循环范围内推进");
  }
  if (!sameSource(cycle.source, frozen.source)) {
    return stop("paused", step, "source_invalid", "来源会话/轮次或时间范围与冻结快照不一致", "重新规范化来源并创建新 attempt");
  }
  if (!authorization.authorized) {
    return stop("paused", step, "not_authorized", "当前自动推进未获授权或授权已失效", "请重新确认场景来源、模式与预算授权");
  }
  if (attempt && authorization.mode !== attempt.mode) {
    return stop("paused", step, "not_authorized", "自动模式已变更，不能沿用旧 attempt", "请按新授权创建新 attempt");
  }
  if (attempt && authorization.policyRevision !== attempt.policyRevision) {
    return stop("paused", step, "not_authorized", "策略修订已变化，需重新校验授权", "请按新策略重新授权");
  }
  if (
    authorization.replayMode !== frozen.replayMode ||
    (attempt && attempt.replayMode !== frozen.replayMode) ||
    (attempt && attempt.replayMode !== authorization.replayMode)
  ) {
    return stop("paused", step, "replay_mismatch", "回放模式与冻结快照/授权不一致", "请确认回放模式后重新创建或恢复尝试");
  }
  if (attempt && snapshot.expectedRevision !== undefined && snapshot.expectedRevision !== attempt.revision) {
    return stop("paused", step, "revision_conflict", "修订冲突：expectedRevision 与当前 attempt 修订不一致", "重新读取最新 attempt 后再提交命令");
  }
  if (!attempt && snapshot.expectedRevision !== undefined && snapshot.expectedRevision !== 0) {
    return stop("paused", step, "revision_conflict", "修订冲突：新 attempt 的 expectedRevision 应为 0", "重新读取循环修订后再启动");
  }
  if (cycle.status === "promoted") {
    if (snapshot.command === "start") {
      if (authorization.nextRoundAuthorized !== true) {
        return stop("paused", step, "not_authorized", "已晋升循环必须人工显式授权开启下一轮，且不得复用上一轮审批依据", "请人工显式开启下一轮并创建全新 attempt");
      }
    } else if (authorization.nextRoundAuthorized !== true) {
      return stop("stopped", step, "already_promoted", "循环已晋升，上一轮自动推进不得继续或复用审批依据", "如需下一轮请人工显式开启新的 attempt");
    } else if (attempt?.proposalId && cycle.promotedProposalId === attempt.proposalId) {
      return stop("stopped", step, "already_promoted", "该候选已晋升过，不能复用上一轮审批依据", "下一轮必须重新诊断、生成候选并重新评测");
    }
  }
  if (snapshot.job?.inFlight) {
    return stop("paused", step, "job_in_flight", "当前已有作业执行中，暂不派发新步骤", "等待当前作业完成或取消后再续步");
  }
  if (snapshot.budgetState && !snapshot.budgetState.allowed) {
    const code = snapshot.budgetState.reasonCode && isAutomationReasonCode(snapshot.budgetState.reasonCode)
      ? snapshot.budgetState.reasonCode
      : "budget_exhausted";
    return stop("stopped", step, code, snapshot.budgetState.reason ?? "预算校验未通过，已停止", "人工确认预算/额度后再授权新尝试");
  }
  const current = snapshot.current;
  if (current) {
    const taskChanged = frozen.taskRevision !== null && current.taskRevision !== undefined && current.taskRevision !== frozen.taskRevision;
    const gradingChanged = frozen.gradingVersion !== null && current.gradingVersion !== undefined && current.gradingVersion !== frozen.gradingVersion;
    const modelChanged = frozen.model !== null && current.model !== undefined && current.model !== frozen.model;
    const envChanged = frozen.environmentDigest !== null && current.environmentDigest !== undefined && current.environmentDigest !== frozen.environmentDigest;
    if (taskChanged || gradingChanged || modelChanged || envChanged) {
      return stop("paused", step, "stale_evidence", "任务修订、评分版本、模型或环境摘要已变化，旧证据不可继续使用", "请重新校验并从新基线开始；旧结果只作历史追溯");
    }
    if (current.replayMode !== undefined && current.replayMode !== frozen.replayMode) {
      return stop("paused", step, "replay_mismatch", "回放模式已变化，旧证据不可继续使用", "请切换回原回放模式或创建新 attempt");
    }
    if (frozen.fixtureRefs.length > 0 && current.fixtureRefs !== undefined && !sameStringArray(frozen.fixtureRefs, current.fixtureRefs)) {
      return stop("paused", step, "replay_mismatch", "冻结夹具引用发生变化，回放条件不再一致", "请核对夹具引用并重新创建 attempt");
    }
  }
  return null;
}

function checkActionBudget(
  snapshot: AutomationDecisionSnapshot,
  step: Extract<AutomationStep, "analyze" | "baseline" | "quick" | "full">,
): AutomationStopDecision | null {
  const attempt = snapshot.attempt;
  if (!attempt) return null;
  const { budget, usage } = attempt;
  const nextActionText = "预算/时限不足，已停止；人工确认剩余额度后再开新尝试";
  if (usage.durationMs >= budget.maxDurationMs) {
    return stop("stopped", step, "budget_exhausted", "自动推进达到总时长上限", nextActionText);
  }
  if (usage.usageUnknown) {
    return stop("paused", step, "budget_exhausted", "模型用量未知，已暂停后续调用并等待人工对账", "核对未知用量后再决定是否继续；不得把未知记为 0");
  }
  const modelAction = step === "analyze" || step === "baseline" || step === "quick" || step === "full";
  if (modelAction) {
    if (usage.modelRequests >= budget.maxModelRequests) {
      return stop("stopped", step, "budget_exhausted", "达到单次 attempt 模型请求上限", nextActionText);
    }
    if (budget.maxTokens <= 0) {
      return stop("stopped", step, "budget_exhausted", "未配置可用 token 预算，禁止无人值守消费", nextActionText);
    }
    if (usage.tokens !== null && usage.tokens >= budget.maxTokens) {
      return stop("stopped", step, "budget_exhausted", "达到单次 attempt token 上限", nextActionText);
    }
  }
  if (step === "analyze" && usage.diagnoses >= budget.maxDiagnoses) {
    return stop("stopped", step, "budget_exhausted", "达到诊断次数上限", nextActionText);
  }
  if ((step === "baseline" || step === "full") && usage.suiteRuns >= budget.maxSuiteRuns) {
    return stop("stopped", step, "budget_exhausted", "达到整套执行次数上限", nextActionText);
  }
  if (step === "quick") {
    if (usage.reflections >= budget.maxReflections) {
      return stop("stopped", step, "budget_exhausted", "达到反思次数上限", nextActionText);
    }
    if (usage.candidates >= budget.maxCandidates) {
      return stop("stopped", step, "budget_exhausted", "达到候选数量上限（首版最多一个快速候选）", nextActionText);
    }
    if (usage.quickRuns >= budget.maxQuickRuns) {
      return stop("stopped", step, "budget_exhausted", "达到单题快速验证次数上限", nextActionText);
    }
  }
  return null;
}

function decideAnalyze(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const diag = snapshot.diagnosis ?? null;
  if (!diag) {
    const budget = checkActionBudget(snapshot, "analyze");
    if (budget) return budget;
    return action(snapshot, "analyze", "尚未绑定可用诊断，调用诊断分析", "运行诊断/复盘分析（复用既有诊断链路）");
  }
  if (diag.goalMatches === false) {
    return stop("paused", step, "needs_human_selection", "新目标与历史诊断关联不明，需人工选择诊断或重新分析", "请人工确认目标与诊断绑定关系");
  }
  if (snapshot.cycle.diagnosisId && snapshot.cycle.diagnosisId !== diag.id) {
    return stop("paused", step, "needs_human_selection", "循环绑定了其他历史诊断，当前目标关联不明", "请人工选择现有诊断或重新分析");
  }
  const bound = diag.bound === true || snapshot.cycle.diagnosisId === diag.id || snapshot.attempt?.diagnosisId === diag.id;
  if (!bound) {
    const budget = checkActionBudget(snapshot, "analyze");
    if (budget) return budget;
    return action(snapshot, "analyze", "诊断未明确绑定到当前循环，调用分析流程生成/绑定诊断", "运行诊断分析并明确绑定来源与目标");
  }
  if (
    diag.scenarioId !== snapshot.cycle.scenarioId ||
    !diag.source ||
    !sameSource(snapshot.cycle.source, diag.source)
  ) {
    return stop("paused", step, "source_invalid", "已绑定诊断的来源会话/轮次或场景与当前循环不匹配", "请重新核对来源或人工选择匹配诊断");
  }
  const findings = diag.findings ?? [];
  if (findings.length === 0) {
    return stop("paused", step, "evidence_missing", "诊断没有给出可行动发现，不能自动生成候选", "请人工检查对话证据或补充诊断后再推进");
  }
  const categories = findings.map((finding) => String(finding.category ?? "").toLowerCase());
  const allMcp = categories.every((category) => category === "mcp");
  if (allMcp) {
    return stop("stopped", step, "advice_only", "纯工具/MCP 根因：只给出建议，不修改技能、不进入反思预算", "查看工具建议并按需人工处理；如需行为候选请人工确认新目标");
  }
  const allActionable = categories.every((category) => category === "prompt" || category === "skill");
  if (!allActionable) {
    return stop("paused", step, "needs_confirmation", "混合根因或不可行动发现需要人工确认，不能自动进入反思", "请人工确认可改目标与根因后继续");
  }
  if (diag.hasTaskDrafts === false) {
    return stop("paused", step, "needs_task_edit", "诊断没有可观察的任务草稿，请先编辑任务", "完善可观察结果与正反样本后重新验证");
  }
  return action(snapshot, "prepare_suite", "复用来源匹配且已绑定的诊断", "准备任务集（已有绑定套件则原样复用）", {
    diagnosisId: diag.id,
    reuseDiagnosis: true,
  });
}

function decidePrepareSuite(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const suite = snapshot.suite ?? null;
  const diag = snapshot.diagnosis ?? null;
  const cycle = snapshot.cycle;
  if (cycle.suiteId && (!suite || suite.id !== cycle.suiteId)) {
    return stop("paused", step, "evidence_missing", "循环已绑定任务集，但当前缺少对应任务集快照", "重新加载已绑定任务集或人工核对后继续");
  }
  if (suite) {
    if (suite.scenarioId && suite.scenarioId !== cycle.scenarioId) {
      return stop("paused", step, "source_invalid", "任务集场景与当前循环不一致", "核对任务集归属，不得跨场景复用");
    }
    return action(snapshot, "validate", "复用已有绑定任务集，不覆盖人工题目", "校验任务集预检、目标、回放与留出要求");
  }
  if (!diag) {
    return stop("paused", step, "needs_task_edit", "缺少诊断与任务草稿，无法准备任务集", "请先人工准备任务集或补齐诊断草稿");
  }
  if (diag.hasTaskDrafts === false || diag.taskDraftsComplete === false || diag.taskDraftsObservable === false) {
    return stop("paused", step, "needs_task_edit", "任务草稿不完整、无可观察结果或仅占位检查，请编辑任务", "补齐可观察断言、校准与目标拆分后再继续");
  }
  return action(snapshot, "prepare_suite", "根据已绑定诊断草稿创建任务集", "调用 createCycleSuiteFromDiagnosis 创建任务集（不覆盖人工题）");
}

function decideValidate(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const suite = snapshot.suite ?? null;
  if (!suite) {
    return stop("paused", step, "evidence_missing", "缺少绑定任务集，无法校验", "准备任务集后再校验");
  }
  if (snapshot.cycle.suiteId && suite.id !== snapshot.cycle.suiteId) {
    return stop("paused", step, "source_invalid", "任务集 ID 与循环绑定不一致", "核对任务集归属后重新验证");
  }
  if (suite.scenarioId && suite.scenarioId !== snapshot.cycle.scenarioId) {
    return stop("paused", step, "source_invalid", "任务集场景与循环不一致", "核对任务集归属后重新验证");
  }
  if (suite.evaluationPack && (!suite.evaluationPack.ref || !suite.evaluationPack.version || !suite.evaluationPack.reviewedBy)) {
    return stop("paused", step, "evidence_missing", "预置评测包缺少版本或审核人记录，不能作为留出/回归来源", "补齐预置评测包版本、审核人与适用范围后重新验证");
  }
  if (suite.precheckStatus === "invalid") {
    return stop("paused", step, "criteria_invalid", "评分预检无效（评分条件或正反校准错误）", "请人工修题并确认有效校验后重新开始");
  }
  if (!suite.precheckStatus || suite.precheckStatus === "needs_review" || suite.expectationsConfirmed === false) {
    return stop("paused", step, "evidence_missing", "任务集期望/校准尚未确认或预检需要人工复核", "请人工确认期望、校准与转人工规则后再继续");
  }
  const tasks = suite.tasks ?? [];
  const unresolvedExpectation = tasks.some((task) => task.expectationsConfirmed === false);
  if (unresolvedExpectation) {
    return stop("paused", step, "evidence_missing", "存在未人工确认期望的任务", "请确认任务期望后再继续");
  }
  const targets = tasks.filter((task) => task.split === "target" && task.rootCause !== "mcp");
  if (targets.length === 0) {
    return stop("paused", step, "evidence_missing", "没有有效的可编辑 target 用例", "请补充明确 target 用例与可观察断言");
  }
  const nonObservable = targets.some((task) => task.hasChecks === false || task.observableChecks === false || task.placeholderOnly === true);
  if (nonObservable) {
    return stop("paused", step, "criteria_invalid", "target 用例缺少可观察检查或仅占位检查", "请人工编辑任务，补充可验证的完成标准与正反样本");
  }
  if (snapshot.authorization.replayAuthorized === false) {
    return stop("paused", step, "replay_mismatch", "精确回放未获授权", "请确认回放范围与夹具授权后重新验证");
  }
  const replayMode = snapshot.authorization.replayMode;
  for (const task of tasks) {
    if (task.replayMode && task.replayMode !== replayMode) {
      return stop("paused", step, "replay_mismatch", `任务 ${task.id} 的回放模式与当前授权/尝试不一致`, "统一回放模式或创建新 attempt");
    }
    if (task.requiresReplay === true) {
      if (replayMode === "recorded") {
        if (task.hasExactReplay === false || task.hasExactReplay === undefined || task.replayAuthorized === false) {
          return stop("paused", step, "replay_mismatch", `任务 ${task.id} 缺少可执行的精确录制回放夹具或回放未授权`, "补齐录制夹具并确认回放授权后重新验证");
        }
      } else if (task.replaySelectionConfirmed === false || task.replayAuthorized === false) {
        return stop("paused", step, "replay_mismatch", `任务 ${task.id} 的基线回放范围未确认或未授权`, "请确认基线回放选择（baseline_mock）与授权后重新验证");
      }
    }
  }
  if (snapshot.authorization.mode === "improve") {
    const regressions = tasks.filter((task) => task.split === "regression");
    const holdouts = tasks.filter((task) => task.split === "holdout");
    if (regressions.length === 0) {
      return stop("paused", step, "evidence_missing", "自动完整验收缺少 regression 防退化用例", "请补齐 regression 用例或绑定经人工审核的预置评测包");
    }
    if (holdouts.length === 0) {
      return stop("paused", step, "evidence_missing", "自动完整验收缺少独立 holdout 留出用例", "请补齐独立留出用例或经审核的预置评测包；不得把同题复制为留出");
    }
    const promptPart = (key: string | undefined): string | null => {
      if (!key) return null;
      const marker = "|prompt:";
      const index = key.lastIndexOf(marker);
      if (index >= 0) return key.slice(index + marker.length);
      return key.startsWith("prompt:") ? key.slice("prompt:".length) : null;
    };
    const targetKeys = new Set(targets.map((task) => task.sourceKey).filter((key): key is string => Boolean(key)));
    const targetPrompts = new Set(
      targets.map((task) => promptPart(task.sourceKey)).filter((key): key is string => Boolean(key)),
    );
    const overlaps = holdouts.some((task) => {
      if (!task.sourceKey) return false;
      if (targetKeys.has(task.sourceKey)) return true;
      const prompt = promptPart(task.sourceKey);
      return Boolean(prompt && targetPrompts.has(prompt));
    });
    if (suite.holdoutIndependent === false || overlaps) {
      return stop("paused", step, "evidence_missing", "holdout 与 target 同源或来源/轮次重叠，不构成独立留出", "更换独立留出用例或经审核预置包，并记录版本与审核人");
    }
    if (suite.holdoutIndependent === undefined) {
      // Fallback already covered by overlaps above; keep conservative stop when independence is unknown and holdouts exist.
      return stop("paused", step, "evidence_missing", "无法确认 holdout 独立性", "更换独立留出用例或经审核预置包，并记录版本与审核人");
    }
  }
  return action(snapshot, "baseline", "任务集校验通过（可观察目标、精确回放与所需留出满足）", "运行/复用同回放模式的有效整套基线");
}

function decideBaseline(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const frozen = snapshot.attempt?.snapshot ?? snapshot.snapshot;
  const mode = snapshot.authorization.replayMode;
  const b = snapshot.baseline ?? null;
  if (!b || !b.runId || b.status === "missing") {
    const budget = checkActionBudget(snapshot, "baseline");
    if (budget) return budget;
    return action(snapshot, "baseline", "尚无同回放模式的可用工作基线，需整套运行一次", "运行整套基线并锁定基线 ID（不自动重试）");
  }
  if (b.replayMode && b.replayMode !== mode) {
    return stop("paused", step, "replay_mismatch", "基线回放模式与当前尝试不一致", "复用同回放模式基线，或重新运行对应模式基线");
  }
  if (b.gradingVersion !== undefined && frozen.gradingVersion !== null && b.gradingVersion !== frozen.gradingVersion) {
    return stop("paused", step, "stale_evidence", "基线评分版本已过期，不可直接复用", "重新校验并运行新基线");
  }
  if (b.suiteUpdatedAt !== undefined && frozen.taskRevision !== null && b.suiteUpdatedAt !== frozen.taskRevision) {
    return stop("paused", step, "stale_evidence", "基线任务集修订与当前任务集不一致", "修题后从 validate 和新基线开始，不以旧基线继续");
  }
  if (b.environmentDigest !== undefined && frozen.environmentDigest !== null && b.environmentDigest !== frozen.environmentDigest) {
    return stop("paused", step, "stale_evidence", "基线环境摘要与冻结快照不一致", "重新运行基线并绑定新环境摘要");
  }
  if (snapshot.cycle.workingBaselineStale?.[mode] === true) {
    const budget = checkActionBudget(snapshot, "baseline");
    if (budget) return budget;
    return action(snapshot, "baseline", "工作基线已标记过期，需重新运行整套基线", "运行整套基线并锁定新的基线 ID");
  }
  if (b.status === "running") {
    return stop("paused", step, "evidence_missing", "基线仍在运行，结果尚未形成", "等待基线运行结束后再决定");
  }
  const editable = b.editableTargets ?? [];
  if (b.status === "failed" || b.status === "cancelled" || (b.runErrorCount ?? 0) > 0 || editable.some((result) => result.outcome === "run_error")) {
    const rawCodes = [
      ...(b.reasonCodes ?? []),
      ...(editable.some((result) => result.outcome === "run_error") ? ["tool_error"] : []),
    ];
    const code = pickReasonCode(rawCodes, b.status === "cancelled" ? "cancelled" : "tool_error");
    return stop(
      code === "cancelled" ? "cancelled" : "failed",
      step,
      code,
      "基线运行故障（执行错误单列，不记为业务 0 分）",
      "查看运行错误；修复环境或额度后由人工重新授权，不自动重试",
    );
  }
  if ((b.pendingReviewCount ?? 0) > 0 || editable.some((result) => result.outcome === "needs_review")) {
    return stop("paused", step, "evidence_missing", "基线存在待人工复核结果，不能作为有效证据", "人工复核并确认后再继续");
  }
  if (b.status !== "completed") {
    return stop("paused", step, "evidence_missing", "基线尚未完成，缺少有效证据", "完成有效基线后再继续");
  }
  if (editable.length === 0) {
    return stop("paused", step, "evidence_missing", "基线缺少可编辑目标结果，无法判断是否复现", "重新运行基线并保留逐任务结果");
  }
  const targetIds = (snapshot.suite?.tasks ?? [])
    .filter((task) => task.split === "target" && task.rootCause !== "mcp")
    .map((task) => task.id);
  if (targetIds.length > 0) {
    const missing = targetIds.filter((taskId) => !editable.some((result) => result.taskId === taskId));
    if (missing.length > 0) {
      return stop("paused", step, "evidence_missing", `基线未覆盖全部 target 用例（缺少 ${missing.join("、")}）`, "重新运行完整基线并绑定新基线 ID");
    }
  }
  const allFull = b.allEditableTargetsFull ?? editable.every((result) => result.score >= 1);
  if (allFull) {
    return stop("stopped", step, "not_reproduced", "基线全部可编辑目标用例已满分，问题未复现，不生成候选", "复查任务集与评分条件；不消耗反思预算");
  }
  if (snapshot.authorization.mode === "assist") {
    return stop("stopped", step, "assist_complete", "辅助模式：基线已完成并可用，给出建议后停止", "人工确认后可显式选择“继续改进”（需新授权），不进入快验/完整评测");
  }
  const budget = checkActionBudget(snapshot, "quick");
  if (budget) return budget;
  return action(snapshot, "quick", "已复现问题：生成一个最小候选并执行单题快速验证（仅草稿）", "优先未满分 target，最多一次快速候选，不自动重试", {
    baselineRunId: b.runId ?? undefined,
  });
}

function decideQuick(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const p = snapshot.proposal ?? null;
  if (!p) {
    const budget = checkActionBudget(snapshot, "quick");
    if (budget) return budget;
    return action(snapshot, "quick", "生成一个最小候选并执行单题快速验证（仅存草稿）", "优先未满分 target，最多一次快速候选，不自动重试");
  }
  if (p.mechanicalFailed || p.mechanicalBlocked || p.status === "checks_failed") {
    return stop("stopped", step, "mechanical_failed", "候选未通过机械检查，已停止，不自动重试", "查看机械检查项并人工修订候选或任务后再决定");
  }
  if (p.editedAfterQuick || (p.quickCheckedContent !== undefined && p.content !== undefined && p.quickCheckedContent !== p.content)) {
    return stop("paused", step, "stale_evidence", "候选在快验后被编辑，不能沿用原快验结论", "人工确认后重新从快验开始，或放弃该草稿");
  }
  const qc = p.quickCheck;
  if (!qc) {
    return stop("paused", step, "evidence_missing", "候选草稿尚无快速验证结果", "检查中断并人工恢复/重试单题快验；不自动生成新候选");
  }
  if (qc.passed !== true) {
    const codes = [...(qc.reasonCodes ?? []), ...(qc.reasons ?? [])];
    if (qc.timeout === true || codes.includes("model_timeout")) {
      return stop("failed", step, "model_timeout", "快速验证超时，已停止，不自动重试", "人工检查模型/超时设置后再决定；超时不计为业务 0 分");
    }
    if (qc.replayMismatch === true || codes.includes("replay_mismatch")) {
      return stop("paused", step, "replay_mismatch", "快速验证 MCP 回放不匹配", "补齐精确回放夹具并确认授权后重新验证");
    }
    if (codes.includes("budget_exhausted")) {
      return stop("stopped", step, "budget_exhausted", "快速验证因预算不足停止", "人工确认额度后再授权新尝试");
    }
    if (codes.includes("criteria_invalid")) {
      return stop("paused", step, "criteria_invalid", "快速验证因评分条件无效停止", "修题并人工确认评分条件后重新开始");
    }
    if (qc.baselineScore !== undefined && qc.candidateScore !== undefined && qc.candidateScore <= qc.baselineScore) {
      return stop("stopped", step, "no_improvement", "快速验证无提升，已停止，不自动重试；单题满分不代替全局结论", "查看快验原因，人工决定是否修订任务或候选");
    }
    return stop("stopped", step, "quality_failure", "快速验证未通过，已停止，不自动重试；单题满分不代替全局结论", "查看快验原因，人工决定后续；不得自动构造第二个候选");
  }
  if (!p.evalRunId) {
    const budget = checkActionBudget(snapshot, "full");
    if (budget) return budget;
  }
  return action(snapshot, "full", "快速验证通过，准备对同一草稿执行完整评测", "对同一 draft 执行完整评测，沿用原回放模式、工作基线与夹具策略", {
    proposalId: p.id,
  });
}

function fullEvidenceStop(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationStopDecision | null {
  const frozen = snapshot.attempt?.snapshot ?? snapshot.snapshot;
  const p = snapshot.proposal;
  const f = snapshot.fullRun;
  if (f?.proposalId && p && f.proposalId !== p.id) {
    return stop("paused", step, "stale_evidence", "完整评测记录与当前草稿不一致", "禁止偷换实验；重新确认草稿并评测");
  }
  if (f?.replayMode && f.replayMode !== snapshot.authorization.replayMode) {
    return stop("paused", step, "replay_mismatch", "完整评测回放模式与冻结尝试不一致", "统一回放模式或创建新 attempt");
  }
  if (f?.gradingVersion !== undefined && frozen.gradingVersion !== null && f.gradingVersion !== frozen.gradingVersion) {
    return stop("paused", step, "stale_evidence", "完整评测记录的评分版本已变化", "按当前评分版本重新评测，不能沿用旧结果");
  }
  if (f?.suiteUpdatedAt !== undefined && frozen.taskRevision !== null && f.suiteUpdatedAt !== frozen.taskRevision) {
    return stop("paused", step, "stale_evidence", "完整评测记录的任务集修订已变化", "修题后从 validate 和新基线开始，不能沿用旧快验/全评");
  }
  if (f?.environmentDigest !== undefined && frozen.environmentDigest !== null && f.environmentDigest !== frozen.environmentDigest) {
    return stop("paused", step, "stale_evidence", "完整评测记录的环境摘要已变化", "重新校验环境并重新运行，旧结果仅作历史");
  }
  if (!f) return null;
  const results = f.results ?? [];
  if ((f.runErrorCount ?? 0) > 0 || f.status === "failed" || f.status === "cancelled" || results.some((result) => result.outcome === "run_error")) {
    const rawCodes = [...(f.reasonCodes ?? []), ...results.flatMap((result) => result.reasonCodes ?? [])];
    const code = pickReasonCode(rawCodes, f.status === "cancelled" ? "cancelled" : "tool_error");
    return stop(
      code === "cancelled" ? "cancelled" : "failed",
      step,
      code,
      "完整评测运行故障（执行错误单列，不记为业务 0 分）",
      "查看运行错误与日志；修复后由人工决定是否重新评测，不自动重试",
    );
  }
  if ((f.pendingReviewCount ?? 0) > 0 || results.some((result) => result.outcome === "needs_review")) {
    return stop("paused", step, "evidence_missing", "完整评测存在待人工复核项", "人工复核并确认后重新评测，不能自动放行");
  }
  if (f.replayExact === false || hasReplayProblem(f.replay) || results.some((result) => hasReplayProblem(result.replay))) {
    return stop("paused", step, "replay_mismatch", "完整评测 MCP 回放不精确（存在参数错配/未命中）", "补齐匹配录制夹具并确认回放后重新评测");
  }
  return null;
}

function decideFull(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const p = snapshot.proposal ?? null;
  const f = snapshot.fullRun ?? null;
  if (!p) return stop("paused", step, "evidence_missing", "缺少待完整评测的候选草稿", "重新生成并快验草稿后再进入完整评测");
  if (p.mechanicalFailed || p.mechanicalBlocked || p.status === "checks_failed") {
    return stop("stopped", step, "mechanical_failed", "候选未通过机械检查，已停止", "人工修订候选或任务后再决定");
  }
  if (p.quickCheck?.passed !== true) {
    return stop("paused", step, "evidence_missing", "缺少通过快速验证的同一候选草稿", "先完成同一草稿的单题快验，禁止用新候选替换");
  }
  if (p.editedAfterQuick || (p.quickCheckedContent !== undefined && p.content !== undefined && p.quickCheckedContent !== p.content)) {
    return stop("paused", step, "stale_evidence", "候选在快验后被编辑，不能沿用原快验结果", "人工确认后从快验重新开始，禁止偷换实验");
  }
  if (!p.evalRunId) {
    const budget = checkActionBudget(snapshot, "full");
    if (budget) return budget;
    return action(snapshot, "full", "对同一草稿执行完整评测", "沿用快速模式、工作基线与夹具策略执行完整评测；留出/回归失败只报门禁", {
      proposalId: p.id,
    });
  }
  if (!f) return stop("paused", step, "evidence_missing", "完整评测记录缺失，无法进入审批资格复核", "重新读取完整评测记录或由人工检查");
  const evidence = fullEvidenceStop(snapshot, step);
  if (evidence) return evidence;
  const gateCodes = [...(p.gateReasonCodes ?? []), ...(f.gateReasonCodes ?? [])];
  const gateFailed = p.status === "failed" || p.gatePassed === false || f.passed === false || f.gatePassed === false;
  if (gateFailed) {
    if (gateCodes.includes("replay_mismatch")) {
      return stop("paused", step, "replay_mismatch", "完整评测因回放不匹配未通过门禁", "补齐精确回放后重新评测");
    }
    if (gateCodes.includes("stale_evidence")) {
      return stop("paused", step, "stale_evidence", "完整评测因证据过期未通过门禁", "重新校验任务/环境并从新基线开始");
    }
    if (gateCodes.includes("criteria_invalid")) {
      return stop("paused", step, "criteria_invalid", "完整评测因评分条件无效未通过门禁", "人工修题并确认有效校验后重新开始");
    }
    return stop(
      "stopped",
      step,
      "quality_failure",
      "完整评测未通过门禁；已停止，不反馈给下一轮生成",
      "查看门禁结论；由人工决定修订任务/候选或结束，不自动重试",
    );
  }
  if (p.status === "passed" && p.gatePassed === true && (f.passed === true || f.status === "completed")) {
    return action(snapshot, "decide", "完整评测通过，进入审批资格复核", "重新读取报告与审批资格；禁止自动批准或写生效资源", {
      proposalId: p.id,
    });
  }
  return stop("paused", step, "evidence_missing", "完整评测结果不完整或状态不一致", "人工核对完整评测与报告状态后再继续");
}

function decideApproval(snapshot: AutomationDecisionSnapshot, step: AutomationStep): AutomationDecision {
  const p = snapshot.proposal ?? null;
  const f = snapshot.fullRun ?? null;
  if (!p || p.status !== "passed" || p.gatePassed !== true || !p.evalRunId) {
    if (p && (p.status === "failed" || p.gatePassed === false)) {
      return stop("stopped", step, "quality_failure", "候选未通过门禁，不能审批", "查看门禁原因，由人工决定后续；禁止自动批准");
    }
    return stop("paused", step, "evidence_missing", "审批证据不完整，不能进入待审批", "重新读取并完成有效评测后再判定");
  }
  if (p.editedAfterQuick || (p.quickCheckedContent !== undefined && p.content !== undefined && p.quickCheckedContent !== p.content)) {
    return stop("paused", step, "stale_evidence", "候选内容与快验/完整评测记录不一致", "禁止自动批准；重新评测后再由人工决定");
  }
  if (!f) return stop("paused", step, "evidence_missing", "完整评测记录缺失", "重新读取完整评测记录或由人工检查");
  const evidence = fullEvidenceStop(snapshot, step);
  if (evidence) return evidence;
  const cycle = snapshot.cycle;
  if (
    p.alreadyPromoted === true ||
    cycle.promotedProposalId === p.id ||
    (snapshot.history?.priorPromotedProposalIds ?? []).includes(p.id)
  ) {
    return stop("stopped", step, "already_promoted", "该候选已晋升过，不得复用上一轮审批依据", "如需下一轮请人工显式开启全新 attempt（新授权、新诊断、新候选）");
  }
  if (cycle.status === "promoted" && snapshot.authorization.nextRoundAuthorized !== true) {
    return stop("paused", step, "not_authorized", "已晋升循环需人工显式授权开启下一轮并重新评测", "请人工显式开启新 attempt；不得复用上一轮审批依据");
  }
  const approval = snapshot.approval;
  if (!approval) {
    return stop("paused", step, "evidence_missing", "缺少审批资格复核结果，不能进入待审批", "重新读取报告与审批资格（由现有 EvalCenter 计算）");
  }
  if (!approval.eligible) {
    let code: AutomationReasonCode = "evidence_missing";
    if (approval.reasonCode && isAutomationReasonCode(approval.reasonCode)) code = approval.reasonCode;
    else if (approval.issue) {
      if (/评分规则已更新|任务集已变更|过期|不一致|更换/.test(approval.issue)) code = "stale_evidence";
      else if (/回放/.test(approval.issue)) code = "replay_mismatch";
      else if (/运行故障/.test(approval.issue)) code = "tool_error";
      else if (/待人工复核/.test(approval.issue)) code = "evidence_missing";
    }
    return stop(
      "paused",
      step,
      code,
      approval.issue ? `审批资格未满足：${approval.issue.slice(0, 300)}` : "审批资格未满足，需人工处理或重新评测",
      "禁止自动批准；按复核意见处理并重新评测，或由人工继续手动流程",
    );
  }
  return stop(
    "awaiting_approval",
    step,
    "ready_for_approval",
    "候选已通过完整验收且审批资格有效；自动流程终点，等待人工审批（禁止自动批准或写生效资源）",
    "等待人工审批；用户后续审批仍归 cycle/proposal 现有流程",
  );
}

/**
 * Pure decision function. Same snapshot always returns the same action/stop.
 * `command` controls start / continuation / pause / resume / cancel / takeover;
 * automatic steps never include approval or active-resource writes.
 */
export function decide(snapshot: AutomationDecisionSnapshot): AutomationDecision {
  const initialStep: AutomationStep = snapshot?.attempt?.step ?? "analyze";
  if (!snapshot || !AUTOMATION_DECISION_COMMANDS.includes(snapshot.command)) {
    return stop("stopped", initialStep, "unsupported_operation", "不支持的自动推进命令", "仅支持 start/continue/pause/resume/cancel/takeover");
  }
  if (!snapshot.snapshot || !snapshot.cycle || !snapshot.authorization) {
    return stop("paused", initialStep, "source_invalid", "缺少冻结运行快照或循环/授权信息", "补齐来源、循环与授权快照后再决定");
  }
  const attempt = snapshot.attempt;
  const step: AutomationStep = attempt?.step ?? "analyze";
  const frozen = attempt?.snapshot ?? snapshot.snapshot;

  // Control commands are evaluated before automatic step dispatch.
  if (snapshot.command === "pause") {
    if (!attempt) return stop("stopped", step, "unsupported_operation", "没有可暂停的自动推进记录", "请先创建 attempt");
    const revision = revisionConflict(snapshot, attempt);
    if (revision) return revision;
    if (attempt.state === "paused") {
      return stop("paused", step, attempt.reasonCode ?? "paused_by_user", "自动推进已处于暂停状态", "等待人工恢复或取消", { idempotent: true });
    }
    if (TERMINAL_ATTEMPT_STATES.has(attempt.state)) {
      return stop(attempt.state, step, attempt.reasonCode ?? (attempt.state === "awaiting_approval" ? "ready_for_approval" : "unsupported_operation"), "自动推进已结束，无需暂停", attempt.nextAction, { idempotent: true });
    }
    return stop("paused", step, "paused_by_user", "按要求暂停：不再派新步骤，当前步完成后停止", "当前步收尾后保留状态，由人工决定恢复或取消");
  }
  if (snapshot.command === "cancel") {
    if (!attempt) return stop("stopped", step, "unsupported_operation", "没有可取消的自动推进记录", "无需取消");
    const revision = revisionConflict(snapshot, attempt);
    if (revision) return revision;
    if (TERMINAL_ATTEMPT_STATES.has(attempt.state)) {
      return stop(attempt.state, step, attempt.reasonCode ?? (attempt.state === "awaiting_approval" ? "ready_for_approval" : "cancelled_by_user"), "自动推进已结束，无需重复取消", attempt.nextAction, { idempotent: true });
    }
    if (snapshot.job?.inFlight) {
      return stop("stopping", step, "cancelled_by_user", "取消请求已记录：先持久化 stopping 并取消子作业，等待收尾", "确认子作业退出后再解锁；不发布候选为通过");
    }
    return stop("cancelled", step, "cancelled_by_user", "自动推进已取消", "本次自动推进终止；人工手动流程可继续");
  }
  if (snapshot.command === "takeover") {
    if (!attempt) return stop("stopped", step, "unsupported_operation", "没有可接管的自动推进记录", "直接使用手动流程");
    const revision = revisionConflict(snapshot, attempt);
    if (revision) return revision;
    if (TERMINAL_ATTEMPT_STATES.has(attempt.state)) {
      return stop(attempt.state, step, attempt.reasonCode ?? (attempt.state === "awaiting_approval" ? "ready_for_approval" : "taken_over"), "自动推进已结束，无需接管", attempt.nextAction, { idempotent: true });
    }
    if (snapshot.job?.inFlight) {
      return stop("stopping", step, "taken_over", "人工接管：取消自动续步并等待当前作业收尾", "收尾完成后转手动流程");
    }
    return stop("stopped", step, "taken_over", "人工接管：取消自动续步，转手动流程", "手动四阶段流程可继续");
  }
  if (snapshot.command === "resume") {
    if (!attempt) return stop("stopped", step, "unsupported_operation", "没有可恢复的自动推进记录", "请先创建 attempt");
    const revision = revisionConflict(snapshot, attempt);
    if (revision) return revision;
    if (attempt.state !== "paused") {
      return stop(attempt.state, step, "unsupported_operation", "仅可恢复处于暂停状态的自动推进", "resume 不适用于当前状态");
    }
  }
  if (snapshot.command === "continue" && !attempt) {
    return stop("stopped", step, "unsupported_operation", "没有可续步的自动推进记录", "start 需先创建 attempt");
  }
  if (snapshot.command === "start" && attempt) {
    if (attempt.requestId === snapshot.requestId) {
      return stop(attempt.state, attempt.step, "idempotent_replay", "重复请求：重放已有 attempt，不重复执行或消费", "读取已有 attempt 结果", { idempotent: true });
    }
    if (!TERMINAL_ATTEMPT_STATES.has(attempt.state)) {
      return stop("paused", attempt.step, "job_in_flight", "该循环已有未结束的自动推进 attempt", "等待现有 attempt 结束或人工接管");
    }
    return stop("stopped", attempt.step, "unsupported_operation", "该循环已有历史自动推进，不能直接覆盖启动", "如需新尝试请按新授权流程创建全新 attempt");
  }

  const globalStop = validateContinuation(snapshot, frozen, step);
  if (globalStop) return globalStop;

  if (attempt && snapshot.command === "continue") {
    if (attempt.state === "paused") {
      return stop("paused", step, attempt.reasonCode ?? "evidence_missing", "自动推进已暂停，需人工处理并显式 resume", attempt.nextAction ?? "确认暂停原因后恢复或取消");
    }
    if (attempt.state === "stopping") {
      return stop("stopping", step, attempt.reasonCode ?? "cancelled_by_user", "自动推进正在停止，等待作业收尾", "确认 isInFlight 为假后再解锁");
    }
    if (TERMINAL_ATTEMPT_STATES.has(attempt.state)) {
      if (attempt.state === "awaiting_approval") {
        return stop("awaiting_approval", step, attempt.reasonCode ?? "ready_for_approval", "自动流程已到待审批终点", attempt.nextAction ?? "等待人工审批");
      }
      return stop(attempt.state, step, attempt.reasonCode ?? "unsupported_operation", "自动推进已结束，不能继续", attempt.nextAction);
    }
  }

  if (!STEP_SET.has(step)) {
    return stop("stopped", "analyze", "unsupported_operation", `不支持的自动推进步骤：${String(step)}`, "检查记录版本；未知步骤不得继续执行");
  }
  switch (step) {
    case "analyze":
      return decideAnalyze(snapshot, step);
    case "prepare_suite":
      return decidePrepareSuite(snapshot, step);
    case "validate":
      return decideValidate(snapshot, step);
    case "baseline":
      return decideBaseline(snapshot, step);
    case "quick":
      return decideQuick(snapshot, step);
    case "full":
      return decideFull(snapshot, step);
    case "decide":
      return decideApproval(snapshot, step);
    default:
      return stop("stopped", "analyze", "unsupported_operation", "不支持的自动推进步骤", "检查协议版本");
  }
}

/** Deterministic operation key reused across restart/recovery for one receipt slot. */
export function automationOperationKey(attemptId: string, step: AutomationStep, ordinal: number): string {
  return `${attemptId}:${step}:${ordinal}`;
}
