// Inline pi extension factory used by the M0 spike.
// Wires the four interception seams and the custom entry API to a plain state object.
import { Type } from "typebox";

/**
 * @param {{
 *   tag: string;
 *   memoryNote: string;
 *   gate: (event: any) => Promise<"allow" | "deny"> | "allow" | "deny";
 *   events: any[];
 *   replacePayload?: boolean;
 * }} state
 */
export function seamExtension(state) {
  return (pi) => {
    pi.on("session_start", async (event, ctx) => {
      state.events.push({ hook: "session_start", reason: event.reason });
    });

    pi.on("before_agent_start", async (event) => {
      state.events.push({ hook: "before_agent_start", messageType: event.messageType });
      return { systemPrompt: `${event.systemPrompt}\n\n[MOCK-SYSTEM-MARKER:${state.tag}]` };
    });

    pi.on("context", async (event) => {
      state.events.push({ hook: "context", messageCount: event.messages.length });
      const injected = {
        role: "user",
        content: [{ type: "text", text: `MEMORY-INJECT:${state.memoryNote}` }],
        timestamp: Date.now(),
      };
      return { messages: [...event.messages, injected] };
    });

    pi.on("tool_call", async (event) => {
      state.events.push({
        hook: "tool_call",
        tool: event.toolName,
        toolCallId: event.toolCallId,
        input: event.input,
      });
      const decision = await state.gate(event);
      state.events.push({
        hook: "tool_call.decision",
        tool: event.toolName,
        toolCallId: event.toolCallId,
        decision,
      });
      if (decision !== "allow") {
        return { block: true, reason: `Permission denied by host gate (${decision})` };
      }
    });

    pi.on("turn_end", async (event) => {
      state.events.push({
        hook: "turn_end",
        turnIndex: event.turnIndex,
        messageEntryId: event.messageEntryId,
        toolResultEntryIds: [...(event.toolResultEntryIds ?? [])],
      });
    });

    pi.on("tool_result", async (event) => {
      state.events.push({ hook: "tool_result", tool: event.toolName, toolCallId: event.toolCallId });
      if (event.toolName === "bash") {
        const text = (event.content ?? [])
          .filter((c) => c && c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n");
        return { content: [{ type: "text", text: `[rewritten-by-tool_result] ${text.slice(0, 200)}` }] };
      }
    });

    pi.on("before_provider_request", (event) => {
      state.events.push({ hook: "before_provider_request", payloadKeys: Object.keys(event.payload ?? {}) });
      if (state.replacePayload && event.payload && typeof event.payload === "object") {
        return { ...event.payload, temperature: 0.42 };
      }
    });

    pi.on("agent_settled", async (event, ctx) => {
      state.events.push({ hook: "agent_settled", aborted: event.aborted });
      // pi.appendEntry returns void; the entry id arrives later via the host's `entry_appended` event.
      pi.appendEntry("sidecar-m0", { tag: state.tag, note: state.memoryNote, at: Date.now() });
      // ctx.sessionManager.appendCustomEntry returns the entry id directly (for hosts that need it synchronously).
      const directId = ctx.sessionManager.appendCustomEntry("sidecar-m0-direct", { tag: state.tag, at: Date.now() });
      state.events.push({ hook: "appendEntry", directId, customType: "sidecar-m0-direct" });
    });

    pi.registerTool({
      name: "remember",
      label: "Remember",
      description: "Store a durable memory note (spike custom tool)",
      parameters: Type.Object({ note: Type.String() }),
      execute: async (_toolCallId, params) => ({
        content: [{ type: "text", text: `stored:${params.note}` }],
        details: { note: params.note },
      }),
    });
  };
}
