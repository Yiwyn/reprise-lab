import type { AutomationStep, EvalCycle, EvalCycleAutomationView, EvalDiagnosis, EvalProposal, EvalRun, EvalSuite, EvolutionCandidate, EvolutionRun } from "@reprise-lab/protocol";
import { EVAL_GRADING_VERSION, evalCriteriaIssue } from "@reprise-lab/protocol";
import type { CycleStage } from "../components/EvalReport";
import { zh } from "../i18n/zh";

export type NextActionKind =
  | "none"
  | "run-analysis"
  | "create-suite"
  | "confirm-tasks"
  | "run-baseline"
  | "generate-candidate"
  | "review-candidates"
  | "post-check"
  | "view-advice"
  | "import-session"
  | "open-evolve"
  | "manual-proposal"
  | "automation-readonly"
  | "automation-stopping"
  | "automation-running"
  | "automation-paused"
  | "automation-awaiting-approval"
  | "automation-failed";

export interface NextActionOption {
  kind: NextActionKind;
  label: string;
  stage?: CycleStage;
}

export interface NextAction {
  /** Stage the primary action belongs to. */
  stage: CycleStage;
  kind: NextActionKind;
  label: string;
  hint: string;
  secondary: NextActionOption[];
}

export interface NextActionContext {
  baseline?: EvalRun;
  /** The cycle's current recorded-mode working baseline (what the next round compares against). */
  workingBaseline?: EvalRun;
  diagnosis: EvalDiagnosis | null;
  suite: EvalSuite | null;
  proposals: EvalProposal[];
  evolutions: EvolutionRun[];
  /** Why a passed proposal or feasible evolution candidate cannot be approved now, keyed by proposal id or `${evolutionId}#${candidateId}`. */
  approvalIssues?: Record<string, string>;
  /** Server-side single-cycle automation view (GET /api/evals/cycles/:id/automation). */
  automation?: EvalCycleAutomationView | null;
}

export interface NextActionSources {
  runs: EvalRun[];
  diagnoses: EvalDiagnosis[];
  suites: EvalSuite[];
  proposals: EvalProposal[];
  evolutions: EvolutionRun[];
}

export function evolutionApprovalKey(evolutionId: string, candidateId: string): string {
  return `${evolutionId}#${candidateId}`;
}

function staleProposalIssue(cycle: EvalCycle, suite: EvalSuite | null, proposal: EvalProposal, runs: EvalRun[]): string | undefined {
  if (proposal.status !== "passed") return undefined;
  if (!suite) return "任务集不存在，请重新创建任务集";
  const run = proposal.evalRunId ? runs.find((item) => item.id === proposal.evalRunId) : undefined;
  if (!run || run.status !== "completed") return "评测记录缺失，请重新评测候选";
  if (run.gradingVersion !== EVAL_GRADING_VERSION) return "评分规则已更新，请重新评测候选";
  if (run.suiteUpdatedAt !== suite.updatedAt) return "任务集已变更，请重新评测候选";
  if (
    !run.candidate ||
    run.candidate.kind !== proposal.kind ||
    run.candidate.target !== proposal.target ||
    run.candidate.name !== proposal.name ||
    run.candidateContent !== proposal.content
  ) {
    return "评测记录与当前提案内容不一致，请重新评测";
  }
  const baseline = proposal.baselineRunId ? runs.find((item) => item.id === proposal.baselineRunId) : undefined;
  if (!proposal.baselineRunId || !baseline) return "基线记录缺失，请重新评测";
  // Approval compares against the current working baseline of the proposal's own eval mode.
  const mode = baseline.mcpMock ? "baseline_mock" : "recorded";
  if (!cycle.workingBaselineRunIds?.[mode] || cycle.workingBaselineRunIds[mode] !== baseline.id) {
    return "循环基线已更换，请重新评测候选";
  }
  if (cycle.workingBaselineStale?.[mode]) return "基线已过期，请重新评测";
  if (baseline.status !== "completed" || baseline.results.some((result) => result.error)) return "基线已过期（基线运行失败），请重新评测";
  if (baseline.gradingVersion !== EVAL_GRADING_VERSION) return "基线已过期（评分规则已更新），请重新评测";
  if (baseline.suiteUpdatedAt !== suite.updatedAt) return "基线已过期（任务集已变更），请重新评测";
  if (run.environmentDigest !== baseline.environmentDigest) return "评测环境与基线不一致，请重新评测";
  return undefined;
}

function staleEvolutionCandidateIssue(
  cycle: EvalCycle,
  suite: EvalSuite | null,
  evolution: EvolutionRun,
  candidate: EvolutionCandidate,
  runs: EvalRun[],
): string | undefined {
  if (!candidate.feasible || candidate.error || candidate.proposalId) return undefined;
  if (!suite) return "任务集不存在，请重新创建任务集";
  const run = candidate.runId ? runs.find((item) => item.id === candidate.runId) : undefined;
  const baseline = evolution.baselineRunId ? runs.find((item) => item.id === evolution.baselineRunId) : undefined;
  if (!run || !baseline) return "候选或基线评测记录缺失，请重新演化";
  const mode = baseline.mcpMock ? "baseline_mock" : "recorded";
  if (!cycle.workingBaselineRunIds?.[mode] || cycle.workingBaselineRunIds[mode] !== baseline.id) {
    return "循环基线已更换，请重新演化";
  }
  if (cycle.workingBaselineStale?.[mode]) return "基线已过期，请重新演化";
  if (baseline.status !== "completed" || baseline.results.some((result) => result.error)) return "基线已过期（基线运行失败），请重新演化";
  if (baseline.gradingVersion !== EVAL_GRADING_VERSION) return "基线已过期（评分规则已更新），请重新演化";
  if (baseline.suiteUpdatedAt !== suite.updatedAt) return "基线已过期（任务集已变更），请重新演化";
  if (run.environmentDigest !== baseline.environmentDigest) return "评测环境与基线不一致，请重新演化";
  return undefined;
}

/** Fallback staleness detection from loaded lists; the cycle report supplies the authoritative map. */
function deriveApprovalIssues(
  cycle: EvalCycle,
  suite: EvalSuite | null,
  proposals: EvalProposal[],
  evolutions: EvolutionRun[],
  runs: EvalRun[],
): Record<string, string> {
  const issues: Record<string, string> = {};
  for (const proposal of proposals) {
    const issue = staleProposalIssue(cycle, suite, proposal, runs);
    if (issue) issues[proposal.id] = issue;
  }
  for (const evolution of evolutions) {
    for (const candidate of evolution.candidates) {
      const issue = staleEvolutionCandidateIssue(cycle, suite, evolution, candidate, runs);
      if (issue) issues[evolutionApprovalKey(evolution.id, candidate.id)] = issue;
    }
  }
  return issues;
}

/** Build the context for one cycle from the lists already loaded by the Evals page. */
export function buildNextActionContext(
  cycle: EvalCycle,
  sources: NextActionSources,
  approvalIssues?: Record<string, string>,
  automation?: EvalCycleAutomationView | null,
): NextActionContext {
  const proposalSet = new Set(cycle.proposalIds);
  const evolutionSet = new Set(cycle.evolutionIds);
  const proposals = sources.proposals.filter((p) => proposalSet.has(p.id));
  const evolutions = sources.evolutions.filter((e) => evolutionSet.has(e.id));
  const suite = cycle.suiteId ? (sources.suites.find((s) => s.id === cycle.suiteId) ?? null) : null;
  const issues = approvalIssues ?? deriveApprovalIssues(cycle, suite, proposals, evolutions, sources.runs);
  return {
    baseline: sources.runs.find(run => run.id === cycle.baselineRunId),
    workingBaseline: sources.runs.find(run => run.id === cycle.workingBaselineRunIds?.recorded),
    diagnosis: cycle.diagnosisId ? (sources.diagnoses.find((d) => d.id === cycle.diagnosisId) ?? null) : null,
    suite,
    proposals,
    evolutions,
    ...(Object.keys(issues).length > 0 ? { approvalIssues: issues } : {}),
    ...(automation ? { automation } : {}),
  };
}

export function pendingExpectationTaskCount(suite: EvalSuite): number {
  return suite.tasks.filter((task) => (task.expectations ?? []).some((e) => !e.confirmed)).length;
}

export function baselineTargetSaturated(suite: EvalSuite, baseline?: EvalRun): boolean {
  if (!baseline || baseline.status !== "completed" || baseline.suiteUpdatedAt !== suite.updatedAt || baseline.results.some(result => result.error)) return false;
  const targets = suite.tasks.filter(task => task.split === "target" && task.rootCause !== "mcp");
  return targets.length > 0 && targets.every(task => baseline.results.some(result => result.taskId === task.id && result.score === 1));
}

/** True when the cycle has a usable (present, current and not stale) working baseline for a mode. */
export function hasWorkingBaseline(cycle: EvalCycle, mode: "recorded" | "baseline_mock" = "recorded"): boolean {
  return Boolean(cycle.workingBaselineRunIds?.[mode]) && cycle.workingBaselineStale?.[mode] === false;
}

export interface CycleOutcome {
  label: string;
  color: "success" | "warning" | "danger" | "default" | "accent";
}

/** Product language for a cycle: reproduce → fix → decide → released, or an explicit stop reason. */
export function cycleOutcome(cycle: EvalCycle, ctx: NextActionContext): CycleOutcome {
  if (cycle.status === "archived") return { label: zh.cycleStatusArchived, color: "default" };
  if (cycle.status === "abandoned") return { label: zh.cycleStatusAbandoned, color: "danger" };
  if (cycle.status === "promoted") return { label: zh.cycleStatusPromoted, color: "success" };
  if (cycle.status === "analyzing" || ctx.evolutions.some((e) => e.status === "queued" || e.status === "running")) {
    return { label: zh.cycleOutcomeFixing, color: "warning" };
  }
  const approvalIssues = ctx.approvalIssues ?? {};
  const approvableProposal = ctx.proposals.some((p) => p.status === "passed" && !approvalIssues[p.id]);
  const approvableEvolution = ctx.evolutions.some((e) =>
    e.candidates.some((c) => c.feasible && !c.error && !c.proposalId && !approvalIssues[evolutionApprovalKey(e.id, c.id)]),
  );
  if (approvableProposal || approvableEvolution) return { label: zh.cycleOutcomeDecision, color: "accent" };
  const staleApproval = ctx.proposals.some((p) => p.status === "passed" && approvalIssues[p.id])
    || ctx.evolutions.some((e) =>
      e.candidates.some((c) => c.feasible && !c.error && !c.proposalId && approvalIssues[evolutionApprovalKey(e.id, c.id)]),
    );
  if (staleApproval) return { label: zh.cycleOutcomeNeedsReevaluate, color: "warning" };
  if (ctx.evolutions.some((e) => e.status === "paused")) return { label: zh.cycleOutcomeNeedsReview, color: "warning" };
  if (ctx.suite && evalCriteriaIssue(ctx.suite)) return { label: zh.cycleOutcomeInvalidCriteria, color: "warning" };
  if (ctx.suite && baselineTargetSaturated(ctx.suite, ctx.workingBaseline ?? ctx.baseline)) return { label: zh.cycleOutcomeNotReproduced, color: "warning" };
  if (!ctx.suite || !hasWorkingBaseline(cycle, "recorded")) return { label: zh.cycleOutcomeWaiting, color: "default" };
  return { label: zh.cycleOutcomeFixing, color: "warning" };
}

export function automationStepLabel(step: AutomationStep): string {
  switch (step) {
    case "analyze":
      return zh.automationStepAnalyze;
    case "prepare_suite":
      return zh.automationStepPrepareSuite;
    case "validate":
      return zh.automationStepValidate;
    case "baseline":
      return zh.automationStepBaseline;
    case "quick":
      return zh.automationStepQuick;
    case "full":
      return zh.automationStepFull;
    case "decide":
      return zh.automationStepDecide;
  }
}

export function automationStepStage(step: AutomationStep | null | undefined): CycleStage {
  switch (step) {
    case "analyze":
      return "analyze";
    case "prepare_suite":
    case "validate":
    case "baseline":
      return "tasks";
    case "quick":
    case "full":
      return "evolve";
    case "decide":
      return "approve";
    default:
      return "analyze";
  }
}

/** Product-language summary of the automation state; keeps stop reasons truthful (timeout != 0 score). */
export function automationSummaryText(view: EvalCycleAutomationView): string {
  const attempt = view.attempt;
  if (!attempt) return "";
  const reason = attempt.reasonCode;
  if (attempt.state === "paused") {
    if (reason === "budget_exhausted" && attempt.usage.usageUnknown) return zh.automationExampleUsageUnknown;
    if (reason === "model_timeout") return zh.automationExampleTimeout;
    const detail = (attempt.nextAction ?? view.nextAction ?? "").replace(/[。.]+$/, "");
    const noCandidate = attempt.proposalId ? "" : zh.automationNoCandidateSuffix;
    return `${zh.automationPausedPrefix}${detail || zh.automationStatusPaused}。${noCandidate}${zh.automationFixHint}`;
  }
  if (attempt.state === "stopped" && reason === "quality_failure") return zh.automationExampleQualityFailure;
  if (reason === "budget_exhausted" && attempt.usage.usageUnknown) return zh.automationExampleUsageUnknown;
  if (attempt.state === "awaiting_approval") return zh.automationAwaitingHint;
  if (attempt.state === "stopping") return zh.automationStoppingHint;
  if (attempt.state === "running" || attempt.state === "queued") {
    return view.nextAction ?? zh.nextActionAutomationRunningHint;
  }
  if (attempt.state === "failed") return attempt.nextAction ?? view.nextAction ?? zh.nextActionAutomationFailedHint;
  return attempt.nextAction ?? view.nextAction ?? "";
}

function automationPriorityAction(cycle: EvalCycle, view: EvalCycleAutomationView): NextAction | null {
  const attempt = view.attempt;
  if (!attempt) return null;
  const stage = automationStepStage(view.step ?? attempt.step);
  const summary = automationSummaryText(view);
  if (cycle.status === "archived" || cycle.status === "abandoned") {
    if (attempt.state === "stopping" || attempt.state === "running" || attempt.state === "queued" || attempt.state === "paused") {
      return {
        stage,
        kind: "automation-readonly",
        label: zh.automationReadOnlyLabel,
        hint: zh.nextActionAutomationReadOnlyHint,
        secondary: [],
      };
    }
    return null;
  }
  if (attempt.state === "stopping") {
    return { stage, kind: "automation-stopping", label: zh.automationStoppingLabel, hint: summary, secondary: [] };
  }
  if (attempt.state === "running" || attempt.state === "queued") {
    return {
      stage,
      kind: "automation-running",
      label: zh.automationRunningLabel.replace("{step}", automationStepLabel(attempt.step)),
      hint: summary || zh.nextActionAutomationRunningHint,
      secondary: [],
    };
  }
  if (attempt.state === "paused") {
    return {
      stage,
      kind: "automation-paused",
      label: zh.automationPausedLabel,
      hint: summary || zh.nextActionAutomationPausedHint,
      secondary: [],
    };
  }
  if (attempt.state === "awaiting_approval") {
    return {
      stage: "approve",
      kind: "automation-awaiting-approval",
      label: zh.automationDecisionLabel,
      hint: summary || zh.nextActionAutomationAwaitingHint,
      secondary: [],
    };
  }
  if (attempt.state === "failed") {
    return {
      stage,
      kind: "automation-failed",
      label: zh.automationFailedLabel,
      hint: summary || zh.nextActionAutomationFailedHint,
      secondary: [],
    };
  }
  return null;
}

/**
 * Single source of truth for "what is the next useful step" of an improvement cycle.
 * Used by the action bar inside a cycle, the cycle list card and the default stage redirect,
 * so the header, list and stage pages never disagree. When server-side automation exists,
 * priority is: read-only/takeover cleanup → running → blocked/paused → awaiting decision → manual.
 */
export function getNextAction(cycle: EvalCycle, ctx: NextActionContext): NextAction {
  const automation = ctx.automation ?? null;
  if (automation?.attempt) {
    const priority = automationPriorityAction(cycle, automation);
    if (priority) return priority;
  }
  const manual = getManualNextAction(cycle, ctx);
  if (automation?.attempt && (automation.state === "stopped" || automation.state === "cancelled")) {
    const summary = automationSummaryText(automation);
    if (summary) return { ...manual, hint: manual.hint ? `${summary} ${manual.hint}` : summary };
  }
  return manual;
}

function getManualNextAction(cycle: EvalCycle, ctx: NextActionContext): NextAction {
  if (cycle.status === "archived" || cycle.status === "abandoned") {
    return {
      stage: cycle.suiteId ? "tasks" : "analyze",
      kind: "none",
      label: zh.cycleReopen,
      hint: zh.cycleTerminalBanner,
      secondary: [],
    };
  }

  if (cycle.status === "analyzing") {
    return {
      stage: "analyze",
      kind: "none",
      label: zh.cycleStatusAnalyzing,
      hint: zh.cycleAnalysisRunning,
      secondary: [],
    };
  }

  const proposals = ctx.proposals;
  const evolutions = ctx.evolutions;
  const activeEvolution = evolutions.find((e) => e.status === "queued" || e.status === "running");
  if (activeEvolution) {
    return {
      stage: "evolve",
      kind: "none",
      label: zh.cycleStatusEvolving,
      hint: zh.nextActionEvolvingHint,
      secondary: [{ kind: "open-evolve", label: zh.nextActionViewEvolution, stage: "evolve" }],
    };
  }

  // --- Step 1: no task suite yet -------------------------------------------
  if (!cycle.suiteId) {
    if (!cycle.diagnosisId) {
      return {
        stage: "analyze",
        kind: "run-analysis",
        label: zh.nextActionRunAnalysis,
        hint: zh.nextActionRunAnalysisHint,
        secondary: [{ kind: "import-session", label: zh.nextActionImportSession, stage: "analyze" }],
      };
    }
    const drafts = ctx.diagnosis?.taskDrafts ?? [];
    const adviceCount = ctx.diagnosis?.adviceIds?.length ?? 0;
    if (drafts.length > 0) {
      return {
        stage: "analyze",
        kind: "create-suite",
        label: zh.nextActionCreateSuite.replace("{n}", String(drafts.length)),
        hint: zh.nextActionCreateSuiteHint,
        secondary: adviceCount > 0
          ? [{ kind: "view-advice", label: zh.nextActionViewAdvice.replace("{n}", String(adviceCount)), stage: "analyze" }]
          : [{ kind: "import-session", label: zh.nextActionImportSession, stage: "analyze" }],
      };
    }
    if (adviceCount > 0) {
      return {
        stage: "analyze",
        kind: "view-advice",
        label: zh.nextActionViewAdvice.replace("{n}", String(adviceCount)),
        hint: zh.nextActionMcpOnlyHint,
        secondary: [{ kind: "import-session", label: zh.nextActionImportSession, stage: "analyze" }],
      };
    }
    return {
      stage: "analyze",
      kind: "import-session",
      label: zh.nextActionImportSession,
      hint: zh.nextActionNoDraftsHint,
      secondary: [{ kind: "run-analysis", label: zh.cycleAnalysisRestart, stage: "analyze" }],
    };
  }

  // --- Suite missing (deleted externally) ----------------------------------
  if (!ctx.suite) {
    return {
      stage: "analyze",
      kind: "none",
      label: zh.nextActionSuiteMissing,
      hint: zh.nextActionSuiteMissingHint,
      secondary: [],
    };
  }

  const suite = ctx.suite;
  const criteriaIssue = evalCriteriaIssue(suite);
  if (criteriaIssue) {
    return {
      stage: "tasks",
      kind: "confirm-tasks",
      label: zh.evalsReviewCriteria,
      hint: criteriaIssue,
      secondary: [],
    };
  }
  const pendingExpectations = pendingExpectationTaskCount(suite);
  const promoted = Boolean(cycle.promotedProposalId);
  // After promotion the default report baseline stays pinned; next-round baselines are
  // established on demand, so a promoted cycle never loops on "rerun baseline".
  const needsBaseline = !promoted && !hasWorkingBaseline(cycle, "recorded");
  if (pendingExpectations > 0 && needsBaseline) {
    return {
      stage: "tasks",
      kind: "confirm-tasks",
      label: zh.nextActionConfirmTasks.replace("{n}", String(pendingExpectations)),
      hint: zh.nextActionConfirmTasksHint,
      secondary: [{ kind: "run-baseline", label: zh.nextActionSkipConfirmRunBaseline, stage: "tasks" }],
    };
  }

  if (needsBaseline) {
    const hadBaseline = Boolean(cycle.workingBaselineRunIds?.recorded);
    return {
      stage: "tasks",
      kind: "run-baseline",
      label: hadBaseline ? zh.nextActionRerunStaleBaseline : zh.nextActionRunBaseline,
      hint: hadBaseline ? zh.nextActionStaleBaselineHint : zh.nextActionRunBaselineHint,
      secondary: cycle.diagnosisId
        ? [{ kind: "generate-candidate", label: zh.nextActionGenerateCandidate, stage: "evolve" }]
        : [{ kind: "manual-proposal", label: zh.nextActionManualProposal, stage: "approve" }],
    };
  }

  // --- Step 3/4: candidates, approval, post-check ---------------------------
  const approvalIssues = ctx.approvalIssues ?? {};
  const passedProposals = proposals.filter((p) => p.status === "passed" && !approvalIssues[p.id]);
  const feasibleEvolution = evolutions.flatMap((e) =>
    e.candidates
      .filter((c) => c.feasible && !c.error && !c.proposalId && !approvalIssues[evolutionApprovalKey(e.id, c.id)])
      .map((c) => ({ evolution: e, candidate: c })),
  );
  const staleApprovalReasons = [
    ...proposals.filter((p) => p.status === "passed" && approvalIssues[p.id]).map((p) => approvalIssues[p.id]!),
    ...evolutions.flatMap((e) => e.candidates
      .filter((c) => c.feasible && !c.error && !c.proposalId && approvalIssues[evolutionApprovalKey(e.id, c.id)])
      .map((c) => approvalIssues[evolutionApprovalKey(e.id, c.id)]!)),
  ];
  const approvableCount = passedProposals.length + feasibleEvolution.length;
  const hasCandidates = proposals.length > 0 || evolutions.some((e) => e.candidates.length > 0);

  if (approvableCount > 0) {
    return {
      stage: "approve",
      kind: "review-candidates",
      label: zh.nextActionReviewCandidates.replace("{n}", String(approvableCount)),
      hint: zh.nextActionReviewCandidatesHint,
      secondary: cycle.diagnosisId
        ? [{ kind: "open-evolve", label: zh.nextActionOpenEvolve, stage: "evolve" }]
        : [],
    };
  }

  if (promoted) {
    if (!cycle.postPromotionRunId) {
      return {
        stage: "approve",
        kind: "post-check",
        label: zh.nextActionRunPostCheck,
        hint: zh.nextActionRunPostCheckHint,
        secondary: [{ kind: "review-candidates", label: zh.nextActionViewCandidates, stage: "approve" }],
      };
    }
    return {
      stage: "approve",
      kind: "review-candidates",
      label: zh.nextActionViewPostCheck,
      hint: zh.nextActionViewPostCheckHint,
      secondary: cycle.diagnosisId
        ? [{ kind: "generate-candidate", label: zh.nextActionGenerateCandidate, stage: "evolve" }]
        : [],
    };
  }

  if (baselineTargetSaturated(suite, ctx.workingBaseline ?? ctx.baseline)) {
    return { stage: "tasks", kind: "confirm-tasks", label: zh.evalsReviewTargets, hint: zh.evalsBaselineSaturated, secondary: [] };
  }

  if (staleApprovalReasons.length > 0) {
    return {
      stage: "approve",
      kind: "review-candidates",
      label: zh.nextActionReevaluateCandidates,
      hint: zh.nextActionReevaluateCandidatesHint.replace("{reason}", staleApprovalReasons[0]!),
      secondary: [],
    };
  }

  if (hasCandidates) {
    return {
      stage: "approve",
      kind: "review-candidates",
      label: zh.nextActionAdjustCandidates,
      hint: zh.nextActionAdjustCandidatesHint,
      secondary: cycle.diagnosisId
        ? [
            { kind: "generate-candidate", label: zh.nextActionGenerateCandidate, stage: "evolve" },
            { kind: "open-evolve", label: zh.nextActionOpenEvolve, stage: "evolve" },
          ]
        : [{ kind: "manual-proposal", label: zh.nextActionManualProposal, stage: "approve" }],
    };
  }

  // Baseline done, no candidates yet.
  if (cycle.diagnosisId) {
    return {
      stage: "evolve",
      kind: "generate-candidate",
      label: zh.nextActionGenerateCandidate,
      hint: zh.nextActionGenerateCandidateHint,
      secondary: [
        { kind: "open-evolve", label: zh.nextActionOpenEvolve, stage: "evolve" },
        { kind: "manual-proposal", label: zh.nextActionManualProposal, stage: "approve" },
      ],
    };
  }
  return {
    stage: "analyze",
    kind: "run-analysis",
    label: zh.nextActionRunAnalysis,
    hint: zh.nextActionNoDiagnosisWithSuiteHint,
    secondary: [{ kind: "manual-proposal", label: zh.nextActionManualProposal, stage: "approve" }],
  };
}
