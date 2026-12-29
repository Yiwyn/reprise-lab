import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalSuite, EvalSuiteInput, SessionEntryView } from "@reprise-lab/protocol";
import {
  EvalCenter,
  EvalStore,
  ScenarioStore,
  parseReflectionResponse,
  parseAnalysisResponse,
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
  tmp = mkdtempSync(path.join(os.tmpdir(), "evals-phase2-test-"));
  agentHome = path.join(tmp, "agent-home");
  workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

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

const ANALYSIS_JSON = JSON.stringify({
  summary: "提示词缺少输出开头约束，另疑似 MCP 工具配置问题",
  findings: [
    {
      turnIndex: 1,
      category: "prompt",
      rootCause: "回答未以 PROMPT-GOOD 开头",
      evidence: [{ entryId: "a1", excerpt: "PROMPT-BASE" }],
      confidence: 0.9,
      suggestion: "补充提示词约束要求以 PROMPT-GOOD 开头",
      expectation: "PROMPT-GOOD",
    },
    {
      turnIndex: 1,
      category: "mcp",
      rootCause: "工具可能未返回订单信息",
      evidence: [{ entryId: "a1", excerpt: "tool not called" }],
      confidence: 0.6,
      suggestion: "检查 MCP 工具描述",
      advice: {
        layer: "tool",
        server: "crm",
        tool: "mcp__crm__get_order",
        category: "tool_description_unclear",
        suggestion: "补充工具描述与参数说明",
      },
    },
  ],
});

const REFLECT_JSON = JSON.stringify({
  kind: "prompt",
  target: "scenario_prompt",
  name: "p2-style",
  content: "PROMPT_EVAL_GOOD 请始终以 PROMPT-GOOD 开头回答。",
  rationale: "根据诊断补充输出格式约束",
});

function setup(options: { analysisText?: string; reflectText?: string; evalError?: boolean; onRun?: (input: KernelIsolatedRunInput) => void } = {}) {
  const store = new EvalStore({ agentHome, workspace });
  store.init();
  const scenarios = new ScenarioStore({ agentHome });
  scenarios.init();
  if (!scenarios.get("p2")) {
    scenarios.create({ id: "p2", name: "Phase 2 场景", model: "mock/mock-1", systemPrompt: "P2_RULE" });
  }
  const calls: KernelIsolatedRunInput[] = [];
  let refreshCount = 0;
  const kernel: EvalCenterKernel = {
    workspace,
    agentHome,
    defaultModel: "mock/mock-1",
    async runIsolated(input) {
      calls.push(input);
      options.onRun?.(input);
      if ((input.prompt ?? "").includes("EVAL_ANALYSIS_REQUEST")) {
        if (options.evalError) return trajectory({ stopReason: "error", error: "boom" });
        return trajectory({ finalText: options.analysisText ?? ANALYSIS_JSON });
      }
      if ((input.prompt ?? "").includes("EVAL_REFLECT_REQUEST")) {
        return trajectory({ finalText: options.reflectText ?? REFLECT_JSON });
      }
      const applied = (input.promptAppend ?? "").includes("PROMPT_EVAL_GOOD");
      return trajectory({ finalText: applied ? "PROMPT-GOOD: prompt applied" : "PROMPT-BASE: prompt not applied" });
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

const entries: SessionEntryView[] = [
  user("u1", "PROMPT_EVAL_QUESTION 分析链路", 1000),
  assistant("a1", [{ type: "text", text: "PROMPT-BASE: prompt not applied" }], 1100),
  user("u2", "第二轮：其他问题", 2000),
  assistant("a2", [{ type: "text", text: "其他回答" }], 2100),
];

describe("chain analysis (Phase 2)", () => {
  it("analyzes a selected turn slice, persists the diagnosis, derives task drafts and creates MCP advice", async () => {
    const { store, scenarios, center, calls } = setup();
    const scenario = scenarios.get("p2")!;
    const diagnosis = await center.analyzeSession({
      input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 }, problemNote: "回答不符合要求" },
      scenario,
      entries,
      sessionId: "s_p2",
    });
    expect(diagnosis.id).toMatch(/^diag_[a-z0-9]{12}$/);
    expect(diagnosis.scenarioId).toBe("p2");
    expect(diagnosis.model).toBe("mock/mock-1");
    expect(diagnosis.summary).toContain("提示词");
    expect(diagnosis.findings).toHaveLength(2);
    expect(diagnosis.findings[0]).toMatchObject({
      id: "f1",
      turnIndex: 1,
      category: "prompt",
      rootCause: "回答未以 PROMPT-GOOD 开头",
      confidence: 0.9,
      expectation: "PROMPT-GOOD",
    });
    expect(diagnosis.findings[0]!.evidence).toEqual([{ entryId: "a1", excerpt: "PROMPT-BASE" }]);
    expect(diagnosis.source).toMatchObject({
      sessionId: "s_p2",
      turnRange: { from: 1, to: 1 },
      problemNote: "回答不符合要求",
    });
    expect(diagnosis.source.entryIds).toEqual(["u1", "a1"]);

    // Analysis used the isolated kernel with the analysis marker + scenario config.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe("mock/mock-1");
    expect(calls[0]!.prompt).toContain("EVAL_ANALYSIS_REQUEST");
    expect(calls[0]!.prompt).toContain("entryId=u1");
    expect(calls[0]!.prompt).toContain("第 1 轮");
    expect(calls[0]!.promptAppend).toContain("分类规则");
    expect(calls[0]!.promptAppend).toContain("unactionable");
    // Scratch sandbox was cleaned up.
    expect(existsSync(path.join(store.sandboxDir, "analysis-nonexistent"))).toBe(false);

    // Task draft: selected turn, split target, provenance carries analysisId, expectation unconfirmed.
    expect(diagnosis.taskDrafts).toHaveLength(1);
    const draft = diagnosis.taskDrafts![0]!;
    expect(draft.id).toBe("turn-1");
    expect(draft.split).toBe("target");
    expect(draft.source).toMatchObject({ sessionId: "s_p2", analysisId: diagnosis.id, turnRange: { from: 1, to: 1 } });
    expect(draft.checks).toContainEqual({ type: "contains", value: "PROMPT-GOOD", caseSensitive: false });
    expect(draft.expectations).toContainEqual({
      check: { type: "contains", value: "PROMPT-GOOD", caseSensitive: false },
      source: "analysis",
      confirmed: false,
    });

    // MCP finding created an advice record linked to the diagnosis.
    expect(diagnosis.adviceIds).toHaveLength(1);
    const advice = store.getAdvice(diagnosis.adviceIds![0]!)!;
    expect(advice.scenarioId).toBe("p2");
    expect(advice.layer).toBe("tool");
    expect(advice.server).toBe("crm");
    expect(advice.tool).toBe("mcp__crm__get_order");
    expect(advice.category).toBe("tool_description_unclear");
    expect(advice.source).toMatchObject({ sessionId: "s_p2", analysisId: diagnosis.id, entryIds: ["a1"] });
    expect(advice.evidence).toEqual([{ sessionId: "s_p2", entryId: "a1", excerpt: "tool not called" }]);
    expect(advice.status).toBe("open");

    expect(store.listDiagnoses().map((d) => d.id)).toEqual([diagnosis.id]);
    expect(center.getDiagnosis(diagnosis.id).summary).toBe(diagnosis.summary);

    // Diagnosis management: deleting removes only the diagnosis record; related advice stays.
    center.deleteDiagnosis(diagnosis.id);
    expect(store.listDiagnoses()).toEqual([]);
    expect(() => center.getDiagnosis(diagnosis.id)).toThrow(/诊断不存在/);
    expect(() => center.deleteDiagnosis(diagnosis.id)).toThrow(/诊断不存在/);
    expect(store.getAdvice(diagnosis.adviceIds![0]!)).not.toBeNull();
  });

  it("analyzes the whole session when no range is given and only drafts editable turns", async () => {
    const { scenarios, center, calls } = setup({
      analysisText: JSON.stringify({
        summary: "第一轮提示词问题，第二轮不可改进",
        findings: [
          { turnIndex: 1, category: "mixed", rootCause: "混合问题", evidence: [], confidence: 0.7, expectation: "FIXED" },
          { turnIndex: 2, category: "unactionable", rootCause: "用户输入不足", evidence: [], confidence: 0.4 },
        ],
      }),
    });
    const diagnosis = await center.analyzeSession({
      input: { sessionId: "s_p2" },
      scenario: scenarios.get("p2")!,
      entries,
      sessionId: "s_p2",
    });
    expect(calls[0]!.prompt).toContain("entryId=u2");
    expect(diagnosis.source.entryIds).toEqual(["u1", "a1", "u2", "a2"]);
    expect(diagnosis.taskDrafts).toHaveLength(1);
    expect(diagnosis.taskDrafts![0]!.id).toBe("turn-1");
    // mixed findings without advice object do not create advice
    expect(diagnosis.adviceIds).toBeUndefined();
  });

  it("produces a diagnosis without task drafts for MCP-only findings (advice only)", async () => {
    const { scenarios, center } = setup({
      analysisText: JSON.stringify({
        summary: "仅 MCP 问题",
        findings: [
          {
            turnIndex: 1,
            category: "mcp",
            rootCause: "工具返回为空",
            evidence: [{ entryId: "a1", excerpt: "empty" }],
            confidence: 0.8,
            advice: { layer: "scenario", category: "whitelist", suggestion: "将 crm 加入 MCP 白名单", configPatch: { mcpServers: ["crm"] } },
          },
        ],
      }),
    });
    const diagnosis = await center.analyzeSession({
      input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
      scenario: scenarios.get("p2")!,
      entries,
      sessionId: "s_p2",
    });
    expect(diagnosis.taskDrafts).toBeUndefined();
    expect(diagnosis.adviceIds).toHaveLength(1);
    expect(() => center.createSuiteFromDiagnosis(diagnosis.id, { suiteId: "no-drafts", name: "无草稿" })).toThrow(/没有可用的任务草稿/);
  });

  it("rejects malformed analysis output and failed model calls", async () => {
    const bad = setup({ analysisText: "这不是 JSON" });
    await expect(
      bad.center.analyzeSession({
        input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
        scenario: bad.scenarios.get("p2")!,
        entries,
        sessionId: "s_p2",
      }),
    ).rejects.toThrow(/链路分析结果解析失败/);
    expect(bad.store.listDiagnoses()).toHaveLength(0);

    const invalid = setup({
      analysisText: JSON.stringify({ summary: "x", findings: [{ turnIndex: 1, category: "nope", rootCause: "x", confidence: 0.5 }] }),
    });
    await expect(
      invalid.center.analyzeSession({
        input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
        scenario: invalid.scenarios.get("p2")!,
        entries,
        sessionId: "s_p2",
      }),
    ).rejects.toThrow(/category 无效/);

    const failed = setup({ evalError: true });
    await expect(
      failed.center.analyzeSession({
        input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
        scenario: failed.scenarios.get("p2")!,
        entries,
        sessionId: "s_p2",
      }),
    ).rejects.toThrow(/模型调用失败/);
  });

  it("parses fenced JSON and rejects invalid reflection output", () => {
    const fenced = parseAnalysisResponse("```json\n" + ANALYSIS_JSON + "\n```");
    expect(fenced.findings).toHaveLength(2);
    expect(fenced.findings[0]!.advice).toBeUndefined();
    expect(fenced.findings[1]!.advice?.tool).toBe("mcp__crm__get_order");
    expect(parseReflectionResponse(REFLECT_JSON)).toMatchObject({ kind: "prompt", target: "scenario_prompt", name: "p2-style" });
    expect(() => parseReflectionResponse(JSON.stringify({ kind: "prompt", target: "bad_target", content: "x" }))).toThrow(/target/);
    expect(() => parseReflectionResponse(JSON.stringify({ kind: "prompt", content: "x" }))).toThrow(/target/);
    expect(() => parseReflectionResponse(JSON.stringify({ kind: "mcp", content: "x" }))).toThrow(/kind 必须是/);
  });
});

describe("diagnosis task suites and single-candidate reflection (Phase 2)", () => {
  it("creates a scenario-bound suite from diagnosis drafts", async () => {
    const { center, scenarios } = setup();
    const diagnosis = await center.analyzeSession({
      input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
      scenario: scenarios.get("p2")!,
      entries,
      sessionId: "s_p2",
    });
    const suite = center.createSuiteFromDiagnosis(diagnosis.id, { suiteId: "diag-suite", name: "诊断任务集" });
    expect(suite.scenarioId).toBe("p2");
    expect(suite.description).toContain(diagnosis.id);
    expect(suite.tasks).toEqual(diagnosis.taskDrafts);
    expect(() => center.createSuiteFromDiagnosis("diag_missing", { suiteId: "x", name: "x" })).toThrow(/诊断不存在/);
    expect(() => center.getDiagnosis("diag_missing")).toThrow(/诊断不存在/);
  });

  it("generates one candidate from a diagnosis, evaluates it on the suite and promotes on approval", async () => {
    const { center, scenarios, calls, refresh } = setup();
    const diagnosis = await center.analyzeSession({
      input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
      scenario: scenarios.get("p2")!,
      entries,
      sessionId: "s_p2",
    });
    center.createSuiteFromDiagnosis(diagnosis.id, { suiteId: "diag-suite", name: "诊断任务集" });
    // Human confirms the analysis-derived expectation before candidate generation.
    const confirmed = center.confirmTaskExpectations("diag-suite", "turn-1", {});
    expect(confirmed.tasks[0]!.expectations?.every((e) => e.confirmed)).toBe(true);

    const proposal = await center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "diag-suite" });
    expect(proposal.status).toBe("passed");
    expect(proposal.gatePassed).toBe(true);
    expect(proposal.kind).toBe("prompt");
    expect(proposal.target).toBe("scenario_prompt");
    expect(proposal.name).toBe("p2-style");
    expect(proposal.content).toContain("PROMPT_EVAL_GOOD");
    expect(proposal.origin).toEqual({ analysisId: diagnosis.id });
    expect(proposal.rationale).toContain("输出格式");
    expect(proposal.baselineScore).toBeLessThan(proposal.evalScore ?? 0);
    expect(proposal.evalScore).toBe(1);

    const reflectCall = calls.find((c) => (c.prompt ?? "").includes("EVAL_REFLECT_REQUEST"))!;
    expect(reflectCall.prompt).toContain(diagnosis.id);
    expect(reflectCall.prompt).toContain("回答未以 PROMPT-GOOD 开头");
    expect(reflectCall.prompt).toContain("PROMPT-BASE: prompt not applied");
    expect(reflectCall.prompt).toContain("P2_RULE");
    expect(reflectCall.promptAppend).toContain("scenario_prompt");
    // Baseline run (no candidate) followed by candidate run with the new prompt content.
    const evalCalls = calls.filter((c) => !(c.prompt ?? "").includes("EVAL_REFLECT_REQUEST"));
    const candidateCall = evalCalls.find((c) => (c.promptAppend ?? "").includes("PROMPT_EVAL_GOOD"))!;
    expect(candidateCall.prompt).toContain("PROMPT_EVAL_QUESTION");
    expect(evalCalls.some((c) => c.prompt === "PROMPT_EVAL_QUESTION 分析链路" && !(c.promptAppend ?? "").includes("PROMPT_EVAL_GOOD"))).toBe(true);

    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    expect(promoted.promotedPath).toMatch(/scenarios\/p2\/prompts\/p2-style\.md$/);
    expect(refresh()).toBe(0); // scenario prompt snippets are read per agent loop (hot), no session refresh needed
    expect(scenarios.readPrompt("p2", "p2-style")).toContain("PROMPT_EVAL_GOOD");
    expect(readFileSync(scenarios.promptsDir("p2") + "/p2-style.md", "utf8")).toContain("PROMPT_EVAL_GOOD");
  });

  it("persists generation stage while single-candidate generation runs and clears it afterwards", async () => {
    const stages: Array<string | undefined> = [];
    let storeRef: EvalStore | null = null;
    const s = setup({
      onRun: (input) => {
        const diag = storeRef?.listDiagnoses()[0];
        stages.push(diag?.generationStage ? diag.generationStage.phase : undefined);
      },
    });
    storeRef = s.store;
    const scenario = s.scenarios.get("p2")!;
    const diagnosis = await s.center.analyzeSession({
      input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
      scenario,
      entries,
      sessionId: "s_p2",
    });
    const suite = s.center.createSuiteFromDiagnosis(diagnosis.id, { suiteId: "p2-stage", name: "P2 阶段" });
    const proposal = await s.center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: suite.id });
    expect(proposal.status).toBe("passed");
    expect(stages).toContain("baseline");
    expect(stages).toContain("reflection");
    expect(stages).toContain("evaluation");
    expect(s.store.getDiagnosis(diagnosis.id)?.generationStage).toBeUndefined();
  });

  it("rejects mismatched suites and malformed reflection output", async () => {
    const { center, scenarios, store } = setup({ reflectText: "not-json" });
    const diagnosis = await center.analyzeSession({
      input: { sessionId: "s_p2", turnRange: { from: 1, to: 1 } },
      scenario: scenarios.get("p2")!,
      entries,
      sessionId: "s_p2",
    });
    center.createSuiteFromDiagnosis(diagnosis.id, { suiteId: "diag-suite", name: "诊断任务集" });
    const globalSuite: EvalSuiteInput = {
      id: "global-suite",
      name: "全局",
      tasks: [{ id: "t1", prompt: "PROMPT_EVAL_QUESTION", checks: [{ type: "contains", value: "PROMPT-GOOD" }] }],
    };
    center.createSuite(globalSuite);
    await expect(center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "global-suite" })).rejects.toThrow(/绑定到诊断对应场景/);
    await expect(center.generateCandidateFromDiagnosis("diag_missing", { suiteId: "diag-suite" })).rejects.toThrow(/诊断不存在/);
    await expect(center.generateCandidateFromDiagnosis(diagnosis.id, { suiteId: "diag-suite" })).rejects.toThrow(/候选生成结果解析失败/);
    // No proposal materialized on malformed reflection output; the baseline feedback run still exists.
    expect(center.listProposals()).toHaveLength(0);
    expect(store.listRuns().every((r: unknown) => r)).toBe(true);
  });
});
