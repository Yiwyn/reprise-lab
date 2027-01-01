import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MemoryRecord } from "@reprise-lab/protocol";

// ---------------------------------------------------------------------------
// Local mock OpenAI-compatible server + temp kernel home for C02 request
// boundary tests (T21–T23). Everything binds 127.0.0.1 and uses temp dirs.
// ---------------------------------------------------------------------------

export interface CapturedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  payload: Record<string, unknown>;
  messages: Array<{ role: string; content: unknown }>;
  /** Flattened text of all message contents (system + user + assistant + tool). */
  text: string;
}

export type MockPlan =
  | { kind: "text"; text: string }
  | { kind: "tool_calls"; toolCalls: Array<{ name: string; args: Record<string, unknown> }>; text?: string }
  /** Hold the connection open without responding (for abort tests). */
  | { kind: "hold" };

export interface MockLlmServer {
  baseUrl: string;
  requests: CapturedRequest[];
  setPlanner(fn: (req: CapturedRequest) => MockPlan): void;
  waitForRequests(count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

export function requestText(messages: readonly { content?: unknown }[]): string {
  return messages.map((m) => messageText(m.content)).join("\n");
}

export async function startMockLlm(initialPlanner?: (req: CapturedRequest) => MockPlan): Promise<MockLlmServer> {
  const requests: CapturedRequest[] = [];
  let planner: (req: CapturedRequest) => MockPlan = initialPlanner ?? (() => ({ kind: "text", text: "MOCK-REPLY" }));
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  const sockets = new Set<import("node:net").Socket>();

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (requests.length >= waiters[i]!.count) {
        const w = waiters[i]!;
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url || !req.url.startsWith("/v1/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body) as Record<string, unknown>;
    } catch {
      res.writeHead(400);
      res.end("invalid json");
      return;
    }
    const messages = Array.isArray(payload.messages)
      ? (payload.messages as Array<{ role?: unknown; content?: unknown }>).map((m) => ({
          role: typeof m.role === "string" ? m.role : "",
          content: m.content,
        }))
      : [];
    const captured: CapturedRequest = {
      url: req.url,
      headers: req.headers,
      payload,
      messages,
      text: requestText(messages),
    };
    requests.push(captured);
    notify();
    const plan = planner(captured);
    if (plan.kind === "hold") return; // leave open until the client aborts / server closes

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const id = `chatcmpl-mock-${requests.length}`;
    const created = Math.floor(Date.now() / 1000);
    const model = typeof payload.model === "string" ? payload.model : "mock-1";
    const base = () => ({ id, object: "chat.completion.chunk", created, model });
    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    send({ ...base(), choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
    if (plan.kind === "tool_calls") {
      if (plan.text) send({ ...base(), choices: [{ index: 0, delta: { content: plan.text }, finish_reason: null }] });
      plan.toolCalls.forEach((call, index) => {
        send({
          ...base(),
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index,
                    id: `call_mock_${requests.length}_${index}`,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.args) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      });
      send({ ...base(), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      const text = plan.text;
      const half = Math.ceil(text.length / 2);
      for (const piece of [text.slice(0, half), text.slice(half)]) {
        if (piece) send({ ...base(), choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
      }
      send({ ...base(), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    send({ ...base(), choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
    res.write("data: [DONE]\n\n");
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    setPlanner(fn) {
      planner = fn;
    },
    waitForRequests(count, timeoutMs = 10_000) {
      if (requests.length >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${count} requests`)), timeoutMs);
        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    },
  };
}

export interface KernelHome {
  tmp: string;
  workspace: string;
  agentHome: string;
  modelsJson: string;
  cleanup: () => void;
}

/** Create an isolated workspace + agent home with a models.json pointing at the mock LLM. */
export function makeKernelHome(mockBaseUrl: string, modelEntry: Record<string, unknown> = {}): KernelHome {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m8-kernel-"));
  const workspace = path.join(tmp, "workspace");
  const agentHome = path.join(tmp, "agent-home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  const modelsJson = path.join(agentHome, "agent", "models.json");
  writeFileSync(
    modelsJson,
    JSON.stringify({
      providers: {
        mockllm: {
          baseUrl: `${mockBaseUrl}/v1`,
          api: "openai-completions",
          apiKey: "mock-key",
          models: [
            {
              id: "mock-1",
              name: "Mock 1",
              contextWindow: 32_000,
              maxTokens: 1_024,
              ...modelEntry,
            },
          ],
        },
      },
    }),
  );
  return {
    tmp,
    workspace,
    agentHome,
    modelsJson,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

/** Full MemoryRecord (protocol shape) for hook fakes. */
export function memoryRecord(id: string, title: string, content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    memorySchema: 1,
    id,
    workspaceId: "w_test",
    scope: "workspace",
    scenarioId: null,
    scenarioGeneration: null,
    revision: 1,
    title,
    tags: [],
    source: "user",
    sourceSessionId: null,
    kind: "general",
    factKey: null,
    state: "active",
    createdAt: 1,
    updatedAt: 1,
    expiresAt: null,
    confirmedAt: null,
    supersedes: null,
    content,
    ...overrides,
  };
}
