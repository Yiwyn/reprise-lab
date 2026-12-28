// Skill directory layout:
//   user-level    $AGENT_HOME/agent/skills/<name>/SKILL.md        (shared across projects)
//   project-level $AGENT_HOME/workspaces/<workspaceId>/skills/<name>/SKILL.md
//   scenario      $AGENT_HOME/scenarios/<id>/skills/<name>/SKILL.md
import crypto from "node:crypto";
import path from "node:path";

/** Stable workspace identifier derived from the absolute workspace path (shared with memory storage). */
export function workspaceIdFor(workspace: string): string {
  return `w_${crypto.createHash("sha256").update(path.resolve(workspace)).digest("hex").slice(0, 8)}`;
}

/** Canonical project-level skills directory under $AGENT_HOME. */
export function projectSkillsDirFor(agentHome: string, workspaceId: string): string {
  return path.join(path.resolve(agentHome), "workspaces", workspaceId, "skills");
}
