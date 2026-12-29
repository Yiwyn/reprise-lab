import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { overlaySkills } from "../src/kernel/sdk.js";

let tmp: string;
let agentHome: string;
let workspace: string;
let agentDir: string;

function writeSkill(dir: string, name: string, body: string): void {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\n\n${body}\n`, "utf8");
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "skill-overlay-test-"));
  agentHome = path.join(tmp, "agent-home");
  workspace = path.join(tmp, "workspace");
  agentDir = path.join(agentHome, "agent");
  mkdirSync(workspace, { recursive: true });
  writeSkill(path.join(agentDir, "skills"), "shared-skill", "USER_VERSION");
  writeSkill(path.join(agentDir, "skills"), "user-only", "USER_ONLY");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("overlaySkills — higher-precedence skill dirs shadow user-level skills", () => {
  it("replaces a same-named user skill with the sandbox/scenario candidate and keeps other skills", () => {
    const userSkillsDir = path.join(agentDir, "skills");
    const sandboxSkillsDir = path.join(workspace, "skills");
    writeSkill(sandboxSkillsDir, "shared-skill", "CANDIDATE_VERSION");
    writeSkill(sandboxSkillsDir, "candidate-only", "NEW_CANDIDATE");

    const base = loadSkills({ cwd: workspace, agentDir, skillPaths: [userSkillsDir], includeDefaults: false }).skills;
    expect(base.map((s) => s.name).sort()).toEqual(["shared-skill", "user-only"]);
    expect(base.find((s) => s.name === "shared-skill")!.filePath.startsWith(userSkillsDir)).toBe(true);

    const merged = overlaySkills(base, [null, sandboxSkillsDir, sandboxSkillsDir], { cwd: workspace, agentDir });
    const byName = new Map(merged.map((s) => [s.name, s]));
    expect([...byName.keys()].sort()).toEqual(["candidate-only", "shared-skill", "user-only"]);
    // The candidate shadows the user-level skill: the skill entry now points at the sandbox SKILL.md.
    expect(byName.get("shared-skill")!.filePath).toBe(path.join(sandboxSkillsDir, "shared-skill", "SKILL.md"));
    expect(byName.get("shared-skill")!.baseDir).toBe(path.join(sandboxSkillsDir, "shared-skill"));
    expect(byName.get("user-only")!.filePath.startsWith(userSkillsDir)).toBe(true);
    expect(byName.get("candidate-only")!.filePath).toBe(path.join(sandboxSkillsDir, "candidate-only", "SKILL.md"));
  });

  it("applies overlay directories in order so the last directory wins", () => {
    const userSkillsDir = path.join(agentDir, "skills");
    const projectSkillsDir = path.join(workspace, "project-skills");
    const scenarioSkillsDir = path.join(workspace, "scenario-skills");
    writeSkill(projectSkillsDir, "shared-skill", "PROJECT_VERSION");
    writeSkill(scenarioSkillsDir, "shared-skill", "SCENARIO_VERSION");

    const base = loadSkills({ cwd: workspace, agentDir, skillPaths: [userSkillsDir], includeDefaults: false }).skills;
    const merged = overlaySkills(base, [projectSkillsDir, scenarioSkillsDir], { cwd: workspace, agentDir });
    expect(merged.find((s) => s.name === "shared-skill")!.filePath).toBe(
      path.join(scenarioSkillsDir, "shared-skill", "SKILL.md"),
    );
    // Reversing the order lets the project dir win.
    const reversed = overlaySkills(base, [scenarioSkillsDir, projectSkillsDir], { cwd: workspace, agentDir });
    expect(reversed.find((s) => s.name === "shared-skill")!.filePath).toBe(
      path.join(projectSkillsDir, "shared-skill", "SKILL.md"),
    );
  });
});
