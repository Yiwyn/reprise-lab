// ---------------------------------------------------------------------------
// M8.4 W01 (T28 / T29) — HTTP contract tests for the internal M8 routes:
// auth & roles, ordinary-memory admin commands, experience workbench,
// paired-experiment entry points, scenario policies, purge, and the
// per-session usage/preference/feedback routes.
// ---------------------------------------------------------------------------
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { workspaceIdFor } from "@reprise-lab/runtime";

const ADMIN = "test-admin-token-0123456789abcdef";
const NORMAL = "test-normal-token-0123456789abcdef";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DATASETS_DIR = path.join(REPO_ROOT, "benchmarks", "m8", "experiments");
const HEX64 = /^[a-f0-9]{64}$/;
const GEN_ID = /^gen_[a-z0-9]+$/;

type Method = "GET" | "POST" | "PUT" | "DELETE";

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
  workspaceId: string;
  scenarioId: string;
}

async function startEnv(): Promise<Env> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m8-server-"));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    path.join(agentHome, "agent", "models.json"),
    JSON.stringify(
      {
        providers: {
          mockllm: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "mock-key",
            models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  const built = await buildApp({
    runtimeOptions: {
      agentHome,
      workspace,
      defaultModel: "mockllm/mock-1",
      m8Isolation: true,
      m8DatasetsDir: DATASETS_DIR,
    },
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
    workspaceId: workspaceIdFor(workspace),
    scenarioId: "ops",
  };
  cleanups.push(async () => {
    await built.app.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  });
  const created = await inject(built, "POST", "/api/scenarios", {
    id: env.scenarioId,
    name: "运营场景",
    model: "mockllm/mock-1",
    policy: { mode: "observe", allowedSources: ["web", "api"], maxStartsPerUtcDay: 3 },
  });
  expect(created.status).toBe(200);
  return env;
}

async function createSessionId(env: Env, token: string = NORMAL): Promise<string> {
  const res = await inject(env.built, "POST", "/api/sessions", {}, token);
  if (res.status !== 200 && res.status !== 201) throw new Error(`create session failed: ${res.status} ${res.text}`);
  const id = res.json?.id ?? res.json?.session?.id;
  if (typeof id !== "string") throw new Error("create session response missing id");
  return id;
}

async function inject(
  built: BuiltApp,
  method: Method,
  url: string,
  payload?: unknown,
  token: string | null = ADMIN,
): Promise<{ status: number; json: any; text: string }> {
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
  return { status: res.statusCode, json, text: res.body };
}

function expectNoPathLeak(env: Env, res: { text: string }): void {
  expect(res.text).not.toContain(env.agentHome);
  expect(res.text).not.toContain(env.tmp);
  expect(res.text).not.toContain(env.workspace);
}

function assertErrorEnvelope(res: { status: number; json: any; text: string }, env: Env): void {
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(res.json).toBeTruthy();
  expect(typeof res.json.code).toBe("string");
  expect(typeof res.json.message).toBe("string");
  if (res.json.reasonCode !== undefined) expect(typeof res.json.reasonCode).toBe("string");
  if (res.json.nextAction !== undefined) expect(typeof res.json.nextAction).toBe("string");
  if (res.json.currentRevision !== undefined) expect(typeof res.json.currentRevision).toBe("number");
  if (res.json.retryable !== undefined) expect(typeof res.json.retryable).toBe("boolean");
  expectNoPathLeak(env, res);
}

// Deterministic >1ms gap without sleeping (for the purge-preview regression).
function spinPast(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy wait (bounded)
  }
}

// ---------------------------------------------------------------------------
// Fixtures (synthetic only)
// ---------------------------------------------------------------------------

const SAMPLE_BODY = {
  title: "区分错误首次出现和错误率上升",
  when: "要判断某环境中的错误是否与发布有关",
  method: ["核对环境、时区和实际部署版本", "在可比时间窗比较变更前后的错误和请求量"],
  limits: ["缺请求量不能推断错误率变化", "先前存在不能排除后续加剧"],
  verify: "结论要区分首次出现、频率变化和证据不足",
};

const MATCH_SPEC = {
  taskKinds: ["incident_attribution"],
  requiredGroups: [
    ["上线", "发布", "部署", "回滚", "版本"],
    ["报错", "错误", "异常", "故障"],
  ],
  supportingTerms: ["时间窗", "请求量", "回退", "版本"],
  excludedIntents: ["rewrite", "translate", "no_attribution", "no_experience"],
  requiredCapabilities: ["read_incident_evidence"],
};

const GOOD_SAMPLES = [
  { id: "p1", label: "paraphrase", text: "上线后系统报错，请按时间窗比较请求量并帮我排查原因", expectedOutcome: "match" },
  { id: "p2", label: "paraphrase", text: "这次发布后出现故障，请按时间窗比较部署版本与回退情况并定位原因", expectedOutcome: "match" },
  { id: "d1", label: "distractor", text: "帮我把这份上线通知润色成 50 字文案", expectedOutcome: "exclude" },
  { id: "d2", label: "distractor", text: "把这段发布说明翻译成英文", expectedOutcome: "exclude" },
  {
    id: "cf1",
    label: "counterfactual",
    text: "上线后报错，请按时间窗比较请求量和版本，帮我定位原因",
    expectedOutcome: "exclude",
    userOverride: true,
  },
  {
    id: "i1",
    label: "insufficient",
    text: "上线后报错，请按时间窗比较请求量和版本，帮我定位原因",
    expectedOutcome: "exclude",
    capabilities: [],
  },
];

async function createDraft(
  env: Env,
  overrides: Record<string, unknown> = {},
): Promise<{ experienceId: string; versionId: string; digest: string; deduplicated: boolean; mergeSuggested: boolean }> {
  const res = await inject(env.built, "POST", "/api/experiences", {
    requestId: "exp-create-1",
    scenarioId: env.scenarioId,
    family: "incident_attribution",
    methodKey: "compare.actual_deployments",
    body: SAMPLE_BODY,
    matchSpec: MATCH_SPEC,
    ...overrides,
  });
  expect(res.status).toBe(201);
  return res.json;
}

async function calibrateEligible(
  env: Env,
  experienceId: string,
  versionId: string,
  digest: string,
  requestId = "cal-eligible-1",
) {
  const res = await inject(env.built, "POST", `/api/experiences/${experienceId}/calibrate`, {
    requestId,
    versionId,
    digest,
    samples: GOOD_SAMPLES,
  });
  expect(res.status).toBe(200);
  expect(res.json.structureAllowed).toBe(true);
  expect(res.json.complete).toBe(true);
  return res;
}

// ---------------------------------------------------------------------------
// T28 — auth & roles
// ---------------------------------------------------------------------------

describe("T28 auth & roles", () => {
  it("T28 rejects unauthenticated requests with 401 on admin and session M8 routes", async () => {
    const env = await startEnv();
    const probes: Array<[Method, string, unknown?]> = [
      ["GET", "/api/memory?scope=workspace"],
      ["POST", "/api/memory", { requestId: "unauth-1", scope: "workspace", content: "x" }],
      ["GET", "/api/memory/effective"],
      ["GET", "/api/experiences"],
      ["POST", "/api/experiences", {}],
      ["GET", "/api/experience-policies/ops"],
      ["PUT", "/api/experience-policies/ops", {}],
      ["POST", "/api/experience-policies/stop-all", { requestId: "unauth-2", reason: "x" }],
      ["GET", "/api/experience-experiments/xexp_missing_1"],
      ["POST", "/api/experience-experiments/xexp_missing_1/cancel", { requestId: "unauth-3" }],
      ["GET", "/api/sessions/sess-t28/runs/run-1/experience-use"],
      ["PUT", "/api/sessions/sess-t28/experience-preference", { preference: "skip_next", requestId: "unauth-4" }],
      ["PUT", "/api/sessions/sess-t28/runs/run-1/experience-feedback", { useRef: "uref_invalid_0001", vote: "useful", requestId: "unauth-5" }],
    ];
    for (const [method, url, payload] of probes) {
      const res = await inject(env.built, method, url, payload, null);
      expect(res.status, `${method} ${url}`).toBe(401);
      expect(res.json.code, `${method} ${url}`).toBe("UNAUTHORIZED");
      expect(typeof res.json.message).toBe("string");
      expectNoPathLeak(env, res);
    }
  });

  it("T28 forbids a normal AK on every admin M8 route (GET and mutations) with 403", async () => {
    const env = await startEnv();
    const probes: Array<[Method, string, unknown?]> = [
      ["GET", "/api/memory?scope=workspace"],
      ["GET", "/api/memory/effective"],
      ["GET", "/api/memory/mem_missing_1"],
      ["POST", "/api/memory", { requestId: "n-1", scope: "workspace", content: "x" }],
      ["POST", "/api/memory/mem_missing_1/impact", { action: "remove" }],
      ["POST", "/api/memory/mem_missing_1/edit", {}],
      ["GET", "/api/experiences"],
      ["GET", "/api/experiences?scenarioId=ops"],
      ["GET", "/api/experiences/exp_missing_1"],
      ["POST", "/api/experiences", {}],
      ["POST", "/api/experiences/from-release", {}],
      ["POST", "/api/experiences/exp_missing_1/versions", {}],
      ["POST", "/api/experiences/exp_missing_1/calibrate", {}],
      ["POST", "/api/experiences/exp_missing_1/preview", {}],
      ["POST", "/api/experiences/exp_missing_1/approve", {}],
      ["POST", "/api/experiences/exp_missing_1/revoke", {}],
      ["POST", "/api/experiences/exp_missing_1/purge-preview"],
      ["POST", "/api/experiences/exp_missing_1/purge", {}],
      ["GET", "/api/experience-experiments/xexp_missing_1"],
      ["POST", "/api/experience-experiments/xexp_missing_1/cancel", { requestId: "n-2" }],
      ["GET", "/api/experience-policies/ops"],
      ["PUT", "/api/experience-policies/ops", {}],
      ["POST", "/api/experience-policies/stop-all", { requestId: "n-3", reason: "r" }],
    ];
    for (const [method, url, payload] of probes) {
      const res = await inject(env.built, method, url, payload, NORMAL);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.json.code, `${method} ${url}`).toBe("FORBIDDEN");
      expectNoPathLeak(env, res);
    }
    // None of the forbidden mutations took effect.
    expect((await inject(env.built, "GET", "/api/memory?scope=workspace")).json.items).toHaveLength(0);
    expect((await inject(env.built, "GET", "/api/experience-policies/ops")).json.policy.revision).toBe(0);
  });

  it("T28 allows the admin on admin M8 routes and validates the memory list scope", async () => {
    const env = await startEnv();
    expect((await inject(env.built, "GET", "/api/memory?scope=workspace")).status).toBe(200);
    const all = await inject(env.built, "GET", "/api/memory?scope=all&scenarioId=ops");
    expect(all.status).toBe(200);
    expect(all.json).toEqual({ items: [], nextCursor: null });
    expect((await inject(env.built, "GET", "/api/memory?scope=scenario&scenarioId=ops")).status).toBe(200);
    expect((await inject(env.built, "GET", "/api/memory/effective")).status).toBe(200);
    const effectiveOps = await inject(env.built, "GET", "/api/memory/effective?scenarioId=ops");
    expect(effectiveOps.status).toBe(200);
    expect(effectiveOps.json).toMatchObject({ scope: "scenario", scenarioId: "ops" });
    expect(effectiveOps.json.scenarioGeneration).toMatch(GEN_ID);
    expect((await inject(env.built, "GET", "/api/experiences")).status).toBe(200);
    expect((await inject(env.built, "GET", "/api/experiences?scenarioId=ops")).status).toBe(200);

    const policy = await inject(env.built, "GET", "/api/experience-policies/ops");
    expect(policy.status).toBe(200);
    expect(policy.json).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off", globalStopEpoch: 0 });
    expect(policy.json.policy).toMatchObject({ mode: "off", revision: 0 });

    const created = await inject(env.built, "POST", "/api/memory", {
      requestId: "admin-ok-1",
      scope: "workspace",
      title: "管理员可写",
      content: "管理员可写内容",
    });
    expect(created.status).toBe(201);
    expect((await inject(env.built, "GET", `/api/memory/${created.json.id}`)).status).toBe(200);

    // Missing / invalid scope is a 400 INVALID_COMMAND.
    for (const url of [
      "/api/memory",
      "/api/memory?scope=scenario",
      "/api/memory?scope=all",
      "/api/memory?scope=workspace&scenarioId=ops",
      "/api/memory?scope=bogus",
      "/api/memory?scope=all&scenarioId=ops&limit=0",
    ]) {
      const res = await inject(env.built, "GET", url);
      expect(res.status, url).toBe(400);
      expect(res.json.code, url).toBe("INVALID_COMMAND");
      expect(typeof res.json.message).toBe("string");
      assertErrorEnvelope(res, env);
    }

    // Scope out-of-range reads are 404 with stable reason codes.
    const missingMemory = await inject(env.built, "GET", "/api/memory/mem_missing_1");
    expect(missingMemory.status).toBe(404);
    expect(missingMemory.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "memory_not_found" });
    const missingScenario = await inject(env.built, "GET", "/api/experience-policies/ghost-scenario");
    expect(missingScenario.status).toBe(404);
    expect(missingScenario.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "scenario_not_found" });
    const missingEffective = await inject(env.built, "GET", "/api/memory/effective?scenarioId=ghost-scenario");
    expect(missingEffective.status).toBe(404);
    expect(missingEffective.json.reasonCode).toBe("scenario_not_found");
    assertErrorEnvelope(missingMemory, env);
    assertErrorEnvelope(missingScenario, env);
  });

  it("T28 lets a normal AK use only its session-scoped experience routes and proves session ownership", async () => {
    const env = await startEnv();
    const sid = await createSessionId(env, NORMAL);

    const use = await inject(env.built, "GET", `/api/sessions/${sid}/runs/run-1/experience-use`, undefined, NORMAL);
    expect(use.status).toBe(200);
    expect(use.json).toEqual({ runId: "run-1", used: false, status: "none", items: [], reasonCodes: [] });

    const pref1 = await inject(
      env.built,
      "PUT",
      `/api/sessions/${sid}/experience-preference`,
      { preference: "skip_next", requestId: "pref-t28-1" },
      NORMAL,
    );
    expect(pref1.status).toBe(200);
    expect(pref1.json).toEqual({ preference: "skip_next", revision: 1 });

    const pref2 = await inject(
      env.built,
      "PUT",
      `/api/sessions/${sid}/experience-preference`,
      { preference: "reset", requestId: "pref-t28-2" },
      NORMAL,
    );
    expect(pref2.status).toBe(200);
    expect(pref2.json).toEqual({ preference: null, revision: 2 });

    const stalePref = await inject(
      env.built,
      "PUT",
      `/api/sessions/${sid}/experience-preference`,
      { preference: "skip_next", requestId: "pref-t28-3", expectedRevision: 0 },
      NORMAL,
    );
    expect(stalePref.status).toBe(409);
    expect(stalePref.json).toMatchObject({ code: "CONFLICT", reasonCode: "revision_conflict", currentRevision: 2 });

    // Feedback needs real sent-usage evidence: an unknown useRef is hidden as 404, never leaks.
    const fb = await inject(
      env.built,
      "PUT",
      `/api/sessions/${sid}/runs/run-1/experience-feedback`,
      { useRef: "uref_invalid_0001", vote: "useful", requestId: "fb-t28-1" },
      NORMAL,
    );
    expect(fb.status).toBe(404);
    expect(fb.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "no_usage_evidence" });
    expectNoPathLeak(env, fb);
    expect(fb.text).not.toContain("uref_invalid_0001");

    const fbBad = await inject(
      env.built,
      "PUT",
      `/api/sessions/${sid}/runs/run-1/experience-feedback`,
      { useRef: "uref_invalid_0001", vote: "bogus", requestId: "fb-t28-bad" },
      NORMAL,
    );
    expect(fbBad.status).toBe(400);
    expect(fbBad.json.code).toBe("INVALID_COMMAND");

    const prefBad = await inject(
      env.built,
      "PUT",
      `/api/sessions/${sid}/experience-preference`,
      { preference: "always", requestId: "pref-t28-bad" },
      NORMAL,
    );
    expect(prefBad.status).toBe(400);

    // Sessions whose id cannot be proven (unknown or malformed ids) are 404 SESSION_NOT_FOUND.
    const unknownSid = "sess-unknown-000";
    const unknownProbes: Array<[Method, string, unknown?]> = [
      ["GET", `/api/sessions/${unknownSid}/runs/run-1/experience-use`, undefined],
      ["PUT", `/api/sessions/${unknownSid}/experience-preference`, { preference: "skip_next", requestId: "pref-bad-1" }],
      [
        "PUT",
        `/api/sessions/${unknownSid}/runs/run-1/experience-feedback`,
        { useRef: "uref_invalid_0001", vote: "useful", requestId: "fb-bad-1" },
      ],
    ];
    for (const [method, url, payload] of unknownProbes) {
      const res = await inject(env.built, method, url, payload, NORMAL);
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.json.code, `${method} ${url}`).toBe("SESSION_NOT_FOUND");
      expectNoPathLeak(env, res);
    }
  });
});

// ---------------------------------------------------------------------------
// T29 — ordinary memory HTTP contract
// ---------------------------------------------------------------------------

describe("T29 memory HTTP contract", () => {
  it("T28/T29 creates workspace and scenario memories and applies scenario overrides in the effective view", async () => {
    const env = await startEnv();
    const ws = await inject(env.built, "POST", "/api/memory", {
      requestId: "mem-ws-1",
      scope: "workspace",
      title: "报表导出格式",
      content: "CSV",
      tags: ["report"],
      kind: "preference",
      factKey: "report.format",
    });
    expect(ws.status).toBe(201);
    expect(ws.json.id).toMatch(/^mem_[A-Za-z0-9]+$/);
    expect(ws.json).toMatchObject({
      scope: "workspace",
      scenarioId: null,
      scenarioGeneration: null,
      revision: 1,
      state: "active",
      effectiveState: "active",
      source: "user",
      kind: "preference",
      factKey: "report.format",
      title: "报表导出格式",
      tags: ["report"],
      expiresAt: null,
      overridesGlobal: false,
      blocksGlobal: false,
      sameKeyConflicts: [],
      dependents: [],
      globalSameKey: null,
    });
    expect(ws.json.digest).toMatch(HEX64);
    expect(ws.json.record).toMatchObject({
      id: ws.json.id,
      memorySchema: 1,
      content: "CSV",
      revision: 1,
      state: "active",
      scope: "workspace",
      factKey: "report.format",
      source: "user",
      supersedes: null,
    });
    expect(ws.json.contentPreview).toContain("CSV");

    // Same factKey in the same scope conflicts instead of overwriting.
    const dup = await inject(env.built, "POST", "/api/memory", {
      requestId: "mem-ws-dup",
      scope: "workspace",
      title: "重复键",
      content: "Markdown",
      factKey: "report.format",
    });
    expect(dup.status).toBe(409);
    expect(dup.json).toMatchObject({ code: "CONFLICT", reasonCode: "fact_key_conflict", currentRevision: 1, nextAction: "replace" });
    assertErrorEnvelope(dup, env);

    // Scenario scope needs scenarioId; workspace scope must not accept it.
    expect(
      (
        await inject(env.built, "POST", "/api/memory", {
          requestId: "mem-bad-1",
          scope: "scenario",
          content: "缺少场景",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await inject(env.built, "POST", "/api/memory", {
          requestId: "mem-bad-2",
          scope: "workspace",
          scenarioId: "ops",
          content: "错误场景字段",
        })
      ).status,
    ).toBe(400);

    const sc = await inject(env.built, "POST", "/api/memory", {
      requestId: "mem-sc-1",
      scope: "scenario",
      scenarioId: "ops",
      title: "运营报表格式",
      content: "Markdown",
      tags: ["report"],
      kind: "preference",
      factKey: "report.format",
    });
    expect(sc.status).toBe(201);
    expect(sc.json.scope).toBe("scenario");
    expect(sc.json.scenarioId).toBe("ops");
    expect(sc.json.scenarioGeneration).toMatch(GEN_ID);
    expect(sc.json.record.scenarioGeneration).toBe(sc.json.scenarioGeneration);
    expect(sc.json.overridesGlobal).toBe(true);
    // blocksGlobal only flags a scenario record that blocks (rather than overrides) the global value.
    expect(sc.json.blocksGlobal).toBe(false);
    expect(sc.json.globalSameKey).toMatchObject({ id: ws.json.id, effectiveState: "active" });
    expect(sc.json.digest).toMatch(HEX64);

    const detail = await inject(env.built, "GET", `/api/memory/${sc.json.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.record.content).toBe("Markdown");
    expect(detail.json.globalSameKey.id).toBe(ws.json.id);
    expect(detail.json.sameKeyConflicts).toEqual([]);

    // Workspace effective view shows the global value.
    const effWs = await inject(env.built, "GET", "/api/memory/effective");
    expect(effWs.status).toBe(200);
    expect(effWs.json).toMatchObject({ scope: "workspace", scenarioId: null, scenarioGeneration: null, blockedKeys: [] });
    expect(effWs.json.items).toEqual([
      expect.objectContaining({
        memoryId: ws.json.id,
        factKey: "report.format",
        content: "CSV",
        origin: "workspace",
        kind: "preference",
        revision: 1,
      }),
    ]);

    // Scenario effective view shows the override, hiding the global value.
    const effOps = await inject(env.built, "GET", "/api/memory/effective?scenarioId=ops");
    expect(effOps.status).toBe(200);
    expect(effOps.json.scope).toBe("scenario");
    expect(effOps.json.scenarioId).toBe("ops");
    expect(effOps.json.scenarioGeneration).toBe(sc.json.scenarioGeneration);
    expect(effOps.json.items).toEqual([
      expect.objectContaining({
        memoryId: sc.json.id,
        factKey: "report.format",
        content: "Markdown",
        origin: "scenario",
        revision: 1,
      }),
    ]);
    expect(effOps.json.items.some((i: any) => i.memoryId === ws.json.id)).toBe(false);
    expect(effOps.json.blockedKeys).toEqual([]);

    // Admin list scopes: all is admin-only and includes both scopes.
    const allList = await inject(env.built, "GET", "/api/memory?scope=all&scenarioId=ops");
    expect(allList.status).toBe(200);
    expect(allList.json.items.map((i: any) => i.id).sort()).toEqual([ws.json.id, sc.json.id].sort());
  });

  it("T28/T29 lists memories with filters and stable cursor pagination bound to the filter scope", async () => {
    const env = await startEnv();
    const mk = async (payload: Record<string, unknown>) => {
      const res = await inject(env.built, "POST", "/api/memory", payload);
      expect(res.status).toBe(201);
      return res.json;
    };
    const r1 = await mk({
      requestId: "walk-1",
      scope: "workspace",
      title: "周报格式",
      content: "周报使用 CSV 导出并保留分母",
      tags: ["walk", "report"],
      kind: "preference",
      factKey: "report.format",
    });
    const r2 = await mk({
      requestId: "walk-2",
      scope: "workspace",
      title: "发布核对",
      content: "发布前核对值班表",
      tags: ["walk"],
      kind: "general",
    });
    const r3 = await mk({
      requestId: "walk-3",
      scope: "workspace",
      title: "月度报告",
      content: "月度报告按团队汇总",
      tags: ["walk"],
      kind: "fact",
      factKey: "report.monthly",
    });

    // Walk limit=1 pages through the tag filter.
    const seen: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = `/api/memory?scope=workspace&tag=walk&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await inject(env.built, "GET", url);
      expect(page.status).toBe(200);
      expect(page.json.items).toHaveLength(1);
      seen.push(...page.json.items);
      cursor = page.json.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen.map((i) => i.id).sort()).toEqual([r1.id, r2.id, r3.id].sort());
    // Stable order: updatedAt desc, id asc on ties.
    const expectedOrder = [...seen].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(seen.map((i) => i.id)).toEqual(expectedOrder.map((i) => i.id));

    const idsOf = async (query: string): Promise<string[]> => {
      const res = await inject(env.built, "GET", `/api/memory?scope=workspace&${query}`);
      expect(res.status, query).toBe(200);
      return res.json.items.map((i: any) => i.id);
    };
    expect(await idsOf(`q=${encodeURIComponent("周报")}`)).toEqual([r1.id]);
    expect(await idsOf("tag=report")).toEqual([r1.id]);
    expect(await idsOf("kind=preference")).toEqual([r1.id]);
    expect(await idsOf("factKey=report.format")).toEqual([r1.id]);
    expect((await idsOf("state=active")).sort()).toEqual([r1.id, r2.id, r3.id].sort());
    expect(await idsOf("state=paused")).toEqual([]);
    // Scenario-scoped listing does not include workspace records.
    const scopedList = await inject(env.built, "GET", "/api/memory?scope=scenario&scenarioId=ops");
    expect(scopedList.status).toBe(200);
    expect(scopedList.json.items).toEqual([]);

    // Cursor is bound to the filter set: reusing it with another filter is 400.
    const firstPage = await inject(env.built, "GET", "/api/memory?scope=workspace&tag=walk&limit=1");
    expect(typeof firstPage.json.nextCursor).toBe("string");
    const crossFilter = await inject(
      env.built,
      "GET",
      `/api/memory?scope=workspace&tag=report&limit=1&cursor=${encodeURIComponent(firstPage.json.nextCursor)}`,
    );
    expect(crossFilter.status).toBe(400);
    expect(crossFilter.json).toMatchObject({ code: "INVALID_COMMAND", reasonCode: "invalid_cursor", nextAction: "reload" });
    const badCursor = await inject(env.built, "GET", "/api/memory?scope=workspace&cursor=not-a-cursor");
    expect(badCursor.status).toBe(400);
    expect(badCursor.json.reasonCode).toBe("invalid_cursor");
    assertErrorEnvelope(crossFilter, env);

    // Admin all-scope list (needs scenarioId) returns every scope's records.
    const all = await inject(env.built, "GET", "/api/memory?scope=all&scenarioId=ops&limit=2");
    expect(all.status).toBe(200);
    expect(all.json.items).toHaveLength(2);
    expect(typeof all.json.nextCursor).toBe("string");
  });

  it("T29 edits with revision+digest preconditions, governs, and makes previews single-use", async () => {
    const env = await startEnv();
    const created = await inject(env.built, "POST", "/api/memory", {
      requestId: "edit-create",
      scope: "workspace",
      title: "初稿",
      content: "第一版内容",
      tags: ["edit"],
      kind: "general",
    });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    const d1 = created.json.digest as string;

    const edited = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-1",
      expectedRevision: 1,
      expectedDigest: d1,
      title: "更新标题",
      content: "第二版内容",
    });
    expect(edited.status).toBe(200);
    expect(edited.json).toMatchObject({ id, title: "更新标题", revision: 2, state: "active", effectiveState: "active" });
    expect(edited.json.record.content).toBe("第二版内容");
    expect(edited.json.contentPreview).toContain("第二版内容");
    const d2 = edited.json.digest as string;
    expect(d2).toMatch(HEX64);
    expect(d2).not.toBe(d1);

    // Stale revision -> 409 revision_conflict with currentRevision.
    const stale = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-stale",
      expectedRevision: 1,
      expectedDigest: d1,
      content: "不应写入",
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: "CONFLICT", reasonCode: "revision_conflict", nextAction: "reload", currentRevision: 2 });
    assertErrorEnvelope(stale, env);

    // Wrong digest at the right revision -> 409 as well.
    const wrongDigest = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-bad-digest",
      expectedRevision: 2,
      expectedDigest: "0".repeat(64),
      content: "不应写入",
    });
    expect(wrongDigest.status).toBe(409);
    expect(wrongDigest.json).toMatchObject({ code: "CONFLICT", reasonCode: "revision_conflict", currentRevision: 2 });
    assertErrorEnvelope(wrongDigest, env);

    // Same requestId with a different payload conflicts; replaying it returns the original result.
    const requestConflict = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-1",
      expectedRevision: 1,
      expectedDigest: d1,
      title: "另一个标题",
      content: "第二版内容",
    });
    expect(requestConflict.status).toBe(409);
    expect(requestConflict.json).toMatchObject({ code: "CONFLICT", reasonCode: "request_id_conflict", nextAction: "use_new_request_id" });
    const replay = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-1",
      expectedRevision: 1,
      expectedDigest: d1,
      title: "更新标题",
      content: "第二版内容",
    });
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual(edited.json);

    const detail = await inject(env.built, "GET", `/api/memory/${id}`);
    expect(detail.json.record.content).toBe("第二版内容");
    expect(detail.json.revision).toBe(2);

    const governed = await inject(env.built, "POST", `/api/memory/${id}/govern`, {
      requestId: "edit-govern",
      expectedRevision: 2,
      expectedDigest: d2,
      kind: "preference",
    });
    expect(governed.status).toBe(200);
    expect(governed.json).toMatchObject({ id, kind: "preference", revision: 3, state: "active" });
    const d3 = governed.json.digest as string;

    // Impact preview for edit is informational (no confirmation required) and single-use.
    const preview = await inject(env.built, "POST", `/api/memory/${id}/impact`, { action: "edit" });
    expect(preview.status).toBe(200);
    expect(preview.json.previewRef).toMatch(/^mprev_[a-f0-9]+$/);
    expect(preview.json).toMatchObject({ action: "edit", targetId: id, requiresConfirmation: false });
    expect(typeof preview.json.expiresAt).toBe("number");

    const withImpact = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-impact-1",
      expectedRevision: 3,
      expectedDigest: d3,
      content: "第三版内容",
      impactRef: preview.json.previewRef,
    });
    expect(withImpact.status).toBe(200);
    expect(withImpact.json.revision).toBe(4);
    const d4 = withImpact.json.digest as string;

    // Reusing the consumed impactRef is rejected with preview_invalid + nextAction preview_again.
    const reuse = await inject(env.built, "POST", `/api/memory/${id}/edit`, {
      requestId: "edit-impact-2",
      expectedRevision: 4,
      expectedDigest: d4,
      content: "第四版内容",
      impactRef: preview.json.previewRef,
    });
    expect(reuse.status).toBe(409);
    expect(reuse.json).toMatchObject({ code: "CONFLICT", reasonCode: "preview_invalid", nextAction: "preview_again" });
    assertErrorEnvelope(reuse, env);
    const afterReuse = await inject(env.built, "GET", `/api/memory/${id}`);
    expect(afterReuse.json.revision).toBe(4);
    expect(afterReuse.json.record.content).toBe("第三版内容");
  });

  it("T29 requires a preview for replace, supersedes the old record, and rejects stale or reused previews", async () => {
    const env = await startEnv();
    const created = await inject(env.built, "POST", "/api/memory", {
      requestId: "rep-create",
      scope: "workspace",
      title: "替换目标",
      content: "旧版发布检查清单",
    });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    const d1 = created.json.digest as string;

    // Replace without impactRef is rejected with preview_required.
    const noPreview = await inject(env.built, "POST", `/api/memory/${id}/replace`, {
      requestId: "rep-no-impact-early",
      expectedRevision: 1,
      expectedDigest: d1,
      content: "新版内容",
    });
    expect(noPreview.status).toBe(409);
    expect(noPreview.json).toMatchObject({ code: "CONFLICT", reasonCode: "preview_required", nextAction: "preview_again" });
    assertErrorEnvelope(noPreview, env);

    const preview1 = await inject(env.built, "POST", `/api/memory/${id}/impact`, { action: "replace" });
    expect(preview1.status).toBe(200);
    expect(preview1.json).toMatchObject({ action: "replace", targetId: id, requiresConfirmation: true, inheritsGlobal: false });
    expect(preview1.json.previewRef).toMatch(/^mprev_/);
    expect(preview1.json.resultValue).toMatchObject({ scope: "workspace", title: "替换目标" });
    expect(preview1.json.affected).toEqual([expect.objectContaining({ id, role: "target" })]);

    // Change the target after previewing: the preview becomes stale.
    const paused = await inject(env.built, "POST", `/api/memory/${id}/pause`, {
      requestId: "rep-pause",
      expectedRevision: 1,
      expectedDigest: d1,
      reason: "改目标",
    });
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ state: "paused", revision: 2 });
    const d2 = paused.json.digest as string;

    const stalePreview = await inject(env.built, "POST", `/api/memory/${id}/replace`, {
      requestId: "rep-stale",
      expectedRevision: 2,
      expectedDigest: d2,
      content: "新版内容",
      impactRef: preview1.json.previewRef,
    });
    expect(stalePreview.status).toBe(409);
    expect(stalePreview.json).toMatchObject({ code: "CONFLICT", reasonCode: "preview_invalid", nextAction: "preview_again" });
    assertErrorEnvelope(stalePreview, env);

    const resumed = await inject(env.built, "POST", `/api/memory/${id}/resume`, {
      requestId: "rep-resume",
      expectedRevision: 2,
      expectedDigest: d2,
    });
    expect(resumed.status).toBe(200);
    const d3 = resumed.json.digest as string;

    const preview2 = await inject(env.built, "POST", `/api/memory/${id}/impact`, { action: "replace" });
    expect(preview2.status).toBe(200);

    const replaced = await inject(env.built, "POST", `/api/memory/${id}/replace`, {
      requestId: "rep-ok",
      expectedRevision: 3,
      expectedDigest: d3,
      title: "替换后的标题",
      content: "新版内容",
      impactRef: preview2.json.previewRef,
    });
    expect(replaced.status).toBe(200);
    const newId = replaced.json.id as string;
    expect(newId).not.toBe(id);
    expect(newId).toMatch(/^mem_[A-Za-z0-9]+$/);
    expect(replaced.json).toMatchObject({
      id: newId,
      title: "替换后的标题",
      revision: 1,
      state: "active",
      effectiveState: "active",
      scope: "workspace",
      supersedes: id,
    });
    expect(replaced.json.record.content).toBe("新版内容");
    expect(replaced.json.record.supersedes).toBe(id);

    // Old record is superseded, not deleted (superseding bumps its revision to 4).
    const oldDetail = await inject(env.built, "GET", `/api/memory/${id}`);
    expect(oldDetail.status).toBe(200);
    expect(oldDetail.json).toMatchObject({ id, state: "superseded", effectiveState: "superseded", revision: 4 });

    // Reusing the same impactRef on another replace is rejected as preview_invalid.
    const reuse = await inject(env.built, "POST", `/api/memory/${newId}/replace`, {
      requestId: "rep-reuse",
      expectedRevision: 1,
      expectedDigest: replaced.json.digest,
      content: "另一个内容",
      impactRef: preview2.json.previewRef,
    });
    expect(reuse.status).toBe(409);
    expect(reuse.json).toMatchObject({ code: "CONFLICT", reasonCode: "preview_invalid", nextAction: "preview_again" });

    // A superseded record cannot be replaced again even with a fresh preview.
    const preview3 = await inject(env.built, "POST", `/api/memory/${id}/impact`, { action: "replace" });
    expect(preview3.status).toBe(200);
    const supersededReplace = await inject(env.built, "POST", `/api/memory/${id}/replace`, {
      requestId: "rep-superseded",
      expectedRevision: 4,
      expectedDigest: oldDetail.json.digest,
      content: "再次替换",
      impactRef: preview3.json.previewRef,
    });
    expect(supersededReplace.status).toBe(409);
    expect(supersededReplace.json).toMatchObject({ code: "CONFLICT", reasonCode: "superseded_immutable", nextAction: "reload", currentRevision: 4 });
  });

  it("T29 inherits the global value, removes with preview, and allows re-creating removed content", async () => {
    const env = await startEnv();
    const ws = await inject(env.built, "POST", "/api/memory", {
      requestId: "inh-ws",
      scope: "workspace",
      title: "报表导出格式",
      content: "CSV",
      factKey: "report.format",
    });
    expect(ws.status).toBe(201);
    const sc = await inject(env.built, "POST", "/api/memory", {
      requestId: "inh-sc",
      scope: "scenario",
      scenarioId: "ops",
      title: "运营报表格式",
      content: "Markdown",
      factKey: "report.format",
    });
    expect(sc.status).toBe(201);
    expect(sc.json.overridesGlobal).toBe(true);
    const scId = sc.json.id as string;

    // Inherit preview lists both records and the revealed global value.
    const inheritPreview = await inject(env.built, "POST", `/api/memory/${scId}/impact`, { action: "inherit" });
    expect(inheritPreview.status).toBe(200);
    expect(inheritPreview.json).toMatchObject({
      action: "inherit",
      targetId: scId,
      requiresConfirmation: true,
      inheritsGlobal: true,
      revealsGlobal: true,
    });
    expect(inheritPreview.json.currentValue).toMatchObject({ memoryId: scId, scope: "scenario" });
    expect(inheritPreview.json.resultValue).toMatchObject({ memoryId: ws.json.id, scope: "workspace" });
    expect(inheritPreview.json.affected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: scId, role: "target" }),
        expect.objectContaining({ id: ws.json.id, role: "global_same_key" }),
      ]),
    );

    const inheritNoRef = await inject(env.built, "POST", `/api/memory/${scId}/inherit`, {
      requestId: "inh-no-ref",
      expectedRevision: 1,
      expectedDigest: sc.json.digest,
    });
    expect(inheritNoRef.status).toBe(409);
    expect(inheritNoRef.json).toMatchObject({ code: "CONFLICT", reasonCode: "preview_required", nextAction: "preview_again" });

    const inherited = await inject(env.built, "POST", `/api/memory/${scId}/inherit`, {
      requestId: "inh-ok",
      expectedRevision: 1,
      expectedDigest: sc.json.digest,
      impactRef: inheritPreview.json.previewRef,
    });
    expect(inherited.status).toBe(200);
    expect(inherited.json).toMatchObject({
      removedId: scId,
      visibleAfter: expect.objectContaining({ memoryId: ws.json.id, origin: "workspace", content: "CSV", factKey: "report.format" }),
    });
    expect((await inject(env.built, "GET", `/api/memory/${scId}`)).status).toBe(404);

    // Effective view now shows the inherited workspace value again.
    const eff = await inject(env.built, "GET", "/api/memory/effective?scenarioId=ops");
    expect(eff.status).toBe(200);
    expect(eff.json.items).toEqual([expect.objectContaining({ memoryId: ws.json.id, origin: "workspace", content: "CSV" })]);
    expect(eff.json.blockedKeys).toEqual([]);

    // Remove requires a preview too.
    const temp = await inject(env.built, "POST", "/api/memory", {
      requestId: "rm-create",
      scope: "workspace",
      title: "待删除备注",
      content: "临时备注内容",
    });
    expect(temp.status).toBe(201);
    const tempId = temp.json.id as string;
    const removeNoRef = await inject(env.built, "POST", `/api/memory/${tempId}/remove`, {
      requestId: "rm-no-ref",
      expectedRevision: 1,
      expectedDigest: temp.json.digest,
    });
    expect(removeNoRef.status).toBe(409);
    expect(removeNoRef.json.reasonCode).toBe("preview_required");

    const removePreview = await inject(env.built, "POST", `/api/memory/${tempId}/impact`, { action: "remove" });
    expect(removePreview.status).toBe(200);
    expect(removePreview.json).toMatchObject({ action: "remove", targetId: tempId, requiresConfirmation: true });
    const removed = await inject(env.built, "POST", `/api/memory/${tempId}/remove`, {
      requestId: "rm-ok",
      expectedRevision: 1,
      expectedDigest: temp.json.digest,
      impactRef: removePreview.json.previewRef,
    });
    expect(removed.status).toBe(200);
    expect(removed.json).toEqual({ ok: true });
    const gone = await inject(env.built, "GET", `/api/memory/${tempId}`);
    expect(gone.status).toBe(404);
    expect(gone.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "memory_not_found" });

    // Admin create is allowed to re-create the same content after removal (tombstones only block
    // tool/reflection write-back); it produces a fresh id.
    const recreated = await inject(env.built, "POST", "/api/memory", {
      requestId: "rm-recreate",
      scope: "workspace",
      title: "待删除备注",
      content: "临时备注内容",
    });
    expect(recreated.status).toBe(201);
    expect(recreated.json.id).not.toBe(tempId);
    const list = await inject(env.built, "GET", "/api/memory?scope=workspace&q=" + encodeURIComponent("临时备注内容"));
    expect(list.json.items.map((i: any) => i.id)).toEqual([recreated.json.id]);
  });

  it("T29 pauses blocking the global value, resumes, renews with confirmation, and creates confirmed profiles", async () => {
    const env = await startEnv();
    const wsAud = await inject(env.built, "POST", "/api/memory", {
      requestId: "aud-ws",
      scope: "workspace",
      title: "报表读者",
      content: "管理层",
      factKey: "report.audience",
    });
    expect(wsAud.status).toBe(201);
    const scAud = await inject(env.built, "POST", "/api/memory", {
      requestId: "aud-sc",
      scope: "scenario",
      scenarioId: "ops",
      title: "运营报表读者",
      content: "值班组",
      factKey: "report.audience",
    });
    expect(scAud.status).toBe(201);
    const scId = scAud.json.id as string;

    const paused = await inject(env.built, "POST", `/api/memory/${scId}/pause`, {
      requestId: "aud-pause",
      expectedRevision: 1,
      expectedDigest: scAud.json.digest,
      reason: "停用覆盖",
    });
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ id: scId, state: "paused", effectiveState: "paused", revision: 2 });
    const pausedDigest = paused.json.digest as string;

    // While the override is paused the global value stays hidden and the key is reported as blocked.
    const blocked = await inject(env.built, "GET", "/api/memory/effective?scenarioId=ops");
    expect(blocked.status).toBe(200);
    expect(blocked.json.items.some((i: any) => i.factKey === "report.audience")).toBe(false);
    expect(blocked.json.blockedKeys).toEqual([{ factKey: "report.audience", reason: "paused", recordId: scId }]);

    const resumed = await inject(env.built, "POST", `/api/memory/${scId}/resume`, {
      requestId: "aud-resume",
      expectedRevision: 2,
      expectedDigest: pausedDigest,
    });
    expect(resumed.status).toBe(200);
    expect(resumed.json).toMatchObject({ id: scId, state: "active", revision: 3 });
    const resumedDigest = resumed.json.digest as string;

    const afterResume = await inject(env.built, "GET", "/api/memory/effective?scenarioId=ops");
    expect(afterResume.json.blockedKeys).toEqual([]);
    expect(afterResume.json.items).toEqual([
      expect.objectContaining({ memoryId: scId, factKey: "report.audience", content: "值班组", origin: "scenario" }),
    ]);

    // Resuming a non-paused record is an invalid state.
    const resumeAgain = await inject(env.built, "POST", `/api/memory/${scId}/resume`, {
      requestId: "aud-resume-again",
      expectedRevision: 3,
      expectedDigest: resumedDigest,
    });
    expect(resumeAgain.status).toBe(409);
    expect(resumeAgain.json).toMatchObject({ code: "INVALID_STATE", reasonCode: "invalid_state", nextAction: "reload", currentRevision: 3 });

    // Renew requires explicit confirm: true.
    const future = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const renewNoConfirm = await inject(env.built, "POST", `/api/memory/${wsAud.json.id}/renew`, {
      requestId: "renew-0",
      expectedRevision: 1,
      expectedDigest: wsAud.json.digest,
      expiresAt: future,
    });
    expect(renewNoConfirm.status).toBe(400);
    expect(renewNoConfirm.json.code).toBe("INVALID_COMMAND");
    assertErrorEnvelope(renewNoConfirm, env);

    const renewed = await inject(env.built, "POST", `/api/memory/${wsAud.json.id}/renew`, {
      requestId: "renew-1",
      expectedRevision: 1,
      expectedDigest: wsAud.json.digest,
      expiresAt: future,
      confirm: true,
    });
    expect(renewed.status).toBe(200);
    expect(renewed.json).toMatchObject({ id: wsAud.json.id, revision: 2, state: "active", expiresAt: future });
    expect(renewed.json.record.expiresAt).toBe(future);
    expect(typeof renewed.json.confirmedAt).toBe("number");

    const pastRenew = await inject(env.built, "POST", `/api/memory/${wsAud.json.id}/renew`, {
      requestId: "renew-past",
      expectedRevision: 2,
      expectedDigest: renewed.json.digest,
      expiresAt: 1_000,
      confirm: true,
    });
    expect(pastRenew.status).toBe(400);
    expect(pastRenew.json).toMatchObject({ code: "INVALID_COMMAND", reasonCode: "expires_in_past", nextAction: "choose_future_expiry" });

    // Profile kind requires explicit confirmation.
    const profileNoConfirm = await inject(env.built, "POST", "/api/memory", {
      requestId: "profile-0",
      scope: "workspace",
      content: "偏好简洁回答",
      kind: "profile",
    });
    expect(profileNoConfirm.status).toBe(400);
    expect(profileNoConfirm.json.code).toBe("INVALID_COMMAND");

    const profile = await inject(env.built, "POST", "/api/memory", {
      requestId: "profile-1",
      scope: "workspace",
      content: "偏好简洁回答",
      kind: "profile",
      confirmProfile: true,
    });
    expect(profile.status).toBe(201);
    expect(profile.json).toMatchObject({ scope: "workspace", kind: "profile", state: "active", revision: 1 });
    expect(typeof profile.json.confirmedAt).toBe("number");
    expect(profile.json.record.confirmedAt).toBe(profile.json.confirmedAt);
  });

  it("T29 is idempotent by requestId and rejects the same key with a different payload", async () => {
    const env = await startEnv();
    const createBody = {
      requestId: "idem-create",
      scope: "workspace",
      title: "幂等记录",
      content: "幂等内容",
    };
    const first = await inject(env.built, "POST", "/api/memory", createBody);
    expect(first.status).toBe(201);
    const second = await inject(env.built, "POST", "/api/memory", createBody);
    expect(second.status).toBe(201);
    expect(second.json).toEqual(first.json);

    const list = await inject(env.built, "GET", "/api/memory?scope=workspace");
    expect(list.json.items).toHaveLength(1);
    expect(list.json.items[0].id).toBe(first.json.id);

    const conflicting = await inject(env.built, "POST", "/api/memory", { ...createBody, content: "不同的内容" });
    expect(conflicting.status).toBe(409);
    expect(conflicting.json).toMatchObject({ code: "CONFLICT", reasonCode: "request_id_conflict", nextAction: "use_new_request_id" });

    // Same pause command twice -> same result, single state change.
    const pauseBody = {
      requestId: "idem-pause",
      expectedRevision: 1,
      expectedDigest: first.json.digest,
      reason: "暂停一次",
    };
    const pause1 = await inject(env.built, "POST", `/api/memory/${first.json.id}/pause`, pauseBody);
    expect(pause1.status).toBe(200);
    expect(pause1.json).toMatchObject({ state: "paused", revision: 2 });
    const pause2 = await inject(env.built, "POST", `/api/memory/${first.json.id}/pause`, pauseBody);
    expect(pause2.status).toBe(200);
    expect(pause2.json).toEqual(pause1.json);

    const pauseOther = await inject(env.built, "POST", `/api/memory/${first.json.id}/pause`, {
      ...pauseBody,
      reason: "不同的理由",
    });
    expect(pauseOther.status).toBe(409);
    expect(pauseOther.json).toMatchObject({ code: "CONFLICT", reasonCode: "request_id_conflict" });
    const after = await inject(env.built, "GET", `/api/memory/${first.json.id}`);
    expect(after.json).toMatchObject({ state: "paused", revision: 2 });
  });
});

// ---------------------------------------------------------------------------
// T28 / T29 — experience workbench HTTP contract
// ---------------------------------------------------------------------------

describe("T28/T29 experience HTTP contract", () => {
  it("T28/T29 creates a manual draft idempotently and rejects conflicting request payloads", async () => {
    const env = await startEnv();
    const payload = {
      requestId: "exp-create-1",
      scenarioId: "ops",
      family: "incident_attribution",
      methodKey: "compare.actual_deployments",
      body: SAMPLE_BODY,
      matchSpec: MATCH_SPEC,
    };
    const first = await inject(env.built, "POST", "/api/experiences", payload);
    expect(first.status).toBe(201);
    expect(first.json.experienceId).toMatch(/^exp_[A-Za-z0-9_-]+$/);
    expect(first.json.versionId).toMatch(/^xv_[A-Za-z0-9_-]+$/);
    expect(first.json.digest).toMatch(HEX64);
    expect(first.json).toMatchObject({ deduplicated: false, mergeSuggested: false });

    // Replaying the same requestId + payload returns the same ids (route always replies 201).
    const replay = await inject(env.built, "POST", "/api/experiences", payload);
    expect(replay.status).toBe(201);
    expect(replay.json).toEqual(first.json);

    const list = await inject(env.built, "GET", "/api/experiences?scenarioId=ops");
    expect(list.status).toBe(200);
    expect(list.json.nextCursor).toBeNull();
    expect(list.json.items).toHaveLength(1);
    expect(list.json.items[0]).toMatchObject({
      id: first.json.experienceId,
      scenarioId: "ops",
      methodKey: "compare.actual_deployments",
      status: "draft",
      policyMode: "off",
      activeVersionId: null,
      workingVersionId: first.json.versionId,
    });
    expect(list.json.items[0].working.versionId).toBe(first.json.versionId);
    expect(list.json.items[0].working.state).toBe("draft");

    const conflict = await inject(env.built, "POST", "/api/experiences", {
      ...payload,
      body: { ...SAMPLE_BODY, title: "另一个标题" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toMatchObject({ code: "CONFLICT", reasonCode: "request_conflict" });
    assertErrorEnvelope(conflict, env);

    const bad = await inject(env.built, "POST", "/api/experiences", { requestId: "exp-bad-1", scenarioId: "ops" });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe("INVALID_COMMAND");
    assertErrorEnvelope(bad, env);

    const noScenario = await inject(env.built, "POST", "/api/experiences", {
      ...payload,
      requestId: "exp-no-scenario",
      scenarioId: "ghost",
    });
    expect(noScenario.status).toBe(404);
    expect(noScenario.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "scenario_not_found" });

    const missing = await inject(env.built, "GET", "/api/experiences/exp_missing_1");
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "experience_not_found" });
    assertErrorEnvelope(missing, env);
  });

  it("T29 revises into a new version, calibrates to eligible, and previews without side effects", async () => {
    const env = await startEnv();
    const created = await createDraft(env);
    const id = created.experienceId;
    const v1 = created.versionId;
    const d1 = created.digest;

    const detailRes = await inject(env.built, "GET", `/api/experiences/${id}`);
    expect(detailRes.status).toBe(200);
    const detail = detailRes.json;
    expect(detail.experience).toMatchObject({
      id,
      scenarioId: "ops",
      family: "incident_attribution",
      methodKey: "compare.actual_deployments",
      revision: 1,
      activeVersionId: null,
      workingVersionId: v1,
    });
    expect(detail.experience.scenarioGeneration).toMatch(GEN_ID);
    const gen = detail.experience.scenarioGeneration as string;
    expect(detail.summary).toMatchObject({ id, status: "draft", policyMode: "off", activeVersionId: null });
    expect(detail.workingVersion.version.versionId).toBe(v1);
    expect(detail.workingVersion.review.state).toBe("draft");
    expect(detail.workingVersion.parent).toBeNull();
    expect(detail.workingVersion.diffFromParent).toEqual([]);
    expect(detail.workingVersion.sourceSummaries).toEqual([]);
    expect(detail.policy.policy).toMatchObject({
      mode: "off",
      revision: 0,
      generation: 0,
      scenarioGeneration: gen,
      stopEpoch: 0,
    });
    expect(detail.policy).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off", globalStopEpoch: 0 });
    for (const action of ["revise", "preview", "calibrate", "purge"]) expect(detail.allowedActions).toContain(action);
    expect(detail.allowedActions).not.toContain("approve");
    expect(detail.allowedActions).not.toContain("start_experiment");

    // Revise with synthetic evidence refs scoped to this scenario generation (verified in isolation).
    const body2 = {
      ...SAMPLE_BODY,
      method: ["核对环境、时区和实际部署版本与回滚记录", SAMPLE_BODY.method[1]],
    };
    const refs = [
      { kind: "manual", id: "ev_manual_1", revision: "r1", role: "origin", eventFamilyId: "fam_origin_1", scopeRef: `ops:${gen}`, verifiedAt: 1_800_000_000_000, grantRef: null },
      { kind: "feedback", id: "ev_transfer_1", revision: "r1", role: "transfer", eventFamilyId: "fam_transfer_1", scopeRef: `ops:${gen}`, verifiedAt: 1_800_000_000_000, grantRef: null },
      { kind: "manual", id: "ev_counter_1", revision: "r1", role: "counterexample", eventFamilyId: "fam_counter_1", scopeRef: `ops:${gen}`, verifiedAt: 1_800_000_000_000, grantRef: null },
    ];
    const revisePayload = {
      requestId: "exp-revise-1",
      expectedRevision: 1,
      parentVersionId: v1,
      parentDigest: d1,
      body: body2,
      matchSpec: MATCH_SPEC,
      evidenceRefs: refs,
    };
    const revised = await inject(env.built, "POST", `/api/experiences/${id}/versions`, revisePayload);
    expect(revised.status).toBe(201);
    expect(revised.json.experienceId).toBe(id);
    expect(revised.json.versionId).not.toBe(v1);
    expect(revised.json.digest).toMatch(HEX64);
    expect(revised.json).toMatchObject({ deduplicated: false, mergeSuggested: false });
    const v2 = revised.json.versionId as string;
    const d2 = revised.json.digest as string;

    // Stale expectedRevision on revise is a 409 revision_conflict with currentRevision.
    const staleRevise = await inject(env.built, "POST", `/api/experiences/${id}/versions`, {
      ...revisePayload,
      requestId: "exp-revise-stale",
      parentVersionId: v2,
      parentDigest: d2,
    });
    expect(staleRevise.status).toBe(409);
    expect(staleRevise.json).toMatchObject({ code: "CONFLICT", reasonCode: "revision_conflict", nextAction: "reload", currentRevision: 2 });
    assertErrorEnvelope(staleRevise, env);

    const versionView = await inject(env.built, "GET", `/api/experiences/${id}/versions/${v2}`);
    expect(versionView.status).toBe(200);
    expect(versionView.json.version.versionId).toBe(v2);
    expect(versionView.json.version.parentVersionId).toBe(v1);
    expect(versionView.json.review.state).toBe("draft");
    expect(versionView.json.parent).toEqual({ versionId: v1, digest: d1 });
    expect(versionView.json.diffFromParent).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "body.method" })]),
    );
    expect(versionView.json.sourceSummaries).toHaveLength(3);
    expect(versionView.json.sourceSummaries.map((s: any) => s.id)).toEqual(["ev_manual_1", "ev_transfer_1", "ev_counter_1"]);
    for (const summary of versionView.json.sourceSummaries) {
      expect(summary.status).toBe("verified");
      // Synthetic (isolated) evidence is verified without a provider reason code.
      expect(summary.statusReason).toBe("not_checked");
    }
    expect(versionView.json.calibration).toBeNull();
    const missingVersion = await inject(env.built, "GET", `/api/experiences/${id}/versions/xv_missing_1`);
    expect(missingVersion.status).toBe(404);
    expect(missingVersion.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "version_not_found" });

    // Calibrate with missing classes: 200 with structureAllowed false and explicit missing reasons.
    const incomplete = await inject(env.built, "POST", `/api/experiences/${id}/calibrate`, {
      requestId: "cal-incomplete-1",
      versionId: v2,
      digest: d2,
      samples: GOOD_SAMPLES.slice(0, 2),
    });
    expect(incomplete.status).toBe(200);
    expect(incomplete.json).toMatchObject({
      versionId: v2,
      digest: d2,
      structureAllowed: false,
      complete: false,
      missing: ["distractor", "counterfactual", "insufficient"],
      nextAction: "add_distractor_samples",
    });
    expect(incomplete.json.reasonCodes).toEqual(
      expect.arrayContaining(["missing_distractors", "missing_counterfactual", "missing_insufficient"]),
    );
    expect((await inject(env.built, "GET", `/api/experiences/${id}`)).json.workingVersion.review.state).toBe("draft");

    // Stale digest -> 409 digest_mismatch.
    const staleDigest = await inject(env.built, "POST", `/api/experiences/${id}/calibrate`, {
      requestId: "cal-stale-1",
      versionId: v2,
      digest: "0".repeat(64),
      samples: GOOD_SAMPLES,
    });
    expect(staleDigest.status).toBe(409);
    expect(staleDigest.json).toMatchObject({ code: "CONFLICT", reasonCode: "digest_mismatch", nextAction: "reload", currentRevision: 3 });
    assertErrorEnvelope(staleDigest, env);

    // Complete calibration -> 200 structureAllowed true and working version becomes eligible.
    const cal = await calibrateEligible(env, id, v2, d2, "cal-good-1");
    expect(cal.json.missing).toEqual([]);
    expect(cal.json.reasonCodes).toEqual([]);
    expect(cal.json.calibrationRef).toMatch(/^cal_/);
    expect(cal.json.checks.every((c: any) => c.passed)).toBe(true);
    expect(cal.json.replay).toHaveLength(GOOD_SAMPLES.length);
    expect(cal.json.replay.every((r: any) => r.passed)).toBe(true);

    const afterCalRes = await inject(env.built, "GET", `/api/experiences/${id}`);
    const afterCal = afterCalRes.json;
    expect(afterCal.workingVersion.version.versionId).toBe(v2);
    expect(afterCal.workingVersion.review.state).toBe("eligible");
    expect(afterCal.summary.status).toBe("eligible");
    expect(afterCal.workingVersion.calibration).not.toBeNull();
    expect(afterCal.experience.revision).toBe(4);
    for (const action of ["start_experiment", "revoke", "preview", "revise", "purge"]) {
      expect(afterCal.allowedActions).toContain(action);
    }
    expect(afterCal.allowedActions).not.toContain("calibrate");
    expect(afterCal.allowedActions).not.toContain("approve");

    // Preview: one matching sample renders the block, one rewrite request is excluded by intent.
    const before = {
      expRevision: afterCal.experience.revision,
      reviewRevision: afterCal.workingVersion.review.revision,
      state: afterCal.workingVersion.review.state,
    };
    const preview = await inject(env.built, "POST", `/api/experiences/${id}/preview`, {
      versionId: v2,
      samples: [
        { id: "hit", text: "上线后系统报错，请按时间窗比较请求量并帮我排查原因" },
        { id: "rewrite", text: "帮我把这份上线公告润色成 50 字文案" },
      ],
    });
    expect(preview.status).toBe(200);
    expect(preview.json.versionId).toBe(v2);
    expect(preview.json.digest).toBe(d2);
    expect(preview.json.items).toHaveLength(2);
    const [hit, rewrite] = preview.json.items;
    expect(hit).toMatchObject({ id: "hit", matched: true, reason: "selected", blockedReason: null });
    expect(typeof hit.rendered).toBe("string");
    expect(hit.rendered).toContain("经验参考");
    expect(typeof hit.score).toBe("number");
    expect(rewrite).toMatchObject({ id: "rewrite", matched: false, reason: "excluded_intent", rendered: null });

    // Preview neither changes state nor writes exposure records.
    const afterPreview = (await inject(env.built, "GET", `/api/experiences/${id}`)).json;
    expect(afterPreview.experience.revision).toBe(before.expRevision);
    expect(afterPreview.workingVersion.review.revision).toBe(before.reviewRevision);
    expect(afterPreview.workingVersion.review.state).toBe(before.state);
    expect(existsSync(path.join(env.agentHome, "m8", env.workspaceId, "experience", "exposure"))).toBe(false);
    const previewSid = await createSessionId(env);
    const use = await inject(env.built, "GET", `/api/sessions/${previewSid}/runs/run-preview/experience-use`);
    expect(use.status).toBe(200);
    expect(use.json).toMatchObject({ runId: "run-preview", used: false, status: "none", items: [] });
  });

  it("T29 enforces the decision state machine over HTTP and revokes an eligible version", async () => {
    const env = await startEnv();
    const draft = await createDraft(env);
    const id = draft.experienceId;
    const v1 = draft.versionId;
    const d1 = draft.digest;

    // approve is blocked on a draft: the approval check reports why (CONFLICT + reasonCode).
    const approve = await inject(env.built, "POST", `/api/experiences/${id}/approve`, {
      requestId: "dec-approve-1",
      expectedRevision: 1,
      versionId: v1,
      digest: d1,
    });
    expect(approve.status).toBe(409);
    expect(approve.json).toMatchObject({ code: "CONFLICT", reasonCode: "review_not_pending", currentRevision: 1 });
    expect(typeof approve.json.nextAction).toBe("string");
    assertErrorEnvelope(approve, env);

    // reject only works from pending_review.
    const reject = await inject(env.built, "POST", `/api/experiences/${id}/reject`, {
      requestId: "dec-reject-1",
      expectedRevision: 1,
      versionId: v1,
      digest: d1,
      reason: "不够充分",
    });
    expect(reject.status).toBe(409);
    expect(reject.json).toMatchObject({ code: "INVALID_STATE", reasonCode: "not_pending_review" });

    // pause / resume on a non-active version.
    const pause = await inject(env.built, "POST", `/api/experiences/${id}/pause`, {
      requestId: "dec-pause-1",
      expectedRevision: 1,
      versionId: v1,
      digest: d1,
    });
    expect(pause.status).toBe(409);
    expect(pause.json).toMatchObject({ code: "INVALID_STATE", reasonCode: "not_active" });
    const resume = await inject(env.built, "POST", `/api/experiences/${id}/resume`, {
      requestId: "dec-resume-1",
      expectedRevision: 1,
      versionId: v1,
      digest: d1,
    });
    expect(resume.status).toBe(409);
    expect(resume.json).toMatchObject({ code: "INVALID_STATE", reasonCode: "not_paused" });

    // Version digest mismatch is rejected before the state machine.
    const wrongDigest = await inject(env.built, "POST", `/api/experiences/${id}/revoke`, {
      requestId: "dec-revoke-bad-digest",
      expectedRevision: 1,
      versionId: v1,
      digest: "0".repeat(64),
      reason: "演练撤回",
    });
    expect(wrongDigest.status).toBe(409);
    expect(wrongDigest.json).toMatchObject({ code: "CONFLICT", reasonCode: "digest_mismatch", nextAction: "reload", currentRevision: 1 });

    await calibrateEligible(env, id, v1, d1, "cal-dec-1");

    // Stale aggregate revision on reject -> 409 revision_conflict.
    const staleReject = await inject(env.built, "POST", `/api/experiences/${id}/reject`, {
      requestId: "dec-reject-stale",
      expectedRevision: 1,
      versionId: v1,
      digest: d1,
      reason: "旧修订",
    });
    expect(staleReject.status).toBe(409);
    expect(staleReject.json).toMatchObject({ code: "CONFLICT", reasonCode: "revision_conflict", nextAction: "reload", currentRevision: 2 });

    // Revoke requires a reason.
    const noReason = await inject(env.built, "POST", `/api/experiences/${id}/revoke`, {
      requestId: "dec-revoke-noreason",
      expectedRevision: 2,
      versionId: v1,
      digest: d1,
    });
    expect(noReason.status).toBe(400);
    expect(noReason.json).toMatchObject({ code: "INVALID_COMMAND", reasonCode: "reason_required" });
    assertErrorEnvelope(noReason, env);
    expect((await inject(env.built, "GET", `/api/experiences/${id}`)).json.workingVersion.review.state).toBe("eligible");

    const revoked = await inject(env.built, "POST", `/api/experiences/${id}/revoke`, {
      requestId: "dec-revoke-1",
      expectedRevision: 2,
      versionId: v1,
      digest: d1,
      reason: "演练撤回",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.json.experience.workingVersionId).toBeNull();
    expect(revoked.json.experience.revision).toBe(3);
    expect(revoked.json.workingVersion).toBeNull();
    expect(revoked.json.versions.find((v: any) => v.versionId === v1).state).toBe("revoked");
    expect(revoked.json.summary.status).toBe("draft-combined");
    for (const action of ["approve", "calibrate", "start_experiment", "revoke"]) {
      expect(revoked.json.allowedActions).not.toContain(action);
    }
    expect(revoked.json.allowedActions).toContain("revise");
    expect(revoked.json.allowedActions).toContain("purge");

    // Revoking an already-revoked version is an invalid state.
    const revokeAgain = await inject(env.built, "POST", `/api/experiences/${id}/revoke`, {
      requestId: "dec-revoke-2",
      expectedRevision: 3,
      versionId: v1,
      digest: d1,
      reason: "重复撤回",
    });
    expect(revokeAgain.status).toBe(409);
    expect(revokeAgain.json).toMatchObject({ code: "INVALID_STATE", reasonCode: "already_revoked" });
  });

  it("T29 enforces experiment eligibility and validation, and 404s unknown experiment ids", async () => {
    const env = await startEnv();
    const draft = await createDraft(env);
    const id = draft.experienceId;

    const startBody = {
      requestId: "xexp-1",
      versionId: draft.versionId,
      digest: draft.digest,
      kind: "method_gain",
      datasetId: "exp_incident_attribution_v1",
      budget: { maxTokens: 1000, maxPairs: 6 },
    };
    const notEligible = await inject(env.built, "POST", `/api/experiences/${id}/experiments`, startBody);
    expect(notEligible.status).toBe(409);
    expect(notEligible.json).toMatchObject({ code: "INVALID_STATE", reasonCode: "not_eligible", nextAction: "calibrate" });
    assertErrorEnvelope(notEligible, env);

    const invalidBody = await inject(env.built, "POST", `/api/experiences/${id}/experiments`, { requestId: "xexp-bad-1" });
    expect(invalidBody.status).toBe(400);
    expect(invalidBody.json.code).toBe("INVALID_COMMAND");

    const unknown = await inject(env.built, "GET", "/api/experience-experiments/xexp_missing_1");
    expect(unknown.status).toBe(404);
    expect(unknown.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "experiment_not_found" });
    assertErrorEnvelope(unknown, env);

    const cancelUnknown = await inject(env.built, "POST", "/api/experience-experiments/xexp_missing_1/cancel", {
      requestId: "cancel-xexp-1",
      reason: "取消",
    });
    expect(cancelUnknown.status).toBe(404);
    expect(cancelUnknown.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "experiment_not_found" });
    const cancelInvalid = await inject(env.built, "POST", "/api/experience-experiments/xexp_missing_1/cancel", {});
    expect(cancelInvalid.status).toBe(400);

    // from-release: validation and unknown release.
    const releaseMissing = await inject(env.built, "POST", "/api/experiences/from-release", {
      requestId: "rel-1",
      releaseId: "rel_missing_1",
      family: "incident_attribution",
      methodKey: "compare.actual_deployments",
    });
    expect(releaseMissing.status).toBe(404);
    expect(releaseMissing.json).toMatchObject({ code: "NOT_FOUND", reasonCode: "release_not_found" });
    const releaseBad = await inject(env.built, "POST", "/api/experiences/from-release", { requestId: "rel-2" });
    expect(releaseBad.status).toBe(400);

    // No experiment job or record was queued by any rejected request.
    expect(existsSync(path.join(env.agentHome, "m8", env.workspaceId, "experience", "experiments"))).toBe(false);
    const bindingsDir = path.join(env.agentHome, "m8", env.workspaceId, "experience", "receipts", "experiments");
    expect(existsSync(bindingsDir) ? readdirSync(bindingsDir) : []).toEqual([]);
  });

  it("T29 gates policy changes behind confirmation, honors stop-all, and stays idempotent", async () => {
    const env = await startEnv();
    const draft = await createDraft(env);
    const id = draft.experienceId;
    const versionId = draft.versionId;
    await calibrateEligible(env, id, versionId, draft.digest, "cal-policy-1");

    const initial = await inject(env.built, "GET", "/api/experience-policies/ops");
    expect(initial.status).toBe(200);
    expect(initial.json.policy).toMatchObject({
      mode: "off",
      revision: 0,
      generation: 0,
      stopEpoch: 0,
      allowedVersionIds: [],
      channels: [],
    });
    expect(initial.json.policy.scenarioGeneration).toMatch(GEN_ID);
    expect(initial.json).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off", globalStopEpoch: 0 });

    const shadowPayload = {
      expectedRevision: 0,
      mode: "shadow",
      channels: ["web"],
      allowedVersionIds: [versionId],
      validUntil: null,
      grantRef: "test",
    };
    // Widening without confirmExpansion is rejected.
    const noConfirm = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      ...shadowPayload,
      requestId: "pol-1",
    });
    expect(noConfirm.status).toBe(409);
    expect(noConfirm.json).toMatchObject({
      code: "CONFLICT",
      reasonCode: "confirmation_required",
      nextAction: "confirm_scope",
      currentRevision: 0,
    });
    assertErrorEnvelope(noConfirm, env);

    const shadow = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      ...shadowPayload,
      requestId: "pol-2",
      confirmExpansion: true,
    });
    expect(shadow.status).toBe(200);
    expect(shadow.json).toMatchObject({ effectiveMode: "shadow", effectiveReason: null, globalStopEpoch: 0 });
    expect(shadow.json.policy).toMatchObject({
      mode: "shadow",
      revision: 1,
      generation: 1,
      stopEpoch: 0,
      channels: ["web"],
      allowedVersionIds: [versionId],
      grantRef: "test",
      validUntil: null,
    });

    // Stale expectedRevision -> 409 revision_conflict with currentRevision.
    const staleRevision = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      ...shadowPayload,
      requestId: "pol-3",
      confirmExpansion: true,
    });
    expect(staleRevision.status).toBe(409);
    expect(staleRevision.json).toMatchObject({ code: "CONFLICT", reasonCode: "revision_conflict", currentRevision: 1 });
    assertErrorEnvelope(staleRevision, env);

    // enabled requires an ACTIVE version; the calibrated-but-not-approved version is rejected.
    const enabledNotActive = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      requestId: "pol-4",
      expectedRevision: 1,
      mode: "enabled",
      channels: ["web"],
      allowedVersionIds: [versionId],
      validUntil: null,
      grantRef: "test",
      confirmExpansion: true,
    });
    expect(enabledNotActive.status).toBe(409);
    expect(enabledNotActive.json).toMatchObject({ code: "CONFLICT", reasonCode: "version_not_active", nextAction: "approve_first" });

    // enabled without any whitelisted version is invalid input.
    const enabledEmpty = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      requestId: "pol-empty",
      expectedRevision: 1,
      mode: "enabled",
      channels: ["web"],
      allowedVersionIds: [],
      validUntil: null,
      grantRef: "test",
      confirmExpansion: true,
    });
    expect(enabledEmpty.status).toBe(400);
    expect(enabledEmpty.json).toMatchObject({ code: "INVALID_COMMAND", reasonCode: "versions_required" });
    // Rejected PUTs did not change the stored policy.
    expect((await inject(env.built, "GET", "/api/experience-policies/ops")).json).toMatchObject({
      policy: { mode: "shadow", revision: 1 },
      effectiveMode: "shadow",
    });

    // Global stop-all bumps the epoch and makes the existing policy stale.
    const stop = await inject(env.built, "POST", "/api/experience-policies/stop-all", {
      requestId: "stop-1",
      reason: "演练急停",
    });
    expect(stop.status).toBe(200);
    expect(stop.json.persisted).toBe(true);
    expect(stop.json.stop).toMatchObject({ epoch: 1, reason: "演练急停", requestId: "stop-1" });
    expect(typeof stop.json.stop.stoppedAt).toBe("number");

    const afterStop = await inject(env.built, "GET", "/api/experience-policies/ops");
    expect(afterStop.json).toMatchObject({
      effectiveMode: "off",
      effectiveReason: "policy_stale",
      globalStopEpoch: stop.json.stop.epoch,
    });
    expect(afterStop.json.policy).toMatchObject({ mode: "shadow", revision: 1, stopEpoch: 0 });

    // Re-enabling after stop-all needs fresh explicit confirmation (effective grant is now empty).
    const reenableNoConfirm = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      ...shadowPayload,
      requestId: "pol-5",
      expectedRevision: 1,
    });
    expect(reenableNoConfirm.status).toBe(409);
    expect(reenableNoConfirm.json).toMatchObject({
      code: "CONFLICT",
      reasonCode: "confirmation_required",
      nextAction: "confirm_scope",
      currentRevision: 1,
    });
    const reenabled = await inject(env.built, "PUT", "/api/experience-policies/ops", {
      ...shadowPayload,
      requestId: "pol-6",
      expectedRevision: 1,
      confirmExpansion: true,
    });
    expect(reenabled.status).toBe(200);
    expect(reenabled.json).toMatchObject({ effectiveMode: "shadow", effectiveReason: null });
    expect(reenabled.json.policy).toMatchObject({ mode: "shadow", revision: 2, stopEpoch: stop.json.stop.epoch });
    expect(reenabled.json.globalStopEpoch).toBe(stop.json.stop.epoch);

    // stop-all idempotency: same requestId + same reason -> same result; different reason -> 409.
    const stopReplay = await inject(env.built, "POST", "/api/experience-policies/stop-all", {
      requestId: "stop-1",
      reason: "演练急停",
    });
    expect(stopReplay.status).toBe(200);
    expect(stopReplay.json).toEqual(stop.json);
    const stopConflict = await inject(env.built, "POST", "/api/experience-policies/stop-all", {
      requestId: "stop-1",
      reason: "不同原因",
    });
    expect(stopConflict.status).toBe(409);
    expect(stopConflict.json).toMatchObject({ code: "CONFLICT", reasonCode: "request_id_conflict" });
    const stopInvalid = await inject(env.built, "POST", "/api/experience-policies/stop-all", { requestId: "stop-bad" });
    expect(stopInvalid.status).toBe(400);
    // Unknown scenarios are 404 on both policy routes.
    expect((await inject(env.built, "GET", "/api/experience-policies/ghost")).status).toBe(404);
    const putGhost = await inject(env.built, "PUT", "/api/experience-policies/ghost", {
      requestId: "pol-ghost",
      expectedRevision: 0,
      mode: "off",
      channels: [],
      allowedVersionIds: [],
      validUntil: null,
    });
    expect(putGhost.status).toBe(404);
    expect(putGhost.json.reasonCode).toBe("scenario_not_found");
  });

  it("T28/T29 paginates experiences with limit=1 and a stable, non-overlapping cursor", async () => {
    const env = await startEnv();
    const ids: string[] = [];
    for (const [index, methodKey] of ["compare.alpha", "compare.beta", "compare.gamma"].entries()) {
      const created = await createDraft(env, {
        requestId: `page-create-${index + 1}`,
        methodKey,
      });
      ids.push(created.experienceId);
    }
    const full = await inject(env.built, "GET", "/api/experiences?scenarioId=ops");
    expect(full.status).toBe(200);
    expect(full.json.items).toHaveLength(3);
    expect(full.json.nextCursor).toBeNull();
    expect(full.json.items.map((i: any) => i.id).sort()).toEqual([...ids].sort());

    const walk: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = `/api/experiences?scenarioId=ops&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await inject(env.built, "GET", url);
      expect(page.status).toBe(200);
      expect(page.json.items).toHaveLength(1);
      expect(walk.some((w) => w.id === page.json.items[0].id)).toBe(false);
      walk.push(page.json.items[0]);
      cursor = page.json.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor);
    expect(pages).toBe(3);
    expect(walk.map((i) => i.id)).toEqual(full.json.items.map((i: any) => i.id));
    const sorted = [...walk].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(walk.map((i) => i.id)).toEqual(sorted.map((i) => i.id));
  });

  it("T29 rejects wrong purge preview refs without removing anything", async () => {
    const env = await startEnv();
    const draft = await createDraft(env);
    const id = draft.experienceId;

    const preview = await inject(env.built, "POST", `/api/experiences/${id}/purge-preview`);
    expect(preview.status).toBe(200);
    expect(preview.json.previewRef).toMatch(/^pp_/);
    expect(preview.json.experienceId).toBe(id);
    expect(preview.json.targets).toEqual([
      expect.objectContaining({ versionId: draft.versionId, state: "draft", title: SAMPLE_BODY.title, digest: draft.digest }),
    ]);
    expect(Array.isArray(preview.json.retained)).toBe(true);
    expect(preview.json.retained.length).toBeGreaterThan(0);
    expect(preview.json.retainedReleases).toEqual([]);
    expect(typeof preview.json.expiresAt).toBe("number");
    expect(preview.json.expiresAt).toBeGreaterThan(Date.now());

    const wrongRef = await inject(env.built, "POST", `/api/experiences/${id}/purge`, {
      requestId: "purge-wrong",
      previewRef: "pp_wrong_ref_0000000000",
    });
    expect(wrongRef.status).toBe(409);
    expect(wrongRef.json).toMatchObject({ code: "CONFLICT", reasonCode: "preview_invalid", nextAction: "preview_again" });
    assertErrorEnvelope(wrongRef, env);

    // Nothing was removed by the rejected purge.
    const detail = await inject(env.built, "GET", `/api/experiences/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.workingVersion.review.state).toBe("draft");
  });

  it("T29 purges after a valid purge-preview reference", async () => {
    const env = await startEnv();
    const draft = await createDraft(env);
    const id = draft.experienceId;

    const preview = await inject(env.built, "POST", `/api/experiences/${id}/purge-preview`);
    expect(preview.status).toBe(200);
    // The runtime computes previewRef from the wall clock (Date.now); ensure at least 1ms
    // elapsed between the preview response and the purge request so the outcome is deterministic.
    spinPast(3);

    const purged = await inject(env.built, "POST", `/api/experiences/${id}/purge`, {
      requestId: "purge-1",
      previewRef: preview.json.previewRef,
    });
    // KNOWN RUNTIME BUG (reported, not worked around): previewPurge hashes `now` into previewRef
    // and service.purgeExperience recomputes previewPurge at purge time, so a valid previewRef
    // from a previous request yields 409 preview_invalid / nextAction preview_again here.
    expect(purged.status).toBe(200);
    expect(purged.json).toMatchObject({
      experienceId: id,
      removedVersionIds: [draft.versionId],
      remainingVersionIds: [],
      complete: true,
    });
    expect((await inject(env.built, "GET", `/api/experiences/${id}`)).status).toBe(404);
    const list = await inject(env.built, "GET", "/api/experiences?scenarioId=ops");
    expect(list.status).toBe(200);
    expect(list.json.items.some((i: any) => i.id === id)).toBe(false);
  });
});
