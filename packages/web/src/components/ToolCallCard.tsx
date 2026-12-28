import { useState } from "react";
import { Card, Chip } from "@heroui/react";
import { ChevronDown, ChevronRight } from "lucide-react";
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

export function formatDuration(ms?: number): string {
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
  const showStatus = status !== "done";
  const chipColor = status === "error" ? "danger" : status === "running" ? "accent" : "default";
  const summary = summarize(tool, args);
  const output = content || partial || "";

  return (
    <Card
      data-testid="tool-card"
      data-tool={tool}
      data-status={status}
      className="gap-0 overflow-hidden rounded-xl p-0"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left outline-none transition-colors hover:bg-surface-secondary/40 focus-visible:bg-surface-secondary/50"
      >
        <span className="shrink-0 rounded-md bg-surface-secondary px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground/85">
          {tool}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{summary}</span>
        {showStatus ? (
          <Chip color={chipColor} variant="soft" size="sm" className="shrink-0">
            {label}
          </Chip>
        ) : (
          <span className="sr-only">{label}</span>
        )}
        {formatDuration(durationMs) && <span className="shrink-0 text-[11px] text-muted">{formatDuration(durationMs)}</span>}
        <span className="shrink-0 text-muted" aria-hidden>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-separator px-3 py-2.5">
          <div>
            <div className="mb-1 text-[11px] font-medium text-muted">{zh.toolArgs}</div>
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-secondary/70 p-2.5 font-mono text-xs leading-relaxed text-foreground">
              {formatArgs(args)}
            </pre>
          </div>
          {output && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted">{zh.toolOutput}</div>
              <pre
                className={`max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg p-2.5 font-mono text-xs leading-relaxed ${
                  status === "error"
                    ? "bg-danger-soft text-danger-soft-foreground"
                    : "bg-surface-secondary/70 text-foreground"
                }`}
              >
                {output}
              </pre>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
