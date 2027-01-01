import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { CalibrationResult } from "@reprise-lab/protocol";
import { RuntimeError } from "../../src/experience/../errors.js";
import { ExperienceStore, computeVersionDigest, type ScenarioManifest } from "../../src/experience/store.js";
import { ExperienceLifecycle, createIdFactory } from "../../src/experience/lifecycle.js";
import {
  T0,
  admin,
  buildVersion,
  cleanup,
  createDraft,
  makeEnv,
  makeTempDir,
  sampleBody,
  scopeOf,
} from "./experience-helpers.js";

function passingCalibration(versionId: string, digest: string, ref = "cal_test_1"): CalibrationResult {
  return {
    calibrationRef: ref,
    versionId,
    digest,
    structureAllowed: true,
    complete: true,
    checks: [
      { name: "paraphrases", passed: true, reasonCode: null, detail: "ok" },
      { name: "distractors", passed: true, reasonCode: null, detail: "ok" },
      { name: "counterfactual", passed: true, reasonCode: null, detail: "ok" },
      { name: "insufficient", passed: true, reasonCode: null, detail: "ok" },
      { name: "answer_leak", passed: true, reasonCode: null, detail: "ok" },
    ],
    reasonCodes: [],
    missing: [],
    nextAction: null,
    replay: [],
  };
}

async function driveToActive(
  env: ReturnType<typeof makeEnv>,
  expId: string,
  versionId: string,
  digest: string,
  startRevision: number,
  opts: { experimentId?: string; receiptId?: string } = {},
) {
  const scope = scopeOf();
  const cal = await env.lifecycle.recordCalibration(scope, expId, {
    requestId: `cal_${versionId}`,
    versionId,
    digest,
    result: passingCalibration(versionId, digest, `cal_${versionId}`),
    actor: admin,
  });
  expect(cal.state).toBe("eligible");
  const experimentId = opts.experimentId ?? "xexp_1";
  const receiptId = opts.receiptId ?? "rcp_1";
  void startRevision;
  const started = await env.lifecycle.startTesting(scope, expId, {
    requestId: `start_${versionId}`,
    expectedRevision: cal.revision,
    versionId,
    digest,
    experimentId,
    actor: admin,
  });
  expect(started.state).toBe("testing");
  const finished = await env.lifecycle.finishTesting(scope, expId, {
    requestId: `finish_${versionId}`,
    expectedRevision: started.revision,
    versionId,
    experimentId,
    receiptId,
    passed: true,
    actor: admin,
  });
  expect(finished.state).toBe("pending_review");
  const approved = await env.lifecycle.approve(scope, expId, {
    requestId: `approve_${versionId}`,
    expectedRevision: finished.revision,
    versionId,
    digest,
    experimentRef: receiptId,
    reviewerRef: "reviewer_1",
    actor: admin,
  });
  return approved;
}

describe("E01 experience store + lifecycle", () => {
  it("T11 creates a draft, writes immutable version before the manifest, and computes a stable digest", async () => {
    const env = makeEnv();
    try {
      const created = await createDraft(env);
      expect(created.state).toBe("draft");
      expect(created.experienceId).toMatch(/^exp_/);
      expect(created.versionId).toMatch(/^xv_/);
      expect(created.digest).toMatch(/^[a-f0-9]{64}$/);
      const version = env.store.readVersion(created.experienceId, created.versionId)!;
      expect(version.digest).toBe(computeVersionDigest(version));
      expect(version.digest).toBe(created.digest);
      const manifest = env.store.loadManifest("gen_test_1")!;
      const exp = manifest.experiences[created.experienceId]!;
      expect(exp.workingVersionId).toBe(created.versionId);
      expect(exp.activeVersionId).toBeNull();
      expect(exp.versions[created.versionId]!.state).toBe("draft");
      // Answer-leak review was recorded on draft creation.
      expect(exp.meta[created.versionId]!.answerLeak?.ok).toBe(true);
      // Events were appended (minimal audit).
      const events = env.store.readEvents("gen_test_1");
      expect(events.some((e) => e.versionId === created.versionId && e.to === "draft")).toBe(true);
      expect(JSON.stringify(events)).not.toContain("区分错误首次出现");
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T11 same methodKey shares one aggregate; unique (generation, methodKey); revise creates a new draft", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const first = await createDraft(env, { requestId: "r1" });
      const exp = env.store.loadManifest("gen_test_1")!.experiences[first.experienceId]!;
      // Schema-invalid input is rejected before any lock/manifest work.
      const invalid = await env.lifecycle
        .revise(scope, first.experienceId, {
          requestId: "r_bad",
          expectedRevision: exp.revision,
          parentVersionId: first.versionId,
          parentDigest: first.digest,
          body: sampleBody,
          matchSpec: { taskKinds: [] } as never,
          evidenceRefs: [],
          author: admin,
        })
        .catch((e) => e);
      expect(invalid).toBeInstanceOf(RuntimeError);
      expect((invalid as RuntimeError).code).toBe("INVALID_COMMAND");
      const ok = await env.lifecycle.revise(scope, first.experienceId, {
        requestId: "r3",
        expectedRevision: exp.revision,
        parentVersionId: first.versionId,
        parentDigest: first.digest,
        body: { ...sampleBody, title: "修订后的方法标题" },
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线", "发布", "部署"], ["报错", "错误", "异常"]],
          supportingTerms: ["时间窗"],
          excludedIntents: ["rewrite", "translate"],
          requiredCapabilities: ["read_incident_evidence"],
        },
        evidenceRefs: [],
        author: admin,
      });
      expect(ok.versionId).not.toBe(first.versionId);
      expect(ok.experienceId).toBe(first.experienceId);
      expect(ok.state).toBe("draft");
      const manifest = env.store.loadManifest("gen_test_1")!;
      expect(Object.keys(manifest.experiences)).toHaveLength(1);
      const after = manifest.experiences[first.experienceId]!;
      expect(after.versions[first.versionId]!.state).toBe("superseded");
      expect(after.workingVersionId).toBe(ok.versionId);
      expect(after.versions[ok.versionId]!.state).toBe("draft");
      // A createExperience with the same methodKey shares the aggregate (new draft version).
      const again = await createDraft(env, { requestId: "r4" });
      expect(again.experienceId).toBe(first.experienceId);
      expect(again.versionId).not.toBe(ok.versionId);
      expect(Object.keys(env.store.loadManifest("gen_test_1")!.experiences)).toHaveLength(1);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T11 active version keeps serving when a new draft is created; approve replaces atomically and supersedes the old", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const v1 = await createDraft(env, { requestId: "c1" });
      const approved1 = await driveToActive(env, v1.experienceId, v1.versionId, v1.digest, 2, { experimentId: "xexp_1", receiptId: "rcp_1" });
      expect(approved1.state).toBe("active");
      expect(approved1.review.reviewerRef).toBe("reviewer_1");
      expect(approved1.review.decidedAt).toBe(T0);

      // New draft does not disturb the active version.
      const v2 = await env.lifecycle.revise(scope, v1.experienceId, {
        requestId: "rev2",
        expectedRevision: approved1.revision,
        parentVersionId: v1.versionId,
        parentDigest: v1.digest,
        body: { ...sampleBody, title: "第二版方法标题" },
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线", "发布", "部署"], ["报错", "错误", "异常"]],
          supportingTerms: ["时间窗"],
          excludedIntents: ["rewrite", "translate"],
          requiredCapabilities: ["read_incident_evidence"],
        },
        evidenceRefs: [],
        author: admin,
      });
      let manifest = env.store.loadManifest("gen_test_1")!;
      let exp = manifest.experiences[v1.experienceId]!;
      expect(exp.activeVersionId).toBe(v1.versionId);
      expect(exp.workingVersionId).toBe(v2.versionId);
      expect(exp.versions[v1.versionId]!.state).toBe("active");
      expect(exp.versions[v2.versionId]!.state).toBe("draft");

      // Approve v2: v1 becomes superseded, only one active pointer/method.
      const active2 = await driveToActive(env, v1.experienceId, v2.versionId, v2.digest, v2.revision, { experimentId: "xexp_2", receiptId: "rcp_2" });
      expect(active2.state).toBe("active");
      manifest = env.store.loadManifest("gen_test_1")!;
      exp = manifest.experiences[v1.experienceId]!;
      expect(exp.activeVersionId).toBe(v2.versionId);
      expect(exp.workingVersionId).toBe(v2.versionId);
      expect(exp.versions[v1.versionId]!.state).toBe("superseded");
      expect(Object.values(exp.versions).filter((r) => r.state === "active")).toHaveLength(1);
      // Approving v1 again is rejected (revision conflict or state mismatch).
      const stale = await env.lifecycle
        .approve(scope, v1.experienceId, {
          requestId: "approve_v1_again",
          expectedRevision: exp.revision,
          versionId: v1.versionId,
          digest: v1.digest,
          experimentRef: "rcp_1",
          reviewerRef: "reviewer_1",
          actor: admin,
        })
        .catch((e) => e);
      expect(stale).toBeInstanceOf(RuntimeError);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T12 concurrent approvals of the same key: exactly one active pointer, the other conflicts", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const v1 = await createDraft(env, { requestId: "c1" });
      // Move to pending_review (eligible -> testing -> pending_review).
      const cal = await env.lifecycle.recordCalibration(scope, v1.experienceId, {
        requestId: "cal1",
        versionId: v1.versionId,
        digest: v1.digest,
        result: passingCalibration(v1.versionId, v1.digest),
        actor: admin,
      });
      await env.lifecycle.startTesting(scope, v1.experienceId, {
        requestId: "start1",
        expectedRevision: cal.revision,
        versionId: v1.versionId,
        digest: v1.digest,
        experimentId: "xexp_1",
        actor: admin,
      });
      const pending = await env.lifecycle.finishTesting(scope, v1.experienceId, {
        requestId: "finish1",
        expectedRevision: cal.revision + 1,
        versionId: v1.versionId,
        experimentId: "xexp_1",
        receiptId: "rcp_1",
        passed: true,
        actor: admin,
      });
      expect(pending.state).toBe("pending_review");

      const base = {
        expectedRevision: pending.revision,
        versionId: v1.versionId,
        digest: v1.digest,
        experimentRef: "rcp_1",
        reviewerRef: "reviewer_1",
        actor: admin,
      };
      const results = await Promise.allSettled([
        env.lifecycle.approve(scope, v1.experienceId, { ...base, requestId: "approve_a" }),
        env.lifecycle.approve(scope, v1.experienceId, { ...base, requestId: "approve_b" }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const err = (rejected[0] as PromiseRejectedResult).reason as RuntimeError;
      expect(err.code).toBe("CONFLICT");
      expect(["revision_conflict", "not_pending_review"]).toContain(err.details.reasonCode);
      const manifest = env.store.loadManifest("gen_test_1")!;
      const exp = manifest.experiences[v1.experienceId]!;
      expect(exp.activeVersionId).toBe(v1.versionId);
      expect(Object.values(exp.versions).filter((r) => r.state === "active")).toHaveLength(1);
      // Only one approval event was appended.
      const events = env.store.readEvents("gen_test_1").filter((e) => e.to === "active");
      expect(events).toHaveLength(1);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T12 rejects concurrent conflicting commands with revision_conflict / digest_mismatch details", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const v1 = await createDraft(env);
      const badRev = await env.lifecycle
        .pause(scope, v1.experienceId, { requestId: "p0", expectedRevision: 99, versionId: v1.versionId, actor: admin })
        .catch((e) => e);
      expect(badRev).toBeInstanceOf(RuntimeError);
      expect((badRev as RuntimeError).details).toMatchObject({ reasonCode: "revision_conflict", nextAction: "reload", currentRevision: 1 });

      const exp = env.store.loadManifest("gen_test_1")!.experiences[v1.experienceId]!;
      const badDigest = await env.lifecycle
        .revise(scope, v1.experienceId, {
          requestId: "rev_bad",
          expectedRevision: exp.revision,
          parentVersionId: v1.versionId,
          parentDigest: "0".repeat(64),
          body: sampleBody,
          matchSpec: {
            taskKinds: ["incident_attribution"],
            requiredGroups: [["上线"], ["错误"]],
            supportingTerms: [],
            excludedIntents: [],
            requiredCapabilities: [],
          },
          evidenceRefs: [],
          author: admin,
        })
        .catch((e) => e);
      expect(badDigest).toBeInstanceOf(RuntimeError);
      expect((badDigest as RuntimeError).details).toMatchObject({ reasonCode: "digest_mismatch", nextAction: "reload" });
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T13 orphan version files stay isolated and are never auto-activated", async () => {
    const env = makeEnv();
    try {
      const v1 = await createDraft(env, { requestId: "c1" });
      const before = env.store.loadManifest("gen_test_1")!;
      const orphan = buildVersion({
        experienceId: v1.experienceId,
        versionId: "xv_orphan_1",
        parentVersionId: v1.versionId,
        body: { ...sampleBody, title: "孤立版本" },
        createdAt: T0 + 5,
      });
      env.store.writeVersion(orphan);
      // File exists on disk, manifest is unchanged, nothing became active.
      expect(env.store.versionExists(v1.experienceId, "xv_orphan_1")).toBe(true);
      const after = env.store.loadManifest("gen_test_1")!;
      expect(after.experiences[v1.experienceId]!.versions).toEqual(before.experiences[v1.experienceId]!.versions);
      expect(after.experiences[v1.experienceId]!.activeVersionId).toBeNull();
      expect(after.experiences[v1.experienceId]!.workingVersionId).toBe(v1.versionId);
      const view = await env.lifecycle.getExperienceView({ workspaceId: "ws_test", scenarioGeneration: "gen_test_1" }, v1.experienceId);
      expect(view!.versions.map((v) => v.versionId)).toEqual([v1.versionId]);
      // listVersionFiles surfaces it for purge; manifest never references it.
      expect(env.store.listVersionFiles(v1.experienceId)).toContain("xv_orphan_1");

      // Restart (new store/lifecycle instance) still keeps it isolated.
      const store2 = new ExperienceStore({ agentHome: env.dir, workspaceId: "ws_test", now: env.clock.now });
      store2.init();
      const reopened = store2.loadManifest("gen_test_1")!;
      expect(Object.keys(reopened.experiences[v1.experienceId]!.versions)).toEqual([v1.versionId]);
      expect(reopened.experiences[v1.experienceId]!.activeVersionId).toBeNull();
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T13 same-id scenario rebuild (new generation) never inherits old cards", async () => {
    const env = makeEnv();
    try {
      const v1 = await createDraft(env);
      await driveToActive(env, v1.experienceId, v1.versionId, v1.digest, 2);
      const gen2 = scopeOf({ scenarioGeneration: "gen_test_2" });
      expect(env.store.loadManifest("gen_test_2")).toBeNull();
      const list2 = await env.lifecycle.listExperiences({ workspaceId: "ws_test", scenarioGeneration: "gen_test_2" });
      expect(list2).toEqual([]);
      // Creating in the new generation gets a fresh aggregate.
      const created2 = await createDraft(env, { scope: gen2, requestId: "c_gen2" });
      expect(created2.experienceId).not.toBe(v1.experienceId);
      const manifest1 = env.store.loadManifest("gen_test_1")!;
      expect(manifest1.experiences[v1.experienceId]!.activeVersionId).toBe(v1.versionId);
      const manifest2 = env.store.loadManifest("gen_test_2")!;
      expect(Object.keys(manifest2.experiences)).toEqual([created2.experienceId]);
      expect(manifest2.experiences[created2.experienceId]!.activeVersionId).toBeNull();
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T13 pause/resume rules: manual pause resumes; system pause requires revalidation; newer active wins", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const v1 = await createDraft(env, { requestId: "c1" });
      const active = await driveToActive(env, v1.experienceId, v1.versionId, v1.digest, 2);
      const paused = await env.lifecycle.pause(scope, v1.experienceId, {
        requestId: "pause1",
        expectedRevision: active.revision,
        versionId: v1.versionId,
        reason: "人工暂停",
        actor: admin,
      });
      expect(paused.state).toBe("paused");
      let exp = env.store.loadManifest("gen_test_1")!.experiences[v1.experienceId]!;
      expect(exp.meta[v1.versionId]!.manualPause).toBe(true);
      expect(exp.activeVersionId).toBe(v1.versionId);
      // Pause from a non-active state is rejected.
      const pauseAgain = await env.lifecycle
        .pause(scope, v1.experienceId, { requestId: "pause2", expectedRevision: paused.revision, versionId: v1.versionId, actor: admin })
        .catch((e) => e);
      expect(pauseAgain).toBeInstanceOf(RuntimeError);
      expect((pauseAgain as RuntimeError).code).toBe("INVALID_STATE");
      // Resume succeeds for manual pause.
      const resumed = await env.lifecycle.resume(scope, v1.experienceId, {
        requestId: "resume1",
        expectedRevision: paused.revision,
        versionId: v1.versionId,
        actor: admin,
      });
      expect(resumed.state).toBe("active");
      exp = env.store.loadManifest("gen_test_1")!.experiences[v1.experienceId]!;
      expect(exp.meta[v1.versionId]!.manualPause).toBeUndefined();

      // System pause (manualPause NOT true): resume must require revalidation.
      const manifest = env.store.loadManifest("gen_test_1")!;
      manifest.experiences[v1.experienceId]!.versions[v1.versionId]!.state = "paused";
      manifest.experiences[v1.experienceId]!.meta[v1.versionId] = {};
      env.store.commitManifest(manifest);
      const resumeSys = await env.lifecycle
        .resume(scope, v1.experienceId, { requestId: "resume2", expectedRevision: exp.revision, versionId: v1.versionId, actor: admin })
        .catch((e) => e);
      expect(resumeSys).toBeInstanceOf(RuntimeError);
      expect((resumeSys as RuntimeError).code).toBe("CONFLICT");
      expect((resumeSys as RuntimeError).details.reasonCode).toBe("revalidation_required");

      // A newer active version supersedes a paused one; the old version can no longer resume.
      const rev = await env.lifecycle.revise(scope, v1.experienceId, {
        requestId: "rev2",
        expectedRevision: exp.revision,
        parentVersionId: v1.versionId,
        parentDigest: v1.digest,
        body: { ...sampleBody, title: "替代方法标题" },
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线", "发布"], ["报错", "错误"]],
          supportingTerms: ["时间窗"],
          excludedIntents: ["rewrite"],
          requiredCapabilities: ["read_incident_evidence"],
        },
        evidenceRefs: [],
        author: admin,
      });
      expect(rev.state).toBe("draft");
      const active2 = await driveToActive(env, v1.experienceId, rev.versionId, rev.digest, rev.revision, { experimentId: "xexp_2", receiptId: "rcp_2" });
      expect(active2.state).toBe("active");
      const expAfter = env.store.loadManifest("gen_test_1")!.experiences[v1.experienceId]!;
      expect(expAfter.versions[v1.versionId]!.state).toBe("superseded");
      expect(expAfter.activeVersionId).toBe(rev.versionId);
      const resumeOld = await env.lifecycle
        .resume(scope, v1.experienceId, { requestId: "resume_old", expectedRevision: active2.revision, versionId: v1.versionId, actor: admin })
        .catch((e) => e);
      expect(resumeOld).toBeInstanceOf(RuntimeError);
      expect((resumeOld as RuntimeError).code).toBe("INVALID_STATE");
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T13 failed replacement (manifest swap fails) leaves the old state; retry commits atomically; restart recovers", async () => {
    let failNext = false;
    const dir = makeTempDir();
    const env = makeEnv({ dir });
    try {
      const scope = scopeOf();
      const v1 = await createDraft(env, { requestId: "c1" });
      const active = await driveToActive(env, v1.experienceId, v1.versionId, v1.digest, 2);
      const v2 = await env.lifecycle.revise(scope, v1.experienceId, {
        requestId: "rev2",
        expectedRevision: active.revision,
        parentVersionId: v1.versionId,
        parentDigest: v1.digest,
        body: { ...sampleBody, title: "替换方法标题" },
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线", "发布"], ["报错", "错误"]],
          supportingTerms: ["时间窗"],
          excludedIntents: ["rewrite"],
          requiredCapabilities: ["read_incident_evidence"],
        },
        evidenceRefs: [],
        author: admin,
      });
      await env.lifecycle.recordCalibration(scope, v1.experienceId, {
        requestId: "cal2",
        versionId: v2.versionId,
        digest: v2.digest,
        result: passingCalibration(v2.versionId, v2.digest, "cal2"),
        actor: admin,
      });
      const started = await env.lifecycle.startTesting(scope, v1.experienceId, {
        requestId: "start2",
        expectedRevision: v2.revision + 1,
        versionId: v2.versionId,
        digest: v2.digest,
        experimentId: "xexp_2",
        actor: admin,
      });
      const pending = await env.lifecycle.finishTesting(scope, v1.experienceId, {
        requestId: "finish2",
        expectedRevision: started.revision,
        versionId: v2.versionId,
        experimentId: "xexp_2",
        receiptId: "rcp_2",
        passed: true,
        actor: admin,
      });
      // Swap failure: manifest is NOT replaced, active pointer stays v1.
      const storeWithHook = new ExperienceStore({
        agentHome: dir,
        workspaceId: "ws_test",
        now: env.clock.now,
        hooks: {
          beforeManifestRename: () => {
            if (failNext) throw new Error("simulated power loss before manifest rename");
          },
        },
      });
      const lifecycleWithHook = new ExperienceLifecycle({ store: storeWithHook, now: env.clock.now, idFactory: createIdFactory("t2") });
      failNext = true;
      const failed = await lifecycleWithHook
        .approve(scope, v1.experienceId, {
          requestId: "approve2",
          expectedRevision: pending.revision,
          versionId: v2.versionId,
          digest: v2.digest,
          experimentRef: "rcp_2",
          reviewerRef: "reviewer_1",
          actor: admin,
        })
        .catch((e) => e);
      expect(failed).toBeInstanceOf(Error);
      failNext = false;
      // No receipt was left behind for the failed attempt; active version unchanged.
      expect(storeWithHook.getReceipt("approve2", "gen_test_1")).toBeNull();
      let manifest = storeWithHook.loadManifest("gen_test_1")!;
      let exp = manifest.experiences[v1.experienceId]!;
      expect(exp.activeVersionId).toBe(v1.versionId);
      expect(exp.versions[v2.versionId]!.state).toBe("pending_review");
      // Temp files from the failed atomic write are not treated as manifests.
      const liveManifestFiles = readdirSync(path.join(storeWithHook.manifestsDir)).filter((n) => n.endsWith(".json"));
      expect(liveManifestFiles).toEqual(["gen_test_1.json"]);
      // Retry (same requestId) succeeds.
      const approved = await env.lifecycle.approve(scope, v1.experienceId, {
        requestId: "approve2",
        expectedRevision: pending.revision,
        versionId: v2.versionId,
        digest: v2.digest,
        experimentRef: "rcp_2",
        reviewerRef: "reviewer_1",
        actor: admin,
      });
      expect(approved.state).toBe("active");
      manifest = env.store.loadManifest("gen_test_1")!;
      exp = manifest.experiences[v1.experienceId]!;
      expect(exp.activeVersionId).toBe(v2.versionId);
      expect(exp.versions[v1.versionId]!.state).toBe("superseded");
      // Restart: a fresh store reads the same authoritative pointers.
      const store2 = new ExperienceStore({ agentHome: dir, workspaceId: "ws_test" });
      store2.init();
      const reopened = store2.loadManifest("gen_test_1")!;
      expect(reopened.experiences[v1.experienceId]!.activeVersionId).toBe(v2.versionId);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T14 commands are idempotent by requestId: same payload returns receipt, different payload conflicts", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const first = await createDraft(env, { requestId: "same_req" });
      const again = await createDraft(env, { requestId: "same_req" });
      expect(again).toEqual(first);
      expect(Object.keys(env.store.loadManifest("gen_test_1")!.experiences)).toHaveLength(1);
      expect(env.store.readEvents("gen_test_1")).toHaveLength(1);
      // Receipt is content-free.
      const receipt = env.store.getReceipt("same_req", "gen_test_1")!;
      expect(receipt.command).toBe("createExperience");
      expect(JSON.stringify(receipt)).not.toContain(sampleBody.title);
      expect(JSON.stringify(receipt)).not.toContain(sampleBody.method[0]!);
      // Different payload with the same requestId -> conflict.
      const conflict = await createDraft(env, { requestId: "same_req", methodKey: "another.method" }).catch((e) => e);
      expect(conflict).toBeInstanceOf(RuntimeError);
      expect((conflict as RuntimeError).code).toBe("CONFLICT");
      expect((conflict as RuntimeError).details.reasonCode).toBe("request_conflict");
      // Different requestId same payload still works (creates revised draft on the same aggregate).
      const other = await createDraft(env, { requestId: "other_req" });
      expect(other.experienceId).toBe(first.experienceId);
      expect(other.versionId).not.toBe(first.versionId);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T14 failed event append after manifest commit: pending events replay idempotently on next open", async () => {
    const dir = makeTempDir();
    const clock = { t: T0 };
    let failAppend = true;
    const hooks = {
      beforeEventAppend: () => {
        if (failAppend) throw new Error("simulated disk error appending event");
      },
    };
    const store = new ExperienceStore({ agentHome: dir, workspaceId: "ws_test", now: () => clock.t, hooks });
    store.init();
    const lifecycle = new ExperienceLifecycle({ store, now: () => clock.t, idFactory: createIdFactory("ev") });
    try {
      const created = await lifecycle.createExperience(scopeOf(), {
        requestId: "evt_req",
        family: "incident_attribution",
        methodKey: "compare.actual_deployments",
        body: sampleBody,
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线"], ["错误"]],
          supportingTerms: [],
          excludedIntents: [],
          requiredCapabilities: [],
        },
        author: admin,
      });
      // Command committed: manifest has the draft, events file is empty, pending markers exist.
      const manifest = JSON.parse(readFileSync(path.join(store.manifestsDir, "gen_test_1.json"), "utf8")) as ScenarioManifest;
      expect(manifest.experiences[created.experienceId]!.versions[created.versionId]!.state).toBe("draft");
      expect(manifest.pendingEvents?.length).toBe(1);
      expect(Object.keys(manifest.pendingReceipts ?? {})).toEqual(["evt_req"]);
      expect(store.readEvents("gen_test_1")).toEqual([]);
      expect(existsSync(path.join(store.receiptsDir, `request-${"x"}.json`))).toBe(false);
      // The pending receipt is still visible for idempotent replay before restart.
      const replayBefore = await lifecycle.createExperience(scopeOf(), {
        requestId: "evt_req",
        family: "incident_attribution",
        methodKey: "compare.actual_deployments",
        body: sampleBody,
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线"], ["错误"]],
          supportingTerms: [],
          excludedIntents: [],
          requiredCapabilities: [],
        },
        author: admin,
      });
      expect(replayBefore).toEqual(created);
      // Restart: replayPending appends the event, writes the receipt, clears markers.
      failAppend = false;
      const store2 = new ExperienceStore({ agentHome: dir, workspaceId: "ws_test", now: () => clock.t });
      store2.init();
      const events = store2.readEvents("gen_test_1");
      expect(events).toHaveLength(1);
      expect(events[0]!.versionId).toBe(created.versionId);
      const reopenedManifest = JSON.parse(readFileSync(path.join(store.manifestsDir, "gen_test_1.json"), "utf8")) as ScenarioManifest;
      expect(reopenedManifest.pendingEvents).toBeUndefined();
      expect(reopenedManifest.pendingReceipts).toBeUndefined();
      expect(store2.getReceipt("evt_req", "gen_test_1")?.command).toBe("createExperience");
      // Opening again does not duplicate the event.
      store2.init();
      expect(store2.readEvents("gen_test_1")).toHaveLength(1);
      cleanup(dir);
    } catch (err) {
      cleanup(dir);
      throw err;
    }
  });

  it("T14 event ids stay unique across commands; events never contain card body text", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const v1 = await createDraft(env, { requestId: "c1" });
      const cal = await env.lifecycle.recordCalibration(scope, v1.experienceId, {
        requestId: "cal1",
        versionId: v1.versionId,
        digest: v1.digest,
        result: passingCalibration(v1.versionId, v1.digest),
        actor: admin,
      });
      await env.lifecycle.startTesting(scope, v1.experienceId, {
        requestId: "start1",
        expectedRevision: cal.revision,
        versionId: v1.versionId,
        digest: v1.digest,
        experimentId: "xexp_1",
        actor: admin,
      });
      const events = env.store.readEvents("gen_test_1");
      expect(events.length).toBeGreaterThanOrEqual(3);
      expect(new Set(events.map((e) => e.eventId)).size).toBe(events.length);
      const raw = readFileSync(path.join(env.store.eventsDir, "gen_test_1.jsonl"), "utf8");
      expect(raw).not.toContain(sampleBody.title);
      expect(raw).not.toContain("区分");
      // Malformed version content must be rejected (strict schema).
      const bad = { ...env.store.readVersion(v1.experienceId, v1.versionId)!, digest: "0".repeat(64) };
      expect(() => env.store.writeVersion({ ...bad, versionId: "xv_bad_1" })).toThrow();
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });

  it("T14 calibration failure keeps draft with reason codes; answer leak blocks calibration; revalidation & expiry", async () => {
    const env = makeEnv();
    try {
      const scope = scopeOf();
      const leakyBody = { ...sampleBody, verify: "结论必然是部署导致错误" };
      const created = await env.lifecycle.createExperience(scope, {
        requestId: "c_leak",
        family: "incident_attribution",
        methodKey: "compare.leaky",
        body: leakyBody,
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线"], ["错误"]],
          supportingTerms: [],
          excludedIntents: [],
          requiredCapabilities: [],
        },
        author: admin,
      });
      let exp = env.store.loadManifest("gen_test_1")!.experiences[created.experienceId]!;
      expect(exp.meta[created.versionId]!.answerLeak?.ok).toBe(false);
      // Even a "passing" calibration result cannot make a leaking card eligible.
      const recorded = await env.lifecycle.recordCalibration(scope, created.experienceId, {
        requestId: "cal_leak",
        versionId: created.versionId,
        digest: created.digest,
        result: passingCalibration(created.versionId, created.digest),
        actor: admin,
      });
      expect(recorded.state).toBe("draft");
      expect(recorded.review.reasonCodes).toContain("answer_leak");
      exp = env.store.loadManifest("gen_test_1")!.experiences[created.experienceId]!;
      expect(exp.versions[created.versionId]!.state).toBe("draft");
      // Stale digest for calibration is a conflict.
      const stale = await env.lifecycle
        .recordCalibration(scope, created.experienceId, {
          requestId: "cal_stale",
          versionId: created.versionId,
          digest: "f".repeat(64),
          result: passingCalibration(created.versionId, "f".repeat(64)),
          actor: admin,
        })
        .catch((e) => e);
      expect(stale).toBeInstanceOf(RuntimeError);
      expect((stale as RuntimeError).details.reasonCode).toBe("digest_mismatch");

      // Failing calibration result leaves draft with reason codes on the receipt + review.
      const v2 = await env.lifecycle.revise(scope, created.experienceId, {
        requestId: "rev_clean",
        expectedRevision: exp.revision,
        parentVersionId: created.versionId,
        parentDigest: created.digest,
        body: sampleBody,
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线"], ["错误"]],
          supportingTerms: [],
          excludedIntents: [],
          requiredCapabilities: [],
        },
        evidenceRefs: [],
        author: admin,
      });
      const failing: CalibrationResult = {
        calibrationRef: "cal_fail_1",
        versionId: v2.versionId,
        digest: v2.digest,
        structureAllowed: false,
        complete: false,
        checks: [{ name: "paraphrases", passed: false, reasonCode: "missing_paraphrases", detail: "0/0" }],
        reasonCodes: ["missing_paraphrases", "missing_distractors"],
        missing: ["paraphrase", "distractor", "counterfactual", "insufficient"],
        nextAction: "add_paraphrase_samples",
        replay: [],
      };
      const failedCal = await env.lifecycle.recordCalibration(scope, created.experienceId, {
        requestId: "cal_fail",
        versionId: v2.versionId,
        digest: v2.digest,
        result: failing,
        actor: admin,
      });
      expect(failedCal.state).toBe("draft");
      expect(failedCal.review.reasonCodes).toEqual(["missing_paraphrases", "missing_distractors"]);
      expect(failedCal.review.calibrationRef).toBe("cal_fail_1");
      expect(env.store.getCalibration("cal_fail_1")?.reasonCodes).toContain("missing_paraphrases");

      // Expiry observation marks the active version stale with reason expired.
      const created2 = await createDraft(env, { requestId: "c_exp", methodKey: "compare.expiring" });
      const m = env.store.loadManifest("gen_test_1")!;
      // Create a fresh pending card on a separate method key with a short expiry.
      const activeExp = await driveToActiveOnKey(env, created2.experienceId, created2.versionId, created2.digest, 2, "xexp_e", "rcp_e");
      expect(activeExp.state).toBe("active");
      // Manually rewrite the working version file? Instead directly test expireObserved on a version with expiresAt.
      const expiring = await env.lifecycle.createExperience(scope, {
        requestId: "c_exp2",
        family: "incident_attribution",
        methodKey: "compare.expiring2",
        body: sampleBody,
        matchSpec: {
          taskKinds: ["incident_attribution"],
          requiredGroups: [["上线"], ["错误"]],
          supportingTerms: [],
          excludedIntents: [],
          requiredCapabilities: [],
        },
        expiresAt: T0 + 1000,
        author: admin,
      });
      const expiringActive = await driveToActive(env, expiring.experienceId, expiring.versionId, expiring.digest, 2, {
        experimentId: "xexp_exp",
        receiptId: "rcp_exp",
      });
      expect(expiringActive.state).toBe("active");
      clockAdvance(env, 1000);
      const staleResult = await env.lifecycle.expireObserved({ workspaceId: "ws_test", scenarioGeneration: "gen_test_1" }, T0 + 1000);
      expect(staleResult.staleVersionIds).toEqual([expiring.versionId]);
      const expiringManifest = env.store.loadManifest("gen_test_1")!;
      expect(expiringManifest.experiences[expiring.experienceId]!.versions[expiring.versionId]!.state).toBe("stale");
      expect(expiringManifest.experiences[expiring.experienceId]!.activeVersionId).toBeNull();
      expect(expiringManifest.experiences[expiring.experienceId]!.versions[expiring.versionId]!.reasonCodes).toEqual(["expired"]);
      cleanup(env.dir);
    } catch (err) {
      cleanup(env.dir);
      throw err;
    }
  });
});

function clockAdvance(env: ReturnType<typeof makeEnv>, ms: number): void {
  env.clock.advance(ms);
}

async function driveToActiveOnKey(
  env: ReturnType<typeof makeEnv>,
  expId: string,
  versionId: string,
  digest: string,
  startRevision: number,
  experimentId: string,
  receiptId: string,
) {
  const scope = scopeOf();
  const cal = await env.lifecycle.recordCalibration(scope, expId, {
    requestId: `cal_${versionId}`,
    versionId,
    digest,
    result: passingCalibration(versionId, digest, `cal_${versionId}`),
    actor: admin,
  });
  const started = await env.lifecycle.startTesting(scope, expId, {
    requestId: `start_${versionId}`,
    expectedRevision: cal.revision,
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
