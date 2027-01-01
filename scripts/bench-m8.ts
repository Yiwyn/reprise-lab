// M8 Q01 — offline benchmark runner (`pnpm bench:m8:offline`).
//
//   pnpm bench:m8:offline --public    # 40 public cases; prints PUBLIC_ONLY 40/48
//   pnpm bench:m8:offline --sealed    # full 48 cases (public 40 + sealed 8); prints FULL 48/48
//   pnpm bench:m8:offline --public --no-perf
//   pnpm bench:m8:offline --sealed --build-id m8-20260101-120000
//
// Layer 1 (pure selector, real built runtime from packages/*/dist):
//   - K02 ordinary memory visibility (effectiveVisible + real MemoryStore over
//     temp Markdown files with init rebuild and delete-index re-init rebuild);
//   - C01 experience selection (selectExperiences) + render/budget + shadow check;
//   - exact oracle comparison, repeat/shuffle stability, repeatability digests;
//   - metric dictionary and offline thresholds (n/N, per-family, per-split,
//     failure codes, sample version).
// Performance (same process, unless --no-perf): P01 load sample 100/1,000/10,000
// ordinary memories; 100/1,000 experience cards with a 50ms deadline + recall@1.
//
// Sealed material (`benchmarks/m8/sealed/`) is only read with `--sealed`.
// Sealed per-case details are written only to artifacts/m8/<build-id>/acceptance/
// sealed-details.json; sealed-summary.json is aggregate-only. Missing or
// incomplete sealed material prints BLOCKED:sealed and exits non-zero.
//
// Layer 2 (fake-kernel request capture) and layer 3 (local demo + HTTP/browser)
// are covered by packages/runtime/test/m8/context-*.test.ts and e2e/m8.mjs and
// are intentionally not duplicated here. No network, no real models, fixed
// per-case asOf clock. Synthetic benchmark only — never a real-traffic claim.

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadDataset } from "./m8-bench/dataset.js";
import {
  compactMetrics,
  failureReasonCounts,
  findSealedLeaks,
  renderMatrixMd,
  renderPerformanceMd,
  sealedSensitiveTokens,
  writeJsonFile,
  writeTextFile,
  type MatrixInput,
} from "./m8-bench/reports.js";
import type {
  CaseRecord,
  FailureRecord,
  LayerNote,
  LoadedCase,
  MetricsBlock,
  PerfReport,
  PublicSummary,
  RepeatabilityReport,
  RunMode,
  Versions,
} from "./m8-bench/types.js";
import { canonicalJson, stableDigest, uniqueStrings } from "./m8-bench/util.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_BENCHMARK_ROOT = path.join(REPO_ROOT, "benchmarks", "m8");
const ARTIFACT_ROOT = path.join(REPO_ROOT, "artifacts", "m8");
const DEFAULT_BUILD_ID = "local-dev";
const DISCLAIMER =
  "Synthetic benchmark (new synthetic events; no real names or raw memories). Offline selection/performance measurements only — never establishes or claims real-traffic benefit.";

interface CliArgs {
  mode: RunMode;
  perf: boolean;
  buildId: string;
  benchmarkRoot: string;
}

const USAGE =
  "usage: bench-m8 [--public | --sealed] [--no-perf] [--build-id ID] [--benchmark-root DIR]\n" +
  "  --public   run the 40 public cases only (default); prints PUBLIC_ONLY 40/48\n" +
  "  --sealed   run the full 48 cases (public 40 + sealed 8); prints FULL 48/48\n" +
  "  --no-perf  skip the performance section\n" +
  "  --build-id artifact directory under artifacts/m8/<build-id> (default local-dev)";

function parseArgs(argv: string[]): CliArgs | { error: string } {
  let mode: RunMode = "public";
  let sawPublic = false;
  let sawSealed = false;
  let perf = true;
  let buildId = DEFAULT_BUILD_ID;
  let benchmarkRoot = process.env.REPRISE_M8_BENCH_ROOT
    ? path.resolve(process.env.REPRISE_M8_BENCH_ROOT)
    : DEFAULT_BENCHMARK_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string | null => (i + 1 < argv.length ? argv[++i]! : null);
    if (arg === "--public") {
      sawPublic = true;
      mode = "public";
    } else if (arg === "--sealed") {
      sawSealed = true;
      mode = "full";
    } else if (arg === "--no-perf") {
      perf = false;
    } else if (arg === "--perf") {
      perf = true;
    } else if (arg === "--build-id" || arg.startsWith("--build-id=")) {
      const value = arg.startsWith("--build-id=") ? arg.slice("--build-id=".length) : next();
      if (!value) return { error: "--build-id requires a value" };
      buildId = value;
    } else if (arg === "--benchmark-root" || arg.startsWith("--benchmark-root=")) {
      const value = arg.startsWith("--benchmark-root=") ? arg.slice("--benchmark-root=".length) : next();
      if (!value) return { error: "--benchmark-root requires a value" };
      benchmarkRoot = path.resolve(value);
    } else if (arg === "--help" || arg === "-h") {
      return { error: USAGE };
    } else {
      return { error: `unknown argument: ${arg}\n${USAGE}` };
    }
  }
  if (sawPublic && sawSealed) return { error: "--public and --sealed are mutually exclusive" };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(buildId)) {
    return { error: `invalid --build-id (allowed: letters, digits, '.', '_', '-'; must start alphanumeric): ${buildId}` };
  }
  return { mode, perf, buildId, benchmarkRoot };
}

// ---------------------------------------------------------------------------
// Built-version freshness check (dist must exist and be newer than src)
// ---------------------------------------------------------------------------

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function checkDistFreshness(): string[] {
  const errors: string[] = [];
  const targets: Array<{ name: string; dist: string; src: string }> = [
    { name: "@reprise-lab/protocol", dist: "packages/protocol/dist/index.js", src: "packages/protocol/src" },
    { name: "@reprise-lab/runtime", dist: "packages/runtime/dist/index.js", src: "packages/runtime/src" },
  ];
  for (const target of targets) {
    const distAbs = path.join(REPO_ROOT, target.dist);
    const srcAbs = path.join(REPO_ROOT, target.src);
    if (!existsSync(distAbs)) {
      errors.push(`missing ${target.dist} for ${target.name} — run \`pnpm build\` first`);
      continue;
    }
    if (!existsSync(srcAbs)) {
      errors.push(`missing source directory ${target.src}`);
      continue;
    }
    const distMtime = statSync(distAbs).mtimeMs;
    let newestFile = "";
    let newestMtime = -1;
    for (const file of walkFiles(srcAbs)) {
      const mtime = statSync(file).mtimeMs;
      if (mtime > newestMtime) {
        newestMtime = mtime;
        newestFile = file;
      }
    }
    if (newestMtime > distMtime) {
      errors.push(
        `stale dist: ${path.relative(REPO_ROOT, newestFile)} is newer than ${target.dist} — run \`pnpm build\` first`,
      );
    }
  }
  if (!existsSync(path.join(REPO_ROOT, "packages", "runtime", "test", "m8", "fixtures.ts"))) {
    errors.push("missing packages/runtime/test/m8/fixtures.ts (P01 load-sample fixtures)");
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Self-tests for T34 (temp copies; sealed material is never read)
// ---------------------------------------------------------------------------

function selfTestMissingSealedBlocked(realRoot: string): { ok: boolean; detail: string } {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m8-bench-selftest-nosealed-"));
  try {
    cpSync(path.join(realRoot, "manifest.json"), path.join(tmp, "manifest.json"));
    symlinkSync(path.join(realRoot, "public"), path.join(tmp, "public"), "dir");
    const result = loadDataset({ root: tmp, includeSealed: true });
    const ok =
      result.sealedProblems.length > 0 &&
      result.sealedLoaded === 0 &&
      result.sealedLoaded !== result.manifest.sealedCount &&
      result.publicCases.length === 40;
    const detail = `sealed loaded ${result.sealedLoaded}/${result.manifest.sealedCount}; problems ${result.sealedProblems.map((p) => `${p.code}x${p.count}`).join(", ") || "none"}; public loaded ${result.publicCases.length}/40`;
    return { ok, detail };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function selfTestMissingPublicCaseRejected(realRoot: string): { ok: boolean; detail: string } {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "m8-bench-selftest-missingcase-"));
  try {
    cpSync(path.join(realRoot, "manifest.json"), path.join(tmp, "manifest.json"));
    // Resolve symlinks first so the copy is a real directory inside `tmp` and
    // the subsequent removal can never reach the real dataset.
    const realPublic = realpathSync(path.join(realRoot, "public"));
    const tmpPublic = path.join(tmp, "public");
    cpSync(realPublic, tmpPublic, { recursive: true });
    const expectedReal = path.join(realpathSync(tmp), "public");
    if (lstatSync(tmpPublic).isSymbolicLink() || realpathSync(tmpPublic) !== expectedReal) {
      throw new Error("self-test copy was not isolated inside the temp directory");
    }
    rmSync(path.join(tmpPublic, "cases", "F01.json"), { force: true });
    const result = loadDataset({ root: tmp, includeSealed: false });
    const ok =
      result.publicErrors.some((error) => error.startsWith("F01:")) &&
      result.publicErrors.some((error) => error.includes("public_cases_loaded")) &&
      result.publicCases.length === 39;
    const detail = `public loaded ${result.publicCases.length}/40; errors ${result.publicErrors.length}`;
    return { ok, detail };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function readPackageVersion(relPath: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(REPO_ROOT, relPath), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

function digestRecords(records: readonly CaseRecord[], snapshot: (record: CaseRecord) => unknown): string {
  return stableDigest(records.map((record) => snapshot(record)));
}

function failureRecords(records: readonly CaseRecord[]): FailureRecord[] {
  return records
    .filter((record) => record.verdict === "fail")
    .map((record) => ({
      caseId: record.caseId,
      split: record.split,
      family: record.family,
      critical: record.critical,
      failures: record.failures,
      forbiddenHits: record.forbiddenHits,
      expected: record.expected,
      selected: record.selected,
      reasonCodes: record.reasonCodes,
    }));
}

function relToRepo(absPath: string): string {
  const rel = path.relative(REPO_ROOT, absPath);
  return rel && !rel.startsWith("..") ? rel : absPath;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`[bench:m8] ${parsed.error}`);
    process.exitCode = 1;
    return;
  }
  const args = parsed;
  const generatedAt = new Date().toISOString();
  const artifactDir = path.join(ARTIFACT_ROOT, args.buildId);

  // 1. Built version preflight (same version as packages/*/dist).
  const distErrors = checkDistFreshness();
  if (distErrors.length > 0) {
    for (const error of distErrors) console.error(`[bench:m8] BLOCKED:dist — ${error}`);
    console.error("[bench:m8] dist is missing or stale; run `pnpm build` before benchmarking.");
    process.exitCode = 1;
    return;
  }

  // 2. Load and verify the frozen dataset (public always; sealed only with --sealed).
  let dataset;
  try {
    dataset = loadDataset({ root: args.benchmarkRoot, includeSealed: args.mode === "full" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[bench:m8] dataset load failed: ${message}`);
    process.exitCode = 1;
    return;
  }

  if (dataset.publicErrors.length > 0) {
    const summary = {
      schemaVersion: 1,
      tool: "bench:m8:offline",
      buildId: args.buildId,
      generatedAt,
      mode: args.mode,
      datasetVersion: dataset.manifest.version,
      verdict: "NOT_READY",
      verdictReasons: ["dataset_invalid"],
      errors: dataset.publicErrors,
      disclaimer: DISCLAIMER,
    };
    const summaryPath = path.join(artifactDir, "public-summary.json");
    writeJsonFile(summaryPath, summary);
    console.error(`[bench:m8] dataset verification failed (${dataset.publicErrors.length} error(s)):`);
    for (const error of dataset.publicErrors) console.error(`  - ${error}`);
    console.log("NOT_READY");
    console.log(`reports: ${relToRepo(summaryPath)}`);
    process.exitCode = 1;
    return;
  }

  if (args.mode === "full" && (dataset.sealedProblems.length > 0 || dataset.sealedCases.length !== dataset.sealedExpected || dataset.sealedCases.length !== dataset.manifest.sealedCount)) {
    const sealedSummaryPath = path.join(artifactDir, "sealed-summary.json");
    writeJsonFile(sealedSummaryPath, {
      schemaVersion: 1,
      tool: "bench:m8:offline",
      buildId: args.buildId,
      generatedAt,
      mode: "full",
      datasetVersion: dataset.manifest.version,
      blocked: "BLOCKED:sealed",
      reasonCodes: ["sealed_material_missing_or_incomplete"],
      sealedRequired: dataset.sealedExpected,
      sealedLoaded: dataset.sealedCases.length,
      problemCount: dataset.sealedProblemCount,
      problems: dataset.sealedProblems,
      note: "Full mode requires complete sealed material. Public data is never copied or substituted to fill sealed cases.",
    });
    console.log("BLOCKED:sealed");
    console.error(
      `[bench:m8] sealed material missing or incomplete (loaded ${dataset.sealedCases.length}/${dataset.sealedExpected}, problems ${dataset.sealedProblemCount}); full 48/48 signoff is blocked.`,
    );
    console.log(`reports: ${relToRepo(sealedSummaryPath)}`);
    process.exitCode = 1;
    return;
  }

  // 3. Import the real built runtime AFTER freshness preflight.
  const runtimeModule = await import("../packages/runtime/dist/index.js");
  const { M8_LEXICON_VERSION, M8_RANK_VERSION, M8_RULE_VERSION } = runtimeModule;
  if (
    typeof runtimeModule.selectExperiences !== "function" ||
    typeof runtimeModule.effectiveVisible !== "function" ||
    typeof runtimeModule.MemoryStore !== "function" ||
    typeof runtimeModule.renderExperienceBlockForBudget !== "function" ||
    typeof M8_RULE_VERSION !== "string" ||
    typeof M8_RANK_VERSION !== "string" ||
    typeof M8_LEXICON_VERSION !== "string"
  ) {
    console.error("[bench:m8] BLOCKED:dist — built runtime is missing required M8 exports; run `pnpm build`.");
    process.exitCode = 1;
    return;
  }
  const [evaluateModule, metricsModule, perfModule] = await Promise.all([
    import("./m8-bench/evaluate.js"),
    import("./m8-bench/metrics.js"),
    import("./m8-bench/perf.js"),
  ]);
  const { evaluateSuite, stableCaseSnapshot } = evaluateModule;
  const { computeMetrics, requiredMetricFailures } = metricsModule;
  const { runPerformance } = perfModule;

  const versions: Versions = {
    datasetVersion: dataset.manifest.version,
    manifestSha256: dataset.manifestSha256,
    frozenDigest: dataset.frozenDigest,
    ruleVersion: M8_RULE_VERSION,
    rankVersion: M8_RANK_VERSION,
    lexiconVersion: M8_LEXICON_VERSION,
    runtimeVersion: readPackageVersion("packages/runtime/package.json"),
    protocolVersion: readPackageVersion("packages/protocol/package.json"),
  };

  // 4. Layer 1 evaluation + repeatability runs over the public suite.
  const evalOptions = (candidateVariant: "original" | "reversed") => ({
    candidateVariant,
    datasetVersion: versions.datasetVersion,
  });
  const publicRun1 = evaluateSuite(dataset.publicCases, evalOptions("original"));
  const publicRun2 = evaluateSuite(dataset.publicCases, evalOptions("original"));
  const publicShuffled = evaluateSuite(dataset.publicCases, evalOptions("reversed"));

  const digest1 = digestRecords(publicRun1, stableCaseSnapshot);
  const digest2 = digestRecords(publicRun2, stableCaseSnapshot);
  const shuffledDigest = digestRecords(publicShuffled, stableCaseSnapshot);
  const runMismatches: string[] = [];
  const shuffleMismatches: string[] = [];
  for (let i = 0; i < publicRun1.length; i += 1) {
    const a = canonicalJson(stableCaseSnapshot(publicRun1[i]!));
    if (a !== canonicalJson(stableCaseSnapshot(publicRun2[i]!))) runMismatches.push(publicRun1[i]!.caseId);
    if (a !== canonicalJson(stableCaseSnapshot(publicShuffled[i]!))) shuffleMismatches.push(publicRun1[i]!.caseId);
  }
  const rebuiltIndexDigest = stableDigest(
    publicRun1.map((record) => ({
      caseId: record.caseId,
      rebuiltIndexVisibleIds: record.storePath.rebuiltIndexVisibleIds,
      rebuiltIndexMatches: record.storePath.rebuiltIndexMatches,
      rebuiltIndexMatchesExpected: record.storePath.rebuiltIndexMatchesExpected,
    })),
  );
  const rebuildMismatches = publicRun1
    .filter((record) => !record.storePath.rebuiltIndexMatches || !record.storePath.rebuiltIndexMatchesExpected)
    .map((record) => record.caseId);
  const repeatability: RepeatabilityReport = {
    digest: digest1,
    secondRunDigest: digest2,
    shuffledDigest,
    rebuiltIndexDigest,
    runsAgree: digest1 === digest2 && runMismatches.length === 0,
    shuffledAgree: digest1 === shuffledDigest && shuffleMismatches.length === 0,
    rebuiltIndexAgree:
      rebuildMismatches.length === 0 &&
      publicRun1.every((record) => record.storePath.rebuiltIndexMatches && record.storePath.rebuiltIndexMatchesExpected),
    candidateVariant: "reversed",
    rebuiltIndexCases: publicRun1.length,
    comparedCases: publicRun1.length,
    mismatchedCases: uniqueStrings([...runMismatches, ...shuffleMismatches, ...rebuildMismatches]),
    note: "Per-case snapshots exclude timing fields (elapsed). Run 2 repeats the whole public suite in the same process/temp layout; the shuffled run reverses candidate arrays; the rebuilt-index check deletes index.sqlite and re-initializes MemoryStore from Markdown for every public case.",
  };

  // 5. Sealed evaluation (full mode only).
  const sealedRecords: CaseRecord[] = args.mode === "full" ? evaluateSuite(dataset.sealedCases, evalOptions("original")) : [];
  const fullRecords = args.mode === "full" ? [...publicRun1, ...sealedRecords] : null;

  // 6. Metrics (public 40 always; full 48 + sealed 8 aggregate in full mode).
  const publicMetrics: MetricsBlock = computeMetrics(publicRun1, versions);
  const fullMetrics: MetricsBlock | null = fullRecords ? computeMetrics(fullRecords, versions) : null;
  const sealedMetrics: MetricsBlock | null = args.mode === "full" ? computeMetrics(sealedRecords, versions) : null;

  // 7. Performance (same process; skipped with --no-perf).
  const perf: PerfReport | null = args.perf ? runPerformance(args.buildId) : null;
  const performanceField: PublicSummary["performance"] = perf ?? { skipped: true, reason: "--no-perf" };

  // 8. Verdict.
  const runMetrics = args.mode === "full" ? fullMetrics! : publicMetrics;
  const runRecords = args.mode === "full" ? fullRecords! : publicRun1;
  const metricFailures = requiredMetricFailures(runMetrics.metrics);
  const failingCases = runRecords.filter((record) => record.verdict === "fail");
  const publicFailing = publicRun1.filter((record) => record.verdict === "fail");
  const sealedFailing = sealedRecords.filter((record) => record.verdict === "fail");
  const vetoMetrics = Object.values(runMetrics.metrics).filter((metric) => metric.veto);
  const criticalFailures = runRecords.filter((record) => record.critical && record.verdict === "fail");
  const verdictReasons: string[] = [];
  for (const failure of metricFailures) verdictReasons.push(`metric: ${failure}`);
  if (failingCases.length > 0) {
    verdictReasons.push(
      `${failingCases.length} case(s) failed (public ${publicFailing.length}${args.mode === "full" ? `, sealed ${sealedFailing.length}` : ""})`,
    );
  }
  if (vetoMetrics.length > 0) verdictReasons.push(`veto: ${vetoMetrics.map((metric) => metric.id).join(", ")}`);
  if (criticalFailures.length > 0) {
    verdictReasons.push(`veto: ${criticalFailures.length} critical case(s) failed`);
  }
  if (!repeatability.runsAgree) verdictReasons.push("repeatability: second run differs");
  if (!repeatability.shuffledAgree) verdictReasons.push("repeatability: reversed candidate order differs");
  if (!repeatability.rebuiltIndexAgree) verdictReasons.push("repeatability: rebuilt-index visible set differs");
  if (perf && perf.gateVerdict !== "PASS") {
    verdictReasons.push(
      `performance gate failed: ${perf.targets.filter((target) => target.required && target.verdict !== "PASS").map((target) => target.id).join(", ")}`,
    );
  }
  const warnings: string[] = [];
  if (perf && perf.suggestedTargetsMissed.length > 0) {
    for (const target of perf.targets.filter((entry) => !entry.required && entry.verdict === "FAIL")) {
      warnings.push(
        `performance suggested target missed: ${target.id} measured ${String(target.actual)} vs ${target.thresholdText}; profiled in performance.md (threshold not altered)`,
      );
    }
  }
  if (!args.perf) warnings.push("performance section skipped via --no-perf");
  const ready = verdictReasons.length === 0;
  const verdict: PublicSummary["verdict"] = ready ? "OFFLINE_READY" : "NOT_READY";

  const environment = perf
    ? { ...perf.environment }
    : {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        cpuCount: os.cpus().length,
      };
  const executedCases = args.mode === "full"
    ? [...dataset.publicCases, ...dataset.sealedCases]
    : dataset.publicCases;
  const asOfValues = uniqueStrings(executedCases.map((item) => String(item.visible.asOf)).sort());
  const layer2Layer3: LayerNote = {
    note: "Layer 2 (fake-kernel request capture: content, position, duplicate injection, revocation, degradation) and layer 3 (local demo + HTTP/browser permissions and interaction) are covered by packages/runtime/test/m8/context-*.test.ts and e2e/m8.mjs; this offline bench runs layer 1 (pure selector) only and does not start the server. Fake-kernel scripted replies prove wiring only, not business effect.",
    layer2: [
      "packages/runtime/test/m8/context-kernel.test.ts",
      "packages/runtime/test/m8/context-render.test.ts",
    ],
    layer3: ["e2e/m8.mjs"],
  };

  // 9. Public summary (public per-case records only, in both modes).
  const publicSummary: PublicSummary = {
    schemaVersion: 1,
    tool: "bench:m8:offline",
    buildId: args.buildId,
    generatedAt,
    mode: args.mode,
    datasetVersion: versions.datasetVersion,
    ruleVersion: versions.ruleVersion,
    rankVersion: versions.rankVersion,
    lexiconVersion: versions.lexiconVersion,
    totalCases: dataset.manifest.totalCases,
    published: dataset.manifest.published,
    executed: runRecords.length,
    versions,
    environment: {
      ...environment,
      clock: {
        asOfValues: asOfValues.map(Number),
        note: "Per-case asOf from the visible input is the only clock for selection (fixed, integer UTC ms); no wall-clock time is used in evaluation logic.",
      },
    },
    metrics: publicMetrics.metrics,
    perFamily: publicMetrics.perFamily,
    perSplit: publicMetrics.perSplit,
    failures: failureRecords(publicRun1),
    cases: publicRun1,
    repeatability,
    performance: performanceField,
    layer2Layer3,
    ...(args.mode === "full" && fullMetrics
      ? {
          fullMetrics: fullMetrics.metrics,
          fullPerFamily: fullMetrics.perFamily,
          fullPerSplit: fullMetrics.perSplit,
          sealed: {
            summaryFile: "sealed-summary.json",
            detailsFile: "acceptance/sealed-details.json",
            executed: sealedRecords.length,
            failed: sealedFailing.length,
            verdict:
              sealedMetrics &&
              requiredMetricFailures(sealedMetrics.metrics).length === 0 &&
              sealedFailing.length === 0
                ? "PASS"
                : "FAIL",
          },
        }
      : {}),
    warnings,
    verdict,
    verdictReasons,
    disclaimer: DISCLAIMER,
  };

  // 10. Sealed aggregate-only summary + acceptance-side details (full mode).
  let sealedSummaryObject: MatrixInput["sealedSummary"] = null;
  let sealedDetailsObject: unknown = null;
  if (args.mode === "full" && sealedMetrics && fullMetrics && fullRecords) {
    const sealedVerdict =
      requiredMetricFailures(sealedMetrics.metrics).length === 0 && sealedFailing.length === 0 ? "PASS" : "FAIL";
    const fullVerdict =
      requiredMetricFailures(fullMetrics.metrics).length === 0 && fullRecords.every((record) => record.verdict === "pass")
        ? "PASS"
        : "FAIL";
    sealedSummaryObject = {
      schemaVersion: 1,
      tool: "bench:m8:offline",
      buildId: args.buildId,
      generatedAt,
      mode: "full",
      datasetVersion: versions.datasetVersion,
      ruleVersion: versions.ruleVersion,
      rankVersion: versions.rankVersion,
      sealed: {
        executed: sealedRecords.length,
        passed: sealedRecords.length - sealedFailing.length,
        failed: sealedFailing.length,
        verdict: sealedVerdict,
        metrics: compactMetrics(sealedMetrics.metrics),
        failureReasonCounts: failureReasonCounts(sealedRecords),
        failureDetail: "Failure reason codes are aggregated only; per-case sealed details are under acceptance/sealed-details.json.",
      },
      full: {
        executed: fullRecords.length,
        passed: fullRecords.length - fullRecords.filter((record) => record.verdict === "fail").length,
        failed: fullRecords.filter((record) => record.verdict === "fail").length,
        verdict: fullVerdict,
        metrics: compactMetrics(fullMetrics.metrics),
      },
      detailsFile: "acceptance/sealed-details.json",
      disclaimer: DISCLAIMER,
    };
    sealedDetailsObject = {
      schemaVersion: 1,
      tool: "bench:m8:offline",
      buildId: args.buildId,
      generatedAt,
      note: "Acceptance-side per-case sealed results. Do not copy into shared reports, app resources, or model inputs.",
      cases: sealedRecords,
    };
  }

  // 11. Leak guards: sealed-sensitive tokens must not appear in shared summaries.
  const sealedTokens = sealedSensitiveTokens(dataset.sealedCases);
  const publicSummaryText = `${JSON.stringify(publicSummary, null, 2)}\n`;
  const publicLeaks = sealedTokens.length > 0 ? findSealedLeaks(publicSummaryText, sealedTokens) : [];
  if (publicLeaks.length > 0) {
    console.error(`[bench:m8] REFUSED: sealed-sensitive token(s) found in public-summary.json: ${publicLeaks.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  let sealedSummaryText = "";
  if (sealedSummaryObject) {
    sealedSummaryText = `${JSON.stringify(sealedSummaryObject, null, 2)}\n`;
    const sealedLeaks = findSealedLeaks(sealedSummaryText, sealedTokens);
    if (sealedLeaks.length > 0) {
      console.error(`[bench:m8] REFUSED: sealed-sensitive token(s) found in sealed-summary.json: ${sealedLeaks.join(", ")}`);
      process.exitCode = 1;
      return;
    }
  }

  // 12. Artifacts.
  mkdirSync(artifactDir, { recursive: true });
  const publicSummaryPath = path.join(artifactDir, "public-summary.json");
  writeFileSync(publicSummaryPath, publicSummaryText, "utf8");
  let sealedSummaryPath: string | null = null;
  let sealedDetailsPath: string | null = null;
  if (sealedSummaryObject && sealedDetailsObject) {
    sealedSummaryPath = path.join(artifactDir, "sealed-summary.json");
    writeFileSync(sealedSummaryPath, sealedSummaryText, "utf8");
    sealedDetailsPath = path.join(artifactDir, "acceptance", "sealed-details.json");
    writeJsonFile(sealedDetailsPath, sealedDetailsObject);
  }
  const perfMarkdown = renderPerformanceMd(perf ?? { skipped: true, reason: "--no-perf" }, {
    buildId: args.buildId,
    generatedAt,
    mode: args.mode,
    versions,
  });
  const performancePath = path.join(artifactDir, "performance.md");
  writeTextFile(performancePath, perfMarkdown);

  const missingSealedSelfTest = selfTestMissingSealedBlocked(args.benchmarkRoot);
  const missingCaseSelfTest = selfTestMissingPublicCaseRejected(args.benchmarkRoot);
  const sealedCaseIds = dataset.manifest.cases.filter((entry) => entry.split === "sealed").map((entry) => entry.id);
  const matrixMarkdown = renderMatrixMd({
    generatedAt,
    buildId: args.buildId,
    mode: args.mode,
    summary: publicSummary,
    sealedSummary: sealedSummaryObject,
    selfTests: {
      missingSealedBlocked: missingSealedSelfTest.ok,
      missingSealedDetail: missingSealedSelfTest.detail,
      missingPublicCaseRejected: missingCaseSelfTest.ok,
      missingPublicCaseDetail: missingCaseSelfTest.detail,
    },
    sealedCaseIds,
  });
  const matrixPath = path.join(artifactDir, "matrix.md");
  writeTextFile(matrixPath, matrixMarkdown);

  // 13. Concise console summary (never prints sealed prompts/answers/case ids).
  console.log(
    `[bench:m8] buildId=${args.buildId} mode=${args.mode} dataset=${versions.datasetVersion} rule=${versions.ruleVersion} rank=${versions.rankVersion} lexicon=${versions.lexiconVersion} runtime=${versions.runtimeVersion}`,
  );
  console.log(args.mode === "full" ? "FULL 48/48" : "PUBLIC_ONLY 40/48");
  console.log("metrics:");
  for (const metric of Object.values(runMetrics.metrics)) {
    console.log(
      `  ${metric.id.padEnd(40)} ${metric.valueText.padEnd(34)} threshold=${metric.threshold.text}  ${metric.verdict}${metric.required ? "" : " (not required)"}`,
    );
  }
  console.log(
    `repeatability: runsAgree=${repeatability.runsAgree} shuffledAgree=${repeatability.shuffledAgree} rebuiltIndexAgree=${repeatability.rebuiltIndexAgree} digest=${repeatability.digest.slice(0, 16)}`,
  );
  if (perf) {
    const mem1000 = perf.memory.find((item) => item.records === 1000);
    const exp1000 = perf.experience.find((item) => item.cards === 1000);
    console.log(
      `performance: gate=${perf.gateVerdict} verdict=${perf.verdict}` +
        (mem1000 ? ` memory1000.p95=${mem1000.hotRetrievalMs.p95}ms` : "") +
        (exp1000
          ? ` exp1000.p95=${exp1000.prepareMs.p95}ms/p99=${exp1000.prepareMs.p99}ms skip=${exp1000.timeoutSkipCount}/500 recall@1=${exp1000.recallAt1.valueText}`
          : "") +
        (perf.suggestedTargetsMissed.length > 0 ? ` suggestedMissed=${perf.suggestedTargetsMissed.join(",")}` : ""),
    );
  } else {
    console.log("performance: skipped (--no-perf)");
  }
  for (const warning of warnings) console.log(`warning: ${warning}`);
  if (ready) {
    console.log("OFFLINE_READY");
  } else {
    console.log("NOT_READY");
    for (const reason of verdictReasons) console.log(`  - ${reason}`);
  }
  if (publicFailing.length > 0) {
    console.log("public failures:");
    for (const record of publicFailing) {
      console.log(
        `  - ${record.caseId} [${record.split}/${record.family}${record.critical ? ",critical" : ""}]: ${record.failures.join(",")} | mem expected=${JSON.stringify(record.expected.memoryIds)} visible=${JSON.stringify(record.memoryVisible)} | exp expected=${JSON.stringify(record.expected.experienceIds)} selected=${JSON.stringify(record.selected)} | reason expected=${record.reasonCheck.expected} actual=${record.reasonCheck.actual}`,
      );
    }
  }
  if (args.mode === "full" && sealedFailing.length > 0) {
    console.log(`sealed failures by reason (aggregate only): ${JSON.stringify(failureReasonCounts(sealedRecords))}`);
  }
  console.log(`reports: ${relToRepo(publicSummaryPath)}`);
  if (sealedSummaryPath) console.log(`reports: ${relToRepo(sealedSummaryPath)}`);
  if (sealedDetailsPath) console.log(`reports (acceptance only): ${relToRepo(sealedDetailsPath)}`);
  console.log(`reports: ${relToRepo(performancePath)}`);
  console.log(`reports: ${relToRepo(matrixPath)}`);

  process.exitCode = ready ? 0 : 1;
}

main().catch((err) => {
  console.error(`[bench:m8] crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exitCode = 1;
});
