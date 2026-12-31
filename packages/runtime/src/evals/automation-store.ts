// ---------------------------------------------------------------------------
// M7.2 A01 — file-based automation store under $AGENT_HOME/evals/automation/.
//
// Namespace layout (implementation-contract §2.1):
//   automation/attempts/<attemptId>.json
//   automation/receipts/<attemptId>.json   (one document per attempt)
//   automation/events/<attemptId>.json     (one document per attempt)
//   automation/requests/<requestId>.json   (idempotency records)
//
// Read paths never create directories or rewrite files. Unknown schemaVersion
// or corrupt records throw RuntimeError and leave the original file untouched.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AutomationAttemptSchema,
  AutomationControlEventSchema,
  AutomationRequestRecordSchema,
  StepReceiptSchema,
  type AutomationAttempt,
  type AutomationControlEvent,
  type AutomationRequestRecord,
  type AutomationRequestScope,
  type AutomationState,
  type StepReceipt,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { isSafeEvalId } from "./store.js";

export interface AutomationStoreOptions {
  agentHome: string;
  /** Clock hook for callers that need it; this store never generates timestamps itself. */
  now?: () => number;
}

const TERMINAL_STATES = new Set<AutomationState>(["stopped", "cancelled", "awaiting_approval", "failed"]);
const TERMINAL_RECEIPT_STATES = new Set(["completed", "failed", "cancelled", "unknown"]);

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function isTerminalAutomationState(state: AutomationState): boolean {
  return TERMINAL_STATES.has(state);
}

export class AutomationStore {
  readonly root: string;
  readonly attemptsDir: string;
  readonly receiptsDir: string;
  readonly eventsDir: string;
  readonly requestsDir: string;

  constructor(options: AutomationStoreOptions) {
    this.root = path.join(path.resolve(options.agentHome), "evals", "automation");
    this.attemptsDir = path.join(this.root, "attempts");
    this.receiptsDir = path.join(this.root, "receipts");
    this.eventsDir = path.join(this.root, "events");
    this.requestsDir = path.join(this.root, "requests");
  }

  /** Explicitly create the namespace directories (writes call this lazily too). */
  init(): void {
    for (const dir of [this.root, this.attemptsDir, this.receiptsDir, this.eventsDir, this.requestsDir]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private assertId(id: string, label: string): void {
    if (!isSafeEvalId(id)) throw new RuntimeError("INVALID_COMMAND", `${label} ID 无效`);
  }

  private readRawJson(file: string): unknown {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new RuntimeError("INVALID_STATE", "自动推进记录不可读");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new RuntimeError("INVALID_STATE", "自动推进记录损坏：JSON 无法解析");
    }
  }

  private decodeWithSchema<T>(
    raw: unknown,
    schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
    kind: string,
    id: string,
  ): T {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RuntimeError("INVALID_STATE", `${kind} 记录格式无效：${id}`);
    }
    const version = (raw as { schemaVersion?: unknown }).schemaVersion;
    if (version !== 1) {
      throw new RuntimeError("INVALID_STATE", `${kind} 记录版本未知：${id}（schemaVersion=${String(version)}）`);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_STATE", `${kind} 记录字段无效：${id}`);
    }
    return parsed.data;
  }

  private readAttemptFile(id: string): AutomationAttempt | null {
    this.assertId(id, "attempt");
    const file = path.join(this.attemptsDir, `${id}.json`);
    if (!existsSync(file)) return null;
    return this.decodeWithSchema(this.readRawJson(file), AutomationAttemptSchema, "自动推进 attempt", id);
  }

  listAttempts(): AutomationAttempt[] {
    if (!existsSync(this.attemptsDir)) return [];
    const out: AutomationAttempt[] = [];
    for (const name of readdirSync(this.attemptsDir).sort()) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      const attempt = this.readAttemptFile(id);
      if (attempt) out.push(attempt);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  getAttempt(id: string): AutomationAttempt | null {
    return this.readAttemptFile(id);
  }

  listAttemptsForCycle(cycleId: string): AutomationAttempt[] {
    return this.listAttempts().filter((attempt) => attempt.cycleId === cycleId);
  }

  listOpenAttemptsForCycle(cycleId: string): AutomationAttempt[] {
    return this.listAttemptsForCycle(cycleId).filter((attempt) => !TERMINAL_STATES.has(attempt.state));
  }

  findAttemptByRequestId(requestId: string): AutomationAttempt | null {
    return this.listAttempts().find((attempt) => attempt.requestId === requestId) ?? null;
  }

  /**
   * Persist one attempt. Enforces stable revision expectations (when supplied) and the
   * "one unfinished attempt per cycle" invariant across the whole namespace.
   */
  saveAttempt(attempt: AutomationAttempt, options: { expectedRevision?: number } = {}): AutomationAttempt {
    const parsed = AutomationAttemptSchema.safeParse(attempt);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `自动推进 attempt 字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const next = parsed.data;
    this.assertId(next.id, "attempt");
    const existing = this.readAttemptFile(next.id);
    if (options.expectedRevision !== undefined && (existing?.revision ?? 0) !== options.expectedRevision) {
      throw new RuntimeError("INVALID_STATE", `修订冲突：attempt ${next.id} 期望 revision=${options.expectedRevision}，当前=${String(existing?.revision ?? 0)}`);
    }
    if (existing && next.revision < existing.revision) {
      throw new RuntimeError("INVALID_STATE", `attempt ${next.id} 的 revision 不能回退`);
    }
    if (!TERMINAL_STATES.has(next.state)) {
      const other = this.listAttempts().find(
        (item) => item.id !== next.id && item.cycleId === next.cycleId && !TERMINAL_STATES.has(item.state),
      );
      if (other) {
        throw new RuntimeError("BUSY", `循环 ${next.cycleId} 已有未结束的自动推进 attempt：${other.id}`);
      }
    }
    if (existing && existing.requestId !== next.requestId) {
      throw new RuntimeError("INVALID_STATE", `attempt ${next.id} 的 requestId 不可改写`);
    }
    atomicWriteJson(path.join(this.attemptsDir, `${next.id}.json`), next);
    return next;
  }

  // -------------------------------------------------------------------------
  // Step receipts — unique key attempt + step + ordinal, operationKey stable.
  // -------------------------------------------------------------------------
  private readReceiptDocument(attemptId: string): StepReceipt[] {
    this.assertId(attemptId, "attempt");
    const file = path.join(this.receiptsDir, `${attemptId}.json`);
    if (!existsSync(file)) return [];
    const raw = this.readRawJson(file);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RuntimeError("INVALID_STATE", `步骤收据记录格式无效：${attemptId}`);
    }
    const record = raw as { schemaVersion?: unknown; attemptId?: unknown; receipts?: unknown };
    if (record.schemaVersion !== 1) {
      throw new RuntimeError("INVALID_STATE", `步骤收据记录版本未知：${attemptId}（schemaVersion=${String(record.schemaVersion)}）`);
    }
    if (record.attemptId !== attemptId || !Array.isArray(record.receipts)) {
      throw new RuntimeError("INVALID_STATE", `步骤收据记录字段无效：${attemptId}`);
    }
    return record.receipts.map((item, index) => {
      const parsed = StepReceiptSchema.safeParse(item);
      if (!parsed.success || parsed.data.attemptId !== attemptId) {
        throw new RuntimeError("INVALID_STATE", `步骤收据 #${index} 无效：${attemptId}`);
      }
      return parsed.data;
    });
  }

  private writeReceiptDocument(attemptId: string, receipts: StepReceipt[]): void {
    atomicWriteJson(path.join(this.receiptsDir, `${attemptId}.json`), {
      schemaVersion: 1,
      attemptId,
      receipts,
    });
  }

  listReceipts(attemptId: string): StepReceipt[] {
    return this.readReceiptDocument(attemptId);
  }

  getReceipt(attemptId: string, step: StepReceipt["step"], ordinal: number): StepReceipt | null {
    return this.readReceiptDocument(attemptId).find((receipt) => receipt.step === step && receipt.ordinal === ordinal) ?? null;
  }

  saveReceipt(receipt: StepReceipt): StepReceipt {
    const parsed = StepReceiptSchema.safeParse(receipt);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `步骤收据字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const next = parsed.data;
    this.assertId(next.attemptId, "attempt");
    const receipts = this.readReceiptDocument(next.attemptId);
    const index = receipts.findIndex((item) => item.step === next.step && item.ordinal === next.ordinal);
    if (index >= 0) {
      const existing = receipts[index]!;
      if (existing.operationKey !== next.operationKey) {
        throw new RuntimeError("INVALID_STATE", `收据键冲突：${next.attemptId} 的 ${next.step}#${next.ordinal} 已绑定其他 operationKey`);
      }
      if (TERMINAL_RECEIPT_STATES.has(existing.state)) {
        if (stableJson(existing) === stableJson(next)) return existing;
        throw new RuntimeError("INVALID_STATE", `收据已结算，不能重复结算：${next.attemptId} ${next.step}#${next.ordinal}`);
      }
      const merged = StepReceiptSchema.parse({
        ...existing,
        ...next,
        startedAt: next.startedAt ?? existing.startedAt,
      });
      if (TERMINAL_RECEIPT_STATES.has(merged.state) && merged.settledAt === undefined) {
        throw new RuntimeError("INVALID_COMMAND", "已结算收据必须提供 settledAt");
      }
      receipts[index] = merged;
      this.writeReceiptDocument(next.attemptId, receipts);
      return merged;
    }
    if (TERMINAL_RECEIPT_STATES.has(next.state) && next.settledAt === undefined) {
      throw new RuntimeError("INVALID_COMMAND", "已结算收据必须提供 settledAt");
    }
    receipts.push(next);
    this.writeReceiptDocument(next.attemptId, receipts);
    return next;
  }

  settleReceipt(
    attemptId: string,
    step: StepReceipt["step"],
    ordinal: number,
    patch: Pick<StepReceipt, "state"> & Partial<Pick<StepReceipt, "actualUsage" | "resultRef" | "jobId" | "settledAt">>,
  ): StepReceipt {
    const existing = this.getReceipt(attemptId, step, ordinal);
    if (!existing) throw new RuntimeError("NOT_FOUND", `步骤收据不存在：${attemptId} ${step}#${ordinal}`);
    return this.saveReceipt({
      ...existing,
      ...patch,
      schemaVersion: 1,
    });
  }

  // -------------------------------------------------------------------------
  // Control events — deduplicated by event id.
  // -------------------------------------------------------------------------
  private readEventDocument(attemptId: string): AutomationControlEvent[] {
    this.assertId(attemptId, "attempt");
    const file = path.join(this.eventsDir, `${attemptId}.json`);
    if (!existsSync(file)) return [];
    const raw = this.readRawJson(file);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RuntimeError("INVALID_STATE", `控制事件记录格式无效：${attemptId}`);
    }
    const record = raw as { schemaVersion?: unknown; attemptId?: unknown; events?: unknown };
    if (record.schemaVersion !== 1) {
      throw new RuntimeError("INVALID_STATE", `控制事件记录版本未知：${attemptId}（schemaVersion=${String(record.schemaVersion)}）`);
    }
    if (record.attemptId !== attemptId || !Array.isArray(record.events)) {
      throw new RuntimeError("INVALID_STATE", `控制事件记录字段无效：${attemptId}`);
    }
    return record.events.map((item, index) => {
      const parsed = AutomationControlEventSchema.safeParse(item);
      if (!parsed.success || parsed.data.attemptId !== attemptId) {
        throw new RuntimeError("INVALID_STATE", `控制事件 #${index} 无效：${attemptId}`);
      }
      return parsed.data;
    });
  }

  listEvents(attemptId: string): AutomationControlEvent[] {
    return this.readEventDocument(attemptId);
  }

  appendEvent(event: AutomationControlEvent): AutomationControlEvent {
    const parsed = AutomationControlEventSchema.safeParse(event);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `控制事件字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const next = parsed.data;
    this.assertId(next.attemptId, "attempt");
    const events = this.readEventDocument(next.attemptId);
    const existing = events.find((item) => item.id === next.id);
    if (existing) return existing;
    events.push(next);
    events.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    atomicWriteJson(path.join(this.eventsDir, `${next.attemptId}.json`), {
      schemaVersion: 1,
      attemptId: next.attemptId,
      events,
    });
    return next;
  }

  // -------------------------------------------------------------------------
  // Request idempotency records (scoped requestId + payloadDigest).
  // -------------------------------------------------------------------------
  private requestFile(requestId: string): string {
    this.assertId(requestId, "request");
    return path.join(this.requestsDir, `${requestId}.json`);
  }

  getRequest(requestId: string): AutomationRequestRecord | null {
    const file = this.requestFile(requestId);
    if (!existsSync(file)) return null;
    const raw = this.readRawJson(file);
    const record = this.decodeWithSchema(raw, AutomationRequestRecordSchema, "自动化请求", requestId);
    if (record.requestId !== requestId) throw new RuntimeError("INVALID_STATE", `自动化请求记录 ID 不一致：${requestId}`);
    return record;
  }

  checkRequestIdempotency(input: {
    requestId: string;
    scope: AutomationRequestScope;
    payloadDigest: string;
  }): { kind: "new" } | { kind: "replay"; record: AutomationRequestRecord } {
    const existing = this.getRequest(input.requestId);
    if (!existing) return { kind: "new" };
    if (existing.payloadDigest !== input.payloadDigest || stableJson(existing.scope) !== stableJson(input.scope)) {
      throw new RuntimeError("INVALID_STATE", "请求冲突：requestId 重放内容不一致");
    }
    return { kind: "replay", record: existing };
  }

  saveRequest(record: AutomationRequestRecord): AutomationRequestRecord {
    const parsed = AutomationRequestRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", `自动化请求记录字段无效：${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const next = parsed.data;
    const file = this.requestFile(next.requestId);
    const existing = this.getRequest(next.requestId);
    if (existing) {
      if (existing.payloadDigest !== next.payloadDigest || stableJson(existing.scope) !== stableJson(next.scope)) {
        throw new RuntimeError("INVALID_STATE", "请求冲突：requestId 重放内容不一致");
      }
      return existing;
    }
    atomicWriteJson(file, next);
    return next;
  }
}

/** Compute the canonical payload digest used by request idempotency records. */
export function automationPayloadDigest(payload: unknown): string {
  return sha256(stableJson(payload));
}
