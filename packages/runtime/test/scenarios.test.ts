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

  it("creates opt-in discovery drafts once per problem within the scenario's UTC daily limit", () => {
    const evalStore = new EvalStore({ agentHome: tmp, workspace: tmp });
    evalStore.init();
    const center = new EvalCenter({
      kernel: { agentHome: tmp, workspace: tmp, defaultModel: null, runIsolated: async () => { throw new Error("unexpected inference"); } },
      store: evalStore, scenarios: store, resolveModel: () => null,
      reloadLiveSessions: async () => {}, refreshScenarioSessions: async () => {},
    });
    const scenario = store.create({ id: "pilot", name: "测试" });
    const observed = new DiscoveryRun("run_1");
    expect(observed.evidence(["普通问题"])).toBeUndefined();
    observed.recordFailure("list", "a");
    observed.recordFailure("list", "a");
    expect(observed.evidence([])).toBeUndefined();
    observed.recordFailure("list", "b");
    const evidence = observed.evidence([])!;
    expect(center.createDiscoveredCycle("pilot", "s1", evidence)).toBeUndefined();
    store.update("pilot", { ...scenario, discoveryEnabled: true });
    expect(store.update("pilot", { id: "pilot", name: "renamed" }).discoveryEnabled).toBe(true);
    const created = center.createDiscoveredCycle("pilot", "s1", evidence)!;
    expect(evalStore.getCycle(created.id)).toMatchObject({
      status: "draft", proposalIds: [], evolutionIds: [], events: [{ actor: "system" }],
      source: { sessionId: "s1", discovery: { kind: "tool_failures", callIds: ["a", "b"] } },
    });
    expect(center.createDiscoveredCycle("pilot", "s1", { ...evidence, runId: "run_2" })).toBeUndefined();
    const correction = observed.evidence(["不对，我问的是第二页"])!;
    expect(correction.kind).toBe("correction");
    expect(new DiscoveryRun("run_1").evidence(["不是这样，应该看第二页"])?.kind).toBe("correction");
    expect(new DiscoveryRun("run_1").evidence(["You're wrong about the page"])?.kind).toBe("correction");
    expect(new DiscoveryRun("run_1").evidence(["不需要，谢谢"])).toBeUndefined();
    expect(center.createDiscoveredCycle("pilot", "s1", correction)).toBeDefined();
    expect(center.createDiscoveredCycle("pilot", "s2", correction)).toBeDefined();
    expect(center.createDiscoveredCycle("pilot", "s3", correction)).toBeUndefined();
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
