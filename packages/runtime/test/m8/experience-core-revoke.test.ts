import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { RuntimeError } from "../../src/errors.js";
import {
  buildReverseIndex,
  checkVersionValidity,
  backupExperienceData,
  previewPurgeExperience,
  purgeExperience,
  restoreExperienceData,
  RevocationManager,
} from "../../src/experience/revoke.js";
import { ExperienceLifecycle, createIdFactory, type ExperienceScope } from "../../src/experience/lifecycle.js";
import { ExperienceStore } from "../../src/experience/store.js";
import {
  T0,
  admin,
  cleanup,
  fakeEvidence,
  makeEnv,
  makeEvidenceRef,
  makeProjectedSource,
  sampleBody,
  scopeOf,
} from "./experience-helpers.js";

const scope = scopeOf();

const evidenceRef = makeEvidenceRef({ id: "rel_origin", role: "origin", eventFamilyId: "evt_release_rel_origin" });
const resourceDep = { kind: "resource" as const, key: "scenario_prompt:ws_test:ops:system", expectedGeneration: "rev_2", expectedDigest: "digest_abc" };
const factDep = { kind: "fact" as const, key: "report.format", expectedGeneration: null, expectedDigest: "Markdown" };
const capabilityDep = { kind: "capability" as const, key: "read_incident_evidence", expectedGeneration: null, expectedDigest: null };
const grantDep = { kind: "grant" as const, key: "grant_1", expectedGeneration: null, expectedDigest: null };
const generationDep = { kind: "scenario_generation" as const, key: "ops:gen_test_1", expectedGeneration: "gen_test_1", expectedDigest: null };

const spec = {
  taskKinds: ["incident_attribution" as const],
  requiredGroups: [["上线", "发布", "部署"], ["报错", "错误", "异常"]],
  supportingTerms: ["时间窗"],
  excludedIntents: ["rewrite", "translate"] as const,
  requiredCapabilities: ["read_incident_evidence"],
};

function cal(versionId: string, digest: string): import("@reprise-lab/protocol").CalibrationResult {
  return {
    calibrationRef: `cal_${versionId}`,
    versionId,
    digest,
    structureAllowed: true,
    complete: true,
    checks: [
      { name: "paraphrases", passed: true, reasonCode: null, detail: "ok" },
      { name: "distractors", passed: true, reasonCode: null, detail: "ok" },
    ],
    reasonCodes: [],
    missing: [],
    nextAction: null,
    replay: [],
  };
}

async function createManual(env: ReturnType<typeof makeEnv>, opts: {
  requestId: string;
  methodKey: string;
  body?: typeof sampleBody;
  evidenceRefs?: typeof evidenceRef[];
  dependencyRefs?: Array<typeof resourceDep | typeof factDep | typeof capabilityDep | typeof grantDep | typeof generationDep>;
}) {
  return await env.lifecycle.createExperience(scope, {
    requestId: opts.requestId,
    family: "incident_attribution",
    methodKey: opts.methodKey,
    body: opts.body ?? sampleBody,
    matchSpec: { ...spec, excludedIntents: [...spec.excludedIntents] },
    evidenceRefs: opts.evidenceRefs ?? [],
    dependencyRefs: opts.dependencyRefs ?? [],
    author: admin,
  });
}

async function driveToActive(env: ReturnType<typeof makeEnv>, expId: string, versionId: string, digest: string) {
  const c = await env.lifecycle.recordCalibration(scope, expId, {
    requestId: `cal_${versionId}`,
    versionId,
    digest,
    result: cal(versionId, digest),
    actor: admin,
  });
  const experimentId = `xexp_${versionId}`;
  const receiptId = `rcp_${versionId}`;
  const started = await env.lifecycle.startTesting(scope, expId, {
    requestId: `start_${versionId}`,
    expectedRevision: c.revision,
    versionId,
    digest,
    experimentId,
    actor: admin,
  });
  const finished = await env.lifecycle.finishTesting(scope, expId, {
    requestId: `finish_${versionId}`,
    expectedRevision: started.revision,
    versionId,
    experimentId,
    receiptId,
    passed: true,
    actor: admin,
  });
  return await env.lifecycle.approve(scope, expId, {
    requestId: `approve_${versionId}`,
    expectedRevision: finished.revision,
    versionId,
    digest,
    experimentRef: receiptId,
    reviewerRef: "reviewer_1",
    actor: admin,
  });
}

describe("E04 reverse index + dependency invalidation", () => {
  it("T18 buildReverseIndex maps source / resource / fact / grant / capability / generation to affected versions", async () => {
    const env = makeEnv();
    try {
      const a = await createManual(env, {
        requestId: "r_a",
        methodKey: "compare.actual_deployments",
        evidenceRefs: [{ ...evidenceRef, grantRef: "grant_1" }],
        dependencyRefs: [resourceDep, factDep, capabilityDep, grantDep, generationDep],
      });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      const b = await createManual(env, { requestId: "r_b", methodKey: "compare.other" });
      const index = buildReverseIndex(env.store);
      expect(index.bySource.get("release:rel_origin")?.map((r) => r.versionId)).toEqual([a.versionId]);
      expect(index.byResource.get(resourceDep.key)?.map((r) => r.experienceId)).toEqual([a.experienceId]);
      expect(index.byFact.get("report.format")?.map((r) => r.versionId)).toEqual([a.versionId]);
      expect(index.byGrant.get("grant_1")?.map((r) => r.versionId).sort()).toEqual([a.versionId]);
      expect(index.byCapability.get("read_incident_evidence")?.map((r) => r.versionId)).toEqual([a.versionId]);
      expect(index.byScenarioGeneration.get("ops:gen_test_1")?.map((r) => r.versionId).sort()).toEqual([a.versionId, b.versionId].sort());
      expect(index.bySource.get("release:rel_origin")![0]!.state).toBe("active");
      // Workspace filter: another workspace yields an empty index.
      expect(buildReverseIndex(env.store, "ws_other").bySource.size).toBe(0);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 recordDependencyInvalidation persists epoch, stales affected usable versions, emits events and clears caches", async () => {
    const env = makeEnv();
    try {
      const invalidations: Array<{ workspaceId: string; scenarioGeneration: string }> = [];
      const manager = new RevocationManager({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now, onInvalidate: (i) => invalidations.push(i) });
      const a = await createManual(env, {
        requestId: "r_a",
        methodKey: "compare.actual_deployments",
        evidenceRefs: [evidenceRef],
        dependencyRefs: [resourceDep, factDep, capabilityDep, grantDep],
      });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      const b = await createManual(env, { requestId: "r_b", methodKey: "compare.unrelated" });
      // Draft versions are not affected by invalidation (only usable/in-review states stale).
      const draft = await createManual(env, { requestId: "r_draft", methodKey: "compare.draft_dep", dependencyRefs: [resourceDep] });

      const res = await manager.recordDependencyInvalidation({ scenarioGeneration: "gen_test_1", kind: "resource", key: resourceDep.key, reason: "resource_replaced", generation: "rev_3" });
      expect(res.invalidationEpoch).toBe(1);
      expect(res.affected).toEqual([{ experienceId: a.experienceId, versionId: a.versionId }]);
      expect(res.staleVersionIds).toEqual([a.versionId]);
      let manifest = env.store.loadManifest("gen_test_1")!;
      expect(manifest.experiences[a.experienceId]!.versions[a.versionId]!.state).toBe("stale");
      expect(manifest.experiences[a.experienceId]!.versions[a.versionId]!.reasonCodes).toEqual(["resource_replaced"]);
      expect(manifest.experiences[a.experienceId]!.activeVersionId).toBeNull();
      expect(manifest.experiences[b.experienceId]!.versions[b.versionId]!.state).toBe("draft");
      expect(manifest.experiences[draft.experienceId]!.versions[draft.versionId]!.state).toBe("draft");
      const list = env.store.readInvalidations("gen_test_1");
      expect(list.invalidationEpoch).toBe(1);
      expect(list.entries).toHaveLength(1);
      expect(list.entries[0]).toMatchObject({ kind: "resource", key: resourceDep.key, reason: "resource_replaced", generation: "rev_3" });
      expect(env.store.readEvents("gen_test_1").some((e) => e.to === "stale" && e.reasonCode === "resource_replaced")).toBe(true);
      expect(invalidations).toHaveLength(1);

      // Invalidation is durable: a second invalidation bumps the epoch.
      const res2 = await manager.recordDependencyInvalidation({ scenarioGeneration: "gen_test_1", kind: "fact", key: "report.format", reason: "fact_changed" });
      expect(res2.invalidationEpoch).toBe(2);
      // Source invalidation picks up evidence source refs.
      const c = await createManual(env, { requestId: "r_c", methodKey: "compare.source_dep", evidenceRefs: [evidenceRef] });
      await driveToActive(env, c.experienceId, c.versionId, c.digest);
      const res3 = await manager.recordDependencyInvalidation({ scenarioGeneration: "gen_test_1", kind: "source", key: "release:rel_origin", reason: "source_deleted" });
      expect(res3.invalidationEpoch).toBe(3);
      manifest = env.store.loadManifest("gen_test_1")!;
      expect(manifest.experiences[c.experienceId]!.versions[c.versionId]!.state).toBe("stale");
      expect(manifest.experiences[c.experienceId]!.activeVersionId).toBeNull();
      expect(env.store.readInvalidations("gen_test_1").invalidationEpoch).toBe(3);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });
});

describe("E04 revocation, restore replay and validity", () => {
  it("T18 revoke is irreversible via lifecycle, durable in the revocation list, and marks in-flight experiments invalid", async () => {
    const env = makeEnv();
    try {
      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef] });
      const c = await env.lifecycle.recordCalibration(scope, a.experienceId, { requestId: "cal_a", versionId: a.versionId, digest: a.digest, result: cal(a.versionId, a.digest), actor: admin });
      await env.lifecycle.startTesting(scope, a.experienceId, {
        requestId: "start_a",
        expectedRevision: c.revision,
        versionId: a.versionId,
        digest: a.digest,
        experimentId: "xexp_inflight",
        actor: admin,
      });
      expect(env.store.getExperiment("xexp_inflight")?.state).toBe("in_flight");
      const revoked = await env.lifecycle.revoke(scope, a.experienceId, {
        requestId: "revoke_a",
        versionId: a.versionId,
        reason: "harmful_method",
        actor: admin,
      });
      expect(revoked.state).toBe("revoked");
      const manifest = env.store.loadManifest("gen_test_1")!;
      expect(manifest.revokeEpoch).toBe(1);
      expect(manifest.experiences[a.experienceId]!.versions[a.versionId]!.state).toBe("revoked");
      expect(manifest.experiences[a.experienceId]!.workingVersionId).toBeNull();
      const list = env.store.readRevocations("gen_test_1");
      expect(list.entries).toEqual([expect.objectContaining({ experienceId: a.experienceId, versionId: a.versionId, reason: "harmful_method", requestId: "revoke_a" })]);
      // In-flight experiment loses eligibility (binding invalid, receipt ref kept in meta).
      expect(env.store.getExperiment("xexp_inflight")?.state).toBe("invalid");
      expect(manifest.experiences[a.experienceId]!.meta[a.versionId]!.invalidatedReceipts).toContain("xexp_inflight");
      // Revoked is irreversible: revoke again and resume are rejected.
      const again = await env.lifecycle.revoke(scope, a.experienceId, { requestId: "revoke_a2", versionId: a.versionId, reason: "x", actor: admin }).catch((e) => e);
      expect(again).toBeInstanceOf(RuntimeError);
      expect((again as RuntimeError).details.reasonCode).toBe("already_revoked");
      const resume = await env.lifecycle.resume(scope, a.experienceId, { requestId: "resume_a", expectedRevision: manifest.experiences[a.experienceId]!.revision, versionId: a.versionId, actor: admin }).catch((e) => e);
      expect(resume).toBeInstanceOf(RuntimeError);
      // Only revise creates a new draft from a revoked version.
      const revised = await env.lifecycle.revise(scope, a.experienceId, {
        requestId: "revise_revoked",
        expectedRevision: manifest.experiences[a.experienceId]!.revision,
        parentVersionId: a.versionId,
        parentDigest: a.digest,
        body: sampleBody,
        matchSpec: { ...spec, excludedIntents: [...spec.excludedIntents] },
        evidenceRefs: [],
        author: admin,
      });
      expect(revised.state).toBe("draft");
      expect(revised.versionId).not.toBe(a.versionId);
      expect(revised.digest).not.toBe(a.digest);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 restored old backup replays revocation + invalidation: cards never revive and need fresh approval", async () => {
    const env = makeEnv();
    const backupDir = path.join(env.dir, "backup-snapshot");
    try {
      const invalidated: string[] = [];
      const manager = new RevocationManager({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now, onInvalidate: (i) => invalidated.push(i.scenarioGeneration) });
      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef], dependencyRefs: [resourceDep] });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      const b = await createManual(env, { requestId: "r_b", methodKey: "compare.fact_card", dependencyRefs: [factDep] });
      await driveToActive(env, b.experienceId, b.versionId, b.digest);
      // Backup while both are active.
      backupExperienceData(env.store, backupDir);

      // After backup: revoke A, invalidate B's fact dependency.
      await manager.recordRevocation({ scenarioGeneration: "gen_test_1", experienceId: a.experienceId, versionId: a.versionId, reason: "retracted" });
      await manager.recordDependencyInvalidation({ scenarioGeneration: "gen_test_1", kind: "fact", key: "report.format", reason: "fact_changed" });
      expect(env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]!.versions[a.versionId]!.state).toBe("revoked");
      expect(env.store.loadManifest("gen_test_1")!.experiences[b.experienceId]!.versions[b.versionId]!.state).toBe("stale");

      // Simulate restore of the old backup (old manifest says both are active).
      restoreExperienceData(env.store, backupDir);
      let restored = env.store.loadManifest("gen_test_1")!;
      expect(restored.experiences[a.experienceId]!.versions[a.versionId]!.state).toBe("active");
      expect(restored.experiences[b.experienceId]!.versions[b.versionId]!.state).toBe("active");

      // Restart: new store + manager replay revocation/invalidation lists before use.
      const store2 = new ExperienceStore({ agentHome: env.dir, workspaceId: "ws_test", now: env.clock.now });
      store2.init();
      const lifecycle2 = new ExperienceLifecycle({ store: store2, now: env.clock.now, idFactory: createIdFactory("r2") });
      const manager2 = new RevocationManager({ store: store2, lifecycle: lifecycle2, now: env.clock.now, onInvalidate: (i) => invalidated.push(i.scenarioGeneration) });
      const replay = await manager2.replayOnRestore();
      expect(replay.revocationsApplied).toBe(1);
      expect(replay.invalidationsApplied).toBe(1);
      restored = store2.loadManifest("gen_test_1")!;
      expect(restored.experiences[a.experienceId]!.versions[a.versionId]!.state).toBe("revoked");
      expect(restored.experiences[a.experienceId]!.activeVersionId).toBeNull();
      expect(restored.experiences[b.experienceId]!.versions[b.versionId]!.state).toBe("stale");
      expect(restored.experiences[b.experienceId]!.activeVersionId).toBeNull();
      expect(restored.revokeEpoch).toBeGreaterThanOrEqual(1);
      // Replay is idempotent.
      const replayAgain = await manager2.replayOnRestore();
      expect(replayAgain.revocationsApplied).toBe(0);
      expect(replayAgain.invalidationsApplied).toBe(0);

      // Same content with a new revision requires new approval (draft again, no inherited qualification).
      const revised = await lifecycle2.revise(scope, a.experienceId, {
        requestId: "revise_after_restore",
        expectedRevision: restored.experiences[a.experienceId]!.revision,
        parentVersionId: a.versionId,
        parentDigest: a.digest,
        body: sampleBody,
        matchSpec: { ...spec, excludedIntents: [...spec.excludedIntents] },
        evidenceRefs: [evidenceRef],
        author: admin,
      });
      expect(revised.state).toBe("draft");
      expect(revised.digest).not.toBe(a.digest);
      const after = store2.loadManifest("gen_test_1")!.experiences[a.experienceId]!;
      expect(after.activeVersionId).toBeNull();
      expect(after.versions[a.versionId]!.state).toBe("revoked");
      expect(after.versions[revised.versionId]!.state).toBe("draft");
      // A new draft created after the invalidation timestamp is not staled by the old invalidation.
      const fresh = await lifecycle2.createExperience(scope, {
        requestId: "fresh_after_invalidation",
        family: "incident_attribution",
        methodKey: "compare.fact_card",
        body: sampleBody,
        matchSpec: { ...spec, excludedIntents: [...spec.excludedIntents] },
        dependencyRefs: [factDep],
        author: admin,
      });
      const replayed = await manager2.replayOnRestore();
      expect(replayed.invalidationsApplied).toBe(0);
      const freshExp = store2.loadManifest("gen_test_1")!.experiences[fresh.experienceId]!;
      expect(freshExp.versions[fresh.versionId]!.state).toBe("draft");
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 checkVersionValidity is authoritative per request: expiry, revoked, dependency, capability, evidence failure, timeout", async () => {
    const env = makeEnv();
    try {
      const created = await createManual(env, {
        requestId: "r_v",
        methodKey: "compare.actual_deployments",
        evidenceRefs: [evidenceRef],
        dependencyRefs: [resourceDep, factDep, capabilityDep, grantDep, generationDep],
      });
      await driveToActive(env, created.experienceId, created.versionId, created.digest);
      const version = env.store.readVersion(created.experienceId, created.versionId)!;
      const experience = { id: created.experienceId, workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", family: "incident_attribution" as const, methodKey: "compare.actual_deployments" };
      const fake = fakeEvidence({ "release:rel_origin": { status: "verified", source: makeProjectedSource({ id: "rel_origin" }) } });
      const baseInput = {
        version,
        experience,
        state: "active" as const,
        scope: { workspaceId: "ws_test", scenarioId: "ops", scenarioGeneration: "gen_test_1", channel: "web" as const },
        now: T0 + 10,
        evidence: fake.provider,
        resourceStatus: { [`resource:${resourceDep.key}`]: "rev_2" },
        factValues: { "fact:report.format": "Markdown" },
        grants: { grant_1: { validUntil: T0 + 5000 } },
        capabilities: ["read_incident_evidence"],
      };
      await expect(checkVersionValidity(baseInput)).resolves.toEqual({ valid: true, reason: null, detail: null });

      // Expiry boundary: now >= expiresAt.
      const expiring = { ...version, expiresAt: T0 + 100 };
      await expect(checkVersionValidity({ ...baseInput, version: expiring, now: T0 + 99 })).resolves.toMatchObject({ valid: true });
      await expect(checkVersionValidity({ ...baseInput, version: expiring, now: T0 + 100 })).resolves.toMatchObject({ valid: false, reason: "expired" });
      // Grant expiry.
      await expect(checkVersionValidity({ ...baseInput, now: T0 + 5000 })).resolves.toMatchObject({ valid: false, reason: "expired" });
      await expect(checkVersionValidity({ ...baseInput, grants: { grant_1: { validUntil: null, revoked: true } } })).resolves.toMatchObject({ valid: false, reason: "revoked" });
      await expect(checkVersionValidity({ ...baseInput, grants: {} })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });

      // Review state.
      await expect(checkVersionValidity({ ...baseInput, state: "revoked" })).resolves.toMatchObject({ valid: false, reason: "revoked" });
      await expect(checkVersionValidity({ ...baseInput, state: "stale" })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });
      await expect(checkVersionValidity({ ...baseInput, state: "paused" })).resolves.toMatchObject({ valid: false, reason: "not_active" });
      await expect(checkVersionValidity({ ...baseInput, state: "draft" })).resolves.toMatchObject({ valid: false, reason: "not_active" });
      // Scope mismatch.
      await expect(checkVersionValidity({ ...baseInput, scope: { ...baseInput.scope, scenarioGeneration: "gen_test_2" } })).resolves.toMatchObject({ valid: false, reason: "scope_unresolved" });

      // Dependency drift without any event: resource rolled back (rev_3) still excludes at request time.
      await expect(checkVersionValidity({ ...baseInput, resourceStatus: { [`resource:${resourceDep.key}`]: "rev_3" } })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });
      await expect(checkVersionValidity({ ...baseInput, resourceStatus: {} })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });
      await expect(checkVersionValidity({ ...baseInput, factValues: { "fact:report.format": "CSV" } })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });
      await expect(checkVersionValidity({ ...baseInput, factValues: {} })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });
      await expect(checkVersionValidity({ ...baseInput, capabilities: [] })).resolves.toMatchObject({ valid: false, reason: "capability_missing" });

      // Evidence re-read failures are fail closed -> evidence_unknown (skip card, never throw).
      fake.entries.set("release:rel_origin", { status: "stale" });
      await expect(checkVersionValidity(baseInput)).resolves.toMatchObject({ valid: false, reason: "evidence_unknown" });
      fake.entries.set("release:rel_origin", { status: "unavailable" });
      await expect(checkVersionValidity(baseInput)).resolves.toMatchObject({ valid: false, reason: "evidence_unknown" });
      fake.entries.set("release:rel_origin", { status: "forbidden" });
      await expect(checkVersionValidity(baseInput)).resolves.toMatchObject({ valid: false, reason: "evidence_unknown" });
      fake.entries.set("release:rel_origin", { throwError: true });
      await expect(checkVersionValidity(baseInput)).resolves.toMatchObject({ valid: false, reason: "evidence_unknown" });
      fake.entries.set("release:rel_origin", { hang: true });
      await expect(checkVersionValidity({ ...baseInput, timeoutMs: 15 })).resolves.toMatchObject({ valid: false, reason: "evidence_unknown" });

      // Rollback with delayed event: provider says rolled back, resource generation mismatch -> never valid.
      fake.entries.set("release:rel_origin", { status: "verified", source: makeProjectedSource({ id: "rel_origin" }) });
      await expect(checkVersionValidity({ ...baseInput, resourceStatus: { [`resource:${resourceDep.key}`]: "rev_3" } })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });

      // Source deleted → invalidation stales the manifest version; validity then reports revoked/stale.
      const manager = new RevocationManager({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now });
      await manager.recordDependencyInvalidation({ scenarioGeneration: "gen_test_1", kind: "source", key: "release:rel_origin", reason: "source_deleted" });
      expect(env.store.loadManifest("gen_test_1")!.experiences[created.experienceId]!.versions[created.versionId]!.state).toBe("stale");
      await expect(checkVersionValidity({ ...baseInput, state: "stale" })).resolves.toMatchObject({ valid: false, reason: "dependency_changed" });
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });
});

describe("E04 purge (preview, resumable removal, tombstones)", () => {
  it("T18 preview lists targets, retained tombstones and retained releases; purge revokes first, removes content, keeps content-free tombstone + releases", async () => {
    const env = makeEnv();
    try {
      const invalidated: string[] = [];
      // An independent release record outside the experience tree must never be removed.
      const releaseDir = path.join(env.dir, "evals", "versions", "releases");
      mkdirSync(releaseDir, { recursive: true });
      writeFileSync(path.join(releaseDir, "rel_origin.json"), JSON.stringify({ id: "rel_origin" }));

      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef], dependencyRefs: [resourceDep] });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      // Extraction record + calibration receipt + experiment binding exist for this version.
      env.store.writeExtraction("a".repeat(32), {
        schemaVersion: 1,
        key: "a".repeat(32),
        workspaceId: "ws_test",
        scenarioId: "ops",
        scenarioGeneration: "gen_test_1",
        originReleaseId: "rel_origin",
        sourceRevision: "rev_2",
        methodKey: "compare.actual_deployments",
        extractorVersion: "m8-extractor-1",
        experienceId: a.experienceId,
        versionId: a.versionId,
        digest: a.digest,
        mergeSuggested: false,
        createdAt: T0,
      });
      expect(env.store.getCalibration(`cal_${a.versionId}`)).not.toBeNull();
      expect(env.store.listExperiments("gen_test_1")).toHaveLength(1);

      const preview = await previewPurgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId);
      expect(preview.experienceId).toBe(a.experienceId);
      expect(preview.targets.map((t) => t.versionId)).toEqual([a.versionId]);
      expect(preview.targets[0]).toMatchObject({ state: "active", title: sampleBody.title, digest: a.digest });
      expect(preview.retainedReleases).toEqual(["rel_origin"]);
      expect(preview.retained.length).toBeGreaterThan(0);
      expect(preview.previewRef).toMatch(/^pp_/);
      expect(preview.expiresAt).toBeGreaterThan(T0);

      const result = await purgeExperience(
        { store: env.store, lifecycle: env.lifecycle, now: env.clock.now, onInvalidate: (i) => invalidated.push(i.experienceId) },
        a.experienceId,
        { requestId: "purge_1", actor: admin },
      );
      expect(result).toMatchObject({ experienceId: a.experienceId, revoked: true, removedVersionIds: [a.versionId], remainingVersionIds: [], complete: true, nextAction: null });
      expect(invalidated).toEqual([a.experienceId]);
      // Revoked first, history remains content-free.
      const events = env.store.readEvents("gen_test_1");
      expect(events.some((e) => e.versionId === a.versionId && e.to === "revoked")).toBe(true);
      expect(env.store.readRevocations("gen_test_1").entries.some((e) => e.versionId === a.versionId && e.reason === "purge")).toBe(true);
      // Content removed: version file, calibration receipt, experiment binding, extraction record, card dir.
      expect(env.store.versionExists(a.experienceId, a.versionId)).toBe(false);
      expect(existsSync(path.join(env.store.cardsDir, a.experienceId))).toBe(false);
      expect(env.store.getCalibration(`cal_${a.versionId}`)).toBeNull();
      expect(env.store.listExperiments("gen_test_1")).toHaveLength(0);
      expect(env.store.listExtractions()).toHaveLength(0);
      // Manifest no longer has the experience; tombstone is minimal and content-free.
      expect(env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]).toBeUndefined();
      const tombstone = env.store.readTombstone(a.experienceId)!;
      expect(tombstone.purgedVersionIds).toEqual([a.versionId]);
      expect(tombstone.retainedReleases).toEqual(["rel_origin"]);
      const tombstoneText = readFileSync(path.join(env.store.tombstonesDir, `${a.experienceId}.json`), "utf8");
      expect(tombstoneText).not.toContain(sampleBody.title);
      expect(tombstoneText).not.toContain("核对环境");
      // Independent release record untouched.
      expect(readFileSync(path.join(releaseDir, "rel_origin.json"), "utf8")).toBe(JSON.stringify({ id: "rel_origin" }));
      // Operation receipt exists and is content-free; purge events contain no body.
      expect(env.store.getReceipt("purge_1", "gen_test_1")?.command).toBe("purge");
      expect(existsSync(path.join(env.store.purgesDir))).toBe(true);
      const eventsText = JSON.stringify(env.store.readEvents("gen_test_1"));
      expect(eventsText).not.toContain(sampleBody.title);
      // Idempotent retry with same requestId + payload returns the same result; different payload conflicts.
      const again = await purgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_1", actor: admin, scope });
      expect(again).toEqual(result);
      const conflict = await purgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_1", actor: admin, scope, versionIds: [a.versionId] }).catch((e) => e);
      expect(conflict).toBeInstanceOf(RuntimeError);
      expect((conflict as RuntimeError).details.reasonCode).toBe("request_conflict");
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 interrupted purge: targets stay unreadable, retry with the same requestId resumes and completes", async () => {
    const env = makeEnv();
    try {
      let failOnDelete = true;
      const lifecycle = new ExperienceLifecycle({
        store: env.store,
        now: env.clock.now,
        idFactory: createIdFactory("purge"),
        purgeHooks: {
          beforeDeleteVersionFile: (_expId, versionId) => {
            if (failOnDelete) {
              failOnDelete = false;
              throw new Error(`simulated interruption before deleting ${versionId}`);
            }
          },
        },
      });
      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef] });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);

      const failed = await purgeExperience({ store: env.store, lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_resume", actor: admin }).catch((e) => e);
      expect(failed).toBeInstanceOf(Error);
      // Interruption happened after the manifest swap: the card is already unreachable.
      expect(env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]).toBeUndefined();
      expect(await lifecycle.getExperienceView({ workspaceId: "ws_test", scenarioGeneration: "gen_test_1" }, a.experienceId)).toBeNull();
      expect(env.store.getReceipt("purge_resume", "gen_test_1")).toBeNull();
      // Intent is persisted as in_progress; the tombstone exists; file still on disk awaiting deletion.
      const intent = env.store.readPurgeRecord("purge_resume")!;
      expect(intent.status).toBe("in_progress");
      expect(intent.targets).toEqual([a.versionId]);
      expect(env.store.readTombstone(a.experienceId)?.purgedVersionIds).toEqual([a.versionId]);
      expect(env.store.versionExists(a.experienceId, a.versionId)).toBe(true);

      // Retry (same requestId): resumes from intent, deletes remaining files, completes.
      const resumed = await purgeExperience({ store: env.store, lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_resume", actor: admin });
      expect(resumed.complete).toBe(true);
      expect(resumed.remainingVersionIds).toEqual([]);
      expect(resumed.removedVersionIds).toEqual([a.versionId]);
      expect(resumed.revoked).toBe(true);
      expect(env.store.versionExists(a.experienceId, a.versionId)).toBe(false);
      expect(existsSync(path.join(env.store.cardsDir, a.experienceId))).toBe(false);
      expect(env.store.readPurgeRecord("purge_resume")!.status).toBe("complete");
      expect(env.store.getReceipt("purge_resume", "gen_test_1")?.command).toBe("purge");
      // Retry once more is a no-op returning the stored receipt.
      const third = await purgeExperience({ store: env.store, lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_resume", actor: admin });
      expect(third).toEqual(resumed);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 partial purge by versionIds removes only the selected version and keeps the rest", async () => {
    const env = makeEnv();
    try {
      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef] });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      const exp = env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]!;
      const v2 = await env.lifecycle.revise(scope, a.experienceId, {
        requestId: "rev_v2",
        expectedRevision: exp.revision,
        parentVersionId: a.versionId,
        parentDigest: a.digest,
        body: { ...sampleBody, title: "第二版保留草稿" },
        matchSpec: { ...spec, excludedIntents: [...spec.excludedIntents] },
        evidenceRefs: [evidenceRef],
        author: admin,
      });
      const preview = await previewPurgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId, { versionIds: [a.versionId] });
      expect(preview.targets.map((t) => t.versionId)).toEqual([a.versionId]);
      expect(preview.targets[0]!.state).toBe("active");

      const result = await purgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId, {
        requestId: "purge_partial",
        versionIds: [a.versionId],
        actor: admin,
      });
      expect(result).toMatchObject({ revoked: true, removedVersionIds: [a.versionId], remainingVersionIds: [], complete: true });
      const manifest = env.store.loadManifest("gen_test_1")!;
      const after = manifest.experiences[a.experienceId]!;
      expect(after.versions[a.versionId]).toBeUndefined();
      expect(after.versions[v2.versionId]!.state).toBe("draft");
      expect(after.activeVersionId).toBeNull();
      expect(after.workingVersionId).toBe(v2.versionId);
      expect(env.store.versionExists(a.experienceId, a.versionId)).toBe(false);
      expect(env.store.versionExists(a.experienceId, v2.versionId)).toBe(true);
      const tombstone = env.store.readTombstone(a.experienceId)!;
      expect(tombstone.purgedVersionIds).toEqual([a.versionId]);
      // The remaining version is still serviceable (revise/calibrate works).
      const view = await env.lifecycle.getExperienceView({ workspaceId: "ws_test", scenarioGeneration: "gen_test_1" }, a.experienceId);
      expect(view!.versions.map((v) => v.versionId)).toEqual([v2.versionId]);
      // Unknown experience -> NOT_FOUND.
      const missing = await purgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, "exp_missing_1", { requestId: "purge_missing", scope }).catch((e) => e);
      expect(missing).toBeInstanceOf(RuntimeError);
      expect((missing as RuntimeError).code).toBe("NOT_FOUND");
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 restored backup + tombstone replay: a purged card cannot be revived from an older backup", async () => {
    const env = makeEnv();
    const backupDir = path.join(env.dir, "backup-before-purge");
    try {
      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef] });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      backupExperienceData(env.store, backupDir);
      const purged = await purgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_before_backup", actor: admin });
      expect(purged.complete).toBe(true);

      // Restore the older backup (manifest + cards) while preserving durable tombstones.
      restoreExperienceData(env.store, backupDir);
      expect(env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]!.versions[a.versionId]!.state).toBe("active");
      const manager = new RevocationManager({ store: env.store, now: env.clock.now });
      const replay = await manager.replayOnRestore();
      expect(replay.purgedApplied).toBe(1);
      expect(env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]).toBeUndefined();
      expect(env.store.versionExists(a.experienceId, a.versionId)).toBe(false);
      // Idempotent second replay.
      const again = await manager.replayOnRestore();
      expect(again.purgedApplied).toBe(0);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T18 archive-by-stale: revoked version content removed even when purge runs on already-revoked version", async () => {
    const env = makeEnv();
    try {
      const a = await createManual(env, { requestId: "r_a", methodKey: "compare.actual_deployments", evidenceRefs: [evidenceRef] });
      await driveToActive(env, a.experienceId, a.versionId, a.digest);
      await env.lifecycle.revoke(scope, a.experienceId, { requestId: "rev_a", versionId: a.versionId, reason: "retracted", actor: admin });
      const result = await purgeExperience({ store: env.store, lifecycle: env.lifecycle, now: env.clock.now }, a.experienceId, { requestId: "purge_after_revoke", actor: admin });
      expect(result.revoked).toBe(false);
      expect(result.complete).toBe(true);
      expect(env.store.versionExists(a.experienceId, a.versionId)).toBe(false);
      expect(env.store.loadManifest("gen_test_1")!.experiences[a.experienceId]).toBeUndefined();
      // Revocation list entry is durable and content-free.
      const revText = readFileSync(path.join(env.store.revocationsDir, "gen_test_1.json"), "utf8");
      expect(revText).toContain("retracted");
      expect(revText).not.toContain(sampleBody.title);
      rmSync(path.join(env.dir, "does-not-exist"), { recursive: true, force: true });
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });
});
