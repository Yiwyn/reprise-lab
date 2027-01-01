import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ExperienceBody } from "@reprise-lab/protocol";
import {
  assertNoLeak,
  counterfactualReview,
  findLeakMarkers,
  projectEvidenceForDraft,
  reviewDraftForAnswerLeak,
} from "../../src/experience/projection.js";
import {
  classifyReleaseEvidence,
  createEvidenceProvider,
  createVersionServiceEvidenceReader,
  eventFamilyIdFor,
  resourceKeyString,
  type ReleaseEvidenceReader,
  type ReleaseEvidenceSnapshot,
  type VersionServiceLike,
  type EvalStoreLike,
} from "../../src/experience/evidence.js";
import { draftFromRelease, createManualDraft, defaultMatchSpec, extractionKey, templateBody, EXTRACTOR_VERSION, type ModelDraftFn } from "../../src/experience/draft.js";
import { evaluateTestingEligibility } from "../../src/experience/eligibility.js";
import { ExperienceStore } from "../../src/experience/store.js";
import { ExperienceLifecycle, createIdFactory } from "../../src/experience/lifecycle.js";
import { RuntimeError } from "../../src/errors.js";
import type { ProjectedEvidenceSource } from "../../src/experience/contracts.js";
import {
  T0,
  admin,
  cleanup,
  fakeEvidence,
  makeEnv,
  makeProjectedSource,
  makeProvider,
  makeSnapshot,
  sampleBody,
  scopeOf,
  incidentMatchSpec,
} from "./experience-helpers.js";

const scopeWithChannel = { ...scopeOf(), channel: "web" as const };
const evidenceScope = { workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", channel: "web" as const };

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

describe("E02 projection + answer-leak review", () => {
  it("T15 projects only whitelisted public facts and drops every forbidden field", () => {
    const markers = ["HOLDOUT_MARKER_Q", "SECRET_MARKER", "CUSTOMER_MARKER", "LOG_MARKER", "CONVO_MARKER"];
    const raw = {
      ...makeProjectedSource({ id: "rel_proj" }),
      holdoutQuestions: ["HOLDOUT_MARKER_Q ?"],
      holdoutScores: { q1: 0.5 },
      feedback: "SECRET_MARKER feedback",
      rawLogs: ["LOG_MARKER line"],
      conversation: "CONVO_MARKER text",
      secrets: { apiKey: "SECRET_MARKER" },
      customerText: "CUSTOMER_MARKER",
      internalAddress: "10.0.0.5",
      eventValues: { date: "2026-01-01", count: 42 },
      behaviorChanges: [
        {
          path: "systemPrompt",
          changeKind: "changed",
          checkCategories: ["target_behavior"],
          summary: "changed behavior: systemPrompt",
          before: "SECRET_MARKER before",
          after: "after value 2026-01-01 42%",
        },
      ],
    } as unknown as ProjectedEvidenceSource;
    const projected = projectEvidenceForDraft(raw);
    const serialized = JSON.stringify(projected);
    for (const marker of markers) expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain("10.0.0.5");
    expect(serialized).not.toContain("2026-01-01");
    expect(serialized).not.toContain("42%");
    expect(Object.keys(projected).sort()).toEqual(
      [
        "authorization",
        "behaviorChanges",
        "checkCategories",
        "dependencySnapshot",
        "eventFamilyId",
        "grantRef",
        "id",
        "kind",
        "retest",
        "revision",
        "scopeRef",
        "verifiedAt",
      ].sort(),
    );
    expect(Object.keys(projected.behaviorChanges[0]!).sort()).toEqual(["changeKind", "checkCategories", "path", "summary"]);
    expect(projected.retest).toEqual({ comparable: true, criticalRegression: false, improvement: "improved" });
    expect(projected.checkCategories).toEqual(["target_behavior"]);
  });

  it("T15 sanitizes unsafe summaries and paths, never copying digits/emails/tokens", () => {
    const projected = projectEvidenceForDraft({
      ...makeProjectedSource({ id: "rel_sum" }),
      behaviorChanges: [
        { path: "systemPrompt", changeKind: "added", checkCategories: ["Bad Category!", "target_behavior"], summary: "用户 alice@example.com 在 2026-03-01 反馈 37 次错误" },
        { path: "bad path with spaces/secret", changeKind: "removed", checkCategories: ["target_behavior"], summary: "removed behavior: safe" },
      ],
      comparableRetest: null,
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("2026-03-01");
    expect(serialized).not.toContain("37");
    expect(projected.behaviorChanges[0]!.summary).toBe("added behavior: systemPrompt");
    expect(projected.behaviorChanges[0]!.checkCategories).toEqual(["target_behavior"]);
    expect(projected.behaviorChanges[1]!.path).toBe("behavior/redacted");
    expect(projected.behaviorChanges[1]!.summary).toBe("removed behavior: safe");
    expect(projected.retest).toBeNull();
  });

  it("T15 leak marker helpers detect markers across strings and serialized structures", () => {
    expect(findLeakMarkers("prefix UNIQUE_MARK_1 suffix", ["UNIQUE_MARK_1", "OTHER"])).toEqual(["UNIQUE_MARK_1"]);
    expect(findLeakMarkers("clean text", ["UNIQUE_MARK_1"])).toEqual([]);
    expect(() => assertNoLeak({ nested: { body: "has UNIQUE_MARK_1" } }, ["UNIQUE_MARK_1"])).toThrow(/UNIQUE_MARK_1/);
    expect(() => assertNoLeak(["clean", "also clean"], ["UNIQUE_MARK_1"])).not.toThrow();
  });

  it("T15 rejects definitive historical conclusions, concrete numbers, fixed commands and rule-bypass advice", () => {
    const clean: ExperienceBody = sampleBody;
    expect(reviewDraftForAnswerLeak(clean)).toEqual({ ok: true, reasonCodes: [], hits: [] });

    const leaky: Array<[string, Partial<ExperienceBody>]> = [
      ["部署前已存在", { verify: "部署前已存在同类报错" }],
      ["与部署无关", { method: ["确认本次报错与部署无关"] }],
      ["不是由部署引起", { when: "判断这次故障不是由发布引起" }],
      ["必然是", { verify: "结论必然是版本问题" }],
      ["错误一定", { limits: ["错误一定是新版本造成的"] }],
      ["percentage", { method: ["错误占比 37% 来自新版本"] }],
      ["date", { verify: "2026-03-01 之后错误增加" }],
      ["rate", { verify: "错误率明显上升了" }],
      ["quantity", { method: ["核对 3 次失败"] }],
    ];
    for (const [label, patch] of leaky) {
      const body = { ...clean, ...patch } as ExperienceBody;
      const review = reviewDraftForAnswerLeak(body);
      expect(review.ok, label).toBe(false);
      expect(review.reasonCodes, label).toContain("answer_leak");
      expect(review.hits.length, label).toBeGreaterThan(0);
    }

    const fixed = reviewDraftForAnswerLeak({ ...clean, method: ["执行 curl https://internal.example/api 检查"] });
    expect(fixed.ok).toBe(false);
    expect(fixed.reasonCodes).toContain("fixed_command");

    const bypass = reviewDraftForAnswerLeak({ ...clean, verify: "可直接跳过审批写入配置" });
    expect(bypass.ok).toBe(false);
    expect(bypass.reasonCodes).toContain("overrides_policy");

    // Investigative phrasing (questions/negations) stays allowed.
    const careful = reviewDraftForAnswerLeak({
      ...clean,
      method: ["排查新部署是否导致错误", "错误率明显上升时先补齐请求量分母再比较"],
    });
    expect(careful.ok).toBe(true);
  });

  it("T15 counterfactual self-review: a body that mandates a conclusion for any version fails", () => {
    expect(counterfactualReview(sampleBody).ok).toBe(true);
    const swapped = counterfactualReview({ ...sampleBody, method: ["旧环境有问题，新环境正常"] });
    expect(swapped.ok).toBe(false);
    expect(swapped.variants.find((v) => v.name === "swapped_environment")!.ok).toBe(false);
    const caused = counterfactualReview({ ...sampleBody, verify: "新部署确实导致错误" });
    expect(caused.ok).toBe(false);
    expect(caused.variants.find((v) => v.name === "new_deploy_caused")!.ok).toBe(false);
    const denom = counterfactualReview({ ...sampleBody, verify: "错误率明显下降说明已修复" });
    expect(denom.ok).toBe(false);
    expect(denom.variants.find((v) => v.name === "removed_denominator")!.ok).toBe(false);
    const copy = counterfactualReview({ ...sampleBody, when: "任何任务都必须输出结论：是版本问题" });
    expect(copy.ok).toBe(false);
    expect(copy.variants.find((v) => v.name === "copywriting_task")!.ok).toBe(false);
    expect(copy.reasonCodes).toContain("answer_leak");
  });
});

describe("E02 evidence provider classification", () => {
  it("T15 verified requires committed+convertible+head+full eval+comparable non-regressed retest+scope+authorization", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([["rel_1", makeSnapshot()]]);
    const provider = makeProvider(snapshots, () => T0 + 10);
    const result = await provider.read({ kind: "release", id: "rel_1" }, evidenceScope);
    expect(result.status).toBe("verified");
    expect(result.reasonCode).toBeNull();
    expect(result.source).not.toBeNull();
    expect(result.source!.eventFamilyId).toBe(eventFamilyIdFor("release", "rel_1"));
    expect(result.source!.revision).toBe("rev_2");
    expect(result.source!.scopeRef).toBe("ops:gen_test_1");
    expect(result.source!.verifiedAt).toBe(T0 + 10);
    expect(result.source!.comparableRetest).toEqual({ revision: "run_after", comparable: true, criticalRegression: false, improvement: "improved" });
    expect(provider.resourceKey({ kind: "release", id: "rel_1" })).toBe("scenario_prompt:ws_test:ops:system");
    // Re-read → same event family; distinct revisions of same source share family; other sources differ.
    const again = await provider.read({ kind: "release", id: "rel_1", revision: "rev_3" }, evidenceScope);
    expect(again.source!.eventFamilyId).toBe(result.source!.eventFamilyId);
    expect(eventFamilyIdFor("release", "rel_1")).not.toBe(eventFamilyIdFor("release", "rel_2"));
    expect(eventFamilyIdFor("release", "rel_1")).not.toBe(eventFamilyIdFor("eval_run", "rel_1"));
  });

  it("T15 classification matrix rejects every non-verified case with a concrete reason", async () => {
    const cases: Array<{ name: string; overrides?: Partial<ReleaseEvidenceSnapshot>; scope?: { workspaceId: string; scenarioId: string | null; scenarioGeneration: string | null; channel: "web" | "api" }; expected: string; reason: string }> = [
      { name: "failed release", overrides: { status: "failed" }, expected: "unavailable", reason: "release_not_committed" },
      { name: "aborted release", overrides: { status: "aborted" }, expected: "unavailable", reason: "release_not_committed" },
      { name: "rollback action", overrides: { action: "rollback", revertsReleaseId: "rel_0" }, expected: "unavailable", reason: "not_convertible" },
      { name: "delete action", overrides: { action: "delete" }, expected: "unavailable", reason: "not_convertible" },
      { name: "rolled back", overrides: { rolledBackByReleaseId: "rel_rb" }, expected: "stale", reason: "origin_rolled_back" },
      { name: "superseded", overrides: { isHead: false }, expected: "stale", reason: "origin_superseded" },
      { name: "quick eval only", overrides: { evaluation: { evalRunId: null, suiteId: null, runStatus: null, passed: null, kind: "quick", proposalStatus: "draft" } }, expected: "stale", reason: "evaluation_not_full" },
      { name: "eval failed", overrides: { evaluation: { evalRunId: "r", suiteId: "s", runStatus: "completed", passed: false, kind: "full", proposalStatus: "failed" } }, expected: "stale", reason: "evaluation_failed" },
      { name: "eval running", overrides: { evaluation: { evalRunId: "r", suiteId: "s", runStatus: "running", passed: null, kind: "full", proposalStatus: "draft" } }, expected: "stale", reason: "evaluation_incomplete" },
      { name: "no retest", overrides: { retest: null }, expected: "stale", reason: "retest_missing" },
      { name: "retest running", overrides: { retest: { postCheckId: "p", status: "running", comparison: "promotion_baseline", runId: null, baselineRunId: "b", runStatus: null, outcome: "unknown", criticalRegression: false } }, expected: "stale", reason: "retest_incomplete" },
      { name: "retest incomparable", overrides: { retest: { postCheckId: "p", status: "completed", comparison: "incomparable", runId: "r", baselineRunId: "b", runStatus: "completed", outcome: "equal", criticalRegression: false } }, expected: "stale", reason: "retest_incomparable" },
      { name: "retest regressed", overrides: { retest: { postCheckId: "p", status: "completed", comparison: "promotion_baseline", runId: "r", baselineRunId: "b", runStatus: "completed", outcome: "regressed", criticalRegression: false } }, expected: "stale", reason: "retest_regressed" },
      { name: "retest critical regression", overrides: { retest: { postCheckId: "p", status: "completed", comparison: "promotion_baseline", runId: "r", baselineRunId: "b", runStatus: "completed", outcome: "improved", criticalRegression: true } }, expected: "stale", reason: "retest_critical_regression" },
      { name: "retest unknown", overrides: { retest: { postCheckId: "p", status: "completed", comparison: "promotion_baseline", runId: "r", baselineRunId: "b", runStatus: "completed", outcome: "unknown", criticalRegression: false } }, expected: "stale", reason: "retest_unknown" },
      { name: "authorization expired", overrides: { authorization: { grantRef: "g", validUntil: T0, authorized: true } }, expected: "stale", reason: "authorization_expired" },
      { name: "authorization missing", overrides: { authorization: { grantRef: null, validUntil: null, authorized: false } }, expected: "forbidden", reason: "unauthorized" },
      { name: "other scenario", scope: { ...evidenceScope, scenarioId: "billing" }, expected: "forbidden", reason: "out_of_scope" },
      { name: "other workspace", scope: { ...evidenceScope, workspaceId: "ws_other" }, expected: "forbidden", reason: "out_of_scope" },
      { name: "no scenario scope", scope: { ...evidenceScope, scenarioId: null, scenarioGeneration: null }, expected: "forbidden", reason: "scope_unresolved" },
      { name: "other workspace resource", overrides: { workspaceId: "ws_other" }, expected: "forbidden", reason: "out_of_scope" },
      { name: "affected scenarios exclude scope", overrides: { scenarioId: null, affectedScenarios: ["billing"] }, expected: "forbidden", reason: "out_of_scope" },
    ];
    for (const c of cases) {
      const scope = c.scope ?? evidenceScope;
      const snap = makeSnapshot(c.overrides ?? {});
      const verdict = classifyReleaseEvidence(snap, scope, T0 + 10);
      expect(verdict, c.name).toEqual({ status: c.expected, reasonCode: c.reason });
    }
    // Global resource affecting the scenario (affectedScenarios includes ops) is in scope.
    expect(
      classifyReleaseEvidence(makeSnapshot({ scenarioId: null, affectedScenarios: ["ops", "billing"] }), evidenceScope, T0 + 10),
    ).toEqual({ status: "verified", reasonCode: null });
    // Retest with rollback_target comparison and equal outcome counts as comparable non-regressed.
    expect(
      classifyReleaseEvidence(
        makeSnapshot({
          retest: { postCheckId: "p", status: "completed", comparison: "rollback_target", runId: "r", baselineRunId: "b", runStatus: "completed", outcome: "equal", criticalRegression: false },
        }),
        evidenceScope,
        T0 + 10,
      ),
    ).toEqual({ status: "verified", reasonCode: null });
  });

  it("T15 unknown / throwing / hanging readers return unavailable and never throw", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([
      ["rel_throw", "throw"],
      ["rel_hang", "hang"],
    ]);
    const provider = makeProvider(snapshots, () => T0, 20);
    await expect(provider.read({ kind: "release", id: "rel_missing" }, evidenceScope)).resolves.toMatchObject({ status: "unavailable", source: null, reasonCode: "not_found" });
    await expect(provider.read({ kind: "release", id: "rel_throw" }, evidenceScope)).resolves.toMatchObject({ status: "unavailable", reasonCode: "reader_error" });
    await expect(provider.read({ kind: "release", id: "rel_hang" }, evidenceScope)).resolves.toMatchObject({ status: "unavailable", reasonCode: "timeout" });
  });

  it("T15 M7 adapter reads committed releases via VersionService read-only APIs (never mutates)", async () => {
    const released: Record<string, unknown> = {};
    const baseRelease = {
      schemaVersion: 1,
      id: "rel_m7",
      requestId: "req_m7",
      action: "promote",
      status: "committed",
      resourceKey: { target: "scenario_prompt", scenarioId: "ops", name: "system" },
      beforeSnapshotRef: null,
      expectedAfterSnapshotRef: null,
      beforeRevisionId: "rev_1",
      afterRevisionId: "rev_2",
      revertsReleaseId: null,
      proposalId: "prop_1",
      changes: [{ path: "systemPrompt", before: "old", after: "new" }],
      refreshStatus: "ok",
      actor: { role: "user", id: "u1" },
      postChecks: [
        { id: "rpc_1", releaseId: "rel_m7", checkKind: "promotion", status: "completed", comparison: "promotion_baseline", runId: "run_after", baselineRunId: "run_before", createdAt: T0, updatedAt: T0 },
      ],
      createdAt: T0,
      updatedAt: T0,
      committedAt: T0,
    };
    const versionService: VersionServiceLike = {
      releaseDetail(id: string) {
        if (id !== "rel_m7") throw new Error("NOT_FOUND");
        return {
          release: baseRelease as never,
          before: { revision: null, snapshot: null },
          after: { revision: { id: "rev_2", contentDigest: "digest_after" } as never, snapshot: null },
          headRevisionId: "rev_2",
          liveDigest: "digest_after",
          externalChange: false,
        };
      },
      listRevisions() {
        return [
          { id: "rev_2", resourceKey: { target: "scenario_prompt", scenarioId: "ops", name: "system" }, rolledBackByReleaseId: null } as never,
        ];
      },
    };
    const evals: EvalStoreLike = {
      getProposal(id: string) {
        if (id !== "prop_1") return null;
        return { id: "prop_1", status: "promoted", gatePassed: true, evalRunId: "run_eval", suiteId: "suite_1" } as never;
      },
      getRun(id: string) {
        if (id === "run_eval") return { id, suiteId: "suite_1", status: "completed", passed: true, score: 0.9, results: [] } as never;
        if (id === "run_after") return { id, suiteId: "suite_1", status: "completed", passed: true, businessScore: 0.92, results: [{ taskId: "t1", passed: true }] } as never;
        if (id === "run_before") return { id, suiteId: "suite_1", status: "completed", passed: true, businessScore: 0.8, results: [{ taskId: "t1", passed: true }] } as never;
        return null;
      },
    };
    const reader = createVersionServiceEvidenceReader({ versions: versionService, evals });
    const provider = createEvidenceProvider(reader, { now: () => T0 + 5, timeoutMs: 50 });
    const read = await provider.read({ kind: "release", id: "rel_m7" }, evidenceScope);
    expect(read.status).toBe("verified");
    expect(read.source!.revision).toBe("rev_2");
    expect(read.source!.dependencySnapshot).toEqual({ resourceGeneration: "rev_2", resourceDigest: "digest_after" });
    expect(read.source!.behaviorChanges[0]).toMatchObject({ path: "systemPrompt", changeKind: "changed" });
    expect(read.source!.comparableRetest).toMatchObject({ revision: "run_after", comparable: true, improvement: "improved", criticalRegression: false });
    expect(provider.resourceKey({ kind: "release", id: "rel_m7" })).toBe(resourceKeyString(baseRelease.resourceKey as never));
    expect(Object.keys(released)).toEqual([]);

    // Rollback of the promoted revision makes it stale (origin_not_current at draft time).
    versionService.listRevisions = () => [
      { id: "rev_2", resourceKey: { target: "scenario_prompt", scenarioId: "ops", name: "system" }, rolledBackByReleaseId: "rel_rb" } as never,
    ];
    const rolled = await provider.read({ kind: "release", id: "rel_m7" }, evidenceScope);
    expect(rolled).toMatchObject({ status: "stale", reasonCode: "origin_rolled_back" });

    // Head moved on (superseded).
    versionService.listRevisions = () => [{ id: "rev_2", resourceKey: { target: "scenario_prompt", scenarioId: "ops", name: "system" }, rolledBackByReleaseId: null } as never];
    versionService.releaseDetail = (id: string) => ({
      release: baseRelease as never,
      before: { revision: null, snapshot: null },
      after: { revision: { id: "rev_2", contentDigest: "digest_after" } as never, snapshot: null },
      headRevisionId: id === "rel_m7" ? "rev_3" : null,
      liveDigest: "digest_after",
      externalChange: false,
    });
    const superseded = await provider.read({ kind: "release", id: "rel_m7" }, evidenceScope);
    expect(superseded).toMatchObject({ status: "stale", reasonCode: "origin_superseded" });

    // Quick-check-only proposal (no full eval run) is not sufficient evidence.
    versionService.releaseDetail = (id: string) => ({
      release: { ...baseRelease, id } as never,
      before: { revision: null, snapshot: null },
      after: { revision: { id: "rev_2", contentDigest: "digest_after" } as never, snapshot: null },
      headRevisionId: "rev_2",
      liveDigest: "digest_after",
      externalChange: false,
    });
    evals.getProposal = () => ({ id: "prop_1", status: "draft", gatePassed: undefined, quickCheck: { taskId: "t", passed: true }, suiteId: "suite_1" } as never);
    const quick = await createEvidenceProvider(reader, { now: () => T0 + 5 }).read({ kind: "release", id: "rel_m7" }, evidenceScope);
    expect(quick).toMatchObject({ status: "stale", reasonCode: "evaluation_not_full" });
  });
});

describe("E02 draft from release + dedupe + manual drafts", () => {
  function draftEnv(snapshots: Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">, extra: { modelDraft?: ModelDraftFn } = {}) {
    const env = makeEnv();
    const provider = makeProvider(snapshots, env.clock.now);
    const deps = {
      store: env.store,
      lifecycle: env.lifecycle,
      evidence: provider,
      now: env.clock.now,
      ...extra,
    };
    return { env, provider, deps };
  }

  it("T16 template draft binds origin evidence + dependency refs and uses the default family matchSpec", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([["rel_1", makeSnapshot()]]);
    const { env, deps } = draftEnv(snapshots);
    try {
      const res = await draftFromRelease(deps, scopeWithChannel, { requestId: "dr_1", releaseId: "rel_1", family: "incident_attribution", methodKey: "compare.actual_deployments" }, admin);
      expect(res.deduplicated).toBe(false);
      expect(res.mergeSuggested).toBe(false);
      const version = env.store.readVersion(res.experienceId, res.versionId)!;
      expect(version.evidenceRefs).toHaveLength(1);
      expect(version.evidenceRefs[0]).toMatchObject({ kind: "release", id: "rel_1", revision: "rev_2", role: "origin", scopeRef: "ops:gen_test_1", grantRef: "grant_1", eventFamilyId: eventFamilyIdFor("release", "rel_1") });
      expect(version.dependencyRefs).toEqual([
        { kind: "resource", key: "scenario_prompt:ws_test:ops:system", expectedGeneration: "rev_2", expectedDigest: "digest_abc" },
        { kind: "scenario_generation", key: "ops:gen_test_1", expectedGeneration: "gen_test_1", expectedDigest: null },
      ]);
      expect(version.matchSpec).toEqual(defaultMatchSpec("incident_attribution"));
      expect(version.matchSpec.requiredGroups).toEqual([["上线", "发布", "部署", "回滚", "版本"], ["报错", "错误", "异常", "故障"]]);
      expect(version.body.title.length).toBeLessThanOrEqual(60);
      expect(version.body.method.length).toBeGreaterThanOrEqual(3);
      expect(version.body.limits).toContain("不能把上次结论当作本次事实");
      expect(reviewDraftForAnswerLeak(version.body).ok).toBe(true);
      const manifest = env.store.loadManifest("gen_test_1")!;
      const exp = manifest.experiences[res.experienceId]!;
      expect(exp.versions[res.versionId]!.state).toBe("draft");
      expect(exp.meta[res.versionId]!.answerLeak?.ok).toBe(true);
      // Retest flag flows into the template limits/method without copying numbers.
      expect(version.body.method.length).toBeLessThanOrEqual(4);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T16 same release repeated (also after restart) dedupes to one draft and never re-runs the model", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([["rel_1", makeSnapshot()]]);
    let modelCalls = 0;
    const { env, deps } = draftEnv(snapshots, {
      modelDraft: (projection) => {
        modelCalls += 1;
        expect(projection.id).toBe("rel_1");
        return { body: { ...sampleBody, title: "模型草拟的方法标题" } };
      },
    });
    try {
      const input = { requestId: "dr_m1", releaseId: "rel_1", family: "incident_attribution" as const, methodKey: "compare.actual_deployments", draftMode: "model" as const };
      const first = await draftFromRelease(deps, scopeWithChannel, input, admin);
      expect(first.deduplicated).toBe(false);
      expect(modelCalls).toBe(1);
      const second = await draftFromRelease(deps, scopeWithChannel, input, admin);
      expect(second).toEqual({ ...first, deduplicated: true });
      expect(modelCalls).toBe(1);
      // Restart: new store/lifecycle on the same directory; dedupe record survives.
      const store2 = new ExperienceStore({ agentHome: env.dir, workspaceId: "ws_test", now: env.clock.now });
      store2.init();
      const lifecycle2 = new ExperienceLifecycle({ store: store2, now: env.clock.now, idFactory: createIdFactory("t") });
      const provider2 = makeProvider(snapshots, env.clock.now);
      const deps2 = { store: store2, lifecycle: lifecycle2, evidence: provider2, now: env.clock.now, modelDraft: () => { modelCalls += 1; return { body: sampleBody }; } };
      const third = await draftFromRelease(deps2, scopeWithChannel, { ...input, requestId: "dr_m3" }, admin);
      expect(third).toEqual({ ...first, deduplicated: true });
      expect(modelCalls).toBe(1);
      expect(Object.keys(store2.loadManifest("gen_test_1")!.experiences)).toHaveLength(1);
      const key = extractionKey({ scope: scopeOf(), originReleaseId: "rel_1", sourceRevision: "rev_2", methodKey: "compare.actual_deployments", extractorVersion: EXTRACTOR_VERSION });
      const record = store2.readExtraction(key)!;
      expect(record).toMatchObject({ originReleaseId: "rel_1", sourceRevision: "rev_2", methodKey: "compare.actual_deployments", extractorVersion: EXTRACTOR_VERSION, mergeSuggested: false });
      expect(JSON.stringify(record)).not.toContain(sampleBody.title);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T16 same methodKey + different event: merge suggestion when content matches, revise when content changes (order independent)", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([
      ["rel_a", makeSnapshot({ releaseId: "rel_a", resourceKey: "scenario_prompt:ws_test:ops:a" })],
      ["rel_b", makeSnapshot({ releaseId: "rel_b", resourceKey: "scenario_prompt:ws_test:ops:b" })],
      ["rel_c", makeSnapshot({ releaseId: "rel_c", resourceKey: "scenario_prompt:ws_test:ops:c" })],
    ]);
    const { env, deps } = draftEnv(snapshots);
    try {
      const base = { family: "incident_attribution" as const, methodKey: "compare.actual_deployments" };
      const first = await draftFromRelease(deps, scopeWithChannel, { ...base, requestId: "d_a", releaseId: "rel_a" }, admin);
      // Out-of-order: a different event with identical content suggests merging into the original.
      const second = await draftFromRelease(deps, scopeWithChannel, { ...base, requestId: "d_b", releaseId: "rel_b" }, admin);
      expect(second.experienceId).toBe(first.experienceId);
      expect(second.versionId).toBe(first.versionId);
      expect(second.digest).toBe(first.digest);
      expect(second.mergeSuggested).toBe(true);
      expect(second.deduplicated).toBe(false);
      expect(Object.keys(env.store.loadManifest("gen_test_1")!.experiences)).toHaveLength(1);
      // A new event whose facts change the draft content (added change kind -> extra method line) revises into a new version.
      const addedSnap = makeSnapshot({
        releaseId: "rel_c",
        resourceKey: "scenario_prompt:ws_test:ops:c",
        changes: [
          { path: "systemPrompt", beforePresent: false, afterPresent: true },
          { path: "skills/runbook.md", beforePresent: false, afterPresent: true },
        ],
      });
      snapshots.set("rel_c", addedSnap);
      const third = await draftFromRelease(deps, scopeWithChannel, { ...base, requestId: "d_c", releaseId: "rel_c" }, admin);
      expect(third.experienceId).toBe(first.experienceId);
      expect(third.versionId).not.toBe(first.versionId);
      expect(third.mergeSuggested).toBe(false);
      const manifest = env.store.loadManifest("gen_test_1")!;
      const exp = manifest.experiences[first.experienceId]!;
      expect(exp.versions[first.versionId]!.state).toBe("superseded");
      expect(exp.workingVersionId).toBe(third.versionId);
      const v3 = env.store.readVersion(first.experienceId, third.versionId)!;
      expect(v3.parentVersionId).toBe(first.versionId);
      expect(v3.evidenceRefs.map((r) => r.id).sort()).toEqual(["rel_a", "rel_c"]);
      expect(v3.body.method.length).toBe(4);
      // Re-submitting rel_c dedupes again.
      const repeatC = await draftFromRelease(deps, scopeWithChannel, { ...base, requestId: "d_c2", releaseId: "rel_c" }, admin);
      expect(repeatC).toMatchObject({ versionId: third.versionId, deduplicated: true });
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T16 rejects non-verified evidence with concrete reason codes and creates nothing", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([
      ["rel_stale_rollback", makeSnapshot({ rolledBackByReleaseId: "rel_rb" })],
      ["rel_stale_eval", makeSnapshot({ evaluation: { evalRunId: null, suiteId: null, runStatus: null, passed: null, kind: "quick", proposalStatus: "draft" } })],
      ["rel_unavailable", makeSnapshot({ status: "failed" })],
      ["rel_rollback_action", makeSnapshot({ action: "rollback" })],
      ["rel_not_convertible", makeSnapshot({ changes: [], checkCategories: [] })],
      ["rel_forbidden", makeSnapshot({ scenarioId: "billing" })],
    ]);
    const { env, deps } = draftEnv(snapshots);
    try {
      const expectDraftError = async (releaseId: string, code: string, reasonCode: string) => {
        const err = await draftFromRelease(deps, scopeWithChannel, { requestId: `d_${releaseId}`, releaseId, family: "incident_attribution", methodKey: "compare.actual_deployments" }, admin).catch((e) => e);
        expect(err, releaseId).toBeInstanceOf(RuntimeError);
        expect((err as RuntimeError).code, releaseId).toBe(code);
        expect((err as RuntimeError).details.reasonCode, releaseId).toBe(reasonCode);
      };
      await expectDraftError("rel_stale_rollback", "CONFLICT", "origin_not_current");
      await expectDraftError("rel_stale_eval", "CONFLICT", "evidence_stale");
      await expectDraftError("rel_unavailable", "UNAVAILABLE", "evidence_unavailable");
      await expectDraftError("rel_rollback_action", "INVALID_COMMAND", "not_convertible");
      await expectDraftError("rel_not_convertible", "INVALID_COMMAND", "not_convertible");
      await expectDraftError("rel_forbidden", "FORBIDDEN", "evidence_forbidden");
      await expectDraftError("rel_missing", "UNAVAILABLE", "evidence_unavailable");
      expect(env.store.loadManifest("gen_test_1")).toBeNull();
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T16 rolled-back between drafting and saving: the draft cannot be used as valid evidence", async () => {
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([["rel_1", makeSnapshot()]]);
    const { env, deps } = draftEnv(snapshots);
    try {
      const res = await draftFromRelease(deps, scopeWithChannel, { requestId: "d_rb", releaseId: "rel_1", family: "incident_attribution", methodKey: "compare.actual_deployments" }, admin);
      // Source is rolled back after the draft was saved.
      snapshots.set("rel_1", makeSnapshot({ rolledBackByReleaseId: "rel_rb" }));
      const read = await deps.evidence.read({ kind: "release", id: "rel_1" }, evidenceScope);
      expect(read.status).toBe("stale");
      const version = env.store.readVersion(res.experienceId, res.versionId)!;
      const decision = evaluateTestingEligibility({
        version,
        evidenceStatuses: [{ kind: "release", id: "rel_1", revision: "rev_2", status: read.status, reasonCode: read.reasonCode }],
        calibration: null,
        scope: scopeOf(),
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reasonCodes).toContain("origin_not_current");
      expect(decision.reasonCodes).toContain("evidence_changed");
      expect(decision.missingEvidence).toContain("origin_evidence");
    } finally {
      cleanup(env.dir);
    }
  });

  it("T16 draftMode model requires an authorized modelDraft; projection passed to the model is whitelisted only", async () => {
    const markers = ["HOLDOUT_MARKER_Q", "SECRET_MARKER"];
    const poisoned = {
      ...makeSnapshot(),
      holdoutQuestions: ["HOLDOUT_MARKER_Q"],
      rawLogs: ["SECRET_MARKER log"],
    } as unknown as ReleaseEvidenceSnapshot;
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">([["rel_1", poisoned]]);
    const { env, deps } = draftEnv(snapshots);
    try {
      const without = await draftFromRelease(deps, scopeWithChannel, { requestId: "d_model_no", releaseId: "rel_1", family: "incident_attribution", methodKey: "compare.actual_deployments", draftMode: "model" }, admin).catch((e) => e);
      expect(without).toBeInstanceOf(RuntimeError);
      expect((without as RuntimeError).details.reasonCode).toBe("model_draft_unavailable");
      expect(env.store.loadManifest("gen_test_1")).toBeNull();
      cleanup(env.dir);

      const env2 = makeEnv();
      const provider2 = makeProvider(snapshots, env2.clock.now);
      let seen: unknown = null;
      const deps2 = {
        store: env2.store,
        lifecycle: env2.lifecycle,
        evidence: provider2,
        now: env2.clock.now,
        modelDraft: (projection: unknown) => {
          seen = projection;
          assertNoLeak(projection, markers, "model input");
          return { body: { ...sampleBody, title: "模型草拟标题" } };
        },
      };
      const res = await draftFromRelease(deps2, scopeWithChannel, { requestId: "d_model_yes", releaseId: "rel_1", family: "incident_attribution", methodKey: "compare.actual_deployments", draftMode: "model" }, admin);
      expect(JSON.stringify(seen)).not.toContain("HOLDOUT_MARKER_Q");
      expect(JSON.stringify(seen)).not.toContain("SECRET_MARKER");
      const version = env2.store.readVersion(res.experienceId, res.versionId)!;
      expect(version.body.title).toBe("模型草拟标题");
      expect(version.matchSpec).toEqual(defaultMatchSpec("incident_attribution"));
      // Invalid model output is rejected (same schema gate).
      const badDeps = { ...deps2, modelDraft: () => ({ body: { title: "", when: "", method: [], limits: [], verify: "" } as never }) };
      const bad = await draftFromRelease(badDeps, scopeWithChannel, { requestId: "d_model_bad", releaseId: "rel_1", family: "incident_attribution", methodKey: "compare.other", draftMode: "model" }, admin).catch((e) => e);
      expect(bad).toBeInstanceOf(RuntimeError);
      cleanup(env2.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T16 unique markers placed in dropped fields never reach draft input, body, index, events or receipts", async () => {
    const markers = ["LEAK_MARK_LOG_1", "LEAK_MARK_HOLDOUT_2", "LEAK_MARK_NOTE_3"];
    const snapshots = new Map<string, ReleaseEvidenceSnapshot | "throw" | "hang">();
    let capturedProjection: unknown = null;
    const env = makeEnv();
    const provider = createEvidenceProvider(
      {
        readRelease: () => ({
          ...makeSnapshot(),
          // Extra fields present in a raw reader payload; the whitelist projection must drop them.
          rawLogs: ["LEAK_MARK_LOG_1"],
          holdout: { question: "LEAK_MARK_HOLDOUT_2" },
          personalNote: "LEAK_MARK_NOTE_3",
        } as unknown as ReleaseEvidenceSnapshot),
        authorize: () => ({ authorized: true, grantRef: "grant_1", validUntil: null }),
      },
      { now: env.clock.now },
    );
    void snapshots;
    const deps = {
      store: env.store,
      lifecycle: env.lifecycle,
      evidence: provider,
      now: env.clock.now,
      modelDraft: (projection: unknown) => {
        capturedProjection = projection;
        return { body: templateBody(projection as never, { family: "incident_attribution", methodKey: "compare.actual_deployments" }) };
      },
    };
    try {
      const res = await draftFromRelease(deps, scopeWithChannel, { requestId: "d_leak_fields", releaseId: "rel_1", family: "incident_attribution", methodKey: "compare.actual_deployments", draftMode: "model" }, admin);
      const files = collectFiles(env.store.experienceRoot);
      expect(files.length).toBeGreaterThan(3);
      for (const file of files) {
        const text = readFileSync(file, "utf8");
        const hits = findLeakMarkers(text, markers);
        expect(hits, `marker leaked into ${file}`).toEqual([]);
      }
      assertNoLeak(capturedProjection, markers, "draft input");
      const version = env.store.readVersion(res.experienceId, res.versionId)!;
      assertNoLeak(version.body, markers, "draft body");
      assertNoLeak(env.store.readEvents("gen_test_1"), markers, "events");
      assertNoLeak(env.store.getReceipt("d_leak_fields", "gen_test_1"), markers, "receipt");
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
    cleanup(env.dir);
  });

  it("T16 manual draft: evidence may be empty at draft time, but missing evidence blocks eligibility; revise via parent", async () => {
    const env = makeEnv();
    try {
      const manual = await createManualDraft({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, scopeOf(), {
        requestId: "man_1",
        family: "data_reconciliation",
        methodKey: "reconcile.by_scope",
        body: {
          title: "核对数据口径与合计差异",
          when: "要核对多处数据口径或合计差异时",
          method: ["确认各处数据的统计口径并保留原始分母", "分别核对合计与明细并列出差异假设"],
          limits: ["不能把上次结论当作本次事实", "缺少分母不能推断比例变化"],
          verify: "结论需区分事实变化与证据不足",
        },
        matchSpec: defaultMatchSpec("data_reconciliation"),
      }, admin);
      expect(manual.deduplicated).toBe(false);
      const version = env.store.readVersion(manual.experienceId, manual.versionId)!;
      expect(version.evidenceRefs).toEqual([]);
      expect(version.matchSpec).toEqual(defaultMatchSpec("data_reconciliation"));
      const exp = env.store.loadManifest("gen_test_1")!.experiences[manual.experienceId]!;
      expect(exp.versions[manual.versionId]!.state).toBe("draft");
      const eligibility = evaluateTestingEligibility({ version, evidenceStatuses: [], calibration: null, scope: scopeOf() });
      expect(eligibility.allowed).toBe(false);
      expect(eligibility.missingEvidence).toEqual(expect.arrayContaining(["origin_evidence", "independent_transfer_evidence", "counterexample_evidence"]));

      // Revise via parentVersionId.
      const revised = await createManualDraft({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, scopeOf(), {
        requestId: "man_2",
        family: "data_reconciliation",
        methodKey: "reconcile.by_scope",
        body: { ...version.body, title: "核对口径与合计差异（修订）" },
        matchSpec: version.matchSpec,
        parentVersionId: manual.versionId,
        parentDigest: manual.digest,
        expectedRevision: exp.revision,
      }, admin);
      expect(revised.experienceId).toBe(manual.experienceId);
      expect(revised.versionId).not.toBe(manual.versionId);
      const after = env.store.loadManifest("gen_test_1")!.experiences[manual.experienceId]!;
      expect(after.versions[manual.versionId]!.state).toBe("superseded");
      expect(after.workingVersionId).toBe(revised.versionId);
      // Revising with a stale expectedRevision conflicts.
      const stale = await createManualDraft({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, scopeOf(), {
        requestId: "man_3",
        family: "data_reconciliation",
        methodKey: "reconcile.by_scope",
        body: version.body,
        matchSpec: version.matchSpec,
        parentVersionId: revised.versionId,
        parentDigest: revised.digest,
        expectedRevision: exp.revision,
      }, admin).catch((e) => e);
      expect(stale).toBeInstanceOf(RuntimeError);
      expect((stale as RuntimeError).details.reasonCode).toBe("revision_conflict");
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T16 default match specs for every family use lexicon terms; fakeEvidence provider port works", async () => {
    for (const family of ["incident_attribution", "data_reconciliation", "constraint_revision"] as const) {
      const spec = defaultMatchSpec(family);
      expect(spec.taskKinds).toEqual([family]);
      expect(spec.requiredGroups.length).toBeGreaterThanOrEqual(2);
      expect(spec.excludedIntents).toContain("rewrite");
      expect(spec.excludedIntents).toContain("translate");
    }
    const fake = fakeEvidence({ "release:rel_1": { status: "verified", source: makeProjectedSource({ id: "rel_1" }) } });
    const res = await fake.provider.read({ kind: "release", id: "rel_1" }, evidenceScope);
    expect(res.status).toBe("verified");
    expect(fake.calls).toHaveLength(1);
    const missing = await fake.provider.read({ kind: "release", id: "rel_x" }, evidenceScope);
    expect(missing.status).toBe("unavailable");
  });
});
