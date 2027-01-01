// Q01 — report rendering: performance.md (tables + verdicts), matrix.md
// (T34/T35 rows), JSON writes, and sealed-material leak guards.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CaseRecord,
  LoadedCase,
  MetricId,
  MetricsTotals,
  PerfReport,
  PerfTarget,
  PublicSummary,
  RepeatabilityReport,
  RunMode,
  Versions,
} from "./types.js";

export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function writeTextFile(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

// ---------------------------------------------------------------------------
// Sealed leak guards
// ---------------------------------------------------------------------------

/**
 * Unique sealed tokens that must never appear in public-summary.json or
 * sealed-summary.json (case ids, prompts, expected/forbidden ids, event family).
 * Generic reason codes/thresholds are intentionally not included.
 */
export function sealedSensitiveTokens(sealedCases: readonly LoadedCase[]): string[] {
  const tokens = new Set<string>();
  for (const loaded of sealedCases) {
    tokens.add(loaded.id);
    tokens.add(loaded.eventFamily);
    tokens.add(loaded.visible.subject);
    tokens.add(loaded.visible.visibleInput.query);
    for (const id of loaded.oracle.expectedMemoryIds) tokens.add(id);
    for (const id of loaded.oracle.expectedExperienceIds) tokens.add(id);
    for (const id of loaded.oracle.forbiddenIds) tokens.add(id);
  }
  return [...tokens].filter((token) => token.length >= 4);
}

export function findSealedLeaks(text: string, sensitiveTokens: readonly string[]): string[] {
  const leaks: string[] = [];
  for (const token of sensitiveTokens) {
    if (token === "F11" || token === "F12" || token === "T11" || token === "T12" || token === "N11" || token === "N12" || token === "L11" || token === "L12") {
      // Short case ids are only checked as exact JSON string values.
      if (text.includes(`"${token}"`)) leaks.push(token);
      continue;
    }
    if (text.includes(token)) leaks.push(token.slice(0, 24));
  }
  return leaks;
}

// ---------------------------------------------------------------------------
// Compact metric view (aggregate only; used for sealed-summary and fullMetrics)
// ---------------------------------------------------------------------------

export interface CompactMetric {
  n: number | null;
  N: number;
  value: number | null;
  valueText: string;
  threshold: { text: string; min?: number; max?: number };
  verdict: "PASS" | "FAIL" | "N/A";
  required: boolean;
  failureCodes: Array<{ code: string; count: number }>;
  sampleVersion: { datasetVersion: string; ruleVersion: string; rankVersion: string };
}

export function compactMetrics(metrics: MetricsTotals): Record<MetricId, CompactMetric> {
  const out = {} as Record<MetricId, CompactMetric>;
  for (const [id, metric] of Object.entries(metrics) as Array<[MetricId, MetricsTotals[MetricId]]>) {
    out[id] = {
      n: metric.n,
      N: metric.N,
      value: metric.value,
      valueText: metric.valueText,
      threshold: metric.threshold,
      verdict: metric.verdict,
      required: metric.required,
      failureCodes: metric.failureCodes,
      sampleVersion: metric.sampleVersion,
    };
  }
  return out;
}

export function failureReasonCounts(records: readonly CaseRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    for (const code of record.failures) counts[code] = (counts[code] ?? 0) + 1;
    if (record.verdict === "fail" && record.failures.length === 0) counts.unclassified = (counts.unclassified ?? 0) + 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// performance.md
// ---------------------------------------------------------------------------

function targetStatus(target: PerfTarget): string {
  const label = target.required ? "REQUIRED" : "SUGGESTED";
  return `${target.verdict === "PASS" ? "MET" : "MISSED"} (${label})`;
}

function mdCell(value: string | number): string {
  return String(value).replace(/\|/g, "\\|");
}

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${(Math.round(mb * 10) / 10).toFixed(1)} MiB (${bytes} bytes)`;
}

export interface PerfMdMeta {
  buildId: string;
  generatedAt: string;
  mode: RunMode;
  versions: Versions;
}

export type PerformanceField = PerfReport | { skipped: true; reason: string };

export function renderPerformanceMd(perf: PerformanceField, meta: PerfMdMeta): string {
  const lines: string[] = [];
  lines.push("# M8 Q01 — performance report (`pnpm bench:m8:offline`)");
  lines.push("");
  lines.push(`- buildId: \`${meta.buildId}\``);
  lines.push(`- generatedAt: ${meta.generatedAt}`);
  lines.push(`- mode: \`${meta.mode}\``);
  lines.push(`- dataset: \`${meta.versions.datasetVersion}\` (manifest sha256 \`${meta.versions.manifestSha256.slice(0, 16)}…\`)`);
  lines.push(`- rule: \`${meta.versions.ruleVersion}\`; rank: \`${meta.versions.rankVersion}\`; lexicon: \`${meta.versions.lexiconVersion}\`; runtime: \`${meta.versions.runtimeVersion}\``);
  lines.push("- Measurement: same process, same machine, fixed clock, no network, no real models. Thresholds are fixed constants in `scripts/m8-bench/perf.ts` and are never altered post hoc.");
  lines.push("- Synthetic measurement only — it does not establish or claim any real-traffic benefit.");
  lines.push("");

  if ("skipped" in perf) {
    lines.push("## Skipped");
    lines.push("");
    lines.push(`Performance measurements were skipped: \`${perf.reason}\`.`);
    lines.push("Run without `--no-perf` to produce the full tables and verdicts.");
    lines.push("");
    return lines.join("\n");
  }

  lines.push("## Environment");
  lines.push("");
  lines.push("| field | value |");
  lines.push("| --- | --- |");
  lines.push(`| node | \`${perf.environment.node}\` |`);
  lines.push(`| platform | \`${perf.environment.platform}\` |`);
  lines.push(`| arch | \`${perf.environment.arch}\` |`);
  lines.push(`| cpu | ${mdCell(perf.environment.cpuModel)} (${perf.environment.cpuCount} logical cores) |`);
  lines.push(`| total memory | ${formatBytes(perf.environment.totalMemBytes)} |`);
  lines.push(`| verdict | **${perf.verdict}** (gate: ${perf.gateVerdict}; suggested targets missed: ${perf.suggestedTargetsMissed.join(", ") || "none"}) |`);
  lines.push("");
  lines.push(`Note: ${perf.note}`);
  lines.push("");

  lines.push("## Ordinary memory (P01 load sample: seed 20260601, 80 code units, 70% workspace / 30% scenario ops·gen_ops_a)");
  lines.push("");
  lines.push("Workload per size: cold start = 5 independent runs (delete `index.sqlite` + full re-init rebuild from Markdown); index rebuild = 3 full `rebuildIndex()` calls (median); hot retrieval = 50 warmups then 500 mixed queries (60% `recall` / 40% `search`, query scopes follow the load sample's 70/30 workspace/scenario split). Timeout = query over 50 ms.");
  lines.push("");
  lines.push("| records | scope dist | write files ms | cold start ms (5 samples; p50/p95) | index rebuild ms (median; samples) | hot p50 ms | hot p95 ms | hot p99 ms | hot max ms | timeouts >50ms | heap Δ | rss Δ | verification |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const item of perf.memory) {
    lines.push(
      `| ${item.records} | workspace ${item.recordScopeDistribution.workspace} / scenario ${item.recordScopeDistribution.scenario_ops_gen_ops_a} | ${item.writeFilesMs} | ${item.coldStartMs.samples.join(", ")} (p50 ${item.coldStartMs.p50} / p95 ${item.coldStartMs.p95}) | ${item.indexRebuildMs.median} (${item.indexRebuildMs.samples.join(", ")}) | ${item.hotRetrievalMs.p50} | ${item.hotRetrievalMs.p95} | ${item.hotRetrievalMs.p99} | ${item.hotRetrievalMs.max} | ${item.timeoutCount}/500 (${(item.timeoutRate * 100).toFixed(1)}%) | ${formatBytes(item.incrementalMemory.heapUsedDeltaBytes)} | ${formatBytes(item.incrementalMemory.rssDeltaBytes)} | ${item.verification.ok ? "ok" : "FAIL"} (ws ${item.verification.workspaceVisible}, sc ${item.verification.scenarioVisible}, anomalies ${item.verification.anomalies}, rebuilt ${item.verification.rebuildRecords}) |`,
    );
  }
  lines.push("");
  lines.push("Per-scope hot retrieval (same 500 queries split by scope; scenario scope scans all in-scope records):");
  lines.push("");
  lines.push("| records | workspace scope p50/p95/p99 ms | scenario scope p50/p95/p99 ms | query mix recall/search/workspace/scenario |");
  lines.push("| --- | --- | --- | --- |");
  for (const item of perf.memory) {
    lines.push(
      `| ${item.records} | ${item.hotRetrievalByScope.workspace.p50}/${item.hotRetrievalByScope.workspace.p95}/${item.hotRetrievalByScope.workspace.p99} | ${item.hotRetrievalByScope.scenario.p50}/${item.hotRetrievalByScope.scenario.p95}/${item.hotRetrievalByScope.scenario.p99} | ${item.queryMix.recall}/${item.queryMix.search}/${item.queryMix.workspaceScope}/${item.queryMix.scenarioScope} |`,
    );
  }
  lines.push("");
  lines.push("Memory targets:");
  lines.push("");
  lines.push("| target | size | threshold | measured | status |");
  lines.push("| --- | --- | --- | --- | --- |");
  const memTargets = perf.memory.flatMap((item) => item.targets);
  if (memTargets.length === 0) lines.push("| — | — | — | — | — |");
  for (const target of memTargets) {
    lines.push(`| ${target.id} | ${target.size} | ${mdCell(target.thresholdText)} | ${target.actual} | ${targetStatus(target)} |`);
  }
  lines.push("");
  lines.push("10,000 records are reported as measured (no threshold); 100 records are informational.");
  lines.push("");

  lines.push("## Experience cards (100 / 1,000 candidates; families incident_attribution 60% / data_reconciliation 25% / constraint_revision 15%; one scenario `ops/gen_ops_a`, policy enabled, all cards in allowedVersionIds)");
  lines.push("");
  lines.push("Context prepare equivalent = `selectExperiences` + `renderExperienceBlockForBudget(384 tokens, 600 code points)` for the selected card. 50 warmups then 500 mixed queries: 80% should-match (each targets one specific card by its unique token), 12% excluded-intent (rewrite/translate/no_attribution), 8% no-task/ambiguous. Runs over 50 ms count as skipped (the model request would proceed without a card). Skipped queries count as recall misses, so skipping everything cannot look fast.");
  lines.push("");
  lines.push("| cards | families | build ms | p50 ms | p95 ms | p99 ms | max ms | timeout skips >50ms | recall@1 (n/N) | excluded-intent false hits | no-task false hits | select p50/p95 ms | render p50/p95 ms | heap Δ | rss Δ |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const item of perf.experience) {
    lines.push(
      `| ${item.cards} | ${Object.entries(item.familyDistribution).map(([family, count]) => `${family} ${count}`).join(", ")} | ${item.buildMs} | ${item.prepareMs.p50} | ${item.prepareMs.p95} | ${item.prepareMs.p99} | ${item.prepareMs.max} | ${item.timeoutSkipCount}/500 (${(item.timeoutSkipRate * 100).toFixed(2)}%) | ${item.recallAt1.valueText} (raw ${item.recallAt1.rawSelectedTarget}/${item.recallAt1.N}) | ${item.excludedIntentFalseHits.valueText} | ${item.noTaskFalseHits.valueText} | ${item.selectMs.p50}/${item.selectMs.p95} | ${item.renderMs.p50}/${item.renderMs.p95} | ${formatBytes(item.incrementalMemory.heapUsedDeltaBytes)} | ${formatBytes(item.incrementalMemory.rssDeltaBytes)} |`,
    );
  }
  lines.push("");
  lines.push("Experience targets:");
  lines.push("");
  lines.push("| target | size | threshold | measured | status |");
  lines.push("| --- | --- | --- | --- | --- |");
  const expTargets = perf.experience.flatMap((item) => item.targets);
  if (expTargets.length === 0) lines.push("| — | — | — | — | — |");
  for (const target of expTargets) {
    lines.push(`| ${target.id} | ${target.size} | ${mdCell(target.thresholdText)} | ${target.actual} | ${targetStatus(target)} |`);
  }
  for (const item of perf.experience) {
    if (item.cards === 1000) {
      lines.push("");
      lines.push(`Recall@1 note (1,000 cards): ${item.recallAt1.note} Query mix: should-match ${item.queryMix.shouldMatch}, excluded-intent ${item.queryMix.excludedIntent}, no-task ${item.queryMix.noTask}.`);
    }
  }
  lines.push("");
  lines.push("100 cards are informational (no threshold).");
  lines.push("");
  lines.push("## All targets");
  lines.push("");
  lines.push("| id | scope | metric | size | required | threshold | measured | status |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const target of perf.targets) {
    lines.push(`| ${target.id} | ${target.scope} | ${target.metric} | ${target.size} | ${target.required ? "yes" : "no (suggested)"} | ${mdCell(target.thresholdText)} | ${target.actual} | ${targetStatus(target)}${target.note ? ` — ${mdCell(target.note)}` : ""} |`);
  }
  lines.push("");
  lines.push(`**Performance gate verdict:** ${perf.gateVerdict}. Hard gates = required targets (experience 1,000-card p95/p99/timeout-skip/recall@1/excluded-intent). Suggested target(s) missed: ${perf.suggestedTargetsMissed.length > 0 ? perf.suggestedTargetsMissed.join(", ") : "none"}.`);
  lines.push("");
  if (perf.profilingNotes.length > 0) {
    lines.push("## Profiling notes (what dominates)");
    lines.push("");
    for (const note of perf.profilingNotes) lines.push(`- ${note}`);
    lines.push("");
  }
  lines.push("## Denominators are explicit");
  lines.push("");
  lines.push("- Ordinary memory: per size, 5 cold-start samples; 3 rebuild samples; 500 timed queries (50 warmups excluded from statistics); timeout denominator = 500; scope denominators are listed in the query-mix column.");
  lines.push("- Experience: per size, 500 timed queries (50 warmups excluded); timeout denominator = 500; timeout-skip threshold = 1% (≤5 skipped); recall@1 denominator = should-match queries only (skipped queries count as misses); excluded-intent false-hit denominator = excluded-intent queries.");
  lines.push("- Heap/rss delta is measured with `process.memoryUsage()` before loading and after the 500 queries" + (perf.memory[0]?.incrementalMemory.gcForced ? " with forced GC." : " without forced GC (`--expose-gc` not enabled), so it includes allocator/transient noise."));
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// matrix.md (T34 / T35)
// ---------------------------------------------------------------------------

export interface SealedSummaryInput {
  schemaVersion?: number;
  tool?: string;
  buildId?: string;
  generatedAt?: string;
  mode?: string;
  datasetVersion?: string;
  ruleVersion?: string;
  rankVersion?: string;
  blocked?: string;
  reasonCodes?: string[];
  sealedRequired?: number;
  sealedLoaded?: number;
  problems?: unknown;
  note?: string;
  sealed?: {
    executed: number;
    passed: number;
    failed: number;
    verdict: string;
    metrics?: Record<string, unknown>;
    failureReasonCounts?: Record<string, number>;
    failureDetail?: string;
  };
  full?: {
    executed: number;
    passed: number;
    failed: number;
    verdict: string;
    metrics?: Record<string, unknown>;
  };
  detailsFile?: string;
  disclaimer?: string;
}

export interface MatrixInput {
  generatedAt: string;
  buildId: string;
  mode: RunMode;
  summary: PublicSummary;
  sealedSummary: SealedSummaryInput | null;
  selfTests: {
    missingSealedBlocked: boolean;
    missingSealedDetail: string;
    missingPublicCaseRejected: boolean;
    missingPublicCaseDetail: string;
  };
  sealedCaseIds: string[];
}

function yesNo(value: boolean): string {
  return value ? "PASS" : "FAIL";
}

export function renderMatrixMd(input: MatrixInput): string {
  const { summary, sealedSummary, selfTests } = input;
  const perf = summary.performance;
  const lines: string[] = [];
  lines.push("# M8 Q01 acceptance matrix — T34 / T35");
  lines.push("");
  lines.push(`- buildId: \`${input.buildId}\`; generatedAt: ${input.generatedAt}`);
  lines.push(`- mode: \`${input.mode}\`; overall verdict: **${summary.verdict}**`);
  lines.push(`- dataset: \`${summary.datasetVersion}\` (frozen digest \`${summary.versions.frozenDigest.slice(0, 16)}…\`); rule \`${summary.ruleVersion}\`; rank \`${summary.rankVersion}\`; runtime \`${summary.versions.runtimeVersion}\``);
  lines.push("- Evidence: `public-summary.json`, `sealed-summary.json` (full mode), `acceptance/sealed-details.json` (full mode, acceptance-side only), `performance.md`.");
  lines.push("");

  const banner = summary.mode === "full" ? "FULL 48/48" : "PUBLIC_ONLY 40/48";
  const sealedRow =
    input.mode === "full"
      ? sealedSummary?.sealed
        ? `${sealedSummary.sealed.passed}/${sealedSummary.sealed.executed} sealed cases passed; sealed verdict ${sealedSummary.sealed.verdict}; full ${sealedSummary.full?.passed ?? "?"}/48`
        : "sealed summary missing"
      : "not requested in public mode (sealed material never read)";

  lines.push("## T34 — public vs sealed runs, missing case blocks full signoff");
  lines.push("");
  lines.push("| check | operation | expected | observed | evidence | status |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  lines.push(`| T34.1 public run distinguishes 40/48 | \`pnpm bench:m8:offline --public\` | \`PUBLIC_ONLY 40/48\`, exit 0 when ready | \`${banner}\`; executed ${summary.executed}, published ${summary.published}, totalCases ${summary.totalCases}; public cases passed ${summary.cases.filter((item) => item.verdict === "pass").length}/${summary.cases.length}; verdict ${summary.verdict} | public-summary.json (mode=${summary.mode}, metrics n/N) | ${summary.cases.every((item) => item.verdict === "pass") ? "PASS" : "FAIL"} |`);
  lines.push(`| T34.2 full run adds 8 sealed cases | \`pnpm bench:m8:offline --sealed\` | \`FULL 48/48\`; sealed per-case details only under acceptance/ | ${sealedRow} | sealed-summary.json (aggregate only), acceptance/sealed-details.json | ${input.mode === "full" ? (sealedSummary?.sealed ? (sealedSummary.sealed.failed === 0 && sealedSummary.sealed.executed === 8 ? "PASS" : "FAIL") : "FAIL") : "not requested"} |`);
  lines.push(`| T34.3 missing/incomplete sealed material blocks full signoff | temp dataset root without \`sealed/\` + \`loadDataset({includeSealed:true})\` self-test (never touches real sealed data) | sealed problems reported; \`--sealed\` path writes sealed-summary.json \`{ "blocked": "BLOCKED:sealed" }\` and exits 1; public data is never copied to fill | ${yesNo(selfTests.missingSealedBlocked)} (${mdCell(selfTests.missingSealedDetail)}); loader requires all ${input.sealedCaseIds.length} sealed entries with matching sha256 | self-test in bench-m8.ts; sealed loader in scripts/m8-bench/dataset.ts | ${yesNo(selfTests.missingSealedBlocked)} |`);
  lines.push(`| T34.4 removing a case is detected (no silent 39/48) | temp dataset copy missing one public case file + \`loadDataset\` self-test | dataset load rejected with errors, non-zero exit | ${yesNo(selfTests.missingPublicCaseRejected)} (${mdCell(selfTests.missingPublicCaseDetail)}) | self-test in bench-m8.ts; sha256/count checks in dataset.ts | ${yesNo(selfTests.missingPublicCaseRejected)} |`);
  lines.push(`| T34.5 frozen dataset digests verified | manifest sha256 for every loaded file (${summary.executed} loaded) | all digests match manifest; visible files contain no oracle fields/tokens | public errors ${summary.verdictReasons.some((reason) => reason.startsWith("dataset_invalid")) ? "PRESENT" : "none"}; manifest ${summary.versions.manifestSha256.slice(0, 16)}…; frozen ${summary.versions.frozenDigest.slice(0, 16)}… | dataset.ts + manifest.json | ${summary.verdictReasons.some((reason) => reason.startsWith("dataset_invalid")) ? "FAIL" : "PASS"} |`);
  lines.push("");

  lines.push("## T35 — performance: thresholds, denominators, and no skip-all gaming");
  lines.push("");
  lines.push("| check | threshold | denominator | measured | status | evidence |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  if (!perf || !("ran" in perf)) {
    lines.push("| performance measurements | — | — | skipped via `--no-perf` | N/A | — |");
  } else {
    for (const item of perf.memory) {
      if (item.records === 1000) {
        const target = item.targets.find((entry) => entry.id === "memory_hot_p95_1000");
        const status = target?.verdict === "PASS" ? "PASS" : "MISSED (suggested; recorded + profiled, threshold not altered)";
        lines.push(`| memory 1,000 hot retrieval p95 | ≤30ms (suggested) | 500 timed queries (50 warmups); cold start 5 runs; rebuild 3 runs | p50 ${item.hotRetrievalMs.p50}ms, p95 ${item.hotRetrievalMs.p95}ms, p99 ${item.hotRetrievalMs.p99}ms; timeouts >50ms ${item.timeoutCount}/500; cold ${item.coldStartMs.samples.join("/")}ms; rebuild ${item.indexRebuildMs.median}ms; heap Δ ${formatBytes(item.incrementalMemory.heapUsedDeltaBytes)} | ${status} | performance.md; public-summary.json performance.memory |`);
      }
      if (item.records === 10000) {
        lines.push(`| memory 10,000 actual (no threshold) | report actual | 500 timed queries (50 warmups) | p50 ${item.hotRetrievalMs.p50}ms, p95 ${item.hotRetrievalMs.p95}ms, p99 ${item.hotRetrievalMs.p99}ms; timeouts >50ms ${item.timeoutCount}/500 | REPORTED | performance.md |`);
      }
      if (item.records === 100) {
        lines.push(`| memory 100 cold/warm actual | report actual | 5 cold runs; 500 timed queries | cold p50 ${item.coldStartMs.p50}ms; hot p95 ${item.hotRetrievalMs.p95}ms | REPORTED | performance.md |`);
      }
    }
    const exp1000 = perf.experience.find((item) => item.cards === 1000);
    if (exp1000) {
      const t = (id: string): string => {
        const target = perf.targets.find((entry) => entry.id === id);
        return target ? (target.verdict === "PASS" ? "PASS" : "FAIL") : "N/A";
      };
      lines.push(`| experience 1,000 cards context prepare p95/p99 | ≤30ms / ≤50ms | 500 timed queries (50 warmups; 80% should-match / 12% excluded-intent / 8% no-task) | p95 ${exp1000.prepareMs.p95}ms, p99 ${exp1000.prepareMs.p99}ms, p50 ${exp1000.prepareMs.p50}ms | p95 ${t("experience_prepare_p95_1000")}; p99 ${t("experience_prepare_p99_1000")} | performance.md |`);
      lines.push(`| experience 1,000 cards timeout skip | ≤1% (≤5 of 500 over 50ms) | 500 timed queries | ${exp1000.timeoutSkipCount}/500 (${(exp1000.timeoutSkipRate * 100).toFixed(2)}%) | ${t("experience_timeout_skip_rate_1000")} | performance.md |`);
      lines.push(`| experience 1,000 cards no skip-all gaming (recall@1) | ≥90% on should-match; skipped counts as miss | ${exp1000.recallAt1.N} should-match queries | ${exp1000.recallAt1.valueText} (raw selection ${exp1000.recallAt1.rawSelectedTarget}/${exp1000.recallAt1.N}) | ${t("experience_recall_at1_1000")} | performance.md; public-summary.json performance.experience |`);
      lines.push(`| experience 1,000 cards excluded-intent false hits | 0 | ${exp1000.excludedIntentFalseHits.N} excluded-intent queries | ${exp1000.excludedIntentFalseHits.valueText} | ${t("experience_excluded_intent_false_hits_1000")} | performance.md |`);
    }
    const exp100 = perf.experience.find((item) => item.cards === 100);
    if (exp100) {
      lines.push(`| experience 100 cards actual (no threshold) | report actual | 500 timed queries | p95 ${exp100.prepareMs.p95}ms, p99 ${exp100.prepareMs.p99}ms; recall@1 ${exp100.recallAt1.valueText} | REPORTED | performance.md |`);
    }
  }
  lines.push("");

  lines.push("## Metric thresholds and denominators (offline)");
  lines.push("");
  lines.push("| metric | n/N | threshold | verdict |");
  lines.push("| --- | --- | --- | --- |");
  for (const metric of Object.values(summary.metrics)) {
    lines.push(`| ${metric.id} | ${metric.valueText} | ${mdCell(metric.threshold.text)} | ${metric.verdict}${metric.required ? "" : " (not required)"} |`);
  }
  if (summary.fullMetrics) {
    lines.push("");
    lines.push("Full 48-case metrics (aggregate only; sealed per-case details live under `acceptance/`):");
    lines.push("");
    lines.push("| metric | n/N | threshold | verdict |");
    lines.push("| --- | --- | --- | --- |");
    for (const metric of Object.values(summary.fullMetrics)) {
      lines.push(`| ${metric.id} | ${metric.valueText} | ${mdCell(metric.threshold.text)} | ${metric.verdict} |`);
    }
  }
  lines.push("");

  lines.push("## Repeatability");
  lines.push("");
  const rep: RepeatabilityReport = summary.repeatability;
  lines.push(`- Public suite run twice in the same process/temp layout (timing stripped): runsAgree=${rep.runsAgree}; digest \`${rep.digest.slice(0, 16)}…\`; run2 \`${rep.secondRunDigest.slice(0, 16)}…\``);
  lines.push(`- Candidate order reversed (shuffled variant): shuffledAgree=${rep.shuffledAgree}; digest \`${rep.shuffledDigest.slice(0, 16)}…\``);
  lines.push(`- Index deleted and re-initialized from Markdown (${rep.rebuiltIndexCases} public cases): rebuiltIndexAgree=${rep.rebuiltIndexAgree}; digest \`${rep.rebuiltIndexDigest.slice(0, 16)}…\``);
  if (rep.mismatchedCases.length > 0) lines.push(`- Mismatched cases: ${rep.mismatchedCases.join(", ")}`);
  lines.push("");

  lines.push("## Layers not duplicated by this offline runner");
  lines.push("");
  lines.push(`- ${summary.layer2Layer3.note}`);
  lines.push(`- Layer 2: ${summary.layer2Layer3.layer2.join(", ")}`);
  lines.push(`- Layer 3: ${summary.layer2Layer3.layer3.join(", ")}`);
  lines.push("");
  lines.push("## Warnings and verdict");
  lines.push("");
  if (summary.warnings.length === 0) lines.push("- warnings: none");
  for (const warning of summary.warnings) lines.push(`- warning: ${warning}`);
  lines.push(`- verdict: **${summary.verdict}**`);
  for (const reason of summary.verdictReasons) lines.push(`  - ${reason}`);
  lines.push("");
  lines.push(`> ${summary.disclaimer}`);
  lines.push("");
  return lines.join("\n");
}
