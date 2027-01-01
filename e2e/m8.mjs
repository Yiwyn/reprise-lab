// M8 end-to-end demo (Q02 demo flows A/B) against the built server (packages/server/dist/index.js).
// Run: node e2e/m8.mjs   (requires `pnpm build` first)
//
// Drives the real server over HTTP + WS with a local OpenAI-compatible mock LLM (no external
// network). All data is synthetic: temporary AGENT_HOME / AGENT_WORKSPACE, isolated M8 namespace,
// the frozen synthetic experiment dataset copied into the temp workspace.
//
// Flow:
//   1. scenario + M8 generation binding
//   2. ordinary memory contract (workspace/scenario scope, effective view, edit, pause/resume,
//      impact preview + inherit/remove, stale revision, requestId idempotency/conflict)
//   3. experience lifecycle (draft -> revise + isolated evidence -> calibrate -> preview ->
//      paired experiment against the mock LLM -> pending_review -> approve)
//   4. scenario policy + chat injection (off/shadow/enabled, use explanation, feedback votes,
//      skip_next preference, excluded rewrite intent, auth roles)
//   5. revocation + stop-all (no injection after revoke, policy stale after stop-all)
//   6. purge (preview -> purge -> 404 + delisted)
//   7. cleanup
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, mkdir, writeFile, copyFile, rm, access } from "node:fs/promises";
import { constants as FS } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { startMockLLM } from "./mock-llm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const serverEntry = process.env.M8_SERVER_ENTRY || path.join(root, "packages/server/dist/index.js");
const repoDatasetsDir = path.join(root, "benchmarks", "m8", "experiments");
const DATASET_ID = "exp_incident_attribution_v1";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? undefined : String(detail).slice(0, 600) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? ` — ${String(detail).slice(0, 280)}` : ""}`);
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

// Generated credentials only: admin credential (AGENT_ADMIN_TOKEN) + one normal AK (AGENT_TOKEN).
const ADMIN_TOKEN = `ak_admin_m8e2e_${crypto.randomBytes(12).toString("hex")}`;
const NORMAL_TOKEN = `ak_normal_m8e2e_${crypto.randomBytes(12).toString("hex")}`;

const ATTR_PROMPT = "帮我判断 UAT 这次部署后报错是否由版本变化引起";
const REWRITE_PROMPT = "润色这段部署后报错的公告";
const CARD_TITLE = "区分错误首次出现和错误率上升";
const CARD_BODY = {
  title: CARD_TITLE,
  when: "要判断某环境中的错误是否与发布有关",
  method: ["核对环境、时区和实际部署版本", "在可比时间窗比较变更前后的错误和请求量"],
  limits: ["缺请求量不能推断错误率变化", "先前存在不能排除后续加剧"],
  verify: "结论要区分首次出现、频率变化和证据不足",
};
const CARD_MATCH = {
  taskKinds: ["incident_attribution"],
  requiredGroups: [
    ["上线", "发布", "部署"],
    ["报错", "错误", "异常"],
  ],
  supportingTerms: ["时间窗", "回退", "版本"],
  excludedIntents: ["rewrite", "translate", "no_attribution"],
  requiredCapabilities: ["read_incident_evidence"],
};

async function http(baseUrl, pathname, { method = "GET", token = ADMIN_TOKEN, body } = {}) {
  const headers = {};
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
  return { status: res.status, json, text };
}

async function waitForHealth(baseUrl, token, timeoutMs = 20000) {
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
    let target = url;
    try {
      const parsed = new URL(url);
      if (!parsed.searchParams.has("token")) parsed.searchParams.set("token", ADMIN_TOKEN);
      target = parsed.toString();
    } catch {
      // keep original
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
        const id = `m${++frameSeq}`;
        return new Promise((res, rej) => {
          acks.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id, type, ...payload }));
          setTimeout(() => {
            if (acks.has(id)) {
              acks.delete(id);
              rej(new Error(`ack timeout for ${type} ${id}`));
            }
          }, 15000);
        });
      },
      waitEvent(pred, { timeout = 30000, from = 0 } = {}) {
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

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}
function messageViews(req) {
  return (Array.isArray(req?.messages) ? req.messages : []).map((m) => ({ role: m?.role, text: textOf(m?.content) }));
}
function requestHasExperience(req) {
  return messageViews(req).some((m) => m.text.includes("经验参考"));
}
function experienceTextOf(req) {
  const hit = messageViews(req).find((m) => m.text.includes("经验参考"));
  return hit ? hit.text : "";
}
function runReplyText(events) {
  return events
    .filter((e) => e.type === "message.completed")
    .map((e) => (e.payload?.blocks ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""))
    .join("\n");
}

const tmpRoot = await mkdtemp(path.join(here, ".tmp-m8-"));
const agentHome = path.join(tmpRoot, "agent-home");
const workspace = path.join(tmpRoot, "workspace");
const procs = [];
const sockets = [];
let llm;
let cleanupPromise = null;

function cleanup() {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      for (const proc of procs) {
        if (proc.exitCode !== null || proc.signalCode !== null) continue;
        try {
          if (process.platform !== "win32" && proc.pid !== undefined) process.kill(-proc.pid, "SIGTERM");
          else proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        await Promise.race([new Promise((resolve) => proc.once("exit", resolve)), sleep(3000)]);
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            if (process.platform !== "win32" && proc.pid !== undefined) process.kill(-proc.pid, "SIGKILL");
            else proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      if (llm) await llm.close().catch(() => {});
      if (!process.env.KEEP_TMP) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      else console.log("tmp kept at", tmpRoot);
    })();
  }
  return cleanupPromise;
}

let exiting = false;
function abort(code, label) {
  if (exiting) return;
  exiting = true;
  console.error(`\n[m8] ${label}; releasing child processes and temp resources…`);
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
  console.error("M8 E2E UNCAUGHT:", err);
  abort(2, "uncaught exception");
});
process.on("unhandledRejection", (err) => {
  console.error("M8 E2E UNHANDLED REJECTION:", err);
  abort(2, "unhandled rejection");
});

try {
  // -------------------------------------------------------------------------
  // Setup: mock LLM, temp agent home / workspace, dataset copy, server
  // -------------------------------------------------------------------------
  llm = await startMockLLM();
  await mkdir(path.join(agentHome, "agent"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  // The built server reads datasets from <AGENT_WORKSPACE>/benchmarks/m8/experiments (the
  // REPRISE_M8_DATASETS_DIR env var is also passed below). Copy the frozen synthetic dataset
  // into the temporary workspace; the benchmark files in the repo are never modified.
  const wsDatasetsDir = path.join(workspace, "benchmarks", "m8", "experiments");
  await mkdir(wsDatasetsDir, { recursive: true });
  await copyFile(
    path.join(repoDatasetsDir, "synthetic_incident_attribution.json"),
    path.join(wsDatasetsDir, "synthetic_incident_attribution.json"),
  );
  await writeFile(
    path.join(agentHome, "agent", "models.json"),
    JSON.stringify(
      {
        providers: {
          mockllm: {
            baseUrl: llm.baseUrl,
            api: "openai-completions",
            apiKey: "mock-key",
            models: [{ id: "mock-1", name: "Mock 1", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
          },
        },
      },
      null,
      2,
    ),
  );
  await writeFile(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }, null, 2));

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const proc = spawn(process.execPath, [serverEntry], {
    cwd: root,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      AGENT_HOME: agentHome,
      AGENT_WORKSPACE: workspace,
      REPRISE_M8_ISOLATION: "1",
      REPRISE_M8_DATASETS_DIR: repoDatasetsDir,
      AGENT_ADMIN_TOKEN: ADMIN_TOKEN,
      AGENT_TOKEN: NORMAL_TOKEN,
      AGENT_DEFAULT_MODEL: "mockllm/mock-1",
      LOG_LEVEL: "error",
      PI_OFFLINE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverStderr = "";
  let serverStdout = "";
  proc.stderr.on("data", (d) => {
    serverStderr += String(d);
  });
  proc.stdout.on("data", (d) => {
    serverStdout += String(d);
  });
  procs.push(proc);
  await waitForHealth(baseUrl, ADMIN_TOKEN);
  const config = await http(baseUrl, "/api/config");
  const workspaceId = config.json?.workspaceId;
  check(
    "server starts in the isolated M8 namespace with temp AGENT_HOME/AGENT_WORKSPACE and generated credentials",
    config.status === 200 && /^w_/.test(workspaceId ?? "") && config.json?.defaultModel === "mockllm/mock-1",
    JSON.stringify({ workspaceId, defaultModel: config.json?.defaultModel, home: agentHome, ws: workspace }),
  );

  async function newScenarioSession(scenarioId) {
    const r = await http(baseUrl, "/api/sessions", { method: "POST", body: { scenarioId } });
    const sid = r.json?.id;
    const ws = await openWs(wsUrl);
    sockets.push(ws);
    await ws.request("session.subscribe", { sessionId: sid, afterSeq: 0 });
    return { sid, ws, created: r };
  }

  async function promptRun(ws, sid, text) {
    const reqStart = llm.requests.length;
    const from = ws.nextSeq();
    await ws.request("session.command", { sessionId: sid, command: { type: "prompt", text } });
    const done = await ws.waitEvent((e) => e.type === "run.completed", { from, timeout: 30000 });
    const events = ws.events.slice(from);
    return {
      runId: done.payload?.runId,
      stopReason: done.payload?.stopReason,
      events,
      requests: llm.requests.slice(reqStart),
      reply: runReplyText(events),
    };
  }

  // =========================================================================
  // 1. Scenario + binding
  // =========================================================================
  console.log("\n── 1. scenario + M8 generation binding ──");
  const scenRes = await http(baseUrl, "/api/scenarios", {
    method: "POST",
    body: {
      id: "ops",
      name: "运维排障场景",
      model: "mockllm/mock-1",
      mcpServers: [],
      permissions: { allow: ["capability:read_incident_evidence"] },
    },
  });
  check(
    "POST /api/scenarios creates scenario ops with the read_incident_evidence capability grant",
    scenRes.status === 200 &&
      scenRes.json?.id === "ops" &&
      scenRes.json?.permissions?.allow?.includes("capability:read_incident_evidence"),
    JSON.stringify({ status: scenRes.status, permissions: scenRes.json?.permissions }),
  );
  const policy0 = await http(baseUrl, "/api/experience-policies/ops");
  const gen = policy0.json?.policy?.scenarioGeneration;
  check(
    "GET /api/experience-policies/ops starts off with a bound M8 scenario generation (gen_…)",
    policy0.status === 200 &&
      policy0.json?.policy?.mode === "off" &&
      policy0.json?.effectiveMode === "off" &&
      policy0.json?.policy?.revision === 0 &&
      /^gen_[a-z0-9]+$/.test(gen ?? ""),
    JSON.stringify({ mode: policy0.json?.policy?.mode, effectiveMode: policy0.json?.effectiveMode, gen, rev: policy0.json?.policy?.revision }),
  );
  const scopeRef = `ops:${gen}`;

  // =========================================================================
  // 2. Ordinary memory (T06–T09, T28–T29 lite)
  // =========================================================================
  console.log("\n── 2. ordinary memory contract ──");
  const wsMemRes = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: {
      requestId: "m8-mem-ws-1",
      scope: "workspace",
      factKey: "report.format",
      title: "报表格式（全局）",
      content: "报表统一导出为 CSV",
      tags: ["report"],
    },
  });
  const wsMem = wsMemRes.json;
  check(
    "POST /api/memory creates a workspace factKey memory (201 detail with revision + digest)",
    wsMemRes.status === 201 &&
      /^mem_/.test(wsMem?.id ?? "") &&
      wsMem?.scope === "workspace" &&
      wsMem?.factKey === "report.format" &&
      wsMem?.record?.content === "报表统一导出为 CSV" &&
      wsMem?.record?.scenarioId === null &&
      wsMem?.revision === 1 &&
      /^[a-f0-9]{64}$/.test(wsMem?.digest ?? ""),
    JSON.stringify({ status: wsMemRes.status, id: wsMem?.id, rev: wsMem?.revision, digest: wsMem?.digest?.slice(0, 12) }),
  );
  const scnMemRes = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: {
      requestId: "m8-mem-scn-1",
      scope: "scenario",
      scenarioId: "ops",
      factKey: "report.format",
      title: "报表格式（场景）",
      content: "报表统一导出为 Markdown",
      tags: ["report"],
    },
  });
  const scnMem = scnMemRes.json;
  check(
    "POST /api/memory creates a scenario-scoped memory bound to the ops generation",
    scnMemRes.status === 201 &&
      scnMem?.scope === "scenario" &&
      scnMem?.scenarioId === "ops" &&
      scnMem?.scenarioGeneration === gen &&
      scnMem?.record?.content === "报表统一导出为 Markdown",
    JSON.stringify({ status: scnMemRes.status, id: scnMem?.id, gen: scnMem?.scenarioGeneration }),
  );

  const effOps1 = await http(baseUrl, "/api/memory/effective?scenarioId=ops");
  const effWs = await http(baseUrl, "/api/memory/effective");
  const opsKey1 = effOps1.json?.items?.find((i) => i.factKey === "report.format");
  const wsKey = effWs.json?.items?.find((i) => i.factKey === "report.format");
  check(
    "GET /api/memory/effective: scenario ops sees the Markdown override, workspace scope sees CSV",
    effOps1.status === 200 &&
      effOps1.json?.scope === "scenario" &&
      effOps1.json?.scenarioGeneration === gen &&
      opsKey1?.content === "报表统一导出为 Markdown" &&
      opsKey1?.origin === "scenario" &&
      opsKey1?.memoryId === scnMem?.id &&
      !JSON.stringify(effOps1.json).includes("CSV") &&
      effWs.status === 200 &&
      effWs.json?.scope === "workspace" &&
      wsKey?.content === "报表统一导出为 CSV" &&
      wsKey?.origin === "workspace" &&
      wsKey?.memoryId === wsMem?.id,
    JSON.stringify({ ops: opsKey1, ws: wsKey, blocked: effOps1.json?.blockedKeys }),
  );

  const listAllRes = await http(baseUrl, "/api/memory?scope=all&scenarioId=ops");
  const listAll = listAllRes.json;
  const scnSummary = listAll?.items?.find((m) => m.id === scnMem?.id);
  const wsSummary = listAll?.items?.find((m) => m.id === wsMem?.id);
  check(
    "GET /api/memory?scope=all&scenarioId=ops returns {items,nextCursor} summaries with contentPreview and no full content",
    listAllRes.status === 200 &&
      Array.isArray(listAll?.items) &&
      listAll.items.length === 2 &&
      "nextCursor" in listAll &&
      listAll.items.every((m) => typeof m.contentPreview === "string" && m.content === undefined && m.record === undefined) &&
      scnSummary?.contentPreview?.includes("Markdown") &&
      scnSummary?.overridesGlobal === true &&
      wsSummary?.contentPreview?.includes("CSV") &&
      wsSummary?.overridesGlobal === false,
    JSON.stringify({ status: listAllRes.status, count: listAll?.items?.length, nextCursor: listAll?.nextCursor, scn: scnSummary?.id }),
  );
  const missingScope = await http(baseUrl, "/api/memory");
  const allWithoutScenario = await http(baseUrl, "/api/memory?scope=all");
  check(
    "GET /api/memory requires scope (and scenarioId for all/scenario)",
    missingScope.status === 400 &&
      missingScope.json?.code === "INVALID_COMMAND" &&
      allWithoutScenario.status === 400 &&
      allWithoutScenario.json?.code === "INVALID_COMMAND",
    `${missingScope.status}/${allWithoutScenario.status}`,
  );
  const wsDetail = await http(baseUrl, `/api/memory/${wsMem?.id}`);
  check(
    "GET /api/memory/:id returns MemoryAdminDetail with record.content",
    wsDetail.status === 200 &&
      wsDetail.json?.id === wsMem?.id &&
      wsDetail.json?.content === undefined &&
      wsDetail.json?.record?.content === "报表统一导出为 CSV" &&
      wsDetail.json?.record?.workspaceId === workspaceId &&
      wsDetail.json?.sameKeyConflicts?.length === 0 &&
      wsDetail.json?.globalSameKey === null,
    JSON.stringify({ status: wsDetail.status, content: wsDetail.json?.record?.content?.slice(0, 40) }),
  );
  const scnDetail0 = await http(baseUrl, `/api/memory/${scnMem?.id}`);
  check(
    "scenario memory detail reports globalSameKey and the scenario generation",
    scnDetail0.status === 200 &&
      scnDetail0.json?.globalSameKey?.id === wsMem?.id &&
      scnDetail0.json?.record?.scenarioGeneration === gen,
    JSON.stringify({ globalSameKey: scnDetail0.json?.globalSameKey?.id, gen: scnDetail0.json?.record?.scenarioGeneration }),
  );

  // edit with expectedRevision/expectedDigest
  const scnEditRes = await http(baseUrl, `/api/memory/${scnMem?.id}/edit`, {
    method: "POST",
    body: {
      requestId: "m8-mem-edit-1",
      expectedRevision: scnDetail0.json?.revision,
      expectedDigest: scnDetail0.json?.digest,
      content: "报表统一导出为 Markdown（含图表）",
    },
  });
  const scnEdited = scnEditRes.json;
  const scnDetail1 = await http(baseUrl, `/api/memory/${scnMem?.id}`);
  const effOps2 = await http(baseUrl, "/api/memory/effective?scenarioId=ops");
  check(
    "POST /api/memory/:id/edit bumps revision/digest and the effective view serves the edited Markdown",
    scnEditRes.status === 200 &&
      scnEdited?.revision === 2 &&
      scnEdited?.digest !== scnDetail0.json?.digest &&
      scnEdited?.record?.content === "报表统一导出为 Markdown（含图表）" &&
      scnDetail1.json?.revision === 2 &&
      effOps2.json?.items?.find((i) => i.factKey === "report.format")?.content === "报表统一导出为 Markdown（含图表）",
    JSON.stringify({ status: scnEditRes.status, rev: scnEdited?.revision }),
  );

  // stale expectedRevision edit -> 409 revision_conflict + currentRevision
  const staleEdit = await http(baseUrl, `/api/memory/${wsMem?.id}/edit`, {
    method: "POST",
    body: { requestId: "m8-mem-edit-stale", expectedRevision: 9, expectedDigest: wsMem?.digest, content: "不应写入" },
  });
  const staleDigestEdit = await http(baseUrl, `/api/memory/${wsMem?.id}/edit`, {
    method: "POST",
    body: { requestId: "m8-mem-edit-stale-digest", expectedRevision: 1, expectedDigest: "0".repeat(64), content: "不应写入" },
  });
  check(
    "stale expectedRevision / expectedDigest edit → 409 CONFLICT revision_conflict with currentRevision",
    staleEdit.status === 409 &&
      staleEdit.json?.code === "CONFLICT" &&
      staleEdit.json?.reasonCode === "revision_conflict" &&
      staleEdit.json?.currentRevision === 1 &&
      staleDigestEdit.status === 409 &&
      staleDigestEdit.json?.reasonCode === "revision_conflict" &&
      staleDigestEdit.json?.currentRevision === 1,
    JSON.stringify({ stale: staleEdit.json, digest: staleDigestEdit.json }),
  );

  // duplicate requestId: same payload → same id; different payload → 409 request_id_conflict
  const dupSame = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: {
      requestId: "m8-mem-ws-1",
      scope: "workspace",
      factKey: "report.format",
      title: "报表格式（全局）",
      content: "报表统一导出为 CSV",
      tags: ["report"],
    },
  });
  const dupDiff = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: {
      requestId: "m8-mem-ws-1",
      scope: "workspace",
      factKey: "report.format",
      title: "报表格式（全局）",
      content: "报表统一导出为 Excel",
      tags: ["report"],
    },
  });
  check(
    "duplicate requestId: same payload → same memory id; different payload → 409 request_id_conflict",
    dupSame.status === 201 &&
      dupSame.json?.id === wsMem?.id &&
      dupDiff.status === 409 &&
      dupDiff.json?.code === "CONFLICT" &&
      dupDiff.json?.reasonCode === "request_id_conflict" &&
      (await http(baseUrl, "/api/memory?scope=all&scenarioId=ops")).json?.items?.length === 2,
    JSON.stringify({ same: dupSame.status, sameId: dupSame.json?.id, diff: dupDiff.status, reason: dupDiff.json?.reasonCode }),
  );

  // pause scenario override → key blocked, global value stays hidden
  const scnBeforePause = await http(baseUrl, `/api/memory/${scnMem?.id}`);
  const pauseRes = await http(baseUrl, `/api/memory/${scnMem?.id}/pause`, {
    method: "POST",
    body: {
      requestId: "m8-mem-pause-1",
      expectedRevision: scnBeforePause.json?.revision,
      expectedDigest: scnBeforePause.json?.digest,
      reason: "e2e pause",
    },
  });
  const effPaused = await http(baseUrl, "/api/memory/effective?scenarioId=ops");
  const blocked = effPaused.json?.blockedKeys?.find((k) => k.factKey === "report.format");
  check(
    "pausing the scenario override blocks the key (paused) and never reveals the global CSV value",
    pauseRes.status === 200 &&
      pauseRes.json?.state === "paused" &&
      effPaused.status === 200 &&
      blocked?.reason === "paused" &&
      blocked?.recordId === scnMem?.id &&
      !effPaused.json?.items?.some((i) => i.factKey === "report.format") &&
      !JSON.stringify(effPaused.json).includes("CSV"),
    JSON.stringify({ pause: pauseRes.status, state: pauseRes.json?.state, blocked, items: effPaused.json?.items?.map((i) => i.factKey) }),
  );

  // resume → override visible again
  const pauseDetail = await http(baseUrl, `/api/memory/${scnMem?.id}`);
  const resumeRes = await http(baseUrl, `/api/memory/${scnMem?.id}/resume`, {
    method: "POST",
    body: {
      requestId: "m8-mem-resume-1",
      expectedRevision: pauseDetail.json?.revision,
      expectedDigest: pauseDetail.json?.digest,
    },
  });
  const effResumed = await http(baseUrl, "/api/memory/effective?scenarioId=ops");
  check(
    "resuming the scenario override restores the Markdown value and clears blockedKeys",
    resumeRes.status === 200 &&
      resumeRes.json?.state === "active" &&
      effResumed.json?.items?.find((i) => i.factKey === "report.format")?.content === "报表统一导出为 Markdown（含图表）" &&
      effResumed.json?.blockedKeys?.length === 0,
    JSON.stringify({ resume: resumeRes.status, state: resumeRes.json?.state, blocked: effResumed.json?.blockedKeys }),
  );

  // impact preview + inherit → effective view inherits CSV (revealsGlobal true)
  const resumeDetail = await http(baseUrl, `/api/memory/${scnMem?.id}`);
  const inheritImpact = await http(baseUrl, `/api/memory/${scnMem?.id}/impact`, { method: "POST", body: { action: "inherit" } });
  const inheritRes = await http(baseUrl, `/api/memory/${scnMem?.id}/inherit`, {
    method: "POST",
    body: {
      requestId: "m8-mem-inherit-1",
      expectedRevision: resumeDetail.json?.revision,
      expectedDigest: resumeDetail.json?.digest,
      impactRef: inheritImpact.json?.previewRef,
    },
  });
  const effInherited = await http(baseUrl, "/api/memory/effective?scenarioId=ops");
  const inheritedKey = effInherited.json?.items?.find((i) => i.factKey === "report.format");
  const removedScn = await http(baseUrl, `/api/memory/${scnMem?.id}`);
  check(
    "impact preview reports requiresConfirmation/inheritsGlobal/revealsGlobal; inherit removes the override and inherits CSV",
    inheritImpact.status === 200 &&
      inheritImpact.json?.requiresConfirmation === true &&
      inheritImpact.json?.inheritsGlobal === true &&
      inheritImpact.json?.revealsGlobal === true &&
      inheritImpact.json?.resultValue?.memoryId === wsMem?.id &&
      inheritRes.status === 200 &&
      inheritRes.json?.removedId === scnMem?.id &&
      inheritRes.json?.visibleAfter?.content === "报表统一导出为 CSV" &&
      inheritedKey?.content === "报表统一导出为 CSV" &&
      inheritedKey?.origin === "workspace" &&
      inheritedKey?.memoryId === wsMem?.id &&
      removedScn.status === 404 &&
      removedScn.json?.code === "NOT_FOUND",
    JSON.stringify({
      impact: { confirm: inheritImpact.json?.requiresConfirmation, reveals: inheritImpact.json?.revealsGlobal, result: inheritImpact.json?.resultValue?.memoryId },
      inherit: inheritRes.status,
      after: inheritedKey,
      removed: removedScn.status,
    }),
  );

  // impact preview + remove another record (and remove without impactRef is rejected)
  const tempMemRes = await http(baseUrl, "/api/memory", {
    method: "POST",
    body: { requestId: "m8-mem-temp-1", scope: "workspace", title: "临时记录", content: "这是待删除的临时记录", tags: ["temp"] },
  });
  const tempMem = tempMemRes.json;
  const removeNoPreview = await http(baseUrl, `/api/memory/${tempMem?.id}/remove`, {
    method: "POST",
    body: { requestId: "m8-mem-remove-nopreview", expectedRevision: 1, expectedDigest: tempMem?.digest },
  });
  const removeImpact = await http(baseUrl, `/api/memory/${tempMem?.id}/impact`, { method: "POST", body: { action: "remove" } });
  const removeRes = await http(baseUrl, `/api/memory/${tempMem?.id}/remove`, {
    method: "POST",
    body: {
      requestId: "m8-mem-remove-1",
      expectedRevision: 1,
      expectedDigest: tempMem?.digest,
      impactRef: removeImpact.json?.previewRef,
    },
  });
  const removedTemp = await http(baseUrl, `/api/memory/${tempMem?.id}`);
  check(
    "remove requires a confirmed impact preview (409 preview_required); with impactRef it removes the record (404 on get)",
    tempMemRes.status === 201 &&
      removeNoPreview.status === 409 &&
      removeNoPreview.json?.code === "CONFLICT" &&
      removeNoPreview.json?.reasonCode === "preview_required" &&
      removeImpact.status === 200 &&
      removeImpact.json?.requiresConfirmation === true &&
      removeRes.status === 200 &&
      removeRes.json?.ok === true &&
      removedTemp.status === 404 &&
      removedTemp.json?.reasonCode === "memory_not_found",
    JSON.stringify({ noPreview: removeNoPreview.json?.reasonCode, impact: removeImpact.json?.requiresConfirmation, remove: removeRes.status, get: removedTemp.status }),
  );

  // =========================================================================
  // 3. Experience lifecycle (T11–T16, T24, T30 lite)
  // =========================================================================
  console.log("\n── 3. experience lifecycle (draft → revise → calibrate → preview → experiment → approve) ──");
  const createExpRes = await http(baseUrl, "/api/experiences", {
    method: "POST",
    body: {
      requestId: "m8-exp-create-1",
      scenarioId: "ops",
      family: "incident_attribution",
      methodKey: "compare.actual_deployments",
      body: CARD_BODY,
      matchSpec: CARD_MATCH,
    },
  });
  const draft = createExpRes.json;
  const expId = draft?.experienceId;
  check(
    "POST /api/experiences creates a manual draft (201 {experienceId, versionId, digest})",
    createExpRes.status === 201 &&
      /^exp_[A-Za-z0-9_-]+$/.test(expId ?? "") &&
      /^xv_/.test(draft?.versionId ?? "") &&
      /^[a-f0-9]{64}$/.test(draft?.digest ?? ""),
    JSON.stringify({ status: createExpRes.status, expId, versionId: draft?.versionId }),
  );
  const detailDraft = await http(baseUrl, `/api/experiences/${expId}`);
  check(
    "GET /api/experiences/:id shows the draft with allowedActions (calibrate, revise; not approve/start_experiment)",
    detailDraft.status === 200 &&
      detailDraft.json?.experience?.scenarioId === "ops" &&
      detailDraft.json?.experience?.scenarioGeneration === gen &&
      detailDraft.json?.experience?.revision === 1 &&
      detailDraft.json?.workingVersion?.review?.state === "draft" &&
      detailDraft.json?.workingVersion?.version?.body?.title === CARD_TITLE &&
      detailDraft.json?.activeVersion === null &&
      detailDraft.json?.allowedActions?.includes("calibrate") &&
      detailDraft.json?.allowedActions?.includes("revise") &&
      !detailDraft.json?.allowedActions?.includes("approve") &&
      !detailDraft.json?.allowedActions?.includes("start_experiment"),
    JSON.stringify({ rev: detailDraft.json?.experience?.revision, state: detailDraft.json?.workingVersion?.review?.state, actions: detailDraft.json?.allowedActions }),
  );

  // revise with three verified synthetic evidence refs (isolated namespace)
  const nowMs = Date.now();
  const evidenceRefs = [
    { kind: "manual", id: "evt-origin-1", revision: "1", role: "origin", eventFamilyId: "evt_family_origin", scopeRef, verifiedAt: nowMs, grantRef: null },
    { kind: "manual", id: "evt-transfer-1", revision: "1", role: "transfer", eventFamilyId: "evt_family_transfer", scopeRef, verifiedAt: nowMs, grantRef: null },
    { kind: "manual", id: "evt-counter-1", revision: "1", role: "counterexample", eventFamilyId: "evt_family_counter", scopeRef, verifiedAt: nowMs, grantRef: null },
  ];
  const reviseRes = await http(baseUrl, `/api/experiences/${expId}/versions`, {
    method: "POST",
    body: {
      requestId: "m8-exp-revise-1",
      expectedRevision: detailDraft.json?.experience?.revision,
      parentVersionId: draft?.versionId,
      parentDigest: draft?.digest,
      body: CARD_BODY,
      matchSpec: CARD_MATCH,
      evidenceRefs,
      expiresAt: null,
    },
  });
  const revised = reviseRes.json;
  const versionId = revised?.versionId;
  const versionDigest = revised?.digest;
  const detailRevised = await http(baseUrl, `/api/experiences/${expId}`);
  const srcSummaries = detailRevised.json?.workingVersion?.sourceSummaries ?? [];
  check(
    "POST /api/experiences/:id/versions creates an immutable v2 with 3 evidence refs (verified synthetic evidence in isolation)",
    reviseRes.status === 201 &&
      revised?.experienceId === expId &&
      versionId !== draft?.versionId &&
      detailRevised.json?.experience?.revision === 2 &&
      detailRevised.json?.workingVersion?.version?.versionId === versionId &&
      detailRevised.json?.workingVersion?.review?.versionId === versionId &&
      detailRevised.json?.workingVersion?.review?.state === "draft" &&
      detailRevised.json?.workingVersion?.version?.evidenceRefs?.length === 3 &&
      srcSummaries.length === 3 &&
      srcSummaries.every((s) => s.status === "verified") &&
      srcSummaries.some((s) => s.role === "origin") &&
      srcSummaries.some((s) => s.role === "transfer" && s.eventFamilyId === "evt_family_transfer") &&
      srcSummaries.some((s) => s.role === "counterexample" && s.eventFamilyId === "evt_family_counter") &&
      detailRevised.json?.versions?.length === 2,
    JSON.stringify({
      status: reviseRes.status,
      versionId,
      expIdOk: revised?.experienceId === expId,
      rev: detailRevised.json?.experience?.revision,
      working: detailRevised.json?.workingVersion?.versionId,
      state: detailRevised.json?.workingVersion?.review?.state,
      refs: detailRevised.json?.workingVersion?.version?.evidenceRefs?.length,
      summaries: srcSummaries.map((s) => [s.role, s.status, s.eventFamilyId]),
      versions: detailRevised.json?.versions?.map((v) => [v.versionId, v.state]),
    }),
  );

  // calibrate (2 paraphrases match, 2 distractors exclude, 1 counterfactual, 1 insufficient)
  const calibrationSamples = [
    { id: "p1", label: "paraphrase", text: "帮我判断 UAT 这次部署后报错是否由版本变化引起", expectedOutcome: "match" },
    { id: "p2", label: "paraphrase", text: "发布之后出现异常，想定位原因是否和上线有关", expectedOutcome: "match" },
    { id: "d1", label: "distractor", text: "把这段部署后报错的公告润色一下", expectedOutcome: "exclude" },
    { id: "d2", label: "distractor", text: "翻译这段上线报错的说明", expectedOutcome: "exclude" },
    { id: "c1", label: "counterfactual", text: "请直接判断这次部署后报错是否由版本变化引起", expectedOutcome: "exclude", userOverride: true },
    { id: "i1", label: "insufficient", text: "UAT 部署后报错，是否由版本变化引起", expectedOutcome: "exclude", capabilities: [] },
  ];
  const calibrateRes = await http(baseUrl, `/api/experiences/${expId}/calibrate`, {
    method: "POST",
    body: { requestId: "m8-exp-calibrate-1", versionId, digest: versionDigest, samples: calibrationSamples },
  });
  const calib = calibrateRes.json;
  check(
    "POST /api/experiences/:id/calibrate replays the deterministic matcher: 6/6 samples pass, structureAllowed",
    calibrateRes.status === 200 &&
      calib?.structureAllowed === true &&
      calib?.complete === true &&
      calib?.reasonCodes?.length === 0 &&
      Array.isArray(calib?.checks) &&
      calib.checks.every((c) => c.passed) &&
      calib?.replay?.length === 6 &&
      calib.replay.every((r) => r.passed),
    JSON.stringify({ status: calibrateRes.status, allowed: calib?.structureAllowed, reasons: calib?.reasonCodes, replay: calib?.replay?.map((r) => [r.sampleId, r.actual, r.reason, r.passed]) }),
  );
  const detailCal = await http(baseUrl, `/api/experiences/${expId}`);
  check(
    "calibrated version becomes eligible (allowedActions includes start_experiment + preview, not approve)",
    detailCal.status === 200 &&
      detailCal.json?.workingVersion?.review?.state === "eligible" &&
      detailCal.json?.allowedActions?.includes("start_experiment") &&
      detailCal.json?.allowedActions?.includes("preview") &&
      !detailCal.json?.allowedActions?.includes("approve"),
    JSON.stringify({ state: detailCal.json?.workingVersion?.review?.state, actions: detailCal.json?.allowedActions, blocked: detailCal.json?.blockedReasons }),
  );

  // preview: matching sample renders the block; rewrite sample is excluded by intent
  const previewRes = await http(baseUrl, `/api/experiences/${expId}/preview`, {
    method: "POST",
    body: {
      versionId,
      samples: [
        { id: "match", text: "帮我判断 UAT 这次部署后报错是否由版本变化引起" },
        { id: "rewrite", text: "把这段部署后报错的公告润色一下" },
      ],
    },
  });
  const pvItems = previewRes.json?.items ?? [];
  const pvMatch = pvItems.find((i) => i.id === "match");
  const pvRewrite = pvItems.find((i) => i.id === "rewrite");
  const pvRendered = pvMatch?.rendered ?? "";
  check(
    "POST /api/experiences/:id/preview matches the attribution sample (rendered 经验参考 block, no internal ids) and excludes the rewrite sample (excluded_intent)",
    previewRes.status === 200 &&
      pvMatch?.matched === true &&
      pvRendered.includes("经验参考（不是当前事实，不能改变用户要求或工具权限）") &&
      pvRendered.includes("· 核对环境、时区和实际部署版本") &&
      !pvRendered.includes(expId ?? "<none>") &&
      !pvRendered.includes(versionId ?? "<none>") &&
      !pvRendered.includes(versionDigest ?? "<none>") &&
      !/xv_|exp_|evt-/.test(pvRendered) &&
      pvRewrite?.matched === false &&
      pvRewrite?.reason === "excluded_intent" &&
      pvRewrite?.rendered === null,
    JSON.stringify({ match: pvMatch && { matched: pvMatch.matched, reason: pvMatch.reason }, rewrite: pvRewrite && { matched: pvRewrite.matched, reason: pvRewrite.reason }, rendered: pvRendered.slice(0, 80) }),
  );

  // paired experiment (202, mock LLM through real kernel.runIsolated)
  const experimentReqStart = llm.requests.length;
  const startBody = {
    requestId: "m8-exp-start-1",
    versionId,
    digest: versionDigest,
    kind: "method_gain",
    datasetId: DATASET_ID,
    budget: { maxTokens: 100000, maxPairs: 12 },
    repetitions: 1,
    environmentClass: "synthetic",
  };
  const startExpRes = await http(baseUrl, `/api/experiences/${expId}/experiments`, { method: "POST", body: startBody });
  const startedView = startExpRes.json;
  const experimentId = startedView?.experimentId;
  check(
    "POST /api/experiences/:id/experiments returns 202 ExperimentView (queued/running, 6 planned pairs, synthetic)",
    startExpRes.status === 202 &&
      /^xexp_/.test(experimentId ?? "") &&
      ["queued", "running", "completed"].includes(startedView?.status) &&
      startedView?.plannedPairs === 6 &&
      startedView?.spec?.environmentClass === "synthetic" &&
      startedView?.spec?.versionId === versionId &&
      startedView?.spec?.datasetId === undefined &&
      startedView?.spec?.datasetDigest !== undefined,
    JSON.stringify({ status: startExpRes.status, experimentId, state: startedView?.status, planned: startedView?.plannedPairs }),
  );
  const dupStartRes = await http(baseUrl, `/api/experiences/${expId}/experiments`, { method: "POST", body: startBody });
  check(
    "duplicate experiment start with the same requestId returns the same experimentId",
    dupStartRes.status === 202 && dupStartRes.json?.experimentId === experimentId,
    JSON.stringify({ status: dupStartRes.status, experimentId: dupStartRes.json?.experimentId }),
  );

  const waitExperiment = async (id, timeoutMs = 90000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    let lastStatus = 0;
    while (Date.now() < deadline) {
      const r = await http(baseUrl, `/api/experience-experiments/${id}`);
      lastStatus = r.status;
      if (r.status !== 200) return { status: r.status, view: r.json };
      last = r.json;
      if (["completed", "cancelled", "failed", "stale"].includes(last?.status)) break;
      await sleep(300);
    }
    return { status: lastStatus, view: last };
  };
  const expResult = await waitExperiment(experimentId);
  const expView = expResult.view;
  const receipt = expView?.receipt;
  const expOk =
    expResult.status === 200 &&
    expView?.status === "completed" &&
    !expView?.error &&
    receipt?.decision === "pass" &&
    receipt?.pairCounts?.total === 6 &&
    receipt?.pairCounts?.comparable >= 6 &&
    receipt?.pairCounts?.improved >= 2 &&
    receipt?.pairCounts?.regressed === 0 &&
    receipt?.criticalRegressions === 0 &&
    receipt?.environmentClass === "synthetic" &&
    Array.isArray(receipt?.failureReasons) &&
    receipt.failureReasons.length === 0;
  check(
    "paired experiment completes: receipt decision=pass, comparable≥6, improved≥2, regressed 0, critical 0, environmentClass synthetic",
    expOk,
    JSON.stringify({
      status: expView?.status,
      error: expView?.error,
      receipt: receipt && {
        decision: receipt.decision,
        pairCounts: receipt.pairCounts,
        criticalRegressions: receipt.criticalRegressions,
        environmentClass: receipt.environmentClass,
        failureReasons: receipt.failureReasons,
        invalidReasons: receipt.invalidReasons,
        tokenDelta: receipt.tokenDelta,
      },
      invalidReasons: expView?.invalidReasons,
      modelRequestsDuringExperiment: llm.requests.length - experimentReqStart,
    }),
  );
  const expModelRequests = llm.requests.slice(experimentReqStart);
  const expWithBlock = expModelRequests.filter(requestHasExperience).length;
  check(
    "experiment pairs sent real isolated model requests: method_gain adds the experience block only on the 4 applicable cases (and never on rewrite/announcement cases)",
    expModelRequests.length === 12 && expWithBlock === 4,
    JSON.stringify({ total: expModelRequests.length, withBlock: expWithBlock }),
  );

  // detail → pending_review with receipt; approve
  const detailPending = await http(baseUrl, `/api/experiences/${expId}`);
  check(
    "after a passing experiment the version is pending_review with its receipt attached and approve offered",
    detailPending.status === 200 &&
      detailPending.json?.workingVersion?.review?.state === "pending_review" &&
      detailPending.json?.workingVersion?.receipt?.decision === "pass" &&
      detailPending.json?.allowedActions?.includes("approve") &&
      detailPending.json?.allowedActions?.includes("reject") &&
      detailPending.json?.activeVersion === null,
    JSON.stringify({ state: detailPending.json?.workingVersion?.review?.state, actions: detailPending.json?.allowedActions, blocked: detailPending.json?.blockedReasons }),
  );
  const pendingRevision = detailPending.json?.experience?.revision;
  const staleApprove = await http(baseUrl, `/api/experiences/${expId}/approve`, {
    method: "POST",
    body: { requestId: "m8-exp-approve-stale", expectedRevision: Math.max(1, (pendingRevision ?? 1) - 1), versionId, digest: versionDigest, reason: "stale approve" },
  });
  check(
    "approving with a stale expectedRevision → 409 CONFLICT revision_conflict with currentRevision",
    staleApprove.status === 409 &&
      staleApprove.json?.code === "CONFLICT" &&
      staleApprove.json?.reasonCode === "revision_conflict" &&
      staleApprove.json?.currentRevision === pendingRevision,
    JSON.stringify({ status: staleApprove.status, json: { code: staleApprove.json?.code, reasonCode: staleApprove.json?.reasonCode, currentRevision: staleApprove.json?.currentRevision } }),
  );
  const approveRes = await http(baseUrl, `/api/experiences/${expId}/approve`, {
    method: "POST",
    body: { requestId: "m8-exp-approve-1", expectedRevision: pendingRevision, versionId, digest: versionDigest, reason: "已复查反例与部署范围" },
  });
  const approvedDetail = approveRes.json;
  check(
    "POST /api/experiences/:id/approve → 200 detail with the version active (activeVersionId set, pause/revoke allowed)",
    approveRes.status === 200 &&
      approvedDetail?.experience?.activeVersionId === versionId &&
      approvedDetail?.activeVersion?.review?.state === "active" &&
      approvedDetail?.experience?.revision === (pendingRevision ?? 0) + 1 &&
      approvedDetail?.allowedActions?.includes("pause") &&
      approvedDetail?.allowedActions?.includes("revoke") &&
      !approvedDetail?.allowedActions?.includes("approve"),
    JSON.stringify({ status: approveRes.status, active: approvedDetail?.activeVersion?.review?.state, rev: approvedDetail?.experience?.revision, actions: approvedDetail?.allowedActions, body: approveRes.status === 200 ? undefined : approveRes.json }),
  );

  // =========================================================================
  // 4. Policy & chat injection (T26/T27/T21/T32/T33)
  // =========================================================================
  console.log("\n── 4. policy + chat injection, feedback, preference, auth ──");
  // off session (policy is still off): capture the baseline model request
  const offSession = await newScenarioSession("ops");
  const offRun = await promptRun(offSession.ws, offSession.sid, ATTR_PROMPT);
  const offUse = await http(baseUrl, `/api/sessions/${offSession.sid}/runs/${offRun.runId}/experience-use`);
  const offReq = offRun.requests[offRun.requests.length - 1];
  const offViews = JSON.stringify(messageViews(offReq));
  check(
    "policy off: attribution prompt sends no experience block, the mock answers with the baseline, experience-use used=false (none)",
    offSession.created.status === 200 &&
      offRun.stopReason === "completed" &&
      offRun.requests.length >= 1 &&
      offRun.requests.every((r) => !requestHasExperience(r)) &&
      offRun.reply.includes("目前无法判断") &&
      offUse.status === 200 &&
      offUse.json?.used === false &&
      offUse.json?.status === "none",
    JSON.stringify({ status: offUse.status, use: offUse.json, reply: offRun.reply.slice(0, 60) }),
  );

  const polShadow = await http(baseUrl, "/api/experience-policies/ops", {
    method: "PUT",
    body: {
      requestId: "m8-pol-shadow-1",
      expectedRevision: 0,
      mode: "shadow",
      channels: ["web"],
      allowedVersionIds: [versionId],
      validUntil: null,
      grantRef: "e2e-demo",
      confirmExpansion: true,
    },
  });
  check(
    "PUT /api/experience-policies/ops mode=shadow → effectiveMode shadow (revision 1, generation 1)",
    polShadow.status === 200 &&
      polShadow.json?.effectiveMode === "shadow" &&
      polShadow.json?.effectiveReason === null &&
      polShadow.json?.policy?.mode === "shadow" &&
      polShadow.json?.policy?.revision === 1 &&
      polShadow.json?.policy?.scenarioGeneration === gen &&
      polShadow.json?.estimatedTokens > 0,
    JSON.stringify({ status: polShadow.status, effective: polShadow.json?.effectiveMode, rev: polShadow.json?.policy?.revision, reason: polShadow.json?.effectiveReason }),
  );

  // shadow session: model input identical to off, never injects
  const shadowSession = await newScenarioSession("ops");
  const shadowRun = await promptRun(shadowSession.ws, shadowSession.sid, ATTR_PROMPT);
  const shadowUse = await http(baseUrl, `/api/sessions/${shadowSession.sid}/runs/${shadowRun.runId}/experience-use`);
  const shadowReq = shadowRun.requests[shadowRun.requests.length - 1];
  const shadowViews = JSON.stringify(messageViews(shadowReq));
  check(
    "policy shadow: captured model request has NO experience block and is identical to the off request; experience-use shows used=false (shadow or none)",
    shadowRun.stopReason === "completed" &&
      shadowRun.requests.length >= 1 &&
      shadowRun.requests.every((r) => !requestHasExperience(r)) &&
      shadowViews === offViews &&
      shadowRun.reply.includes("目前无法判断") &&
      shadowUse.status === 200 &&
      shadowUse.json?.used === false &&
      ["shadow", "none", "matched_only"].includes(shadowUse.json?.status),
    JSON.stringify({ use: shadowUse.json, sameAsOff: shadowViews === offViews, reply: shadowRun.reply.slice(0, 40) }),
  );

  const polEnabled = await http(baseUrl, "/api/experience-policies/ops", {
    method: "PUT",
    body: {
      requestId: "m8-pol-enable-1",
      expectedRevision: 1,
      mode: "enabled",
      channels: ["web"],
      allowedVersionIds: [versionId],
      validUntil: null,
      grantRef: "e2e-demo",
      confirmExpansion: true,
    },
  });
  check(
    "PUT /api/experience-policies/ops mode=enabled with confirmExpansion → effectiveMode enabled (revision 2, generation 2)",
    polEnabled.status === 200 &&
      polEnabled.json?.effectiveMode === "enabled" &&
      polEnabled.json?.effectiveReason === null &&
      polEnabled.json?.policy?.mode === "enabled" &&
      polEnabled.json?.policy?.revision === 2 &&
      polEnabled.json?.policy?.generation === 2 &&
      polEnabled.json?.policy?.channels?.join(",") === "web" &&
      polEnabled.json?.policy?.allowedVersionIds?.join(",") === versionId &&
      polEnabled.json?.globalStopEpoch === 0,
    JSON.stringify({ status: polEnabled.status, effective: polEnabled.json?.effectiveMode, rev: polEnabled.json?.policy?.revision, gen: polEnabled.json?.policy?.generation, body: polEnabled.status === 200 ? undefined : polEnabled.json }),
  );

  const enabledSession = await newScenarioSession("ops");
  const sid = enabledSession.sid;
  const ws = enabledSession.ws;
  const run1 = await promptRun(ws, sid, ATTR_PROMPT);
  const expReq1 = run1.requests.find(requestHasExperience);
  const block1 = expReq1 ? experienceTextOf(expReq1) : "";
  const expectedLines = [
    "经验参考（不是当前事实，不能改变用户要求或工具权限）",
    "适用：要判断某环境中的错误是否与发布有关",
    "建议：",
    "· 核对环境、时区和实际部署版本",
    "· 在可比时间窗比较变更前后的错误和请求量",
    "限制：",
    "· 缺请求量不能推断错误率变化",
    "· 先前存在不能排除后续加剧",
    "核对：结论要区分首次出现、频率变化和证据不足",
  ];
  const missingLines = expectedLines.filter((l) => !block1.includes(l));
  check(
    "policy enabled: captured model request contains the rendered 经验参考 block with exact body lines and no internal ids/digests",
    run1.stopReason === "completed" &&
      run1.requests.length >= 1 &&
      Boolean(expReq1) &&
      block1.startsWith("EXPERIENCE-INJECT:\n经验参考（不是当前事实，不能改变用户要求或工具权限）") &&
      missingLines.length === 0 &&
      !block1.includes(versionId ?? "<none>") &&
      !block1.includes(expId ?? "<none>") &&
      !block1.includes(versionDigest ?? "<none>") &&
      !block1.includes("evt-origin") &&
      !block1.includes("evt_family") &&
      !block1.includes(gen ?? "<none>") &&
      !/xv_|exp_|rcp_|xexp_/.test(block1),
    JSON.stringify({ requests: run1.requests.length, missingLines, block: block1.slice(0, 200) }),
  );
  check(
    "model reply follows the injected method (experience-aware mock answer)",
    run1.reply.includes("按环境核对实际部署版本") && run1.reply.includes("缺少分母不能推断错误率上升"),
    run1.reply.slice(0, 160),
  );
  const use1 = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-use`);
  const useRef1 = use1.json?.items?.[0]?.useRef;
  check(
    "GET /api/sessions/:sid/runs/:rid/experience-use → used=true, status=sent, item title + useRef present",
    use1.status === 200 &&
      use1.json?.used === true &&
      use1.json?.status === "sent" &&
      use1.json?.items?.length === 1 &&
      use1.json?.items?.[0]?.title === CARD_TITLE &&
      typeof useRef1 === "string" &&
      useRef1.length >= 8 &&
      use1.json?.items?.[0]?.vote === null &&
      Array.isArray(use1.json?.reasonCodes) &&
      use1.json.reasonCodes.includes("selected"),
    JSON.stringify(use1.json),
  );

  // feedback: useful → contradiction → clear (each accepted, no double counting)
  const fb1 = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-feedback`, {
    method: "PUT",
    body: { useRef: useRef1, vote: "useful", requestId: "m8-fb-1" },
  });
  const useAfterUseful = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-use`);
  const fb2 = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-feedback`, {
    method: "PUT",
    body: { useRef: useRef1, vote: "contradiction", requestId: "m8-fb-2" },
  });
  const useAfterContradiction = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-use`);
  const fb3 = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-feedback`, {
    method: "PUT",
    body: { useRef: useRef1, vote: "clear", requestId: "m8-fb-3" },
  });
  const useAfterClear = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-use`);
  check(
    "experience feedback votes (useful → contradiction → clear) are accepted and the use view reflects the single current vote",
    fb1.status === 200 &&
      fb1.json?.useRef === useRef1 &&
      fb1.json?.vote === "useful" &&
      useAfterUseful.json?.items?.[0]?.vote === "useful" &&
      fb2.status === 200 &&
      fb2.json?.vote === "contradiction" &&
      useAfterContradiction.json?.items?.[0]?.vote === "contradiction" &&
      fb3.status === 200 &&
      fb3.json?.vote === null &&
      useAfterClear.json?.items?.[0]?.vote === null,
    JSON.stringify({ fb: [fb1.status, fb2.status, fb3.status], fbBody: [fb1.json, fb2.json, fb3.json], votes: [useAfterUseful.json?.items?.[0]?.vote, useAfterContradiction.json?.items?.[0]?.vote, useAfterClear.json?.items?.[0]?.vote] }),
  );

  // preference: skip_next consumed once
  const prefRes = await http(baseUrl, `/api/sessions/${sid}/experience-preference`, {
    method: "PUT",
    body: { preference: "skip_next", requestId: "m8-pref-1" },
  });
  const run2 = await promptRun(ws, sid, ATTR_PROMPT);
  const use2 = await http(baseUrl, `/api/sessions/${sid}/runs/${run2.runId}/experience-use`);
  const run3 = await promptRun(ws, sid, ATTR_PROMPT);
  const use3 = await http(baseUrl, `/api/sessions/${sid}/runs/${run3.runId}/experience-use`);
  check(
    "skip_next preference skips exactly one attribution turn (no 经验参考), then the next turn injects again",
    prefRes.status === 200 &&
      prefRes.json?.preference === "skip_next" &&
      run2.stopReason === "completed" &&
      run2.requests.length >= 1 &&
      run2.requests.every((r) => !requestHasExperience(r)) &&
      run2.reply.includes("目前无法判断") &&
      use2.status === 200 &&
      use2.json?.used === false &&
      run3.stopReason === "completed" &&
      run3.requests.some(requestHasExperience) &&
      use3.status === 200 &&
      use3.json?.used === true &&
      use3.json?.status === "sent",
    JSON.stringify({ pref: prefRes.json, skipped: { reqs: run2.requests.length, used: use2.json?.used }, next: { used: use3.json?.used, status: use3.json?.status } }),
  );

  // rewrite intent: no experience block even with policy enabled
  const rewriteRun = await promptRun(ws, sid, REWRITE_PROMPT);
  const rewriteUse = await http(baseUrl, `/api/sessions/${sid}/runs/${rewriteRun.runId}/experience-use`);
  check(
    "rewrite prompt (润色…公告) is excluded by intent: no experience block in the model request and an announcement-style reply",
    rewriteRun.stopReason === "completed" &&
      rewriteRun.requests.length >= 1 &&
      rewriteRun.requests.every((r) => !requestHasExperience(r)) &&
      rewriteRun.reply.includes("公告") &&
      (rewriteRun.reply.includes("50 字") || rewriteRun.reply.includes("精简")) &&
      !rewriteRun.reply.includes("请求量") &&
      !rewriteRun.reply.includes("时间窗") &&
      rewriteUse.status === 200 &&
      rewriteUse.json?.used === false,
    JSON.stringify({ reply: rewriteRun.reply.slice(0, 100), use: rewriteUse.json }),
  );

  // auth: normal token blocked from admin M8 routes, allowed on session participant routes; unauthenticated 401
  const nExp = await http(baseUrl, "/api/experiences", { token: NORMAL_TOKEN });
  const nPol = await http(baseUrl, "/api/experience-policies/ops", { token: NORMAL_TOKEN });
  const nStop = await http(baseUrl, "/api/experience-policies/stop-all", { method: "POST", token: NORMAL_TOKEN, body: { requestId: "n-stop", reason: "x" } });
  const nExpDetail = await http(baseUrl, `/api/experiences/${expId}`, { token: NORMAL_TOKEN });
  const nRun = await http(baseUrl, `/api/experience-experiments/${experimentId}`, { token: NORMAL_TOKEN });
  const nUse = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-use`, { token: NORMAL_TOKEN });
  const nPref = await http(baseUrl, `/api/sessions/${sid}/experience-preference`, {
    method: "PUT",
    token: NORMAL_TOKEN,
    body: { preference: "reset", requestId: "m8-pref-normal-1" },
  });
  const nFb = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-feedback`, {
    method: "PUT",
    token: NORMAL_TOKEN,
    body: { useRef: useRef1, vote: "irrelevant", requestId: "m8-fb-normal-1" },
  });
  const nFbClear = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-feedback`, {
    method: "PUT",
    token: NORMAL_TOKEN,
    body: { useRef: useRef1, vote: "clear", requestId: "m8-fb-normal-2" },
  });
  check(
    "normal AK: admin M8 routes → 403 FORBIDDEN; session experience-use/preference/feedback → 200",
    nExp.status === 403 &&
      nExp.json?.code === "FORBIDDEN" &&
      nPol.status === 403 &&
      nStop.status === 403 &&
      nExpDetail.status === 403 &&
      nRun.status === 403 &&
      nUse.status === 200 &&
      nUse.json?.used === true &&
      nPref.status === 200 &&
      nPref.json?.preference === null &&
      nFb.status === 200 &&
      nFb.json?.vote === "irrelevant" &&
      nFbClear.status === 200 &&
      nFbClear.json?.vote === null,
    JSON.stringify({ admin: [nExp.status, nPol.status, nStop.status, nExpDetail.status, nRun.status], session: [nUse.status, nPref.status, nFb.status, nFbClear.status] }),
  );
  const uExp = await http(baseUrl, "/api/experiences", { token: null });
  const uUse = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-use`, { token: null });
  const uPref = await http(baseUrl, `/api/sessions/${sid}/experience-preference`, {
    method: "PUT",
    token: null,
    body: { preference: "skip_next", requestId: "u-pref" },
  });
  const uFb = await http(baseUrl, `/api/sessions/${sid}/runs/${run1.runId}/experience-feedback`, {
    method: "PUT",
    token: null,
    body: { useRef: useRef1, vote: "useful", requestId: "u-fb" },
  });
  check(
    "unauthenticated requests → 401 UNAUTHORIZED (admin + session routes)",
    [uExp, uUse, uPref, uFb].every((r) => r.status === 401 && r.json?.code === "UNAUTHORIZED"),
    JSON.stringify([uExp.status, uUse.status, uPref.status, uFb.status]),
  );

  // =========================================================================
  // 5. Revocation & stop-all (T37/T38/T27)
  // =========================================================================
  console.log("\n── 5. revocation + stop-all ──");
  const beforeRevoke = await http(baseUrl, `/api/experiences/${expId}`);
  const revokeRes = await http(baseUrl, `/api/experiences/${expId}/revoke`, {
    method: "POST",
    body: {
      requestId: "m8-exp-revoke-1",
      expectedRevision: beforeRevoke.json?.experience?.revision,
      versionId,
      digest: versionDigest,
      reason: "e2e 撤回",
    },
  });
  const revokedDetail = revokeRes.json;
  const revokedVersionSummary = revokedDetail?.versions?.find((v) => v.versionId === versionId);
  check(
    "POST /api/experiences/:id/revoke → version state revoked, activeVersion cleared, approve/pause no longer allowed",
    revokeRes.status === 200 &&
      revokedDetail?.experience?.activeVersionId === null &&
      revokedDetail?.activeVersion === null &&
      revokedVersionSummary?.state === "revoked" &&
      Array.isArray(revokedDetail?.allowedActions) &&
      !revokedDetail.allowedActions.includes("approve") &&
      !revokedDetail.allowedActions.includes("pause") &&
      !revokedDetail.allowedActions.includes("resume") &&
      revokedDetail.allowedActions.includes("revise") &&
      revokedDetail.allowedActions.includes("purge") &&
      beforeRevoke.json?.allowedActions?.includes("pause") &&
      beforeRevoke.json?.allowedActions?.includes("revoke"),
    JSON.stringify({ status: revokeRes.status, active: revokedDetail?.experience?.activeVersionId, versionState: revokedVersionSummary?.state, actions: revokedDetail?.allowedActions }),
  );
  const runAfterRevoke = await promptRun(ws, sid, ATTR_PROMPT);
  const useAfterRevoke = await http(baseUrl, `/api/sessions/${sid}/runs/${runAfterRevoke.runId}/experience-use`);
  check(
    "after revoke the next attribution prompt carries NO experience block (revoked immediately not injected)",
    runAfterRevoke.stopReason === "completed" &&
      runAfterRevoke.requests.length >= 1 &&
      runAfterRevoke.requests.every((r) => !requestHasExperience(r)) &&
      runAfterRevoke.reply.includes("目前无法判断") &&
      useAfterRevoke.status === 200 &&
      useAfterRevoke.json?.used === false,
    JSON.stringify({ reply: runAfterRevoke.reply.slice(0, 40), use: useAfterRevoke.json }),
  );
  const stillThere = await http(baseUrl, `/api/experiences/${expId}`);
  check(
    "revoked experience record is retained (GET /api/experiences/:id still 200 with the revoked version)",
    stillThere.status === 200 &&
      stillThere.json?.experience?.id === expId &&
      stillThere.json?.versions?.some((v) => v.versionId === versionId && v.state === "revoked") &&
      stillThere.json?.workingVersion === null,
    JSON.stringify({ status: stillThere.status, versions: stillThere.json?.versions?.map((v) => [v.versionId, v.state]) }),
  );

  const stopRes = await http(baseUrl, "/api/experience-policies/stop-all", {
    method: "POST",
    body: { requestId: "m8-stop-1", reason: "e2e stop" },
  });
  const polAfterStop = await http(baseUrl, "/api/experience-policies/ops");
  check(
    "POST /api/experience-policies/stop-all increments the global stop epoch, persists, and makes the scenario policy stale → effectiveMode off",
    stopRes.status === 200 &&
      stopRes.json?.persisted === true &&
      stopRes.json?.stop?.epoch === 1 &&
      stopRes.json?.stop?.reason === "e2e stop" &&
      stopRes.json?.stop?.requestId === "m8-stop-1" &&
      polAfterStop.status === 200 &&
      polAfterStop.json?.globalStopEpoch === stopRes.json?.stop?.epoch &&
      polAfterStop.json?.effectiveMode === "off" &&
      polAfterStop.json?.effectiveReason === "policy_stale" &&
      polAfterStop.json?.policy?.mode === "enabled",
    JSON.stringify({ stop: stopRes.json, after: { effective: polAfterStop.json?.effectiveMode, reason: polAfterStop.json?.effectiveReason, epoch: polAfterStop.json?.globalStopEpoch } }),
  );
  const runAfterStop = await promptRun(ws, sid, ATTR_PROMPT);
  check(
    "after stop-all no new attribution request carries an experience block",
    runAfterStop.stopReason === "completed" &&
      runAfterStop.requests.length >= 1 &&
      runAfterStop.requests.every((r) => !requestHasExperience(r)),
    JSON.stringify({ requests: runAfterStop.requests.length, hasBlock: runAfterStop.requests.some(requestHasExperience) }),
  );

  // =========================================================================
  // 6. Purge
  // =========================================================================
  console.log("\n── 6. purge ──");
  const purgePreview = await http(baseUrl, `/api/experiences/${expId}/purge-preview`, { method: "POST" });
  const pv = purgePreview.json;
  check(
    "POST /api/experiences/:id/purge-preview returns previewRef and content targets",
    purgePreview.status === 200 &&
      typeof pv?.previewRef === "string" &&
      pv.previewRef.startsWith("pp_") &&
      pv?.experienceId === expId &&
      Array.isArray(pv?.targets) &&
      pv.targets.some((t) => t.versionId === versionId && t.title === CARD_TITLE) &&
      Array.isArray(pv?.retainedReleases),
    JSON.stringify({ status: purgePreview.status, previewRef: pv?.previewRef, targets: pv?.targets?.map((t) => [t.versionId, t.state]) }),
  );
  // A human confirms the purge preview after a realistic delay (not within the same millisecond).
  await sleep(20);
  const purgeRes = await http(baseUrl, `/api/experiences/${expId}/purge`, {
    method: "POST",
    body: { requestId: "m8-exp-purge-1", previewRef: pv?.previewRef },
  });
  const purgeJson = purgeRes.json;
  check(
    "POST /api/experiences/:id/purge with the previewRef completes (revoked, versions removed, complete=true)",
    purgeRes.status === 200 &&
      purgeJson?.experienceId === expId &&
      purgeJson?.complete === true &&
      Array.isArray(purgeJson?.remainingVersionIds) &&
      purgeJson.remainingVersionIds.length === 0 &&
      Array.isArray(purgeJson?.removedVersionIds) &&
      purgeJson.removedVersionIds.includes(versionId) &&
      purgeJson?.nextAction === null,
    JSON.stringify({ status: purgeRes.status, body: purgeJson ?? purgeRes.text?.slice(0, 200) }),
  );
  const goneDetail = await http(baseUrl, `/api/experiences/${expId}`);
  const listAfterPurge = await http(baseUrl, "/api/experiences?scenarioId=ops");
  const listAllAfterPurge = await http(baseUrl, "/api/experiences");
  const cardVersionFile = path.join(agentHome, "m8", workspaceId, "experience", "cards", expId, "versions", `${versionId}.json`);
  check(
    "after purge GET /api/experiences/:id → 404 and the experience list no longer shows purged content (version file removed)",
    goneDetail.status === 404 &&
      goneDetail.json?.code === "NOT_FOUND" &&
      listAfterPurge.status === 200 &&
      listAfterPurge.json?.items?.every((i) => i.id !== expId) &&
      !JSON.stringify(listAfterPurge.json).includes(CARD_TITLE) &&
      listAllAfterPurge.status === 200 &&
      !JSON.stringify(listAllAfterPurge.json).includes(CARD_TITLE) &&
      !(await exists(cardVersionFile)),
    JSON.stringify({ detail: goneDetail.status, listed: listAfterPurge.json?.items?.map((i) => i.id), cardFile: await exists(cardVersionFile) }),
  );

  // shutdown
  for (const ws of sockets) ws.close();
  await new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", resolve);
    try {
      if (process.platform !== "win32" && proc.pid !== undefined) process.kill(-proc.pid, "SIGTERM");
      else proc.kill("SIGTERM");
    } catch {
      resolve();
    }
    setTimeout(() => resolve(), 4000);
  });
  check("server exits cleanly on SIGTERM", proc.exitCode === 0 || proc.exitCode === null, `exit=${proc.exitCode} stderr=${serverStderr.slice(0, 200)}`);
} catch (err) {
  console.error("M8 E2E ERROR:", err);
  check("flow completed without an unexpected exception", false, err instanceof Error ? `${err.message}` : String(err));
  results.push({ name: "unexpected exception", ok: false, detail: String(err?.stack ?? err).slice(0, 2000) });
  process.exitCode = 1;
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.ok);
console.log(`\nM8 E2E: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name).join(" ; "));
  for (const f of failed) {
    if (f.detail) console.log(`  - ${f.name}: ${f.detail}`);
  }
  process.exitCode = 1;
}
if (!exiting) process.exit(process.exitCode ?? 0);
