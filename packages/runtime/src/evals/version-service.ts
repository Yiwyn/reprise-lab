// ---------------------------------------------------------------------------
// M7.4 V01/V02 — resource snapshots, consistent release writes, rollback and
// startup recovery. All writes go through this service; it persists intent
// (prepared + before/expected-after snapshots) before touching live files.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  type Release,
  type ReleaseChange,
  type ReleaseDetailView,
  type ReleaseDiff,
  type ReleaseList,
  type ReleasePostCheck,
  type ResourceKey,
  type ResourceRevision,
  type ResourceRevisionActor,
  type ResourceRevisionSource,
  type ResourceRevisionView,
  type ResourceSnapshot,
  type ResourceSnapshotFile,
  type RollbackInput,
  type RollbackPreview,
  type Scenario,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import type { ScenarioStore } from "../scenarios/store.js";
import type { EvalStore } from "./store.js";
import {
  VersionStore,
  canonicalJson,
  resourceKeyHash,
  sha256Hex,
  type StoredSnapshot,
  type VersionUsageReport,
} from "./version-store.js";
import {
  diffResourceSnapshots,
  fileMap,
  normalizeResourceKey,
  snapshotContentDigest,
  snapshotDependencyDigest,
  snapshotImpact,
  snapshotsEqual,
  sortedFiles,
} from "./versions.js";

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const ROLLBACK_PREVIEW_TTL_MS = 5 * 60 * 1000;

export interface VersionServiceOptions {
  agentHome: string;
  workspace: string;
  workspaceId: string;
  scenarios: ScenarioStore;
  evalStore: EvalStore;
  now: () => number;
  reloadLiveSessions: () => Promise<void>;
  refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
}

export interface CaptureResult {
  snapshot: ResourceSnapshot;
  contents: Record<string, string>;
  contentDigest: string;
  dependencyDigest: string;
}

export interface PerformReleaseInput {
  requestId: string;
  action: Release["action"];
  resourceKey: ResourceKey;
  expectedAfter: ResourceSnapshot;
  source: Omit<ResourceRevisionSource, "releaseId" | "operationId">;
  actor: ResourceRevisionActor;
  apply: () => Promise<unknown> | unknown;
  refresh?: () => Promise<void> | void;
  proposalId?: string;
  cycleId?: string;
  baselineRunId?: string;
  evalRunId?: string;
  revertsReleaseId?: string | null;
  precondition?: () => void;
}

export interface ReleaseResult {
  release: Release;
  revision: ResourceRevision | null;
  meta?: unknown;
}

interface PendingPreview {
  token: string;
  releaseId: string;
  headRevisionId: string;
  liveDigest: string;
  resourceKeyHash: string;
  targetRevisionId: string;
  targetSnapshotRef: string;
  targetSnapshot: ResourceSnapshot;
  expiresAt: number;
}

function scenarioInputFor(scenario: Scenario): {
  id: string;
  name: string;
  description: string;
  model: string | null;
  mcpServers: string[] | null;
  skills: string[] | null;
  permissions: Scenario["permissions"];
  systemPrompt: string;
} {
  return {
    id: scenario.id,
    name: scenario.name,
    description: scenario.description,
    model: scenario.model,
    mcpServers: scenario.mcpServers,
    skills: scenario.skills,
    permissions: scenario.permissions,
    systemPrompt: scenario.systemPrompt,
  };
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

export class VersionService {
  readonly store: VersionStore;
  private readonly agentHome: string;
  private readonly workspaceId: string;
  private readonly scenarios: ScenarioStore;
  private readonly evalStore: EvalStore;
  private readonly now: () => number;
  private readonly reloadLiveSessions: () => Promise<void>;
  private readonly refreshScenarioSessions?: (scenarioId: string) => Promise<void>;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly previews = new Map<string, PendingPreview>();

  constructor(options: VersionServiceOptions) {
    this.agentHome = path.resolve(options.agentHome);
    this.workspaceId = options.workspaceId;
    this.scenarios = options.scenarios;
    this.evalStore = options.evalStore;
    this.now = options.now;
    this.reloadLiveSessions = options.reloadLiveSessions;
    this.refreshScenarioSessions = options.refreshScenarioSessions;
    this.store = new VersionStore({ rootDir: path.join(options.evalStore.root, "versions") });
  }

  globalSkillKey(name: string, scope: "project" | "global"): ResourceKey {
    return normalizeResourceKey({
      target: "global_skill",
      ...(scope === "project" ? { workspaceId: this.workspaceId } : {}),
      name,
    });
  }

  expectedAfterUploadedSkill(keyInput: ResourceKey, files: Array<{ path: string; data: Buffer }>): ResourceSnapshot {
    const key = normalizeResourceKey(keyInput);
    const snapshotFiles: ResourceSnapshotFile[] = [];
    const dirs = new Set<string>();
    for (const file of files) {
      const parts = file.path.split("/");
      for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
      snapshotFiles.push({
        path: file.path,
        type: "file",
        digest: crypto.createHash("sha256").update(file.data).digest("hex"),
        size: file.data.length,
      });
    }
    for (const dir of dirs) snapshotFiles.push({ path: dir, type: "dir" });
    const metadata =
      key.target === "scenario_skill"
        ? this.skillMetadataAfter(key, true)
        : { inheritedFrom: null, affectedScenarios: this.affectedScenariosForSkill(key.name) };
    return { kind: "directory", exists: true, files: sortedFiles(snapshotFiles), metadata };
  }

  writeSkillFiles(keyInput: ResourceKey, files: Array<{ path: string; data: Buffer }>): void {
    const key = normalizeResourceKey(keyInput);
    const dir = this.skillTargetDir(key);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const file of files) {
      if (file.path.includes("..") || path.isAbsolute(file.path)) throw new RuntimeError("INVALID_COMMAND", `文件路径不合法：${file.path}`);
      const full = path.resolve(dir, file.path);
      if (full !== dir && !full.startsWith(dir + path.sep)) throw new RuntimeError("INVALID_COMMAND", `文件路径不合法：${file.path}`);
      this.writeFileAtomic(full, file.data);
    }
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  resourceKey(target: ResourceKey["target"], name: string, scenarioId?: string): ResourceKey {
    return normalizeResourceKey({
      target,
      ...(scenarioId ? { scenarioId } : {}),
      ...(target === "global_skill" ? { workspaceId: this.workspaceId } : {}),
      name,
    });
  }

  private scenarioSkillDir(scenarioId: string, name: string): string {
    return path.join(this.scenarios.skillDir(scenarioId), name);
  }

  private globalSkillDir(name: string, key?: ResourceKey): string {
    if (key && !key.workspaceId) return path.join(this.agentHome, "agent", "skills", name);
    return path.join(this.evalStore.skillsDir, name);
  }

  private userSkillDir(name: string): string {
    return path.join(this.agentHome, "agent", "skills", name);
  }

  private skillTargetDir(key: ResourceKey): string {
    return key.target === "scenario_skill"
      ? this.scenarioSkillDir(key.scenarioId!, key.name)
      : this.globalSkillDir(key.name, key);
  }

  private skillInheritedFrom(key: ResourceKey): string | null {
    if (existsSync(this.skillTargetDir(key))) return null;
    if (key.target === "scenario_skill") {
      if (existsSync(this.globalSkillDir(key.name, { target: "global_skill", workspaceId: this.workspaceId, name: key.name }))) return "project";
      if (existsSync(this.userSkillDir(key.name))) return "user";
      return null;
    }
    if (key.workspaceId) {
      if (existsSync(this.userSkillDir(key.name))) return "user";
      return null;
    }
    return null;
  }

  private affectedScenariosForSkill(name: string): string[] {
    return this.scenarios
      .list()
      .filter((scenario) => scenario.skills === null || scenario.skills.includes(name))
      .map((scenario) => scenario.id)
      .sort();
  }

  // ---------------------------- snapshot capture -------------------------

  private readDirectorySnapshot(dir: string): { exists: boolean; files: ResourceSnapshotFile[]; contents: Record<string, string> } {
    if (!existsSync(dir)) return { exists: false, files: [], contents: {} };
    let rootStat;
    try {
      rootStat = lstatSync(dir);
    } catch {
      return { exists: false, files: [], contents: {} };
    }
    if (!rootStat.isDirectory()) throw new RuntimeError("INVALID_STATE", "技能路径不是目录，无法无损记录");
    const files: ResourceSnapshotFile[] = [];
    const contents: Record<string, string> = {};
    let totalBytes = 0;
    const walk = (current: string, rel: string): void => {
      const names = readdirSync(current).sort();
      for (const name of names) {
        const full = path.join(current, name);
        const childRel = rel ? `${rel}/${name}` : name;
        const stat = lstatSync(full);
        if (stat.isSymbolicLink()) {
          throw new RuntimeError("INVALID_STATE", `技能目录包含符号链接，无法无损记录：${childRel}`);
        }
        if (stat.isDirectory()) {
          files.push({ path: childRel, type: "dir", mode: stat.mode & 0o777 });
          walk(full, childRel);
        } else if (stat.isFile()) {
          totalBytes += stat.size;
          if (totalBytes > MAX_SNAPSHOT_BYTES) {
            throw new RuntimeError("INVALID_STATE", "技能目录超出快照容量上限，写入前已停止");
          }
          const buffer = readFileSync(full);
          files.push({
            path: childRel,
            type: "file",
            digest: crypto.createHash("sha256").update(buffer).digest("hex"),
            size: buffer.length,
            mode: stat.mode & 0o777,
          });
          contents[childRel] = buffer.toString("base64");
        } else {
          throw new RuntimeError("INVALID_STATE", `技能目录包含不支持的条目，无法无损记录：${childRel}`);
        }
      }
    };
    walk(dir, "");
    return { exists: true, files: sortedFiles(files), contents };
  }

  private finishCapture(snapshot: ResourceSnapshot, contents: Record<string, string>): CaptureResult {
    return {
      snapshot,
      contents,
      contentDigest: snapshotContentDigest(snapshot),
      dependencyDigest: snapshotDependencyDigest(snapshot),
    };
  }

  capture(keyInput: ResourceKey): CaptureResult {
    const key = normalizeResourceKey(keyInput);
    if (key.target === "scenario_system_prompt") {
      const scenario = this.scenarios.get(key.scenarioId!);
      if (!scenario) {
        return this.finishCapture({ kind: "text", exists: false, content: null, metadata: { scenarioId: key.scenarioId! } }, {});
      }
      return this.finishCapture(
        {
          kind: "text",
          exists: true,
          content: scenario.systemPrompt,
          metadata: {
            scenarioId: scenario.id,
            model: scenario.model,
            ...(scenario.permissions ? { permissions: scenario.permissions } : {}),
            whitelist: scenario.skills,
            ...(scenario.mcpServers ? { mcpServers: scenario.mcpServers } : {}),
            policyRevision: scenario.policy.policyRevision,
          },
        },
        {},
      );
    }
    if (key.target === "scenario_prompt") {
      const content = this.scenarios.readPrompt(key.scenarioId!, key.name);
      return this.finishCapture(
        { kind: "text", exists: content !== null, content, metadata: { scenarioId: key.scenarioId! } },
        {},
      );
    }
    if (key.target === "global_prompt") {
      const content = this.evalStore.readActivePrompt(key.name);
      return this.finishCapture({ kind: "text", exists: content !== null, content, metadata: {} }, {});
    }
    // Skills: scenario_skill / global_skill
    const dir = this.skillTargetDir(key);
    const dirSnapshot = this.readDirectorySnapshot(dir);
    const metadata = {
      ...(key.target === "scenario_skill" ? { scenarioId: key.scenarioId! } : {}),
      inheritedFrom: this.skillInheritedFrom(key),
      affectedScenarios: key.target === "scenario_skill" ? [key.scenarioId!] : this.affectedScenariosForSkill(key.name),
      ...(key.target === "scenario_skill"
        ? { whitelist: this.scenarios.get(key.scenarioId!)?.skills ?? null }
        : {}),
    };
    return this.finishCapture(
      {
        kind: "directory",
        exists: dirSnapshot.exists,
        files: dirSnapshot.files,
        metadata,
      },
      dirSnapshot.contents,
    );
  }

  /** Metadata expected after writing/creating a skill (whitelist addition for restricted scenarios). */
  private skillMetadataAfter(key: ResourceKey, ensureWhitelist = true): ResourceSnapshot["metadata"] {
    if (key.target === "scenario_skill") {
      const scenario = this.scenarios.get(key.scenarioId!);
      let whitelist = scenario?.skills ?? null;
      if (ensureWhitelist && whitelist !== null && !whitelist.includes(key.name)) whitelist = [...whitelist, key.name];
      return {
        scenarioId: key.scenarioId!,
        inheritedFrom: null,
        affectedScenarios: [key.scenarioId!],
        whitelist,
      };
    }
    return {
      inheritedFrom: null,
      affectedScenarios: this.affectedScenariosForSkill(key.name),
    };
  }

  /** Compute the expected snapshot after a candidate content write (used to persist intent before writing). */
  expectedAfterContent(keyInput: ResourceKey, content: string, options: { ensureWhitelist?: boolean } = {}): ResourceSnapshot {
    const key = normalizeResourceKey(keyInput);
    if (key.target === "scenario_system_prompt" || key.target === "scenario_prompt" || key.target === "global_prompt") {
      const before = this.capture(key).snapshot;
      return { ...before, exists: true, content };
    }
    // Skill: preserve sibling resources (existing target, otherwise inheritance seed), replace SKILL.md.
    const targetDir = this.skillTargetDir(key);
    let base: { exists: boolean; files: ResourceSnapshotFile[] };
    if (existsSync(targetDir)) {
      base = this.readDirectorySnapshot(targetDir);
    } else {
      const seeds =
        key.target === "scenario_skill"
          ? [this.globalSkillDir(key.name, { target: "global_skill", workspaceId: this.workspaceId, name: key.name }), this.userSkillDir(key.name)]
          : key.workspaceId
            ? [this.userSkillDir(key.name)]
            : [];
      const seed = seeds.find((dir) => existsSync(dir));
      base = seed ? this.readDirectorySnapshot(seed) : { exists: false, files: [] };
    }
    const files = new Map<string, ResourceSnapshotFile>();
    for (const file of base.files) files.set(file.path, file);
    const buffer = Buffer.from(content, "utf8");
    files.set("SKILL.md", { path: "SKILL.md", type: "file", digest: crypto.createHash("sha256").update(buffer).digest("hex"), size: buffer.length, ...(files.get("SKILL.md")?.mode !== undefined ? { mode: files.get("SKILL.md")!.mode } : {}) });
    return {
      kind: "directory",
      exists: true,
      files: sortedFiles([...files.values()]),
      metadata: this.skillMetadataAfter(key, options.ensureWhitelist !== false),
    };
  }

  expectedAfterDelete(keyInput: ResourceKey, options: { removeFromWhitelist?: boolean } = {}): ResourceSnapshot {
    const key = normalizeResourceKey(keyInput);
    const before = this.capture(key).snapshot;
    if (key.target === "scenario_prompt" || key.target === "global_prompt") {
      return { ...before, exists: false, content: null };
    }
    if (key.target === "scenario_skill" || key.target === "global_skill") {
      const scenario = key.target === "scenario_skill" ? this.scenarios.get(key.scenarioId!) : null;
      const baseWhitelist = scenario?.skills ?? null;
      const whitelist =
        key.target === "scenario_skill" && options.removeFromWhitelist && Array.isArray(baseWhitelist)
          ? baseWhitelist.filter((name) => name !== key.name)
          : before.metadata?.whitelist;
      return {
        ...before,
        exists: false,
        files: [],
        metadata: {
          ...(before.metadata ?? {}),
          ...(key.target === "scenario_skill" ? { whitelist } : {}),
          inheritedFrom: key.target === "scenario_skill"
            ? existsSync(this.globalSkillDir(key.name, { target: "global_skill", workspaceId: this.workspaceId, name: key.name }))
              ? "project"
              : existsSync(this.userSkillDir(key.name))
                ? "user"
                : null
            : key.workspaceId
              ? existsSync(this.userSkillDir(key.name))
                ? "user"
                : null
              : null,
        },
      };
    }
    // scenario_system_prompt is restored to empty string rather than deleted.
    return { ...before, exists: true, content: "" };
  }

  private saveSnapshotFromCapture(key: ResourceKey, capture: CaptureResult): string {
    return this.store.saveSnapshot(this.now(), key, capture.snapshot, capture.contents);
  }

  // ------------------------- resource writes (live) ----------------------

  private writeFileAtomic(file: string, data: Buffer | string, mode?: number): void {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
    renameSync(tmp, file);
  }

  applySnapshot(keyInput: ResourceKey, target: ResourceSnapshot, contents: Record<string, string>, fromSnapshot?: ResourceSnapshot | null): void {
    const key = normalizeResourceKey(keyInput);
    if (key.target === "scenario_system_prompt") {
      const scenario = this.scenarios.get(key.scenarioId!);
      if (!scenario) throw new RuntimeError("NOT_FOUND", `场景不存在：${key.scenarioId}`);
      this.scenarios.update(scenario.id, { ...scenarioInputFor(scenario), systemPrompt: target.exists ? target.content ?? "" : "" });
      return;
    }
    if (key.target === "scenario_prompt") {
      if (!this.scenarios.get(key.scenarioId!)) throw new RuntimeError("NOT_FOUND", `场景不存在：${key.scenarioId}`);
      if (target.exists) this.scenarios.writePrompt(key.scenarioId!, key.name, target.content ?? "");
      else this.scenarios.deletePrompt(key.scenarioId!, key.name);
      return;
    }
    if (key.target === "global_prompt") {
      if (target.exists) this.evalStore.writeActivePrompt(key.name, target.content ?? "");
      else rmSync(this.evalStore.activePromptPath(key.name), { force: true });
      return;
    }
    // Directory skills
    const dir = this.skillTargetDir(key);
    if (!target.exists) {
      rmSync(dir, { recursive: true, force: true });
    } else {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      for (const file of target.files ?? []) {
        if (file.path.includes("..") || path.isAbsolute(file.path)) throw new RuntimeError("INVALID_STATE", "快照包含非法路径");
        const full = path.join(dir, file.path);
        if (file.type === "dir") {
          mkdirSync(full, { recursive: true, mode: file.mode });
        } else {
          const encoded = contents[file.path];
          if (encoded === undefined) throw new RuntimeError("INVALID_STATE", `快照缺少文件内容：${file.path}`);
          this.writeFileAtomic(full, Buffer.from(encoded, "base64"), file.mode);
        }
      }
    }
    if (key.target === "scenario_skill") {
      const scenario = this.scenarios.get(key.scenarioId!);
      if (scenario && fromSnapshot && target.metadata) {
        const fromW = fromSnapshot.metadata?.whitelist;
        const toW = target.metadata.whitelist;
        if (fromW !== undefined && toW !== undefined && canonicalJson(fromW) !== canonicalJson(toW)) {
          if (scenario.skills === null) {
            if (Array.isArray(toW)) this.scenarios.update(scenario.id, { ...scenarioInputFor(scenario), skills: [...toW] });
          } else if (Array.isArray(toW)) {
            const next = new Set(scenario.skills);
            if (Array.isArray(fromW)) {
              if (fromW.includes(key.name) && !toW.includes(key.name)) next.delete(key.name);
              if (!fromW.includes(key.name) && toW.includes(key.name)) next.add(key.name);
            } else {
              for (const name of toW) next.add(name);
            }
            this.scenarios.update(scenario.id, { ...scenarioInputFor(scenario), skills: [...next] });
          }
        }
      }
    }
  }

  private async defaultRefresh(key: ResourceKey): Promise<void> {
    if (key.target === "scenario_system_prompt" || key.target === "scenario_skill") {
      if (key.scenarioId && this.refreshScenarioSessions) await this.refreshScenarioSessions(key.scenarioId);
      else await this.reloadLiveSessions();
      return;
    }
    await this.reloadLiveSessions();
  }

  // ---------------------------- release pipeline -------------------------

  private releasePayloadDigest(input: PerformReleaseInput, key: ResourceKey, expected: ResourceSnapshot): string {
    return sha256Hex(
      canonicalJson({
        action: input.action,
        resourceKey: key,
        expectedAfter: snapshotContentDigest(expected),
        source: input.source,
        proposalId: input.proposalId ?? null,
        cycleId: input.cycleId ?? null,
        baselineRunId: input.baselineRunId ?? null,
        evalRunId: input.evalRunId ?? null,
        revertsReleaseId: input.revertsReleaseId ?? null,
      }),
    );
  }

  private releaseResultFromStored(release: Release, storedResult: unknown): ReleaseResult {
    if (storedResult && typeof storedResult === "object" && (storedResult as { release?: unknown }).release) {
      return storedResult as ReleaseResult;
    }
    return {
      release,
      revision: release.afterRevisionId ? this.store.getRevision(release.afterRevisionId) : null,
    };
  }

  async performRelease(input: PerformReleaseInput): Promise<ReleaseResult> {
    const key = normalizeResourceKey(input.resourceKey);
    return await this.withLock(resourceKeyHash(key), async () => await this.performReleaseLocked(input, key));
  }

  private async performReleaseLocked(input: PerformReleaseInput, key: ResourceKey): Promise<ReleaseResult> {
    {
      const lockKey = resourceKeyHash(key);
      const requestId = input.requestId.trim();
      if (!requestId || requestId.length > 120) throw new RuntimeError("INVALID_COMMAND", "requestId 无效");
      const payloadDigest = this.releasePayloadDigest(input, key, input.expectedAfter);
      const scope = `${input.action}:${lockKey}`;
      const priorRequest = this.store.getRequest(requestId);
      if (priorRequest) {
        if (priorRequest.scope !== scope || priorRequest.payloadDigest !== payloadDigest) {
          throw new RuntimeError("INVALID_STATE", "请求冲突：requestId 重放内容不一致");
        }
        const release = this.store.getRelease(priorRequest.releaseId);
        if (release) return this.releaseResultFromStored(release, priorRequest.result);
        return priorRequest.result as ReleaseResult;
      }
      const priorRelease = this.store.listReleases().find((release) => release.requestId === requestId && resourceKeyHash(release.resourceKey) === lockKey);
      if (priorRelease) {
        if (priorRelease.status === "committed" || priorRelease.status === "applied" || priorRelease.status === "refresh_pending") {
          const result: ReleaseResult = {
            release: priorRelease,
            revision: priorRelease.afterRevisionId ? this.store.getRevision(priorRelease.afterRevisionId) : null,
          };
          this.store.saveRequest({ schemaVersion: 1, requestId, scope, payloadDigest, releaseId: priorRelease.id, revisionId: priorRelease.afterRevisionId ?? "", result, createdAt: this.now() });
          return result;
        }
        if (priorRelease.status === "prepared" || priorRelease.status === "recovery_required") {
          throw new RuntimeError("INVALID_STATE", "之前的发布请求尚未恢复，请先运行恢复流程");
        }
      }
      input.precondition?.();
      const now = this.now();
      const before = this.capture(key);
      const beforeSnapshotRef = this.saveSnapshotFromCapture(key, before);
      // First adoption creates an initial revision. Any live content that differs from the stored head
      // is preserved as an explicit external_change revision before the new release writes over it.
      let head = this.store.getHead(key);
      if (!head) {
        const initialId = `rev_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        head = this.store.saveRevision({
          schemaVersion: 1,
          id: initialId,
          resourceKey: key,
          parentRevisionId: null,
          createdAt: now,
          actor: { role: "system", id: "version_service" },
          source: { kind: "initial" },
          contentDigest: before.contentDigest,
          exists: before.snapshot.exists,
          snapshotRef: beforeSnapshotRef,
          dependencyDigest: before.dependencyDigest,
        });
        this.store.saveHead(key, head.id, now);
      } else {
        const headSnapshot = this.store.getSnapshot(head.snapshotRef);
        const headDigest = headSnapshot ? snapshotContentDigest(headSnapshot) : head.contentDigest;
        const headDep = headSnapshot ? snapshotDependencyDigest(headSnapshot) : head.dependencyDigest;
        if (headDigest !== before.contentDigest || headDep !== before.dependencyDigest) {
          const externalId = `rev_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
          head = this.store.saveRevision({
            schemaVersion: 1,
            id: externalId,
            resourceKey: key,
            parentRevisionId: head.id,
            createdAt: now,
            actor: { role: "system", id: "version_service" },
            source: { kind: "external_adopt" },
            contentDigest: before.contentDigest,
            exists: before.snapshot.exists,
            snapshotRef: beforeSnapshotRef,
            dependencyDigest: before.dependencyDigest,
            externalChange: true,
          });
          this.store.saveHead(key, head.id, now);
        }
      }
      const expectedAfterRef = this.store.saveSnapshot(now, key, input.expectedAfter, {});
      const releaseId = `rel_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const initialChanges = diffResourceSnapshots(before.snapshot, input.expectedAfter).changes;
      let release: Release = {
        schemaVersion: 1,
        id: releaseId,
        requestId,
        action: input.action,
        status: "prepared",
        resourceKey: key,
        beforeSnapshotRef,
        expectedAfterSnapshotRef: expectedAfterRef,
        beforeRevisionId: head.id,
        afterRevisionId: null,
        revertsReleaseId: input.revertsReleaseId ?? null,
        ...(input.proposalId ? { proposalId: input.proposalId } : {}),
        ...(input.cycleId ? { cycleId: input.cycleId } : {}),
        ...(input.baselineRunId ? { baselineRunId: input.baselineRunId } : {}),
        ...(input.evalRunId ? { evalRunId: input.evalRunId } : {}),
        changes: initialChanges,
        refreshStatus: "pending",
        actor: input.actor,
        postChecks: [],
        createdAt: now,
        updatedAt: now,
      };
      this.store.saveRelease(release);

      let applyMeta: unknown;
      try {
        applyMeta = await input.apply();
      } catch (err) {
        let liveAfter: CaptureResult | null = null;
        try {
          liveAfter = this.capture(key);
        } catch {
          liveAfter = null;
        }
        const unchanged = liveAfter ? snapshotsEqual(liveAfter.snapshot, before.snapshot) : false;
        release = {
          ...release,
          status: unchanged ? "failed" : "recovery_required",
          error: errorText(err),
          updatedAt: this.now(),
        };
        this.store.saveRelease(release);
        throw err;
      }

      const after = this.capture(key);
      const expectedMatches = snapshotsEqual(after.snapshot, input.expectedAfter);
      if (!expectedMatches) {
        release = {
          ...release,
          status: "recovery_required",
          error: "写后回读与预期不一致，需人工恢复",
          updatedAt: this.now(),
        };
        this.store.saveRelease(release);
        throw new RuntimeError("INVALID_STATE", "发布写后回读与预期不一致，已标记待恢复");
      }
      const afterSnapshotRef = this.saveSnapshotFromCapture(key, after);
      const afterRevision: ResourceRevision = this.store.saveRevision({
        schemaVersion: 1,
        id: `rev_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
        resourceKey: key,
        parentRevisionId: head.id,
        createdAt: this.now(),
        actor: input.actor,
        source: { ...input.source, releaseId, operationId: requestId },
        contentDigest: after.contentDigest,
        exists: after.snapshot.exists,
        snapshotRef: afterSnapshotRef,
        dependencyDigest: after.dependencyDigest,
      });
      this.store.saveHead(key, afterRevision.id, this.now());
      release = {
        ...release,
        status: "applied",
        afterRevisionId: afterRevision.id,
        changes: diffResourceSnapshots(before.snapshot, after.snapshot).changes,
        updatedAt: this.now(),
      };
      this.store.saveRelease(release);

      try {
        if (input.refresh) await input.refresh();
        else await this.defaultRefresh(key);
        release = { ...release, status: "committed", refreshStatus: "ok", committedAt: this.now(), updatedAt: this.now() };
      } catch (err) {
        release = {
          ...release,
          status: "refresh_pending",
          refreshStatus: "pending",
          refreshError: errorText(err),
          updatedAt: this.now(),
        };
        this.store.saveRelease(release);
        const result: ReleaseResult = { release, revision: afterRevision, ...(applyMeta !== undefined ? { meta: applyMeta } : {}) };
        this.store.saveRequest({ schemaVersion: 1, requestId, scope, payloadDigest, releaseId, revisionId: afterRevision.id, result, createdAt: this.now() });
        return result;
      }
      this.store.saveRelease(release);
      const result: ReleaseResult = { release, revision: afterRevision, ...(applyMeta !== undefined ? { meta: applyMeta } : {}) };
      this.store.saveRequest({ schemaVersion: 1, requestId, scope, payloadDigest, releaseId, revisionId: afterRevision.id, result, createdAt: this.now() });
      return result;
    }
  }

  // ------------------------- read / history / diff -----------------------

  liveDigest(key: ResourceKey): { contentDigest: string; dependencyDigest: string } | null {
    try {
      const capture = this.capture(key);
      return { contentDigest: capture.contentDigest, dependencyDigest: capture.dependencyDigest };
    } catch {
      return null;
    }
  }

  private revisionView(revision: ResourceRevision, live: { contentDigest: string; dependencyDigest: string } | null, headId: string | null, releases: Release[]): ResourceRevisionView {
    const isHead = headId === revision.id;
    const externalChange = isHead && live !== null
      ? live.contentDigest !== revision.contentDigest || live.dependencyDigest !== revision.dependencyDigest
      : false;
    let rolledBackByReleaseId: string | null = null;
    for (const release of releases) {
      if (release.action !== "rollback" || !release.revertsReleaseId) continue;
      const original = releases.find((item) => item.id === release.revertsReleaseId);
      if (original?.afterRevisionId === revision.id) {
        rolledBackByReleaseId = release.id;
        break;
      }
    }
    return { ...revision, isHead, liveDigest: live?.contentDigest ?? null, externalChange: revision.externalChange === true || externalChange, rolledBackByReleaseId };
  }

  listRevisions(filter: { scenarioId?: string; target?: ResourceKey["target"] } = {}): ResourceRevisionView[] {
    const revisions = this.store.listRevisions();
    const releases = this.store.listReleases();
    const liveCache = new Map<string, { contentDigest: string; dependencyDigest: string } | null>();
    const headCache = new Map<string, string | null>();
    const viewed = revisions
      .filter((revision) => !filter.target || revision.resourceKey.target === filter.target)
      .filter((revision) => {
        if (!filter.scenarioId) return true;
        const key = revision.resourceKey;
        if (key.scenarioId === filter.scenarioId) return true;
        if (key.scenarioId) return false;
        const snapshot = this.store.getSnapshot(revision.snapshotRef);
        return snapshot?.metadata?.affectedScenarios?.includes(filter.scenarioId) ?? false;
      })
      .map((revision) => {
        const keyHash = resourceKeyHash(revision.resourceKey);
        if (!liveCache.has(keyHash)) liveCache.set(keyHash, this.liveDigest(revision.resourceKey));
        if (!headCache.has(keyHash)) {
          try {
            headCache.set(keyHash, this.store.getHead(revision.resourceKey)?.id ?? null);
          } catch {
            headCache.set(keyHash, null);
          }
        }
        return this.revisionView(revision, liveCache.get(keyHash) ?? null, headCache.get(keyHash) ?? null, releases);
      });
    return viewed.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  listReleases(filter: { scenarioId?: string; target?: ResourceKey["target"]; cursor?: string; limit?: number } = {}): ReleaseList {
    const limit = filter.limit === undefined ? 20 : Math.floor(filter.limit);
    if (!Number.isFinite(limit) || limit < 1 || limit > 50) throw new RuntimeError("INVALID_COMMAND", "分页大小需在 1-50 之间");
    let cursorKey: { createdAt: number; id: string } | null = null;
    if (filter.cursor) {
      try {
        const raw = JSON.parse(Buffer.from(filter.cursor, "base64url").toString("utf8")) as unknown;
        if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== "number" || typeof raw[1] !== "string") throw new Error("bad cursor");
        cursorKey = { createdAt: raw[0], id: raw[1] };
      } catch {
        throw new RuntimeError("INVALID_COMMAND", "cursor 无效");
      }
    }
    const releases = this.store
      .listReleases()
      .filter((release) => !filter.target || release.resourceKey.target === filter.target)
      .filter((release) => {
        if (!filter.scenarioId) return true;
        const key = release.resourceKey;
        if (key.scenarioId === filter.scenarioId) return true;
        if (key.scenarioId) return false;
        const refs = [release.beforeSnapshotRef, release.expectedAfterSnapshotRef].filter(Boolean) as string[];
        return refs.some((ref) => this.store.getSnapshot(ref)?.metadata?.affectedScenarios?.includes(filter.scenarioId!) ?? false);
      })
      .filter((release) => !cursorKey || release.createdAt < cursorKey.createdAt || (release.createdAt === cursorKey.createdAt && release.id > cursorKey.id));
    const page = releases.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = releases.length > limit && last
      ? Buffer.from(JSON.stringify([last.createdAt, last.id]), "utf8").toString("base64url")
      : null;
    return { items: page, nextCursor };
  }

  private liveCompare(key: ResourceKey, revision: ResourceRevision): { liveDigest: string | null; externalChange: boolean } {
    const live = this.liveDigest(key);
    return {
      liveDigest: live?.contentDigest ?? null,
      externalChange: live !== null && (live.contentDigest !== revision.contentDigest || live.dependencyDigest !== revision.dependencyDigest),
    };
  }

  releaseDetail(id: string): ReleaseDetailView {
    const release = this.store.getRelease(id);
    if (!release) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${id}`);
    const beforeRevision = release.beforeRevisionId ? this.store.getRevision(release.beforeRevisionId) : null;
    const afterRevision = release.afterRevisionId ? this.store.getRevision(release.afterRevisionId) : null;
    const head = this.store.getHead(release.resourceKey);
    const live = this.liveDigest(release.resourceKey);
    return {
      release,
      before: { revision: beforeRevision, snapshot: release.beforeSnapshotRef ? this.store.getSnapshot(release.beforeSnapshotRef) : null },
      after: { revision: afterRevision, snapshot: release.expectedAfterSnapshotRef ? this.store.getSnapshot(release.expectedAfterSnapshotRef) : null },
      headRevisionId: head?.id ?? null,
      liveDigest: live?.contentDigest ?? null,
      externalChange: live !== null && head !== null && (live.contentDigest !== head.contentDigest || live.dependencyDigest !== head.dependencyDigest),
    };
  }

  diffRelease(releaseId: string, against: string): ReleaseDiff {
    const release = this.store.getRelease(releaseId);
    if (!release) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
    if (!release.afterRevisionId) throw new RuntimeError("INVALID_STATE", "该发布尚未应用到资源，无法比较");
    const toRevision = this.store.getRevision(release.afterRevisionId);
    if (!toRevision) throw new RuntimeError("INVALID_STATE", "发布目标修订缺失");
    let fromRevision: ResourceRevision | null = this.store.getRevision(against);
    let fromReleaseId: string | null = null;
    if (fromRevision) {
      fromReleaseId = null;
    } else {
      const otherRelease = this.store.getRelease(against);
      if (!otherRelease) throw new RuntimeError("NOT_FOUND", `对照版本不存在：${against}`);
      if (!otherRelease.afterRevisionId) throw new RuntimeError("INVALID_STATE", "对照发布尚无已应用修订");
      fromRevision = this.store.getRevision(otherRelease.afterRevisionId);
      fromReleaseId = otherRelease.id;
    }
    if (!fromRevision) throw new RuntimeError("INVALID_STATE", "对照修订缺失");
    if (canonicalJson(fromRevision.resourceKey) !== canonicalJson(toRevision.resourceKey)) {
      throw new RuntimeError("INVALID_COMMAND", "只能比较同一资源键的两个版本");
    }
    if (canonicalJson(release.resourceKey) !== canonicalJson(toRevision.resourceKey)) {
      throw new RuntimeError("INVALID_COMMAND", "发布与修订的资源键不一致");
    }
    const fromSnapshot = this.store.getSnapshot(fromRevision.snapshotRef);
    const toSnapshot = this.store.getSnapshot(toRevision.snapshotRef);
    if (!fromSnapshot || !toSnapshot) {
      return {
        resourceKey: toRevision.resourceKey,
        from: { revisionId: fromRevision.id, releaseId: fromReleaseId, digest: fromRevision.contentDigest, exists: fromRevision.exists, createdAt: fromRevision.createdAt },
        to: { revisionId: toRevision.id, releaseId: release.id, digest: toRevision.contentDigest, exists: toRevision.exists, createdAt: toRevision.createdAt },
        comparable: false,
        reason: "快照缺失或旧提案仅有 previousContent，不可作完整比较",
        changes: [],
        impact: { affectedScenarios: [], filesRemoved: [], filesAdded: [], filesChanged: [], whitelistDelta: null },
      };
    }
    const diff = diffResourceSnapshots(fromSnapshot, toSnapshot);
    return {
      resourceKey: toRevision.resourceKey,
      from: { revisionId: fromRevision.id, releaseId: fromReleaseId, digest: fromRevision.contentDigest, exists: fromRevision.exists, createdAt: fromRevision.createdAt },
      to: { revisionId: toRevision.id, releaseId: release.id, digest: toRevision.contentDigest, exists: toRevision.exists, createdAt: toRevision.createdAt },
      comparable: true,
      changes: diff.changes,
      impact: {
        affectedScenarios: diff.impact.affectedScenarios,
        filesRemoved: diff.impact.filesRemoved,
        filesAdded: diff.impact.filesAdded,
        filesChanged: diff.impact.filesChanged,
        whitelistDelta: diff.impact.whitelistDelta,
      },
    };
  }

  // ------------------------------- rollback -------------------------------

  rollbackPreview(releaseId: string): RollbackPreview {
    const release = this.store.getRelease(releaseId);
    if (!release) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
    const key = release.resourceKey;
    const head = this.store.getHead(key);
    if (!head) throw new RuntimeError("INVALID_STATE", "资源尚无版本头，无法回滚");
    const reasons: string[] = [];
    if (!release.afterRevisionId || release.afterRevisionId !== head.id) {
      reasons.push("仅当前头发布可直接回滚到其直接前态；更早版本请逐次审阅或走新提案与完整评测");
    }
    if (release.status !== "committed" && release.status !== "refresh_pending" && release.status !== "applied") {
      reasons.push(`发布状态为 ${release.status}，不可回滚`);
    }
    const targetSnapshotRef = release.beforeSnapshotRef;
    const targetSnapshot = targetSnapshotRef ? this.store.getSnapshot(targetSnapshotRef) : null;
    if (!targetSnapshot) reasons.push("缺少完整回滚快照（旧提案仅有 previousContent 不足以安全回滚）");
    const headSnapshot = this.store.getSnapshot(head.snapshotRef);
    const live = this.capture(key);
    if (!headSnapshot) {
      reasons.push("当前头快照缺失");
    } else if (live.contentDigest !== head.contentDigest || live.dependencyDigest !== head.dependencyDigest) {
      reasons.push("资源存在外部编辑，实况与版本头不一致，请先重新建立基准或人工核对");
    }
    const targetRevision = release.beforeRevisionId ? this.store.getRevision(release.beforeRevisionId) : null;
    const targetRevisionId = targetRevision?.id ?? `snapshot:${targetSnapshotRef ?? "missing"}`;
    const targetDigest = targetSnapshot ? snapshotContentDigest(targetSnapshot) : "";
    const impactBase = headSnapshot && targetSnapshot
      ? snapshotImpact(headSnapshot, targetSnapshot)
      : { affectedScenarios: [], filesRemoved: [], filesAdded: [], filesChanged: [], whitelistDelta: null };
    const recoverable = reasons.length === 0 && Boolean(targetSnapshot && headSnapshot);
    const token = `rbp_${crypto.randomUUID().replace(/-/g, "")}`;
    const expiresAt = this.now() + ROLLBACK_PREVIEW_TTL_MS;
    if (recoverable && targetSnapshot) {
      this.previews.set(token, {
        token,
        releaseId,
        headRevisionId: head.id,
        liveDigest: live.contentDigest,
        resourceKeyHash: resourceKeyHash(key),
        targetRevisionId,
        targetSnapshotRef: targetSnapshotRef!,
        targetSnapshot,
        expiresAt,
      });
    }
    return {
      releaseId,
      targetRevisionId,
      currentRevisionId: head.id,
      resourceKey: key,
      currentDigest: head.contentDigest,
      targetDigest,
      impact: {
        affectedScenarios: impactBase.affectedScenarios,
        filesToRemove: impactBase.filesRemoved,
        filesToRestore: [...new Set([...impactBase.filesAdded, ...impactBase.filesChanged])].sort(),
        whitelistDelta: impactBase.whitelistDelta,
      },
      recoverable,
      unrecoverableReasons: reasons,
      confirmationToken: token,
      expiresAt,
      createdAt: this.now(),
    };
  }

  async rollbackRelease(releaseId: string, input: RollbackInput): Promise<ReleaseResult> {
    const original = this.store.getRelease(releaseId);
    if (!original) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
    const key = original.resourceKey;
    const lockKey = resourceKeyHash(key);
    const targetRecord = original.beforeSnapshotRef ? this.store.getSnapshotRecord(original.beforeSnapshotRef) : null;
    if (!targetRecord) throw new RuntimeError("INVALID_STATE", "缺少完整回滚快照，无法回滚");
    const targetSnapshot = targetRecord.snapshot;
    return await this.withLock(lockKey, async () => {
      const result = await this.performReleaseLocked({
        requestId: input.requestId,
        action: "rollback",
        resourceKey: key,
        expectedAfter: targetSnapshot,
        source: { kind: "rollback" },
        actor: { role: "user", id: "platform" },
        revertsReleaseId: original.id,
        precondition: () => {
          const release = this.store.getRelease(releaseId);
          if (!release) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
          const preview = this.previews.get(input.confirmationToken);
          if (!preview || preview.releaseId !== releaseId || preview.resourceKeyHash !== lockKey) {
            throw new RuntimeError("INVALID_STATE", "回滚确认标识无效或已使用，请重新预览");
          }
          if (preview.expiresAt < this.now()) {
            this.previews.delete(input.confirmationToken);
            throw new RuntimeError("INVALID_STATE", "回滚预览已过期，请重新预览");
          }
          const head = this.store.getHead(key);
          if (!head || head.id !== input.expectedHeadRevisionId || head.id !== preview.headRevisionId) {
            throw new RuntimeError("INVALID_STATE", "版本头已变化，请重新预览后再确认回滚");
          }
          const live = this.capture(key);
          if (live.contentDigest !== preview.liveDigest || live.contentDigest !== head.contentDigest || live.dependencyDigest !== head.dependencyDigest) {
            throw new RuntimeError("INVALID_STATE", "资源实况已变化（外部编辑或并发写入），请重新预览");
          }
          if (!release.afterRevisionId || release.afterRevisionId !== head.id) {
            throw new RuntimeError("INVALID_STATE", "仅当前头发布可直接回滚");
          }
        },
        ...(original.proposalId ? { proposalId: original.proposalId } : {}),
        ...(original.cycleId ? { cycleId: original.cycleId } : {}),
        ...(original.baselineRunId ? { baselineRunId: original.baselineRunId } : {}),
        ...(original.evalRunId ? { evalRunId: original.evalRunId } : {}),
        apply: () => {
          const head = this.store.getHead(key);
          const headSnapshot = head ? this.store.getSnapshot(head.snapshotRef) : null;
          this.applySnapshot(key, targetSnapshot, targetRecord.contents, headSnapshot);
        },
      }, key);
      this.previews.delete(input.confirmationToken);
      return result;
    });
  }

  async retryRefresh(releaseId: string): Promise<Release> {
    const release = this.store.getRelease(releaseId);
    if (!release) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
    if (release.status !== "refresh_pending" && release.status !== "applied") return release;
    return await this.withLock(resourceKeyHash(release.resourceKey), async () => {
      const latest = this.store.getRelease(releaseId);
      if (!latest) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
      if (latest.status !== "refresh_pending" && latest.status !== "applied") return latest;
      try {
        await this.defaultRefresh(latest.resourceKey);
        const committed: Release = {
          ...latest,
          status: "committed",
          refreshStatus: "ok",
          refreshError: undefined,
          committedAt: this.now(),
          updatedAt: this.now(),
        };
        delete committed.refreshError;
        return this.store.saveRelease(committed);
      } catch (err) {
        const pending: Release = {
          ...latest,
          status: "refresh_pending",
          refreshStatus: "pending",
          refreshError: errorText(err),
          updatedAt: this.now(),
        };
        return this.store.saveRelease(pending);
      }
    });
  }

  async adoptExternal(keyInput: ResourceKey, requestId: string, actor: ResourceRevisionActor = { role: "user", id: "platform" }): Promise<ReleaseResult> {
    const key = normalizeResourceKey(keyInput);
    const live = this.capture(key);
    return await this.performRelease({
      requestId,
      action: "external_adopt",
      resourceKey: key,
      expectedAfter: live.snapshot,
      source: { kind: "external_adopt" },
      actor,
      apply: () => undefined,
    });
  }

  // ------------------------------ recovery -------------------------------

  recoverOnStartup(): { recovered: number; aborted: number; recoveryRequired: number; refreshPending: number } {
    let recovered = 0;
    let aborted = 0;
    let recoveryRequired = 0;
    let refreshPending = 0;
    const releases = this.store.listReleases().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const release of releases) {
      if (release.status === "prepared") {
        const key = release.resourceKey;
        let live: CaptureResult;
        try {
          live = this.capture(key);
        } catch {
          const blocked: Release = { ...release, status: "recovery_required", error: "启动恢复无法读取资源实况", updatedAt: this.now() };
          this.store.saveRelease(blocked);
          recoveryRequired += 1;
          continue;
        }
        const beforeSnapshot = release.beforeSnapshotRef ? this.store.getSnapshot(release.beforeSnapshotRef) : null;
        const expectedSnapshot = release.expectedAfterSnapshotRef ? this.store.getSnapshot(release.expectedAfterSnapshotRef) : null;
        if (beforeSnapshot && snapshotsEqual(live.snapshot, beforeSnapshot)) {
          const abortedRelease: Release = { ...release, status: "aborted", error: "未执行：启动恢复确认写入前状态", updatedAt: this.now() };
          this.store.saveRelease(abortedRelease);
          aborted += 1;
          continue;
        }
        if (expectedSnapshot && snapshotsEqual(live.snapshot, expectedSnapshot)) {
          // All files already match after: idempotently fill snapshot/revision/head/release references.
          const afterSnapshotRef = this.saveSnapshotFromCapture(key, live);
          const beforeRevision = release.beforeRevisionId ? this.store.getRevision(release.beforeRevisionId) : null;
          const afterRevision = this.store.saveRevision({
            schemaVersion: 1,
            id: `rev_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
            resourceKey: key,
            parentRevisionId: beforeRevision?.id ?? null,
            createdAt: this.now(),
            actor: release.actor,
            source: { kind: release.action === "rollback" ? "rollback" : release.action === "promote" ? "promotion" : "manual_edit", releaseId: release.id, operationId: release.requestId },
            contentDigest: live.contentDigest,
            exists: live.snapshot.exists,
            snapshotRef: afterSnapshotRef,
            dependencyDigest: live.dependencyDigest,
          });
          this.store.saveHead(key, afterRevision.id, this.now());
          const committed: Release = {
            ...release,
            status: "committed",
            afterRevisionId: afterRevision.id,
            changes: beforeSnapshot ? diffResourceSnapshots(beforeSnapshot, live.snapshot).changes : release.changes,
            refreshStatus: "ok",
            committedAt: this.now(),
            updatedAt: this.now(),
          };
          delete committed.error;
          this.store.saveRelease(committed);
          recovered += 1;
          continue;
        }
        const blocked: Release = { ...release, status: "recovery_required", error: "检测到部分写入或未知第三方改动，需要人工恢复", updatedAt: this.now() };
        this.store.saveRelease(blocked);
        recoveryRequired += 1;
        continue;
      }
      if (release.status === "refresh_pending") refreshPending += 1;
      if (release.status === "recovery_required") recoveryRequired += 1;
      if (release.status === "applied" && release.afterRevisionId) {
        const head = this.store.getHead(release.resourceKey);
        if (head?.id !== release.afterRevisionId) {
          this.store.saveHead(release.resourceKey, release.afterRevisionId, this.now());
        }
        const committed: Release = { ...release, status: "committed", refreshStatus: "ok", committedAt: this.now(), updatedAt: this.now() };
        this.store.saveRelease(committed);
        recovered += 1;
      }
    }
    return { recovered, aborted, recoveryRequired, refreshPending };
  }

  usageReport(): VersionUsageReport {
    return this.store.usageReport();
  }

  /** Resource revision ids currently active for a scenario (scenario-scoped keys + global keys). */
  currentRevisionRefs(scenarioId: string | null | undefined): string[] {
    const refs: string[] = [];
    for (const head of this.store.listHeads()) {
      const key = head.resourceKey;
      if (key.scenarioId && scenarioId && key.scenarioId === scenarioId) refs.push(head.revisionId);
      else if (!key.scenarioId) refs.push(head.revisionId);
    }
    return [...new Set(refs)].sort();
  }

  recordLiveRun(
    runId: string,
    refs: string[],
    scenarioId: string | null = null,
    meta?: { durationMs?: number; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } },
  ): void {
    this.store.recordLiveRun(runId, refs, this.now(), scenarioId, meta);
  }

  getLiveRunRefs(runId: string): string[] | null {
    return this.store.getLiveRunRefs(runId);
  }

  /** Durable rollback generation: any rollback affecting the scenario/global resources invalidates older approval evidence. */
  rollbackEpochForScenario(scenarioId: string | null | undefined): number {
    let epoch = 0;
    for (const release of this.store.listReleases()) {
      if (release.action !== "rollback") continue;
      if (release.status === "failed" || release.status === "aborted" || release.status === "prepared") continue;
      const key = release.resourceKey;
      if (!key.scenarioId || (scenarioId && key.scenarioId === scenarioId)) epoch += 1;
    }
    return epoch;
  }

  releasePostChecks(releaseId: string): ReleasePostCheck[] {
    return this.store.getRelease(releaseId)?.postChecks ?? [];
  }

  saveReleasePostCheck(releaseId: string, postCheck: ReleasePostCheck): Release {
    const release = this.store.getRelease(releaseId);
    if (!release) throw new RuntimeError("NOT_FOUND", `发布记录不存在：${releaseId}`);
    const existing = release.postChecks ?? [];
    const next = existing.some((item) => item.id === postCheck.id)
      ? existing.map((item) => (item.id === postCheck.id ? postCheck : item))
      : [...existing, postCheck];
    return this.store.saveRelease({ ...release, postChecks: next, updatedAt: this.now() });
  }
}
