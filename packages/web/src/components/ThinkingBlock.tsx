import { useState } from "react";
import { Button, Card } from "@heroui/react";
import { Brain, ChevronDown, ChevronRight } from "lucide-react";
import { zh } from "../i18n/zh";

export function ThinkingBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Card variant="secondary" className="mb-2 gap-0 overflow-hidden p-0">
      <Button
        type="button"
        fullWidth
        variant="ghost"
        size="sm"
        onPress={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="h-auto justify-start gap-2 rounded-none px-3 py-2 text-xs font-normal text-muted"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Brain size={13} />
        <span>{streaming ? zh.thinkingStreaming : zh.thinking}</span>
        {streaming && <span className="ml-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-muted" />}
      </Button>
      {open && (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words border-t border-separator px-3 py-2.5 text-xs leading-relaxed text-muted">
          {text}
        </pre>
      )}
    </Card>
  );
}
