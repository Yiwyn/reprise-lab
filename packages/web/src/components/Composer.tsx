import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button, TextArea } from "@heroui/react";
import { Send, Square } from "lucide-react";
import type { SlashCommandInfo } from "@reprise-lab/protocol";
import { zh } from "../i18n/zh";
import { AlertBox } from "./ui";

export function Composer({
  running,
  disabled,
  disabledPlaceholder,
  commands,
  onSend,
  onStop,
}: {
  running: boolean;
  disabled: boolean;
  /** Placeholder shown while the composer is disabled (defaults to the offline copy). */
  disabledPlaceholder?: string;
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
    <div className="border-t border-separator bg-surface px-4 py-3.5">
      <div className="relative mx-auto flex max-w-3xl flex-col gap-2">
        {paletteOpen && (
          <div
            data-testid="slash-palette"
            className="absolute bottom-full left-0 right-0 z-10 mb-2 flex flex-col gap-0.5 overflow-hidden rounded-2xl border border-border bg-overlay p-1.5 shadow-overlay"
          >
            <div className="px-2.5 py-1 text-[11px] font-medium text-muted">{zh.slashCommandsTitle}</div>
            {filtered.map((c, i) => (
              <Button
                key={c.name}
                type="button"
                fullWidth
                size="sm"
                variant={i === paletteIndex ? "secondary" : "ghost"}
                data-testid={`slash-item-${c.name}`}
                onHoverStart={() => setPaletteIndex(i)}
                onPress={() => chooseCommand(c)}
                className="h-auto justify-start gap-2 px-2.5 py-1.5 text-left text-sm font-normal"
              >
                <span className="font-mono text-xs text-accent">/{c.name}</span>
                {c.argumentHint && <span className="font-mono text-[11px] text-muted">{c.argumentHint}</span>}
                <span className="ml-auto truncate text-xs text-muted">{c.description}</span>
              </Button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <TextArea
            ref={ref}
            data-testid="composer-input"
            variant="secondary"
            rows={1}
            value={value}
            disabled={disabled}
            onChange={(e) => {
              setValue(e.target.value);
              setPaletteDismissed(false);
            }}
            onKeyDown={onKeyDown}
            placeholder={disabled ? (disabledPlaceholder ?? zh.connectionOffline) : zh.inputPlaceholder}
            className="max-h-[200px] min-h-[42px] flex-1 resize-none py-2.5 text-sm"
          />
          {running ? (
            <Button
              type="button"
              variant="danger"
              data-testid="stop-button"
              onPress={() => void stop()}
              className="h-10 shrink-0 gap-1.5"
            >
              <Square size={13} fill="currentColor" />
              {zh.stop}
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              data-testid="send-button"
              isDisabled={disabled || sending || !value.trim()}
              onPress={() => void submitText(value)}
              className="h-10 shrink-0 gap-1.5"
            >
              <Send size={14} />
              {zh.send}
            </Button>
          )}
        </div>
        {error && <AlertBox status="danger">{error}</AlertBox>}
      </div>
    </div>
  );
}
