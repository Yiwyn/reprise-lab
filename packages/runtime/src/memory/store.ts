// ---------------------------------------------------------------------------
// M8.1 K01 + K02 — MemoryStore.
//
// Storage root: $AGENT_HOME/m8/<workspaceId>/
//   memory/<id>.md            fact source (strict Markdown, see codec.ts)
//   index.sqlite              rebuildable derived index for THIS workspace only
//   intents/<opId>.json       durable multi-record replace intents
//   receipts/<sha256>.json    requestId idempotency receipts (never content)
//   tombstones/<id>.json      deletion tombstones without content
//   clock.json                persisted last-trusted-time lower bound
//   anomalies.json            isolated invalid/unknown files (never defaulted)
//   index.dirty.json          persisted marker: index must be rebuilt before reads
//
// Guarantees:
//   - Markdown is the single fact source; SQLite is a derived index rebuilt
//     from this workspace's files inside a transaction via a temp table,
//     verifying count + digests before replacing. A failed rebuild never
//     publishes half an index.
//   - Writes go: temp file in same dir -> fsync -> rename -> fsync dir ->
//     receipt (no content) -> mark index dirty -> index update -> clear dirty.
//     If the file replace succeeded but the index update fails, the caller
//     gets UNAVAILABLE "已保存，索引待修复" (reasonCode index_pending_repair,
//     nextAction rebuild_index); subsequent reads rebuild first or fail closed.
//   - Index hits never prove usability: model-facing reads re-read the
//     candidate Markdown files and compare digest/state; external edits trigger
//     a targeted rebuild, unparseable files are isolated as anomalies, and
//     read errors fail closed (never treated as an empty directory).
//   - Two-record replace uses a persisted intent with before/after digests;
//     while an intent exists for a key that key is unavailable. Recovery only
//     finishes provable before/after states; unknown third-party changes mark
//     the involved records disputed + anomaly, keeping the key blocked.
//   - Delete writes a content-free tombstone, removes content + index + caches,
//     and keeps a content-free operation receipt.
//
// Public API additions beyond the frozen brief (documented for the integrator):
//   - `MemoryCreateOptions`, `MemoryWriteToolInput`, `MemoryWriteReflectionInput`,
//     `MemoryWriteResult`, `MemoryReflectionWriteResult`, `MemoryReplaceResult`,
//     `MemoryInheritResult`, `MemoryChange`, `MemoryAnomaly`, `MemoryFaultInjector`,
//     `MemoryDependentLookup`, `MemoryRebuildResult`, `MemoryRecoverResult`
//   - `setDependentLookup(fn)`, `setScenarioGenerationResolver(fn)`,
//     `recover()`, `rebuildIndex()`, `listAnomalies()`, `isContentTombstoned(scope, contentDigest)`
//   - constructor options `resolveScenarioGeneration?: (scenarioId) => string | null`
//   - re-exported helpers: `deriveMemoryTitle`, `normalizeMemoryTags`,
//     `memoryContentDigest`, `memoryRecordDigest`, `normalizeMemoryContent`,
//     `canonicalJson`, `tokenizeForRecall`, `normalizeQuery`
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { RuntimeError } from "../errors.js";
import {
  CreateMemoryInputSchema,
  MEMORY_CONTENT_MAX,
  MEMORY_ID_PATTERN,
  MEMORY_SCHEMA_VERSION,
  MEMORY_TAGS_MAX,
  MEMORY_TITLE_MAX,
  MEMORY_WRITE_BLOCKED_NOTE,
  MemoryEditInputSchema,
  MemoryGovernInputSchema,
  MemoryIdSchema,
  MemoryImpactInputSchema,
  MemoryInheritInputSchema,
  MemoryListQuerySchema,
  MemoryPauseInputSchema,
  MemoryRecordSchema,
  MemoryRemoveInputSchema,
  MemoryRenewInputSchema,
  MemoryReplaceInputSchema,
  MemoryResumeInputSchema,
  type CreateMemoryInput,
  type MemoryAdminAction,
  type MemoryAdminDetail,
  type MemoryAdminList,
  type MemoryAdminSummary,
  type MemoryBlockReason,
  type MemoryDependentExperience,
  type MemoryEditInput,
  type MemoryEffectiveItem,
  type MemoryEffectiveState,
  type MemoryEffectiveView,
  type MemoryGovernInput,
  type MemoryImpactAffected,
  type MemoryImpactInput,
  type MemoryImpactPreview,
  type MemoryImpactValue,
  type MemoryInheritInput,
  type MemoryKind,
  type MemoryListQuery,
  type MemoryPauseInput,
  type MemoryRecord,
  type MemoryRemoveInput,
  type MemoryRenewInput,
  type MemoryReplaceInput,
  type MemoryResumeInput,
  type MemoryScopeKind,
  type MemorySource,
} from "@reprise-lab/protocol";
import {
  canonicalJson,
  memoryContentDigest,
  memoryRecordDigest,
  normalizeMemoryContent,
  parseMemoryFile,
  serializeMemoryFile,
  sha256Hex,
} from "./codec.js";
import {
  classifyMemoryScope,
  deriveEffectiveState,
  effectiveVisible,
  findSupersedeChainIssue,
  normalizeQuery,
  rankMemories,
  resolveSingleValue,
  scenarioScopeFor,
  scopeRefForRecord,
  selectCoreMemories,
  sortRecordsDeterministic,
  workspaceScopeFor,
  type EffectiveVisibleResult,
  type MemoryKeyState,
  type MemoryScopeRef,
  type MemoryUnavailable,
  type MemoryVisibilityOverride,
} from "./lifecycle.js";

// Loaded through createRequire: esbuild/tsup rewrites `import ... from "node:sqlite"`
// to the bare specifier "sqlite" in the runtime bundle, which Node cannot resolve.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const SCENARIO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const PREVIEW_INPUT_ACTION_CREATE = "create";
const NEW_PLACEHOLDER_ID = "__new_memory__";
const INDEX_COLUMNS =
  "workspace_id, id, scope, scenario_id, scenario_generation, revision, title, tags, source, source_session_id, kind, fact_key, state, created_at, updated_at, expires_at, confirmed_at, supersedes, content, digest";
const INDEX_COLUMN_COUNT = 20;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MemoryFaultDetail {
  id?: string;
  targetId?: string;
  newId?: string;
  opId?: string;
  point?: string;
  [key: string]: unknown;
}

export type MemoryFaultInjector = (point: string, detail?: MemoryFaultDetail) => void | Promise<void>;

export interface MemoryStoreOptions {
  agentHome: string;
  workspaceId: string;
  now?: () => number;
  idFactory?: () => string;
  fault?: MemoryFaultInjector;
  /** Injected by the integrator (scenario bindings): scenarioId -> current generation or null. */
  resolveScenarioGeneration?: (scenarioId: string) => string | null;
}

export interface MemoryAnomaly {
  file: string | null;
  id: string | null;
  reason: string;
  at: number;
}

export interface MemoryRebuildResult {
  records: number;
  anomalies: MemoryAnomaly[];
}

export interface MemoryRecoverResult {
  completed: string[];
  rolledBack: string[];
  disputed: string[];
  anomalies: MemoryAnomaly[];
}

export type MemoryChangeKind =
  | "created"
  | "edited"
  | "governed"
  | "paused"
  | "resumed"
  | "replaced"
  | "renewed"
  | "inherited"
  | "removed"
  | "invalidated";

export interface MemoryChange {
  kind: MemoryChangeKind;
  id: string;
  previousId?: string;
  scope: MemoryScopeKind;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  factKey: string | null;
  previousFactKey?: string | null;
  at: number;
}

export interface MemoryDependentRef {
  workspaceId: string;
  memoryId: string;
  scope: MemoryScopeKind;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  factKey: string | null;
}

/** Pluggable reverse lookup wired by the integrator (experience dependencies on this memory/key). */
export type MemoryDependentLookup = (ref: MemoryDependentRef) => MemoryDependentExperience[];

export interface MemoryCreateOptions {
  /** Already-resolved scenario generation from scenario bindings (required for scenario scope). */
  scenarioGeneration?: string | null;
  source?: MemorySource;
  sourceSessionId?: string | null;
}

export interface MemoryWriteToolInput {
  content: string;
  title?: string;
  tags?: string[];
  sourceSessionId?: string | null;
}

export interface MemoryWriteReflectionInput {
  content: string;
  sourceSessionId?: string | null;
  verify?: () => boolean;
}

export interface MemoryWriteResult {
  outcome: "created" | "duplicate" | "blocked";
  record: MemoryRecord | null;
  note?: string;
}

export interface MemoryReflectionWriteResult {
  outcome: "created" | "duplicate" | "blocked" | "stale";
  record: MemoryRecord | null;
  note?: string;
}

export interface MemoryReplaceResult {
  record: MemoryAdminDetail;
  supersededId: string;
}

export interface MemoryInheritResult {
  removedId: string;
  visibleAfter: MemoryEffectiveItem | null;
}

// ---------------------------------------------------------------------------
// Internal persistent shapes (never contain memory content except the index)
// ---------------------------------------------------------------------------

interface ReplaceIntent {
  opId: string;
  kind: "replace";
  workspaceId: string;
  targetId: string;
  newId: string;
  scope: MemoryScopeKind;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  factKey: string | null;
  actorId: string;
  createdAt: number;
  before: { targetDigest: string };
  after: {
    newDigest: string;
    /** Digest of the superseded version of the target record. */
    targetDigest: string;
    targetRevision: number;
    targetUpdatedAt: number;
  };
}

interface MemoryReceipt {
  requestId: string;
  actorId: string;
  action: string;
  resourceId: string | null;
  payloadDigest: string;
  result: {
    id: string;
    revision: number;
    digest: string;
    supersededId?: string;
    removedId?: string;
    scope?: MemoryScopeKind;
    scenarioId?: string | null;
    scenarioGeneration?: string | null;
    factKey?: string | null;
  };
  createdAt: number;
}

interface MemoryTombstone {
  id: string;
  workspaceId: string;
  scope: MemoryScopeKind;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  factKey: string | null;
  deletedAt: number;
  contentDigest: string;
  revision: number;
}

interface PreviewEntry {
  previewRef: string;
  actorId: string;
  action: MemoryImpactInput["action"];
  targetId: string | null;
  scenarioGeneration: string | null;
  input: MemoryImpactInput;
  impactDigest: string;
  expiresAt: number;
}

interface PreviewCore {
  scenarioGeneration: string | null;
  affected: MemoryImpactAffected[];
  currentValue: MemoryImpactValue | null;
  resultValue: MemoryImpactValue | null;
  inheritsGlobal: boolean;
  revealsGlobal: boolean;
  dependentExperiences: MemoryDependentExperience[];
  requiresConfirmation: boolean;
  impactDigest: string;
}

type DiskRecord =
  | { kind: "ok"; record: MemoryRecord; digest: string }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "unreadable"; error: unknown };

/**
 * In-memory verification cache: last verified raw Markdown text, parsed record
 * and digest for one record file. Pure function of the raw file bytes — a read
 * only reuses an entry when the freshly read bytes are identical, so external
 * edits are still detected on every read path.
 */
interface VerifiedDiskEntry {
  raw: string;
  record: MemoryRecord;
  digest: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Fresh record instance per read so callers can never mutate cached state. */
function cloneMemoryRecord(record: MemoryRecord): MemoryRecord {
  return { ...record, tags: [...record.tags] };
}

/** First non-empty line of the content, collapsed and truncated to 40 code points. */
export function deriveMemoryTitle(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "未命名记忆";
  const chars = Array.from(firstLine);
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : firstLine;
}

/** Trim, drop empties, dedupe and cap tags. */
export function normalizeMemoryTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().slice(0, 40);
    if (!tag) continue;
    if (out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= MEMORY_TAGS_MAX) break;
  }
  return out;
}

export { memoryContentDigest, memoryRecordDigest, normalizeMemoryContent, canonicalJson, normalizeQuery };
export { tokenizeForRecall, rankMemories } from "./lifecycle.js";

function previewContent(content: string): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  const chars = Array.from(collapsed);
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : collapsed;
}

function idCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function recordTieBreak(a: { updatedAt: number; id: string }, b: { updatedAt: number; id: string }): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  return idCompare(a.id, b.id);
}

function omitKeys<T extends Record<string, unknown>>(value: T, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!keys.includes(key)) out[key] = entry;
  }
  return out;
}

function digestPayload(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function invalidCommand(message: string, reasonCode = "invalid_input", nextAction?: string): Error {
  return new RuntimeError("INVALID_COMMAND", message, {
    reasonCode,
    ...(nextAction !== undefined ? { nextAction } : {}),
  });
}

function zodMessage(error: { issues: Array<{ path: Array<string | number | symbol>; message: string }> }): string {
  const issue = error.issues[0];
  if (!issue) return "输入无效";
  const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue.message}`;
}

function recordParams(record: MemoryRecord, workspaceId: string): unknown[] {
  return [
    workspaceId,
    record.id,
    record.scope,
    record.scenarioId,
    record.scenarioGeneration,
    record.revision,
    record.title,
    JSON.stringify(record.tags),
    record.source,
    record.sourceSessionId,
    record.kind,
    record.factKey,
    record.state,
    record.createdAt,
    record.updatedAt,
    record.expiresAt,
    record.confirmedAt,
    record.supersedes,
    record.content,
    memoryRecordDigest(record),
  ];
}

// ===========================================================================
// MemoryStore
// ===========================================================================

export class MemoryStore {
  readonly agentHome: string;
  readonly workspaceId: string;
  /** <agentHome>/m8/<workspaceId> */
  readonly dir: string;
  private readonly memoryDir: string;
  private readonly indexPath: string;
  private readonly intentsDir: string;
  private readonly receiptsDir: string;
  private readonly tombstonesDir: string;
  private readonly clockPath: string;
  private readonly anomaliesPath: string;
  private readonly dirtyPath: string;
  private readonly nowFn: () => number;
  private readonly idFactory: (() => string) | null;
  private readonly fault: MemoryFaultInjector | undefined;

  private db: DatabaseSyncType | null = null;
  private lastTrustedNow = 0;
  private anomalies: MemoryAnomaly[] = [];
  private tombstoneIds = new Set<string>();
  private previews = new Map<string, PreviewEntry>();
  private listeners = new Set<(change: MemoryChange) => void>();
  private dependentLookup: MemoryDependentLookup | null = null;
  private scenarioGenerationResolver: ((scenarioId: string) => string | null) | null = null;
  private readonly heldLocks = new Set<string>();
  private diskCache = new Map<string, VerifiedDiskEntry>();

  constructor(options: MemoryStoreOptions) {
    this.agentHome = path.resolve(options.agentHome);
    this.workspaceId = options.workspaceId;
    this.dir = path.join(this.agentHome, "m8", options.workspaceId);
    this.memoryDir = path.join(this.dir, "memory");
    this.indexPath = path.join(this.dir, "index.sqlite");
    this.intentsDir = path.join(this.dir, "intents");
    this.receiptsDir = path.join(this.dir, "receipts");
    this.tombstonesDir = path.join(this.dir, "tombstones");
    this.clockPath = path.join(this.dir, "clock.json");
    this.anomaliesPath = path.join(this.dir, "anomalies.json");
    this.dirtyPath = path.join(this.dir, "index.dirty.json");
    this.nowFn = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? null;
    this.fault = options.fault;
    if (options.resolveScenarioGeneration) this.scenarioGenerationResolver = options.resolveScenarioGeneration;
  }

  // -------------------------------------------------------------------------
  // Wiring (integrator)
  // -------------------------------------------------------------------------

  setDependentLookup(fn: MemoryDependentLookup | null): void {
    this.dependentLookup = fn;
  }

  setScenarioGenerationResolver(fn: ((scenarioId: string) => string | null) | null): void {
    this.scenarioGenerationResolver = fn;
  }

  onChange(listener: (change: MemoryChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------
  // Init / dispose / index lifecycle
  // -------------------------------------------------------------------------

  init(): void {
    if (this.db) return;
    mkdirSync(this.memoryDir, { recursive: true });
    mkdirSync(this.intentsDir, { recursive: true });
    mkdirSync(this.receiptsDir, { recursive: true });
    mkdirSync(this.tombstonesDir, { recursive: true });
    this.loadClock();
    this.loadAnomalies();
    this.openIndex();
    this.tombstoneIds = new Set(this.readAllTombstones().map((tombstone) => tombstone.id));
    const recovered = this.recoverIntentsInternal();
    this.completeTombstones();
    this.rebuildIndexInternal(recovered.anomalies);
    this.clearIndexDirty();
  }

  dispose(): void {
    this.previews.clear();
    this.listeners.clear();
    this.diskCache.clear();
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // already closed
    }
    this.db = null;
  }

  listAnomalies(): MemoryAnomaly[] {
    return this.anomalies.map((anomaly) => ({ ...anomaly }));
  }

  /** Full index rebuild from this workspace's Markdown files (transactional, verified). */
  rebuildIndex(): MemoryRebuildResult {
    return this.withLocks([this.writeLockKey()], () => {
      this.requireDb();
      this.tombstoneIds = new Set(this.readAllTombstones().map((tombstone) => tombstone.id));
      const result = this.rebuildIndexInternal();
      this.clearIndexDirty();
      return result;
    });
  }

  /** Process pending replace intents and rebuild the index. Safe to call explicitly. */
  recover(): MemoryRecoverResult {
    return this.withLocks([this.writeLockKey()], () => {
      this.requireDb();
      this.tombstoneIds = new Set(this.readAllTombstones().map((tombstone) => tombstone.id));
      const result = this.recoverIntentsInternal();
      this.completeTombstones();
      this.rebuildIndexInternal(result.anomalies);
      this.clearIndexDirty();
      return result;
    });
  }

  private requireDb(): DatabaseSyncType {
    if (!this.db) throw new RuntimeError("UNAVAILABLE", "MemoryStore 尚未初始化", { reasonCode: "not_initialized", retryable: false });
    return this.db;
  }

  private openIndex(): void {
    const open = (): DatabaseSyncType => {
      const db = new DatabaseSync(this.indexPath);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA busy_timeout = 3000");
      return db;
    };
    try {
      this.db = open();
      this.ensureIndexTables();
      this.db.prepare("SELECT COUNT(*) AS c FROM memory_index WHERE workspace_id = ?").get(this.workspaceId);
    } catch (err) {
      try {
        this.db?.close();
      } catch {
        // ignore
      }
      this.db = null;
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          rmSync(this.indexPath + suffix, { force: true });
        } catch {
          // ignore cleanup failures; open below decides
        }
      }
      try {
        this.db = open();
        this.ensureIndexTables();
      } catch (openErr) {
        throw new RuntimeError("UNAVAILABLE", "无法打开记忆索引", {
          reasonCode: "index_unavailable",
          nextAction: "rebuild_index",
          retryable: true,
        });
      }
      void err;
    }
  }

  private ensureIndexTables(): void {
    const db = this.requireDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_index (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        scope TEXT NOT NULL,
        scenario_id TEXT,
        scenario_generation TEXT,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        tags TEXT NOT NULL,
        source TEXT NOT NULL,
        source_session_id TEXT,
        kind TEXT NOT NULL,
        fact_key TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        confirmed_at INTEGER,
        supersedes TEXT,
        content TEXT NOT NULL,
        digest TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_index_query
        ON memory_index(workspace_id, scope, scenario_id, scenario_generation, fact_key, state);
    `);
  }

  private tempTableSql(): string {
    return `
      CREATE TEMP TABLE memory_index_rebuild (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        scope TEXT NOT NULL,
        scenario_id TEXT,
        scenario_generation TEXT,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        tags TEXT NOT NULL,
        source TEXT NOT NULL,
        source_session_id TEXT,
        kind TEXT NOT NULL,
        fact_key TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        confirmed_at INTEGER,
        supersedes TEXT,
        content TEXT NOT NULL,
        digest TEXT NOT NULL,
        PRIMARY KEY (id)
      )
    `;
  }

  /**
   * Rebuild the index for this workspace from the Markdown files only.
   * Reads all `*.md` files in `memory/`; invalid/unknown files are isolated as
   * anomalies and never indexed or defaulted to global. Records are staged in a
   * temp table, count + digests verified, then swapped inside a transaction.
   */
  private rebuildIndexInternal(extraAnomalies: MemoryAnomaly[] = []): MemoryRebuildResult {
    const db = this.requireDb();
    const now = this.trustedNow();
    const anomalies: MemoryAnomaly[] = [];

    // Directory enumeration failures propagate: never treat them as "empty".
    let names: string[];
    try {
      names = readdirSync(this.memoryDir);
    } catch {
      throw new RuntimeError("UNAVAILABLE", "无法枚举记忆目录，未发布索引", {
        reasonCode: "rebuild_failed",
        nextAction: "rebuild_index",
        retryable: true,
      });
    }

    const records: MemoryRecord[] = [];
    const rawById = new Map<string, string>();
    for (const name of [...names].sort(idCompare)) {
      if (!name.endsWith(".md")) continue;
      const stem = name.slice(0, -3);
      const anomalyId = MEMORY_ID_PATTERN.test(stem) ? stem : null;
      let raw: string;
      try {
        raw = readFileSync(path.join(this.memoryDir, name), "utf8");
      } catch {
        anomalies.push({ file: name, id: anomalyId, reason: "unreadable_file", at: now });
        continue;
      }
      const parsed = parseMemoryFile(raw, stem, this.workspaceId);
      if (!parsed.ok) {
        anomalies.push({ file: name, id: anomalyId, reason: parsed.reason, at: now });
        continue;
      }
      if (this.tombstoneIds.has(parsed.record.id)) continue;
      records.push(parsed.record);
      rawById.set(parsed.record.id, raw);
    }

    const placeholders = INDEX_COLUMN_COUNT;
    try {
      db.exec("DROP TABLE IF EXISTS temp.memory_index_rebuild");
      db.exec(this.tempTableSql());
      db.exec("BEGIN IMMEDIATE");
      const insert = db.prepare(
        `INSERT INTO temp.memory_index_rebuild (${INDEX_COLUMNS}) VALUES (${Array.from({ length: placeholders }, () => "?").join(", ")})`,
      );
      const expected = new Map<string, string>();
      for (const record of records) {
        const params = recordParams(record, this.workspaceId);
        insert.run(...(params as Array<string | number | null>));
        expected.set(record.id, String(params[INDEX_COLUMN_COUNT - 1]));
      }
      const staged = db.prepare("SELECT id, digest FROM temp.memory_index_rebuild").all() as Array<{ id?: unknown; digest?: unknown }>;
      if (staged.length !== records.length) throw new Error("rebuild_count_mismatch");
      for (const row of staged) {
        const id = String(row.id);
        if (expected.get(id) !== String(row.digest)) throw new Error("rebuild_digest_mismatch");
      }
      db.prepare("DELETE FROM memory_index WHERE workspace_id = ?").run(this.workspaceId);
      db.exec(`INSERT INTO memory_index (${INDEX_COLUMNS}) SELECT ${INDEX_COLUMNS} FROM temp.memory_index_rebuild`);
      db.exec("COMMIT");
      // Rebuild already read + parsed every file and computed every digest:
      // seed the verification cache from it (entries re-verify bytes on read).
      const nextCache = new Map<string, VerifiedDiskEntry>();
      for (const record of records) {
        const raw = rawById.get(record.id);
        const digest = expected.get(record.id);
        if (raw !== undefined && digest !== undefined) nextCache.set(record.id, { raw, record, digest });
      }
      this.diskCache = nextCache;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // no active transaction
      }
      try {
        db.exec("DROP TABLE IF EXISTS temp.memory_index_rebuild");
      } catch {
        // ignore
      }
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError("UNAVAILABLE", "索引重建失败，未发布半份索引", {
        reasonCode: "rebuild_failed",
        nextAction: "rebuild_index",
        retryable: true,
      });
    }
    try {
      db.exec("DROP TABLE IF EXISTS temp.memory_index_rebuild");
    } catch {
      // ignore
    }
    const merged: MemoryAnomaly[] = [];
    const seenAnomaly = new Set<string>();
    for (const anomaly of [...extraAnomalies, ...anomalies]) {
      const key = `${anomaly.file ?? ""}\u0000${anomaly.id ?? ""}\u0000${anomaly.reason}`;
      if (seenAnomaly.has(key)) continue;
      seenAnomaly.add(key);
      merged.push({ ...anomaly });
    }
    this.anomalies = merged;
    this.saveAnomalies();
    return { records: records.length, anomalies: merged.map((anomaly) => ({ ...anomaly })) };
  }

  private isIndexDirty(): boolean {
    return existsSync(this.dirtyPath);
  }

  private markIndexDirty(reason: string): void {
    try {
      this.writeFileAtomic(this.dirtyPath, JSON.stringify({ reason, at: Date.now() }));
    } catch {
      // If even the marker cannot be written, the in-process error still propagates.
    }
  }

  private clearIndexDirty(): void {
    try {
      rmSync(this.dirtyPath, { force: true });
    } catch {
      // ignore
    }
  }

  /**
   * Called at the start of every read path. If the persisted dirty marker is
   * present, rebuild first (recovering intents), else fail closed.
   */
  private ensureIndexHealthy(): void {
    if (!this.isIndexDirty()) return;
    try {
      const recovered = this.recoverIntentsInternal();
      this.completeTombstones();
      this.rebuildIndexInternal(recovered.anomalies);
    } catch (err) {
      this.markIndexDirty("rebuild_failed");
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError("UNAVAILABLE", "索引待修复，重建失败", {
        reasonCode: "index_pending_repair",
        nextAction: "rebuild_index",
        retryable: true,
      });
    }
    this.clearIndexDirty();
  }

  // -------------------------------------------------------------------------
  // Clock
  // -------------------------------------------------------------------------

  private loadClock(): void {
    if (!existsSync(this.clockPath)) {
      this.lastTrustedNow = 0;
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.clockPath, "utf8")) as { lastTrustedNow?: unknown };
      const value = parsed.lastTrustedNow;
      if (typeof value === "number" && Number.isInteger(value) && Number.isFinite(value) && value >= 0) {
        this.lastTrustedNow = value;
      } else {
        this.lastTrustedNow = 0;
      }
    } catch {
      this.lastTrustedNow = 0;
    }
  }

  /**
   * Trusted wall clock: max(observed now, persisted last-trusted lower bound).
   * A clock rollback never goes below the observed maximum, so an expired
   * record is never revived by turning the clock back.
   */
  trustedNow(): number {
    const raw = this.nowFn();
    const observed = Math.trunc(typeof raw === "number" && Number.isFinite(raw) ? raw : Date.now());
    const trusted = Math.max(observed, this.lastTrustedNow);
    if (trusted > this.lastTrustedNow) {
      this.lastTrustedNow = trusted;
      try {
        this.writeFileAtomic(this.clockPath, JSON.stringify({ lastTrustedNow: trusted }));
      } catch {
        // persistence is best-effort; the in-memory lower bound still applies
      }
    }
    return trusted;
  }

  // -------------------------------------------------------------------------
  // Atomic file helpers
  // -------------------------------------------------------------------------

  private fsyncDir(dir: string): void {
    try {
      const fd = openSync(dir, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // directory fsync is not supported on some platforms
    }
  }

  /** Write temp file in the same directory, fsync, rename, fsync directory. */
  private writeFileAtomic(target: string, text: string): void {
    const dir = path.dirname(target);
    mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, target);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
    this.fsyncDir(dir);
  }

  private fireFault(point: string, detail: MemoryFaultDetail = {}): void {
    if (!this.fault) return;
    const result = this.fault(point, { ...detail, point });
    if (result && typeof (result as Promise<void>).then === "function") {
      void (result as Promise<void>).catch(() => {
        // synchronous store paths cannot await async hooks; sync throws are the contract
      });
    }
  }

  private recordPath(id: string): string {
    return path.join(this.memoryDir, `${id}.md`);
  }

  /** Write one record file (temp + fsync + fault hook + rename + dir fsync). */
  private writeRecordFile(record: MemoryRecord, purpose: string): void {
    const target = this.recordPath(record.id);
    const text = serializeMemoryFile(record);
    const tmp = path.join(this.memoryDir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      this.fireFault("before_replace_rename", { id: record.id, purpose, path: target });
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
    try {
      renameSync(tmp, target);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
    this.fsyncDir(this.memoryDir);
  }

  // -------------------------------------------------------------------------
  // Locks (in-process mutex keyed by resource; fixed sorted order)
  // -------------------------------------------------------------------------

  private writeLockKey(): string {
    return `ws:${this.workspaceId}:write`;
  }

  private recordLockKey(id: string): string {
    return `mem:${id}`;
  }

  private withLocks<T>(keys: string[], fn: () => T): T {
    const sorted = [...new Set(keys)].sort(idCompare);
    for (const key of sorted) {
      if (this.heldLocks.has(key)) {
        throw new RuntimeError("BUSY", "资源正被其他操作占用，请稍后重试", {
          reasonCode: "lock_busy",
          retryable: true,
          nextAction: "retry",
        });
      }
    }
    for (const key of sorted) this.heldLocks.add(key);
    try {
      return fn();
    } finally {
      for (const key of sorted) this.heldLocks.delete(key);
    }
  }

  // -------------------------------------------------------------------------
  // Anomalies
  // -------------------------------------------------------------------------

  private loadAnomalies(): void {
    if (!existsSync(this.anomaliesPath)) {
      this.anomalies = [];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.anomaliesPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) {
        this.anomalies = [];
        return;
      }
      this.anomalies = parsed
        .filter((entry): entry is MemoryAnomaly => !!entry && typeof entry === "object" && typeof (entry as MemoryAnomaly).reason === "string")
        .map((entry) => ({
          file: typeof entry.file === "string" ? entry.file : null,
          id: typeof entry.id === "string" ? entry.id : null,
          reason: String(entry.reason),
          at: typeof entry.at === "number" ? entry.at : 0,
        }));
    } catch {
      this.anomalies = [];
    }
  }

  private saveAnomalies(): void {
    try {
      this.writeFileAtomic(this.anomaliesPath, JSON.stringify(this.anomalies));
    } catch {
      // anomalies are diagnostics; keep the in-memory copy
    }
  }

  private recordAnomaly(anomaly: MemoryAnomaly): void {
    const exists = this.anomalies.some(
      (entry) => entry.file === anomaly.file && entry.id === anomaly.id && entry.reason === anomaly.reason,
    );
    if (exists) return;
    this.anomalies.push(anomaly);
    if (this.anomalies.length > 500) this.anomalies = this.anomalies.slice(-500);
    this.saveAnomalies();
  }

  // -------------------------------------------------------------------------
  // Receipts (content-free requestId idempotency)
  // -------------------------------------------------------------------------

  private receiptPath(requestId: string): string {
    return path.join(this.receiptsDir, `${sha256Hex(requestId)}.json`);
  }

  private readReceipt(requestId: string): MemoryReceipt | null {
    const file = this.receiptPath(requestId);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as MemoryReceipt;
      if (!parsed || parsed.requestId !== requestId || typeof parsed.payloadDigest !== "string" || !parsed.result) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private writeReceipt(receipt: MemoryReceipt): void {
    this.writeFileAtomic(this.receiptPath(receipt.requestId), JSON.stringify(receipt));
  }

  private checkReceipt(requestId: string, payloadDigest: string): MemoryReceipt | null {
    const receipt = this.readReceipt(requestId);
    if (!receipt) return null;
    if (receipt.payloadDigest !== payloadDigest) {
      throw new RuntimeError("CONFLICT", "requestId 已用于不同载荷的请求", {
        reasonCode: "request_id_conflict",
        nextAction: "use_new_request_id",
      });
    }
    return receipt;
  }

  // -------------------------------------------------------------------------
  // Tombstones
  // -------------------------------------------------------------------------

  private tombstonePath(id: string): string {
    return path.join(this.tombstonesDir, `${id}.json`);
  }

  private readAllTombstones(): MemoryTombstone[] {
    if (!existsSync(this.tombstonesDir)) return [];
    let names: string[];
    try {
      names = readdirSync(this.tombstonesDir);
    } catch {
      return [];
    }
    const out: MemoryTombstone[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(this.tombstonesDir, name), "utf8")) as MemoryTombstone;
        if (!parsed || typeof parsed.id !== "string" || typeof parsed.contentDigest !== "string") continue;
        if (parsed.workspaceId !== this.workspaceId) continue;
        out.push(parsed);
      } catch {
        // corrupt tombstone: ignored here; the md file it refers to (if any) may still exist
      }
    }
    return out;
  }

  private writeTombstone(record: MemoryRecord, deletedAt: number): void {
    const tombstone: MemoryTombstone = {
      id: record.id,
      workspaceId: this.workspaceId,
      scope: record.scope,
      scenarioId: record.scenarioId,
      scenarioGeneration: record.scenarioGeneration,
      factKey: record.factKey,
      deletedAt,
      contentDigest: memoryContentDigest(record.content),
      revision: record.revision,
    };
    this.writeFileAtomic(this.tombstonePath(record.id), JSON.stringify(tombstone));
  }

  /**
   * True when content with this digest was removed in `scope` (workspace
   * tombstones block everywhere in the workspace; scenario tombstones block
   * only their own scenario generation). Used to stop late reflection write-back.
   */
  isContentTombstoned(scope: MemoryScopeRef, contentDigest: string): boolean {
    for (const tombstone of this.readAllTombstones()) {
      if (tombstone.contentDigest !== contentDigest) continue;
      if (tombstone.scope === "workspace") return true;
      if (
        scope.scenarioId !== null &&
        tombstone.scenarioId === scope.scenarioId &&
        tombstone.scenarioGeneration === scope.scenarioGeneration
      ) {
        return true;
      }
    }
    return false;
  }

  /** Complete deletions whose tombstone exists: remove leftover md files. */
  private completeTombstones(): void {
    for (const tombstone of this.readAllTombstones()) {
      this.tombstoneIds.add(tombstone.id);
      this.diskCache.delete(tombstone.id);
      const file = this.recordPath(tombstone.id);
      if (existsSync(file)) {
        try {
          unlinkSync(file);
          this.fsyncDir(this.memoryDir);
        } catch {
          // retried next init; reads already hide tombstoned ids
        }
      }
      if (this.db) {
        try {
          this.deleteIndexRow(tombstone.id);
        } catch {
          // index will be rebuilt
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Intents (multi-record replace transitions)
  // -------------------------------------------------------------------------

  private intentPath(opId: string): string {
    return path.join(this.intentsDir, `${opId}.json`);
  }

  private readIntents(): ReplaceIntent[] {
    if (!existsSync(this.intentsDir)) return [];
    let names: string[];
    try {
      names = readdirSync(this.intentsDir).filter((name) => name.endsWith(".json"));
    } catch {
      throw new RuntimeError("UNAVAILABLE", "无法读取操作意图目录", {
        reasonCode: "intent_unreadable",
        nextAction: "recover",
        retryable: true,
      });
    }
    const out: ReplaceIntent[] = [];
    for (const name of names.sort(idCompare)) {
      let parsed: ReplaceIntent;
      try {
        parsed = JSON.parse(readFileSync(path.join(this.intentsDir, name), "utf8")) as ReplaceIntent;
      } catch {
        throw new RuntimeError("UNAVAILABLE", "操作意图损坏，需先恢复", {
          reasonCode: "intent_corrupt",
          nextAction: "recover",
        });
      }
      if (
        !parsed ||
        parsed.kind !== "replace" ||
        typeof parsed.opId !== "string" ||
        typeof parsed.targetId !== "string" ||
        typeof parsed.newId !== "string" ||
        !parsed.before ||
        !parsed.after ||
        typeof parsed.before.targetDigest !== "string" ||
        typeof parsed.after.newDigest !== "string" ||
        typeof parsed.after.targetDigest !== "string"
      ) {
        throw new RuntimeError("UNAVAILABLE", "操作意图损坏，需先恢复", {
          reasonCode: "intent_corrupt",
          nextAction: "recover",
        });
      }
      if (parsed.workspaceId !== this.workspaceId) continue;
      out.push(parsed);
    }
    return out;
  }

  private writeIntent(intent: ReplaceIntent): void {
    this.writeFileAtomic(this.intentPath(intent.opId), JSON.stringify(intent));
  }

  private removeIntent(opId: string): void {
    try {
      rmSync(this.intentPath(opId), { force: true });
      this.fsyncDir(this.intentsDir);
    } catch {
      // stale intent would be recovered on next init
    }
  }

  private unavailableForScope(scope: MemoryScopeRef, intents: ReplaceIntent[]): MemoryUnavailable {
    const scopeClass = classifyMemoryScope(scope);
    const factKeys: NonNullable<MemoryUnavailable["factKeys"]> = [];
    const ids: NonNullable<MemoryUnavailable["ids"]> = [];
    for (const intent of intents) {
      ids.push({ id: intent.targetId, blockerId: intent.targetId });
      ids.push({ id: intent.newId, blockerId: intent.targetId });
      const applies =
        scopeClass === "workspace"
          ? intent.scope === "workspace"
          : intent.scope === "workspace" ||
            (intent.scope === "scenario" &&
              intent.scenarioId === scope.scenarioId &&
              intent.scenarioGeneration === scope.scenarioGeneration);
      if (!applies) continue;
      if (intent.factKey !== null) factKeys.push({ factKey: intent.factKey, blockerId: intent.targetId, scope: intent.scope });
    }
    return { factKeys, ids };
  }

  private assertNotInTransition(id: string, scope?: MemoryScopeRef, factKey?: string | null): void {
    for (const intent of this.readIntents()) {
      if (intent.targetId === id || intent.newId === id) {
        throw new RuntimeError("CONFLICT", "该记忆正处于替代过渡中，需先完成恢复", {
          reasonCode: "key_in_transition",
          nextAction: "recover",
        });
      }
      if (factKey !== undefined && factKey !== null && scope !== undefined && intent.factKey === factKey) {
        const sameScope =
          intent.scope === "workspace"
            ? scope.scenarioId === null && scope.scenarioGeneration === null
            : intent.scenarioId === scope.scenarioId && intent.scenarioGeneration === scope.scenarioGeneration;
        if (sameScope && id !== intent.targetId && id !== intent.newId) {
          throw new RuntimeError("CONFLICT", "该键正处于替代过渡中，需先完成恢复", {
            reasonCode: "key_in_transition",
            nextAction: "recover",
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Disk record reads (source of truth)
  // -------------------------------------------------------------------------

  private readDiskRecord(id: string): DiskRecord {
    if (!MEMORY_ID_PATTERN.test(id)) return { kind: "invalid", reason: "invalid_id" };
    if (this.tombstoneIds.has(id)) {
      this.diskCache.delete(id);
      return { kind: "missing" };
    }
    let raw: string;
    try {
      raw = readFileSync(this.recordPath(id), "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        this.diskCache.delete(id);
        return { kind: "missing" };
      }
      return { kind: "unreadable", error: err };
    }
    // Bytes are re-read on every call; the cached parse/digest is reused only
    // when the bytes are identical, so it is exactly the fresh parse result.
    const cached = this.diskCache.get(id);
    if (cached !== undefined && cached.raw === raw) {
      return { kind: "ok", record: cloneMemoryRecord(cached.record), digest: cached.digest };
    }
    const parsed = parseMemoryFile(raw, id, this.workspaceId);
    if (!parsed.ok) {
      this.diskCache.delete(id);
      return { kind: "invalid", reason: parsed.reason };
    }
    const digest = memoryRecordDigest(parsed.record);
    this.diskCache.set(id, { raw, record: parsed.record, digest });
    return { kind: "ok", record: cloneMemoryRecord(parsed.record), digest };
  }

  // -------------------------------------------------------------------------
  // Index row operations
  // -------------------------------------------------------------------------

  private upsertIndexRow(record: MemoryRecord): void {
    const db = this.requireDb();
    const params = recordParams(record, this.workspaceId);
    const allCols = INDEX_COLUMNS.split(", ");
    const updateCols = allCols.filter((col) => col !== "workspace_id" && col !== "id");
    db.prepare(
      `INSERT INTO memory_index (${INDEX_COLUMNS}) VALUES (${allCols.map(() => "?").join(", ")})
       ON CONFLICT(workspace_id, id) DO UPDATE SET ${updateCols.map((col) => `${col} = excluded.${col}`).join(", ")}`,
    ).run(...(params as Array<string | number | null>));
  }

  private deleteIndexRow(id: string): void {
    this.requireDb().prepare("DELETE FROM memory_index WHERE workspace_id = ? AND id = ?").run(this.workspaceId, id);
  }

  private queryIndexDigests(scope?: MemoryScopeRef): Array<{ id: string; digest: string }> {
    const db = this.requireDb();
    let rows: Array<{ id?: unknown; digest?: unknown }>;
    if (!scope) {
      rows = db
        .prepare("SELECT id, digest FROM memory_index WHERE workspace_id = ? ORDER BY updated_at DESC, id ASC")
        .all(this.workspaceId) as Array<{ id?: unknown; digest?: unknown }>;
    } else if (classifyMemoryScope(scope) === "workspace") {
      rows = db
        .prepare(
          "SELECT id, digest FROM memory_index WHERE workspace_id = ? AND scope = 'workspace' ORDER BY updated_at DESC, id ASC",
        )
        .all(this.workspaceId) as Array<{ id?: unknown; digest?: unknown }>;
    } else {
      rows = db
        .prepare(
          `SELECT id, digest FROM memory_index WHERE workspace_id = ?
             AND (scope = 'workspace' OR (scope = 'scenario' AND scenario_id = ? AND scenario_generation = ?))
           ORDER BY updated_at DESC, id ASC`,
        )
        .all(this.workspaceId, scope.scenarioId, scope.scenarioGeneration) as Array<{ id?: unknown; digest?: unknown }>;
    }
    return rows.map((row) => ({ id: String(row.id), digest: String(row.digest) }));
  }

  /**
   * Load index candidates and verify each against its Markdown file.
   * - digest mismatch -> targeted index update, fresh record used
   * - missing file -> stale row removed (only that row)
   * - unparseable file -> anomaly recorded, row removed, record excluded
   * - read error -> fail closed (never treated as an empty directory)
   */
  private loadVerifiedRecords(scope?: MemoryScopeRef): MemoryRecord[] {
    this.ensureIndexHealthy();
    const rows = this.queryIndexDigests(scope);
    const out: MemoryRecord[] = [];
    for (const indexed of rows) {
      if (this.tombstoneIds.has(indexed.id)) {
        this.deleteIndexRow(indexed.id);
        this.diskCache.delete(indexed.id);
        continue;
      }
      const disk = this.readDiskRecord(indexed.id);
      if (disk.kind === "missing") {
        this.deleteIndexRow(indexed.id);
        this.diskCache.delete(indexed.id);
        continue;
      }
      if (disk.kind === "unreadable") {
        throw new RuntimeError("UNAVAILABLE", "记忆文件暂时无法读取，已暂停提供该记录", {
          reasonCode: "memory_unreadable",
          nextAction: "retry",
          retryable: true,
        });
      }
      if (disk.kind === "invalid") {
        this.recordAnomaly({
          file: `${indexed.id}.md`,
          id: MEMORY_ID_PATTERN.test(indexed.id) ? indexed.id : null,
          reason: disk.reason,
          at: this.trustedNow(),
        });
        this.deleteIndexRow(indexed.id);
        this.diskCache.delete(indexed.id);
        continue;
      }
      if (indexed.digest !== disk.digest) {
        // External edit detected: targeted rebuild of this row.
        this.upsertIndexRow(disk.record);
      }
      out.push(disk.record);
    }
    return out;
  }

  private loadAllRecords(): MemoryRecord[] {
    return this.loadVerifiedRecords(undefined);
  }

  // -------------------------------------------------------------------------
  // Intent recovery (restart / repair)
  // -------------------------------------------------------------------------

  private markRecordDisputed(record: MemoryRecord, at: number): MemoryRecord {
    const next: MemoryRecord = {
      ...record,
      state: "disputed",
      revision: record.revision + 1,
      updatedAt: Math.max(at, record.updatedAt + 1),
    };
    this.writeRecordFile(next, "recovery_dispute");
    return next;
  }

  /**
   * Process persisted replace intents. Only provable before/after states are
   * completed; unknown third-party changes mark the involved records disputed
   * plus an anomaly, keeping the key blocked. Never produces two contradictory
   * active values.
   */
  private recoverIntentsInternal(): MemoryRecoverResult {
    const result: MemoryRecoverResult = { completed: [], rolledBack: [], disputed: [], anomalies: [] };
    const intents = this.readIntents();
    if (intents.length === 0) return result;
    for (const intent of intents) {
      const at = this.trustedNow();
      const targetDisk = this.readDiskRecord(intent.targetId);
      const newDisk = this.readDiskRecord(intent.newId);
      const targetDigest = targetDisk.kind === "ok" ? targetDisk.digest : null;
      const newDigest = newDisk.kind === "ok" ? newDisk.digest : null;
      const targetBefore = targetDigest === intent.before.targetDigest;
      const targetAfter = targetDigest === intent.after.targetDigest;
      const newAfter = newDigest === intent.after.newDigest;
      const targetMissing = targetDisk.kind === "missing";
      const newMissing = newDisk.kind === "missing";

      const clear = (): void => this.removeIntent(intent.opId);
      const anomaly = (file: string | null, id: string | null, reason: string): void => {
        const entry: MemoryAnomaly = { file, id, reason, at };
        this.recordAnomaly(entry);
        result.anomalies.push(entry);
      };
      const disputeAll = (reason: string): void => {
        if (targetDisk.kind === "ok") {
          // Re-read to ensure we dispute the current on-disk state.
          const current = this.readDiskRecord(intent.targetId);
          if (current.kind === "ok" && current.record.state !== "disputed") {
            this.markRecordDisputed(current.record, at);
          }
        } else if (targetDisk.kind === "invalid") {
          anomaly(`${intent.targetId}.md`, intent.targetId, `replace_recovery_target_invalid:${targetDisk.reason}`);
        } else if (targetMissing) {
          anomaly(null, intent.targetId, "replace_recovery_target_missing");
        }
        if (newDisk.kind === "ok") {
          const current = this.readDiskRecord(intent.newId);
          if (current.kind === "ok" && current.record.state !== "disputed") {
            this.markRecordDisputed(current.record, at);
          }
        } else if (newDisk.kind === "invalid") {
          anomaly(`${intent.newId}.md`, intent.newId, `replace_recovery_new_invalid:${newDisk.reason}`);
        } else if (newMissing) {
          anomaly(null, intent.newId, "replace_recovery_new_missing");
        }
        anomaly(null, intent.targetId, reason);
        result.disputed.push(intent.opId);
        clear();
        this.emitChange({
          kind: "invalidated",
          id: intent.targetId,
          scope: intent.scope,
          scenarioId: intent.scenarioId,
          scenarioGeneration: intent.scenarioGeneration,
          factKey: intent.factKey,
          at,
        });
      };

      // 1. Both files prove the after state: transition already complete.
      if (targetAfter && newAfter) {
        result.completed.push(intent.opId);
        clear();
        continue;
      }
      // 2. Old still at before, new proves after: finish forward (write superseded old).
      if (targetBefore && newAfter && targetDisk.kind === "ok") {
        const oldNext: MemoryRecord = {
          ...targetDisk.record,
          state: "superseded",
          revision: intent.after.targetRevision,
          updatedAt: intent.after.targetUpdatedAt,
        };
        if (memoryRecordDigest(oldNext) === intent.after.targetDigest) {
          this.writeRecordFile(oldNext, "recovery_complete");
          result.completed.push(intent.opId);
          clear();
          continue;
        }
        disputeAll("replace_recovery_after_digest_mismatch");
        continue;
      }
      // 3. Nothing applied yet (old before, new absent): roll back the intent.
      if (targetBefore && newMissing) {
        result.rolledBack.push(intent.opId);
        clear();
        continue;
      }
      // 4. Anything else is an unknown third-party change: dispute + block the key.
      if (targetBefore && newDigest !== null && !newAfter) {
        disputeAll("replace_recovery_new_changed");
        continue;
      }
      if (targetAfter && newMissing) {
        disputeAll("replace_recovery_new_missing_after");
        continue;
      }
      if (targetAfter && newDigest !== null && !newAfter) {
        disputeAll("replace_recovery_new_changed_after");
        continue;
      }
      if (targetMissing && newAfter) {
        disputeAll("replace_recovery_target_missing_after_new_written");
        continue;
      }
      if (targetMissing && newMissing) {
        anomaly(null, intent.targetId, "replace_recovery_both_missing");
        result.rolledBack.push(intent.opId);
        clear();
        continue;
      }
      disputeAll("replace_recovery_unknown_state");
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Receipt replay helpers
  // -------------------------------------------------------------------------

  private detailOrThrowRemoved(id: string): MemoryAdminDetail {
    try {
      return this.getDetail(id);
    } catch (err) {
      if (err instanceof RuntimeError && err.code === "NOT_FOUND") {
        throw new RuntimeError("NOT_FOUND", "该记忆已被移除，原请求已成功执行", {
          reasonCode: "already_removed",
          nextAction: "reload",
        });
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Durable write commits
  // -------------------------------------------------------------------------

  private writeReceiptAndIndex(record: MemoryRecord, receipt: MemoryReceipt | null, change: MemoryChange): void {
    this.writeRecordFile(record, "write");
    if (receipt) this.writeReceipt(receipt);
    this.markIndexDirty("index_pending_repair");
    try {
      this.fireFault("after_file_replace_before_index", { id: record.id });
      this.upsertIndexRow(record);
    } catch {
      this.markIndexDirty("index_pending_repair");
      throw new RuntimeError("UNAVAILABLE", "已保存，索引待修复", {
        reasonCode: "index_pending_repair",
        nextAction: "rebuild_index",
        retryable: true,
      });
    }
    this.clearIndexDirty();
    this.emitChange(change);
  }

  private commitRecordWrite(record: MemoryRecord, receipt: MemoryReceipt | null, change: MemoryChange): void {
    this.writeReceiptAndIndex(record, receipt, change);
  }

  private commitDelete(current: MemoryRecord, receipt: MemoryReceipt | null, change: MemoryChange): void {
    const at = this.trustedNow();
    this.writeTombstone(current, at);
    this.tombstoneIds.add(current.id);
    this.diskCache.delete(current.id);
    const target = this.recordPath(current.id);
    try {
      unlinkSync(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        this.markIndexDirty("index_pending_repair");
        throw new RuntimeError("UNAVAILABLE", "删除尚未完成，索引待修复", {
          reasonCode: "index_pending_repair",
          nextAction: "rebuild_index",
          retryable: true,
        });
      }
    }
    this.fsyncDir(this.memoryDir);
    if (receipt) this.writeReceipt(receipt);
    this.markIndexDirty("index_pending_repair");
    try {
      this.fireFault("after_delete_before_index", { id: current.id });
      this.deleteIndexRow(current.id);
    } catch {
      this.markIndexDirty("index_pending_repair");
      throw new RuntimeError("UNAVAILABLE", "删除已保存，索引待修复", {
        reasonCode: "index_pending_repair",
        nextAction: "rebuild_index",
        retryable: true,
      });
    }
    this.clearIndexDirty();
    this.emitChange(change);
  }

  private emitChange(change: MemoryChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener({ ...change });
      } catch {
        // listeners must never break a durable commit
      }
    }
  }

  // -------------------------------------------------------------------------
  // Runtime read paths (scope is already resolved by the caller)
  // -------------------------------------------------------------------------

  private resolveGeneration(scenarioId: string | null): string | null {
    if (scenarioId === null) return null;
    if (!this.scenarioGenerationResolver) return null;
    try {
      const value = this.scenarioGenerationResolver(scenarioId);
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  private readScopeContext(scope: MemoryScopeRef): { records: MemoryRecord[]; unavailable: MemoryUnavailable } {
    const records = this.loadVerifiedRecords(scope);
    const intents = this.readIntents();
    return { records, unavailable: this.unavailableForScope(scope, intents) };
  }

  private scopeUsable(scope: MemoryScopeRef): boolean {
    return scope.workspaceId === this.workspaceId && classifyMemoryScope(scope) !== "invalid";
  }

  visibleRecords(scope: MemoryScopeRef, asOf?: number, override?: MemoryVisibilityOverride): MemoryRecord[] {
    if (!this.scopeUsable(scope)) return [];
    const at = asOf ?? this.trustedNow();
    const { records, unavailable } = this.readScopeContext(scope);
    const result = effectiveVisible(records, scope, at, override, unavailable);
    return sortRecordsDeterministic(result.visible);
  }

  search(scope: MemoryScopeRef, query: string, limit: number = 4, override?: MemoryVisibilityOverride): MemoryRecord[] {
    const visible = this.visibleRecords(scope, undefined, override);
    return rankMemories(visible, scope, query, limit);
  }

  recall(scope: MemoryScopeRef, text: string, limit: number = 3, override?: MemoryVisibilityOverride): MemoryRecord[] {
    if (normalizeQuery(text).length < 2) return [];
    return this.search(scope, text, limit, override);
  }

  coreMemories(scope: MemoryScopeRef, limit: number = 2, override?: MemoryVisibilityOverride): MemoryRecord[] {
    const visible = this.visibleRecords(scope, undefined, override);
    return selectCoreMemories(visible, scope, limit);
  }

  readVisible(scope: MemoryScopeRef, id: string, override?: MemoryVisibilityOverride): MemoryRecord | null {
    if (!this.scopeUsable(scope)) return null;
    if (!MEMORY_ID_PATTERN.test(id)) return null;
    const visible = this.visibleRecords(scope, undefined, override);
    return visible.find((record) => record.id === id) ?? null;
  }

  effectiveView(scenarioId: string | null, scenarioGeneration: string | null): MemoryEffectiveView {
    let scope: MemoryScopeRef;
    let generation: string | null;
    if (scenarioId === null) {
      if (scenarioGeneration !== null) {
        throw invalidCommand("工作区作用域不能指定场景代次", "invalid_scope");
      }
      generation = null;
      scope = workspaceScopeFor(this.workspaceId);
    } else {
      if (!SCENARIO_ID_PATTERN.test(scenarioId)) throw invalidCommand("无效的场景 ID", "invalid_scenario_id");
      generation = scenarioGeneration ?? this.resolveGeneration(scenarioId);
      if (generation === null) {
        throw new RuntimeError("INVALID_COMMAND", "场景作用域需要已解析的场景代次", {
          reasonCode: "scenario_generation_required",
          nextAction: "resolve_scope",
        });
      }
      if (!SCENARIO_ID_PATTERN.test(generation)) throw invalidCommand("无效的场景代次", "invalid_scenario_generation");
      scope = scenarioScopeFor(this.workspaceId, scenarioId, generation);
    }
    const at = this.trustedNow();
    const { records, unavailable } = this.readScopeContext(scope);
    const result = effectiveVisible(records, scope, at, undefined, unavailable);
    const visible = sortRecordsDeterministic(result.visible);
    const items: MemoryEffectiveItem[] = visible.map((record) => ({
      memoryId: record.id,
      title: record.title,
      content: record.content,
      kind: record.kind,
      factKey: record.factKey,
      origin: record.scope,
      revision: record.revision,
      updatedAt: record.updatedAt,
    }));
    return {
      scope: classifyMemoryScope(scope) === "scenario" ? "scenario" : "workspace",
      scenarioId,
      scenarioGeneration: generation,
      items,
      blockedKeys: result.blockedKeys,
    };
  }

  // -------------------------------------------------------------------------
  // Admin views
  // -------------------------------------------------------------------------

  private effectiveResultForScope(
    all: MemoryRecord[],
    scope: MemoryScopeRef,
    at: number,
    cache: Map<string, EffectiveVisibleResult | null>,
  ): EffectiveVisibleResult | null {
    const cls = classifyMemoryScope(scope);
    if (cls === "invalid") return null;
    const key = cls === "workspace" ? "ws" : `sc:${scope.scenarioId}\u0000${scope.scenarioGeneration}`;
    if (!cache.has(key)) cache.set(key, effectiveVisible(all, scope, at));
    return cache.get(key) ?? null;
  }

  private buildAdminSummaries(all: MemoryRecord[], at: number): Map<string, MemoryAdminSummary> {
    const cache = new Map<string, EffectiveVisibleResult | null>();
    const byId = new Map(all.map((record) => [record.id, record] as const));
    const out = new Map<string, MemoryAdminSummary>();
    for (const record of all) {
      const ownScope = scopeRefForRecord(record);
      const result = this.effectiveResultForScope(all, ownScope, at, cache);
      const state = result?.states.get(record.id);
      let effectiveState: MemoryEffectiveState;
      let effectiveReason: string | null;
      if (state) {
        effectiveState = state.effectiveState;
        effectiveReason = state.effectiveReason;
      } else {
        const chainIssue = findSupersedeChainIssue(record, byId);
        if (chainIssue) {
          effectiveState = "invalid";
          effectiveReason = chainIssue;
        } else {
          const eff = deriveEffectiveState(record, at);
          effectiveState = eff.state;
          effectiveReason = eff.reason;
        }
      }
      const ks: MemoryKeyState | undefined =
        result && record.factKey !== null ? result.keys.get(record.factKey) : undefined;
      const overridesGlobal =
        record.scope === "scenario" &&
        record.state === "active" &&
        ks?.status === "value" &&
        ks.valueId === record.id &&
        ks.globalValueId !== null;
      const blocksGlobal = record.scope === "scenario" && record.state !== "superseded" && ks?.blocksGlobal === true;
      out.set(record.id, {
        id: record.id,
        title: record.title,
        tags: [...record.tags],
        scope: record.scope,
        scenarioId: record.scenarioId,
        scenarioGeneration: record.scenarioGeneration,
        kind: record.kind,
        factKey: record.factKey,
        state: record.state,
        effectiveState,
        effectiveReason,
        revision: record.revision,
        digest: memoryRecordDigest(record),
        source: record.source,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        expiresAt: record.expiresAt,
        confirmedAt: record.confirmedAt,
        supersedes: record.supersedes,
        contentPreview: previewContent(record.content),
        overridesGlobal,
        blocksGlobal,
      });
    }
    return out;
  }

  private lookupDependents(record: MemoryRecord): MemoryDependentExperience[] {
    if (!this.dependentLookup) return [];
    try {
      const result = this.dependentLookup({
        workspaceId: this.workspaceId,
        memoryId: record.id,
        scope: record.scope,
        scenarioId: record.scenarioId,
        scenarioGeneration: record.scenarioGeneration,
        factKey: record.factKey,
      });
      return Array.isArray(result) ? result : [];
    } catch {
      return [];
    }
  }

  list(query: MemoryListQuery): MemoryAdminList {
    const parsed = MemoryListQuerySchema.safeParse(query);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_query");
    const q = parsed.data;
    this.ensureIndexHealthy();
    const at = this.trustedNow();
    const all = this.loadAllRecords();
    const summaries = this.buildAdminSummaries(all, at);
    const entries = all.map((record) => ({ record, summary: summaries.get(record.id)! }));
    let filtered = entries;
    if (q.scope === "workspace") filtered = filtered.filter((entry) => entry.record.scope === "workspace");
    else if (q.scope === "scenario") {
      filtered = filtered.filter((entry) => entry.record.scope === "scenario" && entry.record.scenarioId === q.scenarioId);
    }
    if (q.q) {
      const needle = normalizeQuery(q.q);
      if (needle) {
        filtered = filtered.filter((entry) => {
          const haystack = normalizeQuery(`${entry.record.title}\n${entry.record.content}\n${entry.record.tags.join(" ")}`);
          return haystack.includes(needle);
        });
      }
    }
    if (q.tag) filtered = filtered.filter((entry) => entry.record.tags.includes(q.tag!));
    if (q.kind) filtered = filtered.filter((entry) => entry.record.kind === q.kind);
    if (q.factKey) filtered = filtered.filter((entry) => entry.record.factKey === q.factKey);
    if (q.state) filtered = filtered.filter((entry) => entry.summary.effectiveState === q.state);
    filtered = [...filtered].sort((a, b) => recordTieBreak(a.record, b.record));

    const filterHash = sha256Hex(
      canonicalJson({
        scope: q.scope,
        scenarioId: q.scenarioId ?? null,
        q: q.q ?? "",
        tag: q.tag ?? "",
        kind: q.kind ?? null,
        state: q.state ?? null,
        factKey: q.factKey ?? null,
      }),
    );
    let start = 0;
    if (q.cursor) {
      const cursor = this.decodeCursor(q.cursor, filterHash);
      start = filtered.findIndex(
        (entry) =>
          entry.record.updatedAt < cursor.updatedAt ||
          (entry.record.updatedAt === cursor.updatedAt && entry.record.id > cursor.id),
      );
      if (start < 0) start = filtered.length;
    }
    const limit = q.limit ?? 20;
    const page = filtered.slice(start, start + limit);
    const hasMore = start + limit < filtered.length;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? Buffer.from(JSON.stringify({ u: last.record.updatedAt, i: last.record.id, h: filterHash }), "utf8").toString("base64url")
        : null;
    return { items: page.map((entry) => entry.summary), nextCursor };
  }

  private decodeCursor(cursor: string, filterHash: string): { updatedAt: number; id: string } {
    try {
      const raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { u?: unknown; i?: unknown; h?: unknown };
      if (
        typeof raw.u !== "number" ||
        !Number.isInteger(raw.u) ||
        typeof raw.i !== "string" ||
        typeof raw.h !== "string" ||
        raw.h !== filterHash
      ) {
        throw new Error("bad cursor");
      }
      return { updatedAt: raw.u, id: raw.i };
    } catch {
      throw invalidCommand("分页游标无效或与当前筛选条件不匹配", "invalid_cursor", "reload");
    }
  }

  getDetail(id: string): MemoryAdminDetail {
    if (!MemoryIdSchema.safeParse(id).success) {
      throw new RuntimeError("NOT_FOUND", "记忆不存在", { reasonCode: "memory_not_found" });
    }
    this.ensureIndexHealthy();
    const at = this.trustedNow();
    const all = this.loadAllRecords();
    const record = all.find((entry) => entry.id === id);
    if (!record) throw new RuntimeError("NOT_FOUND", "记忆不存在", { reasonCode: "memory_not_found" });
    const summaries = this.buildAdminSummaries(all, at);
    const summary = summaries.get(id)!;
    const sameKeyConflicts: MemoryAdminSummary[] = [];
    if (record.factKey !== null) {
      for (const other of all) {
        if (other.id === id) continue;
        if (
          other.factKey === record.factKey &&
          other.scope === record.scope &&
          other.scenarioId === record.scenarioId &&
          other.scenarioGeneration === record.scenarioGeneration
        ) {
          sameKeyConflicts.push(summaries.get(other.id)!);
        }
      }
      sameKeyConflicts.sort((a, b) => recordTieBreak(a, b));
    }
    let globalSameKey: MemoryAdminDetail["globalSameKey"] = null;
    if (record.scope === "scenario" && record.factKey !== null) {
      const globals = all
        .filter((entry) => entry.scope === "workspace" && entry.factKey === record.factKey)
        .sort((a, b) => recordTieBreak(a, b));
      const pick = globals.find((entry) => summaries.get(entry.id)!.effectiveState === "active") ?? globals[0];
      if (pick) {
        const pickSummary = summaries.get(pick.id)!;
        globalSameKey = {
          id: pick.id,
          title: pick.title,
          contentPreview: pickSummary.contentPreview,
          effectiveState: pickSummary.effectiveState,
        };
      }
    }
    return {
      ...summary,
      record,
      sameKeyConflicts: sameKeyConflicts.map((other) => ({
        id: other.id,
        title: other.title,
        state: other.state,
        effectiveState: other.effectiveState,
        revision: other.revision,
        updatedAt: other.updatedAt,
      })),
      dependents: this.lookupDependents(record),
      globalSameKey,
    };
  }

  // -------------------------------------------------------------------------
  // Impact preview (in-memory, single-use, bound to actor/action/target/digest)
  // -------------------------------------------------------------------------

  private toImpactValue(record: MemoryRecord, placeholder: boolean): MemoryImpactValue {
    return {
      memoryId: placeholder ? null : record.id,
      title: record.title,
      contentPreview: previewContent(record.content),
      scope: record.scope,
    };
  }

  private keyedValue(records: MemoryRecord[], scope: MemoryScopeRef, factKey: string | null, at: number): MemoryImpactValue | null {
    if (factKey === null) return null;
    const keys = resolveSingleValue(records, scope, at);
    const ks = keys.get(factKey);
    if (!ks || (ks.status !== "value" && ks.status !== "inherit") || ks.valueId === null) return null;
    const record = records.find((entry) => entry.id === ks.valueId);
    if (!record) return null;
    return this.toImpactValue(record, record.id === NEW_PLACEHOLDER_ID);
  }

  private recordEffectiveStateFor(
    record: MemoryRecord,
    all: MemoryRecord[],
    at: number,
    byId: ReadonlyMap<string, MemoryRecord>,
  ): MemoryEffectiveState {
    const ownScope = scopeRefForRecord(record);
    if (classifyMemoryScope(ownScope) === "invalid") return "invalid";
    const result = effectiveVisible(all, ownScope, at);
    const state = result.states.get(record.id);
    if (state) return state.effectiveState;
    const chainIssue = findSupersedeChainIssue(record, byId);
    if (chainIssue) return "invalid";
    return deriveEffectiveState(record, at).state;
  }

  private previewCore(id: string | null, input: MemoryImpactInput, atInput?: number): PreviewCore {
    this.ensureIndexHealthy();
    const at = atInput ?? this.trustedNow();
    const all = this.loadAllRecords();
    const action = input.action;
    if (action === PREVIEW_INPUT_ACTION_CREATE && id !== null) {
      throw invalidCommand("创建预览的 id 必须为 null", "create_preview_requires_null_id");
    }
    if (action !== PREVIEW_INPUT_ACTION_CREATE && id === null) {
      throw invalidCommand("该动作的预览需要目标记忆 id", "preview_target_required");
    }
    const target = id !== null ? all.find((record) => record.id === id) ?? null : null;
    if (id !== null && !target) throw new RuntimeError("NOT_FOUND", "记忆不存在", { reasonCode: "memory_not_found" });

    const nextScope: MemoryScopeKind = target ? target.scope : input.scope ?? "workspace";
    const nextScenarioId: string | null = nextScope === "scenario" ? (target ? target.scenarioId : input.scenarioId ?? null) : null;
    let nextGeneration: string | null = null;
    if (nextScope === "scenario") {
      nextGeneration = target ? target.scenarioGeneration : this.resolveGeneration(nextScenarioId);
    }
    const nextFactKey: string | null = input.factKey !== undefined ? input.factKey : target?.factKey ?? null;
    const nextKind: MemoryKind = input.kind ?? target?.kind ?? "general";
    const nextExpiresAt: number | null = input.expiresAt !== undefined ? input.expiresAt : target?.expiresAt ?? null;

    const relScope: MemoryScopeRef | null =
      nextScope === "workspace"
        ? workspaceScopeFor(this.workspaceId)
        : nextScenarioId !== null && nextGeneration !== null
          ? scenarioScopeFor(this.workspaceId, nextScenarioId, nextGeneration)
          : null;

    let currentValue: MemoryImpactValue | null = relScope ? this.keyedValue(all, relScope, nextFactKey, at) : null;
    if (!currentValue && target && nextFactKey === target.factKey && relScope && classifyMemoryScope(relScope) !== "invalid") {
      const inScope =
        target.scope === "workspace"
          ? classifyMemoryScope(relScope) === "workspace"
          : target.scenarioId === relScope.scenarioId && target.scenarioGeneration === relScope.scenarioGeneration;
      const byId = new Map(all.map((record) => [record.id, record] as const));
      const chainIssue = findSupersedeChainIssue(target, byId);
      if (inScope && !chainIssue && deriveEffectiveState(target, at).state === "active") {
        currentValue = this.toImpactValue(target, false);
      }
    }

    const after: MemoryRecord[] = all.filter((record) => !target || record.id !== target.id).map((record) => ({ ...record }));
    const placeholderBase = target ?? {
      memorySchema: MEMORY_SCHEMA_VERSION,
      id: NEW_PLACEHOLDER_ID,
      workspaceId: this.workspaceId,
      scope: nextScope,
      scenarioId: nextScenarioId,
      scenarioGeneration: nextGeneration,
      revision: 1,
      title: "新记忆",
      tags: [] as string[],
      source: "user" as MemorySource,
      sourceSessionId: null,
      kind: nextKind,
      factKey: nextFactKey,
      state: "active" as const,
      createdAt: at,
      updatedAt: at,
      expiresAt: nextExpiresAt,
      confirmedAt: nextKind === "profile" ? at : null,
      supersedes: null,
      content: "（新记忆）",
    };
    switch (action) {
      case "create": {
        after.push({
          ...placeholderBase,
          memorySchema: MEMORY_SCHEMA_VERSION,
          id: NEW_PLACEHOLDER_ID,
          workspaceId: this.workspaceId,
          scope: nextScope,
          scenarioId: nextScenarioId,
          scenarioGeneration: nextGeneration,
          revision: 1,
          title: "新记忆",
          tags: [],
          source: "user",
          sourceSessionId: null,
          kind: nextKind,
          factKey: nextFactKey,
          state: "active",
          createdAt: at,
          updatedAt: at,
          expiresAt: nextExpiresAt,
          confirmedAt: nextKind === "profile" ? at : null,
          supersedes: null,
          content: "（新记忆）",
        });
        break;
      }
      case "edit":
        after.push({ ...target!, expiresAt: nextExpiresAt, kind: nextKind });
        break;
      case "govern":
        after.push({
          ...target!,
          kind: nextKind,
          factKey: nextFactKey,
          confirmedAt: nextKind === "profile" ? (target!.confirmedAt ?? at) : target!.confirmedAt,
        });
        break;
      case "pause":
        after.push({ ...target!, state: "paused" });
        break;
      case "resume":
        after.push({ ...target!, state: "active" });
        break;
      case "renew":
        after.push({ ...target!, expiresAt: nextExpiresAt, confirmedAt: at });
        break;
      case "replace":
        after.push({
          ...target!,
          id: NEW_PLACEHOLDER_ID,
          revision: 1,
          createdAt: at,
          updatedAt: at,
          expiresAt: nextExpiresAt,
          kind: nextKind,
          confirmedAt: nextKind === "profile" ? at : null,
          supersedes: target!.id,
          state: "active",
          content: target!.content,
        });
        break;
      case "inherit":
      case "remove":
      default:
        break;
    }

    let resultValue: MemoryImpactValue | null = relScope ? this.keyedValue(after, relScope, nextFactKey, at) : null;
    if (!resultValue && nextFactKey === null && relScope) {
      const simulatedId = action === "create" || action === "replace" ? NEW_PLACEHOLDER_ID : target?.id ?? null;
      const simulated = simulatedId !== null ? after.find((record) => record.id === simulatedId) : undefined;
      if (simulated) {
        const byId = new Map(after.map((record) => [record.id, record] as const));
        const chainIssue = findSupersedeChainIssue(simulated, byId);
        if (!chainIssue && deriveEffectiveState(simulated, at).state === "active") {
          const inScope =
            simulated.scope === "workspace"
              ? classifyMemoryScope(relScope) === "workspace"
              : simulated.scenarioId === relScope.scenarioId && simulated.scenarioGeneration === relScope.scenarioGeneration;
          if (inScope) resultValue = this.toImpactValue(simulated, simulated.id === NEW_PLACEHOLDER_ID);
        }
      }
    }

    const inheritsGlobal =
      relScope !== null &&
      classifyMemoryScope(relScope) === "scenario" &&
      resultValue !== null &&
      resultValue.scope === "workspace";
    const revealsGlobal =
      resultValue !== null && resultValue.scope === "workspace" && (currentValue === null || currentValue.scope !== "workspace");

    const byId = new Map(all.map((record) => [record.id, record] as const));
    const affectedMap = new Map<string, MemoryImpactAffected>();
    const addAffected = (record: MemoryRecord, role: MemoryImpactAffected["role"]): void => {
      if (affectedMap.has(record.id)) return;
      affectedMap.set(record.id, {
        id: record.id,
        title: record.title,
        scope: record.scope,
        scenarioId: record.scenarioId,
        state: record.state,
        effectiveState: this.recordEffectiveStateFor(record, all, at, byId),
        role,
      });
    };
    if (target) addAffected(target, "target");
    if (nextFactKey !== null) {
      const related = all
        .filter((record) => record.id !== target?.id && record.factKey === nextFactKey)
        .sort((a, b) => recordTieBreak(a, b));
      for (const record of related) {
        let role: MemoryImpactAffected["role"] | null = null;
        if (record.scope === nextScope && record.scenarioId === nextScenarioId && record.scenarioGeneration === nextGeneration) {
          role = "same_key";
        } else if (record.scope === "workspace" && nextScope === "scenario") {
          role = "global_same_key";
        } else if (record.scope === "scenario" && nextScope === "workspace") {
          role = "override";
        } else if (
          record.scope === "scenario" &&
          nextScope === "scenario" &&
          record.scenarioId === nextScenarioId &&
          record.scenarioGeneration === nextGeneration
        ) {
          role = "same_key";
        }
        if (role) addAffected(record, role);
      }
    }
    const affected = [...affectedMap.values()];
    const dependentExperiences = target ? this.lookupDependents(target) : [];
    const requiresConfirmation = action === "replace" || action === "inherit" || action === "remove";
    const impactDigest = sha256Hex(
      canonicalJson({
        action,
        targetId: id,
        nextScope,
        nextScenarioId,
        nextGeneration,
        nextFactKey,
        nextExpiresAt,
        nextKind,
        affected: affected.map((entry) => entry.id),
        currentValue: currentValue?.memoryId ?? null,
        resultValue: resultValue?.memoryId ?? null,
        inheritsGlobal,
        revealsGlobal,
      }),
    );
    return {
      scenarioGeneration: nextGeneration,
      affected,
      currentValue,
      resultValue,
      inheritsGlobal,
      revealsGlobal,
      dependentExperiences,
      requiresConfirmation,
      impactDigest,
    };
  }

  previewImpact(id: string | null, input: MemoryImpactInput, actor: { id: string }): MemoryImpactPreview {
    const parsed = MemoryImpactInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const at = this.trustedNow();
    const core = this.previewCore(id, value, at);
    const previewRef = `mprev_${crypto.randomBytes(12).toString("hex")}`;
    const expiresAt = at + PREVIEW_TTL_MS;
    this.previews.set(previewRef, {
      previewRef,
      actorId: actor.id,
      action: value.action,
      targetId: id,
      scenarioGeneration: core.scenarioGeneration,
      input: value,
      impactDigest: core.impactDigest,
      expiresAt,
    });
    return {
      previewRef,
      action: value.action,
      targetId: id,
      scenarioGeneration: core.scenarioGeneration,
      affected: core.affected,
      currentValue: core.currentValue,
      resultValue: core.resultValue,
      inheritsGlobal: core.inheritsGlobal,
      revealsGlobal: core.revealsGlobal,
      dependentExperiences: core.dependentExperiences,
      requiresConfirmation: core.requiresConfirmation,
      expiresAt,
    };
  }

  private consumePreview(
    previewRef: string | undefined,
    binding: { actorId: string; action: MemoryAdminAction; targetId: string | null; scenarioGeneration?: string | null },
  ): void {
    const invalid = (reasonCode: string, message: string): RuntimeError =>
      new RuntimeError("CONFLICT", message, { reasonCode, nextAction: "preview_again" });
    if (!previewRef) throw invalid("preview_required", "该操作需要先预览影响并提供 impactRef");
    const entry = this.previews.get(previewRef);
    if (!entry) throw invalid("preview_invalid", "预览无效或已使用，请重新预览");
    const at = this.trustedNow();
    if (at > entry.expiresAt) {
      this.previews.delete(previewRef);
      throw invalid("preview_expired", "预览已过期，请重新预览");
    }
    if (entry.actorId !== binding.actorId || entry.action !== binding.action || entry.targetId !== binding.targetId) {
      throw invalid("preview_invalid", "预览与当前操作不匹配，请重新预览");
    }
    if (binding.scenarioGeneration !== undefined && binding.scenarioGeneration !== entry.scenarioGeneration) {
      throw invalid("preview_invalid", "预览的场景代次与当前操作不匹配，请重新预览");
    }
    let freshDigest: string;
    try {
      freshDigest = this.previewCore(entry.targetId, entry.input, at).impactDigest;
    } catch {
      this.previews.delete(previewRef);
      throw invalid("preview_invalid", "预览所依据的状态已变化，请重新预览");
    }
    if (freshDigest !== entry.impactDigest) {
      this.previews.delete(previewRef);
      throw invalid("preview_invalid", "预览所依据的状态已变化，请重新预览");
    }
    this.previews.delete(previewRef);
  }

  // -------------------------------------------------------------------------
  // Admin command helpers
  // -------------------------------------------------------------------------

  private requireRecord(id: string): MemoryRecord {
    if (!MemoryIdSchema.safeParse(id).success) {
      throw new RuntimeError("NOT_FOUND", "记忆不存在", { reasonCode: "memory_not_found" });
    }
    const disk = this.readDiskRecord(id);
    if (disk.kind === "missing") throw new RuntimeError("NOT_FOUND", "记忆不存在", { reasonCode: "memory_not_found" });
    if (disk.kind === "unreadable") {
      throw new RuntimeError("UNAVAILABLE", "记忆文件暂时无法读取", {
        reasonCode: "memory_unreadable",
        nextAction: "retry",
        retryable: true,
      });
    }
    if (disk.kind === "invalid") {
      throw new RuntimeError("CONFLICT", "记忆文件无法解析，需先修复", {
        reasonCode: "record_invalid",
        nextAction: "rebuild_index",
      });
    }
    return disk.record;
  }

  private assertExpected(record: MemoryRecord, expectedRevision: number, expectedDigest: string): void {
    const digest = memoryRecordDigest(record);
    if (record.revision !== expectedRevision || digest !== expectedDigest) {
      throw new RuntimeError("CONFLICT", "记忆已被修改，请重新加载后再试", {
        reasonCode: "revision_conflict",
        nextAction: "reload",
        currentRevision: record.revision,
      });
    }
  }

  private nextId(knownIds: ReadonlySet<string>): string {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = this.idFactory ? this.idFactory() : `mem_${crypto.randomBytes(6).toString("hex")}`;
      if (
        typeof candidate === "string" &&
        MEMORY_ID_PATTERN.test(candidate) &&
        !knownIds.has(candidate) &&
        !this.tombstoneIds.has(candidate) &&
        !existsSync(this.recordPath(candidate))
      ) {
        return candidate;
      }
    }
    throw new RuntimeError("INTERNAL", "无法生成唯一记忆 ID", { reasonCode: "id_generation_failed" });
  }

  private validateRecord(record: MemoryRecord): MemoryRecord {
    const parsed = MemoryRecordSchema.safeParse(record);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_record");
    return parsed.data;
  }

  private assertExpiry(expiresAt: number | null, at: number): void {
    if (expiresAt !== null && expiresAt <= at) {
      throw new RuntimeError("INVALID_COMMAND", "到期时间必须晚于当前时间", {
        reasonCode: "expires_in_past",
        nextAction: "choose_future_expiry",
      });
    }
  }

  private visibleItemForKey(scope: MemoryScopeRef, factKey: string | null): MemoryEffectiveItem | null {
    if (factKey === null) return null;
    let view: MemoryEffectiveView;
    try {
      view = this.effectiveView(
        classifyMemoryScope(scope) === "scenario" ? scope.scenarioId : null,
        classifyMemoryScope(scope) === "scenario" ? scope.scenarioGeneration : null,
      );
    } catch {
      return null;
    }
    return view.items.find((item) => item.factKey === factKey) ?? null;
  }

  private receiptScopeFields(record: MemoryRecord): Pick<MemoryReceipt["result"], "scope" | "scenarioId" | "scenarioGeneration" | "factKey"> {
    return {
      scope: record.scope,
      scenarioId: record.scenarioId,
      scenarioGeneration: record.scenarioGeneration,
      factKey: record.factKey,
    };
  }

  private changeFields(record: MemoryRecord): Pick<MemoryChange, "scope" | "scenarioId" | "scenarioGeneration" | "factKey"> {
    return {
      scope: record.scope,
      scenarioId: record.scenarioId,
      scenarioGeneration: record.scenarioGeneration,
      factKey: record.factKey,
    };
  }

  // -------------------------------------------------------------------------
  // Admin commands
  // -------------------------------------------------------------------------

  create(input: CreateMemoryInput, actor: { id: string }, options?: MemoryCreateOptions): MemoryAdminDetail {
    const parsed = CreateMemoryInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const source = options?.source ?? "user";
    if (source !== "user" && source !== "tool" && source !== "reflection") {
      throw invalidCommand("无效的来源", "invalid_source");
    }
    const opts = {
      scenarioGeneration: options?.scenarioGeneration ?? null,
      source,
      sourceSessionId: options?.sourceSessionId ?? null,
    };
    const payloadDigest = digestPayload({ action: "create", input: omitKeys(value, ["requestId"]), options: opts });
    return this.withLocks([this.writeLockKey()], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return this.detailOrThrowRemoved(replay.result.id);
      this.ensureIndexHealthy();
      const at = this.trustedNow();

      let scenarioId: string | null = null;
      let generation: string | null = null;
      if (value.scope === "scenario") {
        scenarioId = value.scenarioId ?? null;
        if (scenarioId === null) throw invalidCommand("场景作用域必须指定 scenarioId", "scenario_id_required");
        generation = opts.scenarioGeneration ?? this.resolveGeneration(scenarioId);
        if (generation === null || generation.length === 0) {
          throw new RuntimeError("INVALID_COMMAND", "场景作用域需要已解析的场景代次", {
            reasonCode: "scenario_generation_required",
            nextAction: "resolve_scope",
          });
        }
        if (!SCENARIO_ID_PATTERN.test(generation)) throw invalidCommand("无效的场景代次", "invalid_scenario_generation");
      }

      const kind: MemoryKind = value.kind ?? "general";
      if (kind === "profile" && value.confirmProfile !== true) {
        throw invalidCommand("画像必须明确标为 profile 且经确认", "profile_confirmation_required", "confirm_profile");
      }
      const expiresAt = value.expiresAt ?? null;
      this.assertExpiry(expiresAt, at);
      const factKey = value.factKey ?? null;
      const content = value.content.trim();
      if (!content) throw invalidCommand("记忆内容不能为空", "empty_content");

      const existing = this.loadAllRecords();
      const scopeRef: MemoryScopeRef =
        value.scope === "scenario"
          ? scenarioScopeFor(this.workspaceId, scenarioId!, generation!)
          : workspaceScopeFor(this.workspaceId);
      if (factKey !== null) {
        this.assertNotInTransition("", scopeRef, factKey);
        const conflict = existing.find(
          (record) =>
            record.workspaceId === this.workspaceId &&
            record.scope === value.scope &&
            record.scenarioId === scenarioId &&
            record.scenarioGeneration === generation &&
            record.factKey === factKey &&
            record.state !== "superseded",
        );
        if (conflict) {
          throw new RuntimeError("CONFLICT", "该作用域已存在相同 factKey 的记忆", {
            reasonCode: "fact_key_conflict",
            nextAction: "replace",
            currentRevision: conflict.revision,
          });
        }
      }

      const known = new Set(existing.map((record) => record.id));
      const id = this.nextId(known);
      const title = value.title?.trim() || deriveMemoryTitle(content);
      const recordRaw: MemoryRecord = {
        memorySchema: MEMORY_SCHEMA_VERSION,
        id,
        workspaceId: this.workspaceId,
        scope: value.scope,
        scenarioId,
        scenarioGeneration: generation,
        revision: 1,
        title,
        tags: normalizeMemoryTags(value.tags),
        source,
        sourceSessionId: opts.sourceSessionId,
        kind,
        factKey,
        state: "active",
        createdAt: at,
        updatedAt: at,
        expiresAt,
        confirmedAt: kind === "profile" || value.confirmProfile === true ? at : null,
        supersedes: null,
        content,
      };
      const record = this.validateRecord(recordRaw);
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "create",
        resourceId: id,
        payloadDigest,
        result: { id, revision: 1, digest: memoryRecordDigest(record) },
        createdAt: at,
      };
      this.commitRecordWrite(record, receipt, {
        kind: "created",
        id,
        ...this.changeFields(record),
        at,
      });
      return this.getDetail(id);
    });
  }

  edit(id: string, input: MemoryEditInput, actor: { id: string }): MemoryAdminDetail {
    const parsed = MemoryEditInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "edit", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return this.detailOrThrowRemoved(replay.result.id);
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      if (value.impactRef) {
        this.consumePreview(value.impactRef, {
          actorId: actor.id,
          action: "edit",
          targetId: id,
          scenarioGeneration: current.scenarioGeneration,
        });
      }
      const content = value.content !== undefined ? value.content.trim() : current.content;
      if (!content) throw invalidCommand("记忆内容不能为空", "empty_content");
      const title = value.title !== undefined ? value.title.trim() : current.title;
      if (!title) throw invalidCommand("标题不能为空", "empty_title");
      const tags = value.tags !== undefined ? normalizeMemoryTags(value.tags) : current.tags;
      const expiresAt = value.expiresAt !== undefined ? value.expiresAt : current.expiresAt;
      if (value.expiresAt !== undefined) this.assertExpiry(value.expiresAt, at);
      const next = this.validateRecord({
        ...current,
        title,
        content,
        tags,
        expiresAt,
        revision: current.revision + 1,
        updatedAt: Math.max(at, current.updatedAt + 1),
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "edit",
        resourceId: id,
        payloadDigest,
        result: { id, revision: next.revision, digest: memoryRecordDigest(next) },
        createdAt: at,
      };
      this.commitRecordWrite(next, receipt, { kind: "edited", id, ...this.changeFields(next), at });
      return this.getDetail(id);
    });
  }

  govern(id: string, input: MemoryGovernInput, actor: { id: string }): MemoryAdminDetail {
    const parsed = MemoryGovernInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "govern", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return this.detailOrThrowRemoved(replay.result.id);
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      if (current.state === "superseded") {
        throw new RuntimeError("CONFLICT", "已替代的记忆不可再治理", {
          reasonCode: "superseded_immutable",
          nextAction: "reload",
          currentRevision: current.revision,
        });
      }
      if (value.impactRef) {
        this.consumePreview(value.impactRef, {
          actorId: actor.id,
          action: "govern",
          targetId: id,
          scenarioGeneration: current.scenarioGeneration,
        });
      }
      const nextKind: MemoryKind = value.kind ?? current.kind;
      const nextFactKey = value.factKey !== undefined ? value.factKey : current.factKey;
      let confirmedAt = current.confirmedAt;
      if (nextKind === "profile") {
        if (current.kind !== "profile" || current.confirmedAt === null) {
          if (value.confirmProfile !== true) {
            throw invalidCommand("画像必须明确确认", "profile_confirmation_required", "confirm_profile");
          }
          confirmedAt = at;
        } else if (value.confirmProfile === true) {
          confirmedAt = at;
        }
      }
      // Changing kind away from profile keeps confirmedAt.
      if (nextFactKey !== null && nextFactKey !== current.factKey) {
        const scopeRef: MemoryScopeRef =
          current.scope === "scenario"
            ? { workspaceId: this.workspaceId, scenarioId: current.scenarioId, scenarioGeneration: current.scenarioGeneration }
            : workspaceScopeFor(this.workspaceId);
        this.assertNotInTransition("", scopeRef, nextFactKey);
        const conflict = this.loadAllRecords().find(
          (record) =>
            record.id !== id &&
            record.workspaceId === this.workspaceId &&
            record.scope === current.scope &&
            record.scenarioId === current.scenarioId &&
            record.scenarioGeneration === current.scenarioGeneration &&
            record.factKey === nextFactKey &&
            record.state !== "superseded",
        );
        if (conflict) {
          throw new RuntimeError("CONFLICT", "目标键在该作用域已被其他有效记忆占用", {
            reasonCode: "fact_key_conflict",
            nextAction: "replace",
            currentRevision: conflict.revision,
          });
        }
      }
      const next = this.validateRecord({
        ...current,
        kind: nextKind,
        factKey: nextFactKey,
        confirmedAt,
        revision: current.revision + 1,
        updatedAt: Math.max(at, current.updatedAt + 1),
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "govern",
        resourceId: id,
        payloadDigest,
        result: { id, revision: next.revision, digest: memoryRecordDigest(next) },
        createdAt: at,
      };
      this.commitRecordWrite(next, receipt, {
        kind: "governed",
        id,
        ...this.changeFields(next),
        previousFactKey: current.factKey,
        at,
      });
      return this.getDetail(id);
    });
  }

  pause(id: string, input: MemoryPauseInput, actor: { id: string }): MemoryAdminDetail {
    const parsed = MemoryPauseInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "pause", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return this.detailOrThrowRemoved(replay.result.id);
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      if (value.impactRef) {
        this.consumePreview(value.impactRef, {
          actorId: actor.id,
          action: "pause",
          targetId: id,
          scenarioGeneration: current.scenarioGeneration,
        });
      }
      if (current.state === "superseded") {
        throw new RuntimeError("CONFLICT", "已替代的记忆不可停用", {
          reasonCode: "superseded_immutable",
          nextAction: "reload",
          currentRevision: current.revision,
        });
      }
      if (current.state === "paused") return this.getDetail(id);
      const next = this.validateRecord({
        ...current,
        state: "paused",
        revision: current.revision + 1,
        updatedAt: Math.max(at, current.updatedAt + 1),
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "pause",
        resourceId: id,
        payloadDigest,
        result: { id, revision: next.revision, digest: memoryRecordDigest(next) },
        createdAt: at,
      };
      this.commitRecordWrite(next, receipt, { kind: "paused", id, ...this.changeFields(next), at });
      return this.getDetail(id);
    });
  }

  resume(id: string, input: MemoryResumeInput, actor: { id: string }): MemoryAdminDetail {
    const parsed = MemoryResumeInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "resume", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return this.detailOrThrowRemoved(replay.result.id);
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      if (value.impactRef) {
        this.consumePreview(value.impactRef, {
          actorId: actor.id,
          action: "resume",
          targetId: id,
          scenarioGeneration: current.scenarioGeneration,
        });
      }
      if (current.state === "superseded") {
        throw new RuntimeError("CONFLICT", "已替代的记忆不可恢复", {
          reasonCode: "superseded_immutable",
          nextAction: "reload",
          currentRevision: current.revision,
        });
      }
      if (current.state !== "paused") {
        throw new RuntimeError("INVALID_STATE", "只有已停用的记忆可以恢复", {
          reasonCode: "invalid_state",
          nextAction: "reload",
          currentRevision: current.revision,
        });
      }
      if (current.expiresAt !== null && at >= current.expiresAt) {
        throw new RuntimeError("CONFLICT", "记忆已到期，需先续期并重新确认", {
          reasonCode: "expired",
          nextAction: "renew",
          currentRevision: current.revision,
        });
      }
      if (current.factKey !== null) {
        const conflict = this.loadAllRecords().find(
          (record) =>
            record.id !== id &&
            record.workspaceId === this.workspaceId &&
            record.scope === current.scope &&
            record.scenarioId === current.scenarioId &&
            record.scenarioGeneration === current.scenarioGeneration &&
            record.factKey === current.factKey &&
            (record.state === "active" || record.state === "disputed"),
        );
        if (conflict) {
          throw new RuntimeError("CONFLICT", "同作用域同键存在其他有效或争议记录，无法恢复", {
            reasonCode: "fact_key_conflict",
            nextAction: "replace",
            currentRevision: conflict.revision,
          });
        }
      }
      const next = this.validateRecord({
        ...current,
        state: "active",
        revision: current.revision + 1,
        updatedAt: Math.max(at, current.updatedAt + 1),
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "resume",
        resourceId: id,
        payloadDigest,
        result: { id, revision: next.revision, digest: memoryRecordDigest(next) },
        createdAt: at,
      };
      this.commitRecordWrite(next, receipt, { kind: "resumed", id, ...this.changeFields(next), at });
      return this.getDetail(id);
    });
  }

  renew(id: string, input: MemoryRenewInput, actor: { id: string }): MemoryAdminDetail {
    const parsed = MemoryRenewInputSchema.safeParse(input);
    if (!parsed.success) {
      throw invalidCommand("续期需要显式确认（confirm: true）", "renew_confirmation_required", "confirm");
    }
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "renew", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return this.detailOrThrowRemoved(replay.result.id);
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      if (value.impactRef) {
        this.consumePreview(value.impactRef, {
          actorId: actor.id,
          action: "renew",
          targetId: id,
          scenarioGeneration: current.scenarioGeneration,
        });
      }
      if (current.state === "superseded") {
        throw new RuntimeError("CONFLICT", "已替代的记忆不可续期", {
          reasonCode: "superseded_immutable",
          nextAction: "reload",
          currentRevision: current.revision,
        });
      }
      this.assertExpiry(value.expiresAt, at);
      const next = this.validateRecord({
        ...current,
        expiresAt: value.expiresAt,
        confirmedAt: at,
        revision: current.revision + 1,
        updatedAt: Math.max(at, current.updatedAt + 1),
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "renew",
        resourceId: id,
        payloadDigest,
        result: { id, revision: next.revision, digest: memoryRecordDigest(next) },
        createdAt: at,
      };
      this.commitRecordWrite(next, receipt, { kind: "renewed", id, ...this.changeFields(next), at });
      return this.getDetail(id);
    });
  }

  replace(id: string, input: MemoryReplaceInput, actor: { id: string }): MemoryReplaceResult {
    const parsed = MemoryReplaceInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "replace", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) {
        return { record: this.detailOrThrowRemoved(replay.result.id), supersededId: replay.result.supersededId ?? "" };
      }
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const target = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(target, value.expectedRevision, value.expectedDigest);
      if (target.state === "superseded") {
        throw new RuntimeError("CONFLICT", "已替代的记忆不可再次替代", {
          reasonCode: "superseded_immutable",
          nextAction: "reload",
          currentRevision: target.revision,
        });
      }
      const nextKind: MemoryKind = value.kind ?? target.kind;
      if (nextKind === "profile" && value.confirmProfile !== true && !(target.kind === "profile" && target.confirmedAt !== null)) {
        throw invalidCommand("画像必须明确确认", "profile_confirmation_required", "confirm_profile");
      }
      const expiresAt = value.expiresAt !== undefined ? value.expiresAt : target.expiresAt;
      this.assertExpiry(expiresAt, at);
      const content = value.content.trim();
      if (!content) throw invalidCommand("记忆内容不能为空", "empty_content");
      this.consumePreview(value.impactRef, {
        actorId: actor.id,
        action: "replace",
        targetId: id,
        scenarioGeneration: target.scenarioGeneration,
      });

      const existing = this.loadAllRecords();
      const newId = this.nextId(new Set(existing.map((record) => record.id)));
      const title = value.title?.trim() || deriveMemoryTitle(content);
      const tags = value.tags !== undefined ? normalizeMemoryTags(value.tags) : target.tags;
      const newRecord = this.validateRecord({
        memorySchema: MEMORY_SCHEMA_VERSION,
        id: newId,
        workspaceId: this.workspaceId,
        scope: target.scope,
        scenarioId: target.scenarioId,
        scenarioGeneration: target.scenarioGeneration,
        revision: 1,
        title,
        tags,
        source: "user",
        sourceSessionId: null,
        kind: nextKind,
        factKey: target.factKey,
        state: "active",
        createdAt: at,
        updatedAt: at,
        expiresAt,
        confirmedAt: nextKind === "profile" ? at : null,
        supersedes: target.id,
        content,
      });
      const oldAfter = this.validateRecord({
        ...target,
        state: "superseded",
        revision: target.revision + 1,
        updatedAt: Math.max(at, target.updatedAt + 1),
      });
      const opId = `op_${crypto.randomBytes(8).toString("hex")}`;
      const intent: ReplaceIntent = {
        opId,
        kind: "replace",
        workspaceId: this.workspaceId,
        targetId: target.id,
        newId,
        scope: target.scope,
        scenarioId: target.scenarioId,
        scenarioGeneration: target.scenarioGeneration,
        factKey: target.factKey,
        actorId: actor.id,
        createdAt: at,
        before: { targetDigest: memoryRecordDigest(target) },
        after: {
          newDigest: memoryRecordDigest(newRecord),
          targetDigest: memoryRecordDigest(oldAfter),
          targetRevision: oldAfter.revision,
          targetUpdatedAt: oldAfter.updatedAt,
        },
      };
      this.writeIntent(intent);
      // Write the new record first, then mark the old one superseded.
      this.writeRecordFile(newRecord, "replace_new");
      this.fireFault("replace_between_records", { targetId: target.id, newId, opId });
      this.writeRecordFile(oldAfter, "replace_old");

      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "replace",
        resourceId: newId,
        payloadDigest,
        result: {
          id: newId,
          revision: 1,
          digest: memoryRecordDigest(newRecord),
          supersededId: target.id,
        },
        createdAt: at,
      };
      this.writeReceipt(receipt);
      this.markIndexDirty("index_pending_repair");
      try {
        this.fireFault("after_file_replace_before_index", { targetId: target.id, newId, opId });
        this.upsertIndexRow(newRecord);
        this.upsertIndexRow(oldAfter);
      } catch {
        this.markIndexDirty("index_pending_repair");
        throw new RuntimeError("UNAVAILABLE", "已保存，索引待修复", {
          reasonCode: "index_pending_repair",
          nextAction: "rebuild_index",
          retryable: true,
        });
      }
      this.clearIndexDirty();
      this.removeIntent(opId);
      this.emitChange({ kind: "replaced", id: newId, previousId: target.id, ...this.changeFields(newRecord), at });
      return { record: this.getDetail(newId), supersededId: target.id };
    });
  }

  inherit(id: string, input: MemoryInheritInput, actor: { id: string }): MemoryInheritResult {
    const parsed = MemoryInheritInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "inherit", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    return this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) {
        const scope: MemoryScopeRef =
          replay.result.scope === "scenario" && replay.result.scenarioId && replay.result.scenarioGeneration
            ? scenarioScopeFor(this.workspaceId, replay.result.scenarioId, replay.result.scenarioGeneration)
            : workspaceScopeFor(this.workspaceId);
        return {
          removedId: replay.result.removedId ?? replay.result.id,
          visibleAfter: this.visibleItemForKey(scope, replay.result.factKey ?? null),
        };
      }
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      if (current.scope !== "scenario" || current.scenarioId === null || current.scenarioGeneration === null) {
        throw invalidCommand("只有场景作用域的记忆可以恢复继承", "inherit_requires_scenario", "remove");
      }
      this.consumePreview(value.impactRef, {
        actorId: actor.id,
        action: "inherit",
        targetId: id,
        scenarioGeneration: current.scenarioGeneration,
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "inherit",
        resourceId: id,
        payloadDigest,
        result: {
          id,
          revision: current.revision,
          digest: memoryRecordDigest(current),
          removedId: id,
          ...this.receiptScopeFields(current),
        },
        createdAt: at,
      };
      this.commitDelete(current, receipt, { kind: "inherited", id, ...this.changeFields(current), at });
      const scope = scenarioScopeFor(this.workspaceId, current.scenarioId, current.scenarioGeneration);
      return { removedId: id, visibleAfter: this.visibleItemForKey(scope, current.factKey) };
    });
  }

  remove(id: string, input: MemoryRemoveInput, actor: { id: string }): void {
    const parsed = MemoryRemoveInputSchema.safeParse(input);
    if (!parsed.success) throw invalidCommand(zodMessage(parsed.error), "invalid_input");
    const value = parsed.data;
    const payloadDigest = digestPayload({ action: "remove", targetId: id, input: omitKeys(value, ["requestId", "impactRef"]) });
    this.withLocks([this.writeLockKey(), this.recordLockKey(id)], () => {
      const replay = this.checkReceipt(value.requestId, payloadDigest);
      if (replay) return;
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const current = this.requireRecord(id);
      this.assertNotInTransition(id);
      this.assertExpected(current, value.expectedRevision, value.expectedDigest);
      this.consumePreview(value.impactRef, {
        actorId: actor.id,
        action: "remove",
        targetId: id,
        scenarioGeneration: current.scenarioGeneration,
      });
      const receipt: MemoryReceipt = {
        requestId: value.requestId,
        actorId: actor.id,
        action: "remove",
        resourceId: id,
        payloadDigest,
        result: {
          id,
          revision: current.revision,
          digest: memoryRecordDigest(current),
          ...this.receiptScopeFields(current),
        },
        createdAt: at,
      };
      this.commitDelete(current, receipt, { kind: "removed", id, ...this.changeFields(current), at });
    });
  }

  // -------------------------------------------------------------------------
  // Runtime write paths (tool / reflection)
  // -------------------------------------------------------------------------

  private classifyExistingContent(
    records: readonly MemoryRecord[],
    scope: MemoryScopeRef,
    content: string,
    at: number,
  ): MemoryWriteResult | null {
    const normalized = normalizeMemoryContent(content);
    const scopeClass = classifyMemoryScope(scope);
    const sameOwnership = records.filter((record) => {
      if (record.workspaceId !== this.workspaceId) return false;
      if (normalizeMemoryContent(record.content) !== normalized) return false;
      if (scopeClass === "workspace") return record.scope === "workspace";
      return (
        record.scope === "scenario" &&
        record.scenarioId === scope.scenarioId &&
        record.scenarioGeneration === scope.scenarioGeneration
      );
    });
    if (sameOwnership.length === 0) return null;
    const byId = new Map(records.map((record) => [record.id, record] as const));
    const active = sameOwnership
      .filter((record) => findSupersedeChainIssue(record, byId) === null && deriveEffectiveState(record, at).state === "active")
      .sort((a, b) => recordTieBreak(a, b));
    if (active.length > 0) {
      return { outcome: "duplicate", record: active[0], note: "已存在相同内容的记忆。" };
    }
    return { outcome: "blocked", record: null, note: MEMORY_WRITE_BLOCKED_NOTE };
  }

  writeFromTool(scope: MemoryScopeRef, input: MemoryWriteToolInput): MemoryWriteResult {
    if (!this.scopeUsable(scope)) {
      return { outcome: "blocked", record: null, note: "当前会话作用域无效，未写入记忆。" };
    }
    const content = (input.content ?? "").trim();
    if (!content) throw invalidCommand("记忆内容不能为空", "empty_content");
    if (content.length > MEMORY_CONTENT_MAX) throw invalidCommand("记忆内容过长", "content_too_long");
    const title = input.title?.trim() || deriveMemoryTitle(content);
    if (title.length > MEMORY_TITLE_MAX) throw invalidCommand("记忆标题过长", "title_too_long");
    const tags = normalizeMemoryTags(input.tags);
    return this.withLocks([this.writeLockKey()], () => {
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const contentDigest = memoryContentDigest(content);
      if (this.isContentTombstoned(scope, contentDigest)) {
        return { outcome: "blocked", record: null, note: MEMORY_WRITE_BLOCKED_NOTE };
      }
      const records = this.loadVerifiedRecords(scope);
      const existing = this.classifyExistingContent(records, scope, content, at);
      if (existing) return existing;
      const all = this.loadAllRecords();
      const id = this.nextId(new Set(all.map((record) => record.id)));
      const scopeClass = classifyMemoryScope(scope);
      const record = this.validateRecord({
        memorySchema: MEMORY_SCHEMA_VERSION,
        id,
        workspaceId: this.workspaceId,
        scope: scopeClass === "scenario" ? "scenario" : "workspace",
        scenarioId: scopeClass === "scenario" ? scope.scenarioId : null,
        scenarioGeneration: scopeClass === "scenario" ? scope.scenarioGeneration : null,
        revision: 1,
        title,
        tags,
        source: "tool",
        sourceSessionId: input.sourceSessionId ?? null,
        kind: "general",
        factKey: null,
        state: "active",
        createdAt: at,
        updatedAt: at,
        expiresAt: null,
        confirmedAt: null,
        supersedes: null,
        content,
      });
      this.commitRecordWrite(record, null, { kind: "created", id, ...this.changeFields(record), at });
      return { outcome: "created", record };
    });
  }

  writeFromReflection(scope: MemoryScopeRef, input: MemoryWriteReflectionInput): MemoryReflectionWriteResult {
    if (!this.scopeUsable(scope)) {
      return { outcome: "blocked", record: null, note: "当前会话作用域无效，未写入记忆。" };
    }
    const content = (input.content ?? "").trim();
    if (!content) return { outcome: "blocked", record: null, note: "记忆内容不能为空，未写入记忆。" };
    if (content.length > MEMORY_CONTENT_MAX) return { outcome: "blocked", record: null, note: "记忆内容过长，未写入记忆。" };
    const checkVerify = (): boolean => {
      if (!input.verify) return true;
      try {
        return input.verify() !== false;
      } catch {
        return false;
      }
    };
    if (!checkVerify()) return { outcome: "stale", record: null, note: "反思来源已失效，未写入。" };
    const title = deriveMemoryTitle(content);
    return this.withLocks([this.writeLockKey()], () => {
      this.ensureIndexHealthy();
      const at = this.trustedNow();
      const contentDigest = memoryContentDigest(content);
      if (this.isContentTombstoned(scope, contentDigest)) {
        return { outcome: "stale", record: null, note: "内容已被删除，迟到的反思不再写回。" };
      }
      if (!checkVerify()) return { outcome: "stale", record: null, note: "反思来源已失效，未写入。" };
      const records = this.loadVerifiedRecords(scope);
      const existing = this.classifyExistingContent(records, scope, content, at);
      if (existing) return existing;
      const all = this.loadAllRecords();
      const id = this.nextId(new Set(all.map((record) => record.id)));
      const scopeClass = classifyMemoryScope(scope);
      const record = this.validateRecord({
        memorySchema: MEMORY_SCHEMA_VERSION,
        id,
        workspaceId: this.workspaceId,
        scope: scopeClass === "scenario" ? "scenario" : "workspace",
        scenarioId: scopeClass === "scenario" ? scope.scenarioId : null,
        scenarioGeneration: scopeClass === "scenario" ? scope.scenarioGeneration : null,
        revision: 1,
        title,
        tags: [],
        source: "reflection",
        sourceSessionId: input.sourceSessionId ?? null,
        kind: "general",
        factKey: null,
        state: "active",
        createdAt: at,
        updatedAt: at,
        expiresAt: null,
        confirmedAt: null,
        supersedes: null,
        content,
      });
      this.commitRecordWrite(record, null, { kind: "created", id, ...this.changeFields(record), at });
      return { outcome: "created", record };
    });
  }

  findByContent(scope: MemoryScopeRef, content: string): MemoryRecord | null {
    if (!this.scopeUsable(scope)) return null;
    const normalized = normalizeMemoryContent(content);
    if (!normalized) return null;
    const records = this.loadVerifiedRecords(scope);
    const at = this.trustedNow();
    const scopeClass = classifyMemoryScope(scope);
    const matches = records.filter((record) => {
      if (record.workspaceId !== this.workspaceId) return false;
      if (normalizeMemoryContent(record.content) !== normalized) return false;
      if (scopeClass === "workspace") return record.scope === "workspace";
      return (
        record.scope === "scenario" &&
        record.scenarioId === scope.scenarioId &&
        record.scenarioGeneration === scope.scenarioGeneration
      );
    });
    if (matches.length === 0) return null;
    const byId = new Map(records.map((record) => [record.id, record] as const));
    const active = matches
      .filter((record) => findSupersedeChainIssue(record, byId) === null && deriveEffectiveState(record, at).state === "active")
      .sort((a, b) => recordTieBreak(a, b));
    if (active.length > 0) return active[0];
    return [...matches].sort((a, b) => recordTieBreak(a, b))[0] ?? null;
  }
}
