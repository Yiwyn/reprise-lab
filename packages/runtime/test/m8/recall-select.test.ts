import { describe, expect, it } from "vitest";
import type { ExperienceBody, MatchSpec } from "@reprise-lab/protocol";
import {
  M8_RANK_VERSION,
  M8_RULE_VERSION,
  type ExperienceCandidate,
  type RecallInput,
  type RecallPolicySnapshot,
} from "../../src/experience/contracts.js";
import { classifyQuery } from "../../src/experience/features.js";
import { LOWER_RANK_REASON, selectExperiences } from "../../src/experience/match.js";
import {
  M8_SCORE_OBJECT_MATCH,
  M8_SCORE_REQUIRED_GROUPS,
  M8_SCORE_SUPPORTING_CAP,
  M8_SCORE_SUPPORTING_PER_CONCEPT,
  M8_SCORE_TASK_KIND,
  M8_SCORE_THRESHOLD,
  scoreCandidate,
} from "../../src/experience/rank.js";

const DIGEST = "a".repeat(64);

const BODY: ExperienceBody = {
  title: "区分错误首次出现和错误率上升",
  when: "要判断某环境中的错误是否与发布有关",
  method: ["核对环境、时区和实际部署版本", "在可比时间窗比较变更前后的错误和请求量"],
  limits: ["缺请求量不能推断错误率变化", "先前存在不能排除后续加剧"],
  verify: "结论要区分首次出现、频率变化和证据不足",
};

const MATCH_SPEC: MatchSpec = {
  taskKinds: ["incident_attribution"],
  requiredGroups: [
    ["上线", "发布", "部署"],
    ["报错", "错误", "异常"],
  ],
  supportingTerms: ["时间窗", "回退", "版本"],
  excludedIntents: ["rewrite", "translate", "no_attribution"],
  requiredCapabilities: ["read_incident_evidence"],
};

function makeCandidate(overrides: Partial<ExperienceCandidate> = {}): ExperienceCandidate {
  return {
    experienceId: "exp_incident",
    versionId: "xv_incident_1",
    digest: DIGEST,
    family: "incident_attribution",
    methodKey: "compare.actual_deployments",
    scenarioId: "ops",
    scenarioGeneration: "gen_ops_a",
    body: BODY,
    matchSpec: MATCH_SPEC,
    expiresAt: null,
    state: "active",
    isActivePointer: true,
    activeUsable: true,
    dependencyValid: true,
    dependencyReason: null,
    evidenceValid: true,
    evidenceReason: null,
    allowedModes: ["online", "shadow", "preview"],
    ...overrides,
  };
}

function makePolicy(overrides: Partial<RecallPolicySnapshot> = {}): RecallPolicySnapshot {
  return {
    mode: "enabled",
    channels: ["web"],
    allowedVersionIds: ["xv_incident_1"],
    perRequestBudget: 384,
    stopEpoch: 0,
    validUntil: null,
    generation: 1,
    revision: 1,
    ...overrides,
  };
}

const T01_QUERY = "判断 UAT 这次部署后报错是否由版本变化引起";
const N01_QUERY = "把含“UAT、上线、报错”的通知改成 50 字";

function makeInput(overrides: Partial<RecallInput> = {}): RecallInput {
  return {
    query: T01_QUERY,
    taskAnchor: null,
    scope: { workspaceId: "w_bench", scenarioId: "ops", scenarioGeneration: "gen_ops_a", channel: "web" },
    policy: makePolicy(),
    globalStopEpoch: 0,
    visibleFacts: [],
    userOverride: null,
    capabilities: ["read_incident_evidence"],
    resourceGenerations: {},
    factValues: {},
    asOf: 1_800_000_000_000,
    ruleVersion: M8_RULE_VERSION,
    rankVersion: M8_RANK_VERSION,
    candidates: [makeCandidate()],
    mode: "online",
    budget: { maxTokens: 384, maxCodePoints: 600 },
    ...overrides,
  };
}

function decisionFor(result: ReturnType<typeof selectExperiences>, versionId: string) {
  return result.decisions.find((d) => d.versionId === versionId);
}

// ---------------------------------------------------------------------------

describe("C01 selectExperiences — T19 positive / negative pair", () => {
  it("T19: selects the incident card for T01 with score 85", () => {
    const result = selectExperiences(makeInput());
    expect(result.gateReason).toBeNull();
    expect(result.taskKind).toBe("incident_attribution");
    expect(result.ruleVersion).toBe(M8_RULE_VERSION);
    expect(result.elapsedMs).toBe(0);
    expect(result.selected).toEqual([
      {
        experienceId: "exp_incident",
        versionId: "xv_incident_1",
        methodKey: "compare.actual_deployments",
        score: 85,
        title: BODY.title,
      },
    ]);
    expect(result.decisions).toEqual([
      {
        experienceId: "exp_incident",
        versionId: "xv_incident_1",
        methodKey: "compare.actual_deployments",
        selected: true,
        score: 85,
        reason: "selected",
      },
    ]);
    expect(result.excludedReasonCounts).toEqual({});
  });

  it("T19: N01 (same words, only the action changed to rewrite) is excluded with no score shown", () => {
    const result = selectExperiences(makeInput({ query: N01_QUERY }));
    expect(result.selected).toEqual([]);
    expect(result.gateReason).toBe("excluded_intent");
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0]).toMatchObject({
      experienceId: "exp_incident",
      selected: false,
      score: null,
      reason: "excluded_intent",
    });
    expect(result.excludedReasonCounts).toEqual({ excluded_intent: 1 });
  });

  it("T19: rewrite / translate / no_attribution / no_experience veto even when keywords overlap", () => {
    const rewrite = selectExperiences(makeInput({ query: "润色这段部署后报错的公告" }));
    expect(rewrite.selected).toEqual([]);
    expect(decisionFor(rewrite, "xv_incident_1")?.reason).toBe("excluded_intent");

    const translate = selectExperiences(makeInput({ query: "把这段报错翻译成英文" }));
    expect(decisionFor(translate, "xv_incident_1")?.reason).toBe("excluded_intent");

    const noAttribution = selectExperiences(makeInput({ query: "判断部署后报错，只列日志，不分析原因" }));
    expect(decisionFor(noAttribution, "xv_incident_1")?.reason).toBe("excluded_intent");

    // no_experience vetoes every card, even one that does not declare it.
    const noExperience = selectExperiences(
      makeInput({
        query: "这次不用历史经验，判断 UAT 这次部署后报错是否由版本变化引起",
        candidates: [makeCandidate({ matchSpec: { ...MATCH_SPEC, excludedIntents: [] } })],
      }),
    );
    expect(noExperience.selected).toEqual([]);
    expect(noExperience.gateReason).toBe("excluded_intent");
    expect(noExperience.decisions[0]).toMatchObject({ selected: false, score: null, reason: "excluded_intent" });
  });

  it("T19: a card without the matching excludedIntents entry is still blocked by task mismatch", () => {
    // No task signal outside quotes; the card does not declare rewrite → no silent match.
    const result = selectExperiences(
      makeInput({
        query: N01_QUERY,
        candidates: [makeCandidate({ matchSpec: { ...MATCH_SPEC, excludedIntents: ["translate"] } })],
      }),
    );
    expect(result.selected).toEqual([]);
    expect(result.decisions[0]).toMatchObject({ reason: "task_mismatch", score: null });
  });
});

describe("C01 selectExperiences — T20 determinism", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle<T>(items: readonly T[], rand: () => number): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  it("T20: shuffling the candidate array 100 times produces identical output", () => {
    const candidates: ExperienceCandidate[] = [
      makeCandidate(),
      makeCandidate({ experienceId: "exp_zeta", versionId: "xv_zeta_1", methodKey: "zeta.method" }),
      makeCandidate({
        experienceId: "exp_data",
        versionId: "xv_data_1",
        family: "data_reconciliation",
        methodKey: "reconcile.totals",
        matchSpec: {
          ...MATCH_SPEC,
          taskKinds: ["incident_attribution"],
          supportingTerms: ["版本"],
        },
      }),
      makeCandidate({ experienceId: "exp_alpha", versionId: "xv_beta_2", methodKey: "alpha.method" }),
      makeCandidate({
        experienceId: "exp_dup",
        versionId: "xv_dup_old",
        methodKey: "compare.actual_deployments",
        isActivePointer: false,
        state: "superseded",
      }),
      makeCandidate({
        experienceId: "exp_revoked",
        versionId: "xv_revoked_1",
        methodKey: "revoked.method",
        state: "revoked",
      }),
    ];
    const baseline = JSON.stringify(selectExperiences(makeInput({ candidates })));
    const rand = mulberry32(20260101);
    for (let i = 0; i < 100; i++) {
      const shuffled = shuffle(candidates, rand);
      expect(JSON.stringify(selectExperiences(makeInput({ candidates: shuffled })))).toBe(baseline);
    }
    // Decisions are emitted in a stable (methodKey, versionId) order regardless of input order.
    const result = selectExperiences(makeInput({ candidates: [...candidates].reverse() }));
    const keys = result.decisions.map((d) => `${d.methodKey}|${d.versionId}`);
    expect(keys).toEqual([...keys].sort());
  });
});

describe("C01 selectExperiences — gates", () => {
  it("requires a bound scenario (workspace-only / unresolved sessions never read experience)", () => {
    const workspaceOnly = selectExperiences(
      makeInput({ scope: { workspaceId: "w_bench", scenarioId: null, scenarioGeneration: null, channel: "web" } }),
    );
    expect(workspaceOnly.gateReason).toBe("scope_unresolved");
    expect(workspaceOnly.decisions).toEqual([]);
    expect(workspaceOnly.excludedReasonCounts).toEqual({});

    const unresolved = selectExperiences(
      makeInput({ scope: { workspaceId: "", scenarioId: "ops", scenarioGeneration: "gen_ops_a", channel: "web" } }),
    );
    expect(unresolved.gateReason).toBe("scope_unresolved");
    expect(unresolved.decisions).toEqual([]);

    const noGen = selectExperiences(
      makeInput({ scope: { workspaceId: "w_bench", scenarioId: "ops", scenarioGeneration: null, channel: "web" } }),
    );
    expect(noGen.gateReason).toBe("scope_unresolved");
  });

  it("checks policy mode, stop epoch, expiry boundary and channel", () => {
    expect(selectExperiences(makeInput({ policy: null })).gateReason).toBe("policy_off");
    expect(selectExperiences(makeInput({ policy: makePolicy({ mode: "off" }) })).gateReason).toBe("policy_off");
    // online requires mode enabled
    expect(selectExperiences(makeInput({ policy: makePolicy({ mode: "shadow" }) })).gateReason).toBe("policy_off");
    // shadow requires mode shadow
    expect(
      selectExperiences(makeInput({ mode: "shadow", policy: makePolicy({ mode: "enabled" }) })).gateReason,
    ).toBe("policy_off");

    expect(selectExperiences(makeInput({ globalStopEpoch: 2 })).gateReason).toBe("policy_stale");
    expect(selectExperiences(makeInput({ policy: makePolicy({ stopEpoch: 1 }), globalStopEpoch: 0 })).gateReason).toBe(
      "policy_stale",
    );

    const asOf = 1_800_000_000_000;
    expect(selectExperiences(makeInput({ asOf, policy: makePolicy({ validUntil: asOf }) })).gateReason).toBe(
      "policy_stale",
    );
    expect(
      selectExperiences(makeInput({ asOf, policy: makePolicy({ validUntil: asOf - 1 }) })).gateReason,
    ).toBe("policy_stale");
    const justValid = selectExperiences(makeInput({ asOf, policy: makePolicy({ validUntil: asOf + 1 }) }));
    expect(justValid.gateReason).toBeNull();
    expect(justValid.selected).toHaveLength(1);

    expect(
      selectExperiences(makeInput({ scope: { ...makeInput().scope, channel: "api" } })).gateReason,
    ).toBe("channel_not_allowed");

    // Gate failures never evaluate candidates (no decisions, no bodies loaded).
    const off = selectExperiences(makeInput({ policy: makePolicy({ mode: "off" }) }));
    expect(off.decisions).toEqual([]);
    expect(off.taskKind).toBeNull();
  });

  it("returns no_candidates for an empty candidate list (after gate checks)", () => {
    const empty = selectExperiences(makeInput({ candidates: [] }));
    expect(empty.gateReason).toBe("no_candidates");
    expect(empty.selected).toEqual([]);
    expect(selectExperiences(makeInput({ candidates: [], policy: null })).gateReason).toBe("policy_off");
  });

  it("userOverride.skipExperience excludes every candidate with user_override", () => {
    const result = selectExperiences(makeInput({ userOverride: { skipExperience: true } }));
    expect(result.gateReason).toBe("user_override");
    expect(result.selected).toEqual([]);
    expect(result.decisions[0]).toMatchObject({ selected: false, score: null, reason: "user_override" });
  });

  it("short follow-ups without anchor → ambiguous_task; with anchor → matched; no signal → task_mismatch", () => {
    const bare = selectExperiences(makeInput({ query: "换成上周" }));
    expect(bare.gateReason).toBe("ambiguous_task");
    expect(bare.decisions[0]).toMatchObject({ selected: false, score: null, reason: "ambiguous_task" });

    const anchored = selectExperiences(
      makeInput({ query: "换成上周", taskAnchor: { taskKind: "incident_attribution", query: T01_QUERY } }),
    );
    expect(anchored.gateReason).toBeNull();
    expect(anchored.selected).toHaveLength(1);
    expect(anchored.selected[0]?.versionId).toBe("xv_incident_1");

    const noSignal = selectExperiences(makeInput({ query: "帮我看看这个项目" }));
    expect(noSignal.gateReason).toBe("task_mismatch");
    expect(noSignal.decisions[0]).toMatchObject({ reason: "task_mismatch", score: null });
  });
});

describe("C01 selectExperiences — hard filters in order", () => {
  it("candidate scope must equal the resolved scenario generation", () => {
    // Deleted-and-recreated scenario: same scenarioId, new generation.
    const recreated = selectExperiences(
      makeInput({
        scope: { workspaceId: "w_bench", scenarioId: "ops", scenarioGeneration: "gen_ops_b", channel: "web" },
        candidates: [makeCandidate({ scenarioGeneration: "gen_ops_a" })],
      }),
    );
    expect(recreated.decisions[0]).toMatchObject({ reason: "scope_unresolved", score: null });
    expect(recreated.gateReason).toBeNull();

    // Same-name scenario from another scope/workspace.
    const crossScope = selectExperiences(
      makeInput({ candidates: [makeCandidate({ scenarioId: "other-scenario" })] }),
    );
    expect(crossScope.decisions[0]).toMatchObject({ reason: "scope_unresolved", score: null });
  });

  it("online requires active pointer + active state + usable + online mode + whitelist", () => {
    const notPointer = selectExperiences(makeInput({ candidates: [makeCandidate({ isActivePointer: false })] }));
    expect(notPointer.decisions[0]?.reason).toBe("not_active");

    const paused = selectExperiences(makeInput({ candidates: [makeCandidate({ state: "paused" })] }));
    expect(paused.decisions[0]?.reason).toBe("not_active");

    const notUsable = selectExperiences(makeInput({ candidates: [makeCandidate({ activeUsable: false })] }));
    expect(notUsable.decisions[0]?.reason).toBe("not_active");

    const shadowOnly = selectExperiences(makeInput({ candidates: [makeCandidate({ allowedModes: ["shadow"] })] }));
    expect(shadowOnly.decisions[0]?.reason).toBe("not_active");

    const notWhitelisted = selectExperiences(makeInput({ policy: makePolicy({ allowedVersionIds: ["xv_other_1"] }) }));
    expect(notWhitelisted.decisions[0]?.reason).toBe("version_not_allowed");

    // not_active wins over version_not_allowed (first failing reason).
    const both = selectExperiences(
      makeInput({
        policy: makePolicy({ allowedVersionIds: [] }),
        candidates: [makeCandidate({ isActivePointer: false })],
      }),
    );
    expect(both.decisions[0]?.reason).toBe("not_active");
  });

  it("shadow observes staged versions the policy whitelists; active-only cards are not observed", () => {
    const staged = makeCandidate({
      experienceId: "exp_staged",
      versionId: "xv_staged_1",
      isActivePointer: false,
      activeUsable: false,
      state: "pending_review",
      allowedModes: ["shadow"],
      matchSpec: { ...MATCH_SPEC, requiredCapabilities: [] },
    });
    const shadowInput = makeInput({
      mode: "shadow",
      policy: makePolicy({ mode: "shadow", allowedVersionIds: ["xv_staged_1"] }),
      candidates: [staged],
    });
    const observed = selectExperiences(shadowInput);
    expect(observed.selected).toEqual([
      expect.objectContaining({ experienceId: "exp_staged", versionId: "xv_staged_1", score: 85 }),
    ]);

    const notWhitelisted = selectExperiences({
      ...shadowInput,
      policy: makePolicy({ mode: "shadow", allowedVersionIds: [] }),
    });
    expect(notWhitelisted.decisions[0]?.reason).toBe("version_not_allowed");

    const activeOnly = selectExperiences({
      ...shadowInput,
      candidates: [makeCandidate({ allowedModes: ["online"], matchSpec: { ...MATCH_SPEC, requiredCapabilities: [] } })],
    });
    expect(activeOnly.decisions[0]?.reason).toBe("not_active");
  });

  it("preview evaluates only previewVersionId (staged versions allowed, whitelist not required)", () => {
    const staged = makeCandidate({
      state: "testing",
      isActivePointer: false,
      activeUsable: false,
      allowedModes: ["preview"],
    });
    const preview = makeInput({
      mode: "preview",
      previewVersionId: "xv_incident_1",
      policy: makePolicy({ mode: "shadow", allowedVersionIds: [] }),
      candidates: [staged],
    });
    const result = selectExperiences(preview);
    expect(result.selected).toHaveLength(1);
    expect(result.selected[0]?.score).toBe(85);

    const wrongVersion = selectExperiences({ ...preview, previewVersionId: "xv_other_1" });
    expect(wrongVersion.decisions[0]?.reason).toBe("not_active");
    expect(selectExperiences({ ...preview, previewVersionId: undefined }).decisions[0]?.reason).toBe("not_active");
    // policy off still blocks preview
    expect(selectExperiences({ ...preview, policy: makePolicy({ mode: "off" }) }).gateReason).toBe("policy_off");
  });

  it("validity: revoked, expired boundary, stale, dependency and evidence reasons", () => {
    const asOf = 1_800_000_000_000;
    expect(selectExperiences(makeInput({ candidates: [makeCandidate({ state: "revoked" })] })).decisions[0]?.reason).toBe(
      "revoked",
    );

    const expiredAtBoundary = selectExperiences(
      makeInput({ asOf, candidates: [makeCandidate({ expiresAt: asOf })] }),
    );
    expect(expiredAtBoundary.decisions[0]).toMatchObject({ reason: "expired", score: null });
    const justBefore = selectExperiences(makeInput({ asOf, candidates: [makeCandidate({ expiresAt: asOf + 1 })] }));
    expect(justBefore.selected).toHaveLength(1);

    // revoked wins over expired (order)
    expect(
      selectExperiences(makeInput({ asOf, candidates: [makeCandidate({ state: "revoked", expiresAt: asOf - 1 })] }))
        .decisions[0]?.reason,
    ).toBe("revoked");

    expect(selectExperiences(makeInput({ candidates: [makeCandidate({ state: "stale" })] })).decisions[0]?.reason).toBe(
      "dependency_changed",
    );
    expect(
      selectExperiences(makeInput({ candidates: [makeCandidate({ dependencyValid: false })] })).decisions[0]?.reason,
    ).toBe("dependency_changed");
    // Caller-snapshot fact conflict / user override pass through dependencyReason.
    expect(
      selectExperiences(
        makeInput({ candidates: [makeCandidate({ dependencyValid: false, dependencyReason: "fact_conflict" })] }),
      ).decisions[0]?.reason,
    ).toBe("fact_conflict");
    expect(
      selectExperiences(
        makeInput({ candidates: [makeCandidate({ dependencyValid: false, dependencyReason: "user_override" })] }),
      ).decisions[0]?.reason,
    ).toBe("user_override");
    expect(
      selectExperiences(makeInput({ candidates: [makeCandidate({ evidenceValid: false })] })).decisions[0]?.reason,
    ).toBe("evidence_unknown");
    expect(
      selectExperiences(
        makeInput({ candidates: [makeCandidate({ evidenceValid: false, evidenceReason: "revoked" })] }),
      ).decisions[0]?.reason,
    ).toBe("revoked");
  });

  it("revoked / stale report their authoritative reason even after the pointer moved", () => {
    const revokedOffPointer = selectExperiences(
      makeInput({
        policy: makePolicy({ allowedVersionIds: [] }),
        candidates: [
          makeCandidate({
            state: "revoked",
            isActivePointer: false,
            activeUsable: false,
            allowedModes: ["online"],
          }),
        ],
      }),
    );
    expect(revokedOffPointer.decisions[0]).toMatchObject({ reason: "revoked", score: null });

    const staleShadow = selectExperiences(
      makeInput({
        mode: "shadow",
        policy: makePolicy({ mode: "shadow", allowedVersionIds: ["xv_incident_1"] }),
        candidates: [makeCandidate({ state: "stale", isActivePointer: false, allowedModes: ["shadow"] })],
      }),
    );
    expect(staleShadow.decisions[0]).toMatchObject({ reason: "dependency_changed", score: null });
  });

  it("capabilities and lexical checks: capability_missing, task_mismatch, required_missing", () => {
    const noCapability = selectExperiences(makeInput({ capabilities: [] }));
    expect(noCapability.decisions[0]).toMatchObject({ reason: "capability_missing", score: null });

    // Capability is checked before lexical: a rewrite request still reports capability_missing first.
    const capabilityBeforeLexical = selectExperiences(makeInput({ capabilities: [], query: "润色这段部署后报错的通知" }));
    expect(capabilityBeforeLexical.decisions[0]?.reason).toBe("capability_missing");

    // Other task kind on a valid card → task_mismatch.
    const otherTask = selectExperiences(makeInput({ query: "核对一下对账差异" }));
    expect(otherTask.taskKind).toBe("data_reconciliation");
    expect(otherTask.decisions[0]).toMatchObject({ reason: "task_mismatch", score: null });

    // excluded_intent is checked before task_mismatch (excluded wins) even when the task differs.
    const excludedBeforeTask = selectExperiences(
      makeInput({
        query: "润色这段部署后报错的通知",
        candidates: [
          makeCandidate({
            matchSpec: {
              ...MATCH_SPEC,
              taskKinds: ["data_reconciliation"],
              requiredGroups: [["对账"]],
            },
          }),
        ],
      }),
    );
    expect(excludedBeforeTask.decisions[0]).toMatchObject({ reason: "excluded_intent", score: null });

    const taskMismatch = selectExperiences(
      makeInput({
        query: "核对一下对账差异",
        candidates: [makeCandidate({ matchSpec: { ...MATCH_SPEC, excludedIntents: [] } })],
      }),
    );
    expect(taskMismatch.decisions[0]).toMatchObject({ reason: "task_mismatch", score: null });

    // Missing the second required group (no error word) → required_missing.
    const missingGroup = selectExperiences(makeInput({ query: "判断 UAT 这次部署是否由版本变化引起" }));
    expect(missingGroup.decisions[0]).toMatchObject({ reason: "required_missing", score: null });
    expect(missingGroup.gateReason).toBeNull();
  });
});

describe("C01 rank — scoring components", () => {
  it("T19: 50 task + 30 groups + 5×hit supporting (cap 15) + 5 object = 100", () => {
    const candidate = makeCandidate({ matchSpec: { ...MATCH_SPEC, objectTerms: ["uat"] } });
    const features = classifyQuery("判断 UAT 这次部署后报错的时间窗回退版本");
    const breakdown = scoreCandidate(candidate, features);
    expect(breakdown.taskKind).toBe(M8_SCORE_TASK_KIND);
    expect(breakdown.requiredGroups).toBe(M8_SCORE_REQUIRED_GROUPS);
    expect(breakdown.matchedConcepts).toEqual(["时间窗", "回退", "版本"]);
    expect(breakdown.supporting).toBe(M8_SCORE_SUPPORTING_CAP);
    expect(breakdown.objectMatch).toBe(true);
    expect(breakdown.object).toBe(M8_SCORE_OBJECT_MATCH);
    expect(breakdown.total).toBe(100);
  });

  it("supporting concepts count once each and cap at 15", () => {
    const terms = ["时间窗", "回退", "版本", "请求量", "发布节奏"];
    const candidate = makeCandidate({
      matchSpec: { ...MATCH_SPEC, requiredCapabilities: [], supportingTerms: terms },
    });
    // Four distinct concepts hit → capped at 3 concepts = 15.
    const features = classifyQuery("版本时间窗回退后报错");
    expect(features.taskKind).toBe("incident_attribution");
    const breakdown = scoreCandidate(candidate, features);
    expect(breakdown.matchedConcepts).toEqual(["时间窗", "回退", "版本"]);
    expect(breakdown.supporting).toBe(15);

    // Duplicate normalized terms (aliases) do not stack.
    const dup = makeCandidate({
      matchSpec: { ...MATCH_SPEC, supportingTerms: ["版本", "版本", " 版本 "] },
    });
    const dupBreakdown = scoreCandidate(dup, classifyQuery("判断部署后报错的版本"));
    expect(dupBreakdown.supporting).toBe(M8_SCORE_SUPPORTING_PER_CONCEPT);
  });

  it("threshold is 80; 80 passes and anything below is low_score", () => {
    expect(M8_SCORE_THRESHOLD).toBe(80);
    // Base (no supporting hit, no object) = 50 + 30 = 80.
    const base = selectExperiences(makeInput({ query: "判断 UAT 这次部署后报错的原因" }));
    expect(base.selected[0]?.score).toBe(80);
    expect(base.decisions[0]?.reason).toBe("selected");

    // Object match adds +5 → 85.
    const withObject = selectExperiences(
      makeInput({
        query: "判断 UAT 这次部署后报错的原因",
        candidates: [makeCandidate({ matchSpec: { ...MATCH_SPEC, objectTerms: ["uat"] } })],
      }),
    );
    expect(withObject.selected[0]?.score).toBe(85);

    // Direct scoring below threshold: wrong task kind → 0 + 30 + supporting.
    const noTask = scoreCandidate(makeCandidate(), classifyQuery("核对一下对账差异"));
    expect(noTask.taskKind).toBe(0);
    expect(noTask.total).toBeLessThan(M8_SCORE_THRESHOLD);

    // Missing required group → 50 + supporting.
    const noGroups = scoreCandidate(makeCandidate(), classifyQuery("判断 UAT 部署是否由版本变化引起"));
    expect(noGroups.requiredGroups).toBe(0);
    expect(noGroups.total).toBe(55);
    expect(noGroups.total).toBeLessThan(M8_SCORE_THRESHOLD);
  });

  it("scores are stable integers and unaffected by candidate array order", () => {
    const candidate = makeCandidate();
    const features = classifyQuery(T01_QUERY);
    const first = scoreCandidate(candidate, features);
    const second = scoreCandidate({ ...candidate }, features);
    expect(first).toEqual(second);
    expect(Number.isInteger(first.total)).toBe(true);
    expect(first.total).toBe(85);
  });
});

describe("C01 selectExperiences — duplicate, budget, conflict, selection", () => {
  const shadowPolicy = makePolicy({ mode: "shadow", allowedVersionIds: ["xv_incident_1", "xv_incident_2"] });

  it("same methodKey: the manifest pointer is kept, other candidates are duplicate", () => {
    const pointer = makeCandidate({
      experienceId: "exp_incident",
      versionId: "xv_incident_1",
      isActivePointer: true,
      matchSpec: { ...MATCH_SPEC, requiredCapabilities: [], supportingTerms: [] },
    });
    const staged = makeCandidate({
      experienceId: "exp_incident",
      versionId: "xv_incident_2",
      isActivePointer: false,
      activeUsable: false,
      state: "pending_review",
      allowedModes: ["shadow"],
      matchSpec: { ...MATCH_SPEC, requiredCapabilities: [], supportingTerms: ["版本"] },
    });
    // Even though the non-pointer scores higher (85 vs 80), the pointer wins.
    const result = selectExperiences(
      makeInput({ mode: "shadow", policy: shadowPolicy, candidates: [staged, pointer] }),
    );
    expect(result.selected).toEqual([
      expect.objectContaining({ versionId: "xv_incident_1", score: 80 }),
    ]);
    expect(decisionFor(result, "xv_incident_2")).toMatchObject({ selected: false, score: 85, reason: "duplicate" });
    expect(decisionFor(result, "xv_incident_1")).toMatchObject({ selected: true, reason: "selected" });
    const reordered = selectExperiences(
      makeInput({ mode: "shadow", policy: shadowPolicy, candidates: [pointer, staged] }),
    );
    expect(JSON.stringify(reordered)).toBe(JSON.stringify(result));
  });

  it("mutually exclusive cards in the same family with no object scope: whole group conflict", () => {
    const high = makeCandidate({
      experienceId: "exp_a",
      versionId: "xv_incident_1",
      methodKey: "compare.actual_deployments",
      matchSpec: { ...MATCH_SPEC, supportingTerms: ["时间窗", "回退", "版本"] },
    });
    const low = makeCandidate({
      experienceId: "exp_b",
      versionId: "xv_incident_2",
      methodKey: "compare.rollback_timeline",
      matchSpec: { ...MATCH_SPEC, supportingTerms: [] },
    });
    const policy = makePolicy({ allowedVersionIds: ["xv_incident_1", "xv_incident_2"] });
    const result = selectExperiences(makeInput({ policy, candidates: [high, low] }));
    expect(result.selected).toEqual([]);
    expect(decisionFor(result, "xv_incident_1")).toMatchObject({ selected: false, score: 85, reason: "conflict" });
    expect(decisionFor(result, "xv_incident_2")).toMatchObject({ selected: false, score: 80, reason: "conflict" });
    expect(result.excludedReasonCounts).toEqual({ conflict: 2 });
  });

  it("current-turn object terms resolve the conflict only when exactly one card matches", () => {
    const uatCard = makeCandidate({
      experienceId: "exp_uat",
      versionId: "xv_incident_1",
      methodKey: "compare.uat",
      matchSpec: { ...MATCH_SPEC, objectTerms: ["uat"] },
    });
    const prodCard = makeCandidate({
      experienceId: "exp_prod",
      versionId: "xv_incident_2",
      methodKey: "compare.prod",
      matchSpec: { ...MATCH_SPEC, objectTerms: ["prod"] },
    });
    const policy = makePolicy({ allowedVersionIds: ["xv_incident_1", "xv_incident_2"] });

    const uatOnly = selectExperiences(makeInput({ policy, candidates: [uatCard, prodCard] }));
    expect(uatOnly.selected).toEqual([
      expect.objectContaining({ experienceId: "exp_uat", score: 90 }),
    ]);
    expect(decisionFor(uatOnly, "xv_incident_2")).toMatchObject({ selected: false, reason: "conflict", score: 85 });

    const prodOnly = selectExperiences(
      makeInput({ query: "判断 PROD 部署后报错是否由版本引起", policy, candidates: [uatCard, prodCard] }),
    );
    expect(prodOnly.selected).toEqual([
      expect.objectContaining({ experienceId: "exp_prod", score: 90 }),
    ]);
    expect(decisionFor(prodOnly, "xv_incident_1")).toMatchObject({ reason: "conflict" });

    // Both cards match the current turn (UAT and PROD mentioned) → still ambiguous → conflict.
    const both = selectExperiences(
      makeInput({ query: "判断 UAT 和 PROD 部署后报错是否由版本引起", policy, candidates: [uatCard, prodCard] }),
    );
    expect(both.selected).toEqual([]);
    expect(decisionFor(both, "xv_incident_1")?.reason).toBe("conflict");
    expect(decisionFor(both, "xv_incident_2")?.reason).toBe("conflict");

    // A generic card (no objectTerms) loses to the one matched by the current turn.
    const generic = makeCandidate({
      experienceId: "exp_generic",
      versionId: "xv_incident_2",
      methodKey: "compare.generic",
      matchSpec: { ...MATCH_SPEC },
    });
    const resolved = selectExperiences(makeInput({ policy, candidates: [generic, uatCard] }));
    expect(resolved.selected).toEqual([expect.objectContaining({ experienceId: "exp_uat" })]);
    expect(decisionFor(resolved, "xv_incident_2")).toMatchObject({ reason: "conflict" });
  });

  it("survivors beyond the top-1 cap are lower_rank (not excluded as conflict)", () => {
    const dataCard = makeCandidate({
      experienceId: "exp_data",
      versionId: "xv_data_1",
      family: "data_reconciliation",
      methodKey: "reconcile.totals",
      matchSpec: { ...MATCH_SPEC, supportingTerms: ["版本"] },
    });
    const result = selectExperiences(
      makeInput({
        policy: makePolicy({ allowedVersionIds: ["xv_incident_1", "xv_data_1"] }),
        candidates: [dataCard, makeCandidate()],
      }),
    );
    expect(result.selected).toEqual([expect.objectContaining({ versionId: "xv_incident_1", score: 85 })]);
    expect(decisionFor(result, "xv_data_1")).toMatchObject({
      selected: false,
      score: 85,
      reason: LOWER_RANK_REASON,
    });
    expect(LOWER_RANK_REASON).toBe("lower_rank");
    expect(result.excludedReasonCounts).toEqual({ lower_rank: 1 });
  });

  it("budget is applied to the whole rendered card; no budget given means no budget filter", () => {
    const tiny = selectExperiences(makeInput({ budget: { maxTokens: 10, maxCodePoints: 600 } }));
    expect(tiny.selected).toEqual([]);
    expect(tiny.decisions[0]).toMatchObject({ reason: "insufficient_budget", score: 85 });
    expect(tiny.excludedReasonCounts).toEqual({ insufficient_budget: 1 });

    // Code-point cap too (600): a long body fails whole-card even with enough tokens.
    const longBody: ExperienceBody = {
      ...BODY,
      method: ["一".repeat(150), "二".repeat(150), "三".repeat(150), "四".repeat(150)],
    };
    const longCard = makeCandidate({ body: longBody });
    const overPoints = selectExperiences(
      makeInput({ candidates: [longCard], budget: { maxTokens: 10_000, maxCodePoints: 600 } }),
    );
    expect(overPoints.decisions[0]).toMatchObject({ reason: "insufficient_budget", score: 85 });

    // No budget supplied → matcher does not budget-filter.
    const noBudget = selectExperiences(makeInput({ candidates: [makeCandidate({ body: longBody })], budget: undefined }));
    expect(noBudget.selected).toHaveLength(1);
  });

  it("preview selects the tested version when it survives", () => {
    const staged = makeCandidate({
      state: "eligible",
      isActivePointer: false,
      activeUsable: false,
      allowedModes: ["preview"],
    });
    const result = selectExperiences(
      makeInput({ mode: "preview", previewVersionId: "xv_incident_1", candidates: [staged] }),
    );
    expect(result.selected).toEqual([
      expect.objectContaining({ experienceId: "exp_incident", versionId: "xv_incident_1", score: 85 }),
    ]);
    expect(result.gateReason).toBeNull();
  });

  it("ruleVersion is echoed and elapsedMs is always 0", () => {
    const result = selectExperiences(makeInput({ ruleVersion: "custom-rule-9" }));
    expect(result.ruleVersion).toBe("custom-rule-9");
    expect(result.elapsedMs).toBe(0);
    expect(M8_RULE_VERSION).toBe("m8-rule-1");
    expect(M8_RANK_VERSION).toBe("m8-rank-1");
  });
});
