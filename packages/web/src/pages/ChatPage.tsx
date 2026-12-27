import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { ContentBlock, PermissionDecision, RuntimeConfig, SlashCommandInfo } from "@reprise-lab/protocol";
import { api } from "../api";
import { Composer } from "../components/Composer";
import { ContextMeter } from "../components/ContextMeter";
import { Timeline } from "../components/Timeline";
import { zh } from "../i18n/zh";
import { useSessionStore } from "../state/sessionStore";
import { deriveSessionTitle } from "../state/reducer";
import { wsClient } from "../ws";

export function ChatPage({ config, onToggleSidebar }: { config: RuntimeConfig; onToggleSidebar: () => void }) {
  const { id: sessionId } = useParams<{ id: string }>();
  const info = useSessionStore((s) => s.info);
  const liveTitle = useSessionStore((s) => deriveSessionTitle(s));
  const runStatus = useSessionStore((s) => s.runStatus);
  const pendingCount = useSessionStore((s) => s.pendingPermissions.length);
  const connection = useSessionStore((s) => s.connection);
  const usage = useSessionStore((s) => s.usage);
  const compacting = useSessionStore((s) => s.compacting);
  const [commands, setCommands] = useState<SlashCommandInfo[]>([]);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);

  useEffect(() => {
    let cancelled = false;
    api
      .listCommands()
      .then((list) => {
        if (!cancelled) setCommands(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let subscribed = false;
    let synced = false;
    let syncing = false;
    let pendingResume = false;
    let sawDisconnect = wsClient.getStatus() !== "connected";
    useSessionStore.getState().reset();
    setSyncError(null);
    setActionError(null);
    setReady(false);

    const offEvent = wsClient.onEvent((event) => {
      if (event.sessionId === sessionId) useSessionStore.getState().applyEvent(event);
    });

    const sync = async (attempt = 0): Promise<void> => {
      if (disposed || syncing) return;
      syncing = true;
      try {
        const snapshot = await api.getSession(sessionId);
        if (disposed) return;
        useSessionStore.getState().loadSnapshot(snapshot);
        if (subscribed) {
          try {
            await wsClient.unsubscribe(sessionId);
          } catch {
            // ignore
          }
          subscribed = false;
        }
        const res = await wsClient.subscribe(sessionId, snapshot.lastSeq);
        if (disposed) return;
        subscribed = true;
        if (res.needSnapshot && attempt < 3) {
          syncing = false;
          await sync(attempt + 1);
          return;
        }
        synced = true;
        setReady(true);
        setSyncError(null);
      } catch (err) {
        if (!disposed) setSyncError(err instanceof Error ? err.message : String(err));
      } finally {
        syncing = false;
      }
      if (pendingResume && !disposed && synced) {
        pendingResume = false;
        void resume();
      }
    };

    // After a reconnect, first try event-level resume from the last applied seq; the hub
    // replays missed events or asks for a fresh snapshot if the gap is too large.
    const resume = async (): Promise<void> => {
      if (disposed) return;
      if (syncing) {
        pendingResume = true;
        return;
      }
      syncing = true;
      try {
        const afterSeq = useSessionStore.getState().lastSeq;
        const res = await wsClient.subscribe(sessionId, afterSeq);
        if (disposed) return;
        subscribed = true;
        if (res.needSnapshot) {
          syncing = false;
          await sync();
          return;
        }
        setReady(true);
        setSyncError(null);
        syncing = false;
      } catch {
        syncing = false;
        if (!disposed) await sync();
        return;
      }
      if (pendingResume && !disposed) {
        pendingResume = false;
        void resume();
      }
    };

    const offConn = wsClient.onConnection((status) => {
      if (disposed) return;
      if (status === "connected") {
        if (sawDisconnect) {
          sawDisconnect = false;
          if (synced) void resume();
          else void sync();
        }
      } else {
        sawDisconnect = true;
      }
    });

    void sync();

    return () => {
      disposed = true;
      offEvent();
      offConn();
      if (subscribed) void wsClient.unsubscribe(sessionId).catch(() => {});
    };
  }, [sessionId]);

  const tick = useSessionStore(
    (s) =>
      s.entries.length +
      (s.streaming?.text.length ?? 0) +
      (s.streaming?.thinking.length ?? 0) +
      s.pendingPermissions.length +
      (s.lastError ? 1 : 0),
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el && nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [tick]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  const running = runStatus === "running";
  const currentModel = info?.model ?? config.defaultModel ?? "";

  const modelOptions = useMemo(() => {
    const opts = [...config.models];
    if (currentModel && !opts.some((m) => `${m.provider}/${m.id}` === currentModel)) {
      const idx = currentModel.indexOf("/");
      const provider = idx > 0 ? currentModel.slice(0, idx) : "";
      const id = idx > 0 ? currentModel.slice(idx + 1) : currentModel;
      opts.push({ provider, id, label: currentModel });
    }
    return opts;
  }, [config.models, currentModel]);

  const send = async (text: string) => {
    if (!sessionId) return;
    if (text.startsWith("/")) {
      const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
      const cmdName = match?.[1]?.toLowerCase();
      const matched = cmdName ? commands.find((c) => c.name.toLowerCase() === cmdName) : undefined;
      if (match && cmdName && matched) {
        await wsClient.command(sessionId, { type: "slash", name: matched.name, args: match[2]?.trim() || undefined });
        return;
      }
    }
    await wsClient.command(sessionId, { type: "prompt", text });
  };

  const stop = async () => {
    if (!sessionId) return;
    await wsClient.command(sessionId, { type: "abort" });
  };

  const respondPermission = async (requestId: string, decision: PermissionDecision) => {
    if (!sessionId) return;
    await wsClient.command(sessionId, { type: "permission.respond", requestId, decision });
  };

  const switchModel = async (ref: string) => {
    if (!sessionId) return;
    const idx = ref.indexOf("/");
    if (idx <= 0 || idx === ref.length - 1) return;
    setActionError(null);
    try {
      await wsClient.command(sessionId, {
        type: "setModel",
        provider: ref.slice(0, idx),
        modelId: ref.slice(idx + 1),
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const compactNow = async () => {
    if (!sessionId) return;
    setActionError(null);
    try {
      await wsClient.command(sessionId, { type: "compact" });
    } catch (err) {
      if (!useSessionStore.getState().lastError) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const retryLast = async () => {
    if (!sessionId) return;
    const st = useSessionStore.getState();
    if (st.runStatus !== "idle") return;
    for (let i = st.entries.length - 1; i >= 0; i--) {
      const e = st.entries[i];
      if (e.author !== "user") continue;
      const text = e.blocks
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) {
        st.clearError();
        await wsClient.command(sessionId, { type: "prompt", text });
        return;
      }
    }
  };

  const title = liveTitle ?? zh.untitledSession;
  const controlsDisabled = connection !== "connected" || !ready || running || !!compacting;

  return (
    <div className="flex h-full min-h-0 flex-col">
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
            <div data-testid="session-title" className="truncate text-sm font-medium">
              {title}
            </div>
            {info?.scenarioId && (
              <span
                data-testid="session-scenario-badge"
                title={zh.scenarioSelectLabel}
                className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] text-[var(--accent)]"
              >
                {info.scenarioId}
              </span>
            )}
          </div>
        </div>
        {pendingCount > 0 && (
          <span className="rounded-full bg-[var(--warning-soft)] px-2 py-0.5 text-xs text-[var(--warning)]">
            {zh.permissionTitle}
          </span>
        )}
        {compacting && (
          <span
            data-testid="compacting-indicator"
            className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent)]"
          >
            {zh.compacting}
          </span>
        )}
        <ContextMeter usage={usage} />
        {usage?.totalTokens ? (
          <span className="hidden text-[11px] text-[var(--muted)] md:inline">tokens {usage.totalTokens}</span>
        ) : null}
        <Link
          to={sessionId ? `/replay/${sessionId}` : "/"}
          data-testid="replay-link"
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.replay}
        </Link>
        <button
          type="button"
          data-testid="compact-button"
          disabled={controlsDisabled}
          onClick={() => void compactNow()}
          title="/compact"
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {zh.compact}
        </button>
        <select
          data-testid="model-select"
          aria-label={zh.settingsModelSection}
          title={currentModel || zh.settingsModelSection}
          value={currentModel}
          disabled={controlsDisabled}
          onChange={(e) => void switchModel(e.target.value)}
          className="max-w-[180px] rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {modelOptions.length === 0 && <option value="">{zh.settingsModelNone}</option>}
          {modelOptions.map((m) => {
            const ref = `${m.provider}/${m.id}`;
            return (
              <option key={ref} value={ref}>
                {m.label}
              </option>
            );
          })}
        </select>
      </header>
      {actionError && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--danger-soft)] px-4 py-1 text-xs text-[var(--danger)]">
          <span className="break-words">{actionError}</span>
          <button type="button" className="shrink-0 underline" onClick={() => setActionError(null)}>
            {zh.dismiss}
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={onScroll}
        data-testid="timeline"
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {syncError && (
            <div className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]">
              {zh.sessionLoadError}：{syncError}
            </div>
          )}
          {!ready && !syncError && <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.syncing}</div>}
          {ready && <Timeline onRespondPermission={respondPermission} onRetry={retryLast} />}
        </div>
      </div>

      <Composer
        running={running}
        disabled={connection !== "connected" || !ready || !!compacting}
        commands={commands}
        onSend={send}
        onStop={stop}
      />
    </div>
  );
}
