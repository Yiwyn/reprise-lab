import { describe, expect, it } from "vitest";
import type { SessionEvent, SessionSnapshot } from "@reprise-lab/protocol";
import { applySessionEvent, deriveRunStatus, deriveSessionTitle, initialSessionState, stateFromSnapshot } from "./reducer";

let seq = 0;
function ev<T extends SessionEvent["type"]>(type: T, payload: Extract<SessionEvent, { type: T }>["payload"], extra: Partial<SessionEvent> = {}): SessionEvent {
  return { seq: ++seq, ts: 1000 + seq, sessionId: "s1", type, payload, ...extra } as SessionEvent;
}

const snapshot: SessionSnapshot = {
  info: { id: "s1", title: null, createdAt: 1, updatedAt: 1, model: "mockllm/mock-1" },
  entries: [{ id: "e1", parentId: null, ts: 1, author: "user", blocks: [{ type: "text", text: "hi" }] }],
  lastSeq: 0,
  runStatus: "idle",
  pendingPermissions: [],
  queuedMessages: [],
  usage: null,
};

describe("session reducer", () => {
  it("builds streaming text/thinking deltas into a single message and then replaces with completed entry", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("run.started", { runId: "r1", model: "mockllm/mock-1" }));
    expect(s.runStatus).toBe("running");
    s = applySessionEvent(s, ev("message.delta", { messageId: "m1", channel: "thinking", delta: "think " }));
    s = applySessionEvent(s, ev("message.delta", { messageId: "m1", channel: "thinking", delta: "more" }));
    s = applySessionEvent(s, ev("message.delta", { messageId: "m1", channel: "text", delta: "Hel" }));
    s = applySessionEvent(s, ev("message.delta", { messageId: "m1", channel: "text", delta: "lo" }));
    expect(s.streaming).toEqual({ messageId: "m1", text: "Hello", thinking: "think more" });
    s = applySessionEvent(
      s,
      ev("message.completed", {
        messageId: "m1",
        blocks: [
          { type: "thinking", thinking: "think more" },
          { type: "text", text: "Hello" },
        ],
        meta: { model: "mock-1", provider: "mockllm", stopReason: "stop" },
      }),
    );
    expect(s.streaming).toBeNull();
    expect(s.entries).toHaveLength(2);
    expect(s.entries[1].author).toBe("assistant");
    s = applySessionEvent(s, ev("run.completed", { runId: "r1", stopReason: "completed" }));
    expect(s.runStatus).toBe("idle");
  });

  it("drops duplicate or out-of-order seq events", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    const e = ev("user.message", { text: "once" });
    s = applySessionEvent(s, e);
    const again = applySessionEvent(s, e);
    expect(again.entries).toHaveLength(s.entries.length);
    expect(again).toBe(s);
  });

  it("tracks tool lifecycle and pairs with permission requests", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("run.started", { runId: "r1", model: null }));
    s = applySessionEvent(s, ev("tool.started", { callId: "c1", tool: "bash", args: { command: "ls" } }));
    expect(s.tools.c1.status).toBe("running");
    s = applySessionEvent(s, ev("permission.requested", { requestId: "p1", tool: "bash", args: { command: "ls" }, summary: "执行命令：ls" }));
    expect(deriveRunStatus(s)).toBe("awaiting_permission");
    s = applySessionEvent(s, ev("permission.resolved", { requestId: "p1", decision: "allow" }));
    expect(deriveRunStatus(s)).toBe("running");
    s = applySessionEvent(s, ev("tool.completed", { callId: "c1", tool: "bash", content: "ok", isError: false, durationMs: 5 }));
    expect(s.tools.c1.status).toBe("done");
    expect(s.tools.c1.content).toBe("ok");
    s = applySessionEvent(s, ev("run.completed", { runId: "r1", stopReason: "completed" }));
    expect(deriveRunStatus(s)).toBe("idle");
  });

  it("finalizes streaming and running tools as aborted on run.completed(aborted)", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("run.started", { runId: "r1", model: null }));
    s = applySessionEvent(s, ev("message.delta", { messageId: "m1", channel: "text", delta: "partial" }));
    s = applySessionEvent(s, ev("tool.started", { callId: "c1", tool: "bash", args: {} }));
    s = applySessionEvent(s, ev("run.completed", { runId: "r1", stopReason: "aborted" }));
    expect(s.streaming).toBeNull();
    expect(s.entries[s.entries.length - 1].blocks[0]).toEqual({ type: "text", text: "partial" });
    expect(s.tools.c1.status).toBe("aborted");
    expect(s.runStatus).toBe("idle");
  });

  it("builds user entries with image attachments from user.message events", () => {
    seq = 0;
    let s = stateFromSnapshot({ ...snapshot, entries: [] });
    const id = "b".repeat(64);
    s = applySessionEvent(s, ev("user.message", { text: "", images: [{ attachmentId: id, mimeType: "image/png", name: "a.png" }] }));
    expect(s.entries[0].author).toBe("user");
    expect(s.entries[0].blocks).toEqual([{ type: "image", attachmentId: id, mimeType: "image/png", name: "a.png" }]);
    expect(deriveSessionTitle(s)).toBe("[图片]");
    seq += 1;
    s = applySessionEvent(s, ev("user.message", { text: "look", images: [{ attachmentId: id, mimeType: "image/png" }] }));
    expect(s.entries[1].blocks).toEqual([
      { type: "text", text: "look" },
      { type: "image", attachmentId: id, mimeType: "image/png" },
    ]);
  });

  it("derives title from info.title or the first user message", () => {
    seq = 0;
    let s = stateFromSnapshot({ ...snapshot, info: { ...snapshot.info, title: null }, entries: [] });
    expect(deriveSessionTitle(s)).toBeNull();
    s = applySessionEvent(s, ev("user.message", { text: "first user message" }));
    expect(deriveSessionTitle(s)).toBe("first user message");
    s = stateFromSnapshot({ ...snapshot, info: { ...snapshot.info, title: "server title" } });
    expect(deriveSessionTitle(s)).toBe("server title");
  });

  it("tracks queued messages from snapshot and queue.updated events", () => {
    seq = 0;
    let s = stateFromSnapshot({
      ...snapshot,
      queuedMessages: [{ id: "q1", text: "later", mode: "followUp", ts: 1 }],
    });
    expect(s.queuedMessages).toEqual([{ id: "q1", text: "later", mode: "followUp", ts: 1 }]);
    s = applySessionEvent(
      s,
      ev("queue.updated", {
        items: [
          { id: "q1", text: "later", mode: "steer", ts: 1 },
          { id: "q2", text: "one more", mode: "followUp", ts: 2, images: [{ attachmentId: "a".repeat(64), mimeType: "image/png" }] },
        ],
      }),
    );
    expect(s.queuedMessages.map((q) => `${q.id}:${q.mode}`)).toEqual(["q1:steer", "q2:followUp"]);
    expect(s.queuedMessages[1].images).toHaveLength(1);
    s = applySessionEvent(s, ev("queue.updated", { items: [] }));
    expect(s.queuedMessages).toEqual([]);
  });

  it("records errors and usage", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("usage.updated", { inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: 0.01 }));
    expect(s.usage?.totalTokens).toBe(15);
    expect(s.usage?.cost).toBe(0.01);
    s = applySessionEvent(
      s,
      ev("usage.updated", {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        contextTokens: 15,
        contextWindow: 1000,
        contextPercent: 1.5,
      }),
    );
    expect(s.usage?.contextPercent).toBe(1.5);
    expect(s.usage?.contextWindow).toBe(1000);
    s = applySessionEvent(s, ev("run.completed", { runId: "r1", stopReason: "error", error: { code: "KERNEL_ERROR", message: "boom" } }));
    expect(s.lastError).toBe("boom");
    s = applySessionEvent(s, ev("run.started", { runId: "r2", model: null }));
    expect(s.lastError).toBeNull();
  });

  it("tracks compaction lifecycle and appends a summary divider", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("compaction.started", { reason: "manual" }));
    expect(s.compacting).toBe("manual");
    s = applySessionEvent(
      s,
      ev("compaction.completed", { reason: "manual", aborted: false, summary: "摘要内容", tokensBefore: 500, tokensAfter: 80 }),
    );
    expect(s.compacting).toBeNull();
    expect(s.entries[s.entries.length - 1]).toMatchObject({
      author: "summary",
      blocks: [{ type: "summary", summary: "摘要内容" }],
    });
    s = applySessionEvent(s, ev("compaction.started", { reason: "manual" }));
    s = applySessionEvent(s, ev("compaction.completed", { reason: "manual", aborted: false, errorMessage: "Compaction failed: 太小" }));
    expect(s.compacting).toBeNull();
    expect(s.lastError).toBe("Compaction failed: 太小");
  });

  it("applies title and model updates from session.updated", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("session.updated", { title: "新标题" }));
    expect(s.info?.title).toBe("新标题");
    s = applySessionEvent(s, ev("session.updated", { model: "mockllm/mock-2" }));
    expect(s.info?.model).toBe("mockllm/mock-2");
    expect(s.info?.title).toBe("新标题");
  });

  it("replaces the synthetic live reply id with the persisted stable entryId and runId", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("run.started", { runId: "run_1", model: "mockllm/mock-1" }));
    s = applySessionEvent(s, ev("message.delta", { messageId: "m_1", channel: "text", delta: "先查一下" }));
    s = applySessionEvent(
      s,
      ev("message.completed", {
        messageId: "m_1",
        blocks: [
          { type: "text", text: "先查一下" },
          { type: "tool_call", id: "c1", name: "read", arguments: {} },
        ],
        meta: {},
      }),
    );
    s = applySessionEvent(s, ev("message.delta", { messageId: "m_2", channel: "text", delta: "最终回答" }));
    s = applySessionEvent(
      s,
      ev("message.completed", { messageId: "m_2", blocks: [{ type: "text", text: "最终回答" }], meta: { stopReason: "stop" } }),
    );
    expect(s.entries.filter((e) => e.author === "assistant").every((e) => !e.runId)).toBe(true);
    s = applySessionEvent(s, ev("run.completed", { runId: "run_1", stopReason: "completed", replyEntryId: "entry_stable_1" }));
    const assistants = s.entries.filter((e) => e.author === "assistant");
    expect(assistants[0]).toMatchObject({ id: "m_1" });
    expect(assistants[0]?.runId).toBeUndefined();
    expect(assistants[1]).toMatchObject({ id: "entry_stable_1", runId: "run_1" });
    expect(s.entries.filter((e) => e.id === "entry_stable_1")).toHaveLength(1);
  });

  it("carries usage from snapshot", () => {
    const s = stateFromSnapshot({
      ...snapshot,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, contextTokens: 120, contextWindow: 128000, contextPercent: 0.09 },
    });
    expect(s.usage?.contextWindow).toBe(128000);
    expect(s.usage?.totalTokens).toBe(120);
    expect(s.compacting).toBeNull();
  });

  it("attaches the runId to the final assistant reply even when no persisted replyEntryId is announced", () => {
    seq = 0;
    let s = stateFromSnapshot(snapshot);
    s = applySessionEvent(s, ev("run.started", { runId: "run_a", model: null }));
    s = applySessionEvent(
      s,
      ev("message.completed", {
        messageId: "m_1",
        blocks: [
          { type: "text", text: "先查一下" },
          { type: "tool_call", id: "c1", name: "read", arguments: {} },
        ],
        meta: {},
      }),
    );
    s = applySessionEvent(s, ev("message.completed", { messageId: "m_2", blocks: [{ type: "text", text: "最终回答" }], meta: {} }));
    s = applySessionEvent(s, ev("run.completed", { runId: "run_a", stopReason: "completed" }));
    const assistants = s.entries.filter((e) => e.author === "assistant");
    expect(assistants[0]?.runId).toBeUndefined();
    expect(assistants[1]).toMatchObject({ id: "m_2", runId: "run_a" });

    // A later run's completion must not overwrite an earlier run's bound reply.
    s = applySessionEvent(s, ev("run.started", { runId: "run_b", model: null }));
    s = applySessionEvent(s, ev("run.completed", { runId: "run_b", stopReason: "aborted" }));
    const after = s.entries.filter((e) => e.author === "assistant");
    expect(after[1]).toMatchObject({ id: "m_2", runId: "run_a" });
  });

  it("keeps persisted runId from snapshot entries for run-scoped experience use", () => {
    const s = stateFromSnapshot({
      ...snapshot,
      entries: [
        ...snapshot.entries,
        { id: "entry_reply", parentId: null, ts: 2, author: "assistant", blocks: [{ type: "text", text: "答案" }], runId: "run_x" },
      ],
    });
    expect(s.entries.find((e) => e.id === "entry_reply")?.runId).toBe("run_x");
  });
});
