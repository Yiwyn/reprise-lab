// ---------------------------------------------------------------------------
// M7.4 V01/V02 — pure resource snapshot helpers (encoding, digests, diffs).
// ---------------------------------------------------------------------------
import {
  ResourceSnapshotSchema,
  type ReleaseChange,
  type ResourceKey,
  type ResourceSnapshot,
  type ResourceSnapshotFile,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";
import { canonicalJson, sha256Hex } from "./version-store.js";

export function normalizeResourceKey(key: ResourceKey): ResourceKey {
  const target = key.target;
  const scenarioScoped = target === "scenario_system_prompt" || target === "scenario_prompt" || target === "scenario_skill";
  const scenarioId = key.scenarioId?.trim() || undefined;
  if (scenarioScoped && !scenarioId) throw new RuntimeError("INVALID_COMMAND", "场景资源缺少 scenarioId");
  if (!scenarioScoped && scenarioId) throw new RuntimeError("INVALID_COMMAND", "全局资源不能携带 scenarioId");
  const name = (key.name || "").trim();
  if (!name) throw new RuntimeError("INVALID_COMMAND", "资源名称不能为空");
  return {
    target,
    ...(scenarioId ? { scenarioId } : {}),
    ...(target === "global_skill" && key.workspaceId ? { workspaceId: key.workspaceId } : {}),
    name,
  };
}

/** Stable content digest over kind/exists/content/list/files — metadata is tracked separately as dependencyDigest. */
export function snapshotContentDigest(snapshot: ResourceSnapshot): string {
  const parsed = ResourceSnapshotSchema.parse(snapshot);
  const body = {
    kind: parsed.kind,
    exists: parsed.exists,
    ...(parsed.content !== undefined ? { content: parsed.content } : {}),
    ...(parsed.list !== undefined ? { list: parsed.list } : {}),
    ...(parsed.files !== undefined
      ? {
          files: sortedFiles(parsed.files).map((file) => ({
            path: file.path,
            type: file.type,
            ...(file.digest !== undefined ? { digest: file.digest } : {}),
            ...(file.size !== undefined ? { size: file.size } : {}),
          })),
        }
      : {}),
  };
  return sha256Hex(canonicalJson(body));
}

export function snapshotDependencyDigest(snapshot: ResourceSnapshot): string {
  return sha256Hex(canonicalJson(snapshot.metadata ?? {}));
}

export function sortedFiles(files: ResourceSnapshotFile[]): ResourceSnapshotFile[] {
  return [...files].sort((a, b) => a.path.localeCompare(b.path));
}

export function fileMap(snapshot: ResourceSnapshot): Map<string, ResourceSnapshotFile> {
  const map = new Map<string, ResourceSnapshotFile>();
  for (const file of snapshot.files ?? []) map.set(file.path, file);
  return map;
}

export interface SnapshotImpact {
  affectedScenarios: string[];
  filesRemoved: string[];
  filesAdded: string[];
  filesChanged: string[];
  whitelistDelta: { before: string[] | null; after: string[] | null } | null;
}

export function snapshotImpact(before: ResourceSnapshot, after: ResourceSnapshot): SnapshotImpact {
  const beforeFiles = fileMap(before);
  const afterFiles = fileMap(after);
  const filesRemoved: string[] = [];
  const filesAdded: string[] = [];
  const filesChanged: string[] = [];
  for (const [filePath, beforeFile] of beforeFiles) {
    if (beforeFile.type === "dir") continue;
    const afterFile = afterFiles.get(filePath);
    if (!afterFile) filesRemoved.push(filePath);
    else if (afterFile.type !== beforeFile.type || afterFile.digest !== beforeFile.digest) filesChanged.push(filePath);
  }
  for (const [filePath, afterFile] of afterFiles) {
    if (afterFile.type === "dir") continue;
    if (!beforeFiles.has(filePath)) filesAdded.push(filePath);
  }
  filesRemoved.sort();
  filesAdded.sort();
  filesChanged.sort();
  const scenarios = new Set<string>();
  for (const side of [before, after]) {
    if (side.metadata?.scenarioId) scenarios.add(side.metadata.scenarioId);
    for (const scenarioId of side.metadata?.affectedScenarios ?? []) scenarios.add(scenarioId);
  }
  const beforeWhitelist = before.metadata?.whitelist;
  const afterWhitelist = after.metadata?.whitelist;
  const whitelistDelta =
    beforeWhitelist !== undefined && afterWhitelist !== undefined && canonicalJson(beforeWhitelist) !== canonicalJson(afterWhitelist)
      ? { before: beforeWhitelist, after: afterWhitelist }
      : null;
  return { affectedScenarios: [...scenarios].sort(), filesRemoved, filesAdded, filesChanged, whitelistDelta };
}

export function diffResourceSnapshots(before: ResourceSnapshot, after: ResourceSnapshot): { changes: ReleaseChange[]; impact: SnapshotImpact } {
  const changes: ReleaseChange[] = [];
  if (before.kind !== after.kind) changes.push({ path: "kind", before: before.kind, after: after.kind });
  if (before.exists !== after.exists) changes.push({ path: "exists", before: before.exists, after: after.exists });
  if (before.kind === "text" || after.kind === "text") {
    if ((before.content ?? null) !== (after.content ?? null)) {
      changes.push({ path: "content", before: before.content ?? null, after: after.content ?? null });
    }
  }
  if (before.kind === "list" || after.kind === "list") {
    if (canonicalJson(before.list ?? null) !== canonicalJson(after.list ?? null)) {
      changes.push({ path: "list", before: before.list ?? null, after: after.list ?? null });
    }
  }
  const beforeFiles = fileMap(before);
  const afterFiles = fileMap(after);
  const paths = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].sort();
  for (const filePath of paths) {
    const b = beforeFiles.get(filePath);
    const a = afterFiles.get(filePath);
    if (!b && a) {
      changes.push({ path: filePath, before: null, after: { type: a.type, digest: a.digest ?? null, size: a.size ?? null } });
    } else if (b && !a) {
      changes.push({ path: filePath, before: { type: b.type, digest: b.digest ?? null, size: b.size ?? null }, after: null });
    } else if (b && a && (b.type !== a.type || b.digest !== a.digest)) {
      changes.push({
        path: filePath,
        before: { type: b.type, digest: b.digest ?? null, size: b.size ?? null },
        after: { type: a.type, digest: a.digest ?? null, size: a.size ?? null },
      });
    }
  }
  const beforeMeta = before.metadata ?? {};
  const afterMeta = after.metadata ?? {};
  if (canonicalJson(beforeMeta.whitelist ?? null) !== canonicalJson(afterMeta.whitelist ?? null) && (beforeMeta.whitelist !== undefined || afterMeta.whitelist !== undefined)) {
    changes.push({ path: "whitelist", before: beforeMeta.whitelist ?? null, after: afterMeta.whitelist ?? null });
  }
  if ((beforeMeta.inheritedFrom ?? null) !== (afterMeta.inheritedFrom ?? null)) {
    changes.push({ path: "inheritedFrom", before: beforeMeta.inheritedFrom ?? null, after: afterMeta.inheritedFrom ?? null });
  }
  if (canonicalJson(beforeMeta.affectedScenarios ?? []) !== canonicalJson(afterMeta.affectedScenarios ?? [])) {
    changes.push({ path: "affectedScenarios", before: beforeMeta.affectedScenarios ?? [], after: afterMeta.affectedScenarios ?? [] });
  }
  return { changes, impact: snapshotImpact(before, after) };
}

export function snapshotsEqual(a: ResourceSnapshot, b: ResourceSnapshot): boolean {
  return snapshotContentDigest(a) === snapshotContentDigest(b) && snapshotDependencyDigest(a) === snapshotDependencyDigest(b);
}
