import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntime, type AgentService } from "../src/index.js";

function sessionJsonl(id: string, cwd: string, options: { title?: string; prompt?: string; scenarioId?: string } = {}): string {
  const base = "2026-12-28T02:50:41.888Z";
  const lines: unknown[] = [
    { type: "session", version: 3, id, timestamp: base, cwd },
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: base,
      message: {
        role: "user",
        content: [{ type: "text", text: options.prompt ?? `hello ${id}` }],
        timestamp: 1766900000000,
      },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-28T02:50:43.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "received" }],
        timestamp: 1766900001000,
      },
    },
  ];
  if (options.title) lines.push({ type: "session_info", id: "n1", parentId: "a1", timestamp: base, name: options.title });
  if (options.scenarioId) {
    lines.push({
      type: "custom",
      id: "c1",
      parentId: options.title ? "n1" : "a1",
      timestamp: base,
      customType: "reprise-lab.scenario",
      data: { scenarioId: options.scenarioId },
    });
  }
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

describe("archived sessions", () => {
  let tmp: string;
  let runtime: AgentService | null = null;
  let workspace: string;
  let home: string;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "archive-test-"));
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
  const archiveDir = () => path.join(home, "sessions", "archive");
  const sessionsDir = () => path.join(home, "sessions");
  const sidecarDir = () => path.join(home, "sidecar");
  const writeArchived = (
    id: string,
    fileName: string,
    options?: { title?: string; prompt?: string; scenarioId?: string },
  ) => {
    mkdirSync(archiveDir(), { recursive: true });
    const file = path.join(archiveDir(), fileName);
    writeFileSync(file, sessionJsonl(id, path.resolve(workspace), options));
    return file;
  };

  it("lists archived sessions with metadata from the archive directory", async () => {
    const rt = await open();
    await rt.createScenario({ id: "dev-qa", name: "测试环境QA助手" });
    writeArchived("arch-1", "2026-12-28T02-50-41-888Z_arch-1.jsonl", {
      title: "归档的问答",
      scenarioId: "dev-qa",
    });
    writeArchived("arch-2", "2026-12-28T03-00-00-000Z_arch-2.jsonl", { prompt: "没有标题的归档会话" });

    const archived = await rt.listArchivedSessions();
    const first = archived.find((s) => s.id === "arch-1");
    const second = archived.find((s) => s.id === "arch-2");
    expect(first).toMatchObject({ title: "归档的问答", scenarioId: "dev-qa", entryCount: 2 });
    expect(second).toMatchObject({ title: "没有标题的归档会话", scenarioId: null, entryCount: 2 });
    // Archived sessions are hidden from the active session list.
    expect((await rt.listSessions()).map((s) => s.id)).not.toContain("arch-1");
  });

  it("restores an archived session back into the active list with its sidecar", async () => {
    const rt = await open();
    await rt.createScenario({ id: "dev-qa", name: "测试环境QA助手" });
    const archivedFile = writeArchived("arch-1", "2026-12-28T02-50-41-888Z_arch-1.jsonl", {
      title: "恢复我",
      scenarioId: "dev-qa",
    });
    mkdirSync(path.join(sidecarDir(), "archive"), { recursive: true });
    const archivedSidecar = path.join(sidecarDir(), "archive", "arch-1.jsonl");
    writeFileSync(archivedSidecar, '{"type":"usage.updated"}\n');

    const restored = await rt.restoreArchivedSession("arch-1");
    expect(restored).toMatchObject({ id: "arch-1", title: "恢复我", scenarioId: "dev-qa" });
    expect(existsSync(archivedFile)).toBe(false);
    const activeFile = path.join(sessionsDir(), "2026-12-28T02-50-41-888Z_arch-1.jsonl");
    expect(existsSync(activeFile)).toBe(true);
    expect(existsSync(archivedSidecar)).toBe(false);
    expect(existsSync(path.join(sidecarDir(), "arch-1.jsonl"))).toBe(true);
    expect((await rt.listArchivedSessions()).map((s) => s.id)).not.toContain("arch-1");
    expect((await rt.listSessions()).map((s) => s.id)).toContain("arch-1");
  });

  it("permanently deletes archived sessions and leaves active sessions untouched", async () => {
    const rt = await open();
    const archivedFile = writeArchived("arch-1", "2026-12-28T02-50-41-888Z_arch-1.jsonl");
    mkdirSync(path.join(sidecarDir(), "archive"), { recursive: true });
    const archivedSidecar = path.join(sidecarDir(), "archive", "arch-1.jsonl");
    writeFileSync(archivedSidecar, '{"type":"usage.updated"}\n');
    mkdirSync(sessionsDir(), { recursive: true });
    const activeFile = path.join(sessionsDir(), "2026-12-28T03-00-00-000Z_active-1.jsonl");
    writeFileSync(activeFile, sessionJsonl("active-1", path.resolve(workspace)));

    await rt.deleteArchivedSession("arch-1");
    expect(readdirSync(archiveDir())).not.toContain(path.basename(archivedFile));
    expect(existsSync(archivedSidecar)).toBe(false);
    expect(await rt.listArchivedSessions()).toEqual([]);

    await expect(rt.deleteArchivedSession("arch-1")).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    await expect(rt.restoreArchivedSession("arch-1")).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    // Deleting by id must never remove a session that is still active.
    await expect(rt.deleteArchivedSession("active-1")).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    expect(existsSync(activeFile)).toBe(true);
  });
});
