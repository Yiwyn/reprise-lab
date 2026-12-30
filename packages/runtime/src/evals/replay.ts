// Offline MCP replay (ADR-013): serves recorded MCP tool results to isolated eval runs
// through stub tools, without connecting to any live MCP server.
import type { EvalMcpReplay } from "@reprise-lab/protocol";

export interface ReplayToolSpec {
  tool: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ReplayStats {
  calls: number;
  exact: number;
  noArgs: number;
  fallback: number;
  misses: number;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function inferPropertySchema(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return { type: "array", description: "录制参数" };
  if (value === null || value === undefined) return { description: "录制参数" };
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") {
    return { type, description: "录制参数" };
  }
  if (type === "object") return { type: "object", description: "录制参数" };
  return { description: "录制参数" };
}

function parametersFor(entries: EvalMcpReplay[]): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const entry of entries) {
    if (!isPlainObject(entry.args)) continue;
    for (const [key, value] of Object.entries(entry.args)) {
      if (!(key in properties)) properties[key] = inferPropertySchema(value);
    }
  }
  return {
    type: "object",
    properties,
    additionalProperties: true,
  };
}

function describe(tool: string, entries: EvalMcpReplay[]): string {
  const custom = entries.find((e) => e.description)?.description;
  if (custom) return custom;
  return `离线回放 MCP 工具 ${tool}：返回历史对话中录制的业务系统返回值（不访问真实 MCP 服务）`;
}

/**
 * Stateful dispatcher for one isolated eval run. Matching prefers an entry with identical
 * arguments; otherwise entries for the same tool are served in recorded order (round-robin on reuse).
 */
export class McpReplaySession {
  private readonly byTool = new Map<string, EvalMcpReplay[]>();
  private readonly usage = new Map<EvalMcpReplay, number>();
  private readonly lastIndex = new Map<string, number>();
  private readonly counters: ReplayStats = { calls: 0, exact: 0, noArgs: 0, fallback: 0, misses: 0 };

  constructor(entries: EvalMcpReplay[]) {
    for (const entry of entries) {
      const list = this.byTool.get(entry.tool);
      if (list) list.push(entry);
      else this.byTool.set(entry.tool, [entry]);
    }
  }

  /** Replay quality counters: mismatch rate = (fallback + misses) / calls. */
  stats(): ReplayStats {
    return { ...this.counters };
  }

  toolSpecs(): ReplayToolSpec[] {
    return [...this.byTool.entries()].map(([tool, entries]) => ({
      tool,
      description: describe(tool, entries),
      parameters: parametersFor(entries),
    }));
  }

  call(tool: string, args: unknown): { text: string; isError: boolean; matched: boolean; exact: boolean } {
    this.counters.calls += 1;
    const list = this.byTool.get(tool);
    if (!list || list.length === 0) {
      this.counters.misses += 1;
      return { text: `离线回放中没有录制工具 ${tool} 的返回值`, isError: true, matched: false, exact: false };
    }
    const argKey = stableJson(args ?? {});
    const scored = list.map((entry, index) => {
      const exact = entry.args !== undefined && stableJson(entry.args ?? {}) === argKey;
      const noArgs = entry.args === undefined;
      return { entry, index, score: exact ? 2 : noArgs ? 1 : 0, used: this.usage.get(entry) ?? 0 };
    });
    const bestScore = Math.max(...scored.map((s) => s.score));
    if (bestScore === 2) this.counters.exact += 1;
    else if (bestScore === 1) this.counters.noArgs += 1;
    else this.counters.fallback += 1;
    const candidates = scored.filter((s) => s.score === bestScore);
    const minUsage = Math.min(...candidates.map((c) => c.used));
    const tied = candidates.filter((c) => c.used === minUsage);
    const last = this.lastIndex.get(tool) ?? -1;
    // Among ties, prefer the next entry after the last served one (recorded order round-robin).
    const chosen = tied.find((c) => c.index > last) ?? tied[0]!;
    this.usage.set(chosen.entry, chosen.used + 1);
    this.lastIndex.set(tool, chosen.index);
    return { text: chosen.entry.result, isError: Boolean(chosen.entry.isError), matched: true, exact: bestScore === 2 };
  }
}
