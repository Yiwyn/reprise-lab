import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalDiscoveryEvidence, EvalFeedbackRecord } from "@reprise-lab/protocol";
import {
  DiscoveryRun,
  DiscoveryStore,
  RuntimeError,
  classifyToolFailure,
  extractBusinessObject,
  workspaceIdFor,
  type DiscoveryAcceptResult,
  type DiscoveryIngestResult,
} from "../src/index.js";
import { createM7Harness, hashTree, type M7Harness } from "./helpers/m7-harness.js";

function correction(h: M7Harness, scenarioId: string, sessionId: string, runId: string, entryId: string, text: string): DiscoveryIngestResult {
  const run = new DiscoveryRun(runId, h.clock.now());
  const evidence = run.evidences([text])[0]!;
  return h.center.recordDiscoveryEvidence(scenarioId, sessionId, evidence, { entryId, source: "web" });
}

function toolFailure(
  h: M7Harness,
  scenarioId: string,
  sessionId: string,
  runId: string,
  entryId: string,
  tool: string,
  errorClass: string,
  args: unknown = undefined,
): DiscoveryIngestResult {
  const run = new DiscoveryRun(runId, h.clock.now());
  run.recordToolStarted(tool, `${runId}-c1`, args);
  run.recordToolStarted(tool, `${runId}-c2`, args);
  run.recordFailure(tool, `${runId}-c1`, { errorClass });
  run.recordFailure(tool, `${runId}-c2`, { errorClass });
  const evidence = run.evidences([]).find((item) => item.kind === "tool_failures")!;
  return h.center.recordDiscoveryEvidence(scenarioId, sessionId, evidence, { entryId, source: "web" });
}

function feedbackRecord(
  h: M7Harness,
  overrides: Partial<EvalFeedbackRecord> & { sessionId: string; entryId: string; runId: string; feedbackId: string },
): EvalFeedbackRecord {
  const now = h.clock.now();
  const base: EvalFeedbackRecord = {
    schemaVersion: 1,
    feedbackId: overrides.feedbackId,
    scenarioId: "pilot",
    workspaceId: workspaceIdFor(h.workspace),
    sessionId: overrides.sessionId,
    entryId: overrides.entryId,
    runId: overrides.runId,
    rating: "unsolved",
    reasonCode: "missing_evidence",
    createdAt: now,
    updatedAt: now,
    revision: 1,
  };
  return { ...base, ...overrides };
}

describe("D02 DiscoveryRun recognition and normalization", () => {
  it("extracts deterministic business objects and classifies tool failures", () => {
    expect(extractBusinessObject("不对，订单 A-1 的状态错了")).toBe("A-1");
    expect(extractBusinessObject("No, order #ord_12345 is wrong")).toBe("ORD_12345");
    expect(extractBusinessObject("订单号 10086 查不到")).toBe("10086");
    expect(extractBusinessObject("不对，你理解错了")).toBeNull();
    expect(extractBusinessObject("")).toBeNull();
    expect(classifyToolFailure("Permission denied by user")).toBe("permission");
    expect(classifyToolFailure("missing required parameter: orderId")).toBe("invalid_arguments");
    expect(classifyToolFailure("Request timed out after 10s")).toBe("timeout");
    expect(classifyToolFailure("503 service unavailable")).toBe("service_unavailable");
    expect(classifyToolFailure("order not found")).toBe("not_found");
    expect(classifyToolFailure("HTTP 429 rate limit")).toBe("rate_limited");
    expect(classifyToolFailure("boom")).toBe("tool_error");
  });

  it("returns all evidence for one run, keeps callId dedupe and separates same-tool failure classes", () => {
    const listRun = new DiscoveryRun("run_1", 100);
    listRun.recordFailure("list", "a");
    listRun.recordFailure("list", "a");
    listRun.recordFailure("list", "b");
    expect(listRun.evidence([])).toMatchObject({ kind: "tool_failures", fingerprint: "tool:list", callIds: ["a", "b"], errorClass: "tool_error" });
    const run = new DiscoveryRun("run_2", 100);
    run.recordToolStarted("fetch_order", "x1", { orderId: "A-2" });
    run.recordToolStarted("fetch_order", "x2", { orderId: "A-2" });
    run.recordFailure("fetch_order", "x1", { errorClass: "timeout" });
    run.recordFailure("fetch_order", "x2", { errorClass: "timeout" });
    run.recordToolStarted("fetch_order", "y1", { orderId: "A-2" });
    run.recordToolStarted("fetch_order", "y2", { orderId: "A-2" });
    run.recordFailure("fetch_order", "y1", { errorClass: "permission" });
    run.recordFailure("fetch_order", "y2", { errorClass: "permission" });
    const evidences = run.evidences(["不对，订单 A-1 状态错了"]);
    expect(evidences.map((item) => item.kind)).toEqual(["correction", "tool_failures", "tool_failures"]);
    expect(evidences[0]).toMatchObject({ objectKey: "A-1" });
    expect(evidences[1]).toMatchObject({ tool: "fetch_order", errorClass: "timeout", objectKey: "A-2" });
    expect(evidences[2]).toMatchObject({ tool: "fetch_order", errorClass: "permission", objectKey: "A-2" });
    expect(evidences[1]!.fingerprint).not.toBe(evidences[2]!.fingerprint);
    // Evidence records never carry the raw correction text.
    expect(JSON.stringify(evidences)).not.toContain("订单 A-1 状态错了");
  });
});

describe("D02 synthetic dataset: signals -> issues -> link protected cycles", () => {
  let h: M7Harness;

  beforeEach(() => {
    h = createM7Harness({ prefix: "m7-d02-dataset" });
    h.scenarios.create({
      id: "pilot",
      name: "试点场景",
      policy: { mode: "assist", allowedSources: ["web", "api"], maxStartsPerUtcDay: 3 },
    });
    h.scenarios.create({
      id: "other",
      name: "另一场景",
      policy: { mode: "observe", allowedSources: ["web", "api"] },
    });
  });

  afterEach(() => {
    h.dispose();
  });

  it("matches the expected signal/issue/cycle counts across 20+ synthetic events with zero duplicate calls", async () => {
    const center = () => h.center;
    const counts = () => ({
      signals: center().listDiscoverySignals().length,
      issues: center().listDiscoveryIssues().length,
      currentCycles: h.store.listCycles().length,
      links: center().listDiscoveryLinks().length,
      autoLinks: center().listDiscoveryLinks().filter((link) => link.trigger === "auto").length,
    });

    // 1. First explicit correction with a reliable object: open issue, single-run weak state, no cycle.
    const e1 = correction(h, "pilot", "s1", "run_1", "e1", "不对，订单 A-1 状态错了");
    expect(e1.issue).toMatchObject({ status: "open", uniqueRuns: 1, objectKey: "A-1", category: "explicit_correction" });
    expect(e1.issue?.confidenceReason).toContain("单条");
    expect(e1.cycle).toBeUndefined();
    expect(counts()).toEqual({ signals: 1, issues: 1, currentCycles: 0, links: 0, autoLinks: 0 });

    // 2. Exact replay is a no-op; count any extra signal/issue/cycle/link side effects caused by duplicates.
    let duplicateSideEffects = 0;
    const replayOnce = (runReplay: () => DiscoveryIngestResult): DiscoveryIngestResult => {
      const before = counts();
      const result = runReplay();
      const after = counts();
      duplicateSideEffects +=
        Math.abs(after.signals - before.signals) +
        Math.abs(after.issues - before.issues) +
        Math.abs(after.currentCycles - before.currentCycles) +
        Math.abs(after.links - before.links);
      expect(result.duplicate).toBe(true);
      expect(after).toEqual(before);
      return result;
    };
    const replay1 = replayOnce(() => correction(h, "pilot", "s1", "run_1", "e1", "不对，订单 A-1 状态错了"));
    expect(replay1.signal?.id).toBe(e1.signal?.id);
    expect(counts().signals).toBe(1);
    expect(counts().issues).toBe(1);

    // 3. Same run negative feedback merges into the same issue; uniqueRuns stays 1.
    const fb1 = feedbackRecord(h, { feedbackId: "fb_s1_e1", sessionId: "s1", entryId: "e1", runId: "run_1" });
    const fbIngest1 = center().ingestFeedbackDiscovery(fb1, { sourceAvailable: true, source: "web" });
    expect(fbIngest1.duplicate).toBe(false);
    expect(fbIngest1.issue?.id).toBe(e1.issue?.id);
    expect(fbIngest1.issue?.uniqueRuns).toBe(1);
    expect(fbIngest1.issue?.sourceRefs).toHaveLength(2);
    expect(counts()).toEqual({ signals: 2, issues: 1, currentCycles: 0, links: 0, autoLinks: 0 });

    // 4. Vote/reason change updates the same feedback signal by revision (no new signal/issue).
    const fb2 = { ...fb1, reasonCode: "fact_wrong" as const, revision: 2, updatedAt: h.clock.now() };
    const fbIngest2 = center().ingestFeedbackDiscovery(fb2, { sourceAvailable: true, source: "web" });
    expect(fbIngest2.signal?.revision).toBe(2);
    expect(fbIngest2.signal?.category).toBe("feedback:missing_evidence"); // existing issue association kept
    expect(counts().signals).toBe(2);
    expect(counts().issues).toBe(1);

    // 5. Same sentence in another scenario is never merged.
    const eOther = correction(h, "other", "so1", "run_1", "eo1", "不对，订单 A-1 状态错了");
    expect(eOther.issue?.id).not.toBe(e1.issue?.id);
    expect(eOther.issue?.scenarioId).toBe("other");
    expect(counts()).toEqual({ signals: 3, issues: 2, currentCycles: 0, links: 0, autoLinks: 0 });

    // 6. Same problem in a second independent run (same scenario+category+object within 7d) merges and auto creates C1.
    const e2 = correction(h, "pilot", "s2", "run_2", "e2", "不对，订单 A-1 金额也不对");
    expect(e2.issue?.id).toBe(e1.issue?.id);
    expect(e2.issue?.uniqueRuns).toBe(2);
    expect(e2.issue?.status).toBe("linked");
    const c1 = e2.cycle!;
    expect(c1).toBeDefined();
    expect(c1.source.sessionId).toBe("s1"); // primary source only; other sessions remain references
    expect(c1.source.discovery).toMatchObject({
      kind: "correction",
      issueId: e1.issue?.id,
      generation: 1,
      entryId: "e1",
    });
    expect(c1.goal).not.toContain("状态错了");
    expect(counts()).toEqual({ signals: 4, issues: 2, currentCycles: 1, links: 1, autoLinks: 1 });

    // 7. Pure tool failures: different failure class on same tool -> separate issues; advice-only.
    const toolTimeout = toolFailure(h, "pilot", "s3", "run_3", "e3", "fetch_order", "timeout", { orderId: "A-2" });
    expect(toolTimeout.issue?.suggestedAction).toBe("advice");
    expect(toolTimeout.issue?.confidenceReason).toContain("EvalAdvice");
    const toolPermission = toolFailure(h, "pilot", "s4", "run_4", "e4", "fetch_order", "permission", { orderId: "A-2" });
    expect(toolPermission.issue?.id).not.toBe(toolTimeout.issue?.id);
    expect(counts()).toEqual({ signals: 6, issues: 4, currentCycles: 1, links: 1, autoLinks: 1 });

    // 8. Same tool + same failure class + same object in a second run merges, but never auto-creates (advice-only).
    const toolPermission2 = toolFailure(h, "pilot", "s5", "run_5", "e5", "fetch_order", "permission", { orderId: "A-2" });
    expect(toolPermission2.issue?.id).toBe(toolPermission.issue?.id);
    expect(toolPermission2.issue?.uniqueRuns).toBe(2);
    expect(toolPermission2.issue?.suggestedAction).toBe("advice");
    expect(toolPermission2.cycle).toBeUndefined();
    expect(counts()).toEqual({ signals: 7, issues: 4, currentCycles: 1, links: 1, autoLinks: 1 });

    // 9. Weak signals without a reliable object stay independent even for the same sentence in another run.
    const weak1 = correction(h, "pilot", "s6", "run_6", "e6", "不对，你理解错了");
    const weak2 = correction(h, "pilot", "s7", "run_7", "e7", "不对，你理解错了");
    expect(weak1.issue?.id).not.toBe(weak2.issue?.id);
    expect(weak1.issue?.confidenceReason).toContain("待确认");
    expect(weak1.cycle).toBeUndefined();
    expect(weak2.cycle).toBeUndefined();
    expect(counts()).toEqual({ signals: 9, issues: 6, currentCycles: 1, links: 1, autoLinks: 1 });

    // 10. Primary source invalidation blocks auto-start and manual accept until a valid primary is selected explicitly.
    const b1 = correction(h, "pilot", "s8", "run_8", "e8", "不对，订单 B-2 状态错了");
    expect(b1.issue?.objectKey).toBe("B-2");
    expect(center().setDiscoverySourceAvailability("s8", false)).toBe(1);
    const b2 = correction(h, "pilot", "s9", "run_9", "e9", "不对，订单 B-2 金额不对");
    expect(b2.issue?.id).toBe(b1.issue?.id);
    expect(b2.issue?.uniqueRuns).toBe(2);
    expect(b2.cycle).toBeUndefined(); // primary source unavailable => no automatic cycle
    expect(b2.issue?.sourceRefs.find((ref) => ref.sessionId === "s8")?.sourceStatus).toBe("unavailable");
    expect(() => center().acceptDiscoveryIssue(b1.issue!.id)).toThrow(/主来源证据不可用/);
    const acceptedB = center().acceptDiscoveryIssue(b1.issue!.id, { actorId: "owner-1", primarySignalId: b2.signal!.id });
    expect(acceptedB.created).toBe(true);
    expect(acceptedB.cycle.source.sessionId).toBe("s9");
    expect(acceptedB.issue.primarySource?.entryId).toBe("e9");
    expect(acceptedB.issue.audit.some((entry) => entry.action === "primary_source_selected")).toBe(true);
    expect(counts()).toEqual({ signals: 11, issues: 7, currentCycles: 2, links: 2, autoLinks: 1 });

    // 11. Deleting a cycle keeps link/dedupe records; replay stays a no-op; recurrence after closure is a new issue.
    center().deleteCycle(c1.id);
    const replayAgain = replayOnce(() => correction(h, "pilot", "s1", "run_1", "e1", "不对，订单 A-1 状态错了"));
    expect(replayAgain.duplicate).toBe(true);
    const afterDelete = correction(h, "pilot", "s10", "run_10", "e10", "不对，订单 A-1 仍不对");
    expect(afterDelete.issue?.id).not.toBe(e1.issue?.id);
    expect(afterDelete.issue?.uniqueRuns).toBe(1);
    expect(afterDelete.cycle).toBeUndefined();
    expect(counts()).toEqual({ signals: 12, issues: 8, currentCycles: 1, links: 2, autoLinks: 1 });

    // 12-13. Two more two-run problems create auto cycles C3/C4 (filling the 3/UTC-day auto quota).
    correction(h, "pilot", "s11", "run_11", "e11", "不对，订单 C-3 状态错了");
    const c3 = correction(h, "pilot", "s12", "run_12", "e12", "不对，订单 C-3 金额不对");
    expect(c3.cycle).toBeDefined();
    correction(h, "pilot", "s13", "run_13", "e13", "不对，订单 D-4 状态错了");
    const d4 = correction(h, "pilot", "s14", "run_14", "e14", "不对，订单 D-4 金额不对");
    expect(d4.cycle).toBeDefined();
    expect(counts()).toEqual({ signals: 16, issues: 10, currentCycles: 3, links: 4, autoLinks: 3 });

    // 14. Fourth two-run problem hits the UTC-day auto quota; it stays open pending manual review.
    correction(h, "pilot", "s15", "run_15", "e15", "不对，订单 E-5 状态错了");
    const e5 = correction(h, "pilot", "s16", "run_16", "e16", "不对，订单 E-5 金额不对");
    expect(e5.issue?.uniqueRuns).toBe(2);
    expect(e5.cycle).toBeUndefined();
    expect(e5.issue?.suggestedAction).toBe("create_draft");
    expect(counts()).toEqual({ signals: 18, issues: 11, currentCycles: 3, links: 4, autoLinks: 3 });

    // 15. Concurrent adoption (two owners at once) produces one cycle and one linked generation.
    const [acceptA, acceptB]: DiscoveryAcceptResult[] = await Promise.all([
      Promise.resolve().then(() => center().acceptDiscoveryIssue(e5.issue!.id, { actorId: "owner-a" })),
      Promise.resolve().then(() => center().acceptDiscoveryIssue(e5.issue!.id, { actorId: "owner-b" })),
    ]);
    expect([acceptA.created, acceptB.created].sort()).toEqual([false, true]);
    expect(acceptA.cycle.id).toBe(acceptB.cycle.id);
    expect(center().listDiscoveryLinks(e5.issue!.id)).toHaveLength(1);
    const acceptedAudits = center()
      .getDiscoveryIssue(e5.issue!.id)!
      .audit.filter((entry) => entry.action === "accepted");
    expect(acceptedAudits).toHaveLength(1);
    expect(counts()).toEqual({ signals: 18, issues: 11, currentCycles: 4, links: 5, autoLinks: 3 });

    // 16. Deleting an earlier auto cycle does NOT restore today's auto quota.
    center().deleteCycle(c3.cycle!.id);
    correction(h, "pilot", "s17", "run_17", "e17", "不对，订单 F-6 状态错了");
    const f6 = correction(h, "pilot", "s18", "run_18", "e18", "不对，订单 F-6 金额不对");
    expect(f6.issue?.uniqueRuns).toBe(2);
    expect(f6.cycle).toBeUndefined();
    expect(counts()).toEqual({ signals: 20, issues: 12, currentCycles: 3, links: 5, autoLinks: 3 });

    // 17. Next UTC day restores the quota.
    h.clock.advanceToNextUtcDay();
    correction(h, "pilot", "s19", "run_19", "e19", "不对，订单 G-7 状态错了");
    const g7 = correction(h, "pilot", "s20", "run_20", "e20", "不对，订单 G-7 金额不对");
    expect(g7.cycle).toBeDefined();
    expect(counts()).toEqual({ signals: 22, issues: 13, currentCycles: 4, links: 6, autoLinks: 4 });

    // 18. Rolling 7-day window expires: same object after 8 days starts a separate issue.
    h.clock.advance(8 * 86_400_000);
    const expired = correction(h, "pilot", "s21", "run_21", "e21", "不对，订单 A-1 状态错了");
    expect(expired.issue?.uniqueRuns).toBe(1);
    expect(expired.issue?.id).not.toBe(afterDelete.issue?.id);
    expect(counts()).toEqual({ signals: 23, issues: 14, currentCycles: 4, links: 6, autoLinks: 4 });
    expect(h.kernel.callCount).toBe(0);

    // 19. Restart replay: no writes, no duplicate signals/issues/cycles, duplicate ingest remains a no-op.
    const before = hashTree(h.agentHome);
    const rebuilt = h.restart({ freshKernel: true });
    expect(hashTree(h.agentHome)).toEqual(before);
    expect(rebuilt.listDiscoverySignals()).toHaveLength(23);
    expect(rebuilt.listDiscoveryIssues()).toHaveLength(14);
    expect(h.store.listCycles()).toHaveLength(4);
    const replayAfterRestart = replayOnce(() => correction(h, "pilot", "s1", "run_1", "e1", "不对，订单 A-1 状态错了"));
    expect(replayAfterRestart.duplicate).toBe(true);
    expect(rebuilt.listDiscoverySignals()).toHaveLength(23);
    expect(h.kernel.callCount).toBe(0);

    // Expected vs actual summary table (also documented in contract/ledger):
    const expected = { signals: 23, issues: 14, currentCycles: 4, links: 6, autoLinks: 4, duplicateCalls: 0 };
    const actual = {
      signals: rebuilt.listDiscoverySignals().length,
      issues: rebuilt.listDiscoveryIssues().length,
      currentCycles: h.store.listCycles().length,
      links: rebuilt.listDiscoveryLinks().length,
      autoLinks: rebuilt.listDiscoveryLinks().filter((link) => link.trigger === "auto").length,
      duplicateCalls: duplicateSideEffects + h.kernel.callCount,
    };
    expect(actual).toEqual(expected);

    // No raw correction text or note was copied into discovery records.
    const discoveryRoot = path.join(h.agentHome, "evals", "discovery");
    for (const dir of ["signals", "issues", "intents"]) {
      const full = path.join(discoveryRoot, dir);
      if (!existsSync(full)) continue;
      for (const file of readdirSync(full)) {
        if (!file.endsWith(".json")) continue;
        const raw = readFileSync(path.join(full, file), "utf8");
        expect(raw).not.toContain("状态错了");
        expect(raw).not.toContain("金额不对");
        expect(raw).not.toContain("你理解错了");
      }
    }
    // Every issue carries an audit trail; linked issues expose intent/link references.
    for (const issue of rebuilt.listDiscoveryIssues()) {
      expect(issue.audit.length).toBeGreaterThan(0);
      expect(issue.audit[0]?.action).toBe("issue_created");
    }
    const links = rebuilt.listDiscoveryLinks();
    expect(links.filter((link) => link.status === "linked")).toHaveLength(6);
    const intents = rebuilt.listDiscoveryIntents();
    expect(intents.filter((intent) => intent.status === "committed")).toHaveLength(6);
  });

  it("audits dismiss/reopen/merge/split and enforces cross-scenario isolation", () => {
    const a = correction(h, "pilot", "s1", "run_1", "e1", "不对，你理解错了");
    const b = correction(h, "pilot", "s2", "run_2", "e2", "不对，你理解错了");
    const other = correction(h, "other", "so1", "run_1", "eo1", "不对，你理解错了");
    const issueA = a.issue!;
    const issueB = b.issue!;
    const issueOther = other.issue!;

    expect(() => h.center.mergeDiscoveryIssues(issueA.id, issueOther.id)).toThrow(/跨场景/);
    const merged = h.center.mergeDiscoveryIssues(issueA.id, issueB.id, { reason: "同一问题" });
    expect(merged.issue.uniqueRuns).toBe(2);
    expect(merged.issue.sourceRefs).toHaveLength(2);
    expect(merged.issue.audit.some((entry) => entry.action === "merged_from")).toBe(true);
    expect(merged.absorbed.status).toBe("resolved");
    expect(merged.absorbed.confidenceReason).toContain(issueA.id);
    expect(merged.absorbed.audit.some((entry) => entry.action === "merged_into")).toBe(true);

    const dismissed = h.center.dismissDiscoveryIssue(issueA.id, { reason: "误报" });
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.audit.at(-1)).toMatchObject({ action: "dismissed", actor: "user" });
    expect(h.center.dismissDiscoveryIssue(issueA.id)).toEqual(dismissed); // idempotent
    expect(() => h.center.acceptDiscoveryIssue(issueA.id)).toThrow(/重开/);
    const reopened = h.center.reopenDiscoveryIssue(issueA.id, { reason: "重新复核" });
    expect(reopened.status).toBe("open");
    expect(reopened.audit.at(-1)).toMatchObject({ action: "reopened" });

    const [firstSignal, secondSignal] = reopened.sourceRefs.map((ref) => ref.signalId);
    const split = h.center.splitDiscoveryIssue(issueA.id, [secondSignal!], { reason: "拆分为两个问题" });
    expect(split.issue.sourceRefs.map((ref) => ref.signalId)).toEqual([firstSignal]);
    expect(split.created.sourceRefs.map((ref) => ref.signalId)).toEqual([secondSignal]);
    expect(split.issue.audit.at(-1)).toMatchObject({ action: "split_out" });
    expect(split.created.audit[0]).toMatchObject({ action: "split_created" });
    expect(h.center.listDiscoverySignals().find((signal) => signal.id === secondSignal)?.issueId).toBe(split.created.id);
    expect(() => h.center.splitDiscoveryIssue(issueA.id, [firstSignal!])).toThrow(/至少保留/);
    expect(h.kernel.callCount).toBe(0);
  });


  it("keeps same-tool different failure classes separate in one run and folds active-cycle evidence without changing its goal", () => {
    const run = new DiscoveryRun("run_tool", h.clock.now());
    for (const [errorClass, prefix] of [
      ["timeout", "t"],
      ["permission", "p"],
    ] as const) {
      run.recordToolStarted("fetch_order", `${prefix}1`, { orderId: "A-2" });
      run.recordToolStarted("fetch_order", `${prefix}2`, { orderId: "A-2" });
      run.recordFailure("fetch_order", `${prefix}1`, { errorClass });
      run.recordFailure("fetch_order", `${prefix}2`, { errorClass });
    }
    const toolEvidences = run.evidences([]);
    expect(toolEvidences).toHaveLength(2);
    const results = toolEvidences.map((evidence) =>
      h.center.recordDiscoveryEvidence("pilot", "s_tool", evidence, { entryId: "e_tool", source: "web" }),
    );
    expect(results[0]?.issue?.id).not.toBe(results[1]?.issue?.id);
    expect(results[0]?.issue?.category).toBe("tool_failure:fetch_order:timeout");
    expect(results[1]?.issue?.category).toBe("tool_failure:fetch_order:permission");
    expect(results[0]?.issue?.uniqueRuns).toBe(1);
    expect(results[1]?.issue?.uniqueRuns).toBe(1);
    expect(results.every((result) => result.cycle === undefined)).toBe(true);

    // Active linked cycle: later evidence updates counts/refs only; goal and cycle count stay fixed.
    correction(h, "pilot", "s1", "run_1", "e1", "不对，订单 K-9 状态错了");
    const second = correction(h, "pilot", "s2", "run_2", "e2", "不对，订单 K-9 金额不对");
    const cycle = second.cycle!;
    const issueId = second.issue!.id;
    const goalBefore = cycle.goal;
    const third = correction(h, "pilot", "s3", "run_3", "e3", "不对，订单 K-9 日期也错");
    expect(third.issue?.id).toBe(issueId);
    expect(third.issue?.status).toBe("linked");
    expect(third.issue?.uniqueRuns).toBe(3);
    expect(third.issue?.sourceRefs).toHaveLength(3);
    expect(third.cycle).toBeUndefined();
    expect(h.store.listCycles()).toHaveLength(1);
    expect(h.store.getCycle(cycle.id)?.goal).toBe(goalBefore);

    // Closing the linked cycle makes recurrence create a fresh issue for human confirmation.
    h.center.abandonCycle(cycle.id);
    const recurrence = correction(h, "pilot", "s4", "run_4", "e4", "不对，订单 K-9 又错了");
    expect(recurrence.issue?.id).not.toBe(issueId);
    expect(recurrence.cycle).toBeUndefined();
    expect(h.store.listCycles()).toHaveLength(1);
  });

  it("does not fail startup on corrupt discovery records and records only a sanitized recovery failure", () => {
    const corrupt = path.join(h.agentHome, "evals", "discovery", "links", "iss_corrupt001", "1.json");
    mkdirSync(path.dirname(corrupt), { recursive: true });
    writeFileSync(corrupt, "{broken", "utf8");
    const rebuilt = h.restart({ freshKernel: true });
    expect(rebuilt).toBeDefined();
    expect(rebuilt.getDiscoveryErrors()).toMatchObject({
      schemaVersion: 1,
      counts: { discovery_recovery: 1 },
    });
    expect(readFileSync(corrupt, "utf8")).toBe("{broken");
    expect(h.kernel.callCount).toBe(0);
  });

  it("recovers prepared links after interruption without duplicate cycles, and fails missing cycles safely", () => {
    const h2 = createM7Harness({ prefix: "m7-d02-recovery" });
    try {
      h2.scenarios.create({
        id: "pilot",
        name: "试点场景",
        policy: { mode: "observe", allowedSources: ["web", "api"] },
      });
      const ws = workspaceIdFor(h2.workspace);
      const store = new DiscoveryStore({ rootDir: path.join(h2.agentHome, "evals", "discovery") });
      const first = correction(h2, "pilot", "s1", "run_1", "e1", "不对，订单 X-1 状态错了");
      const issueA = first.issue!;
      const plannedCycleId = "cyc_recovered001";
      h2.center.createCycle(
        { scenarioId: "pilot", sessionId: "s1", title: "恢复测试", goal: "恢复发现问题" },
        {
          observedAt: h2.clock.now(),
          runId: "run_1",
          kind: "correction",
          fingerprint: first.signal!.evidenceId,
          issueId: issueA.id,
          generation: 1,
          intentId: "dint_recovered1",
          entryId: "e1",
        },
        { id: plannedCycleId },
      );
      store.saveLink({
        schemaVersion: 1,
        issueId: issueA.id,
        generation: 1,
        intentId: "dint_recovered1",
        trigger: "auto",
        status: "prepared",
        cycleId: null,
        createdAt: h2.clock.now(),
        updatedAt: h2.clock.now(),
      });
      store.saveIntent({
        schemaVersion: 1,
        intentId: "dint_recovered1",
        issueId: issueA.id,
        generation: 1,
        cycleId: plannedCycleId,
        trigger: "auto",
        status: "prepared",
        createdAt: h2.clock.now(),
        updatedAt: h2.clock.now(),
      });
      const second = correction(h2, "pilot", "s2", "run_2", "e2", "不对，订单 Y-2 状态错了");
      const issueB = second.issue!;
      store.saveLink({
        schemaVersion: 1,
        issueId: issueB.id,
        generation: 1,
        intentId: "dint_missing001",
        trigger: "manual",
        status: "prepared",
        cycleId: null,
        createdAt: h2.clock.now(),
        updatedAt: h2.clock.now(),
      });
      store.saveIntent({
        schemaVersion: 1,
        intentId: "dint_missing001",
        issueId: issueB.id,
        generation: 1,
        cycleId: "cyc_missing0001",
        trigger: "manual",
        status: "prepared",
        createdAt: h2.clock.now(),
        updatedAt: h2.clock.now(),
      });

      const rebuilt = h2.restart({ freshKernel: true });
      // Existing cycle is reconciled, not duplicated.
      expect(h2.store.listCycles().map((cycle) => cycle.id)).toEqual([plannedCycleId]);
      const linkA = rebuilt.listDiscoveryLinks(issueA.id)[0]!;
      expect(linkA).toMatchObject({ status: "linked", cycleId: plannedCycleId });
      expect(rebuilt.getDiscoveryIssue(issueA.id)).toMatchObject({ status: "linked", cycleId: plannedCycleId });
      expect(rebuilt.getDiscoveryIssue(issueA.id)?.audit.some((entry) => entry.action === "recovered_link")).toBe(true);
      expect(rebuilt.listDiscoveryIntents().find((intent) => intent.intentId === "dint_recovered1")?.status).toBe("committed");
      const reaccept = rebuilt.acceptDiscoveryIssue(issueA.id);
      expect(reaccept.created).toBe(false);
      expect(reaccept.cycle.id).toBe(plannedCycleId);
      expect(h2.store.listCycles()).toHaveLength(1);

      // Missing cycle is marked failed, never recreated implicitly; a later explicit accept uses generation 2.
      const linkB = rebuilt.listDiscoveryLinks(issueB.id)[0]!;
      expect(linkB).toMatchObject({ status: "failed" });
      expect(rebuilt.getDiscoveryIssue(issueB.id)?.status).toBe("open");
      expect(rebuilt.getDiscoveryIssue(issueB.id)?.audit.some((entry) => entry.action === "recovery_failed")).toBe(true);
      const retried = rebuilt.acceptDiscoveryIssue(issueB.id);
      expect(retried.created).toBe(true);
      expect(retried.link?.generation).toBe(2);
      expect(h2.store.listCycles()).toHaveLength(2);
      expect(rebuilt.listDiscoveryLinks(issueB.id).map((link) => [link.generation, link.status])).toEqual([
        [1, "failed"],
        [2, "linked"],
      ]);
      expect(h2.kernel.callCount).toBe(0);
      void ws;
    } finally {
      h2.dispose();
    }
  });

  it("fails closed on corrupt discovery records and records only a sanitized error counter", () => {
    const root = path.join(h.agentHome, "evals", "discovery");
    mkdirSync(path.join(root, "signals"), { recursive: true });
    const corruptFile = path.join(root, "signals", "sig_corrupt.json");
    writeFileSync(corruptFile, "{broken", "utf8");
    expect(() => correction(h, "pilot", "s1", "run_1", "e1", "不对，订单 Z-1 状态错了")).toThrow(RuntimeError);
    expect(readFileSync(corruptFile, "utf8")).toBe("{broken");
    expect(readdirSync(path.join(root, "signals"))).toEqual(["sig_corrupt.json"]);
    h.center.recordDiscoveryError("ingest_run");
    expect(h.center.getDiscoveryErrors()).toMatchObject({
      schemaVersion: 1,
      counts: { ingest_run: 1 },
    });
    expect(readFileSync(path.join(root, "errors.json"), "utf8")).not.toContain("sig_corrupt");
    expect(h.kernel.callCount).toBe(0);
  });
});

