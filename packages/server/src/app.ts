import crypto from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import {
  AccessKeyCreateInputSchema,
  ApiServerKeyUpdateSchema,
  AttachmentUploadSchema,
  ClientFrameSchema,
  ConfirmEvalTaskExpectationsInputSchema,
  ConfirmRecordedMcpReplayInputSchema,
  CreateEvalCycleInputSchema,
  CreateEvalCycleProposalInputSchema,
  CreateEvalCycleSuiteInputSchema,
  DISCOVERY_ISSUE_STATUSES,
  DiscoveryIssueAcceptInputSchema,
  DiscoveryIssueLinkInputSchema,
  DiscoveryIssueMergeInputSchema,
  DiscoveryIssueReviewInputSchema,
  DiscoveryIssueSplitInputSchema,
  ReleaseListQuerySchema,
  ReleasePostCheckTriggerInputSchema,
  ResourceTargetSchema,
  RollbackInputSchema,
  VersionAdoptInputSchema,
  CreateEvalDiagnosisInputSchema,
  CreateEvalProposalInputSchema,
  CreateEvalRunInputSchema,
  CreateEvalSuiteFromDiagnosisInputSchema,
  CreateEvalSuiteFromSessionInputSchema,
  CreateEvolutionRunInputSchema,
  CreateMcpServerInputSchema,
  CreateMemoryInputSchema,
  CreateSessionInputSchema,
  CreateSkillInputSchema,
  EvalAutomationControlInputSchema,
  EvalAutomationStartInputSchema,
  EvalFeedbackInputSchema,
  EvalSuiteInputSchema,
  ReviewEvaluationPackInputSchema,
  EvaluateProposalInputSchema,
  ExportFormatSchema,
  GenerateEvalCandidateInputSchema,
  GenerateEvalCycleCandidateInputSchema,
  ForkSessionInputSchema,
  ImportEvalCycleSessionInputSchema,
  MAX_WS_PAYLOAD_BYTES,
  McpProbeInputSchema,
  McpServerConfigInputSchema,
  ModelDefaultsInputSchema,
  ModelInputSchema,
  ModelProbeInputSchema,
  ModelProviderInputSchema,
  ModelUpdateInputSchema,
  RejectProposalInputSchema,
  ScenarioInputSchema,
  ScenarioPromptInputSchema,
  ScenarioPromptUpdateInputSchema,
  ScenarioSkillInputSchema,
  ScenarioSkillUpdateInputSchema,
  StartEvalCycleEvolutionInputSchema,
  UpdateEvalAdviceStatusInputSchema,
  UpdateEvalCycleInputSchema,
  UpdateEvalProposalInputSchema,
  UpdateMcpServerInputSchema,
  UpdateMemoryInputSchema,
  UpdateSessionInputSchema,
  UpdateSettingsInputSchema,
  UpdateSkillContentInputSchema,
  UpdateSkillInputSchema,
  UploadSkillsInputSchema,
  parseJsonSafe,
  type ErrorCode,
  type ServerFrame,
} from "@reprise-lab/protocol";
import { createRuntime, RuntimeError, toErrorPayload, type AgentService, type RuntimeOptions } from "@reprise-lab/runtime";
import { registerOpenAiRoutes } from "./openai.js";
import { OpenAiRunManager, registerOpenAiRunRoutes } from "./openai-runs.js";
import {
  adminCredential,
  isLoopbackHost,
  loadOrCreateLocalAdminKey,
  maskKey,
  resolveRole,
  settingsView,
  startupIssue,
  tokenEquals,
  type AccessRole,
  type AuthConfig,
  type LocalAdminKeyResult,
} from "./auth.js";

export interface BuildAppOptions {
  runtimeOptions: RuntimeOptions;
  /** AGENT_TOKEN: ordinary access key from the environment (takes precedence over config.json apiServerKey). */
  agentToken?: string;
  /** AGENT_ADMIN_TOKEN: explicit admin credential (server-side env only; restart required). */
  agentAdminToken?: string;
  /** Listen address; only loopback hosts get the local bootstrap admin key. */
  host?: string;
  webDistDir?: string;
  logger?: boolean | Record<string, unknown>;
  permissionTimeoutMs?: number;
}

export interface BuiltApp {
  app: FastifyInstance;
  runtime: AgentService;
  /** Startup guidance (credential sources, local bootstrap key path). Never contains key values. */
  startupNotices: string[];
}

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  SESSION_NOT_FOUND: 404,
  PERMISSION_NOT_FOUND: 404,
  NOT_FOUND: 404,
  INVALID_COMMAND: 400,
  MODEL_NOT_FOUND: 400,
  UNAUTHORIZED: 401,
  BUSY: 409,
  INVALID_STATE: 409,
  KERNEL_ERROR: 500,
  INTERNAL: 500,
};

function defaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works from both packages/server/src (dev) and packages/server/dist (build).
  return path.resolve(here, "../../web/dist");
}

function tokenFromRequest(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim();
  }
  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query.token === "string") return query.token;
  return "";
}

/** Never reveal the full access key: only 4 leading/trailing chars for long keys. */
function maskApiServerKey(key: string): string {
  return maskKey(key);
}

export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  const runtime = await createRuntime(options.runtimeOptions);
  const envToken = (options.agentToken ?? "").trim();
  const adminEnvToken = (options.agentAdminToken ?? "").trim();
  const host = (options.host ?? "127.0.0.1").trim() || "127.0.0.1";
  const isLoopback = isLoopbackHost(host);
  // Config-backed API Server key (ADR-012). AGENT_TOKEN env var takes precedence over this value.
  // Kept in sync by the /api/api-server routes below; the runtime persists it to config.json.
  let configKey: string | null = await runtime.getApiServerKey();
  // Ordinary AKs persisted next to config.json; they only get chat access (no evals / memory / settings).
  const accessKeysPath = path.join(path.resolve(options.runtimeOptions.agentHome), "access-keys.json");
  const loadNormalKeys = async (): Promise<string[]> => {
    try {
      const parsed = JSON.parse(await readFile(accessKeysPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))];
    } catch {
      return [];
    }
  };
  let normalKeys = await loadNormalKeys();
  const persistNormalKeys = () => writeFile(accessKeysPath, `${JSON.stringify(normalKeys, null, 2)}\n`, "utf8");

  // Explicit admin credential (F02): AGENT_ADMIN_TOKEN env, or — on loopback only — the bootstrap
  // key file generated on first start. Non-loopback listeners never generate or read the local key.
  let localAdminKey: string | null = null;
  let localAdminResult: LocalAdminKeyResult | null = null;
  if (isLoopback && !adminEnvToken) {
    localAdminResult = await loadOrCreateLocalAdminKey(options.runtimeOptions.agentHome);
    localAdminKey = localAdminResult.key;
  }
  const authConfig = (): AuthConfig => ({
    envToken,
    configKey,
    adminToken: adminEnvToken,
    localAdminKey,
    normalKeys,
    isLoopback,
  });
  const issue = startupIssue(authConfig(), host);
  if (issue) {
    await runtime.dispose().catch(() => {});
    throw new Error(issue);
  }
  const startupNotices: string[] = [];
  if (adminEnvToken) {
    startupNotices.push("[reprise-lab] 管理员凭据来源：环境变量 AGENT_ADMIN_TOKEN（修改后需重启生效）。");
  } else if (localAdminResult) {
    startupNotices.push(
      localAdminResult.created
        ? `[reprise-lab] 本机首次启动：已生成本地管理员密钥（权限 600）：${localAdminResult.filePath}。请在登录页输入该文件中的 key；删除该文件并重启可轮换；设置 AGENT_ADMIN_TOKEN 可改用显式管理员令牌（需重启）。`
        : `[reprise-lab] 本机管理员密钥文件：${localAdminResult.filePath}（权限 600）。删除该文件并重启可轮换；设置 AGENT_ADMIN_TOKEN 可改用显式管理员令牌（需重启）。`,
    );
  } else {
    startupNotices.push(
      "[reprise-lab] 管理功能已停用：未配置管理员凭据。设置 AGENT_ADMIN_TOKEN 并重启后可启用管理；普通访问密钥仅能对话与调用 API。",
    );
  }

  const roleForToken = (token: string): AccessRole | null => resolveRole(token, authConfig());
  const accessKeyList = (created?: string) => {
    const admin = adminCredential(authConfig());
    return {
      items: [
        ...(admin ? [{ key: maskApiServerKey(admin), role: "admin" as const }] : []),
        ...normalKeys.map((key) => ({ key, role: "normal" as const })),
      ],
      ...(created ? { created } : {}),
    };
  };
  const ADMIN_ONLY_PREFIXES = [
    "/api/evals",
    "/api/memory",
    "/api/settings",
    "/api/api-server",
    "/api/models",
    "/api/model-providers",
    "/api/skills",
    "/api/mcp",
    "/api/access-keys",
    "/api/sessions/archived",
  ];
  const isAdminOnlyRequest = (method: string, pathname: string): boolean => {
    if (ADMIN_ONLY_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return true;
    if (pathname === "/api/scenarios" || pathname.startsWith("/api/scenarios/")) return method !== "GET";
    return false;
  };
  const apiServerSettings = () => settingsView(authConfig());
  const app = Fastify({ logger: options.logger ?? true, bodyLimit: MAX_WS_PAYLOAD_BYTES });

  await app.register(websocket, {
    options: { maxPayload: MAX_WS_PAYLOAD_BYTES },
  });

  const requestRoles = new WeakMap<FastifyRequest, AccessRole>();
  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.url.split("?")[0] ?? request.url;
    const isOpenAi = pathname === "/v1" || pathname.startsWith("/v1/");
    const needsAuth = (pathname.startsWith("/api/") && pathname !== "/api/health") || pathname === "/ws" || isOpenAi;
    if (!needsAuth) return;
    const role = roleForToken(tokenFromRequest(request));
    if (!role) {
      if (isOpenAi) {
        return reply
          .code(401)
          .send({ error: { message: "缺少或无效的访问令牌", type: "authentication_error", code: "invalid_api_key" } });
      }
      return reply.code(401).send({ code: "UNAUTHORIZED", message: "缺少或无效的访问令牌" });
    }
    if (role === "normal" && isAdminOnlyRequest(request.method, pathname)) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "普通 AK 无权访问评测、记忆与设置" });
    }
    requestRoles.set(request, role);
  });

  app.addHook("onClose", async () => {
    await runtime.dispose();
  });

  const sendError = (reply: FastifyReply, err: unknown) => {
    const payload = toErrorPayload(err);
    const status = STATUS_BY_CODE[payload.code] ?? 500;
    if (status >= 500) app.log.error({ err }, "request failed");
    return reply.code(status).send(payload);
  };

  app.get("/api/health", async () => ({ ok: true }));
  app.get("/api/api-server", async () => apiServerSettings());
  app.put("/api/api-server", async (request, reply) => {
    if (envToken) {
      return sendError(
        reply,
        new RuntimeError("INVALID_COMMAND", "AGENT_TOKEN 环境变量已设置且优先于页面配置；请移除该环境变量并重启后再管理访问密钥"),
      );
    }
    const parsed = parseJsonSafe(ApiServerKeyUpdateSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      const result = await runtime.updateApiServerKey(parsed.data);
      configKey = result.key;
      return { ...apiServerSettings(), key: result.key };
    } catch (err) {
      return sendError(reply, err);
    }
  });
  app.get("/api/access-keys", async () => accessKeyList());
  app.post("/api/access-keys", async (request, reply) => {
    const parsed = parseJsonSafe(AccessKeyCreateInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    const key = parsed.data.key ?? `ak_${crypto.randomBytes(8).toString("hex")}`;
    const cfg = authConfig();
    const knownKeys = [adminCredential(cfg), cfg.envToken, cfg.configKey ?? "", ...normalKeys].filter(Boolean);
    if (knownKeys.some((existing) => tokenEquals(key, existing))) {
      return sendError(reply, new RuntimeError("INVALID_COMMAND", "该 AK 已存在"));
    }
    const prev = normalKeys;
    normalKeys = [...prev, key];
    try {
      await persistNormalKeys();
    } catch (err) {
      normalKeys = prev;
      return sendError(reply, new RuntimeError("INTERNAL", `保存 AK 失败：${err instanceof Error ? err.message : String(err)}`));
    }
    return accessKeyList(key);
  });
  app.delete("/api/access-keys/:key", async (request, reply) => {
    const { key } = request.params as { key: string };
    const prev = normalKeys;
    const next = prev.filter((k) => k !== key);
    if (next.length === prev.length) return sendError(reply, new RuntimeError("NOT_FOUND", "AK 不存在"));
    normalKeys = next;
    try {
      await persistNormalKeys();
    } catch (err) {
      normalKeys = prev;
      return sendError(reply, new RuntimeError("INTERNAL", `保存 AK 失败：${err instanceof Error ? err.message : String(err)}`));
    }
    return accessKeyList();
  });
  app.get("/api/config", async (request) => ({
    ...(await runtime.getConfig()),
    accessRole: requestRoles.get(request) ?? "normal",
  }));
  app.get("/api/settings", async () => runtime.getConfig());
  app.put("/api/settings", async (request, reply) => {
    const parsed = parseJsonSafe(UpdateSettingsInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateSettings(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });
  app.get("/api/commands", async () => runtime.listCommands());

  // Multimodal image attachments: upload (base64/data URL, images up to 10MB) and content-addressed fetch.
  app.post("/api/attachments", { bodyLimit: 21 * 1024 * 1024 }, async (request, reply) => {
    const parsed = parseJsonSafe(AttachmentUploadSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return reply.code(201).send(await runtime.saveAttachment(parsed.data));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/attachments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const attachment = await runtime.getAttachment(id);
      return reply
        .header("content-type", attachment.mimeType)
        .header("content-length", String(attachment.size))
        .header("cache-control", "private, max-age=31536000, immutable")
        .header("x-content-type-options", "nosniff")
        .send(attachment.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/sessions", async (_request, reply) => {
    try {
      return await runtime.listSessions();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/sessions", async (request, reply) => {
    const parsed = parseJsonSafe(CreateSessionInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createSession(parsed.data, { source: "web" });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/sessions/archived", async (_request, reply) => {
    try {
      return await runtime.listArchivedSessions();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/sessions/archived/:id/restore", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.restoreArchivedSession(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/sessions/archived/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.deleteArchivedSession(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getSession(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(UpdateSessionInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateSession(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.archiveSession(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/sessions/:id/fork", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(ForkSessionInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.forkSession(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/sessions/:id/export", async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const raw = typeof query.format === "string" && query.format ? query.format : "md";
    const format = ExportFormatSchema.safeParse(raw);
    if (!format.success) {
      return sendError(reply, new RuntimeError("INVALID_COMMAND", `不支持的导出格式：${raw}`));
    }
    try {
      const exported = await runtime.exportSession(id, format.data);
      return reply
        .header("content-type", exported.contentType)
        .header("content-disposition", `attachment; filename="${exported.filename}"`)
        .send(exported.content);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/skills", async (_request, reply) => {
    try {
      return await runtime.getSkills();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/skills", async (request, reply) => {
    const parsed = parseJsonSafe(CreateSkillInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return reply.code(201).send(await runtime.createSkill(parsed.data));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Drag-and-drop / folder upload (ADR-018): JSON with base64 files; raise the body limit for this route only.
  app.post("/api/skills/upload", { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const parsed = parseJsonSafe(UploadSkillsInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.uploadSkills(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/skills/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const query = request.query as { scenarioId?: string } | undefined;
    const scenarioId = typeof query?.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : undefined;
    try {
      return await runtime.getSkill(name, scenarioId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/skills/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const parsed = parseJsonSafe(UpdateSkillInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.setSkillEnabled(name, parsed.data.enabled);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/skills/:name/content", async (request, reply) => {
    const { name } = request.params as { name: string };
    const parsed = parseJsonSafe(UpdateSkillContentInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateSkillContent(name, parsed.data.content);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/skills/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      await runtime.deleteSkill(name);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/mcp/status", async (_request, reply) => {
    try {
      return await runtime.getMcpStatus();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/mcp/servers/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const parsed = parseJsonSafe(UpdateMcpServerInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.setMcpEnabled(name, parsed.data.enabled);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/mcp/servers/:name/reconnect", async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      return await runtime.reconnectMcp(name);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/mcp/reload", async (_request, reply) => {
    try {
      return await runtime.reloadMcp();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/mcp/probe", async (request, reply) => {
    const parsed = parseJsonSafe(McpProbeInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.probeMcpServer(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/mcp/servers", async (request, reply) => {
    const parsed = parseJsonSafe(CreateMcpServerInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return reply.code(201).send(await runtime.createMcpServer(parsed.data));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/mcp/servers/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const parsed = parseJsonSafe(McpServerConfigInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateMcpServer(name, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/mcp/servers/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    try {
      return await runtime.deleteMcpServer(name);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/scenarios", async (_request, reply) => {
    try {
      return await runtime.listScenarios();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/scenarios", async (request, reply) => {
    const parsed = parseJsonSafe(ScenarioInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createScenario(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/scenarios/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getScenario(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/scenarios/:id/resources", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getScenarioResources(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/scenarios/:id/skills", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(ScenarioSkillInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return reply.code(201).send(await runtime.createScenarioSkill(id, parsed.data));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/scenarios/:id/skills/:name", async (request, reply) => {
    const { id, name } = request.params as { id: string; name: string };
    const parsed = parseJsonSafe(ScenarioSkillUpdateInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateScenarioSkill(id, name, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/scenarios/:id/skills/:name", async (request, reply) => {
    const { id, name } = request.params as { id: string; name: string };
    try {
      return await runtime.deleteScenarioSkill(id, name);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/scenarios/:id/prompts", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(ScenarioPromptInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return reply.code(201).send(await runtime.createScenarioPrompt(id, parsed.data));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/scenarios/:id/prompts/:name", async (request, reply) => {
    const { id, name } = request.params as { id: string; name: string };
    const parsed = parseJsonSafe(ScenarioPromptUpdateInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateScenarioPrompt(id, name, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/scenarios/:id/prompts/:name", async (request, reply) => {
    const { id, name } = request.params as { id: string; name: string };
    try {
      return await runtime.deleteScenarioPrompt(id, name);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/scenarios/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(ScenarioInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    if (parsed.data.id !== id) return sendError(reply, new RuntimeError("INVALID_COMMAND", "请求体 id 与路径不一致"));
    try {
      return await runtime.updateScenario(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/scenarios/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.deleteScenario(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---- Model configuration (ADR-011) -------------------------------------

  app.get("/api/models", async (_request, reply) => {
    try {
      return await runtime.getModelCatalog();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/models", async (request, reply) => {
    const parsed = parseJsonSafe(ModelInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createModel(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/models/probe", async (request, reply) => {
    const parsed = parseJsonSafe(ModelProbeInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.probeModelProvider(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/models/defaults", async (request, reply) => {
    const parsed = parseJsonSafe(ModelDefaultsInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.resolveModelDefaults(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/models/:provider/:modelId", async (request, reply) => {
    const { provider, modelId } = request.params as { provider: string; modelId: string };
    try {
      return await runtime.getModel(provider, modelId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/models/:provider/:modelId", async (request, reply) => {
    const { provider, modelId } = request.params as { provider: string; modelId: string };
    const parsed = parseJsonSafe(ModelUpdateInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateModel(provider, modelId, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/models/:provider/:modelId", async (request, reply) => {
    const { provider, modelId } = request.params as { provider: string; modelId: string };
    try {
      await runtime.deleteModel(provider, modelId);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/model-providers", async (_request, reply) => {
    try {
      const catalog = await runtime.getModelCatalog();
      return catalog.providers;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/model-providers/:providerId", async (request, reply) => {
    const { providerId } = request.params as { providerId: string };
    const parsed = parseJsonSafe(ModelProviderInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.upsertModelProvider(providerId, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/model-providers/:providerId", async (request, reply) => {
    const { providerId } = request.params as { providerId: string };
    try {
      await runtime.deleteModelProvider(providerId);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/memory", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const q = typeof query.q === "string" ? query.q.slice(0, 200) : undefined;
    const tag = typeof query.tag === "string" ? query.tag.slice(0, 40) : undefined;
    // scenarioId absent = all scopes; empty string = global only; otherwise exact scenario filter.
    let scenarioId: string | null | undefined;
    if (query.scenarioId !== undefined) {
      const raw = typeof query.scenarioId === "string" ? query.scenarioId.trim() : "";
      scenarioId = raw ? raw.slice(0, 60) : null;
    }
    try {
      return await runtime.listMemories({
        ...(q !== undefined ? { q } : {}),
        ...(tag !== undefined ? { tag } : {}),
        ...(scenarioId !== undefined ? { scenarioId } : {}),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/memory", async (request, reply) => {
    const parsed = parseJsonSafe(CreateMemoryInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createMemory(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/memory/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getMemory(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/memory/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(UpdateMemoryInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateMemory(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/memory/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.deleteMemory(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/suites", async (_request, reply) => {
    try {
      return await runtime.listEvalSuites();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/suites", async (request, reply) => {
    const parsed = parseJsonSafe(EvalSuiteInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalSuite(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/suites/from-session", async (request, reply) => {
    const parsed = parseJsonSafe(CreateEvalSuiteFromSessionInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalSuiteFromSession(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/suites/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalSuite(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/evals/suites/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(EvalSuiteInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    if (parsed.data.id !== id) return sendError(reply, new RuntimeError("INVALID_COMMAND", "请求体 id 与路径不一致"));
    try {
      return await runtime.updateEvalSuite(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/suites/:id/review-pack", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(ReviewEvaluationPackInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.reviewEvaluationPack(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/evals/suites/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.deleteEvalSuite(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/runs", async (request, reply) => {
    try {
      const query = (request.query ?? {}) as { cycleId?: string; suiteId?: string };
      let runs = await runtime.listEvalRuns();
      if (typeof query.suiteId === "string" && query.suiteId) {
        runs = runs.filter((run) => run.suiteId === query.suiteId);
      } else if (typeof query.cycleId === "string" && query.cycleId) {
        const cycles = await runtime.listEvalCycles();
        const cycle = cycles.find((item) => item.id === query.cycleId);
        runs = cycle?.suiteId ? runs.filter((run) => run.suiteId === cycle.suiteId) : [];
      }
      return runs;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/runs", async (request, reply) => {
    const parsed = parseJsonSafe(CreateEvalRunInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return { job: await runtime.runEvalAsync(parsed.data) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/runs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalRun(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/proposals", async (_request, reply) => {
    try {
      return await runtime.listEvalProposals();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/proposals", async (request, reply) => {
    const parsed = parseJsonSafe(CreateEvalProposalInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalProposal(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/proposals/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalProposal(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/evals/proposals/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(UpdateEvalProposalInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateEvalProposal(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/proposals/:id/evaluate", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(EvaluateProposalInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return { job: await runtime.evaluateEvalProposalAsync(id, parsed.data) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/proposals/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.approveEvalProposal(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/proposals/:id/reject", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(RejectProposalInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.rejectEvalProposal(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // 平台端内部路由（evals v2）— 仅限 /evals 平台页面的交互操作使用，不属于对外 API 契约。
  // 交互式异步作业（进度/取消/结果）通过 /api/evals/jobs 暴露给平台页面；夹具集、建议创建等
  // 非交互的平台服务只保留在 runtime 内部服务中，不暴露 HTTP 路由。
  // -------------------------------------------------------------------------

  app.get("/api/evals/jobs", async (request, reply) => {
    try {
      const query = (request.query ?? {}) as { cycleId?: string };
      const jobs = await runtime.listEvalJobs();
      return typeof query.cycleId === "string" && query.cycleId
        ? jobs.filter((job) => job.cycleId === query.cycleId)
        : jobs;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/jobs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalJob(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/jobs/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.cancelEvalJob(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/evals/suites/:id/tasks/:taskId/expectations", async (request, reply) => {
    const { id, taskId } = request.params as { id: string; taskId: string };
    const parsed = parseJsonSafe(ConfirmEvalTaskExpectationsInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.confirmEvalTaskExpectations(id, taskId, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/suites/:id/tasks/:taskId/replay-selection", async (request, reply) => {
    const { id, taskId } = request.params as { id: string; taskId: string };
    const parsed = parseJsonSafe(ConfirmRecordedMcpReplayInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.confirmRecordedMcpReplay(id, taskId, parsed.data.includeCallIds);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/advice", async (request, reply) => {
    const query = request.query as { scenarioId?: string } | undefined;
    const scenarioId = typeof query?.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : undefined;
    try {
      return await runtime.listEvalAdvice(scenarioId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/evals/advice/:adviceId", async (request, reply) => {
    const { adviceId } = request.params as { adviceId: string };
    const parsed = parseJsonSafe(UpdateEvalAdviceStatusInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateEvalAdviceStatus(adviceId, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/advice/:adviceId/apply", async (request, reply) => {
    const { adviceId } = request.params as { adviceId: string };
    try {
      return await runtime.applyEvalAdvice(adviceId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/analyses", async (request, reply) => {
    const parsed = parseJsonSafe(CreateEvalDiagnosisInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.analyzeEvalSession(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/analyses", async (_request, reply) => {
    try {
      return await runtime.listEvalDiagnoses();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/analyses/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalDiagnosis(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/evals/analyses/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.deleteEvalDiagnosis(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Explicit improvement cycles — user-created workflow objects (ADR-022).
  app.get("/api/evals/cycles", async (_request, reply) => {
    try {
      return await runtime.listEvalCycles();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles", async (request, reply) => {
    const parsed = parseJsonSafe(CreateEvalCycleInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalCycle(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/cycles/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalCycle(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/api/evals/cycles/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(UpdateEvalCycleInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.updateEvalCycle(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/api/evals/cycles/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.deleteEvalCycle(id);
      return { ok: true };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/archive", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.archiveEvalCycle(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/abandon", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.abandonEvalCycle(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/reopen", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.reopenEvalCycle(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/analyze", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { job: await runtime.analyzeEvalCycleAsync(id) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/suite", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(CreateEvalCycleSuiteInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalCycleSuite(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/import", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(ImportEvalCycleSessionInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.importEvalCycleSession(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/candidates", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(GenerateEvalCycleCandidateInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return { job: await runtime.generateEvalCycleCandidateAsync(id, parsed.data) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/proposals", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(CreateEvalCycleProposalInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalCycleProposal(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/evolutions", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(StartEvalCycleEvolutionInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.startEvalCycleEvolution(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/cycles/:id/report", async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { baselineRunId?: string };
    try {
      return await runtime.getEvalCycleReport(
        id,
        typeof query.baselineRunId === "string" && query.baselineRunId.trim()
          ? { baselineRunId: query.baselineRunId.trim() }
          : undefined,
      );
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/post-check", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.startEvalCyclePostCheck(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Single-cycle automation control surface (A04). Reads are server-derived; callers never
  // supply the source snapshot, actor or effective budget policy.
  app.get("/api/evals/cycles/:id/automation", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalCycle(id);
      return await runtime.getEvalCycleAutomation(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/automation/start", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      // Ownership/not-found is checked before body validation (contract §3.2 order).
      await runtime.getEvalCycle(id);
      const parsed = parseJsonSafe(EvalAutomationStartInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      const result = await runtime.startEvalCycleAutomation(id, parsed.data);
      return reply.code(202).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/automation/pause", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalCycle(id);
      const parsed = parseJsonSafe(EvalAutomationControlInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      const result = await runtime.pauseEvalCycleAutomation(id, parsed.data);
      return reply.code(200).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/automation/resume", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalCycle(id);
      const parsed = parseJsonSafe(EvalAutomationControlInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      const result = await runtime.resumeEvalCycleAutomation(id, parsed.data);
      return reply.code(202).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/automation/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalCycle(id);
      const parsed = parseJsonSafe(EvalAutomationControlInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      const result = await runtime.cancelEvalCycleAutomation(id, parsed.data);
      return reply.code(202).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/cycles/:id/automation/takeover", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalCycle(id);
      const parsed = parseJsonSafe(EvalAutomationControlInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      const result = await runtime.takeoverEvalCycleAutomation(id, parsed.data);
      return reply.code(202).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // D03 emergency stop: cancel every active automation attempt (policy or manual) without touching manual chat.
  app.post("/api/evals/automation/stop-all", async (request, reply) => {
    const body = (request.body ?? {}) as { scenarioId?: unknown; requestId?: unknown };
    const scenarioId = typeof body.scenarioId === "string" && body.scenarioId.trim() ? body.scenarioId.trim() : undefined;
    const requestId = typeof body.requestId === "string" && body.requestId.trim() ? body.requestId.trim() : undefined;
    if (scenarioId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(scenarioId)) {
      return sendError(reply, new RuntimeError("INVALID_COMMAND", "场景 ID 无效"));
    }
    if (requestId !== undefined && requestId.length > 120) {
      return sendError(reply, new RuntimeError("INVALID_COMMAND", "requestId 过长"));
    }
    try {
      return await runtime.stopAllAutomation({
        ...(scenarioId !== undefined ? { scenarioId } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // M7.4 V01/V02 resource versions, releases and rollback (internal platform API)
  app.get("/api/evals/versions", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const scenarioId = typeof query.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : undefined;
    const targetRaw = typeof query.target === "string" && query.target.trim() ? query.target.trim() : undefined;
    if (targetRaw !== undefined) {
      const parsedTarget = ResourceTargetSchema.safeParse(targetRaw);
      if (!parsedTarget.success) return sendError(reply, new RuntimeError("INVALID_COMMAND", "资源类型无效"));
      try {
        return await runtime.listEvalVersions({ ...(scenarioId ? { scenarioId } : {}), target: parsedTarget.data });
      } catch (err) {
        return sendError(reply, err);
      }
    }
    try {
      return await runtime.listEvalVersions({ ...(scenarioId ? { scenarioId } : {}) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/versions/stats", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const scenarioId = typeof query.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : undefined;
    const parseTime = (value: unknown, label: string): number | undefined | null => {
      if (value === undefined || value === "") return undefined;
      if (typeof value !== "string") return null;
      const num = Number(value);
      return Number.isFinite(num) ? num : null;
    };
    const from = parseTime(query.from, "from");
    const to = parseTime(query.to, "to");
    if (from === null || to === null) return sendError(reply, new RuntimeError("INVALID_COMMAND", "统计时间窗口无效"));
    try {
      return await runtime.getEvalVersionStats({
        ...(scenarioId ? { scenarioId } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/versions/usage", async (_request, reply) => {
    try {
      return await runtime.getEvalVersionUsage();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/versions/adopt-external", async (request, reply) => {
    const parsed = parseJsonSafe(VersionAdoptInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.adoptExternalEvalVersion(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/releases", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const scenarioId = typeof query.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : undefined;
    const target = typeof query.target === "string" && query.target.trim() ? query.target.trim() : undefined;
    const cursor = typeof query.cursor === "string" && query.cursor ? query.cursor : undefined;
    const limit = typeof query.limit === "string" && query.limit ? query.limit : undefined;
    const parsed = ReleaseListQuerySchema.safeParse({
      ...(scenarioId ? { scenarioId } : {}),
      ...(target ? { target } : {}),
      ...(cursor ? { cursor } : {}),
      ...(limit ? { limit } : {}),
    });
    if (!parsed.success) return sendError(reply, new RuntimeError("INVALID_COMMAND", "发布查询参数无效"));
    try {
      return await runtime.listEvalReleases(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/releases/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalRelease(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/releases/:id/diff", async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const against = typeof query.against === "string" ? query.against.trim() : "";
    if (!against) return sendError(reply, new RuntimeError("INVALID_COMMAND", "缺少 against 对照版本"));
    try {
      await runtime.getEvalRelease(id);
      return await runtime.diffEvalRelease(id, against);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/releases/:id/rollback-preview", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalRelease(id);
      return await runtime.previewEvalReleaseRollback(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/releases/:id/rollback", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalRelease(id);
      const parsed = parseJsonSafe(RollbackInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.rollbackEvalRelease(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/releases/:id/post-check", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalRelease(id);
      const parsed = parseJsonSafe(ReleasePostCheckTriggerInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      const record = await runtime.requestEvalReleasePostCheck(id, parsed.data);
      return reply.code(202).send(record);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/releases/:id/retry-refresh", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalRelease(id);
      return await runtime.retryEvalReleaseRefresh(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // D04 issue inbox: paginated reads and audited review actions (requestId idempotent, expectedRevision guarded).
  app.get("/api/evals/issues", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const scenarioId = typeof query.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : undefined;
    const statusRaw = typeof query.status === "string" && query.status.trim() ? query.status.trim() : undefined;
    if (statusRaw !== undefined && !(DISCOVERY_ISSUE_STATUSES as readonly string[]).includes(statusRaw)) {
      return sendError(reply, new RuntimeError("INVALID_COMMAND", "问题状态筛选无效"));
    }
    const cursor = typeof query.cursor === "string" && query.cursor !== "" ? query.cursor : undefined;
    if (query.cursor !== undefined && typeof query.cursor !== "string") {
      return sendError(reply, new RuntimeError("INVALID_COMMAND", "cursor 无效"));
    }
    let limit: number | undefined;
    if (query.limit !== undefined && query.limit !== "") {
      const value = typeof query.limit === "string" ? Number(query.limit) : NaN;
      if (!Number.isInteger(value)) return sendError(reply, new RuntimeError("INVALID_COMMAND", "分页大小无效"));
      limit = value;
    }
    try {
      return await runtime.listEvalIssues({
        ...(scenarioId !== undefined ? { scenarioId } : {}),
        ...(statusRaw !== undefined ? { status: statusRaw as (typeof DISCOVERY_ISSUE_STATUSES)[number] } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/issues/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalIssue(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/issues/:id/accept", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalIssue(id);
      const parsed = parseJsonSafe(DiscoveryIssueAcceptInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.acceptEvalIssue(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/issues/:id/link", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalIssue(id);
      const parsed = parseJsonSafe(DiscoveryIssueLinkInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.linkEvalIssue(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/issues/:id/dismiss", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalIssue(id);
      const parsed = parseJsonSafe(DiscoveryIssueReviewInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.dismissEvalIssue(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/issues/:id/reopen", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalIssue(id);
      const parsed = parseJsonSafe(DiscoveryIssueReviewInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.reopenEvalIssue(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/issues/:id/merge", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalIssue(id);
      const parsed = parseJsonSafe(DiscoveryIssueMergeInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.mergeEvalIssue(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/issues/:id/split", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await runtime.getEvalIssue(id);
      const parsed = parseJsonSafe(DiscoveryIssueSplitInputSchema, request.body ?? {});
      if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
      return await runtime.splitEvalIssue(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // D01 feedback: explicit user votes for completed replies with stable server-derived references.
  // Read/submit never triggers discovery scans or model calls; source ownership is verified server-side.
  app.get("/api/evals/feedback", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const sessionId = typeof query.sessionId === "string" ? query.sessionId.trim() : "";
    if (!sessionId) return sendError(reply, new RuntimeError("INVALID_COMMAND", "缺少 sessionId"));
    try {
      return await runtime.getEvalFeedback(sessionId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/feedback/export", async (_request, reply) => {
    try {
      return await runtime.exportEvalFeedback();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/evals/feedback/:entryId", async (request, reply) => {
    const { entryId } = request.params as { entryId: string };
    const parsed = parseJsonSafe(EvalFeedbackInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.putEvalFeedback(entryId, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/analyses/:id/suites", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(CreateEvalSuiteFromDiagnosisInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.createEvalSuiteFromDiagnosis(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/analyses/:id/candidates", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = parseJsonSafe(GenerateEvalCandidateInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.generateEvalCandidate(id, parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/evolutions", async (request, reply) => {
    const parsed = parseJsonSafe(CreateEvolutionRunInputSchema, request.body ?? {});
    if (!parsed.ok) return sendError(reply, new RuntimeError("INVALID_COMMAND", parsed.error));
    try {
      return await runtime.startEvalEvolution(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/evolutions", async (_request, reply) => {
    try {
      return await runtime.listEvalEvolutions();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/api/evals/evolutions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.getEvalEvolution(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/evolutions/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.cancelEvalEvolution(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/evolutions/:id/resume", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await runtime.resumeEvalEvolution(id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/evals/evolutions/:id/candidates/:candidateId/proposal", async (request, reply) => {
    const { id, candidateId } = request.params as { id: string; candidateId: string };
    try {
      return await runtime.materializeEvalEvolutionCandidate(id, candidateId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  registerOpenAiRoutes(app, runtime);
  const runManager = new OpenAiRunManager(runtime);
  await runManager.init();
  registerOpenAiRunRoutes(app, runtime, runManager);

  app.get("/ws", { websocket: true }, (socket, request) => {
    if (!roleForToken(tokenFromRequest(request))) {
      socket.close(4401, "Unauthorized");
      return;
    }

    const unsubscribers = new Map<string, () => void>();
    const safeSend = (frame: ServerFrame) => {
      try {
        if (socket.readyState === 1) socket.send(JSON.stringify(frame));
      } catch {
        // socket closed mid-send
      }
    };

    socket.on("close", () => {
      for (const unsub of unsubscribers.values()) unsub();
      unsubscribers.clear();
    });
    socket.on("error", () => {});

    const handleFrame = async (raw: string) => {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return;
      }
      const id = json && typeof json === "object" && typeof (json as { id?: unknown }).id === "string" ? (json as { id: string }).id : null;
      const parsed = ClientFrameSchema.safeParse(json);
      if (!parsed.success) {
        if (id) {
          safeSend({
            id,
            type: "ack",
            ok: false,
            error: { code: "INVALID_COMMAND", message: parsed.error.issues[0]?.message ?? "invalid frame" },
          });
        }
        return;
      }
      const frame = parsed.data;
      try {
        switch (frame.type) {
          case "ping":
            safeSend({ id: frame.id, type: "pong" });
            break;
          case "session.subscribe": {
            unsubscribers.get(frame.sessionId)?.();
            unsubscribers.delete(frame.sessionId);
            const sub = await runtime.subscribe(frame.sessionId, frame.afterSeq, (event) => {
              safeSend({ type: "event", event });
            });
            if (sub.needSnapshot) {
              sub.unsubscribe();
              safeSend({ id: frame.id, type: "ack", ok: true, result: { needSnapshot: true, replayed: 0 } });
              break;
            }
            unsubscribers.set(frame.sessionId, sub.unsubscribe);
            safeSend({ id: frame.id, type: "ack", ok: true, result: { needSnapshot: false, replayed: sub.replayed } });
            break;
          }
          case "session.unsubscribe": {
            unsubscribers.get(frame.sessionId)?.();
            unsubscribers.delete(frame.sessionId);
            safeSend({ id: frame.id, type: "ack", ok: true });
            break;
          }
          case "session.command": {
            const result = await runtime.send(frame.sessionId, frame.command);
            safeSend({ id: frame.id, type: "ack", ok: true, result });
            break;
          }
        }
      } catch (err) {
        safeSend({ id: frame.id, type: "ack", ok: false, error: toErrorPayload(err) });
      }
    };

    socket.on("message", (data: { toString(encoding?: string): string }, isBinary: boolean) => {
      if (isBinary) return;
      void handleFrame(data.toString());
    });
  });

  const webDist = options.webDistDir ? path.resolve(options.webDistDir) : defaultWebDistDir();
  const hasWeb = existsSync(path.join(webDist, "index.html"));
  if (hasWeb) {
    await app.register(fastifyStatic, { root: webDist, prefix: "/" });
  } else {
    app.log.warn({ webDist }, "web dist not found; run `pnpm build` to build the UI");
  }

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?")[0] ?? request.url;
    if (pathname === "/v1" || pathname.startsWith("/v1/")) {
      return reply
        .code(404)
        .send({ error: { message: "未知的 API 路径", type: "invalid_request_error", code: "unknown_endpoint" } });
    }
    if (
      request.method === "GET" &&
      hasWeb &&
      !pathname.startsWith("/api/") &&
      pathname !== "/api" &&
      !pathname.startsWith("/ws") &&
      !pathname.startsWith("/v1")
    ) {
      return reply.type("text/html; charset=utf-8").sendFile("index.html");
    }
    if (request.method === "GET" && !hasWeb && pathname === "/") {
      return reply.code(503).type("text/plain; charset=utf-8").send("Web UI 尚未构建，请先运行 pnpm build（或 pnpm dev 开发）。");
    }
    return reply.code(404).send({ code: "NOT_FOUND", message: "Not found" });
  });

  return { app, runtime, startupNotices };
}
