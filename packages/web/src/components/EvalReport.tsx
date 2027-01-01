import { useState } from "react";
import { Button, Card, Chip } from "@heroui/react";
import { RefreshCw } from "lucide-react";
import type {
  EvalBaselineMetrics,
  EvalCycleEvent,
  EvalCycleEventActor,
  EvalCycleReport,
  EvalCycleStatus,
  EvalReportCandidate,
  EvalReportCandidateSource,
  EvalReportCandidateStatus,
  EvalReportIssue,
  EvalRun,
  EvalTask,
  MechanicalCheckResult,
} from "@reprise-lab/protocol";
import { EVAL_GRADING_VERSION } from "@reprise-lab/protocol";
import { VersionHistoryPanel } from "./VersionHistoryPanel";
import { zh } from "../i18n/zh";
import { editableDelta, reportBaselineComparableToSuite } from "../evals/report";

export type CycleStage = "analyze" | "tasks" | "evolve" | "approve";

type ChipColor = "success" | "danger" | "warning" | "default" | "accent";

export function cycleStatusLabel(status: EvalCycleStatus): string {
  switch (status) {
    case "draft":
      return zh.cycleStatusDraft;
    case "analyzing":
      return zh.cycleStatusAnalyzing;
    case "ready":
      return zh.cycleStatusReady;
    case "evolving":
      return zh.cycleStatusEvolving;
    case "awaiting_approval":
      return zh.cycleStatusAwaitingApproval;
    case "promoted":
      return zh.cycleStatusPromoted;
    case "abandoned":
      return zh.cycleStatusAbandoned;
    default:
      return zh.cycleStatusArchived;
  }
}

export function cycleStatusColor(status: EvalCycleStatus): ChipColor {
  switch (status) {
    case "analyzing":
    case "evolving":
      return "warning";
    case "awaiting_approval":
      return "accent";
    case "promoted":
      return "success";
    case "abandoned":
      return "danger";
    case "archived":
      return "default";
    default:
      return "default";
  }
}

export function candidateStatusLabel(status: EvalReportCandidateStatus): string {
  switch (status) {
    case "draft":
      return zh.campaignReportCandidateStatusDraft;
    case "checks_failed":
      return zh.campaignReportCandidateStatusChecksFailed;
    case "evaluating":
      return zh.campaignReportCandidateStatusEvaluating;
    case "feasible":
      return zh.campaignReportCandidateStatusFeasible;
    case "infeasible":
      return zh.campaignReportCandidateStatusInfeasible;
    case "promoted":
      return zh.campaignReportCandidateStatusPromoted;
    default:
      return zh.campaignReportCandidateStatusRejected;
  }
}

export function candidateStatusColor(status: EvalReportCandidateStatus): ChipColor {
  switch (status) {
    case "feasible":
      return "success";
    case "promoted":
      return "accent";
    case "evaluating":
      return "warning";
    case "infeasible":
    case "checks_failed":
      return "danger";
    default:
      return "default";
  }
}

export function candidateSourceLabel(source: EvalReportCandidateSource): string {
  switch (source) {
    case "manual":
      return zh.campaignReportSourceManual;
    case "analysis":
      return zh.campaignReportSourceAnalysis;
    case "seed":
      return zh.campaignReportSourceSeed;
    case "reflection":
      return zh.campaignReportSourceReflection;
    default:
      return zh.campaignReportSourceMerge;
  }
}

function actorLabel(actor: EvalCycleEventActor): string {
  switch (actor) {
    case "user":
      return "用户";
    case "model":
      return "模型";
    default:
      return "系统";
  }
}

const TARGET_LABELS: Record<string, string> = {
  scenario_skill: "场景技能",
  scenario_prompt: "场景提示词",
  scenario_system_prompt: "场景系统提示词",
  global_skill: "全局技能",
  global_prompt: "全局提示词",
};

export function targetLabel(candidate: EvalReportCandidate): string {
  return TARGET_LABELS[candidate.target] ?? candidate.target;
}

export function fmtScore(value: number | undefined | null): string {
  return value === undefined || value === null || Number.isNaN(value) ? "—" : value.toFixed(2);
}

export function fmtDelta(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
}

export function deltaColor(value: number): string {
  if (value > 0.02) return "text-success";
  if (value < -0.02) return "text-danger";
  return "text-muted";
}

function fmtMs(value: number | undefined): string {
  if (value === undefined) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

function fmtCount(value: number | undefined): string {
  return value === undefined ? "—" : String(value);
}

function fmtToolCalls(value: number | undefined): string {
  return value === undefined ? "—" : value.toFixed(2);
}

function fmtTokens(value: number | undefined): string {
  if (value === undefined) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function splitLabel(split: EvalTask["split"]): string {
  if (split === "regression") return "回归";
  if (split === "holdout") return "留出";
  if (split === "target") return "目标";
  return "—";
}

function runSummaryMetrics(run: EvalRun | null | undefined): {
  passRate?: number;
  avgScore?: number;
  avgLatencyMs?: number;
  avgToolCalls?: number;
  avgTokens?: number;
} {
  if (!run) return {};
  const results = run.results;
  if (results.length === 0) return {};
  const durations = results.map((r) => r.durationMs).filter((v): v is number => typeof v === "number");
  const tokens = results.map((r) => r.usage?.totalTokens).filter((v): v is number => typeof v === "number");
  return {
    passRate: results.filter((r) => r.passed).length / results.length,
    avgScore: run.score,
    ...(durations.length > 0
      ? { avgLatencyMs: Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) }
      : {}),
    avgToolCalls: results.reduce((sum, r) => sum + (r.toolCalls?.length ?? 0), 0) / results.length,
    ...(tokens.length > 0
      ? { avgTokens: Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Baseline metrics + per-task table
// ---------------------------------------------------------------------------

export function BaselineMetricsPanel({
  report,
  baselineOptions,
  selectedBaselineRunId,
  onSelectBaselineRunId,
  baselineStale,
}: {
  report: EvalCycleReport;
  baselineOptions?: Array<{ runId: string; label: string }>;
  selectedBaselineRunId?: string;
  onSelectBaselineRunId?: (runId: string) => void;
  baselineStale?: boolean;
}) {
  const metrics: EvalBaselineMetrics | null = report.baselineMetrics;
  const metricItems = metrics
    ? [
        { id: "passRate", label: zh.campaignReportMetricPassRate, value: `${Math.round((metrics.passRate ?? 0) * 100)}%` },
        { id: "avgScore", label: zh.campaignReportMetricAvgScore, value: fmtScore(metrics.avgScore) },
        ...(metrics.editableScore !== undefined
          ? [{ id: "editableScore", label: zh.campaignReportEditableScore, value: fmtScore(metrics.editableScore) }]
          : []),
        { id: "avgLatencyMs", label: zh.campaignReportMetricAvgLatency, value: fmtMs(metrics.avgLatencyMs) },
        { id: "avgToolCalls", label: zh.campaignReportMetricAvgToolCalls, value: fmtToolCalls(metrics.avgToolCalls) },
        { id: "avgTokens", label: zh.campaignReportMetricAvgTokens, value: fmtTokens(metrics.avgTokens) },
        { id: "taskCount", label: zh.campaignReportMetricTaskCount, value: String(metrics.taskCount ?? 0) },
      ]
    : [];
  return (
    <Card data-testid="report-baseline" className="gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportBaselineTitle}</h2>
          <p className="mt-1 text-[11px] text-muted">{report.cycle.title}</p>
        </div>
        {baselineOptions && baselineOptions.length > 0 && onSelectBaselineRunId && (
          <div className="flex flex-wrap items-center gap-1.5">
            <label htmlFor="report-baseline-select" className="text-[11px] text-muted">
              {zh.campaignReportBaselineSelectLabel}
            </label>
            <select
              id="report-baseline-select"
              data-testid="report-baseline-select"
              value={selectedBaselineRunId ?? ""}
              onChange={(e) => onSelectBaselineRunId(e.target.value)}
              className="h-8 max-w-[260px] rounded-full border border-border bg-surface px-3 text-[11px] text-foreground outline-none focus:border-accent"
            >
              <option value="">{zh.campaignReportBaselineCurrent}</option>
              {baselineOptions.map((option) => (
                <option key={option.runId} value={option.runId}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {baselineStale && (
        <div
          data-testid="report-baseline-stale"
          className="rounded-xl border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground"
        >
          {zh.baselineStaleBanner}
        </div>
      )}
      {selectedBaselineRunId && (
        <div data-testid="report-baseline-override-note" className="text-[11px] text-muted">
          {zh.baselineOverrideNote}
        </div>
      )}
      {!metrics || !report.baselineRun ? (
        <div
          data-testid="report-baseline-empty"
          className="rounded-xl border border-dashed border-border px-3 py-5 text-center text-xs text-muted"
        >
          {zh.campaignReportBaselineEmpty}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" data-testid="report-baseline-metrics">
            {metricItems.map((item) => (
              <div
                key={item.id}
                data-testid={`report-metric-${item.id}`}
                className="rounded-xl border border-border bg-surface px-3 py-2"
              >
                <div className="text-[10px] text-muted">{item.label}</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-foreground">{item.value}</div>
              </div>
            ))}
          </div>
          {report.baselineRun && report.suite && report.baselineRun.suiteUpdatedAt !== report.suite.updatedAt && (
            <div
              data-testid="report-baseline-revision-note"
              className="rounded-xl border border-border bg-surface-secondary px-3 py-2 text-[11px] text-muted"
            >
              {zh.campaignReportBaselineRevisionNote}
            </div>
          )}
          {report.suite && report.baselineRun && (
            <div className="overflow-x-auto rounded-xl border border-border" data-testid="report-baseline-table">
              <table className="w-full min-w-[760px] border-collapse text-left text-[11px]">
                <thead className="bg-surface-secondary text-muted">
                  <tr>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportTaskCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportSplitCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportResultCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportScoreCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportChecksCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportLatencyCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportToolCallsCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportTokensCol}</th>
                    <th className="px-2.5 py-2 font-medium">{zh.campaignReportOutputCol}</th>
                  </tr>
                </thead>
                <tbody>
                  {(report.baselineRun.suiteUpdatedAt === report.suite.updatedAt
                    ? report.suite.tasks.map((task) => {
                        const result = report.baselineRun!.results.find((r) => r.taskId === task.id);
                        return { id: task.id, name: task.name || task.id, rawName: task.name, split: task.split, result };
                      })
                    : report.baselineRun.results.map((result) => ({
                        id: result.taskId,
                        name: result.taskName || result.taskId,
                        rawName: result.taskName,
                        split: undefined,
                        result,
                      }))
                  ).map(({ id, name, rawName, split, result }) => {
                    return (
                      <tr key={id} data-testid={`report-baseline-task-${id}`} className="border-t border-border align-top">
                        <td className="px-2.5 py-2">
                          <div className="font-medium text-foreground">{name}</div>
                          {rawName && <div className="font-mono text-[10px] text-muted">{id}</div>}
                        </td>
                        <td className="px-2.5 py-2 text-muted">{splitLabel(split)}</td>
                        <td className="px-2.5 py-2">
                          {result ? (
                            <Chip
                              color={result.pendingReview || result.outcome === "needs_review" ? "warning" : result.passed ? "success" : "danger"}
                              variant="soft"
                              size="sm"
                            >
                              {result.pendingReview || result.outcome === "needs_review"
                                ? zh.campaignReportPendingReview
                                : result.outcome === "run_error" || result.error
                                  ? zh.evalsExecutionError
                                  : result.passed
                                    ? zh.campaignReportPassed
                                    : zh.campaignReportFailed}
                            </Chip>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-2.5 py-2 font-mono">
                          {result?.pendingReview || result?.outcome === "needs_review"
                            ? zh.campaignReportPendingReview
                            : fmtScore(result?.error || result?.outcome === "run_error" ? undefined : result?.score)}
                        </td>
                        <td className="px-2.5 py-2">
                          {result ? (
                            <details>
                              <summary className="cursor-pointer select-none text-muted">
                                {`${result.checks.filter((c) => c.passed).length}/${result.checks.length}`}
                              </summary>
                              <ul className="mt-1 flex flex-col gap-0.5">
                                {result.checks.map((check, index) => {
                                  const needsReview = check.status === "needs_review";
                                  const mark = needsReview ? "?" : check.passed ? "✓" : "✗";
                                  const tone = needsReview ? "text-warning" : check.passed ? "text-success" : "text-danger";
                                  return (
                                    <li key={index} className={tone}>
                                      {`${mark} ${check.description}${check.detail ? ` · ${check.detail}` : ""}`}
                                    </li>
                                  );
                                })}
                              </ul>
                            </details>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-2.5 py-2 font-mono">{fmtMs(result?.durationMs)}</td>
                        <td className="px-2.5 py-2 font-mono">{fmtCount(result?.toolCalls?.length)}</td>
                        <td className="px-2.5 py-2 font-mono">{fmtTokens(result?.usage?.totalTokens)}</td>
                        <td className="max-w-[220px] px-2.5 py-2 text-muted">
                          {result?.error ? (
                            <span className="text-danger">{result.error}</span>
                          ) : (
                            <span className="line-clamp-2 break-words">{result?.finalText?.slice(0, 80) || "—"}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Issues (aggregated from diagnosis)
// ---------------------------------------------------------------------------

function categoryLabel(category: EvalReportIssue["category"]): string {
  switch (category) {
    case "skill":
      return "技能";
    case "prompt":
      return "提示词";
    case "mcp":
      return "MCP";
    case "mixed":
      return "混合";
    default:
      return "不可改进";
  }
}

export function ReportIssuesPanel({ report }: { report: EvalCycleReport }) {
  if (report.issues.length === 0) return null;
  const labelByKey = new Map(report.candidates.map((candidate) => [candidate.key, candidate.label]));
  return (
    <Card data-testid="report-issues" className="gap-3 p-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportIssuesTitle}</h2>
        <p className="mt-1 text-[11px] text-muted">{zh.campaignReportIssuesHint}</p>
      </div>
      <ul className="flex flex-col gap-2">
        {report.issues.map((issue) => (
          <li key={issue.id} data-testid={`report-issue-${issue.id}`} className="rounded-xl border border-border bg-surface p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip color="default" variant="soft" size="sm">{categoryLabel(issue.category)}</Chip>
              {issue.turnIndex !== undefined && (
                <Chip color="default" variant="soft" size="sm">{`${zh.campaignReportIssueTurnPrefix} ${issue.turnIndex}`}</Chip>
              )}
              <Chip color="default" variant="soft" size="sm">
                {`${zh.campaignReportIssueConfidencePrefix} ${issue.confidence.toFixed(2)}`}
              </Chip>
              {issue.baselineHits ? (
                <Chip color={issue.baselineHits.failed > 0 ? "danger" : "success"} variant="soft" size="sm">
                  {`${zh.campaignReportIssueHits} ${issue.baselineHits.failed}/${issue.baselineHits.total} ${zh.campaignReportIssueTasks}`}
                </Chip>
              ) : (
                <Chip color="default" variant="soft" size="sm">{zh.campaignReportIssueNotApplicable}</Chip>
              )}
              {issue.adviceCount > 0 && (
                <Chip color="accent" variant="soft" size="sm">{`${zh.campaignReportIssueAdvice} × ${issue.adviceCount}`}</Chip>
              )}
            </div>
            <div className="mt-1.5 text-xs text-foreground">{issue.rootCause}</div>
            {issue.relatedCandidateKeys && issue.relatedCandidateKeys.length > 0 && (
              <div
                data-testid={`report-issue-related-${issue.id}`}
                className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted"
              >
                <span>{`${zh.campaignReportIssueRelatedCandidates}：`}</span>
                {issue.relatedCandidateKeys.map((key) => {
                  const label = labelByKey.get(key);
                  return label ? (
                    <Chip key={key} color="accent" variant="soft" size="sm">{label}</Chip>
                  ) : null;
                })}
              </div>
            )}
            {issue.suggestion && <div className="mt-1 text-[11px] text-muted">{`建议：${issue.suggestion}`}</div>}
            {issue.expectation && (
              <div className="mt-1 text-[11px] text-muted">{`期望：${issue.expectation}`}</div>
            )}
            {issue.evidence.length > 0 && (
              <details className="mt-1.5 text-[11px] text-muted">
                <summary className="cursor-pointer select-none">{zh.campaignReportIssueEvidenceToggle}</summary>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {issue.evidence.map((ev, index) => (
                    <li key={index} className="break-words">{ev.excerpt}</li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Candidate matrix
// ---------------------------------------------------------------------------

function MechanicalChecks({ checks }: { checks: MechanicalCheckResult[] }) {
  if (checks.length === 0) return null;
  const blocked = checks.filter((c) => c.level === "block" && !c.passed).length;
  return (
    <div className="mt-2" data-testid="candidate-checks">
      <div className="flex items-center gap-1.5 text-[10px] text-muted">
        <span className="font-medium">{zh.campaignReportChecksTitle}</span>
        <span className={blocked > 0 ? "text-danger" : "text-success"}>
          {blocked > 0 ? `${zh.campaignReportChecksBlocked} ${blocked}` : zh.campaignReportChecksAllPassed}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {checks.map((check) => (
          <span
            key={check.id}
            title={check.detail ?? check.label}
            data-testid={`candidate-check-${check.id}`}
            className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] ${
              check.passed
                ? "border-border text-muted"
                : check.level === "block"
                  ? "border-danger/40 text-danger"
                  : "border-warning/40 text-warning"
            }`}
          >
            {`${check.passed ? "✓" : check.level === "block" ? "✗" : "!"} ${check.label}`}
          </span>
        ))}
      </div>
    </div>
  );
}

export function CandidateMatrix({
  report,
  selectedKey,
  onSelect,
}: {
  report: EvalCycleReport;
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
}) {
  return (
    <Card data-testid="report-candidates" className="gap-3 p-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportCandidatesTitle}</h2>
        <p className="mt-1 text-[11px] text-muted">{zh.campaignReportCandidatesHint}</p>
      </div>
      {report.candidates.length === 0 ? (
        <div
          data-testid="report-candidates-empty"
          className="rounded-xl border border-dashed border-border px-3 py-5 text-center text-xs text-muted"
        >
          {zh.campaignReportCandidatesEmpty}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {report.candidates.map((candidate) => {
            // Compare each candidate only with the editable-score baseline it was actually gated against.
            const score = candidate.editableScore;
            const delta = editableDelta(score, candidate.baselineScore);
            const selected = selectedKey === candidate.key;
            return (
              <button
                key={candidate.key}
                type="button"
                data-testid={`report-candidate-${candidate.label}`}
                data-candidate-key={candidate.key}
                onClick={() => onSelect?.(candidate.key)}
                className={`flex flex-col gap-1.5 rounded-2xl border p-3 text-left transition ${
                  selected ? "border-accent bg-accent-soft" : "border-border bg-surface hover:bg-surface-secondary"
                }`}
              >
                <div className="flex items-start gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent-soft-foreground">
                    {candidate.label}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-foreground">
                      {candidate.name || `(${targetLabel(candidate)})`}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-muted">
                      <span>{targetLabel(candidate)}</span>
                      <span>·</span>
                      <span>{candidateSourceLabel(candidate.source)}</span>
                      {candidate.generation !== undefined && (
                        <>
                          <span>·</span>
                          <span>{`${zh.campaignReportGenerationPrefix} ${candidate.generation} ${zh.campaignReportGenerationSuffix}`}</span>
                        </>
                      )}
                    </div>
                  </div>
                  {candidate.evaluating && <RefreshCw size={13} className="mt-1 animate-spin text-muted" />}
                  <span data-testid={`report-candidate-status-${candidate.label}`}>
                    <Chip color={candidateStatusColor(candidate.status)} variant="soft" size="sm">
                      {candidateStatusLabel(candidate.status)}
                    </Chip>
                  </span>
                </div>
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-mono text-lg font-semibold text-foreground">{fmtScore(score)}</span>
                  <span className={`font-mono text-[11px] ${delta !== undefined ? deltaColor(delta) : "text-muted"}`}>
                    {`${zh.campaignReportDeltaPrefix} ${delta !== undefined ? fmtDelta(delta) : "—"}`}
                  </span>
                  <span className="text-[10px] text-muted">{zh.campaignReportEditableScore}</span>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted">
                  <span>{`${zh.campaignReportLatencyCol} ${fmtMs(candidate.avgLatencyMs)}`}</span>
                  <span>{`${zh.campaignReportToolCallsCol} ${fmtToolCalls(candidate.avgToolCalls)}`}</span>
                  <span>{`${zh.campaignReportTokensCol} ${fmtTokens(candidate.avgTokens)}`}</span>
                </div>
                {candidate.rationale && (
                  <div className="line-clamp-2 text-[11px] text-muted">{candidate.rationale}</div>
                )}
                <MechanicalChecks checks={candidate.mechanicalChecks} />
                {candidate.gateReasons && candidate.gateReasons.length > 0 && (
                  <div className="mt-1 text-[10px] text-danger" data-testid={`report-candidate-gate-${candidate.label}`}>
                    {`${zh.campaignReportGatePrefix}：${candidate.gateReasons.join("；")}`}
                  </div>
                )}
                {candidate.error && (
                  <div className="mt-1 break-words text-[10px] text-danger">{candidate.error}</div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Comparison table (baseline + evaluated candidates)
// ---------------------------------------------------------------------------

function taskMean(
  tasks: EvalTask[],
  split: EvalTask["split"] | null,
  scoreOf: (taskId: string) => number | undefined,
): number | undefined {
  const selected = tasks.filter((t) => split === null || t.split === split);
  if (selected.length === 0) return undefined;
  const scores = selected.map((t) => scoreOf(t.id));
  if (scores.some((s) => s === undefined)) return undefined;
  return (scores as number[]).reduce((a, b) => a + b, 0) / scores.length;
}

function fixtureGroupLabel(key: string | undefined): string {
  if (!key) return zh.campaignReportFixtureUnknown;
  if (key === "recorded") return zh.campaignReportFixtureRecorded;
  if (key === "baseline_mock") return zh.campaignReportFixtureBaselineMock;
  return `${zh.campaignReportFixtureSets}：${key}`;
}

export function ComparisonTable({
  report,
  selectedKey,
  onSelect,
}: {
  report: EvalCycleReport;
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
}) {
  const candidates = report.candidates.filter(
    (c) => c.editableScore !== undefined || c.evalScore !== undefined || c.perTask !== undefined,
  );
  const tasks = report.suite?.tasks ?? [];
  const baseline = report.baselineMetrics;
  const baselineEditable = baseline?.editableScore;
  const baselineCompatible = reportBaselineComparableToSuite(report.baselineRun, report.suite);
  const baselineGradingCurrent = report.baselineRun?.gradingVersion === EVAL_GRADING_VERSION;
  const baselineTaskScore = (taskId: string): number | undefined =>
    report.baselineRun?.results.find((r) => r.taskId === taskId)?.score;
  const candidateTaskScore = (candidate: EvalReportCandidate, taskId: string): number | undefined =>
    candidate.perTask?.[taskId];
  const baselineTargetAvg = tasks.length > 0 ? taskMean(tasks, "target", baselineTaskScore) : undefined;
  const fmtPct = (value: number | undefined): string => (value === undefined ? "—" : `${Math.round(value * 100)}%`);

  if (!baseline || candidates.length === 0) {
    return (
      <Card data-testid="report-comparison" className="gap-3 p-4">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportComparisonTitle}</h2>
          <p className="mt-1 text-[11px] text-muted">{zh.campaignReportComparisonHint}</p>
        </div>
        <div className="rounded-xl border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
          {zh.campaignReportComparisonNoEvaluated}
        </div>
      </Card>
    );
  }

  // Group candidates by replay fixture key: different fixture sets are never compared by delta.
  const groups = new Map<string, EvalReportCandidate[]>();
  for (const candidate of candidates) {
    const key = candidate.fixtureKey ?? "unknown";
    const list = groups.get(key) ?? [];
    list.push(candidate);
    groups.set(key, list);
  }
  const multiGroup = groups.size > 1;
  const recommendedKey = report.recommendation.candidateKey;

  const renderTable = (groupKey: string, groupCandidates: EvalReportCandidate[]) => {
    const sameFixtureAsBaseline = groupKey === "unknown" || !baseline.fixtureKey || groupKey === baseline.fixtureKey;
    const deltaComparable = sameFixtureAsBaseline && baselineCompatible && baselineGradingCurrent;
    const rows: Array<{
      id: string;
      label: string;
      baseline: string;
      values: Array<{ text: string; className?: string }>;
    }> = [];
    rows.push({
      id: "editableScore",
      label: zh.campaignReportEditableScore,
      baseline: fmtScore(baselineEditable),
      values: groupCandidates.map((c) => ({ text: fmtScore(c.editableScore) })),
    });
    rows.push({
      id: "targetAvg",
      label: zh.campaignReportComparisonTargetAvg,
      baseline: fmtScore(baselineTargetAvg),
      values: groupCandidates.map((c) => ({
        text: fmtScore(tasks.length > 0 ? taskMean(tasks, "target", (id) => candidateTaskScore(c, id)) : undefined),
      })),
    });
    for (const task of tasks) {
      rows.push({
        id: `task-${task.id}`,
        label: task.name || task.id,
        baseline: fmtScore(baselineTaskScore(task.id)),
        values: groupCandidates.map((c) => ({ text: fmtScore(candidateTaskScore(c, task.id)) })),
      });
    }
    rows.push({
      id: "passRate",
      label: zh.campaignReportMetricPassRate,
      baseline: fmtPct(baseline.passRate),
      values: groupCandidates.map((c) => ({ text: fmtPct(c.passRate) })),
    });
    rows.push({
      id: "latency",
      label: zh.campaignReportMetricAvgLatency,
      baseline: fmtMs(baseline.avgLatencyMs),
      values: groupCandidates.map((c) => ({ text: fmtMs(c.avgLatencyMs) })),
    });
    rows.push({
      id: "toolCalls",
      label: zh.campaignReportMetricAvgToolCalls,
      baseline: fmtToolCalls(baseline.avgToolCalls),
      values: groupCandidates.map((c) => ({ text: fmtToolCalls(c.avgToolCalls) })),
    });
    rows.push({
      id: "tokens",
      label: zh.campaignReportMetricAvgTokens,
      baseline: fmtTokens(baseline.avgTokens),
      values: groupCandidates.map((c) => ({ text: fmtTokens(c.avgTokens) })),
    });
    rows.push({
      id: "delta",
      label: zh.campaignReportComparisonDeltaRow,
      baseline: "—",
      values: groupCandidates.map((c) => {
        if (!deltaComparable) return { text: "—" };
        const delta = editableDelta(c.editableScore, baselineEditable);
        return delta === undefined ? { text: "—" } : { text: fmtDelta(delta), className: deltaColor(delta) };
      }),
    });
    return (
      <div className="overflow-x-auto rounded-xl border border-border" key={groupKey}>
        {multiGroup && (
          <div
            data-testid={`report-comparison-group-${groupKey}`}
            className="flex flex-wrap items-center gap-2 border-b border-border bg-surface-secondary px-2.5 py-1.5 text-[11px] text-muted"
          >
            <span className="font-medium text-foreground">{`${zh.campaignReportFixtureGroup}：${fixtureGroupLabel(groupKey)}`}</span>
            {!sameFixtureAsBaseline && <span>{zh.campaignReportFixtureDifferent}</span>}
          </div>
        )}
        <table className="w-full min-w-[520px] border-collapse text-left text-[11px]" data-testid="report-comparison-table">
          <thead className="bg-surface-secondary text-muted">
            <tr>
              <th className="px-2.5 py-2 font-medium">{zh.campaignReportComparisonMetricCol}</th>
              <th className="px-2.5 py-2 font-medium">{zh.campaignReportComparisonBaselineCol}</th>
              {groupCandidates.map((c) => (
                <th
                  key={c.key}
                  className={`px-2.5 py-2 font-medium ${c.key === selectedKey ? "text-accent" : ""}`}
                >
                  <button type="button" className="inline-flex items-center gap-1" onClick={() => onSelect?.(c.key)}>
                    <span>{c.label}</span>
                    {c.key === recommendedKey && (
                      <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[9px] text-accent-soft-foreground">
                        {zh.campaignReportParetoRecommended}
                      </span>
                    )}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t border-border" data-testid={`comparison-row-${row.id}`}>
                <td className="px-2.5 py-1.5 text-muted">{row.label}</td>
                <td className="px-2.5 py-1.5 font-mono">{row.baseline}</td>
                {row.values.map((value, index) => (
                  <td key={groupCandidates[index]!.key} className={`px-2.5 py-1.5 font-mono ${value.className ?? ""}`}>
                    {value.text}
                  </td>
                ))}
              </tr>
            ))}
            <tr className="border-t border-border align-top" data-testid="report-comparison-gate">
              <td className="px-2.5 py-1.5 text-muted">{zh.campaignReportComparisonGateRow}</td>
              <td className="px-2.5 py-1.5 text-muted">—</td>
              {groupCandidates.map((c) => (
                <td key={c.key} className="px-2.5 py-1.5">
                  {c.gatePassed === true ? (
                    <span className="text-success">{zh.campaignReportGatePassed}</span>
                  ) : c.gatePassed === false ? (
                    <span className="text-danger">
                      {zh.campaignReportGateFailed}
                      {c.gateReasons && c.gateReasons.length > 0 ? `：${c.gateReasons.join("；")}` : ""}
                    </span>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <Card data-testid="report-comparison" className="gap-3 p-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportComparisonTitle}</h2>
        <p className="mt-1 text-[11px] text-muted">{zh.campaignReportComparisonHint}</p>
        {baseline.fixtureKey && (
          <p className="mt-0.5 text-[10px] text-muted" data-testid="report-comparison-baseline-fixture">
            {`${zh.campaignReportComparisonBaselineFixture}：${fixtureGroupLabel(baseline.fixtureKey)}`}
          </p>
        )}
        {report.baselineRun && (
          <p className="mt-0.5 break-all font-mono text-[10px] text-muted" data-testid="report-comparison-baseline-run">
            {`${zh.campaignReportComparisonBaselineRun}：${report.baselineRun.id} · ${new Date(report.baselineRun.startedAt).toLocaleString()}`}
          </p>
        )}
        {report.baselineRun && !baselineCompatible && (
          <p className="mt-0.5 text-[10px] text-warning-soft-foreground" data-testid="report-comparison-baseline-mismatch">
            {zh.campaignReportBaselineRevisionNote}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-3">{Array.from(groups.entries()).map(([key, list]) => renderTable(key, list))}</div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Pareto frontier chart + recommendation
// ---------------------------------------------------------------------------

type ParetoMetric = "latency" | "toolCalls" | "tokens";

function metricValue(candidate: EvalReportCandidate, metric: ParetoMetric): number | undefined {
  if (metric === "latency") return candidate.avgLatencyMs;
  if (metric === "toolCalls") return candidate.avgToolCalls;
  return candidate.avgTokens;
}

function metricBaselineValue(metrics: EvalBaselineMetrics | null, metric: ParetoMetric): number | undefined {
  if (!metrics) return undefined;
  if (metric === "latency") return metrics.avgLatencyMs;
  if (metric === "toolCalls") return metrics.avgToolCalls;
  return metrics.avgTokens;
}

function metricFormat(value: number, metric: ParetoMetric): string {
  if (metric === "latency") return fmtMs(Math.round(value));
  if (metric === "tokens") return fmtTokens(Math.round(value));
  return value.toFixed(2);
}

export function ParetoPanel({
  report,
  selectedKey,
  onSelect,
  onContinueEvolution,
  continueBusy,
}: {
  report: EvalCycleReport;
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
  onContinueEvolution?: () => void;
  continueBusy?: boolean;
}) {
  const [metric, setMetric] = useState<ParetoMetric>("latency");
  const recommendedKey = report.recommendation.candidateKey;
  const points = report.candidates
    .map((candidate) => {
      const y = candidate.editableScore;
      const x = metricValue(candidate, metric);
      return y !== undefined && x !== undefined ? { candidate, x, y } : null;
    })
    .filter((p): p is { candidate: EvalReportCandidate; x: number; y: number } => Boolean(p));
  const frontierIds = new Set(report.pareto.frontier);
  const frontierPoints = points.filter((p) => frontierIds.has(p.candidate.id));
  const baselineMetrics = report.baselineMetrics;
  const baselineX = metricBaselineValue(baselineMetrics, metric);
  const baselineY = baselineMetrics?.editableScore;
  const allX = [...points.map((p) => p.x), ...(baselineX !== undefined ? [baselineX] : [])];
  const allY = [...points.map((p) => p.y), ...(baselineY !== undefined ? [baselineY] : [])];
  const minX = allX.length > 0 ? Math.min(...allX) : 0;
  const maxX = allX.length > 0 ? Math.max(...allX) : 1;
  const minY = Math.min(0, allY.length > 0 ? Math.min(...allY) : 0);
  const maxY = Math.max(1, allY.length > 0 ? Math.max(...allY) : 1);
  const padX = maxX > minX ? (maxX - minX) * 0.1 : 1;
  const xLo = minX - padX;
  const xHi = maxX + padX;
  const chartW = 360;
  const chartH = 210;
  const left = 34;
  const right = 12;
  const top = 14;
  const bottom = 28;
  const px = (x: number) => left + ((x - xLo) / (xHi - xLo || 1)) * (chartW - left - right);
  const py = (y: number) => top + (1 - (y - minY) / (maxY - minY || 1)) * (chartH - top - bottom);
  const metricLabel =
    metric === "latency"
      ? zh.campaignReportParetoMetricLatency
      : metric === "toolCalls"
        ? zh.campaignReportParetoMetricToolCalls
        : zh.campaignReportParetoMetricTokens;

  const frontierCandidates = report.candidates.filter(
    (c) => frontierIds.has(c.id) || (report.pareto.frontier.length === 0 && (c.status === "feasible" || c.status === "promoted")),
  );
  const bestCandidate =
    frontierCandidates.find((c) => c.key === recommendedKey) ?? report.candidates.find((c) => c.key === recommendedKey);
  const sortedFrontier = [...frontierPoints].sort((a, b) => a.x - b.x);

  return (
    <Card data-testid="report-pareto" className="gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportParetoTitle}</h2>
          <p className="mt-1 text-[11px] text-muted">{zh.campaignReportParetoHint}</p>
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Pareto X metric">
          {(["latency", "toolCalls", "tokens"] as ParetoMetric[]).map((m) => (
            <button
              key={m}
              type="button"
              data-testid={`pareto-metric-${m}`}
              onClick={() => setMetric(m)}
              className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                metric === m ? "border-accent bg-accent-soft text-accent-soft-foreground" : "border-border text-muted hover:bg-surface-secondary"
              }`}
            >
              {m === "latency"
                ? zh.campaignReportParetoMetricLatency
                : m === "toolCalls"
                  ? zh.campaignReportParetoMetricToolCalls
                  : zh.campaignReportParetoMetricTokens}
            </button>
          ))}
        </div>
      </div>
      {points.length === 0 && baselineX === undefined ? (
        <div
          data-testid="report-pareto-empty"
          className="rounded-xl border border-dashed border-border px-3 py-5 text-center text-xs text-muted"
        >
          {zh.campaignReportParetoEmpty}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <div className="rounded-xl border border-border bg-surface p-2">
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="h-auto w-full" role="img" aria-label={zh.campaignReportParetoTitle}>
              {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                const yVal = minY + t * (maxY - minY);
                const y = py(yVal);
                return (
                  <g key={t}>
                    <line x1={left} y1={y} x2={chartW - right} y2={y} stroke="currentColor" className="text-border" strokeWidth="0.5" />
                    <text x={left - 4} y={y + 3} textAnchor="end" className="fill-current text-[8px] text-muted">
                      {yVal.toFixed(2)}
                    </text>
                  </g>
                );
              })}
              <line
                x1={left}
                y1={chartH - bottom}
                x2={chartW - right}
                y2={chartH - bottom}
                stroke="currentColor"
                className="text-border"
                strokeWidth="0.7"
              />
              <text x={(left + chartW - right) / 2} y={chartH - 4} textAnchor="middle" className="fill-current text-[8px] text-muted">
                {metricLabel}
              </text>
              {sortedFrontier.length >= 2 && (
                <polyline
                  points={sortedFrontier.map((p) => `${px(p.x)},${py(p.y)}`).join(" ")}
                  fill="none"
                  stroke="currentColor"
                  className="text-accent"
                  strokeWidth="1"
                  strokeDasharray="4 3"
                />
              )}
              {baselineX !== undefined && baselineY !== undefined && (
                <g data-testid="pareto-baseline-point">
                  <title>{`${zh.campaignReportParetoBaseline}: ${metricFormat(baselineX, metric)} / ${baselineY.toFixed(2)}`}</title>
                  <polygon
                    points={`${px(baselineX)},${py(baselineY) - 5} ${px(baselineX) + 5},${py(baselineY)} ${px(baselineX)},${py(baselineY) + 5} ${px(baselineX) - 5},${py(baselineY)}`}
                    fill="currentColor"
                    className="text-muted"
                  />
                  <text x={px(baselineX) + 6} y={py(baselineY) + 3} className="fill-current text-[8px] text-muted">
                    {zh.campaignReportParetoBaseline}
                  </text>
                </g>
              )}
              {points.map(({ candidate, x, y }) => {
                const feasible = candidate.status === "feasible" || candidate.status === "promoted";
                const isFrontier = frontierIds.has(candidate.id) || (report.pareto.frontier.length === 0 && feasible);
                const isRecommended = candidate.key === recommendedKey;
                const cx = px(x);
                const cy = py(y);
                return (
                  <g
                    key={candidate.key}
                    data-testid={`pareto-point-${candidate.label}`}
                    className="cursor-pointer"
                    onClick={() => onSelect?.(candidate.key)}
                  >
                    <title>
                      {`${candidate.label} ${candidate.name || ""} · ${metricFormat(x, metric)} · ${y.toFixed(2)}`}
                    </title>
                    {isRecommended && (
                      <circle cx={cx} cy={cy} r={8} fill="none" stroke="currentColor" className="text-accent" strokeWidth="1" />
                    )}
                    {feasible ? (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={4}
                        fill={isRecommended ? "#059669" : isFrontier ? "#2563eb" : "#64748b"}
                        opacity={selectedKey === candidate.key ? 1 : 0.85}
                      />
                    ) : (
                      <g stroke="#ef4444" strokeWidth="1.2">
                        <line x1={cx - 3.5} y1={cy - 3.5} x2={cx + 3.5} y2={cy + 3.5} />
                        <line x1={cx - 3.5} y1={cy + 3.5} x2={cx + 3.5} y2={cy - 3.5} />
                      </g>
                    )}
                    <text x={cx + 6} y={cy - 4} className="fill-current text-[9px] text-foreground">
                      {candidate.label}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
          <div className="flex flex-col gap-2" data-testid="pareto-frontier-list">
            <div className="text-[11px] font-medium text-muted">{zh.campaignReportParetoFrontierList}</div>
            {frontierCandidates.length === 0 ? (
              <div className="text-[11px] text-muted">—</div>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {frontierCandidates.map((c) => (
                  <li key={c.key}>
                    <button
                      type="button"
                      onClick={() => onSelect?.(c.key)}
                      className={`w-full rounded-xl border px-2.5 py-2 text-left text-[11px] transition ${
                        selectedKey === c.key ? "border-accent bg-accent-soft" : "border-border bg-surface hover:bg-surface-secondary"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground">{`${c.label} · ${c.name || targetLabel(c)}`}</span>
                        {c.key === recommendedKey && (
                          <Chip color="success" variant="soft" size="sm">{zh.campaignReportParetoRecommended}</Chip>
                        )}
                        <span className="text-muted">{candidateSourceLabel(c.source)}</span>
                        {c.generation !== undefined && (
                          <span className="text-muted">{`${zh.campaignReportGenerationPrefix} ${c.generation} ${zh.campaignReportGenerationSuffix}`}</span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-x-3 text-[10px] text-muted">
                        <span>{`${zh.campaignReportEditableScore} ${fmtScore(c.editableScore)}`}</span>
                        <span>{`${zh.campaignReportMetricAvgLatency} ${fmtMs(c.avgLatencyMs)}`}</span>
                        <span>{`${zh.campaignReportMetricAvgToolCalls} ${fmtToolCalls(c.avgToolCalls)}`}</span>
                        <span>{`${zh.campaignReportMetricAvgTokens} ${fmtTokens(c.avgTokens)}`}</span>
                      </div>
                      {c.parents && c.parents.length > 0 && (
                        <div className="mt-0.5 font-mono text-[10px] text-muted">{`${zh.evalsEvolutionParentsPrefix}：${c.parents.join(", ")}`}</div>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {bestCandidate && (
              <div className="rounded-xl border border-border bg-surface-secondary px-2.5 py-2 text-[11px]" data-testid="pareto-best-lineage">
                <div className="font-medium text-foreground">{`${zh.campaignReportParetoRecommended}：${bestCandidate.label}（${bestCandidate.name || targetLabel(bestCandidate)}）`}</div>
                {bestCandidate.rationale && <div className="mt-0.5 text-muted">{bestCandidate.rationale}</div>}
              </div>
            )}
            {frontierCandidates.length >= 2 && (
              <div className="rounded-xl border border-accent/40 bg-accent-soft px-2.5 py-2 text-[11px]" data-testid="pareto-combo-hint">
                <div className="font-medium text-foreground">{zh.campaignReportParetoComboTitle}</div>
                <div className="mt-0.5 text-muted">{zh.campaignReportParetoComboText}</div>
                {onContinueEvolution && (
                  <div className="mt-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="pareto-continue-evolution"
                      isDisabled={Boolean(continueBusy)}
                      onPress={onContinueEvolution}
                    >
                      {continueBusy ? <RefreshCw size={13} className="animate-spin" /> : null}
                      {continueBusy ? zh.evalsEvolutionStarting : zh.campaignReportParetoContinue}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

export function RecommendationCard({
  report,
  onSelect,
}: {
  report: EvalCycleReport;
  onSelect?: (key: string) => void;
}) {
  const recommendation = report.recommendation;
  return (
    <Card data-testid="report-recommendation" className="gap-2 p-4">
      <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportRecommendationTitle}</h2>
      <div className="text-xs font-medium text-foreground" data-testid="report-recommendation-text">
        {recommendation.text || zh.campaignReportRecommendationEmpty}
      </div>
      {recommendation.reasons.length > 0 && (
        <ul className="flex list-disc flex-col gap-0.5 pl-4 text-[11px] text-muted">
          {recommendation.reasons.map((reason, index) => (
            <li key={index}>{reason}</li>
          ))}
        </ul>
      )}
      {recommendation.candidateKey && onSelect && (
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="report-recommendation-select"
            onPress={() => onSelect(recommendation.candidateKey!)}
          >
            {`${zh.campaignReportSelectCandidate} ${recommendation.label ?? ""}`}
          </Button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Post-promotion check
// ---------------------------------------------------------------------------

export function PostCheckPanel({
  report,
  busy,
  disabled,
  onPostCheck,
}: {
  report: EvalCycleReport;
  busy: boolean;
  disabled?: boolean;
  onPostCheck: () => void;
}) {
  const before = report.postCheckBaselineMetrics ?? report.baselineMetrics;
  const run = report.postCheckRun;
  const after = runSummaryMetrics(run);
  const promoted = Boolean(report.cycle.promotedProposalId);
  const comparable = report.postCheckComparable !== false;
  const rows: Array<{ id: string; label: string; before: string; after: string; delta?: string; deltaClass?: string }> = [];
  if (before && run) {
    const deltaNum = (a: number | undefined, b: number | undefined): number | undefined =>
      comparable && a !== undefined && b !== undefined ? b - a : undefined;
    const push = (
      id: string,
      label: string,
      beforeVal: number | undefined,
      afterVal: number | undefined,
      fmt: (v: number | undefined) => string,
      deltaFmt: (v: number) => string = fmtDelta,
      lowerIsBetter = false,
    ) => {
      const delta = deltaNum(beforeVal, afterVal);
      let deltaClass: string | undefined;
      if (delta !== undefined) {
        if (lowerIsBetter) {
          // Cost metrics: increases are worse, decreases are better.
          deltaClass = delta > 0 ? "text-danger" : delta < 0 ? "text-success" : "text-muted";
        } else {
          deltaClass = deltaColor(delta);
        }
      }
      rows.push({
        id,
        label,
        before: fmt(beforeVal),
        after: fmt(afterVal),
        ...(delta !== undefined ? { delta: deltaFmt(delta), deltaClass } : {}),
      });
    };
    push("avgScore", zh.campaignReportMetricAvgScore, before.avgScore, after.avgScore, fmtScore);
    push(
      "passRate",
      zh.campaignReportMetricPassRate,
      before.passRate,
      after.passRate,
      (v) => (v === undefined ? "—" : `${Math.round(v * 100)}%`),
      (v) => `${v >= 0 ? "+" : ""}${Math.round(v * 100)}%`,
    );
    push("avgLatencyMs", zh.campaignReportMetricAvgLatency, before.avgLatencyMs, after.avgLatencyMs, fmtMs, fmtMs, true);
    push(
      "avgToolCalls",
      zh.campaignReportMetricAvgToolCalls,
      before.avgToolCalls,
      after.avgToolCalls,
      fmtToolCalls,
      fmtDelta,
      true,
    );
    push(
      "avgTokens",
      zh.campaignReportMetricAvgTokens,
      before.avgTokens,
      after.avgTokens,
      fmtTokens,
      (v) => `${v >= 0 ? "+" : ""}${fmtTokens(v)}`,
      true,
    );
  }
  return (
    <Card data-testid="report-post-check" className="gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportPostCheckTitle}</h2>
          <p className="mt-1 text-[11px] text-muted">{zh.campaignReportPostCheckHint}</p>
        </div>
        {promoted && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="cycle-post-check"
            isDisabled={busy || disabled || !report.cycle.suiteId}
            onPress={onPostCheck}
          >
            {busy ? <RefreshCw size={13} className="animate-spin" /> : null}
            {busy ? zh.campaignReportPostCheckRunning : zh.campaignReportPostCheckButton}
          </Button>
        )}
      </div>
      {!promoted ? (
        <div className="text-[11px] text-muted" data-testid="report-post-check-hint">
          {zh.campaignReportPostCheckNeedPromote}
        </div>
      ) : !run ? (
        <div className="text-[11px] text-muted">{zh.campaignReportPostCheckHint}</div>
      ) : (
        <>
          <div className="break-all font-mono text-[10px] text-muted">
            {`${zh.campaignReportPostCheckRunPrefix}：${run.id} · ${new Date(run.startedAt).toLocaleString()}`}
          </div>
          {!comparable && (
            <div className="text-[11px] text-warning-soft-foreground" data-testid="report-post-check-incomparable">
              {zh.campaignReportPostCheckIncomparable}
            </div>
          )}
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full min-w-[420px] border-collapse text-left text-[11px]" data-testid="report-post-check-table">
              <thead className="bg-surface-secondary text-muted">
                <tr>
                  <th className="px-2.5 py-2 font-medium">{zh.campaignReportPostCheckMetric}</th>
                  <th className="px-2.5 py-2 font-medium">{zh.campaignReportPostCheckBefore}</th>
                  <th className="px-2.5 py-2 font-medium">{zh.campaignReportPostCheckAfter}</th>
                  <th className="px-2.5 py-2 font-medium">{zh.campaignReportPostCheckDelta}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} className="border-t border-border">
                    <td className="px-2.5 py-1.5 text-muted">{row.label}</td>
                    <td className="px-2.5 py-1.5 font-mono">{row.before}</td>
                    <td className="px-2.5 py-1.5 font-mono">{row.after}</td>
                    <td className={`px-2.5 py-1.5 font-mono ${row.deltaClass ?? ""}`}>{row.delta ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <VersionHistoryPanel scenarioId={report.cycle.scenarioId} compact />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export function CycleTimeline({ report }: { report: EvalCycleReport }) {
  const [newestFirst, setNewestFirst] = useState(true);
  const events: EvalCycleEvent[] = newestFirst ? [...report.timeline].reverse() : report.timeline;
  return (
    <Card data-testid="report-timeline" className="gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportTimelineTitle}</h2>
        <button
          type="button"
          data-testid="timeline-order-toggle"
          onClick={() => setNewestFirst((v) => !v)}
          className="rounded-full border border-border px-2.5 py-0.5 text-[11px] text-muted transition hover:bg-surface-secondary"
        >
          {newestFirst ? zh.campaignReportTimelineNewest : zh.campaignReportTimelineOldest}
        </button>
      </div>
      {events.length === 0 ? (
        <div className="text-[11px] text-muted">{zh.campaignReportTimelineEmpty}</div>
      ) : (
        <ol className="flex flex-col gap-0">
          {events.map((event, index) => (
            <li key={event.id} data-testid="report-timeline-event" className="relative flex gap-2.5 pb-2.5">
              <div className="flex flex-col items-center">
                <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                {index < events.length - 1 && <span className="mt-1 w-px flex-1 bg-border" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted">
                  <span className="font-mono">{new Date(event.ts).toLocaleString()}</span>
                  <Chip color="default" variant="soft" size="sm">{actorLabel(event.actor)}</Chip>
                  <span className="font-mono">{event.kind}</span>
                </div>
                <div className="mt-0.5 break-words text-[11px] text-foreground">{event.message}</div>
                {event.ref && (
                  <div className="mt-0.5 break-all font-mono text-[10px] text-muted">
                    {`${event.ref.type} · ${event.ref.id}`}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Selected candidate detail (for approval stage)
// ---------------------------------------------------------------------------

type DiffLine = { kind: "same" | "add" | "del"; text: string };

/** Line-based LCS diff (unified-style +/-/space lines) between active content and candidate content. */
function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  const n = a.length;
  const m = b.length;
  if (n * m > 1_500_000) {
    return [
      ...a.map((text) => ({ kind: "del" as const, text })),
      ...b.map((text) => ({ kind: "add" as const, text })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "del", text: a[i]! });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j]! });
      j += 1;
    }
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! });
  while (j < m) out.push({ kind: "add", text: b[j++]! });
  return out;
}

const MAX_DIFF_LINES = 400;

/** Shared candidate content body: content, mechanical checks, gate reasons, per-task scores and LCS diff. */
export function CandidateDetailBody({ candidate }: { candidate: EvalReportCandidate }) {
  const diffLines =
    candidate.activeContent !== undefined && candidate.activeContent !== null
      ? lineDiff(candidate.activeContent, candidate.content)
      : null;
  return (
    <>
      {candidate.rationale && <div className="text-[11px] text-muted">{candidate.rationale}</div>}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted">{zh.campaignReportCandidateContent}</div>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-surface-secondary p-2.5 font-mono text-[11px] text-foreground">
            {candidate.content}
          </pre>
        </div>
        <div className="flex flex-col gap-2">
          <MechanicalChecks checks={candidate.mechanicalChecks} />
          <div>
            <div className="mb-1 text-[11px] font-medium text-muted">{zh.campaignReportGateReasons}</div>
            {candidate.gateReasons && candidate.gateReasons.length > 0 ? (
              <ul className="flex list-disc flex-col gap-0.5 pl-4 text-[11px] text-danger">
                {candidate.gateReasons.map((reason, index) => (
                  <li key={index}>{reason}</li>
                ))}
              </ul>
            ) : (
              <div className="text-[11px] text-muted">{zh.campaignReportNoGateReasons}</div>
            )}
          </div>
          {candidate.perTask && Object.keys(candidate.perTask).length > 0 && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted">{zh.campaignReportPerTaskTitle}</div>
              <div className="flex flex-wrap gap-1">
                {Object.entries(candidate.perTask).map(([taskId, score]) => (
                  <span key={taskId} className="rounded-full border border-border px-2 py-0.5 font-mono text-[10px]">
                    {`${taskId}: ${fmtScore(score)}`}
                  </span>
                ))}
              </div>
            </div>
          )}
          {candidate.error && <div className="break-words text-[11px] text-danger">{candidate.error}</div>}
        </div>
      </div>
      {candidate.activeContent === null && (
        <div data-testid="candidate-detail-diff-empty" className="text-[11px] text-muted">
          {zh.campaignReportDiffNoActive}
        </div>
      )}
      {diffLines && (
        <div data-testid="candidate-detail-diff">
          <div className="mb-1 text-[11px] font-medium text-muted">{zh.campaignReportDiffTitle}</div>
          {diffLines.every((line) => line.kind === "same") ? (
            <div className="text-[11px] text-muted">{zh.campaignReportDiffUnchanged}</div>
          ) : (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-surface-secondary p-2.5 font-mono text-[11px]">
              {diffLines.slice(0, MAX_DIFF_LINES).map((line, index) => (
                <span
                  key={index}
                  data-diff={line.kind}
                  className={`block ${
                    line.kind === "add"
                      ? "text-success"
                      : line.kind === "del"
                        ? "text-danger"
                        : "text-muted"
                  }`}
                >
                  {`${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "} ${line.text}`}
                </span>
              ))}
              {diffLines.length > MAX_DIFF_LINES && (
                <span className="block text-muted">{`… ${diffLines.length - MAX_DIFF_LINES} ${zh.campaignReportDiffMoreLines}`}</span>
              )}
            </pre>
          )}
        </div>
      )}
    </>
  );
}

export function CandidateDetailPanel({
  report,
  selectedKey,
  onSelect,
}: {
  report: EvalCycleReport;
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  const candidate =
    report.candidates.find((c) => c.key === selectedKey) ??
    report.candidates.find((c) => c.key === report.recommendation.candidateKey) ??
    report.candidates[0];
  return (
    <Card data-testid="report-candidate-detail" className="gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{zh.campaignReportCandidateDetailTitle}</h2>
        {report.candidates.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {report.candidates.map((c) => (
              <button
                key={c.key}
                type="button"
                data-testid={`candidate-detail-tab-${c.label}`}
                onClick={() => onSelect(c.key)}
                className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                  candidate?.key === c.key
                    ? "border-accent bg-accent-soft text-accent-soft-foreground"
                    : "border-border text-muted hover:bg-surface-secondary"
                }`}
              >
                {`${c.label} · ${candidateStatusLabel(c.status)}`}
              </button>
            ))}
          </div>
        )}
      </div>
      {!candidate ? (
        <div className="text-[11px] text-muted">{zh.campaignReportCandidateDetailEmpty}</div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip color="accent" variant="soft" size="sm">{candidate.label}</Chip>
            <span className="text-xs font-semibold text-foreground">{candidate.name || targetLabel(candidate)}</span>
            <Chip color="default" variant="soft" size="sm">{targetLabel(candidate)}</Chip>
            <Chip color={candidateStatusColor(candidate.status)} variant="soft" size="sm">
              {candidateStatusLabel(candidate.status)}
            </Chip>
            <span className="font-mono text-[11px] text-muted">
              {`${zh.campaignReportEditableScore} ${fmtScore(candidate.editableScore)}`}
            </span>
          </div>
          <CandidateDetailBody candidate={candidate} />
        </>
      )}
    </Card>
  );
}
