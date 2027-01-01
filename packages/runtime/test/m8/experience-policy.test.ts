// M8.3 C04 — per-scenario experience policy + global stop-all (T26, T27).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExperienceBody, PutExperiencePolicyInput } from "@reprise-lab/protocol";
import { RuntimeError } from "../../src/errors.js";
import {
  PolicyConfirmationRequiredError,
  PolicyStore,
  computePolicyExpansion,
  defaultPolicyCostEstimate,
  type PolicyStoreOptions,
} from "../../src/experience/policy.js";
import { makeAgentHome, makeClock, type TestClock, type TestHome } from "./experience-f-helpers.js";

const WS = "ws_f";
const GEN = "gen_alpha01";
const SCENARIO = "ops";
const T0 = 1_800_000_000_000;

let home: TestHome | null = null;
let clock: TestClock;

afterEach(() => {
  home?.cleanup();
  home = null;
});

function setup(overrides: Partial<PolicyStoreOptions> = {}): PolicyStore {
  home = makeAgentHome("reprise-m8f-policy-");
  clock = makeClock(T0);
  return new PolicyStore({ agentHome: home.home, workspaceId: WS, now: clock.now, ...overrides });
}

let requestCounter = 0;
function put(
  mode: PutExperiencePolicyInput["mode"],
  extra: Partial<PutExperiencePolicyInput> = {},
): PutExperiencePolicyInput {
  requestCounter += 1;
  return {
    requestId: `req_${requestCounter}`,
    expectedRevision: 0,
    mode,
    channels: mode === "off" ? [] : ["web"],
    allowedVersionIds: mode === "off" ? [] : ["xv_card_a"],
    validUntil: null,
    grantRef: mode === "off" ? null : "grant_trial_1",
    ...extra,
  };
}

function expectRuntimeError(fn: () => unknown, code: string, reasonCode: string): RuntimeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RuntimeError);
    const runtimeError = err as RuntimeError;
    expect(runtimeError.code).toBe(code);
    expect(runtimeError.details.reasonCode).toBe(reasonCode);
    return runtimeError;
  }
  throw new Error(`expected RuntimeError ${code}/${reasonCode}`);
}

describe("T26 policy store: effective modes off → shadow → enabled", () => {
  it("T26 no policy means effective off with policy_off and null view", () => {
    const store = setup();
    expect(store.getPolicy(GEN)).toBeNull();
    expect(store.getPolicyView(GEN, clock.now())).toBeNull();
    const eff = store.effectivePolicy(GEN, clock.now());
    expect(eff.policy).toBeNull();
    expect(eff.effectiveMode).toBe("off");
    expect(eff.effectiveReason).toBe("policy_off");
    expect(eff.globalStopEpoch).toBe(0);
    expect(store.getGlobalStop()).toEqual({ epoch: 0, stoppedAt: 0, reason: "", requestId: "", persistedKnown: true });
  });

  it("T26 initial policy is off; off allows empty channels/versions; stored strictly", () => {
    const store = setup();
    const res = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("off"),
      actor: { role: "admin", id: "admin_1" },
    });
    expect(res.policy.mode).toBe("off");
    expect(res.policy.revision).toBe(1);
    expect(res.policy.generation).toBe(1);
    expect(res.policy.stopEpoch).toBe(0);
    expect(res.policy.perRequestBudget).toBe(384);
    expect(res.policy.retentionDays).toBe(14);
    expect(res.policy.updatedAt).toBe(T0);
    expect(res.view.effectiveMode).toBe("off");
    expect(res.view.effectiveReason).toBe("policy_off");
    expect(store.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off" });

    const onDisk = JSON.parse(readFileSync(path.join(home!.home, "m8", WS, "experience", "policies", `${GEN}.json`), "utf8"));
    expect(onDisk).toEqual(res.policy);
  });

  it("T26 off → shadow requires confirmation, then shadow is effective", () => {
    const store = setup();
    store.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: put("off") });

    let caught: RuntimeError | null = null;
    try {
      store.putPolicy({
        workspaceId: WS,
        scenarioId: SCENARIO,
        scenarioGeneration: GEN,
        input: put("shadow", { expectedRevision: 1 }),
      });
    } catch (err) {
      caught = err as RuntimeError;
    }
    expect(caught).toBeInstanceOf(PolicyConfirmationRequiredError);
    expect(caught!.code).toBe("CONFLICT");
    expect(caught!.details).toMatchObject({ reasonCode: "confirmation_required", nextAction: "confirm_scope", currentRevision: 1 });
    const expansion = (caught as PolicyConfirmationRequiredError).expansion;
    expect(expansion.reasons).toEqual(expect.arrayContaining(["mode_widened", "channels_added", "versions_added"]));
    expect(expansion.current.mode).toBe("off");
    expect(expansion.requested).toMatchObject({ mode: "shadow", channels: ["web"], allowedVersionIds: ["xv_card_a"] });
    // Rejected PUT left the policy untouched.
    expect(store.getPolicy(GEN)?.revision).toBe(1);
    expect(store.getPolicy(GEN)?.mode).toBe("off");

    const accepted = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { expectedRevision: 1, confirmExpansion: true }),
    });
    expect(accepted.policy).toMatchObject({ mode: "shadow", revision: 2, generation: 2, stopEpoch: 0, grantRef: "grant_trial_1" });
    expect(accepted.view.effectiveMode).toBe("shadow");
    expect(accepted.view.effectiveReason).toBeNull();
    expect(store.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "shadow", effectiveReason: null });
  });

  it("T26 shadow → enabled requires confirmation (mode_widened); narrowing enabled → shadow needs none", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { confirmExpansion: true }),
    });
    const err = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", { expectedRevision: 1 }),
        }),
      "CONFLICT",
      "confirmation_required",
    );
    expect(err).toBeInstanceOf(PolicyConfirmationRequiredError);
    expect((err as PolicyConfirmationRequiredError).expansion.reasons).toEqual(["mode_widened"]);

    const enabled = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { expectedRevision: 1, confirmExpansion: true }),
    });
    expect(enabled.policy).toMatchObject({ mode: "enabled", revision: 2, generation: 2 });
    expect(enabled.view.effectiveMode).toBe("enabled");

    // Narrowing: enabled → shadow is accepted without confirmExpansion.
    const narrowed = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { expectedRevision: 2 }),
    });
    expect(narrowed.policy).toMatchObject({ mode: "shadow", revision: 3, generation: 3 });
    expect(narrowed.view.effectiveMode).toBe("shadow");

    const off = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("off", { expectedRevision: 3 }),
    });
    expect(off.policy).toMatchObject({ mode: "off", revision: 4, generation: 4 });
    expect(off.view.effectiveMode).toBe("off");
    expect(off.view.effectiveReason).toBe("policy_off");
  });

  it("T26 widening: adding a channel, adding a version, or extending validUntil needs confirmation; narrowing does not", () => {
    const store = setup();
    const until = T0 + 10 * 24 * 60 * 60 * 1000;
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", {
        channels: ["web"],
        allowedVersionIds: ["xv_card_a", "xv_card_b"],
        validUntil: until,
        confirmExpansion: true,
      }),
    });
    const snapshot = store.getPolicy(GEN)!;
    expect(snapshot.revision).toBe(1);

    // Add channel api → confirmation_required, only channels_added.
    const errChannel = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", {
            expectedRevision: 1,
            channels: ["web", "api"],
            allowedVersionIds: ["xv_card_a", "xv_card_b"],
            validUntil: until,
          }),
        }),
      "CONFLICT",
      "confirmation_required",
    );
    expect((errChannel as PolicyConfirmationRequiredError).expansion.reasons).toEqual(["channels_added"]);

    // Add version → versions_added.
    const errVersion = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", {
            expectedRevision: 1,
            channels: ["web"],
            allowedVersionIds: ["xv_card_a", "xv_card_b", "xv_card_c"],
            validUntil: until,
          }),
        }),
      "CONFLICT",
      "confirmation_required",
    );
    expect((errVersion as PolicyConfirmationRequiredError).expansion.reasons).toEqual(["versions_added"]);

    // Extend validUntil → valid_until_extended; null (indefinite) also extends.
    const errValidUntil = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", {
            expectedRevision: 1,
            channels: ["web"],
            allowedVersionIds: ["xv_card_a", "xv_card_b"],
            validUntil: until + 1,
          }),
        }),
      "CONFLICT",
      "confirmation_required",
    );
    expect((errValidUntil as PolicyConfirmationRequiredError).expansion.reasons).toEqual(["valid_until_extended"]);
    const errIndefinite = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", {
            expectedRevision: 1,
            channels: ["web"],
            allowedVersionIds: ["xv_card_a", "xv_card_b"],
            validUntil: null,
          }),
        }),
      "CONFLICT",
      "confirmation_required",
    );
    expect((errIndefinite as PolicyConfirmationRequiredError).expansion.reasons).toEqual(["valid_until_extended"]);

    // Narrowing (shorter validUntil, fewer versions, fewer channels) does not need confirmation.
    const narrowed = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", {
        expectedRevision: 1,
        channels: ["web"],
        allowedVersionIds: ["xv_card_a"],
        validUntil: until - 1000,
      }),
    });
    expect(narrowed.policy).toMatchObject({
      mode: "enabled",
      channels: ["web"],
      allowedVersionIds: ["xv_card_a"],
      validUntil: until - 1000,
      revision: 2,
      generation: 2,
    });
    expect(narrowed.view.effectiveMode).toBe("enabled");

    // Dropping channel api from a previously wider policy: seed an api policy and confirm the first widening.
    const widened = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", {
        expectedRevision: 2,
        channels: ["web", "api"],
        allowedVersionIds: ["xv_card_a"],
        validUntil: until,
        confirmExpansion: true,
      }),
    });
    expect(widened.policy.channels).toEqual(["web", "api"]);
    const narrowedBack = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", {
        expectedRevision: 3,
        channels: ["web"],
        allowedVersionIds: ["xv_card_a"],
        validUntil: until,
      }),
    });
    expect(narrowedBack.view.effectiveMode).toBe("enabled");
    expect(narrowedBack.policy.channels).toEqual(["web"]);
  });

  it("T26 shadow → enabled with a new version reports both reasons", () => {
    expect(
      computePolicyExpansion(
        { mode: "shadow", channels: ["web"], allowedVersionIds: ["xv_card_a"], validUntil: null },
        { mode: "enabled", channels: ["web", "api"], allowedVersionIds: ["xv_card_a", "xv_card_b"], validUntil: null },
      ),
    ).toEqual(["mode_widened", "channels_added", "versions_added"]);
    expect(
      computePolicyExpansion(
        { mode: "enabled", channels: ["web"], allowedVersionIds: ["xv_card_a"], validUntil: null },
        { mode: "enabled", channels: ["web"], allowedVersionIds: ["xv_card_a"], validUntil: null },
      ),
    ).toBeNull();
    expect(
      computePolicyExpansion(
        { mode: "enabled", channels: ["web"], allowedVersionIds: ["xv_card_a"], validUntil: null },
        { mode: "off", channels: [], allowedVersionIds: [], validUntil: null },
      ),
    ).toBeNull();
  });

  it("T26 enabled/shadow require channels, versions and grantRef; validUntil must be in the future; stored lists normalized", () => {
    const store = setup();
    expectRuntimeError(
      () => store.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: put("shadow", { channels: [] }) }),
      "INVALID_COMMAND",
      "channels_required",
    );
    expectRuntimeError(
      () => store.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: put("shadow", { allowedVersionIds: [] }) }),
      "INVALID_COMMAND",
      "versions_required",
    );
    expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", { channels: ["web"], allowedVersionIds: ["xv_card_a"], validUntil: null, grantRef: null }),
        }),
      "INVALID_COMMAND",
      "grant_required",
    );
    expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", { grantRef: "  ", confirmExpansion: true }),
        }),
      "INVALID_COMMAND",
      "grant_required",
    );
    expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("shadow", { validUntil: T0, confirmExpansion: true }),
        }),
      "INVALID_COMMAND",
      "valid_until_past",
    );
    expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("shadow", { validUntil: T0 - 1, confirmExpansion: true }),
        }),
      "INVALID_COMMAND",
      "valid_until_past",
    );
    // Nothing was persisted by the rejected calls.
    expect(store.getPolicy(GEN)).toBeNull();

    const ok = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", {
        channels: ["api", "web"],
        allowedVersionIds: ["xv_card_b", "xv_card_a", "xv_card_b"],
        perRequestBudget: 256,
        retentionDays: 7,
        confirmExpansion: true,
      }),
    });
    expect(ok.policy.channels).toEqual(["web", "api"]);
    expect(ok.policy.allowedVersionIds).toEqual(["xv_card_a", "xv_card_b"]);
    expect(ok.policy.perRequestBudget).toBe(256);
    expect(ok.policy.retentionDays).toBe(7);
  });

  it("T26 grantRef is inherited from the existing policy when omitted; persisted across restart", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { confirmExpansion: true }),
    });
    const restarted = new PolicyStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.getPolicy(GEN)).toMatchObject({ mode: "shadow", grantRef: "grant_trial_1" });
    const enabled = restarted.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: { requestId: "req_inherit", expectedRevision: 1, mode: "enabled", channels: ["web"], allowedVersionIds: ["xv_card_a"], validUntil: null, confirmExpansion: true },
    });
    expect(enabled.policy.grantRef).toBe("grant_trial_1");
    expect(enabled.view.effectiveMode).toBe("enabled");
  });

  it("T26 revision conflict, request idempotency and request_id_conflict", () => {
    const store = setup();
    const first = put("shadow", { requestId: "req_same", confirmExpansion: true });
    const created = store.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: first });
    expect(created.policy.revision).toBe(1);

    const errRevision = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("off", { requestId: "req_stale", expectedRevision: 0 }),
        }),
      "CONFLICT",
      "revision_conflict",
    );
    expect(errRevision.details.currentRevision).toBe(1);

    // Same requestId + same payload → original result, no new revision (even after time passes).
    clock.advance(5000);
    const replay = store.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: first });
    expect(replay).toEqual(created);
    expect(store.getPolicy(GEN)?.revision).toBe(1);
    expect(store.getPolicy(GEN)?.updatedAt).toBe(T0);

    // Same requestId + different payload → conflict.
    expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: { ...first, mode: "off", channels: [], allowedVersionIds: [], grantRef: null, confirmExpansion: false },
        }),
      "CONFLICT",
      "request_id_conflict",
    );

    // Receipt survives restart.
    const restarted = new PolicyStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: first })).toEqual(created);
    expectRuntimeError(
      () => restarted.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: GEN, input: { ...first, mode: "off" } }),
      "CONFLICT",
      "request_id_conflict",
    );
  });

  it("T26 generation bumps only when mode/channels/versions/validUntil change; revision always bumps", () => {
    const store = setup();
    const p1 = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { perRequestBudget: 300, confirmExpansion: true }),
    });
    expect(p1.policy).toMatchObject({ revision: 1, generation: 1 });

    // Budget / retention only → same generation.
    const p2 = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { expectedRevision: 1, perRequestBudget: 400, retentionDays: 30 }),
    });
    expect(p2.policy).toMatchObject({ revision: 2, generation: 1, perRequestBudget: 400, retentionDays: 30 });

    // Equal grant fields (same mode/channels/versions/validUntil) → same generation.
    const p3 = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { expectedRevision: 2, perRequestBudget: 400, retentionDays: 30 }),
    });
    expect(p3.policy).toMatchObject({ revision: 3, generation: 1 });

    // Adding a version (confirmed) → generation bumps.
    const p4 = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", {
        expectedRevision: 3,
        allowedVersionIds: ["xv_card_a", "xv_card_b"],
        perRequestBudget: 400,
        retentionDays: 30,
        confirmExpansion: true,
      }),
    });
    expect(p4.policy).toMatchObject({ revision: 4, generation: 2 });
  });

  it("T26 policy is keyed by scenario generation: renaming keeps the policy, a new generation starts off", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { confirmExpansion: true }),
    });
    // Scenario renamed: same generation, new scenarioId → policy still applies (and is updated).
    const renamed = store.putPolicy({
      workspaceId: WS,
      scenarioId: "ops-renamed",
      scenarioGeneration: GEN,
      input: put("shadow", { expectedRevision: 1 }),
    });
    expect(renamed.policy.scenarioId).toBe("ops-renamed");
    expect(renamed.view.effectiveMode).toBe("shadow");
    expect(store.getPolicy(GEN)?.scenarioId).toBe("ops-renamed");

    // Deleted + recreated scenario: new generation → no policy, effective off.
    expect(store.getPolicy("gen_beta02")).toBeNull();
    expect(store.effectivePolicy("gen_beta02", clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off" });
  });

  it("T26 expired validUntil (now >= validUntil) is effective off with policy_stale", () => {
    const store = setup();
    const validUntil = T0 + 10_000;
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { validUntil, confirmExpansion: true }),
    });
    expect(store.effectivePolicy(GEN, validUntil - 1)).toMatchObject({ effectiveMode: "enabled", effectiveReason: null });
    expect(store.effectivePolicy(GEN, validUntil)).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });
    expect(store.effectivePolicy(GEN, validUntil + 1)).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });
    // viewOf reflects the same effective state at the given time.
    expect(store.getPolicyView(GEN, validUntil)?.effectiveMode).toBe("off");
    expect(store.getPolicyView(GEN, validUntil)?.effectiveReason).toBe("policy_stale");
    expect(store.getPolicyView(GEN, validUntil - 1)?.effectiveMode).toBe("enabled");
  });

  it("T26 corrupt or mismatched policy files fail closed (treated as absent) and are skipped by listPolicies", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("shadow", { confirmExpansion: true }),
    });
    const dir = path.join(home!.home, "m8", WS, "experience", "policies");
    writeFileSync(path.join(dir, "gen_corrupt.json"), "{not json", "utf8");
    // Policy file copied under another generation path → workspace/generation mismatch → corrupt.
    writeFileSync(path.join(dir, "gen_moved.json"), JSON.stringify(store.getPolicy(GEN)), "utf8");

    expect(store.getPolicyStatus("gen_corrupt")).toEqual({ status: "corrupt", policy: null });
    expect(store.getPolicyStatus("gen_moved")).toEqual({ status: "corrupt", policy: null });
    expect(store.getPolicy("gen_corrupt")).toBeNull();
    expect(store.effectivePolicy("gen_corrupt", clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off" });
    expect(store.effectivePolicy("gen_moved", clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_off" });
    expect(store.listPolicies().map((p) => p.scenarioGeneration)).toEqual([GEN]);
  });

  it("T26 listPolicies sorts by scenarioId/generation; view estimates come from the injected estimator", () => {
    const store = setup({ estimate: (ids) => ({ tokens: ids.length * 100, codePoints: ids.length * 250 }) });
    store.putPolicy({ workspaceId: WS, scenarioId: "zeta", scenarioGeneration: "gen_z1", input: put("shadow", { confirmExpansion: true }) });
    store.putPolicy({ workspaceId: WS, scenarioId: "alpha", scenarioGeneration: "gen_a2", input: put("off") });
    store.putPolicy({
      workspaceId: WS,
      scenarioId: "alpha",
      scenarioGeneration: "gen_a1",
      input: put("shadow", { allowedVersionIds: ["xv_card_a", "xv_card_b"], confirmExpansion: true }),
    });
    expect(store.listPolicies().map((p) => `${p.scenarioId}/${p.scenarioGeneration}`)).toEqual(["alpha/gen_a1", "alpha/gen_a2", "zeta/gen_z1"]);
    const view = store.getPolicyView("gen_a1", clock.now())!;
    expect(view.estimatedTokens).toBe(200);
    expect(view.estimatedCodePoints).toBe(500);
    expect(view.effectiveMode).toBe("shadow");
    expect(store.viewOf(view.policy, clock.now())).toEqual(view);

    // Default (no estimator) is zero; defaultPolicyCostEstimate is documented heuristic.
    const bodies: Array<{ body: ExperienceBody }> = [
      { body: { title: "标题", when: "适用", method: ["方法一"], limits: ["限制"], verify: "核对" } },
    ];
    const estimate = defaultPolicyCostEstimate(bodies);
    expect(estimate.codePoints).toBe(JSON.stringify(bodies[0].body).length);
    expect(estimate.tokens).toBe(Math.ceil(estimate.codePoints / 2));
    expect(store.estimateCost(bodies)).toEqual(estimate);
    const zeroStore = setup();
    expect(zeroStore.getPolicyView("gen_missing")).toBeNull();
  });

  it("T26 rejects mismatched workspace / invalid generation / invalid input", () => {
    const store = setup();
    expectRuntimeError(
      () => store.putPolicy({ workspaceId: "other_ws", scenarioId: SCENARIO, scenarioGeneration: GEN, input: put("off") }),
      "INVALID_COMMAND",
      "workspace_mismatch",
    );
    expectRuntimeError(
      () => store.putPolicy({ workspaceId: WS, scenarioId: SCENARIO, scenarioGeneration: "../escape", input: put("off") }),
      "INVALID_COMMAND",
      "invalid_scenario_generation",
    );
    expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: { ...put("off"), channels: ["email"] } as unknown as PutExperiencePolicyInput,
        }),
      "INVALID_COMMAND",
      "invalid_input",
    );
  });
});

describe("T27 global stop-all: precedence, persistence, idempotency, fail-closed", () => {
  it("T27 stop-all bumps the epoch, makes existing policies stale, and re-enabling needs a new confirmed PUT", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { confirmExpansion: true }),
    });
    expect(store.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "enabled", effectiveReason: null });

    clock.advance(1000);
    const stopped = store.stopAll({ requestId: "stop_1", reason: "紧急停止经验注入" });
    expect(stopped.persisted).toBe(true);
    expect(stopped.stop).toEqual({ epoch: 1, stoppedAt: T0 + 1000, reason: "紧急停止经验注入", requestId: "stop_1" });
    expect(stopped.affectedPolicyGenerations).toBe(1);

    const eff = store.effectivePolicy(GEN, clock.now());
    expect(eff.effectiveMode).toBe("off");
    expect(eff.effectiveReason).toBe("policy_stale");
    expect(eff.globalStopEpoch).toBe(1);
    expect(store.getPolicyView(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale", globalStopEpoch: 1 });

    // Re-enabling without confirmation is rejected: the effective grant is empty after the stop.
    const err = expectRuntimeError(
      () =>
        store.putPolicy({
          workspaceId: WS,
          scenarioId: SCENARIO,
          scenarioGeneration: GEN,
          input: put("enabled", { expectedRevision: 1, confirmExpansion: false }),
        }),
      "CONFLICT",
      "confirmation_required",
    );
    expect((err as PolicyConfirmationRequiredError).expansion.current.mode).toBe("off");
    expect((err as PolicyConfirmationRequiredError).expansion.reasons).toContain("mode_widened");

    // A new PUT with explicit confirmation records the new epoch and becomes effective.
    const reenabled = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { expectedRevision: 1, confirmExpansion: true }),
    });
    expect(reenabled.policy.stopEpoch).toBe(1);
    expect(reenabled.policy.revision).toBe(2);
    expect(reenabled.policy.generation).toBe(1); // mode/channels/versions/validUntil unchanged
    expect(reenabled.view.effectiveMode).toBe("enabled");
    expect(reenabled.view.globalStopEpoch).toBe(1);
  });

  it("T27 a stop-all also overrides a policy first written after an earlier stop; new PUTs record the current epoch", () => {
    const store = setup();
    store.stopAll({ requestId: "stop_1", reason: "首次急停" });
    const fresh = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: "gen_new01",
      input: put("shadow", { confirmExpansion: true }),
    });
    expect(fresh.policy.stopEpoch).toBe(1);
    expect(fresh.view.effectiveMode).toBe("shadow");

    const stoppedAgain = store.stopAll({ requestId: "stop_2", reason: "再次急停" });
    expect(stoppedAgain.stop.epoch).toBe(2);
    expect(stoppedAgain.affectedPolicyGenerations).toBe(1);
    expect(store.effectivePolicy("gen_new01", clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });
  });

  it("T27 restart keeps the stop: persisted epoch stays effective and old policies remain stale", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { confirmExpansion: true }),
    });
    store.stopAll({ requestId: "stop_1", reason: "急停" });

    const restarted = new PolicyStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.getGlobalStop()).toEqual({ epoch: 1, stoppedAt: T0, reason: "急停", requestId: "stop_1", persistedKnown: true });
    expect(restarted.getPolicy(GEN)).toMatchObject({ mode: "enabled", stopEpoch: 0 });
    expect(restarted.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale", globalStopEpoch: 1 });
    // Another restart still does not auto-open.
    const restartedAgain = new PolicyStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restartedAgain.effectivePolicy(GEN, clock.now()).effectiveMode).toBe("off");
  });

  it("T27 stop-all is idempotent by requestId (also across restart); different reason conflicts", () => {
    const store = setup();
    const first = store.stopAll({ requestId: "stop_1", reason: "急停 A" });
    expect(first.stop.epoch).toBe(1);
    clock.advance(10_000);
    const replay = store.stopAll({ requestId: "stop_1", reason: "急停 A" });
    expect(replay).toEqual(first);
    expect(store.getGlobalStop().epoch).toBe(1);
    expectRuntimeError(() => store.stopAll({ requestId: "stop_1", reason: "急停 B" }), "CONFLICT", "request_id_conflict");

    const restarted = new PolicyStore({ agentHome: home!.home, workspaceId: WS, now: clock.now });
    expect(restarted.stopAll({ requestId: "stop_1", reason: "急停 A" })).toEqual(first);
    expect(restarted.getGlobalStop().epoch).toBe(1);
    expectRuntimeError(() => restarted.stopAll({ requestId: "stop_1", reason: "急停 B" }), "CONFLICT", "request_id_conflict");

    const second = restarted.stopAll({ requestId: "stop_2", reason: "急停 C" });
    expect(second.stop.epoch).toBe(2);
  });

  it("T27 stop-all validation rejects malformed input", () => {
    const store = setup();
    expectRuntimeError(() => store.stopAll({ requestId: "", reason: "x" }), "INVALID_COMMAND", "invalid_input");
    expectRuntimeError(() => store.stopAll({ requestId: "r", reason: "   " }), "INVALID_COMMAND", "invalid_input");
  });

  it("T27 disk failure is fail-closed: in-memory epoch bumps, persisted=false, no policy is effective, never rolled back", () => {
    home = makeAgentHome("reprise-m8f-policy-");
    clock = makeClock(T0);
    const stopDir = path.join(home.home, "stopdir");
    mkdirSync(stopDir, { recursive: true });
    const stopFile = path.join(stopDir, "stop-all.json");
    const store = new PolicyStore({ agentHome: home.home, workspaceId: WS, now: clock.now, stopFilePath: stopFile });
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { confirmExpansion: true }),
    });
    expect(store.effectivePolicy(GEN, clock.now()).effectiveMode).toBe("enabled");

    // Make the stop file path unwritable (a directory sits where the file must be renamed to).
    mkdirSync(stopFile);
    const stopped = store.stopAll({ requestId: "stop_disk_fail", reason: "磁盘故障急停" });
    expect(stopped.persisted).toBe(false);
    expect(stopped.stop.epoch).toBe(2); // corrupt/unreadable state already counts as stopped at epoch 1
    expect(stopped.affectedPolicyGenerations).toBe(1);

    const state = store.getGlobalStop();
    expect(state).toMatchObject({ epoch: 2, persistedKnown: false, reason: "磁盘故障急停" });
    expect(store.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale", globalStopEpoch: 2 });

    // Even a policy written with the in-memory epoch stays off while the stop state cannot be verified.
    const written = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: "gen_after01",
      input: put("shadow", { confirmExpansion: true }),
    });
    expect(written.policy.stopEpoch).toBe(2);
    expect(written.view.effectiveMode).toBe("off");
    expect(written.view.effectiveReason).toBe("stop_state_unverified");

    // A second stop-all keeps counting from the bumped in-memory epoch (never rolls back), still unpersisted.
    const second = store.stopAll({ requestId: "stop_disk_fail_2", reason: "继续急停" });
    expect(second.persisted).toBe(false);
    expect(second.stop.epoch).toBe(3);
    expect(store.getGlobalStop()).toMatchObject({ epoch: 3, persistedKnown: false });

    // Same requestId replays the original unpersisted result rather than bumping again.
    expect(store.stopAll({ requestId: "stop_disk_fail_2", reason: "继续急停" })).toEqual(second);
    expect(store.getGlobalStop().epoch).toBe(3);

    // Once the file path is writable again, a new stop persists at a higher epoch.
    rmSync(stopFile, { recursive: true, force: true });
    const third = store.stopAll({ requestId: "stop_persist_3", reason: "恢复后急停" });
    expect(third.persisted).toBe(true);
    expect(third.stop.epoch).toBe(4);
    expect(store.getGlobalStop()).toMatchObject({ epoch: 4, persistedKnown: true });
  });

  it("T27 disk write failure with a previously verified stop keeps the stop closed and reports persisted=false", () => {
    home = makeAgentHome("reprise-m8f-policy-");
    clock = makeClock(T0);
    const stopDir = path.join(home.home, "stopdir2");
    mkdirSync(stopDir, { recursive: true });
    const stopFile = path.join(stopDir, "stop-all.json");
    const store = new PolicyStore({ agentHome: home.home, workspaceId: WS, now: clock.now, stopFilePath: stopFile });
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { confirmExpansion: true }),
    });
    const first = store.stopAll({ requestId: "stop_ok", reason: "首次急停" });
    expect(first.persisted).toBe(true);
    expect(first.stop.epoch).toBe(1);
    expect(store.getGlobalStop()).toMatchObject({ epoch: 1, persistedKnown: true });

    // Replace the file with a directory so the next rename fails.
    rmSync(stopFile);
    mkdirSync(stopFile);
    const second = store.stopAll({ requestId: "stop_fail", reason: "第二次急停" });
    expect(second.persisted).toBe(false);
    expect(second.stop.epoch).toBe(2);
    expect(store.getGlobalStop()).toMatchObject({ epoch: 2, persistedKnown: false });
    expect(store.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });
  });

  it("T27 corrupt stop file fails closed: epoch >= 1 unverified, policies off, new stop-all recovers", () => {
    const store = setup();
    store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { confirmExpansion: true }),
    });
    const stopFile = path.join(home!.home, "m8", WS, "experience", "stop-all.json");
    writeFileSync(stopFile, "{ definitely-not-json", "utf8");

    const state = store.getGlobalStop();
    expect(state.persistedKnown).toBe(false);
    expect(state.epoch).toBeGreaterThanOrEqual(1);
    expect(state.reason).toBe("stop_state_unreadable");
    expect(store.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });

    // A policy written with that epoch is still not effective until the state is verifiable.
    const written = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { expectedRevision: 1, confirmExpansion: true }),
    });
    expect(written.policy.stopEpoch).toBe(state.epoch);
    expect(written.view.effectiveMode).toBe("off");
    expect(written.view.effectiveReason).toBe("stop_state_unverified");

    // stopAll writes a valid file at epoch+1 → thereafter a confirmed PUT becomes effective.
    const recovered = store.stopAll({ requestId: "stop_recover", reason: "修复状态" });
    expect(recovered.persisted).toBe(true);
    expect(recovered.stop.epoch).toBe(state.epoch + 1);
    expect(store.getGlobalStop().persistedKnown).toBe(true);
    const reopened = store.putPolicy({
      workspaceId: WS,
      scenarioId: SCENARIO,
      scenarioGeneration: GEN,
      input: put("enabled", { expectedRevision: written.policy.revision, confirmExpansion: true }),
    });
    expect(reopened.view.effectiveMode).toBe("enabled");
  });

  it("T27 shared stopFilePath acts as a stop-all across workspaces", () => {
    home = makeAgentHome("reprise-m8f-policy-");
    clock = makeClock(T0);
    const sharedStop = path.join(home.home, "global-stop", "stop-all.json");
    const wsA = new PolicyStore({ agentHome: home.home, workspaceId: "ws_a", now: clock.now, stopFilePath: sharedStop });
    const wsB = new PolicyStore({ agentHome: home.home, workspaceId: "ws_b", now: clock.now, stopFilePath: sharedStop });
    wsA.putPolicy({ workspaceId: "ws_a", scenarioId: "ops", scenarioGeneration: GEN, input: put("enabled", { confirmExpansion: true }) });
    wsB.putPolicy({ workspaceId: "ws_b", scenarioId: "ops", scenarioGeneration: GEN, input: put("enabled", { confirmExpansion: true }) });
    expect(wsB.effectivePolicy(GEN, clock.now()).effectiveMode).toBe("enabled");

    wsA.stopAll({ requestId: "stop_shared", reason: "全局急停" });
    expect(wsA.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });
    expect(wsB.effectivePolicy(GEN, clock.now())).toMatchObject({ effectiveMode: "off", effectiveReason: "policy_stale" });
    expect(new PolicyStore({ agentHome: home.home, workspaceId: "ws_b", now: clock.now, stopFilePath: sharedStop }).getGlobalStop().epoch).toBe(1);
  });
});
