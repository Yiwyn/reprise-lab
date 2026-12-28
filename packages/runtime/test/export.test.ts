import { describe, expect, it } from "vitest";
import type { SessionSnapshot } from "@reprise-lab/protocol";
import { renderSessionMarkdown } from "../src/sessions/export.js";

const snapshot: SessionSnapshot = {
  info: { id: "s1", title: "导出测试", createdAt: 0, updatedAt: 1000, model: "mockllm/mock-1" },
  entries: [
    { id: "u1", parentId: null, ts: 1, author: "user", blocks: [{ type: "text", text: "hello" }] },
    {
      id: "a1",
      parentId: "u1",
      ts: 2,
      author: "assistant",
      blocks: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "running tool" },
        { type: "tool_call", id: "c1", name: "bash", arguments: { command: "ls" } },
      ],
      meta: { model: "mock-1" },
    },
    {
      id: "t1",
      parentId: "a1",
      ts: 3,
      author: "tool",
      blocks: [{ type: "tool_result", toolCallId: "c1", toolName: "bash", content: "a.txt\n```x```", isError: false }],
    },
    { id: "cmp", parentId: "t1", ts: 4, author: "summary", blocks: [{ type: "summary", summary: "之前聊了 hello。" }] },
    { id: "u2", parentId: "cmp", ts: 5, author: "user", blocks: [{ type: "text", text: "" }] },
    {
      id: "u3",
      parentId: "u2",
      ts: 6,
      author: "user",
      blocks: [{ type: "image", attachmentId: "abc123", mimeType: "image/png" }],
    },
  ],
  lastSeq: 0,
  runStatus: "idle",
  pendingPermissions: [],
  queuedMessages: [],
  usage: null,
};

describe("renderSessionMarkdown", () => {
  it("renders header, messages, tool calls/results, summary and fences safely", () => {
    const md = renderSessionMarkdown(snapshot);
    expect(md.startsWith("# 导出测试\n")).toBe(true);
    expect(md).toContain("- 会话 ID：`s1`");
    expect(md).toContain("- 当前模型：`mockllm/mock-1`");
    expect(md).toContain("## 用户\n\nhello");
    expect(md).toContain("## 助手（mock-1）");
    expect(md).toContain("<summary>思考过程</summary>");
    expect(md).toContain("**工具调用：`bash`**");
    expect(md).toContain('"command": "ls"');
    expect(md).toContain("**工具结果：`bash`**");
    // a fence containing ``` must be longer than the embedded run
    expect(md).toContain("````\na.txt\n```x```\n````");
    expect(md).toContain("**上下文压缩摘要**\n\n之前聊了 hello。");
    // empty user entries are skipped; image-only user entries render an attachment reference
    expect(md.match(/## 用户/g)).toHaveLength(2);
    expect(md).toContain("![图片附件](attachment:abc123)");
  });

  it("falls back to a placeholder title", () => {
    const md = renderSessionMarkdown({ ...snapshot, info: { ...snapshot.info, title: null, model: null } });
    expect(md.startsWith("# 未命名会话\n")).toBe(true);
    expect(md).not.toContain("当前模型");
  });
});
