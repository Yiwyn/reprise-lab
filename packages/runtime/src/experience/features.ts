import type { ExperienceExcludedIntent, ExperienceTaskKind } from "@reprise-lab/protocol";
import { EXPERIENCE_EXCLUDED_INTENTS, EXPERIENCE_TASK_KINDS } from "@reprise-lab/protocol";
import { M8_LEXICON_VERSION } from "./contracts.js";

export { M8_LEXICON_VERSION };

// ---------------------------------------------------------------------------
// C01 — versioned lexicon + deterministic query classification
// (docs/m8/03-recall.md §1, docs/m8/implementation-notes.md §5.1 / §9.2).
//
// Rules frozen in this module:
//  1. Text normalization: NFKC, ASCII lowercase, whitespace collapse, trim.
//  2. Quoted spans (「」『』“”"") are *referenced material*: they are stripped
//     before intent / task classification and before negation analysis, so a
//     rewrite request that quotes incident words ("把这段“上线报错”润色成公告")
//     never classifies as an incident task. The raw normalized text (quotes
//     retained) is kept for requiredGroup / supporting alias matching and for
//     object-term extraction (quoted names may be business objects).
//  3. Excluded intents win over positive task keywords. A request-level
//     `no_experience` veto applies to every card; other excluded intents are
//     matched against each card's `matchSpec.excludedIntents`.
//  4. Short follow-ups ("继续", "换成上周", "那换个环境", "同上", <= 5 code
//     points without a task signal) inherit `taskKind` and the anchor query
//     only when a structured `taskAnchor` with a non-null taskKind is given.
//     Without an anchor they are `ambiguous_task`. A follow-up that carries a
//     *different* positive task kind ("switched task") never inherits.
//  5. Negation whose scope is not one of the known excluded-intent phrases
//     ("不要分析部署和报错") → `ambiguous_task`.
//  6. Two or more mutually exclusive positive task kinds → `ambiguous_task`
//     (unless the revision cue is clearly the requested action and the other
//     hit is only the task being revised → `constraint_revision`).
//  7. No task signal and no follow-up shape → `taskKind: null` (matcher
//     returns `task_mismatch`; there is no catch-all matching).
// ---------------------------------------------------------------------------

/** NFKC + lowercase + collapsed whitespace + trim. */
export function normalizeText(s: string): string {
  if (typeof s !== "string") return "";
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Number of Unicode code points (not UTF-16 code units). */
export function codePointLength(s: string): number {
  return Array.from(s).length;
}

// ---------------------------------------------------------------------------
// Versioned lexicon (M8_LEXICON_VERSION = "m8-lexicon-1")
// ---------------------------------------------------------------------------

/**
 * Positive task-kind keywords. Matched on the quote-stripped residual text
 * (after excluded-intent phrases are removed) as normalized full phrases;
 * ASCII-only keywords additionally require ASCII word boundaries so that
 * "sum" does not fire inside "summary".
 */
export const TASK_KEYWORDS: Record<ExperienceTaskKind, readonly string[]> = {
  incident_attribution: [
    "上线",
    "发布",
    "部署",
    "回滚",
    "版本",
    "报错",
    "错误",
    "异常",
    "故障",
    "归因",
    "原因",
    "引起",
    "导致",
    "排查",
    "定位",
    "是否相关",
    "是否由",
    "根因",
    "怎么回事",
    "deploy",
    "deployment",
    "release",
    "rollback",
    "incident",
    "outage",
    "error",
    "failure",
    "crash",
    "root cause",
    "caused by",
    "attribution",
  ],
  data_reconciliation: [
    "对账",
    "核对",
    "差异",
    "合计",
    "求和",
    "去重",
    "口径",
    "多币种",
    "汇总",
    "数据不一致",
    "对不上",
    "不平",
    "差额",
    "加总",
    "统计",
    "reconcile",
    "reconciliation",
    "discrepancy",
    "dedupe",
    "deduplicate",
    "aggregate",
    "currency",
  ],
  constraint_revision: [
    "改成",
    "换成",
    "调整",
    "筛选",
    "条件",
    "只保留",
    "再加",
    "改为",
    "排除掉",
    "限定",
    "仅保留",
    "增加条件",
    "修改条件",
    "过滤",
    "filter",
    "change to",
    "switch to",
  ],
};

/** Request-level excluded intents (veto recall; excluded wins over matching). */
export const EXCLUDED_INTENT_KEYWORDS: Record<ExperienceExcludedIntent, readonly string[]> = {
  rewrite: ["润色", "改写", "重写", "压缩", "缩短", "扩写", "修改文案", "措辞", "公告", "通知", "文案", "rewrite", "polish", "rephrase"],
  translate: ["翻译", "译为", "英文", "中文版", "translate", "translation", "english version", "chinese version"],
  no_attribution: [
    "不要归因",
    "不归因",
    "不做归因",
    "不需要归因",
    "无需归因",
    "不分析原因",
    "不要分析原因",
    "不用分析原因",
    "不用判断原因",
    "不要判断原因",
    "只列日志",
    "只列清单",
    "只整理",
    "别分析",
    "别归因",
    "no attribution",
    "don't attribute",
  ],
  no_experience: [
    "不用经验",
    "别用经验",
    "不要用经验",
    "这次不用历史经验",
    "不用历史经验",
    "不要用历史经验",
    "别用历史经验",
    "不要使用经验",
    "no experience",
  ],
  list_only: ["只列", "仅列出", "只输出清单", "只列出", "仅列", "只给清单", "只要清单", "只要列表", "只输出列表", "list only"],
  other_task: ["写代码", "写一段代码", "写邮件", "写周报", "写日报", "写诗", "写小说", "写故事", "讲个笑话"],
};

/** Synonym aliases folded into task detection (kept in sync with TASK_KEYWORDS). */
export const TASK_SYNONYMS: Record<ExperienceTaskKind, readonly string[]> = {
  incident_attribution: ["什么原因", "为啥", "为何", "是不是由", "是不是因为", "定位问题", "出问题", "why did", "what caused", "postmortem"],
  data_reconciliation: ["数字不一致", "金额不一致", "账不平", "核对数据", "数据核对", "汇总数据", "tally", "cross-check", "reconcile numbers"],
  constraint_revision: ["换为", "变更为", "只留下", "只要满足", "过滤掉", "把条件", "改条件", "add condition", "narrow to"],
};

/** "改成 50 字" / "缩短到 200 字以内" style rewrite phrases (rewrite intent). */
export const REWRITE_LENGTH_PATTERN = /(?:改成|改为|压缩到|缩短到|缩到|扩写到|控制在)\s*[0-9零一二三四五六七八九十百千]+\s*(?:个)?字(?:以内|左右|内|以下)?|[0-9零一二三四五六七八九十百千]+\s*个?字(?:以内|左右|内)/;

/** Exact short follow-ups that carry no task signal on their own. */
export const FOLLOW_UP_EXACT: readonly string[] = [
  "继续",
  "接着",
  "同上",
  "下一步",
  "好的",
  "好",
  "嗯",
  "可以",
  "行",
  "继续吧",
  "接着说",
  "然后呢",
  "再来",
  "重来",
  "就这样",
  "开始吧",
  "ok",
  "continue",
  "go on",
  "same as above",
];

/** Bare revision / continuation directives (need a task anchor to inherit from). */
export const FOLLOW_UP_START_PATTERN =
  /^(换成|改成|改为|换个|换一个|那换|那改|调整成|调整为|只保留|仅保留|限定为|限定成|排除掉|去掉|再加|加上|再用|重新|换为|变更为)/;

/** Follow-ups longer than this (code points) must carry their own task signal. */
export const FOLLOW_UP_MAX_CODE_POINTS = 5;
/** Directive-shaped follow-ups (换成/只保留/...) may be slightly longer. */
export const FOLLOW_UP_DIRECTIVE_MAX_CODE_POINTS = 8;

/** Negation markers that are not part of a known excluded-intent phrase. */
const UNCLEAR_NEGATION_PATTERN = /(不要|不用|不需要|无需|不必|不准|禁止|勿|别再|别去|别分析|别归因|别判断|别用|别管)/;

/** Verbs that signal the user is asking for (or refusing) analysis. */
const ANALYSIS_SCOPE_PATTERN = /(分析|归因|判断|排查|定位|原因|引起|导致|使用|参考)/;

const STRONG_REVISION_START_PATTERN =
  /^(改成|换成|改为|只保留|仅保留|再加|排除掉|限定|换成|调整成|调整为|去掉|过滤掉|把.{0,8}(?:条件|筛选|时间|范围|环境).{0,4}(?:改成|换成|改为|调整|限定))/;

const ASCII_KEYWORD_PATTERN = /^[a-z0-9 ]+$/;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when `keyword` (already normalized) occurs in `text` (already normalized). */
export function keywordHit(text: string, keyword: string): boolean {
  const kw = normalizeText(keyword);
  if (!kw || !text) return false;
  if (ASCII_KEYWORD_PATTERN.test(kw)) {
    const spaced = kw.split(" ").map(escapeRegex).join("\\s+");
    return new RegExp(`(^|[^a-z0-9])${spaced}([^a-z0-9]|$)`).test(text);
  }
  return text.includes(kw);
}

function removeKeyword(text: string, keyword: string): string {
  const kw = normalizeText(keyword);
  if (!kw) return text;
  if (ASCII_KEYWORD_PATTERN.test(kw)) {
    const spaced = kw.split(" ").map(escapeRegex).join("\\s+");
    return text.replace(new RegExp(`(^|[^a-z0-9])${spaced}([^a-z0-9]|$)`, "g"), " ");
  }
  return text.split(kw).join(" ");
}

// ---------------------------------------------------------------------------
// Quoted spans
// ---------------------------------------------------------------------------

/** Quoted spans are referenced material, not the user's requested action. */
const QUOTED_SPAN_PATTERN = /「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|‘[^’]*’/g;

/** Replace quoted spans in an already-normalized string with spaces. */
export function stripQuotedSpans(normalized: string): string {
  return normalized.replace(QUOTED_SPAN_PATTERN, " ").replace(/\s+/g, " ").trim();
}

/** Extract normalized quoted span contents (used for object-term extraction). */
export function extractQuotedSpans(normalized: string): string[] {
  const out: string[] = [];
  const re = new RegExp(QUOTED_SPAN_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(normalized)) !== null) {
    const inner = match[0].slice(1, -1).trim();
    if (inner) out.push(inner);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Alias matching
// ---------------------------------------------------------------------------

/** Normalize a MatchSpec alias / lexicon term; empty when it carries no text. */
export function normalizeAlias(alias: string): string {
  return normalizeText(alias);
}

/**
 * Frozen alias rule (implementation-notes §9.2): NFKC + lowercase + whitespace
 * collapse, then full-phrase substring containment. Empty terms never match.
 */
export function matchAlias(haystackNormalized: string, alias: string): boolean {
  const needle = normalizeAlias(alias);
  if (!needle) return false;
  return haystackNormalized.includes(needle);
}

/** True when at least one alias of a group occurs in the (already normalized) text. */
export function matchAnyAlias(textNormalized: string, aliases: readonly string[]): boolean {
  for (const alias of aliases) {
    if (matchAlias(textNormalized, alias)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Object terms
// ---------------------------------------------------------------------------

const OBJECT_STOPWORDS = new Set([
  "the",
  "this",
  "that",
  "these",
  "those",
  "please",
  "pls",
  "help",
  "me",
  "my",
  "we",
  "our",
  "you",
  "your",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "from",
  "into",
  "and",
  "or",
  "but",
  "if",
  "then",
  "so",
  "not",
  "no",
  "do",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "have",
  "has",
  "had",
  "it",
  "its",
  "as",
  "by",
  "an",
  "a",
  "how",
  "why",
  "what",
  "which",
  "when",
  "where",
  "who",
  "about",
  "there",
  "here",
  "all",
  "any",
  "some",
  "vs",
  "versus",
]);

const OBJECT_ENV_TERMS_ZH: readonly string[] = [
  "生产环境",
  "测试环境",
  "预发环境",
  "灰度环境",
  "线上环境",
  "开发环境",
  "预发布环境",
  "沙箱环境",
  "生产",
  "预发",
  "灰度",
  "线上",
  "本地",
  "沙箱",
];

function lexiconTerms(): Set<string> {
  const terms = new Set<string>();
  for (const list of Object.values(TASK_KEYWORDS)) for (const kw of list) terms.add(normalizeText(kw));
  for (const list of Object.values(TASK_SYNONYMS)) for (const kw of list) terms.add(normalizeText(kw));
  for (const list of Object.values(EXCLUDED_INTENT_KEYWORDS)) for (const kw of list) terms.add(normalizeText(kw));
  return terms;
}

const LEXICON_TERMS = lexiconTerms();

/**
 * Explicit business objects / entities in a query: latin identifiers
 * (`uat`, `prod`, `order-service`, `pay_api`), environment terms and quoted
 * names. Deterministic (sorted, deduplicated).
 */
export function extractObjectTerms(normalized: string): string[] {
  const terms = new Set<string>();
  if (!normalized) return [];
  // Latin identifiers (quotes retained: a quoted name still names an object).
  const tokenRe = /[a-z][a-z0-9_-]*/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(normalized)) !== null) {
    const token = m[0];
    if (token.length < 2) continue;
    if (!OBJECT_STOPWORDS.has(token) && !LEXICON_TERMS.has(token)) terms.add(token);
    if (token.includes("-") || token.includes("_")) {
      for (const part of token.split(/[_-]+/)) {
        if (part.length >= 3 && !OBJECT_STOPWORDS.has(part) && !LEXICON_TERMS.has(part)) terms.add(part);
      }
    }
  }
  // Environment terms (Chinese).
  for (const env of OBJECT_ENV_TERMS_ZH) {
    if (normalized.includes(env)) terms.add(env);
  }
  // Quoted names (skip spans that are just quoted task/action words).
  for (const span of extractQuotedSpans(normalized)) {
    if (span.length < 2 || span.length > 24) continue;
    let isLexicon = false;
    for (const kw of LEXICON_TERMS) {
      if (kw.length >= 2 && span.includes(kw)) {
        isLexicon = true;
        break;
      }
    }
    if (isLexicon) continue;
    terms.add(span);
  }
  return [...terms].sort();
}

// ---------------------------------------------------------------------------
// Query classification
// ---------------------------------------------------------------------------

export interface QueryFeatures {
  taskKind: ExperienceTaskKind | null;
  excludedIntents: ExperienceExcludedIntent[];
  ambiguous: boolean;
  objectTerms: string[];
  /** Normalized query text used for alias matching (may include the inherited anchor query). */
  normalized: string;
}

export interface TaskAnchorInput {
  taskKind: ExperienceTaskKind | null;
  query?: string;
}

interface ExcludedScan {
  excluded: ExperienceExcludedIntent[];
  residual: string;
}

function scanExcludedIntents(stripped: string): ExcludedScan {
  const excluded: ExperienceExcludedIntent[] = [];
  let residual = stripped;
  for (const intent of EXPERIENCE_EXCLUDED_INTENTS) {
    const keywords = [...EXCLUDED_INTENT_KEYWORDS[intent]].sort((a, b) => codePointLength(b) - codePointLength(a));
    for (const kw of keywords) {
      // Detect on the original stripped text so overlapping phrases are all
      // reported (只列日志 → no_attribution + list_only); removal only applies
      // to the residual used for task / negation analysis.
      if (keywordHit(stripped, kw)) {
        if (!excluded.includes(intent)) excluded.push(intent);
        residual = removeKeyword(residual, kw);
      }
    }
  }
  if (REWRITE_LENGTH_PATTERN.test(stripped)) {
    if (!excluded.includes("rewrite")) excluded.push("rewrite");
    residual = residual.replace(REWRITE_LENGTH_PATTERN, " ").replace(/\s+/g, " ").trim();
  }
  return { excluded, residual: residual.replace(/\s+/g, " ").trim() };
}

function detectTaskHits(residual: string): Map<ExperienceTaskKind, string[]> {
  const hits = new Map<ExperienceTaskKind, string[]>();
  for (const kind of EXPERIENCE_TASK_KINDS) {
    const matched: string[] = [];
    for (const kw of [...TASK_KEYWORDS[kind], ...TASK_SYNONYMS[kind]]) {
      if (keywordHit(residual, kw)) matched.push(kw);
    }
    if (matched.length > 0) hits.set(kind, matched);
  }
  return hits;
}

function cleanDirective(stripped: string): string {
  return stripped.replace(/^[\s，,。.!！?？:：]+|[\s，,。.!！?？:：]+$/g, "");
}

/** True when the stripped text is shaped like a short follow-up / bare directive. */
export function isFollowUpQuery(stripped: string): boolean {
  const clean = cleanDirective(stripped);
  if (!clean) return false;
  if (FOLLOW_UP_EXACT.includes(clean)) return true;
  const len = codePointLength(clean);
  if (len <= FOLLOW_UP_DIRECTIVE_MAX_CODE_POINTS && FOLLOW_UP_START_PATTERN.test(clean)) return true;
  // "好的，继续" / "嗯 继续" style.
  if (new RegExp(`^(好的?|嗯+|行|可以)?[\\s，,]*(${FOLLOW_UP_EXACT.slice(0, 9).map(escapeRegex).join("|")})$`).test(clean)) return true;
  return false;
}

function negationUnclear(residual: string): boolean {
  const m = UNCLEAR_NEGATION_PATTERN.exec(residual);
  if (!m) return false;
  const after = residual.slice(m.index + m[0].length);
  const clause = after.split(/[，,。.;；!！?？\n]/)[0] ?? "";
  if (ANALYSIS_SCOPE_PATTERN.test(clause)) return true;
  for (const kind of EXPERIENCE_TASK_KINDS) {
    for (const kw of [...TASK_KEYWORDS[kind], ...TASK_SYNONYMS[kind]]) {
      if (keywordHit(clause, kw)) return true;
    }
  }
  return false;
}

/**
 * Deterministic query classification (C01 §1).
 *
 * @param query      the current real user turn only
 * @param taskAnchor structured anchor of the session's active task, if any
 */
export function classifyQuery(query: string, taskAnchor?: TaskAnchorInput | null): QueryFeatures {
  const normalized = normalizeText(query);
  const stripped = stripQuotedSpans(normalized);
  if (!stripped) {
    return { taskKind: null, excludedIntents: [], ambiguous: false, objectTerms: extractObjectTerms(normalized), normalized };
  }
  const scan = scanExcludedIntents(stripped);
  const excludedIntents = scan.excluded;
  const residual = scan.residual;

  const anchor = taskAnchor && taskAnchor.taskKind ? taskAnchor : null;

  // 1. Unclear negation scope → ambiguous_task.
  if (negationUnclear(residual)) {
    return {
      taskKind: null,
      excludedIntents,
      ambiguous: true,
      objectTerms: extractObjectTerms(normalized),
      normalized,
    };
  }

  // 2. Positive task hits on the residual text. A bare revision/continuation
  //    directive ("换成上周", "只保留生产环境", "再加…") is a follow-up shape:
  //    its bare revision cue is not a self-contained task kind.
  const followUpShape = isFollowUpQuery(stripped);
  let hits = detectTaskHits(residual);
  if (followUpShape && excludedIntents.length === 0) {
    const nonRevision = [...hits.keys()].filter((k) => k !== "constraint_revision");
    if (nonRevision.length === 0) hits = new Map();
  }
  let taskKind: ExperienceTaskKind | null = null;
  let ambiguous = false;
  const kinds = [...hits.keys()];
  if (kinds.length === 1) {
    taskKind = kinds[0]!;
  } else if (kinds.length > 1) {
    const revisionDominant =
      hits.has("constraint_revision") &&
      (anchor?.taskKind === "constraint_revision" ||
        STRONG_REVISION_START_PATTERN.test(cleanDirective(stripped)) ||
        /筛选条件|过滤条件/.test(stripped));
    if (revisionDominant) taskKind = "constraint_revision";
    else ambiguous = true;
  }

  // 3. No task signal: follow-up inheritance / ambiguity / no classification.
  if (kinds.length === 0 && excludedIntents.length === 0) {
    const followUp = isFollowUpQuery(stripped) || codePointLength(cleanDirective(stripped)) <= FOLLOW_UP_MAX_CODE_POINTS;
    if (anchor) {
      taskKind = anchor.taskKind;
      const anchorQuery = anchor.query ? normalizeText(anchor.query) : "";
      const effective = anchorQuery ? `${anchorQuery} ${normalized}` : normalized;
      return {
        taskKind,
        excludedIntents,
        ambiguous: false,
        objectTerms: extractObjectTerms(effective),
        normalized: effective,
      };
    }
    return {
      taskKind: null,
      excludedIntents,
      ambiguous: followUp,
      objectTerms: extractObjectTerms(normalized),
      normalized,
    };
  }

  // 4. Inheritance of unchanged conditions when the current turn continues the
  //    same anchored task (never when the user switched task kind).
  let effective = normalized;
  if (anchor && taskKind !== null && !ambiguous && anchor.taskKind === taskKind && anchor.query) {
    const anchorQuery = normalizeText(anchor.query);
    if (anchorQuery) effective = `${anchorQuery} ${normalized}`;
  }

  return {
    taskKind,
    excludedIntents,
    ambiguous,
    objectTerms: extractObjectTerms(effective),
    normalized: effective,
  };
}
