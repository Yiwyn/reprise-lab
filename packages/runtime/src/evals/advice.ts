// ---------------------------------------------------------------------------
// Eval advice (Phase 1): MCP root-cause findings are advisory only — they never
// enter the eval gate or modify connection/credential config. Only a safe
// subset (scenario.mcpServers whitelist / scenario.permissions) may be applied.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import type { CreateEvalAdviceInput, EvalAdvice, Scenario, ScenarioInput, UpdateEvalAdviceStatusInput } from "@reprise-lab/protocol";
import { SCENARIO_ID_PATTERN, ScenarioPermissionsSchema } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { ScenarioStore } from "../scenarios/store.js";
import type { EvalStore } from "./store.js";

const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PATCH_KEYS = new Set(["mcpServers", "permissions"]);

export interface EvalAdviceManagerOptions {
  store: EvalStore;
  scenarios?: ScenarioStore;
  refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
}

function genAdviceId(): string {
  return `adv_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function scenarioInputFrom(scenario: Scenario, overrides: Partial<ScenarioInput> = {}): ScenarioInput {
  return {
    id: scenario.id,
    name: scenario.name,
    description: scenario.description,
    model: scenario.model,
    mcpServers: scenario.mcpServers,
    skills: scenario.skills,
    permissions: scenario.permissions,
    systemPrompt: scenario.systemPrompt,
    ...overrides,
  };
}

export class EvalAdviceManager {
  private readonly store: EvalStore;
  private readonly scenarios?: ScenarioStore;
  private readonly refreshScenarioSessions?: (scenarioId: string) => Promise<void>;

  constructor(options: EvalAdviceManagerOptions) {
    this.store = options.store;
    this.scenarios = options.scenarios;
    this.refreshScenarioSessions = options.refreshScenarioSessions;
  }

  list(scenarioId?: string): EvalAdvice[] {
    const all = this.store.listAdvice();
    return scenarioId ? all.filter((a) => a.scenarioId === scenarioId) : all;
  }

  private require(id: string): EvalAdvice {
    const advice = this.store.getAdvice(id);
    if (!advice) throw new RuntimeError("NOT_FOUND", `建议不存在：${id}`);
    return advice;
  }

  get(id: string): EvalAdvice {
    return this.require(id);
  }

  create(input: CreateEvalAdviceInput): EvalAdvice {
    if (!SCENARIO_ID_PATTERN.test(input.scenarioId)) {
      throw new RuntimeError("INVALID_COMMAND", `无效的场景 ID：${input.scenarioId}`);
    }
    if (this.scenarios && !this.scenarios.get(input.scenarioId)) {
      throw new RuntimeError("NOT_FOUND", `场景不存在：${input.scenarioId}`);
    }
    const now = Date.now();
    const advice: EvalAdvice = {
      id: genAdviceId(),
      scenarioId: input.scenarioId,
      ...(input.source ? { source: input.source } : {}),
      layer: input.layer,
      ...(input.server ? { server: input.server } : {}),
      ...(input.tool ? { tool: input.tool } : {}),
      category: input.category,
      finding: input.finding,
      suggestion: input.suggestion,
      ...(input.configPatch !== undefined ? { configPatch: input.configPatch } : {}),
      evidence: input.evidence ?? [],
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveAdvice(advice);
    return advice;
  }

  updateStatus(id: string, input: UpdateEvalAdviceStatusInput): EvalAdvice {
    const existing = this.require(id);
    if (existing.status === "applied") {
      throw new RuntimeError("INVALID_STATE", "已应用的建议不可修改状态");
    }
    const next: EvalAdvice = { ...existing, status: input.status, updatedAt: Date.now() };
    this.store.saveAdvice(next);
    return next;
  }

  /**
   * Apply a safe scenario-level patch (only scenario.mcpServers / scenario.permissions).
   * Connection / credential / command changes are advice-only and rejected here.
   */
  async apply(id: string): Promise<EvalAdvice> {
    const existing = this.require(id);
    if (existing.status === "applied") throw new RuntimeError("INVALID_STATE", "建议已应用");
    if (existing.status === "dismissed") throw new RuntimeError("INVALID_STATE", "已忽略的建议不能应用");
    if (!this.scenarios) throw new RuntimeError("INVALID_COMMAND", "场景存储不可用，无法应用建议");
    const scenario = this.scenarios.get(existing.scenarioId);
    if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${existing.scenarioId}`);
    const patch = existing.configPatch;
    if (existing.layer !== "scenario" || !isPlainObject(patch)) {
      throw new RuntimeError("INVALID_COMMAND", "该建议仅提供调整意见（连接/认证/工具类配置不支持自动应用）");
    }
    const keys = Object.keys(patch);
    if (keys.length === 0 || keys.some((key) => !SAFE_PATCH_KEYS.has(key))) {
      throw new RuntimeError("INVALID_COMMAND", "仅支持自动应用场景 MCP 白名单（mcpServers）与权限（permissions）调整");
    }
    const overrides: Partial<ScenarioInput> = {};
    if ("mcpServers" in patch) {
      const raw = patch.mcpServers;
      if (raw !== null) {
        if (!Array.isArray(raw) || raw.length > 64) {
          throw new RuntimeError("INVALID_COMMAND", "mcpServers 必须是服务器名数组（或 null）");
        }
        for (const name of raw) {
          if (typeof name !== "string" || !MCP_SERVER_NAME_RE.test(name)) {
            throw new RuntimeError("INVALID_COMMAND", `非法的 MCP 服务器名：${String(name)}`);
          }
        }
        overrides.mcpServers = [...new Set(raw as string[])];
      } else {
        overrides.mcpServers = null;
      }
    }
    if ("permissions" in patch) {
      const raw = patch.permissions;
      if (raw === null) {
        overrides.permissions = null;
      } else {
        const parsed = ScenarioPermissionsSchema.safeParse(raw);
        if (!parsed.success) {
          throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的权限配置");
        }
        overrides.permissions = parsed.data;
      }
    }
    this.scenarios.update(scenario.id, scenarioInputFrom(scenario, overrides));
    await this.refreshScenarioSessions?.(scenario.id);
    const now = Date.now();
    const next: EvalAdvice = { ...existing, status: "applied", appliedAt: now, updatedAt: now };
    this.store.saveAdvice(next);
    return next;
  }
}
