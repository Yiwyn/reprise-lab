import { useEffect, useState } from "react";
import type { RuntimeConfig } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { Segmented, SettingsCard, SettingsRow } from "../components/SettingsUi";
import { zh } from "../i18n/zh";
import { ACCENT_PRESETS, applyUiPrefs, FONT_SCALES, loadUiPrefs, saveUiPrefs, type FontScale, type ThemePref, type UiPrefs } from "../uiPrefs";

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
  const [prefs, setPrefs] = useState<UiPrefs>(() => loadUiPrefs());

  useEffect(() => {
    setDefaultModel(config.defaultModel ?? "");
    setAllowText(config.permissions.allow.join("\n"));
    setDenyText(config.permissions.deny.join("\n"));
  }, [config]);

  const updatePrefs = (patch: Partial<UiPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveUiPrefs(next);
      applyUiPrefs(next);
      return next;
    });
  };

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

  const fieldClass =
    "w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)] disabled:opacity-50";

  return (
    <SettingsLayout testId="settings-page" title={zh.settingsTabGeneral} onToggleSidebar={onToggleSidebar} maxWidth="max-w-2xl">
      <SettingsCard title={zh.settingsAppearanceSection} testId="settings-appearance">
        <SettingsRow label={zh.settingsThemeLabel} hint={zh.settingsThemeHint}>
          <Segmented<ThemePref>
            value={prefs.theme}
            ariaLabel={zh.settingsThemeLabel}
            onChange={(theme) => updatePrefs({ theme })}
            options={[
              { value: "system", label: zh.settingsThemeSystem, testId: "settings-theme-system" },
              { value: "light", label: zh.settingsThemeLight, testId: "settings-theme-light" },
              { value: "dark", label: zh.settingsThemeDark, testId: "settings-theme-dark" },
            ]}
          />
        </SettingsRow>
        <SettingsRow label={zh.settingsAccentLabel} hint={zh.settingsAccentHint}>
          <div className="flex items-center gap-2 px-1" role="group" aria-label={zh.settingsAccentLabel}>
            {ACCENT_PRESETS.map((preset) => {
              const selected = prefs.accent === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  title={preset.label}
                  aria-label={preset.label}
                  aria-pressed={selected}
                  data-testid={`settings-accent-${preset.id}`}
                  onClick={() => updatePrefs({ accent: preset.id })}
                  className={`h-5 w-5 rounded-full transition-transform hover:scale-110 ${
                    selected ? "ring-2 ring-[var(--text)] ring-offset-2 ring-offset-[var(--panel)]" : ""
                  }`}
                  style={{ background: preset.light }}
                />
              );
            })}
          </div>
        </SettingsRow>
        <SettingsRow label={zh.settingsFontSizeLabel} hint={zh.settingsFontSizeHint}>
          <Segmented<FontScale>
            value={prefs.fontSize}
            ariaLabel={zh.settingsFontSizeLabel}
            onChange={(fontSize) => updatePrefs({ fontSize })}
            options={FONT_SCALES.map((scale) => ({ value: scale, label: `${scale}%`, testId: `settings-font-size-${scale}` }))}
          />
        </SettingsRow>
        <SettingsRow label={zh.settingsLanguageLabel} hint={zh.settingsLanguageHint}>
          <span className="rounded-xl border border-[var(--border)] bg-[var(--panel-2)] px-3 py-1.5 text-xs text-[var(--muted)]">
            {zh.settingsLanguageValue}
          </span>
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={zh.settingsModelSection} hint={zh.settingsModelHint} testId="settings-model-card">
        <SettingsRow label={zh.settingsModelSection}>
          <select
            id="settings-default-model"
            data-testid="settings-default-model"
            value={defaultModel}
            disabled={config.models.length === 0}
            onChange={(e) => {
              setDefaultModel(e.target.value);
              setSaved(false);
            }}
            className={`${fieldClass} sm:w-72`}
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
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={zh.settingsPermissionsSection} hint={zh.settingsPermissionsHint} testId="settings-permissions-card">
        <SettingsRow label={zh.settingsAllowLabel} stacked>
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
            className="w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--bg)] p-2.5 font-mono text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
          />
        </SettingsRow>
        <SettingsRow label={zh.settingsDenyLabel} stacked>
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
            className="w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--bg)] p-2.5 font-mono text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
          />
        </SettingsRow>
        <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] py-3">
          <button
            type="button"
            data-testid="settings-save"
            disabled={saving}
            onClick={() => void save()}
            className="rounded-xl bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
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
      </SettingsCard>

      <SettingsCard title={zh.settingsInfoSection} testId="settings-info-card">
        {[
          [zh.settingsWorkspaceId, config.workspaceId],
          [zh.settingsWorkspace, config.workspace],
          [zh.settingsAgentHome, config.agentHome],
          [zh.settingsConfigFile, `${config.agentHome}/config.json`],
        ].map(([label, value]) => (
          <div key={label} className="flex flex-col gap-1 border-b border-[var(--border)] py-3 last:border-b-0 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <span className="shrink-0 text-sm text-[var(--text)]">{label}</span>
            <span className="break-all text-right font-mono text-xs text-[var(--muted)]">{value}</span>
          </div>
        ))}
      </SettingsCard>
    </SettingsLayout>
  );
}
