import type {
  ContentBlock,
  PermissionRequest,
  QueuedMessage,
  RunStatus,
  SessionEntryView,
  SessionEvent,
  SessionInfo,
  SessionSnapshot,
  UsageInfo,
} from "@reprise-lab/protocol";

export type ToolStatus = "running" | "done" | "error" | "aborted" | "waiting";

export interface ToolView {
  callId: string;
  tool: string;
  args: unknown;
  status: ToolStatus;
  content: string;
  partial?: string;
  durationMs?: number;
}

export interface StreamingMessage {
  messageId: string;
  text: string;
  thinking: string;
}

export type ConnectionStatus = "connected" | "reconnecting" | "offline";

export type CompactionReason = "manual" | "threshold" | "overflow";

export interface SessionViewState {
  sessionId: string | null;
  info: SessionInfo | null;
  entries: SessionEntryView[];
  streaming: StreamingMessage | null;
  tools: Record<string, ToolView>;
  pendingPermissions: PermissionRequest[];
  queuedMessages: QueuedMessage[];
  usage: UsageInfo | null;
  lastSeq: number;
  runStatus: "idle" | "running";
  currentRunId: string | null;
  lastError: string | null;
  connection: ConnectionStatus;
  compacting: CompactionReason | null;
}

export const initialSessionState: SessionViewState = {
  sessionId: null,
  info: null,
  entries: [],
  streaming: null,
  tools: {},
  pendingPermissions: [],
  queuedMessages: [],
  usage: null,
  lastSeq: 0,
  runStatus: "idle",
  currentRunId: null,
  lastError: null,
  connection: "offline",
  compacting: null,
};

export function stateFromSnapshot(snapshot: SessionSnapshot, connection: ConnectionStatus = "connected"): SessionViewState {
  return {
    ...initialSessionState,
    sessionId: snapshot.info.id,
    info: snapshot.info,
    entries: snapshot.entries,
    pendingPermissions: snapshot.pendingPermissions,
    queuedMessages: snapshot.queuedMessages,
    usage: snapshot.usage ?? null,
    lastSeq: snapshot.lastSeq,
    runStatus: snapshot.runStatus === "idle" ? "idle" : "running",
    connection,
  };
}

export function deriveRunStatus(state: Pick<SessionViewState, "runStatus" | "pendingPermissions">): RunStatus {
  if (state.runStatus !== "running") return "idle";
  return state.pendingPermissions.length > 0 ? "awaiting_permission" : "running";
}

/** Session title: server-provided title, else derived from the first user message in the timeline. */
export function deriveSessionTitle(state: Pick<SessionViewState, "info" | "entries">): string | null {
  if (state.info?.title) return state.info.title;
  for (const e of state.entries) {
    if (e.author !== "user") continue;
    const text = e.blocks
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text;
    if (e.blocks.some((b) => b.type === "image")) return "[图片]";
  }
  return null;
}

function streamingBlocks(streaming: StreamingMessage): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (streaming.thinking) blocks.push({ type: "thinking", thinking: streaming.thinking });
  if (streaming.text) blocks.push({ type: "text", text: streaming.text });
  return blocks;
}

/**
 * Pure reducer: SessionViewState + SessionEvent -> SessionViewState.
 * Events are deduplicated by monotonic seq; snapshots reset lastSeq.
 */
export function applySessionEvent(state: SessionViewState, event: SessionEvent): SessionViewState {
  if (state.sessionId && event.sessionId !== state.sessionId) return state;
  if (event.seq <= state.lastSeq) return state;

  const next: SessionViewState = { ...state, lastSeq: event.seq };

  switch (event.type) {
    case "user.message": {
      const images = event.payload.images ?? [];
      const blocks: ContentBlock[] = [];
      if (event.payload.text) blocks.push({ type: "text", text: event.payload.text });
      for (const image of images) {
        blocks.push({
          type: "image",
          attachmentId: image.attachmentId,
          mimeType: image.mimeType ?? "image/png",
          ...(image.name ? { name: image.name } : {}),
        });
      }
      next.entries = [
        ...state.entries,
        {
          id: `local_user_${event.seq}`,
          parentId: null,
          ts: event.ts,
          author: "user",
          blocks,
        },
      ];
      break;
    }
    case "queue.updated": {
      next.queuedMessages = event.payload.items;
      break;
    }
    case "run.started": {
      next.runStatus = "running";
      next.currentRunId = event.payload.runId;
      next.lastError = null;
      break;
    }
    case "message.delta": {
      const p = event.payload;
      if (state.streaming && state.streaming.messageId === p.messageId) {
        next.streaming = {
          messageId: p.messageId,
          text: p.channel === "text" ? state.streaming.text + p.delta : state.streaming.text,
          thinking: p.channel === "thinking" ? state.streaming.thinking + p.delta : state.streaming.thinking,
        };
      } else {
        next.streaming = {
          messageId: p.messageId,
          text: p.channel === "text" ? p.delta : "",
          thinking: p.channel === "thinking" ? p.delta : "",
        };
      }
      break;
    }
    case "message.completed": {
      const p = event.payload;
      const entry: SessionEntryView = {
        id: p.messageId,
        parentId: null,
        ts: event.ts,
        author: "assistant",
        blocks: p.blocks,
        meta: {
          model: p.meta.model,
          provider: p.meta.provider,
          usage: p.meta.usage,
          stopReason: p.meta.stopReason,
          durationMs: p.meta.durationMs,
        },
      };
      next.entries = [...state.entries, entry];
      if (state.streaming && state.streaming.messageId === p.messageId) next.streaming = null;
      break;
    }
    case "tool.started": {
      const p = event.payload;
      next.tools = {
        ...state.tools,
        [p.callId]: { callId: p.callId, tool: p.tool, args: p.args, status: "running", content: "" },
      };
      break;
    }
    case "tool.updated": {
      const p = event.payload;
      const cur = state.tools[p.callId];
      if (cur) next.tools = { ...state.tools, [p.callId]: { ...cur, partial: p.partialOutput } };
      break;
    }
    case "tool.completed": {
      const p = event.payload;
      const cur = state.tools[p.callId];
      next.tools = {
        ...state.tools,
        [p.callId]: {
          callId: p.callId,
          tool: p.tool,
          args: cur?.args,
          status: p.isError ? "error" : "done",
          content: p.content,
          durationMs: p.durationMs,
        },
      };
      break;
    }
    case "permission.requested": {
      const p = event.payload;
      if (state.pendingPermissions.some((x) => x.requestId === p.requestId)) break;
      next.pendingPermissions = [
        ...state.pendingPermissions,
        { requestId: p.requestId, tool: p.tool, args: p.args, summary: p.summary, ts: event.ts },
      ];
      break;
    }
    case "permission.resolved": {
      next.pendingPermissions = state.pendingPermissions.filter((x) => x.requestId !== event.payload.requestId);
      break;
    }
    case "usage.updated": {
      const p = event.payload;
      const base = state.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      const nextUsage: UsageInfo = {
        ...base,
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        totalTokens: p.totalTokens,
      };
      if (typeof p.cost === "number") nextUsage.cost = p.cost;
      if (p.contextTokens !== undefined) nextUsage.contextTokens = p.contextTokens;
      if (p.contextWindow !== undefined) nextUsage.contextWindow = p.contextWindow;
      if (p.contextPercent !== undefined) nextUsage.contextPercent = p.contextPercent;
      next.usage = nextUsage;
      break;
    }
    case "compaction.started": {
      next.compacting = event.payload.reason;
      break;
    }
    case "compaction.completed": {
      next.compacting = null;
      const p = event.payload;
      if (!p.aborted && p.summary) {
        next.entries = [
          ...state.entries,
          {
            id: `local_summary_${event.seq}`,
            parentId: null,
            ts: event.ts,
            author: "summary",
            blocks: [{ type: "summary", summary: p.summary }],
          },
        ];
      }
      if (p.errorMessage) next.lastError = p.errorMessage;
      break;
    }
    case "run.completed": {
      next.runStatus = "idle";
      next.currentRunId = null;
      const completedRunId = event.payload.runId ?? state.currentRunId ?? undefined;
      if (state.streaming) {
        const blocks = streamingBlocks(state.streaming);
        if (blocks.length > 0) {
          next.entries = [
            ...next.entries,
            {
              id: state.streaming.messageId || `m_local_${event.seq}`,
              parentId: null,
              ts: event.ts,
              author: "assistant",
              blocks,
              meta: { stopReason: event.payload.stopReason },
              ...(completedRunId ? { runId: completedRunId } : {}),
            },
          ];
        }
        next.streaming = null;
      }
      if (event.payload.replyEntryId && event.payload.runId) {
        // The server persisted runId -> stable session entry id after the final reply was stored.
        // Replace the synthetic live id so feedback always posts against the stable reference.
        let index = -1;
        for (let i = next.entries.length - 1; i >= 0; i--) {
          const e = next.entries[i];
          if (
            e.author === "assistant" &&
            e.blocks.some((b) => b.type === "text" && b.text.trim().length > 0) &&
            !e.blocks.some((b) => b.type === "tool_call") &&
            (!e.runId || e.runId === event.payload.runId)
          ) {
            index = i;
            break;
          }
        }
        if (index >= 0) {
          const stableId = event.payload.replyEntryId;
          const runId = event.payload.runId;
          next.entries = next.entries.map((e, i) => (i === index ? { ...e, id: stableId, runId } : e));
        }
      } else if (completedRunId) {
        // No persisted stable entry id was announced: still bind the final assistant reply
        // of this run to its runId so run-scoped features (experience use/feedback) work.
        let index = -1;
        for (let i = next.entries.length - 1; i >= 0; i--) {
          const e = next.entries[i];
          if (
            e.author === "assistant" &&
            !e.runId &&
            e.blocks.some((b) => b.type === "text" && b.text.trim().length > 0) &&
            !e.blocks.some((b) => b.type === "tool_call")
          ) {
            index = i;
            break;
          }
        }
        if (index >= 0) {
          next.entries = next.entries.map((e, i) => (i === index ? { ...e, runId: completedRunId } : e));
        }
      }
      let toolsChanged = false;
      const tools: Record<string, ToolView> = { ...next.tools };
      for (const [id, t] of Object.entries(tools)) {
        if (t.status === "running") {
          tools[id] = { ...t, status: "aborted", content: t.content || "" };
          toolsChanged = true;
        }
      }
      if (toolsChanged) next.tools = tools;
      if (event.payload.stopReason === "error" && event.payload.error) {
        next.lastError = event.payload.error.message;
      }
      break;
    }
    case "error": {
      next.lastError = event.payload.message;
      break;
    }
    case "session.updated": {
      if (state.info) {
        const patch: Partial<SessionInfo> = {};
        if (event.payload.title !== undefined) patch.title = event.payload.title;
        if (event.payload.model !== undefined) patch.model = event.payload.model;
        if (Object.keys(patch).length > 0) next.info = { ...state.info, ...patch };
      }
      break;
    }
    default:
      break;
  }

  return next;
}
