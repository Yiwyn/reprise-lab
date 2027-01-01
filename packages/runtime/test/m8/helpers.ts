// M8 P01 — deterministic test factory for the empty-library baseline bench.
//
// Provides (docs/m8/00-baseline.md P01 #1, #4):
//   - createBench: temp agent home + workspace (asserts dedicated dirs are empty before init)
//   - createManualClock / createDeferred: deterministic time + controllable promises
//   - createRequestCapture: records model request payloads, counts requests, exports text
//   - createFaultPoints: controllable, one-shot fault points (throw / hang / callback)
//   - stableSummary / runTwice: canonical JSON + sha256 determinism assertions
//   - collectGeneratedToolchain: node / platform / arch / vitest version / seed
//
// No real $AGENT_HOME / personal data / network is touched. Only temp dirs under os.tmpdir().
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { FIXED_CLOCK_MS, SEED, TWO_WORKSPACES } from "./fixtures.js";

// ---------------------------------------------------------------------------
// Manual clock
// ---------------------------------------------------------------------------

export interface ManualClock {
  readonly startMs: number;
  now(): number;
  set(ms: number): void;
  advance(ms: number): void;
  setIso(iso: string): void;
}

export function createManualClock(startMs: number = FIXED_CLOCK_MS): ManualClock {
  if (!Number.isFinite(startMs)) throw new Error(`createManualClock: invalid startMs ${String(startMs)}`);
  let current = startMs;
  return {
    startMs,
    now: () => current,
    set: (ms) => {
      if (!Number.isFinite(ms)) throw new Error(`ManualClock.set: invalid ms ${String(ms)}`);
      current = ms;
    },
    advance: (ms) => {
      if (!Number.isFinite(ms)) throw new Error(`ManualClock.advance: invalid ms ${String(ms)}`);
      current += ms;
    },
    setIso: (iso) => {
      const parsed = Date.parse(iso);
      if (Number.isNaN(parsed)) throw new Error(`ManualClock.setIso: invalid ISO time ${iso}`);
      current = parsed;
    },
  };
}

// ---------------------------------------------------------------------------
// Deferred promise
// ---------------------------------------------------------------------------

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
  settled(): boolean;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  let isSettled = false;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => {
      isSettled = true;
      res(value);
    };
    reject = (reason) => {
      isSettled = true;
      rej(reason);
    };
  });
  return { promise, resolve, reject, settled: () => isSettled };
}

// ---------------------------------------------------------------------------
// Temp bench (two independent workspaces via two benches; never the real home)
// ---------------------------------------------------------------------------

export interface BenchOptions {
  /** Optional dedicated agent home; must be empty and MUST NOT be the real home. Default: `<root>/agent-home`. */
  agentHome?: string;
  /** M8 workspace namespace (`$AGENT_HOME/m8/<workspaceId>/`). Default `w_bench_a`. */
  workspaceId?: string;
  /** Initial manual clock value. Default FIXED_CLOCK_MS. */
  clockMs?: number;
}

export interface Bench {
  /** Temp root owned by this bench (`os.tmpdir()/m8-bench-XXXX`). */
  readonly root: string;
  /** Empty agent home (inside root unless `agentHome` was supplied explicitly). */
  readonly agentHome: string;
  /** Another empty temp dir representing the user's project workspace. */
  readonly workspace: string;
  readonly workspaceId: string;
  /** `$AGENT_HOME/m8/<workspaceId>/` — dedicated M8 data dir (P03 storage responsibilities). */
  readonly dedicatedRoot: string;
  readonly clock: ManualClock;
  /** Asserts the dedicated data directory is still empty/absent (call before first initialization). */
  assertEmptyBeforeInit(): void;
  /** Removes only this bench's own root; sibling benches and external dirs are untouched. */
  cleanup(): void;
  isCleanedUp(): boolean;
}

function realHomeCandidates(): string[] {
  const homes = new Set<string>([path.resolve(os.homedir())]);
  for (const key of ["HOME", "AGENT_HOME", "USERPROFILE"]) {
    const value = process.env[key];
    if (value) homes.add(path.resolve(value));
  }
  return [...homes];
}

function assertNotRealHome(dir: string, label: string): void {
  const resolved = path.resolve(dir);
  for (const home of realHomeCandidates()) {
    if (resolved === home) {
      throw new Error(`[m8-bench] ${label} must not be the real home directory (${resolved})`);
    }
    // Also reject ancestors of the real home (e.g. /Users or /) to avoid deleting personal data.
    if (home.startsWith(`${resolved}${path.sep}`)) {
      throw new Error(`[m8-bench] ${label} must not be an ancestor of the real home (${resolved})`);
    }
  }
}

/** Throws when `dir` exists and contains any entry. A missing path is considered empty. */
function assertEmptyDir(dir: string, label: string): void {
  if (!existsSync(dir)) return;
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`[m8-bench] ${label} exists but is not a directory: ${dir}`);
  }
  const entries = readdirSync(dir);
  if (entries.length > 0) {
    const preview = entries.slice(0, 5).join(", ");
    throw new Error(
      `[m8-bench] ${label} must be empty before initialization: ${dir} (contains ${entries.length} entry/entries: ${preview})`,
    );
  }
}

export function createBench(options: BenchOptions = {}): Bench {
  const workspaceId = options.workspaceId ?? TWO_WORKSPACES[0];
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(workspaceId)) {
    throw new Error(`[m8-bench] invalid workspaceId: ${workspaceId}`);
  }

  let explicitAgentHome: string | undefined;
  if (options.agentHome !== undefined) {
    explicitAgentHome = path.resolve(options.agentHome);
    assertNotRealHome(explicitAgentHome, "agentHome");
    // Validate BEFORE creating any temp dir so a rejected bench leaks nothing.
    assertEmptyDir(explicitAgentHome, "agentHome");
  }

  const root = mkdtempSync(path.join(os.tmpdir(), "m8-bench-"));
  assertNotRealHome(root, "root");

  let agentHome: string;
  if (explicitAgentHome !== undefined) {
    agentHome = explicitAgentHome;
    mkdirSync(agentHome, { recursive: true });
  } else {
    agentHome = path.join(root, "agent-home");
    mkdirSync(agentHome, { recursive: true });
  }
  assertEmptyDir(agentHome, "agentHome");

  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  assertEmptyDir(workspace, "workspace");

  const dedicatedRoot = path.join(agentHome, "m8", workspaceId);
  const clock = createManualClock(options.clockMs ?? FIXED_CLOCK_MS);
  let cleaned = false;

  return {
    root,
    agentHome,
    workspace,
    workspaceId,
    dedicatedRoot,
    clock,
    assertEmptyBeforeInit() {
      assertEmptyDir(dedicatedRoot, `dedicated M8 data dir for ${workspaceId}`);
      // The whole agent home must be free of unrelated config for a pristine bench.
      assertEmptyDir(agentHome, "agentHome");
    },
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      // Only ever remove this bench's own root; an externally supplied agentHome is left alone.
      rmSync(root, { recursive: true, force: true });
    },
    isCleanedUp: () => cleaned,
  };
}

// ---------------------------------------------------------------------------
// Request capture
// ---------------------------------------------------------------------------

export interface CapturedModelRequest {
  runId?: string;
  messages: unknown[];
  /** UTC ms; fixed by the bench manual clock (no Date.now()). */
  at: number;
}

export interface ModelRequestInput {
  runId?: string;
  messages: unknown[];
  at?: number;
}

export interface RequestCapture {
  record(request: ModelRequestInput): CapturedModelRequest;
  requestCount(): number;
  snapshot(): CapturedModelRequest[];
  /** Concatenation of every captured payload's JSON; used to assert forbidden content never appears. */
  exportedText(): string;
}

export interface RequestCaptureOptions {
  now?: () => number;
}

export function createRequestCapture(options: RequestCaptureOptions = {}): RequestCapture {
  const now = options.now ?? (() => FIXED_CLOCK_MS);
  const requests: CapturedModelRequest[] = [];

  const clone = <T>(value: T): T => structuredClone(value);

  return {
    record(request) {
      if (!Array.isArray(request.messages)) {
        throw new Error("RequestCapture.record: messages must be an array");
      }
      const captured: CapturedModelRequest = {
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        messages: clone(request.messages),
        at: request.at ?? now(),
      };
      requests.push(captured);
      return clone(captured);
    },
    requestCount: () => requests.length,
    snapshot: () => clone(requests),
    exportedText: () => requests.map((request) => JSON.stringify(request)).join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Fault points
// ---------------------------------------------------------------------------

/**
 * Fault point names mapped to docs/m8/00-baseline.md P01 #4 (and K03 fault windows):
 *
 *   - `before_replace_rename`             ← 替换前中断 (interrupt before the replace/rename step)
 *   - `after_file_replace_before_index`   ← 文件已落盘但索引失败 (alias: `file_replaced_index_failed`)
 *   - `replace_between_records`           ← 两条替代写到一半 (K03 window: replacement half-written)
 *   - `evidence_read_timeout`             ← 证据读取超时 (default behavior: hang until released)
 *   - `approval_not_committed`            ← 审批未提交 (approval never committed)
 *   - `revoke_committed_event_missing`    ← 撤回已提交但事件未写 (revoke committed, event missing)
 *   - `delete_after_cache`                ← 删除后缓存仍在 (K03 window: deleted but cache survives)
 */
export const FAULT_POINT_NAMES = [
  "before_replace_rename",
  "after_file_replace_before_index",
  "replace_between_records",
  "evidence_read_timeout",
  "approval_not_committed",
  "revoke_committed_event_missing",
  "delete_after_cache",
] as const;

export type FaultPointName = (typeof FAULT_POINT_NAMES)[number];

/** Aliases accepted anywhere a FaultPointName is accepted. */
export const FAULT_POINT_ALIASES = {
  file_replaced_index_failed: "after_file_replace_before_index",
} as const satisfies Record<string, FaultPointName>;

export type FaultPointAlias = keyof typeof FAULT_POINT_ALIASES;
export type FaultPointRef = FaultPointName | FaultPointAlias;

export type FaultBehavior = "throw" | "hang" | (() => void);

/** Default behavior when `arm(name)` is called without an explicit behavior. */
export const DEFAULT_FAULT_BEHAVIORS: Readonly<Record<FaultPointName, "throw" | "hang">> = {
  before_replace_rename: "throw",
  after_file_replace_before_index: "throw",
  replace_between_records: "throw",
  evidence_read_timeout: "hang",
  approval_not_committed: "throw",
  revoke_committed_event_missing: "throw",
  delete_after_cache: "throw",
};

export class FaultInjectedError extends Error {
  readonly faultPoint: FaultPointName;
  constructor(faultPoint: FaultPointName) {
    super(`[m8-fault] injected fault: ${faultPoint}`);
    this.name = "FaultInjectedError";
    this.faultPoint = faultPoint;
  }
}

export interface FaultPoints {
  readonly names: readonly FaultPointName[];
  /**
   * Arm a fault point to fire exactly once. Default behavior comes from DEFAULT_FAULT_BEHAVIORS
   * (`evidence_read_timeout` hangs; everything else throws).
   */
  arm(name: FaultPointRef, behavior?: FaultBehavior): void;
  /**
   * Called by instrumented code (or tests) at the fault site.
   * - unarmed / already fired: no-op (returns undefined, nothing counted)
   * - "throw": throws FaultInjectedError synchronously
   * - "hang": returns the hang gate's promise (resolve it through `hangGate(name)`)
   * - callback: invokes the callback and returns undefined
   * Use `await faults.hit(name)` so all behaviors are handled uniformly.
   */
  hit(name: FaultPointRef): void | Promise<void>;
  /** Returns the number of hits since the last consume and resets the counter / triggered state. */
  consume(name: FaultPointRef): number;
  /** True when the fault point fired since the last consume. */
  triggered(name: FaultPointRef): boolean;
  isArmed(name: FaultPointRef): boolean;
  /** Deferred gate used to release a `hang` fault (created per arm). */
  hangGate(name: FaultPointRef): Deferred<void>;
  /**
   * Apply the fault then run `fn`. "throw" rejects with FaultInjectedError and `fn` is NOT called;
   * "hang" waits for the hang gate (released via `hangGate(name).resolve()`) before calling `fn`;
   * a callback runs the callback and then `fn`.
   */
  wrapAsync<T>(name: FaultPointRef, fn: () => Promise<T> | T): Promise<T>;
  /** Disarm every point and clear all hit counters / gates. */
  reset(): void;
}

interface FaultPointState {
  armed: boolean;
  behavior: "throw" | "hang" | (() => void) | null;
  gate: Deferred<void> | null;
  hits: number;
}

function canonicalFaultName(ref: FaultPointRef): FaultPointName {
  if ((FAULT_POINT_NAMES as readonly string[]).includes(ref)) return ref as FaultPointName;
  if (Object.prototype.hasOwnProperty.call(FAULT_POINT_ALIASES, ref)) {
    return FAULT_POINT_ALIASES[ref as FaultPointAlias];
  }
  throw new Error(`[m8-fault] unknown fault point: ${String(ref)}`);
}

export function createFaultPoints(): FaultPoints {
  const states = new Map<FaultPointName, FaultPointState>();
  for (const name of FAULT_POINT_NAMES) {
    states.set(name, { armed: false, behavior: null, gate: null, hits: 0 });
  }
  const stateOf = (ref: FaultPointRef): [FaultPointName, FaultPointState] => {
    const canonical = canonicalFaultName(ref);
    const state = states.get(canonical);
    if (!state) throw new Error(`[m8-fault] missing state for ${canonical}`);
    return [canonical, state];
  };

  const api: FaultPoints = {
    names: FAULT_POINT_NAMES,
    arm(ref, behavior) {
      const [name, state] = stateOf(ref);
      if (state.armed) throw new Error(`[m8-fault] fault point already armed: ${name}`);
      const resolved = behavior ?? DEFAULT_FAULT_BEHAVIORS[name];
      if (resolved !== "throw" && resolved !== "hang" && typeof resolved !== "function") {
        throw new Error(`[m8-fault] invalid behavior for ${name}: ${String(resolved)}`);
      }
      state.armed = true;
      state.behavior = resolved;
      state.gate = createDeferred<void>();
    },
    hit(ref) {
      const [name, state] = stateOf(ref);
      if (!state.armed) return undefined;
      // Disarm first so the fault can only fire once, even if the behavior throws or hangs.
      state.armed = false;
      state.hits += 1;
      const behavior = state.behavior ?? DEFAULT_FAULT_BEHAVIORS[name];
      if (behavior === "throw") {
        throw new FaultInjectedError(name);
      }
      if (behavior === "hang") {
        if (!state.gate) state.gate = createDeferred<void>();
        return state.gate.promise;
      }
      behavior();
      return undefined;
    },
    consume(ref) {
      const [, state] = stateOf(ref);
      const hits = state.hits;
      state.hits = 0;
      return hits;
    },
    triggered(ref) {
      const [, state] = stateOf(ref);
      return state.hits > 0;
    },
    isArmed(ref) {
      const [, state] = stateOf(ref);
      return state.armed;
    },
    hangGate(ref) {
      const [, state] = stateOf(ref);
      if (!state.gate) state.gate = createDeferred<void>();
      return state.gate;
    },
    async wrapAsync<T>(ref: FaultPointRef, fn: () => Promise<T> | T): Promise<T> {
      const pending = api.hit(ref);
      if (pending) await pending;
      return await fn();
    },
    reset() {
      for (const name of FAULT_POINT_NAMES) {
        states.set(name, { armed: false, behavior: null, gate: null, hits: 0 });
      }
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// Canonical summary / determinism
// ---------------------------------------------------------------------------

export interface StableSummary {
  canonicalJson: string;
  sha256: string;
}

export function canonicalJson(value: unknown): string {
  const seen = new Set<unknown>();
  const encode = (node: unknown): string => {
    if (node === null) return "null";
    const kind = typeof node;
    if (kind === "string" || kind === "boolean") return JSON.stringify(node);
    if (kind === "number") return Number.isFinite(node as number) ? JSON.stringify(node) : "null";
    if (kind === "bigint") return JSON.stringify((node as bigint).toString());
    if (kind === "undefined" || kind === "function" || kind === "symbol") return "null";
    if (node instanceof Date) return JSON.stringify(node.toISOString());
    if (Array.isArray(node)) {
      return `[${node.map((item) => encode(item)).join(",")}]`;
    }
    if (kind === "object") {
      if (seen.has(node)) throw new Error("canonicalJson: circular structure");
      seen.add(node);
      const record = node as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => {
          const v = record[key];
          return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
        })
        .sort();
      const body = keys.map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(",");
      seen.delete(node);
      return `{${body}}`;
    }
    return "null";
  };
  return encode(value);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Canonical JSON (sorted object keys, no whitespace) plus its sha256 hex digest. */
export function stableSummary(value: unknown): StableSummary {
  const json = canonicalJson(value);
  return { canonicalJson: json, sha256: sha256Hex(json) };
}

export interface RunTwiceResult<T> {
  first: T;
  second: T;
  firstSummary: StableSummary;
  secondSummary: StableSummary;
  /** True when both runs produce the same canonical sha256. */
  identical: boolean;
}

/**
 * Runs `createScenario` twice in two fresh benches (same fixed clock/seed) and returns both
 * values and their canonical summaries. Values must be path-independent (do not include
 * bench.root/agentHome) so the summaries are comparable across fresh temp dirs.
 */
export async function runTwice<T>(
  createScenario: (bench: Bench, attempt: 1 | 2) => Promise<T> | T,
  options: { bench?: BenchOptions; summarize?: (value: T) => unknown } = {},
): Promise<RunTwiceResult<T>> {
  const summarize = options.summarize ?? ((value: T) => value);
  const run = async (attempt: 1 | 2): Promise<{ value: T; summary: StableSummary }> => {
    const bench = createBench(options.bench);
    try {
      const value = await createScenario(bench, attempt);
      return { value, summary: stableSummary(summarize(value)) };
    } finally {
      bench.cleanup();
    }
  };
  const first = await run(1);
  const second = await run(2);
  return {
    first: first.value,
    second: second.value,
    firstSummary: first.summary,
    secondSummary: second.summary,
    identical: first.summary.sha256 === second.summary.sha256,
  };
}

// ---------------------------------------------------------------------------
// Toolchain collection
// ---------------------------------------------------------------------------

export interface GeneratedToolchain {
  node: string;
  platform: NodeJS.Platform;
  arch: string;
  vitest: string;
  seed: number;
}

let cachedVitestVersion: string | null = null;

function readVitestVersion(): string {
  if (cachedVitestVersion) return cachedVitestVersion;
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("vitest/package.json") as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.length > 0) {
      cachedVitestVersion = pkg.version;
      return pkg.version;
    }
  } catch {
    // fall through to filesystem walk
  }
  // Fallback: walk up from this file looking for node_modules/vitest/package.json.
  let dir = path.dirname(new URL(import.meta.url).pathname);
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = path.join(dir, "node_modules", "vitest", "package.json");
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, "utf8")) as { version?: string };
      if (typeof pkg.version === "string" && pkg.version.length > 0) {
        cachedVitestVersion = pkg.version;
        return pkg.version;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("collectGeneratedToolchain: cannot resolve installed vitest version");
}

export function collectGeneratedToolchain(): GeneratedToolchain {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    vitest: readVitestVersion(),
    seed: SEED,
  };
}
