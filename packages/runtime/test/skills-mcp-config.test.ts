import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntime, projectSkillsDirFor, workspaceIdFor, type AgentService } from "../src/index.js";
import { parseSkillMarkdown, planSkillUploads, buildSkillMarkdown } from "../src/skills/manage.js";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function skillMd(name: string, description: string, body = "# Body"): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

describe("skills and MCP page-side management (ADR-018)", () => {
  let tmp: string;
  let runtime: AgentService | null = null;
  let workspace: string;
  let home: string;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "skills-mcp-config-test-"));
    workspace = path.join(tmp, "workspace");
    home = path.join(tmp, "home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(path.join(home, "agent"), { recursive: true });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  const open = async () => {
    runtime = await createRuntime({ workspace, agentHome: home });
    return runtime;
  };
  const projectSkillsDir = () => projectSkillsDirFor(home, workspaceIdFor(workspace));
  const projectMcpPath = () => path.join(home, "workspaces", workspaceIdFor(workspace), "mcp.json");

  describe("skill helpers", () => {
    it("validates frontmatter and builds SKILL.md", () => {
      expect(parseSkillMarkdown(skillMd("demo-skill", "A demo"))).toEqual({ name: "demo-skill", description: "A demo" });
      expect(() => parseSkillMarkdown("no frontmatter")).toThrow(/description/);
      expect(() => parseSkillMarkdown("---\nname: Bad_Name\ndescription: x\n---\n")).toThrow(/不合法/);
      expect(() => parseSkillMarkdown("---\nname: ok\ndescription: \"\"\n---\n")).toThrow(/description/);
      const md = buildSkillMarkdown("my-skill", "Say: hi \"there\"", "# Title\n\nBody");
      expect(parseSkillMarkdown(md)).toEqual({ name: "my-skill", description: 'Say: hi "there"' });
      expect(md.endsWith("# Title\n\nBody\n")).toBe(true);
    });

    it("plans uploads from folders, multi-skill folders and loose SKILL.md", () => {
      const single = planSkillUploads([
        { path: "my-skill/SKILL.md", data: Buffer.from("---\ndescription: d\n---\n") },
        { path: "my-skill/scripts/run.sh", data: Buffer.from("echo hi") },
        { path: "my-skill/.DS_Store", data: Buffer.from("x") },
      ]);
      expect(single).toHaveLength(1);
      expect(single[0]!.name).toBe("my-skill");
      expect(single[0]!.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "scripts/run.sh"]);

      const multi = planSkillUploads([
        { path: "skills/alpha/SKILL.md", data: Buffer.from(skillMd("alpha", "a")) },
        { path: "skills/alpha/ref.md", data: Buffer.from("ref") },
        { path: "skills/beta/SKILL.md", data: Buffer.from(skillMd("beta-skill", "b")) },
        { path: "skills/README.md", data: Buffer.from("ignored") },
      ]);
      expect(multi.map((g) => g.name)).toEqual(["alpha", "beta-skill"]);
      expect(multi.find((g) => g.name === "beta-skill")!.files.map((f) => f.path)).toEqual(["SKILL.md"]);

      const loose = planSkillUploads([
        { path: "SKILL.md", data: Buffer.from(skillMd("root-skill", "r")) },
        { path: "extra/note.md", data: Buffer.from("note") },
      ]);
      expect(loose).toHaveLength(1);
      expect(loose[0]!.name).toBe("root-skill");
      expect(loose[0]!.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "extra/note.md"]);

      expect(() => planSkillUploads([{ path: "readme.txt", data: Buffer.from("x") }])).toThrow(/未找到 SKILL.md/);
      expect(() => planSkillUploads([{ path: "../evil/SKILL.md", data: Buffer.from("x") }])).toThrow(/不合法/);
    });
  });

  describe("skills API", () => {
    it("creates, edits, disables, deletes and reloads skills in project/global scopes", async () => {
      const rt = await open();
      expect(await rt.getSkills()).toEqual([]);

      const created = await rt.createSkill({ name: "my-skill", description: "Demo skill", content: "# Instructions\nDo it.", scope: "project" });
      expect(created.name).toBe("my-skill");
      expect(created.source).toBe("project");
      expect(created.enabled).toBe(true);
      expect(created.description).toBe("Demo skill");
      const projectFile = path.join(projectSkillsDir(), "my-skill", "SKILL.md");
      expect(created.filePath).toBe(projectFile);
      const raw = readFileSync(projectFile, "utf8");
      expect(raw).toContain('name: "my-skill"');
      expect(raw).toContain("# Instructions\nDo it.");

      const globalSkill = await rt.createSkill({ name: "global-skill", description: "Global", scope: "global" });
      expect(globalSkill.source).toBe("global");
      expect(existsSync(path.join(home, "agent", "skills", "global-skill", "SKILL.md"))).toBe(true);

      // Names are unique across scopes and validated.
      await expect(rt.createSkill({ name: "my-skill", description: "x", scope: "global" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(rt.createSkill({ name: "Bad Name", description: "x", scope: "project" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(rt.createSkill({ name: "ok-name", description: "  ", scope: "project" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });

      // Edit content: frontmatter name must stay stable; description is required.
      const edited = await rt.updateSkillContent("my-skill", skillMd("my-skill", "Updated desc", "# New body"));
      expect(edited.description).toBe("Updated desc");
      expect(edited.content).toContain("# New body");
      expect((await rt.getSkill("my-skill")).description).toBe("Updated desc");
      await expect(rt.updateSkillContent("my-skill", skillMd("other-name", "d"))).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(rt.updateSkillContent("my-skill", "---\nname: my-skill\n---\n")).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(rt.updateSkillContent("nope", skillMd("nope", "d"))).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Disabling persists in config.json; deleting cleans the disabled entry and removes the directory.
      await rt.setSkillEnabled("my-skill", false);
      expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")).disabledSkills).toContain("my-skill");
      await rt.deleteSkill("my-skill");
      expect(existsSync(path.join(projectSkillsDir(), "my-skill"))).toBe(false);
      expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")).disabledSkills).not.toContain("my-skill");
      expect((await rt.getSkills()).map((s) => s.name)).toEqual(["global-skill"]);
      await expect(rt.deleteSkill("my-skill")).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("resolves same-named project and global skills to the project copy", async () => {
      const rt = await open();
      mkdirSync(path.join(projectSkillsDir(), "shared"), { recursive: true });
      writeFileSync(path.join(projectSkillsDir(), "shared", "SKILL.md"), skillMd("shared", "Project copy"), "utf8");
      mkdirSync(path.join(home, "agent", "skills", "shared"), { recursive: true });
      writeFileSync(path.join(home, "agent", "skills", "shared", "SKILL.md"), skillMd("shared", "User copy"), "utf8");
      const listed = await rt.getSkills();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ name: "shared", source: "project" });
      expect((await rt.getSkill("shared")).content).toContain("Project copy");
      await rt.updateSkillContent("shared", skillMd("shared", "Edited project copy"));
      expect(readFileSync(path.join(projectSkillsDir(), "shared", "SKILL.md"), "utf8")).toContain("Edited project copy");
      expect(readFileSync(path.join(home, "agent", "skills", "shared", "SKILL.md"), "utf8")).toContain("User copy");
      await rt.deleteSkill("shared");
      expect(existsSync(path.join(projectSkillsDir(), "shared"))).toBe(false);
      const remaining = await rt.getSkills();
      expect(remaining).toEqual([expect.objectContaining({ name: "shared", source: "global" })]);
    });

    it("lists scenario skills separately with scenario metadata and reads their detail via scenarioId", async () => {
      const rt = await open();
      await rt.createSkill({ name: "shared-skill", description: "Global version", content: "# Global body", scope: "global" });
      await rt.createScenario({ id: "scn-a", name: "场景 A", skills: ["shared-skill", "scn-only"] });
      const scenarioSkillsDir = path.join(home, "scenarios", "scn-a", "skills");
      mkdirSync(path.join(scenarioSkillsDir, "shared-skill"), { recursive: true });
      writeFileSync(path.join(scenarioSkillsDir, "shared-skill", "SKILL.md"), skillMd("shared-skill", "Scenario override", "# Scenario body"));
      mkdirSync(path.join(scenarioSkillsDir, "scn-only"), { recursive: true });
      writeFileSync(path.join(scenarioSkillsDir, "scn-only", "SKILL.md"), skillMd("scn-only", "Scenario only"));

      const list = await rt.getSkills();
      expect(list.find((s) => s.name === "shared-skill" && s.source === "global")).toMatchObject({ description: "Global version" });
      expect(list.find((s) => s.name === "shared-skill" && s.source === "scenario")).toMatchObject({
        source: "scenario",
        scenarioId: "scn-a",
        scenarioName: "场景 A",
        description: "Scenario override",
        filePath: path.join(scenarioSkillsDir, "shared-skill", "SKILL.md"),
      });
      expect(list.find((s) => s.name === "scn-only")).toMatchObject({ source: "scenario", scenarioId: "scn-a" });

      expect(await rt.getSkill("shared-skill")).toMatchObject({ source: "global", content: expect.stringContaining("# Global body") });
      expect(await rt.getSkill("shared-skill", "scn-a")).toMatchObject({
        source: "scenario",
        scenarioId: "scn-a",
        scenarioName: "场景 A",
        description: "Scenario override",
        content: expect.stringContaining("# Scenario body"),
      });
      await expect(rt.getSkill("nope", "scn-a")).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(rt.getSkill("shared-skill", "missing-scenario")).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("stores project skills under $AGENT_HOME/workspaces/<workspaceId>/skills and ignores workspace .pi/skills", async () => {
      mkdirSync(path.join(workspace, ".pi", "skills", "legacy-skill"), { recursive: true });
      writeFileSync(path.join(workspace, ".pi", "skills", "legacy-skill", "SKILL.md"), skillMd("legacy-skill", "Legacy"));
      const rt = await open();
      expect(await rt.getSkills()).toEqual([]);
      const created = await rt.createSkill({ name: "project-skill", description: "Project", scope: "project" });
      expect(created.source).toBe("project");
      expect(created.filePath).toBe(path.join(projectSkillsDir(), "project-skill", "SKILL.md"));
      expect(existsSync(created.filePath)).toBe(true);
      expect(existsSync(path.join(workspace, ".pi", "skills", "legacy-skill", "SKILL.md"))).toBe(true);
    });

    it("uploads skill folders, supports overwrite, multi-skill drops and rejects unsafe input", async () => {
      const rt = await open();
      const upload = await rt.uploadSkills({
        scope: "project",
        files: [
          { path: "uploaded/SKILL.md", contentBase64: b64(skillMd("uploaded", "From drop", "# Uploaded body")) },
          { path: "uploaded/scripts/run.sh", contentBase64: b64("#!/bin/sh\necho hi\n") },
          { path: "uploaded/__MACOSX/._SKILL.md", contentBase64: b64("junk") },
        ],
      });
      expect(upload.skills.map((s) => s.name)).toEqual(["uploaded"]);
      expect(upload.overwritten).toEqual([]);
      expect(upload.skills[0]!.source).toBe("project");
      expect(readFileSync(path.join(projectSkillsDir(), "uploaded", "scripts", "run.sh"), "utf8")).toContain("echo hi");
      expect(existsSync(path.join(projectSkillsDir(), "uploaded", "__MACOSX"))).toBe(false);

      // Existing skill requires overwrite: true; overwrite replaces stale files.
      await expect(
        rt.uploadSkills({ scope: "project", files: [{ path: "uploaded/SKILL.md", contentBase64: b64(skillMd("uploaded", "v2")) }] }),
      ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      const replaced = await rt.uploadSkills({
        scope: "project",
        overwrite: true,
        files: [{ path: "uploaded/SKILL.md", contentBase64: b64(skillMd("uploaded", "v2")) }],
      });
      expect(replaced.overwritten).toEqual(["uploaded"]);
      expect(replaced.skills[0]!.description).toBe("v2");
      expect(existsSync(path.join(projectSkillsDir(), "uploaded", "scripts"))).toBe(false);

      // A parent folder with several skill folders uploads each skill; loose SKILL.md uses frontmatter name.
      const multi = await rt.uploadSkills({
        scope: "global",
        files: [
          { path: "bundle/alpha/SKILL.md", contentBase64: b64(skillMd("alpha", "A")) },
          { path: "bundle/alpha/ref.md", contentBase64: b64("ref") },
          { path: "bundle/beta/SKILL.md", contentBase64: b64(skillMd("beta", "B")) },
        ],
      });
      expect(multi.skills.map((s) => `${s.name}:${s.source}`).sort()).toEqual(["alpha:global", "beta:global"]);
      expect(existsSync(path.join(home, "agent", "skills", "alpha", "ref.md"))).toBe(true);

      // Same name in the other scope is a conflict even with overwrite.
      await expect(
        rt.uploadSkills({ scope: "project", overwrite: true, files: [{ path: "alpha/SKILL.md", contentBase64: b64(skillMd("alpha", "A2")) }] }),
      ).rejects.toMatchObject({ code: "INVALID_COMMAND" });

      // Unsafe / malformed payloads.
      await expect(
        rt.uploadSkills({ scope: "project", files: [{ path: "../escape/SKILL.md", contentBase64: b64(skillMd("escape", "x")) }] }),
      ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(
        rt.uploadSkills({ scope: "project", files: [{ path: "x/SKILL.md", contentBase64: "not base64!!" }] }),
      ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(
        rt.uploadSkills({ scope: "project", files: [{ path: "x/readme.md", contentBase64: b64("hi") }] }),
      ).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    });
  });

  describe("MCP configuration API", () => {
    it("creates, masks, edits (keeping stored secrets), moves scope and deletes servers", async () => {
      // Preserve unrelated top-level keys and existing servers in mcp.json.
      const projectMcp = projectMcpPath();
      mkdirSync(path.dirname(projectMcp), { recursive: true });
      writeFileSync(
        projectMcp,
        JSON.stringify({ custom: true, mcpServers: { keep: { command: "echo", enabled: false } } }, null, 2),
        "utf8",
      );
      const rt = await open();
      expect((await rt.getMcpStatus()).servers.map((s) => `${s.name}:${s.source}:${s.state}`)).toEqual(["keep:project:disabled"]);

      const created = await rt.createMcpServer({
        name: "local-tools",
        scope: "project",
        transport: "stdio",
        enabled: false,
        description: "Local tool server",
        command: process.execPath,
        args: ["server.mjs", "--flag"],
        cwd: "tools",
        env: { API_TOKEN: "super-secret", API_BASE: "http://127.0.0.1:9999", EXTRA: "${SOME_VAR}" },
      });
      const local = created.servers.find((s) => s.name === "local-tools")!;
      expect(local.transport).toBe("stdio");
      expect(local.source).toBe("project");
      expect(local.state).toBe("disabled");
      expect(local.config).toMatchObject({
        name: "local-tools",
        scope: "project",
        transport: "stdio",
        description: "Local tool server",
        command: process.execPath,
        args: ["server.mjs", "--flag"],
        cwd: "tools",
      });
      expect(local.config!.env).toEqual({ API_TOKEN: "••••", API_BASE: "http://127.0.0.1:9999", EXTRA: "${SOME_VAR}" });

      const fileAfterCreate = JSON.parse(readFileSync(projectMcp, "utf8")) as Record<string, unknown>;
      expect(fileAfterCreate.custom).toBe(true);
      const servers = fileAfterCreate.mcpServers as Record<string, Record<string, unknown>>;
      expect(servers.keep).toBeDefined();
      expect(servers["local-tools"]!.command).toBe(process.execPath);
      expect((servers["local-tools"]!.env as Record<string, string>).API_TOKEN).toBe("super-secret");

      // Duplicate names (same or other scope) are rejected.
      await expect(rt.createMcpServer({ name: "local-tools", transport: "stdio", command: "x" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
      await expect(rt.createMcpServer({ name: "local-tools", scope: "global", transport: "stdio", command: "x" })).rejects.toMatchObject({ code: "INVALID_COMMAND" });

      // Update keeps masked env secrets and drops removed keys.
      const updatedEnv = await rt.updateMcpServer("local-tools", {
        transport: "stdio",
        enabled: false,
        description: "Local tool server v2",
        command: process.execPath,
        args: ["server.mjs"],
        env: { API_TOKEN: "••••", NEW_VAR: "added" },
      });
      const stdioServer = updatedEnv.servers.find((s) => s.name === "local-tools")!;
      expect(stdioServer.config).toMatchObject({
        description: "Local tool server v2",
        args: ["server.mjs"],
        env: { API_TOKEN: "••••", NEW_VAR: "added" },
      });
      const rawStdio = (JSON.parse(readFileSync(projectMcp, "utf8")).mcpServers as Record<string, Record<string, unknown>>)["local-tools"]!;
      expect((rawStdio.env as Record<string, string>).API_TOKEN).toBe("super-secret");
      expect((rawStdio.env as Record<string, string>).NEW_VAR).toBe("added");
      expect((rawStdio.env as Record<string, string>).API_BASE).toBeUndefined();
      expect(rawStdio.cwd).toBeUndefined();
      expect(rawStdio.description).toBe("Local tool server v2");

      // Switch transport to HTTP with forwarding config; masked header placeholders keep stored secrets.
      await rt.updateMcpServer("local-tools", {
        transport: "http",
        enabled: false,
        url: "https://crm.example.com/mcp",
        headers: { Authorization: "Bearer http-secret", "X-Tenant-Id": "acme" },
        forwardHeaders: ["X-Tenant-Id", "X-User-Id"],
        headersFromRequest: { Authorization: "X-Corp-Token" },
      });
      const updated = await rt.updateMcpServer("local-tools", {
        transport: "http",
        enabled: false,
        url: "https://crm.example.com/mcp",
        headers: { Authorization: "••••", "X-Tenant-Id": "acme2" },
        forwardHeaders: ["X-Tenant-Id", "X-User-Id"],
        headersFromRequest: { Authorization: "X-Corp-Token" },
      });
      const httpServer = updated.servers.find((s) => s.name === "local-tools")!;
      expect(httpServer.transport).toBe("http");
      expect(httpServer.config).toMatchObject({
        url: "https://crm.example.com/mcp",
        headers: { Authorization: "••••", "X-Tenant-Id": "acme2" },
        forwardHeaders: ["X-Tenant-Id", "X-User-Id"],
        headersFromRequest: { Authorization: "X-Corp-Token" },
      });
      expect(httpServer.config!.env).toBeUndefined();
      expect(httpServer.config!.command).toBeUndefined();
      const rawHttp = (JSON.parse(readFileSync(projectMcp, "utf8")).mcpServers as Record<string, Record<string, unknown>>)["local-tools"]!;
      expect(rawHttp.url).toBe("https://crm.example.com/mcp");
      expect(rawHttp.command).toBeUndefined();
      const rawHeaders = rawHttp.headers as Record<string, string>;
      expect(rawHeaders.Authorization).toBe("Bearer http-secret");
      expect(rawHeaders["X-Tenant-Id"]).toBe("acme2");
      expect(rawHttp.forwardHeaders).toEqual(["X-Tenant-Id", "X-User-Id"]);
      expect(rawHttp.headersFromRequest).toEqual({ Authorization: "X-Corp-Token" });

      // Editing the header without the mask placeholder replaces the stored value.
      await rt.updateMcpServer("local-tools", {
        transport: "http",
        enabled: false,
        url: "https://crm.example.com/mcp",
        headers: { Authorization: "Bearer new-secret" },
      });
      const rawAfter = (JSON.parse(readFileSync(projectMcp, "utf8")).mcpServers as Record<string, Record<string, unknown>>)["local-tools"]!;
      expect((rawAfter.headers as Record<string, string>).Authorization).toBe("Bearer new-secret");
      expect(rawAfter.forwardHeaders).toBeUndefined();
      expect(rawAfter.headersFromRequest).toBeUndefined();

      // Moving a server to the global scope writes the global mcp.json and removes it from the project file.
      const moved = await rt.updateMcpServer("local-tools", {
        scope: "global",
        transport: "stdio",
        enabled: false,
        command: process.execPath,
        args: ["server.mjs"],
      });
      const movedServer = moved.servers.find((s) => s.name === "local-tools")!;
      expect(movedServer.source).toBe("global");
      const globalMcp = path.join(home, "agent", "mcp.json");
      expect((JSON.parse(readFileSync(globalMcp, "utf8")).mcpServers as Record<string, unknown>)["local-tools"]).toBeDefined();
      const projectAfterMove = JSON.parse(readFileSync(projectMcp, "utf8")).mcpServers as Record<string, unknown>;
      expect(projectAfterMove["local-tools"]).toBeUndefined();
      expect(projectAfterMove.keep).toBeDefined();

      // Validation errors surface as INVALID_COMMAND; unknown names as NOT_FOUND.
      await expect(rt.createMcpServer({ name: "bad-http", transport: "http", url: "ftp://nope.example" } as never)).rejects.toMatchObject({
        code: "INVALID_COMMAND",
      });
      await expect(rt.updateMcpServer("local-tools", { transport: "http", url: "not a url", enabled: false } as never)).rejects.toMatchObject({
        code: "INVALID_COMMAND",
      });
      await expect(rt.updateMcpServer("local-tools", { transport: "stdio", command: "x", forwardHeaders: ["X-Tenant-Id"], enabled: false } as never)).rejects.toMatchObject({
        code: "INVALID_COMMAND",
      });
      await expect(rt.updateMcpServer("ghost", { transport: "stdio", command: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(rt.deleteMcpServer("ghost")).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Delete removes the entry; state persists across restarts with secrets still masked.
      const deleted = await rt.deleteMcpServer("local-tools");
      expect(deleted.servers.map((s) => s.name)).toEqual(["keep"]);
      expect((JSON.parse(readFileSync(globalMcp, "utf8")).mcpServers as Record<string, unknown>)["local-tools"]).toBeUndefined();
      await rt.dispose();
      runtime = null;
      const rt2 = await open();
      expect((await rt2.getMcpStatus()).servers.map((s) => s.name)).toEqual(["keep"]);
    });

    it("stores project MCP config under $AGENT_HOME/workspaces/<workspaceId>/mcp.json and ignores workspace .pi/mcp.json", async () => {
      mkdirSync(path.join(workspace, ".pi"), { recursive: true });
      writeFileSync(
        path.join(workspace, ".pi", "mcp.json"),
        JSON.stringify({ mcpServers: { legacy: { command: "echo", enabled: false } } }),
        "utf8",
      );
      const rt = await open();
      expect((await rt.getMcpStatus()).servers).toEqual([]);
      const created = await rt.createMcpServer({
        name: "project-server",
        scope: "project",
        transport: "stdio",
        enabled: false,
        command: "echo",
      });
      expect(created.servers.map((s) => `${s.name}:${s.source}`)).toEqual(["project-server:project"]);
      expect(existsSync(projectMcpPath())).toBe(true);
      const raw = JSON.parse(readFileSync(projectMcpPath(), "utf8")) as { mcpServers: Record<string, unknown> };
      expect(raw.mcpServers["project-server"]).toBeTruthy();
      expect(existsSync(path.join(workspace, ".pi", "mcp.json"))).toBe(true);
    });

    it("deletes a server present in both scopes from both mcp.json files", async () => {
      const rt = await open();
      await rt.createMcpServer({ name: "both", scope: "global", transport: "stdio", command: "echo", enabled: false });
      // Simulate a hand-written project override.
      const projectMcp = projectMcpPath();
      mkdirSync(path.dirname(projectMcp), { recursive: true });
      writeFileSync(projectMcp, JSON.stringify({ mcpServers: { both: { enabled: false, timeout: 5 } } }), "utf8");
      expect((await rt.reloadMcp()).servers.find((s) => s.name === "both")!.source).toBe("project");
      const after = await rt.deleteMcpServer("both");
      expect(after.servers).toEqual([]);
      const globalServers = JSON.parse(readFileSync(path.join(home, "agent", "mcp.json"), "utf8")).mcpServers as Record<string, unknown>;
      const projectServers = JSON.parse(readFileSync(projectMcp, "utf8")).mcpServers as Record<string, unknown>;
      expect(globalServers.both).toBeUndefined();
      expect(projectServers.both).toBeUndefined();
    });
  });
});
