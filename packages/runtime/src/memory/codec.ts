// ---------------------------------------------------------------------------
// M8.1 K01 — strict Markdown record codec.
//
// The Markdown file (`memory/<id>.md`) is the single fact source for an
// ordinary memory. Front matter keys are snake_case in the frozen order of
// `MEMORY_RECORD_FIELDS`; the runtime record is the camelCase `MemoryRecord`.
//
// Writing: every field is written explicitly, strings/arrays via JSON so
// Chinese, quotes, backslashes and newlines round-trip exactly. Content is
// trimmed on write; newlines inside the content are preserved and the body may
// contain `---` lines (only the first `\n---\n` after the opening delimiter
// closes front matter).
//
// Parsing is strict: all 19 fields must appear exactly once, no unknown keys,
// JSON-typed values (no coercion), enums/schema 1, id == file stem and valid
// id pattern, scope invariants, profile confirmation, integer timestamps,
// updatedAt >= createdAt, factKey pattern, non-empty content. Any violation
// returns `{ ok: false, reason }` — defaults are never guessed.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import {
  FACT_KEY_PATTERN,
  MEMORY_ID_PATTERN,
  MEMORY_RECORD_FIELDS,
  MEMORY_SCHEMA_VERSION,
  MEMORY_SOURCES,
  MEMORY_KINDS,
  MEMORY_STORED_STATES,
  MemoryRecordSchema,
  type MemoryRecord,
} from "@reprise-lab/protocol";

type FieldName = (typeof MEMORY_RECORD_FIELDS)[number];

/** snake_case front matter field → camelCase MemoryRecord property. */
export const MEMORY_FIELD_TO_PROPERTY = {
  memory_schema: "memorySchema",
  id: "id",
  workspace_id: "workspaceId",
  scope: "scope",
  scenario_id: "scenarioId",
  scenario_generation: "scenarioGeneration",
  revision: "revision",
  title: "title",
  tags: "tags",
  source: "source",
  source_session_id: "sourceSessionId",
  kind: "kind",
  fact_key: "factKey",
  state: "state",
  created_at: "createdAt",
  updated_at: "updatedAt",
  expires_at: "expiresAt",
  confirmed_at: "confirmedAt",
  supersedes: "supersedes",
} as const satisfies Record<FieldName, keyof MemoryRecord>;

const KNOWN_FIELDS: ReadonlySet<string> = new Set(MEMORY_RECORD_FIELDS);

export type MemoryCodecResult = { ok: true; record: MemoryRecord } | { ok: false; reason: string };

function formatValue(value: unknown, field: string): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`字段 ${field} 不是有限数字`);
    return String(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean" && item !== null) {
        throw new Error(`字段 ${field} 的数组元素无法序列化`);
      }
    }
    return JSON.stringify(value);
  }
  throw new Error(`字段 ${field} 的类型无法序列化`);
}

/**
 * Serialize a record to the strict Markdown format. Content is trimmed; inner
 * newlines and `---` lines are preserved verbatim. Throws when the content is
 * empty after trimming or a field value cannot be represented.
 */
export function serializeMemoryFile(record: MemoryRecord): string {
  const content = record.content.trim();
  if (!content) throw new Error("记忆正文不能为空");
  const lines: string[] = ["---"];
  for (const field of MEMORY_RECORD_FIELDS) {
    const property = MEMORY_FIELD_TO_PROPERTY[field];
    const value = (record as unknown as Record<string, unknown>)[property];
    lines.push(`${field}: ${formatValue(value, field)}`);
  }
  lines.push("---");
  return `${lines.join("\n")}\n${content}\n`;
}

function fail(reason: string): MemoryCodecResult {
  return { ok: false, reason };
}

function isPlainInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isFinite(value);
}

export interface ParseMemoryOptions {
  /** Expected file stem / record id. When given, id must match exactly. */
  id?: string;
  /** Expected workspace id (from the storage path). When given, workspaceId must match. */
  workspaceId?: string;
}

/**
 * Parse a strict Markdown memory file. Returns a typed failure reason on any
 * violation (never guesses defaults, never coerces types).
 */
export function parseMemoryRecord(raw: string, options: ParseMemoryOptions = {}): MemoryCodecResult {
  if (typeof raw !== "string") return fail("not_text");
  const text = raw.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return fail("missing_front_matter");
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return fail("missing_closing_delimiter");

  const header = text.slice(4, end);
  const body = text.slice(end + 5);
  const content = body.trim();
  if (!content) return fail("content_empty");

  if (header.length === 0) return fail("missing_field:memory_schema");
  const parsedValues = new Map<string, unknown>();
  for (const line of header.split("\n")) {
    if (!line.length) return fail("malformed_front_matter");
    const colon = line.indexOf(":");
    if (colon <= 0) return fail("malformed_field_line");
    const key = line.slice(0, colon);
    if (/\s/.test(key)) return fail("malformed_field_line");
    if (!KNOWN_FIELDS.has(key)) return fail(`unknown_field:${key}`);
    if (parsedValues.has(key)) return fail(`duplicate_field:${key}`);
    const rawValue = line.slice(colon + 1).trim();
    if (!rawValue.length) return fail(`invalid_value:${key}`);
    let value: unknown;
    try {
      value = JSON.parse(rawValue);
    } catch {
      return fail(`invalid_value:${key}`);
    }
    parsedValues.set(key, value);
  }
  for (const field of MEMORY_RECORD_FIELDS) {
    if (!parsedValues.has(field)) return fail(`missing_field:${field}`);
  }

  const get = (field: FieldName): unknown => parsedValues.get(field);

  const memorySchema = get("memory_schema");
  if (memorySchema !== MEMORY_SCHEMA_VERSION) return fail("unsupported_schema");

  const id = get("id");
  if (typeof id !== "string" || !MEMORY_ID_PATTERN.test(id)) return fail("invalid_id");
  if (options.id !== undefined && id !== options.id) return fail("id_mismatch");

  const workspaceId = get("workspace_id");
  if (typeof workspaceId !== "string" || workspaceId.length === 0 || workspaceId.length > 120) {
    return fail("invalid_workspace_id");
  }
  if (options.workspaceId !== undefined && workspaceId !== options.workspaceId) return fail("workspace_mismatch");

  const scope = get("scope");
  if (scope !== "workspace" && scope !== "scenario") return fail("invalid_scope");
  const scenarioId = get("scenario_id");
  const scenarioGeneration = get("scenario_generation");
  if (scenarioId !== null && typeof scenarioId !== "string") return fail("invalid_scenario_field:scenario_id");
  if (scenarioGeneration !== null && typeof scenarioGeneration !== "string") {
    return fail("invalid_scenario_field:scenario_generation");
  }
  if (scope === "workspace") {
    if (scenarioId !== null || scenarioGeneration !== null) return fail("scope_invariant:workspace_with_scenario_fields");
  } else {
    if (typeof scenarioId !== "string" || !scenarioId.length) return fail("scope_invariant:missing_scenario_id");
    if (typeof scenarioGeneration !== "string" || !scenarioGeneration.length) {
      return fail("scope_invariant:missing_scenario_generation");
    }
  }

  const revision = get("revision");
  if (!isPlainInteger(revision) || revision < 1) return fail("invalid_revision");

  const title = get("title");
  if (typeof title !== "string") return fail("invalid_title");

  const tags = get("tags");
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) return fail("invalid_tags");

  const source = get("source");
  if (typeof source !== "string" || !(MEMORY_SOURCES as readonly string[]).includes(source)) return fail("invalid_source");

  const sourceSessionId = get("source_session_id");
  if (sourceSessionId !== null && typeof sourceSessionId !== "string") return fail("invalid_source_session_id");

  const kind = get("kind");
  if (typeof kind !== "string" || !(MEMORY_KINDS as readonly string[]).includes(kind)) return fail("invalid_kind");

  const factKey = get("fact_key");
  if (factKey !== null && (typeof factKey !== "string" || !FACT_KEY_PATTERN.test(factKey))) {
    return fail("invalid_fact_key");
  }

  const state = get("state");
  if (state === "expired" || state === "invalid") {
    // `expired`/`invalid` are derived and never stored.
    return fail("derived_state_stored");
  }
  if (typeof state !== "string" || !(MEMORY_STORED_STATES as readonly string[]).includes(state)) {
    return fail("invalid_state");
  }

  const createdAt = get("created_at");
  const updatedAt = get("updated_at");
  if (!isPlainInteger(createdAt)) return fail("invalid_timestamp:created_at");
  if (!isPlainInteger(updatedAt)) return fail("invalid_timestamp:updated_at");
  if (updatedAt < createdAt) return fail("updated_at_before_created_at");

  const expiresAt = get("expires_at");
  if (expiresAt !== null && !isPlainInteger(expiresAt)) return fail("invalid_timestamp:expires_at");

  const confirmedAt = get("confirmed_at");
  if (confirmedAt !== null && !isPlainInteger(confirmedAt)) return fail("invalid_timestamp:confirmed_at");

  const supersedes = get("supersedes");
  if (supersedes !== null && (typeof supersedes !== "string" || !MEMORY_ID_PATTERN.test(supersedes))) {
    return fail("invalid_supersedes");
  }
  if (supersedes !== null && supersedes === id) return fail("self_supersedes");

  if (kind === "profile" && confirmedAt === null) return fail("profile_unconfirmed");

  const candidate = {
    memorySchema,
    id,
    workspaceId,
    scope,
    scenarioId,
    scenarioGeneration,
    revision,
    title,
    tags,
    source,
    sourceSessionId,
    kind,
    factKey,
    state,
    createdAt,
    updatedAt,
    expiresAt,
    confirmedAt,
    supersedes,
    content,
  };

  const checked = MemoryRecordSchema.safeParse(candidate);
  if (checked.success === false) {
    const issue = checked.error.issues[0];
    const where = issue && issue.path.length ? issue.path.join(".") : "record";
    return fail(`schema_invalid:${where}:${issue?.message ?? "invalid"}`);
  }
  const record = checked.data;
  // Zod's `.trim()` would silently normalize; strict parsing rejects unnormalized files instead.
  if (record.title !== title) return fail("field_not_normalized:title");
  if (record.tags.length !== tags.length || record.tags.some((tag, index) => tag !== tags[index])) {
    return fail("field_not_normalized:tags");
  }
  return { ok: true, record };
}

/** Parse a Markdown memory file whose stem is `expectedId` (and optionally verify workspace ownership). */
export function parseMemoryFile(raw: string, expectedId: string, expectedWorkspaceId?: string): MemoryCodecResult {
  if (!MEMORY_ID_PATTERN.test(expectedId)) return fail("invalid_id");
  return parseMemoryRecord(raw, {
    id: expectedId,
    ...(expectedWorkspaceId !== undefined ? { workspaceId: expectedWorkspaceId } : {}),
  });
}

/**
 * Canonical JSON: object keys sorted recursively, arrays kept in order,
 * `undefined` object members omitted. Stable across runs and platforms.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return "null";
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/** sha256 hex over the canonical JSON of the full record (including content). */
export function memoryRecordDigest(record: MemoryRecord): string {
  return sha256Hex(canonicalJson(record));
}

/**
 * Normalized content used for same-scope dedupe and tombstone matching:
 * NFKC, lowercase, whitespace collapsed, trimmed.
 */
export function normalizeMemoryContent(content: string): string {
  return content.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Content digest stored in tombstones and receipts (never the content itself). */
export function memoryContentDigest(content: string): string {
  return sha256Hex(normalizeMemoryContent(content));
}
