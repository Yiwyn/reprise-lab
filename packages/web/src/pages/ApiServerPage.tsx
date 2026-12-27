import { useCallback, useEffect, useState } from "react";
import type { ApiServerKeyUpdateResult, ApiServerSettings } from "@reprise-lab/protocol";
import { api, setToken } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { zh } from "../i18n/zh";
import { wsClient } from "../ws";

const primaryClass = "rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50";
const secondaryClass =
  "rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-50";
const inputClass =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)] disabled:opacity-60";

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
        : zh.apiServerSourceNone
    : zh.apiServerSourceNone;

  const curlExample = `curl ${baseUrl}/models -H "Authorization: Bearer $API_SERVER_KEY"

curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer $API_SERVER_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"mockllm/mock-1","messages":[{"role":"user","content":"你好"}]}'`;

  return (
    <div data-testid="api-server-page" className="flex h-full min-h-0 flex-col">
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
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{zh.apiServerTitle}</div>
        <button type="button" data-testid="api-server-refresh" disabled={busy} onClick={() => void load()} className={secondaryClass}>
          {zh.apiServerRefresh}
        </button>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          <SettingsNav />
          <p className="text-xs text-[var(--muted)]">{zh.apiServerHint}</p>

          {error && (
            <div
              data-testid="api-server-error"
              className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]"
            >
              {error}
            </div>
          )}

          {loading && !settings ? (
            <div className="text-sm text-[var(--muted)]">{zh.apiServerLoading}</div>
          ) : (
            settings && (
              <>
                <section className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4">
                  <h2 className="text-sm font-medium">{zh.apiServerEndpoints}</h2>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-[var(--muted)]">{zh.apiServerBaseUrl}:</span>
                    <code data-testid="api-server-base-url" className="rounded-md bg-[var(--panel-2)] px-2 py-1 font-mono">
                      {baseUrl}
                    </code>
                    <button type="button" data-testid="api-server-copy-base" onClick={() => void copy(baseUrl, "base")} className={secondaryClass}>
                      {copied === "base" ? zh.apiServerCopied : zh.apiServerCopy}
                    </button>
                  </div>
                  <div className="text-xs text-[var(--muted)]" data-testid="api-server-endpoints">
                    {zh.apiServerEndpointsList}
                  </div>
                </section>

                <section
                  data-testid="api-server-key-section"
                  className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-medium">{zh.apiServerAuthSection}</h2>
                    <span
                      data-testid="api-server-auth-status"
                      className={
                        settings.authEnabled
                          ? "rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]"
                          : "rounded-md bg-[var(--panel-2)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]"
                      }
                    >
                      {settings.authEnabled ? zh.apiServerAuthEnabled : zh.apiServerAuthDisabled}
                    </span>
                  </div>

                  <div className="grid gap-1.5 text-xs sm:grid-cols-2">
                    <div>
                      <span className="text-[var(--muted)]">{zh.apiServerPreview}: </span>
                      <code data-testid="api-server-key-preview" className="font-mono">
                        {settings.keyPreview ?? "—"}
                      </code>
                    </div>
                    <div>
                      <span className="text-[var(--muted)]">{zh.apiServerKeySource}: </span>
                      <span data-testid="api-server-key-source">{sourceLabel}</span>
                    </div>
                    <div className="text-[var(--muted)] sm:col-span-2">
                      {zh.apiServerConfigFile}: <span className="font-mono">{zh.apiServerConfigFileValue}</span>
                    </div>
                  </div>

                  {settings.envOverride && (
                    <div
                      data-testid="api-server-env-note"
                      className="rounded-lg border border-[var(--border)] bg-[var(--panel-2)] px-3 py-2 text-xs text-[var(--muted)]"
                    >
                      {zh.apiServerEnvNote}
                    </div>
                  )}

                  {revealedKey && (
                    <div
                      data-testid="api-server-revealed"
                      className="flex flex-col gap-2 rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-3 py-2 text-xs"
                    >
                      <div className="font-medium text-[var(--text)]">{zh.apiServerRevealedTitle}</div>
                      <div className="flex flex-wrap items-center gap-2">
                        <code data-testid="api-server-revealed-key" className="break-all rounded-md bg-[var(--panel)] px-2 py-1 font-mono text-[var(--text)]">
                          {revealedKey}
                        </code>
                        <button type="button" data-testid="api-server-copy-key" onClick={() => void copy(revealedKey, "key")} className={secondaryClass}>
                          {copied === "key" ? zh.apiServerCopied : zh.apiServerCopy}
                        </button>
                      </div>
                      <div className="text-[var(--muted)]">{zh.apiServerRevealedHint}</div>
                    </div>
                  )}

                  {!settings.envOverride && (
                    <div className="flex flex-col gap-3">
                      <form
                        className="flex flex-col gap-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void saveCustom();
                        }}
                      >
                        <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                          {zh.apiServerSetLabel}
                          <input
                            type="password"
                            autoComplete="new-password"
                            data-testid="api-server-key-input"
                            className={inputClass}
                            placeholder={zh.apiServerSetPlaceholder}
                            value={customKey}
                            onChange={(e) => setCustomKey(e.target.value)}
                          />
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <button type="submit" data-testid="api-server-save-key" disabled={busy} className={primaryClass}>
                            {busy ? zh.apiServerSaving : zh.apiServerSetSave}
                          </button>
                          <button type="button" data-testid="api-server-generate-key" disabled={busy} onClick={() => void generate()} className={secondaryClass}>
                            {zh.apiServerGenerate}
                          </button>
                          {settings.authEnabled && (
                            <button type="button" data-testid="api-server-disable-auth" disabled={busy} onClick={() => void disable()} className={secondaryClass}>
                              {zh.apiServerDisable}
                            </button>
                          )}
                        </div>
                      </form>
                    </div>
                  )}
                </section>

                <section className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4">
                  <h2 className="text-sm font-medium">{zh.apiServerCurlTitle}</h2>
                  <p className="text-xs text-[var(--muted)]">{zh.apiServerCurlHint}</p>
                  <pre data-testid="api-server-curl" className="scrollbar-thin overflow-x-auto rounded-lg bg-[var(--panel-2)] p-3 font-mono text-[11px] leading-relaxed">
                    {curlExample}
                  </pre>
                </section>
              </>
            )
          )}
        </div>
      </div>
    </div>
  );
}
