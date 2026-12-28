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
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  EvalDiagnosis,
  EvalDiagnosisFinding,
  EvalCandidate,
  EvalCandidateKind,
  EvalCandidateTarget,
  EvalCheck,
  EvalJob,
  EvalMcpReplay,
  EvalProposal,
  EvalReplayStats,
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
  EvolutionStopReason,
  GenerateEvalCandidateInput,
  McpFixtureSet,
  RejectProposalInput,
  Scenario,
  SessionEntryView,
  UpdateEvalAdviceStatusInput,
  UpdateEvalProposalInput,
} from "@reprise-lab/protocol";
import { EVAL_MCP_REPLAY_TOOL_PATTERN, EVAL_NAME_PATTERN } from "@reprise-lab/protocol";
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
import { EvalJobManager } from "./jobs.js";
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

  updateSuite(id: string, input: EvalSuiteInput): EvalSuite {
    if (input.id !== id) throw new RuntimeError("INVALID_COMMAND", "请求体 id 与路径不一致");
    const existing = this.requireSuite(id);
    validateSuiteInput(input);
    const scenarioId = input.scenarioId ?? null;
    if (scenarioId) this.requireScenario(scenarioId);
    const suite: EvalSuite = {
      ...existing,
      id: input.id,
      name: input.name,
      description: input.description || undefined,
      passThreshold: input.passThreshold ?? 1,
      tasks: input.tasks,
      updatedAt: this.now(),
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
    const task = suite.tasks.find((t) => t.id === taskId);
    if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
    const now = this.now();
    let nextTask: EvalTask;
    if (input.checks) {
      if (input.checks.length === 0) throw new RuntimeError("INVALID_COMMAND", "至少保留一个检查项");
      validateTaskChecks(taskId, input.checks);
      const expectations: EvalTaskExpectation[] = input.checks.map((check) => ({
        check,
        source: "user",
        confirmed: true,
        confirmedAt: now,
      }));
      nextTask = { ...task, checks: input.checks, expectations };
    } else {
      const expectations: EvalTaskExpectation[] = task.checks.map((check) => {
        const existing = task.expectations?.find((e) => JSON.stringify(e.check) === JSON.stringify(check));
        return existing ? { ...existing, confirmed: true, confirmedAt: now } : { check, source: "import", confirmed: true, confirmedAt: now };
      });
      nextTask = { ...task, expectations };
    }
    const updated: EvalSuite = {
      ...suite,
      tasks: suite.tasks.map((t) => (t.id === taskId ? nextTask : t)),
      updatedAt: now,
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

  private prepareSandbox(sandbox: string, task: EvalTask, candidate: ResolvedEvalCandidate | null): void {
    mkdirSync(sandbox, { recursive: true });
    // Baseline: snapshot the live project's skill directory into the sandbox.
    const sandboxSkillsDir = path.join(sandbox, "skills");
    if (existsSync(this.store.skillsDir)) {
      cpSync(this.store.skillsDir, sandboxSkillsDir, { recursive: true });
    }
    if (candidate?.kind === "skill") {
      const file = path.join(sandboxSkillsDir, candidate.name, "SKILL.md");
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
          this.prepareSandbox(sandbox, task, candidate);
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
          });
        } catch (err) {
          trajectory = {
            stopReason: "error",
            error: err instanceof Error ? err.message : String(err),
            finalText: "",
            toolCalls: [],
          };
        }
        run.results.push(this.buildTaskResult(run.id, index, task, trajectory, this.now() - started));
        this.store.saveRun(run);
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

  async runEval(input: CreateEvalRunInput): Promise<EvalRun> {
    const suite = this.requireSuite(input.suiteId);
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const resolved = input.candidate ? resolveCandidateTarget(suite, input.candidate) : null;
    if (input.mcpMock && resolved) {
      // MCP mock: run baseline first, capture its MCP returns, then replay them for the candidate.
      const baseline = await this.executeSuiteRun(suite, scenario, null, { fixtureMode: "recorded" });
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
      });
    }
    const run = await this.executeSuiteRun(suite, scenario, resolved, { ...(input.mcpMock ? { mcpMock: true } : {}) });
    if (input.mcpMock && !resolved && run.status === "completed") {
      this.captureBaselineFixtures(run, suite);
    }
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
      updatedAt: now,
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
      ...(suite.scenarioId ? { scenarioId: suite.scenarioId } : {}),
      ...(input.origin ? { origin: { ...input.origin } } : {}),
      status: "draft",
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveProposal(proposal);
    return proposal;
  }

  updateProposal(id: string, input: UpdateEvalProposalInput): EvalProposal {
    const existing = this.requireProposal(id);
    if (existing.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不可修改");
    if (existing.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不可修改");
    const next: EvalProposal = { ...existing };
    const suiteId = input.suiteId ?? existing.suiteId;
    const suite = this.requireSuite(suiteId);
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
    delete next.evaluatedAt;
    next.updatedAt = this.now();
    this.store.saveProposal(next);
    return next;
  }

  async evaluateProposal(id: string, input: EvaluateProposalInput = {}): Promise<EvalProposal> {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不能重复评测");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不能评测");
    const suiteId = input.suiteId ?? proposal.suiteId;
    const suite = this.requireSuite(suiteId);
    const resolved = resolveCandidateTarget(suite, {
      kind: proposal.kind,
      ...(proposal.target ? { target: proposal.target } : {}),
      name: proposal.name,
      content: proposal.content,
    });
    const baselineRun = await this.runEval({ suiteId });
    let candidateRun: EvalRun;
    if (input.mcpMock) {
      const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
      const sets = this.captureBaselineFixtures(baselineRun, suite);
      const fixtureMap: Record<string, string> = {};
      for (const set of sets) {
        if (set.taskId) fixtureMap[set.taskId] = set.id;
      }
      candidateRun = await this.executeSuiteRun(suite, scenario, resolved, {
        fixtureMode: "baseline",
        fixtureSetIds: fixtureMap,
        mcpMock: true,
      });
    } else {
      candidateRun = await this.runEval({
        suiteId,
        candidate: { kind: resolved.kind, target: resolved.target, name: resolved.name, content: resolved.content },
      });
    }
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
      evaluatedAt: now,
      updatedAt: now,
    };
    if (suite.scenarioId) updated.scenarioId = suite.scenarioId;
    else delete updated.scenarioId;
    this.store.saveProposal(updated);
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
    return updated;
  }

  rejectProposal(id: string, input: RejectProposalInput = {}): EvalProposal {
    const proposal = this.requireProposal(id);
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

  /** One-off isolated model call used by analysis / reflection; never touches live sessions or MCP. */
  private async completeModelText(
    modelRef: string | null,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs = 180_000,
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
      });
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
  }): Promise<EvalDiagnosis> {
    const { input, scenario, entries, sessionId } = params;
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
    const text = await this.completeModelText(modelRef, systemPrompt, userPrompt);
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
  ): Promise<EvalProposal> {
    const diagnosis = this.requireDiagnosis(diagnosisId);
    const suite = this.requireSuite(input.suiteId);
    if (!suite.scenarioId || suite.scenarioId !== diagnosis.scenarioId) {
      throw new RuntimeError("INVALID_COMMAND", "候选生成需要绑定到诊断对应场景的任务集");
    }
    const scenario = this.requireScenario(suite.scenarioId);
    const baselineRun = await this.runEval({ suiteId: suite.id });
    if (baselineRun.status !== "completed") {
      throw new RuntimeError("INVALID_STATE", `基线运行失败：${baselineRun.error ?? baselineRun.status}`);
    }
    const systemPrompt = buildReflectionSystemPrompt();
    const userPrompt = buildReflectionUserPrompt({
      diagnosis,
      suite,
      baselineRun,
      scenario,
      scenarioPrompts: this.scenarioPrompts(scenario.id),
      globalPrompts: this.store.listActivePrompts(),
    });
    const text = await this.completeModelText(this.resolveAnalysisModel(scenario), systemPrompt, userPrompt);
    const draft = parseReflectionResponse(text);
    const proposal = this.createProposal({
      kind: draft.kind,
      ...(draft.target ? { target: draft.target } : {}),
      ...(draft.name !== undefined ? { name: draft.name } : {}),
      content: draft.content,
      suiteId: suite.id,
      ...(draft.rationale ? { rationale: draft.rationale } : {}),
      origin: { analysisId: diagnosis.id },
    });
    return this.evaluateProposal(proposal.id);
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
    const cost: { evalRuns: number; reflectionCalls: number; wallClockMs?: number } = stored.cost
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
    const progress = (message: string) => {
      opts.progress?.(cost.evalRuns, maxEvalRuns, message);
    };
    const refreshDerived = () => {
      current.frontier = computeParetoFrontier(current.candidates, suite);
      const best = pickBestCandidate(current.candidates, current.frontier);
      if (best) current.bestCandidateId = best;
      else delete current.bestCandidateId;
      save();
    };

    save();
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
        progress("运行演化基线");
        const baseline = await this.executeSuiteRun(suite, scenario, null, {
          fixtureMode: "recorded",
          evolutionRunId: current.id,
          ...(current.mcpMock ? { mcpMock: true } : {}),
        });
        cost.evalRuns += 1;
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
          return;
        }
        throwIfAborted();
        progress(`评估候选 ${candidate.id}（第 ${candidate.generation} 代）`);
        const resolved = resolveCandidateTarget(suite, {
          kind: candidate.kind,
          ...(candidate.target ? { target: candidate.target } : {}),
          ...(candidate.name !== undefined ? { name: candidate.name } : {}),
          content: candidate.content,
        });
        const run = await this.executeSuiteRun(suite, scenario, resolved, {
          ...(current.mcpMock
            ? { fixtureMode: "baseline" as const, fixtureSetIds: fixtureMap, mcpMock: true }
            : {}),
          evolutionRunId: current.id,
          candidateId: candidate.id,
        });
        cost.evalRuns += 1;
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
            progress("生成分析种子候选");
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
        progress(`第 ${generation} 代反思生成（${mode}）`);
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
    refreshDerived();
    cost.wallClockMs = elapsedWall();
    current.cost = { ...cost };
    current.finishedAt = this.now();
    this.store.saveEvolution(current);
    return current;
  }

  async runEvolution(
    input: CreateEvolutionRunInput,
    opts: { signal?: AbortSignal; progress?: (done: number, total: number, message?: string) => void } = {},
  ): Promise<EvolutionRun> {
    const { suite, scenario, diagnosis, seeds } = this.prepareEvolution(input);
    const evolution = this.newEvolutionRecord(input, scenario, "running");
    this.store.saveEvolution(evolution);
    return this.executeEvolutionRecord(evolution, suite, scenario, diagnosis, seeds, opts);
  }

  startEvolution(input: CreateEvolutionRunInput): { job: EvalJob; evolution: EvolutionRun } {
    const { suite, scenario, diagnosis, seeds } = this.prepareEvolution(input);
    const evolution = this.newEvolutionRecord(input, scenario, "queued");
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
    });
    record = { ...evolution, jobId: job.id };
    this.store.saveEvolution(record);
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
    });
    record = { ...reset, jobId: job.id };
    this.store.saveEvolution(record);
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

  runEvalAsync(input: CreateEvalRunInput): EvalJob {
    return this.jobs.enqueue("eval_run", async (ctx) => {
      ctx.progress(0, 1, "评测运行中");
      const run = await this.runEval(input);
      ctx.progress(1, 1);
      return { kind: "eval_run", id: run.id };
    });
  }

  evaluateProposalAsync(id: string, input: EvaluateProposalInput = {}): EvalJob {
    return this.jobs.enqueue("proposal_evaluate", async (ctx) => {
      ctx.progress(0, 1, "提案评测中");
      const proposal = await this.evaluateProposal(id, input);
      ctx.progress(1, 1);
      return { kind: "eval_proposal", id: proposal.id };
    });
  }
}
