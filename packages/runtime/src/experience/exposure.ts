// ---------------------------------------------------------------------------
// M8.3 C04 / W03 — minimal exposure ledger, use explanation, feedback,
// preference ("skip next") and retention.
//
// Storage under $AGENT_HOME/m8/<workspaceId>/experience/:
//   exposure/days/<YYYY-MM-DD>.jsonl      ExperienceExposureRecord lines (UTC day of `at`)
//   exposure/aggregates.json              anonymous counts per version/day (kept 90 days)
//   exposure/AUDIT_UNAVAILABLE            marker: audit writes failed; real injection must stay off
//   feedback/records.json                 current vote per useRef (+ idempotency receipts)
//   feedback/flags.json                   review flags created by single negative votes
//   preferences/<sessionId>.json          pending "skip_next" preference + revision
//
// Privacy: exposure records contain no query text, no card body and no user
// identity (schema is strict). `useRef` is anonymous and deterministic:
//   use_ + sha256("<workspaceId>|<runId>|<modelRequestOrdinal>|<versionId>").slice(0, 24)
// so the server can recompute it from stored records to validate feedback.
//
// Fail-soft for audit, fail-closed for injection: a failed exposure write
// never throws into the chat path; it returns { ok:false }, sets the
// persistent AUDIT_UNAVAILABLE marker, and the runtime service must check
// isAuditAvailable() before the next real injection. Only an explicit admin
// clearAuditUnavailable() clears the marker.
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
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  ExperienceExposureRecordSchema,
  ExperienceFeedbackInputSchema,
  ExperiencePreferenceInputSchema,
  type ExperienceExposureRecord,
  type ExperienceFeedbackInput,
  type ExperiencePreferenceInput,
  type ExperienceUseStage,
  type ExperienceUseView,
  type ExperienceVote,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { canonicalJson, sha256Hex } from "./receipt.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DETAIL_RETENTION_DAYS = 14;
export const AGGREGATE_RETENTION_DAYS = 90;
export const FEEDBACK_CONFLICT_WINDOW_MS = 7 * DAY_MS;
export const NEGATIVE_VOTES: readonly ExperienceVote[] = ["irrelevant", "outdated", "contradiction"];
const NEGATIVE_VOTE_SET: ReadonlySet<string> = new Set(NEGATIVE_VOTES);

const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const MAX_FEEDBACK_REQUESTS = 200;
const MAX_PREFERENCE_REQUESTS = 50;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ExposureStoreOptions {
  agentHome: string;
  workspaceId: string;
  now?: () => number;
  idFactory?: () => string;
  /** Maps a versionId to the card title shown in the minimal use view; null hides the item. */
  titleLookup?: (versionId: string) => string | null;
}

export type ExposureRecordResult = { ok: true; deduplicated: boolean } | { ok: false; error: string };

export type ExposureStageInput = Omit<ExperienceExposureRecord, "stage" | "at"> & {
  stage: ExperienceUseStage;
  at?: number;
};

export interface ExperienceFeedbackResult {
  useRef: string;
  /** Current vote after applying this command; null when cleared. */
  vote: ExperienceVote | null;
  title: string | null;
}

export interface ExperiencePreferenceView {
  sessionId: string;
  preference: "skip_next" | null;
  revision: number;
}

export interface FeedbackConflict {
  distinctRuns: number;
  reasonCodes: string[];
}

export interface ReviewFlag {
  flagId: string;
  versionId: string;
  runId: string;
  useRef: string;
  vote: ExperienceVote;
  createdAt: number;
  updatedAt: number;
}

export interface UsageStats {
  matched: number;
  rendered: number;
  sent: number;
  unknown: number;
  feedback: number;
  lastUsedAt: number | null;
}

export interface ExposurePruneResult {
  removedRecords: number;
  removedAggregateDays: number;
  removedVotes: number;
  removedFlags: number;
  removedPreferences: number;
}

type FeedbackInputWithContext = ExperienceFeedbackInput & {
  sessionId: string;
  runId: string;
  actorRef: string;
};

// ---------------------------------------------------------------------------
// Internal document types
// ---------------------------------------------------------------------------

interface StageCounts {
  matched: number;
  rendered: number;
  sent: number;
  feedback: number;
  unknown: number;
}

interface AggregatesDoc {
  schemaVersion: 1;
  days: Record<string, Record<string, StageCounts>>;
  lastSentAt: Record<string, number>;
}

interface VoteRecord {
  useRef: string;
  workspaceId: string;
  runId: string;
  versionId: string;
  experienceId: string;
  vote: ExperienceVote;
  revision: number;
  requestId: string;
  actorRef: string;
  createdAt: number;
  updatedAt: number;
}

interface FeedbackDoc {
  schemaVersion: 1;
  votes: Record<string, VoteRecord>;
  requests: Record<string, { payloadDigest: string; result: ExperienceFeedbackResult }>;
}

interface FlagsDoc {
  schemaVersion: 1;
  flags: Record<string, ReviewFlag>;
}

interface PreferenceDoc {
  schemaVersion: 1;
  sessionId: string;
  pending: boolean;
  revision: number;
  updatedAt: number;
  requests: Record<string, { payloadDigest: string; result: ExperiencePreferenceView }>;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function fsyncDirectory(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // best effort
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function atomicWriteText(file: string, text: string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
    fsyncDirectory(dir);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function atomicWriteJson(file: string, value: unknown): void {
  atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function emptyStageCounts(): StageCounts {
  return { matched: 0, rendered: 0, sent: 0, feedback: 0, unknown: 0 };
}

function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function conflict(reasonCode: string, message: string, currentRevision?: number): RuntimeError {
  return new RuntimeError("CONFLICT", message, {
    reasonCode,
    ...(currentRevision !== undefined ? { currentRevision } : {}),
  });
}

function invalid(reasonCode: string, message: string): RuntimeError {
  return new RuntimeError("INVALID_COMMAND", message, { reasonCode });
}

// ---------------------------------------------------------------------------
// ExposureStore
// ---------------------------------------------------------------------------

export class ExposureStore {
  readonly agentHome: string;
  readonly workspaceId: string;
  readonly experienceRoot: string;
  readonly exposureDir: string;
  readonly daysDir: string;
  readonly aggregatesFile: string;
  readonly auditMarkerFile: string;
  readonly feedbackDir: string;
  readonly feedbackFile: string;
  readonly flagsFile: string;
  readonly preferencesDir: string;
  readonly now: () => number;
  readonly idFactory: () => string;
  private readonly titleLookup: ((versionId: string) => string | null) | undefined;

  private exposureKeys: Set<string> | null = null;
  private aggregatesCache: AggregatesDoc | null = null;
  private feedbackCache: FeedbackDoc | null = null;
  private flagsCache: FlagsDoc | null = null;
  private readonly preferenceCache = new Map<string, PreferenceDoc>();
  private auditUnavailableCache: boolean | null = null;

  constructor(options: ExposureStoreOptions) {
    if (!WORKSPACE_PATTERN.test(options.workspaceId)) throw invalid("invalid_workspace_id", "工作区标识不合法");
    this.agentHome = path.resolve(options.agentHome);
    this.workspaceId = options.workspaceId;
    this.experienceRoot = path.join(this.agentHome, "m8", this.workspaceId, "experience");
    this.exposureDir = path.join(this.experienceRoot, "exposure");
    this.daysDir = path.join(this.exposureDir, "days");
    this.aggregatesFile = path.join(this.exposureDir, "aggregates.json");
    this.auditMarkerFile = path.join(this.exposureDir, "AUDIT_UNAVAILABLE");
    this.feedbackDir = path.join(this.experienceRoot, "feedback");
    this.feedbackFile = path.join(this.feedbackDir, "records.json");
    this.flagsFile = path.join(this.feedbackDir, "flags.json");
    this.preferencesDir = path.join(this.experienceRoot, "preferences");
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => `exp_${crypto.randomBytes(8).toString("hex")}`);
    this.titleLookup = options.titleLookup;
  }

  // ---- use refs ----------------------------------------------------------

  /** Deterministic, anonymous, server-recomputable reference for one exposure of one version in one request. */
  useRefFor(parts: { workspaceId?: string; runId: string; modelRequestOrdinal: number; versionId: string }): string {
    const workspaceId = parts.workspaceId ?? this.workspaceId;
    return `use_${sha256Hex(`${workspaceId}|${parts.runId}|${parts.modelRequestOrdinal}|${parts.versionId}`).slice(0, 24)}`;
  }

  // ---- raw records -------------------------------------------------------

  private loadExposureKeys(): Set<string> {
    if (this.exposureKeys) return this.exposureKeys;
    const keys = new Set<string>();
    for (const rec of this.readAllDayRecords()) {
      keys.add(exposureKey(rec));
    }
    this.exposureKeys = keys;
    return keys;
  }

  private dayFiles(): string[] {
    let entries: string[];
    try {
      entries = readdirSync(this.daysDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((entry) => entry.endsWith(".jsonl"))
      .sort()
      .map((entry) => path.join(this.daysDir, entry));
  }

  private readDayRecords(file: string): ExperienceExposureRecord[] {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const records: ExperienceExposureRecord[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const parsed = ExperienceExposureRecordSchema.safeParse(value);
      if (parsed.success && parsed.data.workspaceId === this.workspaceId) records.push(parsed.data);
    }
    return records;
  }

  private readAllDayRecords(): ExperienceExposureRecord[] {
    const records: ExperienceExposureRecord[] = [];
    for (const file of this.dayFiles()) records.push(...this.readDayRecords(file));
    return records;
  }

  private appendRecord(rec: ExperienceExposureRecord): void {
    const file = path.join(this.daysDir, `${utcDay(rec.at)}.jsonl`);
    mkdirSync(this.daysDir, { recursive: true });
    const existed = existsSync(file);
    const fd = openSync(file, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(rec)}\n`, null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!existed) fsyncDirectory(this.daysDir);
  }

  /**
   * Append a minimal exposure record. Idempotent by
   * workspaceId:runId:modelRequestOrdinal:versionId:stage (first wins; a
   * repeated stage never duplicates). Never throws: on any failure returns
   * { ok:false } and marks audit unavailable (AUDIT_UNAVAILABLE marker).
   */
  record(record: ExperienceExposureRecord): ExposureRecordResult {
    const parsed = ExperienceExposureRecordSchema.safeParse(record);
    if (!parsed.success) return { ok: false, error: "invalid_record" };
    const rec = parsed.data;
    if (rec.workspaceId !== this.workspaceId) return { ok: false, error: "workspace_mismatch" };
    try {
      const keys = this.loadExposureKeys();
      const key = exposureKey(rec);
      if (keys.has(key)) return { ok: true, deduplicated: true };
      this.appendRecord(rec);
      keys.add(key);
      const aggregates = this.loadAggregates();
      const dayBucket = (aggregates.days[utcDay(rec.at)] ??= {});
      const versionBucket = (dayBucket[rec.versionId] ??= emptyStageCounts());
      versionBucket[rec.stage] += 1;
      if (rec.stage === "sent") {
        const prev = aggregates.lastSentAt[rec.versionId] ?? 0;
        if (rec.at > prev) aggregates.lastSentAt[rec.versionId] = rec.at;
      }
      this.saveAggregates(aggregates);
      return { ok: true, deduplicated: false };
    } catch (err) {
      const message = errorMessage(err);
      this.markAuditUnavailable(`record_write_failed: ${message}`);
      return { ok: false, error: message };
    }
  }

  /** Convenience wrapper: fills `at` (default now) and forwards to record(). */
  recordStage(input: ExposureStageInput): ExposureRecordResult {
    const { at, ...rest } = input;
    return this.record({ ...rest, at: at ?? this.now() });
  }

  // ---- aggregates --------------------------------------------------------

  private loadAggregates(): AggregatesDoc {
    if (this.aggregatesCache) return this.aggregatesCache;
    let doc: AggregatesDoc = { schemaVersion: 1, days: {}, lastSentAt: {} };
    try {
      const raw = JSON.parse(readFileSync(this.aggregatesFile, "utf8")) as Partial<AggregatesDoc>;
      if (raw && typeof raw === "object") {
        doc = {
          schemaVersion: 1,
          days: raw.days && typeof raw.days === "object" ? raw.days : {},
          lastSentAt: raw.lastSentAt && typeof raw.lastSentAt === "object" ? raw.lastSentAt : {},
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // Corrupt aggregates: rebuild from the detail records we still have.
        const days: AggregatesDoc["days"] = {};
        const lastSentAt: AggregatesDoc["lastSentAt"] = {};
        for (const rec of this.readAllDayRecords()) {
          const dayBucket = (days[utcDay(rec.at)] ??= {});
          const bucket = (dayBucket[rec.versionId] ??= emptyStageCounts());
          bucket[rec.stage] += 1;
          if (rec.stage === "sent" && rec.at > (lastSentAt[rec.versionId] ?? 0)) lastSentAt[rec.versionId] = rec.at;
        }
        doc = { schemaVersion: 1, days, lastSentAt };
      }
    }
    this.aggregatesCache = doc;
    return doc;
  }

  private saveAggregates(doc: AggregatesDoc): void {
    atomicWriteJson(this.aggregatesFile, doc);
  }

  // ---- audit availability ------------------------------------------------

  isAuditAvailable(): boolean {
    if (this.auditUnavailableCache === null) this.auditUnavailableCache = existsSync(this.auditMarkerFile);
    return !this.auditUnavailableCache;
  }

  /** Persist the AUDIT_UNAVAILABLE marker; the service must stop real injection until an admin clears it. */
  markAuditUnavailable(reason = "audit_write_failed"): void {
    this.auditUnavailableCache = true;
    try {
      mkdirSync(this.exposureDir, { recursive: true });
      writeFileSync(this.auditMarkerFile, `${JSON.stringify({ at: this.now(), reason })}\n`, "utf8");
    } catch {
      // In-memory flag still holds for this process.
    }
  }

  /** Explicit admin action: clears the marker after the audit path is repaired. */
  clearAuditUnavailable(): boolean {
    try {
      unlinkSync(this.auditMarkerFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.auditUnavailableCache = existsSync(this.auditMarkerFile);
        return false;
      }
    }
    this.auditUnavailableCache = existsSync(this.auditMarkerFile);
    return !this.auditUnavailableCache;
  }

  // ---- feedback / vote documents ----------------------------------------

  private loadFeedbackDoc(): FeedbackDoc {
    if (this.feedbackCache) return this.feedbackCache;
    let doc: FeedbackDoc = { schemaVersion: 1, votes: {}, requests: {} };
    try {
      const raw = JSON.parse(readFileSync(this.feedbackFile, "utf8")) as Partial<FeedbackDoc>;
      if (raw && typeof raw === "object") {
        doc = {
          schemaVersion: 1,
          votes: raw.votes && typeof raw.votes === "object" ? raw.votes : {},
          requests: raw.requests && typeof raw.requests === "object" ? raw.requests : {},
        };
      }
    } catch {
      // Missing or corrupt: start empty (votes are advisory feedback, never gates).
    }
    this.feedbackCache = doc;
    return doc;
  }

  private saveFeedbackDoc(doc: FeedbackDoc): void {
    const keys = Object.keys(doc.requests);
    if (keys.length > MAX_FEEDBACK_REQUESTS) {
      for (const key of keys.slice(0, keys.length - MAX_FEEDBACK_REQUESTS)) delete doc.requests[key];
    }
    atomicWriteJson(this.feedbackFile, doc);
  }

  private loadFlagsDoc(): FlagsDoc {
    if (this.flagsCache) return this.flagsCache;
    let doc: FlagsDoc = { schemaVersion: 1, flags: {} };
    try {
      const raw = JSON.parse(readFileSync(this.flagsFile, "utf8")) as Partial<FlagsDoc>;
      if (raw && typeof raw === "object" && raw.flags && typeof raw.flags === "object") {
        doc = { schemaVersion: 1, flags: raw.flags };
      }
    } catch {
      // start empty
    }
    this.flagsCache = doc;
    return doc;
  }

  private saveFlagsDoc(doc: FlagsDoc): void {
    atomicWriteJson(this.flagsFile, doc);
  }

  // ---- use explanation ---------------------------------------------------

  /**
   * Minimal user-facing explanation of experience use in one run.
   * - used=true and status "sent" only when a proven `sent` stage record exists.
   * - "shadow" when records were observed in shadow mode (reasonCodes include "shadow").
   * - "matched_only" when matched/rendered but never proven sent.
   * - "unknown" when a sent attempt is uncertain or the audit path is unavailable.
   * - "none" when nothing was recorded.
   */
  runUse(sessionId: string, runId: string, titleLookup?: (versionId: string) => string | null): ExperienceUseView {
    void sessionId; // ownership is enforced by the service; records carry no session identity
    let records: ExperienceExposureRecord[];
    let feedback: FeedbackDoc;
    try {
      records = this.readAllDayRecords().filter((rec) => rec.runId === runId && rec.workspaceId === this.workspaceId);
      feedback = this.loadFeedbackDoc();
    } catch {
      return { runId, used: false, status: "unknown", items: [], reasonCodes: ["audit_unavailable"] };
    }
    const lookup = titleLookup ?? this.titleLookup;
    const auditOk = this.isAuditAvailable();
    const sent = records.filter((rec) => rec.stage === "sent");
    const unknown = records.filter((rec) => rec.stage === "unknown");
    const isShadow = records.some((rec) => rec.reasonCodes.includes("shadow"));

    let status: ExperienceUseView["status"];
    if (sent.length > 0) status = "sent";
    else if (isShadow) status = "shadow";
    else if (unknown.length > 0) status = "unknown";
    else if (records.length > 0) status = "matched_only";
    else status = auditOk ? "none" : "unknown";
    if (status !== "sent" && !auditOk) status = "unknown";

    const items: ExperienceUseView["items"] = [];
    if (status === "sent") {
      const seen = new Set<string>();
      const ordered = [...sent].sort((a, b) => a.modelRequestOrdinal - b.modelRequestOrdinal || a.at - b.at);
      for (const rec of ordered) {
        const ref = this.useRefFor(rec);
        if (seen.has(ref)) continue;
        seen.add(ref);
        const title = lookup ? lookup(rec.versionId) : null;
        if (title === null || title === undefined || title === "") continue;
        items.push({ title, useRef: ref, vote: feedback.votes[ref]?.vote ?? null });
      }
    }

    const reasonSet = new Set<string>();
    const source = status === "sent" ? sent : status === "shadow" || status === "matched_only" ? records : unknown;
    for (const rec of source) for (const code of rec.reasonCodes) if (code) reasonSet.add(code);
    if (status === "shadow") reasonSet.add("shadow");
    if (status === "unknown" && !auditOk) reasonSet.add("audit_unavailable");
    if (status === "matched_only" && !reasonSet.has("matched_only") && reasonSet.size === 0) reasonSet.add("matched_only");

    return { runId, used: status === "sent", status, items, reasonCodes: [...reasonSet].slice(0, 10) };
  }

  // ---- feedback ----------------------------------------------------------

  /**
   * Record / change / clear a vote for one sent exposure. Only a `sent` stage
   * record of `runId` is valid evidence (otherwise NOT_FOUND no_usage_evidence).
   * Changing a vote replaces it (no double counting); `clear` withdraws it.
   * A negative vote creates/updates a review flag; it never changes card bodies
   * or revokes anything automatically.
   */
  putFeedback(input: FeedbackInputWithContext): ExperienceFeedbackResult {
    if (typeof input.runId !== "string" || input.runId.length === 0) throw invalid("invalid_input", "缺少运行引用");
    if (typeof input.actorRef !== "string" || input.actorRef.length === 0) throw invalid("invalid_input", "缺少反馈主体引用");
    if (typeof input.sessionId !== "string" || input.sessionId.length === 0) throw invalid("invalid_input", "缺少会话引用");
    const parsed = ExperienceFeedbackInputSchema.safeParse({ useRef: input.useRef, vote: input.vote, requestId: input.requestId });
    if (!parsed.success) throw invalid("invalid_input", "反馈输入不合法");
    const { useRef, vote, requestId } = parsed.data;
    const now = this.now();

    const doc = this.loadFeedbackDoc();
    const payloadDigest = sha256Hex(
      canonicalJson({ sessionId: input.sessionId, runId: input.runId, actorRef: input.actorRef, useRef, vote }),
    );
    const prior = doc.requests[requestId];
    if (prior) {
      if (prior.payloadDigest === payloadDigest) return prior.result;
      throw conflict("request_id_conflict", "相同请求号对应不同反馈内容");
    }

    const sent = this.readAllDayRecords().filter((rec) => rec.runId === input.runId && rec.workspaceId === this.workspaceId && rec.stage === "sent");
    const match = sent.find((rec) => this.useRefFor(rec) === useRef);
    if (!match) {
      throw new RuntimeError("NOT_FOUND", "该轮次没有与引用对应的已发送经验记录", { reasonCode: "no_usage_evidence" });
    }

    const existing = doc.votes[useRef];
    const revision = (existing?.revision ?? 0) + 1;
    if (vote === "clear") {
      delete doc.votes[useRef];
    } else {
      doc.votes[useRef] = {
        useRef,
        workspaceId: this.workspaceId,
        runId: input.runId,
        versionId: match.versionId,
        experienceId: match.experienceId,
        vote,
        revision,
        requestId,
        actorRef: input.actorRef,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
    }

    const flags = this.loadFlagsDoc();
    if (vote !== "clear" && NEGATIVE_VOTE_SET.has(vote)) {
      const flagId = `flag_${sha256Hex(useRef).slice(0, 16)}`;
      const priorFlag = flags.flags[useRef];
      flags.flags[useRef] = {
        flagId,
        versionId: match.versionId,
        runId: input.runId,
        useRef,
        vote,
        createdAt: priorFlag?.createdAt ?? now,
        updatedAt: now,
      };
    } else if (flags.flags[useRef]) {
      delete flags.flags[useRef];
    }

    const title = this.titleLookup ? (this.titleLookup(match.versionId) ?? null) : null;
    const result: ExperienceFeedbackResult = { useRef, vote: vote === "clear" ? null : vote, title };
    doc.requests[requestId] = { payloadDigest, result };
    try {
      this.saveFlagsDoc(flags);
      this.saveFeedbackDoc(doc);
    } catch {
      // Roll back the in-memory caches so a retry sees the persisted state.
      this.feedbackCache = null;
      this.flagsCache = null;
      throw new RuntimeError("UNAVAILABLE", "反馈写入失败", { reasonCode: "audit_write_failed", retryable: true });
    }
    return result;
  }

  /** Review flags raised by single negative votes (optionally filtered by versionId). */
  reviewFlags(versionId?: string): ReviewFlag[] {
    const flags = Object.values(this.loadFlagsDoc().flags).filter((flag) => versionId === undefined || flag.versionId === versionId);
    return flags.sort((a, b) => a.createdAt - b.createdAt || a.flagId.localeCompare(b.flagId));
  }

  /**
   * Same version, last 7 days, at least 2 distinct runs with negative votes
   * (irrelevant/outdated/contradiction). Counts distinct runIds, not votes.
   */
  feedbackConflicts(versionId: string, now: number): FeedbackConflict | null {
    const doc = this.loadFeedbackDoc();
    const since = now - FEEDBACK_CONFLICT_WINDOW_MS;
    const runs = new Map<string, Set<string>>();
    for (const vote of Object.values(doc.votes)) {
      if (vote.versionId !== versionId) continue;
      if (!NEGATIVE_VOTE_SET.has(vote.vote)) continue;
      if (vote.updatedAt <= since) continue;
      const kinds = runs.get(vote.runId) ?? new Set<string>();
      kinds.add(vote.vote);
      runs.set(vote.runId, kinds);
    }
    if (runs.size < 2) return null;
    const kinds = new Set<string>();
    for (const set of runs.values()) for (const kind of set) kinds.add(kind);
    return { distinctRuns: runs.size, reasonCodes: ["feedback_conflict_7d", ...[...kinds].sort()] };
  }

  // ---- usage stats / retention ------------------------------------------

  lastUsedAt(versionId: string): number | null {
    const aggregates = this.loadAggregates();
    let last: number | null = aggregates.lastSentAt[versionId] ?? null;
    try {
      for (const rec of this.readAllDayRecords()) {
        if (rec.versionId === versionId && rec.stage === "sent" && (last === null || rec.at > last)) last = rec.at;
      }
    } catch {
      // aggregates remain the fallback
    }
    return last;
  }

  usageStats(versionId: string): UsageStats {
    const aggregates = this.loadAggregates();
    const totals = emptyStageCounts();
    for (const dayBucket of Object.values(aggregates.days)) {
      const bucket = dayBucket[versionId];
      if (!bucket) continue;
      totals.matched += bucket.matched ?? 0;
      totals.rendered += bucket.rendered ?? 0;
      totals.sent += bucket.sent ?? 0;
      totals.feedback += bucket.feedback ?? 0;
      totals.unknown += bucket.unknown ?? 0;
    }
    let feedback = 0;
    try {
      for (const vote of Object.values(this.loadFeedbackDoc().votes)) if (vote.versionId === versionId) feedback += 1;
    } catch {
      // advisory only
    }
    return {
      matched: totals.matched,
      rendered: totals.rendered,
      sent: totals.sent,
      unknown: totals.unknown,
      feedback,
      lastUsedAt: this.lastUsedAt(versionId),
    };
  }

  /**
   * Detail retention: drop exposure detail records, feedback votes, flags and
   * stale preference files older than `retentionDays` (default 14); drop
   * anonymous aggregate day buckets older than 90 days (AGGREGATE_RETENTION_DAYS).
   * A shorter grant validity can be applied by the caller passing a smaller
   * retentionDays (e.g. min(policy.retentionDays, remaining grant days)).
   */
  prune(now: number, retentionDays: number = DEFAULT_DETAIL_RETENTION_DAYS): ExposurePruneResult {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) throw invalid("invalid_retention_days", "保留天数不合法");
    const detailCutoff = now - retentionDays * DAY_MS;
    const aggregateCutoffDay = utcDay(now - AGGREGATE_RETENTION_DAYS * DAY_MS);
    const result: ExposurePruneResult = { removedRecords: 0, removedAggregateDays: 0, removedVotes: 0, removedFlags: 0, removedPreferences: 0 };

    // 1. Detail day files.
    for (const file of this.dayFiles()) {
      let rawText: string;
      try {
        rawText = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const rawLines = rawText.split("\n").filter((line) => line.trim().length > 0);
      const records = this.readDayRecords(file);
      const kept = records.filter((rec) => rec.at >= detailCutoff);
      const invalidLines = rawLines.length - records.length;
      const dropped = records.length - kept.length;
      if (dropped === 0 && invalidLines === 0) continue;
      result.removedRecords += dropped + invalidLines;
      if (kept.length === 0) {
        try {
          unlinkSync(file);
        } catch {
          // ignore
        }
      } else {
        atomicWriteText(file, kept.map((rec) => `${JSON.stringify(rec)}\n`).join(""));
      }
    }
    this.exposureKeys = null;

    // 2. Aggregates: drop day buckets older than 90 days.
    const aggregates = this.loadAggregates();
    for (const day of Object.keys(aggregates.days)) {
      if (day < aggregateCutoffDay) {
        delete aggregates.days[day];
        result.removedAggregateDays += 1;
      }
    }
    if (result.removedAggregateDays > 0) {
      try {
        this.saveAggregates(aggregates);
      } catch {
        // counts are advisory; detail pruning already succeeded
      }
    }

    // 3. Feedback votes + review flags older than the detail window.
    const doc = this.loadFeedbackDoc();
    let votesChanged = false;
    for (const [ref, vote] of Object.entries(doc.votes)) {
      if (vote.updatedAt < detailCutoff) {
        delete doc.votes[ref];
        result.removedVotes += 1;
        votesChanged = true;
      }
    }
    if (votesChanged) {
      try {
        this.saveFeedbackDoc(doc);
      } catch {
        // keep in-memory state
      }
    }
    const flags = this.loadFlagsDoc();
    let flagsChanged = false;
    for (const [ref, flag] of Object.entries(flags.flags)) {
      if (flag.updatedAt < detailCutoff) {
        delete flags.flags[ref];
        result.removedFlags += 1;
        flagsChanged = true;
      }
    }
    if (flagsChanged) {
      try {
        this.saveFlagsDoc(flags);
      } catch {
        // keep in-memory state
      }
    }

    // 4. Stale preference files.
    let entries: string[] = [];
    try {
      entries = readdirSync(this.preferencesDir);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const file = path.join(this.preferencesDir, entry);
      const doc = this.readPreferenceFile(file);
      if (doc && doc.updatedAt < detailCutoff) {
        try {
          unlinkSync(file);
          result.removedPreferences += 1;
          this.preferenceCache.delete(doc.sessionId);
        } catch {
          // ignore
        }
      }
    }
    return result;
  }

  // ---- preferences ("skip next") ----------------------------------------

  private preferenceFile(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId) || sessionId.includes("..")) {
      throw invalid("invalid_session_id", "会话标识不合法");
    }
    return path.join(this.preferencesDir, `${sessionId}.json`);
  }

  private readPreferenceFile(file: string): PreferenceDoc | null {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<PreferenceDoc>;
      if (!raw || typeof raw !== "object" || typeof raw.sessionId !== "string") return null;
      return {
        schemaVersion: 1,
        sessionId: raw.sessionId,
        pending: raw.pending === true,
        revision: typeof raw.revision === "number" && Number.isInteger(raw.revision) ? raw.revision : 0,
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
        requests: raw.requests && typeof raw.requests === "object" ? raw.requests : {},
      };
    } catch {
      return null;
    }
  }

  private loadPreferenceDoc(sessionId: string): PreferenceDoc {
    const cached = this.preferenceCache.get(sessionId);
    if (cached) return cached;
    const file = this.preferenceFile(sessionId);
    const doc = this.readPreferenceFile(file) ?? {
      schemaVersion: 1 as const,
      sessionId,
      pending: false,
      revision: 0,
      updatedAt: 0,
      requests: {},
    };
    this.preferenceCache.set(sessionId, doc);
    return doc;
  }

  private preferenceView(doc: PreferenceDoc): ExperiencePreferenceView {
    return { sessionId: doc.sessionId, preference: doc.pending ? "skip_next" : null, revision: doc.revision };
  }

  /**
   * Set (`skip_next`) or clear (`reset`) the pending next-turn preference.
   * Idempotent by requestId; `expectedRevision` must match the current
   * revision when provided (0 initial) otherwise CONFLICT revision_conflict.
   */
  setPreference(sessionId: string, input: ExperiencePreferenceInput): ExperiencePreferenceView {
    this.preferenceFile(sessionId);
    const parsed = ExperiencePreferenceInputSchema.safeParse(input);
    if (!parsed.success) throw invalid("invalid_input", "偏好输入不合法");
    const request = parsed.data;
    const doc = this.loadPreferenceDoc(sessionId);
    const payloadDigest = sha256Hex(
      canonicalJson({ sessionId, preference: request.preference, expectedRevision: request.expectedRevision ?? null }),
    );
    const prior = doc.requests[request.requestId];
    if (prior) {
      if (prior.payloadDigest === payloadDigest) return prior.result;
      throw conflict("request_id_conflict", "相同请求号对应不同偏好内容");
    }
    if (request.expectedRevision !== undefined && request.expectedRevision !== doc.revision) {
      throw conflict("revision_conflict", "偏好修订号已变化，请刷新后重试", doc.revision);
    }
    doc.pending = request.preference === "skip_next";
    doc.revision += 1;
    doc.updatedAt = this.now();
    doc.requests[request.requestId] = { payloadDigest, result: this.preferenceView(doc) };
    const keys = Object.keys(doc.requests);
    if (keys.length > MAX_PREFERENCE_REQUESTS) {
      for (const key of keys.slice(0, keys.length - MAX_PREFERENCE_REQUESTS)) delete doc.requests[key];
    }
    try {
      atomicWriteJson(this.preferenceFile(sessionId), doc);
    } catch {
      this.preferenceCache.delete(sessionId);
      throw new RuntimeError("UNAVAILABLE", "偏好写入失败", { reasonCode: "audit_write_failed", retryable: true });
    }
    return this.preferenceView(doc);
  }

  peekPreference(sessionId: string): ExperiencePreferenceView {
    return this.preferenceView(this.loadPreferenceDoc(sessionId));
  }

  /**
   * Atomically consume a pending `skip_next` for the next accepted user turn.
   * Returns true exactly once per set preference; clears it with a revision bump.
   * If the clear cannot be persisted the turn still skips (fail closed for
   * injection) and audit is marked unavailable.
   */
  consumeSkipNext(sessionId: string): boolean {
    const doc = this.loadPreferenceDoc(sessionId);
    if (!doc.pending) return false;
    doc.pending = false;
    doc.revision += 1;
    doc.updatedAt = this.now();
    try {
      atomicWriteJson(this.preferenceFile(sessionId), doc);
    } catch (err) {
      this.markAuditUnavailable(`preference_consume_failed: ${errorMessage(err)}`);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function exposureKey(rec: Pick<ExperienceExposureRecord, "workspaceId" | "runId" | "modelRequestOrdinal" | "versionId" | "stage">): string {
  return `${rec.workspaceId}:${rec.runId}:${rec.modelRequestOrdinal}:${rec.versionId}:${rec.stage}`;
}
