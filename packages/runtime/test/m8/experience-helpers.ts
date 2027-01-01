// Shared helpers for M8.2 experience-core tests (E01–E04).
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExperienceAuthor,
  ExperienceBody,
  ExperienceFamily,
  ExperienceVersion,
  MatchSpec,
} from "@reprise-lab/protocol";
import { ExperienceStore, computeVersionDigest } from "../../src/experience/store.js";
import { ExperienceLifecycle, createIdFactory, type ExperienceScope, type IdFactory } from "../../src/experience/lifecycle.js";
import type {
  EvidenceProvider,
  EvidenceReadResult,
  EvidenceScopeRef,
  ProjectedEvidenceSource,
} from "../../src/experience/contracts.js";
import {
  createEvidenceProvider,
  eventFamilyIdFor,
  scopeRefFor,
  type ReleaseEvidenceReader,
  type ReleaseEvidenceSnapshot,
} from "../../src/experience/evidence.js";

export type { ExperienceAuthor, ExperienceBody, ExperienceFamily, ExperienceVersion, MatchSpec };

export const T0 = 1_800_000_000_000;

export function makeTempDir(prefix = "m8-exp-"): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function scopeOf(overrides: Partial<ExperienceScope> = {}): ExperienceScope {
  return {
    workspaceId: "ws_test",
    scenarioId: "ops",
    scenarioGeneration: "gen_test_1",
    ...overrides,
  };
}

export const admin: ExperienceAuthor = { role: "admin", id: "admin_1" };
export const reviewer: ExperienceAuthor = { role: "admin", id: "reviewer_1" };

export function makeClock(start = T0): { now: () => number; advance: (ms: number) => void; set: (t: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (t: number) => {
      current = t;
    },
  };
}

export interface TestEnv {
  dir: string;
  store: ExperienceStore;
  lifecycle: ExperienceLifecycle;
  clock: ReturnType<typeof makeClock>;
  ids: IdFactory;
}

export function makeEnv(options: { dir?: string; seed?: string; hooks?: ConstructorParameters<typeof ExperienceStore>[0]["hooks"]; now?: () => number; workspaceId?: string } = {}): TestEnv {
  const dir = options.dir ?? makeTempDir();
  const clock = makeClock();
  const now = options.now ?? clock.now;
  const ids = createIdFactory(options.seed ?? "t");
  const store = new ExperienceStore({ agentHome: dir, workspaceId: options.workspaceId ?? "ws_test", now, hooks: options.hooks });
  store.init();
  const lifecycle = new ExperienceLifecycle({ store, now, idFactory: ids });
  return { dir, store, lifecycle, clock, ids };
}

export const sampleBody: ExperienceBody = {
  title: "区分错误首次出现和错误率上升",
  when: "要判断某环境中的错误是否与发布有关",
  method: ["核对环境、时区和实际部署版本", "在可比时间窗比较变更前后的错误和请求量"],
  limits: ["缺请求量不能推断错误率变化", "先前存在不能排除后续加剧"],
  verify: "结论要区分首次出现、频率变化和证据不足",
};

export const incidentMatchSpec: MatchSpec = {
  taskKinds: ["incident_attribution"],
  requiredGroups: [
    ["上线", "发布", "部署", "回滚", "版本"],
    ["报错", "错误", "异常", "故障"],
  ],
  supportingTerms: ["时间窗", "请求量", "回退", "版本"],
  excludedIntents: ["rewrite", "translate", "no_attribution", "no_experience"],
  requiredCapabilities: ["read_incident_evidence"],
};

export const reconcileBody: ExperienceBody = {
  title: "核对数据口径与合计差异",
  when: "要核对多处数据口径或合计差异时",
  method: ["确认各处数据的统计口径、时间范围与去重规则", "分别核对合计与明细，并保留原始分母"],
  limits: ["不能把上次结论当作本次事实", "缺少分母不能推断比例变化"],
  verify: "结论需区分事实变化与证据不足",
};

export const reconcileMatchSpec: MatchSpec = {
  taskKinds: ["data_reconciliation"],
  requiredGroups: [
    ["对账", "核对", "差异", "合计", "求和"],
    ["口径", "数据", "报表", "汇总", "去重"],
  ],
  supportingTerms: ["多币种", "分页", "去重", "合计"],
  excludedIntents: ["rewrite", "translate", "no_experience"],
  requiredCapabilities: ["read_data_evidence"],
};

export async function createDraft(env: TestEnv, options: {
  scope?: ExperienceScope;
  requestId?: string;
  methodKey?: string;
  family?: ExperienceFamily;
  body?: ExperienceBody;
  matchSpec?: MatchSpec;
} = {}) {
  return await env.lifecycle.createExperience(options.scope ?? scopeOf(), {
    requestId: options.requestId ?? "req_create_1",
    family: options.family ?? "incident_attribution",
    methodKey: options.methodKey ?? "compare.actual_deployments",
    body: options.body ?? sampleBody,
    matchSpec: options.matchSpec ?? incidentMatchSpec,
    author: admin,
  });
}

export function buildVersion(input: {
  experienceId: string;
  versionId: string;
  parentVersionId?: string | null;
  body?: ExperienceBody;
  matchSpec?: MatchSpec;
  evidenceRefs?: ExperienceVersion["evidenceRefs"];
  dependencyRefs?: ExperienceVersion["dependencyRefs"];
  expiresAt?: number | null;
  author?: ExperienceAuthor;
  createdAt?: number;
}): ExperienceVersion {
  const base = {
    versionId: input.versionId,
    experienceId: input.experienceId,
    parentVersionId: input.parentVersionId ?? null,
    schemaVersion: 1 as const,
    body: input.body ?? sampleBody,
    matchSpec: input.matchSpec ?? incidentMatchSpec,
    evidenceRefs: input.evidenceRefs ?? [],
    dependencyRefs: input.dependencyRefs ?? [],
    expiresAt: input.expiresAt ?? null,
    author: input.author ?? admin,
    createdAt: input.createdAt ?? T0,
  };
  return { ...base, digest: computeVersionDigest(base) };
}

// ---------------------------------------------------------------------------
// Evidence fakes
// ---------------------------------------------------------------------------

export interface FakeEvidenceEntry {
  status?: EvidenceReadResult["status"];
  source?: ProjectedEvidenceSource | null;
  reasonCode?: string | null;
  /** When set, read() returns a promise that rejects. */
  throwError?: boolean;
  /** When set, read() never resolves (timeout test). */
  hang?: boolean;
}

export interface FakeEvidence {
  provider: EvidenceProvider & { resourceKey?: (ref: { kind: string; id: string }) => string | null };
  entries: Map<string, FakeEvidenceEntry>;
  calls: Array<{ kind: string; id: string; revision?: string; scope: EvidenceScopeRef }>;
}

export function fakeEvidence(initial: Record<string, FakeEvidenceEntry> = {}): FakeEvidence {
  const entries = new Map<string, FakeEvidenceEntry>(Object.entries(initial));
  const calls: FakeEvidence["calls"] = [];
  const provider: FakeEvidence["provider"] = {
    async read(sourceRef, scope) {
      calls.push({ kind: sourceRef.kind, id: sourceRef.id, revision: sourceRef.revision, scope });
      const entry = entries.get(`${sourceRef.kind}:${sourceRef.id}`);
      if (!entry) return { status: "unavailable", source: null, reasonCode: "not_found" };
      if (entry.hang) return await new Promise<EvidenceReadResult>(() => undefined);
      if (entry.throwError) throw new Error("evidence read failed");
      return { status: entry.status ?? "unavailable", source: entry.source ?? null, reasonCode: entry.reasonCode ?? null };
    },
    resourceKey(ref) {
      const entry = entries.get(`${ref.kind}:${ref.id}`);
      const gen = entry?.source?.dependencySnapshot.resourceGeneration;
      void gen;
      return (entry?.source as (ProjectedEvidenceSource & { resourceKey?: string }) | undefined)?.resourceKey ?? null;
    },
  };
  return { provider, entries, calls };
}

export function makeProjectedSource(overrides: Partial<ProjectedEvidenceSource> & { id?: string } = {}): ProjectedEvidenceSource {
  const id = overrides.id ?? "rel_1";
  return {
    kind: "release",
    id,
    revision: "rev_2",
    scopeRef: "ops:gen_test_1",
    eventFamilyId: eventFamilyIdFor("release", id),
    verifiedAt: T0,
    grantRef: "grant_1",
    behaviorChanges: [
      { path: "systemPrompt", changeKind: "changed", checkCategories: ["target_behavior"], summary: "changed behavior: systemPrompt" },
    ],
    comparableRetest: { revision: "run_after", comparable: true, criticalRegression: false, improvement: "improved" },
    authorization: { grantRef: "grant_1", validUntil: null },
    dependencySnapshot: { resourceGeneration: "rev_2", resourceDigest: "digest_abc" },
    ...overrides,
  };
}

export function makeSnapshot(overrides: Partial<ReleaseEvidenceSnapshot> = {}): ReleaseEvidenceSnapshot {
  return {
    releaseId: "rel_1",
    action: "promote",
    status: "committed",
    workspaceId: "ws_test",
    scenarioId: "ops",
    affectedScenarios: [],
    resourceKey: "scenario_prompt:ws_test:ops:system",
    afterRevisionId: "rev_2",
    beforeRevisionId: "rev_1",
    revertsReleaseId: null,
    afterDigest: "digest_abc",
    committedAt: T0,
    createdAt: T0,
    isHead: true,
    rolledBackByReleaseId: null,
    changes: [{ path: "systemPrompt", beforePresent: true, afterPresent: true }],
    checkCategories: ["target_behavior"],
    evaluation: { evalRunId: "run_eval", suiteId: "suite_1", runStatus: "completed", passed: true, kind: "full", proposalStatus: "promoted" },
    retest: {
      postCheckId: "rpc_1",
      status: "completed",
      comparison: "promotion_baseline",
      runId: "run_after",
      baselineRunId: "run_before",
      runStatus: "completed",
      outcome: "improved",
      criticalRegression: false,
    },
    authorization: { grantRef: "grant_1", validUntil: null, authorized: true },
    ...overrides,
  };
}

export function memoryReader(snapshots: Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">): ReleaseEvidenceReader {
  return {
    readRelease(releaseId: string) {
      const value = snapshots.get(releaseId);
      if (value === undefined) return null;
      if (value === "throw") throw new Error("reader unavailable");
      if (value === "hang") return new Promise<never>(() => undefined);
      return value;
    },
  };
}

export function makeProvider(snapshots: Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">, now: () => number, timeoutMs = 50) {
  return createEvidenceProvider(memoryReader(snapshots), { now, timeoutMs });
}

export function scopeRef(scope: ExperienceScope = scopeOf()): string {
  return scopeRefFor({
    workspaceId: scope.workspaceId,
    scenarioId: scope.scenarioId,
    scenarioGeneration: scope.scenarioGeneration,
    channel: "web",
  });
}

export function makeEvidenceRef(overrides: Partial<ExperienceVersion["evidenceRefs"][number]> & { id: string }) {
  return {
    kind: "release" as const,
    revision: "rev_1",
    role: "origin" as const,
    eventFamilyId: `evt_release_${overrides.id}`,
    scopeRef: "ops:gen_test_1",
    verifiedAt: T0,
    grantRef: null,
    ...overrides,
  };
}

export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
