// ---------------------------------------------------------------------------
// Eval store — file-based persistence under $AGENT_HOME/evals (ADR-006):
//   suites/<id>.json, runs/<runId>.json, proposals/<id>.json, sandbox/<runId>/
// Active prompt snippets live in $AGENT_HOME/agent/prompts/<name>.md;
// active project skills live in $AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EvalAdvice, EvalCycle, EvalDiagnosis, EvalJob, EvalProposal, EvalRun, EvalSuite, EvolutionRun, McpFixtureSet } from "@reprise-lab/protocol";
import { projectSkillsDirFor, workspaceIdFor } from "../skills/dirs.js";

export interface EvalStoreOptions {
  agentHome: string;
  workspace: string;
  /** Max run records kept under evals/runs (oldest are pruned together with their artifacts). Default 200. */
  maxRuns?: number;
}

export const DEFAULT_MAX_EVAL_RUNS = 200;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function isSafeEvalId(id: string): boolean {
  return typeof id === "string" && SAFE_ID_RE.test(id) && !id.includes("..");
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function readJsonFile<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

export class EvalStore {
  readonly root: string;
  readonly suitesDir: string;
  readonly runsDir: string;
  readonly proposalsDir: string;
  readonly sandboxDir: string;
  readonly fixturesDir: string;
  readonly adviceDir: string;
  readonly jobsDir: string;
  readonly analysesDir: string;
  readonly evolutionsDir: string;
  readonly cyclesDir: string;
  readonly artifactsDir: string;
  readonly snapshotsDir: string;
  readonly promptsDir: string;
  readonly workspace: string;
  readonly skillsDir: string;
  readonly maxRuns: number;

  constructor(options: EvalStoreOptions) {
    const agentHome = path.resolve(options.agentHome);
    this.workspace = path.resolve(options.workspace);
    this.root = path.join(agentHome, "evals");
    this.suitesDir = path.join(this.root, "suites");
    this.runsDir = path.join(this.root, "runs");
    this.proposalsDir = path.join(this.root, "proposals");
    this.sandboxDir = path.join(this.root, "sandbox");
    this.fixturesDir = path.join(this.root, "fixtures");
    this.adviceDir = path.join(this.root, "advice");
    this.jobsDir = path.join(this.root, "jobs");
    this.analysesDir = path.join(this.root, "analyses");
    this.evolutionsDir = path.join(this.root, "evolutions");
    this.cyclesDir = path.join(this.root, "cycles");
    this.artifactsDir = path.join(this.root, "artifacts");
    this.snapshotsDir = path.join(this.root, "snapshots");
    this.promptsDir = path.join(agentHome, "agent", "prompts");
    this.skillsDir = projectSkillsDirFor(agentHome, workspaceIdFor(this.workspace));
    this.maxRuns =
      typeof options.maxRuns === "number" && Number.isFinite(options.maxRuns) && options.maxRuns >= 1
        ? Math.floor(options.maxRuns)
        : DEFAULT_MAX_EVAL_RUNS;
  }

  init(): void {
    for (const dir of [
      this.root,
      this.suitesDir,
      this.runsDir,
      this.proposalsDir,
      this.sandboxDir,
      this.fixturesDir,
      this.adviceDir,
      this.jobsDir,
      this.analysesDir,
      this.evolutionsDir,
      this.cyclesDir,
      this.artifactsDir,
      this.snapshotsDir,
      this.promptsDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private readCollection<T extends { id: string }>(dir: string): T[] {
    if (!existsSync(dir)) return [];
    const out: T[] = [];
    // Sorted traversal keeps read order deterministic when records share timestamps.
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue;
      const value = readJsonFile<T>(path.join(dir, name));
      if (value && typeof value.id === "string") out.push(value);
    }
    return out;
  }

  listSuites(): EvalSuite[] {
    return this.readCollection<EvalSuite>(this.suitesDir).sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  }

  getSuite(id: string): EvalSuite | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalSuite>(path.join(this.suitesDir, `${id}.json`));
  }

  saveSuite(suite: EvalSuite): void {
    atomicWriteJson(path.join(this.suitesDir, `${suite.id}.json`), suite);
  }

  deleteSuite(id: string): boolean {
    if (!isSafeEvalId(id)) return false;
    const file = path.join(this.suitesDir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  listRuns(): EvalRun[] {
    return this.readCollection<EvalRun>(this.runsDir).sort((a, b) => b.startedAt - a.startedAt);
  }

  getRun(id: string): EvalRun | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalRun>(path.join(this.runsDir, `${id}.json`));
  }

  saveRun(run: EvalRun): void {
    atomicWriteJson(path.join(this.runsDir, `${run.id}.json`), run);
    this.pruneRuns();
  }

  /** Strictly parse a persisted collection; a corrupt record must not be mistaken for "no reference". */
  private readCollectionStrict<T extends { id: string }>(dir: string): T[] {
    if (!existsSync(dir)) return [];
    const out: T[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch (err) {
        throw new Error(`无法解析评测记录 ${name}：${err instanceof Error ? err.message : String(err)}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as { id?: unknown }).id !== "string") {
        throw new Error(`评测记录格式无效：${name}`);
      }
      out.push(parsed as T);
    }
    return out;
  }

  /** Run ids still referenced by persisted cycles, proposals or evolutions (never pruned). */
  referencedRunIds(): Set<string> {
    const ids = new Set<string>();
    const add = (value: unknown) => {
      if (typeof value === "string" && value.length > 0) ids.add(value);
    };
    for (const cycle of this.readCollectionStrict<EvalCycle>(this.cyclesDir)) {
      add(cycle.baselineRunId);
      add(cycle.postPromotionRunId);
      const working = (cycle as EvalCycle & { workingBaselineRunIds?: Record<string, unknown> }).workingBaselineRunIds;
      if (working && typeof working === "object") {
        for (const id of Object.values(working)) add(id);
      }
    }
    for (const proposal of this.readCollectionStrict<EvalProposal>(this.proposalsDir)) {
      add(proposal.baselineRunId);
      add(proposal.evalRunId);
    }
    for (const evolution of this.readCollectionStrict<EvolutionRun>(this.evolutionsDir)) {
      add(evolution.baselineRunId);
      for (const candidate of evolution.candidates ?? []) add(candidate.runId);
    }
    // Automation attempts/receipts/events (including unfinished attempts) reference runs,
    // approvals and fixtures that must stay traceable for resume/recovery/reporting.
    const automationDir = path.join(this.root, "automation");
    if (existsSync(automationDir)) {
      const readAutomationDocs = (dir: string, label: string): Array<Record<string, unknown>> => {
        if (!existsSync(dir)) return [];
        const docs: Array<Record<string, unknown>> = [];
        for (const name of readdirSync(dir).sort()) {
          if (!name.endsWith(".json")) continue;
          const file = path.join(dir, name);
          let parsed: unknown;
          try {
            parsed = JSON.parse(readFileSync(file, "utf8"));
          } catch (err) {
            throw new Error(`无法解析自动化记录 ${label}/${name}：${err instanceof Error ? err.message : String(err)}`);
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`自动化记录格式无效：${label}/${name}`);
          }
          if ((parsed as { schemaVersion?: unknown }).schemaVersion !== 1) {
            throw new Error(`自动化记录版本未知：${label}/${name}`);
          }
          docs.push(parsed as Record<string, unknown>);
        }
        return docs;
      };
      for (const attempt of readAutomationDocs(path.join(automationDir, "attempts"), "attempts")) {
        add(attempt.baselineRunId);
        add(attempt.fullRunId);
      }
      for (const doc of readAutomationDocs(path.join(automationDir, "receipts"), "receipts")) {
        if (!Array.isArray(doc.receipts)) throw new Error("自动化收据记录字段无效");
        for (const receipt of doc.receipts) {
          const ref = (receipt as { resultRef?: { kind?: unknown; id?: unknown } } | null)?.resultRef;
          if (ref && typeof ref.id === "string") add(ref.id);
        }
      }
      for (const doc of readAutomationDocs(path.join(automationDir, "events"), "events")) {
        if (!Array.isArray(doc.events)) throw new Error("自动化控制事件记录字段无效");
        for (const event of doc.events) {
          const refs = (event as { refs?: unknown } | null)?.refs;
          if (!Array.isArray(refs)) continue;
          for (const ref of refs) {
            const id = (ref as { id?: unknown } | null)?.id;
            if (typeof id === "string") add(id);
          }
        }
      }
    }
    return ids;
  }

  /**
   * Remove the oldest run records (and their trajectory artifacts) beyond `maxRuns`.
   * Runs referenced by persisted workflow records or still executing are kept.
   * Returns removed ids.
   */
  pruneRuns(maxRuns: number = this.maxRuns): string[] {
    const limit = Math.max(1, Math.floor(maxRuns));
    const runs = this.listRuns();
    if (runs.length <= limit) return [];
    let protectedIds: Set<string>;
    try {
      protectedIds = this.referencedRunIds();
    } catch (err) {
      console.warn(`[evals] 跳过运行记录裁剪：${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    const removed: string[] = [];
    for (const run of runs.slice(limit)) {
      if (!isSafeEvalId(run.id)) continue;
      if (protectedIds.has(run.id) || run.status === "running") continue;
      rmSync(path.join(this.runsDir, `${run.id}.json`), { force: true });
      this.removeArtifacts(run.id);
      removed.push(run.id);
    }
    return removed;
  }

  deleteRun(id: string): boolean {
    if (!isSafeEvalId(id)) return false;
    const file = path.join(this.runsDir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    this.removeArtifacts(id);
    return true;
  }

  /** Write a full trajectory artifact and return its path relative to the evals root. */
  writeArtifact(runId: string, taskIndex: number, value: unknown): string {
    if (!isSafeEvalId(runId)) throw new Error(`非法的评测运行 id：${runId}`);
    const rel = `artifacts/${runId}/task-${taskIndex}.json`;
    atomicWriteJson(path.join(this.artifactsDir, runId, `task-${taskIndex}.json`), value);
    return rel;
  }

  readArtifact(ref: string): unknown | null {
    if (typeof ref !== "string") return null;
    const match = /^artifacts\/([A-Za-z0-9._-]+)\/task-(\d+)\.json$/.exec(ref);
    if (!match || !isSafeEvalId(match[1]!)) return null;
    return readJsonFile<unknown>(path.join(this.artifactsDir, match[1]!, `task-${match[2]}.json`));
  }

  removeArtifacts(runId: string): void {
    if (!isSafeEvalId(runId)) return;
    rmSync(path.join(this.artifactsDir, runId), { recursive: true, force: true });
  }

  // -------------------------------------------------------------------------
  // MCP replay fixture sets
  // -------------------------------------------------------------------------

  listFixtureSets(): McpFixtureSet[] {
    return this.readCollection<McpFixtureSet>(this.fixturesDir).sort((a, b) => b.createdAt - a.createdAt);
  }

  getFixtureSet(id: string): McpFixtureSet | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<McpFixtureSet>(path.join(this.fixturesDir, `${id}.json`));
  }

  saveFixtureSet(set: McpFixtureSet): void {
    atomicWriteJson(path.join(this.fixturesDir, `${set.id}.json`), set);
  }

  // -------------------------------------------------------------------------
  // Eval advice (MCP recommendations; never auto-applied for connection/credentials)
  // -------------------------------------------------------------------------

  listAdvice(): EvalAdvice[] {
    return this.readCollection<EvalAdvice>(this.adviceDir).sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  }

  getAdvice(id: string): EvalAdvice | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalAdvice>(path.join(this.adviceDir, `${id}.json`));
  }

  saveAdvice(advice: EvalAdvice): void {
    atomicWriteJson(path.join(this.adviceDir, `${advice.id}.json`), advice);
  }

  // -------------------------------------------------------------------------
  // Chain analysis diagnoses (Phase 2)
  // -------------------------------------------------------------------------

  listDiagnoses(): EvalDiagnosis[] {
    return this.readCollection<EvalDiagnosis>(this.analysesDir).sort((a, b) => b.createdAt - a.createdAt);
  }

  getDiagnosis(id: string): EvalDiagnosis | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalDiagnosis>(path.join(this.analysesDir, `${id}.json`));
  }

  saveDiagnosis(diagnosis: EvalDiagnosis): void {
    atomicWriteJson(path.join(this.analysesDir, `${diagnosis.id}.json`), diagnosis);
  }

  deleteDiagnosis(id: string): boolean {
    if (!isSafeEvalId(id)) return false;
    const file = path.join(this.analysesDir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  // -------------------------------------------------------------------------
  // GEPA evolution runs (Phase 3)
  // -------------------------------------------------------------------------

  listEvolutions(): EvolutionRun[] {
    return this.readCollection<EvolutionRun>(this.evolutionsDir).sort((a, b) => b.startedAt - a.startedAt);
  }

  getEvolution(id: string): EvolutionRun | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvolutionRun>(path.join(this.evolutionsDir, `${id}.json`));
  }

  saveEvolution(evolution: EvolutionRun): void {
    atomicWriteJson(path.join(this.evolutionsDir, `${evolution.id}.json`), evolution);
  }

  // -------------------------------------------------------------------------
  // Eval cycles (explicit improvement-loop workflow objects)
  // -------------------------------------------------------------------------

  listCycles(): EvalCycle[] {
    return this.readCollection<EvalCycle>(this.cyclesDir).sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  }

  getCycle(id: string): EvalCycle | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalCycle>(path.join(this.cyclesDir, `${id}.json`));
  }

  saveCycle(cycle: EvalCycle): void {
    atomicWriteJson(path.join(this.cyclesDir, `${cycle.id}.json`), cycle);
  }

  deleteCycle(id: string): boolean {
    if (!isSafeEvalId(id)) return false;
    const file = path.join(this.cyclesDir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  // -------------------------------------------------------------------------
  // Async jobs (platform-internal progress tracking)
  // -------------------------------------------------------------------------

  listJobs(): EvalJob[] {
    return this.readCollection<EvalJob>(this.jobsDir).sort((a, b) => b.createdAt - a.createdAt);
  }

  getJob(id: string): EvalJob | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalJob>(path.join(this.jobsDir, `${id}.json`));
  }

  saveJob(job: EvalJob): void {
    atomicWriteJson(path.join(this.jobsDir, `${job.id}.json`), job);
  }

  listProposals(): EvalProposal[] {
    return this.readCollection<EvalProposal>(this.proposalsDir).sort((a, b) => b.createdAt - a.createdAt);
  }

  getProposal(id: string): EvalProposal | null {
    if (!isSafeEvalId(id)) return null;
    return readJsonFile<EvalProposal>(path.join(this.proposalsDir, `${id}.json`));
  }

  saveProposal(proposal: EvalProposal): void {
    atomicWriteJson(path.join(this.proposalsDir, `${proposal.id}.json`), proposal);
  }

  readActivePrompt(name: string): string | null {
    if (!isSafeEvalId(name)) return null;
    const file = path.join(this.promptsDir, `${name}.md`);
    if (!existsSync(file)) return null;
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  listActivePrompts(): Array<{ name: string; content: string }> {
    if (!existsSync(this.promptsDir)) return [];
    const out: Array<{ name: string; content: string }> = [];
    for (const file of readdirSync(this.promptsDir).filter((n) => n.endsWith(".md")).sort()) {
      const name = file.slice(0, -3);
      if (!isSafeEvalId(name)) continue;
      try {
        out.push({ name, content: readFileSync(path.join(this.promptsDir, file), "utf8") });
      } catch {
        // skip unreadable snippet
      }
    }
    return out;
  }

  activePromptPath(name: string): string {
    return path.join(this.promptsDir, `${name}.md`);
  }

  writeActivePrompt(name: string, content: string): string {
    const file = this.activePromptPath(name);
    mkdirSync(this.promptsDir, { recursive: true });
    writeFileSync(file, content, "utf8");
    return file;
  }

  skillPath(name: string): string {
    return path.join(this.skillsDir, name, "SKILL.md");
  }

  readSkill(name: string): string | null {
    if (!isSafeEvalId(name)) return null;
    const file = this.skillPath(name);
    if (!existsSync(file)) return null;
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  writeSkill(name: string, content: string): string {
    const file = this.skillPath(name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    return file;
  }
}
