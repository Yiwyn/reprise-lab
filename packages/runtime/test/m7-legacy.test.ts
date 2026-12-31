import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EvalCenter, EvalStore, ScenarioStore } from "../src/index.js";
import { createFakeKernel, createTestClock, hashTree, type FakeKernel } from "./helpers/m7-harness.js";

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures", "m7-legacy");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function copyFixture(): { tmp: string; agentHome: string; workspace: string } {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-legacy-load-"));
  cpSync(FIXTURE_ROOT, tmp, { recursive: true });
  tempDirs.push(tmp);
  return { tmp, agentHome: path.join(tmp, "agent-home"), workspace: path.join(tmp, "workspace") };
}

/** Open the fixture read-only (no store.init()) with a kernel that records any call. */
function openLegacy(agentHome: string, workspace: string): {
  kernel: FakeKernel;
  store: EvalStore;
  scenarios: ScenarioStore;
  center: EvalCenter;
} {
  const clock = createTestClock(Date.UTC(2026, 1, 1, 0, 0, 0));
  const kernel = createFakeKernel({ workspace, agentHome, defaultModel: "mock/mock-1", now: clock.now });
  const store = new EvalStore({ agentHome, workspace });
  const scenarios = new ScenarioStore({ agentHome, now: clock.now });
  const center = new EvalCenter({
    kernel,
    store,
    scenarios,
    reloadLiveSessions: async () => {},
    refreshScenarioSessions: async () => {},
    resolveModel: (scenario) => scenario?.model ?? "mock/mock-1",
    now: clock.now,
  });
  return { kernel, store, scenarios, center };
}

function syncError(fn: () => unknown): { code?: string; message?: string } | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err as { code?: string; message?: string };
  }
}

describe("M7 legacy compatibility fixtures (F03)", () => {
  it("manifest lists the delivered golden samples and every referenced path exists", () => {
    const manifest = JSON.parse(readFileSync(path.join(FIXTURE_ROOT, "manifest.json"), "utf8")) as {
      schemaVersion: number;
      generated: {
        archived: { cycleId: string; suiteId: string; baselineRunId: string };
        promoted: { cycleId: string; proposalId: string; postCheckRunId: string; postCheckJobId: string };
        baselines: { cycleId: string; recordedRunId: string; mockRunId: string };
        historicalPromotedProposal: string;
      };
    };
    expect(manifest.schemaVersion).toBe(1);
    const home = path.join(FIXTURE_ROOT, "agent-home", "evals");
    expect(existsSync(path.join(home, "cycles", `${manifest.generated.archived.cycleId}.json`))).toBe(true);
    expect(existsSync(path.join(home, "cycles", `${manifest.generated.promoted.cycleId}.json`))).toBe(true);
    expect(existsSync(path.join(home, "proposals", `${manifest.generated.promoted.proposalId}.json`))).toBe(true);
    expect(existsSync(path.join(home, "proposals", `${manifest.generated.historicalPromotedProposal}.json`))).toBe(true);
    expect(existsSync(path.join(home, "jobs", `${manifest.generated.promoted.postCheckJobId}.json`))).toBe(true);
    expect(existsSync(path.join(home, "runs", `${manifest.generated.baselines.mockRunId}.json`))).toBe(true);
  });

  it("loads twice without rewriting files or calling the model, and exposes the full legacy history", () => {
    const copy = copyFixture();
    const before = hashTree(copy.tmp);
    const { kernel, store, scenarios, center } = openLegacy(copy.agentHome, copy.workspace);

    // Old scenarios: discovery on/off readable; minimal old record keeps defaults in memory only.
    expect(scenarios.get("legacy-scn-on")?.discoveryEnabled).toBe(true);
    expect(scenarios.get("legacy-scn-off")?.discoveryEnabled).toBe(false);
    expect(scenarios.get("legacy-scn-off")?.systemPrompt).toBe("");
    expect(scenarios.get("legacy-scn-off")?.model).toBeNull();
    expect(scenarios.list().map((scenario) => scenario.id).sort()).toEqual([
      "legacy-scn-archived",
      "legacy-scn-baselines",
      "legacy-scn-off",
      "legacy-scn-on",
      "legacy-scn-promoted",
    ]);

    // Cycles: draft / auto draft / archived / promoted / both working baseline modes.
    const cycles = center.listCycles();
    const byId = new Map(cycles.map((cycle) => [cycle.id, cycle]));
    expect([...byId.keys()].sort()).toEqual([
      "cyc_legacy_archived",
      "cyc_legacy_auto_draft",
      "cyc_legacy_baselines",
      "cyc_legacy_manual_draft",
      "cyc_legacy_promoted",
    ]);
    expect(byId.get("cyc_legacy_manual_draft")?.status).toBe("draft");
    expect(byId.get("cyc_legacy_manual_draft")?.suiteId).toBeUndefined();
    expect(byId.get("cyc_legacy_manual_draft")?.diagnosisId).toBeUndefined();
    expect(byId.get("cyc_legacy_auto_draft")?.status).toBe("draft");
    expect(byId.get("cyc_legacy_auto_draft")?.source.discovery).toMatchObject({
      kind: "correction",
      runId: "run_legacy_live_001",
    });
    expect(byId.get("cyc_legacy_auto_draft")?.source.sessionId).toBe("sess_legacy_auto_001");
    expect(byId.get("cyc_legacy_archived")?.status).toBe("archived");
    expect(byId.get("cyc_legacy_promoted")?.status).toBe("promoted");
    expect(byId.get("cyc_legacy_promoted")?.promotedProposalId).toBe("prop_legacy_promoted");
    expect(byId.get("cyc_legacy_promoted")?.postPromotionRunId).toBe("run_legacy_postcheck");
    expect(byId.get("cyc_legacy_promoted")?.baselineRunId).toBe("run_legacy_promoted_baseline");

    const baselines = byId.get("cyc_legacy_baselines");
    expect(baselines?.workingBaselineRunIds).toEqual({
      recorded: "run_legacy_baselines_recorded",
      baseline_mock: "run_legacy_baselines_mock",
    });
    // Legacy runs stay readable; their grading version is older than the current grader, so
    // automatic reuse/approval flags them stale (they must be re-run under the current version).
    expect(baselines?.workingBaselineStale).toEqual({ recorded: true, baseline_mock: true });
    expect(baselines?.baselineRunId).toBe("run_legacy_baselines_recorded");

    // The hand-written minimal draft on disk never gains newer fields.
    const manualRaw = JSON.parse(
      readFileSync(path.join(copy.agentHome, "evals", "cycles", "cyc_legacy_manual_draft.json"), "utf8"),
    ) as Record<string, unknown>;
    for (const key of ["diagnosisId", "suiteId", "baselineRunId", "workingBaselineStale", "analysisOperationId", "latestActivityAt"]) {
      expect(manualRaw).not.toHaveProperty(key);
    }

    // Reports are readable for every legacy cycle.
    const archivedReport = center.getCycleReport("cyc_legacy_archived");
    expect(archivedReport.cycle.status).toBe("archived");
    expect(archivedReport.suite?.id).toBe("suite_legacy_archived");
    expect(archivedReport.baselineRun?.id).toBe("run_legacy_archived_baseline");
    expect(archivedReport.baselineMetrics?.runId).toBe("run_legacy_archived_baseline");
    expect(archivedReport.diagnosis).toBeNull();

    const promotedReport = center.getCycleReport("cyc_legacy_promoted");
    expect(promotedReport.cycle.status).toBe("promoted");
    expect(promotedReport.postCheckRun?.id).toBe("run_legacy_postcheck");
    expect(promotedReport.postCheckBaselineRunId).toBe("run_legacy_promoted_baseline");
    // Legacy post-check runs were graded under the old grading version, so they stay readable but
    // are explicitly marked non-comparable under the current grader.
    expect(promotedReport.postCheckComparable).toBe(false);
    expect(promotedReport.postCheckBaselineMetrics?.runId).toBe("run_legacy_promoted_baseline");
    expect(promotedReport.candidates.some((candidate) => candidate.proposalId === "prop_legacy_promoted")).toBe(true);
    expect(promotedReport.timeline.some((event) => event.kind === "post_check.run")).toBe(true);

    const baselinesReport = center.getCycleReport("cyc_legacy_baselines");
    expect(baselinesReport.baselineRun?.id).toBe("run_legacy_baselines_recorded");
    expect(baselinesReport.candidates).toEqual([]);

    // Promoted proposal carries only previousContent (no complete snapshot evidence).
    const promotedProposal = center.getProposal("prop_legacy_promoted");
    expect(promotedProposal.status).toBe("promoted");
    expect(promotedProposal.previousContent).toBe("LEGACY_OLD_PROMPT");
    expect(promotedProposal.promotedPath).toBe("$AGENT_HOME/scenarios/legacy-scn-promoted/prompts/style.md");
    expect(promotedProposal).not.toHaveProperty("snapshotRef");
    expect(promotedProposal).not.toHaveProperty("beforeRevisionId");
    expect(promotedProposal).not.toHaveProperty("afterRevisionId");

    const historicalProposal = center.getProposal("prop_legacy_old_promoted");
    expect(historicalProposal.status).toBe("promoted");
    expect(historicalProposal.previousContent).toContain("LEGACY_SKILL_OLD");
    expect(historicalProposal.promotedPath).toBe("$AGENT_HOME/scenarios/legacy-scn-promoted/skills/legacy-skill/SKILL.md");
    expect(JSON.stringify(historicalProposal)).not.toMatch(/snapshot|releaseId|revisionId/);

    // Runs, suites, jobs and missing usage survive unchanged.
    expect(center.getRun("run_legacy_baselines_mock").mcpMock).toBe(true);
    expect(center.getRun("run_legacy_baselines_recorded").mcpMock).toBeUndefined();
    expect(center.getRun("run_legacy_baselines_recorded").usage).toBeUndefined();
    expect(center.getRun("run_legacy_postcheck").candidate).toBeNull();
    expect(store.listSuites().map((suite) => suite.id).sort()).toEqual([
      "suite_legacy_archived",
      "suite_legacy_baselines",
      "suite_legacy_promoted",
    ]);
    expect(center.listJobs().map((job) => job.id)).toEqual(["job_legacy_post_check"]);
    expect(center.getJob("job_legacy_post_check").status).toBe("completed");

    // Zero model calls and byte-identical fixture tree after every read.
    expect(kernel.callCount).toBe(0);
    expect(hashTree(copy.tmp)).toEqual(before);
  });

  it("keeps legacy read-only protection and dedupe without writing files", () => {
    const copy = copyFixture();
    const before = hashTree(copy.tmp);
    const { kernel, center } = openLegacy(copy.agentHome, copy.workspace);

    // Archived cycle: business edits, suite edits, new proposals and post-check are refused.
    expect(syncError(() => center.updateCycleFields("cyc_legacy_archived", { title: "改名" }))?.code).toBe("INVALID_STATE");
    const archivedSuite = center.getSuite("suite_legacy_archived");
    expect(
      syncError(() =>
        center.updateSuite("suite_legacy_archived", {
          id: archivedSuite.id,
          name: archivedSuite.name,
          ...(archivedSuite.description !== undefined ? { description: archivedSuite.description } : {}),
          passThreshold: archivedSuite.passThreshold,
          scenarioId: archivedSuite.scenarioId ?? null,
          tasks: archivedSuite.tasks,
        }),
      )?.code,
    ).toBe("INVALID_STATE");
    expect(
      syncError(() =>
        center.createCycleProposal("cyc_legacy_archived", {
          kind: "prompt",
          target: "scenario_prompt",
          name: "style",
          content: "LEGACY_NEW_PROMPT",
        }),
      )?.code,
    ).toBe("INVALID_STATE");
    expect(syncError(() => center.confirmTaskExpectations("suite_legacy_archived", "archived-target", { split: "regression" }))?.code).toBe(
      "INVALID_STATE",
    );
    expect(syncError(() => center.startCyclePostCheck("cyc_legacy_archived"))?.code).toBe("INVALID_STATE");

    // Promoted proposal: immutable; approval cannot be replayed on an already promoted proposal.
    expect(syncError(() => center.updateProposal("prop_legacy_promoted", { content: "LEGACY_OTHER_PROMPT" }))?.code).toBe("INVALID_STATE");
    expect(syncError(() => center.rejectProposal("prop_legacy_promoted"))?.code).toBe("INVALID_STATE");

    // Legacy auto draft still dedupes discovery; disabled scenario does not create anything.
    const autoRaw = JSON.parse(readFileSync(path.join(copy.agentHome, "evals", "cycles", "cyc_legacy_auto_draft.json"), "utf8")) as {
      source: { sessionId: string; discovery: { observedAt: number; runId: string; kind: "correction"; fingerprint: string } };
    };
    expect(center.createDiscoveredCycle("legacy-scn-on", autoRaw.source.sessionId, autoRaw.source.discovery)).toBeUndefined();
    expect(
      center.createDiscoveredCycle("legacy-scn-off", "sess_legacy_other", { ...autoRaw.source.discovery, fingerprint: "fp-other" }),
    ).toBeUndefined();

    expect(kernel.callCount).toBe(0);
    expect(hashTree(copy.tmp)).toEqual(before);
  });

  it("rejects replaying approval on an already-promoted legacy proposal asynchronously", async () => {
    const copy = copyFixture();
    const { kernel, center } = openLegacy(copy.agentHome, copy.workspace);
    await expect(center.approveProposal("prop_legacy_promoted")).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(kernel.callCount).toBe(0);
  });

  it("produces identical business state when the same legacy directory is loaded twice with zero model calls", () => {
    const stateOf = (copy: { agentHome: string; workspace: string }) => {
      const { kernel, store, scenarios, center } = openLegacy(copy.agentHome, copy.workspace);
      const cycles = center.listCycles();
      const state = {
        scenarios: scenarios.list(),
        cycles,
        suites: store.listSuites(),
        proposals: store.listProposals(),
        runs: store.listRuns(),
        jobs: center.listJobs(),
        reports: cycles.map((cycle) => center.getCycleReport(cycle.id)),
      };
      expect(kernel.callCount).toBe(0);
      return state;
    };
    const first = copyFixture();
    const second = copyFixture();
    const stateA = stateOf(first);
    const stateB = stateOf(second);
    expect(stateA.cycles.length).toBe(5);
    expect(JSON.stringify(stateA)).toBe(JSON.stringify(stateB));
  });
});
