import type { PermissionDecision, PermissionRequest } from "@reprise-lab/protocol";
import type { EventHub } from "../events/event-hub.js";

export interface PermissionPolicyConfig {
  allow: string[];
  deny: string[];
}

/** Scenario-level policy overlay: extra allow/deny patterns unioned with the global policy (deny wins). */
export interface PermissionPolicyOverlay {
  allow?: string[];
  deny?: string[];
}

export const DEFAULT_PERMISSION_POLICY: PermissionPolicyConfig = {
  allow: ["read", "grep", "find", "ls", "memory_read", "memory_search", "memory_write"],
  deny: [],
};

export type PolicyDecision = "allow" | "ask" | "deny";

export function matchesToolPattern(pattern: string, toolName: string): boolean {
  if (!pattern.includes("*")) return pattern === toolName;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

export function evaluatePolicy(toolName: string, policy: PermissionPolicyConfig): PolicyDecision {
  if (policy.deny.some((p) => matchesToolPattern(p, toolName))) return "deny";
  if (policy.allow.some((p) => matchesToolPattern(p, toolName))) return "allow";
  return "ask";
}

export function summarizeToolCall(tool: string, input: unknown): string {
  const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (tool === "bash" && typeof obj.command === "string") {
    const command = obj.command.replace(/\s+/g, " ").trim();
    return `执行命令：${command.length > 120 ? `${command.slice(0, 120)}…` : command}`;
  }
  if (typeof obj.path === "string") {
    const verb = tool === "write" ? "写入文件" : tool === "edit" ? "编辑文件" : tool === "read" ? "读取文件" : `调用 ${tool}`;
    return `${verb}：${obj.path}`;
  }
  if (tool.startsWith("mcp__")) return `调用 MCP 工具：${tool}`;
  return `调用工具：${tool}`;
}

interface PendingPermission {
  requestId: string;
  sessionId: string;
  tool: string;
  args: unknown;
  summary: string;
  ts: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (decision: PermissionDecision) => void;
}

export interface PermissionBrokerOptions {
  hub: EventHub;
  policy?: Partial<PermissionPolicyConfig>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export class PermissionBroker {
  private readonly pending = new Map<string, PendingPermission>();
  /** `allow_session` grants live only in runtime memory and are dropped when the session is forgotten. */
  private readonly sessionAllowed = new Set<string>();
  /** Scenario policy overlays (extra allow/deny patterns) per session. */
  private readonly sessionOverlays = new Map<string, PermissionPolicyOverlay>();
  private readonly hub: EventHub;
  private policy: PermissionPolicyConfig;
  private readonly timeoutMs: number;
  private seq = 0;

  constructor(options: PermissionBrokerOptions) {
    this.hub = options.hub;
    this.policy = {
      allow: [...(options.policy?.allow ?? DEFAULT_PERMISSION_POLICY.allow)],
      deny: [...(options.policy?.deny ?? DEFAULT_PERMISSION_POLICY.deny)],
    };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  setPolicy(policy: PermissionPolicyConfig): void {
    this.policy = { allow: [...policy.allow], deny: [...policy.deny] };
  }

  getPolicy(): PermissionPolicyConfig {
    return { allow: [...this.policy.allow], deny: [...this.policy.deny] };
  }

  setSessionPolicyOverlay(sessionId: string, overlay: PermissionPolicyOverlay | null): void {
    if (!overlay) {
      this.sessionOverlays.delete(sessionId);
      return;
    }
    this.sessionOverlays.set(sessionId, {
      ...(overlay.allow ? { allow: [...overlay.allow] } : {}),
      ...(overlay.deny ? { deny: [...overlay.deny] } : {}),
    });
  }

  /** Effective policy for a session: global policy unioned with its scenario overlay. */
  getEffectivePolicy(sessionId: string): PermissionPolicyConfig {
    const overlay = this.sessionOverlays.get(sessionId);
    if (!overlay) return { allow: [...this.policy.allow], deny: [...this.policy.deny] };
    return {
      allow: [...new Set([...this.policy.allow, ...(overlay.allow ?? [])])],
      deny: [...new Set([...this.policy.deny, ...(overlay.deny ?? [])])],
    };
  }

  private allowKey(sessionId: string, toolName: string): string {
    return `${sessionId}\u0000${toolName}`;
  }

  isSessionAllowed(sessionId: string, toolName: string): boolean {
    return this.sessionAllowed.has(this.allowKey(sessionId, toolName));
  }

  /** Resolve true to allow, false to block. Never rejects. */
  async authorize(sessionId: string, req: { toolCallId: string; toolName: string; input: unknown }): Promise<boolean> {
    const decision = evaluatePolicy(req.toolName, this.getEffectivePolicy(sessionId));
    if (decision === "allow") return true;
    if (decision === "deny") return false;
    if (this.isSessionAllowed(sessionId, req.toolName)) return true;

    const requestId = `perm_${++this.seq}_${Math.random().toString(36).slice(2, 6)}`;
    const summary = summarizeToolCall(req.toolName, req.input);
    const choice = await new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => this.settle(requestId, "deny"), this.timeoutMs);
      this.pending.set(requestId, {
        requestId,
        sessionId,
        tool: req.toolName,
        args: req.input,
        summary,
        ts: Date.now(),
        timer,
        resolve,
      });
      this.hub.emit(sessionId, {
        type: "permission.requested",
        payload: { requestId, tool: req.toolName, args: req.input, summary },
      });
    });
    return choice === "allow" || choice === "allow_session";
  }

  respond(sessionId: string, requestId: string, decision: PermissionDecision): boolean {
    const p = this.pending.get(requestId);
    if (!p || p.sessionId !== sessionId) return false;
    this.settle(requestId, decision);
    return true;
  }

  private settle(requestId: string, decision: PermissionDecision): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    if (decision === "allow_session") this.sessionAllowed.add(this.allowKey(p.sessionId, p.tool));
    this.hub.emit(p.sessionId, { type: "permission.resolved", payload: { requestId, decision } });
    p.resolve(decision);
  }

  cancelSession(sessionId: string): void {
    for (const p of [...this.pending.values()]) {
      if (p.sessionId === sessionId) this.settle(p.requestId, "deny");
    }
  }

  /** Drop pending prompts and `allow_session` grants for a session (archive / dispose). */
  forgetSession(sessionId: string): void {
    this.cancelSession(sessionId);
    this.sessionOverlays.delete(sessionId);
    const prefix = `${sessionId}\u0000`;
    for (const key of [...this.sessionAllowed]) {
      if (key.startsWith(prefix)) this.sessionAllowed.delete(key);
    }
  }

  listPending(sessionId: string): PermissionRequest[] {
    const out: PermissionRequest[] = [];
    for (const p of this.pending.values()) {
      if (p.sessionId !== sessionId) continue;
      out.push({ requestId: p.requestId, tool: p.tool, args: p.args, summary: p.summary, ts: p.ts });
    }
    return out.sort((a, b) => a.ts - b.ts);
  }
}
