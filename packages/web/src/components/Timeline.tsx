import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Button } from "@heroui/react";
import { ChevronDown, ChevronRight, GitFork, ListTree } from "lucide-react";
import type {
  ContentBlock,
  EvalFeedbackInput,
  EvalFeedbackView,
  ExperienceUseView,
  ExperienceVote,
  ImageAttachmentRef,
  PermissionDecision,
  SessionEntryView,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { useSessionStore } from "../state/sessionStore";
import type { ToolStatus, ToolView } from "../state/reducer";
import { AttachmentImage } from "./AttachmentImage";
import { FeedbackControls, type FeedbackSubmitPayload } from "./FeedbackControls";
import { Markdown } from "./Markdown";
import {
  ExperienceUseFooter,
  type ExperienceUseBinding,
  type ExperienceUseEntry,
} from "./m8/ExperienceUseFooter";
import { describeError } from "./m8/helpers";
import { PermissionCard } from "./PermissionCard";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallCard, formatDuration, type ToolCardData } from "./ToolCallCard";

type ToolResultBlock = Extract<ContentBlock, { type: "tool_result" }>;
type ToolCallBlock = Extract<ContentBlock, { type: "tool_call" }>;

const EMPTY_TOOLS: Record<string, ToolView> = {};

function resolveToolData(
  block: ToolCallBlock,
  tools: Record<string, ToolView>,
  toolResults: Map<string, ToolResultBlock>,
): ToolCardData {
  const live = tools[block.id];
  const hist = toolResults.get(block.id);
  const status: ToolStatus = live?.status ?? (hist ? (hist.isError ? "error" : "done") : "waiting");
  return {
    callId: block.id,
    tool: block.name,
    args: block.arguments ?? live?.args,
    status,
    content: live?.content ?? hist?.content ?? "",
    partial: live?.partial,
    durationMs: live?.durationMs ?? hist?.durationMs,
  };
}

function ForkButton({ onFork }: { onFork: () => void }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      data-testid="fork-entry"
      onPress={onFork}
      className="h-6 shrink-0 gap-1 px-1.5 text-[11px] font-normal text-muted"
    >
      <GitFork size={12} />
      {zh.forkFromHere}
    </Button>
  );
}

function UserBubble({
  text,
  images = [],
  onFork,
}: {
  text: string;
  images?: ImageAttachmentRef[];
  onFork?: () => void;
}) {
  return (
    <div data-testid="user-message" className="flex items-start justify-end gap-2">
      {onFork && <ForkButton onFork={onFork} />}
      <div className="flex max-w-[85%] flex-col items-end gap-2">
        {images.length > 0 && (
          <div data-testid="user-message-images" className="flex flex-wrap justify-end gap-2">
            {images.map((image, index) => (
              <AttachmentImage
                key={`${image.attachmentId}-${index}`}
                attachmentId={image.attachmentId}
                alt={image.name ?? zh.imageAlt}
              />
            ))}
          </div>
        )}
        {text ? (
          <div className="whitespace-pre-wrap break-words rounded-2xl rounded-tr-md bg-accent px-3.5 py-2.5 text-sm text-accent-foreground shadow-surface">
            {text}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function BlockView({
  block,
  tools,
  toolResults,
  durationMs,
}: {
  block: ContentBlock;
  tools: Record<string, ToolView>;
  toolResults: Map<string, ToolResultBlock>;
  durationMs?: number;
}) {
  if (block.type === "thinking") return <ThinkingBlock text={block.thinking} durationMs={durationMs} />;
  if (block.type === "text") {
    return (
      <div className="rounded-2xl rounded-tl-md border border-separator bg-surface px-4 py-3 text-sm text-foreground shadow-surface">
        <Markdown text={block.text} />
      </div>
    );
  }
  if (block.type === "tool_call") return <ToolCallCard data={resolveToolData(block, tools, toolResults)} />;
  return null;
}

function AssistantBubble({
  entry,
  tools,
  toolResults,
  onFork,
  footer,
}: {
  entry: SessionEntryView;
  tools: Record<string, ToolView>;
  toolResults: Map<string, ToolResultBlock>;
  onFork?: () => void;
  footer?: ReactNode;
}) {
  if (entry.blocks.length === 0) return null;
  const duration = formatDuration(entry.meta?.durationMs);
  return (
    <div data-testid="assistant-message" className="max-w-full">
      <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted">
        <span>
          {zh.assistantLabel}
          {entry.meta?.model ? ` · ${entry.meta.model}` : ""}
          {duration ? ` · ${duration}` : ""}
        </span>
        {onFork && <ForkButton onFork={onFork} />}
      </div>
      <div className="space-y-1.5">
        {entry.blocks.map((b, i) => (
          <BlockView key={i} block={b} tools={tools} toolResults={toolResults} />
        ))}
      </div>
      {footer}
    </div>
  );
}

/** One step inside the process fold: its thinking/text/tool blocks, stacked in order. */
function ProcessStep({
  entry,
  tools,
  toolResults,
  onFork,
}: {
  entry: SessionEntryView;
  tools: Record<string, ToolView>;
  toolResults: Map<string, ToolResultBlock>;
  onFork?: () => void;
}) {
  return (
    <div data-testid="process-step" className="space-y-1.5">
      {entry.blocks.map((b, i) => (
        <BlockView key={i} block={b} tools={tools} toolResults={toolResults} durationMs={entry.meta?.durationMs} />
      ))}
      {onFork && <ForkButton onFork={onFork} />}
    </div>
  );
}

function isProcessEntry(entry: SessionEntryView): boolean {
  return entry.author === "assistant" && entry.blocks.some((b) => b.type === "tool_call");
}

/** Outer fold for the intermediate agent steps of a turn (thinking + tool calls), kept collapsed by default. */
function ProcessGroup({
  entries,
  tools,
  toolResults,
  onFork,
}: {
  entries: SessionEntryView[];
  tools: Record<string, ToolView>;
  toolResults: Map<string, ToolResultBlock>;
  onFork?: (entryId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  let toolCalls = 0;
  let running = false;
  for (const e of entries) {
    for (const b of e.blocks) {
      if (b.type !== "tool_call") continue;
      toolCalls += 1;
      const status = tools[b.id]?.status;
      if (status === "running" || status === "waiting") running = true;
    }
  }
  return (
    <div data-testid="process-group" className="rounded-xl border border-separator bg-surface-secondary/30">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="process-group-toggle"
        className="flex w-full items-center rounded-xl px-3 py-1.5 text-left text-muted transition-colors hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1.5 text-xs leading-4">
          {open ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
          <ListTree size={13} className="shrink-0" />
          <span>{zh.processFold}</span>
          <span className="tabular-nums text-muted/70">
            {entries.length} {zh.processSteps} · {toolCalls} {zh.processToolCalls}
          </span>
          {running && (
            <>
              <span className="ml-0.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-muted" />
              <span>{zh.processRunning}</span>
            </>
          )}
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-separator px-3 py-3">
          {entries.map((e) => (
            <ProcessStep
              key={e.id}
              entry={e}
              tools={tools}
              toolResults={toolResults}
              onFork={onFork ? () => onFork(e.id) : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SummaryDivider({ summary }: { summary: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-dashed border-border px-3 py-2 text-xs text-muted">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="rounded-md text-muted outline-none transition-colors hover:text-foreground focus-visible:bg-surface-secondary"
      >
        <span className="inline-flex items-center gap-1 text-xs leading-4">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {zh.compactionDivider}
        </span>
      </button>
      {open && <pre className="mt-1 whitespace-pre-wrap break-words text-xs text-foreground">{summary}</pre>}
    </div>
  );
}

function StreamingBubble({ thinking, text }: { thinking: string; text: string }) {
  return (
    <div data-testid="streaming-message" className="max-w-full">
      <div className="mb-1.5 text-xs font-medium text-muted">{zh.assistantLabel}</div>
      <div className="space-y-1.5">
        {thinking && <ThinkingBlock text={thinking} streaming={!text} />}
        {text && (
          <div className="whitespace-pre-wrap break-words rounded-2xl rounded-tl-md border border-separator bg-surface px-4 py-3 text-sm text-foreground shadow-surface">
            {text}
            <span className="caret-blink" />
          </div>
        )}
      </div>
    </div>
  );
}

export interface FeedbackViewBinding {
  items: Record<string, EvalFeedbackView>;
  busyEntryId: string | null;
  errors: Record<string, string>;
  onSubmit: (entryId: string, payload: FeedbackSubmitPayload) => Promise<boolean>;
  onClear: (entryId: string) => Promise<boolean>;
  onRetry: (entryId: string) => void;
}

function hasFeedbackEligibleText(entry: SessionEntryView): boolean {
  return entry.blocks.some((block) => block.type === "text" && block.text.trim().length > 0);
}

/** Render a list of session entries as chat bubbles. Shared by the live timeline and the replay page. */
export function EntriesView({
  entries,
  tools = EMPTY_TOOLS,
  onFork,
  feedback,
  experienceUse,
}: {
  entries: SessionEntryView[];
  tools?: Record<string, ToolView>;
  onFork?: (entryId: string) => void;
  feedback?: FeedbackViewBinding;
  /** Live-only experience-use explanation / feedback. Omitted on replay (never recompute old policy). */
  experienceUse?: ExperienceUseBinding;
}) {
  const toolResults = useMemo(() => {
    const map = new Map<string, ToolResultBlock>();
    for (const e of entries) {
      if (e.author !== "tool") continue;
      for (const b of e.blocks) {
        if (b.type === "tool_result") map.set(b.toolCallId, b);
      }
    }
    return map;
  }, [entries]);

  const items: ReactNode[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.author === "user") {
      const text = entry.blocks
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const images: ImageAttachmentRef[] = entry.blocks
        .filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image")
        .map((b) => ({ attachmentId: b.attachmentId, mimeType: b.mimeType, ...(b.name ? { name: b.name } : {}) }));
      items.push(
        <div key={entry.id} id={`entry-${entry.id}`} data-entry-id={entry.id} className="scroll-mt-24">
          <UserBubble text={text} images={images} onFork={onFork ? () => onFork(entry.id) : undefined} />
        </div>,
      );
    } else if (entry.author === "summary") {
      const s = entry.blocks.find((b) => b.type === "summary");
      items.push(<SummaryDivider key={entry.id} summary={s?.type === "summary" ? s.summary : ""} />);
    } else if (entry.author === "assistant") {
      if (isProcessEntry(entry)) {
        // Collect the consecutive tool-calling steps of this turn (tool results don't render on their own).
        const group: SessionEntryView[] = [entry];
        let j = i + 1;
        while (j < entries.length) {
          const next = entries[j];
          if (next.author === "tool") {
            j++;
            continue;
          }
          if (next.author === "assistant" && isProcessEntry(next)) {
            group.push(next);
            j++;
            continue;
          }
          break;
        }
        items.push(
          <div key={entry.id} id={`entry-${entry.id}`} data-entry-id={entry.id} className="scroll-mt-24">
            <ProcessGroup
              entries={group}
              tools={tools}
              toolResults={toolResults}
              onFork={onFork}
            />
          </div>,
        );
        i = j - 1;
      } else {
        const eligibleFeedback =
          feedback && entry.runId && !isProcessEntry(entry) && hasFeedbackEligibleText(entry);
        const eligibleExperienceUse = Boolean(
          experienceUse && entry.runId && !isProcessEntry(entry) && hasFeedbackEligibleText(entry),
        );
        const footer =
          eligibleFeedback || eligibleExperienceUse ? (
            <>
              {eligibleFeedback && entry.runId && (
                <FeedbackControls
                  entryId={entry.id}
                  view={feedback!.items[entry.id]}
                  busy={feedback!.busyEntryId === entry.id}
                  error={feedback!.errors[entry.id] ?? null}
                  onSubmit={(payload) => feedback!.onSubmit(entry.id, payload)}
                  onClear={() => feedback!.onClear(entry.id)}
                  onRetry={() => feedback!.onRetry(entry.id)}
                />
              )}
              {eligibleExperienceUse && entry.runId && (
                <ExperienceUseFooter runId={entry.runId} binding={experienceUse!} />
              )}
            </>
          ) : undefined;
        items.push(
          <div key={entry.id} id={`entry-${entry.id}`} data-entry-id={entry.id} className="scroll-mt-24">
            <AssistantBubble
              entry={entry}
              tools={tools}
              toolResults={toolResults}
              onFork={onFork ? () => onFork(entry.id) : undefined}
              footer={footer}
            />
          </div>,
        );
      }
    }
  }
  return <>{items}</>;
}

function newFeedbackRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `ui-feedback-${crypto.randomUUID()}`;
    }
  } catch {
    // fall through
  }
  return `ui-feedback-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function Timeline({
  onRespondPermission,
  onRetry,
  feedbackEnabled = false,
}: {
  onRespondPermission: (requestId: string, decision: PermissionDecision) => Promise<void>;
  onRetry?: () => Promise<void>;
  feedbackEnabled?: boolean;
}) {
  const state = useSessionStore();
  const sessionId = state.sessionId;
  const [feedbackItems, setFeedbackItems] = useState<Record<string, EvalFeedbackView>>({});
  const feedbackItemsRef = useRef<Record<string, EvalFeedbackView>>({});
  const [feedbackBusy, setFeedbackBusy] = useState<string | null>(null);
  const feedbackBusyRef = useRef<string | null>(null);
  const [feedbackErrors, setFeedbackErrors] = useState<Record<string, string>>({});
  const lastAttemptRef = useRef<Map<string, EvalFeedbackInput>>(new Map());

  // ---- experience use explanation + feedback (per run, live only) ----------
  const [expViews, setExpViews] = useState<Record<string, ExperienceUseEntry>>({});
  const expViewsRef = useRef<Record<string, ExperienceUseEntry>>({});
  const expTokenRef = useRef(0);
  const [expBusy, setExpBusy] = useState<string | null>(null);
  const expBusyRef = useRef<string | null>(null);
  const [expErrors, setExpErrors] = useState<Record<string, string>>({});

  const setItems = (updater: (prev: Record<string, EvalFeedbackView>) => Record<string, EvalFeedbackView>) => {
    setFeedbackItems((prev) => {
      const next = updater(prev);
      feedbackItemsRef.current = next;
      return next;
    });
  };

  useEffect(() => {
    setItems(() => ({}));
    setFeedbackErrors({});
    lastAttemptRef.current.clear();
    feedbackBusyRef.current = null;
    setFeedbackBusy(null);
    // Session switch invalidates any in-flight experience-use lookups.
    expTokenRef.current += 1;
    expViewsRef.current = {};
    setExpViews({});
    setExpErrors({});
    expBusyRef.current = null;
    setExpBusy(null);
    if (!feedbackEnabled || !sessionId) return;
    let cancelled = false;
    api
      .getEvalFeedback(sessionId)
      .then((res) => {
        if (cancelled) return;
        const map: Record<string, EvalFeedbackView> = {};
        for (const item of res.items) map[item.entryId] = item;
        setItems(() => map);
      })
      .catch(() => {
        // Feedback state is optional: load failures must never block the conversation.
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, feedbackEnabled]);

  const sendFeedbackInput = async (entryId: string, input: EvalFeedbackInput): Promise<boolean> => {
    if (!feedbackEnabled) return false;
    if (feedbackBusyRef.current === entryId) return false;
    feedbackBusyRef.current = entryId;
    setFeedbackBusy(entryId);
    lastAttemptRef.current.set(entryId, input);
    try {
      const view = await api.putEvalFeedback(entryId, input);
      setItems((prev) => ({ ...prev, [entryId]: view }));
      setFeedbackErrors((prev) => {
        const next = { ...prev };
        delete next[entryId];
        return next;
      });
      lastAttemptRef.current.delete(entryId);
      return true;
    } catch (err) {
      setFeedbackErrors((prev) => ({
        ...prev,
        [entryId]: err instanceof Error ? err.message : String(err),
      }));
      return false;
    } finally {
      feedbackBusyRef.current = null;
      setFeedbackBusy(null);
    }
  };

  const submitFeedback = async (entryId: string, payload: FeedbackSubmitPayload): Promise<boolean> => {
    if (!sessionId) return false;
    const current = feedbackItemsRef.current[entryId];
    const input: EvalFeedbackInput = {
      requestId: newFeedbackRequestId(),
      sessionId,
      expectedRevision: current?.revision ?? 0,
      rating: payload.rating,
      ...(payload.reasonCode ? { reasonCode: payload.reasonCode } : {}),
      ...(payload.note ? { note: payload.note } : {}),
    };
    return await sendFeedbackInput(entryId, input);
  };

  const clearFeedback = async (entryId: string): Promise<boolean> => {
    if (!sessionId) return false;
    const current = feedbackItemsRef.current[entryId];
    const input: EvalFeedbackInput = {
      requestId: newFeedbackRequestId(),
      sessionId,
      expectedRevision: current?.revision ?? 0,
      rating: "clear",
    };
    return await sendFeedbackInput(entryId, input);
  };

  const retryFeedback = (entryId: string) => {
    const input = lastAttemptRef.current.get(entryId);
    if (input) void sendFeedbackInput(entryId, input);
  };

  // Lazily fetch per-run experience use for final assistant replies that carry a runId.
  // Run-scoped data only: no source ids, other cards, scores or old sessions are shown.
  useEffect(() => {
    if (!sessionId) return;
    const runIds = new Set<string>();
    for (const e of state.entries) {
      if (
        e.author === "assistant" &&
        e.runId &&
        !e.blocks.some((b) => b.type === "tool_call") &&
        e.blocks.some((b) => b.type === "text" && b.text.trim().length > 0)
      ) {
        runIds.add(e.runId);
      }
    }
    for (const runId of runIds) {
      if (expViewsRef.current[runId]) continue;
      const loadingMap: Record<string, ExperienceUseEntry> = { ...expViewsRef.current, [runId]: "loading" };
      expViewsRef.current = loadingMap;
      setExpViews(loadingMap);
      const token = expTokenRef.current;
      api
        .getExperienceUse(sessionId, runId)
        .then((view) => {
          if (expTokenRef.current !== token) return;
          const updated: Record<string, ExperienceUseEntry> = { ...expViewsRef.current, [runId]: view };
          expViewsRef.current = updated;
          setExpViews(updated);
        })
        .catch(() => {
          if (expTokenRef.current !== token) return;
          const updated: Record<string, ExperienceUseEntry> = { ...expViewsRef.current, [runId]: "error" };
          expViewsRef.current = updated;
          setExpViews(updated);
        });
    }
  }, [state.entries, sessionId]);

  const voteExperience = async (runId: string, useRef: string, vote: ExperienceVote): Promise<boolean> => {
    if (!sessionId) return false;
    if (expBusyRef.current === useRef) return false;
    expBusyRef.current = useRef;
    setExpBusy(useRef);
    setExpErrors((prev) => {
      const next = { ...prev };
      delete next[useRef];
      return next;
    });
    try {
      const res = await api.putExperienceFeedback(sessionId, runId, {
        useRef,
        vote,
        requestId: newFeedbackRequestId(),
      });
      const cur = expViewsRef.current[runId];
      if (cur && cur !== "loading" && cur !== "error") {
        const updatedView: ExperienceUseView = {
          ...cur,
          items: cur.items.map((item) => (item.useRef === res.useRef ? { ...item, vote: res.vote } : item)),
        };
        const updated: Record<string, ExperienceUseEntry> = { ...expViewsRef.current, [runId]: updatedView };
        expViewsRef.current = updated;
        setExpViews(updated);
      }
      return true;
    } catch (err) {
      const d = describeError(err);
      setExpErrors((prev) => ({ ...prev, [useRef]: d.headline ?? d.message }));
      return false;
    } finally {
      expBusyRef.current = null;
      setExpBusy(null);
    }
  };

  const experienceUseBinding: ExperienceUseBinding = {
    views: expViews,
    busyUseRef: expBusy,
    errors: expErrors,
    onVote: voteExperience,
  };

  const empty =
    state.entries.length === 0 && !state.streaming && state.pendingPermissions.length === 0 && !state.lastError;

  return (
    <div className="flex flex-col gap-4">
      {empty && <div className="py-12 text-center text-sm text-muted">{zh.emptyTimeline}</div>}
      <EntriesView
        entries={state.entries}
        tools={state.tools}
        experienceUse={experienceUseBinding}
        feedback={
          feedbackEnabled
            ? {
                items: feedbackItems,
                busyEntryId: feedbackBusy,
                errors: feedbackErrors,
                onSubmit: submitFeedback,
                onClear: clearFeedback,
                onRetry: retryFeedback,
              }
            : undefined
        }
      />
      {state.streaming && <StreamingBubble thinking={state.streaming.thinking} text={state.streaming.text} />}
      {state.pendingPermissions.map((p) => (
        <PermissionCard key={p.requestId} request={p} onRespond={onRespondPermission} />
      ))}
      {state.lastError && (
        <Alert status="danger" role="alert" className="items-center">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description className="break-words text-sm text-danger-soft-foreground">{state.lastError}</Alert.Description>
          </Alert.Content>
          <div className="flex shrink-0 items-center gap-1">
            {state.runStatus === "idle" && onRetry && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="error-retry"
                onPress={() => void onRetry().catch(() => {})}
              >
                {zh.retrySend}
              </Button>
            )}
            <Button type="button" size="sm" variant="ghost" onPress={() => useSessionStore.getState().clearError()}>
              {zh.dismiss}
            </Button>
          </div>
        </Alert>
      )}
    </div>
  );
}
