#!/usr/bin/env node
// M7 F01 — offline verification entry (`pnpm verify:offline`).
//
// Runs, in this order and fail-fast (a failing step stops the run and the whole command exits non-zero):
//   1. full build        pnpm build
//   2. typecheck         pnpm typecheck
//   3. unit tests        pnpm test
//   4. HTTP smoke        pnpm e2e          (mock LLM/MCP, temp dirs, independent ports)
//   5. offline benchmark pnpm run bench:m7:offline   (only once B03 has defined that script)
//
// Only a redacted summary is persisted to artifacts/verify/summary.json (no logs, no env values,
// no absolute paths). Step output is streamed to this process's stdout/stderr and never uploaded.
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const summaryPath = path.join(root, "artifacts", "verify", "summary.json");

// Child steps must never see the operator's personal runtime dirs or model credentials.
// The e2e script sets its own temp AGENT_HOME / AGENT_WORKSPACE per server process.
const SCRUB_ENV = [
  "AGENT_TOKEN",
  "AGENT_HOME",
  "AGENT_WORKSPACE",
  "AGENT_DEFAULT_MODEL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
];

const ANSI_RE = /\u001b\[[0-9;]*m/g;

function stripAnsi(text) {
  return text.replace(ANSI_RE, "");
}

function runStep(step) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env };
    for (const key of SCRUB_ENV) delete childEnv[key];
    const child = spawn(pnpm, step.args, { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
      process.stderr.write(chunk);
    });
    let settled = false;
    const finish = (exitCode, signal, spawnError) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, signal, spawnError, output, durationMs: Date.now() - startedAt });
    };
    child.on("error", (err) => finish(1, null, err?.message ?? "spawn failed"));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

/** Parse per-package vitest summaries from `pnpm -r test` output. */
function parseUnitTests(output) {
  const packages = {};
  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const match = /^packages\/([A-Za-z0-9_-]+)\s+test:\s+Tests\s+(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    const [, pkg, countsText] = match;
    const counts = { passed: 0, failed: 0, skipped: 0 };
    for (const part of countsText.matchAll(/(\d+)\s+(passed|failed|skipped|todo)/g)) {
      const n = Number(part[1]);
      const kind = part[2];
      if (kind === "passed") counts.passed += n;
      else if (kind === "failed") counts.failed += n;
      else counts.skipped += n;
    }
    packages[pkg] = counts;
  }
  const names = Object.keys(packages).sort();
  if (names.length === 0) return null;
  return {
    packages,
    totalPassed: names.reduce((sum, name) => sum + packages[name].passed, 0),
    totalFailed: names.reduce((sum, name) => sum + packages[name].failed, 0),
    totalSkipped: names.reduce((sum, name) => sum + packages[name].skipped, 0),
  };
}

/** Parse the trailing `N/M checks passed` line printed by e2e/smoke.mjs. */
function parseChecks(output) {
  const match = /(\d+)\/(\d+) checks passed/.exec(stripAnsi(output));
  if (!match) return null;
  return { passed: Number(match[1]), total: Number(match[2]) };
}

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const scripts = pkg.scripts ?? {};
const hasBenchmark = typeof scripts["bench:m7:offline"] === "string";

const steps = [
  { name: "build", args: ["build"] },
  { name: "typecheck", args: ["typecheck"] },
  { name: "test", args: ["test"], parse: "unit" },
  { name: "e2e", args: ["e2e"], parse: "e2e" },
];
if (hasBenchmark) steps.push({ name: "benchmark", args: ["run", "bench:m7:offline"], parse: "benchmark" });

const summary = {
  schemaVersion: 1,
  kind: "verify-offline",
  startedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  packageManager: pkg.packageManager ?? null,
  status: "running",
  steps: [],
  unit: null,
  e2e: null,
  benchmark: hasBenchmark ? { status: "not_run" } : { status: "skipped", reason: "bench:m7:offline not defined yet" },
};

let failedStep = null;
const runStartedAt = Date.now();
for (const step of steps) {
  process.stdout.write(`\n[verify:offline] -> pnpm ${step.args.join(" ")}\n`);
  const result = await runStep(step);
  const ok = result.spawnError === undefined && result.exitCode === 0 && !result.signal;
  const entry = {
    name: step.name,
    command: `pnpm ${step.args.join(" ")}`,
    status: ok ? "passed" : "failed",
    exitCode: result.exitCode,
    durationMs: result.durationMs,
  };
  if (result.signal) entry.signal = result.signal;
  summary.steps.push(entry);

  if (ok && step.parse === "unit") summary.unit = parseUnitTests(result.output);
  if (ok && step.parse === "e2e") summary.e2e = parseChecks(result.output);

  if (step.parse === "benchmark") {
    summary.benchmark = ok
      ? { status: "passed", ...(parseChecks(result.output) ?? {}) }
      : { status: "failed" };
  }

  process.stdout.write(
    `[verify:offline] ${ok ? "PASS" : "FAIL"} ${step.name} (${Math.round(result.durationMs / 100) / 10}s)\n`,
  );
  if (!ok) {
    if (result.spawnError) process.stderr.write(`[verify:offline] spawn error: ${result.spawnError}\n`);
    // Any later step (including the benchmark) was not reached.
    if (step.parse !== "benchmark" && hasBenchmark) summary.benchmark = { status: "not_run" };
    failedStep = entry;
    break;
  }
}

summary.status = failedStep ? "failed" : "passed";
summary.finishedAt = new Date().toISOString();
summary.durationMs = Date.now() - runStartedAt;

await mkdir(path.dirname(summaryPath), { recursive: true });
await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

const unitText = summary.unit
  ? Object.entries(summary.unit.packages)
      .map(([name, c]) => `${name} ${c.passed}`)
      .join(" / ") + ` = ${summary.unit.totalPassed}`
  : "n/a";
const e2eText = summary.e2e ? `${summary.e2e.passed}/${summary.e2e.total}` : "n/a";
process.stdout.write(
  `\n[verify:offline] ${summary.status.toUpperCase()} in ${Math.round(summary.durationMs / 100) / 10}s` +
    ` — unit: ${unitText}; e2e: ${e2eText}; benchmark: ${summary.benchmark.status}\n` +
    `[verify:offline] summary: artifacts/verify/summary.json\n`,
);

process.exit(failedStep ? failedStep.exitCode || 1 : 0);
