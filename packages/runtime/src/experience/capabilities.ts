// ---------------------------------------------------------------------------
// M8 capability resolution (C01): "所需能力是‘可以核对什么证据’，允许不同已授权
// 工具等价实现，映射由服务端维护". A scenario is granted a read-only capability
// when either:
//   - its permissions.allow list explicitly contains `capability:<id>` (admin
//     grant, denied if permissions.deny contains it), or
//   - one of its enabled MCP servers (or, when mcpServers is null, any server
//     configured for the runtime) has a name matching a registered alias.
// Capabilities only describe which evidence can be checked; they never grant
// tool execution rights and are never shown to models as instructions.
// ---------------------------------------------------------------------------
import type { Scenario } from "@reprise-lab/protocol";

interface CapabilityRule {
  id: string;
  /** Substrings matched against lowercased MCP server names. */
  serverAliases: string[];
}

const CAPABILITY_RULES: readonly CapabilityRule[] = [
  { id: "read_incident_evidence", serverAliases: ["incident", "log", "deploy", "release", "observ"] },
  { id: "read_metric_evidence", serverAliases: ["metric", "monitor", "stats", "observ"] },
  { id: "read_change_records", serverAliases: ["release", "deploy", "change"] },
  { id: "read_data_tables", serverAliases: ["data", "table", "warehouse", "ledger", "invoice"] },
];

export const CAPABILITY_GRANT_PREFIX = "capability:";

export function resolveScenarioCapabilities(
  scenario: Pick<Scenario, "permissions" | "mcpServers"> | null | undefined,
  availableMcpServerNames: string[] = [],
): string[] {
  if (!scenario) return [];
  const allow = scenario.permissions?.allow ?? [];
  const deny = scenario.permissions?.deny ?? [];
  const denied = new Set(deny.map((p) => p.trim().toLowerCase()));
  const explicit = new Set<string>();
  for (const pattern of allow) {
    const trimmed = pattern.trim();
    if (!trimmed.startsWith(CAPABILITY_GRANT_PREFIX)) continue;
    explicit.add(trimmed.slice(CAPABILITY_GRANT_PREFIX.length));
  }
  const serverNames = (scenario.mcpServers === null ? availableMcpServerNames : scenario.mcpServers).map((n) =>
    n.toLowerCase(),
  );
  const out: string[] = [];
  for (const rule of CAPABILITY_RULES) {
    if (denied.has(`capability:${rule.id}`) || denied.has(rule.id)) continue;
    const byGrant = explicit.has(rule.id);
    const byServer = serverNames.some((name) => rule.serverAliases.some((alias) => name.includes(alias)));
    if (byGrant || byServer) out.push(rule.id);
  }
  // Explicit grants for capability ids outside the built-in registry are honoured too.
  for (const id of explicit) {
    if (denied.has(`capability:${id}`) || denied.has(id)) continue;
    if (!out.includes(id) && /^[a-z][a-z0-9_]{1,63}$/.test(id)) out.push(id);
  }
  return out.sort();
}
