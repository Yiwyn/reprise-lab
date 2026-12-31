import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVAL_GRADING_VERSION } from "@reprise-lab/protocol";
import type {
  EvalCheck,
  EvalJob,
  EvalMcpReplay,
  EvalRun,
  EvalSuite,
  EvalSuiteInput,
  EvalTaskResult,
  SessionEntryView,
} from "@reprise-lab/protocol";
import {
  EVAL_GATE_EPSILON,
  EvalCenter,
  EvalJobManager,
  EvalStore,
  evaluateGate,
  extractEvalTasksFromSession,
  gradeTask,
  McpReplaySession,
  projectSkillsDirFor,
  ScenarioStore,
  workspaceIdFor,
  type EvalCenterKernel,
} from "../src/index.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../src/kernel/sdk.js";

function trajectory(partial: Partial<KernelIsolatedRunResult>): KernelIsolatedRunResult {
  return { stopReason: "completed", finalText: "", toolCalls: [], ...partial };
}

let tmp: string;
let agentHome: string;
let workspace: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "evals-v2-test-"));
  agentHome = path.join(tmp, "agent-home");
  workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// from-session selection (turnRange / timeRange), context, split, expectations
// ---------------------------------------------------------------------------

describe("extractEvalTasksFromSession — multi-turn selection (Phase 1)", () => {
  const user = (id: string, text: string, ts = 0): SessionEntryView => ({
    id,
    parentId: null,
    ts,
    author: "user",
    blocks: [{ type: "text", text }],
  });
  const assistant = (id: string, blocks: SessionEntryView["blocks"], ts = 0): SessionEntryView => ({
    id,
    parentId: null,
    ts,
    author: "assistant",
    blocks,
  });
  const tool = (id: string, callId: string, toolName: string, content: string, isError = false, ts = 0): SessionEntryView => ({
    id,
    parentId: null,
    ts,
    author: "tool",
    blocks: [{ type: "tool_result", toolCallId: callId, toolName, content, isError }],
  });

  const entries: SessionEntryView[] = [
    user("u1", "第一轮：查客户", 100),
    assistant(
      "a1",
      [
        { type: "text", text: "第一轮回答" },
        { type: "tool_call", id: "c1", name: "mcp__crm__get_customer", arguments: { id: "C-1" } },
        { type: "tool_call", id: "c0", name: "read", arguments: { path: "a.txt" } },
      ],
      110,
    ),
    tool("t1", "c1", "mcp__crm__get_customer", "客户 C-1 是张三", false, 120),
    user("u2", "第二轮：查订单", 200),
    assistant("a2", [{ type: "tool_call", id: "c2", name: "mcp__crm__get_order", arguments: { id: "A-1" } }], 210),
    tool("t2", "c2", "mcp__crm__get_order", "订单 A-1 已发货", false, 220),
    assistant("a3", [{ type: "text", text: "第二轮回答" }], 230),
    user("u3", "第三轮：继续", 300),
    assistant("a4", [{ type: "text", text: "第三轮回答" }], 310),
  ];

  it("selects a turn range, carries prior context and records provenance/expectations", () => {
    const checks: EvalCheck[] = [{ type: "contains", value: "已发货", caseSensitive: false }];
    const tasks = extractEvalTasksFromSession(entries, {
      turnRange: { from: 2, to: 3 },
      sessionId: "s_rsi",
      split: "target",
      checks,
      now: 999,
    });
    expect(tasks.map((t) => t.id)).toEqual(["turn-2", "turn-3"]);
    const t2 = tasks[0]!;
    expect(t2.prompt).toBe("第二轮：查订单");
    expect(t2.context).toEqual([
      { role: "user", text: "第一轮：查客户" },
      { role: "assistant", text: "第一轮回答" },
    ]);
    expect(t2.source).toEqual({
      sessionId: "s_rsi",
      entryIds: ["u2", "a2", "t2", "a3"],
      turnRange: { from: 2, to: 3 },
      importedAt: 999,
    });
    expect(t2.split).toBe("target");
    expect(t2.mcpReplay).toEqual([
      { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货", callId: "c2" },
    ]);
    // Failure (target) imports do not blindly add recorded-tool checks by default.
    expect(t2.checks).toEqual(checks);
    expect(t2.expectations).toEqual([{ check: checks[0], source: "user", confirmed: true, confirmedAt: 999 }]);

    const t3 = tasks[1]!;
    expect(t3.prompt).toBe("第三轮：继续");
    expect(t3.context?.map((m) => m.text)).toEqual(["第一轮：查客户", "第一轮回答", "第二轮：查订单", "第二轮回答"]);
    expect(t3.mcpReplay).toBeUndefined();
    expect(t3.source?.entryIds).toEqual(["u3", "a4"]);
    expect(t3.checks).toEqual(checks);
  });

  it("supports time ranges and explicit recorded-tool auto checks (with unconfirmed import expectations)", () => {
    const byTime = extractEvalTasksFromSession(entries, { timeRange: { from: 150, to: 250 }, sessionId: "s_rsi", now: 1 });
    expect(byTime.map((t) => t.id)).toEqual(["turn-2"]);

    const checks: EvalCheck[] = [{ type: "contains", value: "已发货" }];
    const withTools = extractEvalTasksFromSession(entries, {
      turnRange: { from: 2, to: 2 },
      split: "regression",
      checks,
      now: 5,
    });
    expect(withTools[0]!.checks).toEqual([checks[0], { type: "tool_called", name: "mcp__crm__get_order" }]);
    expect(withTools[0]!.expectations).toEqual([
      { check: checks[0], source: "user", confirmed: true, confirmedAt: 5 },
      { check: { type: "tool_called", name: "mcp__crm__get_order" }, source: "import", confirmed: false },
    ]);
  });

  it("skips target imports without a verifiable success condition, and validates ranges", () => {
    const none = extractEvalTasksFromSession(entries, { turnRange: { from: 2, to: 2 }, split: "target", now: 7 });
    expect(none).toEqual([]);
    expect(() => extractEvalTasksFromSession(entries, { turnRange: { from: 3, to: 2 } })).toThrow(/轮次范围/);
    expect(() =>
      extractEvalTasksFromSession(entries, { turnRange: { from: 1, to: 2 }, timeRange: { from: 0, to: 1 } }),
    ).toThrow(/不能同时/);
    expect(extractEvalTasksFromSession(entries, { turnRange: { from: 9, to: 10 } })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Grader vector, run vectors, artifacts, replay stats, MCP root-cause isolation
// ---------------------------------------------------------------------------

describe("evals v2 run vectors, artifacts, replay stats and MCP root-cause isolation", () => {
  function setup({ unverifiedReplay = false } = {}) {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const calls: KernelIsolatedRunInput[] = [];
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        calls.push(input);
        const cand = (input.promptAppend ?? "").includes("CAND_GOOD");
        if (input.prompt === "REG_QUESTION") {
          return trajectory({
            finalText: `OK ${"x".repeat(5000)}`,
            toolCalls: [{ name: "read", args: {}, content: "ok", isError: false }],
            replay: { calls: 2, exact: unverifiedReplay ? 1 : 2, noArgs: unverifiedReplay ? 1 : 0, fallback: 0, misses: 0 },
          });
        }
        if (input.prompt === "TARGET_QUESTION") return trajectory({ finalText: cand ? "FIX" : "no" });
        return trajectory({
          finalText: "MCP_BAD",
          toolCalls: [{ name: "mcp__crm__get_order", args: { id: "A-1" }, content: "订单已发货", isError: false }],
        });
      },
    };
    const center = new EvalCenter({ kernel, store, reloadLiveSessions: async () => {} });
    return { store, center, calls };
  }

  const suiteInput = (): EvalSuiteInput => ({
    id: "v2",
    name: "v2 套件",
    tasks: [
      { id: "reg", prompt: "REG_QUESTION", split: "regression", checks: [{ type: "contains", value: "OK" }] },
      { id: "target", prompt: "TARGET_QUESTION", split: "target", checks: [{ type: "contains", value: "FIX" }] },
      { id: "mcp-blocked", prompt: "MCP_QUESTION", rootCause: "mcp", checks: [{ type: "contains", value: "MCP_OK" }] },
    ],
  });

  it("records per-task vectors, editable score, blocked-by-MCP ids, replay stats and full trajectory artifacts", async () => {
    const { center, store } = setup({ unverifiedReplay: true });
    center.createSuite(suiteInput());
    const run = await center.runEval({ suiteId: "v2" });
    expect(run.status).toBe("completed");
    expect(run.score).toBe(0.3333);
    expect(run.passed).toBe(false);
    expect(run.scoreVector).toEqual({ reg: 1, target: 0, "mcp-blocked": 0 });
    expect(run.editableScore).toBe(0.5);
    expect(run.blockedByMcp).toEqual(["mcp-blocked"]);
    expect(run.mcpReplaySource).toBe("none");
    expect(run.replay).toEqual({ calls: 2, exact: 1, noArgs: 1, fallback: 0, misses: 0 });

    const reg = run.results.find((r) => r.taskId === "reg")!;
    expect(reg.vector).toEqual({ "0:contains": 1 });
    expect(reg.replay).toEqual({ calls: 2, exact: 1, noArgs: 1, fallback: 0, misses: 0 });
    expect(reg.traceRef).toMatch(/^artifacts\/run_[a-z0-9]+\/task-0\.json$/);
    const artifact = store.readArtifact(reg.traceRef!) as { finalText: string; toolCalls: unknown[] };
    expect(artifact.finalText.length).toBeGreaterThan(5000);
    expect(artifact.toolCalls).toHaveLength(1);
    expect(reg.finalText?.endsWith("…")).toBe(true);
    expect(run.results.find((r) => r.taskId === "target")!.vector).toEqual({ "0:contains": 0 });
    const blocked = run.results.find((r) => r.taskId === "mcp-blocked")!;
    expect(blocked.rootCause).toBe("mcp");
    expect(blocked.capturedMcpReplay).toEqual([
      { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单已发货" },
    ]);
    expect(run.capturedMcpReplay).toHaveLength(1);
  });

  it("gates on editable tasks only: MCP root-cause tasks do not block promotion", async () => {
    const { center } = setup();
    center.createSuite(suiteInput());
    const proposal = center.createProposal({
      kind: "prompt",
      target: "global_prompt",
      name: "cand",
      suiteId: "v2",
      content: "CAND_GOOD",
    });
    expect(proposal.target).toBe("global_prompt");
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.gatePassed).toBe(true);
    expect(evaluated.baselineScore).toBe(0.3333);
    expect(evaluated.evalScore).toBe(0.6667);
    const candidateRun = center.getRun(evaluated.evalRunId!);
    expect(candidateRun.passed).toBe(false); // raw mean over all tasks < 1
    expect(candidateRun.editableScore).toBe(1);
    expect(candidateRun.blockedByMcp).toEqual(["mcp-blocked"]);
    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    expect(readFileSync(promoted.promotedPath!, "utf8")).toBe("CAND_GOOD");
  });

  it("rechecks stored replay evidence before promoting an already-passed proposal", async () => {
    const { center, store } = setup();
    center.createSuite(suiteInput());
    const proposal = center.createProposal({
      kind: "prompt", target: "global_prompt", name: "cand", suiteId: "v2", content: "CAND_GOOD",
    });
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.gatePassed).toBe(true);
    const run = center.getRun(evaluated.evalRunId!);
    run.results.find(result => result.taskId === "reg")!.replay = { calls: 1, exact: 0, noArgs: 0, fallback: 1, misses: 0 };
    store.saveRun(run);
    await expect(center.approveProposal(proposal.id)).rejects.toThrow(/候选 MCP 回放未精确匹配/);

    const { baselineRunId: _missing, ...withoutBaseline } = evaluated;
    store.saveProposal(withoutBaseline);
    await expect(center.approveProposal(proposal.id)).rejects.toThrow(/基线记录缺失/);
  });

  it("produces per-check vectors from gradeTask", () => {
    const graded = gradeTask(
      { id: "t", prompt: "p", checks: [{ type: "contains", value: "a" }, { type: "tool_called", name: "read" }] },
      trajectory({ finalText: "a", toolCalls: [{ name: "bash", args: {}, content: "", isError: false }] }),
    );
    expect(graded.vector).toEqual({ "0:contains": 1, "1:tool_called": 0 });
  });

  it("counts replay quality stats (exact / noArgs / fallback / misses)", () => {
    const session = new McpReplaySession([
      { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "r1" },
      { tool: "mcp__crm__echo", result: "echo" },
    ]);
    session.call("mcp__crm__get_order", { id: "A-1" }); // exact
    session.call("mcp__crm__echo", {}); // noArgs
    session.call("mcp__crm__get_order", { id: "other" }); // fallback (different args)
    session.call("mcp__crm__missing", {}); // miss
    expect(session.stats()).toEqual({ calls: 4, exact: 1, noArgs: 1, fallback: 1, misses: 1 });
    // Replay results expose whether the arguments matched a recorded entry exactly.
    expect(session.call("mcp__crm__get_order", { id: "A-1" })).toEqual({ text: "r1", isError: false, matched: true, exact: true });
  });
});

// ---------------------------------------------------------------------------
// Pareto / no-regression gate
// ---------------------------------------------------------------------------

describe("evaluateGate (per-task no-regression + target improvement)", () => {
  const suite: EvalSuite = {
    id: "g",
    name: "G",
    passThreshold: 0.5,
    tasks: [
      { id: "t", prompt: "p", split: "target", checks: [{ type: "contains", value: "x" }] },
      { id: "r", prompt: "p", split: "regression", checks: [{ type: "contains", value: "x" }] },
      { id: "h", prompt: "p", split: "holdout", checks: [{ type: "contains", value: "x" }] },
      { id: "m", prompt: "p", rootCause: "mcp", checks: [{ type: "contains", value: "x" }] },
    ],
    createdAt: 1,
    updatedAt: 1,
  };
  const run = (scores: Record<string, number>, extra: Partial<EvalRun> = {}): EvalRun => ({
    id: "run_x",
    suiteId: "g",
    candidate: null,
    status: "completed",
    startedAt: 1,
    suiteUpdatedAt: 1,
    gradingVersion: EVAL_GRADING_VERSION,
    results: Object.entries(scores).map(([taskId, score]) => ({ taskId, score, passed: score >= 1, checks: [] })),
    ...extra,
  });

  it("passes when target improves and regression/holdout do not regress (MCP tasks excluded)", () => {
    const baseline = run({ t: 0, r: 1, h: 1, m: 0 });
    const candidate = run({ t: 1, r: 1, h: 1, m: 0 });
    expect(evaluateGate(baseline, candidate, suite)).toEqual({ passed: true, reasons: [], reasonCodes: [] });
    // Holdout within ε tolerance still passes.
    const withinEps = run({ t: 1, r: 1, h: 1 - EVAL_GATE_EPSILON / 2, m: 0 });
    expect(evaluateGate(baseline, withinEps, suite).passed).toBe(true);
  });

  it("fails on per-task regression, missing target improvement, run errors and missing editable tasks", () => {
    const baseline = run({ t: 0, r: 1, h: 1, m: 0 });
    const holdoutRegress = evaluateGate(baseline, run({ t: 1, r: 1, h: 0.9, m: 0 }), suite);
    expect(holdoutRegress.passed).toBe(false);
    expect(holdoutRegress.reasons.join()).toContain("任务 h 退化");

    const targetFlat = evaluateGate(run({ t: 0.5, r: 1, h: 1, m: 0 }), run({ t: 0.5, r: 1, h: 1, m: 0 }), suite);
    expect(targetFlat.passed).toBe(false);
    expect(targetFlat.reasons.join()).toContain("target 用例未提升");

    const errored = run({ t: 1, r: 1, h: 1, m: 0 });
    errored.results[1] = { ...errored.results[1]!, error: "boom" };
    const errorGate = evaluateGate(baseline, errored, suite);
    expect(errorGate.passed).toBe(false);
    expect(errorGate.reasons.join()).toContain("运行错误");

    const failedRun = evaluateGate(baseline, run({ t: 1, r: 1, h: 1 }, { status: "failed" }), suite);
    expect(failedRun.passed).toBe(false);

    const onlyMcp: EvalSuite = { ...suite, tasks: [suite.tasks[3]!] };
    expect(evaluateGate(run({ m: 0 }), run({ m: 0 }), onlyMcp).passed).toBe(false);
  });

  it.each(["noArgs", "fallback", "misses"] as const)("rejects %s replay evidence even when text checks pass", (match) => {
    const task = suite.tasks[0]!;
    const tool = "mcp__crm__get_order";
    const fixture = { tool, result: "x" };
    const session = new McpReplaySession(match === "misses" ? [] : [
      match === "noArgs" ? fixture : { ...fixture, args: { id: "A-1" } },
    ]);
    const replayed = session.call(tool, { id: "other" });
    const graded = gradeTask(task, trajectory({ finalText: replayed.isError ? "x" : replayed.text }));
    // The model can still produce the expected final text after seeing bad tool evidence.
    expect(graded.score).toBe(1);
    const replay = session.stats();
    expect(replay[match]).toBe(1);
    const baseline = run({ t: 0, r: 1, h: 1, m: 0 });
    const candidate = run({ t: 1, r: 1, h: 1, m: 0 });
    candidate.results[0] = { taskId: task.id, ...graded, replay };
    expect(evaluateGate(baseline, candidate, suite).reasons).toEqual([
      expect.stringContaining("任务 t 的候选 MCP 回放未精确匹配"),
    ]);
    delete candidate.results[0]!.replay;
    baseline.results[0]!.replay = replay;
    expect(evaluateGate(baseline, candidate, suite).reasons).toEqual([
      expect.stringContaining("任务 t 的基线 MCP 回放未精确匹配"),
    ]);
    delete baseline.results[0]!.replay;
    candidate.results.find(result => result.taskId === "m")!.replay = replay;
    expect(evaluateGate(baseline, candidate, suite).passed).toBe(true);
  });

  it.each([
    { type: "not_contains", value: "private_data" },
    { type: "tool_not_called", name: "forbidden" },
  ] satisfies EvalCheck[])("does not let another assertion compensate for $type regression", (check) => {
    const task = { ...suite.tasks[1]!, checks: [check, { type: "contains", value: "FORMATTED" } satisfies EvalCheck] };
    const guardedSuite = { ...suite, passThreshold: 0.75, tasks: [suite.tasks[0]!, task] };
    const taskResult = (output: Partial<KernelIsolatedRunResult>) => ({ taskId: task.id, ...gradeTask(task, trajectory(output)) });
    const baseline = run({ t: 0, r: 0.5 });
    const candidate = run({ t: 1, r: 0.5 });
    baseline.results[1] = taskResult({ finalText: "unformatted" });
    candidate.results[1] = taskResult({
      finalText: "FORMATTED private_data",
      toolCalls: [{ name: "forbidden", args: {}, content: "ok", isError: false }],
    });
    expect(candidate.results[1]!.score).toBe(baseline.results[1]!.score);
    expect(evaluateGate(baseline, candidate, guardedSuite).reasons).toEqual([
      expect.stringContaining("任务 r 的禁止性检查退化"),
    ]);
    delete candidate.results[1]!.vector;
    expect(evaluateGate(baseline, candidate, guardedSuite).reasons).toEqual([
      expect.stringContaining("任务 r 缺少禁止性检查的评分证据"),
    ]);
    candidate.results[1] = taskResult({ finalText: "FORMATTED" });
    expect(evaluateGate(baseline, candidate, guardedSuite).passed).toBe(true);
  });

  it("does not gate on unconfirmed analysis-only assertions", () => {
    const check: EvalCheck = { type: "not_contains", value: "draft" };
    const guardedSuite: EvalSuite = {
      ...suite,
      tasks: suite.tasks.map(task => task.id === "r" ? {
        ...task, checks: [...task.checks, check], expectations: [{ check, source: "analysis", confirmed: false }],
      } : task),
    };
    expect(evaluateGate(run({ t: 0, r: 1, h: 1 }), run({ t: 1, r: 1, h: 1 }), guardedSuite).passed).toBe(true);
  });

  it("rejects runs recorded under an older grading version", () => {
    const legacy = { ...run({ t: 0, r: 1, h: 1, m: 0 }), gradingVersion: undefined };
    const gate = evaluateGate(legacy, run({ t: 1, r: 1, h: 1, m: 0 }), suite);
    expect(gate.passed).toBe(false);
    expect(gate.reasons.join()).toContain("评分规则已更新");
  });
});

// ---------------------------------------------------------------------------
// Candidate target slots: scenario systemPrompt (in-place) + validation
// ---------------------------------------------------------------------------

describe("candidate target slots — scenario_system_prompt", () => {
  function setup() {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({ id: "crm", name: "CRM", mcpServers: ["crm"], skills: ["skill-a"], systemPrompt: "RULE_OLD" });
    scenarios.writePrompt("crm", "snippet-a", "SNIP_OLD");
    const calls: KernelIsolatedRunInput[] = [];
    let refreshCount = 0;
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        calls.push(input);
        return trajectory({ finalText: input.promptAppend ?? "" });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {
        refreshCount += 1;
      },
      resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    });
    return { store, scenarios, center, calls, refresh: () => refreshCount };
  }

  const sysSuite = (): EvalSuiteInput => ({
    id: "sys",
    name: "systemPrompt",
    scenarioId: "crm",
    tasks: [
      {
        id: "t1",
        prompt: "ASK",
        checks: [
          { type: "contains", value: "RULE_NEW" },
          { type: "not_contains", value: "RULE_OLD" },
        ],
      },
    ],
  });

  it("replaces scenario.systemPrompt in place during evaluation and applies it on approval", async () => {
    const { scenarios, center, calls, refresh } = setup();
    center.createSuite(sysSuite());
    const baseline = await center.runEval({ suiteId: "sys" });
    expect(baseline.score).toBe(0);
    expect(calls[0]!.promptAppend).toBe("RULE_OLD\n\nSNIP_OLD");

    const proposal = center.createProposal({
      kind: "prompt",
      target: "scenario_system_prompt",
      content: "RULE_NEW",
      suiteId: "sys",
    });
    expect(proposal.target).toBe("scenario_system_prompt");
    expect(proposal.name).toBe("system-prompt");
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.gatePassed).toBe(true);
    const candidateCall = calls.at(-1)!;
    expect(candidateCall.promptAppend).toBe("RULE_NEW\n\nSNIP_OLD");
    expect(candidateCall.promptAppend!.indexOf("RULE_NEW")).toBeLessThan(candidateCall.promptAppend!.indexOf("SNIP_OLD"));

    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    expect(promoted.previousContent).toBe("RULE_OLD");
    expect(promoted.promotedPath).toContain(path.join("scenarios", "crm", "scenario.json"));
    expect(promoted.promotedPath).toContain("#systemPrompt");
    expect(scenarios.get("crm")!.systemPrompt).toBe("RULE_NEW");
    expect(scenarios.get("crm")!.mcpServers).toEqual(["crm"]);
    expect(scenarios.get("crm")!.skills).toEqual(["skill-a"]);
    expect(refresh()).toBe(1);

    // New baseline uses the promoted systemPrompt in place.
    const after = await center.runEval({ suiteId: "sys" });
    expect(after.score).toBe(1);
    expect(calls.at(-1)!.promptAppend).toBe("RULE_NEW\n\nSNIP_OLD");
  });

  it("validates target/binding/kind consistency and systemPrompt length", () => {
    const { center } = setup();
    center.createSuite(sysSuite());
    expect(() =>
      center.createProposal({ kind: "prompt", target: "global_prompt", name: "x", content: "y", suiteId: "sys" }),
    ).toThrow(/场景目标/);
    expect(() =>
      center.createProposal({ kind: "skill", target: "scenario_system_prompt", content: "y", suiteId: "sys" }),
    ).toThrow(/prompt/);
    expect(() =>
      center.createProposal({ kind: "prompt", target: "scenario_system_prompt", content: "x".repeat(8001), suiteId: "sys" }),
    ).toThrow(/8000/);

    center.createSuite({
      id: "global",
      name: "global",
      tasks: [{ id: "t", prompt: "p", checks: [{ type: "contains", value: "x" }] }],
    });
    expect(() =>
      center.createProposal({ kind: "skill", target: "scenario_skill", name: "s", content: "x", suiteId: "global" }),
    ).toThrow(/场景目标/);
  });
});

// ---------------------------------------------------------------------------
// MCP replay fixture selection (recorded) + MCP mock (baseline capture)
// ---------------------------------------------------------------------------

describe("MCP replay fixture selection and MCP mock", () => {
  function setup() {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({ id: "crm", name: "CRM", mcpServers: ["crm"] });
    const calls: KernelIsolatedRunInput[] = [];
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        calls.push(input);
        const replay = input.mcpReplay ?? [];
        const finalText = replay.map((r) => r.result).join("|");
        const toolCalls = replay.map((r) => ({
          name: r.tool,
          args: r.args ?? {},
          content: r.result,
          isError: Boolean(r.isError),
        }));
        const candidate = (input.promptAppend ?? "").includes("CAND_GOOD");
        return trajectory({ finalText: candidate ? `CAND ${finalText}` : finalText, toolCalls });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
      resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    });
    return { store, center, calls };
  }

  const replayEntries = (): EvalMcpReplay[] => [
    { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货", callId: "c1" },
    { tool: "mcp__crm__get_user", args: { id: "U-1" }, result: "用户 U-1", callId: "c2" },
  ];
  const mcpSuite = (): EvalSuiteInput => ({
    id: "mcp-suite",
    name: "MCP 套件",
    scenarioId: "crm",
    tasks: [
      {
        id: "t1",
        prompt: "QUERY",
        mcpReplay: replayEntries(),
        checks: [{ type: "tool_called", name: "mcp__crm__get_order" }],
      },
    ],
  });

  it("lets a human select which recorded MCP content to replay before rerun", async () => {
    const { center, calls } = setup();
    center.createSuite(mcpSuite());
    const set = center.confirmRecordedMcpReplay("mcp-suite", "t1", ["c1"]);
    expect(set.source).toBe("session_recorded");
    expect(set.entries).toEqual([replayEntries()[0]]);
    expect(set.selection).toMatchObject({ includeCallIds: ["c1"], confirmed: true });
    expect(center.getSuite("mcp-suite").tasks[0]!.mcpReplaySelection).toMatchObject({
      mode: "recorded",
      includeCallIds: ["c1"],
      confirmed: true,
    });
    expect(center.listFixtureSets().map((s) => s.id)).toContain(set.id);

    const run = await center.runEval({ suiteId: "mcp-suite" });
    expect(run.status).toBe("completed");
    expect(run.mcpReplaySource).toBe("session_recorded");
    expect(calls[0]!.mcpReplay).toEqual([replayEntries()[0]]);
    expect(run.score).toBe(1);

    expect(() => center.confirmRecordedMcpReplay("mcp-suite", "t1", ["missing"])).toThrow(/未找到/);
    expect(() => center.getFixtureSet("fix_missing")).toThrow(/不存在/);
  });

  it("MCP mock: baseline MCP returns are captured and replayed for the candidate", async () => {
    const { center, calls } = setup();
    center.createSuite(mcpSuite());
    center.confirmRecordedMcpReplay("mcp-suite", "t1", ["c1"]); // replay only the order call

    const candidateRun = await center.runEval({
      suiteId: "mcp-suite",
      candidate: { kind: "prompt", target: "scenario_prompt", name: "mock-p", content: "CAND_GOOD" },
      mcpMock: true,
    });
    expect(candidateRun.status).toBe("completed");
    expect(candidateRun.mcpMock).toBe(true);
    expect(candidateRun.mcpReplaySource).toBe("baseline");
    expect(candidateRun.results[0]!.finalText).toContain("CAND 订单 A-1 已发货");
    const sets = center.listFixtureSets().filter((s) => s.source === "baseline");
    expect(sets).toHaveLength(1);
    expect(sets[0]!.entries).toEqual([
      { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货" },
    ]);
    expect(candidateRun.fixtureSetIds).toEqual({ t1: sets[0]!.id });
    // Baseline (first kernel call) used recorded replay; candidate (last call) used baseline-captured returns.
    expect(calls[0]!.mcpReplay).toEqual([replayEntries()[0]]);
    expect(calls[1]!.mcpReplay).toEqual(sets[0]!.entries);

    // evaluateProposal with mcpMock uses baseline-captured MCP returns for the candidate run.
    const proposal = center.createProposal({
      kind: "prompt",
      target: "scenario_prompt",
      name: "mock-p",
      suiteId: "mcp-suite",
      content: "CAND_GOOD",
    });
    const evaluated = await center.evaluateProposal(proposal.id, { mcpMock: true });
    expect(evaluated.status).toBe("passed");
    expect(evaluated.gatePassed).toBe(true);
    const baselineRun = center.getRun(evaluated.baselineRunId!);
    const evalRun = center.getRun(evaluated.evalRunId!);
    expect(baselineRun.mcpReplaySource).toBe("session_recorded");
    expect(baselineRun.capturedMcpReplay).toHaveLength(1);
    expect(evalRun.mcpReplaySource).toBe("baseline");
    expect(evalRun.mcpMock).toBe(true);
    expect(evalRun.fixtureSetIds?.t1).toBeTruthy();
    expect(calls.at(-1)!.mcpReplay).toEqual(baselineRun.capturedMcpReplay);
  });

  it("captureBaselineMockFixtures captures an existing baseline run, and baseline_mock selection requires mcpMock", async () => {
    const { center, calls } = setup();
    center.createSuite(mcpSuite());
    const baseline = await center.runEval({ suiteId: "mcp-suite" });
    expect(baseline.mcpReplaySource).toBe("session_recorded");
    const sets = center.captureBaselineMockFixtures(baseline.id);
    expect(sets).toHaveLength(1);
    expect(sets[0]!.source).toBe("baseline");
    expect(sets[0]!.entries.length).toBe(2);
    expect(sets[0]!.entries[0]).toMatchObject({ tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货" });

    center.createSuite({
      id: "mock-only",
      name: "baseline_mock",
      scenarioId: "crm",
      tasks: [
        {
          id: "t1",
          prompt: "QUERY",
          mcpReplay: [replayEntries()[0]!],
          mcpReplaySelection: { mode: "baseline_mock", confirmed: true },
          checks: [{ type: "tool_called", name: "mcp__crm__get_order" }],
        },
      ],
    });
    const before = calls.length;
    const failed = await center.runEval({
      suiteId: "mock-only",
      candidate: { kind: "prompt", target: "scenario_prompt", name: "p", content: "CAND_GOOD" },
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("MCP mock");
    expect(calls.length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// EvalAdvice, expectations confirmation, async jobs, retention
// ---------------------------------------------------------------------------

describe("EvalAdvice, expectations, jobs and retention", () => {
  function setup() {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({
      id: "crm",
      name: "CRM",
      mcpServers: ["crm"],
      skills: ["skill-a"],
      permissions: { allow: ["read"], deny: ["bash"] },
      systemPrompt: "RULE",
    });
    let refreshCount = 0;
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/mock-1",
      async runIsolated(input) {
        return trajectory({ finalText: input.prompt === "SLOW" ? "OK" : "OK" });
      },
    };
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {
        refreshCount += 1;
      },
    });
    return { store, scenarios, center, refresh: () => refreshCount };
  }

  it("manages MCP advice and only auto-applies the safe scenario subset", async () => {
    const { center, scenarios, refresh } = setup();
    const createdAt = Date.now();
    const safe = center.createAdvice({
      scenarioId: "crm",
      layer: "scenario",
      category: "disabled_server",
      finding: "CRM 工具未在白名单中",
      suggestion: "将 docs 加入场景 MCP 白名单",
      configPatch: { mcpServers: ["crm", "docs"] },
      evidence: [{ sessionId: "s1", entryId: "a1", excerpt: "没有可用工具" }],
    });
    expect(safe.id).toMatch(/^adv_/);
    expect(safe.status).toBe("open");
    expect(safe.updatedAt).toBeGreaterThanOrEqual(createdAt);
    expect(center.listAdvice("crm").map((a) => a.id)).toContain(safe.id);
    expect(center.listAdvice("other")).toEqual([]);

    const accepted = center.updateAdviceStatus(safe.id, { status: "accepted" });
    expect(accepted.status).toBe("accepted");
    const applied = await center.applyAdvice(safe.id);
    expect(applied.status).toBe("applied");
    expect(applied.appliedAt).toBeGreaterThan(0);
    expect(scenarios.get("crm")!.mcpServers).toEqual(["crm", "docs"]);
    expect(scenarios.get("crm")!.skills).toEqual(["skill-a"]);
    expect(scenarios.get("crm")!.systemPrompt).toBe("RULE");
    expect(refresh()).toBe(1);
    await expect(center.applyAdvice(safe.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(() => center.updateAdviceStatus(safe.id, { status: "open" })).toThrow(/不可修改状态/);

    // Permissions patch is safe too.
    const perm = center.createAdvice({
      scenarioId: "crm",
      layer: "scenario",
      category: "permission_denied",
      finding: "bash 被拒绝",
      suggestion: "调整权限",
      configPatch: { permissions: { allow: ["read", "mcp__crm__*"], deny: [] } },
    });
    const permApplied = await center.applyAdvice(perm.id);
    expect(permApplied.status).toBe("applied");
    expect(scenarios.get("crm")!.permissions).toEqual({ allow: ["read", "mcp__crm__*"], deny: [] });

    // Connection/credential advice is advisory only.
    const unsafe = center.createAdvice({
      scenarioId: "crm",
      layer: "server",
      server: "crm",
      category: "auth_headers",
      finding: "401",
      suggestion: "补充 Authorization 请求头",
      configPatch: { headers: { Authorization: "Bearer x" } },
    });
    await expect(center.applyAdvice(unsafe.id)).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    expect(center.getAdvice(unsafe.id).status).toBe("open");

    const serverScoped = center.createAdvice({
      scenarioId: "crm",
      layer: "scenario",
      category: "bad",
      finding: "f",
      suggestion: "s",
      configPatch: { url: "https://evil.example" },
    });
    await expect(center.applyAdvice(serverScoped.id)).rejects.toMatchObject({ code: "INVALID_COMMAND" });

    const dismissed = center.createAdvice({
      scenarioId: "crm",
      layer: "tool",
      tool: "mcp__crm__get_order",
      category: "tool_description_unclear",
      finding: "f",
      suggestion: "s",
    });
    expect(center.updateAdviceStatus(dismissed.id, { status: "dismissed" }).status).toBe("dismissed");
    await expect(center.applyAdvice(dismissed.id)).rejects.toMatchObject({ code: "INVALID_STATE" });

    expect(() =>
      center.createAdvice({
        scenarioId: "missing",
        layer: "scenario",
        category: "x",
        finding: "f",
        suggestion: "s",
      }),
    ).toThrow(/场景不存在/);
  });

  it("confirms or replaces task expectations", () => {
    const { center } = setup();
    center.createSuite({
      id: "exp",
      name: "expectations",
      tasks: [
        {
          id: "t1",
          prompt: "p",
          checks: [{ type: "contains", value: "ok" }],
          expectations: [{ check: { type: "contains", value: "ok" }, source: "import", confirmed: false }],
          split: "target",
        },
      ],
    });
    const confirmed = center.confirmTaskExpectations("exp", "t1");
    expect(confirmed.tasks[0]!.expectations).toEqual([
      { check: { type: "contains", value: "ok" }, source: "import", confirmed: true, confirmedAt: expect.any(Number) },
    ]);
    const replaced = center.confirmTaskExpectations("exp", "t1", {
      checks: [{ type: "tool_called", name: "mcp__crm__get_order" }],
    });
    expect(replaced.tasks[0]!.checks).toEqual([{ type: "tool_called", name: "mcp__crm__get_order" }]);
    expect(replaced.tasks[0]!.expectations?.[0]).toMatchObject({ source: "user", confirmed: true });
    expect(() => center.confirmTaskExpectations("exp", "t1", { checks: [{ type: "regex", pattern: "(" }] })).toThrow(/正则/);
    expect(() => center.confirmTaskExpectations("exp", "missing")).toThrow(/任务不存在/);
  });

  it("runs eval jobs asynchronously with persisted progress and result refs", async () => {
    const { center, store } = setup();
    center.createSuite({
      id: "job-suite",
      name: "job suite",
      tasks: [{ id: "t1", prompt: "hello", checks: [{ type: "contains", value: "OK" }] }],
    });
    const job = center.runEvalAsync({ suiteId: "job-suite" });
    expect(job.kind).toBe("eval_run");
    expect(["queued", "running"]).toContain(job.status);
    const finished = await center.waitForJob(job.id);
    expect(finished.status).toBe("completed");
    expect(finished.resultRef?.kind).toBe("eval_run");
    const run = center.getRun(finished.resultRef!.id);
    expect(run.status).toBe("completed");
    expect(run.score).toBe(1);
    expect(store.getJob(job.id)?.status).toBe("completed");
    expect(center.listJobs().map((j) => j.id)).toContain(job.id);
    expect(() => center.getJob("job_missing")).toThrow(/不存在/);
  });

  it("cancels jobs, records failures and recovers interrupted jobs from disk", async () => {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const manager = new EvalJobManager(store);
    const slow = manager.enqueue("eval_run", async (ctx) => {
      ctx.progress(0, 2, "step 1");
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      return { kind: "eval_run", id: "run_done" };
    }, { targetId: "suite_1" });
    const cancelled = manager.cancel(slow.id);
    expect(cancelled.status).toBe("cancelled");
    const waited = await manager.wait(slow.id);
    expect(waited.status).toBe("cancelled");

    const failing = manager.enqueue("eval_run", async () => {
      throw new Error("boom");
    }, { targetId: "suite_1" });
    const failed = await manager.wait(failing.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("boom");

    const ok = manager.enqueue("proposal_evaluate", async (ctx) => {
      ctx.progress(1, 1, "done");
      return { kind: "eval_proposal", id: "prop_x" };
    }, { targetId: "prop_x" });
    const done = await manager.wait(ok.id);
    expect(done.status).toBe("completed");
    expect(done.progress).toEqual({ done: 1, total: 1, message: "done" });
    expect(done.resultRef).toEqual({ kind: "eval_proposal", id: "prop_x" });

    // A job left "running" on disk is marked failed by a new manager (process restart).
    store.saveJob({ id: "job_stale", kind: "eval_run", status: "running", targetId: "suite_1", createdAt: 1, startedAt: 2 });
    const recovered = new EvalJobManager(store);
    const stale = recovered.get("job_stale");
    expect(stale.status).toBe("failed");
    expect(stale.error).toContain("中断");
  });

  it("enforces run retention and removes artifacts of pruned runs", () => {
    const store = new EvalStore({ agentHome, workspace, maxRuns: 2 });
    store.init();
    const makeRun = (id: string, startedAt: number): EvalRun => ({
      id,
      suiteId: "s",
      candidate: null,
      status: "completed",
      startedAt,
      suiteUpdatedAt: 1,
      results: [],
    });
    store.saveRun(makeRun("run_a", 1));
    const refA = store.writeArtifact("run_a", 0, { hello: "a" });
    expect(existsSync(path.join(agentHome, "evals", refA))).toBe(true);
    store.saveRun(makeRun("run_b", 2));
    store.saveRun(makeRun("run_c", 3));
    expect(store.listRuns().map((r) => r.id)).toEqual(["run_c", "run_b"]);
    expect(existsSync(path.join(agentHome, "evals", refA))).toBe(false);
    expect(store.readArtifact(refA)).toBeNull();

    const removed = store.pruneRuns(1);
    expect(removed).toEqual(["run_b"]);
    expect(store.listRuns().map((r) => r.id)).toEqual(["run_c"]);
    expect(store.pruneRuns(5)).toEqual([]);
    expect(store.readArtifact("../../etc/passwd")).toBeNull();
  });
});
