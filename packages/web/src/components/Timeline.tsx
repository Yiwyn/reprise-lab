import { useMemo, useState, type ReactNode } from "react";
import type { ContentBlock, PermissionDecision, SessionEntryView } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";
import { useSessionStore } from "../state/sessionStore";
import type { ToolStatus, ToolView } from "../state/reducer";
import { Markdown } from "./Markdown";
import { PermissionCard } from "./PermissionCard";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallCard, type ToolCardData } from "./ToolCallCard";

type ToolResultBlock = Extract<ContentBlock, { type: "tool_result" }>;
type ToolCallBlock = Extract<ContentBlock, { type: "tool_call" }>;

const EMPTY_TOOLS: Record<string, ToolView> = {};

function resolveToolData(
  block: ToolCallBlock,
  tools: Record<string, ToolView>,
  toolResults: Map<string, ToolResultBlock>,
): ToolCardData {
  const live = tools[block.id];
  const hist = toolResults.get(block.id);
  const status: ToolStatus = live?.status ?? (hist ? (hist.isError ? "error" : "done") : "waiting");
  return {
    callId: block.id,
    tool: block.name,
    args: block.arguments ?? live?.args,
    status,
    content: live?.content ?? hist?.content ?? "",
    partial: live?.partial,
    durationMs: live?.durationMs,
  };
}

function ForkButton({ onFork }: { onFork: () => void }) {
  return (
    <button
      type="button"
      data-testid="fork-entry"
      onClick={onFork}
      title={zh.forkFromHere}
      className="shrink-0 rounded-md border border-[var(--border)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
    >
      ⑂ {zh.forkFromHere}
    </button>
  );
}

function UserBubble({ text, onFork }: { text: string; onFork?: () => void }) {
  return (
    <div data-testid="user-message" className="flex items-center justify-end gap-2">
      {onFork && <ForkButton onFork={onFork} />}
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-md bg-[var(--user-bubble)] px-3.5 py-2 text-sm text-[var(--user-bubble-text)]">
        {text}
      </div>
    </div>
  );
}

function AssistantBubble({
  entry,
  tools,
  toolResults,
  onFork,
}: {
  entry: SessionEntryView;
  tools: Record<string, ToolView>;
  toolResults: Map<string, ToolResultBlock>;
  onFork?: () => void;
}) {
  if (entry.blocks.length === 0) return null;
  return (
    <div data-testid="assistant-message" className="max-w-full">
      <div className="mb-1 flex items-center gap-2 text-xs font-medium text-[var(--muted)]">
        <span>
          {zh.assistantLabel}
          {entry.meta?.model ? ` · ${entry.meta.model}` : ""}
        </span>
        {onFork && <ForkButton onFork={onFork} />}
      </div>
      <div className="space-y-1">
        {entry.blocks.map((b, i) => {
          if (b.type === "thinking") return <ThinkingBlock key={i} text={b.thinking} />;
          if (b.type === "text") {
            return (
              <div key={i} className="rounded-2xl rounded-tl-md border border-[var(--border)] bg-[var(--panel)] px-3.5 py-2 text-sm">
                <Markdown text={b.text} />
              </div>
            );
          }
          if (b.type === "tool_call") {
            return <ToolCallCard key={`${b.id}-${i}`} data={resolveToolData(b, tools, toolResults)} />;
          }
          return null;
        })}
      </div>
    </div>
  );
}

function SummaryDivider({ summary }: { summary: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-dashed border-[var(--border)] px-3 py-1.5 text-xs text-[var(--muted)]">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? "▾" : "▸"} {zh.compactionDivider}
      </button>
      {open && <pre className="mt-1 whitespace-pre-wrap break-words text-xs">{summary}</pre>}
    </div>
  );
}

function StreamingBubble({ thinking, text }: { thinking: string; text: string }) {
  return (
    <div data-testid="streaming-message" className="max-w-full">
      <div className="mb-1 text-xs font-medium text-[var(--muted)]">{zh.assistantLabel}</div>
      <div className="space-y-1">
        {thinking && <ThinkingBlock text={thinking} streaming={!text} />}
        {text && (
          <div className="whitespace-pre-wrap break-words rounded-2xl rounded-tl-md border border-[var(--border)] bg-[var(--panel)] px-3.5 py-2 text-sm">
            {text}
            <span className="caret-blink" />
          </div>
        )}
      </div>
    </div>
  );
}

/** Render a list of session entries as chat bubbles. Shared by the live timeline and the replay page. */
export function EntriesView({
  entries,
  tools = EMPTY_TOOLS,
  onFork,
}: {
  entries: SessionEntryView[];
  tools?: Record<string, ToolView>;
  onFork?: (entryId: string) => void;
}) {
  const toolResults = useMemo(() => {
    const map = new Map<string, ToolResultBlock>();
    for (const e of entries) {
      if (e.author !== "tool") continue;
      for (const b of e.blocks) {
        if (b.type === "tool_result") map.set(b.toolCallId, b);
      }
    }
    return map;
  }, [entries]);

  const items: ReactNode[] = [];
  for (const entry of entries) {
    if (entry.author === "user") {
      const text = entry.blocks
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      items.push(<UserBubble key={entry.id} text={text} onFork={onFork ? () => onFork(entry.id) : undefined} />);
    } else if (entry.author === "summary") {
      const s = entry.blocks.find((b) => b.type === "summary");
      items.push(<SummaryDivider key={entry.id} summary={s?.type === "summary" ? s.summary : ""} />);
    } else if (entry.author === "assistant") {
      items.push(
        <AssistantBubble
          key={entry.id}
          entry={entry}
          tools={tools}
          toolResults={toolResults}
          onFork={onFork ? () => onFork(entry.id) : undefined}
        />,
      );
    }
  }
  return <>{items}</>;
}

export function Timeline({
  onRespondPermission,
  onRetry,
}: {
  onRespondPermission: (requestId: string, decision: PermissionDecision) => Promise<void>;
  onRetry?: () => Promise<void>;
}) {
  const state = useSessionStore();

  const empty =
    state.entries.length === 0 && !state.streaming && state.pendingPermissions.length === 0 && !state.lastError;

  return (
    <div className="flex flex-col gap-4">
      {empty && <div className="py-12 text-center text-sm text-[var(--muted)]">{zh.emptyTimeline}</div>}
      <EntriesView entries={state.entries} tools={state.tools} />
      {state.streaming && <StreamingBubble thinking={state.streaming.thinking} text={state.streaming.text} />}
      {state.pendingPermissions.map((p) => (
        <PermissionCard key={p.requestId} request={p} onRespond={onRespondPermission} />
      ))}
      {state.lastError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]"
        >
          <span className="min-w-0 flex-1 break-words">{state.lastError}</span>
          <div className="flex shrink-0 items-center gap-3">
            {state.runStatus === "idle" && onRetry && (
              <button
                type="button"
                data-testid="error-retry"
                onClick={() => void onRetry().catch(() => {})}
                className="text-xs underline"
              >
                {zh.retrySend}
              </button>
            )}
            <button type="button" onClick={() => useSessionStore.getState().clearError()} className="text-xs underline">
              {zh.dismiss}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
