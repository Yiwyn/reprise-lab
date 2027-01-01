import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Card, Chip } from "@heroui/react";
import type {
  AutomationMode,
  AutomationState,
  EvalAutomationAttemptSummary,
  EvalAutomationBudgetView,
  EvalAutomationControlResult,
  EvalCycle,
  EvalCycleAutomationView,
  EvalMcpReplayMode,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { AlertBox, SelectField } from "./ui";
import { automationStepLabel } from "../evals/nextAction";
import { evalJobProgressSummary, jobProgressPercent } from "../evals/jobs";
import { zh } from "../i18n/zh";

type ChipColor = "accent" | "default" | "danger" | "success" | "warning";
type PanelAction = "start" | "pause" | "resume" | "cancel" | "takeover";

export interface EvalAutomationPanelProps {
  cycleId: string;
  cycle: EvalCycle | null;
  readOnly: boolean;
  onChanged?: () => void;
  onViewChange?: (view: EvalCycleAutomationView | null) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function newRequestId(action: string): string {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `ui-${action}-${random}`.slice(0, 120);
}

function stateLabel(state: AutomationState | null): string {
  switch (state) {
    case "queued":
      return zh.automationStatusQueued;
    case "running":
      return zh.automationStatusRunning;
    case "paused":
      return zh.automationStatusPaused;
    case "stopping":
      return zh.automationStatusStopping;
    case "stopped":
      return zh.automationStatusStopped;
    case "cancelled":
      return zh.automationStatusCancelled;
    case "awaiting_approval":
      return zh.automationStatusAwaitingApproval;
    case "failed":
      return zh.automationStatusFailed;
    default:
      return zh.automationStatusIdle;
  }
}

function stateColor(state: AutomationState | null): ChipColor {
  if (state === "awaiting_approval" || state === "stopped") return "success";
  if (state === "failed") return "danger";
  if (state === "paused" || state === "stopping") return "warning";
  if (state === "running" || state === "queued") return "accent";
  return "default";
}

function usageLine(budget: EvalAutomationAttemptSummary["budget"], usage: EvalAutomationAttemptSummary["usage"]): string {
  const tokens = usage.tokens === null ? "未知" : String(usage.tokens);
  return [
    `${zh.automationBudgetTokens} ${tokens}/${budget.maxTokens}`,
    `${zh.automationBudgetRequests} ${usage.modelRequests}/${budget.maxModelRequests}`,
    `${zh.automationBudgetSuiteRuns} ${usage.suiteRuns}/${budget.maxSuiteRuns}`,
    `${zh.automationBudgetQuickRuns} ${usage.quickRuns}/${budget.maxQuickRuns}`,
    `${zh.automationBudgetReflections} ${usage.reflections}/${budget.maxReflections}`,
    `${zh.automationBudgetCandidates} ${usage.candidates}/${budget.maxCandidates}`,
    `${zh.automationBudgetIsolatedTasks} ${usage.isolatedTasks ?? 0}/${budget.maxIsolatedTasks ?? 0}`,
    `${zh.automationBudgetDuration} ${usage.durationMs}/${budget.maxDurationMs}`,
  ].join(" · ");
}

function BudgetDetails({ budget }: { budget: EvalAutomationBudgetView }) {
  if (!budget.configured) {
    return <AlertBox status="warning" testId="automation-policy-missing">{zh.automationPolicyMissing}</AlertBox>;
  }
  const accounting = budget.tokenAccounting === "hard_capped" && budget.tokenHardCapGuaranteed
    ? zh.automationTokenHardCapped
    : zh.automationTokenPostMetered;
  return (
    <div data-testid="automation-budget-summary" className="flex flex-col gap-1 rounded-lg border border-border/70 bg-surface-secondary/40 p-2 text-[11px] leading-relaxed text-muted">
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <span className="font-medium text-foreground">{zh.automationBudgetTitle}</span>
        <span>{`${zh.automationBudgetActiveAttempts} ${budget.activeAttempts}/${budget.maxConcurrentAttempts ?? 0}`}</span>
        <span data-testid="automation-token-accounting">{accounting}</span>
        {budget.policyRevision !== undefined && <span>{`policy r${budget.policyRevision}`}</span>}
      </div>
      {budget.daily && (
        <div>
          {`${zh.automationBudgetDailyUsed}：Tokens ${budget.dailyUsed.tokens} / ${budget.daily.maxTokens}`}
          {budget.dailyRemaining ? ` · ${zh.automationBudgetDailyRemaining}：Tokens ${budget.dailyRemaining.tokens}` : ""}
        </div>
      )}
      {budget.perAttempt && (
        <div>
          {`${zh.automationBudgetPerAttempt}：Tokens ${budget.perAttempt.maxTokens} · ${zh.automationBudgetRequests} ${budget.perAttempt.maxModelRequests} · ${zh.automationBudgetSuiteRuns} ${budget.perAttempt.maxSuiteRuns} · ${zh.automationBudgetQuickRuns} ${budget.perAttempt.maxQuickRuns}`}
        </div>
      )}
      <div>{budget.reuseBaselinePlan ? zh.automationReusePlanYes : zh.automationReusePlanNo}</div>
      {budget.unestimable.length > 0 && (
        <div>{`${zh.automationUnestimable}：${budget.unestimable.join("；")}`}</div>
      )}
      {!budget.allowed && budget.message && (
        <div className="text-warning" data-testid="automation-budget-blocked">{budget.message}</div>
      )}
    </div>
  );
}

export function EvalAutomationPanel({ cycleId, cycle, readOnly, onChanged, onViewChange }: EvalAutomationPanelProps) {
  const [view, setView] = useState<EvalCycleAutomationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<PanelAction | null>(null);
  const [mode, setMode] = useState<AutomationMode>("assist");
  const [replayMode, setReplayMode] = useState<EvalMcpReplayMode>("recorded");
  const activeCycleRef = useRef(cycleId);
  const fetchSeqRef = useRef(0);
  const busyRef = useRef(false);
  const lastStateKeyRef = useRef<string | null>(null);
  const onChangedRef = useRef(onChanged);
  const onViewChangeRef = useRef(onViewChange);
  onChangedRef.current = onChanged;
  onViewChangeRef.current = onViewChange;

  const load = useCallback(async (silent = false) => {
    const requestCycle = cycleId;
    const seq = ++fetchSeqRef.current;
    try {
      const next = await api.getEvalCycleAutomation(requestCycle);
      if (activeCycleRef.current !== requestCycle || seq !== fetchSeqRef.current || next.cycleId !== requestCycle) return;
      setView(next);
      setLoadError(null);
      onViewChangeRef.current?.(next);
      const attempt = next.attempt;
      const key = attempt ? `${attempt.id}:${attempt.state}:${attempt.revision}:${attempt.updatedAt}` : "none";
      const previous = lastStateKeyRef.current;
      lastStateKeyRef.current = key;
      if (
        previous !== null &&
        previous !== key &&
        attempt &&
        (attempt.state === "awaiting_approval" || attempt.state === "paused" || attempt.state === "stopped" || attempt.state === "cancelled" || attempt.state === "failed")
      ) {
        onChangedRef.current?.();
      }
    } catch (err) {
      if (activeCycleRef.current !== requestCycle || seq !== fetchSeqRef.current) return;
      if (!silent) setLoadError(zh.automationLoadErrorPrefix.replace("{message}", errorMessage(err)));
    } finally {
      if (activeCycleRef.current === requestCycle && seq === fetchSeqRef.current) setLoading(false);
    }
  }, [cycleId]);

  useEffect(() => {
    activeCycleRef.current = cycleId;
    fetchSeqRef.current += 1;
    busyRef.current = false;
    lastStateKeyRef.current = null;
    setView(null);
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setBusy(null);
    setMode("assist");
    setReplayMode("recorded");
    onViewChangeRef.current?.(null);
  }, [cycleId]);

  useEffect(() => {
    void load();
  }, [load]);

  const shouldPoll = Boolean(view?.attempt && (
    view.attempt.state === "queued" ||
    view.attempt.state === "running" ||
    view.attempt.state === "stopping" ||
    view.activeJob
  ));
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => void load(true), 1500);
    return () => window.clearInterval(timer);
  }, [shouldPoll, load]);

  useEffect(() => {
    const refresh = () => void load(true);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);

  const runAction = async (action: PanelAction, call: () => Promise<EvalAutomationControlResult>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(action);
    setActionError(null);
    const requestCycle = cycleId;
    try {
      await call();
      if (activeCycleRef.current !== requestCycle) return;
      await load(true);
      onChangedRef.current?.();
    } catch (err) {
      if (activeCycleRef.current !== requestCycle) return;
      setActionError(zh.automationActionErrorPrefix.replace("{message}", errorMessage(err)));
      await load(true);
    } finally {
      if (activeCycleRef.current === requestCycle) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  };

  const start = () => {
    const current = view;
    if (!current || !cycle) return;
    const newRound = cycle.status === "promoted";
    void runAction("start", () => api.startEvalCycleAutomation(cycleId, {
      requestId: newRequestId(newRound ? "start-round" : "start"),
      expectedRevision: current.revision,
      mode,
      replayMode,
      budget: current.budget.perAttempt ?? {},
      ...(newRound ? { nextRoundAuthorized: true } : {}),
    }));
  };

  const control = (action: "pause" | "resume" | "cancel" | "takeover") => {
    const current = view;
    if (!current?.attempt) return;
    const input = { requestId: newRequestId(action), expectedRevision: current.revision };
    void runAction(action, () => {
      if (action === "pause") return api.pauseEvalCycleAutomation(cycleId, input);
      if (action === "resume") return api.resumeEvalCycleAutomation(cycleId, input);
      if (action === "cancel") return api.cancelEvalCycleAutomation(cycleId, input);
      return api.takeoverEvalCycleAutomation(cycleId, input);
    });
  };

  const attempt = view?.attempt ?? null;
  const state = view?.state ?? null;
  const busyNow = busy !== null;
  const terminal = state === "stopped" || state === "cancelled" || state === "awaiting_approval" || state === "failed";
  const canStartFresh = !readOnly && !attempt;
  const canStartNextRound = !readOnly && Boolean(attempt) && terminal && cycle?.status === "promoted" && state !== "awaiting_approval";
  const canStart = canStartFresh || canStartNextRound;
  const budgetReady = Boolean(view?.budget.configured && view.budget.allowed);
  const showSummary = Boolean(attempt);

  return (
    <Card
      data-testid="cycle-automation-panel"
      data-cycle-id={cycleId}
      data-automation-state={state ?? "none"}
      className="gap-2 border border-border bg-surface p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-xs font-semibold text-foreground">{zh.automationTitle}</div>
        <span data-testid="automation-state">
          <Chip color={stateColor(state)} variant="soft" size="sm">{stateLabel(state)}</Chip>
        </span>
        {attempt && (
          <>
            <Chip color="default" variant="soft" size="sm" className="font-mono" data-testid="automation-attempt-id">{attempt.id}</Chip>
            <span data-testid="automation-step" className="text-[11px] text-muted">
              {`${zh.automationStepLabel}：${automationStepLabel(attempt.step)}`}
            </span>
            <span data-testid="automation-revision" className="text-[11px] text-muted">
              {`${zh.automationRevisionLabel} r${attempt.revision}`}
            </span>
          </>
        )}
      </div>

      {readOnly && (
        <div data-testid="automation-readonly">
          <AlertBox status="warning">{zh.automationReadOnlyBanner}</AlertBox>
        </div>
      )}
      {loadError && (
        <div data-testid="automation-load-error">
          <AlertBox status="danger">{loadError}</AlertBox>
        </div>
      )}
      {actionError && (
        <div data-testid="automation-error">
          <AlertBox status="danger">{actionError}</AlertBox>
        </div>
      )}
      {loading && !view && (
        <div className="text-xs text-muted" data-testid="automation-loading">{zh.loading}</div>
      )}
      {!loading && !view && !loadError && (
        <div className="text-xs text-muted">{zh.automationNoAttempt}</div>
      )}

      {view && !attempt && (
        <div className="flex flex-col gap-2">
          <div className="text-xs leading-relaxed text-muted" data-testid="automation-empty-hint">{zh.automationEmptyHint}</div>
          <BudgetDetails budget={view.budget} />
          {canStartFresh && (
            <StartForm
              mode={mode}
              replayMode={replayMode}
              onModeChange={setMode}
              onReplayChange={setReplayMode}
              busy={busy}
              disabled={!budgetReady}
              onStart={start}
            />
          )}
          {!canStartFresh && readOnly && (
            <div className="text-[11px] text-muted" data-testid="automation-empty-readonly">{zh.automationNoAttempt}</div>
          )}
        </div>
      )}

      {view && attempt && showSummary && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
            <span data-testid="automation-source">
              {`${zh.automationSourceLabel}：${attempt.mode === "assist" ? zh.automationModeAssist : zh.automationModeImprove} · ${attempt.replayMode === "recorded" ? zh.automationReplayRecorded : zh.automationReplayBaselineMock} · ${view.source?.sessionTitle ? `${view.source.sessionTitle} · ` : ""}${view.source?.sessionId ?? ""}`}
            </span>
          </div>
          <div className="text-xs leading-relaxed text-foreground" data-testid="automation-next-action">
            {`${zh.automationNextStep}：${view.nextAction ?? ""}`}
          </div>
          {view.state === "stopping" && (
            <AlertBox status="warning" testId="automation-stopping-hint">{zh.automationStoppingHint}</AlertBox>
          )}
          {view.state === "paused" && (
            <AlertBox status="warning" testId="automation-paused-hint">
              {view.reasonCode === "budget_exhausted" && attempt.usage.usageUnknown
                ? zh.automationExampleUsageUnknown
                : view.reasonCode === "model_timeout"
                  ? zh.automationExampleTimeout
                  : `${attempt.nextAction ?? view.nextAction ?? zh.automationStatusPaused}${attempt.proposalId ? "" : ` ${zh.automationNoCandidateSuffix}`}`}
            </AlertBox>
          )}
          {view.state === "stopped" && view.reasonCode === "quality_failure" && (
            <AlertBox status="warning" testId="automation-stopped-hint">{zh.automationExampleQualityFailure}</AlertBox>
          )}
          {view.activeJob && (
            <div data-testid="automation-active-job" className="flex flex-col gap-1 rounded-lg border border-accent/30 bg-surface-secondary/40 p-2">
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="font-medium text-foreground">{zh.automationActiveJob}</span>
                <span data-testid="automation-active-job-summary">{evalJobProgressSummary(view.activeJob)}</span>
                {jobProgressPercent(view.activeJob) > 0 && (
                  <span className="font-mono text-muted">{`${jobProgressPercent(view.activeJob)}%`}</span>
                )}
              </div>
              {view.activeJob.progress?.message && (
                <div className="text-[11px] text-muted">{view.activeJob.progress.message}</div>
              )}
            </div>
          )}
          <div data-testid="automation-usage" className="text-[11px] leading-relaxed text-muted">
            {`${zh.automationSpent}：${usageLine(attempt.budget, attempt.usage)}${attempt.usage.usageUnknown ? "（用量未知）" : ""}`}
          </div>
          <BudgetDetails budget={view.budget} />

          <div className="flex flex-wrap items-center gap-1.5">
            {(state === "running" || state === "queued") && (
              <>
                {!readOnly && (
                  <Button type="button" size="sm" variant="outline" data-testid="automation-pause" isDisabled={busyNow} onPress={() => control("pause")}>
                    {busy === "pause" ? zh.automationPausing : zh.automationPause}
                  </Button>
                )}
                <Button type="button" size="sm" variant="danger-soft" data-testid="automation-cancel" isDisabled={busyNow} onPress={() => control("cancel")}>
                  {busy === "cancel" ? zh.automationCancelling : zh.automationCancel}
                </Button>
                <Button type="button" size="sm" variant="secondary" data-testid="automation-takeover" isDisabled={busyNow} onPress={() => control("takeover")}>
                  {busy === "takeover" ? zh.automationTakingOver : zh.automationTakeover}
                </Button>
              </>
            )}
            {state === "paused" && (
              <>
                {!readOnly && (
                  <Button type="button" size="sm" variant="primary" data-testid="automation-resume" isDisabled={busyNow} onPress={() => control("resume")}>
                    {busy === "resume" ? zh.automationResuming : zh.automationResume}
                  </Button>
                )}
                <Button type="button" size="sm" variant="danger-soft" data-testid="automation-cancel" isDisabled={busyNow} onPress={() => control("cancel")}>
                  {busy === "cancel" ? zh.automationCancelling : zh.automationCancel}
                </Button>
                <Button type="button" size="sm" variant="secondary" data-testid="automation-takeover" isDisabled={busyNow} onPress={() => control("takeover")}>
                  {busy === "takeover" ? zh.automationTakingOver : zh.automationTakeover}
                </Button>
              </>
            )}
            {state === "stopping" && (
              <span className="text-[11px] text-muted" data-testid="automation-stopping-label">{zh.automationStoppingHint}</span>
            )}
            {state === "awaiting_approval" && (
              <Link
                to={`/evals/cycles/${encodeURIComponent(cycleId)}/approve`}
                data-testid="automation-open-approval"
                className="rounded-full border border-accent/50 bg-accent/10 px-3 py-1 text-xs font-medium text-accent transition hover:bg-accent/20"
              >
                {zh.automationViewApproval}
              </Link>
            )}
          </div>

          {canStartNextRound && (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
              <div className="text-[11px] text-muted">{zh.automationStartNewRoundHint}</div>
              <StartForm
                mode={mode}
                replayMode={replayMode}
                onModeChange={setMode}
                onReplayChange={setReplayMode}
                busy={busy}
                disabled={!budgetReady}
                onStart={start}
                newRound
              />
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function StartForm({
  mode,
  replayMode,
  onModeChange,
  onReplayChange,
  busy,
  disabled,
  onStart,
  newRound = false,
}: {
  mode: AutomationMode;
  replayMode: EvalMcpReplayMode;
  onModeChange: (mode: AutomationMode) => void;
  onReplayChange: (mode: EvalMcpReplayMode) => void;
  busy: PanelAction | null;
  disabled: boolean;
  onStart: () => void;
  newRound?: boolean;
}) {
  const busyNow = busy !== null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-surface-secondary/30 p-2" data-testid="automation-start-form">
      <div className="text-[11px] leading-relaxed text-muted">
        {newRound ? zh.automationStartNewRoundHint : zh.automationStartHint}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-44 flex-col gap-1">
          <span className="text-[11px] text-muted">{zh.automationModeLabel}</span>
          <SelectField
            id="automation-mode"
            testId="automation-mode"
            ariaLabel={zh.automationModeLabel}
            value={mode}
            onChange={(value) => onModeChange(value as AutomationMode)}
            isDisabled={busyNow}
            className="w-56 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
            options={[
              { value: "assist", label: zh.automationModeAssist },
              { value: "improve", label: zh.automationModeImprove },
            ]}
          />
        </div>
        <div className="flex min-w-44 flex-col gap-1">
          <span className="text-[11px] text-muted">{zh.automationReplayLabel}</span>
          <SelectField
            id="automation-replay-mode"
            testId="automation-replay-mode"
            ariaLabel={zh.automationReplayLabel}
            value={replayMode}
            onChange={(value) => onReplayChange(value as EvalMcpReplayMode)}
            isDisabled={busyNow}
            className="w-56 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
            options={[
              { value: "recorded", label: zh.automationReplayRecorded },
              { value: "baseline_mock", label: zh.automationReplayBaselineMock },
            ]}
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="automation-start"
          isDisabled={busyNow || disabled}
          onPress={onStart}
        >
          {busy === "start" ? zh.automationStarting : newRound ? zh.automationStartNewRound : zh.automationStart}
        </Button>
      </div>
    </div>
  );
}
