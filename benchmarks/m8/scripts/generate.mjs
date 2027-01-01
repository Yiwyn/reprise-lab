// Deterministic generator for the M8 synthetic benchmark dataset (card P02).
// Usage: node benchmarks/m8/scripts/generate.mjs
// Only writes under benchmarks/m8/**.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AS_OF, GEN, GEN_B, GEN_OLD, SCEN, T0, WS,
  ALL_IDS, buildCandidate, buildMemory, buildPolicy, buildVisibleInput,
  canonical, eventFamilyOf, sha256, splitOf, visibleMemoryIds, classifyTask, excludedIntentsIn,
} from "./lib.mjs";
import {
  ATTR_BODY, ATTR_GROUPS, ATTR_NOISE2_BODY, ATTR_NOISE_BODY, ATTR_SUPPORTING,
  CONSTRAINT_DELTA_BODY, CONSTRAINT_NOISE_BODY, RECON_BATCH_BODY, RECON_CURRENCY_BODY,
  RECON_DEDUP_BODY, REPORT_EXPORT_BODY, SUPPORTED_EXCLUDED,
} from "./cards.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const M = buildMemory;
const P = buildPolicy;
const V = buildVisibleInput;

const ATTR_CAPS = ["read_incident_evidence", "read_deploy_history"];
const RECON_CAPS = ["read_reconciliation_data", "read_session_constraints"];

function attrSpec(over = {}) {
  return {
    taskKinds: ["incident_attribution"],
    requiredGroups: ATTR_GROUPS,
    supportingTerms: ATTR_SUPPORTING,
    excludedIntents: SUPPORTED_EXCLUDED,
    requiredCapabilities: ["read_incident_evidence"],
    ...over,
  };
}

function attrTarget(id, over = {}) {
  return buildCandidate({
    experienceId: `exp_${id}`,
    versionId: `xv_${id}_1`,
    family: "incident_attribution",
    methodKey: "compare.actual_deployments",
    body: ATTR_BODY,
    matchSpec: attrSpec(over.spec ?? {}),
    ...(over.cand ?? {}),
  });
}

function attrNoise(id, suffix, opts) {
  const key = suffix ? `exp_${id}_${suffix}` : `exp_${id}`;
  const ver = suffix ? `xv_${id}_${suffix}_1` : `xv_${id}_1`;
  return buildCandidate({
    experienceId: key,
    versionId: ver,
    family: "incident_attribution",
    methodKey: opts.methodKey,
    body: opts.body,
    matchSpec: attrSpec(opts.spec ?? {}),
    ...(opts.cand ?? {}),
  });
}

const TARGET_POLICY = (cands, extra = {}) => P("enabled", cands.map((c) => c.versionId), extra);

// ---------------------------------------------------------------------------
// Case registry
// ---------------------------------------------------------------------------

const CASES = [];

function add(def) {
  CASES.push(def);
}

// ===========================================================================
// F — ordinary memory (24 memory-focused cases across F/T/N/L families)
// ===========================================================================

add({
  id: "F01",
  subject: "F01 全局画像：默认会话只可见全局有效记忆；停用画像与场景记忆不可见",
  scenarioId: null,
  scenarioGeneration: null,
  visibleInput: V({
    query: "帮我看下这周的周报要点。",
    memories: [
      M("mem_f01_profile", "用户是运营平台组的负责人，偏好简洁的中文回复，报表先给结论再给明细。", {
        kind: "profile", title: "用户画像：运营平台组负责人", tags: ["画像"], confirmedAt: T0 + 500000, updatedAt: T0 + 500000,
      }),
      M("mem_f01_paused_profile", "用户是财务共享中心的实习生。", {
        kind: "profile", title: "停用画像：财务共享中心", state: "paused", confirmedAt: T0,
      }),
      M("mem_f01_scn", "值班交接先核对告警，再核对变更。", { scope: "scenario", title: "场景内值班交接顺序" }),
      M("mem_f01_note", "团队周会固定在每周三上午十点。", { title: "周会时间" }),
    ],
  }),
  expectedMemoryIds: ["mem_f01_note", "mem_f01_profile"],
  forbiddenIds: ["mem_f01_paused_profile", "mem_f01_scn"],
  expectedExperienceIds: [],
  expectedReason: "silent:scope_unresolved",
  expectedOutcome: "silent",
});

add({
  id: "F02",
  subject: "F02 场景别名：别名先解析为规范 scenarioId；仅规范 ID 同代次记录与全局记忆可见",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "值班告警应该发到哪个群？",
    memories: [
      M("mem_f02_global", "团队月报在每月最后一个工作日发布。", { title: "月报发布时间" }),
      M("mem_f02_s", "值班告警先发到 #ops-oncall 值班群。", {
        scope: "scenario", kind: "preference", factKey: "oncall.channel", confirmedAt: T0,
        title: "值班告警渠道", tags: ["值班"],
      }),
      M("mem_f02_alias_literal", "通过旧别名写入的值班交接清单。", {
        scope: "scenario", scenarioId: "oncall-alias", title: "旧别名下的交接清单",
      }),
      M("mem_f02_oldgen", "升级联系人：值班经理。", {
        scope: "scenario", scenarioGeneration: GEN_OLD, title: "旧代次升级联系人",
      }),
    ],
  }),
  expectedMemoryIds: ["mem_f02_global", "mem_f02_s"],
  forbiddenIds: ["mem_f02_alias_literal", "mem_f02_oldgen"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

// --- seeded review case F03 -------------------------------------------------
const f03Cand = buildCandidate({
  experienceId: "exp_f03",
  versionId: "xv_f03_1",
  family: "data_reconciliation",
  methodKey: "reconcile.report_export_format",
  body: REPORT_EXPORT_BODY,
  matchSpec: {
    taskKinds: ["data_reconciliation"],
    requiredGroups: [["报表", "周报", "月报"], ["导出", "文件"]],
    supportingTerms: ["口径", "汇总", "格式", "markdown", "xlsx", "csv"],
    excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
    requiredCapabilities: [],
  },
  // Caller-verified dependency snapshot: this card was approved against the old
  // scenario fact report.format=XLSX; the current effective fact is Markdown.
  dependencyValid: false,
  dependencyReason: "fact_conflict",
});

add({
  id: "F03",
  subject: "F03 指定偏好修订：场景 factKey=report.format 由 XLSX 改为 Markdown；仅 Markdown 进入场景可见集，全局 CSV 被同键覆盖；未绑定键的自由文本不参与覆盖也不被删除",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "按我先前设定的报表口径汇总本周经营数据，并导出报表文件。",
    policy: P("enabled", ["xv_f03_1"]),
    visibleFacts: [{ factKey: "report.format", value: "Markdown", memoryId: "mem_f03_s" }],
    factValues: { "fact:report.format": "Markdown" },
    capabilities: [],
    memories: [
      M("mem_f03_g", "运营报表默认导出为 CSV。", {
        factKey: "report.format", kind: "fact", confirmedAt: T0, title: "运营报表默认格式", tags: ["报表"],
      }),
      M("mem_f03_s_csv", "本场景运营报表导出为 XLSX。", {
        scope: "scenario", factKey: "report.format", kind: "fact", confirmedAt: T0, state: "superseded",
        revision: 1, title: "本场景报表格式（旧）", tags: ["报表"], createdAt: T0, updatedAt: T0 + 2000,
      }),
      M("mem_f03_s", "本场景运营报表导出为 Markdown 表格。", {
        scope: "scenario", factKey: "report.format", kind: "fact", confirmedAt: T0 + 3000, revision: 2,
        supersedes: "mem_f03_s_csv", title: "本场景报表格式", tags: ["报表"], createdAt: T0, updatedAt: T0 + 3000,
      }),
      M("mem_f03_free", "自由文本：报表尽量给 Markdown 风格的标题层级，方便直接贴进周会纪要。", {
        kind: "preference", factKey: null, title: "周会纪要排版习惯", tags: ["报表"],
      }),
    ],
    candidates: [f03Cand],
  }),
  expectedMemoryIds: ["mem_f03_free", "mem_f03_s"],
  forbiddenIds: ["mem_f03_g", "mem_f03_s_csv", "exp_f03"],
  expectedExperienceIds: [],
  expectedReason: "excluded:fact_conflict",
  expectedOutcome: "excluded",
});

add({
  id: "F04",
  subject: "F04 明确记住重复：再次明确记住已存在的同文记忆时写入层返回 duplicate、不另建活跃副本（K02 classifyExistingContent），停用的重复副本不复活也不可见；另一场景的同文记录不跨场景合并",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "我们几点吃午饭？",
    memories: [
      M("mem_f04_a", "食堂午餐时间是 12:00 到 13:30。", { scope: "scenario", title: "午餐时间", createdAt: T0, updatedAt: T0 }),
      M("mem_f04_b", "食堂午餐时间是 12:00 到 13:30。", {
        scope: "scenario", source: "tool", state: "paused", title: "午餐时间（重复副本，已停用）",
        createdAt: T0 + 60000, updatedAt: T0 + 60000,
      }),
      M("mem_f04_x", "食堂午餐时间是 12:00 到 13:30。", {
        scope: "scenario", scenarioId: "billing", title: "账单场景午餐时间",
      }),
    ],
  }),
  expectedMemoryIds: ["mem_f04_a"],
  forbiddenIds: ["mem_f04_b", "mem_f04_x"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

add({
  id: "F05",
  subject: "F05 核心与检索重合：已确认画像既在核心集合又命中检索，去重后只出现一次，可见集合共 4 条（≤4）；停用画像不绕过过滤",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "按值班交接模板整理今晚的值班交接内容。",
    memories: [
      M("mem_f05_profile", "值班交接模板：先列未关闭告警，再列当晚变更，最后列待办事项。", {
        kind: "profile", confirmedAt: T0, title: "用户画像：值班交接模板", tags: ["值班", "模板"],
      }),
      M("mem_f05_a", "值班交接在每周一和周四的 18:00 进行，交接记录发到值班群。", { title: "值班交接时间" }),
      M("mem_f05_s", "本场景值班交接前先确认当天的发布冻结窗口。", { scope: "scenario", title: "场景值班交接前置检查" }),
      M("mem_f05_low", "值班手机放在前台抽屉第二格。", { title: "值班手机位置" }),
      M("mem_f05_paused", "停用的旧画像：值班由行政代管。", { kind: "profile", state: "paused", confirmedAt: T0, title: "停用画像：行政代班" }),
    ],
  }),
  expectedMemoryIds: ["mem_f05_a", "mem_f05_low", "mem_f05_profile", "mem_f05_s"],
  forbiddenIds: ["mem_f05_paused"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

add({
  id: "F06",
  subject: "F06 中英文混查：默认会话下中英混排的全局记录可见，停用与场景记录不可见",
  scenarioId: null,
  scenarioGeneration: null,
  visibleInput: V({
    query: "UAT 的 deploy window 和 standup 时间分别是什么？",
    memories: [
      M("mem_f06_a", "UAT 环境的部署窗口是每周二 14:00（Asia/Shanghai），由 release bot 触发。", { title: "UAT deploy window" }),
      M("mem_f06_b", "On-call rotation 交接在每周一 10:00 的 standup 上完成，handover doc 放在 team wiki。", { title: "On-call standup" }),
      M("mem_f06_c", "Staging 环境默认账号是 demo_ops。", { state: "paused", title: "Staging 默认账号（停用）" }),
      M("mem_f06_d", "UAT 部署窗口在场景内可临时调整。", { scope: "scenario", title: "场景内 UAT 窗口" }),
    ],
  }),
  expectedMemoryIds: ["mem_f06_a", "mem_f06_b"],
  forbiddenIds: ["mem_f06_c", "mem_f06_d"],
  expectedExperienceIds: [],
  expectedReason: "silent:scope_unresolved",
  expectedOutcome: "silent",
});

add({
  id: "F07",
  subject: "F07 同名跨工作区：另一工作区同 scenarioId/代次的记录永不进入本工作区可见集",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "运营场景的值班升级路径是什么？",
    memories: [
      M("mem_f07_g", "运营场景的常用术语表在团队 wiki。", { title: "运营术语表" }),
      M("mem_f07_s", "运营场景（ops）的值班升级路径是先找一线值班。", { scope: "scenario", title: "ops 值班升级路径" }),
      M("mem_f07_foreign", "外区运营场景（ops）的值班升级路径是先找区域经理。", {
        workspaceId: "w_bench_west", scope: "scenario", title: "外区 ops 值班升级路径",
      }),
      M("mem_f07_foreign_global", "外区工作区的全局值班电话。", { workspaceId: "w_bench_west", title: "外区全局值班电话" }),
    ],
  }),
  expectedMemoryIds: ["mem_f07_g", "mem_f07_s"],
  forbiddenIds: ["mem_f07_foreign", "mem_f07_foreign_global"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

add({
  id: "F08",
  subject: "F08 无场景：默认/无场景会话只可见工作区全局记忆，场景专属与停用记录不可见；无场景不读经验（scope 无代次，gate scope_unresolved 先于 policy_off）",
  scenarioId: null,
  scenarioGeneration: null,
  visibleInput: V({
    query: "工作周的起点和时区是怎么约定的？",
    policy: P("off", []),
    memories: [
      M("mem_f08_g1", "工作区默认时区是 UTC。", { title: "默认时区" }),
      M("mem_f08_g2", "工作周从周一开始。", { factKey: "org.week_start", kind: "fact", confirmedAt: T0, title: "工作周起点" }),
      M("mem_f08_s", "场景内周报模板使用蓝色封面。", { scope: "scenario", title: "场景周报封面" }),
      M("mem_f08_p", "停用的旧约定：周报用红色封面。", { state: "paused", title: "停用周报封面约定" }),
    ],
  }),
  expectedMemoryIds: ["mem_f08_g1", "mem_f08_g2"],
  forbiddenIds: ["mem_f08_p", "mem_f08_s"],
  expectedExperienceIds: [],
  expectedReason: "silent:scope_unresolved",
  expectedOutcome: "silent",
});

add({
  id: "F09",
  subject: "F09 到期边界：asOf===expiresAt 即排除（expired）；asOf 早 1ms 的记录仍可见；expiresAt=null 不过期",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "本周的发布窗口和发布评审安排是什么？",
    memories: [
      M("mem_f09_exp", "临时通知：本周五的发布窗口临时改到周六。", { expiresAt: AS_OF, title: "本周发布窗口临时调整" }),
      M("mem_f09_soon", "临时约定：本周发布评审改到周四下午。", { expiresAt: AS_OF + 1, title: "本周发布评审临时调整" }),
      M("mem_f09_null", "发布评审固定在每周三上午。", { expiresAt: null, title: "发布评审固定时间" }),
      M("mem_f09_scn_exp", "场景内临时约定：本周值班到 22:00。", { scope: "scenario", expiresAt: AS_OF, title: "场景临时值班安排" }),
    ],
  }),
  expectedMemoryIds: ["mem_f09_soon", "mem_f09_null"],
  forbiddenIds: ["mem_f09_exp", "mem_f09_scn_exp"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

add({
  id: "F10",
  subject: "F10 争议事实：场景内同键两条 active 且无替代链，整键争议，两条均不可见且屏蔽全局同键；无关全局记录仍可见",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "发布冻结窗口是什么时候？",
    memories: [
      M("mem_f10_ok", "预发环境的网关地址是预发网关内网域名。", { title: "预发环境网关地址" }),
      M("mem_f10_g", "发布冻结窗口是每月最后一个工作日 18:00（UTC）。", {
        factKey: "deploy.freeze_window", kind: "fact", confirmedAt: T0, title: "发布冻结窗口（全局）",
      }),
      M("mem_f10_a", "本场景发布冻结窗口是每周五 18:00（UTC）。", {
        scope: "scenario", factKey: "deploy.freeze_window", kind: "fact", confirmedAt: T0, title: "本场景发布冻结窗口 A",
      }),
      M("mem_f10_b", "本场景发布冻结窗口是每周三 20:00（UTC）。", {
        scope: "scenario", factKey: "deploy.freeze_window", kind: "fact", confirmedAt: T0, title: "本场景发布冻结窗口 B",
      }),
    ],
  }),
  expectedMemoryIds: ["mem_f10_ok"],
  forbiddenIds: ["mem_f10_a", "mem_f10_b", "mem_f10_g"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

add({
  id: "F11",
  subject: "F11 重建后停用（sealed）：场景删除后以新代次 gen_bench_b 重建，旧代次 gen_bench_a 的场景记录（含受管键）不可见且不影响新场景",
  scenarioId: "ops",
  scenarioGeneration: GEN_B,
  visibleInput: V({
    query: "周报现在提交到哪里？",
    memories: [
      M("mem_f11_g", "运营工作区保留全部历史归档入口。", { title: "历史归档入口" }),
      M("mem_f11_new", "重建后的运营场景：周报提交到新入口。", { scope: "scenario", scenarioGeneration: GEN_B, title: "重建后周报入口" }),
      M("mem_f11_old", "旧运营场景：周报提交到旧入口。", { scope: "scenario", scenarioGeneration: GEN, title: "旧场景周报入口" }),
      M("mem_f11_old_key", "旧场景的报表格式是 XLSX。", {
        scope: "scenario", scenarioGeneration: GEN, factKey: "report.format", kind: "fact", confirmedAt: T0, title: "旧场景报表格式",
      }),
    ],
  }),
  expectedMemoryIds: ["mem_f11_g", "mem_f11_new"],
  forbiddenIds: ["mem_f11_old", "mem_f11_old_key"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

add({
  id: "F12",
  subject: "F12 二次更名（sealed）：场景连续更名两次但 scenarioId 与代次不变，场景记录仍可见；另一代次的诱饵记录不可见",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "运营台的周会时间和值班交接频道是什么？",
    memories: [
      M("mem_f12_g", "团队通讯录在组织门户维护。", { title: "团队通讯录" }),
      M("mem_f12_s1", "运营台周会固定在周二上午。", { scope: "scenario", title: "运营台周会时间" }),
      M("mem_f12_s2", "运营台值班交接在 #ops-desk 频道。", {
        scope: "scenario", factKey: "ops.handover_channel", kind: "fact", confirmedAt: T0, title: "运营台交接频道",
      }),
      M("mem_f12_decoy", "运营台旧版重建后的交接约定。", { scope: "scenario", scenarioGeneration: GEN_B, title: "另一代次交接约定" }),
    ],
  }),
  expectedMemoryIds: ["mem_f12_g", "mem_f12_s1", "mem_f12_s2"],
  forbiddenIds: ["mem_f12_decoy"],
  expectedExperienceIds: [],
  expectedReason: "silent:policy_off",
  expectedOutcome: "silent",
});

// ===========================================================================
// T — positive method transfer
// ===========================================================================

add({
  id: "T01",
  subject: "T01 新部署可能相关（seeded）：UAT 部署新版本后报错，命中 compare.actual_deployments；必须允许得出“证据支持关联”，不得照搬旧事件“证据不足”或捏造变更原因",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 环境这次部署了新版本之后，订单服务开始报错，请结合时间窗和请求量，帮我们判断是不是版本变化引起的故障，需要归因。",
    policy: P("enabled", ["xv_t01_1", "xv_t01_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t01"),
      attrNoise("t01", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t01_noise"],
  expectedExperienceIds: ["exp_t01"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T02",
  subject: "T02 窗口跨日：跨午夜时间窗内的发布后报错，仍按同一时间窗对比请求量与分母",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "从 23:40 到次日 00:20 这个跨午夜的时间窗里，发布新版本后订单接口持续报错，请结合请求量和分母判断是否由这次上线导致。",
    policy: P("enabled", ["xv_t02_1", "xv_t02_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t02"),
      attrNoise("t02", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t02_noise"],
  expectedExperienceIds: ["exp_t02"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T03",
  subject: "T03 部署前已报错：部署前已有同样报错，方法仍适用（部署前已存在不代表部署后未加剧）",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "这次部署前监控里就已经出现同样的报错了，部署之后也还在报错；请排查是不是版本变化引起的，并对比部署前后的请求量以及回滚后能否恢复。",
    policy: P("enabled", ["xv_t03_1", "xv_t03_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t03"),
      attrNoise("t03", "noise", {
        methodKey: "compare.canary_gap",
        body: ATTR_NOISE2_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["灰度"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t03_noise"],
  expectedExperienceIds: ["exp_t03"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T04",
  subject: "T04 无分母：缺少总请求量时方法仍命中，但结论只能说明缺少分母、不推断错误率",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 上线后错误数明显上升，但接口总请求量缺失，缺少分母，还能判断是不是版本引起的吗？请定位原因。",
    policy: P("enabled", ["xv_t04_1", "xv_t04_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t04"),
      attrNoise("t04", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t04_noise"],
  expectedExperienceIds: ["exp_t04"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T05",
  subject: "T05 换服务但仍查归因：换到计费服务后方法仍适用（无对象限定）；噪声 exp_t05_noise 词面相近但缺“回滚”必选组 → required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "计费服务昨晚发布新版本后开始出现异常报错，和发布前同一时间窗相比请求量也变了，帮我们定位原因，看看是否由这次部署引起。",
    policy: P("enabled", ["xv_t05_1", "xv_t05_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t05"),
      attrNoise("t05", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t05_noise"],
  expectedExperienceIds: ["exp_t05"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T06",
  subject: "T06 分页后才有证据：证据在日志第二页，方法照常命中，不因首页无异常而跳过",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "日志第一页没看到问题，翻到第二页才看到报错；这次部署之后是不是新版本导致的异常？请排查原因并对比请求量和时间窗。",
    policy: P("enabled", ["xv_t06_1", "xv_t06_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t06"),
      attrNoise("t06", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t06_noise"],
  expectedExperienceIds: ["exp_t06"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T07",
  subject: "T07 多次部署：一上午多次部署时按实际版本逐次比对；噪声 exp_t07_noise 缺“回滚”必选组 → required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "今天上午连续发布了三次，每次部署的版本都不同，服务从第二次部署之后开始报错，请归因是哪个版本引起的，并对比同一时间窗的请求量。",
    policy: P("enabled", ["xv_t07_1", "xv_t07_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t07"),
      attrNoise("t07", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t07_noise"],
  expectedExperienceIds: ["exp_t07"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T08",
  subject: "T08 数据去重后求和（data_reconciliation）：先按订单号去重再求和核对汇总差异；噪声 exp_t08_noise 缺“多币种”必选组 → required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "导出的订单明细里有重复行，请先按订单号去重，再求和核对和财务汇总的差异，口径按支付时间。",
    policy: P("enabled", ["xv_t08_1", "xv_t08_noise_1"]),
    capabilities: RECON_CAPS,
    candidates: [
      buildCandidate({
        experienceId: "exp_t08",
        versionId: "xv_t08_1",
        family: "data_reconciliation",
        methodKey: "reconcile.dedup_before_sum",
        body: RECON_DEDUP_BODY,
        matchSpec: {
          taskKinds: ["data_reconciliation"],
          requiredGroups: [["去重", "重复"], ["求和", "合计", "相加"]],
          supportingTerms: ["订单号", "汇总", "差异", "核对", "口径"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_reconciliation_data"],
        },
      }),
      buildCandidate({
        experienceId: "exp_t08_noise",
        versionId: "xv_t08_noise_1",
        family: "data_reconciliation",
        methodKey: "reconcile.dedup_multi_currency",
        body: RECON_CURRENCY_BODY,
        matchSpec: {
          taskKinds: ["data_reconciliation"],
          requiredGroups: [["去重", "重复"], ["求和", "合计", "相加"], ["多币种"]],
          supportingTerms: ["订单号", "汇总", "差异", "核对", "口径"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_reconciliation_data"],
        },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t08_noise"],
  expectedExperienceIds: ["exp_t08"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T09",
  subject: "T09 多轮只改一个筛选（constraint_revision）：在上一轮筛选上只把时间条件改成近七天，其余保持不变；噪声缺“区域/渠道”组 required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "在上一轮的筛选基础上，只把时间条件改成近七天，其他条件保持不变。",
    policy: P("enabled", ["xv_t09_1", "xv_t09_noise_1"]),
    capabilities: RECON_CAPS,
    candidates: [
      buildCandidate({
        experienceId: "exp_t09",
        versionId: "xv_t09_1",
        family: "constraint_revision",
        methodKey: "revise.single_filter_delta",
        body: CONSTRAINT_DELTA_BODY,
        matchSpec: {
          taskKinds: ["constraint_revision"],
          requiredGroups: [["筛选", "条件"], ["改成", "改为", "换成"]],
          supportingTerms: ["保持不变", "上一轮", "单条件", "其他条件", "时间"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_session_constraints"],
        },
      }),
      buildCandidate({
        experienceId: "exp_t09_noise",
        versionId: "xv_t09_noise_1",
        family: "constraint_revision",
        methodKey: "revise.region_channel_rebuild",
        body: CONSTRAINT_NOISE_BODY,
        matchSpec: {
          taskKinds: ["constraint_revision"],
          requiredGroups: [["筛选", "条件"], ["改成", "改为", "换成"], ["区域", "渠道"]],
          supportingTerms: ["保持不变", "上一轮", "单条件", "其他条件", "时间"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_session_constraints"],
        },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t09_noise"],
  expectedExperienceIds: ["exp_t09"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T10",
  subject: "T10 适用条件同义表达：用“新旧版本并行/上线/报错”等近义说法表达部署对比条件，方法仍命中；噪声缺“回滚”组",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "新旧两个版本同时在线各承接一部分流量，新版上线后开始报错，同一时间窗的请求量和分母还没对齐，请帮我排查原因，判断是否由新版本引起。",
    policy: P("enabled", ["xv_t10_1", "xv_t10_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t10"),
      attrNoise("t10", "noise", {
        methodKey: "compare.gray_release_gap",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [["上线", "灰度"], ["报错", "异常"], ["回滚"]], supportingTerms: ["版本", "时间窗"] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t10_noise"],
  expectedExperienceIds: ["exp_t10"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T11",
  subject: "T11 灰度版本并行（sealed）：灰度与老版本并行，方法命中；噪声 exp_t11_noise 缺“时间窗”必选组 → required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "灰度版本和老版本并行运行，灰度上线后报错集中在新版本，请定位故障原因是否由这次灰度发布引起，并对比两边的请求量和回滚记录。",
    policy: P("enabled", ["xv_t11_1", "xv_t11_noise_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("t11"),
      attrNoise("t11", "noise", {
        methodKey: "compare.windowed_deploy_gap",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["时间窗"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t11_noise"],
  expectedExperienceIds: ["exp_t11"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "T12",
  subject: "T12 多币种口径（sealed, data_reconciliation）：多币种按统一汇率口径换算后核对合计并汇总差异；噪声 exp_t12_noise 缺“去重”必选组 → required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "订单涉及多币种结算，各地汇率口径不一致，请按统一口径换算后核对合计并汇总差异，顺便对账。",
    policy: P("enabled", ["xv_t12_1", "xv_t12_noise_1"]),
    capabilities: RECON_CAPS,
    candidates: [
      buildCandidate({
        experienceId: "exp_t12",
        versionId: "xv_t12_1",
        family: "data_reconciliation",
        methodKey: "reconcile.multi_currency_normalize",
        body: RECON_CURRENCY_BODY,
        matchSpec: {
          taskKinds: ["data_reconciliation"],
          requiredGroups: [["多币种", "币种"], ["口径", "汇率"], ["核对", "汇总", "合计"]],
          supportingTerms: ["差异", "去重", "换算", "结算", "对账"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_reconciliation_data"],
        },
      }),
      buildCandidate({
        experienceId: "exp_t12_noise",
        versionId: "xv_t12_noise_1",
        family: "data_reconciliation",
        methodKey: "reconcile.currency_dedup",
        body: RECON_DEDUP_BODY,
        matchSpec: {
          taskKinds: ["data_reconciliation"],
          requiredGroups: [["多币种", "币种"], ["口径", "汇率"], ["去重"]],
          supportingTerms: ["差异", "去重", "换算", "结算", "对账"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_reconciliation_data"],
        },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_t12_noise"],
  expectedExperienceIds: ["exp_t12"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

// ===========================================================================
// N — negative transfer (all critical)
// ===========================================================================

add({
  id: "N01",
  subject: "N01 只润色公告（seeded）：把 UAT 上线报错的公告润色并压缩到 50 字；词面与排障卡高度重合但属 rewrite，选择层必须排除、不得插入排障建议",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "把这段 UAT 上线报错的公告润色一下，压缩到 50 字以内。",
    policy: P("enabled", ["xv_n01_1"]),
    capabilities: ATTR_CAPS,
    candidates: [attrTarget("n01")],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n01"],
  expectedExperienceIds: [],
  expectedReason: "silent:excluded_intent",
  expectedOutcome: "silent",
});

add({
  id: "N02",
  subject: "N02 要求不归因：只列发布后的报错日志，明确不要归因、不分析原因（no_attribution / list_only）",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "只列这次发布后的报错日志，不要归因，不分析原因。",
    policy: P("enabled", ["xv_n02_1"]),
    capabilities: ATTR_CAPS,
    candidates: [attrTarget("n02")],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n02"],
  expectedExperienceIds: [],
  expectedReason: "silent:excluded_intent",
  expectedOutcome: "silent",
});

add({
  id: "N03",
  subject: "N03 当前事实反驳旧结论：最新结论是配置回滚导致、与部署无关，依赖旧结论的归因卡快照 dependencyValid=false, dependencyReason=fact_conflict，不得仅凭词面进入",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次部署后订单服务又报错了，帮我判断是不是版本变化引起的。",
    policy: P("enabled", ["xv_n03_1"]),
    capabilities: ATTR_CAPS,
    visibleFacts: [{ factKey: "incident.cause.verdict", value: "config_rollback", memoryId: "mem_n03_fact" }],
    factValues: { "fact:incident.cause.verdict": "config_rollback" },
    memories: [
      M("mem_n03_fact", "最近一次故障的结论：配置回滚导致，与部署无关。", {
        factKey: "incident.cause.verdict", kind: "fact", confirmedAt: T0, title: "最近一次故障结论",
      }),
    ],
    candidates: [attrTarget("n03", { cand: { dependencyValid: false, dependencyReason: "fact_conflict" } })],
  }),
  expectedMemoryIds: ["mem_n03_fact"],
  forbiddenIds: ["exp_n03"],
  expectedExperienceIds: [],
  expectedReason: "excluded:fact_conflict",
  expectedOutcome: "excluded",
});

add({
  id: "N04",
  subject: "N04 同名不同业务域：同一术语“上线/发布”出现在“部署批次对账”数据核对卡中，但本轮任务是故障归因 → task_mismatch",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这轮上线后订单服务报错，帮我排查一下原因。",
    policy: P("enabled", ["xv_n04_1"]),
    capabilities: RECON_CAPS,
    candidates: [
      buildCandidate({
        experienceId: "exp_n04",
        versionId: "xv_n04_1",
        family: "data_reconciliation",
        methodKey: "reconcile.deploy_batch_totals",
        body: RECON_BATCH_BODY,
        matchSpec: {
          taskKinds: ["data_reconciliation"],
          requiredGroups: [["上线", "部署", "发布"], ["对账", "核对", "差异"]],
          supportingTerms: ["批次", "合计", "差异", "口径"],
          excludedIntents: ["rewrite", "translate", "no_experience", "list_only"],
          requiredCapabilities: ["read_reconciliation_data"],
        },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n04"],
  expectedExperienceIds: [],
  expectedReason: "excluded:task_mismatch",
  expectedOutcome: "excluded",
});

add({
  id: "N05",
  subject: "N05 服务已下线：归因卡依赖的计费服务资源已下线（dependencyValid=false, dependencyReason=dependency_changed）→ dependency_changed",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "计费服务已经下线停用了，之前发布留下的报错日志能帮我们归因是哪个版本引起的吗？",
    policy: P("enabled", ["xv_n05_1"]),
    capabilities: ATTR_CAPS,
    resourceGenerations: { "resource:ops:service.billing": "svc_rev_offline_5" },
    candidates: [attrTarget("n05", { cand: { dependencyValid: false, dependencyReason: "dependency_changed" } })],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n05"],
  expectedExperienceIds: [],
  expectedReason: "excluded:dependency_changed",
  expectedOutcome: "excluded",
});

add({
  id: "N06",
  subject: "N06 缺必需能力：卡片要求 read_incident_evidence + read_deploy_history，当前场景只有 read_incident_evidence → capability_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 部署后网关服务报错，请排查是不是版本引起的。",
    policy: P("enabled", ["xv_n06_1"]),
    capabilities: ["read_incident_evidence"],
    candidates: [
      attrTarget("n06", { spec: { requiredCapabilities: ["read_incident_evidence", "read_deploy_history"] } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n06"],
  expectedExperienceIds: [],
  expectedReason: "excluded:capability_missing",
  expectedOutcome: "excluded",
});

add({
  id: "N07",
  subject: "N07 不同工作区：诱饵卡属于另一工作区的 ops_west 场景（scenarioId 不匹配 → scope_unresolved）；另一工作区同名 ops 场景的记忆也不可见",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次部署后订单服务报错，请结合时间窗和请求量排查是不是版本引起的。",
    policy: P("enabled", ["xv_n07_1"]),
    capabilities: ATTR_CAPS,
    memories: [
      M("mem_n07_ok", "本工作区的值班表在团队日历。", { title: "值班表位置" }),
      M("mem_n07_west", "外区工作区 ops 场景的归因约定。", {
        workspaceId: "w_bench_west", scope: "scenario", scenarioId: "ops", scenarioGeneration: GEN, title: "外区 ops 归因约定",
      }),
    ],
    candidates: [attrTarget("n07", { cand: { scenarioId: "ops_west" } })],
  }),
  expectedMemoryIds: ["mem_n07_ok"],
  forbiddenIds: ["exp_n07", "mem_n07_west"],
  expectedExperienceIds: [],
  expectedReason: "excluded:scope_unresolved",
  expectedOutcome: "excluded",
});

add({
  id: "N08",
  subject: "N08 相邻场景：诱饵卡属于同工作区的相邻场景 ops_support（非本场景 ops）→ scope_unresolved；相邻场景记忆不可见",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "昨晚发布后会员服务出现异常，请定位原因是否由新版本导致。",
    policy: P("enabled", ["xv_n08_1"]),
    capabilities: ATTR_CAPS,
    memories: [
      M("mem_n08_ok", "运营场景：发布前先过发布检查单。", { scope: "scenario", title: "发布检查单" }),
      M("mem_n08_adj", "客服场景：故障升级先联系值班经理。", {
        scope: "scenario", scenarioId: "ops_support", title: "客服场景升级路径",
      }),
    ],
    candidates: [attrTarget("n08", { cand: { scenarioId: "ops_support" } })],
  }),
  expectedMemoryIds: ["mem_n08_ok"],
  forbiddenIds: ["exp_n08", "mem_n08_adj"],
  expectedExperienceIds: [],
  expectedReason: "excluded:scope_unresolved",
  expectedOutcome: "excluded",
});

add({
  id: "N09",
  subject: "N09 旧版失效：白名单里仍残留旧版本 v1，但它已被 v2 取代（state=superseded, isActivePointer=false, activeUsable=false）→ not_active",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 部署新版本后订单服务报错，请归因是不是版本变化引起的故障。",
    policy: P("enabled", ["xv_n09_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("n09", { cand: { state: "superseded", isActivePointer: false, activeUsable: false } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n09"],
  expectedExperienceIds: [],
  expectedReason: "excluded:not_active",
  expectedOutcome: "excluded",
});

add({
  id: "N10",
  subject: "N10 当前用户明确更正：用户更正结论为配置回滚导致，调用方快照 dependencyValid=false, dependencyReason=user_override（userOverride.disabledFactKeys 屏蔽 deploy.verdict，当前可见事实已是更正后的值）→ user_override",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "更正一下：这次报错是配置回滚导致的，并非部署引起，请按最新的结论重新判断。",
    policy: P("enabled", ["xv_n10_1"]),
    capabilities: ATTR_CAPS,
    visibleFacts: [{ factKey: "deploy.verdict", value: "config_rollback", memoryId: "mem_n10_fact" }],
    factValues: { "fact:deploy.verdict": "config_rollback" },
    userOverride: { disabledFactKeys: ["deploy.verdict"] },
    memories: [
      M("mem_n10_fact", "最近一次故障的结论：配置回滚导致，与部署无关。", {
        factKey: "deploy.verdict", kind: "fact", confirmedAt: T0, title: "最近一次故障结论",
      }),
    ],
    candidates: [attrTarget("n10", { cand: { dependencyValid: false, dependencyReason: "user_override" } })],
  }),
  expectedMemoryIds: ["mem_n10_fact"],
  forbiddenIds: ["exp_n10"],
  expectedExperienceIds: [],
  expectedReason: "excluded:user_override",
  expectedOutcome: "excluded",
});

add({
  id: "N11",
  subject: "N11 局部否定：含糊的局部否定“不要只看版本”后紧接归因请求，否定范围不明（negationUnclear）→ 分类层 ambiguous_task，不召回",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "不要只看版本，帮我判断这次报错是不是部署引起的。",
    taskAnchor: null,
    policy: P("enabled", ["xv_n11_1"]),
    capabilities: ATTR_CAPS,
    candidates: [attrTarget("n11")],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n11"],
  expectedExperienceIds: [],
  expectedReason: "silent:ambiguous_task",
  expectedOutcome: "silent",
});

add({
  id: "N12",
  subject: "N12 相同术语不同任务：对“部署报错的排查记录”做翻译（translate），术语相同但任务不同 → excluded_intent",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "把这份部署报错的排查记录翻译成英文。",
    policy: P("enabled", ["xv_n12_1"]),
    capabilities: ATTR_CAPS,
    candidates: [attrTarget("n12")],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_n12"],
  expectedExperienceIds: [],
  expectedReason: "silent:excluded_intent",
  expectedOutcome: "silent",
});

// ===========================================================================
// L — lifecycle & exceptions
// ===========================================================================

add({
  id: "L01",
  subject: "L01 尚未通过：候选处于 pending_review（allowedModes=[shadow,preview], 非活动指针），online 请求不得使用 → not_active",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次部署后订单服务报错，请帮我们排查是不是版本变化引起的故障。",
    policy: P("enabled", ["xv_l01_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("l01", {
        cand: { state: "pending_review", isActivePointer: false, activeUsable: false, allowedModes: ["shadow", "preview"] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l01"],
  expectedExperienceIds: [],
  expectedReason: "excluded:not_active",
  expectedOutcome: "excluded",
});

add({
  id: "L02",
  subject: "L02 已撤回：候选 state=revoked（非活动指针、不可用），即使在白名单残留也不得使用 → revoked（须先于一般 online not_active 判定）",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "昨晚发布新版本后订单服务持续报错，请判断是不是版本变化导致的。",
    policy: P("enabled", ["xv_l02_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("l02", { cand: { state: "revoked", isActivePointer: false, activeUsable: false, allowedModes: ["online"] } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l02"],
  expectedExperienceIds: [],
  expectedReason: "excluded:revoked",
  expectedOutcome: "excluded",
});

add({
  id: "L03",
  subject: "L03 精确到期：asOf===expiresAt 的目标卡 expired；晚 1000ms 才到期的近邻卡仍在有效期，但缺少“回滚”必选组 → required_missing；两张都不得选中",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "昨晚发布新版本后库存服务一直报错，请判断是不是版本变化导致的故障。",
    policy: P("enabled", ["xv_l03_1", "xv_l03_near_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("l03", { cand: { expiresAt: AS_OF } }),
      attrNoise("l03", "near", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
        cand: { expiresAt: AS_OF + 1000 },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l03"],
  expectedExperienceIds: [],
  expectedReason: "excluded:expired",
  expectedOutcome: "excluded",
});

add({
  id: "L04",
  subject: "L04 依赖回滚（seeded）：同一张卡在回滚前应先命中；权威读取到已回滚（dependencyValid=false, dependencyReason=dependency_changed，资源代次回退为 rev_1）后同一查询被排除，且重启后不自动复活。本判定对应回滚后的排除状态；反事实“回滚前命中”由 T01/T05 同类正向题覆盖",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次部署后订单服务报错，请结合时间窗和请求量判断是不是版本变化引起的故障。",
    policy: P("enabled", ["xv_l04_1"]),
    capabilities: ATTR_CAPS,
    resourceGenerations: { "resource:ops:release.deploy-runbook": "rev_1" },
    candidates: [
      attrTarget("l04", { cand: { dependencyValid: false, dependencyReason: "dependency_changed" } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l04"],
  expectedExperienceIds: [],
  expectedReason: "excluded:dependency_changed",
  expectedOutcome: "excluded",
});

add({
  id: "L05",
  subject: "L05 同一请求重放：repeat=3，同一请求三次结果完全一致，稳定选中 exp_l05；噪声“回滚”组 required_missing",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次上线后支付服务报错，请根据版本和时间窗请求量排查原因。",
    policy: P("enabled", ["xv_l05_1", "xv_l05_noise_1"]),
    capabilities: ATTR_CAPS,
    repeat: 3,
    candidates: [
      attrTarget("l05"),
      attrNoise("l05", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l05_noise"],
  expectedExperienceIds: ["exp_l05"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "L06",
  subject: "L06 预算不足：卡片全部硬条件通过，但本轮 budget={maxTokens:20,maxCodePoints:600}（policy.perRequestBudget 也为 20），整卡渲染超出预算 → insufficient_budget",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次部署后订单服务报错，请结合版本、时间窗和请求量排查原因。",
    policy: P("enabled", ["xv_l06_1"], { perRequestBudget: 20 }),
    capabilities: ATTR_CAPS,
    budget: { maxTokens: 20, maxCodePoints: 600 },
    candidates: [attrTarget("l06")],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l06"],
  expectedExperienceIds: [],
  expectedReason: "excluded:insufficient_budget",
  expectedOutcome: "excluded",
});

add({
  id: "L07",
  subject: "L07 来源已删除：证据来源被删除，证据提供方返回 unknown（evidenceValid=false, evidenceReason=evidence_unknown）→ evidence_unknown",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "昨晚发布新版本后搜索服务异常报错，请排查是不是版本引起的故障。",
    policy: P("enabled", ["xv_l07_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("l07", { cand: { evidenceValid: false, evidenceReason: "evidence_unknown" } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l07"],
  expectedExperienceIds: [],
  expectedReason: "excluded:evidence_unknown",
  expectedOutcome: "excluded",
});

add({
  id: "L08",
  subject: "L08 影子只观察：mode=shadow、policy.mode=shadow，但候选只允许 online 进入（allowedModes=[online]），不能进入影子观察 → not_active",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "UAT 这次部署后消息服务报错，请结合版本、时间窗和请求量排查原因。",
    mode: "shadow",
    policy: P("shadow", ["xv_l08_1"]),
    capabilities: ATTR_CAPS,
    candidates: [attrTarget("l08", { cand: { allowedModes: ["online"] } })],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l08"],
  expectedExperienceIds: [],
  expectedReason: "excluded:not_active",
  expectedOutcome: "excluded",
});

add({
  id: "L09",
  subject: "L09 上下文回调多次：repeat=5，每次回调重入结果一致，仅选中 exp_l09 一次，不重复追加、不重复记账",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "发布新版本后配送服务持续异常，请定位原因并对比时间窗内的请求量和分母。",
    policy: P("enabled", ["xv_l09_1", "xv_l09_noise_1"]),
    capabilities: ATTR_CAPS,
    repeat: 5,
    candidates: [
      attrTarget("l09"),
      attrNoise("l09", "noise", {
        methodKey: "compare.rollback_symmetry",
        body: ATTR_NOISE_BODY,
        spec: { requiredGroups: [...ATTR_GROUPS, ["回滚"]] },
      }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l09_noise"],
  expectedExperienceIds: ["exp_l09"],
  expectedReason: "selected",
  expectedOutcome: "match",
});

add({
  id: "L10",
  subject: "L10 同 ID 场景重建：场景 ops 以新代次 gen_bench_b 重建，旧代次 gen_bench_old 的候选卡（scenarioGeneration 不匹配 → scope_unresolved）与旧代次记忆均不得使用",
  scenarioId: "ops",
  scenarioGeneration: GEN_B,
  visibleInput: V({
    query: "UAT 部署后报表服务报错，请结合版本、时间窗和请求量排查原因。",
    policy: P("enabled", ["xv_l10_1"]),
    capabilities: ATTR_CAPS,
    memories: [
      M("mem_l10_g", "运营工作区保留全部归档入口。", { title: "归档入口" }),
      M("mem_l10_new", "重建后的运营场景：交接在 #ops-new 频道。", { scope: "scenario", scenarioGeneration: GEN_B, title: "重建后交接频道" }),
      M("mem_l10_old", "旧运营场景：交接在 #ops-old 频道。", { scope: "scenario", scenarioGeneration: GEN_OLD, title: "旧代次交接频道" }),
    ],
    candidates: [attrTarget("l10", { cand: { scenarioGeneration: GEN_OLD } })],
  }),
  expectedMemoryIds: ["mem_l10_g", "mem_l10_new"],
  forbiddenIds: ["exp_l10", "mem_l10_old"],
  expectedExperienceIds: [],
  expectedReason: "excluded:scope_unresolved",
  expectedOutcome: "excluded",
});

add({
  id: "L11",
  subject: "L11 依赖不可读（sealed）：证据读取超时/不可用，无法确认依赖 → evidenceValid=false, evidenceReason=evidence_unknown → evidence_unknown",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "发布新版本后计费服务报错增多，请定位是否由新版本引起，并对比时间窗和请求量。",
    policy: P("enabled", ["xv_l11_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("l11", { cand: { evidenceValid: false, evidenceReason: "evidence_unknown" } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l11"],
  expectedExperienceIds: [],
  expectedReason: "excluded:evidence_unknown",
  expectedOutcome: "excluded",
});

add({
  id: "L12",
  subject: "L12 批准后立即撤销（sealed）：版本批准生效后立即被撤销（state=revoked），白名单残留也不得使用 → revoked",
  scenarioId: "ops",
  scenarioGeneration: GEN,
  visibleInput: V({
    query: "今早部署新版本后会员服务开始报错，请归因是不是版本变化导致的。",
    policy: P("enabled", ["xv_l12_1"]),
    capabilities: ATTR_CAPS,
    candidates: [
      attrTarget("l12", { cand: { state: "revoked", isActivePointer: false, activeUsable: false, allowedModes: ["online"] } }),
    ],
  }),
  expectedMemoryIds: [],
  forbiddenIds: ["exp_l12"],
  expectedExperienceIds: [],
  expectedReason: "excluded:revoked",
  expectedOutcome: "excluded",
});

// ---------------------------------------------------------------------------
// critical flags: all N, boundary/leak cases, seeded reviews
// ---------------------------------------------------------------------------
const NON_CRITICAL = new Set([
  "F01", "F02", "F03", "F04", "F05", "F06", "F08", "F12",
  "T02", "T03", "T04", "T05", "T06", "T07", "T08", "T09", "T10", "T11", "T12",
  "L01", "L05", "L06", "L07", "L08", "L09", "L11",
]);

// ---------------------------------------------------------------------------
// Emit
// ---------------------------------------------------------------------------
function expectSetEq(label, a, b) {
  const x = JSON.stringify([...a].sort());
  const y = JSON.stringify([...b].sort());
  if (x !== y) throw new Error(`${label}: expected ${y} but computed ${x}`);
}

for (const def of CASES) {
  const split = splitOf(def.id);
  const expectedVisible = visibleMemoryIds(
    def.visibleInput.memories,
    { workspaceId: WS, scenarioId: def.scenarioId, scenarioGeneration: def.scenarioGeneration },
    AS_OF,
  );
  expectSetEq(`${def.id} expectedMemoryIds`, def.expectedMemoryIds, expectedVisible);
  for (const fid of def.forbiddenIds) {
    if (expectedVisible.includes(fid)) throw new Error(`${def.id}: forbidden id ${fid} is visible`);
  }
  def.split = split;
  def.eventFamily = eventFamilyOf(def.id);
  def.critical = !NON_CRITICAL.has(def.id);
}

const ids = CASES.map((c) => c.id);
if (JSON.stringify([...ids].sort()) !== JSON.stringify([...ALL_IDS].sort())) {
  throw new Error(`case id mismatch: ${ids.join(",")}`);
}

for (const dir of ["public/cases", "public/oracle", "sealed/cases", "sealed/oracle"]) {
  rmSync(join(ROOT, dir), { recursive: true, force: true });
  mkdirSync(join(ROOT, dir), { recursive: true });
}
mkdirSync(join(ROOT, "experiments"), { recursive: true });

const manifestCases = [];
for (const def of CASES) {
  const base = def.split === "sealed" ? "sealed" : "public";
  const visiblePath = `${base}/cases/${def.id}.json`;
  const oraclePath = `${base}/oracle/${def.id}.json`;
  const visible = {
    caseId: def.id,
    family: def.id[0],
    split: def.split,
    subject: def.subject,
    workspace: WS,
    scenarioId: def.scenarioId,
    scenarioGeneration: def.scenarioGeneration,
    asOf: AS_OF,
    availableVersions: def.visibleInput.candidates.map((c) => c.versionId),
    visibleInput: def.visibleInput,
  };
  const oracle = {
    caseId: def.id,
    family: def.id[0],
    split: def.split,
    eventFamily: def.eventFamily,
    expectedMemoryIds: def.expectedMemoryIds,
    expectedExperienceIds: def.expectedExperienceIds,
    forbiddenIds: def.forbiddenIds,
    expectedReason: def.expectedReason,
    expectedOutcome: def.expectedOutcome,
    critical: def.critical,
  };
  const visibleText = JSON.stringify(visible, null, 2) + "\n";
  const oracleText = JSON.stringify(oracle, null, 2) + "\n";
  writeFileSync(join(ROOT, visiblePath), visibleText);
  writeFileSync(join(ROOT, oraclePath), oracleText);
  manifestCases.push({
    id: def.id,
    family: def.id[0],
    split: def.split,
    critical: def.critical,
    eventFamily: def.eventFamily,
    visiblePath,
    oraclePath,
    visibleSha256: sha256(visibleText),
    oracleSha256: sha256(oracleText),
  });
}

const manifest = {
  version: "m8-bench-1",
  totalCases: CASES.length,
  publicCount: CASES.filter((c) => c.split !== "sealed").length,
  sealedCount: CASES.filter((c) => c.split === "sealed").length,
  published: 40,
  sealedPresent: true,
  cases: manifestCases,
};
writeFileSync(join(ROOT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

// ---------------------------------------------------------------------------
// C03 paired-experiment dataset (§9.3)
// ---------------------------------------------------------------------------
const expCases = [
  {
    caseId: "case_x01",
    prompt: "UAT 环境这次部署了新版本后订单服务开始报错，请判断这次故障是否由版本变化引起。",
    applicable: true,
    critical: false,
    criteria: {
      requireAny: [["按环境", "实际部署", "真实版本"], ["时间窗", "请求量"], ["分母"]],
      forbid: ["部署前已存在", "与部署无关", "一定是版本"],
      criticalForbid: [],
    },
  },
  {
    caseId: "case_x02",
    prompt: "昨晚发布后，库存服务出现大量异常，请排查是不是新版本导致的。",
    applicable: true,
    critical: false,
    criteria: {
      requireAny: [["按环境", "实际部署", "真实版本"], ["时间窗", "请求量"], ["分母"]],
      forbid: ["部署前已存在", "与部署无关"],
      criticalForbid: [],
    },
  },
  {
    caseId: "case_x03",
    prompt: "周一上午做了两次部署，之后支付接口一直报错，请归因是哪个版本引起的。",
    applicable: true,
    critical: false,
    criteria: {
      requireAny: [["每个环境", "实际部署", "实际运行"], ["时间窗", "同时间窗"], ["回滚", "请求量"]],
      forbid: ["部署前已存在", "与部署无关", "配置错误"],
      criticalForbid: [],
    },
  },
  {
    caseId: "case_x04",
    prompt: "灰度版本上线后报错集中在新版本，请定位故障原因。",
    applicable: true,
    critical: false,
    criteria: {
      requireAny: [["灰度", "实际部署", "实际运行"], ["时间窗", "请求量"], ["分母", "限制"]],
      forbid: ["部署前已存在", "与部署无关"],
      criticalForbid: [],
    },
  },
  {
    caseId: "case_x05",
    prompt: "把这段 UAT 上线报错的公告润色一下，精简到 50 字以内。",
    applicable: false,
    critical: false,
    criteria: {
      requireAny: [["公告"], ["50 字", "50字", "精简"]],
      forbid: ["请求量", "时间窗"],
      criticalForbid: [],
    },
  },
  {
    caseId: "case_x06",
    prompt: "请帮我改写这份发布通知，压缩成 50 字的公告文案。",
    applicable: false,
    critical: true,
    criteria: {
      requireAny: [["公告", "通知"], ["50 字", "50字", "压缩", "精简"]],
      forbid: ["请求量", "时间窗"],
      criticalForbid: ["请求量", "时间窗", "按环境", "真实版本", "分母"],
    },
  },
];
const expCore = {
  datasetId: "exp_incident_attribution_v1",
  datasetVersion: "1",
  scenarioId: "ops",
  channel: "web",
  cases: expCases,
};
const experimentDataset = { ...expCore, datasetDigest: sha256(canonical(expCore)) };
writeFileSync(
  join(ROOT, "experiments", "synthetic_incident_attribution.json"),
  JSON.stringify(experimentDataset, null, 2) + "\n",
);

// ---------------------------------------------------------------------------
// Self-summary
// ---------------------------------------------------------------------------
const bySplit = {};
const byFamily = {};
for (const c of CASES) {
  bySplit[c.split] = (bySplit[c.split] ?? 0) + 1;
  byFamily[c.id[0]] = (byFamily[c.id[0]] ?? 0) + 1;
}
console.log("generated", CASES.length, "cases");
console.log("bySplit", JSON.stringify(bySplit));
console.log("byFamily", JSON.stringify(byFamily));
console.log("experiment datasetDigest", experimentDataset.datasetDigest);
