// ---------------------------------------------------------------------------
// Eval store — file-based persistence under $AGENT_HOME/evals (ADR-006):
//   suites/<id>.json, runs/<runId>.json, proposals/<id>.json, sandbox/<runId>/
// Active prompt snippets live in $AGENT_HOME/agent/prompts/<name>.md;
// active project skills live in $AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EvalProposal, EvalRun, EvalSuite } from "@reprise-lab/protocol";
import { projectSkillsDirFor, workspaceIdFor } from "../skills/dirs.js";

export interface EvalStoreOptions {
  agentHome: string;
  workspace: string;
}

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
  readonly promptsDir: string;
  readonly workspace: string;
  readonly skillsDir: string;

  constructor(options: EvalStoreOptions) {
    const agentHome = path.resolve(options.agentHome);
    this.workspace = path.resolve(options.workspace);
    this.root = path.join(agentHome, "evals");
    this.suitesDir = path.join(this.root, "suites");
    this.runsDir = path.join(this.root, "runs");
    this.proposalsDir = path.join(this.root, "proposals");
    this.sandboxDir = path.join(this.root, "sandbox");
    this.promptsDir = path.join(agentHome, "agent", "prompts");
    this.skillsDir = projectSkillsDirFor(agentHome, workspaceIdFor(this.workspace));
  }

  init(): void {
    for (const dir of [this.root, this.suitesDir, this.runsDir, this.proposalsDir, this.sandboxDir, this.promptsDir]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private readCollection<T extends { id: string }>(dir: string): T[] {
    if (!existsSync(dir)) return [];
    const out: T[] = [];
    for (const name of readdirSync(dir)) {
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
