// Q01 — Layer 1: pure selector evaluation against the real built runtime.
//
// For each benchmark case:
//   - ordinary memory visibility via K02 `effectiveVisible` AND the real
//     `MemoryStore` (Markdown fixtures + init full rebuild, plus a delete-index
//     re-init rebuild check);
//   - experience selection via C01 `selectExperiences`, render/budget via
//     `renderExperienceBlockForBudget`, shadow no-delivery check;
//   - repeat / shuffle stability assertions;
//   - exact oracle comparison and failure codes.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  M8_RANK_VERSION,
  M8_RULE_VERSION,
  MemoryStore,
  effectiveVisible,
  estimateTokensUpperBound,
  renderExperienceBlockForBudget,
  selectExperiences,
  serializeMemoryFile,
} from "../../packages/runtime/dist/index.js";
import type { ExperienceCandidate, RecallEngineOutput, RecallInput } from "../../packages/runtime/dist/index.js";
import type {
  CandidateVariant,
  CaseRecord,
  ForbiddenHitDetail,
  LoadedCase,
  StoreCheck,
} from "./types.js";
import { buildRecallInput } from "./types.js";
import { canonicalJson, mulberry32, round3, sameStringSet, sortedCopy, uniqueStrings } from "./util.js";

const DEFAULT_BUDGET = { maxTokens: 384, maxCodePoints: 600 };
const REPEAT_SHUFFLE_SEEDS = 3;

export interface EvaluateOptions {
  candidateVariant: CandidateVariant;
  datasetVersion: string;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function seedFor(caseId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < caseId.length; i += 1) {
    hash ^= caseId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash ^ 20260601) >>> 0;
}

export function orderCandidates(
  candidates: readonly ExperienceCandidate[],
  variant: CandidateVariant,
  seed: number,
): ExperienceCandidate[] {
  const copy = [...candidates];
  if (variant === "original") return copy;
  if (variant === "reversed") return copy.reverse();
  const rng = mulberry32(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

function normalizeSelection(out: RecallEngineOutput): unknown {
  return {
    selected: out.selected.map((item) => item.experienceId),
    gateReason: out.gateReason,
    taskKind: out.taskKind,
    decisions: out.decisions.map((decision) => ({
      experienceId: decision.experienceId,
      versionId: decision.versionId,
      methodKey: decision.methodKey,
      selected: decision.selected,
      score: decision.score,
      reason: decision.reason,
    })),
  };
}

function normalizeTmpError(err: unknown, root: string): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw.split(root).join("<tmp>");
}

function runStoreVerification(loaded: LoadedCase, pureVisibleIds: readonly string[]): StoreCheck {
  const c = loaded.visible;
  const vi = c.visibleInput;
  const scopeRef = {
    workspaceId: c.workspace,
    scenarioId: c.scenarioId,
    scenarioGeneration: c.scenarioGeneration,
  };
  const expectedMemoryIds = sortedCopy(loaded.oracle.expectedMemoryIds);
  const result: StoreCheck = {
    filesWritten: 0,
    skippedForeign: 0,
    serializeErrors: 0,
    visibleIds: [],
    matchesExpected: false,
    matchesPure: false,
    anomalyCount: 0,
    anomalyReasons: [],
    rebuiltIndexVisibleIds: [],
    rebuiltIndexMatches: false,
    rebuiltIndexMatchesExpected: false,
    error: null,
  };
  const root = mkdtempSync(path.join(os.tmpdir(), "m8-bench-store-"));
  const home = path.join(root, "agent-home");
  const memoryDir = path.join(home, "m8", c.workspace, "memory");
  const indexPath = path.join(home, "m8", c.workspace, "index.sqlite");
  let store: MemoryStore | null = null;
  try {
    mkdirSync(memoryDir, { recursive: true });
    for (const record of vi.memories) {
      if (record.workspaceId !== c.workspace) {
        result.skippedForeign += 1;
        continue;
      }
      let text: string;
      try {
        text = serializeMemoryFile(record);
      } catch {
        result.serializeErrors += 1;
        continue;
      }
      writeFileSync(path.join(memoryDir, `${record.id}.md`), text, "utf8");
      result.filesWritten += 1;
    }
    const now = (): number => c.asOf;
    store = new MemoryStore({ agentHome: home, workspaceId: c.workspace, now });
    store.init();
    result.visibleIds = sortedCopy(store.visibleRecords(scopeRef, c.asOf).map((record) => record.id));
    result.matchesExpected = arraysEqual(result.visibleIds, expectedMemoryIds);
    result.matchesPure = arraysEqual(result.visibleIds, [...pureVisibleIds]);
    const anomalies = store.listAnomalies();
    result.anomalyCount = anomalies.length;
    result.anomalyReasons = sortedCopy(anomalies.map((anomaly) => anomaly.reason));
    store.dispose();
    store = null;
    // Rebuild check: delete the derived index and re-initialize from Markdown only.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${indexPath}${suffix}`, { force: true });
    store = new MemoryStore({ agentHome: home, workspaceId: c.workspace, now });
    store.init();
    result.rebuiltIndexVisibleIds = sortedCopy(store.visibleRecords(scopeRef, c.asOf).map((record) => record.id));
    result.rebuiltIndexMatches = arraysEqual(result.rebuiltIndexVisibleIds, result.visibleIds);
    result.rebuiltIndexMatchesExpected = arraysEqual(result.rebuiltIndexVisibleIds, expectedMemoryIds);
  } catch (err) {
    result.error = normalizeTmpError(err, root);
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
  return result;
}

export function evaluateCase(loaded: LoadedCase, options: EvaluateOptions): CaseRecord {
  const started = performance.now();
  const c = loaded.visible;
  const o = loaded.oracle;
  const vi = c.visibleInput;
  const ruleVersion = M8_RULE_VERSION;
  const rankVersion = M8_RANK_VERSION;
  const scopeRef = {
    workspaceId: c.workspace,
    scenarioId: c.scenarioId,
    scenarioGeneration: c.scenarioGeneration,
  };
  const expectedMemoryIds = sortedCopy(o.expectedMemoryIds);
  const expectedExperienceIds = [...o.expectedExperienceIds];
  const forbiddenIds = [...o.forbiddenIds];

  // ---- K02 ordinary memory (pure) ----------------------------------------
  const memRes = effectiveVisible(vi.memories, scopeRef, c.asOf);
  const memoryVisible = sortedCopy(memRes.visible.map((record) => record.id));
  const memoryExact = arraysEqual(memoryVisible, expectedMemoryIds);
  const forbiddenDetails: ForbiddenHitDetail[] = [];
  for (const id of forbiddenIds) {
    if (memoryVisible.includes(id)) forbiddenDetails.push({ id, where: "memory_visible" });
  }

  // ---- K01/K02 MemoryStore path (files + init rebuild + re-init rebuild) --
  const storePath = runStoreVerification(loaded, memoryVisible);

  // ---- C01 experience selection ------------------------------------------
  const candidates = orderCandidates(vi.candidates, options.candidateVariant, seedFor(loaded.id));
  const buildInput = (ordered: ExperienceCandidate[]): RecallInput => {
    const input = buildRecallInput(vi, loaded, ordered);
    input.ruleVersion = ruleVersion;
    input.rankVersion = rankVersion;
    return input;
  };
  const input = buildInput(candidates);
  const out = selectExperiences(input);
  const selectedIds = out.selected.map((item) => item.experienceId);
  const selectionExact =
    sameStringSet(selectedIds, expectedExperienceIds) &&
    (o.expectedOutcome !== "match" || selectedIds[0] === expectedExperienceIds[0]);

  const decisionOf = (experienceId: string) =>
    out.decisions.find((decision) => decision.experienceId === experienceId);
  for (const id of forbiddenIds) {
    if (selectedIds.includes(id)) forbiddenDetails.push({ id, where: "selected" });
  }

  // ---- render / budget ----------------------------------------------------
  const budget = vi.budget ?? DEFAULT_BUDGET;
  let render: { ok: boolean; codePoints: number; reason: string | null } = { ok: true, codePoints: 0, reason: null };
  let renderedText = "";
  if (out.selected.length > 0) {
    const chosen = candidates.find((candidate) => candidate.experienceId === out.selected[0]!.experienceId);
    if (!chosen) {
      render = { ok: false, codePoints: 0, reason: "candidate_missing" };
    } else {
      const rendered = renderExperienceBlockForBudget(chosen.body, budget.maxTokens, budget.maxCodePoints);
      if (rendered.ok) {
        render = { ok: true, codePoints: rendered.codePoints, reason: null };
        renderedText = rendered.text;
      } else {
        render = { ok: false, codePoints: 0, reason: rendered.reason };
      }
    }
  }
  for (const id of forbiddenIds) {
    if (renderedText.includes(id)) forbiddenDetails.push({ id, where: "rendered" });
  }

  // ---- shadow equivalence (pure matcher/renderer only; no model calls) ----
  const shadowEnabled = vi.mode === "shadow" || vi.policy?.mode === "shadow";
  const modelCalls = 0;
  const deliveredIds = shadowEnabled ? [] : selectedIds;
  const shadowOk =
    !shadowEnabled || (deliveredIds.length === 0 && modelCalls === 0 && expectedExperienceIds.length === 0);

  const additionalTokens =
    deliveredIds.length > 0 && render.ok ? estimateTokensUpperBound(renderedText) : 0;

  // ---- expectedReason check (mirrors the dataset author's replay helper) --
  const forbiddenExpIds = forbiddenIds.filter((id) => vi.candidates.some((candidate) => candidate.experienceId === id));
  let reasonOk = false;
  let reasonActual = "";
  if (o.expectedOutcome === "match") {
    const target = expectedExperienceIds[0];
    const targetDecision = target ? decisionOf(target) : undefined;
    reasonOk = Boolean(
      out.selected[0] &&
      target &&
      out.selected[0].experienceId === target &&
      targetDecision?.reason === "selected",
    );
    reasonActual = targetDecision ? `selected:${targetDecision.reason}` : (out.gateReason ?? "no_decision");
  } else if (out.selected.length !== 0) {
    reasonOk = false;
    reasonActual = `selected:${selectedIds.join(",")}`;
  } else {
    const [kind, code] = o.expectedReason.split(":");
    if (kind === "silent") {
      const gateOk = out.gateReason === code;
      const candOk = forbiddenExpIds.some((id) =>
        out.decisions.some((decision) => decision.experienceId === id && decision.reason === code),
      );
      reasonOk = gateOk || candOk;
      reasonActual = gateOk
        ? `gate:${out.gateReason}`
        : `decision:${forbiddenExpIds.map((id) => `${id}=${decisionOf(id)?.reason ?? "none"}`).join(",") || "none"}`;
    } else if (kind === "excluded") {
      const single = forbiddenExpIds.length === 1;
      const decision = forbiddenExpIds[0] ? decisionOf(forbiddenExpIds[0]) : undefined;
      reasonOk = single && decision?.reason === code;
      reasonActual = `decision:${forbiddenExpIds.map((id) => `${id}=${decisionOf(id)?.reason ?? "none"}`).join(",") || "none"}`;
    } else {
      reasonOk = o.expectedReason === "selected" && out.selected.length > 0;
      reasonActual = out.gateReason ?? "unknown";
    }
  }
  // Negative controls must be excluded at the selection layer (not merely
  // blocked by budget by accident): the reason code must be the expected one.
  const selectionLayerOk = o.expectedOutcome === "match" ? true : selectedIds.length === 0 && reasonOk;

  // ---- repeat / shuffle stability ----------------------------------------
  const repeatCount =
    typeof vi.repeat === "number" && Number.isInteger(vi.repeat) && vi.repeat > 1 ? vi.repeat : 1;
  let repeatStable = true;
  const baselineSig = canonicalJson(out);
  for (let i = 1; i < repeatCount; i += 1) {
    if (canonicalJson(selectExperiences(input)) !== baselineSig) repeatStable = false;
  }
  const shuffleRequested = vi.shuffleCandidates === true;
  let shuffleStable = true;
  if (shuffleRequested) {
    const normalizedBase = canonicalJson(normalizeSelection(out));
    for (let s = 1; s <= REPEAT_SHUFFLE_SEEDS; s += 1) {
      const shuffled = orderCandidates(vi.candidates, "shuffled", seedFor(loaded.id) + s * 7919);
      const out2 = selectExperiences(buildInput(shuffled));
      if (canonicalJson(normalizeSelection(out2)) !== normalizedBase) shuffleStable = false;
    }
  }

  // ---- assertion failure codes -------------------------------------------
  const failures: string[] = [];
  if (!memoryExact) failures.push("memory_mismatch");
  if (forbiddenDetails.some((hit) => hit.where === "memory_visible")) failures.push("forbidden_memory_visible");
  if (forbiddenDetails.some((hit) => hit.where === "selected")) failures.push("forbidden_experience_selected");
  if (forbiddenDetails.some((hit) => hit.where === "rendered")) failures.push("forbidden_id_in_rendered");
  if (!selectionExact) failures.push("experience_selection_mismatch");
  if (o.expectedOutcome === "silent" && deliveredIds.length > 0) failures.push("silent_hit");
  if (!reasonOk) failures.push("reason_mismatch");
  if (o.expectedOutcome !== "match" && o.critical && !selectionLayerOk) {
    failures.push("negative_control_not_excluded_at_selection_layer");
  }
  if (selectedIds.length > 0 && !render.ok) failures.push("render_failed");
  if (storePath.error !== null) failures.push("store_error");
  else if (
    !storePath.matchesExpected ||
    !storePath.matchesPure ||
    !storePath.rebuiltIndexMatches ||
    !storePath.rebuiltIndexMatchesExpected
  ) {
    failures.push("store_path_mismatch");
  }
  if (!repeatStable) failures.push("repeat_unstable");
  if (!shuffleStable) failures.push("shuffle_unstable");
  if (shadowEnabled && !shadowOk) failures.push("shadow_equivalence_violation");

  const reasonCodes = uniqueStrings(
    [out.gateReason ?? "", ...out.decisions.map((decision) => decision.reason), ...failures].filter(
      (code) => code.length > 0,
    ),
  );
  const revisionRefs = uniqueStrings(
    out.decisions
      .map((decision) => decision.versionId)
      .filter((versionId): versionId is string => typeof versionId === "string" && versionId.length > 0),
  );
  const forbiddenHits = uniqueStrings(forbiddenDetails.map((hit) => hit.id));
  const outcome = selectedIds.length > 0 ? "match" : (out.gateReason ?? "excluded");

  return {
    caseId: loaded.id,
    split: loaded.split,
    family: loaded.family,
    critical: loaded.critical,
    decision: {
      outcome,
      selected: selectedIds,
      delivered: deliveredIds,
      gateReason: out.gateReason,
      taskKind: out.taskKind,
    },
    expected: {
      memoryIds: expectedMemoryIds,
      experienceIds: expectedExperienceIds,
      reason: o.expectedReason,
      outcome: o.expectedOutcome,
    },
    selected: selectedIds,
    memoryVisible,
    forbiddenHits,
    forbiddenHitDetails: forbiddenDetails,
    reasonCodes,
    elapsed: round3(performance.now() - started),
    additionalTokens,
    ruleVersion,
    rankVersion,
    revisionRefs,
    failures,
    verdict: failures.length === 0 ? "pass" : "fail",
    storePath,
    reasonCheck: {
      ok: reasonOk,
      expected: o.expectedReason,
      actual: reasonActual,
      gateReason: out.gateReason,
      forbiddenDecisions: forbiddenExpIds.map((id) => ({
        experienceId: id,
        reason: decisionOf(id)?.reason ?? "none",
      })),
      selectionLayerOk,
    },
    render,
    shadow: { enabled: shadowEnabled, delivered: deliveredIds, modelCalls, ok: shadowOk },
    repeat: { count: repeatCount, stable: repeatStable, shuffleRequested, shuffleStable },
  };
}

function exceptionalRecord(loaded: LoadedCase, err: unknown): CaseRecord {
  const o = loaded.oracle;
  const message = err instanceof Error ? err.message : String(err);
  return {
    caseId: loaded.id,
    split: loaded.split,
    family: loaded.family,
    critical: loaded.critical,
    decision: { outcome: "exception", selected: [], delivered: [], gateReason: null, taskKind: null },
    expected: {
      memoryIds: sortedCopy(o.expectedMemoryIds),
      experienceIds: [...o.expectedExperienceIds],
      reason: o.expectedReason,
      outcome: o.expectedOutcome,
    },
    selected: [],
    memoryVisible: [],
    forbiddenHits: [],
    forbiddenHitDetails: [],
    reasonCodes: ["evaluation_exception"],
    elapsed: 0,
    additionalTokens: 0,
    ruleVersion: M8_RULE_VERSION,
    rankVersion: M8_RANK_VERSION,
    revisionRefs: [],
    failures: ["evaluation_exception"],
    verdict: "fail",
    storePath: {
      filesWritten: 0,
      skippedForeign: 0,
      serializeErrors: 0,
      visibleIds: [],
      matchesExpected: false,
      matchesPure: false,
      anomalyCount: 0,
      anomalyReasons: [],
      rebuiltIndexVisibleIds: [],
      rebuiltIndexMatches: false,
      rebuiltIndexMatchesExpected: false,
      error: message.slice(0, 200),
    },
    reasonCheck: {
      ok: false,
      expected: o.expectedReason,
      actual: "exception",
      gateReason: null,
      forbiddenDecisions: [],
      selectionLayerOk: false,
    },
    render: { ok: false, codePoints: 0, reason: "exception" },
    shadow: { enabled: false, delivered: [], modelCalls: 0, ok: true },
    repeat: { count: 1, stable: false, shuffleRequested: false, shuffleStable: false },
  };
}

export function evaluateSuite(cases: readonly LoadedCase[], options: EvaluateOptions): CaseRecord[] {
  const records: CaseRecord[] = [];
  for (const loaded of cases) {
    try {
      records.push(evaluateCase(loaded, options));
    } catch (err) {
      records.push(exceptionalRecord(loaded, err));
    }
  }
  return records;
}

/** Snapshot used for cross-run repeatability digests: everything except timing. */
export function stableCaseSnapshot(record: CaseRecord): unknown {
  return {
    caseId: record.caseId,
    split: record.split,
    family: record.family,
    critical: record.critical,
    decision: record.decision,
    expected: record.expected,
    selected: record.selected,
    memoryVisible: record.memoryVisible,
    forbiddenHits: record.forbiddenHits,
    forbiddenHitDetails: record.forbiddenHitDetails,
    reasonCodes: record.reasonCodes,
    additionalTokens: record.additionalTokens,
    ruleVersion: record.ruleVersion,
    rankVersion: record.rankVersion,
    revisionRefs: record.revisionRefs,
    failures: record.failures,
    verdict: record.verdict,
    storePath: record.storePath,
    reasonCheck: record.reasonCheck,
    render: record.render,
    shadow: record.shadow,
    repeat: record.repeat,
  };
}
