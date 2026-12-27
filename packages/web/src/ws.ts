import type { ClientFrame, ServerFrame, SessionCommand, SessionEvent, SubscribeResult } from "@reprise-lab/protocol";
import { getToken } from "./api";

export type ConnectionStatus = "connected" | "reconnecting" | "offline";
type EventListener = (event: SessionEvent) => void;
type ConnListener = (status: ConnectionStatus) => void;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error & { code?: string }) => void;
  timer: number;
}

const REQUEST_TIMEOUT_MS = 15_000;

export class WsClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private eventListeners = new Set<EventListener>();
  private connListeners = new Set<ConnListener>();
  private openWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private seq = 0;
  private retry = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private started = false;
  private unauthorizedHandler: (() => void) | undefined;
  private status: ConnectionStatus = "offline";

  setUnauthorizedHandler(fn: (() => void) | undefined): void {
    this.unauthorizedHandler = fn;
  }

  connect(): void {
    if (this.started && (this.ws || this.reconnectTimer !== null)) return;
    this.started = true;
    this.open();
  }

  /** Drops the current socket and opens a fresh one (e.g. after the API Server access key changes). */
  reconnect(): void {
    this.started = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.retry = 0;
    const old = this.ws;
    this.ws = null;
    if (old) {
      try {
        old.close(1000, "reconnect");
      } catch {
        // ignore close errors
      }
    }
    const err = Object.assign(new Error("连接已重置"), { code: "DISCONNECTED" });
    for (const p of this.pending.values()) {
      window.clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const waiter of this.openWaiters.splice(0)) waiter.reject(err);
    this.emitStatus("reconnecting");
    this.open();
  }

  private nextId(): string {
    return `c${++this.seq}`;
  }

  private emitStatus(status: ConnectionStatus): void {
    this.status = status;
    for (const l of this.connListeners) {
      try {
        l(status);
      } catch {
        // ignore
      }
    }
  }

  private open(): void {
    this.reconnectTimer = null;
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const token = getToken();
    const url = `${proto}://${window.location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ""}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.emitStatus("connected");
      for (const waiter of this.openWaiters.splice(0)) waiter.resolve();
      this.pingTimer = window.setInterval(() => {
        this.sendRaw({ id: this.nextId(), type: "ping" });
      }, 20_000);
    };

    ws.onmessage = (ev) => {
      let frame: ServerFrame;
      try {
        frame = JSON.parse(String(ev.data)) as ServerFrame;
      } catch {
        return;
      }
      this.handleFrame(frame);
    };

    ws.onclose = (ev) => {
      // Ignore close events from sockets that were already replaced by reconnect().
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      const err = Object.assign(new Error("连接已断开"), { code: "DISCONNECTED" });
      for (const p of this.pending.values()) {
        window.clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      for (const waiter of this.openWaiters.splice(0)) waiter.reject(err);
      if (ev.code === 4401) {
        this.started = false;
        this.emitStatus("offline");
        this.unauthorizedHandler?.();
        return;
      }
      if (!this.started) {
        this.emitStatus("offline");
        return;
      }
      this.emitStatus("reconnecting");
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose follows
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = Math.min(500 * 2 ** this.retry, 5000);
    this.retry++;
    this.reconnectTimer = window.setTimeout(() => this.open(), delay);
  }

  private handleFrame(frame: ServerFrame): void {
    if (frame.type === "ack") {
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      window.clearTimeout(p.timer);
      if (frame.ok) p.resolve(frame.result);
      else p.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
      return;
    }
    if (frame.type === "event") {
      for (const l of this.eventListeners) {
        try {
          l(frame.event);
        } catch {
          // ignore subscriber errors
        }
      }
    }
    // pong: nothing to do
  }

  private sendRaw(frame: ClientFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private waitForOpen(timeoutMs: number): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    if (!this.started) this.connect();
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        const idx = this.openWaiters.findIndex((w) => w.resolve === wrapped);
        if (idx >= 0) this.openWaiters.splice(idx, 1);
        reject(Object.assign(new Error("连接超时，请稍后重试"), { code: "DISCONNECTED" }));
      }, timeoutMs);
      const wrapped = () => {
        window.clearTimeout(timer);
        resolve();
      };
      const wrappedReject = (err: Error) => {
        window.clearTimeout(timer);
        reject(err);
      };
      this.openWaiters.push({ resolve: wrapped, reject: wrappedReject });
    });
  }

  private request<T>(frame: DistributiveOmit<ClientFrame, "id">, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextId();
    return new Promise<T>((resolve, reject) => {
      const send = () => {
        const timer = window.setTimeout(() => {
          this.pending.delete(id);
          reject(Object.assign(new Error("请求超时"), { code: "TIMEOUT" }));
        }, timeoutMs);
        this.pending.set(id, {
          resolve: (r) => resolve(r as T),
          reject,
          timer,
        });
        if (!this.sendRaw({ ...frame, id } as ClientFrame)) {
          this.pending.delete(id);
          window.clearTimeout(timer);
          reject(Object.assign(new Error("连接已断开"), { code: "DISCONNECTED" }));
        }
      };
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        send();
        return;
      }
      this.waitForOpen(Math.min(timeoutMs, REQUEST_TIMEOUT_MS))
        .then(send)
        .catch((err) => reject(err));
    });
  }

  subscribe(sessionId: string, afterSeq: number): Promise<SubscribeResult> {
    return this.request<SubscribeResult>({ type: "session.subscribe", sessionId, afterSeq });
  }

  unsubscribe(sessionId: string): Promise<void> {
    return this.request<void>({ type: "session.unsubscribe", sessionId });
  }

  command(sessionId: string, command: SessionCommand): Promise<{ accepted: true }> {
    // Compaction waits for the SDK's summarization call (which can hit a real model), so allow longer.
    const slow =
      command.type === "compact" || (command.type === "slash" && command.name.trim().toLowerCase() === "compact");
    return this.request<{ accepted: true }>(
      { type: "session.command", sessionId, command },
      slow ? 180_000 : REQUEST_TIMEOUT_MS,
    );
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnection(listener: ConnListener): () => void {
    this.connListeners.add(listener);
    return () => this.connListeners.delete(listener);
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }
}

export const wsClient = new WsClient();
