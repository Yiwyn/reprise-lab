import { useState } from "react";
import { Brain, ChevronDown, ChevronRight } from "lucide-react";
import { zh } from "../i18n/zh";
import { formatDuration } from "./ToolCallCard";

function formatChars(n: number): string {
  if (n < 1000) return `${n}`;
  return n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/** Compact, collapsed-by-default reasoning panel: a slim one-line toggle until the user expands it. */
export function ThinkingBlock({
  text,
  streaming = false,
  durationMs,
}: {
  text: string;
  streaming?: boolean;
  durationMs?: number;
}) {
  const [open, setOpen] = useState(false);
  const chars = text.trim().length;
  const duration = formatDuration(durationMs);
  return (
    <div className="py-0.5" data-testid="thinking-block">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="-mx-1.5 inline-flex max-w-[calc(100%+0.75rem)] items-center rounded-md px-1.5 py-0.5 text-muted transition-colors hover:bg-surface-secondary hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1.5 text-[11px] leading-4">
          {open ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
          <Brain size={12} className="shrink-0" />
          <span>{streaming ? zh.thinkingStreaming : zh.thinking}</span>
          {streaming ? (
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-muted" />
          ) : (
            <>
              {chars > 0 && (
                <span className="tabular-nums text-muted/70">
                  {formatChars(chars)} {zh.thinkingChars}
                </span>
              )}
              {duration && <span className="tabular-nums text-muted/70">{duration}</span>}
            </>
          )}
        </span>
      </button>
      {open && (
        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-separator/60 bg-surface-secondary/60 px-2.5 py-2 text-[11px] leading-relaxed text-muted">
          {text}
        </pre>
      )}
    </div>
  );
}
