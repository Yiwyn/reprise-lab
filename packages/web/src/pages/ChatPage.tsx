import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { Alert, Button, Chip } from "@heroui/react";
import { History, Minimize2, PanelLeft } from "lucide-react";
import type {
  ContentBlock,
  ImageAttachmentRef,
  PermissionDecision,
  RuntimeConfig,
  Scenario,
  SlashCommandInfo,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { Composer } from "../components/Composer";
import { ContextMeter } from "../components/ContextMeter";
import { Timeline } from "../components/Timeline";
import { ExperiencePreferenceControl } from "../components/m8/ExperiencePreferenceControl";
import { AlertBox, LoadingState, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";
import { getSelectedScenarioId, SCENARIO_PREF_EVENT } from "../scenarioPref";
import { useSessionStore } from "../state/sessionStore";
import { deriveSessionTitle } from "../state/reducer";
import { wsClient } from "../ws";

// First message typed on the /new draft page, delivered once the freshly created session is subscribed.
let pendingPrompt: { sessionId: string; text: string; images: ImageAttachmentRef[]; ts: number } | null = null;

function takePendingPrompt(sessionId: string): { text: string; images: ImageAttachmentRef[] } | null {
  if (!pendingPrompt || pendingPrompt.sessionId !== sessionId) return null;
  const { text, images, ts } = pendingPrompt;
  pendingPrompt = null;
  return Date.now() - ts > 30_000 ? null : { text, images };
}

export function ChatPage({ config, onToggleSidebar }: { config: RuntimeConfig; onToggleSidebar: () => void }) {
  const { id: sessionId } = useParams<{ id: string }>();
  const location = useLocation();
  const isDraft = !sessionId;
  const navigate = useNavigate();
  const info = useSessionStore((s) => s.info);
  const liveTitle = useSessionStore((s) => deriveSessionTitle(s));
  const runStatus = useSessionStore((s) => s.runStatus);
  const pendingCount = useSessionStore((s) => s.pendingPermissions.length);
  const queuedMessages = useSessionStore((s) => s.queuedMessages);
  const connection = useSessionStore((s) => s.connection);
  const usage = useSessionStore((s) => s.usage);
  const compacting = useSessionStore((s) => s.compacting);
  const [commands, setCommands] = useState<SlashCommandInfo[]>([]);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [draftModel, setDraftModel] = useState<string | null>(null);
  const [draftScenario, setDraftScenario] = useState<Scenario | null>(null);
  const [draftScenarioCount, setDraftScenarioCount] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const [composerHeight, setComposerHeight] = useState(0);
  const nearBottomRef = useRef(true);

  // Draft (/new): reflect the scenario currently preselected in the sidebar; reset on entering a real session.
  useEffect(() => {
    if (!isDraft) {
      setDraftModel(null);
      return;
    }
    let cancelled = false;
    let seq = 0;
    const load = () => {
      const current = ++seq;
      const sid = getSelectedScenarioId();
      api
        .listScenarios()
        .then((list) => {
          if (cancelled || current !== seq) return;
          setDraftScenarioCount(list.length);
          setDraftScenario(sid ? (list.find((s) => s.id === sid) ?? null) : null);
        })
        .catch(() => {
          if (cancelled || current !== seq) return;
          setDraftScenarioCount(null);
          setDraftScenario(null);
        });
    };
    load();
    window.addEventListener(SCENARIO_PREF_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(SCENARIO_PREF_EVENT, load);
    };
  }, [isDraft]);

  // Entering the draft page drops any state left over from the previously viewed session.
  useEffect(() => {
    if (sessionId) return;
    useSessionStore.getState().reset();
    setReady(false);
    setSyncError(null);
    setActionError(null);
  }, [sessionId]);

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

  const entryCount = useSessionStore((s) => s.entries.length);
  const userTurnCount = useSessionStore((s) => s.entries.reduce((n, e) => n + (e.author === "user" ? 1 : 0), 0));
  const tick = useSessionStore(
    (s) =>
      s.entries.length +
      (s.streaming?.text.length ?? 0) +
      (s.streaming?.thinking.length ?? 0) +
      s.pendingPermissions.length +
      (s.lastError ? 1 : 0),
  );

  const pinToBottom = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  // Follow streaming / timeline growth, and composer growth (queued rows, attachments, multiline
  // input) so the floating composer never covers the latest content while pinned to the bottom.
  useEffect(() => {
    if (nearBottomRef.current) pinToBottom();
  }, [tick, composerHeight]);

  // Entering a conversation (or finishing its initial sync) always starts pinned to the bottom.
  useEffect(() => {
    if (!ready) return;
    nearBottomRef.current = true;
    pinToBottom();
  }, [sessionId, ready]);

  // D04 evidence deep-link: scroll to the referenced original entry and mark it briefly.
  useEffect(() => {
    if (!ready) return;
    const entryId = new URLSearchParams(location.search).get("entry");
    if (!entryId) return;
    const timer = window.setTimeout(() => {
      const el = document.getElementById(`entry-${entryId}`);
      if (!el) return;
      nearBottomRef.current = false;
      el.dataset.evidenceHighlight = "true";
      el.scrollIntoView({ block: "center" });
      el.style.outline = "2px solid var(--accent)";
      el.style.outlineOffset = "4px";
      el.style.borderRadius = "14px";
    }, 60);
    return () => window.clearTimeout(timer);
  }, [location.search, ready, entryCount]);

  // Content height can change without a tick (images, code highlighting, permission cards);
  // keep the view pinned to the bottom when the user was already there.
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (nearBottomRef.current) pinToBottom();
          })
        : null;
    observer?.observe(content);
    return () => observer?.disconnect();
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  // The composer floats over the timeline, so reserve its height at the bottom of the scroll area.
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const update = () => setComposerHeight(el.getBoundingClientRect().height);
    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, []);

  const running = runStatus === "running";
  const currentModel = isDraft
    ? (draftModel ?? draftScenario?.model ?? config.defaultModel ?? "")
    : (info?.model ?? config.defaultModel ?? "");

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

  const send = async (text: string, images: ImageAttachmentRef[] = []) => {
    if (!sessionId) return;
    if (images.length === 0 && text.startsWith("/")) {
      const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
      const cmdName = match?.[1]?.toLowerCase();
      const matched = cmdName ? commands.find((c) => c.name.toLowerCase() === cmdName) : undefined;
      if (match && cmdName && matched) {
        await wsClient.command(sessionId, { type: "slash", name: matched.name, args: match[2]?.trim() || undefined });
        return;
      }
    }
    const command = (type: "prompt" | "followUp") =>
      wsClient.command(sessionId, { type, text, ...(images.length > 0 ? { images } : {}) });
    const busy = useSessionStore.getState().runStatus === "running";
    try {
      await command(busy ? "followUp" : "prompt");
    } catch (err) {
      // The client's run state can lag the server's; retry once with the other mode.
      const code = (err as { code?: unknown } | null)?.code;
      if (!busy && code === "BUSY") await command("followUp");
      else if (busy && code === "INVALID_STATE") await command("prompt");
      else throw err;
    }
  };

  const steerQueued = async (id: string) => {
    if (!sessionId) return;
    await wsClient.command(sessionId, { type: "queue.steer", id });
  };

  const removeQueued = async (id: string) => {
    if (!sessionId) return;
    await wsClient.command(sessionId, { type: "queue.remove", id });
  };

  const sendDraft = async (text: string, images: ImageAttachmentRef[] = []) => {
    const scenarioId = draftScenario?.id;
    if (!scenarioId) {
      setActionError(draftScenarioCount === 0 ? zh.scenarioRequiredNoScenarios : zh.scenarioRequiredDraft);
      return;
    }
    const info = await api.createSession({
      scenarioId,
      ...(draftModel ? { model: draftModel } : {}),
    });
    pendingPrompt = { sessionId: info.id, text, images, ts: Date.now() };
    navigate(`/sessions/${info.id}`, { replace: true });
  };

  // Deliver the draft's first message once the new session is synced and subscribed.
  useEffect(() => {
    if (!sessionId || !ready) return;
    const pending = takePendingPrompt(sessionId);
    if (!pending) return;
    void send(pending.text, pending.images).catch((err) => {
      setActionError(err instanceof Error ? err.message : String(err));
    });
  }, [sessionId, ready]);

  const stop = async () => {
    if (!sessionId) return;
    await wsClient.command(sessionId, { type: "abort" });
  };

  const respondPermission = async (requestId: string, decision: PermissionDecision) => {
    if (!sessionId) return;
    await wsClient.command(sessionId, { type: "permission.respond", requestId, decision });
  };

  const switchModel = async (ref: string) => {
    const idx = ref.indexOf("/");
    if (idx <= 0 || idx === ref.length - 1) return;
    setActionError(null);
    if (isDraft) {
      setDraftModel(ref);
      return;
    }
    if (!sessionId) return;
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
      const images: ImageAttachmentRef[] = e.blocks
        .filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image")
        .map((b) => ({ attachmentId: b.attachmentId, mimeType: b.mimeType, ...(b.name ? { name: b.name } : {}) }));
      if (text || images.length > 0) {
        st.clearError();
        await wsClient.command(sessionId, {
          type: "prompt",
          text,
          ...(images.length > 0 ? { images } : {}),
        });
        return;
      }
    }
  };

  const title = isDraft ? zh.newSession : (liveTitle ?? zh.untitledSession);
  const scenarioBadge = isDraft ? (draftScenario?.id ?? null) : (info?.scenarioId ?? null);
  const connected = connection === "connected";
  const draftNeedsScenario = isDraft && !draftScenario;
  const sessionNeedsScenario = !isDraft && ready && !info?.scenarioId;
  const scenarioBlocked = draftNeedsScenario || sessionNeedsScenario;
  const scenarioBlockedHint = draftNeedsScenario
    ? draftScenarioCount === 0
      ? zh.scenarioRequiredNoScenarios
      : zh.scenarioRequiredDraft
    : zh.scenarioRequiredSession;
  const compactDisabled = isDraft || !connected || !ready || running || !!compacting;
  const modelDisabled = !connected || (!isDraft && (!ready || running || !!compacting));
  const composerDisabled = !connected || (!isDraft && (!ready || !!compacting)) || scenarioBlocked;
  const composerDisabledPlaceholder = !connected ? zh.connectionOffline : scenarioBlocked ? scenarioBlockedHint : undefined;

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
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
            <div data-testid="session-title" className="truncate text-sm font-semibold text-foreground">
              {title}
            </div>
            {scenarioBadge && (
              <Chip color="accent" variant="soft" size="sm" data-testid="session-scenario-badge">
                {scenarioBadge}
              </Chip>
            )}
          </div>
        </div>
        {pendingCount > 0 && (
          <Chip color="warning" variant="soft" size="sm">
            {zh.permissionTitle}
          </Chip>
        )}
        {compacting && (
          <Chip color="accent" variant="soft" size="sm" data-testid="compacting-indicator">
            {zh.compacting}
          </Chip>
        )}
        <ContextMeter usage={usage} />
        {usage?.totalTokens ? (
          <span className="hidden text-[11px] tabular-nums text-muted md:inline">tokens {usage.totalTokens}</span>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="replay-link"
          isDisabled={!sessionId}
          onPress={() => navigate(sessionId ? `/replay/${sessionId}` : "/")}
          className="gap-1.5"
        >
          <History size={14} />
          {zh.replay}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="compact-button"
          isDisabled={compactDisabled}
          onPress={() => void compactNow()}
          className="gap-1.5"
        >
          <Minimize2 size={14} />
          {zh.compact}
        </Button>
        <SelectField
          testId="model-select"
          ariaLabel={zh.settingsModelSection}
          value={currentModel}
          isDisabled={modelDisabled}
          onChange={(ref) => void switchModel(ref)}
          options={
            modelOptions.length === 0
              ? [{ value: "", label: zh.settingsModelNone }]
              : modelOptions.map((m) => ({ value: `${m.provider}/${m.id}`, label: m.label }))
          }
          className="w-48 shrink-0 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:py-0 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate [&_[data-slot=select-value]]:text-xs [&_[data-slot=select-value]]:whitespace-nowrap"
        />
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

      <div
        ref={scrollRef}
        onScroll={onScroll}
        data-testid="timeline"
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 pt-5"
        style={{ paddingBottom: composerHeight > 0 ? composerHeight + 16 : 134 }}
      >
        <div ref={contentRef} className="mx-auto flex max-w-3xl flex-col gap-4">
          {isDraft ? (
            draftScenario ? (
              <div className="py-12 text-center text-sm text-muted">{zh.emptyTimeline}</div>
            ) : (
              <div data-testid="scenario-required-notice" className="py-12 text-center text-sm text-muted">
                {scenarioBlockedHint}
              </div>
            )
          ) : (
            <>
              {syncError && <AlertBox status="danger">{zh.sessionLoadError}：{syncError}</AlertBox>}
              {!ready && !syncError && <LoadingState label={zh.syncing} className="py-8" />}
              {ready && !info?.scenarioId && (
                <AlertBox status="warning" testId="session-scenario-required">
                  {zh.scenarioRequiredSession}
                </AlertBox>
              )}
              {ready && (
                <Timeline
                  onRespondPermission={respondPermission}
                  onRetry={retryLast}
                  feedbackEnabled={config.accessRole !== "normal"}
                />
              )}
            </>
          )}
        </div>
      </div>

      <div ref={composerRef} className="absolute inset-x-0 bottom-0 z-10">
        <Composer
          running={isDraft ? false : running}
          disabled={composerDisabled}
          disabledPlaceholder={composerDisabledPlaceholder}
          commands={commands}
          queuedMessages={isDraft ? [] : queuedMessages}
          onSend={(text, images) => (isDraft ? sendDraft(text, images) : send(text, images))}
          onStop={stop}
          onSteerQueued={steerQueued}
          onRemoveQueued={removeQueued}
          topSlot={
            !isDraft && sessionId ? (
              <ExperiencePreferenceControl
                sessionId={sessionId}
                enabled={connected && ready && !scenarioBlocked}
                userTurnCount={userTurnCount}
              />
            ) : undefined
          }
        />
      </div>
    </div>
  );
}
