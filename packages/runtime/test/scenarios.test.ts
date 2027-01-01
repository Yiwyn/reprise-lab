import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventHub } from "../src/events/event-hub.js";
import { PermissionBroker } from "../src/permissions/broker.js";
import { DiscoveryRun } from "../src/evals/discovery.js";
import { EvalCenter, EvalStore, RuntimeError, ScenarioStore } from "../src/index.js";

describe("ScenarioStore", () => {
  let tmp: string;
  let store: ScenarioStore;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "scenarios-test-"));
    store = new ScenarioStore({ agentHome: tmp });
    store.init();
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("creates, lists, updates and deletes scenarios persisted under $AGENT_HOME/scenarios", () => {
    const created = store.create({
      id: "crm",
      name: "  CRM 助手  ",
      description: "  客户跟进  ",
      model: "mockllm/mock-2",
      mcpServers: ["crm", "crm"],
      skills: ["crm-skill"],
      permissions: { allow: ["mcp__crm__*", "mcp__crm__*"], deny: ["bash"] },
      systemPrompt: "只回答 CRM 相关问题",
    });
    expect(created.id).toBe("crm");
    expect(created.name).toBe("CRM 助手");
    expect(created.description).toBe("客户跟进");
    expect(created.model).toBe("mockllm/mock-2");
    expect(created.mcpServers).toEqual(["crm"]);
    expect(created.skills).toEqual(["crm-skill"]);
    expect(created.permissions).toEqual({ allow: ["mcp__crm__*"], deny: ["bash"] });
    expect(created.systemPrompt).toBe("只回答 CRM 相关问题");
    expect(created.updatedAt).toBeGreaterThanOrEqual(created.createdAt);

    const file = path.join(tmp, "scenarios", "crm", "scenario.json");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).name).toBe("CRM 助手");
    expect(existsSync(store.skillDir("crm"))).toBe(true);

    const minimal = store.create({ id: "plain", name: "普通" });
    expect(minimal.model).toBeNull();
    expect(minimal.mcpServers).toBeNull();
    expect(minimal.skills).toBeNull();
    expect(minimal.permissions).toBeNull();
    expect(minimal.systemPrompt).toBe("");

    expect(store.list().map((s) => s.id).sort()).toEqual(["crm", "plain"]);
    expect(store.get("crm")?.name).toBe("CRM 助手");
    expect(store.get("missing")).toBeNull();

    const updated = store.update("crm", {
      id: "crm",
      name: "CRM 助手 v2",
      mcpServers: null,
      skills: [],
      permissions: null,
      model: null,
      systemPrompt: "新规则",
    });
    expect(updated.name).toBe("CRM 助手 v2");
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
    expect(updated.mcpServers).toBeNull();
    expect(updated.skills).toEqual([]);
    expect(updated.permissions).toBeNull();
    expect(updated.model).toBeNull();
    expect(updated.systemPrompt).toBe("新规则");

    expect(store.delete("crm")).toBe(true);
    expect(store.delete("crm")).toBe(false);
    expect(store.get("crm")).toBeNull();
    expect(existsSync(path.join(tmp, "scenarios", "crm"))).toBe(false);
  });

  it("defaults new scenarios to policy off and records issues/cycles only under explicit D03 policy modes", () => {
    const evalStore = new EvalStore({ agentHome: tmp, workspace: tmp });
    evalStore.init();
    const now = Date.UTC(2026, 0, 1, 9, 0, 0);
    const scenarioStore = new ScenarioStore({ agentHome: tmp, now: () => now });
    scenarioStore.init();
    const center = new EvalCenter({
      kernel: { agentHome: tmp, workspace: tmp, defaultModel: null, runIsolated: async () => { throw new Error("unexpected inference"); } },
      store: evalStore, scenarios: scenarioStore, resolveModel: () => null, now: () => now,
      reloadLiveSessions: async () => {}, refreshScenarioSessions: async () => {},
    });
    const scenario = scenarioStore.create({ id: "pilot", name: "测试" });
    expect(scenario.policy.mode).toBe("off");
    expect(scenario.policy.enabledAt).toBeNull();
    expect(scenarioStore.listPolicyAudit("pilot")[0]).toMatchObject({ action: "policy_defaulted", policyRevision: 1, mode: "off" });
    const observed = new DiscoveryRun("run_1", now);
    expect(observed.evidence(["普通问题"])).toBeUndefined();
    observed.recordFailure("list", "a");
    observed.recordFailure("list", "a");
    expect(observed.evidence([])).toBeUndefined();
    observed.recordFailure("list", "b");
    const evidence = observed.evidence([])!;
    expect(center.recordDiscoveryEvidence("pilot", "s1", evidence, { entryId: "e1", source: "web" })).toMatchObject({ ignored: true });
    expect(center.listDiscoverySignals()).toHaveLength(0);

    const observe = scenarioStore.update("pilot", {
      id: "pilot", name: "观察",
      policy: { mode: "observe", allowedSources: ["web"] },
    });
    expect(observe.policy).toMatchObject({ mode: "observe", policyRevision: 2, enabledAt: now, allowedSources: ["web"] });
    // Unknown source or evidence observed before enabledAt is never collected.
    expect(center.recordDiscoveryEvidence("pilot", "s0", { ...evidence, runId: "run_0", observedAt: now - 1 }, { entryId: "e0", source: "web" })).toMatchObject({ ignored: true });
    expect(center.recordDiscoveryEvidence("pilot", "s1", evidence, { entryId: "e1", source: "unknown" })).toMatchObject({ ignored: true });
    expect(center.recordDiscoveryEvidence("pilot", "s1", evidence, { entryId: "e1", source: "web" })).toMatchObject({ ignored: false });
    expect(center.listDiscoveryIssues()).toHaveLength(1);
    expect(center.listCycles()).toHaveLength(0);

    // assist adds threshold auto draft cycles; same-tool evidence creates advice-only issue.
    scenarioStore.update("pilot", { id: "pilot", name: "辅助", policy: { mode: "assist", allowedSources: ["web"] } });
    const correction = new DiscoveryRun("run_1", now + 1000).evidence(["不对，订单 A-1 状态错了"])!;
    expect(center.recordDiscoveryEvidence("pilot", "s2", correction, { entryId: "e2", source: "web" })).toMatchObject({ ignored: false });
    const second = center.recordDiscoveryEvidence("pilot", "s3", { ...correction, runId: "run_2", observedAt: now + 2000 }, { entryId: "e3", source: "web" });
    expect(second.cycle?.source.discovery).toMatchObject({ policyMode: "assist", policyRevision: 3, kind: "correction" });
    expect(center.createCycle({ scenarioId: "pilot", sessionId: "s3" }).events[0]?.actor).toBe("user");
  });

  it("rejects duplicate ids, invalid ids and missing scenarios", () => {
    store.create({ id: "crm", name: "CRM" });
    expect(() => store.create({ id: "crm", name: "again" })).toThrow(RuntimeError);
    expect(() => store.create({ id: "crm", name: "again" })).toThrow(/已存在/);
    expect(() => store.create({ id: "../escape", name: "bad" })).toThrow(RuntimeError);
    expect(() => store.create({ id: "bad id", name: "bad" })).toThrow(RuntimeError);
    expect(() => store.update("missing", { id: "missing", name: "x" })).toThrow(/不存在/);
    expect(() => store.skillDir("../escape")).toThrow(/非法的场景 id/);
  });
});

describe("PermissionBroker scenario overlays", () => {
  it("unions scenario allow/deny patterns with the global policy per session", async () => {
    const hub = new EventHub({ deltaFlushMs: 1000 });
    const broker = new PermissionBroker({ hub, policy: { allow: ["read"], deny: [] }, timeoutMs: 5000 });
    broker.setSessionPolicyOverlay("s1", { allow: ["mcp__crm__*"], deny: ["bash"] });
    expect(broker.getEffectivePolicy("s1")).toEqual({
      allow: ["read", "mcp__crm__*"],
      deny: ["bash"],
    });
    expect(broker.getEffectivePolicy("s2")).toEqual({ allow: ["read"], deny: [] });
    expect(await broker.authorize("s1", { toolCallId: "c1", toolName: "mcp__crm__query", input: {} })).toBe(true);
    expect(await broker.authorize("s1", { toolCallId: "c2", toolName: "bash", input: { command: "ls" } })).toBe(false);

    // Global policy changes apply on top of scenario overlays; deny always wins.
    broker.setPolicy({ allow: ["read", "grep"], deny: ["write"] });
    expect(broker.getEffectivePolicy("s1")).toEqual({
      allow: ["read", "grep", "mcp__crm__*"],
      deny: ["write", "bash"],
    });
    expect(await broker.authorize("s1", { toolCallId: "c3", toolName: "write", input: {} })).toBe(false);

    broker.setSessionPolicyOverlay("s1", null);
    expect(broker.getEffectivePolicy("s1")).toEqual({ allow: ["read", "grep"], deny: ["write"] });

    broker.setSessionPolicyOverlay("s2", { allow: ["mcp__x__*"] });
    broker.forgetSession("s2");
    expect(broker.getEffectivePolicy("s2")).toEqual({ allow: ["read", "grep"], deny: ["write"] });
  });
});
