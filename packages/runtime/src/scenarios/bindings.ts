// ---------------------------------------------------------------------------
// M8 scenario-generation bindings (docs/m8/02-experience.md E01, P03).
//
// Every scenario that M8 manages gets a non-reusable generation id bound to the
// scenario's creation identity. Renaming or ordinary config saves keep the same
// generation; deleting a scenario retires its binding BEFORE its resources are
// released, so a same-id re-creation always gets a fresh generation and never
// inherits memories or experience cards of the previous one.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, fsyncSync, openSync, closeSync } from "node:fs";
import path from "node:path";

export interface ScenarioBindingRecord {
  scenarioId: string;
  generation: string;
  scenarioCreatedAt: number;
  status: "active" | "retired";
  boundAt: number;
  retiredAt: number | null;
  /** Previous generations retired for this scenario id (never reused). */
  retiredGenerations: string[];
}

interface BindingsFile {
  schemaVersion: 1;
  workspaceId: string;
  bindings: Record<string, ScenarioBindingRecord>;
}

export interface ScenarioBindingStoreOptions {
  agentHome: string;
  workspaceId: string;
  now?: () => number;
  idFactory?: () => string;
}

const GENERATION_PATTERN = /^gen_[a-z0-9]{6,40}$/;

export function isScenarioGeneration(value: unknown): value is string {
  return typeof value === "string" && GENERATION_PATTERN.test(value);
}

export class ScenarioBindingStore {
  readonly file: string;
  readonly workspaceId: string;
  private readonly nowFn: () => number;
  private readonly idFactory: () => string;
  private data: BindingsFile | null = null;

  constructor(options: ScenarioBindingStoreOptions) {
    this.workspaceId = options.workspaceId;
    const root = path.join(path.resolve(options.agentHome), "m8", options.workspaceId);
    this.file = path.join(root, "scenario-bindings.json");
    this.nowFn = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => `gen_${crypto.randomBytes(6).toString("hex")}`);
  }

  private load(): BindingsFile {
    if (this.data) return this.data;
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as BindingsFile;
        if (parsed && parsed.schemaVersion === 1 && parsed.bindings && typeof parsed.bindings === "object") {
          this.data = { schemaVersion: 1, workspaceId: this.workspaceId, bindings: parsed.bindings };
          return this.data;
        }
      } catch {
        // Corrupt binding file: fail closed (no bindings) instead of guessing generations.
      }
    }
    this.data = { schemaVersion: 1, workspaceId: this.workspaceId, bindings: {} };
    return this.data;
  }

  private persist(): void {
    const data = this.load();
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }

  /**
   * Reconcile persisted bindings with the scenarios that actually exist.
   * - active binding whose scenario vanished (or was re-created: different createdAt) → retired.
   * - Bindings cannot be proven continuous → retired; callers must re-bind (ensure) to get a new generation.
   */
  reconcile(scenarios: Array<{ id: string; createdAt: number }>): void {
    const data = this.load();
    const byId = new Map(scenarios.map((s) => [s.id, s]));
    let changed = false;
    for (const binding of Object.values(data.bindings)) {
      if (binding.status !== "active") continue;
      const scenario = byId.get(binding.scenarioId);
      if (!scenario || scenario.createdAt !== binding.scenarioCreatedAt) {
        binding.status = "retired";
        binding.retiredAt = this.nowFn();
        if (!binding.retiredGenerations.includes(binding.generation)) {
          binding.retiredGenerations.push(binding.generation);
        }
        if (!scenario) {
          // Keep a content-free tombstone so a same-id re-creation can never reuse the generation.
          binding.retiredGenerations.push(...[]);
        }
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * Return the active generation for this scenario creation, allocating a new
   * non-reusable generation when none is active or the scenario creation identity changed.
   */
  ensure(scenarioId: string, scenarioCreatedAt: number): ScenarioBindingRecord {
    const data = this.load();
    const existing = data.bindings[scenarioId];
    if (
      existing &&
      existing.status === "active" &&
      existing.scenarioCreatedAt === scenarioCreatedAt &&
      isScenarioGeneration(existing.generation)
    ) {
      return existing;
    }
    let generation = this.idFactory();
    let guard = 0;
    while (existing && (existing.retiredGenerations.includes(generation) || existing.generation === generation)) {
      generation = this.idFactory();
      if (++guard > 10) throw new Error("无法分配唯一的场景代次");
    }
    const now = this.nowFn();
    const record: ScenarioBindingRecord = {
      scenarioId,
      generation,
      scenarioCreatedAt,
      status: "active",
      boundAt: now,
      retiredAt: null,
      retiredGenerations: existing ? [...existing.retiredGenerations] : [],
    };
    data.bindings[scenarioId] = record;
    this.persist();
    return record;
  }

  /** Active generation of a scenario, or null when the scenario is not bound / was retired. */
  current(scenarioId: string): string | null {
    const binding = this.load().bindings[scenarioId];
    if (!binding || binding.status !== "active") return null;
    return binding.generation;
  }

  /** Retire the active binding BEFORE the scenario's resources are released. */
  retire(scenarioId: string): void {
    const data = this.load();
    const binding = data.bindings[scenarioId];
    if (!binding || binding.status !== "active") return;
    binding.status = "retired";
    binding.retiredAt = this.nowFn();
    if (!binding.retiredGenerations.includes(binding.generation)) binding.retiredGenerations.push(binding.generation);
    this.persist();
  }

  get(scenarioId: string): ScenarioBindingRecord | null {
    return this.load().bindings[scenarioId] ?? null;
  }

  list(): ScenarioBindingRecord[] {
    return Object.values(this.load().bindings);
  }
}
