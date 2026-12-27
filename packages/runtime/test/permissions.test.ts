import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@reprise-lab/protocol";
import { EventHub } from "../src/events/event-hub.js";
import {
  PermissionBroker,
  evaluatePolicy,
  matchesToolPattern,
  summarizeToolCall,
} from "../src/permissions/broker.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("permission policy", () => {
  it("matches exact and wildcard patterns", () => {
    expect(matchesToolPattern("bash", "bash")).toBe(true);
    expect(matchesToolPattern("mcp__*", "mcp__mock__echo_tool")).toBe(true);
    expect(matchesToolPattern("write", "write_other")).toBe(false);
    expect(matchesToolPattern("*__delete_*", "mcp__db__delete_row")).toBe(true);
  });

  it("evaluates deny > allow > ask", () => {
    const policy = { allow: ["read", "grep", "mcp__safe__*"], deny: ["mcp__safe__drop"] };
    expect(evaluatePolicy("read", policy)).toBe("allow");
    expect(evaluatePolicy("grep", policy)).toBe("allow");
    expect(evaluatePolicy("bash", policy)).toBe("ask");
    expect(evaluatePolicy("mcp__other__x", policy)).toBe("ask");
    expect(evaluatePolicy("mcp__safe__echo", policy)).toBe("allow");
    expect(evaluatePolicy("mcp__safe__drop", policy)).toBe("deny");
  });

  it("summarizes common tool calls", () => {
    expect(summarizeToolCall("bash", { command: "ls -la" })).toBe("执行命令：ls -la");
    expect(summarizeToolCall("write", { path: "a.txt", content: "x" })).toBe("写入文件：a.txt");
    expect(summarizeToolCall("mcp__s__t", {})).toBe("调用 MCP 工具：mcp__s__t");
    expect(summarizeToolCall("remember", { note: "x" })).toBe("调用工具：remember");
  });
});

describe("PermissionBroker", () => {
  function setup(timeoutMs = 5000) {
    const events: SessionEvent[] = [];
    const hub = new EventHub({ deltaFlushMs: 1000, onEvent: (e) => events.push(e) });
    const broker = new PermissionBroker({ hub, timeoutMs });
    return { hub, broker, events };
  }

  it("allows read-only tools without asking", async () => {
    const { broker, events, hub } = setup();
    const allow = await broker.authorize("s1", { toolCallId: "c1", toolName: "read", input: { path: "a" } });
    expect(allow).toBe(true);
    expect(events).toHaveLength(0);
    hub.disposeAll();
  });

  it("denies policy-denied tools without asking", async () => {
    const hub = new EventHub({ deltaFlushMs: 1000 });
    const broker = new PermissionBroker({ hub, policy: { allow: [], deny: ["bash"] } });
    expect(await broker.authorize("s1", { toolCallId: "c1", toolName: "bash", input: { command: "rm -rf /" } })).toBe(false);
    hub.disposeAll();
  });

  it("asks for bash, waits for allow, and emits requested/resolved", async () => {
    const { broker, events, hub } = setup();
    const p = broker.authorize("s1", { toolCallId: "c1", toolName: "bash", input: { command: "ls" } });
    await tick();
    expect(events.map((e) => e.type)).toEqual(["permission.requested"]);
    const req = events[0];
    expect(req.type === "permission.requested" && req.payload.summary).toBe("执行命令：ls");
    const pending = broker.listPending("s1");
    expect(pending).toHaveLength(1);
    expect(broker.listPending("other")).toHaveLength(0);
    expect(broker.respond("other", pending[0].requestId, "allow")).toBe(false);
    expect(broker.respond("s1", pending[0].requestId, "allow")).toBe(true);
    expect(await p).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["permission.requested", "permission.resolved"]);
    expect(broker.listPending("s1")).toHaveLength(0);
    // responding twice is rejected
    expect(broker.respond("s1", pending[0].requestId, "deny")).toBe(false);
    hub.disposeAll();
  });

  it("blocks when the user denies", async () => {
    const { broker, events, hub } = setup();
    const p = broker.authorize("s1", { toolCallId: "c1", toolName: "write", input: { path: "x" } });
    await tick();
    const req = broker.listPending("s1")[0];
    broker.respond("s1", req.requestId, "deny");
    expect(await p).toBe(false);
    const resolved = events.find((e) => e.type === "permission.resolved");
    expect(resolved && resolved.type === "permission.resolved" && resolved.payload.decision).toBe("deny");
    hub.disposeAll();
  });

  it("auto-denies on timeout", async () => {
    const { broker, events, hub } = setup(5);
    const allow = await broker.authorize("s1", { toolCallId: "c1", toolName: "bash", input: { command: "sleep 1" } });
    expect(allow).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["permission.requested", "permission.resolved"]);
    expect(broker.listPending("s1")).toHaveLength(0);
    hub.disposeAll();
  });

  it("cancelSession denies only that session's pending requests", async () => {
    const { broker, hub } = setup();
    const p1 = broker.authorize("s1", { toolCallId: "c1", toolName: "bash", input: { command: "a" } });
    const p2 = broker.authorize("s2", { toolCallId: "c2", toolName: "bash", input: { command: "b" } });
    await tick();
    broker.cancelSession("s1");
    expect(await p1).toBe(false);
    expect(broker.listPending("s1")).toHaveLength(0);
    expect(broker.listPending("s2")).toHaveLength(1);
    broker.respond("s2", broker.listPending("s2")[0].requestId, "allow");
    expect(await p2).toBe(true);
    hub.disposeAll();
  });

  it("allow_session grants only that tool in that session and survives cancelSession until forgetSession", async () => {
    const { broker, events, hub } = setup();
    const p1 = broker.authorize("s1", { toolCallId: "c1", toolName: "bash", input: { command: "a" } });
    await tick();
    const reqId = broker.listPending("s1")[0].requestId;
    expect(broker.respond("s1", reqId, "allow_session")).toBe(true);
    expect(await p1).toBe(true);
    const resolved = events.find((e) => e.type === "permission.resolved");
    expect(resolved && resolved.type === "permission.resolved" && resolved.payload.decision).toBe("allow_session");
    expect(broker.isSessionAllowed("s1", "bash")).toBe(true);
    expect(broker.isSessionAllowed("s1", "write")).toBe(false);
    expect(broker.isSessionAllowed("s2", "bash")).toBe(false);

    const countBefore = events.length;
    expect(await broker.authorize("s1", { toolCallId: "c2", toolName: "bash", input: { command: "b" } })).toBe(true);
    expect(events.length).toBe(countBefore);

    // A different tool still asks, and other sessions still ask for bash.
    const pWrite = broker.authorize("s1", { toolCallId: "c3", toolName: "write", input: { path: "x" } });
    const pOther = broker.authorize("s2", { toolCallId: "c4", toolName: "bash", input: { command: "c" } });
    await tick();
    expect(broker.listPending("s1")).toHaveLength(1);
    expect(broker.listPending("s2")).toHaveLength(1);
    broker.cancelSession("s1");
    expect(await pWrite).toBe(false);
    // Cancelling pending prompts (e.g. abort) keeps session grants; only archive/dispose forgets them.
    expect(broker.isSessionAllowed("s1", "bash")).toBe(true);
    broker.respond("s2", broker.listPending("s2")[0].requestId, "deny");
    expect(await pOther).toBe(false);
    broker.forgetSession("s1");
    expect(broker.isSessionAllowed("s1", "bash")).toBe(false);
    hub.disposeAll();
  });

  it("updates policy dynamically and deny overrides session grants", async () => {
    const { broker, hub } = setup();
    broker.setPolicy({ allow: ["read", "write"], deny: ["bash"] });
    expect(broker.getPolicy()).toEqual({ allow: ["read", "write"], deny: ["bash"] });
    expect(await broker.authorize("s1", { toolCallId: "c1", toolName: "write", input: { path: "a" } })).toBe(true);
    expect(await broker.authorize("s1", { toolCallId: "c2", toolName: "bash", input: { command: "x" } })).toBe(false);

    const p = broker.authorize("s1", { toolCallId: "c3", toolName: "edit", input: { path: "a" } });
    await tick();
    broker.respond("s1", broker.listPending("s1")[0].requestId, "allow_session");
    expect(await p).toBe(true);
    expect(await broker.authorize("s1", { toolCallId: "c4", toolName: "edit", input: { path: "b" } })).toBe(true);

    broker.setPolicy({ allow: ["read"], deny: ["edit"] });
    expect(await broker.authorize("s1", { toolCallId: "c5", toolName: "edit", input: { path: "c" } })).toBe(false);
    hub.disposeAll();
  });
});
