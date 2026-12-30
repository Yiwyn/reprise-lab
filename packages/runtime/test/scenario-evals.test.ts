import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalSuiteInput, SessionEntryView } from "@reprise-lab/protocol";
import {
  createRuntime,
  EvalCenter,
  EvalStore,
  extractEvalTasksFromSession,
  McpReplaySession,
  projectSkillsDirFor,
  ScenarioStore,
  workspaceIdFor,
  type AgentService,
  type EvalCenterKernel,
} from "../src/index.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../src/kernel/sdk.js";

function trajectory(partial: Partial<KernelIsolatedRunResult>): KernelIsolatedRunResult {
  return { stopReason: "completed", finalText: "", toolCalls: [], ...partial };
}

describe("McpReplaySession (offline MCP replay)", () => {
  it("exposes one stub tool spec per recorded tool with argument schema from recorded calls", () => {
    const session = new McpReplaySession([
      { tool: "mcp__crm__get_order", args: { id: "A-1", verbose: true }, result: "r1", description: "查询订单（录制）" },
      { tool: "mcp__crm__get_order", args: { id: "A-2", count: 2 }, result: "r2" },
      { tool: "mcp__crm__list", result: "[]" },
    ]);
    const specs = session.toolSpecs();
    expect(specs.map((s) => s.tool)).toEqual(["mcp__crm__get_order", "mcp__crm__list"]);
    expect(specs[0]!.description).toBe("查询订单（录制）");
    expect(specs[0]!.parameters).toMatchObject({
      type: "object",
      additionalProperties: true,
      properties: {
        id: { type: "string" },
        verbose: { type: "boolean" },
        count: { type: "number" },
      },
    });
    expect(specs[1]!.description).toContain("离线回放");
    expect(specs[1]!.parameters).toMatchObject({ type: "object", additionalProperties: true });
  });

  it("matches exact arguments first, then falls back to recorded order round-robin, and errors for unrecorded tools", () => {
    const session = new McpReplaySession([
      { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "r-a1" },
      { tool: "mcp__crm__get_order", args: { id: "A-2" }, result: "r-a2" },
      { tool: "mcp__crm__echo", result: "echo-1" },
      { tool: "mcp__crm__echo", result: "echo-2" },
      { tool: "mcp__crm__fail", result: "boom", isError: true },
    ]);
    // Exact args match wins even when it is not the first entry.
    expect(session.call("mcp__crm__get_order", { id: "A-2" })).toEqual({ text: "r-a2", isError: false, matched: true, exact: true });
    // Unknown args fall back to recorded order (unused entries first).
    expect(session.call("mcp__crm__get_order", { id: "other" })).toEqual({ text: "r-a1", isError: false, matched: true, exact: false });
    expect(session.call("mcp__crm__get_order", { id: "other" })).toEqual({ text: "r-a2", isError: false, matched: true, exact: false });
    // Reusing a tool cycles through recorded entries.
    expect(session.call("mcp__crm__echo", { any: 1 }).text).toBe("echo-1");
    expect(session.call("mcp__crm__echo", { any: 1 }).text).toBe("echo-2");
    expect(session.call("mcp__crm__echo", {}).text).toBe("echo-1");
    expect(session.call("mcp__crm__fail", {})).toEqual({ text: "boom", isError: true, matched: true, exact: false });
    const missing = session.call("mcp__crm__missing", {});
    expect(missing.matched).toBe(false);
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("没有录制");
  });
});

describe("extractEvalTasksFromSession", () => {
  const user = (id: string, text: string): SessionEntryView => ({
    id,
    parentId: null,
    ts: 0,
    author: "user",
    blocks: [{ type: "text", text }],
  });
  const assistant = (id: string, blocks: SessionEntryView["blocks"]): SessionEntryView => ({
    id,
    parentId: null,
    ts: 0,
    author: "assistant",
    blocks,
  });
  const tool = (id: string, callId: string, toolName: string, content: string, isError = false): SessionEntryView => ({
    id,
    parentId: null,
    ts: 0,
    author: "tool",
    blocks: [{ type: "tool_result", toolCallId: callId, toolName, content, isError }],
  });

  const entries: SessionEntryView[] = [
    user("u1", "第一轮：查客户"),
    assistant("a1", [
      { type: "tool_call", id: "c1", name: "mcp__crm__get_customer", arguments: { id: "C-1" } },
      { type: "tool_call", id: "c2", name: "read", arguments: { path: "a.txt" } },
    ]),
    tool("t1", "c1", "mcp__crm__get_customer", "客户 C-1 是张三"),
    tool("t2", "c2", "read", "file body"),
    assistant("a2", [{ type: "text", text: "第一轮回答" }]),
    user("u2", "第二轮：查订单并查客户"),
    assistant("a3", [
      { type: "tool_call", id: "c3", name: "mcp__crm__get_order", arguments: { id: "A-1" } },
      { type: "tool_call", id: "c4", name: "mcp__crm__get_order", arguments: { id: "A-2" } },
      { type: "tool_call", id: "c5", name: "mcp__crm__get_order", arguments: { id: "A-3" } },
    ]),
    tool("t3", "c3", "mcp__crm__get_order", "订单 A-1 已发货"),
    tool("t4", "c4", "mcp__crm__get_order", "订单 A-2 失败", true),
    // c5 has no recorded result and must be skipped.
    assistant("a4", [{ type: "text", text: "第二轮回答" }]),
  ];

  it("builds a task from the last user turn by default with prior context, replay fixtures and expectation provenance", () => {
    const userCheck = { type: "contains" as const, value: "已发货", caseSensitive: false };
    const tasks = extractEvalTasksFromSession(entries, {
      checks: [userCheck],
      now: 123,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toEqual({
      id: "turn-2",
      name: "第 2 轮",
      prompt: "第二轮：查订单并查客户",
      context: [
        { role: "user", text: "第一轮：查客户" },
        { role: "assistant", text: "第一轮回答" },
      ],
      mcpReplay: [
        { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货", callId: "c3" },
        { tool: "mcp__crm__get_order", args: { id: "A-2" }, result: "订单 A-2 失败", isError: true, callId: "c4" },
      ],
      checks: [
        { type: "contains", value: "已发货", caseSensitive: false },
        { type: "tool_called", name: "mcp__crm__get_order" },
      ],
      expectations: [
        { check: userCheck, source: "user", confirmed: true, confirmedAt: 123 },
        { check: { type: "tool_called", name: "mcp__crm__get_order" }, source: "import", confirmed: false },
      ],
    });
  });

  it("can create one task per user turn and falls back to a non-empty output check without replay or extra checks", () => {
    const all = extractEvalTasksFromSession(entries, { includeAllTurns: true });
    expect(all.map((t) => t.id)).toEqual(["turn-1", "turn-2"]);
    expect(all[0]!.prompt).toBe("第一轮：查客户");
    expect(all[0]!.mcpReplay).toEqual([
      { tool: "mcp__crm__get_customer", args: { id: "C-1" }, result: "客户 C-1 是张三", callId: "c1" },
    ]);
    expect(all[0]!.checks).toEqual([{ type: "tool_called", name: "mcp__crm__get_customer" }]);
    expect(all[1]!.mcpReplay).toHaveLength(2);

    // A turn with no observable check is not turned into an always-passing placeholder task.
    const noReplay = extractEvalTasksFromSession([user("u1", "你好"), assistant("a1", [{ type: "text", text: "hi" }])]);
    expect(noReplay).toEqual([]);

    const custom = extractEvalTasksFromSession([user("u1", "你好")], { checks: [{ type: "contains", value: "hi" }] });
    expect(custom[0]!.checks).toEqual([{ type: "contains", value: "hi" }]);
    expect(extractEvalTasksFromSession([assistant("a1", [{ type: "text", text: "hi" }])])).toEqual([]);
  });
});

describe("EvalCenter scenario-bound evaluation and promotion", () => {
  let tmp: string;
  let agentHome: string;
  let workspace: string;
  let scenarios: ScenarioStore;
  let center: EvalCenter;
  let calls: KernelIsolatedRunInput[];
  let refreshCount: number;
  let reloadCount: number;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "scenario-evals-test-"));
    agentHome = path.join(tmp, "agent-home");
    workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(agentHome, "agent"), { recursive: true });
    const projectDir = projectSkillsDirFor(agentHome, workspaceIdFor(workspace));
    mkdirSync(path.join(projectDir, "base-skill"), { recursive: true });
    writeFileSync(path.join(projectDir, "base-skill", "SKILL.md"), "---\nname: base-skill\ndescription: d\n---\n\nBASE\n");
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    scenarios.create({
      id: "crm",
      name: "CRM 助手",
      model: "mock/mock-2",
      mcpServers: ["crm"],
      skills: ["skill-a"],
      systemPrompt: "SCENARIO_RULE",
    });
    scenarios.writePrompt("crm", "snippet-a", "SCENARIO_SNIPPET_OLD");
    scenarios.writeSkill("crm", "skill-a", "---\nname: skill-a\ndescription: d\n---\n\nBASE_SCENARIO_SKILL\n");
    calls = [];
    refreshCount = 0;
    reloadCount = 0;
    const kernel: EvalCenterKernel = {
      workspace,
      agentHome,
      defaultModel: "mock/default",
      async runIsolated(input) {
        calls.push(input);
        const skillFile = path.join(input.workspace, "skills", "crm-skill", "SKILL.md");
        const skillBody = existsSync(skillFile) ? readFileSync(skillFile, "utf8") : "";
        const append = input.promptAppend ?? "";
        const finalText = [
          skillBody.includes("SKILL_GOOD") ? "SKILL_GOOD" : "skill-none",
          append.includes("PROMPT_GOOD") ? "PROMPT_GOOD" : "prompt-none",
          append.includes("SCENARIO_RULE") ? "SCENARIO_RULE" : "rule-none",
          append.includes("SCENARIO_SNIPPET_OLD") ? "SCENARIO_SNIPPET_OLD" : "snippet-old-none",
          append.includes("SCENARIO_SNIPPET_NEW") ? "SCENARIO_SNIPPET_NEW" : "snippet-new-none",
        ].join(" ");
        const toolCalls = (input.mcpReplay ?? []).map((r) => ({
          name: r.tool,
          args: r.args ?? {},
          content: r.result,
          isError: Boolean(r.isError),
        }));
        return trajectory({ finalText, toolCalls });
      },
    };
    center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {
        reloadCount += 1;
      },
      refreshScenarioSessions: async () => {
        refreshCount += 1;
      },
      resolveModel: (scenario) => scenario?.model ?? "mock/default",
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const scenarioSuite = (): EvalSuiteInput => ({
    id: "crm-rsi",
    name: "CRM 录制",
    scenarioId: "crm",
    tasks: [
      {
        id: "turn-1",
        prompt: "查询订单",
        mcpReplay: [{ tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货" }],
        checks: [
          { type: "tool_called", name: "mcp__crm__get_order" },
          { type: "contains", value: "SCENARIO_RULE" },
          { type: "contains", value: "SCENARIO_SNIPPET_OLD" },
          { type: "contains", value: "SKILL_GOOD" },
        ],
      },
    ],
  });

  it("runs scenario-bound suites with the scenario model, skills whitelist/dir, rules/prompts and offline MCP replay", async () => {
    const created = center.createSuite(scenarioSuite());
    expect(created.scenarioId).toBe("crm");
    const run = await center.runEval({ suiteId: "crm-rsi" });
    expect(run.status).toBe("completed");
    expect(run.scenarioId).toBe("crm");
    expect(run.score).toBe(0.75);
    expect(run.passed).toBe(false);
    expect(run.results[0]!.finalText).toContain("SCENARIO_RULE");
    expect(run.results[0]!.finalText).toContain("SCENARIO_SNIPPET_OLD");
    expect(run.results[0]!.toolCalls).toEqual(["mcp__crm__get_order"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      prompt: "查询订单",
      model: "mock/mock-2",
      scenarioSkills: ["skill-a"],
      scenarioSkillDir: scenarios.skillDir("crm"),
      mcpReplay: [{ tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货" }],
    });
    const append = calls[0]!.promptAppend ?? "";
    expect(append.indexOf("SCENARIO_RULE")).toBeGreaterThanOrEqual(0);
    expect(append.indexOf("SCENARIO_SNIPPET_OLD")).toBeGreaterThan(append.indexOf("SCENARIO_RULE"));
    // Sandbox cleaned up; no live workspace writes.
    expect(existsSync(calls[0]!.workspace)).toBe(false);

    // A scenario without a model falls back to the runtime default; no skill whitelist means all skills.
    scenarios.create({ id: "plain", name: "Plain" });
    center.createSuite({
      id: "plain-suite",
      name: "Plain",
      scenarioId: "plain",
      tasks: [{ id: "t", prompt: "hi", checks: [{ type: "contains", value: "SCENARIO_RULE" }] }],
    });
    const plainRun = await center.runEval({ suiteId: "plain-suite" });
    expect(plainRun.scenarioId).toBe("plain");
    expect(plainRun.score).toBe(0);
    expect(calls.at(-1)).toMatchObject({ model: "mock/default", scenarioSkills: null });
    expect(calls.at(-1)!.promptAppend ?? "").not.toContain("SCENARIO_SNIPPET_OLD"); // CRM snippet not leaked into plain scenario
    expect(calls.at(-1)!.scenarioSkillDir).not.toBe(scenarios.skillDir("crm"));
  });

  it("promotes scenario skill candidates into the scenario skills dir, adds them to a finite whitelist and gates bad candidates", async () => {
    center.createSuite(scenarioSuite());
    const good = center.createProposal({
      kind: "skill",
      target: "scenario_skill",
      name: "crm-skill",
      suiteId: "crm-rsi",
      content: "---\nname: crm-skill\ndescription: x\n---\n\nSKILL_GOOD\n",
    });
    expect(good.scenarioId).toBe("crm");
    const evaluated = await center.evaluateProposal(good.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.scenarioId).toBe("crm");
    expect(evaluated.baselineScore).toBe(0.75);
    expect(evaluated.evalScore).toBe(1);
    expect(evaluated.gatePassed).toBe(true);
    const baselineRun = center.getRun(evaluated.baselineRunId!);
    const evalRun = center.getRun(evaluated.evalRunId!);
    expect(baselineRun.scenarioId).toBe("crm");
    expect(evalRun.scenarioId).toBe("crm");
    // Candidate run admits the candidate skill into the scenario whitelist and writes it into the sandbox.
    const candidateCall = calls.find((c) => c.promptAppend !== undefined && calls.indexOf(c) === calls.length - 1)!;
    expect(candidateCall.scenarioSkills).toEqual(["skill-a", "crm-skill"]);
    expect(existsSync(candidateCall.workspace)).toBe(false);

    const promoted = await center.approveProposal(good.id);
    const expectedPath = path.join(scenarios.skillDir("crm"), "crm-skill", "SKILL.md");
    expect(promoted.status).toBe("promoted");
    expect(promoted.promotedPath).toBe(expectedPath);
    expect(promoted.gitCommit).toBeUndefined();
    expect(promoted.gitError).toBeUndefined();
    expect(promoted.previousContent).toBeNull();
    expect(readFileSync(expectedPath, "utf8")).toBe(good.content);
    expect(scenarios.get("crm")!.skills).toEqual(["skill-a", "crm-skill"]);
    expect(refreshCount).toBe(1);
    expect(reloadCount).toBe(0);
    expect(existsSync(path.join(projectSkillsDirFor(agentHome, workspaceIdFor(workspace)), "crm-skill"))).toBe(false);

    const bad = center.createProposal({
      kind: "skill",
      target: "scenario_skill",
      name: "crm-skill",
      suiteId: "crm-rsi",
      content: "---\nname: crm-skill\ndescription: x\n---\n\nNOT_GOOD\n",
    });
    const badEval = await center.evaluateProposal(bad.id);
    expect(badEval.status).toBe("failed");
    expect(badEval.evalScore).toBe(0.75);
    expect(badEval.gatePassed).toBe(false);
    await expect(center.approveProposal(bad.id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(readFileSync(expectedPath, "utf8")).toBe(good.content);
  });

  it("promotes scenario prompt candidates into the scenario prompts dir and uses them as baseline afterwards", async () => {
    center.createSuite({
      id: "crm-prompt",
      name: "CRM 提示词",
      scenarioId: "crm",
      passThreshold: 0.5,
      tasks: [
        {
          id: "p1",
          prompt: "hello",
          checks: [
            { type: "contains", value: "SCENARIO_RULE" },
            { type: "contains", value: "PROMPT_GOOD" },
          ],
        },
      ],
    });
    const proposal = center.createProposal({
      kind: "prompt",
      target: "scenario_prompt",
      name: "snippet-a",
      suiteId: "crm-prompt",
      content: "PROMPT_GOOD SCENARIO_SNIPPET_NEW",
    });
    expect(proposal.scenarioId).toBe("crm");
    const evaluated = await center.evaluateProposal(proposal.id);
    expect(evaluated.status).toBe("passed");
    expect(evaluated.baselineScore).toBe(0.5);
    expect(evaluated.evalScore).toBe(1);
    // Candidate run replaced the same-named scenario snippet and appended the candidate prompt.
    const candidateCall = calls.at(-1)!;
    expect(candidateCall.promptAppend).toContain("PROMPT_GOOD");
    expect(candidateCall.promptAppend).toContain("SCENARIO_SNIPPET_NEW");
    expect(candidateCall.promptAppend).not.toContain("SCENARIO_SNIPPET_OLD");
    expect(candidateCall.scenarioSkills).toEqual(["skill-a"]);

    const promoted = await center.approveProposal(proposal.id);
    const expectedPath = path.join(scenarios.promptsDir("crm"), "snippet-a.md");
    expect(promoted.status).toBe("promoted");
    expect(promoted.promotedPath).toBe(expectedPath);
    expect(promoted.previousContent).toBe("SCENARIO_SNIPPET_OLD");
    expect(scenarios.readPrompt("crm", "snippet-a")).toBe(proposal.content);
    expect(scenarios.listPrompts("crm").map((p) => p.name)).toEqual(["snippet-a"]);
    // Global prompts untouched.
    const store = new EvalStore({ agentHome, workspace });
    expect(store.readActivePrompt("snippet-a")).toBeNull();

    // The promoted scenario prompt is now part of the scenario baseline.
    const baseline = await center.runEval({ suiteId: "crm-prompt" });
    expect(baseline.score).toBe(1);
    expect(baseline.passed).toBe(true);
    expect(calls.at(-1)!.promptAppend).toContain("PROMPT_GOOD");
  });

  it("validates scenario binding and fails bound runs when the scenario no longer exists", async () => {
    expect(() => center.createSuite({ ...scenarioSuite(), id: "x", scenarioId: "missing" })).toThrow(/场景不存在/);
    center.createSuite(scenarioSuite());
    scenarios.delete("crm");
    await expect(center.runEval({ suiteId: "crm-rsi" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("Runtime.createEvalSuiteFromSession", () => {
  let tmp: string;
  let runtime: AgentService | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "from-session-test-"));
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeSession(home: string, workspace: string, id: string, withScenario: string | null): void {
    const now = "2026-01-01T00:00:00.000Z";
    const lines: unknown[] = [
      { type: "session", version: 3, id, timestamp: now, cwd: workspace },
    ];
    if (withScenario) {
      lines.push({
        type: "custom",
        id: "c1",
        parentId: null,
        timestamp: now,
        customType: "reprise-lab.scenario",
        data: { scenarioId: withScenario },
      });
    }
    lines.push(
      {
        type: "message",
        id: "u1",
        parentId: withScenario ? "c1" : null,
        timestamp: now,
        message: { role: "user", content: [{ type: "text", text: "查询订单 A-1" }], timestamp: 1000 },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: now,
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc1", name: "mcp__crm__get_order", arguments: { id: "A-1" } },
            { type: "toolCall", id: "tc2", name: "read", arguments: { path: "x" } },
          ],
          timestamp: 1001,
          provider: "mock",
          model: "mock-1",
        },
      },
      {
        type: "message",
        id: "t1",
        parentId: "a1",
        timestamp: now,
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "mcp__crm__get_order",
          content: [{ type: "text", text: "订单 A-1 已发货" }],
          isError: false,
          timestamp: 1002,
        },
      },
      {
        type: "message",
        id: "t2",
        parentId: "a1",
        timestamp: now,
        message: {
          role: "toolResult",
          toolCallId: "tc2",
          toolName: "read",
          content: [{ type: "text", text: "file" }],
          isError: false,
          timestamp: 1003,
        },
      },
      {
        type: "message",
        id: "a2",
        parentId: "t2",
        timestamp: now,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "订单 A-1 已发货" }],
          timestamp: 1004,
          provider: "mock",
          model: "mock-1",
        },
      },
    );
    const sessionsDir = path.join(home, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(path.join(sessionsDir, `2026-01-01T00-00-00_${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  }

  it("imports a scenario-bound session into a scenario suite with offline MCP replay fixtures", async () => {
    const home = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(home, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    runtime = await createRuntime({ workspace, agentHome: home });
    await runtime.createScenario({ id: "crm", name: "CRM 助手", mcpServers: ["crm"], skills: ["crm-skill"], systemPrompt: "RULE" });
    writeSession(home, workspace, "s_rsitest0001", "crm");
    writeSession(home, workspace, "s_plain0001", null);

    const suite = await runtime.createEvalSuiteFromSession({
      sessionId: "s_rsitest0001",
      suiteId: "crm-recorded",
      name: "CRM 录制",
      checks: [{ type: "contains", value: "已发货" }],
    });
    expect(suite.scenarioId).toBe("crm");
    expect(suite.description).toContain("CRM 助手");
    expect(suite.description).toContain("1 次 MCP 调用");
    expect(suite.tasks).toHaveLength(1);
    const task = suite.tasks[0]!;
    expect(task).toMatchObject({
      id: "turn-1",
      name: "第 1 轮",
      prompt: "查询订单 A-1",
      mcpReplay: [{ tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1 已发货", callId: "tc1" }],
      checks: [
        { type: "contains", value: "已发货" },
        { type: "tool_called", name: "mcp__crm__get_order" },
      ],
      expectations: [
        { check: { type: "contains", value: "已发货" }, source: "user", confirmed: true },
        { check: { type: "tool_called", name: "mcp__crm__get_order" }, source: "import", confirmed: false },
      ],
      source: {
        sessionId: "s_rsitest0001",
        entryIds: ["u1", "a1", "t1", "t2", "a2"],
      },
    });
    expect(typeof task.source?.importedAt).toBe("number");

    await expect(
      runtime.createEvalSuiteFromSession({ sessionId: "s_missing", suiteId: "x", name: "x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      runtime.createEvalSuiteFromSession({ sessionId: "s_plain0001", suiteId: "y", name: "y" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
  });
});

describe("Runtime.importEvalCycleSession range selection", () => {
  let tmp: string;
  let runtime: AgentService | null = null;
  const base = Date.parse("2026-01-01T00:00:00.000Z");

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "cycle-import-range-test-"));
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeThreeTurnSession(home: string, workspace: string, id: string, scenarioId: string | null): void {
    const ts = (ms: number) => new Date(ms).toISOString();
    const lines: unknown[] = [{ type: "session", version: 3, id, timestamp: ts(0), cwd: workspace }];
    if (scenarioId) {
      lines.push({
        type: "custom",
        id: "c1",
        parentId: null,
        timestamp: ts(0),
        customType: "reprise-lab.scenario",
        data: { scenarioId },
      });
    }
    let parentId: string | null = scenarioId ? "c1" : null;
    for (const n of [1, 2, 3]) {
      const userTs = base + n * 1000;
      const u = `u${n}`;
      const a = `a${n}`;
      const t = `t${n}`;
      const f = `f${n}`;
      lines.push(
        {
          type: "message",
          id: u,
          parentId,
          timestamp: ts(userTs),
          message: { role: "user", content: [{ type: "text", text: `第 ${n} 轮：查询订单 A-${n}` }], timestamp: userTs },
        },
        {
          type: "message",
          id: a,
          parentId: u,
          timestamp: ts(userTs + 100),
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: `tc${n}`, name: "mcp__crm__get_order", arguments: { id: `A-${n}` } }],
            timestamp: userTs + 100,
            provider: "mock",
            model: "mock-1",
          },
        },
        {
          type: "message",
          id: t,
          parentId: a,
          timestamp: ts(userTs + 200),
          message: {
            role: "toolResult",
            toolCallId: `tc${n}`,
            toolName: "mcp__crm__get_order",
            content: [{ type: "text", text: `订单 A-${n} 已发货` }],
            isError: false,
            timestamp: userTs + 200,
          },
        },
        {
          type: "message",
          id: f,
          parentId: t,
          timestamp: ts(userTs + 300),
          message: {
            role: "assistant",
            content: [{ type: "text", text: `订单 A-${n} 已发货` }],
            timestamp: userTs + 300,
            provider: "mock",
            model: "mock-1",
          },
        },
      );
      parentId = f;
    }
    const sessionsDir = path.join(home, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(path.join(sessionsDir, `2026-01-01T00-00-00_${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  }

  async function setup() {
    const home = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(home, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    runtime = await createRuntime({ workspace, agentHome: home });
    await runtime.createScenario({ id: "crm", name: "CRM 助手", mcpServers: ["crm"] });
    writeThreeTurnSession(home, workspace, "s_range00001", "crm");
    writeThreeTurnSession(home, workspace, "s_range00002", "crm");
    return runtime;
  }

  it("lets an explicit turn range replace a stored time range, and an explicit time range replace a stored turn range (inclusive bounds)", async () => {
    const rt = await setup();
    const turnCycle = await rt.createEvalCycle({
      scenarioId: "crm",
      sessionId: "s_range00001",
      timeRange: { from: base + 1500, to: base + 3100 },
    });
    expect(turnCycle.source.timeRange).toEqual({ from: base + 1500, to: base + 3100 });
    const turnSuite = await rt.importEvalCycleSession(turnCycle.id, { turnRange: { from: 2, to: 3 } });
    expect(turnSuite.tasks.map((t) => t.id)).toEqual(["turn-2", "turn-3"]);
    for (const task of turnSuite.tasks) {
      expect(task.source?.turnRange).toEqual({ from: 2, to: 3 });
      expect(task.source?.timeRange).toBeUndefined();
    }

    const timeCycle = await rt.createEvalCycle({
      scenarioId: "crm",
      sessionId: "s_range00001",
      turnRange: { from: 1, to: 2 },
    });
    expect(timeCycle.source.turnRange).toEqual({ from: 1, to: 2 });
    // Inclusive boundary: the selected window starts exactly at turn 2 and ends exactly at turn 3.
    const timeSuite = await rt.importEvalCycleSession(timeCycle.id, { timeRange: { from: base + 2000, to: base + 3000 } });
    expect(timeSuite.tasks.map((t) => t.id)).toEqual(["turn-2", "turn-3"]);
    for (const task of timeSuite.tasks) {
      expect(task.source?.timeRange).toEqual({ from: base + 2000, to: base + 3000 });
      expect(task.source?.turnRange).toBeUndefined();
    }
  });

  it("inherits the stored range only for an unspecified selection on the same session; explicit all-turns does not inherit", async () => {
    const rt = await setup();
    const inherited = await rt.createEvalCycle({
      scenarioId: "crm",
      sessionId: "s_range00001",
      turnRange: { from: 2, to: 2 },
    });
    const inheritedSuite = await rt.importEvalCycleSession(inherited.id, {});
    expect(inheritedSuite.tasks.map((t) => t.id)).toEqual(["turn-2"]);
    expect(inheritedSuite.tasks[0]!.source?.turnRange).toEqual({ from: 2, to: 2 });
    expect(inheritedSuite.tasks[0]!.source?.timeRange).toBeUndefined();

    const all = await rt.createEvalCycle({
      scenarioId: "crm",
      sessionId: "s_range00001",
      timeRange: { from: base + 1000, to: base + 2000 },
    });
    const allSuite = await rt.importEvalCycleSession(all.id, { includeAllTurns: true });
    expect(allSuite.tasks.map((t) => t.id)).toEqual(["turn-1", "turn-2", "turn-3"]);
    for (const task of allSuite.tasks) {
      expect(task.source?.turnRange).toBeUndefined();
      expect(task.source?.timeRange).toBeUndefined();
    }
  });

  it("does not carry the old session range when switching sessions, and rejects mismatched scenarios without binding a suite", async () => {
    const rt = await setup();
    const cycle = await rt.createEvalCycle({
      scenarioId: "crm",
      sessionId: "s_range00001",
      turnRange: { from: 1, to: 2 },
    });
    // Same session ids in the second session are shifted? Here range {1,2} would match turns 1-2, so a last-turn default ("turn-3") proves no inheritance.
    const switched = await rt.importEvalCycleSession(cycle.id, { sessionId: "s_range00002" });
    expect(switched.tasks.map((t) => t.id)).toEqual(["turn-3"]);
    expect(switched.tasks[0]!.source?.sessionId).toBe("s_range00002");
    expect(switched.tasks[0]!.source?.turnRange).toBeUndefined();
    expect(switched.tasks[0]!.source?.timeRange).toBeUndefined();

    const home = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    writeThreeTurnSession(home, workspace, "s_other00001", "other");
    await rt.createScenario({ id: "other", name: "其他场景" });
    const fresh = await rt.createEvalCycle({ scenarioId: "crm", sessionId: "s_range00001" });
    await expect(rt.importEvalCycleSession(fresh.id, { sessionId: "s_other00001" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    expect((await rt.getEvalCycle(fresh.id)).suiteId).toBeUndefined();
  });

  it("rejects both ranges and reversed ranges without creating or rebinding a suite", async () => {
    const rt = await setup();
    const cycle = await rt.createEvalCycle({ scenarioId: "crm", sessionId: "s_range00001" });
    await expect(
      rt.importEvalCycleSession(cycle.id, { turnRange: { from: 1, to: 2 }, timeRange: { from: base, to: base + 3000 } }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(rt.importEvalCycleSession(cycle.id, { turnRange: { from: 3, to: 2 } })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(rt.importEvalCycleSession(cycle.id, { timeRange: { from: base + 3000, to: base + 1000 } })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    expect((await rt.getEvalCycle(cycle.id)).suiteId).toBeUndefined();
    await expect(rt.getEvalSuite("cycle-" + cycle.id.replace(/^cyc_/, ""))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("Runtime.getScenarioResources", () => {
  let tmp: string;
  let runtime: AgentService | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "scenario-resources-test-"));
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns scenario-owned skills with content and prompt snippets, and 404 for unknown scenarios", async () => {
    const home = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(home, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    runtime = await createRuntime({ workspace, agentHome: home });
    await runtime.createScenario({ id: "crm", name: "CRM 助手", skills: ["crm-only"], systemPrompt: "RULE" });
    await runtime.createScenario({ id: "empty", name: "空场景" });
    const skillDir = path.join(home, "scenarios", "crm", "skills", "crm-only");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: crm-only\ndescription: CRM skill\n---\n\nCRM_ONLY_BODY\n",
    );
    mkdirSync(path.join(home, "scenarios", "crm", "prompts"), { recursive: true });
    writeFileSync(path.join(home, "scenarios", "crm", "prompts", "style.md"), "PROMPT_SNIPPET_BODY");

    const resources = await runtime.getScenarioResources("crm");
    expect(resources.scenario.id).toBe("crm");
    expect(resources.skills).toHaveLength(1);
    expect(resources.skills[0]).toMatchObject({
      name: "crm-only",
      description: "CRM skill",
      source: "scenario",
      scenarioId: "crm",
      scenarioName: "CRM 助手",
      enabled: true,
    });
    expect(resources.skills[0]?.content).toContain("CRM_ONLY_BODY");
    expect(resources.prompts).toEqual([{ name: "style", content: "PROMPT_SNIPPET_BODY" }]);

    const empty = await runtime.getScenarioResources("empty");
    expect(empty.scenario.id).toBe("empty");
    expect(empty.skills).toEqual([]);
    expect(empty.prompts).toEqual([]);
    await expect(runtime.getScenarioResources("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("manages scenario-owned skills and prompt snippets with whitelist sync and validation", async () => {
    const home = path.join(tmp, "home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(home, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    runtime = await createRuntime({ workspace, agentHome: home });
    await runtime.createScenario({ id: "crm", name: "CRM 助手", skills: ["existing"], systemPrompt: "RULE" });
    await runtime.createScenario({ id: "open", name: "开放场景" });

    // Create auto-appends to a finite whitelist and writes SKILL.md under the scenario skills dir.
    const created = await runtime.createScenarioSkill("crm", {
      name: "new-skill",
      description: "New scenario skill",
      content: "# Body\n\nNEW_SKILL_BODY",
    });
    expect(created.scenario.skills).toEqual(["existing", "new-skill"]);
    expect(created.skills.map((s) => s.name)).toEqual(["new-skill"]);
    expect(created.skills[0]?.description).toBe("New scenario skill");
    expect(created.skills[0]?.content).toContain("NEW_SKILL_BODY");
    expect(created.skills[0]?.content).toContain('name: "new-skill"');
    const skillFile = path.join(home, "scenarios", "crm", "skills", "new-skill", "SKILL.md");
    expect(existsSync(skillFile)).toBe(true);

    await expect(
      runtime.createScenarioSkill("crm", { name: "new-skill", description: "dup" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(
      runtime.createScenarioSkill("crm", { name: "Bad Name", description: "bad" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });

    // Update replaces raw SKILL.md content and requires the frontmatter name to stay stable.
    const updated = await runtime.updateScenarioSkill("crm", "new-skill", {
      content: "---\nname: new-skill\ndescription: Updated desc\n---\n\nUPDATED_SKILL_BODY\n",
    });
    expect(updated.skills[0]).toMatchObject({ name: "new-skill", description: "Updated desc" });
    expect(updated.skills[0]?.content).toContain("UPDATED_SKILL_BODY");
    await expect(
      runtime.updateScenarioSkill("crm", "new-skill", { content: "---\nname: other\ndescription: d\n---\n" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(runtime.updateScenarioSkill("crm", "missing", { content: "x" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // A scenario with an unrestricted skill list keeps skills === null.
    const openCreated = await runtime.createScenarioSkill("open", { name: "open-skill", description: "Open" });
    expect(openCreated.scenario.skills).toBeNull();
    expect(openCreated.skills.map((s) => s.name)).toEqual(["open-skill"]);

    // Delete removes the skill directory and drops the name from a finite whitelist.
    const afterDeleteSkill = await runtime.deleteScenarioSkill("crm", "new-skill");
    expect(afterDeleteSkill.scenario.skills).toEqual(["existing"]);
    expect(afterDeleteSkill.skills).toEqual([]);
    expect(existsSync(path.join(home, "scenarios", "crm", "skills", "new-skill"))).toBe(false);
    await expect(runtime.deleteScenarioSkill("crm", "new-skill")).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Prompt snippets: create, update, delete with duplicate/missing/validation errors.
    const withPrompt = await runtime.createScenarioPrompt("crm", { name: "new-prompt", content: "NEW_PROMPT_BODY" });
    expect(withPrompt.prompts).toEqual([{ name: "new-prompt", content: "NEW_PROMPT_BODY" }]);
    expect(existsSync(path.join(home, "scenarios", "crm", "prompts", "new-prompt.md"))).toBe(true);
    await expect(
      runtime.createScenarioPrompt("crm", { name: "new-prompt", content: "dup" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(
      runtime.createScenarioPrompt("crm", { name: "../escape", content: "bad" }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(
      runtime.createScenarioPrompt("crm", { name: "blank", content: "   " }),
    ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    const afterPromptUpdate = await runtime.updateScenarioPrompt("crm", "new-prompt", { content: "PROMPT_V2" });
    expect(afterPromptUpdate.prompts).toEqual([{ name: "new-prompt", content: "PROMPT_V2" }]);
    await expect(
      runtime.updateScenarioPrompt("crm", "missing", { content: "x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const afterPromptDelete = await runtime.deleteScenarioPrompt("crm", "new-prompt");
    expect(afterPromptDelete.prompts).toEqual([]);
    await expect(runtime.deleteScenarioPrompt("crm", "new-prompt")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(runtime.createScenarioSkill("missing", { name: "x-skill", description: "d" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
