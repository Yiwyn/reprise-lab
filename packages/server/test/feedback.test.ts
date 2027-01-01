import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import type { AgentService } from "@reprise-lab/runtime";
// @ts-ignore - plain ESM helper shared with e2e (local synthetic HTTP mock only)
import { startMockLLM } from "../../../e2e/mock-llm.mjs";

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
}

async function startEnv(seed: (env: Env) => Promise<void> | void = () => undefined): Promise<Env> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-d01-server-"));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(agentHome, "agent", "models.json"), JSON.stringify({ providers: { mockllm: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "mock-key", models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }] } } }, null, 2));
  writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  const built = await buildApp({
    runtimeOptions: { agentHome, workspace, defaultModel: "mockllm/mock-1" },
    agentAdminToken: ADMIN,
    agentToken: NORMAL,
    logger: false,
  });
  await built.app.ready();
  const env: Env = { tmp, agentHome, workspace, built, runtime: built.runtime };
  cleanups.push(async () => {
    await built.app.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  });
  await seed(env);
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

function writeSessionFixture(
  agentHome: string,
  workspace: string,
  id: string,
  options: { scenarioId?: string | null; entryId?: string; text?: string; mapped?: boolean; runId?: string } = {},
): void {
  const dir = path.join(agentHome, "sessions");
  mkdirSync(dir, { recursive: true });
  const base = 1_767_000_000_000;
  const ts = (ms: number) => new Date(ms).toISOString();
  const entryId = options.entryId ?? "a1";
  const lines: unknown[] = [
    { type: "session", version: 3, id, timestamp: ts(base), cwd: path.resolve(workspace) },
  ];
  let parent: string | null = null;
  if (options.scenarioId !== null) {
    lines.push({
      type: "custom",
      id: "c0",
      parentId: null,
      timestamp: ts(base),
      customType: "reprise-lab.scenario",
      data: { scenarioId: options.scenarioId ?? "crm" },
    });
    parent = "c0";
  }
  lines.push({
    type: "message",
    id: "u1",
    parentId: parent,
    timestamp: ts(base + 1),
    message: { role: "user", content: [{ type: "text", text: "问题" }], timestamp: base + 1 },
  });
  lines.push({
    type: "message",
    id: entryId,
    parentId: "u1",
    timestamp: ts(base + 2),
    message: {
      role: "assistant",
      content: [{ type: "text", text: options.text ?? "SECRET-ANSWER-TEXT" }],
      stopReason: "stop",
      timestamp: base + 2,
    },
  });
  if (options.mapped !== false) {
    lines.push({
      type: "custom",
      id: "map1",
      parentId: entryId,
      timestamp: ts(base + 3),
      customType: "reprise-lab.run_entry",
      data: { runId: options.runId ?? "run_1", entryId },
    });
  }
  const file = path.join(dir, `${ts(base).replace(/[:.]/g, "-")}_${id}.jsonl`);
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

function wsClient(url: string) {
  const events: any[] = [];
  const waiters: Array<{ pred: (event: any) => boolean; resolve: (event: any) => void }> = [];
  const socket = new WebSocket(url);
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("ws error")));
  });
  socket.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data));
    if (frame.type !== "event") return;
    events.push(frame.event);
    for (const waiter of [...waiters]) {
      if (waiter.pred(frame.event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(frame.event);
      }
    }
  });
  return {
    opened,
    events,
    send(frame: unknown) {
      socket.send(JSON.stringify(frame));
    },
    waitEvent(pred: (event: any) => boolean, timeoutMs = 8000, from = 0): Promise<any> {
      const found = events.slice(from).find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { pred, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) {
            waiters.splice(idx, 1);
            reject(new Error("ws event timeout"));
          }
        }, timeoutMs);
      });
    },
    nextSeq: () => events.length,
    close() {
      try {
        socket.close();
      } catch {
        // ignore
      }
    },
  };
}

describe("D01 feedback HTTP routes", () => {
  it("enforces auth/ownership/validation and supports idempotent vote/change/withdraw, isolation and source invalidation", async () => {
    const env = await startEnv(async ({ runtime, agentHome, workspace }) => {
      await runtime.createScenario({ id: "crm", name: "CRM 助手", discoveryEnabled: false });
      writeSessionFixture(agentHome, workspace, "s1");
      writeSessionFixture(agentHome, workspace, "s2");
      writeSessionFixture(agentHome, workspace, "s3", { mapped: false });
    });
    const { built } = env;
    const base = "/api/evals/feedback";

    expect((await inject(built, "GET", `${base}?sessionId=s1`, undefined, null)).status).toBe(401);
    expect((await inject(built, "GET", `${base}?sessionId=s1`, undefined, NORMAL)).status).toBe(403);
    expect((await inject(built, "PUT", `${base}/a1`, { requestId: "x", sessionId: "s1", expectedRevision: 0, rating: "useful" }, NORMAL)).status).toBe(403);
    expect((await inject(built, "GET", `${base}/export`, undefined, null)).status).toBe(401);

    expect((await inject(built, "GET", base)).status).toBe(400);
    expect((await inject(built, "GET", `${base}?sessionId=missing`)).status).toBe(404);
    const empty = await inject(built, "GET", `${base}?sessionId=s1`);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({
      sessionId: "s1",
      items: [],
      stats: { useful: 0, unsolved: 0, pending: 0, total: 0, unavailable: 0 },
    });

    const validBody = {
      requestId: "http-r1",
      sessionId: "s1",
      expectedRevision: 0,
      rating: "useful",
    };
    expect((await inject(built, "PUT", `${base}/a1`, { sessionId: "s1", expectedRevision: 0, rating: "useful" })).status).toBe(400);
    expect((await inject(built, "PUT", `${base}/a1`, { ...validBody, rating: "unsolved", reasonCode: "other", note: "x".repeat(501) })).status).toBe(400);
    expect((await inject(built, "PUT", `${base}/a1`, { ...validBody, reasonCode: "other" })).status).toBe(400);
    expect((await inject(built, "PUT", `${base}/a1`, { ...validBody, rating: "clear", note: "x" })).status).toBe(400);
    expect((await inject(built, "PUT", `${base}/a1`, { ...validBody, sessionId: "missing" })).status).toBe(404);
    expect((await inject(built, "PUT", `${base}/missing`, validBody)).status).toBe(404);
    expect((await inject(built, "PUT", `${base}/u1`, validBody)).status).toBe(404);
    const legacy = await inject(built, "PUT", `${base}/a1`, { ...validBody, sessionId: "s3" });
    expect(legacy.status).toBe(409);
    expect(legacy.json.code).toBe("INVALID_STATE");
    expect(legacy.json.message).toContain("稳定运行引用");

    const useful = await inject(built, "PUT", `${base}/a1`, validBody);
    expect(useful.status).toBe(200);
    expect(useful.json).toMatchObject({
      scenarioId: "crm",
      sessionId: "s1",
      entryId: "a1",
      runId: "run_1",
      rating: "useful",
      revision: 1,
      sourceStatus: "available",
    });
    expect(JSON.stringify(useful.json)).not.toContain("SECRET-ANSWER-TEXT");
    const replay = await inject(built, "PUT", `${base}/a1`, validBody);
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual(useful.json);
    const conflictRequest = await inject(built, "PUT", `${base}/a1`, { ...validBody, rating: "unsolved", reasonCode: "other" });
    expect(conflictRequest.status).toBe(409);
    expect(conflictRequest.json.code).toBe("INVALID_STATE");
    expect(conflictRequest.json.message).toContain("requestId");
    const stale = await inject(built, "PUT", `${base}/a1`, { ...validBody, requestId: "http-r2" });
    expect(stale.status).toBe(409);
    expect(stale.json.message).toContain("修订冲突");

    const otherSession = await inject(built, "PUT", `${base}/a1`, { ...validBody, sessionId: "s2" });
    expect(otherSession.status).toBe(200);
    expect(otherSession.json.feedbackId).not.toBe(useful.json.feedbackId);
    expect(otherSession.json.revision).toBe(1);

    const unsolved = await inject(built, "PUT", `${base}/a1`, {
      requestId: "http-r3",
      sessionId: "s1",
      expectedRevision: 1,
      rating: "unsolved",
      reasonCode: "missing_evidence",
      note: "需要日志证据",
    });
    expect(unsolved.status).toBe(200);
    expect(unsolved.json).toMatchObject({ rating: "unsolved", reasonCode: "missing_evidence", note: "需要日志证据", revision: 2 });
    const sessionView = await inject(built, "GET", `${base}?sessionId=s1`);
    expect(sessionView.status).toBe(200);
    expect(sessionView.json.stats).toEqual({ useful: 0, unsolved: 1, pending: 1, total: 1, unavailable: 0 });
    expect(sessionView.json.items).toHaveLength(1);

    const exported = await inject(built, "GET", `${base}/export`);
    expect(exported.status).toBe(200);
    expect(exported.json.totals).toMatchObject({ useful: 1, unsolved: 1, pending: 1, total: 2, unavailable: 0 });
    expect(exported.json.byReason).toEqual([{ reasonCode: "missing_evidence", count: 1 }]);
    expect(exported.json.retentionDays).toBe(30);
    const exportRaw = JSON.stringify(exported.json);
    expect(exportRaw).not.toContain("需要日志证据");
    expect(exportRaw).not.toContain("SECRET-ANSWER-TEXT");
    expect(exportRaw).not.toContain("s1");
    expect(exportRaw).not.toContain("a1");

    const cleared = await inject(built, "PUT", `${base}/a1`, {
      requestId: "http-r4",
      sessionId: "s1",
      expectedRevision: 2,
      rating: "clear",
    });
    expect(cleared.status).toBe(200);
    expect(cleared.json).toMatchObject({ rating: null, revision: 3, sourceStatus: "available" });
    expect(cleared.json.note).toBeUndefined();
    expect(cleared.json.reasonCode).toBeUndefined();
    const afterClear = await inject(built, "GET", `${base}?sessionId=s1`);
    expect(afterClear.json.stats).toEqual({ useful: 0, unsolved: 0, pending: 0, total: 0, unavailable: 0 });
    expect(afterClear.json.items.find((item: any) => item.entryId === "a1")?.revision).toBe(3);

    const activeAgain = await inject(built, "PUT", `${base}/a1`, {
      requestId: "http-r5",
      sessionId: "s1",
      expectedRevision: 3,
      rating: "useful",
    });
    expect(activeAgain.status).toBe(200);
    // Archive keeps restorable source available; permanent deletion invalidates evidence.
    expect((await inject(built, "DELETE", "/api/sessions/s1")).status).toBe(200);
    expect((await inject(built, "GET", `${base}?sessionId=s1`)).json.items[0].sourceStatus).toBe("available");
    expect((await inject(built, "DELETE", "/api/sessions/archived/s1")).status).toBe(200);
    const unavailable = await inject(built, "GET", `${base}?sessionId=s1`);
    expect(unavailable.status).toBe(200);
    expect(unavailable.json.items[0]).toMatchObject({ rating: "useful", sourceStatus: "unavailable" });
    expect(unavailable.json.stats).toMatchObject({ useful: 1, total: 1, unavailable: 1 });
    const blocked = await inject(built, "PUT", `${base}/a1`, {
      requestId: "http-r6",
      sessionId: "s1",
      expectedRevision: 4,
      rating: "unsolved",
      reasonCode: "tool_failure",
    });
    expect(blocked.status).toBe(404);
  });

  it("maps live chat replies to stable runIds, re-checks discovery authorization at run end and keeps chat alive when feedback storage fails", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-d01-live-"));
    const agentHome = path.join(tmp, "agent-home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(agentHome, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    // @ts-ignore - plain ESM helper
    const mock = await startMockLLM();
    writeFileSync(path.join(agentHome, "agent", "models.json"), JSON.stringify({
      providers: { mockllm: { baseUrl: mock.baseUrl, api: "openai-completions", apiKey: "mock-key", models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }] } },
    }, null, 2));
    writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
    const built = await buildApp({
      runtimeOptions: { agentHome, workspace, defaultModel: "mockllm/mock-1" },
      agentAdminToken: ADMIN,
      agentToken: NORMAL,
      logger: false,
    });
    cleanups.push(async () => {
      await built.app.close().catch(() => undefined);
      await mock.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    });
    await built.app.listen({ port: 0, host: "127.0.0.1" });
    const address = built.app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const http = async (method: string, url: string, payload?: unknown) => {
      const res = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN}`, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      let json: any = null;
      try {
        json = await res.json();
      } catch {
        // ignore
      }
      return { status: res.status, json };
    };

    const scenario = await http("POST", "/api/scenarios", {
      id: "fb-live",
      name: "反馈实时场景",
      model: "mockllm/mock-1",
      discoveryEnabled: true,
    });
    expect(scenario.status).toBe(200);
    const session = await http("POST", "/api/sessions", { scenarioId: "fb-live" });
    expect(session.status).toBe(200);
    const sessionId = session.json.id as string;
    const ws = wsClient(`ws://127.0.0.1:${port}/ws?token=${ADMIN}`);
    await ws.opened;
    ws.send({ id: "c1", type: "session.subscribe", sessionId, afterSeq: 0 });
    let seq = ws.nextSeq();
    ws.send({ id: "c2", type: "session.command", sessionId, command: { type: "prompt", text: "不对 CALL_BASH please" } });
    const permission = await ws.waitEvent((e) => e.type === "permission.requested", 8000, seq);
    // Disable discovery while the run is in flight: end-of-run authorization re-check must stop auto discovery.
    const scenarioUpdate = await http("PUT", "/api/scenarios/fb-live", {
      id: "fb-live",
      name: "反馈实时场景",
      model: "mockllm/mock-1",
      discoveryEnabled: false,
    });
    expect(scenarioUpdate.status).toBe(200);
    seq = ws.nextSeq();
    ws.send({
      id: "c3",
      type: "session.command",
      sessionId,
      command: { type: "permission.respond", requestId: permission.payload.requestId, decision: "allow" },
    });
    const completed = await ws.waitEvent((e) => e.type === "run.completed", 10000, seq);
    expect(completed.payload.stopReason).toBe("completed");
    expect(completed.payload.runId).toBe("run_1");
    expect(typeof completed.payload.replyEntryId).toBe("string");
    const cycles = await http("GET", "/api/evals/cycles");
    expect(cycles.status).toBe(200);
    expect((cycles.json as any[]).filter((cycle) => cycle.scenarioId === "fb-live")).toHaveLength(0);

    const snapshot = await http("GET", `/api/sessions/${sessionId}`);
    expect(snapshot.status).toBe(200);
    const assistants = (snapshot.json.entries as any[]).filter(
      (entry) => entry.author === "assistant" && entry.blocks?.some((b: any) => b.type === "text"),
    );
    const reply = assistants[assistants.length - 1];
    expect(reply.id).toBe(completed.payload.replyEntryId);
    expect(reply.runId).toBe("run_1");

    // Simulate a feedback storage failure: chat already completed; PUT reports a clear error, then retry succeeds.
    mkdirSync(path.join(agentHome, "evals"), { recursive: true });
    const blockingFile = path.join(agentHome, "evals", "feedback");
    writeFileSync(blockingFile, "blocked", "utf8");
    const beforeRequests = mock.requests.length;
    const failedPut = await http("PUT", `/api/evals/feedback/${reply.id}`, {
      requestId: "live-retry-1",
      sessionId,
      expectedRevision: 0,
      rating: "useful",
    });
    expect(failedPut.status).toBe(500);
    expect(failedPut.json.code).toBe("INTERNAL");
    expect(failedPut.json.message).toContain("保存反馈失败");
    rmSync(blockingFile, { force: true });
    const retried = await http("PUT", `/api/evals/feedback/${reply.id}`, {
      requestId: "live-retry-1",
      sessionId,
      expectedRevision: 0,
      rating: "useful",
    });
    expect(retried.status).toBe(200);
    expect(retried.json).toMatchObject({
      scenarioId: "fb-live",
      sessionId,
      entryId: reply.id,
      runId: "run_1",
      rating: "useful",
      revision: 1,
      sourceStatus: "available",
    });
    // Scenario is closed for auto discovery, yet explicit feedback was accepted without model calls.
    expect(mock.requests.length).toBe(beforeRequests);
    ws.close();
    // Reconnecting/subscribing again must not create or mutate feedback automatically.
    const wsReconnect = wsClient(`ws://127.0.0.1:${port}/ws?token=${ADMIN}`);
    await wsReconnect.opened;
    wsReconnect.send({ id: "c9", type: "session.subscribe", sessionId, afterSeq: 0 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    wsReconnect.close();
    const afterReconnect = await http("GET", `/api/evals/feedback?sessionId=${sessionId}`);
    expect(afterReconnect.status).toBe(200);
    expect(afterReconnect.json.items).toHaveLength(1);
    expect(afterReconnect.json.items[0]).toMatchObject({ revision: 1, rating: "useful" });
    expect(afterReconnect.json.stats.total).toBe(1);
  });

  it("continues run_N numbering after restart while earlier feedback sources stay verifiable", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-d01-restart-"));
    const agentHome = path.join(tmp, "agent-home");
    const workspace = path.join(tmp, "workspace");
    mkdirSync(path.join(agentHome, "agent"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    // @ts-ignore - plain ESM helper
    const mock = await startMockLLM();
    writeFileSync(path.join(agentHome, "agent", "models.json"), JSON.stringify({
      providers: { mockllm: { baseUrl: mock.baseUrl, api: "openai-completions", apiKey: "mock-key", models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }] } },
    }, null, 2));
    writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
    const apps: BuiltApp[] = [];
    cleanups.push(async () => {
      for (const app of apps) await app.app.close().catch(() => undefined);
      await mock.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    });
    const buildAndListen = async () => {
      const built = await buildApp({
        runtimeOptions: { agentHome, workspace, defaultModel: "mockllm/mock-1" },
        agentAdminToken: ADMIN,
        agentToken: NORMAL,
        logger: false,
      });
      apps.push(built);
      await built.app.listen({ port: 0, host: "127.0.0.1" });
      const address = built.app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const http = async (method: string, url: string, payload?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${url}`, {
          method,
          headers: { authorization: `Bearer ${ADMIN}`, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
          ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        });
        let json: any = null;
        try {
          json = await res.json();
        } catch {
          // ignore
        }
        return { status: res.status, json };
      };
      return { built, port, http };
    };

    const first = await buildAndListen();
    expect((await first.http("POST", "/api/scenarios", { id: "fb-restart", name: "重启场景", model: "mockllm/mock-1", discoveryEnabled: false })).status).toBe(200);
    const sessionId = (await first.http("POST", "/api/sessions", { scenarioId: "fb-restart" })).json.id as string;
    const ws1 = wsClient(`ws://127.0.0.1:${first.port}/ws?token=${ADMIN}`);
    await ws1.opened;
    ws1.send({ id: "c1", type: "session.subscribe", sessionId, afterSeq: 0 });
    ws1.send({ id: "c2", type: "session.command", sessionId, command: { type: "prompt", text: "重启前的问题" } });
    const done1 = await ws1.waitEvent((e) => e.type === "run.completed", 8000);
    expect(done1.payload.runId).toBe("run_1");
    const snap1 = await first.http("GET", `/api/sessions/${sessionId}`);
    const reply1 = (snap1.json.entries as any[]).filter((e) => e.author === "assistant" && e.blocks?.some((b: any) => b.type === "text")).at(-1);
    expect(reply1.runId).toBe("run_1");
    const fb1 = await first.http("PUT", `/api/evals/feedback/${reply1.id}`, {
      requestId: "restart-fb-1",
      sessionId,
      expectedRevision: 0,
      rating: "useful",
    });
    expect(fb1.status).toBe(200);
    ws1.close();
    await first.built.app.close();

    const second = await buildAndListen();
    const before = await second.http("GET", `/api/evals/feedback?sessionId=${sessionId}`);
    expect(before.status).toBe(200);
    expect(before.json.items[0]).toMatchObject({ entryId: reply1.id, runId: "run_1", sourceStatus: "available" });
    const ws2 = wsClient(`ws://127.0.0.1:${second.port}/ws?token=${ADMIN}`);
    await ws2.opened;
    ws2.send({ id: "c3", type: "session.subscribe", sessionId, afterSeq: 0 });
    ws2.send({ id: "c4", type: "session.command", sessionId, command: { type: "prompt", text: "重启后的问题" } });
    const done2 = await ws2.waitEvent((e) => e.type === "run.completed", 8000);
    expect(done2.payload.runId).toBe("run_2");
    expect(done2.payload.replyEntryId).not.toBe(reply1.id);
    const snap2 = await second.http("GET", `/api/sessions/${sessionId}`);
    const runIds = (snap2.json.entries as any[]).filter((e) => e.runId).map((e) => e.runId).sort();
    expect(runIds).toEqual(["run_1", "run_2"]);
    const fb2 = await second.http("PUT", `/api/evals/feedback/${done2.payload.replyEntryId}`, {
      requestId: "restart-fb-2",
      sessionId,
      expectedRevision: 0,
      rating: "unsolved",
      reasonCode: "other",
    });
    expect(fb2.status).toBe(200);
    expect(fb2.json).toMatchObject({ runId: "run_2", revision: 1 });
    const after = await second.http("GET", `/api/evals/feedback?sessionId=${sessionId}`);
    expect(after.json.stats).toMatchObject({ useful: 1, unsolved: 1, total: 2, unavailable: 0 });
    ws2.close();
  });
});
