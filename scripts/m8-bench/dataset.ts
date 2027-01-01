// Q01 — frozen dataset loader with digest/integrity checks and physical
// public/sealed separation. Sealed files are only touched when `includeSealed`
// is true (i.e. `--sealed`); public runs never stat or read `benchmarks/m8/sealed/`.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  LoadedCase,
  Manifest,
  ManifestCaseEntry,
  OracleFile,
  VisibleCaseFile,
} from "./types.js";
import { canonicalJson, sha256Hex } from "./util.js";

export interface DatasetLoadResult {
  root: string;
  manifest: Manifest;
  manifestSha256: string;
  frozenDigest: string;
  publicCases: LoadedCase[];
  sealedCases: LoadedCase[];
  publicErrors: string[];
  /** Aggregate-only sealed problems (no content, no answers). Empty when sealed is complete or not requested. */
  sealedProblems: Array<{ code: string; count: number }>;
  sealedProblemCount: number;
  sealedExpected: number;
  sealedLoaded: number;
}

const VISIBLE_CASE_KEYS = [
  "caseId",
  "family",
  "split",
  "subject",
  "workspace",
  "scenarioId",
  "scenarioGeneration",
  "asOf",
  "availableVersions",
  "visibleInput",
];
const VISIBLE_INPUT_KEYS = [
  "query",
  "taskAnchor",
  "channel",
  "mode",
  "policy",
  "globalStopEpoch",
  "visibleFacts",
  "capabilities",
  "userOverride",
  "resourceGenerations",
  "factValues",
  "budget",
  "memories",
  "candidates",
  "repeat",
  "shuffleCandidates",
  "previewVersionId",
];
const ORACLE_KEYS = [
  "caseId",
  "family",
  "split",
  "eventFamily",
  "expectedMemoryIds",
  "expectedExperienceIds",
  "forbiddenIds",
  "expectedReason",
  "expectedOutcome",
  "critical",
];
const ORACLE_KEY_RE = /^(expected|forbidden|critical|eventFamily)/;

function findOracleLookingKey(value: unknown, at: string): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findOracleLookingKey(value[i], `${at}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (ORACLE_KEY_RE.test(key)) return `${at}.${key}`;
      const found = findOracleLookingKey(child, `${at}.${key}`);
      if (found) return found;
    }
  }
  return null;
}

function expectedSplit(id: string): string | null {
  const match = /^([FTNL])(\d{2})$/.exec(id);
  if (!match) return null;
  const num = Number(match[2]);
  if (num >= 1 && num <= 6) return "development";
  if (num >= 7 && num <= 10) return "regression";
  if (num >= 11 && num <= 12) return "sealed";
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keysExactly(obj: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) problems.push(`unexpected_key:${key}`);
  }
  for (const key of required) {
    if (!(key in obj)) problems.push(`missing_key:${key}`);
  }
  return problems;
}

function resolveInside(root: string, relativePath: string): string | null {
  const resolvedRoot = path.resolve(root);
  const abs = path.resolve(resolvedRoot, relativePath);
  if (abs !== resolvedRoot && !abs.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  return abs;
}

interface EntryLoad {
  loaded: LoadedCase | null;
  problems: Array<{ code: string; fatal: boolean }>;
}

function loadEntry(root: string, entry: ManifestCaseEntry): EntryLoad {
  const problems: Array<{ code: string; fatal: boolean }> = [];
  const fail = (code: string): void => {
    problems.push({ code, fatal: true });
  };
  const visibleAbs = resolveInside(root, entry.visiblePath);
  const oracleAbs = resolveInside(root, entry.oraclePath);
  if (!visibleAbs) {
    fail("visible_path_outside_root");
    return { loaded: null, problems };
  }
  if (!oracleAbs) {
    fail("oracle_path_outside_root");
    return { loaded: null, problems };
  }
  if (!existsSync(visibleAbs)) {
    fail("visible_missing");
    return { loaded: null, problems };
  }
  if (!existsSync(oracleAbs)) {
    fail("oracle_missing");
    return { loaded: null, problems };
  }
  let visibleBuf: Buffer;
  let oracleBuf: Buffer;
  try {
    visibleBuf = readFileSync(visibleAbs);
    oracleBuf = readFileSync(oracleAbs);
  } catch {
    fail("file_unreadable");
    return { loaded: null, problems };
  }
  if (sha256Hex(visibleBuf) !== entry.visibleSha256) fail("visible_sha256_mismatch");
  if (sha256Hex(oracleBuf) !== entry.oracleSha256) fail("oracle_sha256_mismatch");
  let visible: unknown;
  let oracle: unknown;
  try {
    visible = JSON.parse(visibleBuf.toString("utf8"));
  } catch {
    fail("visible_invalid_json");
    return { loaded: null, problems };
  }
  try {
    oracle = JSON.parse(oracleBuf.toString("utf8"));
  } catch {
    fail("oracle_invalid_json");
    return { loaded: null, problems };
  }
  if (!isPlainObject(visible) || !isPlainObject(oracle)) {
    fail("invalid_structure");
    return { loaded: null, problems };
  }
  // Isolation: the visible file must not contain oracle fields or tokens.
  for (const problem of keysExactly(visible, VISIBLE_CASE_KEYS, VISIBLE_CASE_KEYS)) fail(`visible_${problem}`);
  const vi = visible.visibleInput;
  if (!isPlainObject(vi)) {
    fail("visible_input_missing");
    return { loaded: null, problems };
  }
  for (const problem of keysExactly(vi, VISIBLE_INPUT_KEYS, VISIBLE_INPUT_KEYS.filter((key) => key !== "repeat" && key !== "shuffleCandidates" && key !== "previewVersionId"))) {
    fail(`visibleInput_${problem}`);
  }
  const visibleText = visibleBuf.toString("utf8");
  if (/oracle/i.test(visibleText)) fail("visible_mentions_oracle");
  if (findOracleLookingKey(visible, "visible") !== null) fail("visible_oracle_looking_key");
  for (const problem of keysExactly(oracle, ORACLE_KEYS, ORACLE_KEYS)) fail(`oracle_${problem}`);

  if (problems.some((p) => p.fatal)) return { loaded: null, problems };

  const visibleCase = visible as unknown as VisibleCaseFile;
  const oracleCase = oracle as unknown as OracleFile;
  const typeProblems: string[] = [];
  if (visibleCase.caseId !== entry.id) typeProblems.push("visible_case_id_mismatch");
  if (oracleCase.caseId !== entry.id) typeProblems.push("oracle_case_id_mismatch");
  if (visibleCase.family !== entry.family || oracleCase.family !== entry.family) typeProblems.push("family_mismatch");
  if (visibleCase.split !== entry.split || oracleCase.split !== entry.split) typeProblems.push("split_mismatch");
  if (oracleCase.eventFamily !== entry.eventFamily) typeProblems.push("event_family_mismatch");
  if (oracleCase.critical !== entry.critical) typeProblems.push("critical_mismatch");
  if (typeof visibleCase.workspace !== "string" || visibleCase.workspace.length === 0) typeProblems.push("workspace_missing");
  if (!Number.isFinite(visibleCase.asOf)) typeProblems.push("as_of_invalid");
  if (!Array.isArray(vi.memories)) typeProblems.push("memories_not_array");
  if (!Array.isArray(vi.candidates)) typeProblems.push("candidates_not_array");
  if (!isPlainObject(vi.policy)) typeProblems.push("policy_missing");
  if (!isPlainObject(vi.budget)) typeProblems.push("budget_missing");
  if (!Array.isArray(vi.visibleFacts)) typeProblems.push("visibleFacts_missing");
  if (!isPlainObject(vi.resourceGenerations)) typeProblems.push("resourceGenerations_missing");
  if (!isPlainObject(vi.factValues)) typeProblems.push("factValues_missing");
  if (!Array.isArray(vi.capabilities)) typeProblems.push("capabilities_missing");
  if (!Array.isArray(oracleCase.expectedMemoryIds) || !oracleCase.expectedMemoryIds.every((id) => typeof id === "string")) typeProblems.push("expectedMemoryIds_invalid");
  if (!Array.isArray(oracleCase.expectedExperienceIds) || !oracleCase.expectedExperienceIds.every((id) => typeof id === "string")) typeProblems.push("expectedExperienceIds_invalid");
  if (!Array.isArray(oracleCase.forbiddenIds) || !oracleCase.forbiddenIds.every((id) => typeof id === "string")) typeProblems.push("forbiddenIds_invalid");
  if (typeof oracleCase.expectedReason !== "string") typeProblems.push("expectedReason_invalid");
  if (oracleCase.expectedOutcome !== "match" && oracleCase.expectedOutcome !== "silent" && oracleCase.expectedOutcome !== "excluded") typeProblems.push("expectedOutcome_invalid");
  for (const problem of typeProblems) fail(problem);
  if (problems.some((p) => p.fatal)) return { loaded: null, problems };

  return {
    loaded: {
      id: entry.id,
      family: entry.family,
      split: entry.split,
      critical: entry.critical,
      eventFamily: entry.eventFamily,
      visible: visibleCase,
      oracle: oracleCase,
      visiblePath: entry.visiblePath,
      oraclePath: entry.oraclePath,
    },
    problems,
  };
}

export interface LoadOptions {
  root: string;
  includeSealed: boolean;
}

export function loadDataset(options: LoadOptions): DatasetLoadResult {
  const root = path.resolve(options.root);
  const manifestPath = path.join(root, "manifest.json");
  const publicErrors: string[] = [];
  const sealedProblemCounts = new Map<string, number>();
  const noteSealedProblem = (code: string): void => {
    sealedProblemCounts.set(code, (sealedProblemCounts.get(code) ?? 0) + 1);
  };
  if (!existsSync(manifestPath)) {
    throw new Error(`缺少 manifest.json：${manifestPath}`);
  }
  const manifestText = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestText) as Manifest;
  const manifestSha256 = sha256Hex(manifestText);

  if (manifest.version !== "m8-bench-1") publicErrors.push(`manifest_version_unexpected:${String(manifest.version)}`);
  if (manifest.totalCases !== 48) publicErrors.push(`manifest_totalCases:${String(manifest.totalCases)}`);
  if (manifest.publicCount !== 40) publicErrors.push(`manifest_publicCount:${String(manifest.publicCount)}`);
  if (manifest.sealedCount !== 8) publicErrors.push(`manifest_sealedCount:${String(manifest.sealedCount)}`);
  if (manifest.published !== 40) publicErrors.push(`manifest_published:${String(manifest.published)}`);
  if (!Array.isArray(manifest.cases) || manifest.cases.length !== 48) {
    publicErrors.push(`manifest_cases_length:${Array.isArray(manifest.cases) ? manifest.cases.length : "invalid"}`);
  }
  const entries = Array.isArray(manifest.cases) ? manifest.cases : [];
  const ids = new Set<string>();
  const eventFamilies = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) publicErrors.push(`duplicate_case_id:${entry.id}`);
    ids.add(entry.id);
    if (eventFamilies.has(entry.eventFamily)) publicErrors.push(`duplicate_event_family:${entry.id}`);
    eventFamilies.add(entry.eventFamily);
    const expSplit = expectedSplit(entry.id);
    if (expSplit === null) publicErrors.push(`invalid_case_id:${entry.id}`);
    else if (entry.split !== expSplit) publicErrors.push(`split_mismatch_manifest:${entry.id}`);
    if (entry.family !== entry.id[0]) publicErrors.push(`family_mismatch_manifest:${entry.id}`);
    if (entry.split === "sealed") {
      if (!entry.visiblePath.startsWith("sealed/") || !entry.oraclePath.startsWith("sealed/")) {
        publicErrors.push(`sealed_path_outside_sealed:${entry.id}`);
      }
    } else if (!entry.visiblePath.startsWith("public/") || !entry.oraclePath.startsWith("public/")) {
      publicErrors.push(`public_path_outside_public:${entry.id}`);
    }
  }

  const publicCases: LoadedCase[] = [];
  const sealedCases: LoadedCase[] = [];
  let sealedExpected = 0;
  for (const entry of entries) {
    if (entry.split === "sealed") {
      sealedExpected += 1;
      if (!options.includeSealed) continue; // never touch sealed material in public mode
      const result = loadEntry(root, entry);
      if (result.loaded) sealedCases.push(result.loaded);
      for (const problem of result.problems) {
        if (problem.fatal) noteSealedProblem(problem.code);
      }
      continue;
    }
    const result = loadEntry(root, entry);
    if (result.loaded) publicCases.push(result.loaded);
    for (const problem of result.problems) publicErrors.push(`${entry.id}:${problem.code}`);
  }

  if (publicCases.length !== 40) publicErrors.push(`public_cases_loaded:${publicCases.length}`);
  if (options.includeSealed && sealedCases.length !== manifest.sealedCount) {
    noteSealedProblem("sealed_case_count_mismatch");
  }
  if (options.includeSealed && manifest.sealedPresent === false) {
    noteSealedProblem("manifest_sealed_absent");
  }
  if (options.includeSealed) {
    // Stable order: manifest order.
    const order = new Map(entries.map((entry, index) => [entry.id, index] as const));
    sealedCases.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }
  const manifestOrder = new Map(entries.map((entry, index) => [entry.id, index] as const));
  publicCases.sort((a, b) => (manifestOrder.get(a.id) ?? 0) - (manifestOrder.get(b.id) ?? 0));

  const frozenDigest = sha256Hex(canonicalJson({
    version: manifest.version,
    totalCases: manifest.totalCases,
    publicCount: manifest.publicCount,
    sealedCount: manifest.sealedCount,
    cases: entries.map((entry) => ({
      id: entry.id,
      family: entry.family,
      split: entry.split,
      critical: entry.critical,
      eventFamily: entry.eventFamily,
      visiblePath: entry.visiblePath,
      oraclePath: entry.oraclePath,
      visibleSha256: entry.visibleSha256,
      oracleSha256: entry.oracleSha256,
    })),
  }));

  const sealedProblems = [...sealedProblemCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const sealedProblemCount = sealedProblems.reduce((sum, item) => sum + item.count, 0);

  return {
    root,
    manifest,
    manifestSha256,
    frozenDigest,
    publicCases,
    sealedCases,
    publicErrors,
    sealedProblems,
    sealedProblemCount,
    sealedExpected,
    sealedLoaded: sealedCases.length,
  };
}
