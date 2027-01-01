// ---------------------------------------------------------------------------
// Scenario store (ADR-010): per-scenario configuration bundles stored under
// $AGENT_HOME/scenarios/<id>/scenario.json, with an optional scenario-specific
// skills directory at $AGENT_HOME/scenarios/<id>/skills/.
// ---------------------------------------------------------------------------
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  EVAL_NAME_PATTERN,
  ScenarioInputSchema,
  ScenarioPolicyAuditRecordSchema,
  ScenarioPolicySchema,
  SCENARIO_ID_PATTERN,
  type Scenario,
  type ScenarioInput,
  type ScenarioPolicy,
  type ScenarioPolicyAuditEntry,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { buildScenarioPolicy, defaultScenarioPolicy } from "./policy.js";

function isSafeScenarioId(id: string): boolean {
  return typeof id === "string" && SCENARIO_ID_PATTERN.test(id) && !id.includes("..");
}

function isSafeScenarioResourceName(name: string): boolean {
  return typeof name === "string" && EVAL_NAME_PATTERN.test(name) && !name.includes("..");
}

function normalizeScenario(
  id: string,
  input: ScenarioInput,
  policy: ScenarioPolicy,
  createdAt: number,
  updatedAt: number,
): Scenario {
  const permissions = input.permissions
    ? {
        ...(input.permissions.allow !== undefined ? { allow: [...new Set(input.permissions.allow)] } : {}),
        ...(input.permissions.deny !== undefined ? { deny: [...new Set(input.permissions.deny)] } : {}),
      }
    : null;
  return {
    policy,
    id,
    name: input.name.trim(),
    description: (input.description ?? "").trim(),
    model: input.model ?? null,
    mcpServers: input.mcpServers === undefined || input.mcpServers === null ? null : [...new Set(input.mcpServers)],
    skills: input.skills === undefined || input.skills === null ? null : [...new Set(input.skills)],
    permissions: permissions && Object.keys(permissions).length > 0 ? permissions : null,
    systemPrompt: input.systemPrompt ?? "",
    createdAt,
    updatedAt,
  };
}

export interface ScenarioStoreOptions {
  agentHome: string;
  /** Clock hook (tests / F03 harness). Defaults to Date.now. */
  now?: () => number;
}

export class ScenarioStore {
  private readonly dir: string;
  private readonly nowFn: () => number;

  constructor(options: ScenarioStoreOptions) {
    this.dir = path.join(path.resolve(options.agentHome), "scenarios");
    this.nowFn = options.now ?? (() => Date.now());
  }

  private now(): number {
    return this.nowFn();
  }

  init(): void {
    mkdirSync(this.dir, { recursive: true });
  }

  /** Directory holding scenario-specific skills (`<name>/SKILL.md`). */
  skillDir(id: string): string {
    if (!isSafeScenarioId(id)) throw new RuntimeError("INVALID_COMMAND", `非法的场景 id：${id}`);
    return path.join(this.dir, id, "skills");
  }

  /** Directory holding scenario-specific prompt snippets (`<name>.md`, ADR-013). */
  promptsDir(id: string): string {
    if (!isSafeScenarioId(id)) throw new RuntimeError("INVALID_COMMAND", `非法的场景 id：${id}`);
    return path.join(this.dir, id, "prompts");
  }

  listPrompts(id: string): Array<{ name: string; content: string }> {
    const dir = this.promptsDir(id);
    if (!existsSync(dir)) return [];
    const out: Array<{ name: string; content: string }> = [];
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".md")).sort()) {
      try {
        const content = readFileSync(path.join(dir, name), "utf8");
        out.push({ name: name.slice(0, -3), content });
      } catch {
        // unreadable snippet — skip
      }
    }
    return out;
  }

  readPrompt(id: string, name: string): string | null {
    if (!isSafeScenarioResourceName(name)) return null;
    const file = path.join(this.promptsDir(id), `${name}.md`);
    if (!existsSync(file)) return null;
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  /** Writes a scenario prompt snippet and returns the absolute file path. */
  writePrompt(id: string, name: string, content: string): string {
    if (!isSafeScenarioResourceName(name)) throw new RuntimeError("INVALID_COMMAND", `非法的提示词名称：${name}`);
    const dir = this.promptsDir(id);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.md`);
    writeFileSync(file, content, "utf8");
    return file;
  }

  readSkill(id: string, name: string): string | null {
    if (!isSafeScenarioResourceName(name)) return null;
    const file = path.join(this.skillDir(id), name, "SKILL.md");
    if (!existsSync(file)) return null;
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  /** Writes a scenario-specific skill (`<skillDir>/<name>/SKILL.md`) and returns the absolute file path. */
  writeSkill(id: string, name: string, content: string): string {
    if (!isSafeScenarioResourceName(name)) throw new RuntimeError("INVALID_COMMAND", `非法的技能名称：${name}`);
    const dir = path.join(this.skillDir(id), name);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "SKILL.md");
    writeFileSync(file, content, "utf8");
    return file;
  }

  /** Removes a scenario prompt snippet file. Returns false when absent. */
  deletePrompt(id: string, name: string): boolean {
    if (!isSafeScenarioResourceName(name)) return false;
    const file = path.join(this.promptsDir(id), `${name}.md`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  /** Removes a scenario-specific skill directory. Returns false when absent. */
  deleteSkill(id: string, name: string): boolean {
    if (!isSafeScenarioResourceName(name)) return false;
    const dir = path.join(this.skillDir(id), name);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }

  private definitionFile(id: string): string {
    return path.join(this.dir, id, "scenario.json");
  }

  private writeScenario(scenario: Scenario): void {
    if (!isSafeScenarioId(scenario.id)) throw new RuntimeError("INVALID_COMMAND", `非法的场景 id：${scenario.id}`);
    const dir = path.join(this.dir, scenario.id);
    mkdirSync(dir, { recursive: true });
    const file = this.definitionFile(scenario.id);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    writeFileSync(tmp, `${JSON.stringify(scenario, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  }

  list(): Scenario[] {
    if (!existsSync(this.dir)) return [];
    const out: Scenario[] = [];
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isSafeScenarioId(entry.name)) continue;
      const scenario = this.get(entry.name);
      if (scenario) out.push(scenario);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  get(id: string): Scenario | null {
    if (!isSafeScenarioId(id)) return null;
    const file = this.definitionFile(id);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const { policy: rawPolicy, ...base } = parsed;
      const validated = ScenarioInputSchema.safeParse(base);
      if (!validated.success) return null;
      const now = this.now();
      const createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : now;
      const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : now;
      let policy: ScenarioPolicy;
      if (rawPolicy === undefined) {
        // Records without a policy are treated as the latest default: off.
        policy = defaultScenarioPolicy(updatedAt);
      } else {
        const parsedPolicy = ScenarioPolicySchema.safeParse(rawPolicy);
        if (!parsedPolicy.success) return null;
        policy = parsedPolicy.data;
      }
      return normalizeScenario(id, validated.data, policy, createdAt, updatedAt);
    } catch {
      return null;
    }
  }

  exists(id: string): boolean {
    return this.get(id) !== null;
  }

  create(input: ScenarioInput): Scenario {
    const parsed = ScenarioInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的场景配置");
    }
    const id = parsed.data.id;
    if (this.exists(id)) throw new RuntimeError("INVALID_COMMAND", `场景已存在：${id}`);
    const now = this.now();
    let policy: ScenarioPolicy;
    if (parsed.data.policy !== undefined) {
      try {
        policy = buildScenarioPolicy(parsed.data.policy, null, now, { created: true });
      } catch (err) {
        throw new RuntimeError("INVALID_COMMAND", err instanceof Error ? err.message : "场景策略无效");
      }
    } else {
      policy = defaultScenarioPolicy(now);
    }
    const scenario = normalizeScenario(id, parsed.data, policy, now, now);
    this.writeScenario(scenario);
    // Pre-create the scenario directory layout so the skills/prompts dirs are discoverable.
    mkdirSync(path.join(this.dir, id, "skills"), { recursive: true });
    mkdirSync(path.join(this.dir, id, "prompts"), { recursive: true });
    this.appendPolicyAudit(id, policy, now, parsed.data.policy !== undefined ? "policy_created" : "policy_defaulted");
    return scenario;
  }

  update(id: string, input: ScenarioInput): Scenario {
    if (!isSafeScenarioId(id)) throw new RuntimeError("INVALID_COMMAND", `非法的场景 id：${id}`);
    const existing = this.get(id);
    if (!existing) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    const parsed = ScenarioInputSchema.safeParse({ ...input, id });
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的场景配置");
    }
    const now = Math.max(this.now(), existing.createdAt);
    let policy = existing.policy;
    let policyChanged = false;
    if (input.policy !== undefined) {
      try {
        policy = buildScenarioPolicy(parsed.data.policy!, existing.policy, now, { created: false });
      } catch (err) {
        throw new RuntimeError("INVALID_COMMAND", err instanceof Error ? err.message : "场景策略无效");
      }
      policyChanged = true;
    }
    const scenario = normalizeScenario(id, parsed.data, policy, existing.createdAt, now);
    this.writeScenario(scenario);
    if (policyChanged) this.appendPolicyAudit(id, policy, now, "policy_updated");
    return scenario;
  }

  /** Minimal append-only policy audit stored beside scenario.json. */
  listPolicyAudit(id: string): ScenarioPolicyAuditEntry[] {
    if (!isSafeScenarioId(id)) return [];
    const file = path.join(this.dir, id, "policy-audit.json");
    if (!existsSync(file)) return [];
    try {
      const parsed = ScenarioPolicyAuditRecordSchema.safeParse(JSON.parse(readFileSync(file, "utf8")) as unknown);
      if (!parsed.success || parsed.data.scenarioId !== id) {
        throw new RuntimeError("INVALID_STATE", `场景策略审计记录损坏：${id}`);
      }
      return parsed.data.entries;
    } catch (err) {
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError("INVALID_STATE", `场景策略审计记录损坏：${id}`);
    }
  }

  private appendPolicyAudit(
    id: string,
    policy: ScenarioPolicy,
    at: number,
    action: "policy_created" | "policy_defaulted" | "policy_updated",
  ): void {
    const file = path.join(this.dir, id, "policy-audit.json");
    let entries: ScenarioPolicyAuditEntry[] = [];
    if (existsSync(file)) {
      try {
        const parsed = ScenarioPolicyAuditRecordSchema.safeParse(JSON.parse(readFileSync(file, "utf8")) as unknown);
        if (parsed.success && parsed.data.scenarioId === id) entries = parsed.data.entries;
      } catch {
        entries = [];
      }
    }
    entries.push({
      at,
      actor: "user",
      action,
      policyRevision: policy.policyRevision,
      mode: policy.mode,
      allowedSources: [...policy.allowedSources],
      maxStartsPerUtcDay: policy.maxStartsPerUtcDay,
      retentionDays: policy.retentionDays,
    });
    const record = { schemaVersion: 1 as const, scenarioId: id, entries: entries.slice(-500) };
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  }

  /** Remove the scenario directory including its scenario-specific skills. Returns false when absent. */
  delete(id: string): boolean {
    if (!isSafeScenarioId(id)) return false;
    const dir = path.join(this.dir, id);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
