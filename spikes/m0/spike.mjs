// M0 seam verification for @earendil-works/pi-coding-agent@1.12.0
// Run: PI_OFFLINE=1 node spike.mjs
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

process.env.PI_OFFLINE = "1";

const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  ModelRuntime,
  SettingsManager,
  createMcpExtension,
} = await import("@earendil-works/pi-coding-agent");
const { startMockLLM } = await import("./mock-openai-server.mjs");
const { seamExtension } = await import("./seam-extension.mjs");

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = await mkdtemp(path.join(here, ".tmp-"));
const results = [];
const check = (seam, name, ok, detail) => {
  results.push({ seam, name, ok: Boolean(ok), detail: detail === undefined ? undefined : String(detail).slice(0, 600) });
  console.log(`${ok ? "PASS" : "FAIL"} [${seam}] ${name}${detail !== undefined ? ` — ${String(detail).slice(0, 220)}` : ""}`);
};

const textOfContent = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .join("\n");
  }
  return "";
};
const msgText = (m) => textOfContent(m?.content);

async function writeModelsJson(agentDir, baseUrl) {
  await mkdir(agentDir, { recursive: true });
  const models = {
    providers: {
      mockllm: {
        baseUrl,
        api: "openai-completions",
        apiKey: "mock-key",
        models: [
          {
            id: "mock-1",
            name: "Mock 1",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify(models, null, 2));
}

async function writeSkill(workspace, name, description, bodyMarker) {
  const dir = path.join(workspace, ".pi", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${bodyMarker}\n`,
  );
}

async function makeSession({ workspace, agentDir, state, withMcp, sessionManager }) {
  const modelRuntime = await ModelRuntime.create({
    modelsPath: path.join(agentDir, "models.json"),
    authPath: path.join(agentDir, "auth.json"),
    allowModelNetwork: false,
  });
  const model = modelRuntime.getModel("mockllm", "mock-1");
  const settingsManager = SettingsManager.create(workspace, agentDir);
  const factories = [seamExtension(state)];
  if (withMcp) factories.push(createMcpExtension());
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    extensionFactories: factories,
  });
  await resourceLoader.reload({ resolveProjectTrust: async () => true });
  const manager = sessionManager ?? SessionManager.create(workspace, path.join(agentDir, "sessions"));
  const created = await createAgentSession({
    cwd: workspace,
    agentDir,
    model,
    thinkingLevel: "medium",
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: manager,
  });
  const { session, modelFallbackMessage } = created;
  if (!session) throw new Error(`no session created: ${modelFallbackMessage}`);
  const sdkEvents = [];
  session.subscribe((event) => {
    const rec = { type: event.type };
    if (event.type === "message_update") rec.ame = event.assistantMessageEvent?.type;
    if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      rec.toolName = event.toolName;
      rec.toolCallId = event.toolCallId;
      if (event.type === "tool_execution_end") rec.isError = event.isError;
    }
    if (event.type === "message_end") rec.role = event.message?.role;
    if (event.type === "entry_appended") {
      rec.entryId = event.entry?.id;
      rec.entryType = event.entry?.type;
      rec.customType = event.entry?.customType;
    }
    if (event.type === "agent_settled") rec.aborted = event.aborted;
    if (event.type === "agent_end") rec.willRetry = event.willRetry;
    sdkEvents.push(rec);
  });
  await session.bindExtensions({});
  return { session, sdkEvents, resourceLoader, modelRuntime, model, modelFallbackMessage };
}

const lastAssistantText = (session) => {
  const msgs = session.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "assistant") {
      return (Array.isArray(m.content) ? m.content : [])
        .filter((b) => b && b.type === "text")
        .map((b) => b.text)
        .join("");
    }
  }
  return "";
};

const llm = await startMockLLM();
try {
  // ---------- Session A ----------
  const agentDir = path.join(tmpRoot, "agentA");
  const workspace = path.join(tmpRoot, "workspaceA");
  await mkdir(workspace, { recursive: true });
  await writeModelsJson(agentDir, llm.baseUrl);
  await writeSkill(
    workspace,
    "spike-skill",
    "Spike skill for verifying skill discovery. Use when testing skills.",
    "UNIQUE_SKILL_BODY_MARKER",
  );
  await writeFile(
    path.join(workspace, ".pi", "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          mock: {
            command: process.execPath,
            args: [path.join(here, "mock-mcp-server.mjs")],
            exposure: "direct",
            description: "Mock MCP server for M0 seam verification",
          },
        },
      },
      null,
      2,
    ),
  );

  const stateA = {
    tag: "A",
    memoryNote: "always answer in haiku",
    events: [],
    replacePayload: true,
    gate: (event) => {
      const cmd = String(event.input?.command ?? "");
      return cmd.includes("bash-denied-ran") ? "deny" : "allow";
    },
  };
  const A = await makeSession({ workspace, agentDir, state: stateA, withMcp: true });
  const { session: sA } = A;

  const skillInfo = A.resourceLoader.getSkills();
  check(
    "S2",
    "project skill discovered from workspace/.pi/skills (after project trust)",
    skillInfo.skills.some((s) => s.name === "spike-skill"),
    `skills=${skillInfo.skills.map((s) => s.name).join(",")} diagnostics=${skillInfo.diagnostics.length}`,
  );
  const sysPromptA = sA.systemPrompt;
  check("S2", "system prompt advertises skill name+description", sysPromptA.includes("spike-skill") && sysPromptA.includes("Spike skill for verifying skill discovery"));
  check("S2", "system prompt does NOT include full skill body (progressive disclosure)", !sysPromptA.includes("UNIQUE_SKILL_BODY_MARKER"));
  check("S2", "model resolved from isolated agentDir/models.json (custom provider)", A.model?.provider === "mockllm" && A.model?.id === "mock-1", `${A.model?.provider}/${A.model?.id}`);

  // S1: headless run + streaming events
  const reqCountBefore = llm.requests.length;
  await sA.prompt("hello seam one");
  const t1 = lastAssistantText(sA);
  check("S1", "headless createAgentSession + prompt resolves with assistant text", t1.includes("MOCK-REPLY: hello seam one"), t1);
  const evTypes = new Set(A.sdkEvents.map((e) => e.type));
  check(
    "S1",
    "session.subscribe receives run lifecycle + streaming events",
    ["agent_start", "message_start", "message_update", "message_end", "agent_end", "agent_settled"].every((t) => evTypes.has(t)),
    [...evTypes].join(","),
  );
  const deltaKinds = new Set(A.sdkEvents.filter((e) => e.type === "message_update").map((e) => e.ame));
  check("S1", "stream includes thinking + text deltas", deltaKinds.has("thinking_delta") && deltaKinds.has("text_delta"), [...deltaKinds].join(","));
  check("S1", "entry_appended events carry entry ids (for sidecar linkage)", A.sdkEvents.some((e) => e.type === "entry_appended" && e.entryId), A.sdkEvents.filter((e) => e.type === "entry_appended").length + " entries");
  check("S2", "systemPrompt getter does not include per-run before_agent_start rewrite (it only applies to the request)", !sA.systemPrompt.includes("[MOCK-SYSTEM-MARKER:A]"), "getter is the base prompt; request payload carries the rewrite");

  // first request checks
  const req1 = llm.requests[reqCountBefore];
  check("S3", "before_provider_request fired and can replace payload", stateA.events.some((e) => e.hook === "before_provider_request") && req1?.temperature === 0.42, `temperature=${req1?.temperature}`);
  const sysMsgText = (req1?.messages ?? []).map(msgText).join("\n");
  check("S3", "system prompt marker reaches provider request", sysMsgText.includes("[MOCK-SYSTEM-MARKER:A]"));
  check("S3", "context hook injects message into provider request", sysMsgText.includes("MEMORY-INJECT:always answer in haiku"));
  check("S2", "request declares built-in + custom tools", Array.isArray(req1?.tools) && ["bash", "read", "edit", "write", "remember"].every((n) => req1.tools.some((t) => t.function?.name === n)), (req1?.tools ?? []).map((t) => t.function?.name).join(","));

  // S3: bash allowed → tool_call gate + tool_result rewrite
  await sA.prompt("CALL_BASH please");
  check("S3", "bash tool executed inside workspace cwd after gate allowed", existsSync(path.join(workspace, "bash-ran.txt")));
  const bashCallEvent = stateA.events.find((e) => e.hook === "tool_call" && e.tool === "bash" && String(e.input?.command).includes("printf mock-bash-ok"));
  check("S3", "tool_call hook sees built-in tool name + mutable input before execution", Boolean(bashCallEvent) && Boolean(bashCallEvent.toolCallId), `toolCallId=${bashCallEvent?.toolCallId}`);
  const lastReq = llm.requests[llm.requests.length - 1];
  const toolMsgs = (lastReq?.messages ?? []).filter((m) => m.role === "tool").map(msgText);
  check(
    "S3",
    "tool_result hook rewrites tool output seen by the model",
    toolMsgs.some((t) => t.startsWith("[rewritten-by-tool_result]") && t.includes("mock-bash-ok") && t.includes(workspace)),
    toolMsgs[toolMsgs.length - 1]?.slice(0, 200),
  );

  // S3: bash denied → blocked before execution
  await sA.prompt("CALL_BASH_DENY now");
  check("S3", "tool_call hook block prevents execution (no side effect)", !existsSync(path.join(workspace, "bash-denied-ran.txt")));
  const deniedReq = llm.requests[llm.requests.length - 1];
  const deniedToolMsgs = (deniedReq?.messages ?? []).filter((m) => m.role === "tool").map(msgText);
  check(
    "S3",
    "blocked tool call is fed back to the model as a tool error/result",
    deniedToolMsgs.some((t) => /denied|blocked/i.test(t)),
    deniedToolMsgs[deniedToolMsgs.length - 1]?.slice(0, 200),
  );
  const blockedDecision = stateA.events.find((e) => e.hook === "tool_call.decision" && e.decision === "deny");
  check("S3", "gate decision recorded with toolCallId", Boolean(blockedDecision?.toolCallId));

  // S3: custom tool goes through the same gate
  await sA.prompt("CALL_MEMORY");
  const memReq = llm.requests[llm.requests.length - 1];
  const memToolMsgs = (memReq?.messages ?? []).filter((m) => m.role === "tool").map(msgText);
  check("S3", "custom tool (registerTool) is gated by tool_call and executes", stateA.events.some((e) => e.hook === "tool_call" && e.tool === "remember") && memToolMsgs.some((t) => t.includes("stored:user prefers vim keybindings")), memToolMsgs[memToolMsgs.length - 1]);

  // S2/S3: MCP extension: discover + direct exposure + gate + execute
  await sA.prompt("CALL_MCP");
  const active = sA.getActiveToolNames();
  check("S2", "MCP extension exposes namespaced tool from project .pi/mcp.json", active.includes("mcp__mock__echo_tool"), active.join(","));
  check("S3", "tool_call hook applies to MCP tools", stateA.events.some((e) => e.hook === "tool_call" && e.tool === "mcp__mock__echo_tool"));
  const mcpReq = llm.requests[llm.requests.length - 1];
  const mcpToolMsgs = (mcpReq?.messages ?? []).filter((m) => m.role === "tool").map(msgText);
  check("S2/S3", "MCP tool executed and result reaches model", mcpToolMsgs.some((t) => t.includes("echo:ping from mock")), mcpToolMsgs[mcpToolMsgs.length - 1]);

  // S2: write tool lands in workspace cwd
  await sA.prompt("CALL_WRITE");
  check("S2", "write tool respects per-session cwd", existsSync(path.join(workspace, "written.txt")));

  // S4: transcript completeness
  const sessionFile = sA.sessionFile;
  const raw = await readFile(sessionFile, "utf8");
  const entries = raw.trim().split("\n").map((l) => JSON.parse(l));
  const header = entries[0];
  const types = {};
  for (const e of entries) types[e.type] = (types[e.type] ?? 0) + 1;
  check("S4", "session JSONL persisted with header v3 + cwd", header.type === "session" && header.version === 3 && header.cwd === workspace, JSON.stringify({ version: header.version, cwd: header.cwd }));
  check("S4", "entries have id + parentId tree fields", entries.slice(1).every((e) => typeof e.id === "string" && (e.parentId === null || typeof e.parentId === "string")));
  const msgEntries = entries.filter((e) => e.type === "message");
  const roles = msgEntries.map((e) => e.message?.role);
  check("S4", "message entries persisted for system/user/assistant/toolResult", ["system", "user", "assistant", "toolResult"].every((r) => roles.includes(r)), roles.join(","));
  const sysEntry = msgEntries.find((e) => e.message?.role === "system");
  check("S4", "system message stores prompt sections + tool declarations", Boolean(sysEntry?.message?.sections) && Array.isArray(sysEntry?.message?.toolsAdded ?? sysEntry?.message?.tools), Object.keys(sysEntry?.message?.sections ?? {}).join(","));
  const assistantEntries = msgEntries.filter((e) => e.message?.role === "assistant");
  const aWithTool = assistantEntries.find((e) => (e.message?.content ?? []).some((b) => b.type === "toolCall"));
  const aWithThinking = assistantEntries.find((e) => (e.message?.content ?? []).some((b) => b.type === "thinking"));
  const blockTypes = [...new Set(assistantEntries.flatMap((e) => (e.message?.content ?? []).map((b) => b.type)))];
  check("S4", "assistant message records provider/model/usage/stopReason", assistantEntries.every((e) => e.message.provider && e.message.model && e.message.usage && e.message.stopReason), JSON.stringify(assistantEntries[0]?.message?.usage ?? {}).slice(0, 160));
  check("S4", "assistant content records thinking blocks", Boolean(aWithThinking) && aWithThinking.message.provider === "mockllm", `blockTypes=${blockTypes.join(",")}`);
  check("S4", "assistant content records toolCall blocks (id/name/arguments)", Boolean(aWithTool) && aWithTool.message.content.some((b) => b.type === "toolCall" && b.id && b.name && b.arguments), `blockTypes=${blockTypes.join(",")}`);
  const toolResultEntries = msgEntries.filter((e) => e.message?.role === "toolResult");
  check(
    "S4",
    "toolResult entries record toolCallId/toolName/content/isError",
    toolResultEntries.length > 0 && toolResultEntries.every((e) => e.message.toolCallId && e.message.toolName && Array.isArray(e.message.content) && typeof e.message.isError === "boolean"),
    `${toolResultEntries.length} tool results`,
  );
  const rewrittenPersisted = toolResultEntries.some((e) => textOfContent(e.message.content).startsWith("[rewritten-by-tool_result]"));
  check("S4", "tool_result hook rewrite is what gets persisted", rewrittenPersisted);
  const modelChangeModel = assistantEntries[0]?.message?.model;
  check("S4", "assistant messages name the physical model", modelChangeModel === "mock-1", modelChangeModel);

  // S5: custom entries + id linkage
  const idsInJsonl = new Set(entries.map((e) => e.id).filter(Boolean));
  const customEntries = entries.filter((e) => e.type === "custom" && e.customType === "sidecar-m0");
  check("S5", "pi.appendEntry writes custom entries into the session JSONL", customEntries.length >= 1 && customEntries[0].data?.tag === "A", JSON.stringify(customEntries[0]?.data));
  const directCustom = entries.filter((e) => e.type === "custom" && e.customType === "sidecar-m0-direct");
  const appendEv = stateA.events.find((e) => e.hook === "appendEntry");
  check("S5", "ctx.sessionManager.appendCustomEntry returns the entry id (pi.appendEntry returns void)", Boolean(appendEv?.directId) && directCustom.some((e) => e.id === appendEv.directId), `directId=${appendEv?.directId}`);
  const entryAppendedEvents = A.sdkEvents.filter((e) => e.type === "entry_appended");
  check(
    "S5",
    "entry_appended session events expose persisted custom entry ids (only extension-appended entries)",
    entryAppendedEvents.some((e) => e.customType === "sidecar-m0" && idsInJsonl.has(e.entryId)) && !entryAppendedEvents.some((e) => e.entryType === "message"),
    entryAppendedEvents.map((e) => `${e.entryType}:${e.customType ?? ""}`).join(","),
  );
  const turnEndHooks = stateA.events.filter((e) => e.hook === "turn_end");
  const turnEndIds = turnEndHooks.flatMap((h) => [h.messageEntryId, ...h.toolResultEntryIds]);
  check(
    "S5",
    "turn_end boundary exposes messageEntryId + toolResultEntryIds that exist in JSONL",
    turnEndHooks.length >= 5 && turnEndIds.every((id) => idsInJsonl.has(id)) && turnEndHooks.some((h) => h.toolResultEntryIds.length > 0),
    `${turnEndHooks.length} turn_end hooks, ${turnEndIds.length} ids checked`,
  );
  const toolCallIds = new Set(toolResultEntries.map((e) => e.message.toolCallId));
  check(
    "S5",
    "hook/toolCallId values can be joined to JSONL toolResult entries",
    stateA.events.filter((e) => e.hook === "tool_call").every((e) => toolCallIds.has(e.toolCallId)),
    `${stateA.events.filter((e) => e.hook === "tool_call").length} tool_call hooks vs ${toolResultEntries.length} toolResult entries`,
  );

  // S4: resume from JSONL
  const sid = sA.sessionId;
  const msgsBeforeDispose = sA.messages.length;
  sA.dispose();
  const stateA2 = { tag: "A2", memoryNote: "resumed memory", events: [], gate: async () => "allow" };
  const manager2 = SessionManager.open(sessionFile, path.join(agentDir, "sessions"));
  const A2 = await makeSession({ workspace, agentDir, state: stateA2, withMcp: false, sessionManager: manager2 });
  check("S2", "SessionManager.open restores session state", A2.session.sessionId === sid && A2.session.messages.length === msgsBeforeDispose, `id=${A2.session.sessionId} messages=${A2.session.messages.length}/${msgsBeforeDispose}`);
  await A2.session.prompt("after resume hello");
  const resumeReq = llm.requests[llm.requests.length - 1];
  const resumeMsgs = (resumeReq?.messages ?? []).map(msgText).join("\n");
  check("S4", "resumed session replays prior transcript to provider", resumeMsgs.includes("hello seam one") && resumeMsgs.includes("MOCK-FINAL") && resumeMsgs.includes("mock-bash-ok"), `messages=${(resumeReq?.messages ?? []).length}`);
  check("S2", "resumed session applies its own extension state (marker A2, not A) to provider requests", resumeMsgs.includes("[MOCK-SYSTEM-MARKER:A2]") && !resumeMsgs.includes("[MOCK-SYSTEM-MARKER:A]") && resumeMsgs.includes("MEMORY-INJECT:resumed memory"));
  A2.session.dispose();

  // ---------- Session B: isolation ----------
  const agentDirB = path.join(tmpRoot, "agentB");
  const workspaceB = path.join(tmpRoot, "workspaceB");
  await mkdir(workspaceB, { recursive: true });
  await writeModelsJson(agentDirB, llm.baseUrl);
  await writeSkill(workspaceB, "skill-bravo", "Only present in workspace B.", "BRAVO_BODY_MARKER");
  // Also put a skill in agentDirB global skills dir to verify agentDir isolation
  const globalSkillDir = path.join(agentDirB, "skills", "global-bravo");
  await mkdir(globalSkillDir, { recursive: true });
  await writeFile(
    path.join(globalSkillDir, "SKILL.md"),
    "---\nname: global-bravo\ndescription: Global skill in agentDir B.\n---\n\nGLOBAL_BRAVO_BODY\n",
  );
  const stateB = { tag: "B", memoryNote: "B memory only", events: [], gate: async () => "allow" };
  const B = await makeSession({ workspace: workspaceB, agentDir: agentDirB, state: stateB, withMcp: false });
  const sysB = B.session.systemPrompt;
  check("S2", "second session has isolated skills (own workspace + agentDir only)", sysB.includes("skill-bravo") && sysB.includes("global-bravo") && !sysB.includes("spike-skill"));
  check("S2", "second session does not get MCP extension when not registered", !B.session.getActiveToolNames().includes("mcp__mock__echo_tool"));
  const reqBStart = llm.requests.length;
  await B.session.prompt("hello from B");
  const reqB = llm.requests[reqBStart];
  const sysBReq = (reqB?.messages ?? []).map(msgText).join("\n");
  check("S2", "provider requests carry isolated prompts per session", sysBReq.includes("[MOCK-SYSTEM-MARKER:B]") && sysBReq.includes("MEMORY-INJECT:B memory only") && !sysBReq.includes("always answer in haiku"));
  B.session.dispose();

  // ---------- Concurrent sessions in one process ----------
  const agentDirC = path.join(tmpRoot, "agentC");
  const workspaceC = path.join(tmpRoot, "workspaceC");
  const agentDirD = path.join(tmpRoot, "agentD");
  const workspaceD = path.join(tmpRoot, "workspaceD");
  await mkdir(workspaceC, { recursive: true });
  await mkdir(workspaceD, { recursive: true });
  await writeModelsJson(agentDirC, llm.baseUrl);
  await writeModelsJson(agentDirD, llm.baseUrl);
  const stateC = { tag: "C", memoryNote: "C note", events: [], gate: async () => "allow" };
  const stateD = { tag: "D", memoryNote: "D note", events: [], gate: async () => "allow" };
  const C = await makeSession({ workspace: workspaceC, agentDir: agentDirC, state: stateC, withMcp: false });
  const D = await makeSession({ workspace: workspaceD, agentDir: agentDirD, state: stateD, withMcp: false });
  const concurrentStart = llm.requests.length;
  await Promise.all([C.session.prompt("CONCURRENT_C hello"), D.session.prompt("CONCURRENT_D hello")]);
  const tc = lastAssistantText(C.session);
  const td = lastAssistantText(D.session);
  const sysCD = llm.requests.slice(concurrentStart).map((r) => (r.messages ?? []).map(msgText).join("\n"));
  check(
    "S2",
    "two sessions run concurrently in one process without cross-contamination",
    tc.includes("MOCK-REPLY: CONCURRENT_C hello") &&
      td.includes("MOCK-REPLY: CONCURRENT_D hello") &&
      sysCD.some((s) => s.includes("[MOCK-SYSTEM-MARKER:C]") && s.includes("CONCURRENT_C hello") && !s.includes("CONCURRENT_D")) &&
      sysCD.some((s) => s.includes("[MOCK-SYSTEM-MARKER:D]") && s.includes("CONCURRENT_D hello") && !s.includes("CONCURRENT_C")),
    `requests=${sysCD.length}`,
  );
  C.session.dispose();
  D.session.dispose();

  // ---------- Project trust behavior ----------
  const untrustedAgentDir = path.join(tmpRoot, "agentUntrusted");
  await mkdir(untrustedAgentDir, { recursive: true });
  const defaultTrustSettings = SettingsManager.create(workspace, untrustedAgentDir);
  const defaultTrustLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir: untrustedAgentDir,
    settingsManager: defaultTrustSettings,
    extensionFactories: [],
  });
  await defaultTrustLoader.reload();
  const defaultTrustSkills = defaultTrustLoader.getSkills().skills.map((s) => s.name);
  check(
    "S2",
    "SDK DefaultResourceLoader trusts project resources by default (host owns the trust decision)",
    defaultTrustSkills.includes("spike-skill"),
    `skills=${defaultTrustSkills.join(",") || "(none)"}`,
  );
  const deniedSettings = SettingsManager.create(workspace, untrustedAgentDir);
  const deniedLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir: untrustedAgentDir,
    settingsManager: deniedSettings,
    extensionFactories: [],
  });
  await deniedLoader.reload({ resolveProjectTrust: async () => false });
  const deniedSkills = deniedLoader.getSkills().skills.map((s) => s.name);
  check(
    "S2",
    "resolveProjectTrust=false keeps project .pi/skills from loading",
    !deniedSkills.includes("spike-skill"),
    `skills=${deniedSkills.join(",") || "(none)"}`,
  );

  const failed = results.filter((r) => !r.ok);
  await writeFile(path.join(here, "results.json"), JSON.stringify({ sdk: "1.12.0", at: new Date().toISOString(), results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log("FAILED:", failed.map((f) => `[${f.seam}] ${f.name}`).join(" ; "));
    process.exitCode = 1;
  }
} catch (err) {
  console.error("SPIKE ERROR:", err);
  process.exitCode = 2;
} finally {
  await llm.close();
  if (!process.env.KEEP_TMP) await rm(tmpRoot, { recursive: true, force: true });
  else console.log("tmp kept at", tmpRoot);
}
process.exit(process.exitCode ?? 0);
