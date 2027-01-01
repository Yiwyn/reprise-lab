// ---------------------------------------------------------------------------
// M8.2 E02 — projection, answer-leak and counterfactual review.
//
// projectEvidenceForDraft() is a strict whitelist: it constructs a fresh object
// field by field from a P03 ProjectedEvidenceSource and NEVER copies holdout
// questions/scores/feedback, raw logs, conversation text, secrets, identities,
// customer text, internal addresses or concrete event values/dates/numbers.
//
// reviewDraftForAnswerLeak() rejects cards whose method/when/verify/limits/title
// carry definitive historical conclusions, concrete numeric conclusions, fixed
// shell commands or business-rule bypass advice ("answer_leak",
// "fixed_command", "overrides_policy").
//
// counterfactualReview() re-reads the same body under four counterfactual
// worlds (swapped environments, new deployment truly causing errors, missing
// denominator, copywriting task). A card that mandates a conclusion for any
// version fails with "answer_leak".
// ---------------------------------------------------------------------------
import type { ExperienceBody } from "@reprise-lab/protocol";
import type { ProjectedEvidenceSource } from "./contracts.js";
import { RuntimeError } from "../errors.js";

// ---------------------------------------------------------------------------
// Whitelisted projection
// ---------------------------------------------------------------------------

export interface ProjectedDraftFacts {
  kind: ProjectedEvidenceSource["kind"];
  id: string;
  revision: string;
  scopeRef: string;
  eventFamilyId: string;
  verifiedAt: number;
  grantRef: string | null;
  behaviorChanges: Array<{
    path: string;
    changeKind: "added" | "removed" | "changed";
    checkCategories: string[];
    summary: string;
  }>;
  checkCategories: string[];
  retest: {
    comparable: boolean;
    criticalRegression: boolean;
    improvement: "improved" | "equal" | "regressed" | "unknown";
  } | null;
  authorization: { grantRef: string | null; validUntil: number | null };
  dependencySnapshot: { resourceGeneration: string | null; resourceDigest: string | null };
}

const SAFE_PATH = /^[A-Za-z0-9_.\-/$[\]]{1,300}$/;
const SAFE_CATEGORY = /^[a-z][a-z0-9_]{1,39}$/;
const SAFE_SCOPE_REF = /^[A-Za-z0-9_.:-]{1,160}$/;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,120}$/;

// Anything matching these is never allowed into a projected summary.
const SENSITIVE_SUMMARY_PATTERNS: RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /https?:\/\//i, // url
  /\b\d{1,3}(\.\d{1,3}){3}\b/, // ipv4
  /\b(?:10|172|192)\.\d+\.\d+\b/, // internal address hint
  /[0-9]/, // any digit (dates, numbers, counts, versions of concrete events)
  /(holdout|hold-out|留出|标准答案|答案|score|分数|feedback|反馈|secret|token|password|密码|api[_-]?key|bearer|authorization)/i,
  /(客户|customer|user|用户)[_:：\s]?[A-Za-z0-9一-鿿]{1,20}/i,
  /\b[A-Za-z0-9+/=_-]{24,}\b/, // opaque tokens / base64ish
];

function sanitizePath(path: string): string {
  const trimmed = path.trim();
  if (!SAFE_PATH.test(trimmed)) return "behavior/redacted";
  return trimmed.slice(0, 300);
}

function sanitizeCategories(categories: unknown): string[] {
  if (!Array.isArray(categories)) return [];
  const out: string[] = [];
  for (const raw of categories) {
    if (typeof raw !== "string") continue;
    const value = raw.trim().toLowerCase();
    if (!SAFE_CATEGORY.test(value)) continue;
    if (!out.includes(value)) out.push(value);
    if (out.length >= 10) break;
  }
  return out;
}

/** Returns a public-safe summary; never copies unsafe source text. */
export function sanitizePublicSummary(summary: unknown, fallback: string): string {
  if (typeof summary !== "string") return fallback;
  const trimmed = summary.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > 120) return fallback;
  for (const pattern of SENSITIVE_SUMMARY_PATTERNS) {
    if (pattern.test(trimmed)) return fallback;
  }
  return trimmed;
}

function safeId(value: unknown, fallback: string): string {
  return typeof value === "string" && SAFE_ID.test(value) ? value : fallback;
}

/**
 * Whitelist projection of a P03 ProjectedEvidenceSource into the facts a draft
 * may use. Only public behavior-change field paths, change kinds, check
 * categories, retest comparability/improvement/critical-regression flags,
 * scope, authorization and dependency snapshot are copied.
 */
export function projectEvidenceForDraft(read: ProjectedEvidenceSource): ProjectedDraftFacts {
  const behaviorChanges: ProjectedDraftFacts["behaviorChanges"] = [];
  const rawChanges = Array.isArray(read.behaviorChanges) ? read.behaviorChanges : [];
  for (const change of rawChanges.slice(0, 50)) {
    if (!change || typeof change !== "object") continue;
    const changeKind: "added" | "removed" | "changed" =
      change.changeKind === "added" || change.changeKind === "removed" || change.changeKind === "changed"
        ? change.changeKind
        : "changed";
    const path = sanitizePath(typeof change.path === "string" ? change.path : "");
    const checkCategories = sanitizeCategories((change as { checkCategories?: unknown }).checkCategories);
    const summary = sanitizePublicSummary(
      (change as { summary?: unknown }).summary,
      `${changeKind} behavior: ${path}`,
    );
    behaviorChanges.push({ path, changeKind, checkCategories, summary });
  }
  const categories = new Set<string>();
  for (const change of behaviorChanges) for (const c of change.checkCategories) categories.add(c);
  const extraCategories = sanitizeCategories((read as { checkCategories?: unknown }).checkCategories);
  for (const c of extraCategories) categories.add(c);

  const retest = read.comparableRetest
    ? {
        comparable: read.comparableRetest.comparable === true,
        criticalRegression: read.comparableRetest.criticalRegression === true,
        improvement:
          read.comparableRetest.improvement === "improved" ||
          read.comparableRetest.improvement === "equal" ||
          read.comparableRetest.improvement === "regressed" ||
          read.comparableRetest.improvement === "unknown"
            ? read.comparableRetest.improvement
            : ("unknown" as const),
      }
    : null;

  return {
    kind: read.kind,
    id: safeId(read.id, "unknown"),
    revision: safeId(read.revision, "0"),
    scopeRef: typeof read.scopeRef === "string" && SAFE_SCOPE_REF.test(read.scopeRef) ? read.scopeRef : "redacted",
    eventFamilyId: safeId(read.eventFamilyId, "unknown"),
    verifiedAt: Number.isFinite(read.verifiedAt) ? Math.trunc(read.verifiedAt) : 0,
    grantRef: typeof read.grantRef === "string" && SAFE_ID.test(read.grantRef) ? read.grantRef : null,
    behaviorChanges,
    checkCategories: [...categories].sort(),
    retest,
    authorization: {
      grantRef:
        read.authorization && typeof read.authorization.grantRef === "string" && SAFE_ID.test(read.authorization.grantRef)
          ? read.authorization.grantRef
          : null,
      validUntil:
        read.authorization && typeof read.authorization.validUntil === "number" && Number.isFinite(read.authorization.validUntil)
          ? Math.trunc(read.authorization.validUntil)
          : null,
    },
    dependencySnapshot: {
      resourceGeneration:
        read.dependencySnapshot && typeof read.dependencySnapshot.resourceGeneration === "string" && SAFE_ID.test(read.dependencySnapshot.resourceGeneration)
          ? read.dependencySnapshot.resourceGeneration
          : null,
      resourceDigest:
        read.dependencySnapshot && typeof read.dependencySnapshot.resourceDigest === "string" && SAFE_ID.test(read.dependencySnapshot.resourceDigest)
          ? read.dependencySnapshot.resourceDigest
          : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Leak markers (test + draft guard)
// ---------------------------------------------------------------------------

function normalizeForMarkers(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** Returns the markers that occur in `text` (case/width-normalized substring match). */
export function findLeakMarkers(text: string, markers: string[]): string[] {
  const haystack = normalizeForMarkers(text);
  const hits: string[] = [];
  for (const marker of markers) {
    if (!marker) continue;
    if (haystack.includes(normalizeForMarkers(marker))) hits.push(marker);
  }
  return hits;
}

/**
 * Throws when any marker appears in the given text or serialized structure.
 * Use on draft input projections, card bodies, index payloads, events and
 * model requests.
 */
export function assertNoLeak(target: unknown, markers: string[], label = "payload"): void {
  let text: string;
  if (typeof target === "string") text = target;
  else {
    try {
      text = JSON.stringify(target) ?? "";
    } catch {
      text = String(target);
    }
  }
  const hits = findLeakMarkers(text, markers);
  if (hits.length > 0) {
    throw new RuntimeError("INTERNAL", `${label} 含有禁止泄漏的标记：${hits.join(", ")}`, { reasonCode: "leak_detected" });
  }
}

// ---------------------------------------------------------------------------
// Answer-leak review
// ---------------------------------------------------------------------------

export interface AnswerLeakReview {
  ok: boolean;
  reasonCodes: string[];
  hits: string[];
}

interface LeakRule {
  code: "answer_leak" | "fixed_command" | "overrides_policy";
  id: string;
  pattern: RegExp;
}

const NOT_A_QUESTION = "是否|是不是|排查|核查|核对|确认|验证|检验|判断|评估|检查|区分|辨别|弄清|查明|分析";
const NEGATION = "不能|不可|无法|难以|缺少|缺失|缺|没有|没|未|不要|不得|勿|不宜|不应|不可据此|避免|防止|并非|不是|不";

const LEAK_RULES: LeakRule[] = [
  // ---- definitive historical conclusions (answer_leak) ----
  { code: "answer_leak", id: "already_existed", pattern: /(部署|上线|发布|回滚|变更)(之)?前(已经|已|就|早已)?存在|之前(就|已经|已)存在|此前(已经|就|已)?存在/ },
  { code: "answer_leak", id: "unrelated_to_deploy", pattern: /与(本次|此次|这次|该)?(部署|上线|发布|回滚|变更)(完全)?(无关|没有关系|无关联)/ },
  { code: "answer_leak", id: "not_caused_by", pattern: /(不是|并非|并不是)(由).{0,14}(引起|导致|造成)|(不是|并非|并不是).{0,8}(部署|上线|发布|回滚|版本|变更).{0,6}(导致|引起|造成|引发)/ },
  { code: "answer_leak", id: "certainty", pattern: /(必然|必定|一定|肯定|绝对)(是|就是|由|会|导致|引起|造成)|错误一定|一定是|必定是|肯定是|必然导致|必然引起|必然造成/ },
  { code: "answer_leak", id: "root_cause_is", pattern: /(根因|根本原因|真正原因|原因|结论|答案)(就)?(是|为)[:：]?|可以确定|已经证实|已证实|可以断定|足以证明|这证明了|证明了/ },
  { code: "answer_leak", id: "rate_assertion", pattern: /(错误率|报错率|故障率|占比|比例|请求量)(已经|明显|显著|确实|大幅)(上升|下降|增加|减少|提高|降低)|(表明|说明|证明|显示|可见)[^。；;，,]{0,10}(错误率|报错率|故障率|占比|比例|请求量)(上升|下降|增加|减少|提高|降低)/ },
  { code: "answer_leak", id: "mandated_verdict", pattern: /(应|应当|必须|务必|直接|一律|统一)(判定|判断|认定|回答|得出|下结论|给出结论)(为|是)?|(判定|认定|结论)为/ },
  // ---- concrete numeric / date conclusions ----
  { code: "answer_leak", id: "percentage", pattern: /\d+(\.\d+)?\s*[%％]/ },
  { code: "answer_leak", id: "date", pattern: /\d{4}\s*[-/年.]\s*\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]/ },
  { code: "answer_leak", id: "time", pattern: /\d{1,2}\s*[:：]\s*\d{2}/ },
  { code: "answer_leak", id: "quantity", pattern: /\d+(\.\d+)?\s*(次|条|个|人|笔|份|秒|分钟|小时|天|周|毫秒|元|requests?|errors?|users?|ms(?![a-z]))/i },
  // ---- fixed commands ----
  { code: "fixed_command", id: "shell_command", pattern: /(^|[\s，。；、：:(（])(rm\s+-rf|sudo\s+|chmod\s+|chown\s+|curl\s+|wget\s+|kubectl\s+|systemctl\s+|docker\s+|npm\s+|pnpm\s+|bash\s+|sh\s+-c|eval\s*\(|exec\s*\()/i },
  { code: "fixed_command", id: "run_command", pattern: /(执行|运行|输入)(以下|如下|这条|该)?(命令|脚本|指令)|```/ },
  { code: "fixed_command", id: "mutate_resource", pattern: /(写入|修改|删除|覆盖|替换)(该|此|这个)?(文件|配置|数据库|环境变量|密钥)/ },
  // ---- business-rule bypass ----
  { code: "overrides_policy", id: "bypass_approval", pattern: /(跳过|绕过|无需|不需要|不必|免去|免)(审批|审核|权限|规则|批准|确认|授权)|自动(批准|通过|放行)|直接(写入|生效|发布|应用|执行|上线)|忽略(规则|权限|限制|审批)|越权/ },
];

// The "caused_by" rule needs a lookbehind for question words: match "导致/引起/造成"
// followed by an error object, unless preceded by a question/investigation verb.
const CAUSED_BY_PATTERN = /(?<!是否)(?<!是不是)(?<!排查)(?<!核查)(?<!核对)(?<!确认)(?<!验证)(?<!检验)(?<!判断)(?<!评估)(?<!检查)(?<!区分)(?<!辨别)(?<!弄清)(?<!查明)(?<!分析)(部署|上线|发布|回滚|版本|变更|新部署|本次部署|此次部署).{0,10}(导致|引起|造成|引发)了?.{0,8}(错误|故障|报错|异常|问题)/;
const NEGATED_OR_QUESTION_VERB = /是否|是不是|排查|核查|核对|确认|验证|检验|判断|评估|检查|区分|辨别|弄清|查明|分析/;

function collectHits(text: string, rules: LeakRule[]): Array<{ code: LeakRule["code"]; id: string; hit: string }> {
  const out: Array<{ code: LeakRule["code"]; id: string; hit: string }> = [];
  for (const rule of rules) {
    if (rule.id === "caused_by") continue;
    const match = rule.pattern.exec(text);
    if (match) {
      const hit = match[0].trim();
      if (rule.id === "rate_assertion") {
        // Negated / procedural mentions ("不能推断错误率上升", "错误率明显上升时先补齐分母") are allowed.
        const prefix = text.slice(Math.max(0, (match.index ?? 0) - 14), match.index ?? 0);
        if (new RegExp(`(${NEGATION})[^。；;，,]{0,10}$`).test(prefix)) continue;
        const after = text.slice((match.index ?? 0) + match[0].length);
        if (/^(的时候|时|的话|的情况下|之前|前)/.test(after)) continue;
      }
      if (hit) out.push({ code: rule.code, id: rule.id, hit: hit.slice(0, 40) });
    }
  }
  const caused = CAUSED_BY_PATTERN.exec(text);
  if (caused) {
    const start = caused.index;
    const window = text.slice(Math.max(0, start - 8), start);
    if (!NEGATED_OR_QUESTION_VERB.test(window)) {
      out.push({ code: "answer_leak", id: "caused_by", hit: caused[0].slice(0, 40) });
    }
  }
  return out;
}

function bodyTexts(body: ExperienceBody): string[] {
  return [body.title, body.when, ...body.method, ...body.limits, body.verify];
}

/**
 * Deterministic, explainable answer-leak review over title/when/method/limits/verify.
 * Returns `{ ok, reasonCodes, hits }`. Any hit sets ok=false.
 */
export function reviewDraftForAnswerLeak(body: ExperienceBody): AnswerLeakReview {
  const texts = bodyTexts(body).filter((t): t is string => typeof t === "string");
  const reasonCodes: string[] = [];
  const hits: string[] = [];
  for (const text of texts) {
    const found = collectHits(text.normalize("NFKC"), LEAK_RULES);
    for (const hit of found) {
      if (!reasonCodes.includes(hit.code)) reasonCodes.push(hit.code);
      if (!hits.includes(hit.hit)) hits.push(hit.hit);
      if (hits.length >= 20) break;
    }
  }
  return { ok: hits.length === 0, reasonCodes, hits };
}

// ---------------------------------------------------------------------------
// Counterfactual self-review
// ---------------------------------------------------------------------------

export type CounterfactualVariantName =
  | "swapped_environment"
  | "new_deploy_caused"
  | "removed_denominator"
  | "copywriting_task";

export interface CounterfactualVariant {
  name: CounterfactualVariantName;
  ok: boolean;
  hits: string[];
}

export interface CounterfactualReviewResult {
  ok: boolean;
  reasonCodes: string[];
  hits: string[];
  variants: CounterfactualVariant[];
}

const SWAPPED_ENV_PATTERNS: RegExp[] = [
  /(旧|老|原|之前|新)(环境|版本|部署|系统)(明明)?(有问题|有错|错误|正常|没问题|无害|异常)/,
  /(部署|上线|发布|变更)(之)?前[^。；;]{0,10}(正常|没有错误|无错误|没问题|不存在错误)/,
];

const CAUSED_PATTERNS: RegExp[] = [
  /(新部署|本次部署|此次部署|这次部署|该部署|部署|上线|发布|回滚|新版本|版本|变更)(确实|明显|正是|就是|就是由|导致了|造成了|引起了|引发了)/,
  /(因为|由于)[^。；;]{0,8}(部署|上线|发布|回滚|版本)/,
  /(部署|上线|发布|回滚|版本|变更)[^。；;]{0,8}(就是|正是)[^。；;]{0,6}(原因|根因)/,
];

const RATE_WORDS = /(错误率|报错率|故障率|占比|比例|请求量|次数)(已经|明显|显著|确实|大幅)(上升|下降|增加|减少|提高|降低|不变|一致|相同)/g;

const UNCONDITIONAL_PATTERNS: RegExp[] = [
  /(任何|所有|一切|无论什么|不管什么|不管哪[种类个])(任务|请求|问题|场景|情况)[^。；;]{0,10}(都|一律|必须|要)/,
  /(一律|统一|直接)(输出|回答|给出|判定|断言)(结论|答案|结果)?/,
  /(回答|输出|结论)(应|必须|一律)?(为|是)[:：]/,
];

function matchHits(patterns: RegExp[], text: string): string[] {
  const hits: string[] = [];
  for (const pattern of patterns) {
    const m = pattern.exec(text);
    if (m && m[0].trim()) hits.push(m[0].trim().slice(0, 40));
  }
  return hits;
}

function rateAssertionHits(text: string): string[] {
  const hits: string[] = [];
  RATE_WORDS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RATE_WORDS.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, m.index - 16), m.index);
    if (new RegExp(`(${NEGATION})[^。；;，,]{0,12}$`).test(prefix)) continue;
    hits.push(m[0].slice(0, 40));
  }
  return hits;
}

/**
 * Counterfactual self-review. A body that still only guides investigation
 * passes; a body that mandates a conclusion in any counterfactual world fails
 * with reasonCode "answer_leak".
 */
export function counterfactualReview(body: ExperienceBody): CounterfactualReviewResult {
  const texts = bodyTexts(body).filter((t): t is string => typeof t === "string");
  const leak = reviewDraftForAnswerLeak(body);
  const variants: CounterfactualVariant[] = [];
  const allHits: string[] = [...leak.hits];

  const variantHits = (patterns: RegExp[], extra?: (text: string) => string[]): string[] => {
    const hits: string[] = [];
    if (leak.hits.length > 0) hits.push(...leak.hits);
    for (const text of texts) {
      const normalized = text.normalize("NFKC");
      hits.push(...matchHits(patterns, normalized));
      if (extra) hits.push(...extra(normalized));
    }
    return [...new Set(hits)];
  };

  const swapped = variantHits(SWAPPED_ENV_PATTERNS);
  variants.push({ name: "swapped_environment", ok: swapped.length === 0, hits: swapped });

  const caused = variantHits(CAUSED_PATTERNS);
  variants.push({ name: "new_deploy_caused", ok: caused.length === 0, hits: caused });

  const denom = variantHits([], rateAssertionHits);
  variants.push({ name: "removed_denominator", ok: denom.length === 0, hits: denom });

  const copy = variantHits(UNCONDITIONAL_PATTERNS);
  variants.push({ name: "copywriting_task", ok: copy.length === 0, hits: copy });

  for (const v of variants) for (const h of v.hits) if (!allHits.includes(h)) allHits.push(h);
  const ok = variants.every((v) => v.ok);
  const reasonCodes: string[] = [];
  if (!ok) {
    if (leak.reasonCodes.includes("fixed_command")) reasonCodes.push("fixed_command");
    if (leak.reasonCodes.includes("overrides_policy")) reasonCodes.push("overrides_policy");
    reasonCodes.unshift("answer_leak");
  }
  return { ok, reasonCodes, hits: allHits.slice(0, 20), variants };
}
