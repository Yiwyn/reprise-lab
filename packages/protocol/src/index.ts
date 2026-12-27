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

export const ContentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), thinking: z.string() }),
  z.object({ type: z.literal("tool_call"), id: z.string(), name: z.string(), arguments: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.string(),
    isError: z.boolean(),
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
});
export type SessionEntryMeta = z.infer<typeof SessionEntryMetaSchema>;

export const SessionEntryViewSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  ts: z.number(),
  author: z.enum(["user", "assistant", "tool", "summary"]),
  blocks: z.array(ContentBlockSchema),
  meta: SessionEntryMetaSchema.optional(),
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

export const ScenarioInputSchema = z.object({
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

export const SkillSourceSchema = z.enum(["project", "global", "other"]);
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
});
export type SkillInfo = z.infer<typeof SkillInfoSchema>;

export const SkillDetailSchema = SkillInfoSchema.extend({ content: z.string() });
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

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

export const EvalCheckSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("contains"), value: z.string().min(1), caseSensitive: z.boolean().optional() }),
  z.object({ type: z.literal("not_contains"), value: z.string().min(1), caseSensitive: z.boolean().optional() }),
  z.object({ type: z.literal("regex"), pattern: z.string().min(1), flags: z.string().max(10).optional() }),
  z.object({ type: z.literal("tool_called"), name: z.string().min(1) }),
  z.object({ type: z.literal("tool_not_called"), name: z.string().min(1) }),
]);
export type EvalCheck = z.infer<typeof EvalCheckSchema>;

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
});
export type EvalMcpReplay = z.infer<typeof EvalMcpReplaySchema>;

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
});
export type EvalTask = z.infer<typeof EvalTaskSchema>;

const EvalSuiteIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/, "任务集 id 只能包含字母、数字、._-，且以字母或数字开头")
  .refine((value) => !value.includes(".."), "任务集 id 不能包含 ..");

export const EvalSuiteInputSchema = z.object({
  id: EvalSuiteIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
  /** Bind the suite to a scenario (ADR-013): isolated runs use its model, skills, rules/prompts and offline MCP replay. */
  scenarioId: z.string().trim().regex(SCENARIO_ID_PATTERN, "无效的场景 ID").nullable().optional(),
  tasks: z.array(EvalTaskSchema).min(1).max(100),
});
export type EvalSuiteInput = z.infer<typeof EvalSuiteInputSchema>;

export const EvalSuiteSchema = z.object({
  id: EvalSuiteIdSchema,
  name: z.string(),
  description: z.string().optional(),
  passThreshold: z.number().min(0).max(1),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable().optional(),
  tasks: z.array(EvalTaskSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

export const CreateEvalSuiteFromSessionInputSchema = z.object({
  sessionId: z.string().trim().min(1).max(120),
  suiteId: EvalSuiteIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
  /** Extra deterministic checks appended to the auto checks (MCP tool_called / non-empty output). */
  checks: z.array(EvalCheckSchema).max(50).optional(),
  /** Create one task per user turn instead of only the last user turn. */
  includeAllTurns: z.boolean().optional(),
});
export type CreateEvalSuiteFromSessionInput = z.infer<typeof CreateEvalSuiteFromSessionInputSchema>;

export const EVAL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const EvalCandidateNameSchema = z
  .string()
  .trim()
  .regex(EVAL_NAME_PATTERN, "名称只能包含字母、数字、._-，且以字母或数字开头")
  .refine((value) => !value.includes(".."), "名称不能包含 ..");

export const EvalCandidateKindSchema = z.enum(["skill", "prompt"]);
export type EvalCandidateKind = z.infer<typeof EvalCandidateKindSchema>;

export const EvalCandidateSchema = z.object({
  kind: EvalCandidateKindSchema,
  name: EvalCandidateNameSchema,
  content: z.string().min(1).max(100_000),
});
export type EvalCandidate = z.infer<typeof EvalCandidateSchema>;

export const EvalRunStatusSchema = z.enum(["running", "completed", "failed"]);
export type EvalRunStatus = z.infer<typeof EvalRunStatusSchema>;

export const EvalCheckResultSchema = z.object({
  type: z.string(),
  description: z.string(),
  passed: z.boolean(),
  detail: z.string().optional(),
});
export type EvalCheckResult = z.infer<typeof EvalCheckResultSchema>;

export const EvalTaskResultSchema = z.object({
  taskId: z.string(),
  taskName: z.string().optional(),
  score: z.number(),
  passed: z.boolean(),
  checks: z.array(EvalCheckResultSchema),
  finalText: z.string().optional(),
  toolCalls: z.array(z.string()).optional(),
  error: z.string().optional(),
  durationMs: z.number().optional(),
});
export type EvalTaskResult = z.infer<typeof EvalTaskResultSchema>;

export const EvalRunCandidateRefSchema = z.object({
  kind: EvalCandidateKindSchema,
  name: z.string(),
});
export type EvalRunCandidateRef = z.infer<typeof EvalRunCandidateRefSchema>;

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
  results: z.array(EvalTaskResultSchema),
});
export type EvalRun = z.infer<typeof EvalRunSchema>;

export const CreateEvalRunInputSchema = z.object({
  suiteId: z.string().trim().min(1).max(80),
  candidate: EvalCandidateSchema.optional(),
});
export type CreateEvalRunInput = z.infer<typeof CreateEvalRunInputSchema>;

export const EvalProposalStatusSchema = z.enum(["draft", "passed", "failed", "promoted", "rejected"]);
export type EvalProposalStatus = z.infer<typeof EvalProposalStatusSchema>;

export const CreateEvalProposalInputSchema = z.object({
  kind: EvalCandidateKindSchema,
  name: EvalCandidateNameSchema,
  content: z.string().min(1).max(100_000),
  suiteId: z.string().trim().min(1).max(80),
  rationale: z.string().trim().max(4000).optional(),
});
export type CreateEvalProposalInput = z.infer<typeof CreateEvalProposalInputSchema>;

export const UpdateEvalProposalInputSchema = z.object({
  name: EvalCandidateNameSchema.optional(),
  content: z.string().min(1).max(100_000).optional(),
  suiteId: z.string().trim().min(1).max(80).optional(),
  rationale: z.string().trim().max(4000).optional(),
});
export type UpdateEvalProposalInput = z.infer<typeof UpdateEvalProposalInputSchema>;

export const EvalProposalSchema = z.object({
  id: z.string(),
  kind: EvalCandidateKindSchema,
  name: z.string(),
  content: z.string(),
  rationale: z.string().optional(),
  suiteId: z.string(),
  scenarioId: z.string().regex(SCENARIO_ID_PATTERN).nullable().optional(),
  status: EvalProposalStatusSchema,
  baselineRunId: z.string().optional(),
  evalRunId: z.string().optional(),
  baselineScore: z.number().optional(),
  evalScore: z.number().optional(),
  gatePassed: z.boolean().optional(),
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
});
export type EvaluateProposalInput = z.infer<typeof EvaluateProposalInputSchema>;

export const RejectProposalInputSchema = z.object({
  reason: z.string().trim().max(1000).optional(),
});
export type RejectProposalInput = z.infer<typeof RejectProposalInputSchema>;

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
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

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
  /** An effective key is configured (either AGENT_TOKEN env or config.json apiServerKey). */
  authEnabled: z.boolean(),
  /** Where the effective key comes from; null when auth is disabled. */
  keySource: z.enum(["env", "config"]).nullable(),
  /** AGENT_TOKEN env var is set and takes precedence over the config key. */
  envOverride: z.boolean(),
  /** Masked preview of the effective key (never the full key), or null. */
  keyPreview: z.string().nullable(),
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

export const SessionSnapshotSchema = z.object({
  info: SessionInfoSchema,
  entries: z.array(SessionEntryViewSchema),
  lastSeq: z.number().int().nonnegative(),
  runStatus: RunStatusSchema,
  pendingPermissions: z.array(PermissionRequestSchema),
  usage: UsageInfoSchema.nullable(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

// ---------------------------------------------------------------------------
// Commands (client -> runtime)
// ---------------------------------------------------------------------------

export const SessionCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("prompt"), text: z.string().min(1).max(100_000) }),
  z.object({ type: z.literal("steer"), text: z.string().min(1).max(100_000) }),
  z.object({ type: z.literal("followUp"), text: z.string().min(1).max(100_000) }),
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
  entryId: z.string().optional(),
});
export type EventMeta = z.infer<typeof EventMetaSchema>;

export const SessionEventPayloadSchemas = {
  "user.message": z.object({ text: z.string() }),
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
