import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DiscoveryStore,
  FeedbackStore,
  RuntimeError,
  type DiscoveryIssue,
  type DiscoveryLink,
  type DiscoverySignal,
  type EvalFeedbackRecord,
} from "../src/index.js";
import { createM7Harness, type M7Harness } from "./helpers/m7-harness.js";

const harnesses: M7Harness[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function check(value: string) {
  return { type: "contains" as const, value };
}

describe("approved evaluation pack consumption", () => {
  it("merges approved pack regression/holdout tasks into cycle suites with provenance and rejects invalid packs", () => {
    const h = createM7Harness({ startMs: Date.UTC(2027, 0, 1, 9, 0, 0) });
    harnesses.push(h);
    const now = h.clock.now();
    h.scenarios.create({
      id: "packed",
      name: "Packed",
      model: "mock/mock-1",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "pack-approved" },
    });
    const pack = h.center.createSuite({
      id: "pack-approved",
      name: "Approved Pack",
      scenarioId: "packed",
      evaluationPack: { version: "2027.01", reviewedBy: "reviewer-a" },
      tasks: [
        { id: "reg-1", prompt: "keep old", split: "regression", checks: [check("OK")], source: { sessionId: "reg-src", importedAt: 1 } },
        { id: "hold-1", prompt: "unseen", split: "holdout", checks: [check("OK")], source: { sessionId: "hold-src", importedAt: 1 } },
      ],
    });
    expect(pack.evaluationPack).toMatchObject({ ref: "pack-approved", version: "2027.01", reviewedBy: "reviewer-a" });
    expect(pack.evaluationPack?.contentDigest).toMatch(/^[a-f0-9]{64}$/);
    const cycle = h.center.createCycle({ scenarioId: "packed", sessionId: "sess-1" }, undefined, { id: "cyc_pack1" });
    const suite = h.center.createCycleSuiteFromTasks(cycle.id, {
      id: "cycle-pack-suite",
      name: "Cycle suite",
      scenarioId: "packed",
      tasks: [
        { id: "target-1", prompt: "fix this", split: "target", checks: [check("GOOD")], source: { sessionId: "target-src", importedAt: 1 } },
        // Colliding id with pack task must be collision-safe.
        { id: "reg-1", prompt: "own regression", split: "regression", checks: [check("OK")], source: { sessionId: "own-reg", importedAt: 1 } },
      ],
    });
    expect(suite.tasks.map((t) => t.id)).toEqual(expect.arrayContaining(["target-1", "reg-1", "reg-1-pack", "hold-1"]));
    expect(suite.tasks.find((t) => t.id === "hold-1")?.prompt).toBe("unseen");
    expect(suite.evaluationPack).toMatchObject({ ref: "pack-approved", version: "2027.01", reviewedBy: "reviewer-a" });
    expect(suite.holdoutIndependent).toBe(true);

    // Missing pack fails closed.
    h.scenarios.update("packed", {
      id: "packed",
      name: "Packed",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "missing-pack" },
    });
    const cycle2 = h.center.createCycle({ scenarioId: "packed", sessionId: "sess-2" }, undefined, { id: "cyc_pack2" });
    expect(() =>
      h.center.createCycleSuiteFromTasks(cycle2.id, {
        id: "cycle-pack-suite-2",
        name: "Cycle suite 2",
        scenarioId: "packed",
        tasks: [{ id: "t1", prompt: "fix", checks: [check("GOOD")] }],
      }),
    ).toThrow(RuntimeError);
    // Pack missing reviewer metadata fails closed.
    h.center.createSuite({
      id: "pack-no-review",
      name: "Unreviewed",
      scenarioId: "packed",
      tasks: [
        { id: "reg", prompt: "r", split: "regression", checks: [check("OK")] },
        { id: "hold", prompt: "h", split: "holdout", checks: [check("OK")] },
      ],
    });
    h.scenarios.update("packed", {
      id: "packed",
      name: "Packed",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "pack-no-review" },
    });
    const cycle3 = h.center.createCycle({ scenarioId: "packed", sessionId: "sess-3" }, undefined, { id: "cyc_pack3" });
    expect(() =>
      h.center.createCycleSuiteFromTasks(cycle3.id, {
        id: "cycle-pack-suite-3",
        name: "Cycle suite 3",
        scenarioId: "packed",
        tasks: [{ id: "t1", prompt: "fix", checks: [check("GOOD")] }],
      }),
    ).toThrow(/版本或审核人/);
    // Same-source overlap between target and pack holdout is rejected.
    h.center.createSuite({
      id: "pack-overlap",
      name: "Overlap",
      scenarioId: "packed",
      evaluationPack: { version: "1", reviewedBy: "rev" },
      tasks: [
        { id: "r", prompt: "r", split: "regression", checks: [check("OK")] },
        { id: "h", prompt: "fix", split: "holdout", checks: [check("OK")], source: { sessionId: "same-src", importedAt: 1 } },
      ],
    });
    h.scenarios.update("packed", {
      id: "packed",
      name: "Packed",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "pack-overlap" },
    });
    const cycle4 = h.center.createCycle({ scenarioId: "packed", sessionId: "sess-4" }, undefined, { id: "cyc_pack4" });
    expect(() =>
      h.center.createCycleSuiteFromTasks(cycle4.id, {
        id: "cycle-pack-suite-4",
        name: "Cycle suite 4",
        scenarioId: "packed",
        tasks: [{ id: "t1", prompt: "fix", source: { sessionId: "same-src", importedAt: 1 }, checks: [check("GOOD")] }],
      }),
    ).toThrow(/同源/);
  });
});

describe("retentionDays cleanup primitives", () => {
  it("prunes stale dismissed issues/links and unreferenced signals while keeping adopted evidence refs", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-retention-disc-"));
    temps.push(tmp);
    const store = new DiscoveryStore({ rootDir: path.join(tmp, "discovery") });
    const now = Date.UTC(2027, 0, 15, 0, 0, 0);
    const day = 86_400_000;
    const signal = (id: string, patch: Partial<DiscoverySignal> = {}): DiscoverySignal => ({
      schemaVersion: 1,
      id,
      workspaceId: "w1",
      scenarioId: "s1",
      sessionId: "sess",
      runId: `run-${id}`,
      entryId: "e1",
      kind: "correction",
      evidenceId: `ev-${id}`,
      category: "correction",
      objectKey: null,
      summary: "反馈纠错",
      active: true,
      sourceAvailable: true,
      observedAt: now - 9 * day,
      createdAt: now - 9 * day,
      updatedAt: now - 9 * day,
      revision: 1,
      issueId: null,
      ...patch,
    });
    const issue = (id: string, status: DiscoveryIssue["status"], updatedAt: number, extra: Partial<DiscoveryIssue> = {}): DiscoveryIssue => ({
      schemaVersion: 1,
      id,
      workspaceId: "w1",
      scenarioId: "s1",
      category: "correction",
      objectKey: null,
      status,
      firstSeen: updatedAt,
      lastSeen: updatedAt,
      uniqueRuns: 1,
      sourceRefs: [],
      primarySource: null,
      confidenceReason: "test",
      suggestedAction: "create_draft",
      cycleId: null,
      generation: 0,
      audit: [],
      createdAt: updatedAt,
      updatedAt,
      revision: 1,
      ...extra,
    });
    store.saveSignal(signal("sig-old-free"));
    store.saveSignal(signal("sig-old-dismissed", { issueId: "iss-old-dismissed" }));
    store.saveSignal(signal("sig-old-linked", { issueId: "iss-linked", feedbackId: "fb-adopt" }));
    store.saveSignal(signal("sig-recent-free", { observedAt: now - day, updatedAt: now - day }));
    store.saveIssue(issue("iss-old-dismissed", "dismissed", now - 8 * day));
    store.saveIssue(issue("iss-linked", "linked", now - 30 * day, { cycleId: "cyc_1" }));
    store.saveLink({
      schemaVersion: 1,
      issueId: "iss-old-dismissed",
      generation: 1,
      intentId: "int_1",
      trigger: "manual",
      status: "linked",
      cycleId: "cyc_x",
      createdAt: now - 9 * day,
      updatedAt: now - 9 * day,
    } satisfies DiscoveryLink);
    const center = createM7Harness();
    harnesses.push(center);
    // Use the harness EvalCenter just to access the same pruning implementation via its store.
    // The store above is independent; exercise the same method through a temporary harness store.
    const h = center;
    // Copy fixtures into harness discovery store via its public EvalCenter methods is not exposed;
    // instead verify via DiscoveryStore behavior through a fresh EvalCenter isn't needed: use deletion APIs directly.
    expect(store.countLinks("iss-old-dismissed")).toBe(1);
    // Instantiate EvalCenter's prune by placing fixtures under harness discovery root.
    const harnessRoot = path.join(h.agentHome, "evals", "discovery");
    const s2 = new DiscoveryStore({ rootDir: harnessRoot });
    for (const sig of [signal("sig-old-free"), signal("sig-old-dismissed", { issueId: "iss-old-dismissed" }), signal("sig-old-linked", { issueId: "iss-linked", feedbackId: "fb-adopt" }), signal("sig-recent-free", { observedAt: now - day, updatedAt: now - day })]) {
      s2.saveSignal(sig);
    }
    s2.saveIssue(issue("iss-old-dismissed", "dismissed", now - 8 * day));
    s2.saveIssue(issue("iss-linked", "linked", now - 30 * day, { cycleId: "cyc_1" }));
    s2.saveLink({
      schemaVersion: 1,
      issueId: "iss-old-dismissed",
      generation: 1,
      intentId: "int_1",
      trigger: "manual",
      status: "linked",
      cycleId: "cyc_x",
      createdAt: now - 9 * day,
      updatedAt: now - 9 * day,
    });
    const result = h.center.pruneDiscoveryRetention({ now, retentionDaysByScenario: { s1: 7 } });
    expect(result).toMatchObject({ signalsRemoved: 2, issuesRemoved: 1, linksRemoved: 1 });
    expect(result.keptFeedbackIds).toEqual(["fb-adopt"]);
    expect(s2.getSignal("sig-old-free")).toBeNull();
    expect(s2.getSignal("sig-old-dismissed")).toBeNull();
    expect(s2.getSignal("sig-old-linked")).not.toBeNull();
    expect(s2.getSignal("sig-recent-free")).not.toBeNull();
    expect(s2.getIssue("iss-old-dismissed")).toBeNull();
    expect(s2.getIssue("iss-linked")).not.toBeNull();
    expect(existsSync(path.join(harnessRoot, "links", "iss-old-dismissed"))).toBe(false);
  });

  it("applies per-scenario retentionDays to feedback and redacts notes while keeping adopted audit records", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-retention-fb-"));
    temps.push(tmp);
    const store = new FeedbackStore({ agentHome: path.join(tmp, "agent-home") });
    const now = Date.UTC(2027, 0, 15, 0, 0, 0);
    const day = 86_400_000;
    const record = (entryId: string, scenarioId: string | null, updatedAt: number, patch: Partial<EvalFeedbackRecord> = {}): EvalFeedbackRecord => ({
      schemaVersion: 1,
      feedbackId: `fb-${entryId}`,
      scenarioId,
      workspaceId: "w1",
      sessionId: "sess",
      entryId,
      runId: `run-${entryId}`,
      rating: "unsolved",
      reasonCode: "fact_wrong",
      note: "secret note",
      createdAt: updatedAt,
      updatedAt,
      revision: 1,
      ...patch,
    });
    store.saveRecord(record("old-short", "short", now - 4 * day)); // scenario retains 3 days -> removed
    store.saveRecord(record("old-long", "long", now - 4 * day)); // scenario retains 30 days -> kept
    store.saveRecord(record("old-adopt", "short", now - 4 * day, { feedbackId: "fb-adopt" }));
    store.saveRecord(record("old-null", null, now - 35 * day)); // default 30 days -> removed
    const result = store.pruneExpired({
      now,
      retentionDaysByScenario: { short: 3, long: 30 },
      keepFeedbackIds: ["fb-adopt"],
    });
    expect(result.removed).toBe(2);
    expect(result.redacted).toBe(1);
    expect(store.getRecord("sess", "old-short")).toBeNull();
    expect(store.getRecord("sess", "old-adopt")).toMatchObject({ feedbackId: "fb-adopt" });
    expect(store.getRecord("sess", "old-adopt")?.note).toBeUndefined();
    expect(store.getRecord("sess", "old-long")?.note).toBe("secret note");
    expect(store.getRecord("sess", "old-null")).toBeNull();
  });
});

describe("P1-3 evaluation pack and holdout integrity", () => {
  it("revokes pack approval when content changes and computes holdout independence from current tasks", async () => {
    const h = createM7Harness({ startMs: Date.UTC(2027, 0, 1, 9, 0, 0) });
    harnesses.push(h);
    const checks = [{ type: "contains" as const, value: "OK" }];
    h.scenarios.create({
      id: "packed2",
      name: "Packed 2",
      model: "mock/mock-1",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "pack-a" },
    });
    const pack = h.center.createSuite({
      id: "pack-a",
      name: "pack",
      scenarioId: "packed2",
      evaluationPack: { version: "1", reviewedBy: "qa" },
      tasks: [
        { id: "reg", prompt: "reg", split: "regression", checks },
        { id: "hold", prompt: "hold", split: "holdout", checks },
      ],
    });
    expect(pack.evaluationPack?.contentDigest).toMatch(/^[a-f0-9]{64}$/);
    const cycle = h.center.createCycle({ scenarioId: "packed2", sessionId: "sess-p" });
    const bind = () =>
      h.center.createCycleSuiteFromTasks(cycle.id, {
        id: "cycle-pack-test",
        name: "cycle",
        scenarioId: "packed2",
        tasks: [{ id: "target", prompt: "fix this", split: "target", checks }],
      });
    // Changing pack holdout content revokes approval; binding must fail closed.
    h.center.updateSuite("pack-a", {
      id: "pack-a",
      name: "pack",
      scenarioId: "packed2",
      tasks: pack.tasks.map((task) => (task.split === "holdout" ? { ...task, prompt: "unreviewed new problem" } : task)),
    });
    expect(() => bind()).toThrow(/缺少版本或审核人|重新审核/);
    // Editing, including a second save with a reviewer field, cannot sign a revision.
    const edited = h.center.getSuite(pack.id);
    const saved = h.center.updateSuite(pack.id, {
      id: pack.id, name: pack.name, scenarioId: pack.scenarioId, tasks: edited.tasks,
      evaluationPack: { version: "1", reviewedBy: "qa" },
    });
    expect(saved.evaluationPack).toBeUndefined();
    expect(() => bind()).toThrow(/审核/);
    const review = { version: "2", reviewedBy: "qa2", expectedUpdatedAt: saved.updatedAt };
    expect(() => h.center.reviewEvaluationPack(pack.id, { ...review, expectedUpdatedAt: edited.updatedAt })).toThrow(/刷新/);
    expect(() => h.center.reviewEvaluationPack(pack.id, { ...review, version: "1" })).toThrow(/新版本/);
    const approved = h.center.reviewEvaluationPack(pack.id, review);
    expect(approved.evaluationPack?.contentDigest).not.toEqual(pack.evaluationPack?.contentDigest);
    const bound = bind();
    expect(bound.holdoutIndependent).toBe(true);
    expect(bound.evaluationPack).toMatchObject({ ref: "pack-a", version: "2", reviewedBy: "qa2" });
    // Editing the bound suite's holdout to copy the target invalidates independence (not trusted boolean).
    const tampered = h.center.updateSuite(bound.id, {
      id: bound.id,
      name: bound.name,
      scenarioId: "packed2",
      tasks: bound.tasks.map((task) => (task.split === "holdout" ? { ...task, prompt: "fix this", checks } : task)),
    });
    expect(tampered.holdoutIndependent).not.toBe(true);
    expect(tampered.holdoutIndependent).toBe(false);
    await expect(
      h.center.runEval({
        suiteId: bound.id,
        candidate: { kind: "prompt", target: "scenario_prompt", name: "x", content: "CAND" },
      }),
    ).rejects.toThrow(/同源/);
  });

  it("rejects same prompt copies, same origin, and overlapping turn ranges while allowing truly independent holdouts", () => {
    const h = createM7Harness({ startMs: Date.UTC(2027, 0, 1, 9, 0, 0) });
    harnesses.push(h);
    const checks = [{ type: "contains" as const, value: "OK" }];
    h.scenarios.create({
      id: "indep",
      name: "Indep",
      model: "mock/mock-1",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "pack-indep" },
    });
    const sameSource = { sessionId: "s1", turnRange: { from: 1, to: 2 }, importedAt: 1 };
    h.center.createSuite({
      id: "pack-indep",
      name: "pack",
      scenarioId: "indep",
      evaluationPack: { version: "1", reviewedBy: "qa" },
      tasks: [
        { id: "reg", prompt: "reg", split: "regression", checks },
        { id: "hold-src", prompt: "different prompt", split: "holdout", checks, source: sameSource },
        { id: "hold-prompt", prompt: "fix this", split: "holdout", checks },
      ],
    });
    const cycle = h.center.createCycle({ scenarioId: "indep", sessionId: "sess-i" });
    // Target prompt copy and overlapping turn range both make pack holdouts non-independent.
    expect(() =>
      h.center.createCycleSuiteFromTasks(cycle.id, {
        id: "cycle-indep-bad",
        name: "bad",
        scenarioId: "indep",
        tasks: [{ id: "target", prompt: "fix this", split: "target", checks, source: { sessionId: "s1", turnRange: { from: 2, to: 3 }, importedAt: 1 } }],
      }),
    ).toThrow(/同源/);
    // Truly independent holdout (different prompt, disjoint turn range) passes when using a clean pack.
    h.center.createSuite({
      id: "pack-good",
      name: "good pack",
      scenarioId: "indep",
      evaluationPack: { version: "1", reviewedBy: "qa" },
      tasks: [
        { id: "reg-g", prompt: "reg g", split: "regression", checks },
        { id: "hold-g", prompt: "hold g", split: "holdout", checks, source: { sessionId: "s2", turnRange: { from: 8, to: 9 }, importedAt: 1 } },
      ],
    });
    h.scenarios.update("indep", {
      id: "indep",
      name: "Indep",
      policy: { mode: "improve", allowedSources: ["web"], approvedEvaluationPackRef: "pack-good" },
    });
    const cycle2 = h.center.createCycle({ scenarioId: "indep", sessionId: "sess-i2" });
    const good = h.center.createCycleSuiteFromTasks(cycle2.id, {
      id: "cycle-indep-good",
      name: "good",
      scenarioId: "indep",
      tasks: [{ id: "target", prompt: "fix this", split: "target", checks, source: { sessionId: "s1", turnRange: { from: 1, to: 2 }, importedAt: 1 } }],
    });
    expect(good.holdoutIndependent).toBe(true);
    expect(good.evaluationPack).toMatchObject({ ref: "pack-good" });
  });
});
