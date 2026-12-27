import { describe, expect, it } from "vitest";
import {
  currentRequestHeaders,
  headersFingerprint,
  interpolateEnv,
  mergeHeaders,
  normalizeIncomingHeaders,
  parseMcpForwardConfig,
  resolveForwardedHeaders,
  runWithRequestHeaders,
} from "../src/index.js";

describe("interpolateEnv", () => {
  it("replaces ${VAR} inline (multiple references allowed)", () => {
    expect(interpolateEnv("Bearer ${TOKEN}", "x", { TOKEN: "abc" })).toBe("Bearer abc");
    expect(interpolateEnv("${A}-${B}-${A}", "x", { A: "1", B: "2" })).toBe("1-2-1");
    expect(interpolateEnv("plain-value", "x", {})).toBe("plain-value");
    expect(interpolateEnv("${EMPTY}", "x", { EMPTY: "" })).toBe("");
  });

  it("throws with the subject when a referenced variable is not set", () => {
    expect(() => interpolateEnv("Bearer ${MISSING}", 'MCP 服务器 "crm" 的 headers.Authorization', {})).toThrow(
      /MCP 服务器 "crm" 的 headers\.Authorization 引用了未设置的环境变量 \$\{MISSING\}/,
    );
  });
});

describe("parseMcpForwardConfig", () => {
  it("returns no rules when forwarding is not configured", () => {
    expect(parseMcpForwardConfig("s", "http", {})).toEqual({ ok: true, rules: [] });
    expect(parseMcpForwardConfig("s", "stdio", { command: "x" })).toEqual({ ok: true, rules: [] });
  });

  it("compiles forwardHeaders and headersFromRequest (mapped rule wins on the same outgoing header)", () => {
    const parsed = parseMcpForwardConfig("crm", "http", {
      forwardHeaders: ["X-Tenant-Id", "X-User-Id"],
      headersFromRequest: { "X-Tenant-Id": "X-Other-Tenant", Authorization: "X-Corp-Token" },
    });
    expect(parsed).toEqual({
      ok: true,
      rules: [
        { outgoing: "X-Tenant-Id", incoming: "x-other-tenant" },
        { outgoing: "X-User-Id", incoming: "x-user-id" },
        { outgoing: "Authorization", incoming: "x-corp-token" },
      ],
    });
  });

  it("rejects forwarding on stdio servers and unsafe or malformed header rules", () => {
    const bad = [
      ["stdio", { command: "x", forwardHeaders: ["x-tenant-id"] }],
      ["http", { url: "http://x", forwardHeaders: ["authorization"] }],
      ["http", { url: "http://x", forwardHeaders: "x-tenant-id" }],
      ["http", { url: "http://x", forwardHeaders: ["bad header"] }],
      ["http", { url: "http://x", headersFromRequest: { Authorization: "authorization" } }],
      ["http", { url: "http://x", headersFromRequest: { Authorization: "cookie" } }],
      ["http", { url: "http://x", headersFromRequest: { Accept: "x-foo" } }],
      ["http", { url: "http://x", headersFromRequest: { "X-Out": 123 } }],
      ["http", { url: "http://x", headersFromRequest: ["x-foo"] }],
      ["http", { url: "http://x", forwardHeaders: ["content-type"] }],
    ] as const;
    for (const [transport, raw] of bad) {
      const parsed = parseMcpForwardConfig("srv", transport, raw as Record<string, unknown>);
      expect(parsed.ok, JSON.stringify(raw)).toBe(false);
    }
    const stdio = parseMcpForwardConfig("srv", "stdio", { command: "x", forwardHeaders: ["x-tenant-id"] });
    expect(!stdio.ok && stdio.error).toContain("仅支持 HTTP 服务器");
    const authz = parseMcpForwardConfig("srv", "http", { url: "http://x", forwardHeaders: ["authorization"] });
    expect(!authz.ok && authz.error).toContain("不允许透传请求头");
    const source = parseMcpForwardConfig("srv", "http", { url: "http://x", headersFromRequest: { Authorization: "Cookie" } });
    expect(!source.ok && source.error).toContain("不允许以请求头");
  });
});

describe("resolveForwardedHeaders", () => {
  it("picks present, non-empty inbound headers case-insensitively and maps outgoing names", () => {
    const rules = [
      { outgoing: "X-Tenant-Id", incoming: "x-tenant-id" },
      { outgoing: "Authorization", incoming: "x-corp-token" },
      { outgoing: "X-User-Id", incoming: "x-user-id" },
    ];
    const incoming = normalizeIncomingHeaders({ "X-Tenant-Id": "t1", "x-corp-token": "Bearer c", "X-User-Id": "" });
    expect(resolveForwardedHeaders(rules, incoming)).toEqual({ "X-Tenant-Id": "t1", Authorization: "Bearer c" });
    expect(resolveForwardedHeaders(rules, undefined)).toEqual({});
  });
});

describe("normalizeIncomingHeaders", () => {
  it("lowercases names, joins arrays and drops sensitive/transport/oversized values", () => {
    const normalized = normalizeIncomingHeaders({
      "X-Tenant-Id": "t1",
      "X-Multi": ["a", "b"],
      Authorization: "Bearer agent-token",
      Cookie: "sid=1",
      "Proxy-Authorization": "Basic abc",
      Host: "localhost",
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Empty": "",
      "X-Long": "x".repeat(9000),
      "X-Num": 123,
    });
    expect(normalized).toEqual({ "x-tenant-id": "t1", "x-multi": "a, b" });
  });
});

describe("mergeHeaders & headersFingerprint", () => {
  it("merges case-insensitively with extra headers winning", () => {
    const merged = mergeHeaders(
      { "X-Api-Version": "v1", "X-Tenant-Id": "static", Authorization: "Bearer s" },
      { "x-tenant-id": "tenant-A", "X-Crm-Auth": "Bearer c" },
    );
    expect(merged).toEqual({
      "X-Api-Version": "v1",
      "x-tenant-id": "tenant-A",
      Authorization: "Bearer s",
      "X-Crm-Auth": "Bearer c",
    });
  });

  it("fingerprints header sets independently of key order and case", () => {
    const a = headersFingerprint({ "X-Tenant-Id": "a", "X-User": "u" });
    const b = headersFingerprint({ "X-User": "u", "x-tenant-id": "a" });
    const c = headersFingerprint({ "X-Tenant-Id": "b", "X-User": "u" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("request header AsyncLocalStorage", () => {
  it("carries normalized headers through async continuations and clears afterwards", async () => {
    expect(currentRequestHeaders()).toBeUndefined();
    const inside = await runWithRequestHeaders({ "X-Tenant-Id": "t1", Authorization: "Bearer nope" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return currentRequestHeaders();
    });
    expect(inside).toEqual({ "x-tenant-id": "t1" });
    expect(currentRequestHeaders()).toBeUndefined();
  });
});
