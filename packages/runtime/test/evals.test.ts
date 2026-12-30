import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalCheck, EvalSuiteInput, EvalTask } from "@reprise-lab/protocol";
import {
  EvalCenter,
  EvalStore,
  ScenarioStore,
  describeCheck,
  gradeTask,
  isSafeRelativePath,
  projectSkillsDirFor,
  validateSuiteInput,
  workspaceIdFor,
  type EvalCenterKernel,
} from "../src/index.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../src/kernel/sdk.js";

let tmp: string;
let agentHome: string;
let workspace: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "agent-evals-test-"));
  agentHome = path.join(tmp, "agent-home");
  workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  const projectDir = projectSkillsDirFor(agentHome, workspaceIdFor(workspace));
  mkdirSync(path.join(projectDir, "eval-skill"), { recursive: true });
  writeFileSync(path.join(projectDir, "eval-skill", "SKILL.md"), "---\nname: eval-skill\ndescription: d\n---\n\nBASE_BAD\n");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function trajectory(partial: Partial<KernelIsolatedRunResult>): KernelIsolatedRunResult {
  return { stopReason: "completed", finalText: "", toolCalls: [], ...partial };
}

function tool(name: string, isError = false) {
  return { name, args: {}, content: "ok", isError };
}

describe("gradeTask", () => {
  const task = (checks: EvalCheck[]): EvalTask => ({ id: "t", prompt: "p", checks });

  it("requires the matching arguments on a successful call, independent of output wording", () => {
    const t = task([{ type: "tool_succeeded", name: "list", args: { page: 2 } }]);
    const wrongPage = { ...tool("list"), args: { page: 1 } };
    const failed = { ...tool("list", true), args: { page: 2 } };
    expect(gradeTask(t, trajectory({ finalText: "page 2", toolCalls: [wrongPage, failed] })).score).toBe(0);
    expect(gradeTask(t, trajectory({ toolCalls: [
      { ...tool("list"), args: { page: 2 }, content: "page 1 fallback", verifiedResult: false },
    ] })).score).toBe(0);
    expect(gradeTask(t, trajectory({ toolCalls: [{ ...tool("list"), args: { page: 2, size: 10 } }] })).passed).toBe(true);
  });

  it("excludes placeholders and unconfirmed analysis expectations of every check type from scoring", () => {
    const keyword: EvalCheck = { type: "contains", value: "done" };
    const t = task([{ type: "regex", pattern: ".+" }, keyword]);
    t.expectations = [{ check: keyword, source: "analysis", confirmed: false }];
    const run = trajectory({ finalText: "done" });
    expect(gradeTask(t, run)).toMatchObject({ score: 0, passed: false });
    t.checks.push({ type: "contains", value: "missing" });
    expect(gradeTask(t, run).score).toBe(0);
    t.expectations[0]!.confirmed = true;
    expect(gradeTask(t, run).score).toBe(0.5);

    const toolCheck: EvalCheck = { type: "tool_succeeded", name: "list", args: { page: 2 } };
    const toolTask = task([toolCheck]);
    toolTask.expectations = [{ check: toolCheck, source: "analysis", confirmed: false }];
    const toolRun = trajectory({ toolCalls: [{ ...tool("list"), args: { page: 2 } }] });
    expect(gradeTask(toolTask, toolRun)).toMatchObject({ score: 0, passed: false });
    toolTask.expectations[0]!.confirmed = true;
    expect(gradeTask(toolTask, toolRun).passed).toBe(true);
  });

  it("scores contains / not_contains / regex with case sensitivity", () => {
    const contains = gradeTask(task([{ type: "contains", value: "ANSWER" }]), trajectory({ finalText: "the answer is 42" }));
    expect(contains.checks[0].passed).toBe(false);
    expect(contains.score).toBe(0);
    const insensitive = gradeTask(
      task([{ type: "contains", value: "ANSWER", caseSensitive: false }]),
      trajectory({ finalText: "the answer is 42" }),
    );
    expect(insensitive.passed).toBe(true);
    expect(insensitive.score).toBe(1);
    const notContains = gradeTask(task([{ type: "not_contains", value: "bad" }]), trajectory({ finalText: "good output" }));
    expect(notContains.passed).toBe(true);
    const notContainsFail = gradeTask(task([{ type: "not_contains", value: "bad" }]), trajectory({ finalText: "this is bad" }));
    expect(notContainsFail.passed).toBe(false);
    expect(notContainsFail.checks[0].detail).toContain("禁止");
    const regex = gradeTask(task([{ type: "regex", pattern: "\\d{2}$" }]), trajectory({ finalText: "answer 42" }));
    expect(regex.passed).toBe(true);
    const badRegex = gradeTask(task([{ type: "regex", pattern: "(" }]), trajectory({ finalText: "x" }));
    expect(badRegex.passed).toBe(false);
    expect(badRegex.checks[0].detail).toContain("正则无效");
  });

  it("scores tool_called / tool_not_called and partial scores", () => {
    const t = task([
      { type: "tool_called", name: "read" },
      { type: "tool_not_called", name: "bash" },
      { type: "contains", value: "fixture" },
    ]);
    const ok = gradeTask(t, trajectory({ finalText: "fixture-content", toolCalls: [tool("read")] }));
    expect(ok.passed).toBe(true);
    expect(ok.score).toBe(1);
    const partial = gradeTask(t, trajectory({ finalText: "nope", toolCalls: [tool("bash")] }));
    expect(partial.passed).toBe(false);
    expect(partial.score).toBe(0);
    const half = gradeTask(
      task([{ type: "tool_called", name: "read" }, { type: "contains", value: "missing" }]),
      trajectory({ finalText: "other", toolCalls: [tool("read")] }),
    );
    expect(half.passed).toBe(false);
    expect(half.score).toBe(0.5);
    expect(half.checks[1].detail).toContain("实际输出");
    const toolDetail = gradeTask(task([{ type: "tool_called", name: "grep" }]), trajectory({ finalText: "x", toolCalls: [tool("read")] }));
    expect(toolDetail.checks[0].detail).toContain("read");
  });

  it("fails all checks and zeroes the score when the run did not complete", () => {
    const t = task([{ type: "contains", value: "ok" }]);
    const errored = gradeTask(t, trajectory({ finalText: "ok", stopReason: "error", error: "boom" }));
    expect(errored.passed).toBe(false);
    expect(errored.score).toBe(0);
    expect(errored.checks[0].passed).toBe(false);
    expect(errored.checks[0].detail).toContain("boom");
    const timeout = gradeTask(t, trajectory({ finalText: "ok", stopReason: "timeout" }));
    expect(timeout.score).toBe(0);
    expect(timeout.checks[0].detail).toContain("timeout");
  });

  it("describes checks", () => {
    expect(describeCheck({ type: "contains", value: "x" })).toBe("包含「x」");
    expect(describeCheck({ type: "not_contains", value: "x" })).toBe("不包含「x」");
    expect(describeCheck({ type: "regex", pattern: "a+", flags: "i" })).toBe("匹配 /a+/i");
    expect(describeCheck({ type: "tool_called", name: "read" })).toBe("调用工具 read");
    expect(describeCheck({ type: "tool_not_called", name: "bash" })).toBe("未调用工具 bash");
  });
});

describe("suite validation helpers", () => {
  it("accepts safe relative paths only", () => {
    expect(isSafeRelativePath("fixture.txt")).toBe(true);
    expect(isSafeRelativePath("dir/sub/a.txt")).toBe(true);
    expect(isSafeRelativePath("../escape.txt")).toBe(false);
    expect(isSafeRelativePath("a/../../b")).toBe(false);
    expect(isSafeRelativePath("/abs.txt")).toBe(false);
    expect(isSafeRelativePath("a//b")).toBe(false);
    expect(isSafeRelativePath("")).toBe(false);
  });

  it("rejects duplicate task ids, bad regex and unsafe file paths", () => {
    const base: EvalSuiteInput = {
      id: "s1",
      name: "S",
      tasks: [{ id: "t1", prompt: "p", checks: [{ type: "contains", value: "x" }] }],
    };
    expect(() => validateSuiteInput(base)).not.toThrow();
    expect(() => validateSuiteInput({ ...base, tasks: [base.tasks[0], base.tasks[0]] })).toThrow(/重复/);
    expect(() =>
      validateSuiteInput({ ...base, tasks: [{ id: "t1", prompt: "p", checks: [{ type: "regex", pattern: "(" }] }] }),
    ).toThrow(/正则/);
    expect(() =>
      validateSuiteInput({ ...base, tasks: [{ id: "t1", prompt: "p", files: { "../x": "y" }, checks: [{ type: "contains", value: "x" }] }] }),
    ).toThrow(/路径/);
  });
});

describe("EvalCenter", () => {
  function setup() {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const calls: KernelIsolatedRunInput[] = [];
    const observations: Array<{ workspace: string; skillFileExists: boolean; fixtureExists: boolean; fixtureContent: string }> = [];
    let reloads = 0;
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        calls.push(input);
        const skillFile = path.join(input.workspace, "skills", "eval-skill", "SKILL.md");
        const fixturePath = path.join(input.workspace, "fixture.txt");
        observations.push({
          workspace: input.workspace,
          skillFileExists: existsSync(skillFile),
          fixtureExists: existsSync(fixturePath),
          fixtureContent: existsSync(fixturePath) ? readFileSync(fixturePath, "utf8") : "",
        });
        const skillBody = existsSync(skillFile) ? readFileSync(skillFile, "utf8") : "";
        if (input.prompt.includes("/skill:eval-skill")) {
          if (skillBody.includes("GOOD_SKILL")) return trajectory({ finalText: "EVAL-GOOD: 按技能执行" });
          return trajectory({ finalText: "EVAL-BAD: 未按技能执行" });
        }
        if (input.prompt.includes("READ_FIXTURE")) {
          const fixture = readFileSync(path.join(input.workspace, "fixture.txt"), "utf8");
          return trajectory({ finalText: `MOCK-FINAL: ${fixture}`, toolCalls: [{ name: "read", args: { path: "fixture.txt" }, content: fixture, isError: false }] });
        }
        if (input.prompt.includes("PROMPT_TASK")) {
          return trajectory({ finalText: input.promptAppend?.includes("PROMPT_GOOD") ? "PROMPT-GOOD: applied" : "PROMPT-BASE: none" });
        }
        return trajectory({ finalText: "MOCK" });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      reloadLiveSessions: async () => {
        reloads += 1;
      },
    });
    return { store, center, calls, observations, reloads: () => reloads };
  }

  const skillSuite = (): EvalSuiteInput => ({
    id: "golden",
    name: "黄金任务集",
    description: "skill + fixture",
    tasks: [
      { id: "skill-answer", name: "技能回答", skill: "eval-skill", prompt: "回答评测问题", checks: [{ type: "contains", value: "EVAL-GOOD" }] },
      {
        id: "fixture-read",
        name: "读沙箱文件",
        prompt: "READ_FIXTURE",
        files: { "fixture.txt": "fixture-content" },
        checks: [
          { type: "contains", value: "fixture-content" },
          { type: "tool_called", name: "read" },
        ],
      },
    ],
  });

  const promptSuite = (): EvalSuiteInput => ({
    id: "golden-prompt",
    name: "提示词任务集",
    tasks: [{ id: "prompt-answer", prompt: "PROMPT_TASK 回答", checks: [{ type: "contains", value: "PROMPT-GOOD" }] }],
  });

  it("runs baseline in an isolated sandbox and cleans it up", async () => {
    const { center, calls, observations } = setup();
    const suite = center.createSuite(skillSuite());
    expect(center.getSuite("golden").id).toBe(suite.id);
    const run = await center.runEval({ suiteId: "golden" });
    expect(run.status).toBe("completed");
    expect(run.candidate).toBeNull();
    expect(run.score).toBe(0.5);
    expect(run.passed).toBe(false);
    expect(run.results).toHaveLength(2);
    const t1 = run.results.find((r) => r.taskId === "skill-answer")!;
    expect(t1.score).toBe(0);
    expect(t1.passed).toBe(false);
    expect(t1.finalText).toContain("EVAL-BAD");
    expect(t1.checks[0].detail).toContain("实际输出");
    const t2 = run.results.find((r) => r.taskId === "fixture-read")!;
    expect(t2.score).toBe(1);
    expect(t2.passed).toBe(true);
    expect(t2.toolCalls).toEqual(["read"]);
    expect(t2.finalText).toContain("fixture-content");

    // The skill prompt was prefixed with /skill:<name> and the sandbox received a copy of active skills + task files.
    expect(calls[0].prompt).toBe("/skill:eval-skill 回答评测问题");
    expect(calls[1].prompt).toBe("READ_FIXTURE");
    expect(observations[0].skillFileExists).toBe(true);
    expect(observations[0].workspace.startsWith(path.join(agentHome, "evals", "sandbox"))).toBe(true);
    expect(observations[0].workspace.startsWith(workspace + path.sep)).toBe(false);
    expect(observations[1].fixtureExists).toBe(true);
    expect(observations[1].fixtureContent).toBe("fixture-content");
    // Sandboxes are removed after the run and never touch the live workspace.
    for (const call of calls) expect(existsSync(call.workspace)).toBe(false);
    expect(existsSync(path.join(workspace, "fixture.txt"))).toBe(false);

    expect(center.getRun(run.id).score).toBe(0.5);
    expect(center.listRuns().map((r) => r.id)).toContain(run.id);
  });

  it("evaluates two versions of a skill with comparable scores and gates promotion", async () => {
    const { center, store, reloads } = setup();
    center.createSuite(skillSuite());

    const good = center.createProposal({
      kind: "skill",
      target: "global_skill",
      name: "eval-skill",
      suiteId: "golden",
      content: "---\nname: eval-skill\ndescription: v2\n---\n\nGOOD_SKILL\n",
      rationale: "v2 更准确",
    });
    expect(good.status).toBe("draft");
    const evaluated = await center.evaluateProposal(good.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.baselineScore).toBe(0.5);
    expect(evaluated.evalScore).toBe(1);
    expect(evaluated.gatePassed).toBe(true);
    expect(evaluated.baselineRunId).toBeTruthy();
    expect(evaluated.evalRunId).toBeTruthy();
    expect(center.getRun(evaluated.baselineRunId!).score).toBe(0.5);
    expect(center.getRun(evaluated.evalRunId!).score).toBe(1);
    expect(center.getRun(evaluated.evalRunId!).passed).toBe(true);
    expect(center.getRun(evaluated.evalRunId!).candidateContent).toContain("GOOD_SKILL");

    const promoted = await center.approveProposal(good.id);
    expect(promoted.status).toBe("promoted");
    expect(promoted.promotedAt).toBeGreaterThan(0);
    expect(promoted.promotedPath).toBe(path.join(projectSkillsDirFor(agentHome, workspaceIdFor(workspace)), "eval-skill", "SKILL.md"));
    expect(promoted.previousContent).toContain("BASE_BAD");
    expect(promoted.gitCommit).toBeUndefined();
    expect(reloads()).toBe(1);
    expect(readFileSync(promoted.promotedPath!, "utf8")).toBe(good.content);
    await expect(center.approveProposal(good.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(center.evaluateProposal(good.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(() => center.updateProposal(good.id, { content: "x" })).toThrow(/不可修改/);

    // A bad candidate scores below the baseline threshold and is rejected by the gate.
    const bad = center.createProposal({
      kind: "skill",
      target: "global_skill",
      name: "eval-skill",
      suiteId: "golden",
      content: "---\nname: eval-skill\ndescription: v3\n---\n\nBASE_BAD\n",
    });
    const badEvaluated = await center.evaluateProposal(bad.id);
    expect(badEvaluated.status).toBe("failed");
    expect(badEvaluated.gatePassed).toBe(false);
    expect(badEvaluated.baselineScore).toBe(1);
    expect(badEvaluated.evalScore).toBe(0.5);
    await expect(center.approveProposal(bad.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(readFileSync(promoted.promotedPath!, "utf8")).toBe(good.content);

    const rejected = center.rejectProposal(bad.id, { reason: "分数低于基线" });
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejectReason).toBe("分数低于基线");
    expect(() => center.rejectProposal(bad.id)).toThrow(/已驳回/);
    await expect(center.approveProposal(bad.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(center.evaluateProposal(bad.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("blocks approving drafts without evaluation and resets evaluation after edits", async () => {
    const { center } = setup();
    center.createSuite(skillSuite());
    const draft = center.createProposal({
      kind: "skill",
      target: "global_skill",
      name: "eval-skill",
      suiteId: "golden",
      content: "---\nname: eval-skill\ndescription: v1\n---\n\nGOOD_SKILL\n",
    });
    await expect(center.approveProposal(draft.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    const passed = await center.evaluateProposal(draft.id);
    expect(passed.status).toBe("passed");
    const edited = center.updateProposal(draft.id, {
      content: "---\nname: eval-skill\ndescription: v1\n---\n\nGOOD_SKILL v2\n",
    });
    expect(edited.status).toBe("draft");
    expect(edited.evalScore).toBeUndefined();
    expect(edited.gatePassed).toBeUndefined();
    await expect(center.approveProposal(draft.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(center.getProposal(draft.id).status).toBe("draft");
  });

  it("evaluates prompt candidates, writes active prompts and uses active prompts as baseline", async () => {
    const { center, store, calls } = setup();
    center.createSuite(promptSuite());
    const baseline = await center.runEval({ suiteId: "golden-prompt" });
    expect(baseline.score).toBe(0);
    expect(calls[0].promptAppend).toBeUndefined();

    const proposal = center.createProposal({
      kind: "prompt",
      target: "global_prompt",
      name: "style",
      suiteId: "golden-prompt",
      content: "PROMPT_GOOD 请以 PROMPT-GOOD 开头回答",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.baselineScore).toBe(0);
    expect(evaluated.evalScore).toBe(1);
    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    expect(promoted.previousContent).toBeNull();
    expect(promoted.promotedPath).toBe(path.join(agentHome, "agent", "prompts", "style.md"));
    expect(promoted.gitCommit).toBeUndefined();
    expect(store.readActivePrompt("style")).toBe(proposal.content);
    expect(store.listActivePrompts().map((p) => p.name)).toContain("style");

    // Baseline now includes the active prompt; a candidate that breaks it fails the gate.
    const regress = center.createProposal({ kind: "prompt", target: "global_prompt", name: "style", suiteId: "golden-prompt", content: "PROMPT_BAD 请回答" });
    const regressEval = await center.evaluateProposal(regress.id);
    expect(regressEval.baselineScore).toBe(1);
    expect(regressEval.evalScore).toBe(0);
    expect(regressEval.gatePassed).toBe(false);
    expect(regressEval.status).toBe("failed");
    // Candidate prompt replaces the active prompt with the same name for its run.
    const candidateCall = calls.find((c) => c.promptAppend?.includes("PROMPT_BAD"));
    expect(candidateCall).toBeTruthy();
    expect(candidateCall!.promptAppend).not.toContain("PROMPT_GOOD");

    // A new prompt name combines with the active prompt and equal scores pass the gate.
    const extra = center.createProposal({ kind: "prompt", target: "global_prompt", name: "extra", suiteId: "golden-prompt", content: "额外要求" });
    const extraEval = await center.evaluateProposal(extra.id);
    expect(extraEval.baselineScore).toBe(1);
    expect(extraEval.evalScore).toBe(1);
    expect(extraEval.gatePassed).toBe(true);
    const extraCall = calls.find((c) => c.promptAppend?.includes("额外要求"));
    expect(extraCall!.promptAppend).toContain("PROMPT_GOOD");
    expect(extraCall!.promptAppend).toContain("额外要求");
  });

  it("supports suite CRUD, validation errors and 404 semantics", async () => {
    const { center } = setup();
    center.createSuite(skillSuite());
    expect(() => center.createSuite(skillSuite())).toThrow(/已存在/);
    expect(() =>
      center.updateSuite("golden", { ...skillSuite(), id: "other" }),
    ).toThrow(/不一致/);
    const updated = center.updateSuite("golden", {
      ...skillSuite(),
      name: "改名",
      passThreshold: 0.5,
      description: "",
    });
    expect(updated.name).toBe("改名");
    expect(updated.passThreshold).toBe(0.5);
    expect(updated.description).toBeUndefined();
    expect(center.listSuites().map((s) => s.id)).toContain("golden");
    expect(() => center.getSuite("nope")).toThrow(/不存在/);
    expect(() => center.deleteSuite("nope")).toThrow(/不存在/);
    // A lower passThreshold accepts a partially passing suite.
    const relaxed = await center.runEval({ suiteId: "golden" });
    expect(relaxed.score).toBe(0.5);
    expect(relaxed.passed).toBe(true);
    center.deleteSuite("golden");
    expect(() => center.getSuite("golden")).toThrow(/不存在/);
    await expect(center.runEval({ suiteId: "golden" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(() => center.getRun("run_missing")).toThrow(/不存在/);
    expect(() => center.getProposal("prop_missing")).toThrow(/不存在/);
    expect(() => center.createProposal({ kind: "skill", target: "global_skill", name: "x", suiteId: "missing", content: "c" })).toThrow(/不存在/);
  });
});

describe("skill candidates shadowing same-named user skills", () => {
  function setupScenarioEval() {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({ id: "sc", name: "场景", model: "mock/mock-1", skills: ["user-skill"], systemPrompt: "" });
    const agentSkillDir = path.join(agentHome, "agent", "skills", "user-skill");
    mkdirSync(path.join(agentSkillDir, "scripts"), { recursive: true });
    writeFileSync(path.join(agentSkillDir, "SKILL.md"), "---\nname: user-skill\ndescription: d\n---\n\nORIGINAL\n");
    writeFileSync(path.join(agentSkillDir, "scripts", "run.py"), "print('ok')\n");
    const observations: Array<{ content: string; hasScript: boolean }> = [];
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        const dir = path.join(input.workspace, "skills", "user-skill");
        const skillFile = path.join(dir, "SKILL.md");
        if (!existsSync(skillFile)) return trajectory({ finalText: "BASE: not overridden" });
        const content = readFileSync(skillFile, "utf8");
        observations.push({ content, hasScript: existsSync(path.join(dir, "scripts", "run.py")) });
        return trajectory({ finalText: content.includes("CANDIDATE") ? "FIXED" : "BASE" });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
    });
    return { store, scenarios, center, observations };
  }

  it("evaluates the candidate SKILL.md with the base skill's scripts copied into the sandbox and promotion", async () => {
    const { store, scenarios, center, observations } = setupScenarioEval();
    center.createSuite({
      id: "sc-suite",
      name: "场景任务集",
      scenarioId: "sc",
      tasks: [{ id: "t", prompt: "p", checks: [{ type: "contains", value: "FIXED" }] }],
    });
    const candidateContent = "---\nname: user-skill\ndescription: d\n---\n\nCANDIDATE\n";
    const proposal = center.createProposal({ kind: "skill", target: "scenario_skill", name: "user-skill", content: candidateContent, suiteId: "sc-suite" });
    expect(proposal.target).toBe("scenario_skill");
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.baselineScore).toBe(0);
    expect(evaluated.evalScore).toBe(1);
    expect(evaluated.gatePassed).toBe(true);
    expect(observations).toContainEqual({ content: candidateContent, hasScript: true });

    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    expect(readFileSync(promoted.promotedPath!, "utf8")).toBe(candidateContent);
    // Scripts from the user-level skill are carried over so the scenario override keeps working.
    expect(existsSync(path.join(scenarios.skillDir("sc"), "user-skill", "scripts", "run.py"))).toBe(true);
    expect(existsSync(path.join(store.skillsDir, "user-skill"))).toBe(false);
  });
});
