import { z } from "zod";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const ERROR_CODES = [
  "SESSION_NOT_FOUND",
  "BUSY",
  "INVALID_COMMAND",
  "INVALID_STATE",
  "KERNEL_ERROR",
  "PERMISSION_NOT_FOUND",
  "UNAUTHORIZED",
  "MODEL_NOT_FOUND",
  "NOT_FOUND",
  "INTERNAL",
] as const;
export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export class ProtocolError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

// ---------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------

export const UsageSchema = z.looseObject({
  input: z.number().optional(),
  output: z.number().optional(),
  cacheRead: z.number().optional(),
  cacheWrite: z.number().optional(),
  totalTokens: z.number().optional(),
  cost: z.number().optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

/** Multimodal input limits (images). Shared by the web client, server and runtime. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 4;
export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/** Reference to a stored image attachment (content-addressed id from POST /api/attachments). */
export const ImageAttachmentRefSchema = z.object({
  attachmentId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_.-]+$/, "无效的附件 ID"),
  mimeType: z.string().min(1).max(64).optional(),
  name: z.string().max(255).optional(),
});
export type ImageAttachmentRef = z.infer<typeof ImageAttachmentRefSchema>;

export const AttachmentInfoSchema = z.object({
  id: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  name: z.string().optional(),
});
export type AttachmentInfo = z.infer<typeof AttachmentInfoSchema>;

/** Upload payload for POST /api/attachments: raw base64 or a `data:<mime>;base64,...` URL. */
export const AttachmentUploadSchema = z.object({
  data: z.string().min(1).max(20_000_000),
  mimeType: z.string().max(64).optional(),
  name: z.string().max(255).optional(),
});
export type AttachmentUpload = z.infer<typeof AttachmentUploadSchema>;

export const ContentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), thinking: z.string() }),
  z.object({
    type: z.literal("image"),
    attachmentId: z.string(),
    mimeType: z.string(),
    name: z.string().optional(),
  }),
  z.object({ type: z.literal("tool_call"), id: z.string(), name: z.string(), arguments: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.string(),
    isError: z.boolean(),
    durationMs: z.number().optional(),
  }),
  z.object({ type: z.literal("summary"), summary: z.string() }),
]);
export type ContentBlock = z.infer<typeof ContentBlockSchema>;

export const SessionEntryMetaSchema = z.object({
  model: z.string().optional(),
  provider: z.string().optional(),
  usage: UsageSchema.optional(),
  stopReason: z.string().optional(),
  isError: z.boolean().optional(),
  toolName: z.string().optional(),
  toolCallId: z.string().optional(),
  /** Recorded execution/response time from the SDK session log (model call or tool run). */
  durationMs: z.number().optional(),
});
export type SessionEntryMeta = z.infer<typeof SessionEntryMetaSchema>;

export const SessionEntryViewSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  ts: z.number(),
  author: z.enum(["user", "assistant", "tool", "summary"]),
  blocks: z.array(ContentBlockSchema),
  meta: SessionEntryMetaSchema.optional(),
  /** Stable run reference for a completed final assistant reply (persisted mapping; absent for historical/other entries). */
  runId: z.string().optional(),
});
export type SessionEntryView = z.infer<typeof SessionEntryViewSchema>;

export const SCENARIO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

export const ScenarioPermissionsSchema = z.object({
  /** Extra allow patterns appended to the global allow list (supports `*` wildcards). */
  allow: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  /** Extra deny patterns appended to the global deny list (deny always wins). */
  deny: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
});
export type ScenarioPermissions = z.infer<typeof ScenarioPermissionsSchema>;

export const SESSION_SOURCES = ["web", "api"] as const;
export const SESSION_SOURCE_CUSTOM_TYPE = "reprise-lab.session_source";
export const SessionSourceSchema = z.enum(SESSION_SOURCES);
export type SessionSource = z.infer<typeof SessionSourceSchema>;

export const ScenarioInputSchema = z.object({
  /** D03 scenario discovery/automation policy. Omitted on update = keep the existing policy untouched. */
  policy: z.lazy(() => ScenarioPolicyInputSchema).optional(),
  id: z.string().trim().regex(SCENARIO_ID_PATTERN, "场景 id 只能包含字母、数字、._-，且以字母或数字开头（最长 60）"),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  /** Allowed MCP server names; null/omitted = all configured servers, [] = none. */
  mcpServers: z.array(z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(64).nullable().optional(),
  /** Skill whitelist; null/omitted = all globally enabled skills, [] = none. */
  skills: z.array(z.string().trim().min(1).max(120)).max(200).nullable().optional(),
  permissions: ScenarioPermissionsSchema.nullable().optional(),
  /** Scenario rules appended to the system prompt on every agent loop. */
  systemPrompt: z.string().max(8000).optional(),
});
export type ScenarioInput = z.infer<typeof ScenarioInputSchema>;

export const ScenarioSchema = z.object({
  policy: z.lazy(() => ScenarioPolicySchema),
  id: z.string().regex(SCENARIO_ID_PATTERN),
  name: z.string(),
  description: z.string(),
  model: z.string().nullable(),
  mcpServers: z.array(z.string()).nullable(),
  skills: z.array(z.string()).nullable(),
  permissions: ScenarioPermissionsSchema.nullable(),
  systemPrompt: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Scenario = z.infer<typeof ScenarioSchema>;

export const SessionInfoSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  model: z.string().nullable(),
  scenarioId: z.string().nullable().optional(),
});
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

export const SessionSummarySchema = SessionInfoSchema.extend({
  entryCount: z.number().int().nonnegative(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const RunStatusSchema = z.enum(["idle", "running", "awaiting_permission"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const PermissionDecisionSchema = z.enum(["allow", "allow_session", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const PermissionPolicySchema = z.object({
  allow: z.array(z.string()),
  deny: z.array(z.string()),
});
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

export const UsageInfoSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  cost: z.number().optional(),
  contextTokens: z.number().nullable().optional(),
  contextWindow: z.number().optional(),
  contextPercent: z.number().nullable().optional(),
});
export type UsageInfo = z.infer<typeof UsageInfoSchema>;

export const PermissionRequestSchema = z.object({
  requestId: z.string(),
  tool: z.string(),
  args: z.unknown(),
  summary: z.string().optional(),
  ts: z.number(),
});
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;

export const CreateSessionInputSchema = z.object({
  model: z.string().optional(),
  workspaceId: z.string().optional(),
  scenarioId: z.string().trim().min(1).max(60).optional(),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInputSchema>;

export const UpdateSessionInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
});
export type UpdateSessionInput = z.infer<typeof UpdateSessionInputSchema>;

export const UpdateSettingsInputSchema = z.object({
  defaultModel: z.string().min(1).nullable().optional(),
  permissions: PermissionPolicySchema.optional(),
});
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInputSchema>;

export const ForkSessionInputSchema = z.object({
  entryId: z.string().min(1),
});
export type ForkSessionInput = z.infer<typeof ForkSessionInputSchema>;

export const ExportFormatSchema = z.enum(["jsonl", "md"]);
export type ExportFormat = z.infer<typeof ExportFormatSchema>;

export const SkillSourceSchema = z.enum(["project", "global", "scenario", "other"]);
export const SkillScopeSchema = z.enum(["project", "global"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

/** Agent Skills spec skill name: lowercase letters, digits and single hyphens (max 64 chars). */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SkillNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(SKILL_NAME_PATTERN, "技能名只能包含小写字母、数字与连字符，且不能以连字符开头或结尾");

export const SkillInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  source: SkillSourceSchema,
  filePath: z.string(),
  enabled: z.boolean(),
  disableModelInvocation: z.boolean(),
  /** Present when source === "scenario": owning scenario id / display name (ADR-013 scenario skill directory). */
  scenarioId: z.string().optional(),
  scenarioName: z.string().optional(),
});
export type SkillInfo = z.infer<typeof SkillInfoSchema>;

export const SkillDetailSchema = SkillInfoSchema.extend({ content: z.string() });
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

/** Scenario prompt snippet under $AGENT_HOME/scenarios/<id>/prompts/<name>.md (ADR-013). */
export const ScenarioPromptSnippetSchema = z.object({
  name: z.string(),
  content: z.string(),
});
export type ScenarioPromptSnippet = z.infer<typeof ScenarioPromptSnippetSchema>;

/** Scenario view: the scenario plus resources it owns (skills dir and prompt snippets). */
export const ScenarioResourcesSchema = z.object({
  scenario: ScenarioSchema,
  skills: z.array(SkillDetailSchema),
  prompts: z.array(ScenarioPromptSnippetSchema),
});
export type ScenarioResources = z.infer<typeof ScenarioResourcesSchema>;

/** Create a scenario-owned skill (`scenarios/<id>/skills/<name>/SKILL.md`, frontmatter generated). */
export const ScenarioSkillInputSchema = z.object({
  name: SkillNameSchema,
  description: z.string().trim().min(1, "description 不能为空").max(1024, "description 不能超过 1024 个字符"),
  content: z.string().max(100_000).optional(),
});
export type ScenarioSkillInput = z.infer<typeof ScenarioSkillInputSchema>;

/** Replace a scenario skill's SKILL.md content (frontmatter included). */
export const ScenarioSkillUpdateInputSchema = z.object({
  content: z.string().min(1).max(200_000),
});
export type ScenarioSkillUpdateInput = z.infer<typeof ScenarioSkillUpdateInputSchema>;

export const ScenarioPromptNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/, "提示词名称只能包含字母、数字、._-，且以字母或数字开头（最长 60）")
  .refine((value) => !value.includes(".."), "提示词名称不能包含 ..");

const ScenarioPromptContentSchema = z
  .string()
  .min(1, "提示词内容不能为空")
  .max(100_000, "提示词内容不能超过 100000 个字符")
  .refine((value) => value.trim().length > 0, "提示词内容不能为空");

export const ScenarioPromptInputSchema = z.object({
  name: ScenarioPromptNameSchema,
  content: ScenarioPromptContentSchema,
});
export type ScenarioPromptInput = z.infer<typeof ScenarioPromptInputSchema>;

export const ScenarioPromptUpdateInputSchema = z.object({
  content: ScenarioPromptContentSchema,
});
export type ScenarioPromptUpdateInput = z.infer<typeof ScenarioPromptUpdateInputSchema>;

export const UpdateSkillInputSchema = z.object({ enabled: z.boolean() });
export type UpdateSkillInput = z.infer<typeof UpdateSkillInputSchema>;

/** Page-side skill management (ADR-018): create a skill from the form (body only; frontmatter is generated). */
export const CreateSkillInputSchema = z.object({
  name: SkillNameSchema,
  description: z.string().trim().min(1, "description 不能为空").max(1024, "description 不能超过 1024 个字符"),
  /** Markdown body below the generated frontmatter. */
  content: z.string().max(100_000).optional(),
  scope: SkillScopeSchema.default("project"),
});
export type CreateSkillInput = z.infer<typeof CreateSkillInputSchema>;

/** Replace a skill's SKILL.md content (frontmatter included). */
export const UpdateSkillContentInputSchema = z.object({
  content: z.string().min(1).max(200_000),
});
export type UpdateSkillContentInput = z.infer<typeof UpdateSkillContentInputSchema>;

/** One file from a drag-and-drop / folder-picker upload; content is base64 encoded. */
export const SkillUploadFileSchema = z.object({
  /** Relative path as provided by the browser (e.g. "my-skill/SKILL.md" or "my-skill/scripts/run.sh"). */
  path: z.string().min(1).max(512),
  contentBase64: z.string().max(400_000),
});
export type SkillUploadFile = z.infer<typeof SkillUploadFileSchema>;

export const UploadSkillsInputSchema = z.object({
  scope: SkillScopeSchema.default("project"),
  /** Replace same-name skills in the target scope instead of reporting a conflict. */
  overwrite: z.boolean().optional(),
  files: z.array(SkillUploadFileSchema).min(1, "没有可上传的文件").max(100, "一次最多上传 100 个文件"),
});
export type UploadSkillsInput = z.infer<typeof UploadSkillsInputSchema>;

export const UploadSkillsResultSchema = z.object({
  skills: z.array(SkillInfoSchema),
  overwritten: z.array(z.string()),
});
export type UploadSkillsResult = z.infer<typeof UploadSkillsResultSchema>;

export const McpToolInfoSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  permission: z.enum(["allow", "ask", "deny"]).optional(),
});
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;

export const McpServerStateSchema = z.enum(["disabled", "connecting", "connected", "failed", "disconnected"]);
export type McpServerState = z.infer<typeof McpServerStateSchema>;

export const McpScopeSchema = z.enum(["global", "project"]);
export type McpScope = z.infer<typeof McpScopeSchema>;

export const McpTransportSchema = z.enum(["stdio", "http"]);
export type McpTransport = z.infer<typeof McpTransportSchema>;

/**
 * Effective MCP server configuration for the management UI (ADR-018).
 * Sensitive literal header/env values are masked as "••••" (env/command references like "${VAR}" stay visible).
 */
export const McpServerConfigViewSchema = z.object({
  name: z.string(),
  scope: McpScopeSchema,
  transport: McpTransportSchema,
  enabled: z.boolean(),
  description: z.string().optional(),
  timeout: z.number().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  forwardHeaders: z.array(z.string()).optional(),
  headersFromRequest: z.record(z.string(), z.string()).optional(),
});
export type McpServerConfigView = z.infer<typeof McpServerConfigViewSchema>;

export const McpServerStatusSchema = z.object({
  name: z.string(),
  transport: McpTransportSchema,
  source: McpScopeSchema,
  enabled: z.boolean(),
  state: McpServerStateSchema,
  error: z.string().optional(),
  tools: z.array(McpToolInfoSchema),
  /** Masked effective configuration for the page-side editor. */
  config: McpServerConfigViewSchema.optional(),
});
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpStatusSchema = z.object({
  servers: z.array(McpServerStatusSchema),
  errors: z.array(z.string()),
});
export type McpStatus = z.infer<typeof McpStatusSchema>;

export const UpdateMcpServerInputSchema = z.object({ enabled: z.boolean() });
export type UpdateMcpServerInput = z.infer<typeof UpdateMcpServerInputSchema>;

export const McpServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "服务器名只能包含字母、数字、下划线和中划线");

const McpServerConfigFields = {
  /** Target mcp.json file; omitted on create defaults to project, omitted on update keeps the current file. */
  scope: McpScopeSchema.optional(),
  enabled: z.boolean().optional(),
  transport: McpTransportSchema,
  description: z.string().trim().max(500).optional(),
  /** Connection timeout in seconds. */
  timeout: z.number().positive().max(3600).optional(),
  command: z.string().trim().min(1).max(1000).optional(),
  args: z.array(z.string().max(2000)).max(100).optional(),
  cwd: z.string().trim().max(1000).optional(),
  env: z.record(z.string().trim().min(1).max(128), z.string().max(8000)).optional(),
  url: z
    .string()
    .trim()
    .max(2000)
    .refine((value) => URL.canParse(value) && /^https?:$/.test(new URL(value).protocol), "url 必须是 http 或 https 地址")
    .optional(),
  headers: z.record(z.string().trim().min(1).max(128), z.string().max(8000)).optional(),
  forwardHeaders: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  headersFromRequest: z.record(z.string().trim().min(1).max(128), z.string().trim().min(1).max(128)).optional(),
};

function refineMcpTransport(
  value: {
    transport: "stdio" | "http";
    command?: string;
    url?: string;
    forwardHeaders?: string[];
    headersFromRequest?: Record<string, string>;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.transport === "stdio") {
    if (!value.command) ctx.addIssue({ code: "custom", path: ["command"], message: "stdio 服务器需要填写 command" });
    if ((value.forwardHeaders && value.forwardHeaders.length > 0) || (value.headersFromRequest && Object.keys(value.headersFromRequest).length > 0)) {
      ctx.addIssue({ code: "custom", path: ["forwardHeaders"], message: "请求头透传（forwardHeaders / headersFromRequest）仅支持 HTTP 服务器" });
    }
  } else if (!value.url) {
    ctx.addIssue({ code: "custom", path: ["url"], message: "HTTP 服务器需要填写 url" });
  }
}

/** Update an existing server's configuration (name comes from the URL path). */
export const McpServerConfigInputSchema = z.object(McpServerConfigFields).superRefine(refineMcpTransport);
export type McpServerConfigInput = z.infer<typeof McpServerConfigInputSchema>;

/** Create a new MCP server entry in the chosen mcp.json scope. */
export const CreateMcpServerInputSchema = z
  .object({ name: McpServerNameSchema, ...McpServerConfigFields })
  .superRefine(refineMcpTransport);
export type CreateMcpServerInput = z.infer<typeof CreateMcpServerInputSchema>;

/**
 * Probe an MCP server configuration (form values, saved or unsaved) without persisting it.
 * When `name` matches an existing server, masked secret placeholders ("••••") resolve to its stored values.
 */
export const McpProbeInputSchema = z
  .object({ name: McpServerNameSchema.optional(), ...McpServerConfigFields })
  .superRefine(refineMcpTransport);
export type McpProbeInput = z.infer<typeof McpProbeInputSchema>;

export const McpProbeResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  message: z.string(),
  /** Every tool advertised by the server (qualified as mcp__<server>__<tool> when a name is known). */
  tools: z.array(McpToolInfoSchema),
});
export type McpProbeResult = z.infer<typeof McpProbeResultSchema>;

export const MemorySourceSchema = z.enum(["user", "tool", "reflection"]);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const MemoryRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
  source: MemorySourceSchema,
  sourceSessionId: z.string().nullable().optional(),
  /** Owning scenario (ADR-016); null/undefined = workspace-wide memory shared across scenarios. */
  scenarioId: z.string().nullable().optional(),
});
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

const MemoryScenarioIdSchema = z
  .string()
  .trim()
  .regex(SCENARIO_ID_PATTERN, "无效的场景 ID")
  .nullable()
  .optional();

export const MemoryQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().max(40).optional(),
  /** undefined = all scopes; null = global only; string = exact scenario. */
  scenarioId: MemoryScenarioIdSchema,
});
export type MemoryQuery = z.infer<typeof MemoryQuerySchema>;

const MemoryTagsSchema = z.array(z.string().trim().min(1).max(40)).max(20);

export const CreateMemoryInputSchema = z.object({
  title: z.string().trim().max(120).optional(),
  content: z.string().trim().min(1).max(20_000),
  tags: MemoryTagsSchema.optional(),
  scenarioId: MemoryScenarioIdSchema,
});
export type CreateMemoryInput = z.infer<typeof CreateMemoryInputSchema>;

export const UpdateMemoryInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  content: z.string().trim().min(1).max(20_000).optional(),
  tags: MemoryTagsSchema.optional(),
  scenarioId: MemoryScenarioIdSchema,
});
export type UpdateMemoryInput = z.infer<typeof UpdateMemoryInputSchema>;

// ---------------------------------------------------------------------------
// Evals & self-evolution (M5)
// ---------------------------------------------------------------------------

/** Unified failure/stop reason codes (B02). Raw error strings are always preserved alongside these codes. */
export const EVAL_REASON_CODES = [
  "criteria_invalid",
  "evidence_missing",
  "replay_mismatch",
  "not_reproduced",
  "quality_failure",
  "tool_error",
  "model_timeout",
  "cancelled",
  "budget_exhausted",
  "stale_evidence",
] as const;
export const EvalReasonCodeSchema = z.enum(EVAL_REASON_CODES);
export type EvalReasonCode = z.infer<typeof EvalReasonCodeSchema>;

/** Required top-level arguments are compared as JSON values on the same successful call. */
export const EvalToolSucceededCheckSchema = z.strictObject({
  type: z.literal("tool_succeeded"),
  name: z.string().trim().min(1),
  args: z.record(z.string(), z.json()).optional(),
});

/** Current version of the deterministic structured-output check. Unknown versions are invalid. */
export const EVAL_STRUCTURED_CHECK_VERSION = 1 as const;

export const EvalStructuredFieldTypeSchema = z.enum(["string", "string_array", "string_or_null"]);
export type EvalStructuredFieldType = z.infer<typeof EvalStructuredFieldTypeSchema>;

/**
 * Deterministic assertions over an explicit JSON object answer. Assertions never inspect free text
 * with keywords; free text can only trip an optional human-review trigger (never a pass).
 */
export const EvalStructuredAssertionSchema = z.discriminatedUnion("op", [
  z.strictObject({ field: z.string().trim().min(1).max(80), op: z.literal("required"), allowNull: z.boolean().optional() }),
  z.strictObject({
    field: z.string().trim().min(1).max(80),
    op: z.literal("type"),
    valueType: EvalStructuredFieldTypeSchema,
    minLength: z.number().int().min(0).max(10_000).optional(),
  }),
  z.strictObject({ field: z.string().trim().min(1).max(80), op: z.literal("equals"), value: z.json() }),
  z.strictObject({ field: z.string().trim().min(1).max(80), op: z.literal("one_of"), values: z.array(z.json()).min(1) }),
  z.strictObject({ field: z.string().trim().min(1).max(80), op: z.literal("not_one_of"), values: z.array(z.json()).min(1) }),
  z.strictObject({
    field: z.string().trim().min(1).max(80),
    op: z.literal("set_rule"),
    required: z.array(z.string()).optional(),
    allowed: z.array(z.string()).optional(),
  }),
]);
export type EvalStructuredAssertion = z.infer<typeof EvalStructuredAssertionSchema>;

/**
 * Conservative human-review tripwire. Only evaluated after every deterministic assertion passes;
 * a match turns the result into needs_review (never pass, never a hard fail on its own).
 */
export const EvalStructuredReviewTriggerSchema = z.strictObject({
  field: z.string().trim().min(1).max(80),
  containsAny: z.array(z.string().min(1).max(200)).min(1).max(50),
  description: z.string().trim().max(500).optional(),
});
export type EvalStructuredReviewTrigger = z.infer<typeof EvalStructuredReviewTriggerSchema>;

export const EvalStructuredOutputCheckSchema = z.strictObject({
  type: z.literal("structured_output"),
  version: z.number().int().min(1),
  assertions: z.array(EvalStructuredAssertionSchema).min(1).max(50),
  reviewTriggers: z.array(EvalStructuredReviewTriggerSchema).max(20).optional(),
});

export const EvalCheckSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("contains"), value: z.string().min(1), caseSensitive: z.boolean().optional() }),
  z.object({ type: z.literal("not_contains"), value: z.string().min(1), caseSensitive: z.boolean().optional() }),
  z.object({ type: z.literal("regex"), pattern: z.string().min(1), flags: z.string().max(10).optional() }),
  EvalToolSucceededCheckSchema,
  z.object({ type: z.literal("tool_called"), name: z.string().min(1) }),
  z.object({ type: z.literal("tool_not_called"), name: z.string().min(1) }),
  EvalStructuredOutputCheckSchema,
]);
export type EvalCheck = z.infer<typeof EvalCheckSchema>;

/**
 * Auto-generated regex fallback checks that match any non-empty output (`[\s\S]+`, `.*`, `.+`).
 * They add no real constraint; only kept as a schema placeholder when a task has no other checks.
 */
export function isPlaceholderEvalCheck(check: EvalCheck): boolean {
  if (check.type !== "regex") return false;
  const pattern = check.pattern.trim();
  return pattern === "[\\s\\S]+" || pattern === ".*" || pattern === ".+";
}

/** Drop placeholder checks whenever at least one real check exists (keeps the fallback if it is the only check). */
export function dropPlaceholderEvalChecks(checks: EvalCheck[]): EvalCheck[] {
  if (!checks.some(isPlaceholderEvalCheck)) return checks;
  const real = checks.filter((check) => !isPlaceholderEvalCheck(check));
  return real.length > 0 ? real : checks;
}

export const EVAL_MCP_REPLAY_TOOL_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/;
export const EvalMcpReplaySchema = z.object({
  /** Full MCP tool name as exposed to the model, e.g. "mcp__crm__get_order". */
  tool: z
    .string()
    .trim()
    .regex(EVAL_MCP_REPLAY_TOOL_PATTERN, "离线回放工具名只能包含字母、数字、下划线，且以字母或下划线开头"),
  /** Recorded call arguments (optional; used to pick the right stub when a tool was called several times). */
  args: z.unknown().optional(),
  /** Recorded tool result text returned to the model instead of calling the live MCP server. */
  result: z.string().max(200_000),
  isError: z.boolean().optional(),
  description: z.string().trim().max(500).optional(),
  /** Recorded tool call id (from the source session), used for human selection of replayed entries. */
  callId: z.string().trim().min(1).max(120).optional(),
});
export type EvalMcpReplay = z.infer<typeof EvalMcpReplaySchema>;

export const EvalContextMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().max(20_000),
});
export type EvalContextMessage = z.infer<typeof EvalContextMessageSchema>;

export const EvalTaskSplitSchema = z.enum(["target", "regression", "holdout"]);
export type EvalTaskSplit = z.infer<typeof EvalTaskSplitSchema>;

export const EvalTaskRootCauseSchema = z.enum(["skill", "prompt", "mcp", "mixed", "unactionable"]);
export type EvalTaskRootCause = z.infer<typeof EvalTaskRootCauseSchema>;

export const EvalTaskExpectationSchema = z.object({
  check: EvalCheckSchema,
  source: z.enum(["user", "analysis", "import"]),
  confirmed: z.boolean(),
  confirmedAt: z.number().optional(),
});
export type EvalTaskExpectation = z.infer<typeof EvalTaskExpectationSchema>;

export const EvalMcpReplayModeSchema = z.enum(["recorded", "baseline_mock"]);
export type EvalMcpReplayMode = z.infer<typeof EvalMcpReplayModeSchema>;

export const EvalMcpReplaySelectionSchema = z.object({
  /** recorded = replay MCP content recorded in the source session; baseline_mock = use baseline run MCP returns. */
  mode: EvalMcpReplayModeSchema,
  /** Call ids selected by a human before replay; omitted = all recorded entries. */
  includeCallIds: z.array(z.string().trim().min(1).max(120)).optional(),
  confirmed: z.boolean(),
  confirmedAt: z.number().optional(),
});
export type EvalMcpReplaySelection = z.infer<typeof EvalMcpReplaySelectionSchema>;

export const EvalTaskSourceSchema = z.object({
  sessionId: z.string(),
  entryIds: z.array(z.string()).optional(),
  turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
  importedAt: z.number(),
  analysisId: z.string().optional(),
});
export type EvalTaskSource = z.infer<typeof EvalTaskSourceSchema>;

export const EvalExampleSchema = z.object({
  finalText: z.string().max(20000),
  toolCalls: z.array(z.object({
    name: z.string().min(1), args: z.unknown(), isError: z.boolean(),
    verifiedResult: z.boolean().optional(),
  })).max(100),
});
export type EvalExample = z.infer<typeof EvalExampleSchema>;

/** Witnesses describe expected behavior and never execute example commands. */
export const EvalCalibrationSchema = z.object({
  positive: EvalExampleSchema,
  negative: EvalExampleSchema,
  /** Optional ambiguous witnesses that must route to human review instead of pass/fail. */
  ambiguous: z.array(EvalExampleSchema).max(20).optional(),
});

/** Validate a task's calibration witnesses against its current non-placeholder checks. */
export function evalCalibrationIssue(task: Pick<EvalTask, "checks" | "calibration">): string | undefined {
  if (!task.calibration) return undefined;
  const calibrated = task.checks.filter((check) => !isPlaceholderEvalCheck(check));
  if (calibrated.length === 0) return undefined;
  const accepts = (sample: EvalExample) =>
    calibrated.every((check) => evaluateCheck(check, sample.finalText, sample.toolCalls).passed);
  if (accepts(task.calibration.negative)) return "已知失败样本也能通过，请修订评分条件。";
  if (!accepts(task.calibration.positive)) return "可接受样本未通过，请核对评分条件和样本。";
  return undefined;
}
export const EvalTaskSchema = z.object({
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().max(120).optional(),
  prompt: z.string().trim().min(1).max(20_000),
  skill: z.string().trim().min(1).max(60).optional(),
  files: z.record(z.string(), z.string()).optional(),
  /** Offline MCP replay fixtures: recorded MCP tool results served by stub tools during isolated eval (ADR-013). */
  mcpReplay: z.array(EvalMcpReplaySchema).max(50).optional(),
  checks: z.array(EvalCheckSchema).min(1).max(50),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  /** Prior conversation turns replayed as context before `prompt` (multi-turn segment tasks). */
  context: z.array(EvalContextMessageSchema).max(200).optional(),
  /** Provenance of the task (session slice, turn/time range). */
  source: EvalTaskSourceSchema.optional(),
  /** Case split: target = problematic cases, regression = keep-old guard, holdout = gate/confirm only. */
  split: EvalTaskSplitSchema.optional(),
  rootCause: EvalTaskRootCauseSchema.optional(),
  calibration: EvalCalibrationSchema.optional(),
  /** Expected-check provenance and human confirmation state. */
  expectations: z.array(EvalTaskExpectationSchema).max(50).optional(),
  /** MCP replay selection confirmed before rerun. */
  mcpReplaySelection: EvalMcpReplaySelectionSchema.optional(),
  /**
   * True when the task intentionally tests recovery from a controlled tool failure. Tool errors from
   * the fixture are then business evidence, not a run fault (tool_error).
   */
  controlledToolFailure: z.boolean().optional(),
});
export type EvalTask = z.infer<typeof EvalTaskSchema>;

/**
 * A shell command made only of literal assignments performs no business work.
 * Matches one or more assignments (`page=2`, `a=1 b=2`); command substitutions and a
 * following executable may do real work, even though the command starts with an assignment.
 */
const INERT_ASSIGNMENTS =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:[A-Za-z0-9_./:@%+,=-]*|'[^']*'|"[^"$`\\]*"))(?:\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:[A-Za-z0-9_./:@%+,=-]*|'[^']*'|"[^"$`\\]*")))*$/;

/** Recognize standalone literal assignments without evaluating any shell input. */
export function evalCheckIssue(check: EvalCheck): string | undefined {
  if (check.type === "structured_output") {
    if (check.version !== EVAL_STRUCTURED_CHECK_VERSION) {
      return `不支持的检查版本：${check.version}（当前仅支持 ${EVAL_STRUCTURED_CHECK_VERSION}）`;
    }
    for (const assertion of check.assertions) {
      if (assertion.op !== "set_rule") continue;
      if (assertion.allowed && assertion.required) {
        const outside = assertion.required.filter((value) => !assertion.allowed!.includes(value));
        if (outside.length > 0) {
          return `字段 ${assertion.field} 的 required 包含 allowed 之外的值：${outside.join(", ")}`;
        }
      }
    }
    return undefined;
  }
  if (check.type !== "tool_succeeded" || check.name !== "bash") return undefined;
  const command = check.args?.command;
  if (typeof command !== "string") return undefined;
  if (INERT_ASSIGNMENTS.test(command.trim().replace(/;+$/, "").trim())) {
    return "仅执行 Shell 变量赋值即可通过，无法验证业务结果。请改为检查实际取得的数据或结论。";
  }
  return undefined;
}

/** Shared preflight for both stored suites and new candidate jobs. */
export function evalCriteriaIssue(suite: Pick<EvalSuite, "tasks">): string | undefined {
  for (const task of suite.tasks) {
    if (task.rootCause === "mcp") continue;
    for (const check of task.checks) {
      const issue = evalCheckIssue(check);
      if (issue) return `任务 ${task.id}：${issue}`;
    }
    // Calibration validates every real check, including analysis expectations that are
    // still awaiting confirmation, so a bad draft check is reported instead of silently ignored.
    if (task.calibration) {
      const calibrationIssue = evalCalibrationIssue(task);
      if (calibrationIssue) return `任务 ${task.id}：${calibrationIssue}`;
    }
    const checks = task.checks.filter(check => countsForScore(task, check));
    if (!checks.length) return `任务 ${task.id}：没有可验证的完成标准，不能用来判断修改是否有效。`;
  }
  return undefined;
}

function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a);
  return left.length === Object.keys(b).length && left.every(([key, value]) =>
    Object.hasOwn(b, key) && equalJson(value, (b as Record<string, unknown>)[key])
  );
}

function truncateText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export interface EvalCheckOutcome {
  passed: boolean;
  detail?: string;
  status: "pass" | "fail" | "needs_review";
  reviewReasons?: string[];
}

/** Parse a structured answer: a JSON object, optionally wrapped in a single markdown code fence. */
export function parseStructuredAnswer(finalText: string): Record<string, unknown> | null {
  let text = finalText.trim();
  if (!text) return null;
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(text);
  if (fenced?.[1] !== undefined) text = fenced[1].trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function describeFieldValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? "undefined" : truncateText(text, 120);
  } catch {
    return String(value);
  }
}

function evalStructuredAssertion(
  record: Record<string, unknown>,
  assertion: EvalStructuredAssertion,
): { passed: boolean; detail?: string } {
  const hasField = Object.hasOwn(record, assertion.field);
  const value = hasField ? record[assertion.field] : undefined;
  const missing = (): { passed: false; detail: string } => ({
    passed: false,
    detail: `缺少字段 ${assertion.field}`,
  });
  switch (assertion.op) {
    case "required": {
      if (!hasField || value === undefined) return missing();
      if (assertion.allowNull !== true && value === null) {
        return { passed: false, detail: `字段 ${assertion.field} 不能为 null` };
      }
      return { passed: true };
    }
    case "type": {
      if (!hasField || value === undefined) return missing();
      if (assertion.valueType === "string") {
        if (typeof value !== "string") return { passed: false, detail: `字段 ${assertion.field} 应为 string` };
        if (assertion.minLength !== undefined && value.length < assertion.minLength) {
          return { passed: false, detail: `字段 ${assertion.field} 长度不足 ${assertion.minLength}` };
        }
        return { passed: true };
      }
      if (assertion.valueType === "string_or_null") {
        if (value !== null && typeof value !== "string") {
          return { passed: false, detail: `字段 ${assertion.field} 应为 string 或 null` };
        }
        return { passed: true };
      }
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        return { passed: false, detail: `字段 ${assertion.field} 应为 string[]` };
      }
      if (assertion.minLength !== undefined && value.length < assertion.minLength) {
        return { passed: false, detail: `字段 ${assertion.field} 至少需要 ${assertion.minLength} 项` };
      }
      return { passed: true };
    }
    case "equals": {
      if (!hasField || value === undefined) return missing();
      if (!equalJson(value, assertion.value)) {
        return { passed: false, detail: `字段 ${assertion.field} 实际为 ${describeFieldValue(value)}，期望 ${describeFieldValue(assertion.value)}` };
      }
      return { passed: true };
    }
    case "one_of": {
      if (!hasField || value === undefined) return missing();
      if (!assertion.values.some((candidate) => equalJson(value, candidate))) {
        return { passed: false, detail: `字段 ${assertion.field} 实际为 ${describeFieldValue(value)}，不在允许取值内` };
      }
      return { passed: true };
    }
    case "not_one_of": {
      if (!hasField || value === undefined) return missing();
      if (assertion.values.some((candidate) => equalJson(value, candidate))) {
        return { passed: false, detail: `字段 ${assertion.field} 出现禁止取值 ${describeFieldValue(value)}` };
      }
      return { passed: true };
    }
    case "set_rule": {
      if (!hasField || value === undefined) return missing();
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        return { passed: false, detail: `字段 ${assertion.field} 应为 string[]` };
      }
      const set = new Set(value as string[]);
      const missingRequired = (assertion.required ?? []).filter((item) => !set.has(item));
      if (missingRequired.length > 0) {
        return { passed: false, detail: `字段 ${assertion.field} 缺少必需项：${missingRequired.join(", ")}` };
      }
      if (assertion.allowed) {
        const allowed = new Set(assertion.allowed);
        const unexpected = [...set].filter((item) => !allowed.has(item));
        if (unexpected.length > 0) {
          return { passed: false, detail: `字段 ${assertion.field} 包含不允许的取值：${unexpected.join(", ")}` };
        }
      }
      return { passed: true };
    }
  }
}

function evaluateStructuredOutput(
  check: Extract<EvalCheck, { type: "structured_output" }>,
  finalText: string,
): EvalCheckOutcome {
  const record = parseStructuredAnswer(finalText);
  if (!record) {
    return {
      passed: false,
      status: "fail",
      detail: `输出不是有效的 JSON 对象：${truncateText(finalText, 120) || "（空）"}`,
    };
  }
  for (const assertion of check.assertions) {
    const result = evalStructuredAssertion(record, assertion);
    if (!result.passed) {
      return { passed: false, status: "fail", detail: result.detail ?? "断言未通过" };
    }
  }
  const reviewReasons: string[] = [];
  for (const trigger of check.reviewTriggers ?? []) {
    const value = record[trigger.field];
    if (typeof value !== "string") continue;
    const matched = trigger.containsAny.filter((needle) => value.includes(needle));
    if (matched.length === 0) continue;
    const reason = `字段 ${trigger.field} 命中人工复核条件${trigger.description ? `：${trigger.description}` : ""}`;
    if (!reviewReasons.includes(reason)) reviewReasons.push(reason);
  }
  if (reviewReasons.length > 0) {
    return {
      passed: false,
      status: "needs_review",
      detail: reviewReasons.join("；"),
      reviewReasons,
    };
  }
  return { passed: true, status: "pass" };
}

/** Deterministic check evaluation with tri-state outcome (pass / fail / needs_review). */
export function evaluateCheckOutcome(check: EvalCheck, finalText: string, toolCalls: EvalExample["toolCalls"]): EvalCheckOutcome {
  const issue = evalCheckIssue(check);
  if (issue) return { passed: false, status: "fail", detail: issue };
  if (check.type === "structured_output") return evaluateStructuredOutput(check, finalText);
  switch (check.type) {
    case "contains": {
      const haystack = check.caseSensitive === false ? finalText.toLowerCase() : finalText;
      const needle = check.caseSensitive === false ? check.value.toLowerCase() : check.value;
      const passed = haystack.includes(needle);
      return passed ? { passed, status: "pass" } : { passed, status: "fail", detail: `实际输出：${truncateText(finalText, 120) || "（空）"}` };
    }
    case "not_contains": {
      const haystack = check.caseSensitive === false ? finalText.toLowerCase() : finalText;
      const needle = check.caseSensitive === false ? check.value.toLowerCase() : check.value;
      const passed = !haystack.includes(needle);
      return passed ? { passed, status: "pass" } : { passed, status: "fail", detail: "输出包含被禁止的内容" };
    }
    case "regex": {
      let re: RegExp;
      try {
        re = new RegExp(check.pattern, check.flags);
      } catch (err) {
        return { passed: false, status: "fail", detail: `正则无效：${err instanceof Error ? err.message : String(err)}` };
      }
      const passed = re.test(finalText);
      return passed ? { passed, status: "pass" } : { passed, status: "fail", detail: `实际输出：${truncateText(finalText, 120) || "（空）"}` };
    }
    case "tool_succeeded": {
      const passed = toolCalls.some((call) => {
        if (call.name !== check.name || call.isError || call.verifiedResult === false) return false;
        const actual = call.args;
        return Object.entries(check.args ?? {}).every(([key, value]) =>
          actual !== null && typeof actual === "object" && Object.hasOwn(actual, key)
          && equalJson((actual as Record<string, unknown>)[key], value)
        );
      });
      return passed ? { passed, status: "pass" } : { passed, status: "fail", detail: "没有成功且参数匹配的工具调用" };
    }
    case "tool_called": {
      const toolNames = toolCalls.map((call) => call.name);
      const passed = toolNames.includes(check.name);
      return passed ? { passed, status: "pass" } : { passed, status: "fail", detail: `实际调用：${toolNames.join(", ") || "无"}` };
    }
    case "tool_not_called": {
      const passed = !toolCalls.some((call) => call.name === check.name);
      return passed ? { passed, status: "pass" } : { passed, status: "fail", detail: `实际调用了 ${check.name}` };
    }
  }
}

export function evaluateCheck(check: EvalCheck, finalText: string, toolCalls: EvalExample["toolCalls"]): { passed: boolean; detail?: string } {
  const outcome = evaluateCheckOutcome(check, finalText, toolCalls);
  return outcome.detail !== undefined
    ? { passed: outcome.passed, detail: outcome.detail }
    : { passed: outcome.passed };
}

/** Human-readable description of one structured assertion (used by runtime, report and editor UI). */
export function describeStructuredAssertion(assertion: EvalStructuredAssertion): string {
  switch (assertion.op) {
    case "required":
      return assertion.allowNull ? `字段 ${assertion.field} 必填（可为 null）` : `字段 ${assertion.field} 必填`;
    case "type": {
      const typeLabel = assertion.valueType === "string"
        ? "字符串"
        : assertion.valueType === "string_array"
          ? "字符串数组"
          : "字符串或 null";
      return `字段 ${assertion.field} 类型为${typeLabel}${assertion.minLength !== undefined ? `（至少 ${assertion.minLength}）` : ""}`;
    }
    case "equals":
      return `字段 ${assertion.field} 等于 ${describeFieldValue(assertion.value)}`;
    case "one_of":
      return `字段 ${assertion.field} 属于 {${assertion.values.map(describeFieldValue).join(", ")}}`;
    case "not_one_of":
      return `字段 ${assertion.field} 不得为 {${assertion.values.map(describeFieldValue).join(", ")}}`;
    case "set_rule": {
      const parts: string[] = [];
      if (assertion.required?.length) parts.push(`必须包含 ${assertion.required.join(", ")}`);
      if (assertion.allowed) parts.push(`只允许 ${assertion.allowed.join(", ") || "（空）"}`);
      return `字段 ${assertion.field}${parts.length > 0 ? `：${parts.join("；")}` : "为字符串数组"}`;
    }
  }
}

export function describeEvalCheck(check: EvalCheck): string {
  switch (check.type) {
    case "contains":
      return `包含「${check.value}」`;
    case "not_contains":
      return `不包含「${check.value}」`;
    case "regex":
      return `匹配 /${check.pattern}/${check.flags ?? ""}`;
    case "tool_succeeded":
      return `成功调用工具 ${check.name}${check.args ? " " + JSON.stringify(check.args) : ""}`;
    case "tool_called":
      return `调用工具 ${check.name}`;
    case "tool_not_called":
      return `未调用工具 ${check.name}`;
    case "structured_output": {
      const base = `结构化输出 v${check.version}：${check.assertions.map(describeStructuredAssertion).join("；")}`;
      const triggers = check.reviewTriggers ?? [];
      return triggers.length > 0
        ? `${base}；待审触发：${triggers.map((t) => `${t.field} 含 [${t.containsAny.join(" | ")}]`).join("；")}`
        : base;
    }
  }
}

/** Checks that must never regress even when the task's mean score improves elsewhere. */
export function isProhibitionEvalCheck(check: EvalCheck): boolean {
  if (check.type === "not_contains" || check.type === "tool_not_called") return true;
  if (check.type === "structured_output") {
    return check.assertions.some((assertion) => assertion.op === "not_one_of");
  }
  return false;
}

/** Placeholders never score; analysis-derived expectations must be confirmed before they count. */
export function countsForScore(task: EvalTask, check: EvalCheck): boolean {
  if (isPlaceholderEvalCheck(check)) return false;
  const matching = task.expectations?.filter((e) => equalJson(e.check, check));
  return !matching?.length || matching.some((e) => e.confirmed || e.source !== "analysis");
}

export const EVAL_PRECHECK_STATUSES = ["eligible", "needs_review", "invalid"] as const;
export const EvalPrecheckStatusSchema = z.enum(EVAL_PRECHECK_STATUSES);
export type EvalPrecheckStatus = z.infer<typeof EvalPrecheckStatusSchema>;

export const EvalPrecheckIssueSchema = z.object({
  code: EvalReasonCodeSchema,
  message: z.string(),
});
export type EvalPrecheckIssue = z.infer<typeof EvalPrecheckIssueSchema>;

export const EvalPrecheckResultSchema = z.object({
  status: EvalPrecheckStatusSchema,
  issues: z.array(EvalPrecheckIssueSchema),
});
export type EvalPrecheckResult = z.infer<typeof EvalPrecheckResultSchema>;

function evaluateExampleOutcome(
  checks: EvalCheck[],
  example: EvalExample,
): { status: "pass" | "fail" | "needs_review"; details: string[] } {
  if (checks.length === 0) return { status: "fail", details: ["没有可评分的检查项"] };
  const details: string[] = [];
  let needsReview = false;
  let failed = false;
  for (const check of checks) {
    const outcome = evaluateCheckOutcome(check, example.finalText, example.toolCalls);
    if (outcome.status === "fail") {
      failed = true;
      details.push(outcome.detail ?? "检查未通过");
    } else if (outcome.status === "needs_review") {
      needsReview = true;
      details.push(...(outcome.reviewReasons ?? [outcome.detail ?? "需要人工复核"]));
    }
  }
  if (failed) return { status: "fail", details };
  if (needsReview) return { status: "needs_review", details };
  return { status: "pass", details };
}

/**
 * Automation preflight for one task:
 * - invalid: empty/placeholder/assignment-only checks, negative witness passes, positive witness fails,
 *   unsupported check version or malformed rule;
 * - needs_review: missing trusted positive/negative calibration, unconfirmed expectations, ambiguous
 *   business semantics (free-text keyword checks or ambiguity that cannot route to human review);
 * - eligible: everything else.
 */
export function precheckEvalTask(task: EvalTask): EvalPrecheckResult {
  if (task.rootCause === "mcp") return { status: "eligible", issues: [] };
  const invalid: EvalPrecheckIssue[] = [];
  const review: EvalPrecheckIssue[] = [];
  const prefix = `任务 ${task.id}：`;
  const invalidIssue = (message: string) => invalid.push({ code: "criteria_invalid", message: `${prefix}${message}` });
  const reviewIssue = (message: string) => review.push({ code: "evidence_missing", message: `${prefix}${message}` });

  if (task.checks.length === 0) invalidIssue("没有检查项，不能用来判断修改是否有效。");
  for (const check of task.checks) {
    const issue = evalCheckIssue(check);
    if (issue) invalidIssue(issue);
  }
  const realChecks = task.checks.filter((check) => !isPlaceholderEvalCheck(check));
  if (realChecks.length === 0 && task.checks.length > 0) {
    invalidIssue("只包含恒真占位检查，无法验证业务结果。");
  }
  if (realChecks.some((check) => check.type === "contains" || check.type === "not_contains" || check.type === "regex")) {
    reviewIssue("包含自由文本关键词/正则检查，无法可靠判定业务含义，需人工复核或改为结构化检查。");
  }
  if (!task.calibration) {
    reviewIssue("缺少可信的正反例校准。");
  } else {
    const positive = evaluateExampleOutcome(realChecks, task.calibration.positive);
    if (positive.status !== "pass") {
      invalidIssue("可接受样本未通过，请核对评分条件和样本。");
    }
    const negative = evaluateExampleOutcome(realChecks, task.calibration.negative);
    if (negative.status === "pass") {
      invalidIssue("已知失败样本也能通过，请修订评分条件。");
    } else if (negative.status === "needs_review") {
      reviewIssue("反例被路由到人工复核，无法确认评分条件能区分失败样本。");
    }
    for (const [index, example] of (task.calibration.ambiguous ?? []).entries()) {
      const ambiguous = evaluateExampleOutcome(realChecks, example);
      if (ambiguous.status !== "needs_review") {
        reviewIssue(`歧义样本 ${index + 1} 未被路由到人工复核，业务含义需人工确认。`);
      }
    }
  }
  const unconfirmed = (task.expectations ?? []).filter((expectation) => !expectation.confirmed).length;
  if (unconfirmed > 0) {
    reviewIssue(`存在 ${unconfirmed} 项未确认期望，需人工确认后重新评测。`);
  }
  const issues = [...invalid, ...review];
  return {
    status: invalid.length > 0 ? "invalid" : review.length > 0 ? "needs_review" : "eligible",
    issues,
  };
}

/** Aggregate automation precheck over a suite; any invalid task makes the whole suite invalid. */
export function precheckEvalSuite(suite: Pick<EvalSuite, "tasks">): EvalPrecheckResult {
  const results = suite.tasks.map(precheckEvalTask);
  const issues = results.flatMap((result) => result.issues);
  const status: EvalPrecheckStatus = results.some((result) => result.status === "invalid")
    ? "invalid"
    : results.some((result) => result.status === "needs_review")
      ? "needs_review"
      : "eligible";
  return { status, issues };
}

const EvalSuiteIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/, "任务集 id 只能包含字母、数字、._-，且以字母或数字开头")
  .refine((value) => !value.includes(".."), "任务集 id 不能包含 ..");

export const EvaluationPackInputSchema = z
  .object({
    ref: z.string().trim().min(1).max(120).optional(),
    version: z.string().trim().min(1).max(120),
    reviewedBy: z.string().trim().min(1).max(120),
  })
  .strict();
export type EvaluationPackInput = z.infer<typeof EvaluationPackInputSchema>;

export const ReviewEvaluationPackInputSchema = EvaluationPackInputSchema.omit({ ref: true }).extend({
  expectedUpdatedAt: z.number().int().nonnegative(),
}).strict();
export type ReviewEvaluationPackInput = z.infer<typeof ReviewEvaluationPackInputSchema>;

export const EvalSuiteInputSchema = z.object({
  id: EvalSuiteIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
  /** Bind the suite to a scenario (ADR-013): isolated runs use its model, skills, rules/prompts and offline MCP replay. */
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID").nullable().optional(),
  /** Human-approved preset evaluation pack metadata (version + reviewer); ref defaults to the suite id. */
  evaluationPack: EvaluationPackInputSchema.optional(),
  /** Explicit independence marker for preset-pack holdouts (default: inferred from source keys). */
  holdoutIndependent: z.boolean().optional(),
  tasks: z.array(EvalTaskSchema).min(1).max(100),
});
export type EvalSuiteInput = z.infer<typeof EvalSuiteInputSchema>;

export const EvalSuiteSchema = z.object({
  id: EvalSuiteIdSchema,
  name: z.string(),
  description: z.string().optional(),
  passThreshold: z.number().min(0).max(1),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable().optional(),
  /** Owning improvement cycle (set when the suite is created inside a cycle). */
  cycleId: z.string().optional(),
  /** Approved preset evaluation pack provenance (ref/version/reviewer). */
  evaluationPack: z
    .object({
      ref: z.string().trim().min(1).max(120),
      version: z.string().trim().min(1).max(120),
      reviewedBy: z.string().trim().min(1).max(120),
      /** Immutable digest of the approved pack scenarioId + tasks; any content change revokes approval. */
      contentDigest: z.string().trim().min(1).max(128).optional(),
    })
    .strict()
    .optional(),
  /** Server-owned; a retired approval version cannot be used again for this suite. */
  retiredPackVersions: z.array(z.string()).optional(),
  holdoutIndependent: z.boolean().optional(),
  tasks: z.array(EvalTaskSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

/** A request may select turns either by ordinal range or by time range, never both. */
function refineExclusiveRanges(value: { turnRange?: unknown; timeRange?: unknown }, ctx: z.RefinementCtx): void {
  if (value.turnRange !== undefined && value.timeRange !== undefined) {
    ctx.addIssue({ code: "custom", path: ["timeRange"], message: "不能同时指定轮次范围与时间段" });
  }
}

const sessionImportSelectionShape = {
  description: z.string().trim().max(1000).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
  /** Extra deterministic checks appended to the auto checks (MCP tool_called / non-empty output). */
  checks: z.array(EvalCheckSchema).max(50).optional(),
  /** Create one task per user turn instead of only the last user turn. */
  includeAllTurns: z.boolean().optional(),
  /** Only select user turns whose 1-based ordinal is within [from, to]; tasks carry prior context. */
  turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  /** Only select user turns whose entry timestamp (ms) is within [from, to]; tasks carry prior context. */
  timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
  /** Split label applied to imported tasks (target = problematic failure case, regression, holdout). */
  split: EvalTaskSplitSchema.optional(),
};

export const CreateEvalSuiteFromSessionInputSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(120),
    suiteId: EvalSuiteIdSchema,
    name: z.string().trim().min(1).max(120),
    ...sessionImportSelectionShape,
  })
  .superRefine(refineExclusiveRanges);
export type CreateEvalSuiteFromSessionInput = z.infer<typeof CreateEvalSuiteFromSessionInputSchema>;

export const EVAL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const EvalCandidateNameSchema = z
  .string()
  .trim()
  .regex(EVAL_NAME_PATTERN, "名称只能包含字母、数字、._-，且以字母或数字开头")
  .refine((value) => !value.includes(".."), "名称不能包含 ..");

export const EvalCandidateKindSchema = z.enum(["skill", "prompt"]);
export type EvalCandidateKind = z.infer<typeof EvalCandidateKindSchema>;

export const EvalCandidateTargetSchema = z.enum([
  "scenario_skill",
  "scenario_prompt",
  "scenario_system_prompt",
  "global_skill",
  "global_prompt",
]);
export type EvalCandidateTarget = z.infer<typeof EvalCandidateTargetSchema>;

const PROMPT_CANDIDATE_TARGETS: ReadonlySet<EvalCandidateTarget> = new Set([
  "scenario_prompt",
  "scenario_system_prompt",
  "global_prompt",
]);

function refineCandidateShape(
  value: { kind: EvalCandidateKind; target: EvalCandidateTarget; name?: string },
  ctx: z.RefinementCtx,
): void {
  const promptTarget = PROMPT_CANDIDATE_TARGETS.has(value.target);
  if (promptTarget && value.kind !== "prompt") {
    ctx.addIssue({ code: "custom", path: ["target"], message: "提示词目标只能用于 prompt 类型候选" });
  }
  if (!promptTarget && value.kind !== "skill") {
    ctx.addIssue({ code: "custom", path: ["target"], message: "技能目标只能用于 skill 类型候选" });
  }
  if (value.target === "scenario_system_prompt") return;
  if (!value.name) ctx.addIssue({ code: "custom", path: ["name"], message: "候选名称不能为空" });
}

export const EvalCandidateSchema = z
  .object({
    kind: EvalCandidateKindSchema,
    target: EvalCandidateTargetSchema,
    name: EvalCandidateNameSchema.optional(),
    content: z.string().min(1).max(100_000),
  })
  .superRefine(refineCandidateShape);
export type EvalCandidate = z.infer<typeof EvalCandidateSchema>;

export const EvalRunStatusSchema = z.enum(["running", "completed", "failed"]);
export type EvalRunStatus = z.infer<typeof EvalRunStatusSchema>;

export const EvalReplayStatsSchema = z.object({
  calls: z.number().int().nonnegative(),
  exact: z.number().int().nonnegative(),
  noArgs: z.number().int().nonnegative(),
  fallback: z.number().int().nonnegative(),
  misses: z.number().int().nonnegative(),
});
export type EvalReplayStats = z.infer<typeof EvalReplayStatsSchema>;

export const EvalCheckResultSchema = z.object({
  type: z.string(),
  description: z.string(),
  passed: z.boolean(),
  /** Tri-state check outcome; legacy results omit it (pass/fail derived from `passed`). */
  status: z.enum(["pass", "fail", "needs_review"]).optional(),
  detail: z.string().optional(),
});
export type EvalCheckResult = z.infer<typeof EvalCheckResultSchema>;

export const EvalUsageSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
  cost: z.number().nonnegative().optional(),
});
export type EvalUsage = z.infer<typeof EvalUsageSchema>;

export const MechanicalCheckResultSchema = z.object({
  id: z.string(),
  label: z.string(),
  level: z.enum(["block", "warn"]),
  passed: z.boolean(),
  detail: z.string().optional(),
});
export type MechanicalCheckResult = z.infer<typeof MechanicalCheckResultSchema>;

export const EvalTaskOutcomeSchema = z.enum(["passed", "failed", "needs_review", "run_error"]);
export type EvalTaskOutcome = z.infer<typeof EvalTaskOutcomeSchema>;

export const EvalTaskResultSchema = z.object({
  taskId: z.string(),
  taskName: z.string().optional(),
  score: z.number(),
  passed: z.boolean(),
  checks: z.array(EvalCheckResultSchema),
  finalText: z.string().optional(),
  toolCalls: z.array(z.string()).optional(),
  /** True when at least one tool call in this task reported an error. */
  toolError: z.boolean().optional(),
  /** Raw error/stopReason text, always preserved for run faults. */
  error: z.string().optional(),
  /** Tri-state/business-vs-run distinction; legacy results omit it. */
  outcome: EvalTaskOutcomeSchema.optional(),
  /** Unified reason codes; raw error text stays in `error`. */
  reasonCodes: z.array(EvalReasonCodeSchema).optional(),
  /** Present when an answer cannot be proven deterministically and needs human review. */
  pendingReview: z.object({ reasons: z.array(z.string()) }).optional(),
  durationMs: z.number().optional(),
  rootCause: EvalTaskRootCauseSchema.optional(),
  /** Per-check score vector (e.g. "0:contains" → 1 | 0) for Pareto/compare display. */
  vector: z.record(z.string(), z.number()).optional(),
  /** Offline replay quality counters for this task (mismatch rate = (fallback + misses) / calls). */
  replay: EvalReplayStatsSchema.optional(),
  /** Reference to the full trajectory artifact under $AGENT_HOME/evals/ (e.g. artifacts/<runId>/<taskId>.json). */
  traceRef: z.string().optional(),
  /** MCP tool calls and returns captured during this task (used as baseline MCP mock fixtures). */
  capturedMcpReplay: z.array(EvalMcpReplaySchema).optional(),
  /** Token usage of the isolated run for this task (when the model reports usage). */
  usage: EvalUsageSchema.optional(),
});
export type EvalTaskResult = z.infer<typeof EvalTaskResultSchema>;

export const EvalRunCandidateRefSchema = z.object({
  kind: EvalCandidateKindSchema,
  target: EvalCandidateTargetSchema,
  name: z.string(),
});
export type EvalRunCandidateRef = z.infer<typeof EvalRunCandidateRefSchema>;

/** Grading semantics version recorded on each run; runs under another version must be evaluated again. */
export const EVAL_GRADING_VERSION = 3 as const;

export const EvalRunSchema = z.object({
  id: z.string(),
  suiteId: z.string(),
  suiteName: z.string().optional(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable().optional(),
  candidate: EvalRunCandidateRefSchema.nullable(),
  candidateContent: z.string().nullable().optional(),
  status: EvalRunStatusSchema,
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  score: z.number().optional(),
  passed: z.boolean().optional(),
  error: z.string().optional(),
  /** Unified run-level reason codes (raw errors stay in `error`). */
  reasonCodes: z.array(EvalReasonCodeSchema).optional(),
  /** Mean score over business-scored results (excludes run_error and needs_review results). */
  businessScore: z.number().optional(),
  /** Count of task results classified as run_error. */
  runErrorCount: z.number().int().nonnegative().optional(),
  /** Count of task results awaiting human review (pendingReview). */
  pendingReviewCount: z.number().int().nonnegative().optional(),
  results: z.array(EvalTaskResultSchema),
  /** Per-task score vector (taskId → score) used for Pareto/no-regression gating. */
  scoreVector: z.record(z.string(), z.number()).optional(),
  /** Mean score over editable tasks (excludes tasks whose rootCause is "mcp"). */
  editableScore: z.number().optional(),
  /** Task ids blocked by MCP root cause (excluded from editable score and candidate gate). */
  blockedByMcp: z.array(z.string()).optional(),
  /** Aggregate offline replay stats across tasks. */
  replay: EvalReplayStatsSchema.optional(),
  /** Where MCP replay fixtures came from for this run. */
  mcpReplaySource: z.enum(["none", "session_recorded", "baseline"]).optional(),
  /** Fixture set per task id (taskId → fixtureSetId). */
  fixtureSetIds: z.record(z.string(), z.string()).optional(),
  /** Whether MCP mock (baseline MCP returns as replay) was requested for this run. */
  mcpMock: z.boolean().optional(),
  /** Aggregated MCP calls and returns captured during this run (baseline capture source). */
  capturedMcpReplay: z.array(EvalMcpReplaySchema).optional(),
  /** Evolution run that produced this candidate evaluation (Phase 3). */
  evolutionRunId: z.string().optional(),
  /** Evolution candidate id that produced this run (Phase 3). */
  candidateId: z.string().optional(),
  /** Suite `updatedAt` revision at the time this run started; used to detect stale baselines after task edits. */
  suiteUpdatedAt: z.number(),
  /** Number stored as-is so older runs stay readable; only EVAL_GRADING_VERSION is current. */
  gradingVersion: z.number().int().positive().optional(),
  environmentDigest: z.string().optional(),
  /** Aggregated token usage across tasks (present when the model reports usage). */
  usage: z
    .object({
      totalTokens: z.number().nonnegative(),
      avgTokensPerTask: z.number().nonnegative(),
    })
    .optional(),
});
export type EvalRun = z.infer<typeof EvalRunSchema>;

export const CreateEvalRunInputSchema = z.object({
  suiteId: z.string().trim().min(1).max(80),
  candidate: EvalCandidateSchema.optional(),
  /** When true, run baseline first and replay its captured MCP returns for the candidate. */
  mcpMock: z.boolean().optional(),
});
export type CreateEvalRunInput = z.infer<typeof CreateEvalRunInputSchema>;

export const EvalProposalStatusSchema = z.enum(["draft", "checks_failed", "passed", "failed", "promoted", "rejected"]);
export type EvalProposalStatus = z.infer<typeof EvalProposalStatusSchema>;

export const EvalProposalOriginSchema = z.object({
  analysisId: z.string().optional(),
  evolutionRunId: z.string().optional(),
  candidateId: z.string().optional(),
});
export type EvalProposalOrigin = z.infer<typeof EvalProposalOriginSchema>;

export const CreateEvalProposalInputSchema = z
  .object({
    kind: EvalCandidateKindSchema,
    target: EvalCandidateTargetSchema,
    name: EvalCandidateNameSchema.optional(),
    content: z.string().min(1).max(100_000),
    suiteId: z.string().trim().min(1).max(80),
    rationale: z.string().trim().max(4000).optional(),
    origin: EvalProposalOriginSchema.optional(),
  })
  .superRefine(refineCandidateShape);
export type CreateEvalProposalInput = z.infer<typeof CreateEvalProposalInputSchema>;

export const UpdateEvalProposalInputSchema = z.object({
  target: EvalCandidateTargetSchema.optional(),
  name: EvalCandidateNameSchema.optional(),
  content: z.string().min(1).max(100_000).optional(),
  suiteId: z.string().trim().min(1).max(80).optional(),
  rationale: z.string().trim().max(4000).optional(),
});
export type UpdateEvalProposalInput = z.infer<typeof UpdateEvalProposalInputSchema>;

export const EvalProposalSchema = z.object({
  id: z.string(),
  kind: EvalCandidateKindSchema,
  target: EvalCandidateTargetSchema,
  name: z.string(),
  content: z.string(),
  rationale: z.string().optional(),
  suiteId: z.string(),
  /** Owning improvement cycle. */
  cycleId: z.string().optional(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable().optional(),
  origin: EvalProposalOriginSchema.optional(),
  status: EvalProposalStatusSchema,
  baselineRunId: z.string().optional(),
  evalRunId: z.string().optional(),
  baselineScore: z.number().optional(),
  evalScore: z.number().optional(),
  gatePassed: z.boolean().optional(),
  /** Advisory result from one isolated target case; never approval evidence. */
  quickCheck: z.object({
    taskId: z.string(),
    baselineScore: z.number(),
    candidateScore: z.number(),
    passed: z.boolean(),
    reasons: z.array(z.string()),
    reasonCodes: z.array(EvalReasonCodeSchema).optional(),
    mcpMock: z.boolean(),
  }).optional(),
  /** Gate failure reasons recorded at evaluation time (empty/undefined when passed). */
  gateReasons: z.array(z.string()).optional(),
  /** Unified reason codes corresponding to gateReasons. */
  gateReasonCodes: z.array(EvalReasonCodeSchema).optional(),
  /** Deterministic mechanical checks run before evaluation. */
  mechanicalChecks: z.array(MechanicalCheckResultSchema).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  evaluatedAt: z.number().optional(),
  promotedAt: z.number().optional(),
  promotedPath: z.string().optional(),
  gitCommit: z.string().optional(),
  gitError: z.string().optional(),
  previousContent: z.string().nullable().optional(),
  rejectReason: z.string().optional(),
});
export type EvalProposal = z.infer<typeof EvalProposalSchema>;

export const EvaluateProposalInputSchema = z.object({
  suiteId: z.string().trim().min(1).max(80).optional(),
  /** When true, baseline is captured first and its MCP returns are replayed for the candidate. */
  mcpMock: z.boolean().optional(),
});
export type EvaluateProposalInput = z.infer<typeof EvaluateProposalInputSchema>;

export const RejectProposalInputSchema = z.object({
  reason: z.string().trim().max(1000).optional(),
});
export type RejectProposalInput = z.infer<typeof RejectProposalInputSchema>;

// ---------------------------------------------------------------------------
// Evals v2 — MCP replay fixture sets, advice (MCP recommendations) and jobs
// ---------------------------------------------------------------------------

export const McpFixtureSetSourceSchema = z.enum(["session_recorded", "baseline"]);
export type McpFixtureSetSource = z.infer<typeof McpFixtureSetSourceSchema>;

export const McpFixtureSetSchema = z.object({
  id: z.string(),
  source: McpFixtureSetSourceSchema,
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable(),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
  evolutionRunId: z.string().optional(),
  createdAt: z.number(),
  entries: z.array(EvalMcpReplaySchema),
  selection: z.object({
    includeCallIds: z.array(z.string()).optional(),
    confirmed: z.boolean(),
    confirmedAt: z.number().optional(),
  }),
});
export type McpFixtureSet = z.infer<typeof McpFixtureSetSchema>;

export const EvalAdviceLayerSchema = z.enum(["scenario", "server", "tool", "permission"]);
export type EvalAdviceLayer = z.infer<typeof EvalAdviceLayerSchema>;

export const EvalAdviceStatusSchema = z.enum(["open", "accepted", "dismissed", "applied"]);
export type EvalAdviceStatus = z.infer<typeof EvalAdviceStatusSchema>;

export const EvalAdviceSourceSchema = z.object({
  sessionId: z.string().optional(),
  entryIds: z.array(z.string()).optional(),
  analysisId: z.string().optional(),
  /** Diagnosis finding that produced this advice (for per-finding advice counts in reports). */
  findingId: z.string().optional(),
  evolutionRunId: z.string().optional(),
});
export type EvalAdviceSource = z.infer<typeof EvalAdviceSourceSchema>;

export const EvalAdviceEvidenceSchema = z.object({
  sessionId: z.string(),
  entryId: z.string().optional(),
  excerpt: z.string().max(2000),
});
export type EvalAdviceEvidence = z.infer<typeof EvalAdviceEvidenceSchema>;

export const EvalAdviceSchema = z.object({
  id: z.string(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN),
  source: EvalAdviceSourceSchema.optional(),
  layer: EvalAdviceLayerSchema,
  server: z.string().optional(),
  tool: z.string().optional(),
  category: z.string().trim().min(1).max(80),
  finding: z.string().trim().min(1).max(4000),
  suggestion: z.string().trim().min(1).max(4000),
  /** Only whitelisted safe patches (scenario.mcpServers / scenario.permissions) may be auto-applied. */
  configPatch: z.unknown().optional(),
  evidence: z.array(EvalAdviceEvidenceSchema).max(100),
  confidence: z.number().min(0).max(1).optional(),
  status: EvalAdviceStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  appliedAt: z.number().optional(),
});
export type EvalAdvice = z.infer<typeof EvalAdviceSchema>;

export const CreateEvalAdviceInputSchema = EvalAdviceSchema.omit({
  id: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  appliedAt: true,
}).extend({
  source: EvalAdviceSourceSchema.optional(),
  evidence: z.array(EvalAdviceEvidenceSchema).max(100).optional(),
});
export type CreateEvalAdviceInput = z.infer<typeof CreateEvalAdviceInputSchema>;

export const UpdateEvalAdviceStatusInputSchema = z.object({
  status: z.enum(["open", "accepted", "dismissed"]),
});
export type UpdateEvalAdviceStatusInput = z.infer<typeof UpdateEvalAdviceStatusInputSchema>;

export const EvalJobKindSchema = z.enum(["eval_run", "proposal_evaluate", "evolution_run", "cycle_post_check", "cycle_analyze", "cycle_candidate"]);
export type EvalJobKind = z.infer<typeof EvalJobKindSchema>;

export const EvalJobStatusSchema = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
export type EvalJobStatus = z.infer<typeof EvalJobStatusSchema>;

export const EvalJobProgressSchema = z.object({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  message: z.string().optional(),
});
export type EvalJobProgress = z.infer<typeof EvalJobProgressSchema>;

export const EvalJobSchema = z.object({
  id: z.string(),
  kind: EvalJobKindSchema,
  status: EvalJobStatusSchema,
  /** Owning improvement cycle (when the job belongs to a cycle) so the UI can scope progress and cancel. */
  cycleId: z.string().optional(),
  /** Target record the job works on (suite / proposal / evolution / cycle id), known before completion. */
  targetId: z.string(),
  /** Automation step operation key persisted alongside the job at registration (A03). */
  operationKey: z.string().trim().min(1).max(240).optional(),
  /** Attempt revision captured at job registration (A03 completion callback check). */
  attemptRevision: z.number().int().nonnegative().optional(),
  progress: EvalJobProgressSchema.optional(),
  resultRef: z.object({ kind: z.string(), id: z.string() }).optional(),
  error: z.string().optional(),
  createdAt: z.number(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
});
export type EvalJob = z.infer<typeof EvalJobSchema>;

export const ConfirmEvalTaskExpectationsInputSchema = z.object({
  /** Replace checks with human-confirmed expectations; omitted = confirm existing/import-derived expectations. */
  checks: z.array(EvalCheckSchema).min(1).max(50).optional(),
  /** Calibration witnesses: omit to keep, null to remove, or provide replacement samples. */
  calibration: EvalCalibrationSchema.nullable().optional(),
  /** Case split: omit to keep, null to clear, or provide a new value. */
  split: EvalTaskSplitSchema.nullable().optional(),
  /** Root cause: omit to keep, null to clear, or provide a new value. */
  rootCause: EvalTaskRootCauseSchema.nullable().optional(),
});
export type ConfirmEvalTaskExpectationsInput = z.infer<typeof ConfirmEvalTaskExpectationsInputSchema>;

export const ConfirmRecordedMcpReplayInputSchema = z.object({
  /** Selected recorded call ids to include in replay; omitted = all recorded entries. */
  includeCallIds: z.array(z.string().trim().min(1).max(120)).optional(),
});
export type ConfirmRecordedMcpReplayInput = z.infer<typeof ConfirmRecordedMcpReplayInputSchema>;

// ---------------------------------------------------------------------------
// Evals v2 — Phase 2: chain analysis (diagnosis) and single-candidate drafts
// ---------------------------------------------------------------------------

export const EvalDiagnosisSuggestedTargetSchema = z.object({
  target: EvalCandidateTargetSchema,
  /** Existing or new skill / prompt snippet name (omitted for systemPrompt targets). */
  name: EvalCandidateNameSchema.optional(),
});
export type EvalDiagnosisSuggestedTarget = z.infer<typeof EvalDiagnosisSuggestedTargetSchema>;

export const EvalDiagnosisFindingSchema = z.object({
  id: z.string(),
  /** 1-based user turn ordinal the finding refers to. */
  turnIndex: z.number().int().min(1),
  category: EvalTaskRootCauseSchema,
  rootCause: z.string(),
  evidence: z
    .array(z.object({ entryId: z.string().optional(), excerpt: z.string().max(2000) }))
    .max(50),
  confidence: z.number().min(0).max(1),
  suggestion: z.string().optional(),
  observableCheck: EvalToolSucceededCheckSchema.optional(),
  /** A reference acceptable response for this turn, written from cited evidence. */
  positiveExample: EvalExampleSchema.optional(),
  /** Short literal expected-output keyword draft (becomes an unconfirmed `contains` expectation on task drafts). */
  expectation: z.string().optional(),
  /** Recommended candidate slot(s) for fixing this finding (skill vs prompt/systemPrompt). */
  suggestedTargets: z.array(EvalDiagnosisSuggestedTargetSchema).max(5).optional(),
});
export type EvalDiagnosisFinding = z.infer<typeof EvalDiagnosisFindingSchema>;

export const EvalDiagnosisSourceSchema = z.object({
  sessionId: z.string(),
  turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
  entryIds: z.array(z.string()).optional(),
  problemNote: z.string().max(4000).optional(),
});
export type EvalDiagnosisSource = z.infer<typeof EvalDiagnosisSourceSchema>;

export const EvalDiagnosisStageSchema = z.object({
  phase: z.enum(["baseline", "reflection", "evaluation"]),
  message: z.string(),
  updatedAt: z.number(),
});
export type EvalDiagnosisStage = z.infer<typeof EvalDiagnosisStageSchema>;

export const EvalDiagnosisSchema = z.object({
  id: z.string(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN),
  source: EvalDiagnosisSourceSchema,
  model: z.string().optional(),
  summary: z.string(),
  findings: z.array(EvalDiagnosisFindingSchema),
  /** Target tasks drafted from the selected turns (editable findings only; expectations may be unconfirmed). */
  taskDrafts: z.array(EvalTaskSchema).optional(),
  /** MCP advice records created from mcp/mixed findings. */
  adviceIds: z.array(z.string()).optional(),
  /** Live stage while single-candidate generation is running (cleared when it finishes). */
  generationStage: EvalDiagnosisStageSchema.optional(),
  createdAt: z.number(),
});
export type EvalDiagnosis = z.infer<typeof EvalDiagnosisSchema>;

export const CreateEvalDiagnosisInputSchema = z.object({
  sessionId: z.string().trim().min(1).max(120),
  turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
  problemNote: z.string().trim().max(4000).optional(),
  /** Optional user-supplied expected checks for the generated task drafts (confirmed user expectations). */
  checks: z.array(EvalCheckSchema).max(50).optional(),
});
export type CreateEvalDiagnosisInput = z.infer<typeof CreateEvalDiagnosisInputSchema>;

export const CreateEvalSuiteFromDiagnosisInputSchema = z.object({
  suiteId: EvalSuiteIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
});
export type CreateEvalSuiteFromDiagnosisInput = z.infer<typeof CreateEvalSuiteFromDiagnosisInputSchema>;

export const GenerateEvalCandidateInputSchema = z.object({
  suiteId: z.string().trim().min(1).max(80),
});
export type GenerateEvalCandidateInput = z.infer<typeof GenerateEvalCandidateInputSchema>;

// ---------------------------------------------------------------------------
// Evals v2 — Phase 3: GEPA evolution runs
// ---------------------------------------------------------------------------

export const EvolutionObjectiveMetricSchema = z.enum(["task_score", "latency_ms", "tool_calls"]);
export type EvolutionObjectiveMetric = z.infer<typeof EvolutionObjectiveMetricSchema>;

export const EvolutionObjectiveSchema = z.object({
  metrics: z.array(EvolutionObjectiveMetricSchema).min(1).max(3),
  epsilon: z.number().min(0).max(1),
});
export type EvolutionObjective = z.infer<typeof EvolutionObjectiveSchema>;

export const EvolutionBudgetSchema = z.object({
  maxGenerations: z.number().int().min(0).max(50),
  maxEvalRuns: z.number().int().min(1).max(500),
  maxCandidates: z.number().int().min(1).max(100).optional(),
  maxReflectionCalls: z.number().int().min(0).max(200).optional(),
  wallClockMs: z.number().int().min(1000).max(3_600_000).optional(),
});
export type EvolutionBudget = z.infer<typeof EvolutionBudgetSchema>;

export const EvolutionBudgetInputSchema = z.object({
  maxGenerations: z.number().int().min(0).max(50).optional(),
  maxEvalRuns: z.number().int().min(1).max(500).optional(),
  maxCandidates: z.number().int().min(1).max(100).optional(),
  maxReflectionCalls: z.number().int().min(0).max(200).optional(),
  wallClockMs: z.number().int().min(1000).max(3_600_000).optional(),
});
export type EvolutionBudgetInput = z.infer<typeof EvolutionBudgetInputSchema>;

export const EvolutionCandidateOriginSchema = z.enum(["seed", "analysis", "reflection", "merge"]);
export type EvolutionCandidateOrigin = z.infer<typeof EvolutionCandidateOriginSchema>;

export const EvolutionCandidateSchema = z.object({
  id: z.string(),
  parents: z.array(z.string()),
  generation: z.number().int().min(0),
  origin: EvolutionCandidateOriginSchema,
  kind: EvalCandidateKindSchema,
  target: EvalCandidateTargetSchema,
  name: z.string().optional(),
  content: z.string().min(1).max(100_000),
  rationale: z.string().optional(),
  /** Per-task score vector (taskId → score) from the candidate's latest evaluation. */
  perTask: z.record(z.string(), z.number()),
  /** Mean score over editable tasks (excludes rootCause "mcp"). */
  editableScore: z.number().optional(),
  /** Objective metrics for Pareto / audit (task_score higher is better; latency_ms/tool_calls lower is better). */
  metrics: z.record(z.string(), z.number()).optional(),
  feasible: z.boolean(),
  error: z.string().optional(),
  eliminatedBy: z.string().optional(),
  runId: z.string().optional(),
  proposalId: z.string().optional(),
  replay: EvalReplayStatsSchema.optional(),
  /** Deterministic mechanical checks computed before evaluation. */
  mechanicalChecks: z.array(MechanicalCheckResultSchema).optional(),
  /** True while this candidate is being generated/evaluated (checkpoint written before evaluation starts). */
  evaluating: z.boolean().optional(),
  createdAt: z.number(),
});
export type EvolutionCandidate = z.infer<typeof EvolutionCandidateSchema>;

export const EvolutionStatusSchema = z.enum(["queued", "running", "completed", "paused", "failed", "cancelled"]);
export type EvolutionStatus = z.infer<typeof EvolutionStatusSchema>;

export const EvolutionStopReasonSchema = z.enum([
  "max_generations",
  "eval_budget",
  "reflection_budget",
  "candidate_budget",
  "wall_clock",
  "plateau",
  "needs_review",
  "cancelled",
  "failed",
  "completed",
]);
export type EvolutionStopReason = z.infer<typeof EvolutionStopReasonSchema>;

export const EvolutionStagePhaseSchema = z.enum([
  "baseline",
  "seed",
  "reflection",
  "evaluation",
  "finalizing",
]);
export type EvolutionStagePhase = z.infer<typeof EvolutionStagePhaseSchema>;

export const EvolutionStageSchema = z.object({
  phase: EvolutionStagePhaseSchema,
  message: z.string(),
  updatedAt: z.number(),
  /** When the current step (phase + candidate/step message) started; task progress updates preserve it. */
  stepStartedAt: z.number().optional(),
  generation: z.number().int().min(0).optional(),
  candidateId: z.string().optional(),
  /** Task the current isolated evaluation is executing (0-based taskIndex). */
  taskId: z.string().optional(),
  taskIndex: z.number().int().min(0).optional(),
  taskTotal: z.number().int().min(1).optional(),
  evalRuns: z.number().int().nonnegative().optional(),
  maxEvalRuns: z.number().int().nonnegative().optional(),
});
export type EvolutionStage = z.infer<typeof EvolutionStageSchema>;

export const EvolutionEventSchema = z.object({
  id: z.string(),
  ts: z.number(),
  phase: EvolutionStagePhaseSchema,
  message: z.string(),
  generation: z.number().int().min(0).optional(),
  candidateId: z.string().optional(),
  taskId: z.string().optional(),
});
export type EvolutionEvent = z.infer<typeof EvolutionEventSchema>;

export const EvolutionCostSchema = z.object({
  evalRuns: z.number().int().nonnegative(),
  reflectionCalls: z.number().int().nonnegative(),
  judgeCalls: z.number().int().nonnegative().optional(),
  tokens: z.number().int().nonnegative().optional(),
  wallClockMs: z.number().int().nonnegative().optional(),
});
export type EvolutionCost = z.infer<typeof EvolutionCostSchema>;

export const EvolutionRunSchema = z.object({
  id: z.string(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable().optional(),
  suiteId: z.string(),
  /** Owning improvement cycle. */
  cycleId: z.string().optional(),
  analysisId: z.string().optional(),
  mcpMock: z.boolean(),
  baselineRunId: z.string().optional(),
  /** Per-task baseline fixture set ids used for every candidate when mcpMock is on. */
  fixtureSetIds: z.record(z.string(), z.string()).optional(),
  status: EvolutionStatusSchema,
  objective: EvolutionObjectiveSchema,
  budget: EvolutionBudgetSchema,
  generation: z.number().int().min(0),
  candidates: z.array(EvolutionCandidateSchema),
  frontier: z.array(z.string()),
  bestCandidateId: z.string().optional(),
  cost: EvolutionCostSchema.optional(),
  /** Live phase of the currently running step (cleared once the evolution reaches a terminal status). */
  stage: EvolutionStageSchema.optional(),
  /** Chronological activity log (stages, model calls, task starts/completions, candidate results). */
  events: z.array(EvolutionEventSchema).optional(),
  stopReason: EvolutionStopReasonSchema.optional(),
  jobId: z.string().optional(),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  error: z.string().optional(),
});
export type EvolutionRun = z.infer<typeof EvolutionRunSchema>;

export const EvolutionSeedCandidateSchema = z
  .object({
    kind: EvalCandidateKindSchema,
    target: EvalCandidateTargetSchema,
    name: EvalCandidateNameSchema.optional(),
    content: z.string().min(1).max(100_000),
    rationale: z.string().trim().max(4000).optional(),
  })
  .superRefine(refineCandidateShape);
export type EvolutionSeedCandidate = z.infer<typeof EvolutionSeedCandidateSchema>;

export const CreateEvolutionRunInputSchema = z
  .object({
    suiteId: z.string().trim().min(1).max(80),
    analysisId: z.string().trim().min(1).max(120).optional(),
    seeds: z.array(EvolutionSeedCandidateSchema).min(1).max(20).optional(),
    mcpMock: z.boolean().optional(),
    objective: z
      .object({
        metrics: z.array(EvolutionObjectiveMetricSchema).min(1).max(3).optional(),
        epsilon: z.number().min(0).max(1).optional(),
      })
      .optional(),
    budget: EvolutionBudgetInputSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.analysisId && (!value.seeds || value.seeds.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["seeds"],
        message: "演化需要 analysisId 或至少一个种子候选（seeds）",
      });
    }
  });
export type CreateEvolutionRunInput = z.infer<typeof CreateEvolutionRunInputSchema>;

// ---------------------------------------------------------------------------
// Eval cycles (explicit improvement-loop workflow objects)
// ---------------------------------------------------------------------------

export const EvalBaselineModeSchema = z.enum(["recorded", "baseline_mock"]);
export type EvalBaselineMode = z.infer<typeof EvalBaselineModeSchema>;

export const EvalCycleStatusSchema = z.enum([
  "draft",
  "analyzing",
  "ready",
  "evolving",
  "awaiting_approval",
  "promoted",
  "abandoned",
  "archived",
]);
export type EvalCycleStatus = z.infer<typeof EvalCycleStatusSchema>;

export const EvalCycleActiveStatuses: EvalCycleStatus[] = [
  "draft",
  "analyzing",
  "ready",
  "evolving",
  "awaiting_approval",
  "promoted",
];

export const EvalCycleEventActorSchema = z.enum(["user", "system", "model"]);
export type EvalCycleEventActor = z.infer<typeof EvalCycleEventActorSchema>;

export const EvalCycleEventSchema = z.object({
  id: z.string(),
  ts: z.number(),
  kind: z.string(),
  actor: EvalCycleEventActorSchema,
  message: z.string(),
  ref: z
    .object({
      type: z.string(),
      id: z.string(),
    })
    .optional(),
});
export type EvalCycleEvent = z.infer<typeof EvalCycleEventSchema>;

export const EvalDiscoveryEvidenceSchema = z.object({
  observedAt: z.number(),
  runId: z.string(),
  kind: z.enum(["correction", "feedback", "tool_failures"]),
  fingerprint: z.string(),
  tool: z.string().optional(),
  callIds: z.array(z.string()).max(2).optional(),
  /** Deterministic tool failure class (D02; absent in legacy records). */
  errorClass: z.string().max(80).optional(),
  /** Normalized business object for deterministic grouping (hashable identifier only). */
  objectKey: z.string().max(200).optional(),
  /** Precise reply turn entry reference when available. */
  entryId: z.string().optional(),
  /** D02 link trace fields (optional, absent in legacy auto drafts). */
  issueId: z.string().optional(),
  generation: z.number().int().positive().optional(),
  intentId: z.string().optional(),
  signalIds: z.array(z.string()).max(100).optional(),
  /** D03 policy authorization snapshot used when an auto cycle was created. */
  policyRevision: z.number().int().positive().optional(),
  policyMode: z.enum(["off", "observe", "assist", "improve"]).optional(),
});
export type EvalDiscoveryEvidence = z.infer<typeof EvalDiscoveryEvidenceSchema>;

export const EvalCycleSourceSchema = z.object({
  discovery: EvalDiscoveryEvidenceSchema.optional(),
  sessionId: z.string().trim().min(1).max(120),
  sessionTitle: z.string().optional(),
  turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
});
export type EvalCycleSource = z.infer<typeof EvalCycleSourceSchema>;

export const CreateEvalCycleInputSchema = z.object({
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  sessionId: z.string().trim().min(1).max(120),
  sessionTitle: z.string().trim().max(200).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  /** Goal / problem statement; also used as the analysis problem note. */
  goal: z.string().trim().max(4000).optional(),
  turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
}).superRefine(refineExclusiveRanges);
export type CreateEvalCycleInput = z.infer<typeof CreateEvalCycleInputSchema>;

export const UpdateEvalCycleInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  goal: z.string().trim().max(4000).optional(),
});
export type UpdateEvalCycleInput = z.infer<typeof UpdateEvalCycleInputSchema>;

export const EvalCycleSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string().optional(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN),
  source: EvalCycleSourceSchema,
  /** Latest diagnosis produced inside this cycle (diagnoses themselves live in 诊断管理 and can be reused). */
  diagnosisId: z.string().optional(),
  /** The cycle's task suite (one suite belongs to at most one cycle). */
  suiteId: z.string().optional(),
  baselineRunId: z.string().optional(),
  baselineScore: z.number().optional(),
  /** Current improvement-round approval baseline per eval mode; cleared after each promotion. */
  workingBaselineRunIds: z.object({
    recorded: z.string().optional(),
    baseline_mock: z.string().optional(),
  }),
  /** Server-computed staleness of each working baseline slot (true when missing, mismatched or stale). */
  workingBaselineStale: z
    .object({
      recorded: z.boolean().optional(),
      baseline_mock: z.boolean().optional(),
    })
    .optional(),
  /** True when the bound suite was edited after the locked baseline ran; the baseline must be re-run. */
  baselineStale: z.boolean().optional(),
  evolutionIds: z.array(z.string()),
  proposalIds: z.array(z.string()),
  promotedProposalId: z.string().optional(),
  postPromotionRunId: z.string().optional(),
  /** Operation identity of an in-flight analysis; cleared when the analysis exits or is recovered. */
  analysisOperationId: z.string().optional(),
  status: EvalCycleStatusSchema,
  events: z.array(EvalCycleEventSchema),
  latestActivityAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type EvalCycle = z.infer<typeof EvalCycleSchema>;

export const CreateEvalCycleSuiteInputSchema = z.object({
  suiteId: EvalSuiteIdSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(1000).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
});
export type CreateEvalCycleSuiteInput = z.infer<typeof CreateEvalCycleSuiteInputSchema>;

export const ImportEvalCycleSessionInputSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(120).optional(),
    suiteId: EvalSuiteIdSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    ...sessionImportSelectionShape,
  })
  .superRefine(refineExclusiveRanges);
export type ImportEvalCycleSessionInput = z.infer<typeof ImportEvalCycleSessionInputSchema>;

export const CreateEvalCycleProposalInputSchema = z
  .object({
    kind: EvalCandidateKindSchema,
    target: EvalCandidateTargetSchema,
    name: EvalCandidateNameSchema.optional(),
    content: z.string().min(1).max(100_000),
    rationale: z.string().trim().max(4000).optional(),
  })
  .superRefine(refineCandidateShape);
export type CreateEvalCycleProposalInput = z.infer<typeof CreateEvalCycleProposalInputSchema>;

export const GenerateEvalCycleCandidateInputSchema = z.object({
  mode: z.enum(["full", "quick"]).optional(),
});
export type GenerateEvalCycleCandidateInput = z.infer<typeof GenerateEvalCycleCandidateInputSchema>;

export const StartEvalCycleEvolutionInputSchema = z.object({
  seeds: z.array(EvolutionSeedCandidateSchema).min(1).max(20).optional(),
  mcpMock: z.boolean().optional(),
  objective: z
    .object({
      metrics: z.array(EvolutionObjectiveMetricSchema).min(1).max(3).optional(),
      epsilon: z.number().min(0).max(1).optional(),
    })
    .optional(),
  budget: EvolutionBudgetInputSchema.optional(),
});
export type StartEvalCycleEvolutionInput = z.infer<typeof StartEvalCycleEvolutionInputSchema>;

export const EvalBaselineMetricsSchema = z.object({
  runId: z.string().optional(),
  taskCount: z.number().int().nonnegative(),
  passRate: z.number(),
  /** Suite mean over all tasks (run.score). */
  avgScore: z.number(),
  /** Suite mean over editable tasks (excludes rootCause=mcp tasks); equals avgScore when none are excluded. */
  editableScore: z.number().optional(),
  /** Replay fixture grouping key (recorded / baseline_mock / fixture-set ids). */
  fixtureKey: z.string().optional(),
  avgLatencyMs: z.number().nonnegative().optional(),
  avgToolCalls: z.number().nonnegative().optional(),
  avgTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
});
export type EvalBaselineMetrics = z.infer<typeof EvalBaselineMetricsSchema>;

export const EvalReportIssueSchema = z.object({
  id: z.string(),
  category: EvalTaskRootCauseSchema,
  turnIndex: z.number().int().min(1),
  rootCause: z.string(),
  suggestion: z.string().optional(),
  evidence: z.array(z.object({ entryId: z.string().optional(), excerpt: z.string() })),
  confidence: z.number(),
  expectation: z.string().optional(),
  baselineHits: z.object({ failed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  adviceCount: z.number().int().nonnegative(),
  /** Report candidate keys whose kind/target matches this finding category. */
  relatedCandidateKeys: z.array(z.string()).optional(),
});
export type EvalReportIssue = z.infer<typeof EvalReportIssueSchema>;

export const EvalReportCandidateStatusSchema = z.enum([
  "draft",
  "checks_failed",
  "evaluating",
  "feasible",
  "infeasible",
  "promoted",
  "rejected",
]);
export type EvalReportCandidateStatus = z.infer<typeof EvalReportCandidateStatusSchema>;

export const EvalReportCandidateSourceSchema = z.enum(["manual", "analysis", "seed", "reflection", "merge"]);
export type EvalReportCandidateSource = z.infer<typeof EvalReportCandidateSourceSchema>;

export const EvalReportCandidateSchema = z.object({
  key: z.string(),
  id: z.string(),
  label: z.string(),
  source: EvalReportCandidateSourceSchema,
  kind: EvalCandidateKindSchema,
  target: EvalCandidateTargetSchema,
  name: z.string(),
  content: z.string(),
  rationale: z.string().optional(),
  status: EvalReportCandidateStatusSchema,
  generation: z.number().int().min(0).optional(),
  parents: z.array(z.string()).optional(),
  evolutionId: z.string().optional(),
  proposalId: z.string().optional(),
  editableScore: z.number().optional(),
  evalScore: z.number().optional(),
  baselineScore: z.number().optional(),
  /** Fraction of tasks whose result passed (when an evaluation run exists). */
  passRate: z.number().optional(),
  perTask: z.record(z.string(), z.number()).optional(),
  gatePassed: z.boolean().optional(),
  gateReasons: z.array(z.string()).optional(),
  /** Unified reason codes for gate/approval/run issues (raw messages remain in gateReasons/error). */
  reasonCodes: z.array(EvalReasonCodeSchema).optional(),
  runId: z.string().optional(),
  baselineRunId: z.string().optional(),
  /** Why a passed/feasible candidate cannot currently be promoted (e.g. baseline or environment changed). */
  approvalIssue: z.string().optional(),
  avgLatencyMs: z.number().nonnegative().optional(),
  avgToolCalls: z.number().nonnegative().optional(),
  avgTokens: z.number().nonnegative().optional(),
  mechanicalChecks: z.array(MechanicalCheckResultSchema),
  /** Replay fixture grouping key of the candidate run (absent when not evaluated). */
  fixtureKey: z.string().optional(),
  /** Currently effective content for the same target slot (null when there is none). */
  activeContent: z.string().nullable().optional(),
  evaluating: z.boolean().optional(),
  error: z.string().optional(),
  createdAt: z.number(),
});
export type EvalReportCandidate = z.infer<typeof EvalReportCandidateSchema>;

export const EvalReportParetoSchema = z.object({
  evolutionId: z.string().optional(),
  frontier: z.array(z.string()),
  bestCandidateId: z.string().optional(),
});
export type EvalReportPareto = z.infer<typeof EvalReportParetoSchema>;

export const EvalReportRecommendationSchema = z.object({
  candidateKey: z.string().optional(),
  label: z.string().optional(),
  text: z.string(),
  reasons: z.array(z.string()),
});
export type EvalReportRecommendation = z.infer<typeof EvalReportRecommendationSchema>;

export const EvalCycleReportSchema = z.object({
  cycle: EvalCycleSchema,
  diagnosis: EvalDiagnosisSchema.nullable(),
  suite: EvalSuiteSchema.nullable(),
  baselineRun: EvalRunSchema.nullable(),
  baselineMetrics: EvalBaselineMetricsSchema.nullable(),
  issues: z.array(EvalReportIssueSchema),
  candidates: z.array(EvalReportCandidateSchema),
  pareto: EvalReportParetoSchema,
  recommendation: EvalReportRecommendationSchema,
  postCheckRun: EvalRunSchema.nullable(),
  /** Baseline run the latest promotion's post-check is compared against (the promoted proposal's baseline). */
  postCheckBaselineRunId: z.string().optional(),
  postCheckBaselineMetrics: EvalBaselineMetricsSchema.nullable(),
  /** False when before/after post-check runs are not comparable (suite/grading/fixture mode changed). */
  postCheckComparable: z.boolean().optional(),
  timeline: z.array(EvalCycleEventSchema),
});
export type EvalCycleReport = z.infer<typeof EvalCycleReportSchema>;

// ---------------------------------------------------------------------------
// OpenAI-compatible API (Hermes-style /v1/chat/completions, ADR-007)
// ---------------------------------------------------------------------------

export const OpenAiPermissionModeSchema = z.enum(["deny_ask", "auto_allow", "wait"]);
export type OpenAiPermissionMode = z.infer<typeof OpenAiPermissionModeSchema>;

export const OpenAiChatMessageSchema = z.looseObject({
  role: z.enum(["system", "developer", "user", "assistant", "tool", "function"]),
  content: z.union([z.string(), z.array(z.unknown()), z.null()]).optional(),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
});
export type OpenAiChatMessage = z.infer<typeof OpenAiChatMessageSchema>;

export const OpenAiChatCompletionRequestSchema = z.looseObject({
  model: z.string().optional(),
  messages: z.array(OpenAiChatMessageSchema).min(1),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().optional() }).optional(),
  conversation_id: z.string().trim().min(1).max(200).optional(),
  session_id: z.string().trim().min(1).max(200).optional(),
  thread_id: z.string().trim().min(1).max(200).optional(),
  scenario_id: z.string().trim().regex(SCENARIO_ID_PATTERN).optional(),
  permission_mode: OpenAiPermissionModeSchema.optional(),
});
export type OpenAiChatCompletionRequest = z.infer<typeof OpenAiChatCompletionRequestSchema>;

export const OpenAiRunStatusSchema = z.enum(["queued", "in_progress", "completed", "failed", "cancelled"]);
export type OpenAiRunStatus = z.infer<typeof OpenAiRunStatusSchema>;

export const OpenAiRunInputMessageSchema = z.union([
  z.string().min(1),
  z.looseObject({
    role: z.enum(["system", "developer", "user"]).optional(),
    content: z.union([z.string(), z.array(z.unknown()), z.null()]).optional(),
  }),
]);
export type OpenAiRunInputMessage = z.infer<typeof OpenAiRunInputMessageSchema>;

export const CreateOpenAiRunInputSchema = z.looseObject({
  input: z.union([z.string().min(1), z.array(OpenAiRunInputMessageSchema).min(1)]),
  model: z.string().optional(),
  conversation_id: z.string().trim().min(1).max(200).optional(),
  session_id: z.string().trim().min(1).max(200).optional(),
  thread_id: z.string().trim().min(1).max(200).optional(),
  scenario_id: z.string().trim().regex(SCENARIO_ID_PATTERN).optional(),
  permission_mode: OpenAiPermissionModeSchema.optional(),
  instructions: z.string().max(20_000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateOpenAiRunInput = z.infer<typeof CreateOpenAiRunInputSchema>;

export const OpenAiRunUsageSchema = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  total_tokens: z.number(),
});
export type OpenAiRunUsage = z.infer<typeof OpenAiRunUsageSchema>;

export const OpenAiRunToolCallSchema = z.object({
  name: z.string(),
  is_error: z.boolean(),
});
export type OpenAiRunToolCall = z.infer<typeof OpenAiRunToolCallSchema>;

export const OpenAiRunSchema = z.object({
  id: z.string(),
  object: z.literal("run"),
  status: OpenAiRunStatusSchema,
  created_at: z.number(),
  started_at: z.number().nullable(),
  completed_at: z.number().nullable(),
  failed_at: z.number().nullable(),
  cancelled_at: z.number().nullable(),
  conversation_id: z.string(),
  scenario_id: z.string().nullable().optional(),
  model: z.string(),
  input: z.string(),
  output: z.string().nullable(),
  usage: OpenAiRunUsageSchema.nullable(),
  error: z.object({ message: z.string(), code: z.string().optional() }).nullable(),
  permission_mode: OpenAiPermissionModeSchema,
  tool_calls: z.array(OpenAiRunToolCallSchema),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type OpenAiRun = z.infer<typeof OpenAiRunSchema>;

export const ModelInfoSchema = z.object({
  provider: z.string(),
  id: z.string(),
  label: z.string(),
});
export type ModelInfo = z.infer<typeof ModelInfoSchema>;

export const RuntimeConfigSchema = z.object({
  workspaceId: z.string(),
  workspace: z.string(),
  agentHome: z.string(),
  models: z.array(ModelInfoSchema),
  defaultModel: z.string().nullable(),
  permissions: PermissionPolicySchema,
  features: z.object({
    permissions: z.boolean(),
    memory: z.boolean(),
    replay: z.boolean(),
    evals: z.boolean(),
  }),
  /** Role of the credential used by the current request. Authenticated requests always carry it. */
  accessRole: z.enum(["admin", "normal"]).optional(),
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

// ---------------------------------------------------------------------------
// Access keys: ordinary AKs (normal role) + explicit admin credential (F02)
// ---------------------------------------------------------------------------

export const AccessKeySchema = z.object({
  key: z.string(),
  role: z.enum(["admin", "normal"]),
});
export type AccessKey = z.infer<typeof AccessKeySchema>;

export const AccessKeyCreateInputSchema = z.object({
  key: z
    .string()
    .trim()
    .min(4, "AK 至少 4 个字符")
    .max(128, "AK 不能超过 128 个字符")
    .regex(/^\S+$/, "AK 不能包含空白字符")
    .optional(),
});
export type AccessKeyCreateInput = z.infer<typeof AccessKeyCreateInputSchema>;

export const AccessKeyListSchema = z.object({
  items: z.array(AccessKeySchema),
  /** Newly created key, returned once by POST /api/access-keys. */
  created: z.string().optional(),
});
export type AccessKeyList = z.infer<typeof AccessKeyListSchema>;

// ---------------------------------------------------------------------------
// API Server access key (ADR-012) — $AGENT_HOME/config.json apiServerKey
// ---------------------------------------------------------------------------

export const ApiServerKeyUpdateSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set"),
    key: z
      .string()
      .trim()
      .min(8, "访问密钥至少 8 个字符")
      .max(256, "访问密钥不能超过 256 个字符")
      .regex(/^\S+$/, "访问密钥不能包含空白字符"),
  }),
  z.object({ action: z.literal("generate") }),
  z.object({ action: z.literal("disable") }),
]);
export type ApiServerKeyUpdate = z.infer<typeof ApiServerKeyUpdateSchema>;

export const ApiServerSettingsSchema = z.object({
  /** Credentials are always required for /api, /ws and /v1 (except /api/health); kept true for compatibility. */
  authEnabled: z.boolean(),
  /**
   * Ordinary access key source: AGENT_TOKEN env (takes precedence and overrides) or config.json
   * apiServerKey. null = no page/env ordinary key (the admin credential or normal AKs still gate access).
   */
  keySource: z.enum(["env", "config"]).nullable(),
  /** AGENT_TOKEN env var is set and takes precedence over the config key. */
  envOverride: z.boolean(),
  /** Masked preview of the ordinary access key (never the full key), or null. */
  keyPreview: z.string().nullable(),
  /**
   * Admin credential source: AGENT_ADMIN_TOKEN env (restart required) or the loopback-only
   * local bootstrap key file. null = management capability disabled.
   */
  adminSource: z.enum(["env", "local"]).nullable(),
  /** Masked preview of the admin credential (never the full key), or null. */
  adminPreview: z.string().nullable(),
});
export type ApiServerSettings = z.infer<typeof ApiServerSettingsSchema>;

export const ApiServerKeyUpdateResultSchema = ApiServerSettingsSchema.extend({
  /** Full key, returned once by set/generate so the UI can show/copy it; null for disable. */
  key: z.string().nullable(),
});
export type ApiServerKeyUpdateResult = z.infer<typeof ApiServerKeyUpdateResultSchema>;

// ---------------------------------------------------------------------------
// Model configuration (ADR-011) — $AGENT_HOME/agent/models.json management
// ---------------------------------------------------------------------------

export const MODEL_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const ModelProviderIdSchema = z
  .string()
  .trim()
  .regex(MODEL_PROVIDER_ID_PATTERN, "Provider ID 只能包含字母、数字、点、下划线和连字符，且以字母或数字开头");
export const ModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\s\x00-\x1f]+$/, "模型 ID 不能包含空白或控制字符");
export const ModelApiSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "无效的 API 类型");
export const ModelBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^https?:\/\/\S+$/i, "Base URL 需以 http:// 或 https:// 开头");
export const ModelHeaderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "无效的请求头名称");
export const ModelHeadersSchema = z
  .record(ModelHeaderNameSchema, z.string().max(4000))
  .refine((headers) => Object.keys(headers).length <= 50, "自定义请求头数量不能超过 50 个");
export const ModelCostSchema = z.object({
  input: z.number().min(0).max(1_000_000),
  output: z.number().min(0).max(1_000_000),
  cacheRead: z.number().min(0).max(1_000_000),
  cacheWrite: z.number().min(0).max(1_000_000),
});
export type ModelCost = z.infer<typeof ModelCostSchema>;

const ModelInputListSchema = z
  .array(z.enum(["text", "image"]))
  .min(1)
  .max(2)
  .refine((list) => new Set(list).size === list.length, "input 不能重复");

export const ModelProviderInputSchema = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  baseUrl: ModelBaseUrlSchema.nullable().optional(),
  api: ModelApiSchema.nullable().optional(),
  /** Literal key, $NAME/${NAME} env reference, or !command. null/"" clears; omitted keeps the existing value. */
  apiKey: z.string().trim().max(4000).nullable().optional(),
  headers: ModelHeadersSchema.nullable().optional(),
});
export type ModelProviderInput = z.infer<typeof ModelProviderInputSchema>;

export const ModelInputSchema = z.object({
  provider: ModelProviderIdSchema,
  id: ModelIdSchema,
  name: z.string().trim().max(120).optional(),
  api: ModelApiSchema.optional(),
  baseUrl: ModelBaseUrlSchema.optional(),
  reasoning: z.boolean().optional(),
  input: ModelInputListSchema.optional(),
  contextWindow: z.number().int().min(1).max(100_000_000).optional(),
  maxTokens: z.number().int().min(1).max(100_000_000).optional(),
  cost: ModelCostSchema.optional(),
  headers: ModelHeadersSchema.optional(),
  /** Optional provider settings applied together with the new model (used when adding a model for a new provider). */
  providerConfig: ModelProviderInputSchema.optional(),
});
export type ModelInput = z.infer<typeof ModelInputSchema>;

export const ModelUpdateInputSchema = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  api: ModelApiSchema.nullable().optional(),
  baseUrl: ModelBaseUrlSchema.nullable().optional(),
  reasoning: z.boolean().optional(),
  input: ModelInputListSchema.optional(),
  contextWindow: z.number().int().min(1).max(100_000_000).optional(),
  maxTokens: z.number().int().min(1).max(100_000_000).optional(),
  cost: ModelCostSchema.nullable().optional(),
  headers: ModelHeadersSchema.nullable().optional(),
});
export type ModelUpdateInput = z.infer<typeof ModelUpdateInputSchema>;

export const ModelApiKeySourceSchema = z.enum(["literal", "env", "command"]);
export type ModelApiKeySource = z.infer<typeof ModelApiKeySourceSchema>;

export const ModelProviderInfoSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  baseUrl: z.string().nullable(),
  api: z.string().nullable(),
  /** Provider comes from the SDK built-in catalog. */
  builtin: z.boolean(),
  /** Provider block exists in models.json. */
  configured: z.boolean(),
  apiKeySet: z.boolean(),
  apiKeySource: ModelApiKeySourceSchema.nullable(),
  /** For env/command references, the reference text (e.g. "$OPENAI_API_KEY" or "!pass show ..."); null for literal keys. */
  apiKeyRef: z.string().nullable(),
  /** Provider headers with sensitive literal values masked. */
  headers: z.record(z.string(), z.string()),
  authConfigured: z.boolean(),
  authSource: z.string().nullable(),
  modelCount: z.number().int().nonnegative(),
});
export type ModelProviderInfo = z.infer<typeof ModelProviderInfoSchema>;

export const ModelDetailSchema = z.object({
  provider: z.string(),
  id: z.string(),
  ref: z.string(),
  name: z.string(),
  api: z.string(),
  baseUrl: z.string(),
  reasoning: z.boolean(),
  input: z.array(z.enum(["text", "image"])),
  contextWindow: z.number(),
  maxTokens: z.number(),
  cost: ModelCostSchema,
  /** Provider has configured auth, so the model is selectable for sessions and listed by /v1/models. */
  available: z.boolean(),
  /** A chat model entry exists in models.json. */
  configured: z.boolean(),
  /** The SDK built-in catalog contains this provider/model. */
  builtin: z.boolean(),
  /** Model-level headers from models.json with sensitive literal values masked. */
  headers: z.record(z.string(), z.string()),
});
export type ModelDetail = z.infer<typeof ModelDetailSchema>;

export const ModelCatalogSchema = z.object({
  models: z.array(ModelDetailSchema),
  providers: z.array(ModelProviderInfoSchema),
  defaultModel: z.string().nullable(),
  /** models.json / provider composition errors reported by the SDK, or null. */
  error: z.string().nullable(),
});
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>;

// Model provider probing / discovery (ADR-014): test connectivity, fetch upstream model lists
// and resolve default context metadata for model forms. Nothing here writes models.json.
export const ModelProbeInputSchema = z.object({
  /** Existing provider id: saved baseUrl/api/apiKey/headers are used as fallbacks; masked header values keep stored secrets. */
  provider: ModelProviderIdSchema.optional(),
  baseUrl: ModelBaseUrlSchema.optional(),
  api: ModelApiSchema.optional(),
  /** Overrides the saved key for unsaved forms; supports literal, $ENV/${ENV} and !command like models.json. */
  apiKey: z.string().trim().max(4000).optional(),
  headers: ModelHeadersSchema.optional(),
  timeoutMs: z.number().int().min(500).max(30_000).optional(),
});
export type ModelProbeInput = z.infer<typeof ModelProbeInputSchema>;

export const ModelContextSourceSchema = z.enum(["provider", "catalog", "default"]);
export type ModelContextSource = z.infer<typeof ModelContextSourceSchema>;

export const DiscoveredModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  /** Where contextWindow/maxTokens came from: upstream /models metadata, the SDK catalog, or built-in defaults. */
  contextSource: ModelContextSourceSchema,
  reasoning: z.boolean().optional(),
  input: ModelInputListSchema.optional(),
  cost: ModelCostSchema.optional(),
});
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

export const ModelProbeResultSchema = z.object({
  ok: z.boolean(),
  endpoint: z.string(),
  status: z.number().int().nullable(),
  latencyMs: z.number().int().nonnegative(),
  message: z.string(),
  models: z.array(DiscoveredModelSchema),
});
export type ModelProbeResult = z.infer<typeof ModelProbeResultSchema>;

export const ModelDefaultsInputSchema = z.object({
  provider: ModelProviderIdSchema,
  id: ModelIdSchema,
});
export type ModelDefaultsInput = z.infer<typeof ModelDefaultsInputSchema>;

export const ModelDefaultsSchema = z.object({
  provider: z.string(),
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  source: z.enum(["catalog", "default"]),
  reasoning: z.boolean().optional(),
  input: ModelInputListSchema.optional(),
  cost: ModelCostSchema.optional(),
});
export type ModelDefaults = z.infer<typeof ModelDefaultsSchema>;

export const SlashCommandInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().optional(),
});
export type SlashCommandInfo = z.infer<typeof SlashCommandInfoSchema>;

export const QueuedMessageModeSchema = z.enum(["steer", "followUp"]);
export type QueuedMessageMode = z.infer<typeof QueuedMessageModeSchema>;

/** A user message that has been accepted into the active run's input queue but not yet delivered. */
export const QueuedMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  images: z.array(ImageAttachmentRefSchema).optional(),
  /** "followUp" waits for the current run to end; "steer" is injected at the next turn boundary. */
  mode: QueuedMessageModeSchema,
  ts: z.number(),
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

export const SessionSnapshotSchema = z.object({
  info: SessionInfoSchema,
  entries: z.array(SessionEntryViewSchema),
  lastSeq: z.number().int().nonnegative(),
  runStatus: RunStatusSchema,
  pendingPermissions: z.array(PermissionRequestSchema),
  queuedMessages: z.array(QueuedMessageSchema),
  usage: UsageInfoSchema.nullable(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

// ---------------------------------------------------------------------------
// Commands (client -> runtime)
// ---------------------------------------------------------------------------

const PromptInputFields = {
  /** May be empty when images are attached. */
  text: z.string().max(100_000),
  images: z.array(ImageAttachmentRefSchema).max(MAX_IMAGES_PER_MESSAGE).optional(),
};

function refinePromptInput(
  value: { text: string; images?: ImageAttachmentRef[] },
  ctx: z.RefinementCtx,
): void {
  if (!value.text.trim() && (!value.images || value.images.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["text"], message: "消息不能为空" });
  }
}

export const SessionCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("prompt"), ...PromptInputFields }).superRefine(refinePromptInput),
  z.object({ type: z.literal("steer"), ...PromptInputFields }).superRefine(refinePromptInput),
  z.object({ type: z.literal("followUp"), ...PromptInputFields }).superRefine(refinePromptInput),
  /** Promote a queued message to steer the active run at the next turn boundary. */
  z.object({ type: z.literal("queue.steer"), id: z.string().min(1) }),
  /** Remove a queued (not yet steered) message. */
  z.object({ type: z.literal("queue.remove"), id: z.string().min(1) }),
  z.object({ type: z.literal("abort") }),
  z.object({
    type: z.literal("permission.respond"),
    requestId: z.string().min(1),
    decision: PermissionDecisionSchema,
  }),
  z.object({ type: z.literal("setModel"), provider: z.string().min(1), modelId: z.string().min(1) }),
  z.object({ type: z.literal("compact"), instructions: z.string().max(4000).optional() }),
  z.object({ type: z.literal("setTitle"), title: z.string().trim().min(1).max(120) }),
  z.object({ type: z.literal("slash"), name: z.string().trim().min(1).max(40), args: z.string().max(2000).optional() }),
]);
export type SessionCommand = z.infer<typeof SessionCommandSchema>;

// ---------------------------------------------------------------------------
// Events (runtime -> clients)
// ---------------------------------------------------------------------------

export const EventMetaSchema = z.object({
  model: z.string().optional(),
  provider: z.string().optional(),
  usage: UsageSchema.optional(),
  stopReason: z.string().optional(),
  durationMs: z.number().optional(),
  entryId: z.string().optional(),
});
export type EventMeta = z.infer<typeof EventMetaSchema>;

export const SessionEventPayloadSchemas = {
  "user.message": z.object({ text: z.string(), images: z.array(ImageAttachmentRefSchema).optional() }),
  "queue.updated": z.object({ items: z.array(QueuedMessageSchema) }),
  "run.started": z.object({ runId: z.string(), model: z.string().nullable() }),
  "message.delta": z.object({
    messageId: z.string(),
    channel: z.enum(["text", "thinking"]),
    delta: z.string(),
  }),
  "message.completed": z.object({
    messageId: z.string(),
    blocks: z.array(ContentBlockSchema),
    meta: EventMetaSchema,
  }),
  "tool.started": z.object({ callId: z.string(), tool: z.string(), args: z.unknown() }),
  "tool.updated": z.object({ callId: z.string(), partialOutput: z.string() }),
  "tool.completed": z.object({
    callId: z.string(),
    tool: z.string(),
    content: z.string(),
    isError: z.boolean(),
    durationMs: z.number().optional(),
  }),
  "permission.requested": z.object({
    requestId: z.string(),
    tool: z.string(),
    args: z.unknown(),
    summary: z.string().optional(),
  }),
  "permission.resolved": z.object({ requestId: z.string(), decision: PermissionDecisionSchema }),
  "usage.updated": z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    totalTokens: z.number(),
    cost: z.number().optional(),
    contextTokens: z.number().nullable().optional(),
    contextWindow: z.number().optional(),
    contextPercent: z.number().nullable().optional(),
  }),
  "compaction.started": z.object({
    reason: z.enum(["manual", "threshold", "overflow"]),
  }),
  "compaction.completed": z.object({
    reason: z.enum(["manual", "threshold", "overflow"]),
    aborted: z.boolean(),
    summary: z.string().optional(),
    tokensBefore: z.number().optional(),
    tokensAfter: z.number().optional(),
    errorMessage: z.string().optional(),
  }),
  "run.completed": z.object({
    runId: z.string(),
    stopReason: z.enum(["completed", "aborted", "error"]),
    error: ApiErrorSchema.optional(),
    /** Stable session entry id of the final assistant reply (present when a persistent mapping entry exists). */
    replyEntryId: z.string().optional(),
  }),
  error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean().optional() }),
  "session.updated": z.object({
    title: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
  }),
  "memory.written": z.object({
    id: z.string(),
    title: z.string(),
    source: MemorySourceSchema,
    tags: z.array(z.string()),
  }),
} as const;

export type SessionEventType = keyof typeof SessionEventPayloadSchemas;
export type SessionEventPayloadMap = {
  [K in SessionEventType]: z.infer<(typeof SessionEventPayloadSchemas)[K]>;
};

export type SessionEventInput = {
  [K in SessionEventType]: { type: K; payload: SessionEventPayloadMap[K]; entryId?: string };
}[SessionEventType];

type SessionEventOf<K extends SessionEventType> = {
  seq: number;
  ts: number;
  sessionId: string;
  type: K;
  payload: SessionEventPayloadMap[K];
  entryId?: string;
};
export type SessionEvent = { [K in SessionEventType]: SessionEventOf<K> }[SessionEventType];

export type SessionEventOfType<K extends SessionEventType> = SessionEventOf<K>;

export const SessionEventEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative(),
  ts: z.number(),
  sessionId: z.string(),
  type: z.string(),
  payload: z.unknown(),
  entryId: z.string().optional(),
});

// ---------------------------------------------------------------------------
// M7.2 A01 — single-cycle automation protocol (AutomationAttempt / StepReceipt /
// control events / run snapshot). Pure state-machine schema definitions live here;
// the decision function and file store live in packages/runtime/src/evals.
// ---------------------------------------------------------------------------

export const AUTOMATION_MODES = ["assist", "improve"] as const;
export const AutomationModeSchema = z.enum(AUTOMATION_MODES);
export type AutomationMode = z.infer<typeof AutomationModeSchema>;

export const AUTOMATION_STATES = [
  "queued",
  "running",
  "paused",
  "stopping",
  "stopped",
  "cancelled",
  "awaiting_approval",
  "failed",
] as const;
export const AutomationStateSchema = z.enum(AUTOMATION_STATES);
export type AutomationState = z.infer<typeof AutomationStateSchema>;

export const AUTOMATION_STEPS = [
  "analyze",
  "prepare_suite",
  "validate",
  "baseline",
  "quick",
  "full",
  "decide",
] as const;
export const AutomationStepSchema = z.enum(AUTOMATION_STEPS);
export type AutomationStep = z.infer<typeof AutomationStepSchema>;

export const AUTOMATION_RECEIPT_STATES = [
  "reserved",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;
export const AutomationReceiptStateSchema = z.enum(AUTOMATION_RECEIPT_STATES);
export type AutomationReceiptState = z.infer<typeof AutomationReceiptStateSchema>;

export const AUTOMATION_CONTROL_EVENT_KINDS = [
  "automation.started",
  "automation.step_scheduled",
  "automation.step_completed",
  "automation.paused",
  "automation.stopped",
  "automation.cancelled",
  "automation.awaiting_approval",
  "automation.taken_over",
] as const;
export const AutomationControlEventKindSchema = z.enum(AUTOMATION_CONTROL_EVENT_KINDS);
export type AutomationControlEventKind = z.infer<typeof AutomationControlEventKindSchema>;

/** Automation-only stop/pause reasons; evaluation reason codes remain valid alongside these. */
export const AUTOMATION_EXTRA_REASON_CODES = [
  "unsupported_operation",
  "not_authorized",
  "source_invalid",
  "cycle_inactive",
  "revision_conflict",
  "request_conflict",
  "idempotent_replay",
  "job_in_flight",
  "needs_human_selection",
  "needs_confirmation",
  "advice_only",
  "needs_task_edit",
  "mechanical_failed",
  "no_improvement",
  "assist_complete",
  "already_promoted",
  "ready_for_approval",
  "paused_by_user",
  "cancelled_by_user",
  "taken_over",
  "restart_required",
] as const;
export const AUTOMATION_REASON_CODES = [...EVAL_REASON_CODES, ...AUTOMATION_EXTRA_REASON_CODES] as const;
export const AutomationReasonCodeSchema = z.enum(AUTOMATION_REASON_CODES);
export type AutomationReasonCode = z.infer<typeof AutomationReasonCodeSchema>;

export const AutomationActorSchema = z.object({
  /** Who initiated the control event / attempt. Policy actors are server-side only. */
  role: z.enum(["user", "system", "policy"]),
  id: z.string().trim().min(1).max(120).optional(),
});
export type AutomationActor = z.infer<typeof AutomationActorSchema>;

export const AutomationBudgetSchema = z.object({
  maxDurationMs: z.number().int().min(1000).max(86_400_000),
  maxDiagnoses: z.number().int().min(0).max(20),
  maxReflections: z.number().int().min(0).max(20),
  maxCandidates: z.number().int().min(0).max(20),
  maxSuiteRuns: z.number().int().min(0).max(50),
  maxQuickRuns: z.number().int().min(0).max(20),
  maxModelRequests: z.number().int().min(0).max(1000),
  /** Explicit token ceiling; 0 means no paid token budget (never an implicit unlimited default). */
  maxTokens: z.number().int().min(0).max(1_000_000_000_000),
  /** A02: isolated task executions (each may issue multiple model requests). */
  maxIsolatedTasks: z.number().int().min(0).max(1000).optional(),
  /** A02: temporary quick baseline executions charged separately from formal suite runs. */
  maxQuickBaselineRuns: z.number().int().min(0).max(20).optional(),
  /** A02: upper bound of upstream model requests per isolated task used for reservations. */
  maxModelRequestsPerIsolatedTask: z.number().int().min(1).max(100).optional(),
});
export type AutomationBudget = z.infer<typeof AutomationBudgetSchema>;

export const AutomationUsageSchema = z.object({
  diagnoses: z.number().int().nonnegative().default(0),
  reflections: z.number().int().nonnegative().default(0),
  candidates: z.number().int().nonnegative().default(0),
  suiteRuns: z.number().int().nonnegative().default(0),
  quickRuns: z.number().int().nonnegative().default(0),
  modelRequests: z.number().int().nonnegative().default(0),
  /** Null means no usage was reported yet; never coerce missing usage to zero. */
  tokens: z.number().int().nonnegative().nullable().default(null),
  durationMs: z.number().int().nonnegative().default(0),
  usageUnknown: z.boolean().default(false),
  /** A02: distinct isolated task executions. */
  isolatedTasks: z.number().int().nonnegative().optional(),
  /** A02: temporary quick baseline runs. */
  quickBaselineRuns: z.number().int().nonnegative().optional(),
});
export type AutomationUsage = z.infer<typeof AutomationUsageSchema>;

const AutomationSourceSnapshotSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(120),
    sessionTitle: z.string().trim().max(200).optional(),
    turnRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
    timeRange: z.object({ from: z.number(), to: z.number() }).optional(),
  })
  .superRefine(refineExclusiveRanges);
export type AutomationSourceSnapshot = z.infer<typeof AutomationSourceSnapshotSchema>;

/** Frozen run snapshot; evidence fields stay null until actually formed, never client-asserted. */
export const AutomationRunSnapshotSchema = z.object({
  source: AutomationSourceSnapshotSchema,
  goalSummary: z.string().trim().max(4000),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  suiteId: z.string().trim().min(1).max(80).nullable(),
  /** Suite revision (EvalSuite.updatedAt) or equivalent task-set revision once bound. */
  taskRevision: z.number().int().nonnegative().nullable(),
  gradingVersion: z.number().int().positive().nullable(),
  model: z.string().trim().max(200).nullable(),
  environmentDigest: z.string().trim().max(256).nullable(),
  replayMode: EvalMcpReplayModeSchema,
  /** Fixture references / call ids / fixture-set ids frozen with the attempt. */
  fixtureRefs: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  /** Workspace identity frozen with the attempt (A03 change guard). */
  workspace: z.string().trim().max(500).optional(),
});
export type AutomationRunSnapshot = z.infer<typeof AutomationRunSnapshotSchema>;

export const AutomationAttemptSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().trim().min(1).max(120),
  cycleId: z.string().trim().min(1).max(120),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  requestId: z.string().trim().min(1).max(120),
  revision: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
  initiatedBy: AutomationActorSchema,
  mode: AutomationModeSchema,
  policyRevision: z.number().int().nonnegative(),
  state: AutomationStateSchema,
  step: AutomationStepSchema,
  budget: AutomationBudgetSchema,
  usage: AutomationUsageSchema,
  replayMode: EvalMcpReplayModeSchema,
  sourceIssueId: z.string().trim().min(1).max(120).optional(),
  jobId: z.string().trim().min(1).max(120).optional(),
  /** Operation key of the currently registered job (A03, persisted with jobId). */
  jobOperationKey: z.string().trim().min(1).max(240).optional(),
  /** Authorization flags persisted with the attempt so continuation stays inside the granted scope (A03). */
  replayAuthorized: z.boolean().optional(),
  nextRoundAuthorized: z.boolean().optional(),
  diagnosisId: z.string().trim().min(1).max(120).optional(),
  suiteId: z.string().trim().min(1).max(120).optional(),
  suiteUpdatedAt: z.number().int().nonnegative().optional(),
  baselineRunId: z.string().trim().min(1).max(120).optional(),
  proposalId: z.string().trim().min(1).max(120).optional(),
  fullRunId: z.string().trim().min(1).max(120).optional(),
  reasonCode: AutomationReasonCodeSchema.optional(),
  nextAction: z.string().trim().max(400).optional(),
  snapshot: AutomationRunSnapshotSchema.optional(),
});
export type AutomationAttempt = z.infer<typeof AutomationAttemptSchema>;

export const AutomationResultRefSchema = z.strictObject({
  kind: z.string().trim().min(1).max(80),
  id: z.string().trim().min(1).max(120),
});
export type AutomationResultRef = z.infer<typeof AutomationResultRefSchema>;

export const StepReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  attemptId: z.string().trim().min(1).max(120),
  step: AutomationStepSchema,
  ordinal: z.number().int().min(0).max(10_000),
  /** Stable idempotency key; recovery must reuse it, never rebuild from current time. */
  operationKey: z.string().trim().min(1).max(240),
  state: AutomationReceiptStateSchema,
  jobId: z.string().trim().min(1).max(120).optional(),
  /** Attempt revision captured together with jobId/operationKey at registration (A03). */
  attemptRevision: z.number().int().nonnegative().optional(),
  resultRef: AutomationResultRefSchema.optional(),
  reservedUsage: AutomationUsageSchema,
  actualUsage: AutomationUsageSchema.optional(),
  startedAt: z.number().optional(),
  settledAt: z.number().optional(),
});
export type StepReceipt = z.infer<typeof StepReceiptSchema>;

export const AutomationControlEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().trim().min(1).max(120),
  attemptId: z.string().trim().min(1).max(120),
  cycleId: z.string().trim().min(1).max(120),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  kind: AutomationControlEventKindSchema,
  actor: AutomationActorSchema,
  ts: z.number(),
  reasonCode: AutomationReasonCodeSchema.optional(),
  reason: z.string().trim().max(1000).optional(),
  refs: z.array(AutomationResultRefSchema).max(20).optional(),
});
export type AutomationControlEvent = z.infer<typeof AutomationControlEventSchema>;

export const AutomationRequestScopeSchema = z.object({
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID").optional(),
  cycleId: z.string().trim().min(1).max(120).optional(),
  resourceKey: z.string().trim().min(1).max(200).optional(),
});
export type AutomationRequestScope = z.infer<typeof AutomationRequestScopeSchema>;

export const AutomationRequestRecordSchema = z.object({
  schemaVersion: z.literal(1),
  requestId: z.string().trim().min(1).max(120),
  scope: AutomationRequestScopeSchema,
  payloadDigest: z.string().trim().min(1).max(128),
  status: z.enum(["accepted", "completed", "failed"]),
  attemptId: z.string().trim().min(1).max(120).optional(),
  responseRef: AutomationResultRefSchema.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type AutomationRequestRecord = z.infer<typeof AutomationRequestRecordSchema>;

// ---------------------------------------------------------------------------
// M7.2 A02 — automation budget ledger protocol (attempt + scenario UTC day).
// ---------------------------------------------------------------------------

export const BUDGET_ENTRY_KINDS = [
  "attempt_start",
  "diagnosis",
  "reflection",
  "candidate",
  "suite_run",
  "quick_run",
  "quick_baseline",
  "isolated_task",
  "model_request",
  "post_check",
] as const;
export const BudgetEntryKindSchema = z.enum(BUDGET_ENTRY_KINDS);
export type BudgetEntryKind = z.infer<typeof BudgetEntryKindSchema>;

/** Numeric counters shared by reservations, actuals, daily totals and attempt totals. */
export const BudgetCountersSchema = z.object({
  attempts: z.number().int().nonnegative().default(0),
  diagnoses: z.number().int().nonnegative().default(0),
  reflections: z.number().int().nonnegative().default(0),
  candidates: z.number().int().nonnegative().default(0),
  suiteRuns: z.number().int().nonnegative().default(0),
  quickRuns: z.number().int().nonnegative().default(0),
  quickBaselineRuns: z.number().int().nonnegative().default(0),
  isolatedTasks: z.number().int().nonnegative().default(0),
  modelRequests: z.number().int().nonnegative().default(0),
  tokens: z.number().int().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().default(0),
});
export type BudgetCounters = z.infer<typeof BudgetCountersSchema>;

/** Per-attempt budget limits include the A01 fields plus A02 distinct counters. */
export const BudgetAttemptBudgetSchema = AutomationBudgetSchema.extend({
  maxIsolatedTasks: z.number().int().min(0).max(1000),
  maxQuickBaselineRuns: z.number().int().min(0).max(20),
  maxModelRequestsPerIsolatedTask: z.number().int().min(1).max(100),
});
export type BudgetAttemptBudget = z.infer<typeof BudgetAttemptBudgetSchema>;

export const AutomationDailyBudgetSchema = z.object({
  maxAttempts: z.number().int().min(0).max(1000),
  maxDiagnoses: z.number().int().min(0).max(1000),
  maxReflections: z.number().int().min(0).max(1000),
  maxCandidates: z.number().int().min(0).max(1000),
  maxSuiteRuns: z.number().int().min(0).max(1000),
  maxQuickRuns: z.number().int().min(0).max(1000),
  maxQuickBaselineRuns: z.number().int().min(0).max(1000),
  maxIsolatedTasks: z.number().int().min(0).max(10_000),
  maxModelRequests: z.number().int().min(0).max(10_000),
  /** Explicit paid token ceiling per scenario UTC day; never defaults to unlimited. */
  maxTokens: z.number().int().min(0).max(1_000_000_000_000),
  maxDurationMs: z.number().int().min(1000).max(86_400_000),
});
export type AutomationDailyBudget = z.infer<typeof AutomationDailyBudgetSchema>;

export const AutomationBudgetQuickLimitsSchema = z.object({
  /** Upper bounds can only be tightened from existing quick limits (90s task, 45s reflection, 150s total). */
  maxSingleTaskMs: z.number().int().min(1000).max(90_000),
  maxReflectionMs: z.number().int().min(1000).max(45_000),
  maxTotalMs: z.number().int().min(1000).max(150_000),
});
export type AutomationBudgetQuickLimits = z.infer<typeof AutomationBudgetQuickLimitsSchema>;

export const AUTOMATION_TOKEN_ACCOUNTING_MODES = ["post_metered", "hard_capped"] as const;
export const AutomationTokenAccountingSchema = z.enum(AUTOMATION_TOKEN_ACCOUNTING_MODES);
export type AutomationTokenAccounting = z.infer<typeof AutomationTokenAccountingSchema>;

export const AutomationBudgetPolicySchema = z
  .object({
    schemaVersion: z.literal(1),
    scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
    revision: z.number().int().min(1),
    maxConcurrentAttempts: z.number().int().min(1).max(10),
    perAttempt: BudgetAttemptBudgetSchema,
    daily: AutomationDailyBudgetSchema,
    quickLimits: AutomationBudgetQuickLimitsSchema,
    tokenAccounting: AutomationTokenAccountingSchema,
    /** Required true for hard_capped; provider-enforced token limit must be verified. */
    providerTokenLimitVerified: z.boolean(),
    updatedAt: z.number(),
  })
  .superRefine((value, ctx) => {
    if (value.tokenAccounting === "hard_capped" && !value.providerTokenLimitVerified) {
      ctx.addIssue({
        code: "custom",
        path: ["providerTokenLimitVerified"],
        message: "hard_capped 需要已验证的提供方 token 限额",
      });
    }
  });
export type AutomationBudgetPolicy = z.infer<typeof AutomationBudgetPolicySchema>;

export const BudgetLedgerEntryStateSchema = z.enum(["reserved", "settled", "cancelled", "unknown"]);
export type BudgetLedgerEntryState = z.infer<typeof BudgetLedgerEntryStateSchema>;

export const BudgetLedgerEntrySchema = z.object({
  schemaVersion: z.literal(1),
  entryId: z.string().trim().min(1).max(120),
  operationKey: z.string().trim().min(1).max(240),
  attemptId: z.string().trim().min(1).max(120),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  /** Reservation UTC day bucket; settlement always updates this origin bucket. */
  utcDay: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
  kind: BudgetEntryKindSchema,
  step: z.string().trim().min(1).max(60),
  state: BudgetLedgerEntryStateSchema,
  reserved: BudgetCountersSchema,
  actual: BudgetCountersSchema.optional(),
  usageUnknown: z.boolean().default(false),
  reasonCode: z.string().trim().max(80).optional(),
  reservedAt: z.number(),
  settledAt: z.number().optional(),
});
export type BudgetLedgerEntry = z.infer<typeof BudgetLedgerEntrySchema>;

export const BudgetLedgerRecordSchema = z.object({
  schemaVersion: z.literal(1),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  utcDay: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
  entries: z.array(BudgetLedgerEntrySchema),
  updatedAt: z.number(),
});
export type BudgetLedgerRecord = z.infer<typeof BudgetLedgerRecordSchema>;

export const BudgetActiveAttemptSchema = z.object({
  attemptId: z.string().trim().min(1).max(120),
  startedAt: z.number(),
  startedUtcDay: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type BudgetActiveAttempt = z.infer<typeof BudgetActiveAttemptSchema>;

export const BudgetActiveAttemptsRecordSchema = z.object({
  schemaVersion: z.literal(1),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID"),
  attempts: z.array(BudgetActiveAttemptSchema),
  updatedAt: z.number(),
});
export type BudgetActiveAttemptsRecord = z.infer<typeof BudgetActiveAttemptsRecordSchema>;

// ---------------------------------------------------------------------------
// M7.3 D03 — scenario discovery/automation policy (latest design; default off).
// ---------------------------------------------------------------------------

export const SCENARIO_POLICY_MODES = ["off", "observe", "assist", "improve"] as const;
export const ScenarioPolicyModeSchema = z.enum(SCENARIO_POLICY_MODES);
export type ScenarioPolicyMode = z.infer<typeof ScenarioPolicyModeSchema>;
export const ScenarioPolicySourceSchema = SessionSourceSchema;
export type ScenarioPolicySource = z.infer<typeof ScenarioPolicySourceSchema>;

export const DEFAULT_SCENARIO_POLICY_DAILY_BUDGET: AutomationDailyBudget = {
  maxAttempts: 3,
  maxDiagnoses: 3,
  maxReflections: 3,
  maxCandidates: 3,
  maxSuiteRuns: 6,
  maxQuickRuns: 3,
  maxQuickBaselineRuns: 3,
  maxIsolatedTasks: 72,
  maxModelRequests: 144,
  maxTokens: 100_000,
  maxDurationMs: 3_600_000,
};
export const DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET: BudgetAttemptBudget = {
  maxDurationMs: 900_000,
  maxDiagnoses: 1,
  maxReflections: 1,
  maxCandidates: 1,
  maxSuiteRuns: 2,
  maxQuickRuns: 1,
  maxQuickBaselineRuns: 1,
  maxIsolatedTasks: 24,
  maxModelRequests: 48,
  maxTokens: 100_000,
  maxModelRequestsPerIsolatedTask: 4,
};
export const DEFAULT_SCENARIO_POLICY_ALLOWED_SOURCES: ScenarioPolicySource[] = ["web", "api"];

/** Client-editable policy input. Revision/enabledAt/timestamps are server-derived. */
export const ScenarioPolicyInputSchema = z
  .strictObject({
    mode: ScenarioPolicyModeSchema,
    allowedSources: z.array(ScenarioPolicySourceSchema).max(2).optional(),
    maxStartsPerUtcDay: z.number().int().min(0).max(100).optional(),
    dailyBudget: AutomationDailyBudgetSchema.optional(),
    perAttemptBudget: BudgetAttemptBudgetSchema.optional(),
    approvedEvaluationPackRef: z.string().trim().min(1).max(120).nullable().optional(),
    retentionDays: z.number().int().min(1).max(3650).optional(),
    /** V03: explicitly enable automatic release post-check (still requires valid authorization and budget). */
    autoPostCheck: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.allowedSources && new Set(value.allowedSources).size !== value.allowedSources.length) {
      ctx.addIssue({ code: "custom", path: ["allowedSources"], message: "allowedSources 不能重复" });
    }
  });
export type ScenarioPolicyInput = z.infer<typeof ScenarioPolicyInputSchema>;

export const ScenarioPolicySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    mode: ScenarioPolicyModeSchema,
    /** Effective authorization time; null while mode is off. Only observations at/after this time are eligible. */
    enabledAt: z.number().int().nonnegative().nullable(),
    policyRevision: z.number().int().positive(),
    allowedSources: z.array(ScenarioPolicySourceSchema).max(2),
    maxStartsPerUtcDay: z.number().int().min(0).max(100),
    dailyBudget: AutomationDailyBudgetSchema,
    perAttemptBudget: BudgetAttemptBudgetSchema,
    approvedEvaluationPackRef: z.string().trim().min(1).max(120).optional(),
    retentionDays: z.number().int().min(1).max(3650),
    autoPostCheck: z.boolean().optional(),
    updatedAt: z.number(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.allowedSources).size !== value.allowedSources.length) {
      ctx.addIssue({ code: "custom", path: ["allowedSources"], message: "allowedSources 不能重复" });
    }
    if (value.mode === "off" && value.enabledAt !== null) {
      ctx.addIssue({ code: "custom", path: ["enabledAt"], message: "off 模式 enabledAt 必须为 null" });
    }
    if (value.mode !== "off" && value.enabledAt === null) {
      ctx.addIssue({ code: "custom", path: ["enabledAt"], message: "启用模式必须记录生效时间 enabledAt" });
    }
  });
export type ScenarioPolicy = z.infer<typeof ScenarioPolicySchema>;

export const ScenarioPolicyAuditEntrySchema = z.strictObject({
  at: z.number(),
  actor: z.enum(["user", "system"]),
  action: z.string().trim().min(1).max(80),
  policyRevision: z.number().int().positive(),
  mode: ScenarioPolicyModeSchema,
  allowedSources: z.array(ScenarioPolicySourceSchema).max(2),
  maxStartsPerUtcDay: z.number().int().nonnegative(),
  retentionDays: z.number().int().positive(),
});
export type ScenarioPolicyAuditEntry = z.infer<typeof ScenarioPolicyAuditEntrySchema>;

export const ScenarioPolicyAuditRecordSchema = z.object({
  schemaVersion: z.literal(1),
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN),
  entries: z.array(ScenarioPolicyAuditEntrySchema).max(500),
});
export type ScenarioPolicyAuditRecord = z.infer<typeof ScenarioPolicyAuditRecordSchema>;

// ---------------------------------------------------------------------------
// M7.2 A04 — platform automation HTTP contract (read view + start/control inputs).
// ---------------------------------------------------------------------------

/** Partial per-attempt budget override for start; merged over the scenario policy (never above it). */
export const EvalAutomationStartBudgetSchema = BudgetAttemptBudgetSchema.partial();
export type EvalAutomationStartBudget = z.infer<typeof EvalAutomationStartBudgetSchema>;

export const EvalAutomationStartInputSchema = z.object({
  requestId: z.string().trim().min(1).max(120),
  expectedRevision: z.number().int().nonnegative(),
  mode: AutomationModeSchema,
  budget: EvalAutomationStartBudgetSchema.default({}),
  replayMode: EvalMcpReplayModeSchema,
  requireHardTokenCap: z.boolean().optional(),
  replayAuthorized: z.boolean().optional(),
  nextRoundAuthorized: z.boolean().optional(),
});
export type EvalAutomationStartInput = z.infer<typeof EvalAutomationStartInputSchema>;

export const EvalAutomationControlInputSchema = z.object({
  requestId: z.string().trim().min(1).max(120),
  expectedRevision: z.number().int().nonnegative(),
  authorized: z.boolean().optional(),
  replayAuthorized: z.boolean().optional(),
  nextRoundAuthorized: z.boolean().optional(),
});
export type EvalAutomationControlInput = z.infer<typeof EvalAutomationControlInputSchema>;

export interface EvalAutomationSourceSummary {
  sessionId: string;
  sessionTitle?: string;
  turnRange?: { from: number; to: number };
  timeRange?: { from: number; to: number };
}

export interface EvalAutomationAttemptSummary {
  id: string;
  cycleId: string;
  scenarioId: string;
  requestId: string;
  revision: number;
  state: AutomationState;
  step: AutomationStep;
  mode: AutomationMode;
  replayMode: EvalMcpReplayMode;
  policyRevision: number;
  createdAt: number;
  updatedAt: number;
  initiatedBy: AutomationActor;
  budget: AutomationBudget;
  usage: AutomationUsage;
  reasonCode?: AutomationReasonCode;
  nextAction?: string;
  diagnosisId?: string;
  suiteId?: string;
  suiteUpdatedAt?: number;
  baselineRunId?: string;
  proposalId?: string;
  fullRunId?: string;
  jobId?: string;
  jobOperationKey?: string;
  replayAuthorized?: boolean;
  nextRoundAuthorized?: boolean;
}

export interface EvalAutomationBudgetView {
  configured: boolean;
  allowed: boolean;
  reason?: string;
  message?: string;
  policyRevision?: number;
  perAttempt?: BudgetAttemptBudget;
  daily?: AutomationDailyBudget;
  quickLimits?: AutomationBudgetQuickLimits;
  dailyUsed: BudgetCounters;
  dailyRemaining?: BudgetCounters;
  activeAttempts: number;
  maxConcurrentAttempts?: number;
  tokenAccounting?: AutomationTokenAccounting;
  tokenHardCapGuaranteed: boolean;
  requireHardTokenCap: boolean;
  reuseBaselinePlan: boolean;
  unestimable: string[];
}

/** Read view for GET /api/evals/cycles/:id/automation (never includes the raw frozen snapshot). */
export interface EvalCycleAutomationView {
  cycleId: string;
  /** Latest attempt revision; 0 when the cycle has no automation attempt (valid expectedRevision for start). */
  revision: number;
  attempt: EvalAutomationAttemptSummary | null;
  state: AutomationState | null;
  step: AutomationStep | null;
  activeJob: EvalJob | null;
  budget: EvalAutomationBudgetView;
  reasonCode: AutomationReasonCode | null;
  nextAction: string | null;
  source: EvalAutomationSourceSummary | null;
}

/** Accepted control response (HTTP 202 for start/resume/cancel/takeover, 200 for pause). */
export interface EvalAutomationControlResult {
  attemptId: string;
  status: AutomationState;
  state: AutomationState;
  step: AutomationStep;
  revision: number;
  jobId?: string;
}

// ---------------------------------------------------------------------------
// D01 feedback (evidence lifecycle, server-derived ownership)
// ---------------------------------------------------------------------------

/** Custom session JSONL entry written after a completed final assistant reply persists runId -> entryId. */
export const FEEDBACK_RUN_ENTRY_CUSTOM_TYPE = "reprise-lab.run_entry";

export const EVAL_FEEDBACK_RATINGS = ["useful", "unsolved"] as const;
export const EvalFeedbackRatingSchema = z.enum(EVAL_FEEDBACK_RATINGS);
export type EvalFeedbackRating = z.infer<typeof EvalFeedbackRatingSchema>;

export const EVAL_FEEDBACK_REASON_CODES = [
  "fact_wrong",
  "missing_evidence",
  "missed_requirement",
  "tool_failure",
  "other",
] as const;
export const EvalFeedbackReasonCodeSchema = z.enum(EVAL_FEEDBACK_REASON_CODES);
export type EvalFeedbackReasonCode = z.infer<typeof EvalFeedbackReasonCodeSchema>;

export const EvalFeedbackInputRatingSchema = z.enum(["useful", "unsolved", "clear"]);
export type EvalFeedbackInputRating = z.infer<typeof EvalFeedbackInputRatingSchema>;

export const EvalFeedbackInputSchema = z
  .object({
    requestId: z.string().trim().min(1).max(120),
    sessionId: z.string().trim().min(1).max(120),
    expectedRevision: z.number().int().nonnegative(),
    rating: EvalFeedbackInputRatingSchema,
    reasonCode: EvalFeedbackReasonCodeSchema.optional(),
    note: z.string().trim().max(500).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.rating !== "unsolved" && value.reasonCode !== undefined) {
      ctx.addIssue({ code: "custom", path: ["reasonCode"], message: "只有「没解决」反馈可以带原因" });
    }
    if (value.rating === "clear" && value.note !== undefined && value.note.trim().length > 0) {
      ctx.addIssue({ code: "custom", path: ["note"], message: "撤销反馈不能附带说明" });
    }
  });
export type EvalFeedbackInput = z.infer<typeof EvalFeedbackInputSchema>;

export const EvalFeedbackRecordSchema = z.object({
  schemaVersion: z.literal(1),
  feedbackId: z.string(),
  scenarioId: z.string().nullable(),
  workspaceId: z.string(),
  sessionId: z.string(),
  entryId: z.string(),
  runId: z.string(),
  rating: EvalFeedbackRatingSchema.nullable(),
  reasonCode: EvalFeedbackReasonCodeSchema.optional(),
  note: z.string().max(500).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int().positive(),
  /** Resource-version references effective at run start (D01 leaves empty; V03 fills; unknown stays absent). */
  resourceRevisionRefs: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
});
export type EvalFeedbackRecord = z.infer<typeof EvalFeedbackRecordSchema>;

export const EvalFeedbackSourceStatusSchema = z.enum(["available", "unavailable"]);
export type EvalFeedbackSourceStatus = z.infer<typeof EvalFeedbackSourceStatusSchema>;

export const EvalFeedbackViewSchema = z.object({
  feedbackId: z.string(),
  scenarioId: z.string().nullable(),
  workspaceId: z.string(),
  sessionId: z.string(),
  entryId: z.string(),
  runId: z.string(),
  rating: EvalFeedbackRatingSchema.nullable(),
  reasonCode: EvalFeedbackReasonCodeSchema.optional(),
  note: z.string().max(500).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int().positive(),
  resourceRevisionRefs: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  sourceStatus: EvalFeedbackSourceStatusSchema,
});
export type EvalFeedbackView = z.infer<typeof EvalFeedbackViewSchema>;

export const EvalFeedbackStatsSchema = z.object({
  useful: z.number().int().nonnegative(),
  unsolved: z.number().int().nonnegative(),
  /** Active unsolved feedback waiting for review/adoption. */
  pending: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  /** Active votes whose source session/entry/run reference is no longer verifiable. */
  unavailable: z.number().int().nonnegative(),
});
export type EvalFeedbackStats = z.infer<typeof EvalFeedbackStatsSchema>;

export const EvalFeedbackSessionViewSchema = z.object({
  sessionId: z.string(),
  items: z.array(EvalFeedbackViewSchema),
  stats: EvalFeedbackStatsSchema,
});
export type EvalFeedbackSessionView = z.infer<typeof EvalFeedbackSessionViewSchema>;

export const EvalFeedbackExportSchema = z.object({
  generatedAt: z.number(),
  totals: EvalFeedbackStatsSchema,
  byScenario: z.array(
    z.object({
      scenarioId: z.string().nullable(),
      useful: z.number().int().nonnegative(),
      unsolved: z.number().int().nonnegative(),
      pending: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    }),
  ),
  byReason: z.array(
    z.object({
      reasonCode: z.union([EvalFeedbackReasonCodeSchema, z.literal("unspecified")]),
      count: z.number().int().nonnegative(),
    }),
  ),
  retentionDays: z.number().int().positive(),
});
export type EvalFeedbackExport = z.infer<typeof EvalFeedbackExportSchema>;

export const EvalFeedbackRequestRecordSchema = z.object({
  schemaVersion: z.literal(1),
  requestId: z.string(),
  scope: z.object({ sessionId: z.string(), entryId: z.string() }),
  payloadDigest: z.string(),
  status: z.literal("completed"),
  response: EvalFeedbackViewSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type EvalFeedbackRequestRecord = z.infer<typeof EvalFeedbackRequestRecordSchema>;

// ---------------------------------------------------------------------------
// D02 discovery: Signal -> Issue -> Link/Intent (schemaVersion 1)
// ---------------------------------------------------------------------------

export const DISCOVERY_SIGNAL_KINDS = ["correction", "feedback", "tool_failures"] as const;
export const DiscoverySignalKindSchema = z.enum(DISCOVERY_SIGNAL_KINDS);
export type DiscoverySignalKind = z.infer<typeof DiscoverySignalKindSchema>;

export const DISCOVERY_ISSUE_STATUSES = ["open", "linked", "dismissed", "resolved"] as const;
export const DiscoveryIssueStatusSchema = z.enum(DISCOVERY_ISSUE_STATUSES);
export type DiscoveryIssueStatus = z.infer<typeof DiscoveryIssueStatusSchema>;

export const DiscoverySignalSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string(),
    workspaceId: z.string(),
    scenarioId: z.string(),
    sessionId: z.string(),
    runId: z.string(),
    entryId: z.string().nullable(),
    kind: DiscoverySignalKindSchema,
    /** Stable evidence identifier within the signal key (fingerprint/tool+failure/callIds/feedbackId). */
    evidenceId: z.string().min(1).max(240),
    category: z.string().min(1).max(160),
    objectKey: z.string().max(200).nullable(),
    /** Sanitized static summary; never a copy of the correction/answer/feedback note text. */
    summary: z.string().min(1).max(200),
    tool: z.string().max(120).optional(),
    callIds: z.array(z.string().max(120)).max(2).optional(),
    errorClass: z.string().max(80).optional(),
    feedbackId: z.string().max(120).optional(),
    active: z.boolean(),
    sourceAvailable: z.boolean(),
    observedAt: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    revision: z.number().int().positive(),
    issueId: z.string().nullable(),
  })
  .strict();
export type DiscoverySignal = z.infer<typeof DiscoverySignalSchema>;

export const DiscoverySourceRefSchema = z.object({
  signalId: z.string(),
  sessionId: z.string(),
  runId: z.string(),
  entryId: z.string().nullable(),
  kind: DiscoverySignalKindSchema,
  evidenceId: z.string(),
  observedAt: z.number(),
  sourceStatus: z.enum(["available", "unavailable"]),
});
export type DiscoverySourceRef = z.infer<typeof DiscoverySourceRefSchema>;

export const DiscoveryIssueAuditSchema = z.object({
  at: z.number(),
  actor: z.enum(["system", "user"]),
  action: z.string().min(1).max(80),
  detail: z.string().max(300).optional(),
});
export type DiscoveryIssueAudit = z.infer<typeof DiscoveryIssueAuditSchema>;

export const DiscoveryPrimarySourceSchema = z.object({
  signalId: z.string(),
  sessionId: z.string(),
  runId: z.string(),
  entryId: z.string().nullable(),
});
export type DiscoveryPrimarySource = z.infer<typeof DiscoveryPrimarySourceSchema>;

export const DiscoveryIssueSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  workspaceId: z.string(),
  scenarioId: z.string(),
  category: z.string().min(1).max(160),
  objectKey: z.string().max(200).nullable(),
  status: DiscoveryIssueStatusSchema,
  firstSeen: z.number(),
  lastSeen: z.number(),
  uniqueRuns: z.number().int().nonnegative(),
  sourceRefs: z.array(DiscoverySourceRefSchema),
  primarySource: DiscoveryPrimarySourceSchema.nullable(),
  confidenceReason: z.string().min(1).max(400),
  suggestedAction: z.enum(["advice", "create_draft", "await_evidence"]),
  cycleId: z.string().nullable(),
  generation: z.number().int().nonnegative(),
  audit: z.array(DiscoveryIssueAuditSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int().positive(),
});
export type DiscoveryIssue = z.infer<typeof DiscoveryIssueSchema>;

export const DiscoveryLinkSchema = z.object({
  schemaVersion: z.literal(1),
  issueId: z.string(),
  generation: z.number().int().positive(),
  intentId: z.string(),
  trigger: z.enum(["auto", "manual"]),
  status: z.enum(["prepared", "linked", "failed"]),
  cycleId: z.string().nullable(),
  error: z.string().max(200).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DiscoveryLink = z.infer<typeof DiscoveryLinkSchema>;

export const DiscoveryIntentSchema = z.object({
  schemaVersion: z.literal(1),
  intentId: z.string(),
  issueId: z.string(),
  generation: z.number().int().positive(),
  cycleId: z.string(),
  trigger: z.enum(["auto", "manual"]),
  status: z.enum(["prepared", "committed", "failed"]),
  error: z.string().max(200).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DiscoveryIntent = z.infer<typeof DiscoveryIntentSchema>;

// D04 issue inbox: audited review actions with requestId idempotency and expectedRevision.
export const DISCOVERY_ISSUE_ACTIONS = ["accept", "link", "dismiss", "reopen", "merge", "split"] as const;
export const DiscoveryIssueActionSchema = z.enum(DISCOVERY_ISSUE_ACTIONS);
export type DiscoveryIssueAction = z.infer<typeof DiscoveryIssueActionSchema>;

const DiscoveryIssueActionBaseSchema = z.object({
  requestId: z.string().min(1).max(120),
  expectedRevision: z.number().int().positive(),
});
export const DiscoveryIssueAcceptInputSchema = DiscoveryIssueActionBaseSchema.extend({
  primarySignalId: z.string().min(1).max(120).optional(),
}).strict();
export type DiscoveryIssueAcceptInput = z.infer<typeof DiscoveryIssueAcceptInputSchema>;
export const DiscoveryIssueLinkInputSchema = DiscoveryIssueActionBaseSchema.extend({
  cycleId: z.string().min(1).max(120),
}).strict();
export type DiscoveryIssueLinkInput = z.infer<typeof DiscoveryIssueLinkInputSchema>;
export const DiscoveryIssueReviewInputSchema = DiscoveryIssueActionBaseSchema.extend({
  reason: z.string().max(300).optional(),
}).strict();
export type DiscoveryIssueReviewInput = z.infer<typeof DiscoveryIssueReviewInputSchema>;
export const DiscoveryIssueMergeInputSchema = DiscoveryIssueActionBaseSchema.extend({
  otherIssueId: z.string().min(1).max(120),
  reason: z.string().max(300).optional(),
}).strict();
export type DiscoveryIssueMergeInput = z.infer<typeof DiscoveryIssueMergeInputSchema>;
export const DiscoveryIssueSplitInputSchema = DiscoveryIssueActionBaseSchema.extend({
  signalIds: z.array(z.string().min(1).max(120)).min(1).max(50),
  reason: z.string().max(300).optional(),
}).strict();
export type DiscoveryIssueSplitInput = z.infer<typeof DiscoveryIssueSplitInputSchema>;

export interface DiscoveryIssueList {
  items: Array<DiscoveryIssue & { evidenceAvailable: boolean; linkedCycleExists: boolean }>;
  nextCursor: string | null;
}

export interface DiscoveryIssueView {
  issue: DiscoveryIssue;
  signals: DiscoverySignal[];
  links: DiscoveryLink[];
  cycle: { id: string; status: EvalCycle["status"]; title: string } | null;
  evidenceAvailable: boolean;
  primarySignalId: string | null;
}

export interface DiscoveryIssueAcceptResult {
  issue: DiscoveryIssue;
  cycle: EvalCycle;
  link: DiscoveryLink | null;
  created: boolean;
}

export interface DiscoveryIssueLinkResult {
  issue: DiscoveryIssue;
  cycle: EvalCycle;
  link: DiscoveryLink;
}

export const DiscoveryIssueRequestRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    requestId: z.string().min(1).max(120),
    scope: z.string().min(1).max(240),
    payloadDigest: z.string().min(1).max(120),
    action: DiscoveryIssueActionSchema,
    issueId: z.string().min(1).max(120),
    response: z.unknown(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();
export type DiscoveryIssueRequestRecord = z.infer<typeof DiscoveryIssueRequestRecordSchema>;

// ---------------------------------------------------------------------------
// M7.4 V01/V02 — resource revisions, immutable snapshots, releases & rollback
// ---------------------------------------------------------------------------

export const RESOURCE_TARGETS = [
  "scenario_system_prompt",
  "scenario_prompt",
  "scenario_skill",
  "global_skill",
  "global_prompt",
] as const;
export const ResourceTargetSchema = z.enum(RESOURCE_TARGETS);
export type ResourceTarget = z.infer<typeof ResourceTargetSchema>;

export const ResourceKeySchema = z
  .object({
    target: EvalCandidateTargetSchema,
    workspaceId: z.string().min(1).max(120).optional(),
    scenarioId: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(160),
  })
  .strict();
export type ResourceKey = z.infer<typeof ResourceKeySchema>;

export const ResourceSnapshotFileSchema = z
  .object({
    path: z.string().min(1).max(400),
    type: z.enum(["file", "dir"]),
    digest: z.string().max(120).optional(),
    mode: z.number().int().optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ResourceSnapshotFile = z.infer<typeof ResourceSnapshotFileSchema>;

export const ResourceSnapshotMetadataSchema = z
  .object({
    scenarioId: z.string().nullable().optional(),
    whitelist: z.array(z.string()).nullable().optional(),
    inheritedFrom: z.string().nullable().optional(),
    affectedScenarios: z.array(z.string()).optional(),
    model: z.string().nullable().optional(),
    permissions: z.unknown().optional(),
    mcpServers: z.array(z.string()).optional(),
    policyRevision: z.number().int().optional(),
  })
  .strict();
export type ResourceSnapshotMetadata = z.infer<typeof ResourceSnapshotMetadataSchema>;

export const ResourceSnapshotSchema = z
  .object({
    kind: z.enum(["text", "directory", "list", "null"]),
    exists: z.boolean(),
    content: z.string().nullable().optional(),
    list: z.array(z.string()).nullable().optional(),
    files: z.array(ResourceSnapshotFileSchema).optional(),
    metadata: ResourceSnapshotMetadataSchema.optional(),
  })
  .strict();
export type ResourceSnapshot = z.infer<typeof ResourceSnapshotSchema>;

export const ResourceRevisionActorSchema = z
  .object({ role: z.enum(["user", "system"]), id: z.string().min(1).max(120) })
  .strict();
export type ResourceRevisionActor = z.infer<typeof ResourceRevisionActorSchema>;

export const REVISION_SOURCE_KINDS = [
  "initial",
  "promotion",
  "rollback",
  "manual_edit",
  "create",
  "delete",
  "upload",
  "external_adopt",
] as const;
export const RevisionSourceKindSchema = z.enum(REVISION_SOURCE_KINDS);
export type RevisionSourceKind = z.infer<typeof RevisionSourceKindSchema>;

export const ResourceRevisionSourceSchema = z
  .object({
    kind: RevisionSourceKindSchema,
    proposalId: z.string().optional(),
    cycleId: z.string().optional(),
    baselineRunId: z.string().optional(),
    evalRunId: z.string().optional(),
    releaseId: z.string().optional(),
    operationId: z.string().optional(),
  })
  .strict();
export type ResourceRevisionSource = z.infer<typeof ResourceRevisionSourceSchema>;

export const ResourceRevisionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(120),
    resourceKey: ResourceKeySchema,
    parentRevisionId: z.string().nullable(),
    createdAt: z.number(),
    actor: ResourceRevisionActorSchema,
    source: ResourceRevisionSourceSchema,
    contentDigest: z.string().min(1).max(120),
    exists: z.boolean(),
    snapshotRef: z.string().min(1).max(200),
    dependencyDigest: z.string().min(1).max(120),
    externalChange: z.boolean().optional(),
  })
  .strict();
export type ResourceRevision = z.infer<typeof ResourceRevisionSchema>;

export const RELEASE_ACTIONS = [
  "promote",
  "rollback",
  "manual_edit",
  "create",
  "delete",
  "upload",
  "external_adopt",
] as const;
export const ReleaseActionSchema = z.enum(RELEASE_ACTIONS);
export type ReleaseAction = z.infer<typeof ReleaseActionSchema>;

export const RELEASE_STATUSES = [
  "prepared",
  "applied",
  "committed",
  "refresh_pending",
  "recovery_required",
  "failed",
  "aborted",
] as const;
export const ReleaseStatusSchema = z.enum(RELEASE_STATUSES);
export type ReleaseStatus = z.infer<typeof ReleaseStatusSchema>;

export const ReleaseChangeSchema = z
  .object({
    path: z.string().min(1).max(300),
    before: z.unknown(),
    after: z.unknown(),
  })
  .strict();
export type ReleaseChange = z.infer<typeof ReleaseChangeSchema>;

export const ReleasePostCheckSchema = z
  .object({
    id: z.string().min(1).max(120),
    releaseId: z.string().min(1).max(120),
    checkKind: z.string().min(1).max(80),
    status: z.enum(["queued", "running", "completed", "failed", "superseded", "waiting_manual"]),
    comparison: z.enum(["promotion_baseline", "rollback_target", "incomparable"]).optional(),
    jobId: z.string().optional(),
    runId: z.string().optional(),
    baselineRunId: z.string().optional(),
    reason: z.string().max(300).optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();
export type ReleasePostCheck = z.infer<typeof ReleasePostCheckSchema>;

export const ReleaseSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(120),
    requestId: z.string().min(1).max(120),
    action: ReleaseActionSchema,
    status: ReleaseStatusSchema,
    resourceKey: ResourceKeySchema,
    beforeSnapshotRef: z.string().nullable(),
    expectedAfterSnapshotRef: z.string().nullable(),
    beforeRevisionId: z.string().nullable(),
    afterRevisionId: z.string().nullable(),
    revertsReleaseId: z.string().nullable(),
    proposalId: z.string().optional(),
    cycleId: z.string().optional(),
    baselineRunId: z.string().optional(),
    evalRunId: z.string().optional(),
    changes: z.array(ReleaseChangeSchema),
    refreshStatus: z.enum(["ok", "pending", "failed"]),
    refreshError: z.string().max(300).optional(),
    actor: ResourceRevisionActorSchema,
    postChecks: z.array(ReleasePostCheckSchema).optional(),
    error: z.string().max(300).optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    committedAt: z.number().optional(),
  })
  .strict();
export type Release = z.infer<typeof ReleaseSchema>;

export const ReleaseListQuerySchema = z
  .object({ scenarioId: z.string().optional(), target: ResourceTargetSchema.optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).optional() })
  .strict();
export type ReleaseListQuery = z.infer<typeof ReleaseListQuerySchema>;

export interface ReleaseList {
  items: Release[];
  nextCursor: string | null;
}

export interface ResourceRevisionView extends ResourceRevision {
  isHead: boolean;
  liveDigest: string | null;
  externalChange: boolean;
  rolledBackByReleaseId: string | null;
}

export interface ReleaseDetailView {
  release: Release;
  before: { revision: ResourceRevision | null; snapshot: ResourceSnapshot | null };
  after: { revision: ResourceRevision | null; snapshot: ResourceSnapshot | null };
  headRevisionId: string | null;
  liveDigest: string | null;
  externalChange: boolean;
}

export interface ReleaseDiff {
  resourceKey: ResourceKey;
  from: { revisionId: string; releaseId: string | null; digest: string; exists: boolean; createdAt: number };
  to: { revisionId: string; releaseId: string | null; digest: string; exists: boolean; createdAt: number };
  comparable: boolean;
  reason?: string;
  changes: ReleaseChange[];
  impact: {
    affectedScenarios: string[];
    filesRemoved: string[];
    filesAdded: string[];
    filesChanged: string[];
    whitelistDelta: { before: string[] | null; after: string[] | null } | null;
  };
}

export interface RollbackPreview {
  releaseId: string;
  targetRevisionId: string;
  currentRevisionId: string;
  resourceKey: ResourceKey;
  currentDigest: string;
  targetDigest: string;
  impact: {
    affectedScenarios: string[];
    filesToRemove: string[];
    filesToRestore: string[];
    whitelistDelta: { before: string[] | null; after: string[] | null } | null;
  };
  recoverable: boolean;
  unrecoverableReasons: string[];
  confirmationToken: string;
  expiresAt: number;
  createdAt: number;
}

export const RollbackInputSchema = z
  .object({
    requestId: z.string().min(1).max(120),
    expectedHeadRevisionId: z.string().min(1).max(120),
    confirmationToken: z.string().min(1).max(200),
  })
  .strict();
export type RollbackInput = z.infer<typeof RollbackInputSchema>;

export interface VersionUsageReport {
  snapshots: number;
  revisions: number;
  releases: number;
  bytes: number;
  referencedSnapshots: number;
  unreferencedSnapshots: string[];
  conservative: true;
  note: string;
}

export const VersionAdoptInputSchema = z
  .object({
    requestId: z.string().min(1).max(120),
    target: ResourceTargetSchema,
    scenarioId: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(160),
  })
  .strict();
export type VersionAdoptInput = z.infer<typeof VersionAdoptInputSchema>;

export const ReleasePostCheckTriggerInputSchema = z.object({ requestId: z.string().min(1).max(120).optional() }).strict();
export type ReleasePostCheckTriggerInput = z.infer<typeof ReleasePostCheckTriggerInputSchema>;

export interface ReleasePostCheckView {
  release: Release;
  postCheck: ReleasePostCheck;
}

export interface VersionFeedbackStats {
  scenarioId: string | null;
  from: number | null;
  to: number | null;
  independentRuns: number;
  feedbackRuns: number;
  negativeFeedback: number;
  corrections: number;
  toolErrors: number;
  collectionCoverage: { numerator: number; denominator: number; display: string };
  knownDurationRuns: number;
  totalDurationMs: number;
  knownTokenRuns: number;
  totalTokens: number;
  unknownVersionRuns: number;
  insufficientSample: boolean;
  configurationChanged: boolean;
  note: string;
}

// ---------------------------------------------------------------------------
// WebSocket frames
// ---------------------------------------------------------------------------

export const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;

export const ClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().min(1),
    type: z.literal("session.subscribe"),
    sessionId: z.string().min(1),
    afterSeq: z.number().int().min(0).default(0),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("session.unsubscribe"),
    sessionId: z.string().min(1),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("session.command"),
    sessionId: z.string().min(1),
    command: SessionCommandSchema,
  }),
  z.object({ id: z.string().min(1), type: z.literal("ping") }),
]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

export const SubscribeResultSchema = z.object({
  needSnapshot: z.boolean(),
  replayed: z.number().int().nonnegative(),
});
export type SubscribeResult = z.infer<typeof SubscribeResultSchema>;

export type ServerFrame =
  | { id: string; type: "ack"; ok: true; result?: unknown }
  | { id: string; type: "ack"; ok: false; error: ApiError }
  | { type: "event"; event: SessionEvent }
  | { id: string; type: "pong" };

export type WsCloseCode = 4401;

export function parseJsonSafe<T>(schema: z.ZodType<T>, input: unknown): { ok: true; data: T } | { ok: false; error: string } {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, data: result.data };
  const issue = result.error.issues[0];
  const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
  return { ok: false, error: `${path}${issue?.message ?? "invalid"}` };
}
