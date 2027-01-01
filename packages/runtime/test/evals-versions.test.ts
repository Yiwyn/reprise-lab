import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Release, ResourceKey, ResourceSnapshot, Scenario, ScenarioInput } from "@reprise-lab/protocol";
import { EvalStore, RuntimeError, ScenarioStore, VersionService, workspaceIdFor } from "../src/index.js";
import { normalizeResourceKey, snapshotContentDigest } from "../src/evals/versions.js";

interface Env {
  tmp: string;
  agentHome: string;
  workspace: string;
  scenarios: ScenarioStore;
  evalStore: EvalStore;
  versions: VersionService;
  clock: { now: number };
  refresh: { reload: number; scenario: number; failReload: boolean };
}

const envs: Env[] = [];
afterEach(() => {
  for (const env of envs.splice(0)) rmSync(env.tmp, { recursive: true, force: true });
});

function makeEnv(): Env {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m7-versions-"));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const clock = { now: Date.UTC(2027, 0, 2, 9, 0, 0) };
  const scenarios = new ScenarioStore({ agentHome, now: () => clock.now });
  scenarios.init();
  const evalStore = new EvalStore({ agentHome, workspace });
  evalStore.init();
  const refresh = { reload: 0, scenario: 0, failReload: false };
  const versions = new VersionService({
    agentHome,
    workspace,
    workspaceId: workspaceIdFor(workspace),
    scenarios,
    evalStore,
    now: () => clock.now,
    reloadLiveSessions: async () => {
      refresh.reload += 1;
      if (refresh.failReload) throw new Error("live refresh failed");
    },
    refreshScenarioSessions: async () => {
      refresh.scenario += 1;
    },
  });
  const env = { tmp, agentHome, workspace, scenarios, evalStore, versions, clock, refresh };
  envs.push(env);
  return env;
}

function scenarioInput(scenario: Scenario): ScenarioInput {
  return {
    id: scenario.id,
    name: scenario.name,
    description: scenario.description,
    model: scenario.model,
    mcpServers: scenario.mcpServers,
    skills: scenario.skills,
    permissions: scenario.permissions,
    systemPrompt: scenario.systemPrompt,
  };
}

function writeSkill(dir: string, files: Record<string, string>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

const actor = { role: "user" as const, id: "platform" };

async function release(
  env: Env,
  key: ResourceKey,
  content: string,
  apply: () => unknown | Promise<unknown>,
  options: { action?: Release["action"]; ensureWhitelist?: boolean; requestId?: string; refresh?: () => Promise<void> } = {},
) {
  env.clock.now += 1000;
  const expectedAfter = env.versions.expectedAfterContent(key, content, {
    ensureWhitelist: options.ensureWhitelist !== false,
  });
  return await env.versions.performRelease({
    requestId: options.requestId ?? `req-${key.target}-${env.clock.now}`,
    action: options.action ?? "manual_edit",
    resourceKey: key,
    expectedAfter,
    source: { kind: options.action === "create" ? "create" : "manual_edit" },
    actor,
    apply,
    ...(options.refresh ? { refresh: options.refresh } : {}),
  });
}

describe("V01/V02 resource revisions, snapshots and releases", () => {
  it("versions overwrites for all five resource targets, diffs history and preserves policy/other scenario fields", async () => {
    const env = makeEnv();
    const scenario = env.scenarios.create({
      id: "s1",
      name: "Scenario 1",
      model: "mock/mock-1",
      skills: ["sk-a", "sk-b"],
      systemPrompt: "SYS-1",
      policy: { mode: "observe", allowedSources: ["web"], maxStartsPerUtcDay: 2, retentionDays: 14 },
    });
    env.scenarios.writePrompt("s1", "sp", "PROMPT-1");
    env.scenarios.writeSkill("s1", "sk-a", "---\nname: sk-a\ndescription: a\n---\nSKILL-A-1\n");
    writeFileSync(path.join(env.scenarios.skillDir("s1"), "sk-a", "run.sh"), "echo old\n");
    writeSkill(path.join(env.evalStore.skillsDir, "gskill"), {
      "SKILL.md": "---\nname: gskill\ndescription: g\n---\nGLOBAL-1\n",
      "refs/a.txt": "ref-1",
    });
    env.evalStore.writeActivePrompt("gp", "GLOBAL-PROMPT-1");

    const cases: Array<{ key: ResourceKey; next: string; apply: () => void; changedPath: string }> = [
      {
        key: env.versions.resourceKey("scenario_system_prompt", "system-prompt", "s1"),
        next: "SYS-2",
        changedPath: "content",
        apply: () => {
          const current = env.scenarios.get("s1")!;
          env.scenarios.update("s1", { ...scenarioInput(current), systemPrompt: "SYS-2" });
        },
      },
      {
        key: env.versions.resourceKey("scenario_prompt", "sp", "s1"),
        next: "PROMPT-2",
        changedPath: "content",
        apply: () => env.scenarios.writePrompt("s1", "sp", "PROMPT-2"),
      },
      {
        key: env.versions.resourceKey("scenario_skill", "sk-a", "s1"),
        next: "---\nname: sk-a\ndescription: a\n---\nSKILL-A-2\n",
        changedPath: "SKILL.md",
        apply: () =>
          writeFileSync(
            path.join(env.scenarios.skillDir("s1"), "sk-a", "SKILL.md"),
            "---\nname: sk-a\ndescription: a\n---\nSKILL-A-2\n",
            "utf8",
          ),
      },
      {
        key: env.versions.globalSkillKey("gskill", "project"),
        next: "---\nname: gskill\ndescription: g\n---\nGLOBAL-2\n",
        changedPath: "SKILL.md",
        apply: () =>
          writeFileSync(
            path.join(env.evalStore.skillsDir, "gskill", "SKILL.md"),
            "---\nname: gskill\ndescription: g\n---\nGLOBAL-2\n",
            "utf8",
          ),
      },
      {
        key: env.versions.resourceKey("global_prompt", "gp"),
        next: "GLOBAL-PROMPT-2",
        changedPath: "content",
        apply: () => env.evalStore.writeActivePrompt("gp", "GLOBAL-PROMPT-2"),
      },
    ];

    for (const item of cases) {
      const result = await release(env, item.key, item.next, item.apply);
      expect(result.release.status).toBe("committed");
      expect(result.release.action).toBe("manual_edit");
      expect(result.revision?.parentRevisionId).toBeTruthy();
      const history = env.versions.listRevisions({ target: item.key.target }).filter(
        (rev) =>
          rev.resourceKey.name === item.key.name && rev.resourceKey.scenarioId === item.key.scenarioId,
      );
      expect(history.length).toBe(2);
      const initial = history.find((rev) => rev.source.kind === "initial");
      const latest = history.find((rev) => rev.id === result.revision?.id);
      expect(initial).toBeTruthy();
      expect(latest?.isHead).toBe(true);
      expect(latest?.externalChange).toBe(false);
      const diff = env.versions.diffRelease(result.release.id, initial!.id);
      expect(diff.comparable).toBe(true);
      expect(diff.changes.some((change) => change.path === item.changedPath)).toBe(true);
      if (item.key.target === "scenario_system_prompt") {
        const after = env.scenarios.get("s1")!;
        expect(after.systemPrompt).toBe("SYS-2");
        // Only systemPrompt changed: policy and unrelated scenario fields remain intact.
        expect(after.policy).toEqual(scenario.policy);
        expect(after.name).toBe(scenario.name);
        expect(after.skills).toEqual(["sk-a", "sk-b"]);
        expect(after.model).toBe("mock/mock-1");
      }
    }
    // Usage report is conservative and never deletes referenced snapshots.
    const usage = env.versions.usageReport();
    expect(usage.releases).toBe(5);
    expect(usage.revisions).toBe(10);
    expect(usage.unreferencedSnapshots).toEqual([]);
    expect(usage.conservative).toBe(true);
    expect(env.versions.store.pruneUnreferencedSnapshots(0, env.clock.now + 10_000)).toEqual([]);
  });

  it("encodes missing/empty/null distinctly and supports absent -> create -> delete plus rollback to missing", async () => {
    const env = makeEnv();
    env.scenarios.create({ id: "s2", name: "Scenario 2", skills: ["base"] });
    // Snapshot encoding for list resources: null (all visible), empty list and missing are distinct.
    const visible: ResourceSnapshot = { kind: "list", exists: true, list: null };
    const empty: ResourceSnapshot = { kind: "list", exists: true, list: [] };
    const missing: ResourceSnapshot = { kind: "list", exists: false, list: null };
    expect(new Set([snapshotContentDigest(visible), snapshotContentDigest(empty), snapshotContentDigest(missing)]).size).toBe(3);
    expect(snapshotContentDigest({ kind: "text", exists: true, content: "" })).not.toBe(
      snapshotContentDigest({ kind: "text", exists: false, content: null }),
    );
    expect(snapshotContentDigest({ kind: "directory", exists: true, files: [] })).not.toBe(
      snapshotContentDigest({ kind: "directory", exists: false, files: [] }),
    );

    // Missing prompt -> create empty string -> rollback to missing (new rollback release, original history kept).
    const promptKey = env.versions.resourceKey("scenario_prompt", "p-new", "s2");
    const created = await release(env, promptKey, "", () => env.scenarios.writePrompt("s2", "p-new", ""), { action: "create" });
    expect(env.scenarios.readPrompt("s2", "p-new")).toBe("");
    const preview = env.versions.rollbackPreview(created.release.id);
    expect(preview.recoverable).toBe(true);
    expect(preview.targetDigest).not.toBe(preview.currentDigest);
    const rolled = await env.versions.rollbackRelease(created.release.id, {
      requestId: "rb-create-prompt",
      expectedHeadRevisionId: preview.currentRevisionId,
      confirmationToken: preview.confirmationToken,
    });
    expect(rolled.release.action).toBe("rollback");
    expect(rolled.release.revertsReleaseId).toBe(created.release.id);
    expect(env.scenarios.readPrompt("s2", "p-new")).toBeNull();
    expect(rolled.release.status).toBe("committed");
    // Original release history remains readable and unchanged in status.
    expect(env.versions.store.getRelease(created.release.id)?.status).toBe("committed");
    expect(env.versions.listRevisions({ target: "scenario_prompt" }).length).toBe(3);

    // Replaying the exact rollback request returns the same result; a fresh request with the used token is rejected.
    const replay = await env.versions.rollbackRelease(created.release.id, {
      requestId: "rb-create-prompt",
      expectedHeadRevisionId: preview.currentRevisionId,
      confirmationToken: preview.confirmationToken,
    });
    expect(replay.release.id).toBe(rolled.release.id);
    await expect(
      env.versions.rollbackRelease(created.release.id, {
        requestId: "rb-create-prompt-2",
        expectedHeadRevisionId: preview.currentRevisionId,
        confirmationToken: preview.confirmationToken,
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    // Absent scenario skill -> create (whitelist restricted) -> rollback removes override, files and whitelist delta only.
    const skillKey = env.versions.resourceKey("scenario_skill", "new-skill", "s2");
    const skillContent = "---\nname: new-skill\ndescription: n\n---\nBODY\n";
    const createdSkill = await release(
      env,
      skillKey,
      skillContent,
      () => {
        env.scenarios.writeSkill("s2", "new-skill", skillContent);
        const current = env.scenarios.get("s2")!;
        env.scenarios.update("s2", { ...scenarioInput(current), skills: [...(current.skills ?? []), "new-skill"] });
      },
      { action: "create" },
    );
    expect(env.scenarios.get("s2")?.skills).toEqual(["base", "new-skill"]);
    const skillPreview = env.versions.rollbackPreview(createdSkill.release.id);
    expect(skillPreview.recoverable).toBe(true);
    expect(skillPreview.impact.filesToRemove).toContain("SKILL.md");
    expect(skillPreview.impact.whitelistDelta).toEqual({ before: ["base", "new-skill"], after: ["base"] });
    await env.versions.rollbackRelease(createdSkill.release.id, {
      requestId: "rb-create-skill",
      expectedHeadRevisionId: skillPreview.currentRevisionId,
      confirmationToken: skillPreview.confirmationToken,
    });
    expect(existsSync(path.join(env.scenarios.skillDir("s2"), "new-skill"))).toBe(false);
    expect(env.scenarios.get("s2")?.skills).toEqual(["base"]);

    // Create then explicit delete records a delete release; snapshot history has initial/create/delete revisions.
    const p2 = env.versions.resourceKey("scenario_prompt", "p2", "s2");
    env.clock.now += 1000;
    await release(env, p2, "X", () => env.scenarios.writePrompt("s2", "p2", "X"), { action: "create" });
    env.clock.now += 1000;
    const expectedDelete = env.versions.expectedAfterDelete(p2);
    const deleted = await env.versions.performRelease({
      requestId: "req-delete-p2",
      action: "delete",
      resourceKey: p2,
      expectedAfter: expectedDelete,
      source: { kind: "delete" },
      actor,
      apply: () => env.scenarios.deletePrompt("s2", "p2"),
    });
    expect(deleted.release.action).toBe("delete");
    expect(env.scenarios.readPrompt("s2", "p2")).toBeNull();
    expect(env.versions.listRevisions({ target: "scenario_prompt" }).filter((r) => r.resourceKey.name === "p2").length).toBe(3);
  });

  it("blocks rollback on external edits/stale heads, rejects cross-resource diffs and recovers interrupted releases", async () => {
    const env = makeEnv();
    env.scenarios.create({ id: "s3", name: "Scenario 3" });
    env.scenarios.writePrompt("s3", "p", "OLD");
    const key = env.versions.resourceKey("scenario_prompt", "p", "s3");
    const first = await release(env, key, "NEW", () => env.scenarios.writePrompt("s3", "p", "NEW"));
    const preview = env.versions.rollbackPreview(first.release.id);
    expect(preview.recoverable).toBe(true);
    // External edit after preview makes the preview stale and rollback must fail with no write.
    env.scenarios.writePrompt("s3", "p", "EXTERNAL");
    const stale = env.versions.rollbackPreview(first.release.id);
    expect(stale.recoverable).toBe(false);
    expect(stale.unrecoverableReasons.join(" ")).toContain("外部编辑");
    await expect(
      env.versions.rollbackRelease(first.release.id, {
        requestId: "rb-stale",
        expectedHeadRevisionId: preview.currentRevisionId,
        confirmationToken: preview.confirmationToken,
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(env.scenarios.readPrompt("s3", "p")).toBe("EXTERNAL");
    // Explicit adoption preserves the external content as history and moves the head.
    env.clock.now += 1000;
    const adopted = await env.versions.adoptExternal(key, "adopt-external-p");
    expect(adopted.release.action).toBe("external_adopt");
    expect(env.scenarios.readPrompt("s3", "p")).toBe("EXTERNAL");
    const histories = env.versions.listRevisions({ target: "scenario_prompt" }).filter((r) => r.resourceKey.name === "p");
    expect(histories.some((rev) => rev.externalChange === true)).toBe(true);
    expect(histories.some((rev) => rev.source.kind === "external_adopt")).toBe(true);
    expect(histories.find((rev) => rev.isHead)?.externalChange).toBe(false);
    // Cross-resource diff is rejected.
    env.scenarios.writePrompt("s3", "other", "O1");
    const otherKey = env.versions.resourceKey("scenario_prompt", "other", "s3");
    const other = await release(env, otherKey, "O2", () => env.scenarios.writePrompt("s3", "other", "O2"));
    expect(() => env.versions.diffRelease(other.release.id, first.release.id)).toThrow(RuntimeError);

    // Orphan skill directory with a symlink fails capture before write.
    const linked = path.join(env.scenarios.skillDir("s3"), "linked");
    mkdirSync(linked, { recursive: true });
    symlinkSync(path.join(env.tmp, "target"), path.join(linked, "link"));
    expect(() => env.versions.capture(env.versions.resourceKey("scenario_skill", "linked", "s3"))).toThrow(RuntimeError);

    // Interrupted release recovery: prepared + after files already present -> committed; prepared without writes -> aborted.
    env.clock.now += 1000;
    const recoverKey = env.versions.resourceKey("scenario_prompt", "recover", "s3");
    const before = env.versions.capture(recoverKey);
    const beforeRef = env.versions.store.saveSnapshot(env.clock.now, recoverKey, before.snapshot, before.contents);
    const expectedAfter: ResourceSnapshot = { ...before.snapshot, exists: true, content: "AFTER-CRASH" };
    const expectedRef = env.versions.store.saveSnapshot(env.clock.now, recoverKey, expectedAfter, {});
    const prepared: Release = {
      schemaVersion: 1,
      id: "rel_recover_after",
      requestId: "req-recover-after",
      action: "manual_edit",
      status: "prepared",
      resourceKey: recoverKey,
      beforeSnapshotRef: beforeRef,
      expectedAfterSnapshotRef: expectedRef,
      beforeRevisionId: null,
      afterRevisionId: null,
      revertsReleaseId: null,
      changes: [],
      refreshStatus: "pending",
      actor,
      postChecks: [],
      createdAt: env.clock.now,
      updatedAt: env.clock.now,
    };
    env.versions.store.saveRelease(prepared);
    env.scenarios.writePrompt("s3", "recover", "AFTER-CRASH");
    // Second prepared release with no write on disk -> aborted.
    const abortKey = env.versions.resourceKey("scenario_prompt", "abort", "s3");
    const abortBefore = env.versions.capture(abortKey);
    const abortBeforeRef = env.versions.store.saveSnapshot(env.clock.now, abortKey, abortBefore.snapshot, abortBefore.contents);
    const abortExpectedRef = env.versions.store.saveSnapshot(env.clock.now, abortKey, { ...abortBefore.snapshot, exists: true, content: "NEVER" }, {});
    env.versions.store.saveRelease({
      ...prepared,
      id: "rel_recover_abort",
      requestId: "req-recover-abort",
      resourceKey: abortKey,
      beforeSnapshotRef: abortBeforeRef,
      expectedAfterSnapshotRef: abortExpectedRef,
    });
    const recovery = env.versions.recoverOnStartup();
    expect(recovery.recovered).toBe(1);
    expect(recovery.aborted).toBe(1);
    const recoveredRelease = env.versions.store.getRelease("rel_recover_after");
    expect(recoveredRelease?.status).toBe("committed");
    expect(recoveredRelease?.afterRevisionId).toBeTruthy();
    expect(env.versions.store.getHead(recoverKey)?.snapshotRef).toBeTruthy();
    expect(env.versions.store.getRelease("rel_recover_abort")?.status).toBe("aborted");
    expect(env.scenarios.readPrompt("s3", "recover")).toBe("AFTER-CRASH");
    expect(env.scenarios.readPrompt("s3", "abort")).toBeNull();
  });

  it("records refresh_pending on session refresh failure and lets retry-refresh commit without republishing", async () => {
    const env = makeEnv();
    env.scenarios.create({ id: "s4", name: "Scenario 4", systemPrompt: "OLD" });
    const key = env.versions.resourceKey("scenario_system_prompt", "system-prompt", "s4");
    env.refresh.failReload = false;
    const result = await release(
      env,
      key,
      "NEW",
      () => {
        const current = env.scenarios.get("s4")!;
        env.scenarios.update("s4", { ...scenarioInput(current), systemPrompt: "NEW" });
      },
      {
        refresh: async () => {
          throw new Error("session refresh failed");
        },
      },
    );
    expect(result.release.status).toBe("refresh_pending");
    expect(result.release.refreshStatus).toBe("pending");
    expect(result.release.refreshError).toContain("session refresh failed");
    expect(result.release.afterRevisionId).toBeTruthy();
    const revisionCount = env.versions.listRevisions({ target: "scenario_system_prompt" }).length;
    const retried = await env.versions.retryRefresh(result.release.id);
    expect(retried.status).toBe("committed");
    expect(retried.refreshStatus).toBe("ok");
    // Retrying refresh does not create another revision or write the resource again.
    expect(env.versions.listRevisions({ target: "scenario_system_prompt" }).length).toBe(revisionCount);
    expect(env.scenarios.get("s4")?.systemPrompt).toBe("NEW");
  });
});
