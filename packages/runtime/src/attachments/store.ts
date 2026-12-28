// ---------------------------------------------------------------------------
// Image attachment store (multimodal input): content-addressed files under
// $AGENT_HOME/attachments/<sha256>.<ext>. Uploaded images, OpenAI data URLs
// and images persisted inside pi session JSONL all resolve to the same ids.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, type AttachmentInfo, type ImageMimeType } from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";

const MIME_EXT: Record<ImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const MAX_IMAGE_MB = Math.floor(MAX_IMAGE_BYTES / (1024 * 1024));

export interface StoredAttachment {
  data: Buffer;
  mimeType: ImageMimeType;
  size: number;
}

export function normalizeImageMime(mimeType: string | undefined): string | undefined {
  const base = mimeType?.split(";")[0]?.trim().toLowerCase();
  if (!base) return undefined;
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

/** Sniff the image format from magic bytes; returns null for anything that is not PNG/JPEG/GIF/WebP. */
export function sniffImageMime(bytes: Buffer): ImageMimeType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const sig = bytes.toString("ascii", 0, 6);
    if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

/** Decode raw base64 or a `data:<mime>;base64,...` URL into validated image bytes. */
export function decodeBase64Image(
  input: string,
  declaredMime?: string,
): { bytes: Buffer; mimeType: ImageMimeType; declaredMime?: string } {
  let data = input.trim();
  let dataUrlMime: string | undefined;
  if (data.startsWith("data:")) {
    const match = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]*)$/i.exec(data);
    if (!match) throw new RuntimeError("INVALID_COMMAND", "无效的图片 data URL");
    dataUrlMime = match[1] || undefined;
    data = match[2] ?? "";
  }
  const clean = data.replace(/\s+/g, "");
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new RuntimeError("INVALID_COMMAND", "图片数据不是有效的 base64");
  }
  const bytes = Buffer.from(clean, "base64");
  if (bytes.length === 0) throw new RuntimeError("INVALID_COMMAND", "图片内容为空");
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new RuntimeError("INVALID_COMMAND", `图片大小不能超过 ${MAX_IMAGE_MB}MB`);
  }
  const declared = normalizeImageMime(declaredMime ?? dataUrlMime);
  if (declared && !(IMAGE_MIME_TYPES as readonly string[]).includes(declared)) {
    throw new RuntimeError("INVALID_COMMAND", "仅支持 PNG、JPEG、GIF、WebP 图片");
  }
  const mimeType = sniffImageMime(bytes);
  if (!mimeType) {
    throw new RuntimeError("INVALID_COMMAND", "仅支持 PNG、JPEG、GIF、WebP 图片");
  }
  return { bytes, mimeType, ...(declared ? { declaredMime: declared } : {}) };
}

/** Stable content-addressed id for raw image bytes (same hash used for session JSONL image blocks). */
export function attachmentIdForBytes(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export class AttachmentStore {
  private readonly known = new Set<string>();

  constructor(private readonly root: string) {}

  private filePath(id: string, mimeType: ImageMimeType): string {
    return path.join(this.root, `${id}.${MIME_EXT[mimeType]}`);
  }

  async saveBase64(input: string, mimeType?: string, name?: string): Promise<AttachmentInfo> {
    const { bytes, mimeType: detected } = decodeBase64Image(input, mimeType);
    return this.saveBytes(bytes, detected, name);
  }

  async saveBytes(bytes: Buffer, mimeType: ImageMimeType, name?: string): Promise<AttachmentInfo> {
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new RuntimeError("INVALID_COMMAND", `图片大小不能超过 ${MAX_IMAGE_MB}MB`);
    }
    const id = attachmentIdForBytes(bytes);
    const file = this.filePath(id, mimeType);
    if (!this.known.has(id)) {
      let exists = false;
      try {
        await access(file);
        exists = true;
      } catch {
        exists = false;
      }
      if (!exists) {
        await mkdir(this.root, { recursive: true });
        const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
        await writeFile(tmp, bytes);
        await rename(tmp, file);
      }
      this.known.add(id);
    }
    return { id, mimeType, size: bytes.length, ...(name ? { name } : {}) };
  }

  /** Persist an image read from a session log (idempotent) and return its attachment id. */
  async ensureBase64(data: string, mimeType?: string): Promise<string> {
    const info = await this.saveBase64(data, mimeType);
    return info.id;
  }

  async read(id: string): Promise<StoredAttachment> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new RuntimeError("NOT_FOUND", `附件不存在：${id}`);
    for (const mimeType of IMAGE_MIME_TYPES) {
      try {
        const data = await readFile(this.filePath(id, mimeType));
        return { data, mimeType, size: data.length };
      } catch {
        // try the next extension
      }
    }
    throw new RuntimeError("NOT_FOUND", `附件不存在：${id}`);
  }
}
