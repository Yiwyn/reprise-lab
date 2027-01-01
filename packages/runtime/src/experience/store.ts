// ---------------------------------------------------------------------------
// M8.2 E01 — experience store.
//
// Layout (per workspace, under $AGENT_HOME/m8/<workspaceId>/experience/):
//   cards/<experienceId>/versions/<versionId>.json        immutable ExperienceVersion
//   manifests/<scenarioGeneration>.json                   authoritative pointers + review state
//   receipts/<requestIdHash>.json                         command receipts (content-free)
//   receipts/calibrations/<calibrationRef>.json           calibration results
//   receipts/experiments/<experimentId>.json              frozen experiment binding
//   receipts/purges/<requestIdHash>.json                  purge intents (resumable)
//   events/<scenarioGeneration>.jsonl                     DecisionEvent audit (minimal)
//   revocations/<scenarioGeneration>.json                 durable revocation list
//   dependency-invalidations/<scenarioGeneration>.json    durable invalidation list + epoch
//   extractions/<hash>.json                               content-free draft extraction records
//   tombstones/<experienceId>.json                        content-free purge tombstones
//
// Rules:
//  - Version files are immutable. A version is written (temp + fsync + rename)
//    BEFORE any manifest references it. Orphan version files are isolated and
//    never auto-activated: active pointers/state only come from the manifest.
//  - The manifest is replaced with a single atomic rename (temp + fsync + rename
//    + directory fsync). Pending events and pending receipts travel inside the
//    manifest swap; if appending events fails after the swap they are replayed
//    idempotently (dedupe by eventId) on next open/restart.
//  - Locking is an in-process serialized queue keyed by
//    workspace -> scenarioGeneration -> methodKey. Never wait on models or
//    experiments inside a lock.
//  - Active pointers and review state come ONLY from the manifest; never from
//    file names or mtimes.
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
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  DecisionEventSchema,
  EXPERIENCE_ID_PATTERN,
  ExperienceFamilySchema,
  ExperienceVersionSchema,
  MethodKeySchema,
  ReviewSchema,
  VERSION_ID_PATTERN,
  type CalibrationResult,
  type DecisionEvent,
  type ExperienceFamily,
  type ExperienceVersion,
  type ExperienceVersionState,
  type Review,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";

export const EXPERIENCE_MANIFEST_SCHEMA_VERSION = 1 as const;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * Digest over the immutable content fields of an ExperienceVersion:
 *   sha256(canonicalJson({experienceId, parentVersionId, schemaVersion, body,
 *     matchSpec, evidenceRefs, dependencyRefs, expiresAt, author, createdAt}))
 * Approval state, counters, review refs and the digest field itself never enter it.
 */
export function computeVersionDigest(
  version: Omit<ExperienceVersion, "digest"> | ExperienceVersion,
): string {
  return sha256Hex(
    canonicalJson({
      experienceId: version.experienceId,
      parentVersionId: version.parentVersionId,
      schemaVersion: version.schemaVersion,
      body: version.body,
      matchSpec: version.matchSpec,
      evidenceRefs: version.evidenceRefs,
      dependencyRefs: version.dependencyRefs,
      expiresAt: version.expiresAt,
      author: version.author,
      createdAt: version.createdAt,
    }),
  );
}

// ---------------------------------------------------------------------------
// Persisted shapes
// ---------------------------------------------------------------------------

export interface VersionMeta {
  /** Manually paused by an admin (resume allowed only when true). */
  manualPause?: boolean;
  /** Answer-leak review result recorded at draft creation / revise time. */
  answerLeak?: { ok: boolean; reasonCodes: string[] };
  /** Reason code recorded when a version became stale. */
  staleReason?: string;
  /** Failed experiment binding kept after testing -> eligible. */
  failedExperiment?: { experimentId: string; receiptId: string; at: number };
  /** Free-text rejection reason (bounded, content-free). */
  rejectedReason?: string;
  /** Free-text approval reason (bounded, content-free). */
  approvalReason?: string;
  /** Pause reason (bounded, content-free). */
  pauseReason?: string;
  /** Receipt ids invalidated because the version was revoked while testing. */
  invalidatedReceipts?: string[];
}

export interface ManifestExperience {
  id: string;
  family: ExperienceFamily;
  methodKey: string;
  /** Aggregate concurrency revision (monotonic, starts at 1). */
  revision: number;
  activeVersionId: string | null;
  workingVersionId: string | null;
  createdAt: number;
  updatedAt: number;
  meta: Record<string, VersionMeta>;
  versions: Record<string, Review>;
}

export interface CommandReceipt {
  schemaVersion: 1;
  requestId: string;
  command: string;
  payloadDigest: string;
  workspaceId: string;
  scenarioId: string | null;
  scenarioGeneration: string;
  experienceId: string | null;
  result: unknown;
  eventIds: string[];
  createdAt: number;
}

export interface ScenarioManifest {
  schemaVersion: 1;
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  /** Manifest-level concurrency revision, bumped on every committed command. */
  revision: number;
  /** Incremented on every revoke; used to invalidate caches/approvals. */
  revokeEpoch: number;
  updatedAt: number;
  experiences: Record<string, ManifestExperience>;
  /** Events committed with the last manifest swap but not yet appended to the jsonl. */
  pendingEvents?: DecisionEvent[];
  /** Receipts committed with the manifest swap but not yet written to receipts/. */
  pendingReceipts?: Record<string, CommandReceipt>;
  /** Test-only injection point markers are never persisted. */
}

export interface ExperimentBinding {
  schemaVersion: 1;
  experimentId: string;
  experienceId: string;
  versionId: string;
  digest: string;
  state: "in_flight" | "completed" | "invalid";
  receiptId: string | null;
  passed: boolean | null;
  startedAt: number;
  finishedAt: number | null;
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  note?: string;
}

export interface RevocationEntry {
  experienceId: string;
  versionId: string;
  reason: string;
  at: number;
  requestId: string;
}

export interface RevocationList {
  schemaVersion: 1;
  workspaceId: string;
  scenarioGeneration: string;
  updatedAt: number;
  entries: RevocationEntry[];
}

export type InvalidationKind = "source" | "resource" | "fact" | "scenario_generation" | "grant" | "capability";

export interface InvalidationEntry {
  kind: InvalidationKind;
  key: string;
  reason: string;
  generation?: string;
  at: number;
  requestId: string;
}

export interface InvalidationList {
  schemaVersion: 1;
  workspaceId: string;
  scenarioGeneration: string;
  invalidationEpoch: number;
  updatedAt: number;
  entries: InvalidationEntry[];
}

export interface ExtractionRecord {
  schemaVersion: 1;
  key: string;
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  originReleaseId: string | null;
  sourceRevision: string | null;
  methodKey: string;
  extractorVersion: string;
  experienceId: string;
  versionId: string;
  digest: string;
  mergeSuggested: boolean;
  createdAt: number;
}

export interface PurgeIntentRecord {
  schemaVersion: 1;
  requestId: string;
  experienceId: string;
  workspaceId: string;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  methodKey?: string;
  targets: string[];
  revoked: boolean;
  startedAt: number;
  status: "in_progress" | "complete";
  completedAt: number | null;
  result: unknown;
}

export interface ExperienceTombstone {
  schemaVersion: 1;
  experienceId: string;
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  methodKey: string;
  purgedVersionIds: string[];
  /** Evidence refs to independent release records (never removed by purge). */
  retainedReleases: string[];
  purgedAt: number;
}

export interface ExperienceStoreHooks {
  beforeManifestRename?: (manifest: ScenarioManifest) => void;
  afterManifestRename?: (manifest: ScenarioManifest) => void;
  beforeEventAppend?: (event: DecisionEvent) => void;
  beforeVersionWrite?: (version: ExperienceVersion) => void;
}

export interface ExperienceStoreOptions {
  agentHome: string;
  workspaceId: string;
  now?: () => number;
  /** Synthetic namespace flag (receipts may be synthetic-only). */
  isolationMode?: boolean;
  hooks?: ExperienceStoreHooks;
}

function assertSafeId(value: string, label: string, pattern: RegExp = SAFE_ID): void {
  if (!pattern.test(value)) throw new RuntimeError("INVALID_COMMAND", `${label} 无效：${value}`);
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Directory fsync is best-effort on platforms that refuse it (e.g. macOS EINVAL).
  }
}

function atomicWriteFile(file: string, data: string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  fsyncDir(dir);
}

function readJsonFile(file: string): unknown | undefined {
  if (!existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new RuntimeError("INVALID_STATE", "经验存储文件不可读", { reasonCode: "store_unreadable" });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RuntimeError("INVALID_STATE", "经验存储文件损坏", { reasonCode: "store_corrupt" });
  }
}

// ---------------------------------------------------------------------------
// ExperienceStore
// ---------------------------------------------------------------------------

export class ExperienceStore {
  readonly agentHome: string;
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly experienceRoot: string;
  readonly cardsDir: string;
  readonly manifestsDir: string;
  readonly receiptsDir: string;
  readonly calibrationsDir: string;
  readonly experimentsDir: string;
  readonly purgesDir: string;
  readonly eventsDir: string;
  readonly revocationsDir: string;
  readonly invalidationsDir: string;
  readonly extractionsDir: string;
  readonly tombstonesDir: string;
  readonly isolationMode: boolean;
  readonly now: () => number;
  readonly hooks: ExperienceStoreHooks;

  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: ExperienceStoreOptions) {
    this.agentHome = path.resolve(options.agentHome);
    this.workspaceId = options.workspaceId;
    this.workspaceRoot = path.join(this.agentHome, "m8", this.workspaceId);
    this.experienceRoot = path.join(this.workspaceRoot, "experience");
    this.cardsDir = path.join(this.experienceRoot, "cards");
    this.manifestsDir = path.join(this.experienceRoot, "manifests");
    this.receiptsDir = path.join(this.experienceRoot, "receipts");
    this.calibrationsDir = path.join(this.receiptsDir, "calibrations");
    this.experimentsDir = path.join(this.receiptsDir, "experiments");
    this.purgesDir = path.join(this.receiptsDir, "purges");
    this.eventsDir = path.join(this.experienceRoot, "events");
    this.revocationsDir = path.join(this.experienceRoot, "revocations");
    this.invalidationsDir = path.join(this.experienceRoot, "dependency-invalidations");
    this.extractionsDir = path.join(this.experienceRoot, "extractions");
    this.tombstonesDir = path.join(this.experienceRoot, "tombstones");
    this.isolationMode = options.isolationMode === true;
    this.now = options.now ?? (() => Date.now());
    this.hooks = options.hooks ?? {};
  }

  /** Create directories and replay any pending events/receipts left by an interrupted command. */
  init(): void {
    for (const dir of [
      this.experienceRoot,
      this.cardsDir,
      this.manifestsDir,
      this.receiptsDir,
      this.calibrationsDir,
      this.experimentsDir,
      this.purgesDir,
      this.eventsDir,
      this.revocationsDir,
      this.invalidationsDir,
      this.extractionsDir,
      this.tombstonesDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    this.replayPending();
  }

  // ------------------------------ locking --------------------------------

  /** Serialize work for one key (in-process queue). key = workspace:generation:methodKey. */
  async lock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.locks.set(key, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  /** Acquire several keys in sorted order (workspace -> generation -> methodKey ordering). */
  async lockMany<T>(keys: string[], fn: () => Promise<T> | T): Promise<T> {
    const ordered = [...new Set(keys)].sort();
    const run = (index: number): Promise<T> => {
      if (index >= ordered.length) return Promise.resolve().then(fn);
      return this.lock(ordered[index]!, () => run(index + 1));
    };
    return await run(0);
  }

  lockKey(scenarioGeneration: string, methodKey?: string): string {
    return `exp:${this.workspaceId}:${scenarioGeneration}:${methodKey ?? "*"}`;
  }

  // ------------------------------ manifests ------------------------------

  private manifestFile(generation: string): string {
    assertSafeId(generation, "scenarioGeneration");
    return path.join(this.manifestsDir, `${generation}.json`);
  }

  validateManifest(raw: unknown, generation: string): ScenarioManifest {
    if (!raw || typeof raw !== "object") {
      throw new RuntimeError("INVALID_STATE", "经验 manifest 损坏", { reasonCode: "manifest_corrupt" });
    }
    const m = raw as Partial<ScenarioManifest>;
    if (
      m.schemaVersion !== EXPERIENCE_MANIFEST_SCHEMA_VERSION ||
      m.workspaceId !== this.workspaceId ||
      m.scenarioGeneration !== generation ||
      typeof m.revision !== "number" ||
      !m.experiences ||
      typeof m.experiences !== "object"
    ) {
      throw new RuntimeError("INVALID_STATE", "经验 manifest 格式未知或损坏", { reasonCode: "manifest_corrupt" });
    }
    for (const exp of Object.values(m.experiences)) {
      if (!exp || typeof exp.id !== "string" || !exp.versions || typeof exp.versions !== "object") {
        throw new RuntimeError("INVALID_STATE", "经验 manifest 条目损坏", { reasonCode: "manifest_corrupt" });
      }
      for (const review of Object.values(exp.versions)) {
        const parsed = ReviewSchema.safeParse(review);
        if (!parsed.success) {
          throw new RuntimeError("INVALID_STATE", "经验 manifest 复核记录损坏", { reasonCode: "manifest_corrupt" });
        }
      }
    }
    return m as ScenarioManifest;
  }

  loadManifest(generation: string): ScenarioManifest | null {
    const file = this.manifestFile(generation);
    const raw = readJsonFile(file);
    if (raw === undefined) return null;
    const manifest = this.validateManifest(raw, generation);
    if ((manifest.pendingEvents?.length ?? 0) > 0 || (manifest.pendingReceipts && Object.keys(manifest.pendingReceipts).length > 0)) {
      // Replay idempotently on open; failures are retried on the next open.
      try {
        this.replayManifest(manifest);
      } catch {
        // keep pending markers for the next attempt
      }
    }
    return manifest;
  }

  listManifests(workspaceId?: string): ScenarioManifest[] {
    if (workspaceId !== undefined && workspaceId !== this.workspaceId) return [];
    if (!existsSync(this.manifestsDir)) return [];
    const out: ScenarioManifest[] = [];
    for (const name of readdirSync(this.manifestsDir).sort()) {
      if (!name.endsWith(".json")) continue;
      const generation = name.slice(0, -".json".length);
      try {
        const raw = readJsonFile(path.join(this.manifestsDir, name));
        if (raw === undefined) continue;
        out.push(this.validateManifest(raw, generation));
      } catch {
        // Corrupt manifests fail closed for their scope; skip them in listings.
      }
    }
    return out;
  }

  /** Convenience read: manifest experience by generation + id (null when absent). */
  getExperience(scenarioGeneration: string, experienceId: string): ManifestExperience | null {
    const manifest = this.loadManifest(scenarioGeneration);
    return manifest?.experiences[experienceId] ?? null;
  }

  /** Single atomic replacement (temp + fsync + rename + dir fsync). */
  commitManifest(manifest: ScenarioManifest): void {
    assertSafeId(manifest.scenarioGeneration, "scenarioGeneration");
    const file = this.manifestFile(manifest.scenarioGeneration);
    this.hooks.beforeManifestRename?.(manifest);
    atomicWriteFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
    this.hooks.afterManifestRename?.(manifest);
  }

  /**
   * Atomic manifest write that does not fire hooks and does not bump revision.
   * Used only to clear pendingEvents/pendingReceipts after a successful replay.
   */
  commitManifestClean(manifest: ScenarioManifest): void {
    assertSafeId(manifest.scenarioGeneration, "scenarioGeneration");
    atomicWriteFile(this.manifestFile(manifest.scenarioGeneration), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  /** Append committed-but-pending events/receipts; clears pending markers when all writes succeed. */
  private replayManifest(manifest: ScenarioManifest): void {
    let changed = false;
    const pendingEvents = manifest.pendingEvents ?? [];
    const pendingReceipts = manifest.pendingReceipts ?? {};
    if (pendingEvents.length === 0 && Object.keys(pendingReceipts).length === 0) return;
    const existing = new Set(this.readEvents(manifest.scenarioGeneration).map((e) => e.eventId));
    for (const event of pendingEvents) {
      if (existing.has(event.eventId)) continue;
      this.appendEvent(manifest.scenarioGeneration, event);
      existing.add(event.eventId);
    }
    for (const receipt of Object.values(pendingReceipts)) {
      this.writeReceipt(receipt);
    }
    if (pendingEvents.length > 0) {
      delete manifest.pendingEvents;
      changed = true;
    }
    if (Object.keys(pendingReceipts).length > 0) {
      delete manifest.pendingReceipts;
      changed = true;
    }
    if (changed) {
      // Cleanup write only: revision/updatedAt are not bumped and no hooks fire.
      const clean: ScenarioManifest = { ...manifest };
      atomicWriteFile(this.manifestFile(manifest.scenarioGeneration), `${JSON.stringify(clean, null, 2)}\n`);
    }
  }

  replayPending(): void {
    for (const manifest of this.listManifests()) {
      const pendingEvents = manifest.pendingEvents ?? [];
      const pendingReceipts = manifest.pendingReceipts ?? {};
      if (pendingEvents.length === 0 && Object.keys(pendingReceipts).length === 0) continue;
      try {
        this.replayManifest(manifest);
      } catch {
        // leave pending for next open
      }
    }
  }

  // ------------------------------ versions -------------------------------

  private versionFile(experienceId: string, versionId: string): string {
    assertSafeId(experienceId, "experienceId", EXPERIENCE_ID_PATTERN);
    assertSafeId(versionId, "versionId", VERSION_ID_PATTERN);
    return path.join(this.cardsDir, experienceId, "versions", `${versionId}.json`);
  }

  /**
   * Write an immutable version file (temp + fsync + rename) BEFORE any manifest
   * references it. Re-writing the same content is a no-op; different content
   * for an existing versionId is rejected.
   */
  writeVersion(version: ExperienceVersion): void {
    const parsed = ExperienceVersionSchema.safeParse(version);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `经验版本不符合 schema：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const expectedDigest = computeVersionDigest(version);
    if (version.digest !== expectedDigest) {
      throw new RuntimeError("CONFLICT", "经验版本摘要与内容不一致", { reasonCode: "digest_mismatch" });
    }
    const file = this.versionFile(version.experienceId, version.versionId);
    const existing = readJsonFile(file);
    if (existing !== undefined) {
      const same = canonicalJson(existing) === canonicalJson(version);
      if (same) return;
      throw new RuntimeError("CONFLICT", "经验版本不可变，不能覆盖不同内容", { reasonCode: "version_immutable" });
    }
    this.hooks.beforeVersionWrite?.(version);
    atomicWriteFile(file, `${JSON.stringify(version, null, 2)}\n`);
  }

  readVersion(experienceId: string, versionId: string): ExperienceVersion | null {
    const raw = readJsonFile(this.versionFile(experienceId, versionId));
    if (raw === undefined) return null;
    const parsed = ExperienceVersionSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_STATE", "经验版本文件损坏", { reasonCode: "version_corrupt" });
    }
    if (parsed.data.digest !== computeVersionDigest(parsed.data)) {
      throw new RuntimeError("INVALID_STATE", "经验版本摘要校验失败", { reasonCode: "version_corrupt" });
    }
    return parsed.data;
  }

  versionExists(experienceId: string, versionId: string): boolean {
    return existsSync(this.versionFile(experienceId, versionId));
  }

  /** Version ids present on disk for one experience (including orphans not in the manifest). */
  listVersionFiles(experienceId: string): string[] {
    assertSafeId(experienceId, "experienceId", EXPERIENCE_ID_PATTERN);
    const dir = path.join(this.cardsDir, experienceId, "versions");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json") && !name.includes(".tmp-"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => VERSION_ID_PATTERN.test(id))
      .sort();
  }

  deleteVersionFile(experienceId: string, versionId: string): void {
    rmSync(this.versionFile(experienceId, versionId), { force: true });
  }

  // ------------------------------ events ---------------------------------

  private eventsFile(generation: string): string {
    assertSafeId(generation, "scenarioGeneration");
    return path.join(this.eventsDir, `${generation}.jsonl`);
  }

  /** Append one minimal DecisionEvent line (+ fsync). */
  appendEvent(generation: string, event: DecisionEvent): void {
    const parsed = DecisionEventSchema.safeParse(event);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", "决策事件不符合 schema");
    }
    this.hooks.beforeEventAppend?.(event);
    const file = this.eventsFile(generation);
    mkdirSync(path.dirname(file), { recursive: true });
    const fd = openSync(file, "a");
    try {
      writeSync(fd, `${JSON.stringify(event)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** All events for a generation, deduplicated by eventId (first occurrence wins). */
  readEvents(generation: string): DecisionEvent[] {
    const file = this.eventsFile(generation);
    if (!existsSync(file)) return [];
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const seen = new Set<string>();
    const out: DecisionEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = DecisionEventSchema.safeParse(JSON.parse(line));
        if (!parsed.success) continue;
        if (seen.has(parsed.data.eventId)) continue;
        seen.add(parsed.data.eventId);
        out.push(parsed.data);
      } catch {
        // skip corrupt line
      }
    }
    return out;
  }

  // ------------------------------ receipts -------------------------------

  private receiptFile(requestId: string): string {
    return path.join(this.receiptsDir, `request-${sha256Hex(requestId).slice(0, 32)}.json`);
  }

  writeReceipt(receipt: CommandReceipt): void {
    atomicWriteFile(this.receiptFile(receipt.requestId), `${JSON.stringify(receipt, null, 2)}\n`);
  }

  /** Look up a command receipt by requestId (receipts/ first, then pending receipts embedded in manifests). */
  getReceipt(requestId: string, scenarioGeneration?: string): CommandReceipt | null {
    const raw = readJsonFile(this.receiptFile(requestId));
    if (raw !== undefined && raw && typeof raw === "object") {
      const receipt = raw as CommandReceipt;
      if (receipt.requestId === requestId) return receipt;
    }
    const generations = scenarioGeneration
      ? [scenarioGeneration]
      : readdirSyncSafe(this.manifestsDir)
          .filter((n) => n.endsWith(".json"))
          .map((n) => n.slice(0, -".json".length));
    for (const gen of generations) {
      try {
        const file = path.join(this.manifestsDir, `${gen}.json`);
        if (!existsSync(file)) continue;
        const manifest = readJsonFile(file) as ScenarioManifest | undefined;
        const embedded = manifest?.pendingReceipts?.[requestId];
        if (embedded && embedded.requestId === requestId) return embedded;
      } catch {
        // ignore corrupt manifests for receipt lookup
      }
    }
    return null;
  }

  // --------------------------- calibration receipts -----------------------

  private calibrationFile(ref: string): string {
    assertSafeId(ref, "calibrationRef");
    return path.join(this.calibrationsDir, `${ref}.json`);
  }

  writeCalibration(result: CalibrationResult): void {
    if (!result.calibrationRef) {
      throw new RuntimeError("INVALID_COMMAND", "校准结果缺少 calibrationRef");
    }
    atomicWriteFile(this.calibrationFile(result.calibrationRef), `${JSON.stringify(result, null, 2)}\n`);
  }

  getCalibration(ref: string): CalibrationResult | null {
    if (!SAFE_ID.test(ref)) return null;
    const raw = readJsonFile(this.calibrationFile(ref));
    if (raw === undefined) return null;
    const value = raw as CalibrationResult;
    if (!value || typeof value !== "object" || value.calibrationRef !== ref) return null;
    return value;
  }

  deleteCalibration(ref: string): void {
    if (!SAFE_ID.test(ref)) return;
    rmSync(this.calibrationFile(ref), { force: true });
  }

  // --------------------------- experiment bindings ------------------------

  private experimentFile(experimentId: string): string {
    assertSafeId(experimentId, "experimentId");
    return path.join(this.experimentsDir, `${experimentId}.json`);
  }

  writeExperiment(record: ExperimentBinding): void {
    atomicWriteFile(this.experimentFile(record.experimentId), `${JSON.stringify(record, null, 2)}\n`);
  }

  getExperiment(experimentId: string): ExperimentBinding | null {
    if (!SAFE_ID.test(experimentId)) return null;
    const raw = readJsonFile(this.experimentFile(experimentId));
    if (raw === undefined) return null;
    return raw as ExperimentBinding;
  }

  deleteExperiment(experimentId: string): void {
    if (!SAFE_ID.test(experimentId)) return;
    rmSync(this.experimentFile(experimentId), { force: true });
  }

  listExperiments(scenarioGeneration?: string): ExperimentBinding[] {
    if (!existsSync(this.experimentsDir)) return [];
    const out: ExperimentBinding[] = [];
    for (const name of readdirSync(this.experimentsDir).sort()) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = readJsonFile(path.join(this.experimentsDir, name));
        if (raw === undefined) continue;
        const record = raw as ExperimentBinding;
        if (!record || typeof record.experimentId !== "string") continue;
        if (scenarioGeneration && record.scenarioGeneration !== scenarioGeneration) continue;
        out.push(record);
      } catch {
        // skip corrupt binding
      }
    }
    return out;
  }

  // ------------------------- revocations & invalidations ------------------

  readRevocations(generation: string): RevocationList {
    assertSafeId(generation, "scenarioGeneration");
    const file = path.join(this.revocationsDir, `${generation}.json`);
    const raw = readJsonFile(file);
    if (raw === undefined) {
      return { schemaVersion: 1, workspaceId: this.workspaceId, scenarioGeneration: generation, updatedAt: this.now(), entries: [] };
    }
    const list = raw as RevocationList;
    if (list.schemaVersion !== 1 || !Array.isArray(list.entries)) {
      throw new RuntimeError("INVALID_STATE", "撤回清单损坏", { reasonCode: "revocations_corrupt" });
    }
    return list;
  }

  /** Durable append + fsync of a revocation entry. Written before the manifest swap. */
  appendRevocation(generation: string, entry: RevocationEntry): RevocationList {
    const list = this.readRevocations(generation);
    if (list.entries.some((e) => e.versionId === entry.versionId && e.experienceId === entry.experienceId)) {
      return list;
    }
    const next: RevocationList = {
      ...list,
      entries: [...list.entries, entry],
      updatedAt: this.now(),
    };
    atomicWriteFile(path.join(this.revocationsDir, `${generation}.json`), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  readInvalidations(generation: string): InvalidationList {
    assertSafeId(generation, "scenarioGeneration");
    const file = path.join(this.invalidationsDir, `${generation}.json`);
    const raw = readJsonFile(file);
    if (raw === undefined) {
      return {
        schemaVersion: 1,
        workspaceId: this.workspaceId,
        scenarioGeneration: generation,
        invalidationEpoch: 0,
        updatedAt: this.now(),
        entries: [],
      };
    }
    const list = raw as InvalidationList;
    if (list.schemaVersion !== 1 || !Array.isArray(list.entries)) {
      throw new RuntimeError("INVALID_STATE", "依赖失效清单损坏", { reasonCode: "invalidations_corrupt" });
    }
    return list;
  }

  appendInvalidation(generation: string, entry: InvalidationEntry): InvalidationList {
    const list = this.readInvalidations(generation);
    const next: InvalidationList = {
      ...list,
      invalidationEpoch: list.invalidationEpoch + 1,
      entries: [...list.entries, entry],
      updatedAt: this.now(),
    };
    atomicWriteFile(path.join(this.invalidationsDir, `${generation}.json`), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  // ------------------------- extraction records ---------------------------

  private extractionFile(key: string): string {
    if (!/^[a-f0-9]{16,64}$/.test(key)) throw new RuntimeError("INVALID_COMMAND", "extraction key 无效");
    return path.join(this.extractionsDir, `${key}.json`);
  }

  writeExtraction(key: string, record: ExtractionRecord): void {
    atomicWriteFile(this.extractionFile(key), `${JSON.stringify(record, null, 2)}\n`);
  }

  readExtraction(key: string): ExtractionRecord | null {
    if (!/^[a-f0-9]{16,64}$/.test(key)) return null;
    const raw = readJsonFile(this.extractionFile(key));
    if (raw === undefined) return null;
    return raw as ExtractionRecord;
  }

  deleteExtraction(key: string): void {
    if (!/^[a-f0-9]{16,64}$/.test(key)) return;
    rmSync(this.extractionFile(key), { force: true });
  }

  listExtractions(): Array<ExtractionRecord & { key: string }> {
    if (!existsSync(this.extractionsDir)) return [];
    const out: Array<ExtractionRecord & { key: string }> = [];
    for (const name of readdirSync(this.extractionsDir).sort()) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = readJsonFile(path.join(this.extractionsDir, name));
        if (raw === undefined) continue;
        const record = raw as ExtractionRecord;
        if (record && typeof record.experienceId === "string" && typeof record.versionId === "string") {
          out.push({ ...record, key: name.slice(0, -".json".length) });
        }
      } catch {
        // skip corrupt record
      }
    }
    return out;
  }

  // ------------------------------ purge ----------------------------------

  private purgeFile(requestId: string): string {
    return path.join(this.purgesDir, `purge-${sha256Hex(requestId).slice(0, 32)}.json`);
  }

  writePurgeRecord(record: PurgeIntentRecord): void {
    atomicWriteFile(this.purgeFile(record.requestId), `${JSON.stringify(record, null, 2)}\n`);
  }

  readPurgeRecord(requestId: string): PurgeIntentRecord | null {
    const raw = readJsonFile(this.purgeFile(requestId));
    if (raw === undefined) return null;
    return raw as PurgeIntentRecord;
  }

  listPurgeRecords(): PurgeIntentRecord[] {
    if (!existsSync(this.purgesDir)) return [];
    const out: PurgeIntentRecord[] = [];
    for (const name of readdirSync(this.purgesDir).sort()) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = readJsonFile(path.join(this.purgesDir, name));
        if (raw && typeof (raw as PurgeIntentRecord).requestId === "string") out.push(raw as PurgeIntentRecord);
      } catch {
        // skip corrupt
      }
    }
    return out;
  }

  writeTombstone(tombstone: ExperienceTombstone): void {
    assertSafeId(tombstone.experienceId, "experienceId", EXPERIENCE_ID_PATTERN);
    atomicWriteFile(path.join(this.tombstonesDir, `${tombstone.experienceId}.json`), `${JSON.stringify(tombstone, null, 2)}\n`);
  }

  readTombstone(experienceId: string): ExperienceTombstone | null {
    if (!EXPERIENCE_ID_PATTERN.test(experienceId)) return null;
    const file = path.join(this.tombstonesDir, `${experienceId}.json`);
    const raw = readJsonFile(file);
    if (raw === undefined) return null;
    const tomb = raw as ExperienceTombstone;
    if (!tomb || tomb.experienceId !== experienceId) return null;
    return tomb;
  }

  /** Remove every version file for one experience (used after a full purge). */
  removeExperienceCardDir(experienceId: string): void {
    assertSafeId(experienceId, "experienceId", EXPERIENCE_ID_PATTERN);
    rmSync(path.join(this.cardsDir, experienceId), { recursive: true, force: true });
  }
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// Re-exported convenience for callers validating manifest fields.
export { ExperienceFamilySchema, MethodKeySchema };
export type { ExperienceVersionState };
