import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { Eye, EyeOff, Pencil, Plus, Trash2, X } from "lucide-react";
import type {
  RuntimeConfig,
  Scenario,
  ScenarioInput,
  ScenarioPromptSnippet,
  ScenarioResources,
  SkillDetail,
  SkillInfo,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, CheckboxField, LoadingState, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";

interface FormState {
  discoveryEnabled: boolean;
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
  discoveryEnabled: false,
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
    discoveryEnabled: s.discoveryEnabled === true,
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ScenarioResourcePre({ children, testId }: { children: string; testId?: string }) {
  return (
    <pre
      data-testid={testId}
      className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-separator bg-surface p-3 font-mono text-[11px] leading-relaxed text-foreground"
    >
      {children || zh.scenarioViewEmptyContent}
    </pre>
  );
}

function ModalShell({
  overlayTestId,
  testId,
  title,
  subtitle,
  widthClass = "max-w-2xl",
  nested = false,
  onClose,
  closeTestId,
  headerActions,
  children,
}: {
  overlayTestId?: string;
  testId?: string;
  title: string;
  subtitle?: string;
  widthClass?: string;
  nested?: boolean;
  onClose: () => void;
  closeTestId?: string;
  headerActions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      data-testid={overlayTestId}
      className={`fixed inset-0 ${nested ? "z-[60]" : "z-50"} flex items-center justify-center bg-black/40 p-4`}
      onClick={onClose}
      role="presentation"
    >
      <div
        data-testid={testId}
        className={`flex max-h-[88vh] w-full ${widthClass} flex-col overflow-hidden rounded-2xl border border-separator bg-surface shadow-2xl`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-start justify-between gap-3 border-b border-separator px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">{title}</h2>
            {subtitle && <p className="mt-0.5 break-all font-mono text-[11px] text-muted">{subtitle}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {headerActions}
            <Button
              type="button"
              isIconOnly
              size="sm"
              variant="ghost"
              data-testid={closeTestId}
              aria-label={zh.scenarioViewClose}
              onPress={onClose}
            >
              <X size={15} />
            </Button>
          </div>
        </div>
        <div className="scrollbar-thin flex flex-col gap-4 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}

// ---- Scenario create/edit modal ---------------------------------------------

function ScenarioFormModal({
  form,
  editingId,
  saving,
  error,
  modelOptions,
  serverNames,
  skillNames,
  unavailableSkillNames,
  onChange,
  onSave,
  onCancel,
}: {
  form: FormState;
  editingId: string | null;
  saving: boolean;
  error: string | null;
  modelOptions: Array<{ value: string; label: string }>;
  serverNames: string[];
  skillNames: string[];
  unavailableSkillNames: string[];
  onChange: (patch: Partial<FormState>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const close = () => {
    if (!saving) onCancel();
  };
  return (
    <ModalShell
      overlayTestId="scenario-form-overlay"
      testId="scenario-form"
      title={editingId ? zh.scenariosEdit : zh.scenariosNew}
      widthClass="max-w-2xl"
      onClose={close}
      closeTestId="scenario-form-close"
    >
      {error && (
        <AlertBox status="danger" testId="scenario-form-error">
          {error}
        </AlertBox>
      )}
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
            onChange={(e) => onChange({ id: e.target.value })}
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
            onChange={(e) => onChange({ name: e.target.value })}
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
          onChange={(e) => onChange({ description: e.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label className="text-xs text-muted">{zh.scenarioModelLabel}</Label>
        <SelectField
          testId="scenario-model"
          ariaLabel={zh.scenarioModelLabel}
          value={form.model}
          onChange={(value) => onChange({ model: value })}
          options={[{ value: "", label: zh.scenarioModelDefault }, ...modelOptions]}
        />
      </div>

      <CheckboxField
        testId="scenario-discovery"
        isSelected={form.discoveryEnabled}
        onChange={(selected) => onChange({ discoveryEnabled: selected })}
      >
        {zh.scenarioDiscoveryLabel}
      </CheckboxField>

      <div className="flex flex-col gap-2">
        <CheckboxField
          testId="scenario-mcp-all"
          isSelected={form.mcpAll}
          onChange={(selected) => onChange({ mcpAll: selected })}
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
                    onChange={() => onChange({ mcpServers: toggleItem(form.mcpServers, name) })}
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
          onChange={(selected) => onChange({ skillsAll: selected })}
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
                    onChange={() => onChange({ skills: toggleItem(form.skills, name) })}
                  >
                    <span className="font-mono text-xs text-foreground">{name}</span>
                    {unavailableSkillNames.includes(name) && (
                      <span className="ml-1 text-[11px] text-warning-soft-foreground" data-testid={`scenario-skill-unavailable-${name}`}>
                        {zh.scenarioSkillUnavailable}
                      </span>
                    )}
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
            onChange={(e) => onChange({ allowText: e.target.value })}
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
            onChange={(e) => onChange({ denyText: e.target.value })}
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
          onChange={(e) => onChange({ systemPrompt: e.target.value })}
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
          onPress={onSave}
        >
          {saving ? zh.scenarioSaving : editingId ? zh.scenarioSave : zh.scenarioCreate}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-cancel"
          isDisabled={saving}
          onPress={onCancel}
        >
          {zh.scenarioCancel}
        </Button>
      </div>
    </ModalShell>
  );
}

// ---- Scenario skill / prompt edit modals ------------------------------------

function ScenarioSkillFormModal({
  scenarioId,
  skill,
  onClose,
  onSaved,
}: {
  scenarioId: string;
  skill: SkillDetail | null;
  onClose: () => void;
  onSaved: (resources: ScenarioResources) => void;
}) {
  const existing = skill;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState(existing?.content ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = () => {
    if (!saving) onClose();
  };

  const submit = async () => {
    if (saving) return;
    setError(null);
    if (existing) {
      if (!content.trim()) {
        setError(zh.scenarioSkillContentRequired);
        return;
      }
      setSaving(true);
      try {
        const updated = await api.updateScenarioSkill(scenarioId, existing.name, { content });
        onSaved(updated);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setSaving(false);
      }
      return;
    }
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName || !trimmedDescription) {
      setError(zh.scenarioSkillNameRequired);
      return;
    }
    setSaving(true);
    try {
      const updated = await api.createScenarioSkill(scenarioId, {
        name: trimmedName,
        description: trimmedDescription,
        ...(content.trim() ? { content } : {}),
      });
      onSaved(updated);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      overlayTestId="scenario-skill-form-overlay"
      testId="scenario-skill-form"
      title={existing ? zh.scenarioSkillEditTitle : zh.scenarioSkillNewTitle}
      subtitle={`$AGENT_HOME/scenarios/${scenarioId}/skills/`}
      widthClass="max-w-xl"
      nested
      onClose={close}
      closeTestId="scenario-skill-close"
    >
      {existing ? (
        <>
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-muted">{zh.scenarioSkillNameLabel}</span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-semibold text-foreground">{existing.name}</span>
              <Chip color={existing.enabled ? "accent" : "warning"} variant="soft" size="sm">
                {existing.enabled ? zh.skillEnabled : zh.skillDisabled}
              </Chip>
            </div>
            <div className="break-all font-mono text-[10px] text-muted">{existing.filePath}</div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-skill-content" className="text-xs text-muted">
              {zh.scenarioSkillContentEditLabel}
            </Label>
            <div className="text-[11px] text-muted">{zh.scenarioSkillEditHint}</div>
            <TextArea
              id="scenario-skill-content"
              data-testid="scenario-skill-content"
              fullWidth
              variant="secondary"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={14}
              className="resize-y font-mono text-xs"
            />
          </div>
        </>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-skill-name" className="text-xs text-muted">
                {zh.scenarioSkillNameLabel}
              </Label>
              <Input
                id="scenario-skill-name"
                data-testid="scenario-skill-name"
                fullWidth
                value={name}
                placeholder={zh.scenarioSkillNamePlaceholder}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-skill-description" className="text-xs text-muted">
                {zh.scenarioSkillDescriptionLabel}
              </Label>
              <Input
                id="scenario-skill-description"
                data-testid="scenario-skill-description"
                fullWidth
                value={description}
                placeholder={zh.scenarioSkillDescriptionPlaceholder}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-skill-content" className="text-xs text-muted">
              {zh.scenarioSkillContentLabel}
            </Label>
            <TextArea
              id="scenario-skill-content"
              data-testid="scenario-skill-content"
              fullWidth
              variant="secondary"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={10}
              className="resize-y font-mono text-xs"
              placeholder={zh.scenarioSkillContentPlaceholder}
            />
          </div>
          <div className="break-all font-mono text-[11px] text-muted">
            {`$AGENT_HOME/scenarios/${scenarioId}/skills/<name>/SKILL.md`}
          </div>
        </>
      )}
      {error && (
        <AlertBox status="danger" testId="scenario-skill-form-error">
          {error}
        </AlertBox>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-skill-save"
          isDisabled={saving}
          onPress={() => void submit()}
        >
          {saving ? zh.scenarioSkillSaving : zh.scenarioSkillSave}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-skill-cancel"
          isDisabled={saving}
          onPress={onClose}
        >
          {zh.scenarioSkillCancel}
        </Button>
      </div>
    </ModalShell>
  );
}

function ScenarioPromptFormModal({
  scenarioId,
  prompt,
  onClose,
  onSaved,
}: {
  scenarioId: string;
  prompt: ScenarioPromptSnippet | null;
  onClose: () => void;
  onSaved: (resources: ScenarioResources) => void;
}) {
  const existing = prompt;
  const [name, setName] = useState("");
  const [content, setContent] = useState(existing?.content ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = () => {
    if (!saving) onClose();
  };

  const submit = async () => {
    if (saving) return;
    setError(null);
    if (!content.trim()) {
      setError(zh.scenarioPromptContentRequired);
      return;
    }
    if (existing) {
      setSaving(true);
      try {
        const updated = await api.updateScenarioPrompt(scenarioId, existing.name, { content });
        onSaved(updated);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setSaving(false);
      }
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(zh.scenarioPromptNameRequired);
      return;
    }
    setSaving(true);
    try {
      const updated = await api.createScenarioPrompt(scenarioId, { name: trimmedName, content });
      onSaved(updated);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      overlayTestId="scenario-prompt-form-overlay"
      testId="scenario-prompt-form"
      title={existing ? zh.scenarioPromptEditTitle : zh.scenarioPromptNewTitle}
      subtitle={`$AGENT_HOME/scenarios/${scenarioId}/prompts/`}
      widthClass="max-w-xl"
      nested
      onClose={close}
      closeTestId="scenario-prompt-close"
    >
      {existing ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted">{zh.scenarioPromptNameLabel}</span>
          <span className="font-mono text-sm font-semibold text-foreground">{`${existing.name}.md`}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="scenario-prompt-name" className="text-xs text-muted">
            {zh.scenarioPromptNameLabel}
          </Label>
          <Input
            id="scenario-prompt-name"
            data-testid="scenario-prompt-name"
            fullWidth
            value={name}
            placeholder={zh.scenarioPromptNamePlaceholder}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="scenario-prompt-content" className="text-xs text-muted">
          {zh.scenarioPromptContentLabel}
        </Label>
        <TextArea
          id="scenario-prompt-content"
          data-testid="scenario-prompt-content"
          fullWidth
          variant="secondary"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={10}
          className="resize-y font-mono text-xs"
          placeholder={zh.scenarioPromptContentPlaceholder}
        />
      </div>
      {error && (
        <AlertBox status="danger" testId="scenario-prompt-form-error">
          {error}
        </AlertBox>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-prompt-save"
          isDisabled={saving}
          onPress={() => void submit()}
        >
          {saving ? zh.scenarioPromptSaving : zh.scenarioPromptSave}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-prompt-cancel"
          isDisabled={saving}
          onPress={onClose}
        >
          {zh.scenarioPromptCancel}
        </Button>
      </div>
    </ModalShell>
  );
}

// ---- Scenario view modal (with skill/prompt management) ---------------------

function ScenarioViewModal({
  scenario,
  resources,
  loading,
  error,
  onClose,
  onEditScenario,
  onChanged,
}: {
  scenario: Scenario;
  resources: ScenarioResources | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onEditScenario: (scenario: Scenario) => void;
  onChanged: (resources: ScenarioResources) => void;
}) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedSkills, setExpandedSkills] = useState<Set<string>>(new Set());
  const [expandedPrompts, setExpandedPrompts] = useState<Set<string>>(new Set());
  const [skillEditor, setSkillEditor] = useState<{ mode: "create" } | { mode: "edit"; skill: SkillDetail } | null>(null);
  const [promptEditor, setPromptEditor] = useState<
    { mode: "create" } | { mode: "edit"; prompt: ScenarioPromptSnippet } | null
  >(null);

  const toggleExpanded = (setter: (updater: (prev: Set<string>) => Set<string>) => void, name: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const current = resources?.scenario ?? scenario;
  const whitelist =
    current.skills === null
      ? zh.scenarioViewWhitelistAll
      : current.skills.length > 0
        ? current.skills.join("、")
        : zh.scenarioViewWhitelistNone;

  const removeSkill = async (skill: SkillDetail) => {
    if (busyKey) return;
    if (!window.confirm(zh.scenarioSkillDeleteConfirm)) return;
    setBusyKey(`skill:${skill.name}`);
    setActionError(null);
    try {
      onChanged(await api.deleteScenarioSkill(current.id, skill.name));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  const removePrompt = async (prompt: ScenarioPromptSnippet) => {
    if (busyKey) return;
    if (!window.confirm(zh.scenarioPromptDeleteConfirm)) return;
    setBusyKey(`prompt:${prompt.name}`);
    setActionError(null);
    try {
      onChanged(await api.deleteScenarioPrompt(current.id, prompt.name));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaved = (updated: ScenarioResources) => {
    onChanged(updated);
  };

  return (
    <ModalShell
      overlayTestId="scenario-view-overlay"
      testId="scenario-view-modal"
      title={current.name}
      subtitle={`$AGENT_HOME/scenarios/${current.id}/`}
      widthClass="max-w-3xl"
      onClose={onClose}
      closeTestId="scenario-view-close"
      headerActions={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-view-edit-scenario"
          onPress={() => onEditScenario(current)}
          className="gap-1"
        >
          <Pencil size={13} />
          {zh.scenariosEdit}
        </Button>
      }
    >
      {loading && <LoadingState label={zh.scenarioViewLoading} className="py-10" />}
      {error && (
        <AlertBox status="danger" testId="scenario-view-error">
          {error}
        </AlertBox>
      )}
      {actionError && (
        <AlertBox status="danger" testId="scenario-view-action-error">
          {actionError}
        </AlertBox>
      )}
      {!loading && !error && resources && (
        <>
          <section data-testid="scenario-view-rules" className="flex flex-col">
            <h3 className="text-xs font-semibold text-foreground">{zh.scenarioViewRules}</h3>
            {current.systemPrompt ? (
              <ScenarioResourcePre testId="scenario-view-rules-content">{current.systemPrompt}</ScenarioResourcePre>
            ) : (
              <div className="mt-2 rounded-xl bg-surface-secondary px-3 py-2 text-xs text-muted">
                {zh.scenarioViewRulesEmpty}
              </div>
            )}
          </section>

          <section data-testid="scenario-view-skills" className="flex flex-col gap-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-xs font-semibold text-foreground">
                  {`${zh.scenarioViewSkills}（${resources.skills.length}）`}
                </h3>
                <div className="mt-0.5 text-[11px] text-muted">{`${zh.scenarioViewWhitelist}：${whitelist}`}</div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="scenario-skill-add"
                onPress={() => {
                  setActionError(null);
                  setSkillEditor({ mode: "create" });
                }}
                className="gap-1"
              >
                <Plus size={13} />
                {zh.scenarioViewSkillsAdd}
              </Button>
            </div>
            <div className="break-all font-mono text-[10px] text-muted">{`$AGENT_HOME/scenarios/${current.id}/skills/`}</div>
            {resources.skills.length === 0 ? (
              <div
                data-testid="scenario-view-skills-empty"
                className="rounded-xl border border-dashed border-separator bg-surface-secondary px-3 py-4 text-center text-xs text-muted"
              >
                {zh.scenarioViewSkillsEmpty}
              </div>
            ) : (
              resources.skills.map((skill) => {
                const deleting = busyKey === `skill:${skill.name}`;
                const expanded = expandedSkills.has(skill.name);
                return (
                  <div
                    key={skill.name}
                    data-testid="scenario-view-skill"
                    data-skill={skill.name}
                    className="rounded-xl border border-separator bg-surface-secondary p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span data-testid="scenario-view-skill-name" className="font-mono text-xs font-semibold text-foreground">
                            {skill.name}
                          </span>
                          <Chip color={skill.enabled ? "accent" : "warning"} variant="soft" size="sm">
                            {skill.enabled ? zh.skillEnabled : zh.skillDisabled}
                          </Chip>
                        </div>
                        {skill.description && <div className="mt-1 text-xs text-foreground">{skill.description}</div>}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`scenario-skill-toggle-${skill.name}`}
                          onPress={() => toggleExpanded(setExpandedSkills, skill.name)}
                          className="gap-1"
                        >
                          {expanded ? <EyeOff size={12} /> : <Eye size={12} />}
                          {expanded ? zh.skillHide : zh.skillView}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`scenario-skill-edit-${skill.name}`}
                          isDisabled={Boolean(busyKey)}
                          onPress={() => {
                            setActionError(null);
                            setSkillEditor({ mode: "edit", skill });
                          }}
                          className="gap-1"
                        >
                          <Pencil size={12} />
                          {zh.scenariosEdit}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`scenario-skill-delete-${skill.name}`}
                          isDisabled={Boolean(busyKey)}
                          onPress={() => void removeSkill(skill)}
                          className="gap-1 text-danger hover:bg-danger-soft"
                        >
                          <Trash2 size={12} />
                          {deleting ? zh.scenarioDeleting : zh.scenariosDelete}
                        </Button>
                      </div>
                    </div>
                    <div className="mt-1 break-all font-mono text-[10px] text-muted">{skill.filePath}</div>
                    {expanded && (
                      <ScenarioResourcePre testId="scenario-view-skill-content">{skill.content}</ScenarioResourcePre>
                    )}
                  </div>
                );
              })
            )}
          </section>

          <section data-testid="scenario-view-prompts" className="flex flex-col gap-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                {`${zh.scenarioViewPrompts}（${resources.prompts.length}）`}
              </h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="scenario-prompt-add"
                onPress={() => {
                  setActionError(null);
                  setPromptEditor({ mode: "create" });
                }}
                className="gap-1"
              >
                <Plus size={13} />
                {zh.scenarioViewPromptsAdd}
              </Button>
            </div>
            <div className="break-all font-mono text-[10px] text-muted">{`$AGENT_HOME/scenarios/${current.id}/prompts/`}</div>
            {resources.prompts.length === 0 ? (
              <div
                data-testid="scenario-view-prompts-empty"
                className="rounded-xl border border-dashed border-separator bg-surface-secondary px-3 py-4 text-center text-xs text-muted"
              >
                {zh.scenarioViewPromptsEmpty}
              </div>
            ) : (
              resources.prompts.map((prompt) => {
                const deleting = busyKey === `prompt:${prompt.name}`;
                const expanded = expandedPrompts.has(prompt.name);
                return (
                  <div
                    key={prompt.name}
                    data-testid="scenario-view-prompt"
                    data-prompt={prompt.name}
                    className="rounded-xl border border-separator bg-surface-secondary p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div data-testid="scenario-view-prompt-name" className="font-mono text-xs font-semibold text-foreground">
                        {`${prompt.name}.md`}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`scenario-prompt-toggle-${prompt.name}`}
                          onPress={() => toggleExpanded(setExpandedPrompts, prompt.name)}
                          className="gap-1"
                        >
                          {expanded ? <EyeOff size={12} /> : <Eye size={12} />}
                          {expanded ? zh.skillHide : zh.skillView}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`scenario-prompt-edit-${prompt.name}`}
                          isDisabled={Boolean(busyKey)}
                          onPress={() => {
                            setActionError(null);
                            setPromptEditor({ mode: "edit", prompt });
                          }}
                          className="gap-1"
                        >
                          <Pencil size={12} />
                          {zh.scenariosEdit}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`scenario-prompt-delete-${prompt.name}`}
                          isDisabled={Boolean(busyKey)}
                          onPress={() => void removePrompt(prompt)}
                          className="gap-1 text-danger hover:bg-danger-soft"
                        >
                          <Trash2 size={12} />
                          {deleting ? zh.scenarioDeleting : zh.scenariosDelete}
                        </Button>
                      </div>
                    </div>
                    {expanded && (
                      <ScenarioResourcePre testId="scenario-view-prompt-content">{prompt.content}</ScenarioResourcePre>
                    )}
                  </div>
                );
              })
            )}
          </section>
        </>
      )}
      {skillEditor && (
        <ScenarioSkillFormModal
          scenarioId={current.id}
          skill={skillEditor.mode === "edit" ? skillEditor.skill : null}
          onClose={() => setSkillEditor(null)}
          onSaved={(updated) => {
            setSkillEditor(null);
            handleSaved(updated);
          }}
        />
      )}
      {promptEditor && (
        <ScenarioPromptFormModal
          scenarioId={current.id}
          prompt={promptEditor.mode === "edit" ? promptEditor.prompt : null}
          onClose={() => setPromptEditor(null)}
          onSaved={(updated) => {
            setPromptEditor(null);
            handleSaved(updated);
          }}
        />
      )}
    </ModalShell>
  );
}

// ---- Page ------------------------------------------------------------------

export function ScenariosPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [config, setConfig] = useState<RuntimeConfig | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [viewScenario, setViewScenario] = useState<Scenario | null>(null);
  const [viewResources, setViewResources] = useState<ScenarioResources | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);
  const viewRequestRef = useRef(0);
  const viewScenarioIdRef = useRef<string | null>(null);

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
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    // Unmount invalidates any pending view request.
    viewRequestRef.current += 1;
    viewScenarioIdRef.current = null;
  }, []);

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
    const names = new Set<string>();
    for (const s of skills) {
      // Scenario-private skills are only offered while editing their own scenario.
      if (s.source === "scenario" && s.scenarioId !== editingId) continue;
      names.add(s.name);
    }
    // Keep names already selected on this scenario so they stay visible (and removable).
    for (const name of form?.skills ?? []) names.add(name);
    return [...names].sort();
  }, [skills, editingId, form?.skills]);

  const unavailableSkillNames = useMemo(() => {
    const available = new Set<string>();
    for (const s of skills) {
      if (s.source === "scenario" && s.scenarioId !== editingId) continue;
      available.add(s.name);
    }
    return (form?.skills ?? []).filter((name) => !available.has(name));
  }, [skills, editingId, form?.skills]);

  const startNew = () => {
    setEditingId(null);
    setFormError(null);
    setForm({ ...EMPTY_FORM, mcpServers: [], skills: [] });
  };

  const startEdit = (s: Scenario) => {
    // Entering edit invalidates any in-flight view request.
    viewRequestRef.current += 1;
    setEditingId(s.id);
    setFormError(null);
    setForm(toForm(s));
  };

  const closeForm = () => {
    setForm(null);
    setEditingId(null);
    setFormError(null);
  };

  const openView = async (s: Scenario) => {
    const requestId = ++viewRequestRef.current;
    viewScenarioIdRef.current = s.id;
    setViewScenario(s);
    setViewResources(null);
    setViewError(null);
    setViewLoading(true);
    try {
      const resources = await api.getScenarioResources(s.id);
      if (viewRequestRef.current !== requestId || viewScenarioIdRef.current !== s.id)
        return;
      setViewResources(resources);
      setViewScenario(resources.scenario);
    } catch (err) {
      // Late failures from a closed/switched view must not overwrite the current view's state.
      if (viewRequestRef.current !== requestId || viewScenarioIdRef.current !== s.id)
        return;
      setViewError(errorText(err));
    } finally {
      if (viewRequestRef.current === requestId && viewScenarioIdRef.current === s.id)
        setViewLoading(false);
    }
  };

  const closeView = () => {
    viewRequestRef.current += 1;
    viewScenarioIdRef.current = null;
    setViewScenario(null);
    setViewResources(null);
    setViewError(null);
    setViewLoading(false);
  };

  const handleResourcesChanged = (updated: ScenarioResources) => {
    if (viewScenarioIdRef.current !== updated.scenario.id)
      return;
    setViewResources(updated);
    setViewScenario(updated.scenario);
    setScenarios((prev) => prev.map((s) => (s.id === updated.scenario.id ? updated.scenario : s)));
    void load();
  };

  const update = (patch: Partial<FormState>) => setForm((prev) => (prev ? { ...prev, ...patch } : prev));

  const save = async () => {
    if (!form || saving) return;
    const id = form.id.trim();
    const name = form.name.trim();
    if (!id || !name) {
      setFormError(zh.scenarioIdRequired);
      return;
    }
    const allow = splitLines(form.allowText);
    const deny = splitLines(form.denyText);
    const input: ScenarioInput = {
      id,
      name,
      description: form.description.trim(),
      discoveryEnabled: form.discoveryEnabled,
      model: form.model ? form.model : null,
      mcpServers: form.mcpAll ? null : form.mcpServers,
      skills: form.skillsAll ? null : form.skills,
      permissions: allow.length > 0 || deny.length > 0 ? { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } : null,
      systemPrompt: form.systemPrompt,
    };
    setSaving(true);
    setFormError(null);
    try {
      if (editingId) await api.updateScenario(editingId, input);
      else await api.createScenario(input);
      setForm(null);
      setEditingId(null);
      await load();
    } catch (err) {
      setFormError(errorText(err));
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
      if (editingId === s.id) closeForm();
      await load();
    } catch (err) {
      setError(errorText(err));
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
                data-testid="scenario-view"
                onPress={() => void openView(s)}
                className="gap-1"
              >
                <Eye size={13} />
                {zh.scenariosView}
              </Button>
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

      {form && (
        <ScenarioFormModal
          form={form}
          editingId={editingId}
          saving={saving}
          error={formError}
          modelOptions={modelOptions}
          serverNames={serverNames}
          skillNames={skillNames}
          unavailableSkillNames={unavailableSkillNames}
          onChange={update}
          onSave={() => void save()}
          onCancel={closeForm}
        />
      )}

      {viewScenario && (
        <ScenarioViewModal
          scenario={viewScenario}
          resources={viewResources}
          loading={viewLoading}
          error={viewError}
          onClose={closeView}
          onEditScenario={(s) => {
            closeView();
            startEdit(s);
          }}
          onChanged={handleResourcesChanged}
        />
      )}
    </SettingsLayout>
  );
}
