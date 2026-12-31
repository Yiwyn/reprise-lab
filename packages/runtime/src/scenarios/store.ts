// ---------------------------------------------------------------------------
// Scenario store (ADR-010): per-scenario configuration bundles stored under
// $AGENT_HOME/scenarios/<id>/scenario.json, with an optional scenario-specific
// skills directory at $AGENT_HOME/scenarios/<id>/skills/.
// ---------------------------------------------------------------------------
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EVAL_NAME_PATTERN, ScenarioInputSchema, SCENARIO_ID_PATTERN, type Scenario, type ScenarioInput } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";

function isSafeScenarioId(id: string): boolean {
  return typeof id === "string" && SCENARIO_ID_PATTERN.test(id) && !id.includes("..");
}

function isSafeScenarioResourceName(name: string): boolean {
  return typeof name === "string" && EVAL_NAME_PATTERN.test(name) && !name.includes("..");
}

function normalizeScenario(id: string, input: ScenarioInput, createdAt: number, updatedAt: number): Scenario {
  const permissions = input.permissions
    ? {
        ...(input.permissions.allow !== undefined ? { allow: [...new Set(input.permissions.allow)] } : {}),
        ...(input.permissions.deny !== undefined ? { deny: [...new Set(input.permissions.deny)] } : {}),
      }
    : null;
  return {
    id,
    name: input.name.trim(),
    discoveryEnabled: input.discoveryEnabled ?? false,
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
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      const validated = ScenarioInputSchema.safeParse(parsed);
      if (!validated.success) return null;
      const raw = parsed as { createdAt?: unknown; updatedAt?: unknown };
      const now = this.now();
      return normalizeScenario(
        id,
        validated.data,
        typeof raw.createdAt === "number" ? raw.createdAt : now,
        typeof raw.updatedAt === "number" ? raw.updatedAt : now,
      );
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
    const scenario = normalizeScenario(id, parsed.data, now, now);
    this.writeScenario(scenario);
    // Pre-create the scenario directory layout so the skills/prompts dirs are discoverable.
    mkdirSync(path.join(this.dir, id, "skills"), { recursive: true });
    mkdirSync(path.join(this.dir, id, "prompts"), { recursive: true });
    return scenario;
  }

  update(id: string, input: ScenarioInput): Scenario {
    if (!isSafeScenarioId(id)) throw new RuntimeError("INVALID_COMMAND", `非法的场景 id：${id}`);
    const existing = this.get(id);
    if (!existing) throw new RuntimeError("NOT_FOUND", `场景不存在：${id}`);
    const parsed = ScenarioInputSchema.safeParse({ ...input, id, discoveryEnabled: input.discoveryEnabled ?? existing.discoveryEnabled });
    if (!parsed.success) {
      throw new RuntimeError("INVALID_COMMAND", parsed.error.issues[0]?.message ?? "无效的场景配置");
    }
    const now = Math.max(this.now(), existing.createdAt);
    const scenario = normalizeScenario(id, parsed.data, existing.createdAt, now);
    this.writeScenario(scenario);
    return scenario;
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
