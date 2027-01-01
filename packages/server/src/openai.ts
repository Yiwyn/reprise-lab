// ---------------------------------------------------------------------------
// OpenAI-compatible API server (Hermes-style, ADR-007):
//   GET  /v1/models
//   POST /v1/chat/completions   (JSON or SSE stream)
// Maps requests onto ordinary runtime sessions (visible in the Web UI), so
// conversations are server-side stateful via `conversation_id` / headers.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  OpenAiChatCompletionRequestSchema,
  parseJsonSafe,
} from "@reprise-lab/protocol";
import { decodeBase64Image, toErrorPayload } from "@reprise-lab/runtime";
import type {
  AgentService,
  ImageAttachmentRef,
  OpenAiPermissionMode,
  Scenario,
  SessionEvent,
  SessionSnapshot,
  Subscription,
  UsageInfo,
} from "@reprise-lab/runtime";

export interface ResolvedModel {
  provider: string;
  id: string;
  ref: string;
  responseModel: string;
}

interface RunTerminal {
  stopReason: "completed" | "aborted" | "error";
  error?: string;
}

export function openAiErrorBody(message: string, type: string, code?: string, param?: string) {
  return {
    error: {
      message,
      type,
      ...(param ? { param } : {}),
      ...(code ? { code } : {}),
    },
  };
}

export function sendOpenAiError(reply: FastifyReply, status: number, message: string, type: string, code?: string, param?: string) {
  return reply.code(status).send(openAiErrorBody(message, type, code, param));
}

export function mapRuntimeError(err: unknown): { status: number; message: string; type: string; code: string } {
  const payload = toErrorPayload(err);
  switch (payload.code) {
    case "SESSION_NOT_FOUND":
      return { status: 404, message: payload.message, type: "invalid_request_error", code: "conversation_not_found" };
    case "MODEL_NOT_FOUND":
      return { status: 404, message: payload.message, type: "invalid_request_error", code: "model_not_found" };
    case "NOT_FOUND":
      return { status: 404, message: payload.message, type: "invalid_request_error", code: "not_found" };
    case "INVALID_COMMAND":
      return { status: 400, message: payload.message, type: "invalid_request_error", code: "invalid_request" };
    case "BUSY":
      return { status: 409, message: payload.message, type: "invalid_request_error", code: "conversation_busy" };
    case "INVALID_STATE":
      return { status: 409, message: payload.message, type: "invalid_request_error", code: "invalid_state" };
    default:
      return { status: 502, message: payload.message, type: "server_error", code: payload.code.toLowerCase() };
  }
}

export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as { text?: unknown; type?: unknown };
          if (typeof p.text === "string") return p.text;
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

/** Image part as accepted on the wire (base64 data URL or remote http(s) URL). */
export interface OpenAiImageInput {
  data: string;
  mimeType?: string;
}

function imageUrlFromPart(part: unknown): string | null {
  if (!part || typeof part !== "object") return null;
  const p = part as Record<string, unknown>;
  if (p.type !== "image_url" && p.type !== "input_image") return null;
  const raw = p.image_url;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && typeof (raw as { url?: unknown }).url === "string") {
    return (raw as { url: string }).url;
  }
  return null;
}

function extractContentParts(content: unknown): { text: string; imageUrls: string[] } {
  if (typeof content === "string") return { text: content, imageUrls: [] };
  if (!Array.isArray(content)) return { text: "", imageUrls: [] };
  const texts: string[] = [];
  const imageUrls: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part.length > 0) texts.push(part);
      continue;
    }
    const url = imageUrlFromPart(part);
    if (url) {
      imageUrls.push(url);
      continue;
    }
    if (part && typeof part === "object") {
      const p = part as { text?: unknown };
      if (typeof p.text === "string" && p.text.length > 0) texts.push(p.text);
    }
  }
  return { text: texts.join("\n"), imageUrls };
}

async function readLimitedImageBody(res: Response, url: string): Promise<Buffer> {
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
    throw new Error(`远程图片超过大小限制（${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))}MB）：${url}`);
  }
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`远程图片超过大小限制（${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))}MB）：${url}`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function resolveImageUrl(rawUrl: string): Promise<OpenAiImageInput> {
  const url = rawUrl.trim();
  if (url.startsWith("data:")) {
    const match = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(url);
    if (!match) throw new Error("无效的图片 data URL（需要 base64 编码）");
    return { data: match[2]!.replace(/\s+/g, ""), mimeType: match[1] || undefined };
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("不支持的图片地址：仅支持 data URL 或 http(s) URL");
  }
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "follow" });
  } catch (err) {
    throw new Error(`远程图片下载失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`远程图片下载失败（HTTP ${res.status}）：${url}`);
  }
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType && !(IMAGE_MIME_TYPES as readonly string[]).includes(contentType)) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`远程图片类型不受支持（${contentType}）：仅支持 PNG、JPEG、GIF、WebP`);
  }
  const bytes = await readLimitedImageBody(res, url);
  if (bytes.length === 0) throw new Error("远程图片内容为空");
  return { data: bytes.toString("base64"), mimeType: contentType || undefined };
}

/** Persist resolved OpenAI image inputs as runtime attachments, returning refs for `prompt` commands. */
export async function storeOpenAiImages(
  runtime: AgentService,
  images: OpenAiImageInput[],
): Promise<{ ok: true; refs: ImageAttachmentRef[] } | { ok: false; message: string }> {
  const refs: ImageAttachmentRef[] = [];
  try {
    for (const image of images) {
      const info = await runtime.saveAttachment({ data: image.data, ...(image.mimeType ? { mimeType: image.mimeType } : {}) });
      refs.push({ attachmentId: info.id, mimeType: info.mimeType });
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, refs };
}

/** Check whether the resolved model accepts image input; returns an OpenAI error payload when it does not. */
export async function checkModelImageSupport(
  runtime: AgentService,
  model: ResolvedModel,
  hasImages: boolean,
): Promise<{ status: number; message: string; type: string; code: string; param?: string } | null> {
  if (!hasImages) return null;
  try {
    const detail = await runtime.getModel(model.provider, model.id);
    if (!detail.input.includes("image")) {
      return {
        status: 400,
        message: `模型 ${model.ref} 不支持图片输入，请选择支持图像输入的模型（如 gpt-4o、claude-sonnet 等）`,
        type: "invalid_request_error",
        code: "model_does_not_support_images",
        param: "model",
      };
    }
  } catch {
    // Unknown model metadata: let the runtime enforce image support at prompt time.
  }
  return null;
}

export function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed ? trimmed : undefined;
}

/**
 * Copy the inbound Fastify request headers into a plain map for MCP forwarding rules (ADR-009).
 * Runtime normalization drops sensitive/transport headers; the values are kept in memory only.
 */
export function captureRequestHeaders(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export interface PromptMessage {
  role?: string;
  content?: unknown;
}

/** Parse prompt text and collect image URLs without network or disk side effects. */
export function parsePromptFromMessages(
  messages: PromptMessage[],
  instructions?: string,
): { ok: true; prompt: string; imageUrls: string[] } | { ok: false; message: string } {
  const systemParts: string[] = [];
  let userText = "";
  let imageUrls: string[] = [];
  for (const msg of messages) {
    const parts = extractContentParts(msg.content);
    const role = msg.role ?? "user";
    if (role === "system" || role === "developer") {
      if (parts.text.trim()) systemParts.push(parts.text.trim());
    } else if (role === "user") {
      userText = parts.text;
      imageUrls = parts.imageUrls;
    }
  }
  if (instructions?.trim()) systemParts.unshift(instructions.trim());
  if (!userText.trim() && imageUrls.length === 0) {
    return { ok: false, message: "缺少带文本或图片的 user 消息" };
  }
  if (imageUrls.length > MAX_IMAGES_PER_MESSAGE) {
    return { ok: false, message: `一次最多支持 ${MAX_IMAGES_PER_MESSAGE} 张图片` };
  }
  const trimmedUser = userText.trim();
  let prompt = trimmedUser;
  if (systemParts.length > 0) {
    prompt = trimmedUser ? `${systemParts.join("\n\n")}\n\n---\n\n${trimmedUser}` : systemParts.join("\n\n");
  }
  return { ok: true, prompt, imageUrls };
}

/** Resolve (and download, for http URLs) image inputs into memory; nothing is persisted. */
export async function resolvePromptImages(
  imageUrls: string[],
): Promise<{ ok: true; images: OpenAiImageInput[] } | { ok: false; message: string }> {
  const images: OpenAiImageInput[] = [];
  for (const rawUrl of imageUrls) {
    try {
      images.push(await resolveImageUrl(rawUrl));
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: true, images };
}

/** Validate image bytes / MIME type / size before any attachment is persisted. */
export function validateOpenAiImages(
  images: OpenAiImageInput[],
): { ok: true } | { ok: false; message: string } {
  try {
    for (const image of images) decodeBase64Image(image.data, image.mimeType);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function buildPromptFromMessages(
  messages: PromptMessage[],
  instructions?: string,
): Promise<{ ok: true; prompt: string; images: OpenAiImageInput[] } | { ok: false; message: string }> {
  const parsed = parsePromptFromMessages(messages, instructions);
  if (!parsed.ok) return parsed;
  const resolved = await resolvePromptImages(parsed.imageUrls);
  if (!resolved.ok) return resolved;
  return { ok: true, prompt: parsed.prompt, images: resolved.images };
}

export type ScenarioLookupResult =
  | { ok: true; scenario: Scenario }
  | { ok: false; status: number; message: string; type: string; code: string; param?: string };

/** Resolve the required `scenario_id` / `X-Scenario-Id` of an API request into OpenAI-shaped errors. */
export async function resolveRequestedScenario(runtime: AgentService, scenarioId: string | undefined): Promise<ScenarioLookupResult> {
  const id = typeof scenarioId === "string" ? scenarioId.trim() : "";
  if (!id) {
    return {
      ok: false,
      status: 400,
      message: "缺少场景：请在请求体中提供 scenario_id，或通过 X-Scenario-Id 请求头指定",
      type: "invalid_request_error",
      code: "scenario_required",
      param: "scenario_id",
    };
  }
  try {
    const scenario = await runtime.getScenario(id);
    return { ok: true, scenario };
  } catch (err) {
    const mapped = mapRuntimeError(err);
    if (mapped.status === 404) {
      return {
        ok: false,
        status: 404,
        message: `场景不存在：${id}`,
        type: "invalid_request_error",
        code: "scenario_not_found",
        param: "scenario_id",
      };
    }
    return { ok: false, status: mapped.status, message: mapped.message, type: mapped.type, code: mapped.code };
  }
}

export async function resolveModel(
  runtime: AgentService,
  requested?: string,
): Promise<{ kind: "ok"; model: ResolvedModel } | { kind: "not_found" } | { kind: "none" }> {
  const config = await runtime.getConfig();
  const match = (value: string) =>
    config.models.find((m) => `${m.provider}/${m.id}` === value || `${m.provider}:${m.id}` === value || m.id === value);
  const requestedTrim = requested?.trim();
  if (requestedTrim) {
    const hit = match(requestedTrim);
    if (!hit) return { kind: "not_found" };
    return {
      kind: "ok",
      model: {
        provider: hit.provider,
        id: hit.id,
        ref: `${hit.provider}/${hit.id}`,
        responseModel: requestedTrim,
      },
    };
  }
  if (config.defaultModel) {
    const hit = match(config.defaultModel);
    if (hit) {
      return {
        kind: "ok",
        model: { provider: hit.provider, id: hit.id, ref: `${hit.provider}/${hit.id}`, responseModel: config.defaultModel },
      };
    }
  }
  const first = config.models[0];
  if (first) {
    return {
      kind: "ok",
      model: {
        provider: first.provider,
        id: first.id,
        ref: `${first.provider}/${first.id}`,
        responseModel: `${first.provider}/${first.id}`,
      },
    };
  }
  return { kind: "none" };
}

export function deltaUsage(
  before: UsageInfo | null,
  after: UsageInfo | null,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  const b = before ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const a = after ?? b;
  return {
    prompt_tokens: Math.max(0, a.inputTokens - b.inputTokens),
    completion_tokens: Math.max(0, a.outputTokens - b.outputTokens),
    total_tokens: Math.max(0, a.totalTokens - b.totalTokens),
  };
}

function modelObject(provider: string, id: string, label: string, created: number) {
  return {
    id: `${provider}/${id}`,
    object: "model",
    created,
    owned_by: provider,
    ...(label ? { name: label } : {}),
  };
}

export function registerOpenAiRoutes(app: FastifyInstance, runtime: AgentService): void {
  app.get("/v1/models", async (_request, reply) => {
    try {
      const config = await runtime.getConfig();
      const created = Math.floor(Date.now() / 1000);
      return {
        object: "list",
        data: config.models.map((m) => modelObject(m.provider, m.id, m.label, created)),
      };
    } catch (err) {
      const mapped = mapRuntimeError(err);
      return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
    }
  });

  app.get("/v1/models/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const config = await runtime.getConfig();
      const found = config.models.find((m) => `${m.provider}/${m.id}` === id || `${m.provider}:${m.id}` === id || m.id === id);
      if (!found) return sendOpenAiError(reply, 404, `模型不存在：${id}`, "invalid_request_error", "model_not_found", "model");
      const created = Math.floor(Date.now() / 1000);
      return modelObject(found.provider, found.id, found.label, created);
    } catch (err) {
      const mapped = mapRuntimeError(err);
      return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
    }
  });

  app.post("/v1/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = parseJsonSafe(OpenAiChatCompletionRequestSchema, request.body ?? {});
    if (!parsed.ok) return sendOpenAiError(reply, 400, parsed.error, "invalid_request_error", "invalid_request");
    const body = parsed.data;

    const headerConv = firstHeader(request.headers["x-conversation-id"]) ?? firstHeader(request.headers["x-session-id"]);
    const headerScenario = firstHeader(request.headers["x-scenario-id"]);
    const scenarioLookup = await resolveRequestedScenario(runtime, body.scenario_id ?? headerScenario);
    if (!scenarioLookup.ok) {
      return sendOpenAiError(reply, scenarioLookup.status, scenarioLookup.message, scenarioLookup.type, scenarioLookup.code, scenarioLookup.param);
    }
    const scenario = scenarioLookup.scenario;
    const requestedConv = body.conversation_id ?? body.session_id ?? body.thread_id ?? headerConv;

    // ---- Phase 1: all read-only validation (no session creation, model switch or attachment writes) ----
    const parsedPrompt = parsePromptFromMessages(body.messages);
    if (!parsedPrompt.ok) {
      return sendOpenAiError(reply, 400, parsedPrompt.message, "invalid_request_error", "invalid_messages", "messages");
    }
    const prompt = parsedPrompt.prompt;
    const resolvedImages = await resolvePromptImages(parsedPrompt.imageUrls);
    if (!resolvedImages.ok) {
      return sendOpenAiError(reply, 400, resolvedImages.message, "invalid_request_error", "invalid_messages", "messages");
    }
    const images = resolvedImages.images;
    const imageValidation = validateOpenAiImages(images);
    if (!imageValidation.ok) {
      return sendOpenAiError(reply, 400, imageValidation.message, "invalid_request_error", "invalid_image", "messages");
    }

    let existingConversation: { conversationId: string; snapshot: SessionSnapshot; model: ResolvedModel; needsModelSwitch: boolean } | null = null;
    let newConversationModel: ResolvedModel | null = null;
    try {
      if (requestedConv) {
        const snapshot = await runtime.getSession(requestedConv);
        if (snapshot.runStatus !== "idle") {
          return sendOpenAiError(reply, 409, "会话正在运行，请稍后重试", "invalid_request_error", "conversation_busy");
        }
        if (scenario && scenario.id !== (snapshot.info.scenarioId ?? null)) {
          return sendOpenAiError(
            reply,
            409,
            `会话所属场景（${snapshot.info.scenarioId ?? "无"}）与请求场景（${scenario.id}）不一致`,
            "invalid_request_error",
            "scenario_mismatch",
            "scenario_id",
          );
        }
        const resolved = await resolveModel(runtime, body.model ?? snapshot.info.model ?? undefined);
        if (resolved.kind === "not_found") {
          return sendOpenAiError(reply, 404, `模型不存在：${body.model ?? snapshot.info.model}`, "invalid_request_error", "model_not_found", "model");
        }
        if (resolved.kind === "none") {
          return sendOpenAiError(reply, 400, "没有可用模型，请先配置模型", "invalid_request_error", "no_model_available");
        }
        existingConversation = {
          conversationId: requestedConv,
          snapshot,
          model: resolved.model,
          needsModelSwitch: Boolean(snapshot.info.model && snapshot.info.model !== resolved.model.ref),
        };
      } else {
        const resolved = await resolveModel(runtime, body.model ?? scenario.model ?? undefined);
        if (resolved.kind === "not_found") {
          return sendOpenAiError(reply, 404, `模型不存在：${body.model ?? scenario.model}`, "invalid_request_error", "model_not_found", "model");
        }
        if (resolved.kind === "none") {
          return sendOpenAiError(reply, 400, "没有可用模型，请先配置模型", "invalid_request_error", "no_model_available");
        }
        newConversationModel = resolved.model;
      }
    } catch (err) {
      const mapped = mapRuntimeError(err);
      return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
    }
    const model = existingConversation ? existingConversation.model : newConversationModel!;
    const imageSupportError = await checkModelImageSupport(runtime, model, images.length > 0);
    if (imageSupportError) {
      return sendOpenAiError(
        reply,
        imageSupportError.status,
        imageSupportError.message,
        imageSupportError.type,
        imageSupportError.code,
        imageSupportError.param,
      );
    }

    // ---- Phase 2: commit (persist attachments, create/switch session) after every check passed ----
    let imageRefs: ImageAttachmentRef[] = [];
    if (images.length > 0) {
      const storedImages = await storeOpenAiImages(runtime, images);
      if (!storedImages.ok) {
        return sendOpenAiError(reply, 400, storedImages.message, "invalid_request_error", "invalid_image", "messages");
      }
      imageRefs = storedImages.refs;
    }
    let conversationId: string;
    let snapshot: SessionSnapshot;
    try {
      if (existingConversation) {
        conversationId = existingConversation.conversationId;
        snapshot = existingConversation.snapshot;
        if (existingConversation.needsModelSwitch) {
          await runtime.send(conversationId, { type: "setModel", provider: model.provider, modelId: model.id });
          snapshot = await runtime.getSession(conversationId);
        }
      } else {
        const info = await runtime.createSession({ model: model.ref, ...(scenario ? { scenarioId: scenario.id } : {}) }, { source: "api" });
        conversationId = info.id;
        snapshot = await runtime.getSession(conversationId);
      }
    } catch (err) {
      const mapped = mapRuntimeError(err);
      return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
    }
    const scenarioId = snapshot.info.scenarioId ?? null;

    const permissionMode: OpenAiPermissionMode = body.permission_mode ?? "deny_ask";
    const useStream = body.stream === true;
    const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`;
    const created = Math.floor(Date.now() / 1000);
    const beforeUsage = snapshot.usage ?? null;

    let started = false;
    let runFinished = false;
    let clientClosed = false;
    let streamStarted = false;
    let terminalResolver!: (t: RunTerminal) => void;
    const terminal = new Promise<RunTerminal>((resolve) => {
      terminalResolver = resolve;
    });
    const parts: string[] = [];
    const completedIds = new Set<string>();
    const emittedByMsg = new Map<string, string>();
    const seenTextMessages = new Set<string>();

    const streamChunk = (choices: unknown[], extra: Record<string, unknown> = {}) => {
      if (!useStream || clientClosed || !streamStarted) return;
      try {
        reply.raw.write(
          `data: ${JSON.stringify({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: model.responseModel,
            choices,
            ...extra,
          })}\n\n`,
        );
      } catch {
        clientClosed = true;
      }
    };
    const emitText = (text: string) => {
      if (!text) return;
      streamChunk([{ index: 0, delta: { content: text }, finish_reason: null }]);
    };
    const emitSegmentText = (messageId: string, text: string) => {
      if (!text) return;
      if (!seenTextMessages.has(messageId)) {
        if (seenTextMessages.size > 0) emitText("\n\n");
        seenTextMessages.add(messageId);
      }
      emitText(text);
      emittedByMsg.set(messageId, (emittedByMsg.get(messageId) ?? "") + text);
    };
    const handleMessageCompleted = (messageId: string, blocks: unknown) => {
      if (completedIds.has(messageId)) return;
      completedIds.add(messageId);
      const list = Array.isArray(blocks) ? blocks : [];
      const text = list
        .map((b) =>
          b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"
            ? (b as { text: string }).text
            : "",
        )
        .join("");
      if (!text.trim()) return;
      parts.push(text);
      if (!useStream) return;
      const emitted = emittedByMsg.get(messageId) ?? "";
      if (!emitted) {
        emitSegmentText(messageId, text);
      } else if (text.startsWith(emitted) && text.length > emitted.length) {
        emitText(text.slice(emitted.length));
        emittedByMsg.set(messageId, text);
      }
    };

    const handleEvent = (event: SessionEvent) => {
      if (!started || runFinished) return;
      switch (event.type) {
        case "permission.requested": {
          if (permissionMode === "wait") return;
          const decision = permissionMode === "auto_allow" ? "allow" : "deny";
          void runtime
            .send(conversationId, { type: "permission.respond", requestId: event.payload.requestId, decision })
            .catch(() => {});
          return;
        }
        case "message.delta": {
          if (event.payload.channel === "text") emitSegmentText(event.payload.messageId, event.payload.delta);
          return;
        }
        case "message.completed": {
          handleMessageCompleted(event.payload.messageId, event.payload.blocks);
          return;
        }
        case "run.completed": {
          runFinished = true;
          terminalResolver({
            stopReason: event.payload.stopReason,
            ...(event.payload.error ? { error: event.payload.error.message } : {}),
          });
          return;
        }
        default:
          return;
      }
    };

    let subscription: Subscription | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    try {
      const sub = await runtime.subscribe(conversationId, snapshot.lastSeq, (event) => handleEvent(event));
      if (sub.needSnapshot) {
        sub.unsubscribe();
        return sendOpenAiError(reply, 409, "会话事件缓冲区不可用，请重试", "server_error", "need_snapshot");
      }
      subscription = sub;

      reply.raw.on("close", () => {
        if (!runFinished) {
          clientClosed = true;
          void runtime.send(conversationId, { type: "abort" }).catch(() => {});
        }
      });

      if (useStream) {
        reply.hijack();
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-conversation-id": conversationId,
          ...(scenarioId ? { "x-scenario-id": scenarioId } : {}),
        });
        streamStarted = true;
        streamChunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
        heartbeat = setInterval(() => {
          if (!clientClosed && !reply.raw.writableEnded) {
            try {
              reply.raw.write(": ping\n\n");
            } catch {
              clientClosed = true;
            }
          }
        }, 15000);
        (heartbeat as { unref?: () => void }).unref?.();
      }

      started = true;
      try {
        const requestHeaders = captureRequestHeaders(request);
        await runtime.withRequestHeaders(requestHeaders, () =>
          runtime.send(conversationId, {
            type: "prompt",
            text: prompt,
            ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
          }),
        );
      } catch (err) {
        runFinished = true;
        const mapped = mapRuntimeError(err);
        if (streamStarted) {
          if (!clientClosed && !reply.raw.writableEnded) {
            try {
              reply.raw.write(`data: ${JSON.stringify(openAiErrorBody(mapped.message, mapped.type, mapped.code))}\n\n`);
              reply.raw.write("data: [DONE]\n\n");
              reply.raw.end();
            } catch {
              // closed
            }
          }
          return reply;
        }
        return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
      }

      const result = await terminal;
      const afterSnap = await runtime.getSession(conversationId).catch(() => null);
      const usage = deltaUsage(beforeUsage, afterSnap?.usage ?? null);

      if (useStream) {
        if (!clientClosed && !reply.raw.writableEnded) {
          if (result.stopReason === "completed") {
            streamChunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
            if (body.stream_options?.include_usage) streamChunk([], { usage });
          } else {
            const message = result.error ?? (result.stopReason === "aborted" ? "agent run aborted" : "agent run failed");
            const code = result.stopReason === "aborted" ? "agent_aborted" : "agent_error";
            try {
              reply.raw.write(`data: ${JSON.stringify(openAiErrorBody(message, "server_error", code))}\n\n`);
            } catch {
              // closed
            }
          }
          try {
            reply.raw.write("data: [DONE]\n\n");
            reply.raw.end();
          } catch {
            // closed
          }
        }
        return reply;
      }

      if (clientClosed) return reply;
      if (result.stopReason !== "completed") {
        const message = result.error ?? (result.stopReason === "aborted" ? "agent run aborted" : "agent run failed");
        const code = result.stopReason === "aborted" ? "agent_aborted" : "agent_error";
        return sendOpenAiError(reply, 502, message, "server_error", code);
      }
      const content =
        parts.length > 0 ? parts.join("\n\n") : [...emittedByMsg.values()].filter(Boolean).join("\n\n");
      if (scenarioId) reply.header("x-scenario-id", scenarioId);
      return reply
        .header("x-conversation-id", conversationId)
        .send({
          id: completionId,
          object: "chat.completion",
          created,
          model: model.responseModel,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage,
          conversation_id: conversationId,
          scenario_id: scenarioId,
        });
    } catch (err) {
      if (streamStarted) {
        if (!clientClosed && !reply.raw.writableEnded) {
          try {
            reply.raw.write(
              `data: ${JSON.stringify(openAiErrorBody("服务端错误", "server_error", "internal_error"))}\n\ndata: [DONE]\n\n`,
            );
            reply.raw.end();
          } catch {
            // closed
          }
        }
        return reply;
      }
      const mapped = mapRuntimeError(err);
      return sendOpenAiError(reply, mapped.status, mapped.message, mapped.type, mapped.code);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      subscription?.unsubscribe();
    }
  });
}
