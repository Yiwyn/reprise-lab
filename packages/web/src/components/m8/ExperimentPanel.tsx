import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Input } from "@heroui/react";
import type { EnvironmentClass, ExperimentKind, ExperimentView, StartExperimentInput } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { CheckboxField, SelectField } from "../ui";
import { Field, M8ErrorAlert, StatusChip, useStableRequestId } from "./M8Ui";
import { PairResultCard } from "./PairResultCard";
import {
  describeError,
  experimentIsActive,
  experimentStatusLabel,
  newRequestId,
} from "./helpers";

const DEFAULT_DATASET_ID = "exp_incident_attribution_v1";

function storageKey(experienceId: string): string {
  return `reprise-lab.m8.experiment.${experienceId}`;
}

function readStored(experienceId: string): { experimentId: string; versionId: string } | null {
  try {
    const raw = sessionStorage.getItem(storageKey(experienceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { experimentId?: unknown; versionId?: unknown };
    if (typeof parsed.experimentId === "string" && typeof parsed.versionId === "string") {
      return { experimentId: parsed.experimentId, versionId: parsed.versionId };
    }
  } catch {
    // storage unavailable or corrupt — ignore
  }
  return null;
}

function writeStored(experienceId: string, experimentId: string, versionId: string): void {
  try {
    sessionStorage.setItem(storageKey(experienceId), JSON.stringify({ experimentId, versionId }));
  } catch {
    // ignore
  }
}

function clearStored(experienceId: string): void {
  try {
    sessionStorage.removeItem(storageKey(experienceId));
  } catch {
    // ignore
  }
}

export function ExperimentPanel({
  experienceId,
  versionId,
  digest,
  allowed,
  blockedReason,
  onDetailRefresh,
}: {
  experienceId: string;
  versionId: string;
  digest: string;
  allowed: boolean;
  blockedReason: string | null;
  onDetailRefresh: () => Promise<void> | void;
}) {
  const [kind, setKind] = useState<ExperimentKind>("method_gain");
  const [datasetId, setDatasetId] = useState(DEFAULT_DATASET_ID);
  const [maxTokens, setMaxTokens] = useState("20000");
  const [maxPairs, setMaxPairs] = useState("8");
  const [repetitions, setRepetitions] = useState("1");
  const [environmentClass, setEnvironmentClass] = useState<"" | EnvironmentClass>("");
  const [reviewerRef, setReviewerRef] = useState("");
  const [confirmFreeze, setConfirmFreeze] = useState(false);
  const [experiment, setExperiment] = useState<ExperimentView | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [pollError, setPollError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const requestId = useStableRequestId(`exp-start-${experienceId}`);
  const timerRef = useRef<number | null>(null);
  const tokenRef = useRef(0);
  const mountedRef = useRef(true);
  const refreshRef = useRef(onDetailRefresh);
  refreshRef.current = onDetailRefresh;

  const stopPolling = useCallback(() => {
    tokenRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startPolling = useCallback(
    (experimentId: string) => {
      stopPolling();
      const token = tokenRef.current;
      let delay = 1000;
      const tick = async () => {
        try {
          const view = await api.getExperiment(experimentId);
          if (!mountedRef.current || tokenRef.current !== token) return;
          setExperiment(view);
          setPollError(null);
          if (experimentIsActive(view.status)) {
            delay = Math.min(Math.round(delay * 1.5), 8000);
            timerRef.current = window.setTimeout(() => void tick(), delay);
          } else {
            timerRef.current = null;
            clearStored(experienceId);
            await refreshRef.current();
          }
        } catch (err) {
          if (!mountedRef.current || tokenRef.current !== token) return;
          setPollError(err);
          timerRef.current = null;
        }
      };
      timerRef.current = window.setTimeout(() => void tick(), delay);
    },
    [experienceId, stopPolling],
  );

  // Resume polling a previously started experiment after refresh — GET only, never POST again.
  useEffect(() => {
    mountedRef.current = true;
    const stored = readStored(experienceId);
    if (stored && stored.versionId === versionId) {
      void (async () => {
        try {
          const view = await api.getExperiment(stored.experimentId);
          if (!mountedRef.current) return;
          if (experimentIsActive(view.status)) {
            setExperiment(view);
            startPolling(view.experimentId);
          } else {
            clearStored(experienceId);
          }
        } catch {
          clearStored(experienceId);
        }
      })();
    }
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [experienceId, versionId, startPolling, stopPolling]);

  const start = async () => {
    if (starting) return;
    setClientError(null);
    setError(null);
    if (!allowed) return;
    if (!datasetId.trim()) {
      setClientError(zh.m8ExpDatasetRequired);
      return;
    }
    const tokens = Number(maxTokens);
    const pairs = Number(maxPairs);
    const reps = Number(repetitions);
    if (!Number.isInteger(tokens) || tokens < 0 || !Number.isInteger(pairs) || pairs < 1 || !Number.isInteger(reps) || reps < 1 || reps > 10) {
      setClientError(zh.m8ExpBudgetError);
      return;
    }
    if (!confirmFreeze) {
      setClientError(zh.m8ExpFormHint);
      return;
    }
    const input: StartExperimentInput = {
      requestId: requestId.take(),
      versionId,
      digest,
      kind,
      datasetId: datasetId.trim(),
      budget: { maxTokens: tokens, maxPairs: pairs },
      repetitions: reps,
      ...(environmentClass ? { environmentClass } : {}),
      ...(reviewerRef.trim() ? { reviewerRef: reviewerRef.trim() } : {}),
    };
    setStarting(true);
    try {
      const view = await api.startExperiment(experienceId, input);
      requestId.reset();
      setExperiment(view);
      setPollError(null);
      writeStored(experienceId, view.experimentId, versionId);
      if (experimentIsActive(view.status)) startPolling(view.experimentId);
      else await refreshRef.current();
    } catch (err) {
      const status = (err as { status?: number } | null)?.status ?? 0;
      if (status >= 400 && status < 500) requestId.reset();
      setError(err);
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    if (!experiment || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      const view = await api.cancelExperiment(experiment.experimentId, {
        requestId: newRequestId("exp-cancel"),
        ...(cancelReason.trim() ? { reason: cancelReason.trim() } : {}),
      });
      setExperiment(view);
      stopPolling();
      if (!experimentIsActive(view.status)) clearStored(experienceId);
      await refreshRef.current();
    } catch (err) {
      setError(err);
    } finally {
      setCancelling(false);
    }
  };

  const resumePolling = () => {
    if (!experiment) return;
    setPollError(null);
    startPolling(experiment.experimentId);
  };

  const pollErrorText = pollError !== null ? describeError(pollError).headline ?? null : null;

  return (
    <div data-testid="experience-experiment-panel" className="flex flex-col gap-3 rounded-xl border border-separator bg-surface-secondary/40 p-3">
      <div>
        <h4 className="text-xs font-semibold text-foreground">{zh.m8ExpFormTitle}</h4>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8ExpFormHint}</p>
        <p className="mt-1 font-mono text-[10px] text-muted">{`${versionId} · ${digest.slice(0, 12)}…`}</p>
      </div>
      {!allowed && blockedReason && (
        <div data-testid="experience-experiment-blocked" className="text-[11px] text-warning-soft-foreground">
          {zh.m8ExpActionBlocked.replace("{reason}", blockedReason)}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={zh.m8ExpKindLabel}>
          <SelectField
            testId="experience-experiment-kind"
            ariaLabel={zh.m8ExpKindLabel}
            value={kind}
            onChange={(value) => setKind(value as ExperimentKind)}
            options={[
              { value: "method_gain", label: zh.m8ExpKindMethodGain },
              { value: "end_to_end", label: zh.m8ExpKindEndToEnd },
            ]}
          />
        </Field>
        <Field label={zh.m8ExpDatasetLabel} htmlFor="experience-experiment-dataset">
          <Input
            id="experience-experiment-dataset"
            data-testid="experience-experiment-dataset"
            fullWidth
            variant="secondary"
            value={datasetId}
            onChange={(e) => setDatasetId(e.target.value)}
          />
        </Field>
        <Field label={zh.m8ExpBudgetTokens} htmlFor="experience-experiment-tokens">
          <Input
            id="experience-experiment-tokens"
            data-testid="experience-experiment-tokens"
            fullWidth
            variant="secondary"
            type="number"
            value={maxTokens}
            onChange={(e) => setMaxTokens(e.target.value)}
          />
        </Field>
        <Field label={zh.m8ExpBudgetPairs} htmlFor="experience-experiment-pairs">
          <Input
            id="experience-experiment-pairs"
            data-testid="experience-experiment-pairs"
            fullWidth
            variant="secondary"
            type="number"
            value={maxPairs}
            onChange={(e) => setMaxPairs(e.target.value)}
          />
        </Field>
        <Field label={zh.m8ExpRepetitions} htmlFor="experience-experiment-repetitions">
          <Input
            id="experience-experiment-repetitions"
            data-testid="experience-experiment-repetitions"
            fullWidth
            variant="secondary"
            type="number"
            value={repetitions}
            onChange={(e) => setRepetitions(e.target.value)}
          />
        </Field>
        <Field label={zh.m8ExpEnvLabel} hint={zh.m8ExpEnvHint}>
          <SelectField
            testId="experience-experiment-env"
            ariaLabel={zh.m8ExpEnvLabel}
            value={environmentClass}
            onChange={(value) => setEnvironmentClass(value as "" | EnvironmentClass)}
            options={[
              { value: "", label: zh.m8ExpEnvDefault },
              { value: "authorized", label: zh.m8ExpEnvAuthorized },
              { value: "synthetic", label: zh.m8ExpEnvSynthetic },
            ]}
          />
        </Field>
        <Field label={zh.m8ExpReviewerRef} htmlFor="experience-experiment-reviewer">
          <Input
            id="experience-experiment-reviewer"
            data-testid="experience-experiment-reviewer"
            fullWidth
            variant="secondary"
            value={reviewerRef}
            maxLength={120}
            onChange={(e) => setReviewerRef(e.target.value)}
          />
        </Field>
      </div>
      <CheckboxField isSelected={confirmFreeze} onChange={setConfirmFreeze} testId="experience-experiment-confirm">
        <span className="text-xs text-foreground">{zh.m8ExpFormHint}</span>
      </CheckboxField>
      {clientError && (
        <div data-testid="experience-experiment-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      {error !== null && <M8ErrorAlert err={error} testId="experience-experiment-error" />}
      <div>
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="experience-experiment-start"
          isDisabled={starting || !allowed}
          onPress={() => void start()}
        >
          {starting ? zh.m8ExpStarting : zh.m8ExpStart}
        </Button>
      </div>

      {!experiment && <div className="text-xs text-muted">{zh.m8ExpNoRun}</div>}
      {experiment && (
        <div data-testid="experience-experiment-status" className="flex flex-col gap-2 rounded-lg border border-separator bg-surface p-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusChip
              testId="experience-experiment-status-chip"
              label={`${zh.m8ExpRunStatus}：${experimentStatusLabel(experiment.status)}`}
              tone={
                experiment.status === "completed"
                  ? "success"
                  : experiment.status === "failed" || experiment.status === "cancelled"
                    ? "danger"
                    : experiment.status === "stale"
                      ? "warning"
                      : "accent"
              }
            />
            <span data-testid="experience-experiment-progress" className="text-[11px] text-muted">
              {zh.m8ExpProgress.replace("{completed}", String(experiment.completedPairs)).replace("{planned}", String(experiment.plannedPairs))}
            </span>
            {experiment.unknownSpend && (
              <StatusChip testId="experience-experiment-unknown-spend" label={zh.m8ExpStatusUnknown} tone="warning" />
            )}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted">
            <span className="font-mono">{`${zh.m8ExpExperimentId} ${experiment.experimentId}`}</span>
            <span className="font-mono">{`${zh.m8ExpJobId} ${experiment.jobId}`}</span>
          </div>
          {experiment.unknownSpend && (
            <div data-testid="experience-experiment-unknown-spend-note" className="text-[11px] text-warning-soft-foreground">
              {zh.m8ExpUnknownSpend}
            </div>
          )}
          {Object.keys(experiment.invalidReasons).length > 0 && (
            <div className="text-[11px] text-muted">
              <span className="font-medium">{zh.m8ExpInvalidReasons}：</span>
              {Object.entries(experiment.invalidReasons)
                .map(([code, count]) => `${code} ×${count}`)
                .join("、")}
            </div>
          )}
          {experiment.error && (
            <div className="text-[11px] text-danger" data-testid="experience-experiment-view-error">
              {`${zh.m8ExpError}：${experiment.error}`}
            </div>
          )}
          {experiment.cancelled && <StatusChip label={zh.m8ExpRunStatusCancelled} tone="danger" />}
          {pollError !== null && (
            <div className="flex flex-col gap-1.5">
              <div className="text-[11px] text-warning-soft-foreground" role="alert">
                {zh.m8ExpPollError.replace("{message}", pollErrorText ?? "")}
              </div>
              <div>
                <Button type="button" size="sm" variant="ghost" data-testid="experience-experiment-resume-poll" onPress={resumePolling}>
                  {zh.m8ExpResumePolling}
                </Button>
              </div>
            </div>
          )}
          {experimentIsActive(experiment.status) && (
            <div className="flex flex-wrap items-end gap-2">
              <Field label={zh.m8ExpCancelReasonLabel} htmlFor="experience-experiment-cancel-reason" className="min-w-48 flex-1">
                <Input
                  id="experience-experiment-cancel-reason"
                  data-testid="experience-experiment-cancel-reason"
                  fullWidth
                  variant="secondary"
                  value={cancelReason}
                  maxLength={300}
                  onChange={(e) => setCancelReason(e.target.value)}
                />
              </Field>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="experience-experiment-cancel"
                isDisabled={cancelling}
                onPress={() => void cancel()}
              >
                {cancelling ? zh.m8ExpCancelling : zh.m8ExpCancel}
              </Button>
            </div>
          )}
          {experiment.receipt && (
            <div data-testid="experience-experiment-receipt">
              <PairResultCard receipt={experiment.receipt} testId="experience-experiment-receipt-card" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
