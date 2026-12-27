import { useState } from "react";
import { zh } from "../i18n/zh";

export function ThinkingBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--thinking-bg)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-[var(--muted)] hover:text-[var(--text)]"
      >
        <span aria-hidden>{open ? "▾" : "▸"}</span>
        <span>{streaming ? zh.thinkingStreaming : zh.thinking}</span>
        {streaming && <span className="ml-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--muted)]" />}
      </button>
      {open && (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words border-t border-[var(--border)] px-3 py-2 text-xs leading-relaxed text-[var(--muted)]">
          {text}
        </pre>
      )}
    </div>
  );
}
