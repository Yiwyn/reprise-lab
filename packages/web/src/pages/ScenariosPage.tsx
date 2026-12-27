import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { RuntimeConfig, Scenario, ScenarioInput, SkillInfo } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, CheckboxField, LoadingState, SelectField } from "../components/ui";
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
    <SettingsLayout
      testId="scenarios-page"
      title={zh.scenariosTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-new"
          onPress={startNew}
          className="gap-1.5"
        >
          <Plus size={14} />
          {zh.scenariosNew}
        </Button>
      }
    >
      <p className="text-xs leading-relaxed text-muted">{zh.scenariosHint}</p>
      {error && (
        <AlertBox status="danger" testId="scenario-error">
          {error}
        </AlertBox>
      )}

      {form && (
        <Card data-testid="scenario-form" className="gap-4 p-5">
          <div className="text-sm font-semibold text-foreground">{editingId ? zh.scenariosEdit : zh.scenariosNew}</div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-id" className="text-xs text-muted">
                {zh.scenarioIdLabel}
              </Label>
              <Input
                id="scenario-id"
                data-testid="scenario-id"
                fullWidth
                value={form.id}
                disabled={Boolean(editingId)}
                placeholder="crm-assistant"
                onChange={(e) => update({ id: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-name" className="text-xs text-muted">
                {zh.scenarioNameLabel}
              </Label>
              <Input
                id="scenario-name"
                data-testid="scenario-name"
                fullWidth
                value={form.name}
                placeholder="CRM 助手"
                onChange={(e) => update({ name: e.target.value })}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-description" className="text-xs text-muted">
              {zh.scenarioDescriptionLabel}
            </Label>
            <Input
              id="scenario-description"
              data-testid="scenario-description"
              fullWidth
              value={form.description}
              onChange={(e) => update({ description: e.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs text-muted">{zh.scenarioModelLabel}</Label>
            <SelectField
              testId="scenario-model"
              ariaLabel={zh.scenarioModelLabel}
              value={form.model}
              onChange={(value) => update({ model: value })}
              options={[{ value: "", label: zh.scenarioModelDefault }, ...modelOptions]}
            />
          </div>

          <div className="flex flex-col gap-2">
            <CheckboxField
              testId="scenario-mcp-all"
              isSelected={form.mcpAll}
              onChange={(selected) => update({ mcpAll: selected })}
            >
              <span className="text-sm text-foreground">{zh.scenarioMcpAll}</span>
            </CheckboxField>
            {!form.mcpAll && (
              <div className="flex flex-wrap gap-2 rounded-xl bg-surface-secondary p-3">
                {serverNames.length === 0 ? (
                  <span className="text-xs text-muted">{zh.scenarioMcpNone}</span>
                ) : (
                  serverNames.map((name) => (
                    <div key={name} className="rounded-lg bg-surface px-2.5 py-1.5">
                      <CheckboxField
                        testId={`scenario-mcp-${name}`}
                        isSelected={form.mcpServers.includes(name)}
                        onChange={() => update({ mcpServers: toggleItem(form.mcpServers, name) })}
                      >
                        <span className="font-mono text-xs text-foreground">{name}</span>
                      </CheckboxField>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <CheckboxField
              testId="scenario-skills-all"
              isSelected={form.skillsAll}
              onChange={(selected) => update({ skillsAll: selected })}
            >
              <span className="text-sm text-foreground">{zh.scenarioSkillsAll}</span>
            </CheckboxField>
            {!form.skillsAll && (
              <div className="flex flex-wrap gap-2 rounded-xl bg-surface-secondary p-3">
                {skillNames.length === 0 ? (
                  <span className="text-xs text-muted">{zh.scenarioSkillsNone}</span>
                ) : (
                  skillNames.map((name) => (
                    <div key={name} className="rounded-lg bg-surface px-2.5 py-1.5">
                      <CheckboxField
                        testId={`scenario-skill-${name}`}
                        isSelected={form.skills.includes(name)}
                        onChange={() => update({ skills: toggleItem(form.skills, name) })}
                      >
                        <span className="font-mono text-xs text-foreground">{name}</span>
                      </CheckboxField>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-allow" className="text-xs text-muted">
                {zh.scenarioPermAllow}
              </Label>
              <TextArea
                id="scenario-allow"
                data-testid="scenario-allow"
                fullWidth
                variant="secondary"
                className="min-h-20 font-mono text-xs"
                placeholder={zh.scenarioPermPlaceholder}
                value={form.allowText}
                onChange={(e) => update({ allowText: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-deny" className="text-xs text-muted">
                {zh.scenarioPermDeny}
              </Label>
              <TextArea
                id="scenario-deny"
                data-testid="scenario-deny"
                fullWidth
                variant="secondary"
                className="min-h-20 font-mono text-xs"
                placeholder={zh.scenarioPermPlaceholder}
                value={form.denyText}
                onChange={(e) => update({ denyText: e.target.value })}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-prompt" className="text-xs text-muted">
              {zh.scenarioPrompt}
            </Label>
            <TextArea
              id="scenario-prompt"
              data-testid="scenario-prompt"
              fullWidth
              variant="secondary"
              className="min-h-28"
              value={form.systemPrompt}
              onChange={(e) => update({ systemPrompt: e.target.value })}
            />
          </div>

          {form.id.trim() && (
            <div className="font-mono text-[11px] text-muted">{`$AGENT_HOME/scenarios/${form.id.trim()}/skills/`}</div>
          )}

          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="scenario-save"
              isDisabled={saving}
              onPress={() => void save()}
            >
              {saving ? zh.scenarioSaving : editingId ? zh.scenarioSave : zh.scenarioCreate}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="scenario-cancel"
              onPress={() => {
                setForm(null);
                setEditingId(null);
                setError(null);
              }}
            >
              {zh.scenarioCancel}
            </Button>
          </div>
        </Card>
      )}

      {loading && !scenarios.length && <LoadingState label={zh.scenariosLoading} className="py-10" />}
      {!loading && scenarios.length === 0 && !form && (
        <div className="rounded-2xl border border-dashed border-border bg-surface px-4 py-10 text-center text-sm text-muted">
          {zh.scenariosEmpty}
        </div>
      )}
      {scenarios.map((s) => (
        <Card
          key={s.id}
          data-testid="scenario-card"
          data-scenario-id={s.id}
          className="gap-3 p-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span data-testid="scenario-card-name" className="text-sm font-semibold text-foreground">
                  {s.name}
                </span>
                <Chip color="default" variant="soft" size="sm" className="font-mono">
                  {s.id}
                </Chip>
              </div>
              {s.description && <div className="mt-1 text-xs text-muted">{s.description}</div>}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="scenario-edit"
                onPress={() => startEdit(s)}
                className="gap-1"
              >
                <Pencil size={13} />
                {zh.scenariosEdit}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="scenario-delete"
                isDisabled={busyId === s.id}
                onPress={() => void remove(s)}
                className="gap-1 text-danger hover:bg-danger-soft"
              >
                <Trash2 size={13} />
                {zh.scenariosDelete}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Chip color="default" variant="soft" size="sm">
              {`模型：${s.model ?? zh.scenarioModelDefault}`}
            </Chip>
            <Chip color="default" variant="soft" size="sm">
              {s.mcpServers === null ? "MCP：全部" : `MCP：${s.mcpServers.join(", ") || "无"}`}
            </Chip>
            <Chip color="default" variant="soft" size="sm">
              {s.skills === null ? "技能：全部" : `技能：${s.skills.join(", ") || "无"}`}
            </Chip>
            {s.permissions?.allow?.length ? (
              <Chip color="accent" variant="soft" size="sm">
                {`+allow：${s.permissions.allow.join(", ")}`}
              </Chip>
            ) : null}
            {s.permissions?.deny?.length ? (
              <Chip color="danger" variant="soft" size="sm">
                {`+deny：${s.permissions.deny.join(", ")}`}
              </Chip>
            ) : null}
          </div>
          {s.systemPrompt && (
            <div className="line-clamp-3 whitespace-pre-wrap rounded-xl bg-surface-secondary px-3 py-2 text-xs leading-relaxed text-muted">
              {s.systemPrompt}
            </div>
          )}
        </Card>
      ))}
    </SettingsLayout>
  );
}
