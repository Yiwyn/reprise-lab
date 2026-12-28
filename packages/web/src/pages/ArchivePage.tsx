import { useCallback, useEffect, useState } from "react";
import { Button, Card, Chip } from "@heroui/react";
import { RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import type { Scenario, SessionSummary } from "@reprise-lab/protocol";
import { api } from "../api";
import { notifySessionListChanged } from "../sessionEvents";
import { SettingsLayout } from "../components/SettingsLayout";
import { formatRelativeTime } from "../components/Sidebar";
import { AlertBox, LoadingState } from "../components/ui";
import { zh } from "../i18n/zh";

export function ArchivePage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [busy, setBusy] = useState<{ id: string; action: "restore" | "delete" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.listArchivedSessions();
      setSessions(list);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    api
      .listScenarios()
      .then((list) => {
        if (!cancelled) setScenarios(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const scenarioLabel = (id: string | null | undefined): string => {
    if (!id) return "";
    return scenarios.find((s) => s.id === id)?.name ?? id;
  };

  const restore = async (s: SessionSummary) => {
    if (busy) return;
    setBusy({ id: s.id, action: "restore" });
    setError(null);
    setNotice(null);
    try {
      const info = await api.restoreArchivedSession(s.id);
      setSessions((prev) => (prev ?? []).filter((p) => p.id !== s.id));
      setNotice(`${zh.archiveRestored}${info.title ?? zh.untitledSession}`);
      notifySessionListChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (s: SessionSummary) => {
    if (busy) return;
    if (!window.confirm(zh.archiveDeleteConfirm)) return;
    setBusy({ id: s.id, action: "delete" });
    setError(null);
    setNotice(null);
    try {
      await api.deleteArchivedSession(s.id);
      setSessions((prev) => (prev ?? []).filter((p) => p.id !== s.id));
      setNotice(`${zh.archiveDeleted}${s.title ?? zh.untitledSession}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsLayout
      testId="archive-page"
      title={zh.archiveTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="archive-refresh"
          onPress={() => void load()}
          className="gap-1.5"
        >
          <RefreshCw size={14} />
          {zh.archiveRefresh}
        </Button>
      }
    >
      <p className="text-xs leading-relaxed text-muted">{zh.archiveHint}</p>
      {error && (
        <AlertBox status="danger" testId="archive-error">
          {error}
        </AlertBox>
      )}
      {notice && (
        <AlertBox status="success" testId="archive-notice">
          {notice}
        </AlertBox>
      )}
      {!sessions && !error && <LoadingState label={zh.archiveLoading} className="py-10" />}
      {sessions && sessions.length === 0 && (
        <div
          data-testid="archive-empty"
          className="rounded-2xl border border-dashed border-border bg-surface px-4 py-10 text-center text-sm text-muted"
        >
          {zh.archiveEmpty}
        </div>
      )}
      {sessions?.map((s) => {
        const restoreBusy = busy?.id === s.id && busy.action === "restore";
        const deleteBusy = busy?.id === s.id && busy.action === "delete";
        return (
          <Card key={s.id} data-testid="archive-item" data-session-id={s.id} className="gap-3 p-4">
            <div className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <div data-testid="archive-item-title" className="break-words text-sm font-semibold text-foreground">
                  {s.title ?? zh.untitledSession}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                  <span>{formatRelativeTime(s.updatedAt)}</span>
                  {s.scenarioId ? (
                    <Chip color="accent" variant="soft" size="sm">
                      {scenarioLabel(s.scenarioId)}
                    </Chip>
                  ) : null}
                  <span>
                    {s.entryCount} {zh.archiveMessages}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="archive-restore"
                  isDisabled={busy !== null}
                  onPress={() => void restore(s)}
                  className="gap-1 text-xs"
                >
                  <RotateCcw size={13} />
                  {restoreBusy ? zh.archiveRestoring : zh.archiveRestore}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="archive-delete"
                  isDisabled={busy !== null}
                  onPress={() => void remove(s)}
                  className="gap-1 text-xs text-danger hover:bg-danger-soft"
                >
                  <Trash2 size={13} />
                  {deleteBusy ? zh.archiveDeleting : zh.archiveDelete}
                </Button>
              </div>
            </div>
          </Card>
        );
      })}
    </SettingsLayout>
  );
}
