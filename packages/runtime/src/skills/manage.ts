// Pure helpers for page-side skill management and drag-and-drop uploads (ADR-018).
// Filesystem writes happen in the kernel adapter; everything here is deterministic and unit tested.
import path from "node:path";
import { SKILL_NAME_PATTERN, type UploadSkillsInput } from "@reprise-lab/protocol";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
export const MAX_SKILL_UPLOAD_FILES = 100;
export const MAX_SKILL_UPLOAD_FILE_BYTES = 256 * 1024;
export const MAX_SKILL_UPLOAD_TOTAL_BYTES = 2 * 1024 * 1024;

export function isValidSkillName(name: string): boolean {
  return name.length <= 64 && SKILL_NAME_PATTERN.test(name);
}

export interface SkillFrontmatterInfo {
  /** null when the frontmatter has no name (the SDK falls back to the parent directory name). */
  name: string | null;
  description: string;
}

/** Parse and validate the frontmatter of a SKILL.md document. Throws an Error with a user-facing message. */
export function parseSkillMarkdown(content: string): SkillFrontmatterInfo {
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = parseFrontmatter(content).frontmatter as Record<string, unknown>;
  } catch (err) {
    throw new Error(`SKILL.md frontmatter 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    throw new Error("SKILL.md frontmatter 必须是 YAML 对象");
  }
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) throw new Error("SKILL.md 的 frontmatter 缺少 description");
  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    throw new Error(`SKILL.md 的 description 不能超过 ${MAX_SKILL_DESCRIPTION_LENGTH} 个字符`);
  }
  const rawName = frontmatter.name;
  let name: string | null = null;
  if (rawName !== undefined && rawName !== null && String(rawName).trim() !== "") {
    name = String(rawName).trim();
    if (!isValidSkillName(name)) {
      throw new Error(`技能名 "${name}" 不合法：仅支持小写字母、数字与连字符，且不能以连字符开头/结尾或连续出现连字符（≤64 字符）`);
    }
  }
  return { name, description };
}

/** Build a SKILL.md document from the create form (frontmatter generated from name + description). */
export function buildSkillMarkdown(name: string, description: string, body?: string): string {
  const trimmed = (body ?? "").replace(/\r\n/g, "\n").trim();
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description.trim())}\n---\n${trimmed ? `\n${trimmed}\n` : ""}`;
}

function normalizeUploadPath(raw: string): string | null {
  const replaced = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^(\.\/)+/, "");
  const segments = replaced.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) return null;
  if (segments.some((s) => s === "..")) throw new Error(`上传路径不合法（不允许 ..）：${raw}`);
  // Skip OS metadata, hidden files/dirs and dependency folders.
  if (segments.some((s) => s.startsWith(".") || s === "__MACOSX" || s === "node_modules")) return null;
  return segments.join("/");
}

export interface DecodedSkillFile {
  /** Normalized POSIX relative path. */
  path: string;
  data: Buffer;
}

/** Validate and decode base64 upload payloads, enforcing per-file and per-upload limits. */
export function decodeSkillUpload(input: UploadSkillsInput): DecodedSkillFile[] {
  if (input.files.length > MAX_SKILL_UPLOAD_FILES) {
    throw new Error(`一次最多上传 ${MAX_SKILL_UPLOAD_FILES} 个文件`);
  }
  const out: DecodedSkillFile[] = [];
  let total = 0;
  for (const file of input.files) {
    const cleaned = file.contentBase64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
      throw new Error(`文件内容不是有效的 base64：${file.path}`);
    }
    const data = Buffer.from(cleaned, "base64");
    if (data.length > MAX_SKILL_UPLOAD_FILE_BYTES) {
      throw new Error(`文件过大（单个文件上限 ${MAX_SKILL_UPLOAD_FILE_BYTES / 1024} KB）：${file.path}`);
    }
    total += data.length;
    if (total > MAX_SKILL_UPLOAD_TOTAL_BYTES) {
      throw new Error(`上传内容过大（单次上限 ${MAX_SKILL_UPLOAD_TOTAL_BYTES / 1024 / 1024} MB）`);
    }
    const normalized = normalizeUploadPath(file.path);
    if (normalized) out.push({ path: normalized, data });
  }
  if (out.length === 0) throw new Error("没有可上传的文件");
  return out;
}

export interface SkillUploadGroup {
  /** Skill name (frontmatter name, or folder/file name when the frontmatter has none). */
  name: string;
  /** Files relative to the skill root; always contains "SKILL.md". */
  files: Array<{ path: string; data: Buffer }>;
}

function baseName(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function stripSkillMd(p: string): string {
  // "a/b/SKILL.md" -> "a/b"; "SKILL.md" -> ""
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(0, idx) : "";
}

function groupNameFromDoc(
  doc: Buffer,
  fallback: string | null,
  sourceLabel: string,
): string {
  let info: SkillFrontmatterInfo;
  try {
    info = parseSkillMarkdown(doc.toString("utf8"));
  } catch (err) {
    throw new Error(`${sourceLabel}：${err instanceof Error ? err.message : String(err)}`);
  }
  const name = info.name ?? fallback;
  if (!name) {
    throw new Error(`${sourceLabel}：SKILL.md 缺少 frontmatter name，且无法从文件夹名推断（请拖入技能文件夹，或补充 name）`);
  }
  if (!isValidSkillName(name)) {
    throw new Error(`${sourceLabel}：技能名 "${name}" 不合法（仅支持小写字母、数字与连字符，≤64 字符）`);
  }
  return name;
}

/**
 * Group uploaded files into skills.
 * - Folder drop `my-skill/SKILL.md` (+ supporting files) → one skill rooted at `my-skill/`.
 * - Dropping a parent folder with several skill folders (`foo/SKILL.md`, `bar/SKILL.md`) → one skill each.
 * - Dropping SKILL.md (or supporting files) directly → one skill rooted at the root; the name comes from frontmatter.
 * - Dropping loose `.md` skill files (no SKILL.md anywhere) → one single-file skill per markdown file.
 */
function isIgnoredPath(p: string): boolean {
  return p.split("/").some((s) => s === "" || s.startsWith(".") || s === "__MACOSX" || s === "node_modules");
}

export function planSkillUploads(files: DecodedSkillFile[]): SkillUploadGroup[] {
  for (const file of files) {
    if (file.path.split("/").some((s) => s === "..")) throw new Error(`上传路径不合法（不允许 ..）：${file.path}`);
  }
  files = files.filter((f) => !isIgnoredPath(f.path));
  const anchors = files.filter((f) => baseName(f.path) === "SKILL.md");
  const groups = new Map<string, SkillUploadGroup>();

  const addGroup = (group: SkillUploadGroup, sourceLabel: string) => {
    const existing = groups.get(group.name);
    if (existing) throw new Error(`${sourceLabel}：技能名 "${group.name}" 与其他上传文件重复`);
    groups.set(group.name, group);
  };

  if (anchors.length > 0) {
    const roots = [...new Set(anchors.map((a) => stripSkillMd(a.path)))].sort((a, b) => b.length - a.length);
    for (const root of roots) {
      const anchor = anchors.find((a) => stripSkillMd(a.path) === root)!;
      const folderName = root ? baseName(root) : null;
      const label = root ? `技能文件夹 "${folderName}"` : "SKILL.md";
      const name = groupNameFromDoc(anchor.data, folderName, label);
      const nonEmptyRoots = roots.filter((r) => r !== "");
      const members = files
        .filter((f) => {
          // Each file belongs to the deepest skill root containing it; files outside every root are ignored.
          const owner = nonEmptyRoots.find((r) => f.path === r || f.path.startsWith(`${r}/`));
          return root === "" ? owner === undefined : owner === root;
        })
        .map((f) => ({ path: root === "" ? f.path : f.path.slice(root.length + 1), data: f.data }))
        .filter((f) => f.path.length > 0);
      addGroup({ name, files: members }, label);
    }
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const loose = files.filter((f) => !f.path.includes("/") && f.path.toLowerCase().endsWith(".md"));
  const stray = files.filter((f) => !loose.includes(f));
  if (loose.length === 0) {
    throw new Error("未找到 SKILL.md：请拖入技能文件夹（文件夹内含 SKILL.md）或单个技能 .md 文件");
  }
  if (stray.length > 0) {
    throw new Error("未找到 SKILL.md：请把技能文件夹作为整体拖入（而不是只选文件夹里的部分文件）");
  }
  for (const file of loose) {
    const fileLabel = `技能文件 "${file.path}"`;
    const fallback = file.path.replace(/\.md$/i, "");
    const name = groupNameFromDoc(file.data, fallback, fileLabel);
    addGroup({ name, files: [{ path: "SKILL.md", data: file.data }] }, fileLabel);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Resolve the on-disk path of a skill root inside a skills directory and guard against escapes. */
export function skillDirFor(scopeDir: string, name: string): string {
  const root = path.resolve(scopeDir);
  const dir = path.resolve(root, name);
  if (dir !== path.join(root, name) || path.dirname(dir) !== root) {
    throw new Error(`技能路径不合法：${name}`);
  }
  return dir;
}
