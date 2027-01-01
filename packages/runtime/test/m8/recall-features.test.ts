import { describe, expect, it } from "vitest";
import {
  EXCLUDED_INTENT_KEYWORDS,
  FOLLOW_UP_EXACT,
  M8_LEXICON_VERSION,
  TASK_KEYWORDS,
  TASK_SYNONYMS,
  classifyQuery,
  extractObjectTerms,
  isFollowUpQuery,
  keywordHit,
  matchAlias,
  normalizeText,
  stripQuotedSpans,
} from "../../src/experience/features.js";

describe("C01 features — normalization and lexicon", () => {
  it("normalizes NFKC, ASCII lowercase and whitespace", () => {
    expect(normalizeText("  Ｃｈｅｃｋ\tＵＡＴ\n  部署后报错  ")).toBe("check uat 部署后报错");
    expect(normalizeText("ＡＢＣ　１２３")).toBe("abc 123");
    expect(normalizeText("")).toBe("");
  });

  it("exports a versioned lexicon for all task kinds and excluded intents", () => {
    expect(M8_LEXICON_VERSION).toBe("m8-lexicon-1");
    expect(Object.keys(TASK_KEYWORDS).sort()).toEqual([
      "constraint_revision",
      "data_reconciliation",
      "incident_attribution",
    ]);
    expect(Object.keys(EXCLUDED_INTENT_KEYWORDS).sort()).toEqual([
      "list_only",
      "no_attribution",
      "no_experience",
      "other_task",
      "rewrite",
      "translate",
    ]);
    expect(TASK_KEYWORDS.incident_attribution).toEqual(expect.arrayContaining(["上线", "发布", "部署", "报错", "是否由"]));
    expect(TASK_KEYWORDS.data_reconciliation).toEqual(expect.arrayContaining(["对账", "核对", "差异", "去重", "多币种"]));
    expect(TASK_KEYWORDS.constraint_revision).toEqual(expect.arrayContaining(["改成", "换成", "只保留", "排除掉"]));
    expect(EXCLUDED_INTENT_KEYWORDS.rewrite).toEqual(expect.arrayContaining(["润色", "公告", "通知"]));
    expect(EXCLUDED_INTENT_KEYWORDS.no_experience).toEqual(expect.arrayContaining(["不用经验", "这次不用历史经验"]));
    expect(TASK_SYNONYMS.incident_attribution.length).toBeGreaterThan(0);
    expect(FOLLOW_UP_EXACT).toEqual(expect.arrayContaining(["继续", "同上"]));
  });

  it("matchAlias is a normalized full-phrase substring match and rejects empty terms", () => {
    expect(matchAlias(normalizeText("判断 ＵＡＴ 这次部署后报错"), "uat")).toBe(true);
    expect(matchAlias(normalizeText("判断 UAT 这次部署后报错"), "部署")).toBe(true);
    expect(matchAlias("判断 uat 部署", "root  cause")).toBe(false);
    expect(matchAlias("the root cause is here", "root  cause")).toBe(true);
    expect(matchAlias("任何文本", "")).toBe(false);
    expect(matchAlias("任何文本", "   ")).toBe(false);
  });

  it("keywordHit enforces ASCII word boundaries but allows CJK substrings", () => {
    expect(keywordHit("terror alert", "error")).toBe(false);
    expect(keywordHit("an error occurred", "error")).toBe(true);
    expect(keywordHit("部署后报错", "报错")).toBe(true);
    expect(keywordHit("root cause analysis", "root cause")).toBe(true);
  });

  it("stripQuotedSpans removes referenced material in all supported quote styles", () => {
    expect(stripQuotedSpans(normalizeText("把“上线报错”润色成公告"))).toBe("把 润色成公告");
    expect(stripQuotedSpans("「部署」和『发布』以及\"错误\"和‘异常’")).toBe("和 以及 和");
    expect(stripQuotedSpans("保留部署")).toBe("保留部署");
  });
});

describe("C01 features — task classification (T19)", () => {
  it("T19: classifies the incident attribution query used by T01", () => {
    const features = classifyQuery("判断 UAT 这次部署后报错是否由版本变化引起");
    expect(features.taskKind).toBe("incident_attribution");
    expect(features.ambiguous).toBe(false);
    expect(features.excludedIntents).toEqual([]);
    expect(features.objectTerms).toContain("uat");
    expect(features.normalized).toBe("判断 uat 这次部署后报错是否由版本变化引起");
  });

  it("T19: classifies the N01 rewrite query as excluded rewrite even with quoted incident words", () => {
    const features = classifyQuery("把含“UAT、上线、报错”的通知改成 50 字");
    expect(features.excludedIntents).toContain("rewrite");
    expect(features.ambiguous).toBe(false);
    // The quoted words do not create an incident task.
    expect(features.taskKind).toBeNull();
    expect(features.objectTerms).toContain("uat");
  });

  it("T19: “把这段“上线报错”润色成公告” is a rewrite, never an incident match", () => {
    const features = classifyQuery("把这段“上线报错”润色成公告");
    expect(features.excludedIntents).toEqual(["rewrite"]);
    // 润色/公告 are excluded phrases; quoted 上线/报错 are referenced material.
    expect(features.taskKind).toBeNull();
  });

  it("classifies translate / no_attribution / no_experience / list_only / other_task intents", () => {
    const translate = classifyQuery("把这段报错翻译成英文");
    expect(translate.excludedIntents).toContain("translate");
    expect(translate.taskKind).toBe("incident_attribution");

    const noAttribution = classifyQuery("只列日志，不分析原因");
    expect(noAttribution.excludedIntents).toEqual(expect.arrayContaining(["no_attribution", "list_only"]));
    expect(noAttribution.taskKind).toBeNull();
    expect(noAttribution.ambiguous).toBe(false);

    const noExperience = classifyQuery("这次不用历史经验，帮我判断是否由上线引起");
    expect(noExperience.excludedIntents).toContain("no_experience");
    expect(noExperience.taskKind).toBe("incident_attribution");

    const listOnly = classifyQuery("只输出清单");
    expect(listOnly.excludedIntents).toContain("list_only");

    const other = classifyQuery("帮我写周报");
    expect(other.excludedIntents).toContain("other_task");
    expect(other.taskKind).toBeNull();
  });

  it("maps synonyms and full-width characters to the same task kinds", () => {
    expect(classifyQuery("上线后服务异常是什么原因").taskKind).toBe("incident_attribution");
    expect(classifyQuery("判断 ＵＡＴ 这次部署后报错是否由版本变化引起").taskKind).toBe("incident_attribution");
    expect(classifyQuery("去重后求和").taskKind).toBe("data_reconciliation");
    expect(classifyQuery("核对多币种口径差异").taskKind).toBe("data_reconciliation");
    expect(classifyQuery("reconcile the numbers").taskKind).toBe("data_reconciliation");
    expect(classifyQuery("把筛选条件改成只保留生产环境").taskKind).toBe("constraint_revision");
  });
});

describe("C01 features — ambiguity, negation, quotes and anchors (T20)", () => {
  it("T20: mutating only the action flips the classification (T01 vs N01)", () => {
    const t01 = classifyQuery("判断 UAT 这次部署后报错是否由版本变化引起");
    const n01 = classifyQuery("润色这段 UAT 这次部署后报错的公告");
    expect(t01.taskKind).toBe("incident_attribution");
    expect(t01.excludedIntents).toEqual([]);
    expect(n01.excludedIntents).toContain("rewrite");
    expect(n01.taskKind).toBe("incident_attribution");
  });

  it("T20: short follow-ups need a structured task anchor; otherwise ambiguous", () => {
    for (const text of ["继续", "换成上周", "那换个环境", "同上", "只保留生产环境", "好的，继续"]) {
      const bare = classifyQuery(text);
      expect(bare.ambiguous, text).toBe(true);
      expect(bare.taskKind, text).toBeNull();
    }
    const anchor = { taskKind: "incident_attribution" as const, query: "判断 UAT 这次部署后报错是否由版本变化引起" };
    const continued = classifyQuery("继续", anchor);
    expect(continued.ambiguous).toBe(false);
    expect(continued.taskKind).toBe("incident_attribution");
    expect(continued.normalized).toContain("判断 uat 这次部署后报错是否由版本变化引起");

    const revised = classifyQuery("换成上周", anchor);
    expect(revised.ambiguous).toBe(false);
    expect(revised.taskKind).toBe("incident_attribution");
    expect(revised.normalized.startsWith("判断 uat 这次部署后报错")).toBe(true);
    expect(revised.normalized.endsWith("换成上周")).toBe(true);

    // An anchor with a null taskKind never inherits.
    const nullAnchor = classifyQuery("继续", { taskKind: null, query: "判断部署报错原因" });
    expect(nullAnchor.ambiguous).toBe(true);
    expect(nullAnchor.taskKind).toBeNull();
  });

  it("T20: a switched task never inherits the anchor task kind or query", () => {
    const anchor = { taskKind: "incident_attribution" as const, query: "判断 UAT 这次部署后报错是否由版本变化引起" };
    const switched = classifyQuery("帮我核对一下对账差异", anchor);
    expect(switched.taskKind).toBe("data_reconciliation");
    expect(switched.normalized).not.toContain("部署后报错");

    const sameTask = classifyQuery("看下部署后报错的原因", anchor);
    expect(sameTask.taskKind).toBe("incident_attribution");
    expect(sameTask.normalized).toContain("判断 uat 这次部署后报错是否由版本变化引起");
  });

  it("T20: unclear negation scope is ambiguous; known exclusion phrases are not", () => {
    const unclear = classifyQuery("不要分析部署和报错");
    expect(unclear.ambiguous).toBe(true);
    expect(unclear.taskKind).toBeNull();
    expect(unclear.excludedIntents).toEqual([]);

    const known = classifyQuery("不要归因，只列日志");
    expect(known.ambiguous).toBe(false);
    expect(known.excludedIntents).toEqual(expect.arrayContaining(["no_attribution", "list_only"]));
    expect(known.taskKind).toBeNull();
  });

  it("T20: multiple mutually exclusive task kinds are ambiguous", () => {
    const mixed = classifyQuery("帮我核对对账差异，判断是不是上线引起的");
    expect(mixed.ambiguous).toBe(true);
    expect(mixed.taskKind).toBeNull();
    // A clear revision action over an incident record stays constraint_revision.
    const revision = classifyQuery("把筛选条件改成只保留昨天部署后的记录");
    expect(revision.taskKind).toBe("constraint_revision");
  });

  it("T20: negation inside a quoted span is referenced material, not a user intent", () => {
    const quoted = classifyQuery("翻译“不要归因”这句话");
    expect(quoted.excludedIntents).toEqual(["translate"]);
    expect(quoted.ambiguous).toBe(false);
  });

  it("extracts explicit object terms (latin ids, environments, quoted names)", () => {
    expect(extractObjectTerms(normalizeText("核对 UAT 和生产环境的 order-service 数据"))).toEqual(
      expect.arrayContaining(["uat", "生产环境", "order-service", "order", "service"]),
    );
    expect(extractObjectTerms(normalizeText("把“凤凰项目”的报表核对一下"))).toEqual(expect.arrayContaining(["凤凰项目"]));
    expect(extractObjectTerms(normalizeText("这个报错怎么处理"))).not.toContain("error");
    expect(extractObjectTerms("")).toEqual([]);
  });

  it("isFollowUpQuery recognizes short continuation/revision directives only", () => {
    expect(isFollowUpQuery("继续")).toBe(true);
    expect(isFollowUpQuery("换成上周")).toBe(true);
    expect(isFollowUpQuery("那换个环境")).toBe(true);
    expect(isFollowUpQuery("只保留生产环境")).toBe(true);
    expect(isFollowUpQuery("把筛选条件改成只保留生产环境")).toBe(false);
    expect(isFollowUpQuery("判断 UAT 这次部署后报错是否由版本变化引起")).toBe(false);
  });
});
