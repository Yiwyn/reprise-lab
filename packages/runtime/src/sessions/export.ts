import type { ContentBlock, SessionEntryView, SessionSnapshot } from "@reprise-lab/protocol";

function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const marker = "`".repeat(Math.max(3, longest + 1));
  return `${marker}${lang}\n${text}\n${marker}`;
}

function renderBlocks(block: ContentBlock): string {
  switch (block.type) {
    case "thinking":
      return `<details>\n<summary>思考过程</summary>\n\n${block.thinking}\n\n</details>`;
    case "text":
      return block.text;
    case "image":
      return `![图片附件](attachment:${block.attachmentId})`;
    case "tool_call": {
      let args = "";
      try {
        args = JSON.stringify(block.arguments, null, 2) ?? String(block.arguments);
      } catch {
        args = String(block.arguments);
      }
      return `**工具调用：\`${block.name}\`**\n\n${fence(args, "json")}`;
    }
    case "tool_result":
      return `**工具结果：\`${block.toolName}\`${block.isError ? "（失败）" : ""}**\n\n${fence(block.content)}`;
    case "summary":
      return `**上下文压缩摘要**\n\n${block.summary}`;
    default:
      return "";
  }
}

function entryHeading(entry: SessionEntryView): string {
  switch (entry.author) {
    case "user":
      return "## 用户";
    case "assistant":
      return entry.meta?.model ? `## 助手（${entry.meta.model}）` : "## 助手";
    case "tool":
      return "### 工具";
    case "summary":
      return "## 上下文压缩";
    default:
      return "## 条目";
  }
}

/** Render a session snapshot as a standalone Markdown transcript (used by GET /api/sessions/:id/export?format=md). */
export function renderSessionMarkdown(snapshot: SessionSnapshot): string {
  const { info, entries } = snapshot;
  const lines: string[] = [];
  lines.push(`# ${info.title ?? "未命名会话"}`, "");
  lines.push(`- 会话 ID：\`${info.id}\``);
  if (info.model) lines.push(`- 当前模型：\`${info.model}\``);
  lines.push(`- 创建时间：${new Date(info.createdAt).toISOString()}`);
  lines.push(`- 更新时间：${new Date(info.updatedAt).toISOString()}`);
  lines.push(`- 条目数：${entries.length}`);
  lines.push("", "---", "");
  for (const entry of entries) {
    const body = entry.blocks
      .map((b) => renderBlocks(b))
      .filter((s) => s.trim().length > 0)
      .join("\n\n");
    if (!body) continue;
    lines.push(entryHeading(entry), "", body, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
