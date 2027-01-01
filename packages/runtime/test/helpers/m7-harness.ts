// M7 F03 — shared deterministic test harness.
//
// New eval / automation / discovery / version tests must reuse this helper instead of copying
// fake kernels and temp-dir setup across files. It provides:
//   - temp agentHome/workspace layout with cleanup
//   - an injectable manual clock (EvalCenter, ScenarioStore and EvalJobManager accept it)
//   - a scriptable fake kernel that records call order, task prompts, counts, usage (or its absence),
//     can block calls and reacts to AbortSignal cancellation
//   - EvalCenter reconstruction over the same directories to simulate process restarts
//   - small utilities for deterministic assertions (deferred, waitFor, hashing, ID canonicalization)
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EvalCenter, EvalStore, ScenarioStore, type EvalCenterOptions } from "../../src/index.js";
import type { KernelIsolatedRunInput, KernelIsolatedRunResult } from "../../src/kernel/sdk.js";

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

export interface TestClock {
  readonly startMs: number;
  now(): number;
  set(ms: number): void;
  setIso(iso: string): void;
  advance(ms: number): void;
  /** Jump to 00:00:00.000 UTC of the next day; returns the new timestamp. */
  advanceToNextUtcDay(): number;
  /** UTC day index (floor(ms / 86_400_000)). */
  day(): number;
}

const DAY_MS = 86_400_000;

export function createTestClock(startMs = Date.UTC(2026, 0, 1, 9, 0, 0)): TestClock {
  let current = startMs;
  return {
    startMs,
    now: () => current,
    set: (ms) => {
      current = ms;
    },
    setIso: (iso) => {
      current = Date.parse(iso);
    },
    advance: (ms) => {
      current += ms;
    },
    advanceToNextUtcDay: () => {
      current = (Math.floor(current / DAY_MS) + 1) * DAY_MS;
      return current;
    },
    day: () => Math.floor(current / DAY_MS),
  };
}

// ---------------------------------------------------------------------------
// Small async / fs utilities
// ---------------------------------------------------------------------------

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
  settled(): boolean;
}

export function deferred<T = void>(): Deferred<T> {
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

export async function waitFor(
  condition: () => boolean,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const intervalMs = options.intervalMs ?? 5;
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout${options.label ? ` (${options.label})` : ""}`);
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Relative-path → sha256 map of every file under `root` (sorted), used to prove a directory was not rewritten. */
export function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, childRel);
      else if (entry.isFile()) out[childRel] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  if (statSync(root).isDirectory()) walk(root, "");
  return out;
}

/**
 * Replace random generated IDs (e.g. `run_a1b2c3d4e5f6`) with stable placeholders in first-seen
 * order so two independent harness runs can be compared for deterministic outcomes.
 */
export function canonicalizeIds<T>(value: T): T {
  const map = new Map<string, string>();
  const counters = new Map<string, number>();
  const replaceText = (text: string): string =>
    text.replace(/\b([a-z][a-z0-9]*)_[0-9a-f]{12}\b/g, (match, prefix: string) => {
      let mapped = map.get(match);
      if (!mapped) {
        const next = (counters.get(prefix) ?? 0) + 1;
        counters.set(prefix, next);
        mapped = `<${prefix}_${String(next).padStart(3, "0")}>`;
        map.set(match, mapped);
      }
      return mapped;
    });
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return replaceText(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) out[key] = walk(item);
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

// ---------------------------------------------------------------------------
// Fake kernel
// ---------------------------------------------------------------------------

export type FakeKernelReply =
  | KernelIsolatedRunResult
  | ((input: KernelIsolatedRunInput, call: FakeKernelCall) => KernelIsolatedRunResult | Promise<KernelIsolatedRunResult>);

export type FakeKernelMatcher = string | RegExp | ((input: KernelIsolatedRunInput) => boolean);

export interface FakeKernelCall {
  /** 1-based global call order for this kernel instance. */
  seq: number;
  prompt: string;
  promptAppend: string | undefined;
  timeoutMs: number | undefined;
  model: string | null | undefined;
  workspace: string;
  sessionsDir: string;
  scenarioSkills: string[] | null | undefined;
  mcpReplayCount: number;
  startedAt: number;
  finishedAt?: number;
  stopReason?: KernelIsolatedRunResult["stopReason"];
  /** AbortSignal fired while this call was running (or before it started). */
  aborted: boolean;
  /** False when the reply omitted usage (missing-usage simulation). */
  usageReported: boolean;
  /** Completed assistant model messages observed for this call. */
  modelRequests?: number;
  /** True when no script/handler matched and the kernel returned the default empty reply. */
  defaulted: boolean;
}

export interface FakeKernelOptions {
  workspace: string;
  agentHome: string;
  defaultModel?: string | null;
  disabledSkillNames?: () => string[];
  now?: () => number;
  /** Fallback reply used when no `on()` script matches. Default: completed empty text, no usage. */
  defaultReply?: FakeKernelReply;
  /** Optional catch-all handler consulted after scripts when provided. */
  handler?: (input: KernelIsolatedRunInput, call: FakeKernelCall) => KernelIsolatedRunResult | Promise<KernelIsolatedRunResult>;
}

export interface FakeKernelScript {
  id: number;
  matcher: FakeKernelMatcher;
  replies: FakeKernelReply[];
  /** null = the single reply repeats indefinitely; otherwise number of calls left. */
  remaining: number | null;
}

export interface FakeKernelGate {
  readonly id: number;
  /** Resolves when the first matching call enters this gate. */
  readonly entered: Promise<FakeKernelCall>;
  matchCount(): number;
  pendingCount(): number;
  isEntered(): boolean;
  waitUntilEntered(): Promise<FakeKernelCall>;
  /** Release pending calls in FIFO order using the given reply (or a function receiving each call). */
  release(reply?: FakeKernelReply): void;
  releaseAll(reply?: FakeKernelReply): void;
}

export function fakeReply(partial: Partial<KernelIsolatedRunResult> = {}): KernelIsolatedRunResult {
  return { stopReason: "completed", finalText: "", toolCalls: [], ...partial };
}

export function textReply(text: string, usage?: KernelIsolatedRunResult["usage"]): KernelIsolatedRunResult {
  return fakeReply({ finalText: text, ...(usage ? { usage } : {}) });
}

interface PendingGateEntry {
  input: KernelIsolatedRunInput;
  call: FakeKernelCall;
  resolve(reply: KernelIsolatedRunResult | PromiseLike<KernelIsolatedRunResult>): void;
}

export class FakeKernel {
  readonly workspace: string;
  readonly agentHome: string;
  readonly defaultModel: string | null;
  readonly disabledSkillNames?: () => string[];
  readonly calls: FakeKernelCall[] = [];
  maxConcurrency = 0;
  private active = 0;
  private sequence = 0;
  private readonly nowFn: () => number;
  private readonly scripts: FakeKernelScript[] = [];
  private readonly gates: Array<{
    id: number;
    matcher: FakeKernelMatcher;
    pending: PendingGateEntry[];
    entered: Deferred<FakeKernelCall>;
    matches: number;
  }> = [];
  private readonly defaultReply: FakeKernelReply | undefined;
  private readonly handler: FakeKernelOptions["handler"];
  private nextScriptId = 0;

  constructor(options: FakeKernelOptions) {
    this.workspace = options.workspace;
    this.agentHome = options.agentHome;
    this.defaultModel = options.defaultModel ?? "mock/mock-1";
    this.disabledSkillNames = options.disabledSkillNames;
    this.nowFn = options.now ?? (() => Date.now());
    this.defaultReply = options.defaultReply;
    this.handler = options.handler;
  }

  private matches(matcher: FakeKernelMatcher, input: KernelIsolatedRunInput): boolean {
    if (typeof matcher === "string") return input.prompt === matcher || input.prompt.includes(matcher);
    if (matcher instanceof RegExp) return matcher.test(input.prompt) || (input.promptAppend ? matcher.test(input.promptAppend) : false);
    return matcher(input);
  }

  /** Script a reply for matching prompts. Arrays are consumed in order; a single reply repeats. */
  on(matcher: FakeKernelMatcher, reply: FakeKernelReply | FakeKernelReply[], options: { times?: number } = {}): this {
    const isArray = Array.isArray(reply);
    const replies = isArray ? [...reply] : [reply];
    const remaining = isArray ? replies.length : (options.times ?? null);
    this.scripts.push({ id: ++this.nextScriptId, matcher, replies, remaining });
    return this;
  }

  /** Hold matching call(s) until explicitly released; honours AbortSignal while waiting. */
  hold(matcher: FakeKernelMatcher): FakeKernelGate {
    const gate = {
      id: ++this.nextScriptId,
      matcher,
      pending: [] as PendingGateEntry[],
      entered: deferred<FakeKernelCall>(),
      matches: 0,
    };
    this.gates.push(gate);
    const releaseOne = (reply?: FakeKernelReply) => {
      const entry = gate.pending.shift();
      if (!entry) return false;
      if (typeof reply === "function") entry.resolve(reply(entry.input, entry.call));
      else entry.resolve(reply ?? fakeReply());
      return true;
    };
    return {
      id: gate.id,
      entered: gate.entered.promise,
      matchCount: () => gate.matches,
      pendingCount: () => gate.pending.length,
      isEntered: () => gate.matches > 0,
      waitUntilEntered: () => gate.entered.promise,
      release: (reply) => {
        releaseOne(reply);
      },
      releaseAll: (reply) => {
        while (releaseOne(reply)) {
          // release every currently pending call
        }
      },
    };
  }

  private nextScriptReply(input: KernelIsolatedRunInput): FakeKernelReply | undefined {
    for (const script of this.scripts) {
      if (script.remaining !== null && script.remaining <= 0) continue;
      if (!this.matches(script.matcher, input)) continue;
      const reply = script.replies.length > 1 ? script.replies.shift() : script.replies[0];
      if (script.remaining !== null) script.remaining -= 1;
      if (reply) return reply;
    }
    return undefined;
  }

  get callCount(): number {
    return this.calls.length;
  }

  callsMatching(matcher: FakeKernelMatcher): FakeKernelCall[] {
    return this.calls.filter((call) => {
      if (typeof matcher === "string") return call.prompt === matcher || call.prompt.includes(matcher);
      if (matcher instanceof RegExp) return matcher.test(call.prompt) || Boolean(call.promptAppend && matcher.test(call.promptAppend));
      return matcher({ prompt: call.prompt, promptAppend: call.promptAppend, workspace: call.workspace, sessionsDir: call.sessionsDir } as KernelIsolatedRunInput);
    });
  }

  trace(): Array<Pick<FakeKernelCall, "seq" | "prompt" | "promptAppend" | "model" | "stopReason" | "aborted" | "usageReported" | "defaulted" | "mcpReplayCount">> {
    return this.calls.map((c) => ({
      seq: c.seq,
      prompt: c.prompt,
      promptAppend: c.promptAppend,
      model: c.model,
      stopReason: c.stopReason,
      aborted: c.aborted,
      usageReported: c.usageReported,
      defaulted: c.defaulted,
      mcpReplayCount: c.mcpReplayCount,
    }));
  }

  async runIsolated(input: KernelIsolatedRunInput): Promise<KernelIsolatedRunResult> {
    const seq = ++this.sequence;
    const call: FakeKernelCall = {
      seq,
      prompt: input.prompt,
      promptAppend: input.promptAppend,
      timeoutMs: input.timeoutMs,
      model: input.model,
      workspace: input.workspace,
      sessionsDir: input.sessionsDir,
      scenarioSkills: input.scenarioSkills,
      mcpReplayCount: input.mcpReplay?.length ?? 0,
      startedAt: this.nowFn(),
      aborted: false,
      usageReported: false,
      defaulted: false,
    };
    this.calls.push(call);
    this.active += 1;
    this.maxConcurrency = Math.max(this.maxConcurrency, this.active);
    try {
      if (input.signal?.aborted) {
        call.aborted = true;
        return this.finishCall(call, fakeReply({ stopReason: "aborted" }));
      }
      // Holds take precedence over scripts/handlers (used to block/branch deterministically).
      for (const gate of this.gates) {
        if (!this.matches(gate.matcher, input)) continue;
        gate.matches += 1;
        const pending = deferred<KernelIsolatedRunResult>();
        gate.pending.push({ input, call, resolve: pending.resolve });
        if (gate.matches === 1) gate.entered.resolve(call);
        const outcome = await this.awaitWithAbort(pending.promise, input.signal);
        if (outcome.aborted) {
          const index = gate.pending.findIndex((entry) => entry.call === call);
          if (index >= 0) gate.pending.splice(index, 1);
          call.aborted = true;
          return this.finishCall(call, fakeReply({ stopReason: "aborted" }));
        }
        return this.finishCall(call, outcome.value);
      }
      let reply: FakeKernelReply | undefined = this.nextScriptReply(input);
      if (!reply && this.handler) reply = this.handler;
      if (!reply) {
        reply = this.defaultReply;
        if (!reply) call.defaulted = true;
      }
      if (!reply) return this.finishCall(call, fakeReply());
      const produced = typeof reply === "function" ? Promise.resolve(reply(input, call)) : Promise.resolve(reply);
      const outcome = await this.awaitWithAbort(produced, input.signal);
      if (outcome.aborted) {
        call.aborted = true;
        return this.finishCall(call, fakeReply({ stopReason: "aborted" }));
      }
      return this.finishCall(call, outcome.value);
    } finally {
      this.active -= 1;
    }
  }

  private finishCall(call: FakeKernelCall, result: KernelIsolatedRunResult): KernelIsolatedRunResult {
    call.finishedAt = this.nowFn();
    call.stopReason = result.stopReason;
    call.usageReported = result.usage !== undefined;
    const normalized: KernelIsolatedRunResult = result.modelRequests === undefined
      ? { ...result, modelRequests: result.stopReason === "aborted" ? 0 : 1 }
      : result;
    call.modelRequests = normalized.modelRequests;
    return normalized;
  }

  private awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (!signal) return promise.then((value) => ({ aborted: false as const, value }));
    if (signal.aborted) return Promise.resolve({ aborted: true as const });
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: true as const });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve({ aborted: false as const, value });
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
}

export function createFakeKernel(options: FakeKernelOptions): FakeKernel {
  return new FakeKernel(options);
}

// ---------------------------------------------------------------------------
// Harness (temp dirs + clock + stores + EvalCenter + restart)
// ---------------------------------------------------------------------------

export interface M7HarnessOptions {
  prefix?: string;
  startMs?: number;
  defaultModel?: string;
  maxRuns?: number;
  disabledSkillNames?: () => string[];
  /** Catch-all kernel handler (scripts/holds can still be added through harness.kernel.on/hold). */
  handler?: FakeKernelOptions["handler"];
  /** Skip EvalStore.init()/ScenarioStore.init() to observe read-only loading of existing fixtures. */
  skipInit?: boolean;
  /** Extra EvalCenter options (e.g. D03 auto-cycle hook) applied on initial build and restart. */
  centerOptions?: Partial<EvalCenterOptions>;
}

export interface M7Harness {
  readonly tmp: string;
  readonly agentHome: string;
  readonly workspace: string;
  readonly clock: TestClock;
  readonly kernels: FakeKernel[];
  store: EvalStore;
  scenarios: ScenarioStore;
  kernel: FakeKernel;
  center: EvalCenter;
  /** Rebuild EvalStore / ScenarioStore / EvalCenter from the same directories (simulated process restart). */
  restart(options?: { freshKernel?: boolean; skipInit?: boolean }): EvalCenter;
  dispose(): void;
}

export function createM7Harness(options: M7HarnessOptions = {}): M7Harness {
  const tmp = mkdtempSync(path.join(os.tmpdir(), `${options.prefix ?? "m7-harness"}-`));
  const agentHome = path.join(tmp, "agent-home");
  const workspace = path.join(tmp, "workspace");
  mkdirSync(path.join(agentHome, "agent"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const clock = createTestClock(options.startMs);
  const defaultModel = options.defaultModel ?? "mock/mock-1";

  const makeKernel = () =>
    createFakeKernel({
      workspace,
      agentHome,
      defaultModel,
      now: clock.now,
      ...(options.disabledSkillNames ? { disabledSkillNames: options.disabledSkillNames } : {}),
      ...(options.handler ? { handler: options.handler } : {}),
    });

  const build = (kernel: FakeKernel, skipInit: boolean) => {
    const store = new EvalStore({
      agentHome,
      workspace,
      ...(options.maxRuns !== undefined ? { maxRuns: options.maxRuns } : {}),
    });
    const scenarios = new ScenarioStore({ agentHome, now: clock.now });
    if (!skipInit) {
      store.init();
      scenarios.init();
    }
    const center = new EvalCenter({
      kernel,
      store,
      scenarios,
      reloadLiveSessions: async () => {},
      refreshScenarioSessions: async () => {},
      resolveModel: (scenario) => scenario?.model ?? defaultModel,
      now: clock.now,
      ...(options.centerOptions ?? {}),
    });
    return { store, scenarios, center };
  };

  const initialKernel = makeKernel();
  const kernels: FakeKernel[] = [initialKernel];
  let built = build(initialKernel, options.skipInit ?? false);

  const harness: M7Harness = {
    tmp,
    agentHome,
    workspace,
    clock,
    kernels,
    get store() {
      return built.store;
    },
    set store(value) {
      built.store = value;
    },
    get scenarios() {
      return built.scenarios;
    },
    set scenarios(value) {
      built.scenarios = value;
    },
    get kernel() {
      return kernels[kernels.length - 1]!;
    },
    get center() {
      return built.center;
    },
    restart(restartOptions = {}) {
      let kernel = harness.kernel;
      if (restartOptions.freshKernel) {
        kernel = makeKernel();
        kernels.push(kernel);
      }
      built = build(kernel, restartOptions.skipInit ?? false);
      return built.center;
    },
    dispose() {
      rmSync(tmp, { recursive: true, force: true });
    },
  };
  return harness;
}
