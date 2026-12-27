import { useCallback, useEffect, useMemo, useState } from "react";
import type { RuntimeConfig, Scenario, ScenarioInput, SkillInfo } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { zh } from "../i18n/zh";

interface FormState {
  id: string;
  name: string;
  description: string;
  model: string;
  mcpAll: boolean;
  mcpServers: string[];
  skillsAll: boolean;
  skills: string[];
  allowText: string;
  denyText: string;
  systemPrompt: string;
}

const EMPTY_FORM: FormState = {
  id: "",
  name: "",
  description: "",
  model: "",
  mcpAll: true,
  mcpServers: [],
  skillsAll: true,
  skills: [],
  allowText: "",
  denyText: "",
  systemPrompt: "",
};

function toForm(s: Scenario): FormState {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    model: s.model ?? "",
    mcpAll: s.mcpServers === null,
    mcpServers: s.mcpServers ?? [],
    skillsAll: s.skills === null,
    skills: s.skills ?? [],
    allowText: (s.permissions?.allow ?? []).join("\n"),
    denyText: (s.permissions?.deny ?? []).join("\n"),
    systemPrompt: s.systemPrompt,
  };
}

function splitLines(text: string): string[] {
  return [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
}

function toggleItem(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

const inputClass =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)] disabled:opacity-60";

export function ScenariosPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [config, setConfig] = useState<RuntimeConfig | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, cfg, skillList, mcpStatus] = await Promise.all([
        api.listScenarios(),
        api.getConfig(),
        api.getSkills().catch(() => [] as SkillInfo[]),
        api.getMcpStatus().catch(() => null),
      ]);
      setScenarios(list);
      setConfig(cfg);
      setSkills(skillList);
      setMcpServers((mcpStatus?.servers ?? []).map((s) => s.name));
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

  const modelOptions = useMemo(() => {
    const list = (config?.models ?? []).map((m) => ({ value: `${m.provider}/${m.id}`, label: `${m.label}（${m.provider}/${m.id}）` }));
    if (form?.model && !list.some((m) => m.value === form.model)) {
      list.unshift({ value: form.model, label: form.model });
    }
    return list;
  }, [config, form?.model]);

  const serverNames = useMemo(() => {
    const names = new Set<string>(mcpServers);
    for (const s of scenarios) for (const name of s.mcpServers ?? []) names.add(name);
    for (const name of form?.mcpServers ?? []) names.add(name);
    return [...names].sort();
  }, [mcpServers, scenarios, form?.mcpServers]);

  const skillNames = useMemo(() => {
    const names = new Set<string>(skills.map((s) => s.name));
    for (const s of scenarios) for (const name of s.skills ?? []) names.add(name);
    for (const name of form?.skills ?? []) names.add(name);
    return [...names].sort();
  }, [skills, scenarios, form?.skills]);

  const startNew = () => {
    setEditingId(null);
    setError(null);
    setForm({ ...EMPTY_FORM, mcpServers: [], skills: [] });
  };

  const startEdit = (s: Scenario) => {
    setEditingId(s.id);
    setError(null);
    setForm(toForm(s));
  };

  const update = (patch: Partial<FormState>) => setForm((prev) => (prev ? { ...prev, ...patch } : prev));

  const save = async () => {
    if (!form || saving) return;
    const id = form.id.trim();
    const name = form.name.trim();
    if (!id || !name) {
      setError(zh.scenarioIdRequired);
      return;
    }
    const allow = splitLines(form.allowText);
    const deny = splitLines(form.denyText);
    const input: ScenarioInput = {
      id,
      name,
      description: form.description.trim(),
      model: form.model ? form.model : null,
      mcpServers: form.mcpAll ? null : form.mcpServers,
      skills: form.skillsAll ? null : form.skills,
      permissions: allow.length > 0 || deny.length > 0 ? { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } : null,
      systemPrompt: form.systemPrompt,
    };
    setSaving(true);
    setError(null);
    try {
      if (editingId) await api.updateScenario(editingId, input);
      else await api.createScenario(input);
      setForm(null);
      setEditingId(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (s: Scenario) => {
    if (busyId) return;
    if (!window.confirm(zh.scenariosDeleteConfirm)) return;
    setBusyId(s.id);
    setError(null);
    try {
      await api.deleteScenario(s.id);
      if (editingId === s.id) {
        setForm(null);
        setEditingId(null);
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-testid="scenarios-page" className="flex h-full min-h-0 flex-col">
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
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{zh.scenariosTitle}</div>
        <button
          type="button"
          data-testid="scenario-new"
          onClick={startNew}
          className="rounded-lg bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-white"
        >
          ＋ {zh.scenariosNew}
        </button>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          <SettingsNav />
          <p className="text-xs text-[var(--muted)]">{zh.scenariosHint}</p>
          {error && (
            <div
              data-testid="scenario-error"
              className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]"
            >
              {error}
            </div>
          )}

          {form && (
            <div
              data-testid="scenario-form"
              className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
            >
              <div className="text-sm font-medium">{editingId ? zh.scenariosEdit : zh.scenariosNew}</div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                  {zh.scenarioIdLabel}
                  <input
                    data-testid="scenario-id"
                    className={inputClass}
                    value={form.id}
                    disabled={Boolean(editingId)}
                    placeholder="crm-assistant"
                    onChange={(e) => update({ id: e.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                  {zh.scenarioNameLabel}
                  <input
                    data-testid="scenario-name"
                    className={inputClass}
                    value={form.name}
                    placeholder="CRM 助手"
                    onChange={(e) => update({ name: e.target.value })}
                  />
                </label>
              </div>
              <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                {zh.scenarioDescriptionLabel}
                <input
                  data-testid="scenario-description"
                  className={inputClass}
                  value={form.description}
                  onChange={(e) => update({ description: e.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                {zh.scenarioModelLabel}
                <select
                  data-testid="scenario-model"
                  className={inputClass}
                  value={form.model}
                  onChange={(e) => update({ model: e.target.value })}
                >
                  <option value="">{zh.scenarioModelDefault}</option>
                  {modelOptions.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>

              <div>
                <label className="flex items-center gap-2 text-xs text-[var(--text)]">
                  <input
                    type="checkbox"
                    data-testid="scenario-mcp-all"
                    checked={form.mcpAll}
                    onChange={(e) => update({ mcpAll: e.target.checked })}
                  />
                  {zh.scenarioMcpAll}
                </label>
                {!form.mcpAll && (
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {serverNames.length === 0 ? (
                      <span className="text-xs text-[var(--muted)]">{zh.scenarioMcpNone}</span>
                    ) : (
                      serverNames.map((name) => (
                        <label
                          key={name}
                          className="flex items-center gap-1.5 rounded-lg border border-[var(--border)] px-2 py-1 text-xs"
                        >
                          <input
                            type="checkbox"
                            data-testid={`scenario-mcp-${name}`}
                            checked={form.mcpServers.includes(name)}
                            onChange={() => update({ mcpServers: toggleItem(form.mcpServers, name) })}
                          />
                          {name}
                        </label>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div>
                <label className="flex items-center gap-2 text-xs text-[var(--text)]">
                  <input
                    type="checkbox"
                    data-testid="scenario-skills-all"
                    checked={form.skillsAll}
                    onChange={(e) => update({ skillsAll: e.target.checked })}
                  />
                  {zh.scenarioSkillsAll}
                </label>
                {!form.skillsAll && (
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {skillNames.length === 0 ? (
                      <span className="text-xs text-[var(--muted)]">{zh.scenarioSkillsNone}</span>
                    ) : (
                      skillNames.map((name) => (
                        <label
                          key={name}
                          className="flex items-center gap-1.5 rounded-lg border border-[var(--border)] px-2 py-1 text-xs"
                        >
                          <input
                            type="checkbox"
                            data-testid={`scenario-skill-${name}`}
                            checked={form.skills.includes(name)}
                            onChange={() => update({ skills: toggleItem(form.skills, name) })}
                          />
                          {name}
                        </label>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                  {zh.scenarioPermAllow}
                  <textarea
                    data-testid="scenario-allow"
                    className={`${inputClass} min-h-16 font-mono`}
                    placeholder={zh.scenarioPermPlaceholder}
                    value={form.allowText}
                    onChange={(e) => update({ allowText: e.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                  {zh.scenarioPermDeny}
                  <textarea
                    data-testid="scenario-deny"
                    className={`${inputClass} min-h-16 font-mono`}
                    placeholder={zh.scenarioPermPlaceholder}
                    value={form.denyText}
                    onChange={(e) => update({ denyText: e.target.value })}
                  />
                </label>
              </div>

              <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                {zh.scenarioPrompt}
                <textarea
                  data-testid="scenario-prompt"
                  className={`${inputClass} min-h-24`}
                  value={form.systemPrompt}
                  onChange={(e) => update({ systemPrompt: e.target.value })}
                />
              </label>

              {form.id.trim() && (
                <div className="text-[11px] text-[var(--muted)]">
                  {`$AGENT_HOME/scenarios/${form.id.trim()}/skills/`}
                </div>
              )}

              <div className="flex gap-2">
                <button
                  type="button"
                  data-testid="scenario-save"
                  disabled={saving}
                  onClick={() => void save()}
                  className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                >
                  {saving ? zh.scenarioSaving : editingId ? zh.scenarioSave : zh.scenarioCreate}
                </button>
                <button
                  type="button"
                  data-testid="scenario-cancel"
                  onClick={() => {
                    setForm(null);
                    setEditingId(null);
                    setError(null);
                  }}
                  className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
                >
                  {zh.scenarioCancel}
                </button>
              </div>
            </div>
          )}

          {loading && !scenarios.length && (
            <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.scenariosLoading}</div>
          )}
          {!loading && scenarios.length === 0 && !form && (
            <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.scenariosEmpty}</div>
          )}
          {scenarios.map((s) => (
            <div
              key={s.id}
              data-testid="scenario-card"
              data-scenario-id={s.id}
              className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span data-testid="scenario-card-name" className="text-sm font-medium">
                      {s.name}
                    </span>
                    <span className="rounded bg-[var(--panel-2)] px-1.5 py-0.5 text-[11px] text-[var(--muted)]">{s.id}</span>
                  </div>
                  {s.description && <div className="mt-1 text-xs text-[var(--muted)]">{s.description}</div>}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    data-testid="scenario-edit"
                    onClick={() => startEdit(s)}
                    className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
                  >
                    {zh.scenariosEdit}
                  </button>
                  <button
                    type="button"
                    data-testid="scenario-delete"
                    disabled={busyId === s.id}
                    onClick={() => void remove(s)}
                    className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--danger)] hover:bg-[var(--panel-2)] disabled:opacity-40"
                  >
                    {zh.scenariosDelete}
                  </button>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                <span className="rounded bg-[var(--panel-2)] px-1.5 py-0.5 text-[var(--muted)]">
                  {`模型：${s.model ?? zh.scenarioModelDefault}`}
                </span>
                <span className="rounded bg-[var(--panel-2)] px-1.5 py-0.5 text-[var(--muted)]">
                  {s.mcpServers === null ? "MCP：全部" : `MCP：${s.mcpServers.join(", ") || "无"}`}
                </span>
                <span className="rounded bg-[var(--panel-2)] px-1.5 py-0.5 text-[var(--muted)]">
                  {s.skills === null ? "技能：全部" : `技能：${s.skills.join(", ") || "无"}`}
                </span>
                {s.permissions?.allow?.length ? (
                  <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent)]">
                    {`+allow：${s.permissions.allow.join(", ")}`}
                  </span>
                ) : null}
                {s.permissions?.deny?.length ? (
                  <span className="rounded bg-[var(--danger-soft)] px-1.5 py-0.5 text-[var(--danger)]">
                    {`+deny：${s.permissions.deny.join(", ")}`}
                  </span>
                ) : null}
              </div>
              {s.systemPrompt && (
                <div className="mt-2 line-clamp-3 whitespace-pre-wrap rounded-lg bg-[var(--panel-2)] px-2 py-1.5 text-xs text-[var(--muted)]">
                  {s.systemPrompt}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
