import { describe, expect, it } from "vitest";
import {
  ApiServerKeyUpdateResultSchema,
  ApiServerKeyUpdateSchema,
  ApiServerSettingsSchema,
  ClientFrameSchema,
  CreateEvalProposalInputSchema,
  CreateEvalRunInputSchema,
  CreateEvalSuiteFromSessionInputSchema,
  CreateMcpServerInputSchema,
  CreateSkillInputSchema,
  EvalMcpReplaySchema,
  CreateMemoryInputSchema,
  CreateSessionInputSchema,
  EvalCandidateSchema,
  EvalCheckSchema,
  EvalProposalSchema,
  EvalRunSchema,
  EvalSuiteInputSchema,
  EvalTaskSchema,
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
  ScenarioSchema,
  UpdateEvalProposalInputSchema,
  UpdateMemoryInputSchema,
  SessionCommandSchema,
  SessionEventEnvelopeSchema,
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

  it("validates M4 memory DTOs and memory.written event", () => {
    expect(parseJsonSafe(MemorySourceSchema, "reflection").ok).toBe(true);
    expect(parseJsonSafe(MemorySourceSchema, "auto").ok).toBe(false);
    expect(
      parseJsonSafe(MemoryRecordSchema, {
        id: "mem_1",
        title: "t",
        content: "c",
        tags: ["a"],
        createdAt: 1,
        updatedAt: 2,
        source: "tool",
        sourceSessionId: "s1",
      }).ok,
    ).toBe(true);
    expect(parseJsonSafe(MemoryRecordSchema, { id: "mem_1", title: "t", content: "c", tags: [], createdAt: 1, updatedAt: 2 }).ok).toBe(false);
    expect(parseJsonSafe(CreateMemoryInputSchema, { content: "记住我" }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { content: "记住我", title: "标题", tags: ["a", "b"] }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { content: "   " }).ok).toBe(false);
    expect(parseJsonSafe(CreateMemoryInputSchema, { title: "缺内容" }).ok).toBe(false);
    expect(parseJsonSafe(UpdateMemoryInputSchema, { title: "新标题" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateMemoryInputSchema, { title: "" }).ok).toBe(false);
    expect(parseJsonSafe(UpdateMemoryInputSchema, {}).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { content: "场景记忆", scenarioId: "crm" }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { content: "全局记忆", scenarioId: null }).ok).toBe(true);
    expect(parseJsonSafe(CreateMemoryInputSchema, { content: "坏场景", scenarioId: "../escape" }).ok).toBe(false);
    expect(parseJsonSafe(UpdateMemoryInputSchema, { scenarioId: null }).ok).toBe(true);
    expect(parseJsonSafe(UpdateMemoryInputSchema, { scenarioId: "bad id" }).ok).toBe(false);
    expect(
      parseJsonSafe(MemoryRecordSchema, {
        id: "mem_1",
        title: "t",
        content: "c",
        tags: [],
        createdAt: 1,
        updatedAt: 2,
        source: "user",
        scenarioId: "crm",
      }).ok,
    ).toBe(true);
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

    expect(parseJsonSafe(EvalCandidateSchema, { kind: "skill", name: "my-skill", content: "---\nname: my-skill\n---\nbody" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "prompt", name: "style", content: "always be concise" }).ok).toBe(true);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "model", name: "x", content: "y" }).ok).toBe(false);
    expect(parseJsonSafe(EvalCandidateSchema, { kind: "skill", name: "bad name", content: "y" }).ok).toBe(false);
    expect(parseJsonSafe(CreateEvalRunInputSchema, { suiteId: "golden-1" }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalRunInputSchema, { suiteId: "golden-1", candidate: { kind: "prompt", name: "p", content: "x" } }).ok).toBe(true);
    expect(parseJsonSafe(CreateEvalRunInputSchema, {}).ok).toBe(false);

    expect(
      parseJsonSafe(CreateEvalProposalInputSchema, { kind: "skill", name: "my-skill", content: "body", suiteId: "golden-1", rationale: "better" }).ok,
    ).toBe(true);
    expect(parseJsonSafe(CreateEvalProposalInputSchema, { kind: "skill", name: "my-skill", content: "", suiteId: "golden-1" }).ok).toBe(false);
    expect(parseJsonSafe(UpdateEvalProposalInputSchema, { content: "new" }).ok).toBe(true);
    expect(parseJsonSafe(UpdateEvalProposalInputSchema, { name: "..x" }).ok).toBe(false);

    const proposal = {
      id: "prop_1",
      kind: "skill",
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
    const record = { ...input, createdAt: 1, updatedAt: 2 };
    expect(parseJsonSafe(ScenarioSchema, record).ok).toBe(true);
    expect(parseJsonSafe(ScenarioSchema, { ...record, mcpServers: null, skills: null, permissions: null, model: null }).ok).toBe(true);
    expect(parseJsonSafe(ScenarioSchema, { ...record, id: "" }).ok).toBe(false);
    expect(parseJsonSafe(CreateSessionInputSchema, { scenarioId: "crm" }).ok).toBe(true);
    expect(parseJsonSafe(CreateSessionInputSchema, { scenarioId: "  " }).ok).toBe(false);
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

    const settings = { authEnabled: true, keySource: "config", envOverride: false, keyPreview: "pi_a••••wxyz" };
    expect(parseJsonSafe(ApiServerSettingsSchema, settings).ok).toBe(true);
    expect(parseJsonSafe(ApiServerSettingsSchema, { authEnabled: false, keySource: null, envOverride: false, keyPreview: null }).ok).toBe(true);
    expect(parseJsonSafe(ApiServerSettingsSchema, { ...settings, keySource: "file" }).ok).toBe(false);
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
      results: [],
    };
    expect(parseJsonSafe(EvalRunSchema, run).ok).toBe(true);
    expect(parseJsonSafe(EvalRunSchema, { ...run, scenarioId: null }).ok).toBe(true);
    expect(parseJsonSafe(EvalRunSchema, { ...run, scenarioId: "../bad" }).ok).toBe(false);
    const proposal = {
      id: "prop_1",
      kind: "skill",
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
