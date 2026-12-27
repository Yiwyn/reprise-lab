import { useCallback, useEffect, useState } from "react";
import type { McpServerStatus, McpStatus } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { zh } from "../i18n/zh";

function stateLabel(state: McpServerStatus["state"]): string {
  switch (state) {
    case "connected":
      return zh.mcpStateConnected;
    case "connecting":
      return zh.mcpStateConnecting;
    case "failed":
      return zh.mcpStateFailed;
    case "disconnected":
      return zh.mcpStateDisconnected;
    default:
      return zh.mcpStateDisabled;
  }
}

function stateClass(state: McpServerStatus["state"]): string {
  switch (state) {
    case "connected":
      return "bg-[var(--accent-soft)] text-[var(--accent)]";
    case "connecting":
      return "bg-[var(--warning-soft)] text-[var(--warning)]";
    case "failed":
      return "bg-[var(--danger-soft)] text-[var(--danger)]";
    default:
      return "bg-[var(--panel-2)] text-[var(--muted)]";
  }
}

function permissionLabel(permission: "allow" | "ask" | "deny" | undefined): string {
  return permission === "allow" ? zh.mcpPermissionAllow : permission === "deny" ? zh.mcpPermissionDeny : zh.mcpPermissionAsk;
}

function permissionClass(permission: "allow" | "ask" | "deny" | undefined): string {
  if (permission === "allow") return "bg-[var(--accent-soft)] text-[var(--accent)]";
  if (permission === "deny") return "bg-[var(--danger-soft)] text-[var(--danger)]";
  return "bg-[var(--warning-soft)] text-[var(--warning)]";
}

export function McpPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  const load = useCallback(async (silent = false) => {
    try {
      const next = await api.getMcpStatus();
      setStatus(next);
      if (!silent) setError(null);
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => void load(true), 2500);
    return () => window.clearInterval(timer);
  }, [load]);

  const toggleEnabled = async (server: McpServerStatus) => {
    if (busy) return;
    setBusy(server.name);
    setError(null);
    try {
      const next = await api.setMcpEnabled(server.name, !server.enabled);
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const reconnect = async (server: McpServerStatus) => {
    if (busy) return;
    setBusy(server.name);
    setError(null);
    try {
      const next = await api.reconnectMcp(server.name);
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const reloadConfig = async () => {
    if (reloading) return;
    setReloading(true);
    setError(null);
    try {
      const next = await api.reloadMcp();
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReloading(false);
    }
  };

  return (
    <div data-testid="mcp-page" className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-3 border-b border-[var(--border)] bg-[var(--panel)] px-4 py-2.5">
        <button
          type="button"
          data-testid="sidebar-toggle"
          onClick={onToggleSidebar}
          className="rounded-md px-1.5 py-0.5 text-[var(--muted)] hover:bg-[var(--panel-2)]"
          aria-label={zh.openSidebar}
        >
          ☰
        </button>
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{zh.mcpTitle}</div>
        <button
          type="button"
          data-testid="mcp-reload-config"
          disabled={reloading}
          onClick={() => void reloadConfig()}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-40"
        >
          {reloading ? zh.mcpReloadingConfig : zh.mcpReloadConfig}
        </button>
        <button
          type="button"
          data-testid="mcp-refresh"
          onClick={() => void load()}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.mcpRefresh}
        </button>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-2xl flex-col gap-4">
          <SettingsNav />
          <p className="text-xs text-[var(--muted)]">{zh.mcpHint}</p>
          {error && (
            <div className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]">
              {error}
            </div>
          )}
          {status && status.errors.length > 0 && (
            <div
              data-testid="mcp-config-errors"
              className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)]"
            >
              <div className="font-medium">{zh.mcpErrors}</div>
              <ul className="mt-1 list-disc pl-4">
                {status.errors.map((e, i) => (
                  <li key={i} className="break-all">
                    {e}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!status && !error && <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.mcpLoading}</div>}
          {status && status.servers.length === 0 && (
            <div className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm text-[var(--muted)]">
              {zh.mcpEmpty}
            </div>
          )}
          {status?.servers.map((server) => (
            <section
              key={server.name}
              data-testid="mcp-server-card"
              data-server={server.name}
              data-state={server.state}
              className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
            >
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium">{server.name}</span>
                    <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                      {server.transport === "http" ? zh.mcpTransportHttp : zh.mcpTransportStdio}
                    </span>
                    <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                      {server.source === "project" ? zh.mcpSourceProject : zh.mcpSourceGlobal}
                    </span>
                    <span
                      data-testid="mcp-state"
                      className={`rounded-full px-2 py-0.5 text-[11px] ${stateClass(server.state)}`}
                    >
                      {stateLabel(server.state)}
                    </span>
                  </div>
                  {server.error && (
                    <div data-testid="mcp-server-error" className="mt-1 break-words text-xs text-[var(--danger)]">
                      {server.error}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    data-testid="mcp-reconnect"
                    disabled={busy === server.name || !server.enabled}
                    onClick={() => void reconnect(server)}
                    className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-40"
                  >
                    {busy === server.name ? zh.mcpStateConnecting : zh.mcpReconnect}
                  </button>
                  <button
                    type="button"
                    data-testid="mcp-toggle"
                    disabled={busy === server.name}
                    onClick={() => void toggleEnabled(server)}
                    className={`rounded-lg px-2 py-1 text-xs disabled:opacity-40 ${
                      server.enabled
                        ? "border border-[var(--border)] text-[var(--text)] hover:bg-[var(--panel-2)]"
                        : "bg-[var(--accent)] text-white"
                    }`}
                  >
                    {server.enabled ? zh.mcpDisable : zh.mcpEnable}
                  </button>
                </div>
              </div>

              <div className="mt-3">
                <div className="text-[11px] font-medium text-[var(--muted)]">{zh.mcpTools}</div>
                {server.tools.length === 0 ? (
                  <div className="mt-1 text-xs text-[var(--muted)]">{zh.mcpNoTools}</div>
                ) : (
                  <ul className="mt-1 flex flex-col gap-1.5">
                    {server.tools.map((tool) => (
                      <li
                        key={tool.name}
                        data-testid="mcp-tool"
                        className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-mono text-xs">{tool.name}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[11px] ${permissionClass(tool.permission)}`}>
                            {permissionLabel(tool.permission)}
                          </span>
                        </div>
                        {tool.description && (
                          <div className="mt-0.5 break-words text-xs text-[var(--muted)]">{tool.description}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
