import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { MemoryRecord, Scenario } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, LoadingState, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";

interface MemoryFormState {
  title: string;
  content: string;
  tags: string;
  /** Empty string = global (workspace-wide); otherwise a scenario id. */
  scenarioId: string;
}

const EMPTY_FORM: MemoryFormState = { title: "", content: "", tags: "", scenarioId: "" };

// Scenario ids must start with an alphanumeric character, so these sentinels never collide.
const ALL_SCENARIOS = "__all__";
const GLOBAL_SCENARIO = "__global__";

function splitTags(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function sourceLabel(source: MemoryRecord["source"]): string {
  return source === "tool" ? zh.memorySourceTool : source === "reflection" ? zh.memorySourceReflection : zh.memorySourceUser;
}

function sourceColor(source: MemoryRecord["source"]): "warning" | "default" | "accent" {
  if (source === "tool") return "warning";
  if (source === "reflection") return "default";
  return "accent";
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

export function MemoryPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [memories, setMemories] = useState<MemoryRecord[] | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [query, setQuery] = useState("");
  const [scenarioFilter, setScenarioFilter] = useState<string>(ALL_SCENARIOS);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<MemoryFormState>(EMPTY_FORM);

  const load = useCallback(async (q: string, filter: string) => {
    try {
      const list = await api.listMemories({
        ...(q.trim() ? { q: q.trim() } : {}),
        ...(filter === ALL_SCENARIOS ? {} : filter === GLOBAL_SCENARIO ? { scenarioId: null } : { scenarioId: filter }),
      });
      setMemories(list);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api
      .listScenarios()
      .then((list) => {
        if (!cancelled) setScenarios(list);
      })
      .catch(() => {
        if (!cancelled) setScenarios([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(query, scenarioFilter), 180);
    return () => window.clearTimeout(timer);
  }, [load, query, scenarioFilter]);

  const openCreate = () => {
    setEditingId(null);
    const preselected = scenarioFilter !== ALL_SCENARIOS && scenarioFilter !== GLOBAL_SCENARIO ? scenarioFilter : "";
    setForm({ ...EMPTY_FORM, scenarioId: preselected });
    setFormError(null);
    setCreating(true);
  };

  const openEdit = (record: MemoryRecord) => {
    setCreating(false);
    setFormError(null);
    setEditingId(record.id);
    setForm({ title: record.title, content: record.content, tags: record.tags.join(", "), scenarioId: record.scenarioId ?? "" });
  };

  const cancelForm = () => {
    setCreating(false);
    setEditingId(null);
    setFormError(null);
    setForm(EMPTY_FORM);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const content = form.content.trim();
    if (!content) {
      setFormError(zh.memoryContentRequired);
      return;
    }
    setSaving(true);
    setFormError(null);
    const title = form.title.trim();
    const tags = splitTags(form.tags);
    const scenarioId = form.scenarioId ? form.scenarioId : null;
    try {
      if (editingId) {
        const updated = await api.updateMemory(editingId, {
          ...(title ? { title } : {}),
          content,
          tags,
          scenarioId,
        });
        setMemories((prev) => (prev ? prev.map((m) => (m.id === updated.id ? updated : m)) : prev));
        setEditingId(null);
        setForm(EMPTY_FORM);
        await load(query, scenarioFilter);
      } else {
        const created = await api.createMemory({
          ...(title ? { title } : {}),
          content,
          tags,
          scenarioId,
        });
        setCreating(false);
        setForm(EMPTY_FORM);
        await load(query, scenarioFilter);
        const filterMatches =
          scenarioFilter === ALL_SCENARIOS ||
          (scenarioFilter === GLOBAL_SCENARIO ? !created.scenarioId : created.scenarioId === scenarioFilter);
        setMemories((prev) => {
          if (!prev || prev.some((m) => m.id === created.id)) return prev;
          return query.trim() || !filterMatches ? prev : [created, ...prev];
        });
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (record: MemoryRecord) => {
    if (busyId) return;
    if (!window.confirm(zh.memoryDeleteConfirm)) return;
    setBusyId(record.id);
    setError(null);
    try {
      await api.deleteMemory(record.id);
      setMemories((prev) => (prev ? prev.filter((m) => m.id !== record.id) : prev));
      if (editingId === record.id) {
        setEditingId(null);
        setForm(EMPTY_FORM);
      }
      await load(query, scenarioFilter);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const scenarioLabel = (scenarioId: string | null | undefined): string => {
    if (!scenarioId) return zh.memoryScopeGlobal;
    const found = scenarios.find((s) => s.id === scenarioId);
    return found ? `${found.name}（${found.id}）` : `${scenarioId}（${zh.memoryScopeUnknown}）`;
  };
  const filterHasUnknownScenario =
    scenarioFilter !== ALL_SCENARIOS &&
    scenarioFilter !== GLOBAL_SCENARIO &&
    !scenarios.some((s) => s.id === scenarioFilter);

  const scopeOptions = [
    { value: "", label: zh.memoryScopeGlobalOption },
    ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
    ...(form.scenarioId && !scenarios.some((s) => s.id === form.scenarioId)
      ? [{ value: form.scenarioId, label: `${form.scenarioId}（${zh.memoryScopeUnknown}）` }]
      : []),
  ];

  const filterOptions = [
    { value: ALL_SCENARIOS, label: zh.memoryScenarioAll },
    { value: GLOBAL_SCENARIO, label: zh.memoryScopeGlobal },
    ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
    ...(filterHasUnknownScenario ? [{ value: scenarioFilter, label: `${scenarioFilter}（${zh.memoryScopeUnknown}）` }] : []),
  ];

  const renderForm = (submitLabel: string) => (
    <form data-testid="memory-form" onSubmit={(e) => void submit(e)} className="w-full">
      <Card className="gap-3 p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="memory-title-input" className="text-xs text-muted">
              {zh.memoryTitlePlaceholder}
            </Label>
            <Input
              id="memory-title-input"
              data-testid="memory-title-input"
              fullWidth
              variant="secondary"
              type="text"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder={zh.memoryTitlePlaceholder}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="memory-tags-input" className="text-xs text-muted">
              {zh.memoryTagsPlaceholder}
            </Label>
            <Input
              id="memory-tags-input"
              data-testid="memory-tags-input"
              fullWidth
              variant="secondary"
              type="text"
              value={form.tags}
              onChange={(e) => setForm({ ...form, tags: e.target.value })}
              placeholder={zh.memoryTagsPlaceholder}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="memory-content-input" className="text-xs text-muted">
            {zh.memoryContentPlaceholder}
          </Label>
          <TextArea
            id="memory-content-input"
            data-testid="memory-content-input"
            fullWidth
            variant="secondary"
            value={form.content}
            onChange={(e) => setForm({ ...form, content: e.target.value })}
            placeholder={zh.memoryContentPlaceholder}
            rows={4}
            className="resize-y"
          />
        </div>
        <div className="flex flex-col gap-1.5 sm:max-w-xs">
          <Label className="text-xs text-muted">{zh.memoryScopeLabel}</Label>
          <SelectField
            testId="memory-scenario-select"
            ariaLabel={zh.memoryScopeLabel}
            value={form.scenarioId}
            onChange={(value) => setForm({ ...form, scenarioId: value })}
            options={scopeOptions}
          />
        </div>
        {formError && (
          <AlertBox status="danger" testId="memory-form-error">
            {formError}
          </AlertBox>
        )}
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" variant="primary" data-testid="memory-save" isDisabled={saving}>
            {saving ? zh.memorySaving : submitLabel}
          </Button>
          <Button type="button" size="sm" variant="ghost" data-testid="memory-cancel" isDisabled={saving} onPress={cancelForm}>
            {zh.memoryCancel}
          </Button>
        </div>
      </Card>
    </form>
  );

  return (
    <SettingsLayout
      testId="memory-page"
      title={zh.memoryTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="memory-refresh"
            onPress={() => void load(query, scenarioFilter)}
            className="gap-1.5"
          >
            <RefreshCw size={14} />
            {zh.memoryRefresh}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="memory-new"
            isDisabled={creating}
            onPress={openCreate}
            className="gap-1.5"
          >
            <Plus size={14} />
            {zh.memoryNew}
          </Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-muted">{zh.memoryHint}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          data-testid="memory-search"
          type="search"
          variant="secondary"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={zh.memorySearchPlaceholder}
          aria-label={zh.memorySearchPlaceholder}
          className="min-w-0 flex-1 basis-56"
        />
        <SelectField
          testId="memory-scenario-filter"
          ariaLabel={zh.memoryScopeFilterLabel}
          value={scenarioFilter}
          onChange={setScenarioFilter}
          options={filterOptions}
          className="w-48"
        />
      </div>
      {error && (
        <AlertBox status="danger" testId="memory-error">
          {error}
        </AlertBox>
      )}
      {creating && renderForm(zh.memorySave)}
      {!memories && !error && <LoadingState label={zh.memoryLoading} className="py-10" />}
      {memories && memories.length === 0 && !creating && (
        <div
          data-testid="memory-empty"
          className="rounded-2xl border border-dashed border-border bg-surface px-4 py-10 text-center text-sm text-muted"
        >
          {query.trim() ? zh.memoryNoResults : zh.memoryEmpty}
        </div>
      )}
      {memories?.map((record) => (
        <Card
          key={record.id}
          data-testid="memory-item"
          data-memory-id={record.id}
          data-source={record.source}
          className="gap-3 p-4"
        >
          {editingId === record.id ? (
            renderForm(zh.memorySave)
          ) : (
            <>
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span data-testid="memory-item-title" className="break-words text-sm font-semibold text-foreground">
                      {record.title}
                    </span>
                    <span data-testid="memory-source">
                      <Chip color={sourceColor(record.source)} variant="soft" size="sm">
                        {sourceLabel(record.source)}
                      </Chip>
                    </span>
                    <span data-testid="memory-scope" data-scenario-id={record.scenarioId ?? ""}>
                      <Chip color={record.scenarioId ? "accent" : "default"} variant="soft" size="sm">
                        {record.scenarioId ? `${zh.memoryScopeScenario}：${scenarioLabel(record.scenarioId)}` : zh.memoryScopeGlobal}
                      </Chip>
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="memory-edit"
                    onPress={() => openEdit(record)}
                    className="gap-1 text-xs"
                  >
                    <Pencil size={13} />
                    {zh.memoryEdit}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="memory-delete"
                    isDisabled={busyId === record.id}
                    onPress={() => void remove(record)}
                    className="gap-1 text-xs text-danger hover:bg-danger-soft"
                  >
                    <Trash2 size={13} />
                    {zh.memoryDelete}
                  </Button>
                </div>
              </div>
              <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">{record.content}</div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                {record.tags.map((tag) => (
                  <Chip key={tag} color="default" variant="soft" size="sm">
                    #{tag}
                  </Chip>
                ))}
                <span className="ml-1">{`${zh.memoryUpdatedAt} ${formatTime(record.updatedAt)}`}</span>
              </div>
            </>
          )}
        </Card>
      ))}
    </SettingsLayout>
  );
}
