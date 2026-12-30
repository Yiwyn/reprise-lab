import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalDiagnosis, EvalSuiteInput, EvolutionCandidate, EvolutionRun } from "@reprise-lab/protocol";
import {
  EvalCenter,
  EvalStore,
  ScenarioStore,
  computeEditableScore,
  computeParetoFrontier,
  pickBestCandidate,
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
  tmp = mkdtempSync(path.join(os.tmpdir(), "evals-phase3-test-"));
  agentHome = path.join(tmp, "agent-home");
  workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function candJson(content: string, name = "evo-style", target = "scenario_prompt"): string {
  return JSON.stringify({ kind: "prompt", target, name, content, rationale: `scripted:${content}` });
}

function makeCandidate(partial: Partial<EvolutionCandidate> & Pick<EvolutionCandidate, "id" | "perTask">): EvolutionCandidate {
  return {
    parents: [],
    generation: 0,
    origin: "seed",
    kind: "prompt",
    target: "scenario_prompt",
    name: "evo-style",
    content: "content",
    feasible: false,
    createdAt: 1,
    ...partial,
  };
}

const baseTasks: EvalSuiteInput["tasks"] = [
  { id: "target", prompt: "T_QUESTION", split: "target", checks: [{ type: "contains", value: "TARGET_GOOD" }] },
  { id: "reg", prompt: "R_QUESTION", split: "regression", checks: [{ type: "contains", value: "REG_GOOD" }] },
  { id: "hold", prompt: "H_QUESTION", split: "holdout", checks: [{ type: "contains", value: "HOLD_OK" }] },
  { id: "mcp", prompt: "M_QUESTION", rootCause: "mcp", checks: [{ type: "contains", value: "MCP_OK" }] },
];

interface SetupOptions {
  scenarioId?: string;
  scenarioSystemPrompt?: string;
  evalMode?: "normal" | "baseline-error";
  evolutionReplies?: string[];
  seedReply?: string;
  seedReplyFor?: (prompt: string) => string;
  diagnosisFindings?: EvalDiagnosis["findings"];
  scenarioSkills?: Array<{ name: string; content: string }>;
  onRun?: (input: KernelIsolatedRunInput) => void;
  withDiagnosis?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const scenarioId = options.scenarioId ?? "evo";
  const store = new EvalStore({ agentHome, workspace });
  store.init();
  const scenarios = new ScenarioStore({ agentHome });
  scenarios.init();
  scenarios.create({ id: scenarioId, name: "GEPA 场景", model: "mock/mock-1", systemPrompt: options.scenarioSystemPrompt ?? "EVO_RULE" });
  for (const skill of options.scenarioSkills ?? []) {
    scenarios.writeSkill(scenarioId, skill.name, skill.content);
  }
  const calls: KernelIsolatedRunInput[] = [];
  let evolutionIndex = 0;
  const kernel: EvalCenterKernel = {
    workspace,
    agentHome,
    defaultModel: "mock/mock-1",
    async runIsolated(input) {
      calls.push(input);
      options.onRun?.(input);
      const prompt = input.prompt ?? "";
      if (prompt.includes("EVAL_ANALYSIS_REQUEST")) {
        return trajectory({ finalText: JSON.stringify({ summary: "x", findings: [] }) });
      }
      if (prompt.includes("EVAL_REFLECT_REQUEST")) {
        return trajectory({
          finalText:
            options.seedReplyFor?.(prompt) ??
            options.seedReply ??
            candJson("CAND_FIX seed"),
        });
      }
      if (prompt.includes("EVOLUTION_REFLECT_REQUEST")) {
        const reply = options.evolutionReplies?.[evolutionIndex++];
        if (reply === undefined) return trajectory({ stopReason: "error", error: "no scripted evolution reply" });
        return trajectory({ finalText: reply });
      }
      if (options.evalMode === "baseline-error") {
        return trajectory({ stopReason: "error", error: "kernel boom" });
      }
      const sys = input.promptAppend ?? "";
      if (prompt === "T_QUESTION") {
        const skillFile = path.join(input.workspace, "skills", "evo-flow", "SKILL.md");
        const skillContent = existsSync(skillFile) ? readFileSync(skillFile, "utf8") : "";
        return trajectory({
          finalText: sys.includes("CAND_FIX") || skillContent.includes("SKILL_FIX") ? "TARGET_GOOD" : "TARGET_BAD",
        });
      }
      if (prompt === "R_QUESTION") return trajectory({ finalText: sys.includes("BREAK_REG") ? "REG_BAD" : "REG_GOOD" });
      if (prompt === "H_QUESTION") return trajectory({ finalText: sys.includes("BREAK_HOLD") ? "HOLD_BAD" : "HOLD_OK" });
      if (prompt === "M_QUESTION") return trajectory({ finalText: "MCP_BAD" });
      if (prompt === "MCP_T_QUESTION") {
        const replay = input.mcpReplay ?? [];
        const toolCalls = replay.map((entry) => ({
          name: entry.tool,
          args: entry.args ?? {},
          content: `CAPTURED:${entry.result}`,
          isError: false,
        }));
        const finalText = sys.includes("CAND_MCP")
          ? `FIXED:${replay[0]?.result ?? "NONE"}`
          : `BASE:${replay[0]?.result ?? "NONE"}`;
        return trajectory({ finalText, toolCalls });
      }
      return trajectory({ finalText: prompt });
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
  if (options.withDiagnosis) {
    store.saveDiagnosis({
      id: "diag_evo00000001",
      scenarioId,
      source: { sessionId: "s_evo" },
      summary: "提示词缺少 CAND_FIX 输出约束",
      findings: options.diagnosisFindings ?? [
        {
          id: "f1",
          turnIndex: 1,
          category: "prompt",
          rootCause: "回答未满足要求",
          evidence: [],
          confidence: 0.9,
          suggestion: "补充输出约束",
          expectation: "TARGET_GOOD",
        },
      ],
      createdAt: 1,
    });
  }
  return { store, scenarios, center, calls };
}

function evoSuite(id = "evo-suite", scenarioId: string | null = "evo", tasks = baseTasks): EvalSuiteInput {
  return { id, name: "GEPA 任务集", scenarioId, tasks };
}

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe("GEА Pareto helpers (Phase 3)", () => {
  const suite = { tasks: baseTasks } as never as Parameters<typeof computeParetoFrontier>[1];

  it("computes non-dominated frontier over editable task vectors, ignoring MCP tasks and preferring feasible candidates", () => {
    const a = makeCandidate({ id: "a", perTask: { target: 1, reg: 1, hold: 1, mcp: 0 }, feasible: true, runId: "r1", editableScore: 1 });
    const b = makeCandidate({ id: "b", perTask: { target: 0.5, reg: 1, hold: 1, mcp: 0 }, feasible: true, runId: "r2", editableScore: 0.8333 });
    const c = makeCandidate({ id: "c", perTask: { target: 1, reg: 1, hold: 0.5, mcp: 0 }, feasible: true, runId: "r3", editableScore: 0.8333 });
    const d = makeCandidate({ id: "d", perTask: { target: 1, reg: 1, hold: 1, mcp: 0 }, feasible: false, runId: "r4", editableScore: 1 });
    expect(computeParetoFrontier([a, b, c, d], suite)).toEqual(["a"]);
    // Equal vectors do not dominate each other.
    const a2 = makeCandidate({ id: "a2", perTask: { target: 1, reg: 1, hold: 1, mcp: 0 }, feasible: true, runId: "r5", editableScore: 1 });
    expect(computeParetoFrontier([a, a2], suite)).toEqual(["a", "a2"]);
    // MCP task score differences are ignored.
    const m = makeCandidate({ id: "m", perTask: { target: 1, reg: 1, hold: 1, mcp: 1 }, feasible: true, runId: "r6", editableScore: 1 });
    expect(computeParetoFrontier([a, m], suite)).toEqual(["a", "m"]);
    // When no feasible candidates exist, fall back to evaluated candidates.
    const i1 = makeCandidate({ id: "i1", perTask: { target: 1, reg: 0, hold: 1, mcp: 0 }, feasible: false, runId: "r7", editableScore: 0.6667 });
    const i2 = makeCandidate({ id: "i2", perTask: { target: 0, reg: 1, hold: 1, mcp: 0 }, feasible: false, runId: "r8", editableScore: 0.6667 });
    expect(computeParetoFrontier([i1, i2], suite).sort()).toEqual(["i1", "i2"]);
    // Error / unevaluated candidates are excluded.
    const err = makeCandidate({ id: "err", perTask: {}, feasible: false, error: "boom", runId: "r9" });
    expect(computeParetoFrontier([err, i1, i2], suite).sort()).toEqual(["i1", "i2"]);
  });

  it("picks the best feasible frontier candidate and computes editable scores excluding MCP root cause", () => {
    const suiteLike = { tasks: baseTasks } as never as Parameters<typeof computeParetoFrontier>[1];
    expect(computeEditableScore({ target: 1, reg: 1, hold: 0, mcp: 1 }, suiteLike)).toBe(0.6667);
    const a = makeCandidate({ id: "a", perTask: { target: 1, reg: 1, hold: 1, mcp: 0 }, feasible: true, runId: "r1", editableScore: 1, createdAt: 1 });
    const b = makeCandidate({ id: "b", perTask: { target: 1, reg: 1, hold: 1, mcp: 0 }, feasible: false, runId: "r2", editableScore: 1, createdAt: 2 });
    expect(pickBestCandidate([b, a], ["a"])).toBe("a");
    const c = makeCandidate({ id: "c", perTask: { target: 1, reg: 1, hold: 1, mcp: 0 }, feasible: true, runId: "r3", editableScore: 1, createdAt: 0 });
    expect(pickBestCandidate([a, c], ["a", "c"])).toBe("c");
  });
});

describe("GEPA evolution engine (Phase 3)", () => {
  it("runs analysis seed + Pareto mutation/merge generations, audits lineage, guards regression and materializes an approvable proposal", async () => {
    const { store, scenarios, center, calls } = await setup({
      withDiagnosis: true,
      evolutionReplies: [
        candJson("CAND_FIX child1"),
        candJson("CAND_FIX BREAK_REG merge"),
        candJson("CAND_FIX child3", "evo-style"),
      ],
    });
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      analysisId: "diag_evo00000001",
      budget: { maxGenerations: 3, maxEvalRuns: 10, maxReflectionCalls: 10 },
    });
    expect(evolution.status).toBe("completed");
    expect(evolution.stopReason).toBe("max_generations");
    expect(evolution.scenarioId).toBe("evo");
    expect(evolution.baselineRunId).toMatch(/^run_/);
    expect(evolution.generation).toBe(3);
    expect(evolution.cost?.evalRuns).toBe(5);
    expect(evolution.cost?.reflectionCalls).toBe(4);
    expect(evolution.candidates).toHaveLength(4);

    const [seed, child1, merge, child3] = evolution.candidates;
    expect(seed!.origin).toBe("analysis");
    expect(seed!.parents).toEqual([]);
    expect(seed!.generation).toBe(0);
    expect(seed!.feasible).toBe(true);
    expect(seed!.content).toBe("CAND_FIX seed");
    expect(seed!.perTask).toEqual({ target: 1, reg: 1, hold: 1, mcp: 0 });
    expect(seed!.editableScore).toBe(1);
    expect(seed!.runId).toBeTruthy();

    expect(child1!.origin).toBe("reflection");
    expect(child1!.parents).toEqual([seed!.id]);
    expect(child1!.generation).toBe(1);
    expect(child1!.feasible).toBe(true);
    expect(child1!.parents).toHaveLength(1);

    expect(merge!.origin).toBe("merge");
    expect(merge!.generation).toBe(2);
    expect(merge!.parents).toHaveLength(2);
    expect(new Set(merge!.parents)).toEqual(new Set([seed!.id, child1!.id]));
    expect(merge!.feasible).toBe(false);
    expect(merge!.perTask.reg).toBe(0);
    expect(merge!.eliminatedBy).toContain("任务 reg 退化");

    expect(child3!.origin).toBe("reflection");
    expect(child3!.generation).toBe(3);
    expect(child3!.feasible).toBe(true);

    expect(new Set(evolution.frontier)).toEqual(new Set([seed!.id, child1!.id, child3!.id]));
    expect(evolution.frontier).not.toContain(merge!.id);
    expect(evolution.bestCandidateId).toBeTruthy();
    expect(evolution.frontier).toContain(evolution.bestCandidateId!);

    // Reflection prompts carry the diagnosis, generation, mode and parent contents.
    const evoPrompts = calls.filter((c) => (c.prompt ?? "").includes("EVOLUTION_REFLECT_REQUEST"));
    expect(evoPrompts).toHaveLength(3);
    expect(evoPrompts[0]!.prompt).toContain("演化代数：1");
    expect(evoPrompts[0]!.prompt).toContain("变异（mutate）");
    expect(evoPrompts[0]!.prompt).toContain("CAND_FIX seed");
    expect(evoPrompts[0]!.prompt).toContain("提示词缺少 CAND_FIX 输出约束");
    expect(evoPrompts[1]!.prompt).toContain("演化代数：2");
    expect(evoPrompts[1]!.prompt).toContain("合并（merge）");
    expect(evoPrompts[1]!.prompt).toContain("CAND_FIX seed");
    expect(evoPrompts[1]!.prompt).toContain("CAND_FIX child1");
    expect(evoPrompts[2]!.prompt).toContain("演化代数：3");

    // Candidate runs are auditable and linked to the evolution.
    const seedRun = store.getRun(seed!.runId!)!;
    expect(seedRun.evolutionRunId).toBe(evolution.id);
    expect(seedRun.candidateId).toBe(seed!.id);
    expect(store.listRuns()).toHaveLength(5);
    expect(store.listEvolutions().map((e) => e.id)).toEqual([evolution.id]);

    // Infeasible candidate cannot be materialized.
    expect(() => center.materializeEvolutionCandidate(evolution.id, merge!.id)).toThrow(/只能物化已评测通过的可行候选/);

    const proposal = center.materializeEvolutionCandidate(evolution.id, seed!.id);
    expect(proposal.status).toBe("passed");
    expect(proposal.gatePassed).toBe(true);
    expect(proposal.kind).toBe("prompt");
    expect(proposal.target).toBe("scenario_prompt");
    expect(proposal.name).toBe("evo-style");
    expect(proposal.content).toBe("CAND_FIX seed");
    expect(proposal.origin).toEqual({
      evolutionRunId: evolution.id,
      candidateId: seed!.id,
      analysisId: "diag_evo00000001",
    });
    expect(proposal.baselineRunId).toBe(evolution.baselineRunId);
    expect(proposal.evalRunId).toBe(seed!.runId);
    expect(proposal.baselineScore).toBe(0.5);
    expect(proposal.evalScore).toBe(0.75);
    // Idempotent materialization reuses the proposal.
    expect(center.materializeEvolutionCandidate(evolution.id, seed!.id).id).toBe(proposal.id);
    expect(center.getEvolution(evolution.id).candidates[0]!.proposalId).toBe(proposal.id);

    const promoted = await center.approveProposal(proposal.id);
    expect(promoted.status).toBe("promoted");
    expect(promoted.promotedPath).toMatch(/scenarios\/evo\/prompts\/evo-style\.md$/);
    expect(scenarios.readPrompt("evo", "evo-style")).toBe("CAND_FIX seed");
  });

  it("stops before reflection when the baseline already scores full marks on the target", async () => {
    const { center, calls } = await setup({ withDiagnosis: true, scenarioSystemPrompt: "CAND_FIX" });
    center.createSuite(evoSuite());
    await expect(center.generateCandidateFromDiagnosis("diag_evo00000001", { suiteId: "evo-suite" }))
      .rejects.toThrow(/未复现/);
    const evo = await center.runEvolution({ suiteId: "evo-suite", analysisId: "diag_evo00000001" });
    expect(evo.status).toBe("completed");
    expect(evo.candidates).toHaveLength(0);
    expect(evo.events?.some(e => e.message.includes("未复现"))).toBe(true);
    expect(calls.every(call => !call.prompt?.includes("REFLECT_REQUEST"))).toBe(true);
  });

  it("pauses after distinct seeds fail the same target check", async () => {
    const { center } = await setup();
    center.createSuite(evoSuite());
    const evo = await center.runEvolution({ suiteId: "evo-suite",
      seeds: ["bad one", "bad two", "CAND_FIX"].map(content => ({
        kind: "prompt", target: "scenario_prompt", name: "evo-style", content,
      })),
    });
    expect(evo.candidates).toHaveLength(2);
    expect(evo.status).toBe("paused");
    expect(evo.stopReason).toBe("needs_review");
    expect(evo.events?.some(e => e.message.includes("同一目标检查"))).toBe(true);
    const resumed = center.resumeEvolution(evo.id);
    expect(resumed.evolution.status).toBe("queued");
    expect((await center.waitForJob(resumed.job.id)).status).toBe("completed");
    expect(center.getEvolution(evo.id).status).toBe("completed");
  });

  it("reuses the reflection baseline and pauses the third single candidate before the model call", async () => {
    let revision = 0;
    const { center, calls } = await setup({ withDiagnosis: true, seedReplyFor: () => candJson(`bad ${++revision}`) });
    center.createSuite(evoSuite());
    const generate = () => center.generateCandidateFromDiagnosis("diag_evo00000001", { suiteId: "evo-suite" });
    const first = await generate();
    const second = await generate();
    expect(second.baselineRunId).toBe(first.baselineRunId);
    expect(center.listRuns().filter(run => !run.candidate)).toHaveLength(1);
    const before = calls.length;
    await expect(generate()).rejects.toThrow(/同一目标检查/);
    expect(calls).toHaveLength(before);
  });

  it("rejects an assignment-only suite at generation and run entry points before any model call", async () => {
    const { center, calls } = await setup({ withDiagnosis: true });
    center.createSuite(evoSuite("evo-suite", "evo", [{
      id: "logs", prompt: "Diagnose the incident", split: "target",
      checks: [{ type: "tool_succeeded", name: "bash", args: { command: "page=2" } }],
    }]));
    const seed = { kind: "prompt", target: "scenario_prompt", name: "style", content: "candidate" } as const;
    const proposal = center.createProposal({ suiteId: "evo-suite", ...seed });
    await expect(center.generateCandidateFromDiagnosis("diag_evo00000001", { suiteId: "evo-suite" })).rejects.toThrow(/变量赋值/);
    expect(() => center.startEvolution({ suiteId: "evo-suite", seeds: [seed] })).toThrow(/变量赋值/);
    await expect(center.evaluateProposal(proposal.id)).rejects.toThrow(/变量赋值/);
    await expect(center.runEval({ suiteId: "evo-suite", candidate: seed })).rejects.toThrow(/变量赋值/);
    expect(calls).toHaveLength(0);
  });

  it("isolates holdout prompts, checks, shared diagnoses and scores from every reflection path", async () => {
    const { center, calls } = await setup({
      withDiagnosis: true,
      evolutionReplies: [candJson("CAND_FIX child"), candJson("CAND_FIX merged")],
    });
    const tasks = baseTasks.map(task => task.split === "holdout"
      ? { ...task, source: { sessionId: "s_evo", importedAt: 1 } }
      : task);
    center.createSuite(evoSuite("evo-suite", "evo", tasks));
    await center.generateCandidateFromDiagnosis("diag_evo00000001", { suiteId: "evo-suite" });
    const evo = await center.runEvolution({
      analysisId: "diag_evo00000001",
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX BREAK_HOLD" }],
      budget: { maxGenerations: 2, maxEvalRuns: 10, maxReflectionCalls: 10 },
    });
    expect(evo.status).toBe("completed");
    const broken = evo.candidates.find(c => c.content.includes("BREAK_HOLD"))!;
    expect(broken.feasible).toBe(false);
    expect(broken.eliminatedBy).toContain("任务 hold 退化");
    expect(() => center.materializeEvolutionCandidate(evo.id, broken.id)).toThrow();
    const prompts = calls.map(c => c.prompt ?? "").filter(p => /(?:EVAL|EVOLUTION)_REFLECT_REQUEST/.test(p));
    expect(prompts).toHaveLength(4);
    for (const prompt of prompts) {
      expect(prompt).toContain("T_QUESTION");
      expect(prompt).not.toMatch(/H_QUESTION|HOLD_(OK|BAD)|"hold":|提示词缺少 CAND_FIX 输出约束/);
    }
  });

  it("uses only visible tasks for parent selection even when one seed fails the approval gate", async () => {
    const { center } = await setup({ evolutionReplies: [candJson("CAND_FIX"), candJson("CAND_FIX merged")] });
    center.createSuite(evoSuite());
    const evo = await center.runEvolution({
      suiteId: "evo-suite",
      seeds: ["CAND_FIX", "CAND_FIX BREAK_HOLD"].map(content => ({
        kind: "prompt", target: "scenario_prompt", name: "evo-style", content,
      })),
      budget: { maxGenerations: 2, maxEvalRuns: 10 },
    });
    expect(evo.status).toBe("completed");
    expect(evo.candidates[1]!.feasible).toBe(false);
    expect(evo.candidates[3]!.parents).toHaveLength(2);
  });

  it("builds multi-slot seeds from mixed diagnoses and allows cross-slot mutation", async () => {
    const oldSkill = "---\nname: evo-flow\ndescription: old flow\n---\nOLD_SKILL_BODY";
    const seedSkill = "---\nname: evo-flow\ndescription: seed flow\n---\nSKILL_SEED_BODY";
    const fixedSkill = "---\nname: evo-flow\ndescription: fixed flow\n---\nSKILL_FIX_BODY";
    const { center, calls } = await setup({
      withDiagnosis: true,
      scenarioSkills: [{ name: "evo-flow", content: oldSkill }],
      diagnosisFindings: [
        {
          id: "f1",
          turnIndex: 1,
          category: "mixed",
          rootCause: "流程与输出约束都缺失",
          evidence: [],
          confidence: 0.9,
          suggestion: "补充流程技能和输出约束",
          suggestedTargets: [
            { target: "scenario_skill", name: "evo-flow" },
            { target: "scenario_prompt", name: "evo-style" },
          ],
        },
      ],
      seedReplyFor: (prompt) => {
        if (prompt.includes("target=scenario_skill")) {
          // Deliberately wrong kind/target/name: the seed must be coerced into the requested slot.
          return JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "wrong-name", content: seedSkill, rationale: "skill seed" });
        }
        return JSON.stringify({ kind: "prompt", target: "scenario_prompt", name: "wrong-name", content: "CAND_FIX prompt seed", rationale: "prompt seed" });
      },
      evolutionReplies: [
        JSON.stringify({ kind: "skill", target: "scenario_skill", name: "evo-flow", content: fixedSkill, rationale: "cross-slot skill mutation" }),
      ],
    });
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      analysisId: "diag_evo00000001",
      budget: { maxGenerations: 1, maxEvalRuns: 20, maxReflectionCalls: 5, maxCandidates: 10 },
    });
    expect(evolution.status).toBe("completed");
    expect(evolution.stopReason).toBe("max_generations");
    expect(evolution.candidates).toHaveLength(3);
    const [skillSeed, promptSeed, child] = evolution.candidates;
    expect(skillSeed).toMatchObject({
      kind: "skill",
      target: "scenario_skill",
      name: "evo-flow",
      origin: "analysis",
      generation: 0,
      feasible: false,
    });
    expect(skillSeed!.content).toContain("SKILL_SEED_BODY");
    expect(promptSeed).toMatchObject({
      kind: "prompt",
      target: "scenario_prompt",
      name: "evo-style",
      origin: "analysis",
      generation: 0,
      feasible: true,
    });
    expect(child).toMatchObject({
      kind: "skill",
      target: "scenario_skill",
      name: "evo-flow",
      origin: "reflection",
      generation: 1,
      feasible: true,
    });
    expect(child!.parents).toEqual([promptSeed!.id]);
    expect(child!.content).toContain("SKILL_FIX_BODY");

    const reflectCalls = calls.filter((c) => (c.prompt ?? "").includes("EVAL_REFLECT_REQUEST"));
    expect(reflectCalls).toHaveLength(2);
    expect(reflectCalls[0]!.prompt).toContain("### evo-flow（场景技能）");
    expect(reflectCalls[0]!.prompt).toContain("OLD_SKILL_BODY");
    expect(reflectCalls[0]!.prompt).toContain("建议槽位：scenario_skill/evo-flow, scenario_prompt/evo-style");
    expect(reflectCalls[0]!.prompt).toContain("必须输出 kind=skill、target=scenario_skill、name=evo-flow");
    expect(reflectCalls[1]!.prompt).toContain("必须输出 kind=prompt、target=scenario_prompt、name=evo-style");
    const evoCall = calls.find((c) => (c.prompt ?? "").includes("EVOLUTION_REFLECT_REQUEST"))!;
    expect(evoCall.prompt).toContain("### evo-flow（场景技能）");
    expect(evoCall.prompt).toContain("OLD_SKILL_BODY");
    expect(evoCall.prompt).toContain("建议槽位：scenario_skill/evo-flow, scenario_prompt/evo-style");
    expect(evoCall.promptAppend).toContain("不要被父代槽位锁死");
  });

  it("enforces the eval-run hard budget and records the stop reason", async () => {
    const { center, calls } = await setup({
      evolutionReplies: [candJson("CAND_FIX child1"), candJson("CAND_FIX child2")],
    });
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 5, maxEvalRuns: 3, maxReflectionCalls: 5 },
    });
    expect(evolution.status).toBe("completed");
    expect(evolution.stopReason).toBe("eval_budget");
    expect(evolution.generation).toBe(1);
    expect(evolution.candidates).toHaveLength(2);
    expect(evolution.cost?.evalRuns).toBe(3);
    expect(evolution.cost?.reflectionCalls).toBe(1);
    const evalCalls = calls.filter((c) => c.prompt === "T_QUESTION");
    expect(evalCalls).toHaveLength(3); // baseline + seed + one child (each suite run has 4 tasks)
  });

  it("stops on reflection budget and validates preconditions", async () => {
    const { center, calls } = await setup();
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 3, maxEvalRuns: 5, maxReflectionCalls: 0 },
    });
    expect(evolution.status).toBe("completed");
    expect(evolution.stopReason).toBe("reflection_budget");
    expect(evolution.candidates).toHaveLength(1);
    expect(evolution.cost?.reflectionCalls).toBe(0);
    expect(calls.some((c) => (c.prompt ?? "").includes("EVOLUTION_REFLECT_REQUEST"))).toBe(false);

    await expect(center.runEvolution({ suiteId: "evo-suite" } as never)).rejects.toThrow(/analysisId 或至少一个种子候选/);
    await expect(
      center.runEvolution({ suiteId: "evo-suite", analysisId: "diag_missing" }),
    ).rejects.toThrow(/诊断不存在/);
    // Diagnosis bound to another scenario cannot drive a mismatched suite.
    (center as unknown as { store: EvalStore }).store.saveDiagnosis({
      id: "diag_other00001",
      scenarioId: "other",
      source: { sessionId: "s_other" },
      summary: "x",
      findings: [],
      createdAt: 1,
    });
    await expect(
      center.runEvolution({ suiteId: "evo-suite", analysisId: "diag_other00001" }),
    ).rejects.toThrow(/同一场景/);
  });

  it("records reflection failures and duplicate candidates without breaking the run", async () => {
    const { store, center } = await setup({
      evolutionReplies: ["not-json", candJson("CAND_FIX seed")],
    });
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 2, maxEvalRuns: 10, maxReflectionCalls: 5 },
    });
    expect(evolution.status).toBe("completed");
    expect(evolution.stopReason).toBe("plateau");
    expect(evolution.generation).toBe(2);
    expect(evolution.candidates).toHaveLength(3);
    expect(evolution.candidates[1]!.error).toContain("反思生成失败");
    expect(evolution.candidates[1]!.feasible).toBe(false);
    expect(evolution.candidates[2]!.error).toContain("重复");
    expect(evolution.candidates[2]!.feasible).toBe(false);
    expect(evolution.frontier).toEqual([evolution.candidates[0]!.id]);
    expect(evolution.cost?.evalRuns).toBe(2);
    expect(store.listRuns()).toHaveLength(2);
  });

  it("fails the evolution when baseline fails before any candidate evaluation", async () => {
    const { center, store } = await setup({ evalMode: "baseline-error" });
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 2, maxEvalRuns: 5 },
    });
    expect(evolution.status).toBe("failed");
    expect(evolution.stopReason).toBe("failed");
    expect(evolution.error).toContain("基线运行失败");
    expect(evolution.candidates).toHaveLength(0);
    expect(evolution.cost?.evalRuns).toBe(1);
    expect(store.listRuns()).toHaveLength(1);
  });

  it("captures baseline MCP fixtures when mcpMock is enabled and replays them for every candidate", async () => {
    const { store, center, calls } = await setup({
      scenarioId: "evomcp",
      scenarioSystemPrompt: "MCP_RULE",
      evolutionReplies: [],
    });
    center.createSuite({
      id: "mcp-evo-suite",
      name: "MCP 演化",
      scenarioId: "evomcp",
      tasks: [
        {
          id: "t",
          prompt: "MCP_T_QUESTION",
          split: "target",
          mcpReplay: [{ tool: "mcp__mock__echo_tool", args: { text: "x" }, result: "RECORDED_AUTH" }],
          mcpReplaySelection: { mode: "baseline_mock", confirmed: true },
          checks: [{ type: "contains", value: "FIXED:" }],
        },
      ],
    });
    await expect(
      center.runEvolution({
        suiteId: "mcp-evo-suite",
        seeds: [{ kind: "prompt", target: "scenario_prompt", name: "mcp-style", content: "CAND_MCP seed" }],
        budget: { maxGenerations: 0, maxEvalRuns: 5 },
      }),
    ).rejects.toThrow(/MCP mock/);

    const evolution = await center.runEvolution({
      suiteId: "mcp-evo-suite",
      mcpMock: true,
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "mcp-style", content: "CAND_MCP seed" }],
      budget: { maxGenerations: 0, maxEvalRuns: 5 },
    });
    expect(evolution.status).toBe("completed");
    expect(evolution.mcpMock).toBe(true);
    expect(evolution.stopReason).toBe("max_generations");
    const fixtureSetId = evolution.fixtureSetIds?.t;
    expect(fixtureSetId).toBeTruthy();
    const set = store.getFixtureSet(fixtureSetId!)!;
    expect(set.source).toBe("baseline");
    expect(set.evolutionRunId).toBe(evolution.id);
    expect(set.entries[0]?.result).toBe("CAPTURED:RECORDED_AUTH");

    const baselineRun = store.getRun(evolution.baselineRunId!)!;
    expect(baselineRun.capturedMcpReplay?.[0]?.result).toBe("CAPTURED:RECORDED_AUTH");
    const seed = evolution.candidates[0]!;
    expect(seed.feasible).toBe(true);
    const seedRun = store.getRun(seed.runId!)!;
    expect(seedRun.mcpReplaySource).toBe("baseline");
    expect(seedRun.fixtureSetIds).toEqual({ t: fixtureSetId });

    const candidateEvalCall = [...calls]
      .reverse()
      .find((c) => c.prompt === "MCP_T_QUESTION" && (c.promptAppend ?? "").includes("CAND_MCP"))!;
    expect(candidateEvalCall.mcpReplay?.[0]?.result).toBe("CAPTURED:RECORDED_AUTH");
    const baselineEvalCall = calls.find((c) => c.prompt === "MCP_T_QUESTION" && !(c.promptAppend ?? "").includes("CAND_MCP"))!;
    expect(baselineEvalCall.mcpReplay?.[0]?.result).toBe("RECORDED_AUTH");
  });

  it("runs as an async job, supports cancellation with persisted checkpoint and resumes without re-running the baseline", async () => {
    let evoId = "";
    let hook: ((input: KernelIsolatedRunInput) => void) | null = null;
    const { store, center } = await setup({
      evolutionReplies: [candJson("CAND_FIX cancelled-child"), candJson("CAND_FIX resumed-child")],
      onRun: (input) => hook?.(input),
    });
    center.createSuite(evoSuite());
    const started = center.startEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 1, maxEvalRuns: 10, maxReflectionCalls: 5 },
    });
    expect(started.job.kind).toBe("evolution_run");
    expect(started.evolution.status).toBe("queued");
    expect(started.evolution.jobId).toBe(started.job.id);
    evoId = started.evolution.id;
    hook = (input) => {
      if ((input.prompt ?? "").includes("EVOLUTION_REFLECT_REQUEST")) {
        center.cancelEvolution(evoId);
      }
    };
    await waitUntil(() => {
      const evo = store.getEvolution(evoId);
      return evo?.status === "cancelled" && evo.candidates.length === 1;
    });
    hook = null;
    const cancelled = store.getEvolution(evoId)!;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.stopReason).toBe("cancelled");
    expect(cancelled.candidates).toHaveLength(1);
    const seed = cancelled.candidates[0]!;
    expect(seed.feasible).toBe(true);
    expect(seed.runId).toBeTruthy();
    const originalBaselineRunId = cancelled.baselineRunId!;
    expect(store.listRuns()).toHaveLength(2); // baseline + seed (aborted after seed)

    const resumed = center.resumeEvolution(evoId);
    expect(resumed.evolution.status).toBe("queued");
    expect(resumed.job.kind).toBe("evolution_run");
    const finishedJob = await center.waitForJob(resumed.job.id);
    expect(finishedJob.status).toBe("completed");
    expect(finishedJob.resultRef).toEqual({ kind: "eval_evolution", id: evoId });
    const done = center.getEvolution(evoId);
    expect(done.status).toBe("completed");
    expect(done.stopReason).toBe("max_generations");
    expect(done.generation).toBe(1);
    expect(done.candidates).toHaveLength(2);
    expect(done.baselineRunId).toBe(originalBaselineRunId);
    expect(done.candidates[0]!.runId).toBe(seed.runId);
    expect(done.candidates[1]!.generation).toBe(1);
    expect(done.candidates[1]!.parents).toEqual([seed.id]);
    expect(done.candidates[1]!.feasible).toBe(true);
    expect(done.cost?.evalRuns).toBe(3);
    expect(done.cost?.reflectionCalls).toBe(2); // one cancelled reflection call + one resumed call
    expect(store.listRuns()).toHaveLength(3); // baseline not re-evaluated on resume
    expect(() => center.resumeEvolution(evoId)).toThrow(/已完成的演化不能恢复/);
  });

  it("marks evolutions left queued or running by a previous process as failed on startup", () => {
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const scenarios = new ScenarioStore({ agentHome });
    scenarios.init();
    const stale: EvolutionRun = {
      id: "evo_stale000001",
      suiteId: "evo-suite",
      mcpMock: false,
      status: "running",
      objective: { metrics: ["task_score"], epsilon: 0.02 },
      budget: { maxGenerations: 1, maxEvalRuns: 5 },
      generation: 0,
      candidates: [],
      frontier: [],
      jobId: "job_stale000001",
      startedAt: 1,
      stage: { phase: "baseline", message: "运行演化基线（隔离评测中）", updatedAt: 1, evalRuns: 0, maxEvalRuns: 5 },
      events: [{ id: "evt_old", ts: 1, phase: "baseline", message: "演化开始" }],
    };
    store.saveEvolution(stale);
    new EvalCenter({
      kernel: {
        workspace,
        agentHome,
        defaultModel: "mock/mock-1",
        async runIsolated() {
          return trajectory({});
        },
      },
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
    });
    const reconciled = store.getEvolution(stale.id)!;
    expect(reconciled.status).toBe("failed");
    expect(reconciled.stopReason).toBe("failed");
    expect(reconciled.error).toContain("进程中断");
    expect(reconciled.stage).toBeUndefined();
    expect(typeof reconciled.finishedAt).toBe("number");
    expect(reconciled.events).toHaveLength(2);
    expect(reconciled.events![0]!.message).toBe("演化开始");
    expect(reconciled.events![1]!.phase).toBe("finalizing");
    expect(reconciled.events![1]!.message).toContain("演化中断");
  });

  it("keeps evaluating from the frozen environment when a live skill changes during evolution", async () => {
    let changedLive = false;
    let candidateUsedSandboxPath = false;
    const siblingPath = `${agentHome}/scenarios/evo/skills-old/keep`;
    const { store, scenarios, center } = await setup({
      scenarioSkills: [{ name: "evo-flow", content: `---\nname: evo-flow\ndescription: old\n---\nOLD_SKILL\nRuntime: ${agentHome}/scenarios/evo/skills\nSibling: ${siblingPath}` }],
      onRun: (input) => {
        const file = path.join(input.workspace, "skills", "evo-flow", "SKILL.md");
        if (input.prompt === "T_QUESTION" && existsSync(file)) {
          const content = readFileSync(file, "utf8");
          if (content.includes("SKILL_FIX") && content.includes(`Runtime: ${path.join(input.workspace, "skills")}`)
            && content.includes(`Sibling: ${siblingPath}`)) {
            candidateUsedSandboxPath = true;
          }
        }
        if (input.prompt !== "M_QUESTION" || changedLive) return;
        if (existsSync(file) && readFileSync(file, "utf8").includes("OLD_SKILL")) {
          changedLive = true;
          scenarios.writeSkill("evo", "evo-flow", "---\nname: evo-flow\ndescription: changed live\n---\nLIVE_CHANGED");
        }
      },
    });
    center.createSuite(evoSuite());
    const evolution = await center.runEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "skill", target: "scenario_skill", name: "evo-flow", content: `---\nname: evo-flow\ndescription: fix\n---\nSKILL_FIX\nRuntime: ${agentHome}/scenarios/evo/skills\nSibling: ${siblingPath}` }],
      budget: { maxGenerations: 0, maxEvalRuns: 4 },
    });
    expect(changedLive).toBe(true);
    expect(candidateUsedSandboxPath).toBe(true);
    expect(evolution.status).toBe("completed");
    expect(evolution.candidates).toHaveLength(1);
    expect(evolution.candidates[0]!.feasible).toBe(true);
    const baseline = store.getRun(evolution.baselineRunId!)!;
    const candidateRun = store.getRun(evolution.candidates[0]!.runId!)!;
    expect(candidateRun.environmentDigest).toBe(baseline.environmentDigest);
    expect(scenarios.readSkill("evo", "evo-flow")).toContain("LIVE_CHANGED");
    const frozen = JSON.parse(readFileSync(path.join(store.snapshotsDir, evolution.id, "snapshot.json"), "utf8")) as {
      skills: Array<{ name: string; content: string }>;
    };
    expect(frozen.skills.find((skill) => skill.name === "evo-flow")?.content).toContain("OLD_SKILL");
  });

  it("runs an async evolution job to completion", async () => {
    const { center } = await setup({
      evolutionReplies: [candJson("CAND_FIX child1")],
    });
    center.createSuite(evoSuite());
    const started = center.startEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 1, maxEvalRuns: 5 },
    });
    const job = await center.waitForJob(started.job.id);
    expect(job.status).toBe("completed");
    expect(job.resultRef).toEqual({ kind: "eval_evolution", id: started.evolution.id });
    const evolution = center.getEvolution(started.evolution.id);
    expect(evolution.status).toBe("completed");
    expect(evolution.candidates).toHaveLength(2);
    expect(evolution.stopReason).toBe("max_generations");
  });

  it("persists live stage progress and marks candidates as evaluating while they run", async () => {
    const snapshots: EvolutionRun[] = [];
    let evoId = "";
    const { store, center } = await setup({
      evolutionReplies: [candJson("CAND_FIX child1")],
      onRun: (input) => {
        if (!evoId || input.prompt !== "T_QUESTION") return;
        const cur = store.getEvolution(evoId);
        if (cur) snapshots.push(JSON.parse(JSON.stringify(cur)) as EvolutionRun);
      },
    });
    center.createSuite(evoSuite());
    const started = center.startEvolution({
      suiteId: "evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "evo-style", content: "CAND_FIX seed" }],
      budget: { maxGenerations: 1, maxEvalRuns: 5 },
    });
    evoId = started.evolution.id;
    const job = await center.waitForJob(started.job.id);
    expect(job.status).toBe("completed");
    expect(
      snapshots.some(
        (s) =>
          s.stage?.phase === "baseline" &&
          typeof s.stage?.message === "string" &&
          s.stage?.taskId === "target" &&
          s.stage?.taskIndex === 0 &&
          s.stage?.taskTotal === 4 &&
          typeof s.stage?.stepStartedAt === "number",
      ),
    ).toBe(true);
    expect(
      snapshots.some(
        (s) =>
          s.stage?.phase === "evaluation" &&
          typeof s.stage?.candidateId === "string" &&
          s.stage?.taskId === "target" &&
          s.stage?.taskTotal === 4 &&
          s.candidates.some((c) => c.id === s.stage?.candidateId && c.evaluating === true),
      ),
    ).toBe(true);
    const done = center.getEvolution(evoId);
    expect(done.status).toBe("completed");
    expect(done.stage).toBeUndefined();
    expect(done.candidates.every((c) => c.evaluating === undefined)).toBe(true);
    const eventMessages = (done.events ?? []).map((event) => event.message);
    expect(done.events?.length).toBeGreaterThan(0);
    expect(done.events?.every((event) => typeof event.id === "string" && typeof event.ts === "number")).toBe(true);
    expect(eventMessages.some((message) => message.includes("演化基线：任务 target 完成（1/4）"))).toBe(true);
    expect(eventMessages.some((message) => message.includes("候选") && message.includes("任务 target 完成（1/4）"))).toBe(true);
    expect(eventMessages.some((message) => message.includes("评估完成"))).toBe(true);
    expect(eventMessages.some((message) => message.includes("演化完成（max_generations）"))).toBe(true);
  });
});
