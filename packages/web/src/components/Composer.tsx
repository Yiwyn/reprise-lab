import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { SlashCommandInfo } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";

export function Composer({
  running,
  disabled,
  commands,
  onSend,
  onStop,
}: {
  running: boolean;
  disabled: boolean;
  commands: SlashCommandInfo[];
  onSend: (text: string) => Promise<void>;
  onStop: () => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value]);

  const slashQuery = useMemo(() => {
    const m = /^\/(\S*)$/.exec(value.trimStart());
    return m && value.trimStart().startsWith("/") ? m[1].toLowerCase() : null;
  }, [value]);

  const filtered = useMemo(
    () => (slashQuery === null ? [] : commands.filter((c) => c.name.toLowerCase().startsWith(slashQuery))),
    [commands, slashQuery],
  );
  const paletteOpen = slashQuery !== null && !paletteDismissed && !running && !disabled && !sending && filtered.length > 0;

  useEffect(() => {
    setPaletteIndex(0);
  }, [slashQuery]);

  const submitText = async (raw: string) => {
    const text = raw.trim();
    if (!text || sending || running || disabled) return;
    setSending(true);
    setError(null);
    try {
      await onSend(text);
      setValue("");
      setPaletteDismissed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const chooseCommand = (cmd: SlashCommandInfo) => {
    const needsArgs = cmd.argumentHint?.startsWith("<") ?? false;
    if (needsArgs) {
      setValue(`/${cmd.name} `);
      setPaletteDismissed(false);
      ref.current?.focus();
      return;
    }
    void submitText(`/${cmd.name}`);
  };

  const stop = async () => {
    setError(null);
    try {
      await onStop();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (paletteOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setPaletteIndex((i) => (i + 1) % filtered.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setPaletteIndex((i) => (i - 1 + filtered.length) % filtered.length);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPaletteDismissed(true);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const cmd = filtered[Math.min(paletteIndex, filtered.length - 1)];
        if (cmd) chooseCommand(cmd);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submitText(value);
    }
  };

  return (
    <div className="border-t border-[var(--border)] bg-[var(--panel)] px-4 py-3">
      <div className="relative mx-auto max-w-3xl">
        {paletteOpen && (
          <div
            data-testid="slash-palette"
            className="absolute bottom-full left-0 right-0 z-10 mb-2 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] shadow-lg"
          >
            <div className="px-3 py-1.5 text-[11px] text-[var(--muted)]">{zh.slashCommandsTitle}</div>
            {filtered.map((c, i) => (
              <button
                key={c.name}
                type="button"
                data-testid={`slash-item-${c.name}`}
                onMouseEnter={() => setPaletteIndex(i)}
                onClick={() => chooseCommand(c)}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm ${
                  i === paletteIndex ? "bg-[var(--accent-soft)]" : ""
                }`}
              >
                <span className="font-mono text-xs text-[var(--accent)]">/{c.name}</span>
                {c.argumentHint && <span className="font-mono text-[11px] text-[var(--muted)]">{c.argumentHint}</span>}
                <span className="ml-auto truncate text-xs text-[var(--muted)]">{c.description}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] p-2 focus-within:border-[var(--accent)]">
          <textarea
            ref={ref}
            data-testid="composer-input"
            rows={1}
            value={value}
            disabled={disabled}
            onChange={(e) => {
              setValue(e.target.value);
              setPaletteDismissed(false);
            }}
            onKeyDown={onKeyDown}
            placeholder={disabled ? zh.connectionOffline : zh.inputPlaceholder}
            className="max-h-[200px] min-h-[24px] flex-1 resize-none bg-transparent px-1 py-1 text-sm outline-none placeholder:text-[var(--muted)] disabled:opacity-60"
          />
          {running ? (
            <button
              type="button"
              data-testid="stop-button"
              onClick={() => void stop()}
              className="shrink-0 rounded-lg bg-[var(--danger)] px-4 py-1.5 text-sm font-medium text-white"
            >
              {zh.stop}
            </button>
          ) : (
            <button
              type="button"
              data-testid="send-button"
              disabled={disabled || sending || !value.trim()}
              onClick={() => void submitText(value)}
              className="shrink-0 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              {zh.send}
            </button>
          )}
        </div>
        {error && <div className="mt-1 text-xs text-[var(--danger)]">{error}</div>}
      </div>
    </div>
  );
}
