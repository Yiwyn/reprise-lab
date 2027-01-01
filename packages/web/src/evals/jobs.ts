import type { EvalJob, EvalJobKind, EvalJobStatus } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";

export function isTerminalEvalJob(status: EvalJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function evalJobKindLabel(kind: EvalJobKind): string {
  switch (kind) {
    case "eval_run":
      return zh.evalJobKindEvalRun;
    case "proposal_evaluate":
      return zh.evalJobKindProposalEvaluate;
    case "evolution_run":
      return zh.evalJobKindEvolutionRun;
    case "cycle_post_check":
      return zh.evalJobKindCyclePostCheck;
    case "cycle_analyze":
      return zh.evalJobKindCycleAnalyze;
    case "cycle_candidate":
      return zh.evalJobKindCycleCandidate;
  }
}

export function evalJobStatusLabel(status: EvalJobStatus): string {
  switch (status) {
    case "queued":
      return zh.evalJobQueued;
    case "running":
      return zh.evalJobRunning;
    case "completed":
      return zh.evalJobCompleted;
    case "failed":
      return zh.evalJobFailed;
    case "cancelled":
      return zh.evalJobCancelled;
  }
}

export type EvalJobColor = "success" | "danger" | "warning" | "default";

export function evalJobStatusColor(status: EvalJobStatus): EvalJobColor {
  if (status === "completed") return "success";
  if (status === "failed") return "danger";
  if (status === "running" || status === "queued") return "warning";
  return "default";
}

/** User-facing completion / failure notice for a job that just reached a terminal state. */
export function evalJobNotice(job: EvalJob): { status: "success" | "danger"; text: string } {
  const kind = evalJobKindLabel(job.kind);
  if (job.status === "failed") {
    return {
      status: "danger",
      text: zh.evalJobFailedNotice
        .replace("{kind}", () => kind)
        .replace("{reason}", () => job.error ?? "未知错误"),
    };
  }
  if (job.status === "cancelled") {
    return { status: "danger", text: zh.evalJobCancelledNotice.replace("{kind}", kind) };
  }
  const done =
    job.kind === "eval_run"
      ? zh.evalJobDoneEvalRun
      : job.kind === "proposal_evaluate"
        ? zh.evalJobDoneProposalEvaluate
        : job.kind === "evolution_run"
          ? zh.evalJobDoneEvolutionRun
          : job.kind === "cycle_post_check"
            ? zh.evalJobDoneCyclePostCheck
            : job.kind === "cycle_analyze"
              ? zh.evalJobDoneCycleAnalyze
              : job.progress?.message ?? zh.evalJobDoneCycleCandidate;
  return { status: "success", text: done };
}

/** Busy key compatible with CandidateWorkbench / EvalsPage handlers for a running job. */
export function evalJobBusyKey(job: EvalJob): string | null {
  switch (job.kind) {
    case "proposal_evaluate":
      return job.targetId ? `prop:${job.targetId}:evaluate` : null;
    case "cycle_candidate":
      return "cycle:candidate";
    case "cycle_analyze":
      return "cycle:analyze";
    case "cycle_post_check":
      return "cycle:post_check";
    default:
      return null;
  }
}

export function jobProgressPercent(job: EvalJob): number {
  const total = job.progress?.total ?? 0;
  const done = job.progress?.done ?? 0;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

/** Compact one-line job summary used by the automation panel (kind · status [progress]). */
export function evalJobProgressSummary(job: EvalJob): string {
  const head = `${evalJobKindLabel(job.kind)} · ${evalJobStatusLabel(job.status)}`;
  const total = job.progress?.total ?? 0;
  if (total > 0) {
    const done = Math.max(0, Math.min(total, job.progress?.done ?? 0));
    return `${head}（${done}/${total}）`;
  }
  return head;
}

/** True while the job is still queued/running (not terminal). */
export function isActiveEvalJob(job: EvalJob): boolean {
  return !isTerminalEvalJob(job.status);
}
