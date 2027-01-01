// ---------------------------------------------------------------------------
// Lightweight asynchronous Runs API (ADR-008) — coexists with /v1/chat/completions:
//   POST /v1/runs                 create a run, returns immediately (202)
//   GET  /v1/runs                 list runs (filter by conversation_id / status)
//   GET  /v1/runs/:id             poll run status / output / usage
//   POST /v1/runs/:id/cancel      abort an in-flight run (idempotent on terminal runs)
//   GET  /v1/runs/:id/events      SSE event stream (replayable via Last-Event-ID / ?after=)
// Runs are persisted under $AGENT_HOME/api/runs/<runId>.json and map onto
// ordinary runtime sessions (conversation_id = sessionId).
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { CreateOpenAiRunInputSchema, parseJsonSafe } from "@reprise-lab/protocol";
import type {
  AgentService,
  CreateOpenAiRunInput,
  ImageAttachmentRef,
  OpenAiPermissionMode,
  OpenAiRun,
  OpenAiRunStatus,
  SessionEvent,
  SessionSnapshot,
  Subscription,
  UsageInfo,
} from "@reprise-lab/runtime";
import {
  captureRequestHeaders,
  checkModelImageSupport,
  deltaUsage,
  firstHeader,
  mapRuntimeError,
  parsePromptFromMessages,
  resolveModel,
  resolvePromptImages,
  resolveRequestedScenario,
  sendOpenAiError,
  storeOpenAiImages,
  validateOpenAiImages,
  type OpenAiImageInput,
  type ResolvedModel,
} from "./openai.js";

export class OpenAiHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly code: string,
    message: string,
    public readonly param?: string,
  ) {
    super(message);
    this.name = "OpenAiHttpError";
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function cloneRun(run: OpenAiRun): OpenAiRun {
  return JSON.parse(JSON.stringify(run)) as OpenAiRun;
}

function isTerminalStatus(status: OpenAiRunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface RunBufferedEvent {
  seq: number;
  event: string;
  data: unknown;
}

interface ActiveRunState {
  conversationId: string;
  permissionMode: OpenAiPermissionMode;
  beforeUsage: UsageInfo | null;
  parts: string[];
  completedIds: Set<string>;
  emittedByMsg: Map<string, string>;
  seenTextMessages: Set<string>;
  toolByCallId: Map<string, { name: string; isError: boolean }>;
  toolCalls: Array<{ name: string; isError: boolean }>;
  subscription: Subscription | null;
  started: boolean;
  cancelRequested: boolean;
  doneResolve: (() => void) | null;
}

const MAX_BUFFERED_EVENTS = 5000;

export class OpenAiRunManager {
  private dir = "";
  private readonly runs = new Map<string, OpenAiRun>();
  private readonly order = new Map<string, number>();
  private orderSeq = 0;
  private readonly buffers = new Map<string, RunBufferedEvent[]>();
  private readonly subscribers = new Map<string, Set<(entry: RunBufferedEvent) => void>>();
  private readonly active = new Map<string, ActiveRunState>();
  private readonly terminals = new Map<string, Promise<void>>();

  constructor(private readonly runtime: AgentService) {}

  async init(): Promise<void> {
    const cfg = await this.runtime.getConfig();
    this.dir = path.join(cfg.agentHome, "api", "runs");
    mkdirSync(this.dir, { recursive: true });
    const now = nowSec();
    const loaded: OpenAiRun[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(this.dir, name), "utf8")) as OpenAiRun;
        if (!parsed || typeof parsed.id !== "string" || parsed.object !== "run") continue;
        if (!isTerminalStatus(parsed.status)) {
          // A previous process died while the run was active: surface it as failed.
          parsed.status = "failed";
          parsed.failed_at = now;
          parsed.completed_at = null;
          parsed.error = { message: "服务端重启，运行被中断", code: "server_restarted" };
          this.saveRun(parsed);
        }
        loaded.push(parsed);
      } catch {
        // ignore corrupt run files
      }
    }
    loaded.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    for (const run of loaded) {
      this.runs.set(run.id, run);
      this.order.set(run.id, ++this.orderSeq);
    }
  }

  private saveRun(run: OpenAiRun): void {
    if (!this.dir) return;
    const file = path.join(this.dir, `${run.id}.json`);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  }

  private recordEvent(runId: string, event: string, data: unknown): RunBufferedEvent {
    let buf = this.buffers.get(runId);
    if (!buf) {
      buf = [];
      this.buffers.set(runId, buf);
    }
    const seq = (buf[buf.length - 1]?.seq ?? 0) + 1;
    const entry: RunBufferedEvent = { seq, event, data };
    buf.push(entry);
    if (buf.length > MAX_BUFFERED_EVENTS) buf.splice(0, buf.length - MAX_BUFFERED_EVENTS);
    for (const listener of this.subscribers.get(runId) ?? []) {
      try {
        listener(entry);
      } catch {
        // subscriber errors must never break a run
      }
    }
    return entry;
  }

  subscribeReplay(
    runId: string,
    after: number,
    listener: (entry: RunBufferedEvent) => void,
  ): { replay: RunBufferedEvent[]; unsubscribe: () => void } {
    const replay = (this.buffers.get(runId) ?? []).filter((entry) => entry.seq > after);
    let set = this.subscribers.get(runId);
    if (!set) {
      set = new Set();
      this.subscribers.set(runId, set);
    }
    set.add(listener);
    return {
      replay,
      unsubscribe: () => {
        const current = this.subscribers.get(runId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) this.subscribers.delete(runId);
      },
    };
  }

  isTerminal(status: OpenAiRunStatus): boolean {
    return isTerminalStatus(status);
  }

  getRun(id: string): OpenAiRun | null {
    const run = this.runs.get(id);
    return run ? cloneRun(run) : null;
  }

  listRuns(query: { conversationId?: string; status?: string; limit?: number } = {}): OpenAiRun[] {
    const limit = query.limit && query.limit > 0 ? Math.min(200, query.limit) : 50;
    return [...this.runs.values()]
      .filter((run) => (query.conversationId ? run.conversation_id === query.conversationId : true))
      .filter((run) => (query.status ? run.status === query.status : true))
      .sort((a, b) => b.created_at - a.created_at || (this.order.get(b.id) ?? 0) - (this.order.get(a.id) ?? 0))
      .slice(0, limit)
      .map(cloneRun);
  }

  async createRun(body: CreateOpenAiRunInput, headerConv?: string, headerScenario?: string): Promise<OpenAiRun> {
    const scenarioLookup = await resolveRequestedScenario(this.runtime, body.scenario_id ?? headerScenario);
    if (!scenarioLookup.ok) {
      throw new OpenAiHttpError(
        scenarioLookup.status,
        scenarioLookup.type,
        scenarioLookup.code,
        scenarioLookup.message,
        scenarioLookup.param,
      );
    }
    const scenario = scenarioLookup.scenario;

    let prompt: string;
    let imageUrls: string[] = [];
    if (typeof body.input === "string") {
      const user = body.input.trim();
      if (!user) throw new OpenAiHttpError(400, "invalid_request_error", "invalid_messages", "input 不能为空", "input");
      const instructions = body.instructions?.trim();
      prompt = instructions ? `${instructions}\n\n---\n\n${user}` : user;
    } else {
      const messages = body.input.map((item) => (typeof item === "string" ? { role: "user", content: item } : item));
      const parsed = parsePromptFromMessages(messages, body.instructions);
      if (!parsed.ok) {
        throw new OpenAiHttpError(400, "invalid_request_error", "invalid_messages", parsed.message, "input");
      }
      prompt = parsed.prompt;
      imageUrls = parsed.imageUrls;
    }

    // ---- Phase 1: read-only validation (no session creation, model switch or attachment writes) ----
    let rawImages: OpenAiImageInput[] = [];
    if (imageUrls.length > 0) {
      const resolvedImages = await resolvePromptImages(imageUrls);
      if (!resolvedImages.ok) {
        throw new OpenAiHttpError(400, "invalid_request_error", "invalid_messages", resolvedImages.message, "input");
      }
      rawImages = resolvedImages.images;
      const validation = validateOpenAiImages(rawImages);
      if (!validation.ok) {
        throw new OpenAiHttpError(400, "invalid_request_error", "invalid_image", validation.message, "input");
      }
    }

    const requestedConv = body.conversation_id ?? body.session_id ?? body.thread_id ?? headerConv;
    let existingConversation: { conversationId: string; snapshot: SessionSnapshot; model: ResolvedModel; needsModelSwitch: boolean } | null = null;
    let newConversationModel: ResolvedModel | null = null;
    try {
      if (requestedConv) {
        const snapshot = await this.runtime.getSession(requestedConv);
        if (snapshot.runStatus !== "idle") {
          throw new OpenAiHttpError(409, "invalid_request_error", "conversation_busy", "会话正在运行，请稍后重试");
        }
        if (scenario && scenario.id !== (snapshot.info.scenarioId ?? null)) {
          throw new OpenAiHttpError(
            409,
            "invalid_request_error",
            "scenario_mismatch",
            `会话所属场景（${snapshot.info.scenarioId ?? "无"}）与请求场景（${scenario.id}）不一致`,
            "scenario_id",
          );
        }
        const resolved = await resolveModel(this.runtime, body.model ?? snapshot.info.model ?? undefined);
        if (resolved.kind === "not_found") {
          throw new OpenAiHttpError(404, "invalid_request_error", "model_not_found", `模型不存在：${body.model ?? snapshot.info.model}`, "model");
        }
        if (resolved.kind === "none") {
          throw new OpenAiHttpError(400, "invalid_request_error", "no_model_available", "没有可用模型，请先配置模型");
        }
        existingConversation = {
          conversationId: requestedConv,
          snapshot,
          model: resolved.model,
          needsModelSwitch: Boolean(snapshot.info.model && snapshot.info.model !== resolved.model.ref),
        };
      } else {
        const resolved = await resolveModel(this.runtime, body.model ?? scenario?.model ?? undefined);
        if (resolved.kind === "not_found") {
          throw new OpenAiHttpError(404, "invalid_request_error", "model_not_found", `模型不存在：${body.model ?? scenario?.model}`, "model");
        }
        if (resolved.kind === "none") {
          throw new OpenAiHttpError(400, "invalid_request_error", "no_model_available", "没有可用模型，请先配置模型");
        }
        newConversationModel = resolved.model;
      }
    } catch (err) {
      if (err instanceof OpenAiHttpError) throw err;
      const mapped = mapRuntimeError(err);
      throw new OpenAiHttpError(mapped.status, mapped.type, mapped.code, mapped.message);
    }
    const model = existingConversation ? existingConversation.model : newConversationModel!;
    const permissionMode: OpenAiPermissionMode = body.permission_mode ?? "deny_ask";
    const imageSupportError = await checkModelImageSupport(this.runtime, model, rawImages.length > 0);
    if (imageSupportError) {
      throw new OpenAiHttpError(
        imageSupportError.status,
        imageSupportError.type,
        imageSupportError.code,
        imageSupportError.message,
        imageSupportError.param,
      );
    }

    // ---- Phase 2: commit (persist attachments, create/switch session) after every check passed ----
    let imageRefs: ImageAttachmentRef[] = [];
    if (rawImages.length > 0) {
      const stored = await storeOpenAiImages(this.runtime, rawImages);
      if (!stored.ok) {
        throw new OpenAiHttpError(400, "invalid_request_error", "invalid_image", stored.message, "input");
      }
      imageRefs = stored.refs;
    }
    let conversationId: string;
    let snapshot: SessionSnapshot;
    try {
      if (existingConversation) {
        conversationId = existingConversation.conversationId;
        snapshot = existingConversation.snapshot;
        if (existingConversation.needsModelSwitch) {
          await this.runtime.send(conversationId, { type: "setModel", provider: model.provider, modelId: model.id });
          snapshot = await this.runtime.getSession(conversationId);
        }
      } else {
        const info = await this.runtime.createSession({ model: model.ref, ...(scenario ? { scenarioId: scenario.id } : {}) }, { source: "api" });
        conversationId = info.id;
        snapshot = await this.runtime.getSession(conversationId);
      }
    } catch (err) {
      if (err instanceof OpenAiHttpError) throw err;
      const mapped = mapRuntimeError(err);
      throw new OpenAiHttpError(mapped.status, mapped.type, mapped.code, mapped.message);
    }
    const run: OpenAiRun = {
      id: `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      object: "run",
      status: "queued",
      created_at: nowSec(),
      started_at: null,
      completed_at: null,
      failed_at: null,
      cancelled_at: null,
      conversation_id: conversationId,
      scenario_id: snapshot.info.scenarioId ?? null,
      model: model.responseModel,
      input: prompt,
      output: null,
      usage: null,
      error: null,
      permission_mode: permissionMode,
      tool_calls: [],
      ...(body.metadata ? { metadata: body.metadata } : {}),
    };
    this.runs.set(run.id, run);
    this.order.set(run.id, ++this.orderSeq);
    this.saveRun(run);
    this.recordEvent(run.id, "run", cloneRun(run));
    await this.startExecution(run, {
      conversationId,
      permissionMode,
      prompt,
      ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
      beforeUsage: snapshot.usage ?? null,
      lastSeq: snapshot.lastSeq,
    });
    return cloneRun(this.runs.get(run.id) ?? run);
  }

  private async startExecution(
    run: OpenAiRun,
    ctx: {
      conversationId: string;
      permissionMode: OpenAiPermissionMode;
      prompt: string;
      images?: ImageAttachmentRef[];
      beforeUsage: UsageInfo | null;
      lastSeq: number;
    },
  ): Promise<void> {
    const sub = await this.runtime.subscribe(ctx.conversationId, ctx.lastSeq, (event) => this.onSessionEvent(run.id, event));
    if (sub.needSnapshot) {
      sub.unsubscribe();
      this.markFailed(run, "会话事件缓冲区不可用，请重试", "need_snapshot");
      throw new OpenAiHttpError(409, "server_error", "need_snapshot", "会话事件缓冲区不可用，请重试");
    }
    const state: ActiveRunState = {
      conversationId: ctx.conversationId,
      permissionMode: ctx.permissionMode,
      beforeUsage: ctx.beforeUsage,
      parts: [],
      completedIds: new Set(),
      emittedByMsg: new Map(),
      seenTextMessages: new Set(),
      toolByCallId: new Map(),
      toolCalls: [],
      subscription: sub,
      started: false,
      cancelRequested: false,
      doneResolve: null,
    };
    this.active.set(run.id, state);
    this.terminals.set(
      run.id,
      new Promise<void>((resolve) => {
        state.doneResolve = resolve;
      }),
    );
    run.status = "in_progress";
    run.started_at = nowSec();
    this.saveRun(run);
    this.recordEvent(run.id, "run", cloneRun(run));
    state.started = true;
    try {
      await this.runtime.send(ctx.conversationId, {
        type: "prompt",
        text: ctx.prompt,
        ...(ctx.images && ctx.images.length > 0 ? { images: ctx.images } : {}),
      });
    } catch (err) {
      state.started = false;
      sub.unsubscribe();
      this.active.delete(run.id);
      const mapped = mapRuntimeError(err);
      run.status = "failed";
      run.failed_at = nowSec();
      run.error = { message: mapped.message, code: mapped.code };
      this.saveRun(run);
      this.recordEvent(run.id, "run", cloneRun(run));
      this.recordEvent(run.id, "done", { run_id: run.id, status: run.status });
      const resolve = state.doneResolve;
      state.doneResolve = null;
      resolve?.();
      this.terminals.delete(run.id);
      throw new OpenAiHttpError(mapped.status, mapped.type, mapped.code, mapped.message);
    }
  }

  private markFailed(run: OpenAiRun, message: string, code: string): void {
    run.status = "failed";
    run.failed_at = nowSec();
    run.error = { message, code };
    this.saveRun(run);
    this.recordEvent(run.id, "run", cloneRun(run));
    this.recordEvent(run.id, "done", { run_id: run.id, status: run.status });
  }

  private emitDelta(runId: string, state: ActiveRunState, messageId: string, text: string): void {
    if (!text) return;
    if (!state.seenTextMessages.has(messageId)) {
      if (state.seenTextMessages.size > 0) {
        this.recordEvent(runId, "message.delta", { run_id: runId, delta: "\n\n" });
      }
      state.seenTextMessages.add(messageId);
    }
    this.recordEvent(runId, "message.delta", { run_id: runId, delta: text });
    state.emittedByMsg.set(messageId, (state.emittedByMsg.get(messageId) ?? "") + text);
  }

  private handleCompletedMessage(runId: string, state: ActiveRunState, messageId: string, blocks: unknown): void {
    if (state.completedIds.has(messageId)) return;
    state.completedIds.add(messageId);
    const list = Array.isArray(blocks) ? blocks : [];
    const text = list
      .map((b) =>
        b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"
          ? (b as { text: string }).text
          : "",
      )
      .join("");
    if (!text.trim()) return;
    state.parts.push(text);
    const emitted = state.emittedByMsg.get(messageId) ?? "";
    if (!emitted) {
      this.emitDelta(runId, state, messageId, text);
    } else if (text.startsWith(emitted) && text.length > emitted.length) {
      this.recordEvent(runId, "message.delta", { run_id: runId, delta: text.slice(emitted.length) });
      state.emittedByMsg.set(messageId, text);
    }
  }

  private onSessionEvent(runId: string, event: SessionEvent): void {
    const state = this.active.get(runId);
    const run = this.runs.get(runId);
    if (!state || !run || !state.started) return;
    switch (event.type) {
      case "permission.requested": {
        if (state.permissionMode === "wait") return;
        const decision = state.permissionMode === "auto_allow" ? "allow" : "deny";
        void this.runtime
          .send(state.conversationId, { type: "permission.respond", requestId: event.payload.requestId, decision })
          .catch(() => {});
        return;
      }
      case "message.delta": {
        if (event.payload.channel === "text") this.emitDelta(runId, state, event.payload.messageId, event.payload.delta);
        return;
      }
      case "message.completed": {
        this.handleCompletedMessage(runId, state, event.payload.messageId, event.payload.blocks);
        return;
      }
      case "tool.started": {
        const entry = { name: event.payload.tool, isError: false };
        state.toolByCallId.set(event.payload.callId, entry);
        state.toolCalls.push(entry);
        this.recordEvent(runId, "tool", {
          run_id: runId,
          call_id: event.payload.callId,
          tool: event.payload.tool,
          phase: "started",
        });
        return;
      }
      case "tool.completed": {
        const entry = state.toolByCallId.get(event.payload.callId);
        if (entry) entry.isError = event.payload.isError;
        else state.toolCalls.push({ name: event.payload.tool, isError: event.payload.isError });
        this.recordEvent(runId, "tool", {
          run_id: runId,
          call_id: event.payload.callId,
          tool: event.payload.tool,
          phase: "completed",
          is_error: event.payload.isError,
        });
        return;
      }
      case "run.completed": {
        state.started = false;
        state.subscription?.unsubscribe();
        state.subscription = null;
        void this.finishRun(runId, state, {
          stopReason: event.payload.stopReason,
          ...(event.payload.error ? { error: event.payload.error.message } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  private async finishRun(
    runId: string,
    state: ActiveRunState,
    terminal: { stopReason: "completed" | "aborted" | "error"; error?: string },
  ): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    try {
      if (!this.active.has(runId)) return;
      const afterSnap = await this.runtime.getSession(state.conversationId).catch(() => null);
      const usage = deltaUsage(state.beforeUsage, afterSnap?.usage ?? null);
      const content =
        state.parts.length > 0 ? state.parts.join("\n\n") : [...state.emittedByMsg.values()].filter(Boolean).join("\n\n");
      const now = nowSec();
      run.usage = usage;
      run.tool_calls = state.toolCalls.map((t) => ({ name: t.name, is_error: t.isError }));
      if (state.cancelRequested || terminal.stopReason === "aborted") {
        run.status = "cancelled";
        run.cancelled_at = now;
        run.completed_at = now;
        run.output = content.length > 0 ? content : null;
      } else if (terminal.stopReason === "error") {
        run.status = "failed";
        run.failed_at = now;
        run.error = { message: terminal.error ?? "agent run failed", code: "agent_error" };
        run.output = content.length > 0 ? content : null;
      } else {
        run.status = "completed";
        run.completed_at = now;
        run.output = content;
      }
    } finally {
      this.active.delete(runId);
      this.saveRun(run);
      this.recordEvent(runId, "run", cloneRun(run));
      this.recordEvent(runId, "done", { run_id: runId, status: run.status });
      const resolve = state.doneResolve;
      state.doneResolve = null;
      resolve?.();
    }
  }

  async cancelRun(runId: string): Promise<OpenAiRun | null> {
    const run = this.runs.get(runId);
    if (!run) return null;
    if (isTerminalStatus(run.status)) return cloneRun(run);
    const state = this.active.get(runId);
    if (!state) {
      // Stale active status without a live executor: mark cancelled.
      const now = nowSec();
      run.status = "cancelled";
      run.cancelled_at = now;
      run.completed_at = now;
      this.saveRun(run);
      this.recordEvent(runId, "run", cloneRun(run));
      this.recordEvent(runId, "done", { run_id: runId, status: run.status });
      return cloneRun(run);
    }
    state.cancelRequested = true;
    void this.runtime.send(state.conversationId, { type: "abort" }).catch(() => {});
    const terminal = this.terminals.get(runId);
    if (terminal) {
      await Promise.race([terminal, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
    }
    return cloneRun(this.runs.get(runId) ?? run);
  }
}

function sendRunError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof OpenAiHttpError) {
    return sendOpenAiError(reply, err.status, err.message, err.type, err.code, err.param);
  }
  const mapped = mapRuntimeError(err);
  return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
}

export function registerOpenAiRunRoutes(app: FastifyInstance, runtime: AgentService, manager: OpenAiRunManager): void {
  app.post("/v1/runs", async (request, reply) => {
    const parsed = parseJsonSafe(CreateOpenAiRunInputSchema, request.body ?? {});
    if (!parsed.ok) return sendOpenAiError(reply, 400, parsed.error, "invalid_request_error", "invalid_request");
    const headerConv =
      firstHeader(request.headers["x-conversation-id"]) ?? firstHeader(request.headers["x-session-id"]);
    const headerScenario = firstHeader(request.headers["x-scenario-id"]);
    try {
      const run = await runtime.withRequestHeaders(captureRequestHeaders(request), () =>
        manager.createRun(parsed.data, headerConv, headerScenario),
      );
      return reply
        .code(202)
        .header("x-run-id", run.id)
        .header("x-conversation-id", run.conversation_id)
        .send(run);
    } catch (err) {
      return sendRunError(reply, err);
    }
  });

  app.get("/v1/runs", async (request) => {
    const query = request.query as Record<string, unknown>;
    const conversationId =
      typeof query.conversation_id === "string" && query.conversation_id.trim() ? query.conversation_id.trim() : undefined;
    const status = typeof query.status === "string" && query.status.trim() ? query.status.trim() : undefined;
    const rawLimit = typeof query.limit === "string" ? Number(query.limit) : NaN;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
    return { object: "list", data: manager.listRuns({ conversationId, status, limit }) };
  });

  app.get("/v1/runs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = manager.getRun(id);
    if (!run) return sendOpenAiError(reply, 404, `运行不存在：${id}`, "invalid_request_error", "run_not_found", "run_id");
    return run;
  });

  app.post("/v1/runs/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const run = await manager.cancelRun(id);
      if (!run) {
        return sendOpenAiError(reply, 404, `运行不存在：${id}`, "invalid_request_error", "run_not_found", "run_id");
      }
      return run;
    } catch (err) {
      return sendRunError(reply, err);
    }
  });

  app.get("/v1/runs/:id/events", async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = manager.getRun(id);
    if (!run) return sendOpenAiError(reply, 404, `运行不存在：${id}`, "invalid_request_error", "run_not_found", "run_id");
    const query = request.query as Record<string, unknown>;
    const headerAfter = typeof request.headers["last-event-id"] === "string" ? Number(request.headers["last-event-id"]) : NaN;
    const queryAfter = typeof query.after === "string" ? Number(query.after) : NaN;
    const after = Number.isFinite(headerAfter)
      ? Math.max(0, Math.floor(headerAfter))
      : Number.isFinite(queryAfter)
        ? Math.max(0, Math.floor(queryAfter))
        : 0;

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-run-id": id,
      "x-conversation-id": run.conversation_id,
    });

    let closed = false;
    let lastSeq = after;
    const writeEntry = (entry: RunBufferedEvent) => {
      if (closed || reply.raw.writableEnded) return;
      lastSeq = Math.max(lastSeq, entry.seq);
      try {
        reply.raw.write(`id: ${entry.seq}\nevent: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`);
      } catch {
        closed = true;
      }
    };
    const endStream = () => {
      if (closed) return;
      closed = true;
      try {
        if (!reply.raw.writableEnded) reply.raw.end();
      } catch {
        // closed
      }
    };
    let unsubscribe: (() => void) | null = null;
    const heartbeat = setInterval(() => {
      if (!closed && !reply.raw.writableEnded) {
        try {
          reply.raw.write(": ping\n\n");
        } catch {
          closed = true;
        }
      }
    }, 15000);
    (heartbeat as { unref?: () => void }).unref?.();
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe?.();
      unsubscribe = null;
    };
    reply.raw.on("close", () => {
      closed = true;
      cleanup();
    });
    const listener = (entry: RunBufferedEvent) => {
      if (entry.seq <= lastSeq) return;
      writeEntry(entry);
      if (entry.event === "done") {
        cleanup();
        endStream();
      }
    };

    const { replay, unsubscribe: unsub } = manager.subscribeReplay(id, after, listener);
    unsubscribe = unsub;
    let sawDone = false;
    for (const entry of replay) {
      writeEntry(entry);
      if (entry.event === "done") sawDone = true;
    }
    if (sawDone) {
      cleanup();
      endStream();
      return reply;
    }
    const latest = manager.getRun(id);
    if (!latest || manager.isTerminal(latest.status)) {
      const base = lastSeq;
      writeEntry({ seq: base + 1, event: "run", data: latest ?? run });
      writeEntry({ seq: base + 2, event: "done", data: { run_id: id, status: latest?.status ?? "failed" } });
      cleanup();
      endStream();
      return reply;
    }
    return reply;
  });
}
