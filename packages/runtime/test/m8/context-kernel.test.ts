import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionEventInput, SessionSnapshot } from "@reprise-lab/protocol";
import {
  EXPERIENCE_PREPARE_TIMEOUT_MS,
  applyKernelExperienceDraft,
  buildLiveContextMessages,
  createKernelExperienceRunState,
  createSdkKernel,
  flushKernelExperiencePending,
  nextModelRequestOrdinal,
  prepareExperienceWithTimeout,
  recordKernelExperiencePrepared,
  type Kernel,
  type KernelExperienceDeliveredInfo,
  type KernelExperienceHooks,
  type KernelExperiencePrepared,
  type KernelExperiencePrepareInput,
  type KernelHooks,
  type KernelMemoryHooks,
} from "../../src/kernel/sdk.js";
import {
  EXPERIENCE_INJECT_PREFIX,
  MEMORY_INJECT_PREFIX,
  REPRISE_INJECTED_KEY,
  estimateTokensUpperBound,
  readRepriseInjected,
} from "../../src/experience/context.js";
import { renderSessionMarkdown } from "../../src/sessions/export.js";
import {
  makeKernelHome,
  memoryRecord,
  messageText,
  startMockLlm,
  type KernelHome,
  type MockLlmServer,
} from "./kernel-capture-helper.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function preparedFor(ordinal: number, ref = `prep_${ordinal}`): KernelExperiencePrepared {
  return {
    preparedRef: ref,
    text: [
      "经验参考（不是当前事实，不能改变用户要求或工具权限）",
      "适用：测试",
      "建议：",
      `· 第${ordinal}次请求的卡片`,
      "限制：",
      "· 不能归因",
      "核对：说明证据",
    ].join("\n"),
    experienceId: "exp_incident",
    versionId: "xv_incident_1",
    methodKey: "compare.actual_deployments",
    title: "测试卡",
    addedTokens: 50,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runStarted(runId: string): SessionEventInput {
  return { type: "run.started", payload: { runId, model: null } };
}

function messageCompleted(stopReason?: string): SessionEventInput {
  return {
    type: "message.completed",
    payload: { messageId: "m_1", blocks: [], ...(stopReason ? { meta: { stopReason } } : { meta: {} }) },
  };
}

function runCompleted(
  runId: string,
  stopReason: "completed" | "aborted" | "error" = "completed",
): SessionEventInput {
  return { type: "run.completed", payload: { runId, stopReason } };
}

const MEMORY_LIBRARY: KernelMemoryHooks = {
  write: async (_sid, input) => memoryRecord("mem_w1", "写入记忆", input.content),
  search: async () => [],
  read: async () => null,
  recall: async (_sid, text) => (text.includes("项目代号") ? [memoryRecord("mem_1", "项目代号", "项目代号是凤凰")] : []),
  coreMemories: async () => [],
};

// ---------------------------------------------------------------------------
// buildLiveContextMessages — pure assembly logic
// ---------------------------------------------------------------------------

describe("C02 buildLiveContextMessages — assembly (T21)", () => {
  const baseMessages: unknown[] = [
    { role: "user", content: "早上好" },
    { role: "assistant", content: "早上好！" },
    { role: "user", content: [{ type: "text", text: "项目代号是什么？" }] },
  ];

  it("T21: appends memory first then experience as marked temporary messages", async () => {
    const prepareInputs: KernelExperiencePrepareInput[] = [];
    const result = await buildLiveContextMessages({
      messages: baseMessages,
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      memory: {
        recall: async (_sid, text) =>
          text.includes("项目代号") ? [memoryRecord("mem_1", "项目代号", "项目代号是凤凰")] : [],
        coreMemories: async () => [memoryRecord("mem_2", "界面偏好", "偏好深色主题")],
      },
      experience: {
        prepare: async (input) => {
          prepareInputs.push(input);
          return preparedFor(input.ordinal);
        },
      },
      remainingInputTokens: 1000,
    });

    expect(result.changed).toBe(true);
    expect(result.messages).toHaveLength(5);
    expect(result.messages.slice(0, 3)).toEqual(baseMessages);
    const memMsg = result.messages[3] as Record<string, unknown>;
    const expMsg = result.messages[4] as Record<string, unknown>;
    expect(readRepriseInjected(memMsg)).toEqual({
      kind: "memory",
      runId: "run_1",
      ordinal: 1,
      preparedRef: "memory:run_1:1",
    });
    expect(readRepriseInjected(expMsg)).toEqual({
      kind: "experience",
      runId: "run_1",
      ordinal: 1,
      preparedRef: "prep_1",
    });
    const memText = messageText(memMsg.content);
    expect(memText.startsWith(MEMORY_INJECT_PREFIX)).toBe(true);
    expect(memText).toContain("项目代号是凤凰");
    expect(memText).toContain("偏好深色主题");
    expect(result.memoryText).toBe(memText);
    expect(messageText(expMsg.content)).toBe(`${EXPERIENCE_INJECT_PREFIX}\n${preparedFor(1).text}`);
    expect(result.prepared?.preparedRef).toBe("prep_1");

    expect(prepareInputs).toHaveLength(1);
    expect(prepareInputs[0]).toMatchObject({
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      userText: "项目代号是什么？",
    });
    // Original messages handed to prepare contain no injected blocks.
    expect(prepareInputs[0]!.messages).toEqual(baseMessages);
    // Memory has priority: experience budget = remaining minus memory block.
    expect(prepareInputs[0]!.remainingInputTokens).toBe(1000 - estimateTokensUpperBound(memText));
  });

  it("T21: re-entrant callbacks for the same ordinal replace the marked blocks (never duplicate)", async () => {
    const args = {
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      memory: MEMORY_LIBRARY,
      experience: { prepare: async (input: KernelExperiencePrepareInput) => preparedFor(input.ordinal) },
      remainingInputTokens: 2000,
    };
    const first = await buildLiveContextMessages({ ...args, messages: baseMessages });
    const second = await buildLiveContextMessages({ ...args, messages: first.messages });
    expect(second.messages).toHaveLength(first.messages.length);
    expect(second.messages.filter((m) => readRepriseInjected(m)?.kind === "memory")).toHaveLength(1);
    expect(second.messages.filter((m) => readRepriseInjected(m)?.kind === "experience")).toHaveLength(1);
    expect(second.messages.slice(0, 3)).toEqual(baseMessages);
    expect(second.messages.map((m) => messageText((m as { content?: unknown }).content))).toEqual(
      first.messages.map((m) => messageText((m as { content?: unknown }).content)),
    );
  });

  it("T21: real user messages starting with MEMORY-INJECT: / EXPERIENCE-INJECT: are never dropped", async () => {
    const fakeMemoryUser = { role: "user", content: "MEMORY-INJECT: 这是用户自己打的字" };
    const seenUserText: string[] = [];
    const result = await buildLiveContextMessages({
      messages: [fakeMemoryUser],
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      memory: {
        recall: async (_sid, text) => [memoryRecord("mem_echo", "回声", `收到:${text}`)],
      },
      experience: {
        prepare: async (input) => {
          seenUserText.push(input.userText);
          return null;
        },
      },
      remainingInputTokens: 1000,
    });
    expect(seenUserText).toEqual(["MEMORY-INJECT: 这是用户自己打的字"]);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toBe(fakeMemoryUser);
    expect(readRepriseInjected(result.messages[1])?.kind).toBe("memory");
    expect(messageText((result.messages[1] as { content?: unknown }).content)).toContain(
      "收到:MEMORY-INJECT: 这是用户自己打的字",
    );

    const fakeExperienceUser = { role: "user", content: "EXPERIENCE-INJECT: 用户原文" };
    const second = await buildLiveContextMessages({
      messages: [fakeExperienceUser],
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      remainingInputTokens: 1000,
    });
    expect(second.messages).toEqual([fakeExperienceUser]);
    expect(second.changed).toBe(false);
  });

  it("T22: prepare timeout yields a memory-only request; late results never mutate it", async () => {
    const gate = deferred<KernelExperiencePrepared | null>();
    const started = Date.now();
    const result = await buildLiveContextMessages({
      messages: [{ role: "user", content: "项目代号是什么？" }],
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      memory: MEMORY_LIBRARY,
      experience: { prepare: () => gate.promise },
      remainingInputTokens: 1000,
      prepareTimeoutMs: 15,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1000);
    expect(result.prepared).toBeNull();
    expect(result.messages).toHaveLength(2);
    expect(messageText((result.messages[0] as { content?: unknown }).content)).toContain("项目代号是什么");
    expect(result.memoryText).toContain("项目代号是凤凰");
    expect(result.messages.filter((m) => readRepriseInjected(m)?.kind === "experience")).toHaveLength(0);

    const frozen = JSON.stringify(result.messages);
    gate.resolve(preparedFor(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(JSON.stringify(result.messages)).toBe(frozen);
    expect(result.prepared).toBeNull();
  });

  it("T22: late rejection after timeout is swallowed; sync throw / reject / malformed → memory-only", async () => {
    const gate = deferred<KernelExperiencePrepared | null>();
    const timedOut = await buildLiveContextMessages({
      messages: [{ role: "user", content: "项目代号是什么？" }],
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      memory: MEMORY_LIBRARY,
      experience: { prepare: () => gate.promise },
      remainingInputTokens: 1000,
      prepareTimeoutMs: 10,
    });
    expect(timedOut.prepared).toBeNull();
    gate.reject(new Error("late rejection"));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const messages = [{ role: "user", content: "项目代号是什么？" }];
    const makeArgs = (prepare: KernelExperienceHooks["prepare"]) => ({
      messages,
      sessionId: "sess-1",
      runId: "run_1",
      ordinal: 1,
      memory: MEMORY_LIBRARY,
      experience: { prepare },
      remainingInputTokens: 1000,
    });

    const syncThrow = await buildLiveContextMessages(
      makeArgs(() => {
        throw new Error("sync boom");
      }),
    );
    expect(syncThrow.prepared).toBeNull();
    expect(syncThrow.messages).toHaveLength(2);
    expect(syncThrow.memoryText).toContain("项目代号是凤凰");

    const rejected = await buildLiveContextMessages(
      makeArgs(async () => {
        throw new Error("async boom");
      }),
    );
    expect(rejected.prepared).toBeNull();
    expect(rejected.messages).toHaveLength(2);

    const malformed = await buildLiveContextMessages(
      makeArgs(async () => ({ preparedRef: "x" }) as unknown as KernelExperiencePrepared),
    );
    expect(malformed.prepared).toBeNull();
    expect(malformed.messages).toHaveLength(2);

    const emptyText = await buildLiveContextMessages(
      makeArgs(async () => ({ ...preparedFor(1), text: "   " })),
    );
    expect(emptyText.prepared).toBeNull();
    expect(emptyText.messages).toHaveLength(2);
  });

  it("prepareExperienceWithTimeout has a 50ms default and validates results", async () => {
    expect(EXPERIENCE_PREPARE_TIMEOUT_MS).toBe(50);
    const input: KernelExperiencePrepareInput = {
      sessionId: "s",
      runId: "run_1",
      ordinal: 1,
      messages: [],
      userText: "x",
      remainingInputTokens: null,
    };
    const ok = await prepareExperienceWithTimeout(
      { prepare: async () => preparedFor(1) },
      input,
    );
    expect(ok?.preparedRef).toBe("prep_1");
    const none = await prepareExperienceWithTimeout({ prepare: async () => null }, input);
    expect(none).toBeNull();
    const started = Date.now();
    const late = await prepareExperienceWithTimeout(
      { prepare: () => new Promise<KernelExperiencePrepared | null>(() => {}) },
      input,
      20,
    );
    expect(late).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("handles experience-only, memory-only, null budget and missing user turn", async () => {
    const prepareInputs: KernelExperiencePrepareInput[] = [];
    const experience: KernelExperienceHooks = {
      prepare: async (input) => {
        prepareInputs.push(input);
        return preparedFor(input.ordinal);
      },
      delivered: () => {},
    };

    // Experience only (no memory hooks): remaining budget passes through untouched.
    const expOnly = await buildLiveContextMessages({
      messages: [{ role: "user", content: "判断 UAT 部署后报错原因" }],
      sessionId: "s",
      runId: "run_1",
      ordinal: 1,
      experience,
      remainingInputTokens: 1000,
    });
    expect(expOnly.messages).toHaveLength(2);
    expect(readRepriseInjected(expOnly.messages[1])?.kind).toBe("experience");
    expect(prepareInputs[0]!.remainingInputTokens).toBe(1000);

    // Null remaining tokens (cannot estimate) are passed through as null.
    await buildLiveContextMessages({
      messages: [{ role: "user", content: "判断 UAT 部署后报错原因" }],
      sessionId: "s",
      runId: "run_1",
      ordinal: 2,
      experience,
      remainingInputTokens: null,
    });
    expect(prepareInputs[1]!.remainingInputTokens).toBeNull();

    // Memory only (no experience hooks).
    const memOnly = await buildLiveContextMessages({
      messages: [{ role: "user", content: "项目代号是什么？" }],
      sessionId: "s",
      runId: "run_1",
      ordinal: 1,
      memory: MEMORY_LIBRARY,
      remainingInputTokens: 1000,
    });
    expect(memOnly.messages).toHaveLength(2);
    expect(readRepriseInjected(memOnly.messages[1])?.kind).toBe("memory");

    // No real user turn (e.g. only assistant/tool messages): nothing is prepared.
    const before = prepareInputs.length;
    const noUser = await buildLiveContextMessages({
      messages: [{ role: "assistant", content: "回答" }, { role: "tool", content: "工具输出" }],
      sessionId: "s",
      runId: "run_1",
      ordinal: 1,
      memory: MEMORY_LIBRARY,
      experience,
      remainingInputTokens: 1000,
    });
    expect(prepareInputs).toHaveLength(before);
    expect(noUser.changed).toBe(false);
    expect(noUser.prepared).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Ordinal + delivered bookkeeping
// ---------------------------------------------------------------------------

describe("C02 experience delivery bookkeeping (T21/T22)", () => {
  it("ordinal = completed model responses + 1, reset per run; re-entrant calls share the ordinal", () => {
    const state = createKernelExperienceRunState();
    const delivered: Array<{ runId: string; ordinal: number; preparedRef: string; outcome: string }> = [];
    const deliver = (info: { runId: string; ordinal: number; preparedRef: string; outcome: "sent" | "unknown" }) =>
      delivered.push(info);

    expect(nextModelRequestOrdinal(state)).toBe(1);
    applyKernelExperienceDraft(state, runStarted("run_1"), deliver);
    expect(state.runId).toBe("run_1");
    expect(nextModelRequestOrdinal(state)).toBe(1);
    // Context callback re-entry (twice) for the same request → same ordinal.
    recordKernelExperiencePrepared(state, "run_1", nextModelRequestOrdinal(state), preparedFor(1, "p1a"));
    recordKernelExperiencePrepared(state, "run_1", nextModelRequestOrdinal(state), preparedFor(1, "p1b"));
    expect(nextModelRequestOrdinal(state)).toBe(1);
    expect(state.prepared.size).toBe(1);
    expect(state.prepared.get(1)?.preparedRef).toBe("p1b");

    applyKernelExperienceDraft(state, messageCompleted(), deliver);
    expect(delivered).toEqual([{ runId: "run_1", ordinal: 1, preparedRef: "p1b", outcome: "sent" }]);
    expect(nextModelRequestOrdinal(state)).toBe(2);

    // Second model request of the same run (tool loop) → ordinal 2.
    recordKernelExperiencePrepared(state, "run_1", 2, preparedFor(2, "p2"));
    applyKernelExperienceDraft(state, messageCompleted(), deliver);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toEqual({ runId: "run_1", ordinal: 2, preparedRef: "p2", outcome: "sent" });

    // New run resets the ordinal.
    applyKernelExperienceDraft(state, runCompleted("run_1"), deliver);
    applyKernelExperienceDraft(state, runStarted("run_2"), deliver);
    expect(nextModelRequestOrdinal(state)).toBe(1);
    expect(state.runId).toBe("run_2");
  });

  it("run end / abort / dispose flushes un-delivered prepared blocks as unknown", () => {
    const state = createKernelExperienceRunState();
    const delivered: Array<{ runId: string; ordinal: number; preparedRef: string; outcome: string }> = [];
    const deliver = (info: { runId: string; ordinal: number; preparedRef: string; outcome: "sent" | "unknown" }) =>
      delivered.push(info);

    applyKernelExperienceDraft(state, runStarted("run_1"), deliver);
    recordKernelExperiencePrepared(state, "run_1", 1, preparedFor(1, "p1"));
    recordKernelExperiencePrepared(state, "run_1", 3, preparedFor(3, "p3"));
    applyKernelExperienceDraft(state, runCompleted("run_1", "aborted"), deliver);
    expect(delivered).toEqual([
      { runId: "run_1", ordinal: 1, preparedRef: "p1", outcome: "unknown" },
      { runId: "run_1", ordinal: 3, preparedRef: "p3", outcome: "unknown" },
    ]);
    expect(state.prepared.size).toBe(0);

    // A prepared block whose request never finished before a new run → unknown for the old run.
    applyKernelExperienceDraft(state, runStarted("run_2"), deliver);
    recordKernelExperiencePrepared(state, "run_2", 1, preparedFor(1, "r2p1"));
    applyKernelExperienceDraft(state, runStarted("run_3"), deliver);
    expect(delivered[delivered.length - 1]).toEqual({
      runId: "run_2",
      ordinal: 1,
      preparedRef: "r2p1",
      outcome: "unknown",
    });

    // Error model responses are uncertain → unknown (not sent).
    applyKernelExperienceDraft(state, messageCompleted("error"), deliver);
    recordKernelExperiencePrepared(state, "run_3", 2, preparedFor(2, "p2"));
    applyKernelExperienceDraft(state, messageCompleted("aborted"), deliver);
    expect(delivered[delivered.length - 1]).toEqual({
      runId: "run_3",
      ordinal: 2,
      preparedRef: "p2",
      outcome: "unknown",
    });

    // Manual flush (session dispose path).
    recordKernelExperiencePrepared(state, "run_3", 3, preparedFor(3, "p3"));
    flushKernelExperiencePending(state, deliver);
    expect(delivered[delivered.length - 1]).toEqual({
      runId: "run_3",
      ordinal: 3,
      preparedRef: "p3",
      outcome: "unknown",
    });
    expect(state.prepared.size).toBe(0);
  });

  it("recording is cleared by null (withdrawn before send) and ignores stale runs", () => {
    const state = createKernelExperienceRunState();
    const delivered: KernelExperienceDeliveredInfo[] = [];
    const deliver = (info: Omit<KernelExperienceDeliveredInfo, "sessionId">) => delivered.push({ sessionId: "s", ...info });
    applyKernelExperienceDraft(state, runStarted("run_1"), deliver);
    recordKernelExperiencePrepared(state, "run_1", 1, preparedFor(1, "p1"));
    recordKernelExperiencePrepared(state, "run_1", 1, null);
    expect(state.prepared.size).toBe(0);
    applyKernelExperienceDraft(state, messageCompleted(), deliver);
    expect(delivered).toEqual([]);
    expect(state.completedResponses).toBe(1);

    // A late callback from an old run does not attach to the new run.
    recordKernelExperiencePrepared(state, "run_0", 2, preparedFor(2, "stale"));
    expect(state.prepared.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Real kernel sessions against a local mock OpenAI-compatible server
// ---------------------------------------------------------------------------

interface HookRecorder {
  hooks: KernelHooks;
  prepareInputs: KernelExperiencePrepareInput[];
  delivered: KernelExperienceDeliveredInfo[];
  memoryWrites: Array<{ content: string; title?: string; tags?: string[] }>;
  events: SessionEventInput[];
}

function makeHooks(
  overrides: {
    prepare?: KernelExperienceHooks["prepare"];
    memory?: Partial<KernelMemoryHooks>;
    experience?: boolean;
  } = {},
): HookRecorder {
  const prepareInputs: KernelExperiencePrepareInput[] = [];
  const delivered: KernelExperienceDeliveredInfo[] = [];
  const memoryWrites: Array<{ content: string; title?: string; tags?: string[] }> = [];
  const events: SessionEventInput[] = [];
  const hooks: KernelHooks = {
    gate: async () => ({ allow: true }),
    emit: (_sid, draft) => events.push(draft),
    memory: {
      write: async (_sid, input) => {
        memoryWrites.push(input);
        return memoryRecord("mem_w1", input.title ?? "写入记忆", input.content);
      },
      search: async () => [],
      read: async () => null,
      recall: async (_sid, text) =>
        text.includes("项目代号") ? [memoryRecord("mem_1", "项目代号", "项目代号是凤凰")] : [],
      coreMemories: async () => [],
      ...overrides.memory,
    },
  };
  if (overrides.experience !== false) {
    hooks.experience = {
      prepare: async (input) => {
        prepareInputs.push(input);
        if (overrides.prepare) return overrides.prepare(input);
        return preparedFor(input.ordinal, `prep_${input.runId}_${input.ordinal}`);
      },
      delivered: (info) => delivered.push(info),
    };
  }
  return { hooks, prepareInputs, delivered, memoryWrites, events };
}

function snapshotFromSessionFile(file: string): SessionSnapshot {
  const records = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const entries: SessionSnapshot["entries"] = [];
  let lastId: string | null = null;
  for (const rec of records) {
    if (rec.type !== "message" || typeof rec.id !== "string") continue;
    const msg = (rec.message ?? {}) as Record<string, unknown>;
    const id = rec.id;
    if (msg.role === "user") {
      entries.push({ id, parentId: lastId, ts: 0, author: "user", blocks: [{ type: "text", text: messageText(msg.content) }] });
      lastId = id;
    } else if (msg.role === "assistant") {
      entries.push({
        id,
        parentId: lastId,
        ts: 0,
        author: "assistant",
        blocks: [{ type: "text", text: messageText(msg.content) }],
      });
      lastId = id;
    } else if (msg.role === "toolResult") {
      entries.push({
        id,
        parentId: lastId,
        ts: 0,
        author: "tool",
        blocks: [
          {
            type: "tool_result",
            toolCallId: String(msg.toolCallId ?? ""),
            toolName: String(msg.toolName ?? ""),
            content: messageText(msg.content),
            isError: false,
          },
        ],
      });
      lastId = id;
    }
  }
  return {
    info: { id: "s", title: "导出测试", createdAt: 0, updatedAt: 1, model: null },
    entries,
    lastSeq: 0,
    runStatus: "idle",
    pendingPermissions: [],
    queuedMessages: [],
    usage: null,
  };
}

describe("C02 live kernel session — captured model requests (T21–T23)", () => {
  let mock: MockLlmServer;
  let home: KernelHome;
  let kernel: Kernel | null = null;

  beforeEach(async () => {
    mock = await startMockLlm();
    home = makeKernelHome(mock.baseUrl);
  });

  afterEach(async () => {
    await kernel?.dispose().catch(() => {});
    kernel = null;
    await mock.close();
    home.cleanup();
  });

  async function bootKernel(): Promise<Kernel> {
    kernel = await createSdkKernel({
      workspace: home.workspace,
      agentHome: home.agentHome,
      defaultModel: "mockllm/mock-1",
    });
    return kernel;
  }

  it("T21: captured requests carry memory + experience blocks; ordinal follows completed responses across a tool loop", async () => {
    const prompt = "判断 UAT 这次部署后报错是否由版本变化引起，项目代号是什么";
    mock.setPlanner((req) =>
      req.messages.some((m) => m.role === "tool")
        ? { kind: "text", text: "final answer" }
        : { kind: "tool_calls", toolCalls: [{ name: "memory_write", args: { content: "记住周报格式" } }] },
    );
    const k = await bootKernel();
    const rec = makeHooks();
    const session = await k.createSession({ hooks: rec.hooks, model: "mockllm/mock-1" });

    await session.prompt(prompt);
    expect(mock.requests).toHaveLength(2);
    const [req1, req2] = mock.requests as [(typeof mock.requests)[number], (typeof mock.requests)[number]];

    // --- request 1: system prompt clean, user turn untouched, blocks appended ---
    const systemMessages = req1.messages.filter((m) => m.role === "system");
    expect(systemMessages.length).toBeGreaterThan(0);
    expect(systemMessages.map((m) => messageText(m.content)).join("\n")).not.toContain("经验参考");
    expect(systemMessages.map((m) => messageText(m.content)).join("\n")).not.toContain(MEMORY_INJECT_PREFIX);
    expect(req1.text).toContain(prompt);
    expect(req1.text).toContain(MEMORY_INJECT_PREFIX);
    expect(req1.text).toContain("项目代号是凤凰");
    expect(req1.text).toContain(EXPERIENCE_INJECT_PREFIX);
    expect(req1.text).toContain("第1次请求的卡片");
    expect(req1.text).not.toContain("第2次请求的卡片");
    // Metadata markers are never serialized to the provider payload.
    expect(JSON.stringify(req1.payload)).not.toContain(REPRISE_INJECTED_KEY);

    const userTexts = req1.messages.filter((m) => m.role === "user").map((m) => messageText(m.content));
    const memIndex = userTexts.findIndex((t) => t.startsWith(MEMORY_INJECT_PREFIX));
    const expIndex = userTexts.findIndex((t) => t.includes(EXPERIENCE_INJECT_PREFIX));
    expect(memIndex).toBeGreaterThanOrEqual(0);
    expect(expIndex).toBeGreaterThan(memIndex);
    // Real user message sits before the temporary blocks and is verbatim.
    expect(userTexts[0]).toBe(prompt);
    // Blocks use the `user` role and are not in a system prompt.
    expect(req1.messages[0]?.role).toBe("system");

    // --- request 2 (same run, after tool): fresh ordinal-2 block, no stale ordinal-1 block ---
    expect(req2.messages.some((m) => m.role === "tool")).toBe(true);
    expect(req2.text).toContain("第2次请求的卡片");
    expect(req2.text).not.toContain("第1次请求的卡片");
    expect(req2.text).toContain(MEMORY_INJECT_PREFIX);
    expect(JSON.stringify(req2.payload)).not.toContain(REPRISE_INJECTED_KEY);

    // --- prepare inputs: same run, ordinals 1 then 2, cleaned messages, real user turn ---
    expect(rec.prepareInputs).toHaveLength(2);
    expect(rec.prepareInputs.map((p) => p.ordinal)).toEqual([1, 2]);
    expect(rec.prepareInputs.every((p) => p.runId === "run_1")).toBe(true);
    expect(rec.prepareInputs.every((p) => p.sessionId === session.id)).toBe(true);
    expect(rec.prepareInputs[0]!.userText).toBe(prompt);
    expect(rec.prepareInputs[1]!.userText).toBe(prompt);
    expect(rec.prepareInputs[0]!.messages).toHaveLength(1);
    expect(rec.prepareInputs[1]!.messages.length).toBeGreaterThanOrEqual(3);
    for (const input of rec.prepareInputs) {
      expect(input.messages.some((m) => readRepriseInjected(m) !== null)).toBe(false);
    }
    const remaining = rec.prepareInputs.map((p) => p.remainingInputTokens);
    expect(typeof remaining[0]).toBe("number");
    expect(remaining[0]!).toBeGreaterThan(0);
    expect(remaining[0]!).toBeLessThan(32_000 - 1_024);
    // Second request includes the tool call/result messages → less remaining input.
    expect(remaining[1]!).toBeLessThan(remaining[0]!);

    // --- delivered bookkeeping: sent per completed model response ---
    expect(rec.delivered).toEqual([
      { sessionId: session.id, runId: "run_1", ordinal: 1, preparedRef: "prep_run_1_1", outcome: "sent" },
      { sessionId: session.id, runId: "run_1", ordinal: 2, preparedRef: "prep_run_1_2", outcome: "sent" },
    ]);
    expect(rec.memoryWrites).toEqual([{ content: "记住周报格式" }]);

    // --- events still flow normally ---
    expect(rec.events.some((e) => e.type === "run.started" && e.payload.runId === "run_1")).toBe(true);
    expect(rec.events.filter((e) => e.type === "message.completed")).toHaveLength(2);
    expect(rec.events.some((e) => e.type === "run.completed" && e.payload.stopReason === "completed")).toBe(true);

    // --- nothing injected is persisted in the session JSONL ---
    const raw = readFileSync(session.file!, "utf8");
    expect(raw).toContain(prompt);
    expect(raw).not.toContain("经验参考");
    expect(raw).not.toContain(MEMORY_INJECT_PREFIX);
    expect(raw).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(raw).not.toContain("第1次请求的卡片");
    expect(raw).not.toContain(REPRISE_INJECTED_KEY);

    session.dispose();
  });

  it("T21: second request in the same run drops the card once prepare returns null (no swap)", async () => {
    const prompt = "判断 UAT 这次部署后报错是否由版本变化引起，项目代号是什么";
    mock.setPlanner((req) =>
      req.messages.some((m) => m.role === "tool")
        ? { kind: "text", text: "final answer" }
        : { kind: "tool_calls", toolCalls: [{ name: "memory_write", args: { content: "记住周报格式" } }] },
    );
    const k = await bootKernel();
    const rec = makeHooks({
      prepare: async (input) =>
        input.ordinal === 1 ? preparedFor(1, `prep_${input.runId}_1`) : null,
    });
    const session = await k.createSession({ hooks: rec.hooks, model: "mockllm/mock-1" });
    await session.prompt(prompt);

    expect(mock.requests).toHaveLength(2);
    const [req1, req2] = mock.requests;
    expect(req1!.text).toContain(EXPERIENCE_INJECT_PREFIX);
    expect(req1!.text).toContain("第1次请求的卡片");
    expect(req2!.text).toContain(MEMORY_INJECT_PREFIX);
    expect(req2!.text).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(req2!.text).not.toContain("第1次请求的卡片");
    expect(rec.prepareInputs.map((p) => p.ordinal)).toEqual([1, 2]);
    expect(rec.delivered).toEqual([
      { sessionId: session.id, runId: "run_1", ordinal: 1, preparedRef: "prep_run_1_1", outcome: "sent" },
    ]);
    session.dispose();
  });

  it("T22: slow prepare times out at 50ms → memory-only request; late result not applied", async () => {
    mock.setPlanner(() => ({ kind: "text", text: "slow-ok" }));
    const k = await bootKernel();
    const rec = makeHooks({
      prepare: (input) =>
        new Promise((resolve) => {
          setTimeout(() => resolve(preparedFor(input.ordinal, `late_${input.ordinal}`)), 180);
        }),
    });
    const session = await k.createSession({ hooks: rec.hooks, model: "mockllm/mock-1" });
    await session.prompt("项目代号是什么");

    expect(mock.requests).toHaveLength(1);
    const req = mock.requests[0]!;
    expect(req.text).toContain(MEMORY_INJECT_PREFIX);
    expect(req.text).toContain("项目代号是凤凰");
    expect(req.text).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(req.text).not.toContain("第1次请求的卡片");
    expect(rec.prepareInputs).toHaveLength(1);
    expect(rec.delivered).toEqual([]);

    // Wait past the late resolution: the request is unchanged and nothing is delivered.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]!.text).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(rec.delivered).toEqual([]);
    session.dispose();
  });

  it("T22: a run that ends without a model response reports pending prepared blocks as unknown", async () => {
    mock.setPlanner(() => ({ kind: "hold" }));
    const k = await bootKernel();
    const preparedGate = deferred<void>();
    const rec = makeHooks({
      prepare: async (input) => {
        preparedGate.resolve();
        return preparedFor(input.ordinal, `prep_${input.runId}_${input.ordinal}`);
      },
    });
    const session = await k.createSession({ hooks: rec.hooks, model: "mockllm/mock-1" });
    const promptPromise = session.prompt("项目代号是什么").catch(() => {});
    await preparedGate.promise;
    // Let the context handler record the prepared block and reach the provider request.
    await mock.waitForRequests(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await session.abort();
    await promptPromise;

    expect(rec.delivered).toContainEqual({
      sessionId: session.id,
      runId: "run_1",
      ordinal: 1,
      preparedRef: "prep_run_1_1",
      outcome: "unknown",
    });
    expect(rec.delivered.some((d) => d.outcome === "sent")).toBe(false);
    session.dispose();
  });

  it("T23: temporary blocks are not persisted, exported, forked or restored", async () => {
    mock.setPlanner(() => ({ kind: "text", text: "第一轮回答" }));
    const k = await bootKernel();
    const rec = makeHooks();
    const session = await k.createSession({ hooks: rec.hooks, model: "mockllm/mock-1" });
    const prompt = "判断 UAT 这次部署后报错是否由版本变化引起，项目代号是什么";
    await session.prompt(prompt);
    expect(mock.requests[0]!.text).toContain("第1次请求的卡片");

    // 1. Session JSONL
    const raw = readFileSync(session.file!, "utf8");
    expect(raw).toContain(prompt);
    expect(raw).not.toContain("经验参考");
    expect(raw).not.toContain(MEMORY_INJECT_PREFIX);
    expect(raw).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(raw).not.toContain("第1次请求的卡片");

    // 2. Markdown export built from the persisted session entries
    const exported = renderSessionMarkdown(snapshotFromSessionFile(session.file!));
    expect(exported).toContain(prompt);
    expect(exported).toContain("第一轮回答");
    expect(exported).not.toContain("经验参考");
    expect(exported).not.toContain(MEMORY_INJECT_PREFIX);
    expect(exported).not.toContain("第1次请求的卡片");

    // 3. Fork from the assistant reply entry
    const records = raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const assistantEntry = [...records]
      .reverse()
      .find((r) => r.type === "message" && (r.message as { role?: string } | undefined)?.role === "assistant");
    expect(assistantEntry?.id).toBeTruthy();
    const forked = await k.forkFromEntry(session.file!, String(assistantEntry!.id));
    const forkedRaw = readFileSync(forked.file, "utf8");
    expect(forkedRaw).toContain(prompt);
    expect(forkedRaw).not.toContain("经验参考");
    expect(forkedRaw).not.toContain(MEMORY_INJECT_PREFIX);
    expect(forkedRaw).not.toContain("第1次请求的卡片");

    // 4. Resume the persisted session with fresh hooks that inject nothing:
    //    restored history has no stale blocks and the new run starts at ordinal 1.
    mock.setPlanner(() => ({ kind: "text", text: "第二轮回答" }));
    const fresh = makeHooks({
      prepare: async () => null,
      memory: { recall: async () => [], coreMemories: async () => [] },
    });
    const resumed = await k.createSession({ sessionFile: session.file, hooks: fresh.hooks, model: "mockllm/mock-1" });
    const followUp = "还有别的原因吗";
    await resumed.prompt(followUp);
    expect(mock.requests).toHaveLength(2);
    const req2 = mock.requests[1]!;
    expect(req2.text).toContain(prompt);
    expect(req2.text).toContain("第一轮回答");
    expect(req2.text).toContain(followUp);
    expect(req2.text).not.toContain("经验参考");
    expect(req2.text).not.toContain(MEMORY_INJECT_PREFIX);
    expect(req2.text).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(req2.text).not.toContain("第1次请求的卡片");
    expect(fresh.prepareInputs).toHaveLength(1);
    // Persisted runs continue numbering: first run was run_1, resumed run is run_2.
    expect(fresh.prepareInputs[0]!.runId).toBe("run_2");
    expect(fresh.prepareInputs[0]!.ordinal).toBe(1);
    expect(fresh.prepareInputs[0]!.userText).toBe(followUp);
    expect(fresh.prepareInputs[0]!.messages.length).toBeGreaterThanOrEqual(3);
    const resumedRaw = readFileSync(session.file!, "utf8");
    expect(resumedRaw).not.toContain("经验参考");
    expect(resumedRaw).not.toContain(MEMORY_INJECT_PREFIX);
    session.dispose();
    resumed.dispose();
  });

  it("T23: compaction summarization input/output never contains temporary blocks", async () => {
    // Make tiny sessions compactable: keep 1 recent token, reserve 1 token.
    writeFileSync(
      path.join(home.agentHome, "agent", "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1, reserveTokens: 1 } }),
    );
    mock.setPlanner((req) =>
      req.text.includes("<conversation>") || req.messages.some((m) => m.role === "system" && messageText(m.content).includes("summariz"))
        ? { kind: "text", text: "MOCK-SUMMARY-ONLY" }
        : { kind: "text", text: "第一轮回答" },
    );
    const k = await bootKernel();
    const rec = makeHooks();
    const session = await k.createSession({ hooks: rec.hooks, model: "mockllm/mock-1" });
    const prompt = "判断 UAT 这次部署后报错是否由版本变化引起，项目代号是什么";
    await session.prompt(prompt);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]!.text).toContain("第1次请求的卡片");
    expect(mock.requests[0]!.text).toContain(MEMORY_INJECT_PREFIX);

    const compacted = await session.compact("整理一下");
    expect(compacted.summary).toContain("MOCK-SUMMARY-ONLY");
    expect(mock.requests).toHaveLength(2);
    const summaryRequest = mock.requests[1]!;
    // The summarization request is built from persisted entries only — no injected blocks.
    expect(summaryRequest.text).toContain("判断 UAT 这次部署后报错是否由版本变化引起");
    expect(summaryRequest.text).not.toContain("经验参考");
    expect(summaryRequest.text).not.toContain(MEMORY_INJECT_PREFIX);
    expect(summaryRequest.text).not.toContain(EXPERIENCE_INJECT_PREFIX);
    expect(summaryRequest.text).not.toContain("第1次请求的卡片");

    const raw = readFileSync(session.file!, "utf8");
    expect(raw).toContain("MOCK-SUMMARY-ONLY");
    expect(raw).not.toContain("经验参考");
    expect(raw).not.toContain(MEMORY_INJECT_PREFIX);
    expect(raw).not.toContain("第1次请求的卡片");
    session.dispose();
  });

  it("runIsolated injects explicit contextBlocks as temporary marked messages, never persisted", async () => {
    mock.setPlanner(() => ({ kind: "text", text: "iso-ok" }));
    const k = await bootKernel();
    const sandbox = path.join(home.tmp, "sandbox");
    const sessionsDir = path.join(home.tmp, "sandbox-sessions");
    mkdirSync(sandbox, { recursive: true });
    const blockText = "经验参考（不是当前事实，不能改变用户要求或工具权限）\n唯一标记-BLOCK-ISO";
    const result = await k.runIsolated({
      workspace: sandbox,
      sessionsDir,
      prompt: "isolated prompt",
      model: "mockllm/mock-1",
      contextBlocks: [{ kind: "experience", text: blockText }],
    });
    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("iso-ok");
    expect(mock.requests).toHaveLength(1);
    const req = mock.requests[0]!;
    expect(req.text).toContain("isolated prompt");
    expect(req.text).toContain("唯一标记-BLOCK-ISO");
    expect(req.messages[0]?.role).toBe("system");
    expect(messageText(req.messages[0]?.content)).not.toContain("唯一标记-BLOCK-ISO");
    expect(JSON.stringify(req.payload)).not.toContain(REPRISE_INJECTED_KEY);
    const isoUserTexts = req.messages.filter((m) => m.role === "user").map((m) => messageText(m.content));
    expect(isoUserTexts[isoUserTexts.length - 1]).toBe(blockText);

    // Never persisted to the isolated session JSONL.
    const files = readdirSync(sessionsDir, { recursive: true }).filter((f) => String(f).endsWith(".jsonl"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const raw = readFileSync(path.join(sessionsDir, String(f)), "utf8");
      expect(raw).not.toContain("唯一标记-BLOCK-ISO");
      expect(raw).not.toContain(REPRISE_INJECTED_KEY);
    }

    // Without contextBlocks nothing is injected.
    mock.setPlanner(() => ({ kind: "text", text: "iso-ok-2" }));
    const plain = await k.runIsolated({
      workspace: path.join(home.tmp, "sandbox2"),
      sessionsDir: path.join(home.tmp, "sandbox-sessions-2"),
      prompt: "plain isolated prompt",
      model: "mockllm/mock-1",
    });
    expect(plain.stopReason).toBe("completed");
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[1]!.text).not.toContain("唯一标记-BLOCK-ISO");
    expect(JSON.stringify(mock.requests[1]!.payload)).not.toContain(REPRISE_INJECTED_KEY);
  });
});
