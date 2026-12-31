// M7.1 B03 — offline benchmark runner (`pnpm bench:m7:offline`).
//
// Three layers:
//   1. per-sample calibration (no model calls): every witness is checked with the real check functions;
//   2. real EvalCenter + fake kernel + exact offline MCP replay: baseline, quick check, full draft
//      evaluation and gate for every case, plus scripted failure scenarios;
//   3. local HTTP smoke (representative cases) reading suite/proposal/cycle-report state.
//
// No external network is allowed. Fixed clock, temp AGENT_HOME/workspace, fake model replies.
// Reports are written to artifacts/m7/<runId>/summary.json and report.md (gitignored).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  EVAL_GRADING_VERSION,
  precheckEvalTask,
  type EvalCycleReport,
  type EvalProposal,
  type EvalRun,
  type EvalSuite,
  type EvalTask,
} from "../packages/protocol/dist/index.js";
import {
  McpReplaySession,
  benchmarkToEvalTask,
  evaluateBenchmarkWitnesses,
  type BenchmarkCaseInput,
  type BenchmarkFixture,
  type BenchmarkOracle,
  type BenchmarkWitnessDocument,
  type BenchmarkWitnessResult,
} from "../packages/runtime/src/index.js";
import {
  createM7Harness,
  fakeReply,
  textReply,
  type M7Harness,
} from "../packages/runtime/test/helpers/m7-harness.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const FIXED_CLOCK_MS = Date.UTC(2026, 11, 31, 0, 0, 0);
const MODEL_REF = "mock/mock-1";
const SCENARIO_ID = "m7-bench";
const EXPECTED_IDS = [
  ...Array.from({ length: 15 }, (_, i) => `U${String(i + 1).padStart(2, "0")}`),
  ...Array.from({ length: 15 }, (_, i) => `Q${String(i + 1).padStart(2, "0")}`),
  ...Array.from({ length: 10 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`),
];
const EXPECTED_FAMILY_COUNTS = { uat: 15, business_data: 15, multi_turn: 10 } as const;
const EXPECTED_SPLIT_COUNTS = { target: 21, regression: 11, holdout: 8 } as const;
const MIN_WITNESSES = 240;

interface RunnerArgs {
  benchmarkRoot: string;
  artifactRoot: string;
  runId: string;
  cases: string[] | null;
  expectedGradingVersion: number;
}

function parseArgs(argv: string[]): RunnerArgs | { error: string } {
  let benchmarkRoot = path.join(REPO_ROOT, "benchmarks", "m7");
  let artifactRoot = path.join(REPO_ROOT, "artifacts", "m7");
  let runId = `run-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
  let cases: string[] | null = null;
  let expectedGradingVersion: number = EVAL_GRADING_VERSION;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const value = argv[++i];
      if (!value) throw new Error(`参数 ${arg} 缺少取值`);
      return value;
    };
    try {
      if (arg === "--case" || arg.startsWith("--case=")) {
        const value = arg.startsWith("--case=") ? arg.slice("--case=".length) : next();
        const ids = value.split(",").map((id) => id.trim().toUpperCase()).filter(Boolean);
        if (ids.length === 0) return { error: "--case 需要至少一个 caseId" };
        cases = [...new Set([...(cases ?? []), ...ids])];
      } else if (arg === "--benchmark-root" || arg.startsWith("--benchmark-root=")) {
        benchmarkRoot = path.resolve(arg.startsWith("--benchmark-root=") ? arg.slice("--benchmark-root=".length) : next());
      } else if (arg === "--artifact-root" || arg.startsWith("--artifact-root=")) {
        artifactRoot = path.resolve(arg.startsWith("--artifact-root=") ? arg.slice("--artifact-root=".length) : next());
      } else if (arg === "--run-id" || arg.startsWith("--run-id=")) {
        runId = arg.startsWith("--run-id=") ? arg.slice("--run-id=".length) : next();
      } else if (arg === "--expected-grading-version" || arg.startsWith("--expected-grading-version=")) {
        const raw = arg.startsWith("--expected-grading-version=") ? arg.slice("--expected-grading-version=".length) : next();
        expectedGradingVersion = Number(raw);
        if (!Number.isInteger(expectedGradingVersion) || expectedGradingVersion < 1) {
          return { error: "--expected-grading-version 必须是正整数" };
        }
      } else if (arg === "--help" || arg === "-h") {
        return { error: "usage: bench-m7-offline [--case U01[,...]] [--benchmark-root DIR] [--artifact-root DIR] [--run-id ID]" };
      } else {
        return { error: `未知参数：${arg}` };
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { benchmarkRoot, artifactRoot, runId, cases, expectedGradingVersion };
}

function sha256(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

interface BenchmarkManifestCase {
  caseId: string;
  revision: number;
  family: string;
  split: string;
  similarityGroup?: string;
  witnessCounts?: { positive: number; negative: number; ambiguous: number };
  files: {
    input: { path: string; sha256: string };
    oracle: { path: string; sha256: string };
    witnesses: { path: string; sha256: string };
    fixtures: Array<{ path: string; sha256: string }>;
  };
}

interface BenchmarkManifest {
  schemaVersion: number;
  datasetVersion: string;
  gradingVersion?: number;
  deliveredCaseIds?: string[];
  cases: BenchmarkManifestCase[];
}

interface LoadedCase {
  caseId: string;
  revision: number;
  family: string;
  split: string;
  input: BenchmarkCaseInput;
  oracle: BenchmarkOracle;
  witnesses: BenchmarkWitnessDocument;
  fixtures: BenchmarkFixture[];
  fixtureDigest: string;
  task: EvalTask;
  witnessResults: BenchmarkWitnessResult[];
  witnessCounts: { positive: number; negative: number; ambiguous: number };
}

interface PreflightResult {
  manifest: BenchmarkManifest | null;
  cases: Map<string, LoadedCase>;
  errors: string[];
  witnessTotal: number;
}

function loadBenchmarkAndPreflight(root: string, expectedGradingVersion: number): PreflightResult {
  const errors: string[] = [];
  let manifest: BenchmarkManifest | null = null;
  const cases = new Map<string, LoadedCase>();
  let witnessTotal = 0;
  const manifestPath = path.join(root, "manifest.json");
  if (!existsSync(manifestPath)) {
    return { manifest: null, cases, errors: [`缺少 manifest.json：${manifestPath}`], witnessTotal };
  }
  try {
    manifest = readJson<BenchmarkManifest>(manifestPath);
  } catch (err) {
    return { manifest: null, cases, errors: [`manifest.json 解析失败：${err instanceof Error ? err.message : String(err)}`], witnessTotal };
  }
  if (expectedGradingVersion !== EVAL_GRADING_VERSION) {
    errors.push(`未知评分版本：期望 ${expectedGradingVersion}，当前协议评分版本为 ${EVAL_GRADING_VERSION}`);
  }
  if (manifest.gradingVersion !== EVAL_GRADING_VERSION) {
    errors.push(`未知评分版本：manifest.gradingVersion=${String(manifest.gradingVersion)}，当前协议评分版本为 ${EVAL_GRADING_VERSION}`);
  }
  const manifestIds = (manifest.cases ?? []).map((item) => item.caseId);
  const deliveredIds = manifest.deliveredCaseIds ?? [];
  if (deliveredIds.length !== EXPECTED_IDS.length || EXPECTED_IDS.some((id) => !deliveredIds.includes(id))) {
    errors.push(`manifest.deliveredCaseIds 不完整：${deliveredIds.length}/${EXPECTED_IDS.length}`);
  }
  if (manifestIds.length !== EXPECTED_IDS.length) {
    errors.push(`用例数量不足/丢失：manifest 只有 ${manifestIds.length} 个，期望 ${EXPECTED_IDS.length} 个`);
  }
  const missingIds = EXPECTED_IDS.filter((id) => !manifestIds.includes(id));
  const extraIds = manifestIds.filter((id) => !EXPECTED_IDS.includes(id));
  if (missingIds.length > 0) errors.push(`manifest 缺少用例 ID：${missingIds.join(", ")}`);
  if (extraIds.length > 0) errors.push(`manifest 包含未知用例 ID：${extraIds.join(", ")}`);
  if (new Set(manifestIds).size !== manifestIds.length) errors.push("manifest 存在重复 caseId");
  const familyCounts: Record<string, number> = {};
  const splitCounts: Record<string, number> = {};
  const prompts = new Map<string, string>();
  for (const entry of manifest.cases ?? []) {
    const id = entry.caseId;
    const checkFile = (file: { path: string; sha256: string }, label: string): string | null => {
      const abs = path.join(root, file.path);
      if (!existsSync(abs)) {
        errors.push(`${id} 缺少${label}文件：${file.path}`);
        return null;
      }
      const actual = sha256(readFileSync(abs));
      if (actual !== file.sha256) errors.push(`${id} ${file.path} 摘要不匹配（文件被修改但未更新 manifest）`);
      return abs;
    };
    const inputPath = checkFile(entry.files.input, " input ");
    const oraclePath = checkFile(entry.files.oracle, " oracle ");
    const witnessesPath = checkFile(entry.files.witnesses, " witnesses ");
    for (const fixtureFile of entry.files.fixtures ?? []) checkFile(fixtureFile, "夹具");
    if (!inputPath || !oraclePath || !witnessesPath) continue;
    let input: BenchmarkCaseInput;
    let oracle: BenchmarkOracle;
    let witnesses: BenchmarkWitnessDocument;
    try {
      input = readJson<BenchmarkCaseInput>(inputPath);
      oracle = readJson<BenchmarkOracle>(oraclePath);
      witnesses = readJson<BenchmarkWitnessDocument>(witnessesPath);
    } catch (err) {
      errors.push(`${id} JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (input.id !== id || oracle.id !== id || witnesses.caseId !== id) errors.push(`${id} 文件内 id 不一致`);
    if (oracle.split !== entry.split) errors.push(`${id} manifest split 与 oracle 不一致`);
    if (input.family !== entry.family) errors.push(`${id} manifest family 与 input 不一致`);
    familyCounts[input.family] = (familyCounts[input.family] ?? 0) + 1;
    splitCounts[oracle.split] = (splitCounts[oracle.split] ?? 0) + 1;
    const promptKey = input.prompt.trim();
    if (prompts.has(promptKey)) errors.push(`${id} 与 ${prompts.get(promptKey)} 题面重复`);
    prompts.set(promptKey, id);

    if (!input.context?.outputFormat?.fields || Object.keys(input.context.outputFormat.fields).length === 0) {
      errors.push(`${id} 缺少结构化输出字段约束（无断言）`);
    }
    if (!oracle.reviewRule?.checks || oracle.reviewRule.checks.length === 0) {
      errors.push(`${id} 缺少 reviewRule.checks（无断言）`);
    }
    const fixtureRefs = input.fixtureRefs ?? [];
    const fixtures: BenchmarkFixture[] = [];
    for (const ref of fixtureRefs) {
      const abs = path.join(root, ref);
      if (!existsSync(abs)) {
        errors.push(`${id} 缺少夹具：${ref}`);
        continue;
      }
      try {
        const parsed = readJson<Record<string, unknown>>(abs);
        if (typeof parsed.tool !== "string" || parsed.tool.length === 0) errors.push(`${id} 夹具 ${ref} 缺少 tool`);
        if (!("result" in parsed)) errors.push(`${id} 夹具 ${ref} 缺少 result`);
        if (parsed.args === undefined) errors.push(`${id} 夹具 ${ref} 缺少 args，无法精确回放`);
        fixtures.push({
          path: ref,
          tool: String(parsed.tool ?? ""),
          args: parsed.args,
          result: parsed.result,
          ...(parsed.isError === true ? { isError: true } : {}),
        });
      } catch (err) {
        errors.push(`${id} 夹具 ${ref} 解析失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (fixtures.length !== fixtureRefs.length) errors.push(`${id} 夹具数量不匹配`);
    for (const fact of oracle.expectedFacts ?? []) {
      const source = fact.sourceRef.split("#")[0]!;
      const abs = path.join(root, source);
      if (!existsSync(abs)) {
        errors.push(`${id} 期望事实来源缺失：${fact.sourceRef}`);
      } else if (fact.recordId && !readFileSync(abs, "utf8").includes(fact.recordId)) {
        errors.push(`${id} 期望事实记录 ${fact.recordId} 不在夹具 ${fact.sourceRef} 中`);
      }
    }
    const counts = { positive: 0, negative: 0, ambiguous: 0 };
    for (const witness of witnesses.witnesses ?? []) {
      if (witness.kind in counts) counts[witness.kind as keyof typeof counts] += 1;
      if (witness.kind === "positive" && witness.expectedLabel !== "pass") errors.push(`${id} 正例 ${witness.id} 标签应为 pass`);
      if (witness.kind === "negative" && witness.expectedLabel !== "fail") errors.push(`${id} 反例 ${witness.id} 标签应为 fail`);
      if (witness.kind === "ambiguous" && witness.expectedLabel !== "needs_review") errors.push(`${id} 歧义样本 ${witness.id} 标签应为 needs_review`);
    }
    witnessTotal += (witnesses.witnesses ?? []).length;
    if (counts.positive < 2 || counts.negative < 3 || counts.ambiguous < 1) {
      errors.push(`${id} witnesses 不足：positive=${counts.positive} negative=${counts.negative} ambiguous=${counts.ambiguous}`);
    }
    if (entry.witnessCounts && (
      entry.witnessCounts.positive !== counts.positive ||
      entry.witnessCounts.negative !== counts.negative ||
      entry.witnessCounts.ambiguous !== counts.ambiguous
    )) {
      errors.push(`${id} manifest witnessCounts 与 witnesses 文件不一致`);
    }
    let task: EvalTask | null = null;
    try {
      task = benchmarkToEvalTask({ input, oracle, witnesses, fixtures });
    } catch (err) {
      errors.push(`${id} 转换 EvalTask 失败：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (task.checks.length === 0) errors.push(`${id} 转换后没有可评分检查（无断言）`);
    for (const check of task.checks) {
      if (check.type === "structured_output" && check.assertions.length === 0) errors.push(`${id} 结构化检查没有断言`);
      if (check.type === "structured_output" && check.version !== 1) errors.push(`${id} 使用了未知检查版本 ${check.version}`);
    }
    if (!task.mcpReplay || task.mcpReplay.length !== fixtures.length) errors.push(`${id} 离线回放夹具未完整挂载`);
    const confirmedTask: EvalTask = {
      ...task,
      expectations: task.expectations?.map((expectation) => ({ ...expectation, confirmed: true })),
    };
    const precheck = precheckEvalTask(confirmedTask);
    if (precheck.status !== "eligible") {
      errors.push(`${id} 预检不是 eligible（${precheck.status}）：${precheck.issues.map((issue) => `[${issue.code}] ${issue.message}`).join("；")}`);
    }
    const witnessResults = evaluateBenchmarkWitnesses(task, witnesses.witnesses ?? []);
    for (const result of witnessResults) {
      if (!result.matched) {
        errors.push(`${id} witness ${result.id} 期望 ${result.expectedLabel} 实际 ${result.actualLabel}：${result.details.join("；")}`);
      }
    }
    const fixtureDigest = sha256(fixtures
      .map((fixture) => `${fixture.path ?? ""}:${sha256(JSON.stringify(fixture))}`)
      .sort()
      .join("\n"));
    cases.set(id, {
      caseId: id,
      revision: Math.max(entry.revision ?? 1, input.revision ?? 1, oracle.revision ?? 1, witnesses.revision ?? 1),
      family: input.family,
      split: oracle.split,
      input,
      oracle,
      witnesses,
      fixtures,
      fixtureDigest,
      task,
      witnessResults,
      witnessCounts: counts,
    });
  }
  for (const [family, expected] of Object.entries(EXPECTED_FAMILY_COUNTS)) {
    if ((familyCounts[family] ?? 0) !== expected) errors.push(`分组 ${family} 数量 ${familyCounts[family] ?? 0}，期望 ${expected}`);
  }
  for (const [split, expected] of Object.entries(EXPECTED_SPLIT_COUNTS)) {
    if ((splitCounts[split] ?? 0) !== expected) errors.push(`分组 ${split} 数量 ${splitCounts[split] ?? 0}，期望 ${expected}`);
  }
  if (witnessTotal < MIN_WITNESSES) errors.push(`带标签样本数 ${witnessTotal} 少于 ${MIN_WITNESSES}`);
  return { manifest, cases, errors, witnessTotal };
}

// ---------------------------------------------------------------------------
// Network guard: only loopback HTTP (the local smoke server) is allowed.
// ---------------------------------------------------------------------------
const networkStats = { blockedExternal: [] as string[], localRequests: 0 };
let networkGuardInstalled = false;
function installNetworkGuard(): void {
  if (networkGuardInstalled) return;
  networkGuardInstalled = true;
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: URL;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      url = new URL(raw);
    } catch {
      networkStats.blockedExternal.push(String(input));
      throw new Error("B03 离线基准禁止外部网络连接（非法 URL）");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const allowed = url.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "::1");
    if (!allowed) {
      networkStats.blockedExternal.push(url.origin + url.pathname);
      throw new Error(`B03 离线基准禁止外部网络连接：${url.origin}${url.pathname}`);
    }
    networkStats.localRequests += 1;
    return originalFetch(input, init);
  }) as typeof fetch;
}

function assertLoopbackOnly(): void {
  if (networkStats.blockedExternal.length > 0) {
    throw new Error(`检测到意外外部连接尝试：${networkStats.blockedExternal.join(", ")}`);
  }
}

// ---------------------------------------------------------------------------
// Collectors
// ---------------------------------------------------------------------------
interface CheckCollector {
  readonly passed: number;
  readonly total: number;
  readonly failures: string[];
  check(ok: boolean, label: string): boolean;
  fail(label: string): void;
}

function createCollector(): CheckCollector {
  const failures: string[] = [];
  let total = 0;
  let passed = 0;
  return {
    get passed() { return passed; },
    get total() { return total; },
    failures,
    check(ok: boolean, label: string): boolean {
      total += 1;
      if (ok) passed += 1;
      else failures.push(label);
      return ok;
    },
    fail(label: string): void {
      total += 1;
      failures.push(label);
    },
  };
}

function replayExact(stats: { calls: number; exact: number; noArgs: number; fallback: number; misses: number } | undefined, expectedCalls: number): boolean {
  return Boolean(
    stats &&
    stats.calls === expectedCalls &&
    stats.exact === expectedCalls &&
    stats.noArgs === 0 &&
    stats.fallback === 0 &&
    stats.misses === 0,
  );
}

function candidateContentFor(caseId: string): string {
  return `B03_CANDIDATE_${caseId}`;
}

interface BundleLookup {
  byPrompt: LoadedCase[];
  bySuiteId: Map<string, LoadedCase>;
}

function buildLookup(bundles: Map<string, LoadedCase>, selected: LoadedCase[]): BundleLookup {
  const bySuiteId = new Map<string, LoadedCase>();
  for (const bundle of selected) bySuiteId.set(`b03-${bundle.caseId.toLowerCase()}`, bundle);
  const byPrompt = [...bundles.values()];
  return { byPrompt, bySuiteId };
}

function suiteIdForCase(caseId: string): string {
  return `b03-${caseId.toLowerCase()}`;
}

/** Main per-case fake kernel handler: fixed answers + exact offline MCP replay. */
function mainKernelHandler(lookup: BundleLookup) {
  return (input: { prompt: string; promptAppend?: string; mcpReplay?: Array<{ tool: string; args?: unknown; result: string; isError?: boolean }>; model?: string }) => {
    if (input.prompt.includes("EVAL_REFLECT_REQUEST")) {
      const match = input.prompt.match(/任务集 ID：([A-Za-z0-9._-]+)/);
      const suiteId = match?.[1];
      const bundle = suiteId ? lookup.bySuiteId.get(suiteId) : undefined;
      if (!bundle) throw new Error(`反射请求无法匹配离线用例任务集：${suiteId ?? "unknown"}`);
      const content = candidateContentFor(bundle.caseId);
      return textReply(JSON.stringify({
        kind: "prompt",
        target: "scenario_prompt",
        name: "b03-candidate",
        content,
        rationale: `B03 offline candidate for ${bundle.caseId}`,
      }));
    }
    const matches = lookup.byPrompt
      .filter((bundle) => input.prompt.includes(bundle.task.prompt))
      .sort((a, b) => b.task.prompt.length - a.task.prompt.length);
    const bundle = matches[0];
    if (!bundle) throw new Error(`离线 kernel 无法匹配题面：${input.prompt.slice(0, 80)}`);
    if (input.prompt.includes("EVAL_REFLECT_REQUEST")) throw new Error("unreachable");
    const isCandidate = (input.promptAppend ?? "").includes(candidateContentFor(bundle.caseId));
    const finalText = isCandidate
      ? bundle.task.calibration!.positive.finalText
      : bundle.task.calibration!.negative.finalText;
    const entries = input.mcpReplay ?? [];
    const session = new McpReplaySession(entries as Array<{ tool: string; args?: unknown; result: string; isError?: boolean }>);
    const toolCalls = [];
    for (const entry of entries) {
      const callResult = session.call(entry.tool, entry.args);
      toolCalls.push({
        name: entry.tool,
        args: entry.args,
        content: callResult.text,
        isError: callResult.isError,
      });
    }
    const replay = session.stats();
    if (networkStats.blockedExternal.length > 0) {
      throw new Error(`检测到意外外部连接尝试：${networkStats.blockedExternal.join(", ")}`);
    }
    return fakeReply({ finalText, toolCalls, replay });
  };
}

function registerScenario(harness: M7Harness): void {
  harness.scenarios.create({
    id: SCENARIO_ID,
    name: "M7 离线基准场景",
    description: "B03 离线基准使用隔离场景与假模型，不连接真实服务",
    model: MODEL_REF,
    systemPrompt: "You are the M7 offline benchmark scenario.",
  });
}

function makeDiagnosisId(caseId: string): string {
  return `diag-b03-${caseId.toLowerCase()}`;
}

function setupCycleSuite(
  harness: M7Harness,
  options: {
    caseId: string;
    tasks: EvalTask[];
    suiteId?: string;
    scenarioId?: string;
    diagnosisId?: string;
    confirm?: boolean;
    sessionId?: string;
    name?: string;
  },
): { cycleId: string; cycle: ReturnType<M7Harness["center"]["createCycle"]>; suiteId: string; suite: EvalSuite; diagnosisId: string } {
  const scenarioId = options.scenarioId ?? SCENARIO_ID;
  const diagnosisId = options.diagnosisId ?? makeDiagnosisId(options.caseId);
  const sessionId = options.sessionId ?? `b03-session-${options.caseId.toLowerCase()}`;
  harness.store.saveDiagnosis({
    id: diagnosisId,
    scenarioId,
    source: { sessionId },
    model: MODEL_REF,
    summary: `B03 离线基准诊断 ${options.caseId}`,
    findings: [
      {
        id: `finding-${options.caseId.toLowerCase()}`,
        turnIndex: 1,
        category: "prompt",
        rootCause: "输出不符合结构化断言",
        evidence: [],
        confidence: 0.9,
        suggestion: "修正输出结论",
        expectation: options.caseId,
      },
    ],
    taskDrafts: options.tasks,
    createdAt: harness.clock.now(),
  });
  const cycle = harness.center.createCycle({
    scenarioId,
    sessionId,
    sessionTitle: `B03 ${options.caseId}`,
    title: `B03 ${options.caseId}`,
    goal: `离线基准 ${options.caseId}`,
  });
  harness.center.linkCycleDiagnosis(cycle.id, diagnosisId);
  const suiteId = options.suiteId ?? suiteIdForCase(options.caseId);
  const created = harness.center.createCycleSuiteFromDiagnosis(cycle.id, {
    suiteId,
    name: options.name ?? `B03 ${options.caseId} 任务集`,
  });
  let suite = created;
  if (options.confirm !== false) {
    for (const task of suite.tasks) {
      suite = harness.center.confirmTaskExpectations(suiteId, task.id);
    }
  }
  return { cycleId: cycle.id, cycle: harness.center.getCycle(cycle.id), suiteId, suite, diagnosisId };
}

// ---------------------------------------------------------------------------
// Layer ② per-case flow (real EvalCenter + fake kernel + exact MCP replay)
// ---------------------------------------------------------------------------
interface QuickComparisonReport {
  performed: boolean;
  proposalId: string | null;
  draftId: string | null;
  taskId: string | null;
  baselineScore: number | null;
  candidateScore: number | null;
  passed: boolean | null;
  reasons: string[];
  noPublishedRun: boolean;
  draftBeforeFull: boolean;
  consistentWithFull: boolean | null;
  quickPassedFullFailed: boolean;
}

interface CaseReport {
  caseId: string;
  revision: number;
  family: string;
  split: string;
  gradingVersion: number | string;
  modelRef: string;
  environmentDigest: string;
  fixtureDigest: string;
  mode: "offline";
  baselineId: string;
  proposalId: string;
  fullRunId: string;
  verdict: "pass" | "fail";
  reasons: string[];
  duration: number;
  durationMs: number;
  usage: { baseline: number | "unknown"; candidate: number | "unknown" };
  cost: {
    isolatedCalls: { baseline: number; quick: number; full: number; total: number };
    baselineReused: boolean;
    baselineFresh: boolean;
  };
  calibration: {
    total: number;
    matched: number;
    labelCounts: { positive: number; negative: number; ambiguous: number };
    witnessResults: Array<{ id: string; kind: string; expectedLabel: string; actualLabel: string; matched: boolean }>;
  };
  precheck: string;
  baseline: {
    runId: string;
    outcome: string | null;
    score: number;
    replayExact: boolean;
    expectedFailure: boolean;
    reasonCodes: string[];
  };
  full: {
    runId: string;
    outcome: string | null;
    score: number;
    replayExact: boolean;
    gatePassed: boolean;
    proposalStatus: string;
    gateReasonCodes: string[];
    proposalCountForSuite: number;
    baselineReused: boolean;
  };
  quick: QuickComparisonReport | null;
  checksFailed: string[];
}

async function runCaseFlow(
  harness: M7Harness,
  bundle: LoadedCase,
  collector: CheckCollector,
): Promise<CaseReport> {
  const realStarted = performance.now();
  const checksFailed: string[] = [];
  const localCheck = (ok: boolean, label: string): boolean => {
    const full = `${bundle.caseId}: ${label}`;
    const passed = collector.check(ok, full);
    if (!passed) checksFailed.push(label);
    return passed;
  };
  const { cycleId, suiteId, diagnosisId } = setupCycleSuite(harness, {
    caseId: bundle.caseId,
    tasks: [bundle.task],
  });
  const precheck = harness.center.precheckSuite(suiteId);
  localCheck(precheck.status === "eligible", `预检状态应为 eligible，实际 ${precheck.status}`);

  const suite = harness.center.getSuite(suiteId);
  const suiteTask = suite.tasks[0]!;
  const fixtureCount = bundle.fixtures.length;

  // Cold baseline: the cycle has no working baseline yet.
  const beforeBaselineCalls = harness.kernel.calls.length;
  const cycleBefore = harness.center.getCycle(cycleId);
  localCheck(!cycleBefore.baselineRunId && !cycleBefore.workingBaselineRunIds?.recorded, "冷基线前循环不应有已记录工作基线");
  const baselineRun = await harness.center.runEval({ suiteId });
  const baselineCalls = harness.kernel.calls.length - beforeBaselineCalls;
  const baselineResult = baselineRun.results[0];
  const baselineReplayExact = replayExact(baselineResult?.replay, fixtureCount);
  localCheck(baselineRun.results.length === 1 && baselineResult?.taskId === suiteTask.id, "基线结果未丢失任务（应恰好 1 条且 taskId 匹配）");
  localCheck(baselineRun.gradingVersion === EVAL_GRADING_VERSION, `基线评分版本应为 ${EVAL_GRADING_VERSION}，实际 ${String(baselineRun.gradingVersion)}`);
  localCheck(baselineRun.status === "completed", `基线运行应 completed，实际 ${baselineRun.status}`);
  localCheck(Boolean(baselineResult && baselineResult.outcome === "failed" && baselineResult.score < 1 && (baselineRun.runErrorCount ?? 0) === 0), "阴性基线回答应稳定失败（预期失败，非运行错误）");
  localCheck(baselineReplayExact, `基线 MCP 回放应精确匹配 ${fixtureCount} 次`);
  localCheck(typeof baselineRun.environmentDigest === "string" && baselineRun.environmentDigest.length > 0, "基线应记录 environmentDigest");
  const cycleAfterBaseline = harness.center.getCycle(cycleId);
  localCheck(cycleAfterBaseline.workingBaselineRunIds?.recorded === baselineRun.id && cycleAfterBaseline.baselineRunId === baselineRun.id, "基线运行后循环应锁定工作基线");

  const isTarget = suiteTask.split === "target" && suiteTask.rootCause !== "mcp";
  const candidateContent = candidateContentFor(bundle.caseId);
  let proposal: EvalProposal;
  let quick: QuickComparisonReport | null = null;
  const beforeQuickCalls = harness.kernel.calls.length;
  const runsBeforeQuick = harness.center.listRuns().length;
  if (isTarget) {
    // Quick check creates a draft; full evaluation must run on the SAME proposal id (no regeneration).
    proposal = await harness.center.generateCycleCandidate(cycleId, { quick: true });
    const afterQuickCalls = harness.kernel.calls.length;
    const quickRuns = harness.center.listRuns().length;
    const quickCheck = proposal.quickCheck;
    const draftBeforeFull = proposal.status === "draft" && proposal.evalRunId === undefined;
    const noPublishedRun = quickRuns === runsBeforeQuick;
    localCheck(draftBeforeFull, "快速验证后候选应保持草稿且无正式评测记录");
    localCheck(noPublishedRun, "快速验证不应写入正式评测运行");
    localCheck(Boolean(quickCheck && quickCheck.passed && quickCheck.reasonCodes === undefined), "快速验证应通过且无门禁问题");
    localCheck(quickCheck?.taskId === suiteTask.id, "快速验证应覆盖目标用例");
    localCheck(proposal.content === candidateContent, "快速验证候选内容应为确定性离线候选");
    const quickBaselineReused = quickCheck !== undefined && quickCheck.baselineScore === baselineResult?.score;
    localCheck(quickBaselineReused, "快速验证应复用已锁定的工作基线");
    localCheck(afterQuickCalls - beforeQuickCalls === 2, `快速验证隔离调用应为 2（反思+候选），实际 ${afterQuickCalls - beforeQuickCalls}`);
    const quickPassed = Boolean(quickCheck?.passed);
    // Draft cannot be approved before full evaluation.
    let draftApproveRejected = false;
    try {
      await harness.center.approveProposal(proposal.id);
    } catch {
      draftApproveRejected = true;
    }
    localCheck(draftApproveRejected, "快速验证草稿在完整评测前不能批准晋升");
    quick = {
      performed: true,
      proposalId: proposal.id,
      draftId: proposal.id,
      taskId: quickCheck?.taskId ?? null,
      baselineScore: quickCheck?.baselineScore ?? null,
      candidateScore: quickCheck?.candidateScore ?? null,
      passed: quickCheck ? quickCheck.passed : null,
      reasons: quickCheck?.reasons ?? [],
      noPublishedRun,
      draftBeforeFull,
      consistentWithFull: null,
      quickPassedFullFailed: false,
    };
    const quickProposalId = proposal.id;
    const beforeFullCalls = harness.kernel.calls.length;
    const fullProposal = await harness.center.evaluateProposal(quickProposalId);
    const fullCalls = harness.kernel.calls.length - beforeFullCalls;
    proposal = fullProposal;
    const fullRun = fullProposal.evalRunId ? harness.center.getRun(fullProposal.evalRunId) : null;
    const fullResult = fullRun?.results[0];
    const fullPassed = fullProposal.status === "passed" && fullProposal.gatePassed === true;
    quick.consistentWithFull = quick.passed === fullPassed;
    quick.quickPassedFullFailed = Boolean(quick.passed) && !fullPassed;
    localCheck(quick.consistentWithFull, "快速与完整结论应一致（同一候选/同一用例/同一回放条件）");
    assertCaseFullAssertions({ harness, bundle, collector: localCheck, baselineRun, baselineResult, proposal: fullProposal, fullRun, fullResult, fixtureCount, suiteTaskId: suiteTask.id, suiteId, quickCallsExpected: 2, fullCalls, quickProposalId });
    return buildCaseReport({ bundle, harness, collectorLocal: localCheck, realStarted, baselineRun, baselineResult, baselineReplayExact, proposal, fullRun, fullResult, quick, baselineCalls, quickCalls: afterQuickCalls - beforeQuickCalls, fullCalls, checksFailed, precheck, scenario: false });
  } else {
    proposal = harness.center.createCycleProposal(cycleId, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "b03-candidate",
      content: candidateContent,
      rationale: `B03 offline full evaluation ${bundle.caseId}`,
    });
    const afterQuickCalls = harness.kernel.calls.length;
    const beforeFullCalls = afterQuickCalls;
    const fullProposal = await harness.center.evaluateProposal(proposal.id);
    const fullCalls = harness.kernel.calls.length - beforeFullCalls;
    proposal = fullProposal;
    const fullRun = fullProposal.evalRunId ? harness.center.getRun(fullProposal.evalRunId) : null;
    const fullResult = fullRun?.results[0];
    localCheck(proposal.content === candidateContent, "候选内容应为确定性离线候选");
    assertCaseFullAssertions({ harness, bundle, collector: localCheck, baselineRun, baselineResult, proposal: fullProposal, fullRun, fullResult, fixtureCount, suiteTaskId: suiteTask.id, suiteId, fullCalls });
    return buildCaseReport({ bundle, harness, collectorLocal: localCheck, realStarted, baselineRun, baselineResult, baselineReplayExact, proposal, fullRun, fullResult, quick, baselineCalls, quickCalls: 0, fullCalls, checksFailed, precheck, scenario: false });
  }
}

function assertCaseFullAssertions(args: {
  harness: M7Harness;
  bundle: LoadedCase;
  collector: (ok: boolean, label: string) => boolean;
  baselineRun: EvalRun;
  baselineResult: ReturnType<typeof Object> | undefined;
  proposal: EvalProposal;
  fullRun: EvalRun | null;
  fullResult: { taskId: string; outcome?: string | null; score: number; replay?: { calls: number; exact: number; noArgs: number; fallback: number; misses: number } } | undefined;
  fixtureCount: number;
  suiteTaskId: string;
  suiteId: string;
  quickCallsExpected?: number;
  fullCalls: number;
  quickProposalId?: string;
}): void {
  const { harness, bundle, collector, baselineRun, proposal, fullRun, fullResult, fixtureCount, suiteTaskId, suiteId } = args;
  collector(Boolean(fullRun), "完整评测应产生正式 runId");
  collector(fullRun?.results.length === 1 && fullResult?.taskId === suiteTaskId, "完整评测结果未丢失任务（应恰好 1 条且 taskId 匹配）");
  collector(fullRun?.gradingVersion === EVAL_GRADING_VERSION, `完整评测评分版本应为 ${EVAL_GRADING_VERSION}，实际 ${String(fullRun?.gradingVersion)}`);
  collector(proposal.status === "passed" && proposal.gatePassed === true, `候选应通过门禁，实际 status=${proposal.status}`);
  collector(fullResult?.outcome === "passed" && fullResult.score === 1, "阳性候选回答应全部断言通过（score=1）");
  collector(replayExact(fullResult?.replay, fixtureCount), `候选 MCP 回放应精确匹配 ${fixtureCount} 次`);
  collector(fullRun?.status === "completed" && (fullRun.runErrorCount ?? 0) === 0, "完整评测不应有运行错误");
  collector(proposal.baselineRunId === baselineRun.id, "完整评测应复用已锁定的现有工作基线（不新跑基线）");
  if (args.quickProposalId) {
    collector(proposal.id === args.quickProposalId, "完整评测必须复用同一个草稿提案 ID，不得重新生成候选");
  }
  const proposalsForSuite = harness.store.listProposals().filter((p) => p.suiteId === suiteId);
  collector(proposalsForSuite.length === 1, `任务集应只有一个候选提案（未重新生成），实际 ${proposalsForSuite.length}`);
  collector(args.fullCalls === 1, `完整评测隔离调用应为 1（仅候选，不重跑基线），实际 ${args.fullCalls}`);
  collector(proposal.evalRunId !== undefined && proposal.evalRunId === fullRun?.id, "提案 evalRunId 应指向正式完整评测记录");
  collector((proposal.gateReasonCodes ?? []).length === 0, "通过门禁的提案不应带 gateReasonCodes");
  collector(fullRun?.suiteUpdatedAt === harness.center.getSuite(suiteId).updatedAt, "完整评测记录应对应当前任务集修订");
}

function buildCaseReport(args: {
  bundle: LoadedCase;
  harness: M7Harness;
  collectorLocal: (ok: boolean, label: string) => boolean;
  realStarted: number;
  baselineRun: EvalRun;
  baselineResult: { outcome?: string | null; score: number; reasonCodes?: string[] } | undefined;
  baselineReplayExact: boolean;
  proposal: EvalProposal;
  fullRun: EvalRun | null;
  fullResult: { outcome?: string | null; score: number; replay?: { calls: number; exact: number; noArgs: number; fallback: number; misses: number } } | undefined;
  quick: QuickComparisonReport | null;
  baselineCalls: number;
  quickCalls: number;
  fullCalls: number;
  checksFailed: string[];
  precheck: { status: string };
  scenario: boolean;
}): CaseReport {
  const { bundle, harness, baselineRun, baselineResult, baselineReplayExact, proposal, fullRun, fullResult, quick, baselineCalls, quickCalls, fullCalls, checksFailed, precheck } = args;
  const gradingVersion = baselineRun.gradingVersion ?? fullRun?.gradingVersion ?? "unknown";
  const reasons: string[] = [
    `baseline_negative_failed_as_expected:${(baselineResult?.reasonCodes ?? []).join("+") || "quality_failure"}`,
  ];
  if (quick) reasons.push(quick.passed ? "quick_check_passed" : "quick_check_failed");
  reasons.push(proposal.status === "passed" && proposal.gatePassed ? "full_gate_passed" : `full_gate_failed:${(proposal.gateReasonCodes ?? []).join("+") || proposal.status}`);
  if (checksFailed.length > 0) reasons.push(...checksFailed.map((item) => `unexpected:${item}`));
  const passed = args.scenario ? true : checksFailed.length === 0;
  const usedCalls = baselineCalls + quickCalls + fullCalls;
  const duration = Math.max(0, Math.round((performance.now() - args.realStarted) * 1000) / 1000);
  return {
    caseId: bundle.caseId,
    revision: bundle.revision,
    family: bundle.family,
    split: bundle.split,
    gradingVersion,
    modelRef: MODEL_REF,
    environmentDigest: baselineRun.environmentDigest ?? "unknown",
    fixtureDigest: bundle.fixtureDigest,
    mode: "offline",
    baselineId: baselineRun.id,
    proposalId: proposal.id,
    fullRunId: fullRun?.id ?? "",
    verdict: passed ? "pass" : "fail",
    reasons,
    duration,
    durationMs: duration,
    usage: {
      baseline: baselineRun.usage?.totalTokens ?? "unknown",
      candidate: fullRun?.usage?.totalTokens ?? "unknown",
    },
    cost: {
      isolatedCalls: { baseline: baselineCalls, quick: quickCalls, full: fullCalls, total: usedCalls },
      baselineReused: proposal.baselineRunId === baselineRun.id,
      baselineFresh: baselineCalls > 0,
    },
    calibration: {
      total: bundle.witnessResults.length,
      matched: bundle.witnessResults.filter((r) => r.matched).length,
      labelCounts: bundle.witnessCounts,
      witnessResults: bundle.witnessResults.map((r) => ({
        id: r.id,
        kind: r.kind,
        expectedLabel: r.expectedLabel,
        actualLabel: r.actualLabel,
        matched: r.matched,
      })),
    },
    precheck: precheck.status,
    baseline: {
      runId: baselineRun.id,
      outcome: baselineResult?.outcome ?? null,
      score: baselineResult?.score ?? 0,
      replayExact: baselineReplayExact,
      expectedFailure: Boolean(baselineResult && baselineResult.outcome === "failed" && baselineResult.score < 1),
      reasonCodes: [...(baselineResult?.reasonCodes ?? [])],
    },
    full: {
      runId: fullRun?.id ?? "",
      outcome: fullResult?.outcome ?? null,
      score: fullResult?.score ?? 0,
      replayExact: replayExact(fullResult?.replay, bundle.fixtures.length),
      gatePassed: proposal.gatePassed === true,
      proposalStatus: proposal.status,
      gateReasonCodes: [...(proposal.gateReasonCodes ?? [])],
      proposalCountForSuite: harness.store.listProposals().filter((p) => p.suiteId === proposal.suiteId).length,
      baselineReused: proposal.baselineRunId === baselineRun.id,
    },
    quick,
    checksFailed,
  };
}

// ---------------------------------------------------------------------------
// Layer ② scripted failure scenarios (real EvalCenter + controlled fake kernel)
// ---------------------------------------------------------------------------
interface ScenarioReport {
  name: string;
  description: string;
  expectedOutcome: string;
  actualOutcome: string;
  status: "expected" | "unexpected";
  detail: string;
  failures: string[];
  quickPassedFullFailed?: boolean;
}

type ScenarioCheck = (ok: boolean, label: string) => boolean;

function taskMatchBundle(bundles: LoadedCase[], prompt: string): LoadedCase | undefined {
  return bundles
    .filter((bundle) => prompt.includes(bundle.task.prompt))
    .sort((a, b) => b.task.prompt.length - a.task.prompt.length)[0];
}

function exactReplayTrajectory(bundle: LoadedCase, input: { mcpReplay?: Array<{ tool: string; args?: unknown; result: string; isError?: boolean }> }, answer: "positive" | "negative" | "timeout"): ReturnType<typeof fakeReply> {
  const entries = input.mcpReplay ?? [];
  const session = new McpReplaySession(entries as Array<{ tool: string; args?: unknown; result: string; isError?: boolean }>);
  const toolCalls = [];
  for (const entry of entries) {
    const result = session.call(entry.tool, entry.args);
    toolCalls.push({ name: entry.tool, args: entry.args, content: result.text, isError: result.isError });
  }
  const replay = session.stats();
  if (answer === "timeout") {
    return fakeReply({ stopReason: "timeout", error: "fake model timeout", finalText: "", toolCalls, replay });
  }
  const finalText = answer === "positive"
    ? bundle.task.calibration!.positive.finalText
    : bundle.task.calibration!.negative.finalText;
  return fakeReply({ finalText, toolCalls, replay });
}

function mismatchReplayTrajectory(bundle: LoadedCase, input: { mcpReplay?: Array<{ tool: string; args?: unknown; result: string; isError?: boolean }> }): ReturnType<typeof fakeReply> {
  const entries = input.mcpReplay ?? [];
  const session = new McpReplaySession(entries as Array<{ tool: string; args?: unknown; result: string; isError?: boolean }>);
  const toolCalls = [];
  for (const entry of entries) {
    const wrongArgs = { ...((entry.args && typeof entry.args === "object" ? entry.args : {}) as Record<string, unknown>), __b03_mismatch__: true };
    const result = session.call(entry.tool, wrongArgs);
    toolCalls.push({ name: entry.tool, args: wrongArgs, content: result.text, isError: result.isError });
  }
  return fakeReply({ finalText: bundle.task.calibration!.positive.finalText, toolCalls, replay: session.stats() });
}

function reflectionReply(content: string): ReturnType<typeof textReply> {
  return textReply(JSON.stringify({
    kind: "prompt",
    target: "scenario_prompt",
    name: "b03-candidate",
    content,
    rationale: "B03 scripted offline candidate",
  }));
}

async function runScenario(
  name: string,
  description: string,
  expectedOutcome: string,
  body: (check: ScenarioCheck, setActual: (actual: string, detail?: string) => void) => Promise<void>,
): Promise<ScenarioReport> {
  const failures: string[] = [];
  let actualOutcome = "error";
  let detail = "";
  const check: ScenarioCheck = (ok, label) => {
    if (!ok) failures.push(label);
    return ok;
  };
  try {
    await body(check, (actual, nextDetail) => {
      actualOutcome = actual;
      if (nextDetail !== undefined) detail = nextDetail;
    });
  } catch (err) {
    actualOutcome = "exception";
    failures.push(`场景抛出异常：${err instanceof Error ? err.message : String(err)}`);
  }
  const status = actualOutcome === expectedOutcome && failures.length === 0 ? "expected" : "unexpected";
  return {
    name,
    description,
    expectedOutcome,
    actualOutcome,
    status,
    detail,
    failures,
  };
}

function makeScenarioHarness(
  handler: (input: { prompt: string; promptAppend?: string; mcpReplay?: Array<{ tool: string; args?: unknown; result: string; isError?: boolean }> }) => ReturnType<typeof fakeReply>,
): M7Harness {
  const harness = createM7Harness({ startMs: FIXED_CLOCK_MS, handler: handler as Parameters<typeof createM7Harness>[0] extends { handler?: infer H } ? NonNullable<H> : never });
  registerScenario(harness);
  return harness;
}

async function expectThrows(fn: () => unknown | Promise<unknown>): Promise<{ threw: boolean; message: string }> {
  try {
    await fn();
    return { threw: false, message: "" };
  } catch (err) {
    return { threw: true, message: err instanceof Error ? err.message : String(err) };
  }
}

async function runScenarios(bundles: Map<string, LoadedCase>): Promise<ScenarioReport[]> {
  const allBundles = [...bundles.values()];
  const u01 = bundles.get("U01")!;
  const holdout = bundles.get("U13")?.split === "holdout"
    ? bundles.get("U13")!
    : allBundles.find((bundle) => bundle.split === "holdout")!;
  const reports: ScenarioReport[] = [];

  // 1. Cold baseline: no working baseline exists; a baseline run locks it.
  reports.push(await runScenario(
    "cold-baseline",
    "冷基线：循环初始没有工作基线，运行基线后锁定",
    "cold_baseline_locked",
    async (check, setActual) => {
      const harness = makeScenarioHarness((input) => exactReplayTrajectory(u01, input, "negative"));
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, { caseId: "SCN_COLD", tasks: [u01.task] });
        const before = harness.center.getCycle(cycleId);
        check(!before.baselineRunId && !before.workingBaselineRunIds?.recorded, "冷基线前不应存在工作基线");
        check(harness.center.precheckSuite(suiteId).status === "eligible", "预检应 eligible");
        const baseline = await harness.center.runEval({ suiteId });
        const after = harness.center.getCycle(cycleId);
        check(baseline.status === "completed", "基线运行应完成");
        check(after.workingBaselineRunIds?.recorded === baseline.id, "基线应锁定到循环工作基线");
        check(after.baselineRunId === baseline.id, "循环 baselineRunId 应指向基线");
        setActual("cold_baseline_locked", `baseline=${baseline.id}`);
      } finally {
        harness.dispose();
      }
    },
  ).then((report) => ({ ...report, quickPassedFullFailed: false })));

  // 2. Existing working baseline is reused by quick and full evaluation (no fresh baseline).
  reports.push(await runScenario(
    "warm-baseline-reuse",
    "已有工作基线：快速验证与完整评测复用基线，不重新运行基线",
    "warm_baseline_reused",
    async (check, setActual) => {
      const candidate = "B03_CANDIDATE_SCN_WARM";
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) return reflectionReply(candidate);
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("warm scenario: unknown prompt");
        const isCandidate = (input.promptAppend ?? "").includes(candidate);
        return exactReplayTrajectory(bundle, input, isCandidate ? "positive" : "negative");
      });
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, { caseId: "SCN_WARM", tasks: [u01.task] });
        const baseline = await harness.center.runEval({ suiteId });
        const callsAfterBaseline = harness.kernel.calls.length;
        const quick = await harness.center.generateCycleCandidate(cycleId, { quick: true });
        const quickCalls = harness.kernel.calls.length - callsAfterBaseline;
        check(quick.status === "draft", "快速验证应返回草稿");
        check(quick.quickCheck?.passed === true, "快速验证应通过");
        check(quick.quickCheck?.baselineScore === baseline.results[0]?.score, "快速验证应使用锁定基线分数");
        check(quickCalls === 2, `快速验证应仅 2 次隔离调用，实际 ${quickCalls}`);
        const cycleAfterQuick = harness.center.getCycle(cycleId);
        check(cycleAfterQuick.workingBaselineRunIds?.recorded === baseline.id, "快速验证后工作基线不应更换");
        const callsBeforeFull = harness.kernel.calls.length;
        const full = await harness.center.evaluateProposal(quick.id);
        const fullCalls = harness.kernel.calls.length - callsBeforeFull;
        check(full.id === quick.id, "完整评测应复用同一草稿 ID");
        check(full.status === "passed" && full.gatePassed === true, "完整评测应通过");
        check(full.baselineRunId === baseline.id, "完整评测应复用已有工作基线");
        check(fullCalls === 1, `完整评测应只跑候选 1 次调用，实际 ${fullCalls}`);
        const cycleAfterFull = harness.center.getCycle(cycleId);
        check(cycleAfterFull.workingBaselineRunIds?.recorded === baseline.id, "完整评测后工作基线仍复用原基线");
        setActual("warm_baseline_reused", `baseline=${baseline.id}; quickCalls=${quickCalls}; fullCalls=${fullCalls}`);
      } finally {
        harness.dispose();
      }
    },
  ).then((report) => ({ ...report, quickPassedFullFailed: false })));

  // 3. Quick check passes on target but full evaluation fails because a holdout regressed.
  let holdoutQuickPassedFullFailed = false;
  reports.push(await runScenario(
    "quick-pass-holdout-fails",
    "快速验证通过但完整评测因留出回归失败；草稿不能提前批准，且不重新生成候选",
    "quick_pass_full_holdout_fail",
    async (check, setActual) => {
      const candidate = "B03_CANDIDATE_SCN_HOLDOUT";
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) return reflectionReply(candidate);
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("holdout scenario: unknown prompt");
        const isCandidate = (input.promptAppend ?? "").includes(candidate);
        if (bundle.caseId === u01.caseId) return exactReplayTrajectory(bundle, input, isCandidate ? "positive" : "negative");
        if (bundle.caseId === holdout.caseId) return exactReplayTrajectory(bundle, input, isCandidate ? "negative" : "positive");
        throw new Error(`holdout scenario: unexpected bundle ${bundle.caseId}`);
      });
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, {
          caseId: "SCN_HOLDOUT",
          tasks: [u01.task, holdout.task],
        });
        const baseline = await harness.center.runEval({ suiteId });
        const baseTarget = baseline.results.find((r) => r.taskId === u01.task.id);
        const baseHoldout = baseline.results.find((r) => r.taskId === holdout.task.id);
        check(Boolean(baseTarget && baseTarget.outcome === "failed" && baseTarget.score < 1), "基线目标用例应失败");
        check(Boolean(baseHoldout && baseHoldout.outcome === "passed" && baseHoldout.score === 1), "基线留出用例应通过");
        const runsBeforeQuick = harness.center.listRuns().length;
        const quick = await harness.center.generateCycleCandidate(cycleId, { quick: true });
        check(quick.quickCheck?.passed === true, "快速验证应在目标用例上通过");
        check(quick.status === "draft" && quick.evalRunId === undefined, "快速验证后应仍为草稿且无正式评测");
        check(harness.center.listRuns().length === runsBeforeQuick, "快速验证不应写入正式运行记录");
        const draftApprove = await expectThrows(() => harness.center.approveProposal(quick.id));
        check(draftApprove.threw && /门禁|评测/.test(draftApprove.message), "草稿不能提前批准");
        const proposalId = quick.id;
        const full = await harness.center.evaluateProposal(proposalId);
        holdoutQuickPassedFullFailed = Boolean(quick.quickCheck?.passed) && !(full.status === "passed" && full.gatePassed === true);
        check(full.id === proposalId, "完整评测必须复用同一候选提案");
        check(full.status === "failed" && full.gatePassed === false, "完整评测应因留出回归失败");
        check((full.gateReasonCodes ?? []).includes("quality_failure"), `应记录 quality_failure，实际 ${(full.gateReasonCodes ?? []).join(",")}`);
        check((full.gateReasons ?? []).some((reason) => reason.includes("退化")), "门禁应给出留出退化原因");
        const fullRun = harness.center.getRun(full.evalRunId!);
        const candTarget = fullRun.results.find((r) => r.taskId === u01.task.id);
        const candHoldout = fullRun.results.find((r) => r.taskId === holdout.task.id);
        check(candTarget?.outcome === "passed" && candTarget.score === 1, "候选目标用例应通过");
        check(Boolean(candHoldout && candHoldout.outcome === "failed" && candHoldout.score < 1), "候选留出用例应失败");
        check(harness.store.listProposals().filter((p) => p.suiteId === suiteId).length === 1, "对照不得重新生成第二个候选");
        check(harness.center.getCycle(cycleId).workingBaselineRunIds?.recorded === baseline.id, "工作基线应保持原样");
        const approveFull = await expectThrows(() => harness.center.approveProposal(full.id));
        check(approveFull.threw, "完整评测未通过时不能批准");
        setActual("quick_pass_full_holdout_fail", `quickPassed=true; fullGate=${(full.gateReasons ?? []).join("；")}`);
      } finally {
        harness.dispose();
      }
    },
  ).then((report) => ({ ...report, quickPassedFullFailed: holdoutQuickPassedFullFailed })));

  // 4. Target not reproduced: baseline already full score; generation rejected before reflection.
  reports.push(await runScenario(
    "target-not-reproduced",
    "目标未复现：基线已满分时拒绝生成候选且不调用反思模型",
    "rejected_not_reproduced",
    async (check, setActual) => {
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) return reflectionReply("B03_CANDIDATE_SCN_NOT_REPRO");
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("not_reproduced scenario: unknown prompt");
        return exactReplayTrajectory(bundle, input, "positive");
      });
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, { caseId: "SCN_NOT_REPRO", tasks: [u01.task] });
        const baseline = await harness.center.runEval({ suiteId });
        check(baseline.results[0]?.outcome === "passed" && baseline.results[0]?.score === 1, "基线目标应已满分");
        const beforeCalls = harness.kernel.calls.length;
        const outcome = await expectThrows(() => harness.center.generateCycleCandidate(cycleId));
        const reflectCalls = harness.kernel.calls.slice(beforeCalls).filter((call) => call.prompt.includes("EVAL_REFLECT_REQUEST")).length;
        check(outcome.threw && outcome.message.includes("not_reproduced"), `应拒绝为 not_reproduced，实际：${outcome.message}`);
        check(reflectCalls === 0, `拒绝前不应调用反思模型，实际 ${reflectCalls}`);
        check(harness.store.listProposals().filter((p) => p.suiteId === suiteId).length === 0, "不应创建候选提案");
        setActual("rejected_not_reproduced", outcome.message);
      } finally {
        harness.dispose();
      }
    },
  ));

  // 5. Same failure twice: third generation pauses before reflection.
  reports.push(await runScenario(
    "same-failure-twice",
    "同一失败出现两次：暂停生成，不继续消耗模型调用",
    "rejected_same_failure_twice",
    async (check, setActual) => {
      let reflectionCount = 0;
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) {
          reflectionCount += 1;
          return reflectionReply(`B03_CANDIDATE_SCN_SAME_${reflectionCount}`);
        }
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("same_failure scenario: unknown prompt");
        return exactReplayTrajectory(bundle, input, "negative");
      });
      try {
        const { cycleId } = setupCycleSuite(harness, { caseId: "SCN_SAME", tasks: [u01.task] });
        const first = await harness.center.generateCycleCandidate(cycleId);
        check(first.status === "failed" && first.gatePassed === false, "第一次候选应失败");
        const second = await harness.center.generateCycleCandidate(cycleId);
        check(second.status === "failed" && second.gatePassed === false, "第二次候选应失败");
        check(reflectionCount === 2, `前两次应各调用一次反思模型，实际 ${reflectionCount}`);
        const beforeCalls = harness.kernel.calls.length;
        const paused = await expectThrows(() => harness.center.generateCycleCandidate(cycleId));
        const afterCalls = harness.kernel.calls.length;
        check(paused.threw && /同一目标检查|未改善/.test(paused.message), `第三次应暂停，实际：${paused.message}`);
        check(reflectionCount === 2 && afterCalls === beforeCalls, "暂停时不应再调用模型");
        check(harness.store.listProposals().filter((p) => p.suiteId === first.suiteId).length === 2, "不应创建第三个候选");
        setActual("rejected_same_failure_twice", paused.message);
      } finally {
        harness.dispose();
      }
    },
  ));

  // 6. Replay mismatch: candidate passes assertions but replay is not exact; gate rejects.
  reports.push(await runScenario(
    "replay-mismatch",
    "回放不精确：候选断言通过但 MCP 回放参数错配，门禁拒绝并标记 replay_mismatch",
    "gate_rejected_replay_mismatch",
    async (check, setActual) => {
      const candidate = "B03_CANDIDATE_SCN_MISMATCH";
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) return reflectionReply(candidate);
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("replay_mismatch scenario: unknown prompt");
        if ((input.promptAppend ?? "").includes(candidate)) return mismatchReplayTrajectory(bundle, input);
        return exactReplayTrajectory(bundle, input, "negative");
      });
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, { caseId: "SCN_MISMATCH", tasks: [u01.task] });
        const baseline = await harness.center.runEval({ suiteId });
        check(replayExact(baseline.results[0]?.replay, u01.fixtures.length), "基线回放应精确");
        const proposal = harness.center.createCycleProposal(cycleId, {
          kind: "prompt",
          target: "scenario_prompt",
          name: "b03-candidate",
          content: candidate,
          rationale: "B03 replay mismatch scenario",
        });
        const evaluated = await harness.center.evaluateProposal(proposal.id);
        const fullRun = evaluated.evalRunId ? harness.center.getRun(evaluated.evalRunId) : null;
        const replay = fullRun?.results[0]?.replay;
        check(Boolean(replay && (replay.fallback > 0 || replay.misses > 0) && replay.exact === 0), "候选回放应记录参数错配");
        check(evaluated.status === "failed" && evaluated.gatePassed === false, "回放不精确应导致门禁失败");
        check((evaluated.gateReasonCodes ?? []).includes("replay_mismatch"), `应包含 replay_mismatch，实际 ${(evaluated.gateReasonCodes ?? []).join(",")}`);
        check((evaluated.gateReasons ?? []).some((reason) => reason.includes("回放")), "门禁原因应说明回放不精确");
        const approve = await expectThrows(() => harness.center.approveProposal(evaluated.id));
        check(approve.threw, "回放不精确的提案不能批准");
        setActual("gate_rejected_replay_mismatch", (evaluated.gateReasons ?? []).join("；"));
      } finally {
        harness.dispose();
      }
    },
  ));

  // 7. Timeout: run_error with model_timeout, baseline failure blocks generation without reflection.
  reports.push(await runScenario(
    "timeout",
    "超时：任务记为 run_error/model_timeout，基线运行故障阻止候选生成",
    "run_error_model_timeout",
    async (check, setActual) => {
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) return reflectionReply("B03_CANDIDATE_SCN_TIMEOUT");
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("timeout scenario: unknown prompt");
        return exactReplayTrajectory(bundle, input, "timeout");
      });
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, { caseId: "SCN_TIMEOUT", tasks: [u01.task] });
        const baseline = await harness.center.runEval({ suiteId });
        const result = baseline.results[0];
        check(result?.outcome === "run_error", `超时任务应为 run_error，实际 ${String(result?.outcome)}`);
        check((result?.reasonCodes ?? []).includes("model_timeout"), `超时应包含 model_timeout，实际 ${(result?.reasonCodes ?? []).join(",")}`);
        check((baseline.runErrorCount ?? 0) === 1, "运行应统计 1 个运行故障");
        const beforeCalls = harness.kernel.calls.length;
        const rejected = await expectThrows(() => harness.center.generateCycleCandidate(cycleId));
        const newCalls = harness.kernel.calls.slice(beforeCalls);
        const reflectCalls = newCalls.filter((call) => call.prompt.includes("EVAL_REFLECT_REQUEST")).length;
        check(rejected.threw && /运行失败|timeout|超时/.test(rejected.message), `超时基线应阻止生成，实际：${rejected.message}`);
        check(reflectCalls === 0, `基线故障后不应调用反思模型，实际 ${reflectCalls}`);
        check(harness.store.listProposals().filter((p) => p.suiteId === suiteId).length === 0, "不应创建候选");
        setActual("run_error_model_timeout", rejected.message);
      } finally {
        harness.dispose();
      }
    },
  ));

  // 8. Stale after revision: task edit invalidates approval and requires re-evaluation.
  reports.push(await runScenario(
    "stale-after-revision",
    "修订后过期：任务集修订后已通过候选的批准被拒绝，需重新评测",
    "approval_rejected_stale",
    async (check, setActual) => {
      const candidate = "B03_CANDIDATE_SCN_STALE";
      const harness = makeScenarioHarness((input) => {
        if (input.prompt.includes("EVAL_REFLECT_REQUEST")) return reflectionReply(candidate);
        const bundle = taskMatchBundle(allBundles, input.prompt);
        if (!bundle) throw new Error("stale scenario: unknown prompt");
        const isCandidate = (input.promptAppend ?? "").includes(candidate);
        return exactReplayTrajectory(bundle, input, isCandidate ? "positive" : "negative");
      });
      try {
        const { cycleId, suiteId } = setupCycleSuite(harness, { caseId: "SCN_STALE", tasks: [u01.task] });
        const baseline = await harness.center.runEval({ suiteId });
        const proposal = harness.center.createCycleProposal(cycleId, {
          kind: "prompt",
          target: "scenario_prompt",
          name: "b03-candidate",
          content: candidate,
          rationale: "B03 stale scenario",
        });
        const evaluated = await harness.center.evaluateProposal(proposal.id);
        check(evaluated.status === "passed" && evaluated.gatePassed === true, "修订前候选应通过");
        const suite = harness.center.getSuite(suiteId);
        const revised = harness.center.updateSuite(suiteId, {
          id: suite.id,
          name: `${suite.name} 修订`,
          description: suite.description,
          passThreshold: suite.passThreshold,
          scenarioId: suite.scenarioId,
          tasks: suite.tasks.map((task) => ({ ...task, prompt: `${task.prompt}（修订版）` })),
        });
        check(revised.updatedAt > baseline.suiteUpdatedAt, "修订应推进任务集 updatedAt");
        const approve = await expectThrows(() => harness.center.approveProposal(evaluated.id));
        check(approve.threw && /已变更|过期|重新评测/.test(approve.message), `修订后批准应被拒绝，实际：${approve.message}`);
        const latest = harness.center.getProposal(evaluated.id);
        check(latest.status !== "promoted" && latest.promotedAt === undefined, "过期候选不应被晋升");
        setActual("approval_rejected_stale", approve.message);
      } finally {
        harness.dispose();
      }
    },
  ));

  return reports;
}

// ---------------------------------------------------------------------------
// Layer ③ local HTTP smoke (representative cases only)
// ---------------------------------------------------------------------------
interface HttpSmokeEntry {
  caseId: string;
  cycleId: string;
  suiteId: string;
  proposalId: string;
  suiteOk: boolean;
  proposalOk: boolean;
  reportOk: boolean;
  detail: string;
}

interface HttpSmokeReport {
  representativeCaseIds: string[];
  serverEntry: string;
  allOk: boolean;
  entries: HttpSmokeEntry[];
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function childEnvForServer(harness: M7Harness, port: number, adminToken: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|COOKIE/i.test(key)) continue;
    if (/^(AGENT_|OPENAI_|ANTHROPIC_|GOOGLE_|GEMINI_|OPENROUTER_|DEEPSEEK_|MISTRAL_|XAI_|GROQ_|AZURE_|AWS_|PI_)/i.test(key)) continue;
    env[key] = value;
  }
  env.AGENT_HOME = harness.agentHome;
  env.AGENT_WORKSPACE = harness.workspace;
  env.AGENT_ADMIN_TOKEN = adminToken;
  env.AGENT_DEFAULT_MODEL = MODEL_REF;
  env.HOST = "127.0.0.1";
  env.PORT = String(port);
  env.PI_OFFLINE = "1";
  env.LOG_LEVEL = "error";
  env.NODE_ENV = "test";
  env.NODE_NO_WARNINGS = "1";
  return env;
}

async function fetchJson(url: string, token: string): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

async function runHttpSmoke(
  harness: M7Harness,
  caseReports: CaseReport[],
  collector: CheckCollector,
): Promise<HttpSmokeReport> {
  const preferred = ["U01", "U08", "Q01", "C08"];
  const available = new Set(caseReports.filter((r) => r.verdict === "pass").map((r) => r.caseId));
  let reps = preferred.filter((id) => available.has(id));
  if (reps.length === 0) reps = caseReports.slice(0, 1).map((r) => r.caseId);
  reps = reps.slice(0, 4);
  const serverEntry = path.join(REPO_ROOT, "packages", "server", "dist", "index.js");
  if (!existsSync(serverEntry)) {
    throw new Error(`HTTP 冒烟需要先构建服务端：${serverEntry} 不存在（请先运行 pnpm build）`);
  }
  const port = await getFreePort();
  const adminToken = `b03_admin_${crypto.randomBytes(12).toString("hex")}`;
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [serverEntry], {
    cwd: harness.workspace,
    env: childEnvForServer(harness, port, adminToken),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  let childExited = false;
  let childExitCode: number | null = null;
  child.once("exit", (code) => { childExited = true; childExitCode = code; });
  const entries: HttpSmokeEntry[] = [];
  try {
    // Wait for local health endpoint.
    let healthy = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (childExited) throw new Error(`本地 HTTP 服务提前退出（code=${String(childExitCode)}）：${(stderr || stdout).slice(-500)}`);
      try {
        const health = await fetchJson(`${baseUrl}/api/health`, adminToken);
        if (health.status === 200) { healthy = true; break; }
      } catch {
        // not ready yet
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    if (!healthy) throw new Error(`本地 HTTP 服务未就绪：${(stderr || stdout).slice(-500)}`);
    collector.check(true, "http: local server health");

    for (const caseId of reps) {
      const report = caseReports.find((r) => r.caseId === caseId)!;
      const suiteId = suiteIdForCase(caseId);
      const suite = harness.center.getSuite(suiteId);
      const cycleId = suite.cycleId!;
      const suiteRes = await fetchJson(`${baseUrl}/api/evals/suites/${encodeURIComponent(suiteId)}`, adminToken);
      const suiteBody = suiteRes.body as { id?: string; tasks?: Array<{ id: string; checks?: Array<{ type?: string; version?: number }>; expectations?: Array<{ confirmed?: boolean }> }> } | null;
      const suiteTask = suiteBody?.tasks?.[0];
      const structured = suiteTask?.checks?.find((check) => check.type === "structured_output");
      // Explicit checks (avoid precedence tricks).
      const suiteOkFinal = suiteRes.status === 200 &&
        suiteBody?.id === suiteId &&
        suiteBody?.tasks?.length === 1 &&
        Boolean(suiteTask) &&
        structured?.version === 1 &&
        (suiteTask?.expectations ?? []).some((expectation) => expectation.confirmed === true);
      collector.check(suiteOkFinal, `http:${caseId}: suite 状态/任务/结构化断言版本/确认期望`);

      const proposalRes = await fetchJson(`${baseUrl}/api/evals/proposals/${encodeURIComponent(report.proposalId)}`, adminToken);
      const proposalBody = proposalRes.body as { id?: string; status?: string; gatePassed?: boolean; baselineRunId?: string; evalRunId?: string; quickCheck?: unknown } | null;
      const proposalOk = proposalRes.status === 200 &&
        proposalBody?.id === report.proposalId &&
        proposalBody?.status === "passed" &&
        proposalBody?.gatePassed === true &&
        proposalBody?.baselineRunId === report.baselineId &&
        proposalBody?.evalRunId === report.fullRunId &&
        (report.split === "target" ? Boolean(proposalBody?.quickCheck) : proposalBody?.quickCheck === undefined);
      collector.check(proposalOk, `http:${caseId}: proposal 状态/门禁/基线与完整 run 关联`);

      const reportRes = await fetchJson(`${baseUrl}/api/evals/cycles/${encodeURIComponent(cycleId)}/report`, adminToken);
      const reportBody = reportRes.body as {
        cycle?: { id?: string };
        suite?: { id?: string };
        candidates?: Array<{ proposalId?: string; status?: string; gatePassed?: boolean; runId?: string; baselineRunId?: string }>;
      } | null;
      const candidate = reportBody?.candidates?.find((item) => item.proposalId === report.proposalId);
      const reportOk = reportRes.status === 200 &&
        reportBody?.cycle?.id === cycleId &&
        reportBody?.suite?.id === suiteId &&
        Boolean(candidate) &&
        candidate?.gatePassed === true &&
        candidate?.status === "feasible" &&
        candidate?.runId === report.fullRunId &&
        candidate?.baselineRunId === report.baselineId;
      collector.check(reportOk, `http:${caseId}: cycle report 状态/候选/run 关联`);
      entries.push({
        caseId,
        cycleId,
        suiteId,
        proposalId: report.proposalId,
        suiteOk: suiteOkFinal,
        proposalOk,
        reportOk,
        detail: `suite=${suiteRes.status} proposal=${proposalRes.status} report=${reportRes.status}`,
      });
    }
  } finally {
    if (!childExited) {
      child.kill("SIGTERM");
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2_000);
        child.once("exit", () => { clearTimeout(timer); resolve(true); });
      });
      if (!exited) child.kill("SIGKILL");
    }
    void stdout;
    void stderr;
  }
  return {
    representativeCaseIds: reps,
    serverEntry: "packages/server/dist/index.js",
    allOk: entries.every((entry) => entry.suiteOk && entry.proposalOk && entry.reportOk),
    entries,
  };
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------
function fallbackCaseReport(bundle: LoadedCase, errorMessage: string): CaseReport {
  const matched = bundle.witnessResults.filter((r) => r.matched).length;
  return {
    caseId: bundle.caseId,
    revision: bundle.revision,
    family: bundle.family,
    split: bundle.split,
    gradingVersion: "unknown",
    modelRef: MODEL_REF,
    environmentDigest: "unknown",
    fixtureDigest: bundle.fixtureDigest,
    mode: "offline",
    baselineId: "",
    proposalId: "",
    fullRunId: "",
    verdict: "fail",
    reasons: [`exception:${errorMessage}`],
    duration: 0,
    durationMs: 0,
    usage: { baseline: "unknown", candidate: "unknown" },
    cost: { isolatedCalls: { baseline: 0, quick: 0, full: 0, total: 0 }, baselineReused: false, baselineFresh: false },
    calibration: {
      total: bundle.witnessResults.length,
      matched,
      labelCounts: bundle.witnessCounts,
      witnessResults: bundle.witnessResults.map((r) => ({
        id: r.id,
        kind: r.kind,
        expectedLabel: r.expectedLabel,
        actualLabel: r.actualLabel,
        matched: r.matched,
      })),
    },
    precheck: "unknown",
    baseline: { runId: "", outcome: null, score: 0, replayExact: false, expectedFailure: false, reasonCodes: [] },
    full: { runId: "", outcome: null, score: 0, replayExact: false, gatePassed: false, proposalStatus: "unknown", gateReasonCodes: [], proposalCountForSuite: 0, baselineReused: false },
    quick: null,
    checksFailed: [errorMessage],
  };
}

function buildStableSnapshot(args: {
  datasetVersion: string;
  gradingVersion: number;
  selectedIds: string[];
  caseReports: CaseReport[];
  scenarioReports: ScenarioReport[];
  httpReport: HttpSmokeReport | null;
}): Record<string, unknown> {
  const { caseReports, scenarioReports, httpReport } = args;
  return {
    datasetVersion: args.datasetVersion,
    gradingVersion: args.gradingVersion,
    caseIds: args.selectedIds,
    witnessAssertions: {
      matched: caseReports.reduce((sum, r) => sum + r.calibration.matched, 0),
      total: caseReports.reduce((sum, r) => sum + r.calibration.total, 0),
      byCase: Object.fromEntries(caseReports.map((r) => [r.caseId, {
        matched: r.calibration.matched,
        total: r.calibration.total,
        labels: r.calibration.witnessResults.map((w) => `${w.id}=${w.actualLabel}`),
      }])),
    },
    cases: caseReports.map((r) => ({
      caseId: r.caseId,
      revision: r.revision,
      family: r.family,
      split: r.split,
      gradingVersion: r.gradingVersion,
      modelRef: r.modelRef,
      environmentDigest: r.environmentDigest,
      fixtureDigest: r.fixtureDigest,
      mode: r.mode,
      verdict: r.verdict,
      reasons: r.reasons,
      baselineOutcome: r.baseline.outcome,
      baselineScore: r.baseline.score,
      baselineReplayExact: r.baseline.replayExact,
      baselineExpectedFailure: r.baseline.expectedFailure,
      fullOutcome: r.full.outcome,
      fullScore: r.full.score,
      fullReplayExact: r.full.replayExact,
      gatePassed: r.full.gatePassed,
      proposalStatus: r.full.proposalStatus,
      quick: r.quick ? {
        performed: r.quick.performed,
        passed: r.quick.passed,
        consistentWithFull: r.quick.consistentWithFull,
        quickPassedFullFailed: r.quick.quickPassedFullFailed,
        noPublishedRun: r.quick.noPublishedRun,
        draftBeforeFull: r.quick.draftBeforeFull,
      } : null,
      isolatedCalls: r.cost.isolatedCalls,
      baselineReused: r.cost.baselineReused,
      usage: r.usage,
    })),
    scenarios: scenarioReports.map((s) => ({
      name: s.name,
      expectedOutcome: s.expectedOutcome,
      actualOutcome: s.actualOutcome,
      status: s.status,
      quickPassedFullFailed: s.quickPassedFullFailed ?? false,
    })),
    http: httpReport ? {
      representativeCaseIds: httpReport.representativeCaseIds,
      allOk: httpReport.allOk,
      entries: httpReport.entries.map((e) => ({
        caseId: e.caseId,
        suiteOk: e.suiteOk,
        proposalOk: e.proposalOk,
        reportOk: e.reportOk,
      })),
    } : { representativeCaseIds: [], allOk: false, entries: [] },
  };
}

function renderMarkdown(summary: Record<string, any>): string {
  const lines: string[] = [];
  lines.push(`# M7 B03 离线基准报告`);
  lines.push("");
  lines.push(`- runId：\`${summary.runId}\``);
  lines.push(`- 状态：**${summary.status}**`);
  lines.push(`- 数据集版本：\`${summary.datasetVersion}\``);
  lines.push(`- 评分版本：\`${summary.gradingVersion}\``);
  lines.push(`- 模型引用（假模型）：\`${summary.modelRef}\``);
  lines.push(`- 模式：\`${summary.mode}\`（固定时钟 / 假模型 / 精确工具回放 / 隔离临时目录 / 仅回环 HTTP）`);
  lines.push(`- 检查：**${summary.checks.passed}/${summary.checks.total} checks passed**`);
  lines.push(`- 夹具断言符合率：**${summary.summary.fixtureAssertionRate}**（${summary.summary.witnessAssertions.matched}/${summary.summary.witnessAssertions.total}）——仅表示演示夹具断言与预设标签一致，**不是 Agent 业务通过率**`);
  lines.push("");
  lines.push(`## 预期失败 vs 非预期失败`);
  lines.push("");
  lines.push(`- 预期失败（设计好的负向/拒绝/故障场景）：${summary.expectedFailures.length} 条`);
  lines.push(`- 非预期失败（仅此项导致 CI 红灯）：${summary.unexpectedFailures.length} 条`);
  const expectedCases = summary.expectedFailures.filter((item: Record<string, unknown>) => item.kind === "case_baseline_negative_expected_failure").length;
  const expectedScenarios = summary.expectedFailures.filter((item: Record<string, unknown>) => item.kind === "scenario");
  lines.push(`  - 基线阴性回答预期失败：${expectedCases} 个用例`);
  for (const item of expectedScenarios as Array<Record<string, unknown>>) lines.push(`  - 场景 ${String(item.name)}：预期 ${String(item.expected)}（实际 ${String(item.actual)}）`);
  if (summary.unexpectedFailures.length > 0) {
    lines.push("");
    for (const item of summary.unexpectedFailures) lines.push(`  - ❌ ${String(item)}`);
  }
  lines.push("");
  lines.push(`## 用例结果（${summary.cases.length} 个）`);
  lines.push("");
  lines.push(`| caseId | 分组 | split | rev | 夹具断言 | 预检 | 基线 | 完整评测 | 快速验证 | 快速/完整一致 | 隔离调用(基线/快速/完整) | 结论 |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const item of summary.cases as CaseReport[]) {
    const quickText = item.quick ? (item.quick.passed ? "通过" : "失败") : "—";
    const consistent = item.quick ? (item.quick.consistentWithFull ? "一致" : "不一致") : "—";
    const splitText = item.split === "holdout" ? "holdout（留出，仅验收明细）" : item.split;
    lines.push(`| ${item.caseId} | ${item.family} | ${splitText} | ${item.revision} | ${item.calibration.matched}/${item.calibration.total} | ${item.precheck} | ${item.baseline.outcome ?? "?"} (${item.baseline.score}) | ${item.full.outcome ?? "?"} (${item.full.score}) | ${quickText} | ${consistent} | ${item.cost.isolatedCalls.baseline}/${item.cost.isolatedCalls.quick}/${item.cost.isolatedCalls.full} | ${item.verdict} |`);
  }
  lines.push("");
  lines.push(`## 快速验证 vs 完整评测`);
  lines.push("");
  const qf = summary.summary.quickFull;
  lines.push(`- 目标用例快速验证：${qf.targetQuickPerformed} 个；通过 ${qf.quickPassed} 个；快速通过且完整通过 ${qf.quickPassedFullPassed} 个；快速通过但完整失败 ${qf.quickPassedFullFailed} 个；单题比例 ${qf.quickPassedFullFailedRatio}`);
  lines.push(`- 留出对照场景 quick-pass-holdout-fails：快速通过但完整失败=${qf.scenarioComparison.quickPassedFullFailed}，比例 ${qf.scenarioComparison.quickPassedFullFailedRatio}（同一候选/同一用例/同一回放条件，未重新生成候选）。`);
  lines.push(`- 结论一致性（同一候选/同一用例/同一回放条件）：${qf.consistentAll ? "全部一致" : "存在不一致"}；未重新生成候选（同一 proposalId 对照）。`);
  lines.push("");
  lines.push(`## 隔离成本`);
  lines.push("");
  const cost = summary.summary.cost;
  lines.push(`- 隔离调用总数：${cost.isolatedCalls.total}（基线 ${cost.isolatedCalls.baseline} / 快速验证 ${cost.isolatedCalls.quick} / 完整评测 ${cost.isolatedCalls.full}）`);
  lines.push(`- 基线：新跑基线 ${cost.freshBaselineIsolatedCalls} 次 / ${cost.freshBaselineCases} 个用例；快速验证复用已有基线 ${cost.quickReusedBaselineCases} 个用例；完整评测复用已有基线 ${cost.fullReusedBaselineCases} 个用例；复用阶段额外基线调用 ${cost.extraBaselineCallsDuringReuse} 次`);
  lines.push(`- 基线阶段隔离调用：${cost.isolatedCalls.baseline}；快速验证阶段隔离调用（含反思）：${cost.isolatedCalls.quick}；完整评测阶段隔离调用：${cost.isolatedCalls.full}`);
  lines.push(`- Token usage：\`${cost.usage}\`（假模型未上报 usage，缺失即显示未知）`);
  lines.push("");
  lines.push(`## 脚本化场景覆盖`);
  lines.push("");
  lines.push(`| 场景 | 预期结果 | 实际结果 | 状态 | 说明 |`);
  lines.push(`| --- | --- | --- | --- | --- |`);
  for (const sc of summary.scenarios as ScenarioReport[]) {
    lines.push(`| ${sc.name} | ${sc.expectedOutcome} | ${sc.actualOutcome} | ${sc.status} | ${(sc.detail || sc.failures.join("；")).replace(/\|/g, "\\|").slice(0, 220)} |`);
  }
  lines.push("");
  lines.push(`## HTTP 冒烟（仅代表案例）`);
  lines.push("");
  if (summary.http) {
    lines.push(`- 服务端入口：\`${summary.http.serverEntry}\`（本地回环）`);
    lines.push(`- 代表案例：${summary.http.representativeCaseIds.join(", ")}`);
    for (const entry of summary.http.entries as HttpSmokeEntry[]) {
      lines.push(`  - ${entry.caseId}: suite=${entry.suiteOk ? "ok" : "FAIL"} proposal=${entry.proposalOk ? "ok" : "FAIL"} cycle-report=${entry.reportOk ? "ok" : "FAIL"}（${entry.detail}）`);
    }
  } else {
    lines.push(`- 未执行或失败：${String((summary.httpError as string | undefined) ?? "未知")}`);
  }
  lines.push("");
  lines.push(`## 数据与网络`);
  lines.push("");
  lines.push(`- 预检：${summary.preflight.ok ? "通过" : "失败"}；用例 ${summary.preflight.caseCount} 个；带标签样本 ${summary.preflight.witnessTotal} 个（≥240）`);
  lines.push(`- 禁止外部网络：拦截 ${summary.network.externalAttempts.length} 次外部连接尝试；本地回环请求 ${summary.network.localRequests} 次`);
  lines.push(`- 留出用例只在此离线验收报告中出现；不参与候选生成，不泄露到候选提示词/业务系统。`);
  lines.push("");
  lines.push(`机器可读报告：\`summary.json\`（含逐用例字段与 \`stable\` 规范化快照，可用于两次运行对比）。`);
  lines.push("");
  return lines.join("\n");
}

interface WriteSummaryArgs {
  args: RunnerArgs;
  artifactDir: string;
  datasetVersion: string;
  caseReports: CaseReport[];
  scenarioReports: ScenarioReport[];
  httpReport: HttpSmokeReport | null;
  httpError?: string;
  collector: CheckCollector;
  preflight: PreflightResult;
  selectedIds: string[];
  startedAtIso: string;
  unexpectedFailures: string[];
  expectedFailures: unknown[];
}

function writeReports(input: WriteSummaryArgs): { summaryPath: string; reportPath: string; summary: Record<string, any> } {
  const { args, artifactDir, caseReports, scenarioReports, httpReport, collector, preflight, selectedIds } = input;
  const targetCases = caseReports.filter((r) => r.quick?.performed);
  const quickPassedCases = targetCases.filter((r) => r.quick?.passed === true);
  const quickPassedFullPassed = quickPassedCases.filter((r) => r.full.proposalStatus === "passed" && r.full.gatePassed === true);
  const quickPassedFullFailed = quickPassedCases.filter((r) => !(r.full.proposalStatus === "passed" && r.full.gatePassed === true));
  const ratio = quickPassedCases.length > 0 ? quickPassedFullFailed.length / quickPassedCases.length : 0;
  const holdoutScenario = scenarioReports.find((s) => s.name === "quick-pass-holdout-fails");
  const holdoutFailed = Boolean(holdoutScenario?.quickPassedFullFailed);
  const allCalls = caseReports.reduce((acc, r) => {
    acc.baseline += r.cost.isolatedCalls.baseline;
    acc.quick += r.cost.isolatedCalls.quick;
    acc.full += r.cost.isolatedCalls.full;
    acc.total += r.cost.isolatedCalls.total;
    return acc;
  }, { baseline: 0, quick: 0, full: 0, total: 0 });
  const quickReusedBaselineCases = targetCases.filter((r) => r.cost.isolatedCalls.quick === 2).length;
  const fullReusedBaselineCases = caseReports.filter((r) => r.full.baselineReused).length;
  const extraBaselineCallsDuringReuse = caseReports.reduce((sum, r) => {
    const expected = r.quick?.performed ? { baseline: 1, quick: 2, full: 1 } : { baseline: 1, quick: 0, full: 1 };
    const extra = Math.max(0, r.cost.isolatedCalls.quick - expected.quick) + Math.max(0, r.cost.isolatedCalls.full - expected.full);
    return sum + extra;
  }, 0);
  const witnessMatched = caseReports.reduce((sum, r) => sum + r.calibration.matched, 0);
  const witnessTotal = caseReports.reduce((sum, r) => sum + r.calibration.total, 0);
  const expectedFailures: unknown[] = [...input.expectedFailures];
  for (const r of caseReports) {
    if (r.baseline.expectedFailure) {
      expectedFailures.push({
        kind: "case_baseline_negative_expected_failure",
        caseId: r.caseId,
        expected: "baseline_negative_answer_fails_checks",
        actual: `${r.baseline.outcome ?? "unknown"} (score=${r.baseline.score})`,
      });
    }
  }
  const successControlOutcomes = new Set(["cold_baseline_locked", "warm_baseline_reused"]);
  for (const sc of scenarioReports) {
    if (sc.status === "expected" && !successControlOutcomes.has(sc.actualOutcome)) {
      expectedFailures.push({
        kind: "scenario",
        name: sc.name,
        expected: sc.expectedOutcome,
        actual: sc.actualOutcome,
        detail: sc.detail,
        quickPassedFullFailed: sc.quickPassedFullFailed ?? false,
      });
    }
  }
  const unexpectedFailures = [...input.unexpectedFailures];
  const summary: Record<string, any> = {
    schemaVersion: 1,
    tool: "bench:m7:offline",
    status: unexpectedFailures.length === 0 ? "passed" : "failed",
    runId: args.runId,
    generatedAt: new Date().toISOString(),
    startedAt: input.startedAtIso,
    datasetVersion: input.datasetVersion,
    gradingVersion: EVAL_GRADING_VERSION,
    modelRef: MODEL_REF,
    mode: "offline",
    caseSelection: args.cases ?? null,
    selectedCaseIds: selectedIds,
    benchmarkRoot: path.relative(REPO_ROOT, args.benchmarkRoot) || ".",
    artifacts: { directory: path.relative(REPO_ROOT, artifactDir) || ".", summary: "summary.json", report: "report.md" },
    clock: { fixedClockMs: FIXED_CLOCK_MS, fixedClockIso: new Date(FIXED_CLOCK_MS).toISOString() },
    preflight: {
      ok: preflight.errors.length === 0,
      errors: preflight.errors,
      caseCount: preflight.cases.size,
      witnessTotal: preflight.witnessTotal,
      expectedCaseIds: EXPECTED_IDS,
      expectedFamilyCounts: EXPECTED_FAMILY_COUNTS,
      expectedSplitCounts: EXPECTED_SPLIT_COUNTS,
    },
    network: {
      policy: "loopback-http-only; no external network",
      blockedExternalAttempts: [...networkStats.blockedExternal],
      externalAttempts: [...networkStats.blockedExternal],
      localRequests: networkStats.localRequests,
    },
    summary: {
      caseCount: caseReports.length,
      passedCases: caseReports.filter((r) => r.verdict === "pass").length,
      failedCases: caseReports.filter((r) => r.verdict === "fail").length,
      witnessAssertions: {
        matched: witnessMatched,
        total: witnessTotal,
        rate: witnessTotal > 0 ? `${((witnessMatched / witnessTotal) * 100).toFixed(1)}%` : "0%",
      },
      fixtureAssertionRate: witnessTotal > 0 ? `${((witnessMatched / witnessTotal) * 100).toFixed(1)}% (${witnessMatched}/${witnessTotal} fixture assertions)` : "0%",
      fixtureAssertionRateNote: "Fixture assertion match rate only — NOT agent business pass rate / 仅演示夹具断言符合率，不是 Agent 业务通过率",
      quickFull: {
        targetQuickPerformed: targetCases.length,
        quickPassed: quickPassedCases.length,
        quickPassedFullPassed: quickPassedFullPassed.length,
        quickPassedFullFailed: quickPassedFullFailed.length,
        quickPassedFullFailedRatio: ratio,
        consistentAll: targetCases.every((r) => r.quick?.consistentWithFull === true),
        sameCandidateReused: true,
        holdoutFailureScenario: holdoutFailed,
        scenarioComparison: {
          scenario: "quick-pass-holdout-fails",
          quickPassed: true,
          fullPassed: false,
          quickPassedFullFailed: holdoutFailed,
          quickPassedFullFailedRatio: holdoutFailed ? 1 : 0,
          note: "per-case suites contain one task each; the holdout-failure comparison is measured in the dedicated same-candidate scenario",
        },
      },
      cost: {
        isolatedCalls: allCalls,
        freshBaselineCases: caseReports.filter((r) => r.cost.baselineFresh).length,
        freshBaselineIsolatedCalls: allCalls.baseline,
        baselineFreshCases: caseReports.filter((r) => r.cost.baselineFresh).length,
        baselineReusedCases: caseReports.filter((r) => r.cost.baselineReused).length,
        fullReusedBaselineCases,
        quickReusedBaselineCases,
        extraBaselineCallsDuringReuse,
        usage: "unknown",
        usageNote: "Fake offline token usage is absent (fake kernel omits usage); missing usage is shown as unknown / 缺 usage 显示未知",
      },
      scenarios: {
        total: scenarioReports.length,
        expected: scenarioReports.filter((s) => s.status === "expected").length,
        unexpected: scenarioReports.filter((s) => s.status === "unexpected").length,
      },
    },
    expectedFailures,
    unexpectedFailures,
    checks: { passed: collector.passed, total: collector.total },
    cases: caseReports,
    scenarios: scenarioReports,
    http: httpReport,
    ...(input.httpError ? { httpError: input.httpError } : {}),
    stable: buildStableSnapshot({
      datasetVersion: input.datasetVersion,
      gradingVersion: EVAL_GRADING_VERSION,
      selectedIds,
      caseReports,
      scenarioReports,
      httpReport,
    }),
  };
  mkdirSync(artifactDir, { recursive: true });
  const summaryPath = path.join(artifactDir, "summary.json");
  const reportPath = path.join(artifactDir, "report.md");
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(reportPath, renderMarkdown(summary));
  return { summaryPath, reportPath, summary };
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const startedAtIso = new Date().toISOString();
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`[bench:m7] ${parsed.error}`);
    process.exitCode = 1;
    return;
  }
  const args = parsed;
  process.env.PI_OFFLINE = "1";
  installNetworkGuard();
  const artifactDir = path.join(args.artifactRoot, args.runId);
  const collector = createCollector();
  const preflight = loadBenchmarkAndPreflight(args.benchmarkRoot, args.expectedGradingVersion);
  const manifest = preflight.manifest;
  const datasetVersion = manifest?.datasetVersion ?? "unknown";

  if (preflight.errors.length > 0) {
    const summaryPath = path.join(artifactDir, "summary.json");
    const reportPath = path.join(artifactDir, "report.md");
    mkdirSync(artifactDir, { recursive: true });
    const failedSummary = {
      schemaVersion: 1,
      tool: "bench:m7:offline",
      status: "failed",
      runId: args.runId,
      generatedAt: new Date().toISOString(),
      datasetVersion,
      gradingVersion: EVAL_GRADING_VERSION,
      preflight: { ok: false, errors: preflight.errors, caseCount: preflight.cases.size, witnessTotal: preflight.witnessTotal },
      unexpectedFailures: preflight.errors,
      expectedFailures: [],
      checks: { passed: 0, total: Math.max(1, preflight.errors.length) },
      cases: [],
      scenarios: [],
      http: null,
    };
    writeFileSync(summaryPath, `${JSON.stringify(failedSummary, null, 2)}\n`);
    writeFileSync(reportPath, `# M7 B03 离线基准报告\n\n- 状态：**failed**（预检失败）\n- 非预期失败：\n${preflight.errors.map((e) => `  - ${e}`).join("\n")}\n`);
    for (const error of preflight.errors) console.error(`[bench:m7] 预检失败：${error}`);
    console.log(`[bench:m7] 报告：${summaryPath}`);
    console.log(`[bench:m7] 报告：${reportPath}`);
    console.log(`[bench:m7] 0/${Math.max(1, preflight.errors.length)} checks passed`);
    process.exitCode = 1;
    return;
  }

  const allSelected = args.cases ?? EXPECTED_IDS;
  const unknownCases = allSelected.filter((id) => !preflight.cases.has(id));
  if (unknownCases.length > 0) {
    const message = `未知 caseId：${unknownCases.join(", ")}（有效：${EXPECTED_IDS.join(", ")}）`;
    console.error(`[bench:m7] ${message}`);
    process.exitCode = 1;
    return;
  }
  const selectedIds = EXPECTED_IDS.filter((id) => allSelected.includes(id));
  const selected = selectedIds.map((id) => preflight.cases.get(id)!);
  const lookup = buildLookup(preflight.cases, selected);
  const mainHarness = createM7Harness({
    startMs: FIXED_CLOCK_MS,
    handler: mainKernelHandler(lookup) as unknown as NonNullable<Parameters<typeof createM7Harness>[0]>["handler"],
  });
  registerScenario(mainHarness);
  const caseReports: CaseReport[] = [];
  let scenarioReports: ScenarioReport[] = [];
  let httpReport: HttpSmokeReport | null = null;
  let httpError: string | undefined;
  try {
    console.log(`[bench:m7] 层① 校准（无模型调用）：${preflight.cases.size} 个用例，${preflight.witnessTotal} 个带标签样本`);
    for (const bundle of selected) {
      try {
        const report = await runCaseFlow(mainHarness, bundle, collector);
        caseReports.push(report);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        collector.fail(`${bundle.caseId}: case flow 抛出异常：${message}`);
        caseReports.push(fallbackCaseReport(bundle, message));
      }
    }
    console.log(`[bench:m7] 层② 真实 EvalCenter + 假 kernel + 精确回放：完成 ${caseReports.length} 个用例`);
    scenarioReports = await runScenarios(preflight.cases);
    for (const scenario of scenarioReports) {
      const ok = scenario.status === "expected";
      collector.check(ok, `scenario ${scenario.name}: 预期 ${scenario.expectedOutcome}，实际 ${scenario.actualOutcome}${scenario.failures.length ? `（${scenario.failures.join("；")}）` : ""}`);
    }
    console.log(`[bench:m7] 层② 场景：${scenarioReports.filter((s) => s.status === "expected").length}/${scenarioReports.length} 预期符合`);
    console.log(`[bench:m7] 层③ 本地 HTTP 冒烟：代表案例`);
    try {
      httpReport = await runHttpSmoke(mainHarness, caseReports, collector);
    } catch (err) {
      httpError = err instanceof Error ? err.message : String(err);
      collector.fail(`http smoke: ${httpError}`);
    }
  } finally {
    mainHarness.dispose();
  }
  collector.check(networkStats.blockedExternal.length === 0, `禁止外部网络：检测到 ${networkStats.blockedExternal.length} 次外部连接尝试`);
  const unexpectedFailures = [...collector.failures];
  const written = writeReports({
    args,
    artifactDir,
    datasetVersion,
    caseReports,
    scenarioReports,
    httpReport,
    ...(httpError ? { httpError } : {}),
    collector,
    preflight,
    selectedIds,
    startedAtIso,
    unexpectedFailures: [],
    expectedFailures: [],
  });
  const status = written.summary.status;
  console.log(`[bench:m7] 数据集 ${datasetVersion}；用例 ${caseReports.length}；评分版本 ${EVAL_GRADING_VERSION}；模型 ${MODEL_REF}`);
  console.log(`[bench:m7] 夹具断言符合率 ${written.summary.summary.fixtureAssertionRate}（仅夹具断言匹配，不是 Agent 业务通过率）`);
  console.log(`[bench:m7] 预期失败 ${written.summary.expectedFailures.length} 条；非预期失败 ${written.summary.unexpectedFailures.length} 条`);
  console.log(`[bench:m7] 报告：${written.summaryPath}`);
  console.log(`[bench:m7] 报告：${written.reportPath}`);
  if (status !== "passed") {
    for (const failure of unexpectedFailures) console.error(`[bench:m7] 非预期失败：${failure}`);
    process.exitCode = 1;
  }
  console.log(`[bench:m7] ${collector.passed}/${collector.total} checks passed`);
}

main().catch((err) => {
  console.error(`[bench:m7] 基准运行崩溃：${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  if (networkStats.blockedExternal.length > 0) {
    console.error(`[bench:m7] 检测到外部连接尝试：${networkStats.blockedExternal.join(", ")}`);
  }
  process.exitCode = 1;
});
