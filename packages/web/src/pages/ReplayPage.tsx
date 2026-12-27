import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { ExportFormat, SessionSnapshot } from "@reprise-lab/protocol";
import { api } from "../api";
import { EntriesView } from "../components/Timeline";
import { zh } from "../i18n/zh";

function downloadText(filename: string, content: string, contentType: string): void {
  const blob = new Blob([content], { type: contentType || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ReplayPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const { id: sessionId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [forkingId, setForkingId] = useState<string | null>(null);
  const [exporting, setExporting] = useState<ExportFormat | null>(null);

  const load = useCallback(async () => {
    if (!sessionId) return;
    setError(null);
    try {
      const snap = await api.getSession(sessionId);
      setSnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [sessionId]);

  useEffect(() => {
    setSnapshot(null);
    setActionError(null);
    setForkingId(null);
    setExporting(null);
    void load();
  }, [load]);

  const doExport = async (format: ExportFormat) => {
    if (!sessionId || exporting) return;
    setExporting(format);
    setActionError(null);
    try {
      const res = await api.exportSession(sessionId, format);
      downloadText(res.filename ?? `${sessionId}.${format}`, res.content, res.contentType);
    } catch (err) {
      setActionError(`${zh.exportError}：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(null);
    }
  };

  const fork = async (entryId: string) => {
    if (!sessionId || forkingId) return;
    setForkingId(entryId);
    setActionError(null);
    try {
      const info = await api.forkSession(sessionId, entryId);
      navigate(`/sessions/${info.id}`);
    } catch (err) {
      setActionError(`${zh.forkError}：${err instanceof Error ? err.message : String(err)}`);
      setForkingId(null);
    }
  };

  const title = snapshot?.info.title ?? zh.untitledSession;

  return (
    <div data-testid="replay-page" className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--panel)] px-4 py-2.5 sm:gap-3">
        <button
          type="button"
          data-testid="sidebar-toggle"
          onClick={onToggleSidebar}
          className="rounded-md px-1.5 py-0.5 text-[var(--muted)] hover:bg-[var(--panel-2)]"
          aria-label={zh.openSidebar}
        >
          ☰
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <div data-testid="replay-title" className="truncate text-sm font-medium">
              {title}
            </div>
            <span
              data-testid="replay-badge"
              className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
            >
              {zh.replayBadge}
            </span>
          </div>
          {snapshot?.info.model && <div className="text-[11px] text-[var(--muted)]">{snapshot.info.model}</div>}
        </div>
        {forkingId && <span className="text-xs text-[var(--muted)]">{zh.forking}</span>}
        <Link
          to={sessionId ? `/sessions/${sessionId}` : "/"}
          data-testid="replay-back"
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.replayBack}
        </Link>
        <button
          type="button"
          data-testid="export-md"
          disabled={!snapshot || exporting !== null}
          onClick={() => void doExport("md")}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-40"
        >
          {exporting === "md" ? zh.exporting : zh.exportMd}
        </button>
        <button
          type="button"
          data-testid="export-jsonl"
          disabled={!snapshot || exporting !== null}
          onClick={() => void doExport("jsonl")}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-40"
        >
          {exporting === "jsonl" ? zh.exporting : zh.exportJsonl}
        </button>
      </header>

      {actionError && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--danger-soft)] px-4 py-1 text-xs text-[var(--danger)]">
          <span className="break-words">{actionError}</span>
          <button type="button" className="shrink-0 underline" onClick={() => setActionError(null)}>
            {zh.dismiss}
          </button>
        </div>
      )}

      <div data-testid="replay-timeline" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {error && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]">
              <span className="break-words">
                {zh.replayLoadError}：{error}
              </span>
              <button type="button" onClick={() => void load()} className="shrink-0 text-xs underline">
                {zh.retry}
              </button>
            </div>
          )}
          {!snapshot && !error && <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.loading}</div>}
          {snapshot && snapshot.entries.length === 0 && (
            <div className="py-12 text-center text-sm text-[var(--muted)]">{zh.replayEmpty}</div>
          )}
          {snapshot && snapshot.entries.length > 0 && (
            <EntriesView entries={snapshot.entries} onFork={(entryId) => void fork(entryId)} />
          )}
        </div>
      </div>
    </div>
  );
}
