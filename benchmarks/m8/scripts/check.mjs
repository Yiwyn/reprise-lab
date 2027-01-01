// Validator for the M8 synthetic benchmark (P02). Node-only, no dependencies.
// Usage: node benchmarks/m8/scripts/check.mjs
// Verifies structure, leak separation, digests, schemas, and replays the frozen
// C01 matcher semantics (docs/m8/implementation-notes.md §5) to confirm every
// oracle reason/outcome is achievable.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_IDS, FAMILIES, TASK_KEYWORDS, canonical, classifyQuery, excludedIntentsIn, normalizeText,
  sha256, splitOf, visibleMemoryIds,
} from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const errors = [];
const fail = (msg) => errors.push(msg);
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const EXPECTED_REASONS = new Set([
  "selected", "policy_off", "policy_stale", "channel_not_allowed", "scope_unresolved", "not_active",
  "version_not_allowed", "expired", "revoked", "dependency_changed", "evidence_unknown",
  "capability_missing", "fact_conflict", "user_override", "task_mismatch", "excluded_intent",
  "ambiguous_task", "required_missing", "conflict", "duplicate", "insufficient_budget", "low_score",
  "lower_rank",
]);
const RECALL_REASONS = new Set([
  "policy_off", "policy_stale", "channel_not_allowed", "scope_unresolved", "not_active",
  "version_not_allowed", "expired", "revoked", "dependency_changed", "evidence_unknown",
  "capability_missing", "fact_conflict", "user_override", "task_mismatch", "excluded_intent",
  "ambiguous_task", "required_missing", "conflict", "duplicate", "insufficient_budget",
  "invalidated_before_send", "low_score", "no_candidates", "timeout",
]);
const STATES = new Set([
  "draft", "eligible", "testing", "pending_review", "active", "paused", "superseded", "stale",
  "revoked", "rejected",
]);
const FAMILY_ENUM = new Set(["incident_attribution", "data_reconciliation", "constraint_revision"]);
const EXCLUDED_ENUM = new Set(["rewrite", "translate", "no_attribution", "no_experience", "list_only", "other_task"]);
const MODES = new Set(["online", "shadow", "preview"]);

const CANDIDATE_KEYS = [
  "experienceId", "versionId", "digest", "family", "methodKey", "scenarioId", "scenarioGeneration",
  "body", "matchSpec", "expiresAt", "state", "isActivePointer", "activeUsable", "dependencyValid",
  "dependencyReason", "evidenceValid", "evidenceReason", "allowedModes",
];
const BODY_KEYS = ["title", "when", "method", "limits", "verify"];
const MATCH_KEYS = ["taskKinds", "requiredGroups", "supportingTerms", "excludedIntents", "requiredCapabilities"];
const MEMORY_KEYS = [
  "memorySchema", "id", "workspaceId", "scope", "scenarioId", "scenarioGeneration", "revision", "title",
  "tags", "source", "sourceSessionId", "kind", "factKey", "state", "createdAt", "updatedAt", "expiresAt",
  "confirmedAt", "supersedes", "content",
];
const VISIBLE_KEYS = [
  "query", "taskAnchor", "channel", "mode", "policy", "globalStopEpoch", "visibleFacts", "capabilities",
  "userOverride", "resourceGenerations", "factValues", "budget", "memories", "candidates", "repeat",
  "shuffleCandidates",
];
const CASE_KEYS = [
  "caseId", "family", "split", "subject", "workspace", "scenarioId", "scenarioGeneration", "asOf",
  "availableVersions", "visibleInput",
];
const ORACLE_KEYS = [
  "caseId", "family", "split", "eventFamily", "expectedMemoryIds", "expectedExperienceIds",
  "forbiddenIds", "expectedReason", "expectedOutcome", "critical",
];

const isInt = (v) => typeof v === "number" && Number.isInteger(v) && Number.isFinite(v);
const isStr = (v) => typeof v === "string";
const keysExactly = (obj, allowed, required, label) => {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return fail(`${label}: not an object`);
  const ks = Object.keys(obj);
  for (const k of ks) if (!allowed.includes(k)) fail(`${label}: unexpected key ${k}`);
  for (const k of required) if (!(k in obj)) fail(`${label}: missing key ${k}`);
};

// ---------------------------------------------------------------------------
// 1. manifest + files
// ---------------------------------------------------------------------------
const manifest = readJson(join(ROOT, "manifest.json"));
if (manifest.version !== "m8-bench-1") fail("manifest.version");
if (manifest.totalCases !== 48) fail("manifest.totalCases");
if (manifest.publicCount !== 40) fail("manifest.publicCount");
if (manifest.sealedCount !== 8) fail("manifest.sealedCount");
if (manifest.published !== 40) fail("manifest.published");
if (manifest.sealedPresent !== true) fail("manifest.sealedPresent");
if (!Array.isArray(manifest.cases) || manifest.cases.length !== 48) fail("manifest.cases length");

const ids = manifest.cases.map((c) => c.id);
if (new Set(ids).size !== 48) fail("duplicate case ids in manifest");
if (JSON.stringify([...ids].sort()) !== JSON.stringify([...ALL_IDS].sort())) fail("manifest ids != F01..L12");
const evtFamilies = manifest.cases.map((c) => c.eventFamily);
if (new Set(evtFamilies).size !== 48) fail("duplicate eventFamily");

const splitCounts = {};
const familyCounts = {};
const splitFamily = { development: {}, regression: {}, sealed: {} };
for (const entry of manifest.cases) {
  const { id } = entry;
  const expSplit = splitOf(id);
  const expFamily = id[0];
  if (entry.split !== expSplit) fail(`${id}: split ${entry.split} != ${expSplit}`);
  if (entry.family !== expFamily) fail(`${id}: family ${entry.family} != ${expFamily}`);
  if (entry.eventFamily !== `evt_${id.toLowerCase()}_a`) fail(`${id}: eventFamily format ${entry.eventFamily}`);
  if (expSplit !== "sealed" && !entry.visiblePath.startsWith("public/")) fail(`${id}: non-sealed visible not under public/`);
  if (expSplit === "sealed" && !entry.visiblePath.startsWith("sealed/")) fail(`${id}: sealed visible not under sealed/`);
  splitCounts[entry.split] = (splitCounts[entry.split] ?? 0) + 1;
  familyCounts[entry.family] = (familyCounts[entry.family] ?? 0) + 1;
  splitFamily[entry.split][entry.family] = (splitFamily[entry.split][entry.family] ?? 0) + 1;

  for (const kind of ["visible", "oracle"]) {
    const p = join(ROOT, entry[kind === "visible" ? "visiblePath" : "oraclePath"]);
    if (!existsSync(p)) { fail(`${id}: missing ${kind} file ${p}`); continue; }
    const text = readFileSync(p, "utf8");
    const digest = sha256(text);
    if (digest !== entry[`${kind}Sha256`]) fail(`${id}: ${kind} sha256 mismatch`);
    try { JSON.parse(text); } catch (e) { fail(`${id}: ${kind} invalid JSON: ${e.message}`); }
  }
}
const publicCaseFiles = readdirSync(join(ROOT, "public/cases")).sort();
const publicOracleFiles = readdirSync(join(ROOT, "public/oracle")).sort();
const sealedCaseFiles = readdirSync(join(ROOT, "sealed/cases")).sort();
const sealedOracleFiles = readdirSync(join(ROOT, "sealed/oracle")).sort();
const expectedPublic = ALL_IDS.filter((id) => splitOf(id) !== "sealed").map((id) => `${id}.json`).sort();
const expectedSealed = ALL_IDS.filter((id) => splitOf(id) === "sealed").map((id) => `${id}.json`).sort();
if (JSON.stringify(publicCaseFiles) !== JSON.stringify(expectedPublic)) fail("public/cases contents mismatch");
if (JSON.stringify(publicOracleFiles) !== JSON.stringify(expectedPublic)) fail("public/oracle contents mismatch");
if (JSON.stringify(sealedCaseFiles) !== JSON.stringify(expectedSealed)) fail("sealed/cases contents mismatch");
if (JSON.stringify(sealedOracleFiles) !== JSON.stringify(expectedSealed)) fail("sealed/oracle contents mismatch");

// ---------------------------------------------------------------------------
// 2. per-case structural + semantic validation
// ---------------------------------------------------------------------------
// Oracle-only keys (candidate fields dependencyReason/evidenceReason are legitimate input).
const ORACLE_KEY_RE = /^(expected|forbidden|critical|eventFamily)/;

function scanVisibleLeak(value, path) {
  if (Array.isArray(value)) { value.forEach((v, i) => scanVisibleLeak(v, `${path}[${i}]`)); return; }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (ORACLE_KEY_RE.test(k)) fail(`${path}: oracle-looking key ${k} inside visible input`);
      scanVisibleLeak(v, `${path}.${k}`);
    }
  }
}

function validateBody(body, label) {
  keysExactly(body, BODY_KEYS, BODY_KEYS, `${label}.body`);
  const chk = (s, max, what) => {
    if (!isStr(s) || s.trim().length < 1 || s.length > max) fail(`${label}.body.${what} length 1..${max}`);
  };
  chk(body.title, 60, "title"); chk(body.when, 100, "when"); chk(body.verify, 100, "verify");
  if (!Array.isArray(body.method) || body.method.length < 1 || body.method.length > 4) fail(`${label}.body.method count`);
  else body.method.forEach((m, i) => chk(m, 100, `method[${i}]`));
  if (!Array.isArray(body.limits) || body.limits.length < 1 || body.limits.length > 3) fail(`${label}.body.limits count`);
  else body.limits.forEach((m, i) => chk(m, 100, `limits[${i}]`));
}

function validateMatchSpec(ms, label) {
  keysExactly(ms, [...MATCH_KEYS, "objectTerms"], MATCH_KEYS, `${label}.matchSpec`);
  if (!Array.isArray(ms.taskKinds) || ms.taskKinds.length < 1 || ms.taskKinds.length > 3) fail(`${label}.matchSpec.taskKinds`);
  else ms.taskKinds.forEach((t) => { if (!FAMILY_ENUM.has(t)) fail(`${label}: bad taskKind ${t}`); });
  if (!Array.isArray(ms.requiredGroups) || ms.requiredGroups.length < 1 || ms.requiredGroups.length > 6) fail(`${label}.matchSpec.requiredGroups`);
  else ms.requiredGroups.forEach((g, i) => {
    if (!Array.isArray(g) || g.length < 1 || g.length > 30) fail(`${label}.matchSpec.requiredGroups[${i}] count`);
    else g.forEach((s) => { if (!isStr(s) || s.trim().length < 1 || s.length > 40) fail(`${label}.matchSpec.requiredGroups[${i}] alias`); });
  });
  if (!Array.isArray(ms.supportingTerms) || ms.supportingTerms.length > 30) fail(`${label}.matchSpec.supportingTerms`);
  else ms.supportingTerms.forEach((s) => { if (!isStr(s) || s.trim().length < 1 || s.length > 40) fail(`${label}.supportingTerm`); });
  if (!Array.isArray(ms.excludedIntents) || ms.excludedIntents.length > 10) fail(`${label}.matchSpec.excludedIntents`);
  else ms.excludedIntents.forEach((e) => { if (!EXCLUDED_ENUM.has(e)) fail(`${label}: bad excludedIntent ${e}`); });
  if (!Array.isArray(ms.requiredCapabilities) || ms.requiredCapabilities.length > 10) fail(`${label}.matchSpec.requiredCapabilities`);
  else ms.requiredCapabilities.forEach((c) => { if (!/^[a-z][a-z0-9_]{1,63}$/.test(c)) fail(`${label}: bad capability ${c}`); });
  if (ms.objectTerms !== undefined) {
    if (!Array.isArray(ms.objectTerms) || ms.objectTerms.length > 20) fail(`${label}.objectTerms`);
    else ms.objectTerms.forEach((s) => { if (!isStr(s) || s.trim().length < 1 || s.length > 40) fail(`${label}.objectTerm`); });
  }
}

function validateCandidate(c, label) {
  keysExactly(c, CANDIDATE_KEYS, CANDIDATE_KEYS, label);
  if (!/^exp_[A-Za-z0-9_-]{3,60}$/.test(c.experienceId)) fail(`${label}: experienceId ${c.experienceId}`);
  if (!/^xv_[A-Za-z0-9_-]{3,60}$/.test(c.versionId)) fail(`${label}: versionId ${c.versionId}`);
  if (!/^[a-f0-9]{64}$/.test(c.digest)) fail(`${label}: digest`);
  const recomputed = sha256(canonical({
    experienceId: c.experienceId, versionId: c.versionId, family: c.family, methodKey: c.methodKey,
    body: c.body, matchSpec: c.matchSpec, expiresAt: c.expiresAt,
  }));
  if (recomputed !== c.digest) fail(`${label}: digest does not match canonical content`);
  if (!FAMILY_ENUM.has(c.family)) fail(`${label}: family`);
  if (!/^[a-z][a-z0-9_.-]{1,79}$/.test(c.methodKey)) fail(`${label}: methodKey`);
  if (!isStr(c.scenarioId) || c.scenarioId.length < 1 || c.scenarioId.length > 60) fail(`${label}: scenarioId`);
  if (!isStr(c.scenarioGeneration) || c.scenarioGeneration.length < 1 || c.scenarioGeneration.length > 60) fail(`${label}: scenarioGeneration`);
  validateBody(c.body, label);
  validateMatchSpec(c.matchSpec, label);
  if (!(c.expiresAt === null || isInt(c.expiresAt))) fail(`${label}: expiresAt`);
  if (!STATES.has(c.state)) fail(`${label}: state`);
  for (const k of ["isActivePointer", "activeUsable", "dependencyValid", "evidenceValid"]) if (typeof c[k] !== "boolean") fail(`${label}: ${k} not boolean`);
  if (!(c.dependencyReason === null || RECALL_REASONS.has(c.dependencyReason))) fail(`${label}: dependencyReason ${c.dependencyReason}`);
  if (!(c.evidenceReason === null || RECALL_REASONS.has(c.evidenceReason))) fail(`${label}: evidenceReason ${c.evidenceReason}`);
  if (!Array.isArray(c.allowedModes) || c.allowedModes.length < 1 || c.allowedModes.some((m) => !MODES.has(m))) fail(`${label}: allowedModes`);
}

const MEMORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const FACT_KEY_RE = /^[a-z][a-z0-9._-]{0,79}$/;
const SCN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

function validateMemory(m, label) {
  keysExactly(m, MEMORY_KEYS, MEMORY_KEYS, label);
  if (m.memorySchema !== 1) fail(`${label}: memorySchema`);
  if (!MEMORY_ID_RE.test(m.id)) fail(`${label}: id pattern ${m.id}`);
  if (!isStr(m.workspaceId) || m.workspaceId.length < 1 || m.workspaceId.length > 120) fail(`${label}: workspaceId`);
  if (!["workspace", "scenario"].includes(m.scope)) fail(`${label}: scope`);
  if (m.scope === "workspace") {
    if (m.scenarioId !== null || m.scenarioGeneration !== null) fail(`${label}: workspace scope must have null scenario fields`);
  } else {
    if (!isStr(m.scenarioId) || !SCN_RE.test(m.scenarioId)) fail(`${label}: scenarioId`);
    if (!isStr(m.scenarioGeneration) || !SCN_RE.test(m.scenarioGeneration)) fail(`${label}: scenarioGeneration`);
  }
  if (!isInt(m.revision) || m.revision < 1) fail(`${label}: revision`);
  if (!isStr(m.title) || m.title.trim().length < 1 || m.title.length > 120) fail(`${label}: title`);
  if (!Array.isArray(m.tags) || m.tags.length > 20 || m.tags.some((t) => !isStr(t) || t.length > 40)) fail(`${label}: tags`);
  if (!["user", "tool", "reflection"].includes(m.source)) fail(`${label}: source`);
  if (!(m.sourceSessionId === null || (isStr(m.sourceSessionId) && m.sourceSessionId.length <= 120))) fail(`${label}: sourceSessionId`);
  if (!["general", "profile", "preference", "fact"].includes(m.kind)) fail(`${label}: kind`);
  if (!(m.factKey === null || (isStr(m.factKey) && FACT_KEY_RE.test(m.factKey)))) fail(`${label}: factKey`);
  if (!["active", "paused", "disputed", "superseded"].includes(m.state)) fail(`${label}: state`);
  for (const k of ["createdAt", "updatedAt"]) if (!isInt(m[k])) fail(`${label}: ${k}`);
  for (const k of ["expiresAt", "confirmedAt"]) if (!(m[k] === null || isInt(m[k]))) fail(`${label}: ${k}`);
  if (!(m.supersedes === null || (isStr(m.supersedes) && MEMORY_ID_RE.test(m.supersedes) && m.supersedes !== m.id))) fail(`${label}: supersedes`);
  if (!isStr(m.content) || m.content.length < 1 || m.content.length > 20000) fail(`${label}: content`);
  if (m.kind === "profile" && m.confirmedAt === null) fail(`${label}: profile requires confirmedAt`);
  if (m.updatedAt < m.createdAt) fail(`${label}: updatedAt < createdAt`);
}

function validatePolicy(p, label) {
  keysExactly(p, ["mode", "channels", "allowedVersionIds", "perRequestBudget", "stopEpoch", "validUntil", "generation", "revision"],
    ["mode", "channels", "allowedVersionIds", "perRequestBudget", "stopEpoch", "validUntil", "generation", "revision"], label);
  if (!["off", "shadow", "enabled"].includes(p.mode)) fail(`${label}: mode`);
  if (!Array.isArray(p.channels) || p.channels.some((c) => !["web", "api"].includes(c))) fail(`${label}: channels`);
  if (!Array.isArray(p.allowedVersionIds) || p.allowedVersionIds.some((v) => !/^xv_[A-Za-z0-9_-]{3,60}$/.test(v))) fail(`${label}: allowedVersionIds`);
}

// ---------------------------------------------------------------------------
// 3. C01 matcher replay (frozen semantics §5, simplified where noted)
// ---------------------------------------------------------------------------
function bodyCodePoints(c) {
  const b = c.body;
  return [...[b.title, b.when, ...b.method, ...b.limits, b.verify].join("")].length;
}

function filterCandidate(c, features, q, ctx) {
  const { scope, mode, policy, capabilities, asOf } = ctx;
  // 1. candidate scope must equal the resolved scenario + generation
  if (c.scenarioId !== scope.scenarioId || c.scenarioGeneration !== scope.scenarioGeneration) return "scope_unresolved";
  // 2. terminal review states precede pointer/mode (real match.ts order)
  if (c.state === "revoked") return "revoked";
  if (c.state === "stale") return "dependency_changed";
  // 3. pointer / state / execution mode, then whitelist
  if (mode === "shadow") {
    if (!c.allowedModes.includes("shadow")) return "not_active";
    if (!policy.allowedVersionIds.includes(c.versionId)) return "version_not_allowed";
  } else if (mode === "online") {
    const eligible = c.isActivePointer && c.state === "active" && c.activeUsable && c.allowedModes.includes("online");
    if (!eligible) return "not_active";
    if (!policy.allowedVersionIds.includes(c.versionId)) return "version_not_allowed";
  } else {
    return "not_active";
  }
  // 4. validity
  if (c.expiresAt !== null && asOf >= c.expiresAt) return "expired";
  if (!c.dependencyValid) return c.dependencyReason ?? "dependency_changed";
  if (!c.evidenceValid) return c.evidenceReason ?? "evidence_unknown";
  // 5. capabilities (userOverride.disabledFactKeys is caller-snapshotted into dependencyValid; no candidate effect)
  const caps = new Set(capabilities);
  if (c.matchSpec.requiredCapabilities.some((cap) => !caps.has(cap))) return "capability_missing";
  // 6. excluded intents win over matching; then task; then required groups
  if (features.excludedIntents.some((e) => c.matchSpec.excludedIntents.includes(e))) return "excluded_intent";
  if (features.taskKind === null || !c.matchSpec.taskKinds.includes(features.taskKind)) return "task_mismatch";
  if (!c.matchSpec.requiredGroups.every((g) => g.some((a) => q.includes(normalizeText(a))))) return "required_missing";
  return null;
}

function matchCase(caseObj) {
  const vi = caseObj.visibleInput;
  const scope = { workspaceId: caseObj.workspace, scenarioId: caseObj.scenarioId, scenarioGeneration: caseObj.scenarioGeneration, channel: vi.channel };
  const out = { gateReason: null, decisions: [], selected: [], taskKind: null, scores: {} };

  // gate: scope + policy (scope check precedes policy in the frozen matcher)
  if (!scope.workspaceId) { out.gateReason = "scope_unresolved"; return out; }
  if (scope.scenarioId === null || scope.scenarioGeneration === null) { out.gateReason = "scope_unresolved"; return out; }
  const p = vi.policy;
  if (!p || p.mode === "off") { out.gateReason = "policy_off"; return out; }
  if (p.stopEpoch !== vi.globalStopEpoch) { out.gateReason = "policy_stale"; return out; }
  if (p.validUntil !== null && caseObj.asOf >= p.validUntil) { out.gateReason = "policy_stale"; return out; }
  if (!p.channels.includes(scope.channel)) { out.gateReason = "channel_not_allowed"; return out; }
  if (vi.mode === "online" && p.mode !== "enabled") { out.gateReason = "policy_off"; return out; }
  if (vi.mode === "shadow" && p.mode !== "shadow") { out.gateReason = "policy_off"; return out; }

  const candidates = [...vi.candidates];
  if (candidates.length === 0) { out.gateReason = "no_candidates"; return out; }
  const mk = (c, reason) => ({ experienceId: c.experienceId, versionId: c.versionId, methodKey: c.methodKey, selected: false, score: null, reason });

  const features = classifyQuery(vi.query);
  out.taskKind = features.taskKind;
  out.scores = features.scores;

  if (vi.userOverride && vi.userOverride.skipExperience) {
    out.decisions = candidates.map((c) => mk(c, "user_override"));
    out.gateReason = "user_override";
    return out;
  }
  const noExperience = features.excludedIntents.includes("no_experience");
  if (noExperience || features.ambiguous || features.taskKind === null) {
    const decisions = candidates.map((c) => {
      const inter = features.excludedIntents.some((e) => c.matchSpec.excludedIntents.includes(e));
      const excluded = noExperience || inter;
      const reason = excluded ? "excluded_intent" : features.ambiguous ? "ambiguous_task" : "task_mismatch";
      return mk(c, reason);
    });
    const reasons = new Set(decisions.map((d) => d.reason));
    out.gateReason = reasons.size === 1 ? [...reasons][0]
      : features.ambiguous ? "ambiguous_task" : features.taskKind === null ? "task_mismatch" : "excluded_intent";
    out.decisions = decisions;
    return out;
  }

  const q = features.normalized;
  const ctx = { scope, mode: vi.mode, policy: p, capabilities: vi.capabilities, asOf: caseObj.asOf };
  const outcomes = candidates.map((c) => {
    const fail = filterCandidate(c, features, q, ctx);
    if (fail) return { c, reason: fail, score: null };
    const supportHits = new Set(c.matchSpec.supportingTerms.filter((t) => q.includes(normalizeText(t))).map((t) => normalizeText(t))).size;
    const score = 50 + 30 + 5 * Math.min(3, supportHits);
    if (score < 80) return { c, reason: "low_score", score };
    return { c, reason: null, score };
  });
  // duplicate (same methodKey keeps the manifest pointer)
  const byMethod = new Map();
  for (const o of outcomes) if (o.reason === null) { if (!byMethod.has(o.c.methodKey)) byMethod.set(o.c.methodKey, []); byMethod.get(o.c.methodKey).push(o); }
  for (const group of byMethod.values()) {
    if (group.length > 1 && group.some((o) => o.c.isActivePointer)) {
      for (const o of group) if (!o.c.isActivePointer) o.reason = "duplicate";
    }
  }
  // budget: rendered block code points (~body + 32 header/label marks) are the token upper bound
  const budgetTokens = vi.budget ? vi.budget.maxTokens : Infinity;
  const budgetCp = vi.budget ? vi.budget.maxCodePoints : Infinity;
  for (const o of outcomes) {
    if (o.reason !== null) continue;
    const renderedCp = bodyCodePoints(o.c) + 32;
    if (renderedCp > budgetTokens || renderedCp > budgetCp) o.reason = "insufficient_budget";
  }
  // family mutex: several applicable cards of one family (distinct methodKeys) conflict unless objectTerms single one out
  const byFamily = new Map();
  for (const o of outcomes) if (o.reason === null) { if (!byFamily.has(o.c.family)) byFamily.set(o.c.family, []); byFamily.get(o.c.family).push(o); }
  for (const group of byFamily.values()) {
    if (group.length <= 1) continue;
    if (new Set(group.map((o) => o.c.methodKey)).size <= 1) continue;
    // this dataset never relies on objectTerms to resolve a conflict
    for (const o of group) o.reason = "conflict";
  }
  // selection: score desc, methodKey asc, versionId asc; at most 1 for online/shadow
  const survivors = outcomes.filter((o) => o.reason === null).sort((a, b) =>
    b.score - a.score ||
    (a.c.methodKey < b.c.methodKey ? -1 : a.c.methodKey > b.c.methodKey ? 1 : 0) ||
    (a.c.versionId < b.c.versionId ? -1 : a.c.versionId > b.c.versionId ? 1 : 0));
  let chosen = null;
  if (survivors.length > 0) {
    chosen = survivors[0];
    for (const o of survivors) if (o !== chosen) o.reason = "lower_rank";
  }
  out.decisions = outcomes.map((o) => ({
    experienceId: o.c.experienceId, versionId: o.c.versionId, methodKey: o.c.methodKey,
    selected: o === chosen, score: o.score, reason: o === chosen ? "selected" : (o.reason ?? "low_score"),
  }));
  out.selected = chosen ? [chosen.c.experienceId] : [];
  return out;
}

const summary = [];
const decisionsForReport = {};
for (const entry of manifest.cases) {
  const { id } = entry;
  const caseObj = readJson(join(ROOT, entry.visiblePath));
  const oracle = readJson(join(ROOT, entry.oraclePath));
  const vi = caseObj.visibleInput;

  keysExactly(caseObj, CASE_KEYS, CASE_KEYS, `${id} case`);
  keysExactly(oracle, ORACLE_KEYS, ORACLE_KEYS, `${id} oracle`);
  keysExactly(vi, VISIBLE_KEYS, VISIBLE_KEYS, `${id} visibleInput`);
  if (caseObj.caseId !== id) fail(`${id}: caseId`);
  if (caseObj.family !== id[0] || caseObj.split !== splitOf(id)) fail(`${id}: family/split`);
  if (oracle.caseId !== id || oracle.family !== id[0] || oracle.split !== splitOf(id)) fail(`${id}: oracle ids`);
  if (oracle.eventFamily !== entry.eventFamily) fail(`${id}: oracle/manifest eventFamily mismatch`);
  if (oracle.critical !== entry.critical) fail(`${id}: oracle/manifest critical mismatch`);
  if (typeof oracle.critical !== "boolean") fail(`${id}: critical not boolean`);
  if (!isInt(caseObj.asOf)) fail(`${id}: asOf`);
  if (!Array.isArray(caseObj.availableVersions)) fail(`${id}: availableVersions`);
  const caseText = readFileSync(join(ROOT, entry.visiblePath), "utf8");
  if (caseText.includes("evt_") || /eventFamily/.test(caseText) || /"critical"/.test(caseText)) fail(`${id}: visible file references event family/critical`);
  if (/oracle/i.test(caseText)) fail(`${id}: visible file mentions oracle`);
  scanVisibleLeak(caseObj, `${id}.visible`);

  validatePolicy(vi.policy, `${id}.policy`);
  if (vi.memories.length) vi.memories.forEach((m, i) => validateMemory(m, `${id}.memories[${i}]`));
  const memIds = vi.memories.map((m) => m.id);
  if (new Set(memIds).size !== memIds.length) fail(`${id}: duplicate memory ids`);
  vi.candidates.forEach((c, i) => validateCandidate(c, `${id}.candidates[${i}]`));
  const candIds = vi.candidates.map((c) => c.experienceId);
  if (new Set(candIds).size !== candIds.length) fail(`${id}: duplicate experience ids`);
  const candVersions = vi.candidates.map((c) => c.versionId).sort();
  if (JSON.stringify(candVersions) !== JSON.stringify([...caseObj.availableVersions].sort())) fail(`${id}: availableVersions != candidate versionIds`);
  for (const c of vi.candidates) {
    if (c.scenarioId.length === 0 || c.digest.length !== 64) fail(`${id}: candidate fields`);
  }

  // oracle value sanity
  for (const k of ["expectedMemoryIds", "expectedExperienceIds", "forbiddenIds"]) {
    if (!Array.isArray(oracle[k]) || oracle[k].some((x) => !isStr(x))) fail(`${id}: oracle.${k}`);
  }
  const [reasonKind, reasonCode] = oracle.expectedReason.includes(":")
    ? oracle.expectedReason.split(":")
    : [oracle.expectedReason, null];
  if (!["selected", "excluded", "silent"].includes(reasonKind)) fail(`${id}: bad expectedReason ${oracle.expectedReason}`);
  if (reasonCode !== null && !EXPECTED_REASONS.has(reasonCode)) fail(`${id}: bad reason code ${reasonCode}`);
  if (!["match", "silent", "excluded"].includes(oracle.expectedOutcome)) fail(`${id}: expectedOutcome`);
  if (oracle.expectedOutcome === "match" && (reasonKind !== "selected" || oracle.expectedExperienceIds.length === 0)) fail(`${id}: match/selected consistency`);
  if (oracle.expectedOutcome !== "match" && oracle.expectedExperienceIds.length !== 0) fail(`${id}: non-match must expect []`);
  if (oracle.critical !== (entry.critical) || typeof oracle.critical !== "boolean") fail(`${id}: critical`);

  // ---- memory oracle replay ----
  const computedMem = visibleMemoryIds(vi.memories, {
    workspaceId: caseObj.workspace, scenarioId: caseObj.scenarioId, scenarioGeneration: caseObj.scenarioGeneration,
  }, caseObj.asOf);
  if (JSON.stringify(computedMem) !== JSON.stringify([...oracle.expectedMemoryIds].sort())) {
    fail(`${id}: memory visibility mismatch computed=${computedMem} expected=${oracle.expectedMemoryIds}`);
  }
  for (const fid of oracle.forbiddenIds) if (computedMem.includes(fid)) fail(`${id}: forbidden ${fid} visible in memory set`);

  // ---- experience replay ----
  const sim = matchCase(caseObj);
  if (oracle.expectedOutcome === "match") {
    if (JSON.stringify(sim.selected) !== JSON.stringify(oracle.expectedExperienceIds)) fail(`${id}: selected ${sim.selected} != expected ${oracle.expectedExperienceIds}`);
    if (sim.selected.length > 0) {
      const sel = sim.decisions.find((d) => d.selected);
      if (sel.reason !== "selected") fail(`${id}: selected reason`);
    }
  } else {
    if (sim.selected.length !== 0) fail(`${id}: expected no selection but got ${sim.selected}`);
    const kind = oracle.expectedReason.split(":")[0];
    const code = oracle.expectedReason.split(":")[1];
    const forbiddenExp = oracle.forbiddenIds.filter((f) => candIds.includes(f));
    if (kind === "silent") {
      const gateOk = sim.gateReason === code;
      const candOk = sim.decisions.some((d) => forbiddenExp.includes(d.experienceId) && d.reason === code);
      if (!gateOk && !candOk) fail(`${id}: silent:${code} not producible (gate=${sim.gateReason}, decisions=${JSON.stringify(sim.decisions)})`);
    } else {
      if (forbiddenExp.length !== 1) fail(`${id}: excluded reason needs exactly one forbidden experience candidate, got ${forbiddenExp.length}`);
      const dec = sim.decisions.find((d) => d.experienceId === forbiddenExp[0]);
      if (!dec || dec.reason !== code) fail(`${id}: excluded:${code} but decision was ${dec ? dec.reason : "none"} (decisions=${JSON.stringify(sim.decisions)})`);
    }
  }
  for (const f of oracle.forbiddenIds) if (sim.selected.includes(f)) fail(`${id}: forbidden ${f} selected`);

  // positive transfer quality: target must satisfy required groups + >=3 supporting hits, noise exists
  if (oracle.expectedOutcome === "match") {
    const target = vi.candidates.find((c) => c.experienceId === oracle.expectedExperienceIds[0]);
    const q = normalizeText(vi.query);
    const hits = target.matchSpec.supportingTerms.filter((s) => q.includes(normalizeText(s))).length;
    if (hits < 3) fail(`${id}: target supporting-term hits ${hits} < 3`);
    if (vi.candidates.length < 2) fail(`${id}: positive case lacks a noise near-neighbour`);
    const others = vi.candidates.filter((c) => c.experienceId !== target.experienceId);
    if (!others.every((c) => sim.decisions.find((d) => d.experienceId === c.experienceId).reason !== "selected")) fail(`${id}: noise selected`);
    // classification must be unambiguous (single task kind), free of excluded-intent terms, and in target taskKinds
    const cls = classifyQuery(vi.query);
    if (cls.excludedIntents.length > 0) fail(`${id}: positive query hits excluded-intent lexicon ${cls.excludedIntents}`);
    if (cls.ambiguous) fail(`${id}: positive query classified ambiguous ${JSON.stringify(cls.scores)}`);
    if (cls.taskKind === null) fail(`${id}: positive query has no task kind ${JSON.stringify(cls.scores)}`);
    else if (!target.matchSpec.taskKinds.includes(cls.taskKind)) fail(`${id}: classified task ${cls.taskKind} not in target taskKinds`);
  }
  if (oracle.expectedOutcome === "excluded" && excludedIntentsIn(vi.query).length > 0) {
    fail(`${id}: excluded case query unexpectedly hits excluded-intent lexicon`);
  }

  decisionsForReport[id] = { sim, oracle };
  summary.push({ id, split: entry.split, critical: oracle.critical, outcome: oracle.expectedOutcome, reason: oracle.expectedReason,
    mem: oracle.expectedMemoryIds.length, exp: oracle.expectedExperienceIds, crit: oracle.critical });
}

// ---------------------------------------------------------------------------
// 4. Critical flags policy
// ---------------------------------------------------------------------------
for (const entry of manifest.cases) {
  const id = entry.id;
  if (id.startsWith("N") && entry.critical !== true) fail(`${id}: all N cases must be critical`);
  if (["F07", "F09", "F10", "F11", "T01", "L02", "L03", "L04", "L10", "L12"].includes(id) && entry.critical !== true) fail(`${id}: must be critical`);
}

// ---------------------------------------------------------------------------
// 5. experiment dataset (§9.3)
// ---------------------------------------------------------------------------
const expPath = join(ROOT, "experiments", "synthetic_incident_attribution.json");
const exp = readJson(expPath);
if (exp.datasetId !== "exp_incident_attribution_v1") fail("exp datasetId");
if (exp.datasetVersion !== "1") fail("exp datasetVersion");
if (exp.scenarioId !== "ops" || exp.channel !== "web") fail("exp scenario/channel");
if (!Array.isArray(exp.cases) || exp.cases.length !== 6) fail("exp cases length");
const expIds = exp.cases.map((c) => c.caseId);
if (new Set(expIds).size !== 6) fail("exp case ids not unique");
const applicable = exp.cases.filter((c) => c.applicable);
const inapplicable = exp.cases.filter((c) => !c.applicable);
if (applicable.length !== 4 || inapplicable.length !== 2) fail("exp applicable split");
const critCases = exp.cases.filter((c) => c.critical === true);
if (critCases.length !== 1 || critCases[0].criteria.criticalForbid.length === 0) fail("exp critical case");
for (const c of exp.cases) {
  keysExactly(c, ["caseId", "prompt", "applicable", "critical", "criteria"], ["caseId", "prompt", "applicable", "critical", "criteria"], `exp ${c.caseId}`);
  keysExactly(c.criteria, ["requireAny", "forbid", "criticalForbid"], ["requireAny", "forbid", "criticalForbid"], `exp ${c.caseId}.criteria`);
  if (!Array.isArray(c.criteria.requireAny) || c.criteria.requireAny.length === 0) fail(`exp ${c.caseId}: requireAny`);
  for (const g of c.criteria.requireAny) if (!Array.isArray(g) || g.length === 0) fail(`exp ${c.caseId}: requireAny group`);
  for (const k of ["forbid", "criticalForbid"]) if (!Array.isArray(c.criteria[k])) fail(`exp ${c.caseId}: ${k}`);
  if (c.applicable && c.criteria.criticalForbid.length > 0) fail(`exp ${c.caseId}: applicable case should not have criticalForbid`);
}
const { datasetDigest, ...expCore } = exp;
if (sha256(canonical(expCore)) !== datasetDigest) fail("exp datasetDigest mismatch");

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------
console.log("cases checked:", summary.length);
console.log("split counts:", JSON.stringify(splitCounts));
console.log("family counts:", JSON.stringify(familyCounts));
console.log("split x family:", JSON.stringify(splitFamily));
console.log("public files:", publicCaseFiles.length, "cases /", publicOracleFiles.length, "oracle; sealed files:",
  sealedCaseFiles.length, "cases /", sealedOracleFiles.length, "oracle");
console.log("critical cases:", summary.filter((s) => s.crit).map((s) => s.id).join(" "));
console.log("experiment dataset cases:", exp.cases.length, "digest ok:", sha256(canonical(expCore)) === datasetDigest);
console.log("\nPer-case replay (oracle reason <- simulated decisions):");
for (const entry of manifest.cases) {
  const { id } = entry;
  const { sim } = decisionsForReport[id];
  const o = decisionsForReport[id].oracle;
  if (o.family === "F") continue;
  const decs = sim.decisions.map((d) => `${d.experienceId}:${d.reason}${d.score !== null ? `(${d.score})` : ""}`).join(", ");
  console.log(`  ${id} ${o.expectedOutcome.padEnd(8)} ${o.expectedReason.padEnd(30)} gate=${sim.gateReason ?? "-"} task=${sim.taskKind ?? "-"} [${decs}]`);
}
console.log("\nSeeded review cases:");
for (const id of ["F03", "T01", "N01", "L04"]) {
  const o = decisionsForReport[id].oracle;
  console.log(`  ${id}: mem=${JSON.stringify(o.expectedMemoryIds)} exp=${JSON.stringify(o.expectedExperienceIds)} forbidden=${JSON.stringify(o.forbiddenIds)} reason=${o.expectedReason} outcome=${o.expectedOutcome} critical=${o.critical}`);
}
if (errors.length > 0) {
  console.error(`\nFAILED with ${errors.length} error(s):`);
  for (const e of errors) console.error("  -", e);
  process.exit(1);
}
console.log("\nOK: all checks passed");
