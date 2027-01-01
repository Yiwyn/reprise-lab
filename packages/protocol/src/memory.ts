import { z } from "zod";

// ---------------------------------------------------------------------------
// M8.1 — ordinary memory: strict record, scoped visibility, admin commands.
// This file is the single data definition for ordinary memory (docs/m8/01-memory.md).
// The Markdown fact source stores the same fields in snake_case front matter;
// the runtime codec maps between that file format and these camelCase records.
// ---------------------------------------------------------------------------

export const MEMORY_SCHEMA_VERSION = 1 as const;
export const MEMORY_RECORD_FIELDS = [
  "memory_schema",
  "id",
  "workspace_id",
  "scope",
  "scenario_id",
  "scenario_generation",
  "revision",
  "title",
  "tags",
  "source",
  "source_session_id",
  "kind",
  "fact_key",
  "state",
  "created_at",
  "updated_at",
  "expires_at",
  "confirmed_at",
  "supersedes",
] as const;

export const MEMORY_SCOPE_KINDS = ["workspace", "scenario"] as const;
export const MemoryScopeKindSchema = z.enum(MEMORY_SCOPE_KINDS);
export type MemoryScopeKind = z.infer<typeof MemoryScopeKindSchema>;

export const MEMORY_SOURCES = ["user", "tool", "reflection"] as const;
export const MemorySourceSchema = z.enum(MEMORY_SOURCES);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const MEMORY_KINDS = ["general", "profile", "preference", "fact"] as const;
export const MemoryKindSchema = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

/** Stored states (persisted on disk). `expired` and `invalid` are derived and never stored. */
export const MEMORY_STORED_STATES = ["active", "paused", "disputed", "superseded"] as const;
export const MemoryStoredStateSchema = z.enum(MEMORY_STORED_STATES);
export type MemoryStoredState = z.infer<typeof MemoryStoredStateSchema>;

export const MEMORY_EFFECTIVE_STATES = ["active", "paused", "disputed", "superseded", "expired", "invalid"] as const;
export const MemoryEffectiveStateSchema = z.enum(MEMORY_EFFECTIVE_STATES);
export type MemoryEffectiveState = z.infer<typeof MemoryEffectiveStateSchema>;

/** Memory ids double as Markdown file stems (`<id>.md`); path-unsafe characters are rejected. */
export const MEMORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
export const MemoryIdSchema = z.string().regex(MEMORY_ID_PATTERN, "无效的记忆 ID");

/** Admin-confirmed single-value key: lowercase leading letter, digits/dot/underscore/dash, max 80. */
export const FACT_KEY_PATTERN = /^[a-z][a-z0-9._-]{0,79}$/;
export const FactKeySchema = z.string().regex(FACT_KEY_PATTERN, "无效的 factKey");

export const MEMORY_TAGS_MAX = 20;
export const MEMORY_TITLE_MAX = 120;
export const MEMORY_CONTENT_MAX = 20_000;
export const MemoryTagsSchema = z.array(z.string().trim().min(1).max(40)).max(MEMORY_TAGS_MAX);

const FiniteIntSchema = z.number().int().refine(Number.isFinite, "必须是有限整数");

export const MemoryRecordSchema = z
  .strictObject({
    memorySchema: z.literal(MEMORY_SCHEMA_VERSION),
    id: MemoryIdSchema,
    workspaceId: z.string().min(1).max(120),
    scope: MemoryScopeKindSchema,
    scenarioId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/).nullable(),
    scenarioGeneration: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/).nullable(),
    revision: z.number().int().min(1),
    title: z.string().trim().min(1).max(MEMORY_TITLE_MAX),
    tags: MemoryTagsSchema,
    source: MemorySourceSchema,
    sourceSessionId: z.string().min(1).max(120).nullable(),
    kind: MemoryKindSchema,
    factKey: FactKeySchema.nullable(),
    state: MemoryStoredStateSchema,
    createdAt: FiniteIntSchema,
    updatedAt: FiniteIntSchema,
    expiresAt: FiniteIntSchema.nullable(),
    confirmedAt: FiniteIntSchema.nullable(),
    supersedes: MemoryIdSchema.nullable(),
    content: z.string().min(1).max(MEMORY_CONTENT_MAX),
  })
  .superRefine((record, ctx) => {
    if (record.scope === "workspace") {
      if (record.scenarioId !== null || record.scenarioGeneration !== null) {
        ctx.addIssue({ code: "custom", path: ["scope"], message: "workspace 作用域的场景字段必须为 null" });
      }
    } else if (record.scenarioId === null || record.scenarioGeneration === null) {
      ctx.addIssue({ code: "custom", path: ["scope"], message: "scenario 作用域必须同时提供 scenarioId 和 scenarioGeneration" });
    }
    if (record.kind === "profile" && record.confirmedAt === null) {
      ctx.addIssue({ code: "custom", path: ["confirmedAt"], message: "画像必须显式标为 profile 且经确认" });
    }
    if (record.supersedes !== null && record.supersedes === record.id) {
      ctx.addIssue({ code: "custom", path: ["supersedes"], message: "supersedes 不能引用自身" });
    }
    if (record.updatedAt < record.createdAt) {
      ctx.addIssue({ code: "custom", path: ["updatedAt"], message: "updatedAt 不能早于 createdAt" });
    }
  });
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

/** The public projection injected to models and returned by memory tools. */
export const MemoryPromptItemSchema = z.strictObject({
  id: MemoryIdSchema,
  title: z.string(),
  content: z.string(),
  kind: MemoryKindSchema,
  factKey: FactKeySchema.nullable(),
  scope: MemoryScopeKindSchema,
});
export type MemoryPromptItem = z.infer<typeof MemoryPromptItemSchema>;

// ---------------------------------------------------------------------------
// Admin views
// ---------------------------------------------------------------------------

export const MEMORY_BLOCK_REASONS = [
  "paused",
  "disputed",
  "superseded",
  "expired",
  "invalid",
  "deleted",
  "scope",
  "key_overridden",
  "key_blocked",
  "not_found",
] as const;
export const MemoryBlockReasonSchema = z.enum(MEMORY_BLOCK_REASONS);
export type MemoryBlockReason = z.infer<typeof MemoryBlockReasonSchema>;

export interface MemoryAdminSummary {
  id: string;
  title: string;
  tags: string[];
  scope: MemoryScopeKind;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  kind: MemoryKind;
  factKey: string | null;
  /** Stored state. */
  state: MemoryStoredState;
  /** Derived state: stored state plus expiry/invalid. */
  effectiveState: MemoryEffectiveState;
  /** Why the derived state applies (e.g. `expired`, `fact_key_conflict`, `missing_scope`). */
  effectiveReason: string | null;
  revision: number;
  digest: string;
  source: MemorySource;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  confirmedAt: number | null;
  supersedes: string | null;
  contentPreview: string;
  /** True when this scenario-scoped keyed record currently overrides a workspace-global key. */
  overridesGlobal: boolean;
  /** True when a scenario-scoped record is blocking the inherited global value for the same key. */
  blocksGlobal: boolean;
}

export interface MemorySameKeyConflict {
  id: string;
  title: string;
  state: MemoryStoredState;
  effectiveState: MemoryEffectiveState;
  revision: number;
  updatedAt: number;
}

export interface MemoryDependentExperience {
  experienceId: string;
  versionId: string | null;
  methodKey: string;
  dependencyKind: string;
  reason: string;
}

export interface MemoryAdminDetail extends MemoryAdminSummary {
  record: MemoryRecord;
  sameKeyConflicts: MemorySameKeyConflict[];
  dependents: MemoryDependentExperience[];
  /** For scenario records: whether the same key exists at workspace scope and what it says. */
  globalSameKey: { id: string; title: string; contentPreview: string; effectiveState: MemoryEffectiveState } | null;
}

export interface MemoryAdminList {
  items: MemoryAdminSummary[];
  nextCursor: string | null;
}

/** Effective value preview for one scope (what a session in that scope would actually see). */
export interface MemoryEffectiveItem {
  memoryId: string;
  title: string;
  content: string;
  kind: MemoryKind;
  factKey: string | null;
  /** `workspace` = inherited global value, `scenario` = scenario override. */
  origin: MemoryScopeKind;
  revision: number;
  updatedAt: number;
}

export interface MemoryEffectiveView {
  scope: MemoryScopeKind;
  scenarioId: string | null;
  scenarioGeneration: string | null;
  items: MemoryEffectiveItem[];
  /** Scenario keys whose override is present but blocked (disputed/paused/expired): global value stays hidden. */
  blockedKeys: Array<{ factKey: string; reason: MemoryBlockReason; recordId: string }>;
}

// ---------------------------------------------------------------------------
// Admin command inputs
// ---------------------------------------------------------------------------

export const MEMORY_ADMIN_ACTIONS = [
  "edit",
  "govern",
  "pause",
  "resume",
  "replace",
  "renew",
  "inherit",
  "remove",
] as const;
export const MemoryAdminActionSchema = z.enum(MEMORY_ADMIN_ACTIONS);
export type MemoryAdminAction = z.infer<typeof MemoryAdminActionSchema>;

export const RequestIdSchema = z.string().trim().min(1).max(100);
export const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/, "无效的摘要");

const CommandBase = {
  requestId: RequestIdSchema,
  expectedRevision: z.number().int().min(1),
  expectedDigest: DigestSchema,
  /** Confirmation reference obtained from an impact preview when the action requires one. */
  impactRef: z.string().min(8).max(200).optional(),
};

export const CreateMemoryInputSchema = z
  .strictObject({
    requestId: RequestIdSchema,
    scope: MemoryScopeKindSchema,
    scenarioId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/).nullable().optional(),
    title: z.string().trim().max(MEMORY_TITLE_MAX).optional(),
    content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX),
    tags: MemoryTagsSchema.optional(),
    kind: MemoryKindSchema.optional(),
    factKey: FactKeySchema.nullable().optional(),
    expiresAt: FiniteIntSchema.nullable().optional(),
    confirmProfile: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scope === "workspace" && value.scenarioId !== null && value.scenarioId !== undefined) {
      ctx.addIssue({ code: "custom", path: ["scenarioId"], message: "workspace 作用域不能指定 scenarioId" });
    }
    if (value.scope === "scenario" && (value.scenarioId === null || value.scenarioId === undefined)) {
      ctx.addIssue({ code: "custom", path: ["scenarioId"], message: "scenario 作用域必须指定 scenarioId" });
    }
    if (value.kind === "profile" && value.confirmProfile !== true) {
      ctx.addIssue({ code: "custom", path: ["confirmProfile"], message: "画像必须明确确认" });
    }
  });
export type CreateMemoryInput = z.infer<typeof CreateMemoryInputSchema>;

export const MemoryEditInputSchema = z.strictObject({
  ...CommandBase,
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX).optional(),
  content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX).optional(),
  tags: MemoryTagsSchema.optional(),
  expiresAt: FiniteIntSchema.nullable().optional(),
});
export type MemoryEditInput = z.infer<typeof MemoryEditInputSchema>;

export const MemoryGovernInputSchema = z.strictObject({
  ...CommandBase,
  kind: MemoryKindSchema.optional(),
  factKey: FactKeySchema.nullable().optional(),
  confirmProfile: z.boolean().optional(),
});
export type MemoryGovernInput = z.infer<typeof MemoryGovernInputSchema>;

export const MemoryPauseInputSchema = z.strictObject({
  ...CommandBase,
  reason: z.string().trim().max(200).optional(),
});
export type MemoryPauseInput = z.infer<typeof MemoryPauseInputSchema>;

export const MemoryResumeInputSchema = z.strictObject({ ...CommandBase });
export type MemoryResumeInput = z.infer<typeof MemoryResumeInputSchema>;

export const MemoryReplaceInputSchema = z.strictObject({
  ...CommandBase,
  content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX),
  title: z.string().trim().max(MEMORY_TITLE_MAX).optional(),
  tags: MemoryTagsSchema.optional(),
  kind: MemoryKindSchema.optional(),
  expiresAt: FiniteIntSchema.nullable().optional(),
  confirmProfile: z.boolean().optional(),
});
export type MemoryReplaceInput = z.infer<typeof MemoryReplaceInputSchema>;

export const MemoryRenewInputSchema = z.strictObject({
  ...CommandBase,
  expiresAt: FiniteIntSchema.nullable(),
  confirm: z.literal(true),
});
export type MemoryRenewInput = z.infer<typeof MemoryRenewInputSchema>;

export const MemoryInheritInputSchema = z.strictObject({ ...CommandBase });
export type MemoryInheritInput = z.infer<typeof MemoryInheritInputSchema>;

export const MemoryRemoveInputSchema = z.strictObject({ ...CommandBase });
export type MemoryRemoveInput = z.infer<typeof MemoryRemoveInputSchema>;

export const MemoryImpactInputSchema = z.strictObject({
  action: z.enum(["create", "edit", "govern", "pause", "resume", "replace", "renew", "inherit", "remove"]),
  /** Proposed target fields (used to compute what would change). */
  scope: MemoryScopeKindSchema.optional(),
  scenarioId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/).nullable().optional(),
  kind: MemoryKindSchema.optional(),
  factKey: FactKeySchema.nullable().optional(),
  expiresAt: FiniteIntSchema.nullable().optional(),
});
export type MemoryImpactInput = z.infer<typeof MemoryImpactInputSchema>;

export interface MemoryImpactAffected {
  id: string;
  title: string;
  scope: MemoryScopeKind;
  scenarioId: string | null;
  state: MemoryStoredState;
  effectiveState: MemoryEffectiveState;
  role: "target" | "same_key" | "override" | "global_same_key";
}

export interface MemoryImpactValue {
  memoryId: string | null;
  title: string;
  contentPreview: string;
  scope: MemoryScopeKind | null;
}

export interface MemoryImpactPreview {
  previewRef: string;
  action: MemoryImpactInput["action"];
  targetId: string | null;
  scenarioGeneration: string | null;
  affected: MemoryImpactAffected[];
  /** Value in effect before the action (for the target scope). */
  currentValue: MemoryImpactValue | null;
  /** Value that would be in effect after the action. */
  resultValue: MemoryImpactValue | null;
  inheritsGlobal: boolean;
  revealsGlobal: boolean;
  dependentExperiences: MemoryDependentExperience[];
  /** Whether the corresponding command requires this preview as `impactRef`. */
  requiresConfirmation: boolean;
  expiresAt: number;
}

// ---------------------------------------------------------------------------
// Admin query
// ---------------------------------------------------------------------------

export const MEMORY_LIST_SCOPES = ["all", "workspace", "scenario"] as const;
export const MemoryListScopeSchema = z.enum(MEMORY_LIST_SCOPES);
export type MemoryListScope = z.infer<typeof MemoryListScopeSchema>;

export const MemoryListQuerySchema = z
  .strictObject({
    scope: MemoryListScopeSchema,
    scenarioId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/).optional(),
    q: z.string().trim().max(200).optional(),
    tag: z.string().trim().max(40).optional(),
    kind: MemoryKindSchema.optional(),
    state: MemoryEffectiveStateSchema.optional(),
    factKey: FactKeySchema.optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .superRefine((value, ctx) => {
    const needsScenario = value.scope === "scenario" || value.scope === "all";
    if (needsScenario && typeof value.scenarioId !== "string") {
      ctx.addIssue({ code: "custom", path: ["scenarioId"], message: "该查询范围需要 scenarioId" });
    }
    if (value.scope === "workspace" && value.scenarioId !== undefined) {
      ctx.addIssue({ code: "custom", path: ["scenarioId"], message: "workspace 范围不接受 scenarioId" });
    }
  });
export type MemoryListQuery = z.infer<typeof MemoryListQuerySchema>;

export const MemoryEffectiveQuerySchema = z.strictObject({
  scenarioId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/).nullable().optional(),
});
export type MemoryEffectiveQuery = z.infer<typeof MemoryEffectiveQuerySchema>;

/** User-facing suggestion when a tool write matches a blocked/superseded record. */
export const MEMORY_WRITE_BLOCKED_NOTE = "该内容与已停用或已替代的记忆一致，未创建新记录；需要人工复核后再决定是否恢复。";
