import { useState } from "react";
import { zh } from "../i18n/zh";
import type { ToolStatus } from "../state/reducer";

export interface ToolCardData {
  callId: string;
  tool: string;
  args: unknown;
  status: ToolStatus;
  content: string;
  partial?: string;
  durationMs?: number;
}

function summarize(tool: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const o = args as Record<string, unknown>;
  if (tool === "bash" && typeof o.command === "string") return o.command.replace(/\s+/g, " ").slice(0, 120);
  for (const k of ["path", "file_path", "pattern", "query", "url", "text", "note"]) {
    if (typeof o[k] === "string") return String(o[k]).slice(0, 120);
  }
  try {
    const s = JSON.stringify(args);
    return s === "{}" ? "" : s.slice(0, 120);
  } catch {
    return "";
  }
}

function isDenied(content: string): boolean {
  return /permission denied/i.test(content);
}

function formatDuration(ms?: number): string {
  if (typeof ms !== "number") return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatArgs(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? "";
  } catch {
    return String(args);
  }
}

export function ToolCallCard({ data }: { data: ToolCardData }) {
  const [open, setOpen] = useState(false);
  const { status, tool, args, content, partial, durationMs } = data;
  const denied = status === "error" && isDenied(content);
  const label = denied
    ? zh.toolDenied
    : status === "running"
      ? zh.toolRunning
      : status === "done"
        ? zh.toolDone
        : status === "error"
          ? zh.toolError
          : status === "aborted"
            ? zh.toolAborted
            : zh.toolWaiting;
  const badgeClass =
    status === "error"
      ? "bg-[var(--danger-soft)] text-[var(--danger)]"
      : status === "done"
        ? "bg-[var(--panel-2)] text-[var(--success)]"
        : status === "running"
          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
          : "bg-[var(--panel-2)] text-[var(--muted)]";
  const summary = summarize(tool, args);
  const preview = (content || partial || "").replace(/\s+/g, " ").trim().slice(0, 160);

  return (
    <div
      data-testid="tool-card"
      data-tool={tool}
      data-status={status}
      className="my-1.5 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--panel)]"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--panel-2)]"
      >
        <span className="shrink-0 rounded bg-[var(--panel-2)] px-1.5 py-0.5 font-mono text-xs font-medium text-[var(--text)]">
          {tool}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--muted)]">{summary}</span>
        {formatDuration(durationMs) && <span className="shrink-0 text-[11px] text-[var(--muted)]">{formatDuration(durationMs)}</span>}
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${badgeClass}`}>{label}</span>
        <span className="shrink-0 text-xs text-[var(--muted)]" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
      </button>
      {!open && preview && (
        <div className="line-clamp-2 whitespace-pre-wrap break-words border-t border-[var(--border)] px-3 py-1.5 font-mono text-xs text-[var(--muted)]">
          {preview}
        </div>
      )}
      {open && (
        <div className="space-y-2 border-t border-[var(--border)] px-3 py-2">
          <div>
            <div className="mb-1 text-[11px] font-medium text-[var(--muted)]">{zh.toolArgs}</div>
            <pre className="max-h-56 overflow-auto rounded bg-[var(--panel-2)] p-2 font-mono text-xs">{formatArgs(args)}</pre>
          </div>
          {(content || partial) && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-[var(--muted)]">{zh.toolOutput}</div>
              <pre
                className={`max-h-64 overflow-auto whitespace-pre-wrap break-words rounded p-2 font-mono text-xs ${
                  status === "error" ? "bg-[var(--danger-soft)] text-[var(--danger)]" : "bg-[var(--panel-2)]"
                }`}
              >
                {content || partial}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
