import { useEffect, useState } from "react";
import type { EvalFeedbackReasonCode, EvalFeedbackView } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";

const REASONS: Array<{ code: EvalFeedbackReasonCode; label: string; testId: string }> = [
  { code: "fact_wrong", label: zh.feedbackReasonFactWrong, testId: "feedback-reason-fact_wrong" },
  { code: "missing_evidence", label: zh.feedbackReasonMissingEvidence, testId: "feedback-reason-missing_evidence" },
  { code: "missed_requirement", label: zh.feedbackReasonMissedRequirement, testId: "feedback-reason-missed_requirement" },
  { code: "tool_failure", label: zh.feedbackReasonToolFailure, testId: "feedback-reason-tool_failure" },
  { code: "other", label: zh.feedbackReasonOther, testId: "feedback-reason-other" },
];

export interface FeedbackSubmitPayload {
  rating: "useful" | "unsolved";
  reasonCode?: EvalFeedbackReasonCode;
  note?: string;
}

export interface FeedbackControlsProps {
  entryId: string;
  view?: EvalFeedbackView;
  busy?: boolean;
  error?: string | null;
  onSubmit: (payload: FeedbackSubmitPayload) => Promise<boolean>;
  onClear: () => Promise<boolean>;
  onRetry: () => void;
}

export function FeedbackControls({
  entryId,
  view,
  busy = false,
  error,
  onSubmit,
  onClear,
  onRetry,
}: FeedbackControlsProps) {
  const [negativeOpen, setNegativeOpen] = useState(false);
  const [reasonCode, setReasonCode] = useState<EvalFeedbackReasonCode | "">(view?.reasonCode ?? "");
  const [note, setNote] = useState(view?.note ?? "");
  const unavailable = view?.sourceStatus === "unavailable";
  const disabled = busy || unavailable;

  useEffect(() => {
    setReasonCode(view?.reasonCode ?? "");
    setNote(view?.note ?? "");
  }, [view?.revision, view?.reasonCode, view?.note]);

  useEffect(() => {
    if (view?.rating !== "unsolved") setNegativeOpen(false);
  }, [view?.rating]);

  const submitUseful = async () => {
    if (disabled) return;
    await onSubmit({ rating: "useful" });
  };

  const submitUnsolved = async () => {
    if (disabled || !reasonCode) return;
    const trimmed = note.trim();
    const ok = await onSubmit({
      rating: "unsolved",
      reasonCode,
      ...(trimmed ? { note: trimmed } : {}),
    });
    if (ok) setNegativeOpen(false);
  };

  const clear = async () => {
    if (disabled) return;
    const ok = await onClear();
    if (ok) {
      setNegativeOpen(false);
      setReasonCode("");
      setNote("");
    }
  };

  return (
    <div data-testid={`feedback-controls-${entryId}`} className="mt-2 flex flex-col gap-1.5 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-1.5" data-testid="feedback-controls">
        <span>{zh.feedbackPrompt}</span>
        <button
          type="button"
          data-testid="feedback-useful"
          aria-pressed={view?.rating === "useful"}
          disabled={disabled}
          onClick={() => void submitUseful()}
          className={`rounded-full border px-2 py-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            view?.rating === "useful" ? "border-accent bg-accent/10 text-foreground" : "border-separator hover:text-foreground"
          }`}
        >
          {zh.feedbackUseful}
        </button>
        <button
          type="button"
          data-testid="feedback-unsolved"
          aria-pressed={view?.rating === "unsolved"}
          disabled={disabled}
          onClick={() => setNegativeOpen((open) => !open)}
          className={`rounded-full border px-2 py-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            view?.rating === "unsolved" ? "border-accent bg-accent/10 text-foreground" : "border-separator hover:text-foreground"
          }`}
        >
          {zh.feedbackUnsolved}
        </button>
        {view?.rating ? (
          <button
            type="button"
            data-testid="feedback-clear"
            disabled={disabled}
            onClick={() => void clear()}
            className="rounded-full border border-separator px-2 py-0.5 transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {zh.feedbackClear}
          </button>
        ) : null}
        {busy ? <span data-testid="feedback-saving">{zh.feedbackSaving}</span> : null}
        {unavailable ? (
          <span data-testid="feedback-unavailable" className="text-warning">
            {zh.feedbackEvidenceUnavailable}
          </span>
        ) : null}
      </div>
      {unavailable ? <div className="text-warning">{zh.feedbackUnavailableHint}</div> : null}
      {negativeOpen && !unavailable ? (
        <div
          data-testid="feedback-negative-panel"
          className="flex max-w-xl flex-col gap-2 rounded-xl border border-separator bg-surface-secondary/40 p-2.5"
        >
          <div className="font-medium text-foreground">{zh.feedbackReasonLabel}</div>
          <div role="radiogroup" aria-label={zh.feedbackReasonLabel} className="flex flex-wrap gap-1.5">
            {REASONS.map((reason) => (
              <button
                key={reason.code}
                type="button"
                role="radio"
                aria-checked={reasonCode === reason.code}
                data-testid={reason.testId}
                disabled={disabled}
                onClick={() => setReasonCode(reason.code)}
                className={`rounded-full border px-2 py-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  reasonCode === reason.code
                    ? "border-accent bg-accent/10 text-foreground"
                    : "border-separator hover:text-foreground"
                }`}
              >
                {reason.label}
              </button>
            ))}
          </div>
          <label className="flex flex-col gap-1">
            <span>{zh.feedbackNoteLabel}</span>
            <textarea
              data-testid="feedback-note"
              value={note}
              maxLength={500}
              rows={2}
              disabled={disabled}
              placeholder={zh.feedbackNotePlaceholder}
              onChange={(event) => setNote(event.target.value.slice(0, 500))}
              className="resize-none rounded-lg border border-separator bg-surface px-2 py-1.5 text-xs text-foreground outline-none focus-visible:border-accent"
            />
          </label>
          <div className="flex items-center justify-between gap-2">
            <span data-testid="feedback-note-count" className="tabular-nums text-muted/70">
              {zh.feedbackNoteCount.replace("{count}", String(note.length))}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="feedback-cancel"
                disabled={busy}
                onClick={() => setNegativeOpen(false)}
                className="rounded-full border border-separator px-2.5 py-0.5 transition-colors hover:text-foreground disabled:opacity-50"
              >
                {zh.feedbackCancel}
              </button>
              <button
                type="button"
                data-testid="feedback-submit"
                disabled={disabled || !reasonCode}
                onClick={() => void submitUnsolved()}
                className="rounded-full bg-accent px-2.5 py-0.5 text-accent-foreground transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy ? zh.feedbackSaving : zh.feedbackSubmit}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {error ? (
        <div data-testid="feedback-error" role="alert" className="flex flex-wrap items-center gap-2 text-danger">
          <span>{zh.feedbackSaveErrorPrefix.replace("{message}", error)}</span>
          <button
            type="button"
            data-testid="feedback-retry"
            disabled={busy}
            onClick={onRetry}
            className="rounded-full border border-danger/50 px-2 py-0.5 transition-colors hover:text-foreground disabled:opacity-50"
          >
            {zh.feedbackRetry}
          </button>
          <span className="text-muted">{zh.feedbackUnsavedHint}</span>
        </div>
      ) : null}
    </div>
  );
}
