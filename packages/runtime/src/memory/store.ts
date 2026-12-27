// ---------------------------------------------------------------------------
// Memory store — Markdown files per workspace are the source of truth,
// $AGENT_HOME/index.sqlite is a rebuildable search index (ADR-005).
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { MemoryQuery, MemoryRecord, MemorySource } from "@reprise-lab/protocol";

// Loaded through createRequire: esbuild/tsup rewrites `import ... from "node:sqlite"`
// to the bare specifier "sqlite" in the runtime bundle, which Node cannot resolve.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export interface MemoryStoreOptions {
  agentHome: string;
  workspaceId: string;
}

export interface CreateMemoryData {
  content: string;
  title?: string;
  tags?: string[];
  source: MemorySource;
  sourceSessionId?: string | null;
  /** Owning scenario (ADR-016); null/undefined = workspace-wide (global) memory. */
  scenarioId?: string | null;
}

export interface UpdateMemoryData {
  title?: string;
  content?: string;
  tags?: string[];
  scenarioId?: string | null;
}

/** Session visibility scope: a scenario session sees its own memories + global ones; a default session sees global only. */
export interface MemorySearchOptions {
  scenarioId: string | null;
}

function normalizeScenarioId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

type Row = Record<string, unknown>;

const MEMORY_SOURCES: readonly MemorySource[] = ["user", "tool", "reflection"];

const RECALL_STOPWORDS = new Set([
  "什么",
  "怎么",
  "如何",
  "可以",
  "一下",
  "这个",
  "那个",
  "我们",
  "你们",
  "他们",
  "请问",
  "帮我",
  "是否",
  "哪个",
  "哪些",
  "为什么",
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "what",
  "how",
  "you",
  "are",
  "was",
  "were",
  "to",
  "of",
  "in",
  "on",
  "at",
  "it",
  "is",
  "me",
  "my",
  "do",
  "does",
  "did",
  "please",
]);

export function deriveMemoryTitle(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "未命名记忆";
  const chars = Array.from(firstLine);
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : firstLine;
}

export function normalizeMemoryTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) continue;
    if (out.includes(tag)) continue;
    out.push(tag.slice(0, 40));
    if (out.length >= 20) break;
  }
  return out;
}

export function tokenizeForRecall(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) {
    if (!RECALL_STOPWORDS.has(word)) tokens.add(word);
  }
  for (const run of lower.match(/[一-鿿]+/g) ?? []) {
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2);
      if (!RECALL_STOPWORDS.has(bigram)) tokens.add(bigram);
    }
  }
  return [...tokens];
}

const IDENTITY_QUERY_PATTERN =
  /(你是谁|你叫什么|你的名字|你的身份|你的角色|你是什么|自我介绍|介绍一下你|介绍下你|who are you|what are you|your name|your role|introduce yourself)/i;
const PROFILE_QUERY_PATTERN =
  /(记得|记住|记忆|偏好|习惯|喜欢什么|我的要求|我的设定|约定|规则|了解我|about me|remember|preference|profile)/i;
const IDENTITY_EXPANSION = ["角色", "身份", "设定", "名字", "助手", "定位"];
const PROFILE_EXPANSION = ["偏好", "习惯", "约定", "要求", "设定", "角色", "用户"];

/**
 * Lightweight query expansion for self/profile questions: "你是谁" has no CJK bigram
 * overlap with "角色设定：场景助手", so identity/profile intents add the vocabulary
 * long-term memories typically use.
 */
export function expandRecallTokens(query: string): string[] {
  const out = new Set<string>();
  if (IDENTITY_QUERY_PATTERN.test(query)) for (const token of IDENTITY_EXPANSION) out.add(token);
  if (PROFILE_QUERY_PATTERN.test(query)) for (const token of PROFILE_EXPANSION) out.add(token);
  return [...out];
}

const CORE_MEMORY_PATTERN = /(角色|身份|设定|偏好|习惯|约定|规则|画像|用户|core|profile|identity|preference|persona)/i;

/** Core profile memories (role, identity, preferences, conventions) that stay relevant across conversations. */
export function isCoreMemory(record: Pick<MemoryRecord, "title" | "tags">): boolean {
  return CORE_MEMORY_PATTERN.test(record.tags.join(" ")) || CORE_MEMORY_PATTERN.test(record.title);
}

/** Global memories are visible everywhere; scenario memories only inside sessions bound to that scenario. */
export function isMemoryVisible(record: Pick<MemoryRecord, "scenarioId">, scenarioId: string | null): boolean {
  const owner = normalizeScenarioId(record.scenarioId);
  if (owner === null) return true;
  const scope = normalizeScenarioId(scenarioId);
  return scope !== null && owner === scope;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function isMemorySource(value: unknown): value is MemorySource {
  return typeof value === "string" && (MEMORY_SOURCES as readonly string[]).includes(value);
}

function serializeMemoryFile(record: MemoryRecord): string {
  const lines = [
    "---",
    `id: ${JSON.stringify(record.id)}`,
    `title: ${JSON.stringify(record.title)}`,
    `tags: ${JSON.stringify(record.tags)}`,
    `created_at: ${record.createdAt}`,
    `updated_at: ${record.updatedAt}`,
    `source: ${JSON.stringify(record.source)}`,
    `source_session_id: ${record.sourceSessionId ? JSON.stringify(record.sourceSessionId) : "null"}`,
    `scenario_id: ${record.scenarioId ? JSON.stringify(record.scenarioId) : "null"}`,
    "---",
    record.content,
    "",
  ];
  return lines.join("\n");
}

function parseMemoryFile(raw: string, expectedId: string): MemoryRecord | null {
  const text = raw.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return null;
  const header = text.slice(4, end);
  const body = text.slice(end + 5).replace(/\n$/, "");
  const meta: Record<string, unknown> = {};
  for (const line of header.split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawValue = line.slice(idx + 1).trim();
    try {
      meta[key] = JSON.parse(rawValue);
    } catch {
      meta[key] = rawValue;
    }
  }
  const id = typeof meta.id === "string" && meta.id ? meta.id : expectedId;
  if (id !== expectedId) return null;
  const content = body.trim();
  if (!content) return null;
  const title = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : deriveMemoryTitle(content);
  const tags = Array.isArray(meta.tags) ? normalizeMemoryTags(meta.tags.filter((t): t is string => typeof t === "string")) : [];
  const createdAt = typeof meta.created_at === "number" && Number.isFinite(meta.created_at) ? meta.created_at : Date.now();
  const updatedAt = typeof meta.updated_at === "number" && Number.isFinite(meta.updated_at) ? meta.updated_at : createdAt;
  const source = isMemorySource(meta.source) ? meta.source : "user";
  const sessionId = typeof meta.source_session_id === "string" && meta.source_session_id ? meta.source_session_id : undefined;
  const scenarioId = typeof meta.scenario_id === "string" ? normalizeScenarioId(meta.scenario_id) : null;
  return {
    id,
    title,
    content,
    tags,
    createdAt,
    updatedAt,
    source,
    ...(sessionId ? { sourceSessionId: sessionId } : {}),
    scenarioId,
  };
}

function rowToRecord(row: Row): MemoryRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(String(row.tags ?? "[]")) as unknown;
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
  } catch {
    tags = [];
  }
  const sessionId = typeof row.source_session_id === "string" && row.source_session_id ? row.source_session_id : undefined;
  const scenarioId = typeof row.scenario_id === "string" ? normalizeScenarioId(row.scenario_id) : null;
  return {
    id: String(row.id),
    title: String(row.title),
    content: String(row.content),
    tags,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    source: isMemorySource(row.source) ? row.source : "user",
    ...(sessionId ? { sourceSessionId: sessionId } : {}),
    scenarioId,
  };
}

function scoreMemory(record: MemoryRecord, literal: string, tokens: string[], preferredScenarioId: string | null = null): number {
  const haystack = `${record.title}\n${record.content}\n${record.tags.join(" ")}`.toLowerCase();
  const titleLower = record.title.toLowerCase();
  let score = 0;
  if (literal && haystack.includes(literal)) score += 10;
  for (const token of tokens) {
    if (!haystack.includes(token)) continue;
    score += token.length >= 2 ? 2 : 1;
    if (titleLower.includes(token)) score += 1;
  }
  if (score > 0 && preferredScenarioId && normalizeScenarioId(record.scenarioId) === preferredScenarioId) score += 3;
  return score;
}

export class MemoryStore {
  readonly dir: string;
  readonly dbPath: string;
  private readonly workspaceId: string;
  private db: DatabaseSyncType | null = null;

  constructor(options: MemoryStoreOptions) {
    const agentHome = path.resolve(options.agentHome);
    this.workspaceId = options.workspaceId;
    this.dir = path.join(agentHome, "memory", options.workspaceId);
    this.dbPath = path.join(agentHome, "index.sqlite");
  }

  init(): void {
    mkdirSync(this.dir, { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 3000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_session_id TEXT,
        scenario_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memories_workspace ON memories(workspace_id);
    `);
    const columns = db.prepare("PRAGMA table_info(memories)").all() as Array<{ name?: unknown }>;
    if (!columns.some((column) => column.name === "scenario_id")) {
      // ADR-016 migration for indexes created before scenario-scoped memories existed.
      db.exec("ALTER TABLE memories ADD COLUMN scenario_id TEXT");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_memories_workspace_scenario ON memories(workspace_id, scenario_id)");
    this.db = db;
    this.reconcile();
  }

  private requireDb(): DatabaseSyncType {
    if (!this.db) throw new Error("MemoryStore 尚未初始化");
    return this.db;
  }

  /** Rebuild this workspace's index rows from the Markdown files (source of truth). */
  private reconcile(): void {
    const db = this.requireDb();
    let files: string[] = [];
    try {
      files = readdirSync(this.dir).filter((name) => name.endsWith(".md"));
    } catch {
      files = [];
    }
    const ids: string[] = [];
    const upsert = db.prepare(`
      INSERT INTO memories (id, workspace_id, title, content, tags, created_at, updated_at, source, source_session_id, scenario_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        title = excluded.title,
        content = excluded.content,
        tags = excluded.tags,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        source = excluded.source,
        source_session_id = excluded.source_session_id,
        scenario_id = excluded.scenario_id
    `);
    for (const name of files) {
      const expectedId = name.slice(0, -3);
      let raw: string;
      try {
        raw = readFileSync(path.join(this.dir, name), "utf8");
      } catch {
        continue;
      }
      const record = parseMemoryFile(raw, expectedId);
      if (!record) continue;
      upsert.run(
        record.id,
        this.workspaceId,
        record.title,
        record.content,
        JSON.stringify(record.tags),
        record.createdAt,
        record.updatedAt,
        record.source,
        record.sourceSessionId ?? null,
        normalizeScenarioId(record.scenarioId),
      );
      ids.push(record.id);
    }
    if (ids.length === 0) {
      db.prepare("DELETE FROM memories WHERE workspace_id = ?").run(this.workspaceId);
    } else {
      const placeholders = ids.map(() => "?").join(", ");
      db.prepare(`DELETE FROM memories WHERE workspace_id = ? AND id NOT IN (${placeholders})`).run(this.workspaceId, ...ids);
    }
  }

  private upsertRow(record: MemoryRecord): void {
    this.requireDb()
      .prepare(
        `INSERT INTO memories (id, workspace_id, title, content, tags, created_at, updated_at, source, source_session_id, scenario_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           title = excluded.title,
           content = excluded.content,
           tags = excluded.tags,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           source = excluded.source,
           source_session_id = excluded.source_session_id,
           scenario_id = excluded.scenario_id`,
      )
      .run(
        record.id,
        this.workspaceId,
        record.title,
        record.content,
        JSON.stringify(record.tags),
        record.createdAt,
        record.updatedAt,
        record.source,
        record.sourceSessionId ?? null,
        normalizeScenarioId(record.scenarioId),
      );
  }

  private fileFor(id: string): string {
    return path.join(this.dir, `${id}.md`);
  }

  private getRow(id: string): Row | undefined {
    return this.requireDb()
      .prepare("SELECT * FROM memories WHERE workspace_id = ? AND id = ?")
      .get(this.workspaceId, id) as Row | undefined;
  }

  private allRecords(): MemoryRecord[] {
    const rows = this.requireDb()
      .prepare("SELECT * FROM memories WHERE workspace_id = ? ORDER BY updated_at DESC, created_at DESC, rowid DESC")
      .all(this.workspaceId) as Row[];
    return rows.map(rowToRecord);
  }

  list(query: MemoryQuery = {}): MemoryRecord[] {
    const q = typeof query.q === "string" ? query.q.trim() : "";
    const tag = typeof query.tag === "string" ? query.tag.trim() : "";
    let records: MemoryRecord[];
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      const rows = this.requireDb()
        .prepare(
          `SELECT * FROM memories
           WHERE workspace_id = ? AND (
             title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'
           )
           ORDER BY updated_at DESC, created_at DESC, rowid DESC`,
        )
        .all(this.workspaceId, pattern, pattern, pattern) as Row[];
      records = rows.map(rowToRecord);
    } else {
      records = this.allRecords();
    }
    if (tag) records = records.filter((r) => r.tags.includes(tag));
    if (query.scenarioId !== undefined) {
      const wanted = normalizeScenarioId(query.scenarioId);
      records = records.filter((r) => normalizeScenarioId(r.scenarioId) === wanted);
    }
    return records;
  }

  get(id: string): MemoryRecord | null {
    const row = this.getRow(id);
    return row ? rowToRecord(row) : null;
  }

  /** Read a memory only if it is visible from the given session scope (own scenario or global). */
  getVisible(id: string, scenarioId: string | null): MemoryRecord | null {
    const record = this.get(id);
    return record && isMemoryVisible(record, scenarioId) ? record : null;
  }

  findByContent(content: string, scenarioId: string | null = null): MemoryRecord | null {
    const row = this.requireDb()
      .prepare("SELECT * FROM memories WHERE workspace_id = ? AND content = ? AND scenario_id IS ? LIMIT 1")
      .get(this.workspaceId, content.trim(), normalizeScenarioId(scenarioId)) as Row | undefined;
    return row ? rowToRecord(row) : null;
  }

  create(data: CreateMemoryData): MemoryRecord {
    this.requireDb();
    const content = data.content.trim();
    if (!content) throw new Error("记忆内容不能为空");
    const now = Date.now();
    const title = data.title?.trim() || deriveMemoryTitle(content);
    const record: MemoryRecord = {
      id: `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      title,
      content,
      tags: normalizeMemoryTags(data.tags),
      createdAt: now,
      updatedAt: now,
      source: data.source,
      ...(data.sourceSessionId ? { sourceSessionId: data.sourceSessionId } : {}),
      scenarioId: normalizeScenarioId(data.scenarioId),
    };
    writeFileSync(this.fileFor(record.id), serializeMemoryFile(record), "utf8");
    this.upsertRow(record);
    return record;
  }

  update(id: string, patch: UpdateMemoryData): MemoryRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    const content = patch.content !== undefined ? patch.content.trim() : existing.content;
    if (!content) throw new Error("记忆内容不能为空");
    const title = patch.title !== undefined ? patch.title.trim() || deriveMemoryTitle(content) : existing.title;
    const next: MemoryRecord = {
      ...existing,
      title,
      content,
      tags: patch.tags !== undefined ? normalizeMemoryTags(patch.tags) : existing.tags,
      ...(patch.scenarioId !== undefined ? { scenarioId: normalizeScenarioId(patch.scenarioId) } : {}),
      updatedAt: Math.max(Date.now(), existing.updatedAt + 1),
    };
    writeFileSync(this.fileFor(id), serializeMemoryFile(next), "utf8");
    this.upsertRow(next);
    return next;
  }

  delete(id: string): boolean {
    const existing = this.getRow(id);
    if (!existing) return false;
    rmSync(this.fileFor(id), { force: true });
    this.requireDb().prepare("DELETE FROM memories WHERE workspace_id = ? AND id = ?").run(this.workspaceId, id);
    return true;
  }

  /**
   * Literal-plus-bigram ranked search within the current workspace.
   * Chinese has no whitespace, so CJK runs are indexed by character bigrams.
   * Pass `options.scenarioId` to restrict results to a session's visible scope
   * (own scenario + global, or global only); omit options for all records.
   */
  search(query: string, limit = 5, options?: MemorySearchOptions): MemoryRecord[] {
    const q = query.trim();
    const scope = options ? normalizeScenarioId(options.scenarioId) : undefined;
    const visible = (record: MemoryRecord) => scope === undefined || isMemoryVisible(record, scope);
    if (!q) return this.allRecords().filter(visible).slice(0, limit);
    const literal = q.toLowerCase();
    const tokens = [...new Set([...tokenizeForRecall(q), ...expandRecallTokens(q)])];
    const scored = this.allRecords()
      .filter(visible)
      .map((record) => ({ record, score: scoreMemory(record, literal, tokens, scope ?? null) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt);
    return scored.slice(0, limit).map((x) => x.record);
  }

  /** Recall relevant memories for automatic context injection. */
  recall(text: string, limit = 3, options?: MemorySearchOptions): MemoryRecord[] {
    const q = text.trim();
    if (q.length < 2) return [];
    return this.search(q, limit, options);
  }

  /** Core profile memories (role / identity / preferences / conventions) injected across conversations. */
  coreMemories(limit = 2, options?: MemorySearchOptions): MemoryRecord[] {
    const scope = options ? normalizeScenarioId(options.scenarioId) : undefined;
    let records = this.allRecords().filter((record) => isCoreMemory(record));
    if (scope !== undefined) {
      records = records.filter((record) => isMemoryVisible(record, scope));
      if (scope) {
        // Scenario-specific profile memories take precedence over global ones within the limit.
        const own = records.filter((record) => normalizeScenarioId(record.scenarioId) === scope);
        const global = records.filter((record) => normalizeScenarioId(record.scenarioId) === null);
        records = [...own, ...global];
      }
    }
    return records.slice(0, Math.max(0, limit));
  }

  dispose(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // already closed
    }
    this.db = null;
  }
}
