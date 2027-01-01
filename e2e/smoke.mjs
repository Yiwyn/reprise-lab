// M1 end-to-end smoke test against the built server (packages/server/dist/index.js).
// Run: node e2e/smoke.mjs   (requires `pnpm build` first)
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access, stat } from "node:fs/promises";
import { constants as FS } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { startMockLLM } from "./mock-llm.mjs";
import { startMockMcpHttp } from "./mock-mcp-http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const serverEntry = path.join(root, "packages/server/dist/index.js");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? undefined : String(detail).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? ` — ${String(detail).slice(0, 200)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) =>
  access(p, FS.F_OK).then(
    () => true,
    () => false,
  );

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// F02: tests use generated credentials only. The admin credential is injected into spawned servers
// as AGENT_ADMIN_TOKEN; ordinary access keys (config key, normal AKs, AGENT_TOKEN) are separate.
const ADMIN_AK = `ak_admin_e2e_${crypto.randomBytes(12).toString("hex")}`;
// The former hard-coded built-in admin AK (split so no credential literal lives in source); it must be rejected.
const REMOVED_FIXED_AK = ["admin", "5597104"].join("");

/**
 * HTTP helper. Requests default to the generated admin credential so the rest of the suite
 * exercises normal admin behavior; pass `token: null` to deliberately send no credentials.
 */
async function http(baseUrl, pathname, { method = "GET", token = ADMIN_AK, body, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders ?? {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(baseUrl + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function waitForHealth(baseUrl, token = "", timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await http(baseUrl, "/api/health", { token });
      if (r.status === 200) return true;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error(`server at ${baseUrl} did not become healthy`);
}

let frameSeq = 0;
function openWs(url) {
  return new Promise((resolve, reject) => {
    // Default WS connections authenticate with the built-in admin AK unless the caller supplied a token.
    let target = url;
    try {
      const parsed = new URL(url);
      if (!parsed.searchParams.has("token")) parsed.searchParams.set("token", ADMIN_AK);
      target = parsed.toString();
    } catch {
      // keep the original URL
    }
    const ws = new WebSocket(target);
    const events = [];
    const acks = new Map();
    const waiters = new Set();
    let opened = false;
    const client = {
      ws,
      events,
      request(type, payload = {}) {
        const id = `c${++frameSeq}`;
        return new Promise((res, rej) => {
          acks.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id, type, ...payload }));
          setTimeout(() => {
            if (acks.has(id)) {
              acks.delete(id);
              rej(new Error(`ack timeout for ${type} ${id}`));
            }
          }, 10000);
        });
      },
      waitEvent(pred, { timeout = 15000, from = 0 } = {}) {
        const found = events.slice(from).find(pred);
        if (found) return Promise.resolve(found);
        return new Promise((res, rej) => {
          const w = { pred, from, resolve: res };
          waiters.add(w);
          setTimeout(() => {
            if (waiters.delete(w)) rej(new Error("event wait timeout"));
          }, timeout);
        });
      },
      nextSeq() {
        return events.length;
      },
      close() {
        try {
          ws.close();
        } catch {
          // ignore
        }
      },
    };
    ws.addEventListener("message", (ev) => {
      const frame = JSON.parse(String(ev.data));
      if (frame.type === "event") {
        events.push(frame.event);
        for (const w of [...waiters]) {
          if (w.pred(frame.event)) {
            waiters.delete(w);
            w.resolve(frame.event);
          }
        }
      } else if (frame.type === "ack") {
        const p = acks.get(frame.id);
        if (p) {
          acks.delete(frame.id);
          p.resolve(frame);
        }
      }
    });
    ws.addEventListener("open", () => {
      opened = true;
      resolve(client);
    });
    ws.addEventListener("error", () => {
      if (!opened) reject(new Error("ws error"));
    });
    ws.addEventListener("close", (ev) => {
      if (!opened) reject(new Error(`ws closed before open (${ev.code})`));
    });
  });
}

async function expectWsRejected(url) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const ws = new WebSocket(url);
      ws.addEventListener("error", () => done(true));
      ws.addEventListener("close", (ev) => done(ev.code === 4401 || ev.code === 1006));
      ws.addEventListener("open", () => {
        setTimeout(() => {
          try {
            ws.close();
          } catch {
            // ignore
          }
          done(false);
        }, 400);
      });
      setTimeout(() => done(true), 2500);
    } catch {
      resolve(true);
    }
  });
}

const tmpRoot = await mkdtemp(path.join(here, ".tmp-"));
const agentHome = path.join(tmpRoot, "agent-home");
const workspace = path.join(tmpRoot, "workspace");
// Project-level skills live under $AGENT_HOME/workspaces/<workspaceId>/skills (not in the workspace).
const workspaceIdForTest = `w_${crypto.createHash("sha256").update(path.resolve(workspace)).digest("hex").slice(0, 8)}`;
const projectWorkspaceDir = path.join(agentHome, "workspaces", workspaceIdForTest);
const projectSkillsDir = path.join(projectWorkspaceDir, "skills");
const procs = [];
let llm;
let mcpHttp;
let mcpHttpAuth;

async function spawnServer(port, extraEnv = {}) {
  const proc = spawn(process.execPath, [serverEntry], {
    cwd: root,
    // Own process group (POSIX) so stopServer also reaps the server's MCP/tool children.
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      AGENT_HOME: agentHome,
      AGENT_WORKSPACE: workspace,
      AGENT_DEFAULT_MODEL: "mockllm/mock-1",
      LOG_LEVEL: "error",
      PI_OFFLINE: "1",
      E2E_MCP_ENV: "alpha",
      E2E_MCP_TOKEN: "static-secret",
      AGENT_ADMIN_TOKEN: ADMIN_AK,
      AGENT_TOKEN: "",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  proc.stderr.on("data", (d) => {
    stderr += String(d);
  });
  proc.stdout.on("data", (d) => {
    stdout += String(d);
  });
  procs.push(proc);
  return { proc, stderr: () => stderr, stdout: () => stdout };
}

function signalProc(proc, signal) {
  if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // group already gone — fall back to the direct child
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // ignore
  }
}

async function stopServer(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  signalProc(proc, "SIGTERM");
  await Promise.race([
    new Promise((resolve) => proc.once("exit", resolve)),
    sleep(3000).then(() => signalProc(proc, "SIGKILL")),
  ]);
}

// Releases every child process and the temp dir we created; safe to call more than once.
let cleanupPromise = null;
function cleanup() {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      for (const p of procs) await stopServer(p).catch(() => {});
      if (llm) await llm.close().catch(() => {});
      if (mcpHttp) await mcpHttp.close().catch(() => {});
      if (mcpHttpAuth) await mcpHttpAuth.close().catch(() => {});
      if (!process.env.KEEP_TMP) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      else console.log("tmp kept at", tmpRoot);
    })();
  }
  return cleanupPromise;
}

// Abnormal exit (Ctrl-C, kill, uncaught error): release children and temp resources before exiting.
let exiting = false;
function abort(code, label) {
  if (exiting) return;
  exiting = true;
  console.error(`\n[smoke] ${label}; releasing child processes and temp resources…`);
  cleanup().finally(() => process.exit(code));
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => abort(code, `received ${signal}`));
}
process.on("uncaughtException", (err) => {
  console.error("E2E UNCAUGHT:", err);
  abort(2, "uncaught exception");
});
process.on("unhandledRejection", (err) => {
  console.error("E2E UNHANDLED REJECTION:", err);
  abort(2, "unhandled rejection");
});

try {
  // --- setup fake model + workspace ---
  llm = await startMockLLM();
  mcpHttp = await startMockMcpHttp();
  mcpHttpAuth = await startMockMcpHttp({ requiredAuthorization: "Bearer user-ok" });
  await mkdir(path.join(agentHome, "agent"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(path.join(projectSkillsDir, "e2e-skill"), { recursive: true });
  await mkdir(path.join(projectSkillsDir, "eval-skill"), { recursive: true });
  // ADR-019: .env files under $AGENT_HOME and $AGENT_WORKSPACE are loaded into process.env at startup
  // (workspace .env overrides $AGENT_HOME/.env; real environment variables such as E2E_MCP_TOKEN win).
  await writeFile(path.join(agentHome, ".env"), "E2E_DOTENV_HOME=home-only-value\nE2E_DOTENV_TOKEN=dotenv-home-secret\n", "utf8");
  await writeFile(
    path.join(workspace, ".env"),
    "# e2e dotenv\nE2E_DOTENV_TOKEN=\"dotenv-workspace-secret\"\nE2E_MCP_TOKEN=dotenv-should-not-win\n",
    "utf8",
  );
  const modelsJson = JSON.stringify(
    {
      providers: {
        mockllm: {
          baseUrl: llm.baseUrl,
          api: "openai-completions",
          apiKey: "mock-key",
          models: [
            { id: "mock-1", name: "Mock 1", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096 },
            { id: "mock-2", name: "Mock 2", reasoning: true, input: ["text"], contextWindow: 64000, maxTokens: 4096 },
          ],
        },
      },
    },
    null,
    2,
  );
  // keepRecentTokens: 0 lets manual compaction trigger on short mock transcripts (M2 e2e).
  const agentSettingsJson = JSON.stringify({ compaction: { keepRecentTokens: 0 }, retry: { enabled: false } }, null, 2);
  await writeFile(path.join(agentHome, "agent", "models.json"), modelsJson);
  await writeFile(path.join(agentHome, "agent", "settings.json"), agentSettingsJson);
  await writeFile(
    path.join(agentHome, "agent", "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          mock: { command: process.execPath, args: [path.join(here, "mock-mcp-server.mjs")] },
          mcphttp: {
            type: "http",
            url: mcpHttp.url + "?env=${E2E_MCP_ENV}",
            headers: {
              "X-Api-Version": "v1-${E2E_MCP_ENV}",
              Authorization: "Bearer ${E2E_MCP_TOKEN}",
              "X-Tenant-Id": "static-default",
            },
            forwardHeaders: ["X-Tenant-Id", "X-User-Id"],
            headersFromRequest: { "X-Crm-Auth": "x-corp-token" },
          },
          mcphttpauth: {
            type: "http",
            url: mcpHttpAuth.url,
            headersFromRequest: { Authorization: "x-corp-token" },
          },
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(projectSkillsDir, "e2e-skill", "SKILL.md"),
    "---\nname: e2e-skill\ndescription: Skill used by the M1 e2e smoke test.\n---\n\n# E2E skill\n\nBody marker E2E_SKILL_BODY.\n",
  );
  await writeFile(
    path.join(projectSkillsDir, "eval-skill", "SKILL.md"),
    "---\nname: eval-skill\ndescription: Skill used by the M5 eval smoke tests.\n---\n\n# Eval skill baseline\n\nEVAL_SKILL_BAD\n",
  );
  // M5: make the workspace a git repo so skill promotion can be verified to create a commit.
  const gitSetupEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "e2e",
    GIT_AUTHOR_EMAIL: "e2e@example.com",
    GIT_COMMITTER_NAME: "e2e",
    GIT_COMMITTER_EMAIL: "e2e@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace, env: gitSetupEnv, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: workspace, env: gitSetupEnv, stdio: "ignore" });
  execFileSync("git", ["commit", "-qm", "initial workspace"], { cwd: workspace, env: gitSetupEnv, stdio: "ignore" });

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const waitEvalJob = async (jobId, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    let job = null;
    while (Date.now() < deadline) {
      const r = await http(baseUrl, `/api/evals/jobs/${jobId}`);
      if (r.status !== 200) return r.json;
      job = r.json;
      if (["completed", "failed", "cancelled"].includes(job?.status)) return job;
      await sleep(80);
    }
    return job;
  };
  const evalJobRequest = async (pathname, options) => {
    const start = await http(baseUrl, pathname, options);
    const jobId = start.json?.job?.id;
    if (start.status !== 200 || !jobId) return start;
    const job = await waitEvalJob(jobId);
    if (!job || job.status !== "completed") {
      return {
        ...start,
        status: job?.status === "cancelled" ? 409 : 400,
        json: { code: job?.status === "cancelled" ? "INVALID_STATE" : "KERNEL_ERROR", message: job?.error ?? "评测作业未完成" },
      };
    }
    const ref = job.resultRef;
    const refPath =
      ref?.kind === "eval_run"
        ? `/api/evals/runs/${ref.id}`
        : ref?.kind === "eval_proposal"
          ? `/api/evals/proposals/${ref.id}`
          : ref?.kind === "eval_diagnosis"
            ? `/api/evals/analyses/${ref.id}`
            : null;
    if (refPath) {
      const result = await http(baseUrl, refPath);
      if (result.status === 200) return { ...start, json: result.json, text: result.text, job };
    }
    return { ...start, job };
  };
  const { proc, stderr } = await spawnServer(port);
  await waitForHealth(baseUrl);

  // ---------- REST basics ----------
  const health = await http(baseUrl, "/api/health");
  check("REST /api/health", health.status === 200 && health.json?.ok === true);

  const config = await http(baseUrl, "/api/config");
  check(
    "REST /api/config exposes workspace, default model and models",
    config.status === 200 && /^w_/.test(config.json?.workspaceId) && config.json?.defaultModel === "mockllm/mock-1" && config.json?.models?.some((m) => m.provider === "mockllm" && m.id === "mock-1") && config.json?.features?.memory === true && config.json?.features?.evals === true,
    JSON.stringify({ workspaceId: config.json?.workspaceId, defaultModel: config.json?.defaultModel, features: config.json?.features }),
  );

  const badWs = await http(baseUrl, "/api/sessions", { method: "POST", body: { workspaceId: "w_nope" } });
  check("POST /api/sessions rejects wrong workspaceId", badWs.status === 400 && badWs.json?.code === "INVALID_COMMAND", badWs.text);

  const badModel = await http(baseUrl, "/api/sessions", { method: "POST", body: { model: "nope/nope" } });
  check("POST /api/sessions rejects unknown model", badModel.status === 400 && badModel.json?.code === "MODEL_NOT_FOUND", badModel.text);

  const created = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  check("POST /api/sessions creates a session", created.status === 200 && typeof created.json?.id === "string" && created.json?.model === "mockllm/mock-1", created.text);
  const sessionId = created.json.id;
  const listAfterCreate = await http(baseUrl, "/api/sessions");
  check("fresh empty session is listed immediately", listAfterCreate.status === 200 && listAfterCreate.json.some((s) => s.id === sessionId), JSON.stringify(listAfterCreate.json).slice(0, 200));

  // ---------- WS: plain chat with streaming ----------
  const ws1 = await openWs(wsUrl);
  const sub1 = await ws1.request("session.subscribe", { sessionId, afterSeq: 0 });
  check("WS subscribe returns needSnapshot=false on empty session", sub1.ok === true && sub1.result?.needSnapshot === false && sub1.result?.replayed === 0, JSON.stringify(sub1));
  const p1 = await ws1.request("session.command", { sessionId, command: { type: "prompt", text: "hello e2e" } });
  check("WS prompt ack means accepted (returns before run completion)", p1.ok === true && p1.result?.accepted === true && !ws1.events.some((e) => e.type === "run.completed"), `events so far=${ws1.events.length}`);
  const done1 = await ws1.waitEvent((e) => e.type === "run.completed");
  check("plain chat run completes", done1.payload.stopReason === "completed", JSON.stringify(done1.payload));
  const evTypes = ws1.events.map((e) => e.type);
  check(
    "streaming emits user.message, run.started, deltas (text+thinking), message.completed, run.completed",
    evTypes.includes("user.message") &&
      evTypes.includes("run.started") &&
      ws1.events.some((e) => e.type === "message.delta" && e.payload.channel === "text") &&
      ws1.events.some((e) => e.type === "message.delta" && e.payload.channel === "thinking") &&
      evTypes.includes("message.completed"),
    evTypes.join(","),
  );
  const completed1 = ws1.events.find((e) => e.type === "message.completed");
  const text1 = completed1?.payload.blocks?.filter((b) => b.type === "text").map((b) => b.text).join("");
  check("assistant message contains mock reply", text1?.includes("MOCK-REPLY: hello e2e"), text1);
  const seqs = ws1.events.map((e) => e.seq);
  check("event seq is strictly increasing and scoped to session", seqs.every((s, i) => i === 0 || s > seqs[i - 1]) && ws1.events.every((e) => e.sessionId === sessionId), seqs.join(","));

  const snap1 = await http(baseUrl, `/api/sessions/${sessionId}`);
  check(
    "snapshot reflects persisted history (refresh works)",
    snap1.status === 200 &&
      snap1.json.entries.some((e) => e.author === "user" && e.blocks[0]?.text === "hello e2e") &&
      snap1.json.entries.some((e) => e.author === "assistant" && e.blocks.some((b) => b.type === "text" && b.text.includes("MOCK-REPLY"))) &&
      snap1.json.lastSeq === seqs[seqs.length - 1] &&
      snap1.json.runStatus === "idle",
    `entries=${snap1.json.entries?.length} lastSeq=${snap1.json.lastSeq}`,
  );

  // ---------- WS: permission allow + tool card ----------
  const start2 = ws1.nextSeq();
  await ws1.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_BASH please" } });
  const permReq = await ws1.waitEvent((e) => e.type === "permission.requested", { from: start2 });
  check("bash tool triggers permission.requested with summary", permReq.payload.tool === "bash" && String(permReq.payload.summary).includes("printf mock-bash-ok"), JSON.stringify(permReq.payload));
  const snapPending = await http(baseUrl, `/api/sessions/${sessionId}`);
  check("snapshot while waiting reports awaiting_permission + pendingPermissions", snapPending.json.runStatus === "awaiting_permission" && snapPending.json.pendingPermissions?.length === 1, JSON.stringify({ runStatus: snapPending.json.runStatus, pending: snapPending.json.pendingPermissions?.length }));
  const busy = await ws1.request("session.command", { sessionId, command: { type: "prompt", text: "another" } });
  check("prompt while busy is rejected with BUSY", busy.ok === false && busy.error?.code === "BUSY", JSON.stringify(busy.error));

  const start3 = ws1.nextSeq();
  const allowRes = await ws1.request("session.command", { sessionId, command: { type: "permission.respond", requestId: permReq.payload.requestId, decision: "allow" } });
  check("permission.respond allow acked", allowRes.ok === true);
  const toolStart = await ws1.waitEvent((e) => e.type === "tool.started", { from: start2 });
  check("tool.started fires before the tool_call gate asks for permission", toolStart.seq < permReq.seq, `tool.started=${toolStart.seq} permission.requested=${permReq.seq}`);
  const toolDone = await ws1.waitEvent((e) => e.type === "tool.completed", { from: start3 });
  check(
    "allowed bash executes and reports tool.started/tool.completed",
    toolStart.payload.tool === "bash" && toolDone.payload.isError === false && toolDone.payload.content.includes("mock-bash-ok") && toolDone.payload.content.includes(workspace),
    JSON.stringify({ tool: toolDone.payload.tool, content: toolDone.payload.content?.slice(0, 160), isError: toolDone.payload.isError }),
  );
  const runDone2 = await ws1.waitEvent((e) => e.type === "run.completed", { from: start3 });
  const finalMsg2 = ws1.events.filter((e) => e.type === "message.completed").pop();
  const text2 = finalMsg2?.payload.blocks?.filter((b) => b.type === "text").map((b) => b.text).join("");
  check("model sees tool output and run completes", runDone2.payload.stopReason === "completed" && text2?.includes("mock-bash-ok"), text2);
  check("bash side effect happened in workspace cwd", await exists(path.join(workspace, "bash-ran.txt")));
  check("permission.resolved(allow) emitted", ws1.events.some((e) => e.type === "permission.resolved" && e.payload.decision === "allow"));

  // ---------- WS: permission deny ----------
  const start4 = ws1.nextSeq();
  await ws1.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_BASH_DENY now" } });
  const permReq2 = await ws1.waitEvent((e) => e.type === "permission.requested", { from: start4 });
  await ws1.request("session.command", { sessionId, command: { type: "permission.respond", requestId: permReq2.payload.requestId, decision: "deny" } });
  await ws1.waitEvent((e) => e.type === "run.completed", { from: start4 });
  const deniedTool = ws1.events.slice(start4).find((e) => e.type === "tool.completed");
  check(
    "denied tool is blocked, no side effect, reason fed back to model",
    deniedTool?.payload.isError === true &&
      /permission denied/i.test(deniedTool.payload.content) &&
      !(await exists(path.join(workspace, "bash-denied-ran.txt"))) &&
      !ws1.events.slice(start4).some((e) => e.type === "message.delta" && false),
    JSON.stringify(deniedTool?.payload),
  );
  const finalMsg3 = ws1.events.filter((e) => e.type === "message.completed").pop();
  const text3 = finalMsg3?.payload.blocks?.filter((b) => b.type === "text").map((b) => b.text).join("");
  check("model receives denial and answers", text3?.includes("Permission denied"), text3);

  // ---------- WS: abort a running tool ----------
  const start5 = ws1.nextSeq();
  await ws1.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_BASH_SLOW" } });
  const permReq3 = await ws1.waitEvent((e) => e.type === "permission.requested", { from: start5 });
  await ws1.request("session.command", { sessionId, command: { type: "permission.respond", requestId: permReq3.payload.requestId, decision: "allow" } });
  const slowStart = await ws1.waitEvent((e) => e.type === "tool.started", { from: start5 });
  check("slow bash started", slowStart.payload.tool === "bash" && String(slowStart.payload.args?.command).includes("sleep 8"));
  const queuedBeforeAbort = await ws1.request("session.command", { sessionId, command: { type: "followUp", text: "DROP-ON-ABORT" } });
  const abortStart = Date.now();
  const abortRes = await ws1.request("session.command", { sessionId, command: { type: "abort" } });
  const aborted = await ws1.waitEvent((e) => e.type === "run.completed", { from: start5, timeout: 8000 });
  check("abort stops the run quickly", abortRes.ok === true && aborted.payload.stopReason === "aborted" && Date.now() - abortStart < 5000, `stopReason=${aborted.payload.stopReason} elapsed=${Date.now() - abortStart}ms`);
  const snapAfterAbort = await http(baseUrl, `/api/sessions/${sessionId}`);
  check(
    "abort clears pending queued inputs",
    queuedBeforeAbort.ok === true &&
      snapAfterAbort.json.queuedMessages?.length === 0 &&
      !ws1.events.slice(start5).some((e) => e.type === "user.message" && e.payload.text === "DROP-ON-ABORT"),
    JSON.stringify({ queued: snapAfterAbort.json.queuedMessages, events: ws1.events.slice(start5).map((e) => e.type) }),
  );

  // after abort, session is usable again
  const start6 = ws1.nextSeq();
  await ws1.request("session.command", { sessionId, command: { type: "prompt", text: "after abort hello" } });
  const done6 = await ws1.waitEvent((e) => e.type === "run.completed", { from: start6 });
  check("session works after abort", done6.payload.stopReason === "completed" && ws1.events.slice(start6).some((e) => e.type === "message.completed" && e.payload.blocks.some((b) => b.type === "text" && b.text.includes("after abort hello"))));

  // ---------- refresh / new client replay ----------
  const snap2 = await http(baseUrl, `/api/sessions/${sessionId}`);
  const texts = snap2.json.entries.filter((e) => e.author === "user").map((e) => e.blocks[0]?.text);
  check(
    "history after refresh contains all turns including tool entries",
    ["hello e2e", "CALL_BASH please", "CALL_BASH_DENY now", "CALL_BASH_SLOW", "after abort hello"].every((t) => texts.includes(t)) &&
      snap2.json.entries.some((e) => e.author === "assistant" && e.blocks.some((b) => b.type === "tool_call" && b.name === "bash")) &&
      snap2.json.entries.some((e) => e.author === "tool" && e.blocks[0]?.type === "tool_result"),
    `entries=${snap2.json.entries.length}`,
  );
  ws1.close();

  // new WS client (simulates page refresh) resuming at lastSeq
  const ws2 = await openWs(wsUrl);
  const sub2 = await ws2.request("session.subscribe", { sessionId, afterSeq: snap2.json.lastSeq });
  check("second client subscribes at snapshot lastSeq", sub2.ok === true && sub2.result?.needSnapshot === false && sub2.result?.replayed === 0);
  const start7 = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "second client hello" } });
  await ws2.waitEvent((e) => e.type === "run.completed", { from: start7 });
  check("live events after refresh continue",
    ws2.events.some((e) => e.type === "user.message" && e.payload.text === "second client hello") &&
      ws2.events.every((e) => e.seq > snap2.json.lastSeq),
    `first seq=${ws2.events[0]?.seq} lastSeq=${snap2.json.lastSeq}`,
  );
  // replay afterSeq: subscribe with older afterSeq while still connected -> needSnapshot false + replayed > 0
  const replay = await ws2.request("session.subscribe", { sessionId, afterSeq: snap2.json.lastSeq });
  check("subscribe replays missed events from ring buffer", replay.ok === true && replay.result?.needSnapshot === false && replay.result?.replayed > 0, JSON.stringify(replay.result));

  // session list + sidecar
  const list = await http(baseUrl, "/api/sessions");
  const item = list.json.find((s) => s.id === sessionId);
  check("GET /api/sessions lists session with derived title", list.status === 200 && item && item.title === "hello e2e", JSON.stringify(item));
  const sidecar = await readFile(path.join(agentHome, "sidecar", `${sessionId}.jsonl`), "utf8").catch(() => "");
  const sidecarKinds = new Set(sidecar.trim().split("\n").map((l) => JSON.parse(l).kind));
  check("sidecar jsonl records runtime telemetry", sidecarKinds.has("tool.completed") && sidecarKinds.has("permission.requested") && sidecarKinds.has("run.completed"), [...sidecarKinds].join(","));

  // ======================================================================
  // M2 checks
  // ======================================================================
  const cmds = await http(baseUrl, "/api/commands");
  check(
    "GET /api/commands lists built-in slash commands",
    cmds.status === 200 &&
      ["compact", "rename", "model"].every((n) => cmds.json.some((c) => c.name === n && typeof c.description === "string")) &&
      cmds.json.some((c) => c.name === "rename" && typeof c.argumentHint === "string"),
    JSON.stringify(cmds.json),
  );

  // --- context usage ---
  const usageEv = [...ws2.events].reverse().find((e) => e.type === "usage.updated");
  check(
    "usage.updated carries context usage (tokens/window/percent)",
    Boolean(usageEv) &&
      usageEv.payload.contextWindow === 128000 &&
      typeof usageEv.payload.contextPercent === "number" &&
      typeof usageEv.payload.contextTokens === "number" &&
      typeof usageEv.payload.totalTokens === "number",
    JSON.stringify(usageEv?.payload),
  );
  const snapUsage = await http(baseUrl, `/api/sessions/${sessionId}`);
  check(
    "snapshot includes usage with context window",
    snapUsage.json.usage?.contextWindow === 128000 && typeof snapUsage.json.usage?.contextPercent === "number",
    JSON.stringify(snapUsage.json.usage),
  );

  // --- model switching ---
  const reqBeforeModel = llm.requests.length;
  const startModel = ws2.nextSeq();
  const setModelRes = await ws2.request("session.command", {
    sessionId,
    command: { type: "setModel", provider: "mockllm", modelId: "mock-2" },
  });
  const modelEv = await ws2.waitEvent((e) => e.type === "session.updated" && e.payload.model === "mockllm/mock-2", {
    from: startModel,
  });
  check("setModel acked and emits session.updated(model)", setModelRes.ok === true && Boolean(modelEv), JSON.stringify(setModelRes.error ?? modelEv?.payload));
  const snapModel = await http(baseUrl, `/api/sessions/${sessionId}`);
  check("snapshot reflects switched model", snapModel.json.info.model === "mockllm/mock-2", snapModel.json.info.model);
  const startModelRun = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "after model switch" } });
  await ws2.waitEvent((e) => e.type === "run.completed", { from: startModelRun });
  const lastReq = llm.requests[llm.requests.length - 1];
  check("next prompt is sent with the switched model", llm.requests.length > reqBeforeModel && lastReq?.model === "mock-2", lastReq?.model);
  const badSetModel = await ws2.request("session.command", {
    sessionId,
    command: { type: "setModel", provider: "mockllm", modelId: "nope" },
  });
  check("setModel rejects unknown model with MODEL_NOT_FOUND", badSetModel.ok === false && badSetModel.error?.code === "MODEL_NOT_FOUND", JSON.stringify(badSetModel.error));
  const slashModel = await ws2.request("session.command", {
    sessionId,
    command: { type: "slash", name: "model", args: "mockllm/mock-1" },
  });
  const snapModel2 = await http(baseUrl, `/api/sessions/${sessionId}`);
  check("slash /model switches back to mock-1", slashModel.ok === true && snapModel2.json.info.model === "mockllm/mock-1", snapModel2.json.info.model);

  // --- slash /rename + REST PATCH ---
  const startRename = ws2.nextSeq();
  const slashRename = await ws2.request("session.command", {
    sessionId,
    command: { type: "slash", name: "rename", args: "Slash Title" },
  });
  await ws2.waitEvent((e) => e.type === "session.updated" && e.payload.title === "Slash Title", { from: startRename });
  const snapRename = await http(baseUrl, `/api/sessions/${sessionId}`);
  const listRename = await http(baseUrl, "/api/sessions");
  check(
    "slash /rename updates title, emits event, persists to list",
    slashRename.ok === true && snapRename.json.info.title === "Slash Title" && listRename.json.find((s) => s.id === sessionId)?.title === "Slash Title",
    snapRename.json.info.title,
  );
  const unknownSlash = await ws2.request("session.command", { sessionId, command: { type: "slash", name: "nope" } });
  check("unknown slash command rejected with INVALID_COMMAND", unknownSlash.ok === false && unknownSlash.error?.code === "INVALID_COMMAND", JSON.stringify(unknownSlash.error));

  const patchRes = await http(baseUrl, `/api/sessions/${sessionId}`, { method: "PATCH", body: { title: "Renamed Via REST" } });
  check("PATCH /api/sessions/:id renames and returns SessionInfo", patchRes.status === 200 && patchRes.json?.id === sessionId && patchRes.json?.title === "Renamed Via REST", patchRes.text);
  const snapPatch = await http(baseUrl, `/api/sessions/${sessionId}`);
  check("renamed title visible in snapshot", snapPatch.json.info.title === "Renamed Via REST", snapPatch.json.info.title);
  const patchBad = await http(baseUrl, `/api/sessions/${sessionId}`, { method: "PATCH", body: { title: "  " } });
  check("PATCH rejects invalid title", patchBad.status === 400 && patchBad.json?.code === "INVALID_COMMAND", patchBad.text);
  const patchMissing = await http(baseUrl, "/api/sessions/s_missing", { method: "PATCH", body: { title: "x" } });
  check("PATCH unknown session is 404 SESSION_NOT_FOUND", patchMissing.status === 404 && patchMissing.json?.code === "SESSION_NOT_FOUND", patchMissing.text);

  // --- allow_session ---
  const startAllowSession = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_BASH allow-session" } });
  const permAS = await ws2.waitEvent((e) => e.type === "permission.requested", { from: startAllowSession });
  const asRes = await ws2.request("session.command", {
    sessionId,
    command: { type: "permission.respond", requestId: permAS.payload.requestId, decision: "allow_session" },
  });
  await ws2.waitEvent((e) => e.type === "run.completed", { from: startAllowSession });
  const sliceAS = ws2.events.slice(startAllowSession);
  const resolvedAS = sliceAS.find((e) => e.type === "permission.resolved");
  check(
    "allow_session allows the tool and emits permission.resolved(allow_session)",
    asRes.ok === true && resolvedAS?.payload.decision === "allow_session" && sliceAS.some((e) => e.type === "tool.completed" && e.payload.isError === false),
    JSON.stringify(resolvedAS?.payload),
  );
  const startSecondBash = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_BASH second time" } });
  await ws2.waitEvent((e) => e.type === "run.completed", { from: startSecondBash });
  const sliceSecond = ws2.events.slice(startSecondBash);
  check(
    "allow_session suppresses prompts for the same tool in the same session",
    !sliceSecond.some((e) => e.type === "permission.requested") && sliceSecond.some((e) => e.type === "tool.completed" && e.payload.isError === false),
    sliceSecond.map((e) => e.type).join(","),
  );
  const startWrite = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_WRITE allow-session-scope" } });
  const permWrite = await ws2.waitEvent((e) => e.type === "permission.requested", { from: startWrite });
  await ws2.request("session.command", {
    sessionId,
    command: { type: "permission.respond", requestId: permWrite.payload.requestId, decision: "deny" },
  });
  await ws2.waitEvent((e) => e.type === "run.completed", { from: startWrite });
  check("allow_session is scoped to one tool (write still asks)", permWrite.payload.tool === "write", permWrite.payload.tool);

  // --- cross-session isolation + slash /compact on a fresh session ---
  const created2 = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  const session2 = created2.json.id;
  const ws3 = await openWs(wsUrl);
  await ws3.request("session.subscribe", { sessionId: session2, afterSeq: 0 });
  const startCross = ws3.nextSeq();
  await ws3.request("session.command", { sessionId: session2, command: { type: "prompt", text: "CALL_BASH other session" } });
  const permCross = await ws3.waitEvent((e) => e.type === "permission.requested", { from: startCross });
  check("allow_session does not leak to another session", permCross.payload.tool === "bash", permCross.payload.tool);
  await ws3.request("session.command", {
    sessionId: session2,
    command: { type: "permission.respond", requestId: permCross.payload.requestId, decision: "deny" },
  });
  await ws3.waitEvent((e) => e.type === "run.completed", { from: startCross });

  const startSlashCompact = ws3.nextSeq();
  const slashCompact = await ws3.request("session.command", { sessionId: session2, command: { type: "slash", name: "compact" } });
  const evsSC = ws3.events.slice(startSlashCompact);
  const compStartSC = evsSC.find((e) => e.type === "compaction.started");
  const compDoneSC = evsSC.find((e) => e.type === "compaction.completed");
  check(
    "slash /compact emits compaction events and returns summary",
    slashCompact.ok === true &&
      compStartSC?.payload.reason === "manual" &&
      compDoneSC?.payload.aborted === false &&
      typeof compDoneSC?.payload.summary === "string" &&
      compDoneSC.payload.summary.includes("MOCK-SUMMARY"),
    JSON.stringify({ ack: slashCompact.ok, error: slashCompact.error, payload: compDoneSC?.payload }),
  );
  const snapSC = await http(baseUrl, `/api/sessions/${session2}`);
  check(
    "compaction persists a summary entry in the transcript",
    snapSC.json.entries.some((e) => e.author === "summary" && e.blocks.some((b) => b.type === "summary" && b.summary.includes("MOCK-SUMMARY"))),
    `entries=${snapSC.json.entries.length}`,
  );
  const startCompactAgain = ws3.nextSeq();
  const compAgain = await ws3.request("session.command", { sessionId: session2, command: { type: "compact" } });
  const compAgainEvs = ws3.events.slice(startCompactAgain);
  check(
    "compacting an already compacted session fails cleanly",
    compAgain.ok === false &&
      compAgain.error?.code === "KERNEL_ERROR" &&
      compAgainEvs.some((e) => e.type === "compaction.completed" && typeof e.payload.errorMessage === "string"),
    JSON.stringify(compAgain.error),
  );

  // --- manual compact with instructions on the main session ---
  const startCompact = ws2.nextSeq();
  const compactRes = await ws2.request("session.command", {
    sessionId,
    command: { type: "compact", instructions: "keep decisions please" },
  });
  const compEvs = ws2.events.slice(startCompact);
  const compDone = compEvs.find((e) => e.type === "compaction.completed");
  check(
    "compact command emits events, persists summary, and reports tokens",
    compactRes.ok === true &&
      typeof compactRes.result?.summary === "string" &&
      compEvs.some((e) => e.type === "compaction.started" && e.payload.reason === "manual") &&
      compDone?.payload.aborted === false &&
      compDone.payload.tokensBefore > 0 &&
      typeof compDone.payload.tokensAfter === "number",
    JSON.stringify(compactRes.result ?? compactRes.error).slice(0, 200),
  );
  const compactReq = llm.requests[llm.requests.length - 1];
  check("compact forwards custom instructions to the summarizer", JSON.stringify(compactReq ?? {}).includes("keep decisions please"));
  const snapAfterCompact = await http(baseUrl, `/api/sessions/${sessionId}`);
  check(
    "snapshot after compact includes summary entry and usage",
    snapAfterCompact.json.entries.some((e) => e.author === "summary") && snapAfterCompact.json.usage !== null,
    `entries=${snapAfterCompact.json.entries.length} usage=${JSON.stringify(snapAfterCompact.json.usage)}`,
  );
  const startAfterCompact = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "after compact hello" } });
  const doneAfterCompact = await ws2.waitEvent((e) => e.type === "run.completed", { from: startAfterCompact });
  check(
    "session remains usable after compaction",
    doneAfterCompact.payload.stopReason === "completed" &&
      ws2.events
        .slice(startAfterCompact)
        .some((e) => e.type === "message.completed" && e.payload.blocks.some((b) => b.type === "text" && b.text.includes("after compact hello"))),
  );
  // --- error state + retry ---
  const startErr = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "TRIGGER_ERROR_ONCE please" } });
  const errDone = await ws2.waitEvent((e) => e.type === "run.completed", { from: startErr, timeout: 10000 });
  check(
    "model failure surfaces as run.completed(error)",
    errDone.payload.stopReason === "error" && typeof errDone.payload.error?.message === "string",
    JSON.stringify(errDone.payload),
  );
  const startRetry = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "TRIGGER_ERROR_ONCE please" } });
  const retryDone = await ws2.waitEvent((e) => e.type === "run.completed", { from: startRetry });
  check(
    "resending the failed prompt succeeds on retry",
    retryDone.payload.stopReason === "completed" &&
      ws2.events
        .slice(startRetry)
        .some((e) => e.type === "message.completed" && e.payload.blocks.some((b) => b.type === "text" && b.text.includes("MOCK-REPLY"))),
    JSON.stringify(retryDone.payload),
  );

  const sidecar2 = await readFile(path.join(agentHome, "sidecar", `${sessionId}.jsonl`), "utf8").catch(() => "");
  const sidecarKinds2 = new Set(sidecar2.trim().split("\n").map((l) => JSON.parse(l).kind));
  check("sidecar records compaction telemetry", sidecarKinds2.has("compaction.started") && sidecarKinds2.has("compaction.completed"), [...sidecarKinds2].join(","));

  // --- reconnect: replay missed events after a dropped connection ---
  const created3 = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  const session3 = created3.json.id;
  const ws4 = await openWs(wsUrl);
  await ws4.request("session.subscribe", { sessionId: session3, afterSeq: 0 });
  await ws4.request("session.command", { sessionId: session3, command: { type: "prompt", text: "replay after disconnect" } });
  await ws4.waitEvent((e) => e.type === "run.started");
  ws4.close(); // drop the connection mid-run
  let snap3 = { json: { runStatus: "running", entries: [], lastSeq: 0 } };
  for (let i = 0; i < 100; i++) {
    snap3 = await http(baseUrl, `/api/sessions/${session3}`);
    if (snap3.json?.runStatus === "idle" && snap3.json.entries.some((e) => e.author === "assistant")) break;
    await sleep(50);
  }
  const ws5 = await openWs(wsUrl);
  const replayAfterDrop = await ws5.request("session.subscribe", { sessionId: session3, afterSeq: 0 });
  check(
    "reconnect replays missed events including run.completed (no snapshot needed)",
    replayAfterDrop.ok === true &&
      replayAfterDrop.result?.needSnapshot === false &&
      replayAfterDrop.result?.replayed === snap3.json.lastSeq &&
      ws5.events.some((e) => e.type === "run.completed") &&
      ws5.events.some((e) => e.type === "message.completed"),
    JSON.stringify({ result: replayAfterDrop.result, lastSeq: snap3.json.lastSeq }),
  );
  ws5.close();

  // --- small ring buffer forces needSnapshot; snapshot resubscribe works ---
  const ringHome = path.join(tmpRoot, "ring-home");
  await mkdir(path.join(ringHome, "agent"), { recursive: true });
  await writeFile(path.join(ringHome, "agent", "models.json"), modelsJson);
  await writeFile(path.join(ringHome, "agent", "settings.json"), agentSettingsJson);
  const ringPort = await freePort();
  const ringBase = `http://127.0.0.1:${ringPort}`;
  const ringWs = `ws://127.0.0.1:${ringPort}/ws`;
  const ringProc = await spawnServer(ringPort, { AGENT_HOME: ringHome, AGENT_RING_SIZE: "5" });
  await waitForHealth(ringBase);
  const ringCreated = await http(ringBase, "/api/sessions", { method: "POST", body: {} });
  const ringSession = ringCreated.json.id;
  const ringClient = await openWs(ringWs);
  await ringClient.request("session.subscribe", { sessionId: ringSession, afterSeq: 0 });
  await ringClient.request("session.command", { sessionId: ringSession, command: { type: "prompt", text: "ring buffer overflow hello" } });
  await ringClient.waitEvent((e) => e.type === "run.completed");
  const ringEvents = ringClient.nextSeq();
  ringClient.close();
  const ringLate = await openWs(ringWs);
  const ringNeedSnap = await ringLate.request("session.subscribe", { sessionId: ringSession, afterSeq: 0 });
  const ringSnap = await http(ringBase, `/api/sessions/${ringSession}`);
  const ringResub = await ringLate.request("session.subscribe", { sessionId: ringSession, afterSeq: ringSnap.json.lastSeq });
  const ringAhead = await ringLate.request("session.subscribe", { sessionId: ringSession, afterSeq: 99999 });
  check(
    "small ring buffer forces needSnapshot and snapshot resubscribe succeeds",
    ringEvents > 5 &&
      ringNeedSnap.ok === true &&
      ringNeedSnap.result?.needSnapshot === true &&
      ringResub.ok === true &&
      ringResub.result?.needSnapshot === false &&
      ringResub.result?.replayed === 0 &&
      ringAhead.ok === true &&
      ringAhead.result?.needSnapshot === true,
    JSON.stringify({ produced: ringEvents, late: ringNeedSnap.result, resub: ringResub.result, ahead: ringAhead.result }),
  );
  ringLate.close();
  await stopServer(ringProc.proc);

  // --- settings: default model + permissions, live + persisted ---
  const settings0 = await http(baseUrl, "/api/settings");
  check(
    "GET /api/settings returns config with default permission policy",
    settings0.status === 200 && settings0.json?.permissions?.allow?.includes("read") && settings0.json?.permissions?.allow?.includes("memory_write") && Array.isArray(settings0.json?.permissions?.deny),
    JSON.stringify(settings0.json?.permissions),
  );
  const badSettings = await http(baseUrl, "/api/settings", { method: "PUT", body: { defaultModel: "mockllm/nope" } });
  check("PUT /api/settings rejects unknown defaultModel", badSettings.status === 400 && badSettings.json?.code === "MODEL_NOT_FOUND", badSettings.text);
  const putModel = await http(baseUrl, "/api/settings", { method: "PUT", body: { defaultModel: "mockllm/mock-2" } });
  const createdDefault2 = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  check(
    "new sessions use the updated default model",
    putModel.status === 200 && putModel.json?.defaultModel === "mockllm/mock-2" && createdDefault2.json?.model === "mockllm/mock-2",
    JSON.stringify({ setting: putModel.json?.defaultModel, session: createdDefault2.json?.model }),
  );
  const putNull = await http(baseUrl, "/api/settings", { method: "PUT", body: { defaultModel: null } });
  check("PUT null defaultModel resets to runtime default", putNull.status === 200 && putNull.json?.defaultModel === "mockllm/mock-1", putNull.json?.defaultModel);
  const putPolicy = await http(baseUrl, "/api/settings", {
    method: "PUT",
    body: { permissions: { allow: ["read", "grep", "find", "ls", "write"], deny: ["edit"] } },
  });
  const cfgFile = JSON.parse(await readFile(path.join(agentHome, "config.json"), "utf8"));
  check(
    "PUT /api/settings persists policy and default model to config.json",
    putPolicy.status === 200 &&
      cfgFile.permissions?.allow?.includes("write") &&
      cfgFile.permissions?.deny?.includes("edit") &&
      cfgFile.defaultModel === "mockllm/mock-1",
    JSON.stringify(cfgFile).slice(0, 200),
  );

  const session4 = createdDefault2.json.id;
  const ws6 = await openWs(wsUrl);
  await ws6.request("session.subscribe", { sessionId: session4, afterSeq: 0 });
  const startAllowPolicy = ws6.nextSeq();
  await ws6.request("session.command", { sessionId: session4, command: { type: "prompt", text: "CALL_WRITE under allow policy" } });
  await ws6.waitEvent((e) => e.type === "run.completed", { from: startAllowPolicy });
  const sliceAllow = ws6.events.slice(startAllowPolicy);
  check(
    "policy allow skips permission prompt and runs the tool immediately",
    !sliceAllow.some((e) => e.type === "permission.requested") &&
      sliceAllow.some((e) => e.type === "tool.completed" && e.payload.tool === "write" && e.payload.isError === false),
    sliceAllow.map((e) => e.type).join(","),
  );
  await http(baseUrl, "/api/settings", {
    method: "PUT",
    body: { permissions: { allow: ["read", "grep", "find", "ls", "write"], deny: ["bash"] } },
  });
  const startDenyPolicy = ws6.nextSeq();
  await ws6.request("session.command", { sessionId: session4, command: { type: "prompt", text: "CALL_BASH under deny policy" } });
  await ws6.waitEvent((e) => e.type === "run.completed", { from: startDenyPolicy });
  const sliceDeny = ws6.events.slice(startDenyPolicy);
  const deniedPolicyTool = sliceDeny.find((e) => e.type === "tool.completed");
  check(
    "policy deny blocks the tool without prompting",
    !sliceDeny.some((e) => e.type === "permission.requested") &&
      deniedPolicyTool?.payload.isError === true &&
      /permission denied/i.test(deniedPolicyTool.payload.content),
    JSON.stringify(deniedPolicyTool?.payload),
  );
  const startDenyOverride = ws2.nextSeq();
  await ws2.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_BASH deny overrides session allow" } });
  await ws2.waitEvent((e) => e.type === "run.completed", { from: startDenyOverride });
  const sliceDenyOverride = ws2.events.slice(startDenyOverride);
  check(
    "policy deny overrides an existing allow_session grant",
    !sliceDenyOverride.some((e) => e.type === "permission.requested") &&
      sliceDenyOverride.some((e) => e.type === "tool.completed" && e.payload.isError === true && /permission denied/i.test(e.payload.content)),
    sliceDenyOverride.map((e) => e.type).join(","),
  );
  const restore = await http(baseUrl, "/api/settings", {
    method: "PUT",
    body: { permissions: { allow: ["read", "grep", "find", "ls"], deny: [] } },
  });
  check("settings policy can be restored", restore.status === 200 && restore.json?.permissions?.deny?.length === 0);
  ws6.close();

  // --- archive (DELETE) ---
  const createdArchive = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  const archiveId = createdArchive.json.id;
  const ws7 = await openWs(wsUrl);
  await ws7.request("session.subscribe", { sessionId: archiveId, afterSeq: 0 });
  await ws7.request("session.command", { sessionId: archiveId, command: { type: "prompt", text: "archive me please" } });
  await ws7.waitEvent((e) => e.type === "run.completed");
  const archPatch = await http(baseUrl, `/api/sessions/${archiveId}`, { method: "PATCH", body: { title: "To Archive" } });
  const archDel = await http(baseUrl, `/api/sessions/${archiveId}`, { method: "DELETE" });
  const archGet = await http(baseUrl, `/api/sessions/${archiveId}`);
  const listAfterArchive = await http(baseUrl, "/api/sessions");
  const archiveDir = path.join(agentHome, "sessions", "archive");
  const archivedFiles = await readdir(archiveDir).catch(() => []);
  const archAgain = await http(baseUrl, `/api/sessions/${archiveId}`, { method: "DELETE" });
  const archSub = await ws7.request("session.subscribe", { sessionId: archiveId, afterSeq: 0 });
  check(
    "DELETE /api/sessions/:id archives the session and moves its file",
    archPatch.status === 200 &&
      archDel.status === 200 &&
      archDel.json?.ok === true &&
      archGet.status === 404 &&
      archGet.json?.code === "SESSION_NOT_FOUND" &&
      !listAfterArchive.json.some((s) => s.id === archiveId) &&
      archivedFiles.length >= 1 &&
      archAgain.status === 404 &&
      archSub.ok === false &&
      archSub.error?.code === "SESSION_NOT_FOUND",
    JSON.stringify({ del: archDel.status, get: archGet.status, files: archivedFiles.length, sub: archSub.error }),
  );
  ws7.close();
  ws3.close();
  ws2.close();

  // --- archived sessions: list / restore / permanent delete ---
  const archList = await http(baseUrl, "/api/sessions/archived");
  const archListedItem = archList.json?.find((s) => s.id === archiveId);
  const archRestore = await http(baseUrl, `/api/sessions/archived/${archiveId}/restore`, { method: "POST" });
  const listAfterRestore = await http(baseUrl, "/api/sessions");
  const archListAfterRestore = await http(baseUrl, "/api/sessions/archived");
  const archDel2 = await http(baseUrl, `/api/sessions/${archiveId}`, { method: "DELETE" });
  const archPermDelete = await http(baseUrl, `/api/sessions/archived/${archiveId}`, { method: "DELETE" });
  const archivedFilesAfterDelete = await readdir(archiveDir).catch(() => []);
  const archListAfterDelete = await http(baseUrl, "/api/sessions/archived");
  const archRestoreMissing = await http(baseUrl, `/api/sessions/archived/${archiveId}/restore`, { method: "POST" });
  check(
    "archived sessions can be listed, restored, and permanently deleted",
    archList.status === 200 &&
      archListedItem?.title === "To Archive" &&
      archRestore.status === 200 &&
      archRestore.json?.id === archiveId &&
      listAfterRestore.json?.some((s) => s.id === archiveId) &&
      !archListAfterRestore.json?.some((s) => s.id === archiveId) &&
      archDel2.status === 200 &&
      archPermDelete.status === 200 &&
      archPermDelete.json?.ok === true &&
      !archivedFilesAfterDelete.some((f) => f.includes(archiveId)) &&
      !archListAfterDelete.json?.some((s) => s.id === archiveId) &&
      archRestoreMissing.status === 404 &&
      archRestoreMissing.json?.code === "SESSION_NOT_FOUND",
    JSON.stringify({
      list: archList.status,
      restore: archRestore.status,
      del: archPermDelete.status,
      missing: archRestoreMissing.status,
    }),
  );

  // ======================================================================
  // M3 checks
  // ======================================================================
  async function waitMcpState(base, name, state, timeoutMs = 10000) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      const r = await http(base, "/api/mcp/status");
      last = r.json;
      const server = last?.servers?.find((x) => x.name === name);
      if (server?.state === state) return last;
      await sleep(100);
    }
    return last;
  }

  const mcpStatus = await waitMcpState(baseUrl, "mock", "connected");
  const mockMcp = mcpStatus?.servers?.find((s) => s.name === "mock");
  check(
    "GET /api/mcp/status reports the configured server connected with tools + permission",
    mockMcp?.state === "connected" &&
      mockMcp?.transport === "stdio" &&
      mockMcp?.source === "global" &&
      mockMcp?.tools?.some((t) => t.name === "mcp__mock__echo_tool" && t.permission === "ask"),
    JSON.stringify(mockMcp),
  );

  const wsM = await openWs(wsUrl);
  const snapM0 = await http(baseUrl, `/api/sessions/${sessionId}`);
  await wsM.request("session.subscribe", { sessionId, afterSeq: snapM0.json.lastSeq });

  const startMcp = wsM.nextSeq();
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_MCP please" } });
  const permMcp = await wsM.waitEvent((e) => e.type === "permission.requested", { from: startMcp });
  check(
    "MCP tool call goes through the permission gate as mcp__<server>__<tool>",
    permMcp.payload.tool === "mcp__mock__echo_tool" && String(permMcp.payload.summary).includes("mcp__mock__echo_tool"),
    JSON.stringify(permMcp.payload),
  );
  await wsM.request("session.command", {
    sessionId,
    command: { type: "permission.respond", requestId: permMcp.payload.requestId, decision: "allow" },
  });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startMcp });
  const sliceMcp = wsM.events.slice(startMcp);
  const mcpToolDone = sliceMcp.find((e) => e.type === "tool.completed" && e.payload.tool === "mcp__mock__echo_tool");
  check(
    "allowed MCP tool executes and returns the server result",
    mcpToolDone?.payload.isError === false && mcpToolDone.payload.content.includes("echo:hi-mcp"),
    JSON.stringify(mcpToolDone?.payload),
  );

  const mcpOff = await http(baseUrl, "/api/mcp/servers/mock", { method: "PATCH", body: { enabled: false } });
  const mcpOffServer = mcpOff.json?.servers?.find((s) => s.name === "mock");
  const mcpCfgAfterOff = JSON.parse(await readFile(path.join(agentHome, "agent", "mcp.json"), "utf8"));
  check(
    "PATCH /api/mcp/servers/:name disables the server and persists enabled:false",
    mcpOff.status === 200 && mcpOffServer?.state === "disabled" && mcpOffServer?.enabled === false && mcpCfgAfterOff.mcpServers?.mock?.enabled === false,
    JSON.stringify(mcpOffServer),
  );
  await http(baseUrl, "/api/settings", {
    method: "PUT",
    body: { permissions: { allow: ["read", "grep", "find", "ls", "mcp__mock__*"], deny: [] } },
  });
  const startMcpOff = wsM.nextSeq();
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_MCP while disabled" } });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startMcpOff });
  const sliceMcpOff = wsM.events.slice(startMcpOff);
  const mcpOffDone = sliceMcpOff.find((e) => e.type === "tool.completed" && e.payload.tool === "mcp__mock__echo_tool");
  check(
    "disabled MCP server yields a tool error (mcp__ wildcard allow skips the prompt)",
    !sliceMcpOff.some((e) => e.type === "permission.requested") &&
      mcpOffDone?.payload.isError === true &&
      /未连接|disabled/.test(mcpOffDone.payload.content),
    JSON.stringify(mcpOffDone?.payload),
  );
  const mcpOn = await http(baseUrl, "/api/mcp/servers/mock", { method: "PATCH", body: { enabled: true } });
  const mcpOnServer = mcpOn.json?.servers?.find((s) => s.name === "mock");
  check(
    "re-enabling the MCP server reconnects and lists tools again",
    mcpOn.status === 200 && mcpOnServer?.state === "connected" && mcpOnServer?.enabled === true && mcpOnServer?.tools?.some((t) => t.name === "mcp__mock__echo_tool"),
    JSON.stringify(mcpOnServer),
  );
  const mcpReconnect = await http(baseUrl, "/api/mcp/servers/mock/reconnect", { method: "POST" });
  check(
    "POST /api/mcp/servers/:name/reconnect returns connected status",
    mcpReconnect.status === 200 && mcpReconnect.json?.servers?.find((s) => s.name === "mock")?.state === "connected",
    JSON.stringify(mcpReconnect.json?.servers?.find((s) => s.name === "mock")?.state),
  );
  const mcpMissing = await http(baseUrl, "/api/mcp/servers/nope/reconnect", { method: "POST" });
  const mcpMissingPatch = await http(baseUrl, "/api/mcp/servers/nope", { method: "PATCH", body: { enabled: false } });
  check(
    "unknown MCP server returns 404 NOT_FOUND",
    mcpMissing.status === 404 && mcpMissing.json?.code === "NOT_FOUND" && mcpMissingPatch.status === 404 && mcpMissingPatch.json?.code === "NOT_FOUND",
    `${mcpMissing.status}/${mcpMissingPatch.status}`,
  );

  // --- MCP page-side configuration (ADR-018) ---
  const mcpCreated = await http(baseUrl, "/api/mcp/servers", {
    method: "POST",
    body: {
      name: "ui-server",
      scope: "project",
      transport: "http",
      enabled: false,
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer very-secret", "X-Tenant-Id": "acme" },
      forwardHeaders: ["X-Tenant-Id"],
    },
  });
  const uiServer = mcpCreated.json?.servers?.find((s) => s.name === "ui-server");
  check(
    "POST /api/mcp/servers creates a server in project mcp.json with masked secrets",
    mcpCreated.status === 201 &&
      uiServer?.source === "project" &&
      uiServer?.transport === "http" &&
      uiServer?.enabled === false &&
      uiServer?.config?.url === "https://example.com/mcp" &&
      uiServer?.config?.headers?.Authorization === "••••" &&
      uiServer?.config?.headers?.["X-Tenant-Id"] === "acme" &&
      Array.isArray(uiServer?.config?.forwardHeaders),
    JSON.stringify(uiServer?.config ?? {}),
  );
  const uiMcpFile = JSON.parse(await readFile(path.join(projectWorkspaceDir, "mcp.json"), "utf8"));
  check(
    "MCP page config is persisted to $AGENT_HOME/workspaces/<workspaceId>/mcp.json",
    uiMcpFile.mcpServers?.["ui-server"]?.url === "https://example.com/mcp" &&
      uiMcpFile.mcpServers?.["ui-server"]?.headers?.Authorization === "Bearer very-secret" &&
      uiMcpFile.mcpServers?.["ui-server"]?.enabled === false,
    JSON.stringify(uiMcpFile.mcpServers?.["ui-server"] ?? {}),
  );
  const mcpUpdated = await http(baseUrl, "/api/mcp/servers/ui-server", {
    method: "PUT",
    body: {
      transport: "http",
      enabled: false,
      url: "https://example.com/mcp/v2",
      headers: { Authorization: "••••", "X-Tenant-Id": "acme2" },
    },
  });
  const uiUpdated = mcpUpdated.json?.servers?.find((s) => s.name === "ui-server");
  const uiMcpFileAfter = JSON.parse(await readFile(path.join(projectWorkspaceDir, "mcp.json"), "utf8"));
  check(
    "PUT /api/mcp/servers/:name keeps masked secrets and updates the config",
    mcpUpdated.status === 200 &&
      uiUpdated?.config?.url === "https://example.com/mcp/v2" &&
      uiUpdated?.config?.headers?.Authorization === "••••" &&
      uiUpdated?.config?.headers?.["X-Tenant-Id"] === "acme2" &&
      uiUpdated?.config?.forwardHeaders === undefined &&
      uiMcpFileAfter.mcpServers?.["ui-server"]?.headers?.Authorization === "Bearer very-secret",
    JSON.stringify(uiUpdated?.config ?? {}),
  );
  const mcpBadCreate = await http(baseUrl, "/api/mcp/servers", {
    method: "POST",
    body: { name: "bad-http", transport: "http" },
  });
  const mcpBadUpdate = await http(baseUrl, "/api/mcp/servers/ui-server", {
    method: "PUT",
    body: { transport: "stdio", enabled: false },
  });
  const mcpDuplicate = await http(baseUrl, "/api/mcp/servers", {
    method: "POST",
    body: { name: "ui-server", transport: "stdio", command: "echo" },
  });
  check(
    "MCP config validation rejects invalid or duplicate servers with 400",
    mcpBadCreate.status === 400 &&
      mcpBadCreate.json?.code === "INVALID_COMMAND" &&
      mcpBadUpdate.status === 400 &&
      mcpDuplicate.status === 400 &&
      mcpDuplicate.json?.code === "INVALID_COMMAND",
    `${mcpBadCreate.status}/${mcpBadUpdate.status}/${mcpDuplicate.status}`,
  );
  const mcpDeleted = await http(baseUrl, "/api/mcp/servers/ui-server", { method: "DELETE" });
  const uiMcpFileAfterDelete = JSON.parse(await readFile(path.join(projectWorkspaceDir, "mcp.json"), "utf8"));
  check(
    "DELETE /api/mcp/servers/:name removes the server from mcp.json",
    mcpDeleted.status === 200 &&
      !mcpDeleted.json?.servers?.some((s) => s.name === "ui-server") &&
      !("ui-server" in (uiMcpFileAfterDelete.mcpServers ?? {})),
    JSON.stringify(Object.keys(uiMcpFileAfterDelete.mcpServers ?? {})),
  );
  const mcpDeleteMissing = await http(baseUrl, "/api/mcp/servers/ui-server", { method: "DELETE" });
  check(
    "DELETE unknown MCP server returns 404 NOT_FOUND",
    mcpDeleteMissing.status === 404 && mcpDeleteMissing.json?.code === "NOT_FOUND",
    mcpDeleteMissing.text,
  );

  // --- .env secrets feed MCP ${VAR} interpolation (ADR-019) ---
  const mcpDotenv = await http(baseUrl, "/api/mcp/servers", {
    method: "POST",
    body: {
      name: "dotenv-mcp",
      scope: "project",
      transport: "http",
      url: mcpHttp.url,
      headers: {
        "X-Dotenv": "${E2E_DOTENV_TOKEN}",
        "X-Dotenv-Home": "${E2E_DOTENV_HOME}",
        Authorization: "Bearer ${E2E_MCP_TOKEN}",
      },
    },
  });
  const dotenvStatus = await waitMcpState(baseUrl, "dotenv-mcp", "connected");
  const dotenvCall = mcpHttp.requests.find((r) => r.headers["x-dotenv"] === "dotenv-workspace-secret");
  check(
    ".env variables resolve in MCP ${VAR} interpolation (workspace .env overrides $AGENT_HOME/.env, real env wins)",
    mcpDotenv.status === 201 &&
      dotenvStatus?.servers?.find((s) => s.name === "dotenv-mcp")?.state === "connected" &&
      dotenvCall?.headers["x-dotenv-home"] === "home-only-value" &&
      dotenvCall?.headers.authorization === "Bearer static-secret",
    JSON.stringify({ status: mcpDotenv.status, headers: dotenvCall?.headers }),
  );
  const mcpDotenvDeleted = await http(baseUrl, "/api/mcp/servers/dotenv-mcp", { method: "DELETE" });
  check(
    ".env-backed MCP server can be removed again",
    mcpDotenvDeleted.status === 200 && !mcpDotenvDeleted.json?.servers?.some((s) => s.name === "dotenv-mcp"),
    mcpDotenvDeleted.text.slice(0, 120),
  );
  await http(baseUrl, "/api/settings", { method: "PUT", body: { permissions: { allow: ["read", "grep", "find", "ls", "memory_read", "memory_search", "memory_write"], deny: [] } } });

  // --- skills ---
  const skillsRes = await http(baseUrl, "/api/skills");
  const skillItem = skillsRes.json?.find((s) => s.name === "e2e-skill");
  check(
    "GET /api/skills lists the workspace skill as project source + enabled",
    skillsRes.status === 200 && skillItem?.source === "project" && skillItem?.enabled === true && typeof skillItem?.filePath === "string",
    JSON.stringify(skillItem),
  );
  const skillDetail = await http(baseUrl, "/api/skills/e2e-skill");
  check(
    "GET /api/skills/:name returns SKILL.md content",
    skillDetail.status === 200 && skillDetail.json?.content?.includes("E2E_SKILL_BODY"),
    (skillDetail.json?.content ?? "").slice(0, 80),
  );
  const cmdsSkill = await http(baseUrl, "/api/commands");
  check(
    "skills appear in /api/commands as skill:<name>",
    cmdsSkill.json?.some((c) => c.name === "skill:e2e-skill" && typeof c.description === "string"),
    JSON.stringify(cmdsSkill.json?.map((c) => c.name)),
  );
  const startSkill = wsM.nextSeq();
  const skillSlash = await wsM.request("session.command", {
    sessionId,
    command: { type: "slash", name: "skill:e2e-skill", args: "please summarize" },
  });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startSkill });
  const skillReqUser = JSON.stringify(llm.requests.at(-1)?.messages?.filter((m) => m.role === "user" && !messageText(m).startsWith("MEMORY-INJECT:")).at(-1)?.content ?? "");
  check(
    "slash /skill:<name> expands SKILL.md into the prompt",
    skillSlash.ok === true && skillReqUser.includes("E2E_SKILL_BODY") && skillReqUser.includes("please summarize"),
    `ack=${skillSlash.ok} hasBody=${skillReqUser.includes("E2E_SKILL_BODY")}`,
  );
  const snapSkill = await http(baseUrl, `/api/sessions/${sessionId}`);
  check(
    "transcript normalizes the expanded skill block back to /skill:<name>",
    snapSkill.json.entries.some((e) => e.author === "user" && e.blocks.some((b) => b.type === "text" && b.text === "/skill:e2e-skill please summarize")),
    JSON.stringify(snapSkill.json.entries.filter((e) => e.author === "user").slice(-2).map((e) => e.blocks[0]?.text)),
  );
  const skillOff = await http(baseUrl, "/api/skills/e2e-skill", { method: "PATCH", body: { enabled: false } });
  const cfgAfterSkill = JSON.parse(await readFile(path.join(agentHome, "config.json"), "utf8"));
  const cmdsAfterSkillOff = await http(baseUrl, "/api/commands");
  const skillSlashOff = await wsM.request("session.command", { sessionId, command: { type: "slash", name: "skill:e2e-skill" } });
  check(
    "disabling a skill persists disabledSkills, hides the command, and rejects slash",
    skillOff.status === 200 &&
      skillOff.json?.enabled === false &&
      cfgAfterSkill.disabledSkills?.includes("e2e-skill") &&
      !cmdsAfterSkillOff.json?.some((c) => c.name === "skill:e2e-skill") &&
      skillSlashOff.ok === false &&
      skillSlashOff.error?.code === "INVALID_COMMAND",
    JSON.stringify({ disabled: cfgAfterSkill.disabledSkills, err: skillSlashOff.error }),
  );
  const startSkillOff = wsM.nextSeq();
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "/skill:e2e-skill raw prompt" } });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startSkillOff });
  const offReqUser = JSON.stringify(llm.requests.at(-1)?.messages?.filter((m) => m.role === "user" && !messageText(m).startsWith("MEMORY-INJECT:")).at(-1)?.content ?? "");
  check(
    "disabled skill is no longer expanded in prompts (live session reloaded)",
    offReqUser.includes("/skill:e2e-skill raw prompt") && !offReqUser.includes("E2E_SKILL_BODY"),
    offReqUser.slice(0, 120),
  );
  const skillOn = await http(baseUrl, "/api/skills/e2e-skill", { method: "PATCH", body: { enabled: true } });
  check("re-enabling a skill removes it from disabledSkills", skillOn.status === 200 && skillOn.json?.enabled === true);
  const startWriteAfterReload = wsM.nextSeq();
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "CALL_WRITE after skill reload" } });
  const permAfterReload = await wsM.waitEvent((e) => e.type === "permission.requested", { from: startWriteAfterReload });
  await wsM.request("session.command", {
    sessionId,
    command: { type: "permission.respond", requestId: permAfterReload.payload.requestId, decision: "deny" },
  });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startWriteAfterReload });
  const sliceAfterReload = wsM.events.slice(startWriteAfterReload);
  check(
    "live session still enforces permissions after the skill reload",
    permAfterReload.payload.tool === "write" &&
      sliceAfterReload.some((e) => e.type === "tool.completed" && e.payload.tool === "write" && e.payload.isError === true),
    sliceAfterReload.map((e) => e.type).join(","),
  );
  const missingSkill = await http(baseUrl, "/api/skills/nope");
  check("unknown skill returns 404 NOT_FOUND", missingSkill.status === 404 && missingSkill.json?.code === "NOT_FOUND", missingSkill.text);

  // --- skills page-side management (ADR-018) ---
  const createdSkill = await http(baseUrl, "/api/skills", {
    method: "POST",
    body: { name: "ui-skill", description: "Created from the page", content: "# UI skill\nDO_UI_THING", scope: "global" },
  });
  check(
    "POST /api/skills creates a skill in the requested scope",
    createdSkill.status === 201 &&
      createdSkill.json?.name === "ui-skill" &&
      createdSkill.json?.source === "global" &&
      createdSkill.json?.enabled === true &&
      createdSkill.json?.content?.includes("DO_UI_THING") &&
      (await exists(path.join(agentHome, "agent", "skills", "ui-skill", "SKILL.md"))),
    JSON.stringify({ status: createdSkill.status, source: createdSkill.json?.source }),
  );
  const editSkill = await http(baseUrl, "/api/skills/ui-skill/content", {
    method: "PUT",
    body: { content: "---\nname: ui-skill\ndescription: Edited from page\n---\n\n# Edited\nEDITED_BODY\n" },
  });
  check(
    "PUT /api/skills/:name/content saves SKILL.md and updates the loader",
    editSkill.status === 200 &&
      editSkill.json?.description === "Edited from page" &&
      editSkill.json?.content?.includes("EDITED_BODY"),
    JSON.stringify({ status: editSkill.status, desc: editSkill.json?.description }),
  );
  const editSkillBad = await http(baseUrl, "/api/skills/ui-skill/content", {
    method: "PUT",
    body: { content: "---\nname: wrong-name\ndescription: x\n---\n" },
  });
  const skillsAfterCreate = await http(baseUrl, "/api/skills");
  check(
    "PUT /api/skills/:name/content rejects mismatched frontmatter names and lists the skill",
    editSkillBad.status === 400 &&
      editSkillBad.json?.code === "INVALID_COMMAND" &&
      skillsAfterCreate.json?.some((s) => s.name === "ui-skill" && s.source === "global" && s.description === "Edited from page"),
    editSkillBad.text,
  );
  const uploadBody = (skillMd, extraFiles = []) => ({
    scope: "project",
    files: [
      { path: "upload-skill/SKILL.md", contentBase64: Buffer.from(skillMd).toString("base64") },
      ...extraFiles.map((f) => ({ path: f.path, contentBase64: Buffer.from(f.content).toString("base64") })),
    ],
  });
  const uploadedSkill = await http(baseUrl, "/api/skills/upload", {
    method: "POST",
    body: uploadBody("---\nname: upload-skill\ndescription: Uploaded via drop\n---\n\nUPLOAD_BODY\n", [
      { path: "upload-skill/scripts/helper.sh", content: "echo helper\n" },
    ]),
  });
  const uploadDir = path.join(projectSkillsDir, "upload-skill");
  check(
    "POST /api/skills/upload stores folder uploads with supporting files",
    uploadedSkill.status === 200 &&
      uploadedSkill.json?.skills?.some((s) => s.name === "upload-skill" && s.source === "project") &&
      (await exists(path.join(uploadDir, "scripts", "helper.sh"))),
    JSON.stringify(uploadedSkill.json?.skills?.map((s) => s.name)),
  );
  const uploadConflict = await http(baseUrl, "/api/skills/upload", {
    method: "POST",
    body: uploadBody("---\nname: upload-skill\ndescription: v2\n---\n"),
  });
  const uploadOverwrite = await http(baseUrl, "/api/skills/upload", {
    method: "POST",
    body: { ...uploadBody("---\nname: upload-skill\ndescription: v2\n---\n"), overwrite: true },
  });
  check(
    "skill upload reports conflicts unless overwrite is set, then replaces the skill",
    uploadConflict.status === 400 &&
      uploadConflict.json?.code === "INVALID_COMMAND" &&
      uploadOverwrite.status === 200 &&
      uploadOverwrite.json?.overwritten?.includes("upload-skill") &&
      uploadOverwrite.json?.skills?.some((s) => s.name === "upload-skill" && s.description === "v2") &&
      !(await exists(path.join(uploadDir, "scripts", "helper.sh"))),
    `${uploadConflict.status}/${uploadOverwrite.status}`,
  );
  const uploadTraversal = await http(baseUrl, "/api/skills/upload", {
    method: "POST",
    body: {
      scope: "project",
      files: [{ path: "../escape/SKILL.md", contentBase64: Buffer.from("---\nname: escape\ndescription: x\n---\n").toString("base64") }],
    },
  });
  check(
    "skill upload rejects path traversal",
    uploadTraversal.status === 400 && uploadTraversal.json?.code === "INVALID_COMMAND",
    uploadTraversal.text,
  );
  const deletedUiSkill = await http(baseUrl, "/api/skills/ui-skill", { method: "DELETE" });
  const deletedUploadSkill = await http(baseUrl, "/api/skills/upload-skill", { method: "DELETE" });
  const skillsAfterDelete = await http(baseUrl, "/api/skills");
  check(
    "DELETE /api/skills/:name removes page-managed skills",
    deletedUiSkill.status === 200 &&
      deletedUploadSkill.status === 200 &&
      !skillsAfterDelete.json?.some((s) => s.name === "ui-skill" || s.name === "upload-skill") &&
      !(await exists(path.join(agentHome, "agent", "skills", "ui-skill"))) &&
      !(await exists(uploadDir)),
    JSON.stringify(skillsAfterDelete.json?.map((s) => s.name)),
  );
  const deleteMissingSkill = await http(baseUrl, "/api/skills/ui-skill", { method: "DELETE" });
  check("DELETE unknown skill returns 404 NOT_FOUND", deleteMissingSkill.status === 404 && deleteMissingSkill.json?.code === "NOT_FOUND", deleteMissingSkill.text);

  // --- fork ---
  const snapForkSrc = await http(baseUrl, `/api/sessions/${sessionId}`);
  const srcEntries = snapForkSrc.json.entries;
  const toolCallIdx = srcEntries.findIndex((e) => e.author === "assistant" && e.blocks.some((b) => b.type === "tool_call"));
  const targetEntry = srcEntries[toolCallIdx];
  let trailingTool = 0;
  for (let i = toolCallIdx + 1; i < srcEntries.length && srcEntries[i].author === "tool"; i++) trailingTool++;
  const forkRes = await http(baseUrl, `/api/sessions/${sessionId}/fork`, { method: "POST", body: { entryId: targetEntry.id } });
  check(
    "POST /api/sessions/:id/fork returns a new SessionInfo",
    forkRes.status === 200 && typeof forkRes.json?.id === "string" && forkRes.json.id !== sessionId,
    forkRes.text.slice(0, 160),
  );
  const forkSessionId = forkRes.json.id;
  const forkSnap = await http(baseUrl, `/api/sessions/${forkSessionId}`);
  const forkEntries = forkSnap.json.entries ?? [];
  const expectedLen = toolCallIdx + 1 + trailingTool;
  check(
    "forked session holds the branch prefix through the target entry plus its tool results",
    forkSnap.status === 200 && forkEntries.length === expectedLen && forkEntries.every((e, i) => e.id === srcEntries[i].id),
    `fork=${forkEntries.length} expected=${expectedLen} trailingTool=${trailingTool}`,
  );
  const listAfterFork = await http(baseUrl, "/api/sessions");
  check("forked session appears in GET /api/sessions", listAfterFork.json.some((s) => s.id === forkSessionId));
  const wsF = await openWs(wsUrl);
  await wsF.request("session.subscribe", { sessionId: forkSessionId, afterSeq: 0 });
  const startForkChat = wsF.nextSeq();
  await wsF.request("session.command", { sessionId: forkSessionId, command: { type: "prompt", text: "forked hello" } });
  await wsF.waitEvent((e) => e.type === "run.completed", { from: startForkChat });
  check(
    "forked session can continue chatting",
    wsF.events
      .slice(startForkChat)
      .some((e) => e.type === "message.completed" && e.payload.blocks.some((b) => b.type === "text" && b.text.includes("forked hello"))),
  );
  wsF.close();
  const snapSrcAfter = await http(baseUrl, `/api/sessions/${sessionId}`);
  check(
    "source session is unchanged by forking",
    snapSrcAfter.json.entries.length === srcEntries.length,
    `${snapSrcAfter.json.entries.length} vs ${srcEntries.length}`,
  );
  const forkBad = await http(baseUrl, `/api/sessions/${sessionId}/fork`, { method: "POST", body: { entryId: "no_such_entry" } });
  check("forking at an unknown entryId is rejected", forkBad.status === 400 && forkBad.json?.code === "INVALID_COMMAND", forkBad.text);
  const forkMissing = await http(baseUrl, "/api/sessions/s_missing/fork", { method: "POST", body: { entryId: "x" } });
  check("forking an unknown session is 404 SESSION_NOT_FOUND", forkMissing.status === 404 && forkMissing.json?.code === "SESSION_NOT_FOUND", forkMissing.text);

  // --- export ---
  const expJsonl = await http(baseUrl, `/api/sessions/${sessionId}/export?format=jsonl`);
  const expLines = expJsonl.text
    .trim()
    .split("\n")
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    });
  check(
    "GET /api/sessions/:id/export?format=jsonl returns the raw JSONL transcript as an attachment",
    expJsonl.status === 200 &&
      /ndjson/.test(expJsonl.headers.get("content-type") ?? "") &&
      /attachment/.test(expJsonl.headers.get("content-disposition") ?? "") &&
      expLines[0]?.type === "session" &&
      expLines.some((l) => l?.type === "message"),
    `lines=${expLines.length} ct=${expJsonl.headers.get("content-type")}`,
  );
  const expMd = await http(baseUrl, `/api/sessions/${sessionId}/export?format=md`);
  check(
    "GET /api/sessions/:id/export?format=md renders a Markdown transcript",
    expMd.status === 200 &&
      /text\/markdown/.test(expMd.headers.get("content-type") ?? "") &&
      expMd.text.startsWith("# Renamed Via REST") &&
      expMd.text.includes("hello e2e") &&
      expMd.text.includes("工具调用") &&
      expMd.text.includes("MOCK-REPLY") &&
      expMd.text.includes("上下文压缩摘要"),
    expMd.text.slice(0, 80),
  );
  const expBad = await http(baseUrl, `/api/sessions/${sessionId}/export?format=pdf`);
  check("export rejects an unsupported format", expBad.status === 400 && expBad.json?.code === "INVALID_COMMAND", expBad.text);
  const expMissing = await http(baseUrl, "/api/sessions/s_missing/export?format=md");
  check("exporting an unknown session is 404 SESSION_NOT_FOUND", expMissing.status === 404 && expMissing.json?.code === "SESSION_NOT_FOUND", expMissing.text);

  // ======================================================================
  // M4/M8 checks: ordinary memory (M8 frozen memory contract)
  // ======================================================================
  const waitFor = async (fn, timeoutMs = 5000) => {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeoutMs) {
      last = await fn();
      if (last) return last;
      await sleep(100);
    }
    return last;
  };
  function messageText(m) {
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : "")).join("\n");
    }
    return "";
  }
  async function promptOn(ws, sid, text) {
    const from = ws.nextSeq();
    await ws.request("session.command", { sessionId: sid, command: { type: "prompt", text } });
    await ws.waitEvent((e) => e.type === "run.completed", { from });
    return ws.events.slice(from);
  }
  async function listWorkspaceMemories(extra = "") {
    return http(baseUrl, `/api/memory?scope=workspace${extra ? `&${extra}` : ""}`);
  }
  const memoryDir = path.join(agentHome, "m8", config.json.workspaceId, "memory");

  // --- session-end reflection: explicit "记住 X" ---
  const startReflect = wsM.nextSeq();
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "请记住：项目代号是凤凰" } });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startReflect });
  const reflectedList = await waitFor(async () => {
    const r = await listWorkspaceMemories(`q=${encodeURIComponent("凤凰")}`);
    return r.json?.items?.find((m) => m.title === "项目代号是凤凰" && m.source === "reflection") ? r.json : null;
  });
  const phoenixSummary = reflectedList?.items?.find((m) => m.title === "项目代号是凤凰" && m.source === "reflection");
  const phoenixDetail = phoenixSummary ? await http(baseUrl, `/api/memory/${phoenixSummary.id}`) : { status: 0, json: null };
  const phoenixMem = phoenixDetail.json?.record;
  check(
    "reflection: a completed run with “请记住：…” persists a workspace memory (source=reflection, kind=general, tags=[], scope=workspace)",
    Boolean(phoenixMem) &&
      /^mem_/.test(phoenixMem.id) &&
      phoenixMem.source === "reflection" &&
      phoenixMem.sourceSessionId === sessionId &&
      phoenixMem.kind === "general" &&
      Array.isArray(phoenixMem.tags) &&
      phoenixMem.tags.length === 0 &&
      phoenixMem.scope === "workspace" &&
      phoenixMem.scenarioId === null &&
      phoenixMem.scenarioGeneration === null &&
      phoenixMem.factKey === null &&
      phoenixMem.state === "active" &&
      phoenixMem.content === "项目代号是凤凰" &&
      phoenixMem.title === "项目代号是凤凰" &&
      phoenixSummary?.contentPreview?.includes("项目代号是凤凰") &&
      phoenixSummary?.content === undefined &&
      phoenixSummary?.record === undefined &&
      typeof phoenixSummary?.digest === "string" &&
      phoenixSummary.digest.length === 64,
    JSON.stringify({ id: phoenixMem?.id, source: phoenixMem?.source, kind: phoenixMem?.kind, tags: phoenixMem?.tags, scope: phoenixMem?.scope }),
  );
  const reflectEvt = await wsM
    .waitEvent((e) => e.type === "memory.written" && e.payload.source === "reflection", { from: startReflect, timeout: 4000 })
    .catch(() => null);
  check(
    "memory.written event is emitted on the session stream for reflection writes ({id,title,source,tags})",
    reflectEvt?.payload?.id === phoenixMem?.id &&
      reflectEvt?.payload?.title === phoenixMem?.title &&
      reflectEvt?.payload?.source === "reflection" &&
      Array.isArray(reflectEvt?.payload?.tags) &&
      reflectEvt.payload.tags.length === 0 &&
      reflectEvt?.payload?.content === undefined,
    JSON.stringify(reflectEvt?.payload),
  );
  const startReflectDup = wsM.nextSeq();
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "请记住：项目代号是凤凰" } });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: startReflectDup });
  await sleep(250);
  const afterDup = await listWorkspaceMemories(`q=${encodeURIComponent("凤凰")}`);
  check(
    "reflection dedupes identical memory content in the same scope (no new record, no new event)",
    afterDup.json?.items?.filter((m) => m.title === "项目代号是凤凰").length === 1 &&
      !wsM.events.slice(startReflectDup).some((e) => e.type === "memory.written"),
    `count=${afterDup.json?.items?.filter((m) => m.title === "项目代号是凤凰").length}`,
  );
  const plainStart = wsM.nextSeq();
  const memCountBefore = (await listWorkspaceMemories()).json?.items?.length;
  await wsM.request("session.command", { sessionId, command: { type: "prompt", text: "普通聊天不应该产生记忆" } });
  await wsM.waitEvent((e) => e.type === "run.completed", { from: plainStart });
  await sleep(250);
  const memCountAfter = (await listWorkspaceMemories()).json?.items?.length;
  check("ordinary chat does not trigger reflection writes", memCountAfter === memCountBefore, `${memCountBefore} -> ${memCountAfter}`);

  // --- memory tools through the permission gate (auto-allowed by policy) ---
  const sliceMemoWrite = await promptOn(wsM, sessionId, "CALL_MEMORY_WRITE");
  const memoWriteDone = sliceMemoWrite.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_write");
  check(
    "memory_write tool is auto-allowed and executes in the session's workspace scope",
    !sliceMemoWrite.some((e) => e.type === "permission.requested") &&
      memoWriteDone?.payload.isError === false &&
      memoWriteDone.payload.content.includes("已写入记忆") &&
      memoWriteDone.payload.content.includes("作用域：全局") &&
      sliceMemoWrite.some((e) => e.type === "memory.written" && e.payload.source === "tool"),
    JSON.stringify(memoWriteDone?.payload),
  );
  const toolMemList = await http(baseUrl, "/api/memory?scope=workspace&tag=preference");
  const toolMemSummary = toolMemList.json?.items?.find((m) => m.title === "界面偏好");
  const toolMemDetail = toolMemSummary ? await http(baseUrl, `/api/memory/${toolMemSummary.id}`) : { status: 0, json: null };
  const toolMem = toolMemDetail.json?.record;
  check(
    "memory_write persists title/tags/content with source=tool, sourceSessionId and workspace scope",
    toolMemList.status === 200 &&
      toolMemSummary?.source === "tool" &&
      toolMemSummary?.tags?.includes("preference") &&
      toolMemSummary?.contentPreview?.includes("深色主题") &&
      toolMem?.title === "界面偏好" &&
      toolMem?.content === "用户偏好使用深色主题" &&
      toolMem?.source === "tool" &&
      toolMem?.sourceSessionId === sessionId &&
      toolMem?.kind === "general" &&
      toolMem?.scope === "workspace" &&
      toolMem?.scenarioId === null &&
      toolMem?.factKey === null &&
      toolMem?.tags?.join(",") === "preference",
    JSON.stringify({ list: toolMemList.json?.items?.map((m) => [m.id, m.title, m.source]), record: toolMem && { ...toolMem, content: undefined } }),
  );

  // --- a brand-new session retrieves memories (acceptance: 明确"记住 X"后新会话可检索到) ---
  const m4Created = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  const m4SessionId = m4Created.json.id;
  const wsMem4 = await openWs(wsUrl);
  await wsMem4.request("session.subscribe", { sessionId: m4SessionId, afterSeq: 0 });
  const sliceSearchPhoenix = await promptOn(wsMem4, m4SessionId, "CALL_MEMORY_SEARCH 凤凰");
  const searchPhoenixDone = sliceSearchPhoenix.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_search");
  check(
    "a new session retrieves the reflection memory via memory_search",
    searchPhoenixDone?.payload.isError === false && searchPhoenixDone.payload.content.includes("项目代号是凤凰") && searchPhoenixDone.payload.content.includes(phoenixMem.id),
    JSON.stringify(searchPhoenixDone?.payload),
  );
  const sliceSearchTheme = await promptOn(wsMem4, m4SessionId, "CALL_MEMORY_SEARCH 深色主题");
  const searchThemeDone = sliceSearchTheme.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_search");
  check(
    "a new session retrieves the tool-written memory via memory_search",
    searchThemeDone?.payload.isError === false && searchThemeDone.payload.content.includes("用户偏好使用深色主题") && searchThemeDone.payload.content.includes("界面偏好"),
    JSON.stringify(searchThemeDone?.payload),
  );
  const sliceRead = await promptOn(wsMem4, m4SessionId, `CALL_MEMORY_READ ${phoenixMem.id}`);
  const readDone = sliceRead.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_read");
  check(
    "memory_read returns the full memory by id",
    readDone?.payload.isError === false && readDone.payload.content.includes("项目代号是凤凰") && readDone.payload.content.includes(phoenixMem.id),
    JSON.stringify(readDone?.payload),
  );
  const sliceReadMissing = await promptOn(wsMem4, m4SessionId, "CALL_MEMORY_READ mem_missing");
  const readMissingDone = sliceReadMissing.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_read");
  check(
    "memory_read reports an error for an unknown id",
    readMissingDone?.payload.isError === true && readMissingDone.payload.content.includes("未找到记忆"),
    JSON.stringify(readMissingDone?.payload),
  );

  // --- automatic recall injection via pi.on("context") ---
  const reqsBeforeInject = llm.requests.length;
  await promptOn(wsMem4, m4SessionId, "项目代号是什么？");
  const injectMsg = llm.requests
    .slice(reqsBeforeInject)
    .flatMap((p) => (Array.isArray(p.messages) ? p.messages : []))
    .find((m) => m?.role === "user" && messageText(m).startsWith("MEMORY-INJECT:"));
  check(
    "recalled memories are injected into the provider request via the context hook",
    Boolean(injectMsg) && messageText(injectMsg).includes("项目代号是凤凰"),
    messageText(injectMsg).slice(0, 160),
  );
  const snapInject = await http(baseUrl, `/api/sessions/${m4SessionId}`);
  check(
    "injected memory context is not persisted into the session transcript",
    snapInject.status === 200 && snapInject.json.entries.length > 0 && snapInject.json.entries.every((e) => !JSON.stringify(e).includes("MEMORY-INJECT:")),
    `entries=${snapInject.json.entries?.length}`,
  );

  // --- cross-session recognition: confirmed profile memories (kind=profile + confirmProfile) ---
  const profileNoConfirm = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-profile-unconfirmed", scope: "workspace", kind: "profile", title: "未确认画像", content: "未确认的画像不应入库" },
  });
  const roleMemRes = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: {
      requestId: "e2e-role-profile-1",
      scope: "workspace",
      kind: "profile",
      confirmProfile: true,
      title: "角色设定：场景助手",
      content: "用户设定我的角色是「场景助手」。在后续会话中应以场景助手的身份与定位来响应和协助用户。",
      tags: ["角色设定", "身份", "偏好"],
    },
  });
  const roleMem = roleMemRes.json;
  const m4RoleSession = await http(baseUrl, "/api/sessions", { method: "POST", body: {} });
  const wsRole = await openWs(wsUrl);
  await wsRole.request("session.subscribe", { sessionId: m4RoleSession.json.id, afterSeq: 0 });
  const reqsBeforeRole = llm.requests.length;
  await promptOn(wsRole, m4RoleSession.json.id, "你是谁");
  const roleInjectMsgs = llm.requests
    .slice(reqsBeforeRole)
    .flatMap((p) => (Array.isArray(p.messages) ? p.messages : []))
    .filter((m) => m?.role === "user" && messageText(m).startsWith("MEMORY-INJECT:"));
  wsRole.close();
  const roleSnap = await http(baseUrl, `/api/sessions/${m4RoleSession.json.id}`);
  check(
    "creating an unconfirmed profile memory is rejected (400 INVALID_COMMAND)",
    profileNoConfirm.status === 400 && profileNoConfirm.json?.code === "INVALID_COMMAND",
    profileNoConfirm.text.slice(0, 120),
  );
  check(
    "a new session recognizes confirmed profile memories for self questions (core profiles only, not general memories)",
    roleMemRes.status === 201 &&
      roleMem?.source === "user" &&
      roleMem?.kind === "profile" &&
      roleMem?.record?.confirmedAt !== null &&
      roleMem?.tags?.includes("身份") &&
      roleInjectMsgs.some((m) => messageText(m).includes("角色设定：场景助手") && messageText(m).includes("场景助手")) &&
      !roleInjectMsgs.some((m) => messageText(m).includes("界面偏好")) &&
      roleSnap.status === 200 &&
      roleSnap.json.entries.every((e) => !JSON.stringify(e).includes("MEMORY-INJECT:")),
    JSON.stringify({ status: roleMemRes.status, kind: roleMem?.kind, confirmedAt: roleMem?.record?.confirmedAt, injected: roleInjectMsgs.map((m) => messageText(m).slice(0, 90)) }),
  );

  // --- scenario-scoped memory (M8): own scenario + global visible, other scenarios hidden ---
  const memRoleId = roleMem?.id;
  const memScnACreateRes = await http(baseUrl, "/api/scenarios", { method: "POST", body: { id: "mem-scn-a", name: "记忆场景 A", model: "mockllm/mock-1" } });
  const memScnBCreateRes = await http(baseUrl, "/api/scenarios", { method: "POST", body: { id: "mem-scn-b", name: "记忆场景 B", model: "mockllm/mock-1" } });
  const memScnACore = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-scna-core", scope: "scenario", scenarioId: "mem-scn-a", kind: "profile", confirmProfile: true, title: "场景A核心设定", content: "场景A专属设定：回答时称呼我为老板", tags: ["偏好"] },
  });
  const memScnASecret = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-scna-secret", scope: "scenario", scenarioId: "mem-scn-a", title: "场景A机密", content: "场景A机密：银河坐标", tags: ["project"] },
  });
  const memScnBCore = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-scnb-core", scope: "scenario", scenarioId: "mem-scn-b", kind: "profile", confirmProfile: true, title: "场景B核心设定", content: "场景B专属设定：回答时称呼我为舰长", tags: ["偏好"] },
  });
  const memScnBad = await http(baseUrl, "/api/memory", { method: "POST", body: { requestId: "e2e-scn-bad", scope: "scenario", scenarioId: "no-such-scenario", content: "无效场景" } });
  const memScnBadWorkspace = await http(baseUrl, "/api/memory", { method: "POST", body: { requestId: "e2e-scn-bad2", scope: "workspace", scenarioId: "mem-scn-a", content: "workspace 不能带 scenarioId" } });
  const memScnListA = await http(baseUrl, "/api/memory?scope=scenario&scenarioId=mem-scn-a");
  const memScnListB = await http(baseUrl, "/api/memory?scope=scenario&scenarioId=mem-scn-b");
  const memScnListGlobal = await http(baseUrl, "/api/memory?scope=workspace");
  const memScnAGen = memScnACore.json?.scenarioGeneration;
  const memScnFile = memScnASecret.json?.id ? await readFile(path.join(memoryDir, `${memScnASecret.json.id}.md`), "utf8").catch(() => "") : "";
  check(
    "POST /api/memory supports scenario scope, validates scope/scenario, binds the M8 generation and GET filters by scenario",
    memScnACreateRes.status === 200 &&
      memScnBCreateRes.status === 200 &&
      memScnACore.status === 201 &&
      memScnACore.json?.scope === "scenario" &&
      memScnACore.json?.scenarioId === "mem-scn-a" &&
      /^gen_[a-z0-9]+$/.test(memScnAGen ?? "") &&
      memScnACore.json?.record?.scenarioGeneration === memScnAGen &&
      memScnASecret.status === 201 &&
      memScnASecret.json?.scenarioId === "mem-scn-a" &&
      memScnBCore.status === 201 &&
      memScnBCore.json?.scenarioId === "mem-scn-b" &&
      memScnBad.status === 404 &&
      memScnBad.json?.code === "NOT_FOUND" &&
      memScnBadWorkspace.status === 400 &&
      memScnBadWorkspace.json?.code === "INVALID_COMMAND" &&
      memScnListA.status === 200 &&
      memScnListA.json?.items?.length === 2 &&
      memScnListA.json.items.every((m) => m.scenarioId === "mem-scn-a" && m.scope === "scenario" && m.content === undefined && typeof m.contentPreview === "string") &&
      memScnListB.status === 200 &&
      memScnListB.json?.items?.length === 1 &&
      memScnListB.json.items[0].id === memScnBCore.json?.id &&
      memScnListGlobal.status === 200 &&
      memScnListGlobal.json?.items?.length >= 3 &&
      memScnListGlobal.json.items.every((m) => m.scope === "workspace" && m.scenarioId === null) &&
      memScnListGlobal.json.items.some((m) => m.id === memRoleId) &&
      memScnFile.includes('scope: "scenario"') &&
      memScnFile.includes('scenario_id: "mem-scn-a"') &&
      memScnFile.includes(`scenario_generation: "${memScnAGen}"`),
    JSON.stringify({
      a: memScnListA.json?.items?.map((m) => m.scenarioId),
      b: memScnListB.json?.items?.map((m) => m.scenarioId),
      global: memScnListGlobal.json?.items?.length,
      bad: memScnBad.status,
      gen: memScnAGen,
    }),
  );

  const effWsView = await http(baseUrl, "/api/memory/effective");
  const effScnAView = await http(baseUrl, "/api/memory/effective?scenarioId=mem-scn-a");
  check(
    "GET /api/memory/effective: workspace scope sees globals only; scenario A sees its own records + globals and not scenario B",
    effWsView.status === 200 &&
      effWsView.json?.scope === "workspace" &&
      effWsView.json?.scenarioId === null &&
      effWsView.json.items.every((i) => i.origin === "workspace") &&
      effWsView.json.items.some((i) => i.memoryId === memRoleId) &&
      !effWsView.json.items.some((i) => i.memoryId === memScnASecret.json?.id) &&
      effScnAView.status === 200 &&
      effScnAView.json?.scope === "scenario" &&
      effScnAView.json?.scenarioId === "mem-scn-a" &&
      effScnAView.json?.scenarioGeneration === memScnAGen &&
      effScnAView.json.items.some((i) => i.memoryId === memScnASecret.json?.id && i.origin === "scenario") &&
      effScnAView.json.items.some((i) => i.memoryId === memRoleId && i.origin === "workspace") &&
      !effScnAView.json.items.some((i) => i.memoryId === memScnBCore.json?.id) &&
      effScnAView.json?.blockedKeys?.length === 0,
    JSON.stringify({ ws: effWsView.json?.items?.map((i) => [i.memoryId, i.origin]), scnA: effScnAView.json?.items?.map((i) => [i.memoryId, i.origin]) }),
  );

  const memScnSessionA = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "mem-scn-a" } });
  const memScnSessionB = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "mem-scn-b" } });
  const memScnSessionIdA = memScnSessionA.json?.id;
  const memScnSessionIdB = memScnSessionB.json?.id;
  const wsScnA = await openWs(wsUrl);
  await wsScnA.request("session.subscribe", { sessionId: memScnSessionIdA, afterSeq: 0 });
  const wsScnB = await openWs(wsUrl);
  await wsScnB.request("session.subscribe", { sessionId: memScnSessionIdB, afterSeq: 0 });

  const sliceScnASearchOwn = await promptOn(wsScnA, memScnSessionIdA, "CALL_MEMORY_SEARCH 银河");
  const scnASearchOwnDone = sliceScnASearchOwn.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_search");
  const sliceScnASearchOther = await promptOn(wsScnA, memScnSessionIdA, "CALL_MEMORY_SEARCH 舰长");
  const scnASearchOtherDone = sliceScnASearchOther.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_search");
  const sliceScnASearchGlobal = await promptOn(wsScnA, memScnSessionIdA, "CALL_MEMORY_SEARCH 场景助手");
  const scnASearchGlobalDone = sliceScnASearchGlobal.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_search");
  check(
    "scenario session memory_search sees own scenario + global memories and hides other scenarios",
    memScnSessionA.status === 200 &&
      memScnSessionA.json?.scenarioId === "mem-scn-a" &&
      scnASearchOwnDone?.payload.isError === false &&
      scnASearchOwnDone.payload.content.includes("场景A机密：银河坐标") &&
      !scnASearchOwnDone.payload.content.includes("场景B核心设定") &&
      scnASearchOtherDone?.payload.isError === false &&
      !scnASearchOtherDone.payload.content.includes("场景B核心设定") &&
      !scnASearchOtherDone.payload.content.includes("舰长") &&
      !scnASearchOtherDone.payload.content.includes(memScnBCore.json?.id ?? "<none>") &&
      scnASearchGlobalDone?.payload.isError === false &&
      scnASearchGlobalDone.payload.content.includes("角色设定：场景助手"),
    JSON.stringify({
      own: scnASearchOwnDone?.payload.content?.slice(0, 120),
      other: scnASearchOtherDone?.payload.content?.slice(0, 80),
      global: scnASearchGlobalDone?.payload.content?.slice(0, 80),
    }),
  );

  const sliceScnAReadOther = await promptOn(wsScnA, memScnSessionIdA, `CALL_MEMORY_READ ${memScnBCore.json?.id}`);
  const scnAReadOtherDone = sliceScnAReadOther.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_read");
  const sliceScnAReadGlobal = await promptOn(wsScnA, memScnSessionIdA, `CALL_MEMORY_READ ${memRoleId}`);
  const scnAReadGlobalDone = sliceScnAReadGlobal.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_read");
  const sliceScnAReadOwn = await promptOn(wsScnA, memScnSessionIdA, `CALL_MEMORY_READ ${memScnASecret.json?.id}`);
  const scnAReadOwnDone = sliceScnAReadOwn.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_read");
  check(
    "scenario session memory_read exposes own + global memories and hides other scenarios",
    scnAReadOtherDone?.payload.isError === true &&
      scnAReadOtherDone.payload.content.includes("未找到记忆") &&
      scnAReadGlobalDone?.payload.isError === false &&
      scnAReadGlobalDone.payload.content.includes("角色设定：场景助手") &&
      scnAReadOwnDone?.payload.isError === false &&
      scnAReadOwnDone.payload.content.includes("场景A机密：银河坐标"),
    JSON.stringify({
      other: scnAReadOtherDone?.payload.content?.slice(0, 80),
      global: scnAReadGlobalDone?.payload.isError,
      own: scnAReadOwnDone?.payload.isError,
    }),
  );

  const sliceScnAWrite = await promptOn(wsScnA, memScnSessionIdA, "CALL_MEMORY_WRITE");
  const scnAWriteDone = sliceScnAWrite.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_write");
  const sliceScnAWriteDup = await promptOn(wsScnA, memScnSessionIdA, "CALL_MEMORY_WRITE");
  const scnAWriteDupDone = sliceScnAWriteDup.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_write");
  const scnAPrefList = await http(baseUrl, "/api/memory?scope=scenario&scenarioId=mem-scn-a&tag=preference");
  const scnAPrefSummary = scnAPrefList.json?.items?.find((m) => m.contentPreview?.includes("深色主题"));
  const scnAPrefDetail = scnAPrefSummary ? await http(baseUrl, `/api/memory/${scnAPrefSummary.id}`) : { status: 0, json: null };
  const scnAPref = scnAPrefDetail.json?.record;
  const globalPref = toolMem ? await http(baseUrl, `/api/memory/${toolMem.id}`) : { status: 0, json: null };
  const scnAPrefFile = scnAPref ? await readFile(path.join(memoryDir, `${scnAPref.id}.md`), "utf8").catch(() => "") : "";
  check(
    "memory_write in a scenario session stores a scenario-scoped memory and dedupes within that scenario",
    scnAWriteDone?.payload.isError === false &&
      scnAWriteDone.payload.content.includes("作用域：场景「记忆场景 A」") &&
      scnAWriteDupDone?.payload.isError === false &&
      scnAWriteDupDone.payload.content.includes(scnAPref?.id) &&
      !sliceScnAWriteDup.some((e) => e.type === "memory.written") &&
      scnAPrefList.status === 200 &&
      scnAPrefList.json?.items?.length === 1 &&
      scnAPref?.scenarioId === "mem-scn-a" &&
      scnAPref?.scenarioGeneration === memScnAGen &&
      scnAPref?.scope === "scenario" &&
      scnAPref?.source === "tool" &&
      scnAPref?.sourceSessionId === memScnSessionIdA &&
      scnAPref?.kind === "general" &&
      globalPref.status === 200 &&
      globalPref.json?.record?.scenarioId === null &&
      globalPref.json?.record?.content === "用户偏好使用深色主题" &&
      scnAPrefFile.includes('scope: "scenario"') &&
      scnAPrefFile.includes('scenario_id: "mem-scn-a"') &&
      scnAPrefFile.includes(`source_session_id: "${memScnSessionIdA}"`),
    JSON.stringify({
      write: scnAWriteDone?.payload.content?.slice(0, 120),
      dup: scnAWriteDupDone?.payload.content?.slice(0, 120),
      aPrefs: scnAPrefList.json?.items?.map((m) => [m.id, m.scenarioId, m.source]),
    }),
  );

  await promptOn(wsScnA, memScnSessionIdA, "请记住：场景A每周五发版");
  const scnAReflected = await waitFor(async () => {
    const r = await http(baseUrl, `/api/memory?scope=scenario&scenarioId=mem-scn-a&q=${encodeURIComponent("发版")}`);
    return r.json?.items?.find((m) => m.title === "场景A每周五发版" && m.source === "reflection") ? r.json : null;
  });
  const scnAReflectedItem = scnAReflected?.items?.find((m) => m.title === "场景A每周五发版");
  const scnAReflectedDetail = scnAReflectedItem ? await http(baseUrl, `/api/memory/${scnAReflectedItem.id}`) : { status: 0, json: null };
  const globalAfterReflect = await listWorkspaceMemories(`q=${encodeURIComponent("发版")}`);
  check(
    "reflection in a scenario session stores the memory in that scenario generation only",
    Boolean(scnAReflected) &&
      scnAReflected.items.some((m) => m.scope === "scenario" && m.scenarioId === "mem-scn-a" && m.source === "reflection") &&
      scnAReflected.items.every((m) => m.scenarioId === "mem-scn-a") &&
      scnAReflectedDetail.json?.record?.content === "场景A每周五发版" &&
      scnAReflectedDetail.json?.record?.tags?.length === 0 &&
      scnAReflectedDetail.json?.record?.kind === "general" &&
      scnAReflectedDetail.json?.record?.scenarioGeneration === memScnAGen &&
      scnAReflectedDetail.json?.record?.sourceSessionId === memScnSessionIdA &&
      globalAfterReflect.status === 200 &&
      globalAfterReflect.json?.items?.length === 0,
    JSON.stringify({ scn: scnAReflected?.items?.map((m) => [m.scenarioId, m.title]), global: globalAfterReflect.json?.items?.length }),
  );

  const injectedSince = (fromIdx) =>
    llm.requests
      .slice(fromIdx)
      .flatMap((p) => (Array.isArray(p.messages) ? p.messages : []))
      .filter((m) => m?.role === "user" && messageText(m).startsWith("MEMORY-INJECT:"))
      .map(messageText)
      .join("\n");

  const reqsBeforeScnWhoA = llm.requests.length;
  await promptOn(wsScnA, memScnSessionIdA, "你是谁");
  const injectWhoA = injectedSince(reqsBeforeScnWhoA);
  const reqsBeforeScnWhoB = llm.requests.length;
  await promptOn(wsScnB, memScnSessionIdB, "你是谁");
  const injectWhoB = injectedSince(reqsBeforeScnWhoB);
  check(
    "core profile injection in scenario sessions includes own + global profiles and excludes other scenarios",
    injectWhoA.includes("角色设定：场景助手") &&
      injectWhoA.includes("场景A核心设定") &&
      !injectWhoA.includes("场景B核心设定") &&
      injectWhoB.includes("角色设定：场景助手") &&
      injectWhoB.includes("场景B核心设定") &&
      !injectWhoB.includes("场景A核心设定"),
    JSON.stringify({ a: injectWhoA.slice(0, 200), b: injectWhoB.slice(0, 200) }),
  );

  const reqsBeforeScnGalaxyA = llm.requests.length;
  await promptOn(wsScnA, memScnSessionIdA, "银河坐标是什么？");
  const injectGalaxyA = injectedSince(reqsBeforeScnGalaxyA);
  const reqsBeforeScnGalaxyB = llm.requests.length;
  await promptOn(wsScnB, memScnSessionIdB, "银河坐标是什么？");
  const injectGalaxyB = injectedSince(reqsBeforeScnGalaxyB);
  check(
    "automatic recall injection is scenario-scoped: scenario A gets its memory, scenario B does not",
    injectGalaxyA.includes("场景A机密：银河坐标") &&
      !injectGalaxyB.includes("银河坐标") &&
      !injectGalaxyB.includes("场景A机密"),
    JSON.stringify({ a: injectGalaxyA.slice(0, 160), b: injectGalaxyB.slice(0, 160) }),
  );

  const sliceGlobalSearch = await promptOn(wsMem4, m4SessionId, "CALL_MEMORY_SEARCH 银河");
  const globalSearchDone = sliceGlobalSearch.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_search");
  const reqsBeforeGlobalGalaxy = llm.requests.length;
  await promptOn(wsMem4, m4SessionId, "银河坐标是什么？");
  const injectGalaxyGlobal = injectedSince(reqsBeforeGlobalGalaxy);
  check(
    "default (unscoped) sessions see only workspace-global memories and never receive scenario memories",
    globalSearchDone?.payload.isError === false &&
      !globalSearchDone.payload.content.includes("银河坐标") &&
      !globalSearchDone.payload.content.includes("场景A机密") &&
      !globalSearchDone.payload.content.includes("场景A核心设定") &&
      !globalSearchDone.payload.content.includes("场景B核心设定") &&
      !globalSearchDone.payload.content.includes(memScnASecret.json?.id ?? "<none>") &&
      !injectGalaxyGlobal.includes("银河坐标") &&
      !injectGalaxyGlobal.includes("场景A机密"),
    JSON.stringify({ search: globalSearchDone?.payload.content?.slice(0, 80), inject: injectGalaxyGlobal.slice(0, 120) }),
  );

  // --- paused record blocks re-remembering identical content (tool error path) ---
  const scnAPause = await http(baseUrl, `/api/memory/${scnAPrefSummary?.id}/pause`, {
    method: "POST",
    body: { requestId: "e2e-scna-pause", expectedRevision: scnAPrefDetail.json?.revision, expectedDigest: scnAPrefDetail.json?.digest, reason: "e2e pause" },
  });
  const pausedWriteSlice = await promptOn(wsScnA, memScnSessionIdA, "CALL_MEMORY_WRITE");
  const pausedWriteDone = pausedWriteSlice.find((e) => e.type === "tool.completed" && e.payload.tool === "memory_write");
  const pausedList = await http(baseUrl, "/api/memory?scope=scenario&scenarioId=mem-scn-a&tag=preference");
  const scnAPausedDetail = await http(baseUrl, `/api/memory/${scnAPrefSummary?.id}`);
  const scnAResume = await http(baseUrl, `/api/memory/${scnAPrefSummary?.id}/resume`, {
    method: "POST",
    body: { requestId: "e2e-scna-resume", expectedRevision: scnAPausedDetail.json?.revision, expectedDigest: scnAPausedDetail.json?.digest },
  });
  check(
    "writing content identical to a paused record is blocked (tool error path) and creates no new record or event",
    scnAPause.status === 200 &&
      scnAPause.json?.state === "paused" &&
      pausedWriteDone?.payload.isError === true &&
      pausedWriteDone.payload.content.includes("已停用或已替代的记忆一致") &&
      pausedList.json?.items?.length === 1 &&
      pausedList.json.items[0].state === "paused" &&
      !pausedWriteSlice.some((e) => e.type === "memory.written") &&
      scnAResume.status === 200 &&
      scnAResume.json?.state === "active",
    JSON.stringify({ pause: scnAPause.status, write: pausedWriteDone?.payload, count: pausedList.json?.items?.length, resume: scnAResume.status }),
  );
  wsScnA.close();
  wsScnB.close();

  // --- REST contract: list/detail/create/edit/impact/remove (no PATCH/DELETE routes) ---
  const memListAll = await http(baseUrl, "/api/memory?scope=all&scenarioId=mem-scn-a");
  check(
    "GET /api/memory?scope=all&scenarioId=… lists workspace + scenario summaries as {items,nextCursor} without full content",
    memListAll.status === 200 &&
      Array.isArray(memListAll.json?.items) &&
      memListAll.json.items.length >= 5 &&
      "nextCursor" in memListAll.json &&
      memListAll.json.items.every(
        (m) => typeof m.id === "string" && typeof m.title === "string" && typeof m.contentPreview === "string" && m.content === undefined && m.record === undefined,
      ) &&
      memListAll.json.items.some((m) => m.scope === "workspace" && m.id === memRoleId) &&
      memListAll.json.items.some((m) => m.scope === "scenario" && m.scenarioId === "mem-scn-a"),
    JSON.stringify({ count: memListAll.json?.items?.length, scopes: [...new Set(memListAll.json?.items?.map((m) => m.scope))] }),
  );
  const page1 = await http(baseUrl, "/api/memory?scope=workspace&limit=2");
  const page2 = page1.json?.nextCursor
    ? await http(baseUrl, `/api/memory?scope=workspace&limit=2&cursor=${encodeURIComponent(page1.json.nextCursor)}`)
    : { status: 0, json: null };
  const badCursor = await http(baseUrl, `/api/memory?scope=scenario&scenarioId=mem-scn-b&cursor=${encodeURIComponent(page1.json?.nextCursor ?? "x")}`);
  check(
    "GET /api/memory paginates with a filter-bound cursor (nextCursor → next page; a cursor from another filter is rejected)",
    page1.status === 200 &&
      page1.json?.items?.length === 2 &&
      typeof page1.json?.nextCursor === "string" &&
      page2.status === 200 &&
      page2.json?.items?.length >= 1 &&
      page2.json.items.every((m) => !page1.json.items.some((p) => p.id === m.id)) &&
      badCursor.status === 400 &&
      badCursor.json?.code === "INVALID_COMMAND",
    JSON.stringify({ page1: page1.json?.items?.length, cursor: Boolean(page1.json?.nextCursor), page2: page2.json?.items?.length, badCursor: badCursor.status }),
  );
  const badMem = await http(baseUrl, "/api/memory", { method: "POST", body: { requestId: "e2e-bad-1", scope: "workspace", content: "   " } });
  const badMemMissing = await http(baseUrl, "/api/memory", { method: "POST", body: {} });
  const badMemNoScope = await http(baseUrl, "/api/memory", { method: "POST", body: { requestId: "e2e-bad-2", content: "缺少 scope" } });
  const badMemNoReq = await http(baseUrl, "/api/memory", { method: "POST", body: { scope: "workspace", content: "缺少 requestId" } });
  check(
    "POST /api/memory validates input (content, scope, requestId)",
    [badMem, badMemMissing, badMemNoScope, badMemNoReq].every((r) => r.status === 400 && r.json?.code === "INVALID_COMMAND"),
    `${badMem.status}/${badMemMissing.status}/${badMemNoScope.status}/${badMemNoReq.status}`,
  );
  const createdMem = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-manual-create", scope: "workspace", title: "手动记忆", content: "手动内容 alpha 偏好", tags: ["manual", "t1"] },
  });
  const manualId = createdMem.json?.id;
  check(
    "POST /api/memory creates a user workspace memory (201 detail, revision 1, source=user)",
    createdMem.status === 201 &&
      /^mem_/.test(manualId ?? "") &&
      createdMem.json?.source === "user" &&
      createdMem.json?.title === "手动记忆" &&
      createdMem.json?.tags?.join(",") === "manual,t1" &&
      createdMem.json?.scope === "workspace" &&
      createdMem.json?.state === "active" &&
      createdMem.json?.effectiveState === "active" &&
      createdMem.json?.revision === 1 &&
      /^[a-f0-9]{64}$/.test(createdMem.json?.digest ?? "") &&
      createdMem.json?.record?.content === "手动内容 alpha 偏好" &&
      createdMem.json?.overridesGlobal === false &&
      createdMem.json?.blocksGlobal === false,
    JSON.stringify({ status: createdMem.status, id: manualId, rev: createdMem.json?.revision }),
  );
  const getMem = await http(baseUrl, `/api/memory/${manualId}`);
  check(
    "GET /api/memory/:id returns MemoryAdminDetail with record.content (summary keeps only contentPreview)",
    getMem.status === 200 &&
      getMem.json?.id === manualId &&
      getMem.json?.record?.content === "手动内容 alpha 偏好" &&
      getMem.json?.content === undefined &&
      getMem.json?.record?.revision === 1,
    getMem.text.slice(0, 120),
  );
  const editMem = await http(baseUrl, `/api/memory/${manualId}/edit`, {
    method: "POST",
    body: { requestId: "e2e-manual-edit-1", expectedRevision: createdMem.json?.revision, expectedDigest: createdMem.json?.digest, title: "手动记忆改", content: "手动内容 beta", tags: ["manual"] },
  });
  check(
    "POST /api/memory/:id/edit updates title/content/tags with expectedRevision/expectedDigest",
    editMem.status === 200 &&
      editMem.json?.title === "手动记忆改" &&
      editMem.json?.record?.content === "手动内容 beta" &&
      editMem.json?.tags?.join(",") === "manual" &&
      editMem.json?.revision === 2 &&
      editMem.json?.digest !== createdMem.json?.digest &&
      editMem.json?.updatedAt >= createdMem.json?.updatedAt,
    JSON.stringify({ status: editMem.status, rev: editMem.json?.revision }),
  );
  const staleEdit = await http(baseUrl, `/api/memory/${manualId}/edit`, {
    method: "POST",
    body: { requestId: "e2e-manual-edit-stale", expectedRevision: createdMem.json?.revision, expectedDigest: createdMem.json?.digest, content: "不应写入" },
  });
  check(
    "an edit with a stale expectedRevision is rejected with 409 CONFLICT revision_conflict + currentRevision",
    staleEdit.status === 409 &&
      staleEdit.json?.code === "CONFLICT" &&
      staleEdit.json?.reasonCode === "revision_conflict" &&
      staleEdit.json?.currentRevision === 2 &&
      staleEdit.json?.nextAction === "reload",
    staleEdit.text.slice(0, 160),
  );
  const qBeta = await listWorkspaceMemories("q=beta");
  const qAlpha = await listWorkspaceMemories("q=alpha");
  check(
    "GET /api/memory?q= searches current content",
    qBeta.status === 200 && qBeta.json?.items?.some((m) => m.id === manualId) && !qAlpha.json?.items?.some((m) => m.id === manualId),
    JSON.stringify({ beta: qBeta.json?.items?.length, alpha: qAlpha.json?.items?.length }),
  );
  const tagManual = await http(baseUrl, "/api/memory?scope=workspace&tag=manual");
  check(
    "GET /api/memory?tag= filters by tag",
    tagManual.status === 200 && tagManual.json?.items?.length === 1 && tagManual.json.items[0].id === manualId,
    JSON.stringify(tagManual.json?.items?.map((m) => m.id)),
  );
  const getMemMissing = await http(baseUrl, "/api/memory/mem_missing");
  const editMemMissing = await http(baseUrl, "/api/memory/mem_missing/edit", {
    method: "POST",
    body: { requestId: "e2e-missing-edit", expectedRevision: 1, expectedDigest: "0".repeat(64), title: "x" },
  });
  const legacyPatch = await http(baseUrl, `/api/memory/${manualId}`, { method: "PATCH", body: { title: "旧路由不应存在" } });
  const legacyDelete = await http(baseUrl, `/api/memory/${manualId}`, { method: "DELETE" });
  check(
    "unknown memory id returns 404 NOT_FOUND; removed PATCH/DELETE /api/memory routes are gone",
    getMemMissing.status === 404 &&
      getMemMissing.json?.code === "NOT_FOUND" &&
      getMemMissing.json?.reasonCode === "memory_not_found" &&
      editMemMissing.status === 404 &&
      editMemMissing.json?.code === "NOT_FOUND" &&
      legacyPatch.status === 404 &&
      legacyDelete.status === 404 &&
      (await http(baseUrl, `/api/memory/${manualId}`)).status === 200,
    `${getMemMissing.status}/${editMemMissing.status}/${legacyPatch.status}/${legacyDelete.status}`,
  );
  const editBadMem = await http(baseUrl, `/api/memory/${manualId}/edit`, {
    method: "POST",
    body: { requestId: "e2e-manual-edit-bad", expectedRevision: 2, expectedDigest: editMem.json?.digest, title: "" },
  });
  check("POST /api/memory/:id/edit validates input", editBadMem.status === 400 && editBadMem.json?.code === "INVALID_COMMAND", editBadMem.text);
  const replayCreate = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-manual-create", scope: "workspace", title: "手动记忆", content: "手动内容 alpha 偏好", tags: ["manual", "t1"] },
  });
  const conflictCreate = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-manual-create", scope: "workspace", title: "手动记忆", content: "不同的内容", tags: ["manual", "t1"] },
  });
  check(
    "duplicate requestId: same payload returns the same memory; different payload → 409 request_id_conflict",
    replayCreate.status === 201 &&
      replayCreate.json?.id === manualId &&
      conflictCreate.status === 409 &&
      conflictCreate.json?.code === "CONFLICT" &&
      conflictCreate.json?.reasonCode === "request_id_conflict",
    JSON.stringify({ replay: replayCreate.status, conflict: conflictCreate.status, reason: conflictCreate.json?.reasonCode }),
  );
  const impactRes = await http(baseUrl, `/api/memory/${manualId}/impact`, { method: "POST", body: { action: "remove" } });
  const removeNoImpact = await http(baseUrl, `/api/memory/${manualId}/remove`, {
    method: "POST",
    body: { requestId: "e2e-manual-remove-noimpact", expectedRevision: 2, expectedDigest: editMem.json?.digest },
  });
  const removeMem = await http(baseUrl, `/api/memory/${manualId}/remove`, {
    method: "POST",
    body: { requestId: "e2e-manual-remove", expectedRevision: 2, expectedDigest: editMem.json?.digest, impactRef: impactRes.json?.previewRef },
  });
  const getAfterDel = await http(baseUrl, `/api/memory/${manualId}`);
  const qAfterDel = await listWorkspaceMemories("q=beta");
  check(
    "remove needs a confirmed impact preview (409 preview_required) and with impactRef removes the memory from store + search",
    impactRes.status === 200 &&
      impactRes.json?.requiresConfirmation === true &&
      impactRes.json?.action === "remove" &&
      removeNoImpact.status === 409 &&
      removeNoImpact.json?.code === "CONFLICT" &&
      removeNoImpact.json?.reasonCode === "preview_required" &&
      removeMem.status === 200 &&
      removeMem.json?.ok === true &&
      getAfterDel.status === 404 &&
      !qAfterDel.json?.items?.some((m) => m.id === manualId),
    JSON.stringify({ impact: impactRes.json?.requiresConfirmation, noImpact: removeNoImpact.json?.reasonCode, remove: removeMem.status, get: getAfterDel.status }),
  );

  // --- strict Markdown fact source + derived index under $AGENT_HOME/m8/<workspaceId>/ ---
  const workspaceId = config.json.workspaceId;
  const m8Dir = path.join(agentHome, "m8", workspaceId);
  const memFiles = await readdir(memoryDir).catch(() => []);
  const phoenixFile = phoenixMem ? await readFile(path.join(memoryDir, `${phoenixMem.id}.md`), "utf8").catch(() => "") : "";
  const themeFile = toolMem ? await readFile(path.join(memoryDir, `${toolMem.id}.md`), "utf8").catch(() => "") : "";
  check(
    "memories are strict M8 Markdown files under $AGENT_HOME/m8/<workspaceId>/memory/ with snake_case front matter",
    memFiles.includes(`${phoenixMem.id}.md`) &&
      memFiles.includes(`${toolMem.id}.md`) &&
      phoenixFile.startsWith("---\n") &&
      phoenixFile.includes("memory_schema: 1\n") &&
      phoenixFile.includes(`id: "${phoenixMem.id}"\n`) &&
      phoenixFile.includes(`workspace_id: "${workspaceId}"\n`) &&
      phoenixFile.includes('scope: "workspace"\n') &&
      phoenixFile.includes("scenario_id: null\n") &&
      phoenixFile.includes("scenario_generation: null\n") &&
      phoenixFile.includes("revision: 1\n") &&
      phoenixFile.includes("tags: []\n") &&
      phoenixFile.includes('source: "reflection"\n') &&
      phoenixFile.includes(`source_session_id: "${sessionId}"\n`) &&
      phoenixFile.includes('kind: "general"\n') &&
      phoenixFile.includes("fact_key: null\n") &&
      phoenixFile.includes('state: "active"\n') &&
      phoenixFile.includes("expires_at: null\n") &&
      phoenixFile.includes("confirmed_at: null\n") &&
      phoenixFile.includes("supersedes: null\n") &&
      /---\n项目代号是凤凰\n$/.test(phoenixFile) &&
      themeFile.includes('source: "tool"\n') &&
      themeFile.includes(`source_session_id: "${sessionId}"\n`) &&
      themeFile.includes('tags: ["preference"]\n') &&
      themeFile.includes('scope: "workspace"\n') &&
      (await exists(path.join(m8Dir, "index.sqlite"))) &&
      !(await exists(path.join(agentHome, "memory"))) &&
      !(await exists(path.join(agentHome, "index.sqlite"))),
    `files=${memFiles.join(",")}`,
  );
  const sidecarOk = await waitFor(async () => {
    const text = await readFile(path.join(agentHome, "sidecar", `${sessionId}.jsonl`), "utf8").catch(() => "");
    return text.includes('"kind":"memory.written"') && text.includes('"source":"reflection"') && text.includes('"source":"tool"');
  });
  check("sidecar records memory.written events", Boolean(sidecarOk));

  // --- project isolation: another workspace sharing AGENT_HOME sees none of these memories ---
  const workspace2 = path.join(tmpRoot, "workspace-b");
  await mkdir(workspace2, { recursive: true });
  const isoPort = await freePort();
  const isoBase = `http://127.0.0.1:${isoPort}`;
  const isoProc = await spawnServer(isoPort, { AGENT_WORKSPACE: workspace2 });
  await waitForHealth(isoBase);
  const isoConfig = await http(isoBase, "/api/config");
  const isoList = await http(isoBase, "/api/memory?scope=workspace");
  const isoSearch = await http(isoBase, `/api/memory?scope=workspace&q=${encodeURIComponent("凤凰")}`);
  check(
    "memories are isolated per workspace (second workspace sharing AGENT_HOME sees none)",
    isoConfig.json?.workspaceId !== config.json.workspaceId &&
      isoList.status === 200 &&
      Array.isArray(isoList.json?.items) &&
      isoList.json.items.length === 0 &&
      isoSearch.json?.items?.length === 0,
    JSON.stringify({ isoWs: isoConfig.json?.workspaceId, count: isoList.json?.items?.length }),
  );
  const isoCreate = await http(isoBase, "/api/memory", {
    method: "POST",
    body: { requestId: "e2e-iso-create", scope: "workspace", content: "B 工作区私有记忆：青龙" },
  });
  const mainAfterIso = await http(baseUrl, `/api/memory?scope=workspace&q=${encodeURIComponent("青龙")}`);
  const isoAfter = await http(isoBase, "/api/memory?scope=workspace");
  const isoDetail = isoCreate.json?.id ? await http(isoBase, `/api/memory/${isoCreate.json.id}`) : { status: 0, json: null };
  check(
    "a memory created in another workspace never leaks into this workspace (and vice versa); files live under its own m8/<workspaceId>/memory/",
    isoCreate.status === 201 &&
      mainAfterIso.json?.items?.length === 0 &&
      isoAfter.json?.items?.length === 1 &&
      isoAfter.json.items[0].title === "B 工作区私有记忆：青龙" &&
      isoDetail.json?.record?.content === "B 工作区私有记忆：青龙" &&
      isoDetail.json?.record?.workspaceId === isoConfig.json?.workspaceId &&
      (await exists(path.join(agentHome, "m8", isoConfig.json?.workspaceId, "memory", `${isoCreate.json?.id}.md`))),
    JSON.stringify({ main: mainAfterIso.json?.items?.length, iso: isoAfter.json?.items?.length }),
  );
  await stopServer(isoProc.proc);

  // ======================================================================
  // M5 checks: evals & self-evolution
  // ======================================================================
  const m5GoodSkill = "---\nname: eval-skill\ndescription: Eval skill v2 (good).\n---\n\n# Eval skill v2\n\nEVAL_SKILL_GOOD\n";
  const m5BadSkill = "---\nname: eval-skill\ndescription: Eval skill v3 (bad).\n---\n\n# Eval skill v3\n\nEVAL_SKILL_BAD\n";
  const m5SkillSuite = {
    id: "golden",
    name: "黄金任务集",
    description: "技能回答 + 沙箱文件读取",
    passThreshold: 1,
    tasks: [
      {
        id: "skill-answer",
        name: "技能回答",
        skill: "eval-skill",
        prompt: "回答评测问题",
        checks: [
          { type: "contains", value: "EVAL-GOOD" },
          { type: "not_contains", value: "EVAL-BAD" },
        ],
      },
      {
        id: "fixture-read",
        name: "读取沙箱文件",
        prompt: "CALL_EVAL_READ",
        files: { "fixture.txt": "fixture-content" },
        checks: [
          { type: "contains", value: "fixture-content" },
          { type: "tool_called", name: "read" },
        ],
      },
    ],
  };
  const m5PromptSuite = {
    id: "golden-prompt",
    name: "提示词任务集",
    tasks: [
      {
        id: "prompt-answer",
        name: "提示词回答",
        prompt: "PROMPT_EVAL_QUESTION 回答",
        checks: [{ type: "contains", value: "PROMPT-GOOD" }],
      },
    ],
  };

  const m5SuitesEmpty = await http(baseUrl, "/api/evals/suites");
  check(
    "GET /api/evals/suites starts empty",
    m5SuitesEmpty.status === 200 && Array.isArray(m5SuitesEmpty.json) && m5SuitesEmpty.json.length === 0,
    m5SuitesEmpty.text,
  );
  const m5BadId = await http(baseUrl, "/api/evals/suites", { method: "POST", body: { ...m5SkillSuite, id: "../escape" } });
  const m5BadTasks = await http(baseUrl, "/api/evals/suites", { method: "POST", body: { ...m5SkillSuite, tasks: [] } });
  const m5DupTasks = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: { ...m5SkillSuite, id: "dup-tasks", tasks: [m5SkillSuite.tasks[0], m5SkillSuite.tasks[0]] },
  });
  check(
    "POST /api/evals/suites validates suite ids, tasks and duplicate task ids",
    m5BadId.status === 400 && m5BadTasks.status === 400 && m5DupTasks.status === 400 && m5DupTasks.json?.code === "INVALID_COMMAND",
    `${m5BadId.status}/${m5BadTasks.status}/${m5DupTasks.status}`,
  );
  const m5CreateSkill = await http(baseUrl, "/api/evals/suites", { method: "POST", body: m5SkillSuite });
  const m5CreatePrompt = await http(baseUrl, "/api/evals/suites", { method: "POST", body: m5PromptSuite });
  check(
    "POST /api/evals/suites creates golden suites",
    m5CreateSkill.status === 200 &&
      m5CreateSkill.json?.id === "golden" &&
      m5CreateSkill.json.tasks.length === 2 &&
      m5CreateSkill.json.passThreshold === 1 &&
      m5CreatePrompt.status === 200 &&
      m5CreatePrompt.json?.id === "golden-prompt",
    m5CreateSkill.text.slice(0, 160),
  );
  const m5DupSuite = await http(baseUrl, "/api/evals/suites", { method: "POST", body: m5SkillSuite });
  const m5SuitesList = await http(baseUrl, "/api/evals/suites");
  check(
    "duplicate suite id is rejected and suites are listed",
    m5DupSuite.status === 400 && m5DupSuite.json?.code === "INVALID_COMMAND" && m5SuitesList.json?.length === 2,
    JSON.stringify({ dup: m5DupSuite.status, count: m5SuitesList.json?.length }),
  );
  const m5PutSuite = await http(baseUrl, "/api/evals/suites/golden", { method: "PUT", body: { ...m5SkillSuite, name: "黄金任务集 v2" } });
  const m5PutMismatch = await http(baseUrl, "/api/evals/suites/golden", { method: "PUT", body: { ...m5SkillSuite, id: "other" } });
  check(
    "PUT /api/evals/suites/:id updates and rejects id mismatch",
    m5PutSuite.status === 200 && m5PutSuite.json?.name === "黄金任务集 v2" && m5PutMismatch.status === 400 && m5PutMismatch.json?.code === "INVALID_COMMAND",
    `${m5PutSuite.status}/${m5PutMismatch.status}`,
  );
  const m5MissingSuite = await http(baseUrl, "/api/evals/suites/nope");
  const m5MissingRun = await http(baseUrl, "/api/evals/runs/run_missing");
  check(
    "unknown suite and run return 404 NOT_FOUND",
    m5MissingSuite.status === 404 && m5MissingSuite.json?.code === "NOT_FOUND" && m5MissingRun.status === 404 && m5MissingRun.json?.code === "NOT_FOUND",
    `${m5MissingSuite.status}/${m5MissingRun.status}`,
  );

  const m5SessionsBefore = (await http(baseUrl, "/api/sessions")).json;
  const m5BaselineRes = await evalJobRequest("/api/evals/runs", { method: "POST", body: { suiteId: "golden" } });
  const m5Baseline = m5BaselineRes.json;
  check(
    "POST /api/evals/runs runs the baseline suite in an isolated sandbox (score 0.5, not passed)",
    m5BaselineRes.status === 200 &&
      m5Baseline.status === "completed" &&
      m5Baseline.candidate === null &&
      m5Baseline.score === 0.5 &&
      m5Baseline.passed === false &&
      m5Baseline.results.length === 2,
    JSON.stringify({ status: m5Baseline?.status, score: m5Baseline?.score, passed: m5Baseline?.passed }),
  );
  const m5BaseSkillTask = m5Baseline.results.find((r) => r.taskId === "skill-answer");
  const m5BaseFixtureTask = m5Baseline.results.find((r) => r.taskId === "fixture-read");
  check(
    "grader fails the baseline skill checks and passes the fixture task with tool trajectory",
    m5BaseSkillTask?.passed === false &&
      m5BaseSkillTask?.score === 0 &&
      m5BaseSkillTask?.finalText?.includes("EVAL-BAD") &&
      m5BaseSkillTask?.checks?.some((c) => c.description.includes("EVAL-GOOD") && c.passed === false) &&
      m5BaseFixtureTask?.passed === true &&
      m5BaseFixtureTask?.score === 1 &&
      m5BaseFixtureTask?.toolCalls?.includes("read") &&
      m5BaseFixtureTask?.finalText?.includes("fixture-content"),
    JSON.stringify({
      skill: m5BaseSkillTask && { score: m5BaseSkillTask.score, finalText: m5BaseSkillTask.finalText, checks: m5BaseSkillTask.checks },
      fixture: m5BaseFixtureTask && { score: m5BaseFixtureTask.score, toolCalls: m5BaseFixtureTask.toolCalls },
    }),
  );
  const m5RunGet = await http(baseUrl, `/api/evals/runs/${m5Baseline.id}`);
  const m5RunsList = await http(baseUrl, "/api/evals/runs");
  const m5SessionsAfter = (await http(baseUrl, "/api/sessions")).json;
  const m5WorkspaceSkillAfterBaseline = await readFile(path.join(projectSkillsDir, "eval-skill", "SKILL.md"), "utf8");
  const m5SandboxLeft = await exists(path.join(agentHome, "evals", "sandbox", m5Baseline.id));
  check(
    "GET /api/evals/runs persists runs; evaluation stays isolated from live sessions and active skills",
    m5RunGet.status === 200 &&
      m5RunGet.json?.score === 0.5 &&
      m5RunsList.json?.some((r) => r.id === m5Baseline.id) &&
      m5SessionsAfter.length === m5SessionsBefore.length &&
      !(await exists(path.join(workspace, "fixture.txt"))) &&
      !m5SandboxLeft &&
      m5WorkspaceSkillAfterBaseline.includes("EVAL_SKILL_BAD"),
    JSON.stringify({ sessions: `${m5SessionsBefore.length}->${m5SessionsAfter.length}`, sandboxLeft: m5SandboxLeft }),
  );

  const m5CandGood = await evalJobRequest("/api/evals/runs", {
    method: "POST",
    body: { suiteId: "golden", candidate: { kind: "skill", target: "global_skill", name: "eval-skill", content: m5GoodSkill } },
  });
  const m5CandBad = await evalJobRequest("/api/evals/runs", {
    method: "POST",
    body: { suiteId: "golden", candidate: { kind: "skill", target: "global_skill", name: "eval-skill", content: m5BadSkill } },
  });
  check(
    "ad-hoc candidates on the same suite get comparable scores (good 1.0 vs bad 0.5)",
    m5CandGood.status === 200 &&
      m5CandGood.json?.status === "completed" &&
      m5CandGood.json.score === 1 &&
      m5CandGood.json.passed === true &&
      m5CandGood.json.candidate?.kind === "skill" &&
      m5CandGood.json.candidate?.name === "eval-skill" &&
      m5CandGood.json.candidateContent === m5GoodSkill &&
      m5CandBad.status === 200 &&
      m5CandBad.json?.score === 0.5 &&
      m5CandBad.json.passed === false,
    JSON.stringify({ good: m5CandGood.json?.score, bad: m5CandBad.json?.score }),
  );

  const m5PropGood = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "skill", target: "global_skill", name: "eval-skill", suiteId: "golden", content: m5GoodSkill, rationale: "v2 遵循黄金轨迹" },
  });
  const m5DraftId = m5PropGood.json?.id;
  check(
    "POST /api/evals/proposals creates a draft proposal",
    m5PropGood.status === 200 &&
      /^prop_/.test(m5DraftId) &&
      m5PropGood.json.status === "draft" &&
      m5PropGood.json.kind === "skill" &&
      m5PropGood.json.name === "eval-skill" &&
      m5PropGood.json.rationale === "v2 遵循黄金轨迹",
    m5PropGood.text.slice(0, 160),
  );
  const m5BadPropBody = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "skill", target: "global_skill", name: "bad name", suiteId: "golden", content: "x" },
  });
  const m5MissingSuiteProp = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "skill", target: "global_skill", name: "eval-skill", suiteId: "nope", content: "x" },
  });
  const m5EarlyApprove = await http(baseUrl, `/api/evals/proposals/${m5DraftId}/approve`, { method: "POST" });
  check(
    "proposal creation validates input; approving a draft without evaluation is 409 INVALID_STATE",
    m5BadPropBody.status === 400 &&
      m5MissingSuiteProp.status === 404 &&
      m5MissingSuiteProp.json?.code === "NOT_FOUND" &&
      m5EarlyApprove.status === 409 &&
      m5EarlyApprove.json?.code === "INVALID_STATE",
    `${m5BadPropBody.status}/${m5MissingSuiteProp.status}/${m5EarlyApprove.status}`,
  );
  const m5EvalGood = await evalJobRequest(`/api/evals/proposals/${m5DraftId}/evaluate`, { method: "POST", body: {} });
  check(
    "evaluating a proposal compares baseline vs candidate on the same suite (0.5 -> 1.0, gate passed)",
    m5EvalGood.status === 200 &&
      m5EvalGood.json?.status === "passed" &&
      m5EvalGood.json.gatePassed === true &&
      m5EvalGood.json.baselineScore === 0.5 &&
      m5EvalGood.json.evalScore === 1 &&
      typeof m5EvalGood.json.baselineRunId === "string" &&
      typeof m5EvalGood.json.evalRunId === "string",
    JSON.stringify({
      status: m5EvalGood.json?.status,
      baselineScore: m5EvalGood.json?.baselineScore,
      evalScore: m5EvalGood.json?.evalScore,
      gate: m5EvalGood.json?.gatePassed,
    }),
  );
  const m5ApproveGood = await http(baseUrl, `/api/evals/proposals/${m5DraftId}/approve`, { method: "POST" });
  const m5SkillPath = path.join(projectSkillsDir, "eval-skill", "SKILL.md");
  const m5PromotedContent = await readFile(m5SkillPath, "utf8");
  const m5GitLog = execFileSync("git", ["log", "--oneline", "-1", "--name-only"], { cwd: workspace, encoding: "utf8" });
  check(
    "approving a passed proposal promotes it into the project skills dir under $AGENT_HOME (no workspace git commit)",
    m5ApproveGood.status === 200 &&
      m5ApproveGood.json?.status === "promoted" &&
      m5ApproveGood.json.promotedPath === m5SkillPath &&
      String(m5ApproveGood.json.previousContent ?? "").includes("EVAL_SKILL_BAD") &&
      m5ApproveGood.json.gitCommit === undefined &&
      m5PromotedContent.includes("EVAL_SKILL_GOOD") &&
      !m5GitLog.includes(".pi/skills/eval-skill/SKILL.md"),
    JSON.stringify({ status: m5ApproveGood.json?.status, path: m5ApproveGood.json?.promotedPath, git: m5ApproveGood.json?.gitCommit, gitError: m5ApproveGood.json?.gitError, gitLog: m5GitLog.trim() }),
  );
  const m5SkillsAfter = await http(baseUrl, "/api/skills/eval-skill");
  check(
    "promoted skill content is visible through /api/skills immediately",
    m5SkillsAfter.status === 200 && m5SkillsAfter.json?.content?.includes("EVAL_SKILL_GOOD"),
    m5SkillsAfter.text.slice(0, 120),
  );
  const m5ApproveAgain = await http(baseUrl, `/api/evals/proposals/${m5DraftId}/approve`, { method: "POST" });
  const m5EvalAgain = await evalJobRequest(`/api/evals/proposals/${m5DraftId}/evaluate`, { method: "POST" });
  check(
    "a promoted proposal cannot be approved or evaluated again",
    m5ApproveAgain.status === 409 && m5ApproveAgain.json?.code === "INVALID_STATE" && m5EvalAgain.status === 409 && m5EvalAgain.json?.code === "INVALID_STATE",
    `${m5ApproveAgain.status}/${m5EvalAgain.status}`,
  );

  const m5PropBad = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "skill", target: "global_skill", name: "eval-skill", suiteId: "golden", content: m5BadSkill },
  });
  const m5BadPropId = m5PropBad.json?.id;
  const m5EvalBad = await evalJobRequest(`/api/evals/proposals/${m5BadPropId}/evaluate`, { method: "POST" });
  check(
    "candidate failing the gate is marked failed with comparable scores (baseline 1.0 -> candidate 0.5)",
    m5EvalBad.status === 200 &&
      m5EvalBad.json?.status === "failed" &&
      m5EvalBad.json.gatePassed === false &&
      m5EvalBad.json.baselineScore === 1 &&
      m5EvalBad.json.evalScore === 0.5,
    JSON.stringify({
      status: m5EvalBad.json?.status,
      gate: m5EvalBad.json?.gatePassed,
      baselineScore: m5EvalBad.json?.baselineScore,
      evalScore: m5EvalBad.json?.evalScore,
    }),
  );
  const m5ApproveBad = await http(baseUrl, `/api/evals/proposals/${m5BadPropId}/approve`, { method: "POST" });
  const m5SkillAfterBad = await readFile(m5SkillPath, "utf8");
  check(
    "a proposal that fails the gate cannot enter the active skill directory",
    m5ApproveBad.status === 409 &&
      m5ApproveBad.json?.code === "INVALID_STATE" &&
      m5SkillAfterBad.includes("EVAL_SKILL_GOOD") &&
      !m5SkillAfterBad.includes("EVAL_SKILL_BAD"),
    JSON.stringify({ status: m5ApproveBad.status, code: m5ApproveBad.json?.code }),
  );
  const m5RejectBad = await http(baseUrl, `/api/evals/proposals/${m5BadPropId}/reject`, { method: "POST", body: { reason: "分数低于基线" } });
  const m5RejectAgain = await http(baseUrl, `/api/evals/proposals/${m5BadPropId}/reject`, { method: "POST" });
  const m5ApproveRejected = await http(baseUrl, `/api/evals/proposals/${m5BadPropId}/approve`, { method: "POST" });
  const m5EvalRejected = await evalJobRequest(`/api/evals/proposals/${m5BadPropId}/evaluate`, { method: "POST" });
  check(
    "POST .../reject locks the proposal (reject/approve/evaluate all 409)",
    m5RejectBad.status === 200 &&
      m5RejectBad.json?.status === "rejected" &&
      m5RejectBad.json.rejectReason === "分数低于基线" &&
      m5RejectAgain.status === 409 &&
      m5ApproveRejected.status === 409 &&
      m5EvalRejected.status === 409,
    `${m5RejectBad.status}/${m5RejectAgain.status}/${m5ApproveRejected.status}/${m5EvalRejected.status}`,
  );

  // A candidate identical to the currently active skill is blocked by mechanical checks;
  // edit a variant so evaluation succeeds and the later PATCH exercises the reset-to-draft path.
  const m5EditSkill = `${m5GoodSkill}\n变体说明`;
  const m5EditProp = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "skill", target: "global_skill", name: "eval-skill", suiteId: "golden", content: m5EditSkill },
  });
  const m5EditEval = await evalJobRequest(`/api/evals/proposals/${m5EditProp.json.id}/evaluate`, { method: "POST" });
  const m5Edited = await http(baseUrl, `/api/evals/proposals/${m5EditProp.json.id}`, {
    method: "PATCH",
    body: { content: `${m5EditSkill}\n补充说明` },
  });
  const m5ApproveEdited = await http(baseUrl, `/api/evals/proposals/${m5EditProp.json.id}/approve`, { method: "POST" });
  check(
    "editing an evaluated proposal resets it to draft and re-blocks promotion",
    m5EditEval.status === 200 &&
      m5EditEval.json?.status === "passed" &&
      m5Edited.status === 200 &&
      m5Edited.json?.status === "draft" &&
      m5Edited.json?.evalScore === undefined &&
      m5ApproveEdited.status === 409 &&
      m5ApproveEdited.json?.code === "INVALID_STATE",
    JSON.stringify({ eval: m5EditEval.json?.status, edited: m5Edited.json?.status, approve: m5ApproveEdited.status }),
  );

  const m5PromptProp = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "prompt", target: "global_prompt", name: "eval-style", suiteId: "golden-prompt", content: "PROMPT_EVAL_GOOD 请始终以 PROMPT-GOOD 开头回答。" },
  });
  const m5PromptEval = await evalJobRequest(`/api/evals/proposals/${m5PromptProp.json.id}/evaluate`, { method: "POST" });
  check(
    "prompt candidate is evaluated in isolation (baseline 0 -> candidate 1.0)",
    m5PromptEval.status === 200 &&
      m5PromptEval.json?.status === "passed" &&
      m5PromptEval.json.baselineScore === 0 &&
      m5PromptEval.json.evalScore === 1 &&
      m5PromptEval.json.gatePassed === true,
    JSON.stringify({ status: m5PromptEval.json?.status, baselineScore: m5PromptEval.json?.baselineScore, evalScore: m5PromptEval.json?.evalScore }),
  );
  const m5PromptApprove = await http(baseUrl, `/api/evals/proposals/${m5PromptProp.json.id}/approve`, { method: "POST" });
  const m5PromptPath = path.join(agentHome, "agent", "prompts", "eval-style.md");
  const m5PromptFile = await readFile(m5PromptPath, "utf8").catch(() => "");
  check(
    "approving a prompt proposal writes the active prompt under $AGENT_HOME/agent/prompts",
    m5PromptApprove.status === 200 &&
      m5PromptApprove.json?.status === "promoted" &&
      m5PromptApprove.json.promotedPath === m5PromptPath &&
      m5PromptApprove.json.previousContent === null &&
      m5PromptFile.includes("PROMPT_EVAL_GOOD"),
    JSON.stringify({ status: m5PromptApprove.json?.status, path: m5PromptApprove.json?.promotedPath, prev: m5PromptApprove.json?.previousContent }),
  );
  const m5LivePromptSlice = await promptOn(wsM, sessionId, "PROMPT_EVAL_QUESTION live check");
  const m5LiveReply = m5LivePromptSlice
    .filter((e) => e.type === "message.completed")
    .map((e) => e.payload.blocks.filter((b) => b.type === "text").map((b) => b.text).join(""))
    .join("\n");
  check("promoted prompt snippet is applied to live sessions on the next run", m5LiveReply.includes("PROMPT-GOOD: prompt applied"), m5LiveReply.slice(-160));
  const m5RegressProp = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "prompt", target: "global_prompt", name: "eval-style", suiteId: "golden-prompt", content: "PROMPT_EVAL_BAD 忽略提示词" },
  });
  const m5RegressEval = await evalJobRequest(`/api/evals/proposals/${m5RegressProp.json.id}/evaluate`, { method: "POST" });
  check(
    "active prompt is the baseline for later proposals (regression scores 1.0 -> 0 and fails the gate)",
    m5RegressEval.status === 200 &&
      m5RegressEval.json?.baselineScore === 1 &&
      m5RegressEval.json.evalScore === 0 &&
      m5RegressEval.json.gatePassed === false &&
      m5RegressEval.json.status === "failed",
    JSON.stringify({ baselineScore: m5RegressEval.json?.baselineScore, evalScore: m5RegressEval.json?.evalScore, status: m5RegressEval.json?.status }),
  );

  const m5ProposalsList = await http(baseUrl, "/api/evals/proposals");
  check(
    "GET /api/evals/proposals lists proposals with terminal statuses",
    m5ProposalsList.status === 200 &&
      m5ProposalsList.json.length >= 5 &&
      m5ProposalsList.json.some((p) => p.status === "promoted") &&
      m5ProposalsList.json.some((p) => p.status === "rejected") &&
      m5ProposalsList.json.some((p) => p.status === "failed"),
    m5ProposalsList.json?.map((p) => p.status).join(","),
  );
  const m5TempSuite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: { ...m5PromptSuite, id: "temp-suite", name: "临时任务集" },
  });
  const m5TempDel = await http(baseUrl, "/api/evals/suites/temp-suite", { method: "DELETE" });
  const m5TempGet = await http(baseUrl, "/api/evals/suites/temp-suite");
  const m5TempDelAgain = await http(baseUrl, "/api/evals/suites/temp-suite", { method: "DELETE" });
  check(
    "DELETE /api/evals/suites/:id removes the suite and 404s afterwards",
    m5TempSuite.status === 200 && m5TempDel.status === 200 && m5TempDel.json?.ok === true && m5TempGet.status === 404 && m5TempDelAgain.status === 404,
    `${m5TempSuite.status}/${m5TempDel.status}/${m5TempGet.status}/${m5TempDelAgain.status}`,
  );

  wsMem4.close();
  wsM.close();

  // ======================================================================
  // OpenAI-compatible API checks (/v1, Hermes-style)
  // ======================================================================
  // Every /v1/chat/completions and /v1/runs request must name a scenario; e2e-all keeps default behavior.
  const e2eAllScenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: { id: "e2e-all", name: "E2E 全量场景" },
  });
  check(
    "POST /api/scenarios creates the e2e-all scenario used by OpenAI API checks",
    e2eAllScenario.status === 200 && e2eAllScenario.json?.id === "e2e-all",
    e2eAllScenario.text.slice(0, 200),
  );
  const v1Models = await http(baseUrl, "/v1/models");
  check(
    "GET /v1/models lists configured models in OpenAI format",
    v1Models.status === 200 &&
      v1Models.json?.object === "list" &&
      Array.isArray(v1Models.json.data) &&
      v1Models.json.data.some((m) => m.id === "mockllm/mock-1" && m.object === "model" && m.owned_by === "mockllm") &&
      v1Models.json.data.some((m) => m.id === "mockllm/mock-2"),
    v1Models.text.slice(0, 200),
  );
  const v1OneModel = await http(baseUrl, "/v1/models/mockllm%2Fmock-1");
  const v1MissingModel = await http(baseUrl, "/v1/models/nope");
  check(
    "GET /v1/models/:id returns one model and 404 for unknown",
    v1OneModel.status === 200 && v1OneModel.json?.id === "mockllm/mock-1" && v1MissingModel.status === 404 && v1MissingModel.json?.error?.code === "model_not_found",
    `${v1OneModel.status}/${v1MissingModel.status}`,
  );

  const v1Chat1 = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockllm/mock-1", messages: [{ role: "user", content: "hello via openai api" }] },
  });
  const v1ConvId = v1Chat1.json?.conversation_id;
  const v1Msg = v1Chat1.json?.choices?.[0]?.message;
  check(
    "POST /v1/chat/completions returns an OpenAI chat.completion for a new conversation",
    v1Chat1.status === 200 &&
      v1Chat1.json?.object === "chat.completion" &&
      /^chatcmpl-/.test(v1Chat1.json?.id) &&
      v1Chat1.json?.model === "mockllm/mock-1" &&
      v1Chat1.json?.choices?.[0]?.finish_reason === "stop" &&
      v1Msg?.role === "assistant" &&
      v1Msg?.content?.includes("MOCK-REPLY: hello via openai api") &&
      typeof v1ConvId === "string" &&
      v1ConvId.length > 0 &&
      v1Chat1.headers.get("x-conversation-id") === v1ConvId &&
      v1Chat1.json?.usage?.total_tokens > 0 &&
      v1Chat1.json?.usage?.prompt_tokens > 0,
    v1Chat1.text.slice(0, 260),
  );
  const v1Snap1 = await http(baseUrl, `/api/sessions/${v1ConvId}`);
  check(
    "the API conversation is a normal runtime session (visible in /api/sessions and snapshots)",
    v1Snap1.status === 200 &&
      v1Snap1.json.runStatus === "idle" &&
      v1Snap1.json.entries.some((e) => e.author === "user" && e.blocks.some((b) => b.type === "text" && b.text.includes("hello via openai api"))) &&
      v1Snap1.json.entries.some((e) => e.author === "assistant" && e.blocks.some((b) => b.type === "text" && b.text.includes("MOCK-REPLY"))),
    JSON.stringify({ status: v1Snap1.status, entries: v1Snap1.json?.entries?.length }),
  );

  const v1Chat2 = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", conversation_id: v1ConvId, messages: [{ role: "user", content: "second turn via api" }] },
  });
  const v1Snap2 = await http(baseUrl, `/api/sessions/${v1ConvId}`);
  check(
    "conversation_id continues the same server-side conversation (multi-turn memory)",
    v1Chat2.status === 200 &&
      v1Chat2.json?.conversation_id === v1ConvId &&
      v1Chat2.json?.choices?.[0]?.message?.content?.includes("MOCK-REPLY: second turn via api") &&
      v1Snap2.json?.entries?.filter((e) => e.author === "user").length === 2 &&
      v1Snap2.json?.entries?.filter((e) => e.author === "assistant").length === 2,
    JSON.stringify({ conv: v1Chat2.json?.conversation_id, users: v1Snap2.json?.entries?.filter((e) => e.author === "user").length }),
  );

  const v1Chat3 = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    headers: { "x-conversation-id": v1ConvId },
    body: { scenario_id: "e2e-all", messages: [{ role: "system", content: "SYS_MARKER" }, { role: "user", content: "third turn via header" }] },
  });
  const v1ReqLast = llm.requests[llm.requests.length - 1];
  const v1LastUserText =
    (v1ReqLast?.messages ?? [])
      .filter((m) => m?.role === "user")
      .map(messageText)
      .find((t) => t.includes("SYS_MARKER") && t.includes("third turn via header")) ?? "";
  check(
    "X-Conversation-Id header continues a conversation; system messages are prepended and default model is used",
    v1Chat3.status === 200 &&
      v1Chat3.json?.conversation_id === v1ConvId &&
      v1Chat3.json?.choices?.[0]?.message?.content?.includes("MOCK-REPLY:") &&
      v1Chat3.json?.model === "mockllm/mock-1" &&
      v1LastUserText.length > 0,
    JSON.stringify({ model: v1Chat3.json?.model, lastUser: v1LastUserText.slice(0, 120) }),
  );

  const v1ChatNew = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", messages: [{ role: "user", content: "fresh conversation" }] },
  });
  check(
    "a request without conversation_id starts a new conversation (default model)",
    v1ChatNew.status === 200 &&
      typeof v1ChatNew.json?.conversation_id === "string" &&
      v1ChatNew.json.conversation_id !== v1ConvId &&
      v1ChatNew.json?.model === "mockllm/mock-1" &&
      v1ChatNew.json?.choices?.[0]?.message?.content?.includes("fresh conversation"),
    JSON.stringify({ conv: v1ChatNew.json?.conversation_id, model: v1ChatNew.json?.model }),
  );

  const v1BadModel = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "nope/nope", messages: [{ role: "user", content: "hi" }] },
  });
  const v1BadBody = await http(baseUrl, "/v1/chat/completions", { method: "POST", body: { scenario_id: "e2e-all", messages: [] } });
  const v1NoUser = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", messages: [{ role: "system", content: "only system" }] },
  });
  const v1BadConv = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", conversation_id: "s_missing", messages: [{ role: "user", content: "hi" }] },
  });
  check(
    "OpenAI-compatible endpoint returns OpenAI-shaped errors for bad model/body/conversation",
    v1BadModel.status === 404 &&
      v1BadModel.json?.error?.type === "invalid_request_error" &&
      v1BadModel.json?.error?.code === "model_not_found" &&
      v1BadBody.status === 400 &&
      v1BadBody.json?.error?.type === "invalid_request_error" &&
      v1NoUser.status === 400 &&
      v1NoUser.json?.error?.code === "invalid_messages" &&
      v1BadConv.status === 404 &&
      v1BadConv.json?.error?.code === "conversation_not_found",
    JSON.stringify({ model: v1BadModel.status, body: v1BadBody.status, noUser: v1NoUser.status, conv: v1BadConv.status }),
  );
  const v1UnknownPath = await http(baseUrl, "/v1/does-not-exist");
  check(
    "unknown /v1 path returns JSON 404 (not the SPA)",
    v1UnknownPath.status === 404 && v1UnknownPath.json?.error?.code === "unknown_endpoint" && !v1UnknownPath.text.includes('<div id="root">'),
    v1UnknownPath.text.slice(0, 120),
  );

  const v1Stream = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all",
      model: "mockllm/mock-1",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "stream hello via api" }],
    },
  });
  const v1StreamLines = v1Stream.text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6));
  const v1StreamChunks = v1StreamLines
    .filter((l) => l !== "[DONE]")
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const v1StreamText = v1StreamChunks.flatMap((c) => (c.choices ?? []).map((ch) => ch.delta?.content ?? "")).join("");
  const v1FinishChunk = v1StreamChunks.find((c) => (c.choices ?? []).some((ch) => ch.finish_reason === "stop"));
  const v1UsageChunk = v1StreamChunks.find((c) => c.usage);
  const v1RoleChunk = v1StreamChunks.find((c) => (c.choices ?? []).some((ch) => ch.delta?.role === "assistant"));
  check(
    "stream=true returns OpenAI SSE chunks with deltas, finish_reason, usage and [DONE]",
    v1Stream.status === 200 &&
      /text\/event-stream/.test(v1Stream.headers.get("content-type") ?? "") &&
      Boolean(v1Stream.headers.get("x-conversation-id")) &&
      Boolean(v1RoleChunk) &&
      v1StreamText.includes("MOCK-REPLY: stream hello via api") &&
      Boolean(v1FinishChunk) &&
      v1UsageChunk?.usage?.total_tokens > 0 &&
      v1StreamLines[v1StreamLines.length - 1] === "[DONE]" &&
      v1StreamChunks.every((c) => c.object === "chat.completion.chunk"),
    JSON.stringify({
      status: v1Stream.status,
      ct: v1Stream.headers.get("content-type"),
      chunks: v1StreamChunks.length,
      text: v1StreamText.slice(0, 120),
      usage: v1UsageChunk?.usage,
    }),
  );
  const v1StreamConv = v1Stream.headers.get("x-conversation-id");
  const v1StreamSnap = await http(baseUrl, `/api/sessions/${v1StreamConv}`);
  check(
    "streaming conversation is persisted as a normal session",
    v1StreamSnap.status === 200 &&
      v1StreamSnap.json.entries.some((e) => e.author === "assistant" && e.blocks.some((b) => b.type === "text" && b.text.includes("MOCK-REPLY: stream hello via api"))),
    `status=${v1StreamSnap.status}`,
  );

  const v1Denied = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", messages: [{ role: "user", content: "CALL_MCP via api default" }] },
  });
  const v1SnapDenied = await http(baseUrl, `/api/sessions/${v1Denied.json?.conversation_id}`);
  check(
    "API default permission_mode=deny_ask auto-denies tools that need confirmation (no hanging prompt)",
    v1Denied.status === 200 &&
      v1Denied.json?.choices?.[0]?.message?.content?.includes("Permission denied") &&
      v1Denied.json?.choices?.[0]?.finish_reason === "stop" &&
      v1SnapDenied.json?.pendingPermissions?.length === 0 &&
      v1SnapDenied.json?.runStatus === "idle",
    v1Denied.text.slice(0, 260),
  );

  const v1Allowed = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", messages: [{ role: "user", content: "CALL_MCP via api auto" }], permission_mode: "auto_allow" },
  });
  check(
    "permission_mode=auto_allow auto-approves tool calls within the API session",
    v1Allowed.status === 200 && v1Allowed.json?.choices?.[0]?.message?.content?.includes("echo:hi-mcp"),
    v1Allowed.text.slice(0, 260),
  );

  // ======================================================================
  // Lightweight asynchronous Runs API (/v1/runs, ADR-008)
  // ======================================================================
  const parseRunSse = (text) => {
    const out = [];
    for (const chunk of text.split("\n\n")) {
      let id = null;
      let event = null;
      const dataLines = [];
      for (const line of chunk.split("\n")) {
        if (line.startsWith("id: ")) id = Number(line.slice(4));
        else if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
      }
      if (event && dataLines.length) {
        let data;
        try {
          data = JSON.parse(dataLines.join("\n"));
        } catch {
          data = dataLines.join("\n");
        }
        out.push({ id, event, data });
      }
    }
    return out;
  };
  const waitRunTerminal = async (base, runId, timeoutMs = 10000) => {
    let last = null;
    const settled = await waitFor(async () => {
      const r = await http(base, `/v1/runs/${runId}`);
      last = r.json;
      return ["completed", "failed", "cancelled"].includes(r.json?.status) ? r : null;
    }, timeoutMs);
    return settled ?? { status: 0, json: last, text: JSON.stringify(last) };
  };

  // ======================================================================
  // Multimodal (image input) checks: attachments, WS prompts, OpenAI API
  // ======================================================================
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAALElEQVR42mPQrbhDU8QwasGoBTS14P8qDeLRqAWjFoxaMFItGC1NRy0gDgEAPPK2zQj39ikAAAAASUVORK5CYII=";
  const pngBytes = Buffer.from(pngBase64, "base64");
  const attUpload = await http(baseUrl, "/api/attachments", {
    method: "POST",
    body: { data: pngBase64, mimeType: "image/png", name: "pixel.png" },
  });
  const attId = attUpload.json?.id;
  const attUploadDup = await http(baseUrl, "/api/attachments", {
    method: "POST",
    body: { data: `data:image/png;base64,${pngBase64}` },
  });
  const attBad = await http(baseUrl, "/api/attachments", {
    method: "POST",
    body: { data: Buffer.from("not-an-image").toString("base64"), mimeType: "image/png" },
  });
  const attFetch = attId ? await fetch(`${baseUrl}/api/attachments/${attId}`, { headers: { authorization: `Bearer ${ADMIN_AK}` } }) : null;
  const attFetchBuf = attFetch ? Buffer.from(await attFetch.arrayBuffer()) : Buffer.alloc(0);
  check(
    "POST /api/attachments stores content-addressed images; GET serves exact bytes; invalid payloads are rejected",
    attUpload.status === 201 &&
      /^[0-9a-f]{64}$/.test(attId ?? "") &&
      attUpload.json?.mimeType === "image/png" &&
      attUpload.json?.size === pngBytes.length &&
      attUploadDup.status === 201 &&
      attUploadDup.json?.id === attId &&
      attBad.status === 400 &&
      attBad.json?.code === "INVALID_COMMAND" &&
      attFetch?.status === 200 &&
      (attFetch.headers.get("content-type") ?? "").startsWith("image/png") &&
      Buffer.compare(attFetchBuf, pngBytes) === 0,
    JSON.stringify({ upload: attUpload.status, id: attId, dup: attUploadDup.json?.id, bad: attBad.status, get: attFetch?.status }),
  );

  // Text-only model rejects image prompts with a clear error.
  const wsImg1 = await openWs(wsUrl);
  const imgSession1 = (await http(baseUrl, "/api/sessions", { method: "POST", body: {} })).json?.id;
  await wsImg1.request("session.subscribe", { sessionId: imgSession1, afterSeq: 0 });
  const imgRejected = await wsImg1.request("session.command", {
    sessionId: imgSession1,
    command: { type: "prompt", text: "look at this", images: [{ attachmentId: attId, mimeType: "image/png", name: "pixel.png" }] },
  });
  check(
    "prompt with images is rejected on a text-only model (INVALID_COMMAND)",
    imgRejected.ok === false && imgRejected.error?.code === "INVALID_COMMAND" && String(imgRejected.error?.message).includes("不支持图片"),
    JSON.stringify(imgRejected.error),
  );
  wsImg1.close();

  // Enable vision on mock-1 for the multimodal checks, then restore it afterwards.
  const visionModel = await http(baseUrl, "/api/models/mockllm/mock-1", {
    method: "PUT",
    body: { input: ["text", "image"] },
  });
  check(
    "PUT /api/models enables image input for a model",
    visionModel.status === 200 && JSON.stringify(visionModel.json?.input) === JSON.stringify(["text", "image"]),
    JSON.stringify({ status: visionModel.status, input: visionModel.json?.input }),
  );

  const wsImg2 = await openWs(wsUrl);
  const imgSession2 = (await http(baseUrl, "/api/sessions", { method: "POST", body: {} })).json?.id;
  await wsImg2.request("session.subscribe", { sessionId: imgSession2, afterSeq: 0 });
  const imgStart = wsImg2.nextSeq();
  const imgAck = await wsImg2.request("session.command", {
    sessionId: imgSession2,
    command: { type: "prompt", text: "", images: [{ attachmentId: attId, mimeType: "image/png", name: "pixel.png" }] },
  });
  const imgDone = await wsImg2.waitEvent((e) => e.type === "run.completed", { from: imgStart });
  const imgEvents = wsImg2.events.slice(imgStart);
  const imgUserEvent = imgEvents.find((e) => e.type === "user.message");
  const imgAssistant = imgEvents.filter((e) => e.type === "message.completed").pop();
  const imgReplyText = imgAssistant?.payload?.blocks?.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
  const imgReq = llm.requests[llm.requests.length - 1];
  const imgReqUser = [...(imgReq?.messages ?? [])].reverse().find((m) => m?.role === "user");
  const imgReqHasImage =
    Array.isArray(imgReqUser?.content) &&
    imgReqUser.content.some((p) => {
      if (!p || typeof p !== "object") return false;
      if (p.type === "image_url") {
        const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
        return typeof url === "string" && url.startsWith("data:image/png;base64,");
      }
      return p.type === "image" && typeof p.data === "string";
    });
  check(
    "WS prompt with image-only message reaches the model as image content and echoes MOCK-IMAGE",
    imgAck.ok === true &&
      imgDone.payload.stopReason === "completed" &&
      imgUserEvent?.payload?.images?.[0]?.attachmentId === attId &&
      imgUserEvent?.payload?.text === "" &&
      imgReplyText.includes("MOCK-IMAGE: saw 1 image(s)") &&
      imgReqHasImage,
    JSON.stringify({ ack: imgAck.ok, text: imgReplyText.slice(0, 120), hasImage: imgReqHasImage }),
  );
  const imgSnap = await http(baseUrl, `/api/sessions/${imgSession2}`);
  const imgUserEntry = imgSnap.json?.entries?.find((e) => e.author === "user");
  const imgBlock = imgUserEntry?.blocks?.find((b) => b.type === "image");
  const persAttId = imgBlock?.attachmentId;
  const persAttRes = persAttId
    ? await fetch(`${baseUrl}/api/attachments/${persAttId}`, { headers: { authorization: `Bearer ${ADMIN_AK}` } })
    : null;
  const persAttBuf = persAttRes ? Buffer.from(await persAttRes.arrayBuffer()) : Buffer.alloc(0);
  check(
    "snapshot exposes user image blocks whose persisted attachment is fetchable after reload",
    imgSnap.status === 200 &&
      /^[0-9a-f]{64}$/.test(persAttId ?? "") &&
      imgBlock?.mimeType?.startsWith("image/") &&
      !imgUserEntry?.blocks?.some((b) => b.type === "text" && !b.text.trim()) &&
      persAttRes?.status === 200 &&
      (persAttRes.headers.get("content-type") ?? "").startsWith("image/") &&
      persAttBuf.length > 0,
    JSON.stringify({ block: imgBlock, status: persAttRes?.status, bytes: persAttBuf.length }),
  );
  wsImg2.close();

  const v1ImgChat = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe pixel" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
          ],
        },
      ],
    },
  });
  const v1ImgChatSnap = await http(baseUrl, `/api/sessions/${v1ImgChat.json?.conversation_id}`);
  check(
    "POST /v1/chat/completions accepts OpenAI image_url data URLs and persists the image in the session",
    v1ImgChat.status === 200 &&
      v1ImgChat.json?.choices?.[0]?.message?.content?.includes("MOCK-IMAGE: saw 1 image(s): describe pixel") &&
      v1ImgChatSnap.json?.entries?.some((e) => e.author === "user" && e.blocks.some((b) => b.type === "image")),
    v1ImgChat.text.slice(0, 260),
  );
  const v1ImgRemoteUrl = `${llm.baseUrl.replace(/\/v1$/, "")}/assets/pixel.png`;
  const v1ImgRemote = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "remote pixel" },
            { type: "image_url", image_url: { url: v1ImgRemoteUrl } },
          ],
        },
      ],
    },
  });
  check(
    "OpenAI image_url http(s) URLs are fetched and forwarded as image input",
    v1ImgRemote.status === 200 &&
      v1ImgRemote.json?.choices?.[0]?.message?.content?.includes("MOCK-IMAGE: saw 1 image(s): remote pixel"),
    v1ImgRemote.text.slice(0, 260),
  );

  const v1ImgBad = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}` } }],
        },
      ],
    },
  });
  check(
    "OpenAI image input rejects unsupported image types with invalid_image",
    v1ImgBad.status === 400 && v1ImgBad.json?.error?.type === "invalid_request_error" && v1ImgBad.json?.error?.code === "invalid_image",
    v1ImgBad.text.slice(0, 200),
  );

  // X06: rejected OpenAI image requests must not persist attachments, create empty sessions or switch models.
  const x06ImgBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQw5SAAAAABJRU5ErkJggg==";
  const x06ImgPart = { type: "image_url", image_url: { url: `data:image/png;base64,${x06ImgBase64}` } };
  const x06AttList = async () => readdir(path.join(agentHome, "attachments")).catch(() => []);
  const x06SessionList = async () => (await http(baseUrl, "/api/sessions")).json?.length ?? -1;
  const x06AttBefore = await x06AttList();
  const x06SessionsBefore = await x06SessionList();
  const x06MissingScenario = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { messages: [{ role: "user", content: [{ type: "text", text: "x06 missing" }, x06ImgPart] }] },
  });
  const x06UnknownScenario = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "x06-nope", messages: [{ role: "user", content: [{ type: "text", text: "x06 unknown" }, x06ImgPart] }] },
  });
  const x06UnknownModel = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "nope/nope", messages: [{ role: "user", content: [{ type: "text", text: "x06 model" }, x06ImgPart] }] },
  });
  const x06UnsupportedModel = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockllm/mock-2", messages: [{ role: "user", content: [{ type: "text", text: "x06 no image" }, x06ImgPart] }] },
  });
  const x06RunRejected = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockllm/mock-2", input: [{ role: "user", content: [{ type: "text", text: "x06 run" }, x06ImgPart] }] },
  });
  const x06AttAfter = await x06AttList();
  const x06SessionsAfter = await x06SessionList();
  const x06ExistingModel = await http(baseUrl, `/api/sessions/${v1ImgChat.json?.conversation_id}`);
  check(
    "OpenAI image requests rejected before commit leave no attachments, sessions or model changes",
    x06MissingScenario.status === 400 &&
      x06MissingScenario.json?.error?.code === "scenario_required" &&
      x06UnknownScenario.status === 404 &&
      x06UnknownScenario.json?.error?.code === "scenario_not_found" &&
      x06UnknownModel.status === 404 &&
      x06UnknownModel.json?.error?.code === "model_not_found" &&
      x06UnsupportedModel.status === 400 &&
      x06UnsupportedModel.json?.error?.code === "model_does_not_support_images" &&
      x06RunRejected.status === 400 &&
      x06RunRejected.json?.error?.code === "model_does_not_support_images" &&
      JSON.stringify(x06AttBefore) === JSON.stringify(x06AttAfter) &&
      x06SessionsBefore === x06SessionsAfter &&
      x06ExistingModel.json?.info?.model === "mockllm/mock-1",
    JSON.stringify({ codes: [x06MissingScenario.json?.error?.code, x06UnknownScenario.json?.error?.code, x06UnknownModel.json?.error?.code, x06UnsupportedModel.json?.error?.code, x06RunRejected.json?.error?.code], att: [x06AttBefore.length, x06AttAfter.length], sessions: [x06SessionsBefore, x06SessionsAfter], model: x06ExistingModel.json?.info?.model }),
  );
  const x06HeaderImg = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    headers: { "x-scenario-id": "e2e-all" },
    body: {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "x06 header image" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
          ],
        },
      ],
    },
  });
  const x06HeaderSnap = await http(baseUrl, `/api/sessions/${x06HeaderImg.json?.conversation_id}`);
  const x06FirstSnap = await http(baseUrl, `/api/sessions/${v1ImgChat.json?.conversation_id}`);
  check(
    "OpenAI header scenario image requests succeed and reusing the same image preserves existing references",
    x06HeaderImg.status === 200 &&
      x06HeaderImg.json?.scenario_id === "e2e-all" &&
      x06HeaderImg.json?.choices?.[0]?.message?.content?.includes("MOCK-IMAGE: saw 1 image(s): x06 header image") &&
      x06HeaderSnap.json?.entries?.some((e) => e.author === "user" && e.blocks.some((b) => b.type === "image")) &&
      x06FirstSnap.json?.entries?.some((e) => e.author === "user" && e.blocks.some((b) => b.type === "image")),
    x06HeaderImg.text.slice(0, 220),
  );

  const v1ImgRun = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all",
      input: [
        {
          role: "user",
          content: [
            { type: "text", text: "run pixel" },
            { type: "image_url", image_url: `data:image/png;base64,${pngBase64}` },
          ],
        },
      ],
    },
  });
  const v1ImgRunDone = await waitRunTerminal(baseUrl, v1ImgRun.json?.id);
  check(
    "POST /v1/runs accepts image_url content parts",
    v1ImgRun.status === 202 &&
      v1ImgRunDone.json?.status === "completed" &&
      v1ImgRunDone.json?.output?.includes("MOCK-IMAGE: saw 1 image(s): run pixel"),
    JSON.stringify({ status: v1ImgRun.status, done: v1ImgRunDone.json?.status, output: v1ImgRunDone.json?.output?.slice(0, 120) }),
  );

  const restoreModel = await http(baseUrl, "/api/models/mockllm/mock-1", {
    method: "PUT",
    body: { input: ["text"] },
  });
  check(
    "mock-1 restored to text-only after multimodal checks",
    restoreModel.status === 200 && JSON.stringify(restoreModel.json?.input) === JSON.stringify(["text"]),
    JSON.stringify({ status: restoreModel.status, input: restoreModel.json?.input }),
  );

  const v1Run1 = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockllm/mock-1", input: "hello via runs api" },
  });
  const v1Run1Id = v1Run1.json?.id;
  const v1Run1Conv = v1Run1.json?.conversation_id;
  check(
    "POST /v1/runs accepts asynchronously (202) and returns an OpenAI-style run object",
    v1Run1.status === 202 &&
      v1Run1.json?.object === "run" &&
      /^run_[0-9a-f]{12}$/.test(v1Run1Id ?? "") &&
      v1Run1.headers.get("x-run-id") === v1Run1Id &&
      v1Run1.headers.get("x-conversation-id") === v1Run1Conv &&
      ["queued", "in_progress", "completed"].includes(v1Run1.json?.status) &&
      typeof v1Run1.json?.conversation_id === "string" &&
      v1Run1.json?.model === "mockllm/mock-1" &&
      v1Run1.json?.input === "hello via runs api" &&
      v1Run1.json?.permission_mode === "deny_ask" &&
      typeof v1Run1.json?.started_at === "number" &&
      Array.isArray(v1Run1.json?.tool_calls) &&
      v1Run1.json?.output === null,
    v1Run1.text.slice(0, 300),
  );
  const v1Run1Done = await waitRunTerminal(baseUrl, v1Run1Id);
  check(
    "GET /v1/runs/:id polls until completed with output, usage and timestamps",
    v1Run1Done.status === 200 &&
      v1Run1Done.json?.status === "completed" &&
      v1Run1Done.json?.output?.includes("MOCK-REPLY: hello via runs api") &&
      typeof v1Run1Done.json?.completed_at === "number" &&
      v1Run1Done.json?.failed_at === null &&
      v1Run1Done.json?.cancelled_at === null &&
      v1Run1Done.json?.error === null &&
      v1Run1Done.json?.usage?.total_tokens > 0 &&
      v1Run1Done.json?.usage?.prompt_tokens > 0 &&
      v1Run1Done.json?.conversation_id === v1Run1Conv,
    v1Run1Done.text.slice(0, 320),
  );
  const v1Run1File = await readFile(path.join(agentHome, "api", "runs", `${v1Run1Id}.json`), "utf8").catch(() => "");
  let v1Run1Saved = null;
  try {
    v1Run1Saved = JSON.parse(v1Run1File);
  } catch {
    v1Run1Saved = null;
  }
  const v1Run1Snap = await http(baseUrl, `/api/sessions/${v1Run1Conv}`);
  check(
    "runs are persisted under $AGENT_HOME/api/runs and map onto normal runtime sessions",
    v1Run1Saved?.id === v1Run1Id &&
      v1Run1Saved?.status === "completed" &&
      v1Run1Saved?.output === v1Run1Done.json?.output &&
      v1Run1Snap.status === 200 &&
      v1Run1Snap.json.runStatus === "idle" &&
      v1Run1Snap.json.entries.some((e) => e.author === "assistant" && e.blocks.some((b) => b.type === "text" && b.text.includes("MOCK-REPLY: hello via runs api"))),
    JSON.stringify({ saved: v1Run1Saved?.status, snap: v1Run1Snap.status }),
  );

  const v1RunEvents = await http(baseUrl, `/v1/runs/${v1Run1Id}/events`);
  const v1RunEventsParsed = parseRunSse(v1RunEvents.text);
  const v1RunEventNames = v1RunEventsParsed.map((e) => e.event);
  const v1RunDeltaText = v1RunEventsParsed
    .filter((e) => e.event === "message.delta")
    .map((e) => e.data?.delta ?? "")
    .join("");
  const v1RunDoneEvent = v1RunEventsParsed[v1RunEventsParsed.length - 1];
  check(
    "GET /v1/runs/:id/events streams SSE with id/event/data lines (run, message.delta, done) and closes at done",
    v1RunEvents.status === 200 &&
      /text\/event-stream/.test(v1RunEvents.headers.get("content-type") ?? "") &&
      v1RunEvents.headers.get("x-run-id") === v1Run1Id &&
      v1RunEventNames[0] === "run" &&
      v1RunEventNames.includes("message.delta") &&
      v1RunDeltaText === v1Run1Done.json?.output &&
      v1RunDoneEvent?.event === "done" &&
      v1RunDoneEvent?.data?.run_id === v1Run1Id &&
      v1RunDoneEvent?.data?.status === "completed" &&
      v1RunEventsParsed.every((e, i) => typeof e.id === "number" && (i === 0 || e.id > v1RunEventsParsed[i - 1].id)) &&
      v1RunEventsParsed.every((e) => e.event !== "message.delta" || e.data?.run_id === v1Run1Id),
    JSON.stringify({ status: v1RunEvents.status, names: v1RunEventNames.slice(0, 12), delta: v1RunDeltaText.slice(0, 80) }),
  );
  const v1RunFirstDeltaSeq = v1RunEventsParsed.find((e) => e.event === "message.delta")?.id;
  const v1RunAfterQuery = parseRunSse((await http(baseUrl, `/v1/runs/${v1Run1Id}/events?after=${v1RunFirstDeltaSeq}`)).text);
  const v1RunAfterHeader = parseRunSse(
    (await http(baseUrl, `/v1/runs/${v1Run1Id}/events`, { headers: { "last-event-id": String(v1RunFirstDeltaSeq) } })).text,
  );
  check(
    "run events replay supports ?after= and Last-Event-ID (only newer events are emitted)",
    v1RunAfterQuery.length > 0 &&
      v1RunAfterQuery.every((e) => e.id > v1RunFirstDeltaSeq) &&
      v1RunAfterQuery.some((e) => e.event === "done") &&
      v1RunAfterHeader.length === v1RunAfterQuery.length &&
      v1RunAfterHeader.every((e, i) => e.id === v1RunAfterQuery[i].id && e.event === v1RunAfterQuery[i].event),
    JSON.stringify({ after: v1RunFirstDeltaSeq, q: v1RunAfterQuery.map((e) => `${e.id}:${e.event}`), h: v1RunAfterHeader.length }),
  );

  const v1Run2 = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all",
      conversation_id: v1Run1Conv,
      instructions: "RUN_INSTRUCTIONS_MARKER",
      input: [{ role: "user", content: "second run turn" }],
    },
  });
  const v1Run2Done = await waitRunTerminal(baseUrl, v1Run2.json?.id);
  const v1Run2LastReq = llm.requests[llm.requests.length - 1];
  const v1Run2LastUser = (v1Run2LastReq?.messages ?? []).filter((m) => m?.role === "user" && !messageText(m).startsWith("MEMORY-INJECT:")).map(messageText).pop() ?? "";
  const v1Run2Snap = await http(baseUrl, `/api/sessions/${v1Run1Conv}`);
  check(
    "POST /v1/runs with conversation_id + instructions continues the same conversation and prepends instructions",
    v1Run2.status === 202 &&
      v1Run2.json?.conversation_id === v1Run1Conv &&
      v1Run2Done.json?.status === "completed" &&
      v1Run2Done.json?.output?.includes("MOCK-REPLY:") &&
      v1Run2Done.json?.output?.includes("second run turn") &&
      v1Run2LastUser.includes("RUN_INSTRUCTIONS_MARKER") &&
      v1Run2LastUser.includes("second run turn") &&
      v1Run2Snap.json?.entries?.filter((e) => e.author === "user").length === 2 &&
      v1Run2Snap.json?.entries?.filter((e) => e.author === "assistant").length === 2,
    JSON.stringify({ status: v1Run2.status, done: v1Run2Done.json?.status, output: v1Run2Done.json?.output?.slice(0, 80), user: v1Run2LastUser.slice(0, 120) }),
  );

  const v1RunListConv = await http(baseUrl, `/v1/runs?conversation_id=${encodeURIComponent(v1Run1Conv)}&limit=1`);
  const v1RunListAll = await http(baseUrl, "/v1/runs");
  const v1RunListCompleted = await http(baseUrl, "/v1/runs?status=completed");
  check(
    "GET /v1/runs lists runs with conversation_id/status/limit filters (newest first)",
    v1RunListConv.status === 200 &&
      v1RunListConv.json?.object === "list" &&
      v1RunListConv.json?.data?.length === 1 &&
      v1RunListConv.json.data[0].id === v1Run2.json?.id &&
      v1RunListAll.json?.data?.some((r) => r.id === v1Run2.json?.id && r.conversation_id === v1Run1Conv) &&
      v1RunListAll.json?.data?.some((r) => r.id === v1Run1Id) &&
      v1RunListAll.json.data.length >= 2 &&
      v1RunListCompleted.json?.data?.length >= 2 &&
      v1RunListCompleted.json.data.every((r) => r.status === "completed"),
    JSON.stringify({ conv: v1RunListConv.json?.data?.map((r) => r.id), all: v1RunListAll.json?.data?.length }),
  );

  const v1RunBadEmpty = await http(baseUrl, "/v1/runs", { method: "POST", body: { scenario_id: "e2e-all", input: "" } });
  const v1RunBadMissingInput = await http(baseUrl, "/v1/runs", { method: "POST", body: { scenario_id: "e2e-all" } });
  const v1RunBadModel = await http(baseUrl, "/v1/runs", { method: "POST", body: { scenario_id: "e2e-all", model: "nope/nope", input: "hi" } });
  const v1RunNoUser = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", input: [{ role: "system", content: "only system" }] },
  });
  const v1RunBadConv = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", conversation_id: "s_missing", input: "hi" },
  });
  const v1RunGetMissing = await http(baseUrl, "/v1/runs/run_doesnotexist");
  const v1RunCancelMissing = await http(baseUrl, "/v1/runs/run_doesnotexist/cancel", { method: "POST" });
  const v1RunEventsMissing = await http(baseUrl, "/v1/runs/run_doesnotexist/events");
  check(
    "runs API returns OpenAI-shaped errors for invalid input/model/conversation and unknown run ids",
    v1RunBadEmpty.status === 400 &&
      v1RunBadEmpty.json?.error?.type === "invalid_request_error" &&
      v1RunBadMissingInput.status === 400 &&
      v1RunBadModel.status === 404 &&
      v1RunBadModel.json?.error?.code === "model_not_found" &&
      v1RunNoUser.status === 400 &&
      v1RunNoUser.json?.error?.code === "invalid_messages" &&
      v1RunBadConv.status === 404 &&
      v1RunBadConv.json?.error?.code === "conversation_not_found" &&
      v1RunGetMissing.status === 404 &&
      v1RunGetMissing.json?.error?.code === "run_not_found" &&
      v1RunCancelMissing.status === 404 &&
      v1RunCancelMissing.json?.error?.code === "run_not_found" &&
      v1RunEventsMissing.status === 404 &&
      v1RunEventsMissing.json?.error?.code === "run_not_found",
    JSON.stringify({
      empty: v1RunBadEmpty.status,
      missing: v1RunBadMissingInput.status,
      model: v1RunBadModel.status,
      noUser: v1RunNoUser.status,
      conv: v1RunBadConv.status,
      get: v1RunGetMissing.status,
      cancel: v1RunCancelMissing.status,
      events: v1RunEventsMissing.status,
    }),
  );

  const v1RunDenied = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", input: "CALL_MCP via runs default" },
  });
  const v1RunDeniedDone = await waitRunTerminal(baseUrl, v1RunDenied.json?.id);
  const v1RunDeniedSnap = await http(baseUrl, `/api/sessions/${v1RunDeniedDone.json?.conversation_id}`);
  check(
    "runs default permission_mode=deny_ask auto-denies tools (run completes with the denial recorded in tool_calls)",
    v1RunDenied.status === 202 &&
      v1RunDeniedDone.json?.status === "completed" &&
      v1RunDeniedDone.json?.output?.includes("Permission denied") &&
      v1RunDeniedDone.json?.tool_calls?.length === 1 &&
      v1RunDeniedDone.json.tool_calls[0].name === "mcp__mock__echo_tool" &&
      v1RunDeniedDone.json.tool_calls[0].is_error === true &&
      v1RunDeniedSnap.json?.pendingPermissions?.length === 0 &&
      v1RunDeniedSnap.json?.runStatus === "idle",
    v1RunDeniedDone.text.slice(0, 300),
  );

  const v1RunAllowed = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", input: "CALL_MCP via runs auto", permission_mode: "auto_allow" },
  });
  const v1RunAllowedDone = await waitRunTerminal(baseUrl, v1RunAllowed.json?.id);
  const v1RunAllowedEvents = parseRunSse((await http(baseUrl, `/v1/runs/${v1RunAllowed.json?.id}/events`)).text);
  const v1RunToolEvents = v1RunAllowedEvents.filter((e) => e.event === "tool").map((e) => e.data);
  check(
    "runs permission_mode=auto_allow approves tools and emits tool started/completed events",
    v1RunAllowed.status === 202 &&
      v1RunAllowed.json?.permission_mode === "auto_allow" &&
      v1RunAllowedDone.json?.status === "completed" &&
      v1RunAllowedDone.json?.output?.includes("echo:hi-mcp") &&
      v1RunAllowedDone.json?.tool_calls?.length === 1 &&
      v1RunAllowedDone.json.tool_calls[0].name === "mcp__mock__echo_tool" &&
      v1RunAllowedDone.json.tool_calls[0].is_error === false &&
      v1RunToolEvents.some((e) => e.phase === "started" && e.tool === "mcp__mock__echo_tool" && e.run_id === v1RunAllowed.json?.id) &&
      v1RunToolEvents.some((e) => e.phase === "completed" && e.is_error === false && e.tool === "mcp__mock__echo_tool"),
    JSON.stringify({ status: v1RunAllowedDone.json?.status, tool_calls: v1RunAllowedDone.json?.tool_calls, events: v1RunToolEvents }),
  );

  const v1RunSlow = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockllm/mock-1", input: "CALL_BASH_SLOW via runs", permission_mode: "auto_allow" },
  });
  const v1RunSlowRunning = await waitFor(async () => {
    const r = await http(baseUrl, `/api/sessions/${v1RunSlow.json?.conversation_id}`);
    return r.json?.runStatus === "running" ? r : null;
  }, 5000);
  const v1RunCancelAt = Date.now();
  const v1RunCancelled = await http(baseUrl, `/v1/runs/${v1RunSlow.json?.id}/cancel`, { method: "POST" });
  const v1RunCancelMs = Date.now() - v1RunCancelAt;
  const v1RunCancelSnap = await http(baseUrl, `/api/sessions/${v1RunSlow.json?.conversation_id}`);
  const v1RunCancelPolled = await http(baseUrl, `/v1/runs/${v1RunSlow.json?.id}`);
  const v1RunCancelEvents = parseRunSse((await http(baseUrl, `/v1/runs/${v1RunSlow.json?.id}/events`)).text);
  check(
    "POST /v1/runs/:id/cancel aborts an in-flight run (cancelled status, idle session, done event)",
    v1RunSlow.status === 202 &&
      v1RunSlowRunning?.json?.runStatus === "running" &&
      v1RunCancelled.status === 200 &&
      v1RunCancelled.json?.status === "cancelled" &&
      typeof v1RunCancelled.json?.cancelled_at === "number" &&
      typeof v1RunCancelled.json?.completed_at === "number" &&
      v1RunCancelPolled.json?.status === "cancelled" &&
      v1RunCancelSnap.json?.runStatus === "idle" &&
      v1RunCancelSnap.json?.pendingPermissions?.length === 0 &&
      v1RunCancelEvents.filter((e) => e.event === "done").length === 1 &&
      v1RunCancelEvents[v1RunCancelEvents.length - 1]?.data?.status === "cancelled" &&
      v1RunCancelEvents[v1RunCancelEvents.length - 1]?.event === "done" &&
      v1RunCancelMs < 5000,
    JSON.stringify({ cancel: v1RunCancelled.status, status: v1RunCancelled.json?.status, ms: v1RunCancelMs, snap: v1RunCancelSnap.json?.runStatus }),
  );
  const v1RunCancelAgain = await http(baseUrl, `/v1/runs/${v1RunSlow.json?.id}/cancel`, { method: "POST" });
  const v1RunAfterCancel = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", conversation_id: v1RunSlow.json?.conversation_id, input: "after cancel runs" },
  });
  const v1RunAfterCancelDone = await waitRunTerminal(baseUrl, v1RunAfterCancel.json?.id);
  check(
    "cancelling a terminal run is idempotent and the conversation stays usable for new runs",
    v1RunCancelAgain.status === 200 &&
      v1RunCancelAgain.json?.status === "cancelled" &&
      v1RunCancelAgain.json?.cancelled_at === v1RunCancelled.json?.cancelled_at &&
      v1RunCancelAgain.json?.output === null &&
      v1RunAfterCancel.status === 202 &&
      v1RunAfterCancelDone.json?.status === "completed" &&
      v1RunAfterCancelDone.json?.output?.includes("MOCK-REPLY: after cancel runs"),
    JSON.stringify({ again: v1RunCancelAgain.json?.status, after: v1RunAfterCancelDone.json?.status }),
  );

  // ======================================================================
  // MCP request header forwarding (ADR-009)
  // ======================================================================
  const mcpHttpStatus = await waitMcpState(baseUrl, "mcphttp", "connected");
  const mcpHttpServer = mcpHttpStatus?.servers?.find((s) => s.name === "mcphttp");
  const mcpHttpInit = mcpHttp.requests.find((r) => r.rpc === "initialize");
  check(
    "HTTP MCP server connects with ${VAR}-interpolated url/headers (inline templates) and lists tools",
    mcpHttpServer?.state === "connected" &&
      mcpHttpServer?.transport === "http" &&
      mcpHttpServer?.source === "global" &&
      mcpHttpServer?.tools?.some((t) => t.name === "mcp__mcphttp__echo_tool") &&
      mcpHttpInit?.path === "/mcp?env=alpha" &&
      mcpHttpInit?.headers["x-api-version"] === "v1-alpha" &&
      mcpHttpInit?.headers.authorization === "Bearer static-secret" &&
      mcpHttpInit?.headers["x-tenant-id"] === "static-default",
    JSON.stringify({ state: mcpHttpServer?.state, init: mcpHttpInit?.headers, path: mcpHttpInit?.path }),
  );

  const fwdChatStart = mcpHttp.requests.length;
  const fwdChat = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    headers: {
      "x-tenant-id": "tenant-A",
      "x-user-id": "user-1",
      "x-corp-token": "Bearer corp-abc",
      "x-not-forwarded": "should-not-leave",
    },
    body: { scenario_id: "e2e-all", messages: [{ role: "user", content: "CALL_MCP_HTTP via chat" }], permission_mode: "auto_allow" },
  });
  const fwdChatSlice = mcpHttp.requests.slice(fwdChatStart);
  const fwdChatCall = [...fwdChatSlice].reverse().find((r) => r.rpc === "tools/call");
  const fwdChatInit = fwdChatSlice.find((r) => r.rpc === "initialize");
  check(
    "POST /v1/chat/completions forwards whitelisted request headers to HTTP MCP via a per-identity connection",
    fwdChat.status === 200 &&
      fwdChat.json?.choices?.[0]?.message?.content?.includes("echo:http-hi") &&
      fwdChatCall?.headers["x-tenant-id"] === "tenant-A" &&
      fwdChatCall?.headers["x-user-id"] === "user-1" &&
      fwdChatCall?.headers["x-crm-auth"] === "Bearer corp-abc" &&
      fwdChatCall?.headers.authorization === "Bearer static-secret" &&
      fwdChatCall?.headers["x-api-version"] === "v1-alpha" &&
      fwdChatCall?.headers["x-not-forwarded"] === undefined &&
      fwdChatInit?.headers["x-tenant-id"] === "tenant-A" &&
      fwdChatInit?.headers["x-crm-auth"] === "Bearer corp-abc",
    JSON.stringify({ status: fwdChat.status, content: fwdChat.json?.choices?.[0]?.message?.content, headers: fwdChatCall?.headers }),
  );

  const fwdRunStart = mcpHttp.requests.length;
  const fwdRun1 = await http(baseUrl, "/v1/runs", {
    method: "POST",
    headers: { "x-tenant-id": "tenant-B", "x-corp-token": "Bearer corp-run" },
    body: { scenario_id: "e2e-all", input: "CALL_MCP_HTTP via runs", permission_mode: "auto_allow" },
  });
  const fwdRun1Done = await waitRunTerminal(baseUrl, fwdRun1.json?.id);
  const fwdRun1Slice = mcpHttp.requests.slice(fwdRunStart);
  const fwdRun1Call = [...fwdRun1Slice].reverse().find((r) => r.rpc === "tools/call");
  check(
    "POST /v1/runs captures request headers at submission and forwards them to MCP for the whole async run",
    fwdRun1.status === 202 &&
      fwdRun1Done.json?.status === "completed" &&
      fwdRun1Done.json?.output?.includes("echo:http-hi") &&
      fwdRun1Call?.headers["x-tenant-id"] === "tenant-B" &&
      fwdRun1Call?.headers["x-crm-auth"] === "Bearer corp-run" &&
      fwdRun1Call?.headers.authorization === "Bearer static-secret" &&
      fwdRun1Call?.headers["x-user-id"] === undefined &&
      fwdRun1Slice.some((r) => r.rpc === "initialize" && r.headers["x-tenant-id"] === "tenant-B"),
    JSON.stringify({ status: fwdRun1Done.json?.status, output: fwdRun1Done.json?.output, headers: fwdRun1Call?.headers }),
  );

  const fwdRun2Start = mcpHttp.requests.length;
  const fwdRun2 = await http(baseUrl, "/v1/runs", {
    method: "POST",
    headers: { "x-tenant-id": "tenant-C", "x-user-id": "user-3" },
    body: { scenario_id: "e2e-all", conversation_id: fwdRun1.json?.conversation_id, input: "CALL_MCP_HTTP second turn", permission_mode: "auto_allow" },
  });
  const fwdRun2Done = await waitRunTerminal(baseUrl, fwdRun2.json?.id);
  const fwdRun2Slice = mcpHttp.requests.slice(fwdRun2Start);
  const fwdRun2Call = [...fwdRun2Slice].reverse().find((r) => r.rpc === "tools/call");
  check(
    "each /v1/runs request uses its own headers (no sticky identity across turns)",
    fwdRun2.status === 202 &&
      fwdRun2Done.json?.status === "completed" &&
      fwdRun2Done.json?.output?.includes("echo:http-hi") &&
      fwdRun2Call?.headers["x-tenant-id"] === "tenant-C" &&
      fwdRun2Call?.headers["x-user-id"] === "user-3" &&
      fwdRun2Call?.headers["x-crm-auth"] === undefined &&
      fwdRun2Slice.some((r) => r.rpc === "initialize" && r.headers["x-tenant-id"] === "tenant-C"),
    JSON.stringify({ status: fwdRun2Done.json?.status, headers: fwdRun2Call?.headers }),
  );

  const fwdPlainStart = mcpHttp.requests.length;
  const fwdPlain = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", messages: [{ role: "user", content: "CALL_MCP_HTTP no headers" }], permission_mode: "auto_allow" },
  });
  const fwdPlainCall = [...mcpHttp.requests.slice(fwdPlainStart)].reverse().find((r) => r.rpc === "tools/call");
  check(
    "API calls without forwarded headers use the shared static-header MCP connection",
    fwdPlain.status === 200 &&
      fwdPlain.json?.choices?.[0]?.message?.content?.includes("echo:http-hi") &&
      fwdPlainCall?.headers["x-tenant-id"] === "static-default" &&
      fwdPlainCall?.headers["x-crm-auth"] === undefined &&
      fwdPlainCall?.headers["x-user-id"] === undefined,
    JSON.stringify({ headers: fwdPlainCall?.headers }),
  );

  const scanText = async (dir, needles) => {
    const hits = [];
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) hits.push(...(await scanText(full, needles)));
      else if (ent.isFile()) {
        const text = await readFile(full, "utf8").catch(() => "");
        for (const needle of needles) if (text.includes(needle)) hits.push(`${path.relative(agentHome, full)}:${needle}`);
      }
    }
    return hits;
  };
  const fwdLeaked = await scanText(agentHome, ["corp-abc", "corp-run", "tenant-A", "tenant-B", "tenant-C", "user-3"]);
  check(
    "forwarded header values and per-request identities are never persisted in sessions, sidecar or run files",
    fwdLeaked.length === 0,
    fwdLeaked.join(", "),
  );

  const mcpAuthFailed = await waitMcpState(baseUrl, "mcphttpauth", "failed");
  const mcpAuthSrv = mcpAuthFailed?.servers?.find((s) => s.name === "mcphttpauth");
  const mcpAuthInitFail = mcpHttpAuth.requests.find((r) => r.rpc === "initialize");
  const mcpAuthStart = mcpHttpAuth.requests.length;
  const mcpAuthRun = await http(baseUrl, "/v1/runs", {
    method: "POST",
    headers: { "x-corp-token": "Bearer user-ok" },
    body: { scenario_id: "e2e-all", input: "CALL_MCP_AUTH per-user init", permission_mode: "auto_allow" },
  });
  const mcpAuthRunDone = await waitRunTerminal(baseUrl, mcpAuthRun.json?.id);
  const mcpAuthSlice = mcpHttpAuth.requests.slice(mcpAuthStart);
  const mcpAuthCall = [...mcpAuthSlice].reverse().find((r) => r.rpc === "tools/call");
  const mcpAuthConnected = await waitMcpState(baseUrl, "mcphttpauth", "connected");
  const mcpAuthSrvAfter = mcpAuthConnected?.servers?.find((s) => s.name === "mcphttpauth");
  check(
    "HTTP MCP server requiring auth at initialize: static connect fails, per-request headers open a pooled connection and register tools",
    mcpAuthSrv?.state === "failed" &&
      mcpAuthInitFail?.headers.authorization === undefined &&
      mcpAuthRun.status === 202 &&
      mcpAuthRunDone.json?.status === "completed" &&
      mcpAuthRunDone.json?.output?.includes("echo:auth-hi") &&
      mcpAuthCall?.headers.authorization === "Bearer user-ok" &&
      mcpAuthSlice.some((r) => r.rpc === "initialize" && r.headers.authorization === "Bearer user-ok") &&
      mcpAuthSrvAfter?.state === "connected" &&
      mcpAuthSrvAfter?.tools?.some((t) => t.name === "mcp__mcphttpauth__echo_tool"),
    JSON.stringify({ before: mcpAuthSrv?.state, after: mcpAuthSrvAfter?.state, status: mcpAuthRunDone.json?.status, headers: mcpAuthCall?.headers }),
  );

  const mcpJsonPath = path.join(agentHome, "agent", "mcp.json");
  const mcpBaseText = await readFile(mcpJsonPath, "utf8");
  const mcpBaseDoc = JSON.parse(mcpBaseText);
  const mcpReloadDoc = {
    ...mcpBaseDoc,
    mcpServers: {
      ...mcpBaseDoc.mcpServers,
      mcphttp_added: { type: "http", url: mcpHttp.url + "?added=1" },
      badenv: { type: "http", url: mcpHttp.url + "?badenv=1", headers: { Authorization: "Bearer ${E2E_MCP_MISSING}" } },
      badfwd: { type: "http", url: mcpHttp.url, forwardHeaders: ["authorization"] },
      badstdio: { command: process.execPath, args: [path.join(here, "mock-mcp-server.mjs")], forwardHeaders: ["x-tenant-id"] },
    },
  };
  await writeFile(mcpJsonPath, JSON.stringify(mcpReloadDoc, null, 2));
  const mcpReload = await http(baseUrl, "/api/mcp/reload", { method: "POST" });
  const mcpAdded = await waitMcpState(baseUrl, "mcphttp_added", "connected");
  const mcpBadEnv = await waitMcpState(baseUrl, "badenv", "failed");
  const addedSrv = mcpAdded?.servers?.find((s) => s.name === "mcphttp_added");
  const badEnvSrv = mcpBadEnv?.servers?.find((s) => s.name === "badenv");
  check(
    "POST /api/mcp/reload hot-adds servers, reports missing ${VAR} env errors per server and rejects unsafe forwarding configs",
    mcpReload.status === 200 &&
      addedSrv?.state === "connected" &&
      addedSrv?.tools?.some((t) => t.name === "mcp__mcphttp_added__echo_tool") &&
      badEnvSrv?.state === "failed" &&
      String(badEnvSrv?.error).includes("E2E_MCP_MISSING") &&
      !mcpAdded?.servers?.some((s) => s.name === "badfwd" || s.name === "badstdio") &&
      mcpAdded?.errors?.some((e) => e.includes("badfwd") && e.includes("不允许透传请求头")) &&
      mcpAdded?.errors?.some((e) => e.includes("badstdio") && e.includes("仅支持 HTTP")),
    JSON.stringify({ added: addedSrv?.state, badenv: badEnvSrv?.error, errors: mcpAdded?.errors }),
  );
  await writeFile(mcpJsonPath, mcpBaseText);
  const mcpRestored = await http(baseUrl, "/api/mcp/reload", { method: "POST" });
  const afterRestoreStatus = await waitFor(async () => {
    const r = await http(baseUrl, "/api/mcp/status");
    const names = (r.json?.servers ?? []).map((s) => s.name);
    return names.includes("mcphttp_added") || names.includes("badenv") || (r.json?.errors?.length ?? 0) > 0 ? null : r;
  }, 5000);
  check(
    "reloading after restoring mcp.json removes deleted servers and clears config errors",
    mcpRestored.status === 200 &&
      Boolean(afterRestoreStatus) &&
      afterRestoreStatus.json.servers.some((s) => s.name === "mcphttp" && s.state === "connected") &&
      afterRestoreStatus.json.servers.some((s) => s.name === "mock") &&
      afterRestoreStatus.json.errors.length === 0,
    JSON.stringify({ status: mcpRestored.status, names: afterRestoreStatus?.json?.servers?.map((s) => `${s.name}:${s.state}`), errors: afterRestoreStatus?.json?.errors }),
  );

  // ======================================================================
  // Scenario configuration (ADR-010)
  // ======================================================================
  const requestToolNames = (req) => (req?.tools ?? []).map((t) => t?.function?.name ?? t?.name ?? "");
  const requestSystemText = (req) =>
    (req?.messages ?? [])
      .filter((m) => m && (m.role === "system" || m.role === "developer"))
      .map(messageText)
      .join("\n");

  const scenarioCreateDoc = {
    id: "crm",
    name: "CRM 助手",
    description: "客户跟进场景",
    model: "mockllm/mock-2",
    mcpServers: ["mock"],
    skills: ["e2e-skill", "crm-only"],
    permissions: { allow: ["mcp__mock__*"], deny: ["bash"] },
    systemPrompt: "SCENARIO_RULE_OLD",
  };
  const scenarioCrm = await http(baseUrl, "/api/scenarios", { method: "POST", body: scenarioCreateDoc });
  const scenarioFile = JSON.parse(await readFile(path.join(agentHome, "scenarios", "crm", "scenario.json"), "utf8").catch(() => "{}"));
  check(
    "POST /api/scenarios creates a scenario under $AGENT_HOME/scenarios/<id>/scenario.json",
    scenarioCrm.status === 200 &&
      scenarioCrm.json?.id === "crm" &&
      scenarioCrm.json?.name === "CRM 助手" &&
      scenarioCrm.json?.model === "mockllm/mock-2" &&
      Array.isArray(scenarioCrm.json?.mcpServers) &&
      scenarioCrm.json.mcpServers[0] === "mock" &&
      scenarioCrm.json?.skills?.includes("crm-only") &&
      scenarioCrm.json?.permissions?.allow?.[0] === "mcp__mock__*" &&
      scenarioCrm.json?.permissions?.deny?.[0] === "bash" &&
      scenarioCrm.json?.systemPrompt === "SCENARIO_RULE_OLD" &&
      typeof scenarioCrm.json?.createdAt === "number" &&
      scenarioFile.id === "crm" &&
      scenarioFile.name === "CRM 助手" &&
      await exists(path.join(agentHome, "scenarios", "crm", "skills")),
    scenarioCrm.text.slice(0, 300),
  );

  const scenarioBadId = await http(baseUrl, "/api/scenarios", { method: "POST", body: { id: "../escape", name: "Bad" } });
  const scenarioBadModel = await http(baseUrl, "/api/scenarios", { method: "POST", body: { id: "badmodel", name: "Bad", model: "nope/nope" } });
  const scenarioDup = await http(baseUrl, "/api/scenarios", { method: "POST", body: scenarioCreateDoc });
  const scenarioMissingGet = await http(baseUrl, "/api/scenarios/nope");
  const scenarioMissingPut = await http(baseUrl, "/api/scenarios/nope", { method: "PUT", body: { id: "nope", name: "x" } });
  const scenarioMissingDel = await http(baseUrl, "/api/scenarios/nope", { method: "DELETE" });
  const scenarioList = await http(baseUrl, "/api/scenarios");
  const scenarioOne = await http(baseUrl, "/api/scenarios/crm");
  check(
    "scenarios API validates input, rejects duplicates and returns 404 for unknown ids",
    scenarioBadId.status === 400 &&
      scenarioBadId.json?.code === "INVALID_COMMAND" &&
      scenarioBadModel.status === 400 &&
      scenarioBadModel.json?.code === "MODEL_NOT_FOUND" &&
      scenarioDup.status === 400 &&
      scenarioDup.json?.code === "INVALID_COMMAND" &&
      scenarioMissingGet.status === 404 &&
      scenarioMissingGet.json?.code === "NOT_FOUND" &&
      scenarioMissingPut.status === 404 &&
      scenarioMissingDel.status === 404 &&
      scenarioList.status === 200 &&
      scenarioList.json?.some((s) => s.id === "crm") &&
      scenarioOne.status === 200 &&
      scenarioOne.json?.id === "crm",
    JSON.stringify({
      badId: scenarioBadId.status,
      badModel: scenarioBadModel.json?.code,
      dup: scenarioDup.json?.code,
      missing: [scenarioMissingGet.status, scenarioMissingPut.status, scenarioMissingDel.status],
    }),
  );

  // Scenario-specific skills live under $AGENT_HOME/scenarios/<id>/skills/
  await mkdir(path.join(agentHome, "scenarios", "crm", "skills", "crm-only"), { recursive: true });
  await writeFile(
    path.join(agentHome, "scenarios", "crm", "skills", "crm-only", "SKILL.md"),
    "---\nname: crm-only\ndescription: Skill only available inside the CRM scenario.\n---\n\n# CRM scenario skill\n\nCRM_ONLY_BODY\n",
  );
  await writeFile(
    path.join(agentHome, "scenarios", "crm", "prompts", "crm-style.md"),
    "SCENARIO_PROMPT_SNIPPET_BODY\n",
  );

  const scenarioResources = await http(baseUrl, "/api/scenarios/crm/resources");
  const scenarioResourcesMissing = await http(baseUrl, "/api/scenarios/nope/resources");
  check(
    "GET /api/scenarios/:id/resources returns scenario skills (with content) and prompt snippets",
    scenarioResources.status === 200 &&
      scenarioResources.json?.scenario?.id === "crm" &&
      scenarioResources.json?.skills?.length === 1 &&
      scenarioResources.json.skills[0]?.name === "crm-only" &&
      scenarioResources.json.skills[0]?.source === "scenario" &&
      scenarioResources.json.skills[0]?.scenarioId === "crm" &&
      scenarioResources.json.skills[0]?.scenarioName === "CRM 助手" &&
      String(scenarioResources.json.skills[0]?.content ?? "").includes("CRM_ONLY_BODY") &&
      scenarioResources.json?.prompts?.length === 1 &&
      scenarioResources.json.prompts[0]?.name === "crm-style" &&
      String(scenarioResources.json.prompts[0]?.content ?? "").includes("SCENARIO_PROMPT_SNIPPET_BODY") &&
      scenarioResourcesMissing.status === 404 &&
      scenarioResourcesMissing.json?.code === "NOT_FOUND",
    scenarioResources.text.slice(0, 300),
  );

  const scenarioSkillCreate = await http(baseUrl, "/api/scenarios/crm/skills", {
    method: "POST",
    body: { name: "http-skill", description: "HTTP skill", content: "# HTTP skill\n\nHTTP_SKILL_BODY" },
  });
  const scenarioSkillDup = await http(baseUrl, "/api/scenarios/crm/skills", {
    method: "POST",
    body: { name: "http-skill", description: "dup" },
  });
  const scenarioSkillBad = await http(baseUrl, "/api/scenarios/crm/skills", {
    method: "POST",
    body: { name: "Bad Name", description: "bad" },
  });
  const scenarioSkillFile = path.join(agentHome, "scenarios", "crm", "skills", "http-skill", "SKILL.md");
  const scenarioSkillUpdate = await http(baseUrl, "/api/scenarios/crm/skills/http-skill", {
    method: "PUT",
    body: { content: "---\nname: http-skill\ndescription: HTTP skill v2\n---\n\nHTTP_SKILL_V2\n" },
  });
  const scenarioSkillUpdateBad = await http(baseUrl, "/api/scenarios/crm/skills/http-skill", {
    method: "PUT",
    body: { content: "---\nname: other\ndescription: d\n---\n\nX\n" },
  });
  const scenarioSkillMissingUpdate = await http(baseUrl, "/api/scenarios/crm/skills/no-such-skill", {
    method: "PUT",
    body: { content: "---\nname: no-such-skill\ndescription: d\n---\n\nX\n" },
  });
  check(
    "scenario skill API creates (auto-appending to the whitelist), updates and validates SKILL.md",
    scenarioSkillCreate.status === 201 &&
      scenarioSkillCreate.json?.scenario?.skills?.includes("http-skill") &&
      scenarioSkillCreate.json?.skills?.some((s) => s.name === "http-skill" && String(s.content ?? "").includes("HTTP_SKILL_BODY")) &&
      (await exists(scenarioSkillFile)) &&
      scenarioSkillDup.status === 400 &&
      scenarioSkillDup.json?.code === "INVALID_COMMAND" &&
      scenarioSkillBad.status === 400 &&
      scenarioSkillUpdate.status === 200 &&
      scenarioSkillUpdate.json?.skills?.some(
        (s) => s.name === "http-skill" && s.description === "HTTP skill v2" && String(s.content ?? "").includes("HTTP_SKILL_V2"),
      ) &&
      scenarioSkillUpdateBad.status === 400 &&
      scenarioSkillMissingUpdate.status === 404,
    JSON.stringify({
      create: scenarioSkillCreate.status,
      dup: scenarioSkillDup.status,
      bad: scenarioSkillBad.status,
      update: scenarioSkillUpdate.status,
      mismatch: scenarioSkillUpdateBad.status,
      missing: scenarioSkillMissingUpdate.status,
    }),
  );

  const scenarioPromptCreate = await http(baseUrl, "/api/scenarios/crm/prompts", {
    method: "POST",
    body: { name: "http-prompt", content: "HTTP_PROMPT_BODY" },
  });
  const scenarioPromptCreatedFile = await exists(path.join(agentHome, "scenarios", "crm", "prompts", "http-prompt.md"));
  const scenarioPromptDup = await http(baseUrl, "/api/scenarios/crm/prompts", {
    method: "POST",
    body: { name: "http-prompt", content: "dup" },
  });
  const scenarioPromptBadName = await http(baseUrl, "/api/scenarios/crm/prompts", {
    method: "POST",
    body: { name: "../escape", content: "x" },
  });
  const scenarioPromptBlank = await http(baseUrl, "/api/scenarios/crm/prompts", {
    method: "POST",
    body: { name: "blank", content: "   " },
  });
  const scenarioPromptUpdate = await http(baseUrl, "/api/scenarios/crm/prompts/http-prompt", {
    method: "PUT",
    body: { content: "HTTP_PROMPT_V2" },
  });
  const scenarioPromptMissingUpdate = await http(baseUrl, "/api/scenarios/crm/prompts/no-such", {
    method: "PUT",
    body: { content: "x" },
  });
  const scenarioPromptDelete = await http(baseUrl, "/api/scenarios/crm/prompts/http-prompt", { method: "DELETE" });
  const scenarioPromptDeleteAgain = await http(baseUrl, "/api/scenarios/crm/prompts/http-prompt", { method: "DELETE" });
  check(
    "scenario prompt API creates, updates, deletes and validates prompt snippets",
    scenarioPromptCreate.status === 201 &&
      scenarioPromptCreate.json?.prompts?.some((p) => p.name === "http-prompt" && p.content === "HTTP_PROMPT_BODY") &&
      scenarioPromptCreatedFile &&
      scenarioPromptDup.status === 400 &&
      scenarioPromptBadName.status === 400 &&
      scenarioPromptBlank.status === 400 &&
      scenarioPromptUpdate.status === 200 &&
      scenarioPromptUpdate.json?.prompts?.some((p) => p.name === "http-prompt" && p.content === "HTTP_PROMPT_V2") &&
      scenarioPromptMissingUpdate.status === 404 &&
      scenarioPromptDelete.status === 200 &&
      !scenarioPromptDelete.json?.prompts?.some((p) => p.name === "http-prompt") &&
      scenarioPromptDeleteAgain.status === 404,
    JSON.stringify({
      create: scenarioPromptCreate.status,
      dup: scenarioPromptDup.status,
      badName: scenarioPromptBadName.status,
      blank: scenarioPromptBlank.status,
      update: scenarioPromptUpdate.status,
      missing: scenarioPromptMissingUpdate.status,
      del: scenarioPromptDelete.status,
      delAgain: scenarioPromptDeleteAgain.status,
    }),
  );

  const scenarioSkillDelete = await http(baseUrl, "/api/scenarios/crm/skills/http-skill", { method: "DELETE" });
  const scenarioSkillDeleteAgain = await http(baseUrl, "/api/scenarios/crm/skills/http-skill", { method: "DELETE" });
  check(
    "deleting a scenario skill removes its directory and whitelist entry",
    scenarioSkillDelete.status === 200 &&
      !scenarioSkillDelete.json?.skills?.some((s) => s.name === "http-skill") &&
      !scenarioSkillDelete.json?.scenario?.skills?.includes("http-skill") &&
      scenarioSkillDelete.json?.scenario?.skills?.includes("crm-only") &&
      !(await exists(path.join(agentHome, "scenarios", "crm", "skills", "http-skill"))) &&
      scenarioSkillDeleteAgain.status === 404,
    JSON.stringify({
      del: scenarioSkillDelete.status,
      skills: scenarioSkillDelete.json?.scenario?.skills,
      delAgain: scenarioSkillDeleteAgain.status,
    }),
  );

  const scenarioSession = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "crm" } });
  const scenarioSessionId = scenarioSession.json?.id;
  const scenarioSessionUnknown = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "nope" } });
  const scenarioSessionsList = await http(baseUrl, "/api/sessions");
  const scenarioExplicitModel = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "crm", model: "mockllm/mock-1" } });
  check(
    "POST /api/sessions with scenarioId binds the scenario and uses its default model (explicit model overrides)",
    scenarioSession.status === 200 &&
      scenarioSession.json?.scenarioId === "crm" &&
      scenarioSession.json?.model === "mockllm/mock-2" &&
      scenarioSessionUnknown.status === 404 &&
      scenarioSessionUnknown.json?.code === "NOT_FOUND" &&
      scenarioSessionsList.json?.some((s) => s.id === scenarioSessionId && s.scenarioId === "crm") &&
      scenarioExplicitModel.status === 200 &&
      scenarioExplicitModel.json?.scenarioId === "crm" &&
      scenarioExplicitModel.json?.model === "mockllm/mock-1",
    JSON.stringify({ created: scenarioSession.json, unknown: scenarioSessionUnknown.status, explicit: scenarioExplicitModel.json?.model }),
  );

  const wsScn = await openWs(wsUrl);
  const snapScn0 = await http(baseUrl, `/api/sessions/${scenarioSessionId}`);
  await wsScn.request("session.subscribe", { sessionId: scenarioSessionId, afterSeq: snapScn0.json.lastSeq });
  const scnStartPlain = wsScn.nextSeq();
  await wsScn.request("session.command", { sessionId: scenarioSessionId, command: { type: "prompt", text: "hello scenario crm" } });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartPlain });
  const scnPlainReq = llm.requests.at(-1);
  const scnPlainTools = requestToolNames(scnPlainReq);
  check(
    "scenario session uses the scenario model, appends its system prompt and filters MCP tools to mcpServers",
    scnPlainReq?.model === "mock-2" &&
      requestSystemText(scnPlainReq).includes("SCENARIO_RULE_OLD") &&
      scnPlainTools.includes("mcp__mock__echo_tool") &&
      !scnPlainTools.includes("mcp__mcphttp__echo_tool") &&
      scnPlainTools.includes("read"),
    JSON.stringify({ model: scnPlainReq?.model, hasRule: requestSystemText(scnPlainReq).includes("SCENARIO_RULE_OLD"), mcpTools: scnPlainTools.filter((n) => n.startsWith("mcp__")) }),
  );

  const scnStartAllow = wsScn.nextSeq();
  await wsScn.request("session.command", { sessionId: scenarioSessionId, command: { type: "prompt", text: "CALL_MCP please" } });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartAllow });
  const scnAllowSlice = wsScn.events.slice(scnStartAllow);
  const scnAllowTool = scnAllowSlice.find((e) => e.type === "tool.completed" && e.payload.tool === "mcp__mock__echo_tool");
  const scnStartDeny = wsScn.nextSeq();
  await wsScn.request("session.command", { sessionId: scenarioSessionId, command: { type: "prompt", text: "CALL_BASH please" } });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartDeny });
  const scnDenySlice = wsScn.events.slice(scnStartDeny);
  const scnDenyTool = scnDenySlice.find((e) => e.type === "tool.completed" && e.payload.tool === "bash");
  check(
    "scenario permissions overlay: extra allow auto-approves mcp__mock__* and extra deny blocks bash without prompting",
    !scnAllowSlice.some((e) => e.type === "permission.requested") &&
      scnAllowTool?.payload.isError === false &&
      scnAllowTool.payload.content.includes("echo:hi-mcp") &&
      !scnDenySlice.some((e) => e.type === "permission.requested") &&
      scnDenyTool?.payload.isError === true &&
      scnDenyTool.payload.content.includes("Permission denied"),
    JSON.stringify({ allow: scnAllowTool?.payload, deny: scnDenyTool?.payload }),
  );

  const scnStartSkill = wsScn.nextSeq();
  const scnSlashE2e = await wsScn.request("session.command", {
    sessionId: scenarioSessionId,
    command: { type: "slash", name: "skill:e2e-skill", args: "please" },
  });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartSkill });
  const scnSkillUser = JSON.stringify(llm.requests.at(-1)?.messages?.filter((m) => m.role === "user" && !messageText(m).startsWith("MEMORY-INJECT:")).at(-1)?.content ?? "");
  const scnStartCrmSkill = wsScn.nextSeq();
  const scnSlashCrm = await wsScn.request("session.command", {
    sessionId: scenarioSessionId,
    command: { type: "slash", name: "skill:crm-only", args: "go" },
  });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartCrmSkill });
  const scnCrmSkillUser = JSON.stringify(llm.requests.at(-1)?.messages?.filter((m) => m.role === "user" && !messageText(m).startsWith("MEMORY-INJECT:")).at(-1)?.content ?? "");
  const scnSlashEval = await wsScn.request("session.command", {
    sessionId: scenarioSessionId,
    command: { type: "slash", name: "skill:eval-skill" },
  });
  const scnStartRaw = wsScn.nextSeq();
  await wsScn.request("session.command", { sessionId: scenarioSessionId, command: { type: "prompt", text: "/skill:eval-skill raw scenario" } });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartRaw });
  const scnRawUser = JSON.stringify(llm.requests.at(-1)?.messages?.filter((m) => m.role === "user" && !messageText(m).startsWith("MEMORY-INJECT:")).at(-1)?.content ?? "");
  check(
    "scenario skills: whitelisted and scenario-dir skills expand via slash; other skills are rejected/hidden",
    scnSlashE2e.ok === true &&
      scnSkillUser.includes("E2E_SKILL_BODY") &&
      scnSlashCrm.ok === true &&
      scnCrmSkillUser.includes("CRM_ONLY_BODY") &&
      scnSlashEval.ok === false &&
      scnSlashEval.error?.code === "INVALID_COMMAND" &&
      scnRawUser.includes("/skill:eval-skill raw scenario") &&
      !scnRawUser.includes("EVAL_SKILL_BAD"),
    JSON.stringify({ e2e: scnSkillUser.includes("E2E_SKILL_BODY"), crm: scnCrmSkillUser.includes("CRM_ONLY_BODY"), evalErr: scnSlashEval.error?.code, raw: scnRawUser.slice(0, 80) }),
  );

  const scenarioUpdated = await http(baseUrl, "/api/scenarios/crm", {
    method: "PUT",
    body: { ...scenarioCreateDoc, name: "CRM 助手 v2", systemPrompt: "SCENARIO_RULE_NEW" },
  });
  const scenarioPutMismatch = await http(baseUrl, "/api/scenarios/crm", {
    method: "PUT",
    body: { ...scenarioCreateDoc, id: "other-id" },
  });
  const scnStartAfterUpdate = wsScn.nextSeq();
  await wsScn.request("session.command", { sessionId: scenarioSessionId, command: { type: "prompt", text: "after scenario update" } });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartAfterUpdate });
  const scnAfterUpdateSystem = requestSystemText(llm.requests.at(-1));
  const scnSnapAfterUpdate = await http(baseUrl, `/api/sessions/${scenarioSessionId}`);
  check(
    "PUT /api/scenarios/:id updates the scenario and idle bound sessions pick up the new rules",
    scenarioUpdated.status === 200 &&
      scenarioUpdated.json?.name === "CRM 助手 v2" &&
      scenarioUpdated.json?.systemPrompt === "SCENARIO_RULE_NEW" &&
      scenarioPutMismatch.status === 400 &&
      scnAfterUpdateSystem.includes("SCENARIO_RULE_NEW") &&
      !scnAfterUpdateSystem.includes("SCENARIO_RULE_OLD") &&
      scnSnapAfterUpdate.json?.info?.scenarioId === "crm",
    JSON.stringify({ updated: scenarioUpdated.json?.name, systemOk: scnAfterUpdateSystem.includes("SCENARIO_RULE_NEW"), old: scnAfterUpdateSystem.includes("SCENARIO_RULE_OLD") }),
  );

  // --- OpenAI API scenario selection (chat completions + runs) ---
  const scenarioApi = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "api-scn",
      name: "API 场景",
      model: "mockllm/mock-2",
      mcpServers: ["mcphttp"],
      permissions: { allow: ["mcp__mcphttp__*"] },
      systemPrompt: "SCENARIO_API_RULE",
    },
  });
  const scenarioOther = await http(baseUrl, "/api/scenarios", { method: "POST", body: { id: "other", name: "其他" } });
  const scnChat = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "api-scn", messages: [{ role: "user", content: "hello scenario chat" }] },
  });
  const scnChatReq = llm.requests.at(-1);
  const scnChatTools = requestToolNames(scnChatReq);
  check(
    "OpenAI chat completions: scenario_id selects scenario model, system prompt, MCP subset and permissions",
    scenarioApi.status === 200 &&
      scenarioOther.status === 200 &&
      scnChat.status === 200 &&
      scnChat.json?.scenario_id === "api-scn" &&
      scnChat.headers.get("x-scenario-id") === "api-scn" &&
      scnChat.json?.model === "mockllm/mock-2" &&
      scnChat.json?.choices?.[0]?.message?.content?.includes("MOCK-REPLY: hello scenario chat") &&
      scnChatReq?.model === "mock-2" &&
      requestSystemText(scnChatReq).includes("SCENARIO_API_RULE") &&
      scnChatTools.includes("mcp__mcphttp__echo_tool") &&
      !scnChatTools.includes("mcp__mock__echo_tool"),
    JSON.stringify({ status: scnChat.status, model: scnChat.json?.model, scenario: scnChat.json?.scenario_id, mcpTools: scnChatTools.filter((n) => n.startsWith("mcp__")) }),
  );
  const scnChatConv = scnChat.json?.conversation_id;
  const scnChatCont = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "api-scn", conversation_id: scnChatConv, messages: [{ role: "user", content: "second scenario chat" }] },
  });
  const scnChatHeader = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    headers: { "x-scenario-id": "api-scn" },
    body: { messages: [{ role: "user", content: "header scenario chat" }] },
  });
  const scnChatUnknown = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "nope", messages: [{ role: "user", content: "hi" }] },
  });
  const scnChatRequired = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { messages: [{ role: "user", content: "missing scenario chat" }] },
  });
  const scnChatMismatch = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { conversation_id: scnChatConv, scenario_id: "other", messages: [{ role: "user", content: "hi" }] },
  });
  check(
    "OpenAI chat requires a scenario: missing scenario_id/X-Scenario-Id returns 400 scenario_required",
    scnChatRequired.status === 400 &&
      scnChatRequired.json?.error?.code === "scenario_required" &&
      scnChatRequired.json?.error?.param === "scenario_id" &&
      scnChatRequired.json?.error?.type === "invalid_request_error",
    JSON.stringify({ status: scnChatRequired.status, error: scnChatRequired.json?.error }),
  );
  check(
    "OpenAI chat: scenario continues without model resets, X-Scenario-Id works, unknown/mismatched scenarios return OpenAI errors",
    scnChatCont.status === 200 &&
      scnChatCont.json?.conversation_id === scnChatConv &&
      scnChatCont.json?.scenario_id === "api-scn" &&
      scnChatCont.json?.model === "mockllm/mock-2" &&
      scnChatCont.json?.choices?.[0]?.message?.content?.includes("MOCK-REPLY: second scenario chat") &&
      scnChatHeader.status === 200 &&
      scnChatHeader.json?.scenario_id === "api-scn" &&
      scnChatHeader.json?.conversation_id !== scnChatConv &&
      scnChatUnknown.status === 404 &&
      scnChatUnknown.json?.error?.code === "scenario_not_found" &&
      scnChatMismatch.status === 409 &&
      scnChatMismatch.json?.error?.code === "scenario_mismatch",
    JSON.stringify({ cont: scnChatCont.status, contModel: scnChatCont.json?.model, header: scnChatHeader.json?.scenario_id, unknown: scnChatUnknown.status, mismatch: scnChatMismatch.status }),
  );

  const scnRun = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "api-scn", input: "CALL_MCP_HTTP via scenario run" },
  });
  const scnRunDone = await waitRunTerminal(baseUrl, scnRun.json?.id);
  const scnRunReq = llm.requests.at(-1);
  const scnRunHeader = await http(baseUrl, "/v1/runs", {
    method: "POST",
    headers: { "x-scenario-id": "api-scn" },
    body: { input: "header scenario run" },
  });
  const scnRunHeaderDone = await waitRunTerminal(baseUrl, scnRunHeader.json?.id);
  const scnRunUnknown = await http(baseUrl, "/v1/runs", { method: "POST", body: { scenario_id: "nope", input: "hi" } });
  const scnRunMismatch = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { conversation_id: scnRun.json?.conversation_id, scenario_id: "other", input: "hi" },
  });
  const scnRunRequired = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { input: "missing scenario run" },
  });
  check(
    "OpenAI runs requires a scenario: missing scenario_id/X-Scenario-Id returns 400 scenario_required",
    scnRunRequired.status === 400 &&
      scnRunRequired.json?.error?.code === "scenario_required" &&
      scnRunRequired.json?.error?.param === "scenario_id" &&
      scnRunRequired.json?.error?.type === "invalid_request_error",
    JSON.stringify({ status: scnRunRequired.status, error: scnRunRequired.json?.error }),
  );
  check(
    "OpenAI runs: scenario_id/X-Scenario-Id bind new runs, apply scenario model/system prompt/permissions, and reject unknown/mismatched scenarios",
    scnRun.status === 202 &&
      scnRun.json?.scenario_id === "api-scn" &&
      scnRun.json?.model === "mockllm/mock-2" &&
      scnRunDone.json?.status === "completed" &&
      scnRunDone.json?.output?.includes("echo:http-hi") &&
      scnRunDone.json?.tool_calls?.some((t) => t.name === "mcp__mcphttp__echo_tool" && t.is_error === false) &&
      scnRunReq?.model === "mock-2" &&
      requestSystemText(scnRunReq).includes("SCENARIO_API_RULE") &&
      scnRunHeader.status === 202 &&
      scnRunHeader.json?.scenario_id === "api-scn" &&
      scnRunHeaderDone.json?.status === "completed" &&
      scnRunHeaderDone.json?.output?.includes("MOCK-REPLY: header scenario run") &&
      scnRunUnknown.status === 404 &&
      scnRunUnknown.json?.error?.code === "scenario_not_found" &&
      scnRunMismatch.status === 409 &&
      scnRunMismatch.json?.error?.code === "scenario_mismatch",
    JSON.stringify({ run: scnRun.status, runScenario: scnRun.json?.scenario_id, done: scnRunDone.json?.status, tools: scnRunDone.json?.tool_calls, unknown: scnRunUnknown.status, mismatch: scnRunMismatch.status }),
  );

  const scenarioDeleted = await http(baseUrl, "/api/scenarios/crm", { method: "DELETE" });
  const scenarioGone = await http(baseUrl, "/api/scenarios/crm");
  const scnSnapAfterDelete = await http(baseUrl, `/api/sessions/${scenarioSessionId}`);
  const scnStartAfterDelete = wsScn.nextSeq();
  await wsScn.request("session.command", { sessionId: scenarioSessionId, command: { type: "prompt", text: "after scenario delete" } });
  await wsScn.waitEvent((e) => e.type === "run.completed", { from: scnStartAfterDelete });
  const scnAfterDeleteSystem = requestSystemText(llm.requests.at(-1));
  const scnCreateAfterDelete = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "crm" } });
  check(
    "DELETE /api/scenarios/:id removes the scenario and its skills dir; bound sessions fall back to default config",
    scenarioDeleted.status === 200 &&
      scenarioDeleted.json?.ok === true &&
      scenarioGone.status === 404 &&
      !(await exists(path.join(agentHome, "scenarios", "crm"))) &&
      scnSnapAfterDelete.json?.info?.scenarioId === null &&
      !scnAfterDeleteSystem.includes("SCENARIO_RULE_NEW") &&
      scnCreateAfterDelete.status === 404,
    JSON.stringify({ deleted: scenarioDeleted.status, gone: scenarioGone.status, scenarioId: scnSnapAfterDelete.json?.info?.scenarioId, hasRule: scnAfterDeleteSystem.includes("SCENARIO_RULE_NEW"), create: scnCreateAfterDelete.status }),
  );
  wsScn.close();
  await http(baseUrl, "/api/scenarios/api-scn", { method: "DELETE" });
  await http(baseUrl, "/api/scenarios/other", { method: "DELETE" });

  // ======================================================================
  // Model configuration management (ADR-011)
  // ======================================================================
  const modelsPath = path.join(agentHome, "agent", "models.json");
  const readModelsFile = async () => JSON.parse(await readFile(modelsPath, "utf8"));
  const modelRefPath = (provider, id) => `/api/models/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`;

  const modelCatalog0 = await http(baseUrl, "/api/models");
  const providerList0 = await http(baseUrl, "/api/model-providers");
  const catalogMock1 = modelCatalog0.json?.models?.find((m) => m.ref === "mockllm/mock-1");
  const catalogMock2 = modelCatalog0.json?.models?.find((m) => m.ref === "mockllm/mock-2");
  const catalogMockProvider = modelCatalog0.json?.providers?.find((p) => p.id === "mockllm");
  const catalogOpenaiProvider = modelCatalog0.json?.providers?.find((p) => p.id === "openai");
  check(
    "GET /api/models returns the model catalog with details, provider auth state and masked secrets",
    modelCatalog0.status === 200 &&
      modelCatalog0.json?.defaultModel === "mockllm/mock-1" &&
      modelCatalog0.json?.error === null &&
      catalogMock1?.name === "Mock 1" &&
      catalogMock1?.api === "openai-completions" &&
      catalogMock1?.baseUrl === llm.baseUrl &&
      catalogMock1?.reasoning === true &&
      catalogMock1?.contextWindow === 128000 &&
      catalogMock1?.maxTokens === 4096 &&
      JSON.stringify(catalogMock1?.input) === JSON.stringify(["text"]) &&
      catalogMock1?.cost?.input === 0 &&
      catalogMock1?.available === true &&
      catalogMock1?.configured === true &&
      catalogMock1?.builtin === false &&
      catalogMock2?.contextWindow === 64000 &&
      catalogMockProvider?.configured === true &&
      catalogMockProvider?.builtin === false &&
      catalogMockProvider?.authConfigured === true &&
      catalogMockProvider?.authSource === "models_json_key" &&
      catalogMockProvider?.apiKeySet === true &&
      catalogMockProvider?.apiKeySource === "literal" &&
      catalogMockProvider?.apiKeyRef === null &&
      catalogMockProvider?.modelCount === 2 &&
      catalogOpenaiProvider?.builtin === true &&
      catalogOpenaiProvider?.configured === false &&
      providerList0.status === 200 &&
      Array.isArray(providerList0.json) &&
      providerList0.json.some((p) => p.id === "mockllm") &&
      !modelCatalog0.text.includes("mock-key"),
    JSON.stringify({ status: modelCatalog0.status, mock: catalogMockProvider, openai: catalogOpenaiProvider, def: modelCatalog0.json?.defaultModel }),
  );

  const modelOne = await http(baseUrl, modelRefPath("mockllm", "mock-1"));
  const modelMissing = await http(baseUrl, modelRefPath("mockllm", "nope"));
  check(
    "GET /api/models/:provider/:modelId returns one model and 404 for unknown refs",
    modelOne.status === 200 &&
      modelOne.json?.ref === "mockllm/mock-1" &&
      modelOne.json?.headers &&
      modelMissing.status === 404 &&
      modelMissing.json?.code === "NOT_FOUND",
    JSON.stringify({ one: modelOne.status, missing: modelMissing.status }),
  );

  const modelBadProvider = await http(baseUrl, "/api/models", { method: "POST", body: { provider: "../bad", id: "x" } });
  const modelDup = await http(baseUrl, "/api/models", { method: "POST", body: { provider: "mockllm", id: "mock-1" } });
  const modelBare = await http(baseUrl, "/api/models", { method: "POST", body: { provider: "bare", id: "m1" } });
  const modelBadUrl = await http(baseUrl, "/api/models", { method: "POST", body: { provider: "mockllm", id: "mock-x", baseUrl: "ftp://x" } });
  const providerBadUrl = await http(baseUrl, "/api/model-providers/mockgw", {
    method: "PUT",
    body: { baseUrl: "nope", api: "openai-completions" },
  });
  check(
    "model configuration API rejects invalid input, duplicate models and endpoint-less custom providers",
    modelBadProvider.status === 400 &&
      modelBadProvider.json?.code === "INVALID_COMMAND" &&
      modelDup.status === 400 &&
      modelDup.json?.code === "INVALID_COMMAND" &&
      modelDup.json?.message?.includes("已存在") &&
      modelBare.status === 400 &&
      modelBare.json?.code === "INVALID_COMMAND" &&
      modelBare.json?.message?.includes("baseUrl") &&
      modelBadUrl.status === 400 &&
      modelBadUrl.json?.code === "INVALID_COMMAND" &&
      providerBadUrl.status === 400 &&
      providerBadUrl.json?.code === "INVALID_COMMAND" &&
      !(await readModelsFile()).providers?.mockgw,
    JSON.stringify({
      badProvider: modelBadProvider.status,
      dup: modelDup.json,
      bare: modelBare.json,
      badUrl: modelBadUrl.status,
      badProviderUrl: providerBadUrl.status,
    }),
  );

  const newModelDoc = {
    provider: "mockgw",
    id: "org/model-a",
    name: "Gateway Model",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 32000,
    maxTokens: 2048,
    cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0 },
    headers: { "X-Model": "m1", "X-Api-Key": "model-secret" },
    providerConfig: {
      name: "Mock Gateway",
      baseUrl: llm.baseUrl,
      api: "openai-completions",
      apiKey: "gw-secret-key",
      headers: { "X-Provider": "p1", "X-Provider-Token": "hdr-secret" },
    },
  };
  const modelCreated = await http(baseUrl, "/api/models", { method: "POST", body: newModelDoc });
  const modelsFileAfterCreate = await readModelsFile();
  const mockgwBlock = modelsFileAfterCreate.providers?.mockgw;
  check(
    "POST /api/models adds a custom provider + model to models.json, persists secrets server-side and masks them in responses",
    modelCreated.status === 200 &&
      modelCreated.json?.ref === "mockgw/org/model-a" &&
      modelCreated.json?.name === "Gateway Model" &&
      modelCreated.json?.api === "openai-completions" &&
      modelCreated.json?.baseUrl === llm.baseUrl &&
      modelCreated.json?.reasoning === false &&
      JSON.stringify(modelCreated.json?.input) === JSON.stringify(["text", "image"]) &&
      modelCreated.json?.contextWindow === 32000 &&
      modelCreated.json?.maxTokens === 2048 &&
      modelCreated.json?.cost?.input === 0.5 &&
      modelCreated.json?.available === true &&
      modelCreated.json?.configured === true &&
      modelCreated.json?.builtin === false &&
      modelCreated.json?.headers?.["X-Model"] === "m1" &&
      modelCreated.json?.headers?.["X-Api-Key"] === "••••" &&
      !modelCreated.text.includes("gw-secret-key") &&
      !modelCreated.text.includes("model-secret") &&
      !modelCreated.text.includes("hdr-secret") &&
      mockgwBlock?.name === "Mock Gateway" &&
      mockgwBlock?.baseUrl === llm.baseUrl &&
      mockgwBlock?.api === "openai-completions" &&
      mockgwBlock?.apiKey === "gw-secret-key" &&
      mockgwBlock?.headers?.["X-Provider"] === "p1" &&
      mockgwBlock?.headers?.["X-Provider-Token"] === "hdr-secret" &&
      mockgwBlock?.models?.[0]?.id === "org/model-a" &&
      mockgwBlock?.models?.[0]?.headers?.["X-Api-Key"] === "model-secret",
    modelCreated.text.slice(0, 300),
  );

  const modelOneEncoded = await http(baseUrl, "/api/models/mockgw/org%2Fmodel-a");
  const modelCatalog1 = await http(baseUrl, "/api/models");
  const mockgwProviderInfo = modelCatalog1.json?.providers?.find((p) => p.id === "mockgw");
  const configAfterCreate = await http(baseUrl, "/api/config");
  const v1ModelsAfterCreate = await http(baseUrl, "/v1/models");
  check(
    "added models appear in the catalog, /api/config and /v1/models immediately; slash-containing ids round-trip URL-encoded",
    modelOneEncoded.status === 200 &&
      modelOneEncoded.json?.ref === "mockgw/org/model-a" &&
      modelCatalog1.json?.models?.some((m) => m.ref === "mockgw/org/model-a" && m.available === true) &&
      mockgwProviderInfo?.configured === true &&
      mockgwProviderInfo?.builtin === false &&
      mockgwProviderInfo?.apiKeySet === true &&
      mockgwProviderInfo?.apiKeySource === "literal" &&
      mockgwProviderInfo?.apiKeyRef === null &&
      mockgwProviderInfo?.authConfigured === true &&
      mockgwProviderInfo?.authSource === "models_json_key" &&
      mockgwProviderInfo?.headers?.["X-Provider"] === "p1" &&
      mockgwProviderInfo?.headers?.["X-Provider-Token"] === "••••" &&
      !modelCatalog1.text.includes("gw-secret-key") &&
      !modelCatalog1.text.includes("model-secret") &&
      !modelCatalog1.text.includes("hdr-secret") &&
      configAfterCreate.json?.models?.some((m) => m.provider === "mockgw" && m.id === "org/model-a") &&
      v1ModelsAfterCreate.json?.data?.some((m) => m.id === "mockgw/org/model-a" && m.owned_by === "mockgw"),
    JSON.stringify({ one: modelOneEncoded.status, gw: mockgwProviderInfo, v1: v1ModelsAfterCreate.json?.data?.map((m) => m.id) }),
  );

  const modelUpdated = await http(baseUrl, modelRefPath("mockgw", "org/model-a"), {
    method: "PUT",
    body: { name: "Gateway Model v2", contextWindow: 64000, reasoning: true, headers: { "X-Model": "m2", "X-Api-Key": "••••" } },
  });
  const modelsFileAfterUpdate = await readModelsFile();
  const updatedEntry = modelsFileAfterUpdate.providers?.mockgw?.models?.find((m) => m.id === "org/model-a");
  const modelBadUpdate = await http(baseUrl, modelRefPath("mockgw", "org/model-a"), {
    method: "PUT",
    body: { contextWindow: 0 },
  });
  const modelsFileAfterBadUpdate = await readModelsFile();
  check(
    "PUT /api/models/:provider/:id updates the models.json entry, preserves masked header secrets and rolls back invalid updates",
    modelUpdated.status === 200 &&
      modelUpdated.json?.name === "Gateway Model v2" &&
      modelUpdated.json?.contextWindow === 64000 &&
      modelUpdated.json?.reasoning === true &&
      modelUpdated.json?.cost?.output === 1.5 &&
      modelUpdated.json?.headers?.["X-Model"] === "m2" &&
      modelUpdated.json?.headers?.["X-Api-Key"] === "••••" &&
      updatedEntry?.name === "Gateway Model v2" &&
      updatedEntry?.contextWindow === 64000 &&
      updatedEntry?.reasoning === true &&
      updatedEntry?.headers?.["X-Model"] === "m2" &&
      updatedEntry?.headers?.["X-Api-Key"] === "model-secret" &&
      updatedEntry?.cost?.output === 1.5 &&
      modelBadUpdate.status === 400 &&
      modelBadUpdate.json?.code === "INVALID_COMMAND" &&
      JSON.stringify(modelsFileAfterBadUpdate.providers.mockgw.models.find((m) => m.id === "org/model-a")) ===
        JSON.stringify(updatedEntry),
    JSON.stringify({ updated: modelUpdated.json, entry: updatedEntry, bad: modelBadUpdate.status }),
  );

  const providerUpdated = await http(baseUrl, "/api/model-providers/mockgw", {
    method: "PUT",
    body: { name: "Mock Gateway Renamed", headers: { "X-Provider": "p2", "X-Provider-Token": "••••" } },
  });
  const modelsFileAfterProvider = await readModelsFile();
  const gwAfterProvider = modelsFileAfterProvider.providers?.mockgw;
  check(
    "PUT /api/model-providers/:id updates provider settings while keeping omitted apiKey and masked header secrets",
    providerUpdated.status === 200 &&
      providerUpdated.json?.name === "Mock Gateway Renamed" &&
      providerUpdated.json?.apiKeySet === true &&
      providerUpdated.json?.apiKeySource === "literal" &&
      providerUpdated.json?.headers?.["X-Provider"] === "p2" &&
      providerUpdated.json?.headers?.["X-Provider-Token"] === "••••" &&
      gwAfterProvider?.apiKey === "gw-secret-key" &&
      gwAfterProvider?.baseUrl === llm.baseUrl &&
      gwAfterProvider?.api === "openai-completions" &&
      gwAfterProvider?.headers?.["X-Provider"] === "p2" &&
      gwAfterProvider?.headers?.["X-Provider-Token"] === "hdr-secret",
    JSON.stringify({ provider: providerUpdated.json, file: gwAfterProvider }),
  );

  const gwReqBefore = llm.requests.length;
  const gwChat = await http(baseUrl, "/v1/chat/completions", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockgw/org/model-a", messages: [{ role: "user", content: "hello added model" }] },
  });
  const gwChatReq = llm.requests.at(-1);
  check(
    "chat completions use the added model, its provider/model headers reach the endpoint, and provider apiKey authenticates",
    gwChat.status === 200 &&
      gwChat.json?.model === "mockgw/org/model-a" &&
      llm.requests.length === gwReqBefore + 1 &&
      gwChatReq?.model === "org/model-a" &&
      gwChatReq?.headers?.["x-model"] === "m2" &&
      gwChatReq?.headers?.["x-api-key"] === "model-secret" &&
      gwChatReq?.headers?.["x-provider"] === "p2" &&
      gwChatReq?.headers?.["x-provider-token"] === "hdr-secret" &&
      gwChatReq?.headers?.authorization === "Bearer gw-secret-key",
    JSON.stringify({
      chat: gwChat.status,
      model: gwChat.json?.model,
      reqModel: gwChatReq?.model,
      headers: gwChatReq?.headers && {
        xm: gwChatReq.headers["x-model"],
        xp: gwChatReq.headers["x-provider"],
        auth: gwChatReq.headers.authorization,
      },
    }),
  );

  const providerCleared = await http(baseUrl, "/api/model-providers/mockgw", { method: "PUT", body: { apiKey: null } });
  const catalogNoKey = await http(baseUrl, "/api/models");
  const configNoKey = await http(baseUrl, "/api/config");
  const v1NoKey = await http(baseUrl, "/v1/models");
  const gwNoKey = catalogNoKey.json?.models?.find((m) => m.ref === "mockgw/org/model-a");
  const gwProviderNoKey = catalogNoKey.json?.providers?.find((p) => p.id === "mockgw");
  const providerRestored = await http(baseUrl, "/api/model-providers/mockgw", {
    method: "PUT",
    body: { apiKey: "gw-secret-key" },
  });
  const catalogRestored = await http(baseUrl, "/api/models");
  check(
    "clearing a provider apiKey makes its models unavailable (removed from selectable models) until a key is set again",
    providerCleared.status === 200 &&
      providerCleared.json?.apiKeySet === false &&
      gwProviderNoKey?.authConfigured === false &&
      gwNoKey?.available === false &&
      !configNoKey.json?.models?.some((m) => m.provider === "mockgw") &&
      !v1NoKey.json?.data?.some((m) => m.id === "mockgw/org/model-a") &&
      configNoKey.json?.defaultModel === "mockllm/mock-1" &&
      providerRestored.status === 200 &&
      providerRestored.json?.apiKeySet === true &&
      catalogRestored.json?.models?.find((m) => m.ref === "mockgw/org/model-a")?.available === true,
    JSON.stringify({
      cleared: providerCleared.json,
      gw: gwNoKey,
      gwProvider: gwProviderNoKey,
      restored: catalogRestored.json?.models?.find((m) => m.ref === "mockgw/org/model-a")?.available,
    }),
  );

  const builtinOverride = await http(baseUrl, "/api/models/openai/gpt-4o", {
    method: "PUT",
    body: { name: "My 4o", contextWindow: 64000 },
  });
  const modelsFileOverride = await readModelsFile();
  const overrideEntry = modelsFileOverride.providers?.openai?.models?.find((m) => m.id === "gpt-4o");
  const catalogOverride = await http(baseUrl, "/api/models");
  const overrideDetail = catalogOverride.json?.models?.find((m) => m.ref === "openai/gpt-4o");
  const overrideDelete = await http(baseUrl, "/api/models/openai/gpt-4o", { method: "DELETE" });
  const catalogAfterOverrideDelete = await http(baseUrl, "/api/models");
  const revertedDetail = catalogAfterOverrideDelete.json?.models?.find((m) => m.ref === "openai/gpt-4o");
  const modelsFileAfterOverrideDelete = await readModelsFile();
  const deleteBuiltinOnly = await http(baseUrl, "/api/models/openai/gpt-4o", { method: "DELETE" });
  check(
    "editing a builtin model writes a full override entry to models.json and deleting it reverts to the builtin catalog",
    builtinOverride.status === 200 &&
      builtinOverride.json?.configured === true &&
      builtinOverride.json?.builtin === true &&
      builtinOverride.json?.name === "My 4o" &&
      builtinOverride.json?.api === "openai-responses" &&
      builtinOverride.json?.baseUrl === "https://api.openai.com/v1" &&
      builtinOverride.json?.contextWindow === 64000 &&
      overrideEntry?.api === "openai-responses" &&
      overrideEntry?.baseUrl === "https://api.openai.com/v1" &&
      overrideEntry?.contextWindow === 64000 &&
      overrideDetail?.configured === true &&
      overrideDetail?.builtin === true &&
      overrideDelete.status === 200 &&
      // The unauthenticated builtin model is hidden again once the override is removed.
      !catalogAfterOverrideDelete.json?.models?.some((m) => m.ref === "openai/gpt-4o") &&
      catalogAfterOverrideDelete.json?.providers?.find((p) => p.id === "openai")?.modelCount === 0 &&
      modelsFileAfterOverrideDelete.providers?.openai === undefined &&
      deleteBuiltinOnly.status === 400 &&
      deleteBuiltinOnly.json?.code === "INVALID_COMMAND",
    JSON.stringify({ override: builtinOverride.json, entry: overrideEntry, reverted: revertedDetail, del: deleteBuiltinOnly.status }),
  );

  const scenarioRefModel = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: { id: "model-ref", name: "Model Ref", model: "mockgw/org/model-a" },
  });
  const deleteReferencedModel = await http(baseUrl, modelRefPath("mockgw", "org/model-a"), { method: "DELETE" });
  const setGwDefault = await http(baseUrl, "/api/settings", {
    method: "PUT",
    body: { defaultModel: "mockgw/org/model-a" },
  });
  const deleteScenarioRef = await http(baseUrl, "/api/scenarios/model-ref", { method: "DELETE" });
  const deleteGwModel = await http(baseUrl, modelRefPath("mockgw", "org/model-a"), { method: "DELETE" });
  const catalogAfterGwDelete = await http(baseUrl, "/api/models");
  const configAfterGwDelete = await http(baseUrl, "/api/config");
  const configFileAfterGwDelete = JSON.parse(await readFile(path.join(agentHome, "config.json"), "utf8"));
  check(
    "deleting a model referenced by a scenario is rejected; otherwise deletion updates models.json and falls back the default model",
    scenarioRefModel.status === 200 &&
      deleteReferencedModel.status === 400 &&
      deleteReferencedModel.json?.code === "INVALID_COMMAND" &&
      deleteReferencedModel.json?.message?.includes("model-ref") &&
      setGwDefault.status === 200 &&
      setGwDefault.json?.defaultModel === "mockgw/org/model-a" &&
      deleteScenarioRef.status === 200 &&
      deleteGwModel.status === 200 &&
      deleteGwModel.json?.ok === true &&
      !catalogAfterGwDelete.json?.models?.some((m) => m.ref === "mockgw/org/model-a") &&
      catalogAfterGwDelete.json?.providers?.find((p) => p.id === "mockgw")?.modelCount === 0 &&
      catalogAfterGwDelete.json?.defaultModel === "mockllm/mock-1" &&
      configAfterGwDelete.json?.defaultModel === "mockllm/mock-1" &&
      !configAfterGwDelete.json?.models?.some((m) => m.provider === "mockgw") &&
      configFileAfterGwDelete.defaultModel === "mockllm/mock-1" &&
      !(await readModelsFile()).providers?.mockgw?.models,
    JSON.stringify({
      refModel: deleteReferencedModel.json,
      del: deleteGwModel.status,
      default: catalogAfterGwDelete.json?.defaultModel,
      cfgDefault: configAfterGwDelete.json?.defaultModel,
    }),
  );

  const providerDeleted = await http(baseUrl, "/api/model-providers/mockgw", { method: "DELETE" });
  const providerMissingDelete = await http(baseUrl, "/api/model-providers/mockgw", { method: "DELETE" });
  const catalogAfterProviderDelete = await http(baseUrl, "/api/models");
  check(
    "DELETE /api/model-providers/:id removes the provider block from models.json and 404s afterwards",
    providerDeleted.status === 200 &&
      providerDeleted.json?.ok === true &&
      providerMissingDelete.status === 404 &&
      providerMissingDelete.json?.code === "NOT_FOUND" &&
      !catalogAfterProviderDelete.json?.providers?.some((p) => p.id === "mockgw") &&
      (await readModelsFile()).providers?.mockgw === undefined,
    JSON.stringify({ del: providerDeleted.status, missing: providerMissingDelete.status }),
  );

  const mock3 = await http(baseUrl, "/api/models", {
    method: "POST",
    body: { provider: "mockllm", id: "mock-3", name: "Mock 3", contextWindow: 16000, maxTokens: 1024 },
  });
  const v1WithMock3 = await http(baseUrl, "/v1/models");
  const mock3Run = await http(baseUrl, "/v1/runs", {
    method: "POST",
    body: { scenario_id: "e2e-all", model: "mockllm/mock-3", input: "hello mock-3 run" },
  });
  const mock3RunDone = mock3Run.status === 202 ? await waitRunTerminal(baseUrl, mock3Run.json?.id) : null;
  const mock3RunReq = llm.requests.at(-1);
  const mock3Deleted = await http(baseUrl, "/api/models/mockllm/mock-3", { method: "DELETE" });
  const v1AfterMock3Delete = await http(baseUrl, "/v1/models");
  const configAfterMock3Delete = await http(baseUrl, "/api/config");
  check(
    "models added under an existing provider inherit its settings, work through /v1/runs, and can be deleted",
    mock3.status === 200 &&
      mock3.json?.baseUrl === llm.baseUrl &&
      mock3.json?.api === "openai-completions" &&
      mock3.json?.available === true &&
      mock3.json?.contextWindow === 16000 &&
      mock3.json?.maxTokens === 1024 &&
      v1WithMock3.json?.data?.some((m) => m.id === "mockllm/mock-3") &&
      mock3Run.status === 202 &&
      mock3Run.json?.model === "mockllm/mock-3" &&
      mock3RunDone?.json?.status === "completed" &&
      mock3RunReq?.model === "mock-3" &&
      mock3Deleted.status === 200 &&
      !v1AfterMock3Delete.json?.data?.some((m) => m.id === "mockllm/mock-3") &&
      !configAfterMock3Delete.json?.models?.some((m) => m.id === "mock-3") &&
      !(await readModelsFile()).providers?.mockllm?.models?.some((m) => m.id === "mock-3"),
    JSON.stringify({ created: mock3.json, run: mock3Run.status, done: mock3RunDone?.json?.status, deleted: mock3Deleted.status }),
  );

  // ======================================================================
  // Model probe / discovery + context defaults (ADR-014)
  // ======================================================================
  const probeModelsFileBefore = await readFile(modelsPath, "utf8");
  const probeSaved = await http(baseUrl, "/api/models/probe", { method: "POST", body: { provider: "mockllm" } });
  const probeData = probeSaved.json;
  const probeM1 = probeData?.models?.find((m) => m.id === "mock-1");
  const probeM2 = probeData?.models?.find((m) => m.id === "mock-2");
  const probeNew = probeData?.models?.find((m) => m.id === "mock-discovered");
  const probeModelsFileAfter = await readFile(modelsPath, "utf8");
  check(
    "POST /api/models/probe tests a saved provider, lists upstream models and enriches context defaults (provider/catalog/default)",
    probeSaved.status === 200 &&
      probeData?.ok === true &&
      probeData?.status === 200 &&
      probeData?.endpoint === `${llm.baseUrl}/models` &&
      typeof probeData?.latencyMs === "number" &&
      probeData.latencyMs >= 0 &&
      String(probeData?.message ?? "").includes("3 个模型") &&
      probeData?.models?.length === 3 &&
      probeM1?.contextSource === "catalog" &&
      probeM1?.contextWindow === 128000 &&
      probeM1?.maxTokens === 4096 &&
      probeM2?.contextSource === "provider" &&
      probeM2?.contextWindow === 64000 &&
      probeM2?.maxTokens === 2048 &&
      probeM2?.reasoning === true &&
      JSON.stringify(probeM2?.input) === JSON.stringify(["text", "image"]) &&
      probeM2?.cost?.input === 1 &&
      probeM2?.cost?.output === 2 &&
      probeNew?.contextSource === "default" &&
      probeNew?.contextWindow === 128000 &&
      probeNew?.maxTokens === 16384 &&
      probeModelsFileAfter === probeModelsFileBefore,
    probeSaved.text.slice(0, 500),
  );

  const probeWrongKey = await http(baseUrl, "/api/models/probe", {
    method: "POST",
    body: { provider: "mockllm", apiKey: "wrong-probe-key" },
  });
  const probeMissingEnv = await http(baseUrl, "/api/models/probe", {
    method: "POST",
    body: { provider: "mockllm", apiKey: "$PROBE_MISSING_ENV_KEY" },
  });
  const probeFormValues = await http(baseUrl, "/api/models/probe", {
    method: "POST",
    body: { baseUrl: llm.baseUrl, api: "openai-completions", apiKey: "mock-key" },
  });
  const probeFormNew = probeFormValues.json?.models?.find((m) => m.id === "mock-discovered");
  const probeUnknownProvider = await http(baseUrl, "/api/models/probe", { method: "POST", body: { provider: "ghost-provider" } });
  const probeBadInput = await http(baseUrl, "/api/models/probe", { method: "POST", body: { baseUrl: "ftp://bad" } });
  const probeUnsupported = await http(baseUrl, "/api/models/probe", {
    method: "POST",
    body: { baseUrl: llm.baseUrl, api: "bedrock-converse-stream", apiKey: "k" },
  });
  check(
    "probe reports upstream HTTP/auth/env/validation failures without leaking keys and supports unsaved form values",
    probeWrongKey.status === 200 &&
      probeWrongKey.json?.ok === false &&
      probeWrongKey.json?.status === 401 &&
      probeWrongKey.json?.message?.includes("HTTP 401") &&
      probeWrongKey.json?.message?.includes("invalid api key") &&
      probeWrongKey.json?.models?.length === 0 &&
      !probeWrongKey.text.includes("wrong-probe-key") &&
      probeMissingEnv.status === 200 &&
      probeMissingEnv.json?.ok === false &&
      probeMissingEnv.json?.message?.includes("环境变量未设置") &&
      probeFormValues.status === 200 &&
      probeFormValues.json?.ok === true &&
      probeFormValues.json?.models?.length === 3 &&
      probeFormNew?.contextSource === "default" &&
      probeFormNew?.contextWindow === 128000 &&
      probeFormNew?.maxTokens === 16384 &&
      probeUnknownProvider.status === 400 &&
      probeUnknownProvider.json?.code === "INVALID_COMMAND" &&
      probeBadInput.status === 400 &&
      probeBadInput.json?.code === "INVALID_COMMAND" &&
      probeUnsupported.status === 200 &&
      probeUnsupported.json?.ok === false &&
      probeUnsupported.json?.status === null &&
      probeUnsupported.json?.message?.includes("暂不支持"),
    JSON.stringify({
      wrong: { status: probeWrongKey.status, ok: probeWrongKey.json?.ok, code: probeWrongKey.json?.status, msg: probeWrongKey.json?.message },
      env: probeMissingEnv.json?.message,
      form: probeFormValues.json?.ok,
      unknown: [probeUnknownProvider.status, probeUnknownProvider.json?.code],
      bad: probeBadInput.status,
      unsupported: probeUnsupported.json?.message,
    }),
  );

  const defaultsKnown = await http(baseUrl, "/api/models/defaults", {
    method: "POST",
    body: { provider: "mockllm", id: "mock-2" },
  });
  const defaultsUnknown = await http(baseUrl, "/api/models/defaults", {
    method: "POST",
    body: { provider: "my-gateway", id: "acme/model-x" },
  });
  const defaultsBuiltin = await http(baseUrl, "/api/models/defaults", {
    method: "POST",
    body: { provider: "openai", id: "gpt-4o" },
  });
  const defaultsInvalid = await http(baseUrl, "/api/models/defaults", { method: "POST", body: { provider: "../bad", id: "x" } });
  check(
    "POST /api/models/defaults fills context metadata from the SDK catalog and falls back to 128000/16384 defaults",
    defaultsKnown.status === 200 &&
      defaultsKnown.json?.provider === "mockllm" &&
      defaultsKnown.json?.id === "mock-2" &&
      defaultsKnown.json?.name === "Mock 2" &&
      defaultsKnown.json?.contextWindow === 64000 &&
      defaultsKnown.json?.maxTokens === 4096 &&
      defaultsKnown.json?.source === "catalog" &&
      defaultsKnown.json?.reasoning === true &&
      JSON.stringify(defaultsKnown.json?.input) === JSON.stringify(["text"]) &&
      defaultsUnknown.status === 200 &&
      defaultsUnknown.json?.contextWindow === 128000 &&
      defaultsUnknown.json?.maxTokens === 16384 &&
      defaultsUnknown.json?.source === "default" &&
      defaultsUnknown.json?.name === undefined &&
      defaultsBuiltin.status === 200 &&
      defaultsBuiltin.json?.source === "catalog" &&
      defaultsBuiltin.json?.contextWindow > 0 &&
      defaultsBuiltin.json?.maxTokens > 0 &&
      defaultsInvalid.status === 400 &&
      defaultsInvalid.json?.code === "INVALID_COMMAND",
    JSON.stringify({
      known: defaultsKnown.json,
      unknown: defaultsUnknown.json,
      builtin: { source: defaultsBuiltin.json?.source, ctx: defaultsBuiltin.json?.contextWindow },
      invalid: defaultsInvalid.status,
    }),
  );

  // ======================================================================
  // Access keys: explicit admin credential (masked) + normal AKs (chat-only)
  // ======================================================================
  const akAdminCfg = await http(baseUrl, "/api/config", { token: ADMIN_AK });
  const akInitial = await http(baseUrl, "/api/access-keys");
  const akNormalKey = "normal-ak-e2e-01";
  const akCreated = await http(baseUrl, "/api/access-keys", { method: "POST", body: { key: akNormalKey } });
  const akDup = await http(baseUrl, "/api/access-keys", { method: "POST", body: { key: akNormalKey } });
  const akFile = await readFile(path.join(agentHome, "access-keys.json"), "utf8").catch(() => "");
  check(
    "access-keys API keeps the admin credential hidden, creates normal AKs, persists them and rejects duplicates",
    akAdminCfg.status === 200 &&
      akAdminCfg.json?.accessRole === "admin" &&
      akInitial.status === 200 &&
      akInitial.json?.items?.length === 1 &&
      akInitial.json?.items?.[0]?.role === "admin" &&
      akInitial.json?.items?.[0]?.key !== ADMIN_AK &&
      !akInitial.text.includes(ADMIN_AK) &&
      akCreated.status === 200 &&
      akCreated.json?.created === akNormalKey &&
      akCreated.json?.items?.some((i) => i.key === akNormalKey && i.role === "normal") &&
      akDup.status === 400 &&
      akDup.json?.code === "INVALID_COMMAND" &&
      JSON.parse(akFile).includes(akNormalKey),
    JSON.stringify({ initial: akInitial.json, created: akCreated.status, dup: akDup.status }),
  );

  const normalCfg = await http(baseUrl, "/api/config", { token: akNormalKey });
  const normalModels = await http(baseUrl, "/api/models", { token: akNormalKey });
  const normalMemory = await http(baseUrl, "/api/memory", { token: akNormalKey });
  const normalSettings = await http(baseUrl, "/api/settings", { token: akNormalKey });
  const normalEvals = await http(baseUrl, "/api/evals/suites", { token: akNormalKey });
  const normalScenariosGet = await http(baseUrl, "/api/scenarios", { token: akNormalKey });
  const normalScenarioCreate = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    token: akNormalKey,
    body: { id: "normal-denied", name: "不应创建" },
  });
  const normalAkList = await http(baseUrl, "/api/access-keys", { token: akNormalKey });
  const normalV1 = await http(baseUrl, "/v1/models", { token: akNormalKey });
  const normalSession = await http(baseUrl, "/api/sessions", { method: "POST", token: akNormalKey, body: {} });
  const wsNormal = await openWs(`${wsUrl}?token=${akNormalKey}`);
  await wsNormal.request("session.subscribe", { sessionId: normalSession.json?.id, afterSeq: 0 });
  const normalPromptStart = wsNormal.nextSeq();
  const normalPrompt = await wsNormal.request("session.command", {
    sessionId: normalSession.json?.id,
    command: { type: "prompt", text: "hello normal ak" },
  });
  const normalDone = await wsNormal.waitEvent((e) => e.type === "run.completed", { from: normalPromptStart });
  const normalReply = wsNormal.events
    .slice(normalPromptStart)
    .filter((e) => e.type === "message.completed")
    .pop();
  const normalReplyText =
    normalReply?.payload?.blocks?.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
  wsNormal.close();
  check(
    "normal AK can chat (REST + WS + /v1) but is blocked from evals, memory, models, settings and AK management",
    normalCfg.status === 200 &&
      normalCfg.json?.accessRole === "normal" &&
      normalV1.status === 200 &&
      normalSession.status === 200 &&
      normalPrompt.ok === true &&
      normalDone.payload.stopReason === "completed" &&
      normalReplyText.includes("MOCK-REPLY: hello normal ak") &&
      normalScenariosGet.status === 200 &&
      normalModels.status === 403 &&
      normalModels.json?.code === "FORBIDDEN" &&
      normalMemory.status === 403 &&
      normalSettings.status === 403 &&
      normalEvals.status === 403 &&
      normalScenarioCreate.status === 403 &&
      normalAkList.status === 403,
    JSON.stringify({
      cfg: normalCfg.json?.accessRole,
      v1: normalV1.status,
      session: normalSession.status,
      prompt: normalPrompt.ok,
      reply: normalReplyText.slice(0, 80),
      blocked: [normalModels.status, normalMemory.status, normalSettings.status, normalEvals.status, normalScenarioCreate.status, normalAkList.status],
    }),
  );
  const akDeleted = await http(baseUrl, `/api/access-keys/${encodeURIComponent(akNormalKey)}`, { method: "DELETE" });
  const normalAfterDelete = await http(baseUrl, "/api/config", { token: akNormalKey });
  check(
    "deleting a normal AK revokes it immediately",
    akDeleted.status === 200 &&
      !akDeleted.json?.items?.some((i) => i.key === akNormalKey) &&
      normalAfterDelete.status === 401 &&
      normalAfterDelete.json?.code === "UNAUTHORIZED",
    JSON.stringify({ deleted: akDeleted.status, after: normalAfterDelete.status }),
  );

  // ======================================================================
  // Explicit credentials: admin credential vs ordinary access keys (ADR-012, M7 F02)
  // ======================================================================
  const adminPreview = `${ADMIN_AK.slice(0, 4)}••••${ADMIN_AK.slice(-4)}`;
  const apiServerInitial = await http(baseUrl, "/api/api-server");
  check(
    "GET /api/api-server reports the explicit admin credential (masked) and no ordinary key when neither config key nor AGENT_TOKEN is set",
    apiServerInitial.status === 200 &&
      apiServerInitial.json?.authEnabled === true &&
      apiServerInitial.json?.keySource === null &&
      apiServerInitial.json?.envOverride === false &&
      apiServerInitial.json?.keyPreview === null &&
      apiServerInitial.json?.adminSource === "env" &&
      apiServerInitial.json?.adminPreview === adminPreview &&
      apiServerInitial.json?.key === undefined &&
      !apiServerInitial.text.includes(ADMIN_AK),
    apiServerInitial.text,
  );

  const apiKeyInvalidShort = await http(baseUrl, "/api/api-server", { method: "PUT", body: { action: "set", key: "short" } });
  const apiKeyInvalidSpace = await http(baseUrl, "/api/api-server", { method: "PUT", body: { action: "set", key: "has space key" } });
  const apiKeyInvalidAction = await http(baseUrl, "/api/api-server", { method: "PUT", body: { action: "rotate" } });
  check(
    "PUT /api/api-server validates the key format and action",
    apiKeyInvalidShort.status === 400 &&
      apiKeyInvalidShort.json?.code === "INVALID_COMMAND" &&
      apiKeyInvalidSpace.status === 400 &&
      apiKeyInvalidSpace.json?.code === "INVALID_COMMAND" &&
      apiKeyInvalidAction.status === 400 &&
      apiKeyInvalidAction.json?.code === "INVALID_COMMAND" &&
      !(await readFile(path.join(agentHome, "config.json"), "utf8").catch(() => "")).includes("apiServerKey"),
    JSON.stringify({ short: apiKeyInvalidShort.status, space: apiKeyInvalidSpace.status, action: apiKeyInvalidAction.status }),
  );

  const apiKeySet = await http(baseUrl, "/api/api-server", {
    method: "PUT",
    body: { action: "set", key: "  e2e-api-key-12345  " },
  });
  const configWithKey = JSON.parse(await readFile(path.join(agentHome, "config.json"), "utf8"));
  const cfgNoToken = await http(baseUrl, "/api/config", { token: null });
  const cfgWrongToken = await http(baseUrl, "/api/config", { token: "wrong-key-12345" });
  const cfgWithToken = await http(baseUrl, "/api/config", { token: "e2e-api-key-12345" });
  const cfgWithAdmin = await http(baseUrl, "/api/config", { token: ADMIN_AK });
  const cfgKeyAdminPage = await http(baseUrl, "/api/api-server", { token: "e2e-api-key-12345" });
  const cfgKeyModels = await http(baseUrl, "/api/models", { token: "e2e-api-key-12345" });
  const v1NoToken = await http(baseUrl, "/v1/models", { token: null });
  const v1WrongToken = await http(baseUrl, "/v1/models", { token: "wrong-key-12345" });
  const v1WithToken = await http(baseUrl, "/v1/models", { token: "e2e-api-key-12345" });
  const healthNoToken = await http(baseUrl, "/api/health", { token: null });
  check(
    "setting an ordinary API Server key persists apiServerKey, enforces REST + /v1 auth, grants only the normal role and never promotes to admin",
    apiKeySet.status === 200 &&
      apiKeySet.json?.key === "e2e-api-key-12345" &&
      apiKeySet.json?.authEnabled === true &&
      apiKeySet.json?.keySource === "config" &&
      apiKeySet.json?.envOverride === false &&
      apiKeySet.json?.keyPreview === "e2e-••••2345" &&
      apiKeySet.json?.adminSource === "env" &&
      apiKeySet.json?.adminPreview === adminPreview &&
      !apiKeySet.text.includes(ADMIN_AK) &&
      configWithKey.apiServerKey === "e2e-api-key-12345" &&
      cfgNoToken.status === 401 &&
      cfgNoToken.json?.code === "UNAUTHORIZED" &&
      cfgWrongToken.status === 401 &&
      cfgWrongToken.json?.code === "UNAUTHORIZED" &&
      cfgWithToken.status === 200 &&
      cfgWithToken.json?.accessRole === "normal" &&
      cfgWithAdmin.status === 200 &&
      cfgWithAdmin.json?.accessRole === "admin" &&
      cfgKeyAdminPage.status === 403 &&
      cfgKeyAdminPage.json?.code === "FORBIDDEN" &&
      cfgKeyModels.status === 403 &&
      cfgKeyModels.json?.code === "FORBIDDEN" &&
      v1NoToken.status === 401 &&
      v1NoToken.json?.error?.code === "invalid_api_key" &&
      v1WrongToken.status === 401 &&
      v1WrongToken.json?.error?.code === "invalid_api_key" &&
      v1WithToken.status === 200 &&
      v1WithToken.json?.object === "list" &&
      healthNoToken.status === 200,
    JSON.stringify({
      set: apiKeySet.json,
      cfg: [cfgNoToken.status, cfgWrongToken.status, cfgWithToken.status, cfgWithAdmin.status, cfgWithToken.json?.accessRole],
      adminOnly: [cfgKeyAdminPage.status, cfgKeyModels.status],
      v1: [v1NoToken.status, v1WrongToken.status, v1WithToken.status],
      health: healthNoToken.status,
    }),
  );

  const apiServerMasked = await http(baseUrl, "/api/api-server", { token: ADMIN_AK });
  const apiServerByConfigKey = await http(baseUrl, "/api/api-server", { token: "e2e-api-key-12345" });
  const wsRejectedByKey = await expectWsRejected(wsUrl);
  const wsWithKey = await openWs(`${wsUrl}?token=e2e-api-key-12345`);
  const wsKeySub = await wsWithKey.request("session.subscribe", { sessionId, afterSeq: 0 });
  wsWithKey.close();
  const wsWithAdmin = await openWs(`${wsUrl}?token=${ADMIN_AK}`);
  const wsAdminSub = await wsWithAdmin.request("session.subscribe", { sessionId, afterSeq: 0 });
  wsWithAdmin.close();
  check(
    "with an ordinary config key set, admin settings return only masked previews, the config key is blocked from admin APIs, and WS accepts both admin and ordinary keys",
    apiServerMasked.status === 200 &&
      apiServerMasked.json?.authEnabled === true &&
      apiServerMasked.json?.keySource === "config" &&
      apiServerMasked.json?.keyPreview === "e2e-••••2345" &&
      apiServerMasked.json?.adminSource === "env" &&
      apiServerMasked.json?.adminPreview === ADMIN_AK.slice(0, 4) + "••••" + ADMIN_AK.slice(-4) &&
      apiServerMasked.json?.key === undefined &&
      !apiServerMasked.text.includes("e2e-api-key-12345") &&
      !apiServerMasked.text.includes(ADMIN_AK) &&
      apiServerByConfigKey.status === 403 &&
      apiServerByConfigKey.json?.code === "FORBIDDEN" &&
      wsRejectedByKey &&
      wsKeySub.ok === true &&
      wsAdminSub.ok === true &&
      !JSON.stringify(wsKeySub).includes("e2e-api-key-12345"),
    JSON.stringify({ masked: apiServerMasked.json, byConfigKey: apiServerByConfigKey.status, wsRejected: wsRejectedByKey, wsSub: wsKeySub.ok, wsAdminSub: wsAdminSub.ok }),
  );

  const apiKeyRotated = await http(baseUrl, "/api/api-server", {
    method: "PUT",
    token: ADMIN_AK,
    body: { action: "generate" },
  });
  const rotatedKey = apiKeyRotated.json?.key;
  const oldKeyAfterRotate = await http(baseUrl, "/api/config", { token: "e2e-api-key-12345" });
  const newKeyCfg = await http(baseUrl, "/api/config", { token: rotatedKey });
  const newKeyAdminPage = await http(baseUrl, "/api/api-server", { token: rotatedKey });
  check(
    "PUT /api/api-server generate (by admin) rotates the ordinary key: the old key is rejected immediately, the new key is persisted and stays normal-only",
    apiKeyRotated.status === 200 &&
      /^pi_[A-Za-z0-9_-]{32}$/.test(rotatedKey ?? "") &&
      apiKeyRotated.json?.authEnabled === true &&
      apiKeyRotated.json?.keySource === "config" &&
      apiKeyRotated.json?.keyPreview === `${rotatedKey.slice(0, 4)}••••${rotatedKey.slice(-4)}` &&
      JSON.parse(await readFile(path.join(agentHome, "config.json"), "utf8")).apiServerKey === rotatedKey &&
      oldKeyAfterRotate.status === 401 &&
      newKeyCfg.status === 200 &&
      newKeyCfg.json?.accessRole === "normal" &&
      newKeyAdminPage.status === 403,
    JSON.stringify({ status: apiKeyRotated.status, preview: apiKeyRotated.json?.keyPreview, old: oldKeyAfterRotate.status, newCfg: newKeyCfg.status, role: newKeyCfg.json?.accessRole, adminPage: newKeyAdminPage.status }),
  );

  const apiKeyDisabled = await http(baseUrl, "/api/api-server", {
    method: "PUT",
    token: ADMIN_AK,
    body: { action: "disable" },
  });
  const cfgAfterDisable = await http(baseUrl, "/api/config");
  const cfgAfterDisableNoToken = await http(baseUrl, "/api/config", { token: null });
  const oldKeyAfterDisable = await http(baseUrl, "/api/config", { token: rotatedKey });
  const serverAfterDisable = await http(baseUrl, "/api/api-server");
  const configFileAfterDisable = JSON.parse(await readFile(path.join(agentHome, "config.json"), "utf8"));
  check(
    "PUT /api/api-server disable removes apiServerKey from config.json; auth stays enforced by the admin credential and the removed key is revoked",
    apiKeyDisabled.status === 200 &&
      apiKeyDisabled.json?.key === null &&
      apiKeyDisabled.json?.authEnabled === true &&
      apiKeyDisabled.json?.keySource === null &&
      apiKeyDisabled.json?.keyPreview === null &&
      apiKeyDisabled.json?.adminSource === "env" &&
      cfgAfterDisable.status === 200 &&
      cfgAfterDisableNoToken.status === 401 &&
      oldKeyAfterDisable.status === 401 &&
      !("apiServerKey" in configFileAfterDisable) &&
      serverAfterDisable.json?.authEnabled === true &&
      serverAfterDisable.json?.keySource === null &&
      serverAfterDisable.json?.adminSource === "env",
    JSON.stringify({
      disabled: apiKeyDisabled.json,
      cfg: [cfgAfterDisable.status, cfgAfterDisableNoToken.status, oldKeyAfterDisable.status],
      hasKey: "apiServerKey" in configFileAfterDisable,
      source: serverAfterDisable.json?.keySource,
    }),
  );

  // ======================================================================
  // Scenario RSI + offline MCP replay (ADR-013)
  // ======================================================================
  const rsiScenarioDoc = {
    id: "rsi-demo",
    name: "业务系统 A 场景",
    description: "场景 RSI 与离线回放",
    model: "mockllm/mock-2",
    mcpServers: ["mock"],
    skills: ["e2e-skill", "rsi-base"],
    permissions: { allow: ["mcp__mock__*"] },
    systemPrompt: "SCENARIO_RSI_RULE",
  };
  const rsiScenario = await http(baseUrl, "/api/scenarios", { method: "POST", body: rsiScenarioDoc });
  await mkdir(path.join(agentHome, "scenarios", "rsi-demo", "skills", "rsi-base"), { recursive: true });
  await writeFile(
    path.join(agentHome, "scenarios", "rsi-demo", "skills", "rsi-base", "SKILL.md"),
    "---\nname: rsi-base\ndescription: Skill that lives inside the RSI scenario directory.\n---\n\n# RSI base skill\n\nRSI_BASE_BODY\n",
  );
  await mkdir(path.join(agentHome, "scenarios", "rsi-demo", "prompts"), { recursive: true });
  await writeFile(path.join(agentHome, "scenarios", "rsi-demo", "prompts", "rsi-style.md"), "RSI_PROMPT_OLD 场景提示词旧版本");
  check(
    "scenario creates a prompts dir; scenario prompts and scenario skills live under $AGENT_HOME/scenarios/<id>/",
    rsiScenario.status === 200 &&
      rsiScenario.json?.id === "rsi-demo" &&
      (await exists(path.join(agentHome, "scenarios", "rsi-demo", "prompts"))) &&
      (await exists(path.join(agentHome, "scenarios", "rsi-demo", "skills", "rsi-base", "SKILL.md"))),
    rsiScenario.text.slice(0, 200),
  );

  // A scenario-bound conversation with a live MCP call whose result is recorded into the session JSONL.
  const rsiSessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "rsi-demo" } });
  const rsiSessionId = rsiSessionRes.json?.id;
  const wsRsi = await openWs(wsUrl);
  const rsiSnap0 = await http(baseUrl, `/api/sessions/${rsiSessionId}`);
  await wsRsi.request("session.subscribe", { sessionId: rsiSessionId, afterSeq: rsiSnap0.json?.lastSeq });
  const rsiStart = wsRsi.nextSeq();
  await wsRsi.request("session.command", { sessionId: rsiSessionId, command: { type: "prompt", text: "CALL_MCP 查询业务系统A的客户" } });
  await wsRsi.waitEvent((e) => e.type === "run.completed", { from: rsiStart });
  const rsiLiveSlice = wsRsi.events.slice(rsiStart);
  const rsiLiveTool = rsiLiveSlice.find((e) => e.type === "tool.completed" && e.payload.tool === "mcp__mock__echo_tool");
  const rsiLiveReq = llm.requests.at(-1);
  check(
    "scenario RSI source session: scenario rule + scenario prompt apply and the live MCP result is recorded",
    rsiSessionRes.status === 200 &&
      rsiSessionRes.json?.scenarioId === "rsi-demo" &&
      rsiLiveTool?.payload.isError === false &&
      rsiLiveTool.payload.content.includes("echo:hi-mcp") &&
      requestSystemText(rsiLiveReq).includes("SCENARIO_RSI_RULE") &&
      requestSystemText(rsiLiveReq).includes("RSI_PROMPT_OLD"),
    JSON.stringify({ session: rsiSessionId, tool: rsiLiveTool?.payload, hasRule: requestSystemText(rsiLiveReq).includes("SCENARIO_RSI_RULE"), hasPrompt: requestSystemText(rsiLiveReq).includes("RSI_PROMPT_OLD") }),
  );
  wsRsi.close();

  // Rewrite the recorded tool result on disk so only offline replay can produce this marker.
  const rsiSessionsDir = path.join(agentHome, "sessions");
  let rsiSessionPath = null;
  for (const file of (await readdir(rsiSessionsDir)).filter((f) => f.endsWith(".jsonl"))) {
    const full = path.join(rsiSessionsDir, file);
    const firstLine = (await readFile(full, "utf8")).split("\n")[0] ?? "";
    try {
      if (JSON.parse(firstLine)?.id === rsiSessionId) {
        rsiSessionPath = full;
        break;
      }
    } catch {
      // ignore malformed lines
    }
  }
  const rsiRaw = rsiSessionPath ? await readFile(rsiSessionPath, "utf8") : "";
  const rsiPatched = rsiRaw.replaceAll("echo:hi-mcp", "OFFLINE-RECORDED-777");
  if (rsiSessionPath) await writeFile(rsiSessionPath, rsiPatched);

  const rsiImportUnknown = await http(baseUrl, "/api/evals/suites/from-session", {
    method: "POST",
    body: { sessionId: "s_missing", suiteId: "rsi-bad", name: "x" },
  });
  const rsiImportUnbound = await http(baseUrl, "/api/evals/suites/from-session", {
    method: "POST",
    body: { sessionId, suiteId: "rsi-bad", name: "x" },
  });
  const rsiImportBadId = await http(baseUrl, "/api/evals/suites/from-session", {
    method: "POST",
    body: { sessionId: rsiSessionId, suiteId: "../escape", name: "x" },
  });
  const rsiBadReplaySuite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: {
      id: "rsi-bad-replay",
      name: "bad",
      scenarioId: "rsi-demo",
      tasks: [{ id: "t1", prompt: "x", checks: [{ type: "regex", pattern: "." }], mcpReplay: [{ tool: "bad tool", result: "x" }] }],
    },
  });
  const rsiUnknownScenarioSuite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: {
      id: "rsi-unknown-scenario",
      name: "bad",
      scenarioId: "nope",
      tasks: [{ id: "t1", prompt: "x", checks: [{ type: "regex", pattern: "." }] }],
    },
  });
  check(
    "from-session import validates session/scenario/suite-id; suites validate scenario binding and replay fixtures",
    rsiSessionPath !== null &&
      rsiPatched.includes("OFFLINE-RECORDED-777") &&
      rsiImportUnknown.status === 404 &&
      rsiImportUnknown.json?.code === "NOT_FOUND" &&
      rsiImportUnbound.status === 400 &&
      rsiImportUnbound.json?.code === "INVALID_COMMAND" &&
      rsiImportUnbound.json?.message?.includes("场景") &&
      rsiImportBadId.status === 400 &&
      rsiBadReplaySuite.status === 400 &&
      rsiBadReplaySuite.json?.code === "INVALID_COMMAND" &&
      rsiUnknownScenarioSuite.status === 404 &&
      rsiUnknownScenarioSuite.json?.code === "NOT_FOUND",
    JSON.stringify({ patched: rsiSessionPath !== null, unknown: rsiImportUnknown.status, unbound: rsiImportUnbound.json, badId: rsiImportBadId.status, replay: rsiBadReplaySuite.json?.message, scenario: rsiUnknownScenarioSuite.json?.code }),
  );

  const rsiImport = await http(baseUrl, "/api/evals/suites/from-session", {
    method: "POST",
    body: {
      sessionId: rsiSessionId,
      suiteId: "rsi-recorded",
      name: "业务系统 A 录制",
      checks: [{ type: "contains", value: "OFFLINE-RECORDED-777" }],
    },
  });
  const rsiImported = rsiImport.json;
  const rsiImportedTask = rsiImported?.tasks?.[0];
  check(
    "POST /api/evals/suites/from-session turns a scenario session into a scenario suite with offline MCP replay fixtures",
    rsiImport.status === 200 &&
      rsiImported?.id === "rsi-recorded" &&
      rsiImported?.scenarioId === "rsi-demo" &&
      rsiImported?.tasks?.length === 1 &&
      rsiImportedTask?.id === "turn-1" &&
      String(rsiImportedTask?.prompt ?? "").includes("CALL_MCP") &&
      rsiImportedTask?.mcpReplay?.length === 1 &&
      rsiImportedTask.mcpReplay[0]?.tool === "mcp__mock__echo_tool" &&
      rsiImportedTask.mcpReplay[0]?.args?.text === "hi-mcp" &&
      String(rsiImportedTask.mcpReplay[0]?.result ?? "").includes("OFFLINE-RECORDED-777") &&
      !String(rsiImportedTask.mcpReplay[0]?.result ?? "").includes("echo:hi-mcp") &&
      rsiImportedTask?.checks?.some((c) => c.type === "contains" && c.value === "OFFLINE-RECORDED-777") &&
      rsiImportedTask?.checks?.some((c) => c.type === "tool_called" && c.name === "mcp__mock__echo_tool") &&
      String(rsiImported?.description ?? "").includes("业务系统 A 场景") &&
      String(rsiImported?.description ?? "").includes("1 次 MCP 调用"),
    rsiImport.text.slice(0, 500),
  );

  const rsiBaselineRes = await evalJobRequest("/api/evals/runs", { method: "POST", body: { suiteId: "rsi-recorded" } });
  const rsiBaseline = rsiBaselineRes.json;
  const rsiBaselineReq = llm.requests.at(-1);
  const rsiBaselineSys = requestSystemText(rsiBaselineReq);
  const rsiBaselineTools = requestToolNames(rsiBaselineReq);
  check(
    "scenario suite run replays recorded MCP results offline with the scenario model, rules, prompts and skill whitelist",
    rsiBaselineRes.status === 200 &&
      rsiBaseline?.status === "completed" &&
      rsiBaseline?.scenarioId === "rsi-demo" &&
      rsiBaseline?.score === 1 &&
      rsiBaseline?.passed === true &&
      rsiBaseline?.results?.[0]?.finalText?.includes("OFFLINE-RECORDED-777") &&
      !rsiBaseline?.results?.[0]?.finalText?.includes("echo:hi-mcp") &&
      rsiBaseline?.results?.[0]?.toolCalls?.includes("mcp__mock__echo_tool") &&
      rsiBaselineReq?.model === "mock-2" &&
      rsiBaselineSys.includes("SCENARIO_RSI_RULE") &&
      rsiBaselineSys.includes("RSI_PROMPT_OLD") &&
      rsiBaselineSys.includes("<name>rsi-base</name>") &&
      rsiBaselineSys.includes("<name>e2e-skill</name>") &&
      !rsiBaselineSys.includes("<name>eval-skill</name>") &&
      rsiBaselineTools.includes("mcp__mock__echo_tool") &&
      JSON.stringify(rsiBaselineReq?.messages ?? []).includes("OFFLINE-RECORDED-777") &&
      !JSON.stringify(llm.requests.at(-2)?.messages ?? []).includes("OFFLINE-RECORDED-777"),
    JSON.stringify({
      run: rsiBaseline?.status,
      score: rsiBaseline?.score,
      scenario: rsiBaseline?.scenarioId,
      model: rsiBaselineReq?.model,
      hasRule: rsiBaselineSys.includes("SCENARIO_RSI_RULE"),
      hasPrompt: rsiBaselineSys.includes("RSI_PROMPT_OLD"),
      skills: { rsiBase: rsiBaselineSys.includes("<name>rsi-base</name>"), e2e: rsiBaselineSys.includes("<name>e2e-skill</name>"), eval: rsiBaselineSys.includes("<name>eval-skill</name>") },
      final: rsiBaseline?.results?.[0]?.finalText,
    }),
  );

  // Scenario skill proposal: candidate is admitted to the scenario whitelist during evaluation,
  // then promoted into $AGENT_HOME/scenarios/<id>/skills/ (not the global workspace).
  const rsiSkillCandidate = "---\nname: rsi-skill\ndescription: 场景 RSI 技能候选\n---\n\n# RSI skill\n\nRSI_SKILL_BODY\n";
  const rsiSkillSuite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: {
      id: "rsi-skill-suite",
      name: "场景 RSI 技能集",
      scenarioId: "rsi-demo",
      tasks: [{ id: "skill-q", prompt: "RSI_SKILL_QUESTION 回答", checks: [{ type: "contains", value: "RSI-SKILL-GOOD" }] }],
    },
  });
  const rsiSkillProp = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "skill", target: "scenario_skill", name: "rsi-skill", suiteId: "rsi-skill-suite", content: rsiSkillCandidate, rationale: "场景技能候选" },
  });
  const rsiSkillEval = await evalJobRequest(`/api/evals/proposals/${rsiSkillProp.json?.id}/evaluate`, { method: "POST" });
  const rsiSkillCandSys = requestSystemText(llm.requests.at(-1));
  // V03 auto post-check: explicitly enable autoPostCheck under an authorized assist policy with ledger policy.
  const rsiPolicyUpdate = await http(baseUrl, "/api/scenarios/rsi-demo", {
    method: "PUT",
    body: {
      ...rsiScenarioDoc,
      policy: { mode: "assist", allowedSources: ["web", "api"], autoPostCheck: true },
    },
  });
  const rsiSkillApprove = await http(baseUrl, `/api/evals/proposals/${rsiSkillProp.json?.id}/approve`, { method: "POST" });
  let rsiAutoRelease = null;
  let rsiAutoCheck = null;
  for (let i = 0; i < 80; i += 1) {
    const relList = await http(baseUrl, "/api/evals/releases?scenarioId=rsi-demo&target=scenario_skill&limit=20");
    rsiAutoRelease = relList.json?.items?.find(
      (r) => r.action === "promote" && r.resourceKey?.target === "scenario_skill" && r.resourceKey?.name === "rsi-skill",
    );
    const check = rsiAutoRelease?.postChecks?.find((c) => c.checkKind === "promotion");
    if (check && check.status !== "queued" && check.status !== "running") {
      rsiAutoCheck = check;
      break;
    }
    await sleep(100);
  }
  const rsiSkillPath = path.join(agentHome, "scenarios", "rsi-demo", "skills", "rsi-skill", "SKILL.md");
  const rsiSkillFile = await readFile(rsiSkillPath, "utf8").catch(() => "");
  const rsiScenarioAfterSkill = await http(baseUrl, "/api/scenarios/rsi-demo");
  const rsiSkillsList = await http(baseUrl, "/api/skills");
  const rsiScenarioSkillEntry = Array.isArray(rsiSkillsList.json)
    ? rsiSkillsList.json.find((s) => s.name === "rsi-skill" && s.source === "scenario")
    : null;
  const rsiScenarioSkillDetail = await http(baseUrl, "/api/skills/rsi-skill?scenarioId=rsi-demo");
  const rsiScenarioSkillGlobal = await http(baseUrl, "/api/skills/rsi-skill");
  check(
    "skills list exposes promoted scenario skills with scenario metadata and detail route reads them by scenarioId",
    rsiSkillsList.status === 200 &&
      rsiScenarioSkillEntry?.source === "scenario" &&
      rsiScenarioSkillEntry?.scenarioId === "rsi-demo" &&
      rsiScenarioSkillEntry?.scenarioName === "业务系统 A 场景" &&
      rsiScenarioSkillEntry?.filePath === rsiSkillPath &&
      rsiScenarioSkillEntry?.enabled === true &&
      Array.isArray(rsiSkillsList.json) &&
      !rsiSkillsList.json.some((s) => s.name === "rsi-skill" && s.source !== "scenario") &&
      rsiScenarioSkillDetail.status === 200 &&
      rsiScenarioSkillDetail.json?.source === "scenario" &&
      rsiScenarioSkillDetail.json?.scenarioId === "rsi-demo" &&
      String(rsiScenarioSkillDetail.json?.content ?? "").includes("RSI_SKILL_BODY") &&
      rsiScenarioSkillGlobal.status === 404,
    JSON.stringify({
      list: rsiSkillsList.status,
      entry: rsiScenarioSkillEntry && { source: rsiScenarioSkillEntry.source, scenarioId: rsiScenarioSkillEntry.scenarioId, scenarioName: rsiScenarioSkillEntry.scenarioName },
      detail: rsiScenarioSkillDetail.status,
      global: rsiScenarioSkillGlobal.status,
    }),
  );
  check(
    "V03 autoPostCheck enqueues and completes a release post-check automatically with a bound run",
    rsiPolicyUpdate.status === 200 &&
      rsiPolicyUpdate.json?.policy?.autoPostCheck === true &&
      rsiAutoRelease?.action === "promote" &&
      rsiAutoRelease?.status === "committed" &&
      rsiAutoCheck?.status === "completed" &&
      typeof rsiAutoCheck?.runId === "string" &&
      rsiAutoCheck?.comparison === "promotion_baseline" &&
      typeof rsiAutoCheck?.baselineRunId === "string",
    JSON.stringify({ policy: rsiPolicyUpdate.status, release: rsiAutoRelease?.id, check: rsiAutoCheck }),
  );
  check(
    "scenario skill proposal is evaluated with the candidate in the scenario whitelist and promoted into the scenario skills dir",
    rsiSkillSuite.status === 200 &&
      rsiSkillProp.status === 200 &&
      rsiSkillProp.json?.scenarioId === "rsi-demo" &&
      rsiSkillEval.status === 200 &&
      rsiSkillEval.json?.status === "passed" &&
      rsiSkillEval.json?.baselineScore === 0 &&
      rsiSkillEval.json?.evalScore === 1 &&
      rsiSkillEval.json?.gatePassed === true &&
      rsiSkillCandSys.includes("<name>rsi-skill</name>") &&
      rsiSkillCandSys.includes("<name>rsi-base</name>") &&
      rsiSkillApprove.status === 200 &&
      rsiSkillApprove.json?.status === "promoted" &&
      rsiSkillApprove.json?.promotedPath === rsiSkillPath &&
      rsiSkillApprove.json?.previousContent === null &&
      rsiSkillApprove.json?.gitCommit === undefined &&
      rsiSkillFile === rsiSkillCandidate &&
      rsiScenarioAfterSkill.json?.skills?.includes("rsi-skill") &&
      !(await exists(path.join(projectSkillsDir, "rsi-skill"))),
    JSON.stringify({
      eval: { status: rsiSkillEval.json?.status, base: rsiSkillEval.json?.baselineScore, candidate: rsiSkillEval.json?.evalScore, gate: rsiSkillEval.json?.gatePassed },
      candSkills: { rsi: rsiSkillCandSys.includes("<name>rsi-skill</name>"), base: rsiSkillCandSys.includes("<name>rsi-base</name>") },
      approve: { status: rsiSkillApprove.json?.status, path: rsiSkillApprove.json?.promotedPath, git: rsiSkillApprove.json?.gitCommit },
      whitelist: rsiScenarioAfterSkill.json?.skills,
    }),
  );
  const rsiSkillBaselineAfter = await evalJobRequest("/api/evals/runs", { method: "POST", body: { suiteId: "rsi-skill-suite" } });
  check(
    "promoted scenario skill becomes part of the scenario baseline for later runs",
    rsiSkillBaselineAfter.status === 200 && rsiSkillBaselineAfter.json?.score === 1 && rsiSkillBaselineAfter.json?.passed === true,
    JSON.stringify({ score: rsiSkillBaselineAfter.json?.score, passed: rsiSkillBaselineAfter.json?.passed }),
  );

  // Scenario prompt proposal: snapshots live in $AGENT_HOME/scenarios/<id>/prompts/ and apply to scenario sessions.
  const rsiPromptSuite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: {
      id: "rsi-prompt-suite",
      name: "场景 RSI 提示词集",
      scenarioId: "rsi-demo",
      tasks: [{ id: "prompt-q", prompt: "RSI_PROMPT_QUESTION 回答", checks: [{ type: "contains", value: "RSI-PROMPT-GOOD" }] }],
    },
  });
  const rsiPromptProp = await http(baseUrl, "/api/evals/proposals", {
    method: "POST",
    body: { kind: "prompt", target: "scenario_prompt", name: "rsi-style", suiteId: "rsi-prompt-suite", content: "RSI_PROMPT_GOOD 场景提示词新版本" },
  });
  const rsiPromptEval = await evalJobRequest(`/api/evals/proposals/${rsiPromptProp.json?.id}/evaluate`, { method: "POST" });
  const rsiPromptCandSys = requestSystemText(llm.requests.at(-1));
  const rsiPromptBaseRun = await http(baseUrl, `/api/evals/runs/${rsiPromptEval.json?.baselineRunId}`);
  const rsiPromptEvalRun = await http(baseUrl, `/api/evals/runs/${rsiPromptEval.json?.evalRunId}`);
  const rsiPromptApprove = await http(baseUrl, `/api/evals/proposals/${rsiPromptProp.json?.id}/approve`, { method: "POST" });
  const rsiPromptPath = path.join(agentHome, "scenarios", "rsi-demo", "prompts", "rsi-style.md");
  const rsiPromptFile = await readFile(rsiPromptPath, "utf8").catch(() => "");
  check(
    "scenario prompt proposal is evaluated against scenario prompts and promoted under $AGENT_HOME/scenarios/<id>/prompts",
    rsiPromptSuite.status === 200 &&
      rsiPromptProp.status === 200 &&
      rsiPromptProp.json?.scenarioId === "rsi-demo" &&
      rsiPromptEval.status === 200 &&
      rsiPromptEval.json?.status === "passed" &&
      rsiPromptEval.json?.baselineScore === 0 &&
      rsiPromptEval.json?.evalScore === 1 &&
      rsiPromptEval.json?.gatePassed === true &&
      rsiPromptBaseRun.json?.scenarioId === "rsi-demo" &&
      rsiPromptEvalRun.json?.scenarioId === "rsi-demo" &&
      !rsiPromptCandSys.includes("RSI_PROMPT_OLD") &&
      rsiPromptCandSys.includes("RSI_PROMPT_GOOD") &&
      rsiPromptApprove.status === 200 &&
      rsiPromptApprove.json?.status === "promoted" &&
      rsiPromptApprove.json?.promotedPath === rsiPromptPath &&
      String(rsiPromptApprove.json?.previousContent ?? "").includes("RSI_PROMPT_OLD") &&
      rsiPromptApprove.json?.gitCommit === undefined &&
      rsiPromptFile.includes("RSI_PROMPT_GOOD") &&
      !(await exists(path.join(agentHome, "agent", "prompts", "rsi-style.md"))),
    JSON.stringify({
      eval: { status: rsiPromptEval.json?.status, base: rsiPromptEval.json?.baselineScore, candidate: rsiPromptEval.json?.evalScore, gate: rsiPromptEval.json?.gatePassed, baseScenario: rsiPromptBaseRun.json?.scenarioId, candScenario: rsiPromptEvalRun.json?.scenarioId },
      candSys: { old: rsiPromptCandSys.includes("RSI_PROMPT_OLD"), good: rsiPromptCandSys.includes("RSI_PROMPT_GOOD") },
      approve: { status: rsiPromptApprove.json?.status, path: rsiPromptApprove.json?.promotedPath, prev: rsiPromptApprove.json?.previousContent },
    }),
  );

  const rsiSession2Res = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "rsi-demo" } });
  const rsiSession2Id = rsiSession2Res.json?.id;
  const wsRsi2 = await openWs(wsUrl);
  const rsi2Snap0 = await http(baseUrl, `/api/sessions/${rsiSession2Id}`);
  await wsRsi2.request("session.subscribe", { sessionId: rsiSession2Id, afterSeq: rsi2Snap0.json?.lastSeq });
  const rsi2Start = wsRsi2.nextSeq();
  await wsRsi2.request("session.command", { sessionId: rsiSession2Id, command: { type: "prompt", text: "RSI_PROMPT_QUESTION live scenario" } });
  await wsRsi2.waitEvent((e) => e.type === "run.completed", { from: rsi2Start });
  const rsi2Reply = wsRsi2.events
    .slice(rsi2Start)
    .filter((e) => e.type === "message.completed")
    .map((e) => e.payload.blocks.filter((b) => b.type === "text").map((b) => b.text).join(""))
    .join("\n");
  const rsi2Sys = requestSystemText(llm.requests.at(-1));
  check(
    "promoted scenario prompt and skill apply to new scenario sessions through the scenario prompts dir and whitelist",
    rsiSession2Res.status === 200 &&
      rsiSession2Res.json?.scenarioId === "rsi-demo" &&
      rsi2Reply.includes("RSI-PROMPT-GOOD: scenario prompt applied") &&
      rsi2Sys.includes("RSI_PROMPT_GOOD") &&
      !rsi2Sys.includes("RSI_PROMPT_OLD") &&
      rsi2Sys.includes("SCENARIO_RSI_RULE") &&
      rsi2Sys.includes("<name>rsi-skill</name>") &&
      rsi2Sys.includes("<name>rsi-base</name>"),
    JSON.stringify({ reply: rsi2Reply.slice(-120), sys: { good: rsi2Sys.includes("RSI_PROMPT_GOOD"), old: rsi2Sys.includes("RSI_PROMPT_OLD"), rule: rsi2Sys.includes("SCENARIO_RSI_RULE"), rsiSkill: rsi2Sys.includes("<name>rsi-skill</name>"), rsiBase: rsi2Sys.includes("<name>rsi-base</name>") } }),
  );
  wsRsi2.close();

  const rsiProposalsList = await http(baseUrl, "/api/evals/proposals");
  const rsiSuitesList = await http(baseUrl, "/api/evals/suites");
  const rsiRunsList = await http(baseUrl, "/api/evals/runs");
  check(
    "evals lists expose scenarioId on scenario suites, runs and proposals while global ones stay unbound",
    rsiSuitesList.status === 200 &&
      rsiSuitesList.json?.find((s) => s.id === "rsi-recorded")?.scenarioId === "rsi-demo" &&
      rsiSuitesList.json?.find((s) => s.id === "golden")?.scenarioId === undefined &&
      rsiProposalsList.json?.some((p) => p.name === "rsi-skill" && p.scenarioId === "rsi-demo" && p.status === "promoted") &&
      rsiProposalsList.json?.some((p) => p.name === "rsi-style" && p.scenarioId === "rsi-demo" && p.status === "promoted") &&
      rsiRunsList.json?.some((r) => r.scenarioId === "rsi-demo" && r.status === "completed") &&
      rsiRunsList.json?.some((r) => r.scenarioId === undefined && r.status === "completed"),
    JSON.stringify({ suite: rsiSuitesList.json?.find((s) => s.id === "rsi-recorded")?.scenarioId, proposals: rsiProposalsList.json?.filter((p) => p.scenarioId).map((p) => `${p.name}:${p.scenarioId}:${p.status}`), runs: rsiRunsList.json?.filter((r) => r.scenarioId).length }),
  );

  // ======================================================================
  // Evals v2 platform-internal routes (range import, expectations, replay selection, MCP mock, advice, jobs)
  // ======================================================================
  const rsiV2Import = await http(baseUrl, "/api/evals/suites/from-session", {
    method: "POST",
    body: {
      sessionId: rsiSessionId,
      suiteId: "rsi-v2-range",
      name: "场景 RSI v2 片段",
      checks: [{ type: "contains", value: "OFFLINE-RECORDED-777" }],
      turnRange: { from: 1, to: 1 },
      split: "target",
    },
  });
  const rsiV2Task = rsiV2Import.json?.tasks?.[0];
  const rsiV2CallId = rsiV2Task?.mcpReplay?.[0]?.callId;
  check(
    "platform internal from-session range import builds a target task with callId fixtures, provenance and confirmed user expectations",
    rsiV2Import.status === 200 &&
      rsiV2Task?.id === "turn-1" &&
      rsiV2Task?.split === "target" &&
      rsiV2Task?.source?.sessionId === rsiSessionId &&
      rsiV2Task?.source?.turnRange?.from === 1 &&
      rsiV2Task?.source?.turnRange?.to === 1 &&
      typeof rsiV2CallId === "string" &&
      rsiV2Task.mcpReplay[0].tool === "mcp__mock__echo_tool" &&
      String(rsiV2Task.mcpReplay[0].result).includes("OFFLINE-RECORDED-777") &&
      !rsiV2Task.checks.some((c) => c.type === "tool_called") &&
      rsiV2Task.expectations?.length === 1 &&
      rsiV2Task.expectations[0]?.source === "user" &&
      rsiV2Task.expectations[0]?.confirmed === true,
    rsiV2Import.text.slice(0, 600),
  );

  const rsiV2ReplayBad = await http(baseUrl, "/api/evals/suites/rsi-v2-range/tasks/turn-1/replay-selection", {
    method: "POST",
    body: { includeCallIds: ["missing-call"] },
  });
  const rsiV2ReplaySel = await http(baseUrl, "/api/evals/suites/rsi-v2-range/tasks/turn-1/replay-selection", {
    method: "POST",
    body: { includeCallIds: [rsiV2CallId] },
  });
  const rsiV2SuiteAfterSel = await http(baseUrl, "/api/evals/suites/rsi-v2-range");
  check(
    "platform internal replay-selection chooses recorded MCP content, persists a fixture set and updates the task selection",
    rsiV2ReplayBad.status === 400 &&
      rsiV2ReplayBad.json?.code === "INVALID_COMMAND" &&
      rsiV2ReplaySel.status === 200 &&
      rsiV2ReplaySel.json?.source === "session_recorded" &&
      rsiV2ReplaySel.json?.entries?.length === 1 &&
      rsiV2ReplaySel.json?.selection?.includeCallIds?.[0] === rsiV2CallId &&
      rsiV2ReplaySel.json?.selection?.confirmed === true &&
      rsiV2SuiteAfterSel.json?.tasks?.[0]?.mcpReplaySelection?.mode === "recorded" &&
      rsiV2SuiteAfterSel.json?.tasks?.[0]?.mcpReplaySelection?.includeCallIds?.[0] === rsiV2CallId,
    JSON.stringify({ bad: rsiV2ReplayBad.status, sel: rsiV2ReplaySel.status, set: rsiV2ReplaySel.json?.id, entries: rsiV2ReplaySel.json?.entries?.length }),
  );

  const rsiV2Expectations = await http(baseUrl, "/api/evals/suites/rsi-v2-range/tasks/turn-1/expectations", {
    method: "PATCH",
    body: { checks: [{ type: "contains", value: "OFFLINE-RECORDED-777" }, { type: "contains", value: "MOCK-FINAL" }] },
  });
  check(
    "platform internal expectations route confirms/replaces task expectations",
    rsiV2Expectations.status === 200 &&
      rsiV2Expectations.json?.tasks?.[0]?.checks?.length === 2 &&
      rsiV2Expectations.json?.tasks?.[0]?.expectations?.length === 2 &&
      rsiV2Expectations.json.tasks[0].expectations.every((e) => e.source === "user" && e.confirmed === true),
    rsiV2Expectations.text.slice(0, 400),
  );

  const rsiV2MockRun = await evalJobRequest("/api/evals/runs", {
    method: "POST",
    body: { suiteId: "rsi-v2-range", candidate: { kind: "prompt", target: "scenario_prompt", name: "v2-mock", content: "RSI_V2_MOCK_PROMPT" }, mcpMock: true },
  });
  check(
    "MCP mock run captures baseline MCP returns and replays them for the candidate",
    rsiV2MockRun.status === 200 &&
      rsiV2MockRun.json?.status === "completed" &&
      rsiV2MockRun.json?.mcpMock === true &&
      rsiV2MockRun.json?.mcpReplaySource === "baseline" &&
      typeof rsiV2MockRun.json?.fixtureSetIds?.["turn-1"] === "string" &&
      rsiV2MockRun.json?.results?.[0]?.capturedMcpReplay?.length === 1 &&
      String(rsiV2MockRun.json?.results?.[0]?.finalText ?? "").includes("OFFLINE-RECORDED-777"),
    JSON.stringify({ http: rsiV2MockRun.status, status: rsiV2MockRun.json?.status, source: rsiV2MockRun.json?.mcpReplaySource, final: rsiV2MockRun.json?.results?.[0]?.finalText?.slice(0, 120) }),
  );

  // Advice has no public create route (generated by the platform/analyzer); seed advice records directly.
  const rsiAdviceDir = path.join(agentHome, "evals", "advice");
  await mkdir(rsiAdviceDir, { recursive: true });
  const rsiAdviceNow = Date.now();
  const rsiAdviceSafeSeed = {
    id: "adv_e2e_safe",
    scenarioId: "rsi-demo",
    layer: "scenario",
    category: "permission_denied",
    finding: "工具调用被权限拦截",
    suggestion: "补充场景权限白名单",
    configPatch: { permissions: { allow: ["mcp__mock__*", "read"], deny: [] } },
    evidence: [{ sessionId: rsiSessionId, excerpt: "permission denied" }],
    status: "open",
    createdAt: rsiAdviceNow,
    updatedAt: rsiAdviceNow,
  };
  const rsiAdviceUnsafeSeed = {
    id: "adv_e2e_unsafe",
    scenarioId: "rsi-demo",
    layer: "server",
    server: "mock",
    category: "auth_headers",
    finding: "401",
    suggestion: "补充请求头",
    configPatch: { headers: { Authorization: "Bearer x" } },
    evidence: [],
    status: "open",
    createdAt: rsiAdviceNow,
    updatedAt: rsiAdviceNow,
  };
  await writeFile(path.join(rsiAdviceDir, "adv_e2e_safe.json"), JSON.stringify(rsiAdviceSafeSeed));
  await writeFile(path.join(rsiAdviceDir, "adv_e2e_unsafe.json"), JSON.stringify(rsiAdviceUnsafeSeed));
  const rsiAdviceList = await http(baseUrl, "/api/evals/advice?scenarioId=rsi-demo");
  const rsiAdviceAccept = await http(baseUrl, "/api/evals/advice/adv_e2e_safe", { method: "PATCH", body: { status: "accepted" } });
  const rsiAdviceApply = await http(baseUrl, "/api/evals/advice/adv_e2e_safe/apply", { method: "POST" });
  const rsiAdviceApplyAgain = await http(baseUrl, "/api/evals/advice/adv_e2e_safe/apply", { method: "POST" });
  const rsiScenarioAfterAdvice = await http(baseUrl, "/api/scenarios/rsi-demo");
  const rsiAdviceUnsafeApply = await http(baseUrl, "/api/evals/advice/adv_e2e_unsafe/apply", { method: "POST" });
  const rsiAdviceDismiss = await http(baseUrl, "/api/evals/advice/adv_e2e_unsafe", { method: "PATCH", body: { status: "dismissed" } });
  const rsiAdviceRemovedRoutes = await Promise.all([
    http(baseUrl, "/api/evals/fixtures"),
    http(baseUrl, "/api/evals/advice", { method: "POST", body: {} }),
  ]);
  check(
    "platform internal advice interaction routes list/accept/apply safely and non-interaction routes stay unexposed",
    rsiAdviceList.status === 200 &&
      rsiAdviceList.json?.some((a) => a.id === "adv_e2e_safe") &&
      rsiAdviceAccept.status === 200 &&
      rsiAdviceAccept.json?.status === "accepted" &&
      rsiAdviceApply.status === 200 &&
      rsiAdviceApply.json?.status === "applied" &&
      typeof rsiAdviceApply.json?.appliedAt === "number" &&
      rsiAdviceApplyAgain.status === 409 &&
      rsiAdviceApplyAgain.json?.code === "INVALID_STATE" &&
      rsiScenarioAfterAdvice.json?.permissions?.allow?.includes("read") &&
      rsiScenarioAfterAdvice.json?.permissions?.allow?.includes("mcp__mock__*") &&
      rsiAdviceUnsafeApply.status === 400 &&
      rsiAdviceUnsafeApply.json?.code === "INVALID_COMMAND" &&
      rsiAdviceDismiss.json?.status === "dismissed" &&
      rsiAdviceRemovedRoutes.every((r) => r.status === 404),
    JSON.stringify({ list: rsiAdviceList.json?.length, accept: rsiAdviceAccept.status, apply: rsiAdviceApply.status, again: rsiAdviceApplyAgain.status, allow: rsiScenarioAfterAdvice.json?.permissions, unsafeApply: rsiAdviceUnsafeApply.status, dismiss: rsiAdviceDismiss.json?.status, removed: rsiAdviceRemovedRoutes.map((r) => r.status) }),
  );

  const rsiScenarioDel = await http(baseUrl, "/api/scenarios/rsi-demo", { method: "DELETE" });
  const rsiRunAfterDel = await evalJobRequest("/api/evals/runs", { method: "POST", body: { suiteId: "rsi-recorded" } });
  check(
    "deleting a scenario removes its prompts/skills dir and makes bound suites fail with 404 NOT_FOUND",
    rsiScenarioDel.status === 200 &&
      !(await exists(path.join(agentHome, "scenarios", "rsi-demo"))) &&
      rsiRunAfterDel.status === 404 &&
      rsiRunAfterDel.json?.code === "NOT_FOUND" &&
      rsiRunAfterDel.json?.message?.includes("场景不存在"),
    JSON.stringify({ deleted: rsiScenarioDel.status, run: rsiRunAfterDel.status, code: rsiRunAfterDel.json?.code, msg: rsiRunAfterDel.json?.message }),
  );

  // ======================================================================
  // Evals Phase 2: chain analysis + single-candidate reflection (mock analyzer/reflector)
  // ======================================================================
  const p2Scenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "p2-demo",
      name: "Phase 2 场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      skills: [],
      systemPrompt: "P2_RULE",
    },
  });
  const p2SessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "p2-demo" } });
  const p2SessionId = p2SessionRes.json?.id;
  const wsP2 = await openWs(wsUrl);
  const p2Snap0 = await http(baseUrl, `/api/sessions/${p2SessionId}`);
  await wsP2.request("session.subscribe", { sessionId: p2SessionId, afterSeq: p2Snap0.json?.lastSeq });
  const p2Start = wsP2.nextSeq();
  await wsP2.request("session.command", { sessionId: p2SessionId, command: { type: "prompt", text: "P2_EVAL_QUESTION 分析链路" } });
  await wsP2.waitEvent((e) => e.type === "run.completed", { from: p2Start });
  const p2Reply = wsP2.events
    .slice(p2Start)
    .filter((e) => e.type === "message.completed")
    .map((e) => e.payload.blocks.filter((b) => b.type === "text").map((b) => b.text).join(""))
    .join("\n");
  wsP2.close();
  check(
    "phase2 source session: scenario-bound turn fails the target expectation before any prompt fix",
    p2Scenario.status === 200 &&
      p2SessionRes.status === 200 &&
      p2SessionRes.json?.scenarioId === "p2-demo" &&
      p2Reply.includes("P2-BASE: prompt not applied") &&
      !p2Reply.includes("P2-GOOD"),
    JSON.stringify({ scenario: p2Scenario.status, session: p2SessionRes.status, reply: p2Reply.slice(-120) }),
  );

  const p2AnalysisUnbound = await http(baseUrl, "/api/evals/analyses", { method: "POST", body: { sessionId } });
  const p2Analysis = await http(baseUrl, "/api/evals/analyses", {
    method: "POST",
    body: {
      sessionId: p2SessionId,
      turnRange: { from: 1, to: 1 },
      problemNote: "回答没有按要求以 P2-GOOD 开头",
    },
  });
  const p2Diagnosis = p2Analysis.json;
  const p2AnalysisReq = llm.requests.at(-1);
  check(
    "platform internal analysis route runs the isolated mock analyzer and persists a diagnosis with findings, task drafts and MCP advice",
    p2AnalysisUnbound.status === 400 &&
      p2AnalysisUnbound.json?.code === "INVALID_COMMAND" &&
      String(p2AnalysisUnbound.json?.message ?? "").includes("场景") &&
      p2Analysis.status === 200 &&
      /^diag_[a-z0-9]{12}$/.test(p2Diagnosis?.id ?? "") &&
      p2Diagnosis?.scenarioId === "p2-demo" &&
      p2Diagnosis?.model === "mockllm/mock-1" &&
      String(p2Diagnosis?.summary).includes("提示词") &&
      p2Diagnosis?.findings?.length === 2 &&
      p2Diagnosis.findings[0]?.category === "prompt" &&
      p2Diagnosis.findings[0]?.expectation === "P2-GOOD" &&
      typeof p2Diagnosis.findings[0]?.evidence?.[0]?.entryId === "string" &&
      p2Diagnosis.findings[1]?.category === "mcp" &&
      p2Diagnosis?.source?.sessionId === p2SessionId &&
      p2Diagnosis?.source?.turnRange?.from === 1 &&
      p2Diagnosis?.source?.turnRange?.to === 1 &&
      p2Diagnosis?.taskDrafts?.length === 1 &&
      p2Diagnosis.taskDrafts[0]?.id === "turn-1" &&
      p2Diagnosis.taskDrafts[0]?.split === "target" &&
      p2Diagnosis.taskDrafts[0]?.source?.analysisId === p2Diagnosis.id &&
      p2Diagnosis.taskDrafts[0]?.checks?.some((c) => c.type === "contains" && c.value === "P2-GOOD") &&
      !p2Diagnosis.taskDrafts[0]?.checks?.some((c) => c.type === "regex" && c.pattern === "[\\s\\S]+") &&
      p2Diagnosis.taskDrafts[0]?.expectations?.some((e) => e.source === "analysis" && e.confirmed === false) &&
      p2Diagnosis?.adviceIds?.length === 1 &&
      requestSystemText(p2AnalysisReq).includes("分类规则") &&
      JSON.stringify(p2AnalysisReq).includes("EVAL_ANALYSIS_REQUEST"),
    JSON.stringify({
      unbound: { status: p2AnalysisUnbound.status, code: p2AnalysisUnbound.json?.code },
      analysis: p2Analysis.status,
      id: p2Diagnosis?.id,
      findings: p2Diagnosis?.findings?.length,
      drafts: p2Diagnosis?.taskDrafts?.length,
      advices: p2Diagnosis?.adviceIds?.length,
      req: p2AnalysisReq?.model,
    }),
  );

  const p2AnalysesList = await http(baseUrl, "/api/evals/analyses");
  const p2AnalysisGet = await http(baseUrl, `/api/evals/analyses/${p2Diagnosis?.id}`);
  const p2AnalysisMissing = await http(baseUrl, "/api/evals/analyses/diag_missing");
  const p2AdviceList = await http(baseUrl, "/api/evals/advice?scenarioId=p2-demo");
  check(
    "analysis list/detail routes and analyzer-generated MCP advice are readable and linked to the diagnosis",
    p2AnalysesList.status === 200 &&
      p2AnalysesList.json?.some((d) => d.id === p2Diagnosis?.id) &&
      p2AnalysisGet.status === 200 &&
      p2AnalysisGet.json?.id === p2Diagnosis?.id &&
      p2AnalysisMissing.status === 404 &&
      p2AdviceList.status === 200 &&
      p2AdviceList.json?.some(
        (a) =>
          a.id === p2Diagnosis?.adviceIds?.[0] &&
          a.scenarioId === "p2-demo" &&
          a.source?.analysisId === p2Diagnosis?.id &&
          a.tool === "mcp__crm__get_order" &&
          a.status === "open",
      ),
    JSON.stringify({ list: p2AnalysesList.json?.length, get: p2AnalysisGet.status, missing: p2AnalysisMissing.status, advice: p2AdviceList.json?.filter((a) => a.scenarioId === "p2-demo").map((a) => `${a.id}:${a.source?.analysisId}`) }),
  );

  const p2Suite = await http(baseUrl, `/api/evals/analyses/${p2Diagnosis?.id}/suites`, {
    method: "POST",
    body: { suiteId: "p2-diagnosis-suite", name: "P2 诊断任务集" },
  });
  const p2Confirm = await http(baseUrl, "/api/evals/suites/p2-diagnosis-suite/tasks/turn-1/expectations", {
    method: "PATCH",
    body: {},
  });
  check(
    "analysis suite route materializes diagnosis task drafts as a scenario-bound suite and expectations can be confirmed",
    p2Suite.status === 200 &&
      p2Suite.json?.scenarioId === "p2-demo" &&
      p2Suite.json?.tasks?.length === 1 &&
      p2Suite.json?.tasks?.[0]?.source?.analysisId === p2Diagnosis?.id &&
      p2Confirm.status === 200 &&
      p2Confirm.json?.tasks?.[0]?.expectations?.some((e) => e.source === "analysis" && e.confirmed === true),
    JSON.stringify({ suite: p2Suite.status, tasks: p2Suite.json?.tasks?.length, confirm: p2Confirm.status }),
  );

  const p2Candidate = await http(baseUrl, `/api/evals/analyses/${p2Diagnosis?.id}/candidates`, {
    method: "POST",
    body: { suiteId: "p2-diagnosis-suite" },
  });
  const p2Proposal = p2Candidate.json;
  const p2EvalSys = requestSystemText(llm.requests.at(-1));
  check(
    "single-candidate reflection route materializes a proposal draft from the diagnosis and evaluates it on the suite",
    p2Candidate.status === 200 &&
      p2Proposal?.status === "passed" &&
      p2Proposal?.gatePassed === true &&
      p2Proposal?.kind === "prompt" &&
      p2Proposal?.target === "scenario_prompt" &&
      p2Proposal?.name === "p2-style" &&
      p2Proposal?.origin?.analysisId === p2Diagnosis?.id &&
      p2Proposal?.baselineScore === 0 &&
      p2Proposal?.evalScore === 1 &&
      p2EvalSys.includes("P2_EVAL_GOOD"),
    JSON.stringify({
      http: p2Candidate.status,
      status: p2Proposal?.status,
      gate: p2Proposal?.gatePassed,
      origin: p2Proposal?.origin,
      base: p2Proposal?.baselineScore,
      eval: p2Proposal?.evalScore,
      candidateSys: p2EvalSys.includes("P2_EVAL_GOOD"),
    }),
  );

  const p2Approve = await http(baseUrl, `/api/evals/proposals/${p2Proposal?.id}/approve`, { method: "POST" });
  const p2PromptFile = await readFile(path.join(agentHome, "scenarios", "p2-demo", "prompts", "p2-style.md"), "utf8").catch(() => "");
  check(
    "approved diagnosis-derived proposal promotes the candidate prompt snippet into the scenario prompts dir",
    p2Approve.status === 200 &&
      p2Approve.json?.status === "promoted" &&
      String(p2Approve.json?.promotedPath ?? "").endsWith("scenarios/p2-demo/prompts/p2-style.md") &&
      p2PromptFile.includes("P2_EVAL_GOOD"),
    JSON.stringify({ approve: p2Approve.status, status: p2Approve.json?.status, path: p2Approve.json?.promotedPath }),
  );

  // ======================================================================
  // Evals Phase 3: GEPA evolution (Pareto, merge, regression guard, budget cap, materialize → approve → promote)
  // ======================================================================
  const p3Scenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "p3-demo",
      name: "Phase 3 演化场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      skills: [],
      systemPrompt: "P3_RULE",
    },
  });
  const p3Suite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: {
      id: "p3-evo-suite",
      name: "P3 GEPA 任务集",
      scenarioId: "p3-demo",
      tasks: [
        { id: "target", prompt: "P3_EVAL_QUESTION 修复", split: "target", checks: [{ type: "contains", value: "P3-GOOD" }] },
        { id: "reg", prompt: "P3_REG_QUESTION 守旧", split: "regression", checks: [{ type: "contains", value: "P3-REG-OK" }] },
        { id: "hold", prompt: "P3_HOLD_QUESTION 留出", split: "holdout", checks: [{ type: "contains", value: "P3-HOLD-OK" }] },
        { id: "mcp-blocked", prompt: "P3_MCP_QUESTION 工具问题", rootCause: "mcp", checks: [{ type: "contains", value: "P3-MCP-OK" }] },
      ],
    },
  });
  const p3BadEvo = await http(baseUrl, "/api/evals/evolutions", { method: "POST", body: { suiteId: "p3-evo-suite" } });
  const p3Start = await http(baseUrl, "/api/evals/evolutions", {
    method: "POST",
    body: {
      suiteId: "p3-evo-suite",
      seeds: [{ kind: "prompt", target: "scenario_prompt", name: "p3-seed", content: "P3_EVAL_GOOD seed prompt" }],
      budget: { maxGenerations: 5, maxEvalRuns: 4, maxReflectionCalls: 10 },
    },
  });
  const p3EvoId = p3Start.json?.evolution?.id;
  let p3Evo = p3Start.json?.evolution;
  const p3Deadline = Date.now() + 20000;
  while (p3Evo && !["completed", "failed", "cancelled"].includes(p3Evo.status) && Date.now() < p3Deadline) {
    await sleep(100);
    const r = await http(baseUrl, `/api/evals/evolutions/${p3EvoId}`);
    if (r.status === 200) p3Evo = r.json;
  }
  const p3Seed = p3Evo?.candidates?.find((c) => c.origin === "seed");
  const p3Child = p3Evo?.candidates?.find((c) => c.origin === "reflection");
  const p3Merge = p3Evo?.candidates?.find((c) => c.origin === "merge");
  const p3List = await http(baseUrl, "/api/evals/evolutions");
  const p3Missing = await http(baseUrl, "/api/evals/evolutions/evo_missing");
  check(
    "GEPA evolution runs as an async job with Pareto frontier, mutation + merge lineage, regression guard and a hard eval-run budget",
    p3Scenario.status === 200 &&
      p3Suite.status === 200 &&
      p3BadEvo.status === 400 &&
      p3BadEvo.json?.code === "INVALID_COMMAND" &&
      p3Start.status === 200 &&
      p3Start.json?.job?.kind === "evolution_run" &&
      p3Start.json?.evolution?.jobId === p3Start.json?.job?.id &&
      p3Evo?.status === "completed" &&
      p3Evo?.stopReason === "eval_budget" &&
      p3Evo?.generation === 2 &&
      p3Evo?.candidates?.length === 3 &&
      p3Evo?.cost?.evalRuns === 4 &&
      p3Evo?.cost?.reflectionCalls === 2 &&
      typeof p3Evo?.cost?.wallClockMs === "number" &&
      Array.isArray(p3Evo?.events) &&
      p3Evo.events.some((event) => event.phase === "evaluation" && event.taskId === "target") &&
      p3Evo.events.some((event) => event.phase === "finalizing" && event.message.includes("演化完成")) &&
      p3Evo?.baselineRunId &&
      p3Seed?.generation === 0 &&
      p3Seed?.feasible === true &&
      p3Seed?.perTask?.target === 1 &&
      p3Seed?.perTask?.reg === 1 &&
      p3Seed?.perTask?.hold === 1 &&
      p3Seed?.perTask?.["mcp-blocked"] === 0 &&
      p3Seed?.editableScore === 1 &&
      p3Child?.generation === 1 &&
      p3Child?.feasible === true &&
      p3Child?.parents?.length === 1 &&
      p3Child?.parents?.[0] === p3Seed?.id &&
      p3Merge?.generation === 2 &&
      p3Merge?.feasible === false &&
      p3Merge?.parents?.length === 2 &&
      p3Merge?.perTask?.reg === 0 &&
      String(p3Merge?.eliminatedBy ?? "").includes("reg") &&
      p3Evo?.frontier?.length === 2 &&
      p3Evo.frontier.includes(p3Seed?.id) &&
      p3Evo.frontier.includes(p3Child?.id) &&
      !p3Evo.frontier.includes(p3Merge?.id) &&
      p3Evo.frontier.includes(p3Evo?.bestCandidateId) &&
      p3List.status === 200 &&
      p3List.json?.some((e) => e.id === p3EvoId) &&
      p3Missing.status === 404,
    JSON.stringify({
      start: p3Start.status,
      bad: p3BadEvo.status,
      evo: { status: p3Evo?.status, stop: p3Evo?.stopReason, gen: p3Evo?.generation, candidates: p3Evo?.candidates?.length, cost: p3Evo?.cost, frontier: p3Evo?.frontier?.length },
      seed: p3Seed && { feasible: p3Seed.feasible, perTask: p3Seed.perTask, editable: p3Seed.editableScore },
      child: p3Child && { feasible: p3Child.feasible, parents: p3Child.parents },
      merge: p3Merge && { feasible: p3Merge.feasible, parents: p3Merge.parents, eliminatedBy: p3Merge.eliminatedBy },
    }),
  );

  const p3SeedRunRes = p3Seed?.runId ? await http(baseUrl, `/api/evals/runs/${p3Seed.runId}`) : { status: 0, json: null };
  const p3BaselineRunRes = p3Evo?.baselineRunId
    ? await http(baseUrl, `/api/evals/runs/${p3Evo.baselineRunId}`)
    : { status: 0, json: null };
  check(
    "evolution candidate runs are linked to the evolution/candidate and scored with MCP root-cause tasks excluded from editable score",
    p3SeedRunRes.status === 200 &&
      p3SeedRunRes.json?.evolutionRunId === p3EvoId &&
      p3SeedRunRes.json?.candidateId === p3Seed?.id &&
      p3SeedRunRes.json?.status === "completed" &&
      p3SeedRunRes.json?.score === 0.75 &&
      p3SeedRunRes.json?.editableScore === 1 &&
      p3SeedRunRes.json?.blockedByMcp?.includes("mcp-blocked") &&
      p3BaselineRunRes.status === 200 &&
      p3BaselineRunRes.json?.evolutionRunId === p3EvoId &&
      p3BaselineRunRes.json?.score === 0.5 &&
      p3BaselineRunRes.json?.editableScore === 0.6667,
    JSON.stringify({ seedRun: { http: p3SeedRunRes.status, score: p3SeedRunRes.json?.score, editable: p3SeedRunRes.json?.editableScore, blocked: p3SeedRunRes.json?.blockedByMcp }, base: { score: p3BaselineRunRes.json?.score, editable: p3BaselineRunRes.json?.editableScore } }),
  );

  const p3MergeMaterialize = await http(
    baseUrl,
    `/api/evals/evolutions/${p3EvoId}/candidates/${p3Merge?.id}/proposal`,
    { method: "POST" },
  );
  const p3Materialize = await http(
    baseUrl,
    `/api/evals/evolutions/${p3EvoId}/candidates/${p3Child?.id}/proposal`,
    { method: "POST" },
  );
  const p3Proposal = p3Materialize.json;
  const p3EvoAfterMaterialize = await http(baseUrl, `/api/evals/evolutions/${p3EvoId}`);
  check(
    "materialize route turns only a feasible evolution candidate into a passed proposal draft linked to the evolution lineage",
    p3MergeMaterialize.status === 409 &&
      p3MergeMaterialize.json?.code === "INVALID_STATE" &&
      p3Materialize.status === 200 &&
      p3Proposal?.status === "passed" &&
      p3Proposal?.gatePassed === true &&
      p3Proposal?.kind === "prompt" &&
      p3Proposal?.target === "scenario_prompt" &&
      p3Proposal?.name === "p3-child-1" &&
      String(p3Proposal?.content ?? "").includes("P3_EVAL_GOOD child-1") &&
      p3Proposal?.origin?.evolutionRunId === p3EvoId &&
      p3Proposal?.origin?.candidateId === p3Child?.id &&
      p3Proposal?.baselineRunId === p3Evo?.baselineRunId &&
      p3Proposal?.evalRunId === p3Child?.runId &&
      p3Proposal?.baselineScore === 0.5 &&
      p3Proposal?.evalScore === 0.75 &&
      p3EvoAfterMaterialize.json?.candidates?.find((c) => c.id === p3Child?.id)?.proposalId === p3Proposal?.id,
    JSON.stringify({ merge: p3MergeMaterialize.status, materialize: p3Materialize.status, proposal: p3Proposal && { id: p3Proposal.id, status: p3Proposal.status, origin: p3Proposal.origin, base: p3Proposal.baselineScore, eval: p3Proposal.evalScore } }),
  );

  const p3Approve = await http(baseUrl, `/api/evals/proposals/${p3Proposal?.id}/approve`, { method: "POST" });
  const p3PromptFile = await readFile(path.join(agentHome, "scenarios", "p3-demo", "prompts", "p3-child-1.md"), "utf8").catch(() => "");
  const p3SessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "p3-demo" } });
  const p3SessionId = p3SessionRes.json?.id;
  const wsP3 = await openWs(wsUrl);
  const p3Snap0 = await http(baseUrl, `/api/sessions/${p3SessionId}`);
  await wsP3.request("session.subscribe", { sessionId: p3SessionId, afterSeq: p3Snap0.json?.lastSeq });
  const p3RunStart = wsP3.nextSeq();
  await wsP3.request("session.command", { sessionId: p3SessionId, command: { type: "prompt", text: "P3_EVAL_QUESTION 验证晋升" } });
  await wsP3.waitEvent((e) => e.type === "run.completed", { from: p3RunStart });
  const p3Reply = wsP3.events
    .slice(p3RunStart)
    .filter((e) => e.type === "message.completed")
    .map((e) => e.payload.blocks.filter((b) => b.type === "text").map((b) => b.text).join(""))
    .join("\n");
  wsP3.close();
  check(
    "approved evolution-derived proposal promotes the candidate into the scenario prompts dir and takes effect in new sessions",
    p3Approve.status === 200 &&
      p3Approve.json?.status === "promoted" &&
      String(p3Approve.json?.promotedPath ?? "").endsWith("scenarios/p3-demo/prompts/p3-child-1.md") &&
      p3PromptFile.includes("P3_EVAL_GOOD child-1") &&
      p3SessionRes.status === 200 &&
      p3Reply.includes("P3-GOOD: prompt applied") &&
      requestSystemText(llm.requests.at(-1)).includes("P3_RULE") &&
      requestSystemText(llm.requests.at(-1)).includes("P3_EVAL_GOOD child-1"),
    JSON.stringify({ approve: p3Approve.status, status: p3Approve.json?.status, path: p3Approve.json?.promotedPath, reply: p3Reply.slice(-120) }),
  );

  // ---------- static web ----------
  const index = await http(baseUrl, "/");
  check("built Web UI is served by the same process", index.status === 200 && index.text.includes('<div id="root">'), `status=${index.status}`);
  const spa = await http(baseUrl, `/sessions/${sessionId}`);
  check("SPA fallback serves index.html for client routes", spa.status === 200 && spa.text.includes('<div id="root">'));
  const replaySpa = await http(baseUrl, `/replay/${sessionId}`);
  check("SPA fallback serves index.html for replay routes", replaySpa.status === 200 && replaySpa.text.includes('<div id="root">'));
  const memorySpa = await http(baseUrl, "/memory");
  check("SPA fallback serves index.html for /memory", memorySpa.status === 200 && memorySpa.text.includes('<div id="root">'));
  const evalsSpa = await http(baseUrl, "/evals");
  check("SPA fallback serves index.html for /evals", evalsSpa.status === 200 && evalsSpa.text.includes('<div id="root">'));
  const scenariosSpa = await http(baseUrl, "/settings/scenarios");
  check("SPA fallback serves index.html for /settings/scenarios", scenariosSpa.status === 200 && scenariosSpa.text.includes('<div id="root">'));
  const modelsSpa = await http(baseUrl, "/settings/models");
  check("SPA fallback serves index.html for /settings/models", modelsSpa.status === 200 && modelsSpa.text.includes('<div id="root">'));
  const apiServerSpa = await http(baseUrl, "/settings/api-server");
  check("SPA fallback serves index.html for /settings/api-server", apiServerSpa.status === 200 && apiServerSpa.text.includes('<div id="root">'));
  const notFound = await http(baseUrl, "/api/does-not-exist");
  check("unknown API returns JSON 404", notFound.status === 404 && notFound.json?.code === "NOT_FOUND", notFound.text);


  // ---------- D01 feedback on completed replies + closed-scenario manual-only persistence ----------
  const fbScenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "feedback-e2e",
      name: "反馈闭环场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      skills: [],
      systemPrompt: "FEEDBACK_RULE",
    },
  });
  const fbSessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "feedback-e2e" } });
  const fbSessionId = fbSessionRes.json?.id;
  let fbCompleted = null;
  if (fbSessionId) {
    const wsFb = await openWs(wsUrl);
    await wsFb.request("session.subscribe", { sessionId: fbSessionId, afterSeq: 0 });
    const fbStart = wsFb.nextSeq();
    await wsFb.request("session.command", { sessionId: fbSessionId, command: { type: "prompt", text: "不对，请重新回答反馈问题" } });
    fbCompleted = await wsFb.waitEvent((e) => e.type === "run.completed", { from: fbStart });
    wsFb.close();
  }
  const fbSnapshot = fbSessionId ? await http(baseUrl, `/api/sessions/${fbSessionId}`) : { status: 0, json: null };
  const fbReplies = (fbSnapshot.json?.entries ?? []).filter(
    (entry) => entry.author === "assistant" && (entry.blocks ?? []).some((b) => b.type === "text" && b.text.trim()),
  );
  const fbReply = fbReplies[fbReplies.length - 1];
  const fbBase = "/api/evals/feedback";
  const fbEmpty = fbSessionId ? await http(baseUrl, `${fbBase}?sessionId=${encodeURIComponent(fbSessionId)}`) : { status: 0, json: null };
  const fbPut1Body = {
    requestId: "e2e-fb-1",
    sessionId: fbSessionId,
    expectedRevision: 0,
    rating: "useful",
  };
  const fbUseful = fbReply ? await http(baseUrl, `${fbBase}/${encodeURIComponent(fbReply.id)}`, { method: "PUT", body: fbPut1Body }) : { status: 0, json: null };
  const fbUsefulReplay = fbReply ? await http(baseUrl, `${fbBase}/${encodeURIComponent(fbReply.id)}`, { method: "PUT", body: fbPut1Body }) : { status: 0, json: null };
  const fbRequestConflict = fbReply
    ? await http(baseUrl, `${fbBase}/${encodeURIComponent(fbReply.id)}`, { method: "PUT", body: { ...fbPut1Body, rating: "unsolved", reasonCode: "other" } })
    : { status: 0, json: null };
  const fbStaleRevision = fbReply
    ? await http(baseUrl, `${fbBase}/${encodeURIComponent(fbReply.id)}`, { method: "PUT", body: { ...fbPut1Body, requestId: "e2e-fb-stale" } })
    : { status: 0, json: null };
  const fbUnsolved = fbReply
    ? await http(baseUrl, `${fbBase}/${encodeURIComponent(fbReply.id)}`, {
        method: "PUT",
        body: {
          requestId: "e2e-fb-2",
          sessionId: fbSessionId,
          expectedRevision: 1,
          rating: "unsolved",
          reasonCode: "missing_evidence",
          note: "E2E 备注不进入导出正文",
        },
      })
    : { status: 0, json: null };
  const fbSessionView = fbSessionId ? await http(baseUrl, `${fbBase}?sessionId=${encodeURIComponent(fbSessionId)}`) : { status: 0, json: null };
  const fbExport = await http(baseUrl, `${fbBase}/export`);
  const fbClear = fbReply
    ? await http(baseUrl, `${fbBase}/${encodeURIComponent(fbReply.id)}`, {
        method: "PUT",
        body: { requestId: "e2e-fb-3", sessionId: fbSessionId, expectedRevision: 2, rating: "clear" },
      })
    : { status: 0, json: null };
  const fbAfterClear = fbSessionId ? await http(baseUrl, `${fbBase}?sessionId=${encodeURIComponent(fbSessionId)}`) : { status: 0, json: null };
  const fbCycles = await http(baseUrl, "/api/evals/cycles");
  const fbScenarioCycles = (Array.isArray(fbCycles.json) ? fbCycles.json : []).filter((cycle) => cycle.scenarioId === "feedback-e2e");
  const fbExportRaw = JSON.stringify(fbExport.json ?? {});
  check(
    "D01 feedback: completed reply carries stable runId, vote/change/withdraw is idempotent with revision conflicts, stats/export stay grouped and closed scenario records no auto cycle",
    fbScenario.status === 200 &&
      fbSessionRes.status === 200 &&
      typeof fbCompleted?.payload?.replyEntryId === "string" &&
      fbCompleted?.payload?.runId === "run_1" &&
      fbReply?.id === fbCompleted.payload.replyEntryId &&
      fbReply?.runId === "run_1" &&
      fbEmpty.status === 200 && fbEmpty.json?.items?.length === 0 &&
      fbUseful.status === 200 && fbUseful.json?.revision === 1 &&
      fbUseful.json?.scenarioId === "feedback-e2e" && fbUseful.json?.runId === "run_1" &&
      JSON.stringify(fbUsefulReplay.json) === JSON.stringify(fbUseful.json) &&
      fbRequestConflict.status === 409 && fbRequestConflict.json?.code === "INVALID_STATE" &&
      (fbRequestConflict.json?.message ?? "").includes("requestId") &&
      fbStaleRevision.status === 409 && (fbStaleRevision.json?.message ?? "").includes("修订冲突") &&
      fbUnsolved.status === 200 && fbUnsolved.json?.revision === 2 &&
      fbUnsolved.json?.reasonCode === "missing_evidence" &&
      fbUnsolved.json?.note === "E2E 备注不进入导出正文" &&
      fbSessionView.status === 200 &&
      JSON.stringify(fbSessionView.json?.stats) === JSON.stringify({ useful: 0, unsolved: 1, pending: 1, total: 1, unavailable: 0 }) &&
      fbSessionView.json?.items?.length === 1 &&
      fbExport.status === 200 && fbExport.json?.totals?.total >= 1 &&
      !fbExportRaw.includes("E2E 备注不进入导出正文") &&
      !fbExportRaw.includes(fbSessionId) &&
      !fbExportRaw.includes(fbReply?.id ?? "never") &&
      !fbExportRaw.includes("MOCK-REPLY") &&
      fbClear.status === 200 && fbClear.json?.rating === null && fbClear.json?.revision === 3 &&
      fbClear.json?.note === undefined && fbClear.json?.reasonCode === undefined &&
      fbAfterClear.status === 200 &&
      fbAfterClear.json?.stats?.useful === 0 && fbAfterClear.json?.stats?.total === 0 && fbAfterClear.json?.stats?.pending === 0 &&
      fbScenarioCycles.length === 0,
    JSON.stringify({
      scenario: fbScenario.status,
      reply: { id: fbReply?.id, runId: fbReply?.runId, completed: fbCompleted?.payload },
      useful: [fbUseful.status, fbUseful.json?.revision],
      replay: fbUsefulReplay.status,
      conflict: [fbRequestConflict.status, fbRequestConflict.json?.code],
      stale: fbStaleRevision.status,
      unsolved: [fbUnsolved.status, fbUnsolved.json?.revision],
      stats: fbSessionView.json?.stats,
      export: fbExport.status,
      clear: [fbClear.status, fbClear.json?.rating, fbClear.json?.revision],
      afterClear: fbAfterClear.json?.stats,
      cycles: fbScenarioCycles.length,
    }),
  );

  // ---------- D02/D03 discovery: live corrections under observe policy -> signals + issue, no auto cycle ----------
  const d02Scenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "discovery-e2e",
      name: "发现闭环场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      skills: [],
      policy: { mode: "observe", allowedSources: ["web", "api"], maxStartsPerUtcDay: 3 },
      systemPrompt: "DISCOVERY_RULE",
    },
  });
  const d02Run = async (text) => {
    const created = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "discovery-e2e" } });
    const sid = created.json?.id;
    let completed = null;
    if (sid) {
      const wsD02 = await openWs(wsUrl);
      await wsD02.request("session.subscribe", { sessionId: sid, afterSeq: 0 });
      const start = wsD02.nextSeq();
      await wsD02.request("session.command", { sessionId: sid, command: { type: "prompt", text } });
      completed = await wsD02.waitEvent((e) => e.type === "run.completed", { from: start });
      wsD02.close();
    }
    return { sid, completed };
  };
  const d02First = await d02Run("不对，订单 A-1 状态错了");
  const d02Second = await d02Run("不对，订单 A-1 金额不对");
  const d02CyclesRes = await http(baseUrl, "/api/evals/cycles");
  const d02ScenarioCycles = (Array.isArray(d02CyclesRes.json) ? d02CyclesRes.json : []).filter(
    (cycle) => cycle.scenarioId === "discovery-e2e",
  );
  const d02CycleDetail = d02ScenarioCycles[0]?.id
    ? await http(baseUrl, `/api/evals/cycles/${d02ScenarioCycles[0].id}`)
    : { status: 0, json: null };
  const d02Root = path.join(agentHome, "evals", "discovery");
  const d02Signals = [];
  const d02Issues = [];
  const d02Intents = [];
  const d02Links = [];
  const d02Raw = [];
  for (const [sub, target] of [
    ["signals", d02Signals],
    ["issues", d02Issues],
    ["intents", d02Intents],
  ]) {
    const dir = path.join(d02Root, sub);
    for (const name of (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".json"))) {
      const raw = await readFile(path.join(dir, name), "utf8");
      d02Raw.push(raw);
      target.push(JSON.parse(raw));
    }
  }
  const d02LinksRoot = path.join(d02Root, "links");
  for (const issueDir of await readdir(d02LinksRoot).catch(() => [])) {
    const dir = path.join(d02LinksRoot, issueDir);
    for (const name of (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".json"))) {
      const raw = await readFile(path.join(dir, name), "utf8");
      d02Raw.push(raw);
      d02Links.push(JSON.parse(raw));
    }
  }
  const d02RawAll = d02Raw.join("\n");
  check(
    "D02 discovery under D03 observe policy: two independent live corrections create two deterministic signals and one issue without auto cycle or raw correction copies",
    d02Scenario.status === 200 &&
      d02Scenario.json?.policy?.mode === "observe" &&
      d02First.completed?.payload?.stopReason === "completed" &&
      d02Second.completed?.payload?.stopReason === "completed" &&
      d02Signals.length === 2 &&
      d02Signals.every((s) => s.kind === "correction" && s.scenarioId === "discovery-e2e" && s.objectKey === "A-1" && s.entryId) &&
      d02Signals[0].id !== d02Signals[1].id &&
      d02Issues.length === 1 &&
      d02Issues[0].status === "open" &&
      d02Issues[0].uniqueRuns === 2 &&
      d02Issues[0].sourceRefs?.length === 2 &&
      d02Issues[0].primarySource?.sessionId === d02First.sid &&
      d02Links.length === 0 &&
      d02Intents.length === 0 &&
      d02ScenarioCycles.length === 0 &&
      d02CycleDetail.status === 0 &&
      !d02RawAll.includes("状态错了") &&
      !d02RawAll.includes("金额不对"),
    JSON.stringify({
      scenario: d02Scenario.status,
      first: [d02First.sid, d02First.completed?.payload?.stopReason],
      second: [d02Second.sid, d02Second.completed?.payload?.stopReason],
      signals: d02Signals.length,
      issues: d02Issues.length,
      issue: d02Issues[0] ? { status: d02Issues[0].status, uniqueRuns: d02Issues[0].uniqueRuns } : null,
      links: d02Links.length,
      intents: d02Intents.length,
      cycles: d02ScenarioCycles.length,
    }),
  );

  // ---------- D04 issue inbox HTTP: list -> detail -> accept draft (idempotent replay) ----------
  const d04Issue = d02Issues[0];
  const d04List = await http(baseUrl, "/api/evals/issues?scenarioId=discovery-e2e&status=open");
  const d04Item = (d04List.json?.items ?? []).find((item) => item.id === d04Issue.id);
  const d04Detail = await http(baseUrl, `/api/evals/issues/${encodeURIComponent(d04Issue.id)}`);
  const d04AcceptBody = {
    requestId: "e2e-d04-accept",
    expectedRevision: d04Item?.revision ?? d04Issue.revision,
  };
  const d04Accept = await http(baseUrl, `/api/evals/issues/${encodeURIComponent(d04Issue.id)}/accept`, {
    method: "POST",
    body: d04AcceptBody,
  });
  const d04Replay = await http(baseUrl, `/api/evals/issues/${encodeURIComponent(d04Issue.id)}/accept`, {
    method: "POST",
    body: d04AcceptBody,
  });
  const d04After = await http(baseUrl, `/api/evals/issues/${encodeURIComponent(d04Issue.id)}`);
  check(
    "D04 issue inbox: list/detail expose sanitized evidence links, manual accept creates a draft cycle once and replays idempotently",
    d04List.status === 200 &&
      Boolean(d04Item) &&
      d04Item.evidenceAvailable === true &&
      d04Detail.status === 200 &&
      d04Detail.json?.evidenceAvailable === true &&
      d04Detail.json?.signals?.length === 2 &&
      d04Detail.json?.issue?.status === "open" &&
      JSON.stringify(d04Detail.json).indexOf("状态错了") === -1 &&
      JSON.stringify(d04Detail.json).indexOf("金额不对") === -1 &&
      d04Accept.status === 200 &&
      d04Accept.json?.created === true &&
      d04Accept.json?.cycle?.status === "draft" &&
      d04Accept.json?.link?.trigger === "manual" &&
      d04Accept.json?.issue?.status === "linked" &&
      d04Replay.status === 200 &&
      JSON.stringify(d04Replay.json) === JSON.stringify(d04Accept.json) &&
      d04After.status === 200 &&
      d04After.json?.issue?.status === "linked" &&
      d04After.json?.cycle?.id === d04Accept.json?.cycle?.id &&
      d04After.json?.links?.length === 1,
    JSON.stringify({
      list: [d04List.status, d04List.json?.items?.length],
      detail: [d04Detail.status, d04Detail.json?.evidenceAvailable, d04Detail.json?.signals?.length],
      accept: [d04Accept.status, d04Accept.json?.created, d04Accept.json?.cycle?.status, d04Accept.json?.link?.trigger],
      replay: [d04Replay.status, d04Replay.json?.cycle?.id === d04Accept.json?.cycle?.id],
      after: [d04After.json?.issue?.status, d04After.json?.links?.length],
    }),
  );

  // ---------- D03 scenario policy HTTP CRUD + emergency stop ----------
  const d03Create = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "policy-e2e",
      name: "策略场景",
      model: "mockllm/mock-1",
      policy: { mode: "observe", allowedSources: ["web"], maxStartsPerUtcDay: 1, retentionDays: 14 },
    },
  });
  const d03Policy0 = d03Create.json?.policy;
  const d03Rename = await http(baseUrl, "/api/scenarios/policy-e2e", {
    method: "PUT",
    body: { id: "policy-e2e", name: "策略场景改名", model: "mockllm/mock-1" },
  });
  await sleep(5);
  const d03Upgrade = await http(baseUrl, "/api/scenarios/policy-e2e", {
    method: "PUT",
    body: {
      id: "policy-e2e",
      name: "策略场景改名",
      model: "mockllm/mock-1",
      policy: { mode: "assist", allowedSources: ["web"], maxStartsPerUtcDay: 0, retentionDays: 14 },
    },
  });
  const d03Stop = await http(baseUrl, "/api/evals/automation/stop-all", {
    method: "POST",
    body: { scenarioId: "policy-e2e", requestId: "e2e-d03-stop" },
  });
  const d03StopMissing = await http(baseUrl, "/api/evals/automation/stop-all", {
    method: "POST",
    body: { scenarioId: "missing-policy" },
  });
  check(
    "D03 scenario policy: create/rename preserve revision+enabledAt, upgrade bumps revision and resets enabledAt, emergency stop route works and rejects unknown scenarios",
    d03Create.status === 200 &&
      d03Policy0?.schemaVersion === 1 &&
      d03Policy0?.mode === "observe" &&
      d03Policy0?.policyRevision === 1 &&
      typeof d03Policy0?.enabledAt === "number" &&
      d03Policy0?.allowedSources?.length === 1 &&
      d03Policy0.allowedSources[0] === "web" &&
      d03Policy0?.maxStartsPerUtcDay === 1 &&
      d03Policy0?.retentionDays === 14 &&
      d03Rename.status === 200 &&
      d03Rename.json?.name === "策略场景改名" &&
      d03Rename.json?.policy?.schemaVersion === 1 &&
      d03Rename.json?.policy?.mode === "observe" &&
      d03Rename.json?.policy?.policyRevision === d03Policy0?.policyRevision &&
      d03Rename.json?.policy?.enabledAt === d03Policy0?.enabledAt &&
      JSON.stringify(d03Rename.json?.policy?.allowedSources) === JSON.stringify(d03Policy0?.allowedSources) &&
      d03Rename.json?.policy?.maxStartsPerUtcDay === d03Policy0?.maxStartsPerUtcDay &&
      d03Rename.json?.policy?.retentionDays === d03Policy0?.retentionDays &&
      d03Rename.json?.policy?.dailyBudget?.maxAttempts === d03Policy0?.dailyBudget?.maxAttempts &&
      d03Rename.json?.policy?.perAttemptBudget?.maxModelRequests === d03Policy0?.perAttemptBudget?.maxModelRequests &&
      d03Upgrade.status === 200 &&
      d03Upgrade.json?.policy?.mode === "assist" &&
      d03Upgrade.json?.policy?.policyRevision === 2 &&
      typeof d03Upgrade.json?.policy?.enabledAt === "number" &&
      d03Upgrade.json.policy.enabledAt !== d03Policy0.enabledAt &&
      d03Upgrade.json?.policy?.maxStartsPerUtcDay === 0 &&
      d03Stop.status === 200 && d03Stop.json?.total === 0 && Array.isArray(d03Stop.json?.failed) && d03Stop.json.failed.length === 0 &&
      d03StopMissing.status === 404,
    JSON.stringify({
      create: [d03Create.status, d03Policy0?.mode, d03Policy0?.policyRevision, d03Policy0?.allowedSources, d03Policy0?.retentionDays],
      rename: [d03Rename.status, d03Rename.json?.policy?.policyRevision],
      upgrade: [d03Upgrade.status, d03Upgrade.json?.policy?.mode, d03Upgrade.json?.policy?.policyRevision, d03Upgrade.json?.policy?.maxStartsPerUtcDay],
      stop: [d03Stop.status, d03Stop.json?.total, d03StopMissing.status],
    }),
  );

  // ---------- V01/V02/V03 release history, diff, rollback preview/confirm, idempotent replay ----------
  const v04Create = await http(baseUrl, "/api/scenarios/policy-e2e/prompts", {
    method: "POST",
    body: { name: "e2e-prompt", content: "V1" },
  });
  const v04Edit = await http(baseUrl, "/api/scenarios/policy-e2e/prompts/e2e-prompt", {
    method: "PUT",
    body: { content: "V2" },
  });
  const v04Releases = await http(baseUrl, "/api/evals/releases?scenarioId=policy-e2e&target=scenario_prompt");
  const v04EditRelease = (v04Releases.json?.items ?? []).find((item) => item.action === "manual_edit");
  const v04CreateRelease = (v04Releases.json?.items ?? []).find((item) => item.action === "create");
  const v04Diff = v04EditRelease && v04CreateRelease
    ? await http(baseUrl, `/api/evals/releases/${encodeURIComponent(v04EditRelease.id)}/diff?against=${encodeURIComponent(v04CreateRelease.id)}`)
    : { status: 0, json: null };
  const v04Preview = v04EditRelease
    ? await http(baseUrl, `/api/evals/releases/${encodeURIComponent(v04EditRelease.id)}/rollback-preview`, { method: "POST" })
    : { status: 0, json: null };
  const v04RollbackBody = {
    requestId: "e2e-v04-rollback",
    expectedHeadRevisionId: v04Preview.json?.currentRevisionId ?? "rev_missing",
    confirmationToken: v04Preview.json?.confirmationToken ?? "missing",
  };
  const v04Rollback = v04EditRelease
    ? await http(baseUrl, `/api/evals/releases/${encodeURIComponent(v04EditRelease.id)}/rollback`, {
        method: "POST",
        body: v04RollbackBody,
      })
    : { status: 0, json: null };
  const v04Replay = v04EditRelease
    ? await http(baseUrl, `/api/evals/releases/${encodeURIComponent(v04EditRelease.id)}/rollback`, {
        method: "POST",
        body: v04RollbackBody,
      })
    : { status: 0, json: null };
  const v04PostCheck = v04EditRelease
    ? await http(baseUrl, `/api/evals/releases/${encodeURIComponent(v04EditRelease.id)}/post-check`, {
        method: "POST",
        body: {},
      })
    : { status: 0, json: null };
  const v04Versions = await http(baseUrl, "/api/evals/versions?scenarioId=policy-e2e&target=scenario_prompt");
  const v04Stats = await http(baseUrl, "/api/evals/versions/stats?scenarioId=policy-e2e");
  check(
    "V01-V03 versions: manual edits create releases, diff/rollback preview restores direct previous state, replay is idempotent, post-check defaults to waiting_manual",
    v04Create.status === 201 &&
      v04Edit.status === 200 &&
      Boolean(v04EditRelease) &&
      Boolean(v04CreateRelease) &&
      v04Diff.status === 200 &&
      v04Diff.json?.comparable === true &&
      v04Diff.json?.changes?.some((change) => change.path === "content" && change.before === "V1" && change.after === "V2") &&
      v04Preview.status === 200 &&
      v04Preview.json?.recoverable === true &&
      v04Rollback.status === 200 &&
      v04Rollback.json?.release?.action === "rollback" &&
      v04Rollback.json?.release?.revertsReleaseId === v04EditRelease?.id &&
      v04Rollback.json?.release?.postChecks?.[0]?.status === "waiting_manual" &&
      v04Replay.status === 200 &&
      v04Replay.json?.release?.id === v04Rollback.json?.release?.id &&
      v04PostCheck.status === 202 &&
      v04PostCheck.json?.status === "waiting_manual" &&
      v04PostCheck.json?.comparison === "incomparable" &&
      v04Versions.status === 200 &&
      v04Versions.json?.some((rev) => rev.isHead && rev.source.kind === "rollback") &&
      v04Stats.status === 200 &&
      v04Stats.json?.collectionCoverage?.display === "无样本",
    JSON.stringify({
      create: v04Create.status,
      edit: v04Edit.status,
      releases: v04Releases.json?.items?.length,
      diff: [v04Diff.status, v04Diff.json?.comparable, v04Diff.json?.changes?.length],
      preview: [v04Preview.status, v04Preview.json?.recoverable],
      rollback: [v04Rollback.status, v04Rollback.json?.release?.action, v04Rollback.json?.release?.postChecks?.[0]?.status],
      replay: [v04Replay.status, v04Replay.json?.release?.id === v04Rollback.json?.release?.id],
      postCheck: [v04PostCheck.status, v04PostCheck.json?.status],
      versions: v04Versions.json?.length,
      stats: v04Stats.json?.collectionCoverage?.display,
    }),
  );

  // ---------- AGENT_TOKEN auth ----------
  const staleRunPath = path.join(agentHome, "api", "runs", "run_stale000001.json");
  await mkdir(path.dirname(staleRunPath), { recursive: true });
  await writeFile(
    staleRunPath,
    JSON.stringify({
      id: "run_stale000001",
      object: "run",
      status: "in_progress",
      created_at: 1700000000,
      started_at: 1700000000,
      completed_at: null,
      failed_at: null,
      cancelled_at: null,
      conversation_id: "s_stale_conversation",
      model: "mockllm/mock-1",
      input: "stale run",
      output: null,
      usage: null,
      error: null,
      permission_mode: "deny_ask",
      tool_calls: [],
    }),
  );
  // ---------- input queue: followUp queue + steer promotion (R-03) ----------
  const queueSessionId = (await http(baseUrl, "/api/sessions", { method: "POST", body: {} })).json.id;
  const wsQueue = await openWs(wsUrl);
  await wsQueue.request("session.subscribe", { sessionId: queueSessionId, afterSeq: 0 });
  let qStart = wsQueue.nextSeq();
  await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "prompt", text: "CALL_BASH please" } });
  const qPerm = await wsQueue.waitEvent((e) => e.type === "permission.requested", { from: qStart });
  qStart = wsQueue.nextSeq();
  const q1Res = await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "followUp", text: "QUEUED-ONE" } });
  const q2Res = await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "followUp", text: "QUEUED-TWO" } });
  const qSnap1 = await http(baseUrl, `/api/sessions/${queueSessionId}`);
  check(
    "running session accepts followUp into queuedMessages without emitting user.message yet",
    q1Res.ok === true &&
      q2Res.ok === true &&
      qSnap1.json.queuedMessages?.length === 2 &&
      qSnap1.json.queuedMessages.every((q) => q.mode === "followUp") &&
      !wsQueue.events.slice(qStart).some((e) => e.type === "user.message"),
    JSON.stringify(qSnap1.json.queuedMessages),
  );
  const qTwoId = qSnap1.json.queuedMessages[1].id;
  const qPromoteStart = wsQueue.nextSeq();
  const qPromoteRes = await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "queue.steer", id: qTwoId } });
  const qSnap2 = await http(baseUrl, `/api/sessions/${queueSessionId}`);
  check(
    "queue.steer promotes a queued message to steer without delivering before the turn boundary",
    qPromoteRes.ok === true &&
      qSnap2.json.queuedMessages.find((q) => q.id === qTwoId)?.mode === "steer" &&
      qSnap2.json.queuedMessages.some((q) => q.text === "QUEUED-ONE" && q.mode === "followUp") &&
      !wsQueue.events.slice(qPromoteStart).some((e) => e.type === "user.message"),
    JSON.stringify(qSnap2.json.queuedMessages),
  );
  const qAllowStart = wsQueue.nextSeq();
  await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "permission.respond", requestId: qPerm.payload.requestId, decision: "allow" } });
  for (let i = 0; i < 100; i++) {
    const snap = await http(baseUrl, `/api/sessions/${queueSessionId}`);
    if (snap.json.queuedMessages?.length === 0 && snap.json.runStatus === "idle" && wsQueue.events.slice(qAllowStart).filter((e) => e.type === "run.completed").length >= 2) break;
    await sleep(50);
  }
  const qSlice = wsQueue.events.slice(qAllowStart);
  const qUserMsgs = qSlice.filter((e) => e.type === "user.message").map((e) => e.payload.text);
  const qAssistantTexts = qSlice
    .filter((e) => e.type === "message.completed")
    .map((e) => e.payload.blocks.filter((b) => b.type === "text").map((b) => b.text).join(""));
  const qFinalSnap = await http(baseUrl, `/api/sessions/${queueSessionId}`);
  const qUserEntries = qFinalSnap.json.entries.filter((e) => e.author === "user").map((e) => e.blocks.map((b) => b.text ?? "").join(""));
  check(
    "steered message is delivered before the queued follow-up and both persist in delivery order",
    JSON.stringify(qUserMsgs) === JSON.stringify(["QUEUED-TWO", "QUEUED-ONE"]) &&
      qAssistantTexts.some((t) => t.includes("MOCK-REPLY: QUEUED-TWO")) &&
      qAssistantTexts.some((t) => t.includes("MOCK-REPLY: QUEUED-ONE")) &&
      JSON.stringify(qUserEntries.slice(-2)) === JSON.stringify(["QUEUED-TWO", "QUEUED-ONE"]) &&
      qFinalSnap.json.queuedMessages.length === 0 &&
      qFinalSnap.json.runStatus === "idle",
    JSON.stringify({ qUserMsgs, qAssistantTexts, qUserEntries }),
  );
  qStart = wsQueue.nextSeq();
  await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "prompt", text: "CALL_BASH again" } });
  const qPerm2 = await wsQueue.waitEvent((e) => e.type === "permission.requested", { from: qStart });
  await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "followUp", text: "REMOVE-ME" } });
  const qSnap3 = await http(baseUrl, `/api/sessions/${queueSessionId}`);
  const qRemoveRes = await wsQueue.request("session.command", {
    sessionId: queueSessionId,
    command: { type: "queue.remove", id: qSnap3.json.queuedMessages[0].id },
  });
  const qAllowRemoveStart = wsQueue.nextSeq();
  await wsQueue.request("session.command", { sessionId: queueSessionId, command: { type: "permission.respond", requestId: qPerm2.payload.requestId, decision: "allow" } });
  await wsQueue.waitEvent((e) => e.type === "run.completed", { from: qAllowRemoveStart });
  await sleep(100);
  const qSnap4 = await http(baseUrl, `/api/sessions/${queueSessionId}`);
  check(
    "queue.remove drops a queued message before delivery",
    qRemoveRes.ok === true &&
      qSnap4.json.queuedMessages.length === 0 &&
      !wsQueue.events.slice(qStart).some((e) => e.type === "user.message" && e.payload.text === "REMOVE-ME"),
    JSON.stringify(qSnap4.json.queuedMessages),
  );
  wsQueue.close();

  // ---------- explicit improvement cycles (EvalCycle workflow) ----------
  const cycleScenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "cycle-e2e",
      name: "Cycle 冒烟场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      skills: [],
      systemPrompt: "CYCLE_RULE",
    },
  });
  const cycleSessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "cycle-e2e" } });
  const cycleSessionId = cycleSessionRes.json?.id;
  const wsCycle = await openWs(wsUrl);
  const cycleSnap0 = await http(baseUrl, `/api/sessions/${cycleSessionId}`);
  await wsCycle.request("session.subscribe", { sessionId: cycleSessionId, afterSeq: cycleSnap0.json?.lastSeq });
  const cycleStart = wsCycle.nextSeq();
  await wsCycle.request("session.command", { sessionId: cycleSessionId, command: { type: "prompt", text: "P2_EVAL_QUESTION 分析链路" } });
  await wsCycle.waitEvent((e) => e.type === "run.completed", { from: cycleStart });
  wsCycle.close();
  const cycleBaseReply = wsCycle.events
    .slice(cycleStart)
    .filter((e) => e.type === "message.completed")
    .map((e) => e.payload.blocks.filter((b) => b.type === "text").map((b) => b.text).join(""))
    .join("\n");

  // Creating a plain suite must not create a cycle implicitly.
  const orphanSuite = await http(baseUrl, "/api/evals/suites", {
    method: "POST",
    body: {
      id: "cycle-orphan-suite",
      name: "无循环任务集",
      scenarioId: "cycle-e2e",
      tasks: [{ id: "t1", prompt: "P2_EVAL_QUESTION 无循环", checks: [{ type: "contains", value: "P2-GOOD" }] }],
    },
  });
  const cyclesAfterOrphan = await http(baseUrl, "/api/evals/cycles");
  check(
    "creating a suite never creates an improvement cycle implicitly",
    cycleScenario.status === 200 &&
      cycleSessionRes.status === 200 &&
      cycleBaseReply.includes("P2-BASE") &&
      orphanSuite.status === 200 &&
      orphanSuite.json?.cycleId === undefined &&
      cyclesAfterOrphan.status === 200 &&
      Array.isArray(cyclesAfterOrphan.json) &&
      !cyclesAfterOrphan.json.some((c) => c.suiteId === "cycle-orphan-suite"),
    JSON.stringify({ scenario: cycleScenario.status, session: cycleSessionRes.status, reply: cycleBaseReply.slice(-80), cycles: cyclesAfterOrphan.json?.length }),
  );
  const cycleBadScenario = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: { scenarioId: "missing-scenario", sessionId: "s_x" },
  });
  const cycleCreate = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: {
      scenarioId: "cycle-e2e",
      sessionId: cycleSessionId,
      sessionTitle: "Cycle 冒烟会话",
      goal: "让回答以 P2-GOOD 开头",
      title: "Cycle 冒烟循环",
    },
  });
  const cycleId = cycleCreate.json?.id;
  const cycleList = await http(baseUrl, "/api/evals/cycles");
  const cycleGet = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}`) : { status: 0, json: null };
  const cycleMissing = await http(baseUrl, "/api/evals/cycles/cyc_missing000000");
  check(
    "POST /api/evals/cycles creates an explicit cycle with title, goal, source and event; list/get/404 work",
    cycleBadScenario.status === 404 &&
      cycleBadScenario.json?.code === "NOT_FOUND" &&
      cycleCreate.status === 200 &&
      /^cyc_[a-z0-9]{12}$/.test(cycleId ?? "") &&
      cycleCreate.json?.status === "draft" &&
      cycleCreate.json?.title === "Cycle 冒烟循环" &&
      cycleCreate.json?.goal === "让回答以 P2-GOOD 开头" &&
      cycleCreate.json?.scenarioId === "cycle-e2e" &&
      cycleCreate.json?.source?.sessionId === cycleSessionId &&
      cycleCreate.json?.source?.sessionTitle === "Cycle 冒烟会话" &&
      Array.isArray(cycleCreate.json?.events) &&
      cycleCreate.json.events[0]?.kind === "cycle.created" &&
      cycleList.status === 200 &&
      cycleList.json?.some((c) => c.id === cycleId) &&
      cycleGet.status === 200 &&
      cycleGet.json?.id === cycleId &&
      typeof cycleGet.json?.latestActivityAt === "number" &&
      cycleMissing.status === 404 &&
      cycleMissing.json?.code === "NOT_FOUND",
    JSON.stringify({ bad: cycleBadScenario.status, create: cycleCreate.status, id: cycleId, status: cycleCreate.json?.status, missing: cycleMissing.status }),
  );
  const cyclePatch = cycleId
    ? await http(baseUrl, `/api/evals/cycles/${cycleId}`, {
        method: "PATCH",
        body: { title: "Cycle 冒烟循环（更名）", goal: "更新后的改进目标" },
      })
    : { status: 0, json: null };
  const cycleReportEmpty = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/report`) : { status: 0, json: null };
  const cycleReportMissing = await http(baseUrl, "/api/evals/cycles/cyc_missing000000/report");
  check(
    "cycle PATCH renames/goal-updates; report before diagnosis/suite is empty but well-formed",
    cyclePatch.status === 200 &&
      cyclePatch.json?.title === "Cycle 冒烟循环（更名）" &&
      cyclePatch.json?.goal === "更新后的改进目标" &&
      cyclePatch.json?.events?.some((e) => e.kind === "cycle.updated") &&
      cycleReportEmpty.status === 200 &&
      cycleReportEmpty.json?.cycle?.id === cycleId &&
      cycleReportEmpty.json?.diagnosis === null &&
      cycleReportEmpty.json?.suite === null &&
      cycleReportEmpty.json?.baselineRun === null &&
      cycleReportEmpty.json?.baselineMetrics === null &&
      Array.isArray(cycleReportEmpty.json?.issues) &&
      cycleReportEmpty.json.issues.length === 0 &&
      Array.isArray(cycleReportEmpty.json?.candidates) &&
      cycleReportEmpty.json.candidates.length === 0 &&
      typeof cycleReportEmpty.json?.recommendation?.text === "string" &&
      cycleReportEmpty.json?.postCheckRun === null &&
      Array.isArray(cycleReportEmpty.json?.timeline) &&
      cycleReportEmpty.json.timeline.some((e) => e.kind === "cycle.created") &&
      cycleReportMissing.status === 404,
    JSON.stringify({ patch: cyclePatch.status, report: cycleReportEmpty.status, missing: cycleReportMissing.status }),
  );
  const cycleSuiteBeforeDiagnosis = cycleId
    ? await http(baseUrl, `/api/evals/cycles/${cycleId}/suite`, { method: "POST", body: {} })
    : { status: 0, json: null };
  const cycleMissingSession = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: { scenarioId: "cycle-e2e", sessionId: "s_missing_cycle" },
  });
  const cycleMissingSessionId = cycleMissingSession.json?.id;
  const cycleAnalyzeMissing = cycleMissingSessionId
    ? await evalJobRequest(`/api/evals/cycles/${cycleMissingSessionId}/analyze`, { method: "POST" })
    : { status: 0, json: null };
  const cycleMissingSessionAfter = cycleMissingSessionId
    ? await http(baseUrl, `/api/evals/cycles/${cycleMissingSessionId}`)
    : { status: 0, json: null };
  const cycleImportMissing = cycleMissingSessionId
    ? await http(baseUrl, `/api/evals/cycles/${cycleMissingSessionId}/import`, { method: "POST", body: {} })
    : { status: 0, json: null };
  check(
    "cycle workflow rejects suite creation without a diagnosis and aborts analysis/import for missing sessions",
    cycleSuiteBeforeDiagnosis.status === 400 &&
      cycleSuiteBeforeDiagnosis.json?.code === "INVALID_COMMAND" &&
      cycleAnalyzeMissing.status === 404 &&
      cycleAnalyzeMissing.json?.code === "NOT_FOUND" &&
      cycleMissingSessionAfter.status === 200 &&
      cycleMissingSessionAfter.json?.status === "draft" &&
      cycleImportMissing.status === 404 &&
      cycleImportMissing.json?.code === "NOT_FOUND",
    JSON.stringify({ suite: cycleSuiteBeforeDiagnosis.status, analyze: cycleAnalyzeMissing.status, status: cycleMissingSessionAfter.json?.status, import: cycleImportMissing.status }),
  );
  if (cycleMissingSessionId) await http(baseUrl, `/api/evals/cycles/${cycleMissingSessionId}`, { method: "DELETE" });

  const cycleAnalyze = cycleId ? await evalJobRequest(`/api/evals/cycles/${cycleId}/analyze`, { method: "POST" }) : { status: 0, json: null };
  const cycleDiagnosis = cycleAnalyze.json;
  const cycleAfterAnalyze = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}`) : { status: 0, json: null };
  check(
    "POST /api/evals/cycles/:id/analyze runs isolated chain analysis and links the diagnosis snapshot to the cycle",
    cycleAnalyze.status === 200 &&
      /^diag_[a-z0-9]{12}$/.test(cycleDiagnosis?.id ?? "") &&
      cycleDiagnosis?.scenarioId === "cycle-e2e" &&
      cycleDiagnosis?.findings?.length === 2 &&
      cycleDiagnosis?.taskDrafts?.length === 1 &&
      cycleAfterAnalyze.status === 200 &&
      cycleAfterAnalyze.json?.diagnosisId === cycleDiagnosis?.id &&
      cycleAfterAnalyze.json?.status === "draft" &&
      cycleAfterAnalyze.json?.events?.some((e) => e.kind === "analysis.started") &&
      cycleAfterAnalyze.json?.events?.some((e) => e.kind === "diagnosis.linked"),
    JSON.stringify({ analyze: cycleAnalyze.status, id: cycleDiagnosis?.id, dx: cycleAfterAnalyze.json?.diagnosisId, status: cycleAfterAnalyze.json?.status }),
  );
  const cycleSuiteCreate = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/suite`, { method: "POST", body: {} }) : { status: 0, json: null };
  const cycleSuiteId = cycleSuiteCreate.json?.id;
  const cycleSuiteSecond = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/suite`, { method: "POST", body: {} }) : { status: 0, json: null };
  const cycleAfterSuite = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}`) : { status: 0, json: null };
  const cyclePostCheckEarly = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/post-check`, { method: "POST" }) : { status: 0, json: null };
  check(
    "cycle suite binds one scenario-scoped suite to the cycle, rejects a second suite and blocks post-check before promotion",
    cycleSuiteCreate.status === 200 &&
      cycleSuiteId?.startsWith("cycle-") &&
      cycleSuiteCreate.json?.cycleId === cycleId &&
      cycleSuiteCreate.json?.scenarioId === "cycle-e2e" &&
      cycleSuiteCreate.json?.tasks?.length === 1 &&
      cycleSuiteSecond.status === 409 &&
      cycleSuiteSecond.json?.code === "INVALID_STATE" &&
      cycleAfterSuite.json?.suiteId === cycleSuiteId &&
      cycleAfterSuite.json?.status === "ready" &&
      cycleAfterSuite.json?.events?.some((e) => e.kind === "suite.created") &&
      cyclePostCheckEarly.status === 409 &&
      cyclePostCheckEarly.json?.code === "INVALID_STATE",
    JSON.stringify({ suite: cycleSuiteCreate.status, id: cycleSuiteId, second: cycleSuiteSecond.status, status: cycleAfterSuite.json?.status, post: cyclePostCheckEarly.status }),
  );
  if (cycleSuiteCreate.json?.tasks?.length) {
    const suite = cycleSuiteCreate.json;
    const confirmation = await http(baseUrl, `/api/evals/suites/${suite.id}/tasks/${suite.tasks[0].id}/expectations`, {
      method: "PATCH", body: {},
    });
    const confirmed = (confirmation.json?.tasks ?? []).some((task) => task.expectations?.length > 0)
      && (confirmation.json?.tasks ?? []).every((task) => (task.expectations ?? []).every((e) => e.confirmed === true));
    check("cycle analysis expectations are confirmed before baseline", confirmation.status === 200 && confirmed,
      JSON.stringify({ status: confirmation.status, expectations: confirmation.json?.tasks?.[0]?.expectations }));
  }
  const cycleBaselineRun = cycleSuiteId ? await evalJobRequest("/api/evals/runs", { method: "POST", body: { suiteId: cycleSuiteId } }) : { status: 0, json: null };
  const cycleAfterBaseline = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}`) : { status: 0, json: null };
  const cycleReportBaseline = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/report`) : { status: 0, json: null };
  check(
    "explicit baseline run attaches baselineRunId to the cycle and report exposes baseline metrics and issue hits",
    cycleBaselineRun.status === 200 &&
      cycleBaselineRun.json?.status === "completed" &&
      cycleBaselineRun.json?.score === 0 &&
      cycleBaselineRun.json?.passed === false &&
      cycleAfterBaseline.json?.baselineRunId === cycleBaselineRun.json?.id &&
      cycleAfterBaseline.json?.baselineScore === 0 &&
      cycleReportBaseline.json?.baselineRun?.id === cycleBaselineRun.json?.id &&
      cycleReportBaseline.json?.baselineMetrics?.passRate === 0 &&
      cycleReportBaseline.json?.baselineMetrics?.avgScore === 0 &&
      cycleReportBaseline.json?.baselineMetrics?.editableScore === 0 &&
      cycleReportBaseline.json?.baselineMetrics?.fixtureKey === "recorded" &&
      cycleReportBaseline.json?.issues?.[0]?.baselineHits?.failed === 1 &&
      cycleReportBaseline.json?.issues?.[0]?.baselineHits?.total === 1,
    JSON.stringify({ run: cycleBaselineRun.status, score: cycleBaselineRun.json?.score, baseline: cycleAfterBaseline.json?.baselineRunId, metrics: cycleReportBaseline.json?.baselineMetrics }),
  );
  const cycleCandidate = cycleId ? await evalJobRequest(`/api/evals/cycles/${cycleId}/candidates`, { method: "POST" }) : { status: 0, json: null };
  const cycleProposal = cycleCandidate.json;
  const cycleReportCandidate = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/report`) : { status: 0, json: null };
  const cycleAfterCandidate = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}`) : { status: 0, json: null };
  const cycleCandidateReport = cycleReportCandidate.json?.candidates?.[0];
  check(
    "single-candidate cycle endpoint evaluates a diagnosis-derived proposal and links it to the cycle report",
    cycleCandidate.status === 200 &&
      cycleProposal?.status === "passed" &&
      cycleProposal?.gatePassed === true &&
      cycleProposal?.origin?.analysisId === cycleDiagnosis?.id &&
      cycleProposal?.cycleId === cycleId &&
      typeof cycleProposal?.baselineRunId === "string" &&
      cycleProposal?.baselineScore === 0 &&
      cycleProposal?.evalScore === 1 &&
      cycleAfterCandidate.json?.proposalIds?.includes(cycleProposal?.id) &&
      cycleAfterCandidate.json?.status === "awaiting_approval" &&
      cycleAfterCandidate.json?.baselineRunId === cycleBaselineRun.json?.id &&
      cycleCandidateReport?.label === "A" &&
      cycleCandidateReport?.source === "analysis" &&
      cycleCandidateReport?.status === "feasible" &&
      cycleCandidateReport?.passRate === 1 &&
      cycleCandidateReport?.fixtureKey === "recorded" &&
      cycleCandidateReport?.proposalId === cycleProposal?.id &&
      cycleReportCandidate.json?.recommendation?.candidateKey === cycleCandidateReport?.key &&
      cycleReportCandidate.json?.issues?.some((issue) => issue.adviceCount === 1) &&
      cycleReportCandidate.json?.timeline?.some((e) => e.kind === "candidate.created") &&
      cycleReportCandidate.json?.timeline?.some((e) => e.kind === "proposal.evaluated"),
    JSON.stringify({ candidate: cycleCandidate.status, prop: cycleProposal?.id, state: cycleAfterCandidate.json?.status, reportCand: cycleCandidateReport && { label: cycleCandidateReport.label, status: cycleCandidateReport.status, passRate: cycleCandidateReport.passRate }, rec: cycleReportCandidate.json?.recommendation?.candidateKey }),
  );
  const cycleApprove = cycleProposal?.id
    ? await http(baseUrl, `/api/evals/proposals/${cycleProposal.id}/approve`, { method: "POST" })
    : { status: 0, json: null };
  const cycleAfterPromote = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}`) : { status: 0, json: null };
  const cycleReportPromoted = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/report`) : { status: 0, json: null };
  check(
    "approving the cycle proposal promotes it and pins the cycle as promoted with the pre-promotion baseline",
    cycleApprove.status === 200 &&
      cycleApprove.json?.status === "promoted" &&
      cycleAfterPromote.json?.status === "promoted" &&
      cycleAfterPromote.json?.promotedProposalId === cycleProposal?.id &&
      cycleAfterPromote.json?.baselineRunId === cycleBaselineRun.json?.id &&
      cycleReportPromoted.json?.candidates?.[0]?.status === "promoted" &&
      cycleReportPromoted.json?.timeline?.some((e) => e.kind === "proposal.promoted"),
    JSON.stringify({ approve: cycleApprove.status, status: cycleAfterPromote.json?.status, promoted: cycleAfterPromote.json?.promotedProposalId }),
  );
  const cyclePostCheck = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/post-check`, { method: "POST" }) : { status: 0, json: null };
  let cycleReportPost = null;
  const cyclePostDeadline = Date.now() + 20000;
  while (Date.now() < cyclePostDeadline) {
    await sleep(100);
    const r = await http(baseUrl, `/api/evals/cycles/${cycleId}/report`);
    if (r.status === 200 && r.json?.cycle?.postPromotionRunId) {
      cycleReportPost = r.json;
      break;
    }
  }
  check(
    "post-promotion check runs as a cycle job, records post_check.run and keeps the pinned baseline",
    cyclePostCheck.status === 200 &&
      cyclePostCheck.json?.job?.kind === "cycle_post_check" &&
      cyclePostCheck.json?.cycle?.id === cycleId &&
      cycleReportPost?.postCheckRun?.status === "completed" &&
      cycleReportPost?.postCheckRun?.passed === true &&
      cycleReportPost?.postCheckRun?.score === 1 &&
      cycleReportPost?.cycle?.baselineRunId === cycleBaselineRun.json?.id &&
      cycleReportPost?.baselineMetrics?.avgScore === 0 &&
      cycleReportPost?.timeline?.some((e) => e.kind === "post_check.run"),
    JSON.stringify({ post: cyclePostCheck.status, kind: cyclePostCheck.json?.job?.kind, run: cycleReportPost?.postCheckRun?.id, baseline: cycleReportPost?.cycle?.baselineRunId }),
  );

  // Async eval jobs: job routes, async triggers, cycle filter and result refs.
  const asyncScenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: { id: "cycle-async", name: "Cycle 异步场景", model: "mockllm/mock-1", mcpServers: [], skills: [], systemPrompt: "CYCLE_RULE" },
  });
  const asyncSessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "cycle-async" } });
  const asyncSessionId = asyncSessionRes.json?.id;
  const wsAsync = await openWs(wsUrl);
  const asyncSnap = await http(baseUrl, `/api/sessions/${asyncSessionId}`);
  await wsAsync.request("session.subscribe", { sessionId: asyncSessionId, afterSeq: asyncSnap.json?.lastSeq });
  const asyncStartSeq = wsAsync.nextSeq();
  await wsAsync.request("session.command", { sessionId: asyncSessionId, command: { type: "prompt", text: "P2_EVAL_QUESTION 分析链路" } });
  await wsAsync.waitEvent((e) => e.type === "run.completed", { from: asyncStartSeq });
  wsAsync.close();
  const asyncCycleCreate = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: { scenarioId: "cycle-async", sessionId: asyncSessionId, title: "异步任务循环" },
  });
  const asyncCycleId = asyncCycleCreate.json?.id;
  const asyncAnalyzeStart = asyncCycleId
    ? await http(baseUrl, `/api/evals/cycles/${asyncCycleId}/analyze`, { method: "POST" })
    : { status: 0, json: null };
  const asyncAnalyzeJobId = asyncAnalyzeStart.json?.job?.id;
  const asyncAnalyzeJob = asyncAnalyzeJobId ? await waitEvalJob(asyncAnalyzeJobId) : null;
  const asyncCycleAfterAnalyze = asyncCycleId ? await http(baseUrl, `/api/evals/cycles/${asyncCycleId}`) : { status: 0, json: null };
  const asyncSuite = asyncCycleId
    ? await http(baseUrl, `/api/evals/cycles/${asyncCycleId}/suite`, { method: "POST", body: {} })
    : { status: 0, json: null };
  if (asyncSuite.json?.tasks?.length) {
    const suite = asyncSuite.json;
    const confirmation = await http(baseUrl, `/api/evals/suites/${suite.id}/tasks/${suite.tasks[0].id}/expectations`, {
      method: "PATCH", body: {},
    });
    const confirmed = (confirmation.json?.tasks ?? []).some((task) => task.expectations?.length > 0)
      && (confirmation.json?.tasks ?? []).every((task) => (task.expectations ?? []).every((e) => e.confirmed === true));
    check("async cycle analysis expectations are confirmed before baseline", confirmation.status === 200 && confirmed,
      JSON.stringify({ status: confirmation.status }));
  }
  const asyncBaselineStart = asyncSuite.json?.id
    ? await http(baseUrl, "/api/evals/runs", { method: "POST", body: { suiteId: asyncSuite.json.id } })
    : { status: 0, json: null };
  const asyncBaselineJobId = asyncBaselineStart.json?.job?.id;
  const asyncBaselineJob = asyncBaselineJobId ? await waitEvalJob(asyncBaselineJobId) : null;
  const asyncCycleAfterBaseline = asyncCycleId ? await http(baseUrl, `/api/evals/cycles/${asyncCycleId}`) : { status: 0, json: null };
  const asyncCandidateStart = asyncCycleId
    ? await http(baseUrl, `/api/evals/cycles/${asyncCycleId}/candidates`, { method: "POST" })
    : { status: 0, json: null };
  const asyncCandidateJobId = asyncCandidateStart.json?.job?.id;
  const asyncCandidateJob = asyncCandidateJobId ? await waitEvalJob(asyncCandidateJobId) : null;
  const asyncManualProposal = asyncCycleId
    ? await http(baseUrl, `/api/evals/cycles/${asyncCycleId}/proposals`, {
        method: "POST",
        body: { kind: "prompt", target: "scenario_prompt", name: "async-style", content: "P2_EVAL_GOOD async proposal" },
      })
    : { status: 0, json: null };
  const asyncEvalStart = asyncManualProposal.json?.id
    ? await http(baseUrl, `/api/evals/proposals/${asyncManualProposal.json.id}/evaluate`, { method: "POST", body: {} })
    : { status: 0, json: null };
  const asyncEvalJobId = asyncEvalStart.json?.job?.id;
  const asyncEvalJob = asyncEvalJobId ? await waitEvalJob(asyncEvalJobId) : null;
  const asyncManualAfter = asyncManualProposal.json?.id ? await http(baseUrl, `/api/evals/proposals/${asyncManualProposal.json.id}`) : { status: 0, json: null };
  const asyncJobsList = asyncCycleId ? await http(baseUrl, `/api/evals/jobs?cycleId=${asyncCycleId}`) : { status: 0, json: null };
  const asyncJobGet = asyncAnalyzeJobId ? await http(baseUrl, `/api/evals/jobs/${asyncAnalyzeJobId}`) : { status: 0, json: null };
  const asyncJobMissing = await http(baseUrl, "/api/evals/jobs/job_missing");
  const asyncCancelDone = asyncAnalyzeJobId ? await http(baseUrl, `/api/evals/jobs/${asyncAnalyzeJobId}/cancel`, { method: "POST" }) : { status: 0, json: null };
  const asyncRunsFiltered = asyncCycleId ? await http(baseUrl, `/api/evals/runs?cycleId=${asyncCycleId}`) : { status: 0, json: null };
  check(
    "async eval jobs expose progress/resultRef/cycle attribution and run analyze, baseline, candidate and proposal evaluation in the background",
    asyncScenario.status === 200 &&
      asyncSessionRes.status === 200 &&
      asyncAnalyzeStart.status === 200 &&
      asyncAnalyzeStart.json?.job?.kind === "cycle_analyze" &&
      asyncAnalyzeStart.json?.job?.cycleId === asyncCycleId &&
      asyncAnalyzeStart.json?.job?.targetId === asyncCycleId &&
      asyncAnalyzeJob?.status === "completed" &&
      asyncAnalyzeJob?.resultRef?.kind === "eval_diagnosis" &&
      asyncCycleAfterAnalyze.json?.diagnosisId === asyncAnalyzeJob?.resultRef?.id &&
      asyncBaselineStart.status === 200 &&
      asyncBaselineStart.json?.job?.kind === "eval_run" &&
      asyncBaselineStart.json?.job?.cycleId === asyncCycleId &&
      asyncBaselineStart.json?.job?.targetId === asyncSuite.json?.id &&
      asyncBaselineJob?.status === "completed" &&
      asyncBaselineJob?.progress?.done === 1 &&
      asyncCycleAfterBaseline.json?.baselineRunId === asyncBaselineJob?.resultRef?.id &&
      asyncCandidateStart.status === 200 &&
      asyncCandidateStart.json?.job?.kind === "cycle_candidate" &&
      asyncCandidateJob?.status === "completed" &&
      asyncCandidateJob?.progress?.done === 3 &&
      asyncCandidateJob?.resultRef?.kind === "eval_proposal" &&
      asyncEvalStart.status === 200 &&
      asyncEvalStart.json?.job?.kind === "proposal_evaluate" &&
      asyncEvalStart.json?.job?.targetId === asyncManualProposal.json?.id &&
      asyncEvalStart.json?.job?.cycleId === asyncCycleId &&
      asyncEvalJob?.status === "completed" &&
      asyncManualAfter.json?.status === "passed" &&
      asyncJobsList.status === 200 &&
      Array.isArray(asyncJobsList.json) &&
      asyncJobsList.json.length === 4 &&
      asyncJobsList.json.every((item) => item.cycleId === asyncCycleId) &&
      asyncJobGet.status === 200 &&
      asyncJobGet.json?.id === asyncAnalyzeJobId &&
      asyncJobMissing.status === 404 &&
      asyncCancelDone.status === 200 &&
      asyncCancelDone.json?.status === "completed" &&
      asyncRunsFiltered.status === 200 &&
      Array.isArray(asyncRunsFiltered.json) &&
      asyncRunsFiltered.json.length >= 2 &&
      asyncRunsFiltered.json.every((run) => run.suiteId === asyncSuite.json?.id),
    JSON.stringify({
      analyze: asyncAnalyzeJob && { status: asyncAnalyzeJob.status, ref: asyncAnalyzeJob.resultRef },
      baseline: asyncBaselineJob && { status: asyncBaselineJob.status, progress: asyncBaselineJob.progress },
      candidate: asyncCandidateJob && { status: asyncCandidateJob.status, progress: asyncCandidateJob.progress },
      eval: asyncEvalJob && { status: asyncEvalJob.status, ref: asyncEvalJob.resultRef },
      jobs: asyncJobsList.json?.length,
      missing: asyncJobMissing.status,
      runs: asyncRunsFiltered.json?.length,
    }),
  );


  // Quick mode fixes the target but the same candidate breaks a held-out case.
  const quickCycle = await http(baseUrl, "/api/evals/cycles", {
    method: "POST", body: { scenarioId: "cycle-async", sessionId: asyncSessionId, title: "快速验证循环" },
  });
  const quickCyclePath = `/api/evals/cycles/${quickCycle.json?.id}`;
  const quickAnalysis = await evalJobRequest(`${quickCyclePath}/analyze`, { method: "POST" });
  const quickSuiteDraft = await http(baseUrl, `${quickCyclePath}/suite`, { method: "POST", body: {} });
  const quickSuitePath = `/api/evals/suites/${quickSuiteDraft.json?.id}`;
  const quickTarget = quickSuiteDraft.json?.tasks?.find((task) => task.split === "target");
  const quickConfirmed = await http(baseUrl, `${quickSuitePath}/tasks/${quickTarget?.id}/expectations`, { method: "PATCH", body: {} });
  const quickHoldout = {
    id: "quick-holdout", prompt: "QUICK_HOLDOUT_QUESTION", split: "holdout",
    checks: [{ type: "contains", value: "HOLDOUT-KEPT" }],
  };
  const quickSuite = await http(baseUrl, quickSuitePath, {
    method: "PUT", body: { ...quickConfirmed.json, tasks: [...(quickConfirmed.json?.tasks ?? []), quickHoldout] },
  });
  const quickBaseline = await evalJobRequest("/api/evals/runs", { method: "POST", body: { suiteId: quickSuite.json?.id } });
  const quickBefore = await http(baseUrl, quickCyclePath);
  const quickRunsPath = `/api/evals/runs?cycleId=${quickCycle.json?.id}`;
  const quickCandidate = await evalJobRequest(`${quickCyclePath}/candidates`, { method: "POST", body: { mode: "quick" } });
  const quickProposal = quickCandidate.json;
  const quickProposalPath = `/api/evals/proposals/${quickProposal?.id}`;
  const quickAfter = await http(baseUrl, quickCyclePath);
  const quickRuns = await http(baseUrl, quickRunsPath);
  const quickApproval = await http(baseUrl, `${quickProposalPath}/approve`, { method: "POST" });
  check(
    "quick candidate passes the target as a draft without publishing a run, changing the working baseline or allowing approval",
    quickAnalysis.status === 200 && quickSuite.status === 200 && quickBaseline.status === 200 &&
      quickBefore.json?.workingBaselineRunIds?.recorded === quickBaseline.json?.id &&
      quickBaseline.json?.results?.find((result) => result.taskId === quickHoldout.id)?.score === 1 &&
      quickCandidate.status === 200 && quickProposal?.status === "draft" &&
      quickProposal?.quickCheck?.taskId === quickTarget?.id && quickProposal?.quickCheck?.passed === true &&
      quickProposal?.quickCheck?.baselineScore === 0 && quickProposal?.quickCheck?.candidateScore === 1 &&
      quickProposal?.evalRunId === undefined && quickProposal?.gatePassed === undefined &&
      quickAfter.json?.baselineRunId === quickBefore.json?.baselineRunId &&
      quickAfter.json?.workingBaselineRunIds?.recorded === quickBaseline.json?.id &&
      quickRuns.status === 200 && quickRuns.json?.length === 1 && quickRuns.json[0]?.id === quickBaseline.json?.id &&
      quickApproval.status === 409 && quickApproval.json?.code === "INVALID_STATE",
    JSON.stringify({ analysis: quickAnalysis.status, suite: quickSuite.status, baseline: quickBaseline.json?.results, candidate: quickCandidate.json, working: quickAfter.json?.workingBaselineRunIds, runs: quickRuns.json?.length, approve: quickApproval.json }),
  );

  const quickFull = await evalJobRequest(`${quickProposalPath}/evaluate`, { method: "POST", body: {} });
  const quickFullRun = await http(baseUrl, `/api/evals/runs/${quickFull.json?.evalRunId}`);
  const quickFullApproval = await http(baseUrl, `${quickProposalPath}/approve`, { method: "POST" });
  check(
    "full evaluation of the same quick candidate finds the holdout regression and still blocks approval",
    quickFull.status === 200 && quickFull.json?.id === quickProposal?.id &&
      quickFull.json?.baselineRunId === quickBaseline.json?.id &&
      quickFull.json?.status === "failed" && quickFull.json?.gatePassed === false &&
      quickFull.json?.gateReasons?.some((reason) => reason.includes(`任务 ${quickHoldout.id} 退化`)) &&
      quickFullRun.status === 200 &&
      quickFullRun.json?.results?.find((result) => result.taskId === quickTarget?.id)?.score === 1 &&
      quickFullRun.json?.results?.find((result) => result.taskId === quickHoldout.id)?.score === 0 &&
      quickFullApproval.status === 409 && quickFullApproval.json?.code === "INVALID_STATE",
    JSON.stringify({ full: quickFull.json, results: quickFullRun.json?.results, approve: quickFullApproval.json }),
  );

  // Cycle lifecycle: abandon/archive/reopen/delete and read-only enforcement.
  const cycle2Create = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: { scenarioId: "cycle-e2e", sessionId: cycleSessionId, title: "生命周期循环" },
  });
  const cycle2Id = cycle2Create.json?.id;
  const cycle2Abandon = cycle2Id ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}/abandon`, { method: "POST" }) : { status: 0, json: null };
  const cycle2PatchArchived = cycle2Id
    ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}`, { method: "PATCH", body: { title: "不应修改" } })
    : { status: 0, json: null };
  const cycle2Reopen = cycle2Id ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}/reopen`, { method: "POST" }) : { status: 0, json: null };
  const cycle2Archive = cycle2Id ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}/archive`, { method: "POST" }) : { status: 0, json: null };
  const cycle2Reopen2 = cycle2Id ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}/reopen`, { method: "POST" }) : { status: 0, json: null };
  const cycle2Delete = cycle2Id ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}`, { method: "DELETE" }) : { status: 0, json: null };
  const cycle2AfterDelete = cycle2Id ? await http(baseUrl, `/api/evals/cycles/${cycle2Id}`) : { status: 0, json: null };
  const cycleArchivePromoted = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/archive`, { method: "POST" }) : { status: 0, json: null };
  const cyclePromotedPostCheckArchived = cycleId
    ? await http(baseUrl, `/api/evals/cycles/${cycleId}/post-check`, { method: "POST" })
    : { status: 0, json: null };
  const cyclePromotedReopen = cycleId ? await http(baseUrl, `/api/evals/cycles/${cycleId}/reopen`, { method: "POST" }) : { status: 0, json: null };
  check(
    "cycle lifecycle supports abandon/archive/reopen/delete and enforces read-only while archived/abandoned",
    cycle2Create.status === 200 &&
      cycle2Abandon.status === 200 &&
      cycle2Abandon.json?.status === "abandoned" &&
      cycle2PatchArchived.status === 409 &&
      cycle2PatchArchived.json?.code === "INVALID_STATE" &&
      cycle2Reopen.status === 200 &&
      cycle2Reopen.json?.status === "draft" &&
      cycle2Archive.status === 200 &&
      cycle2Archive.json?.status === "archived" &&
      cycle2Reopen2.status === 200 &&
      cycle2Reopen2.json?.status === "draft" &&
      cycle2Delete.status === 200 &&
      cycle2Delete.json?.ok === true &&
      cycle2AfterDelete.status === 404 &&
      cycleArchivePromoted.status === 200 &&
      cycleArchivePromoted.json?.status === "archived" &&
      cyclePromotedPostCheckArchived.status === 409 &&
      cyclePromotedPostCheckArchived.json?.code === "INVALID_STATE" &&
      cyclePromotedReopen.status === 200 &&
      cyclePromotedReopen.json?.status === "promoted",
    JSON.stringify({ abandon: cycle2Abandon.json?.status, patchArchived: cycle2PatchArchived.status, reopen: cycle2Reopen.json?.status, archive: cycle2Archive.json?.status, del: cycle2Delete.status, promotedReopen: cyclePromotedReopen.json?.status, postArchived: cyclePromotedPostCheckArchived.status }),
  );
  const oldCampaignRoute = await http(baseUrl, "/api/evals/campaigns");
  check("legacy /api/evals/campaigns routes are removed", oldCampaignRoute.status === 404, JSON.stringify({ status: oldCampaignRoute.status }));

  // ---------- A04 single-cycle automation HTTP + control panel contract ----------
  const autoScenario = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "auto-e2e",
      name: "Auto 自动推进场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      skills: [],
      systemPrompt: "AUTO_HTTP_RULE",
    },
  });
  const autoSessionRes = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId: "auto-e2e" } });
  const autoSessionId = autoSessionRes.json?.id;
  const wsAuto = await openWs(wsUrl);
  const autoSnap = autoSessionId ? await http(baseUrl, `/api/sessions/${autoSessionId}`) : { status: 0, json: null };
  if (autoSessionId) {
    await wsAuto.request("session.subscribe", { sessionId: autoSessionId, afterSeq: autoSnap.json?.lastSeq });
    const autoSeedSeq = wsAuto.nextSeq();
    await wsAuto.request("session.command", { sessionId: autoSessionId, command: { type: "prompt", text: "AUTO_HTTP_SEED 自动推进来源" } });
    await wsAuto.waitEvent((e) => e.type === "run.completed", { from: autoSeedSeq });
  }
  wsAuto.close();
  const autoCycleCreate = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: {
      scenarioId: "auto-e2e",
      sessionId: autoSessionId,
      sessionTitle: "自动推进来源会话",
      title: "A04 自动推进循环",
      goal: "AUTO_HTTP_GOAL 修复自动推进格式",
    },
  });
  const autoCycleId = autoCycleCreate.json?.id;
  const autoAnalyze = autoCycleId
    ? await evalJobRequest(`/api/evals/cycles/${autoCycleId}/analyze`, { method: "POST" })
    : { status: 0, json: null };
  const autoSuiteCreate = autoCycleId
    ? await http(baseUrl, `/api/evals/cycles/${autoCycleId}/suite`, { method: "POST", body: {} })
    : { status: 0, json: null };
  const autoSuite = autoSuiteCreate.json;
  const autoStructuredCheck = { type: "structured_output", version: 1, assertions: [{ field: "answer", op: "equals", value: "GOOD" }] };
  const autoTask = (id, split, prompt) => ({
    id,
    name: id,
    prompt,
    split,
    checks: [autoStructuredCheck],
    calibration: {
      positive: { finalText: JSON.stringify({ answer: "GOOD" }), toolCalls: [] },
      negative: { finalText: JSON.stringify({ answer: "BAD" }), toolCalls: [] },
    },
    expectations: [{ check: autoStructuredCheck, source: "user", confirmed: true }],
    source: { sessionId: autoSessionId, entryIds: [`auto-${id}`], importedAt: Date.now() },
  });
  const autoSuiteUpdate = autoSuite?.id
    ? await http(baseUrl, `/api/evals/suites/${autoSuite.id}`, {
        method: "PUT",
        body: {
          id: autoSuite.id,
          name: autoSuite.name,
          scenarioId: "auto-e2e",
          tasks: [
            autoTask("auto-target", "target", "AUTO_HTTP_TARGET target"),
            autoTask("auto-regression", "regression", "AUTO_HTTP_REGRESSION regression"),
            autoTask("auto-holdout", "holdout", "AUTO_HTTP_HOLDOUT holdout"),
          ],
        },
      })
    : { status: 0, json: null };
  const autoPolicyDir = path.join(agentHome, "evals", "automation", "ledger", "auto-e2e");
  await mkdir(autoPolicyDir, { recursive: true });
  const autoPolicy = {
    schemaVersion: 1,
    scenarioId: "auto-e2e",
    revision: 1,
    maxConcurrentAttempts: 1,
    perAttempt: {
      maxDurationMs: 900000,
      maxDiagnoses: 1,
      maxReflections: 1,
      maxCandidates: 1,
      maxSuiteRuns: 2,
      maxQuickRuns: 1,
      maxQuickBaselineRuns: 1,
      maxIsolatedTasks: 24,
      maxModelRequests: 48,
      maxTokens: 20000,
      maxModelRequestsPerIsolatedTask: 4,
    },
    daily: {
      maxAttempts: 3,
      maxDiagnoses: 3,
      maxReflections: 3,
      maxCandidates: 3,
      maxSuiteRuns: 6,
      maxQuickRuns: 3,
      maxQuickBaselineRuns: 3,
      maxIsolatedTasks: 72,
      maxModelRequests: 144,
      maxTokens: 100000,
      maxDurationMs: 3600000,
    },
    quickLimits: { maxSingleTaskMs: 90000, maxReflectionMs: 45000, maxTotalMs: 150000 },
    tokenAccounting: "post_metered",
    providerTokenLimitVerified: false,
    updatedAt: Date.now(),
  };
  await writeFile(path.join(autoPolicyDir, "policy.json"), `${JSON.stringify(autoPolicy, null, 2)}\n`, "utf8");
  const autoBase = autoCycleId ? `/api/evals/cycles/${autoCycleId}/automation` : "/api/evals/cycles/missing/automation";
  const autoEmpty = autoCycleId ? await http(baseUrl, autoBase) : { status: 0, json: null };
  const autoStartBody = {
    requestId: "e2e-auto-start-1",
    expectedRevision: 0,
    mode: "improve",
    replayMode: "recorded",
    budget: { maxTokens: 10000 },
  };
  const autoStart = autoCycleId ? await http(baseUrl, `${autoBase}/start`, { method: "POST", body: autoStartBody }) : { status: 0, json: null };
  const autoStartReplay = autoCycleId ? await http(baseUrl, `${autoBase}/start`, { method: "POST", body: autoStartBody }) : { status: 0, json: null };
  const autoOtherTab = autoCycleId
    ? await http(baseUrl, `${autoBase}/start`, {
        method: "POST",
        body: { requestId: "e2e-auto-start-tab2", expectedRevision: 0, mode: "assist", replayMode: "recorded", budget: {} },
      })
    : { status: 0, json: null };
  let autoAwaiting = null;
  const autoDeadline = Date.now() + 20000;
  while (Date.now() < autoDeadline) {
    await sleep(100);
    const r = await http(baseUrl, autoBase);
    if (r.status === 200 && ["awaiting_approval", "paused", "failed", "stopped", "cancelled"].includes(r.json?.state)) {
      autoAwaiting = r.json;
      break;
    }
  }
  const autoProposals = await http(baseUrl, "/api/evals/proposals");
  const autoPassed = (autoProposals.json ?? []).filter((p) => p.suiteId === autoSuite?.id);
  const autoCycleAfter = autoCycleId ? await http(baseUrl, `/api/evals/cycles/${autoCycleId}`) : { status: 0, json: null };
  const autoPromptFile = path.join(agentHome, "scenarios", "auto-e2e", "prompts", "p2-style.md");
  check(
    "A04 automation routes: empty read view, idempotent start, second-tab 409, budget view and awaiting_approval without snapshot leakage or auto-promotion",
    autoScenario.status === 200 && autoSessionRes.status === 200 && autoAnalyze.status === 200 &&
      autoCycleCreate.status === 200 && autoSuiteCreate.status === 200 && autoSuiteUpdate.status === 200 &&
      autoEmpty.status === 200 && autoEmpty.json?.attempt === null && autoEmpty.json?.revision === 0 &&
      autoEmpty.json?.budget?.configured === true && autoEmpty.json?.budget?.allowed === true &&
      autoEmpty.json?.budget?.tokenHardCapGuaranteed === false &&
      autoStart.status === 202 && /^att_/.test(autoStart.json?.attemptId ?? "") &&
      autoStartReplay.status === 202 && autoStartReplay.json?.attemptId === autoStart.json?.attemptId &&
      autoOtherTab.status === 409 &&
      autoAwaiting?.state === "awaiting_approval" && autoAwaiting?.step === "decide" &&
      autoAwaiting?.reasonCode === "ready_for_approval" && autoAwaiting?.activeJob === null &&
      autoAwaiting?.attempt?.id === autoStart.json?.attemptId &&
      autoAwaiting?.attempt?.snapshot === undefined &&
      autoAwaiting?.attempt?.usage?.tokens > 0 && autoAwaiting?.attempt?.usage?.usageUnknown === false &&
      autoAwaiting?.attempt?.budget?.maxTokens === 10000 &&
      autoAwaiting?.budget?.dailyUsed?.tokens > 0 &&
      typeof autoAwaiting?.nextAction === "string" && autoAwaiting?.nextAction?.length > 0 &&
      autoAwaiting?.source?.sessionId === autoSessionId &&
      !JSON.stringify(autoAwaiting).includes("\"snapshot\"") &&
      autoPassed.length === 1 && autoPassed[0]?.status === "passed" && autoPassed[0]?.gatePassed === true &&
      autoCycleAfter.json?.status !== "promoted" &&
      !(await exists(autoPromptFile)),
    JSON.stringify({
      analyze: autoAnalyze.status,
      suite: autoSuiteUpdate.status,
      empty: autoEmpty.json?.attempt,
      start: autoStart.status,
      replay: autoStartReplay.status,
      otherTab: autoOtherTab.status,
      awaiting: autoAwaiting && { state: autoAwaiting.state, step: autoAwaiting.step, reason: autoAwaiting.reasonCode, tokens: autoAwaiting.attempt?.usage?.tokens },
      passed: autoPassed.map((p) => [p.status, p.gatePassed]),
      cycleStatus: autoCycleAfter.json?.status,
      promptWritten: await exists(autoPromptFile),
    }),
  );

  // Seeded paused attempt demonstrates 409 guards, cancellation and takeover cleanup via HTTP.
  const guardCycleCreate = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: { scenarioId: "auto-e2e", sessionId: autoSessionId, title: "A04 守卫循环" },
  });
  const guardCycleId = guardCycleCreate.json?.id;
  const guardAttemptDir = path.join(agentHome, "evals", "automation", "attempts");
  await mkdir(guardAttemptDir, { recursive: true });
  const guardNow = Date.now();
  const guardAttempt = (id, cycleId) => ({
    schemaVersion: 1,
    id,
    cycleId,
    scenarioId: "auto-e2e",
    requestId: `seed-${id}`,
    revision: 1,
    createdAt: guardNow,
    updatedAt: guardNow,
    initiatedBy: { role: "user", id: "e2e-seed" },
    mode: "assist",
    policyRevision: 1,
    state: "paused",
    step: "analyze",
    budget: {
      maxDurationMs: 900000, maxDiagnoses: 1, maxReflections: 1, maxCandidates: 1,
      maxSuiteRuns: 2, maxQuickRuns: 1, maxQuickBaselineRuns: 1, maxIsolatedTasks: 24,
      maxModelRequests: 48, maxTokens: 20000, maxModelRequestsPerIsolatedTask: 4,
    },
    usage: {
      diagnoses: 0, reflections: 0, candidates: 0, suiteRuns: 0, quickRuns: 0,
      modelRequests: 0, tokens: null, durationMs: 0, usageUnknown: false,
    },
    replayMode: "recorded",
    replayAuthorized: true,
    nextRoundAuthorized: false,
  });
  if (guardCycleId) {
    await writeFile(path.join(guardAttemptDir, "att_e2e_guard.json"), `${JSON.stringify(guardAttempt("att_e2e_guard", guardCycleId), null, 2)}\n`, "utf8");
  }
  const guardBase = guardCycleId ? `/api/evals/cycles/${guardCycleId}/automation` : "/api/evals/cycles/missing/automation";
  const guardView = guardCycleId ? await http(baseUrl, guardBase) : { status: 0, json: null };
  const guardArchiveBlocked = guardCycleId ? await http(baseUrl, `/api/evals/cycles/${guardCycleId}/archive`, { method: "POST" }) : { status: 0, json: null };
  const guardPatchBlocked = guardCycleId
    ? await http(baseUrl, `/api/evals/cycles/${guardCycleId}`, { method: "PATCH", body: { goal: "不能修改" } })
    : { status: 0, json: null };
  const guardCancelBody = { requestId: "e2e-guard-cancel", expectedRevision: 1 };
  const guardCancel = guardCycleId ? await http(baseUrl, `${guardBase}/cancel`, { method: "POST", body: guardCancelBody }) : { status: 0, json: null };
  const guardCancelReplay = guardCycleId ? await http(baseUrl, `${guardBase}/cancel`, { method: "POST", body: guardCancelBody }) : { status: 0, json: null };
  const guardAfterCancel = guardCycleId ? await http(baseUrl, guardBase) : { status: 0, json: null };
  const guardArchiveAfter = guardCycleId ? await http(baseUrl, `/api/evals/cycles/${guardCycleId}/archive`, { method: "POST" }) : { status: 0, json: null };
  const takeoverCycleCreate = await http(baseUrl, "/api/evals/cycles", {
    method: "POST",
    body: { scenarioId: "auto-e2e", sessionId: autoSessionId, title: "A04 接管循环" },
  });
  const takeoverCycleId = takeoverCycleCreate.json?.id;
  if (takeoverCycleId) {
    await writeFile(path.join(guardAttemptDir, "att_e2e_takeover.json"), `${JSON.stringify(guardAttempt("att_e2e_takeover", takeoverCycleId), null, 2)}\n`, "utf8");
  }
  const takeoverBase = takeoverCycleId ? `/api/evals/cycles/${takeoverCycleId}/automation` : "/api/evals/cycles/missing/automation";
  const takeover = takeoverCycleId
    ? await http(baseUrl, `${takeoverBase}/takeover`, { method: "POST", body: { requestId: "e2e-takeover", expectedRevision: 1 } })
    : { status: 0, json: null };
  const takeoverAfter = takeoverCycleId ? await http(baseUrl, takeoverBase) : { status: 0, json: null };
  check(
    "A04 automation guards/cancel/takeover: paused attempt blocks archive/edit with 409 先停止并接管, cancel is idempotent, takeover unlocks manual flow",
    guardView.status === 200 && guardView.json?.state === "paused" && guardView.json?.revision === 1 &&
      guardArchiveBlocked.status === 409 && guardArchiveBlocked.json?.code === "BUSY" &&
      (guardArchiveBlocked.json?.message ?? "").includes("先停止并接管") &&
      guardPatchBlocked.status === 409 && guardPatchBlocked.json?.code === "BUSY" &&
      guardCancel.status === 202 && guardCancel.json?.state === "cancelled" &&
      guardCancelReplay.status === 202 && guardCancelReplay.json?.revision === guardCancel.json?.revision &&
      guardAfterCancel.json?.state === "cancelled" && guardAfterCancel.json?.reasonCode === "cancelled_by_user" &&
      guardArchiveAfter.status === 200 && guardArchiveAfter.json?.status === "archived" &&
      takeover.status === 202 && takeover.json?.state === "stopped" &&
      takeoverAfter.json?.state === "stopped" && takeoverAfter.json?.reasonCode === "taken_over",
    JSON.stringify({
      guard: guardView.json?.state,
      archiveBlocked: [guardArchiveBlocked.status, guardArchiveBlocked.json?.code],
      patchBlocked: [guardPatchBlocked.status, guardPatchBlocked.json?.code],
      cancel: [guardCancel.status, guardCancel.json?.state, guardCancelReplay.json?.revision],
      afterCancel: guardAfterCancel.json?.state,
      archiveAfter: guardArchiveAfter.status,
      takeover: [takeover.status, takeoverAfter.json?.state, takeoverAfter.json?.reasonCode],
    }),
  );

  // Precedence check: persist a config.json apiServerKey first; AGENT_TOKEN must override and ignore it.
  const authPreConfigKey = await http(baseUrl, "/api/api-server", { method: "PUT", body: { action: "set", key: "config-under-env-12345" } });
  check("config key prepared before starting the AGENT_TOKEN server (used for precedence)", authPreConfigKey.status === 200, authPreConfigKey.text);
  const authPort = await freePort();
  const authBase = `http://127.0.0.1:${authPort}`;
  const authProc = await spawnServer(authPort, { AGENT_TOKEN: "s3cret-token" });
  await waitForHealth(authBase);
  const noAuth = await http(authBase, "/api/config", { token: null });
  check("with AGENT_TOKEN set, /api/config without token is 401", noAuth.status === 401 && noAuth.json?.code === "UNAUTHORIZED", noAuth.text);
  const withAuth = await http(authBase, "/api/config", { token: "s3cret-token" });
  const withAuthRole = withAuth.json?.accessRole;
  const configKeyUnderEnv = await http(authBase, "/api/config", { token: "config-under-env-12345" });
  const adminUnderEnv = await http(authBase, "/api/config", { token: ADMIN_AK });
  check(
    "with AGENT_TOKEN set, it is accepted as a normal-role key, overrides and ignores the config key, and the admin credential stays separate",
    withAuth.status === 200 &&
      withAuthRole === "normal" &&
      configKeyUnderEnv.status === 401 &&
      adminUnderEnv.status === 200 &&
      adminUnderEnv.json?.accessRole === "admin",
    JSON.stringify({ withAuth: [withAuth.status, withAuthRole], configUnderEnv: configKeyUnderEnv.status, admin: [adminUnderEnv.status, adminUnderEnv.json?.accessRole] }),
  );
  const authApiServer = await http(authBase, "/api/api-server", { token: ADMIN_AK });
  const authApiServerNormal = await http(authBase, "/api/api-server", { token: "s3cret-token" });
  const authApiServerNoToken = await http(authBase, "/api/api-server", { token: null });
  const authApiServerPut = await http(authBase, "/api/api-server", {
    method: "PUT",
    token: ADMIN_AK,
    body: { action: "generate" },
  });
  const authApiServerPutNormal = await http(authBase, "/api/api-server", {
    method: "PUT",
    token: "s3cret-token",
    body: { action: "generate" },
  });
  check(
    "with AGENT_TOKEN set, admin-only settings are readable/modifiable only by admin, report the env override (masked) and reject page-side key changes",
    authApiServer.status === 200 &&
      authApiServer.json?.authEnabled === true &&
      authApiServer.json?.keySource === "env" &&
      authApiServer.json?.envOverride === true &&
      authApiServer.json?.keyPreview === "••••" &&
      authApiServer.json?.adminSource === "env" &&
      authApiServer.json?.adminPreview === `${ADMIN_AK.slice(0, 4)}••••${ADMIN_AK.slice(-4)}` &&
      authApiServer.json?.key === undefined &&
      !authApiServer.text.includes("s3cret-token") &&
      !authApiServer.text.includes(ADMIN_AK) &&
      authApiServerNormal.status === 403 &&
      authApiServerNoToken.status === 401 &&
      authApiServerPut.status === 400 &&
      authApiServerPut.json?.code === "INVALID_COMMAND" &&
      authApiServerPut.json?.message?.includes("AGENT_TOKEN") &&
      authApiServerPutNormal.status === 403,
    JSON.stringify({ settings: authApiServer.json, normal: authApiServerNormal.status, noAuth: authApiServerNoToken.status, put: authApiServerPut.status, putNormal: authApiServerPutNormal.status }),
  );
  const v1NoAuth = await http(authBase, "/v1/models", { token: null });
  const v1ChatNoAuth = await http(authBase, "/v1/chat/completions", {
    method: "POST",
    token: null,
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  check(
    "with AGENT_TOKEN set, /v1 without token is 401 with OpenAI error shape",
    v1NoAuth.status === 401 &&
      v1NoAuth.json?.error?.type === "authentication_error" &&
      v1NoAuth.json?.error?.code === "invalid_api_key" &&
      v1ChatNoAuth.status === 401,
    `${v1NoAuth.status}/${v1ChatNoAuth.status}`,
  );
  const v1WithAuth = await http(authBase, "/v1/models", { token: "s3cret-token" });
  check("with AGENT_TOKEN set, /v1 accepts bearer token", v1WithAuth.status === 200 && v1WithAuth.json?.object === "list", v1WithAuth.text.slice(0, 120));
  const authFwdStart = mcpHttp.requests.length;
  const authFwd = await http(authBase, "/v1/chat/completions", {
    method: "POST",
    token: "s3cret-token",
    headers: { "x-tenant-id": "tenant-auth", "x-corp-token": "Bearer corp-auth" },
    body: { scenario_id: "e2e-all", messages: [{ role: "user", content: "CALL_MCP_HTTP via auth" }], permission_mode: "auto_allow" },
  });
  const authFwdCall = [...mcpHttp.requests.slice(authFwdStart)].reverse().find((r) => r.rpc === "tools/call");
  check(
    "with AGENT_TOKEN set, forwarded request headers reach MCP while the API bearer token is never forwarded",
    authFwd.status === 200 &&
      authFwd.json?.choices?.[0]?.message?.content?.includes("echo:http-hi") &&
      authFwdCall?.headers["x-tenant-id"] === "tenant-auth" &&
      authFwdCall?.headers["x-crm-auth"] === "Bearer corp-auth" &&
      authFwdCall?.headers.authorization === "Bearer static-secret" &&
      !JSON.stringify(authFwdCall?.headers ?? {}).includes("s3cret-token"),
    JSON.stringify({ status: authFwd.status, headers: authFwdCall?.headers }),
  );
  const v1RunsNoAuth = await http(authBase, "/v1/runs", { token: null });
  const v1RunCreateNoAuth = await http(authBase, "/v1/runs", { method: "POST", token: null, body: { input: "hi" } });
  const v1RunsWithAuth = await http(authBase, "/v1/runs", { token: "s3cret-token" });
  const v1StaleRun = await http(authBase, "/v1/runs/run_stale000001", { token: "s3cret-token" });
  check(
    "with AGENT_TOKEN set, /v1/runs requires auth and stale in-progress runs are marked failed on restart",
    v1RunsNoAuth.status === 401 &&
      v1RunsNoAuth.json?.error?.type === "authentication_error" &&
      v1RunCreateNoAuth.status === 401 &&
      v1RunsWithAuth.status === 200 &&
      v1RunsWithAuth.json?.object === "list" &&
      v1RunsWithAuth.json?.data?.some((r) => r.id === "run_stale000001" && r.status === "failed") &&
      v1StaleRun.status === 200 &&
      v1StaleRun.json?.status === "failed" &&
      v1StaleRun.json?.error?.code === "server_restarted" &&
      typeof v1StaleRun.json?.failed_at === "number",
    JSON.stringify({ noAuth: v1RunsNoAuth.status, create: v1RunCreateNoAuth.status, stale: v1StaleRun.json?.status, err: v1StaleRun.json?.error }),
  );
  const wsRejected = await expectWsRejected(`ws://127.0.0.1:${authPort}/ws`);
  check("WS without token is rejected", wsRejected);
  const wsAuthed = await openWs(`ws://127.0.0.1:${authPort}/ws?token=s3cret-token`);
  const subAuth = await wsAuthed.request("session.subscribe", { sessionId, afterSeq: 0 });
  check("WS with query token can subscribe", subAuth.ok === true);
  wsAuthed.close();
  await stopServer(authProc.proc);

  // ======================================================================
  // F02: loopback local bootstrap, rotation, env admin precedence, remote refusal, no baked secrets
  // ======================================================================
  const bootHome = path.join(tmpRoot, "bootstrap-home");
  const bootPort = await freePort();
  const bootBase = `http://127.0.0.1:${bootPort}`;
  const bootProc = await spawnServer(bootPort, { AGENT_HOME: bootHome, AGENT_ADMIN_TOKEN: "", AGENT_TOKEN: "" });
  await waitForHealth(bootBase);
  const bootKeyPath = path.join(bootHome, "local-admin-key.json");
  const bootKeyFile = JSON.parse(await readFile(bootKeyPath, "utf8").catch(() => "{}"));
  const bootKey = typeof bootKeyFile.key === "string" ? bootKeyFile.key : "";
  const bootMode = process.platform === "win32" ? 0o600 : (await stat(bootKeyPath)).mode & 0o777;
  const bootLog = bootProc.stdout();
  const bootFixedAdmin = await http(bootBase, "/api/config", { token: REMOVED_FIXED_AK });
  const bootNoToken = await http(bootBase, "/api/config", { token: null });
  const bootWithKey = await http(bootBase, "/api/config", { token: bootKey });
  const bootSettings = await http(bootBase, "/api/api-server", { token: bootKey });
  check(
    "loopback empty-config first start provisions a 0600 local admin bootstrap key; the removed fixed key is rejected and the key is never logged or echoed",
    bootKey.length >= 24 &&
      bootMode === 0o600 &&
      bootFixedAdmin.status === 401 &&
      bootNoToken.status === 401 &&
      bootWithKey.status === 200 &&
      bootWithKey.json?.accessRole === "admin" &&
      bootSettings.status === 200 &&
      bootSettings.json?.adminSource === "local" &&
      bootSettings.json?.keySource === null &&
      bootSettings.json?.adminPreview === `${bootKey.slice(0, 4)}••••${bootKey.slice(-4)}` &&
      !bootSettings.text.includes(bootKey) &&
      bootLog.includes("local-admin-key.json") &&
      !bootLog.includes(bootKey),
    JSON.stringify({ keyLen: bootKey.length, mode: bootMode.toString(8), fixed: bootFixedAdmin.status, noToken: bootNoToken.status, withKey: bootWithKey.status, settings: bootSettings.json, logged: bootLog.includes("local-admin-key.json") }),
  );

  await stopServer(bootProc.proc);
  await rm(bootKeyPath);
  const bootProc2 = await spawnServer(bootPort, { AGENT_HOME: bootHome, AGENT_ADMIN_TOKEN: "", AGENT_TOKEN: "" });
  await waitForHealth(bootBase);
  const rotatedBootFile = JSON.parse(await readFile(bootKeyPath, "utf8").catch(() => "{}"));
  const rotatedBootKey = typeof rotatedBootFile.key === "string" ? rotatedBootFile.key : "";
  const bootOldKeyAfterRotate = await http(bootBase, "/api/config", { token: bootKey });
  const bootNewKey = await http(bootBase, "/api/config", { token: rotatedBootKey });
  check(
    "deleting the local bootstrap key file and restarting rotates the admin credential (old key rejected, new key accepted)",
    rotatedBootKey.length >= 24 &&
      rotatedBootKey !== bootKey &&
      bootOldKeyAfterRotate.status === 401 &&
      bootNewKey.status === 200 &&
      bootNewKey.json?.accessRole === "admin",
    JSON.stringify({ rotated: rotatedBootKey !== bootKey, oldKey: bootOldKeyAfterRotate.status, newKey: bootNewKey.status }),
  );
  await stopServer(bootProc2.proc);

  const envAdminPort = await freePort();
  const envAdminBase = `http://127.0.0.1:${envAdminPort}`;
  const envAdminToken = `ak_admin_env_${crypto.randomBytes(12).toString("hex")}`;
  const envAdminProc = await spawnServer(envAdminPort, { AGENT_HOME: bootHome, AGENT_ADMIN_TOKEN: envAdminToken, AGENT_TOKEN: "" });
  await waitForHealth(envAdminBase);
  const envAdminSettings = await http(envAdminBase, "/api/api-server", { token: envAdminToken });
  const envAdminCfg = await http(envAdminBase, "/api/config", { token: envAdminToken });
  const localKeyUnderEnv = await http(envAdminBase, "/api/config", { token: rotatedBootKey });
  check(
    "AGENT_ADMIN_TOKEN takes precedence over the local bootstrap key (old local key rejected) and is reported as adminSource=env",
    envAdminSettings.status === 200 &&
      envAdminSettings.json?.adminSource === "env" &&
      envAdminSettings.json?.adminPreview === `${envAdminToken.slice(0, 4)}••••${envAdminToken.slice(-4)}` &&
      !envAdminSettings.text.includes(envAdminToken) &&
      envAdminCfg.status === 200 &&
      envAdminCfg.json?.accessRole === "admin" &&
      localKeyUnderEnv.status === 401,
    JSON.stringify({ settings: envAdminSettings.json, cfg: [envAdminCfg.status, envAdminCfg.json?.accessRole], localKey: localKeyUnderEnv.status }),
  );
  await stopServer(envAdminProc.proc);

  const failHome = path.join(tmpRoot, "remote-refuse-home");
  const failWorkspace = path.join(tmpRoot, "remote-refuse-workspace");
  await mkdir(failWorkspace, { recursive: true });
  const failPort = await freePort();
  const failProc = await spawnServer(failPort, {
    HOST: "0.0.0.0",
    AGENT_HOME: failHome,
    AGENT_WORKSPACE: failWorkspace,
    AGENT_ADMIN_TOKEN: "",
    AGENT_TOKEN: "",
  });
  const failExit = await new Promise((resolve) => {
    if (failProc.proc.exitCode !== null) return resolve(failProc.proc.exitCode);
    failProc.proc.once("exit", (code) => resolve(code));
    setTimeout(() => {
      try {
        failProc.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve("timeout");
    }, 8000);
  });
  const failOutput = `${failProc.stdout()}\n${failProc.stderr()}`;
  check(
    "non-loopback startup without any explicit credential fails fast with a secret-free hint and never provisions a local key",
    failExit !== 0 &&
      failExit !== "timeout" &&
      failOutput.includes("拒绝启动") &&
      failOutput.includes("AGENT_ADMIN_TOKEN") &&
      failOutput.includes("AGENT_TOKEN") &&
      !failOutput.includes(REMOVED_FIXED_AK) &&
      !failOutput.includes(ADMIN_AK) &&
      !(await exists(path.join(failHome, "local-admin-key.json"))),
    JSON.stringify({ exit: failExit, hasHint: failOutput.includes("拒绝启动"), hasEnvName: failOutput.includes("AGENT_ADMIN_TOKEN") }),
  );

  const webDistDir = path.join(root, "packages", "web", "dist");
  const distFiles = [];
  const walkDist = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walkDist(full);
      else distFiles.push(full);
    }
  };
  await walkDist(webDistDir);
  const distHits = [];
  for (const file of distFiles) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text.includes(REMOVED_FIXED_AK) || text.includes(ADMIN_AK) || text.includes("s3cret-token")) distHits.push(path.basename(file));
  }
  check(
    "no fixed or generated credential appears in frontend static artifacts",
    distFiles.length > 0 && distHits.length === 0,
    JSON.stringify({ files: distFiles.length, hits: distHits }),
  );

  // ---------- shutdown ----------
  await stopServer(proc);
  check("server exits cleanly on SIGTERM", proc.exitCode === 0 || proc.exitCode === null, `exit=${proc.exitCode} stderr=${stderr().slice(0, 200)}`);

  const failed = results.filter((r) => !r.ok);
  await writeFile(path.join(here, "results.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2)).catch(() => {});
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log("FAILED:", failed.map((f) => f.name).join(" ; "));
    process.exitCode = 1;
  }
} catch (err) {
  console.error("E2E ERROR:", err);
  process.exitCode = 2;
} finally {
  await cleanup();
}
// If a signal/uncaught handler already took over, it owns the exit code.
if (!exiting) process.exit(process.exitCode ?? 0);
