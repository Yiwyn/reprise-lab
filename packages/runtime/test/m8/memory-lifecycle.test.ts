import { describe, expect, it } from "vitest";
import {
  decideMemoryVisibility,
  deriveEffectiveState,
  effectiveVisible,
  findSupersedeChainIssue,
  normalizeQuery,
  rankMemories,
  resolveSingleValue,
  scoreMemory,
  selectCoreMemories,
  tokenizeForRecall,
} from "../../src/memory/lifecycle.js";
import { makeRecord, scScope, wsScope } from "./memory-helpers.js";

const AS_OF = 10_000;

describe("M8.1 K02 lifecycle — scope membership (T08)", () => {
  it("T08 workspace scope sees only workspace records; scenario scope sees workspace + same id/generation (T08)", () => {
    const globalRec = makeRecord({ id: "mem_global", title: "全局偏好", content: "报表导出用 CSV" });
    const scenarioRec = makeRecord({
      id: "mem_sc_a",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: "gen_a",
      title: "场景偏好",
      content: "报表导出用 Markdown",
    });
    const otherGen = makeRecord({
      id: "mem_sc_old",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: "gen_old",
      content: "旧代次的值",
    });
    const otherScenario = makeRecord({
      id: "mem_sc_b",
      scope: "scenario",
      scenarioId: "crm",
      scenarioGeneration: "gen_a",
      content: "别的场景",
    });
    const otherWorkspace = makeRecord({ id: "mem_other_ws", workspaceId: "w_other", content: "别的 workspace" });
    const records = [globalRec, scenarioRec, otherGen, otherScenario, otherWorkspace];

    const ws = effectiveVisible(records, wsScope(), AS_OF);
    expect(ws.visible.map((r) => r.id)).toEqual(["mem_global"]);

    const scopes = effectiveVisible(records, scScope("ops", "gen_a"), AS_OF);
    expect(scopes.visible.map((r) => r.id).sort()).toEqual(["mem_global", "mem_sc_a"]);

    const oldGen = effectiveVisible(records, scScope("ops", "gen_other"), AS_OF);
    expect(oldGen.visible.map((r) => r.id)).toEqual(["mem_global"]);

    const billingA = effectiveVisible(records, scScope("billing", "gen_a"), AS_OF);
    expect(billingA.visible.map((r) => r.id)).toEqual(["mem_global"]);
    // A scenario id only matches records of its own generation.
    const crmOld = effectiveVisible(records, scScope("crm", "gen_other"), AS_OF);
    expect(crmOld.visible.map((r) => r.id)).toEqual(["mem_global"]);

    // Invalid scope (scenario id without generation) yields nothing.
    const invalid = effectiveVisible(records, { workspaceId: "w_test", scenarioId: "ops", scenarioGeneration: null }, AS_OF);
    expect(invalid.visible).toEqual([]);
  });

  it("T08 other workspaces and scenarios never match, even with identical ids", () => {
    const foreign = makeRecord({ id: "mem_x", workspaceId: "w_other", title: "alpha", content: "alpha" });
    const res = effectiveVisible([foreign], wsScope("w_test"), AS_OF);
    expect(res.visible).toEqual([]);
    expect(res.states.get("mem_x")?.reason).toBe("scope");
  });

  it("T08 filtered records report blocked reasons (paused/disputed/superseded/expired/invalid)", () => {
    const paused = makeRecord({ id: "mem_paused", state: "paused" });
    const disputed = makeRecord({ id: "mem_disputed", state: "disputed" });
    const superseded = makeRecord({ id: "mem_super", state: "superseded" });
    const expired = makeRecord({ id: "mem_expired", expiresAt: AS_OF });
    const unconfirmed = makeRecord({ id: "mem_bad_profile", kind: "profile", confirmedAt: null });
    const res = effectiveVisible([paused, disputed, superseded, expired, unconfirmed], wsScope(), AS_OF);
    expect(res.visible).toEqual([]);
    expect(res.states.get("mem_paused")).toMatchObject({ visible: false, reason: "paused", effectiveState: "paused" });
    expect(res.states.get("mem_disputed")).toMatchObject({ visible: false, reason: "disputed", effectiveState: "disputed" });
    expect(res.states.get("mem_super")).toMatchObject({ visible: false, reason: "superseded", effectiveState: "superseded" });
    expect(res.states.get("mem_expired")).toMatchObject({ visible: false, reason: "expired", effectiveState: "expired" });
    expect(res.states.get("mem_bad_profile")).toMatchObject({ visible: false, reason: "invalid", effectiveState: "invalid" });
  });
});

describe("M8.1 K02 lifecycle — expiry boundary & effective state precedence", () => {
  it("T08 asOf === expiresAt is already expired; one millisecond before is active", () => {
    const record = makeRecord({ id: "mem_e", expiresAt: 5_000 });
    expect(deriveEffectiveState(record, 4_999)).toEqual({ state: "active", reason: null });
    expect(deriveEffectiveState(record, 5_000)).toEqual({ state: "expired", reason: "expired" });
    expect(deriveEffectiveState(record, 5_001)).toEqual({ state: "expired", reason: "expired" });
    expect(effectiveVisible([record], wsScope(), 4_999).visible.map((r) => r.id)).toEqual(["mem_e"]);
    expect(effectiveVisible([record], wsScope(), 5_000).visible).toEqual([]);
  });

  it("precedence is invalid > superseded > expired > paused > disputed > active", () => {
    // superseded wins over expired
    expect(
      deriveEffectiveState(makeRecord({ state: "superseded", expiresAt: 1 }), AS_OF).state,
    ).toBe("superseded");
    // expired wins over paused and disputed-stored
    expect(deriveEffectiveState(makeRecord({ state: "paused", expiresAt: 1 }), AS_OF).state).toBe("expired");
    // paused wins over disputed? state is a single enum, so paused vs disputed are exclusive; verify paused > expiry order via non-expired
    expect(deriveEffectiveState(makeRecord({ state: "paused" }), AS_OF).state).toBe("paused");
    expect(deriveEffectiveState(makeRecord({ state: "disputed" }), AS_OF).state).toBe("disputed");
    // invalid (malformed scope) wins over superseded + expired
    const malformed = makeRecord({
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: null,
      state: "superseded",
      expiresAt: 1,
    });
    expect(deriveEffectiveState(malformed, AS_OF)).toEqual({ state: "invalid", reason: "missing_scope" });
    // workspace scope with scenario fields is invalid
    expect(
      deriveEffectiveState(makeRecord({ scope: "workspace", scenarioId: "ops", scenarioGeneration: "gen_a" }), AS_OF),
    ).toEqual({ state: "invalid", reason: "invalid_scope" });
    // profile without confirmation is invalid
    expect(deriveEffectiveState(makeRecord({ kind: "profile", confirmedAt: null }), AS_OF)).toEqual({
      state: "invalid",
      reason: "profile_unconfirmed",
    });
  });
});

describe("M8.1 K02 lifecycle — single-value keys (T08)", () => {
  it("T08 scenario keyed record overrides the global key; workspace scope keeps the global value", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", title: "报表格式", content: "报表导出用 CSV" });
    const scenarioMd = makeRecord({
      id: "mem_md",
      scope: "scenario",
      factKey: "report.format",
      title: "报表格式",
      content: "报表导出用 Markdown",
    });
    const records = [globalCsv, scenarioMd];

    const wsKeys = resolveSingleValue(records, wsScope(), AS_OF);
    expect(wsKeys.get("report.format")).toMatchObject({
      status: "value",
      valueId: "mem_csv",
      origin: "workspace",
      globalValueId: "mem_csv",
    });
    const wsVis = effectiveVisible(records, wsScope(), AS_OF);
    expect(wsVis.visible.map((r) => r.id)).toEqual(["mem_csv"]);

    const scKeys = resolveSingleValue(records, scScope(), AS_OF);
    expect(scKeys.get("report.format")).toMatchObject({
      status: "value",
      valueId: "mem_md",
      origin: "scenario",
      globalValueId: "mem_csv",
      overridesGlobal: true,
    });
    const scVis = effectiveVisible(records, scScope(), AS_OF);
    expect(scVis.visible.map((r) => r.id)).toEqual(["mem_md"]);
    expect(scVis.states.get("mem_csv")).toMatchObject({ visible: false, reason: "key_overridden" });
    expect(scVis.states.get("mem_md")).toMatchObject({ visible: true });
    // decideMemoryVisibility agrees
    const decision = decideMemoryVisibility(globalCsv, scScope(), AS_OF, scKeys);
    expect(decision).toEqual({ visible: false, reason: "key_overridden", effectiveState: "active" });
  });

  it("T08 scenario key paused/expired/disputed/invalid blocks the global value for that scenario", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", content: "CSV" });
    const baseScenario = { scope: "scenario" as const, factKey: "report.format", content: "Markdown" };

    for (const variant of [
      { id: "mem_md", ...baseScenario, state: "paused" as const, reason: "paused" },
      { id: "mem_md", ...baseScenario, expiresAt: AS_OF, reason: "expired" },
      { id: "mem_md", ...baseScenario, state: "disputed" as const, reason: "disputed" },
      // supersede chain inconsistent (points at a record with a different key) -> invalid
      { id: "mem_md", ...baseScenario, supersedes: "mem_other_key", reason: "invalid" },
    ]) {
      const other = makeRecord({ id: "mem_other_key", factKey: "other.key", content: "other" });
      const records = [globalCsv, makeRecord(variant as never), other];
      const scope = scScope();
      const keys = resolveSingleValue(records, scope, AS_OF);
      const ks = keys.get("report.format")!;
      expect(["blocked", "disputed"]).toContain(ks.status);
      expect(ks.valueId).toBeNull();
      expect(ks.origin).toBe("scenario");
      expect(ks.blockerScope).toBe("scenario");
      expect(ks.blocksGlobal).toBe(true);
      expect(ks.reason).toBe(variant.reason);

      const vis = effectiveVisible(records, scope, AS_OF);
      // Only the unrelated key's record remains visible.
      expect(vis.visible.map((r) => r.id)).toEqual(["mem_other_key"]);
      expect(vis.states.get("mem_csv")).toMatchObject({ visible: false, reason: "key_blocked" });
      expect(vis.states.get("mem_md")?.visible).toBe(false);
      expect(vis.blockedKeys).toEqual([
        { factKey: "report.format", reason: variant.reason, recordId: "mem_md" },
      ]);

      // Default/workspace scope still sees the global CSV.
      const wsVis = effectiveVisible(records, wsScope(), AS_OF);
      expect(wsVis.visible.map((r) => r.id).sort()).toEqual(["mem_csv", "mem_other_key"]);
    }
  });

  it("T08 inherit: no scenario record means the global value shows (status inherit)", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", content: "CSV" });
    const scope = scScope();
    const keys = resolveSingleValue([globalCsv], scope, AS_OF);
    expect(keys.get("report.format")).toMatchObject({
      status: "inherit",
      valueId: "mem_csv",
      origin: "workspace",
      globalValueId: "mem_csv",
    });
    const vis = effectiveVisible([globalCsv], scope, AS_OF);
    expect(vis.visible.map((r) => r.id)).toEqual(["mem_csv"]);
    expect(vis.blockedKeys).toEqual([]);
  });

  it("T08 unkeyed scenario records never override keyed global records", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", content: "报表导出用 CSV" });
    const noteA = makeRecord({
      id: "mem_note",
      scope: "scenario",
      content: "报表导出用 Markdown 也可以，但只针对本场景",
      factKey: null,
    });
    const vis = effectiveVisible([globalCsv, noteA], scScope(), AS_OF);
    expect(vis.visible.map((r) => r.id).sort()).toEqual(["mem_csv", "mem_note"]);
    expect(vis.keys.get("report.format")?.status).toBe("inherit");
  });

  it("T08 two active records sharing a key without a supersede chain dispute the whole key (never pick newest)", () => {
    const a = makeRecord({ id: "mem_a", factKey: "deploy.region", content: "华东", updatedAt: 900 });
    const b = makeRecord({ id: "mem_b", factKey: "deploy.region", content: "华北", updatedAt: 5_000 });
    const keys = resolveSingleValue([a, b], wsScope(), AS_OF);
    expect(keys.get("deploy.region")).toMatchObject({ status: "disputed", valueId: null, reason: "disputed" });
    const vis = effectiveVisible([a, b], wsScope(), AS_OF);
    expect(vis.visible).toEqual([]);
    expect(vis.states.get("mem_a")).toMatchObject({ visible: false, reason: "disputed", effectiveState: "disputed", effectiveReason: "fact_key_conflict" });
    expect(vis.states.get("mem_b")).toMatchObject({ visible: false, reason: "disputed", effectiveState: "disputed" });
  });

  it("T08 supersede chain resolves to the active head; superseded ancestors are never served", () => {
    const a = makeRecord({ id: "mem_v1", factKey: "deploy.region", content: "华东", state: "superseded" });
    const b = makeRecord({ id: "mem_v2", factKey: "deploy.region", content: "华北", state: "superseded", supersedes: "mem_v1" });
    const c = makeRecord({ id: "mem_v3", factKey: "deploy.region", content: "华南", supersedes: "mem_v2" });
    const records = [a, b, c];
    const keys = resolveSingleValue(records, wsScope(), AS_OF);
    expect(keys.get("deploy.region")).toMatchObject({ status: "value", valueId: "mem_v3" });
    const vis = effectiveVisible(records, wsScope(), AS_OF);
    expect(vis.visible.map((r) => r.id)).toEqual(["mem_v3"]);
    expect(vis.states.get("mem_v1")?.reason).toBe("superseded");
    expect(vis.states.get("mem_v2")?.reason).toBe("superseded");
  });

  it("T08 scenario chain overrides global; its superseded ancestor is ignored", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", content: "CSV" });
    const mdOld = makeRecord({
      id: "mem_md_old",
      scope: "scenario",
      factKey: "report.format",
      content: "Markdown 旧",
      state: "superseded",
    });
    const mdNew = makeRecord({
      id: "mem_md_new",
      scope: "scenario",
      factKey: "report.format",
      content: "Markdown 新",
      supersedes: "mem_md_old",
    });
    const records = [globalCsv, mdOld, mdNew];
    const vis = effectiveVisible(records, scScope(), AS_OF);
    expect(vis.visible.map((r) => r.id)).toEqual(["mem_md_new"]);
    expect(vis.blockedKeys).toEqual([]);
  });

  it("T08 supersede chain validation: mismatched scope/key/generation and cycles are invalid", () => {
    const targetDifferentKey = makeRecord({ id: "mem_t1", factKey: "key.one" });
    const bad = makeRecord({ id: "mem_bad", factKey: "key.two", supersedes: "mem_t1" });
    const byId = new Map([targetDifferentKey, bad].map((r) => [r.id, r] as const));
    expect(findSupersedeChainIssue(bad, byId)).toBe("supersede_chain_inconsistent");

    const globalA = makeRecord({ id: "mem_ga", factKey: "key.one" });
    const scenarioB = makeRecord({ id: "mem_sb", scope: "scenario", factKey: "key.one", supersedes: "mem_ga" });
    expect(findSupersedeChainIssue(scenarioB, new Map([globalA, scenarioB].map((r) => [r.id, r] as const)))).toBe(
      "supersede_chain_inconsistent",
    );

    const cycleA = makeRecord({ id: "mem_ca", factKey: "key.c", supersedes: "mem_cb" });
    const cycleB = makeRecord({ id: "mem_cb", factKey: "key.c", supersedes: "mem_ca" });
    const cycleMap = new Map([cycleA, cycleB].map((r) => [r.id, r] as const));
    expect(findSupersedeChainIssue(cycleA, cycleMap)).toBe("supersede_cycle");

    // A missing ancestor (removed record) is allowed and never revives old values.
    const orphan = makeRecord({ id: "mem_orphan", factKey: "key.o", supersedes: "mem_gone" });
    expect(findSupersedeChainIssue(orphan, new Map([[orphan.id, orphan]]))).toBeNull();
    // supersedes self is invalid (also rejected by the schema)
    const selfRef = makeRecord({ id: "mem_self", factKey: "key.s", supersedes: "mem_self" });
    expect(findSupersedeChainIssue(selfRef, new Map([[selfRef.id, selfRef]]))).toBe("supersede_cycle");
  });

  it("T08 malformed scenario record is invalid and does not fall back to global", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", content: "CSV" });
    const broken = makeRecord({
      id: "mem_broken",
      scope: "scenario",
      factKey: "report.format",
      scenarioId: "ops",
      scenarioGeneration: null,
      content: "丢失代次的覆盖",
    });
    const records = [globalCsv, broken];
    // In scenario scope the broken record cannot match any generation; global inherits.
    const scope = scScope();
    const vis = effectiveVisible(records, scope, AS_OF);
    expect(vis.visible.map((r) => r.id)).toEqual(["mem_csv"]);
    // Standalone decision: invalid, never visible (no fallback to global attribution).
    const decision = decideMemoryVisibility(broken, scope, AS_OF, null);
    expect(decision.visible).toBe(false);
    expect(decision.effectiveState).toBe("invalid");
  });

  it("T08 current-turn override disables keys for this call only and never mutates records", () => {
    const globalCsv = makeRecord({ id: "mem_csv", factKey: "report.format", content: "CSV" });
    const note = makeRecord({ id: "mem_note", content: "普通说明" });
    const records = [globalCsv, note];
    const disabled = effectiveVisible(records, wsScope(), AS_OF, { disabledFactKeys: ["report.format"] });
    expect(disabled.visible.map((r) => r.id)).toEqual(["mem_note"]);
    expect(disabled.states.get("mem_csv")).toMatchObject({ visible: false, reason: "key_blocked" });
    const normal = effectiveVisible(records, wsScope(), AS_OF);
    expect(normal.visible.map((r) => r.id).sort()).toEqual(["mem_csv", "mem_note"]);
    expect(globalCsv.factKey).toBe("report.format");
    expect(globalCsv.state).toBe("active");
  });

  it("T08 decideMemoryVisibility fails closed for keyed records without key state", () => {
    const keyed = makeRecord({ id: "mem_k", factKey: "report.format" });
    expect(decideMemoryVisibility(keyed, wsScope(), AS_OF, null)).toEqual({
      visible: false,
      reason: "key_blocked",
      effectiveState: "active",
    });
    const unkeyed = makeRecord({ id: "mem_u" });
    expect(decideMemoryVisibility(unkeyed, wsScope(), AS_OF, null)).toEqual({
      visible: true,
      reason: null,
      effectiveState: "active",
    });
  });
});

describe("M8.1 K02 lifecycle — ranking and core profiles (T08)", () => {
  it("T08 lexical scoring: literal +10, token +2, title +1, scenario +3", () => {
    const scope = scScope("ops", "gen_a");
    const full = makeRecord({
      id: "mem_full",
      title: "报表导出偏好",
      content: "报表导出 使用 Markdown 表格",
      tags: [],
    });
    const tokensOnly = makeRecord({
      id: "mem_tokens",
      title: "导出说明",
      content: "报表与导出流程说明",
    });
    // "报表导出" literal +10; bigrams: 报表(+2), 表导(+2), 导出(+2), title contains 报表导出 -> title hit? title "报表导出偏好" includes each token -> +1 each (3) => 10+6+3 = 19
    expect(scoreMemory(full, scope, normalizeQuery("报表导出"), tokenizeForRecall("报表导出"))).toBe(19);
    // tokensOnly: literal "报表导出" not contiguous ("报表与导出") -> no +10; tokens 报表(+2), 表导(no), 导出(+2) = 4 (title "导出说明" has 导出 -> +1) = 5
    expect(scoreMemory(tokensOnly, scope, normalizeQuery("报表导出"), tokenizeForRecall("报表导出"))).toBe(5);
  });

  it("T08 scenario-owned records get +3 only when base score > 0", () => {
    const scope = scScope("ops", "gen_a");
    const matching = makeRecord({ id: "mem_s", scope: "scenario", title: "alpha", content: "alpha beta" });
    const unrelated = makeRecord({ id: "mem_x", scope: "scenario", title: "gamma", content: "gamma delta" });
    const tokens = tokenizeForRecall("alpha");
    expect(scoreMemory(matching, scope, "alpha", tokens)).toBe(10 + 2 + 1 + 3);
    expect(scoreMemory(unrelated, scope, "alpha", tokens)).toBe(0);
    // Same record in workspace scope has no scenario bonus.
    const wsVersion = makeRecord({ id: "mem_w", title: "alpha", content: "alpha beta" });
    expect(scoreMemory(wsVersion, scope, "alpha", tokens)).toBe(10 + 2 + 1);
  });

  it("T08 ranking orders by score, then updatedAt desc, then id asc; limit capped at 4", () => {
    const scope = wsScope();
    const strong = makeRecord({ id: "mem_strong", title: "alpha beta", content: "alpha beta gamma", updatedAt: 100 });
    const medium = makeRecord({ id: "mem_medium", title: "其他", content: "alpha 出现一次", updatedAt: 900 });
    const tieNew = makeRecord({ id: "mem_tie_b", title: "alpha", content: "无关内容", updatedAt: 500 });
    const tieOld = makeRecord({ id: "mem_tie_a", title: "alpha", content: "无关内容", updatedAt: 400 });
    const another = makeRecord({ id: "mem_another", title: "其他标题", content: "alpha 也出现", updatedAt: 300 });
    const ranked = rankMemories([tieOld, another, tieNew, medium, strong], scope, "alpha beta", 10);
    // strong: literal hit +10 + tokens alpha/beta +2 each, title +1 each = 16
    // medium/tie/another: token alpha +2 (+1 if title) -> 2 or 3
    expect(ranked[0].id).toBe("mem_strong");
    const rest = ranked.slice(1).map((r) => r.id);
    // tieNew & tieOld score 3 (alpha in title), tieNew newer first; medium & another score 2, medium newer first
    expect(rest).toEqual(["mem_tie_b", "mem_tie_a"]);
    // Only the top 3 positive records are taken (medium 2, another 2 come after).
    expect(ranked).toHaveLength(3);
    const withoutStrong = rankMemories([tieOld, another, tieNew, medium], scope, "alpha", 10).map((r) => r.id);
    expect(withoutStrong).toEqual(["mem_tie_b", "mem_tie_a", "mem_medium"]);
  });

  it("T08 top 3 positive records + up to 2 confirmed profiles (scenario first), deduped, max 4", () => {
    const scope = scScope("ops", "gen_a");
    const positives = [1, 2, 3, 4].map((index) =>
      makeRecord({
        id: `mem_pos_${index}`,
        title: `alpha 记录 ${index}`,
        content: `alpha 内容 ${index} ${"补充".repeat(index)}`,
        updatedAt: 1_000 - index,
      }),
    );
    const globalProfile = makeRecord({
      id: "mem_profile_g",
      kind: "profile",
      title: "全局画像",
      content: "用户偏好简洁回答",
      updatedAt: 2_000,
    });
    const scenarioProfile = makeRecord({
      id: "mem_profile_s",
      kind: "profile",
      scope: "scenario",
      title: "场景画像",
      content: "本场景画像",
      updatedAt: 1_500,
    });
    const all = [...positives, globalProfile, scenarioProfile];
    const ranked = rankMemories(all, scope, "alpha", 10);
    // 3 positive top records + 1 slot left => scenario profile first => total 4
    expect(ranked).toHaveLength(4);
    expect(ranked.slice(0, 3).every((r) => r.id.startsWith("mem_pos_"))).toBe(true);
    expect(ranked[3].id).toBe("mem_profile_s");

    // With no positive hits: both profiles, scenario first.
    const noHits = rankMemories([globalProfile, scenarioProfile], scope, "zzz", 10);
    expect(noHits.map((r) => r.id)).toEqual(["mem_profile_s", "mem_profile_g"]);

    // Profile already in the top 3 is not duplicated.
    const profileHit = makeRecord({
      id: "mem_profile_hit",
      kind: "profile",
      title: "alpha 画像",
      content: "alpha",
      updatedAt: 50,
    });
    const dedup = rankMemories([profileHit, globalProfile, scenarioProfile], scope, "alpha", 10);
    expect(new Set(dedup.map((r) => r.id)).size).toBe(dedup.length);
    expect(dedup.filter((r) => r.id === "mem_profile_hit")).toHaveLength(1);
    // limit smaller than default slices the result
    expect(rankMemories(all, scope, "alpha", 2)).toHaveLength(2);
  });

  it("T08 tokenizer normalizes NFKC/case and skips stopwords; recall needs >= 2 chars", () => {
    expect(normalizeQuery("  ＡＬＰＨＡ   Beta  ")).toBe("alpha beta");
    const tokens = tokenizeForRecall("请记住 THE Phoenix 项目代号是什么");
    expect(tokens).toContain("phoenix");
    expect(tokens).toContain("项目");
    expect(tokens).toContain("代号");
    expect(tokens).not.toContain("the");
    expect(tokens).not.toContain("什么");
    // full-width query matches ASCII content after NFKC
    const rec = makeRecord({ id: "mem_ascii", title: "Report", content: "use markdown tables" });
    expect(rankMemories([rec], wsScope(), "ＭＡＲＫＤＯＷＮ", 4).map((r) => r.id)).toEqual(["mem_ascii"]);
  });

  it("T08 coreMemories selects confirmed profiles only, scenario-owned first, respecting filters", () => {
    const scope = scScope("ops", "gen_a");
    const globalProfile = makeRecord({ id: "mem_pg", kind: "profile", title: "全局画像", updatedAt: 3_000 });
    const scenarioProfile = makeRecord({
      id: "mem_ps",
      kind: "profile",
      scope: "scenario",
      title: "场景画像",
      updatedAt: 1_000,
    });
    const pausedProfile = makeRecord({ id: "mem_pp", kind: "profile", scope: "scenario", state: "paused" });
    const expiredProfile = makeRecord({ id: "mem_pe", kind: "profile", scope: "scenario", expiresAt: AS_OF });
    const plain = makeRecord({ id: "mem_plain", title: "普通", tags: ["画像"] });
    const visible = effectiveVisible([globalProfile, scenarioProfile, pausedProfile, expiredProfile, plain], scope, AS_OF);
    expect(visible.visible.map((r) => r.id)).toEqual(["mem_pg", "mem_ps", "mem_plain"]);
    expect(selectCoreMemories(visible.visible, scope, 2).map((r) => r.id)).toEqual(["mem_ps", "mem_pg"]);
    expect(selectCoreMemories(visible.visible, scope, 5).map((r) => r.id)).toEqual(["mem_ps", "mem_pg"]);
    // Paused/expired profiles never appear in core memories.
    expect(selectCoreMemories(visible.visible, scope, 1).map((r) => r.id)).toEqual(["mem_ps"]);
    expect(visible.states.get("mem_pp")?.visible).toBe(false);
    expect(visible.states.get("mem_pe")?.visible).toBe(false);
  });
});
