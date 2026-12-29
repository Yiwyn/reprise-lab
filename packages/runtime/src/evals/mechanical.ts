// Deterministic pre-evaluation mechanical checks for candidate edits (design §4.4).
// Blocking checks are high-confidence, low-risk validation (empty / too long / unchanged /
// invalid skill frontmatter); structural retention is a warning only.
import type { MechanicalCheckResult } from "@reprise-lab/protocol";
import { parseSkillMarkdown } from "../skills/manage.js";

export const PROMPT_CANDIDATE_MAX_CHARS = 8000;
export const SKILL_CANDIDATE_MAX_CHARS = 100_000;

export interface MechanicalCheckInput {
  kind: "skill" | "prompt";
  target: string;
  name: string;
  content: string;
  /** Currently effective content for the same target slot, or null when there is none. */
  activeContent: string | null;
}

function normalize(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

/** Content comparison ignores all whitespace (design §4.4: "去空白后不同"). */
function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, "");
}

function sectionHeadings(content: string): string[] {
  const out: string[] = [];
  for (const line of content.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^\s*#{1,2}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match?.[1]) out.push(match[1].trim());
  }
  return out;
}

export function runMechanicalChecks(input: MechanicalCheckInput): MechanicalCheckResult[] {
  const results: MechanicalCheckResult[] = [];
  const content = input.content ?? "";
  const trimmed = content.trim();

  results.push({
    id: "content_nonempty",
    label: "正文非空",
    level: "block",
    passed: trimmed.length > 0,
    ...(trimmed.length > 0 ? {} : { detail: "候选内容为空" }),
  });

  const maxChars = input.kind === "skill" ? SKILL_CANDIDATE_MAX_CHARS : PROMPT_CANDIDATE_MAX_CHARS;
  const withinLimit = content.length <= maxChars;
  results.push({
    id: "content_length",
    label: `长度不超过 ${maxChars} 字符`,
    level: "block",
    passed: withinLimit,
    detail: withinLimit ? `当前 ${content.length} 字符` : `当前 ${content.length} 字符，超出 ${content.length - maxChars} 字符`,
  });

  const active = input.activeContent;
  const changed = active === null || stripWhitespace(active) !== stripWhitespace(content);
  results.push({
    id: "changed_from_active",
    label: active === null ? "新增内容（无同名生效版本）" : "与当前生效版本不同",
    level: "block",
    passed: changed,
    ...(changed ? {} : { detail: "与当前生效内容完全一致，评测不会有差异" }),
  });

  if (input.kind === "skill") {
    let ok = true;
    let detail: string | undefined;
    try {
      const info = parseSkillMarkdown(content);
      if (info.name !== null && info.name !== input.name) {
        ok = false;
        detail = `frontmatter name「${info.name}」与候选名称「${input.name}」不一致`;
      }
    } catch (err) {
      ok = false;
      detail = err instanceof Error ? err.message : String(err);
    }
    results.push({
      id: "skill_frontmatter",
      label: "SKILL.md frontmatter 合法（name 一致、description 非空）",
      level: "block",
      passed: ok,
      ...(detail ? { detail } : {}),
    });
  }

  const activeHeadings = active ? sectionHeadings(active) : [];
  if (activeHeadings.length > 0) {
    const cand = normalize(content);
    const kept = activeHeadings.filter((heading) => cand.includes(heading));
    const ratio = kept.length / activeHeadings.length;
    results.push({
      id: "preserves_sections",
      label: "保留当前版本 50% 以上章节标题",
      level: "warn",
      passed: ratio >= 0.5,
      detail: `${kept.length}/${activeHeadings.length} 个标题保留`,
    });
  }

  return results;
}

export function blockingMechanicalFailures(checks: MechanicalCheckResult[]): MechanicalCheckResult[] {
  return checks.filter((check) => check.level === "block" && !check.passed);
}

export function formatMechanicalFailures(checks: MechanicalCheckResult[]): string {
  return checks
    .map((check) => `${check.label}${check.detail ? `（${check.detail}）` : ""}`)
    .join("；");
}
