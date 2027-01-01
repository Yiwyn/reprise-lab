import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { workspaceIdFor, type AgentService } from "@reprise-lab/runtime";

const ADMIN = "test-admin-token-0123456789abcdef";
const NORMAL = "test-normal-token-0123456789abcdef";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
});

interface Env {
  tmp: string;
  agentHome: string;
  workspace: string;
  built: BuiltApp;
  runtime: AgentService;
}

async function startEnv(): Promise<Env> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-version-server-"));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    path.join(agentHome, "agent", "models.json"),
    JSON.stringify({
      providers: {
        mockllm: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          apiKey: "mock-key",
          models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }, null, 2),
  );
  writeFileSync(path.join(agentHome, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  const built = await buildApp({
    runtimeOptions: { agentHome, workspace, defaultModel: "mockllm/mock-1" },
    agentAdminToken: ADMIN,
    agentToken: NORMAL,
    logger: false,
  });
  await built.app.ready();
  const env: Env = { tmp, agentHome, workspace, built, runtime: built.runtime };
  cleanups.push(async () => {
    await built.app.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  });
  await inject(built, "POST", "/api/scenarios", {
    id: "s1",
    name: "版本场景",
    model: "mockllm/mock-1",
    policy: { mode: "assist", allowedSources: ["web"], autoPostCheck: true },
  });
  return env;
}

async function inject(
  built: BuiltApp,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: unknown,
  token: string | null = ADMIN,
): Promise<{ status: number; json: any }> {
  const res = await built.app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
  let json: any = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    // non-json
  }
  return { status: res.statusCode, json };
}

describe("V01/V02/V03 release HTTP and rollback", () => {
  it("versions manual prompt edits, lists/diffs releases, previews/rolls back idempotently and handles external edits", async () => {
    const env = await startEnv();
    const created = await inject(env.built, "POST", "/api/scenarios/s1/prompts", { name: "style", content: "V1" });
    expect(created.status).toBe(201);
    const edited = await inject(env.built, "PUT", "/api/scenarios/s1/prompts/style", { content: "V2" });
    expect(edited.status).toBe(200);

    const releases = await inject(env.built, "GET", "/api/evals/releases?scenarioId=s1&target=scenario_prompt");
    expect(releases.status).toBe(200);
    expect(releases.json.items).toHaveLength(2);
    const editRelease = releases.json.items[0];
    const createRelease = releases.json.items[1];
    expect(editRelease.action).toBe("manual_edit");
    expect(createRelease.action).toBe("create");
    expect(editRelease.resourceKey).toMatchObject({ target: "scenario_prompt", scenarioId: "s1", name: "style" });

    const versions = await inject(env.built, "GET", "/api/evals/versions?scenarioId=s1&target=scenario_prompt");
    expect(versions.status).toBe(200);
    expect(versions.json.map((rev: any) => rev.source.kind)).toEqual(expect.arrayContaining(["initial", "create", "manual_edit"]));
    expect(versions.json.filter((rev: any) => rev.isHead)).toHaveLength(1);
    expect(versions.json.find((rev: any) => rev.isHead).externalChange).toBe(false);

    const detail = await inject(env.built, "GET", `/api/evals/releases/${editRelease.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.before.snapshot).toMatchObject({ kind: "text", exists: true, content: "V1" });
    expect(detail.json.after.snapshot).toMatchObject({ kind: "text", exists: true, content: "V2" });
    expect(detail.json.release.postChecks).toEqual([]);

    const diff = await inject(env.built, "GET", `/api/evals/releases/${editRelease.id}/diff?against=${createRelease.id}`);
    expect(diff.status).toBe(200);
    expect(diff.json.comparable).toBe(true);
    expect(diff.json.changes).toEqual(expect.arrayContaining([expect.objectContaining({ path: "content", before: "V1", after: "V2" })]));

    // Post-check for a manual resource edit (no comparable cycle): explicit waiting-manual record.
    const postCheck = await inject(env.built, "POST", `/api/evals/releases/${editRelease.id}/post-check`, {});
    expect(postCheck.status).toBe(202);
    expect(postCheck.json.status).toBe("waiting_manual");
    expect(postCheck.json.comparison).toBe("incomparable");

    const preview = await inject(env.built, "POST", `/api/evals/releases/${editRelease.id}/rollback-preview`);
    expect(preview.status).toBe(200);
    expect(preview.json.recoverable).toBe(true);
    expect(preview.json.impact.affectedScenarios).toEqual(["s1"]);
    const staleHead = await inject(env.built, "POST", `/api/evals/releases/${editRelease.id}/rollback`, {
      requestId: "rb-http-1",
      expectedHeadRevisionId: "rev_wrong",
      confirmationToken: preview.json.confirmationToken,
    });
    expect(staleHead.status).toBe(409);
    const rollback = await inject(env.built, "POST", `/api/evals/releases/${editRelease.id}/rollback`, {
      requestId: "rb-http-1",
      expectedHeadRevisionId: preview.json.currentRevisionId,
      confirmationToken: preview.json.confirmationToken,
    });
    expect(rollback.status).toBe(200);
    expect(rollback.json.release.action).toBe("rollback");
    expect(rollback.json.release.revertsReleaseId).toBe(editRelease.id);
    expect(rollback.json.release.postChecks?.[0]?.status).toBe("waiting_manual");
    // Rollback restores the direct previous state (V1), keeps original history, and replays idempotently.
    const promptFile = path.join(env.agentHome, "scenarios", "s1", "prompts", "style.md");
    expect(existsSync(promptFile)).toBe(true);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(promptFile, "utf8")).toBe("V1");
    const replay = await inject(env.built, "POST", `/api/evals/releases/${editRelease.id}/rollback`, {
      requestId: "rb-http-1",
      expectedHeadRevisionId: preview.json.currentRevisionId,
      confirmationToken: preview.json.confirmationToken,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.release.id).toBe(rollback.json.release.id);
    const usedToken = await inject(env.built, "POST", `/api/evals/releases/${editRelease.id}/rollback`, {
      requestId: "rb-http-2",
      expectedHeadRevisionId: preview.json.currentRevisionId,
      confirmationToken: preview.json.confirmationToken,
    });
    expect(usedToken.status).toBe(409);
    const afterRollback = await inject(env.built, "GET", "/api/evals/releases?scenarioId=s1&target=scenario_prompt");
    expect(afterRollback.json.items).toHaveLength(3);
    expect(afterRollback.json.items.find((item: any) => item.id === editRelease.id)?.status).toBe("committed");

    // External edit: detected as drift, blocks rollback preview, and explicit adoption creates history.
    writeFileSync(promptFile, "EXTERNAL", "utf8");
    const drifted = await inject(env.built, "GET", "/api/evals/versions?scenarioId=s1&target=scenario_prompt");
    expect(drifted.json.find((rev: any) => rev.isHead).externalChange).toBe(true);
    const rollbackPreview = await inject(env.built, "POST", `/api/evals/releases/${rollback.json.release.id}/rollback-preview`);
    expect(rollbackPreview.json.recoverable).toBe(false);
    expect(rollbackPreview.json.unrecoverableReasons.join(" ")).toContain("外部编辑");
    const adopt = await inject(env.built, "POST", "/api/evals/versions/adopt-external", {
      requestId: "adopt-http-1",
      target: "scenario_prompt",
      scenarioId: "s1",
      name: "style",
    });
    expect(adopt.status).toBe(200);
    expect(adopt.json.release.action).toBe("external_adopt");
    const afterAdopt = await inject(env.built, "GET", "/api/evals/versions?scenarioId=s1&target=scenario_prompt");
    expect(afterAdopt.json.find((rev: any) => rev.isHead).externalChange).toBe(false);
    expect(readFileSync(promptFile, "utf8")).toBe("EXTERNAL");

    const usage = await inject(env.built, "GET", "/api/evals/versions/usage");
    expect(usage.status).toBe(200);
    expect(usage.json.conservative).toBe(true);
    expect(usage.json.releases).toBeGreaterThanOrEqual(4);
    const stats = await inject(env.built, "GET", "/api/evals/versions/stats?scenarioId=s1");
    expect(stats.status).toBe(200);
    expect(stats.json).toMatchObject({ independentRuns: 0, feedbackRuns: 0, insufficientSample: true });
    expect(stats.json.collectionCoverage.display).toBe("无样本");
    // Live-run duration/token attribution: only known values are counted; missing values stay unknown.
    const liveRunsDir = path.join(env.agentHome, "evals", "versions", "live-runs");
    mkdirSync(liveRunsDir, { recursive: true });
    const stamp = Date.now();
    writeFileSync(
      path.join(liveRunsDir, "run_known.json"),
      JSON.stringify({
        schemaVersion: 1,
        runId: "run_known",
        scenarioId: "s1",
        resourceRevisionRefs: ["rev_known"],
        durationMs: 1200,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        updatedAt: stamp,
      }),
    );
    writeFileSync(
      path.join(liveRunsDir, "run_unknown.json"),
      JSON.stringify({ schemaVersion: 1, runId: "run_unknown", scenarioId: "s1", resourceRevisionRefs: [], updatedAt: stamp }),
    );
    const statsAttributed = await inject(env.built, "GET", "/api/evals/versions/stats?scenarioId=s1");
    expect(statsAttributed.json).toMatchObject({
      independentRuns: 2,
      knownDurationRuns: 1,
      totalDurationMs: 1200,
      knownTokenRuns: 1,
      totalTokens: 15,
      unknownVersionRuns: 1,
      insufficientSample: true,
    });
    expect(statsAttributed.json.collectionCoverage.display).toBe("0/2（0%）");
    expect((await inject(env.built, "GET", "/api/evals/versions/stats", undefined, NORMAL)).status).toBe(403);
    // Cross-resource diff is rejected.
    await inject(env.built, "POST", "/api/scenarios/s1/prompts", { name: "other", content: "O1" });
    const allReleases = await inject(env.built, "GET", "/api/evals/releases?scenarioId=s1&target=scenario_prompt");
    const otherRelease = allReleases.json.items.find((item: any) => item.resourceKey.name === "other");
    expect((await inject(env.built, "GET", `/api/evals/releases/${editRelease.id}/diff?against=${otherRelease.id}`)).status).toBe(400);
  });

  it("versions scenario skill create/delete and restores files + whitelist delta on rollback", async () => {
    const env = await startEnv();
    await inject(env.built, "PUT", "/api/scenarios/s1", {
      id: "s1",
      name: "版本场景",
      model: "mockllm/mock-1",
      skills: ["base"],
    });
    const created = await inject(env.built, "POST", "/api/scenarios/s1/skills", {
      name: "new-skill",
      description: "desc",
      content: "BODY",
    });
    expect(created.status).toBe(201);
    expect(created.json.scenario.skills).toEqual(["base", "new-skill"]);
    const skillFile = path.join(env.agentHome, "scenarios", "s1", "skills", "new-skill", "SKILL.md");
    expect(existsSync(skillFile)).toBe(true);
    const deleted = await inject(env.built, "DELETE", "/api/scenarios/s1/skills/new-skill");
    expect(deleted.status).toBe(200);
    expect(existsSync(skillFile)).toBe(false);
    expect(deleted.json.scenario.skills).toEqual(["base"]);

    const releases = await inject(env.built, "GET", "/api/evals/releases?scenarioId=s1&target=scenario_skill");
    expect(releases.status).toBe(200);
    expect(releases.json.items).toHaveLength(2);
    const deleteRelease = releases.json.items[0];
    expect(deleteRelease.action).toBe("delete");
    const preview = await inject(env.built, "POST", `/api/evals/releases/${deleteRelease.id}/rollback-preview`);
    expect(preview.status).toBe(200);
    expect(preview.json.recoverable).toBe(true);
    expect(preview.json.impact.filesToRestore).toContain("SKILL.md");
    expect(preview.json.impact.whitelistDelta).toEqual({ before: ["base"], after: ["base", "new-skill"] });
    const rolled = await inject(env.built, "POST", `/api/evals/releases/${deleteRelease.id}/rollback`, {
      requestId: "rb-skill-http",
      expectedHeadRevisionId: preview.json.currentRevisionId,
      confirmationToken: preview.json.confirmationToken,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.json.release.action).toBe("rollback");
    expect(existsSync(skillFile)).toBe(true);
    expect((await env.built.app.inject({ method: "GET", url: "/api/scenarios/s1", headers: { authorization: `Bearer ${ADMIN}` } })).json().skills).toEqual(["base", "new-skill"]);
    const versions = await inject(env.built, "GET", "/api/evals/versions?scenarioId=s1&target=scenario_skill");
    expect(versions.json.map((rev: any) => rev.source.kind)).toEqual(expect.arrayContaining(["initial", "create", "delete", "rollback"]));
    expect(workspaceIdFor(env.workspace)).toMatch(/^w_/);
  });
  it("post-check execution failure is recorded as failed without rolling back the release", async () => {
    const env = await startEnv();
    const created = await inject(env.built, "POST", "/api/scenarios/s1/prompts", { name: "fail-check", content: "V1" });
    expect(created.status).toBe(201);
    const releases = await inject(env.built, "GET", "/api/evals/releases?scenarioId=s1&target=scenario_prompt");
    const release = releases.json.items.find((r: any) => r.resourceKey.name === "fail-check");
    expect(release).toBeTruthy();
    const rt = env.runtime as any;
    const center = rt.evals;
    const suite = center.createSuite({
      id: "fail-check-suite",
      name: "Fail check suite",
      scenarioId: "s1",
      tasks: [{ id: "t1", prompt: "hello", checks: [{ type: "contains", value: "x" }] }],
    });
    const cycle = center.createCycle({ scenarioId: "s1", sessionId: "sess-fail" });
    center.store.saveCycle({ ...center.getCycle(cycle.id), suiteId: suite.id });
    const stored = center.versions.store.getRelease(release.id);
    center.versions.store.saveRelease({ ...stored, cycleId: cycle.id });
    center.runEval = async () => {
      throw new Error("mock run failure");
    };
    const trigger = await rt.requestEvalReleasePostCheck(release.id);
    expect(trigger.status).toBe("queued");
    const finished = await rt.waitEvalReleasePostCheck(release.id, trigger.id);
    expect(finished.status).toBe("failed");
    expect(finished.reason).toContain("mock run failure");
    const after = await inject(env.built, "GET", `/api/evals/releases/${release.id}`);
    expect(after.json.release.status).toBe("committed");
    expect(after.json.release.postChecks.find((c: any) => c.id === trigger.id)?.status).toBe("failed");
  });

  it("post-check reserves and settles daily budget, blocks zero budget, cancels on stop-all/revocation and reconciles restart", async () => {
    const env = await startEnv();
    const rt = env.runtime as any;
    const center = rt.evals;
    const suite = center.createSuite({
      id: "pc-budget-suite",
      name: "PC budget suite",
      scenarioId: "s1",
      tasks: [{ id: "t1", prompt: "hello", checks: [{ type: "contains", value: "x" }] }],
    });
    const cycle = center.createCycle({ scenarioId: "s1", sessionId: "sess-pc" });
    center.store.saveCycle({ ...center.getCycle(cycle.id), suiteId: suite.id });
    const attachRelease = async (name: string) => {
      const created = await inject(env.built, "POST", "/api/scenarios/s1/prompts", { name, content: "V1" });
      expect(created.status).toBe(201);
      const list = await inject(env.built, "GET", `/api/evals/releases?scenarioId=s1&target=scenario_prompt`);
      const rel = list.json.items.find((r: any) => r.resourceKey.name === name && r.action === "create");
      const stored = center.versions.store.getRelease(rel.id);
      center.versions.store.saveRelease({ ...stored, cycleId: cycle.id });
      return rel.id as string;
    };
    const setPolicy = async (policy: any) => {
      const res = await inject(env.built, "PUT", "/api/scenarios/s1", {
        id: "s1",
        name: "版本场景",
        model: "mockllm/mock-1",
        policy: { mode: "assist", allowedSources: ["web"], autoPostCheck: true, ...policy },
      });
      expect(res.status).toBe(200);
    };
    const executeSuite = center.runEval.bind(center);
    let runCalls = 0;
    let runImpl: (input: any, opts: any) => Promise<any> = async () => {
      throw new Error("not configured");
    };
    center.runEval = async (input: any, opts: any) => {
      runCalls += 1;
      return await runImpl(input, opts);
    };
    const okRun = (tokens = 10) => ({
      id: `run_pc_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      suiteId: suite.id,
      status: "completed",
      startedAt: Date.now() - 5,
      finishedAt: Date.now(),
      results: [{ taskId: "t1", score: 1, passed: true, checks: [], usage: { totalTokens: tokens } }],
      suiteUpdatedAt: suite.updatedAt,
      gradingVersion: 3,
    });

    // Zero daily budget: no model call, waiting_manual with reason, no post_check ledger entry.
    const zeroBudget = {
      maxAttempts: 3, maxDiagnoses: 3, maxReflections: 3, maxCandidates: 3, maxSuiteRuns: 0, maxQuickRuns: 3,
      maxQuickBaselineRuns: 3, maxIsolatedTasks: 0, maxModelRequests: 0, maxTokens: 0, maxDurationMs: 3600000,
      maxModelRequestsPerIsolatedTask: 4,
    };
    await setPolicy({ dailyBudget: zeroBudget, perAttemptBudget: zeroBudget });
    const zeroRelease = await attachRelease("pc-zero");
    const zeroCheck = await rt.scheduleReleasePostCheck(zeroRelease, "promotion", false);
    expect(zeroCheck.status).toBe("waiting_manual");
    expect(zeroCheck.reason).toContain("预算");
    expect(runCalls).toBe(0);
    expect(rt.automationLedger.listEntries("s1").filter((e: any) => e.kind === "post_check")).toHaveLength(0);

    // Normal budget: promotion post-check completes, ledger settles once; repeated schedule is idempotent.
    await setPolicy({});
    const okRelease = await attachRelease("pc-ok");
    center.kernel.runIsolated = async () => ({
      finalText: "x", stopReason: "stop", toolCalls: [], modelRequests: 1, usage: { totalTokens: 12 },
    });
    runImpl = executeSuite;
    const [okCheck, okCheckConcurrent] = await Promise.all([
      rt.scheduleReleasePostCheck(okRelease, "promotion", false),
      rt.scheduleReleasePostCheck(okRelease, "promotion", false),
    ]);
    expect(okCheck.id).toBe(okCheckConcurrent.id);
    expect(okCheck.status).toBe("queued");
    const okDone = await rt.waitEvalReleasePostCheck(okRelease, okCheck.id);
    expect(okDone.status).toBe("completed");
    expect(runCalls).toBe(1);
    const afterOk = rt.automationLedger.listEntries("s1").filter((e: any) => e.kind === "post_check");
    expect(afterOk).toHaveLength(1);
    expect(afterOk[0]).toMatchObject({ state: "settled", operationKey: `postcheck:${okRelease}:promotion` });
    expect(afterOk[0].actual).toMatchObject({ suiteRuns: 1, isolatedTasks: 1, tokens: 12 });
    const repeat = await rt.scheduleReleasePostCheck(okRelease, "promotion", false);
    expect(repeat.id).toBe(okCheck.id);
    expect(runCalls).toBe(1);
    expect(rt.automationLedger.listEntries("s1").filter((e: any) => e.kind === "post_check")).toHaveLength(1);

    // Rollback release auto post-check uses its own operation key and settles once.
    const editRelease = await attachRelease("pc-roll");
    await inject(env.built, "PUT", "/api/scenarios/s1/prompts/pc-roll", { content: "V2" });
    const list2 = await inject(env.built, "GET", `/api/evals/releases?scenarioId=s1&target=scenario_prompt&limit=50`);
    const editRel = list2.json.items.find((r: any) => r.resourceKey.name === "pc-roll" && r.action === "manual_edit");
    const editStored = center.versions.store.getRelease(editRel.id);
    center.versions.store.saveRelease({ ...editStored, cycleId: cycle.id });
    const preview = await inject(env.built, "POST", `/api/evals/releases/${editRel.id}/rollback-preview`);
    const rolled = await inject(env.built, "POST", `/api/evals/releases/${editRel.id}/rollback`, {
      requestId: "pc-roll-1",
      expectedHeadRevisionId: preview.json.currentRevisionId,
      confirmationToken: preview.json.confirmationToken,
    });
    expect(rolled.status).toBe(200);
    const rollbackReleaseId = rolled.json.release.id;
    const rbStored = center.versions.store.getRelease(rollbackReleaseId);
    expect(rbStored.cycleId).toBe(cycle.id);
    const rbAuto = rbStored.postChecks.find((c: any) => c.checkKind === "rollback");
    expect(rbAuto).toBeTruthy();
    const rbDone = await rt.waitEvalReleasePostCheck(rollbackReleaseId, rbAuto.id);
    expect(rbDone.status).toBe("completed");
    const rbEntries = rt.automationLedger.listEntries("s1").filter((e: any) => e.kind === "post_check");
    expect(rbEntries).toHaveLength(2);
    expect(rbEntries.map((e: any) => e.operationKey)).toContain(`postcheck:${rollbackReleaseId}:rollback`);

    // Stop-all cancels an in-flight post-check and settles its reservation as cancelled.
    const cancelRelease = await attachRelease("pc-cancel");
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    runImpl = (input: any, opts: any) =>
      new Promise((_resolve, reject) => {
        startedResolve();
        const onAbort = () => reject(new Error("已取消"));
        if (opts?.signal?.aborted) onAbort();
        else opts?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    const cancelCheck = await rt.scheduleReleasePostCheck(cancelRelease, "promotion", false);
    expect(cancelCheck.status).toBe("queued");
    await started;
    const stop = await rt.stopAllAutomation({ scenarioId: "s1", requestId: "pc-stop-1" });
    expect(stop.stoppedPostChecks).toContain(cancelCheck.id);
    const cancelDone = await rt.waitEvalReleasePostCheck(cancelRelease, cancelCheck.id);
    expect(cancelDone.status).toBe("failed");
    expect(cancelDone.reason).toContain("已取消");
    const cancelEntry = rt.automationLedger.listEntries("s1").find((e: any) => e.operationKey === `postcheck:${cancelRelease}:promotion`);
    expect(cancelEntry).toMatchObject({ state: "cancelled" });

    // Policy revocation mid-run stops before the next task; later schedules make zero calls.
    const revokeRelease = await attachRelease("pc-revoke");
    const callsBeforeRevoke = runCalls;
    runImpl = async (_input: any, opts: any) => {
      await inject(env.built, "PUT", "/api/scenarios/s1", {
        id: "s1", name: "版本场景", model: "mockllm/mock-1",
        policy: { mode: "assist", allowedSources: ["web"], autoPostCheck: false },
      });
      try {
        opts?.beforeTask?.("t1", 0, 1);
      } catch (err) {
        return { ...okRun(0), id: "run_pc_revoked", status: "failed", error: err instanceof Error ? err.message : String(err), results: [] };
      }
      throw new Error("beforeTask should have rejected revoked policy");
    };
    const revokeCheck = await rt.scheduleReleasePostCheck(revokeRelease, "promotion", false);
    expect(revokeCheck.status).toBe("queued");
    const revokeDone = await rt.waitEvalReleasePostCheck(revokeRelease, revokeCheck.id);
    expect(revokeDone.status).toBe("waiting_manual");
    expect(revokeDone.reason).toContain("撤权");
    const revokeEntry = rt.automationLedger.listEntries("s1").find((e: any) => e.operationKey === `postcheck:${revokeRelease}:promotion`);
    expect(revokeEntry).toMatchObject({ state: "cancelled" });
    const blockedRelease = await attachRelease("pc-blocked");
    const blockedCheck = await rt.scheduleReleasePostCheck(blockedRelease, "promotion", false);
    expect(blockedCheck.status).toBe("waiting_manual");
    expect(runCalls).toBe(callsBeforeRevoke + 1);

    // Restart reconciliation: an unsettled post_check reservation becomes usage_unknown and stuck check fails.
    const restartRelease = await attachRelease("pc-restart");
    const attemptId = "pc_restart_test";
    const operationKey = `postcheck:${restartRelease}:promotion`;
    const reserved = rt.automationLedger.reserve({
      scenarioId: "s1", attemptId, step: "post_check", kind: "post_check", operationKey,
      counters: { suiteRuns: 1, isolatedTasks: 1, modelRequests: 4 },
    });
    expect(reserved.ok).toBe(true);
    const relStored = center.versions.store.getRelease(restartRelease);
    center.versions.store.saveRelease({
      ...relStored,
      postChecks: [{
        id: "rpc_restart", releaseId: restartRelease, checkKind: "promotion", status: "running",
        comparison: "promotion_baseline", createdAt: Date.now(), updatedAt: Date.now(),
      }],
    });
    rt.reconcileReleasePostChecksOnStartup();
    const unknownEntry = rt.automationLedger.listEntries("s1").find((e: any) => e.operationKey === operationKey);
    expect(unknownEntry).toMatchObject({ state: "unknown", usageUnknown: true });
    const restartedRelease = center.versions.store.getRelease(relStored.id);
    expect(restartedRelease.postChecks.find((c: any) => c.id === "rpc_restart")).toMatchObject({ status: "failed" });
    // Unknown usage blocks further automatic post-checks without calling the model.
    await setPolicy({});
    const unknownBlockedRelease = await attachRelease("pc-unknown-block");
    const callsBeforeUnknown = runCalls;
    const blockedByUnknown = await rt.scheduleReleasePostCheck(unknownBlockedRelease, "promotion", false);
    expect(blockedByUnknown.status).toBe("waiting_manual");
    expect(blockedByUnknown.reason).toMatch(/用量未知|预算策略/);
    expect(runCalls).toBe(callsBeforeUnknown);
  });

  it("requires a separate review against the exact revision after editing a pack", async () => {
    const { built } = await startEnv();
    const input = {
      id: "pack", name: "Review", scenarioId: "s1", evaluationPack: { version: "1", reviewedBy: "qa" },
      tasks: ["regression", "holdout"].map(split => ({ id: split, split, prompt: split, checks: [{ type: "contains", value: "OK" }] })),
    };
    const created = await inject(built, "POST", "/api/evals/suites", input);
    expect(created.status).toBe(200);
    const path = "/api/evals/suites/pack";
    input.tasks[1]!.prompt = "changed";
    const edited = await inject(built, "PUT", path, input);
    expect(edited.status).toBe(200);
    expect(edited.json.evaluationPack).toBeUndefined();
    const review = { version: "2", reviewedBy: "qa", expectedUpdatedAt: edited.json.updatedAt };
    const stale = await inject(built, "POST", `${path}/review-pack`, { ...review, expectedUpdatedAt: created.json.updatedAt });
    expect(stale.status).toBe(409);
    const approved = await inject(built, "POST", `${path}/review-pack`, review);
    expect(approved.status).toBe(200);
    expect(approved.json.evaluationPack.version).toBe("2");
    expect(approved.json.evaluationPack.contentDigest).not.toEqual(created.json.evaluationPack.contentDigest);
  });

  it.each(["daily", "attempt", "missingTokens", "missingRequests", "measured", "zero"] as const)(
    "meters each task through the real post-check suite runner: %s", async mode => {
      const env = await startEnv();
      const rt = env.runtime as any;
      const center = rt.evals;
      const scene = (await inject(env.built, "GET", "/api/scenarios/s1")).json;
      const policy = {
        mode: "assist", allowedSources: ["web"], autoPostCheck: true,
        dailyBudget: { ...scene.policy.dailyBudget, maxTokens: mode === "zero" ? 0 : mode === "daily" ? 10 : 100000 },
        perAttemptBudget: { ...scene.policy.perAttemptBudget, maxTokens: mode === "attempt" ? 10 : 100000 },
      };
      expect((await inject(env.built, "PUT", "/api/scenarios/s1", {
        id: scene.id, name: scene.name, model: scene.model, policy,
      })).status).toBe(200);
      const suite = center.createSuite({
        id: "postcheck-usage", name: "Two tasks", scenarioId: scene.id,
        tasks: ["one", "two"].map(id => ({ id, prompt: id, checks: [{ type: "contains", value: "OK" }] })),
      });
      const cycle = center.createCycle({ scenarioId: scene.id, sessionId: "session" });
      center.store.saveCycle({ ...cycle, suiteId: suite.id });
      await inject(env.built, "POST", "/api/scenarios/s1/prompts", { name: "meter", content: "V1" });
      const [release] = center.versions.store.listReleases();
      center.versions.store.saveRelease({ ...release, cycleId: cycle.id });
      let calls = 0;
      center.kernel.runIsolated = async () => {
        calls++;
        return {
          stopReason: "stop", finalText: "OK", toolCalls: [],
          modelRequests: mode === "missingRequests" ? undefined : calls,
          usage: mode === "missingTokens" ? undefined : { totalTokens: 10 },
        };
      };
      const check = await rt.scheduleReleasePostCheck(release.id, "promotion", false);
      const done = await rt.waitEvalReleasePostCheck(release.id, check.id);
      const entries = rt.automationLedger.listEntries(scene.id);
      if (mode === "zero") {
        expect(calls).toBe(0);
        expect(entries).toHaveLength(0);
        expect(done.status).toBe("waiting_manual");
        return;
      }
      expect(entries).toHaveLength(1);
      if (mode === "measured") {
        expect(calls).toBe(2);
        expect(done.status).toBe("completed");
        expect(entries[0]).toMatchObject({ state: "settled", actual: { modelRequests: 3, tokens: 20, isolatedTasks: 2 } });
        return;
      }
      expect(calls).toBe(1);
      expect(done.status).toBe("failed");
      if (mode === "daily" || mode === "attempt") {
        expect(done.reason).toContain("预算");
        expect(entries[0]).toMatchObject({ state: "settled", actual: { modelRequests: 1, tokens: 10, isolatedTasks: 1 } });
      } else {
        expect(done.reason).toContain("用量未知");
        expect(entries[0]).toMatchObject({ state: "unknown", usageUnknown: true });
      }
    },
  );

});
