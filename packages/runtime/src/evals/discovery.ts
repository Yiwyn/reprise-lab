import { createHash } from "node:crypto";
import type { EvalDiscoveryEvidence } from "@reprise-lab/protocol";

/**
 * Pilot heuristic: explicit user corrections that open a turn, in Chinese or English.
 * Kept intentionally small; matching is literal and not a semantic judgement.
 */
const CORRECTION_OPENING =
  /^(?:(?:不对|不是这样|不是这个意思|错了|你(?:理解错|看错|搞错|弄错)了)(?:[啊呀吧]|[，,。！!.;；\s]|$)|(?:no|nope)[,，]?\s*(?:that(?:'s| is)\s*)?(?:wrong|incorrect)\b|you(?:'re| are)\s*wrong\b|you misunderstood\b)/i;

// Only the current live run contributes evidence. Never inspect session archives.
export class DiscoveryRun {
  private readonly failures = new Map<string, string[]>();

  constructor(readonly runId: string, private readonly observedAt = Date.now()) {}

  recordFailure(tool: string, callId: string): void {
    const calls = this.failures.get(tool) ?? [];
    if (calls.length < 2 && !calls.includes(callId)) calls.push(callId);
    this.failures.set(tool, calls);
  }

  evidence(texts: string[]): EvalDiscoveryEvidence | undefined {
    const correction = texts.map(text => text.trim()).find(text => CORRECTION_OPENING.test(text));
    if (correction) {
      const fingerprint = createHash("sha256").update(correction.toLowerCase().replace(/\s+/g, " ")).digest("hex");
      return { kind: "correction", runId: this.runId, observedAt: this.observedAt, fingerprint };
    }
    for (const [tool, callIds] of this.failures) {
      if (callIds.length === 2) return { kind: "tool_failures", runId: this.runId, observedAt: this.observedAt, fingerprint: `tool:${tool}`, tool, callIds };
    }
    return undefined;
  }
}
