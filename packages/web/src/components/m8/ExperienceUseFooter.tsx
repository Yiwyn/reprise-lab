import { useState } from "react";
import type { ExperienceUseView, ExperienceVote } from "@reprise-lab/protocol";
import { zh } from "../../i18n/zh";
import {
  experienceUseDisplay,
  experienceVoteLabel,
  shouldShowExperienceUseAux,
} from "./helpers";

export type ExperienceUseEntry = ExperienceUseView | "loading" | "error";

export interface ExperienceUseBinding {
  views: Record<string, ExperienceUseEntry>;
  busyUseRef: string | null;
  errors: Record<string, string>;
  onVote: (runId: string, useRef: string, vote: ExperienceVote) => Promise<boolean> | void;
}

const VOTE_ORDER: Array<{ vote: ExperienceVote; label: string; testId: string }> = [
  { vote: "useful", label: zh.m8UseFeedbackUseful, testId: "experience-feedback-useful" },
  { vote: "irrelevant", label: zh.m8UseFeedbackIrrelevant, testId: "experience-feedback-irrelevant" },
  { vote: "outdated", label: zh.m8UseFeedbackOutdated, testId: "experience-feedback-outdated" },
  { vote: "contradiction", label: zh.m8UseFeedbackContradiction, testId: "experience-feedback-contradiction" },
];

/**
 * Auxiliary area under an assistant reply: "本轮参考了：<title>" (collapsible) and
 * per-use feedback actions. Only claims usage when the server recorded an actual send
 * (`used === true && status === "sent"`). Feedback is separate from answer-level feedback.
 */
export function ExperienceUseFooter({ runId, binding }: { runId: string; binding: ExperienceUseBinding }) {
  const [open, setOpen] = useState(false);
  const entry = binding.views[runId];
  if (!entry || entry === "loading" || entry === "error") return null;
  const display = experienceUseDisplay(entry);
  if (!shouldShowExperienceUseAux(display)) return null;
  if (display.unknown) {
    return (
      <div
        data-testid="experience-use-unknown"
        className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted"
      >
        <span className="rounded-full border border-separator px-2 py-0.5">{zh.m8UseStatusUnknown}</span>
        <span>{zh.m8UseUnknownNotice}</span>
      </div>
    );
  }

  return (
    <div data-testid="experience-use" data-run-id={runId} className="mt-2 text-xs text-muted">
      <button
        type="button"
        data-testid="experience-use-summary"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-separator bg-surface px-2.5 py-1 text-left text-[11px] text-foreground transition-colors hover:bg-surface-secondary"
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span data-testid="experience-use-label" className="break-words">
          {display.referenceLabel}
        </span>
        <span className="shrink-0 text-[10px] text-muted">{zh.m8UseReferenceToggle}</span>
      </button>
      {open && (
        <div
          data-testid="experience-use-details"
          className="mt-1.5 flex max-w-xl flex-col gap-2 rounded-xl border border-separator bg-surface-secondary/40 p-2.5"
        >
          {display.reasonLabels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="experience-use-reasons">
              <span className="text-[11px] font-medium">{zh.m8UseReasonLabel}：</span>
              {display.reasonLabels.map((label, index) => (
                <span
                  key={`${label}-${index}`}
                  data-testid="experience-use-reason"
                  className="rounded-full border border-separator bg-surface px-2 py-0.5 text-[11px] text-foreground"
                >
                  {label}
                </span>
              ))}
            </div>
          )}
          <div className="text-[10px] leading-relaxed text-muted">{zh.m8UseFeedbackSeparateHint}</div>
          {entry.items.map((item) => {
            const busy = binding.busyUseRef === item.useRef;
            const disabled = !display.feedbackEnabled || busy;
            return (
              <div
                key={item.useRef}
                data-testid="experience-feedback"
                className="flex flex-col gap-1.5 rounded-lg border border-separator bg-surface p-2"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-foreground">{zh.m8UseFeedbackPrompt}</span>
                  <span className="break-words text-[11px] text-muted">{item.title}</span>
                  <span
                    data-testid="experience-feedback-current"
                    data-vote={item.vote ?? ""}
                    className="ml-auto rounded-full border border-separator px-2 py-0.5 text-[10px] text-foreground"
                  >
                    {item.vote
                      ? zh.m8UseFeedbackCurrent.replace("{vote}", experienceVoteLabel(item.vote))
                      : zh.m8UseFeedbackNone}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={zh.m8UseFeedbackPrompt}>
                  {VOTE_ORDER.map((option) => {
                    const pressed = item.vote === option.vote;
                    return (
                      <button
                        key={option.vote}
                        type="button"
                        data-testid={option.testId}
                        aria-pressed={pressed}
                        disabled={disabled}
                        onClick={() => void binding.onVote(runId, item.useRef, option.vote)}
                        className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          pressed
                            ? "border-accent bg-accent/10 text-foreground"
                            : "border-separator text-foreground hover:bg-surface-secondary"
                        }`}
                      >
                        {pressed ? `✓ ${option.label}` : option.label}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    data-testid="experience-feedback-clear"
                    disabled={disabled || !item.vote}
                    onClick={() => void binding.onVote(runId, item.useRef, "clear")}
                    className="rounded-full border border-separator px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-surface-secondary disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {zh.m8UseFeedbackClear}
                  </button>
                  {busy && <span className="text-[10px]">{zh.m8UseFeedbackSaving}</span>}
                </div>
                {binding.errors[item.useRef] && (
                  <div data-testid="experience-feedback-error" role="alert" className="text-[11px] text-danger">
                    {zh.m8UseFeedbackError.replace("{message}", binding.errors[item.useRef]!)}
                  </div>
                )}
              </div>
            );
          })}
          {!display.feedbackEnabled && display.feedbackDisabledReason && (
            <div data-testid="experience-feedback-disabled" className="text-[11px] text-muted">
              {display.feedbackDisabledReason}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
