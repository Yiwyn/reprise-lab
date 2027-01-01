import { createHash } from "node:crypto";
import type { EvalDiscoveryEvidence } from "@reprise-lab/protocol";

/**
 * Pilot heuristic: explicit user corrections that open a turn, in Chinese or English.
 * Kept intentionally small; matching is literal and not a semantic judgement.
 */
const CORRECTION_OPENING =
  /^(?:(?:不对|不是这样|不是这个意思|错了|你(?:理解错|看错|搞错|弄错)了)(?:[啊呀吧]|[，,。！!.;；\s]|$)|(?:no|nope)[,，]?\s*(?:that(?:'s| is)\s*)?(?:wrong|incorrect)\b|you(?:'re| are)\s*wrong\b|you misunderstood\b)/i;

const OBJECT_PATTERNS: readonly RegExp[] = [
  /\b[A-Za-z]{1,12}[-_]\d{1,12}\b/,
  /#[A-Za-z0-9_-]{1,24}\b/,
  /\b\d{5,12}\b/,
];

/**
 * Deterministic normalized business-object identifier (e.g. order A-1 / #123 / 10086).
 * Only the identifier-like token is kept; free text is never stored in discovery records.
 */
export function extractBusinessObject(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text) return null;
  for (const pattern of OBJECT_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0].replace(/^#/, "").toUpperCase();
  }
  return null;
}

/** Deterministic tool failure classes used for grouping and advice-only classification. */
export function classifyToolFailure(content: unknown): string {
  const text = (typeof content === "string" ? content : "").toLowerCase();
  if (/permission|denied|forbidden|unauthorized|not allowed|权限|拒绝/.test(text)) return "permission";
  if (/missing (?:required|parameter)|invalid (?:argument|parameter|input)|required|参数|缺少/.test(text)) return "invalid_arguments";
  if (/timeout|timed out|超时/.test(text)) return "timeout";
  if (/service unavailable|unavailable|503|connection refused|econn|服务不可用|连接失败/.test(text)) return "service_unavailable";
  if (/not found|404|不存在/.test(text)) return "not_found";
  if (/rate limit|429|throttl|限流/.test(text)) return "rate_limited";
  return "tool_error";
}

interface PendingFailure {
  tool: string;
  errorClass: string;
  calls: Array<{ callId: string; objectKey: string | null }>;
}

// Only the current live run contributes evidence. Never inspect session archives.
export class DiscoveryRun {
  private readonly failures = new Map<string, PendingFailure>();
  private readonly toolArgs = new Map<string, unknown>();

  constructor(readonly runId: string, private readonly observedAt = Date.now()) {}

  /** Capture tool arguments while the run is live so failures can be grouped by business object. */
  recordToolStarted(tool: string, callId: string, args?: unknown): void {
    if (tool && callId && args !== undefined) this.toolArgs.set(callId, args);
  }

  recordFailure(
    tool: string,
    callId: string,
    options: { errorClass?: string; objectKey?: string | null } = {},
  ): void {
    const errorClass = (options.errorClass ?? "tool_error").trim().slice(0, 80) || "tool_error";
    const key = `${tool}\0${errorClass}`;
    const existing = this.failures.get(key) ?? { tool, errorClass, calls: [] };
    if (existing.calls.length < 2 && !existing.calls.some((call) => call.callId === callId)) {
      const rawArgs = this.toolArgs.get(callId);
      const objectKey =
        options.objectKey !== undefined
          ? options.objectKey
          : rawArgs !== undefined
            ? extractBusinessObject(typeof rawArgs === "string" ? rawArgs : safeJson(rawArgs))
            : null;
      existing.calls.push({ callId, objectKey: objectKey ? objectKey.toUpperCase() : null });
    }
    this.failures.set(key, existing);
  }

  /** All recognized evidence in one run (correction first, then each tool+failure-class pair). */
  evidences(texts: string[]): EvalDiscoveryEvidence[] {
    const out: EvalDiscoveryEvidence[] = [];
    const correction = texts.map((text) => text.trim()).find((text) => CORRECTION_OPENING.test(text));
    if (correction) {
      const fingerprint = createHash("sha256").update(correction.toLowerCase().replace(/\s+/g, " ")).digest("hex");
      const objectKey = extractBusinessObject(correction);
      out.push({
        kind: "correction",
        runId: this.runId,
        observedAt: this.observedAt,
        fingerprint,
        ...(objectKey ? { objectKey } : {}),
      });
    }
    for (const failure of this.failures.values()) {
      if (failure.calls.length !== 2) continue;
      const [first, second] = failure.calls;
      const sameObject =
        first.objectKey && second.objectKey && first.objectKey === second.objectKey ? first.objectKey : undefined;
      const fingerprint =
        failure.errorClass === "tool_error" ? `tool:${failure.tool}` : `tool:${failure.tool}:${failure.errorClass}`;
      out.push({
        kind: "tool_failures",
        runId: this.runId,
        observedAt: this.observedAt,
        fingerprint,
        tool: failure.tool,
        callIds: [first.callId, second.callId],
        errorClass: failure.errorClass,
        ...(sameObject ? { objectKey: sameObject } : {}),
      });
    }
    return out;
  }

  /** Backwards-compatible single-evidence view (first recognized signal). */
  evidence(texts: string[]): EvalDiscoveryEvidence | undefined {
    return this.evidences(texts)[0];
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
