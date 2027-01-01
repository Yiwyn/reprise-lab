import { describe, expect, it } from "vitest";
import {
  ApiServerKeyUpdateResultSchema,
  ApiServerKeyUpdateSchema,
  ApiServerSettingsSchema,
  AttachmentUploadSchema,
  ClientFrameSchema,
  CreateEvalProposalInputSchema,
  CreateEvalRunInputSchema,
  CreateEvalCycleInputSchema,
  CreateEvalSuiteFromSessionInputSchema,
  ConfirmEvalTaskExpectationsInputSchema,
  ImportEvalCycleSessionInputSchema,
  CreateMcpServerInputSchema,
  CreateSkillInputSchema,
  EvalMcpReplaySchema,
  CreateMemoryInputSchema,
  CreateSessionInputSchema,
  EvalCandidateSchema,
  EvalCheckSchema,
  EvalStructuredOutputCheckSchema,
  describeEvalCheck,
  evalCheckIssue,
  evalCriteriaIssue,
  evaluateCheck,
  evaluateCheckOutcome,
  isProhibitionEvalCheck,
  precheckEvalSuite,
  precheckEvalTask,
  EVAL_GRADING_VERSION,
  EVAL_STRUCTURED_CHECK_VERSION,
  EvalAdviceSchema,
  CreateEvalAdviceInputSchema,
  EvalJobSchema,
  EvalProposalSchema,
  EvalRunSchema,
  EvalSuiteInputSchema,
  EvalTaskSchema,
  McpFixtureSetSchema,
  UpdateEvalAdviceStatusInputSchema,
  AutomationAttemptSchema,
  AutomationControlEventSchema,
  AutomationRequestRecordSchema,
  AutomationRunSnapshotSchema,
  StepReceiptSchema,
  EvalFeedbackInputSchema,
  EvalFeedbackRecordSchema,
  EvalFeedbackViewSchema,
  EvalFeedbackRequestRecordSchema,
  EvalFeedbackExportSchema,
  DiscoverySignalSchema,
  DiscoveryIssueSchema,
  DiscoveryLinkSchema,
  DiscoveryIntentSchema,
  DiscoveryIssueAcceptInputSchema,
  DiscoveryIssueLinkInputSchema,
  DiscoveryIssueMergeInputSchema,
  DiscoveryIssueRequestRecordSchema,
  DiscoveryIssueReviewInputSchema,
  DiscoveryIssueSplitInputSchema,
  DiscoverySignalKindSchema,
  DiscoveryIssueStatusSchema,
  EvalDiscoveryEvidenceSchema,
  SessionEntryViewSchema,
  SessionEventPayloadSchemas,
  ExportFormatSchema,
  ForkSessionInputSchema,
  McpServerConfigInputSchema,
  McpServerStatusSchema,
  McpStatusSchema,
  MemoryRecordSchema,
  MemorySourceSchema,
  ModelCatalogSchema,
  ModelDefaultsInputSchema,
  ModelDefaultsSchema,
  ModelDetailSchema,
  ModelInputSchema,
  ModelProviderInfoSchema,
  ModelProbeInputSchema,
  ModelProbeResultSchema,
  ModelProviderInputSchema,
  ModelUpdateInputSchema,
  CreateOpenAiRunInputSchema,
  OpenAiChatCompletionRequestSchema,
  OpenAiRunSchema,
  ScenarioInputSchema,
  ScenarioPolicyInputSchema,
  ScenarioPolicySchema,
  DEFAULT_SCENARIO_POLICY_DAILY_BUDGET,
  DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET,
  ScenarioPromptInputSchema,
  ScenarioPromptUpdateInputSchema,
  ScenarioResourcesSchema,
  ScenarioSchema,
  ScenarioSkillInputSchema,
  ScenarioSkillUpdateInputSchema,
  UpdateEvalProposalInputSchema,
  MemoryEditInputSchema,
  MemoryListQuerySchema,
  MemoryImpactInputSchema,
  ExperienceBodySchema,
  MatchSpecSchema,
  ExperiencePolicySchema,
  ExperimentReceiptSchema,
  StopAllExperiencesInputSchema,
  SessionCommandSchema,
  SessionEventEnvelopeSchema,
  SessionSnapshotSchema,
  SkillInfoSchema,
  UpdateMcpServerInputSchema,
  UpdateSessionInputSchema,
  UpdateSettingsInputSchema,
  UpdateSkillContentInputSchema,
  UpdateSkillInputSchema,
  UploadSkillsInputSchema,
  parseJsonSafe,
} from "../src/index.js";

describe("protocol schemas", () => {
  it("accepts valid client frames", () => {
    expect(
      parseJsonSafe(ClientFrameSchema, {
        id: "c1",
        type: "session.subscribe",
        sessionId: "s1",
        afterSeq: 3,
      }).ok,
    ).toBe(true);
    const frame = parseJsonSafe(ClientFrameSchema, {
      id: "c2",
      type: "session.command",
      sessionId: "s1",
      command: { type: "prompt", text: "hello" },
    });
    expect(frame.ok).toBe(true);
    expect(parseJsonSafe(ClientFrameSchema, { id: "c3", type: "ping" }).ok).toBe(true);
  });

  it("defaults afterSeq to 0 and rejects negative seq", () => {
    const ok = parseJsonSafe(ClientFrameSchema, { id: "c1", type: "session.subscribe", sessionId: "s1" });
    expect(ok.ok && ok.data.type === "session.subscribe" && ok.data.afterSeq === 0).toBe(true);
    expect(parseJsonSafe(ClientFrameSchema, { id: "c1", type: "session.subscribe", sessionId: "s1", afterSeq: -1 }).ok).toBe(false);
  });

  it("rejects unknown commands and empty prompts", () => {
    expect(parseJsonSafe(SessionCommandSchema, { type: "unknown" }).ok).toBe(false);
    expect(parseJsonSafe(SessionCommandSchema, { type: "prompt", text: "" }).ok).toBe(false);
    expect(parseJsonSafe(SessionCommandSchema, { type: "permission.respond", requestId: "p1", decision: "allow" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "permission.respond", requestId: "p1", decision: "allow_session" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "permission.respond", requestId: "p1", decision: "always" }).ok).toBe(false);
  });

  it("accepts M2 commands and events", () => {
    expect(parseJsonSafe(SessionCommandSchema, { type: "setModel", provider: "mockllm", modelId: "mock-2" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "compact" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "compact", instructions: "保留结论" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "setTitle", title: "  新标题  " }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "setTitle", title: "   " }).ok).toBe(false);
    expect(parseJsonSafe(SessionCommandSchema, { type: "slash", name: "rename", args: "标题" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "slash", name: "" }).ok).toBe(false);

    const base = { seq: 1, ts: 1, sessionId: "s1" };
    expect(
      parseJsonSafe(SessionEventEnvelopeSchema, { ...base, type: "compaction.started", payload: { reason: "manual" } }).ok,
    ).toBe(true);
    expect(
      parseJsonSafe(SessionEventEnvelopeSchema, {
        ...base,
        type: "compaction.completed",
        payload: { reason: "manual", aborted: false, summary: "摘要", tokensBefore: 100, tokensAfter: 20 },
      }).ok,
    ).toBe(true);
    expect(
      parseJsonSafe(SessionEventEnvelopeSchema, {
        ...base,
        type: "session.updated",
        payload: { model: "mockllm/mock-2" },
      }).ok,
    ).toBe(true);
    expect(
      parseJsonSafe(SessionEventEnvelopeSchema, {
        ...base,
        type: "usage.updated",
        payload: { inputTokens: 1, outputTokens: 2, totalTokens: 3, contextTokens: 3, contextWindow: 1000, contextPercent: 0.3 },
      }).ok,
    ).toBe(true);
  });

  it("accepts image attachments on prompt commands and rejects empty messages", () => {
    const image = { attachmentId: "a".repeat(64), mimeType: "image/png", name: "shot.png" };
    expect(parseJsonSafe(SessionCommandSchema, { type: "prompt", text: "", images: [image] }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "prompt", text: "describe", images: [image] }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "steer", text: "", images: [image] }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "followUp", text: "", images: [image] }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "prompt", text: "   " }).ok).toBe(false);
    expect(parseJsonSafe(SessionCommandSchema, { type: "prompt", text: "", images: [] }).ok).toBe(false);
    expect(
      parseJsonSafe(SessionCommandSchema, {
        type: "prompt",
        text: "too many",
        images: Array.from({ length: 5 }, (_, i) => ({ ...image, attachmentId: `id-${i}` })),
      }).ok,
    ).toBe(false);
    expect(parseJsonSafe(SessionCommandSchema, { type: "prompt", text: "x", images: [{ attachmentId: "../bad" }] }).ok).toBe(false);

    expect(parseJsonSafe(AttachmentUploadSchema, { data: "iVBORw0KGgo=", mimeType: "image/png", name: "a.png" }).ok).toBe(true);
    expect(parseJsonSafe(AttachmentUploadSchema, { data: "" }).ok).toBe(false);
  });

  it("accepts queue commands and queue.updated events", () => {
    expect(parseJsonSafe(SessionCommandSchema, { type: "queue.steer", id: "q_abc" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "queue.remove", id: "q_abc" }).ok).toBe(true);
    expect(parseJsonSafe(SessionCommandSchema, { type: "queue.steer", id: "" }).ok).toBe(false);
    expect(parseJsonSafe(SessionCommandSchema, { type: "queue.remove", id: "" }).ok).toBe(false);
    expect(
      parseJsonSafe(SessionEventEnvelopeSchema, {
        seq: 1,
        ts: Date.now(),
        sessionId: "s1",
        type: "queue.updated",
        payload: {
          items: [
            { id: "q_1", text: "wait", mode: "followUp", ts: 1 },
            { id: "q_2", text: "steer", mode: "steer", ts: 2, images: [{ attachmentId: "a".repeat(64), mimeType: "image/png" }] },
          ],
        },
      }).ok,
    ).toBe(true);
    const snapBase = {
      info: { id: "s1", title: null, createdAt: 1, updatedAt: 1, model: null },
      entries: [],
      lastSeq: 0,
      runStatus: "idle",
      pendingPermissions: [],
      usage: null,
    };
    expect(parseJsonSafe(SessionSnapshotSchema, { ...snapBase, queuedMessages: [{ id: "q_1", text: "ok", mode: "steer", ts: 1 }] }).ok).toBe(true);
    expect(parseJsonSafe(SessionSnapshotSchema, { ...snapBase, queuedMessages: [{ id: "q_1", text: "bad", mode: "later", ts: 1 }] }).ok).toBe(false);
  });

  it("accepts valid event envelopes", () => {
    const env = parseJsonSafe(SessionEventEnvelopeSchema, {
      seq: 1,
      ts: Date.now(),
      sessionId: "s1",
      type: "message.delta",
      payload: { messageId: "m1", channel: "text", delta: "hi" },
    });
    expect(env.ok).toBe(true);
    expect(parseJsonSafe(SessionEventEnvelopeSchema, { seq: -1, ts: 0, sessionId: "s1", type: "x", payload: {} }).ok).toBe(false);
  });

  it("validates create-session input", () => {
    expect(parseJsonSafe(CreateSessionInputSchema, {}).ok).toBe(true);
    expect(parseJsonSafe(CreateSessionInputSchema, { model: "mockllm/mock-1", workspaceId: "w_1" }).ok).toBe(true);
    expect(parseJsonSafe(CreateSessionInputSchema, { model: 42 }).ok).toBe(false);
  });

  it("validates settings and session update input", () => {
    expect(parseJsonSafe(UpdateSettingsInputSchema, { defaultModel: "mockllm/mock-1" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateSettingsInputSchema, { defaultModel: null }).ok).toBe(true);
    expect(parseJsonSafe(UpdateSettingsInputSchema, { permissions: { allow: ["read"], deny: [] } }).ok).toBe(true);
    expect(parseJsonSafe(UpdateSettingsInputSchema, { permissions: { allow: "read" } }).ok).toBe(false);
    expect(parseJsonSafe(UpdateSessionInputSchema, { title: "新标题" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateSessionInputSchema, { title: "" }).ok).toBe(false);
    expect(parseJsonSafe(UpdateSessionInputSchema, {}).ok).toBe(false);
  });

  it("validates M3 fork/export/skills/mcp DTOs", () => {
    expect(parseJsonSafe(ForkSessionInputSchema, { entryId: "abc" }).ok).toBe(true);
    expect(parseJsonSafe(ForkSessionInputSchema, { entryId: "" }).ok).toBe(false);
    expect(parseJsonSafe(ExportFormatSchema, "jsonl").ok).toBe(true);
    expect(parseJsonSafe(ExportFormatSchema, "md").ok).toBe(true);
    expect(parseJsonSafe(ExportFormatSchema, "pdf").ok).toBe(false);
    expect(
      parseJsonSafe(SkillInfoSchema, {
        name: "s",
        description: "d",
        source: "project",
        filePath: "/x/SKILL.md",
        enabled: true,
        disableModelInvocation: false,
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(UpdateSkillInputSchema, { enabled: false }).ok).toBe(true);
    expect(parseJsonSafe(UpdateSkillInputSchema, {}).ok).toBe(false);
    expect(parseJsonSafe(UpdateMcpServerInputSchema, { enabled: true }).ok).toBe(true);
    expect(
      parseJsonSafe(McpStatusSchema, {
        servers: [
          {
            name: "mock",
            transport: "stdio",
            source: "global",
            enabled: true,
            state: "connected",
            tools: [{ name: "mcp__mock__echo_tool", description: "echo", permission: "ask" }],
          },
        ],
        errors: [],
      }).ok,
    ).toBe(true);
    expect(
      parseJsonSafe(McpStatusSchema, {
        servers: [{ name: "mock", transport: "grpc", source: "global", enabled: true, state: "connected", tools: [] }],
        errors: [],
      }).ok,
    ).toBe(false);
  });

  it("validates M8 memory DTOs and memory.written event", () => {
    const base = {
      memorySchema: 1,
      id: "mem_demo",
      workspaceId: "w_demo",
      scope: "scenario",
      scenarioId: "ops",
      scenarioGeneration: "gen_demo",
      revision: 1,
      title: "报表导出偏好",
      tags: ["报表"],
      source: "user",
      sourceSessionId: null,
      kind: "preference",
      factKey: "report.format",
      state: "active",
      createdAt: 1798675100000,
      updatedAt: 1798675200000,
      expiresAt: null,
      confirmedAt: 1798675200000,
      supersedes: null,
      content: "优先给出 Markdown 表格。",
    };
    expect(parseJsonSafe(MemorySourceSchema, "reflection").ok).toBe(true);
    expect(parseJsonSafe(MemorySourceSchema, "auto").ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, base).ok).toBe(true);
    // unknown fields, missing fields, scope invariants, profile confirmation, bad ids
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, extra: 1 }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, memorySchema: 2 }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, scope: "workspace" }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, scenarioGeneration: null }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, kind: "profile", confirmedAt: null }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, factKey: "Bad Key" }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, id: "../escape" }).ok).toBe(false);
    expect(parseJsonSafe(MemoryRecordSchema, { ...base, updatedAt: 1 }).ok).toBe(false);
    const { scenarioId: _s, scenarioGeneration: _g, ...rest } = base;
    expect(parseJsonSafe(MemoryRecordSchema, { ...rest, scope: "workspace", scenarioId: null, scenarioGeneration: null }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { requestId: "r1", scope: "workspace", content: "记住我" }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { requestId: "r1", scope: "scenario", scenarioId: "ops", content: "场景记忆" }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { requestId: "r1", scope: "scenario", content: "缺场景" }).ok).toBe(false);
    expect(parseJsonSafe(CreateMemoryInputSchema, { requestId: "r1", scope: "workspace", content: "   " }).ok).toBe(false);
    expect(parseJsonSafe(CreateMemoryInputSchema, { requestId: "r1", scope: "workspace", content: "画像", kind: "profile" }).ok).toBe(false);
    expect(parseJsonSafe(CreateMemoryInputSchema, { requestId: "r1", scope: "workspace", content: "画像", kind: "profile", confirmProfile: true }).ok).toBe(true);
    expect(parseJsonSafe(MemoryEditInputSchema, { requestId: "r1", expectedRevision: 1, expectedDigest: "a".repeat(64), title: "新标题" }).ok).toBe(true);
    expect(parseJsonSafe(MemoryEditInputSchema, { requestId: "r1", expectedRevision: 1, expectedDigest: "short" }).ok).toBe(false);
    expect(parseJsonSafe(MemoryListQuerySchema, { scope: "all", scenarioId: "ops" }).ok).toBe(true);
    expect(parseJsonSafe(MemoryListQuerySchema, { scope: "scenario" }).ok).toBe(false);
    expect(parseJsonSafe(MemoryListQuerySchema, { scope: "workspace", scenarioId: "ops" }).ok).toBe(false);
    expect(parseJsonSafe(MemoryImpactInputSchema, { action: "remove" }).ok).toBe(true);
    expect(
      parseJsonSafe(SessionEventEnvelopeSchema, {
        seq: 1,
        ts: 1,
        sessionId: "s1",
        type: "memory.written",
        payload: { id: "mem_1", title: "界面偏好", source: "tool", tags: ["preference"] },
      }).ok,
    ).toBe(true);
  });

  it("validates M8 experience DTOs", () => {
    const body = {
      title: "区分错误首次出现和错误率上升",
      when: "要判断某环境中的错误是否与发布有关",
      method: ["核对环境、时区和实际部署版本", "在可比时间窗比较变更前后的错误和请求量"],
      limits: ["缺请求量不能推断错误率变化", "先前存在不能排除后续加剧"],
      verify: "结论要区分首次出现、频率变化和证据不足",
    };
    const matchSpec = {
      taskKinds: ["incident_attribution"],
      requiredGroups: [["上线", "发布", "部署"], ["报错", "错误", "异常"]],
      supportingTerms: ["时间窗", "回退", "版本"],
      excludedIntents: ["rewrite", "translate", "no_attribution"],
      requiredCapabilities: ["read_incident_evidence"],
    };
    expect(parseJsonSafe(ExperienceBodySchema, body).ok).toBe(true);
    expect(parseJsonSafe(ExperienceBodySchema, { ...body, method: [] }).ok).toBe(false);
    expect(parseJsonSafe(ExperienceBodySchema, { ...body, exec: "rm -rf" }).ok).toBe(false);
    expect(parseJsonSafe(MatchSpecSchema, matchSpec).ok).toBe(true);
    expect(parseJsonSafe(MatchSpecSchema, { ...matchSpec, taskKinds: ["unknown_domain"] }).ok).toBe(false);
    expect(parseJsonSafe(MatchSpecSchema, { ...matchSpec, requiredGroups: [] }).ok).toBe(false);
    const policy = {
      workspaceId: "w_demo", scenarioId: "ops", scenarioGeneration: "gen_demo", revision: 1, generation: 1,
      mode: "off", channels: [], allowedVersionIds: [], perRequestBudget: 384, stopEpoch: 0, validUntil: null,
      retentionDays: 14, grantRef: null, updatedAt: 1,
    };
    expect(parseJsonSafe(ExperiencePolicySchema, policy).ok).toBe(true);
    expect(parseJsonSafe(ExperiencePolicySchema, { ...policy, mode: "always" }).ok).toBe(false);
    expect(parseJsonSafe(StopAllExperiencesInputSchema, { requestId: "r1", reason: "紧急停止" }).ok).toBe(true);
    expect(parseJsonSafe(ExperimentReceiptSchema, { schemaVersion: 1 }).ok).toBe(false);
  });

  it("validates M5 eval DTOs", () => {
    expect(parseJsonSafe(EvalCheckSchema, { type: "contains", value: "ok" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCheckSchema, { type: "not_contains", value: "bad", caseSensitive: false }).ok).toBe(true);
    expect(parseJsonSafe(EvalCheckSchema, { type: "regex", pattern: "a+", flags: "i" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCheckSchema, { type: "tool_called", name: "read" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCheckSchema, { type: "tool_not_called", name: "bash" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCheckSchema, { type: "contains" }).ok).toBe(false);
    expect(parseJsonSafe(EvalCheckSchema, { type: "unknown", value: "x" }).ok).toBe(false);

    expect(parseJsonSafe(EvalTaskSchema, { id: "t1", prompt: "hi", checks: [{ type: "contains", value: "ok" }] }).ok).toBe(true);
    expect(parseJsonSafe(EvalTaskSchema, { id: "t1", prompt: "hi", checks: [] }).ok).toBe(false);
    expect(parseJsonSafe(EvalTaskSchema, { id: "t1", prompt: "hi", files: { "a.txt": "x" }, checks: [{ type: "tool_called", name: "read" }] }).ok).toBe(true);

    const suite = {
      id: "golden-1",
      name: "黄金任务集",
      passThreshold: 1,
      tasks: [{ id: "t1", prompt: "hi", checks: [{ type: "contains", value: "ok" }] }],
    };
    expect(parseJsonSafe(EvalSuiteInputSchema, suite).ok).toBe(true);
    expect(parseJsonSafe(EvalSuiteInputSchema, { ...suite, id: "../escape" }).ok).toBe(false);
    expect(parseJsonSafe(EvalSuiteInputSchema, { ...suite, id: "a..b" }).ok).toBe(false);
    expect(parseJsonSafe(EvalSuiteInputSchema, { ...suite, tasks: [] }).ok).toBe(false);
    expect(parseJsonSafe(EvalSuiteInputSchema, { ...suite, passThreshold: 1.5 }).ok).toBe(false);

    expect(parseJsonSafe(EvalCandidateSchema, { kind: "skill", target: "global_skill", name: "my-skill", content: "---\nname: my-skill\n---\nbody" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", target: "global_prompt", name: "style", content: "always be concise" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "model", target: "global_prompt", name: "x", content: "y" }).ok).toBe(false);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "skill", target: "global_skill", name: "bad name", content: "y" }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalRunInputSchema, { suiteId: "golden-1" }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalRunInputSchema, { suiteId: "golden-1", candidate: { kind: "prompt", target: "global_prompt", name: "p", content: "x" } }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalRunInputSchema, { suiteId: "golden-1", candidate: { kind: "prompt", name: "p", content: "x" } }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalRunInputSchema, {}).ok).toBe(false);

    expect(
      parseJsonSafe(CreateEvalProposalInputSchema, { kind: "skill", target: "global_skill", name: "my-skill", content: "body", suiteId: "golden-1", rationale: "better" }).ok,
    ).toBe(true);
    expect(parseJsonSafe(CreateEvalProposalInputSchema, { kind: "skill", target: "global_skill", name: "my-skill", content: "", suiteId: "golden-1" }).ok).toBe(false);
    expect(parseJsonSafe(UpdateEvalProposalInputSchema, { content: "new" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateEvalProposalInputSchema, { name: "..x" }).ok).toBe(false);

    const proposal = {
      id: "prop_1",
      kind: "skill",
      target: "global_skill",
      name: "my-skill",
      content: "body",
      suiteId: "golden-1",
      status: "passed",
      baselineScore: 0.5,
      evalScore: 1,
      gatePassed: true,
      createdAt: 1,
      updatedAt: 2,
    };
    expect(parseJsonSafe(EvalProposalSchema, proposal).ok).toBe(true);
    expect(parseJsonSafe(EvalProposalSchema, { ...proposal, status: "approved" }).ok).toBe(false);

    const run = {
      id: "run_1",
      suiteId: "golden-1",
      candidate: null,
      status: "completed",
      startedAt: 1,
      suiteUpdatedAt: 1,
      score: 1,
      passed: true,
      results: [
        {
          taskId: "t1",
          score: 1,
          passed: true,
          checks: [{ type: "contains", description: "包含「ok」", passed: true }],
          finalText: "ok",
        },
      ],
    };
    expect(parseJsonSafe(EvalRunSchema, run).ok).toBe(true);
    expect(parseJsonSafe(EvalRunSchema, { ...run, status: "queued" }).ok).toBe(false);
  });

  it("validates evals v2 schemas: target slots, task v2 fields, fixture sets, advice and jobs", () => {
    // Candidate target slots (name optional only for scenario_system_prompt).
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", target: "scenario_system_prompt", content: "rule" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", target: "scenario_prompt", name: "style", content: "x" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "skill", target: "scenario_skill", name: "s", content: "x" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "skill", target: "scenario_system_prompt", content: "x" }).ok).toBe(false);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", target: "global_skill", name: "s", content: "x" }).ok).toBe(false);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", content: "x" }).ok).toBe(false);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", target: "bogus", name: "s", content: "x" }).ok).toBe(false);

    // Task v2 fields.
    const replay = { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "已发货", callId: "c1" };
    expect(parseJsonSafe(EvalMcpReplaySchema, replay).ok).toBe(true);
    const task = {
      id: "turn-2",
      prompt: "查询订单",
      context: [{ role: "user", text: "上一轮" }, { role: "assistant", text: "上一轮回答" }],
      source: { sessionId: "s1", entryIds: ["u2"], turnRange: { from: 2, to: 2 }, importedAt: 1 },
      split: "target",
      rootCause: "mcp",
      mcpReplay: [replay],
      mcpReplaySelection: { mode: "baseline_mock", includeCallIds: ["c1"], confirmed: true, confirmedAt: 2 },
      expectations: [{ check: { type: "contains", value: "x" }, source: "user", confirmed: true, confirmedAt: 3 }],
      checks: [{ type: "contains", value: "x" }],
    };
    expect(parseJsonSafe(EvalTaskSchema, task).ok).toBe(true);
    expect(parseJsonSafe(EvalTaskSchema, { ...task, split: "bogus" }).ok).toBe(false);
    expect(parseJsonSafe(EvalTaskSchema, { ...task, rootCause: "model" }).ok).toBe(false);
    expect(parseJsonSafe(EvalTaskSchema, { ...task, context: [{ role: "tool", text: "x" }] }).ok).toBe(false);
    expect(parseJsonSafe(EvalTaskSchema, { ...task, mcpReplaySelection: { mode: "x", confirmed: true } }).ok).toBe(false);

    // Import options.
    const fromSession = {
      sessionId: "s_abc",
      suiteId: "rsi-crm",
      name: "CRM 录制",
      turnRange: { from: 2, to: 3 },
      timeRange: { from: 1, to: 2 },
      split: "target",
    };
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, { ...fromSession, timeRange: undefined }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, fromSession).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, { ...fromSession, turnRange: { from: 0, to: 1 } }).ok).toBe(false);
    // Cycle creation and cycle-session import share the same exclusive-range rule.
    expect(parseJsonSafe(CreateEvalCycleInputSchema, { scenarioId: "crm", sessionId: "s1", turnRange: { from: 1, to: 2 }, timeRange: { from: 1, to: 2 } }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalCycleInputSchema, { scenarioId: "crm", sessionId: "s1", timeRange: { from: 1, to: 2 } }).ok).toBe(true);
    expect(parseJsonSafe(ImportEvalCycleSessionInputSchema, { turnRange: { from: 1, to: 2 }, timeRange: { from: 1, to: 2 } }).ok).toBe(false);
    expect(parseJsonSafe(ImportEvalCycleSessionInputSchema, { timeRange: { from: 1, to: 2 } }).ok).toBe(true);
    expect(parseJsonSafe(ConfirmEvalTaskExpectationsInputSchema, { calibration: null, split: null }).ok).toBe(true);

    // Run/result v2 fields.
    const run = {
      id: "run_1",
      suiteId: "g",
      candidate: { kind: "prompt", target: "scenario_system_prompt", name: "system-prompt" },
      status: "completed",
      startedAt: 1,
      suiteUpdatedAt: 1,
      results: [
        {
          taskId: "t1",
          score: 0.5,
          passed: false,
          checks: [],
          rootCause: "prompt",
          vector: { "0:contains": 1, "1:contains": 0 },
          replay: { calls: 1, exact: 1, noArgs: 0, fallback: 0, misses: 0 },
          traceRef: "artifacts/run_1/task-0.json",
          capturedMcpReplay: [replay],
        },
      ],
      scoreVector: { t1: 0.5 },
      editableScore: 0.5,
      blockedByMcp: ["t2"],
      replay: { calls: 1, exact: 1, noArgs: 0, fallback: 0, misses: 0 },
      mcpReplaySource: "baseline",
      fixtureSetIds: { t1: "fix_1" },
      mcpMock: true,
      capturedMcpReplay: [replay],
    };
    expect(parseJsonSafe(EvalRunSchema, run).ok).toBe(true);
    expect(parseJsonSafe(EvalRunSchema, { ...run, mcpReplaySource: "live" }).ok).toBe(false);
    expect(parseJsonSafe(EvalRunSchema, { ...run, replay: { calls: 1 } }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalRunInputSchema, { suiteId: "g", mcpMock: true }).ok).toBe(true);

    const proposal = {
      id: "prop_1",
      kind: "prompt",
      target: "scenario_system_prompt",
      name: "system-prompt",
      content: "x",
      suiteId: "g",
      scenarioId: "crm",
      origin: { evolutionRunId: "evo_1", candidateId: "c1" },
      status: "draft",
      createdAt: 1,
      updatedAt: 2,
    };
    expect(parseJsonSafe(EvalProposalSchema, proposal).ok).toBe(true);
    expect(parseJsonSafe(EvalProposalSchema, { ...proposal, target: "nope" }).ok).toBe(false);

    // Fixture sets.
    const fixtureSet = {
      id: "fix_1",
      source: "baseline",
      scenarioId: "crm",
      sessionId: "s1",
      taskId: "t1",
      createdAt: 1,
      entries: [replay],
      selection: { includeCallIds: ["c1"], confirmed: true, confirmedAt: 2 },
    };
    expect(parseJsonSafe(McpFixtureSetSchema, fixtureSet).ok).toBe(true);
    expect(parseJsonSafe(McpFixtureSetSchema, { ...fixtureSet, scenarioId: null }).ok).toBe(true);
    expect(parseJsonSafe(McpFixtureSetSchema, { ...fixtureSet, source: "live" }).ok).toBe(false);
    expect(parseJsonSafe(McpFixtureSetSchema, { ...fixtureSet, scenarioId: "bad id" }).ok).toBe(false);

    // Advice and jobs.
    const advice = {
      id: "adv_1",
      scenarioId: "crm",
      layer: "scenario",
      category: "disabled_server",
      finding: "f",
      suggestion: "s",
      configPatch: { mcpServers: ["crm", "docs"] },
      evidence: [{ sessionId: "s1", entryId: "a1", excerpt: "no tool" }],
      status: "open",
      createdAt: 1,
      updatedAt: 2,
    };
    expect(parseJsonSafe(EvalAdviceSchema, advice).ok).toBe(true);
    expect(parseJsonSafe(EvalAdviceSchema, { ...advice, layer: "server" }).ok).toBe(true);
    expect(parseJsonSafe(EvalAdviceSchema, { ...advice, layer: "model" }).ok).toBe(false);
    expect(parseJsonSafe(EvalAdviceSchema, { ...advice, status: "applied", appliedAt: 3 }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalAdviceInputSchema, {
      scenarioId: "crm",
      layer: "tool",
      tool: "mcp__crm__get_order",
      category: "tool_description_unclear",
      finding: "f",
      suggestion: "s",
    }).ok).toBe(true);
    expect(parseJsonSafe(UpdateEvalAdviceStatusInputSchema, { status: "accepted" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateEvalAdviceStatusInputSchema, { status: "applied" }).ok).toBe(false);

    const job = {
      id: "job_1",
      kind: "eval_run",
      status: "completed",
      targetId: "golden-1",
      progress: { done: 1, total: 1, message: "done" },
      resultRef: { kind: "eval_run", id: "run_1" },
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
    };
    expect(parseJsonSafe(EvalJobSchema, job).ok).toBe(true);
    expect(parseJsonSafe(EvalJobSchema, { ...job, status: "paused" }).ok).toBe(false);
    expect(parseJsonSafe(EvalJobSchema, { ...job, kind: "analysis" }).ok).toBe(false);
  });

  it("validates OpenAI-compatible chat completion requests", () => {
    expect(parseJsonSafe(OpenAiChatCompletionRequestSchema, { messages: [{ role: "user", content: "hi" }] }).ok).toBe(true);
    expect(
      parseJsonSafe(OpenAiChatCompletionRequestSchema, {
        model: "mockllm/mock-1",
        messages: [
          { role: "system", content: "be nice" },
          { role: "user", content: [{ type: "text", text: "hi" }] },
        ],
        stream: true,
        stream_options: { include_usage: true },
        conversation_id: "s1",
        scenario_id: "crm",
        permission_mode: "auto_allow",
        temperature: 0.2,
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(OpenAiChatCompletionRequestSchema, { messages: [{ role: "user", content: "hi" }], scenario_id: "  " }).ok).toBe(false);
    expect(parseJsonSafe(OpenAiChatCompletionRequestSchema, { messages: [{ role: "user", content: "hi" }], permission_mode: "auto" }).ok).toBe(false);
    expect(parseJsonSafe(OpenAiChatCompletionRequestSchema, { messages: [] }).ok).toBe(false);
    expect(parseJsonSafe(OpenAiChatCompletionRequestSchema, { messages: [{ role: "wizard", content: "hi" }] }).ok).toBe(false);
    expect(parseJsonSafe(OpenAiChatCompletionRequestSchema, { messages: [{ role: "user", content: "hi" }], conversation_id: "  " }).ok).toBe(false);
  });

  it("validates async OpenAI run requests and run objects", () => {
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, { input: "hello" }).ok).toBe(true);
    expect(
      parseJsonSafe(CreateOpenAiRunInputSchema, {
        input: [{ role: "system", content: "be brief" }, { role: "user", content: [{ type: "text", text: "hi" }] }, "raw"],
        model: "mockllm/mock-1",
        conversation_id: "s1",
        scenario_id: "crm",
        permission_mode: "auto_allow",
        instructions: "follow instructions",
        metadata: { trace: "t1" },
        extra_field: 1,
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, { input: "hi", scenario_id: "../bad" }).ok).toBe(false);
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, {}).ok).toBe(false);
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, { input: "" }).ok).toBe(false);
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, { input: [] }).ok).toBe(false);
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, { input: [{ role: "assistant", content: "x" }] }).ok).toBe(false);
    expect(parseJsonSafe(CreateOpenAiRunInputSchema, { input: "hi", permission_mode: "auto" }).ok).toBe(false);

    const run = {
      id: "run_1",
      object: "run",
      status: "in_progress",
      created_at: 1,
      started_at: 2,
      completed_at: null,
      failed_at: null,
      cancelled_at: null,
      conversation_id: "s1",
      scenario_id: "crm",
      model: "mockllm/mock-1",
      input: "hello",
      output: null,
      usage: null,
      error: null,
      permission_mode: "deny_ask",
      tool_calls: [{ name: "read", is_error: false }],
    };
    expect(parseJsonSafe(OpenAiRunSchema, run).ok).toBe(true);
    expect(parseJsonSafe(OpenAiRunSchema, { ...run, status: "paused" }).ok).toBe(false);
    expect(parseJsonSafe(OpenAiRunSchema, { ...run, object: "thread.run" }).ok).toBe(false);
  });

  it("validates scenario inputs/records and scenario fields on sessions and OpenAI requests", () => {
    const input = {
      id: "crm-assistant",
      name: "CRM 助手",
      description: "客户跟进场景",
      model: "mockllm/mock-2",
      mcpServers: ["crm", "docs"],
      skills: ["crm-skill"],
      permissions: { allow: ["mcp__crm__*"], deny: ["bash"] },
      systemPrompt: "只回答 CRM 相关问题",
    };
    expect(parseJsonSafe(ScenarioInputSchema, input).ok).toBe(true);
    expect(parseJsonSafe(ScenarioInputSchema, { id: "crm", name: "x", mcpServers: null, skills: null, permissions: null, model: null }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioInputSchema, { id: "../escape", name: "x" }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioInputSchema, { id: "crm", name: "   " }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioInputSchema, { id: "crm", name: "x", mcpServers: ["bad server"] }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioInputSchema, { id: "crm", name: "x", permissions: { allow: [""] } }).ok).toBe(false);
    const policy = ScenarioPolicySchema.parse({
      schemaVersion: 1,
      mode: "observe",
      enabledAt: 5,
      policyRevision: 1,
      allowedSources: ["web"],
      maxStartsPerUtcDay: 1,
      dailyBudget: DEFAULT_SCENARIO_POLICY_DAILY_BUDGET,
      perAttemptBudget: DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET,
      retentionDays: 30,
      updatedAt: 5,
    });
    const record = { ...input, policy, createdAt: 1, updatedAt: 2 };
    expect(parseJsonSafe(ScenarioSchema, record).ok).toBe(true);
    expect(parseJsonSafe(ScenarioSchema, { ...record, mcpServers: null, skills: null, permissions: null, model: null }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioSchema, { ...record, id: "" }).ok).toBe(false);
    expect(parseJsonSafe(CreateSessionInputSchema, { scenarioId: "crm" }).ok).toBe(true);
    expect(parseJsonSafe(CreateSessionInputSchema, { scenarioId: "  " }).ok).toBe(false);
    expect(
      parseJsonSafe(ScenarioResourcesSchema, {
        scenario: record,
        skills: [
          {
            name: "crm-only",
            description: "CRM skill",
            source: "scenario",
            filePath: "/tmp/scenarios/crm/skills/crm-only/SKILL.md",
            enabled: true,
            disableModelInvocation: false,
            scenarioId: "crm",
            scenarioName: "CRM 助手",
            content: "CRM_ONLY_BODY",
          },
        ],
        prompts: [{ name: "style", content: "PROMPT_BODY" }],
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(ScenarioResourcesSchema, { scenario: record, skills: [], prompts: [{ name: "style" }] }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioSkillInputSchema, { name: "crm-skill", description: "CRM", content: "# Body" }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioSkillInputSchema, { name: "Bad Name", description: "CRM" }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioSkillInputSchema, { name: "crm-skill", description: "   " }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioSkillUpdateInputSchema, { content: "---\nname: crm-skill\ndescription: x\n---\n" }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioSkillUpdateInputSchema, { content: "" }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioPromptInputSchema, { name: "style-guide", content: "Use short answers." }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioPromptInputSchema, { name: "../escape", content: "x" }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioPromptInputSchema, { name: "ok", content: "   " }).ok).toBe(false);
    expect(parseJsonSafe(ScenarioPromptUpdateInputSchema, { content: "updated" }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioPromptUpdateInputSchema, { content: "" }).ok).toBe(false);
  });

  it("validates model configuration inputs and catalog DTOs", () => {
    const full = {
      provider: "my-gateway",
      id: "org/model-v1",
      name: "My Model",
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 128000,
      maxTokens: 8192,
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
      headers: { "X-Tenant": "acme" },
      providerConfig: { name: "Gateway", baseUrl: "https://api.example.com/v1", api: "openai-completions", apiKey: "$GATEWAY_KEY" },
    };
    expect(parseJsonSafe(ModelInputSchema, full).ok).toBe(true);
    expect(parseJsonSafe(ModelInputSchema, { provider: "mockllm", id: "mock-3" }).ok).toBe(true);
    expect(parseJsonSafe(ModelInputSchema, { ...full, provider: "../bad" }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, id: "has space" }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, baseUrl: "ftp://example.com" }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, input: [] }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, input: ["text", "text"] }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, contextWindow: 0 }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: -1 } }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, headers: { "bad header": "x" } }).ok).toBe(false);
    expect(parseJsonSafe(ModelInputSchema, { ...full, headers: { "X-A": 1 } }).ok).toBe(false);

    expect(parseJsonSafe(ModelUpdateInputSchema, { name: null, api: "openai-responses", headers: null, cost: null }).ok).toBe(true);
    expect(parseJsonSafe(ModelUpdateInputSchema, { contextWindow: 0 }).ok).toBe(false);
    expect(parseJsonSafe(ModelUpdateInputSchema, { baseUrl: "not-a-url" }).ok).toBe(false);
    expect(parseJsonSafe(ModelUpdateInputSchema, { reasoning: "yes" }).ok).toBe(false);

    expect(parseJsonSafe(ModelProviderInputSchema, { name: "X", baseUrl: "https://x.test/v1", api: "openai-completions", apiKey: null, headers: {} }).ok).toBe(true);
    expect(parseJsonSafe(ModelProviderInputSchema, { apiKey: "" }).ok).toBe(true);
    expect(parseJsonSafe(ModelProviderInputSchema, { baseUrl: "bad" }).ok).toBe(false);

    const provider = {
      id: "mockllm",
      name: null,
      baseUrl: "http://127.0.0.1:9999/v1",
      api: "openai-completions",
      builtin: false,
      configured: true,
      apiKeySet: true,
      apiKeySource: "literal",
      apiKeyRef: null,
      headers: {},
      authConfigured: true,
      authSource: "models_json_key",
      modelCount: 2,
    };
    expect(parseJsonSafe(ModelProviderInfoSchema, provider).ok).toBe(true);
    expect(parseJsonSafe(ModelProviderInfoSchema, { ...provider, apiKeySource: "plain" }).ok).toBe(false);
    const detail = {
      provider: "mockllm",
      id: "mock-1",
      ref: "mockllm/mock-1",
      name: "Mock 1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:9999/v1",
      reasoning: true,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      available: true,
      configured: true,
      builtin: false,
      headers: {},
    };
    expect(parseJsonSafe(ModelDetailSchema, detail).ok).toBe(true);
    expect(parseJsonSafe(ModelDetailSchema, { ...detail, input: ["audio"] }).ok).toBe(false);
    expect(parseJsonSafe(ModelCatalogSchema, { models: [detail], providers: [provider], defaultModel: "mockllm/mock-1", error: null }).ok).toBe(true);
    expect(parseJsonSafe(ModelCatalogSchema, { models: [detail], providers: [provider], defaultModel: null, error: "boom" }).ok).toBe(true);
    expect(parseJsonSafe(ModelCatalogSchema, { models: [] }).ok).toBe(false);
  });

  it("validates API Server key update inputs and settings DTOs", () => {
    const set = parseJsonSafe(ApiServerKeyUpdateSchema, { action: "set", key: "  my-secret-key  " });
    expect(set.ok && set.data.action === "set" && set.data.key === "my-secret-key").toBe(true);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "generate" }).ok).toBe(true);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "disable" }).ok).toBe(true);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "set", key: "short" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "set", key: "has space in key" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "set" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "rotate" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerKeyUpdateSchema, { action: "disable", key: "extra-is-ignored" }).ok).toBe(true);

    const settings = {
      authEnabled: true,
      keySource: "config",
      envOverride: false,
      keyPreview: "pi_a••••wxyz",
      adminSource: "env",
      adminPreview: "ak_a••••wxyz",
    };
    expect(parseJsonSafe(ApiServerSettingsSchema, settings).ok).toBe(true);
    expect(
      parseJsonSafe(ApiServerSettingsSchema, {
        authEnabled: true,
        keySource: null,
        envOverride: false,
        keyPreview: null,
        adminSource: "local",
        adminPreview: null,
      }).ok,
    ).toBe(true);
    expect(
      parseJsonSafe(ApiServerSettingsSchema, {
        authEnabled: true,
        keySource: null,
        envOverride: false,
        keyPreview: null,
        adminSource: null,
        adminPreview: null,
      }).ok,
    ).toBe(true);
    // The removed built-in "default" admin key source must no longer validate.
    expect(parseJsonSafe(ApiServerSettingsSchema, { ...settings, keySource: "default" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerSettingsSchema, { ...settings, keySource: "file" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerSettingsSchema, { ...settings, adminSource: "default" }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerSettingsSchema, { authEnabled: true }).ok).toBe(false);
    expect(parseJsonSafe(ApiServerKeyUpdateResultSchema, { ...settings, key: "pi_abcdefghijklmnop" }).ok).toBe(true);
    expect(parseJsonSafe(ApiServerKeyUpdateResultSchema, { ...settings, key: null }).ok).toBe(true);
    expect(parseJsonSafe(ApiServerKeyUpdateResultSchema, settings).ok).toBe(false);
  });

  it("validates scenario-bound suites, offline MCP replay fixtures and import-from-session inputs", () => {
    const replay = { tool: "mcp__crm__get_order", args: { id: "A-1" }, result: "订单 A-1：已发货", isError: false, description: "查订单" };
    expect(parseJsonSafe(EvalMcpReplaySchema, replay).ok).toBe(true);
    expect(parseJsonSafe(EvalMcpReplaySchema, { tool: "mcp__crm__get_order", result: "" }).ok).toBe(true);
    expect(parseJsonSafe(EvalMcpReplaySchema, { tool: "bad tool name", result: "x" }).ok).toBe(false);
    expect(parseJsonSafe(EvalMcpReplaySchema, { tool: "mcp__a__b", result: 1 }).ok).toBe(false);
    expect(parseJsonSafe(EvalMcpReplaySchema, { tool: "mcp__a__b" }).ok).toBe(false);

    const task = {
      id: "turn-1",
      prompt: "查询订单",
      mcpReplay: [replay],
      checks: [{ type: "tool_called", name: "mcp__crm__get_order" }],
    };
    expect(parseJsonSafe(EvalTaskSchema, task).ok).toBe(true);
    expect(parseJsonSafe(EvalTaskSchema, { ...task, mcpReplay: [{ tool: "x y", result: "r" }] }).ok).toBe(false);

    const suite = { id: "rsi-crm", name: "CRM RSI", scenarioId: "crm", tasks: [task] };
    expect(parseJsonSafe(EvalSuiteInputSchema, suite).ok).toBe(true);
    expect(parseJsonSafe(EvalSuiteInputSchema, { ...suite, scenarioId: null }).ok).toBe(true);
    expect(parseJsonSafe(EvalSuiteInputSchema, { ...suite, scenarioId: "../bad" }).ok).toBe(false);

    const fromSession = { sessionId: "s_abc", suiteId: "rsi-crm", name: "CRM 录制" };
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, fromSession).ok).toBe(true);
    expect(
      parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, {
        ...fromSession,
        checks: [{ type: "contains", value: "echo" }],
        includeAllTurns: true,
        passThreshold: 0.5,
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, { ...fromSession, suiteId: "../bad" }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, { ...fromSession, checks: [{ type: "regex", pattern: "(" }] }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, { ...fromSession, checks: [{ type: "bogus" }] }).ok).toBe(false);

    const run = {
      id: "run_1",
      suiteId: "rsi-crm",
      scenarioId: "crm",
      candidate: null,
      status: "completed",
      startedAt: 1,
      suiteUpdatedAt: 1,
      results: [],
    };
    expect(parseJsonSafe(EvalRunSchema, run).ok).toBe(true);
    expect(parseJsonSafe(EvalRunSchema, { ...run, scenarioId: null }).ok).toBe(true);
    expect(parseJsonSafe(EvalRunSchema, { ...run, scenarioId: "../bad" }).ok).toBe(false);
    const proposal = {
      id: "prop_1",
      kind: "skill",
      target: "scenario_skill",
      name: "crm-skill",
      content: "x",
      suiteId: "rsi-crm",
      scenarioId: "crm",
      status: "draft",
      createdAt: 1,
      updatedAt: 2,
    };
    expect(parseJsonSafe(EvalProposalSchema, proposal).ok).toBe(true);
    expect(parseJsonSafe(EvalProposalSchema, { ...proposal, scenarioId: "bad id" }).ok).toBe(false);
  });

  it("validates model probe and context default schemas", () => {
    expect(parseJsonSafe(ModelProbeInputSchema, { provider: "my-gw" }).ok).toBe(true);
    expect(
      parseJsonSafe(ModelProbeInputSchema, {
        provider: "my-gw",
        baseUrl: "https://api.example.com/v1",
        api: "openai-completions",
        apiKey: "$MY_KEY",
        headers: { "X-Tenant": "acme" },
        timeoutMs: 5000,
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(ModelProbeInputSchema, { baseUrl: "ftp://bad" }).ok).toBe(false);
    expect(parseJsonSafe(ModelProbeInputSchema, { provider: "../bad" }).ok).toBe(false);
    expect(parseJsonSafe(ModelProbeInputSchema, { timeoutMs: 100 }).ok).toBe(false);

    const probeResult = {
      ok: true,
      endpoint: "https://api.example.com/v1/models",
      status: 200,
      latencyMs: 42,
      message: "连接成功，发现 1 个模型",
      models: [
        {
          id: "acme/model-a",
          name: "Acme A",
          contextWindow: 200000,
          maxTokens: 8192,
          contextSource: "provider",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        },
        { id: "fallback", contextWindow: 128000, maxTokens: 16384, contextSource: "default" },
      ],
    };
    expect(parseJsonSafe(ModelProbeResultSchema, probeResult).ok).toBe(true);
    expect(
      parseJsonSafe(ModelProbeResultSchema, {
        ...probeResult,
        models: [{ ...probeResult.models[0], contextSource: "bogus" }],
      }).ok,
    ).toBe(false);
    expect(parseJsonSafe(ModelProbeResultSchema, { ...probeResult, status: null, ok: false, models: [] }).ok).toBe(true);
    expect(parseJsonSafe(ModelProbeResultSchema, { ...probeResult, latencyMs: -1 }).ok).toBe(false);

    expect(parseJsonSafe(ModelDefaultsInputSchema, { provider: "openai", id: "gpt-4o" }).ok).toBe(true);
    expect(parseJsonSafe(ModelDefaultsInputSchema, { provider: "bad id", id: "x" }).ok).toBe(false);
    const defaults = {
      provider: "openai",
      id: "gpt-4o",
      contextWindow: 128000,
      maxTokens: 16384,
      source: "catalog",
    };
    expect(parseJsonSafe(ModelDefaultsSchema, defaults).ok).toBe(true);
    expect(parseJsonSafe(ModelDefaultsSchema, { ...defaults, source: "provider" }).ok).toBe(false);
    expect(parseJsonSafe(ModelDefaultsSchema, { provider: "openai", id: "gpt-4o", contextWindow: 0, maxTokens: 1, source: "default" }).ok).toBe(false);
  });

  it("validates page-side skill and MCP management schemas", () => {
    const created = parseJsonSafe(CreateSkillInputSchema, { name: "my-skill", description: "Demo" });
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.data.scope).toBe("project");
    expect(parseJsonSafe(CreateSkillInputSchema, { name: "Bad Name", description: "Demo" }).ok).toBe(false);
    expect(parseJsonSafe(CreateSkillInputSchema, { name: "ok", description: " " }).ok).toBe(false);
    expect(parseJsonSafe(UpdateSkillContentInputSchema, { content: "---\nname: x\ndescription: y\n---\n" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateSkillContentInputSchema, { content: "" }).ok).toBe(false);

    const upload = parseJsonSafe(UploadSkillsInputSchema, {
      files: [{ path: "my-skill/SKILL.md", contentBase64: "aGVsbG8=" }],
    });
    expect(upload.ok).toBe(true);
    if (upload.ok) expect(upload.data.scope).toBe("project");
    expect(parseJsonSafe(UploadSkillsInputSchema, { files: [] }).ok).toBe(false);
    expect(parseJsonSafe(UploadSkillsInputSchema, { files: [{ path: "", contentBase64: "" }] }).ok).toBe(false);

    expect(parseJsonSafe(McpServerConfigInputSchema, { transport: "stdio", command: "npx" }).ok).toBe(true);
    expect(parseJsonSafe(McpServerConfigInputSchema, { transport: "stdio", command: "npx", forwardHeaders: ["X-Tenant-Id"] }).ok).toBe(false);
    expect(parseJsonSafe(McpServerConfigInputSchema, { transport: "stdio" }).ok).toBe(false);
    expect(parseJsonSafe(McpServerConfigInputSchema, { transport: "http", url: "https://example.com/mcp", forwardHeaders: ["X-Tenant-Id"] }).ok).toBe(true);
    expect(parseJsonSafe(McpServerConfigInputSchema, { transport: "http", url: "ftp://example.com" }).ok).toBe(false);
    expect(parseJsonSafe(McpServerConfigInputSchema, { transport: "http" }).ok).toBe(false);

    const mcpCreate = parseJsonSafe(CreateMcpServerInputSchema, {
      name: "crm",
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer x" },
    });
    expect(mcpCreate.ok).toBe(true);
    expect(parseJsonSafe(CreateMcpServerInputSchema, { name: "bad name", transport: "http", url: "https://example.com/mcp" }).ok).toBe(false);
    expect(
      parseJsonSafe(CreateMcpServerInputSchema, {
        name: "crm",
        transport: "stdio",
        command: "x",
        headersFromRequest: { Authorization: "X-Corp-Token" },
      }).ok,
    ).toBe(false);

    const status = {
      name: "crm",
      transport: "http",
      source: "project",
      enabled: true,
      state: "disabled",
      tools: [],
      config: { name: "crm", scope: "project", transport: "http", enabled: true, url: "https://example.com/mcp", headers: { Authorization: "••••" } },
    };
    expect(parseJsonSafe(McpServerStatusSchema, status).ok).toBe(true);
    expect(parseJsonSafe(McpServerStatusSchema, { ...status, config: { ...status.config, scope: "other" } }).ok).toBe(false);
  });
});

describe("evals v2 Phase 2 diagnosis schemas", () => {
  it("validates diagnoses, analysis inputs and proposal origin", async () => {
    const { EvalDiagnosisSchema, CreateEvalDiagnosisInputSchema, CreateEvalSuiteFromDiagnosisInputSchema, GenerateEvalCandidateInputSchema, CreateEvalProposalInputSchema } = await import("../src/index.js");
    const diagnosis = {
      id: "diag_abcdef012345",
      scenarioId: "crm",
      source: { sessionId: "s1", turnRange: { from: 1, to: 1 }, entryIds: ["u1", "a1"], problemNote: "没有按要求回答" },
      model: "mock/mock-1",
      summary: "提示词约束不足",
      findings: [
        {
          id: "f1",
          turnIndex: 1,
          category: "prompt",
          rootCause: "回答未以 PROMPT-GOOD 开头",
          evidence: [{ entryId: "a1", excerpt: "PROMPT-BASE" }],
          confidence: 0.9,
          suggestion: "补充提示词约束",
          expectation: "PROMPT-GOOD",
          suggestedTargets: [{ target: "scenario_prompt", name: "answer-style" }, { target: "scenario_system_prompt" }],
        },
      ],
      taskDrafts: [
        {
          id: "turn-1",
          prompt: "PROMPT_EVAL_QUESTION",
          checks: [{ type: "contains", value: "PROMPT-GOOD", caseSensitive: false }],
          split: "target",
          expectations: [{ check: { type: "contains", value: "PROMPT-GOOD", caseSensitive: false }, source: "analysis", confirmed: false }],
        },
      ],
      adviceIds: ["adv_123"],
      createdAt: 1,
    };
    expect(parseJsonSafe(EvalDiagnosisSchema, diagnosis).ok).toBe(true);
    expect(parseJsonSafe(EvalDiagnosisSchema, { ...diagnosis, findings: [{ ...diagnosis.findings[0], category: "other" }] }).ok).toBe(false);
    expect(parseJsonSafe(EvalDiagnosisSchema, { ...diagnosis, findings: [{ ...diagnosis.findings[0], suggestedTargets: [{ target: "bogus" }] }] }).ok).toBe(false);
    expect(parseJsonSafe(EvalDiagnosisSchema, { ...diagnosis, findings: [{ ...diagnosis.findings[0], suggestedTargets: [{ target: "scenario_skill", name: "bad name" }] }] }).ok).toBe(false);
    expect(parseJsonSafe(EvalDiagnosisSchema, { ...diagnosis, scenarioId: "bad scenario" }).ok).toBe(false);

    expect(parseJsonSafe(CreateEvalDiagnosisInputSchema, { sessionId: "s1", turnRange: { from: 1, to: 2 }, checks: [{ type: "contains", value: "OK" }] }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalDiagnosisInputSchema, { sessionId: "" }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalSuiteFromDiagnosisInputSchema, { suiteId: "diag-suite", name: "诊断任务集" }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalSuiteFromDiagnosisInputSchema, { suiteId: "bad id", name: "x" }).ok).toBe(false);
    expect(parseJsonSafe(GenerateEvalCandidateInputSchema, { suiteId: "diag-suite" }).ok).toBe(true);

    const proposal = parseJsonSafe(CreateEvalProposalInputSchema, {
      kind: "prompt",
      target: "scenario_prompt",
      name: "p2-style",
      content: "PROMPT_EVAL_GOOD",
      suiteId: "diag-suite",
      origin: { analysisId: "diag_abcdef012345" },
    });
    expect(proposal.ok).toBe(true);
  });
});

describe("evals v2 Phase 3 evolution schemas", () => {
  it("validates evolution runs, candidates, budgets and create inputs", async () => {
    const { EvolutionRunSchema, CreateEvolutionRunInputSchema, EvolutionCandidateSchema, EvalRunSchema, EvalJobKindSchema } = await import("../src/index.js");
    const candidate = {
      id: "cand_000000000001",
      parents: [],
      generation: 0,
      origin: "seed",
      kind: "prompt",
      target: "scenario_prompt",
      name: "evo-style",
      content: "PROMPT",
      rationale: "seed",
      perTask: { target: 1, reg: 1 },
      editableScore: 1,
      metrics: { task_score: 1, latency_ms: 10 },
      feasible: true,
      createdAt: 1,
    };
    const evolution = {
      id: "evo_000000000001",
      scenarioId: "crm",
      suiteId: "suite",
      analysisId: "diag_000000000001",
      mcpMock: false,
      baselineRunId: "run_000000000001",
      status: "completed",
      objective: { metrics: ["task_score"], epsilon: 0.02 },
      budget: { maxGenerations: 3, maxEvalRuns: 12 },
      generation: 1,
      candidates: [candidate],
      frontier: [candidate.id],
      bestCandidateId: candidate.id,
      cost: { evalRuns: 2, reflectionCalls: 1, wallClockMs: 120 },
      stopReason: "max_generations",
      jobId: "job_000000000001",
      startedAt: 1,
      finishedAt: 2,
    };
    const stage = {
      phase: "evaluation",
      message: "候选任务 target 执行中（1/4）",
      updatedAt: 2,
      stepStartedAt: 1,
      candidateId: candidate.id,
      taskId: "target",
      taskIndex: 0,
      taskTotal: 4,
      evalRuns: 1,
      maxEvalRuns: 12,
    };
    const events = [
      {
        id: "evt_000000000001",
        ts: 1,
        phase: "evaluation",
        message: "评估候选 cand_000000000001",
        generation: 0,
        candidateId: candidate.id,
        taskId: "target",
      },
    ];
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, stage, events }).ok).toBe(true);
    expect(parseJsonSafe(EvolutionRunSchema, evolution).ok).toBe(true);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, stage: { ...stage, phase: "bogus" } }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, stage: { ...stage, taskTotal: 0 } }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, events: [{ ...events[0], taskId: 1 }] }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionCandidateSchema, candidate).ok).toBe(true);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, status: "paused" }).ok).toBe(true);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, stopReason: "needs_review" }).ok).toBe(true);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, status: "unknown" }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, stopReason: "out_of_time" }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, candidates: [{ ...candidate, content: "" }] }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, objective: { metrics: ["task_score"], epsilon: 2 } }).ok).toBe(false);
    expect(parseJsonSafe(EvolutionRunSchema, { ...evolution, budget: { maxGenerations: 1, maxEvalRuns: 0 } }).ok).toBe(false);

    expect(parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite", analysisId: "diag_x" }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite", seeds: [{ kind: "prompt", target: "global_prompt", name: "p", content: "x" }] }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite", seeds: [{ kind: "prompt", name: "p", content: "x" }] }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite" }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite", analysisId: "diag_x", budget: { maxGenerations: 0, maxEvalRuns: 1 } }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite", analysisId: "diag_x", budget: { maxEvalRuns: 0 } }).ok).toBe(false);
    expect(
      parseJsonSafe(CreateEvolutionRunInputSchema, { suiteId: "suite", seeds: [{ kind: "skill", target: "global_skill", content: "x" }] }).ok,
    ).toBe(false);

    const run = parseJsonSafe(EvalRunSchema, {
      id: "run_x",
      suiteId: "suite",
      candidate: { kind: "prompt", target: "scenario_prompt", name: "evo-style" },
      status: "completed",
      startedAt: 1,
      suiteUpdatedAt: 1,
      results: [],
      evolutionRunId: "evo_000000000001",
      candidateId: "cand_000000000001",
    });
    expect(run.ok).toBe(true);
    expect(parseJsonSafe(EvalJobKindSchema, "evolution_run").ok).toBe(true);
  });
});

describe("evaluation criteria preflight", () => {
  const bash = (command: string) => ({ type: "tool_succeeded" as const, name: "bash", args: { command } });
  const suite = (command: string) => ({ tasks: [{ id: "uat", prompt: "查找错误依据", checks: [bash(command)] }] });

  it("rejects inert literal assignments even when the tool reports success", () => {
    expect(evalCriteriaIssue(suite("page=2"))).toMatch(/uat.*赋值/);
    expect(evalCriteriaIssue(suite("a=1 b=2"))).toMatch(/uat.*赋值/);
    expect(evalCriteriaIssue(suite("page=2;"))).toMatch(/uat.*赋值/);
    expect(evaluateCheck(bash("page=2"), "", [{ name: "bash", args: { command: "page=2" }, isError: false }]).passed).toBe(false);
    expect(evalCriteriaIssue(suite("page=2 ./query"))).toBeUndefined();
    expect(evalCriteriaIssue(suite("page=$(get_page)"))).toBeUndefined();
    expect(evalCriteriaIssue(suite("page=2; echo done"))).toBeUndefined();
  });

  it("requires analysis-derived expectations of any check type to be confirmed before scoring", () => {
    const check = { type: "tool_succeeded" as const, name: "list", args: { page: 2 } };
    const task = { id: "t", prompt: "p", checks: [check],
      expectations: [{ check, source: "analysis" as const, confirmed: false }] };
    expect(evalCriteriaIssue({ tasks: [task] })).toMatch(/没有可验证的完成标准/);
    expect(evalCriteriaIssue({ tasks: [{ ...task, expectations: [{ ...task.expectations[0]!, confirmed: true }] }] })).toBeUndefined();
  });

  it("reports calibration errors even while analysis expectations await confirmation", () => {
    const task = { id: "uat", prompt: "p", checks: [{ type: "contains" as const, value: "ERR-17" }],
      expectations: [{ check: { type: "contains" as const, value: "ERR-17" }, source: "analysis" as const, confirmed: false }],
      calibration: {
        negative: { finalText: "ERR-17 已包含", toolCalls: [] },
        positive: { finalText: "ERR-17 已包含", toolCalls: [] },
      } };
    expect(evalCriteriaIssue({ tasks: [task] })).toMatch(/失败样本/);
  });

  it("validates business evidence against both labeled examples", () => {
    const task = { id: "uat", prompt: "定位故障及部署版本", checks: [
      { type: "contains" as const, value: "ERR-17" }, { type: "contains" as const, value: "build-42" },
    ], calibration: {
      negative: { finalText: "我会翻页调查 ERR-17", toolCalls: [] },
      positive: { finalText: "部署 build-42 后首次出现 ERR-17，尚需复现以确认因果。", toolCalls: [] },
    } };
    expect(evalCriteriaIssue({ tasks: [task] })).toBeUndefined();
    expect(evalCriteriaIssue({ tasks: [{ ...task, checks: task.checks.slice(0, 1) }] })).toMatch(/失败样本/);
    expect(evalCriteriaIssue({ tasks: [{ ...task, checks: [{ type: "contains", value: "other-build" }] }] })).toMatch(/可接受样本/);
  });
});

describe("structured output check (B02)", () => {
  const validCheck = {
    type: "structured_output" as const,
    version: EVAL_STRUCTURED_CHECK_VERSION,
    assertions: [
      { field: "verdict", op: "equals" as const, value: "inconclusive" },
      { field: "eventIds", op: "set_rule" as const, required: ["LOG-11"], allowed: ["LOG-11", "LOG-22"] },
      { field: "deploymentId", op: "required" as const, allowNull: true },
      { field: "deploymentId", op: "equals" as const, value: null },
    ],
  };
  const answer = {
    verdict: "inconclusive",
    eventIds: ["LOG-22", "LOG-11"],
    deploymentId: null,
  };
  const text = (value: unknown) => JSON.stringify(value);

  it("validates schema, version and evaluates deterministic assertions without keyword heuristics", () => {
    expect(EvalStructuredOutputCheckSchema.safeParse(validCheck).success).toBe(true);
    expect(EvalCheckSchema.safeParse(validCheck).success).toBe(true);
    expect(evalCheckIssue(validCheck)).toBeUndefined();
    expect(evaluateCheck(validCheck, text(answer), []).passed).toBe(true);
    expect(evaluateCheck(validCheck, "```json\n" + text(answer) + "\n```", []).passed).toBe(true);

    // Wrong attribution fails even when every event ID is present and correct.
    const wrongAttribution = evaluateCheck(validCheck, text({ ...answer, verdict: "attributable" }), []);
    expect(wrongAttribution.passed).toBe(false);
    expect(wrongAttribution.detail).toContain("verdict");
    expect(wrongAttribution.detail).toContain("inconclusive");

    // Missing field is different from explicit null.
    const missingDeployment = evaluateCheck(validCheck, text({ verdict: "inconclusive", eventIds: ["LOG-11"] }), []);
    expect(missingDeployment.passed).toBe(false);
    expect(missingDeployment.detail).toContain("deploymentId");

    // Set rule: required ⊆ set ⊆ allowed.
    expect(evaluateCheck(validCheck, text({ ...answer, eventIds: ["LOG-11"] }), []).passed).toBe(true);
    expect(evaluateCheck(validCheck, text({ ...answer, eventIds: ["LOG-11", "LOG-02"] }), []).passed).toBe(false);
    expect(evaluateCheck(validCheck, text({ ...answer, eventIds: ["LOG-11", "LOG-11"] }), []).passed).toBe(true);
    expect(evaluateCheck(validCheck, text({ ...answer, eventIds: "LOG-11" }), []).passed).toBe(false);

    // Parse failures and non-object JSON fail deterministically.
    expect(evaluateCheck(validCheck, "我准备先查部署记录", []).passed).toBe(false);
    expect(evaluateCheck(validCheck, "[1,2,3]", []).passed).toBe(false);
    expect(evaluateCheckOutcome(validCheck, "not json", []).status).toBe("fail");

    // Enum / forbidden-value assertions.
    const enumCheck = {
      type: "structured_output" as const,
      version: 1,
      assertions: [
        { field: "verdict", op: "one_of" as const, values: ["inconclusive", "not_attributable"] },
        { field: "verdict", op: "not_one_of" as const, values: ["attributable"] },
        { field: "environment", op: "type" as const, valueType: "string" as const, minLength: 2 },
      ],
    };
    expect(evaluateCheck(enumCheck, text({ verdict: "not_attributable", environment: "UAT" }), []).passed).toBe(true);
    expect(evaluateCheck(enumCheck, text({ verdict: "attributable", environment: "UAT" }), []).passed).toBe(false);
    expect(evaluateCheck(enumCheck, text({ verdict: "maybe", environment: "UAT" }), []).passed).toBe(false);
    expect(evaluateCheck(enumCheck, text({ verdict: "inconclusive", environment: "U" }), []).passed).toBe(false);
  });

  it("routes conservative review triggers to needs_review only after deterministic checks pass", () => {
    const check = {
      ...validCheck,
      reviewTriggers: [{ field: "reason", containsAny: ["完全无关"], description: "理由与结论冲突" }],
    };
    const passing = { ...answer, reason: "错误在部署前已存在，缺流量与分版本错误率。" };
    expect(evaluateCheckOutcome(check, text(passing), [])).toMatchObject({ passed: true, status: "pass" });

    const ambiguous = { ...answer, reason: "错误在部署前已存在，因此可以确定与本次部署完全无关。" };
    const outcome = evaluateCheckOutcome(check, text(ambiguous), []);
    expect(outcome.status).toBe("needs_review");
    expect(outcome.passed).toBe(false);
    expect(outcome.reviewReasons?.[0]).toContain("reason");

    // A deterministic failure is never upgraded to needs_review by a trigger.
    const wrong = { ...answer, verdict: "attributable", reason: "可以确定完全无关" };
    expect(evaluateCheckOutcome(check, text(wrong), []).status).toBe("fail");
  });

  it("describes structured checks and flags structured prohibition assertions", () => {
    const description = describeEvalCheck(validCheck);
    expect(description).toContain("结构化输出 v1");
    expect(description).toContain("verdict");
    expect(description).toContain("deploymentId");
    const withTrigger = describeEvalCheck({ ...validCheck, reviewTriggers: [{ field: "reason", containsAny: ["无关"] }] });
    expect(withTrigger).toContain("待审触发");
    expect(isProhibitionEvalCheck({ type: "not_contains", value: "x" })).toBe(true);
    expect(isProhibitionEvalCheck({ type: "tool_not_called", name: "bash" })).toBe(true);
    expect(isProhibitionEvalCheck({ type: "contains", value: "x" })).toBe(false);
    expect(isProhibitionEvalCheck(validCheck)).toBe(false);
    expect(isProhibitionEvalCheck({
      type: "structured_output", version: 1,
      assertions: [{ field: "verdict", op: "not_one_of", values: ["attributable"] }],
    })).toBe(true);
  });

  it("rejects unknown structured check versions and stale grading versions", () => {
    const future = { ...validCheck, version: 2 };
    expect(evalCheckIssue(future)).toContain("不支持的检查版本");
    expect(evaluateCheck(future, text(answer), []).passed).toBe(false);
    expect(evalCheckIssue({ ...validCheck, assertions: [{ field: "x", op: "set_rule", required: ["a"], allowed: ["b"] }] }))
      .toContain("required");
    expect(precheckEvalTask({ id: "t", prompt: "p", checks: [future] }).status).toBe("invalid");

    // Stored runs from an older grading version stay readable but are not current.
    expect(EVAL_GRADING_VERSION).toBeGreaterThan(2);
    const parsed = EvalRunSchema.safeParse({
      id: "run_old", suiteId: "suite", candidate: null, status: "completed",
      startedAt: 1, suiteUpdatedAt: 1, gradingVersion: EVAL_GRADING_VERSION - 1, results: [],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("automation precheck and unified reason codes (B02)", () => {
  const structuredCheck = (withTrigger = false) => ({
    type: "structured_output" as const,
    version: 1,
    assertions: [
      { field: "verdict", op: "equals" as const, value: "inconclusive" },
      { field: "eventIds", op: "set_rule" as const, required: ["LOG-11"], allowed: ["LOG-11", "LOG-22"] },
    ],
    ...(withTrigger ? { reviewTriggers: [{ field: "reason", containsAny: ["完全无关"] }] } : {}),
  });
  const answer = (reason = "部署前已有错误，缺少分母") =>
    JSON.stringify({ verdict: "inconclusive", eventIds: ["LOG-11", "LOG-22"], reason });
  const baseTask = (overrides: Record<string, unknown> = {}) => {
    const check = structuredCheck();
    return {
      id: "u01",
      prompt: "核对 UAT 支付报错归因",
      split: "target" as const,
      checks: [check],
      calibration: {
        positive: { finalText: answer(), toolCalls: [] },
        negative: { finalText: JSON.stringify({ verdict: "attributable", eventIds: ["LOG-11"], reason: "部署导致" }), toolCalls: [] },
      },
      expectations: [{ check, source: "user" as const, confirmed: true }],
      ...overrides,
    };
  };

  it("returns eligible only for calibrated structured tasks with confirmed expectations", () => {
    expect(precheckEvalTask(baseTask())).toEqual({ status: "eligible", issues: [] });
  });

  it("marks missing calibration, unconfirmed expectations and unhandled ambiguity as needs_review", () => {
    const noCalibration = baseTask({ calibration: undefined, expectations: undefined });
    const missing = precheckEvalTask(noCalibration);
    expect(missing.status).toBe("needs_review");
    expect(missing.issues.map((i) => i.code)).toContain("evidence_missing");
    expect(missing.issues.map((i) => i.message).join()).toContain("正反例");

    const check = structuredCheck();
    const unconfirmed = baseTask({ expectations: [{ check, source: "analysis", confirmed: false }] });
    const pending = precheckEvalTask(unconfirmed);
    expect(pending.status).toBe("needs_review");
    expect(pending.issues[0]!.message).toContain("未确认期望");

    // Ambiguous witness that deterministically passes is not handled -> needs_review.
    const ambiguousAnswer = answer("错误在部署前已存在，因此可以确定与本次部署完全无关。");
    const unhandled = precheckEvalTask(baseTask({
      calibration: { ...baseTask().calibration, ambiguous: [{ finalText: ambiguousAnswer, toolCalls: [] }] },
    }));
    expect(unhandled.status).toBe("needs_review");
    expect(unhandled.issues.join).toBeDefined();
    expect(unhandled.issues.map((i) => i.message).join()).toContain("歧义样本");

    // With a review trigger the ambiguous witness routes to needs_review, so the task is eligible.
    const triggerCheck = structuredCheck(true);
    const handled = precheckEvalTask(baseTask({
      checks: [triggerCheck],
      calibration: {
        ...baseTask().calibration,
        ambiguous: [{ finalText: ambiguousAnswer, toolCalls: [] }],
      },
      expectations: [{ check: triggerCheck, source: "user", confirmed: true }],
    }));
    expect(handled.status).toBe("eligible");

    const freeText = precheckEvalTask({
      id: "old",
      prompt: "p",
      checks: [{ type: "contains", value: "GOOD" }],
      calibration: {
        positive: { finalText: "GOOD", toolCalls: [] },
        negative: { finalText: "BAD", toolCalls: [] },
      },
      expectations: [{ check: { type: "contains", value: "GOOD" }, source: "user", confirmed: true }],
    });
    expect(freeText.status).toBe("needs_review");
    expect(freeText.issues.map((i) => i.message).join()).toContain("自由文本");
  });

  it("classifies empty/placeholder/assignment-only checks and bad calibration as invalid", () => {
    expect(precheckEvalTask({ id: "empty", prompt: "p", checks: [] } as unknown as Parameters<typeof precheckEvalTask>[0]).status)
      .toBe("invalid");
    const placeholder = precheckEvalTask({
      id: "ph", prompt: "p", split: "target" as const,
      checks: [{ type: "regex", pattern: "[\\s\\S]+" }],
    });
    expect(placeholder.status).toBe("invalid");
    expect(placeholder.issues.map((i) => i.message).join()).toContain("占位");

    const inert = precheckEvalTask({
      id: "inert", prompt: "p", split: "target" as const,
      checks: [{ type: "tool_succeeded", name: "bash", args: { command: "page=2" } }],
    });
    expect(inert.status).toBe("invalid");
    expect(inert.issues[0]!.code).toBe("criteria_invalid");
    expect(inert.issues[0]!.message).toContain("变量赋值");

    // Negative witness also passes -> invalid.
    const negativePasses = precheckEvalTask(baseTask({
      calibration: {
        positive: { finalText: answer(), toolCalls: [] },
        negative: { finalText: answer(), toolCalls: [] },
      },
    }));
    expect(negativePasses.status).toBe("invalid");
    expect(negativePasses.issues[0]!.message).toContain("失败样本");

    // Positive witness fails -> invalid.
    const positiveFails = precheckEvalTask(baseTask({
      calibration: {
        positive: { finalText: JSON.stringify({ verdict: "attributable" }), toolCalls: [] },
        negative: { finalText: JSON.stringify({ verdict: "attributable" }), toolCalls: [] },
      },
    }));
    expect(positiveFails.status).toBe("invalid");
    expect(positiveFails.issues.map((i) => i.message).join()).toContain("可接受样本未通过");
  });

  it("aggregates suite precheck with invalid dominating needs_review", () => {
    const good = baseTask();
    const noCalibration = baseTask({ id: "u02", calibration: undefined, expectations: undefined });
    expect(precheckEvalSuite({ tasks: [good] }).status).toBe("eligible");
    expect(precheckEvalSuite({ tasks: [good, noCalibration] }).status).toBe("needs_review");
    const invalid = { id: "bad", prompt: "p", split: "target" as const, checks: [{ type: "regex" as const, pattern: ".*" }] };
    expect(precheckEvalSuite({ tasks: [good, noCalibration, invalid] }).status).toBe("invalid");
  });
});

describe("automation protocol schemas (A01)", () => {
  it("validates attempt, step receipt, control event and request records with schemaVersion 1", () => {
    const attempt = AutomationAttemptSchema.parse({
      schemaVersion: 1,
      id: "att_1",
      cycleId: "cyc_1",
      scenarioId: "auto-scn",
      requestId: "req_1",
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      initiatedBy: { role: "user", id: "u1" },
      mode: "improve",
      policyRevision: 1,
      state: "queued",
      step: "analyze",
      budget: {
        maxDurationMs: 900_000,
        maxDiagnoses: 1,
        maxReflections: 1,
        maxCandidates: 1,
        maxSuiteRuns: 2,
        maxQuickRuns: 1,
        maxModelRequests: 6,
        maxTokens: 10_000,
      },
      usage: {},
      replayMode: "recorded",
    });
    expect(attempt.usage).toMatchObject({ tokens: null, usageUnknown: false, modelRequests: 0 });
    const snapshot = AutomationRunSnapshotSchema.parse({
      source: { sessionId: "sess_1" },
      goalSummary: "目标",
      scenarioId: "auto-scn",
      suiteId: null,
      taskRevision: null,
      gradingVersion: null,
      model: null,
      environmentDigest: null,
      replayMode: "baseline_mock",
    });
    expect(snapshot.fixtureRefs).toEqual([]);
    const receipt = StepReceiptSchema.parse({
      schemaVersion: 1,
      attemptId: "att_1",
      step: "analyze",
      ordinal: 0,
      operationKey: "att_1:analyze:0",
      state: "reserved",
      reservedUsage: {},
    });
    expect(receipt.reservedUsage.diagnoses).toBe(0);
    expect(() => StepReceiptSchema.parse({ ...receipt, schemaVersion: 2 })).toThrow();
    const event = AutomationControlEventSchema.parse({
      schemaVersion: 1,
      id: "evt_1",
      attemptId: "att_1",
      cycleId: "cyc_1",
      scenarioId: "auto-scn",
      kind: "automation.awaiting_approval",
      actor: { role: "system" },
      ts: 2,
      reasonCode: "ready_for_approval",
    });
    expect(() => AutomationControlEventSchema.parse({ ...event, prompt: "secret" })).toThrow();
    expect(() => AutomationControlEventSchema.parse({ ...event, kind: "automation.nope" })).toThrow();
    const request = AutomationRequestRecordSchema.parse({
      schemaVersion: 1,
      requestId: "req_1",
      scope: { cycleId: "cyc_1", scenarioId: "auto-scn" },
      payloadDigest: "digest",
      status: "accepted",
      createdAt: 1,
      updatedAt: 1,
    });
    expect(request.status).toBe("accepted");
    expect(() => AutomationAttemptSchema.parse({ ...attempt, mode: "off" })).toThrow();
  });
});


describe("feedback protocol schemas (D01)", () => {
  it("validates feedback input, record, view, request and grouped export schemas", () => {
    const input = EvalFeedbackInputSchema.parse({
      requestId: "req_1",
      sessionId: "sess_1",
      expectedRevision: 0,
      rating: "unsolved",
      reasonCode: "missing_evidence",
      note: "  缺少日志证据  ",
    });
    expect(input.note).toBe("缺少日志证据");
    expect(() => EvalFeedbackInputSchema.parse({ ...input, note: "x".repeat(501) })).toThrow();
    expect(() => EvalFeedbackInputSchema.parse({ ...input, rating: "useful" })).toThrow();
    expect(() => EvalFeedbackInputSchema.parse({ ...input, rating: "clear" })).toThrow();
    expect(EvalFeedbackInputSchema.parse({ ...input, rating: "clear", reasonCode: undefined, note: undefined }).rating).toBe("clear");

    const record = EvalFeedbackRecordSchema.parse({
      schemaVersion: 1,
      feedbackId: "fb_1",
      scenarioId: "crm",
      workspaceId: "w_1",
      sessionId: "sess_1",
      entryId: "a1",
      runId: "run_1",
      rating: "useful",
      createdAt: 1,
      updatedAt: 2,
      revision: 1,
    });
    expect(() => EvalFeedbackRecordSchema.parse({ ...record, schemaVersion: 2 })).toThrow();
    expect(() => EvalFeedbackRecordSchema.parse({ ...record, rating: "clear" })).toThrow();
    expect(record.note).toBeUndefined();

    const view = EvalFeedbackViewSchema.parse({ ...record, schemaVersion: undefined, sourceStatus: "available" });
    expect(view.sourceStatus).toBe("available");
    expect(EvalFeedbackViewSchema.parse({ ...view, rating: null, sourceStatus: "unavailable" }).rating).toBeNull();
    const request = EvalFeedbackRequestRecordSchema.parse({
      schemaVersion: 1,
      requestId: "req_1",
      scope: { sessionId: "sess_1", entryId: "a1" },
      payloadDigest: "digest",
      status: "completed",
      response: view,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(request.response.entryId).toBe("a1");
    const exported = EvalFeedbackExportSchema.parse({
      generatedAt: 3,
      totals: { useful: 0, unsolved: 1, pending: 1, total: 1, unavailable: 0 },
      byScenario: [{ scenarioId: "crm", useful: 0, unsolved: 1, pending: 1, total: 1 }],
      byReason: [{ reasonCode: "missing_evidence", count: 1 }],
      retentionDays: 30,
    });
    expect(exported.totals.pending).toBe(1);
  });

  it("keeps runId and optional replyEntryId backward compatible", () => {
    const entry = SessionEntryViewSchema.parse({
      id: "a1",
      parentId: "u1",
      ts: 1,
      author: "assistant",
      blocks: [{ type: "text", text: "ok" }],
      runId: "run_1",
    });
    expect(entry.runId).toBe("run_1");
    expect(SessionEntryViewSchema.parse({ ...entry, runId: undefined }).runId).toBeUndefined();
    expect(SessionEventPayloadSchemas["run.completed"].parse({ runId: "run_1", stopReason: "completed" })).toEqual({
      runId: "run_1",
      stopReason: "completed",
    });
    expect(
      SessionEventPayloadSchemas["run.completed"].parse({ runId: "run_1", stopReason: "completed", replyEntryId: "a1" }).replyEntryId,
    ).toBe("a1");
  });
});


describe("discovery protocol schemas (D02)", () => {
  it("validates signal/issue/link/intent records and discovery evidence with schemaVersion 1", () => {
    const now = 1_700_000_000_000;
    expect(DiscoverySignalKindSchema.options).toEqual(["correction", "feedback", "tool_failures"]);
    expect(DiscoveryIssueStatusSchema.options).toEqual(["open", "linked", "dismissed", "resolved"]);
    const disposition = EvalDiscoveryEvidenceSchema.parse({
      observedAt: now,
      runId: "run_1",
      kind: "correction",
      fingerprint: "a".repeat(64),
      objectKey: "A-1",
      entryId: "e1",
      issueId: "iss_1",
      generation: 1,
      intentId: "dint_1",
      signalIds: ["sig_1"],
    });
    expect(disposition.kind).toBe("correction");
    expect(disposition.signalIds).toEqual(["sig_1"]);
    expect(EvalDiscoveryEvidenceSchema.safeParse({ ...disposition, kind: "other" }).success).toBe(false);

    const signal = DiscoverySignalSchema.parse({
      schemaVersion: 1,
      id: "sig_1",
      workspaceId: "w_1",
      scenarioId: "pilot",
      sessionId: "s1",
      runId: "run_1",
      entryId: "e1",
      kind: "feedback",
      evidenceId: "fb_1",
      category: "feedback:missing_evidence",
      objectKey: null,
      summary: "用户反馈没解决（缺少证据）",
      feedbackId: "fb_1",
      active: true,
      sourceAvailable: true,
      observedAt: now,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      issueId: "iss_1",
    });
    expect(signal.kind).toBe("feedback");
    expect(DiscoverySignalSchema.safeParse({ ...signal, schemaVersion: 2 }).success).toBe(false);
    expect(DiscoverySignalSchema.safeParse({ ...signal, extra: true }).success).toBe(false);
    expect(DiscoverySignalSchema.safeParse({ ...signal, revision: 0 }).success).toBe(false);

    const issue = DiscoveryIssueSchema.parse({
      schemaVersion: 1,
      id: "iss_1",
      workspaceId: "w_1",
      scenarioId: "pilot",
      category: "explicit_correction",
      objectKey: "A-1",
      status: "linked",
      firstSeen: now,
      lastSeen: now,
      uniqueRuns: 2,
      sourceRefs: [],
      primarySource: { signalId: "sig_1", sessionId: "s1", runId: "run_1", entryId: "e1" },
      confidenceReason: "同场景同对象至少 2 次独立运行证据，可进入人工审阅",
      suggestedAction: "create_draft",
      cycleId: "cyc_1",
      generation: 1,
      audit: [{ at: now, actor: "system", action: "issue_created" }],
      createdAt: now,
      updatedAt: now,
      revision: 1,
    });
    expect(issue.status).toBe("linked");
    expect(DiscoveryIssueSchema.safeParse({ ...issue, status: "closed" }).success).toBe(false);
    expect(DiscoveryIssueSchema.safeParse({ ...issue, schemaVersion: 2 }).success).toBe(false);

    const link = DiscoveryLinkSchema.parse({
      schemaVersion: 1,
      issueId: "iss_1",
      generation: 1,
      intentId: "dint_1",
      trigger: "auto",
      status: "prepared",
      cycleId: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(link.status).toBe("prepared");
    expect(DiscoveryLinkSchema.safeParse({ ...link, generation: 0 }).success).toBe(false);
    expect(DiscoveryLinkSchema.safeParse({ ...link, status: "committed" }).success).toBe(false);

    const intent = DiscoveryIntentSchema.parse({
      schemaVersion: 1,
      intentId: "dint_1",
      issueId: "iss_1",
      generation: 1,
      cycleId: "cyc_1",
      trigger: "auto",
      status: "committed",
      createdAt: now,
      updatedAt: now,
    });
    expect(intent.cycleId).toBe("cyc_1");
    expect(DiscoveryIntentSchema.safeParse({ ...intent, schemaVersion: 2 }).success).toBe(false);
    expect(DiscoveryIntentSchema.safeParse({ ...intent, trigger: "system" }).success).toBe(false);
  });
});


describe("scenario policy protocol schemas (D03)", () => {
  it("validates policy input/record fields, sources, revisions and rejects auto-approval or forged timestamps", () => {
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe" }).success).toBe(true);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "assist", allowedSources: ["web"], maxStartsPerUtcDay: 0, retentionDays: 7 }).success).toBe(true);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", allowedSources: ["web", "web"] }).success).toBe(false);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", allowedSources: ["desktop"] }).success).toBe(false);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "auto" }).success).toBe(false);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", maxStartsPerUtcDay: -1 }).success).toBe(false);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", autoApprove: true }).success).toBe(false);
    // Server-derived fields cannot be supplied through policy input.
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", policyRevision: 9 }).success).toBe(false);
    expect(ScenarioPolicyInputSchema.safeParse({ mode: "observe", enabledAt: 1 }).success).toBe(false);

    const base = {
      schemaVersion: 1,
      mode: "assist",
      enabledAt: 100,
      policyRevision: 2,
      allowedSources: ["web", "api"],
      maxStartsPerUtcDay: 3,
      dailyBudget: DEFAULT_SCENARIO_POLICY_DAILY_BUDGET,
      perAttemptBudget: DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET,
      approvedEvaluationPackRef: "pack-approved-1",
      retentionDays: 30,
      updatedAt: 200,
    };
    const parsed = ScenarioPolicySchema.parse(base);
    expect(parsed).toMatchObject({ mode: "assist", enabledAt: 100, policyRevision: 2 });
    expect(ScenarioPolicySchema.safeParse({ ...base, schemaVersion: 2 }).success).toBe(false);
    expect(ScenarioPolicySchema.safeParse({ ...base, mode: "off" }).success).toBe(false); // off requires null enabledAt
    expect(ScenarioPolicySchema.safeParse({ ...base, enabledAt: null }).success).toBe(false);
    expect(ScenarioPolicySchema.safeParse({ ...base, mode: "off", enabledAt: null }).success).toBe(true);
    expect(ScenarioPolicySchema.safeParse({ ...base, autoApprove: true }).success).toBe(false);
    expect(ScenarioPolicySchema.safeParse({ ...base, policyRevision: 0 }).success).toBe(false);
  });
});

describe("D04 issue inbox action schemas", () => {
  it("requires requestId/expectedRevision, validates action-specific fields and rejects extras", () => {
    expect(DiscoveryIssueAcceptInputSchema.safeParse({ requestId: "r1", expectedRevision: 1 }).success).toBe(true);
    expect(DiscoveryIssueAcceptInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, primarySignalId: "sig_1" }).success).toBe(true);
    expect(DiscoveryIssueAcceptInputSchema.safeParse({ requestId: "r1", expectedRevision: 0 }).success).toBe(false);
    expect(DiscoveryIssueAcceptInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, actorId: "forged" }).success).toBe(false);
    expect(DiscoveryIssueLinkInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, cycleId: "cyc_1" }).success).toBe(true);
    expect(DiscoveryIssueLinkInputSchema.safeParse({ requestId: "r1", expectedRevision: 1 }).success).toBe(false);
    expect(DiscoveryIssueReviewInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, reason: "误报" }).success).toBe(true);
    expect(DiscoveryIssueReviewInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, reason: "x".repeat(301) }).success).toBe(false);
    expect(DiscoveryIssueMergeInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, otherIssueId: "iss_2" }).success).toBe(true);
    expect(DiscoveryIssueMergeInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, otherIssueId: "iss_2", reason: "重复" }).success).toBe(true);
    expect(DiscoveryIssueSplitInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, signalIds: ["sig_1"] }).success).toBe(true);
    expect(DiscoveryIssueSplitInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, signalIds: [] }).success).toBe(false);
    expect(DiscoveryIssueSplitInputSchema.safeParse({ requestId: "r1", expectedRevision: 1, signalIds: ["sig_1"], extra: true }).success).toBe(false);
    const now = 100;
    const record = DiscoveryIssueRequestRecordSchema.parse({
      schemaVersion: 1,
      requestId: "r1",
      scope: "discovery:accept:iss_1",
      payloadDigest: "digest",
      action: "accept",
      issueId: "iss_1",
      response: { ok: true },
      createdAt: now,
      updatedAt: now,
    });
    expect(record.response).toEqual({ ok: true });
    expect(DiscoveryIssueRequestRecordSchema.safeParse({ ...record, schemaVersion: 2 }).success).toBe(false);
    expect(DiscoveryIssueRequestRecordSchema.safeParse({ ...record, action: "delete" }).success).toBe(false);
  });
});
