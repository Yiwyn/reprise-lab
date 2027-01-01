// M7.2 A03 — manual actions competing with an active automation attempt must fail BUSY (409) until takeover cleanup.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  AutomationAttemptSchema,
  type EvalCheck,
  type EvalSuite,
  type EvalTask,
} from "@reprise-lab/protocol";
import { AutomationStore, EvalStore, Runtime, RuntimeError } from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const STRUCTURED_CHECK: EvalCheck = {
  type: "structured_output",
  version: 1,
  assertions: [{ field: "answer", op: "equals", value: "GOOD" }],
};

function makeTask(id: string, prompt: string, split: EvalTask["split"]): EvalTask {
  return {
    id,
    name: id,
    prompt,
    split,
    checks: [STRUCTURED_CHECK],
    calibration: {
      positive: { finalText: JSON.stringify({ answer: "GOOD" }), toolCalls: [] },
      negative: { finalText: JSON.stringify({ answer: "BAD" }), toolCalls: [] },
    },
    expectations: [{ check: STRUCTURED_CHECK, source: "user", confirmed: true }],
    source: { sessionId: "sess_guard", importedAt: 1 },
  };
}

it("returns BUSY with 先停止并接管 for manual edits/goal/archive/delete/generate/approval while automation is active, then unlocks after cleanup", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-a03-runtime-guards-"));
  tempDirs.push(tmp);
  const workspace = path.join(tmp, "workspace");
  const agentHome = path.join(tmp, "agent-home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentHome, { recursive: true });
  const runtime = await Runtime.create({ agentHome, workspace, defaultModel: "mock/mock-1" });
  try {
    const scenario = await runtime.createScenario({
      id: "guard-scn",
      name: "Guard Scenario",
      model: null,
      systemPrompt: "RULE",
    });
    const cycle = await runtime.createEvalCycle({
      scenarioId: scenario.id,
      sessionId: "sess_guard",
      sessionTitle: "守卫测试",
      goal: "修复结构化输出",
    });
    const store = new EvalStore({ agentHome, workspace });
    store.init();
    const now = Date.now();
    const suite: EvalSuite = {
      id: "guard-suite",
      name: "Guard Suite",
      scenarioId: scenario.id,
      cycleId: cycle.id,
      passThreshold: 1,
      tasks: [
        makeTask("t-target", "TASK TARGET", "target"),
        makeTask("t-regression", "TASK REGRESSION", "regression"),
        makeTask("t-holdout", "TASK HOLDOUT", "holdout"),
      ],
      createdAt: now,
      updatedAt: now,
    };
    store.saveSuite(suite);
    const currentCycle = store.getCycle(cycle.id)!;
    store.saveCycle({ ...currentCycle, suiteId: suite.id, status: "ready", updatedAt: now + 1 });
    const proposal = await runtime.createEvalProposal({
      kind: "prompt",
      target: "scenario_prompt",
      name: "guard-cand",
      content: "CANDIDATE_GOOD 请始终输出 GOOD",
      rationale: "guard test",
      suiteId: suite.id,
    });
    expect(proposal.cycleId).toBe(cycle.id);

    const automationStore = new AutomationStore({ agentHome });
    automationStore.saveAttempt(AutomationAttemptSchema.parse({
      schemaVersion: 1,
      id: "att_guard_active",
      cycleId: cycle.id,
      scenarioId: scenario.id,
      requestId: "req-guard",
      revision: 1,
      createdAt: now,
      updatedAt: now,
      initiatedBy: { role: "user", id: "tester" },
      mode: "improve",
      policyRevision: 1,
      state: "running",
      step: "baseline",
      budget: {
        maxDurationMs: 60_000,
        maxDiagnoses: 1,
        maxReflections: 1,
        maxCandidates: 1,
        maxSuiteRuns: 2,
        maxQuickRuns: 1,
        maxModelRequests: 10,
        maxTokens: 1_000,
      },
      usage: {
        diagnoses: 0,
        reflections: 0,
        candidates: 0,
        suiteRuns: 0,
        quickRuns: 0,
        modelRequests: 0,
        tokens: null,
        durationMs: 0,
        usageUnknown: false,
      },
      replayMode: "recorded",
      suiteId: suite.id,
      proposalId: proposal.id,
    }));

    const expectBusy = async (action: () => Promise<unknown>) => {
      let caught: unknown;
      try {
        await action();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RuntimeError);
      if (caught instanceof RuntimeError) {
        expect(caught.code).toBe("BUSY");
        expect(caught.message).toContain("先停止并接管");
      }
    };

    await expectBusy(() => runtime.updateEvalCycle(cycle.id, { goal: "新目标" }));
    await expectBusy(() => runtime.archiveEvalCycle(cycle.id));
    await expectBusy(() => runtime.deleteEvalCycle(cycle.id));
    await expectBusy(() => runtime.updateEvalSuite(suite.id, {
      id: suite.id,
      name: "Guard Suite v2",
      scenarioId: scenario.id,
      tasks: suite.tasks,
    }));
    await expectBusy(() => runtime.deleteEvalSuite(suite.id));
    await expectBusy(() => runtime.confirmEvalTaskExpectations(suite.id, "t-target", {}));
    await expectBusy(() => runtime.confirmRecordedMcpReplay(suite.id, "t-target"));
    await expectBusy(() => runtime.createEvalProposal({
      kind: "prompt",
      target: "scenario_prompt",
      name: "other",
      content: "x",
      suiteId: suite.id,
    }));
    await expectBusy(() => runtime.updateEvalProposal(proposal.id, { content: "changed" }));
    await expectBusy(() => runtime.approveEvalProposal(proposal.id));
    await expectBusy(() => runtime.rejectEvalProposal(proposal.id));
    await expectBusy(() => runtime.createEvalCycleProposal(cycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "cycle-cand",
      content: "x",
    }));
    await expectBusy(() => runtime.generateEvalCycleCandidateAsync(cycle.id, { mode: "quick" }));
    await expectBusy(() => runtime.evaluateEvalProposalAsync(proposal.id));
    await expectBusy(() => runtime.startEvalCycleEvolution(cycle.id));
    await expectBusy(() => runtime.startEvalCyclePostCheck(cycle.id));
    // Nothing was mutated by the rejected manual actions.
    expect((await runtime.getEvalCycle(cycle.id)).goal).toBe("修复结构化输出");
    expect((await runtime.getEvalSuite(suite.id)).name).toBe("Guard Suite");
    expect((await runtime.getEvalProposal(proposal.id)).status).toBe("draft");

    // Cleanup completed (takeover terminal state persisted): manual flow works again.
    automationStore.saveAttempt({
      ...automationStore.getAttempt("att_guard_active")!,
      state: "stopped",
      reasonCode: "taken_over",
      revision: 2,
      updatedAt: now + 10,
    });
    const editedCycle = await runtime.updateEvalCycle(cycle.id, { goal: "接管后的新目标" });
    expect(editedCycle.goal).toBe("接管后的新目标");
    const editedSuite = await runtime.updateEvalSuite(suite.id, {
      id: suite.id,
      name: "Guard Suite after takeover",
      scenarioId: scenario.id,
      tasks: suite.tasks,
    });
    expect(editedSuite.name).toBe("Guard Suite after takeover");
  } finally {
    await runtime.dispose();
  }
});
