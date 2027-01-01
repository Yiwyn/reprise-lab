import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import {
  DiscoveryStore,
  workspaceIdFor,
  type AgentService,
} from "@reprise-lab/runtime";

const ADMIN = "test-admin-token-0123456789abcdef";
const NORMAL = "test-normal-token-0123456789abcdef";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
});

interface Env {
  tmp: string;
  agentHome: string;
  workspace: string;
  built: BuiltApp;
  runtime: AgentService;
  scenarioId: string;
  workspaceId: string;
}

async function startEnv(): Promise<Env> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-d04-server-"));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    path.join(agentHome, "agent", "models.json"),
    JSON.stringify({
      providers: {
        mockllm: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          apiKey: "mock-key",
          models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }, null, 2),
  );
  writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  const built = await buildApp({
    runtimeOptions: { agentHome, workspace, defaultModel: "mockllm/mock-1" },
    agentAdminToken: ADMIN,
    agentToken: NORMAL,
    logger: false,
  });
  await built.app.ready();
  const env: Env = {
    tmp,
    agentHome,
    workspace,
    built,
    runtime: built.runtime,
    scenarioId: "inbox",
    workspaceId: workspaceIdFor(workspace),
  };
  cleanups.push(async () => {
    await built.app.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  });
  await inject(built, "POST", "/api/scenarios", {
    id: env.scenarioId,
    name: "线索箱场景",
    model: "mockllm/mock-1",
    policy: { mode: "observe", allowedSources: ["web", "api"], maxStartsPerUtcDay: 3 },
  });
  return env;
}

async function inject(
  built: BuiltApp,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: unknown,
  token: string | null = ADMIN,
): Promise<{ status: number; json: any }> {
  const res = await built.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
  let json: any = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    // non-json
  }
  return { status: res.statusCode, json };
}

function writeSessionFixture(agentHome: string, workspace: string, id: string, assistantEntryIds: string[]): void {
  const dir = path.join(agentHome, "sessions");
  mkdirSync(dir, { recursive: true });
  const base = 1_767_000_000_000;
  const ts = (ms: number) => new Date(ms).toISOString();
  const lines: unknown[] = [
    { type: "session", version: 3, id, timestamp: ts(base), cwd: path.resolve(workspace) },
    {
      type: "custom",
      id: "c0",
      parentId: null,
      timestamp: ts(base),
      customType: "reprise-lab.scenario",
      data: { scenarioId: "inbox" },
    },
    {
      type: "custom",
      id: "csrc",
      parentId: "c0",
      timestamp: ts(base),
      customType: "reprise-lab.session_source",
      data: { source: "web" },
    },
    { type: "message", id: "u1", parentId: "csrc", timestamp: ts(base + 1), message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: base + 1 } },
  ];
  let parent = "u1";
  let index = 0;
  for (const entryId of assistantEntryIds) {
    index += 1;
    lines.push({
      type: "message",
      id: entryId,
      parentId: parent,
      timestamp: ts(base + 1 + index),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "SECRET-ANSWER-TEXT" }],
        stopReason: "stop",
        timestamp: base + 1 + index,
      },
    });
    parent = entryId;
  }
  const file = path.join(dir, `${ts(base).replace(/[:.]/g, "-")}_${id}.jsonl`);
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

function seedIssue(
  env: Env,
  options: {
    id: string;
    status?: "open" | "linked" | "dismissed" | "resolved";
    signals: Array<{
      id: string;
      sessionId: string;
      runId: string;
      entryId: string | null;
      active?: boolean;
      sourceAvailable?: boolean;
      kind?: "correction" | "feedback" | "tool_failures";
    }>;
    primarySignalId?: string | null;
    audit?: Array<{ at: number; actor: "system" | "user"; action: string; detail?: string }>;
  },
): void {
  const store = new DiscoveryStore({ rootDir: path.join(env.agentHome, "evals", "discovery") });
  const now = 1_767_000_000_000;
  for (const signal of options.signals) {
    const available = signal.sourceAvailable !== false;
    const entryId = signal.entryId;
    store.saveSignal({
      schemaVersion: 1,
      id: signal.id,
      workspaceId: env.workspaceId,
      scenarioId: env.scenarioId,
      sessionId: signal.sessionId,
      runId: signal.runId,
      entryId,
      kind: signal.kind ?? "correction",
      evidenceId: `ev-${signal.id}`,
      category: "correction:fact",
      objectKey: "A-1",
      summary: `静态摘要 ${signal.id}`,
      active: signal.active !== false,
      sourceAvailable: available,
      observedAt: now,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      issueId: options.id,
    });
  }
  const refs = options.signals.map((signal) => ({
    signalId: signal.id,
    sessionId: signal.sessionId,
    runId: signal.runId,
    entryId: signal.entryId,
    kind: signal.kind ?? ("correction" as const),
    evidenceId: `ev-${signal.id}`,
    observedAt: now,
    sourceStatus: signal.sourceAvailable !== false ? ("available" as const) : ("unavailable" as const),
  }));
  const primaryId = options.primarySignalId === undefined ? options.signals[0]?.id ?? null : options.primarySignalId;
  const primarySignal = options.signals.find((signal) => signal.id === primaryId);
  store.saveIssue({
    schemaVersion: 1,
    id: options.id,
    workspaceId: env.workspaceId,
    scenarioId: env.scenarioId,
    category: "correction:fact",
    objectKey: "A-1",
    status: options.status ?? "open",
    firstSeen: now,
    lastSeen: now,
    uniqueRuns: new Set(options.signals.map((signal) => `${signal.sessionId}\0${signal.runId}`)).size,
    sourceRefs: refs,
    primarySource: primaryId && primarySignal
      ? { signalId: primaryId, sessionId: primarySignal.sessionId, runId: primarySignal.runId, entryId: primarySignal.entryId }
      : null,
    confidenceReason: "≥2 独立运行",
    suggestedAction: "create_draft",
    cycleId: null,
    generation: 0,
    audit: options.audit ?? [],
    createdAt: now,
    updatedAt: now,
    revision: 1,
  });
}

describe("D04 issue inbox HTTP", () => {
  it("paginates deterministically, exposes sanitized detail and blocks evidence-unavailable actions", async () => {
    const env = await startEnv();
    writeSessionFixture(env.agentHome, env.workspace, "s1", ["a1", "a2"]);
    seedIssue(env, {
      id: "iss_i1",
      signals: [
        { id: "sig_i1_a", sessionId: "s1", runId: "run_1", entryId: "a1" },
        { id: "sig_i1_b", sessionId: "s1", runId: "run_2", entryId: "a2" },
      ],
    });
    seedIssue(env, {
      id: "iss_i2",
      signals: [{ id: "sig_i2_a", sessionId: "s-gone", runId: "run_x", entryId: "b1", sourceAvailable: false }],
    });
    seedIssue(env, {
      id: "iss_i3",
      signals: [{ id: "sig_i3_a", sessionId: "s1", runId: "run_3", entryId: "a1" }],
    });

    const page1 = await inject(env.built, "GET", "/api/evals/issues?status=open&limit=2");
    expect(page1.status).toBe(200);
    expect(page1.json.items).toHaveLength(2);
    expect(typeof page1.json.nextCursor).toBe("string");
    const page2 = await inject(env.built, "GET", `/api/evals/issues?status=open&limit=2&cursor=${encodeURIComponent(page1.json.nextCursor)}`);
    expect(page2.status).toBe(200);
    expect(page2.json.items).toHaveLength(1);
    expect(page2.json.nextCursor).toBeNull();
    const allItems = [...page1.json.items, ...page2.json.items];
    const allIds = allItems.map((item: any) => item.id);
    expect(new Set(allIds).size).toBe(3);
    expect(Object.fromEntries(allItems.map((item: any) => [item.id, item.evidenceAvailable]))).toEqual({
      iss_i1: true,
      iss_i2: false,
      iss_i3: true,
    });
    expect((await inject(env.built, "GET", "/api/evals/issues?status=bogus")).status).toBe(400);
    expect((await inject(env.built, "GET", "/api/evals/issues?cursor=not-a-cursor")).status).toBe(400);
    expect((await inject(env.built, "GET", "/api/evals/issues/iss_missing")).status).toBe(404);
    expect((await inject(env.built, "GET", "/api/evals/issues", undefined, NORMAL)).status).toBe(403);

    const detail = await inject(env.built, "GET", "/api/evals/issues/iss_i1");
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({ evidenceAvailable: true, primarySignalId: "sig_i1_a" });
    expect(detail.json.signals).toHaveLength(2);
    expect(detail.json.cycle).toBeNull();
    expect(JSON.stringify(detail.json)).not.toContain("SECRET-ANSWER-TEXT");

    const unavailable = await inject(env.built, "GET", "/api/evals/issues/iss_i2");
    expect(unavailable.status).toBe(200);
    expect(unavailable.json.evidenceAvailable).toBe(false);
    const acceptBlocked = await inject(env.built, "POST", "/api/evals/issues/iss_i2/accept", {
      requestId: "req-blocked",
      expectedRevision: 1,
    });
    expect(acceptBlocked.status).toBe(409);
    // Dismiss/reopen remain available even when the source cannot be opened.
    const dismissed = await inject(env.built, "POST", "/api/evals/issues/iss_i2/dismiss", {
      requestId: "req-dismiss-i2",
      expectedRevision: 1,
      reason: "来源不可用误报",
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.json.status).toBe("dismissed");
    const reopened = await inject(env.built, "POST", "/api/evals/issues/iss_i2/reopen", {
      requestId: "req-reopen-i2",
      expectedRevision: 2,
    });
    expect(reopened.status).toBe(200);
    expect(reopened.json.status).toBe("open");
  });

  it("accepts to draft idempotently, links existing cycles, merges and splits with audit records", async () => {
    const env = await startEnv();
    writeSessionFixture(env.agentHome, env.workspace, "s1", ["a1", "a2"]);
    seedIssue(env, {
      id: "iss_i1",
      signals: [
        { id: "sig_i1_a", sessionId: "s1", runId: "run_1", entryId: "a1" },
        { id: "sig_i1_b", sessionId: "s1", runId: "run_2", entryId: "a2" },
      ],
    });
    seedIssue(env, {
      id: "iss_i3",
      signals: [{ id: "sig_i3_a", sessionId: "s1", runId: "run_3", entryId: "a1" }],
    });
    seedIssue(env, {
      id: "iss_i5",
      signals: [{ id: "sig_i5_a", sessionId: "s1", runId: "run_5", entryId: "a2" }],
    });
    seedIssue(env, {
      id: "iss_i6",
      signals: [
        { id: "sig_i6_a", sessionId: "s1", runId: "run_6", entryId: "a1" },
        { id: "sig_i6_b", sessionId: "s1", runId: "run_7", entryId: "a2" },
      ],
    });

    const acceptBody = { requestId: "req-accept-1", expectedRevision: 1 };
    const accepted = await inject(env.built, "POST", "/api/evals/issues/iss_i1/accept", acceptBody);
    expect(accepted.status).toBe(200);
    expect(accepted.json.created).toBe(true);
    expect(accepted.json.issue.status).toBe("linked");
    expect(accepted.json.link).toMatchObject({ trigger: "manual", status: "linked" });
    expect(accepted.json.cycle.status).toBe("draft");
    const cycleId = accepted.json.cycle.id as string;
    // Replaying the same request returns the exact same result and creates no second cycle.
    const replay = await inject(env.built, "POST", "/api/evals/issues/iss_i1/accept", acceptBody);
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual(accepted.json);
    // Same requestId with a different payload conflicts.
    const conflict = await inject(env.built, "POST", "/api/evals/issues/iss_i1/accept", {
      requestId: "req-accept-1",
      expectedRevision: 1,
      primarySignalId: "sig_i1_b",
    });
    expect(conflict.status).toBe(409);
    // Stale expectedRevision for a new requestId conflicts.
    const stale = await inject(env.built, "POST", "/api/evals/issues/iss_i1/dismiss", {
      requestId: "req-stale",
      expectedRevision: 1,
    });
    expect(stale.status).toBe(409);
    const automation = await inject(env.built, "GET", `/api/evals/cycles/${cycleId}/automation`);
    expect(automation.status).toBe(200);
    expect(automation.json.attempt).toBeNull();

    // Merge open issues with a second confirmation record (audit entries on both sides).
    const merged = await inject(env.built, "POST", "/api/evals/issues/iss_i3/merge", {
      requestId: "req-merge-1",
      expectedRevision: 1,
      otherIssueId: "iss_i5",
      reason: "同对象重复线索",
    });
    expect(merged.status).toBe(200);
    expect(merged.json.issue.audit.some((entry: any) => entry.action === "merged_from")).toBe(true);
    expect(merged.json.absorbed).toMatchObject({ id: "iss_i5", status: "resolved" });
    expect(merged.json.absorbed.audit.some((entry: any) => entry.action === "merged_into")).toBe(true);
    const crossScene = await inject(env.built, "POST", "/api/evals/issues/iss_i3/merge", {
      requestId: "req-merge-self",
      expectedRevision: 2,
      otherIssueId: "iss_i3",
    });
    expect(crossScene.status).toBe(400);

    // Link an open issue to an existing cycle in the same scenario.
    const linked = await inject(env.built, "POST", "/api/evals/issues/iss_i3/link", {
      requestId: "req-link-1",
      expectedRevision: 2,
      cycleId,
    });
    expect(linked.status).toBe(200);
    expect(linked.json.issue).toMatchObject({ status: "linked", cycleId });
    expect(linked.json.link).toMatchObject({ trigger: "manual", status: "linked", cycleId });
    expect(linked.json.issue.audit.some((entry: any) => entry.action === "linked_existing")).toBe(true);
    const linkReplay = await inject(env.built, "POST", "/api/evals/issues/iss_i3/link", {
      requestId: "req-link-1",
      expectedRevision: 2,
      cycleId,
    });
    expect(linkReplay.json).toEqual(linked.json);

    // Split selected signals out of an open issue; both sides carry audit records and the new issue is open.
    const split = await inject(env.built, "POST", "/api/evals/issues/iss_i6/split", {
      requestId: "req-split-1",
      expectedRevision: 1,
      signalIds: ["sig_i6_b"],
      reason: "不同业务对象",
    });
    expect(split.status).toBe(200);
    expect(split.json.created.status).toBe("open");
    expect(split.json.created.audit.some((entry: any) => entry.action === "split_created")).toBe(true);
    expect(split.json.issue.audit.some((entry: any) => entry.action === "split_out")).toBe(true);
    const splitReplay = await inject(env.built, "POST", "/api/evals/issues/iss_i6/split", {
      requestId: "req-split-1",
      expectedRevision: 1,
      signalIds: ["sig_i6_b"],
      reason: "不同业务对象",
    });
    expect(splitReplay.json).toEqual(split.json);
    // Request records persisted on disk and survive a fresh store read.
    const detail = await inject(env.built, "GET", `/api/evals/issues/${split.json.created.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.signals).toHaveLength(1);
  });
});
