// ---------------------------------------------------------------------------
// M8.3 C04 — per-scenario experience policy + global stop-all (fail closed).
//
// Storage under $AGENT_HOME/m8/<workspaceId>/experience/:
//   policies/<scenarioGeneration>.json      strict ExperiencePolicySchema
//   policy-requests/<scenarioGeneration>.json   idempotency receipts for PUT
//   stop-all.json                           GlobalStopView (global stop epoch)
//   stop-all-receipts.json                  idempotency receipts for stop-all
//
// Semantics (docs/m8/03-recall.md C04):
// - Policy is keyed by workspace + scenario GENERATION: renaming a scenario
//   keeps its generation (policy preserved); a deleted/recreated scenario gets
//   a new generation and therefore starts with no policy (effective off).
// - A global stop-all has a higher epoch than every policy; a policy only takes
//   effect when its `stopEpoch` equals the current global stop epoch. After a
//   stop-all, re-enabling requires a new PUT with explicit `confirmExpansion`.
// - Restart reads the persisted stop-all file; policies written before a
//   stop-all remain stale. A corrupt/unreadable stop-all file fails CLOSED:
//   treated as stopped at epoch >= 1 with `persistedKnown=false`, and no policy
//   is effective until the state can be verified.
// - All writes are atomic (temp file + fsync + rename + fsync directory).
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  EXPERIENCE_CHANNELS,
  ExperiencePolicySchema,
  PutExperiencePolicyInputSchema,
  StopAllExperiencesInputSchema,
  type ExperienceAuthor,
  type ExperienceBody,
  type ExperienceChannel,
  type ExperienceMode,
  type ExperiencePolicy,
  type ExperiencePolicyView,
  type GlobalStopView,
  type PutExperiencePolicyInput,
  type StopAllExperiencesInput,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { canonicalJson, sha256Hex } from "./receipt.js";

export const DEFAULT_POLICY_PER_REQUEST_BUDGET = 384;
export const DEFAULT_POLICY_RETENTION_DAYS = 14;
const MAX_POLICY_RECEIPTS = 100;
const MAX_STOP_RECEIPTS = 100;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const SCENARIO_GENERATION_PATTERN = /^[A-Za-z0-9_-]{1,60}$/;

// ---------------------------------------------------------------------------
// Atomic file helpers
// ---------------------------------------------------------------------------

function fsyncDirectory(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort on platforms that disallow it.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** Atomic write: temp file in the same directory + fsync + rename + fsync dir. */
export function atomicWriteJson(file: string, value: unknown): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
    fsyncDirectory(dir);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

type ReadResult = { status: "ok"; value: unknown } | { status: "missing" } | { status: "corrupt"; error: string };

function readJsonFile(file: string): ReadResult {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "corrupt", error: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { status: "ok", value: JSON.parse(raw) as unknown };
  } catch (err) {
    return { status: "corrupt", error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PolicyCostEstimate {
  tokens: number;
  codePoints: number;
}

/** Global stop state plus whether the persisted epoch could be verified on disk. */
export interface GlobalStopState extends GlobalStopView {
  /** false when the stop file is corrupt/unreadable or an in-memory bump failed to persist (fail closed). */
  persistedKnown: boolean;
}

export interface EffectivePolicyResult {
  /** null when no policy was ever written for this scenario generation. */
  policy: ExperiencePolicy | null;
  effectiveMode: "off" | "shadow" | "enabled";
  /** null when effectiveMode reflects policy.mode; otherwise policy_off | policy_stale | stop_state_unverified. */
  effectiveReason: string | null;
  globalStopEpoch: number;
}

export interface PutPolicyArgs {
  workspaceId: string;
  scenarioId: string;
  scenarioGeneration: string;
  input: PutExperiencePolicyInput;
  actor?: ExperienceAuthor;
}

export interface PutPolicyResult {
  policy: ExperiencePolicy;
  view: ExperiencePolicyView;
}

export interface StopAllResult {
  stop: GlobalStopView;
  /** false when the stop file could not be written; the in-memory epoch is still bumped (fail closed). */
  persisted: boolean;
  /** Non-off policies whose stopEpoch is older than the new epoch (now stale). */
  affectedPolicyGenerations: number;
}

/** What makes a PUT a widening of the current effective grant. */
export interface PolicyExpansion {
  current: { mode: ExperienceMode; channels: ExperienceChannel[]; allowedVersionIds: string[]; validUntil: number | null };
  requested: { mode: ExperienceMode; channels: ExperienceChannel[]; allowedVersionIds: string[]; validUntil: number | null };
  reasons: Array<"mode_widened" | "channels_added" | "versions_added" | "valid_until_extended">;
}

/** Thrown (CONFLICT / confirmation_required / nextAction confirm_scope) when a PUT widens the grant without confirmExpansion. */
export class PolicyConfirmationRequiredError extends RuntimeError {
  constructor(
    readonly expansion: PolicyExpansion,
    currentRevision: number,
  ) {
    super("CONFLICT", "扩大经验策略授权范围需要显式确认", {
      reasonCode: "confirmation_required",
      nextAction: "confirm_scope",
      currentRevision,
    });
    this.name = "PolicyConfirmationRequiredError";
  }
}

export interface PolicyStoreOptions {
  agentHome: string;
  workspaceId: string;
  now?: () => number;
  idFactory?: () => string;
  /**
   * Cost estimator for a policy view, given the policy's allowedVersionIds
   * (the service injects the C02 renderer estimate). Default: zeros.
   */
  estimate?: (versionIds: string[]) => PolicyCostEstimate | null;
  /**
   * Optional override for the global stop-all file. Defaults to
   * $AGENT_HOME/m8/<workspaceId>/experience/stop-all.json. Pass a shared path
   * when a single stop-all must span multiple workspaces.
   */
  stopFilePath?: string;
}

type PolicyReceipt = { payloadDigest: string; scenarioId: string; result: PutPolicyResult };
type StopReceipt = { payloadDigest: string; result: StopAllResult };

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export const MODE_RANK: Record<ExperienceMode, number> = { off: 0, shadow: 1, enabled: 2 };

function normalizeChannels(channels: ExperienceChannel[]): ExperienceChannel[] {
  const unique = new Set(channels);
  return EXPERIENCE_CHANNELS.filter((channel) => unique.has(channel));
}

function normalizeVersionIds(versionIds: string[]): string[] {
  return [...new Set(versionIds)].sort();
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}

function hasElementOutside(candidate: readonly string[], baseline: readonly string[]): boolean {
  const base = new Set(baseline);
  return candidate.some((item) => !base.has(item));
}

/** Compute why (or whether) a PUT widens the current effective grant. Returns null when narrowing or equal. */
export function computePolicyExpansion(
  current: { mode: ExperienceMode; channels: readonly string[]; allowedVersionIds: readonly string[]; validUntil: number | null },
  requested: { mode: ExperienceMode; channels: readonly string[]; allowedVersionIds: readonly string[]; validUntil: number | null },
): PolicyExpansion["reasons"] | null {
  const reasons: PolicyExpansion["reasons"] = [];
  if (requested.mode === "off") return null; // turning off never widens
  if (MODE_RANK[requested.mode] > MODE_RANK[current.mode]) reasons.push("mode_widened");
  if (hasElementOutside(requested.channels, current.channels)) reasons.push("channels_added");
  if (hasElementOutside(requested.allowedVersionIds, current.allowedVersionIds)) reasons.push("versions_added");
  if (current.validUntil !== null) {
    if (requested.validUntil === null || requested.validUntil > current.validUntil) reasons.push("valid_until_extended");
  }
  return reasons.length > 0 ? reasons : null;
}

/**
 * Default cost estimate for a set of version bodies used by `estimateCost`.
 * codePoints = sum of JSON.stringify(body).length; tokens = ceil(codePoints / 2)
 * (conservative upper bound: at most one token per two code points, never less).
 * The service should inject `options.estimate` backed by the C02 renderer.
 */
export function defaultPolicyCostEstimate(versions: Array<{ body: ExperienceBody }>): PolicyCostEstimate {
  let codePoints = 0;
  for (const version of versions) codePoints += JSON.stringify(version.body).length;
  return { tokens: Math.ceil(codePoints / 2), codePoints };
}

function parseStopView(value: unknown): GlobalStopView | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.epoch !== "number" || !Number.isInteger(record.epoch) || record.epoch < 0) return null;
  if (typeof record.stoppedAt !== "number" || !Number.isInteger(record.stoppedAt)) return null;
  if (typeof record.reason !== "string" || typeof record.requestId !== "string") return null;
  return { epoch: record.epoch, stoppedAt: record.stoppedAt, reason: record.reason, requestId: record.requestId };
}

function invalid(reasonCode: string, message: string): RuntimeError {
  return new RuntimeError("INVALID_COMMAND", message, { reasonCode });
}

function conflict(reasonCode: string, message: string, currentRevision?: number): RuntimeError {
  return new RuntimeError("CONFLICT", message, {
    reasonCode,
    ...(currentRevision !== undefined ? { currentRevision } : {}),
  });
}

// ---------------------------------------------------------------------------
// PolicyStore
// ---------------------------------------------------------------------------

export class PolicyStore {
  readonly agentHome: string;
  readonly workspaceId: string;
  readonly experienceRoot: string;
  readonly policiesDir: string;
  readonly requestsDir: string;
  readonly stopFile: string;
  readonly stopReceiptsFile: string;
  readonly now: () => number;
  readonly idFactory: () => string;
  private readonly estimate: (versionIds: string[]) => PolicyCostEstimate | null;
  /** Highest stop epoch observed in memory; never rolled back even if the disk write failed. */
  private stopMemory: GlobalStopState | null = null;
  private stopReceipts: Record<string, StopReceipt> | null = null;
  private readonly policyReceipts = new Map<string, Record<string, PolicyReceipt>>();

  constructor(options: PolicyStoreOptions) {
    if (!SAFE_SEGMENT.test(options.workspaceId)) throw invalid("invalid_workspace_id", "工作区标识不合法");
    this.agentHome = path.resolve(options.agentHome);
    this.workspaceId = options.workspaceId;
    this.experienceRoot = path.join(this.agentHome, "m8", this.workspaceId, "experience");
    this.policiesDir = path.join(this.experienceRoot, "policies");
    this.requestsDir = path.join(this.experienceRoot, "policy-requests");
    this.stopFile = options.stopFilePath
      ? path.resolve(options.stopFilePath)
      : path.join(this.experienceRoot, "stop-all.json");
    this.stopReceiptsFile = path.join(path.dirname(this.stopFile), "stop-all-receipts.json");
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => `pol_${crypto.randomBytes(8).toString("hex")}`);
    this.estimate = options.estimate ?? (() => null);
  }

  // ---- paths -------------------------------------------------------------

  policyFile(scenarioGeneration: string): string {
    if (!SCENARIO_GENERATION_PATTERN.test(scenarioGeneration)) {
      throw invalid("invalid_scenario_generation", "场景代次不合法");
    }
    return path.join(this.policiesDir, `${scenarioGeneration}.json`);
  }

  private requestsFile(scenarioGeneration: string): string {
    return path.join(this.requestsDir, `${scenarioGeneration}.json`);
  }

  // ---- policy reads ------------------------------------------------------

  getPolicyStatus(scenarioGeneration: string): { status: "ok" | "missing" | "corrupt"; policy: ExperiencePolicy | null } {
    const read = readJsonFile(this.policyFile(scenarioGeneration));
    if (read.status === "missing") return { status: "missing", policy: null };
    if (read.status === "corrupt") return { status: "corrupt", policy: null };
    const parsed = ExperiencePolicySchema.safeParse(read.value);
    if (!parsed.success) return { status: "corrupt", policy: null };
    const policy = parsed.data;
    // Path/workspace mismatch is treated as corrupt (fail closed: effective off).
    if (policy.workspaceId !== this.workspaceId || policy.scenarioGeneration !== scenarioGeneration) {
      return { status: "corrupt", policy: null };
    }
    return { status: "ok", policy };
  }

  /** null when never configured (or corrupt → fail closed, effective off). */
  getPolicy(scenarioGeneration: string): ExperiencePolicy | null {
    return this.getPolicyStatus(scenarioGeneration).policy;
  }

  /** All valid policies in this workspace, sorted by scenarioId then scenarioGeneration. Corrupt files are skipped. */
  listPolicies(): ExperiencePolicy[] {
    let entries: string[];
    try {
      entries = readdirSync(this.policiesDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      return [];
    }
    const policies: ExperiencePolicy[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const generation = entry.slice(0, -".json".length);
      if (!SCENARIO_GENERATION_PATTERN.test(generation)) continue;
      const policy = this.getPolicy(generation);
      if (policy) policies.push(policy);
    }
    policies.sort((a, b) => a.scenarioId.localeCompare(b.scenarioId) || a.scenarioGeneration.localeCompare(b.scenarioGeneration));
    return policies;
  }

  // ---- global stop -------------------------------------------------------

  /**
   * Current global stop state. Default epoch 0 (nothing stopped). A corrupt or
   * unreadable stop file fails CLOSED: epoch = max(1, memory epoch), persistedKnown=false.
   */
  getGlobalStop(): GlobalStopState {
    const read = readJsonFile(this.stopFile);
    let disk: GlobalStopState;
    if (read.status === "missing") {
      disk = { epoch: 0, stoppedAt: 0, reason: "", requestId: "", persistedKnown: true };
    } else if (read.status === "corrupt") {
      disk = { epoch: 1, stoppedAt: 0, reason: "stop_state_unreadable", requestId: "", persistedKnown: false };
    } else {
      const parsed = parseStopView(read.value);
      disk = parsed
        ? { ...parsed, persistedKnown: true }
        : { epoch: 1, stoppedAt: 0, reason: "stop_state_unreadable", requestId: "", persistedKnown: false };
    }
    const memory = this.stopMemory;
    if (memory && memory.epoch > disk.epoch) {
      // An in-memory bump that did not reach disk: keep the higher epoch, never roll back, not verified.
      return { ...memory, persistedKnown: false };
    }
    return disk;
  }

  // ---- effective mode ----------------------------------------------------

  private effectiveOf(policy: ExperiencePolicy, now: number, stop: GlobalStopState): EffectivePolicyResult {
    const base = { policy, globalStopEpoch: stop.epoch };
    if (policy.mode === "off") return { ...base, effectiveMode: "off", effectiveReason: "policy_off" };
    if (policy.stopEpoch !== stop.epoch) return { ...base, effectiveMode: "off", effectiveReason: "policy_stale" };
    // Policy was written against the current epoch, but that epoch cannot be verified on disk → stay closed.
    if (!stop.persistedKnown) return { ...base, effectiveMode: "off", effectiveReason: "stop_state_unverified" };
    if (policy.validUntil !== null && now >= policy.validUntil) return { ...base, effectiveMode: "off", effectiveReason: "policy_stale" };
    return { ...base, effectiveMode: policy.mode, effectiveReason: null };
  }

  /**
   * Effective mode at `now`. Precedence: no policy / mode off → policy_off;
   * stop-all epoch mismatch (policy_stale); unverifiable stop state
   * (stop_state_unverified); expired validUntil (policy_stale); otherwise
   * policy.mode.
   */
  effectivePolicy(scenarioGeneration: string, now: number): EffectivePolicyResult {
    const stop = this.getGlobalStop();
    const policy = this.getPolicy(scenarioGeneration);
    if (!policy) return { policy: null, effectiveMode: "off", effectiveReason: "policy_off", globalStopEpoch: stop.epoch };
    return this.effectiveOf(policy, now, stop);
  }

  private estimateFor(versionIds: string[]): PolicyCostEstimate {
    if (versionIds.length === 0) return { tokens: 0, codePoints: 0 };
    try {
      const est = this.estimate(versionIds);
      if (est && Number.isFinite(est.tokens) && Number.isFinite(est.codePoints)) {
        return { tokens: Math.max(0, Math.round(est.tokens)), codePoints: Math.max(0, Math.round(est.codePoints)) };
      }
    } catch {
      // Estimating is advisory; never block policy administration on it.
    }
    return { tokens: 0, codePoints: 0 };
  }

  /** ExperiencePolicyView for a given policy at `now` (effective mode, global epoch, estimated cost). */
  viewOf(policy: ExperiencePolicy, now: number = this.now()): ExperiencePolicyView {
    const stop = this.getGlobalStop();
    const eff = this.effectiveOf(policy, now, stop);
    const est = this.estimateFor(policy.allowedVersionIds);
    return {
      policy,
      effectiveMode: eff.effectiveMode,
      effectiveReason: eff.effectiveReason,
      globalStopEpoch: eff.globalStopEpoch,
      estimatedTokens: est.tokens,
      estimatedCodePoints: est.codePoints,
    };
  }

  /** View for the stored policy of this generation (null when never configured). */
  getPolicyView(scenarioGeneration: string, now: number = this.now()): ExperiencePolicyView | null {
    const policy = this.getPolicy(scenarioGeneration);
    return policy ? this.viewOf(policy, now) : null;
  }

  /** Cost estimate for version bodies (default heuristic; inject options.estimate for renderer-accurate values). */
  estimateCost(versions: Array<{ body: ExperienceBody }>): PolicyCostEstimate {
    return defaultPolicyCostEstimate(versions);
  }

  // ---- PUT policy --------------------------------------------------------

  putPolicy(args: PutPolicyArgs): PutPolicyResult {
    if (args.workspaceId !== this.workspaceId) throw invalid("workspace_mismatch", "工作区与策略存储不一致");
    if (!SAFE_SEGMENT.test(args.scenarioId)) throw invalid("invalid_scenario_id", "场景标识不合法");
    const parsedInput = PutExperiencePolicyInputSchema.safeParse(args.input);
    if (!parsedInput.success) throw invalid("invalid_input", "策略输入不合法");
    const input = parsedInput.data;
    const scenarioGeneration = args.scenarioGeneration;
    this.policyFile(scenarioGeneration); // validates generation format
    const now = this.now();

    const payloadDigest = sha256Hex(
      canonicalJson({
        workspaceId: this.workspaceId,
        scenarioId: args.scenarioId,
        scenarioGeneration,
        actor: args.actor ?? null,
        input: {
          expectedRevision: input.expectedRevision,
          mode: input.mode,
          channels: input.channels,
          allowedVersionIds: input.allowedVersionIds,
          perRequestBudget: input.perRequestBudget ?? null,
          validUntil: input.validUntil,
          retentionDays: input.retentionDays ?? null,
          grantRef: input.grantRef ?? null,
          confirmExpansion: input.confirmExpansion ?? null,
        },
      }),
    );
    const receipts = this.loadPolicyReceipts(scenarioGeneration);
    const prior = receipts[input.requestId];
    if (prior) {
      if (prior.payloadDigest === payloadDigest) return prior.result;
      throw conflict("request_id_conflict", "相同请求号对应不同策略内容");
    }

    const existing = this.getPolicy(scenarioGeneration);
    const currentRevision = existing?.revision ?? 0;
    if (input.expectedRevision !== currentRevision) {
      throw conflict("revision_conflict", "策略修订号已变化，请刷新后重试", currentRevision);
    }

    const channels = normalizeChannels(input.channels);
    const allowedVersionIds = normalizeVersionIds(input.allowedVersionIds);
    const grantRef = input.grantRef !== undefined ? input.grantRef : (existing?.grantRef ?? null);
    if (input.mode !== "off") {
      if (channels.length === 0) throw invalid("channels_required", "启用或观察模式至少需要一个渠道");
      if (allowedVersionIds.length === 0) throw invalid("versions_required", "启用或观察模式至少需要一个白名单版本");
      if (input.validUntil !== null && input.validUntil <= now) throw invalid("valid_until_past", "有效期必须晚于当前时间或为空");
      if (grantRef === null || grantRef.trim() === "") throw invalid("grant_required", "启用或观察模式需要授权引用 grantRef");
    }

    // Widening check against the CURRENT EFFECTIVE grant (stop-all / expiry → empty grant).
    const stop = this.getGlobalStop();
    const eff = existing ? this.effectiveOf(existing, now, stop) : null;
    const currentGrant =
      eff && eff.policy && eff.effectiveMode !== "off"
        ? {
            mode: eff.effectiveMode,
            channels: normalizeChannels(eff.policy.channels),
            allowedVersionIds: normalizeVersionIds(eff.policy.allowedVersionIds),
            validUntil: eff.policy.validUntil,
          }
        : { mode: "off" as const, channels: [] as ExperienceChannel[], allowedVersionIds: [] as string[], validUntil: null as number | null };
    const requested = { mode: input.mode, channels, allowedVersionIds, validUntil: input.validUntil };
    const expansionReasons = computePolicyExpansion(currentGrant, requested);
    if (expansionReasons) {
      const expansion: PolicyExpansion = { current: currentGrant, requested, reasons: expansionReasons };
      if (input.confirmExpansion !== true) throw new PolicyConfirmationRequiredError(expansion, currentRevision);
    }

    const perRequestBudget = input.perRequestBudget ?? existing?.perRequestBudget ?? DEFAULT_POLICY_PER_REQUEST_BUDGET;
    const retentionDays = input.retentionDays ?? existing?.retentionDays ?? DEFAULT_POLICY_RETENTION_DAYS;
    const grantChanged =
      !existing ||
      existing.mode !== input.mode ||
      !sameStringSet(existing.channels, channels) ||
      !sameStringSet(existing.allowedVersionIds, allowedVersionIds) ||
      existing.validUntil !== input.validUntil;
    const revision = existing ? existing.revision + 1 : 1;
    const generation = existing ? (grantChanged ? existing.generation + 1 : existing.generation) : 1;

    const candidate: ExperiencePolicy = {
      workspaceId: this.workspaceId,
      scenarioId: args.scenarioId,
      scenarioGeneration,
      revision,
      generation,
      mode: input.mode,
      channels,
      allowedVersionIds,
      perRequestBudget,
      stopEpoch: stop.epoch,
      validUntil: input.validUntil,
      retentionDays,
      grantRef,
      updatedAt: now,
    };
    const parsedPolicy = ExperiencePolicySchema.safeParse(candidate);
    if (!parsedPolicy.success) throw invalid("invalid_policy", "生成的策略不合法");
    const policy = parsedPolicy.data;

    try {
      atomicWriteJson(this.policyFile(scenarioGeneration), policy);
    } catch {
      throw new RuntimeError("UNAVAILABLE", "策略持久化失败", { reasonCode: "policy_write_failed", retryable: true });
    }

    const result: PutPolicyResult = { policy, view: this.viewOf(policy, now) };
    receipts[input.requestId] = { payloadDigest, scenarioId: args.scenarioId, result };
    this.persistPolicyReceipts(scenarioGeneration, receipts);
    return result;
  }

  private loadPolicyReceipts(scenarioGeneration: string): Record<string, PolicyReceipt> {
    const cached = this.policyReceipts.get(scenarioGeneration);
    if (cached) return cached;
    const receipts: Record<string, PolicyReceipt> = {};
    const read = readJsonFile(this.requestsFile(scenarioGeneration));
    if (read.status === "ok" && read.value && typeof read.value === "object" && !Array.isArray(read.value)) {
      const raw = (read.value as { receipts?: unknown }).receipts;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [requestId, entry] of Object.entries(raw as Record<string, unknown>)) {
          if (!entry || typeof entry !== "object") continue;
          const record = entry as Partial<PolicyReceipt>;
          if (typeof record.payloadDigest !== "string" || typeof record.scenarioId !== "string") continue;
          const result = record.result as PutPolicyResult | undefined;
          if (!result || typeof result !== "object") continue;
          const parsed = ExperiencePolicySchema.safeParse(result.policy);
          if (!parsed.success) continue;
          receipts[requestId] = { payloadDigest: record.payloadDigest, scenarioId: record.scenarioId, result: { policy: parsed.data, view: result.view } };
        }
      }
    }
    this.policyReceipts.set(scenarioGeneration, receipts);
    return receipts;
  }

  private persistPolicyReceipts(scenarioGeneration: string, receipts: Record<string, PolicyReceipt>): void {
    const keys = Object.keys(receipts);
    if (keys.length > MAX_POLICY_RECEIPTS) {
      for (const key of keys.slice(0, keys.length - MAX_POLICY_RECEIPTS)) delete receipts[key];
    }
    try {
      atomicWriteJson(this.requestsFile(scenarioGeneration), { schemaVersion: 1, receipts });
    } catch {
      // The policy itself is already durable; idempotency receipts stay in memory for this process.
    }
  }

  // ---- global stop-all ---------------------------------------------------

  private loadStopReceipts(): Record<string, StopReceipt> {
    if (this.stopReceipts) return this.stopReceipts;
    const receipts: Record<string, StopReceipt> = {};
    const read = readJsonFile(this.stopReceiptsFile);
    if (read.status === "ok" && read.value && typeof read.value === "object" && !Array.isArray(read.value)) {
      const raw = (read.value as { receipts?: unknown }).receipts;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [requestId, entry] of Object.entries(raw as Record<string, unknown>)) {
          if (!entry || typeof entry !== "object") continue;
          const record = entry as Partial<StopReceipt>;
          if (typeof record.payloadDigest !== "string") continue;
          const result = record.result as StopAllResult | undefined;
          if (!result || typeof result !== "object" || !result.stop) continue;
          const stop = parseStopView(result.stop);
          if (!stop) continue;
          receipts[requestId] = {
            payloadDigest: record.payloadDigest,
            result: { stop, persisted: result.persisted === true, affectedPolicyGenerations: Number(result.affectedPolicyGenerations) || 0 },
          };
        }
      }
    }
    this.stopReceipts = receipts;
    return receipts;
  }

  /**
   * High-priority global stop. Bumps the global epoch, persists atomically, and
   * makes every existing policy stale. Idempotent by requestId (same requestId +
   * same reason → same original result; different reason → CONFLICT).
   * On disk failure the in-memory epoch stays bumped (fail closed) and
   * persisted=false is returned. Never rolls back the in-memory stop.
   */
  stopAll(input: StopAllExperiencesInput): StopAllResult {
    const parsed = StopAllExperiencesInputSchema.safeParse(input);
    if (!parsed.success) throw invalid("invalid_input", "急停输入不合法");
    const request = parsed.data;
    const now = this.now();
    const receipts = this.loadStopReceipts();
    const payloadDigest = sha256Hex(canonicalJson({ reason: request.reason }));
    const prior = receipts[request.requestId];
    if (prior) {
      if (prior.payloadDigest === payloadDigest) return prior.result;
      throw conflict("request_id_conflict", "相同请求号对应不同急停原因");
    }

    const current = this.getGlobalStop();
    const epoch = Math.max(current.epoch, 0) + 1;
    const stop: GlobalStopView = { epoch, stoppedAt: now, reason: request.reason, requestId: request.requestId };
    const affectedPolicyGenerations = this.listPolicies().filter((policy) => policy.mode !== "off" && policy.stopEpoch < epoch).length;

    // Fail closed: bump the in-memory epoch BEFORE attempting disk persistence.
    this.stopMemory = { ...stop, persistedKnown: false };
    let persisted = false;
    try {
      atomicWriteJson(this.stopFile, stop);
      persisted = true;
      this.stopMemory = { ...stop, persistedKnown: true };
    } catch {
      persisted = false;
      this.stopMemory = { ...stop, persistedKnown: false };
    }
    const result: StopAllResult = { stop, persisted, affectedPolicyGenerations };
    receipts[request.requestId] = { payloadDigest, result };
    const keys = Object.keys(receipts);
    if (keys.length > MAX_STOP_RECEIPTS) {
      for (const key of keys.slice(0, keys.length - MAX_STOP_RECEIPTS)) delete receipts[key];
    }
    try {
      atomicWriteJson(this.stopReceiptsFile, { schemaVersion: 1, receipts });
    } catch {
      // In-memory idempotency for this process; the stop epoch itself lives in stop-all.json.
    }
    return result;
  }
}
