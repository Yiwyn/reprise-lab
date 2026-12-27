import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MemoryStore,
  deriveMemoryTitle,
  expandRecallTokens,
  extractRememberContent,
  injectMemoryContext,
  isCoreMemory,
  isMemoryVisible,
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

  it("recalls identity/preference memories for self questions and exposes core profile memories", () => {
    const store = openStore();
    const role = store.create({
      title: "角色设定：场景助手",
      content: "用户设定我的角色是「场景助手」。在后续会话中应以场景助手的身份与定位来响应和协助用户。",
      tags: ["角色设定", "身份", "偏好"],
      source: "tool",
    });
    const project = store.create({ content: "项目代号是凤凰", tags: ["project"], source: "user" });
    expect(store.recall("你是谁").map((r) => r.id)).toEqual([role.id]);
    expect(store.recall("你是谁？").map((r) => r.id)).toEqual([role.id]);
    expect(store.recall("帮我把这段代码重构一下")).toHaveLength(0);
    expect(store.coreMemories().map((r) => r.id)).toEqual([role.id]);
    expect(isCoreMemory(role)).toBe(true);
    expect(isCoreMemory(project)).toBe(false);
    expect(expandRecallTokens("你是谁")).toEqual(expect.arrayContaining(["角色", "身份", "设定"]));
    expect(expandRecallTokens("我的偏好是什么")).toEqual(expect.arrayContaining(["偏好", "习惯"]));
    expect(expandRecallTokens("今天天气怎么样")).toEqual([]);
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

  it("scopes memories by scenario: global + own visible, other scenarios hidden", () => {
    const store = openStore("w_scoped");
    const globalRole = store.create({
      title: "角色设定：通用助手",
      content: "用户设定我的角色是「通用助手」。",
      tags: ["角色设定", "身份"],
      source: "user",
    });
    const secretA = store.create({
      title: "场景A机密",
      content: "场景A机密：银河坐标",
      tags: ["project"],
      source: "user",
      scenarioId: "scenario-a",
    });
    const roleA = store.create({
      title: "场景A核心设定",
      content: "场景A专属设定：回答时称呼我为老板",
      tags: ["偏好"],
      source: "tool",
      scenarioId: "scenario-a",
    });
    const secretB = store.create({
      title: "场景B机密",
      content: "场景B机密：猎户座",
      tags: ["project"],
      source: "reflection",
      scenarioId: "scenario-b",
    });

    expect(globalRole.scenarioId).toBeNull();
    expect(secretA.scenarioId).toBe("scenario-a");
    expect(readFileSync(path.join(store.dir, `${secretA.id}.md`), "utf8")).toContain('scenario_id: "scenario-a"');
    expect(readFileSync(path.join(store.dir, `${globalRole.id}.md`), "utf8")).toContain("scenario_id: null");

    // Management listing filters: exact scope or all.
    expect(store.list().map((r) => r.id)).toEqual([secretB.id, roleA.id, secretA.id, globalRole.id]);
    expect(store.list({ scenarioId: "scenario-a" }).map((r) => r.id)).toEqual([roleA.id, secretA.id]);
    expect(store.list({ scenarioId: "scenario-b" }).map((r) => r.id)).toEqual([secretB.id]);
    expect(store.list({ scenarioId: null }).map((r) => r.id)).toEqual([globalRole.id]);
    expect(store.list({ scenarioId: "scenario-a", q: "银河" }).map((r) => r.id)).toEqual([secretA.id]);

    // Visibility helper + getVisible.
    expect(isMemoryVisible(globalRole, null)).toBe(true);
    expect(isMemoryVisible(globalRole, "scenario-a")).toBe(true);
    expect(isMemoryVisible(secretA, null)).toBe(false);
    expect(isMemoryVisible(secretA, "scenario-a")).toBe(true);
    expect(isMemoryVisible(secretA, "scenario-b")).toBe(false);
    expect(store.getVisible(secretA.id, "scenario-a")?.id).toBe(secretA.id);
    expect(store.getVisible(secretA.id, "scenario-b")).toBeNull();
    expect(store.getVisible(secretA.id, null)).toBeNull();
    expect(store.getVisible(globalRole.id, null)?.id).toBe(globalRole.id);

    // Session-scoped search/recall: own scenario + global, never another scenario.
    const scopeA = { scenarioId: "scenario-a" };
    const scopeB = { scenarioId: "scenario-b" };
    const globalOnly = { scenarioId: null };
    expect(store.search("银河", 5, scopeA).map((r) => r.id)).toEqual([secretA.id]);
    expect(store.search("银河", 5, scopeB)).toHaveLength(0);
    expect(store.search("银河", 5, globalOnly)).toHaveLength(0);
    expect(store.search("猎户座", 5, scopeA)).toHaveLength(0);
    expect(store.recall("通用助手是什么", 5, scopeA).map((r) => r.id)).toEqual([globalRole.id]);
    expect(store.recall("通用助手是什么", 5, globalOnly).map((r) => r.id)).toEqual([globalRole.id]);
    expect(store.recall("通用助手是什么", 5, scopeB).map((r) => r.id)).toEqual([globalRole.id]);
    expect(store.search("", 2, scopeA).every((r) => isMemoryVisible(r, "scenario-a"))).toBe(true);

    // Core profile memories: scenario-specific first, global inherited, other scenario excluded.
    expect(store.coreMemories(2, scopeA).map((r) => r.id)).toEqual([roleA.id, globalRole.id]);
    expect(store.coreMemories(5, scopeA).map((r) => r.id)).toEqual([roleA.id, globalRole.id]);
    expect(store.coreMemories(5, scopeB).map((r) => r.id)).toEqual([globalRole.id]);
    expect(store.coreMemories(5, globalOnly).map((r) => r.id)).toEqual([globalRole.id]);

    // Content dedupe is scoped by scenario.
    expect(store.findByContent("场景A机密：银河坐标", "scenario-a")?.id).toBe(secretA.id);
    expect(store.findByContent("场景A机密：银河坐标", "scenario-b")).toBeNull();
    expect(store.findByContent("场景A机密：银河坐标")).toBeNull();
    expect(store.findByContent("用户设定我的角色是「通用助手」。")?.id).toBe(globalRole.id);

    // Update can move a memory to another scope; Markdown + index stay in sync after reopen.
    const moved = store.update(secretB.id, { scenarioId: "scenario-a" });
    expect(moved?.scenarioId).toBe("scenario-a");
    expect(store.list({ scenarioId: "scenario-b" })).toHaveLength(0);
    expect(store.list({ scenarioId: "scenario-a" }).map((r) => r.id)).toEqual([secretB.id, roleA.id, secretA.id]);
    store.dispose();

    const reopened = openStore("w_scoped");
    const restored = reopened.get(secretA.id);
    expect(restored?.scenarioId).toBe("scenario-a");
    expect(reopened.get(roleA.id)?.scenarioId).toBe("scenario-a");
    expect(reopened.coreMemories(5, scopeA).map((r) => r.id)).toEqual([roleA.id, globalRole.id]);
    expect(reopened.search("猎户座", 5, scopeA).map((r) => r.id)).toEqual([secretB.id]);
    reopened.dispose();
  });

  it("migrates a legacy index without scenario_id and treats old Markdown memories as global", () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const home = path.join(tmp, "legacy-home");
    const storeDir = path.join(home, "memory", "w_legacy");
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(
      path.join(storeDir, "mem_old.md"),
      '---\nid: "mem_old"\ntitle: "旧记忆"\ntags: []\ncreated_at: 1\nupdated_at: 1\nsource: "user"\nsource_session_id: null\n---\n旧内容\n',
      "utf8",
    );
    const db = new DatabaseSync(path.join(home, "index.sqlite"));
    db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_session_id TEXT
      );
    `);
    db.prepare(
      "INSERT INTO memories (id, workspace_id, title, content, tags, created_at, updated_at, source, source_session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("mem_stale", "w_legacy", "stale", "stale", "[]", 1, 1, "user", null);
    db.close();

    const store = openStore("w_legacy", home);
    expect(store.get("mem_old")?.scenarioId).toBeNull();
    expect(store.get("mem_stale")).toBeNull();
    expect(store.list({ scenarioId: null }).map((r) => r.id)).toEqual(["mem_old"]);
    const scoped = store.create({ content: "新场景记忆", source: "user", scenarioId: "crm" });
    expect(store.get(scoped.id)?.scenarioId).toBe("crm");
    expect(store.search("旧内容", 5, { scenarioId: "crm" }).map((r) => r.id)).toEqual(["mem_old"]);
    expect(store.search("旧内容", 5, { scenarioId: null }).map((r) => r.id)).toEqual(["mem_old"]);
    store.dispose();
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
    const seenSessions: string[] = [];
    const memory = {
      recall: async (sessionId: string, text: string) => {
        seenSessions.push(sessionId);
        return text.includes("项目代号")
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
          : [];
      },
    };
    const messages = [
      { role: "user", content: "早上好" },
      { role: "assistant", content: "早上好！" },
      { role: "user", content: [{ type: "text", text: "项目代号是什么？" }] },
    ];
    const injected = await injectMemoryContext(messages, memory, "sess-1");
    expect(injected).not.toBeNull();
    expect(seenSessions).toEqual(["sess-1"]);
    expect(injected!.length).toBe(messages.length + 1);
    const last = injected![injected!.length - 1] as { role: string; content: Array<{ text: string }> };
    expect(last.role).toBe("user");
    expect(last.content[0].text.startsWith("MEMORY-INJECT:")).toBe(true);
    expect(last.content[0].text).toContain("项目代号是凤凰");
    expect(injected!.slice(0, messages.length)).toEqual(messages);

    // Injected messages are never treated as the "real" user text, so re-running does not loop on itself.
    const again = await injectMemoryContext(injected!, memory, "sess-1");
    expect((again![again!.length - 1] as { content: Array<{ text: string }> }).content[0].text).toContain("凤凰");

    const none = await injectMemoryContext([{ role: "user", content: "今天天气不错" }], memory, "sess-1");
    expect(none).toBeNull();
    const empty = await injectMemoryContext([], memory, "sess-1");
    expect(empty).toBeNull();
  });

  it("injects core profile memories without lexical hits, forwards the session id, and dedupes with recall hits", async () => {
    const role = {
      id: "mem_role",
      title: "角色设定：场景助手",
      content: "用户设定我的角色是「场景助手」。",
      tags: ["角色设定", "身份", "偏好"],
      createdAt: 1,
      updatedAt: 1,
      source: "tool" as const,
    };
    const messages = [{ role: "user", content: "你是谁" }];
    const coreSessions: string[] = [];

    const coreOnly = await injectMemoryContext(
      messages,
      {
        recall: async () => [],
        coreMemories: async (sessionId: string) => {
          coreSessions.push(sessionId);
          return [role];
        },
      },
      "sess-scn-a",
    );
    expect(coreSessions).toEqual(["sess-scn-a"]);
    expect(coreOnly).not.toBeNull();
    const coreText = (coreOnly![coreOnly!.length - 1] as { content: Array<{ text: string }> }).content[0].text;
    expect(coreText.startsWith("MEMORY-INJECT:")).toBe(true);
    expect(coreText).toContain("角色设定：场景助手");
    expect(coreText).toContain("场景助手");

    const both = await injectMemoryContext(
      messages,
      { recall: async () => [role], coreMemories: async () => [role] },
      "sess-scn-a",
    );
    const bothText = (both![both!.length - 1] as { content: Array<{ text: string }> }).content[0].text;
    expect(bothText.split("角色设定：场景助手").length - 1).toBe(1);

    const none = await injectMemoryContext(messages, { recall: async () => [] }, "sess-scn-a");
    expect(none).toBeNull();
  });
});
