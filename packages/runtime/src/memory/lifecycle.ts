// ---------------------------------------------------------------------------
// M8.1 K02 — pure visibility & single-value semantics.
//
// No I/O, no clocks: every function receives `asOf`. All five model-facing
// entry points (admin effective view, auto injection/recall, coreMemories,
// tool search, readVisible) and the benchmark runner share these rules.
//
// Decision order (docs/m8/01-memory.md K02):
//   1. Ownership / scope first: default session = workspace records only;
//      scenario S = workspace + records whose scenarioId AND scenarioGeneration
//      both equal S's. Other workspaces/scenarios never match.
//   2. Drop paused / disputed / superseded / expired / invalid / deleted.
//      A keyed record whose `supersedes` chain is inconsistent is invalid.
//   3. Managed single-value keys (`factKey`) resolve per (workspace, scope,
//      factKey). A scenario keyed record overrides the global key; when the
//      scenario key is blocked (disputed/paused/expired/invalid) the global
//      value stays hidden for that scenario ("仍覆盖全局，当前不提供值").
//      Two active records sharing a key without a supersede chain dispute the
//      whole key (never pick by newest timestamp). Unkeyed records never infer
//      override relations.
//   4. Current-turn explicit constraints (`override.disabledFactKeys`) hide
//      those keys for the call only.
//   5. Lexical ranking happens inside the effective set only.
//
// Effective-state precedence for one record: invalid > superseded > expired >
// paused > disputed > active.
// ---------------------------------------------------------------------------

import type {
  MemoryBlockReason,
  MemoryEffectiveState,
  MemoryRecord,
  MemoryScopeKind,
} from "@reprise-lab/protocol";

/** Already-resolved scope handed to the store's runtime read paths. */
export interface MemoryScopeRef {
  workspaceId: string;
  scenarioId: string | null;
  scenarioGeneration: string | null;
}

export type MemoryScopeClass = "workspace" | "scenario" | "invalid";

export function classifyMemoryScope(scope: MemoryScopeRef): MemoryScopeClass {
  const hasScenario = scope.scenarioId !== null;
  const hasGeneration = scope.scenarioGeneration !== null;
  if (!hasScenario && !hasGeneration) return "workspace";
  if (typeof scope.scenarioId === "string" && scope.scenarioId.length > 0 && typeof scope.scenarioGeneration === "string" && scope.scenarioGeneration.length > 0) {
    return "scenario";
  }
  return "invalid";
}

export function workspaceScopeFor(workspaceId: string): MemoryScopeRef {
  return { workspaceId, scenarioId: null, scenarioGeneration: null };
}

export function scenarioScopeFor(workspaceId: string, scenarioId: string, scenarioGeneration: string): MemoryScopeRef {
  return { workspaceId, scenarioId, scenarioGeneration };
}

/** Scope a record belongs to (even when the record's scope fields are malformed). */
export function scopeRefForRecord(record: Pick<MemoryRecord, "workspaceId" | "scope" | "scenarioId" | "scenarioGeneration">): MemoryScopeRef {
  if (record.scope === "workspace") return workspaceScopeFor(record.workspaceId);
  return { workspaceId: record.workspaceId, scenarioId: record.scenarioId, scenarioGeneration: record.scenarioGeneration };
}

export interface EffectiveStateResult {
  state: MemoryEffectiveState;
  reason: string | null;
}

/**
 * Derived state of a single record: stored state plus malformed-scope,
 * unconfirmed-profile, self-supersede and expiry checks. Supersede-chain
 * consistency needs sibling records and is checked in `resolveSingleValue` /
 * `effectiveVisible` via `findSupersedeChainIssue`.
 *
 * Precedence: invalid > superseded > expired > paused > disputed > active.
 */
export function deriveEffectiveState(record: MemoryRecord, asOf: number): EffectiveStateResult {
  if (record.scope === "workspace") {
    if (record.scenarioId !== null || record.scenarioGeneration !== null) return { state: "invalid", reason: "invalid_scope" };
  } else if (record.scope === "scenario") {
    if (record.scenarioId === null || record.scenarioGeneration === null) return { state: "invalid", reason: "missing_scope" };
  } else {
    return { state: "invalid", reason: "invalid_scope" };
  }
  if (record.kind === "profile" && record.confirmedAt === null) return { state: "invalid", reason: "profile_unconfirmed" };
  if (record.supersedes !== null && record.supersedes === record.id) return { state: "invalid", reason: "self_supersedes" };
  if (record.state === "superseded") return { state: "superseded", reason: "superseded" };
  if (record.expiresAt !== null && asOf >= record.expiresAt) return { state: "expired", reason: "expired" };
  if (record.state === "paused") return { state: "paused", reason: "paused" };
  if (record.state === "disputed") return { state: "disputed", reason: "disputed" };
  return { state: "active", reason: null };
}

/**
 * Validate the `supersedes` chain of one record against all known records.
 * Targets must exist in the same workspace, scope kind, scenario id and
 * generation, and fact key (null keys must match null keys); cycles are
 * rejected. A missing target is allowed (the ancestor may have been removed);
 * it never revives old values.
 *
 * Returns null when consistent, else a machine reason.
 */
export function findSupersedeChainIssue(record: MemoryRecord, byId: ReadonlyMap<string, MemoryRecord>): string | null {
  const seen = new Set<string>([record.id]);
  let current: MemoryRecord | undefined = record;
  while (current && current.supersedes !== null) {
    const targetId = current.supersedes;
    if (seen.has(targetId)) return "supersede_cycle";
    const target = byId.get(targetId);
    if (!target) break;
    if (
      target.workspaceId !== current.workspaceId ||
      target.scope !== current.scope ||
      target.scenarioId !== current.scenarioId ||
      target.scenarioGeneration !== current.scenarioGeneration ||
      target.factKey !== current.factKey
    ) {
      return "supersede_chain_inconsistent";
    }
    seen.add(targetId);
    current = target;
  }
  return null;
}

export interface MemoryKeyState {
  factKey: string;
  /**
   * - `value`: a record in this scope provides the value (`valueId`, `origin`).
   * - `inherit`: scenario scope has no override; the workspace value shows (`valueId`).
   * - `blocked`: an override/record is paused/expired/invalid (or in transition);
   *   no value is served and the global value stays hidden in a scenario scope.
   * - `disputed`: two active records share the key, or a sibling is disputed.
   * - `none`: no in-scope record for the key.
   */
  status: "value" | "inherit" | "blocked" | "disputed" | "none";
  /** Record id providing the effective value (`value` or `inherit` only). */
  valueId: string | null;
  /** Scope kind of the effective value (`workspace` | `scenario`), else null. */
  origin: MemoryScopeKind | null;
  /** Id of the active workspace value for this key, if any (used for override flags). */
  globalValueId: string | null;
  /** Record responsible for a blocked/disputed key. */
  blockerId: string | null;
  /** Scope kind of the blocking record (`workspace` | `scenario`). */
  blockerScope: MemoryScopeKind | null;
  /** Machine reason for blocked/disputed keys. */
  reason: MemoryBlockReason | null;
  /** True when a scenario-scoped record currently overrides a workspace-global value. */
  overridesGlobal: boolean;
  /** True when a scenario-scoped record blocks the inherited global value for the same key. */
  blocksGlobal: boolean;
}

interface ScopedSummary {
  status: "value" | "blocked" | "disputed" | "none";
  valueId: string | null;
  blockerId: string | null;
  reason: MemoryBlockReason | null;
}

function compareTieBreak(a: MemoryRecord, b: MemoryRecord): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function summarizeKeyRecords(records: MemoryRecord[], effOf: (record: MemoryRecord) => EffectiveStateResult): ScopedSummary {
  const active: MemoryRecord[] = [];
  const blockers: Array<{ record: MemoryRecord; eff: EffectiveStateResult }> = [];
  for (const record of records) {
    const eff = effOf(record);
    if (eff.state === "active") active.push(record);
    else if (eff.state !== "superseded") blockers.push({ record, eff });
  }
  if (blockers.length > 0) {
    const disputed = blockers.filter((entry) => entry.eff.state === "disputed").sort((a, b) => compareTieBreak(a.record, b.record));
    if (disputed.length > 0) {
      return { status: "disputed", valueId: null, blockerId: disputed[0].record.id, reason: "disputed" };
    }
    if (active.length > 1) {
      const sorted = [...active].sort(compareTieBreak);
      return { status: "disputed", valueId: null, blockerId: sorted[0].id, reason: "disputed" };
    }
    const sorted = blockers.sort((a, b) => compareTieBreak(a.record, b.record));
    const first = sorted[0];
    const reason = first.eff.state === "paused" ? "paused" : first.eff.state === "expired" ? "expired" : first.eff.state === "invalid" ? "invalid" : "disputed";
    return { status: "blocked", valueId: null, blockerId: first.record.id, reason };
  }
  if (active.length > 1) {
    const sorted = [...active].sort(compareTieBreak);
    return { status: "disputed", valueId: null, blockerId: sorted[0].id, reason: "disputed" };
  }
  if (active.length === 1) return { status: "value", valueId: active[0].id, blockerId: null, reason: null };
  return { status: "none", valueId: null, blockerId: null, reason: null };
}

function makeKeyState(factKey: string, patch: Partial<MemoryKeyState> & Pick<MemoryKeyState, "status">): MemoryKeyState {
  return {
    factKey,
    status: patch.status,
    valueId: patch.valueId ?? null,
    origin: patch.origin ?? null,
    globalValueId: patch.globalValueId ?? null,
    blockerId: patch.blockerId ?? null,
    blockerScope: patch.blockerScope ?? null,
    reason: patch.reason ?? null,
    overridesGlobal: patch.overridesGlobal ?? false,
    blocksGlobal: patch.blocksGlobal ?? false,
  };
}

/**
 * Resolve managed single-value keys for one scope (K02 §判定顺序 1–3).
 * Returns one entry per factKey that has at least one in-scope record
 * (workspace records, plus same-scenario-generation records for a scenario scope).
 */
export function resolveSingleValue(
  records: readonly MemoryRecord[],
  scope: MemoryScopeRef,
  asOf: number,
): Map<string, MemoryKeyState> {
  const out = new Map<string, MemoryKeyState>();
  const scopeClass = classifyMemoryScope(scope);
  if (scopeClass === "invalid") return out;
  const byId = new Map(records.map((record) => [record.id, record] as const));
  const effOf = (record: MemoryRecord): EffectiveStateResult => {
    const issue = findSupersedeChainIssue(record, byId);
    if (issue) return { state: "invalid", reason: issue };
    return deriveEffectiveState(record, asOf);
  };
  const isWorkspaceRecord = (record: MemoryRecord): boolean =>
    record.workspaceId === scope.workspaceId &&
    record.scope === "workspace" &&
    record.scenarioId === null &&
    record.scenarioGeneration === null;
  const isScenarioRecord = (record: MemoryRecord): boolean =>
    scopeClass === "scenario" &&
    record.workspaceId === scope.workspaceId &&
    record.scope === "scenario" &&
    record.scenarioId === scope.scenarioId &&
    record.scenarioGeneration === scope.scenarioGeneration;

  const wsByKey = new Map<string, MemoryRecord[]>();
  const scByKey = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    if (record.workspaceId !== scope.workspaceId || record.factKey === null) continue;
    if (isWorkspaceRecord(record)) {
      const list = wsByKey.get(record.factKey) ?? [];
      list.push(record);
      wsByKey.set(record.factKey, list);
    } else if (isScenarioRecord(record)) {
      const list = scByKey.get(record.factKey) ?? [];
      list.push(record);
      scByKey.set(record.factKey, list);
    }
  }

  const allKeys = new Set<string>([...wsByKey.keys(), ...scByKey.keys()]);
  for (const factKey of allKeys) {
    const wsSummary = summarizeKeyRecords(wsByKey.get(factKey) ?? [], effOf);
    const globalValueId = wsSummary.status === "value" ? wsSummary.valueId : null;
    if (scopeClass === "workspace") {
      if (wsSummary.status === "value") {
        out.set(factKey, makeKeyState(factKey, { status: "value", valueId: wsSummary.valueId, origin: "workspace", globalValueId }));
      } else if (wsSummary.status === "disputed" || wsSummary.status === "blocked") {
        out.set(
          factKey,
          makeKeyState(factKey, {
            status: wsSummary.status,
            origin: "workspace",
            globalValueId: null,
            blockerId: wsSummary.blockerId,
            blockerScope: "workspace",
            reason: wsSummary.reason,
          }),
        );
      } else {
        out.set(factKey, makeKeyState(factKey, { status: "none" }));
      }
      continue;
    }

    const scSummary = summarizeKeyRecords(scByKey.get(factKey) ?? [], effOf);
    if (scSummary.status === "value") {
      out.set(
        factKey,
        makeKeyState(factKey, {
          status: "value",
          valueId: scSummary.valueId,
          origin: "scenario",
          globalValueId,
          overridesGlobal: globalValueId !== null,
        }),
      );
    } else if (scSummary.status === "blocked" || scSummary.status === "disputed") {
      out.set(
        factKey,
        makeKeyState(factKey, {
          status: scSummary.status,
          origin: "scenario",
          globalValueId,
          blockerId: scSummary.blockerId,
          blockerScope: "scenario",
          reason: scSummary.reason,
          blocksGlobal: globalValueId !== null,
        }),
      );
    } else if (wsSummary.status === "value") {
      out.set(factKey, makeKeyState(factKey, { status: "inherit", valueId: wsSummary.valueId, origin: "workspace", globalValueId }));
    } else if (wsSummary.status === "disputed" || wsSummary.status === "blocked") {
      out.set(
        factKey,
        makeKeyState(factKey, {
          status: wsSummary.status,
          origin: "workspace",
          globalValueId: null,
          blockerId: wsSummary.blockerId,
          blockerScope: "workspace",
          reason: wsSummary.reason,
        }),
      );
    } else {
      out.set(factKey, makeKeyState(factKey, { status: "none" }));
    }
  }
  return out;
}

export interface MemoryVisibilityDecision {
  visible: boolean;
  reason: MemoryBlockReason | null;
  effectiveState: MemoryEffectiveState;
}

export type KeyStateInput = MemoryKeyState | ReadonlyMap<string, MemoryKeyState> | null | undefined;

function lookupKeyState(factKey: string, keyState: KeyStateInput): MemoryKeyState | null {
  if (!keyState) return null;
  if (typeof (keyState as ReadonlyMap<string, MemoryKeyState>).get === "function") {
    return (keyState as ReadonlyMap<string, MemoryKeyState>).get(factKey) ?? null;
  }
  const single = keyState as MemoryKeyState;
  return single.factKey === factKey ? single : null;
}

/**
 * Pure visibility decision for one record in one scope (K02 §判定顺序 1–3).
 * `keyState` is the resolution for the record's factKey (a single
 * MemoryKeyState, or the whole map from `resolveSingleValue`). A keyed record
 * with no key state fails closed (`key_blocked`).
 */
export function decideMemoryVisibility(
  record: MemoryRecord,
  scope: MemoryScopeRef,
  asOf: number,
  keyState: KeyStateInput = null,
): MemoryVisibilityDecision {
  const own = deriveEffectiveState(record, asOf);
  const scopeClass = classifyMemoryScope(scope);
  if (scopeClass === "invalid") return { visible: false, reason: "scope", effectiveState: own.state };
  if (record.workspaceId !== scope.workspaceId) return { visible: false, reason: "scope", effectiveState: own.state };
  const inScope =
    record.scope === "workspace"
      ? record.scenarioId === null && record.scenarioGeneration === null
      : scopeClass === "scenario" &&
        record.scenarioId === scope.scenarioId &&
        record.scenarioGeneration === scope.scenarioGeneration;
  if (!inScope) return { visible: false, reason: "scope", effectiveState: own.state };
  if (own.state !== "active") return { visible: false, reason: own.state, effectiveState: own.state };
  if (record.factKey === null) return { visible: true, reason: null, effectiveState: "active" };

  const state = lookupKeyState(record.factKey, keyState);
  if (!state) return { visible: false, reason: "key_blocked", effectiveState: "active" };
  switch (state.status) {
    case "value":
      if (state.valueId === record.id) return { visible: true, reason: null, effectiveState: "active" };
      if (record.scope === "workspace") return { visible: false, reason: "key_overridden", effectiveState: "active" };
      return { visible: false, reason: "disputed", effectiveState: "disputed" };
    case "inherit":
      if (record.scope === "workspace" && state.valueId === record.id) {
        return { visible: true, reason: null, effectiveState: "active" };
      }
      return { visible: false, reason: "key_blocked", effectiveState: "active" };
    case "blocked": {
      const reason: MemoryBlockReason =
        record.scope === "workspace" && state.blockerScope === "scenario" ? "key_blocked" : (state.reason ?? "key_blocked");
      return { visible: false, reason, effectiveState: "active" };
    }
    case "disputed": {
      const reason: MemoryBlockReason =
        record.scope === "workspace" && state.blockerScope === "scenario" ? "key_blocked" : "disputed";
      return { visible: false, reason, effectiveState: "disputed" };
    }
    case "none":
    default:
      return { visible: false, reason: "key_blocked", effectiveState: "active" };
  }
}

export interface MemoryVisibilityOverride {
  /** Current-turn explicit constraints: hide these keys for this call only. */
  disabledFactKeys?: string[];
}

/**
 * Ops in transition (replace intent): keys/ids temporarily unavailable.
 * `scope` names the scope the transition belongs to.
 */
export interface MemoryUnavailable {
  factKeys?: Array<{ factKey: string; blockerId: string; scope: MemoryScopeKind }>;
  ids?: Array<{ id: string; blockerId: string }>;
}

export interface MemoryVisibilityState {
  visible: boolean;
  reason: MemoryBlockReason | null;
  effectiveState: MemoryEffectiveState;
  effectiveReason: string | null;
}

export interface MemoryBlockedKey {
  factKey: string;
  reason: MemoryBlockReason;
  recordId: string;
}

export interface EffectiveVisibleResult {
  visible: MemoryRecord[];
  keys: Map<string, MemoryKeyState>;
  blocked: Array<{ id: string; reason: MemoryBlockReason }>;
  states: Map<string, MemoryVisibilityState>;
  disabledFactKeys: Set<string>;
  /** Scenario overrides that are present but blocked (global value stays hidden). */
  blockedKeys: MemoryBlockedKey[];
}

/**
 * Single filtering entry point shared by the store and tests: computes key
 * resolution for `scope`, applies current-turn overrides and in-transition
 * unavailability, and returns visible records plus per-record states and
 * blocked reasons.
 */
export function effectiveVisible(
  records: readonly MemoryRecord[],
  scope: MemoryScopeRef,
  asOf: number,
  override?: MemoryVisibilityOverride,
  unavailable?: MemoryUnavailable,
): EffectiveVisibleResult {
  const scopeClass = classifyMemoryScope(scope);
  const keys = resolveSingleValue(records, scope, asOf);
  const disabledFactKeys = new Set(override?.disabledFactKeys ?? []);

  for (const entry of unavailable?.factKeys ?? []) {
    const existing = keys.get(entry.factKey);
    const base: MemoryKeyState =
      existing ??
      makeKeyState(entry.factKey, {
        status: "blocked",
        origin: scopeClass === "scenario" ? "scenario" : null,
      });
    keys.set(entry.factKey, {
      ...base,
      status: "blocked",
      valueId: null,
      origin: entry.scope === "scenario" ? "scenario" : base.origin,
      blockerId: entry.blockerId,
      blockerScope: entry.scope,
      reason: "key_blocked",
      overridesGlobal: false,
      blocksGlobal: entry.scope === "scenario" ? true : base.blocksGlobal,
    });
  }
  const unavailableIds = new Map((unavailable?.ids ?? []).map((entry) => [entry.id, entry.blockerId] as const));
  const byId = new Map(records.map((record) => [record.id, record] as const));

  const visible: MemoryRecord[] = [];
  const blocked: Array<{ id: string; reason: MemoryBlockReason }> = [];
  const states = new Map<string, MemoryVisibilityState>();

  for (const record of records) {
    const own = deriveEffectiveState(record, asOf);
    const chainIssue = findSupersedeChainIssue(record, byId);

    if (record.workspaceId !== scope.workspaceId) {
      states.set(record.id, { visible: false, reason: "scope", effectiveState: own.state, effectiveReason: "scope" });
      blocked.push({ id: record.id, reason: "scope" });
      continue;
    }
    if (unavailableIds.has(record.id)) {
      states.set(record.id, {
        visible: false,
        reason: "key_blocked",
        effectiveState: own.state === "active" ? "active" : own.state,
        effectiveReason: "key_blocked",
      });
      blocked.push({ id: record.id, reason: "key_blocked" });
      continue;
    }
    if (chainIssue !== null) {
      states.set(record.id, { visible: false, reason: "invalid", effectiveState: "invalid", effectiveReason: chainIssue });
      blocked.push({ id: record.id, reason: "invalid" });
      continue;
    }
    if (record.factKey !== null && disabledFactKeys.has(record.factKey)) {
      states.set(record.id, {
        visible: false,
        reason: "key_blocked",
        effectiveState: own.state === "active" ? "active" : own.state,
        effectiveReason: "key_blocked",
      });
      blocked.push({ id: record.id, reason: "key_blocked" });
      continue;
    }
    const decision = decideMemoryVisibility(record, scope, asOf, keys);
    let effectiveReason: string | null = null;
    if (!decision.visible) {
      if (decision.reason === "disputed" && own.state === "active") effectiveReason = "fact_key_conflict";
      else if (decision.reason === "invalid") effectiveReason = own.reason ?? "invalid";
      else effectiveReason = decision.reason;
    }
    states.set(record.id, {
      visible: decision.visible,
      reason: decision.reason,
      effectiveState: decision.effectiveState,
      effectiveReason,
    });
    if (decision.visible) visible.push(record);
    else blocked.push({ id: record.id, reason: decision.reason ?? "invalid" });
  }

  const blockedKeys: MemoryBlockedKey[] = [];
  if (scopeClass === "scenario") {
    for (const state of keys.values()) {
      if ((state.status === "blocked" || state.status === "disputed") && state.blockerScope === "scenario") {
        blockedKeys.push({
          factKey: state.factKey,
          reason: state.reason ?? (state.status === "disputed" ? "disputed" : "key_blocked"),
          recordId: state.blockerId ?? "",
        });
      }
    }
    blockedKeys.sort((a, b) => (a.factKey < b.factKey ? -1 : a.factKey > b.factKey ? 1 : 0));
  }

  return { visible, keys, blocked, states, disabledFactKeys, blockedKeys };
}

// ---------------------------------------------------------------------------
// Lexical ranking inside the effective set (K02 §5)
// ---------------------------------------------------------------------------

const RECALL_STOPWORDS = new Set([
  "什么", "怎么", "如何", "可以", "一下", "这个", "那个", "我们", "你们", "他们", "请问", "帮我", "是否", "哪个", "哪些", "为什么",
  "the", "and", "for", "that", "this", "with", "what", "how", "you", "are", "was", "were", "to", "of", "in", "on", "at", "it", "is", "me", "my", "do", "does", "did", "please",
]);

/** NFKC + lowercase + collapsed whitespace + trim. */
export function normalizeQuery(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}

/** Independent word tokens (>=2 chars) and CJK character bigrams, stopwords removed. */
export function tokenizeForRecall(text: string): string[] {
  const normalized = normalizeQuery(text);
  const tokens = new Set<string>();
  for (const word of normalized.match(/[a-z0-9_]{2,}/g) ?? []) {
    if (!RECALL_STOPWORDS.has(word)) tokens.add(word);
  }
  for (const run of normalized.match(/[一-鿿]+/g) ?? []) {
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2);
      if (!RECALL_STOPWORDS.has(bigram)) tokens.add(bigram);
    }
  }
  return [...tokens];
}

function isScenarioOwnedFor(record: MemoryRecord, scope: MemoryScopeRef): boolean {
  return (
    record.scope === "scenario" &&
    scope.scenarioId !== null &&
    record.scenarioId === scope.scenarioId &&
    record.scenarioGeneration === scope.scenarioGeneration
  );
}

/**
 * Lexical score of one record for a normalized query: full query hit +10,
 * each independent token / CJK bigram +2, title hit +1 extra per token,
 * +3 when the base score is positive and the record is scenario-scoped for
 * the current scenario.
 */
export function scoreMemory(record: MemoryRecord, scope: MemoryScopeRef, normalizedQuery: string, tokens: readonly string[]): number {
  if (!normalizedQuery) return 0;
  const haystack = normalizeQuery(`${record.title}\n${record.content}\n${record.tags.join(" ")}`);
  const titleNorm = normalizeQuery(record.title);
  let score = 0;
  if (haystack.includes(normalizedQuery)) score += 10;
  for (const token of tokens) {
    if (!haystack.includes(token)) continue;
    score += 2;
    if (titleNorm.includes(token)) score += 1;
  }
  if (score > 0 && classifyMemoryScope(scope) === "scenario" && isScenarioOwnedFor(record, scope)) score += 3;
  return score;
}

/** Maximum records returned by `rankMemories` regardless of limit. */
export const MEMORY_RANK_MAX = 4;
export const MEMORY_RANK_TOP_POSITIVE = 3;
export const MEMORY_RANK_MAX_PROFILES = 2;

/**
 * Rank records from the effective set: top 3 positive-scoring records, then
 * up to 2 confirmed profiles (scenario-owned first), deduped by id, total
 * max 4. Ties: updatedAt desc, id asc.
 */
export function rankMemories(
  visible: readonly MemoryRecord[],
  scope: MemoryScopeRef,
  query: string,
  limit: number = MEMORY_RANK_MAX,
): MemoryRecord[] {
  const cap = Math.max(0, Math.min(limit, MEMORY_RANK_MAX));
  if (cap === 0) return [];
  const normalized = normalizeQuery(query);
  const tokens = tokenizeForRecall(query);
  const scored = normalized
    ? visible
        .map((record) => ({ record, score: scoreMemory(record, scope, normalized, tokens) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || compareTieBreak(a.record, b.record))
    : [];
  const result: MemoryRecord[] = scored.slice(0, MEMORY_RANK_TOP_POSITIVE).map((entry) => entry.record);
  const chosen = new Set(result.map((record) => record.id));
  const scenarioRank = (record: MemoryRecord): number =>
    classifyMemoryScope(scope) === "scenario" && isScenarioOwnedFor(record, scope) ? 1 : 0;
  const profiles = visible
    .filter((record) => record.kind === "profile" && record.confirmedAt !== null && !chosen.has(record.id))
    .sort((a, b) => scenarioRank(b) - scenarioRank(a) || compareTieBreak(a, b));
  let appended = 0;
  for (const profile of profiles) {
    if (appended >= MEMORY_RANK_MAX_PROFILES || result.length >= MEMORY_RANK_MAX) break;
    result.push(profile);
    chosen.add(profile.id);
    appended += 1;
  }
  return result.slice(0, cap);
}

/** Core confirmed profiles from the effective set: scenario-owned first, updatedAt desc, id asc. */
export function selectCoreMemories(
  visible: readonly MemoryRecord[],
  scope: MemoryScopeRef,
  limit: number = 2,
): MemoryRecord[] {
  const cap = Math.max(0, limit);
  if (cap === 0) return [];
  const scenarioRank = (record: MemoryRecord): number =>
    classifyMemoryScope(scope) === "scenario" && isScenarioOwnedFor(record, scope) ? 1 : 0;
  return visible
    .filter((record) => record.kind === "profile" && record.confirmedAt !== null)
    .sort((a, b) => scenarioRank(b) - scenarioRank(a) || compareTieBreak(a, b))
    .slice(0, cap);
}

/** Deterministic ordering used when listing visible records: updatedAt desc, id asc. */
export function sortRecordsDeterministic(records: readonly MemoryRecord[]): MemoryRecord[] {
  return [...records].sort(compareTieBreak);
}
