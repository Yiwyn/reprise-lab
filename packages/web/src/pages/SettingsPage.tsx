import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { RuntimeConfig } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { zh } from "../i18n/zh";

function parseList(text: string): string[] {
  const items = text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(items)];
}

export function SettingsPage({
  config,
  onConfigChange,
  onToggleSidebar,
}: {
  config: RuntimeConfig;
  onConfigChange: (config: RuntimeConfig) => void;
  onToggleSidebar: () => void;
}) {
  const [defaultModel, setDefaultModel] = useState(config.defaultModel ?? "");
  const [allowText, setAllowText] = useState(config.permissions.allow.join("\n"));
  const [denyText, setDenyText] = useState(config.permissions.deny.join("\n"));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDefaultModel(config.defaultModel ?? "");
    setAllowText(config.permissions.allow.join("\n"));
    setDenyText(config.permissions.deny.join("\n"));
  }, [config]);

  const modelOptions = [...config.models];
  if (defaultModel && !modelOptions.some((m) => `${m.provider}/${m.id}` === defaultModel)) {
    const idx = defaultModel.indexOf("/");
    modelOptions.push({
      provider: idx > 0 ? defaultModel.slice(0, idx) : "",
      id: idx > 0 ? defaultModel.slice(idx + 1) : defaultModel,
      label: defaultModel,
    });
  }

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const updated = await api.updateSettings({
        defaultModel: defaultModel || null,
        permissions: { allow: parseList(allowText), deny: parseList(denyText) },
      });
      onConfigChange(updated);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="settings-page" className="flex h-full min-h-0 flex-col">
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
        <div data-testid="settings-title" className="min-w-0 flex-1 truncate text-sm font-medium">
          {zh.settingsTitle}
        </div>
        <Link
          to="/"
          data-testid="settings-back"
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.settingsBack}
        </Link>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-2xl flex-col gap-5">
          <SettingsNav />
          <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4">
            <h2 className="text-sm font-medium">{zh.settingsModelSection}</h2>
            <p className="mt-1 text-xs text-[var(--muted)]">{zh.settingsModelHint}</p>
            <label className="mt-3 block text-xs text-[var(--muted)]" htmlFor="settings-default-model">
              {zh.settingsModelSection}
            </label>
            <select
              id="settings-default-model"
              data-testid="settings-default-model"
              value={defaultModel}
              disabled={config.models.length === 0}
              onChange={(e) => {
                setDefaultModel(e.target.value);
                setSaved(false);
              }}
              className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm disabled:opacity-50"
            >
              {modelOptions.length === 0 && <option value="">{zh.settingsModelNone}</option>}
              {modelOptions.map((m) => {
                const ref = `${m.provider}/${m.id}`;
                return (
                  <option key={ref} value={ref}>
                    {m.label} · {ref}
                  </option>
                );
              })}
            </select>
          </section>

          <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4">
            <h2 className="text-sm font-medium">{zh.settingsPermissionsSection}</h2>
            <p className="mt-1 text-xs text-[var(--muted)]">{zh.settingsPermissionsHint}</p>
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs text-[var(--muted)]" htmlFor="settings-allow">
                  {zh.settingsAllowLabel}
                </label>
                <textarea
                  id="settings-allow"
                  data-testid="settings-allow"
                  value={allowText}
                  spellCheck={false}
                  rows={7}
                  placeholder={zh.settingsAllowPlaceholder}
                  onChange={(e) => {
                    setAllowText(e.target.value);
                    setSaved(false);
                  }}
                  className="mt-1 w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--muted)]" htmlFor="settings-deny">
                  {zh.settingsDenyLabel}
                </label>
                <textarea
                  id="settings-deny"
                  data-testid="settings-deny"
                  value={denyText}
                  spellCheck={false}
                  rows={7}
                  placeholder={zh.settingsDenyPlaceholder}
                  onChange={(e) => {
                    setDenyText(e.target.value);
                    setSaved(false);
                  }}
                  className="mt-1 w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
            <div className="mt-4 flex items-center gap-3">
              <button
                type="button"
                data-testid="settings-save"
                disabled={saving}
                onClick={() => void save()}
                className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
              >
                {saving ? zh.settingsSaving : zh.settingsSave}
              </button>
              {saved && (
                <span data-testid="settings-saved" className="text-xs text-[var(--success)]">
                  {zh.settingsSaved}
                </span>
              )}
              {error && (
                <span data-testid="settings-error" className="break-words text-xs text-[var(--danger)]">
                  {error}
                </span>
              )}
            </div>
          </section>

          <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 text-xs text-[var(--muted)]">
            <h2 className="text-sm font-medium text-[var(--text)]">{zh.settingsInfoSection}</h2>
            <dl className="mt-3 grid gap-2 sm:grid-cols-[110px_1fr]">
              <dt>{zh.settingsWorkspaceId}</dt>
              <dd className="break-all font-mono text-[var(--text)]">{config.workspaceId}</dd>
              <dt>{zh.settingsWorkspace}</dt>
              <dd className="break-all font-mono text-[var(--text)]">{config.workspace}</dd>
              <dt>{zh.settingsAgentHome}</dt>
              <dd className="break-all font-mono text-[var(--text)]">{config.agentHome}</dd>
              <dt>{zh.settingsConfigFile}</dt>
              <dd className="break-all font-mono text-[var(--text)]">{`${config.agentHome}/config.json`}</dd>
            </dl>
          </section>
        </div>
      </div>
    </div>
  );
}
