import { useCallback, useEffect, useState } from "react";
import { Button, Card, Chip } from "@heroui/react";
import { RefreshCw, RotateCw } from "lucide-react";
import type { McpServerStatus, McpStatus } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, LoadingState } from "../components/ui";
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

function stateColor(state: McpServerStatus["state"]): "success" | "warning" | "danger" | "default" {
  switch (state) {
    case "connected":
      return "success";
    case "connecting":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "default";
  }
}

function permissionLabel(permission: "allow" | "ask" | "deny" | undefined): string {
  return permission === "allow" ? zh.mcpPermissionAllow : permission === "deny" ? zh.mcpPermissionDeny : zh.mcpPermissionAsk;
}

function permissionColor(permission: "allow" | "ask" | "deny" | undefined): "success" | "danger" | "warning" {
  if (permission === "allow") return "success";
  if (permission === "deny") return "danger";
  return "warning";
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
    <SettingsLayout
      testId="mcp-page"
      title={zh.mcpTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="mcp-reload-config"
            isDisabled={reloading}
            onPress={() => void reloadConfig()}
            className="gap-1.5"
          >
            <RefreshCw size={14} />
            {reloading ? zh.mcpReloadingConfig : zh.mcpReloadConfig}
          </Button>
          <Button type="button" size="sm" variant="ghost" data-testid="mcp-refresh" onPress={() => void load()}>
            {zh.mcpRefresh}
          </Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-muted">{zh.mcpHint}</p>
      {error && <AlertBox status="danger">{error}</AlertBox>}
      {status && status.errors.length > 0 && (
        <AlertBox status="danger" testId="mcp-config-errors">
          <div className="font-medium">{zh.mcpErrors}</div>
          <ul className="mt-1 list-disc pl-4">
            {status.errors.map((e, i) => (
              <li key={i} className="break-all">
                {e}
              </li>
            ))}
          </ul>
        </AlertBox>
      )}
      {!status && !error && <LoadingState label={zh.mcpLoading} className="py-10" />}
      {status && status.servers.length === 0 && (
        <div className="rounded-2xl border border-dashed border-border bg-surface px-4 py-10 text-center text-sm text-muted">
          {zh.mcpEmpty}
        </div>
      )}
      {status?.servers.map((server) => (
        <Card
          key={server.name}
          data-testid="mcp-server-card"
          data-server={server.name}
          data-state={server.state}
          className="gap-3 p-4"
        >
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 font-mono text-sm font-semibold text-foreground">{server.name}</span>
                <Chip color="default" variant="soft" size="sm">
                  {server.transport === "http" ? zh.mcpTransportHttp : zh.mcpTransportStdio}
                </Chip>
                <Chip color="default" variant="soft" size="sm">
                  {server.source === "project" ? zh.mcpSourceProject : zh.mcpSourceGlobal}
                </Chip>
                <span data-testid="mcp-state">
                  <Chip color={stateColor(server.state)} variant="soft" size="sm">
                    {stateLabel(server.state)}
                  </Chip>
                </span>
              </div>
              {server.error && (
                <div data-testid="mcp-server-error" className="mt-1.5 break-words text-xs text-danger">
                  {server.error}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="mcp-reconnect"
                isDisabled={busy === server.name || !server.enabled}
                onPress={() => void reconnect(server)}
                className="gap-1"
              >
                <RotateCw size={13} />
                {busy === server.name ? zh.mcpStateConnecting : zh.mcpReconnect}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={server.enabled ? "outline" : "primary"}
                data-testid="mcp-toggle"
                isDisabled={busy === server.name}
                onPress={() => void toggleEnabled(server)}
              >
                {server.enabled ? zh.mcpDisable : zh.mcpEnable}
              </Button>
            </div>
          </div>

          <div>
            <div className="text-[11px] font-medium uppercase tracking-wide text-muted">{zh.mcpTools}</div>
            {server.tools.length === 0 ? (
              <div className="mt-1 text-xs text-muted">{zh.mcpNoTools}</div>
            ) : (
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {server.tools.map((tool) => (
                  <li
                    key={tool.name}
                    data-testid="mcp-tool"
                    className="rounded-xl border border-separator bg-surface-secondary px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-all font-mono text-xs text-foreground">{tool.name}</span>
                      <Chip color={permissionColor(tool.permission)} variant="soft" size="sm">
                        {permissionLabel(tool.permission)}
                      </Chip>
                    </div>
                    {tool.description && (
                      <div className="mt-0.5 break-words text-xs text-muted">{tool.description}</div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      ))}
    </SettingsLayout>
  );
}
