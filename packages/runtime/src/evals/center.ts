// ---------------------------------------------------------------------------
// Eval center — golden task suites, isolated candidate evaluation, proposals,
// approval gate and promotion (ADR-006). Kernel adapter performs the sandboxed
// pi session run via `kernel.runIsolated`.
// Phase 1 (evals v2): candidate target slots (incl. scenario systemPrompt),
// multi-turn segment tasks, expectations, per-task score vectors + Pareto
// gate, full trajectory artifacts, MCP replay stats, fixture selection and
// MCP mock (baseline capture), advice management and async job foundation.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CreateEvalAdviceInput,
  CreateEvalDiagnosisInput,
  CreateEvalProposalInput,
  CreateEvalRunInput,
  CreateEvalSuiteFromDiagnosisInput,
  CreateEvolutionRunInput,
  EvalAdvice,
  EvalAdviceLayer,
  EvalBaselineMetrics,
  CreateEvalCycleInput,
  CreateEvalCycleProposalInput,
  CreateEvalCycleSuiteInput,
  EvalCycle,
  EvalCycleEvent,
  EvalCycleEventActor,
  EvalCycleReport,
  EvalCycleStatus,
  StartEvalCycleEvolutionInput,
  UpdateEvalCycleInput,
  EvalDiagnosis,
  EvalDiagnosisFinding,
  EvalDiagnosisStage,
  EvalCandidate,
  EvalCandidateKind,
  EvalCandidateTarget,
  EvalCheck,
  EvalJob,
  EvalJobKind,
  EvalMcpReplay,
  EvalProposal,
  EvalReplayStats,
  EvalReportCandidate,
  EvalReportIssue,
  EvalReportRecommendation,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  EvalTask,
  EvalTaskExpectation,
  EvalTaskResult,
  EvaluateProposalInput,
  EvolutionCandidate,
  EvolutionCandidateOrigin,
  EvolutionRun,
  EvolutionSeedCandidate,
  EvolutionStagePhase,
  EvolutionStopReason,
  GenerateEvalCandidateInput,
  McpFixtureSet,
  MechanicalCheckResult,
  RejectProposalInput,
  Scenario,
  SessionEntryView,
  UpdateEvalAdviceStatusInput,
  UpdateEvalProposalInput,
} from "@reprise-lab/protocol";
import { EVAL_MCP_REPLAY_TOOL_PATTERN, EVAL_NAME_PATTERN, dropPlaceholderEvalChecks } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../kernel/sdk.js";
import type { ScenarioStore } from "../scenarios/store.js";
import { EvalAdviceManager } from "./advice.js";
import {
  buildAnalysisSystemPrompt,
  buildAnalysisUserPrompt,
  buildDiagnosisTaskDrafts,
  buildReflectionSystemPrompt,
  buildReflectionUserPrompt,
  parseAnalysisResponse,
  parseReflectionResponse,
  selectAnalysisEntryIds,
} from "./analyze.js";
import { extractEvalTasksFromSession } from "./from-session.js";
import {
  buildEvolutionSystemPrompt,
  buildEvolutionUserPrompt,
  computeCandidateMetrics,
  computeEditableScore,
  computeParetoFrontier,
  pickBestCandidate,
  resolveEvolutionBudget,
  resolveEvolutionObjective,
  type ResolvedEvolutionChild,
} from "./evolution.js";
import { evaluateGate } from "./gate.js";
import { gradeTask } from "./grader.js";
import { blockingMechanicalFailures, formatMechanicalFailures, runMechanicalChecks } from "./mechanical.js";
import { EvalJobManager, type EvalJobContext, type EvalJobResultRef } from "./jobs.js";
import { EvalStore } from "./store.js";

export interface EvalCenterKernel {
  workspace: string;
  agentHome: string;
  defaultModel: string | null;
  runIsolated(input: KernelIsolatedRunInput): Promise<KernelIsolatedRunResult>;
}

export interface EvalCenterOptions {
  kernel: EvalCenterKernel;
  store: EvalStore;
  reloadLiveSessions: () => Promise<void>;
  /** Scenario store used by scenario-bound suites and promotions (ADR-013). */
  scenarios?: ScenarioStore;
  /** Rebuild idle live sessions of a scenario after its config changes (ADR-013). */
  refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
  /** Effective model ref for an eval run: scenario.model ?? current runtime default. */
  resolveModel?: (scenario: Scenario | null) => string | null;
  /** Model ref for chain analysis / single-candidate reflection (defaults to resolveModel). */
  resolveAnalysisModel?: (scenario: Scenario | null) => string | null;
  /** Clock hook (tests). */
  now?: () => number;
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function isSafeRelativePath(rel: string): boolean {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 400) return false;
  if (rel.includes("\0")) return false;
  if (path.isAbsolute(rel)) return false;
  const segments = rel.split(/[\\/]/);
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  return true;
}

function validateTaskChecks(taskId: string, checks: EvalCheck[]): void {
  for (const check of checks) {
    if (check.type === "regex") {
      try {
        new RegExp(check.pattern, check.flags);
      } catch (err) {
        throw new RuntimeError("INVALID_COMMAND", `任务 ${taskId} 的正则无效：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

export function validateSuiteInput(input: EvalSuiteInput): void {
  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (seen.has(task.id)) throw new RuntimeError("INVALID_COMMAND", `任务 id 重复：${task.id}`);
    seen.add(task.id);
    validateTaskChecks(task.id, task.checks);
    for (const expectation of task.expectations ?? []) {
      validateTaskChecks(task.id, [expectation.check]);
    }
    if (task.files) {
      for (const rel of Object.keys(task.files)) {
        if (!isSafeRelativePath(rel)) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的文件路径不合法：${rel}`);
      }
    }
    if (task.mcpReplay) {
      if (task.mcpReplay.length > 50) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的离线回放条目不能超过 50 个`);
      for (const replay of task.mcpReplay) {
        if (!EVAL_MCP_REPLAY_TOOL_PATTERN.test(replay.tool)) {
          throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的离线回放工具名不合法：${replay.tool}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Candidate target slots (Phase 1)
// ---------------------------------------------------------------------------

const PROMPT_CANDIDATE_TARGETS: ReadonlySet<EvalCandidateTarget> = new Set([
  "scenario_prompt",
  "scenario_system_prompt",
  "global_prompt",
]);

export interface ResolvedEvalCandidate {
  kind: EvalCandidateKind;
  target: EvalCandidateTarget;
  name: string;
  content: string;
}

export function inferCandidateTarget(
  suite: Pick<EvalSuite, "scenarioId">,
  kind: EvalCandidateKind,
  target?: EvalCandidateTarget,
): EvalCandidateTarget {
  const bound = Boolean(suite.scenarioId);
  if (target) {
    const isScenarioTarget = target.startsWith("scenario_");
    if (bound && !isScenarioTarget) {
      throw new RuntimeError("INVALID_COMMAND", "场景任务集的候选只能使用场景目标（scenario_*）");
    }
    if (!bound && isScenarioTarget) {
      throw new RuntimeError("INVALID_COMMAND", "全局任务集的候选不能使用场景目标（scenario_*）");
    }
    const isPromptTarget = PROMPT_CANDIDATE_TARGETS.has(target);
    if (isPromptTarget && kind !== "prompt") {
      throw new RuntimeError("INVALID_COMMAND", "提示词目标只能用于 prompt 类型候选");
    }
    if (!isPromptTarget && kind !== "skill") {
      throw new RuntimeError("INVALID_COMMAND", "技能目标只能用于 skill 类型候选");
    }
    return target;
  }
  if (bound) return kind === "skill" ? "scenario_skill" : "scenario_prompt";
  return kind === "skill" ? "global_skill" : "global_prompt";
}

export function resolveCandidateTarget(
  suite: Pick<EvalSuite, "scenarioId">,
  candidate: Pick<EvalCandidate, "kind" | "content"> & { target?: EvalCandidateTarget; name?: string },
): ResolvedEvalCandidate {
  const target = inferCandidateTarget(suite, candidate.kind, candidate.target);
  const rawName = candidate.name?.trim() ?? "";
  if (target !== "scenario_system_prompt" && !rawName) {
    throw new RuntimeError("INVALID_COMMAND", "候选名称不能为空");
  }
  const name = target === "scenario_system_prompt" ? rawName || "system-prompt" : rawName;
  if (!EVAL_NAME_PATTERN.test(name) || name.includes("..")) {
    throw new RuntimeError("INVALID_COMMAND", `候选名称不合法：${name}`);
  }
  if (target === "scenario_system_prompt" && candidate.content.length > 8000) {
    throw new RuntimeError("INVALID_COMMAND", "场景 systemPrompt 候选内容不能超过 8000 字符");
  }
  return { kind: candidate.kind, target, name, content: candidate.content };
}

function composeTaskPrompt(task: EvalTask): string {
  const target = task.skill
    ? task.prompt.startsWith("/skill:")
      ? task.prompt
      : `/skill:${task.skill} ${task.prompt}`
    : task.prompt;
  if (!task.context || task.context.length === 0) return target;
  const lines = task.context.map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.text}`);
  return `以下是之前的对话上下文：\n${lines.join("\n")}\n\n当前请求：\n${target}`;
}

function filterReplayEntries(entries: EvalMcpReplay[] | undefined, includeCallIds?: string[]): EvalMcpReplay[] | undefined {
  if (!entries || entries.length === 0) return undefined;
  if (!includeCallIds) return entries;
  const wanted = new Set(includeCallIds);
  const filtered = entries.filter((entry) => entry.callId !== undefined && wanted.has(entry.callId));
  return filtered.length > 0 ? filtered : undefined;
}

function captureMcpReplay(toolCalls: KernelIsolatedRunResult["toolCalls"]): EvalMcpReplay[] {
  const out: EvalMcpReplay[] = [];
  for (const call of toolCalls) {
    if (!call.name.startsWith("mcp__")) continue;
    out.push({
      tool: call.name,
      ...(call.args !== undefined ? { args: call.args } : {}),
      result: call.content,
      ...(call.isError ? { isError: true } : {}),
    });
  }
  return out;
}

function addReplayStats(target: EvalReplayStats, stats: EvalReplayStats): void {
  target.calls += stats.calls;
  target.exact += stats.exact;
  target.noArgs += stats.noArgs;
  target.fallback += stats.fallback;
  target.misses += stats.misses;
}

function errorText(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : typeof e.stderr === "string" ? e.stderr : "";
    if (stderr.trim()) return stderr.trim().split("\n").slice(-3).join(" | ");
    if (typeof e.message === "string") return e.message;
  }
  return String(err);
}

export class EvalCenter {
  private readonly kernel: EvalCenterKernel;
  private readonly store: EvalStore;
  private readonly reloadLiveSessions: () => Promise<void>;
  private readonly scenarios?: ScenarioStore;
  private readonly refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
  private readonly resolveModel: (scenario: Scenario | null) => string | null;
  private readonly resolveAnalysisModel: (scenario: Scenario | null) => string | null;
  private readonly nowFn: () => number;
  private readonly advice: EvalAdviceManager;
  private readonly jobs: EvalJobManager;

  constructor(options: EvalCenterOptions) {
    this.kernel = options.kernel;
    this.store = options.store;
    this.reloadLiveSessions = options.reloadLiveSessions;
    this.scenarios = options.scenarios;
    this.refreshScenarioSessions = options.refreshScenarioSessions;
    this.resolveModel = options.resolveModel ?? ((scenario) => scenario?.model ?? null);
    this.resolveAnalysisModel = options.resolveAnalysisModel ?? this.resolveModel;
    this.nowFn = options.now ?? (() => Date.now());
    this.advice = new EvalAdviceManager({
      store: options.store,
      scenarios: options.scenarios,
      refreshScenarioSessions: options.refreshScenarioSessions,
    });
    this.jobs = new EvalJobManager(options.store);
  }

  private now(): number {
    return this.nowFn();
  }

  private requireScenario(id: string): Scenario {
    const scenario = this.scenarios?.get(id) ?? null;
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    return scenario;
  }

  private scenarioPrompts(scenarioId: string): Array<{ name: string; content: string }> {
    return this.scenarios ? this.scenarios.listPrompts(scenarioId) : [];
  }

  // -------------------------------------------------------------------------
  // Suites
  // -------------------------------------------------------------------------

  listSuites(): EvalSuite[] {
    return this.store.listSuites();
  }

  private requireSuite(id: string): EvalSuite {
    const suite = this.store.getSuite(id);
    if (!suite) throw new RuntimeError("NOT_FOUND", `任务集不存在：${id}`);
    return suite;
  }

  getSuite(id: string): EvalSuite {
    return this.requireSuite(id);
  }

  createSuite(input: EvalSuiteInput): EvalSuite {
    validateSuiteInput(input);
    const scenarioId = input.scenarioId ?? null;
    if (scenarioId) this.requireScenario(scenarioId);
    if (this.store.getSuite(input.id)) {
      throw new RuntimeError("INVALID_COMMAND", `任务集已存在：${input.id}`);
    }
    const now = this.now();
    const suite: EvalSuite = {
      id: input.id,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      passThreshold: input.passThreshold ?? 1,
      ...(scenarioId ? { scenarioId } : {}),
      tasks: input.tasks,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSuite(suite);
    return suite;
  }

  /** Monotonic suite revision: every mutation changes updatedAt even within the same millisecond. */
  private nextRevision(previous: number): number {
    const now = this.now();
    return now > previous ? now : previous + 1;
  }

  /** A run is fresh for the suite when it was captured at the suite's current revision. */
  private isSuiteRevisionFresh(run: EvalRun | null | undefined, suite: EvalSuite): boolean {
    if (!run || run.candidate || run.status !== "completed" || run.suiteId !== suite.id) return false;
    if (run.suiteUpdatedAt !== undefined) return run.suiteUpdatedAt === suite.updatedAt;
    // Legacy runs (before suiteUpdatedAt snapshots) cannot be proven stale; keep them usable.
    return true;
  }

  updateSuite(id: string, input: EvalSuiteInput): EvalSuite {
    if (input.id !== id) throw new RuntimeError("INVALID_COMMAND", "请求体 id 与路径不一致");
    const existing = this.requireSuite(id);
    this.assertSuiteCycleActive(id, "修改任务集");
    validateSuiteInput(input);
    const scenarioId = input.scenarioId ?? null;
    if (existing.cycleId && scenarioId !== (existing.scenarioId ?? null)) {
      throw new RuntimeError("INVALID_COMMAND", "改进循环的任务集不能更换绑定场景");
    }
    if (scenarioId) this.requireScenario(scenarioId);
    const suite: EvalSuite = {
      ...existing,
      id: input.id,
      name: input.name,
      description: input.description || undefined,
      passThreshold: input.passThreshold ?? 1,
      tasks: input.tasks,
      updatedAt: this.nextRevision(existing.updatedAt),
    };
    if (!suite.description) delete suite.description;
    if (scenarioId) suite.scenarioId = scenarioId;
    else delete suite.scenarioId;
    this.store.saveSuite(suite);
    return suite;
  }

  deleteSuite(id: string): void {
    if (!this.store.deleteSuite(id)) throw new RuntimeError("NOT_FOUND", `任务集不存在：${id}`);
  }

  /** Confirm (or replace) expected checks for one task; unconfirmed import-derived expectations become confirmed. */
  confirmTaskExpectations(suiteId: string, taskId: string, input: { checks?: EvalCheck[] } = {}): EvalSuite {
    const suite = this.requireSuite(suiteId);
    this.assertSuiteCycleActive(suiteId, "修改任务集");
    const task = suite.tasks.find((t) => t.id === taskId);
    if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
    const now = this.now();
    let nextTask: EvalTask;
    if (input.checks) {
      if (input.checks.length === 0) throw new RuntimeError("INVALID_COMMAND", "至少保留一个检查项");
      const checks = dropPlaceholderEvalChecks(input.checks);
      validateTaskChecks(taskId, checks);
      const expectations: EvalTaskExpectation[] = checks.map((check) => ({
        check,
        source: "user",
        confirmed: true,
        confirmedAt: now,
      }));
      nextTask = { ...task, checks, expectations };
    } else {
      const checks = dropPlaceholderEvalChecks(task.checks);
      const expectations: EvalTaskExpectation[] = checks.map((check) => {
        const existing = task.expectations?.find((e) => JSON.stringify(e.check) === JSON.stringify(check));
        return existing ? { ...existing, confirmed: true, confirmedAt: now } : { check, source: "import", confirmed: true, confirmedAt: now };
      });
      nextTask = { ...task, checks, expectations };
    }
    const updated: EvalSuite = {
      ...suite,
      tasks: suite.tasks.map((t) => (t.id === taskId ? nextTask : t)),
      updatedAt: this.nextRevision(suite.updatedAt),
    };
    this.store.saveSuite(updated);
    return updated;
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  listRuns(): EvalRun[] {
    return this.store.listRuns();
  }

  getRun(id: string): EvalRun {
    const run = this.store.getRun(id);
    if (!run) throw new RuntimeError("NOT_FOUND", `评测运行不存在：${id}`);
    return run;
  }

  pruneRuns(maxRuns?: number): string[] {
    return this.store.pruneRuns(maxRuns);
  }

  private buildPromptAppend(candidate: ResolvedEvalCandidate | null, scenario: Scenario | null): string {
    const parts: string[] = [];
    const replacesSystemPrompt = candidate?.target === "scenario_system_prompt";
    const replacesScenarioSnippet = candidate?.target === "scenario_prompt";
    for (const active of this.store.listActivePrompts()) {
      if (candidate && !replacesSystemPrompt && active.name === candidate.name) continue;
      const content = active.content.trim();
      if (content) parts.push(content);
    }
    if (scenario) {
      const rule = replacesSystemPrompt && candidate ? candidate.content.trim() : scenario.systemPrompt.trim();
      if (rule) parts.push(rule);
      for (const snippet of this.scenarioPrompts(scenario.id)) {
        if (candidate && replacesScenarioSnippet && snippet.name === candidate.name) continue;
        const content = snippet.content.trim();
        if (content) parts.push(content);
      }
    }
    if (candidate && !replacesSystemPrompt) {
      const content = candidate.content.trim();
      if (content) parts.push(content);
    }
    return parts.join("\n\n");
  }

  /** Copy sibling skill resources (scripts / references / …) from the currently effective skill dir. */
  private seedSkillDirectory(targetDir: string, sourceDirs: Array<string | null | undefined>): void {
    if (existsSync(path.join(targetDir, "SKILL.md"))) return;
    for (const src of sourceDirs) {
      if (!src) continue;
      if (existsSync(path.join(src, "SKILL.md"))) {
        mkdirSync(targetDir, { recursive: true });
        cpSync(src, targetDir, { recursive: true });
        return;
      }
    }
  }

  private readUserSkill(name: string): string | null {
    try {
      const file = path.join(this.kernel.agentHome, "agent", "skills", name, "SKILL.md");
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    } catch {
      return null;
    }
  }

  /** Currently effective content for the candidate's target slot (for mechanical checks / diffs). */
  private activeContentForCandidate(target: EvalCandidateTarget, name: string, scenario: Scenario | null): string | null {
    switch (target) {
      case "scenario_system_prompt":
        return scenario?.systemPrompt ?? null;
      case "scenario_prompt":
        return scenario && this.scenarios ? this.scenarios.readPrompt(scenario.id, name) : null;
      case "scenario_skill":
        return (
          (scenario && this.scenarios ? this.scenarios.readSkill(scenario.id, name) : null) ??
          this.store.readSkill(name) ??
          this.readUserSkill(name)
        );
      case "global_skill":
        return this.store.readSkill(name) ?? this.readUserSkill(name);
      case "global_prompt":
      default:
        return this.store.readActivePrompt(name);
    }
  }

  mechanicalChecksFor(resolved: ResolvedEvalCandidate, scenario: Scenario | null): MechanicalCheckResult[] {
    return runMechanicalChecks({
      kind: resolved.kind,
      target: resolved.target,
      name: resolved.name,
      content: resolved.content,
      activeContent: this.activeContentForCandidate(resolved.target, resolved.name, scenario),
    });
  }

  private prepareSandbox(
    sandbox: string,
    task: EvalTask,
    candidate: ResolvedEvalCandidate | null,
    scenario: Scenario | null = null,
  ): void {
    mkdirSync(sandbox, { recursive: true });
    // Baseline: snapshot the live project's skill directory into the sandbox.
    const sandboxSkillsDir = path.join(sandbox, "skills");
    if (existsSync(this.store.skillsDir)) {
      cpSync(this.store.skillsDir, sandboxSkillsDir, { recursive: true });
    }
    if (candidate?.kind === "skill") {
      const candidateDir = path.join(sandboxSkillsDir, candidate.name);
      // A candidate usually only carries SKILL.md; keep the base skill's scripts/references so
      // relative paths in the skill instructions still work inside the sandbox.
      this.seedSkillDirectory(candidateDir, [
        scenario && this.scenarios ? path.join(this.scenarios.skillDir(scenario.id), candidate.name) : null,
        path.join(this.store.skillsDir, candidate.name),
        path.join(this.kernel.agentHome, "agent", "skills", candidate.name),
      ]);
      const file = path.join(candidateDir, "SKILL.md");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, candidate.content, "utf8");
    }
    if (task.files) {
      for (const [rel, content] of Object.entries(task.files)) {
        if (!isSafeRelativePath(rel)) throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的文件路径不合法：${rel}`);
        const file = path.join(sandbox, rel);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content, "utf8");
      }
    }
  }

  private buildTaskResult(
    runId: string,
    taskIndex: number,
    task: EvalTask,
    trajectory: KernelIsolatedRunResult,
    durationMs: number,
  ): EvalTaskResult {
    const graded = gradeTask(task, trajectory);
    const errorText =
      trajectory.stopReason !== "completed"
        ? `stopReason=${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}`
        : trajectory.error;
    const finalText = trajectory.finalText.trim();
    const traceRef = this.store.writeArtifact(runId, taskIndex, {
      runId,
      taskId: task.id,
      taskName: task.name,
      prompt: task.prompt,
      context: task.context,
      stopReason: trajectory.stopReason,
      error: trajectory.error,
      finalText: trajectory.finalText,
      toolCalls: trajectory.toolCalls,
      checks: graded.checks,
      score: graded.score,
      passed: graded.passed,
      vector: graded.vector,
      durationMs,
    });
    const captured = captureMcpReplay(trajectory.toolCalls);
    return {
      taskId: task.id,
      ...(task.name ? { taskName: task.name } : {}),
      score: graded.score,
      passed: graded.passed,
      checks: graded.checks,
      ...(finalText ? { finalText: finalText.length > 4000 ? `${finalText.slice(0, 4000)}…` : finalText } : {}),
      ...(trajectory.toolCalls.length > 0
        ? { toolCalls: trajectory.toolCalls.map((c) => `${c.name}${c.isError ? " (error)" : ""}`) }
        : {}),
      ...(errorText ? { error: errorText } : {}),
      durationMs,
      ...(task.rootCause ? { rootCause: task.rootCause } : {}),
      vector: graded.vector,
      ...(trajectory.replay ? { replay: trajectory.replay } : {}),
      traceRef,
      ...(captured.length > 0 ? { capturedMcpReplay: captured } : {}),
      ...(trajectory.usage ? { usage: trajectory.usage } : {}),
    };
  }

  private async executeSuiteRun(
    suite: EvalSuite,
    scenario: Scenario | null,
    candidate: ResolvedEvalCandidate | null,
    opts: {
      fixtureSetIds?: Record<string, string>;
      fixtureMode?: "recorded" | "baseline";
      mcpMock?: boolean;
      evolutionRunId?: string;
      candidateId?: string;
      signal?: AbortSignal;
      onProgress?: (done: number, total: number, taskId: string) => void;
    } = {},
  ): Promise<EvalRun> {
    const run: EvalRun = {
      id: genId("run"),
      suiteId: suite.id,
      suiteName: suite.name,
      ...(scenario ? { scenarioId: scenario.id } : {}),
      candidate: candidate ? { kind: candidate.kind, target: candidate.target, name: candidate.name } : null,
      candidateContent: candidate ? candidate.content : null,
      status: "running",
      startedAt: this.now(),
      suiteUpdatedAt: suite.updatedAt,
      results: [],
      ...(opts.mcpMock ? { mcpMock: true } : {}),
      ...(opts.evolutionRunId ? { evolutionRunId: opts.evolutionRunId } : {}),
      ...(opts.candidateId ? { candidateId: opts.candidateId } : {}),
    };
    this.store.saveRun(run);
    const runDir = path.join(this.store.sandboxDir, run.id);
    try {
      mkdirSync(runDir, { recursive: true });
      const promptAppend = this.buildPromptAppend(candidate && candidate.kind === "prompt" ? candidate : null, scenario);
      const modelRef = scenario ? this.resolveModel(scenario) : null;
      // A scenario's skill whitelist also admits the candidate skill so it can be evaluated before promotion.
      const scenarioSkills =
        scenario && scenario.skills !== null
          ? [...new Set([...scenario.skills, ...(candidate?.kind === "skill" ? [candidate.name] : [])])]
          : null;
      const scenarioSkillDir = scenario && this.scenarios ? this.scenarios.skillDir(scenario.id) : null;
      const fixtureSetIds: Record<string, string> = {};
      const sources = new Set<"session_recorded" | "baseline">();
      for (let index = 0; index < suite.tasks.length; index++) {
        if (opts.signal?.aborted) throw new Error("已取消");
        const task = suite.tasks[index]!;
        const taskDir = path.join(runDir, `task-${index + 1}`);
        const sandbox = path.join(taskDir, "workspace");
        const sessionsDir = path.join(taskDir, "sessions");
        const started = this.now();
        // Resolve MCP replay fixtures for this task (recorded selection or baseline mock).
        let fixtures: EvalMcpReplay[] | undefined;
        const explicitSetId = opts.fixtureSetIds?.[task.id];
        if (explicitSetId) {
          const set = this.store.getFixtureSet(explicitSetId);
          if (!set) throw new RuntimeError("NOT_FOUND", `MCP 回放夹具集不存在：${explicitSetId}`);
          fixtures = set.entries.length > 0 ? set.entries : undefined;
          if (fixtures) sources.add(set.source === "baseline" ? "baseline" : "session_recorded");
          fixtureSetIds[task.id] = set.id;
        } else if (opts.fixtureMode === "baseline") {
          // Baseline mock: if the baseline captured no MCP returns for this task, no MCP fixtures are replayed.
          fixtures = undefined;
        } else {
          if (candidate && task.mcpReplaySelection?.mode === "baseline_mock") {
            throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 选择了基线 MCP 回放（baseline_mock），请开启 MCP mock 后运行`);
          }
          fixtures = filterReplayEntries(task.mcpReplay, task.mcpReplaySelection?.includeCallIds);
          if (fixtures) sources.add("session_recorded");
        }
        let trajectory: KernelIsolatedRunResult;
        try {
          this.prepareSandbox(sandbox, task, candidate, scenario);
          const prompt = composeTaskPrompt(task);
          trajectory = await this.kernel.runIsolated({
            workspace: sandbox,
            sessionsDir,
            prompt,
            ...(promptAppend ? { promptAppend } : {}),
            ...(modelRef ? { model: modelRef } : {}),
            ...(scenario ? { scenarioSkills, scenarioSkillDir } : {}),
            ...(fixtures ? { mcpReplay: fixtures } : {}),
            ...(task.timeoutMs ? { timeoutMs: task.timeoutMs } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
        } catch (err) {
          if (opts.signal?.aborted) throw new Error("已取消");
          trajectory = {
            stopReason: "error",
            error: err instanceof Error ? err.message : String(err),
            finalText: "",
            toolCalls: [],
          };
        }
        if (opts.signal?.aborted) throw new Error("已取消");
        run.results.push(this.buildTaskResult(run.id, index, task, trajectory, this.now() - started));
        this.store.saveRun(run);
        opts.onProgress?.(index + 1, suite.tasks.length, task.id);
      }
      const total = run.results.length > 0 ? run.results.reduce((sum, r) => sum + r.score, 0) / run.results.length : 0;
      const score = round4(total);
      const passed =
        run.results.length === suite.tasks.length &&
        !run.results.some((r) => Boolean(r.error)) &&
        score >= (suite.passThreshold ?? 1);
      const editable = suite.tasks.filter((t) => t.rootCause !== "mcp");
      const scoreVector: Record<string, number> = {};
      for (const result of run.results) scoreVector[result.taskId] = result.score;
      const editableScores = editable.map((t) => scoreVector[t.id] ?? 0);
      const editableScore =
        editable.length > 0 ? round4(editableScores.reduce((sum, value) => sum + value, 0) / editableScores.length) : undefined;
      let replayAggregate: EvalReplayStats | undefined;
      for (const result of run.results) {
        if (!result.replay) continue;
        if (!replayAggregate) replayAggregate = { calls: 0, exact: 0, noArgs: 0, fallback: 0, misses: 0 };
        addReplayStats(replayAggregate, result.replay);
      }
      const capturedAll: EvalMcpReplay[] = [];
      for (const result of run.results) {
        if (result.capturedMcpReplay) capturedAll.push(...result.capturedMcpReplay);
      }
      run.score = score;
      run.passed = passed;
      run.scoreVector = scoreVector;
      if (editableScore !== undefined) run.editableScore = editableScore;
      run.blockedByMcp = suite.tasks.filter((t) => t.rootCause === "mcp").map((t) => t.id);
      if (replayAggregate) run.replay = replayAggregate;
      run.mcpReplaySource = sources.has("baseline") ? "baseline" : sources.has("session_recorded") ? "session_recorded" : "none";
      if (Object.keys(fixtureSetIds).length > 0) run.fixtureSetIds = fixtureSetIds;
      if (capturedAll.length > 0) run.capturedMcpReplay = capturedAll;
      let usageTotal = 0;
      let usageCount = 0;
      for (const result of run.results) {
        if (result.usage?.totalTokens !== undefined) {
          usageTotal += result.usage.totalTokens;
          usageCount += 1;
        }
      }
      if (usageCount > 0) run.usage = { totalTokens: usageTotal, avgTokensPerTask: Math.round(usageTotal / usageCount) };
      run.status = "completed";
      run.finishedAt = this.now();
    } catch (err) {
      run.status = "failed";
      run.error = err instanceof Error ? err.message : String(err);
      run.finishedAt = this.now();
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
    this.store.saveRun(run);
    return run;
  }

  /**
   * Run an evaluation suite. Baseline runs update the owning cycle's baseline by default;
   * internal baselines (candidate evaluation, reflection feedback) pass `"if-missing"` so they
   * only establish the first baseline, and post-promotion checks pass `"skip"`.
   */
  async runEval(
    input: CreateEvalRunInput,
    options: {
      baseline?: "update" | "if-missing" | "skip";
      signal?: AbortSignal;
      onProgress?: (done: number, total: number, message?: string) => void;
    } = {},
  ): Promise<EvalRun> {
    const suite = this.requireSuite(input.suiteId);
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const resolved = input.candidate ? resolveCandidateTarget(suite, input.candidate) : null;
    const baselineMode = options.baseline ?? "update";
    const taskCount = suite.tasks.length;
    const signalOpt = options.signal ? { signal: options.signal } : {};
    if (input.mcpMock && resolved) {
      // MCP mock: run baseline first, capture its MCP returns, then replay them for the candidate.
      const total = taskCount * 2;
      const baseline = await this.executeSuiteRun(suite, scenario, null, {
        fixtureMode: "recorded",
        ...signalOpt,
        ...(options.onProgress
          ? { onProgress: (done: number, _total: number, taskId: string) => options.onProgress?.(done, total, `基线任务 ${taskId}`) }
          : {}),
      });
      if (baseline.status !== "completed") {
        throw new RuntimeError("INVALID_STATE", `基线运行失败：${baseline.error ?? baseline.status}`);
      }
      const sets = this.captureBaselineFixtures(baseline, suite);
      const fixtureMap: Record<string, string> = {};
      for (const set of sets) {
        if (set.taskId) fixtureMap[set.taskId] = set.id;
      }
      return this.executeSuiteRun(suite, scenario, resolved, {
        fixtureMode: "baseline",
        fixtureSetIds: fixtureMap,
        mcpMock: true,
        ...signalOpt,
        ...(options.onProgress
          ? {
              onProgress: (done: number, _total: number, taskId: string) =>
                options.onProgress?.(taskCount + done, total, `候选任务 ${taskId}`),
            }
          : {}),
      });
    }
    const run = await this.executeSuiteRun(suite, scenario, resolved, {
      ...(input.mcpMock ? { mcpMock: true } : {}),
      ...signalOpt,
      ...(options.onProgress
        ? { onProgress: (done: number, _total: number, taskId: string) => options.onProgress?.(done, taskCount, `任务 ${taskId}`) }
        : {}),
    });
    if (input.mcpMock && !resolved && run.status === "completed") {
      this.captureBaselineFixtures(run, suite);
    }
    if (!resolved && baselineMode !== "skip") this.recordBaselineRun(suite, run, baselineMode);
    return run;
  }

  // -------------------------------------------------------------------------
  // MCP replay fixtures & MCP mock (Phase 1)
  // -------------------------------------------------------------------------

  private captureBaselineFixtures(baselineRun: EvalRun, suite: EvalSuite, evolutionRunId?: string): McpFixtureSet[] {
    const out: McpFixtureSet[] = [];
    const now = this.now();
    for (const result of baselineRun.results) {
      if (!result.capturedMcpReplay || result.capturedMcpReplay.length === 0) continue;
      const task = suite.tasks.find((t) => t.id === result.taskId);
      const set: McpFixtureSet = {
        id: genId("fix"),
        source: "baseline",
        scenarioId: suite.scenarioId ?? null,
        ...(task?.source?.sessionId ? { sessionId: task.source.sessionId } : {}),
        taskId: result.taskId,
        ...(evolutionRunId ? { evolutionRunId } : {}),
        createdAt: now,
        entries: result.capturedMcpReplay,
        selection: { confirmed: true, confirmedAt: now },
      };
      this.store.saveFixtureSet(set);
      out.push(set);
    }
    return out;
  }

  /** Capture baseline MCP returns (from an existing baseline run) into baseline fixture sets. */
  captureBaselineMockFixtures(baselineRunId: string): McpFixtureSet[] {
    const run = this.getRun(baselineRunId);
    if (run.candidate) throw new RuntimeError("INVALID_COMMAND", "只有基线运行可以捕获 MCP mock 夹具");
    const suite = this.requireSuite(run.suiteId);
    return this.captureBaselineFixtures(run, suite);
  }

  /**
   * Human selection before rerun: pick which recorded MCP calls (callIds) to replay from the source
   * session, persist a confirmed `session_recorded` fixture set and record the selection on the task.
   */
  confirmRecordedMcpReplay(suiteId: string, taskId: string, includeCallIds?: string[]): McpFixtureSet {
    const suite = this.requireSuite(suiteId);
    const task = suite.tasks.find((t) => t.id === taskId);
    if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
    const entries = task.mcpReplay ?? [];
    if (entries.length === 0) throw new RuntimeError("INVALID_COMMAND", `任务 ${taskId} 没有录制的 MCP 内容可回放`);
    let filtered = entries;
    let include: string[] | undefined;
    if (includeCallIds) {
      const known = new Set(entries.map((entry) => entry.callId).filter((id): id is string => Boolean(id)));
      const unknown = includeCallIds.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new RuntimeError("INVALID_COMMAND", `未找到录制的 MCP 调用：${unknown.join(", ")}`);
      }
      const wanted = new Set(includeCallIds);
      filtered = entries.filter((entry) => entry.callId !== undefined && wanted.has(entry.callId));
      include = [...new Set(includeCallIds)];
    }
    if (filtered.length === 0) throw new RuntimeError("INVALID_COMMAND", "至少选择一条 MCP 回放内容");
    const now = this.now();
    const set: McpFixtureSet = {
      id: genId("fix"),
      source: "session_recorded",
      scenarioId: suite.scenarioId ?? null,
      ...(task.source?.sessionId ? { sessionId: task.source.sessionId } : {}),
      taskId,
      createdAt: now,
      entries: filtered,
      selection: { ...(include ? { includeCallIds: include } : {}), confirmed: true, confirmedAt: now },
    };
    this.store.saveFixtureSet(set);
    const nextSuite: EvalSuite = {
      ...suite,
      tasks: suite.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              mcpReplaySelection: {
                mode: "recorded",
                ...(include ? { includeCallIds: include } : {}),
                confirmed: true,
                confirmedAt: now,
              },
            }
          : t,
      ),
      updatedAt: this.nextRevision(suite.updatedAt),
    };
    this.store.saveSuite(nextSuite);
    return set;
  }

  listFixtureSets(): McpFixtureSet[] {
    return this.store.listFixtureSets();
  }

  getFixtureSet(id: string): McpFixtureSet {
    const set = this.store.getFixtureSet(id);
    if (!set) throw new RuntimeError("NOT_FOUND", `MCP 回放夹具集不存在：${id}`);
    return set;
  }

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------

  listProposals(): EvalProposal[] {
    return this.store.listProposals();
  }

  private requireProposal(id: string): EvalProposal {
    const proposal = this.store.getProposal(id);
    if (!proposal) throw new RuntimeError("NOT_FOUND", `提案不存在：${id}`);
    return proposal;
  }

  getProposal(id: string): EvalProposal {
    return this.requireProposal(id);
  }

  createProposal(input: CreateEvalProposalInput): EvalProposal {
    const suite = this.requireSuite(input.suiteId);
    this.assertSuiteCycleActive(suite.id, "创建候选");
    const resolved = resolveCandidateTarget(suite, {
      kind: input.kind,
      ...(input.target ? { target: input.target } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      content: input.content,
    });
    const now = this.now();
    const proposal: EvalProposal = {
      id: genId("prop"),
      kind: resolved.kind,
      target: resolved.target,
      name: resolved.name,
      content: resolved.content,
      ...(input.rationale ? { rationale: input.rationale } : {}),
      suiteId: input.suiteId,
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
      ...(suite.scenarioId ? { scenarioId: suite.scenarioId } : {}),
      ...(input.origin ? { origin: { ...input.origin } } : {}),
      status: "draft",
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveProposal(proposal);
    const origin = proposal.origin;
    let message = `手动新建候选提案：${proposal.kind}/${proposal.name}`;
    let actor: EvalCycleEventActor = "user";
    if (origin?.evolutionRunId) {
      message = `演化候选物化为提案：${proposal.kind}/${proposal.name}`;
      actor = "system";
    } else if (origin?.analysisId) {
      message = `反思生成候选提案：${proposal.kind}/${proposal.name}`;
      actor = "model";
    }
    this.attachProposalToCycle(proposal, { kind: "candidate.created", actor, message });
    return proposal;
  }

  updateProposal(id: string, input: UpdateEvalProposalInput): EvalProposal {
    const existing = this.requireProposal(id);
    if (existing.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不可修改");
    if (existing.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不可修改");
    const next: EvalProposal = { ...existing };
    const suiteId = input.suiteId ?? existing.suiteId;
    this.assertSuiteCycleActive(existing.suiteId, "修改提案");
    const suite = this.requireSuite(suiteId);
    this.assertSuiteCycleActive(suiteId, "修改提案");
    const content = input.content ?? existing.content;
    const requestedTarget = input.target ?? existing.target;
    const requestedName = input.name ?? existing.name;
    const resolved = resolveCandidateTarget(suite, {
      kind: existing.kind,
      ...(requestedTarget ? { target: requestedTarget } : {}),
      ...(requestedName !== undefined ? { name: requestedName } : {}),
      content,
    });
    next.name = resolved.name;
    next.target = resolved.target;
    if (input.content !== undefined) next.content = input.content;
    next.suiteId = suiteId;
    if (suite.scenarioId) next.scenarioId = suite.scenarioId;
    else delete next.scenarioId;
    if (input.rationale !== undefined) {
      if (input.rationale) next.rationale = input.rationale;
      else delete next.rationale;
    }
    // Any edit invalidates the previous evaluation; the proposal must be re-evaluated.
    next.status = "draft";
    delete next.baselineRunId;
    delete next.evalRunId;
    delete next.baselineScore;
    delete next.evalScore;
    delete next.gatePassed;
    delete next.gateReasons;
    delete next.mechanicalChecks;
    delete next.evaluatedAt;
    next.updatedAt = this.now();
    this.store.saveProposal(next);
    // Editing invalidates any previous evaluation; recompute the owning cycle's status/timeline.
    const cycleId = existing.cycleId ?? this.store.getSuite(existing.suiteId)?.cycleId;
    if (cycleId && this.store.getCycle(cycleId)) {
      this.attachProposalToCycle(next, {
        kind: "proposal.updated",
        actor: "user",
        message: `编辑候选提案：${next.kind}/${next.name}（需重新评测）`,
      });
    }
    return next;
  }

  async evaluateProposal(
    id: string,
    input: EvaluateProposalInput = {},
    opts: { signal?: AbortSignal; onProgress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvalProposal> {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不能重复评测");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不能评测");
    const suiteId = input.suiteId ?? proposal.suiteId;
    const suite = this.requireSuite(suiteId);
    this.assertSuiteCycleActive(suiteId, "评测提案");
    const resolved = resolveCandidateTarget(suite, {
      kind: proposal.kind,
      ...(proposal.target ? { target: proposal.target } : {}),
      name: proposal.name,
      content: proposal.content,
    });
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const mechanicalChecks = this.mechanicalChecksFor(resolved, scenario);
    const blocking = blockingMechanicalFailures(mechanicalChecks);
    if (blocking.length > 0) {
      // Blocking mechanical failures never consume evaluation runs (design §4.4).
      const now = this.now();
      const rejected: EvalProposal = {
        ...proposal,
        target: resolved.target,
        name: resolved.name,
        suiteId,
        status: "checks_failed",
        gatePassed: false,
        gateReasons: [`机械检查未通过：${formatMechanicalFailures(blocking)}`],
        mechanicalChecks,
        evaluatedAt: now,
        updatedAt: now,
      };
      delete rejected.baselineRunId;
      delete rejected.evalRunId;
      delete rejected.baselineScore;
      delete rejected.evalScore;
      if (suite.scenarioId) rejected.scenarioId = suite.scenarioId;
      else delete rejected.scenarioId;
      this.store.saveProposal(rejected);
      this.attachProposalToCycle(rejected, {
        kind: "candidate.rejected_by_checks",
        actor: "system",
        message: `候选 ${rejected.kind}/${rejected.name} 未通过机械检查：${formatMechanicalFailures(blocking)}`,
      });
      return rejected;
    }
    if (opts.signal?.aborted) throw new Error("已取消");
    const taskCount = suite.tasks.length;
    const total = taskCount * 2;
    const signalOpt = opts.signal ? { signal: opts.signal } : {};
    const progress = opts.onProgress;
    let baselineRun: EvalRun;
    let candidateRun: EvalRun;
    if (input.mcpMock) {
      baselineRun = await this.executeSuiteRun(suite, scenario, null, {
        fixtureMode: "recorded",
        mcpMock: true,
        ...signalOpt,
        ...(progress
          ? { onProgress: (done: number, _total: number, taskId: string) => progress(done, total, `基线任务 ${taskId}`) }
          : {}),
      });
      if (opts.signal?.aborted || baselineRun.error === "已取消") throw new Error("已取消");
      const sets = this.captureBaselineFixtures(baselineRun, suite);
      const fixtureMap: Record<string, string> = {};
      for (const set of sets) {
        if (set.taskId) fixtureMap[set.taskId] = set.id;
      }
      candidateRun = await this.executeSuiteRun(suite, scenario, resolved, {
        fixtureMode: "baseline",
        fixtureSetIds: fixtureMap,
        mcpMock: true,
        ...signalOpt,
        ...(progress
          ? {
              onProgress: (done: number, _total: number, taskId: string) =>
                progress(taskCount + done, total, `候选任务 ${taskId}`),
            }
          : {}),
      });
      if (opts.signal?.aborted || candidateRun.error === "已取消") throw new Error("已取消");
      this.recordBaselineRun(suite, baselineRun, "if-missing");
    } else {
      // Reuse the cycle's locked baseline when it was captured at the current suite revision so
      // baseline, gate reasons, report deltas and approval all reference the exact same run.
      const cycle = this.cycleForSuite(suite.id);
      const lockedBaseline = cycle?.baselineRunId ? this.store.getRun(cycle.baselineRunId) : null;
      const canReuseLocked = Boolean(
        cycle &&
          lockedBaseline &&
          !lockedBaseline.mcpMock &&
          this.isSuiteRevisionFresh(lockedBaseline, suite),
      );
      if (canReuseLocked && lockedBaseline) {
        baselineRun = lockedBaseline;
        progress?.(taskCount, total, "复用循环锁定基线");
      } else {
        baselineRun = await this.executeSuiteRun(suite, scenario, null, {
          ...signalOpt,
          ...(progress
            ? { onProgress: (done: number, _total: number, taskId: string) => progress(done, total, `基线任务 ${taskId}`) }
            : {}),
        });
        if (opts.signal?.aborted || baselineRun.error === "已取消") throw new Error("已取消");
        this.recordBaselineRun(suite, baselineRun, cycle?.baselineRunId ? "update" : "if-missing");
      }
      candidateRun = await this.executeSuiteRun(suite, scenario, resolved, {
        ...signalOpt,
        ...(progress
          ? {
              onProgress: (done: number, _total: number, taskId: string) =>
                progress(taskCount + done, total, `候选任务 ${taskId}`),
            }
          : {}),
      });
      if (opts.signal?.aborted || candidateRun.error === "已取消") throw new Error("已取消");
    }
    progress?.(total, total, "评测完成");
    const baselineScore = baselineRun.score ?? 0;
    const evalScore = candidateRun.score ?? 0;
    const gate = evaluateGate(baselineRun, candidateRun, suite);
    const gatePassed = gate.passed;
    const now = this.now();
    const updated: EvalProposal = {
      ...proposal,
      target: resolved.target,
      name: resolved.name,
      suiteId,
      status: gatePassed ? "passed" : "failed",
      baselineRunId: baselineRun.id,
      evalRunId: candidateRun.id,
      baselineScore,
      evalScore,
      gatePassed,
      ...(gate.reasons.length > 0 ? { gateReasons: gate.reasons } : {}),
      mechanicalChecks,
      evaluatedAt: now,
      updatedAt: now,
    };
    if (suite.scenarioId) updated.scenarioId = suite.scenarioId;
    else delete updated.scenarioId;
    this.store.saveProposal(updated);
    this.attachProposalToCycle(updated, {
      kind: "proposal.evaluated",
      actor: "system",
      message: `候选 ${updated.kind}/${updated.name} 评测：基线 ${baselineScore.toFixed(2)} → 候选 ${evalScore.toFixed(2)}，门禁${gatePassed ? "通过" : "未通过"}${gate.reasons.length > 0 && !gatePassed ? `（${gate.reasons.join("；")}）` : ""}`,
    });
    return updated;
  }

  private tryGitPromote(absPath: string, message: string): { commit?: string; error?: string } {
    const workspace = this.kernel.workspace;
    const rel = path.relative(workspace, absPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return {};
    if (!existsSync(path.join(workspace, ".git"))) return {};
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "reprise-lab",
      GIT_AUTHOR_EMAIL: "reprise-lab@localhost",
      GIT_COMMITTER_NAME: "reprise-lab",
      GIT_COMMITTER_EMAIL: "reprise-lab@localhost",
    };
    try {
      execFileSync("git", ["add", "--", rel], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      execFileSync("git", ["commit", "-m", message, "--", rel], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, env, encoding: "utf8" }).trim();
      return sha ? { commit: sha } : {};
    } catch (err) {
      const text = errorText(err);
      if (/nothing to commit|no changes added/i.test(text)) return {};
      return { error: text };
    }
  }

  async approveProposal(id: string): Promise<EvalProposal> {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "提案已晋升");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "提案已驳回，不能晋升");
    if (proposal.status !== "passed" || proposal.gatePassed !== true || !proposal.evalRunId) {
      throw new RuntimeError("INVALID_STATE", "提案未通过评测门禁，不能晋升（请先评测通过）");
    }
    const run = this.store.getRun(proposal.evalRunId);
    const suite = this.requireSuite(proposal.suiteId);
    this.assertSuiteCycleActive(suite.id, "批准晋升");
    const hasMcpBlocked = suite.tasks.some((t) => t.rootCause === "mcp");
    if (!run || run.status !== "completed" || (!hasMcpBlocked && run.passed !== true)) {
      throw new RuntimeError("INVALID_STATE", "评测记录未通过门禁，不能晋升");
    }
    const resolved = resolveCandidateTarget(suite, {
      kind: proposal.kind,
      ...(proposal.target ? { target: proposal.target } : {}),
      name: proposal.name,
      content: proposal.content,
    });
    const runTarget = run.candidate ? run.candidate.target ?? inferCandidateTarget(suite, run.candidate.kind) : undefined;
    if (
      !run.candidate ||
      run.candidate.kind !== resolved.kind ||
      run.candidate.name !== resolved.name ||
      runTarget !== resolved.target ||
      run.candidateContent !== proposal.content
    ) {
      throw new RuntimeError("INVALID_STATE", "评测记录与当前提案内容不一致，请重新评测");
    }
    const baselineRun = proposal.baselineRunId ? this.store.getRun(proposal.baselineRunId) : null;
    if (baselineRun) {
      const gate = evaluateGate(baselineRun, run, suite);
      if (!gate.passed) {
        throw new RuntimeError("INVALID_STATE", `评测记录未通过门禁，不能晋升：${gate.reasons.join("；") || "未通过"}`);
      }
    } else if (proposal.baselineScore !== undefined && (run.score ?? 0) < proposal.baselineScore) {
      throw new RuntimeError("INVALID_STATE", "候选分数低于基线分数，不能晋升");
    }

    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const mechanical = this.mechanicalChecksFor(resolved, scenario);
    const mechanicalFailures = blockingMechanicalFailures(mechanical);
    if (mechanicalFailures.length > 0) {
      throw new RuntimeError(
        "INVALID_STATE",
        `机械检查未通过，不能晋升：${formatMechanicalFailures(mechanicalFailures)}`,
      );
    }
    let promotedPath: string;
    let previousContent: string | null = null;
    let gitCommit: string | undefined;
    let gitError: string | undefined;

    if (resolved.target === "scenario_system_prompt") {
      if (!scenario || !this.scenarios) throw new RuntimeError("NOT_FOUND", "场景不存在，无法晋升 systemPrompt");
      previousContent = scenario.systemPrompt;
      this.scenarios.update(scenario.id, {
        id: scenario.id,
        name: scenario.name,
        description: scenario.description,
        model: scenario.model,
        mcpServers: scenario.mcpServers,
        skills: scenario.skills,
        permissions: scenario.permissions,
        systemPrompt: resolved.content,
      });
      promotedPath = `${path.join(this.kernel.agentHome, "scenarios", scenario.id, "scenario.json")}#systemPrompt`;
      if (this.refreshScenarioSessions) await this.refreshScenarioSessions(scenario.id);
    } else if (resolved.target === "scenario_skill") {
      if (!scenario || !this.scenarios) throw new RuntimeError("NOT_FOUND", "场景不存在，无法晋升技能");
      previousContent = this.scenarios.readSkill(scenario.id, resolved.name);
      // When a scenario overrides a project/user-level skill, carry its scripts/references along.
      this.seedSkillDirectory(path.join(this.scenarios.skillDir(scenario.id), resolved.name), [
        path.join(this.store.skillsDir, resolved.name),
        path.join(this.kernel.agentHome, "agent", "skills", resolved.name),
      ]);
      promotedPath = this.scenarios.writeSkill(scenario.id, resolved.name, resolved.content);
      let whitelistChanged = false;
      if (scenario.skills !== null && !scenario.skills.includes(resolved.name)) {
        // A promoted skill must be visible in a whitelist-restricted scenario.
        this.scenarios.update(scenario.id, {
          id: scenario.id,
          name: scenario.name,
          description: scenario.description,
          model: scenario.model,
          mcpServers: scenario.mcpServers,
          skills: [...scenario.skills, resolved.name],
          permissions: scenario.permissions,
          systemPrompt: scenario.systemPrompt,
        });
        whitelistChanged = true;
      }
      if (whitelistChanged && this.refreshScenarioSessions) await this.refreshScenarioSessions(scenario.id);
      else await this.reloadLiveSessions();
    } else if (resolved.target === "scenario_prompt") {
      if (!scenario || !this.scenarios) throw new RuntimeError("NOT_FOUND", "场景不存在，无法晋升提示词");
      previousContent = this.scenarios.readPrompt(scenario.id, resolved.name);
      promotedPath = this.scenarios.writePrompt(scenario.id, resolved.name, resolved.content);
    } else if (resolved.target === "global_skill") {
      previousContent = this.store.readSkill(resolved.name);
      this.seedSkillDirectory(path.join(this.store.skillsDir, resolved.name), [
        path.join(this.kernel.agentHome, "agent", "skills", resolved.name),
      ]);
      promotedPath = this.store.writeSkill(resolved.name, resolved.content);
      const git = this.tryGitPromote(promotedPath, `promote(skill): ${resolved.name} (${proposal.id})`);
      if (git.commit) gitCommit = git.commit;
      if (git.error) gitError = git.error;
      await this.reloadLiveSessions();
    } else {
      previousContent = this.store.readActivePrompt(resolved.name);
      promotedPath = this.store.writeActivePrompt(resolved.name, resolved.content);
    }
    const updated: EvalProposal = {
      ...proposal,
      target: resolved.target,
      name: resolved.name,
      status: "promoted",
      promotedAt: this.now(),
      promotedPath,
      previousContent,
      updatedAt: this.now(),
      ...(gitCommit ? { gitCommit } : {}),
      ...(gitError ? { gitError } : {}),
    };
    this.store.saveProposal(updated);
    this.attachProposalToCycle(updated, {
      kind: "proposal.promoted",
      actor: "user",
      message: `批准晋升 ${updated.kind}/${updated.name} → ${promotedPath}`,
    });
    return updated;
  }

  rejectProposal(id: string, input: RejectProposalInput = {}): EvalProposal {
    const proposal = this.requireProposal(id);
    this.assertSuiteCycleActive(proposal.suiteId, "驳回提案");
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "提案已晋升，不能驳回");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "提案已驳回");
    const reason = input.reason?.trim();
    const updated: EvalProposal = {
      ...proposal,
      status: "rejected",
      ...(reason ? { rejectReason: reason } : {}),
      updatedAt: this.now(),
    };
    this.store.saveProposal(updated);
    this.attachProposalToCycle(updated, {
      kind: "proposal.rejected",
      actor: "user",
      message: `驳回候选 ${updated.kind}/${updated.name}${reason ? `：${reason}` : ""}`,
    });
    return updated;
  }

  // -------------------------------------------------------------------------
  // Chain analysis + single-candidate reflection (Phase 2)
  // -------------------------------------------------------------------------

  listDiagnoses(): EvalDiagnosis[] {
    return this.store.listDiagnoses();
  }

  private requireDiagnosis(id: string): EvalDiagnosis {
    const diagnosis = this.store.getDiagnosis(id);
    if (!diagnosis) throw new RuntimeError("NOT_FOUND", `诊断不存在：${id}`);
    return diagnosis;
  }

  getDiagnosis(id: string): EvalDiagnosis {
    return this.requireDiagnosis(id);
  }

  /** Delete one persisted diagnosis. Related suites / proposals / evolutions are kept; cycles drop the diagnosis link. */
  deleteDiagnosis(id: string): void {
    this.requireDiagnosis(id);
    if (!this.store.deleteDiagnosis(id)) throw new RuntimeError("NOT_FOUND", `诊断不存在：${id}`);
    for (const cycle of this.store.listCycles()) {
      if (cycle.diagnosisId !== id) continue;
      const next: EvalCycle = { ...cycle, updatedAt: this.now() };
      delete next.diagnosisId;
      this.store.saveCycle(next);
    }
  }

  /** One-off isolated model call used by analysis / reflection; never touches live sessions or MCP. */
  private async completeModelText(
    modelRef: string | null,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<string> {
    const scratch = path.join(this.store.sandboxDir, `analysis-${crypto.randomBytes(4).toString("hex")}`);
    const sandbox = path.join(scratch, "workspace");
    const sessionsDir = path.join(scratch, "sessions");
    try {
      const result = await this.kernel.runIsolated({
        workspace: sandbox,
        sessionsDir,
        prompt: userPrompt,
        promptAppend: systemPrompt,
        ...(modelRef ? { model: modelRef } : {}),
        timeoutMs,
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted || (result.stopReason === "aborted" && signal)) {
        throw new Error("已取消");
      }
      if (result.stopReason !== "completed" || result.error) {
        throw new RuntimeError(
          "KERNEL_ERROR",
          `模型调用失败：${result.stopReason}${result.error ? `：${result.error}` : ""}`,
        );
      }
      return result.finalText ?? "";
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Analyze a selected slice of a recorded scenario session with the configured analysis model.
   * Produces a persisted structured diagnosis, MCP advice drafts and unconfirmed target task drafts.
   */
  async analyzeSession(params: {
    input: CreateEvalDiagnosisInput;
    scenario: Scenario;
    entries: SessionEntryView[];
    sessionId: string;
    signal?: AbortSignal;
  }): Promise<EvalDiagnosis> {
    const { input, scenario, entries, sessionId, signal } = params;
    if (input.turnRange && input.timeRange) {
      throw new RuntimeError("INVALID_COMMAND", "不能同时指定轮次范围与时间段");
    }
    const now = this.now();
    const extractOptions = {
      sessionId,
      split: "target" as const,
      autoChecks: "none" as const,
      ...(input.checks && input.checks.length > 0 ? { checks: input.checks } : {}),
      ...(input.turnRange
        ? { turnRange: input.turnRange }
        : input.timeRange
          ? { timeRange: input.timeRange }
          : { includeAllTurns: true }),
      now,
    };
    const selectedTasks = extractEvalTasksFromSession(entries, extractOptions);
    if (selectedTasks.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "会话中没有可用的用户消息，无法进行链路分析");
    }
    const prompts = [...this.scenarioPrompts(scenario.id), ...this.store.listActivePrompts()];
    const systemPrompt = buildAnalysisSystemPrompt();
    const userPrompt = buildAnalysisUserPrompt({
      scenario,
      prompts,
      entries,
      sessionId,
      ...(input.problemNote?.trim() ? { problemNote: input.problemNote.trim() } : {}),
    });
    const modelRef = this.resolveAnalysisModel(scenario);
    const text = await this.completeModelText(modelRef, systemPrompt, userPrompt, 180_000, signal);
    if (signal?.aborted) throw new Error("已取消");
    const parsed = parseAnalysisResponse(text);
    const diagnosisId = genId("diag");
    const findings: EvalDiagnosisFinding[] = parsed.findings.map((item, index) => ({
      id: `f${index + 1}`,
      ...item.finding,
    }));
    const adviceIds: string[] = [];
    parsed.findings.forEach((item, index) => {
      const finding = findings[index]!;
      const wantsAdvice = finding.category === "mcp" || (finding.category === "mixed" && item.advice !== undefined);
      if (!wantsAdvice) return;
      const advice = item.advice ?? {};
      const layer: EvalAdviceLayer = advice.layer ?? "tool";
      const suggestion = (advice.suggestion ?? finding.suggestion ?? finding.rootCause).trim() || finding.rootCause;
      const entryIds = finding.evidence
        .map((e) => e.entryId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      const created = this.advice.create({
        scenarioId: scenario.id,
        source: {
          sessionId,
          ...(entryIds.length > 0 ? { entryIds } : {}),
          analysisId: diagnosisId,
          findingId: finding.id,
        },
        layer,
        ...(advice.server ? { server: advice.server } : {}),
        ...(advice.tool ? { tool: advice.tool } : {}),
        category: (advice.category ?? (finding.category === "mcp" ? "mcp_issue" : "mixed_mcp_issue")).slice(0, 80),
        finding: finding.rootCause.slice(0, 4000),
        suggestion: suggestion.slice(0, 4000),
        ...(advice.configPatch !== undefined ? { configPatch: advice.configPatch } : {}),
        evidence: finding.evidence.map((e) => ({
          sessionId,
          ...(e.entryId ? { entryId: e.entryId } : {}),
          excerpt: e.excerpt,
        })),
        confidence: finding.confidence,
      });
      adviceIds.push(created.id);
    });
    const taskDrafts = buildDiagnosisTaskDrafts(selectedTasks, findings, diagnosisId, sessionId, now);
    const entryIds = selectAnalysisEntryIds(
      entries,
      input.turnRange || input.timeRange
        ? {
            ...(input.turnRange ? { turnRange: input.turnRange } : {}),
            ...(input.timeRange ? { timeRange: input.timeRange } : {}),
          }
        : undefined,
    );
    const diagnosis: EvalDiagnosis = {
      id: diagnosisId,
      scenarioId: scenario.id,
      source: {
        sessionId,
        ...(input.turnRange ? { turnRange: input.turnRange } : {}),
        ...(input.timeRange ? { timeRange: input.timeRange } : {}),
        ...(entryIds.length > 0 ? { entryIds } : {}),
        ...(input.problemNote?.trim() ? { problemNote: input.problemNote.trim() } : {}),
      },
      ...(modelRef ? { model: modelRef } : {}),
      summary: parsed.summary,
      findings,
      ...(taskDrafts.length > 0 ? { taskDrafts } : {}),
      ...(adviceIds.length > 0 ? { adviceIds } : {}),
      createdAt: now,
    };
    this.store.saveDiagnosis(diagnosis);
    return diagnosis;
  }

  createSuiteFromDiagnosis(diagnosisId: string, input: CreateEvalSuiteFromDiagnosisInput): EvalSuite {
    const diagnosis = this.requireDiagnosis(diagnosisId);
    if (!diagnosis.taskDrafts || diagnosis.taskDrafts.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "该诊断没有可用的任务草稿（仅 MCP 或不可改进发现时不会生成任务草稿）");
    }
    const description =
      input.description?.trim() ||
      `来自链路诊断 ${diagnosis.id}（场景 ${diagnosis.scenarioId}）：${diagnosis.summary.slice(0, 300)}`;
    return this.createSuite({
      id: input.suiteId,
      name: input.name,
      description,
      ...(input.passThreshold !== undefined ? { passThreshold: input.passThreshold } : {}),
      scenarioId: diagnosis.scenarioId,
      tasks: diagnosis.taskDrafts,
    });
  }

  /**
   * Single-candidate reflection loop (Phase 2, non-iterative): run baseline on the suite for feedback,
   * ask the analysis model for one candidate edit, materialize a proposal draft (origin.analysisId),
   * then evaluate it on target + regression + holdout through the normal gate.
   */
  async generateCandidateFromDiagnosis(
    diagnosisId: string,
    input: GenerateEvalCandidateInput,
    opts: { signal?: AbortSignal; onProgress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvalProposal> {
    const diagnosis = this.requireDiagnosis(diagnosisId);
    const suite = this.requireSuite(input.suiteId);
    if (!suite.scenarioId || suite.scenarioId !== diagnosis.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "候选生成需要绑定到诊断对应场景的任务集");
    }
    const scenario = this.requireScenario(suite.scenarioId);
    const signalOpt = opts.signal ? { signal: opts.signal } : {};
    const setStage = (phase: EvalDiagnosisStage["phase"], message: string, done = 0) => {
      this.store.saveDiagnosis({ ...diagnosis, generationStage: { phase, message, updatedAt: this.now() } });
      opts.onProgress?.(done, 3, message);
    };
    try {
      if (opts.signal?.aborted) throw new Error("已取消");
      setStage("baseline", "运行基线获取失败反馈（隔离评测中）", 0);
      const baselineRun = await this.runEval({ suiteId: suite.id }, { baseline: "if-missing", ...signalOpt });
      if (opts.signal?.aborted || baselineRun.error === "已取消") throw new Error("已取消");
      if (baselineRun.status !== "completed") {
        throw new RuntimeError("INVALID_STATE", `基线运行失败：${baselineRun.error ?? baselineRun.status}`);
      }
      opts.onProgress?.(1, 3, "基线运行完成");
      setStage("reflection", "反思模型生成候选（模型调用中）", 1);
      const systemPrompt = buildReflectionSystemPrompt();
      const userPrompt = buildReflectionUserPrompt({
        diagnosis,
        suite,
        baselineRun,
        scenario,
        scenarioPrompts: this.scenarioPrompts(scenario.id),
        globalPrompts: this.store.listActivePrompts(),
      });
      const text = await this.completeModelText(
        this.resolveAnalysisModel(scenario),
        systemPrompt,
        userPrompt,
        180_000,
        opts.signal,
      );
      if (opts.signal?.aborted) throw new Error("已取消");
      const draft = parseReflectionResponse(text);
      const resolvedDraft = resolveCandidateTarget(suite, draft);
      const blocking = blockingMechanicalFailures(this.mechanicalChecksFor(resolvedDraft, scenario));
      if (blocking.length > 0) {
        const cycle = this.cycleForSuite(suite.id);
        if (cycle) {
          this.updateCycle(cycle.id, {}, {
            kind: "candidate.rejected_by_checks",
            actor: "system",
            message: `候选未通过机械检查：${formatMechanicalFailures(blocking)}`,
            ref: { type: "eval_suite", id: suite.id },
          });
        }
        throw new RuntimeError("INVALID_COMMAND", `机械检查未通过：${formatMechanicalFailures(blocking)}`);
      }
      const proposal = this.createProposal({
        kind: draft.kind,
        ...(draft.target ? { target: draft.target } : {}),
        ...(draft.name !== undefined ? { name: draft.name } : {}),
        content: draft.content,
        suiteId: suite.id,
        ...(draft.rationale ? { rationale: draft.rationale } : {}),
        origin: { analysisId: diagnosis.id },
      });
      setStage("evaluation", "评测候选（基线 + 候选对比，隔离评测中）", 2);
      const evaluated = await this.evaluateProposal(proposal.id, {}, {
        ...signalOpt,
        ...(opts.onProgress
          ? { onProgress: (done: number, total: number) => opts.onProgress?.(2, 3, `评测候选 ${done}/${total}`) }
          : {}),
      });
      opts.onProgress?.(3, 3, "候选评测完成");
      return evaluated;
    } finally {
      const latest = this.store.getDiagnosis(diagnosisId);
      if (latest?.generationStage) {
        const cleared: EvalDiagnosis = { ...latest };
        delete cleared.generationStage;
        this.store.saveDiagnosis(cleared);
      }
    }
  }

  // -------------------------------------------------------------------------
  // GEPA evolution (Phase 3)
  // -------------------------------------------------------------------------

  listEvolutions(): EvolutionRun[] {
    return this.store.listEvolutions();
  }

  private requireEvolution(id: string): EvolutionRun {
    const evolution = this.store.getEvolution(id);
    if (!evolution) throw new RuntimeError("NOT_FOUND", `演化运行不存在：${id}`);
    return evolution;
  }

  getEvolution(id: string): EvolutionRun {
    return this.requireEvolution(id);
  }

  private prepareEvolution(input: CreateEvolutionRunInput): {
    suite: EvalSuite;
    scenario: Scenario | null;
    diagnosis: EvalDiagnosis | null;
    seeds?: EvolutionSeedCandidate[];
  } {
    if (!input.analysisId && (!input.seeds || input.seeds.length === 0)) {
      throw new RuntimeError("INVALID_COMMAND", "演化需要 analysisId 或至少一个种子候选（seeds）");
    }
    const suite = this.requireSuite(input.suiteId);
    this.assertSuiteCycleActive(suite.id, "启动演化");
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    let diagnosis: EvalDiagnosis | null = null;
    if (input.analysisId) {
      diagnosis = this.requireDiagnosis(input.analysisId);
      if (!suite.scenarioId || diagnosis.scenarioId !== suite.scenarioId) {
        throw new RuntimeError("INVALID_COMMAND", "诊断与任务集必须绑定到同一场景");
      }
    }
    if (input.seeds) {
      for (const seed of input.seeds) {
        resolveCandidateTarget(suite, seed);
      }
    }
    if (!input.mcpMock && suite.tasks.some((task) => task.mcpReplaySelection?.mode === "baseline_mock")) {
      throw new RuntimeError("INVALID_COMMAND", "任务集包含需要基线 MCP 回放（baseline_mock）的任务，请开启 MCP mock 后演化");
    }
    return { suite, scenario, diagnosis, ...(input.seeds ? { seeds: input.seeds } : {}) };
  }

  private newEvolutionRecord(
    input: CreateEvolutionRunInput,
    scenario: Scenario | null,
    status: "queued" | "running",
  ): EvolutionRun {
    const now = this.now();
    return {
      id: genId("evo"),
      ...(scenario ? { scenarioId: scenario.id } : {}),
      suiteId: input.suiteId,
      ...(input.analysisId ? { analysisId: input.analysisId } : {}),
      mcpMock: Boolean(input.mcpMock),
      status,
      objective: resolveEvolutionObjective(input.objective),
      budget: resolveEvolutionBudget(input.budget),
      generation: 0,
      candidates: [],
      frontier: [],
      startedAt: now,
    };
  }

  /**
   * Core GEPA loop (also used by resume): baseline (with optional MCP mock fixture capture),
   * seed pool (explicit seeds and/or a diagnosis-derived analysis seed), generations of
   * Pareto-front parent selection + reflection mutation/merge + isolated full-suite evaluation,
   * Pareto frontier maintenance, budget/early-stop/cancel handling and persisted checkpoints.
   */
  private async executeEvolutionRecord(
    evolution: EvolutionRun,
    suite: EvalSuite,
    scenario: Scenario | null,
    diagnosis: EvalDiagnosis | null,
    seedInputs: EvolutionSeedCandidate[] | undefined,
    opts: {
      signal?: AbortSignal;
      progress?: (done: number, total: number, message?: string) => void;
      resume?: boolean;
    } = {},
  ): Promise<EvolutionRun> {
    const signal = opts.signal;
    const wallStart = Date.now();
    const stored = this.store.getEvolution(evolution.id) ?? evolution;
    let current: EvolutionRun = {
      ...stored,
      status: "running",
      ...(stored.startedAt ? {} : { startedAt: this.now() }),
    };
    delete current.finishedAt;
    delete current.error;
    delete current.stopReason;
    const wallBase = stored.cost?.wallClockMs ?? 0;
    const elapsedWall = () => wallBase + (Date.now() - wallStart);
    const cost: { evalRuns: number; reflectionCalls: number; tokens?: number; wallClockMs?: number } = stored.cost
      ? { ...stored.cost }
      : {
          evalRuns: (stored.baselineRunId ? 1 : 0) + stored.candidates.filter((c) => c.runId).length,
          reflectionCalls:
            stored.candidates.filter((c) => c.origin === "reflection" || c.origin === "merge").length +
            (stored.candidates.some((c) => c.origin === "analysis") ? 1 : 0),
        };
    const maxGenerations = current.budget.maxGenerations;
    const maxEvalRuns = current.budget.maxEvalRuns;
    const maxCandidates = current.budget.maxCandidates ?? 20;
    const maxReflectionCalls = current.budget.maxReflectionCalls ?? Number.POSITIVE_INFINITY;
    const wallClockMs = current.budget.wallClockMs ?? Number.POSITIVE_INFINITY;

    class StopEvolution extends Error {
      constructor(public readonly reason: EvolutionStopReason) {
        super(reason);
      }
    }
    const throwIfAborted = () => {
      if (signal?.aborted) throw new StopEvolution("cancelled");
    };
    const save = () => {
      cost.wallClockMs = elapsedWall();
      current = { ...current, cost: { ...cost } };
      this.store.saveEvolution(current);
    };
    const setStage = (
      phase: EvolutionStagePhase,
      message: string,
      extra: { generation?: number; candidateId?: string } = {},
    ) => {
      current.stage = {
        phase,
        message,
        updatedAt: this.now(),
        ...(extra.generation !== undefined ? { generation: extra.generation } : {}),
        ...(extra.candidateId ? { candidateId: extra.candidateId } : {}),
        evalRuns: cost.evalRuns,
        maxEvalRuns,
      };
      save();
      opts.progress?.(cost.evalRuns, maxEvalRuns, message);
    };
    const refreshDerived = () => {
      current.frontier = computeParetoFrontier(current.candidates, suite);
      const best = pickBestCandidate(current.candidates, current.frontier);
      if (best) current.bestCandidateId = best;
      else delete current.bestCandidateId;
      save();
    };

    if (opts.resume) setStage("baseline", "恢复演化：已载入检查点");
    else save();
    try {
      // --- Baseline (reused on resume; MCP mock fixture sets pinned for every candidate) ---
      let baselineRun: EvalRun | null = null;
      let fixtureMap: Record<string, string> = { ...(current.fixtureSetIds ?? {}) };
      if (opts.resume && current.baselineRunId) {
        baselineRun = this.store.getRun(current.baselineRunId);
        if (!baselineRun || baselineRun.status !== "completed") {
          throw new RuntimeError("INVALID_STATE", "基线运行不存在或未完成，无法恢复演化");
        }
      } else {
        throwIfAborted();
        setStage("baseline", current.mcpMock ? "运行演化基线（MCP mock 捕获中）" : "运行演化基线（隔离评测中）");
        const baseline = await this.executeSuiteRun(suite, scenario, null, {
          fixtureMode: "recorded",
          evolutionRunId: current.id,
          ...(current.mcpMock ? { mcpMock: true } : {}),
        });
        cost.evalRuns += 1;
        if (baseline.usage?.totalTokens !== undefined) cost.tokens = (cost.tokens ?? 0) + baseline.usage.totalTokens;
        if (baseline.status !== "completed" || baseline.results.some((result) => Boolean(result.error))) {
          const firstError = baseline.results.find((result) => result.error)?.error;
          throw new Error(`基线运行失败：${baseline.error ?? firstError ?? baseline.status}`);
        }
        baselineRun = baseline;
        current.baselineRunId = baseline.id;
        if (current.mcpMock) {
          const sets = this.captureBaselineFixtures(baseline, suite, current.id);
          fixtureMap = {};
          for (const set of sets) {
            if (set.taskId) fixtureMap[set.taskId] = set.id;
          }
          current.fixtureSetIds = fixtureMap;
        }
        save();
      }
      if (current.mcpMock && baselineRun && (!current.fixtureSetIds || Object.keys(current.fixtureSetIds).length === 0)) {
        const sets = this.captureBaselineFixtures(baselineRun, suite, current.id);
        const map: Record<string, string> = {};
        for (const set of sets) {
          if (set.taskId) map[set.taskId] = set.id;
        }
        current.fixtureSetIds = map;
        fixtureMap = map;
        save();
      }
      const baseline = baselineRun!;

      const evaluateCandidate = async (candidate: EvolutionCandidate): Promise<void> => {
        if (cost.evalRuns >= maxEvalRuns) {
          candidate.error = "评测预算已用尽";
          candidate.feasible = false;
          candidate.eliminatedBy = "eval_budget";
          delete candidate.evaluating;
          return;
        }
        try {
          throwIfAborted();
          setStage("evaluation", `评估候选 ${candidate.id}（${candidate.origin}，第 ${candidate.generation} 代，隔离评测中）`, {
            generation: candidate.generation,
            candidateId: candidate.id,
          });
          const resolved = resolveCandidateTarget(suite, {
            kind: candidate.kind,
            ...(candidate.target ? { target: candidate.target } : {}),
            ...(candidate.name !== undefined ? { name: candidate.name } : {}),
            content: candidate.content,
          });
          const checks = this.mechanicalChecksFor(resolved, scenario);
          candidate.mechanicalChecks = checks;
          const blocking = blockingMechanicalFailures(checks);
          if (blocking.length > 0) {
            candidate.error = `机械检查未通过：${formatMechanicalFailures(blocking)}`;
            candidate.feasible = false;
            candidate.eliminatedBy = "mechanical_checks";
            return;
          }
          const run = await this.executeSuiteRun(suite, scenario, resolved, {
            ...(current.mcpMock
              ? { fixtureMode: "baseline" as const, fixtureSetIds: fixtureMap, mcpMock: true }
              : {}),
            evolutionRunId: current.id,
            candidateId: candidate.id,
          });
          cost.evalRuns += 1;
          if (run.usage?.totalTokens !== undefined) cost.tokens = (cost.tokens ?? 0) + run.usage.totalTokens;
          candidate.runId = run.id;
          candidate.perTask = { ...(run.scoreVector ?? {}) };
          if (Object.keys(candidate.perTask).length === 0) {
            for (const result of run.results) candidate.perTask[result.taskId] = result.score;
          }
          const editableScore = run.editableScore ?? computeEditableScore(candidate.perTask, suite);
          if (editableScore !== undefined) candidate.editableScore = editableScore;
          const metrics = computeCandidateMetrics(editableScore, run);
          if (metrics) candidate.metrics = metrics;
          if (run.replay) candidate.replay = run.replay;
          const gate = evaluateGate(baseline, run, suite, current.objective.epsilon);
          candidate.feasible = run.status === "completed" && gate.passed;
          if (run.status !== "completed" || run.error) {
            candidate.error = run.error ?? `运行状态：${run.status}`;
          }
          if (!gate.passed && gate.reasons.length > 0) candidate.eliminatedBy = gate.reasons.join("；");
        } finally {
          delete candidate.evaluating;
        }
      };

      // --- Seed pool ---
      if (current.candidates.length === 0) {
        const seedCandidates: Array<{
          kind: EvalCandidateKind;
          target: EvalCandidateTarget;
          name: string;
          content: string;
          rationale?: string;
          origin: "seed" | "analysis";
        }> = [];
        if (seedInputs) {
          for (const seed of seedInputs) {
            const resolved = resolveCandidateTarget(suite, seed);
            seedCandidates.push({
              kind: resolved.kind,
              target: resolved.target,
              name: resolved.name,
              content: resolved.content,
              ...(seed.rationale ? { rationale: seed.rationale } : {}),
              origin: "seed",
            });
          }
        }
        if (diagnosis) {
          if (cost.reflectionCalls >= maxReflectionCalls) {
            if (seedCandidates.length === 0) {
              throw new RuntimeError("INVALID_COMMAND", "反思预算不足，无法由诊断生成分析种子候选");
            }
          } else {
            throwIfAborted();
            setStage("seed", "生成分析种子候选（反思模型调用中）");
            cost.reflectionCalls += 1;
            try {
              const text = await this.completeModelText(
                this.resolveAnalysisModel(scenario),
                buildReflectionSystemPrompt(),
                buildReflectionUserPrompt({
                  diagnosis,
                  suite,
                  baselineRun: baseline,
                  scenario,
                  scenarioPrompts: scenario ? this.scenarioPrompts(scenario.id) : [],
                  globalPrompts: this.store.listActivePrompts(),
                }),
              );
              const parsed = parseReflectionResponse(text);
              const resolved = resolveCandidateTarget(suite, parsed);
              const duplicate = seedCandidates.some(
                (s) =>
                  s.kind === resolved.kind &&
                  s.target === resolved.target &&
                  s.name === resolved.name &&
                  s.content.trim() === resolved.content.trim(),
              );
              if (!duplicate) {
                seedCandidates.push({
                  kind: resolved.kind,
                  target: resolved.target,
                  name: resolved.name,
                  content: resolved.content,
                  ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
                  origin: "analysis",
                });
              }
            } catch (err) {
              if (err instanceof StopEvolution) throw err;
              if (seedCandidates.length === 0) throw err;
            }
          }
        }
        if (seedCandidates.length === 0) {
          throw new RuntimeError("INVALID_COMMAND", "没有可用的种子候选（请提供 seeds 或有效的 analysisId）");
        }
        for (const seed of seedCandidates) {
          throwIfAborted();
          if (current.candidates.length >= maxCandidates) break;
          const candidate: EvolutionCandidate = {
            id: genId("cand"),
            parents: [],
            generation: 0,
            origin: seed.origin,
            kind: seed.kind,
            target: seed.target,
            name: seed.name,
            content: seed.content,
            ...(seed.rationale ? { rationale: seed.rationale } : {}),
            perTask: {},
            feasible: false,
            evaluating: true,
            createdAt: this.now(),
          };
          current.candidates.push(candidate);
          await evaluateCandidate(candidate);
          refreshDerived();
          throwIfAborted();
        }
      }

      // --- Generations (GEPA: Pareto front parent selection -> reflection mutate/merge -> evaluate) ---
      let stagnant = 0;
      while (true) {
        throwIfAborted();
        if (current.generation >= maxGenerations) {
          current.stopReason = "max_generations";
          break;
        }
        if (elapsedWall() >= wallClockMs) {
          current.stopReason = "wall_clock";
          break;
        }
        if (cost.evalRuns >= maxEvalRuns) {
          current.stopReason = "eval_budget";
          break;
        }
        if (current.candidates.length >= maxCandidates) {
          current.stopReason = "candidate_budget";
          break;
        }
        if (cost.reflectionCalls >= maxReflectionCalls) {
          current.stopReason = "reflection_budget";
          break;
        }
        refreshDerived();
        if (current.frontier.length === 0) {
          current.stopReason = "completed";
          break;
        }
        const frontierCandidates = current.frontier
          .map((id) => current.candidates.find((c) => c.id === id))
          .filter((c): c is EvolutionCandidate => Boolean(c));
        if (frontierCandidates.length === 0) {
          current.stopReason = "completed";
          break;
        }
        const generation = current.generation + 1;
        let mode: "mutate" | "merge" = "mutate";
        let parents: EvolutionCandidate[] = [frontierCandidates[0]!];
        if (frontierCandidates.length >= 2 && current.generation % 2 === 1) {
          const p1 = frontierCandidates[current.generation % frontierCandidates.length]!;
          let p2 = frontierCandidates[(current.generation + 1) % frontierCandidates.length]!;
          if (p2.id === p1.id) p2 = frontierCandidates[(current.generation + 2) % frontierCandidates.length]!;
          if (p2 && p2.id !== p1.id) {
            mode = "merge";
            parents = [p1, p2];
          }
        }
        const parentIds = parents.map((p) => p.id);
        const parentRuns = parents.map((p) => ({
          candidate: p,
          run: p.runId ? this.store.getRun(p.runId) : null,
        }));
        setStage("reflection", `第 ${generation} 代反思生成（${mode === "merge" ? "合并" : "变异"}，模型调用中）`, { generation });
        let childContent: ResolvedEvolutionChild | null = null;
        let reflectionError: string | null = null;
        cost.reflectionCalls += 1;
        try {
          throwIfAborted();
          const text = await this.completeModelText(
            this.resolveAnalysisModel(scenario),
            buildEvolutionSystemPrompt(),
            buildEvolutionUserPrompt({
              mode,
              generation,
              diagnosis,
              suite,
              baselineRun: baseline,
              parents: parentRuns,
              scenario,
              scenarioPrompts: scenario ? this.scenarioPrompts(scenario.id) : [],
              globalPrompts: this.store.listActivePrompts(),
              budget: current.budget,
            }),
          );
          throwIfAborted();
          const parsed = parseReflectionResponse(text);
          const resolved = resolveCandidateTarget(suite, parsed);
          childContent = {
            ...resolved,
            ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
          };
        } catch (err) {
          if (err instanceof StopEvolution) throw err;
          if (signal?.aborted) throw new StopEvolution("cancelled");
          reflectionError = err instanceof Error ? err.message : String(err);
        }
        const origin: EvolutionCandidateOrigin = mode === "merge" ? "merge" : "reflection";
        if (reflectionError || !childContent) {
          const fallback = parents[0]!;
          current.candidates.push({
            id: genId("cand"),
            parents: parentIds,
            generation,
            origin,
            kind: fallback.kind,
            target: fallback.target,
            ...(fallback.name !== undefined ? { name: fallback.name } : {}),
            content: fallback.content,
            rationale: "反思生成失败",
            perTask: {},
            feasible: false,
            error: `反思生成失败：${reflectionError ?? "无响应"}`,
            createdAt: this.now(),
          });
          current.generation = generation;
          stagnant += 1;
          refreshDerived();
          if (stagnant >= 2) {
            current.stopReason = "plateau";
            break;
          }
          continue;
        }
        const duplicate = current.candidates.some(
          (c) =>
            !c.error &&
            c.kind === childContent!.kind &&
            c.target === childContent!.target &&
            (c.name ?? "") === childContent!.name &&
            c.content.trim() === childContent!.content.trim(),
        );
        if (duplicate) {
          current.candidates.push({
            id: genId("cand"),
            parents: parentIds,
            generation,
            origin,
            kind: childContent.kind,
            target: childContent.target,
            ...(childContent.name ? { name: childContent.name } : {}),
            content: childContent.content,
            ...(childContent.rationale ? { rationale: childContent.rationale } : {}),
            perTask: {},
            feasible: false,
            error: "候选与已有候选重复，跳过评估",
            createdAt: this.now(),
          });
          current.generation = generation;
          stagnant += 1;
          refreshDerived();
          if (stagnant >= 2) {
            current.stopReason = "plateau";
            break;
          }
          continue;
        }
        throwIfAborted();
        const child: EvolutionCandidate = {
          id: genId("cand"),
          parents: parentIds,
          generation,
          origin,
          kind: childContent.kind,
          target: childContent.target,
          ...(childContent.name ? { name: childContent.name } : {}),
          content: childContent.content,
          ...(childContent.rationale ? { rationale: childContent.rationale } : {}),
          perTask: {},
          feasible: false,
          evaluating: true,
          createdAt: this.now(),
        };
        const frontierBefore = current.frontier.join(",");
        current.candidates.push(child);
        await evaluateCandidate(child);
        current.generation = generation;
        refreshDerived();
        if (current.frontier.join(",") === frontierBefore) stagnant += 1;
        else stagnant = 0;
        save();
        if (stagnant >= 2) {
          current.stopReason = "plateau";
          break;
        }
      }
      if (!current.stopReason) current.stopReason = "completed";
      current.status = "completed";
    } catch (err) {
      if (err instanceof StopEvolution) {
        current.status = err.reason === "cancelled" ? "cancelled" : "failed";
        current.stopReason = err.reason;
        if (err.reason !== "cancelled") current.error = err.message;
      } else {
        current.status = "failed";
        current.stopReason = "failed";
        current.error = err instanceof Error ? err.message : String(err);
      }
    }
    delete current.stage;
    refreshDerived();
    cost.wallClockMs = elapsedWall();
    current.cost = { ...cost };
    current.finishedAt = this.now();
    this.store.saveEvolution(current);
    this.attachEvolutionToCycle(current, {
      kind: "evolution.finished",
      actor: "system",
      message: `演化${current.status === "completed" ? "完成" : current.status === "cancelled" ? "已取消" : "失败"}${current.stopReason ? `（${current.stopReason}）` : ""}：候选 ${current.candidates.length} 个，可行 ${current.candidates.filter((c) => c.feasible).length} 个${current.error ? `，错误：${current.error.slice(0, 160)}` : ""}`,
    });
    return current;
  }

  async runEvolution(
    input: CreateEvolutionRunInput,
    opts: { signal?: AbortSignal; progress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvolutionRun> {
    const { suite, scenario, diagnosis, seeds } = this.prepareEvolution(input);
    const evolution = {
      ...this.newEvolutionRecord(input, scenario, "running"),
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
    };
    this.store.saveEvolution(evolution);
    this.attachEvolutionToCycle(evolution, {
      kind: "evolution.started",
      actor: "user",
      message: `开始 GEPA 演化：预算代数 ${evolution.budget.maxGenerations} / 评测 ${evolution.budget.maxEvalRuns}${input.mcpMock ? " / MCP mock" : ""}`,
    });
    return this.executeEvolutionRecord(evolution, suite, scenario, diagnosis, seeds, opts);
  }

  startEvolution(input: CreateEvolutionRunInput): { job: EvalJob; evolution: EvolutionRun } {
    const { suite, scenario, diagnosis, seeds } = this.prepareEvolution(input);
    const evolution = {
      ...this.newEvolutionRecord(input, scenario, "queued"),
      ...(suite.cycleId ? { cycleId: suite.cycleId } : {}),
    };
    this.store.saveEvolution(evolution);
    let record = evolution;
    const job = this.jobs.enqueue("evolution_run", async (ctx) => {
      ctx.progress(0, evolution.budget.maxEvalRuns, "演化排队/运行中");
      const done = await this.executeEvolutionRecord(record, suite, scenario, diagnosis, seeds, {
        signal: ctx.signal,
        progress: (doneCount, total, message) => ctx.progress(doneCount, total, message),
      });
      if (done.status === "failed") throw new RuntimeError("KERNEL_ERROR", done.error ?? "演化失败");
      return { kind: "eval_evolution", id: done.id };
    }, {
      ...(evolution.cycleId ? { cycleId: evolution.cycleId } : {}),
      targetId: evolution.id,
    });
    record = { ...evolution, jobId: job.id };
    this.store.saveEvolution(record);
    this.attachEvolutionToCycle(record, {
      kind: "evolution.started",
      actor: "user",
      message: `开始 GEPA 演化：预算代数 ${record.budget.maxGenerations} / 评测 ${record.budget.maxEvalRuns}${input.mcpMock ? " / MCP mock" : ""}`,
    });
    return { job, evolution: record };
  }

  cancelEvolution(id: string): EvolutionRun {
    const evolution = this.requireEvolution(id);
    if (evolution.status === "completed" || evolution.status === "failed" || evolution.status === "cancelled") {
      return evolution;
    }
    if (evolution.jobId) {
      try {
        this.jobs.cancel(evolution.jobId);
      } catch {
        // job record may be gone; still mark the evolution cancelled
      }
    }
    const updated: EvolutionRun = {
      ...evolution,
      status: "cancelled",
      stopReason: "cancelled",
      finishedAt: this.now(),
      cost: evolution.cost,
    };
    if (!updated.cost) delete updated.cost;
    this.store.saveEvolution(updated);
    return updated;
  }

  resumeEvolution(id: string): { job: EvalJob; evolution: EvolutionRun } {
    const existing = this.requireEvolution(id);
    if (existing.status === "queued" || existing.status === "running") {
      throw new RuntimeError("INVALID_STATE", "演化正在运行，无需恢复");
    }
    if (existing.status === "completed") {
      throw new RuntimeError("INVALID_STATE", "已完成的演化不能恢复");
    }
    if (existing.candidates.length === 0) {
      throw new RuntimeError("INVALID_STATE", "演化没有可恢复的候选检查点");
    }
    const suite = this.requireSuite(existing.suiteId);
    this.assertSuiteCycleActive(suite.id, "恢复演化");
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    if (existing.scenarioId && scenario?.id !== existing.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "演化场景与任务集不一致");
    }
    const diagnosis = existing.analysisId ? this.requireDiagnosis(existing.analysisId) : null;
    if (diagnosis && diagnosis.scenarioId !== suite.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "诊断与任务集必须绑定到同一场景");
    }
    const reset: EvolutionRun = { ...existing, status: "queued" };
    delete reset.finishedAt;
    delete reset.error;
    delete reset.stopReason;
    delete reset.jobId;
    this.store.saveEvolution(reset);
    let record = reset;
    const job = this.jobs.enqueue("evolution_run", async (ctx) => {
      ctx.progress(0, reset.budget.maxEvalRuns, "恢复演化");
      const done = await this.executeEvolutionRecord(record, suite, scenario, diagnosis, undefined, {
        signal: ctx.signal,
        progress: (doneCount, total, message) => ctx.progress(doneCount, total, message),
        resume: true,
      });
      if (done.status === "failed") throw new RuntimeError("KERNEL_ERROR", done.error ?? "演化失败");
      return { kind: "eval_evolution", id: done.id };
    }, {
      ...(reset.cycleId ? { cycleId: reset.cycleId } : {}),
      targetId: reset.id,
    });
    record = { ...reset, jobId: job.id };
    this.store.saveEvolution(record);
    this.attachEvolutionToCycle(record, {
      kind: "evolution.resumed",
      actor: "user",
      message: `恢复演化 ${record.id}（已有候选 ${record.candidates.length} 个）`,
    });
    return { job, evolution: record };
  }

  materializeEvolutionCandidate(evolutionId: string, candidateId: string): EvalProposal {
    const evolution = this.requireEvolution(evolutionId);
    const candidate = evolution.candidates.find((c) => c.id === candidateId);
    if (!candidate) throw new RuntimeError("NOT_FOUND", `演化候选不存在：${candidateId}`);
    if (candidate.proposalId) {
      const existing = this.store.getProposal(candidate.proposalId);
      if (existing) return existing;
    }
    if (!candidate.feasible || candidate.error || !candidate.runId) {
      throw new RuntimeError("INVALID_STATE", "只能物化已评测通过的可行候选");
    }
    const suite = this.requireSuite(evolution.suiteId);
    this.assertSuiteCycleActive(suite.id, "物化演化候选");
    const baselineRun = evolution.baselineRunId ? this.store.getRun(evolution.baselineRunId) : null;
    const run = this.store.getRun(candidate.runId);
    if (!baselineRun || !run) {
      throw new RuntimeError("INVALID_STATE", "候选或基线评测记录缺失，无法物化提案");
    }
    const gate = evaluateGate(baselineRun, run, suite, evolution.objective.epsilon);
    if (!gate.passed) {
      throw new RuntimeError("INVALID_STATE", `候选未通过门禁：${gate.reasons.join("；") || "未通过"}`);
    }
    const rationaleParts = [
      candidate.rationale?.trim() ?? "",
      `演化 ${evolution.id} 候选 ${candidate.id}（${candidate.origin}，第 ${candidate.generation} 代）`,
    ].filter(Boolean);
    const proposal = this.createProposal({
      kind: candidate.kind,
      ...(candidate.target ? { target: candidate.target } : {}),
      ...(candidate.name !== undefined ? { name: candidate.name } : {}),
      content: candidate.content,
      suiteId: suite.id,
      rationale: rationaleParts.join("；").slice(0, 4000),
      origin: {
        evolutionRunId: evolution.id,
        candidateId: candidate.id,
        ...(evolution.analysisId ? { analysisId: evolution.analysisId } : {}),
      },
    });
    const now = this.now();
    const evaluated: EvalProposal = {
      ...proposal,
      status: "passed",
      baselineRunId: baselineRun.id,
      evalRunId: run.id,
      baselineScore: baselineRun.score ?? 0,
      evalScore: run.score ?? 0,
      gatePassed: true,
      evaluatedAt: now,
      updatedAt: now,
    };
    this.store.saveProposal(evaluated);
    const updatedEvolution: EvolutionRun = {
      ...evolution,
      candidates: evolution.candidates.map((c) => (c.id === candidate.id ? { ...c, proposalId: proposal.id } : c)),
    };
    this.store.saveEvolution(updatedEvolution);
    this.attachProposalToCycle(evaluated, {
      kind: "candidate.materialized",
      actor: "user",
      message: `物化演化候选 ${candidate.id}（${candidate.kind}/${candidate.name ?? ""}）为提案 ${evaluated.id}`,
    });
    return evaluated;
  }

  // -------------------------------------------------------------------------
  // Advice (MCP root-cause recommendations; advisory only)
  // -------------------------------------------------------------------------

  listAdvice(scenarioId?: string): EvalAdvice[] {
    return this.advice.list(scenarioId);
  }

  getAdvice(id: string): EvalAdvice {
    return this.advice.get(id);
  }

  createAdvice(input: CreateEvalAdviceInput): EvalAdvice {
    return this.advice.create(input);
  }

  updateAdviceStatus(id: string, input: UpdateEvalAdviceStatusInput): EvalAdvice {
    return this.advice.updateStatus(id, input);
  }

  applyAdvice(id: string): Promise<EvalAdvice> {
    return this.advice.apply(id);
  }

  // -------------------------------------------------------------------------
  // Eval cycles (explicit improvement-loop workflow objects)
  // -------------------------------------------------------------------------

  private cycleEvent(
    kind: string,
    actor: EvalCycleEventActor,
    message: string,
    ref?: { type: string; id: string },
  ): EvalCycleEvent {
    return { id: genId("evt"), ts: this.now(), kind, actor, message, ...(ref ? { ref } : {}) };
  }

  private appendCycleEvent(
    cycle: EvalCycle,
    kind: string,
    actor: EvalCycleEventActor,
    message: string,
    ref?: { type: string; id: string },
  ): EvalCycle {
    const now = this.now();
    const updated: EvalCycle = {
      ...cycle,
      events: [...cycle.events, this.cycleEvent(kind, actor, message, ref)].slice(-300),
      updatedAt: now,
    };
    this.store.saveCycle(updated);
    return updated;
  }

  private updateCycle(
    id: string,
    patch: Partial<EvalCycle>,
    event?: { kind: string; actor: EvalCycleEventActor; message: string; ref?: { type: string; id: string } },
  ): EvalCycle | null {
    const existing = this.store.getCycle(id);
    if (!existing) return null;
    const now = this.now();
    let updated: EvalCycle = { ...existing, ...patch, id: existing.id, updatedAt: now };
    if (event) {
      updated = {
        ...updated,
        events: [...updated.events, this.cycleEvent(event.kind, event.actor, event.message, event.ref)].slice(-300),
      };
    }
    this.store.saveCycle(updated);
    return updated;
  }

  private requireCycle(id: string): EvalCycle {
    const cycle = this.store.getCycle(id);
    if (!cycle) throw new RuntimeError("NOT_FOUND", `改进循环不存在：${id}`);
    return cycle;
  }

  private cycleSummary(cycle: EvalCycle): EvalCycle {
    const latestEventTs = cycle.events.length > 0 ? cycle.events[cycle.events.length - 1]!.ts : 0;
    const suite = cycle.suiteId ? this.store.getSuite(cycle.suiteId) : null;
    const baselineRun = cycle.baselineRunId ? this.store.getRun(cycle.baselineRunId) : null;
    const baselineStale = Boolean(
      suite && baselineRun && baselineRun.suiteUpdatedAt !== undefined && baselineRun.suiteUpdatedAt !== suite.updatedAt,
    );
    const summary: EvalCycle = { ...cycle, latestActivityAt: Math.max(cycle.updatedAt, latestEventTs) };
    if (baselineStale) summary.baselineStale = true;
    else delete summary.baselineStale;
    return summary;
  }

  listCycles(): EvalCycle[] {
    return this.store.listCycles().map((cycle) => this.cycleSummary(cycle));
  }

  getCycle(id: string): EvalCycle {
    return this.cycleSummary(this.requireCycle(id));
  }

  createCycle(input: CreateEvalCycleInput): EvalCycle {
    const scenario = this.requireScenario(input.scenarioId);
    const now = this.now();
    const id = genId("cyc");
    const goal = input.goal?.trim();
    const sessionTitle = input.sessionTitle?.trim();
    const baseTitle = goal || sessionTitle || "改进循环";
    const title = (input.title?.trim() || `${scenario.name} · ${baseTitle.slice(0, 40)}`).slice(0, 120);
    const cycle: EvalCycle = {
      id,
      title,
      ...(goal ? { goal } : {}),
      scenarioId: scenario.id,
      source: {
        sessionId: input.sessionId,
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(input.turnRange ? { turnRange: input.turnRange } : {}),
        ...(input.timeRange ? { timeRange: input.timeRange } : {}),
      },
      evolutionIds: [],
      proposalIds: [],
      status: "draft",
      events: [this.cycleEvent("cycle.created", "user", `新建改进循环：${title}`, { type: "eval_cycle", id })],
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveCycle(cycle);
    return this.cycleSummary(cycle);
  }

  updateCycleFields(id: string, input: UpdateEvalCycleInput): EvalCycle {
    const cycle = this.requireCycle(id);
    this.assertCycleActive(cycle, "修改");
    const patch: Partial<EvalCycle> = {};
    if (input.title !== undefined) patch.title = input.title.trim().slice(0, 120);
    if (input.goal !== undefined) {
      const nextGoal = input.goal.trim();
      if (nextGoal) patch.goal = nextGoal;
      else patch.goal = undefined;
    }
    if (Object.keys(patch).length === 0) return this.cycleSummary(cycle);
    const updated = this.updateCycle(id, patch, {
      kind: "cycle.updated",
      actor: "user",
      message: `更新改进循环：${patch.title ?? cycle.title}`,
    });
    return this.cycleSummary(updated ?? cycle);
  }

  archiveCycle(id: string): EvalCycle {
    const cycle = this.requireCycle(id);
    if (cycle.status === "archived") return this.cycleSummary(cycle);
    const updated = this.updateCycle(
      id,
      { status: "archived" },
      { kind: "cycle.archived", actor: "user", message: "归档改进循环" },
    );
    return this.cycleSummary(updated ?? cycle);
  }

  abandonCycle(id: string): EvalCycle {
    const cycle = this.requireCycle(id);
    if (cycle.status === "abandoned" || cycle.status === "archived") return this.cycleSummary(cycle);
    const updated = this.updateCycle(
      id,
      { status: "abandoned" },
      { kind: "cycle.abandoned", actor: "user", message: "放弃改进循环" },
    );
    return this.cycleSummary(updated ?? cycle);
  }

  reopenCycle(id: string): EvalCycle {
    const cycle = this.requireCycle(id);
    if (cycle.status !== "abandoned" && cycle.status !== "archived") return this.cycleSummary(cycle);
    this.updateCycle(
      id,
      { status: cycle.suiteId ? "ready" : "draft" },
      { kind: "cycle.reopened", actor: "user", message: "重新打开改进循环" },
    );
    this.refreshCycleStatus(id, { force: true });
    return this.getCycle(id);
  }

  deleteCycle(id: string): void {
    this.requireCycle(id);
    if (!this.store.deleteCycle(id)) throw new RuntimeError("NOT_FOUND", `改进循环不存在：${id}`);
  }

  /** Owning cycle of a task suite (deterministic via suite.cycleId). */
  private cycleForSuite(suiteId: string): EvalCycle | null {
    const suite = this.store.getSuite(suiteId);
    if (suite?.cycleId) {
      const cycle = this.store.getCycle(suite.cycleId);
      if (cycle) return cycle;
    }
    return this.store.listCycles().find((c) => c.suiteId === suiteId) ?? null;
  }

  private assertCycleActive(cycle: EvalCycle, action: string): void {
    if (cycle.status === "archived" || cycle.status === "abandoned") {
      throw new RuntimeError(
        "INVALID_STATE",
        `改进循环已${cycle.status === "archived" ? "归档" : "放弃"}，无法${action}；请先重新打开`,
      );
    }
  }

  private assertSuiteCycleActive(suiteId: string, action: string): void {
    const cycle = this.cycleForSuite(suiteId);
    if (cycle) this.assertCycleActive(cycle, action);
  }

  /** Recompute non-terminal cycle status from its proposals / evolutions. */
  private refreshCycleStatus(cycleId: string, options: { force?: boolean } = {}): void {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    if (
      !options.force &&
      (cycle.status === "archived" ||
        cycle.status === "abandoned" ||
        cycle.status === "promoted" ||
        cycle.status === "analyzing")
    ) {
      return;
    }
    const proposals = cycle.proposalIds
      .map((id) => this.store.getProposal(id))
      .filter((p): p is EvalProposal => Boolean(p));
    const evolutions = cycle.evolutionIds
      .map((id) => this.store.getEvolution(id))
      .filter((e): e is EvolutionRun => Boolean(e));
    const evolutionActive = evolutions.some((e) => e.status === "queued" || e.status === "running");
    const awaitingProposal = proposals.some((p) => p.status === "passed");
    const feasibleEvolution = evolutions.some(
      (e) => e.status === "completed" && e.candidates.some((c) => c.feasible && !c.error && !c.proposalId),
    );
    let status: EvalCycleStatus;
    if (evolutionActive) status = "evolving";
    else if (awaitingProposal || feasibleEvolution) status = "awaiting_approval";
    else if (cycle.promotedProposalId) status = "promoted";
    else if (cycle.suiteId) status = "ready";
    else status = "draft";
    if (status !== cycle.status) this.updateCycle(cycleId, { status });
  }

  private attachProposalToCycle(
    proposal: EvalProposal,
    event: { kind: string; actor: EvalCycleEventActor; message: string },
  ): void {
    const cycleId = proposal.cycleId ?? this.store.getSuite(proposal.suiteId)?.cycleId;
    if (!cycleId) return;
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    if (proposal.cycleId !== cycleId) this.store.saveProposal({ ...proposal, cycleId });
    const proposalIds = cycle.proposalIds.includes(proposal.id) ? cycle.proposalIds : [...cycle.proposalIds, proposal.id];
    const patch: Partial<EvalCycle> = { proposalIds };
    if (event.kind === "proposal.promoted") {
      patch.promotedProposalId = proposal.id;
      patch.status = "promoted";
    }
    this.updateCycle(cycle.id, patch, {
      ...event,
      ref: { type: "eval_proposal", id: proposal.id },
    });
    if (event.kind !== "proposal.promoted") this.refreshCycleStatus(cycle.id);
  }

  private attachEvolutionToCycle(
    evolution: EvolutionRun,
    event: { kind: string; actor: EvalCycleEventActor; message: string },
  ): void {
    const cycleId = evolution.cycleId ?? this.store.getSuite(evolution.suiteId)?.cycleId;
    if (!cycleId) return;
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return;
    if (evolution.cycleId !== cycleId) this.store.saveEvolution({ ...evolution, cycleId });
    if (event.kind === "evolution.started" && cycle.evolutionIds.includes(evolution.id)) return;
    const evolutionIds = cycle.evolutionIds.includes(evolution.id)
      ? cycle.evolutionIds
      : [...cycle.evolutionIds, evolution.id];
    this.updateCycle(
      cycle.id,
      { evolutionIds },
      { ...event, ref: { type: "evolution_run", id: evolution.id } },
    );
    if (event.kind === "evolution.started" || event.kind === "evolution.resumed") {
      if (cycle.status !== "archived" && cycle.status !== "abandoned" && cycle.status !== "promoted") {
        this.updateCycle(cycle.id, { status: "evolving" });
      }
    } else if (event.kind === "evolution.finished") {
      this.refreshCycleStatus(cycle.id);
    }
  }

  /**
   * Record a baseline run on the owning cycle. `update` is an explicit user baseline run;
   * `if-missing` only fills in a cycle that has no baseline yet (internal evaluation baselines).
   * After promotion the pre-promotion baseline is pinned so post-check comparisons stay valid.
   */
  private recordBaselineRun(suite: EvalSuite, run: EvalRun, mode: "update" | "if-missing"): void {
    if (run.status !== "completed") return;
    const cycle = this.cycleForSuite(suite.id);
    if (!cycle) return;
    const scoreText = run.score !== undefined ? run.score.toFixed(2) : "-";
    if (cycle.status === "promoted") {
      this.updateCycle(cycle.id, {}, {
        kind: "baseline.run",
        actor: "user",
        message: `上线后运行基线（保留上线前基线）：分数 ${scoreText}（${run.passed ? "通过" : "未通过"}）`,
        ref: { type: "eval_run", id: run.id },
      });
      return;
    }
    if (cycle.status === "archived" || cycle.status === "abandoned") return;
    if (mode === "if-missing" && cycle.baselineRunId) return;
    this.updateCycle(
      cycle.id,
      {
        baselineRunId: run.id,
        ...(run.score !== undefined ? { baselineScore: run.score } : {}),
      },
      {
        kind: "baseline.run",
        actor: "user",
        message: `运行基线：分数 ${scoreText}（${run.passed ? "通过" : "未通过"}）`,
        ref: { type: "eval_run", id: run.id },
      },
    );
  }

  // -------------------------------------------------------------------------
  // Eval cycle workflow operations
  // -------------------------------------------------------------------------

  beginCycleAnalysis(cycleId: string): EvalCycle {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "重新分析");
    const updated = this.updateCycle(
      cycleId,
      { status: "analyzing" },
      { kind: "analysis.started", actor: "user", message: "开始链路分析" },
    );
    return this.cycleSummary(updated ?? cycle);
  }

  linkCycleDiagnosis(cycleId: string, diagnosisId: string): EvalCycle {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "关联诊断");
    const diagnosis = this.requireDiagnosis(diagnosisId);
    if (diagnosis.scenarioId !== cycle.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "诊断与改进循环的场景不一致");
    }
    this.updateCycle(
      cycleId,
      { diagnosisId, status: cycle.suiteId ? "ready" : "draft" },
      {
        kind: "diagnosis.linked",
        actor: "model",
        message: `链路分析完成：${diagnosis.summary.slice(0, 120)}`,
        ref: { type: "diagnosis", id: diagnosisId },
      },
    );
    this.refreshCycleStatus(cycleId);
    return this.getCycle(cycleId);
  }

  abortCycleAnalysis(cycleId: string): void {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle || cycle.status !== "analyzing") return;
    this.updateCycle(cycleId, { status: cycle.suiteId ? "ready" : "draft" });
  }

  createCycleSuiteFromDiagnosis(cycleId: string, input: CreateEvalCycleSuiteInput = {}): EvalSuite {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "创建任务集");
    if (cycle.suiteId) throw new RuntimeError("INVALID_STATE", "改进循环已绑定任务集");
    if (!cycle.diagnosisId) {
      throw new RuntimeError("INVALID_COMMAND", "改进循环还没有诊断结果，请先完成链路分析或直接导入会话");
    }
    const diagnosis = this.requireDiagnosis(cycle.diagnosisId);
    if (!diagnosis.taskDrafts || diagnosis.taskDrafts.length === 0) {
      throw new RuntimeError("INVALID_COMMAND", "该诊断没有可用的任务草稿（仅 MCP 或不可改进发现时不会生成任务草稿）");
    }
    const scenario = this.requireScenario(cycle.scenarioId);
    const suiteId = input.suiteId ?? `cycle-${cycle.id.replace(/^cyc_/, "")}`;
    const name = input.name?.trim() || `${scenario.name} · ${diagnosis.summary.trim().slice(0, 40) || "任务集"}`;
    const description =
      input.description?.trim() ||
      `来自改进循环 ${cycle.id}（诊断 ${diagnosis.id}）：${diagnosis.summary.slice(0, 300)}`;
    return this.bindCycleSuite(cycle, {
      id: suiteId,
      name,
      description,
      ...(input.passThreshold !== undefined ? { passThreshold: input.passThreshold } : {}),
      scenarioId: scenario.id,
      tasks: diagnosis.taskDrafts,
    });
  }

  /** Bind an externally extracted task list (e.g. session import) to a cycle. */
  createCycleSuiteFromTasks(cycleId: string, input: EvalSuiteInput): EvalSuite {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "创建任务集");
    if (cycle.suiteId) throw new RuntimeError("INVALID_STATE", "改进循环已绑定任务集");
    if (input.scenarioId !== cycle.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "任务集场景与改进循环不一致");
    }
    return this.bindCycleSuite(cycle, { ...input, scenarioId: cycle.scenarioId });
  }

  private bindCycleSuite(cycle: EvalCycle, input: EvalSuiteInput): EvalSuite {
    const suite = this.createSuite(input);
    const bound: EvalSuite = { ...suite, cycleId: cycle.id };
    this.store.saveSuite(bound);
    this.updateCycle(
      cycle.id,
      { suiteId: suite.id, ...(cycle.status === "promoted" ? {} : { status: "ready" as EvalCycleStatus }) },
      {
        kind: "suite.created",
        actor: "user",
        message: `创建任务集：${suite.name}（${suite.id}）`,
        ref: { type: "eval_suite", id: suite.id },
      },
    );
    return bound;
  }

  createCycleProposal(cycleId: string, input: CreateEvalCycleProposalInput): EvalProposal {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "创建候选");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    return this.createProposal({ ...input, suiteId: cycle.suiteId });
  }

  async generateCycleCandidate(
    cycleId: string,
    opts: { signal?: AbortSignal; onProgress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvalProposal> {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "生成候选");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    if (!cycle.diagnosisId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有诊断结果，无法生成分析候选");
    return this.generateCandidateFromDiagnosis(cycle.diagnosisId, { suiteId: cycle.suiteId }, opts);
  }

  startCycleEvolution(
    cycleId: string,
    input: StartEvalCycleEvolutionInput = {},
  ): { job: EvalJob; evolution: EvolutionRun } {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "启动演化");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    const hasSeeds = Boolean(input.seeds && input.seeds.length > 0);
    const analysisId = hasSeeds ? undefined : cycle.diagnosisId;
    if (!analysisId && !hasSeeds) {
      throw new RuntimeError("INVALID_COMMAND", "需要诊断结果或至少一个种子候选（seeds）");
    }
    return this.startEvolution({
      suiteId: cycle.suiteId,
      ...(analysisId ? { analysisId } : {}),
      ...(input.seeds ? { seeds: input.seeds } : {}),
      ...(input.mcpMock !== undefined ? { mcpMock: input.mcpMock } : {}),
      ...(input.objective ? { objective: input.objective } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
    });
  }

  /** Re-run the suite baseline after promotion to measure the online effect of the promoted candidate. */
  startCyclePostCheck(cycleId: string): { job: EvalJob; cycle: EvalCycle } {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "上线后复测");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集，无法上线后复测");
    if (!cycle.promotedProposalId) throw new RuntimeError("INVALID_STATE", "尚无已晋升提案，无法上线后复测");
    const suite = this.requireSuite(cycle.suiteId);
    const taskCount = Math.max(1, suite.tasks.length);
    const job = this.jobs.enqueue("cycle_post_check", async (ctx) => {
      ctx.progress(0, taskCount, "上线后复测运行中");
      try {
        const run = await this.runEval(
          { suiteId: suite.id },
          {
            baseline: "skip",
            signal: ctx.signal,
            onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message ?? "上线后复测"),
          },
        );
        if (ctx.signal.aborted || run.error === "已取消") throw new Error("已取消");
        if (run.status !== "completed") {
          throw new RuntimeError("KERNEL_ERROR", run.error ?? `上线后复测运行失败：${run.status}`);
        }
        const latest = this.store.getCycle(cycleId) ?? cycle;
        const withRun: EvalCycle = { ...latest, postPromotionRunId: run.id, updatedAt: this.now() };
        this.appendCycleEvent(
          withRun,
          "post_check.run",
          "system",
          `上线后复测：分数 ${run.score !== undefined ? run.score.toFixed(2) : "-"}（${run.passed ? "通过" : "未通过"}）`,
          { type: "eval_run", id: run.id },
        );
        ctx.progress(taskCount, taskCount);
        return { kind: "eval_cycle", id: cycleId };
      } catch (err) {
        if (!ctx.signal.aborted && !(err instanceof Error && err.message === "已取消")) {
          const latest = this.store.getCycle(cycleId) ?? cycle;
          this.appendCycleEvent(
            latest,
            "post_check.failed",
            "system",
            `上线后复测失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        throw err;
      }
    }, { cycleId, targetId: cycleId });
    return { job, cycle: this.cycleSummary(cycle) };
  }

  private runMetrics(run: EvalRun | null | undefined): {
    avgLatencyMs?: number;
    avgToolCalls?: number;
    avgTokens?: number;
    totalTokens?: number;
  } {
    if (!run || run.results.length === 0) return {};
    const results = run.results;
    const durations = results.map((r) => r.durationMs).filter((v): v is number => typeof v === "number");
    const avgLatencyMs = durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : undefined;
    const avgToolCalls =
      Math.round((results.reduce((sum, r) => sum + (r.toolCalls?.length ?? 0), 0) / results.length) * 100) / 100;
    let totalTokens = run.usage?.totalTokens;
    let avgTokens = run.usage?.avgTokensPerTask;
    if (totalTokens === undefined) {
      const values = results.map((r) => r.usage?.totalTokens).filter((v): v is number => typeof v === "number");
      if (values.length > 0) {
        totalTokens = values.reduce((a, b) => a + b, 0);
        avgTokens = Math.round(totalTokens / values.length);
      }
    }
    return {
      ...(avgLatencyMs !== undefined ? { avgLatencyMs } : {}),
      avgToolCalls,
      ...(avgTokens !== undefined ? { avgTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
  }

  /** Replay fixture grouping key: baseline-mock runs share one group, recorded runs another. */
  private fixtureKeyForRun(run: EvalRun): string {
    if (run.mcpMock) return "baseline_mock";
    const ids = Object.values(run.fixtureSetIds ?? {});
    if (ids.length > 0) return [...new Set(ids)].sort().join("+");
    return "recorded";
  }

  private runPassRate(run: EvalRun | null | undefined): number | undefined {
    if (!run || run.results.length === 0) return undefined;
    return round4(run.results.filter((r) => r.passed).length / run.results.length);
  }

  private baselineMetrics(run: EvalRun): EvalBaselineMetrics {
    const results = run.results;
    const passed = results.filter((r) => r.passed).length;
    const metrics = this.runMetrics(run);
    return {
      runId: run.id,
      taskCount: results.length,
      passRate: results.length > 0 ? round4(passed / results.length) : 0,
      avgScore: run.score ?? 0,
      editableScore: run.editableScore ?? run.score ?? 0,
      fixtureKey: this.fixtureKeyForRun(run),
      ...(metrics.avgLatencyMs !== undefined ? { avgLatencyMs: metrics.avgLatencyMs } : {}),
      ...(metrics.avgToolCalls !== undefined ? { avgToolCalls: metrics.avgToolCalls } : {}),
      ...(metrics.avgTokens !== undefined ? { avgTokens: metrics.avgTokens } : {}),
      ...(metrics.totalTokens !== undefined ? { totalTokens: metrics.totalTokens } : {}),
    };
  }

  private buildReportIssues(
    diagnosis: EvalDiagnosis | null,
    suite: EvalSuite | null,
    baselineRun: EvalRun | null,
    candidates: EvalReportCandidate[],
  ): EvalReportIssue[] {
    if (!diagnosis) return [];
    const adviceList = (diagnosis.adviceIds ?? [])
      .map((id) => this.store.getAdvice(id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    return diagnosis.findings.map((finding) => {
      let baselineHits: { failed: number; total: number } | undefined;
      const exp = finding.expectation?.trim();
      if (exp && suite && baselineRun) {
        const matched = suite.tasks
          .map((task) => {
            const index = task.checks.findIndex(
              (check) => check.type === "contains" && check.value.trim().toLowerCase() === exp.toLowerCase(),
            );
            return index >= 0 ? { task, index } : null;
          })
          .filter((item): item is { task: EvalTask; index: number } => Boolean(item));
        if (matched.length > 0) {
          const failed = matched.filter(({ task, index }) => {
            const res = baselineRun.results.find((r) => r.taskId === task.id);
            if (!res) return false;
            if (res.error) return true;
            const check = res.checks[index];
            return check ? !check.passed : false;
          }).length;
          baselineHits = { failed, total: matched.length };
        }
      }
      const wantsAdvice = finding.category === "mcp" || finding.category === "mixed";
      const adviceCount = wantsAdvice
        ? adviceList.filter((item) => item.source?.findingId === finding.id).length
        : 0;
      const relatedCandidateKeys = candidates
        .filter((candidate) => {
          if (finding.category === "mixed") return true;
          if (finding.category === "skill") return candidate.kind === "skill";
          if (finding.category === "prompt") return candidate.kind === "prompt";
          return false;
        })
        .map((candidate) => candidate.key);
      return {
        id: finding.id,
        category: finding.category,
        turnIndex: finding.turnIndex,
        rootCause: finding.rootCause,
        ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
        evidence: finding.evidence,
        confidence: finding.confidence,
        ...(finding.expectation ? { expectation: finding.expectation } : {}),
        ...(baselineHits ? { baselineHits } : {}),
        adviceCount,
        ...(relatedCandidateKeys.length > 0 ? { relatedCandidateKeys } : {}),
      };
    });
  }

  private buildReportCandidates(cycle: EvalCycle, suite: EvalSuite | null): EvalReportCandidate[] {
    const proposals = cycle.proposalIds
      .map((id) => this.store.getProposal(id))
      .filter((p): p is EvalProposal => Boolean(p));
    const evolutionCandidates: Array<{ evolution: EvolutionRun; candidate: EvolutionCandidate }> = [];
    for (const evoId of cycle.evolutionIds) {
      const evo = this.store.getEvolution(evoId);
      if (!evo) continue;
      for (const candidate of evo.candidates) {
        if (candidate.proposalId && proposals.some((p) => p.id === candidate.proposalId)) continue;
        evolutionCandidates.push({ evolution: evo, candidate });
      }
    }
    const scenario = suite?.scenarioId && this.scenarios ? this.scenarios.get(suite.scenarioId) : null;
    type Entry = Omit<EvalReportCandidate, "label">;
    const entries: Entry[] = [];
    for (const proposal of proposals) {
      const evalRun = proposal.evalRunId ? this.store.getRun(proposal.evalRunId) : null;
      let checks: MechanicalCheckResult[] = proposal.mechanicalChecks ?? [];
      let target: EvalCandidateTarget =
        proposal.kind === "skill"
          ? proposal.scenarioId
            ? "scenario_skill"
            : "global_skill"
          : proposal.scenarioId
            ? "scenario_prompt"
            : "global_prompt";
      if (proposal.target) target = proposal.target;
      try {
        const resolved = resolveCandidateTarget(
          { scenarioId: proposal.scenarioId ?? suite?.scenarioId ?? null },
          {
            kind: proposal.kind,
            ...(proposal.target ? { target: proposal.target } : {}),
            name: proposal.name,
            content: proposal.content,
          },
        );
        target = resolved.target;
        if (checks.length === 0) checks = this.mechanicalChecksFor(resolved, scenario);
      } catch {
        // keep fallback target / stored checks
      }
      let source: EvalReportCandidate["source"] = "manual";
      if (proposal.origin?.evolutionRunId && proposal.origin.candidateId) {
        const evo = this.store.getEvolution(proposal.origin.evolutionRunId);
        const ec = evo?.candidates.find((c) => c.id === proposal.origin?.candidateId);
        source = ec?.origin ?? "manual";
      } else if (proposal.origin?.analysisId) {
        source = "analysis";
      }
      const metrics = this.runMetrics(evalRun);
      const blockingFailed = blockingMechanicalFailures(checks).length > 0;
      let status: EvalReportCandidate["status"] = "draft";
      if (proposal.status === "promoted") status = "promoted";
      else if (proposal.status === "rejected") status = "rejected";
      else if (blockingFailed || proposal.status === "checks_failed") status = "checks_failed";
      else if (proposal.status === "passed") status = "feasible";
      else if (proposal.status === "failed") status = "infeasible";
      let gateReasons: string[] | undefined =
        proposal.gateReasons && proposal.gateReasons.length > 0 ? proposal.gateReasons : undefined;
      if (!gateReasons && proposal.status === "failed" && suite && evalRun && evalRun.status === "completed") {
        const baseRun = proposal.baselineRunId
          ? this.store.getRun(proposal.baselineRunId)
          : cycle.baselineRunId
            ? this.store.getRun(cycle.baselineRunId)
            : null;
        if (baseRun) {
          try {
            const gate = evaluateGate(baseRun, evalRun, suite);
            if (gate.reasons.length > 0) gateReasons = gate.reasons;
          } catch {
            // legacy runs may predate score vectors; fall back to generic reason below
          }
        }
      }
      const editableScore = evalRun?.editableScore ?? proposal.evalScore;
      entries.push({
        key: proposal.id,
        id: proposal.origin?.candidateId ?? proposal.id,
        source,
        kind: proposal.kind,
        target,
        name: proposal.name,
        content: proposal.content,
        ...(proposal.rationale ? { rationale: proposal.rationale } : {}),
        status,
        ...(proposal.origin?.evolutionRunId ? { evolutionId: proposal.origin.evolutionRunId } : {}),
        proposalId: proposal.id,
        ...(editableScore !== undefined ? { editableScore } : {}),
        ...(proposal.evalScore !== undefined ? { evalScore: proposal.evalScore } : {}),
        ...(proposal.baselineScore !== undefined ? { baselineScore: proposal.baselineScore } : {}),
        ...(this.runPassRate(evalRun) !== undefined ? { passRate: this.runPassRate(evalRun)! } : {}),
        ...(evalRun?.scoreVector ? { perTask: evalRun.scoreVector } : {}),
        ...(proposal.gatePassed !== undefined ? { gatePassed: proposal.gatePassed } : {}),
        ...(gateReasons ? { gateReasons } : {}),
        ...(proposal.evalRunId ? { runId: proposal.evalRunId } : {}),
        ...(proposal.baselineRunId ? { baselineRunId: proposal.baselineRunId } : {}),
        ...metrics,
        mechanicalChecks: checks,
        ...(evalRun ? { fixtureKey: this.fixtureKeyForRun(evalRun) } : {}),
        activeContent: this.activeContentForCandidate(target, proposal.name, scenario),
        createdAt: proposal.createdAt,
      });
    }
    for (const { evolution, candidate } of evolutionCandidates) {
      const run = candidate.runId ? this.store.getRun(candidate.runId) : null;
      let checks = candidate.mechanicalChecks ?? [];
      let target = candidate.target;
      try {
        const resolved = resolveCandidateTarget(
          { scenarioId: evolution.scenarioId ?? suite?.scenarioId ?? null },
          {
            kind: candidate.kind,
            target: candidate.target,
            ...(candidate.name !== undefined ? { name: candidate.name } : {}),
            content: candidate.content,
          },
        );
        target = resolved.target;
        if (checks.length === 0) checks = this.mechanicalChecksFor(resolved, scenario);
      } catch {
        // keep stored target / checks
      }
      const metrics = this.runMetrics(run);
      const evolutionBaseline = evolution.baselineRunId ? this.store.getRun(evolution.baselineRunId) : null;
      let status: EvalReportCandidate["status"] = "draft";
      if (candidate.evaluating) status = "evaluating";
      else if (candidate.proposalId) status = "feasible";
      else if (candidate.error && (candidate.eliminatedBy === "mechanical_checks" || candidate.error.startsWith("机械检查未通过")))
        status = "checks_failed";
      else if (candidate.feasible) status = "feasible";
      else if (candidate.runId || candidate.error) status = "infeasible";
      const editableScore = candidate.editableScore ?? run?.editableScore;
      entries.push({
        key: `${evolution.id}#${candidate.id}`,
        id: candidate.id,
        source: candidate.origin,
        kind: candidate.kind,
        target,
        name: candidate.name ?? "",
        content: candidate.content,
        ...(candidate.rationale ? { rationale: candidate.rationale } : {}),
        status,
        generation: candidate.generation,
        parents: candidate.parents,
        evolutionId: evolution.id,
        ...(candidate.proposalId ? { proposalId: candidate.proposalId } : {}),
        ...(editableScore !== undefined ? { editableScore } : {}),
        ...(run?.score !== undefined ? { evalScore: run.score } : {}),
        ...(evolutionBaseline?.score !== undefined ? { baselineScore: evolutionBaseline.score } : {}),
        ...(this.runPassRate(run) !== undefined ? { passRate: this.runPassRate(run)! } : {}),
        ...(Object.keys(candidate.perTask).length > 0 ? { perTask: candidate.perTask } : {}),
        gatePassed: candidate.feasible,
        ...(candidate.eliminatedBy ? { gateReasons: [candidate.eliminatedBy] } : {}),
        ...(candidate.runId ? { runId: candidate.runId } : {}),
        ...(evolution.baselineRunId ? { baselineRunId: evolution.baselineRunId } : {}),
        ...metrics,
        mechanicalChecks: checks,
        ...(run ? { fixtureKey: this.fixtureKeyForRun(run) } : {}),
        activeContent: this.activeContentForCandidate(target, candidate.name ?? "", scenario),
        ...(candidate.evaluating ? { evaluating: true } : {}),
        ...(candidate.error ? { error: candidate.error } : {}),
        createdAt: candidate.createdAt,
      });
    }
    entries.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key));
    return entries.map((entry, index) => ({ ...entry, label: reportCandidateLabel(index) }));
  }

  private buildRecommendation(
    candidates: EvalReportCandidate[],
    baselineMetrics: EvalBaselineMetrics | null,
  ): EvalReportRecommendation {
    const scoreOf = (candidate: EvalReportCandidate): number => candidate.editableScore ?? candidate.evalScore ?? 0;
    const pooled = candidates.filter(
      (c) =>
        (c.status === "feasible" || c.status === "promoted") &&
        !c.error &&
        blockingMechanicalFailures(c.mechanicalChecks).length === 0,
    );
    const available = pooled.filter((c) => c.status === "feasible");
    // Prefer a new candidate still waiting for approval; fall back to the already promoted one.
    const feasible = available.length > 0 ? available : pooled;
    feasible.sort(
      (a, b) =>
        scoreOf(b) - scoreOf(a) ||
        (a.avgLatencyMs ?? Number.POSITIVE_INFINITY) - (b.avgLatencyMs ?? Number.POSITIVE_INFINITY) ||
        (a.avgToolCalls ?? Number.POSITIVE_INFINITY) - (b.avgToolCalls ?? Number.POSITIVE_INFINITY) ||
        (a.avgTokens ?? Number.POSITIVE_INFINITY) - (b.avgTokens ?? Number.POSITIVE_INFINITY) ||
        a.createdAt - b.createdAt,
    );
    const baselineScore = baselineMetrics?.editableScore ?? baselineMetrics?.avgScore ?? 0;
    if (feasible.length > 0) {
      const best = feasible[0]!;
      const delta = scoreOf(best) - baselineScore;
      const reasons: string[] = [];
      reasons.push(`可行候选 ${feasible.length} 个，按可编辑均分排序（同分比较延迟 / 工具调用 / Tokens）`);
      reasons.push(
        `候选 ${best.label}（${best.name}）可编辑均分 ${scoreOf(best).toFixed(2)}，基线 ${baselineScore.toFixed(2)}（${delta >= 0 ? "+" : ""}${delta.toFixed(2)}）`,
      );
      if (best.avgLatencyMs !== undefined) reasons.push(`平均延迟 ${best.avgLatencyMs}ms`);
      if (best.avgToolCalls !== undefined) reasons.push(`平均工具调用 ${best.avgToolCalls.toFixed(2)} 次`);
      if (best.avgTokens !== undefined) reasons.push(`平均 Tokens ≈ ${best.avgTokens}`);
      const others = feasible
        .slice(1)
        .map((c) => `${c.label}（${scoreOf(c).toFixed(2)}）`)
        .join("、");
      if (others) reasons.push(`其它可行候选：${others}`);
      const promotedOnly = best.status === "promoted";
      return {
        candidateKey: best.key,
        label: best.label,
        text: promotedOnly
          ? `当前线上版本 ${best.label}：可编辑均分 ${scoreOf(best).toFixed(2)}（基线 ${baselineScore.toFixed(2)}）`
          : `推荐候选 ${best.label}：可编辑均分 ${scoreOf(best).toFixed(2)}（基线 ${baselineScore.toFixed(2)}）`,
        reasons: promotedOnly
          ? ["暂无新的可上线候选", ...reasons.slice(1)]
          : reasons,
      };
    }
    const failures = new Map<string, number>();
    for (const candidate of candidates) {
      if (candidate.status === "evaluating") continue;
      const list =
        candidate.gateReasons && candidate.gateReasons.length > 0
          ? candidate.gateReasons
          : candidate.error
            ? [candidate.error]
            : candidate.status === "infeasible"
              ? ["门禁未通过（历史评测记录缺少原因）"]
              : [];
      for (const reason of list) failures.set(reason, (failures.get(reason) ?? 0) + 1);
    }
    const top = [...failures.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([reason, count]) => `${reason}（${count} 个候选）`);
    return {
      text:
        candidates.length === 0
          ? "还没有候选：可先生成单候选并评测，或启动 GEPA 演化"
          : "暂无通过门禁的可行候选",
      reasons: top.length > 0 ? top : candidates.length > 0 ? ["候选尚未完成评测"] : [],
    };
  }

  getCycleReport(id: string, options: { baselineRunId?: string } = {}): EvalCycleReport {
    const cycle = this.requireCycle(id);
    const diagnosis = cycle.diagnosisId ? this.store.getDiagnosis(cycle.diagnosisId) ?? null : null;
    const suite = cycle.suiteId ? this.store.getSuite(cycle.suiteId) ?? null : null;
    let baselineRun: EvalRun | null = cycle.baselineRunId ? this.store.getRun(cycle.baselineRunId) : null;
    if (options.baselineRunId) {
      const override = this.store.getRun(options.baselineRunId);
      if (!override || override.candidate || (cycle.suiteId && override.suiteId !== cycle.suiteId)) {
        throw new RuntimeError("NOT_FOUND", `基线运行不存在或不属于该循环的任务集：${options.baselineRunId}`);
      }
      baselineRun = override;
    }
    const baselineMetrics = baselineRun ? this.baselineMetrics(baselineRun) : null;
    const candidates = this.buildReportCandidates(cycle, suite);
    const issues = this.buildReportIssues(diagnosis, suite, baselineRun, candidates);
    const latestEvolution = [...cycle.evolutionIds]
      .reverse()
      .map((evoId) => this.store.getEvolution(evoId))
      .find((evo): evo is EvolutionRun => Boolean(evo));
    const pareto = latestEvolution
      ? {
          evolutionId: latestEvolution.id,
          frontier: [...latestEvolution.frontier],
          ...(latestEvolution.bestCandidateId ? { bestCandidateId: latestEvolution.bestCandidateId } : {}),
        }
      : { frontier: [] };
    const recommendation = this.buildRecommendation(candidates, baselineMetrics);
    const postCheckRun = cycle.postPromotionRunId ? this.store.getRun(cycle.postPromotionRunId) : null;
    const timeline = [...cycle.events].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    return {
      cycle: this.cycleSummary(cycle),
      diagnosis,
      suite,
      baselineRun,
      baselineMetrics,
      issues,
      candidates,
      pareto,
      recommendation,
      postCheckRun,
      timeline,
    };
  }

  // -------------------------------------------------------------------------
  // Async jobs (platform-internal foundation)
  // -------------------------------------------------------------------------

  listJobs(): EvalJob[] {
    return this.jobs.list();
  }

  getJob(id: string): EvalJob {
    return this.jobs.get(id);
  }

  cancelJob(id: string): EvalJob {
    return this.jobs.cancel(id);
  }

  waitForJob(id: string): Promise<EvalJob> {
    return this.jobs.wait(id);
  }

  /** Enqueue a custom job (used by runtime-level analysis jobs) with cycle attribution. */
  enqueueJob(
    kind: EvalJobKind,
    runner: (ctx: EvalJobContext) => Promise<EvalJobResultRef>,
    meta: { cycleId?: string; targetId?: string } = {},
  ): EvalJob {
    return this.jobs.enqueue(kind, runner, meta);
  }

  runEvalAsync(input: CreateEvalRunInput): EvalJob {
    const suite = this.store.getSuite(input.suiteId);
    const cycleId = this.cycleForSuite(input.suiteId)?.id;
    const taskCount = Math.max(1, suite?.tasks.length ?? 1);
    return this.jobs.enqueue("eval_run", async (ctx) => {
      ctx.progress(0, taskCount, "准备评测");
      const run = await this.runEval(input, {
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message ?? "评测运行中"),
      });
      if (ctx.signal.aborted || run.error === "已取消") throw new Error("已取消");
      if (run.status !== "completed") {
        throw new RuntimeError("KERNEL_ERROR", run.error ?? `评测运行未完成：${run.status}`);
      }
      ctx.progress(taskCount, taskCount, "评测完成");
      return { kind: "eval_run", id: run.id };
    }, {
      ...(cycleId ? { cycleId } : {}),
      targetId: input.suiteId,
    });
  }

  evaluateProposalAsync(id: string, input: EvaluateProposalInput = {}): EvalJob {
    const proposal = this.store.getProposal(id);
    const cycleId = proposal?.cycleId ?? (proposal ? this.cycleForSuite(input.suiteId ?? proposal.suiteId)?.id : undefined);
    return this.jobs.enqueue("proposal_evaluate", async (ctx) => {
      ctx.progress(0, 1, "候选评测中");
      const result = await this.evaluateProposal(id, input, {
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message ?? "候选评测中"),
      });
      if (ctx.signal.aborted) throw new Error("已取消");
      return { kind: "eval_proposal", id: result.id };
    }, {
      ...(cycleId ? { cycleId } : {}),
      targetId: id,
    });
  }

  generateEvalCycleCandidateAsync(cycleId: string): EvalJob {
    const cycle = this.requireCycle(cycleId);
    this.assertCycleActive(cycle, "生成候选");
    if (!cycle.suiteId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有任务集");
    if (!cycle.diagnosisId) throw new RuntimeError("INVALID_COMMAND", "改进循环还没有诊断结果，无法生成分析候选");
    return this.jobs.enqueue("cycle_candidate", async (ctx) => {
      ctx.progress(0, 3, "准备生成候选");
      const proposal = await this.generateCycleCandidate(cycleId, {
        signal: ctx.signal,
        onProgress: (done, total, message) => ctx.progress(done, Math.max(total, 1), message),
      });
      if (ctx.signal.aborted) throw new Error("已取消");
      ctx.progress(3, 3, "候选评测完成");
      return { kind: "eval_proposal", id: proposal.id };
    }, { cycleId, targetId: cycleId });
  }
}

/** Report display label: 0 → A, 1 → B, … 25 → Z, 26 → AA. */
function reportCandidateLabel(index: number): string {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}
