// M8.1 ordinary memory (K01/K02/K03) — contract tests rewritten for the new
// design: strict Markdown fact source + rebuildable index, scoped single-value
// visibility, tool/reflection write guards, expiry/clock rollback.
// Deep K01 fault/index tests live in test/m8/memory-store.test.ts and pure
// lifecycle tests in test/m8/memory-lifecycle.test.ts.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_WRITE_BLOCKED_NOTE, type MemoryRecord } from "@reprise-lab/protocol";
import { extractRememberContent } from "../src/memory/reflect.js";
import { memoryRecordDigest as memoryRecordDigestOf } from "../src/memory/codec.js";
import {
  deriveMemoryTitle,
  memoryContentDigest,
  normalizeMemoryTags,
  tokenizeForRecall,
} from "../src/memory/store.js";
import { RuntimeError } from "../src/errors.js";
import type { MemoryScopeRef } from "../src/memory/lifecycle.js";
import { MemoryStore } from "../src/memory/store.js";
import {
  TestClock,
  createInput,
  makeRecord,
  makeTempHome,
  memoryDir,
  openStore,
  scScope,
  sequentialIds,
  wsScope,
  writeRecordFileExternal,
} from "./m8/memory-helpers.js";

const ADMIN = { id: "admin_1" };

function expectError(fn: () => unknown): RuntimeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    return err as RuntimeError;
  }
  throw new Error("expected RuntimeError");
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

function makeStore(workspaceId = "w_test"): MemoryStore {
  return openStore(home, workspaceId, {
    now: clock.now,
    idFactory: sequentialIds("mem"),
    resolveScenarioGeneration: (scenarioId) => (scenarioId === "ops" ? "gen_a" : null),
  });
}

/** Five model-facing entry paths for one scope (admin view, recall, core, search, read-by-id). */
function snapshotPaths(store: MemoryStore, scope: MemoryScopeRef) {
  const view = store.effectiveView(scope.scenarioId, scope.scenarioGeneration);
  const visible = store.visibleRecords(scope).map((record) => record.id);
  const recall = store.recall(scope, "报表导出用什么格式", 10).map((record) => record.id);
  const search = (query: string): string[] => store.search(scope, query, 10).map((record) => record.id);
  const core = store.coreMemories(scope, 10).map((record) => record.id);
  const read = (id: string): string | null => store.readVisible(scope, id)?.id ?? null;
  return { view, visible, recall, search, core, read };
}

function createScenario(
  store: MemoryStore,
  requestId: string,
  scenarioId: string,
  scenarioGeneration: string,
  content: string,
  extra: Partial<Parameters<MemoryStore["create"]>[0]> = {},
) {
  return store.create(
    createInput({ requestId, content, scope: "scenario", scenarioId, ...extra }),
    ADMIN,
    { scenarioGeneration },
  );
}

describe("M8.1 T08 — five-path decision table (K02 决策样例)", () => {
  function buildFixture() {
    const store = makeStore();
    const globalCsv = store.create(
      createInput({ requestId: "g_csv", title: "报表格式", content: "报表导出用 CSV", factKey: "report.format" }),
      ADMIN,
    );
    const globalProfile = store.create(
      createInput({ requestId: "g_prof", title: "全局画像", content: "用户偏好简洁回答", kind: "profile", confirmProfile: true }),
      ADMIN,
    );
    const scenarioMd = createScenario(store, "s_md", "ops", "gen_a", "报表导出用 Markdown", {
      title: "报表格式",
      factKey: "report.format",
    });
    const note1 = createScenario(store, "s_note1", "ops", "gen_a", "报表导出补充说明：先确认口径", {
      title: "补充说明一",
    });
    const note2 = createScenario(store, "s_note2", "ops", "gen_a", "第二条未绑定键的普通说明", {
      title: "补充说明二",
    });
    const otherGen = createScenario(store, "s_old", "ops", "gen_old", "旧代次报表值", {
      title: "旧代次",
      factKey: "report.format",
    });
    const scenarioProfile = createScenario(store, "s_prof", "ops", "gen_a", "本场景画像内容", {
      title: "场景画像",
      kind: "profile",
      confirmProfile: true,
    });
    const scenarioCore = createScenario(store, "s_core", "ops", "gen_a", "本场景核心画像内容", {
      title: "场景核心画像",
      kind: "profile",
      confirmProfile: true,
    });
    return { store, globalCsv, globalProfile, scenarioMd, note1, note2, otherGen, scenarioProfile, scenarioCore };
  }

  it("T08 baseline: global CSV vs scenario Markdown across admin view, injection, core, search and read", () => {
    const { store, globalCsv, globalProfile, scenarioMd, note1, note2, otherGen, scenarioProfile, scenarioCore } = buildFixture();
    // Row 5: the scenario core profile is paused -> invisible everywhere on the model side.
    const pausedDetail = store.pause(
      scenarioCore.id,
      { requestId: "pause_core", expectedRevision: 1, expectedDigest: scenarioCore.digest },
      ADMIN,
    );
    expect(pausedDetail.effectiveState).toBe("paused");

    // Default/workspace scope: only global records.
    const ws = snapshotPaths(store, wsScope());
    expect(ws.visible.sort()).toEqual([globalCsv.id, globalProfile.id].sort());
    expect(ws.view.items.map((i) => i.memoryId).sort()).toEqual([globalCsv.id, globalProfile.id].sort());
    expect(ws.recall[0]).toBe(globalCsv.id);
    expect(ws.search("报表导出")).toContain(globalCsv.id);
    expect(ws.search("报表导出")).not.toContain(scenarioMd.id);
    expect(ws.core).toEqual([globalProfile.id]);
    expect(ws.read(globalCsv.id)).toBe(globalCsv.id);
    expect(ws.read(scenarioMd.id)).toBeNull();
    expect(ws.read(note1.id)).toBeNull();
    expect(ws.read(scenarioProfile.id)).toBeNull();

    // Scenario ops / gen_a: global CSV is overridden by the scenario Markdown value.
    const opsScope = scScope("ops", "gen_a");
    const ops = snapshotPaths(store, opsScope);
    expect(ops.visible).not.toContain(globalCsv.id);
    expect(ops.visible).not.toContain(otherGen.id);
    expect(ops.visible).not.toContain(scenarioCore.id);
    expect(ops.visible).toEqual(expect.arrayContaining([scenarioMd.id, note1.id, note2.id, scenarioProfile.id, globalProfile.id]));
    const viewIds = ops.view.items.map((i) => i.memoryId);
    expect(viewIds).not.toContain(globalCsv.id);
    expect(viewIds).toContain(scenarioMd.id);
    expect(ops.view.items.find((i) => i.memoryId === scenarioMd.id)?.origin).toBe("scenario");
    expect(ops.view.items.find((i) => i.memoryId === globalProfile.id)?.origin).toBe("workspace");
    expect(ops.view.items.find((i) => i.memoryId === scenarioMd.id)?.content).toBe("报表导出用 Markdown");
    expect(ops.recall[0]).toBe(scenarioMd.id);
    expect(ops.recall).not.toContain(globalCsv.id);
    expect(ops.search("报表导出")).not.toContain(globalCsv.id);
    expect(ops.search("报表导出")).toContain(scenarioMd.id);
    expect(ops.search("口径")).toContain(note1.id);
    expect(ops.search("普通说明")).toContain(note2.id);
    expect(ops.core.slice(0, 2)).toEqual([scenarioProfile.id, globalProfile.id]);
    expect(ops.read(scenarioMd.id)).toBe(scenarioMd.id);
    expect(ops.read(globalCsv.id)).toBeNull();
    expect(ops.read(otherGen.id)).toBeNull();
    expect(ops.read(note1.id)).toBe(note1.id);
    expect(ops.read(note2.id)).toBe(note2.id);

    // A different generation of the same scenario id sees only workspace globals.
    const newGen = snapshotPaths(store, scScope("ops", "gen_new"));
    expect(newGen.visible).toEqual(expect.arrayContaining([globalCsv.id, globalProfile.id]));
    expect(newGen.visible).not.toContain(scenarioMd.id);
    expect(newGen.visible).not.toContain(otherGen.id);
    expect(newGen.recall[0]).toBe(globalCsv.id);
    expect(newGen.read(globalCsv.id)).toBe(globalCsv.id);
    expect(newGen.read(scenarioMd.id)).toBeNull();

    // Admin side shows everything: the override flags on the scenario record and global key.
    const scenarioDetail = store.getDetail(scenarioMd.id);
    expect(scenarioDetail.overridesGlobal).toBe(true);
    expect(scenarioDetail.blocksGlobal).toBe(false);
    expect(scenarioDetail.effectiveState).toBe("active");
    expect(scenarioDetail.globalSameKey).toMatchObject({ id: globalCsv.id, effectiveState: "active" });
    const globalDetail = store.getDetail(globalCsv.id);
    expect(globalDetail.effectiveState).toBe("active");
    expect(globalDetail.overridesGlobal).toBe(false);
    expect(globalDetail.blocksGlobal).toBe(false);
    const adminList = store.list({ scope: "all", scenarioId: "ops" });
    expect(adminList.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([globalCsv.id, scenarioMd.id, otherGen.id, scenarioProfile.id, scenarioCore.id]),
    );
    expect(store.list({ scope: "scenario", scenarioId: "ops" }).items.map((i) => i.id)).toEqual(
      expect.arrayContaining([scenarioMd.id, note1.id, note2.id, otherGen.id]),
    );
    expect(store.list({ scope: "scenario", scenarioId: "ops" }).items.map((i) => i.id)).not.toContain(globalCsv.id);
    // Paused core profile is visible in the admin list (filterable) but nowhere on the model side.
    expect(store.list({ scope: "all", scenarioId: "ops", state: "paused" }).items.map((i) => i.id)).toEqual([scenarioCore.id]);
    store.dispose();
  });

  it("T08 row 5: paused core profile is invisible to recall, search, coreMemories, effectiveView and readVisible", () => {
    const { store, globalProfile, scenarioProfile, scenarioCore } = buildFixture();
    store.pause(scenarioCore.id, { requestId: "pause_core", expectedRevision: 1, expectedDigest: scenarioCore.digest }, ADMIN);
    const opsScope = scScope("ops", "gen_a");
    const ops = snapshotPaths(store, opsScope);
    expect(ops.visible).not.toContain(scenarioCore.id);
    expect(ops.view.items.map((i) => i.memoryId)).not.toContain(scenarioCore.id);
    expect(ops.core).toEqual([scenarioProfile.id, globalProfile.id]);
    expect(ops.core).not.toContain(scenarioCore.id);
    expect(ops.search("核心画像")).not.toContain(scenarioCore.id);
    expect(ops.recall).not.toContain(scenarioCore.id);
    expect(ops.read(scenarioCore.id)).toBeNull();
    // Same "not found" shape as an unknown id for callers.
    expect(store.readVisible(opsScope, "mem_does_not_exist")).toBeNull();
    // Admin can still see it and filter by paused.
    const paused = store.list({ scope: "all", scenarioId: "ops", state: "paused" });
    expect(paused.items.map((i) => i.id)).toEqual([scenarioCore.id]);
    expect(store.getDetail(scenarioCore.id).effectiveReason).toBe("paused");
    // Default session is unaffected (global profile only).
    expect(snapshotPaths(store, wsScope()).core).toEqual([globalProfile.id]);
    store.dispose();
  });

  it("T08 row 2: a paused scenario override blocks the global key in that scenario; default still sees CSV; resume restores Markdown", () => {
    const { store, globalCsv, scenarioMd, note1 } = buildFixture();
    const opsScope = scScope("ops", "gen_a");
    const paused = store.pause(scenarioMd.id, { requestId: "p_md", expectedRevision: 1, expectedDigest: scenarioMd.digest }, ADMIN);
    expect(paused.state).toBe("paused");

    const ops = snapshotPaths(store, opsScope);
    // Keyed records are blocked: neither the scenario Markdown nor the global CSV is offered.
    expect(ops.visible).not.toContain(scenarioMd.id);
    expect(ops.visible).not.toContain(globalCsv.id);
    expect(ops.view.items.map((i) => i.memoryId)).not.toContain(scenarioMd.id);
    expect(ops.view.items.map((i) => i.memoryId)).not.toContain(globalCsv.id);
    expect(ops.view.blockedKeys).toEqual([{ factKey: "report.format", reason: "paused", recordId: scenarioMd.id }]);
    expect(ops.recall).not.toContain(globalCsv.id);
    expect(ops.recall).not.toContain(scenarioMd.id);
    expect(ops.search("报表导出")).not.toContain(globalCsv.id);
    expect(ops.search("报表导出")).not.toContain(scenarioMd.id);
    expect(ops.search("口径")).toContain(note1.id);
    expect(ops.read(globalCsv.id)).toBeNull();
    expect(ops.read(scenarioMd.id)).toBeNull();

    // Admin view: scenario record shows it still overrides global but provides no value.
    const detail = store.getDetail(scenarioMd.id);
    expect(detail.state).toBe("paused");
    expect(detail.effectiveState).toBe("paused");
    expect(detail.blocksGlobal).toBe(true);
    expect(detail.overridesGlobal).toBe(false);
    const globalDetail = store.getDetail(globalCsv.id);
    expect(globalDetail.effectiveState).toBe("active");
    expect(globalDetail.blocksGlobal).toBe(false);

    // Default session and another scenario generation still see the global CSV.
    const ws = snapshotPaths(store, wsScope());
    expect(ws.visible).toContain(globalCsv.id);
    expect(ws.recall).toContain(globalCsv.id);
    expect(ws.read(globalCsv.id)).toBe(globalCsv.id);
    expect(ws.search("报表导出")).toContain(globalCsv.id);
    expect(ws.view.items.map((i) => i.memoryId)).toContain(globalCsv.id);
    const newGen = snapshotPaths(store, scScope("ops", "gen_new"));
    expect(newGen.visible).toContain(globalCsv.id);
    expect(newGen.visible).not.toContain(scenarioMd.id);

    // Resume restores the Markdown override and hides CSV again.
    const resumed = store.resume(
      scenarioMd.id,
      { requestId: "r_md", expectedRevision: 2, expectedDigest: paused.digest },
      ADMIN,
    );
    expect(resumed.state).toBe("active");
    const opsAfter = snapshotPaths(store, opsScope);
    expect(opsAfter.visible).toContain(scenarioMd.id);
    expect(opsAfter.visible).not.toContain(globalCsv.id);
    expect(opsAfter.view.blockedKeys).toEqual([]);
    expect(opsAfter.read(scenarioMd.id)).toBe(scenarioMd.id);
    expect(opsAfter.read(globalCsv.id)).toBeNull();
    store.dispose();
  });

  it("T08 row 2 (expired): an expired scenario override blocks the global key until explicitly renewed", () => {
    const store = makeStore();
    const globalRegion = store.create(createInput({ requestId: "g_reg", title: "部署区域", content: "华东", factKey: "deploy.region" }), ADMIN);
    const scenarioRegion = store.create(
      createInput({ requestId: "s_reg", title: "部署区域", content: "华北", scope: "scenario", scenarioId: "ops", factKey: "deploy.region", expiresAt: clock.t + 1000 }),
      ADMIN,
      { scenarioGeneration: "gen_a" },
    );
    const opsScope = scScope("ops", "gen_a");
    expect(store.visibleRecords(opsScope).map((r) => r.id)).toEqual([scenarioRegion.id]);
    clock.advance(1000);
    const ops = snapshotPaths(store, opsScope);
    expect(ops.visible).not.toContain(scenarioRegion.id);
    expect(ops.visible).not.toContain(globalRegion.id);
    expect(ops.view.blockedKeys).toEqual([{ factKey: "deploy.region", reason: "expired", recordId: scenarioRegion.id }]);
    expect(ops.read(globalRegion.id)).toBeNull();
    expect(ops.read(scenarioRegion.id)).toBeNull();
    const expired = store.list({ scope: "all", scenarioId: "ops", state: "expired" });
    expect(expired.items.map((i) => i.id)).toEqual([scenarioRegion.id]);
    expect(store.getDetail(scenarioRegion.id).blocksGlobal).toBe(true);
    // Default session still sees the global value.
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([globalRegion.id]);
    // Explicit renew + confirmation brings the scenario value back.
    const renewed = store.renew(
      scenarioRegion.id,
      { requestId: "renew_reg", expectedRevision: 1, expectedDigest: scenarioRegion.digest, expiresAt: clock.t + 5000, confirm: true },
      ADMIN,
    );
    expect(renewed.expiresAt).toBe(clock.t + 5000);
    expect(store.visibleRecords(opsScope).map((r) => r.id)).toEqual([scenarioRegion.id]);
    expect(store.effectiveView("ops", "gen_a").blockedKeys).toEqual([]);
    store.dispose();
  });

  it("T08 row 2 (disputed/invalid): a disputed or broken scenario override blocks the global key", () => {
    const store = makeStore();
    const globalMode = store.create(createInput({ requestId: "g_mode", content: "生产", factKey: "env.mode" }), ADMIN);
    const scenarioMode = createScenario(store, "s_mode", "ops", "gen_a", "预发", { factKey: "env.mode" });
    // External third record with the same key in the same scenario generation -> disputed.
    writeRecordFileExternal(
      home,
      "w_test",
      makeRecord({
        id: "mem_ext_conflict",
        scope: "scenario",
        scenarioId: "ops",
        scenarioGeneration: "gen_a",
        factKey: "env.mode",
        content: "另一个值",
        createdAt: clock.t,
        updatedAt: clock.t + 50,
      }),
    );
    store.rebuildIndex();
    const opsScope = scScope("ops", "gen_a");
    expect(store.visibleRecords(opsScope)).toEqual([]);
    const view = store.effectiveView("ops", "gen_a");
    expect(view.blockedKeys).toEqual([{ factKey: "env.mode", reason: "disputed", recordId: "mem_ext_conflict" }]);
    expect(store.readVisible(opsScope, globalMode.id)).toBeNull();
    expect(store.readVisible(opsScope, scenarioMode.id)).toBeNull();
    expect(store.list({ scope: "all", scenarioId: "ops", state: "disputed" }).items.map((i) => i.id).sort()).toEqual(
      [scenarioMode.id, "mem_ext_conflict"].sort(),
    );
    // Default session still sees the global value.
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([globalMode.id]);

    // Invalid supersede chain on a scenario keyed record also blocks the key.
    const store2 = makeStore("w_second");
    const globalKey = store2.create(createInput({ requestId: "g2", content: "全局值", factKey: "report.format" }), ADMIN);
    const otherKey = store2.create(createInput({ requestId: "g3", content: "别的键", factKey: "other.key" }), ADMIN);
    writeRecordFileExternal(
      home,
      "w_second",
      makeRecord({
        id: "mem_bad_chain",
        workspaceId: "w_second",
        scope: "scenario",
        scenarioId: "ops",
        scenarioGeneration: "gen_a",
        factKey: "report.format",
        content: "坏链覆盖值",
        supersedes: otherKey.id,
        createdAt: clock.t,
        updatedAt: clock.t,
      }),
    );
    store2.rebuildIndex();
    const ops2 = scScope("ops", "gen_a", "w_second");
    // Only the unrelated workspace key stays visible; the blocked report.format key serves nothing.
    expect(store2.visibleRecords(ops2).map((r) => r.id)).toEqual([otherKey.id]);
    expect(store2.effectiveView("ops", "gen_a").blockedKeys).toEqual([
      { factKey: "report.format", reason: "invalid", recordId: "mem_bad_chain" },
    ]);
    expect(store2.readVisible(ops2, globalKey.id)).toBeNull();
    const badDetail = store2.getDetail("mem_bad_chain");
    expect(badDetail.effectiveState).toBe("invalid");
    expect(badDetail.effectiveReason).toBe("supersede_chain_inconsistent");
    expect(store2.visibleRecords(wsScope("w_second")).map((r) => r.id).sort()).toEqual([globalKey.id, otherKey.id].sort());
    store.dispose();
    store2.dispose();
  });

  it("T08 row 3: restore inheritance previews the reveal, removes the override, and global shows again", () => {
    const { store, globalCsv, scenarioMd, note1 } = buildFixture();
    const opsScope = scScope("ops", "gen_a");
    const preview = store.previewImpact(scenarioMd.id, { action: "inherit" }, ADMIN);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.currentValue).toMatchObject({ memoryId: scenarioMd.id, scope: "scenario" });
    expect(preview.resultValue).toMatchObject({ memoryId: globalCsv.id, scope: "workspace" });
    expect(preview.inheritsGlobal).toBe(true);
    expect(preview.revealsGlobal).toBe(true);

    const result = store.inherit(
      scenarioMd.id,
      { requestId: "inherit_md", expectedRevision: 1, expectedDigest: scenarioMd.digest, impactRef: preview.previewRef },
      ADMIN,
    );
    expect(result.removedId).toBe(scenarioMd.id);
    expect(result.visibleAfter).toMatchObject({ memoryId: globalCsv.id, origin: "workspace", factKey: "report.format" });

    const ops = snapshotPaths(store, opsScope);
    expect(ops.visible).toContain(globalCsv.id);
    expect(ops.visible).not.toContain(scenarioMd.id);
    expect(ops.view.items.map((i) => i.memoryId)).toContain(globalCsv.id);
    expect(ops.view.blockedKeys).toEqual([]);
    expect(ops.recall[0]).toBe(globalCsv.id);
    expect(ops.search("报表导出")).toContain(globalCsv.id);
    expect(ops.read(globalCsv.id)).toBe(globalCsv.id);
    expect(ops.read(scenarioMd.id)).toBeNull();
    // Unkeyed scenario records are untouched by inheritance.
    expect(ops.visible).toContain(note1.id);
    // Admin: scenario override is gone (tombstoned), global no longer overridden.
    expect(expectError(() => store.getDetail(scenarioMd.id)).code).toBe("NOT_FOUND");
    expect(store.list({ scope: "scenario", scenarioId: "ops" }).items.map((i) => i.id)).not.toContain(scenarioMd.id);
    const globalDetail = store.getDetail(globalCsv.id);
    expect(globalDetail.effectiveState).toBe("active");
    expect(globalDetail.overridesGlobal).toBe(false);
    expect(globalDetail.blocksGlobal).toBe(false);
    // A late reflection of the removed content does not write it back in this scenario.
    const late = store.writeFromReflection(opsScope, { content: "报表导出用 Markdown", sourceSessionId: "sess_late" });
    expect(late.outcome).toBe("stale");
    expect(late.record).toBeNull();
    store.dispose();
  });

  it("T08 row 4: two unkeyed scenario notes participate independently in ranking and are invisible elsewhere", () => {
    const { store, note1, note2, globalCsv, scenarioMd } = buildFixture();
    const opsScope = scScope("ops", "gen_a");
    expect(store.visibleRecords(opsScope).map((r) => r.id)).toEqual(expect.arrayContaining([note1.id, note2.id]));
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).not.toContain(note1.id);
    expect(store.visibleRecords(scScope("ops", "gen_new")).map((r) => r.id)).not.toContain(note1.id);
    expect(store.search(opsScope, "口径")[0].id).toBe(note1.id);
    expect(store.search(opsScope, "普通说明")[0].id).toBe(note2.id);
    expect(store.readVisible(opsScope, note1.id)?.id).toBe(note1.id);
    // They never override the keyed value: the scenario Markdown is still the value for report.format.
    expect(store.visibleRecords(opsScope).map((r) => r.id)).toContain(scenarioMd.id);
    expect(store.visibleRecords(opsScope).map((r) => r.id)).not.toContain(globalCsv.id);
    expect(store.getDetail(scenarioMd.id).overridesGlobal).toBe(true);
    // Scenario A (ops) notes do not leak into scenario B.
    const crmScope = scScope("crm", "gen_a");
    expect(store.visibleRecords(crmScope).map((r) => r.id)).not.toContain(note1.id);
    store.dispose();
  });
});

describe("M8.1 T09 — tool writes, duplicate guards and delayed reflection", () => {
  it("T09 tool write creates a general active record and cannot set governed fields", () => {
    const store = makeStore();
    const result = store.writeFromTool(wsScope(), {
      content: "  记住：项目代号是凤凰  ",
      title: "项目代号",
      tags: ["project", "project"],
      sourceSessionId: "sess_1",
      // attempts to smuggle governed fields are ignored
      ...({ factKey: "project.name", state: "paused", confirmedAt: 123, kind: "profile" } as object),
    } as never);
    expect(result.outcome).toBe("created");
    const record = result.record!;
    expect(record.source).toBe("tool");
    expect(record.kind).toBe("general");
    expect(record.factKey).toBeNull();
    expect(record.state).toBe("active");
    expect(record.confirmedAt).toBeNull();
    expect(record.expiresAt).toBeNull();
    expect(record.content).toBe("记住：项目代号是凤凰");
    expect(record.tags).toEqual(["project"]);
    expect(record.sourceSessionId).toBe("sess_1");
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([record.id]);
    store.dispose();
  });

  it("T09 exact/normalized duplicates in the same scope are deduped; cross-scope is never merged", () => {
    const store = makeStore();
    const first = store.writeFromTool(wsScope(), { content: "项目代号是凤凰" });
    expect(first.outcome).toBe("created");
    const dup = store.writeFromTool(wsScope(), { content: "  项目代号是凤凰  " });
    expect(dup).toMatchObject({ outcome: "duplicate", record: { id: first.record!.id } });
    // normalization: whitespace + case
    const en = store.writeFromTool(wsScope(), { content: "Deploy with Markdown tables" });
    expect(en.outcome).toBe("created");
    expect(store.writeFromTool(wsScope(), { content: "deploy   with\nmarkdown TABLES" })).toMatchObject({
      outcome: "duplicate",
      record: { id: en.record!.id },
    });
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(2);

    // The same content in a scenario scope is a separate record (not merged with global).
    const opsScope = scScope("ops", "gen_a");
    const scoped = store.writeFromTool(opsScope, { content: "项目代号是凤凰" });
    expect(scoped.outcome).toBe("created");
    expect(scoped.record!.id).not.toBe(first.record!.id);
    expect(scoped.record!.scope).toBe("scenario");
    expect(scoped.record!.scenarioId).toBe("ops");
    expect(scoped.record!.scenarioGeneration).toBe("gen_a");
    // Same scope again: duplicate.
    expect(store.writeFromTool(opsScope, { content: "项目代号是凤凰" })).toMatchObject({
      outcome: "duplicate",
      record: { id: scoped.record!.id },
    });
    // Another scenario generation / another scenario: separate records.
    const genB = store.writeFromTool(scScope("ops", "gen_b"), { content: "项目代号是凤凰" });
    expect(genB.outcome).toBe("created");
    const crm = store.writeFromTool(scScope("crm", "gen_b"), { content: "项目代号是凤凰" });
    expect(crm.outcome).toBe("created");
    expect(new Set([first.record!.id, scoped.record!.id, genB.record!.id, crm.record!.id]).size).toBe(4);
    // Default session sees only the global copy.
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([first.record!.id, en.record!.id]);
    store.dispose();
  });

  it("T09 writing exactly the content of a paused or superseded record is blocked with a review note (no active copy)", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "c1", content: "已被人工停用的内容" }), ADMIN);
    store.pause(created.id, { requestId: "p1", expectedRevision: 1, expectedDigest: created.digest }, ADMIN);
    const blocked = store.writeFromTool(wsScope(), { content: "已被人工停用的内容" });
    expect(blocked.outcome).toBe("blocked");
    expect(blocked.record).toBeNull();
    expect(blocked.note).toBe(MEMORY_WRITE_BLOCKED_NOTE);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(1);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    const reflection = store.writeFromReflection(wsScope(), { content: "已被人工停用的内容", sourceSessionId: "s1" });
    expect(reflection.outcome).toBe("blocked");
    expect(reflection.note).toBe(MEMORY_WRITE_BLOCKED_NOTE);

    // Superseded record content: replacing it with new content blocks re-writing the old text.
    const old = store.create(createInput({ requestId: "c2", content: "旧版本内容" }), ADMIN);
    const preview = store.previewImpact(old.id, { action: "replace" }, ADMIN);
    store.replace(
      old.id,
      { requestId: "rep1", expectedRevision: 1, expectedDigest: old.digest, content: "新版本内容", impactRef: preview.previewRef },
      ADMIN,
    );
    const blockedOld = store.writeFromTool(wsScope(), { content: "旧版本内容" });
    expect(blockedOld.outcome).toBe("blocked");
    expect(blockedOld.record).toBeNull();
    expect(blockedOld.note).toBe(MEMORY_WRITE_BLOCKED_NOTE);
    // Exactly three stored records remain: paused, superseded, and the new active replacement.
    const allItems = store.list({ scope: "all", scenarioId: "ops" }).items;
    expect(allItems).toHaveLength(3);
    expect(allItems.map((s) => s.effectiveState).sort()).toEqual(["active", "paused", "superseded"]);
    expect(store.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["新版本内容"]);
    store.dispose();
  });

  it("T09 tool write and delayed reflection race: exactly one active record, scoped dedupe", () => {
    const store = makeStore();
    // Tool first, then late reflection.
    expect(store.writeFromTool(wsScope(), { content: "并发内容甲", sourceSessionId: "s_tool" }).outcome).toBe("created");
    const lateReflection = store.writeFromReflection(wsScope(), { content: "并发内容甲", sourceSessionId: "s_ref" });
    expect(lateReflection.outcome).toBe("duplicate");
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(1);

    // Reflection first, then tool write.
    const reflection = store.writeFromReflection(wsScope(), { content: "并发内容乙", sourceSessionId: "s_ref" });
    expect(reflection.outcome).toBe("created");
    expect(reflection.record!.source).toBe("reflection");
    const tool = store.writeFromTool(wsScope(), { content: "并发内容乙", sourceSessionId: "s_tool" });
    expect(tool.outcome).toBe("duplicate");
    expect(tool.record!.id).toBe(reflection.record!.id);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toHaveLength(2);
    // Same content in a scenario scope is independent from the workspace record.
    const scoped = store.writeFromReflection(scScope("ops", "gen_a"), { content: "并发内容乙", sourceSessionId: "s_ref" });
    expect(scoped.outcome).toBe("created");
    store.dispose();
  });

  it("T09 reflection re-checks its source: verify false / flips false -> stale, nothing written", () => {
    const store = makeStore();
    const refused = store.writeFromReflection(wsScope(), { content: "来源已删除的反思", verify: () => false });
    expect(refused.outcome).toBe("stale");
    expect(refused.record).toBeNull();
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toEqual([]);

    let calls = 0;
    const flips = store.writeFromReflection(wsScope(), {
      content: "校验中途失效的反思",
      verify: () => {
        calls += 1;
        return calls === 1;
      },
    });
    expect(flips.outcome).toBe("stale");
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toEqual([]);

    let ok = true;
    const created = store.writeFromReflection(wsScope(), { content: "校验通过的反思", verify: () => ok });
    expect(created.outcome).toBe("created");
    expect(created.record!.source).toBe("reflection");
    expect(created.record!.factKey).toBeNull();
    expect(created.record!.kind).toBe("general");
    expect(created.record!.confirmedAt).toBeNull();
    ok = false;
    store.dispose();
  });

  it("T09 reflection after delete is stale via tombstone (scope aware) and tool write is blocked", () => {
    const store = makeStore();
    const reflection = store.writeFromReflection(wsScope(), { content: "用户删掉的反思内容", sourceSessionId: "s1" });
    expect(reflection.outcome).toBe("created");
    const record = reflection.record!;
    const preview = store.previewImpact(record.id, { action: "remove" }, ADMIN);
    store.remove(record.id, { requestId: "rm_reflect", expectedRevision: 1, expectedDigest: memoryRecordDigestOf(record), impactRef: preview.previewRef }, ADMIN);

    const late = store.writeFromReflection(wsScope(), { content: "用户删掉的反思内容", sourceSessionId: "s1" });
    expect(late.outcome).toBe("stale");
    expect(late.record).toBeNull();
    const tool = store.writeFromTool(wsScope(), { content: "用户删掉的反思内容" });
    expect(tool.outcome).toBe("blocked");
    expect(tool.record).toBeNull();
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toEqual([]);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.isContentTombstoned(wsScope(), memoryContentDigest("用户删掉的反思内容"))).toBe(true);

    // Scenario tombstone blocks only its own scenario generation, not other scopes.
    const opsScope = scScope("ops", "gen_a");
    const scoped = store.writeFromTool(opsScope, { content: "场景删除内容" });
    expect(scoped.outcome).toBe("created");
    const scopedRecord = scoped.record!;
    const scopedPreview = store.previewImpact(scopedRecord.id, { action: "remove" }, ADMIN);
    store.remove(
      scopedRecord.id,
      { requestId: "rm_scoped", expectedRevision: 1, expectedDigest: digestRecord(scopedRecord), impactRef: scopedPreview.previewRef },
      ADMIN,
    );
    expect(store.writeFromReflection(opsScope, { content: "场景删除内容" }).outcome).toBe("stale");
    expect(store.writeFromReflection(scScope("ops", "gen_b"), { content: "场景删除内容" }).outcome).toBe("created");
    expect(store.writeFromReflection(wsScope(), { content: "场景删除内容" }).outcome).toBe("created");
    store.dispose();
  });

  it("T09 remove deletes content from file/index, writes a content-free tombstone + receipt, and blocks late edits", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "c_secret", content: "绝密正文不应残留", title: "绝密标题", factKey: "secret.key" }), ADMIN);
    const preview = store.previewImpact(created.id, { action: "remove" }, ADMIN);
    store.remove(
      created.id,
      { requestId: "rm_secret", expectedRevision: 1, expectedDigest: created.digest, impactRef: preview.previewRef },
      ADMIN,
    );
    const dir = path.join(home, "m8", "w_test");
    expect(existsSync(path.join(dir, "memory", `${created.id}.md`))).toBe(false);
    const tombstoneRaw = readFileSync(path.join(dir, "tombstones", `${created.id}.json`), "utf8");
    expect(tombstoneRaw).not.toContain("绝密正文不应残留");
    expect(tombstoneRaw).not.toContain("绝密标题");
    const tombstone = JSON.parse(tombstoneRaw) as Record<string, unknown>;
    expect(tombstone).toMatchObject({
      id: created.id,
      workspaceId: "w_test",
      scope: "workspace",
      scenarioId: null,
      scenarioGeneration: null,
      factKey: "secret.key",
      revision: 1,
    });
    expect(tombstone.contentDigest).toBe(memoryContentDigest("绝密正文不应残留"));
    for (const name of readdirSync(path.join(dir, "receipts"))) {
      const raw = readFileSync(path.join(dir, "receipts", name), "utf8");
      expect(raw).not.toContain("绝密正文不应残留");
      expect(raw).not.toContain("绝密标题");
    }
    expect(store.list({ scope: "all", scenarioId: "ops" }).items).toEqual([]);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.search(wsScope(), "绝密")).toEqual([]);
    expect(store.findByContent(wsScope(), "绝密正文不应残留")).toBeNull();
    expect(expectError(() => store.getDetail(created.id)).code).toBe("NOT_FOUND");

    // A late edit against the deleted record cannot resurrect it.
    const lateEdit = expectError(() =>
      store.edit(created.id, { requestId: "late_edit", expectedRevision: 1, expectedDigest: created.digest, content: "迟到编辑" }, ADMIN),
    );
    expect(lateEdit.code).toBe("NOT_FOUND");
    // Rebuild from Markdown does not bring removed content back.
    expect(store.rebuildIndex().records).toBe(0);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    store.dispose();

    const reopened = makeStore();
    expect(reopened.visibleRecords(wsScope())).toEqual([]);
    expect(reopened.isContentTombstoned(wsScope(), memoryContentDigest("绝密正文不应残留"))).toBe(true);
    reopened.dispose();
  });

  it("T09 findByContent matches only the same ownership scope (cross-scenario never merged)", () => {
    const store = makeStore();
    const global = store.writeFromTool(wsScope(), { content: "共享正文内容" });
    const scoped = store.writeFromTool(scScope("ops", "gen_a"), { content: "共享正文内容" });
    expect(global.outcome).toBe("created");
    expect(scoped.outcome).toBe("created");
    expect(store.findByContent(wsScope(), "  共享正文内容 ")?.id).toBe(global.record!.id);
    expect(store.findByContent(scScope("ops", "gen_a"), "共享正文内容")?.id).toBe(scoped.record!.id);
    expect(store.findByContent(scScope("ops", "gen_b"), "共享正文内容")).toBeNull();
    expect(store.findByContent(scScope("crm", "gen_a"), "共享正文内容")).toBeNull();
    // Invalid scope writes are blocked, never defaulted to global.
    const invalid = store.writeFromTool({ workspaceId: "w_test", scenarioId: "ops", scenarioGeneration: null }, { content: "无效作用域" });
    expect(invalid.outcome).toBe("blocked");
    expect(invalid.record).toBeNull();
    expect(store.writeFromReflection({ workspaceId: "w_other", scenarioId: null, scenarioGeneration: null }, { content: "别的 workspace" }).outcome).toBe("blocked");
    expect(store.findByContent({ workspaceId: "w_test", scenarioId: "ops", scenarioGeneration: null }, "共享正文内容")).toBeNull();
    store.dispose();
  });
});

function digestRecord(record: MemoryRecord): string {
  return memoryRecordDigestOf(record);
}

describe("M8.1 T10 — expiry boundary, trusted clock rollback, pause/resume/renew", () => {
  it("T10 expiry boundary: asOf === expiresAt is excluded, one millisecond earlier is visible", () => {
    const store = makeStore();
    const record = store.create(createInput({ requestId: "c1", content: "限时记忆", expiresAt: clock.t + 1000 }), ADMIN);
    const scope = wsScope();
    expect(store.visibleRecords(scope, clock.t + 999).map((r) => r.id)).toEqual([record.id]);
    expect(store.visibleRecords(scope, clock.t + 1000)).toEqual([]);
    expect(store.visibleRecords(scope, clock.t)).toHaveLength(1);
    clock.advance(1000);
    expect(store.visibleRecords(scope)).toEqual([]);
    expect(store.effectiveView(null, null).items).toEqual([]);
    expect(store.search(scope, "限时")).toEqual([]);
    expect(store.readVisible(scope, record.id)).toBeNull();
    expect(store.coreMemories(scope)).toEqual([]);
    const expired = store.list({ scope: "all", scenarioId: "ops", state: "expired" });
    expect(expired.items.map((i) => i.id)).toEqual([record.id]);
    expect(store.getDetail(record.id)).toMatchObject({ effectiveState: "expired", effectiveReason: "expired", state: "active" });
    store.dispose();
  });

  it("T10 clock rollback never revives an expired record (persisted trusted-time lower bound)", () => {
    const store = makeStore();
    const record = store.create(createInput({ requestId: "c1", content: "回拨不复活", expiresAt: clock.t + 1000 }), ADMIN);
    const expiryTime = clock.t + 1000;
    clock.advance(1000);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.trustedNow()).toBeGreaterThanOrEqual(expiryTime);

    // Turn the wall clock back before creation time.
    clock.set(expiryTime - 60_000);
    expect(store.trustedNow()).toBeGreaterThanOrEqual(expiryTime);
    expect(store.visibleRecords(wsScope())).toEqual([]);
    expect(store.readVisible(wsScope(), record.id)).toBeNull();
    expect(store.search(wsScope(), "回拨")).toEqual([]);
    expect(store.effectiveView(null, null).items).toEqual([]);
    expect(store.list({ scope: "all", scenarioId: "ops", state: "expired" }).items.map((i) => i.id)).toEqual([record.id]);
    // Even after a restart with the rolled-back clock, the lower bound holds.
    store.dispose();
    const reopened = makeStore();
    expect(reopened.trustedNow()).toBeGreaterThanOrEqual(expiryTime);
    expect(reopened.visibleRecords(wsScope())).toEqual([]);
    expect(reopened.readVisible(wsScope(), record.id)).toBeNull();
    expect(reopened.getDetail(record.id).effectiveState).toBe("expired");
    // Explicit renewal (with confirmation) is the only way back; confirmedAt is re-confirmed.
    const renewAt = reopened.trustedNow();
    const renewed = reopened.renew(
      record.id,
      { requestId: "renew1", expectedRevision: 1, expectedDigest: record.digest, expiresAt: renewAt + 5000, confirm: true },
      ADMIN,
    );
    expect(renewed.expiresAt).toBe(renewAt + 5000);
    expect(renewed.confirmedAt).toBe(renewAt);
    expect(reopened.visibleRecords(wsScope()).map((r) => r.id)).toEqual([record.id]);
    reopened.dispose();
  });

  it("T10 pause -> expiry -> resume requires renew; renew re-confirms without unpausing; resume re-checks expiry", () => {
    const store = makeStore();
    const record = store.create(createInput({ requestId: "c1", content: "会过期的记忆", expiresAt: clock.t + 1000 }), ADMIN);
    store.pause(record.id, { requestId: "p1", expectedRevision: 1, expectedDigest: record.digest }, ADMIN);
    const paused = store.getDetail(record.id);
    clock.advance(1000);
    const expiredResume = expectError(() =>
      store.resume(record.id, { requestId: "r0", expectedRevision: 2, expectedDigest: paused.digest }, ADMIN),
    );
    expect(expiredResume.code).toBe("CONFLICT");
    expect(expiredResume.details).toMatchObject({ reasonCode: "expired", nextAction: "renew" });
    // Confirmation is required by the schema.
    const unconfirmed = expectError(() =>
      store.renew(
        record.id,
        { requestId: "rn0", expectedRevision: 2, expectedDigest: paused.digest, expiresAt: clock.t + 5000, confirm: false as never },
        ADMIN,
      ),
    );
    expect(unconfirmed.code).toBe("INVALID_COMMAND");
    const past = expectError(() =>
      store.renew(record.id, { requestId: "rn1", expectedRevision: 2, expectedDigest: paused.digest, expiresAt: clock.t, confirm: true }, ADMIN),
    );
    expect(past.details.reasonCode).toBe("expires_in_past");
    const renewed = store.renew(
      record.id,
      { requestId: "rn2", expectedRevision: 2, expectedDigest: paused.digest, expiresAt: clock.t + 5000, confirm: true },
      ADMIN,
    );
    expect(renewed.expiresAt).toBe(clock.t + 5000);
    expect(renewed.confirmedAt).toBe(clock.t);
    expect(renewed.state).toBe("paused"); // renew never unpauses
    expect(renewed.effectiveState).toBe("paused");
    expect(store.visibleRecords(wsScope())).toEqual([]);
    const resumed = store.resume(record.id, { requestId: "r1", expectedRevision: 3, expectedDigest: renewed.digest }, ADMIN);
    expect(resumed.state).toBe("active");
    expect(store.visibleRecords(wsScope()).map((r) => r.id)).toEqual([record.id]);
    store.dispose();
  });

  it("T10 delete -> recreate: removed content stays tombstoned in rebuilds; new content can still be written", () => {
    const store = makeStore();
    const created = store.create(createInput({ requestId: "c1", content: "要清除并重建的记忆" }), ADMIN);
    const preview = store.previewImpact(created.id, { action: "remove" }, ADMIN);
    store.remove(created.id, { requestId: "rm1", expectedRevision: 1, expectedDigest: created.digest, impactRef: preview.previewRef }, ADMIN);
    store.dispose();
    for (let round = 0; round < 2; round++) {
      const reopened = makeStore();
      expect(reopened.visibleRecords(wsScope())).toEqual([]);
      expect(reopened.rebuildIndex().records).toBe(0);
      expect(reopened.writeFromReflection(wsScope(), { content: "要清除并重建的记忆" }).outcome).toBe("stale");
      expect(reopened.writeFromTool(wsScope(), { content: "要清除并重建的记忆" }).outcome).toBe("blocked");
      reopened.dispose();
    }
    const final = makeStore();
    const fresh = final.create(createInput({ requestId: "c2", content: "全新的记忆内容" }), ADMIN);
    expect(fresh.id).not.toBe(created.id);
    expect(final.visibleRecords(wsScope()).map((r) => r.content)).toEqual(["全新的记忆内容"]);
    final.dispose();
  });
});

describe("M8.1 T08 — ranking, core profiles and current-turn override through the store", () => {
  it("T08 search ranks inside the effective set only (top 3 + up to 2 profiles, max 4, scenario bonus)", () => {
    const store = makeStore();
    const opsScope = scScope("ops", "gen_a");
    const p1 = store.writeFromTool(wsScope(), { title: "alpha 部署流程 一", content: "alpha 部署流程 说明 一" });
    const p2 = store.writeFromTool(wsScope(), { title: "alpha 部署流程 二", content: "alpha 部署流程 说明 二" });
    const p3 = store.writeFromTool(wsScope(), { title: "alpha 部署流程 三", content: "alpha 部署流程 说明 三" });
    const p4 = store.writeFromTool(wsScope(), { title: "alpha 部署流程 四", content: "alpha 部署流程 说明 四" });
    store.create(createInput({ requestId: "prof_g", title: "全局画像", content: "用户偏好先看结论", kind: "profile", confirmProfile: true }), ADMIN);
    const scenarioProfile = createScenario(store, "prof_s", "ops", "gen_a", "本场景画像", { title: "场景画像", kind: "profile", confirmProfile: true });
    // A global scenario-override conflict: keyed global hidden in ops; records remain visible in workspace scope.
    const keyed = store.create(createInput({ requestId: "key_g", title: "报表格式", content: "报表格式用 CSV", factKey: "report.format" }), ADMIN);
    const scenarioKey = createScenario(store, "key_s", "ops", "gen_a", "报表格式用 Markdown", { title: "报表格式", factKey: "report.format" });

    const ranked = store.search(wsScope(), "alpha 部署流程", 10);
    expect(ranked).toHaveLength(4);
    expect(ranked.slice(0, 3).map((r) => r.id).sort()).toEqual([p1.record!.id, p2.record!.id, p3.record!.id].sort());
    // 4th slot: a confirmed profile (global; no scenario profile exists in workspace scope).
    expect(ranked[3].kind).toBe("profile");
    expect(ranked.map((r) => r.id)).not.toContain(p4.record!.id);
    expect(new Set(ranked.map((r) => r.id)).size).toBe(ranked.length);

    // Scenario scope: keyed CSV is hidden, Markdown shows; scenario profile is preferred among appended profiles.
    const opsRanked = store.search(opsScope, "alpha 部署流程", 10);
    expect(opsRanked).toHaveLength(4);
    expect(opsRanked.every((r) => r.id !== keyed.id)).toBe(true);
    expect(opsRanked.some((r) => r.kind === "profile")).toBe(true);
    const opsFormatHits = store.search(opsScope, "报表格式", 10);
    expect(opsFormatHits[0].id).toBe(scenarioKey.id);
    expect(opsFormatHits.map((r) => r.id)).not.toContain(keyed.id);
    const wsFormatHits = store.search(wsScope(), "报表格式", 10);
    expect(wsFormatHits[0].id).toBe(keyed.id);
    expect(wsFormatHits.map((r) => r.id)).not.toContain(scenarioKey.id);

    // recall requires >= 2 normalized chars.
    expect(store.recall(wsScope(), "a")).toEqual([]);
    expect(store.recall(wsScope(), "  ")).toEqual([]);
    expect(store.recall(wsScope(), "alpha 部署流程", 10).length).toBeGreaterThan(0);

    // coreMemories: scenario-owned confirmed profile first, then global; limit applies.
    expect(store.coreMemories(opsScope, 1).map((r) => r.id)).toEqual([scenarioProfile.id]);
    expect(store.coreMemories(opsScope, 5).map((r) => r.kind)).toEqual(["profile", "profile"]);
    expect(store.coreMemories(wsScope(), 5).map((r) => r.title)).toEqual(["全局画像"]);
    store.dispose();
  });

  it("T08 current-turn override hides disabled fact keys for that call only", () => {
    const store = makeStore();
    const keyed = store.create(createInput({ requestId: "k1", title: "报表格式", content: "报表格式用 CSV", factKey: "report.format" }), ADMIN);
    const plain = store.create(createInput({ requestId: "k2", title: "普通说明", content: "关于报表格式的补充说明" }), ADMIN);
    const override = { disabledFactKeys: ["report.format"] };
    const scope = wsScope();
    expect(store.visibleRecords(scope, undefined, override).map((r) => r.id)).toEqual([plain.id]);
    expect(store.search(scope, "报表格式", 10, override).map((r) => r.id)).toEqual([plain.id]);
    expect(store.recall(scope, "报表格式", 10, override).map((r) => r.id)).toEqual([plain.id]);
    expect(store.readVisible(scope, keyed.id, override)).toBeNull();
    expect(store.readVisible(scope, plain.id, override)?.id).toBe(plain.id);
    // The next call without override sees everything again; nothing was mutated.
    expect(store.visibleRecords(scope).map((r) => r.id).sort()).toEqual([keyed.id, plain.id].sort());
    expect(store.readVisible(scope, keyed.id)?.id).toBe(keyed.id);
    expect(store.getDetail(keyed.id).state).toBe("active");
    expect(store.getDetail(keyed.id).factKey).toBe("report.format");
    store.dispose();
  });

  it("T08 effectiveView with unknown scenario generation resolver reports scenario_generation_required", () => {
    const store = makeStore();
    const err = expectError(() => store.effectiveView("unknown_scenario", null));
    expect(err.code).toBe("INVALID_COMMAND");
    expect(err.details.reasonCode).toBe("scenario_generation_required");
    const err2 = expectError(() => store.effectiveView(null, "gen_a"));
    expect(err2.code).toBe("INVALID_COMMAND");
    expect(err2.details.reasonCode).toBe("invalid_scope");
    // Resolver-driven generation works.
    const detail = store.create(
      createInput({ requestId: "c1", content: "场景内容", scope: "scenario", scenarioId: "ops", factKey: "a.b" }),
      ADMIN,
    );
    expect(detail.scenarioGeneration).toBe("gen_a");
    const view = store.effectiveView("ops", null);
    expect(view.scenarioGeneration).toBe("gen_a");
    expect(view.items.map((i) => i.memoryId)).toEqual([detail.id]);
    expect(view.items[0].origin).toBe("scenario");
    store.dispose();
  });
});

describe("memory helpers and session-end reflection", () => {
  it("derives titles, normalizes tags and tokenizes queries", () => {
    expect(deriveMemoryTitle("\n  项目代号是凤凰，\n第二行忽略")).toBe("项目代号是凤凰，");
    expect(deriveMemoryTitle("x".repeat(60)).endsWith("…")).toBe(true);
    expect(deriveMemoryTitle("")).toBe("未命名记忆");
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

  it("extractRememberContent keeps explicit remember requests (zh + en) and ignores normal chat", () => {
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
});
