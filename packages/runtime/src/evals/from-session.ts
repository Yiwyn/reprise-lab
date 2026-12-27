// Build eval tasks from recorded scenario conversations (ADR-013): the last user turn (or every
// user turn) becomes a prompt, and recorded MCP tool calls/results become offline replay fixtures.
import type { ContentBlock, EvalCheck, EvalMcpReplay, EvalTask, SessionEntryView } from "@reprise-lab/protocol";

export interface ExtractSessionTasksOptions {
  /** Extra checks appended after the auto checks. */
  checks?: EvalCheck[];
  /** One task per user turn instead of only the last user turn. */
  includeAllTurns?: boolean;
}

const MAX_REPLAY_PER_TASK = 50;
const MAX_REPLAY_RESULT_CHARS = 200_000;

interface McpToolCall {
  id: string;
  name: string;
  args: unknown;
}

interface McpToolResult {
  content: string;
  isError: boolean;
}

function userText(entry: SessionEntryView): string {
  return entry.blocks
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function checkKey(check: EvalCheck): string {
  return JSON.stringify(check);
}

function replayForSegment(entries: SessionEntryView[], start: number, end: number): EvalMcpReplay[] {
  const calls: McpToolCall[] = [];
  const results = new Map<string, McpToolResult>();
  for (let i = start; i < end; i++) {
    const entry = entries[i]!;
    for (const block of entry.blocks) {
      if (block.type === "tool_call" && block.name.startsWith("mcp__")) {
        calls.push({ id: block.id, name: block.name, args: block.arguments });
      } else if (block.type === "tool_result" && block.toolName.startsWith("mcp__")) {
        results.set(block.toolCallId, { content: block.content, isError: block.isError });
      }
    }
  }
  const replay: EvalMcpReplay[] = [];
  for (const call of calls) {
    const result = results.get(call.id);
    // Calls without a recorded result (e.g. aborted) cannot be replayed offline.
    if (!result) continue;
    const content =
      result.content.length > MAX_REPLAY_RESULT_CHARS
        ? `${result.content.slice(0, MAX_REPLAY_RESULT_CHARS)}…[truncated]`
        : result.content;
    replay.push({
      tool: call.name,
      ...(call.args !== undefined ? { args: call.args } : {}),
      result: content,
      ...(result.isError ? { isError: true } : {}),
    });
    if (replay.length >= MAX_REPLAY_PER_TASK) break;
  }
  return replay;
}

function checksFor(replay: EvalMcpReplay[], provided: EvalCheck[] | undefined): EvalCheck[] {
  const out: EvalCheck[] = [];
  const seen = new Set<string>();
  const push = (check: EvalCheck) => {
    if (out.length >= 50) return;
    const key = checkKey(check);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(check);
  };
  for (const check of provided ?? []) push(check);
  const toolsSeen = new Set<string>();
  for (const entry of replay) {
    if (toolsSeen.has(entry.tool)) continue;
    toolsSeen.add(entry.tool);
    push({ type: "tool_called", name: entry.tool });
  }
  if (out.length === 0) push({ type: "regex", pattern: "[\\s\\S]+" });
  return out;
}

/** Returns tasks for the last user turn (default) or every user turn, in recorded order. */
export function extractEvalTasksFromSession(entries: SessionEntryView[], options: ExtractSessionTasksOptions = {}): EvalTask[] {
  const turns: Array<{ index: number; text: string; ordinal: number }> = [];
  entries.forEach((entry, index) => {
    if (entry.author !== "user") return;
    const text = userText(entry);
    if (text) turns.push({ index, text, ordinal: turns.length + 1 });
  });
  if (turns.length === 0) return [];
  const selected = options.includeAllTurns ? turns : [turns[turns.length - 1]!];
  const tasks: EvalTask[] = [];
  for (const turn of selected) {
    const turnPos = turns.findIndex((t) => t.index === turn.index);
    const nextTurn = turns[turnPos + 1];
    // The final non-empty user message in the task prompt is this turn's text; everything after
    // (tool calls, tool results, assistant text) until the next user entry belongs to this turn.
    const replay = replayForSegment(entries, turn.index, nextTurn ? nextTurn.index : entries.length);
    tasks.push({
      id: `turn-${turn.ordinal}`,
      name: `第 ${turn.ordinal} 轮`,
      prompt: turn.text,
      ...(replay.length > 0 ? { mcpReplay: replay } : {}),
      checks: checksFor(replay, options.checks),
    });
  }
  return tasks;
}
