// Q01 — performance measurements (same process / same machine / fixed text).
//
// Ordinary memory: P01 load sample 100 / 1,000 / 10,000 records (seed 20260601,
// 80 code units, 70% workspace / 30% scenario ops·gen_ops_a) written as strict
// Markdown into a temp MemoryStore and rebuilt from files. Cold start 5
// independent runs, 50 warmups, 500 mixed queries (recall/search; query scopes
// follow the load sample's 70/30 distribution), timeout rate (>50ms), heap/rss
// delta, index rebuild time.
//
// Experience: 100 / 1,000 candidate cards across the three families (60/25/15),
// one scenario, all enabled; "context prepare" equivalent =
// selectExperiences + renderExperienceBlockForBudget; 50 warmups + 500 mixed
// queries (80% should-match, 12% excluded-intent, 8% no-task/ambiguous), a
// 50ms deadline counts slow runs as skipped, and recall@1 on the same mix is
// reported so skipping everything cannot look fast.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  FIXED_CLOCK_MS,
  INCIDENT_ATTRIBUTION_BODY,
  buildLoadSample,
} from "../../packages/runtime/test/m8/fixtures.js";
import {
  M8_RANK_VERSION,
  M8_RULE_VERSION,
  MemoryStore,
  renderExperienceBlockForBudget,
  selectExperiences,
  serializeMemoryFile,
} from "../../packages/runtime/dist/index.js";
import type { ExperienceBody, ExperienceCandidate, RecallInput } from "../../packages/runtime/dist/index.js";
import type { ExperiencePerfSize, MemoryPerfSize, PerfReport, PerfTarget } from "./types.js";
import {
  formatPercent,
  median,
  mulberry32,
  percentile,
  round3,
  summarizeLatency,
  uniqueStrings,
} from "./util.js";

const LOAD_SEED = 20260601;
const MEMORY_SIZES = [100, 1000, 10000] as const;
const EXPERIENCE_SIZES = [100, 1000] as const;
const WARMUPS = 50;
const QUERIES = 500;
const DEADLINE_MS = 50;
const MEMORY_TARGET_P95_MS_1000 = 30;
const EXP_TARGET_P95_MS_1000 = 30;
const EXP_TARGET_P99_MS_1000 = 50;
const EXP_TARGET_TIMEOUT_SKIP_RATE = 0.01;
const EXP_TARGET_RECALL_AT1 = 0.9;
const LOAD_WORDS = [
  "deploy",
  "window",
  "error",
  "request",
  "volume",
  "version",
  "rollback",
  "evidence",
  "compare",
  "timeline",
  "metric",
  "release",
  "check",
  "sample",
  "load",
] as const;

function maybeGc(): boolean {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") {
    try {
      gc();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function memoryQuery(rng: () => number, index: number, size: number): string {
  const word = (): string => LOAD_WORDS[Math.floor(rng() * LOAD_WORDS.length)] ?? "load";
  if (index % 7 === 0) return `负载记忆 ${1 + Math.floor(rng() * size)}`;
  let query = `${word()} ${word()}`;
  if (index % 5 === 0) query += ` #${1 + Math.floor(rng() * size)}`;
  return query;
}

function memoryPerf(size: number): MemoryPerfSize {
  const records = buildLoadSample({ count: size, seed: LOAD_SEED });
  const scenarioCount = Math.round(size * 0.3);
  const root = mkdtempSync(path.join(os.tmpdir(), `m8-bench-perf-mem-${size}-`));
  const home = path.join(root, "agent-home");
  const dataDir = path.join(home, "m8", "w_bench_a");
  const memoryDir = path.join(dataDir, "memory");
  const indexPath = path.join(dataDir, "index.sqlite");
  const workspaceScope = { workspaceId: "w_bench_a", scenarioId: null, scenarioGeneration: null };
  const scenarioScope = { workspaceId: "w_bench_a", scenarioId: "ops", scenarioGeneration: "gen_ops_a" };
  let store: MemoryStore | null = null;
  try {
    mkdirSync(memoryDir, { recursive: true });
    const writeStarted = performance.now();
    for (const record of records) {
      writeFileSync(path.join(memoryDir, `${record.id}.md`), serializeMemoryFile(record), "utf8");
    }
    const writeFilesMs = round3(performance.now() - writeStarted);

    const memBefore = (() => {
      maybeGc();
      return process.memoryUsage();
    })();

    // Cold start: 5 independent runs, each deleting the derived index and
    // rebuilding it from the Markdown fact source during init().
    const coldSamples: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${indexPath}${suffix}`, { force: true });
      const started = performance.now();
      const cold = new MemoryStore({ agentHome: home, workspaceId: "w_bench_a", now: () => FIXED_CLOCK_MS });
      cold.init();
      coldSamples.push(round3(performance.now() - started));
      cold.dispose();
    }

    store = new MemoryStore({ agentHome: home, workspaceId: "w_bench_a", now: () => FIXED_CLOCK_MS });
    store.init();
    const workspaceVisible = store.visibleRecords(workspaceScope, FIXED_CLOCK_MS).length;
    const scenarioVisible = store.visibleRecords(scenarioScope, FIXED_CLOCK_MS).length;
    const anomalies = store.listAnomalies().length;

    // Index rebuild time (3 full rebuilds from Markdown, median reported).
    const rebuildSamples: number[] = [];
    let rebuildRecords = 0;
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      const rebuilt = store.rebuildIndex();
      rebuildSamples.push(round3(performance.now() - started));
      rebuildRecords = rebuilt.records;
    }
    const verification = {
      workspaceVisible,
      scenarioVisible,
      anomalies,
      rebuildRecords,
      ok:
        workspaceVisible === size - scenarioCount &&
        scenarioVisible === size &&
        anomalies === 0 &&
        rebuildRecords === size,
    };

    // Deterministic query mix: scopes follow the load sample's 70/30 split;
    // 60% recall / 40% search.
    const rng = mulberry32(LOAD_SEED);
    type PerfScope = { workspaceId: string; scenarioId: string | null; scenarioGeneration: string | null };
    const plan: Array<{ scope: PerfScope; query: string; isRecall: boolean; isScenarioScope: boolean }> = [];
    for (let i = 0; i < WARMUPS + QUERIES; i += 1) {
      const isScenarioScope = i % 10 >= 7;
      const query = memoryQuery(rng, i, size);
      plan.push({
        scope: isScenarioScope ? scenarioScope : workspaceScope,
        query,
        isRecall: i % 5 < 3,
        isScenarioScope,
      });
    }
    const timedPlan = plan.slice(WARMUPS);
    const runQuery = (entry: (typeof plan)[number]): void => {
      if (entry.isRecall) store!.recall(entry.scope, entry.query, 3);
      else store!.search(entry.scope, entry.query, 4);
    };
    for (const entry of plan.slice(0, WARMUPS)) runQuery(entry);

    const durations: number[] = [];
    const workspaceDurations: number[] = [];
    const scenarioDurations: number[] = [];
    for (const entry of timedPlan) {
      const started = performance.now();
      runQuery(entry);
      const elapsed = performance.now() - started;
      durations.push(elapsed);
      (entry.isScenarioScope ? scenarioDurations : workspaceDurations).push(elapsed);
    }
    const timeoutCount = durations.filter((value) => value > DEADLINE_MS).length;
    const summary = summarizeLatency(durations);
    const wsSummary = summarizeLatency(workspaceDurations);
    const scSummary = summarizeLatency(scenarioDurations);

    const memAfter = (() => {
      maybeGc();
      return process.memoryUsage();
    })();
    const gcAvailable = typeof (globalThis as { gc?: unknown }).gc === "function";

    const targets: PerfTarget[] = [];
    if (size === 1000) {
      const verdict = summary.p95 <= MEMORY_TARGET_P95_MS_1000 ? "PASS" : "FAIL";
      targets.push({
        id: "memory_hot_p95_1000",
        scope: "memory",
        metric: "hot_retrieval_p95_ms",
        size,
        thresholdText: `<=${MEMORY_TARGET_P95_MS_1000}ms (suggested target)`,
        actual: summary.p95,
        required: false,
        verdict,
        ...(verdict === "FAIL"
          ? { note: "Suggested target missed on this host; measured values recorded and profiled, threshold not altered." }
          : {}),
      });
    }

    return {
      records: size,
      seed: LOAD_SEED,
      textLength: 80,
      recordScopeDistribution: {
        workspace: size - scenarioCount,
        scenario_ops_gen_ops_a: scenarioCount,
      },
      writeFilesMs,
      coldStartMs: {
        samples: coldSamples,
        p50: round3(median(coldSamples)),
        p95: round3(percentile(coldSamples, 95)),
      },
      indexRebuildMs: {
        samples: rebuildSamples,
        median: round3(median(rebuildSamples)),
        p95: round3(percentile(rebuildSamples, 95)),
      },
      verification,
      warmups: WARMUPS,
      queries: QUERIES,
      queryMix: {
        recall: timedPlan.filter((entry) => entry.isRecall).length,
        search: timedPlan.filter((entry) => !entry.isRecall).length,
        workspaceScope: timedPlan.filter((entry) => !entry.isScenarioScope).length,
        scenarioScope: timedPlan.filter((entry) => entry.isScenarioScope).length,
      },
      hotRetrievalMs: summary,
      hotRetrievalByScope: {
        workspace: { samples: wsSummary.samples, p50: wsSummary.p50, p95: wsSummary.p95, p99: wsSummary.p99 },
        scenario: { samples: scSummary.samples, p50: scSummary.p50, p95: scSummary.p95, p99: scSummary.p99 },
      },
      deadlineMs: DEADLINE_MS,
      timeoutCount,
      timeoutRate: round3(timeoutCount / QUERIES),
      incrementalMemory: {
        heapUsedDeltaBytes: memAfter.heapUsed - memBefore.heapUsed,
        rssDeltaBytes: memAfter.rss - memBefore.rss,
        gcForced: gcAvailable,
      },
      targets,
    };
  } finally {
    if (store) {
      try {
        store.dispose();
      } catch {
        // ignore dispose failures during cleanup
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Experience cards
// ---------------------------------------------------------------------------

const DATA_RECONCILIATION_BODY: ExperienceBody = {
  title: "核对数据差异并按口径汇总",
  when: "需要对账并定位金额差异时",
  method: ["先确认统计口径与币种", "按主键去重后求和并与明细核对", "列出差异条目和各自金额"],
  limits: ["缺少分母时不推断比例", "不合并不同币种的金额"],
  verify: "给出差异清单、合计与口径说明",
};

const CONSTRAINT_REVISION_BODY: ExperienceBody = {
  title: "只修改用户指定的筛选条件",
  when: "用户在已有条件上调整筛选时",
  method: ["保留未提及的原有条件", "只替换用户明确改动的条件", "回显修改前后的条件"],
  limits: ["不擅自扩大筛选范围", "不确定指向哪条条件时先询问"],
  verify: "复述全部生效条件并请求确认",
};

const FAMILY_CAPABILITY: Record<string, string> = {
  incident_attribution: "read_incident_evidence",
  data_reconciliation: "read_reconciliation_data",
  constraint_revision: "read_session_constraints",
};

function familyForIndex(index: number, count: number): "incident_attribution" | "data_reconciliation" | "constraint_revision" {
  const incident = Math.round(count * 0.6);
  const data = Math.round(count * 0.25);
  if (index < incident) return "incident_attribution";
  if (index < incident + data) return "data_reconciliation";
  return "constraint_revision";
}

function bodyForFamily(family: string): ExperienceBody {
  if (family === "incident_attribution") return INCIDENT_ATTRIBUTION_BODY;
  if (family === "data_reconciliation") return DATA_RECONCILIATION_BODY;
  return CONSTRAINT_REVISION_BODY;
}

function buildPerfCandidates(count: number): ExperienceCandidate[] {
  const candidates: ExperienceCandidate[] = [];
  for (let i = 0; i < count; i += 1) {
    const family = familyForIndex(i, count);
    const token = `svc${String(i).padStart(4, "0")}`;
    const requiredGroups =
      family === "incident_attribution"
        ? [["部署", "上线", "发布", "发版"], ["报错", "错误", "异常", "故障"], [token]]
        : family === "data_reconciliation"
          ? [["核对", "对账", "差异"], ["汇总", "合计", "求和"], [token]]
          : [["改成", "改为", "调整", "换成"], ["筛选", "条件", "只保留"], [token]];
    const supportingTerms =
      family === "incident_attribution"
        ? ["时间窗", "回退", "版本"]
        : family === "data_reconciliation"
          ? ["口径", "多币种", "去重"]
          : ["时间", "昨天", "条件"];
    candidates.push({
      experienceId: `exp_perf_${String(i).padStart(5, "0")}`,
      versionId: `xv_perf_${String(i).padStart(5, "0")}`,
      digest: `digest_perf_${String(i).padStart(5, "0")}`,
      family,
      methodKey: `perf.${family}.${String(i).padStart(5, "0")}`,
      scenarioId: "ops",
      scenarioGeneration: "gen_ops_a",
      body: bodyForFamily(family),
      matchSpec: {
        taskKinds: [family],
        requiredGroups,
        supportingTerms,
        excludedIntents: ["rewrite", "translate", "no_attribution"],
        requiredCapabilities: [FAMILY_CAPABILITY[family] ?? "read_incident_evidence"],
      },
      expiresAt: null,
      state: "active",
      isActivePointer: true,
      activeUsable: true,
      dependencyValid: true,
      dependencyReason: null,
      evidenceValid: true,
      evidenceReason: null,
      allowedModes: ["online", "shadow", "preview"],
    });
  }
  return candidates;
}

interface PerfQuery {
  query: string;
  bucket: "should_match" | "excluded_intent" | "no_task";
  targetIndex: number;
  excludedKind?: "rewrite" | "translate" | "no_attribution";
}

const EXCLUDED_QUERIES: Array<{ kind: "rewrite" | "translate" | "no_attribution"; query: string }> = [
  { kind: "rewrite", query: "把这段 UAT 上线报错的公告润色一下，压缩到 50 字以内。" },
  { kind: "translate", query: "把这次部署报错的排查结论翻译成英文版。" },
  { kind: "no_attribution", query: "只列日志清单，不要归因，这次部署报错不用分析原因。" },
];
const NO_TASK_QUERIES = ["帮我看看这个表格的格式。", "不要只看版本，帮我判断这次报错是不是部署引起的。"];

function shouldMatchQuery(family: string, token: string, variant: number): string {
  if (family === "incident_attribution") {
    return variant % 2 === 0
      ? `UAT 环境这次部署了新版本之后，服务 ${token} 开始报错，请结合时间窗和请求量判断是不是版本引起的故障，需要归因。`
      : `生产环境上线后服务 ${token} 持续报错，请定位是否由这次发布引起，并对比版本和回退时间窗。`;
  }
  if (family === "data_reconciliation") {
    return variant % 2 === 0
      ? `请核对 ${token} 的本周对账差异，按口径汇总合计并去重。`
      : `帮我核对 ${token} 的账目差异，按多币种口径汇总合计并去重。`;
  }
  return variant % 2 === 0
    ? `把 ${token} 的筛选条件改成只保留昨天，再调整时间条件。`
    : `在 ${token} 里调整筛选条件，只保留昨天的记录，改成按时间筛选。`;
}

function buildPerfQueries(count: number, rng: () => number): PerfQuery[] {
  const queries: PerfQuery[] = [];
  for (let i = 0; i < QUERIES; i += 1) {
    const bucket = i % 25;
    if (bucket < 20) {
      const targetIndex = Math.floor(rng() * count) % count;
      const family = familyForIndex(targetIndex, count);
      const token = `svc${String(targetIndex).padStart(4, "0")}`;
      const variant = Math.floor(rng() * 2);
      queries.push({
        query: shouldMatchQuery(family, token, variant),
        bucket: "should_match",
        targetIndex,
      });
    } else if (bucket < 23) {
      const chosen = EXCLUDED_QUERIES[(i + Math.floor(rng() * EXCLUDED_QUERIES.length)) % EXCLUDED_QUERIES.length]!;
      queries.push({ query: chosen.query, bucket: "excluded_intent", targetIndex: -1, excludedKind: chosen.kind });
    } else {
      const chosen = NO_TASK_QUERIES[(i + Math.floor(rng() * NO_TASK_QUERIES.length)) % NO_TASK_QUERIES.length]!;
      queries.push({ query: chosen, bucket: "no_task", targetIndex: -1 });
    }
  }
  return queries;
}

function experiencePerf(count: number): ExperiencePerfSize {
  const buildStarted = performance.now();
  const candidates = buildPerfCandidates(count);
  const buildMs = round3(performance.now() - buildStarted);
  const byId = new Map(candidates.map((candidate) => [candidate.experienceId, candidate] as const));
  const allowedVersionIds = candidates.map((candidate) => candidate.versionId);
  const capabilities = uniqueStrings(candidates.map((candidate) => FAMILY_CAPABILITY[candidate.family] ?? ""));
  const familyDistribution: Record<string, number> = {};
  for (const candidate of candidates) {
    familyDistribution[candidate.family] = (familyDistribution[candidate.family] ?? 0) + 1;
  }
  const budget = { maxTokens: 384, maxCodePoints: 600 };
  const renderBodyOk = candidates.every((candidate) => renderExperienceBlockForBudget(candidate.body, budget.maxTokens, budget.maxCodePoints).ok);

  const makeInput = (query: string): RecallInput => ({
    query,
    taskAnchor: null,
    scope: { workspaceId: "w_bench_a", scenarioId: "ops", scenarioGeneration: "gen_ops_a", channel: "web" },
    policy: {
      mode: "enabled",
      channels: ["web"],
      allowedVersionIds,
      perRequestBudget: 384,
      stopEpoch: 0,
      validUntil: null,
      generation: 1,
      revision: 1,
    },
    globalStopEpoch: 0,
    visibleFacts: [],
    userOverride: null,
    capabilities,
    resourceGenerations: {},
    factValues: {},
    asOf: FIXED_CLOCK_MS,
    ruleVersion: M8_RULE_VERSION,
    rankVersion: M8_RANK_VERSION,
    candidates,
    mode: "online",
    budget,
  });

  const warmupRng = mulberry32(LOAD_SEED ^ 0x5a5a5a5a);
  const warmupQueries = buildPerfQueries(count, warmupRng);
  for (const entry of warmupQueries.slice(0, WARMUPS)) {
    const out = selectExperiences(makeInput(entry.query));
    if (out.selected.length > 0) {
      const chosen = byId.get(out.selected[0]!.experienceId);
      if (chosen) renderExperienceBlockForBudget(chosen.body, budget.maxTokens, budget.maxCodePoints);
    }
  }

  const baseMem = (() => {
    maybeGc();
    return process.memoryUsage();
  })();
  const rng = mulberry32(LOAD_SEED);
  const queries = buildPerfQueries(count, rng);
  const durations: number[] = [];
  const selectDurations: number[] = [];
  const renderDurations: number[] = [];
  let timeoutSkipCount = 0;
  let shouldMatch = 0;
  let rawSelectedTarget = 0;
  let recallCorrect = 0;
  let excludedIntentQueries = 0;
  let excludedIntentFalseHits = 0;
  let noTaskQueries = 0;
  let noTaskFalseHits = 0;
  let renderFailures = 0;

  for (const entry of queries) {
    const input = makeInput(entry.query);
    const started = performance.now();
    const out = selectExperiences(input);
    const selectMs = performance.now() - started;
    let renderMs = 0;
    let renderedOk = true;
    if (out.selected.length > 0) {
      const renderStarted = performance.now();
      const chosen = byId.get(out.selected[0]!.experienceId);
      const rendered = chosen
        ? renderExperienceBlockForBudget(chosen.body, budget.maxTokens, budget.maxCodePoints)
        : { ok: false as const, reason: "missing" as const };
      renderedOk = rendered.ok;
      if (!rendered.ok) renderFailures += 1;
      renderMs = performance.now() - renderStarted;
      renderDurations.push(renderMs);
    }
    const elapsed = performance.now() - started;
    durations.push(elapsed);
    selectDurations.push(selectMs);
    const skipped = elapsed > DEADLINE_MS;
    if (skipped) timeoutSkipCount += 1;

    if (entry.bucket === "should_match") {
      shouldMatch += 1;
      const target = candidates[entry.targetIndex]!;
      const rawOk = out.selected.length > 0 && out.selected[0]!.experienceId === target.experienceId;
      if (rawOk) rawSelectedTarget += 1;
      if (rawOk && renderedOk && !skipped) recallCorrect += 1;
    } else if (entry.bucket === "excluded_intent") {
      excludedIntentQueries += 1;
      if (out.selected.length > 0) excludedIntentFalseHits += 1;
    } else {
      noTaskQueries += 1;
      if (out.selected.length > 0) noTaskFalseHits += 1;
    }
  }

  const afterMem = (() => {
    maybeGc();
    return process.memoryUsage();
  })();
  const summary = summarizeLatency(durations);
  const selectSummary = summarizeLatency(selectDurations);
  const renderSummary = summarizeLatency(renderDurations);
  const timeoutSkipRate = timeoutSkipCount / QUERIES;
  const recallValue = shouldMatch > 0 ? recallCorrect / shouldMatch : null;
  const gcAvailable = typeof (globalThis as { gc?: unknown }).gc === "function";

  const targets: PerfTarget[] = [];
  if (count === 1000) {
    targets.push({
      id: "experience_prepare_p95_1000",
      scope: "experience",
      metric: "context_prepare_p95_ms",
      size: count,
      thresholdText: `<=${EXP_TARGET_P95_MS_1000}ms`,
      actual: summary.p95,
      required: true,
      verdict: summary.p95 <= EXP_TARGET_P95_MS_1000 ? "PASS" : "FAIL",
    });
    targets.push({
      id: "experience_prepare_p99_1000",
      scope: "experience",
      metric: "context_prepare_p99_ms",
      size: count,
      thresholdText: `<=${EXP_TARGET_P99_MS_1000}ms`,
      actual: summary.p99,
      required: true,
      verdict: summary.p99 <= EXP_TARGET_P99_MS_1000 ? "PASS" : "FAIL",
    });
    targets.push({
      id: "experience_timeout_skip_rate_1000",
      scope: "experience",
      metric: "timeout_skip_rate",
      size: count,
      thresholdText: "<=1% of 500 queries (<=5 skipped over 50ms)",
      actual: round3(timeoutSkipRate),
      required: true,
      verdict: timeoutSkipRate <= EXP_TARGET_TIMEOUT_SKIP_RATE ? "PASS" : "FAIL",
    });
    targets.push({
      id: "experience_recall_at1_1000",
      scope: "experience",
      metric: "recall_at1_should_match",
      size: count,
      thresholdText: ">=90% on should-match queries (skipped counts as miss; anti skip-all guard)",
      actual: recallValue ?? 0,
      required: true,
      verdict: recallValue !== null && recallValue >= EXP_TARGET_RECALL_AT1 ? "PASS" : "FAIL",
    });
    targets.push({
      id: "experience_excluded_intent_false_hits_1000",
      scope: "experience",
      metric: "excluded_intent_false_hits",
      size: count,
      thresholdText: "0 false selections on excluded-intent queries",
      actual: excludedIntentFalseHits,
      required: true,
      verdict: excludedIntentFalseHits === 0 ? "PASS" : "FAIL",
    });
    if (!renderBodyOk || renderFailures > 0) {
      targets.push({
        id: "experience_body_render_1000",
        scope: "experience",
        metric: "body_render_ok",
        size: count,
        thresholdText: "all cards render within 384 tokens / 600 code points",
        actual: renderBodyOk ? renderFailures : "body_over_budget",
        required: true,
        verdict: "FAIL",
      });
    }
  }

  return {
    cards: count,
    familyDistribution,
    scopeDistribution: { "ops/gen_ops_a": count },
    buildMs,
    warmups: WARMUPS,
    queries: QUERIES,
    queryMix: {
      shouldMatch,
      excludedIntent: excludedIntentQueries,
      noTask: noTaskQueries,
    },
    prepareMs: summary,
    selectMs: { p50: selectSummary.p50, p95: selectSummary.p95 },
    renderMs: { p50: renderSummary.p50, p95: renderSummary.p95 },
    deadlineMs: DEADLINE_MS,
    timeoutSkipCount,
    timeoutSkipRate: round3(timeoutSkipRate),
    recallAt1: {
      n: recallCorrect,
      N: shouldMatch,
      value: recallValue,
      valueText: formatPercent(recallCorrect, shouldMatch),
      rawSelectedTarget,
      note: "A should-match query counts as recalled only when the right card is selected, rendered within budget, and the 50ms deadline is not exceeded (skipped queries count as misses). Raw selections without the deadline: " + String(rawSelectedTarget) + "/" + String(shouldMatch) + ".",
    },
    excludedIntentFalseHits: {
      n: excludedIntentFalseHits,
      N: excludedIntentQueries,
      valueText: `${excludedIntentFalseHits} false selection(s) in ${excludedIntentQueries} queries`,
    },
    noTaskFalseHits: {
      n: noTaskFalseHits,
      N: noTaskQueries,
      valueText: `${noTaskFalseHits} false selection(s) in ${noTaskQueries} queries`,
    },
    incrementalMemory: {
      heapUsedDeltaBytes: afterMem.heapUsed - baseMem.heapUsed,
      rssDeltaBytes: afterMem.rss - baseMem.rss,
      gcForced: gcAvailable,
    },
    targets,
  };
}

export function runPerformance(buildId: string): PerfReport {
  const environment = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemBytes: os.totalmem(),
  };
  const memory: MemoryPerfSize[] = [];
  for (const size of MEMORY_SIZES) memory.push(memoryPerf(size));
  const experience: ExperiencePerfSize[] = [];
  for (const size of EXPERIENCE_SIZES) experience.push(experiencePerf(size));
  const targets = [...memory.flatMap((item) => item.targets), ...experience.flatMap((item) => item.targets)];
  const requiredTargets = targets.filter((target) => target.required);
  const suggestedTargets = targets.filter((target) => !target.required);
  const gateOk = requiredTargets.every((target) => target.verdict === "PASS");
  const suggestedMissed = suggestedTargets.filter((target) => target.verdict === "FAIL").map((target) => target.id);
  const profilingNotes: string[] = [];
  for (const item of memory) {
    if (item.records !== 1000 && item.records !== 10000) continue;
    const ws = item.hotRetrievalByScope.workspace;
    const sc = item.hotRetrievalByScope.scenario;
    const missed = item.targets.some((target) => target.verdict === "FAIL");
    profilingNotes.push(
      `memory ${item.records}: hot retrieval re-reads every in-scope Markdown record per query and verifies its digest against the index (MemoryStore.loadVerifiedRecords); the parsed record + digest are cached per record and reused only when the freshly read bytes are identical, so external edits still trigger a targeted index repair, and the index lookup reads only (id, digest) columns; visible records are then scored; workspace-scope queries touch ${item.recordScopeDistribution.workspace} records (p95 ${ws.p95}ms), scenario-scope queries touch all ${item.records} records (p95 ${sc.p95}ms); mixed 70/30 workload p95 ${item.hotRetrievalMs.p95}ms (p99 ${item.hotRetrievalMs.p99}ms).${missed ? " Suggested 30ms target missed; threshold recorded as-is, not altered post hoc." : ""}`,
    );
  }
  const exp1000 = experience.find((item) => item.cards === 1000);
  if (exp1000) {
    profilingNotes.push(
      `experience 1000: selectExperiences dominates context prepare (p50 ${exp1000.selectMs.p50}ms / p95 ${exp1000.selectMs.p95}ms) while rendering the single selected card is negligible (p50 ${exp1000.renderMs.p50}ms / p95 ${exp1000.renderMs.p95}ms); per query the matcher sorts all ${exp1000.cards} candidates and filters each one (including an O(n) allowedVersionIds lookup and alias normalization per required group).`,
    );
  }
  const verdict = !gateOk ? "FAIL" : suggestedMissed.length > 0 ? "PASS_WITH_SUGGESTED_TARGET_MISSED" : "PASS";
  return {
    ran: true,
    generatedAt: new Date().toISOString(),
    buildId,
    note: "Synthetic load benchmark on the real built runtime (fixed clock, no network, no real models). Synthetic measurement only — it does not establish or claim any real-traffic benefit.",
    environment,
    memory,
    experience,
    targets,
    gateVerdict: gateOk ? "PASS" : "FAIL",
    suggestedTargetsMissed: suggestedMissed,
    verdict,
    profilingNotes,
  };
}
