// M7 F03 — legacy compatibility fixture factory.
//
// Builds `packages/runtime/test/fixtures/m7-legacy/` from the real EvalCenter / ScenarioStore
// code paths (so environment digests, run vectors and cycle reports are genuine), then:
//   - replaces random generated IDs with stable synthetic IDs (cyc_legacy_*, run_legacy_*, …)
//   - replaces absolute temp paths with `$AGENT_HOME` / `$AGENT_WORKSPACE` / `$M7_TMP`
//   - adds hand-written legacy-shaped records (old scenarios, minimal manual draft, auto draft,
//     historical promoted proposal with only `previousContent`)
//
// Regenerate with:
//   pnpm --filter @reprise-lab/runtime exec tsx test/helpers/m7-legacy-factory.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createM7Harness, textReply } from "./m7-harness.js";

const LEGACY_STAMP = Date.UTC(2026, 0, 10, 8, 0, 0);
const USAGE = { inputTokens: 6, outputTokens: 6, totalTokens: 12 };

function walkFiles(root: string, rel = ""): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(root, childRel));
    else if (entry.isFile()) out.push(childRel);
  }
  return out;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export interface LegacyFixtureBuildResult {
  targetRoot: string;
  ids: Record<string, string>;
}

export async function buildLegacyFixture(targetRoot: string): Promise<LegacyFixtureBuildResult> {
  const h = createM7Harness({
    prefix: "m7-legacy-build",
    startMs: Date.UTC(2026, 0, 15, 9, 0, 0),
    defaultModel: "mock/mock-1",
  });
  const tick = (ms = 1000) => h.clock.advance(ms);
  const ids: Record<string, string> = {};
  const stable = (generated: string | undefined, stableId: string): string => {
    if (!generated) throw new Error(`missing generated id for ${stableId}`);
    ids[generated] = stableId;
    return stableId;
  };

  h.kernel
    .on("LEGACY_ARCHIVED_PROMPT", textReply("LEGACY_BAD", USAGE))
    .on("LEGACY_PROMOTED_PROMPT", (input) => textReply(input.promptAppend?.includes("LEGACY_NEW_PROMPT") ? "LEGACY_GOOD" : "LEGACY_BAD", USAGE))
    .on("LEGACY_BASELINES_PROMPT", textReply("LEGACY_BAD"));

  try {
    // ---- 1. Archived cycle with a recorded baseline (read-only protection sample) ----
    h.scenarios.create({
      id: "legacy-scn-archived",
      name: "旧场景-归档循环",
      description: "归档循环引用的场景",
      model: "mock/mock-1",
      systemPrompt: "LEGACY_ARCHIVED_SYS",
    });
    tick();
    const archivedCycle = h.center.createCycle({
      scenarioId: "legacy-scn-archived",
      sessionId: "sess_legacy_archived",
      title: "旧版归档循环",
      goal: "归档后的历史仍可读取但不可修改",
    });
    stable(archivedCycle.id, "cyc_legacy_archived");
    tick();
    h.center.createCycleSuiteFromTasks(archivedCycle.id, {
      id: "suite_legacy_archived",
      name: "旧版归档任务集",
      scenarioId: "legacy-scn-archived",
      passThreshold: 1,
      tasks: [
        {
          id: "archived-target",
          name: "归档目标题",
          prompt: "LEGACY_ARCHIVED_PROMPT",
          split: "target",
          checks: [{ type: "contains", value: "LEGACY_GOOD" }],
        },
      ],
    });
    tick();
    const archivedBaseline = await h.center.runEval({ suiteId: "suite_legacy_archived" });
    if (archivedBaseline.status !== "completed") throw new Error(`archived baseline failed: ${archivedBaseline.error}`);
    stable(archivedBaseline.id, "run_legacy_archived_baseline");
    tick();
    h.center.archiveCycle(archivedCycle.id);
    tick();

    // ---- 2. Promoted cycle with post-check and a previousContent-only proposal ----
    h.scenarios.create({
      id: "legacy-scn-promoted",
      name: "旧场景-已晋升",
      description: "已晋升循环引用的场景",
      model: "mock/mock-1",
      systemPrompt: "LEGACY_PROMOTED_SYS",
    });
    h.scenarios.writePrompt("legacy-scn-promoted", "style", "LEGACY_OLD_PROMPT");
    tick();
    const promotedCycle = h.center.createCycle({
      scenarioId: "legacy-scn-promoted",
      sessionId: "sess_legacy_promoted",
      title: "旧版已晋升循环",
      goal: "已晋升并完成上线后复测",
    });
    stable(promotedCycle.id, "cyc_legacy_promoted");
    tick();
    h.center.createCycleSuiteFromTasks(promotedCycle.id, {
      id: "suite_legacy_promoted",
      name: "旧版已晋升任务集",
      scenarioId: "legacy-scn-promoted",
      passThreshold: 1,
      tasks: [
        {
          id: "promoted-target",
          name: "已晋升目标题",
          prompt: "LEGACY_PROMOTED_PROMPT",
          split: "target",
          checks: [{ type: "contains", value: "LEGACY_GOOD" }],
        },
      ],
    });
    tick();
    const promotedBaseline = await h.center.runEval({ suiteId: "suite_legacy_promoted" });
    if (promotedBaseline.status !== "completed") throw new Error(`promoted baseline failed: ${promotedBaseline.error}`);
    stable(promotedBaseline.id, "run_legacy_promoted_baseline");
    tick();
    const proposal = h.center.createCycleProposal(promotedCycle.id, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "style",
      content: "LEGACY_NEW_PROMPT",
      rationale: "旧版已晋升候选（仅记录 previousContent）",
    });
    stable(proposal.id, "prop_legacy_promoted");
    tick();
    const evaluated = await h.center.evaluateProposal(proposal.id);
    if (evaluated.status !== "passed" || !evaluated.evalRunId) {
      throw new Error(`promoted candidate evaluation did not pass: ${JSON.stringify({ status: evaluated.status, reasons: evaluated.gateReasons })}`);
    }
    stable(evaluated.evalRunId, "run_legacy_promoted_candidate");
    tick();
    await h.center.approveProposal(proposal.id);
    tick();
    const { job: postJob } = h.center.startCyclePostCheck(promotedCycle.id);
    stable(postJob.id, "job_legacy_post_check");
    tick(500);
    const finished = await h.center.waitForJob(postJob.id);
    if (finished.status !== "completed") throw new Error(`post-check job failed: ${finished.status} ${finished.error ?? ""}`);
    const latestPromoted = h.store.getCycle(promotedCycle.id);
    if (!latestPromoted?.postPromotionRunId) throw new Error("post-check did not record a run");
    stable(latestPromoted.postPromotionRunId, "run_legacy_postcheck");
    tick();

    // ---- 3. Cycle with both working baseline modes (recorded + baseline_mock) ----
    h.scenarios.create({
      id: "legacy-scn-baselines",
      name: "旧场景-双工作基线",
      description: "同时保留 recorded 与 baseline_mock 工作基线",
      model: "mock/mock-1",
      systemPrompt: "LEGACY_BASELINES_SYS",
    });
    tick();
    const baselinesCycle = h.center.createCycle({
      scenarioId: "legacy-scn-baselines",
      sessionId: "sess_legacy_baselines",
      title: "旧版双工作基线循环",
      goal: "两种工作基线模式都可读取且有效",
    });
    stable(baselinesCycle.id, "cyc_legacy_baselines");
    tick();
    h.center.createCycleSuiteFromTasks(baselinesCycle.id, {
      id: "suite_legacy_baselines",
      name: "旧版双基线任务集",
      scenarioId: "legacy-scn-baselines",
      passThreshold: 1,
      tasks: [
        {
          id: "baselines-target",
          name: "双基线目标题",
          prompt: "LEGACY_BASELINES_PROMPT",
          split: "target",
          checks: [{ type: "contains", value: "LEGACY_GOOD" }],
        },
      ],
    });
    tick();
    const recordedBaseline = await h.center.runEval({ suiteId: "suite_legacy_baselines" });
    if (recordedBaseline.status !== "completed") throw new Error(`recorded baseline failed: ${recordedBaseline.error}`);
    stable(recordedBaseline.id, "run_legacy_baselines_recorded");
    tick();
    const mockBaseline = await h.center.runEval({ suiteId: "suite_legacy_baselines", mcpMock: true });
    if (mockBaseline.status !== "completed") throw new Error(`mock baseline failed: ${mockBaseline.error}`);
    stable(mockBaseline.id, "run_legacy_baselines_mock");
    tick();

    // ---- Materialize with stable IDs / portable paths ----
    const sourceRoot = h.agentHome;
    const files = walkFiles(sourceRoot);
    const rawByRel = new Map<string, string>();
    for (const rel of files) rawByRel.set(rel, readFileSync(path.join(sourceRoot, rel), "utf8"));

    // Explicit mapping first (created entities), then deterministic mapping for remaining random ids.
    const explicitEntries = Object.entries(ids).sort((a, b) => b[0].length - a[0].length);
    const applyExplicit = (text: string): string => {
      let out = text;
      for (const [generated, stableId] of explicitEntries) out = out.split(generated).join(stableId);
      return out;
    };
    // Traverse in stable (already-renamed) path order so rebuilt fixtures are byte-identical.
    const orderedFiles = [...files].sort((a, b) => applyExplicit(a).localeCompare(applyExplicit(b)));
    const genericMap = new Map<string, string>();
    const genericCounters = new Map<string, number>();
    for (const rel of orderedFiles) {
      const text = applyExplicit(rawByRel.get(rel)!);
      for (const match of text.matchAll(/\b([a-z][a-z0-9]*)_([0-9a-f]{12})\b/g)) {
        const token = match[0];
        if (genericMap.has(token)) continue;
        const prefix = match[1]!;
        const next = (genericCounters.get(prefix) ?? 0) + 1;
        genericCounters.set(prefix, next);
        genericMap.set(token, `${prefix}_legacy_${String(next).padStart(3, "0")}`);
      }
    }
    const replaceAllKnown = (text: string): string => {
      let out = applyExplicit(text);
      for (const [token, stableId] of genericMap) out = out.split(token).join(stableId);
      out = out.split(h.agentHome).join("$AGENT_HOME");
      out = out.split(h.workspace).join("$AGENT_WORKSPACE");
      out = out.split(h.tmp).join("$M7_TMP");
      return out;
    };

    // Keep hand-written docs (README.md) in the fixture root; only replace generated data.
    rmSync(path.join(targetRoot, "agent-home"), { recursive: true, force: true });
    rmSync(path.join(targetRoot, "workspace"), { recursive: true, force: true });
    rmSync(path.join(targetRoot, "manifest.json"), { force: true });
    const targetHome = path.join(targetRoot, "agent-home");
    for (const rel of files) {
      const mappedRel = replaceAllKnown(rel);
      const targetFile = path.join(targetHome, ...mappedRel.split("/"));
      mkdirSync(path.dirname(targetFile), { recursive: true });
      writeFileSync(targetFile, replaceAllKnown(rawByRel.get(rel)!), "utf8");
    }
    mkdirSync(path.join(targetRoot, "workspace"), { recursive: true });
    writeFileSync(path.join(targetRoot, "workspace", ".gitkeep"), "");

    // ---- Hand-written legacy-shaped records (old formats without newer fields) ----
    const fingerprint = createHash("sha256").update("legacy-auto-correction").digest("hex");

    writeJson(path.join(targetHome, "scenarios", "legacy-scn-on", "scenario.json"), {
      discoveryEnabled: true,
      id: "legacy-scn-on",
      name: "旧场景-开启发现",
      description: "旧版 discoveryEnabled=true 且没有新策略字段（仅生成草稿的受限行为）",
      model: "mock/mock-1",
      mcpServers: null,
      skills: null,
      permissions: null,
      systemPrompt: "LEGACY_SYS_ON",
      createdAt: LEGACY_STAMP,
      updatedAt: LEGACY_STAMP,
    });

    // Minimal old record: optional fields were absent in earlier versions.
    writeJson(path.join(targetHome, "scenarios", "legacy-scn-off", "scenario.json"), {
      id: "legacy-scn-off",
      name: "旧场景-关闭发现",
      discoveryEnabled: false,
      createdAt: LEGACY_STAMP,
      updatedAt: LEGACY_STAMP,
    });

    // Hand-made draft without any of the newer optional fields.
    writeJson(path.join(targetHome, "evals", "cycles", "cyc_legacy_manual_draft.json"), {
      id: "cyc_legacy_manual_draft",
      title: "旧版手建草稿",
      goal: "手工创建的草稿循环（无新字段）",
      scenarioId: "legacy-scn-off",
      source: { sessionId: "sess_legacy_manual_001", sessionTitle: "旧会话-手工草稿" },
      evolutionIds: [],
      proposalIds: [],
      workingBaselineRunIds: {},
      status: "draft",
      events: [
        {
          id: "evt_legacy_manual_001",
          ts: LEGACY_STAMP,
          kind: "cycle.created",
          actor: "user",
          message: "新建改进循环：旧版手建草稿",
          ref: { type: "eval_cycle", id: "cyc_legacy_manual_draft" },
        },
      ],
      createdAt: LEGACY_STAMP,
      updatedAt: LEGACY_STAMP,
    });

    // Existing auto-discovered draft (legacy discovery evidence).
    writeJson(path.join(targetHome, "evals", "cycles", "cyc_legacy_auto_draft.json"), {
      id: "cyc_legacy_auto_draft",
      title: "自动发现 · 用户明确纠正了回答",
      goal: "核查运行 run_legacy_live_001 中的线索：用户明确纠正了回答。请先确认问题能否复现。",
      scenarioId: "legacy-scn-on",
      source: {
        sessionId: "sess_legacy_auto_001",
        sessionTitle: "旧会话-自动草稿",
        discovery: {
          observedAt: LEGACY_STAMP - 60_000,
          runId: "run_legacy_live_001",
          kind: "correction",
          fingerprint,
        },
      },
      evolutionIds: [],
      proposalIds: [],
      workingBaselineRunIds: {},
      status: "draft",
      events: [
        {
          id: "evt_legacy_auto_001",
          ts: LEGACY_STAMP,
          kind: "cycle.created",
          actor: "system",
          message: "新建改进循环：自动发现 · 用户明确纠正了回答",
          ref: { type: "eval_cycle", id: "cyc_legacy_auto_draft" },
        },
      ],
      createdAt: LEGACY_STAMP,
      updatedAt: LEGACY_STAMP,
    });

    // Historical promoted proposal: only `previousContent`, no full snapshot / whitelist / attachment evidence.
    writeJson(path.join(targetHome, "evals", "proposals", "prop_legacy_old_promoted.json"), {
      id: "prop_legacy_old_promoted",
      kind: "skill",
      target: "scenario_skill",
      name: "legacy-skill",
      content: "---\nname: legacy-skill\ndescription: 旧版晋升技能\n---\n\nLEGACY_SKILL_NEW\n",
      rationale: "旧版晋升记录（仅 previousContent，无完整快照）",
      suiteId: "suite_legacy_promoted",
      scenarioId: "legacy-scn-promoted",
      status: "promoted",
      baselineScore: 0,
      evalScore: 1,
      gatePassed: true,
      createdAt: LEGACY_STAMP,
      updatedAt: LEGACY_STAMP + 1000,
      evaluatedAt: LEGACY_STAMP + 500,
      promotedAt: LEGACY_STAMP + 1000,
      promotedPath: "$AGENT_HOME/scenarios/legacy-scn-promoted/skills/legacy-skill/SKILL.md",
      previousContent: "---\nname: legacy-skill\ndescription: 旧版晋升技能\n---\n\nLEGACY_SKILL_OLD\n",
    });

    const manifest = {
      schemaVersion: 1,
      fixtureVersion: 1,
      generatedBy: "packages/runtime/test/helpers/m7-legacy-factory.ts",
      note: "全部为合成数据。仅含历史记录与稳定 ID；加载时不得重写文件、不得启动模型调用。",
      baseTimestamp: LEGACY_STAMP,
      legacyScenarios: {
        discoveryOn: "legacy-scn-on",
        discoveryOff: "legacy-scn-off",
      },
      legacyCycles: {
        manualDraft: "cyc_legacy_manual_draft",
        autoDraft: "cyc_legacy_auto_draft",
      },
      generated: {
        archived: { cycleId: "cyc_legacy_archived", suiteId: "suite_legacy_archived", baselineRunId: "run_legacy_archived_baseline" },
        promoted: {
          cycleId: "cyc_legacy_promoted",
          suiteId: "suite_legacy_promoted",
          baselineRunId: "run_legacy_promoted_baseline",
          proposalId: "prop_legacy_promoted",
          candidateRunId: "run_legacy_promoted_candidate",
          postCheckRunId: "run_legacy_postcheck",
          postCheckJobId: "job_legacy_post_check",
        },
        baselines: {
          cycleId: "cyc_legacy_baselines",
          suiteId: "suite_legacy_baselines",
          recordedRunId: "run_legacy_baselines_recorded",
          mockRunId: "run_legacy_baselines_mock",
        },
        historicalPromotedProposal: "prop_legacy_old_promoted",
      },
      canonicalizedEventIds: genericMap.size,
    };
    writeJson(path.join(targetRoot, "manifest.json"), manifest);
    return { targetRoot, ids };
  } finally {
    h.dispose();
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2] ?? path.resolve(import.meta.dirname, "..", "fixtures", "m7-legacy");
  const result = await buildLegacyFixture(target);
  console.log(`[m7-legacy-factory] rebuilt ${result.targetRoot} (${Object.keys(result.ids).length} stable ids)`);
}
