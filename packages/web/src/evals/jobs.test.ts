import { describe, expect, it } from "vitest";
import type { EvalJob } from "@reprise-lab/protocol";
import {
  evalJobBusyKey,
  evalJobKindLabel,
  evalJobNotice,
  evalJobProgressSummary,
  evalJobStatusColor,
  evalJobStatusLabel,
  isActiveEvalJob,
  isTerminalEvalJob,
  jobProgressPercent,
} from "./jobs";

function job(partial: Partial<EvalJob>): EvalJob {
  return {
    id: "job_1",
    kind: "eval_run",
    status: "running",
    targetId: "suite_1",
    createdAt: 1,
    ...partial,
  };
}

describe("eval job helpers", () => {
  it("classifies terminal states and progress percentages", () => {
    expect(isTerminalEvalJob("queued")).toBe(false);
    expect(isTerminalEvalJob("running")).toBe(false);
    expect(isTerminalEvalJob("completed")).toBe(true);
    expect(isTerminalEvalJob("failed")).toBe(true);
    expect(isTerminalEvalJob("cancelled")).toBe(true);
    expect(jobProgressPercent(job({ progress: { done: 1, total: 4 } }))).toBe(25);
    expect(jobProgressPercent(job({}))).toBe(0);
    expect(jobProgressPercent(job({ progress: { done: 9, total: 4 } }))).toBe(100);
  });

  it("labels every job kind and status", () => {
    expect(evalJobKindLabel("eval_run")).toBe("运行基线评测");
    expect(evalJobKindLabel("cycle_analyze")).toBe("链路分析");
    expect(evalJobKindLabel("cycle_candidate")).toBe("生成并评测候选");
    expect(evalJobKindLabel("cycle_post_check")).toBe("上线后复测");
    expect(evalJobStatusLabel("queued")).toBe("排队中");
    expect(evalJobStatusColor("failed")).toBe("danger");
    expect(evalJobStatusColor("cancelled")).toBe("default");
  });

  it("builds completion and failure notices", () => {
    expect(evalJobNotice(job({ kind: "cycle_analyze", status: "completed" }))).toEqual({ status: "success", text: "链路分析已完成。" });
    expect(evalJobNotice(job({ kind: "proposal_evaluate", status: "failed", error: "门禁异常" }))).toEqual({
      status: "danger",
      text: "评测候选失败：门禁异常",
    });
    expect(evalJobNotice(job({ kind: "eval_run", status: "cancelled" }))).toEqual({
      status: "danger",
      text: "已取消：运行基线评测",
    });
    // Replacement patterns in error text ($&, $$) must be shown verbatim.
    expect(evalJobNotice(job({ kind: "proposal_evaluate", status: "failed", error: "x$&y" }))).toEqual({
      status: "danger",
      text: "评测候选失败：x$&y",
    });
    expect(evalJobNotice(job({ kind: "proposal_evaluate", status: "failed", error: "bad $$" }))).toEqual({
      status: "danger",
      text: "评测候选失败：bad $$",
    });
    expect(evalJobNotice(job({ kind: "proposal_evaluate", status: "failed" }))).toEqual({
      status: "danger",
      text: "评测候选失败：未知错误",
    });
  });

  it("summarizes active jobs with progress for the automation panel", () => {
    expect(evalJobProgressSummary(job({ kind: "cycle_analyze", status: "running" }))).toBe("链路分析 · 运行中");
    expect(evalJobProgressSummary(job({ kind: "proposal_evaluate", status: "queued", progress: { done: 1, total: 3 } }))).toBe("评测候选 · 排队中（1/3）");
    expect(evalJobProgressSummary(job({ kind: "eval_run", status: "completed", progress: { done: 9, total: 4 } }))).toBe("运行基线评测 · 已完成（4/4）");
    expect(isActiveEvalJob(job({ status: "queued" }))).toBe(true);
    expect(isActiveEvalJob(job({ status: "running" }))).toBe(true);
    expect(isActiveEvalJob(job({ status: "completed" }))).toBe(false);
    expect(isActiveEvalJob(job({ status: "failed" }))).toBe(false);
    expect(isActiveEvalJob(job({ status: "cancelled" }))).toBe(false);
  });

  it("maps running jobs to CandidateWorkbench busy keys", () => {
    expect(evalJobBusyKey(job({ kind: "proposal_evaluate", targetId: "prop_1" }))).toBe("prop:prop_1:evaluate");
    expect(evalJobBusyKey(job({ kind: "cycle_candidate" }))).toBe("cycle:candidate");
    expect(evalJobBusyKey(job({ kind: "cycle_analyze" }))).toBe("cycle:analyze");
    expect(evalJobBusyKey(job({ kind: "cycle_post_check" }))).toBe("cycle:post_check");
    expect(evalJobBusyKey(job({ kind: "evolution_run", targetId: "evo_1" }))).toBeNull();
  });
});
