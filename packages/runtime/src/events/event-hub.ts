import type { SessionEvent, SessionEventInput } from "@reprise-lab/protocol";
import type { Subscription } from "../types.js";

interface PendingDelta {
  messageId: string;
  channel: "text" | "thinking";
  text: string;
}

interface Channel {
  seq: number;
  ring: SessionEvent[];
  listeners: Set<(event: SessionEvent) => void>;
  pendingDeltas: PendingDelta[];
  timer: ReturnType<typeof setTimeout> | null;
}

export interface EventHubOptions {
  ringSize?: number;
  deltaFlushMs?: number;
  onEvent?: (event: SessionEvent) => void;
}

const DEFAULT_RING_SIZE = 1000;
const DEFAULT_DELTA_FLUSH_MS = 50;

/**
 * Per-session ordered event channel:
 * - assigns monotonic seq per session
 * - coalesces message.delta events on a short timer (flushes before any non-delta event)
 * - keeps a ring buffer so subscribers can resume with afterSeq
 */
export class EventHub {
  private readonly channels = new Map<string, Channel>();
  private readonly ringSize: number;
  private readonly deltaFlushMs: number;
  private readonly onEvent?: (event: SessionEvent) => void;

  constructor(options: EventHubOptions = {}) {
    this.ringSize = options.ringSize ?? DEFAULT_RING_SIZE;
    this.deltaFlushMs = options.deltaFlushMs ?? DEFAULT_DELTA_FLUSH_MS;
    this.onEvent = options.onEvent;
  }

  private channel(sessionId: string): Channel {
    let ch = this.channels.get(sessionId);
    if (!ch) {
      ch = { seq: 0, ring: [], listeners: new Set(), pendingDeltas: [], timer: null };
      this.channels.set(sessionId, ch);
    }
    return ch;
  }

  emit(sessionId: string, draft: SessionEventInput): void {
    const ch = this.channel(sessionId);
    if (draft.type === "message.delta") {
      const payload = draft.payload;
      const last = ch.pendingDeltas[ch.pendingDeltas.length - 1];
      if (last && last.messageId === payload.messageId && last.channel === payload.channel) {
        last.text += payload.delta;
      } else {
        ch.pendingDeltas.push({ messageId: payload.messageId, channel: payload.channel, text: payload.delta });
      }
      if (!ch.timer) {
        ch.timer = setTimeout(() => this.flush(sessionId), this.deltaFlushMs);
      }
      return;
    }
    this.flush(sessionId);
    this.publish(sessionId, draft);
  }

  flush(sessionId: string): void {
    const ch = this.channels.get(sessionId);
    if (!ch) return;
    if (ch.timer) {
      clearTimeout(ch.timer);
      ch.timer = null;
    }
    if (ch.pendingDeltas.length === 0) return;
    const deltas = ch.pendingDeltas.splice(0, ch.pendingDeltas.length);
    for (const d of deltas) {
      this.publish(sessionId, {
        type: "message.delta",
        payload: { messageId: d.messageId, channel: d.channel, delta: d.text },
      });
    }
  }

  private publish(sessionId: string, draft: SessionEventInput): void {
    const ch = this.channel(sessionId);
    const seq = ++ch.seq;
    const event = { seq, ts: Date.now(), sessionId, ...draft } as unknown as SessionEvent;
    ch.ring.push(event);
    if (ch.ring.length > this.ringSize) ch.ring.shift();
    try {
      this.onEvent?.(event);
    } catch {
      // listeners must never break the event flow
    }
    for (const listener of ch.listeners) {
      try {
        listener(event);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  subscribe(sessionId: string, afterSeq: number, listener: (event: SessionEvent) => void): Subscription {
    const ch = this.channel(sessionId);
    if (afterSeq > ch.seq) {
      // Client sequence is ahead of this channel (e.g. runtime restarted): force a snapshot.
      return { unsubscribe: () => {}, needSnapshot: true, replayed: 0 };
    }
    if (afterSeq < ch.seq) {
      const oldest = ch.ring[0]?.seq ?? ch.seq + 1;
      if (afterSeq < oldest - 1) {
        // Buffer no longer covers the gap: caller must refetch a snapshot and resubscribe.
        return { unsubscribe: () => {}, needSnapshot: true, replayed: 0 };
      }
      let replayed = 0;
      for (const event of ch.ring) {
        if (event.seq > afterSeq) {
          try {
            listener(event);
          } catch {
            // ignore
          }
          replayed++;
        }
      }
      ch.listeners.add(listener);
      return { unsubscribe: () => ch.listeners.delete(listener), needSnapshot: false, replayed };
    }
    ch.listeners.add(listener);
    return { unsubscribe: () => ch.listeners.delete(listener), needSnapshot: false, replayed: 0 };
  }

  lastSeq(sessionId: string): number {
    return this.channels.get(sessionId)?.seq ?? 0;
  }

  disposeSession(sessionId: string): void {
    const ch = this.channels.get(sessionId);
    if (!ch) return;
    if (ch.timer) clearTimeout(ch.timer);
    ch.listeners.clear();
    this.channels.delete(sessionId);
  }

  disposeAll(): void {
    for (const id of [...this.channels.keys()]) this.disposeSession(id);
  }
}
