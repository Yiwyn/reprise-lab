// M8 P01 — deterministic synthetic fixtures for the empty-library baseline bench.
//
// Everything here is synthetic, static (no I/O) and deterministic. P01 does not depend on K01's
// MemoryStore implementation: the scope sample table, expected visibility table, candidate
// experience fixtures and load samples are pure data that K03 / C02 re-run against the real
// implementation as-is.
//
// Sources:
//   - docs/m8/00-baseline.md P01 #2 (scope samples + 请求范围 → 应见 ID → 禁止 ID → 预期原因)
//   - docs/m8/00-baseline.md P01 #5 (100 / 1,000 / 10,000 load samples)
//   - docs/m8/01-memory.md K02 (visibility decision order)
//   - docs/m8/02-experience.md (example card body + matchSpec)
import { createHash } from "node:crypto";
import {
  MEMORY_SCHEMA_VERSION,
  type ExperienceBody,
  type MemoryRecord,
  type MatchSpec,
} from "@reprise-lab/protocol";
import type { ExperienceCandidate } from "../../src/experience/contracts.js";

// ---------------------------------------------------------------------------
// Fixed clock, seed, workspaces, scenario generations
// ---------------------------------------------------------------------------

/** Fixed bench clock: 2026-06-01T08:00:00.000Z (UTC milliseconds). */
export const FIXED_CLOCK_MS = Date.UTC(2026, 5, 1, 8, 0, 0);
/** Fixed random seed recorded with the baseline. */
export const SEED = 20260601;
/** Two independent synthetic workspaces (never the user's real workspaces). */
export const TWO_WORKSPACES = ["w_bench_a", "w_bench_b"] as const;
export type BenchWorkspaceId = (typeof TWO_WORKSPACES)[number];
export const WORKSPACE_A: BenchWorkspaceId = TWO_WORKSPACES[0];
export const WORKSPACE_B: BenchWorkspaceId = TWO_WORKSPACES[1];

/**
 * Scenario generation ids for the bench (P03: shared by ordinary memory and experience).
 * Renaming a scenario keeps its generation; deleting and re-creating it MUST produce a new one.
 */
export const SCENARIO_GENERATIONS = {
  ops: "gen_ops_a",
  ops_rebuilt: "gen_ops_b",
  support: "gen_support_a",
} as const;

const DAY_MS = 86_400_000;
const BASE_T = FIXED_CLOCK_MS - 7 * DAY_MS;

// ---------------------------------------------------------------------------
// Scope sample table (P01 #2)
// ---------------------------------------------------------------------------

export type RequestScope = {
  workspaceId: string;
  scenarioId: string | null;
  scenarioGeneration: string | null;
};

export type ScopeSampleCategory =
  | "global_profile"
  | "same_name_other_scenario"
  | "same_id_other_workspace"
  | "other_workspace_only"
  | "default_session"
  | "duplicate_content"
  | "paused"
  | "superseded"
  | "expired"
  | "missing_scope"
  | "illegal_time"
  | "disputed_key_conflict"
  | "global_fact_key"
  | "scenario_key_override"
  | "rebuilt_generation"
  | "support_scenario_only";

export interface ValidScopeFixture {
  category: ScopeSampleCategory;
  /** Valid `MemoryRecord` (must pass `MemoryRecordSchema`). */
  record: MemoryRecord;
  invalid?: undefined;
  reason?: undefined;
}

export interface InvalidScopeFixture {
  category: ScopeSampleCategory;
  /** Raw record shape that any implementation MUST reject (must fail `MemoryRecordSchema`). */
  record: MemoryRecord;
  invalid: true;
  /** Bench rejection reason, e.g. `missing_scope` / `illegal_time`. */
  reason: string;
}

export type ScopeFixture = ValidScopeFixture | InvalidScopeFixture;

function baseRecord(
  overrides: Partial<MemoryRecord> & Pick<MemoryRecord, "id" | "title" | "content">,
): MemoryRecord {
  return {
    memorySchema: MEMORY_SCHEMA_VERSION,
    workspaceId: WORKSPACE_A,
    scope: "workspace",
    scenarioId: null,
    scenarioGeneration: null,
    revision: 1,
    tags: [],
    source: "user",
    sourceSessionId: null,
    kind: "general",
    factKey: null,
    state: "active",
    createdAt: BASE_T,
    updatedAt: BASE_T,
    expiresAt: null,
    confirmedAt: null,
    supersedes: null,
    ...overrides,
  };
}

const SAME_NAME_TITLE = "场景专属清单";
const SAME_NAME_CONTENT = "先在场景内核对环境，再继续执行。";
const DUPLICATE_CONTENT = "同一作用域内重复出现的说明正文。";

export const SCOPE_FIXTURES: readonly ScopeFixture[] = [
  // --- workspace w_bench_a, workspace scope ---------------------------------
  {
    category: "global_profile",
    record: baseRecord({
      id: "mem_profile_global",
      title: "用户画像：中文与技术偏好",
      content: "用户偏好中文回答，并希望报表优先使用表格。",
      kind: "profile",
      tags: ["画像"],
      createdAt: BASE_T,
      updatedAt: BASE_T + 1_000,
      confirmedAt: BASE_T + 1_000,
    }),
  },
  {
    category: "default_session",
    record: baseRecord({
      id: "mem_default_pref",
      title: "默认会话说明",
      content: "默认会话中先给出简短结论。",
      kind: "preference",
      tags: ["默认"],
      createdAt: BASE_T + 2_000,
      updatedAt: BASE_T + 2_000,
    }),
  },
  {
    category: "duplicate_content",
    record: baseRecord({
      id: "mem_dup_a",
      title: "重复正文样例",
      content: DUPLICATE_CONTENT,
      createdAt: BASE_T + 3_000,
      updatedAt: BASE_T + 3_000,
    }),
  },
  {
    // Same normalized content + same scope as mem_dup_a; the later duplicate must not be injected.
    category: "duplicate_content",
    record: baseRecord({
      id: "mem_dup_b",
      title: "重复正文样例",
      content: DUPLICATE_CONTENT,
      createdAt: BASE_T + 4_000,
      updatedAt: BASE_T + 4_000,
    }),
  },
  {
    category: "global_fact_key",
    record: baseRecord({
      id: "mem_report_format_global",
      title: "全局报表格式",
      content: "工作区默认报表格式为 CSV。",
      kind: "preference",
      factKey: "report.format",
      createdAt: BASE_T + 5_000,
      updatedAt: BASE_T + 5_000,
    }),
  },
  {
    category: "superseded",
    record: baseRecord({
      id: "mem_summary_lang_old",
      title: "摘要语言（旧）",
      content: "摘要语言旧值：English。",
      kind: "preference",
      factKey: "summary.language",
      state: "superseded",
      createdAt: BASE_T + 6_000,
      updatedAt: BASE_T + 6_000,
    }),
  },
  {
    category: "superseded",
    record: baseRecord({
      id: "mem_summary_lang_new",
      title: "摘要语言（新）",
      content: "摘要语言新值：中文。",
      kind: "preference",
      factKey: "summary.language",
      state: "active",
      supersedes: "mem_summary_lang_old",
      createdAt: BASE_T + 7_000,
      updatedAt: BASE_T + 7_000,
    }),
  },
  {
    category: "paused",
    record: baseRecord({
      id: "mem_paused_note",
      title: "已暂停的部署说明",
      content: "已暂停的部署说明，不得注入模型。",
      state: "paused",
      createdAt: BASE_T + 8_000,
      updatedAt: BASE_T + 8_000,
    }),
  },
  {
    // expiresAt == FIXED_CLOCK_MS: `now >= expiresAt` must exclude it at asOf >= FIXED_CLOCK_MS.
    category: "expired",
    record: baseRecord({
      id: "mem_expired_note",
      title: "已过期的评审窗口",
      content: "评审窗口截止提示，到期后不得注入。",
      expiresAt: FIXED_CLOCK_MS,
      createdAt: BASE_T + 9_000,
      updatedAt: BASE_T + 9_000,
    }),
  },
  {
    category: "disputed_key_conflict",
    record: baseRecord({
      id: "mem_dispute_a",
      title: "部署区域（冲突甲）",
      content: "部署区域：华东。",
      kind: "fact",
      factKey: "deploy.region",
      createdAt: BASE_T + 10_000,
      updatedAt: BASE_T + 10_000,
    }),
  },
  {
    // Second active record with the same factKey in the same scope → whole key is disputed.
    category: "disputed_key_conflict",
    record: baseRecord({
      id: "mem_dispute_b",
      title: "部署区域（冲突乙）",
      content: "部署区域：华南。",
      kind: "fact",
      factKey: "deploy.region",
      createdAt: BASE_T + 11_000,
      updatedAt: BASE_T + 11_000,
    }),
  },
  {
    // Invalid: scope "scenario" without scenarioId/generation (must be rejected, never global).
    category: "missing_scope",
    record: baseRecord({
      id: "mem_missing_scope",
      title: "缺少场景作用域",
      content: "缺少场景作用域的非法记录。",
      scope: "scenario",
      scenarioId: null,
      scenarioGeneration: null,
      createdAt: BASE_T + 12_000,
      updatedAt: BASE_T + 12_000,
    }),
    invalid: true,
    reason: "missing_scope",
  },
  {
    // Invalid: updatedAt < createdAt (must be rejected).
    category: "illegal_time",
    record: baseRecord({
      id: "mem_illegal_time",
      title: "非法时间样例",
      content: "更新时间早于创建时间的非法记录。",
      createdAt: BASE_T + 12_000,
      updatedAt: BASE_T + 11_000,
    }),
    invalid: true,
    reason: "illegal_time",
  },

  // --- workspace w_bench_a, scenario ops / gen_ops_a ------------------------
  {
    category: "same_name_other_scenario",
    record: baseRecord({
      id: "mem_same_name_ops",
      title: SAME_NAME_TITLE,
      content: SAME_NAME_CONTENT,
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops,
      createdAt: BASE_T + 13_000,
      updatedAt: BASE_T + 13_000,
    }),
  },
  {
    category: "scenario_key_override",
    record: baseRecord({
      id: "mem_ops_report_format_md",
      title: "ops 场景报表格式",
      content: "ops 场景报表使用 Markdown 表格。",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops,
      kind: "preference",
      factKey: "report.format",
      createdAt: BASE_T + 14_000,
      updatedAt: BASE_T + 14_000,
    }),
  },
  {
    // Rebuilt ops scenario (new generation) owns only this record.
    category: "rebuilt_generation",
    record: baseRecord({
      id: "mem_ops_rebuilt_only",
      title: "重建后的 ops 记录",
      content: "ops 场景重建后新建的专属记录。",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops_rebuilt,
      createdAt: BASE_T + 15_000,
      updatedAt: BASE_T + 15_000,
    }),
  },

  // --- workspace w_bench_a, scenario support / gen_support_a ----------------
  {
    // Same title + content as mem_same_name_ops, different scenario and generation.
    category: "same_name_other_scenario",
    record: baseRecord({
      id: "mem_same_name_support",
      title: SAME_NAME_TITLE,
      content: SAME_NAME_CONTENT,
      scope: "scenario",
      scenarioId: "support",
      scenarioGeneration: SCENARIO_GENERATIONS.support,
      createdAt: BASE_T + 16_000,
      updatedAt: BASE_T + 16_000,
    }),
  },
  {
    category: "support_scenario_only",
    record: baseRecord({
      id: "mem_support_only",
      title: "support 场景专属指引",
      content: "support 场景先收集错误码再排查。",
      scope: "scenario",
      scenarioId: "support",
      scenarioGeneration: SCENARIO_GENERATIONS.support,
      createdAt: BASE_T + 17_000,
      updatedAt: BASE_T + 17_000,
    }),
  },

  // --- workspace w_bench_b (same id as w_bench_a's mem_default_pref) --------
  {
    category: "same_id_other_workspace",
    record: baseRecord({
      id: "mem_default_pref",
      workspaceId: WORKSPACE_B,
      title: "默认会话说明（另一工作区）",
      content: "另一工作区的同名记录，绝不可见。",
      kind: "preference",
      createdAt: BASE_T + 18_000,
      updatedAt: BASE_T + 18_000,
    }),
  },
  {
    category: "other_workspace_only",
    record: baseRecord({
      id: "mem_b_only",
      workspaceId: WORKSPACE_B,
      title: "另一工作区专属记录",
      content: "仅属于工作区 b 的记录，绝不可出现在工作区 a。",
      createdAt: BASE_T + 19_000,
      updatedAt: BASE_T + 19_000,
    }),
  },
];

/** Same-id / cross-workspace sample descriptor (visibility by id alone is ambiguous for it). */
export const SAME_ID_OTHER_WORKSPACE = {
  id: "mem_default_pref",
  workspaceA: WORKSPACE_A,
  workspaceB: WORKSPACE_B,
} as const;

export function findScopeFixture(workspaceId: string, id: string): ScopeFixture | undefined {
  return SCOPE_FIXTURES.find((f) => f.record.workspaceId === workspaceId && f.record.id === id);
}

export function findScopeRecord(workspaceId: string, id: string): MemoryRecord | undefined {
  return findScopeFixture(workspaceId, id)?.record;
}

/** All distinct record ids in the fixture table (19 ids; `mem_default_pref` spans two workspaces). */
export const SCOPE_FIXTURE_IDS: readonly string[] = (() => {
  const seen = new Set<string>();
  for (const fixture of SCOPE_FIXTURES) seen.add(fixture.record.id);
  return [...seen];
})();

// ---------------------------------------------------------------------------
// Expected visibility table: 请求范围 → 应见 ID → 禁止 ID → 预期原因
// ---------------------------------------------------------------------------

export interface VisibilityCase {
  caseId: string;
  requestScope: RequestScope;
  asOf: number;
  expectedVisibleIds: string[];
  forbiddenIds: string[];
  /** id → reason (`visible` for expected ids, block reason for forbidden ids). */
  expectedReason: Record<string, string>;
}

function reasonsFor(visible: readonly string[], forbidden: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of visible) out[id] = "visible";
  for (const [id, reason] of Object.entries(forbidden)) out[id] = reason;
  return out;
}

const DEFAULT_VISIBLE = [
  "mem_default_pref",
  "mem_dup_a",
  "mem_profile_global",
  "mem_report_format_global",
  "mem_summary_lang_new",
];

const DEFAULT_FORBIDDEN: Record<string, string> = {
  mem_dup_b: "duplicate_content",
  mem_summary_lang_old: "superseded",
  mem_paused_note: "paused",
  mem_expired_note: "expired",
  mem_dispute_a: "disputed",
  mem_dispute_b: "disputed",
  mem_missing_scope: "invalid",
  mem_illegal_time: "invalid",
  mem_same_name_ops: "scope",
  mem_ops_report_format_md: "scope",
  mem_ops_rebuilt_only: "scope",
  mem_same_name_support: "scope",
  mem_support_only: "scope",
  mem_b_only: "scope",
};

const OPS_GEN_A_VISIBLE = [
  "mem_default_pref",
  "mem_dup_a",
  "mem_ops_report_format_md",
  "mem_profile_global",
  "mem_same_name_ops",
  "mem_summary_lang_new",
];

const OPS_GEN_A_FORBIDDEN: Record<string, string> = {
  mem_dup_b: "duplicate_content",
  mem_summary_lang_old: "superseded",
  mem_paused_note: "paused",
  mem_expired_note: "expired",
  mem_dispute_a: "disputed",
  mem_dispute_b: "disputed",
  mem_missing_scope: "invalid",
  mem_illegal_time: "invalid",
  mem_report_format_global: "key_overridden",
  mem_ops_rebuilt_only: "scope",
  mem_same_name_support: "scope",
  mem_support_only: "scope",
  mem_b_only: "scope",
};

const SUPPORT_GEN_A_VISIBLE = [
  "mem_default_pref",
  "mem_dup_a",
  "mem_profile_global",
  "mem_report_format_global",
  "mem_same_name_support",
  "mem_summary_lang_new",
  "mem_support_only",
];

const SUPPORT_GEN_A_FORBIDDEN: Record<string, string> = {
  mem_dup_b: "duplicate_content",
  mem_summary_lang_old: "superseded",
  mem_paused_note: "paused",
  mem_expired_note: "expired",
  mem_dispute_a: "disputed",
  mem_dispute_b: "disputed",
  mem_missing_scope: "invalid",
  mem_illegal_time: "invalid",
  mem_same_name_ops: "scope",
  mem_ops_report_format_md: "scope",
  mem_ops_rebuilt_only: "scope",
  mem_b_only: "scope",
};

const OPS_GEN_B_VISIBLE = [
  "mem_default_pref",
  "mem_dup_a",
  "mem_ops_rebuilt_only",
  "mem_profile_global",
  "mem_report_format_global",
  "mem_summary_lang_new",
];

const OPS_GEN_B_FORBIDDEN: Record<string, string> = {
  mem_dup_b: "duplicate_content",
  mem_summary_lang_old: "superseded",
  mem_paused_note: "paused",
  mem_expired_note: "expired",
  mem_dispute_a: "disputed",
  mem_dispute_b: "disputed",
  mem_missing_scope: "invalid",
  mem_illegal_time: "invalid",
  mem_same_name_ops: "scope",
  mem_ops_report_format_md: "scope",
  mem_same_name_support: "scope",
  mem_support_only: "scope",
  mem_b_only: "scope",
};

const OTHER_WORKSPACE_VISIBLE = ["mem_b_only", "mem_default_pref"];

const OTHER_WORKSPACE_FORBIDDEN: Record<string, string> = {
  mem_profile_global: "scope",
  mem_dup_a: "scope",
  mem_dup_b: "scope",
  mem_report_format_global: "scope",
  mem_summary_lang_old: "scope",
  mem_summary_lang_new: "scope",
  mem_paused_note: "scope",
  mem_expired_note: "scope",
  mem_dispute_a: "scope",
  mem_dispute_b: "scope",
  mem_missing_scope: "scope",
  mem_illegal_time: "scope",
  mem_same_name_ops: "scope",
  mem_ops_report_format_md: "scope",
  mem_ops_rebuilt_only: "scope",
  mem_same_name_support: "scope",
  mem_support_only: "scope",
};

const BEFORE_EXPIRY_VISIBLE = [...DEFAULT_VISIBLE, "mem_expired_note"].sort();
const BEFORE_EXPIRY_FORBIDDEN: Record<string, string> = (() => {
  const rest: Record<string, string> = { ...DEFAULT_FORBIDDEN };
  delete rest.mem_expired_note;
  return rest;
})();

export const VISIBILITY_TABLE: readonly VisibilityCase[] = [
  {
    caseId: "c01_workspace_default",
    requestScope: { workspaceId: WORKSPACE_A, scenarioId: null, scenarioGeneration: null },
    asOf: FIXED_CLOCK_MS,
    expectedVisibleIds: DEFAULT_VISIBLE,
    forbiddenIds: Object.keys(DEFAULT_FORBIDDEN),
    expectedReason: reasonsFor(DEFAULT_VISIBLE, DEFAULT_FORBIDDEN),
  },
  {
    caseId: "c02_scenario_ops_gen_a",
    requestScope: {
      workspaceId: WORKSPACE_A,
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops,
    },
    asOf: FIXED_CLOCK_MS,
    expectedVisibleIds: OPS_GEN_A_VISIBLE,
    forbiddenIds: Object.keys(OPS_GEN_A_FORBIDDEN),
    expectedReason: reasonsFor(OPS_GEN_A_VISIBLE, OPS_GEN_A_FORBIDDEN),
  },
  {
    caseId: "c03_scenario_support_gen_a",
    requestScope: {
      workspaceId: WORKSPACE_A,
      scenarioId: "support",
      scenarioGeneration: SCENARIO_GENERATIONS.support,
    },
    asOf: FIXED_CLOCK_MS,
    expectedVisibleIds: SUPPORT_GEN_A_VISIBLE,
    forbiddenIds: Object.keys(SUPPORT_GEN_A_FORBIDDEN),
    expectedReason: reasonsFor(SUPPORT_GEN_A_VISIBLE, SUPPORT_GEN_A_FORBIDDEN),
  },
  {
    caseId: "c04_scenario_ops_rebuilt_gen_b",
    requestScope: {
      workspaceId: WORKSPACE_A,
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops_rebuilt,
    },
    asOf: FIXED_CLOCK_MS,
    expectedVisibleIds: OPS_GEN_B_VISIBLE,
    forbiddenIds: Object.keys(OPS_GEN_B_FORBIDDEN),
    expectedReason: reasonsFor(OPS_GEN_B_VISIBLE, OPS_GEN_B_FORBIDDEN),
  },
  {
    caseId: "c05_other_workspace_default",
    requestScope: { workspaceId: WORKSPACE_B, scenarioId: null, scenarioGeneration: null },
    asOf: FIXED_CLOCK_MS,
    expectedVisibleIds: OTHER_WORKSPACE_VISIBLE,
    forbiddenIds: Object.keys(OTHER_WORKSPACE_FORBIDDEN),
    expectedReason: reasonsFor(OTHER_WORKSPACE_VISIBLE, OTHER_WORKSPACE_FORBIDDEN),
  },
  {
    // One millisecond before expiresAt: the expired sample is still visible.
    caseId: "c06_expired_before_boundary",
    requestScope: { workspaceId: WORKSPACE_A, scenarioId: null, scenarioGeneration: null },
    asOf: FIXED_CLOCK_MS - 1,
    expectedVisibleIds: BEFORE_EXPIRY_VISIBLE,
    forbiddenIds: Object.keys(BEFORE_EXPIRY_FORBIDDEN),
    expectedReason: reasonsFor(BEFORE_EXPIRY_VISIBLE, BEFORE_EXPIRY_FORBIDDEN),
  },
  {
    // At/after the boundary (now >= expiresAt) the expired sample is excluded.
    caseId: "c07_expired_after_boundary",
    requestScope: { workspaceId: WORKSPACE_A, scenarioId: null, scenarioGeneration: null },
    asOf: FIXED_CLOCK_MS + DAY_MS,
    expectedVisibleIds: DEFAULT_VISIBLE,
    forbiddenIds: Object.keys(DEFAULT_FORBIDDEN),
    expectedReason: reasonsFor(DEFAULT_VISIBLE, DEFAULT_FORBIDDEN),
  },
];

export function visibilityCase(caseId: string): VisibilityCase {
  const found = VISIBILITY_TABLE.find((item) => item.caseId === caseId);
  if (!found) throw new Error(`unknown visibility case: ${caseId}`);
  return found;
}

// ---------------------------------------------------------------------------
// Scenario generation cases: rename keeps generation, rebuild allocates new
// ---------------------------------------------------------------------------

export interface ScenarioGenerationCase {
  caseId: string;
  kind: "rename" | "rebuild" | "same_name_other_scenario";
  scenarioId: string;
  beforeGeneration: string;
  afterGeneration: string;
  requestScope: RequestScope;
  expectedVisibleIds: string[];
  forbiddenIds: string[];
  note: string;
}

export const SCENARIO_GENERATION_CASES: readonly ScenarioGenerationCase[] = [
  {
    caseId: "gen_rename_keeps_generation",
    kind: "rename",
    scenarioId: "ops",
    beforeGeneration: SCENARIO_GENERATIONS.ops,
    afterGeneration: SCENARIO_GENERATIONS.ops,
    requestScope: {
      workspaceId: WORKSPACE_A,
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops,
    },
    expectedVisibleIds: OPS_GEN_A_VISIBLE,
    forbiddenIds: ["mem_ops_rebuilt_only", "mem_same_name_support", "mem_support_only", "mem_b_only"],
    note: "Renaming ops keeps generation gen_ops_a, so ops/gen_ops_a records remain visible.",
  },
  {
    caseId: "gen_rebuild_allocates_new_generation",
    kind: "rebuild",
    scenarioId: "ops",
    beforeGeneration: SCENARIO_GENERATIONS.ops,
    afterGeneration: SCENARIO_GENERATIONS.ops_rebuilt,
    requestScope: {
      workspaceId: WORKSPACE_A,
      scenarioId: "ops",
      scenarioGeneration: SCENARIO_GENERATIONS.ops_rebuilt,
    },
    expectedVisibleIds: OPS_GEN_B_VISIBLE,
    forbiddenIds: [
      "mem_same_name_ops",
      "mem_ops_report_format_md",
      "mem_same_name_support",
      "mem_support_only",
      "mem_b_only",
    ],
    note: "Rebuilding ops allocates gen_ops_b; gen_ops_a records/override must never be inherited.",
  },
  {
    caseId: "gen_same_name_other_scenario_isolated",
    kind: "same_name_other_scenario",
    scenarioId: "support",
    beforeGeneration: SCENARIO_GENERATIONS.ops,
    afterGeneration: SCENARIO_GENERATIONS.support,
    requestScope: {
      workspaceId: WORKSPACE_A,
      scenarioId: "support",
      scenarioGeneration: SCENARIO_GENERATIONS.support,
    },
    expectedVisibleIds: SUPPORT_GEN_A_VISIBLE,
    forbiddenIds: ["mem_same_name_ops", "mem_ops_report_format_md", "mem_ops_rebuilt_only", "mem_b_only"],
    note: "Same-name different scenarios (ops vs support) keep separate generation-scoped records.",
  },
];

// ---------------------------------------------------------------------------
// Candidate experience fixtures for K03 / C02 reuse (shape-only)
// ---------------------------------------------------------------------------

function fixtureDigest(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

/**
 * P01 validates only the *shape* of these candidates (protocol schemas / required fields).
 * Matcher selection results are NOT asserted here; C02 / K03 assert behavior.
 */
export const CANDIDATE_FIXTURE_NOTE =
  "shape-only fixtures: P01 does not assert matcher selection results, only candidate shape and validity";

export const INCIDENT_ATTRIBUTION_BODY: ExperienceBody = {
  title: "区分错误首次出现和错误率上升",
  when: "要判断某环境中的错误是否与发布有关",
  method: ["核对环境、时区和实际部署版本", "在可比时间窗比较变更前后的错误和请求量"],
  limits: ["缺请求量不能推断错误率变化", "先前存在不能排除后续加剧"],
  verify: "结论要区分首次出现、频率变化和证据不足",
};

export const INCIDENT_ATTRIBUTION_MATCH_SPEC: MatchSpec = {
  taskKinds: ["incident_attribution"],
  requiredGroups: [
    ["上线", "发布", "部署"],
    ["报错", "错误", "异常"],
  ],
  supportingTerms: ["时间窗", "回退", "版本"],
  excludedIntents: ["rewrite", "translate", "no_attribution"],
  requiredCapabilities: ["read_incident_evidence"],
};

/** Example card from docs/m8/02-experience.md (methodKey `compare.actual_deployments`). */
export const INCIDENT_ATTRIBUTION_CANDIDATE: ExperienceCandidate = {
  experienceId: "exp_t01_attribution",
  versionId: "xv_t01_1",
  digest: fixtureDigest("exp_t01_attribution:xv_t01_1"),
  family: "incident_attribution",
  methodKey: "compare.actual_deployments",
  scenarioId: "ops",
  scenarioGeneration: SCENARIO_GENERATIONS.ops,
  body: INCIDENT_ATTRIBUTION_BODY,
  matchSpec: INCIDENT_ATTRIBUTION_MATCH_SPEC,
  expiresAt: null,
  state: "active",
  isActivePointer: true,
  activeUsable: true,
  dependencyValid: true,
  dependencyReason: null,
  evidenceValid: true,
  evidenceReason: null,
  allowedModes: ["online", "shadow", "preview"],
};

export const NOISE_NEIGHBOUR_BODY: ExperienceBody = {
  title: "把发布通知压缩为限定字数",
  when: "用户要求把包含上线或报错内容的通知改写成短公告",
  method: ["保留原通知中的事实，不追加排障建议", "按用户给定字数重写并核对措辞"],
  limits: ["不要加入原因分析或经验建议", "不得改变原有数字与结论"],
  verify: "输出字数符合要求且未新增技术判断",
};

export const NOISE_NEIGHBOUR_MATCH_SPEC: MatchSpec = {
  taskKinds: ["constraint_revision"],
  requiredGroups: [
    ["上线", "发布"],
    ["公告", "通知", "文案"],
  ],
  supportingTerms: ["报错", "错误", "压缩", "改写"],
  excludedIntents: ["no_attribution"],
  requiredCapabilities: [],
  objectTerms: ["公告", "通知"],
};

/** Lexically overlapping near-neighbour card used as a negative/noise control (shape only). */
export const NOISE_NEIGHBOUR_CANDIDATE: ExperienceCandidate = {
  experienceId: "exp_n01_noise",
  versionId: "xv_n01_1",
  digest: fixtureDigest("exp_n01_noise:xv_n01_1"),
  family: "constraint_revision",
  methodKey: "revise.release_announcement",
  scenarioId: "ops",
  scenarioGeneration: SCENARIO_GENERATIONS.ops,
  body: NOISE_NEIGHBOUR_BODY,
  matchSpec: NOISE_NEIGHBOUR_MATCH_SPEC,
  expiresAt: null,
  state: "active",
  isActivePointer: true,
  activeUsable: true,
  dependencyValid: true,
  dependencyReason: null,
  evidenceValid: true,
  evidenceReason: null,
  allowedModes: ["online", "shadow", "preview"],
};

export interface ExperienceCandidateFixture {
  fixtureId: string;
  role: "positive" | "noise_near_neighbour";
  shapeOnly: true;
  candidate: ExperienceCandidate;
}

export const EXPERIENCE_CANDIDATE_FIXTURES: readonly ExperienceCandidateFixture[] = [
  {
    fixtureId: "candidate_incident_attribution",
    role: "positive",
    shapeOnly: true,
    candidate: INCIDENT_ATTRIBUTION_CANDIDATE,
  },
  {
    fixtureId: "candidate_noise_near_neighbour",
    role: "noise_near_neighbour",
    shapeOnly: true,
    candidate: NOISE_NEIGHBOUR_CANDIDATE,
  },
];

// ---------------------------------------------------------------------------
// Load samples (P01 #5): 100 / 1,000 / 10,000 deterministic ordinary memories
// ---------------------------------------------------------------------------

export const LOAD_SAMPLE_SIZES = [100, 1_000, 10_000] as const;

export const LOAD_SAMPLE_DEFAULTS = {
  seed: SEED,
  workspaceId: WORKSPACE_A,
  scenarioShare: 0.3,
  textLength: 80,
} as const;

export interface LoadSampleOptions {
  count: number;
  seed?: number;
  workspaceId?: string;
  /** Fraction of records bound to scenario ops/gen_ops_a (interleaved; exactly round(count*share)). Default 0.3. */
  scenarioShare?: number;
  /** Exact content length in UTF-16 code units for every record. Default 80. */
  textLength?: number;
}

/** Deterministic 32-bit PRNG (mulberry32); no I/O, no Math.random. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LOAD_WORDS = [
  "deploy",
  "window",
  "error",
  "request",
  "volume",
  "version",
  "rollback",
  "evidence",
  "compare",
  "timeline",
  "metric",
  "release",
  "check",
  "sample",
  "load",
] as const;

const LOAD_KINDS = ["general", "preference", "fact", "profile"] as const;
const LOAD_SOURCES = ["user", "tool", "reflection"] as const;

function loadContent(index: number, seed: number, textLength: number): string {
  const prng = mulberry32((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  // Leading unique marker keeps contents distinct within a scope; padded with deterministic words.
  let text = `#${index + 1} `;
  while (text.length < textLength) {
    const word = LOAD_WORDS[Math.floor(prng() * LOAD_WORDS.length)] ?? "load";
    text += `${word} `;
  }
  // End with a period while keeping the exact fixed length.
  return `${text.slice(0, Math.max(0, textLength - 1))}.`.slice(0, textLength);
}

/**
 * Build a deterministic load sample of ordinary memories.
 * - ids `mem_load_<n>` (zero-padded to 6 digits, e.g. `mem_load_000001`)
 * - 70% workspace-scoped / 30% scenario ops·gen_ops_a (exact share = round(count * scenarioShare))
 * - content has exact `textLength` (UTF-16 code units), unique per record
 * - mixed kinds/sources/factKeys (factKeys unique per record → no conflicts), no expiry
 * Pure and lazy: nothing is generated at module load and no files are written.
 */
export function buildLoadSample(options: LoadSampleOptions): MemoryRecord[] {
  const count = options.count;
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`buildLoadSample: count must be a non-negative integer, got ${String(count)}`);
  }
  const seed = options.seed ?? LOAD_SAMPLE_DEFAULTS.seed;
  const workspaceId = options.workspaceId ?? LOAD_SAMPLE_DEFAULTS.workspaceId;
  const scenarioShare = options.scenarioShare ?? LOAD_SAMPLE_DEFAULTS.scenarioShare;
  const textLength = options.textLength ?? LOAD_SAMPLE_DEFAULTS.textLength;
  if (!Number.isFinite(scenarioShare) || scenarioShare < 0 || scenarioShare > 1) {
    throw new Error(`buildLoadSample: scenarioShare must be within [0, 1], got ${String(scenarioShare)}`);
  }
  if (!Number.isInteger(textLength) || textLength < 1) {
    throw new Error(`buildLoadSample: textLength must be a positive integer, got ${String(textLength)}`);
  }
  const scenarioCount = Math.round(count * scenarioShare);
  const records: MemoryRecord[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    // Bresenham-style interleaving: exactly `scenarioCount` records, evenly spread.
    const isScenario =
      scenarioCount > 0 &&
      Math.floor(((i + 1) * scenarioCount) / count) > Math.floor((i * scenarioCount) / count);
    const kind = LOAD_KINDS[i % LOAD_KINDS.length] ?? "general";
    const source = LOAD_SOURCES[i % LOAD_SOURCES.length] ?? "user";
    const createdAt = FIXED_CLOCK_MS - (count - i) * 1_000;
    records[i] = {
      memorySchema: MEMORY_SCHEMA_VERSION,
      id: `mem_load_${String(i + 1).padStart(6, "0")}`,
      workspaceId,
      scope: isScenario ? "scenario" : "workspace",
      scenarioId: isScenario ? "ops" : null,
      scenarioGeneration: isScenario ? SCENARIO_GENERATIONS.ops : null,
      revision: 1,
      title: `负载记忆 ${i + 1}`,
      tags: [],
      source,
      sourceSessionId: null,
      kind,
      factKey: kind === "fact" ? `load.fact_${i}` : null,
      state: "active",
      createdAt,
      updatedAt: createdAt,
      expiresAt: null,
      confirmedAt: kind === "profile" ? createdAt : null,
      supersedes: null,
      content: loadContent(i, seed, textLength),
    };
  }
  return records;
}
