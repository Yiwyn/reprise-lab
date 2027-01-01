import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { FEEDBACK_RUN_ENTRY_CUSTOM_TYPE } from "@reprise-lab/protocol";
import type { ContentBlock, SessionEntryMeta, SessionEntryView, Usage } from "@reprise-lab/protocol";

/** Inline image extracted from a pi session log (base64) for persistence into the attachment store. */
export interface ParsedEntryImage {
  attachmentId: string;
  mimeType: string;
  data: string;
}

export function normalizeUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  let cost: number | undefined;
  if (typeof u.cost === "number") cost = u.cost;
  else if (u.cost && typeof u.cost === "object") {
    const total = (u.cost as Record<string, unknown>).total;
    if (typeof total === "number") cost = total;
  }
  return {
    input: num(u.input),
    output: num(u.output),
    cacheRead: num(u.cacheRead),
    cacheWrite: num(u.cacheWrite),
    totalTokens: num(u.totalTokens) ?? num(u.total),
    cost,
  };
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string") return p.text;
        if (p.type === "image") return "[image]";
      }
      return "";
    })
    .filter((s) => s.length > 0)
    .join("\n");
}

function mapAssistantBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) {
    const text = extractText(content);
    return text ? [{ type: "text", text }] : [];
  }
  const blocks: ContentBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    if (b.type === "thinking") {
      const thinking = typeof b.thinking === "string" ? b.thinking : "";
      if (thinking) blocks.push({ type: "thinking", thinking });
    } else if (b.type === "text") {
      const text = typeof b.text === "string" ? b.text : "";
      if (text) blocks.push({ type: "text", text });
    } else if (b.type === "toolCall") {
      blocks.push({
        type: "tool_call",
        id: String(b.id ?? ""),
        name: String(b.name ?? ""),
        arguments: b.arguments ?? {},
      });
    }
  }
  return blocks;
}

/**
 * Normalize the pi session JSONL into UI-facing SessionEntryView values.
 * Linear file order is sufficient for M1 (no branching yet).
 */
export async function readSessionEntriesFile(
  filePath: string,
  onImage?: (image: ParsedEntryImage) => void | Promise<void>,
): Promise<SessionEntryView[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return [];
  }
  const images = new Map<string, ParsedEntryImage>();
  const views = parseSessionEntriesJsonl(raw, (img) => {
    if (!images.has(img.attachmentId)) images.set(img.attachmentId, img);
  });
  if (onImage) {
    for (const img of images.values()) {
      await onImage(img);
    }
  }
  return views;
}

export function parseSessionEntriesJsonl(
  raw: string,
  onImage?: (image: ParsedEntryImage) => void,
): SessionEntryView[] {
  const records: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      // skip malformed lines
    }
  }
  // Persisted run mappings may appear after the assistant entry they annotate.
  const runByEntryId = new Map<string, string>();
  for (const entry of records) {
    if (entry.type !== "custom" || entry.customType !== FEEDBACK_RUN_ENTRY_CUSTOM_TYPE) continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (data && typeof data.runId === "string" && data.runId && typeof data.entryId === "string" && data.entryId) {
      runByEntryId.set(data.entryId, data.runId);
    }
  }
  const out: SessionEntryView[] = [];
  for (const entry of records) {
    const view = toEntryView(entry, onImage);
    if (!view) continue;
    if (view.author === "assistant") {
      const runId = runByEntryId.get(view.id);
      if (runId) view.runId = runId;
    }
    out.push(view);
  }
  return out;
}

/** Build user-facing blocks from a session user message (text + inline images). */
function userBlocks(content: unknown, onImage?: (image: ParsedEntryImage) => void): ContentBlock[] {
  if (typeof content === "string") {
    const text = displayUserText(content);
    return text ? [{ type: "text", text }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: ContentBlock[] = [];
  let hasImage = false;
  for (const raw of content) {
    if (typeof raw === "string") {
      const text = displayUserText(raw);
      if (text) blocks.push({ type: "text", text });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const part = raw as Record<string, unknown>;
    if (part.type === "text" && typeof part.text === "string") {
      const text = displayUserText(part.text);
      if (text) blocks.push({ type: "text", text });
    } else if (part.type === "image" && typeof part.data === "string") {
      const bytes = Buffer.from(part.data, "base64");
      if (bytes.length === 0) continue;
      const attachmentId = crypto.createHash("sha256").update(bytes).digest("hex");
      const mimeType = typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image/png";
      onImage?.({ attachmentId, mimeType, data: part.data });
      blocks.push({ type: "image", attachmentId, mimeType });
      hasImage = true;
    }
  }
  // Image-only turns carry a whitespace placeholder text for providers; keep the transcript clean.
  return hasImage ? blocks.filter((b) => b.type !== "text" || b.text.trim().length > 0) : blocks;
}

/** Show SDK-expanded `/skill:name` user blocks compactly in transcripts. */
function displayUserText(text: string): string {
  if (!text.startsWith("<skill name=")) return text;
  const m = /^<skill name="([^"]+)"[^>]*>[\s\S]*?<\/skill>([\s\S]*)$/.exec(text);
  if (!m) return text;
  const rest = m[2].trim();
  return rest ? `/skill:${m[1]} ${rest}` : `/skill:${m[1]}`;
}

function toEntryView(
  entry: Record<string, unknown>,
  onImage?: (image: ParsedEntryImage) => void,
): SessionEntryView | null {
  const type = entry.type;
  const id = typeof entry.id === "string" ? entry.id : null;
  if (!id) return null;
  const parentId = typeof entry.parentId === "string" ? entry.parentId : null;
  const entryTs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : 0;

  if (type === "compaction") {
    const summary = typeof entry.summary === "string" ? entry.summary : "";
    return {
      id,
      parentId,
      ts: Number.isFinite(entryTs) ? entryTs : 0,
      author: "summary",
      blocks: [{ type: "summary", summary }],
    };
  }

  if (type !== "message") return null;
  const msg = entry.message as Record<string, unknown> | undefined;
  if (!msg) return null;
  const role = msg.role;
  const ts = typeof msg.timestamp === "number" ? msg.timestamp : Number.isFinite(entryTs) ? entryTs : 0;

  if (role === "user") {
    return { id, parentId, ts, author: "user", blocks: userBlocks(msg.content, onImage) };
  }

  if (role === "assistant") {
    const blocks = mapAssistantBlocks(msg.content);
    const meta: SessionEntryMeta = {
      model: typeof msg.model === "string" ? msg.model : undefined,
      provider: typeof msg.provider === "string" ? msg.provider : undefined,
      usage: normalizeUsage(msg.usage),
      stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
      durationMs: typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) ? msg.durationMs : undefined,
    };
    if (blocks.length === 0) return null;
    return { id, parentId, ts, author: "assistant", blocks, meta };
  }

  if (role === "toolResult") {
    const contentText = extractText(msg.content);
    const toolCallId = String(msg.toolCallId ?? "");
    const toolName = String(msg.toolName ?? "");
    const isError = Boolean(msg.isError);
    const durationMs = typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) ? msg.durationMs : undefined;
    return {
      id,
      parentId,
      ts,
      author: "tool",
      blocks: [{ type: "tool_result", toolCallId, toolName, content: contentText, isError, durationMs }],
      meta: { toolName, toolCallId, isError, durationMs },
    };
  }

  return null;
}

export function titleFromEntries(entries: SessionEntryView[]): string | null {
  for (const e of entries) {
    if (e.author !== "user") continue;
    const text = e.blocks
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text;
    if (e.blocks.some((b) => b.type === "image")) return "[图片]";
  }
  return null;
}
