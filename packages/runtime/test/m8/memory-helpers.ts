// Shared deterministic helpers for M8.1 memory tests (K01/K02/K03).
// All data is synthetic; every test uses a fresh temp directory.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CreateMemoryInput,
  MemoryRecord,
  MemoryScopeKind,
} from "@reprise-lab/protocol";
import {
  MEMORY_SCHEMA_VERSION,
} from "@reprise-lab/protocol";
import { serializeMemoryFile } from "../../src/memory/codec.js";
import type { MemoryScopeRef } from "../../src/memory/lifecycle.js";
import { MemoryStore, type MemoryStoreOptions } from "../../src/memory/store.js";

export function makeTempHome(prefix = "reprise-m8-mem-"): { home: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    home: path.join(root, "agent-home"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export class TestClock {
  constructor(public t: number = 1_800_000_000_000) {}
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
  set(value: number): void {
    this.t = value;
  }
}

export function sequentialIds(prefix = "mem"): () => string {
  let counter = 0;
  return () => `${prefix}_${String(++counter).padStart(4, "0")}`;
}

export function openStore(
  home: string,
  workspaceId = "w_test",
  options: Partial<MemoryStoreOptions> = {},
): MemoryStore {
  const store = new MemoryStore({ agentHome: home, workspaceId, ...options });
  store.init();
  return store;
}

export function wsScope(workspaceId = "w_test"): MemoryScopeRef {
  return { workspaceId, scenarioId: null, scenarioGeneration: null };
}

export function scScope(scenarioId = "ops", scenarioGeneration = "gen_a", workspaceId = "w_test"): MemoryScopeRef {
  return { workspaceId, scenarioId, scenarioGeneration };
}

export interface MakeRecordOverrides {
  id?: string;
  workspaceId?: string;
  scope?: MemoryScopeKind;
  scenarioId?: string | null;
  scenarioGeneration?: string | null;
  revision?: number;
  title?: string;
  tags?: string[];
  source?: MemoryRecord["source"];
  sourceSessionId?: string | null;
  kind?: MemoryRecord["kind"];
  factKey?: string | null;
  state?: MemoryRecord["state"];
  createdAt?: number;
  updatedAt?: number;
  expiresAt?: number | null;
  confirmedAt?: number | null;
  supersedes?: string | null;
  content?: string;
}

/** Build a strictly valid MemoryRecord for pure lifecycle tests. */
export function makeRecord(overrides: MakeRecordOverrides = {}): MemoryRecord {
  const scope = overrides.scope ?? "workspace";
  const scenarioId = overrides.scenarioId !== undefined ? overrides.scenarioId : scope === "scenario" ? "ops" : null;
  const scenarioGeneration =
    overrides.scenarioGeneration !== undefined ? overrides.scenarioGeneration : scope === "scenario" ? "gen_a" : null;
  const kind = overrides.kind ?? "general";
  const createdAt = overrides.createdAt ?? 1_000;
  const record: MemoryRecord = {
    memorySchema: MEMORY_SCHEMA_VERSION,
    id: overrides.id ?? "mem_record",
    workspaceId: overrides.workspaceId ?? "w_test",
    scope,
    scenarioId,
    scenarioGeneration,
    revision: overrides.revision ?? 1,
    title: overrides.title ?? "记忆标题",
    tags: overrides.tags ?? [],
    source: overrides.source ?? "user",
    sourceSessionId: overrides.sourceSessionId ?? null,
    kind,
    factKey: overrides.factKey ?? null,
    state: overrides.state ?? "active",
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    expiresAt: overrides.expiresAt ?? null,
    confirmedAt:
      overrides.confirmedAt !== undefined ? overrides.confirmedAt : kind === "profile" ? createdAt : null,
    supersedes: overrides.supersedes ?? null,
    content: overrides.content ?? "记忆正文",
  };
  return record;
}

export function createInput(overrides: Partial<CreateMemoryInput> & { requestId: string }): CreateMemoryInput {
  return {
    scope: "workspace",
    content: "合成记忆正文",
    ...overrides,
  } as CreateMemoryInput;
}

/** Write a raw Markdown record directly into a workspace's memory dir (simulates external edits / fixtures). */
export function writeRecordFileExternal(home: string, workspaceId: string, record: MemoryRecord): string {
  const dir = path.join(home, "m8", workspaceId, "memory");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${record.id}.md`);
  writeFileSync(file, serializeMemoryFile(record), "utf8");
  return file;
}

export function memoryDir(home: string, workspaceId = "w_test"): string {
  return path.join(home, "m8", workspaceId, "memory");
}
