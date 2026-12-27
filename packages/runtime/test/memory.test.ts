import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MemoryStore,
  deriveMemoryTitle,
  extractRememberContent,
  injectMemoryContext,
  normalizeMemoryTags,
  tokenizeForRecall,
} from "../src/index.js";

let tmp: string;
let agentHome: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "agent-memory-test-"));
  agentHome = path.join(tmp, "agent-home");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function openStore(workspaceId = "w_test", home = agentHome): MemoryStore {
  const store = new MemoryStore({ agentHome: home, workspaceId });
  store.init();
  return store;
}

describe("MemoryStore", () => {
  it("creates Markdown files + SQLite rows and reads them back", () => {
    const store = openStore();
    const rec = store.create({ content: "用户偏好使用深色主题", title: "界面偏好", tags: ["preference", "ui", "preference"], source: "user" });
    expect(rec.id).toMatch(/^mem_/);
    expect(rec.title).toBe("界面偏好");
    expect(rec.tags).toEqual(["preference", "ui"]);
    expect(rec.source).toBe("user");

    const files = readdirSync(store.dir);
    expect(files).toContain(`${rec.id}.md`);
    const raw = readFileSync(path.join(store.dir, `${rec.id}.md`), "utf8");
    expect(raw.startsWith("---\n")).toBe(true);
    expect(raw).toContain('title: "界面偏好"');
    expect(raw).toContain("用户偏好使用深色主题");

    expect(store.get(rec.id)).toEqual(rec);
    expect(store.findByContent("用户偏好使用深色主题")?.id).toBe(rec.id);
    store.dispose();
  });

  it("derives a title from content when omitted", () => {
    const store = openStore();
    const rec = store.create({ content: "\n  项目代号是凤凰，\n第二行忽略", source: "reflection" });
    expect(rec.title).toBe("项目代号是凤凰，");
    expect(deriveMemoryTitle("x".repeat(60)).endsWith("…")).toBe(true);
    expect(deriveMemoryTitle("")).toBe("未命名记忆");
    store.dispose();
  });

  it("lists newest first and filters by query and tag (including Chinese substrings)", () => {
    const store = openStore();
    const a = store.create({ content: "项目代号是凤凰", tags: ["project"], source: "user" });
    const b = store.create({ content: "用户偏好深色主题", tags: ["ui"], source: "tool" });
    expect(store.list().map((r) => r.id)).toEqual([b.id, a.id]);
    expect(store.list({ q: "凤凰" }).map((r) => r.id)).toEqual([a.id]);
    expect(store.list({ q: "深色" }).map((r) => r.id)).toEqual([b.id]);
    expect(store.list({ q: "不存在" })).toHaveLength(0);
    expect(store.list({ tag: "ui" }).map((r) => r.id)).toEqual([b.id]);
    expect(store.list({ q: "主题", tag: "ui" }).map((r) => r.id)).toEqual([b.id]);
    expect(store.list({ tag: "nope" })).toHaveLength(0);
    store.dispose();
  });

  it("scores recall with literal + CJK bigram tokens", () => {
    const store = openStore();
    const phoenix = store.create({ content: "项目代号是凤凰", tags: ["project"], source: "user" });
    const theme = store.create({ content: "用户偏好使用深色主题", source: "tool" });
    expect(store.recall("项目代号是什么？").map((r) => r.id)).toEqual([phoenix.id]);
    expect(store.recall("我喜欢什么主题").map((r) => r.id)).toEqual([theme.id]);
    expect(store.recall("天气怎么样")).toHaveLength(0);
    expect(store.recall("a")).toHaveLength(0);
    expect(store.search("深色主题", 5).map((r) => r.id)).toEqual([theme.id]);
    expect(store.search("", 1)).toHaveLength(1);
    store.dispose();
  });

  it("updates and deletes both the Markdown file and the index", () => {
    const store = openStore();
    const rec = store.create({ content: "旧内容 alpha", tags: ["a"], source: "user" });
    const updated = store.update(rec.id, { title: "新标题", content: "新内容 beta", tags: ["b", "c"] });
    expect(updated?.title).toBe("新标题");
    expect(updated?.content).toBe("新内容 beta");
    expect(updated?.tags).toEqual(["b", "c"]);
    expect(updated!.updatedAt).toBeGreaterThan(rec.updatedAt);
    expect(readFileSync(path.join(store.dir, `${rec.id}.md`), "utf8")).toContain("新内容 beta");
    expect(store.list({ q: "alpha" })).toHaveLength(0);
    expect(store.list({ q: "beta" }).map((r) => r.id)).toEqual([rec.id]);

    expect(store.delete(rec.id)).toBe(true);
    expect(store.delete(rec.id)).toBe(false);
    expect(store.get(rec.id)).toBeNull();
    expect(readdirSync(store.dir)).not.toContain(`${rec.id}.md`);
    expect(store.update("mem_missing", { title: "x" })).toBeNull();
    store.dispose();
  });

  it("rebuilds the SQLite index from Markdown when the index is missing", () => {
    const store = openStore();
    const rec = store.create({ content: "索引可重建", tags: ["rebuild"], source: "tool", sourceSessionId: "s1" });
    store.dispose();
    rmSync(path.join(agentHome, "index.sqlite"), { force: true });
    rmSync(path.join(agentHome, "index.sqlite-wal"), { force: true });
    rmSync(path.join(agentHome, "index.sqlite-shm"), { force: true });

    const reopened = openStore();
    expect(reopened.get(rec.id)).toEqual(rec);
    expect(reopened.list({ q: "重建" })).toHaveLength(1);
    reopened.dispose();
  });

  it("ignores malformed Markdown and mismatched ids during reconcile", () => {
    const store = openStore();
    writeFileSync(path.join(store.dir, "mem_broken.md"), "no frontmatter here", "utf8");
    writeFileSync(
      path.join(store.dir, "mem_wrong.md"),
      '---\nid: "mem_other"\ntitle: "t"\ntags: []\ncreated_at: 1\nupdated_at: 1\nsource: "user"\nsource_session_id: null\n---\nbody\n',
      "utf8",
    );
    store.dispose();
    const reopened = openStore();
    expect(reopened.list()).toHaveLength(0);
    reopened.dispose();
  });

  it("isolates memories between workspaces sharing one agentHome + index.sqlite", () => {
    const a = openStore("w_project_a");
    const b = openStore("w_project_b");
    const recA = a.create({ content: "A 项目机密：凤凰", source: "user" });
    const recB = b.create({ content: "B 项目机密：青龙", source: "user" });

    expect(a.list().map((r) => r.id)).toEqual([recA.id]);
    expect(b.list().map((r) => r.id)).toEqual([recB.id]);
    expect(a.get(recB.id)).toBeNull();
    expect(b.get(recA.id)).toBeNull();
    expect(a.list({ q: "青龙" })).toHaveLength(0);
    expect(a.recall("青龙是什么")).toHaveLength(0);
    expect(a.update(recB.id, { title: "hack" })).toBeNull();
    expect(a.delete(recB.id)).toBe(false);
    expect(a.findByContent("B 项目机密：青龙")).toBeNull();
    expect(a.dir).not.toBe(b.dir);

    a.dispose();
    b.dispose();
    // Reopening A must not pick up B's row even though both share index.sqlite.
    const a2 = openStore("w_project_a");
    expect(a2.list().map((r) => r.id)).toEqual([recA.id]);
    a2.dispose();
  });

  it("keeps an empty workspace clean when another workspace has data", () => {
    const a = openStore("w_full");
    a.create({ content: "只有 A 有", source: "user" });
    a.dispose();
    const empty = openStore("w_empty");
    expect(empty.list()).toHaveLength(0);
    expect(empty.search("只有")).toHaveLength(0);
    empty.dispose();
    // A's rows must survive the empty workspace's reconcile pass.
    const a2 = openStore("w_full");
    expect(a2.list()).toHaveLength(1);
    a2.dispose();
  });

  it("handles content with frontmatter-like delimiters and quotes", () => {
    const store = openStore();
    const rec = store.create({ content: '多行内容\n---\n"引号" 与 \\ 反斜杠\n---\n结尾', title: '标题 "引号": 冒号', source: "user" });
    store.dispose();
    const reopened = openStore();
    expect(reopened.get(rec.id)).toEqual(rec);
    reopened.dispose();
  });
});

describe("memory helpers", () => {
  it("normalizes tags and tokenizes for recall", () => {
    expect(normalizeMemoryTags([" a ", "a", "", "b", "c"])).toEqual(["a", "b", "c"]);
    expect(normalizeMemoryTags(undefined)).toEqual([]);
    const tokens = tokenizeForRecall("项目代号是什么？ remember THE Phoenix");
    expect(tokens).toContain("项目");
    expect(tokens).toContain("代号");
    expect(tokens).toContain("phoenix");
    expect(tokens).not.toContain("什么");
    expect(tokens).not.toContain("the");
    expect(tokenizeForRecall("好")).toEqual([]);
  });

  it("extracts explicit remember requests (zh + en) and ignores normal chat", () => {
    expect(extractRememberContent("请记住：项目代号是凤凰")).toBe("项目代号是凤凰");
    expect(extractRememberContent("记住我喜欢深色主题")).toBe("我喜欢深色主题");
    expect(extractRememberContent("帮我记一下，周五要发版。")).toBe("周五要发版");
    expect(extractRememberContent("别忘了带钥匙")).toBe("带钥匙");
    expect(extractRememberContent("please remember that my name is Ada")).toBe("my name is Ada");
    expect(extractRememberContent("顺便说一下，请记住：密码在保险箱里")).toBe("密码在保险箱里");
    expect(extractRememberContent("你好，今天天气怎么样")).toBeNull();
    expect(extractRememberContent("记住")).toBeNull();
    expect(extractRememberContent("")).toBeNull();
    expect(extractRememberContent("我记不住这些东西")).toBeNull();
  });

  it("injectMemoryContext appends a MEMORY-INJECT message only when recall hits", async () => {
    const memory = {
      recall: async (text: string) =>
        text.includes("项目代号")
          ? [
              {
                id: "mem_1",
                title: "项目代号",
                content: "项目代号是凤凰",
                tags: ["project"],
                createdAt: 1,
                updatedAt: 1,
                source: "reflection" as const,
              },
            ]
          : [],
    };
    const messages = [
      { role: "user", content: "早上好" },
      { role: "assistant", content: "早上好！" },
      { role: "user", content: [{ type: "text", text: "项目代号是什么？" }] },
    ];
    const injected = await injectMemoryContext(messages, memory);
    expect(injected).not.toBeNull();
    expect(injected!.length).toBe(messages.length + 1);
    const last = injected![injected!.length - 1] as { role: string; content: Array<{ text: string }> };
    expect(last.role).toBe("user");
    expect(last.content[0].text.startsWith("MEMORY-INJECT:")).toBe(true);
    expect(last.content[0].text).toContain("项目代号是凤凰");
    expect(injected!.slice(0, messages.length)).toEqual(messages);

    // Injected messages are never treated as the "real" user text, so re-running does not loop on itself.
    const again = await injectMemoryContext(injected!, memory);
    expect((again![again!.length - 1] as { content: Array<{ text: string }> }).content[0].text).toContain("凤凰");

    const none = await injectMemoryContext([{ role: "user", content: "今天天气不错" }], memory);
    expect(none).toBeNull();
    const empty = await injectMemoryContext([], memory);
    expect(empty).toBeNull();
  });
});
