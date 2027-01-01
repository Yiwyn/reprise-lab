// ---------------------------------------------------------------------------
// M7.4 V01/V02 — immutable version store under $AGENT_HOME/evals/versions/.
//   snapshots/<id>.json  immutable snapshot (metadata + private restore content)
//   revisions/<id>.json  ResourceRevision
//   heads/<keyHash>.json current revision pointer per ResourceKey
//   releases/<id>.json   Release (intent + applied/committed/rollback record)
//   requests/<hash>.json idempotent release request mapping
// Read APIs never expose private restore contents; unknown/corrupt records fail closed.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ReleaseSchema,
  ResourceRevisionSchema,
  ResourceSnapshotSchema,
  type Release,
  type ResourceKey,
  type ResourceRevision,
  type ResourceSnapshot,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { isSafeEvalId } from "./store.js";

export interface StoredSnapshot {
  schemaVersion: 1;
  id: string;
  createdAt: number;
  resourceKey: ResourceKey;
  snapshot: ResourceSnapshot;
  /** Private restore data: relative path -> base64 content (files only). Never returned by diff/list APIs. */
  contents: Record<string, string>;
}

export interface VersionRequestRecord {
  schemaVersion: 1;
  requestId: string;
  scope: string;
  payloadDigest: string;
  releaseId: string;
  revisionId: string;
  result: unknown;
  createdAt: number;
}

export interface VersionUsageReport {
  snapshots: number;
  revisions: number;
  releases: number;
  bytes: number;
  referencedSnapshots: number;
  unreferencedSnapshots: string[];
  conservative: true;
  note: string;
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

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

export function resourceKeyHash(key: ResourceKey): string {
  return sha256Hex(canonicalJson(key));
}

export class VersionStore {
  readonly rootDir: string;
  readonly snapshotsDir: string;
  readonly revisionsDir: string;
  readonly headsDir: string;
  readonly releasesDir: string;
  readonly requestsDir: string;
  readonly liveRunsDir: string;

  constructor(options: { rootDir: string }) {
    this.rootDir = path.resolve(options.rootDir);
    this.snapshotsDir = path.join(this.rootDir, "snapshots");
    this.revisionsDir = path.join(this.rootDir, "revisions");
    this.headsDir = path.join(this.rootDir, "heads");
    this.releasesDir = path.join(this.rootDir, "releases");
    this.requestsDir = path.join(this.rootDir, "requests");
    this.liveRunsDir = path.join(this.rootDir, "live-runs");
  }

  private assertId(id: string, label: string): void {
    if (!isSafeEvalId(id)) throw new RuntimeError("INVALID_COMMAND", `${label} ID 无效`);
  }

  private readJson(file: string, label: string): unknown {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new RuntimeError("INVALID_STATE", `${label}不可读`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new RuntimeError("INVALID_STATE", `${label}损坏：JSON 无法解析`);
    }
  }

  private decode<T>(
    raw: unknown,
    schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
    label: string,
  ): T {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RuntimeError("INVALID_STATE", `${label}格式无效`);
    if ((raw as { schemaVersion?: unknown }).schemaVersion !== 1) {
      throw new RuntimeError("INVALID_STATE", `${label}版本未知`);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new RuntimeError("INVALID_STATE", `${label}字段无效`);
    return parsed.data;
  }

  private listFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  }

  // ------------------------------ snapshots ------------------------------

  saveSnapshot(createdAt: number, resourceKey: ResourceKey, snapshot: ResourceSnapshot, contents: Record<string, string> = {}): string {
    const parsedSnapshot = ResourceSnapshotSchema.parse(snapshot);
    const body = { snapshot: parsedSnapshot, contents };
    const id = `snap_${sha256Hex(canonicalJson({ resourceKey, body })).slice(0, 20)}`;
    const file = path.join(this.snapshotsDir, `${id}.json`);
    if (!existsSync(file)) {
      atomicWriteJson(file, { schemaVersion: 1, id, createdAt, resourceKey, snapshot: parsedSnapshot, contents });
    }
    return id;
  }

  getSnapshotRecord(id: string): StoredSnapshot | null {
    if (!isSafeEvalId(id)) return null;
    const file = path.join(this.snapshotsDir, `${id}.json`);
    if (!existsSync(file)) return null;
    const raw = this.readJson(file, "资源快照") as Record<string, unknown>;
    if (!raw || raw.schemaVersion !== 1 || raw.id !== id) throw new RuntimeError("INVALID_STATE", "资源快照记录无效");
    const snapshot = ResourceSnapshotSchema.safeParse(raw.snapshot);
    if (!snapshot.success) throw new RuntimeError("INVALID_STATE", "资源快照字段无效");
    const contents: Record<string, string> = {};
    if (raw.contents && typeof raw.contents === "object" && !Array.isArray(raw.contents)) {
      for (const [key, value] of Object.entries(raw.contents as Record<string, unknown>)) {
        if (typeof value === "string") contents[key] = value;
      }
    }
    return {
      schemaVersion: 1,
      id,
      createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
      resourceKey: raw.resourceKey as ResourceKey,
      snapshot: snapshot.data,
      contents,
    };
  }

  getSnapshot(id: string): ResourceSnapshot | null {
    return this.getSnapshotRecord(id)?.snapshot ?? null;
  }

  // ------------------------------ revisions ------------------------------

  getRevision(id: string): ResourceRevision | null {
    if (!isSafeEvalId(id)) return null;
    const file = path.join(this.revisionsDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return this.decode(this.readJson(file, "资源修订"), ResourceRevisionSchema, "资源修订");
  }

  saveRevision(revision: ResourceRevision): ResourceRevision {
    const parsed = ResourceRevisionSchema.safeParse(revision);
    if (!parsed.success) throw new RuntimeError("INVALID_COMMAND", `资源修订字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    this.assertId(parsed.data.id, "revision");
    atomicWriteJson(path.join(this.revisionsDir, `${parsed.data.id}.json`), parsed.data);
    return parsed.data;
  }

  listRevisions(): ResourceRevision[] {
    const out: ResourceRevision[] = [];
    for (const name of this.listFiles(this.revisionsDir)) {
      const id = name.slice(0, -".json".length);
      const revision = this.getRevision(id);
      if (revision) out.push(revision);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  // -------------------------------- heads --------------------------------

  private headFile(resourceKey: ResourceKey): string {
    return path.join(this.headsDir, `${resourceKeyHash(resourceKey)}.json`);
  }

  getHead(resourceKey: ResourceKey): ResourceRevision | null {
    const file = this.headFile(resourceKey);
    if (!existsSync(file)) return null;
    const raw = this.readJson(file, "版本头") as { schemaVersion?: unknown; revisionId?: unknown };
    if (!raw || raw.schemaVersion !== 1 || typeof raw.revisionId !== "string") {
      throw new RuntimeError("INVALID_STATE", "版本头记录无效");
    }
    return this.getRevision(raw.revisionId);
  }

  saveHead(resourceKey: ResourceKey, revisionId: string, updatedAt: number): void {
    atomicWriteJson(this.headFile(resourceKey), { schemaVersion: 1, resourceKey, revisionId, updatedAt });
  }

  listHeads(): Array<{ resourceKey: ResourceKey; revisionId: string }> {
    const out: Array<{ resourceKey: ResourceKey; revisionId: string }> = [];
    for (const name of this.listFiles(this.headsDir)) {
      const raw = this.readJson(path.join(this.headsDir, name), "版本头") as {
        schemaVersion?: unknown;
        resourceKey?: ResourceKey;
        revisionId?: unknown;
      };
      if (!raw || raw.schemaVersion !== 1 || typeof raw.revisionId !== "string" || !raw.resourceKey) continue;
      out.push({ resourceKey: raw.resourceKey, revisionId: raw.revisionId });
    }
    return out.sort((a, b) => resourceKeyHash(a.resourceKey).localeCompare(resourceKeyHash(b.resourceKey)));
  }

  // ------------------------------ live runs ------------------------------

  recordLiveRun(
    runId: string,
    refs: string[],
    at: number,
    scenarioId: string | null = null,
    meta?: { durationMs?: number; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } },
  ): void {
    if (!isSafeEvalId(runId)) return;
    const file = path.join(this.liveRunsDir, `${runId}.json`);
    let existing: Record<string, unknown> = {};
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") existing = parsed;
      } catch {
        existing = {};
      }
    }
    const existingScenario = typeof existing.scenarioId === "string" ? existing.scenarioId : null;
    const usage =
      meta?.usage && typeof meta.usage.totalTokens === "number" && Number.isFinite(meta.usage.totalTokens)
        ? {
            ...(typeof meta.usage.inputTokens === "number" ? { inputTokens: meta.usage.inputTokens } : {}),
            ...(typeof meta.usage.outputTokens === "number" ? { outputTokens: meta.usage.outputTokens } : {}),
            totalTokens: meta.usage.totalTokens,
          }
        : existing.usage;
    const durationMs =
      typeof meta?.durationMs === "number" && Number.isFinite(meta.durationMs) && meta.durationMs >= 0
        ? Math.round(meta.durationMs)
        : existing.durationMs;
    atomicWriteJson(file, {
      schemaVersion: 1,
      runId,
      scenarioId: scenarioId ?? existingScenario,
      resourceRevisionRefs: [...new Set(refs)].sort(),
      ...(typeof durationMs === "number" ? { durationMs } : {}),
      ...(usage && typeof usage === "object" ? { usage } : {}),
      updatedAt: at,
    });
  }

  listLiveRuns(): Array<{
    runId: string;
    scenarioId: string | null;
    resourceRevisionRefs: string[];
    updatedAt: number;
    durationMs?: number;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens: number };
  }> {
    const out: Array<{
      runId: string;
      scenarioId: string | null;
      resourceRevisionRefs: string[];
      updatedAt: number;
      durationMs?: number;
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens: number };
    }> = [];
    for (const name of this.listFiles(this.liveRunsDir)) {
      const runId = name.slice(0, -".json".length);
      try {
        const raw = this.readJson(path.join(this.liveRunsDir, name), "运行版本归属") as {
          schemaVersion?: unknown;
          runId?: unknown;
          scenarioId?: unknown;
          resourceRevisionRefs?: unknown;
          updatedAt?: unknown;
          durationMs?: unknown;
          usage?: unknown;
        };
        if (
          raw?.schemaVersion !== 1 ||
          raw.runId !== runId ||
          !Array.isArray(raw.resourceRevisionRefs) ||
          !raw.resourceRevisionRefs.every((item) => typeof item === "string")
        ) {
          continue;
        }
        const usageRaw = raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : null;
        const usage =
          usageRaw && typeof usageRaw.totalTokens === "number" && Number.isFinite(usageRaw.totalTokens)
            ? {
                ...(typeof usageRaw.inputTokens === "number" ? { inputTokens: usageRaw.inputTokens } : {}),
                ...(typeof usageRaw.outputTokens === "number" ? { outputTokens: usageRaw.outputTokens } : {}),
                totalTokens: usageRaw.totalTokens,
              }
            : undefined;
        out.push({
          runId,
          scenarioId: typeof raw.scenarioId === "string" ? raw.scenarioId : null,
          resourceRevisionRefs: [...new Set(raw.resourceRevisionRefs as string[])].sort(),
          updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
          ...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
            ? { durationMs: raw.durationMs }
            : {}),
          ...(usage ? { usage } : {}),
        });
      } catch {
        // skip unreadable live run attribution record
      }
    }
    return out;
  }

  getLiveRunRefs(runId: string): string[] | null {
    if (!isSafeEvalId(runId)) return null;
    const file = path.join(this.liveRunsDir, `${runId}.json`);
    if (!existsSync(file)) return null;
    try {
      const raw = this.readJson(file, "运行版本归属") as {
        schemaVersion?: unknown;
        runId?: unknown;
        resourceRevisionRefs?: unknown;
      };
      if (
        raw?.schemaVersion !== 1 ||
        raw.runId !== runId ||
        !Array.isArray(raw.resourceRevisionRefs) ||
        !raw.resourceRevisionRefs.every((item) => typeof item === "string")
      ) {
        return null;
      }
      return [...new Set(raw.resourceRevisionRefs as string[])].sort();
    } catch {
      return null;
    }
  }

  // ------------------------------- releases ------------------------------

  getRelease(id: string): Release | null {
    if (!isSafeEvalId(id)) return null;
    const file = path.join(this.releasesDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return this.decode(this.readJson(file, "发布记录"), ReleaseSchema, "发布记录");
  }

  saveRelease(release: Release): Release {
    const parsed = ReleaseSchema.safeParse(release);
    if (!parsed.success) throw new RuntimeError("INVALID_COMMAND", `发布记录字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    this.assertId(parsed.data.id, "release");
    atomicWriteJson(path.join(this.releasesDir, `${parsed.data.id}.json`), parsed.data);
    return parsed.data;
  }

  listReleases(): Release[] {
    const out: Release[] = [];
    for (const name of this.listFiles(this.releasesDir)) {
      const id = name.slice(0, -".json".length);
      const release = this.getRelease(id);
      if (release) out.push(release);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  // ------------------------------- requests ------------------------------

  private requestFile(requestId: string): string {
    if (!requestId || requestId.length > 120) throw new RuntimeError("INVALID_COMMAND", "requestId 无效");
    return path.join(this.requestsDir, `${sha256Hex(requestId)}.json`);
  }

  getRequest(requestId: string): VersionRequestRecord | null {
    const file = this.requestFile(requestId);
    if (!existsSync(file)) return null;
    const raw = this.readJson(file, "发布请求") as Record<string, unknown>;
    if (!raw || raw.schemaVersion !== 1 || raw.requestId !== requestId || typeof raw.releaseId !== "string" || typeof raw.revisionId !== "string") {
      throw new RuntimeError("INVALID_STATE", "发布请求记录无效");
    }
    return raw as unknown as VersionRequestRecord;
  }

  saveRequest(record: VersionRequestRecord): VersionRequestRecord {
    atomicWriteJson(this.requestFile(record.requestId), record);
    return record;
  }

  // ------------------------- conservative usage report -------------------

  usageReport(): VersionUsageReport {
    const snapshots = this.listFiles(this.snapshotsDir);
    const revisions = this.listRevisions();
    const releases = this.listReleases();
    const referenced = new Set<string>();
    for (const revision of revisions) referenced.add(revision.snapshotRef);
    for (const release of releases) {
      if (release.beforeSnapshotRef) referenced.add(release.beforeSnapshotRef);
      if (release.expectedAfterSnapshotRef) referenced.add(release.expectedAfterSnapshotRef);
    }
    // Prepared intents and revision-less releases are covered by release refs above.
    const unreferenced = snapshots
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => !referenced.has(id));
    let bytes = 0;
    for (const dir of [this.snapshotsDir, this.revisionsDir, this.releasesDir, this.headsDir, this.requestsDir]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        try {
          bytes += statSync(path.join(dir, name)).size;
        } catch {
          // ignore concurrently removed file
        }
      }
    }
    return {
      snapshots: snapshots.length,
      revisions: revisions.length,
      releases: releases.length,
      bytes,
      referencedSnapshots: referenced.size,
      unreferencedSnapshots: unreferenced,
      conservative: true,
      note: "仅报告占用与无引用快照；首版不自动删除任何快照（引用不清或恢复中必须跳过）。",
    };
  }

  /** Conservative cleanup: only delete snapshots with no revision/release reference. Never called automatically. */
  pruneUnreferencedSnapshots(minAgeMs: number, now: number): string[] {
    const report = this.usageReport();
    const removed: string[] = [];
    for (const id of report.unreferencedSnapshots) {
      const file = path.join(this.snapshotsDir, `${id}.json`);
      try {
        if (now - statSync(file).mtimeMs < minAgeMs) continue;
        rmSync(file, { force: true });
        removed.push(id);
      } catch {
        // skip unreadable/in-use
      }
    }
    return removed;
  }
}
