import { useEffect, useState } from "react";
import { Button, Chip, Input, Label, TextArea } from "@heroui/react";
import type { AccessKey, RuntimeConfig } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { Segmented, SettingsCard, SettingsRow } from "../components/SettingsUi";
import { AlertBox, SelectField } from "../components/ui";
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
  const [accessKeys, setAccessKeys] = useState<AccessKey[]>([]);
  const [akLoading, setAkLoading] = useState(true);
  const [akBusy, setAkBusy] = useState(false);
  const [akError, setAkError] = useState<string | null>(null);
  const [newAk, setNewAk] = useState("");
  const [createdAk, setCreatedAk] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listAccessKeys()
      .then((res) => {
        if (cancelled) return;
        setAccessKeys(res.items);
        setAkError(null);
      })
      .catch((err) => {
        if (!cancelled) setAkError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setAkLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const addAk = async (generate: boolean) => {
    if (akBusy) return;
    const key = newAk.trim();
    if (!generate && !key) {
      setAkError(zh.accessKeysKeyRequired);
      return;
    }
    setAkBusy(true);
    setAkError(null);
    try {
      const res = await api.createAccessKey(generate ? {} : { key });
      setAccessKeys(res.items);
      setCreatedAk(res.created ?? null);
      if (!generate) setNewAk("");
    } catch (err) {
      setAkError(err instanceof Error ? err.message : String(err));
    } finally {
      setAkBusy(false);
    }
  };

  const removeAk = async (key: string) => {
    if (akBusy) return;
    if (!window.confirm(zh.accessKeysDeleteConfirm)) return;
    setAkBusy(true);
    setAkError(null);
    try {
      const res = await api.deleteAccessKey(key);
      setAccessKeys(res.items);
    } catch (err) {
      setAkError(err instanceof Error ? err.message : String(err));
    } finally {
      setAkBusy(false);
    }
  };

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
                  className={`h-6 w-6 rounded-full transition-transform hover:scale-110 ${
                    selected ? "ring-2 ring-foreground ring-offset-2 ring-offset-surface" : ""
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
          <Chip color="default" variant="soft" size="md">
            {zh.settingsLanguageValue}
          </Chip>
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={zh.accessKeysSection} hint={zh.accessKeysHint} testId="settings-ak-card">
        <div className="flex flex-col gap-2 py-3">
          {akLoading ? (
            <div className="text-xs text-muted">{zh.accessKeysLoading}</div>
          ) : (
            accessKeys.map((item) => (
              <div
                key={item.key}
                data-testid={`settings-ak-row-${item.role}`}
                className="flex flex-wrap items-center gap-2 rounded-xl bg-surface-secondary px-3 py-2"
              >
                <Chip color={item.role === "admin" ? "accent" : "default"} variant="soft" size="sm">
                  {item.role === "admin" ? zh.accessKeysAdminBadge : zh.accessKeysNormalBadge}
                </Chip>
                {item.role === "admin" ? (
                  <span className="font-mono text-xs text-muted">••••••••</span>
                ) : (
                  <code className="font-mono text-xs text-foreground">{item.key}</code>
                )}
                {item.role === "admin" ? (
                  <span className="ml-auto text-xs text-muted">{zh.accessKeysAdminKeyLabel}</span>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="settings-ak-delete"
                    isDisabled={akBusy}
                    onPress={() => void removeAk(item.key)}
                    className="ml-auto text-danger"
                  >
                    {zh.accessKeysDelete}
                  </Button>
                )}
              </div>
            ))
          )}
          {!akLoading && accessKeys.every((item) => item.role !== "normal") && (
            <div className="text-xs text-muted">{zh.accessKeysEmpty}</div>
          )}
        </div>
        <div className="flex flex-col gap-2 border-t border-separator py-3">
          <Label htmlFor="settings-ak-input" className="text-xs text-muted">
            {zh.accessKeysAddPlaceholder}
          </Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="settings-ak-input"
              data-testid="settings-ak-input"
              value={newAk}
              onChange={(e) => setNewAk(e.target.value)}
              placeholder={zh.accessKeysAddPlaceholder}
              className="min-w-48 flex-1"
            />
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="settings-ak-add"
              isDisabled={akBusy}
              onPress={() => void addAk(false)}
            >
              {zh.accessKeysAdd}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="settings-ak-generate"
              isDisabled={akBusy}
              onPress={() => void addAk(true)}
            >
              {zh.accessKeysGenerate}
            </Button>
          </div>
          {createdAk && (
            <div data-testid="settings-ak-created" className="text-xs text-foreground">
              {zh.accessKeysCreated}
              <code className="ml-1 rounded bg-surface-secondary px-1.5 py-0.5 font-mono">{createdAk}</code>
            </div>
          )}
          {akError && (
            <AlertBox status="danger" testId="settings-ak-error" className="w-auto">
              {akError}
            </AlertBox>
          )}
        </div>
      </SettingsCard>

      <SettingsCard title={zh.settingsModelSection} hint={zh.settingsModelHint} testId="settings-model-card">
        <SettingsRow label={zh.settingsModelSection}>
          <SelectField
            id="settings-default-model"
            testId="settings-default-model"
            ariaLabel={zh.settingsModelSection}
            value={defaultModel}
            isDisabled={config.models.length === 0}
            onChange={(value) => {
              setDefaultModel(value);
              setSaved(false);
            }}
            options={
              modelOptions.length === 0
                ? [{ value: "", label: zh.settingsModelNone }]
                : modelOptions.map((m) => {
                    const ref = `${m.provider}/${m.id}`;
                    return { value: ref, label: `${m.label} · ${ref}` };
                  })
            }
            className="sm:w-80"
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={zh.settingsPermissionsSection} hint={zh.settingsPermissionsHint} testId="settings-permissions-card">
        <SettingsRow label={zh.settingsAllowLabel} stacked>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="settings-allow" className="text-xs text-muted">
              {zh.settingsAllowPlaceholder}
            </Label>
            <TextArea
              id="settings-allow"
              data-testid="settings-allow"
              fullWidth
              value={allowText}
              spellCheck={false}
              rows={7}
              placeholder={zh.settingsAllowPlaceholder}
              onChange={(e) => {
                setAllowText(e.target.value);
                setSaved(false);
              }}
              className="resize-y font-mono text-xs"
            />
          </div>
        </SettingsRow>
        <SettingsRow label={zh.settingsDenyLabel} stacked>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="settings-deny" className="text-xs text-muted">
              {zh.settingsDenyPlaceholder}
            </Label>
            <TextArea
              id="settings-deny"
              data-testid="settings-deny"
              fullWidth
              value={denyText}
              spellCheck={false}
              rows={7}
              placeholder={zh.settingsDenyPlaceholder}
              onChange={(e) => {
                setDenyText(e.target.value);
                setSaved(false);
              }}
              className="resize-y font-mono text-xs"
            />
          </div>
        </SettingsRow>
        <div className="flex flex-wrap items-center gap-3 py-3">
          <Button type="button" variant="primary" data-testid="settings-save" isDisabled={saving} onPress={() => void save()}>
            {saving ? zh.settingsSaving : zh.settingsSave}
          </Button>
          {saved && (
            <Chip color="success" variant="soft" size="sm" data-testid="settings-saved">
              {zh.settingsSaved}
            </Chip>
          )}
          {error && <AlertBox status="danger" testId="settings-error" className="w-auto">{error}</AlertBox>}
        </div>
      </SettingsCard>

      <SettingsCard title={zh.settingsInfoSection} testId="settings-info-card">
        {[
          [zh.settingsWorkspaceId, config.workspaceId],
          [zh.settingsWorkspace, config.workspace],
          [zh.settingsAgentHome, config.agentHome],
          [zh.settingsConfigFile, `${config.agentHome}/config.json`],
        ].map(([label, value]) => (
          <div
            key={label}
            className="flex flex-col gap-1 border-b border-separator py-3.5 last:border-b-0 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
          >
            <span className="shrink-0 text-sm font-medium text-foreground">{label}</span>
            <span className="break-all text-right font-mono text-xs text-muted">{value}</span>
          </div>
        ))}
      </SettingsCard>
    </SettingsLayout>
  );
}
