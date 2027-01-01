import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalFeedbackRecord, EvalFeedbackRequestRecord, EvalFeedbackView } from "@reprise-lab/protocol";
import {
  DiscoveryStore,
  FeedbackStore,
  RuntimeError,
  createRuntime,
  feedbackIdFor,
  feedbackView,
  isFeedbackEvidenceAvailable,
  type AgentService,
} from "../src/index.js";
import { parseSessionEntriesJsonl } from "../src/sessions/entries.js";

interface FixtureSessionOptions {
  scenarioId?: string | null;
  assistantText?: string;
  mapped?: boolean;
  runId?: string;
  entryId?: string;
  source?: "web" | "api";
}

function timestamp(ms: number): string {
  return new Date(ms).toISOString();
}

function writeSessionFile(
  agentHome: string,
  workspace: string,
  id: string,
  options: FixtureSessionOptions = {},
): string {
  const dir = path.join(agentHome, "sessions");
  mkdirSync(dir, { recursive: true });
  const base = 1_767_000_000_000;
  const entryId = options.entryId ?? "a1";
  const lines: unknown[] = [
    { type: "session", version: 3, id, timestamp: timestamp(base), cwd: path.resolve(workspace) },
  ];
  let parent: string | null = null;
  if (options.scenarioId !== null) {
    const scenarioId = options.scenarioId ?? "crm";
    lines.push({
      type: "custom",
      id: "c0",
      parentId: null,
      timestamp: timestamp(base),
      customType: "reprise-lab.scenario",
      data: { scenarioId },
    });
    parent = "c0";
  }
  if (options.source) {
    lines.push({
      type: "custom",
      id: "src1",
      parentId: parent,
      timestamp: timestamp(base + 1),
      customType: "reprise-lab.session_source",
      data: { source: options.source },
    });
  }
  lines.push({
    type: "message",
    id: "u1",
    parentId: parent,
    timestamp: timestamp(base + 1),
    message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: base + 1 },
  });
  lines.push({
    type: "message",
    id: entryId,
    parentId: "u1",
    timestamp: timestamp(base + 2),
    message: {
      role: "assistant",
      content: [{ type: "text", text: options.assistantText ?? "SECRET-ANSWER-TEXT" }],
      stopReason: "stop",
      timestamp: base + 2,
    },
  });
  if (options.mapped !== false) {
    lines.push({
      type: "custom",
      id: "map1",
      parentId: entryId,
      timestamp: timestamp(base + 3),
      customType: "reprise-lab.run_entry",
      data: { runId: options.runId ?? "run_1", entryId },
    });
  }
  const file = path.join(dir, `${timestamp(base).replace(/[:.]/g, "-")}_${id}.jsonl`);
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return file;
}

function storedRecord(overrides: Partial<EvalFeedbackRecord> = {}): EvalFeedbackRecord {
  return {
    schemaVersion: 1,
    feedbackId: feedbackIdFor("sess_store", "a1"),
    scenarioId: "crm",
    workspaceId: "w_test",
    sessionId: "sess_store",
    entryId: "a1",
    runId: "run_1",
    rating: "useful",
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    ...overrides,
  };
}

describe("FeedbackStore lifecycle", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "feedback-store-test-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("scopes records by session+entry, preserves source text exclusion and fails closed on corrupt files", () => {
    const store = new FeedbackStore({ agentHome: tmp });
    store.init();
    const a = store.saveRecord(storedRecord({ sessionId: "s1", entryId: "a1", note: "短备注" }));
    const b = store.saveRecord(storedRecord({ feedbackId: feedbackIdFor("s2", "a1"), sessionId: "s2", entryId: "a1" }));
    expect(a.feedbackId).not.toBe(b.feedbackId);
    expect(store.getRecord("s1", "a1")?.note).toBe("短备注");
    expect(store.getRecord("s2", "a1")?.sessionId).toBe("s2");
    expect(store.getRecord("s1", "missing")).toBeNull();
    expect(store.listRecords().map((r) => r.sessionId).sort()).toEqual(["s1", "s2"]);
    const files = readdirSync(store.entriesDir);
    expect(files).toHaveLength(2);
    for (const file of files) {
      const raw = readFileSync(path.join(store.entriesDir, file), "utf8");
      expect(raw).not.toContain("SECRET-ANSWER-TEXT");
      expect(raw).not.toContain("原回答全文");
    }

    const corruptFile = path.join(store.entriesDir, "corrupt.json");
    writeFileSync(corruptFile, "{not-json", "utf8");
    expect(() => store.listRecords()).toThrow(RuntimeError);
    expect(() => store.listRecords()).toThrow(/损坏/);
    expect(readFileSync(corruptFile, "utf8")).toBe("{not-json");
    rmSync(corruptFile);

    const versionFile = path.join(store.entriesDir, "future.json");
    writeFileSync(versionFile, JSON.stringify({ ...storedRecord(), schemaVersion: 9 }), "utf8");
    expect(() => store.listRecords()).toThrow(/版本未知/);
    expect(readFileSync(versionFile, "utf8")).toContain('"schemaVersion":9');
  });

  it("prunes unadopted records and notes after retention while keeping minimal audit fields for adopted records", () => {
    const store = new FeedbackStore({ agentHome: tmp });
    store.init();
    const now = 10_000_000_000;
    const old = now - 31 * 86_400_000;
    const unadopted = store.saveRecord(
      storedRecord({ sessionId: "s1", entryId: "a1", note: "会被清理的备注", createdAt: old, updatedAt: old }),
    );
    const adopted = store.saveRecord(
      storedRecord({
        feedbackId: feedbackIdFor("s1", "a2"),
        sessionId: "s1",
        entryId: "a2",
        rating: "unsolved",
        reasonCode: "missing_evidence",
        note: "采纳后应去除备注",
        createdAt: old,
        updatedAt: old,
      }),
    );
    const fresh = store.saveRecord(
      storedRecord({ feedbackId: feedbackIdFor("s1", "a3"), sessionId: "s1", entryId: "a3", note: "保留", createdAt: now - 1000, updatedAt: now - 1000 }),
    );
    const request: EvalFeedbackRequestRecord = {
      schemaVersion: 1,
      requestId: "req_old",
      scope: { sessionId: "s1", entryId: "a1" },
      payloadDigest: "digest",
      status: "completed",
      response: feedbackView(unadopted, "available"),
      createdAt: old,
      updatedAt: old,
    };
    store.saveRequest(request);
    const result = store.pruneExpired({ now, retentionDays: 30, keepFeedbackIds: [adopted.feedbackId] });
    expect(result).toEqual({ removed: 1, redacted: 1, requestsRemoved: 1 });
    expect(store.getRecord("s1", "a1")).toBeNull();
    expect(store.getRequest("s1", "a1", "req_old")).toBeNull();
    const kept = store.getRecord("s1", "a2")!;
    expect(kept.note).toBeUndefined();
    expect(kept.rating).toBe("unsolved");
    expect(kept.reasonCode).toBe("missing_evidence");
    expect(kept.revision).toBe(2);
    expect(kept.updatedAt).toBe(now);
    expect(store.getRecord("s1", "a3")?.note).toBe("保留");
    expect(existsSync(path.join(store.entriesDir, `${unadopted.feedbackId}.json`))).toBe(false);
    expect(fresh.note).toBe("保留");
  });
});

describe("session entry run mapping", () => {
  it("maps persisted run_entry custom entries to final assistant views without affecting legacy sessions", () => {
    const raw = [
      { type: "session", version: 3, id: "s", cwd: "/w" },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "q" }], timestamp: 1 } },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 2 },
      },
      {
        type: "custom",
        id: "m1",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:02.000Z",
        customType: "reprise-lab.run_entry",
        data: { runId: "run_7", entryId: "a1" },
      },
      {
        type: "custom",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:03.000Z",
        customType: "reprise-lab.run_entry",
        data: { runId: "bad", entryId: "missing" },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const views = parseSessionEntriesJsonl(raw);
    expect(views.find((v) => v.id === "a1")?.runId).toBe("run_7");
    expect(views.find((v) => v.id === "u1")?.runId).toBeUndefined();
    const legacy = parseSessionEntriesJsonl(
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: 2 },
      }),
    );
    expect(legacy[0]?.runId).toBeUndefined();
  });
});

describe("Runtime feedback API", () => {
  let tmp: string;
  let home: string;
  let workspace: string;
  let runtime: AgentService | null = null;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "feedback-runtime-test-"));
    home = path.join(tmp, "agent-home");
    workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(home, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    runtime = await createRuntime({ workspace, agentHome: home });
    await runtime.createScenario({ id: "crm", name: "CRM 助手" });
    writeSessionFile(home, workspace, "s1");
    writeSessionFile(home, workspace, "s2");
    writeSessionFile(home, workspace, "s3", { mapped: false });
    writeSessionFile(home, workspace, "s4", { scenarioId: null });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("runs vote/change/withdraw with revision + requestId idempotency, isolated sessions and source-invalid lifecycle", async () => {
    const rt = runtime!;
    const empty = await rt.getEvalFeedback("s1");
    expect(empty).toEqual({
      sessionId: "s1",
      items: [],
      stats: { useful: 0, unsolved: 0, pending: 0, total: 0, unavailable: 0 },
    });
    await expect(rt.getEvalFeedback("missing-session")).rejects.toThrow(/会话不存在/);
    await expect(rt.getEvalFeedback("")).rejects.toThrow(RuntimeError);

    const useful = await rt.putEvalFeedback("a1", {
      requestId: "r1",
      sessionId: "s1",
      expectedRevision: 0,
      rating: "useful",
    });
    expect(useful).toMatchObject({
      scenarioId: "crm",
      sessionId: "s1",
      entryId: "a1",
      runId: "run_1",
      rating: "useful",
      revision: 1,
      sourceStatus: "available",
    });
    expect(JSON.stringify(useful)).not.toContain("SECRET-ANSWER-TEXT");
    expect(useful).not.toHaveProperty("note");

    const replay = await rt.putEvalFeedback("a1", {
      requestId: "r1",
      sessionId: "s1",
      expectedRevision: 0,
      rating: "useful",
    });
    expect(replay).toEqual(useful);
    await expect(
      rt.putEvalFeedback("a1", {
        requestId: "r1",
        sessionId: "s1",
        expectedRevision: 0,
        rating: "unsolved",
      }),
    ).rejects.toThrow(/requestId/);
    await expect(
      rt.putEvalFeedback("a1", {
        requestId: "r2",
        sessionId: "s1",
        expectedRevision: 0,
        rating: "useful",
      }),
    ).rejects.toThrow(/修订冲突/);

    // Same entryId in another session is independent, even with the same requestId.
    const otherSession = await rt.putEvalFeedback("a1", {
      requestId: "r1",
      sessionId: "s2",
      expectedRevision: 0,
      rating: "useful",
    });
    expect(otherSession.feedbackId).not.toBe(useful.feedbackId);
    expect(otherSession.revision).toBe(1);
    // No-scenario sessions are allowed; server does not invent a scenario association.
    const noScenario = await rt.putEvalFeedback("a1", {
      requestId: "r-none",
      sessionId: "s4",
      expectedRevision: 0,
      rating: "useful",
    });
    expect(noScenario.scenarioId).toBeNull();

    // Ownership and stable run checks.
    await expect(
      rt.putEvalFeedback("missing", { requestId: "r-x", sessionId: "s1", expectedRevision: 1, rating: "useful" }),
    ).rejects.toThrow(/不存在/);
    await expect(
      rt.putEvalFeedback("u1", { requestId: "r-x", sessionId: "s1", expectedRevision: 1, rating: "useful" }),
    ).rejects.toThrow(/不存在/);
    await expect(
      rt.putEvalFeedback("a1", { requestId: "r-legacy", sessionId: "s3", expectedRevision: 0, rating: "useful" }),
    ).rejects.toThrow(/稳定运行引用/);

    const unsolved = await rt.putEvalFeedback("a1", {
      requestId: "r3",
      sessionId: "s1",
      expectedRevision: 1,
      rating: "unsolved",
      reasonCode: "missing_evidence",
      note: "  需要补充日志证据  ",
    });
    expect(unsolved).toMatchObject({
      rating: "unsolved",
      reasonCode: "missing_evidence",
      note: "需要补充日志证据",
      revision: 2,
    });
    const sessionView = await rt.getEvalFeedback("s1");
    expect(sessionView.stats).toEqual({ useful: 0, unsolved: 1, pending: 1, total: 1, unavailable: 0 });
    expect(sessionView.items).toHaveLength(1);

    const exported = await rt.exportEvalFeedback();
    expect(exported.totals).toMatchObject({ useful: 2, unsolved: 1, pending: 1, total: 3, unavailable: 0 });
    expect(exported.byScenario.find((row) => row.scenarioId === "crm")).toMatchObject({ useful: 1, unsolved: 1, total: 2 });
    expect(exported.byScenario.find((row) => row.scenarioId === null)).toMatchObject({ useful: 1, total: 1 });
    expect(exported.byReason).toEqual([{ reasonCode: "missing_evidence", count: 1 }]);
    const exportedJson = JSON.stringify(exported);
    expect(exportedJson).not.toContain("需要补充日志证据");
    expect(exportedJson).not.toContain("s1");
    expect(exportedJson).not.toContain("a1");
    expect(exportedJson).not.toContain("SECRET-ANSWER-TEXT");

    // Repeat same rating keeps one effective record; withdraw removes note/reason and updates stats synchronously.
    const repeat = await rt.putEvalFeedback("a1", {
      requestId: "r4",
      sessionId: "s1",
      expectedRevision: 2,
      rating: "unsolved",
      reasonCode: "other",
    });
    expect(repeat.revision).toBe(3);
    const cleared = await rt.putEvalFeedback("a1", {
      requestId: "r5",
      sessionId: "s1",
      expectedRevision: 3,
      rating: "clear",
    });
    expect(cleared.rating).toBeNull();
    expect(cleared.reasonCode).toBeUndefined();
    expect(cleared.note).toBeUndefined();
    expect(cleared.revision).toBe(4);
    const clearedView = await rt.getEvalFeedback("s1");
    expect(clearedView.stats).toEqual({ useful: 0, unsolved: 0, pending: 0, total: 0, unavailable: 0 });
    expect(clearedView.items[0]).toMatchObject({ entryId: "a1", rating: null, revision: 4, sourceStatus: "available" });
    const storedFiles = readdirSync(path.join(home, "evals", "feedback", "entries"));
    expect(storedFiles).toHaveLength(3);
    for (const file of storedFiles) {
      const raw = readFileSync(path.join(home, "evals", "feedback", "entries", file), "utf8");
      expect(raw).not.toContain("SECRET-ANSWER-TEXT");
      expect(raw).not.toContain("需要补充日志证据");
    }

    // Archive keeps the source verifiable (restorable); permanent deletion marks evidence unavailable.
    const activeUnsolved = await rt.putEvalFeedback("a1", {
      requestId: "r6",
      sessionId: "s1",
      expectedRevision: 4,
      rating: "unsolved",
      reasonCode: "fact_wrong",
    });
    expect(activeUnsolved.revision).toBe(5);
    await rt.archiveSession("s1");
    const archivedView = await rt.getEvalFeedback("s1");
    expect(archivedView.items[0]?.sourceStatus).toBe("available");
    expect(isFeedbackEvidenceAvailable(archivedView.items[0]!)).toBe(true);
    await rt.deleteArchivedSession("s1");
    const deletedView = await rt.getEvalFeedback("s1");
    expect(deletedView.items[0]).toMatchObject({ rating: "unsolved", sourceStatus: "unavailable" });
    expect(deletedView.stats).toMatchObject({ unsolved: 1, pending: 1, total: 1, unavailable: 1 });
    expect(isFeedbackEvidenceAvailable(deletedView.items[0]!)).toBe(false);
    await expect(
      rt.putEvalFeedback("a1", { requestId: "r7", sessionId: "s1", expectedRevision: 5, rating: "useful" }),
    ).rejects.toThrow(/会话不存在/);
  });

  it("ingests explicit feedback into D02 discovery signals by revision and never breaks feedback on discovery storage failure", async () => {
    const rt = runtime!;
    await rt.createScenario({
      id: "pilot",
      name: "试点场景",
      policy: { mode: "observe", allowedSources: ["web"] },
    });
    writeSessionFile(home, workspace, "s5", { scenarioId: "pilot", runId: "run_p", source: "web" });
    const root = path.join(home, "evals", "discovery");
    const store = new DiscoveryStore({ rootDir: root });

    const unsolved = await rt.putEvalFeedback("a1", {
      requestId: "disc-1",
      sessionId: "s5",
      expectedRevision: 0,
      rating: "unsolved",
      reasonCode: "missing_evidence",
      note: "SECRET-NOTE-D02",
    });
    expect(unsolved.scenarioId).toBe("pilot");
    let signals = store.listSignals();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      kind: "feedback",
      scenarioId: "pilot",
      workspaceId: expect.stringMatching(/^w_/),
      sessionId: "s5",
      runId: "run_p",
      entryId: "a1",
      category: "feedback:missing_evidence",
      objectKey: null,
      active: true,
      revision: 1,
    });
    const issues = store.listIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ status: "open", uniqueRuns: 1, category: "feedback:missing_evidence" });

    // Revoke/change votes update the same signal by revision; useful/clear are inactive and add no signal.
    const cleared = await rt.putEvalFeedback("a1", {
      requestId: "disc-2",
      sessionId: "s5",
      expectedRevision: 1,
      rating: "clear",
    });
    expect(cleared.revision).toBe(2);
    await rt.putEvalFeedback("a1", {
      requestId: "disc-3",
      sessionId: "s5",
      expectedRevision: 2,
      rating: "useful",
    });
    signals = store.listSignals();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ active: false, revision: 3 });

    // Scenarios with discovery disabled record feedback but create no discovery signals.
    await rt.putEvalFeedback("a1", {
      requestId: "disc-disabled",
      sessionId: "s1",
      expectedRevision: 0,
      rating: "unsolved",
      reasonCode: "other",
    });
    expect(store.listSignals()).toHaveLength(1);

    for (const dir of ["signals", "issues"]) {
      const full = path.join(root, dir);
      for (const file of readdirSync(full)) {
        if (!file.endsWith(".json")) continue;
        const raw = readFileSync(path.join(full, file), "utf8");
        expect(raw).not.toContain("SECRET-NOTE-D02");
        expect(raw).not.toContain("SECRET-ANSWER-TEXT");
      }
    }

    // Corrupt discovery record: feedback still succeeds, discovery fails closed, only a sanitized counter is written.
    const corrupt = path.join(root, "signals", "sig_corrupt.json");
    writeFileSync(corrupt, "{broken", "utf8");
    const again = await rt.putEvalFeedback("a1", {
      requestId: "disc-4",
      sessionId: "s5",
      expectedRevision: 3,
      rating: "unsolved",
      reasonCode: "fact_wrong",
    });
    expect(again.revision).toBe(4);
    expect(readFileSync(corrupt, "utf8")).toBe("{broken");
    expect(store.listErrors()).toMatchObject({ schemaVersion: 1, counts: { ingest_feedback: 1 } });
    const rawErrors = readFileSync(path.join(root, "errors.json"), "utf8");
    expect(rawErrors).not.toContain("SECRET");
    expect(rawErrors).not.toContain(corrupt);
  });

  it("rejects malformed input and does not call models while submitting or reading feedback", async () => {
    const rt = runtime!;
    await expect(
      rt.putEvalFeedback("a1", {
        requestId: "bad-note",
        sessionId: "s1",
        expectedRevision: 0,
        rating: "unsolved",
        reasonCode: "other",
        note: "x".repeat(501),
      }),
    ).rejects.toThrow(RuntimeError);
    await expect(
      rt.putEvalFeedback("a1", {
        requestId: "bad-reason",
        sessionId: "s1",
        expectedRevision: 0,
        rating: "useful",
        reasonCode: "other",
      }),
    ).rejects.toThrow(RuntimeError);
    const view = await rt.putEvalFeedback("a1", {
      requestId: "scenario-off",
      sessionId: "s1",
      expectedRevision: 0,
      rating: "useful",
    });
    expect(view.scenarioId).toBe("crm");
    expect((await rt.getEvalFeedback("s1")).stats.useful).toBe(1);
    // No evals/runs or jobs were created by feedback reads/writes.
    expect(existsSync(path.join(home, "evals", "runs")) ? readdirSync(path.join(home, "evals", "runs")) : []).toEqual([]);
    expect(existsSync(path.join(home, "evals", "jobs")) ? readdirSync(path.join(home, "evals", "jobs")) : []).toEqual([]);
  });
});
