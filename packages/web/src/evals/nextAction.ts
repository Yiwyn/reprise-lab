import type { EvalCycle, EvalDiagnosis, EvalProposal, EvalSuite, EvolutionRun } from "@reprise-lab/protocol";
import { isPlaceholderEvalCheck } from "@reprise-lab/protocol";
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
  diagnosis: EvalDiagnosis | null;
  suite: EvalSuite | null;
  proposals: EvalProposal[];
  evolutions: EvolutionRun[];
}

export interface NextActionSources {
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
    diagnosis: cycle.diagnosisId ? (sources.diagnoses.find((d) => d.id === cycle.diagnosisId) ?? null) : null,
    suite: cycle.suiteId ? (sources.suites.find((s) => s.id === cycle.suiteId) ?? null) : null,
    proposals: sources.proposals.filter((p) => proposalSet.has(p.id)),
    evolutions: sources.evolutions.filter((e) => evolutionSet.has(e.id)),
  };
}

export function pendingExpectationTaskCount(suite: EvalSuite): number {
  return suite.tasks.filter((task) => (task.expectations ?? []).some((e) => !e.confirmed)).length;
}

export function placeholderCheckTaskCount(suite: EvalSuite): number {
  return suite.tasks.filter((task) => task.checks.every((check) => isPlaceholderEvalCheck(check))).length;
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
  const pendingExpectations = pendingExpectationTaskCount(suite);
  const placeholderOnly = placeholderCheckTaskCount(suite);

  // --- Step 2: confirm / fix evaluation criteria ----------------------------
  if ((pendingExpectations > 0 || placeholderOnly > 0) && (!cycle.baselineRunId || cycle.baselineStale)) {
    if (pendingExpectations === 0) {
      return {
        stage: "tasks",
        kind: "confirm-tasks",
        label: zh.nextActionFixPlaceholder.replace("{n}", String(placeholderOnly)),
        hint: zh.nextActionPlaceholderHint,
        secondary: [],
      };
    }
    return {
      stage: "tasks",
      kind: "confirm-tasks",
      label: zh.nextActionConfirmTasks.replace("{n}", String(pendingExpectations)),
      hint: zh.nextActionConfirmTasksHint,
      secondary: [
        { kind: "run-baseline", label: zh.nextActionSkipConfirmRunBaseline, stage: "tasks" },
      ],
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
