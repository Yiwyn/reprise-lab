import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { extractText, normalizeUsage, parseSessionEntriesJsonl, titleFromEntries } from "../src/sessions/entries.js";

const jsonl = [
  JSON.stringify({ type: "session", version: 3, id: "sid", cwd: "/w" }),
  JSON.stringify({ type: "model_change", id: "m1", parentId: null, provider: "p", modelId: "x" }),
  JSON.stringify({
    type: "message",
    id: "sys",
    parentId: "m1",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "system", content: "", sections: { preamble: "x" }, toolsAdded: [] },
  }),
  JSON.stringify({
    type: "message",
    id: "u1",
    parentId: "sys",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text: "Fix the build please" }], timestamp: 1767225601000 },
  }),
  JSON.stringify({
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "assistant",
      provider: "mockllm",
      model: "mock-1",
      api: "openai-completions",
      content: [
        { type: "thinking", thinking: "Let me check", thinkingSignature: "reasoning_content" },
        { type: "text", text: "Running a command" },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
      ],
      usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.002 } },
      stopReason: "toolUse",
      durationMs: 1234,
      timestamp: 1767225602000,
    },
  }),
  JSON.stringify({
    type: "message",
    id: "t1",
    parentId: "a1",
    timestamp: "2026-01-01T00:00:03.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "bash",
      content: [{ type: "text", text: "file.txt\n" }],
      isError: false,
      durationMs: 42,
      timestamp: 1767225603000,
    },
  }),
  JSON.stringify({ type: "custom", id: "c1", parentId: "t1", customType: "sidecar", data: { x: 1 } }),
  JSON.stringify({
    type: "compaction",
    id: "cmp",
    parentId: "t1",
    timestamp: "2026-01-01T00:00:04.000Z",
    summary: "Earlier the user asked to fix the build.",
    firstKeptEntryId: "u1",
    tokensBefore: 1000,
  }),
].join("\n");

describe("session entries", () => {
  it("normalizes user/assistant/tool/compaction entries and skips system/custom", () => {
    const views = parseSessionEntriesJsonl(jsonl);
    expect(views.map((v) => [v.id, v.author])).toEqual([
      ["u1", "user"],
      ["a1", "assistant"],
      ["t1", "tool"],
      ["cmp", "summary"],
    ]);
    const u = views[0];
    expect(u.blocks).toEqual([{ type: "text", text: "Fix the build please" }]);

    const a = views[1];
    expect(a.blocks.map((b) => b.type)).toEqual(["thinking", "text", "tool_call"]);
    expect(a.meta?.model).toBe("mock-1");
    expect(a.meta?.usage).toEqual({ input: 10, output: 5, cacheRead: undefined, cacheWrite: undefined, totalTokens: 15, cost: 0.002 });
    expect(a.meta?.stopReason).toBe("toolUse");
    expect(a.meta?.durationMs).toBe(1234);
    expect(a.blocks[2]).toMatchObject({ type: "tool_call", id: "call_1", name: "bash", arguments: { command: "ls" } });

    const t = views[2];
    expect(t.blocks[0]).toMatchObject({ type: "tool_result", toolCallId: "call_1", toolName: "bash", content: "file.txt\n", isError: false, durationMs: 42 });
    expect(t.meta?.isError).toBe(false);
    expect(t.meta?.durationMs).toBe(42);

    const c = views[3];
    expect(c.blocks[0]).toEqual({ type: "summary", summary: "Earlier the user asked to fix the build." });
  });

  it("derives a session title from the first user message", () => {
    const views = parseSessionEntriesJsonl(jsonl);
    expect(titleFromEntries(views)).toBe("Fix the build please");
    expect(titleFromEntries([])).toBeNull();
    const long = titleFromEntries([{ id: "u", parentId: null, ts: 0, author: "user", blocks: [{ type: "text", text: "x".repeat(100) }] }]);
    expect(long?.endsWith("…")).toBe(true);
    expect(long?.length).toBe(61);
  });

  it("handles helpers", () => {
    expect(extractText("abc")).toBe("abc");
    expect(extractText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\n[image]\nb");
    expect(normalizeUsage({ input: 1, output: 2, cost: 0.5 })).toMatchObject({ input: 1, output: 2, cost: 0.5 });
    expect(normalizeUsage(null)).toBeUndefined();
    expect(parseSessionEntriesJsonl("not json\n" + jsonl)).toHaveLength(4);
  });

  it("maps user image parts to image blocks and reports inline images for persistence", () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const expectedId = crypto.createHash("sha256").update(png).digest("hex");
    const withImages = [
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "what is in this picture?" },
            { type: "image", data: png.toString("base64"), mimeType: "image/png" },
          ],
          timestamp: 1767225601000,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: " " }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }],
          timestamp: 1767225602000,
        },
      }),
    ].join("\n");
    const seen: Array<{ attachmentId: string; mimeType: string; data: string }> = [];
    const views = parseSessionEntriesJsonl(withImages, (img) => seen.push(img));
    expect(views[0].blocks).toEqual([
      { type: "text", text: "what is in this picture?" },
      { type: "image", attachmentId: expectedId, mimeType: "image/png" },
    ]);
    // whitespace placeholder text from image-only turns is hidden
    expect(views[1].blocks).toEqual([{ type: "image", attachmentId: expectedId, mimeType: "image/png" }]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ attachmentId: expectedId, mimeType: "image/png", data: png.toString("base64") });
    expect(titleFromEntries(views)).toBe("what is in this picture?");
    expect(titleFromEntries([views[1]])).toBe("[图片]");
  });

  it("compacts SDK-expanded /skill blocks back to /skill:<name> for display", () => {
    const expanded = [
      JSON.stringify({ type: "session", version: 3, id: "sid", cwd: "/w" }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: '<skill name="demo-skill" location="/w/.pi/skills/demo-skill/SKILL.md">\nReferences are relative to /w/.pi/skills/demo-skill.\n\n# Demo body\n</skill>\n\nplease summarize',
            },
          ],
          timestamp: 1767225601000,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: '<skill name="demo-skill" location="/x">\nbody\n</skill>' }],
          timestamp: 1767225602000,
        },
      }),
    ].join("\n");
    const views = parseSessionEntriesJsonl(expanded);
    expect(views[0].blocks).toEqual([{ type: "text", text: "/skill:demo-skill please summarize" }]);
    expect(views[1].blocks).toEqual([{ type: "text", text: "/skill:demo-skill" }]);
  });
});
