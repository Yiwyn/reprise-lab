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

});
