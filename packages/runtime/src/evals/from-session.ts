// Build eval tasks from recorded scenario conversations (ADR-013): the last user turn (or every
// user turn) becomes a prompt, and recorded MCP tool calls/results become offline replay fixtures.
// Phase 1 (evals v2): turn/time range selection produces multi-turn segment tasks carrying prior
// context, provenance (`source`), split labels and expectation provenance; failure imports
// (`split: "target"`) do not blindly add recorded-tool checks.
import type {
  ContentBlock,
  EvalCheck,
  EvalContextMessage,
  EvalMcpReplay,
  EvalTask,
  EvalTaskExpectation,
  EvalTaskSplit,
  SessionEntryView,
} from "@reprise-lab/protocol";
import { RuntimeError } from "../errors.js";

export interface ExtractSessionTasksOptions {
  /** Extra checks appended after the auto checks. */
  checks?: EvalCheck[];
  /** One task per user turn instead of only the last user turn (legacy mode, no context). */
  includeAllTurns?: boolean;
  /** Session id recorded in task.source for range-selected tasks. */
  sessionId?: string;
  /** Select user turns whose 1-based ordinal is within [from, to]; tasks carry prior context. */
  turnRange?: { from: number; to: number };
  /** Select user turns whose entry timestamp (ms) is within [from, to]; tasks carry prior context. */
  timeRange?: { from: number; to: number };
  /** Auto checks for range-selected tasks: "recorded_tools" or "none". Defaults to "none" for split "target". */
  autoChecks?: "recorded_tools" | "none";
  /** Split label applied to range-selected tasks. */
  split?: EvalTaskSplit;
  /** Timestamp used for importedAt/confirmedAt (defaults to Date.now()). */
  now?: number;
}

const MAX_REPLAY_PER_TASK = 50;
const MAX_REPLAY_RESULT_CHARS = 200_000;
const MAX_CONTEXT_MESSAGES = 200;
const MAX_CONTEXT_TEXT = 20_000;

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

function assistantText(entry: SessionEntryView): string {
  return entry.blocks
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function checkKey(check: EvalCheck): string {
  return JSON.stringify(check);
}

function replayForSegment(entries: SessionEntryView[], start: number, end: number, includeCallId: boolean): EvalMcpReplay[] {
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
      ...(includeCallId ? { callId: call.id } : {}),
    });
    if (replay.length >= MAX_REPLAY_PER_TASK) break;
  }
  return replay;
}

function checksFor(replay: EvalMcpReplay[], provided: EvalCheck[] | undefined, autoTools = true): EvalCheck[] {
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
  if (autoTools) {
    const toolsSeen = new Set<string>();
    for (const entry of replay) {
      if (toolsSeen.has(entry.tool)) continue;
      toolsSeen.add(entry.tool);
      push({ type: "tool_called", name: entry.tool });
    }
  }
  if (out.length === 0) push({ type: "regex", pattern: "[\\s\\S]+" });
  return out;
}

function buildChecksAndExpectations(
  replay: EvalMcpReplay[],
  provided: EvalCheck[] | undefined,
  autoTools: boolean,
  now: number,
): { checks: EvalCheck[]; expectations: EvalTaskExpectation[] } {
  const seen = new Set<string>();
  const userChecks: EvalCheck[] = [];
  for (const check of provided ?? []) {
    if (userChecks.length >= 50) break;
    const key = checkKey(check);
    if (seen.has(key)) continue;
    seen.add(key);
    userChecks.push(check);
  }
  const autoChecks: EvalCheck[] = [];
  if (autoTools) {
    const toolsSeen = new Set<string>();
    for (const entry of replay) {
      if (userChecks.length + autoChecks.length >= 50) break;
      if (toolsSeen.has(entry.tool)) continue;
      toolsSeen.add(entry.tool);
      const check: EvalCheck = { type: "tool_called", name: entry.tool };
      const key = checkKey(check);
      if (seen.has(key)) continue;
      seen.add(key);
      autoChecks.push(check);
    }
  }
  const combined = [...userChecks, ...autoChecks];
  const fallback: EvalCheck[] = combined.length === 0 ? [{ type: "regex", pattern: "[\\s\\S]+" }] : [];
  const checks = [...combined, ...fallback];
  const expectations: EvalTaskExpectation[] = [
    ...userChecks.map((check) => ({ check, source: "user" as const, confirmed: true, confirmedAt: now })),
    ...autoChecks.map((check) => ({ check, source: "import" as const, confirmed: false })),
    ...fallback.map((check) => ({ check, source: "import" as const, confirmed: true, confirmedAt: now })),
  ];
  return { checks, expectations };
}

function buildContext(entries: SessionEntryView[], endIndex: number): EvalContextMessage[] {
  const out: EvalContextMessage[] = [];
  for (let i = 0; i < endIndex; i++) {
    const entry = entries[i]!;
    if (entry.author === "user") {
      const text = userText(entry);
      if (text) out.push({ role: "user", text: text.slice(0, MAX_CONTEXT_TEXT) });
    } else if (entry.author === "assistant") {
      const text = assistantText(entry);
      if (text) out.push({ role: "assistant", text: text.slice(0, MAX_CONTEXT_TEXT) });
    }
  }
  return out.length > MAX_CONTEXT_MESSAGES ? out.slice(out.length - MAX_CONTEXT_MESSAGES) : out;
}

interface TurnInfo {
  index: number;
  text: string;
  ordinal: number;
}

function collectTurns(entries: SessionEntryView[]): TurnInfo[] {
  const turns: TurnInfo[] = [];
  entries.forEach((entry, index) => {
    if (entry.author !== "user") return;
    const text = userText(entry);
    if (text) turns.push({ index, text, ordinal: turns.length + 1 });
  });
  return turns;
}

function validateRange(label: string, range: { from: number; to: number }): void {
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to) || range.from > range.to) {
    throw new RuntimeError("INVALID_COMMAND", `${label}无效：from 不能大于 to`);
  }
  if (label === "轮次范围" && (range.from < 1 || range.to < 1)) {
    throw new RuntimeError("INVALID_COMMAND", "轮次范围从 1 开始");
  }
}

/** Returns tasks for the last user turn (default), every user turn, or a selected turn/time range (with context). */
export function extractEvalTasksFromSession(entries: SessionEntryView[], options: ExtractSessionTasksOptions = {}): EvalTask[] {
  const turns = collectTurns(entries);
  if (turns.length === 0) return [];

  const hasRange = Boolean(options.turnRange || options.timeRange);
  const segmentMode = hasRange || options.split !== undefined || options.autoChecks !== undefined;
  if (segmentMode) {
    if (options.turnRange && options.timeRange) {
      throw new RuntimeError("INVALID_COMMAND", "不能同时指定轮次范围与时间段");
    }
    if (options.turnRange) validateRange("轮次范围", options.turnRange);
    if (options.timeRange) validateRange("时间段", options.timeRange);
    const selected = options.turnRange
      ? turns.filter((t) => t.ordinal >= options.turnRange!.from && t.ordinal <= options.turnRange!.to)
      : options.timeRange
        ? turns.filter((t) => {
            const entry = entries[t.index]!;
            return entry.ts >= options.timeRange!.from && entry.ts <= options.timeRange!.to;
          })
        : options.includeAllTurns
          ? turns
          : [turns[turns.length - 1]!];
    const now = options.now ?? Date.now();
    const tasks: EvalTask[] = [];
    for (const turn of selected) {
      const turnPos = turns.findIndex((t) => t.index === turn.index);
      const nextTurn = turns[turnPos + 1];
      const end = nextTurn ? nextTurn.index : entries.length;
      const replay = replayForSegment(entries, turn.index, end, true);
      const autoTools = options.autoChecks ? options.autoChecks === "recorded_tools" : options.split !== "target";
      const { checks, expectations } = buildChecksAndExpectations(replay, options.checks, autoTools, now);
      const context = buildContext(entries, turn.index);
      const source = options.sessionId
        ? {
            sessionId: options.sessionId,
            entryIds: entries.slice(turn.index, end).map((e) => e.id),
            ...(options.turnRange ? { turnRange: { ...options.turnRange } } : {}),
            ...(options.timeRange ? { timeRange: { ...options.timeRange } } : {}),
            importedAt: now,
          }
        : undefined;
      tasks.push({
        id: `turn-${turn.ordinal}`,
        name: `第 ${turn.ordinal} 轮`,
        prompt: turn.text,
        ...(context.length > 0 ? { context } : {}),
        ...(replay.length > 0 ? { mcpReplay: replay } : {}),
        ...(source ? { source } : {}),
        ...(options.split ? { split: options.split } : {}),
        checks,
        ...(expectations.length > 0 ? { expectations } : {}),
      });
    }
    return tasks;
  }

  // Legacy behavior (ADR-013): last user turn or one independent task per user turn, no context/provenance.
  const selected = options.includeAllTurns ? turns : [turns[turns.length - 1]!];
  const tasks: EvalTask[] = [];
  for (const turn of selected) {
    const turnPos = turns.findIndex((t) => t.index === turn.index);
    const nextTurn = turns[turnPos + 1];
    // The final non-empty user message in the task prompt is this turn's text; everything after
    // (tool calls, tool results, assistant text) until the next user entry belongs to this turn.
    const replay = replayForSegment(entries, turn.index, nextTurn ? nextTurn.index : entries.length, false);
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
