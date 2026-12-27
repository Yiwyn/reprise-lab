// ---------------------------------------------------------------------------
// MCP request-header forwarding helpers (ADR-009).
// Pure helpers plus the AsyncLocalStorage that carries inbound /v1 request
// headers into MCP tool calls. Header values stay in memory for the duration
// of a request/run only — they are never persisted, emitted or logged.
// ---------------------------------------------------------------------------
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";

export interface McpForwardRule {
  /** Header name sent to the MCP server. */
  outgoing: string;
  /** Inbound request header name (lowercase) it is copied from. */
  incoming: string;
}

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const MAX_FORWARD_HEADER_VALUE = 8192;

/** Inbound headers that must never be forwarded to MCP servers or kept in the request context. */
const DENIED_SOURCE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "content-type",
  "accept",
  "accept-encoding",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

/** Outbound headers owned by the HTTP/MCP transport; forwarding rules may not set them. */
const DENIED_OUTGOING_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "content-type",
  "content-encoding",
  "accept",
  "accept-encoding",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

const ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Replace every `${VAR}` reference in a config string with the environment value.
 * A referenced variable that is not set is an error (never silently empty).
 */
export function interpolateEnv(
  value: string,
  subject: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return value.replace(ENV_REF_RE, (_match, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) throw new Error(`${subject} 引用了未设置的环境变量 \${${name}}`);
    return resolved;
  });
}

export type McpForwardConfigResult = { ok: true; rules: McpForwardRule[] } | { ok: false; error: string };

/**
 * Validate and compile `forwardHeaders` / `headersFromRequest` on an `mcp.json` server entry.
 * - `forwardHeaders: ["X-Tenant-Id"]` — copy the inbound header verbatim (same name).
 * - `headersFromRequest: { "Authorization": "X-Corp-Token" }` — send inbound `X-Corp-Token` as `Authorization`.
 * Both are only valid on HTTP servers; `headersFromRequest` wins when both target the same outgoing header.
 */
export function parseMcpForwardConfig(
  serverName: string,
  transport: "stdio" | "http",
  raw: Record<string, unknown>,
): McpForwardConfigResult {
  const hasForward = raw.forwardHeaders !== undefined;
  const hasMapped = raw.headersFromRequest !== undefined;
  if (!hasForward && !hasMapped) return { ok: true, rules: [] };
  const prefix = `MCP 服务器 "${serverName}"`;
  if (transport !== "http") {
    return { ok: false, error: `${prefix}：请求头透传（forwardHeaders / headersFromRequest）仅支持 HTTP 服务器` };
  }
  const rules = new Map<string, McpForwardRule>();
  if (hasForward) {
    const list = raw.forwardHeaders;
    if (!Array.isArray(list) || list.length > 64) {
      return { ok: false, error: `${prefix}：forwardHeaders 必须是字符串数组（最多 64 项）` };
    }
    for (const item of list) {
      if (typeof item !== "string") return { ok: false, error: `${prefix}：forwardHeaders 只能包含字符串` };
      const outgoing = item.trim();
      if (!TOKEN_RE.test(outgoing)) return { ok: false, error: `${prefix}：forwardHeaders 含非法请求头名 "${item}"` };
      const lower = outgoing.toLowerCase();
      if (DENIED_SOURCE_HEADERS.has(lower)) {
        return { ok: false, error: `${prefix}：不允许透传请求头 "${outgoing}"（请使用业务专用请求头，或通过 headersFromRequest 映射）` };
      }
      if (DENIED_OUTGOING_HEADERS.has(lower)) return { ok: false, error: `${prefix}：不允许设置请求头 "${outgoing}"` };
      rules.set(lower, { outgoing, incoming: lower });
    }
  }
  if (hasMapped) {
    const map = raw.headersFromRequest;
    if (!map || typeof map !== "object" || Array.isArray(map)) {
      return { ok: false, error: `${prefix}：headersFromRequest 必须是 { 发出请求头: 来源请求头 } 对象` };
    }
    const entries = Object.entries(map as Record<string, unknown>);
    if (entries.length > 64) return { ok: false, error: `${prefix}：headersFromRequest 最多 64 项` };
    for (const [rawOutgoing, rawSource] of entries) {
      const outgoing = rawOutgoing.trim();
      if (!TOKEN_RE.test(outgoing)) {
        return { ok: false, error: `${prefix}：headersFromRequest 含非法发出请求头名 "${rawOutgoing}"` };
      }
      if (DENIED_OUTGOING_HEADERS.has(outgoing.toLowerCase())) {
        return { ok: false, error: `${prefix}：不允许设置请求头 "${outgoing}"` };
      }
      if (typeof rawSource !== "string" || !TOKEN_RE.test(rawSource.trim())) {
        return { ok: false, error: `${prefix}：headersFromRequest.${rawOutgoing} 必须是来源请求头名` };
      }
      const incoming = rawSource.trim().toLowerCase();
      if (DENIED_SOURCE_HEADERS.has(incoming)) {
        return { ok: false, error: `${prefix}：不允许以请求头 "${rawSource}" 作为透传来源（请使用业务专用请求头）` };
      }
      rules.set(outgoing.toLowerCase(), { outgoing, incoming });
    }
  }
  return { ok: true, rules: [...rules.values()] };
}

/** Pick the headers to send for one inbound request (incoming keys must be lowercase). */
export function resolveForwardedHeaders(
  rules: readonly McpForwardRule[],
  incoming: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!incoming) return out;
  for (const rule of rules) {
    const value = incoming[rule.incoming];
    if (typeof value === "string" && value.length > 0) out[rule.outgoing] = value;
  }
  return out;
}

/**
 * Normalize inbound request headers for the request context: lowercase names, join arrays,
 * drop sensitive/transport headers and oversized values.
 */
export function normalizeIncomingHeaders(input: Record<string, unknown> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = rawKey.toLowerCase();
    if (!TOKEN_RE.test(key) || DENIED_SOURCE_HEADERS.has(key)) continue;
    let value: string;
    if (typeof rawVal === "string") value = rawVal;
    else if (Array.isArray(rawVal)) value = rawVal.filter((v): v is string => typeof v === "string").join(", ");
    else continue;
    if (!value || value.length > MAX_FORWARD_HEADER_VALUE) continue;
    out[key] = value;
  }
  return out;
}

/** Merge two header maps case-insensitively; `extra` wins on conflicts. */
export function mergeHeaders(base: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const merged = new Map<string, [string, string]>();
  for (const [k, v] of Object.entries(base)) merged.set(k.toLowerCase(), [k, v]);
  for (const [k, v] of Object.entries(extra)) merged.set(k.toLowerCase(), [k, v]);
  const out: Record<string, string> = {};
  for (const [k, v] of merged.values()) out[k] = v;
  return out;
}

/** Stable fingerprint of a forwarded header set; used as the per-identity MCP connection pool key. */
export function headersFingerprint(headers: Record<string, string>): string {
  const lines = Object.entries(headers)
    .map(([k, v]) => `${k.toLowerCase()}:${v}`)
    .sort();
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

interface RequestHeaderStore {
  headers: Record<string, string>;
}

const headerStorage = new AsyncLocalStorage<RequestHeaderStore>();

/** Run `fn` with inbound request headers available to MCP tool calls started inside it. */
export function runWithRequestHeaders<T>(headers: Record<string, unknown>, fn: () => T): T {
  return headerStorage.run({ headers: normalizeIncomingHeaders(headers) }, fn);
}

/** Inbound headers of the current async execution, if any (never persisted). */
export function currentRequestHeaders(): Record<string, string> | undefined {
  return headerStorage.getStore()?.headers;
}
