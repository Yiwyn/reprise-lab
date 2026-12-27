import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { SessionEvent } from "@reprise-lab/protocol";

const SIDECAR_EVENT_TYPES = new Set<SessionEvent["type"]>([
  "run.started",
  "tool.started",
  "tool.completed",
  "permission.requested",
  "permission.resolved",
  "usage.updated",
  "compaction.started",
  "compaction.completed",
  "run.completed",
  "error",
  "session.updated",
  "memory.written",
]);

/**
 * Append-only runtime telemetry. Message content is NOT duplicated here — the pi
 * session JSONL is the source of truth for the conversation (ADR-001 A5).
 */
export class SidecarWriter {
  private chains = new Map<string, Promise<void>>();

  constructor(private readonly dir: string) {}

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  shouldRecord(event: SessionEvent): boolean {
    return SIDECAR_EVENT_TYPES.has(event.type);
  }

  record(sessionId: string, event: SessionEvent): void {
    if (!this.shouldRecord(event)) return;
    const line =
      JSON.stringify({
        v: 1,
        sessionId,
        seq: event.seq,
        ts: event.ts,
        kind: event.type,
        payload: event.payload,
        ...(event.entryId ? { entryId: event.entryId } : {}),
      }) + "\n";
    const file = path.join(this.dir, `${sessionId}.jsonl`);
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(() => appendFile(file, line, "utf8"))
      .catch(() => {
        // sidecar failures must never break the runtime
      });
    this.chains.set(sessionId, next);
  }

  async flush(): Promise<void> {
    await Promise.all([...this.chains.values()]);
  }
}
