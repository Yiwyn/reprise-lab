import { useEffect, useState } from "react";
import { ImageOff } from "lucide-react";
import { api } from "../api";
import { zh } from "../i18n/zh";

// Attachment ids are content-addressed, so an object URL can be cached for the page lifetime.
const urlCache = new Map<string, Promise<string>>();

function loadAttachmentUrl(id: string): Promise<string> {
  let promise = urlCache.get(id);
  if (!promise) {
    promise = api.getAttachmentBlob(id).then((blob) => URL.createObjectURL(blob));
    promise.catch(() => urlCache.delete(id));
    urlCache.set(id, promise);
  }
  return promise;
}

/** Render a stored image attachment fetched with the access token (blob URL, avoids leaking the token in img URLs). */
export function AttachmentImage({
  attachmentId,
  alt,
  className,
  thumbnail = false,
}: {
  attachmentId: string;
  alt?: string;
  className?: string;
  /** Compact preview (used in timeline / composer chips). */
  thumbnail?: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    setFailed(false);
    loadAttachmentUrl(attachmentId)
      .then((next) => {
        if (!cancelled) setUrl(next);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId]);

  if (failed) {
    return (
      <div
        data-testid="attachment-image-error"
        className={`flex items-center justify-center gap-1.5 rounded-xl border border-border bg-surface-secondary/40 px-3 py-2 text-[11px] text-muted ${thumbnail ? "h-16" : "min-h-20"} ${className ?? ""}`}
      >
        <ImageOff size={14} />
        {zh.imageUnavailable}
      </div>
    );
  }
  if (!url) {
    return (
      <div
        data-testid="attachment-image-loading"
        className={`animate-pulse rounded-xl border border-separator bg-surface-secondary/60 ${thumbnail ? "h-16 w-16" : "h-32 w-48"} ${className ?? ""}`}
      />
    );
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="block outline-none" title={alt ?? zh.imageAlt}>
      <img
        data-testid="attachment-image"
        src={url}
        alt={alt ?? zh.imageAlt}
        loading="lazy"
        className={
          className ??
          (thumbnail
            ? "h-16 w-16 rounded-xl border border-separator object-cover shadow-surface"
            : "max-h-64 max-w-full rounded-xl border border-separator object-contain shadow-surface")
        }
      />
    </a>
  );
}
