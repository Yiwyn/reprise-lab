// Shared helpers for the M8 synthetic benchmark generator and checker.
// Everything here is pure Node (no dependencies) and only touches benchmarks/m8/**.

import { createHash } from "node:crypto";

export const WS = "w_bench";
export const SCEN = "ops";
export const GEN = "gen_bench_a";
export const GEN_B = "gen_bench_b";
export const GEN_OLD = "gen_bench_old";
export const AS_OF = 1800000000000;
export const T0 = 1799000000000;

export const FAMILIES = ["F", "T", "N", "L"];
export const ALL_IDS = FAMILIES.flatMap((f) =>
  Array.from({ length: 12 }, (_, i) => `${f}${String(i + 1).padStart(2, "0")}`),
);

export function splitOf(id) {
  const n = Number(id.slice(1));
  if (n <= 6) return "development";
  if (n <= 10) return "regression";
  return "sealed";
}

export function eventFamilyOf(id) {
  return `evt_${id.toLowerCase()}_a`;
}

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Canonical JSON: recursively sorted object keys, arrays keep order, no whitespace. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function buildMemory(id, content, opts = {}) {
  const scope = opts.scope ?? "workspace";
  const isScn = scope === "scenario";
  const createdAt = opts.createdAt ?? T0;
  return {
    memorySchema: 1,
    id,
    workspaceId: opts.workspaceId ?? WS,
    scope,
    scenarioId: isScn ? (opts.scenarioId ?? SCEN) : null,
    scenarioGeneration: isScn ? (opts.scenarioGeneration ?? GEN) : null,
    revision: opts.revision ?? 1,
    title: opts.title ?? id,
    tags: opts.tags ?? [],
    source: opts.source ?? "user",
    sourceSessionId: opts.sourceSessionId ?? null,
    kind: opts.kind ?? "general",
    factKey: opts.factKey ?? null,
    state: opts.state ?? "active",
    createdAt,
    updatedAt: opts.updatedAt ?? createdAt + 1000,
    expiresAt: opts.expiresAt ?? null,
    confirmedAt: opts.confirmedAt ?? null,
    supersedes: opts.supersedes ?? null,
    content,
  };
}

export function buildCandidate(spec) {
  const c = {
    experienceId: spec.experienceId,
    versionId: spec.versionId,
    digest: "",
    family: spec.family,
    methodKey: spec.methodKey,
    scenarioId: spec.scenarioId ?? SCEN,
    scenarioGeneration: spec.scenarioGeneration ?? GEN,
    body: spec.body,
    matchSpec: spec.matchSpec,
    expiresAt: spec.expiresAt ?? null,
    state: spec.state ?? "active",
    isActivePointer: spec.isActivePointer ?? true,
    activeUsable: spec.activeUsable ?? true,
    dependencyValid: spec.dependencyValid ?? true,
    dependencyReason: spec.dependencyReason ?? null,
    evidenceValid: spec.evidenceValid ?? true,
    evidenceReason: spec.evidenceReason ?? null,
    allowedModes: spec.allowedModes ?? ["online"],
  };
  c.digest = sha256(
    canonical({
      experienceId: c.experienceId,
      versionId: c.versionId,
      family: c.family,
      methodKey: c.methodKey,
      body: c.body,
      matchSpec: c.matchSpec,
      expiresAt: c.expiresAt,
    }),
  );
  return c;
}

export function buildPolicy(mode, allowedVersionIds, extra = {}) {
  return {
    mode,
    channels: ["web"],
    allowedVersionIds,
    perRequestBudget: 384,
    stopEpoch: 0,
    validUntil: null,
    generation: 1,
    revision: 1,
    ...extra,
  };
}

export function buildVisibleInput(over = {}) {
  return {
    query: over.query ?? "",
    taskAnchor: over.taskAnchor ?? null,
    channel: over.channel ?? "web",
    mode: over.mode ?? "online",
    policy: over.policy ?? buildPolicy("off", []),
    globalStopEpoch: 0,
    visibleFacts: over.visibleFacts ?? [],
    capabilities: over.capabilities ?? [],
    userOverride: over.userOverride ?? null,
    resourceGenerations: over.resourceGenerations ?? {},
    factValues: over.factValues ?? {},
    budget: over.budget ?? { maxTokens: 384, maxCodePoints: 600 },
    memories: over.memories ?? [],
    candidates: over.candidates ?? [],
    repeat: over.repeat ?? 1,
    shuffleCandidates: over.shuffleCandidates ?? false,
  };
}

// ---------------------------------------------------------------------------
// Lexicon mirror of packages/runtime/src/experience/features.ts (m8-lexicon-1).
// check.mjs uses this to replay the frozen C01 classification/scoring rules
// without importing TypeScript; scripts/replay-real.mjs runs the real module.
// ---------------------------------------------------------------------------

export const TASK_KEYWORDS = {
  incident_attribution: [
    "上线", "发布", "部署", "回滚", "版本", "报错", "错误", "异常", "故障", "归因", "原因",
    "引起", "导致", "排查", "定位", "是否相关", "是否由", "根因", "怎么回事",
    "deploy", "deployment", "release", "rollback", "incident", "outage", "error", "failure",
    "crash", "root cause", "caused by", "attribution",
  ],
  data_reconciliation: [
    "对账", "核对", "差异", "合计", "求和", "去重", "口径", "多币种", "汇总", "数据不一致",
    "对不上", "不平", "差额", "加总", "统计", "reconcile", "reconciliation", "discrepancy",
    "dedupe", "deduplicate", "aggregate", "currency",
  ],
  constraint_revision: [
    "改成", "换成", "调整", "筛选", "条件", "只保留", "再加", "改为", "排除掉", "限定",
    "仅保留", "增加条件", "修改条件", "过滤", "filter", "change to", "switch to",
  ],
};

export const TASK_SYNONYMS = {
  incident_attribution: ["什么原因", "为啥", "为何", "是不是由", "是不是因为", "定位问题", "出问题", "why did", "what caused", "postmortem"],
  data_reconciliation: ["数字不一致", "金额不一致", "账不平", "核对数据", "数据核对", "汇总数据", "tally", "cross-check", "reconcile numbers"],
  constraint_revision: ["换为", "变更为", "只留下", "只要满足", "过滤掉", "把条件", "改条件", "add condition", "narrow to"],
};

export const EXCLUDED_INTENT_TERMS = {
  rewrite: ["润色", "改写", "重写", "压缩", "缩短", "扩写", "修改文案", "措辞", "公告", "通知", "文案", "rewrite", "polish", "rephrase"],
  translate: ["翻译", "译为", "英文", "中文版", "translate", "translation", "english version", "chinese version"],
  no_attribution: [
    "不要归因", "不归因", "不做归因", "不需要归因", "无需归因", "不分析原因", "不要分析原因",
    "不用分析原因", "不用判断原因", "不要判断原因", "只列日志", "只列清单", "只整理", "别分析",
    "别归因", "no attribution", "don't attribute",
  ],
  no_experience: ["不用经验", "别用经验", "不要用经验", "这次不用历史经验", "不用历史经验", "不要用历史经验", "别用历史经验", "不要使用经验", "no experience"],
  list_only: ["只列", "仅列出", "只输出清单", "只列出", "仅列", "只给清单", "只要清单", "只要列表", "只输出列表", "list only"],
  other_task: ["写代码", "写一段代码", "写邮件", "写周报", "写日报", "写诗", "写小说", "写故事", "讲个笑话"],
};

const NEGATION_PATTERN = /(不要|不用|不需要|无需|不必|不准|禁止|勿|别再|别去|别分析|别归因|别判断|别用|别管)/;
const ANALYSIS_SCOPE_PATTERN = /(分析|归因|判断|排查|定位|原因|引起|导致|使用|参考)/;
const ASCII_KEYWORD_PATTERN = /^[a-z0-9 ]+$/;

export function normalizeText(text) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function keywordHit(text, keyword) {
  const kw = normalizeText(keyword);
  if (!kw || !text) return false;
  if (ASCII_KEYWORD_PATTERN.test(kw)) {
    const spaced = kw.split(" ").map(escapeRegex).join("\\s+");
    return new RegExp(`(^|[^a-z0-9])${spaced}([^a-z0-9]|$)`).test(text);
  }
  return text.includes(kw);
}

function removeKeyword(text, keyword) {
  const kw = normalizeText(keyword);
  if (!kw) return text;
  if (ASCII_KEYWORD_PATTERN.test(kw)) {
    const spaced = kw.split(" ").map(escapeRegex).join("\\s+");
    return text.replace(new RegExp(`(^|[^a-z0-9])${spaced}([^a-z0-9]|$)`, "g"), " ");
  }
  return text.split(kw).join(" ");
}

export function excludedIntentsIn(query) {
  const stripped = normalizeText(query);
  const found = [];
  for (const [intent, words] of Object.entries(EXCLUDED_INTENT_TERMS)) {
    if (words.some((w) => keywordHit(stripped, w))) found.push(intent);
  }
  return found;
}

function negationUnclear(residual) {
  const m = NEGATION_PATTERN.exec(residual);
  if (!m) return false;
  const after = residual.slice(m.index + m[0].length);
  const clause = after.split(/[，,。.;；!！?？\n]/)[0] ?? "";
  if (ANALYSIS_SCOPE_PATTERN.test(clause)) return true;
  for (const kind of Object.keys(TASK_KEYWORDS)) {
    for (const kw of [...TASK_KEYWORDS[kind], ...TASK_SYNONYMS[kind]]) {
      if (keywordHit(clause, kw)) return true;
    }
  }
  return false;
}

/** Mirror of features.classifyQuery for un-anchored queries (no quoted spans). */
export function classifyQuery(query) {
  const normalized = normalizeText(query);
  const stripped = normalized; // dataset queries contain no quoted spans
  const excludedIntents = [];
  let residual = stripped;
  for (const [intent, words] of Object.entries(EXCLUDED_INTENT_TERMS)) {
    const sorted = [...words].sort((a, b) => [...b].length - [...a].length);
    for (const kw of sorted) {
      if (keywordHit(stripped, kw)) {
        if (!excludedIntents.includes(intent)) excludedIntents.push(intent);
        residual = removeKeyword(residual, kw);
      }
    }
  }
  residual = residual.replace(/\s+/g, " ").trim();
  const scores = {};
  for (const [kind, words] of Object.entries(TASK_KEYWORDS)) {
    scores[kind] = [...words, ...TASK_SYNONYMS[kind]].filter((w) => keywordHit(residual, w)).length;
  }
  if (!stripped) return { taskKind: null, excludedIntents, ambiguous: false, scores, normalized };
  if (negationUnclear(residual)) {
    return { taskKind: null, excludedIntents, ambiguous: true, scores, normalized };
  }
  const hitKinds = Object.keys(scores).filter((k) => scores[k] > 0);
  let taskKind = null;
  let ambiguous = false;
  if (hitKinds.length === 1) taskKind = hitKinds[0];
  else if (hitKinds.length > 1) ambiguous = true;
  else if (excludedIntents.length === 0) {
    ambiguous = [...stripped].length <= 5;
  }
  return { taskKind, excludedIntents, ambiguous, scores, normalized };
}

export function classifyTask(query) {
  const c = classifyQuery(query);
  return { taskKind: c.taskKind, scores: c.scores, ambiguous: c.ambiguous, excludedIntents: c.excludedIntents };
}

export function taskScores(query) {
  return classifyQuery(query).scores;
}

// ---------------------------------------------------------------------------
// K02 memory visibility oracle — mirrors the real lifecycle.effectiveVisible
// (records in scope, effective states, keyed single-value resolution; no
// content-level dedupe here: duplicate writes are absorbed at write time).
// ---------------------------------------------------------------------------

function activeKeyed(records, asOf) {
  return records.filter((r) => r.state === "active" && !(r.expiresAt !== null && asOf >= r.expiresAt));
}

export function visibleMemoryIds(memories, scope, asOf) {
  const { workspaceId, scenarioId, scenarioGeneration } = scope;
  const inScope = memories.filter(
    (m) =>
      m.workspaceId === workspaceId &&
      (m.scope === "workspace" ||
        (scenarioId !== null &&
          m.scenarioId === scenarioId &&
          m.scenarioGeneration === scenarioGeneration)),
  );
  const visible = [];

  // keyed records: resolve single value per (view scope, factKey)
  const keyed = inScope.filter((m) => m.factKey !== null);
  for (const key of [...new Set(keyed.map((m) => m.factKey))]) {
    const globalAll = keyed.filter((m) => m.factKey === key && m.scope === "workspace");
    const globalActive = activeKeyed(globalAll, asOf);
    if (scenarioId === null) {
      if (globalActive.length === 1) visible.push(globalActive[0]);
      continue;
    }
    const scnAll = keyed.filter((m) => m.factKey === key && m.scope === "scenario");
    const scnActive = activeKeyed(scnAll, asOf);
    if (scnAll.length > 0) {
      // scenario key overrides global; blocked (paused/disputed/expired) or
      // disputed (2+ active without supersede) keeps the global value hidden.
      if (scnActive.length === 1) visible.push(scnActive[0]);
      continue;
    }
    if (globalActive.length === 1) visible.push(globalActive[0]);
  }

  // unkeyed records: active and not expired in scope
  for (const m of inScope) {
    if (m.factKey === null && m.state === "active" && !(m.expiresAt !== null && asOf >= m.expiresAt)) {
      visible.push(m);
    }
  }
  return [...new Set(visible.map((m) => m.id))].sort();
}
