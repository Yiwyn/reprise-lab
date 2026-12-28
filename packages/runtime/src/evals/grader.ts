// ---------------------------------------------------------------------------
// Eval grader — deterministic checks over a task trajectory (final answer +
// tool calls). Task score = passed checks / total checks (0 when the run did
// not complete).
// ---------------------------------------------------------------------------
import type { EvalCheck, EvalCheckResult, EvalTask } from "@reprise-lab/protocol";
import type { KernelIsolatedRunResult } from "../kernel/sdk.js";

export interface GradedTask {
  score: number;
  passed: boolean;
  checks: EvalCheckResult[];
  /** Per-check score vector keyed by "<index>:<type>" (1 = passed, 0 = failed). */
  vector: Record<string, number>;
}

function truncateText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function describeCheck(check: EvalCheck): string {
  switch (check.type) {
    case "contains":
      return `包含「${check.value}」`;
    case "not_contains":
      return `不包含「${check.value}」`;
    case "regex":
      return `匹配 /${check.pattern}/${check.flags ?? ""}`;
    case "tool_called":
      return `调用工具 ${check.name}`;
    case "tool_not_called":
      return `未调用工具 ${check.name}`;
  }
}

function evaluateCheck(check: EvalCheck, finalText: string, toolNames: string[]): { passed: boolean; detail?: string } {
  switch (check.type) {
    case "contains": {
      const haystack = check.caseSensitive === false ? finalText.toLowerCase() : finalText;
      const needle = check.caseSensitive === false ? check.value.toLowerCase() : check.value;
      const passed = haystack.includes(needle);
      return passed ? { passed } : { passed, detail: `实际输出：${truncateText(finalText, 120) || "（空）"}` };
    }
    case "not_contains": {
      const haystack = check.caseSensitive === false ? finalText.toLowerCase() : finalText;
      const needle = check.caseSensitive === false ? check.value.toLowerCase() : check.value;
      const passed = !haystack.includes(needle);
      return passed ? { passed } : { passed, detail: "输出包含被禁止的内容" };
    }
    case "regex": {
      let re: RegExp;
      try {
        re = new RegExp(check.pattern, check.flags);
      } catch (err) {
        return { passed: false, detail: `正则无效：${err instanceof Error ? err.message : String(err)}` };
      }
      const passed = re.test(finalText);
      return passed ? { passed } : { passed, detail: `实际输出：${truncateText(finalText, 120) || "（空）"}` };
    }
    case "tool_called": {
      const passed = toolNames.includes(check.name);
      return passed ? { passed } : { passed, detail: `实际调用：${toolNames.join(", ") || "无"}` };
    }
    case "tool_not_called": {
      const passed = !toolNames.includes(check.name);
      return passed ? { passed } : { passed, detail: `实际调用了 ${check.name}` };
    }
  }
}

export function gradeTask(task: EvalTask, trajectory: KernelIsolatedRunResult): GradedTask {
  const failedRun = trajectory.stopReason !== "completed" || Boolean(trajectory.error);
  const toolNames = trajectory.toolCalls.map((c) => c.name);
  const checks: EvalCheckResult[] = task.checks.map((check) => {
    const base = evaluateCheck(check, trajectory.finalText, toolNames);
    let passed = base.passed;
    let detail = base.detail;
    if (failedRun) {
      passed = false;
      detail = `运行未完成（${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}）`;
    }
    return {
      type: check.type,
      description: describeCheck(check),
      passed,
      ...(detail ? { detail } : {}),
    };
  });
  const passedCount = checks.filter((c) => c.passed).length;
  const passed = !failedRun && checks.length > 0 && passedCount === checks.length;
  const rawScore = failedRun || checks.length === 0 ? 0 : passedCount / checks.length;
  const vector: Record<string, number> = {};
  task.checks.forEach((check, index) => {
    vector[`${index}:${check.type}`] = checks[index]?.passed ? 1 : 0;
  });
  return { score: Math.round(rawScore * 10000) / 10000, passed, checks, vector };
}
