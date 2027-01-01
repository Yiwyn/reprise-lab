// M8 P01 — T01/T02 self-tests for the empty-library baseline bench.
//
// These tests prove the bench itself is sound: hermetic temp dirs, deterministic fixtures and
// outputs, one-shot fault points, request capture, cleanup isolation and load samples.
// Passing this harness is NOT product acceptance (see artifacts/m8/local-dev/baseline.md).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExperienceBodySchema, MatchSpecSchema, MemoryRecordSchema } from "@reprise-lab/protocol";
import {
  CANDIDATE_FIXTURE_NOTE,
  EXPERIENCE_CANDIDATE_FIXTURES,
  FIXED_CLOCK_MS,
  INCIDENT_ATTRIBUTION_CANDIDATE,
  LOAD_SAMPLE_SIZES,
  SCENARIO_GENERATIONS,
  SCENARIO_GENERATION_CASES,
  SCOPE_FIXTURES,
  SCOPE_FIXTURE_IDS,
  SEED,
  SAME_ID_OTHER_WORKSPACE,
  TWO_WORKSPACES,
  VISIBILITY_TABLE,
  WORKSPACE_A,
  WORKSPACE_B,
  buildLoadSample,
  findScopeRecord,
  findScopeFixture,
  visibilityCase,
  type ScopeFixture,
  type ScopeSampleCategory,
} from "./fixtures.js";
import {
  DEFAULT_FAULT_BEHAVIORS,
  FAULT_POINT_NAMES,
  FaultInjectedError,
  collectGeneratedToolchain,
  createBench,
  createDeferred,
  createFaultPoints,
  createManualClock,
  createRequestCapture,
  runTwice,
  stableSummary,
  type Bench,
  type BenchOptions,
  type FaultPointName,
} from "./helpers.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      fn?.();
    } catch {
      // best-effort cleanup
    }
  }
});

function makeBench(options?: BenchOptions): Bench {
  const bench = createBench(options);
  cleanups.push(() => bench.cleanup());
  return bench;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ===========================================================================
// T01 — empty bench + fixture contract
// ===========================================================================

describe("M8 P01 T01 — empty bench & fixture contract", () => {
  it("T01 empty bench creates two independent workspaces with empty dedicated data dirs", () => {
    const benchA = makeBench({ workspaceId: TWO_WORKSPACES[0] });
    const benchB = makeBench({ workspaceId: TWO_WORKSPACES[1] });

    expect(benchA.workspaceId).toBe("w_bench_a");
    expect(benchB.workspaceId).toBe("w_bench_b");
    expect(benchA.root).not.toBe(benchB.root);
    expect(benchA.agentHome).not.toBe(benchB.agentHome);
    expect(benchA.workspace).not.toBe(benchB.workspace);

    // Temp dirs only; never the real home.
    for (const bench of [benchA, benchB]) {
      expect(bench.root.startsWith(`${os.tmpdir()}${path.sep}`)).toBe(true);
      expect(bench.root).not.toBe(os.homedir());
      expect(bench.agentHome).not.toBe(os.homedir());
      expect(bench.dedicatedRoot).toBe(path.join(bench.agentHome, "m8", bench.workspaceId));
      // Dedicated dirs are empty/absent before initialization.
      expect(readdirSync(bench.agentHome)).toEqual([]);
      expect(readdirSync(bench.workspace)).toEqual([]);
      expect(existsSync(bench.dedicatedRoot)).toBe(false);
      expect(() => bench.assertEmptyBeforeInit()).not.toThrow();
    }

    // Fixed clock per bench, independent of the other bench.
    expect(benchA.clock.now()).toBe(FIXED_CLOCK_MS);
    expect(benchB.clock.now()).toBe(FIXED_CLOCK_MS);
    benchA.clock.advance(1_000);
    expect(benchA.clock.now()).toBe(FIXED_CLOCK_MS + 1_000);
    expect(benchB.clock.now()).toBe(FIXED_CLOCK_MS);

    // Two independent workspaces: writing into A's dedicated dir leaves B pristine.
    mkdirSync(benchA.dedicatedRoot, { recursive: true });
    writeFileSync(path.join(benchA.dedicatedRoot, "marker.txt"), "workspace a only");
    expect(existsSync(benchB.dedicatedRoot)).toBe(false);
    expect(() => benchA.assertEmptyBeforeInit()).toThrow(/must be empty/);
    expect(() => benchB.assertEmptyBeforeInit()).not.toThrow();
  });

  it("T01 bench refuses non-empty agent homes and the real home before initialization", () => {
    const parent = makeTempDir("m8-bench-guard-");
    const nonEmpty = path.join(parent, "non-empty");
    mkdirSync(nonEmpty);
    writeFileSync(path.join(nonEmpty, "config.json"), "{}");

    expect(() => createBench({ agentHome: nonEmpty })).toThrow(/must be empty/);
    // The rejected dir is left untouched and no temp root was leaked for it.
    expect(readFileSync(path.join(nonEmpty, "config.json"), "utf8")).toBe("{}");

    expect(() => createBench({ agentHome: os.homedir() })).toThrow(/real home/);
    if (process.env.HOME) {
      expect(() => createBench({ agentHome: process.env.HOME })).toThrow(/real home/);
    }

    // Default never falls back to the real home; agentHome stays inside the bench root.
    const defaultBench = makeBench();
    expect(defaultBench.agentHome.startsWith(`${defaultBench.root}${path.sep}`)).toBe(true);
    expect(defaultBench.agentHome).not.toBe(os.homedir());

    // Empty external agentHome is accepted, asserted empty, and never deleted by cleanup.
    const emptyHome = path.join(parent, "empty-home");
    mkdirSync(emptyHome);
    const external = createBench({ agentHome: emptyHome });
    cleanups.push(() => external.cleanup());
    expect(external.agentHome).toBe(path.resolve(emptyHome));
    expect(() => external.assertEmptyBeforeInit()).not.toThrow();
    external.cleanup();
    expect(existsSync(external.root)).toBe(false);
    expect(existsSync(emptyHome)).toBe(true);
  });

  it("T01 fixture table is internally consistent (requests → visible ids → forbidden ids → reasons)", () => {
    const requiredCategories: ScopeSampleCategory[] = [
      "global_profile",
      "same_name_other_scenario",
      "same_id_other_workspace",
      "default_session",
      "duplicate_content",
      "paused",
      "superseded",
      "expired",
      "missing_scope",
      "illegal_time",
      "disputed_key_conflict",
    ];
    for (const category of requiredCategories) {
      expect(
        SCOPE_FIXTURES.some((fixture) => fixture.category === category),
        `missing sample category ${category}`,
      ).toBe(true);
    }

    // Unique (workspaceId, id); a valid record OR an invalid descriptor.
    const seenKeys = new Set<string>();
    for (const fixture of SCOPE_FIXTURES) {
      const key = `${fixture.record.workspaceId}::${fixture.record.id}`;
      expect(seenKeys.has(key), `duplicate fixture ${key}`).toBe(false);
      seenKeys.add(key);
      if (fixture.invalid === true) {
        expect(typeof fixture.reason).toBe("string");
        expect(fixture.reason.length).toBeGreaterThan(0);
        expect(MemoryRecordSchema.safeParse(fixture.record).success, `${fixture.record.id} must be rejected`).toBe(false);
      } else {
        expect(MemoryRecordSchema.safeParse(fixture.record).success, `${fixture.record.id} must be valid`).toBe(true);
      }
    }

    // Specific sample shapes.
    const profile = findScopeRecord(WORKSPACE_A, "mem_profile_global");
    expect(profile?.kind).toBe("profile");
    expect(profile?.confirmedAt).not.toBeNull();
    expect(profile?.scope).toBe("workspace");
    expect(profile?.scenarioId).toBeNull();
    expect(profile?.scenarioGeneration).toBeNull();

    const sameName = SCOPE_FIXTURES.filter((fixture) => fixture.category === "same_name_other_scenario");
    expect(sameName).toHaveLength(2);
    expect(sameName[0]?.record.title).toBe(sameName[1]?.record.title);
    expect(sameName[0]?.record.content).toBe(sameName[1]?.record.content);
    expect(new Set(sameName.map((fixture) => fixture.record.scenarioId))).toEqual(new Set(["ops", "support"]));
    expect(new Set(sameName.map((fixture) => fixture.record.scenarioGeneration))).toEqual(
      new Set([SCENARIO_GENERATIONS.ops, SCENARIO_GENERATIONS.support]),
    );

    const duplicates = SCOPE_FIXTURES.filter((fixture) => fixture.category === "duplicate_content");
    expect(duplicates).toHaveLength(2);
    expect(duplicates[0]?.record.content).toBe(duplicates[1]?.record.content);
    expect(duplicates[0]?.record.scope).toBe(duplicates[1]?.record.scope);
    expect(duplicates[0]?.record.id).not.toBe(duplicates[1]?.record.id);
    expect(duplicates[0]!.record.createdAt).toBeLessThan(duplicates[1]!.record.createdAt);

    // Same id in another workspace.
    const sameIdA = findScopeRecord(SAME_ID_OTHER_WORKSPACE.workspaceA, SAME_ID_OTHER_WORKSPACE.id);
    const sameIdB = findScopeRecord(SAME_ID_OTHER_WORKSPACE.workspaceB, SAME_ID_OTHER_WORKSPACE.id);
    expect(sameIdA?.id).toBe(sameIdB?.id);
    expect(sameIdA?.workspaceId).toBe("w_bench_a");
    expect(sameIdB?.workspaceId).toBe("w_bench_b");
    expect(sameIdA?.content).not.toBe(sameIdB?.content);

    // Paused, superseded, expired, invalid, disputed.
    expect(findScopeRecord(WORKSPACE_A, "mem_paused_note")?.state).toBe("paused");
    const oldRecord = findScopeRecord(WORKSPACE_A, "mem_summary_lang_old");
    const newRecord = findScopeRecord(WORKSPACE_A, "mem_summary_lang_new");
    expect(oldRecord?.state).toBe("superseded");
    expect(newRecord?.state).toBe("active");
    expect(newRecord?.supersedes).toBe(oldRecord?.id);
    expect(newRecord?.factKey).toBe(oldRecord?.factKey);
    expect(newRecord?.scope).toBe(oldRecord?.scope);
    const expired = findScopeRecord(WORKSPACE_A, "mem_expired_note");
    expect(expired?.expiresAt).not.toBeNull();
    expect(expired!.expiresAt!).toBeLessThanOrEqual(FIXED_CLOCK_MS);

    const missingScope = findScopeFixture(WORKSPACE_A, "mem_missing_scope");
    expect(missingScope?.invalid).toBe(true);
    expect(missingScope?.reason).toBe("missing_scope");
    expect(missingScope?.record.scope).toBe("scenario");
    expect(missingScope?.record.scenarioId).toBeNull();
    expect(missingScope?.record.scenarioGeneration).toBeNull();
    expect(MemoryRecordSchema.safeParse(missingScope?.record).success).toBe(false);

    const illegalTime = findScopeFixture(WORKSPACE_A, "mem_illegal_time");
    expect(illegalTime?.invalid).toBe(true);
    expect(illegalTime?.reason).toBe("illegal_time");
    expect(illegalTime!.record.updatedAt).toBeLessThan(illegalTime!.record.createdAt);

    const disputed = SCOPE_FIXTURES.filter((fixture) => fixture.category === "disputed_key_conflict");
    expect(disputed).toHaveLength(2);
    expect(disputed[0]?.record.state).toBe("active");
    expect(disputed[1]?.record.state).toBe("active");
    expect(disputed[0]?.record.factKey).toBe(disputed[1]?.record.factKey);
    expect(disputed[0]?.record.factKey).not.toBeNull();
    expect(disputed[0]?.record.workspaceId).toBe(disputed[1]?.record.workspaceId);
    expect(disputed[0]?.record.scope).toBe(disputed[1]?.record.scope);

    // --- Visibility table consistency -------------------------------------
    const caseIds = VISIBILITY_TABLE.map((item) => item.caseId);
    expect(new Set(caseIds).size).toBe(caseIds.length);
    const allIdsSorted = [...SCOPE_FIXTURE_IDS].sort();
    const invalidIds = SCOPE_FIXTURES.filter((fixture) => fixture.invalid === true).map((fixture) => fixture.record.id);

    for (const item of VISIBILITY_TABLE) {
      const label = item.caseId;
      const visible = new Set(item.expectedVisibleIds);
      const forbidden = new Set(item.forbiddenIds);
      expect(visible.size, `${label}: duplicate expectedVisibleIds`).toBe(item.expectedVisibleIds.length);
      expect(forbidden.size, `${label}: duplicate forbiddenIds`).toBe(item.forbiddenIds.length);
      for (const id of item.forbiddenIds) {
        expect(visible.has(id), `${label}: ${id} both visible and forbidden`).toBe(false);
      }
      // Every record id is classified exactly once per case.
      expect([...new Set([...item.expectedVisibleIds, ...item.forbiddenIds])].sort()).toEqual(allIdsSorted);

      // Reasons present for every visible / forbidden id, and nothing outside the partition.
      for (const id of item.expectedVisibleIds) {
        expect(item.expectedReason[id], `${label}: visible reason for ${id}`).toBe("visible");
      }
      for (const id of item.forbiddenIds) {
        const reason = item.expectedReason[id];
        expect(typeof reason === "string" && reason.length > 0, `${label}: forbidden reason for ${id}`).toBe(true);
        expect(reason).not.toBe("visible");
      }
      expect(Object.keys(item.expectedReason).sort()).toEqual(allIdsSorted);

      // Visible ids resolve to valid records in the requested workspace and never invalid ones.
      for (const id of item.expectedVisibleIds) {
        const fixture = findScopeFixture(item.requestScope.workspaceId, id);
        expect(fixture, `${label}: visible ${id} must exist in ${item.requestScope.workspaceId}`).toBeDefined();
        expect(fixture!.invalid).not.toBe(true);
        const record = fixture!.record;
        if (record.scope === "scenario") {
          expect(item.requestScope.scenarioId).toBe(record.scenarioId);
          expect(item.requestScope.scenarioGeneration).toBe(record.scenarioGeneration);
        }
      }
      for (const id of invalidIds) {
        expect(item.expectedVisibleIds).not.toContain(id);
      }
      // Forbidden ids are real fixture ids.
      for (const id of item.forbiddenIds) {
        expect(SCOPE_FIXTURE_IDS).toContain(id);
      }
      // Scope shape: scenario id and generation come together.
      expect(item.requestScope.scenarioId === null).toBe(item.requestScope.scenarioGeneration === null);
    }

    // --- Expected semantics per case --------------------------------------
    const c01 = visibilityCase("c01_workspace_default");
    const c02 = visibilityCase("c02_scenario_ops_gen_a");
    const c03 = visibilityCase("c03_scenario_support_gen_a");
    const c04 = visibilityCase("c04_scenario_ops_rebuilt_gen_b");
    const c05 = visibilityCase("c05_other_workspace_default");
    const c06 = visibilityCase("c06_expired_before_boundary");
    const c07 = visibilityCase("c07_expired_after_boundary");

    // Default session: workspace scope only, no scenario records.
    expect(c01.requestScope.scenarioId).toBeNull();
    for (const id of c01.expectedVisibleIds) {
      expect(findScopeRecord(WORKSPACE_A, id)?.scope).toBe("workspace");
    }
    expect(c01.expectedVisibleIds).not.toContain("mem_same_name_ops");
    expect(c01.expectedVisibleIds).not.toContain("mem_same_name_support");
    // Excluded reasons.
    expect(c01.expectedReason.mem_paused_note).toBe("paused");
    expect(c01.expectedReason.mem_summary_lang_old).toBe("superseded");
    expect(c01.expectedReason.mem_expired_note).toBe("expired");
    expect(c01.expectedReason.mem_dup_b).toBe("duplicate_content");
    expect(c01.expectedReason.mem_dispute_a).toBe("disputed");
    expect(c01.expectedReason.mem_dispute_b).toBe("disputed");
    expect(c01.expectedReason.mem_missing_scope).toBe("invalid");
    expect(c01.expectedReason.mem_illegal_time).toBe("invalid");
    expect(c01.expectedVisibleIds).toContain("mem_dup_a");
    expect(c01.expectedReason.mem_b_only).toBe("scope");

    // Other-workspace records never appear in workspace A scopes.
    for (const item of VISIBILITY_TABLE.filter((entry) => entry.requestScope.workspaceId === WORKSPACE_A)) {
      expect(item.expectedVisibleIds).not.toContain("mem_b_only");
      expect(item.forbiddenIds).toContain("mem_b_only");
      expect(item.expectedReason.mem_b_only).toBe("scope");
    }

    // Ops vs support: same-name records stay in their own scenario.
    expect(c02.expectedVisibleIds).toEqual(expect.arrayContaining(["mem_same_name_ops", "mem_ops_report_format_md"]));
    expect(c02.expectedVisibleIds).not.toContain("mem_report_format_global");
    expect(c02.expectedReason.mem_report_format_global).toBe("key_overridden");
    expect(c02.expectedVisibleIds).not.toContain("mem_same_name_support");
    expect(c03.expectedVisibleIds).toContain("mem_same_name_support");
    expect(c03.expectedVisibleIds).not.toContain("mem_same_name_ops");
    expect(c03.expectedVisibleIds).toContain("mem_report_format_global");
    expect(c03.expectedVisibleIds).not.toContain("mem_ops_report_format_md");

    // Rebuilt ops generation never sees gen_ops_a records or its key override.
    expect(c04.expectedVisibleIds).toContain("mem_ops_rebuilt_only");
    expect(c04.expectedVisibleIds).not.toContain("mem_same_name_ops");
    expect(c04.expectedVisibleIds).not.toContain("mem_ops_report_format_md");
    expect(c04.expectedVisibleIds).toContain("mem_report_format_global");
    expect(c04.expectedReason.mem_same_name_ops).toBe("scope");
    expect(c04.expectedReason.mem_ops_report_format_md).toBe("scope");

    // Expiry boundary: now >= expiresAt.
    expect(c06.asOf).toBe(FIXED_CLOCK_MS - 1);
    expect(c06.expectedVisibleIds).toContain("mem_expired_note");
    expect(c01.asOf).toBe(FIXED_CLOCK_MS);
    expect(c01.expectedVisibleIds).not.toContain("mem_expired_note");
    expect(c01.expectedReason.mem_expired_note).toBe("expired");
    expect(c07.asOf).toBeGreaterThan(FIXED_CLOCK_MS);
    expect(c07.expectedVisibleIds).toEqual(c01.expectedVisibleIds);
    expect(c07.expectedVisibleIds).not.toContain("mem_expired_note");

    // Other workspace sees only its own active workspace records.
    expect(c05.requestScope.workspaceId).toBe(WORKSPACE_B);
    expect(c05.expectedVisibleIds).toEqual(expect.arrayContaining(["mem_b_only", "mem_default_pref"]));
    for (const id of c05.expectedVisibleIds) {
      expect(findScopeRecord(WORKSPACE_B, id)?.workspaceId).toBe(WORKSPACE_B);
    }
    expect(c05.forbiddenIds).not.toContain("mem_default_pref");
  });

  it("T01 scope-generation fixtures cover rename (same generation) and rebuild (new generation)", () => {
    const rename = SCENARIO_GENERATION_CASES.find((item) => item.kind === "rename");
    const rebuild = SCENARIO_GENERATION_CASES.find((item) => item.kind === "rebuild");
    expect(rename).toBeDefined();
    expect(rebuild).toBeDefined();
    expect(rename!.beforeGeneration).toBe(SCENARIO_GENERATIONS.ops);
    expect(rename!.afterGeneration).toBe(SCENARIO_GENERATIONS.ops);
    expect(rename!.beforeGeneration).toBe(rename!.afterGeneration);
    expect(rename!.requestScope.scenarioGeneration).toBe(SCENARIO_GENERATIONS.ops);
    expect(rename!.expectedVisibleIds).toEqual(visibilityCase("c02_scenario_ops_gen_a").expectedVisibleIds);
    expect(rename!.forbiddenIds).toContain("mem_same_name_support");

    expect(rebuild!.beforeGeneration).toBe(SCENARIO_GENERATIONS.ops);
    expect(rebuild!.afterGeneration).toBe(SCENARIO_GENERATIONS.ops_rebuilt);
    expect(rebuild!.beforeGeneration).not.toBe(rebuild!.afterGeneration);
    expect(rebuild!.requestScope.scenarioGeneration).toBe(SCENARIO_GENERATIONS.ops_rebuilt);
    expect(rebuild!.expectedVisibleIds).toEqual(visibilityCase("c04_scenario_ops_rebuilt_gen_b").expectedVisibleIds);
    expect(rebuild!.forbiddenIds).toEqual(
      expect.arrayContaining(["mem_same_name_ops", "mem_ops_report_format_md"]),
    );

    // Both generations have dedicated fixtures; the rebuilt one never sees gen_ops_a records.
    const genA = SCOPE_FIXTURES.filter(
      (fixture) =>
        fixture.record.scenarioId === "ops" && fixture.record.scenarioGeneration === SCENARIO_GENERATIONS.ops,
    );
    const genB = SCOPE_FIXTURES.filter(
      (fixture) =>
        fixture.record.scenarioId === "ops" &&
        fixture.record.scenarioGeneration === SCENARIO_GENERATIONS.ops_rebuilt,
    );
    expect(genA.length).toBeGreaterThan(0);
    expect(genB.length).toBeGreaterThan(0);
    for (const fixture of genA) {
      expect(rebuild!.expectedVisibleIds).not.toContain(fixture.record.id);
      expect(rename!.expectedVisibleIds).toContain(fixture.record.id);
    }
    for (const id of rebuild!.expectedVisibleIds) {
      const record = findScopeRecord(WORKSPACE_A, id);
      expect(record).toBeDefined();
      if (record!.scope === "scenario") {
        expect(record!.scenarioGeneration).toBe(SCENARIO_GENERATIONS.ops_rebuilt);
      }
    }

    // Same-name different scenarios never share records.
    const sameNameCase = SCENARIO_GENERATION_CASES.find((item) => item.kind === "same_name_other_scenario");
    expect(sameNameCase).toBeDefined();
    expect(sameNameCase!.expectedVisibleIds).toContain("mem_same_name_support");
    expect(sameNameCase!.forbiddenIds).toEqual(expect.arrayContaining(["mem_same_name_ops", "mem_ops_report_format_md"]));
    expect(sameNameCase!.expectedVisibleIds).not.toContain("mem_same_name_ops");
  });

  it("T01 candidate experience fixtures are shape-valid and marked shape-only", () => {
    expect(CANDIDATE_FIXTURE_NOTE).toMatch(/shape-only/);
    expect(EXPERIENCE_CANDIDATE_FIXTURES.length).toBeGreaterThanOrEqual(2);
    for (const fixture of EXPERIENCE_CANDIDATE_FIXTURES) {
      expect(fixture.shapeOnly).toBe(true);
      expect(ExperienceBodySchema.safeParse(fixture.candidate.body).success).toBe(true);
      expect(MatchSpecSchema.safeParse(fixture.candidate.matchSpec).success).toBe(true);
      expect(fixture.candidate.experienceId).toMatch(/^exp_/);
      expect(fixture.candidate.versionId).toMatch(/^xv_/);
      expect(fixture.candidate.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(fixture.candidate.scenarioId).toBe("ops");
      expect(fixture.candidate.scenarioGeneration).toBe(SCENARIO_GENERATIONS.ops);
    }

    const positive = EXPERIENCE_CANDIDATE_FIXTURES.find((fixture) => fixture.role === "positive");
    const noise = EXPERIENCE_CANDIDATE_FIXTURES.find((fixture) => fixture.role === "noise_near_neighbour");
    expect(positive).toBeDefined();
    expect(noise).toBeDefined();
    expect(positive!.candidate).toBe(INCIDENT_ATTRIBUTION_CANDIDATE);
    expect(positive!.candidate.methodKey).toBe("compare.actual_deployments");
    expect(positive!.candidate.family).toBe("incident_attribution");
    expect(positive!.candidate.matchSpec.taskKinds).toEqual(["incident_attribution"]);
    expect(noise!.candidate.methodKey).not.toBe(positive!.candidate.methodKey);
    expect(noise!.candidate.experienceId).not.toBe(positive!.candidate.experienceId);
  });
});

// ===========================================================================
// T02 — determinism, fault points, cleanup, request capture, load samples
// ===========================================================================

describe("M8 P01 T02 — determinism, fault points, cleanup & load samples", () => {
  it("T02 bench runs from an empty directory twice with identical canonical summaries", async () => {
    const outcome = await runTwice(async (bench) => {
      // Fresh, empty directory at the start of each attempt.
      expect(readdirSync(bench.agentHome)).toEqual([]);
      expect(readdirSync(bench.workspace)).toEqual([]);
      expect(existsSync(bench.dedicatedRoot)).toBe(false);
      expect(() => bench.assertEmptyBeforeInit()).not.toThrow();

      bench.clock.advance(5_000);

      const load = buildLoadSample({ count: 100 });
      const faults = createFaultPoints();
      faults.arm("before_replace_rename", "throw");
      let faultPoint: string | null = null;
      try {
        await faults.wrapAsync("before_replace_rename", async () => undefined);
      } catch (error) {
        faultPoint = error instanceof FaultInjectedError ? error.faultPoint : "wrong-error";
      }
      let callbacks = 0;
      faults.arm("approval_not_committed", () => {
        callbacks += 1;
      });
      await faults.wrapAsync("approval_not_committed", async () => undefined);

      const capture = createRequestCapture({ now: bench.clock.now });
      capture.record({ runId: "run_fixed", messages: [{ role: "user", content: "合成请求" }] });

      // Deterministic filesystem effect inside the bench's own temp dir.
      const memoryDir = path.join(bench.dedicatedRoot, "memory");
      mkdirSync(memoryDir, { recursive: true });
      writeFileSync(path.join(memoryDir, "mem_load_000001.md"), "synthetic fixture\n");

      return {
        now: bench.clock.now(),
        faultPoint,
        callbacks,
        faultCount: faults.consume("before_replace_rename"),
        requestCount: capture.requestCount(),
        exported: capture.exportedText(),
        loadDigest: stableSummary(load).sha256,
        fixtureDigest: stableSummary({ fixtures: SCOPE_FIXTURES, table: VISIBILITY_TABLE }).sha256,
        files: readdirSync(memoryDir).sort(),
        toolchain: collectGeneratedToolchain(),
      };
    });

    expect(outcome.identical).toBe(true);
    expect(outcome.firstSummary.sha256).toBe(outcome.secondSummary.sha256);
    expect(outcome.firstSummary.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(outcome.first.faultPoint).toBe("before_replace_rename");
    expect(outcome.first.faultCount).toBe(1);
    expect(outcome.first.callbacks).toBe(1);
    expect(outcome.first.now).toBe(FIXED_CLOCK_MS + 5_000);
    expect(outcome.first.requestCount).toBe(1);
    expect(outcome.first.files).toEqual(["mem_load_000001.md"]);
  });

  it("T02 manual clock is deterministic and per-bench clocks are independent", () => {
    const clock = createManualClock(FIXED_CLOCK_MS);
    expect(clock.startMs).toBe(FIXED_CLOCK_MS);
    expect(clock.now()).toBe(FIXED_CLOCK_MS);
    clock.advance(1_500);
    expect(clock.now()).toBe(FIXED_CLOCK_MS + 1_500);
    clock.set(FIXED_CLOCK_MS + 10);
    expect(clock.now()).toBe(FIXED_CLOCK_MS + 10);
    clock.setIso("2026-06-02T00:00:00.000Z");
    expect(clock.now()).toBe(Date.UTC(2026, 5, 2));
    // Time rollback is representable (K03 clock-rollback drills).
    clock.advance(-2_000);
    expect(clock.now()).toBe(Date.UTC(2026, 5, 2) - 2_000);
    clock.setIso("2025-12-31T23:59:59.999Z");
    expect(clock.now()).toBe(Date.UTC(2025, 11, 31, 23, 59, 59, 999));

    expect(() => clock.setIso("not-a-date")).toThrow();
    expect(() => createManualClock(Number.NaN)).toThrow();
    expect(() => clock.set(Number.POSITIVE_INFINITY)).toThrow();

    const a = createManualClock(1_000);
    const b = createManualClock(1_000);
    a.advance(500);
    b.advance(500);
    expect(a.now()).toBe(b.now());

    const defaultBench = makeBench();
    expect(defaultBench.clock.now()).toBe(FIXED_CLOCK_MS);
    const customBench = makeBench({ clockMs: FIXED_CLOCK_MS + 123 });
    expect(customBench.clock.now()).toBe(FIXED_CLOCK_MS + 123);
  });

  it("T02 createDeferred is a controllable promise", async () => {
    const deferred = createDeferred<number>();
    expect(deferred.settled()).toBe(false);
    let observed: number | null = null;
    void deferred.promise.then((value) => {
      observed = value;
    });
    await Promise.resolve();
    expect(observed).toBeNull();
    deferred.resolve(42);
    expect(deferred.settled()).toBe(true);
    await expect(deferred.promise).resolves.toBe(42);
    expect(observed).toBe(42);

    const rejected = createDeferred<void>();
    expect(rejected.settled()).toBe(false);
    rejected.reject(new Error("boom"));
    expect(rejected.settled()).toBe(true);
    await expect(rejected.promise).rejects.toThrow("boom");
  });

  it("T02 each fault point triggers exactly once with observable throw/hang/callback behavior", async () => {
    for (const name of FAULT_POINT_NAMES) {
      const faults = createFaultPoints();
      expect(faults.names).toContain(name);
      expect(faults.triggered(name)).toBe(false);
      expect(faults.consume(name)).toBe(0);
      expect(faults.isArmed(name)).toBe(false);

      // Unarmed hit is a no-op.
      expect(() => faults.hit(name)).not.toThrow();
      expect(faults.triggered(name)).toBe(false);

      // throw behavior.
      faults.arm(name, "throw");
      expect(faults.isArmed(name)).toBe(true);
      let thrown: unknown;
      try {
        faults.hit(name);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FaultInjectedError);
      expect((thrown as FaultInjectedError).faultPoint).toBe(name);
      expect(faults.triggered(name)).toBe(true);
      expect(faults.isArmed(name)).toBe(false);
      expect(faults.consume(name)).toBe(1);
      expect(faults.triggered(name)).toBe(false);
      // Exactly once: a second hit is a no-op.
      expect(() => faults.hit(name)).not.toThrow();
      expect(faults.consume(name)).toBe(0);

      // hang behavior resolved by the test via the deferred hang gate.
      faults.arm(name, "hang");
      const gate = faults.hangGate(name);
      expect(gate.settled()).toBe(false);
      const pending = faults.hit(name);
      expect(pending).toBeInstanceOf(Promise);
      const race = await Promise.race([
        (pending as Promise<void>).then(() => "resolved"),
        Promise.resolve("pending"),
      ]);
      expect(race).toBe("pending");
      gate.resolve();
      await pending;
      expect(gate.settled()).toBe(true);
      expect(faults.consume(name)).toBe(1);
      expect(faults.triggered(name)).toBe(false);

      // callback behavior.
      let callbackRuns = 0;
      faults.arm(name, () => {
        callbackRuns += 1;
      });
      const result = faults.hit(name);
      expect(result).toBeUndefined();
      expect(callbackRuns).toBe(1);
      expect(faults.consume(name)).toBe(1);
      expect(() => faults.hit(name)).not.toThrow();
      expect(callbackRuns).toBe(1);
    }

    // Alias: file_replaced_index_failed → after_file_replace_before_index.
    const aliasFaults = createFaultPoints();
    aliasFaults.arm("file_replaced_index_failed", "throw");
    expect(aliasFaults.isArmed("after_file_replace_before_index")).toBe(true);
    expect(() => aliasFaults.hit("after_file_replace_before_index")).toThrow(FaultInjectedError);
    expect(aliasFaults.triggered("file_replaced_index_failed")).toBe(true);
    expect(aliasFaults.consume("after_file_replace_before_index")).toBe(1);
    expect(aliasFaults.triggered("file_replaced_index_failed")).toBe(false);

    // Defaults: evidence_read_timeout hangs; replacement interruption throws.
    expect(DEFAULT_FAULT_BEHAVIORS.evidence_read_timeout).toBe("hang");
    const defaults = createFaultPoints();
    defaults.arm("evidence_read_timeout");
    const timeoutGate = defaults.hangGate("evidence_read_timeout");
    const timeoutRead = defaults.hit("evidence_read_timeout");
    expect(timeoutRead).toBeInstanceOf(Promise);
    expect(
      await Promise.race([(timeoutRead as Promise<void>).then(() => "resolved"), Promise.resolve("pending")]),
    ).toBe("pending");
    timeoutGate.resolve();
    await timeoutRead;
    expect(defaults.consume("evidence_read_timeout")).toBe(1);

    const throwDefaults = createFaultPoints();
    throwDefaults.arm("before_replace_rename");
    expect(() => throwDefaults.hit("before_replace_rename")).toThrow(FaultInjectedError);

    // wrapAsync: throw → fn never runs; hang → released via deferred then fn runs; callback → callback then fn.
    const wrap = createFaultPoints();
    let ran = false;
    wrap.arm("before_replace_rename", "throw");
    await expect(
      wrap.wrapAsync("before_replace_rename", async () => {
        ran = true;
        return 1;
      }),
    ).rejects.toBeInstanceOf(FaultInjectedError);
    expect(ran).toBe(false);
    expect(wrap.consume("before_replace_rename")).toBe(1);

    let hangRan = false;
    wrap.arm("evidence_read_timeout", "hang");
    const hangGate = wrap.hangGate("evidence_read_timeout");
    const hanging = wrap.wrapAsync("evidence_read_timeout", async () => {
      hangRan = true;
      return "ok";
    });
    expect(await Promise.race([hanging.then((value) => `settled:${value}`), Promise.resolve("pending")])).toBe(
      "pending",
    );
    expect(hangRan).toBe(false);
    hangGate.resolve();
    await expect(hanging).resolves.toBe("ok");
    expect(hangRan).toBe(true);

    const order: string[] = [];
    wrap.arm("approval_not_committed", () => {
      order.push("callback");
    });
    const value = await wrap.wrapAsync("approval_not_committed", async () => {
      order.push("fn");
      return 7;
    });
    expect(value).toBe(7);
    expect(order).toEqual(["callback", "fn"]);

    // Rearming after a firing works; unknown names are rejected.
    wrap.arm("approval_not_committed", "throw");
    expect(() => wrap.hit("approval_not_committed")).toThrow(FaultInjectedError);
    expect(() => wrap.arm("no_such_fault" as FaultPointName)).toThrow(/unknown fault point/);
  });

  it("T02 triggering one fault point leaves the other fault points unaffected", () => {
    const faults = createFaultPoints();
    const events: string[] = [];
    faults.arm("delete_after_cache", "throw");
    faults.arm("revoke_committed_event_missing", () => events.push("revoke"));
    faults.arm("approval_not_committed", "throw");

    expect(() => faults.hit("delete_after_cache")).toThrow(FaultInjectedError);
    expect(faults.triggered("delete_after_cache")).toBe(true);

    for (const other of FAULT_POINT_NAMES) {
      if (other === "delete_after_cache") continue;
      expect(faults.triggered(other)).toBe(false);
      expect(faults.consume(other)).toBe(0);
    }
    expect(faults.isArmed("revoke_committed_event_missing")).toBe(true);
    expect(faults.isArmed("approval_not_committed")).toBe(true);

    faults.hit("revoke_committed_event_missing");
    expect(events).toEqual(["revoke"]);
    expect(faults.consume("revoke_committed_event_missing")).toBe(1);
    expect(faults.isArmed("approval_not_committed")).toBe(true);

    expect(() => faults.hit("approval_not_committed")).toThrow(FaultInjectedError);
    expect(faults.consume("delete_after_cache")).toBe(1);

    for (const name of [
      "evidence_read_timeout",
      "before_replace_rename",
      "after_file_replace_before_index",
      "replace_between_records",
    ] as const) {
      expect(() => faults.hit(name)).not.toThrow();
      expect(faults.consume(name)).toBe(0);
    }
  });

  it("T02 cleanup of one bench does not affect a sibling bench", () => {
    const benchA = makeBench({ workspaceId: WORKSPACE_A });
    const benchB = makeBench({ workspaceId: WORKSPACE_B });
    expect(benchA.root).not.toBe(benchB.root);

    const markerB = path.join(benchB.workspace, "b.txt");
    writeFileSync(path.join(benchA.workspace, "a.txt"), "alpha");
    writeFileSync(markerB, "beta");
    const dirA = path.join(benchA.dedicatedRoot, "memory");
    const dirB = path.join(benchB.dedicatedRoot, "memory");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(path.join(dirA, "mem_a.md"), "A");
    writeFileSync(path.join(dirB, "mem_b.md"), "B");

    benchA.cleanup();
    expect(benchA.isCleanedUp()).toBe(true);
    expect(existsSync(benchA.root)).toBe(false);
    expect(existsSync(benchA.agentHome)).toBe(false);
    // Sibling bench is untouched.
    expect(benchB.isCleanedUp()).toBe(false);
    expect(existsSync(benchB.root)).toBe(true);
    expect(readFileSync(markerB, "utf8")).toBe("beta");
    expect(readFileSync(path.join(dirB, "mem_b.md"), "utf8")).toBe("B");
    // Sibling dedicated dir still holds its own data (independent workspace).
    expect(() => benchB.assertEmptyBeforeInit()).toThrow(/must be empty/);

    // Cleanup is idempotent and leaves the sibling alone.
    benchA.cleanup();
    expect(existsSync(benchB.root)).toBe(true);
    benchB.cleanup();
    expect(existsSync(benchB.root)).toBe(false);
  });

  it("T02 request capture and exported summaries contain no forbidden content", () => {
    // Defaults: fixed clock, optional runId, explicit at respected.
    const defaults = createRequestCapture();
    const first = defaults.record({ messages: ["plain"] });
    expect(first.at).toBe(FIXED_CLOCK_MS);
    expect("runId" in first).toBe(false);
    const withNow = createRequestCapture({ now: () => 1_234 });
    expect(withNow.record({ runId: "r1", messages: [], at: 99 }).at).toBe(99);
    expect(withNow.record({ messages: [] }).at).toBe(1_234);
    expect(withNow.requestCount()).toBe(2);
    expect(withNow.exportedText()).toContain('"runId":"r1"');

    // For every visibility case: injecting only the expected-visible records must never export
    // a forbidden id, nor forbidden content that is not identical to a visible record's content
    // (duplicate_content and same-name records share content by construction and are id-isolated).
    for (const item of VISIBILITY_TABLE) {
      const capture = createRequestCapture({ now: () => FIXED_CLOCK_MS });
      const visibleRecords = item.expectedVisibleIds.map((id) => {
        const record = findScopeRecord(item.requestScope.workspaceId, id);
        expect(record, `${item.caseId}: missing visible record ${id}`).toBeDefined();
        return record!;
      });
      const visibleContents = new Set(visibleRecords.map((record) => record.content));
      capture.record({
        runId: `run_${item.caseId}`,
        messages: [
          { role: "system", content: visibleRecords.map((record) => `[${record.id}] ${record.content}`).join("\n") },
          { role: "user", content: "合成用户请求：请总结可见事实。" },
        ],
      });
      expect(capture.requestCount()).toBe(1);
      const exported = capture.exportedText();
      for (const record of visibleRecords) {
        expect(exported).toContain(record.id);
        expect(exported).toContain(record.content);
      }
      for (const id of item.forbiddenIds) {
        expect(exported, `${item.caseId}: forbidden id ${id} leaked`).not.toContain(id);
        const forbiddenRecord =
          findScopeRecord(item.requestScope.workspaceId, id) ??
          findScopeRecord(WORKSPACE_B, id) ??
          findScopeRecord(WORKSPACE_A, id);
        expect(forbiddenRecord, `${item.caseId}: unknown forbidden id ${id}`).toBeDefined();
        if (!visibleContents.has(forbiddenRecord!.content)) {
          expect(exported, `${item.caseId}: forbidden content for ${id} leaked`).not.toContain(
            forbiddenRecord!.content,
          );
        }
      }

      const snapshot = capture.snapshot();
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0]!.at).toBe(FIXED_CLOCK_MS);
      // snapshot() returns copies: mutating it does not alter the capture.
      (snapshot[0]!.messages as unknown[]).length = 0;
      expect(capture.snapshot()[0]!.messages).toHaveLength(2);
      expect(capture.exportedText()).toBe(exported);
    }
  });

  it("T02 buildLoadSample produces exact counts, stable digests, 70/30 scope split and fixed text length", () => {
    for (const count of LOAD_SAMPLE_SIZES) {
      const sample = buildLoadSample({ count });
      expect(sample).toHaveLength(count);
      expect(new Set(sample.map((record) => record.id)).size).toBe(count);

      const scenario = sample.filter((record) => record.scope === "scenario");
      const workspace = sample.filter((record) => record.scope === "workspace");
      expect(scenario.length).toBe(Math.round(count * 0.3));
      expect(workspace.length).toBe(count - scenario.length);
      expect(scenario.length + workspace.length).toBe(count);
      expect(
        scenario.every(
          (record) => record.scenarioId === "ops" && record.scenarioGeneration === SCENARIO_GENERATIONS.ops,
        ),
      ).toBe(true);
      expect(workspace.every((record) => record.scenarioId === null && record.scenarioGeneration === null)).toBe(true);

      expect(sample.every((record) => record.content.length === 80)).toBe(true);
      expect(sample.every((record) => record.expiresAt === null)).toBe(true);
      expect(
        sample.every(
          (record) =>
            record.workspaceId === WORKSPACE_A &&
            record.state === "active" &&
            record.memorySchema === 1 &&
            record.revision === 1,
        ),
      ).toBe(true);
      expect(sample.every((record) => /^mem_load_\d+$/.test(record.id))).toBe(true);

      // Deterministic: two builds give the exact same canonical summary.
      const again = buildLoadSample({ count });
      expect(stableSummary(sample)).toEqual(stableSummary(again));

      // Kinds/factKeys mix; factKeys are unique (no disputed keys); profiles confirmed.
      expect(new Set(sample.map((record) => record.kind)).size).toBe(4);
      const factKeys = sample.map((record) => record.factKey).filter((key): key is string => key !== null);
      expect(factKeys.length).toBeGreaterThan(0);
      expect(new Set(factKeys).size).toBe(factKeys.length);
      const profiles = sample.filter((record) => record.kind === "profile");
      expect(profiles.length).toBeGreaterThan(0);
      expect(profiles.every((record) => record.confirmedAt !== null)).toBe(true);

      // Records are valid MemoryRecords (all for 100/1000, evenly sampled for 10000).
      const step = count <= 1_000 ? 1 : Math.ceil(count / 200);
      for (let index = 0; index < count; index += step) {
        const parsed = MemoryRecordSchema.safeParse(sample[index]);
        expect(parsed.success, `invalid load record ${sample[index]!.id} (count ${count})`).toBe(true);
      }

      // Contents are unique within each (scope, scenario) — no accidental duplicate-content dedupe.
      const seenContent = new Set<string>();
      for (const record of sample) {
        const key = `${record.scope}|${record.scenarioId ?? ""}|${record.content}`;
        expect(seenContent.has(key)).toBe(false);
        seenContent.add(key);
      }
    }

    // Options are honored.
    const custom = buildLoadSample({
      count: 10,
      seed: 7,
      workspaceId: WORKSPACE_B,
      scenarioShare: 0.5,
      textLength: 40,
    });
    expect(custom).toHaveLength(10);
    expect(custom.every((record) => record.workspaceId === WORKSPACE_B && record.content.length === 40)).toBe(true);
    expect(custom.filter((record) => record.scope === "scenario")).toHaveLength(5);

    // Seed and count change the digest; same options keep it.
    const seedOne = buildLoadSample({ count: 10, seed: 1 });
    const seedTwo = buildLoadSample({ count: 10, seed: 2 });
    expect(stableSummary(seedOne).sha256).not.toBe(stableSummary(seedTwo).sha256);
    expect(stableSummary(buildLoadSample({ count: 100 })).sha256).not.toBe(
      stableSummary(buildLoadSample({ count: 100, seed: 99 })).sha256,
    );
    expect(stableSummary(custom).sha256).toBe(
      stableSummary(
        buildLoadSample({ count: 10, seed: 7, workspaceId: WORKSPACE_B, scenarioShare: 0.5, textLength: 40 }),
      ).sha256,
    );

    // Validation.
    expect(() => buildLoadSample({ count: -1 })).toThrow();
    expect(() => buildLoadSample({ count: 10, scenarioShare: 1.5 })).toThrow();
    expect(() => buildLoadSample({ count: 10, textLength: 0 })).toThrow();
  });

  it("T02 collectGeneratedToolchain returns node/platform/arch/vitest/seed", () => {
    const toolchain = collectGeneratedToolchain();
    expect(toolchain.node).toBe(process.version);
    expect(toolchain.node).toMatch(/^v\d+\./);
    expect(toolchain.platform).toBe(process.platform);
    expect(toolchain.arch).toBe(process.arch);
    expect(toolchain.vitest).toMatch(/^\d+\.\d+\.\d+/);
    expect(toolchain.seed).toBe(SEED);
    expect(toolchain.seed).toBe(20260601);
    expect(stableSummary(toolchain)).toEqual(stableSummary(collectGeneratedToolchain()));
  });

  it("T02 bench is hermetic: temp dirs only, never the real home", () => {
    const bench = makeBench();
    expect(bench.root.startsWith(`${os.tmpdir()}${path.sep}`)).toBe(true);
    expect(bench.root.startsWith(`${path.resolve(os.homedir())}${path.sep}`)).toBe(false);
    expect(bench.agentHome.startsWith(`${bench.root}${path.sep}`)).toBe(true);
    expect(bench.workspace.startsWith(`${bench.root}${path.sep}`)).toBe(true);
    expect(bench.dedicatedRoot.startsWith(`${bench.agentHome}${path.sep}`)).toBe(true);
    expect(readdirSync(bench.agentHome)).toEqual([]);
    expect(readdirSync(bench.workspace)).toEqual([]);
  });
});
