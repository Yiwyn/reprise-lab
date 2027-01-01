import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { RefreshCw } from "lucide-react";
import type {
    EvalAdvice,
    EvalAdviceLayer,
    EvalAdviceStatus,
    EvalCandidateKind,
    EvalCandidateTarget,
    EvalCheck,
    EvalContextMessage,
    EvalCycle,
    EvalCycleAutomationView,
    EvalCycleReport,
    EvalDiagnosis,
    EvalExample,
    EvalJob,
    EvalJobKind,
    EvalProposal,
    EvalProposalStatus,
    EvalReportCandidate,
    EvalRun,
    EvalRunStatus,
    EvalSuite,
    EvalTask,
    EvalTaskExpectation,
    EvalTaskRootCause,
    EvalTaskSplit,
    ConfirmEvalTaskExpectationsInput,
    EvolutionCandidate,
    EvolutionRun,
    EvolutionSeedCandidate,
    EvolutionStagePhase,
    Scenario,
    SessionSummary,
    UpdateEvalProposalInput,
} from "@reprise-lab/protocol";
import { EvalStructuredOutputCheckSchema, EvalToolSucceededCheckSchema, describeEvalCheck, evalCalibrationIssue, evaluateCheck, evalCriteriaIssue, dropPlaceholderEvalChecks, isPlaceholderEvalCheck } from "@reprise-lab/protocol";
import { api } from "../api";
import { EvalsLayout, cycleStepperItems } from "../components/EvalsLayout";
import {
    ApproveConfirmDialog,
    CandidateDetailDrawer,
    CandidateWorkbench,
    targetOptionLabel,
    type CandidateHandlers,
} from "../components/EvalCandidates";
import {
    BaselineMetricsPanel,
    ComparisonTable,
    CycleTimeline,
    ParetoPanel,
    PostCheckPanel,
    ReportIssuesPanel,
    cycleStatusColor,
    cycleStatusLabel,
    fmtScore,
    type CycleStage,
} from "../components/EvalReport";
import { AlertBox, CheckboxField, SelectField } from "../components/ui";
import { EvalAutomationPanel } from "../components/EvalAutomationPanel";
import { EvalIssuesPanel } from "../components/EvalIssuesPanel";
import { baselineTargetSaturated, buildNextActionContext, cycleOutcome, getNextAction, type NextActionKind } from "../evals/nextAction";
import { isReportBaselineOption } from "../evals/report";
import {
    evalJobBusyKey,
    evalJobKindLabel,
    evalJobNotice,
    evalJobStatusColor,
    evalJobStatusLabel,
    isTerminalEvalJob,
    jobProgressPercent,
} from "../evals/jobs";
import { zh } from "../i18n/zh";
type SessionPreview = { turns: number; lastUserText: string };

function sessionPreviewKey(scenarioId: string, sessionId: string): string {
    return `${scenarioId}:${sessionId}`;
}

const EMPTY_IMPORT_FORM: ImportFormState = {
    scenarioId: "",
    sessionId: "",
    suiteId: "",
    name: "",
    checksText: "",
    includeAllTurns: false,
    turnFrom: "",
    turnTo: "",
    problematic: false,
    problemNote: "",
};
interface ImportFormState {
    scenarioId: string;
    sessionId: string;
    suiteId: string;
    name: string;
    checksText: string;
    includeAllTurns: boolean;
    turnFrom: string;
    turnTo: string;
    problematic: boolean;
    problemNote: string;
}
function sanitizeSuiteIdPart(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
}
function suggestImportFields(scenarioId: string, sessionId: string, scenarios: Scenario[], sessions: SessionSummary[]): {
    suiteId: string;
    name: string;
} {
    const scenario = scenarios.find((s) => s.id === scenarioId);
    const session = sessions.find((s) => s.id === sessionId);
    const shortSession = sanitizeSuiteIdPart(sessionId).slice(0, 8);
    const suiteId = scenarioId && shortSession ? `rsi-${scenarioId}-${shortSession}`.slice(0, 60) : "";
    const sessionLabel = session?.title?.trim() || (sessionId ? `会话 ${sessionId.slice(0, 8)}` : "会话记录");
    const name = scenario ? `${scenario.name} · ${sessionLabel}`.slice(0, 100) : "";
    return { suiteId, name };
}
function checkLabel(check: EvalCheck): string {
    return describeEvalCheck(check);
}
function candidateTargetLabel(target: EvalCandidateTarget | undefined, kind: EvalCandidateKind, scenarioId: string | null | undefined): string {
    const resolved = target ?? (scenarioId ? (kind === "skill" ? "scenario_skill" : "scenario_prompt") : (kind === "skill" ? "global_skill" : "global_prompt"));
    switch (resolved) {
        case "scenario_skill":
            return zh.evalsTargetScenarioSkill;
        case "scenario_prompt":
            return zh.evalsTargetScenarioPrompt;
        case "scenario_system_prompt":
            return zh.evalsTargetScenarioSystemPrompt;
        case "global_skill":
            return zh.evalsTargetGlobalSkill;
        case "global_prompt":
            return zh.evalsTargetGlobalPrompt;
    }
}
function splitLabel(split: EvalTaskSplit): string {
    switch (split) {
        case "target":
            return zh.evalsSplitTarget;
        case "regression":
            return zh.evalsSplitRegression;
        case "holdout":
            return zh.evalsSplitHoldout;
    }
}
function rootCauseLabel(rootCause: EvalTaskRootCause): string {
    switch (rootCause) {
        case "skill":
            return zh.evalsRootCauseSkill;
        case "prompt":
            return zh.evalsRootCausePrompt;
        case "mcp":
            return zh.evalsRootCauseMcp;
        case "mixed":
            return zh.evalsRootCauseMixed;
        case "unactionable":
            return zh.evalsRootCauseUnactionable;
    }
}
function replaySourceLabel(source: "session_recorded" | "baseline"): string {
    return source === "baseline" ? zh.evalsReplaySourceBaseline : zh.evalsReplaySourceRecorded;
}
function expectationsSummary(expectations: EvalTaskExpectation[] | undefined): string | null {
    if (!expectations || expectations.length === 0)
        return null;
    return expectations.some((e) => !e.confirmed) ? zh.evalsExpectationsPending : zh.evalsExpectationsConfirmed;
}
function contextSummary(context: EvalContextMessage[] | undefined): string | null {
    if (!context || context.length === 0)
        return null;
    return `${zh.evalsTaskContextPrefix} ${context.length} ${zh.evalsTaskContextSuffix}`;
}
function adviceLayerLabel(layer: EvalAdviceLayer): string {
    switch (layer) {
        case "scenario":
            return zh.evalsAdviceLayerScenario;
        case "server":
            return zh.evalsAdviceLayerServer;
        case "tool":
            return zh.evalsAdviceLayerTool;
        case "permission":
            return zh.evalsAdviceLayerPermission;
    }
}
function adviceStatusLabel(status: EvalAdviceStatus): string {
    switch (status) {
        case "accepted":
            return zh.evalsAdviceStatusAccepted;
        case "dismissed":
            return zh.evalsAdviceStatusDismissed;
        case "applied":
            return zh.evalsAdviceStatusApplied;
        default:
            return zh.evalsAdviceStatusOpen;
    }
}
function adviceStatusColor(status: EvalAdviceStatus): "success" | "danger" | "warning" | "default" | "accent" {
    switch (status) {
        case "accepted":
            return "accent";
        case "applied":
            return "success";
        case "dismissed":
            return "default";
        default:
            return "warning";
    }
}
function adviceCanApply(item: EvalAdvice): boolean {
    if (item.layer !== "scenario" || item.status === "applied" || item.status === "dismissed")
        return false;
    const patch = item.configPatch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch))
        return false;
    const keys = Object.keys(patch as Record<string, unknown>);
    return keys.length > 0 && keys.every((key) => key === "mcpServers" || key === "permissions");
}
function replayEntrySummary(entry: { tool: string; args?: unknown; result: string }): string {
    const args = entry.args === undefined ? "" : ` ${JSON.stringify(entry.args)}`;
    const result = entry.result.length > 100 ? `${entry.result.slice(0, 100)}…` : entry.result;
    return `${entry.tool}${args} → ${result}`;
}
function replayKeyFor(suiteId: string, taskId: string): string {
    return `${suiteId}:${taskId}`;
}
function runLabel(run: EvalRun): string {
    if (!run.candidate)
        return zh.evalsRunBaselineLabel;
    const kind = run.candidate.kind === "skill" ? zh.evalsRunSkillLabel : zh.evalsRunPromptLabel;
    const target = run.candidate.target ? `（${candidateTargetLabel(run.candidate.target, run.candidate.kind, run.scenarioId)}）` : "";
    return `${kind}：${run.candidate.name}${target}`;
}
function runStatusLabel(status: EvalRunStatus): string {
    return status === "completed" ? zh.evalsRunStatusCompleted : status === "failed" ? zh.evalsRunStatusFailed : zh.evalsRunStatusRunning;
}
function runStatusColor(status: EvalRunStatus): "success" | "danger" | "warning" {
    if (status === "completed")
        return "success";
    if (status === "failed")
        return "danger";
    return "warning";
}
function proposalStatusLabel(status: EvalProposalStatus): string {
    switch (status) {
        case "passed":
            return zh.evalsProposalStatusPassed;
        case "failed":
            return zh.evalsProposalStatusFailed;
        case "checks_failed":
            return zh.evalsProposalStatusChecksFailed;
        case "promoted":
            return zh.evalsProposalStatusPromoted;
        case "rejected":
            return zh.evalsProposalStatusRejected;
        default:
            return zh.evalsProposalStatusDraft;
    }
}
function proposalStatusColor(status: EvalProposalStatus): "success" | "danger" | "warning" | "default" {
    switch (status) {
        case "passed":
            return "success";
        case "failed":
        case "checks_failed":
            return "danger";
        case "promoted":
            return "success";
        case "rejected":
            return "default";
        default:
            return "warning";
    }
}
function evolutionStatusLabel(status: EvolutionRun["status"]): string {
    switch (status) {
        case "queued":
            return zh.evalsEvolutionStatusQueued;
        case "running":
            return zh.evalsEvolutionStatusRunning;
        case "completed":
            return zh.evalsEvolutionStatusCompleted;
        case "paused":
            return zh.evalsEvolutionStatusPaused;
        case "failed":
            return zh.evalsEvolutionStatusFailed;
        case "cancelled":
            return zh.evalsEvolutionStatusCancelled;
    }
}
function evolutionStatusColor(status: EvolutionRun["status"]): "success" | "danger" | "warning" | "default" {
    if (status === "completed")
        return "success";
    if (status === "failed")
        return "danger";
    if (status === "running" || status === "queued" || status === "paused")
        return "warning";
    return "default";
}
function evolutionOriginLabel(origin: EvolutionCandidate["origin"]): string {
    switch (origin) {
        case "seed":
            return zh.evalsEvolutionOriginSeed;
        case "analysis":
            return zh.evalsEvolutionOriginAnalysis;
        case "merge":
            return zh.evalsEvolutionOriginMerge;
        default:
            return zh.evalsEvolutionOriginReflection;
    }
}
function evolutionPhaseLabel(phase: EvolutionStagePhase): string {
    switch (phase) {
        case "baseline":
            return zh.evalsEvolutionStageBaseline;
        case "seed":
            return zh.evalsEvolutionStageSeed;
        case "reflection":
            return zh.evalsEvolutionStageReflection;
        case "evaluation":
            return zh.evalsEvolutionStageEvaluation;
        default:
            return zh.evalsEvolutionStageFinalizing;
    }
}
function evolutionEventItems(events: NonNullable<EvolutionRun["events"]>, limit?: number) {
    const list = [...events].reverse();
    const shown = limit !== undefined ? list.slice(0, limit) : list;
    return shown.map((event) => (
        <li key={event.id} data-testid="evolution-event" className="flex gap-1.5">
            <span className="shrink-0 font-mono text-muted">{new Date(event.ts).toLocaleTimeString()}</span>
            <span className="shrink-0 text-muted">{evolutionPhaseLabel(event.phase)}</span>
            <span className="break-words text-foreground">{event.message}</span>
        </li>
    ));
}
function diagnosisStageLabel(phase: NonNullable<EvalDiagnosis["generationStage"]>["phase"]): string {
    switch (phase) {
        case "baseline":
            return zh.evalsEvolutionStageBaseline;
        case "reflection":
            return zh.evalsEvolutionStageReflection;
        default:
            return zh.evalsEvolutionStageEvaluation;
    }
}

interface ProposalFormState {
    kind: EvalCandidateKind;
    target: string;
    name: string;
    content: string;
    rationale: string;
}
const EMPTY_FORM: ProposalFormState = { kind: "skill", target: "global_skill", name: "", content: "", rationale: "" };
function allowedCandidateTargets(kind: EvalCandidateKind, scenarioBound: boolean): EvalCandidateTarget[] {
    if (kind === "skill")
        return [scenarioBound ? "scenario_skill" : "global_skill"];
    return scenarioBound ? ["scenario_prompt", "scenario_system_prompt"] : ["global_prompt"];
}
type EvalsView = "cycles" | "issues" | "runs" | "diagnoses" | "workspace";
const STAGE_LABEL: Record<CycleStage, string> = {
    analyze: zh.evalsStepAnalyze,
    tasks: zh.evalsStepTasks,
    evolve: zh.evalsStepEvolve,
    approve: zh.evalsStepApprove,
};
function isCycleStage(value: string | undefined): value is CycleStage {
    return value === "analyze" || value === "tasks" || value === "evolve" || value === "approve";
}
function parseEvalsPath(pathname: string): { view: EvalsView; cycleId: string; stage: CycleStage | null } {
    const segs = pathname.split("/").filter(Boolean);
    if (segs[1] === "issues")
        return { view: "issues", cycleId: "", stage: null };
    if (segs[1] === "runs")
        return { view: "runs", cycleId: "", stage: null };
    if (segs[1] === "diagnoses")
        return { view: "diagnoses", cycleId: "", stage: null };
    if (segs[1] === "cycles" && segs[2]) {
        let cycleId = segs[2];
        try {
            cycleId = decodeURIComponent(segs[2]);
        }
        catch {
            // keep raw segment
        }
        return { view: "workspace", cycleId, stage: isCycleStage(segs[3]) ? segs[3] : null };
    }
    return { view: "cycles", cycleId: "", stage: null };
}

type CheckDraft = EvalCheck & { argsText?: string; structuredText?: string };

type CalibrationDraft = {
    positiveText: string;
    negativeText: string;
    positiveToolCalls: EvalExample["toolCalls"];
    negativeToolCalls: EvalExample["toolCalls"];
};

/** Preview calibration witnesses with the same protocol check logic used by the runtime; never executes sample commands. */
function previewCalibration(checks: CheckDraft[], draft: CalibrationDraft) {
    const clean = dropPlaceholderEvalChecks(checks);
    const positive: EvalExample = { finalText: draft.positiveText, toolCalls: draft.positiveToolCalls };
    const negative: EvalExample = { finalText: draft.negativeText, toolCalls: draft.negativeToolCalls };
    const evaluate = (sample: EvalExample) => clean.map((check) => ({
        check,
        ...evaluateCheck(check, sample.finalText, sample.toolCalls),
    }));
    const positiveResults = evaluate(positive);
    const negativeResults = evaluate(negative);
    return {
        issue: clean.length ? evalCalibrationIssue({ checks: clean, calibration: { positive, negative } }) : undefined,
        positivePassed: clean.length > 0 && positiveResults.every((result) => result.passed),
        negativePassed: clean.length > 0 && negativeResults.every((result) => result.passed),
        positiveFailed: positiveResults.filter((result) => !result.passed),
        negativePassedChecks: negativeResults.filter((result) => result.passed),
        hasChecks: clean.length > 0,
    };
}

const CHECK_TYPE_OPTIONS: EvalCheck["type"][] = [
    "contains",
    "not_contains",
    "regex",
    "tool_succeeded",
    "tool_called",
    "tool_not_called",
    "structured_output",
];

function checkTypeLabel(type: EvalCheck["type"]): string {
    switch (type) {
        case "contains":
            return zh.taskCheckTypeContains;
        case "not_contains":
            return zh.taskCheckTypeNotContains;
        case "regex":
            return zh.taskCheckTypeRegex;
        case "tool_succeeded":
            return zh.taskCheckTypeToolSucceeded;
        case "tool_called":
            return zh.taskCheckTypeToolCalled;
        case "tool_not_called":
            return zh.taskCheckTypeToolNotCalled;
        case "structured_output":
            return zh.taskCheckTypeStructured;
    }
}

function structuredCheckSource(check: Extract<EvalCheck, { type: "structured_output" }>): string {
    return JSON.stringify({
        version: check.version,
        assertions: check.assertions,
        ...(check.reviewTriggers ? { reviewTriggers: check.reviewTriggers } : {}),
    }, null, 2);
}

function checkTextValue(check: CheckDraft): string {
    switch (check.type) {
        case "contains":
        case "not_contains":
            return check.value;
        case "regex":
            return check.pattern;
        case "structured_output":
            return check.structuredText ?? structuredCheckSource(check);
        default:
            return check.name;
    }
}

function checkFlagsValue(check: EvalCheck): string {
    return check.type === "regex" ? (check.flags ?? "") : "";
}

function withCheckText(check: CheckDraft, text: string): CheckDraft {
    switch (check.type) {
        case "contains":
        case "not_contains":
            return { ...check, value: text };
        case "regex":
            return { ...check, pattern: text };
        case "structured_output":
            return { ...check, structuredText: text };
        default:
            return { ...check, name: text };
    }
}

function withCheckFlags(check: EvalCheck, flags: string): EvalCheck {
    if (check.type !== "regex")
        return check;
    const trimmed = flags.trim();
    return trimmed ? { ...check, flags: trimmed } : { type: "regex", pattern: check.pattern };
}

function convertCheckType(check: CheckDraft, nextType: EvalCheck["type"]): CheckDraft {
    const text = checkTextValue(check);
    switch (nextType) {
        case "contains":
        case "not_contains":
            return { type: nextType, value: text, caseSensitive: false };
        case "regex":
            return { type: "regex", pattern: text };
        case "tool_succeeded":
        case "tool_called":
        case "tool_not_called":
            return { type: nextType, name: text };
        case "structured_output": {
            const next = { type: "structured_output" as const, version: 1, assertions: [{ field: "answer", op: "required" as const }] };
            return { ...next, structuredText: structuredCheckSource(next) };
        }
    }
}

function validateCheckDrafts(checks: CheckDraft[]): { checks?: EvalCheck[]; error?: string } {
    const cleaned: EvalCheck[] = [];
    for (const check of checks) {
        if (check.type === "structured_output") {
            const source = check.structuredText ?? structuredCheckSource(check);
            let raw: unknown;
            try {
                raw = JSON.parse(source);
            }
            catch {
                return { error: zh.taskCheckStructuredInvalid };
            }
            const parsed = EvalStructuredOutputCheckSchema.safeParse({ type: "structured_output", ...(raw as Record<string, unknown>) });
            if (!parsed.success)
                return { error: zh.taskCheckStructuredInvalid };
            const parsedCheck = parsed.data;
            if (parsedCheck.version !== 1)
                return { error: zh.taskCheckStructuredVersion };
            cleaned.push(parsedCheck);
        }
        else if (check.type === "contains" || check.type === "not_contains") {
            if (!check.value.trim())
                return { error: zh.taskCheckEmptyValue };
            cleaned.push({ ...check, value: check.value.trim() });
        }
        else if (check.type === "regex") {
            if (!check.pattern.trim())
                return { error: zh.taskCheckEmptyValue };
            try {
                new RegExp(check.pattern, check.flags);
            }
            catch {
                return { error: zh.taskCheckInvalidRegex };
            }
            cleaned.push(check);
        }
        else {
            if (!check.name.trim())
                return { error: zh.taskCheckEmptyValue };
            if (check.type === "tool_succeeded") {
                try {
                    const args = check.argsText === undefined ? check.args :
                        check.argsText.trim() ? JSON.parse(check.argsText) : undefined;
                    const parsed = EvalToolSucceededCheckSchema.safeParse({ type: check.type, name: check.name, args });
                    if (!parsed.success) return { error: zh.taskCheckArgsInvalid };
                    cleaned.push(parsed.data);
                } catch {
                    return { error: zh.taskCheckArgsInvalid };
                }
            } else {
                cleaned.push({ ...check, name: check.name.trim() });
            }
        }
    }
    return { checks: cleaned };
}

function describeTarget(target: EvalCandidateTarget, name: string, scenarioLabel: string): string {
    switch (target) {
        case "scenario_skill":
            return `${scenarioLabel} · ${zh.evalsTargetScenarioSkill}「${name}」`;
        case "scenario_prompt":
            return `${scenarioLabel} · ${zh.evalsTargetScenarioPrompt}「${name}」`;
        case "scenario_system_prompt":
            return `${scenarioLabel} · ${zh.evalsTargetScenarioSystemPrompt}（整体替换）`;
        case "global_skill":
            return `${zh.evalsTargetGlobalSkill}「${name}」`;
        case "global_prompt":
            return `${zh.evalsTargetGlobalPrompt}「${name}」`;
    }
}

interface PendingApprove {
    kind: "proposal" | "evolution";
    candidateKey: string;
    label?: string;
    name: string;
    targetText: string;
    scoreLine?: string;
    proposal?: EvalProposal;
    evolutionId?: string;
    candidateId?: string;
}
interface NewCycleFormState {
    scenarioId: string;
    sessionId: string;
    title: string;
    goal: string;
    turnFrom: string;
    turnTo: string;
    analyzeNow: boolean;
}
const EMPTY_NEW_CYCLE_FORM: NewCycleFormState = { scenarioId: "", sessionId: "", title: "", goal: "", turnFrom: "", turnTo: "", analyzeNow: true };
function EvalRunCards({ runs, visibleRuns, scenarioName }: {
    runs: EvalRun[] | null;
    visibleRuns: EvalRun[];
    scenarioName: (id: string) => string;
}) {
    return (
        <>
          {runs && visibleRuns.length === 0 && (
            <div
              data-testid="evals-runs-empty"
              className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              {zh.evalsRunsEmpty}
            </div>
          )}
          {visibleRuns.map((run) => (
            <Card key={run.id} data-testid="eval-run-card" data-run={run.id} data-status={run.status} className="gap-3 p-4">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-sm font-semibold text-foreground">{runLabel(run)}</span>
                <Chip color="default" variant="soft" size="sm">{run.suiteName ?? run.suiteId}</Chip>
                {run.scenarioId && (
                  <span data-testid="eval-run-scenario">
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(run.scenarioId)}`}</Chip>
                  </span>
                )}
                {run.mcpReplaySource && run.mcpReplaySource !== "none" && (
                  <span data-testid="eval-run-replay-source">
                    <Chip color="default" variant="soft" size="sm">{`${zh.evalsReplaySourcePrefix}${replaySourceLabel(run.mcpReplaySource)}`}</Chip>
                  </span>
                )}
                {run.mcpMock && (
                  <span data-testid="eval-run-mcp-mock">
                    <Chip color="accent" variant="soft" size="sm">{zh.evalsRunMcpMock}</Chip>
                  </span>
                )}
                {run.blockedByMcp && run.blockedByMcp.length > 0 && (
                  <span data-testid="eval-run-blocked-mcp">
                    <Chip color="warning" variant="soft" size="sm">{`${zh.evalsRunBlockedByMcpPrefix} ${run.blockedByMcp.length}`}</Chip>
                  </span>
                )}
                {run.editableScore !== undefined && run.blockedByMcp && run.blockedByMcp.length > 0 && (
                  <span data-testid="eval-run-editable-score">
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsRunEditableScore} ${run.editableScore.toFixed(2)}`}</Chip>
                  </span>
                )}
                {run.replay && run.replay.calls > 0 && (
                  <span data-testid="eval-run-replay-quality" className="text-[11px] text-muted">
                    {`${zh.evalsRunReplayQuality}：${zh.evalsRunReplayExact} ${run.replay.exact} / ${zh.evalsRunReplayFallback} ${run.replay.fallback} / ${zh.evalsRunReplayMisses} ${run.replay.misses}`}
                  </span>
                )}
                <Chip color={runStatusColor(run.status)} variant="soft" size="sm">{runStatusLabel(run.status)}</Chip>
                {run.score !== undefined && (
                  <span data-testid="eval-run-score">
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsRunScore} ${run.score.toFixed(2)}`}</Chip>
                  </span>
                )}
                {run.passed !== undefined && (
                  <span data-testid="eval-run-passed">
                    <Chip color={run.passed ? "success" : "danger"} variant="soft" size="sm">
                      {run.results.some(res => res.error) ? zh.evalsExecutionError : run.passed ? zh.evalsRunPassed : zh.evalsRunFailed}
                    </Chip>
                  </span>
                )}
              </div>
              {run.error && <div className="break-words text-xs text-danger">{run.error}</div>}
              <div className="flex flex-col gap-2">
                {run.results.map((res) => (
                  <div
                    key={res.taskId}
                    data-testid="eval-task-result"
                    data-task={res.taskId}
                    className="rounded-xl bg-surface-secondary px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-foreground">{res.taskId}</span>
                      {res.taskName && <span className="text-foreground">{res.taskName}</span>}
                      <span className={res.passed ? "text-success-soft-foreground" : "text-danger"}>
                        {res.error ? zh.evalsExecutionError : `${res.passed ? zh.evalsRunPassed : zh.evalsRunFailed} · ${res.score.toFixed(2)}`}
                      </span>
                      {res.rootCause && (
                        <span data-testid="eval-task-result-root-cause">
                          <Chip color={res.rootCause === "mcp" ? "warning" : "default"} variant="soft" size="sm">
                            {`${zh.evalsRootCausePrefix}${rootCauseLabel(res.rootCause)}`}
                          </Chip>
                        </span>
                      )}
                      {res.replay && res.replay.calls > 0 && (
                        <span data-testid="eval-task-replay-quality" className="text-[11px] text-muted">
                          {`${zh.evalsRunReplayQuality}：${zh.evalsRunReplayExact} ${res.replay.exact} / ${zh.evalsRunReplayFallback} ${res.replay.fallback} / ${zh.evalsRunReplayMisses} ${res.replay.misses}`}
                        </span>
                      )}
                    </div>
                    <ul className="mt-1 flex flex-col gap-0.5">
                      {res.checks.map((c, i) => (
                        <li key={i} className={c.passed ? "text-muted" : "text-danger"}>
                          {`${c.passed ? "✓" : "✗"} ${c.description}${c.detail ? ` — ${c.detail}` : ""}`}
                        </li>
                      ))}
                    </ul>
                    {res.error && <div className="mt-1 break-words text-danger">{`${zh.evalsTaskError}：${res.error}`}</div>}
                    {(res.finalText || (res.toolCalls && res.toolCalls.length > 0)) && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-muted">{zh.evalsRunTrajectory}</summary>
                        {res.toolCalls && res.toolCalls.length > 0 && (
                          <div className="mt-1 break-words text-muted">{`工具：${res.toolCalls.join(" → ")}`}</div>
                        )}
                        {res.finalText && (
                          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface p-2 text-[11px] text-foreground">
                            {res.finalText}
                          </pre>
                        )}
                      </details>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </>
    );
}


export function EvalsPage({ onToggleSidebar }: {
    onToggleSidebar: () => void;
}) {
    const [suites, setSuites] = useState<EvalSuite[] | null>(null);
    const [runs, setRuns] = useState<EvalRun[] | null>(null);
    const [proposals, setProposals] = useState<EvalProposal[] | null>(null);
    const [advice, setAdvice] = useState<EvalAdvice[] | null>(null);
    const [diagnoses, setDiagnoses] = useState<EvalDiagnosis[] | null>(null);
    const [evolutions, setEvolutions] = useState<EvolutionRun[] | null>(null);
    const [cycles, setCycles] = useState<EvalCycle[] | null>(null);
    const [automationView, setAutomationView] = useState<EvalCycleAutomationView | null>(null);
    const [evolutionMaxGenerations, setEvolutionMaxGenerations] = useState("3");
    const [evolutionMaxEvalRuns, setEvolutionMaxEvalRuns] = useState("12");
    const [mcpMock, setMcpMock] = useState(false);
    const [scenarios, setScenarios] = useState<Scenario[]>([]);
    const [sessions, setSessions] = useState<SessionSummary[]>([]);
    const [scenarioFilter, setScenarioFilter] = useState("");
    const location = useLocation();
    const navigate = useNavigate();
    const route = parseEvalsPath(location.pathname);
    const view = route.view;
    const cycleId = route.cycleId;
    const isWorkspace = view === "workspace";

    const [importForm, setImportForm] = useState<ImportFormState>(EMPTY_IMPORT_FORM);
    const [importError, setImportError] = useState<string | null>(null);
    const [importBusy, setImportBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [openSuite, setOpenSuite] = useState<string | null>(null);
    const [form, setForm] = useState<ProposalFormState>(EMPTY_FORM);
    const [createAndEvaluate, setCreateAndEvaluate] = useState(true);
    const [replayDraft, setReplayDraft] = useState<Record<string, string[]>>({});
    const [analysisError, setAnalysisError] = useState<string | null>(null);
    const [collapsedDiagnoses, setCollapsedDiagnoses] = useState<Record<string, boolean>>({});
    const [jobs, setJobs] = useState<EvalJob[]>([]);
    const jobSeenRef = useRef<Map<string, string>>(new Map());
    const [nowTick, setNowTick] = useState<number>(() => Date.now());
    const [report, setReport] = useState<EvalCycleReport | null>(null);
    const [reportTick, setReportTick] = useState(0);
    const [detailKey, setDetailKey] = useState<string | null>(null);
    const [pendingApprove, setPendingApprove] = useState<PendingApprove | null>(null);
    const [approveError, setApproveError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [importOpen, setImportOpen] = useState(false);
    const [manualProposalOpen, setManualProposalOpen] = useState(false);
    const [editingTaskKey, setEditingTaskKey] = useState<string | null>(null);
    const [taskDraft, setTaskDraft] = useState<{
        split: EvalTaskSplit | "";
        rootCause: EvalTaskRootCause | "";
        checks: CheckDraft[];
        calibration: CalibrationDraft | null;
    } | null>(null);
    const [taskEditError, setTaskEditError] = useState<string | null>(null);
    const [baselineOverride, setBaselineOverride] = useState<{ cycleId: string; runId: string } | null>(null);
    const [newCycleForm, setNewCycleForm] = useState<NewCycleFormState>(EMPTY_NEW_CYCLE_FORM);
    const [newCycleOpen, setNewCycleOpen] = useState(false);
    const [newCycleSearch, setNewCycleSearch] = useState("");
    const [sessionPreviews, setSessionPreviews] = useState<Record<string, SessionPreview>>({});
    const sessionPreviewsRef = useRef<Record<string, SessionPreview>>({});
    const sessionPreviewInFlightRef = useRef<Map<string, { scenarioId: string; key: string; cancelled: boolean }>>(new Map());
    const sessionPreviewFailedRef = useRef<Set<string>>(new Set());
    const [sessionPreviewFailed, setSessionPreviewFailed] = useState<Record<string, boolean>>({});
    const [sessionPreviewRetryTick, setSessionPreviewRetryTick] = useState(0);
    const previewSessionIdsKey = sessions
        .filter((s) => s.scenarioId === newCycleForm.scenarioId)
        .slice(0, 20)
        .map((s) => s.id)
        .join("|");
    const [newCycleError, setNewCycleError] = useState<string | null>(null);
    const [newCycleBusy, setNewCycleBusy] = useState(false);
    const [renamingCycle, setRenamingCycle] = useState(false);
    const [cycleTitleDraft, setCycleTitleDraft] = useState("");

    const clearSessionPreviewFailure = (key: string) => {
        if (!sessionPreviewFailedRef.current.delete(key))
            return;
        setSessionPreviewFailed((prev) => {
            if (!prev[key])
                return prev;
            const next = { ...prev };
            delete next[key];
            return next;
        });
    };
    const clearSessionPreviewFailuresForScenario = (scenarioId: string) => {
        const prefix = `${scenarioId}:`;
        let changed = false;
        for (const key of [...sessionPreviewFailedRef.current]) {
            if (!key.startsWith(prefix))
                continue;
            sessionPreviewFailedRef.current.delete(key);
            changed = true;
        }
        if (changed) {
            setSessionPreviewFailed((prev) => Object.fromEntries(
                Object.entries(prev).filter(([key]) => !key.startsWith(prefix)),
            ));
        }
    };
    const cancelSessionPreviewsForScenario = (scenarioId: string) => {
        for (const [key, token] of [...sessionPreviewInFlightRef.current.entries()]) {
            if (token.scenarioId !== scenarioId)
                continue;
            token.cancelled = true;
            if (sessionPreviewInFlightRef.current.get(key) === token)
                sessionPreviewInFlightRef.current.delete(key);
        }
    };
    const startSessionPreview = (scenarioId: string, sessionId: string) => {
        const key = sessionPreviewKey(scenarioId, sessionId);
        if (sessionPreviewsRef.current[key] || sessionPreviewInFlightRef.current.has(key) || sessionPreviewFailedRef.current.has(key))
            return;
        const token = { scenarioId, key, cancelled: false };
        sessionPreviewInFlightRef.current.set(key, token);
        void (async () => {
            try {
                const snap = await api.getSession(sessionId);
                if (token.cancelled || sessionPreviewInFlightRef.current.get(key) !== token)
                    return;
                const userEntries = snap.entries.filter((entry) => entry.author === "user");
                const lastUser = userEntries[userEntries.length - 1];
                const lastUserText = lastUser
                    ? lastUser.blocks
                        .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
                        .map((block) => block.text)
                        .join(" ")
                        .replace(/\s+/g, " ")
                        .trim()
                        .slice(0, 60)
                    : "";
                const preview: SessionPreview = { turns: userEntries.length, lastUserText };
                sessionPreviewsRef.current[key] = preview;
                clearSessionPreviewFailure(key);
                setSessionPreviews((prev) => ({ ...prev, [key]: preview }));
            }
            catch {
                if (!token.cancelled && sessionPreviewInFlightRef.current.get(key) === token) {
                    sessionPreviewFailedRef.current.add(key);
                    setSessionPreviewFailed((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
                }
            }
            finally {
                // Only release the occupancy owned by this request; a newer batch for the same key stays intact.
                if (sessionPreviewInFlightRef.current.get(key) === token)
                    sessionPreviewInFlightRef.current.delete(key);
            }
        })();
    };
    const retrySessionPreviews = () => {
        clearSessionPreviewFailuresForScenario(newCycleForm.scenarioId);
        setSessionPreviewRetryTick((value) => value + 1);
    };
    const matchesScenarioFilter = (scenarioId: string | null | undefined): boolean => {
        if (!scenarioFilter)
            return true;
        if (scenarioFilter === "__global__")
            return !scenarioId;
        return scenarioId === scenarioFilter;
    };
    const cycle = isWorkspace
        ? (cycles?.find((c) => c.id === cycleId) ?? (report && report.cycle.id === cycleId ? report.cycle : null))
        : null;
    const activeReport = isWorkspace && report && report.cycle.id === cycleId ? report : null;
    const readOnly = cycle ? cycle.status === "archived" || cycle.status === "abandoned" : false;
    const cycleSuite = cycle?.suiteId
        ? (activeReport?.suite ?? (suites ?? []).find((s) => s.id === cycle.suiteId) ?? null)
        : null;
    const criteriaIssue = cycleSuite ? evalCriteriaIssue(cycleSuite) : undefined;
    const lockedBaseline = (runs ?? []).find(run => run.id === cycle?.baselineRunId);
    const saturated = Boolean(cycleSuite && !cycle?.baselineStale && baselineTargetSaturated(cycleSuite, lockedBaseline));
    const evolutionBlocked = Boolean(criteriaIssue || saturated);
    const executionErrors = new Set((runs ?? []).filter(run => run.results.some(result => result.error)).map(run => run.id));
    const cycleDiagnosis = cycle?.diagnosisId
        ? (activeReport?.diagnosis ?? (diagnoses ?? []).find((d) => d.id === cycle.diagnosisId) ?? null)
        : null;
    const cycleEvolutions = cycle ? (evolutions ?? []).filter((e) => cycle.evolutionIds.includes(e.id)) : [];
    const cycleProposals = cycle ? (proposals ?? []).filter((p) => cycle.proposalIds.includes(p.id)) : [];
    const cycleAdvice = (advice ?? []).filter((a) => {
        if (!cycleDiagnosis)
            return false;
        if (cycleDiagnosis.adviceIds?.includes(a.id))
            return true;
        return a.source?.analysisId === cycleDiagnosis.id;
    });
    const reportApprovalIssues: Record<string, string> = {};
    for (const candidate of activeReport?.candidates ?? []) {
        if (!candidate.approvalIssue)
            continue;
        reportApprovalIssues[candidate.key] = candidate.approvalIssue;
        if (candidate.proposalId)
            reportApprovalIssues[candidate.proposalId] = candidate.approvalIssue;
    }
    const cycleAutomation = automationView && automationView.cycleId === cycleId ? automationView : null;
    const cycleContext = cycle
        ? buildNextActionContext(cycle, {
            runs: runs ?? [],
            diagnoses: diagnoses ?? [],
            suites: suites ?? [],
            proposals: proposals ?? [],
            evolutions: evolutions ?? [],
        }, activeReport ? reportApprovalIssues : undefined, cycleAutomation)
        : null;
    const cycleNextAction = cycle && cycleContext ? getNextAction(cycle, cycleContext) : null;
    const stage: CycleStage = route.stage ?? (cycleNextAction?.stage ?? "analyze");
    const cycleOutcomeView = cycle && cycleContext ? cycleOutcome(cycle, cycleContext) : null;

    const activeJobs = jobs.filter((job) => !isTerminalEvalJob(job.status));
    const cycleJobs = cycleId ? activeJobs.filter((job) => job.cycleId === cycleId) : [];
    const analysisJob = cycleJobs.find((job) => job.kind === "cycle_analyze") ?? null;
    // Only this cycle's own baseline job controls its buttons / progress; other cycles' jobs just keep polling alive.
    const baselineJob = cycleJobs.find((job) => job.kind === "eval_run" && job.targetId === cycle?.suiteId) ?? null;
    const baselineSuiteId = baselineJob?.targetId ?? null;
    const baselineStartedAt = baselineJob ? (baselineJob.startedAt ?? baselineJob.createdAt) : null;
    const postCheckJob = cycleJobs.find((job) => job.kind === "cycle_post_check") ?? null;
    const candidateJob = cycleJobs.find((job) => job.kind === "cycle_candidate") ?? null;
    const analysisBusy = Boolean(analysisJob);
    const postCheckBusy = Boolean(postCheckJob);
    const cycleBusyKey = cycleJobs.map((job) => evalJobBusyKey(job)).find((key): key is string => key !== null)
        ?? (cycleJobs.length > 0 ? "job:active" : null);
    const effectiveBusy = busy ?? cycleBusyKey;
    const cycleJobActive = cycleJobs.length > 0;
    const hasActiveWork = activeJobs.length > 0
        || (evolutions ?? []).some((e) => e.status === "queued" || e.status === "running")
        || (diagnoses ?? []).some((d) => Boolean(d.generationStage))
        || (runs ?? []).some((r) => r.status === "running")
        || (cycles ?? []).some((c) => c.status === "analyzing");

    const load = useCallback(async (silent = false) => {
        try {
            const [suiteList, runList, proposalList, adviceList, diagnosisList, evolutionList, scenarioList, sessionList, cycleList, jobList] = await Promise.all([
                api.listEvalSuites(),
                api.listEvalRuns(),
                api.listEvalProposals(),
                api.listEvalAdvice(),
                api.listEvalDiagnoses(),
                api.listEvalEvolutions(),
                api.listScenarios(),
                api.listSessions(),
                api.listEvalCycles(),
                api.listEvalJobs(),
            ]);
            setSuites(suiteList);
            setRuns(runList);
            setProposals(proposalList);
            setAdvice(adviceList);
            setDiagnoses(diagnosisList);
            setEvolutions(evolutionList);
            setScenarios(scenarioList);
            setSessions(sessionList);
            setCycles(cycleList);
            setJobs(jobList);
            setReportTick((v) => v + 1);
            setNewCycleForm((prev) => {
                const scenarioId = scenarioList.some((s) => s.id === prev.scenarioId) ? prev.scenarioId : (scenarioList[0]?.id ?? "");
                const scenarioSessions = sessionList.filter((s) => s.scenarioId === scenarioId);
                const sessionId = scenarioSessions.some((s) => s.id === prev.sessionId) ? prev.sessionId : (scenarioSessions[0]?.id ?? "");
                if (scenarioId === prev.scenarioId && sessionId === prev.sessionId)
                    return prev;
                return { ...prev, scenarioId, sessionId };
            });
            if (!silent)
                setError(null);
        }
        catch (err) {
            if (!silent)
                setError(err instanceof Error ? err.message : String(err));
        }
    }, []);
    useEffect(() => {
        void load();
    }, [load]);
    useEffect(() => {
        if (!isWorkspace || !cycleId) {
            setReport(null);
            return;
        }
        const overrideRunId = baselineOverride?.cycleId === cycleId ? baselineOverride.runId || undefined : undefined;
        let cancelled = false;
        void (async () => {
            try {
                const next = await api.getEvalCycleReport(cycleId, overrideRunId);
                if (!cancelled)
                    setReport(next);
            }
            catch {
                // report fetch failures are non-fatal; the next poll retries
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [isWorkspace, cycleId, baselineOverride, reportTick]);
    useEffect(() => {
        if (!hasActiveWork)
            return;
        const timer = window.setInterval(() => void load(true), 2000);
        return () => window.clearInterval(timer);
    }, [hasActiveWork, load]);
    useEffect(() => {
        const refresh = () => void load(true);
        const onVisibility = () => {
            if (document.visibilityState === "visible")
                refresh();
        };
        window.addEventListener("focus", refresh);
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            window.removeEventListener("focus", refresh);
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [load]);
    useEffect(() => {
        const seen = jobSeenRef.current;
        const finished: EvalJob[] = [];
        for (const job of jobs) {
            const before = seen.get(job.id);
            if (before === undefined) {
                seen.set(job.id, job.status);
                continue;
            }
            if (before === job.status)
                continue;
            seen.set(job.id, job.status);
            if (isTerminalEvalJob(job.status) && job.status !== "cancelled")
                finished.push(job);
        }
        if (finished.length === 0)
            return;
        const relevant = finished.filter((job) => (!job.cycleId || job.cycleId === cycleId) && (job.finishedAt ?? Date.now()) > Date.now() - 120_000);
        if (relevant.length === 0)
            return;
        const latest = [...relevant].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0]!;
        const info = evalJobNotice(latest);
        if (info.status === "success") {
            setError(null);
            setNotice(info.text);
        }
        else {
            setError(info.text);
            if (latest.kind === "cycle_analyze")
                setAnalysisError(latest.error ?? info.text);
        }
        void load(true);
    }, [jobs, cycleId, load]);
    useEffect(() => {
        const active = activeJobs.length > 0
            || (evolutions ?? []).some((e) => e.status === "queued" || e.status === "running")
            || (diagnoses ?? []).some((d) => Boolean(d.generationStage));
        if (!active)
            return;
        const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [activeJobs.length, evolutions, diagnoses]);
    useEffect(() => {
        setAutomationView(null);
        setDetailKey(null);
        setPendingApprove(null);
        setNotice(null);
        setOpenSuite(location.state?.openSuite ?? null);
        setEditingTaskKey(null);
        setTaskDraft(null);
        setTaskEditError(null);
        setImportOpen(false);
        setManualProposalOpen(false);
        setBaselineOverride(null);
        setRenamingCycle(false);
        setImportError(null);
        setAnalysisError(null);
        setImportForm(EMPTY_IMPORT_FORM);
    }, [cycleId]);
    useEffect(() => {
        if (!newCycleOpen)
            return;
        const scenarioId = newCycleForm.scenarioId;
        // Reopening the modal or switching to this scenario clears failure markers so failed previews can retry.
        clearSessionPreviewFailuresForScenario(scenarioId);
        return () => {
            cancelSessionPreviewsForScenario(scenarioId);
        };
    }, [newCycleOpen, newCycleForm.scenarioId]);
    useEffect(() => {
        if (!newCycleOpen)
            return;
        const scenarioId = newCycleForm.scenarioId;
        const ids = previewSessionIdsKey ? previewSessionIdsKey.split("|") : [];
        for (const sessionId of ids)
            startSessionPreview(scenarioId, sessionId);
    }, [newCycleOpen, newCycleForm.scenarioId, previewSessionIdsKey, sessionPreviewRetryTick]);
    useEffect(() => {
        if (!cycle)
            return;
        setImportForm((prev) => {
            if (prev.scenarioId === cycle.scenarioId && prev.sessionId === cycle.source.sessionId)
                return prev;
            return { ...prev, scenarioId: cycle.scenarioId, sessionId: cycle.source.sessionId };
        });
    }, [cycle?.id, cycle?.scenarioId, cycle?.source.sessionId]);
    useEffect(() => {
        if (cycle && !renamingCycle)
            setCycleTitleDraft(cycle.title);
    }, [cycle?.id, cycle?.title, renamingCycle]);
    useEffect(() => {
        if (isWorkspace && route.stage === null && cycle) {
            const nextStage = cycleNextAction?.stage ?? "analyze";
            navigate(`/evals/cycles/${encodeURIComponent(cycle.id)}/${nextStage}`, { replace: true });
        }
    }, [isWorkspace, route.stage, cycle, cycleNextAction, navigate]);

    // --- basic helpers ---
    const scenarioName = (id: string) => scenarios.find((s) => s.id === id)?.name ?? id;
    const goStage = (next: CycleStage) => {
        if (cycleId)
            navigate(`/evals/cycles/${encodeURIComponent(cycleId)}/${next}`);
    };
    const scrollToTestId = (testId: string) => {
        window.setTimeout(() => {
            document.querySelector(`[data-testid="${testId}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 120);
    };
    const patchCycleLocal = (updated: EvalCycle) => {
        setCycles((prev) => (prev ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated]));
    };
    const replaceProposal = (updated: EvalProposal) => {
        setProposals((prev) => (prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev));
    };
    const replaceEvolution = (updated: EvolutionRun) => {
        setEvolutions((prev) => (prev ? prev.map((e) => (e.id === updated.id ? updated : e)) : prev));
    };
    const replaceAdvice = (updated: EvalAdvice) => {
        setAdvice((prev) => (prev ? prev.map((a) => (a.id === updated.id ? updated : a)) : prev));
    };
    const replaceSuite = (updated: EvalSuite) => {
        setSuites((prev) => (prev ? prev.map((s) => (s.id === updated.id ? updated : s)) : prev));
    };
    const upsertJob = (job: EvalJob) => {
        jobSeenRef.current.set(job.id, job.status);
        setJobs((prev) => [job, ...prev.filter((item) => item.id !== job.id)]);
    };
    const cancelJobAction = async (job: EvalJob) => {
        if (busy)
            return;
        setBusy(`job:${job.id}:cancel`);
        setError(null);
        try {
            const cancelled = await api.cancelEvalJob(job.id);
            upsertJob(cancelled);
            jobSeenRef.current.set(cancelled.id, cancelled.status);
            if (cancelled.status === "cancelled")
                setNotice(zh.evalJobCancelledNotice.replace("{kind}", evalJobKindLabel(cancelled.kind)));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const closeNewCycleModal = () => {
        setNewCycleOpen(false);
        setNewCycleSearch("");
        setNewCycleError(null);
        setNewCycleForm((prev) => ({ ...prev, title: "", goal: "", turnFrom: "", turnTo: "", analyzeNow: true }));
    };

    // --- cycle lifecycle actions ---
    const changeNewCycleScenario = (scenarioId: string) => {
        setNewCycleError(null);
        setNewCycleForm((prev) => ({
            ...prev,
            scenarioId,
            sessionId: sessions.find((s) => s.scenarioId === scenarioId)?.id ?? "",
        }));
    };
    const submitNewCycle = async (event: FormEvent) => {
        event.preventDefault();
        if (newCycleBusy)
            return;
        const scenarioId = newCycleForm.scenarioId.trim();
        const sessionId = newCycleForm.sessionId.trim();
        if (!scenarioId || !sessionId) {
            setNewCycleError(zh.cycleNewNeedFields);
            return;
        }
        const fromRaw = newCycleForm.turnFrom.trim();
        const toRaw = newCycleForm.turnTo.trim();
        let turnRange: { from: number; to: number } | undefined;
        if (fromRaw || toRaw) {
            const from = Number(fromRaw);
            const to = Number(toRaw);
            if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
                setNewCycleError(zh.cycleNewTurnInvalid);
                return;
            }
            turnRange = { from, to };
        }
        setNewCycleBusy(true);
        setNewCycleError(null);
        try {
            const session = sessions.find((s) => s.id === sessionId);
            const created = await api.createEvalCycle({
                scenarioId,
                sessionId,
                ...(session?.title?.trim() ? { sessionTitle: session.title.trim() } : {}),
                ...(newCycleForm.title.trim() ? { title: newCycleForm.title.trim() } : {}),
                ...(newCycleForm.goal.trim() ? { goal: newCycleForm.goal.trim() } : {}),
                ...(turnRange ? { turnRange } : {}),
            });
            setCycles((prev) => [created, ...(prev ?? []).filter((c) => c.id !== created.id)]);
            let analyzeError: string | null = null;
            if (newCycleForm.analyzeNow) {
                try {
                    const { job } = await api.analyzeEvalCycle(created.id);
                    upsertJob(job);
                }
                catch (err) {
                    analyzeError = err instanceof Error ? err.message : String(err);
                }
            }
            closeNewCycleModal();
            await load(true);
            navigate(`/evals/cycles/${encodeURIComponent(created.id)}/analyze`);
            if (analyzeError)
                setError(analyzeError);
        }
        catch (err) {
            setNewCycleError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setNewCycleBusy(false);
        }
    };
    const cycleAction = async (action: "archive" | "abandon" | "reopen", target: EvalCycle) => {
        if (busy)
            return;
        if (action === "archive" && !window.confirm(zh.cycleArchiveConfirm))
            return;
        if (action === "abandon" && !window.confirm(zh.cycleAbandonConfirm))
            return;
        setBusy(`cycle:${action}:${target.id}`);
        setError(null);
        try {
            const updated = action === "archive"
                ? await api.archiveEvalCycle(target.id)
                : action === "abandon"
                    ? await api.abandonEvalCycle(target.id)
                    : await api.reopenEvalCycle(target.id);
            patchCycleLocal(updated);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const deleteCycleAction = async (target: EvalCycle) => {
        if (busy)
            return;
        if (!window.confirm(zh.cycleDeleteConfirm))
            return;
        setBusy(`cycle:delete:${target.id}`);
        setError(null);
        try {
            await api.deleteEvalCycle(target.id);
            setCycles((prev) => (prev ? prev.filter((c) => c.id !== target.id) : prev));
            if (cycleId === target.id)
                navigate("/evals");
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const cycleHasActiveWork = (target: EvalCycle): boolean => {
        if (target.status === "analyzing")
            return true;
        if (jobs.some((job) => job.cycleId === target.id && !isTerminalEvalJob(job.status)))
            return true;
        return (evolutions ?? []).some((e) => e.cycleId === target.id && (e.status === "queued" || e.status === "running"));
    };
    const saveCycleRename = async () => {
        if (!cycle || busy)
            return;
        const title = cycleTitleDraft.trim();
        if (!title) {
            setRenamingCycle(false);
            setCycleTitleDraft(cycle.title);
            return;
        }
        setBusy(`cycle:rename:${cycle.id}`);
        setError(null);
        try {
            const updated = await api.updateEvalCycle(cycle.id, { title });
            patchCycleLocal(updated);
            setRenamingCycle(false);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };

    // --- analysis / suite / baseline ---
    const runCycleAnalysis = async () => {
        if (!cycle || analysisBusy || readOnly || cycle.status === "analyzing")
            return;
        setAnalysisError(null);
        setError(null);
        setNotice(null);
        try {
            const { job } = await api.analyzeEvalCycle(cycle.id);
            upsertJob(job);
            await load(true);
        }
        catch (err) {
            setAnalysisError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
    };
    const createSuiteFromCycleDiagnosis = async () => {
        if (!cycle || !cycleDiagnosis || busy || readOnly)
            return;
        setBusy(`cycle:suite:${cycle.id}`);
        setError(null);
        try {
            const suite = await api.createEvalCycleSuite(cycle.id, {});
            setSuites((prev) => (prev ? [suite, ...prev.filter((s) => s.id !== suite.id)] : [suite]));
            setOpenSuite(suite.id);
            await load(true);
            goStage("tasks");
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const parseImportTurnRange = (): { range?: { from: number; to: number }; error?: string } => {
        const turnFromRaw = importForm.turnFrom.trim();
        const turnToRaw = importForm.turnTo.trim();
        if (!turnFromRaw && !turnToRaw)
            return {};
        const from = Number(turnFromRaw);
        const to = Number(turnToRaw);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from)
            return { error: zh.evalsImportTurnRangeInvalid };
        return { range: { from, to } };
    };
    const runCycleImport = async (event?: FormEvent) => {
        event?.preventDefault();
        if (importBusy || !cycle || readOnly)
            return;
        const parsedRange = parseImportTurnRange();
        if (parsedRange.error) {
            setImportError(parsedRange.error);
            return;
        }
        const checks: EvalCheck[] = importForm.checksText
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((value) => ({ type: "contains" as const, value, caseSensitive: false }));
        const suiteId = importForm.suiteId.trim();
        const name = importForm.name.trim();
        setImportBusy(true);
        setImportError(null);
        try {
            const created = await api.importEvalCycleSession(cycle.id, {
                ...(suiteId ? { suiteId } : {}),
                ...(name ? { name } : {}),
                ...(checks.length > 0 ? { checks } : {}),
                ...(importForm.includeAllTurns ? { includeAllTurns: true } : {}),
                ...(parsedRange.range ? { turnRange: parsedRange.range } : {}),
                ...(importForm.problematic ? { split: "target" as const } : {}),
            });
            setSuites((prev) => (prev ? [created, ...prev.filter((s) => s.id !== created.id)] : [created]));
            setImportForm((prev) => ({
                ...prev,
                suiteId: "",
                name: "",
                checksText: "",
                includeAllTurns: false,
                turnFrom: "",
                turnTo: "",
                problematic: false,
            }));
            await load(true);
            setOpenSuite(created.id);
            setImportOpen(false);
            goStage("tasks");
        }
        catch (err) {
            setImportError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setImportBusy(false);
        }
    };
    const runBaseline = async (suite: EvalSuite) => {
        if (baselineSuiteId || readOnly)
            return;
        setError(null);
        setNotice(null);
        setNowTick(Date.now());
        try {
            const { job } = await api.runEval({ suiteId: suite.id });
            upsertJob(job);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
    };
    const confirmExpectations = async (suiteId: string, taskId: string) => {
        if (busy)
            return;
        setBusy(`task:${suiteId}:${taskId}:expectations`);
        setError(null);
        try {
            replaceSuite(await api.confirmEvalTaskExpectations(suiteId, taskId, {}));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const startTaskEdit = (task: EvalTask) => {
        if (busy || readOnly)
            return;
        const key = task.id;
        if (editingTaskKey === key) {
            setEditingTaskKey(null);
            setTaskDraft(null);
            setTaskEditError(null);
            return;
        }
        setEditingTaskKey(key);
        setTaskEditError(null);
        setTaskDraft({
            split: task.split ?? "",
            rootCause: task.rootCause ?? "",
            checks: task.checks.map((check) => ({ ...check })),
            calibration: task.calibration
                ? {
                    positiveText: task.calibration.positive.finalText,
                    negativeText: task.calibration.negative.finalText,
                    positiveToolCalls: task.calibration.positive.toolCalls,
                    negativeToolCalls: task.calibration.negative.toolCalls,
                }
                : null,
        });
    };
    const saveTaskEdit = async (suite: EvalSuite, task: EvalTask) => {
        if (!taskDraft || busy || readOnly)
            return;
        if (taskDraft.checks.length === 0) {
            setTaskEditError(zh.taskCheckNeedOne);
            return;
        }
        const validated = validateCheckDrafts(taskDraft.checks);
        if (validated.error || !validated.checks) {
            setTaskEditError(validated.error ?? zh.taskCheckEmptyValue);
            return;
        }
        const nextChecks = dropPlaceholderEvalChecks(validated.checks);
        const nextSplit = taskDraft.split || undefined;
        const nextRootCause = taskDraft.rootCause || undefined;
        if (nextRootCause !== "mcp" && nextChecks.every((check) => isPlaceholderEvalCheck(check))) {
            setTaskEditError(zh.taskCheckNeedReal);
            return;
        }
        const fieldsChanged = nextSplit !== task.split || nextRootCause !== task.rootCause;
        const checksChanged = JSON.stringify(nextChecks) !== JSON.stringify(dropPlaceholderEvalChecks(task.checks));
        // Calibration witnesses: keep (omit), remove (null) or replace with the edited samples.
        let calibrationInput: EvalTask["calibration"] | null | undefined;
        if (taskDraft.calibration === null) {
            calibrationInput = task.calibration ? null : undefined;
        } else {
            const payload = {
                positive: { finalText: taskDraft.calibration.positiveText, toolCalls: taskDraft.calibration.positiveToolCalls },
                negative: { finalText: taskDraft.calibration.negativeText, toolCalls: taskDraft.calibration.negativeToolCalls },
                ...(task.calibration?.ambiguous?.length ? { ambiguous: task.calibration.ambiguous } : {}),
            };
            const unchangedSample = task.calibration
                && task.calibration.positive.finalText === payload.positive.finalText
                && task.calibration.negative.finalText === payload.negative.finalText
                && task.calibration.positive.toolCalls === payload.positive.toolCalls
                && task.calibration.negative.toolCalls === payload.negative.toolCalls;
            calibrationInput = unchangedSample ? undefined : payload;
        }
        if (!fieldsChanged && !checksChanged && calibrationInput === undefined) {
            setEditingTaskKey(null);
            setTaskDraft(null);
            setTaskEditError(null);
            return;
        }
        setBusy(`task:${suite.id}:${task.id}:edit`);
        setTaskEditError(null);
        setError(null);
        try {
            // One combined update: checks, split/rootCause and calibration are validated and saved together.
            const payload: ConfirmEvalTaskExpectationsInput = {
                ...(checksChanged ? { checks: nextChecks } : {}),
                ...(nextSplit !== task.split ? { split: nextSplit ?? null } : {}),
                ...(nextRootCause !== task.rootCause ? { rootCause: nextRootCause ?? null } : {}),
                ...(calibrationInput !== undefined ? { calibration: calibrationInput } : {}),
            };
            const confirmed = await api.confirmEvalTaskExpectations(suite.id, task.id, payload);
            replaceSuite(confirmed);
            setEditingTaskKey(null);
            setTaskDraft(null);
            setTaskEditError(null);
            setNotice(zh.cycleNoticeSaved);
            await load(true);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setTaskEditError(message);
            setError(message);
            await load(true);
        }
        finally {
            setBusy(null);
        }
    };
    const removeUnverifiableTask = async (suite: EvalSuite, task: EvalTask) => {
        if (busy || readOnly || suite.tasks.length <= 1)
            return;
        setBusy(`task:${suite.id}:${task.id}:remove`);
        setError(null);
        try {
            const updated = await api.updateEvalSuite(suite.id, {
                id: suite.id,
                name: suite.name,
                ...(suite.description ? { description: suite.description } : {}),
                passThreshold: suite.passThreshold,
                scenarioId: suite.scenarioId ?? null,
                tasks: suite.tasks.filter((item) => item.id !== task.id),
            });
            replaceSuite(updated);
            if (editingTaskKey === task.id) {
                setEditingTaskKey(null);
                setTaskDraft(null);
            }
            setNotice(zh.cycleNoticeSaved);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const toggleReplayCall = (key: string, callId: string, allIds: string[]) => {
        setReplayDraft((prev) => {
            const current = prev[key] ?? allIds;
            const next = current.includes(callId) ? current.filter((id) => id !== callId) : [...current, callId];
            return { ...prev, [key]: next };
        });
    };
    const confirmReplaySelection = async (suite: EvalSuite, task: EvalTask) => {
        if (busy)
            return;
        const entries = task.mcpReplay ?? [];
        const callIds = entries.map((entry) => entry.callId).filter((id): id is string => Boolean(id));
        const allHaveCallId = entries.length > 0 && callIds.length === entries.length;
        const key = replayKeyFor(suite.id, task.id);
        const selected = allHaveCallId ? (replayDraft[key] ?? callIds) : undefined;
        if (allHaveCallId && selected && selected.length === 0) {
            setError(zh.evalsReplayPickerNeedOne);
            return;
        }
        setBusy(`task:${suite.id}:${task.id}:replay`);
        setError(null);
        try {
            await api.confirmRecordedMcpReplay(suite.id, task.id, allHaveCallId ? selected : undefined);
            setReplayDraft((prev) => {
                const next = { ...prev };
                delete next[key];
                return next;
            });
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };

    // --- proposal / evolution / post-check / advice ---
    const createProposal = async (event: FormEvent) => {
        event.preventDefault();
        if (creating || !cycle)
            return;
        const name = form.name.trim();
        if (!form.content.trim() || (!name && form.target !== "scenario_system_prompt")) {
            setFormError(zh.evalsProposalNeedContent);
            return;
        }
        if (!cycle.suiteId) {
            setFormError(zh.cycleNoSuiteProposal);
            return;
        }
        setCreating(true);
        setFormError(null);
        setError(null);
        try {
            const allowedTargets = allowedCandidateTargets(form.kind, Boolean(cycle.scenarioId));
            const proposalTarget = allowedTargets.includes(form.target as EvalCandidateTarget)
                ? (form.target as EvalCandidateTarget)
                : allowedTargets[0]!;
            const created = await api.createEvalCycleProposal(cycle.id, {
                kind: form.kind,
                target: proposalTarget,
                ...(name ? { name } : {}),
                content: form.content,
                ...(form.rationale.trim() ? { rationale: form.rationale.trim() } : {}),
            });
            const finalProposal = created;
            if (createAndEvaluate) {
                setFormError(null);
                const { job } = await api.evaluateEvalProposal(created.id, mcpMock ? { mcpMock: true } : {});
                upsertJob(job);
                setNotice(zh.candidateCreatedEvaluating);
            }
            else {
                setNotice(zh.candidateCreated);
            }
            setProposals((prev) => [finalProposal, ...(prev ?? []).filter((p) => p.id !== finalProposal.id && p.id !== created.id)]);
            setForm({ ...EMPTY_FORM, kind: form.kind, target: form.target });
            setManualProposalOpen(false);
            await load(true);
            scrollToTestId("candidate-workbench");
        }
        catch (err) {
            setFormError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
        finally {
            setCreating(false);
        }
    };
    const evaluateProposal = async (proposal: EvalProposal) => {
        if (busy || cycleBusyKey || readOnly)
            return;
        setError(null);
        setNotice(null);
        try {
            const { job } = await api.evaluateEvalProposal(proposal.id, mcpMock || proposal.quickCheck?.mcpMock ? { mcpMock: true } : {});
            upsertJob(job);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
    };
    const openApproveProposal = (proposal: EvalProposal, candidate?: EvalReportCandidate) => {
        if (!cycle || readOnly)
            return;
        const target = candidate?.target ?? proposal.target ?? (cycle.scenarioId
            ? (proposal.kind === "skill" ? "scenario_skill" : "scenario_prompt")
            : (proposal.kind === "skill" ? "global_skill" : "global_prompt"));
        const displayName = proposal.name || candidate?.name || target;
        setApproveError(null);
        setPendingApprove({
            kind: "proposal",
            candidateKey: candidate?.key ?? proposal.id,
            label: candidate?.label,
            name: displayName,
            targetText: describeTarget(target, displayName, scenarioName(cycle.scenarioId)),
            scoreLine: `${zh.evalsProposalBaseline} ${fmtScore(candidate?.baselineScore)} → ${zh.evalsProposalCandidate} ${fmtScore(candidate?.editableScore)}`,
            proposal,
        });
    };
    const openApproveEvolution = (candidate: EvalReportCandidate) => {
        if (!cycle || readOnly || !candidate.evolutionId)
            return;
        const displayName = candidate.name || candidate.id;
        setApproveError(null);
        setPendingApprove({
            kind: "evolution",
            candidateKey: candidate.key,
            label: candidate.label,
            name: displayName,
            targetText: describeTarget(candidate.target, displayName, scenarioName(cycle.scenarioId)),
            scoreLine: `${zh.evalsProposalBaseline} ${fmtScore(candidate.baselineScore)} → ${zh.evalsProposalCandidate} ${fmtScore(candidate.editableScore)}`,
            evolutionId: candidate.evolutionId,
            candidateId: candidate.id,
        });
    };
    const confirmApprove = async () => {
        if (!pendingApprove || busy)
            return;
        setError(null);
        setApproveError(null);
        if (pendingApprove.kind === "proposal" && pendingApprove.proposal) {
            const proposal = pendingApprove.proposal;
            setBusy(`prop:${proposal.id}:approve`);
            try {
                const approved = await api.approveEvalProposal(proposal.id);
                replaceProposal(approved);
                setPendingApprove(null);
                setNotice(zh.cycleNoticeApproved.replace("{name}", proposal.name));
                await load(true);
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                setApproveError(message);
                setError(message);
                await load(true);
            }
            finally {
                setBusy(null);
            }
            return;
        }
        if (pendingApprove.kind === "evolution" && pendingApprove.evolutionId && pendingApprove.candidateId) {
            const { evolutionId, candidateId } = pendingApprove;
            setBusy(`evolution:${evolutionId}:${candidateId}:approve`);
            try {
                // 一键批准：先把演化候选转为提案，再走统一门禁与晋升
                const materialized = await api.materializeEvalEvolutionCandidate(evolutionId, candidateId);
                replaceProposal(materialized);
                const approved = await api.approveEvalProposal(materialized.id);
                replaceProposal(approved);
                setPendingApprove(null);
                setNotice(zh.cycleNoticeApproved.replace("{name}", materialized.name));
                await load(true);
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                setApproveError(message);
                setError(message);
                await load(true);
            }
            finally {
                setBusy(null);
            }
        }
    };
    const saveProposalEdit = async (proposal: EvalProposal, input: UpdateEvalProposalInput, evaluate: boolean): Promise<boolean> => {
        if (busy)
            return false;
        setBusy(`prop:${proposal.id}:edit`);
        setError(null);
        setNotice(null);
        try {
            const updated = await api.updateEvalProposal(proposal.id, input);
            replaceProposal(updated);
            if (evaluate) {
                const { job } = await api.evaluateEvalProposal(updated.id, mcpMock ? { mcpMock: true } : {});
                upsertJob(job);
                setNotice(zh.candidateEditEvaluating);
            }
            else {
                setNotice(zh.candidateEditSaved);
            }
            await load(true);
            return true;
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load(true);
            return false;
        }
        finally {
            setBusy(null);
        }
    };
    const materializeCandidate = async (candidate: EvalReportCandidate) => {
        if (busy || readOnly || !candidate.evolutionId)
            return;
        setBusy(`evolution:${candidate.evolutionId}:${candidate.id}:materialize`);
        setError(null);
        setNotice(null);
        try {
            const proposal = await api.materializeEvalEvolutionCandidate(candidate.evolutionId, candidate.id);
            replaceProposal(proposal);
            setNotice(zh.cycleNoticeSaved);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
        finally {
            setBusy(null);
        }
    };
    const rejectProposal = async (proposal: EvalProposal) => {
        if (busy)
            return;
        if (!window.confirm(zh.evalsRejectConfirm))
            return;
        setBusy(`prop:${proposal.id}:reject`);
        setError(null);
        try {
            replaceProposal(await api.rejectEvalProposal(proposal.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const parseEvolutionBudget = (): { budget?: { maxGenerations: number; maxEvalRuns: number }; error?: string } => {
        const maxGenerations = Number(evolutionMaxGenerations.trim());
        const maxEvalRuns = Number(evolutionMaxEvalRuns.trim());
        if (!Number.isInteger(maxGenerations) || maxGenerations < 0 || !Number.isInteger(maxEvalRuns) || maxEvalRuns < 1)
            return { error: zh.evalsEvolutionBudgetInvalid };
        return { budget: { maxGenerations, maxEvalRuns } };
    };
    const startCycleEvolutionInternal = async (seeds: EvolutionSeedCandidate[] | undefined, busyKey: string) => {
        if (!cycle || busy || readOnly)
            return;
        if (!cycle.suiteId) {
            setError(zh.cycleNeedSuite);
            return;
        }
        if (!cycle.diagnosisId && !seeds) {
            setError(zh.cycleNeedDiagnosis);
            return;
        }
        const parsedBudget = parseEvolutionBudget();
        if (parsedBudget.error) {
            setError(parsedBudget.error);
            return;
        }
        setBusy(busyKey);
        setError(null);
        setNotice(null);
        try {
            const started = await api.startEvalCycleEvolution(cycle.id, {
                ...(seeds && seeds.length > 0 ? { seeds } : {}),
                ...(mcpMock ? { mcpMock: true } : {}),
                ...(parsedBudget.budget ? { budget: parsedBudget.budget } : {}),
            });
            upsertJob(started.job);
            setEvolutions((prev) => [started.evolution, ...(prev ?? []).filter((e) => e.id !== started.evolution.id)]);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const hasQuickTarget = cycleSuite?.tasks.some(task => task.split === "target" && task.rootCause !== "mcp") ?? false;
    const generateCycleCandidate = async (mode: "quick" | "full" = "full") => {
        if (!cycle || busy || cycleBusyKey || readOnly)
            return;
        if (!cycle.suiteId) {
            setError(zh.cycleNeedSuite);
            return;
        }
        if (!cycle.diagnosisId) {
            setError(zh.cycleNeedDiagnosis);
            return;
        }
        setBusy("cycle:candidate");
        setError(null);
        setNotice(null);
        try {
            const { job } = await api.generateEvalCycleCandidate(cycle.id, mode);
            upsertJob(job);
            await load(true);
            if (stage !== "approve")
                goStage("evolve");
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
        finally {
            setBusy(null);
        }
    };
    const continueFromFrontier = async (target: EvalCycleReport) => {
        if (!cycle || busy || readOnly)
            return;
        if (!cycle.suiteId) {
            setError(zh.evalsDiagnosisNeedSuite);
            return;
        }
        const frontier = new Set(target.pareto.frontier);
        const seeds: EvolutionSeedCandidate[] = target.candidates
            .filter((candidate) => frontier.has(candidate.id) && candidate.content.trim().length > 0)
            .slice(0, 20)
            .map((candidate) => ({
                kind: candidate.kind,
                target: candidate.target,
                ...(candidate.name ? { name: candidate.name } : {}),
                content: candidate.content,
                ...(candidate.rationale ? { rationale: candidate.rationale } : {}),
            }));
        if (seeds.length === 0) {
            setError(zh.campaignReportParetoEmpty);
            return;
        }
        await startCycleEvolutionInternal(seeds, "evolution:continue");
    };
    const cancelEvolution = async (evolution: EvolutionRun) => {
        if (busy)
            return;
        setBusy(`evolution:${evolution.id}:cancel`);
        setError(null);
        try {
            replaceEvolution(await api.cancelEvalEvolution(evolution.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const resumeEvolution = async (evolution: EvolutionRun) => {
        if (busy)
            return;
        setBusy(`evolution:${evolution.id}:resume`);
        setError(null);
        try {
            const resumed = await api.resumeEvalEvolution(evolution.id);
            replaceEvolution(resumed.evolution);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const runCyclePostCheck = async () => {
        if (!cycleId || postCheckBusy || readOnly)
            return;
        setError(null);
        setNotice(null);
        try {
            const started = await api.startEvalCyclePostCheck(cycleId);
            upsertJob(started.job);
            patchCycleLocal(started.cycle);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load(true);
        }
    };
    const deleteDiagnosis = async (diagnosis: EvalDiagnosis) => {
        if (busy)
            return;
        if (!window.confirm(zh.evalsDiagnosisDeleteConfirm))
            return;
        setBusy(`diagnosis:${diagnosis.id}:delete`);
        setError(null);
        try {
            await api.deleteEvalDiagnosis(diagnosis.id);
            setDiagnoses((prev) => (prev ? prev.filter((d) => d.id !== diagnosis.id) : prev));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const updateAdviceStatus = async (item: EvalAdvice, status: "accepted" | "dismissed") => {
        if (busy)
            return;
        setBusy(`advice:${item.id}:${status}`);
        setError(null);
        try {
            replaceAdvice(await api.updateEvalAdviceStatus(item.id, { status }));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const applyAdvice = async (item: EvalAdvice) => {
        if (busy)
            return;
        if (!window.confirm(zh.evalsAdviceApplyConfirm))
            return;
        setBusy(`advice:${item.id}:apply`);
        setError(null);
        try {
            replaceAdvice(await api.applyEvalAdvice(item.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };

    const executeNextAction = (kind: NextActionKind, targetStage?: CycleStage) => {
        if (!cycle)
            return;
        const target = targetStage ?? cycleNextAction?.stage ?? "analyze";
        switch (kind) {
            case "run-analysis":
                goStage("analyze");
                if (!readOnly)
                    void runCycleAnalysis();
                break;
            case "create-suite":
                if (readOnly)
                    goStage("tasks");
                else
                    void createSuiteFromCycleDiagnosis();
                break;
            case "confirm-tasks":
                goStage("tasks");
                if (cycle.suiteId)
                    setOpenSuite(cycle.suiteId);
                scrollToTestId(criteriaIssue ? "eval-suite-card" : "eval-suites-section");
                break;
            case "run-baseline":
                goStage("tasks");
                if (cycleSuite && !readOnly)
                    void runBaseline(cycleSuite);
                break;
            case "generate-candidate":
                goStage(target === "approve" ? "approve" : "evolve");
                if (!readOnly)
                    void generateCycleCandidate(hasQuickTarget ? "quick" : "full");
                break;
            case "review-candidates":
                goStage(target);
                scrollToTestId("candidate-workbench");
                break;
            case "post-check":
                goStage("approve");
                if (!readOnly)
                    void runCyclePostCheck();
                break;
            case "view-advice":
                goStage("analyze");
                scrollToTestId("cycle-advice-section");
                break;
            case "import-session":
                goStage("analyze");
                setImportOpen(true);
                scrollToTestId("cycle-import-section");
                break;
            case "open-evolve":
                goStage("evolve");
                scrollToTestId("eval-evolution-section");
                break;
            case "manual-proposal":
                goStage("approve");
                setManualProposalOpen(true);
                scrollToTestId("eval-proposal-manual");
                break;
            case "automation-readonly":
            case "automation-stopping":
            case "automation-running":
            case "automation-paused":
            case "automation-awaiting-approval":
            case "automation-failed":
                scrollToTestId("cycle-automation-panel");
                break;
            case "none":
                break;
        }
    };
    const candidateHandlers: CandidateHandlers = {
        busy: effectiveBusy,
        readOnly,
        invalidCriteria: Boolean(criteriaIssue),
        executionErrors,
        onOpenDetail: (key) => setDetailKey(key),
        onEvaluateProposal: (proposal) => void evaluateProposal(proposal),
        onRejectProposal: (proposal) => void rejectProposal(proposal),
        onApproveProposal: (_candidate, proposal) => openApproveProposal(proposal, _candidate),
        onApproveEvolution: (candidate) => openApproveEvolution(candidate),
        onMaterializeCandidate: (candidate) => void materializeCandidate(candidate),
        onSaveProposal: saveProposalEdit,
    };
    const stageHints: Partial<Record<CycleStage, string>> = !cycle ? {} : {
        analyze: analysisJob
            ? "分析中…"
            : !cycle.diagnosisId
                ? "未分析"
                : `${cycleDiagnosis?.findings.length ?? 0} 个根因发现${cycleAdvice.length > 0 ? ` · ${cycleAdvice.length} 条 MCP 建议` : ""}`,
        tasks: baselineJob && baselineJob.targetId === cycle.suiteId
            ? "基线运行中…"
            : !cycle.suiteId
                ? "未建任务集"
                : !cycleSuite
                    ? "任务集缺失"
                    : cycle.baselineStale
                        ? "基线已过期，需重跑"
                        : cycle.baselineRunId
                            ? `基线 ${fmtScore(cycle.baselineScore)}`
                            : `${cycleSuite.tasks.length} 题 · 未跑基线`,
        evolve: cycleEvolutions.some((e) => e.status === "queued" || e.status === "running")
            ? "演化进行中"
            : candidateJob
                ? "生成候选中…"
                : (activeReport?.candidates.length ?? 0) > 0
                    ? `${activeReport?.candidates.length} 个候选`
                    : "尚未生成候选",
        approve: postCheckJob
            ? "上线后复测中…"
            : cycle.promotedProposalId
                ? (cycle.postPromotionRunId ? "已上线并复测" : "已上线 · 待复测")
                : (cycleProposals.some((p) => p.status === "passed")
                    || cycleEvolutions.some((e) => e.candidates.some((c) => c.feasible && !c.error && !c.proposalId)))
                    ? "有候选可上线"
                    : (activeReport?.candidates.length ?? 0) > 0
                        ? "候选待处理"
                        : "暂无候选",
    };

    // --- shared render helpers ---
    const renderDiagnosisBody = (diagnosis: EvalDiagnosis) => {
        const draftCount = diagnosis.taskDrafts?.length ?? 0;
        const pendingExpectations = (diagnosis.taskDrafts ?? []).some((t) => (t.expectations ?? []).some((e) => !e.confirmed));
        return (
            <>
                <div data-testid="diagnosis-summary" className="text-xs text-foreground">
                    <span className="text-muted">{`${zh.evalsDiagnosisSummaryPrefix}：`}</span>
                    {diagnosis.summary}
                </div>
                <div className="text-[11px] text-muted">
                    {`${zh.evalsDiagnosisSourcePrefix}：${diagnosis.source.sessionId}`}
                    {diagnosis.source.turnRange
                        ? ` · ${zh.evalsDiagnosisTurnPrefix} ${diagnosis.source.turnRange.from}-${diagnosis.source.turnRange.to} ${zh.evalsDiagnosisTurnSuffix}`
                        : ""}
                    {diagnosis.source.problemNote ? ` · ${zh.evalsDiagnosisProblemPrefix}：${diagnosis.source.problemNote}` : ""}
                </div>
                {diagnosis.generationStage && (
                    <div data-testid="diagnosis-generation-stage" className="rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent-soft-foreground">
                        <span className="font-medium">{diagnosisStageLabel(diagnosis.generationStage.phase)}</span>
                        <span className="ml-1 break-words">{diagnosis.generationStage.message}</span>
                        <span className="ml-2 text-[11px]">
                            {`本阶段已用 ${Math.max(0, Math.round((nowTick - diagnosis.generationStage.updatedAt) / 1000))}s`}
                        </span>
                    </div>
                )}
                <div>
                    <div className="text-[11px] font-medium text-muted">{zh.evalsDiagnosisFindingsPrefix}</div>
                    {diagnosis.findings.length === 0 ? (
                        <div className="text-xs text-muted">{zh.evalsDiagnosisNoFindings}</div>
                    ) : (
                        <ul className="mt-1 flex flex-col gap-1.5">
                            {diagnosis.findings.map((finding) => (
                                <li key={finding.id} data-testid="diagnosis-finding" className="rounded-xl bg-surface-secondary px-2.5 py-1.5 text-xs">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <Chip color={finding.category === "mcp" ? "warning" : finding.category === "unactionable" ? "default" : "accent"} variant="soft" size="sm">
                                            {rootCauseLabel(finding.category)}
                                        </Chip>
                                        <span className="text-muted">{`${zh.evalsDiagnosisTurnPrefix} ${finding.turnIndex} ${zh.evalsDiagnosisTurnSuffix}`}</span>
                                        <span className="text-[11px] text-muted">{`${Math.round(finding.confidence * 100)}%`}</span>
                                        {(finding.observableCheck || finding.expectation) && (
                                            <Chip color="default" variant="soft" size="sm">
                                                {`${zh.evalsDiagnosisExpectationPrefix}：${finding.observableCheck ? checkLabel(finding.observableCheck) : finding.expectation}`}
                                            </Chip>
                                        )}
                                        {(finding.suggestedTargets ?? []).map((slot, i) => (
                                            <Chip key={`${slot.target}-${slot.name ?? i}`} color="default" variant="soft" size="sm">
                                                {`${zh.evalsDiagnosisSuggestedTargetsPrefix}：${candidateTargetLabel(slot.target, slot.target.endsWith("_skill") ? "skill" : "prompt", undefined)}${slot.name ? `「${slot.name}」` : ""}`}
                                            </Chip>
                                        ))}
                                    </div>
                                    <div className="mt-1 text-foreground">{finding.rootCause}</div>
                                    {finding.suggestion && (
                                        <div className="mt-0.5 text-muted">{`${zh.evalsDiagnosisSuggestionPrefix}：${finding.suggestion}`}</div>
                                    )}
                                    {finding.evidence.length > 0 && (
                                        <ul className="mt-0.5 flex flex-col gap-0.5 text-[11px] text-muted">
                                            {finding.evidence.map((ev, i) => (
                                                <li key={i} className="break-words">
                                                    {`${zh.evalsDiagnosisEvidencePrefix}：${ev.excerpt}${ev.entryId ? `（${ev.entryId}）` : ""}`}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
                <div data-testid="diagnosis-task-drafts" className="text-[11px] text-muted">
                    {draftCount > 0 ? (
                        <>
                            <span>{`${zh.evalsDiagnosisTaskDraftsPrefix}：${diagnosis.taskDrafts!.map((t) => t.id).join(", ")}`}</span>
                            {pendingExpectations && <span className="ml-1">{zh.evalsDiagnosisTaskDraftsPending}</span>}
                        </>
                    ) : (
                        <span>{zh.evalsDiagnosisNoTaskDrafts}</span>
                    )}
                    {diagnosis.adviceIds && diagnosis.adviceIds.length > 0 && (
                        <span className="ml-2">{`${zh.evalsDiagnosisAdvicePrefix}：${diagnosis.adviceIds.length}`}</span>
                    )}
                </div>
            </>
        );
    };
    const renderImportSection = () => (
        <Card data-testid="cycle-import-section" className="gap-3 p-4">
            <details
                data-testid="eval-import-advanced"
                open={importOpen}
                onToggle={(e) => setImportOpen((e.target as HTMLDetailsElement).open)}
            >
                <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
                    {zh.cycleImportToggle}
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                    <div className="text-[11px] text-muted">{zh.cycleImportHint}</div>
                    <form onSubmit={(e) => void runCycleImport(e)} className="flex flex-col gap-3">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="flex flex-col gap-1.5">
                                <Label className="text-xs text-muted">{zh.evalsImportSuiteId}</Label>
                                <Input
                                    data-testid="eval-import-suite-id"
                                    type="text"
                                    variant="secondary"
                                    fullWidth
                                    value={importForm.suiteId}
                                    onChange={(e) => setImportForm({ ...importForm, suiteId: e.target.value })}
                                    className="font-mono text-sm"
                                />
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <Label className="text-xs text-muted">{zh.evalsImportName}</Label>
                                <Input
                                    data-testid="eval-import-name"
                                    type="text"
                                    variant="secondary"
                                    fullWidth
                                    value={importForm.name}
                                    onChange={(e) => setImportForm({ ...importForm, name: e.target.value })}
                                />
                            </div>
                        </div>
                        <div className="flex flex-col gap-1.5">
                            <Label className="text-xs text-muted">{zh.evalsImportChecks}</Label>
                            <TextArea
                                data-testid="eval-import-checks"
                                variant="secondary"
                                fullWidth
                                value={importForm.checksText}
                                onChange={(e) => setImportForm({ ...importForm, checksText: e.target.value })}
                                placeholder={zh.evalsImportChecksPlaceholder}
                                rows={2}
                                className="resize-y"
                            />
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="flex flex-col gap-1.5">
                                <Label className="text-xs text-muted">{zh.evalsImportTurnFrom}</Label>
                                <Input
                                    data-testid="eval-import-turn-from"
                                    type="number"
                                    min={1}
                                    variant="secondary"
                                    fullWidth
                                    value={importForm.turnFrom}
                                    onChange={(e) => setImportForm({ ...importForm, turnFrom: e.target.value })}
                                    placeholder={zh.evalsImportTurnRangePlaceholder}
                                />
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <Label className="text-xs text-muted">{zh.evalsImportTurnTo}</Label>
                                <Input
                                    data-testid="eval-import-turn-to"
                                    type="number"
                                    min={1}
                                    variant="secondary"
                                    fullWidth
                                    value={importForm.turnTo}
                                    onChange={(e) => setImportForm({ ...importForm, turnTo: e.target.value })}
                                    placeholder={zh.evalsImportTurnRangePlaceholder}
                                />
                            </div>
                        </div>
                        <div className="text-[11px] text-muted">{zh.evalsImportTurnRangeHint}</div>
                        <CheckboxField
                            testId="eval-import-all-turns"
                            isSelected={importForm.includeAllTurns}
                            onChange={(selected) => setImportForm({ ...importForm, includeAllTurns: selected })}
                        >
                            <span className="text-xs text-foreground">{zh.evalsImportAllTurns}</span>
                        </CheckboxField>
                        <CheckboxField
                            testId="eval-import-problematic"
                            isSelected={importForm.problematic}
                            onChange={(selected) => setImportForm({ ...importForm, problematic: selected })}
                        >
                            <span className="text-xs text-foreground">{zh.evalsImportProblematic}</span>
                        </CheckboxField>
                        {importError && <AlertBox status="danger" testId="eval-import-error">{importError}</AlertBox>}
                        <div>
                            <Button
                                type="submit"
                                size="sm"
                                variant="outline"
                                data-testid="eval-import-submit"
                                isDisabled={importBusy || readOnly}
                            >
                                {importBusy ? zh.cycleImportSubmitting : zh.cycleImportSubmit}
                            </Button>
                        </div>
                    </form>
                </div>
            </details>
        </Card>
    );
    const renderSuiteTasks = (suite: EvalSuite) => (
        <ul className="flex flex-col gap-1.5">
            {suite.tasks.map((task) => {
                const replayEntries = task.mcpReplay ?? [];
                const replayCallIds = replayEntries.map((entry) => entry.callId).filter((id): id is string => Boolean(id));
                const replayAllHaveCallId = replayEntries.length > 0 && replayCallIds.length === replayEntries.length;
                const replayKey = replayKeyFor(suite.id, task.id);
                const replaySelected = replayDraft[replayKey]
                    ?? (task.mcpReplaySelection?.mode === "recorded" ? (task.mcpReplaySelection.includeCallIds ?? replayCallIds) : replayCallIds);
                const needsExpectationConfirm = Boolean(task.expectations?.some((e) => !e.confirmed));
                const hasOnlyPlaceholder = task.checks.every((check) => isPlaceholderEvalCheck(check));
                const editing = editingTaskKey === task.id && taskDraft !== null;
                const saving = busy === `task:${suite.id}:${task.id}:edit`;
                const context = task.context ?? [];
                return (
                    <li key={task.id} data-testid="eval-suite-task" data-task-id={task.id} className="rounded-xl bg-surface-secondary px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono font-medium text-foreground">{task.id}</span>
                                    {task.name && <span className="text-foreground">{task.name}</span>}
                                    {task.skill && <span className="font-mono text-muted">{`/skill:${task.skill}`}</span>}
                                    {task.split && (
                                        <span data-testid="eval-task-split">
                                            <Chip color="accent" variant="soft" size="sm">{`${zh.evalsTaskSplitPrefix}${splitLabel(task.split)}`}</Chip>
                                        </span>
                                    )}
                                    {task.rootCause && (
                                        <span data-testid="eval-task-root-cause">
                                            <Chip color={task.rootCause === "mcp" ? "warning" : "default"} variant="soft" size="sm">
                                                {`${zh.evalsRootCausePrefix}${rootCauseLabel(task.rootCause)}`}
                                            </Chip>
                                        </span>
                                    )}
                                    {contextSummary(task.context) && (
                                        <span data-testid="eval-task-context" className="text-[11px] text-muted">{contextSummary(task.context)}</span>
                                    )}
                                    {expectationsSummary(task.expectations) && (
                                        <span data-testid="eval-task-expectations" className="text-[11px] text-muted">
                                            {expectationsSummary(task.expectations)}
                                        </span>
                                    )}
                                    {task.mcpReplaySelection && (
                                        <span data-testid="eval-task-replay-selection" className="text-[11px] text-muted">
                                            {`${task.mcpReplaySelection.mode === "baseline_mock" ? zh.evalsReplaySelectionBaseline : zh.evalsReplaySelectionRecorded} · ${task.mcpReplaySelection.confirmed ? zh.evalsReplaySelectionConfirmed : zh.evalsReplaySelectionUnconfirmed}`}
                                        </span>
                                    )}
                                </div>
                                <div className="mt-0.5 break-words text-muted">{task.prompt}</div>
                                <div data-testid="eval-task-checks" className="mt-0.5 flex flex-wrap items-center gap-1 break-words text-[11px] text-muted">
                                    {task.checks.map((check, index) => (
                                        <span key={index} className={isPlaceholderEvalCheck(check) ? "text-warning-soft-foreground" : ""}>
                                            {`${index > 0 ? "；" : ""}${checkLabel(check)}`}
                                        </span>
                                    ))}
                                    {hasOnlyPlaceholder && (
                                        <span data-testid="eval-task-placeholder-warning">
                                            <Chip color="warning" variant="soft" size="sm">{zh.taskCheckPlaceholder}</Chip>
                                        </span>
                                    )}
                                </div>
                                {hasOnlyPlaceholder && (
                                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-warning-soft-foreground">
                                        <span>{suite.tasks.length > 1 ? zh.taskCheckPlaceholderHint : zh.taskCheckPlaceholderHintSingle}</span>
                                        {!readOnly && suite.tasks.length > 1 && (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                data-testid="eval-task-remove-unverifiable"
                                                isDisabled={busy !== null}
                                                onPress={() => void removeUnverifiableTask(suite, task)}
                                            >
                                                {zh.taskRemove}
                                            </Button>
                                        )}
                                    </div>
                                )}
                            </div>
                            {!readOnly && !editing && (
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid="eval-task-edit"
                                    isDisabled={busy !== null}
                                    onPress={() => startTaskEdit(task)}
                                >
                                    {zh.taskEdit}
                                </Button>
                            )}
                        </div>
                        {context.length > 0 && (
                            <details data-testid="eval-task-context-details" className="mt-1 text-[11px] text-muted">
                                <summary className="cursor-pointer select-none">{zh.taskContextToggle.replace("{n}", String(context.length))}</summary>
                                <ul className="mt-1 flex flex-col gap-0.5 rounded-lg bg-surface p-2">
                                    {context.map((msg, index) => (
                                        <li key={index} className="break-words">
                                            <span className="font-medium text-foreground">{msg.role === "user" ? "用户" : "助手"}：</span>
                                            {msg.text}
                                        </li>
                                    ))}
                                </ul>
                            </details>
                        )}
                        {editing && taskDraft && (
                            <div data-testid="eval-task-editor" className="mt-2 flex flex-col gap-2 rounded-xl border border-accent/40 bg-surface p-3">
                                <div className="text-[11px] font-semibold text-foreground">{zh.taskEditTitle}</div>
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                    <div className="flex flex-col gap-1">
                                        <Label className="text-[11px] text-muted">{zh.taskSplitLabel}</Label>
                                        <select
                                            data-testid="eval-task-edit-split"
                                            value={taskDraft.split}
                                            onChange={(e) => setTaskDraft({ ...taskDraft, split: e.target.value as EvalTaskSplit | "" })}
                                            className="h-8 rounded-lg border border-border bg-surface px-2 text-xs text-foreground outline-none focus:border-accent"
                                        >
                                            <option value="">{zh.taskSplitUnset}</option>
                                            <option value="target">{zh.evalsSplitTarget}</option>
                                            <option value="regression">{zh.evalsSplitRegression}</option>
                                            <option value="holdout">{zh.evalsSplitHoldout}</option>
                                        </select>
                                    </div>
                                    <div className="flex flex-col gap-1">
                                        <Label className="text-[11px] text-muted">{zh.taskRootCauseLabel}</Label>
                                        <select
                                            data-testid="eval-task-edit-root-cause"
                                            value={taskDraft.rootCause}
                                            onChange={(e) => setTaskDraft({ ...taskDraft, rootCause: e.target.value as EvalTaskRootCause | "" })}
                                            className="h-8 rounded-lg border border-border bg-surface px-2 text-xs text-foreground outline-none focus:border-accent"
                                        >
                                            <option value="">{zh.taskRootCauseUnset}</option>
                                            <option value="skill">{zh.evalsRootCauseSkill}</option>
                                            <option value="prompt">{zh.evalsRootCausePrompt}</option>
                                            <option value="mcp">{zh.evalsRootCauseMcp}</option>
                                            <option value="mixed">{zh.evalsRootCauseMixed}</option>
                                            <option value="unactionable">{zh.evalsRootCauseUnactionable}</option>
                                        </select>
                                    </div>
                                </div>
                                <div className="flex flex-col gap-1.5">
                                    <div className="text-[11px] font-medium text-muted">{zh.taskChecksLabel}</div>
                                    {taskDraft.checks.map((check, index) => (
                                        <div
                                            key={index}
                                            data-testid="eval-task-check-row"
                                            className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-1.5"
                                        >
                                            <select
                                                aria-label={zh.taskChecksLabel}
                                                data-testid={`eval-task-check-type-${index}`}
                                                value={check.type}
                                                onChange={(e) => {
                                                    const next = [...taskDraft.checks];
                                                    next[index] = convertCheckType(check, e.target.value as EvalCheck["type"]);
                                                    setTaskDraft({ ...taskDraft, checks: next });
                                                }}
                                                className="h-7 rounded-lg border border-border bg-surface px-1.5 text-[11px] text-foreground outline-none focus:border-accent"
                                            >
                                                {CHECK_TYPE_OPTIONS.map((type) => (
                                                    <option key={type} value={type}>{checkTypeLabel(type)}</option>
                                                ))}
                                            </select>
                                            {check.type !== "structured_output" && (
                                                <Input
                                                    data-testid={`eval-task-check-value-${index}`}
                                                    type="text"
                                                    variant="secondary"
                                                    fullWidth
                                                    value={checkTextValue(check)}
                                                    onChange={(e) => {
                                                        const next = [...taskDraft.checks];
                                                        next[index] = withCheckText(check, e.target.value);
                                                        setTaskDraft({ ...taskDraft, checks: next });
                                                    }}
                                                    placeholder={
                                                        check.type === "regex"
                                                            ? zh.taskCheckPatternLabel
                                                            : check.type === "tool_succeeded" || check.type === "tool_called" || check.type === "tool_not_called"
                                                                ? zh.taskCheckToolNameLabel
                                                                : zh.taskCheckValueLabel
                                                    }
                                                    className="min-w-[160px] flex-1 text-xs"
                                                />
                                            )}
                                            {check.type === "structured_output" && (
                                                <textarea
                                                    data-testid={`eval-task-check-structured-${index}`}
                                                    aria-label={zh.taskCheckStructuredLabel}
                                                    value={checkTextValue(check)}
                                                    onChange={(e) => {
                                                        const next = [...taskDraft.checks];
                                                        next[index] = { ...check, structuredText: e.target.value };
                                                        setTaskDraft({ ...taskDraft, checks: next });
                                                    }}
                                                    rows={5}
                                                    placeholder={zh.taskCheckStructuredPlaceholder}
                                                    className="min-h-[96px] w-full rounded-lg border border-border bg-surface p-2 font-mono text-[11px] text-foreground outline-none focus:border-accent"
                                                />
                                            )}
                                            {check.type === "tool_succeeded" && (
                                                <Input
                                                    aria-label={zh.taskCheckArgsLabel}
                                                    placeholder={zh.taskCheckArgsPlaceholder}
                                                    value={check.argsText ?? (check.args ? JSON.stringify(check.args) : "")}
                                                    onChange={(e) => {
                                                        const next = [...taskDraft.checks];
                                                        next[index] = { ...check, argsText: e.target.value };
                                                        setTaskDraft({ ...taskDraft, checks: next });
                                                    }}
                                                />
                                            )}
                                            {check.type === "regex" && (
                                                <Input
                                                    data-testid={`eval-task-check-flags-${index}`}
                                                    type="text"
                                                    variant="secondary"
                                                    value={checkFlagsValue(check)}
                                                    onChange={(e) => {
                                                        const next = [...taskDraft.checks];
                                                        next[index] = withCheckFlags(check, e.target.value);
                                                        setTaskDraft({ ...taskDraft, checks: next });
                                                    }}
                                                    placeholder={zh.taskCheckFlagsLabel}
                                                    className="w-20 text-xs"
                                                />
                                            )}
                                            {isPlaceholderEvalCheck(check) && (
                                                <Chip color="warning" variant="soft" size="sm">{zh.taskCheckPlaceholder}</Chip>
                                            )}
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                data-testid={`eval-task-check-remove-${index}`}
                                                isDisabled={saving || taskDraft.checks.length <= 1}
                                                onPress={() => setTaskDraft({ ...taskDraft, checks: taskDraft.checks.filter((_, i) => i !== index) })}
                                                className="text-danger"
                                            >
                                                {zh.taskRemoveCheck}
                                            </Button>
                                        </div>
                                    ))}
                                    <div>
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            data-testid="eval-task-check-add"
                                            isDisabled={saving || taskDraft.checks.length >= 50}
                                            onPress={() => setTaskDraft({
                                                ...taskDraft,
                                                checks: [...taskDraft.checks, { type: "contains", value: "", caseSensitive: false }],
                                            })}
                                        >
                                            {zh.taskAddCheck}
                                        </Button>
                                    </div>
                                </div>
                                <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2" data-testid="eval-task-calibration">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="text-[11px] font-medium text-muted">{zh.taskCalibrationLabel}</div>
                                        {taskDraft.calibration ? (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                data-testid="eval-task-calibration-remove"
                                                isDisabled={saving}
                                                onPress={() => setTaskDraft({ ...taskDraft, calibration: null })}
                                            >
                                                {zh.taskCalibrationRemove}
                                            </Button>
                                        ) : (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                data-testid="eval-task-calibration-add"
                                                isDisabled={saving}
                                                onPress={() => setTaskDraft({
                                                    ...taskDraft,
                                                    calibration: { positiveText: "", negativeText: "", positiveToolCalls: [], negativeToolCalls: [] },
                                                })}
                                            >
                                                {zh.taskCalibrationAdd}
                                            </Button>
                                        )}
                                    </div>
                                    {taskDraft.calibration ? (
                                        <>
                                            <Label className="text-[11px] text-muted">{zh.taskCalibrationPositiveLabel}</Label>
                                            <Input
                                                data-testid="eval-task-calibration-positive"
                                                type="text"
                                                variant="secondary"
                                                fullWidth
                                                value={taskDraft.calibration.positiveText}
                                                onChange={(e) => setTaskDraft({
                                                    ...taskDraft,
                                                    calibration: { ...taskDraft.calibration!, positiveText: e.target.value },
                                                })}
                                                placeholder={zh.taskCalibrationPositivePlaceholder}
                                                className="text-xs"
                                            />
                                            <Label className="text-[11px] text-muted">{zh.taskCalibrationNegativeLabel}</Label>
                                            <Input
                                                data-testid="eval-task-calibration-negative"
                                                type="text"
                                                variant="secondary"
                                                fullWidth
                                                value={taskDraft.calibration.negativeText}
                                                onChange={(e) => setTaskDraft({
                                                    ...taskDraft,
                                                    calibration: { ...taskDraft.calibration!, negativeText: e.target.value },
                                                })}
                                                placeholder={zh.taskCalibrationNegativePlaceholder}
                                                className="text-xs"
                                            />
                                            <div className="text-[11px] text-muted">{zh.taskCalibrationHint}</div>
                                            {(() => {
                                                const preview = previewCalibration(taskDraft.checks, taskDraft.calibration);
                                                if (!preview.hasChecks) return null;
                                                return (
                                                    <div className="flex flex-col gap-1 rounded-lg border border-border bg-background/40 p-2 text-[11px]" data-testid="eval-task-calibration-preview">
                                                        <div
                                                            data-testid="eval-task-calibration-positive-status"
                                                            className={preview.positivePassed ? "text-success" : "text-danger"}
                                                        >
                                                            {preview.positivePassed ? zh.taskCalibrationPositivePass : zh.taskCalibrationPositiveFail}
                                                        </div>
                                                        {preview.positiveFailed.length > 0 && (
                                                            <ul className="flex flex-col gap-0.5 pl-4 text-muted">
                                                                {preview.positiveFailed.map((result, index) => (
                                                                    <li key={index} className="list-disc break-words">
                                                                        {`${checkLabel(result.check)}${result.detail ? `：${result.detail}` : ""}`}
                                                                    </li>
                                                                ))}
                                                            </ul>
                                                        )}
                                                        <div
                                                            data-testid="eval-task-calibration-negative-status"
                                                            className={!preview.negativePassed ? "text-success" : "text-danger"}
                                                        >
                                                            {preview.negativePassed ? zh.taskCalibrationNegativePass : zh.taskCalibrationNegativeFail}
                                                        </div>
                                                        {preview.negativePassedChecks.length > 0 && (
                                                            <ul className="flex flex-col gap-0.5 pl-4 text-muted">
                                                                {preview.negativePassedChecks.map((result, index) => (
                                                                    <li key={index} className="list-disc break-words">
                                                                        {`${zh.taskCalibrationNegativePassedChecks}：${checkLabel(result.check)}`}
                                                                    </li>
                                                                ))}
                                                            </ul>
                                                        )}
                                                        {preview.issue && (
                                                            <div className="text-danger" data-testid="eval-task-calibration-issue">{preview.issue}</div>
                                                        )}
                                                    </div>
                                                );
                                            })()}
                                        </>
                                    ) : (
                                        <div className="text-[11px] text-muted">{zh.taskCalibrationNone}</div>
                                    )}
                                </div>
                                {taskEditError && <AlertBox status="danger" testId="eval-task-edit-error">{taskEditError}</AlertBox>}
                                <div className="flex flex-wrap items-center gap-2">
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        data-testid="eval-task-edit-save"
                                        isDisabled={saving || busy !== null}
                                        onPress={() => void saveTaskEdit(suite, task)}
                                    >
                                        {saving ? zh.taskEditSaving : zh.taskEditSave}
                                    </Button>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        data-testid="eval-task-edit-cancel"
                                        isDisabled={saving}
                                        onPress={() => {
                                            setEditingTaskKey(null);
                                            setTaskDraft(null);
                                            setTaskEditError(null);
                                        }}
                                    >
                                        {zh.taskEditCancel}
                                    </Button>
                                </div>
                            </div>
                        )}
                        {task.mcpReplay && task.mcpReplay.length > 0 && (
                            <div data-testid="eval-task-mcp-replay" className="mt-0.5 break-words text-[11px] text-muted">
                                {`${zh.evalsReplaySummary}：${[...new Set(task.mcpReplay.map((r) => r.tool))].join("、")}（${task.mcpReplay.length} ${zh.evalsReplayCalls}）`}
                            </div>
                        )}
                        {needsExpectationConfirm && !hasOnlyPlaceholder && (
                            <div className="mt-1">
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid="eval-task-confirm-expectations"
                                    isDisabled={busy !== null || readOnly}
                                    onPress={() => void confirmExpectations(suite.id, task.id)}
                                >
                                    {zh.evalsTaskConfirmExpectations}
                                </Button>
                            </div>
                        )}
                        {replayEntries.length > 0 && (
                            <details data-testid="eval-replay-picker" className="mt-1">
                                <summary className="cursor-pointer text-[11px] text-muted">{zh.evalsReplayPickerTitle}</summary>
                                <div className="mt-1 flex flex-col gap-1">
                                    <div className="text-[11px] text-muted">{zh.evalsReplayPickerHint}</div>
                                    {replayAllHaveCallId ? (
                                        replayEntries.map((entry) => (
                                            <CheckboxField
                                                key={entry.callId}
                                                testId={`eval-replay-call-${entry.callId}`}
                                                isSelected={replaySelected.includes(entry.callId!)}
                                                onChange={() => toggleReplayCall(replayKey, entry.callId!, replayCallIds)}
                                            >
                                                <span className="break-words text-[11px] text-foreground">{replayEntrySummary(entry)}</span>
                                            </CheckboxField>
                                        ))
                                    ) : (
                                        <div className="text-[11px] text-muted">{zh.evalsReplayPickerNoCallId}</div>
                                    )}
                                    <div>
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            data-testid="eval-replay-confirm"
                                            isDisabled={busy !== null || readOnly}
                                            onPress={() => void confirmReplaySelection(suite, task)}
                                        >
                                            {busy === `task:${suite.id}:${task.id}:replay`
                                                ? zh.evalsReplayPickerConfirming
                                                : replayAllHaveCallId
                                                    ? zh.evalsReplayPickerConfirm
                                                    : zh.evalsReplayPickerConfirmAll}
                                        </Button>
                                    </div>
                                </div>
                            </details>
                        )}
                    </li>
                );
            })}
        </ul>
    );
    const renderDiagnosisRecord = (diagnosis: EvalDiagnosis) => {
        const linkedCycles = (cycles ?? []).filter((c) => c.diagnosisId === diagnosis.id);
        const draftCount = diagnosis.taskDrafts?.length ?? 0;
        const collapsed = Boolean(collapsedDiagnoses[diagnosis.id]);
        const deleteBusy = busy === `diagnosis:${diagnosis.id}:delete`;
        return (
            <Card key={diagnosis.id} data-testid="eval-diagnosis-card" data-diagnosis={diagnosis.id} className="gap-2 p-4">
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs text-muted">{diagnosis.id}</span>
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(diagnosis.scenarioId)}`}</Chip>
                    {diagnosis.model && <Chip color="default" variant="soft" size="sm" className="font-mono">{diagnosis.model}</Chip>}
                    <span data-testid="diagnosis-created" className="text-[11px] text-muted">
                        {`${zh.evalsDiagnosisCreatedPrefix} ${new Date(diagnosis.createdAt).toLocaleString()}`}
                    </span>
                    <div className="ml-auto flex items-center gap-1.5">
                        <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid="diagnosis-toggle"
                            aria-expanded={!collapsed}
                            onPress={() => setCollapsedDiagnoses((prev) => ({ ...prev, [diagnosis.id]: !prev[diagnosis.id] }))}
                        >
                            {collapsed ? zh.evalsDiagnosisExpand : zh.evalsDiagnosisCollapse}
                        </Button>
                        <button
                            type="button"
                            data-testid="diagnosis-delete"
                            disabled={busy !== null}
                            onClick={() => void deleteDiagnosis(diagnosis)}
                            className="rounded-full border border-danger/40 px-2.5 py-1 text-xs font-medium text-danger transition hover:bg-danger-soft disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {deleteBusy ? zh.evalsDiagnosisDeleting : zh.evalsDiagnosisDelete}
                        </button>
                    </div>
                </div>
                {collapsed ? (
                    <>
                        <div data-testid="diagnosis-summary" className="text-xs text-foreground">
                            <span className="text-muted">{`${zh.evalsDiagnosisSummaryPrefix}：`}</span>
                            {diagnosis.summary}
                        </div>
                        <div data-testid="diagnosis-collapsed-hint" className="text-[11px] text-muted">
                            {`${diagnosis.findings.length} ${zh.evalsDiagnosisFindingsPrefix} · ${draftCount} ${zh.evalsDiagnosisTaskDraftsPrefix}`}
                            {diagnosis.adviceIds && diagnosis.adviceIds.length > 0 ? ` · ${diagnosis.adviceIds.length} ${zh.evalsDiagnosisAdvicePrefix}` : ""}
                        </div>
                    </>
                ) : (
                    renderDiagnosisBody(diagnosis)
                )}
                <div data-testid="diagnosis-linked-cycles" className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                    {linkedCycles.length === 0 ? (
                        <span>{zh.cycleDiagnosisNoCycles}</span>
                    ) : (
                        <>
                            <span>{`${zh.cycleDiagnosisLinkedCycles}：`}</span>
                            {linkedCycles.map((c) => (
                                <button
                                    key={c.id}
                                    type="button"
                                    data-testid="diagnosis-linked-cycle"
                                    onClick={() => navigate(`/evals/cycles/${encodeURIComponent(c.id)}/analyze`)}
                                    className="rounded-full border border-border px-2.5 py-0.5 text-[11px] text-foreground transition hover:bg-surface-secondary"
                                >
                                    {c.title}
                                </button>
                            ))}
                        </>
                    )}
                </div>
            </Card>
        );
    };
    const renderEvolutionCard = (evolution: EvolutionRun) => {
        const isActive = evolution.status === "queued" || evolution.status === "running";
        const events = evolution.events ?? [];
        const canCancel = isActive;
        const canResume = (evolution.status === "failed" || evolution.status === "cancelled" || evolution.status === "paused") && evolution.candidates.length > 0;
        return (
            <Card
                key={evolution.id}
                data-testid="eval-evolution-card"
                data-evolution={evolution.id}
                data-status={evolution.status}
                className="gap-2 p-4"
            >
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs text-muted">{evolution.id}</span>
                    {evolution.scenarioId && (
                        <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(evolution.scenarioId)}`}</Chip>
                    )}
                    <Chip color="default" variant="soft" size="sm" className="font-mono">{evolution.suiteId}</Chip>
                    <span data-testid="evolution-status">
                        <Chip color={evolutionStatusColor(evolution.status)} variant="soft" size="sm">
                            {evolutionStatusLabel(evolution.status)}
                        </Chip>
                    </span>
                    <span data-testid="evolution-mcp-source">
                        <Chip color={evolution.mcpMock ? "warning" : "default"} variant="soft" size="sm">
                            {`${zh.evalsEvolutionMcpSourcePrefix}：${evolution.mcpMock ? zh.evalsEvolutionMcpBaseline : zh.evalsEvolutionMcpRecorded}`}
                        </Chip>
                    </span>
                    <Chip color="default" variant="soft" size="sm">
                        {`${zh.evalsEvolutionGenerationPrefix} ${evolution.generation}/${evolution.budget.maxGenerations}`}
                    </Chip>
                    {evolution.cost && (
                        <span data-testid="evolution-cost" className="text-[11px] text-muted">
                            {`${zh.evalsEvolutionCostPrefix}：评测 ${evolution.cost.evalRuns}/${evolution.budget.maxEvalRuns} · 反思 ${evolution.cost.reflectionCalls}`}
                            {evolution.cost.wallClockMs !== undefined ? ` · ${evolution.cost.wallClockMs}ms` : ""}
                        </span>
                    )}
                    {evolution.stopReason && (
                        <span data-testid="evolution-stop-reason" className="text-[11px] text-muted">
                            {`${zh.evalsEvolutionStopPrefix}：${evolution.stopReason}`}
                        </span>
                    )}
                </div>
                {evolution.error && <AlertBox status="danger" testId="evolution-error">{evolution.error}</AlertBox>}
                {evolution.status === "queued" && !evolution.stage && (
                    <div data-testid="evolution-stage" className="rounded-xl bg-surface-secondary px-3 py-2 text-xs text-muted">
                        {zh.evalsEvolutionStatusQueued}
                    </div>
                )}
                {evolution.stage && isActive && (() => {
                    const stage = evolution.stage!;
                    const done = stage.evalRuns ?? evolution.cost?.evalRuns ?? 0;
                    const total = Math.max(1, stage.maxEvalRuns ?? evolution.budget.maxEvalRuns);
                    const pct = Math.min(100, Math.round((done / total) * 100));
                    const elapsedSec = Math.max(0, Math.round((nowTick - evolution.startedAt) / 1000));
                    const stepStart = stage.stepStartedAt ?? stage.updatedAt;
                    const stepElapsedSec = Math.max(0, Math.round((nowTick - stepStart) / 1000));
                    const sinceUpdateSec = Math.max(0, Math.round((nowTick - stage.updatedAt) / 1000));
                    const completedCount = evolution.candidates.filter((c) => !c.evaluating).length;
                    const evaluatingCount = evolution.candidates.filter((c) => c.evaluating).length;
                    const currentCandidate = stage.candidateId ? evolution.candidates.find((c) => c.id === stage.candidateId) : null;
                    const showWaitingHint = sinceUpdateSec >= 10;
                    const candidateName = currentCandidate?.name ? `「${currentCandidate.name}」` : "";
                    return (
                        <div data-testid="evolution-stage" className="rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent-soft-foreground">
                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium">{evolutionPhaseLabel(stage.phase)}</span>
                                <span className="break-words">{stage.message}</span>
                                <span className="ml-auto text-[11px]">
                                    {`${zh.evalsEvolutionStepElapsedPrefix} ${stepElapsedSec}s · ${zh.evalsEvolutionTotalElapsedPrefix} ${elapsedSec}s`}
                                </span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface">
                                <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                                <span>
                                    {`评测运行 ${done}/${total} · 候选 ${completedCount} 完成${evaluatingCount > 0 ? ` · ${evaluatingCount} 个评估中` : ""}`}
                                </span>
                                {currentCandidate && (
                                    <span data-testid="evolution-stage-candidate">
                                        {`${zh.evalsEvolutionCurrentCandidate}：${currentCandidate.id} · ${evolutionOriginLabel(currentCandidate.origin)} · ${candidateTargetLabel(currentCandidate.target, currentCandidate.kind, evolution.scenarioId)}${candidateName}`}
                                    </span>
                                )}
                                {stage.taskId && (
                                    <span data-testid="evolution-stage-task">
                                        {`${zh.evalsEvolutionCurrentTask}：${stage.taskId}${stage.taskIndex !== undefined && stage.taskTotal !== undefined ? `（${Math.min(stage.taskTotal, stage.taskIndex + 1)}/${stage.taskTotal}）` : ""}`}
                                    </span>
                                )}
                            </div>
                            <div className="mt-1 text-[11px] opacity-80">
                                {`${zh.evalsEvolutionLastUpdatePrefix} ${new Date(stage.updatedAt).toLocaleTimeString()}（${sinceUpdateSec}${zh.evalsEvolutionSecondsAgoSuffix}）${showWaitingHint ? ` · ${zh.evalsEvolutionWaitingModelHint}` : ""}`}
                            </div>
                        </div>
                    );
                })()}
                {isActive && events.length > 0 && (
                    <div data-testid="evolution-event-log" className="rounded-xl border border-border bg-surface-secondary px-3 py-2 text-[11px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-muted">{`${zh.evalsEvolutionLiveLog}（${events.length}）`}</span>
                            <span className="text-muted">{zh.evalsEvolutionLiveLogHint}</span>
                        </div>
                        <ul className="mt-1 flex max-h-40 flex-col gap-1 overflow-auto">
                            {evolutionEventItems(events, 40)}
                        </ul>
                    </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                    <span>
                        {`${zh.evalsEvolutionCandidatesPrefix} ${evolution.candidates.length} 个（${zh.evalsEvolutionFeasible} ${evolution.candidates.filter((c) => c.feasible).length} 个）`}
                    </span>
                    {(evolution.status === "completed" || evolution.status === "paused") && evolution.candidates.some((c) => c.feasible) && (
                        <span>{`· 可在下方「${zh.candidateWorkbenchTitle}」查看详情并批准上线`}</span>
                    )}
                </div>
                <details data-testid="evolution-details" className="rounded-xl bg-surface-secondary px-3 py-2 text-[11px] text-muted">
                    <summary className="cursor-pointer select-none">{zh.evalsEvolutionDetailsSummary}</summary>
                    <div className="mt-2 flex flex-col gap-1.5">
                        {evolution.baselineRunId && (
                            <div data-testid="evolution-baseline" className="break-all">
                                {`${zh.evalsEvolutionBaselinePrefix}：${evolution.baselineRunId}`}
                                {evolution.fixtureSetIds && Object.keys(evolution.fixtureSetIds).length > 0
                                    ? ` · MCP 夹具：${Object.entries(evolution.fixtureSetIds).map(([taskId, setId]) => `${taskId}=${setId}`).join(", ")}`
                                    : ""}
                            </div>
                        )}
                        <div data-testid="evolution-frontier" className="break-all">
                            {`${zh.evalsEvolutionFrontierPrefix}：${evolution.frontier.length > 0 ? evolution.frontier.join(", ") : "（空）"}`}
                        </div>
                        {evolution.bestCandidateId && (
                            <div data-testid="evolution-best" className="break-all">
                                {`${zh.evalsEvolutionBestPrefix}：${evolution.bestCandidateId}`}
                            </div>
                        )}
                        <div className="flex flex-col gap-1">
                            {evolution.candidates.map((candidate) => (
                                <div
                                    key={candidate.id}
                                    data-testid="evolution-candidate"
                                    data-candidate={candidate.id}
                                    data-feasible={candidate.feasible ? "true" : "false"}
                                    className="rounded-lg bg-surface px-2 py-1"
                                >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-mono">{candidate.id}</span>
                                        <span>{evolutionOriginLabel(candidate.origin)}</span>
                                        <span>{`第 ${candidate.generation} 代`}</span>
                                        <span>{candidateTargetLabel(candidate.target, candidate.kind, evolution.scenarioId)}</span>
                                        {candidate.name && <span className="font-mono">{candidate.name}</span>}
                                        <span data-testid="evolution-candidate-score">{`可编辑均分 ${candidate.evaluating ? "-" : candidate.editableScore?.toFixed(2) ?? "-"}`}</span>
                                        {candidate.evaluating ? (
                                            <Chip color="warning" variant="soft" size="sm">
                                                {zh.evalsEvolutionEvaluating}
                                            </Chip>
                                        ) : (
                                            <Chip color={candidate.feasible ? "success" : "danger"} variant="soft" size="sm">
                                                {candidate.runId && executionErrors.has(candidate.runId) ? zh.evalsExecutionError : candidate.feasible ? zh.evalsEvolutionFeasible : zh.evalsEvolutionInfeasible}
                                            </Chip>
                                        )}
                                        {candidate.proposalId && (
                                            <span data-testid="evolution-candidate-proposal">
                                                <Chip color="accent" variant="soft" size="sm">{zh.evalsEvolutionMaterialized}</Chip>
                                            </span>
                                        )}
                                    </div>
                                    {candidate.parents.length > 0 && (
                                        <div className="break-words font-mono">{`${zh.evalsEvolutionParentsPrefix}：${candidate.parents.join(", ")}`}</div>
                                    )}
                                    {candidate.error && <div className="break-words text-danger">{candidate.error}</div>}
                                    {candidate.eliminatedBy && (
                                        <div className="break-words">{`${zh.evalsEvolutionEliminatedPrefix}：${candidate.eliminatedBy}`}</div>
                                    )}
                                </div>
                            ))}
                        </div>
                        {!isActive && events.length > 0 && (
                            <div data-testid="evolution-event-log-history">
                                <div className="font-medium">{`${zh.evalsEvolutionLiveLog}（${events.length}）`}</div>
                                <ul className="mt-1 flex max-h-48 flex-col gap-1 overflow-auto">
                                    {evolutionEventItems(events)}
                                </ul>
                            </div>
                        )}
                    </div>
                </details>
                <div className="flex flex-wrap items-center gap-2">
                    {canCancel && (
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="evolution-cancel"
                            isDisabled={busy !== null || readOnly}
                            onPress={() => void cancelEvolution(evolution)}
                        >
                            {zh.evalsEvolutionCancel}
                        </Button>
                    )}
                    {canResume && (
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="evolution-resume"
                            isDisabled={busy !== null || readOnly || evolutionBlocked}
                            onPress={() => void resumeEvolution(evolution)}
                        >
                            {zh.evalsEvolutionResume}
                        </Button>
                    )}
                </div>
            </Card>
        );
    };
    const renderAdviceCard = (item: EvalAdvice) => {
        const canApply = adviceCanApply(item);
        const locked = item.status === "applied";
        return (
            <Card key={item.id} data-testid="eval-advice-card" data-advice={item.id} data-status={item.status} className="gap-2 p-4">
                <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <span data-testid="eval-advice-scenario">
                                <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(item.scenarioId)}`}</Chip>
                            </span>
                            <Chip color="default" variant="soft" size="sm">{adviceLayerLabel(item.layer)}</Chip>
                            {item.server && <Chip color="default" variant="soft" size="sm" className="font-mono">{item.server}</Chip>}
                            {item.tool && <Chip color="default" variant="soft" size="sm" className="font-mono">{item.tool}</Chip>}
                            <Chip color="default" variant="soft" size="sm" className="font-mono">{item.category}</Chip>
                            <span data-testid="advice-status">
                                <Chip color={adviceStatusColor(item.status)} variant="soft" size="sm">{adviceStatusLabel(item.status)}</Chip>
                            </span>
                        </div>
                        <div className="mt-1 text-xs text-foreground">
                            <span className="text-muted">{`${zh.evalsAdviceFindingPrefix}：`}</span>
                            {item.finding}
                        </div>
                        <div className="mt-0.5 text-xs text-foreground">
                            <span className="text-muted">{`${zh.evalsAdviceSuggestionPrefix}：`}</span>
                            {item.suggestion}
                        </div>
                        {item.evidence.length > 0 && (
                            <ul className="mt-1 flex flex-col gap-0.5 text-[11px] text-muted">
                                {item.evidence.map((ev, i) => (
                                    <li key={i} className="break-words">
                                        {`${zh.evalsAdviceEvidencePrefix}：${ev.excerpt}${ev.entryId ? `（${ev.entryId}）` : ""}`}
                                    </li>
                                ))}
                            </ul>
                        )}
                        {!canApply && !locked && item.status !== "dismissed" && (
                            <div className="mt-1 text-[11px] text-muted">{zh.evalsAdviceAdviceOnly}</div>
                        )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="advice-accept"
                            isDisabled={busy !== null || readOnly || locked || item.status === "accepted"}
                            onPress={() => void updateAdviceStatus(item, "accepted")}
                        >
                            {zh.evalsAdviceAccept}
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid="advice-dismiss"
                            isDisabled={busy !== null || readOnly || locked || item.status === "dismissed"}
                            onPress={() => void updateAdviceStatus(item, "dismissed")}
                        >
                            {zh.evalsAdviceDismiss}
                        </Button>
                        {canApply && (
                            <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                data-testid="advice-apply"
                                isDisabled={busy !== null || readOnly}
                                onPress={() => void applyAdvice(item)}
                            >
                                {zh.evalsAdviceApply}
                            </Button>
                        )}
                    </div>
                </div>
            </Card>
        );
    };

    // --- derived lists ---
    const runsCycleFilterId = view === "runs" ? (new URLSearchParams(location.search).get("cycleId") ?? "") : "";
    const runsFilterCycle = runsCycleFilterId ? ((cycles ?? []).find((c) => c.id === runsCycleFilterId) ?? null) : null;
    const visibleRuns = (runs ?? []).filter((r) => {
        if (!matchesScenarioFilter(r.scenarioId))
            return false;
        if (!runsCycleFilterId)
            return true;
        return Boolean(runsFilterCycle?.suiteId) && r.suiteId === runsFilterCycle?.suiteId;
    });
    const visibleDiagnoses = (diagnoses ?? []).filter((d) => matchesScenarioFilter(d.scenarioId));
    const orderedCycles = [...(cycles ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
    const activeCycles = orderedCycles.filter((c) => matchesScenarioFilter(c.scenarioId) && c.status !== "archived" && c.status !== "abandoned");
    const historyCycles = orderedCycles.filter((c) => matchesScenarioFilter(c.scenarioId) && (c.status === "archived" || c.status === "abandoned"));
    const newCycleSessions = sessions.filter((s) => s.scenarioId === newCycleForm.scenarioId);
    const filteredNewCycleSessions = newCycleSessions.filter((s) => {
        const q = newCycleSearch.trim().toLowerCase();
        if (!q)
            return true;
        return (s.title?.toLowerCase().includes(q) ?? false) || s.id.toLowerCase().includes(q);
    });
    // Share the selectable historical baseline condition with the runtime: filter first, then take the newest 20.
    const baselineOptions = (runs ?? [])
        .filter((run) => !run.candidate && cycleSuite && isReportBaselineOption(run, cycleSuite))
        .slice(0, 20)
        .map((run) => ({
            runId: run.id,
            label: `${run.id} · ${run.score?.toFixed(2) ?? "-"} · ${new Date(run.startedAt).toLocaleString()}`,
        }));
    const renderCycleCard = (item: EvalCycle, history: boolean) => {
        const cardContext = buildNextActionContext(item, {
            runs: runs ?? [],
            diagnoses: diagnoses ?? [],
            suites: suites ?? [],
            proposals: proposals ?? [],
            evolutions: evolutions ?? [],
        });
        const next = getNextAction(item, cardContext);
        const outcome = cycleOutcome(item, cardContext);
        const nextStage = next.stage;
        const open = () => navigate(`/evals/cycles/${encodeURIComponent(item.id)}/${nextStage}`);
        return (
            <Card key={item.id} data-testid="eval-cycle-card" data-cycle={item.id} data-status={item.status} className="gap-2 p-4">
                <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <span className="mr-1 text-sm font-semibold text-foreground">{item.title}</span>
                            <span data-testid="cycle-status">
                                <Chip color={outcome.color} variant="soft" size="sm">{outcome.label}</Chip>
                            </span>
                            <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(item.scenarioId)}`}</Chip>
                            <Chip color="default" variant="soft" size="sm" className="font-mono">{item.id}</Chip>
                        </div>
                        {item.goal && <div className="mt-1 text-xs text-foreground">{item.goal}</div>}
                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-muted">
                            <span>{`${zh.cycleSourcePrefix}：${item.source.sessionTitle ? `${item.source.sessionTitle} · ` : ""}${item.source.sessionId}`}</span>
                            <span>{`${zh.cycleBaselineScore}：${item.baselineScore !== undefined ? item.baselineScore.toFixed(2) : "—"}`}</span>
                            <span data-testid="cycle-card-next-action">{`${zh.cycleSuggestedStagePrefix}：${next.label}`}</span>
                            {item.suiteId && <span className="font-mono">{item.suiteId}</span>}
                            <span>{`${zh.cycleUpdatedAt} ${new Date(item.updatedAt).toLocaleString()}`}</span>
                        </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button type="button" size="sm" variant="primary" data-testid="cycle-open" onPress={open}>
                            {history ? zh.cycleOpen : zh.cycleOpenSuggested}
                        </Button>
                        {!history && item.status !== "abandoned" && (
                            <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid="cycle-card-archive"
                                isDisabled={busy !== null}
                                onPress={() => void cycleAction("archive", item)}
                            >
                                {zh.cycleArchive}
                            </Button>
                        )}
                        {!history && item.status !== "promoted" && item.status !== "archived" && (
                            <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid="cycle-card-abandon"
                                isDisabled={busy !== null}
                                onPress={() => void cycleAction("abandon", item)}
                            >
                                {zh.cycleAbandon}
                            </Button>
                        )}
                        {history && (
                            <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid="cycle-card-reopen"
                                isDisabled={busy !== null}
                                onPress={() => void cycleAction("reopen", item)}
                            >
                                {zh.cycleReopen}
                            </Button>
                        )}
                        <Button
                            type="button"
                            size="sm"
                            variant="danger-soft"
                            data-testid="cycle-card-delete"
                            isDisabled={busy !== null || cycleHasActiveWork(item)}
                            onPress={() => void deleteCycleAction(item)}
                        >
                            {zh.cycleDelete}
                        </Button>
                    </div>
                </div>
            </Card>
        );
    };

    const layoutActions = (
        <Button type="button" size="sm" variant="ghost" data-testid="evals-refresh" onPress={() => void load()} className="gap-1.5">
            <RefreshCw size={14} />
            {zh.evalsRefresh}
        </Button>
    );
    const scenarioFilterRow = (
        <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="evals-scenario-filter" className="text-xs text-muted">{zh.evalsImportScenario}</Label>
            <SelectField
                id="evals-scenario-filter"
                testId="evals-scenario-filter"
                ariaLabel={zh.evalsImportScenario}
                value={scenarioFilter}
                onChange={setScenarioFilter}
                className="w-52 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
                options={[
                    { value: "", label: zh.evalsScenarioFilterAll },
                    ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
                    { value: "__global__", label: zh.evalsScenarioFilterGlobal },
                ]}
            />
        </div>
    );

    const stepperNode = isWorkspace ? (
        <div className="flex flex-wrap items-center gap-2">
            <nav aria-label={zh.evalStepperLabel} className="flex min-w-0 flex-1 items-stretch gap-1 overflow-x-auto">
                {cycleStepperItems(cycleId, stageHints).map((item, index) => {
                    const active = item.stage === stage;
                    return (
                        <div key={item.stage} className="flex min-w-0 flex-1 items-center gap-1">
                            {index > 0 && <span className="shrink-0 text-[11px] text-muted">→</span>}
                            <Link
                                to={item.to}
                                data-testid={item.testId}
                                aria-current={active ? "page" : undefined}
                                className={`min-w-[120px] flex-1 rounded-xl border px-2.5 py-1.5 transition-colors ${
                                    active
                                        ? "border-accent bg-accent-soft text-accent-soft-foreground"
                                        : "border-border bg-surface text-muted hover:bg-surface-secondary hover:text-foreground"
                                }`}
                            >
                                <span className="flex items-center gap-1.5">
                                    <span
                                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                                            active ? "bg-accent text-accent-foreground" : "bg-surface-secondary text-muted"
                                        }`}
                                    >
                                        {item.step}
                                    </span>
                                    <span className="truncate text-xs font-medium">{item.label}</span>
                                </span>
                                <span data-testid={`${item.testId}-hint`} className="mt-0.5 block truncate text-[11px] font-normal text-muted">
                                    {item.desc}
                                </span>
                            </Link>
                        </div>
                    );
                })}
            </nav>
            <div className="flex shrink-0 items-center gap-2 border-l border-separator pl-2 text-[11px] text-muted" aria-label={zh.evalStepperLinksLabel}>
                <Link to="/evals" data-testid="stepper-link-cycles" className="hover:text-foreground hover:underline">{zh.evalsNavCycles}</Link>
                <Link to="/evals/runs" data-testid="stepper-link-runs" className="hover:text-foreground hover:underline">{zh.evalsNavRuns}</Link>
                <Link to="/evals/diagnoses" data-testid="stepper-link-diagnoses" className="hover:text-foreground hover:underline">{zh.evalsNavDiagnoses}</Link>
            </div>
        </div>
    ) : undefined;

    return (
        <EvalsLayout
            testId="evals-page"
            onToggleSidebar={onToggleSidebar}
            actions={layoutActions}
            {...(isWorkspace
                ? { stepper: stepperNode, breadcrumb: [cycle?.title ?? cycleId, STAGE_LABEL[stage]] }
                : { breadcrumb: view === "issues" ? zh.evalIssuesTitle : view === "runs" ? zh.evalsNavRuns : view === "diagnoses" ? zh.evalsDiagnosesManageTitle : zh.evalsCyclesTitle })}
        >
            {error && <AlertBox status="danger" testId="evals-error">{error}</AlertBox>}

            {isWorkspace && !cycle && cycles !== null && (
                <Card data-testid="cycle-not-found" className="gap-3 p-4">
                    <div className="text-sm text-foreground">{zh.cycleNotFound}</div>
                    <div>
                        <Button type="button" size="sm" variant="outline" data-testid="cycle-back" onPress={() => navigate("/evals")}>
                            {zh.cycleBack}
                        </Button>
                    </div>
                </Card>
            )}

            {isWorkspace && cycle && (
                <>
                    <Card data-testid="cycle-header" className="gap-3 p-4">
                        <div className="flex flex-wrap items-start gap-2">
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                    {renamingCycle ? (
                                        <>
                                            <Input
                                                data-testid="cycle-title-input"
                                                type="text"
                                                variant="secondary"
                                                value={cycleTitleDraft}
                                                onChange={(e) => setCycleTitleDraft(e.target.value)}
                                                className="max-w-xs"
                                            />
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="primary"
                                                data-testid="cycle-rename-save"
                                                isDisabled={busy !== null}
                                                onPress={() => void saveCycleRename()}
                                            >
                                                {zh.cycleRenameSave}
                                            </Button>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                data-testid="cycle-rename-cancel"
                                                onPress={() => {
                                                    setRenamingCycle(false);
                                                    setCycleTitleDraft(cycle.title);
                                                }}
                                            >
                                                {zh.cycleRenameCancel}
                                            </Button>
                                        </>
                                    ) : (
                                        <>
                                            <h1 className="text-base font-semibold text-foreground" data-testid="cycle-title">{cycle.title}</h1>
                                            <span data-testid="cycle-status">
                                                <Chip color={cycleOutcomeView?.color ?? cycleStatusColor(cycle.status)} variant="soft" size="sm">{cycleOutcomeView?.label ?? cycleStatusLabel(cycle.status)}</Chip>
                                            </span>
                                        </>
                                    )}
                                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(cycle.scenarioId)}`}</Chip>
                                    <Chip color="default" variant="soft" size="sm" className="font-mono">{cycle.id}</Chip>
                                </div>
                                {cycle.goal && <div className="mt-1.5 text-xs text-foreground">{`${zh.cycleGoalPrefix}：${cycle.goal}`}</div>}
                                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-muted">
                                    <span>{`${zh.cycleSourcePrefix}：${cycle.source.sessionTitle ? `${cycle.source.sessionTitle} · ` : ""}${cycle.source.sessionId}`}</span>
                                    <span>{`${zh.cycleBaselineScore}：${cycle.baselineScore !== undefined ? cycle.baselineScore.toFixed(2) : "—"}`}</span>
                                    <span>{`${zh.cycleUpdatedAt} ${new Date(cycle.updatedAt).toLocaleString()}`}</span>
                                </div>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                {!renamingCycle && !readOnly && (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        data-testid="cycle-rename"
                                        isDisabled={busy !== null}
                                        onPress={() => {
                                            setCycleTitleDraft(cycle.title);
                                            setRenamingCycle(true);
                                        }}
                                    >
                                        {zh.cycleRename}
                                    </Button>
                                )}
                                {readOnly && (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        data-testid="cycle-reopen"
                                        isDisabled={busy !== null}
                                        onPress={() => void cycleAction("reopen", cycle)}
                                    >
                                        {zh.cycleReopen}
                                    </Button>
                                )}
                                <details data-testid="cycle-manage-menu" className="relative">
                                    <summary className="cursor-pointer list-none rounded-full border border-border px-3 py-1 text-xs font-medium text-foreground transition hover:bg-surface-secondary">
                                        {zh.cycleManageMenu}
                                    </summary>
                                    <div className="absolute right-0 z-30 mt-1 flex w-36 flex-col gap-1 rounded-xl border border-border bg-surface p-1.5 shadow-lg">
                                        {!readOnly && (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                data-testid="cycle-archive"
                                                isDisabled={busy !== null}
                                                onPress={() => void cycleAction("archive", cycle)}
                                            >
                                                {zh.cycleArchive}
                                            </Button>
                                        )}
                                        {!readOnly && cycle.status !== "promoted" && (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                data-testid="cycle-abandon"
                                                isDisabled={busy !== null}
                                                onPress={() => void cycleAction("abandon", cycle)}
                                            >
                                                {zh.cycleAbandon}
                                            </Button>
                                        )}
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            data-testid="cycle-delete"
                                            isDisabled={busy !== null || cycleHasActiveWork(cycle)}
                                            onPress={() => void deleteCycleAction(cycle)}
                                            className="text-danger"
                                        >
                                            {zh.cycleDelete}
                                        </Button>
                                    </div>
                                </details>
                            </div>
                        </div>
                        {readOnly && (
                            <div data-testid="cycle-terminal-banner">
                                <AlertBox status="warning" testId="cycle-terminal-banner-inner">{zh.cycleTerminalBanner}</AlertBox>
                            </div>
                        )}
                    </Card>

                    {cycle && (
                        <EvalAutomationPanel
                            cycleId={cycle.id}
                            cycle={cycle}
                            readOnly={readOnly}
                            onChanged={() => {
                                setReportTick((v) => v + 1);
                                void load(true);
                            }}
                            onViewChange={(next) => {
                                setAutomationView((prev) => {
                                    if (prev === next)
                                        return prev;
                                    if (
                                        prev &&
                                        next &&
                                        prev.cycleId === next.cycleId &&
                                        prev.revision === next.revision &&
                                        prev.state === next.state &&
                                        prev.step === next.step &&
                                        prev.reasonCode === next.reasonCode &&
                                        prev.nextAction === next.nextAction &&
                                        prev.activeJob?.id === next.activeJob?.id &&
                                        prev.activeJob?.status === next.activeJob?.status &&
                                        prev.activeJob?.progress?.done === next.activeJob?.progress?.done &&
                                        prev.activeJob?.progress?.total === next.activeJob?.progress?.total &&
                                        prev.budget.allowed === next.budget.allowed &&
                                        prev.budget.policyRevision === next.budget.policyRevision &&
                                        prev.attempt?.updatedAt === next.attempt?.updatedAt
                                    ) {
                                        return prev;
                                    }
                                    return next;
                                });
                            }}
                        />
                    )}
                    {!readOnly && cycleNextAction && (
                        <Card
                            data-testid="cycle-action-bar"
                            className="sticky top-0 z-20 gap-2 border border-accent/40 bg-surface p-3 shadow-sm"
                        >
                            <div className="flex flex-wrap items-center gap-3">
                                <div className="min-w-0 flex-1">
                                    <div className="text-[11px] font-medium text-muted">{zh.cycleActionBarLabel}</div>
                                    <div className="mt-0.5 text-xs leading-relaxed text-foreground">{cycleNextAction.hint}</div>
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        data-testid="cycle-primary-action"
                                        isDisabled={cycleNextAction.kind === "none"
                                            || effectiveBusy !== null
                                            || cycleJobActive
                                            || (cycleNextAction.kind === "run-baseline" && baselineSuiteId !== null)
                                            || (cycleNextAction.kind === "run-analysis" && cycle.status === "analyzing")
                                            || (cycleNextAction.kind === "post-check" && postCheckBusy)}
                                        onPress={() => executeNextAction(cycleNextAction.kind, cycleNextAction.stage)}
                                    >
                                        {cycleNextAction.kind === "run-analysis" && (analysisBusy || cycle.status === "analyzing")
                                            ? zh.evalsDiagnosisStarting
                                            : cycleNextAction.kind === "run-baseline" && baselineSuiteId !== null
                                                ? zh.evalsRunning
                                                : cycleNextAction.kind === "generate-candidate" && (cycleBusyKey === "cycle:candidate" || busy === "cycle:candidate")
                                                    ? zh.evalsDiagnosisGeneratingCandidate
                                                    : cycleNextAction.kind === "post-check" && postCheckBusy
                                                        ? zh.evalsRunning
                                                        : cycleNextAction.label}
                                    </Button>
                                    {cycleNextAction.secondary.map((option) => (
                                        <Button
                                            key={`${option.kind}-${option.label}`}
                                            type="button"
                                            size="sm"
                                            variant="secondary"
                                            data-testid={`cycle-secondary-action-${option.kind}`}
                                            isDisabled={effectiveBusy !== null || cycleJobActive || (option.kind === "run-baseline" && baselineSuiteId !== null)}
                                            onPress={() => executeNextAction(option.kind, option.stage ?? cycleNextAction.stage)}
                                        >
                                            {option.label}
                                        </Button>
                                    ))}
                                </div>
                            </div>
                        </Card>
                    )}
                    {cycleJobs.length > 0 && (
                        <Card data-testid="cycle-job-progress" className="gap-2 border border-accent/30 bg-surface p-3">
                            <div className="text-[11px] font-medium text-muted">{zh.evalJobTitle}</div>
                            {cycleJobs.map((job) => {
                                const startedAt = job.startedAt ?? job.createdAt;
                                const elapsed = Math.max(0, Math.floor((nowTick - startedAt) / 1000));
                                const total = job.progress?.total ?? 0;
                                const done = job.progress?.done ?? 0;
                                const pct = jobProgressPercent(job);
                                const cancelBusy = busy === `job:${job.id}:cancel`;
                                return (
                                    <div key={job.id} data-testid={`eval-job-${job.kind}`} data-job={job.id} className="flex flex-col gap-1.5">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Chip color={evalJobStatusColor(job.status)} variant="soft" size="sm">{evalJobStatusLabel(job.status)}</Chip>
                                            <span className="text-xs font-medium text-foreground">{evalJobKindLabel(job.kind)}</span>
                                            <span data-testid="eval-job-message" className="text-[11px] text-muted">
                                                {job.progress?.message ?? (job.status === "queued" ? zh.evalJobQueuedHint : "")}
                                            </span>
                                            <span data-testid="eval-job-elapsed" className="text-[11px] text-muted">
                                                {zh.evalJobElapsed.replace("{s}", String(elapsed))}
                                            </span>
                                            {total > 0 && <span className="font-mono text-[11px] text-muted">{`${done}/${total}`}</span>}
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="danger-soft"
                                                className="ml-auto"
                                                data-testid="eval-job-cancel"
                                                isDisabled={busy !== null || cancelBusy}
                                                onPress={() => void cancelJobAction(job)}
                                            >
                                                {cancelBusy ? zh.evalJobCancelling : zh.evalJobCancel}
                                            </Button>
                                        </div>
                                        <div
                                            data-testid="eval-job-progressbar"
                                            className="h-1.5 w-full overflow-hidden rounded-full bg-surface-secondary"
                                            role="progressbar"
                                            aria-valuemin={0}
                                            aria-valuemax={total > 0 ? total : 1}
                                            aria-valuenow={done}
                                        >
                                            <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
                                        </div>
                                    </div>
                                );
                            })}
                        </Card>
                    )}
                    {notice && <AlertBox status="success" testId="cycle-notice">{notice}</AlertBox>}

                    {stage !== "analyze" && evolutionBlocked && (
                        <div data-testid="eval-criteria-notice" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground">
                            <span>{criteriaIssue ? `${criteriaIssue} ${zh.evalsCriteriaHistory}` : zh.evalsBaselineSaturated}</span>
                            <Button size="sm" variant="outline" onPress={() => executeNextAction("confirm-tasks")}>
                                {criteriaIssue ? zh.evalsReviewCriteria : zh.evalsReviewTargets}
                            </Button>
                        </div>
                    )}
                    {stage === "analyze" && (
                        <>
                            <Card data-testid="cycle-analysis-card" className="gap-2 p-4">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div className="min-w-0 flex-1">
                                        <h2 className="text-sm font-semibold text-foreground">{zh.cycleAnalysisTitle}</h2>
                                        <p className="mt-1 text-xs leading-relaxed text-muted">{zh.cycleAnalysisHint}</p>
                                    </div>
                                    {cycle.diagnosisId && (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            data-testid="cycle-analysis-start"
                                            isDisabled={analysisBusy || readOnly || cycle.status === "analyzing"}
                                            onPress={() => void runCycleAnalysis()}
                                        >
                                            {analysisBusy || cycle.status === "analyzing" ? zh.evalsDiagnosisStarting : zh.cycleAnalysisRestart}
                                        </Button>
                                    )}
                                </div>
                                {(analysisBusy || cycle.status === "analyzing") && (
                                    <div data-testid="cycle-analysis-running" className="rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent-soft-foreground">
                                        {zh.cycleAnalysisRunning}
                                    </div>
                                )}
                                {analysisError && <AlertBox status="danger" testId="cycle-analysis-error">{analysisError}</AlertBox>}
                            </Card>

                            {cycleDiagnosis ? (
                                <Card data-testid="cycle-diagnosis-card" data-diagnosis={cycleDiagnosis.id} className="gap-2 p-4">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-mono text-xs text-muted">{cycleDiagnosis.id}</span>
                                        {cycleDiagnosis.model && <Chip color="default" variant="soft" size="sm" className="font-mono">{cycleDiagnosis.model}</Chip>}
                                        <span data-testid="diagnosis-created" className="text-[11px] text-muted">
                                            {`${zh.evalsDiagnosisCreatedPrefix} ${new Date(cycleDiagnosis.createdAt).toLocaleString()}`}
                                        </span>
                                    </div>
                                    {renderDiagnosisBody(cycleDiagnosis)}
                                    {cycle.suiteId && (
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                data-testid="diagnosis-create-suite"
                                                onPress={() => goStage("tasks")}
                                            >
                                                {zh.cycleGoTasks}
                                            </Button>
                                        </div>
                                    )}
                                </Card>
                            ) : (
                                <Card data-testid="cycle-diagnosis-empty" className="gap-2 p-4">
                                    <div className="text-sm font-semibold text-foreground">{zh.cycleDiagnosisTitle}</div>
                                    <div className="text-xs text-muted">{zh.cycleDiagnosisEmpty}</div>
                                </Card>
                            )}

                            {cycleDiagnosis && cycleAdvice.length > 0 && (
                                <section id="cycle-advice-section" data-testid="cycle-advice-section" className="flex flex-col gap-2.5">
                                    <div>
                                        <h2 className="text-sm font-semibold text-foreground">{zh.cycleAdviceTitle}</h2>
                                        <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsAdviceHint}</p>
                                    </div>
                                    {cycleAdvice.map(renderAdviceCard)}
                                </section>
                            )}

                            {!cycle.suiteId && renderImportSection()}
                        </>
                    )}

                    {stage === "tasks" && (
                        <>
                            {!cycleSuite ? (
                                <Card data-testid="cycle-no-suite" className="flex flex-col items-start gap-2 p-4">
                                    <div className="text-sm text-muted">{zh.cycleNoSuiteHint}</div>
                                    <Button type="button" size="sm" variant="outline" data-testid="cycle-go-analyze" onPress={() => goStage("analyze")}>
                                        {zh.cycleGoAnalyze}
                                    </Button>
                                </Card>
                            ) : (
                                <>
                                    <section className="flex flex-col gap-2.5" data-testid="eval-suites-section">
                                        <div>
                                            <h2 className="text-sm font-semibold text-foreground">{zh.cycleSuiteTasksTitle}</h2>
                                            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsSuitesStepHint}</p>
                                        </div>
                                        {(() => {
                                            const suite = cycleSuite;
                                            const suiteBaselineRunning = baselineSuiteId === suite.id;
                                            const anyBaselineRunning = baselineSuiteId !== null;
                                            const latestBaseline = (runs ?? []).find((r) => r.suiteId === suite.id && !r.candidate);
                                            const baselineElapsed = suiteBaselineRunning && baselineStartedAt ? Math.max(0, Math.floor((nowTick - baselineStartedAt) / 1000)) : 0;
                                            return (
                                                <Card data-testid="eval-suite-card" data-suite={suite.id} className="gap-3 p-4">
                                                    <div className="flex flex-wrap items-start gap-2">
                                                        <div className="min-w-0 flex-1">
                                                            <div className="flex flex-wrap items-center gap-1.5">
                                                                <span className="mr-1 text-sm font-semibold text-foreground">{suite.name}</span>
                                                                <Chip color="default" variant="soft" size="sm" className="font-mono">{suite.id}</Chip>
                                                                {suite.scenarioId && (
                                                                    <span data-testid="eval-suite-scenario">
                                                                        <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(suite.scenarioId)}`}</Chip>
                                                                    </span>
                                                                )}
                                                                <Chip color="default" variant="soft" size="sm">{`${suite.tasks.length} 个任务`}</Chip>
                                                                <Chip color="default" variant="soft" size="sm">{`${zh.evalsSuiteThreshold} ${suite.passThreshold}`}</Chip>
                                                            </div>
                                                            {suite.description && <div className="mt-1.5 text-xs text-muted">{suite.description}</div>}
                                                        </div>
                                                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                                            <button
                                                                type="button"
                                                                data-testid="eval-suite-toggle"
                                                                aria-expanded={openSuite === suite.id}
                                                                onClick={() => setOpenSuite(openSuite === suite.id ? null : suite.id)}
                                                                className="rounded-full border border-border px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-surface-secondary"
                                                            >
                                                                {openSuite === suite.id ? zh.evalsSuiteHideTasks : zh.evalsSuiteTasks}
                                                            </button>
                                                            <Button
                                                                type="button"
                                                                size="sm"
                                                                variant="outline"
                                                                data-testid="eval-run-baseline"
                                                                isDisabled={anyBaselineRunning || cycleJobActive || readOnly || Boolean(criteriaIssue)}
                                                                onPress={() => void runBaseline(suite)}
                                                            >
                                                                {suiteBaselineRunning ? zh.evalsRunning : zh.evalsRunBaseline}
                                                            </Button>
                                                        </div>
                                                    </div>
                                                    {cycle.baselineStale && (
                                                        <div
                                                            data-testid="eval-suite-stale"
                                                            className="rounded-xl border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground"
                                                        >
                                                            {zh.baselineStaleBanner}
                                                        </div>
                                                    )}
                                                    {suiteBaselineRunning && (
                                                        <div data-testid="eval-suite-baseline-running" className="rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent-soft-foreground">
                                                            {`${zh.evalsBaselineRunningHint}（${baselineElapsed}s）`}
                                                        </div>
                                                    )}
                                                    {latestBaseline && !suiteBaselineRunning && (
                                                        <div data-testid="eval-suite-latest-baseline" className="rounded-xl bg-surface-secondary px-3 py-2 text-xs">
                                                            <div className="flex flex-wrap items-center gap-1.5">
                                                                <span className="text-muted">{`${zh.evalsSuiteLatestBaseline}：`}</span>
                                                                <span className="font-mono text-[11px] text-muted">{latestBaseline.id}</span>
                                                                <Chip color={runStatusColor(latestBaseline.status)} variant="soft" size="sm">{runStatusLabel(latestBaseline.status)}</Chip>
                                                                {latestBaseline.score !== undefined && (
                                                                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsRunScore} ${latestBaseline.score.toFixed(2)}`}</Chip>
                                                                )}
                                                                {latestBaseline.passed !== undefined && (
                                                                    <Chip color={latestBaseline.passed ? "success" : "danger"} variant="soft" size="sm">
                                                                        {executionErrors.has(latestBaseline.id) ? zh.evalsExecutionError : latestBaseline.passed ? zh.evalsRunPassed : zh.evalsRunFailed}
                                                                    </Chip>
                                                                )}
                                                                <span className="text-[11px] text-muted">
                                                                    {`${new Date(latestBaseline.startedAt).toLocaleString()}${latestBaseline.finishedAt ? ` · ${Math.max(0, Math.round((latestBaseline.finishedAt - latestBaseline.startedAt) / 1000))}s` : ""}`}
                                                                </span>
                                                            </div>
                                                            {latestBaseline.error && <div className="mt-1 break-words text-danger">{latestBaseline.error}</div>}
                                                            {latestBaseline.results.length > 0 && (
                                                                <details data-testid="eval-suite-baseline-results" className="mt-1">
                                                                    <summary className="cursor-pointer text-[11px] text-muted">{zh.evalsSuiteBaselineResultsToggle}</summary>
                                                                    <ul className="mt-1 flex flex-col gap-1">
                                                                        {latestBaseline.results.map((res) => (
                                                                            <li key={res.taskId} className="text-[11px]">
                                                                                <span className="font-mono text-foreground">{res.taskId}</span>
                                                                                <span className={res.passed ? "ml-1 text-success-soft-foreground" : "ml-1 text-danger"}>
                                                                                    {res.error ? zh.evalsExecutionError : `${res.passed ? zh.evalsRunPassed : zh.evalsRunFailed} · ${res.score.toFixed(2)}`}
                                                                                </span>
                                                                                {res.error && <span className="ml-1 break-words text-danger">{`（${res.error}）`}</span>}
                                                                                <ul className="mt-0.5 ml-3 flex flex-col gap-0.5">
                                                                                    {res.checks.map((c, i) => (
                                                                                        <li key={i} className={c.passed ? "text-muted" : "text-danger"}>
                                                                                            {`${c.passed ? "✓" : "✗"} ${c.description}${c.detail ? ` — ${c.detail}` : ""}`}
                                                                                        </li>
                                                                                    ))}
                                                                                </ul>
                                                                            </li>
                                                                        ))}
                                                                    </ul>
                                                                </details>
                                                            )}
                                                        </div>
                                                    )}
                                                    {openSuite === suite.id && renderSuiteTasks(suite)}
                                                </Card>
                                            );
                                        })()}
                                    </section>
                                    {activeReport && (
                                        <>
                                            <BaselineMetricsPanel
                                                report={activeReport}
                                                baselineOptions={baselineOptions}
                                                selectedBaselineRunId={baselineOverride?.cycleId === cycleId ? baselineOverride.runId : ""}
                                                onSelectBaselineRunId={(runId) => setBaselineOverride(runId ? { cycleId, runId } : null)}
                                                baselineStale={cycle.baselineStale}
                                            />
                                            {activeReport.baselineRun && <ReportIssuesPanel report={activeReport} />}
                                        </>
                                    )}
                                </>
                            )}
                        </>
                    )}

                    {stage === "evolve" && (
                        <>
                            <section className="flex flex-col gap-2.5" data-testid="eval-evolution-section">
                                <div>
                                    <h2 className="text-sm font-semibold text-foreground">{zh.evalsEvolutionTitle}</h2>
                                    <p className="mt-1 text-xs leading-relaxed text-muted">{zh.cycleEvolutionStartHint}</p>
                                </div>
                                {!cycle.diagnosisId || !cycle.suiteId ? (
                                    <Card data-testid="eval-evolution-start" className="gap-3 p-4">
                                        {!cycle.diagnosisId && (
                                            <div data-testid="evolve-start-need-diagnosis" className="rounded-xl border border-dashed border-border px-3 py-3 text-xs text-muted">
                                                {zh.cycleNeedDiagnosis}
                                            </div>
                                        )}
                                        {!cycle.suiteId && (
                                            <div data-testid="evolve-start-need-suite" className="rounded-xl border border-dashed border-border px-3 py-3 text-xs text-muted">
                                                {zh.cycleNeedSuite}
                                            </div>
                                        )}
                                        <div className="flex flex-wrap items-center gap-2">
                                            {!cycle.diagnosisId && (
                                                <Button type="button" size="sm" variant="outline" data-testid="evolution-go-analyze" onPress={() => goStage("analyze")}>
                                                    {zh.cycleGoAnalyze}
                                                </Button>
                                            )}
                                            {cycle.diagnosisId && !cycle.suiteId && (
                                                <Button type="button" size="sm" variant="outline" data-testid="evolution-go-tasks" onPress={() => goStage("tasks")}>
                                                    {zh.cycleGoTasks}
                                                </Button>
                                            )}
                                        </div>
                                    </Card>
                                ) : (
                                    <Card data-testid="eval-evolution-start" className="gap-3 p-4">
                                        <div>
                                            <h3 className="text-xs font-semibold text-foreground">{zh.evalsEvolutionStartTitle}</h3>
                                            <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.evalsQuickCheckHint}</p>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="primary"
                                                data-testid="evolution-quick-check"
                                                isDisabled={effectiveBusy !== null || cycleJobActive || readOnly || evolutionBlocked || !hasQuickTarget}
                                                onPress={() => void generateCycleCandidate("quick")}
                                            >
                                                {zh.evalsQuickCheck}
                                            </Button>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                data-testid="evolution-start-candidate"
                                                isDisabled={effectiveBusy !== null || cycleJobActive || readOnly || evolutionBlocked}
                                                onPress={() => void generateCycleCandidate()}
                                            >
                                                {effectiveBusy === "cycle:candidate" ? zh.evalsDiagnosisGeneratingCandidate : zh.evalsEvolutionStartCandidate}
                                            </Button>
                                        </div>
                                        <details data-testid="eval-evolution-advanced" className="rounded-xl border border-border bg-surface-secondary px-3 py-2">
                                            <summary className="cursor-pointer select-none text-[11px] font-medium text-muted">
                                                {zh.evolutionAdvanced}
                                            </summary>
                                            <div data-testid="eval-evolution-config" className="mt-2 flex flex-col gap-2">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="outline"
                                                        data-testid="evolution-start"
                                                        isDisabled={effectiveBusy !== null || cycleJobActive || readOnly || evolutionBlocked}
                                                        onPress={() => void startCycleEvolutionInternal(undefined, "evolve:start")}
                                                    >
                                                        {effectiveBusy === "evolve:start" ? zh.evalsEvolutionStarting : zh.evalsEvolutionStart}
                                                    </Button>
                                                    <span className="text-[11px] text-muted">{zh.evalsEvolutionMoreAttemptsHint}</span>
                                                </div>
                                                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                                    <div className="flex flex-col gap-1.5">
                                                        <Label className="text-xs text-muted">{zh.evalsEvolutionMaxGenerations}</Label>
                                                        <Input
                                                            data-testid="evolution-max-generations"
                                                            type="number"
                                                            min={0}
                                                            variant="secondary"
                                                            fullWidth
                                                            value={evolutionMaxGenerations}
                                                            onChange={(e) => setEvolutionMaxGenerations(e.target.value)}
                                                        />
                                                    </div>
                                                    <div className="flex flex-col gap-1.5">
                                                        <Label className="text-xs text-muted">{zh.evalsEvolutionMaxEvalRuns}</Label>
                                                        <Input
                                                            data-testid="evolution-max-eval-runs"
                                                            type="number"
                                                            min={1}
                                                            variant="secondary"
                                                            fullWidth
                                                            value={evolutionMaxEvalRuns}
                                                            onChange={(e) => setEvolutionMaxEvalRuns(e.target.value)}
                                                        />
                                                    </div>
                                                </div>
                                                <CheckboxField
                                                    testId="evolution-mcp-mock"
                                                    isSelected={mcpMock}
                                                    onChange={setMcpMock}
                                                >
                                                    <span className="text-xs text-foreground">{zh.evalsEvolutionMcpMock}</span>
                                                </CheckboxField>
                                                <div className="text-[11px] text-muted">{zh.evalsEvolutionConfigHint}</div>
                                            </div>
                                        </details>
                                    </Card>
                                )}
                                {cycleDiagnosis?.generationStage && (
                                    <div data-testid="evolve-generation-stage" className="rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent-soft-foreground">
                                        <span className="font-medium">{diagnosisStageLabel(cycleDiagnosis.generationStage.phase)}</span>
                                        <span className="ml-1 break-words">{cycleDiagnosis.generationStage.message}</span>
                                        <span className="ml-2 text-[11px]">
                                            {`本阶段已用 ${Math.max(0, Math.round((nowTick - cycleDiagnosis.generationStage.updatedAt) / 1000))}s`}
                                        </span>
                                    </div>
                                )}
                                {evolutions && cycleEvolutions.length === 0 && (
                                    <div
                                        data-testid="evals-evolutions-empty"
                                        className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
                                    >
                                        <span>{zh.evalsEvolutionEmpty}</span>
                                    </div>
                                )}
                                {cycleEvolutions.map(renderEvolutionCard)}
                            </section>
                            {activeReport && (
                                <>
                                    <CandidateWorkbench
                                        report={activeReport}
                                        proposals={cycleProposals}
                                        handlers={candidateHandlers}
                                        mcpMock={mcpMock}
                                        onToggleMcpMock={setMcpMock}
                                        showMcpMockToggle
                                    />
                                    <details data-testid="evolve-analysis-details" className="rounded-2xl border border-border bg-surface px-4 py-3">
                                        <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
                                            {`对比分析：逐任务得分与 Pareto 前沿（${activeReport.candidates.length} 个候选）`}
                                        </summary>
                                        <div className="mt-3 flex flex-col gap-4">
                                            <ParetoPanel
                                                report={activeReport}
                                                selectedKey={detailKey}
                                                onSelect={setDetailKey}
                                                onContinueEvolution={readOnly || evolutionBlocked ? undefined : () => void continueFromFrontier(activeReport)}
                                                continueBusy={busy === "evolution:continue"}
                                            />
                                            <ComparisonTable report={activeReport} selectedKey={detailKey} onSelect={setDetailKey} />
                                        </div>
                                    </details>
                                </>
                            )}
                            <div className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-surface px-4 py-3">
                                <span className="text-sm font-semibold text-foreground">{zh.evalsRunsTitle}</span>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid="eval-runs-history-link"
                                    onPress={() => navigate(`/evals/runs?cycleId=${encodeURIComponent(cycle.id)}`)}
                                >
                                    {`${zh.evalsRunsHistoryToggle}（${(runs ?? []).filter((r) => r.suiteId === cycleSuite?.id).length}）`}
                                </Button>
                            </div>
                        </>
                    )}

                    {stage === "approve" && (
                        <>
                            <section className="flex flex-col gap-2.5" data-testid="eval-proposals-section">
                                {activeReport ? (
                                    <CandidateWorkbench
                                        report={activeReport}
                                        proposals={cycleProposals}
                                        handlers={candidateHandlers}
                                        mcpMock={mcpMock}
                                        onToggleMcpMock={setMcpMock}
                                        showMcpMockToggle
                                        emptyActions={
                                            !readOnly ? (
                                                <>
                                                    {cycle.diagnosisId && cycle.suiteId && (
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="primary"
                                                            data-testid="eval-proposals-generate"
                                                            isDisabled={effectiveBusy !== null || cycleJobActive || evolutionBlocked}
                                                            onPress={() => executeNextAction("generate-candidate", "evolve")}
                                                        >
                                                            {zh.nextActionGenerateCandidate}
                                                        </Button>
                                                    )}
                                                    {cycle.suiteId && (
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="outline"
                                                            data-testid="eval-proposals-go-evolve"
                                                            onPress={() => goStage("evolve")}
                                                        >
                                                            {zh.candidateGoEvolve}
                                                        </Button>
                                                    )}
                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="ghost"
                                                        data-testid="eval-proposals-manual-empty"
                                                        isDisabled={!cycle.suiteId}
                                                        onPress={() => {
                                                            setManualProposalOpen(true);
                                                            scrollToTestId("eval-proposal-manual");
                                                        }}
                                                    >
                                                        {zh.candidateGoManual}
                                                    </Button>
                                                </>
                                            ) : undefined
                                        }
                                    />
                                ) : (
                                    <Card className="p-4 text-xs text-muted">{zh.loading}</Card>
                                )}
                                <details
                                    data-testid="eval-proposal-manual"
                                    open={manualProposalOpen}
                                    onToggle={(e) => setManualProposalOpen((e.target as HTMLDetailsElement).open)}
                                    className="rounded-2xl border border-border bg-surface p-4"
                                >
                                    <summary className="cursor-pointer select-none text-xs font-medium text-foreground">
                                        {zh.cycleProposalManualTitle}
                                    </summary>
                                    <form data-testid="eval-proposal-form" onSubmit={(e) => void createProposal(e)} className="mt-3">
                                        <Card className="gap-3 p-5">
                                            <div className="text-xs font-medium text-muted">{zh.evalsProposalNew}</div>
                                            {!cycle.suiteId && (
                                                <div data-testid="eval-proposal-no-suite" className="text-xs text-muted">{zh.cycleNoSuiteProposal}</div>
                                            )}
                                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                                <SelectField
                                                    testId="eval-proposal-kind"
                                                    ariaLabel={zh.evalsProposalKindSkill}
                                                    value={form.kind}
                                                    onChange={(value) => {
                                                        const kind = value as EvalCandidateKind;
                                                        const targets = allowedCandidateTargets(kind, Boolean(cycle.scenarioId));
                                                        setForm({ ...form, kind, target: targets[0]! });
                                                    }}
                                                    options={[
                                                        { value: "skill", label: zh.evalsProposalKindSkill },
                                                        { value: "prompt", label: zh.evalsProposalKindPrompt },
                                                    ]}
                                                />
                                                <SelectField
                                                    testId="eval-proposal-target"
                                                    ariaLabel={zh.evalsProposalTargetPrefix}
                                                    value={
                                                        allowedCandidateTargets(form.kind, Boolean(cycle.scenarioId)).includes(form.target as EvalCandidateTarget)
                                                            ? form.target
                                                            : allowedCandidateTargets(form.kind, Boolean(cycle.scenarioId))[0]!
                                                    }
                                                    onChange={(value) => setForm({ ...form, target: value })}
                                                    options={allowedCandidateTargets(form.kind, Boolean(cycle.scenarioId)).map((target) => ({
                                                        value: target,
                                                        label: targetOptionLabel(target),
                                                    }))}
                                                />
                                                <Input
                                                    data-testid="eval-proposal-name"
                                                    type="text"
                                                    fullWidth
                                                    value={form.name}
                                                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                                                    placeholder={form.target === "scenario_system_prompt" ? zh.evalsProposalNameOptional : zh.evalsProposalName}
                                                />
                                            </div>
                                            <TextArea
                                                data-testid="eval-proposal-content"
                                                fullWidth
                                                value={form.content}
                                                onChange={(e) => setForm({ ...form, content: e.target.value })}
                                                placeholder={zh.evalsProposalContent}
                                                rows={4}
                                                className="resize-y font-mono text-xs"
                                            />
                                            <Input
                                                data-testid="eval-proposal-rationale"
                                                type="text"
                                                fullWidth
                                                value={form.rationale}
                                                onChange={(e) => setForm({ ...form, rationale: e.target.value })}
                                                placeholder={zh.evalsProposalRationale}
                                            />
                                            <CheckboxField
                                                testId="eval-proposal-create-evaluate"
                                                isSelected={createAndEvaluate}
                                                onChange={setCreateAndEvaluate}
                                            >
                                                <span className="text-xs text-foreground">{zh.candidateCreateAndEvaluate}</span>
                                            </CheckboxField>
                                            {formError && <AlertBox status="danger" testId="eval-proposal-form-error">{formError}</AlertBox>}
                                            <div>
                                                <Button
                                                    type="submit"
                                                    size="sm"
                                                    variant="primary"
                                                    data-testid="eval-proposal-create"
                                                    isDisabled={creating || !cycle.suiteId || readOnly}
                                                >
                                                    {creating ? zh.evalsProposalCreating : zh.evalsProposalCreate}
                                                </Button>
                                            </div>
                                        </Card>
                                    </form>
                                </details>
                            </section>
                            {activeReport && cycle.promotedProposalId && (
                                <PostCheckPanel report={activeReport} busy={postCheckBusy} disabled={readOnly} onPostCheck={() => void runCyclePostCheck()} />
                            )}
                            {activeReport && (
                                <details data-testid="cycle-timeline-details" className="rounded-2xl border border-border bg-surface p-4">
                                    <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
                                        {`${zh.campaignReportTimelineTitle}（${activeReport.timeline.length}）`}
                                    </summary>
                                    <div className="mt-3">
                                        <CycleTimeline report={activeReport} />
                                    </div>
                                </details>
                            )}
                        </>
                    )}

                    {detailKey && activeReport && (
                        <CandidateDetailDrawer
                            report={activeReport}
                            selectedKey={detailKey}
                            proposals={cycleProposals}
                            handlers={candidateHandlers}
                            onSelect={setDetailKey}
                            onClose={() => setDetailKey(null)}
                        />
                    )}
                    {pendingApprove && (
                        <ApproveConfirmDialog
                            title={zh.approveConfirmTitle.replace("{label}", pendingApprove.label ? `${pendingApprove.label}（${pendingApprove.name}）` : pendingApprove.name)}
                            targetLine={pendingApprove.targetText}
                            scoreLine={pendingApprove.scoreLine}
                            error={approveError}
                            busy={busy !== null}
                            onConfirm={() => void confirmApprove()}
                            onCancel={() => {
                                setPendingApprove(null);
                                setApproveError(null);
                            }}
                        />
                    )}
                </>
            )}

            {view === "issues" && (
                <EvalIssuesPanel
                    scenarios={scenarios}
                    cycles={cycles ?? []}
                    scenarioFilter={scenarioFilter}
                    onScenarioFilterChange={setScenarioFilter}
                    onOpenCycle={(id) => navigate(`/evals/cycles/${encodeURIComponent(id)}/analyze`)}
                />
            )}

            {view === "cycles" && (
                <section className="flex flex-col gap-2.5" data-testid="evals-cycles-section">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                            <h2 className="text-sm font-semibold text-foreground">{zh.evalsCyclesTitle}</h2>
                            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsCyclesHint}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Link
                                to="/evals/issues"
                                data-testid="evals-open-issues"
                                className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-muted hover:bg-surface-secondary hover:text-foreground"
                            >
                                {zh.evalIssuesTitle}
                            </Link>
                            <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                data-testid="cycle-new-open"
                                isDisabled={scenarios.length === 0}
                                onPress={() => {
                                    setNewCycleError(null);
                                    setNewCycleOpen(true);
                                }}
                            >
                                {zh.cycleNewOpen}
                            </Button>
                        </div>
                    </div>
                    {scenarioFilterRow}
                    {scenarios.length === 0 && (
                        <div data-testid="cycle-new-no-scenarios" className="text-xs text-muted">{zh.evalsImportNoScenarios}</div>
                    )}
                    <div className="pt-1">
                        <h3 className="text-sm font-semibold text-foreground">{zh.cyclesActiveTitle}</h3>
                    </div>
                    {cycles && activeCycles.length === 0 && (
                        <div
                            data-testid="evals-cycles-empty"
                            className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
                        >
                            {zh.cyclesEmpty}
                        </div>
                    )}
                    {activeCycles.map((item) => renderCycleCard(item, false))}
                    {historyCycles.length > 0 && (
                        <>
                            <div className="pt-2">
                                <h3 className="text-sm font-semibold text-foreground">{zh.cyclesHistoryTitle}</h3>
                            </div>
                            {historyCycles.map((item) => renderCycleCard(item, true))}
                        </>
                    )}
                    {newCycleOpen && (
                        <div
                            data-testid="cycle-new-overlay"
                            className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 px-4 py-10"
                            role="presentation"
                            onClick={closeNewCycleModal}
                        >
                            <div
                                data-testid="cycle-new-modal"
                                role="dialog"
                                aria-modal="true"
                                aria-label={zh.cycleNewTitle}
                                className="w-full max-w-xl rounded-2xl border border-border bg-surface p-5 shadow-2xl"
                                onClick={(e) => e.stopPropagation()}
                            >
                                <div className="flex items-start justify-between gap-2">
                                    <div>
                                        <h3 className="text-sm font-semibold text-foreground">{zh.cycleNewTitle}</h3>
                                        <p className="mt-1 text-xs leading-relaxed text-muted">{zh.cycleNewModalHint}</p>
                                    </div>
                                    <Button type="button" size="sm" variant="ghost" data-testid="cycle-new-close" onPress={closeNewCycleModal}>
                                        {zh.cycleNewCancel}
                                    </Button>
                                </div>
                                {scenarios.length === 0 ? (
                                    <div data-testid="cycle-new-no-scenarios" className="mt-4 text-xs text-muted">{zh.evalsImportNoScenarios}</div>
                                ) : (
                                    <form data-testid="cycle-new-form" onSubmit={(e) => void submitNewCycle(e)} className="mt-4 flex flex-col gap-3">
                                        <div className="flex flex-col gap-1.5">
                                            <Label className="text-xs text-muted">{zh.evalsImportScenario}</Label>
                                            <SelectField
                                                testId="cycle-new-scenario"
                                                ariaLabel={zh.evalsImportScenario}
                                                value={newCycleForm.scenarioId}
                                                onChange={changeNewCycleScenario}
                                                options={scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` }))}
                                            />
                                        </div>
                                        <div data-testid="cycle-new-session" className="flex flex-col gap-1.5">
                                            <Label className="text-xs text-muted">{zh.evalsImportSession}</Label>
                                            <Input
                                                data-testid="cycle-new-session-search"
                                                type="text"
                                                variant="secondary"
                                                fullWidth
                                                value={newCycleSearch}
                                                onChange={(e) => setNewCycleSearch(e.target.value)}
                                                placeholder={zh.cycleNewSessionSearch}
                                            />
                                            <div
                                                data-testid="cycle-new-session-list"
                                                className="scrollbar-thin flex max-h-44 flex-col gap-1 overflow-y-auto rounded-xl border border-border bg-surface-secondary p-1"
                                            >
                                                {filteredNewCycleSessions.length === 0 ? (
                                                    <div data-testid="cycle-new-session-empty" className="px-2 py-3 text-center text-[11px] text-muted">
                                                        {newCycleSessions.length === 0 ? zh.evalsImportNoSessions : zh.cycleNewSessionEmpty}
                                                    </div>
                                                ) : (
                                                    filteredNewCycleSessions.map((s) => {
                                                        const selected = s.id === newCycleForm.sessionId;
                                                        const preview = sessionPreviews[sessionPreviewKey(newCycleForm.scenarioId, s.id)];
                                                        return (
                                                            <button
                                                                key={s.id}
                                                                type="button"
                                                                data-testid="cycle-new-session-option"
                                                                data-session={s.id}
                                                                aria-pressed={selected}
                                                                onClick={() => {
                                                                    setNewCycleError(null);
                                                                    setNewCycleForm((prev) => ({ ...prev, sessionId: s.id }));
                                                                }}
                                                                className={`flex w-full flex-col items-start rounded-lg border px-2 py-1.5 text-left transition-colors ${
                                                                    selected
                                                                        ? "border-accent bg-accent-soft text-accent-soft-foreground"
                                                                        : "border-transparent text-foreground hover:bg-surface"
                                                                }`}
                                                            >
                                                                <span className="w-full truncate text-xs font-medium">{s.title?.trim() || "未命名会话"}</span>
                                                                {preview && (
                                                                    <span data-testid="cycle-new-session-preview" className="w-full truncate text-[11px] text-muted">
                                                                        {preview.turns > 0
                                                                            ? `${zh.cycleNewSessionTurns.replace("{n}", String(preview.turns))} · ${zh.cycleNewSessionLastPrefix}${preview.lastUserText || zh.cycleNewSessionNoDialog}`
                                                                            : zh.cycleNewSessionNoDialog}
                                                                    </span>
                                                                )}
                                                                <span className="w-full truncate text-[11px] text-muted">
                                                                    {`${s.id} · ${zh.cycleNewSessionMeta.replace("{n}", String(s.entryCount)).replace("{time}", new Date(s.updatedAt).toLocaleString())}`}
                                                                </span>
                                                            </button>
                                                        );
                                                    })
                                                )}
                                            </div>
                                            {Object.keys(sessionPreviewFailed).some((key) => key.startsWith(`${newCycleForm.scenarioId}:`)) && (
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="ghost"
                                                    data-testid="cycle-new-session-preview-retry"
                                                    onPress={retrySessionPreviews}
                                                >
                                                    {zh.cycleNewSessionRetryPreview}
                                                </Button>
                                            )}
                                            {newCycleSessions.length === 0 && (
                                                <div data-testid="cycle-new-no-sessions" className="text-[11px] text-muted">{zh.evalsImportNoSessionsHint}</div>
                                            )}
                                        </div>
                                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                            <div className="flex flex-col gap-1.5">
                                                <Label className="text-xs text-muted">{zh.cycleNewTitleLabel}</Label>
                                                <Input
                                                    data-testid="cycle-new-title"
                                                    type="text"
                                                    variant="secondary"
                                                    fullWidth
                                                    value={newCycleForm.title}
                                                    onChange={(e) => setNewCycleForm((prev) => ({ ...prev, title: e.target.value }))}
                                                    placeholder={zh.cycleNewTitlePlaceholder}
                                                />
                                            </div>
                                            <div className="flex flex-col gap-1.5">
                                                <Label className="text-xs text-muted">{zh.cycleNewTurnRange}</Label>
                                                <div className="flex items-center gap-1.5">
                                                    <Input
                                                        data-testid="cycle-new-turn-from"
                                                        type="number"
                                                        min={1}
                                                        variant="secondary"
                                                        fullWidth
                                                        value={newCycleForm.turnFrom}
                                                        onChange={(e) => setNewCycleForm((prev) => ({ ...prev, turnFrom: e.target.value }))}
                                                        placeholder={zh.cycleNewTurnFrom}
                                                    />
                                                    <span className="text-xs text-muted">~</span>
                                                    <Input
                                                        data-testid="cycle-new-turn-to"
                                                        type="number"
                                                        min={1}
                                                        variant="secondary"
                                                        fullWidth
                                                        value={newCycleForm.turnTo}
                                                        onChange={(e) => setNewCycleForm((prev) => ({ ...prev, turnTo: e.target.value }))}
                                                        placeholder={zh.cycleNewTurnTo}
                                                    />
                                                </div>
                                            </div>
                                        </div>
                                        <div className="text-[11px] text-muted">{zh.cycleNewTurnHint}</div>
                                        <div className="flex flex-col gap-1.5">
                                            <Label className="text-xs text-muted">{zh.cycleNewGoal}</Label>
                                            <TextArea
                                                data-testid="cycle-new-goal"
                                                variant="secondary"
                                                fullWidth
                                                value={newCycleForm.goal}
                                                onChange={(e) => setNewCycleForm((prev) => ({ ...prev, goal: e.target.value }))}
                                                placeholder={zh.cycleNewGoalPlaceholder}
                                                rows={2}
                                                className="resize-y"
                                            />
                                        </div>
                                        <CheckboxField
                                            testId="cycle-new-analyze"
                                            isSelected={newCycleForm.analyzeNow}
                                            onChange={(checked) => setNewCycleForm((prev) => ({ ...prev, analyzeNow: checked }))}
                                        >
                                            <span className="text-xs text-foreground">{zh.cycleNewAnalyzeNow}</span>
                                        </CheckboxField>
                                        {newCycleError && <AlertBox status="danger" testId="cycle-new-error">{newCycleError}</AlertBox>}
                                        <div className="flex justify-end gap-2">
                                            <Button type="button" size="sm" variant="ghost" data-testid="cycle-new-cancel" isDisabled={newCycleBusy} onPress={closeNewCycleModal}>
                                                {zh.cycleNewCancel}
                                            </Button>
                                            <Button
                                                type="submit"
                                                size="sm"
                                                variant="primary"
                                                data-testid="cycle-new-submit"
                                                isDisabled={newCycleBusy || !newCycleForm.sessionId}
                                            >
                                                {newCycleBusy
                                                    ? (newCycleForm.analyzeNow ? zh.cycleNewCreatingAndAnalyzing : zh.cycleNewCreating)
                                                    : zh.cycleNewSubmit}
                                            </Button>
                                        </div>
                                    </form>
                                )}
                            </div>
                        </div>
                    )}
                </section>
            )}

            {view === "runs" && (
                <section className="flex flex-col gap-2.5" data-testid="eval-runs-section">
                    <div>
                        <h2 className="text-sm font-semibold text-foreground">{zh.evalsRunsTitle}</h2>
                        <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsRunsHint}</p>
                    </div>
                    {scenarioFilterRow}
                    {runsCycleFilterId && (
                        <div
                            data-testid="runs-cycle-filter"
                            className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-accent/30 bg-accent-soft px-3 py-2 text-xs text-accent-soft-foreground"
                        >
                            <span>
                                {runsFilterCycle
                                    ? `${zh.runsCycleFilterPrefix}「${runsFilterCycle.title}」${zh.evalsRunsTitle}（${visibleRuns.length}）`
                                    : zh.runsCycleFilterMissing}
                            </span>
                            <Button type="button" size="sm" variant="outline" data-testid="runs-cycle-filter-clear" onPress={() => navigate("/evals/runs")}>
                                {zh.runsCycleFilterClear}
                            </Button>
                        </div>
                    )}
                    {error && <AlertBox status="danger" testId="eval-runs-error">{error}</AlertBox>}
                    {(suites ?? []).filter(suite => visibleRuns.some(run => run.suiteId === suite.id)).map(suite => {
                        const issue = evalCriteriaIssue(suite);
                        if (!issue) return null;
                        const owner = runsFilterCycle ?? cycles?.find(item => item.suiteId === suite.id);
                        return (
                            <div key={suite.id} data-testid="history-criteria-notice" className="rounded-xl border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground">
                                <span>{`${suite.name} · ${issue} ${zh.evalsCriteriaHistory}`}</span>
                                {owner && <Link className="ml-2 underline" state={{ openSuite: suite.id }} to={`/evals/cycles/${encodeURIComponent(owner.id)}/tasks`}>{zh.evalsReviewCriteria}</Link>}
                            </div>
                        );
                    })}
                    <EvalRunCards runs={runs} visibleRuns={visibleRuns} scenarioName={scenarioName} />
                </section>
            )}

            {view === "diagnoses" && (
                <section className="flex flex-col gap-2.5" data-testid="eval-diagnoses-section">
                    <div>
                        <h2 className="text-sm font-semibold text-foreground">{zh.evalsDiagnosesManageTitle}</h2>
                        <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsDiagnosesManageHint}</p>
                    </div>
                    {scenarioFilterRow}
                    {error && <AlertBox status="danger" testId="eval-diagnoses-error">{error}</AlertBox>}
                    {diagnoses && visibleDiagnoses.length === 0 && (
                        <div
                            data-testid="evals-diagnoses-empty"
                            className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
                        >
                            {zh.evalsDiagnosisEmpty}
                        </div>
                    )}
                    {visibleDiagnoses.map(renderDiagnosisRecord)}
                </section>
            )}
        </EvalsLayout>
    );
}
