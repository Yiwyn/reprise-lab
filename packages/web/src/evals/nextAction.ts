import type { EvalCycle, EvalDiagnosis, EvalProposal, EvalRun, EvalSuite, EvolutionRun } from "@reprise-lab/protocol";
import { evalCriteriaIssue } from "@reprise-lab/protocol";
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
  | "manual-proposal";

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
  diagnosis: EvalDiagnosis | null;
  suite: EvalSuite | null;
  proposals: EvalProposal[];
  evolutions: EvolutionRun[];
}

export interface NextActionSources {
  runs: EvalRun[];
  diagnoses: EvalDiagnosis[];
  suites: EvalSuite[];
  proposals: EvalProposal[];
  evolutions: EvolutionRun[];
}

/** Build the context for one cycle from the lists already loaded by the Evals page. */
export function buildNextActionContext(cycle: EvalCycle, sources: NextActionSources): NextActionContext {
  const proposalSet = new Set(cycle.proposalIds);
  const evolutionSet = new Set(cycle.evolutionIds);
  return {
    baseline: sources.runs.find(run => run.id === cycle.baselineRunId),
    diagnosis: cycle.diagnosisId ? (sources.diagnoses.find((d) => d.id === cycle.diagnosisId) ?? null) : null,
    suite: cycle.suiteId ? (sources.suites.find((s) => s.id === cycle.suiteId) ?? null) : null,
    proposals: sources.proposals.filter((p) => proposalSet.has(p.id)),
    evolutions: sources.evolutions.filter((e) => evolutionSet.has(e.id)),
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
  if (ctx.proposals.some((p) => p.status === "passed") ||
    ctx.evolutions.some((e) => e.candidates.some((c) => c.feasible && !c.error && !c.proposalId))) {
    return { label: zh.cycleOutcomeDecision, color: "accent" };
  }
  if (ctx.evolutions.some((e) => e.status === "paused")) return { label: zh.cycleOutcomeNeedsReview, color: "warning" };
  if (ctx.suite && evalCriteriaIssue(ctx.suite)) return { label: zh.cycleOutcomeInvalidCriteria, color: "warning" };
  if (ctx.suite && baselineTargetSaturated(ctx.suite, ctx.baseline)) return { label: zh.cycleOutcomeNotReproduced, color: "warning" };
  if (!ctx.suite || !cycle.baselineRunId || cycle.baselineStale) return { label: zh.cycleOutcomeWaiting, color: "default" };
  return { label: zh.cycleOutcomeFixing, color: "warning" };
}

/**
 * Single source of truth for "what is the next useful step" of an improvement cycle.
 * Used by the action bar inside a cycle, the cycle list card and the default stage redirect,
 * so the header, list and stage pages never disagree.
 */
export function getNextAction(cycle: EvalCycle, ctx: NextActionContext): NextAction {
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
  if (pendingExpectations > 0 && (!cycle.baselineRunId || cycle.baselineStale)) {
    return {
      stage: "tasks",
      kind: "confirm-tasks",
      label: zh.nextActionConfirmTasks.replace("{n}", String(pendingExpectations)),
      hint: zh.nextActionConfirmTasksHint,
      secondary: [{ kind: "run-baseline", label: zh.nextActionSkipConfirmRunBaseline, stage: "tasks" }],
    };
  }

  if (!cycle.baselineRunId || cycle.baselineStale) {
    return {
      stage: "tasks",
      kind: "run-baseline",
      label: cycle.baselineStale ? zh.nextActionRerunStaleBaseline : zh.nextActionRunBaseline,
      hint: cycle.baselineStale ? zh.nextActionStaleBaselineHint : zh.nextActionRunBaselineHint,
      secondary: cycle.diagnosisId
        ? [{ kind: "generate-candidate", label: zh.nextActionGenerateCandidate, stage: "evolve" }]
        : [{ kind: "manual-proposal", label: zh.nextActionManualProposal, stage: "approve" }],
    };
  }

  // --- Step 3/4: candidates, approval, post-check ---------------------------
  const passedProposals = proposals.filter((p) => p.status === "passed");
  const feasibleEvolution = evolutions.flatMap((e) =>
    e.candidates.filter((c) => c.feasible && !c.error && !c.proposalId).map((c) => ({ evolution: e, candidate: c })),
  );
  const approvableCount = passedProposals.length + feasibleEvolution.length;
  const hasCandidates = proposals.length > 0 || evolutions.some((e) => e.candidates.length > 0);
  const promoted = Boolean(cycle.promotedProposalId);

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

  if (baselineTargetSaturated(suite, ctx.baseline)) {
    return { stage: "tasks", kind: "confirm-tasks", label: zh.evalsReviewTargets, hint: zh.evalsBaselineSaturated, secondary: [] };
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
