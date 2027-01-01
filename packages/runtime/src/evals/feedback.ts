// ---------------------------------------------------------------------------
// M7.3 D01 — feedback evidence store and lifecycle helpers.
//
// Namespace layout (implementation-contract §2.1, session-scoped filenames so
// identical entryIds in different sessions never collide):
//   feedback/entries/<sha256(sessionId + "\0" + entryId)>.json
//   feedback/requests/<sha256(sessionId + "\0" + entryId + "\0" + requestId)>.json
//
// Read paths never create directories or rewrite files. Unknown schemaVersion
// or corrupt records throw RuntimeError and leave the original file untouched.
// Stored records hold only references and the short user note (<=500 chars);
// they never copy assistant text, images, tool results or request headers.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  EvalFeedbackReasonCodeSchema,
  EvalFeedbackRecordSchema,
  EvalFeedbackRequestRecordSchema,
  EvalFeedbackViewSchema,
  type EvalFeedbackExport,
  type EvalFeedbackRecord,
  type EvalFeedbackRequestRecord,
  type EvalFeedbackStats,
  type EvalFeedbackView,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";

/** Suggested unadopted-feedback retention; the owner must confirm before launch. */
export const DEFAULT_FEEDBACK_RETENTION_DAYS = 30;

export interface FeedbackStoreOptions {
  agentHome: string;
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function assertKey(value: string, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > 240) throw new RuntimeError("INVALID_COMMAND", `${label} 无效`);
  return trimmed;
}

/** Deterministic id per (session, entry): one effective feedback record per answer. */
export function feedbackIdFor(sessionId: string, entryId: string): string {
  return `fb_${sha256(`${sessionId}\0${entryId}`).slice(0, 12)}`;
}

export function feedbackPayloadDigest(
  sessionId: string,
  entryId: string,
  input: {
    expectedRevision: number;
    rating: string;
    reasonCode?: string;
    note?: string;
  },
): string {
  const note = input.note?.trim() ? input.note.trim() : null;
  return sha256(
    stableJson({
      sessionId,
      entryId,
      expectedRevision: input.expectedRevision,
      rating: input.rating,
      reasonCode: input.reasonCode ?? null,
      note,
    }),
  );
}

export function summarizeFeedbackViews(views: EvalFeedbackView[]): EvalFeedbackStats {
  let useful = 0;
  let unsolved = 0;
  let unavailable = 0;
  for (const view of views) {
    if (view.rating === "useful") useful += 1;
    else if (view.rating === "unsolved") unsolved += 1;
    if (view.rating !== null && view.sourceStatus === "unavailable") unavailable += 1;
  }
  return { useful, unsolved, pending: unsolved, total: useful + unsolved, unavailable };
}

/** Only feedback whose source session/entry/run can still be verified may enter automatic analysis. */
export function isFeedbackEvidenceAvailable(view: Pick<EvalFeedbackView, "sourceStatus">): boolean {
  return view.sourceStatus === "available";
}

/** Grouped-only export: counts by scenario/reason; never includes notes, entry/session ids or answer text. */
export function buildFeedbackExport(
  views: EvalFeedbackView[],
  now: number,
  retentionDays = DEFAULT_FEEDBACK_RETENTION_DAYS,
): EvalFeedbackExport {
  const totals = summarizeFeedbackViews(views);
  const scenarioMap = new Map<string, EvalFeedbackExport["byScenario"][number]>();
  const reasonMap = new Map<string, number>();
  for (const view of views) {
    if (view.rating === null) continue;
    const key = view.scenarioId ?? "";
    const bucket = scenarioMap.get(key) ?? {
      scenarioId: view.scenarioId,
      useful: 0,
      unsolved: 0,
      pending: 0,
      total: 0,
    };
    if (view.rating === "useful") bucket.useful += 1;
    else {
      bucket.unsolved += 1;
      bucket.pending += 1;
    }
    bucket.total += 1;
    scenarioMap.set(key, bucket);
    if (view.rating === "unsolved") {
      const reason = view.reasonCode ?? "unspecified";
      reasonMap.set(reason, (reasonMap.get(reason) ?? 0) + 1);
    }
  }
  const byScenario = [...scenarioMap.values()].sort((a, b) =>
    (a.scenarioId ?? "").localeCompare(b.scenarioId ?? ""),
  );
  const order = [...EvalFeedbackReasonCodeSchema.options, "unspecified"] as string[];
  const byReason = [...reasonMap.entries()]
    .map(([reasonCode, count]) => {
      const parsed = EvalFeedbackReasonCodeSchema.safeParse(reasonCode);
      return { reasonCode: parsed.success ? parsed.data : ("unspecified" as const), count };
    })
    .sort((a, b) => order.indexOf(a.reasonCode) - order.indexOf(b.reasonCode));
  return {
    generatedAt: now,
    totals,
    byScenario,
    byReason,
    retentionDays,
  };
}

export interface FeedbackPruneResult {
  removed: number;
  redacted: number;
  requestsRemoved: number;
}

export class FeedbackStore {
  readonly root: string;
  readonly entriesDir: string;
  readonly requestsDir: string;

  constructor(options: FeedbackStoreOptions) {
    this.root = path.join(path.resolve(options.agentHome), "evals", "feedback");
    this.entriesDir = path.join(this.root, "entries");
    this.requestsDir = path.join(this.root, "requests");
  }

  init(): void {
    for (const dir of [this.root, this.entriesDir, this.requestsDir]) mkdirSync(dir, { recursive: true });
  }

  private recordFile(sessionId: string, entryId: string): string {
    const session = assertKey(sessionId, "sessionId");
    const entry = assertKey(entryId, "entryId");
    return path.join(this.entriesDir, `${sha256(`${session}\0${entry}`)}.json`);
  }

  private requestFile(sessionId: string, entryId: string, requestId: string): string {
    const session = assertKey(sessionId, "sessionId");
    const entry = assertKey(entryId, "entryId");
    const request = assertKey(requestId, "requestId");
    return path.join(this.requestsDir, `${sha256(`${session}\0${entry}\0${request}`)}.json`);
  }

  private readJson(file: string, kind: string): unknown {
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

  getRecord(sessionId: string, entryId: string): EvalFeedbackRecord | null {
    const file = this.recordFile(sessionId, entryId);
    if (!existsSync(file)) return null;
    return this.decode(this.readJson(file, "反馈"), EvalFeedbackRecordSchema, "反馈");
  }

  listRecords(): EvalFeedbackRecord[] {
    if (!existsSync(this.entriesDir)) return [];
    const out: EvalFeedbackRecord[] = [];
    for (const name of readdirSync(this.entriesDir).sort()) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.entriesDir, name);
      out.push(this.decode(this.readJson(file, "反馈"), EvalFeedbackRecordSchema, "反馈"));
    }
    return out.sort(
      (a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId) || a.entryId.localeCompare(b.entryId),
    );
  }

  saveRecord(record: EvalFeedbackRecord): EvalFeedbackRecord {
    const parsed = EvalFeedbackRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `反馈记录字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const file = this.recordFile(parsed.data.sessionId, parsed.data.entryId);
    atomicWriteJson(file, parsed.data);
    return parsed.data;
  }

  deleteRecord(sessionId: string, entryId: string): boolean {
    const file = this.recordFile(sessionId, entryId);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  getRequest(sessionId: string, entryId: string, requestId: string): EvalFeedbackRequestRecord | null {
    const file = this.requestFile(sessionId, entryId, requestId);
    if (!existsSync(file)) return null;
    const record = this.decode(this.readJson(file, "反馈请求"), EvalFeedbackRequestRecordSchema, "反馈请求");
    if (
      record.requestId !== requestId.trim() ||
      record.scope.sessionId !== sessionId.trim() ||
      record.scope.entryId !== entryId.trim()
    ) {
      throw new RuntimeError("INVALID_STATE", "反馈请求记录归属不一致");
    }
    return record;
  }

  saveRequest(record: EvalFeedbackRequestRecord): EvalFeedbackRequestRecord {
    const parsed = EvalFeedbackRequestRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `反馈请求记录字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const file = this.requestFile(parsed.data.scope.sessionId, parsed.data.scope.entryId, parsed.data.requestId);
    atomicWriteJson(file, parsed.data);
    return parsed.data;
  }

  /**
   * Retention cleanup. Unadopted records older than retentionDays are removed together with their
   * notes; records listed in keepFeedbackIds (adopted issues, maintained by later cards) keep only
   * the minimal audit fields and lose their note. Idempotency records tied to removed feedback are
   * cleaned up as well. Corrupt records are left untouched.
   */
  pruneExpired(options: {
    now: number;
    retentionDays?: number;
    retentionDaysByScenario?: Record<string, number>;
    keepFeedbackIds?: Iterable<string>;
  }): FeedbackPruneResult {
    const retentionDays =
      typeof options.retentionDays === "number" && Number.isFinite(options.retentionDays) && options.retentionDays >= 1
        ? Math.floor(options.retentionDays)
        : DEFAULT_FEEDBACK_RETENTION_DAYS;
    const daysFor = (scenarioId: string | null): number => {
      const configured = scenarioId ? options.retentionDaysByScenario?.[scenarioId] : undefined;
      return typeof configured === "number" && Number.isFinite(configured) && configured >= 1
        ? Math.floor(configured)
        : retentionDays;
    };
    const keep = new Set(options.keepFeedbackIds ?? []);
    let removed = 0;
    let redacted = 0;
    const removedFeedbackIds = new Set<string>();
    for (const record of this.listRecords()) {
      const cutoff = options.now - daysFor(record.scenarioId) * 86_400_000;
      if (record.updatedAt >= cutoff) continue;
      if (keep.has(record.feedbackId)) {
        if (record.note !== undefined) {
          const { note: _note, ...rest } = record;
          this.saveRecord({ ...rest, revision: record.revision + 1, updatedAt: options.now });
          redacted += 1;
        }
        continue;
      }
      if (this.deleteRecord(record.sessionId, record.entryId)) {
        removed += 1;
        removedFeedbackIds.add(record.feedbackId);
      }
    }
    let requestsRemoved = 0;
    if (removedFeedbackIds.size > 0 && existsSync(this.requestsDir)) {
      for (const name of readdirSync(this.requestsDir).sort()) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(this.requestsDir, name);
        try {
          const parsed = EvalFeedbackRequestRecordSchema.safeParse(JSON.parse(readFileSync(file, "utf8")) as unknown);
          if (parsed.success && removedFeedbackIds.has(parsed.data.response.feedbackId)) {
            rmSync(file, { force: true });
            requestsRemoved += 1;
          }
        } catch {
          // leave corrupt/unreadable request files untouched
        }
      }
    }
    return { removed, redacted, requestsRemoved };
  }
}

/** Build the externally visible feedback view (source availability is computed by the runtime). */
export function feedbackView(record: EvalFeedbackRecord, sourceStatus: EvalFeedbackView["sourceStatus"]): EvalFeedbackView {
  return EvalFeedbackViewSchema.parse({
    feedbackId: record.feedbackId,
    scenarioId: record.scenarioId,
    workspaceId: record.workspaceId,
    sessionId: record.sessionId,
    entryId: record.entryId,
    runId: record.runId,
    rating: record.rating,
    ...(record.reasonCode !== undefined ? { reasonCode: record.reasonCode } : {}),
    ...(record.note !== undefined ? { note: record.note } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision,
    ...(record.resourceRevisionRefs !== undefined ? { resourceRevisionRefs: record.resourceRevisionRefs } : {}),
    sourceStatus,
  });
}

