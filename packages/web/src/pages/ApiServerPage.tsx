import { useCallback, useEffect, useState } from "react";
import { Button, Card, Chip, Input, Label } from "@heroui/react";
import { Copy, KeyRound, RefreshCw } from "lucide-react";
import type { ApiServerKeyUpdateResult, ApiServerSettings } from "@reprise-lab/protocol";
import { api, setToken } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, LoadingState } from "../components/ui";
import { zh } from "../i18n/zh";
import { wsClient } from "../ws";

export function ApiServerPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [settings, setSettings] = useState<ApiServerSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customKey, setCustomKey] = useState("");
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<"base" | "key" | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.getApiServerSettings();
      setSettings(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const baseUrl = `${window.location.origin}/v1`;

  const copy = async (text: string, target: "base" | "key") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(target);
      window.setTimeout(() => setCopied((cur) => (cur === target ? null : cur)), 1500);
    } catch {
      // clipboard unavailable (non-secure context) — user can copy manually
    }
  };

  const applyResult = (result: ApiServerKeyUpdateResult) => {
    // Keep the browser's own token in sync with the new server-side key so subsequent REST/WS calls work.
    setToken(result.key ?? "");
    wsClient.reconnect();
    setSettings({
      authEnabled: result.authEnabled,
      keySource: result.keySource,
      envOverride: result.envOverride,
      keyPreview: result.keyPreview,
    });
  };

  const runUpdate = async (action: () => Promise<ApiServerKeyUpdateResult>, onDone: (result: ApiServerKeyUpdateResult) => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      applyResult(result);
      onDone(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveCustom = async () => {
    if (busy || !settings || settings.envOverride) return;
    const key = customKey.trim();
    if (key.length < 8 || key.length > 256 || /\s/.test(key)) {
      setError(zh.apiServerKeyInvalid);
      return;
    }
    await runUpdate(
      () => api.updateApiServerKey({ action: "set", key }),
      (result) => {
        setRevealedKey(result.key);
        setCustomKey("");
      },
    );
  };

  const generate = async () => {
    if (busy || !settings || settings.envOverride) return;
    if (settings.authEnabled && !window.confirm(zh.apiServerGenerateConfirm)) return;
    await runUpdate(
      () => api.updateApiServerKey({ action: "generate" }),
      (result) => setRevealedKey(result.key),
    );
  };

  const disable = async () => {
    if (busy || !settings || settings.envOverride) return;
    if (!window.confirm(zh.apiServerDisableConfirm)) return;
    await runUpdate(
      () => api.updateApiServerKey({ action: "disable" }),
      () => setRevealedKey(null),
    );
  };

  const sourceLabel = settings
    ? settings.keySource === "env"
      ? zh.apiServerSourceEnv
      : settings.keySource === "config"
        ? zh.apiServerSourceConfig
        : settings.keySource === "default"
          ? zh.apiServerSourceDefault
          : zh.apiServerSourceNone
    : zh.apiServerSourceNone;

  const curlExample = `curl ${baseUrl}/models -H "Authorization: Bearer $API_SERVER_KEY"

curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer $API_SERVER_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"mockllm/mock-1","messages":[{"role":"user","content":"你好"}]}'`;

  return (
    <SettingsLayout
      testId="api-server-page"
      title={zh.apiServerTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="api-server-refresh"
          isDisabled={busy}
          onPress={() => void load()}
          className="gap-1.5"
        >
          <RefreshCw size={14} />
          {zh.apiServerRefresh}
        </Button>
      }
    >
      <p className="text-xs leading-relaxed text-muted">{zh.apiServerHint}</p>
      {error && (
        <AlertBox status="danger" testId="api-server-error">
          {error}
        </AlertBox>
      )}
      {loading && !settings ? (
        <LoadingState label={zh.apiServerLoading} className="py-10" />
      ) : (
        settings && (
          <>
            <Card className="gap-3 p-5">
              <h2 className="text-sm font-semibold text-foreground">{zh.apiServerEndpoints}</h2>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted">{zh.apiServerBaseUrl}:</span>
                <code
                  data-testid="api-server-base-url"
                  className="rounded-lg bg-surface-secondary px-2.5 py-1 font-mono text-foreground"
                >
                  {baseUrl}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="api-server-copy-base"
                  onPress={() => void copy(baseUrl, "base")}
                  className="gap-1"
                >
                  <Copy size={13} />
                  {copied === "base" ? zh.apiServerCopied : zh.apiServerCopy}
                </Button>
              </div>
              <div className="text-xs leading-relaxed text-muted" data-testid="api-server-endpoints">
                {zh.apiServerEndpointsList}
              </div>
            </Card>

            <Card data-testid="api-server-key-section" className="gap-3 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent-soft-foreground">
                  <KeyRound size={15} />
                </span>
                <h2 className="text-sm font-semibold text-foreground">{zh.apiServerAuthSection}</h2>
                <span data-testid="api-server-auth-status">
                  <Chip color={settings.authEnabled ? "accent" : "default"} variant="soft" size="sm">
                    {settings.authEnabled ? zh.apiServerAuthEnabled : zh.apiServerAuthDisabled}
                  </Chip>
                </span>
              </div>

              <div className="grid gap-2 rounded-xl bg-surface-secondary px-3.5 py-3 text-xs sm:grid-cols-2">
                <div>
                  <span className="text-muted">{zh.apiServerPreview}: </span>
                  <code data-testid="api-server-key-preview" className="font-mono text-foreground">
                    {settings.keyPreview ?? "—"}
                  </code>
                </div>
                <div>
                  <span className="text-muted">{zh.apiServerKeySource}: </span>
                  <span data-testid="api-server-key-source" className="text-foreground">
                    {sourceLabel}
                  </span>
                </div>
                <div className="text-muted sm:col-span-2">
                  {zh.apiServerConfigFile}: <span className="font-mono">{zh.apiServerConfigFileValue}</span>
                </div>
              </div>

              {settings.envOverride && (
                <AlertBox status="default" testId="api-server-env-note">
                  {zh.apiServerEnvNote}
                </AlertBox>
              )}

              {revealedKey && (
                <Card
                  data-testid="api-server-revealed"
                  className="gap-2.5 border border-accent/30 bg-accent-soft p-4 shadow-none"
                >
                  <div className="text-sm font-medium text-foreground">{zh.apiServerRevealedTitle}</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <code
                      data-testid="api-server-revealed-key"
                      className="break-all rounded-lg bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground"
                    >
                      {revealedKey}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="api-server-copy-key"
                      onPress={() => void copy(revealedKey, "key")}
                      className="gap-1"
                    >
                      <Copy size={13} />
                      {copied === "key" ? zh.apiServerCopied : zh.apiServerCopy}
                    </Button>
                  </div>
                  <div className="text-xs text-muted">{zh.apiServerRevealedHint}</div>
                </Card>
              )}

              {!settings.envOverride && (
                <form
                  className="flex flex-col gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveCustom();
                  }}
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="api-server-key-input" className="text-xs text-muted">
                      {zh.apiServerSetLabel}
                    </Label>
                    <Input
                      id="api-server-key-input"
                      type="password"
                      autoComplete="new-password"
                      fullWidth
                      data-testid="api-server-key-input"
                      placeholder={zh.apiServerSetPlaceholder}
                      value={customKey}
                      onChange={(e) => setCustomKey(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" size="sm" variant="primary" data-testid="api-server-save-key" isDisabled={busy}>
                      {busy ? zh.apiServerSaving : zh.apiServerSetSave}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="api-server-generate-key"
                      isDisabled={busy}
                      onPress={() => void generate()}
                    >
                      {zh.apiServerGenerate}
                    </Button>
                    {settings.authEnabled && settings.keySource !== "default" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="danger-soft"
                        data-testid="api-server-disable-auth"
                        isDisabled={busy}
                        onPress={() => void disable()}
                      >
                        {zh.apiServerDisable}
                      </Button>
                    )}
                  </div>
                </form>
              )}
            </Card>

            <Card className="gap-3 p-5">
              <h2 className="text-sm font-semibold text-foreground">{zh.apiServerCurlTitle}</h2>
              <p className="text-xs text-muted">{zh.apiServerCurlHint}</p>
              <pre
                data-testid="api-server-curl"
                className="scrollbar-thin overflow-x-auto rounded-xl bg-surface-secondary p-3.5 font-mono text-[11px] leading-relaxed text-foreground"
              >
                {curlExample}
              </pre>
            </Card>
          </>
        )
      )}
    </SettingsLayout>
  );
}
