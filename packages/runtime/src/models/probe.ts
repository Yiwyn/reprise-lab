// Provider probing and model discovery (ADR-014).
// Read-only helpers: resolve an effective endpoint + credentials, call the provider's
// models listing endpoint (GET), and parse/normalize model metadata (context window,
// max output tokens, reasoning, image input, pricing). Nothing here writes models.json.

import { execSync } from "node:child_process";
import type { ModelCost } from "@reprise-lab/protocol";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;

export type ProbeStyle = "openai" | "anthropic" | "google";

export interface RawDiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  cost?: ModelCost;
}

export interface ProbeHttpResult {
  ok: boolean;
  endpoint: string;
  status: number | null;
  latencyMs: number;
  message: string;
  rawModels: RawDiscoveredModel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolves a models.json style value: "!command" runs a shell command and trims stdout;
 * "$NAME"/"${NAME}" interpolate environment variables ($$ and $! escape literals);
 * anything else is returned literally. Returns undefined when resolution fails.
 */
export function resolveConfigValue(raw: string): string | undefined {
  if (raw.startsWith("!")) {
    try {
      const out = execSync(raw.slice(1), { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
      const value = out.trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  }
  let index = 0;
  let resolved = "";
  while (index < raw.length) {
    const dollar = raw.indexOf("$", index);
    if (dollar < 0) {
      resolved += raw.slice(index);
      break;
    }
    resolved += raw.slice(index, dollar);
    const next = raw[dollar + 1];
    if (next === "$" || next === "!") {
      resolved += next;
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = raw.indexOf("}", dollar + 2);
      const name = end > 0 ? raw.slice(dollar + 2, end) : "";
      if (end > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        const value = process.env[name];
        if (value === undefined) return undefined;
        resolved += value;
        index = end + 1;
        continue;
      }
      resolved += "$";
      index = dollar + 1;
      continue;
    }
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(dollar + 1));
    if (match) {
      const name = match[0];
      const value = process.env[name];
      if (value === undefined) return undefined;
      resolved += value;
      index = dollar + 1 + name.length;
      continue;
    }
    resolved += "$";
    index = dollar + 1;
  }
  return resolved;
}

/** Maps a provider API type to the models listing endpoint and wire style. */
export function probeEndpointFor(baseUrl: string, api: string): { url: string; style: ProbeStyle } | { unsupported: string } {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return { unsupported: "缺少 Base URL" };
  if (["google-vertex", "bedrock-converse-stream", "azure-openai-responses", "openai-codex-responses"].includes(api)) {
    return { unsupported: `当前 API 协议暂不支持自动检测与获取模型：${api}` };
  }
  if (api === "anthropic-messages") {
    return { url: /\/v1$/.test(base) ? `${base}/models` : `${base}/v1/models`, style: "anthropic" };
  }
  if (api === "google-generative-ai") {
    return { url: `${base}/models`, style: "google" };
  }
  return { url: `${base}/models`, style: "openai" };
}

function buildHeaders(style: ProbeStyle, apiKey: string | undefined, custom: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(custom ?? {})) {
    if (value !== "") out[key] = value;
  }
  const has = (name: string) => Object.keys(out).some((k) => k.toLowerCase() === name.toLowerCase());
  if (!has("accept")) out.Accept = "application/json";
  if (apiKey) {
    if (style === "anthropic") {
      if (!has("x-api-key")) out["x-api-key"] = apiKey;
    } else if (style === "google") {
      if (!has("x-goog-api-key")) out["x-goog-api-key"] = apiKey;
    } else if (!has("authorization")) {
      out.Authorization = `Bearer ${apiKey}`;
    }
  }
  if (style === "anthropic" && !has("anthropic-version")) out["anthropic-version"] = "2023-06-01";
  return out;
}

function clampInt(value: number, max = 100_000_000): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  if (n <= 0) return undefined;
  return Math.min(n, max);
}

function getPath(record: Record<string, unknown>, path: string): unknown {
  let current: unknown = record;
  for (const part of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[part];
  }
  return current;
}

function pickPositiveInt(record: Record<string, unknown>, paths: string[]): number | undefined {
  for (const path of paths) {
    const value = getPath(record, path);
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    const clamped = clampInt(n);
    if (clamped !== undefined) return clamped;
  }
  return undefined;
}

function pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = getPath(record, key);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function pickReasoning(record: Record<string, unknown>): boolean | undefined {
  for (const key of ["reasoning", "supports_reasoning", "supportsReasoning", "thinking"]) {
    if (typeof record[key] === "boolean") return record[key] as boolean;
  }
  const caps = record.capabilities;
  if (isRecord(caps) && typeof caps.reasoning === "boolean") return caps.reasoning;
  for (const key of ["supported_parameters", "supportedParameters"]) {
    const list = record[key];
    if (Array.isArray(list) && list.some((item) => typeof item === "string" && /reason|thinking/i.test(item))) {
      return true;
    }
  }
  return undefined;
}

function pickInput(record: Record<string, unknown>): ("text" | "image")[] | undefined {
  const candidates: unknown[] = [
    getPath(record, "architecture.input_modalities"),
    record.input_modalities,
    getPath(record, "modalities.input"),
    record.supported_input_modalities,
    getPath(record, "capabilities.input"),
  ];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const values = candidate.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase());
    if (values.length === 0) continue;
    const hasImage = values.some((v) => v === "image" || v === "images" || v === "vision");
    const hasText = values.some((v) => v === "text");
    if (hasImage) return ["text", "image"];
    if (hasText) return ["text"];
  }
  const modality = getPath(record, "architecture.modality");
  if (typeof modality === "string" && /image/i.test(modality)) return ["text", "image"];
  return undefined;
}

function perMillion(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  const scaled = n * 1_000_000;
  return Math.min(Math.round(scaled * 1_000_000) / 1_000_000, 1_000_000);
}

function roundCost(n: number): number {
  return Math.min(Math.round(n * 1_000_000) / 1_000_000, 1_000_000);
}

function pickCost(record: Record<string, unknown>): ModelCost | undefined {
  // OpenRouter-style pricing: USD per token strings (e.g. "0.000001").
  const pricing = record.pricing;
  if (isRecord(pricing)) {
    const input = perMillion(pricing.prompt ?? pricing.input);
    const output = perMillion(pricing.completion ?? pricing.output);
    if (input !== undefined && output !== undefined) {
      const cacheRead = perMillion(pricing.input_cache_read ?? pricing.cache_read ?? pricing.cache_read_input);
      const cacheWrite = perMillion(pricing.input_cache_write ?? pricing.cache_write ?? pricing.cache_write_input);
      return { input, output, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
    }
  }
  // Explicit per-million cost object (e.g. gateway /models extensions).
  const cost = record.cost;
  if (isRecord(cost)) {
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? roundCost(v) : undefined);
    const input = num(cost.input);
    const output = num(cost.output);
    if (input !== undefined && output !== undefined) {
      return { input, output, cacheRead: num(cost.cacheRead ?? cost.cache_read) ?? 0, cacheWrite: num(cost.cacheWrite ?? cost.cache_write) ?? 0 };
    }
  }
  return undefined;
}

function parseEntry(style: ProbeStyle, entry: unknown): RawDiscoveredModel | null {
  if (typeof entry === "string") {
    const id = entry.trim();
    return id ? { id } : null;
  }
  if (!isRecord(entry)) return null;
  let id: string | undefined;
  let googleName: string | undefined;
  if (style === "google" && typeof entry.name === "string") {
    googleName = entry.name.trim().replace(/^models\//, "");
    if (typeof entry.id === "string" && entry.id.trim()) id = entry.id.trim();
    else id = googleName;
  } else {
    id = pickString(entry, ["id", "model", "model_id", "name"]);
  }
  if (!id) return null;
  let name = pickString(entry, ["display_name", "displayName", "name", "title"]);
  if (name && (name === id || name === `models/${id}` || style === "google")) {
    // For Google, `name` is "models/<id>"; only keep displayName-like names.
    if (style === "google" && name !== entry.displayName) name = undefined;
    else if (name === id || name === `models/${id}`) name = undefined;
  }
  const out: RawDiscoveredModel = { id };
  if (name && name !== id) out.name = name;
  const contextWindow = pickPositiveInt(entry, [
    "context_length",
    "contextLength",
    "context_window",
    "contextWindow",
    "max_context_length",
    "max_context_tokens",
    "max_input_tokens",
    "input_token_limit",
    "inputTokenLimit",
    "max_model_len",
    "limits.context_window",
    "limits.context_length",
    "top_provider.context_length",
    "top_provider.context_window",
  ]);
  const maxTokens = pickPositiveInt(entry, [
    "max_completion_tokens",
    "maxCompletionTokens",
    "max_output_tokens",
    "maxOutputTokens",
    "max_tokens",
    "maxTokens",
    "output_token_limit",
    "outputTokenLimit",
    "limits.max_output_tokens",
    "top_provider.max_completion_tokens",
  ]);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  const reasoning = pickReasoning(entry);
  if (reasoning !== undefined) out.reasoning = reasoning;
  const input = pickInput(entry);
  if (input !== undefined) out.input = input;
  const cost = pickCost(entry);
  if (cost !== undefined) out.cost = cost;
  return out;
}

/** Parses an upstream /models payload into normalized model metadata. */
export function parseModelsResponse(style: ProbeStyle, payload: unknown): RawDiscoveredModel[] {
  let entries: unknown[] = [];
  if (Array.isArray(payload)) {
    entries = payload;
  } else if (isRecord(payload)) {
    if (style === "google" && Array.isArray(payload.models)) entries = payload.models;
    else if (Array.isArray(payload.data)) entries = payload.data;
    else if (Array.isArray(payload.models)) entries = payload.models;
  }
  const seen = new Set<string>();
  const models: RawDiscoveredModel[] = [];
  for (const entry of entries) {
    const model = parseEntry(style, entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

function extractErrorDetail(text: string, parsed: unknown): string {
  if (isRecord(parsed)) {
    const err = parsed.error;
    if (isRecord(err) && typeof err.message === "string") return err.message.slice(0, 300);
    if (typeof err === "string") return err.slice(0, 300);
    if (typeof parsed.message === "string") return parsed.message.slice(0, 300);
  }
  return text.trim().slice(0, 200);
}

/** Calls the provider's model listing endpoint. Never throws; failures are reported in the result. */
export async function probeModels(
  target: { baseUrl: string; api: string; apiKey?: string; headers?: Record<string, string> },
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ProbeHttpResult> {
  const endpoint = probeEndpointFor(target.baseUrl, target.api);
  if ("unsupported" in endpoint) {
    return { ok: false, endpoint: "", status: null, latencyMs: 0, message: endpoint.unsupported, rawModels: [] };
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = Date.now();
  let res: Response;
  try {
    res = await fetchImpl(endpoint.url, {
      method: "GET",
      headers: buildHeaders(endpoint.style, target.apiKey, target.headers),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const latencyMs = Date.now() - started;
    const name = err instanceof Error ? err.name : "";
    const message =
      name === "TimeoutError" || name === "AbortError"
        ? `请求超时（${timeoutMs} ms）`
        : `连接失败：${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, endpoint: endpoint.url, status: null, latencyMs, message, rawModels: [] };
  }
  const text = await res.text().catch(() => "");
  const latencyMs = Date.now() - started;
  let parsed: unknown = undefined;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const detail = extractErrorDetail(text, parsed);
    return {
      ok: false,
      endpoint: endpoint.url,
      status: res.status,
      latencyMs,
      message: `HTTP ${res.status}${detail ? `：${detail}` : ""}`,
      rawModels: [],
    };
  }
  if (parsed === undefined && text.trim() !== "") {
    return { ok: false, endpoint: endpoint.url, status: res.status, latencyMs, message: "上游响应不是有效的 JSON", rawModels: [] };
  }
  const rawModels = parseModelsResponse(endpoint.style, parsed);
  return {
    ok: true,
    endpoint: endpoint.url,
    status: res.status,
    latencyMs,
    message: rawModels.length > 0 ? `连接成功，发现 ${rawModels.length} 个模型` : "连接成功，但上游未返回模型列表",
    rawModels,
  };
}
