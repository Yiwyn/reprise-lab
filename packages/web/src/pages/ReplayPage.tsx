import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Alert, Button, Chip } from "@heroui/react";
import { ArrowLeft, Download, PanelLeft } from "lucide-react";
import type { ExportFormat, SessionSnapshot } from "@reprise-lab/protocol";
import { api } from "../api";
import { EntriesView } from "../components/Timeline";
import { AlertBox, LoadingState } from "../components/ui";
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
    <div data-testid="replay-page" className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex flex-wrap items-center gap-2 border-b border-separator bg-surface px-4 py-2.5 sm:gap-3">
        <Button
          type="button"
          isIconOnly
          size="sm"
          variant="ghost"
          data-testid="sidebar-toggle"
          onPress={onToggleSidebar}
          aria-label={zh.openSidebar}
        >
          <PanelLeft size={16} />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <div data-testid="replay-title" className="truncate text-sm font-semibold text-foreground">
              {title}
            </div>
            <Chip color="accent" variant="soft" size="sm" data-testid="replay-badge">
              {zh.replayBadge}
            </Chip>
          </div>
          {snapshot?.info.model && <div className="text-[11px] text-muted">{snapshot.info.model}</div>}
        </div>
        {forkingId && <span className="text-xs text-muted">{zh.forking}</span>}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="replay-back"
          onPress={() => navigate(sessionId ? `/sessions/${sessionId}` : "/")}
          className="gap-1.5"
        >
          <ArrowLeft size={14} />
          {zh.replayBack}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="export-md"
          isDisabled={!snapshot || exporting !== null}
          onPress={() => void doExport("md")}
          className="gap-1.5"
        >
          <Download size={14} />
          {exporting === "md" ? zh.exporting : zh.exportMd}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="export-jsonl"
          isDisabled={!snapshot || exporting !== null}
          onPress={() => void doExport("jsonl")}
          className="gap-1.5"
        >
          <Download size={14} />
          {exporting === "jsonl" ? zh.exporting : zh.exportJsonl}
        </Button>
      </header>

      {actionError && (
        <Alert status="danger" className="items-center rounded-none px-4 py-2 shadow-none">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description className="break-words text-xs">{actionError}</Alert.Description>
          </Alert.Content>
          <Button type="button" size="sm" variant="ghost" onPress={() => setActionError(null)}>
            {zh.dismiss}
          </Button>
        </Alert>
      )}

      <div data-testid="replay-timeline" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {error && (
            <AlertBox status="danger" className="items-center">
              <div className="flex w-full items-center justify-between gap-3">
                <span className="break-words">
                  {zh.replayLoadError}：{error}
                </span>
                <Button type="button" size="sm" variant="ghost" onPress={() => void load()}>
                  {zh.retry}
                </Button>
              </div>
            </AlertBox>
          )}
          {!snapshot && !error && <LoadingState label={zh.loading} className="py-8" />}
          {snapshot && snapshot.entries.length === 0 && (
            <div className="py-12 text-center text-sm text-muted">{zh.replayEmpty}</div>
          )}
          {snapshot && snapshot.entries.length > 0 && (
            <EntriesView entries={snapshot.entries} onFork={(entryId) => void fork(entryId)} />
          )}
        </div>
      </div>
    </div>
  );
}
