// ---------------------------------------------------------------------------
// Kernel adapter — the ONLY module allowed to import the pi SDK (design D1 / 4.2).
// All pi-specific wiring (createAgentSession, extensions, events, sessions, MCP, skills) lives here.
// ---------------------------------------------------------------------------
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import {
  createAgentSession,
  CURRENT_SESSION_VERSION,
  DefaultResourceLoader,
  loadSkills,
  ModelRuntime,
  parseFrontmatter,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type ContextEventResult,
  type ExtensionAPI,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createMcpToolName,
  McpClient,
  mcpNamespace,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  validateMcpServerConfig,
  type McpServerConfig as PiMcpServerConfig,
  type McpTransport,
  type Tool as PiMcpTool,
} from "@earendil-works/pi-mcp";
import { projectSkillsDirFor, workspaceIdFor } from "../skills/dirs.js";
import { FEEDBACK_RUN_ENTRY_CUSTOM_TYPE, SESSION_SOURCE_CUSTOM_TYPE, type SessionSource } from "@reprise-lab/protocol";
import type {
  ContentBlock,
  CreateMcpServerInput,
  CreateSkillInput,
  EvalMcpReplay,
  McpProbeInput,
  McpProbeResult,
  McpScope,
  McpServerConfigInput,
  McpServerConfigView,
  McpServerStatus,
  McpStatus,
  MemoryRecord,
  MemoryPromptItem,
  ModelInfo,
  SessionEventInput,
  SkillDetail,
  SkillInfo,
  SkillScope,
  UploadSkillsInput,
  UploadSkillsResult,
  Usage,
  UsageInfo,
} from "@reprise-lab/protocol";
import { extractText, normalizeUsage } from "../sessions/entries.js";
import { McpReplaySession } from "../evals/replay.js";
import { classifyApiKey, isSensitiveHeader, MASKED_SECRET, mergeMaskedHeaders } from "../models/format.js";
import {
  buildSkillMarkdown,
  decodeSkillUpload,
  isValidSkillName,
  MAX_SKILL_DESCRIPTION_LENGTH,
  parseSkillMarkdown,
  planSkillUploads,
  skillDirFor,
} from "../skills/manage.js";
import {
  currentRequestHeaders,
  headersFingerprint,
  interpolateEnv,
  mergeHeaders,
  normalizeIncomingHeaders,
  parseMcpForwardConfig,
  resolveForwardedHeaders,
  type McpForwardRule,
} from "../mcp/forward.js";
import {
  EXPERIENCE_INJECT_PREFIX,
  MEMORY_CORE_LIMIT,
  MEMORY_MAX_ITEMS,
  MEMORY_RECALL_LIMIT,
  createInjectedMessage,
  estimateTokensUpperBound,
  lastRealUserText,
  remainingInputTokensForRequest,
  renderMemoryBlock,
  stripRepriseInjectedMessages,
} from "../experience/context.js";

export class KernelInputError extends Error {
  constructor(
    message: string,
    public readonly kind: "not_found" | "invalid" = "invalid",
  ) {
    super(message);
    this.name = "KernelInputError";
  }
}

/**
 * Overlay skills from higher-precedence directories (project / scenario / eval sandbox) onto the
 * base skill list. The core loader keeps the first skill on name collisions (user-level skills come
 * first), so a same-named skill from a more specific scope would otherwise be silently dropped.
 * Later directories in `overlayDirs` take precedence.
 */
export function overlaySkills(
  base: Skill[],
  overlayDirs: Array<string | null | undefined>,
  opts: { cwd: string; agentDir: string },
): Skill[] {
  const skills = [...base];
  const visited = new Set<string>();
  for (const dir of overlayDirs) {
    if (!dir || visited.has(dir) || !existsSync(dir)) continue;
    visited.add(dir);
    let loaded: Skill[] = [];
    try {
      loaded = loadSkills({ cwd: opts.cwd, agentDir: opts.agentDir, skillPaths: [dir], includeDefaults: false }).skills;
    } catch {
      loaded = [];
    }
    for (const skill of loaded) {
      const index = skills.findIndex((existing) => existing.name === skill.name);
      if (index >= 0) skills[index] = skill;
      else skills.push(skill);
    }
  }
  return skills;
}

export interface KernelGateRequest {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface KernelGateDecision {
  allow: boolean;
  reason?: string;
}

export interface KernelMemoryWriteInput {
  content: string;
  title?: string;
  tags?: string[];
}

/** Memory hooks injected by the runtime: the kernel adapts them into pi tools + context injection. */
export interface KernelMemoryHooks {
  write(sessionId: string, input: KernelMemoryWriteInput): Promise<MemoryRecord>;
  /** Scope is resolved by the runtime from the session's bound scenario (ADR-016). */
  search(sessionId: string, query: string, limit?: number): Promise<MemoryRecord[]>;
  read(sessionId: string, id: string): Promise<MemoryRecord | null>;
  recall(sessionId: string, text: string, limit?: number): Promise<MemoryRecord[]>;
  /** Core profile memories (role / identity / preferences) injected even without lexical overlap. */
  coreMemories?(sessionId: string, limit?: number): Promise<MemoryRecord[]>;
}

/** `"handled"` means an extension input handler consumed the input; `"queued"` means it waits for delivery. */
export type QueuedInputDisposition = "handled" | "queued";

export interface KernelHooks {
  gate(sessionId: string, req: KernelGateRequest): Promise<KernelGateDecision>;
  emit(sessionId: string, draft: SessionEventInput): void;
  /** Called when the SDK starts a user message: the initial prompt of a run or a delivered steering input. */
  onUserMessage?(sessionId: string, text: string): void;
  memory?: KernelMemoryHooks;
  /** M8 C02: per-request experience preparation + delivery bookkeeping. */
  experience?: KernelExperienceHooks;
}

export interface KernelIsolatedRunInput {
  /** Sandbox workspace the eval session runs in (never the live workspace). */
  workspace: string;
  /** Isolated session storage for the eval run. */
  sessionsDir: string;
  prompt: string;
  /** Appended to the base system prompt for every agent loop of this run. */
  promptAppend?: string;
  model?: string | null;
  timeoutMs?: number;
  /** Optional cancellation signal; aborting calls session.abort() and resolves with stopReason "aborted". */
  signal?: AbortSignal;
  /** Scenario skill whitelist for scenario-bound evals (ADR-013); null = all enabled skills. */
  scenarioSkills?: string[] | null;
  /** Scenario-specific skills directory scanned in addition to project/global skills. */
  scenarioSkillDir?: string | null;
  /** Recorded MCP tool results replayed offline through stub tools (no live MCP connections). */
  mcpReplay?: EvalMcpReplay[];
  /**
   * M8 C03: explicit frozen context blocks injected into every model request of
   * this isolated run as temporary marked messages (`repriseInjected` metadata,
   * ordinal 1). Never written into promptAppend / system prompt / JSONL.
   * Isolated runs never use memory or experience hooks.
   */
  contextBlocks?: Array<{ kind: "experience"; text: string }>;
}

export interface KernelIsolatedToolCall {
  /** False for incomplete calls and replay responses without matching recorded arguments. */
  verifiedResult?: boolean;
  name: string;
  args: unknown;
  content: string;
  isError: boolean;
}

export interface KernelIsolatedRunResult {
  stopReason: "completed" | "aborted" | "error" | "timeout";
  error?: string;
  finalText: string;
  toolCalls: KernelIsolatedToolCall[];
  /** Offline MCP replay quality counters (present when mcpReplay fixtures were used). */
  replay?: { calls: number; exact: number; noArgs: number; fallback: number; misses: number };
  /** Token usage reported by the model session for this isolated run. */
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number };
  /** Number of completed assistant model messages observed during this isolated run. */
  modelRequests?: number;
}

/** Image input passed to the pi SDK (base64 data without a data-URL prefix). */
export interface KernelImageInput {
  data: string;
  mimeType: string;
}

export interface KernelSession {
  readonly id: string;
  readonly file: string | undefined;
  readonly modelLabel: string | null;
  readonly sessionName: string | null;
  /** Current model accepts image input (models.json `input` includes "image"). */
  readonly supportsImages: boolean;
  prompt(text: string, images?: KernelImageInput[]): Promise<void>;
  steer(text: string, images?: KernelImageInput[]): Promise<QueuedInputDisposition>;
  followUp(text: string, images?: KernelImageInput[]): Promise<QueuedInputDisposition>;
  /** Drop any queued steering / follow-up inputs in the SDK. */
  clearQueue(): void;
  abort(): Promise<void>;
  setModel(ref: string): Promise<void>;
  setTitle(title: string): void;
  compact(instructions?: string): Promise<{ summary: string; tokensBefore: number; tokensAfter?: number }>;
  reload(): Promise<void>;
  getUsage(): UsageInfo | null;
  dispose(): void;
}

export interface KernelSessionMeta {
  id: string;
  file: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  model: string | null;
  messageCount: number;
}

export interface KernelScenarioConfig {
  id: string;
  /** Display name used in tool descriptions (optional; falls back to the id). */
  name?: string;
  /** Appended to the system prompt after global active prompt snippets on every agent loop. */
  systemPrompt?: string;
  /** Scenario-specific prompt snippets directory (`<name>.md`), appended after systemPrompt (ADR-013). */
  promptsDir?: string;
  /** Skill whitelist; null/undefined = all globally enabled skills. */
  skills?: string[] | null;
  /** MCP server filter; null/undefined = all configured servers. */
  mcpServers?: string[] | null;
  /** Optional scenario-specific skills directory (scanned in addition to project/global skills). */
  skillDir?: string;
}

/** Custom session entry type used to persist the scenario binding in the session JSONL. */
const SCENARIO_CUSTOM_TYPE = "reprise-lab.scenario";

export interface KernelCreateSessionInput {
  sessionFile?: string;
  model?: string | null;
  hooks: KernelHooks;
  scenario?: KernelScenarioConfig | null;
  /** D03 trusted request origin for new sessions; persisted in JSONL. */
  source?: SessionSource;
}

/** Effective chat model data resolved from the SDK ModelRuntime (ADR-011). */
export interface KernelModelRecord {
  provider: string;
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface KernelProviderAuth {
  configured: boolean;
  source?: string;
}

export interface Kernel {
  workspace: string;
  workspaceId: string;
  agentHome: string;
  agentDir: string;
  sessionsDir: string;
  readonly models: ModelInfo[];
  readonly defaultModel: string | null;
  hasModel(ref: string): boolean;
  /** Re-read models.json into the SDK ModelRuntime and recompute models/defaultModel (ADR-011). */
  refreshModels(): Promise<void>;
  /** Validate candidate models.json content with the SDK schema/composer; returns an error message or null. */
  validateModelsJson(content: string): Promise<string | null>;
  isBuiltinProvider(id: string): boolean;
  getBuiltinProviderIds(): string[];
  isBuiltinModel(ref: string): boolean;
  /** Resolve effective catalog models (built-in + models.json) for the given refs. */
  getModelRecords(refs: Array<{ provider: string; id: string }>): KernelModelRecord[];
  getProviderAuth(providerId: string): KernelProviderAuth;
  /** Default baseUrl/api for a provider from the SDK catalog (used when probing providers before models.json config). */
  getProviderEndpointDefaults(providerId: string): { baseUrl: string | null; api: string | null };
  /** Resolve effective request auth (apiKey/headers/baseUrl) for a provider from models.json, env or stored credentials. */
  resolveProviderAuth(providerId: string): Promise<{ apiKey?: string; headers?: Record<string, string>; baseUrl?: string; source?: string } | null>;
  getModelRuntimeError(): string | null;
  createSession(input: KernelCreateSessionInput): Promise<KernelSession>;
  listSessions(): Promise<KernelSessionMeta[]>;
  findSessionFile(id: string): Promise<string | undefined>;
  /** Sessions moved to <sessionsDir>/archive by archiving. */
  listArchivedSessions(): Promise<KernelSessionMeta[]>;
  findArchivedSessionFile(id: string): Promise<string | undefined>;
  forkFromEntry(sourceFile: string, entryId: string): Promise<{ id: string; file: string }>;
  listSkills(extraSkillPaths?: string[]): SkillInfo[];
  /** List skills from a single directory only (used for scenario skill directories, no global/project dedup). */
  listSkillsInDir(dir: string): SkillInfo[];
  readSkill(name: string, extraSkillPaths?: string[]): SkillDetail | null;
  /** Names of currently disabled skills (shared by live sessions, eval sandboxes and environment digests). */
  disabledSkillNames(): string[];
  /** Scenario id persisted in a session JSONL (custom entry), or null for default sessions. */
  readSessionScenarioId(file: string): Promise<string | null>;
  /** D03 session origin persisted in JSONL (web/api), or unknown when absent. */
  readSessionSource(file: string): Promise<SessionSource | "unknown">;
  setSkillEnabled(name: string, enabled: boolean): boolean;
  /** Page-side skill management (ADR-018): create/edit/delete/upload skills in the project or global scope. */
  createSkill(input: CreateSkillInput): SkillDetail;
  updateSkillContent(name: string, content: string): SkillDetail;
  deleteSkill(name: string): void;
  uploadSkills(input: UploadSkillsInput): UploadSkillsResult;
  getMcpStatus(): McpStatus;
  setMcpEnabled(name: string, enabled: boolean): Promise<McpStatus>;
  reconnectMcp(name: string): Promise<McpStatus>;
  /** Re-read mcp.json files and reconcile servers (add/remove/reconnect) without restarting. */
  reloadMcp(): Promise<void>;
  /** Page-side MCP server configuration (ADR-018): create/update/delete entries in mcp.json. */
  createMcpServer(input: CreateMcpServerInput): Promise<void>;
  updateMcpServer(name: string, input: McpServerConfigInput): Promise<void>;
  deleteMcpServer(name: string): Promise<void>;
  /** Connect once with a (possibly unsaved) config, list every tool, and disconnect — nothing is persisted. */
  probeMcpServer(input: McpProbeInput): Promise<McpProbeResult>;
  /** Best-effort warm-up of request-header-authenticated MCP connections for one inbound request. */
  prepareMcpForRequest(headers: Record<string, string>): Promise<void>;
  /** Run one prompt in an isolated eval session (auto-allow tools, no MCP/memory) and collect its trajectory. */
  runIsolated(input: KernelIsolatedRunInput): Promise<KernelIsolatedRunResult>;
  dispose(): Promise<void>;
}

export interface SdkKernelOptions {
  workspace: string;
  agentHome: string;
  defaultModel?: string | null;
  disabledSkills?: Iterable<string>;
}

function toPiImages(images: KernelImageInput[]): Array<{ type: "image"; data: string; mimeType: string }> {
  return images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }));
}

function splitModelRef(ref: string): { provider: string; id: string } | null {
  const idx = ref.indexOf("/");
  if (idx <= 0 || idx === ref.length - 1) return null;
  return { provider: ref.slice(0, idx), id: ref.slice(idx + 1) };
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function mapAssistantBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  const blocks: ContentBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    if (b.type === "thinking") {
      const thinking = typeof b.thinking === "string" ? b.thinking : "";
      if (thinking) blocks.push({ type: "thinking", thinking });
    } else if (b.type === "text") {
      const text = typeof b.text === "string" ? b.text : "";
      if (text) blocks.push({ type: "text", text });
    } else if (b.type === "toolCall") {
      blocks.push({ type: "tool_call", id: String(b.id ?? ""), name: String(b.name ?? ""), arguments: b.arguments ?? {} });
    }
  }
  return blocks;
}

function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return typeof result === "string" ? result : "";
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.content)) return extractText(r.content);
  if (typeof r.content === "string") return r.content;
  return "";
}

interface MapState {
  messageSeq: number;
  currentMessageId: string;
  runSeq: number;
  currentRunId: string;
  toolStarts: Map<string, number>;
  lastUsage: Usage | null;
  lastError: string | null;
  getModelLabel: () => string | null;
  getUsage: () => UsageInfo | null;
  onUserMessage?: (text: string) => void;
}

interface UsageCapableSession {
  getSessionStats(): {
    tokens: { input: number; output: number; total: number };
    cost: number;
  };
  getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
}

function readUsage(session: UsageCapableSession): UsageInfo | null {
  try {
    const stats = session.getSessionStats();
    const ctx = session.getContextUsage();
    const out: UsageInfo = {
      inputTokens: stats.tokens.input,
      outputTokens: stats.tokens.output,
      totalTokens: stats.tokens.total,
    };
    if (typeof stats.cost === "number") out.cost = stats.cost;
    if (ctx) {
      out.contextTokens = ctx.tokens;
      out.contextWindow = ctx.contextWindow;
      out.contextPercent = ctx.percent;
    }
    return out;
  } catch {
    return null;
  }
}

function emitUsage(st: MapState, emit: (draft: SessionEventInput) => void): void {
  const usage =
    st.getUsage() ??
    (st.lastUsage
      ? {
          inputTokens: st.lastUsage.input ?? 0,
          outputTokens: st.lastUsage.output ?? 0,
          totalTokens: st.lastUsage.totalTokens ?? (st.lastUsage.input ?? 0) + (st.lastUsage.output ?? 0),
          ...(typeof st.lastUsage.cost === "number" ? { cost: st.lastUsage.cost } : {}),
        }
      : null);
  if (!usage) return;
  const payload: UsageInfo = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
  if (typeof usage.cost === "number") payload.cost = usage.cost;
  if (usage.contextTokens !== undefined) payload.contextTokens = usage.contextTokens;
  if (usage.contextWindow !== undefined) payload.contextWindow = usage.contextWindow;
  if (usage.contextPercent !== undefined) payload.contextPercent = usage.contextPercent;
  emit({ type: "usage.updated", payload });
}

function hasToolCallContent(content: unknown): boolean {
  return Array.isArray(content) && content.some((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall");
}

/** Last persisted final assistant reply entry (ignores intermediate tool-use messages). */
function lastCompletedReplyEntryId(entries: readonly unknown[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: unknown; id?: unknown; message?: Record<string, unknown> } | null;
    if (!entry || entry.type !== "message" || typeof entry.id !== "string") continue;
    const msg = entry.message;
    if (!msg || msg.role !== "assistant") continue;
    if (msg.stopReason === "toolUse" || hasToolCallContent(msg.content)) continue;
    if (extractText(msg.content).trim().length === 0) continue;
    return entry.id;
  }
  return undefined;
}

/** Continue run_N numbering after reopening an existing session so runIds stay unique per session. */
function maxPersistedRunSeq(entries: readonly unknown[]): number {
  let max = 0;
  for (const entry of entries) {
    const e = entry as { type?: unknown; customType?: unknown; data?: Record<string, unknown> } | null;
    if (!e || e.type !== "custom" || e.customType !== FEEDBACK_RUN_ENTRY_CUSTOM_TYPE) continue;
    const runId = typeof e.data?.runId === "string" ? e.data.runId : "";
    const match = /^run_(\d+)$/.exec(runId);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

function mapSessionEvent(
  event: AgentSessionEvent,
  emit: (draft: SessionEventInput) => void,
  st: MapState,
  extra?: { replyEntryId?: string },
): void {
  switch (event.type) {
    case "agent_start": {
      st.currentRunId = `run_${++st.runSeq}`;
      st.lastError = null;
      emit({ type: "run.started", payload: { runId: st.currentRunId, model: st.getModelLabel() } });
      break;
    }
    case "message_start": {
      const msg = event.message as { role?: string; content?: unknown } | undefined;
      if (msg?.role === "assistant") st.currentMessageId = `m_${++st.messageSeq}`;
      else if (msg?.role === "user") st.onUserMessage?.(contentText(msg.content));
      break;
    }
    case "message_update": {
      const ame = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined;
      if (!ame) break;
      if (ame.type === "text_delta" && typeof ame.delta === "string") {
        emit({ type: "message.delta", payload: { messageId: st.currentMessageId, channel: "text", delta: ame.delta } });
      } else if (ame.type === "thinking_delta" && typeof ame.delta === "string") {
        emit({ type: "message.delta", payload: { messageId: st.currentMessageId, channel: "thinking", delta: ame.delta } });
      }
      break;
    }
    case "message_end": {
      const msg = event.message as Record<string, unknown> | undefined;
      if (msg?.role !== "assistant") break;
      const blocks = mapAssistantBlocks(msg.content);
      const usage = normalizeUsage(msg.usage);
      if (usage) st.lastUsage = usage;
      if (msg.stopReason === "error") {
        st.lastError = typeof msg.errorMessage === "string" && msg.errorMessage ? msg.errorMessage : "模型调用失败";
      }
      if (!st.currentMessageId) st.currentMessageId = `m_${++st.messageSeq}`;
      emit({
        type: "message.completed",
        payload: {
          messageId: st.currentMessageId,
          blocks,
          meta: {
            model: typeof msg.model === "string" ? msg.model : undefined,
            provider: typeof msg.provider === "string" ? msg.provider : undefined,
            usage,
            stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
            durationMs: typeof msg.durationMs === "number" ? msg.durationMs : undefined,
          },
        },
      });
      break;
    }
    case "tool_execution_start": {
      st.toolStarts.set(event.toolCallId, Date.now());
      emit({ type: "tool.started", payload: { callId: event.toolCallId, tool: event.toolName, args: event.args } });
      break;
    }
    case "tool_execution_update": {
      const text = resultText((event as { partialResult?: unknown }).partialResult);
      if (text) emit({ type: "tool.updated", payload: { callId: event.toolCallId, partialOutput: text.slice(-4000) } });
      break;
    }
    case "tool_execution_end": {
      const started = st.toolStarts.get(event.toolCallId);
      st.toolStarts.delete(event.toolCallId);
      const sdkDuration = (event as { durationMs?: unknown }).durationMs;
      const durationMs = typeof sdkDuration === "number" ? sdkDuration : started ? Date.now() - started : undefined;
      emit({
        type: "tool.completed",
        payload: {
          callId: event.toolCallId,
          tool: event.toolName,
          content: resultText((event as { result?: unknown }).result),
          isError: Boolean((event as { isError?: unknown }).isError),
          durationMs,
        },
      });
      break;
    }
    case "compaction_start": {
      emit({ type: "compaction.started", payload: { reason: event.reason } });
      break;
    }
    case "compaction_end": {
      const payload: {
        reason: "manual" | "threshold" | "overflow";
        aborted: boolean;
        summary?: string;
        tokensBefore?: number;
        tokensAfter?: number;
        errorMessage?: string;
      } = { reason: event.reason, aborted: Boolean(event.aborted) };
      if (event.result) {
        payload.summary = event.result.summary;
        payload.tokensBefore = event.result.tokensBefore;
        if (typeof event.result.estimatedTokensAfter === "number") payload.tokensAfter = event.result.estimatedTokensAfter;
      }
      if (event.errorMessage) payload.errorMessage = event.errorMessage;
      emit({ type: "compaction.completed", payload });
      emitUsage(st, emit);
      break;
    }
    case "agent_settled": {
      const aborted = Boolean((event as { aborted?: unknown }).aborted);
      const stopReason: "completed" | "aborted" | "error" = aborted ? "aborted" : st.lastError ? "error" : "completed";
      emitUsage(st, emit);
      const error = stopReason === "error" ? { code: "KERNEL_ERROR", message: st.lastError ?? "模型调用失败" } : undefined;
      emit({
        type: "run.completed",
        payload: {
          runId: st.currentRunId,
          stopReason,
          ...(error ? { error } : {}),
          ...(extra?.replyEntryId ? { replyEntryId: extra.replyEntryId } : {}),
        },
      });
      st.lastError = null;
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// MCP (lightweight manager over @earendil-works/pi-mcp, wired through pi extensions)
// ---------------------------------------------------------------------------

interface McpConfigEntry {
  name: string;
  transport: "stdio" | "http";
  config: PiMcpServerConfig & Record<string, unknown>;
  enabled: boolean;
  source: "global" | "project";
  /** Compiled request-header forwarding rules (HTTP only). */
  rules: McpForwardRule[];
}

type McpConnectionState = "disabled" | "connecting" | "connected" | "failed" | "disconnected";

interface McpPooledClient {
  client: McpClient;
  lastUsed: number;
}

interface McpState {
  entry: McpConfigEntry;
  state: McpConnectionState;
  error?: string;
  tools: PiMcpTool[];
  client?: McpClient;
  seq: number;
  /** Per-identity connections keyed by headersFingerprint(forwarded headers). */
  pool: Map<string, McpPooledClient>;
  poolPending: Map<string, Promise<McpPooledClient>>;
}

const POOL_IDLE_MS = 5 * 60 * 1000;
const POOL_MAX_PER_SERVER = 32;
const POOL_EVICT_INTERVAL_MS = 60 * 1000;

interface McpBinding {
  pi: ExtensionAPI;
  registered: Map<string, PiMcpTool>;
  /** MCP server names visible to this session; null = all configured servers. */
  servers: Set<string> | null;
}

interface McpToolCallResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError: boolean;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/** Config identity for reload diffing (ignores `enabled`, which is applied without a reconnect when unchanged). */
function entryConfigKey(entry: McpConfigEntry): string {
  const raw = entry.config as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "enabled") rest[key] = value;
  }
  return `${entry.transport}:${stableStringify(rest)}`;
}

function readMcpFile(file: string, errors: string[]): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`${file}：配置必须是 JSON 对象`);
      return {};
    }
    const servers = (parsed as Record<string, unknown>).mcpServers;
    if (servers === undefined) return {};
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      errors.push(`${file}：mcpServers 必须是对象`);
      return {};
    }
    return servers as Record<string, unknown>;
  } catch (err) {
    errors.push(`${file}：${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

function loadMcpEntries(globalPath: string, projectPath: string): { entries: McpConfigEntry[]; errors: string[] } {
  const errors: string[] = [];
  const globalRaw = readMcpFile(globalPath, errors);
  const projectRaw = readMcpFile(projectPath, errors);
  const names = [...new Set([...Object.keys(globalRaw), ...Object.keys(projectRaw)])].sort();
  const entries: McpConfigEntry[] = [];
  for (const name of names) {
    const g = globalRaw[name];
    const p = projectRaw[name];
    let merged: unknown;
    const isOverrideOnly =
      p !== undefined &&
      g !== undefined &&
      p !== null &&
      typeof p === "object" &&
      !Array.isArray(p) &&
      g !== null &&
      typeof g === "object" &&
      !("command" in p) &&
      !("url" in p) &&
      !("type" in p);
    if (isOverrideOnly) {
      merged = { ...(g as Record<string, unknown>), ...(p as Record<string, unknown>) };
    } else {
      merged = p ?? g;
    }
    const result = validateMcpServerConfig(name, merged);
    if (result.kind === "invalid") {
      errors.push(`mcpServers.${name}：${result.error}`);
      continue;
    }
    const config = result.config as PiMcpServerConfig & Record<string, unknown>;
    const forward = parseMcpForwardConfig(name, result.kind, config);
    if (!forward.ok) {
      errors.push(forward.error);
      continue;
    }
    entries.push({
      name,
      transport: result.kind,
      config,
      enabled: config.enabled !== false,
      source: p !== undefined ? "project" : "global",
      rules: forward.rules,
    });
  }
  return { entries, errors };
}

/** Sensitive MCP header/env keys whose literal values are masked in management DTOs (ADR-018). */
function isSensitiveMcpKey(key: string): boolean {
  return isSensitiveHeader(key) || /passw(or)?d|pwd|private[-_]?key/i.test(key);
}

function maskMcpSecretMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "string") continue;
    if (isSensitiveMcpKey(key) && classifyApiKey(raw).apiKeySource === "literal") out[key] = MASKED_SECRET;
    else out[key] = raw;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "string") out[key] = raw;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function toMcpStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((v): v is string => typeof v === "string");
  return list.length > 0 ? list : undefined;
}

/** Effective (merged) server config shaped for the management UI, with secrets masked. */
function toMcpConfigView(entry: McpConfigEntry): McpServerConfigView {
  const raw = entry.config as Record<string, unknown>;
  const view: McpServerConfigView = {
    name: entry.name,
    scope: entry.source,
    transport: entry.transport,
    enabled: entry.enabled,
  };
  if (typeof raw.description === "string" && raw.description) view.description = raw.description;
  if (typeof raw.timeout === "number") view.timeout = raw.timeout;
  if (entry.transport === "http") {
    if (typeof raw.url === "string") view.url = raw.url;
    const headers = maskMcpSecretMap(raw.headers);
    if (headers) view.headers = headers;
    const forwardHeaders = toMcpStringList(raw.forwardHeaders);
    if (forwardHeaders) view.forwardHeaders = forwardHeaders;
    const headersFromRequest = toStringRecord(raw.headersFromRequest);
    if (headersFromRequest) view.headersFromRequest = headersFromRequest;
  } else {
    if (typeof raw.command === "string") view.command = raw.command;
    const args = toMcpStringList(raw.args);
    if (args) view.args = args;
    if (typeof raw.cwd === "string" && raw.cwd) view.cwd = raw.cwd;
    const env = maskMcpSecretMap(raw.env);
    if (env) view.env = env;
  }
  return view;
}

/**
 * Build the mcp.json entry for a create/update. Unknown fields from an existing hand-edited entry
 * (e.g. oauth, protocol) are preserved; masked placeholders keep their stored secret values.
 */
function buildMcpRawConfig(
  existingRaw: Record<string, unknown> | undefined,
  input: McpServerConfigInput,
  existingEnabled: boolean,
): Record<string, unknown> {
  if (input.transport === "stdio") {
    if (!input.command) throw new KernelInputError("stdio 服务器需要填写 command");
    if ((input.forwardHeaders && input.forwardHeaders.length > 0) || (input.headersFromRequest && Object.keys(input.headersFromRequest).length > 0)) {
      throw new KernelInputError("请求头透传（forwardHeaders / headersFromRequest）仅支持 HTTP 服务器");
    }
  } else if (!input.url) {
    throw new KernelInputError("HTTP 服务器需要填写 url");
  }
  const base: Record<string, unknown> = existingRaw ? { ...existingRaw } : {};
  for (const key of ["type", "command", "args", "cwd", "env", "url", "headers", "forwardHeaders", "headersFromRequest"]) {
    delete base[key];
  }
  base.enabled = input.enabled ?? existingEnabled;
  if (input.description) base.description = input.description;
  else delete base.description;
  if (input.timeout !== undefined) base.timeout = input.timeout;
  else delete base.timeout;
  if (input.transport === "http") {
    base.url = input.url;
    const headers = mergeMaskedHeaders(input.headers ?? {}, existingRaw?.headers);
    if (Object.keys(headers).length > 0) base.headers = headers;
    if (input.forwardHeaders && input.forwardHeaders.length > 0) base.forwardHeaders = [...new Set(input.forwardHeaders)];
    if (input.headersFromRequest && Object.keys(input.headersFromRequest).length > 0) {
      base.headersFromRequest = { ...input.headersFromRequest };
    }
  } else {
    base.command = input.command;
    if (input.args && input.args.length > 0) base.args = [...input.args];
    if (input.cwd) base.cwd = input.cwd;
    const env = mergeMaskedHeaders(input.env ?? {}, existingRaw?.env);
    if (Object.keys(env).length > 0) base.env = env;
  }
  return base;
}

class McpManager {
  private readonly states = new Map<string, McpState>();
  private configErrors: string[] = [];
  private readonly bindings = new Set<McpBinding>();
  private disposed = false;
  private poolTimer: ReturnType<typeof setInterval> | null = null;
  private readonly globalPath: string;
  private readonly projectPath: string;

  constructor(
    private readonly workspace: string,
    agentDir: string,
    projectDataDir: string,
  ) {
    this.globalPath = path.join(agentDir, "mcp.json");
    this.projectPath = path.join(projectDataDir, "mcp.json");
  }

  async init(): Promise<void> {
    const { entries, errors } = loadMcpEntries(this.globalPath, this.projectPath);
    this.configErrors = errors;
    for (const entry of entries) {
      this.states.set(entry.name, this.newState(entry));
    }
    for (const entry of entries) {
      if (entry.enabled) void this.connect(entry.name);
    }
    if (!this.poolTimer) {
      this.poolTimer = setInterval(() => this.evictIdlePool(), POOL_EVICT_INTERVAL_MS);
      (this.poolTimer as { unref?: () => void }).unref?.();
    }
  }

  private newState(entry: McpConfigEntry): McpState {
    return {
      entry,
      state: entry.enabled ? "connecting" : "disabled",
      tools: [],
      seq: 0,
      pool: new Map(),
      poolPending: new Map(),
    };
  }

  // ---- page-side configuration management (ADR-018) ----------------------

  private readDoc(file: string): { doc: Record<string, unknown>; servers: Record<string, unknown> } {
    let doc: Record<string, unknown> = {};
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
      } catch {
        doc = {};
      }
    }
    const servers =
      doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
        ? { ...(doc.mcpServers as Record<string, unknown>) }
        : {};
    return { doc, servers };
  }

  private writeDoc(file: string, doc: Record<string, unknown>, servers: Record<string, unknown>): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`, "utf8");
  }

  private validateRawConfig(name: string, raw: Record<string, unknown>): void {
    const result = validateMcpServerConfig(name, raw);
    if (result.kind === "invalid") throw new KernelInputError(result.error);
    const forward = parseMcpForwardConfig(name, result.kind, raw);
    if (!forward.ok) throw new KernelInputError(forward.error);
  }

  getConfigView(name: string): McpServerConfigView | undefined {
    const st = this.states.get(name);
    return st ? toMcpConfigView(st.entry) : undefined;
  }

  async createServer(input: CreateMcpServerInput): Promise<void> {
    const scope: McpScope = input.scope ?? "project";
    const targetPath = scope === "project" ? this.projectPath : this.globalPath;
    const otherPath = scope === "project" ? this.globalPath : this.projectPath;
    const target = this.readDoc(targetPath);
    if (input.name in target.servers) throw new KernelInputError(`MCP 服务器已存在：${input.name}`);
    if (input.name in this.readDoc(otherPath).servers) {
      throw new KernelInputError(`同名 MCP 服务器已存在于${scope === "project" ? "全局" : "项目"}作用域：${input.name}`);
    }
    const raw = buildMcpRawConfig(undefined, input, true);
    this.validateRawConfig(input.name, raw);
    target.servers[input.name] = raw;
    this.writeDoc(targetPath, target.doc, target.servers);
    await this.reload();
  }

  async updateServer(name: string, input: McpServerConfigInput): Promise<void> {
    const project = this.readDoc(this.projectPath);
    const global = this.readDoc(this.globalPath);
    const inProject = name in project.servers;
    const inGlobal = name in global.servers;
    if (!inProject && !inGlobal) throw new KernelInputError(`MCP 服务器不存在：${name}`, "not_found");
    const currentScope: McpScope = inProject ? "project" : "global";
    const targetScope: McpScope = input.scope ?? currentScope;
    const targetDoc = targetScope === "project" ? project : global;
    const currentDoc = currentScope === "project" ? project : global;
    if (targetScope !== currentScope && name in targetDoc.servers) {
      throw new KernelInputError(`目标作用域已存在同名 MCP 服务器：${name}`);
    }
    const st = this.states.get(name);
    const fallback = currentDoc.servers[name];
    const existingRaw = st
      ? (st.entry.config as Record<string, unknown>)
      : fallback && typeof fallback === "object" && !Array.isArray(fallback)
        ? (fallback as Record<string, unknown>)
        : undefined;
    const existingEnabled = st ? st.entry.enabled : existingRaw?.enabled !== false;
    const raw = buildMcpRawConfig(existingRaw, input, existingEnabled);
    this.validateRawConfig(name, raw);
    if (targetScope !== currentScope) {
      delete currentDoc.servers[name];
      this.writeDoc(currentScope === "project" ? this.projectPath : this.globalPath, currentDoc.doc, currentDoc.servers);
    }
    targetDoc.servers[name] = raw;
    this.writeDoc(targetScope === "project" ? this.projectPath : this.globalPath, targetDoc.doc, targetDoc.servers);
    await this.reload();
  }

  async removeServer(name: string): Promise<void> {
    const project = this.readDoc(this.projectPath);
    const global = this.readDoc(this.globalPath);
    let removed = false;
    if (name in project.servers) {
      delete project.servers[name];
      this.writeDoc(this.projectPath, project.doc, project.servers);
      removed = true;
    }
    if (name in global.servers) {
      delete global.servers[name];
      this.writeDoc(this.globalPath, global.doc, global.servers);
      removed = true;
    }
    if (!removed) throw new KernelInputError(`MCP 服务器不存在：${name}`, "not_found");
    await this.reload();
  }

  /** Saved raw config for a server name (live state first, then mcp.json files). */
  private findExistingRaw(name: string | undefined): Record<string, unknown> | undefined {
    if (!name) return undefined;
    const st = this.states.get(name);
    if (st) return st.entry.config as Record<string, unknown>;
    const raw = this.readDoc(this.projectPath).servers[name] ?? this.readDoc(this.globalPath).servers[name];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  }

  /**
   * Read-only MCP probe: connect with the effective config (masked placeholders keep stored secrets),
   * list every advertised tool, then close the temporary client. Nothing is written to mcp.json.
   */
  async probe(input: McpProbeInput): Promise<McpProbeResult> {
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    const displayName = input.name;
    try {
      const raw = buildMcpRawConfig(this.findExistingRaw(input.name), input, true);
      const checkName = displayName ?? "probe";
      const result = validateMcpServerConfig(checkName, raw);
      if (result.kind === "invalid") {
        return { ok: false, latencyMs: elapsed(), message: result.error, tools: [] };
      }
      const forward = parseMcpForwardConfig(checkName, result.kind, raw);
      if (!forward.ok) {
        return { ok: false, latencyMs: elapsed(), message: forward.error, tools: [] };
      }
      const entry: McpConfigEntry = {
        name: checkName,
        transport: result.kind,
        config: raw as PiMcpServerConfig & Record<string, unknown>,
        enabled: true,
        source: "project",
        rules: forward.rules,
      };
      const { client, tools } = await this.openMcpClient(entry);
      await this.closeClient(client);
      const outTools = tools.map((t) => ({
        name: displayName ? createMcpToolName(displayName, t.name) : t.name,
        ...(t.description ? { description: t.description } : {}),
      }));
      return {
        ok: true,
        latencyMs: elapsed(),
        message: outTools.length > 0 ? `连接成功，发现 ${outTools.length} 个工具` : "连接成功，但服务器未提供任何工具",
        tools: outTools,
      };
    } catch (err) {
      return { ok: false, latencyMs: elapsed(), message: err instanceof Error ? err.message : String(err), tools: [] };
    }
  }

  private createTransport(
    entry: McpConfigEntry,
    extraHeaders?: Record<string, string>,
    options?: { openGetStream?: boolean },
  ): McpTransport {
    const raw = entry.config as Record<string, unknown>;
    const label = `MCP 服务器 "${entry.name}"`;
    if (entry.transport === "http") {
      const headers: Record<string, string> = {};
      const configured = raw.headers && typeof raw.headers === "object" ? (raw.headers as Record<string, unknown>) : {};
      for (const [key, value] of Object.entries(configured)) {
        headers[key] = interpolateEnv(String(value), `${label} 的 headers.${key}`);
      }
      const merged = extraHeaders ? mergeHeaders(headers, extraHeaders) : headers;
      const url = interpolateEnv(String(raw.url), `${label} 的 url`);
      return new StreamableHttpTransport({
        url,
        headers: merged,
        ...(options?.openGetStream === false ? { openGetStream: false } : {}),
      });
    }
    const env: Record<string, string> = {};
    const configuredEnv = raw.env && typeof raw.env === "object" ? (raw.env as Record<string, unknown>) : {};
    for (const [key, value] of Object.entries(configuredEnv)) {
      env[key] = interpolateEnv(String(value), `${label} 的 env.${key}`);
    }
    const cwd = path.resolve(this.workspace, typeof raw.cwd === "string" && raw.cwd ? raw.cwd : ".");
    return new StdioTransport({
      command: String(raw.command ?? ""),
      args: Array.isArray(raw.args) ? raw.args.map(String) : [],
      cwd,
      env,
      stderr: "pipe",
    });
  }

  private async closeClient(client: McpClient | undefined): Promise<void> {
    if (!client) return;
    await client.close().catch(() => {});
  }

  private async openMcpClient(
    entry: McpConfigEntry,
    options?: { extraHeaders?: Record<string, string>; openGetStream?: boolean },
  ): Promise<{ client: McpClient; tools: PiMcpTool[] }> {
    const client = new McpClient({
      name: "reprise-lab",
      version: "0.1.0",
      connectTimeoutMs: 10_000,
      requestTimeoutMs: 30_000,
    });
    try {
      await client.connect(this.createTransport(entry, options?.extraHeaders, { openGetStream: options?.openGetStream }));
      const capabilities = client.serverCapabilities as { tools?: unknown } | undefined;
      const tools = capabilities?.tools ? await client.listTools({ timeoutMs: 15_000 }) : [];
      return { client, tools: Array.isArray(tools) ? tools : [] };
    } catch (err) {
      await this.closeClient(client);
      throw err;
    }
  }

  private async closePool(st: McpState): Promise<void> {
    const clients = [...st.pool.values()].map((p) => p.client);
    st.pool.clear();
    st.poolPending.clear();
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }

  private evictIdlePool(): void {
    const now = Date.now();
    for (const st of this.states.values()) {
      for (const [fp, pooled] of [...st.pool.entries()]) {
        if (now - pooled.lastUsed < POOL_IDLE_MS) continue;
        st.pool.delete(fp);
        void this.closeClient(pooled.client);
      }
    }
  }

  private async connect(name: string): Promise<void> {
    const st = this.states.get(name);
    if (!st || this.disposed) return;
    const seq = ++st.seq;
    const oldClient = st.client;
    st.client = undefined;
    st.state = "connecting";
    st.error = undefined;
    st.tools = [];
    this.notify();
    await this.closePool(st);
    await this.closeClient(oldClient);
    try {
      const { client, tools } = await this.openMcpClient(st.entry);
      const cur = this.states.get(name);
      if (!cur || cur !== st || cur.seq !== seq || this.disposed) {
        await this.closeClient(client);
        return;
      }
      cur.client = client;
      cur.tools = tools;
      cur.state = "connected";
      cur.error = undefined;
      client.onClose(() => {
        const latest = this.states.get(name);
        if (!latest || latest !== cur || latest.client !== client) return;
        latest.client = undefined;
        if (this.disposed) return;
        latest.state = "disconnected";
        this.notify();
      });
      this.notify();
    } catch (err) {
      const cur = this.states.get(name);
      if (!cur || cur !== st || cur.seq !== seq || this.disposed) return;
      cur.state = "failed";
      cur.error = err instanceof Error ? err.message : String(err);
      this.notify();
    }
  }

  /**
   * Get (or lazily open) the connection for one identity of a forwarding HTTP server.
   * Pool entries are keyed by a fingerprint of the forwarded headers; raw header values are never stored as keys.
   */
  private async ensurePooledClient(server: string, st: McpState, extra: Record<string, string>): Promise<McpPooledClient> {
    const fp = headersFingerprint(extra);
    const existing = st.pool.get(fp);
    if (existing) {
      if (existing.client.connectionState === "connected") {
        existing.lastUsed = Date.now();
        return existing;
      }
      st.pool.delete(fp);
    }
    const pending = st.poolPending.get(fp);
    if (pending) return pending;
    const seq = st.seq;
    const promise = (async () => {
      const { client, tools } = await this.openMcpClient(st.entry, { extraHeaders: extra, openGetStream: false });
      if (this.disposed || this.states.get(server) !== st || st.seq !== seq || !st.entry.enabled) {
        await this.closeClient(client);
        throw new Error(`MCP 服务器 "${server}" 已重新配置，请重试`);
      }
      const pooled: McpPooledClient = { client, lastUsed: Date.now() };
      st.pool.set(fp, pooled);
      client.onClose(() => {
        if (st.pool.get(fp) === pooled) st.pool.delete(fp);
      });
      while (st.pool.size > POOL_MAX_PER_SERVER) {
        const oldest = [...st.pool.entries()]
          .filter(([, p]) => p !== pooled)
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        if (!oldest) break;
        st.pool.delete(oldest[0]);
        void this.closeClient(oldest[1].client);
      }
      if (st.state !== "connected") {
        st.state = "connected";
        st.error = undefined;
        st.tools = tools;
        this.notify();
      }
      return pooled;
    })();
    st.poolPending.set(fp, promise);
    try {
      return await promise;
    } finally {
      if (st.poolPending.get(fp) === promise) st.poolPending.delete(fp);
    }
  }

  /**
   * Best-effort warm-up for servers whose shared (static-header) connection is not up (e.g. they
   * require per-request credentials even for `initialize`): connect with the inbound request headers
   * so tools get discovered and registered before the agent runs.
   */
  async prepareForRequest(rawHeaders: Record<string, string>): Promise<void> {
    if (this.disposed) return;
    const headers = normalizeIncomingHeaders(rawHeaders);
    const tasks: Array<Promise<void>> = [];
    for (const [name, st] of this.states) {
      if (!st.entry.enabled || st.entry.rules.length === 0 || st.state === "connected") continue;
      const extra = resolveForwardedHeaders(st.entry.rules, headers);
      if (Object.keys(extra).length === 0) continue;
      tasks.push(
        this.ensurePooledClient(name, st, extra).then(
          () => undefined,
          () => undefined,
        ),
      );
    }
    await Promise.all(tasks);
  }

  async reload(): Promise<void> {
    if (this.disposed) return;
    const { entries, errors } = loadMcpEntries(this.globalPath, this.projectPath);
    this.configErrors = errors;
    const byName = new Map(entries.map((e) => [e.name, e]));

    for (const [name, st] of [...this.states]) {
      if (byName.has(name)) continue;
      this.states.delete(name);
      st.seq++;
      const client = st.client;
      st.client = undefined;
      st.tools = [];
      st.state = "disabled";
      await this.closePool(st);
      await this.closeClient(client);
    }

    const toConnect: string[] = [];
    for (const entry of entries) {
      const existing = this.states.get(entry.name);
      if (!existing) {
        this.states.set(entry.name, this.newState(entry));
        if (entry.enabled) toConnect.push(entry.name);
        continue;
      }
      const changed = entryConfigKey(existing.entry) !== entryConfigKey(entry);
      existing.entry = entry;
      if (!entry.enabled) {
        if (existing.state !== "disabled" || changed || existing.client) {
          existing.seq++;
          const client = existing.client;
          existing.client = undefined;
          existing.tools = [];
          existing.state = "disabled";
          existing.error = undefined;
          await this.closePool(existing);
          await this.closeClient(client);
        }
        continue;
      }
      if (changed || existing.state === "disabled" || existing.state === "failed" || existing.state === "disconnected") {
        toConnect.push(entry.name);
      }
    }
    this.notify();
    for (const name of toConnect) void this.connect(name);
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<McpToolCallResult> {
    const st = this.states.get(server);
    if (!st || !st.entry.enabled) {
      throw new Error(`MCP 服务器 "${server}" 未连接（当前状态：${st?.state ?? "unknown"}）`);
    }
    const incoming = currentRequestHeaders();
    const extra = incoming && st.entry.rules.length > 0 ? resolveForwardedHeaders(st.entry.rules, incoming) : {};
    let client: McpClient;
    if (Object.keys(extra).length > 0) {
      const pooled = await this.ensurePooledClient(server, st, extra);
      client = pooled.client;
    } else if (st.state === "connected" && st.client) {
      client = st.client;
    } else {
      throw new Error(`MCP 服务器 "${server}" 未连接（当前状态：${st.state}）`);
    }
    const result = await client.callTool(tool, args, { signal: options?.signal, timeoutMs: 60_000 });
    const content = (await toMcpModelContent(server, result, {})) as McpToolCallResult["content"];
    const blocks = Array.isArray(content) ? [...content] : [];
    const hasText = blocks.some((b) => b.type === "text" && b.text.length > 0);
    if (result.isError && !hasText) blocks.push({ type: "text", text: `MCP 工具 ${server}/${tool} 返回错误` });
    return { content: blocks, isError: Boolean(result.isError) };
  }

  private buildToolDefinition(server: string, tool: PiMcpTool): ToolDefinition {
    const name = createMcpToolName(server, tool.name);
    const title = tool.title ?? tool.annotations?.title;
    const manager = this;
    return {
      name,
      label: `${server}/${tool.name}`,
      description: tool.description?.trim() || title || `MCP tool ${tool.name} from server ${server}`,
      parameters: normalizeMcpInputSchema(tool.inputSchema) as ToolDefinition["parameters"],
      exposure: "direct",
      namespace: mcpNamespace(server),
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
        const result = await manager.callTool(server, tool.name, (params ?? {}) as Record<string, unknown>, { signal });
        return {
          content: result.content,
          details: { server, tool: tool.name },
          ...(result.isError ? { isError: true } : {}),
        };
      },
    } as unknown as ToolDefinition;
  }

  private syncBinding(binding: McpBinding): void {
    for (const st of this.states.values()) {
      if (st.state !== "connected") continue;
      if (binding.servers && !binding.servers.has(st.entry.name)) continue;
      for (const tool of st.tools) {
        const def = this.buildToolDefinition(st.entry.name, tool);
        if (binding.registered.get(def.name) === tool) continue;
        binding.registered.set(def.name, tool);
        try {
          binding.pi.registerTool(def);
        } catch {
          binding.registered.delete(def.name);
        }
      }
    }
  }

  private notify(): void {
    for (const binding of [...this.bindings]) {
      try {
        this.syncBinding(binding);
      } catch {
        // a stale extension runtime must not break the manager
      }
    }
  }

  bindSession(pi: ExtensionAPI, servers?: string[] | null): void {
    const binding: McpBinding = { pi, registered: new Map(), servers: servers ? new Set(servers) : null };
    this.bindings.add(binding);
    this.syncBinding(binding);
  }

  detachSession(pi: ExtensionAPI): void {
    for (const binding of [...this.bindings]) {
      if (binding.pi === pi) this.bindings.delete(binding);
    }
  }

  getErrors(): string[] {
    return [...this.configErrors];
  }

  getStatus(): Array<{
    name: string;
    transport: "stdio" | "http";
    source: "global" | "project";
    enabled: boolean;
    state: McpConnectionState;
    error?: string;
    tools: PiMcpTool[];
  }> {
    return [...this.states.values()].map((st) => ({
      name: st.entry.name,
      transport: st.entry.transport,
      source: st.entry.source,
      enabled: st.entry.enabled,
      state: st.state,
      ...(st.error ? { error: st.error } : {}),
      tools: st.state === "connected" ? st.tools : [],
    }));
  }

  private fileHasServer(file: string, name: string): boolean {
    if (!existsSync(file)) return false;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: Record<string, unknown> };
      return Boolean(parsed && parsed.mcpServers && typeof parsed.mcpServers === "object" && name in parsed.mcpServers);
    } catch {
      return false;
    }
  }

  private writeEnabled(name: string, enabled: boolean): void {
    const target = this.fileHasServer(this.projectPath, name) ? this.projectPath : this.globalPath;
    let doc: Record<string, unknown> = {};
    if (existsSync(target)) {
      try {
        const parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
      } catch {
        doc = {};
      }
    }
    const servers: Record<string, unknown> =
      doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
        ? { ...(doc.mcpServers as Record<string, unknown>) }
        : {};
    const cur = servers[name];
    if (cur && typeof cur === "object" && !Array.isArray(cur)) {
      servers[name] = { ...(cur as Record<string, unknown>), enabled };
    }
    doc.mcpServers = servers;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const st = this.states.get(name);
    if (!st) throw new KernelInputError(`MCP 服务器不存在：${name}`, "not_found");
    this.writeEnabled(name, enabled);
    st.entry.enabled = enabled;
    (st.entry.config as Record<string, unknown>).enabled = enabled;
    if (!enabled) {
      st.seq++;
      const client = st.client;
      st.client = undefined;
      st.tools = [];
      st.state = "disabled";
      st.error = undefined;
      this.notify();
      await this.closePool(st);
      await this.closeClient(client);
    } else {
      await this.connect(name);
    }
  }

  async reconnect(name: string): Promise<void> {
    const st = this.states.get(name);
    if (!st) throw new KernelInputError(`MCP 服务器不存在：${name}`, "not_found");
    if (!st.entry.enabled) throw new KernelInputError(`MCP 服务器已停用：${name}`);
    await this.connect(name);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.poolTimer) {
      clearInterval(this.poolTimer);
      this.poolTimer = null;
    }
    this.bindings.clear();
    const clients: McpClient[] = [];
    for (const st of this.states.values()) {
      st.seq++;
      if (st.client) {
        clients.push(st.client);
        st.client = undefined;
      }
      for (const pooled of st.pool.values()) clients.push(pooled.client);
      st.pool.clear();
      st.poolPending.clear();
      st.state = "disconnected";
    }
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }
}

// ---------------------------------------------------------------------------
// Memory tools + non-persistent context assembly (M4 / M8 C02): kernel adapts
// runtime memory hooks into pi tools (`memory_write` / `memory_search` /
// `memory_read`) and temporary `pi.on("context")` reference blocks
// (ordinary memory + experience). Injected blocks are identified by message
// metadata (`REPRISE_INJECTED_KEY`) and replaced on every callback — never by
// text prefix, never persisted.
// ---------------------------------------------------------------------------

export interface KernelExperiencePrepared {
  preparedRef: string;
  text: string;
  experienceId: string;
  versionId: string;
  methodKey: string;
  title: string;
  addedTokens: number;
}

export interface KernelExperiencePrepareInput {
  sessionId: string;
  runId: string;
  ordinal: number;
  /** Original request messages without any kernel-injected blocks. */
  messages: readonly unknown[];
  /** Last real user turn text (never tool output, model output or injected blocks). */
  userText: string;
  /** Input tokens available for the experience block after memory and request overhead; null = unknown. */
  remainingInputTokens: number | null;
}

export interface KernelExperienceDeliveredInfo {
  sessionId: string;
  runId: string;
  ordinal: number;
  preparedRef: string;
  outcome: "sent" | "unknown";
}

/** M8 C02 experience hooks implemented by the runtime (prepare + delivery bookkeeping). */
export interface KernelExperienceHooks {
  prepare(input: KernelExperiencePrepareInput): Promise<KernelExperiencePrepared | null>;
  delivered(info: KernelExperienceDeliveredInfo): void;
}

/** Retrieval + render deadline for `prepare`; a timeout yields a memory-only request. */
export const EXPERIENCE_PREPARE_TIMEOUT_MS = 50;

export type KernelExperienceDelivery = Omit<KernelExperienceDeliveredInfo, "sessionId">;

/** Per-session experience bookkeeping for the live run (ordinal + pending prepared blocks). */
export interface KernelExperienceRunState {
  runId: string;
  /** Number of completed assistant model responses in the current run. */
  completedResponses: number;
  /** Prepared blocks not yet confirmed as delivered, keyed by request ordinal. */
  prepared: Map<number, KernelExperiencePrepared>;
}

export function createKernelExperienceRunState(): KernelExperienceRunState {
  return { runId: "", completedResponses: 0, prepared: new Map() };
}

/** Request ordinal = completed model responses in the current run + 1 (independent of context callbacks). */
export function nextModelRequestOrdinal(state: KernelExperienceRunState): number {
  return state.completedResponses + 1;
}

/** Record (or clear) the prepared block for an ordinal; stale runs are ignored. */
export function recordKernelExperiencePrepared(
  state: KernelExperienceRunState,
  runId: string,
  ordinal: number,
  prepared: KernelExperiencePrepared | null,
): void {
  if (state.runId !== runId) return;
  if (prepared) state.prepared.set(ordinal, prepared);
  else state.prepared.delete(ordinal);
}

/** Report every prepared-but-unconfirmed block as `unknown` and clear the map. */
export function flushKernelExperiencePending(
  state: KernelExperienceRunState,
  deliver: (info: KernelExperienceDelivery) => void,
): void {
  const ordinals = [...state.prepared.keys()].sort((a, b) => a - b);
  for (const ordinal of ordinals) {
    const entry = state.prepared.get(ordinal);
    if (!entry) continue;
    state.prepared.delete(ordinal);
    deliver({ runId: state.runId, ordinal, preparedRef: entry.preparedRef, outcome: "unknown" });
  }
}

/**
 * Advance experience bookkeeping from emitted session drafts:
 *  - `run.started`: flush leftovers from a previous run as unknown, reset map + ordinal counter;
 *  - `message.completed`: the model response for the current ordinal finished → `sent`
 *    (or `unknown` when the response stopped with error/aborted);
 *  - `run.completed`: flush un-delivered prepared entries as `unknown`.
 */
export function applyKernelExperienceDraft(
  state: KernelExperienceRunState,
  draft: SessionEventInput,
  deliver: (info: KernelExperienceDelivery) => void,
): void {
  if (draft.type === "run.started") {
    if (state.prepared.size > 0) flushKernelExperiencePending(state, deliver);
    state.runId = draft.payload.runId;
    state.completedResponses = 0;
    state.prepared.clear();
    return;
  }
  if (draft.type === "message.completed") {
    state.completedResponses += 1;
    const ordinal = state.completedResponses;
    const entry = state.prepared.get(ordinal);
    if (!entry) return;
    state.prepared.delete(ordinal);
    const stopReason = draft.payload.meta.stopReason;
    const outcome: "sent" | "unknown" = stopReason === "error" || stopReason === "aborted" ? "unknown" : "sent";
    deliver({ runId: state.runId, ordinal, preparedRef: entry.preparedRef, outcome });
    return;
  }
  if (draft.type === "run.completed") {
    if (state.prepared.size > 0) flushKernelExperiencePending(state, deliver);
  }
}

interface LooseMessage {
  role?: unknown;
  content?: unknown;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

/**
 * Ordinary-memory recall for one real user turn: up to 3 lexical hits + up to
 * 2 core profile memories, deduped by id, capped at 4. Both sources are
 * independently fault-tolerant.
 */
export async function collectMemoryItems(
  memory: Pick<KernelMemoryHooks, "recall" | "coreMemories">,
  sessionId: string,
  lastUserText: string,
): Promise<MemoryPromptItem[]> {
  if (!lastUserText) return [];
  let hits: MemoryRecord[] = [];
  try {
    hits = await memory.recall(sessionId, lastUserText, MEMORY_RECALL_LIMIT);
  } catch {
    hits = [];
  }
  let core: MemoryRecord[] = [];
  if (memory.coreMemories) {
    try {
      core = await memory.coreMemories(sessionId, MEMORY_CORE_LIMIT);
    } catch {
      core = [];
    }
  }
  const combined: MemoryPromptItem[] = [];
  const seen = new Set<string>();
  for (const record of [...hits, ...core]) {
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    combined.push(record);
    if (combined.length >= MEMORY_MAX_ITEMS) break;
  }
  return combined;
}

/**
 * Legacy single-block helper (kept for direct callers/tests): memory block
 * only, marked with injection metadata, replacing any previously marked block.
 */
export async function injectMemoryContext(
  messages: readonly unknown[],
  memory: Pick<KernelMemoryHooks, "recall" | "coreMemories">,
  sessionId: string,
): Promise<unknown[] | null> {
  if (messages.length === 0) return null;
  const cleaned = stripRepriseInjectedMessages(messages);
  const lastUserText = lastRealUserText(cleaned);
  if (!lastUserText) return null;
  const items = await collectMemoryItems(memory, sessionId, lastUserText);
  if (items.length === 0) return null;
  const block = renderMemoryBlock(items);
  const injected = createInjectedMessage(
    { kind: "memory", runId: "standalone", ordinal: 0, preparedRef: "memory:standalone" },
    block.text,
  );
  return [...cleaned, injected];
}

function isValidPrepared(value: unknown): value is KernelExperiencePrepared {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.preparedRef === "string" &&
    typeof v.text === "string" &&
    v.text.trim().length > 0 &&
    typeof v.experienceId === "string" &&
    typeof v.versionId === "string" &&
    typeof v.methodKey === "string" &&
    typeof v.title === "string" &&
    typeof v.addedTokens === "number" &&
    Number.isFinite(v.addedTokens)
  );
}

/**
 * Call `experience.prepare` with a hard deadline. Timeout, throw, rejection or
 * a malformed result yields `null` (no experience block). A late result is
 * ignored by Promise.race and never touches the current request.
 */
export async function prepareExperienceWithTimeout(
  experience: Pick<KernelExperienceHooks, "prepare">,
  input: KernelExperiencePrepareInput,
  timeoutMs: number = EXPERIENCE_PREPARE_TIMEOUT_MS,
): Promise<KernelExperiencePrepared | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const attempt = Promise.resolve()
      .then(() => experience.prepare(input))
      .then(
        (result) => (isValidPrepared(result) ? result : null),
        () => null,
      );
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    return await Promise.race([attempt, timeout]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface KernelLiveContextArgs {
  /** Raw messages from the SDK `context` event (may contain marked blocks on re-entry). */
  messages: readonly unknown[];
  sessionId: string;
  runId: string;
  ordinal: number;
  memory?: Pick<KernelMemoryHooks, "recall" | "coreMemories">;
  experience?: Pick<KernelExperienceHooks, "prepare">;
  /** Remaining input tokens before ordinary memory (null = cannot estimate → skip experience). */
  remainingInputTokens: number | null;
  prepareTimeoutMs?: number;
}

export interface KernelLiveContextResult {
  /** Cleaned original messages followed by temporary marked blocks (memory first, then experience). */
  messages: unknown[];
  /** True when the resulting message list differs from the input. */
  changed: boolean;
  memoryText: string;
  prepared: KernelExperiencePrepared | null;
}

/**
 * Build the temporary context for one live model request:
 *  1. drop any marked injected blocks (idempotent on re-entrant callbacks);
 *  2. ordinary memory block first (priority);
 *  3. experience block only if it fits the remaining input budget after memory;
 *  4. append marked user messages (memory, then experience).
 * Any experience failure degrades to a memory-only (or plain) request.
 */
export async function buildLiveContextMessages(args: KernelLiveContextArgs): Promise<KernelLiveContextResult> {
  const cleaned = stripRepriseInjectedMessages(args.messages);
  const userText = lastRealUserText(cleaned);

  let memoryText = "";
  if (args.memory && userText) {
    const items = await collectMemoryItems(args.memory, args.sessionId, userText);
    if (items.length > 0) memoryText = renderMemoryBlock(items).text;
  }

  let prepared: KernelExperiencePrepared | null = null;
  if (args.experience && userText) {
    const baseRemaining =
      typeof args.remainingInputTokens === "number" && Number.isFinite(args.remainingInputTokens)
        ? args.remainingInputTokens
        : null;
    const remaining =
      baseRemaining === null
        ? null
        : Math.max(0, Math.floor(baseRemaining) - estimateTokensUpperBound(memoryText));
    prepared = await prepareExperienceWithTimeout(
      args.experience,
      {
        sessionId: args.sessionId,
        runId: args.runId,
        ordinal: args.ordinal,
        messages: cleaned,
        userText,
        remainingInputTokens: remaining,
      },
      args.prepareTimeoutMs ?? EXPERIENCE_PREPARE_TIMEOUT_MS,
    );
  }

  const injected: unknown[] = [];
  if (memoryText) {
    injected.push(
      createInjectedMessage(
        { kind: "memory", runId: args.runId, ordinal: args.ordinal, preparedRef: `memory:${args.runId}:${args.ordinal}` },
        memoryText,
      ),
    );
  }
  if (prepared) {
    injected.push(
      createInjectedMessage(
        { kind: "experience", runId: args.runId, ordinal: args.ordinal, preparedRef: prepared.preparedRef },
        `${EXPERIENCE_INJECT_PREFIX}\n${prepared.text}`,
      ),
    );
  }
  const changed = injected.length > 0 || cleaned.length !== args.messages.length;
  return { messages: [...cleaned, ...injected], changed, memoryText, prepared };
}

function formatMemoryList(records: MemoryRecord[]): string {
  return records
    .map((r) => {
      const tags = r.tags.length ? `（标签：${r.tags.join("、")}）` : "";
      return `- [${r.id}] ${r.title}${tags}：${truncate(r.content, 300)}`;
    })
    .join("\n");
}

function createMemoryWriteTool(memory: KernelMemoryHooks, getSessionId: () => string, scenarioName: string | null): ToolDefinition {
  const scopeText = scenarioName ? `场景「${scenarioName}」` : "全局";
  const description = scenarioName
    ? `把值得跨会话保留的信息写入${scopeText}的专属长期记忆（仅绑定该场景的会话可见）。当用户明确要求“记住/记下 …”、透露长期偏好或事实、或做出后续会话需要遵守的决定时使用；content 应完整、自包含。`
    : `把值得跨会话保留的信息写入当前项目的全局长期记忆（所有场景共享）。当用户明确要求“记住/记下 …”、透露长期偏好或事实、或做出后续会话需要遵守的决定时使用；content 应完整、自包含。`;
  return {
    name: "memory_write",
    label: "写入记忆",
    description,
    parameters: normalizeMcpInputSchema({
      type: "object",
      properties: {
        content: { type: "string", description: "要记住的内容（完整、自包含）" },
        title: { type: "string", description: "简短标题（可选）" },
        tags: { type: "array", items: { type: "string" }, description: "标签（可选）" },
      },
      required: ["content"],
    }) as ToolDefinition["parameters"],
    exposure: "direct",
    async execute(_toolCallId: string, params: unknown) {
      const raw = (params ?? {}) as Record<string, unknown>;
      const content = typeof raw.content === "string" ? raw.content.trim() : "";
      if (!content) {
        return { content: [{ type: "text" as const, text: "memory_write 需要非空的 content 参数" }], isError: true };
      }
      const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === "string") : undefined;
      try {
        const rec = await memory.write(getSessionId(), {
          content,
          ...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {}),
          ...(tags ? { tags } : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `已写入记忆 [${rec.id}] ${rec.title}${rec.tags.length ? `（标签：${rec.tags.join("、")}）` : ""}（作用域：${scopeText}）`,
            },
          ],
          details: { id: rec.id, title: rec.title },
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `写入记忆失败：${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  } as unknown as ToolDefinition;
}

function createMemorySearchTool(memory: KernelMemoryHooks, getSessionId: () => string, scenarioName: string | null): ToolDefinition {
  return {
    name: "memory_search",
    label: "搜索记忆",
    description: scenarioName
      ? `在场景「${scenarioName}」专属与全局的长期记忆中搜索相关信息（按关键词、中文二元组与标签匹配）。回答依赖历史偏好、约定或事实的问题前可先搜索。`
      : "在当前项目的全局长期记忆中搜索相关信息（按关键词、中文二元组与标签匹配）。回答依赖历史偏好、约定或事实的问题前可先搜索。",
    parameters: normalizeMcpInputSchema({
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词或问题" },
        limit: { type: "number", description: "返回条数上限（默认 5，最大 20）" },
      },
      required: ["query"],
    }) as ToolDefinition["parameters"],
    exposure: "direct",
    async execute(_toolCallId: string, params: unknown) {
      const raw = (params ?? {}) as Record<string, unknown>;
      const query = typeof raw.query === "string" ? raw.query.trim() : "";
      if (!query) {
        return { content: [{ type: "text" as const, text: "memory_search 需要非空的 query 参数" }], isError: true };
      }
      const rawLimit = typeof raw.limit === "number" && Number.isFinite(raw.limit) ? Math.floor(raw.limit) : 5;
      const limit = Math.min(20, Math.max(1, rawLimit));
      try {
        const hits = await memory.search(getSessionId(), query, limit);
        if (hits.length === 0) {
          return { content: [{ type: "text" as const, text: `没有找到与“${query}”相关的记忆。` }], details: { count: 0 } };
        }
        return {
          content: [{ type: "text" as const, text: `找到 ${hits.length} 条相关记忆：\n${formatMemoryList(hits)}` }],
          details: { count: hits.length },
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `搜索记忆失败：${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  } as unknown as ToolDefinition;
}

function createMemoryReadTool(memory: KernelMemoryHooks, getSessionId: () => string): ToolDefinition {
  return {
    name: "memory_read",
    label: "读取记忆",
    description: "按 id 读取当前会话可见的一条长期记忆的完整内容（当前场景专属或全局；id 可从 memory_search 结果中获得）。",
    parameters: normalizeMcpInputSchema({
      type: "object",
      properties: { id: { type: "string", description: "记忆 id" } },
      required: ["id"],
    }) as ToolDefinition["parameters"],
    exposure: "direct",
    async execute(_toolCallId: string, params: unknown) {
      const raw = (params ?? {}) as Record<string, unknown>;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      if (!id) {
        return { content: [{ type: "text" as const, text: "memory_read 需要非空的 id 参数" }], isError: true };
      }
      try {
        const rec = await memory.read(getSessionId(), id);
        if (!rec) {
          return { content: [{ type: "text" as const, text: `未找到记忆：${id}` }], isError: true };
        }
        const tags = rec.tags.length ? rec.tags.join("、") : "无";
        const text = `[${rec.id}] ${rec.title}\n标签：${tags}\n来源：${rec.source}\n更新：${new Date(rec.updatedAt).toISOString()}\n\n${rec.content}`;
        return { content: [{ type: "text" as const, text }], details: { id: rec.id, title: rec.title } };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `读取记忆失败：${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  } as unknown as ToolDefinition;
}

// ---------------------------------------------------------------------------
// Kernel factory
// ---------------------------------------------------------------------------

export async function createSdkKernel(options: SdkKernelOptions): Promise<Kernel> {
  const workspace = path.resolve(options.workspace);
  const agentHome = path.resolve(options.agentHome);
  const agentDir = path.join(agentHome, "agent");
  const sessionsDir = path.join(agentHome, "sessions");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const workspaceId = workspaceIdFor(workspace);
  const workspaceDataDir = path.join(agentHome, "workspaces", workspaceId);
  const disabledSkills = new Set<string>(options.disabledSkills ?? []);

  const modelsPath = path.join(agentDir, "models.json");
  const modelRuntime = await ModelRuntime.create({
    modelsPath,
    authPath: path.join(agentDir, "auth.json"),
    allowModelNetwork: false,
  });

  const resolveModel = (ref: string | null | undefined) => {
    if (!ref) return undefined;
    const parts = splitModelRef(ref);
    if (!parts) return undefined;
    return modelRuntime.getModel(parts.provider, parts.id);
  };

  const modelLabel = (m: { id: string; name?: unknown }): string =>
    typeof m.name === "string" && m.name ? m.name : m.id;

  let models: ModelInfo[] = [];
  let defaultModel: string | null = null;

  const recomputeModelState = async (): Promise<void> => {
    const available = await modelRuntime.getAvailable().catch(() => [] as Awaited<ReturnType<typeof modelRuntime.getAvailable>>);
    const next: ModelInfo[] = available.map((m) => ({ provider: m.provider, id: m.id, label: modelLabel(m) }));
    let nextDefault: string | null = null;
    if (options.defaultModel && resolveModel(options.defaultModel)) {
      nextDefault = options.defaultModel;
    } else if (available.length > 0) {
      nextDefault = `${available[0]!.provider}/${available[0]!.id}`;
    }
    if (nextDefault) {
      const resolved = resolveModel(nextDefault);
      if (resolved && !next.some((m) => m.provider === resolved.provider && m.id === resolved.id)) {
        next.unshift({ provider: resolved.provider, id: resolved.id, label: modelLabel(resolved) });
      }
    }
    models = next;
    defaultModel = nextDefault;
  };
  await recomputeModelState();

  // Built-in provider/model snapshot from a models.json-free runtime, captured once so the
  // catalog can distinguish built-in models from models.json entries without network access.
  const builtinProviderIds = new Set<string>();
  const builtinModelRefs = new Set<string>();
  {
    const probe = await ModelRuntime.create({
      modelsPath: null,
      authPath: path.join(agentDir, ".builtin-probe-auth.json"),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    try {
      for (const provider of probe.getProviders()) {
        builtinProviderIds.add(provider.id);
        for (const m of probe.getModels(provider.id)) builtinModelRefs.add(`${provider.id}/${m.id}`);
      }
    } finally {
      await probe.dispose();
    }
  }

  const toModelRecord = (m: NonNullable<ReturnType<typeof resolveModel>>): KernelModelRecord => {
    const rawInput = Array.isArray(m.input) ? m.input : [];
    const input = rawInput.filter((x): x is "text" | "image" => x === "text" || x === "image");
    const cost = m.cost as Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }> | undefined;
    return {
      provider: m.provider,
      id: m.id,
      name: modelLabel(m),
      api: typeof m.api === "string" ? m.api : "",
      baseUrl: typeof m.baseUrl === "string" ? m.baseUrl : "",
      reasoning: Boolean(m.reasoning),
      input: input.length > 0 ? input : ["text"],
      contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : 0,
      maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : 0,
      cost: {
        input: typeof cost?.input === "number" ? cost.input : 0,
        output: typeof cost?.output === "number" ? cost.output : 0,
        cacheRead: typeof cost?.cacheRead === "number" ? cost.cacheRead : 0,
        cacheWrite: typeof cost?.cacheWrite === "number" ? cost.cacheWrite : 0,
      },
    };
  };

  const mcp = new McpManager(workspace, agentDir, workspaceDataDir);
  await mcp.init();

  const promptsDir = path.join(agentDir, "prompts");

  function readPromptSnippets(dir: string | undefined): string {
    if (!dir || !existsSync(dir)) return "";
    try {
      return readdirSync(dir)
        .filter((name) => name.endsWith(".md"))
        .sort()
        .map((name) => readFileSync(path.join(dir, name), "utf8").trim())
        .filter((text) => text.length > 0)
        .join("\n\n");
    } catch {
      return "";
    }
  }

  /** Active prompt snippets (promoted by M5 proposals) appended to every live session's system prompt. */
  function readActivePromptSnippets(): string {
    return readPromptSnippets(promptsDir);
  }

  function toMcpStatus(): McpStatus {
    const servers: McpServerStatus[] = mcp.getStatus().map((s) => {
      const config = mcp.getConfigView(s.name);
      return {
        name: s.name,
        transport: s.transport,
        source: s.source,
        enabled: s.enabled,
        state: s.state,
        ...(s.error ? { error: s.error } : {}),
        ...(config ? { config } : {}),
        tools: s.tools.map((t) => ({
          name: createMcpToolName(s.name, t.name),
          ...(t.description ? { description: t.description } : {}),
        })),
      };
    });
    return { servers, errors: mcp.getErrors() };
  }

  const projectSkillsDir = projectSkillsDirFor(agentHome, workspaceId);
  const globalSkillsDir = path.resolve(agentDir, "skills");

  function isWithinDir(root: string, filePath: string): boolean {
    const resolved = path.resolve(filePath);
    const base = path.resolve(root);
    return resolved === base || resolved.startsWith(base + path.sep);
  }

  function detectSkillSource(filePath: string): "project" | "global" | "other" {
    if (isWithinDir(projectSkillsDir, filePath)) return "project";
    if (isWithinDir(globalSkillsDir, filePath)) return "global";
    return "other";
  }

  /**
   * Effective skills with the single precedence rule used everywhere (later dirs shadow earlier):
   * user (global) < project < extraSkillPaths in order (scenario, then candidate/sandbox).
   */
  function loadEffectiveSkills(extraSkillPaths: string[] = []): Skill[] {
    const baseDirs = [globalSkillsDir].filter((p) => existsSync(p));
    const base =
      baseDirs.length > 0
        ? loadSkills({ cwd: workspace, agentDir, skillPaths: baseDirs, includeDefaults: false }).skills
        : [];
    return overlaySkills(base, [projectSkillsDir, ...extraSkillPaths], { cwd: workspace, agentDir });
  }

  function listSkills(extraSkillPaths: string[] = []): SkillInfo[] {
    const skills = loadEffectiveSkills(extraSkillPaths);
    return skills
      .map((s) => ({
        name: s.name,
        description: s.description ?? "",
        source: detectSkillSource(s.filePath),
        filePath: s.filePath,
        enabled: !disabledSkills.has(s.name),
        disableModelInvocation: Boolean(s.disableModelInvocation),
      }))
      .sort((a, b) => {
        if (a.source !== b.source) return a.source === "project" ? -1 : b.source === "project" ? 1 : 0;
        return a.name.localeCompare(b.name);
      });
  }

  function listSkillsInDir(dir: string): SkillInfo[] {
    if (!dir || !existsSync(dir)) return [];
    const { skills } = loadSkills({ cwd: workspace, agentDir, skillPaths: [dir], includeDefaults: false });
    return skills
      .map((s) => ({
        name: s.name,
        description: s.description ?? "",
        source: "other" as const,
        filePath: s.filePath,
        enabled: !disabledSkills.has(s.name),
        disableModelInvocation: Boolean(s.disableModelInvocation),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function readSkill(name: string, extraSkillPaths: string[] = []): SkillDetail | null {
    const info = listSkills(extraSkillPaths).find((s) => s.name === name);
    if (!info) return null;
    let content = "";
    try {
      content = readFileSync(info.filePath, "utf8");
    } catch {
      content = "";
    }
    return { ...info, content };
  }

  // ---- page-side skill management (ADR-018) ------------------------------

  function skillScopeDir(scope: SkillScope): string {
    return scope === "project" ? projectSkillsDir : globalSkillsDir;
  }

  /** Root directory owning a managed skill file. */
  function managedSkillRoot(source: SkillInfo["source"], filePath: string): string | null {
    if (source !== "project" && source !== "global") return null;
    const root = skillScopeDir(source);
    return isWithinDir(root, filePath) ? root : null;
  }

  function skillScopeLabel(source: SkillInfo["source"]): string {
    return source === "project"
      ? "项目级"
      : source === "global"
        ? "用户级"
        : source === "scenario"
          ? "场景级"
          : "其他来源";
  }

  function createSkill(input: CreateSkillInput): SkillDetail {
    const name = input.name.trim();
    const description = input.description.trim();
    if (!isValidSkillName(name)) {
      throw new KernelInputError(`技能名 "${name}" 不合法：仅支持小写字母、数字与连字符（≤64 字符）`);
    }
    if (!description) throw new KernelInputError("description 不能为空");
    if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
      throw new KernelInputError(`description 不能超过 ${MAX_SKILL_DESCRIPTION_LENGTH} 个字符`);
    }
    const existing = listSkills().find((s) => s.name === name);
    if (existing) throw new KernelInputError(`技能已存在：${name}（${skillScopeLabel(existing.source)}）`);
    const dir = skillDirFor(skillScopeDir(input.scope), name);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "SKILL.md"), buildSkillMarkdown(name, description, input.content), "utf8");
    } catch (err) {
      throw new KernelInputError(`写入技能失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const detail = readSkill(name);
    if (!detail) throw new KernelInputError("技能文件已写入，但未能加载：请检查 SKILL.md 的 frontmatter（name / description）");
    return detail;
  }

  function updateSkillContent(name: string, content: string): SkillDetail {
    const info = listSkills().find((s) => s.name === name);
    if (!info) throw new KernelInputError(`技能不存在：${name}`, "not_found");
    if (info.source !== "project" && info.source !== "global") throw new KernelInputError("只能编辑项目级或用户级的技能");
    const normalized = content.replace(/\r\n/g, "\n");
    let parsed: ReturnType<typeof parseSkillMarkdown>;
    try {
      parsed = parseSkillMarkdown(normalized);
    } catch (err) {
      throw new KernelInputError(err instanceof Error ? err.message : String(err));
    }
    if (!parsed.name || parsed.name !== name) {
      throw new KernelInputError(`SKILL.md frontmatter 的 name 必须是 "${name}"`);
    }
    try {
      writeFileSync(info.filePath, normalized.endsWith("\n") ? normalized : `${normalized}\n`, "utf8");
    } catch (err) {
      throw new KernelInputError(`保存技能失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const detail = readSkill(name);
    if (!detail) throw new KernelInputError("技能内容已保存，但未能加载：请检查 SKILL.md 的 frontmatter");
    return detail;
  }

  function deleteSkill(name: string): void {
    const info = listSkills().find((s) => s.name === name);
    if (!info) throw new KernelInputError(`技能不存在：${name}`, "not_found");
    if (info.source !== "project" && info.source !== "global") throw new KernelInputError("只能删除项目级或用户级的技能");
    const file = path.resolve(info.filePath);
    const root = managedSkillRoot(info.source, file);
    if (!root) throw new KernelInputError("技能路径不在可管理目录内");
    const dir = path.dirname(file);
    try {
      if (dir === root) rmSync(file, { force: true });
      else rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      throw new KernelInputError(`删除技能失败：${err instanceof Error ? err.message : String(err)}`);
    }
    disabledSkills.delete(name);
  }

  function uploadSkills(input: UploadSkillsInput): UploadSkillsResult {
    let groups: ReturnType<typeof planSkillUploads>;
    try {
      groups = planSkillUploads(decodeSkillUpload(input));
    } catch (err) {
      throw new KernelInputError(err instanceof Error ? err.message : String(err));
    }
    const scopeDir = skillScopeDir(input.scope);
    const existing = listSkills();
    for (const group of groups) {
      const match = existing.find((s) => s.name === group.name);
      if (!match) continue;
      if (match.source !== input.scope) {
        throw new KernelInputError(
          `技能 "${group.name}" 已存在于${skillScopeLabel(match.source)}，不能上传到${input.scope === "project" ? "项目级" : "用户级"}作用域`,
        );
      }
      if (!input.overwrite) throw new KernelInputError(`技能已存在：${group.name}（勾选「同名时覆盖」后可替换）`);
    }
    const overwritten: string[] = [];
    for (const group of groups) {
      const targetDir = skillDirFor(scopeDir, group.name);
      mkdirSync(scopeDir, { recursive: true });
      const tmpDir = path.join(scopeDir, `.upload-${group.name}-${crypto.randomBytes(4).toString("hex")}`);
      try {
        mkdirSync(tmpDir, { recursive: true });
        for (const file of group.files) {
          const dest = path.resolve(tmpDir, file.path);
          if (dest !== tmpDir && !dest.startsWith(tmpDir + path.sep)) {
            throw new KernelInputError(`文件路径不合法：${file.path}`);
          }
          mkdirSync(path.dirname(dest), { recursive: true });
          writeFileSync(dest, file.data);
        }
        const previous = existing.find((s) => s.name === group.name && s.source === input.scope);
        if (previous) {
          const oldFile = path.resolve(previous.filePath);
          const oldRoot = managedSkillRoot(input.scope, oldFile);
          if (!oldRoot) throw new KernelInputError(`技能路径不在可管理目录内：${group.name}`);
          const oldDir = path.dirname(oldFile);
          if (oldDir === oldRoot) rmSync(oldFile, { force: true });
          else rmSync(oldDir, { recursive: true, force: true });
          overwritten.push(group.name);
        }
        if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
        renameSync(tmpDir, targetDir);
      } catch (err) {
        rmSync(tmpDir, { recursive: true, force: true });
        if (err instanceof KernelInputError) throw err;
        throw new KernelInputError(`上传技能 "${group.name}" 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const after = listSkills();
    return {
      skills: groups.map((g) => after.find((s) => s.name === g.name)).filter((s): s is SkillInfo => Boolean(s)),
      overwritten,
    };
  }

  async function readSessionScenarioId(file: string): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return null;
    }
    let scenarioId: string | null = null;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type === "custom" && entry.customType === SCENARIO_CUSTOM_TYPE) {
          const data = entry.data as Record<string, unknown> | undefined;
          if (data && typeof data.scenarioId === "string" && data.scenarioId) scenarioId = data.scenarioId;
        }
      } catch {
        // ignore malformed lines
      }
    }
    return scenarioId;
  }

  async function readSessionSource(file: string): Promise<SessionSource | "unknown"> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return "unknown";
    }
    let source: SessionSource | "unknown" = "unknown";
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type === "custom" && entry.customType === SESSION_SOURCE_CUSTOM_TYPE) {
          const data = entry.data as Record<string, unknown> | undefined;
          if (data && (data.source === "web" || data.source === "api")) source = data.source;
        }
      } catch {
        // ignore malformed lines
      }
    }
    return source;
  }

  async function forkFromEntry(sourceFile: string, entryId: string): Promise<{ id: string; file: string }> {
    let raw: string;
    try {
      raw = await readFile(sourceFile, "utf8");
    } catch {
      throw new KernelInputError("源会话文件不存在或无法读取");
    }
    const records: Record<string, unknown>[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) records.push(parsed as Record<string, unknown>);
      } catch {
        // skip malformed lines
      }
    }
    const header = records.find((r) => r.type === "session");
    if (!header) throw new KernelInputError("源会话文件缺少会话头");
    const entries = records.filter((r) => r.type !== "session");
    const byId = new Map<string, Record<string, unknown>>();
    for (const e of entries) {
      if (typeof e.id === "string") byId.set(e.id, e);
    }
    const target = byId.get(entryId);
    if (!target) throw new KernelInputError(`条目不存在：${entryId}`);

    // Walk parent links from the target back to the root to get the branch prefix.
    const pathEntries: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cur: Record<string, unknown> | undefined = target;
    while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
      seen.add(cur.id);
      pathEntries.push(cur);
      const parentId: string | null = typeof cur.parentId === "string" ? cur.parentId : null;
      cur = parentId ? byId.get(parentId) : undefined;
    }
    pathEntries.reverse();
    const included = new Set(pathEntries.map((e) => e.id as string));

    // If the cut falls on an assistant tool call, keep its trailing tool results so the fork is valid.
    const trailing: Record<string, unknown>[] = [];
    const targetIndex = entries.indexOf(target);
    let lastId = target.id as string;
    for (let i = targetIndex + 1; i < entries.length; i++) {
      const e = entries[i];
      const msg = e.message as Record<string, unknown> | undefined;
      if (e.type === "message" && msg?.role === "toolResult" && e.parentId === lastId) {
        trailing.push(e);
        included.add(e.id as string);
        lastId = e.id as string;
      } else if (!included.has(e.id as string)) {
        break;
      }
    }

    const newId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const fileTimestamp = timestamp.replace(/[:.]/g, "-");
    const newFile = path.join(sessionsDir, `${fileTimestamp}_${newId}.jsonl`);
    const newHeader = {
      type: "session",
      version: typeof header.version === "number" ? header.version : CURRENT_SESSION_VERSION,
      id: newId,
      timestamp,
      cwd: workspace,
      parentSession: sourceFile,
    };
    const lines = [JSON.stringify(newHeader), ...pathEntries.map((e) => JSON.stringify(e)), ...trailing.map((e) => JSON.stringify(e))];
    await writeFile(newFile, `${lines.join("\n")}\n`, { encoding: "utf8", flag: "wx" });
    return { id: newId, file: newFile };
  }

  return {
    workspace,
    workspaceId,
    agentHome,
    agentDir,
    sessionsDir,
    get models(): ModelInfo[] {
      return models;
    },
    get defaultModel(): string | null {
      return defaultModel;
    },

    hasModel(ref: string): boolean {
      return Boolean(resolveModel(ref));
    },

    async refreshModels(): Promise<void> {
      await modelRuntime.refresh({ allowNetwork: false });
      await recomputeModelState();
    },

    async validateModelsJson(content: string): Promise<string | null> {
      const tmp = path.join(agentDir, `.models-validate-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
      try {
        writeFileSync(tmp, content, "utf8");
        const probe = await ModelRuntime.create({
          modelsPath: tmp,
          authPath: path.join(agentDir, ".models-validate-auth.json"),
          modelsStorePath: path.join(agentDir, ".models-validate-store.json"),
          refreshOnCreate: false,
          allowModelNetwork: false,
        });
        try {
          const error = probe.getError() ?? null;
          return error ? error.split(tmp).join(modelsPath) : null;
        } finally {
          await probe.dispose();
        }
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        rmSync(tmp, { force: true });
      }
    },

    isBuiltinProvider(id: string): boolean {
      return builtinProviderIds.has(id);
    },

    getBuiltinProviderIds(): string[] {
      return [...builtinProviderIds];
    },

    isBuiltinModel(ref: string): boolean {
      return builtinModelRefs.has(ref);
    },

    getModelRecords(refs: Array<{ provider: string; id: string }>): KernelModelRecord[] {
      const out: KernelModelRecord[] = [];
      for (const ref of refs) {
        const model = modelRuntime.getModel(ref.provider, ref.id);
        if (model) out.push(toModelRecord(model));
      }
      return out;
    },

    getProviderAuth(providerId: string): KernelProviderAuth {
      const status = modelRuntime.getProviderAuthStatus(providerId);
      return { configured: Boolean(status.configured), ...(status.source ? { source: status.source } : {}) };
    },

    getProviderEndpointDefaults(providerId: string): { baseUrl: string | null; api: string | null } {
      const provider = modelRuntime.getProvider(providerId);
      const first = modelRuntime.getModels(providerId)[0] as { api?: string } | undefined;
      const apis = (provider as { chatApis?: readonly string[] } | undefined)?.chatApis;
      return { baseUrl: provider?.baseUrl ?? null, api: first?.api ?? apis?.[0] ?? null };
    },

    async resolveProviderAuth(providerId: string): Promise<{ apiKey?: string; headers?: Record<string, string>; baseUrl?: string; source?: string } | null> {
      try {
        const result = await modelRuntime.getAuth(providerId);
        if (!result) return null;
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(result.auth.headers ?? {})) {
          if (typeof value === "string") headers[key] = value;
          else if (value !== null && value !== undefined) headers[key] = String(value);
        }
        return {
          ...(result.auth.apiKey ? { apiKey: result.auth.apiKey } : {}),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(result.auth.baseUrl ? { baseUrl: result.auth.baseUrl } : {}),
          ...(result.source ? { source: result.source } : {}),
        };
      } catch {
        return null;
      }
    },

    getModelRuntimeError(): string | null {
      return modelRuntime.getError() ?? null;
    },

    async createSession(input: KernelCreateSessionInput): Promise<KernelSession> {
      const ref = input.model ?? defaultModel;
      let model: ReturnType<typeof resolveModel> = undefined;
      if (ref) {
        model = resolveModel(ref);
        if (!model) throw new Error(`Model not found: ${ref}`);
      }

      const sessionManager = input.sessionFile
        ? SessionManager.open(input.sessionFile, sessionsDir)
        : SessionManager.create(workspace, sessionsDir);
      const scenario = input.scenario ?? null;
      if (!input.sessionFile && scenario) {
        try {
          sessionManager.appendCustomEntry(SCENARIO_CUSTOM_TYPE, { scenarioId: scenario.id });
        } catch {
          // best-effort marker: the live session still uses the scenario config
        }
      }
      if (!input.sessionFile && input.source) {
        try {
          sessionManager.appendCustomEntry(SESSION_SOURCE_CUSTOM_TYPE, { source: input.source });
        } catch {
          // best-effort marker: unknown source means no policy-based collection
        }
      }
      const scenarioSkillDir = scenario?.skillDir && existsSync(scenario.skillDir) ? scenario.skillDir : null;
      const scenarioSkills = scenario?.skills ? new Set(scenario.skills) : null;
      const settingsManager = SettingsManager.create(workspace, agentDir);
      const hooks = input.hooks;
      let sessionId = "";
      const experienceState = createKernelExperienceRunState();
      const deliverExperience = (info: KernelExperienceDelivery): void => {
        const experience = hooks.experience;
        if (!experience || !sessionId) return;
        try {
          experience.delivered({ sessionId, ...info });
        } catch {
          // Experience bookkeeping must never break chat.
        }
      };
      const onExperienceDraft = (draft: SessionEventInput): void => {
        if (!hooks.experience) return;
        try {
          applyKernelExperienceDraft(experienceState, draft, deliverExperience);
        } catch {
          // Experience bookkeeping must never break chat.
        }
      };

      const gateFactory = (pi: ExtensionAPI): void => {
        pi.on("before_agent_start", async (event) => {
          const parts = [
            readActivePromptSnippets(),
            scenario?.systemPrompt?.trim() ?? "",
            readPromptSnippets(scenario?.promptsDir),
          ].filter((text) => text.length > 0);
          if (parts.length === 0) return undefined;
          const appendix = parts.join("\n\n");
          const base = typeof (event as { systemPrompt?: unknown }).systemPrompt === "string" ? (event as { systemPrompt: string }).systemPrompt : "";
          return { systemPrompt: base ? `${base}\n\n${appendix}` : appendix };
        });
        pi.on("tool_call", async (event) => {
          let decision: KernelGateDecision;
          try {
            decision = await hooks.gate(sessionId, {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
            });
          } catch {
            return { block: true, reason: "Permission check failed" };
          }
          if (!decision.allow) {
            return { block: true, reason: decision.reason ?? "Permission denied by user" };
          }
          return undefined;
        });
        pi.on("session_start", async () => {
          mcp.bindSession(pi, scenario?.mcpServers ?? null);
        });
        pi.on("session_shutdown", async () => {
          mcp.detachSession(pi);
        });
        const memory = hooks.memory;
        const experience = hooks.experience;
        if (memory) {
          const scenarioName = scenario?.name ?? scenario?.id ?? null;
          pi.registerTool(createMemoryWriteTool(memory, () => sessionId, scenarioName));
          pi.registerTool(createMemorySearchTool(memory, () => sessionId, scenarioName));
          pi.registerTool(createMemoryReadTool(memory, () => sessionId));
        }
        if (memory || experience) {
          pi.on("context", async (event) => {
            try {
              const runId = state.currentRunId || `run_${state.runSeq}`;
              const ordinal = nextModelRequestOrdinal(experienceState);
              const modelInfo = session.model as { contextWindow?: unknown; maxTokens?: unknown } | undefined;
              const remainingInputTokens = modelInfo
                ? remainingInputTokensForRequest({
                    contextWindow: typeof modelInfo.contextWindow === "number" ? modelInfo.contextWindow : 0,
                    maxOutputTokens: typeof modelInfo.maxTokens === "number" ? modelInfo.maxTokens : null,
                    messages: stripRepriseInjectedMessages(event.messages),
                  })
                : null;
              const result = await buildLiveContextMessages({
                messages: event.messages,
                sessionId,
                runId,
                ordinal,
                ...(memory ? { memory } : {}),
                ...(experience ? { experience } : {}),
                remainingInputTokens,
              });
              recordKernelExperiencePrepared(experienceState, runId, ordinal, result.prepared);
              if (!result.changed) return undefined;
              return { messages: result.messages } as ContextEventResult;
            } catch {
              // Experience / context assembly failures degrade to the plain request.
              return undefined;
            }
          });
        }
      };

      // Project-level runtime data lives under $AGENT_HOME/workspaces/<workspaceId>/ (skills, MCP
      // config); the workspace is never used for app-managed .pi/ resources (project trust disabled).
      const additionalSkillPaths = [projectSkillsDir, scenarioSkillDir].filter(
        (p): p is string => typeof p === "string" && p.length > 0 && existsSync(p),
      );
      const resourceLoader = new DefaultResourceLoader({
        cwd: workspace,
        agentDir,
        settingsManager,
        extensionFactories: [gateFactory],
        ...(additionalSkillPaths.length > 0 ? { additionalSkillPaths } : {}),
        skillsOverride: (base) => {
          const merged = overlaySkills(base.skills, [projectSkillsDir, scenarioSkillDir], { cwd: workspace, agentDir });
          return {
            skills: merged.filter((s) => {
              if (disabledSkills.has(s.name)) return false;
              if (scenarioSkills && !scenarioSkills.has(s.name)) return false;
              return true;
            }),
            diagnostics: base.diagnostics,
          };
        },
      });
      // ADR-001 A6 / ADR-021: do not trust project-local .pi/ resources (skills, extensions,
      // prompts, SYSTEM.md, settings.json) — everything project-scoped lives in $AGENT_HOME.
      await resourceLoader.reload({ resolveProjectTrust: async () => false });

      const created = await createAgentSession({
        cwd: workspace,
        agentDir,
        model,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
      });
      const session = created.session;
      sessionId = session.sessionId;

      const state: MapState = {
        messageSeq: 0,
        currentMessageId: "",
        runSeq: maxPersistedRunSeq(sessionManager.getEntries()),
        currentRunId: "",
        toolStarts: new Map(),
        lastUsage: null,
        lastError: null,
        getModelLabel: () => (session.model ? `${session.model.provider}/${session.model.id}` : ref ?? null),
        getUsage: () => readUsage(session),
        onUserMessage: (text) => hooks.onUserMessage?.(session.sessionId, text),
      };
      const emit = (draft: SessionEventInput) => hooks.emit(session.sessionId, draft);
      const unsubscribe = session.subscribe((event) => {
        let extra: { replyEntryId?: string } | undefined;
        if (event.type === "agent_settled") {
          const aborted = Boolean((event as { aborted?: unknown }).aborted);
          const stopReason = aborted ? "aborted" : state.lastError ? "error" : "completed";
          if (stopReason === "completed") {
            const replyEntryId = lastCompletedReplyEntryId(sessionManager.getEntries());
            if (replyEntryId) {
              try {
                sessionManager.appendCustomEntry(FEEDBACK_RUN_ENTRY_CUSTOM_TYPE, {
                  runId: state.currentRunId,
                  entryId: replyEntryId,
                });
                extra = { replyEntryId };
              } catch {
                // Persisting the stable feedback reference is best-effort; never break the chat run.
              }
            }
          }
        }
        mapSessionEvent(
          event,
          (draft) => {
            onExperienceDraft(draft);
            emit(draft);
          },
          state,
          extra,
        );
      });
      await session.bindExtensions({});

      return {
        id: session.sessionId,
        file: session.sessionFile,
        get modelLabel() {
          return session.model ? `${session.model.provider}/${session.model.id}` : ref ?? null;
        },
        get sessionName() {
          return session.sessionName ?? null;
        },
        get supportsImages() {
          const input = (session.model as { input?: unknown } | undefined)?.input;
          return Array.isArray(input) && input.includes("image");
        },
        prompt: (text: string, images?: KernelImageInput[]) =>
          session.prompt(text, images && images.length > 0 ? { images: toPiImages(images) } : undefined),
        steer: (text: string, images?: KernelImageInput[]) =>
          session.steer(text, images && images.length > 0 ? toPiImages(images) : undefined),
        followUp: (text: string, images?: KernelImageInput[]) =>
          session.followUp(text, images && images.length > 0 ? toPiImages(images) : undefined),
        clearQueue: () => {
          session.clearQueue();
        },
        abort: async () => {
          await session.abort();
        },
        setModel: async (nextRef: string) => {
          const next = resolveModel(nextRef);
          if (!next) throw new Error(`Model not found: ${nextRef}`);
          await session.setModel(next);
        },
        setTitle: (title: string) => {
          session.setSessionName(title);
        },
        compact: async (instructions?: string) => {
          const result = await session.compact(instructions);
          return {
            summary: result.summary,
            tokensBefore: result.tokensBefore,
            ...(typeof result.estimatedTokensAfter === "number" ? { tokensAfter: result.estimatedTokensAfter } : {}),
          };
        },
        reload: async () => {
          await session.reload();
        },
        getUsage: () => readUsage(session),
        dispose: () => {
          unsubscribe();
          if (hooks.experience && experienceState.prepared.size > 0) {
            try {
              flushKernelExperiencePending(experienceState, deliverExperience);
            } catch {
              // Experience bookkeeping must never break chat.
            }
          }
          session.dispose();
        },
      };
    },

    async listSessions(): Promise<KernelSessionMeta[]> {
      const infos = await SessionManager.list(workspace, sessionsDir);
      return infos.map((info) => {
        const title = info.name ?? (info.firstMessage ? truncate(info.firstMessage, 60) : null);
        return {
          id: info.id,
          file: info.path,
          title,
          createdAt: info.created.getTime(),
          updatedAt: info.modified.getTime(),
          model: null,
          messageCount: info.messageCount,
        };
      });
    },

    async findSessionFile(id: string): Promise<string | undefined> {
      return SessionManager.findById(workspace, id, sessionsDir);
    },

    async listArchivedSessions(): Promise<KernelSessionMeta[]> {
      const infos = await SessionManager.list(workspace, path.join(sessionsDir, "archive"));
      return infos.map((info) => {
        const title = info.name ?? (info.firstMessage ? truncate(info.firstMessage, 60) : null);
        return {
          id: info.id,
          file: info.path,
          title,
          createdAt: info.created.getTime(),
          updatedAt: info.modified.getTime(),
          model: null,
          messageCount: info.messageCount,
        };
      });
    },

    async findArchivedSessionFile(id: string): Promise<string | undefined> {
      return SessionManager.findById(workspace, id, path.join(sessionsDir, "archive"));
    },

    forkFromEntry,
    readSessionScenarioId,
    readSessionSource,

    listSkills,
    listSkillsInDir,
    readSkill,
    disabledSkillNames(): string[] {
      return [...disabledSkills].sort();
    },
    setSkillEnabled(name: string, enabled: boolean): boolean {
      const exists = listSkills().some((s) => s.name === name);
      if (!exists) return false;
      if (enabled) disabledSkills.delete(name);
      else disabledSkills.add(name);
      return true;
    },
    createSkill,
    updateSkillContent,
    deleteSkill,
    uploadSkills,

    getMcpStatus: toMcpStatus,

    async setMcpEnabled(name: string, enabled: boolean): Promise<McpStatus> {
      await mcp.setEnabled(name, enabled);
      return toMcpStatus();
    },

    async createMcpServer(input: CreateMcpServerInput): Promise<void> {
      await mcp.createServer(input);
    },

    async updateMcpServer(name: string, input: McpServerConfigInput): Promise<void> {
      await mcp.updateServer(name, input);
    },

    async deleteMcpServer(name: string): Promise<void> {
      await mcp.removeServer(name);
    },

    async probeMcpServer(input: McpProbeInput): Promise<McpProbeResult> {
      return mcp.probe(input);
    },

    async reconnectMcp(name: string): Promise<McpStatus> {
      await mcp.reconnect(name);
      return toMcpStatus();
    },

    async reloadMcp(): Promise<void> {
      await mcp.reload();
    },

    async prepareMcpForRequest(headers: Record<string, string>): Promise<void> {
      await mcp.prepareForRequest(headers);
    },

    async runIsolated(input: KernelIsolatedRunInput): Promise<KernelIsolatedRunResult> {
      if (input.signal?.aborted) {
        return { stopReason: "aborted", error: "评测已取消", finalText: "", toolCalls: [] };
      }
      const sandbox = path.resolve(input.workspace);
      const isolateSessionsDir = path.resolve(input.sessionsDir);
      mkdirSync(sandbox, { recursive: true });
      mkdirSync(isolateSessionsDir, { recursive: true });
      const ref = input.model ?? defaultModel;
      const model = ref ? resolveModel(ref) : undefined;
      if (ref && !model) throw new Error(`Model not found: ${ref}`);
      const promptAppend = input.promptAppend?.trim() ?? "";
      const scenarioSkills = input.scenarioSkills ? new Set(input.scenarioSkills) : null;
      const scenarioSkillDir =
        input.scenarioSkillDir && existsSync(input.scenarioSkillDir) ? input.scenarioSkillDir : null;
      // Offline MCP replay (ADR-013): recorded results are served by stub tools; live MCP is never connected here.
      const replay = input.mcpReplay && input.mcpReplay.length > 0 ? new McpReplaySession(input.mcpReplay) : null;
      const replaySpecs = replay ? replay.toolSpecs() : [];
      const replayOutcomes = new Map<string, { exact: boolean; isError: boolean }>();
      const contextBlocks = (input.contextBlocks ?? []).filter(
        (block): block is { kind: "experience"; text: string } =>
          Boolean(block) && block.kind === "experience" && typeof block.text === "string" && block.text.length > 0,
      );
      let isolatedRunId = "isolated";
      const isolatedFactory = (pi: ExtensionAPI): void => {
        if (promptAppend) {
          pi.on("before_agent_start", async (event) => {
            const base =
              typeof (event as { systemPrompt?: unknown }).systemPrompt === "string" ? (event as { systemPrompt: string }).systemPrompt : "";
            return { systemPrompt: base ? `${base}\n\n${promptAppend}` : promptAppend };
          });
        }
        for (const spec of replaySpecs) {
          const dispatcher = replay!;
          pi.registerTool({
            name: spec.tool,
            label: `离线回放 ${spec.tool}`,
            description: spec.description,
            parameters: spec.parameters,
            exposure: "direct",
            async execute(toolCallId: string, params: unknown) {
              const result = dispatcher.call(spec.tool, params);
              replayOutcomes.set(toolCallId, { exact: result.exact, isError: result.isError });
              return {
                content: [{ type: "text", text: result.text }],
                details: { replay: true, tool: spec.tool, matched: result.matched },
                ...(result.isError ? { isError: true } : {}),
              };
            },
          } as unknown as ToolDefinition);
        }
        // M8 C03: explicit frozen context blocks for experiments — temporary
        // marked user messages, appended per request, never persisted.
        if (contextBlocks.length > 0) {
          pi.on("context", async (event) => {
            try {
              const cleaned = stripRepriseInjectedMessages(event.messages);
              const injected = contextBlocks.map((block, index) =>
                createInjectedMessage(
                  { kind: block.kind, runId: isolatedRunId, ordinal: 1, preparedRef: `isolated:${index}` },
                  block.text,
                ),
              );
              return { messages: [...cleaned, ...injected] } as ContextEventResult;
            } catch {
              return undefined;
            }
          });
        }
        // Sandbox evaluation: every tool is allowed, no permission round-trips, no live MCP/memory tools.
        pi.on("tool_call", async () => undefined);
      };
      const settingsManager = SettingsManager.create(sandbox, agentDir);
      // Sandbox skills (baseline snapshot + candidate) live in <sandbox>/skills; project trust is
      // off so no .pi/ resources are read from the sandbox or the real workspace.
      const sandboxSkillsDir = path.join(sandbox, "skills");
      const isolatedSkillPaths = [sandboxSkillsDir, scenarioSkillDir].filter(
        (p): p is string => typeof p === "string" && p.length > 0 && existsSync(p),
      );
      const resourceLoader = new DefaultResourceLoader({
        cwd: sandbox,
        agentDir,
        settingsManager,
        extensionFactories: [isolatedFactory],
        ...(isolatedSkillPaths.length > 0 ? { additionalSkillPaths: isolatedSkillPaths } : {}),
        skillsOverride: (base) => {
          // Candidate skills in <sandbox>/skills must shadow same-named user/scenario skills.
          const merged = overlaySkills(base.skills, [scenarioSkillDir, sandboxSkillsDir], { cwd: sandbox, agentDir });
          return {
            skills: merged.filter((s) => {
              if (disabledSkills.has(s.name)) return false;
              if (scenarioSkills && !scenarioSkills.has(s.name)) return false;
              return true;
            }),
            diagnostics: base.diagnostics,
          };
        },
      });
      await resourceLoader.reload({ resolveProjectTrust: async () => false });
      const sessionManager = SessionManager.create(sandbox, isolateSessionsDir);
      const created = await createAgentSession({
        cwd: sandbox,
        agentDir,
        model,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
      });
      const session = created.session;
      const state: MapState = {
        messageSeq: 0,
        currentMessageId: "",
        runSeq: 0,
        currentRunId: "",
        toolStarts: new Map(),
        lastUsage: null,
        lastError: null,
        getModelLabel: () => (model ? `${model.provider}/${model.id}` : ref ?? null),
        getUsage: () => readUsage(session),
      };
      let finalText = "";
      const toolCalls: KernelIsolatedToolCall[] = [];
      const byCallId = new Map<string, KernelIsolatedToolCall>();
      let stopReason: KernelIsolatedRunResult["stopReason"] = "completed";
      let runError: string | undefined;
      let sawRunCompleted = false;
      let modelRequestCount = 0;
      const emit = (_sid: string, draft: SessionEventInput) => {
        if (draft.type === "run.started") isolatedRunId = draft.payload.runId;
        if (draft.type === "message.completed") {
          modelRequestCount += 1;
          const blocks = draft.payload.blocks;
          const text = blocks
            .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("");
          if (text.trim()) finalText = text;
        } else if (draft.type === "tool.started") {
          const call: KernelIsolatedToolCall = {
            name: draft.payload.tool,
            args: draft.payload.args,
            verifiedResult: false,
            content: "",
            isError: false,
          };
          toolCalls.push(call);
          byCallId.set(draft.payload.callId, call);
        } else if (draft.type === "tool.completed") {
          const call = byCallId.get(draft.payload.callId);
          if (call) {
            const outcome = replayOutcomes.get(draft.payload.callId);
            call.verifiedResult = outcome?.exact ?? true;
            call.content = draft.payload.content;
            call.isError = draft.payload.isError || Boolean(outcome?.isError);
          } else {
            toolCalls.push({
              name: draft.payload.tool,
              args: undefined,
              verifiedResult: false,
              content: draft.payload.content,
              isError: draft.payload.isError,
            });
          }
        } else if (draft.type === "run.completed") {
          sawRunCompleted = true;
          stopReason = draft.payload.stopReason;
          runError = draft.payload.error?.message;
        }
      };
      const unsubscribe = session.subscribe((event) => mapSessionEvent(event, (draft) => emit(session.sessionId, draft), state));
      await session.bindExtensions({});
      const timeoutMs = input.timeoutMs ?? 180_000;
      let timedOut = false;
      let abortedBySignal = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (abortedBySignal) return;
        abortedBySignal = true;
        void session.abort().catch(() => {});
      };
      if (input.signal) {
        if (input.signal.aborted) onAbort();
        else input.signal.addEventListener("abort", onAbort, { once: true });
      }
      const promptPromise = session.prompt(input.prompt).catch((err) => {
        if (!timedOut && !abortedBySignal) {
          stopReason = "error";
          runError = err instanceof Error ? err.message : String(err);
        }
      });
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      });
      let resolveAbort: (() => void) | undefined;
      const abortPromise = new Promise<void>((resolve) => {
        if (!input.signal) return;
        if (input.signal.aborted) {
          resolve();
          return;
        }
        resolveAbort = () => resolve();
        input.signal.addEventListener("abort", resolveAbort, { once: true });
      });
      let usageInfo: ReturnType<typeof readUsage> = null;
      try {
        await Promise.race([promptPromise, timeoutPromise, abortPromise]);
        if (timedOut) {
          await session.abort().catch(() => {});
          await Promise.race([promptPromise, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
        } else if (abortedBySignal) {
          await Promise.race([promptPromise, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
        } else {
          for (let i = 0; i < 20 && !sawRunCompleted; i++) {
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
          }
        }
      } finally {
        if (timer) clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        if (resolveAbort) input.signal?.removeEventListener("abort", resolveAbort);
        unsubscribe();
        usageInfo = readUsage(session);
        try {
          session.dispose();
        } catch {
          // already disposed
        }
      }
      if (timedOut) {
        stopReason = "timeout";
        runError = `评测任务超时（${timeoutMs}ms）`;
      } else if (abortedBySignal) {
        stopReason = "aborted";
        runError = "评测已取消";
      }
      const result: KernelIsolatedRunResult = { stopReason, finalText, toolCalls, modelRequests: modelRequestCount };
      if (replay) result.replay = replay.stats();
      if (usageInfo) {
        result.usage = {
          ...(usageInfo.inputTokens !== undefined ? { inputTokens: usageInfo.inputTokens } : {}),
          ...(usageInfo.outputTokens !== undefined ? { outputTokens: usageInfo.outputTokens } : {}),
          ...(usageInfo.totalTokens !== undefined ? { totalTokens: usageInfo.totalTokens } : {}),
          ...(usageInfo.cost !== undefined ? { cost: usageInfo.cost } : {}),
        };
      }
      if (runError) result.error = runError;
      return result;
    },

    async dispose(): Promise<void> {
      await mcp.dispose();
      // ModelRuntime keeps no long-lived handles that need explicit closing in 1.12.0.
    },
  };
}
