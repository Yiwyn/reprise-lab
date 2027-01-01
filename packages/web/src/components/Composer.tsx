import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Button, TextArea } from "@heroui/react";
import { AlertCircle, CornerDownLeft, ImagePlus, ListPlus, Loader2, Plus, Square, X, Zap } from "lucide-react";
import {
  IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type AttachmentInfo,
  type ImageAttachmentRef,
  type QueuedMessage,
  type SlashCommandInfo,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { AlertBox } from "./ui";

interface PendingImage {
  key: string;
  name: string;
  previewUrl: string;
  status: "uploading" | "ready" | "error";
  info?: AttachmentInfo;
  error?: string;
}

function newKey(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `img_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error(zh.imageUploadFailed));
    reader.readAsDataURL(file);
  });
}

export function Composer({
  running,
  disabled,
  disabledPlaceholder,
  commands,
  queuedMessages,
  onSend,
  onStop,
  onSteerQueued,
  onRemoveQueued,
  topSlot,
}: {
  running: boolean;
  disabled: boolean;
  /** Placeholder shown while the composer is disabled (defaults to the offline copy). */
  disabledPlaceholder?: string;
  commands: SlashCommandInfo[];
  queuedMessages: QueuedMessage[];
  onSend: (text: string, images: ImageAttachmentRef[]) => Promise<void>;
  onStop: () => Promise<void>;
  onSteerQueued: (id: string) => Promise<void>;
  onRemoveQueued: (id: string) => Promise<void>;
  /** Optional row rendered directly above the input (e.g. the "下一轮不用" preference chip). */
  topSlot?: ReactNode;
}) {
  const [value, setValue] = useState("");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value]);

  useEffect(
    () => () => {
      for (const image of imagesRef.current) URL.revokeObjectURL(image.previewUrl);
    },
    [],
  );

  const uploading = images.some((img) => img.status === "uploading");
  const hasFailedImage = images.some((img) => img.status === "error");
  const readyImages = images.filter((img) => img.status === "ready" && img.info);

  const slashQuery = useMemo(() => {
    const m = /^\/(\S*)$/.exec(value.trimStart());
    return m && value.trimStart().startsWith("/") ? m[1].toLowerCase() : null;
  }, [value]);

  const filtered = useMemo(
    () => (slashQuery === null ? [] : commands.filter((c) => c.name.toLowerCase().startsWith(slashQuery))),
    [commands, slashQuery],
  );
  const paletteOpen =
    slashQuery !== null &&
    !paletteDismissed &&
    !running &&
    !disabled &&
    !sending &&
    images.length === 0 &&
    filtered.length > 0;

  useEffect(() => {
    setPaletteIndex(0);
  }, [slashQuery]);

  const addFiles = async (incoming: File[]) => {
    if (incoming.length === 0 || disabled || sending) return;
    setError(null);
    const available = MAX_IMAGES_PER_MESSAGE - imagesRef.current.length;
    if (available <= 0) {
      setError(zh.imageTooMany);
      return;
    }
    let toAdd = incoming;
    if (toAdd.length > available) {
      setError(zh.imageTooMany);
      toAdd = toAdd.slice(0, available);
    }
    const accepted: Array<{ file: File; placeholder: PendingImage }> = [];
    for (const file of toAdd) {
      if (file.type && !(IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) {
        setError(zh.imageUnsupported);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setError(zh.imageTooLarge);
        continue;
      }
      const placeholder: PendingImage = {
        key: newKey(),
        name: file.name || zh.imageAlt,
        previewUrl: URL.createObjectURL(file),
        status: "uploading",
      };
      accepted.push({ file, placeholder });
    }
    if (accepted.length === 0) return;
    setImages((prev) => [...prev, ...accepted.map((item) => item.placeholder)]);
    for (const { file, placeholder } of accepted) {
      void (async () => {
        try {
          const data = await readFileAsBase64(file);
          const info = await api.uploadAttachment({
            data,
            ...(file.type ? { mimeType: file.type } : {}),
            ...(file.name ? { name: file.name } : {}),
          });
          setImages((prev) =>
            prev.map((img) => (img.key === placeholder.key ? { ...img, status: "ready", info } : img)),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : zh.imageUploadFailed;
          setImages((prev) =>
            prev.map((img) => (img.key === placeholder.key ? { ...img, status: "error", error: message } : img)),
          );
          setError(message);
        }
      })();
    }
  };

  const removeImage = (key: string) => {
    setImages((prev) => {
      const target = prev.find((img) => img.key === key);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((img) => img.key !== key);
    });
  };

  const clearImages = () => {
    setImages((prev) => {
      for (const img of prev) URL.revokeObjectURL(img.previewUrl);
      return [];
    });
  };

  const submitText = async (raw: string) => {
    const text = raw.trim();
    if (sending || disabled || uploading || hasFailedImage) return;
    const attachments: ImageAttachmentRef[] = images
      .filter((img): img is PendingImage & { info: AttachmentInfo } => img.status === "ready" && !!img.info)
      .map((img) => ({
        attachmentId: img.info.id,
        mimeType: img.info.mimeType,
        name: img.name,
      }));
    if (!text && attachments.length === 0) return;
    setSending(true);
    setError(null);
    try {
      await onSend(text, attachments);
      setValue("");
      clearImages();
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

  const actOnQueue = async (id: string, action: () => Promise<void>) => {
    if (queueBusy) return;
    setError(null);
    setQueueBusy(id);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(null);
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

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || sending) return;
    if (!Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    setDragging(true);
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragging(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (disabled || sending) return;
    const files = Array.from(e.dataTransfer.files ?? []);
    void addFiles(files);
  };

  const canSend =
    !disabled && !sending && !uploading && !hasFailedImage && (value.trim().length > 0 || readyImages.length > 0);

  return (
    <div
      data-testid="composer"
      className="relative px-4 pb-9 pt-3.5"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragging && (
        <div
          data-testid="composer-drop-overlay"
          className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-accent bg-background/85 text-sm font-medium text-accent"
        >
          {zh.imageDropHint}
        </div>
      )}
      <div className="relative mx-auto flex max-w-3xl flex-col gap-2">
        {topSlot}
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
        {queuedMessages.length > 0 && (
          <div data-testid="queued-messages" className="flex flex-wrap items-center justify-end gap-2 pb-0.5">
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-separator bg-surface px-2.5 py-1 text-xs font-medium text-muted shadow-surface">
              <ListPlus size={14} />
              {zh.queueTitle}
              <span className="tabular-nums">{queuedMessages.length}</span>
            </span>
            {queuedMessages.map((item, index) => {
              const steering = item.mode === "steer";
              const queueLocked = queueBusy !== null;
              return (
                <div
                  key={item.id}
                  data-testid={`queued-message-${item.id}`}
                  className="flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-separator bg-surface py-1 pl-2.5 pr-1.5 text-[13px] shadow-surface"
                >
                  <span className="shrink-0 text-[11px] tabular-nums text-muted">{index + 1}</span>
                  {item.images && item.images.length > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-1 text-muted" title={zh.imageAlt}>
                      <ImagePlus size={13} />
                      {item.images.length}
                    </span>
                  )}
                  <span className="max-w-[280px] truncate text-foreground" title={item.text || zh.imageAlt}>
                    {item.text || zh.imageAlt}
                  </span>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 text-[11px] ${
                      steering ? "text-accent-soft-foreground" : "text-muted"
                    }`}
                  >
                    {steering && <Loader2 size={12} className="animate-spin" />}
                    {steering ? zh.queueSteering : zh.queueQueued}
                  </span>
                  {!steering && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`queue-steer-${item.id}`}
                        isDisabled={queueLocked || !running}
                        onPress={() => void actOnQueue(item.id, () => onSteerQueued(item.id))}
                        className="h-6 shrink-0 gap-1 rounded-full px-2 text-xs font-normal text-accent"
                      >
                        <Zap size={13} />
                        {zh.queueSteer}
                      </Button>
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        aria-label={zh.queueRemove}
                        data-testid={`queue-remove-${item.id}`}
                        isDisabled={queueLocked}
                        onPress={() => void actOnQueue(item.id, () => onRemoveQueued(item.id))}
                        className="h-6 w-6 min-w-0 shrink-0 text-muted"
                      >
                        <X size={14} />
                      </Button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {images.length > 0 && (
          <div data-testid="composer-images" className="flex flex-wrap gap-2.5 pb-0.5">
            {images.map((image) => (
              <div
                key={image.key}
                data-testid="composer-image-chip"
                className={`relative h-16 w-16 overflow-hidden rounded-xl border ${
                  image.status === "error" ? "border-danger" : "border-separator"
                } bg-surface-secondary/40 shadow-surface`}
                title={image.error ?? image.name}
              >
                <img src={image.previewUrl} alt={image.name} className="h-full w-full object-cover" />
                {image.status === "uploading" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-background/60">
                    <Loader2 size={16} className="animate-spin text-muted" />
                  </div>
                )}
                {image.status === "error" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-danger/50">
                    <AlertCircle size={16} className="text-danger-foreground" />
                  </div>
                )}
                <button
                  type="button"
                  aria-label={zh.imageRemove}
                  data-testid="composer-image-remove"
                  onClick={() => removeImage(image.key)}
                  className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-background/85 text-foreground shadow-surface transition-colors hover:bg-background"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1 rounded-3xl border border-separator bg-surface p-1 shadow-surface transition-colors focus-within:border-accent">
          <input
            ref={fileInputRef}
            type="file"
            accept={IMAGE_MIME_TYPES.join(",")}
            multiple
            className="hidden"
            data-testid="image-file-input"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              void addFiles(files);
            }}
          />
          <Button
            type="button"
            isIconOnly
            variant="ghost"
            aria-label={zh.attachImage}
            data-testid="attach-image-button"
            isDisabled={disabled || sending}
            onPress={() => fileInputRef.current?.click()}
            className="h-9 w-9 shrink-0 rounded-full text-muted"
          >
            <Plus size={18} />
          </Button>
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
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files ?? []).filter(
                (file) => !file.type || file.type.startsWith("image/"),
              );
              if (files.length === 0) {
                for (const item of Array.from(e.clipboardData.items ?? [])) {
                  if (item.kind !== "file") continue;
                  const file = item.getAsFile();
                  if (file && (!file.type || file.type.startsWith("image/"))) files.push(file);
                }
              }
              if (files.length > 0) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={onKeyDown}
            placeholder={
              disabled
                ? (disabledPlaceholder ?? zh.connectionOffline)
                : running
                  ? zh.inputPlaceholderRunning
                  : zh.inputPlaceholder
            }
            className="composer-input max-h-[200px] min-h-9 flex-1 resize-none px-1.5 py-2 text-[15px]"
          />
          {(value.trim().length > 0 || images.length > 0) && (
            <Button
              type="button"
              isIconOnly
              variant="ghost"
              aria-label={zh.send}
              data-testid="send-button"
              isDisabled={!canSend}
              onPress={() => void submitText(value)}
              className="h-9 w-9 shrink-0 rounded-full text-foreground"
            >
              <CornerDownLeft size={18} />
            </Button>
          )}
          {running && (
            <Button
              type="button"
              isIconOnly
              variant="ghost"
              aria-label={zh.stop}
              data-testid="stop-button"
              onPress={() => void stop()}
              className="h-9 w-9 shrink-0 rounded-full text-danger"
            >
              <Square size={18} fill="currentColor" />
            </Button>
          )}
        </div>
        {error && <AlertBox status="danger">{error}</AlertBox>}
      </div>
    </div>
  );
}
