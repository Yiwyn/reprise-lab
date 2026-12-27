// Secret masking helpers for model configuration DTOs (ADR-011).
// Raw API keys never leave the server; only a source classification and, for
// env/command references (which are not secrets), the reference text itself.

export const MASKED_SECRET = "••••";

export type ApiKeySource = "literal" | "env" | "command";

export interface ApiKeyClassification {
  apiKeySet: boolean;
  apiKeySource: ApiKeySource | null;
  apiKeyRef: string | null;
}

/** Mirrors the SDK's models.json apiKey resolution: "!cmd", "$NAME"/"${NAME}", or literal. */
export function classifyApiKey(value: unknown): ApiKeyClassification {
  if (typeof value !== "string") return { apiKeySet: false, apiKeySource: null, apiKeyRef: null };
  const text = value.trim();
  if (!text) return { apiKeySet: false, apiKeySource: null, apiKeyRef: null };
  if (text.startsWith("!")) return { apiKeySet: true, apiKeySource: "command", apiKeyRef: text };
  if (text.startsWith("$")) return { apiKeySet: true, apiKeySource: "env", apiKeyRef: text };
  return { apiKeySet: true, apiKeySource: "literal", apiKeyRef: null };
}

const SENSITIVE_HEADER_PATTERN = /authorization|api[-_]?key|token|secret|cookie|password|credential/i;

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_PATTERN.test(name);
}

/** Returns header names with sensitive literal values masked; env/command references stay visible. */
export function maskHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    if (!isSensitiveHeader(key)) {
      out[key] = value;
      continue;
    }
    const classified = classifyApiKey(value);
    if (classified.apiKeySource === "literal") out[key] = MASKED_SECRET;
    else if (classified.apiKeyRef !== null) out[key] = classified.apiKeyRef;
    else out[key] = value;
  }
  return out;
}

/**
 * Applies a header patch coming from a client. The mask sentinel ("••••") keeps the existing
 * literal value for that header so editing a model/provider does not overwrite stored secrets.
 */
export function mergeMaskedHeaders(next: Record<string, string>, existing: unknown): Record<string, string> {
  const existingMap =
    existing && typeof existing === "object" && !Array.isArray(existing) ? (existing as Record<string, unknown>) : {};
  const out: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(next)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (value === MASKED_SECRET && typeof existingMap[key] === "string") {
      out[key] = existingMap[key] as string;
    } else {
      out[key] = value;
    }
  }
  return out;
}
