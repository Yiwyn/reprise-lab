import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntryView } from "@reprise-lab/protocol";
import { selectAnalysisScope, turnOrdinalForEntryId } from "../src/evals/analyze.js";
import { createM7Harness, textReply, type M7Harness } from "./helpers/m7-harness.js";

const harnesses: M7Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

function user(id: string, text: string, ts: number): SessionEntryView {
  return { id, parentId: null, ts, author: "user", blocks: [{ type: "text", text }] };
}

function assistant(id: string, text: string, ts: number, parentId: string | null = null): SessionEntryView {
  return { id, parentId, ts, author: "assistant", blocks: [{ type: "text", text }] };
}

const ANALYSIS = JSON.stringify({ summary: "demo", findings: [] });

describe("M7 rework P0-1 analysis scope", () => {
  it("keeps diagnosis prompt/tasks/provenance within the selected turnRange", async () => {
    let sent = "";
    let calls = 0;
    const h = createM7Harness({
      handler: (input) => {
        calls += 1;
        sent = input.prompt;
        return textReply(ANALYSIS);
      },
    });
    harnesses.push(h);
    const scenario = h.scenarios.create({ id: "scope", name: "Scope", model: "mock/mock-1" });
    const entries: SessionEntryView[] = [
      user("u1", "BEFORE_ENABLE_MARKER", 10),
      assistant("a1", "old reply", 20, "u1"),
      user("u2", "SELECTED_MARKER", 30),
      { id: "t2", parentId: "u2", ts: 35, author: "tool", blocks: [{ type: "tool_result", toolCallId: "c1", toolName: "read", content: "TOOL_RESULT_IN_SCOPE", isError: false }] },
      assistant("a2", "selected reply", 40, "u2"),
      user("u3", "AFTER_SELECTION_MARKER", 50),
      assistant("a3", "after reply", 60, "u3"),
    ];
    const diagnosis = await h.center.analyzeSession({
      input: { sessionId: "s1", turnRange: { from: 2, to: 2 } },
      scenario,
      entries,
      sessionId: "s1",
    });
    expect(calls).toBe(1);
    expect(sent).toContain("SELECTED_MARKER");
    expect(sent).toContain("TOOL_RESULT_IN_SCOPE");
    expect(sent).not.toContain("BEFORE_ENABLE_MARKER");
    expect(sent).not.toContain("AFTER_SELECTION_MARKER");
    expect(diagnosis.source.entryIds).toEqual(["u2", "t2", "a2"]);
    expect(diagnosis.taskDrafts ?? []).toEqual([]);
  });

  it("keeps timeRange scope isolated, excludes out-of-range turns and makes zero calls for an empty range", async () => {
    let sent = "";
    let calls = 0;
    const h = createM7Harness({
      handler: (input) => {
        calls += 1;
        sent = input.prompt;
        return textReply(ANALYSIS);
      },
    });
    harnesses.push(h);
    const scenario = h.scenarios.create({ id: "scope2", name: "Scope 2", model: "mock/mock-1" });
    const entries: SessionEntryView[] = [
      user("u1", "BEFORE_TIME_MARKER", 100),
      assistant("a1", "old reply", 110, "u1"),
      user("u2", "SELECTED_TIME_MARKER", 200),
      assistant("a2", "selected reply", 210, "u2"),
      user("u3", "AFTER_TIME_MARKER", 300),
      assistant("a3", "after reply", 310, "u3"),
    ];
    await h.center.analyzeSession({
      input: { sessionId: "s1", timeRange: { from: 190, to: 220 } },
      scenario,
      entries,
      sessionId: "s1",
    });
    expect(calls).toBe(1);
    expect(sent).toContain("SELECTED_TIME_MARKER");
    expect(sent).not.toContain("BEFORE_TIME_MARKER");
    expect(sent).not.toContain("AFTER_TIME_MARKER");
    expect(selectAnalysisScope(entries, { timeRange: { from: 190, to: 220 } }).entryIds).toEqual(["u2", "a2"]);
    // Out-of-range selection fails before any model call.
    await expect(
      h.center.analyzeSession({
        input: { sessionId: "s1", turnRange: { from: 9, to: 9 } },
        scenario,
        entries,
        sessionId: "s1",
      }),
    ).rejects.toThrow(/所选范围|没有可用/);
    expect(calls).toBe(1);
  });

  it("keeps disjoint time hits numbered and drops the intervening turn from prompts, context and calibration", async () => {
    let sent = "";
    const h = createM7Harness({ handler: input => {
      sent = input.prompt;
      return textReply(JSON.stringify({ summary: "demo", findings: [{
        turnIndex: 3, category: "prompt", rootCause: "missing result", suggestion: "include result",
        confidence: 0.9, evidence: [{ entryId: "a3", excerpt: "third reply" }], expectation: "GOOD",
        positiveExample: { finalText: "GOOD", toolCalls: [] },
      }] }));
    } });
    harnesses.push(h);
    const scenario = h.scenarios.create({ id: "window", name: "Window", model: "mock/mock-1" });
    const entries = [
      user("u1", "first", 200), assistant("a1", "first reply", 201),
      user("u2", "EXCLUDED_QUESTION", 500), assistant("a2", "EXCLUDED_REPLY", 501),
      user("u3", "third", 210), assistant("a3", "third reply", 211),
    ];
    const diagnosis = await h.center.analyzeSession({
      input: { sessionId: "s1", timeRange: { from: 190, to: 220 } }, scenario, entries, sessionId: "s1",
    });
    expect(diagnosis.source.entryIds).toEqual(["u1", "a1", "u3", "a3"]);
    expect(sent).toContain("第 3 轮 · 用户");
    expect(sent).not.toContain("EXCLUDED");
    expect(diagnosis.taskDrafts).toMatchObject([{
      id: "turn-3", prompt: "third", calibration: { negative: { finalText: "third reply" } },
    }]);
    expect(JSON.stringify(diagnosis.taskDrafts)).not.toContain("EXCLUDED");
  });

  it("maps automatic discovery evidence entryIds to the owning original turn (including tool results)", () => {
    const entries: SessionEntryView[] = [
      user("u1", "BEFORE_ENABLE_MARKER", 10),
      assistant("a1", "old reply", 20, "u1"),
      user("u2", "SELECTED_MARKER", 30),
      { id: "t2", parentId: "u2", ts: 35, author: "tool", blocks: [{ type: "tool_result", toolCallId: "c1", toolName: "read", content: "TOOL_RESULT_IN_SCOPE", isError: false }] },
      assistant("a2", "selected reply", 40, "u2"),
      user("u3", "AFTER_SELECTION_MARKER", 50),
    ];
    expect(turnOrdinalForEntryId(entries, "u2")).toBe(2);
    expect(turnOrdinalForEntryId(entries, "t2")).toBe(2);
    expect(turnOrdinalForEntryId(entries, "a2")).toBe(2);
    expect(turnOrdinalForEntryId(entries, "a1")).toBe(1);
    expect(turnOrdinalForEntryId(entries, "missing")).toBeNull();
    const scope = selectAnalysisScope(entries, { turnRange: { from: 2, to: 2 } });
    expect(scope.entryIds).toEqual(["u2", "t2", "a2"]);
    expect(scope.originalOrdinals.get(0)).toBe(2);
    expect(scope.entries.map((e) => e.id)).not.toContain("u3");
  });
});
