// ---------------------------------------------------------------------------
// M7 review rework (P1-3): evaluation-pack approval digest and server-side
// holdout independence computed from current task inputs (never trust stale
// boolean flags or an approval record after content changes).
// ---------------------------------------------------------------------------
import type { EvalSuite, EvalTask } from "@reprise-lab/protocol";
import { canonicalJson, sha256Hex } from "./version-store.js";

export type EvaluationPackApproval = NonNullable<EvalSuite["evaluationPack"]>;

export function normalizeTaskPrompt(prompt: string): string {
  return prompt.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Immutable approval digest bound to the pack's scenario and exact task contents. */
export function evaluationPackDigest(scenarioId: string | null | undefined, tasks: EvalTask[]): string {
  return sha256Hex(
    canonicalJson({
      scenarioId: scenarioId ?? null,
      tasks,
    }),
  );
}

function rangesOverlap(
  a: { from: number; to: number } | undefined,
  b: { from: number; to: number } | undefined,
): boolean {
  if (!a || !b) return false;
  return a.from <= b.to && b.from <= a.to;
}

function taskSourceKey(task: EvalTask): string {
  const promptKey = normalizeTaskPrompt(task.prompt);
  if (task.source) {
    const range = task.source.turnRange ? `${task.source.turnRange.from}-${task.source.turnRange.to}` : "";
    const time = task.source.timeRange ? `${task.source.timeRange.from}-${task.source.timeRange.to}` : "";
    const entryIds = task.source.entryIds?.length ? task.source.entryIds.join(",") : "";
    if (range || time || entryIds) return `${task.source.sessionId}|${range}|${time}|${entryIds}|prompt:${promptKey}`;
    return `${task.source.sessionId}|prompt:${promptKey}`;
  }
  return `prompt:${promptKey}`;
}

export function tasksShareOrigin(a: EvalTask, b: EvalTask): boolean {
  if (normalizeTaskPrompt(a.prompt) === normalizeTaskPrompt(b.prompt)) return true;
  if (taskSourceKey(a) === taskSourceKey(b)) return true;
  const sa = a.source;
  const sb = b.source;
  if (!sa || !sb || sa.sessionId !== sb.sessionId) return false;
  if (sa.entryIds?.length && sb.entryIds?.length) {
    const setB = new Set(sb.entryIds);
    if (sa.entryIds.some((id) => setB.has(id))) return true;
  }
  if (rangesOverlap(sa.turnRange, sb.turnRange)) return true;
  if (rangesOverlap(sa.timeRange, sb.timeRange)) return true;
  return false;
}

/**
 * Server-computed independence: true only when both target and holdout exist and no holdout
 * shares a prompt or overlapping source/turn range with any editable target; false on overlap;
 * undefined when the suite has no target or no holdout (not applicable).
 */
export function computeHoldoutIndependent(tasks: EvalTask[]): boolean | undefined {
  const targets = tasks.filter((task) => task.split === "target" && task.rootCause !== "mcp");
  const holdouts = tasks.filter((task) => task.split === "holdout");
  if (targets.length === 0 || holdouts.length === 0) return undefined;
  for (const holdout of holdouts) {
    for (const target of targets) {
      if (tasksShareOrigin(holdout, target)) return false;
    }
  }
  return true;
}

/** True when the stored approval metadata still matches the current pack contents. */
export function evaluationPackApprovalValid(
  suite: Pick<EvalSuite, "scenarioId" | "tasks" | "evaluationPack">,
): boolean {
  const meta = suite.evaluationPack;
  if (!meta || !meta.version?.trim() || !meta.reviewedBy?.trim() || !meta.contentDigest) return false;
  return meta.contentDigest === evaluationPackDigest(suite.scenarioId, suite.tasks);
}

/** Validation issue for stored suite integrity before full evaluation/approval/automation. */
export function suiteIntegrityIssue(suite: Pick<EvalSuite, "id" | "scenarioId" | "tasks" | "evaluationPack" | "holdoutIndependent" | "retiredPackVersions">): string | undefined {
  if (suite.evaluationPack) {
    const meta = suite.evaluationPack;
    if (!meta.version?.trim() || !meta.reviewedBy?.trim()) {
      return `预置评测包 ${meta.ref} 缺少版本或审核人记录，不能作为留出/回归来源`;
    }
    if (!meta.contentDigest || meta.contentDigest !== evaluationPackDigest(suite.scenarioId, suite.tasks)) {
      return `预置评测包 ${meta.ref} 的内容已变更或缺少审核摘要，请重新审核`;
    }
  }
  const computed = computeHoldoutIndependent(suite.tasks);
  if (computed === false) {
    return "holdout 与 target 同源（题面相同或来源/轮次重叠），不构成独立留出，请更换独立留出题并重新审核";
  }
  if (!suite.evaluationPack && suite.retiredPackVersions?.length) {
    return "评测包内容已变更，请先重新审核当前任务集";
  }
  if (suite.holdoutIndependent === true && computed !== true) {
    return "holdout 独立性无法由当前任务内容验证，请重新确认独立留出题";
  }
  return undefined;
}
