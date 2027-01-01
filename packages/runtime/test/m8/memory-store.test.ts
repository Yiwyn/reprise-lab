import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MEMORY_RECORD_FIELDS,
  MEMORY_WRITE_BLOCKED_NOTE,
  type MemoryRecord,
} from "@reprise-lab/protocol";
import {
  canonicalJson,
  memoryContentDigest,
  memoryRecordDigest,
  parseMemoryFile,
  serializeMemoryFile,
} from "../../src/memory/codec.js";
import { RuntimeError } from "../../src/errors.js";
import {
  MemoryStore,
  type MemoryChange,
  type MemoryFaultDetail,
  type MemoryFaultInjector,
} from "../../src/memory/store.js";
import {
  TestClock,
  createInput,
  makeRecord,
  makeTempHome,
  memoryDir,
  openStore,
  sequentialIds,
  wsScope,
  writeRecordFileExternal,
} from "./memory-helpers.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const ADMIN = { id: "admin_1" };

function expectRuntimeError(fn: () => unknown): RuntimeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    return err as RuntimeError;
  }
  throw new Error("expected RuntimeError");
}

interface ControllableFault {
  fault: MemoryFaultInjector;
  failPoint: string | null;
  onlyPurpose: string | null;
  points: string[];
}

function controllableFault(): ControllableFault {
  const state: ControllableFault = {
    failPoint: null,
    onlyPurpose: null,
    points: [],
    fault(point: string, detail?: MemoryFaultDetail) {
      state.points.push(point);
      if (state.failPoint === point && (state.onlyPurpose === null || detail?.purpose === state.onlyPurpose)) {
        throw new Error(`injected_fault:${point}`);
      }
    },
  };
  return state;
}

let home: string;
let cleanup: () => void;
let clock: TestClock;

beforeEach(() => {
  const temp = makeTempHome();
  home = temp.home;
  cleanup = temp.cleanup;
  clock = new TestClock();
});

afterEach(() => {
  cleanup();
});

function makeStore(workspaceId = "w_test", extra: { fault?: MemoryFaultInjector; ids?: () => string; resolveScenarioGeneration?: (scenarioId: string) => string | null } = {}): MemoryStore {
  return openStore(home, workspaceId, {
    now: clock.now,
    idFactory: extra.ids ?? sequentialIds("mem"),
    ...(extra.fault ? { fault: extra.fault } : {}),
    ...(extra.resolveScenarioGeneration ? { resolveScenarioGeneration: extra.resolveScenarioGeneration } : {}),
  });
}

describe("M8.1 K01 codec — strict Markdown record format (T06)", () => {
  it("T06 round-trips Chinese, JSON escapes, newlines and a body containing --- lines", () => {
    const record = makeRecord({
      id: "mem_codec_1",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: "gen_a",
      title: '标题 "引号": 冒号 \\ 反斜杠',
      tags: ["标签一", 'a"b', "tab\tinside"],
      source: "tool",
      sourceSessionId: "sess_1",
      kind: "preference",
      factKey: "report.format",
      state: "active",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_500,
      expiresAt: 1_700_100_000_000,
      confirmedAt: 1_700_000_000_100,
      content: '第一行\n---\n"引号" 与 \\ 反斜杠\n\t缩进行\n--- 不是分隔线\n最后一行',
    });
    const text = serializeMemoryFile(record);
    const lines = text.split("\n");
    expect(lines[0]).toBe("---");
    expect(lines.slice(1, 20).map((line) => line.split(":")[0])).toEqual([...MEMORY_RECORD_FIELDS]);
    expect(lines[1]).toBe("memory_schema: 1");
    expect(lines[2]).toBe('id: "mem_codec_1"');
    expect(lines[9]).toBe('tags: ["标签一","a\\"b","tab\\tinside"]');
    expect(lines[20]).toBe("---");
    expect(text).toContain("\n---\n第一行\n---\n");

    const parsed = parseMemoryFile(text, "mem_codec_1", "w_test");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.record).toEqual(record);
      expect(parsed.record.content).toContain('"引号" 与 \\ 反斜杠');
      expect(memoryRecordDigest(parsed.record)).toBe(memoryRecordDigest(record));
    }
    // A second round trip is byte-identical (digest stable).
    if (parsed.ok) expect(serializeMemoryFile(parsed.record)).toBe(text);
  });

  it("T06 trims content on write while keeping inner newlines and explicit null/values for all 19 fields", () => {
    const record = makeRecord({
      id: "mem_trim",
      content: "  \n  正文第一行\n第二行  \n  ",
      createdAt: 1_000,
      updatedAt: 2_000,
    });
    const text = serializeMemoryFile(record);
    expect(text.endsWith("\n---\n正文第一行\n第二行\n")).toBe(true);
    expect(text).toContain("scenario_id: null");
    expect(text).toContain("memory_schema: 1");
    expect(text).toContain("tags: []");
    const parsed = parseMemoryFile(text, "mem_trim");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.record.content).toBe("正文第一行\n第二行");
      expect(parsed.record.expiresAt).toBeNull();
      expect(parsed.record.supersedes).toBeNull();
    }
    expect(() => serializeMemoryFile(makeRecord({ content: "   \n  " }))).toThrow();
  });

  it("T06 rejects invalid enum, schema, scope invariants, timestamps, missing/duplicate/unknown fields, filename mismatch", () => {
    const base = makeRecord({ id: "mem_valid", kind: "general", content: "正文" });
    const good = serializeMemoryFile(base);
    const fail = (text: string, expected: string | RegExp, id = "mem_valid", workspaceId?: string): void => {
      const result = parseMemoryFile(text, id, workspaceId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        if (typeof expected === "string") expect(result.reason).toBe(expected);
        else expect(result.reason).toMatch(expected);
      }
    };

    fail(good.replace('kind: "general"', 'kind: "secret"'), "invalid_kind");
    fail(good.replace('source: "user"', 'source: "admin"'), "invalid_source");
    fail(good.replace('state: "active"', 'state: "expired"'), "derived_state_stored");
    fail(good.replace("memory_schema: 1", "memory_schema: 2"), "unsupported_schema");
    fail(good.replace('scope: "workspace"', 'scope: "global"'), "invalid_scope");
    fail(good.replace('scenario_id: null', 'scenario_id: "ops"'), "scope_invariant:workspace_with_scenario_fields");
    fail(
      good
        .replace('scope: "workspace"', 'scope: "scenario"')
        .replace('scenario_id: null', 'scenario_id: "ops"'),
      "scope_invariant:missing_scenario_generation",
    );
    fail(
      good
        .replace('scope: "workspace"', 'scope: "scenario"')
        .replace('scenario_id: null', 'scenario_id: "ops"')
        .replace('scenario_generation: null', 'scenario_generation: null'),
      "scope_invariant:missing_scenario_generation",
    );
    fail(good.replace('kind: "general"', 'kind: "profile"'), "profile_unconfirmed");
    fail(good.replace("created_at: 1000", 'created_at: "1000"'), "invalid_timestamp:created_at");
    fail(good.replace("created_at: 1000", "created_at: 1000.5"), "invalid_timestamp:created_at");
    fail(good.replace("updated_at: 1000", "updated_at: 999"), "updated_at_before_created_at");
    fail(good.replace('fact_key: null', 'fact_key: "Bad Key"'), "invalid_fact_key");
    fail(good.replace('fact_key: null', 'fact_key: "9starts.digit"'), "invalid_fact_key");
    fail(good.replace('id: "mem_valid"', "id: mem_valid"), "invalid_value:id");
    fail(good.replace(/source_session_id: null\n/, ""), "missing_field:source_session_id");
    fail(good.replace('id: "mem_valid"\n', 'id: "mem_valid"\nid: "mem_valid"\n'), "duplicate_field:id");
    fail(good.replace('revision: 1\n', 'revision: 1\nowner: "x"\n'), "unknown_field:owner");
    fail(good, "id_mismatch", "mem_other");
    fail(good, "invalid_id", "../evil");
    fail(good, "workspace_mismatch", "mem_valid", "w_other");
    fail(good.slice(0, good.indexOf("\n---\n", 4) + 5), "content_empty");
    fail(good.replace("正文", "   "), "content_empty");
    fail(good.replace(/\n---\n正文\n?$/, ""), "missing_closing_delimiter");
    fail("正文没有 front matter", "missing_front_matter");

    // Wrong scenario generation format is rejected by the schema.
    const scenarioRecord = makeRecord({
      id: "mem_gen",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: "gen_a",
      content: "场景正文",
    });
    const scenarioText = serializeMemoryFile(scenarioRecord).replace('scenario_generation: "gen_a"', 'scenario_generation: "bad gen!"');
    const genResult = parseMemoryFile(scenarioText, "mem_gen");
    expect(genResult.ok).toBe(false);
    if (!genResult.ok) expect(genResult.reason).toMatch(/schema_invalid:scenarioGeneration/);

    // Valid scenario file parses.
    const okScenario = parseMemoryFile(serializeMemoryFile(scenarioRecord), "mem_gen", "w_test");
    expect(okScenario.ok).toBe(true);
  });

  it("T06 canonicalJson sorts keys recursively and memoryRecordDigest is a stable sha256 hex", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }], z: null })).toBe('{"a":[2,{"c":2,"d":1}],"b":1,"z":null}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    const a = makeRecord({ id: "mem_digest", content: "内容甲" });
    const b = makeRecord({ id: "mem_digest", content: "内容乙" });
    expect(memoryRecordDigest(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(memoryRecordDigest(a)).toBe(memoryRecordDigest({ ...a }));
    expect(memoryRecordDigest(a)).not.toBe(memoryRecordDigest(b));
    expect(memoryContentDigest("  Hello   World ")).toBe(memoryContentDigest("hello world"));
  });
});

describe("M8.1 K01 store — empty init, rebuild, external edits and workspace isolation (T06)", () => {
  it("T06 initializes from an empty directory with zero records", () => {
    const store = makeStore();
    const dir = path.join(home, "m8", "w_test");
    expect(store.dir).toBe(dir);
    expect(existsSync(path.join(dir, "memory"))).toBe(true);
    expect(existsSync(path.join(dir, "index.sqlite"))).toBe(true);
    expect(store.list({ scope: "all", scenarioId: "ops" })).toEqual({ items: [], nextCursor: null });
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.effectiveView(null, null).items).toEqual([]);
    expect(store.rebuildIndex()).toEqual({ records: 0, anomalies: [] });
    expect(store.listAnomalies()).toEqual([]);
    store.dispose();
  });

  it("T06 writes the first record into the M8 layout and reads it back from disk", () => {
    const store = makeStore();
    const detail = store.create(createInput({ requestId: "req_1", content: "项目代号是凤凰", title: "项目代号" }), ADMIN);
    expect(detail.id).toBe("mem_0001");
    expect(detail.revision).toBe(1);
    expect(detail.state).toBe("active");
    expect(detail.source).toBe("user");
    expect(detail.digest).toBe(memoryRecordDigest(detail.record));
    const file = path.join(home, "m8", "w_test", "memory", "mem_0001.md");
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf8");
    expect(raw.startsWith("---\nmemory_schema: 1\n")).toBe(true);
    expect(raw).toContain('workspace_id: "w_test"');
    expect(raw.endsWith("---\n项目代号是凤凰\n")).toBe(true);

    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual(["mem_0001"]);
    expect(store.search(wsScope(), "凤凰").map((r) => r.id)).toEqual(["mem_0001"]);
    expect(store.list({ scope: "workspace", q: "凤凰" }).items.map((s) => s.id)).toEqual(["mem_0001"]);
    store.dispose();
  });

  it("T06 isolates invalid/unknown files as anomalies and never defaults them to global", () => {
    const valid = makeRecord({ id: "mem_good", factKey: "report.format", content: "报表导出用 CSV" });
    writeRecordFileExternal(home, "w_test", valid);
    const dir = memoryDir(home, "w_test");
    // bad enum
    const badEnum = serializeMemoryFile(makeRecord({ id: "mem_bad_enum", content: "坏枚举" })).replace(
      'kind: "general"',
      'kind: "mystery"',
    );
    writeFileSync(path.join(dir, "mem_bad_enum.md"), badEnum, "utf8");
    // workspace mismatch (valid record for another workspace placed here)
    writeFileSync(
      path.join(dir, "mem_foreign.md"),
      serializeMemoryFile(makeRecord({ id: "mem_foreign", workspaceId: "w_other", content: "别的 workspace" })),
      "utf8",
    );
    // filename/id mismatch
    writeFileSync(
      path.join(dir, "mem_stem.md"),
      serializeMemoryFile(makeRecord({ id: "mem_inside", content: "ID 不符" })),
      "utf8",
    );
    // scenario record missing generation (must not become global)
    writeFileSync(
      path.join(dir, "mem_missing_scope.md"),
      serializeMemoryFile(makeRecord({ id: "mem_missing_scope", content: "缺代次" })).replace(
        'scope: "workspace"',
        'scope: "scenario"',
      ),
      "utf8",
    );
    // old-format garbage
    writeFileSync(path.join(dir, "mem_legacy.md"), '---\nid: "mem_legacy"\ntitle: "t"\n---\n旧格式\n', "utf8");

    const store = makeStore();
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual(["mem_good"]);
    expect(store.search(wsScope(), "坏枚举")).toEqual([]);
    expect(store.search(wsScope(), "缺代次")).toEqual([]);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items.map((s) => s.id)).toEqual(["mem_good"]);
    const notFound = expectRuntimeError(() => store.getDetail("mem_bad_enum"));
    expect(notFound.code).toBe("NOT_FOUND");
    expect(store.effectiveView(null, null).items.map((i) => i.memoryId)).toEqual(["mem_good"]);
    const rebuild = store.rebuildIndex();
    expect(rebuild.records).toBe(1);
    const reasons = rebuild.anomalies.map((a) => `${a.file}:${a.reason}`).sort();
    expect(reasons).toEqual(
      [
        "mem_bad_enum.md:invalid_kind",
        "mem_foreign.md:workspace_mismatch",
        "mem_legacy.md:missing_field:memory_schema",
        "mem_missing_scope.md:scope_invariant:missing_scenario_id",
        "mem_stem.md:id_mismatch",
      ].sort(),
    );
    expect(store.listAnomalies()).toEqual(rebuild.anomalies);
    // anomalies are persisted and visible after restart
    store.dispose();
    const reopened = makeStore();
    expect(reopened.listAnomalies().length).toBe(5);
    expect(reopened.visibleRecords(wsScope()).map((r) => r.id)).toEqual(["mem_good"]);
    reopened.dispose();
  });

  it("T06 same id across two workspaces never overwrites each other", () => {
    const idsA = () => "mem_shared";
    const idsB = () => "mem_shared";
    const a = makeStore("w_a", { ids: idsA });
    const b = makeStore("w_b", { ids: idsB });
    a.create(createInput({ requestId: "ra", content: "A 的机密：凤凰" }), ADMIN);
    b.create(createInput({ requestId: "rb", content: "B 的机密：青龙" }), ADMIN);
    expect(a.visibleRecords(wsScope("w_a")).map((r) => r.content)).toEqual(["A 的机密：凤凰"]);
    expect(b.visibleRecords(wsScope("w_b")).map((r) => r.content)).toEqual(["B 的机密：青龙"]);
    const fileA = path.join(home, "m8", "w_a", "memory", "mem_shared.md");
    const fileB = path.join(home, "m8", "w_b", "memory", "mem_shared.md");
    expect(readFileSync(fileA, "utf8")).toContain('workspace_id: "w_a"');
    expect(readFileSync(fileB, "utf8")).toContain('workspace_id: "w_b"');
    expect(a.list({ scope: "all", scenarioId: "ops" }).items.map((s) => s.id)).toEqual(["mem_shared"]);
    expect(a.getDetail("mem_shared").record.workspaceId).toBe("w_a");
    a.dispose();
    b.dispose();
    const a2 = makeStore("w_a");
    const b2 = makeStore("w_b");
    expect(a2.visibleRecords(wsScope("w_a")).map((r) => r.content)).toEqual(["A 的机密：凤凰"]);
    expect(b2.visibleRecords(wsScope("w_b")).map((r) => r.content)).toEqual(["B 的机密：青龙"]);
    expect(a2.rebuildIndex().records).toBe(1);
    expect(b2.rebuildIndex().records).toBe(1);
    a2.dispose();
    b2.dispose();
  });

  it("T07 rebuilds the full index after index.sqlite is deleted (twice)", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "r1", content: "索引可重建", tags: ["rebuild"] }), ADMIN);
    const pausedDetail = store.create(createInput({ requestId: "r2", content: "之后被停用", kind: "preference" }), ADMIN);
    clock.advance(10);
    const paused = store.pause(
      pausedDetail.id,
      { requestId: "r3", expectedRevision: 1, expectedDigest: pausedDetail.digest },
      ADMIN,
    );
    expect(paused.state).toBe("paused");
    store.dispose();
    const indexDir = path.join(home, "m8", "w_test");
    for (const suffix of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
      rmSync(path.join(indexDir, suffix), { force: true });
    }
    for (let round = 0; round < 2; round++) {
      const reopened = makeStore();
      const all = reopened.list({ scope: "all", scenarioId: "ops" });
      expect(all.items.map((i) => i.id).sort()).toEqual([created.id, pausedDetail.id].sort());
      expect(reopened.getDetail(pausedDetail.id).state).toBe("paused");
      expect(reopened.visibleRecords(wsScope()).map((r) => r.id)).toEqual([created.id]);
      expect(reopened.search(wsScope(), "重建").map((r) => r.id)).toEqual([created.id]);
      expect(reopened.rebuildIndex().records).toBe(2);
      reopened.dispose();
    }
  });

  it("T07 corrupt index rows are repaired from Markdown (targeted + rebuild), never served stale", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "r1", content: "真实内容 alpha", title: "真实标题" }), ADMIN);
    const dbPath = path.join(home, "m8", "w_test", "index.sqlite");
    const other = new DatabaseSync(dbPath);
    other.exec("PRAGMA busy_timeout = 3000");
    other.prepare("UPDATE memory_index SET title = ?, content = ?, digest = ? WHERE id = ?").run(
      "被篡改的标题",
      "被篡改的内容",
      "0".repeat(64),
      created.id,
    );
    other
      .prepare(
        "INSERT INTO memory_index (workspace_id, id, scope, scenario_id, scenario_generation, revision, title, tags, source, source_session_id, kind, fact_key, state, created_at, updated_at, expires_at, confirmed_at, supersedes, content, digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run("w_test", "mem_ghost", "workspace", null, null, 1, "幽灵", "[]", "user", null, "general", null, "active", 1, 1, null, null, null, "幽灵内容", "f".repeat(64));
    other.close();

    const visible = store.visibleRecords(wsScope());
    expect(visible.map((r) => r.id)).toEqual([created.id]);
    expect(visible[0].title).toBe("真实标题");
    expect(visible[0].content).toBe("真实内容 alpha");
    expect(memoryRecordDigest(visible[0])).toBe(created.digest);

    const check = new DatabaseSync(dbPath);
    const rows = check.prepare("SELECT id, title, digest FROM memory_index WHERE workspace_id = ?").all("w_test") as Array<{ id: string; title: string; digest: string }>;
    check.close();
    expect(rows.map((row) => row.id)).toEqual([created.id]);
    expect(rows[0].title).toBe("真实标题");
    expect(rows[0].digest).toBe(created.digest);
    store.dispose();
  });

  it("T07 a corrupt index.sqlite file is discarded and rebuilt from Markdown on init", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "r1", content: "文件损坏也能恢复" }), ADMIN);
    store.dispose();
    writeFileSync(path.join(home, "m8", "w_test", "index.sqlite"), "this is not a sqlite database", "utf8");
    rmSync(path.join(home, "m8", "w_test", "index.sqlite-wal"), { force: true });
    rmSync(path.join(home, "m8", "w_test", "index.sqlite-shm"), { force: true });
    const reopened = makeStore();
    expect(reopened.list({ scope: "all", scenarioId: "ops" }).items.map((s) => s.id)).toEqual([created.id]);
    expect(reopened.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["文件损坏也能恢复"]);
    reopened.dispose();
  });

  it("T07 external edits trigger a targeted rebuild of the index row; external deletions drop only that row", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "r1", content: "外部修改前" }), ADMIN);
    // External edit of the Markdown file (valid record, new content, revision bumped).
    writeRecordFileExternal(home, "w_test", {
      ...created.record,
      content: "外部修改后的正文",
      revision: 2,
      updatedAt: created.record.updatedAt + 5,
    });
    const visible = store.visibleRecords(wsScope());
    expect(visible.map((r) => r.content)).toEqual(["外部修改后的正文"]);
    expect(visible[0].revision).toBe(2);
    expect(store.getDetail(created.id).revision).toBe(2);

    // External deletion of the file: row removed, record gone, other records untouched.
    const second = store.create(createInput({ requestId: "r2", content: "保留记录" }), ADMIN);
    rmSync(path.join(memoryDir(home, "w_test"), `${created.id}.md`), { force: true });
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([second.id]);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items.map((s) => s.id)).toEqual([second.id]);
    store.dispose();
  });

  it("T07 verification cache never hides external changes: same-length edits, reverts and corruption are re-read every time", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "r1", content: "缓存前内容" }), ADMIN);
    // First reads populate the per-record verification cache.
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["缓存前内容"]);
    expect(store.recall(wsScope(), "缓存前内容", 3).map((r) => r.id)).toEqual([created.id]);

    // Same-length external edit after a cached read is reflected immediately.
    const edited: MemoryRecord = {
      ...created.record,
      revision: 2,
      updatedAt: created.record.updatedAt + 5,
      content: "缓存后内容",
    };
    expect(edited.content.length).toBe(created.record.content.length);
    writeRecordFileExternal(home, "w_test", edited);
    const afterEdit = store.visibleRecords(wsScope());
    expect(afterEdit.map((r) => r.content)).toEqual(["缓存后内容"]);
    expect(afterEdit[0].revision).toBe(2);
    expect(store.getDetail(created.id).revision).toBe(2);

    // Reverting the file to its original bytes is detected too.
    writeRecordFileExternal(home, "w_test", created.record);
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["缓存前内容"]);

    // An unparseable external overwrite must never be served from cache.
    writeFileSync(path.join(memoryDir(home, "w_test"), `${created.id}.md`), "not a memory file", "utf8");
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.listAnomalies().some((anomaly) => anomaly.id === created.id)).toBe(true);

    // Returned records are fresh instances: caller mutation never poisons later reads.
    const second = store.create(createInput({ requestId: "r2", content: "第二条" }), ADMIN);
    const firstRead = store.visibleRecords(wsScope()).find((record) => record.id === second.id)!;
    firstRead.content = "被调用方改动";
    firstRead.tags.push("x");
    const nextRead = store.visibleRecords(wsScope()).find((record) => record.id === second.id)!;
    expect(nextRead.content).toBe("第二条");
    expect(nextRead.tags).toEqual([]);
    store.dispose();
  });
});

describe("M8.1 K01 store — fault windows (T07/T10)", () => {
  it("T07 terminate before rename: old content intact, no receipt, retry succeeds", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    const created = store.create(createInput({ requestId: "c1", content: "原始内容" }), ADMIN);
    const file = path.join(memoryDir(home, "w_test"), `${created.id}.md`);
    const before = readFileSync(file, "utf8");

    fault.failPoint = "before_replace_rename";
    const editInput = {
      requestId: "e1",
      expectedRevision: 1,
      expectedDigest: created.digest,
      content: "新内容不应落盘",
    };
    expect(() => store.edit(created.id, editInput, ADMIN)).toThrow("injected_fault:before_replace_rename");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.getDetail(created.id).revision).toBe(1);
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["原始内容"]);
    const receipts = readdirSync(path.join(home, "m8", "w_test", "receipts"));
    // only the create receipt exists; the failed edit wrote no receipt
    expect(receipts.length).toBe(1);
    expect(existsSync(path.join(home, "m8", "w_test", "index.dirty.json"))).toBe(false);

    fault.failPoint = null;
    const edited = store.edit(created.id, editInput, ADMIN);
    expect(edited.revision).toBe(2);
    expect(edited.record.content).toBe("新内容不应落盘");
    store.dispose();
  });

  it("T07 file replaced but index update failed: UNAVAILABLE index_pending_repair, old content never revives, reads rebuild", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    const created = store.create(createInput({ requestId: "c1", content: "旧内容" }), ADMIN);
    clock.advance(5);
    fault.failPoint = "after_file_replace_before_index";
    const editInput = {
      requestId: "e_pending",
      expectedRevision: 1,
      expectedDigest: created.digest,
      content: "新内容已保存",
    };
    const err = expectRuntimeError(() => store.edit(created.id, editInput, ADMIN));
    expect(err.code).toBe("UNAVAILABLE");
    expect(err.message).toBe("已保存，索引待修复");
    expect(err.details.reasonCode).toBe("index_pending_repair");
    expect(err.details.nextAction).toBe("rebuild_index");

    // The file was replaced and the index is marked dirty.
    const file = path.join(memoryDir(home, "w_test"), `${created.id}.md`);
    expect(readFileSync(file, "utf8")).toContain("新内容已保存");
    expect(existsSync(path.join(home, "m8", "w_test", "index.dirty.json"))).toBe(true);

    // Subsequent reads rebuild before serving: the new content shows, the old never revives.
    const visible = store.visibleRecords(wsScope());
    expect(visible.map((r) => r.content)).toEqual(["新内容已保存"]);
    expect(visible[0].revision).toBe(2);
    expect(existsSync(path.join(home, "m8", "w_test", "index.dirty.json"))).toBe(false);

    // A blind retry of the body write is not performed: same requestId replays the recorded result.
    fault.failPoint = null;
    const replay = store.edit(created.id, editInput, ADMIN);
    expect(replay.revision).toBe(2);
    expect(replay.record.content).toBe("新内容已保存");
    store.dispose();

    // Restart with a clean store: new content persists.
    const reopened = makeStore();
    expect(reopened.getDetail(created.id).record.content).toBe("新内容已保存");
    expect(reopened.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["新内容已保存"]);
    reopened.dispose();
  });

  it("T07 create with index update failure: receipt recorded, replay returns the same record, no duplicate", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    fault.failPoint = "after_file_replace_before_index";
    const input = createInput({ requestId: "create_pending", content: "首写已落盘" });
    const err = expectRuntimeError(() => store.create(input, ADMIN));
    expect(err.code).toBe("UNAVAILABLE");
    expect(err.details.reasonCode).toBe("index_pending_repair");
    expect(existsSync(path.join(home, "m8", "w_test", "index.dirty.json"))).toBe(true);
    fault.failPoint = null;
    const replay = store.create(input, ADMIN);
    expect(replay.id).toBe("mem_0001");
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(1);
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["首写已落盘"]);
    store.dispose();
  });

  it("T10 half-way two-record replace: key unavailable until recovery; restart completes from provable before/after", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    const old = store.create(createInput({ requestId: "c1", content: "华东", factKey: "deploy.region" }), ADMIN);
    const preview = store.previewImpact(old.id, { action: "replace", factKey: "deploy.region" }, ADMIN);
    fault.failPoint = "replace_between_records";
    const replaceInput = {
      requestId: "rep_1",
      expectedRevision: 1,
      expectedDigest: old.digest,
      content: "华北",
      impactRef: preview.previewRef,
    };
    expect(() => store.replace(old.id, replaceInput, ADMIN)).toThrow();

    const intentsDir = path.join(home, "m8", "w_test", "intents");
    expect(readdirSync(intentsDir).filter((n) => n.endsWith(".json"))).toHaveLength(1);
    // Old file still active, new file already written — yet the key is unavailable.
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.effectiveView(null, null).items).toEqual([]);
    expect(store.readVisible(wsScope(), old.id)).toBeNull();
    expect(store.search(wsScope(), "华东")).toEqual([]);
    store.dispose();

    // Restart: recovery proves before(old)+after(new) and finishes the supersede.
    const reopened = makeStore("w_test");
    expect(readdirSync(intentsDir).filter((n) => n.endsWith(".json"))).toHaveLength(0);
    const visible = reopened.visibleRecords(wsScope());
    expect(visible.map((r) => r.content)).toEqual(["华北"]);
    expect(visible[0].supersedes).toBe(old.id);
    expect(reopened.getDetail(old.id).state).toBe("superseded");
    expect(reopened.getDetail(visible[0].id).state).toBe("active");
    expect(reopened.effectiveView(null, null).items.map((i) => i.content)).toEqual(["华北"]);
    expect(reopened.rebuildIndex().records).toBe(2);
    reopened.dispose();
  });

  it("T10 half-way replace with unknown third-party change: disputed + anomaly, key stays blocked", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    const old = store.create(createInput({ requestId: "c1", content: "华东", factKey: "deploy.region" }), ADMIN);
    const preview = store.previewImpact(old.id, { action: "replace" }, ADMIN);
    fault.failPoint = "replace_between_records";
    const replaceInput = {
      requestId: "rep_1",
      expectedRevision: 1,
      expectedDigest: old.digest,
      content: "华北",
      impactRef: preview.previewRef,
    };
    expect(() => store.replace(old.id, replaceInput, ADMIN)).toThrow();
    // Identify the newly written file and tamper with it externally.
    const files = readdirSync(memoryDir(home, "w_test")).filter((name) => name.endsWith(".md"));
    expect(files).toHaveLength(2);
    const newFileId = files.map((name) => name.slice(0, -3)).find((id) => id !== old.id)!;
    const newDisk = parseMemoryFile(readFileSync(path.join(memoryDir(home, "w_test"), `${newFileId}.md`), "utf8"), newFileId, "w_test");
    expect(newDisk.ok).toBe(true);
    if (newDisk.ok) {
      writeRecordFileExternal(home, "w_test", { ...newDisk.record, content: "第三方改动的内容" });
    }
    store.dispose();

    const reopened = makeStore("w_test");
    expect(reopened.visibleRecords(wsScope())).toEqual([]);
    const view = reopened.effectiveView(null, null);
    expect(view.items).toEqual([]);
    expect(view.blockedKeys).toEqual([]);
    const listed = reopened.list({ scope: "all", scenarioId: "ops" }).items;
    expect(listed.map((s) => s.effectiveState)).toEqual(["disputed", "disputed"]);
    const anomalies = reopened.listAnomalies();
    expect(anomalies.some((a) => a.reason.startsWith("replace_recovery_"))).toBe(true);
    // No two contradictory active values: all involved records are disputed.
    expect(listed.every((s) => s.state === "disputed")).toBe(true);
    reopened.dispose();
  });

  it("T10 replace interrupted before the new file is written rolls back cleanly on restart", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    const old = store.create(createInput({ requestId: "c1", content: "旧值", factKey: "deploy.region" }), ADMIN);
    const preview = store.previewImpact(old.id, { action: "replace" }, ADMIN);
    fault.failPoint = "before_replace_rename";
    fault.onlyPurpose = "replace_new";
    expect(() =>
      store.replace(
        old.id,
        { requestId: "rep_1", expectedRevision: 1, expectedDigest: old.digest, content: "新值", impactRef: preview.previewRef },
        ADMIN,
      ),
    ).toThrow();
    // Key unavailable while the intent exists.
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(readdirSync(path.join(home, "m8", "w_test", "intents")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
    expect(readdirSync(memoryDir(home, "w_test")).filter((n) => n.endsWith(".md"))).toHaveLength(1);
    store.dispose();

    const reopened = makeStore("w_test");
    expect(readdirSync(path.join(home, "m8", "w_test", "intents")).filter((n) => n.endsWith(".json"))).toHaveLength(0);
    const visible = reopened.visibleRecords(wsScope());
    expect(visible.map((r) => r.id)).toEqual([old.id]);
    expect(visible[0].content).toBe("旧值");
    expect(reopened.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(1);
    reopened.dispose();
  });

  it("T07 delete failure after file removal blocks reads until recovered; tombstone and receipt remain", () => {
    const fault = controllableFault();
    const store = makeStore("w_test", { fault: fault.fault });
    const rec = store.create(createInput({ requestId: "c1", content: "待删除的机密正文" }), ADMIN);
    const preview = store.previewImpact(rec.id, { action: "remove" }, ADMIN);
    fault.failPoint = "after_delete_before_index";
    const removeInput = { requestId: "rm_1", expectedRevision: 1, expectedDigest: rec.digest, impactRef: preview.previewRef };
    const err = expectRuntimeError(() => store.remove(rec.id, removeInput, ADMIN));
    expect(err.code).toBe("UNAVAILABLE");
    expect(err.details.reasonCode).toBe("index_pending_repair");
    expect(existsSync(path.join(memoryDir(home, "w_test"), `${rec.id}.md`))).toBe(false);
    expect(existsSync(path.join(home, "m8", "w_test", "index.dirty.json"))).toBe(true);
    const tombstoneRaw = readFileSync(path.join(home, "m8", "w_test", "tombstones", `${rec.id}.json`), "utf8");
    expect(tombstoneRaw).not.toContain("待删除的机密正文");
    const tombstone = JSON.parse(tombstoneRaw) as Record<string, unknown>;
    expect(tombstone).toMatchObject({ id: rec.id, workspaceId: "w_test", scope: "workspace", factKey: null });
    expect(tombstone.contentDigest).toBe(memoryContentDigest("待删除的机密正文"));

    // Reads recover by rebuilding: deleted record never shows; stale cache never serves it.
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toEqual([]);
    expect(store.search(wsScope(), "机密")).toEqual([]);
    expect(store.findByContent(wsScope(), "待删除的机密正文")).toBeNull();
    expect(existsSync(path.join(home, "m8", "w_test", "index.dirty.json"))).toBe(false);

    // Replaying the same requestId reports success without re-executing.
    fault.failPoint = null;
    expect(() => store.remove(rec.id, removeInput, ADMIN)).not.toThrow();
    store.dispose();
  });
});

describe("M8.1 K01 store — concurrency, idempotency, receipts (T07)", () => {
  it("T07 two racing edits: only one wins, the other gets revision_conflict", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "c1", content: "初始" }), ADMIN);
    const first = store.edit(
      created.id,
      { requestId: "e1", expectedRevision: 1, expectedDigest: created.digest, content: "编辑一" },
      ADMIN,
    );
    expect(first.revision).toBe(2);
    const conflict = expectRuntimeError(() =>
      store.edit(created.id, { requestId: "e2", expectedRevision: 1, expectedDigest: created.digest, content: "编辑二" }, ADMIN),
    );
    expect(conflict.code).toBe("CONFLICT");
    expect(conflict.details).toMatchObject({ reasonCode: "revision_conflict", currentRevision: 2, nextAction: "reload" });
    expect(store.getDetail(created.id).record.content).toBe("编辑一");
    // Wrong digest with matching revision also conflicts.
    const digestConflict = expectRuntimeError(() =>
      store.edit(created.id, { requestId: "e3", expectedRevision: 2, expectedDigest: created.digest, content: "编辑三" }, ADMIN),
    );
    expect(digestConflict.details.reasonCode).toBe("revision_conflict");
    store.dispose();
  });

  it("T07 requestId idempotency: same payload replays without re-executing, different payload conflicts", () => {
    const store = makeStore();
    const input = createInput({ requestId: "create_req_1", content: "幂等创建" });
    const first = store.create(input, ADMIN);
    const replay = store.create(input, ADMIN);
    expect(replay.id).toBe(first.id);
    expect(replay.digest).toBe(first.digest);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(1);
    const conflict = expectRuntimeError(() => store.create({ ...input, content: "不同内容" }, ADMIN));
    expect(conflict.code).toBe("CONFLICT");
    expect(conflict.details.reasonCode).toBe("request_id_conflict");

    const editInput = { requestId: "edit_req_1", expectedRevision: 1, expectedDigest: first.digest, content: "第一版编辑" };
    const edited = store.edit(first.id, editInput, ADMIN);
    expect(edited.revision).toBe(2);
    const editReplay = store.edit(first.id, editInput, ADMIN);
    expect(editReplay.revision).toBe(2);
    expect(editReplay.digest).toBe(edited.digest);
    expect(store.getDetail(first.id).revision).toBe(2);
    store.dispose();
  });

  it("T07 replace replay returns the same new record; receipts and tombstones never contain content", () => {
    const store = makeStore();
    const old = store.create(createInput({ requestId: "c1", content: "待替代的旧正文", title: "旧标题" }), ADMIN);
    const preview = store.previewImpact(old.id, { action: "replace" }, ADMIN);
    const replaceInput = {
      requestId: "replace_req_1",
      expectedRevision: 1,
      expectedDigest: old.digest,
      content: "替代后的新正文机密",
      title: "新标题",
      impactRef: preview.previewRef,
    };
    const result = store.replace(old.id, replaceInput, ADMIN);
    expect(result.supersededId).toBe(old.id);
    expect(result.record.record.content).toBe("替代后的新正文机密");
    expect(result.record.record.supersedes).toBe(old.id);
    const again = store.replace(old.id, replaceInput, ADMIN);
    expect(again.record.id).toBe(result.record.id);
    expect(again.supersededId).toBe(old.id);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(2);

    const payments = [...readdirSync(path.join(home, "m8", "w_test", "receipts"))];
    expect(payments.length).toBeGreaterThan(0);
    for (const name of payments) {
      const raw = readFileSync(path.join(home, "m8", "w_test", "receipts", name), "utf8");
      expect(raw).not.toContain("待替代的旧正文");
      expect(raw).not.toContain("替代后的新正文机密");
      expect(raw).not.toContain("新标题");
    }
    store.dispose();
  });

  it("T07 remove replay is a no-op success; removed content is gone from index, file and list", () => {
    const store = makeStore();
    const rec = store.create(createInput({ requestId: "c1", content: "要移除的内容 xyz" }), ADMIN);
    const preview = store.previewImpact(rec.id, { action: "remove" }, ADMIN);
    const removeInput = { requestId: "rm_req_1", expectedRevision: 1, expectedDigest: rec.digest, impactRef: preview.previewRef };
    store.remove(rec.id, removeInput, ADMIN);
    expect(() => store.remove(rec.id, removeInput, ADMIN)).not.toThrow();
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toEqual([]);
    expect(store.rebuildIndex().records).toBe(0);
    expect(existsSync(path.join(memoryDir(home, "w_test"), `${rec.id}.md`))).toBe(false);
    const receiptFiles = readdirSync(path.join(home, "m8", "w_test", "receipts"));
    for (const name of receiptFiles) {
      expect(readFileSync(path.join(home, "m8", "w_test", "receipts", name), "utf8")).not.toContain("要移除的内容 xyz");
    }
    store.dispose();
  });
});

describe("M8.1 K01/K02 admin commands, previews and events (T07/T08)", () => {
  it("T08 create validates profile confirmation, factKey conflicts and expiry", () => {
    const store = makeStore();
    const noConfirm = expectRuntimeError(() => store.create(createInput({ requestId: "r1", content: "画像", kind: "profile" }), ADMIN));
    expect(noConfirm.code).toBe("INVALID_COMMAND");
    const profile = store.create(
      createInput({ requestId: "r2", content: "用户偏好简洁回答", kind: "profile", confirmProfile: true }),
      ADMIN,
    );
    expect(profile.kind).toBe("profile");
    expect(profile.confirmedAt).toBe(clock.t);
    expect(profile.record.confirmedAt).toBe(clock.t);

    const past = expectRuntimeError(() =>
      store.create(createInput({ requestId: "r3", content: "过期", expiresAt: clock.t }), ADMIN),
    );
    expect(past.details.reasonCode).toBe("expires_in_past");

    const keyed = store.create(createInput({ requestId: "r4", content: "CSV", factKey: "report.format" }), ADMIN);
    const conflict = expectRuntimeError(() =>
      store.create(createInput({ requestId: "r5", content: "TSV", factKey: "report.format" }), ADMIN),
    );
    expect(conflict.code).toBe("CONFLICT");
    expect(conflict.details).toMatchObject({ reasonCode: "fact_key_conflict", nextAction: "replace", currentRevision: 1 });

    // Scenario scope requires an already-resolved generation.
    const missingGen = expectRuntimeError(() =>
      store.create(createInput({ requestId: "r6", content: "场景", scope: "scenario", scenarioId: "ops", factKey: "report.format" }), ADMIN),
    );
    expect(missingGen.details.reasonCode).toBe("scenario_generation_required");
    const scenarioDetail = store.create(
      createInput({ requestId: "r7", content: "Markdown", scope: "scenario", scenarioId: "ops", factKey: "report.format" }),
      ADMIN,
      { scenarioGeneration: "gen_a", source: "tool", sourceSessionId: "sess_9" },
    );
    expect(scenarioDetail.scope).toBe("scenario");
    expect(scenarioDetail.scenarioGeneration).toBe("gen_a");
    expect(scenarioDetail.source).toBe("tool");
    expect(scenarioDetail.overridesGlobal).toBe(true);
    expect(scenarioDetail.globalSameKey?.id).toBe(keyed.id);
    expect(scenarioDetail.record.sourceSessionId).toBe("sess_9");

    // Bad generation format is rejected.
    const badGen = expectRuntimeError(() =>
      store.create(createInput({ requestId: "r8", content: "坏代次", scope: "scenario", scenarioId: "ops" }), ADMIN, {
        scenarioGeneration: "bad gen!",
      }),
    );
    expect(badGen.details.reasonCode).toBe("invalid_scenario_generation");
    store.dispose();
  });

  it("T08 create accepts an injected scenario generation resolver", () => {
    const store = makeStore("w_test", { resolveScenarioGeneration: (scenarioId) => (scenarioId === "ops" ? "gen_resolved" : null) });
    const detail = store.create(
      createInput({ requestId: "r1", content: "场景记忆", scope: "scenario", scenarioId: "ops", factKey: "a.b" }),
      ADMIN,
    );
    expect(detail.scenarioGeneration).toBe("gen_resolved");
    const view = store.effectiveView("ops", null);
    expect(view.scenarioGeneration).toBe("gen_resolved");
    expect(view.items.map((i) => i.memoryId)).toEqual([detail.id]);
    store.dispose();
  });

  it("T08 edit keeps key and state, bumps revision; superseded records reject governance", () => {
    const store = makeStore();
    const rec = store.create(createInput({ requestId: "c1", content: "旧正文", factKey: "report.format", tags: ["a"] }), ADMIN);
    store.pause(rec.id, { requestId: "p1", expectedRevision: 1, expectedDigest: rec.digest }, ADMIN);
    const paused = store.getDetail(rec.id);
    clock.advance(10);
    const edited = store.edit(
      rec.id,
      { requestId: "e1", expectedRevision: 2, expectedDigest: paused.digest, content: "新正文", title: "新标题", tags: ["b"], expiresAt: clock.t + 5000 },
      ADMIN,
    );
    expect(edited.revision).toBe(3);
    expect(edited.state).toBe("paused");
    expect(edited.factKey).toBe("report.format");
    expect(edited.title).toBe("新标题");
    expect(edited.tags).toEqual(["b"]);
    expect(edited.expiresAt).toBe(clock.t + 5000);
    expect(edited.record.content).toBe("新正文");
    const badExpiry = expectRuntimeError(() =>
      store.edit(rec.id, { requestId: "e2", expectedRevision: 3, expectedDigest: edited.digest, expiresAt: clock.t }, ADMIN),
    );
    expect(badExpiry.details.reasonCode).toBe("expires_in_past");
    store.dispose();
  });

  it("T08 govern binds/unbinds/rekeys factKey, confirms profiles, and keeps confirmedAt when leaving profile", () => {
    const store = makeStore();
    const other = store.create(createInput({ requestId: "c1", content: "另一个值", factKey: "deploy.region" }), ADMIN);
    const rec = store.create(createInput({ requestId: "c2", content: "报表偏好说明" }), ADMIN);

    const bindConflict = expectRuntimeError(() =>
      store.govern(rec.id, { requestId: "g1", expectedRevision: 1, expectedDigest: rec.digest, factKey: "deploy.region" }, ADMIN),
    );
    expect(bindConflict.code).toBe("CONFLICT");
    expect(bindConflict.details.reasonCode).toBe("fact_key_conflict");

    const bound = store.govern(
      rec.id,
      { requestId: "g2", expectedRevision: 1, expectedDigest: rec.digest, factKey: "report.format" },
      ADMIN,
    );
    expect(bound.factKey).toBe("report.format");
    expect(bound.revision).toBe(2);
    expect(store.visibleRecords(wsScope()).map((r) => r.id).sort()).toEqual([other.id, rec.id].sort());

    const notConfirmed = expectRuntimeError(() =>
      store.govern(rec.id, { requestId: "g3", expectedRevision: 2, expectedDigest: bound.digest, kind: "profile" }, ADMIN),
    );
    expect(notConfirmed.details.reasonCode).toBe("profile_confirmation_required");
    const profile = store.govern(
      rec.id,
      { requestId: "g4", expectedRevision: 2, expectedDigest: bound.digest, kind: "profile", confirmProfile: true },
      ADMIN,
    );
    expect(profile.kind).toBe("profile");
    expect(profile.confirmedAt).toBe(clock.t);
    expect(profile.factKey).toBe("report.format");

    const rekeyed = store.govern(
      rec.id,
      { requestId: "g5", expectedRevision: 3, expectedDigest: profile.digest, factKey: "report.layout" },
      ADMIN,
    );
    expect(rekeyed.factKey).toBe("report.layout");
    expect(rekeyed.kind).toBe("profile");

    clock.advance(10);
    const unbound = store.govern(
      rec.id,
      { requestId: "g6", expectedRevision: 4, expectedDigest: rekeyed.digest, factKey: null, kind: "general" },
      ADMIN,
    );
    expect(unbound.factKey).toBeNull();
    expect(unbound.kind).toBe("general");
    // Changing kind away from profile keeps confirmedAt.
    expect(unbound.confirmedAt).toBe(profile.confirmedAt);
    store.dispose();
  });

  it("T08 pause/resume transitions and re-checks; renew requires confirm and never unpauses", () => {
    const store = makeStore();
    const rec = store.create(createInput({ requestId: "c1", content: "可停用", expiresAt: clock.t + 1000 }), ADMIN);
    const paused = store.pause(rec.id, { requestId: "p1", expectedRevision: 1, expectedDigest: rec.digest, reason: "人工停用" }, ADMIN);
    expect(paused.state).toBe("paused");
    expect(paused.effectiveState).toBe("paused");
    // idempotent pause
    const pausedAgain = store.pause(rec.id, { requestId: "p2", expectedRevision: 2, expectedDigest: paused.digest }, ADMIN);
    expect(pausedAgain.state).toBe("paused");
    expect(pausedAgain.revision).toBe(2);

    const resumed = store.resume(rec.id, { requestId: "r1", expectedRevision: 2, expectedDigest: paused.digest }, ADMIN);
    expect(resumed.state).toBe("active");
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([rec.id]);

    const notPaused = expectRuntimeError(() =>
      store.resume(rec.id, { requestId: "r2", expectedRevision: 3, expectedDigest: resumed.digest }, ADMIN),
    );
    expect(notPaused.code).toBe("INVALID_STATE");

    // Pause then let it expire: resume must ask for renew; renew does not unpause.
    store.pause(rec.id, { requestId: "p3", expectedRevision: 3, expectedDigest: resumed.digest }, ADMIN);
    const paused2 = store.getDetail(rec.id);
    clock.advance(2000);
    const expiredResume = expectRuntimeError(() =>
      store.resume(rec.id, { requestId: "r3", expectedRevision: 4, expectedDigest: paused2.digest }, ADMIN),
    );
    expect(expiredResume.code).toBe("CONFLICT");
    expect(expiredResume.details).toMatchObject({ reasonCode: "expired", nextAction: "renew" });

    const noConfirm = expectRuntimeError(() =>
      store.renew(rec.id, { requestId: "rn0", expectedRevision: 4, expectedDigest: paused2.digest, expiresAt: clock.t + 5000, confirm: false as never }, ADMIN),
    );
    expect(noConfirm.code).toBe("INVALID_COMMAND");
    const pastRenew = expectRuntimeError(() =>
      store.renew(rec.id, { requestId: "rn1", expectedRevision: 4, expectedDigest: paused2.digest, expiresAt: clock.t, confirm: true }, ADMIN),
    );
    expect(pastRenew.details.reasonCode).toBe("expires_in_past");
    const renewed = store.renew(
      rec.id,
      { requestId: "rn2", expectedRevision: 4, expectedDigest: paused2.digest, expiresAt: clock.t + 5000, confirm: true },
      ADMIN,
    );
    expect(renewed.expiresAt).toBe(clock.t + 5000);
    expect(renewed.confirmedAt).toBe(clock.t);
    expect(renewed.state).toBe("paused");
    expect(renewed.effectiveState).toBe("paused");
    expect(store.visibleRecords(wsScope())).toEqual([]);
    const resumed2 = store.resume(rec.id, { requestId: "r4", expectedRevision: 5, expectedDigest: renewed.digest }, ADMIN);
    expect(resumed2.state).toBe("active");
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([rec.id]);
    store.dispose();
  });

  it("T08 resume re-checks factKey conflicts", () => {
    const store = makeStore();
    const rec = store.create(createInput({ requestId: "c1", content: "旧值", factKey: "deploy.region" }), ADMIN);
    store.pause(rec.id, { requestId: "p1", expectedRevision: 1, expectedDigest: rec.digest }, ADMIN);
    const paused = store.getDetail(rec.id);
    // External second active record with the same key appears (third-party write).
    writeRecordFileExternal(home, "w_test", makeRecord({ id: "mem_ext", factKey: "deploy.region", content: "外部值", createdAt: clock.t, updatedAt: clock.t }));
    store.rebuildIndex();
    const conflict = expectRuntimeError(() =>
      store.resume(rec.id, { requestId: "r1", expectedRevision: 2, expectedDigest: paused.digest }, ADMIN),
    );
    expect(conflict.code).toBe("CONFLICT");
    expect(conflict.details.reasonCode).toBe("fact_key_conflict");
    store.dispose();
  });

  it("T08 impact preview confirms replace/inherit/remove; refs are actor/action/target bound, single-use, expire after 10 min and vanish on restart", () => {
    const store = makeStore();
    const rec = store.create(createInput({ requestId: "c1", content: "待移除", factKey: "k.one" }), ADMIN);
    const preview = store.previewImpact(rec.id, { action: "remove" }, ADMIN);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.action).toBe("remove");
    expect(preview.targetId).toBe(rec.id);
    expect(preview.currentValue?.memoryId).toBe(rec.id);
    expect(preview.resultValue).toBeNull();
    expect(preview.expiresAt).toBe(clock.t + 10 * 60 * 1000);

    // Missing impactRef
    const missing = expectRuntimeError(() =>
      store.remove(rec.id, { requestId: "rm0", expectedRevision: 1, expectedDigest: rec.digest }, ADMIN),
    );
    expect(missing.code).toBe("CONFLICT");
    expect(missing.details).toMatchObject({ reasonCode: "preview_required", nextAction: "preview_again" });

    // Wrong actor does not consume
    const wrongActor = expectRuntimeError(() =>
      store.remove(rec.id, { requestId: "rm1", expectedRevision: 1, expectedDigest: rec.digest, impactRef: preview.previewRef }, { id: "admin_2" }),
    );
    expect(wrongActor.details.reasonCode).toBe("preview_invalid");

    // Wrong action does not consume
    const wrongAction = expectRuntimeError(() =>
      store.pause(rec.id, { requestId: "p1", expectedRevision: 1, expectedDigest: rec.digest, impactRef: preview.previewRef }, ADMIN),
    );
    expect(wrongAction.details.reasonCode).toBe("preview_invalid");

    // Correct command consumes the preview once.
    store.remove(rec.id, { requestId: "rm2", expectedRevision: 1, expectedDigest: rec.digest, impactRef: preview.previewRef }, ADMIN);

    // Expired preview
    const rec2 = store.create(createInput({ requestId: "c2", content: "另一条" }), ADMIN);
    const preview2 = store.previewImpact(rec2.id, { action: "remove" }, ADMIN);
    clock.advance(10 * 60 * 1000 + 1);
    const expired = expectRuntimeError(() =>
      store.remove(rec2.id, { requestId: "rm3", expectedRevision: 1, expectedDigest: rec2.digest, impactRef: preview2.previewRef }, ADMIN),
    );
    expect(expired.code).toBe("CONFLICT");
    expect(expired.details).toMatchObject({ reasonCode: "preview_expired", nextAction: "preview_again" });

    // Previews do not survive a restart.
    const preview3 = store.previewImpact(rec2.id, { action: "remove" }, ADMIN);
    store.dispose();
    const reopened = makeStore();
    const afterRestart = expectRuntimeError(() =>
      reopened.remove(rec2.id, { requestId: "rm4", expectedRevision: 1, expectedDigest: rec2.digest, impactRef: preview3.previewRef }, ADMIN),
    );
    expect(afterRestart.code).toBe("CONFLICT");
    expect(["preview_invalid", "preview_expired"]).toContain(afterRestart.details.reasonCode);
    expect(afterRestart.details.nextAction).toBe("preview_again");
    reopened.dispose();
  });

  it("T08 preview reports affected records, global reveal and dependent experiences (pluggable lookup)", () => {
    const store = makeStore();
    const globalCsv = store.create(createInput({ requestId: "c1", content: "报表导出用 CSV", title: "报表格式", factKey: "report.format" }), ADMIN);
    const scenarioMd = store.create(
      createInput({ requestId: "c2", content: "报表导出用 Markdown", title: "报表格式", scope: "scenario", scenarioId: "ops", factKey: "report.format" }),
      ADMIN,
      { scenarioGeneration: "gen_a" },
    );
    store.setDependentLookup((ref) => {
      if (ref.factKey === "report.format") {
        return [{ experienceId: "exp_export", versionId: "xv_1", methodKey: "export.report", dependencyKind: "fact", reason: "fact_dependency" }];
      }
      return [];
    });

    const detail = store.getDetail(scenarioMd.id);
    expect(detail.dependents).toHaveLength(1);
    expect(detail.overridesGlobal).toBe(true);
    expect(store.getDetail(globalCsv.id).blocksGlobal).toBe(false);

    const preview = store.previewImpact(scenarioMd.id, { action: "inherit" }, ADMIN);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.scenarioGeneration).toBe("gen_a");
    expect(preview.currentValue).toMatchObject({ memoryId: scenarioMd.id, scope: "scenario" });
    expect(preview.resultValue).toMatchObject({ memoryId: globalCsv.id, scope: "workspace" });
    expect(preview.inheritsGlobal).toBe(true);
    expect(preview.revealsGlobal).toBe(true);
    expect(preview.dependentExperiences).toHaveLength(1);
    expect(preview.affected.map((a) => `${a.id}:${a.role}`)).toEqual([
      `${scenarioMd.id}:target`,
      `${globalCsv.id}:global_same_key`,
    ]);

    // Preview for create with id null.
    const createPreview = store.previewImpact(null, { action: "create", scope: "workspace", factKey: "report.format" }, ADMIN);
    expect(createPreview.requiresConfirmation).toBe(false);
    expect(createPreview.targetId).toBeNull();
    expect(createPreview.affected.map((a) => a.id)).toContain(globalCsv.id);

    // Inherit executes and reveals the global CSV in the scenario.
    const inherited = store.inherit(
      scenarioMd.id,
      { requestId: "inh1", expectedRevision: 1, expectedDigest: scenarioMd.digest, impactRef: preview.previewRef },
      ADMIN,
    );
    expect(inherited.removedId).toBe(scenarioMd.id);
    expect(inherited.visibleAfter).toMatchObject({ memoryId: globalCsv.id, origin: "workspace", factKey: "report.format" });
    const view = store.effectiveView("ops", "gen_a");
    expect(view.items.map((i) => i.memoryId)).toEqual([globalCsv.id]);
    expect(view.blockedKeys).toEqual([]);
    // Inherit on a workspace record is rejected.
    const previewWs = store.previewImpact(globalCsv.id, { action: "inherit" }, ADMIN);
    const notScenario = expectRuntimeError(() =>
      store.inherit(globalCsv.id, { requestId: "inh2", expectedRevision: 1, expectedDigest: globalCsv.digest, impactRef: previewWs.previewRef }, ADMIN),
    );
    expect(notScenario.code).toBe("INVALID_COMMAND");
    expect(notScenario.details.reasonCode).toBe("inherit_requires_scenario");
    store.dispose();
  });

  it("T08 replace works for keyed and unkeyed records; old value never revives when new is removed", () => {
    const store = makeStore();
    const unkeyed = store.create(createInput({ requestId: "c1", content: "无键旧内容", title: "旧" }), ADMIN);
    const p1 = store.previewImpact(unkeyed.id, { action: "replace" }, ADMIN);
    const replaced = store.replace(
      unkeyed.id,
      { requestId: "rep_u", expectedRevision: 1, expectedDigest: unkeyed.digest, content: "无键新内容", impactRef: p1.previewRef },
      ADMIN,
    );
    expect(replaced.record.supersedes).toBe(unkeyed.id);
    expect(store.getDetail(unkeyed.id).state).toBe("superseded");
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["无键新内容"]);
    // Removing the new record does not auto-restore the old one.
    const p2 = store.previewImpact(replaced.record.id, { action: "remove" }, ADMIN);
    store.remove(replaced.record.id, { requestId: "rm_new", expectedRevision: 1, expectedDigest: replaced.record.digest, impactRef: p2.previewRef }, ADMIN);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.getDetail(unkeyed.id).state).toBe("superseded");

    // Keyed replace keeps the key and the scope.
    const keyed = store.create(createInput({ requestId: "c2", content: "区块 A", factKey: "deploy.region" }), ADMIN);
    const p3 = store.previewImpact(keyed.id, { action: "replace", factKey: "deploy.region" }, ADMIN);
    const replacedKeyed = store.replace(
      keyed.id,
      { requestId: "rep_k", expectedRevision: 1, expectedDigest: keyed.digest, content: "区块 B", impactRef: p3.previewRef },
      ADMIN,
    );
    expect(replacedKeyed.record.factKey).toBe("deploy.region");
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["区块 B"]);
    const supersededDetail = store.getDetail(keyed.id);
    const again = expectRuntimeError(() =>
      store.replace(
        keyed.id,
        { requestId: "rep_k2", expectedRevision: supersededDetail.revision, expectedDigest: supersededDetail.digest, content: "区块 C" },
        ADMIN,
      ),
    );
    expect(again.details.reasonCode).toBe("superseded_immutable");
    // Replace requires an impact preview reference.
    const fresh = store.create(createInput({ requestId: "c3", content: "需要预览" }), ADMIN);
    const noPreview = expectRuntimeError(() =>
      store.replace(fresh.id, { requestId: "rep_np", expectedRevision: 1, expectedDigest: fresh.digest, content: "替换" }, ADMIN),
    );
    expect(noPreview.code).toBe("CONFLICT");
    expect(noPreview.details).toMatchObject({ reasonCode: "preview_required", nextAction: "preview_again" });
    store.dispose();
  });

  it("T08 list: filters (scope/q/tag/kind/state/factKey), stable pagination, cursor bound to filter", () => {
    const store = makeStore();
    const a = store.create(createInput({ requestId: "a", content: "报表导出用 CSV", tags: ["report"], factKey: "report.format" }), ADMIN);
    const b = store.create(createInput({ requestId: "b", content: "深色主题偏好", tags: ["ui"], kind: "preference" }), ADMIN);
    clock.advance(10);
    const c = store.create(
      createInput({ requestId: "c", content: "场景报表说明", tags: ["report"], scope: "scenario", scenarioId: "ops" }),
      ADMIN,
      { scenarioGeneration: "gen_a" },
    );
    const d = store.create(createInput({ requestId: "d", content: "将被停用", tags: ["ui"] }), ADMIN);
    store.pause(d.id, { requestId: "pd", expectedRevision: 1, expectedDigest: d.digest }, ADMIN);

    const all = store.list({ scope: "all", scenarioId: "ops" });
    // Pausing d bumps its updatedAt (t+11), so d sorts before c (t+10); ties use id ascending.
    expect(all.items.map((i) => i.id)).toEqual([d.id, c.id, a.id, b.id]);
    expect(store.list({ scope: "workspace" }).items.map((i) => i.id)).toEqual([d.id, a.id, b.id]);
    expect(store.list({ scope: "scenario", scenarioId: "ops" }).items.map((i) => i.id)).toEqual([c.id]);
    expect(store.list({ scope: "scenario", scenarioId: "other" }).items).toEqual([]);
    expect(store.list({ scope: "all", scenarioId: "ops", q: "报表" }).items.map((i) => i.id).sort()).toEqual([a.id, c.id].sort());
    expect(store.list({ scope: "all", scenarioId: "ops", tag: "ui" }).items.map((i) => i.id)).toEqual([d.id, b.id]);
    expect(store.list({ scope: "all", scenarioId: "ops", kind: "preference" }).items.map((i) => i.id)).toEqual([b.id]);
    expect(store.list({ scope: "all", scenarioId: "ops", factKey: "report.format" }).items.map((i) => i.id)).toEqual([a.id]);
    const pausedList = store.list({ scope: "all", scenarioId: "ops", state: "paused" });
    expect(pausedList.items.map((i) => i.id)).toEqual([d.id]);
    expect(pausedList.items[0].effectiveState).toBe("paused");
    expect(pausedList.items[0].effectiveReason).toBe("paused");
    // Disputed key conflict surfaces in effectiveState filtering.
    writeRecordFileExternal(home, "w_test", makeRecord({ id: "mem_dup", factKey: "report.format", content: "另一份 CSV", createdAt: clock.t, updatedAt: clock.t }));
    store.rebuildIndex();
    const disputedList = store.list({ scope: "all", scenarioId: "ops", state: "disputed" });
    expect(disputedList.items.map((i) => i.id).sort()).toEqual([a.id, "mem_dup"].sort());
    expect(disputedList.items.every((i) => i.effectiveReason === "fact_key_conflict")).toBe(true);
    store.dispose();
  });

  it("T08 list pagination walks all records deterministically and rejects cursors from other filters", () => {
    const store = makeStore();
    const one = store.create(createInput({ requestId: "r1", content: "一", tags: ["t"] }), ADMIN);
    const two = store.create(createInput({ requestId: "r2", content: "二", tags: ["t"] }), ADMIN);
    const three = store.create(createInput({ requestId: "r3", content: "三", tags: ["t"] }), ADMIN);
    // Same updatedAt: id ascending tie-break.
    const page1 = store.list({ scope: "all", scenarioId: "ops", tag: "t", limit: 1 });
    expect(page1.items.map((i) => i.id)).toEqual([one.id]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = store.list({ scope: "all", scenarioId: "ops", tag: "t", limit: 1, cursor: page1.nextCursor! });
    expect(page2.items.map((i) => i.id)).toEqual([two.id]);
    const page3 = store.list({ scope: "all", scenarioId: "ops", tag: "t", limit: 1, cursor: page2.nextCursor! });
    expect(page3.items.map((i) => i.id)).toEqual([three.id]);
    expect(page3.nextCursor).toBeNull();

    // Same cursor with a different filter is rejected.
    const bad = expectRuntimeError(() => store.list({ scope: "all", scenarioId: "ops", tag: "other", cursor: page1.nextCursor! }));
    expect(bad.code).toBe("INVALID_COMMAND");
    expect(bad.details.reasonCode).toBe("invalid_cursor");
    const garbage = expectRuntimeError(() => store.list({ scope: "all", scenarioId: "ops", cursor: "not-a-cursor" }));
    expect(garbage.details.reasonCode).toBe("invalid_cursor");
    // Invalid queries are rejected.
    const badQuery = expectRuntimeError(() => store.list({ scope: "workspace", scenarioId: "ops" } as never));
    expect(badQuery.code).toBe("INVALID_COMMAND");
    store.dispose();
  });

  it("T08 getDetail returns NOT_FOUND for missing ids and includes sameKeyConflicts and globalSameKey", () => {
    const store = makeStore();
    const missing = expectRuntimeError(() => store.getDetail("mem_missing"));
    expect(missing.code).toBe("NOT_FOUND");
    expect(expectRuntimeError(() => store.getDetail("bad id!")).code).toBe("NOT_FOUND");
    const global = store.create(createInput({ requestId: "g", content: "全局值", factKey: "report.format" }), ADMIN);
    const scenario = store.create(
      createInput({ requestId: "s", content: "场景值", scope: "scenario", scenarioId: "ops", factKey: "report.format" }),
      ADMIN,
      { scenarioGeneration: "gen_a" },
    );
    const detail = store.getDetail(scenario.id);
    expect(detail.globalSameKey).toMatchObject({ id: global.id, title: global.title });
    // External conflicting record in the same scenario/gen shares the key.
    writeRecordFileExternal(
      home,
      "w_test",
      makeRecord({
        id: "mem_conflict",
        scope: "scenario",
        scenarioId: "ops",
        scenarioGeneration: "gen_a",
        factKey: "report.format",
        content: "同键冲突值",
        createdAt: clock.t,
        updatedAt: clock.t + 100,
      }),
    );
    store.rebuildIndex();
    const conflicted = store.getDetail(scenario.id);
    expect(conflicted.sameKeyConflicts.map((c) => c.id)).toEqual(["mem_conflict"]);
    expect(conflicted.effectiveState).toBe("disputed");
    expect(conflicted.blocksGlobal).toBe(true);
    const view = store.effectiveView("ops", "gen_a");
    expect(view.items).toEqual([]);
    expect(view.blockedKeys).toEqual([{ factKey: "report.format", reason: "disputed", recordId: "mem_conflict" }]);
    store.dispose();
  });

  it("T08 change events fire after durable commits for create/edit/govern/pause/resume/renew/replace/inherit/remove", () => {
    const store = makeStore();
    const events: MemoryChange[] = [];
    const unsubscribe = store.onChange((change) => events.push(change));
    const rec = store.create(createInput({ requestId: "c1", content: "事件一", factKey: "k.a" }), ADMIN);
    store.edit(rec.id, { requestId: "e1", expectedRevision: 1, expectedDigest: rec.digest, content: "事件二" }, ADMIN);
    const edited = store.getDetail(rec.id);
    store.govern(rec.id, { requestId: "g1", expectedRevision: 2, expectedDigest: edited.digest, factKey: "k.b" }, ADMIN);
    const governed = store.getDetail(rec.id);
    store.pause(rec.id, { requestId: "p1", expectedRevision: 3, expectedDigest: governed.digest }, ADMIN);
    const paused = store.getDetail(rec.id);
    store.resume(rec.id, { requestId: "r1", expectedRevision: 4, expectedDigest: paused.digest }, ADMIN);
    const resumed = store.getDetail(rec.id);
    store.renew(rec.id, { requestId: "rn1", expectedRevision: 5, expectedDigest: resumed.digest, expiresAt: clock.t + 10_000, confirm: true }, ADMIN);
    const renewed = store.getDetail(rec.id);
    const pRep = store.previewImpact(rec.id, { action: "replace" }, ADMIN);
    const replaced = store.replace(rec.id, { requestId: "rep1", expectedRevision: 6, expectedDigest: renewed.digest, content: "替代值", impactRef: pRep.previewRef }, ADMIN);
    const pRem = store.previewImpact(replaced.record.id, { action: "remove" }, ADMIN);
    store.remove(replaced.record.id, { requestId: "rm1", expectedRevision: 1, expectedDigest: replaced.record.digest, impactRef: pRem.previewRef }, ADMIN);

    expect(events.map((e) => e.kind)).toEqual([
      "created",
      "edited",
      "governed",
      "paused",
      "resumed",
      "renewed",
      "replaced",
      "removed",
    ]);
    expect(events[0]).toMatchObject({ kind: "created", id: rec.id, scope: "workspace", factKey: "k.a", at: clock.t });
    expect(events[2]).toMatchObject({ kind: "governed", id: rec.id, factKey: "k.b", previousFactKey: "k.a" });
    expect(events[6]).toMatchObject({ kind: "replaced", id: replaced.record.id, previousId: rec.id, factKey: "k.b" });
    expect(events[7]).toMatchObject({ kind: "removed", id: replaced.record.id });

    unsubscribe();
    store.create(createInput({ requestId: "after_unsub", content: "不再收到" }), ADMIN);
    expect(events).toHaveLength(8);
    store.dispose();
  });

  it("T08 inherit emits an inherited event and remove of a scenario override restores the global value", () => {
    const store = makeStore();
    const events: MemoryChange[] = [];
    store.onChange((change) => events.push(change));
    const global = store.create(createInput({ requestId: "g", content: "CSV", factKey: "report.format" }), ADMIN);
    const scenario = store.create(
      createInput({ requestId: "s", content: "Markdown", scope: "scenario", scenarioId: "ops", factKey: "report.format" }),
      ADMIN,
      { scenarioGeneration: "gen_a" },
    );
    const preview = store.previewImpact(scenario.id, { action: "inherit" }, ADMIN);
    store.inherit(scenario.id, { requestId: "inh", expectedRevision: 1, expectedDigest: scenario.digest, impactRef: preview.previewRef }, ADMIN);
    expect(events.at(-1)).toMatchObject({ kind: "inherited", id: scenario.id, scope: "scenario", scenarioId: "ops", factKey: "report.format" });
    expect(store.visibleRecords({ workspaceId: "w_test", scenarioId: "ops", scenarioGeneration: "gen_a" }).map((r) => r.id)).toEqual([global.id]);
    // Tombstone blocks late reflection write-back of the removed scenario content.
    const scope = { workspaceId: "w_test", scenarioId: "ops", scenarioGeneration: "gen_a" };
    expect(store.isContentTombstoned(scope, memoryContentDigest("Markdown"))).toBe(true);
    expect(store.isContentTombstoned({ workspaceId: "w_test", scenarioId: "ops", scenarioGeneration: "gen_b" }, memoryContentDigest("Markdown"))).toBe(false);
    store.dispose();
  });
});
