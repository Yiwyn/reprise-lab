// ---------------------------------------------------------------------------
// M7.3 D02 — file-based discovery store under $AGENT_HOME/evals/discovery/.
//
// Namespace layout (implementation-contract §2.1):
//   discovery/signals/<signalId>.json
//   discovery/issues/<issueId>.json
//   discovery/links/<issueId>/<generation>.json
//   discovery/intents/<intentId>.json
//   discovery/errors.json  (sanitized counters only)
//
// Read paths never create directories or rewrite files. Unknown schemaVersion
// or corrupt records throw RuntimeError and leave the original file untouched.
// Records hold references/identifiers only; no correction/answer/note text.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DiscoveryIntentSchema,
  DiscoveryIssueRequestRecordSchema,
  DiscoveryIssueSchema,
  DiscoveryLinkSchema,
  DiscoverySignalSchema,
  type DiscoveryIntent,
  type DiscoveryIssue,
  type DiscoveryIssueRequestRecord,
  type DiscoveryLink,
  type DiscoverySignal,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { isSafeEvalId } from "./store.js";

export interface DiscoveryStoreOptions {
  /** Usually `$AGENT_HOME/evals/discovery`. */
  rootDir: string;
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

export class DiscoveryStore {
  readonly rootDir: string;
  readonly signalsDir: string;
  readonly issuesDir: string;
  readonly linksDir: string;
  readonly intentsDir: string;
  readonly requestsDir: string;
  readonly errorsFile: string;

  constructor(options: DiscoveryStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.signalsDir = path.join(this.rootDir, "signals");
    this.issuesDir = path.join(this.rootDir, "issues");
    this.linksDir = path.join(this.rootDir, "links");
    this.intentsDir = path.join(this.rootDir, "intents");
    this.requestsDir = path.join(this.rootDir, "requests");
    this.errorsFile = path.join(this.rootDir, "errors.json");
  }

  private assertId(id: string, label: string): void {
    if (!isSafeEvalId(id)) throw new RuntimeError("INVALID_COMMAND", `${label} ID 无效`);
  }

  private readRaw(file: string, kind: string): unknown {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new RuntimeError("INVALID_STATE", `${kind}记录不可读`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new RuntimeError("INVALID_STATE", `${kind}记录损坏：JSON 无法解析`);
    }
  }

  private decode<T>(
    raw: unknown,
    schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
    kind: string,
  ): T {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RuntimeError("INVALID_STATE", `${kind}记录格式无效`);
    }
    const version = (raw as { schemaVersion?: unknown }).schemaVersion;
    if (version !== 1) {
      throw new RuntimeError("INVALID_STATE", `${kind}记录版本未知（schemaVersion=${String(version)}）`);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new RuntimeError("INVALID_STATE", `${kind}记录字段无效`);
    return parsed.data;
  }

  private readDirRecords<T>(
    dir: string,
    schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
    kind: string,
  ): T[] {
    if (!existsSync(dir)) return [];
    const out: T[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue;
      out.push(this.decode(this.readRaw(path.join(dir, name), kind), schema, kind));
    }
    return out;
  }

  // ------------------------------ signals ------------------------------

  getSignal(id: string): DiscoverySignal | null {
    this.assertId(id, "signal");
    const file = path.join(this.signalsDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return this.decode(this.readRaw(file, "发现信号"), DiscoverySignalSchema, "发现信号");
  }

  listSignals(): DiscoverySignal[] {
    return this.readDirRecords(this.signalsDir, DiscoverySignalSchema, "发现信号").sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        a.scenarioId.localeCompare(b.scenarioId) ||
        a.sessionId.localeCompare(b.sessionId) ||
        a.id.localeCompare(b.id),
    );
  }

  saveSignal(signal: DiscoverySignal): DiscoverySignal {
    const parsed = DiscoverySignalSchema.safeParse(signal);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `发现信号字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    this.assertId(parsed.data.id, "signal");
    atomicWriteJson(path.join(this.signalsDir, `${parsed.data.id}.json`), parsed.data);
    return parsed.data;
  }

  deleteSignal(id: string): boolean {
    this.assertId(id, "signal");
    const file = path.join(this.signalsDir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  // ------------------------------- issues -------------------------------

  getIssue(id: string): DiscoveryIssue | null {
    this.assertId(id, "issue");
    const file = path.join(this.issuesDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return this.decode(this.readRaw(file, "发现问题"), DiscoveryIssueSchema, "发现问题");
  }

  listIssues(): DiscoveryIssue[] {
    return this.readDirRecords(this.issuesDir, DiscoveryIssueSchema, "发现问题").sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        a.scenarioId.localeCompare(b.scenarioId) ||
        a.id.localeCompare(b.id),
    );
  }

  saveIssue(issue: DiscoveryIssue): DiscoveryIssue {
    const parsed = DiscoveryIssueSchema.safeParse(issue);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `发现问题字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    this.assertId(parsed.data.id, "issue");
    atomicWriteJson(path.join(this.issuesDir, `${parsed.data.id}.json`), parsed.data);
    return parsed.data;
  }

  deleteIssue(id: string): boolean {
    this.assertId(id, "issue");
    const file = path.join(this.issuesDir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    const links = path.join(this.linksDir, id);
    if (existsSync(links)) rmSync(links, { recursive: true, force: true });
    return true;
  }

  countLinks(issueId: string): number {
    this.assertId(issueId, "issue");
    const dir = path.join(this.linksDir, issueId);
    if (!existsSync(dir)) return 0;
    return readdirSync(dir).filter((name) => name.endsWith(".json")).length;
  }

  // ------------------------------- links --------------------------------

  private linkFile(issueId: string, generation: number): string {
    this.assertId(issueId, "issue");
    if (!Number.isInteger(generation) || generation < 1) {
      throw new RuntimeError("INVALID_COMMAND", "Link generation 无效");
    }
    return path.join(this.linksDir, issueId, `${generation}.json`);
  }

  getLink(issueId: string, generation: number): DiscoveryLink | null {
    const file = this.linkFile(issueId, generation);
    if (!existsSync(file)) return null;
    const link = this.decode(this.readRaw(file, "发现关联"), DiscoveryLinkSchema, "发现关联");
    if (link.issueId !== issueId || link.generation !== generation) {
      throw new RuntimeError("INVALID_STATE", "发现关联记录归属不一致");
    }
    return link;
  }

  listLinks(issueId?: string): DiscoveryLink[] {
    const out: DiscoveryLink[] = [];
    if (issueId) {
      this.assertId(issueId, "issue");
      const dir = path.join(this.linksDir, issueId);
      if (!existsSync(dir)) return [];
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith(".json")) continue;
        const generation = Number(name.slice(0, -".json".length));
        if (!Number.isInteger(generation)) continue;
        const link = this.getLink(issueId, generation);
        if (link) out.push(link);
      }
    } else if (existsSync(this.linksDir)) {
      for (const issueDir of readdirSync(this.linksDir).sort()) {
        if (!isSafeEvalId(issueDir)) continue;
        out.push(...this.listLinks(issueDir));
      }
    }
    return out.sort(
      (a, b) => a.createdAt - b.createdAt || a.issueId.localeCompare(b.issueId) || a.generation - b.generation,
    );
  }

  saveLink(link: DiscoveryLink): DiscoveryLink {
    const parsed = DiscoveryLinkSchema.safeParse(link);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `发现关联字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    atomicWriteJson(this.linkFile(parsed.data.issueId, parsed.data.generation), parsed.data);
    return parsed.data;
  }

  // ------------------------------ intents -------------------------------

  getIntent(intentId: string): DiscoveryIntent | null {
    this.assertId(intentId, "intent");
    const file = path.join(this.intentsDir, `${intentId}.json`);
    if (!existsSync(file)) return null;
    const intent = this.decode(this.readRaw(file, "发现意图"), DiscoveryIntentSchema, "发现意图");
    if (intent.intentId !== intentId) {
      throw new RuntimeError("INVALID_STATE", "发现意图记录归属不一致");
    }
    return intent;
  }

  listIntents(): DiscoveryIntent[] {
    return this.readDirRecords(this.intentsDir, DiscoveryIntentSchema, "发现意图").sort(
      (a, b) => a.createdAt - b.createdAt || a.intentId.localeCompare(b.intentId),
    );
  }

  saveIntent(intent: DiscoveryIntent): DiscoveryIntent {
    const parsed = DiscoveryIntentSchema.safeParse(intent);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `发现意图字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    this.assertId(parsed.data.intentId, "intent");
    atomicWriteJson(path.join(this.intentsDir, `${parsed.data.intentId}.json`), parsed.data);
    return parsed.data;
  }

  // ------------------------- review action requests ----------------------

  private requestFile(requestId: string): string {
    if (!requestId || requestId.length > 120) throw new RuntimeError("INVALID_COMMAND", "requestId 无效");
    const hash = crypto.createHash("sha256").update(requestId).digest("hex");
    return path.join(this.requestsDir, `${hash}.json`);
  }

  getRequest(requestId: string): DiscoveryIssueRequestRecord | null {
    const file = this.requestFile(requestId);
    if (!existsSync(file)) return null;
    const record = this.decode(this.readRaw(file, "发现审阅请求"), DiscoveryIssueRequestRecordSchema, "发现审阅请求");
    if (record.requestId !== requestId) throw new RuntimeError("INVALID_STATE", "发现审阅请求记录归属不一致");
    return record;
  }

  saveRequest(record: DiscoveryIssueRequestRecord): DiscoveryIssueRequestRecord {
    const parsed = DiscoveryIssueRequestRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `发现审阅请求字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    atomicWriteJson(this.requestFile(parsed.data.requestId), parsed.data);
    return parsed.data;
  }

  // --------------------------- sanitized errors --------------------------

  /** Best-effort sanitized failure counter (never stores error text/paths/credentials). */
  recordError(kind: string, at: number): void {
    const safeKind = kind.replace(/[^a-z0-9_]/gi, "_").slice(0, 40) || "unknown";
    let counts: Record<string, number> = {};
    if (existsSync(this.errorsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.errorsFile, "utf8")) as {
          schemaVersion?: unknown;
          counts?: Record<string, unknown>;
        };
        if (parsed?.schemaVersion === 1 && parsed.counts && typeof parsed.counts === "object") {
          for (const [key, value] of Object.entries(parsed.counts)) {
            if (typeof value === "number" && Number.isFinite(value) && value >= 0) counts[key] = Math.floor(value);
          }
        }
      } catch {
        counts = {};
      }
    }
    counts[safeKind] = (counts[safeKind] ?? 0) + 1;
    atomicWriteJson(this.errorsFile, { schemaVersion: 1, counts, updatedAt: at });
  }

  listErrors(): { schemaVersion: 1; counts: Record<string, number>; updatedAt: number } | null {
    if (!existsSync(this.errorsFile)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.errorsFile, "utf8")) as {
        schemaVersion?: unknown;
        counts?: Record<string, unknown>;
        updatedAt?: unknown;
      };
      if (parsed?.schemaVersion !== 1 || !parsed.counts || typeof parsed.counts !== "object") return null;
      const counts: Record<string, number> = {};
      for (const [key, value] of Object.entries(parsed.counts)) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) counts[key] = Math.floor(value);
      }
      return {
        schemaVersion: 1,
        counts,
        updatedAt: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }
}
