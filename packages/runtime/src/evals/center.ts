// ---------------------------------------------------------------------------
// Eval center — golden task suites, isolated candidate evaluation, proposals,
// approval gate and promotion (ADR-006). Kernel adapter performs the sandboxed
// pi session run via `kernel.runIsolated`.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CreateEvalProposalInput,
  CreateEvalRunInput,
  EvalProposal,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  EvalTask,
  EvalTaskResult,
  EvaluateProposalInput,
  RejectProposalInput,
  Scenario,
  UpdateEvalProposalInput,
} from "@reprise-lab/protocol";
import { EVAL_MCP_REPLAY_TOOL_PATTERN } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../kernel/sdk.js";
import type { ScenarioStore } from "../scenarios/store.js";
import { gradeTask } from "./grader.js";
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

export function validateSuiteInput(input: EvalSuiteInput): void {
  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (seen.has(task.id)) throw new RuntimeError("INVALID_COMMAND", `任务 id 重复：${task.id}`);
    seen.add(task.id);
    for (const check of task.checks) {
      if (check.type === "regex") {
        try {
          new RegExp(check.pattern, check.flags);
        } catch (err) {
          throw new RuntimeError("INVALID_COMMAND", `任务 ${task.id} 的正则无效：${err instanceof Error ? err.message : String(err)}`);
        }
      }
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

  constructor(options: EvalCenterOptions) {
    this.kernel = options.kernel;
    this.store = options.store;
    this.reloadLiveSessions = options.reloadLiveSessions;
    this.scenarios = options.scenarios;
    this.refreshScenarioSessions = options.refreshScenarioSessions;
    this.resolveModel = options.resolveModel ?? ((scenario) => scenario?.model ?? null);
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
    const now = Date.now();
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
      updatedAt: Date.now(),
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

  private buildPromptAppend(
    candidatePrompt: { name: string; content: string } | null,
    scenario: Scenario | null,
  ): string {
    const parts: string[] = [];
    for (const active of this.store.listActivePrompts()) {
      if (candidatePrompt && active.name === candidatePrompt.name) continue;
      const content = active.content.trim();
      if (content) parts.push(content);
    }
    if (scenario) {
      const rule = scenario.systemPrompt.trim();
      if (rule) parts.push(rule);
      for (const snippet of this.scenarioPrompts(scenario.id)) {
        if (candidatePrompt && snippet.name === candidatePrompt.name) continue;
        const content = snippet.content.trim();
        if (content) parts.push(content);
      }
    }
    if (candidatePrompt) {
      const content = candidatePrompt.content.trim();
      if (content) parts.push(content);
    }
    return parts.join("\n\n");
  }

  private prepareSandbox(sandbox: string, task: EvalTask, candidate: CreateEvalRunInput["candidate"]): void {
    mkdirSync(sandbox, { recursive: true });
    // Baseline: snapshot the live project's skill directory into the sandbox.
    if (existsSync(this.store.skillsDir)) {
      mkdirSync(path.join(sandbox, ".pi"), { recursive: true });
      cpSync(this.store.skillsDir, path.join(sandbox, ".pi", "skills"), { recursive: true });
    }
    if (candidate?.kind === "skill") {
      const file = path.join(sandbox, ".pi", "skills", candidate.name, "SKILL.md");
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

  private buildTaskResult(task: EvalTask, trajectory: KernelIsolatedRunResult, durationMs: number): EvalTaskResult {
    const graded = gradeTask(task, trajectory);
    const errorText =
      trajectory.stopReason !== "completed"
        ? `stopReason=${trajectory.stopReason}${trajectory.error ? `：${trajectory.error}` : ""}`
        : trajectory.error;
    const finalText = trajectory.finalText.trim();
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
    };
  }

  async runEval(input: CreateEvalRunInput): Promise<EvalRun> {
    const suite = this.requireSuite(input.suiteId);
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const candidate = input.candidate;
    const run: EvalRun = {
      id: genId("run"),
      suiteId: suite.id,
      suiteName: suite.name,
      ...(scenario ? { scenarioId: scenario.id } : {}),
      candidate: candidate ? { kind: candidate.kind, name: candidate.name } : null,
      candidateContent: candidate ? candidate.content : null,
      status: "running",
      startedAt: Date.now(),
      results: [],
    };
    this.store.saveRun(run);
    const runDir = path.join(this.store.sandboxDir, run.id);
    try {
      mkdirSync(runDir, { recursive: true });
      const promptAppend = this.buildPromptAppend(
        candidate?.kind === "prompt" ? { name: candidate.name, content: candidate.content } : null,
        scenario,
      );
      const modelRef = scenario ? this.resolveModel(scenario) : null;
      // A scenario's skill whitelist also admits the candidate skill so it can be evaluated before promotion.
      const scenarioSkills =
        scenario && scenario.skills !== null
          ? [...new Set([...scenario.skills, ...(candidate?.kind === "skill" ? [candidate.name] : [])])]
          : null;
      const scenarioSkillDir = scenario && this.scenarios ? this.scenarios.skillDir(scenario.id) : null;
      for (let index = 0; index < suite.tasks.length; index++) {
        const task = suite.tasks[index];
        const taskDir = path.join(runDir, `task-${index + 1}`);
        const sandbox = path.join(taskDir, "workspace");
        const sessionsDir = path.join(taskDir, "sessions");
        const started = Date.now();
        let trajectory: KernelIsolatedRunResult;
        try {
          this.prepareSandbox(sandbox, task, candidate);
          const prompt = task.skill
            ? task.prompt.startsWith("/skill:")
              ? task.prompt
              : `/skill:${task.skill} ${task.prompt}`
            : task.prompt;
          trajectory = await this.kernel.runIsolated({
            workspace: sandbox,
            sessionsDir,
            prompt,
            ...(promptAppend ? { promptAppend } : {}),
            ...(modelRef ? { model: modelRef } : {}),
            ...(scenario ? { scenarioSkills, scenarioSkillDir } : {}),
            ...(task.mcpReplay && task.mcpReplay.length > 0 ? { mcpReplay: task.mcpReplay } : {}),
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
        run.results.push(this.buildTaskResult(task, trajectory, Date.now() - started));
        this.store.saveRun(run);
      }
      const total = run.results.length > 0 ? run.results.reduce((sum, r) => sum + r.score, 0) / run.results.length : 0;
      const score = round4(total);
      const passed =
        run.results.length === suite.tasks.length &&
        !run.results.some((r) => Boolean(r.error)) &&
        score >= (suite.passThreshold ?? 1);
      run.score = score;
      run.passed = passed;
      run.status = "completed";
      run.finishedAt = Date.now();
    } catch (err) {
      run.status = "failed";
      run.error = err instanceof Error ? err.message : String(err);
      run.finishedAt = Date.now();
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
    this.store.saveRun(run);
    return run;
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
    const now = Date.now();
    const proposal: EvalProposal = {
      id: genId("prop"),
      kind: input.kind,
      name: input.name,
      content: input.content,
      ...(input.rationale ? { rationale: input.rationale } : {}),
      suiteId: input.suiteId,
      ...(suite.scenarioId ? { scenarioId: suite.scenarioId } : {}),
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
    if (input.name !== undefined) next.name = input.name;
    if (input.content !== undefined) next.content = input.content;
    if (input.suiteId !== undefined) next.suiteId = input.suiteId;
    const suite = this.requireSuite(next.suiteId);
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
    next.updatedAt = Date.now();
    this.store.saveProposal(next);
    return next;
  }

  async evaluateProposal(id: string, input: EvaluateProposalInput = {}): Promise<EvalProposal> {
    const proposal = this.requireProposal(id);
    if (proposal.status === "promoted") throw new RuntimeError("INVALID_STATE", "已晋升的提案不能重复评测");
    if (proposal.status === "rejected") throw new RuntimeError("INVALID_STATE", "已驳回的提案不能评测");
    const suiteId = input.suiteId ?? proposal.suiteId;
    const suite = this.requireSuite(suiteId);
    const baselineRun = await this.runEval({ suiteId });
    const candidateRun = await this.runEval({
      suiteId,
      candidate: { kind: proposal.kind, name: proposal.name, content: proposal.content },
    });
    const baselineScore = baselineRun.score ?? 0;
    const evalScore = candidateRun.score ?? 0;
    const gatePassed = candidateRun.status === "completed" && candidateRun.passed === true && evalScore >= baselineScore;
    const updated: EvalProposal = {
      ...proposal,
      suiteId,
      status: gatePassed ? "passed" : "failed",
      baselineRunId: baselineRun.id,
      evalRunId: candidateRun.id,
      baselineScore,
      evalScore,
      gatePassed,
      evaluatedAt: Date.now(),
      updatedAt: Date.now(),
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
    if (!run || run.status !== "completed" || run.passed !== true) {
      throw new RuntimeError("INVALID_STATE", "评测记录未通过门禁，不能晋升");
    }
    if (
      !run.candidate ||
      run.candidate.kind !== proposal.kind ||
      run.candidate.name !== proposal.name ||
      run.candidateContent !== proposal.content
    ) {
      throw new RuntimeError("INVALID_STATE", "评测记录与当前提案内容不一致，请重新评测");
    }
    if (proposal.baselineScore !== undefined && (run.score ?? 0) < proposal.baselineScore) {
      throw new RuntimeError("INVALID_STATE", "候选分数低于基线分数，不能晋升");
    }

    const suite = this.requireSuite(proposal.suiteId);
    const scenario = suite.scenarioId ? this.requireScenario(suite.scenarioId) : null;
    const previousContent = scenario
      ? proposal.kind === "skill"
        ? this.scenarios?.readSkill(scenario.id, proposal.name) ?? null
        : this.scenarios?.readPrompt(scenario.id, proposal.name) ?? null
      : proposal.kind === "skill"
        ? this.store.readSkill(proposal.name)
        : this.store.readActivePrompt(proposal.name);
    let promotedPath: string;
    let gitCommit: string | undefined;
    let gitError: string | undefined;
    if (scenario) {
      // Scenario-scoped promotion (ADR-013): write into $AGENT_HOME/scenarios/<id>/{skills,prompts};
      // workspace git and global prompt directories are not touched.
      if (proposal.kind === "skill") {
        promotedPath = this.scenarios!.writeSkill(scenario.id, proposal.name, proposal.content);
        let whitelistChanged = false;
        if (scenario.skills !== null && !scenario.skills.includes(proposal.name)) {
          // A promoted skill must be visible in a whitelist-restricted scenario.
          this.scenarios!.update(scenario.id, {
            id: scenario.id,
            name: scenario.name,
            description: scenario.description,
            model: scenario.model,
            mcpServers: scenario.mcpServers,
            skills: [...scenario.skills, proposal.name],
            permissions: scenario.permissions,
            systemPrompt: scenario.systemPrompt,
          });
          whitelistChanged = true;
        }
        if (whitelistChanged && this.refreshScenarioSessions) await this.refreshScenarioSessions(scenario.id);
        else await this.reloadLiveSessions();
      } else {
        promotedPath = this.scenarios!.writePrompt(scenario.id, proposal.name, proposal.content);
      }
    } else if (proposal.kind === "skill") {
      promotedPath = this.store.writeSkill(proposal.name, proposal.content);
      const git = this.tryGitPromote(promotedPath, `promote(skill): ${proposal.name} (${proposal.id})`);
      if (git.commit) gitCommit = git.commit;
      if (git.error) gitError = git.error;
      await this.reloadLiveSessions();
    } else {
      promotedPath = this.store.writeActivePrompt(proposal.name, proposal.content);
    }
    const updated: EvalProposal = {
      ...proposal,
      status: "promoted",
      promotedAt: Date.now(),
      promotedPath,
      previousContent,
      updatedAt: Date.now(),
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
      updatedAt: Date.now(),
    };
    this.store.saveProposal(updated);
    return updated;
  }
}
