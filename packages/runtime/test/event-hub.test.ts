import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@reprise-lab/protocol";
import { EventHub } from "../src/events/event-hub.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("EventHub", () => {
  it("assigns monotonic seq per session and isolates sessions", () => {
    const hub = new EventHub({ deltaFlushMs: 1000 });
    hub.emit("s1", { type: "run.started", payload: { runId: "r1", model: null } });
    hub.emit("s2", { type: "run.started", payload: { runId: "r2", model: null } });
    hub.emit("s1", { type: "user.message", payload: { text: "hi" } });
    expect(hub.lastSeq("s1")).toBe(2);
    expect(hub.lastSeq("s2")).toBe(1);
    expect(hub.lastSeq("unknown")).toBe(0);
    hub.disposeAll();
  });

  it("coalesces message.delta per message/channel and flushes before the next non-delta event", async () => {
    const seen: SessionEvent[] = [];
    const hub = new EventHub({ deltaFlushMs: 20, onEvent: (e) => seen.push(e) });
    hub.emit("s1", { type: "run.started", payload: { runId: "r1", model: null } });
    hub.emit("s1", { type: "message.delta", payload: { messageId: "m1", channel: "text", delta: "Hel" } });
    hub.emit("s1", { type: "message.delta", payload: { messageId: "m1", channel: "text", delta: "lo" } });
    hub.emit("s1", { type: "message.delta", payload: { messageId: "m1", channel: "thinking", delta: "t" } });
    // Nothing published yet beyond run.started
    expect(seen.map((e) => e.type)).toEqual(["run.started"]);

    // A non-delta event forces pending deltas out first, preserving order.
    hub.emit("s1", { type: "run.completed", payload: { runId: "r1", stopReason: "completed" } });
    expect(seen.map((e) => e.type)).toEqual(["run.started", "message.delta", "message.delta", "run.completed"]);
    const deltas = seen.filter((e): e is Extract<SessionEvent, { type: "message.delta" }> => e.type === "message.delta");
    expect(deltas[0].payload).toEqual({ messageId: "m1", channel: "text", delta: "Hello" });
    expect(deltas[1].payload).toEqual({ messageId: "m1", channel: "thinking", delta: "t" });
    expect(seen.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    hub.disposeAll();
  });

  it("flushes coalesced deltas on the timer", async () => {
    const seen: SessionEvent[] = [];
    const hub = new EventHub({ deltaFlushMs: 5, onEvent: (e) => seen.push(e) });
    hub.emit("s1", { type: "message.delta", payload: { messageId: "m1", channel: "text", delta: "a" } });
    hub.emit("s1", { type: "message.delta", payload: { messageId: "m1", channel: "text", delta: "b" } });
    expect(seen).toHaveLength(0);
    await sleep(20);
    expect(seen).toHaveLength(1);
    expect(seen[0].type === "message.delta" && seen[0].payload.delta).toBe("ab");
    hub.disposeAll();
  });

  it("replays buffered events after afterSeq and skips already-seen ones", () => {
    const hub = new EventHub({ deltaFlushMs: 1000 });
    for (let i = 1; i <= 5; i++) {
      hub.emit("s1", { type: "user.message", payload: { text: `m${i}` } });
    }
    const replayed: number[] = [];
    const sub = hub.subscribe("s1", 2, (e) => replayed.push(e.seq));
    expect(sub.needSnapshot).toBe(false);
    expect(sub.replayed).toBe(3);
    expect(replayed).toEqual([3, 4, 5]);
    hub.emit("s1", { type: "user.message", payload: { text: "live" } });
    expect(replayed).toEqual([3, 4, 5, 6]);
    sub.unsubscribe();
    hub.emit("s1", { type: "user.message", payload: { text: "after-unsub" } });
    expect(replayed).toEqual([3, 4, 5, 6]);
    hub.disposeAll();
  });

  it("asks for a snapshot when the ring buffer can no longer cover the gap", () => {
    const hub = new EventHub({ deltaFlushMs: 1000, ringSize: 3 });
    for (let i = 1; i <= 10; i++) hub.emit("s1", { type: "user.message", payload: { text: `m${i}` } });
    const late = hub.subscribe("s1", 2, () => {});
    expect(late.needSnapshot).toBe(true);
    expect(late.replayed).toBe(0);
    // afterSeq == lastSeq is always fine (live tail)
    const live = hub.subscribe("s1", 10, () => {});
    expect(live.needSnapshot).toBe(false);
    hub.disposeAll();
  });

  it("asks for a snapshot when the client seq is ahead of the channel (runtime restart)", () => {
    const hub = new EventHub({ deltaFlushMs: 1000 });
    hub.emit("s1", { type: "user.message", payload: { text: "a" } });
    const stale = hub.subscribe("s1", 42, () => {});
    expect(stale.needSnapshot).toBe(true);
    expect(stale.replayed).toBe(0);
    hub.disposeAll();
  });

  it("does not let a throwing listener break other listeners", () => {
    const hub = new EventHub({ deltaFlushMs: 1000 });
    hub.subscribe("s1", 0, () => {
      throw new Error("boom");
    });
    const seen: number[] = [];
    hub.subscribe("s1", 0, (e) => seen.push(e.seq));
    hub.emit("s1", { type: "user.message", payload: { text: "hi" } });
    expect(seen).toEqual([1]);
    hub.disposeAll();
  });
});
