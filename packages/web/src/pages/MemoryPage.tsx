import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { MemoryRecord, Scenario } from "@reprise-lab/protocol";
import { api } from "../api";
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

function sourceClass(source: MemoryRecord["source"]): string {
  if (source === "tool") return "bg-[var(--warning-soft)] text-[var(--warning)]";
  if (source === "reflection") return "bg-[var(--panel-2)] text-[var(--muted)]";
  return "bg-[var(--accent-soft)] text-[var(--accent)]";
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

  const renderForm = (submitLabel: string) => (
    <form
      data-testid="memory-form"
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
    >
      <input
        data-testid="memory-title-input"
        type="text"
        value={form.title}
        onChange={(e) => setForm({ ...form, title: e.target.value })}
        placeholder={zh.memoryTitlePlaceholder}
        className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
      />
      <textarea
        data-testid="memory-content-input"
        value={form.content}
        onChange={(e) => setForm({ ...form, content: e.target.value })}
        placeholder={zh.memoryContentPlaceholder}
        rows={4}
        className="resize-y rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
      />
      <input
        data-testid="memory-tags-input"
        type="text"
        value={form.tags}
        onChange={(e) => setForm({ ...form, tags: e.target.value })}
        placeholder={zh.memoryTagsPlaceholder}
        className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
      />
      <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
        <span>{zh.memoryScopeLabel}</span>
        <select
          data-testid="memory-scenario-select"
          value={form.scenarioId}
          onChange={(e) => setForm({ ...form, scenarioId: e.target.value })}
          className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
        >
          <option value="">{zh.memoryScopeGlobalOption}</option>
          {scenarios.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}（{s.id}）
            </option>
          ))}
          {form.scenarioId && !scenarios.some((s) => s.id === form.scenarioId) && (
            <option value={form.scenarioId}>
              {form.scenarioId}（{zh.memoryScopeUnknown}）
            </option>
          )}
        </select>
      </label>
      {formError && (
        <div data-testid="memory-form-error" className="text-xs text-[var(--danger)]">
          {formError}
        </div>
      )}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          data-testid="memory-save"
          disabled={saving}
          className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
        >
          {saving ? zh.memorySaving : submitLabel}
        </button>
        <button
          type="button"
          data-testid="memory-cancel"
          disabled={saving}
          onClick={cancelForm}
          className="rounded-lg border border-[var(--border)] px-3 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] disabled:opacity-40"
        >
          {zh.memoryCancel}
        </button>
      </div>
    </form>
  );

  return (
    <div data-testid="memory-page" className="flex h-full min-h-0 flex-col">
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
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{zh.memoryTitle}</div>
        <button
          type="button"
          data-testid="memory-refresh"
          onClick={() => void load(query, scenarioFilter)}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.memoryRefresh}
        </button>
        <button
          type="button"
          data-testid="memory-new"
          disabled={creating}
          onClick={openCreate}
          className="rounded-lg bg-[var(--accent)] px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
        >
          ＋ {zh.memoryNew}
        </button>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-2xl flex-col gap-4">
          <p className="text-xs text-[var(--muted)]">{zh.memoryHint}</p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              data-testid="memory-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={zh.memorySearchPlaceholder}
              className="min-w-0 flex-1 basis-56 rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
            />
            <select
              data-testid="memory-scenario-filter"
              aria-label={zh.memoryScopeFilterLabel}
              value={scenarioFilter}
              onChange={(e) => setScenarioFilter(e.target.value)}
              className="rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
            >
              <option value={ALL_SCENARIOS}>{zh.memoryScenarioAll}</option>
              <option value={GLOBAL_SCENARIO}>{zh.memoryScopeGlobal}</option>
              {scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}（{s.id}）
                </option>
              ))}
              {filterHasUnknownScenario && (
                <option value={scenarioFilter}>
                  {scenarioFilter}（{zh.memoryScopeUnknown}）
                </option>
              )}
            </select>
          </div>
          {error && (
            <div
              data-testid="memory-error"
              className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]"
            >
              {error}
            </div>
          )}
          {creating && renderForm(zh.memorySave)}
          {!memories && !error && <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.memoryLoading}</div>}
          {memories && memories.length === 0 && !creating && (
            <div
              data-testid="memory-empty"
              className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm text-[var(--muted)]"
            >
              {query.trim() ? zh.memoryNoResults : zh.memoryEmpty}
            </div>
          )}
          {memories?.map((record) => (
            <section
              key={record.id}
              data-testid="memory-item"
              data-memory-id={record.id}
              data-source={record.source}
              className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
            >
              {editingId === record.id ? (
                renderForm(zh.memorySave)
              ) : (
                <>
                  <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span data-testid="memory-item-title" className="break-words text-sm font-medium">
                          {record.title}
                        </span>
                        <span
                          data-testid="memory-source"
                          className={`rounded-full px-2 py-0.5 text-[11px] ${sourceClass(record.source)}`}
                        >
                          {sourceLabel(record.source)}
                        </span>
                        <span
                          data-testid="memory-scope"
                          data-scenario-id={record.scenarioId ?? ""}
                          className={`rounded-full px-2 py-0.5 text-[11px] ${
                            record.scenarioId
                              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "bg-[var(--panel-2)] text-[var(--muted)]"
                          }`}
                        >
                          {record.scenarioId ? `${zh.memoryScopeScenario}：${scenarioLabel(record.scenarioId)}` : zh.memoryScopeGlobal}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        data-testid="memory-edit"
                        onClick={() => openEdit(record)}
                        className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
                      >
                        {zh.memoryEdit}
                      </button>
                      <button
                        type="button"
                        data-testid="memory-delete"
                        disabled={busyId === record.id}
                        onClick={() => void remove(record)}
                        className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--danger)] disabled:opacity-40"
                      >
                        {zh.memoryDelete}
                      </button>
                    </div>
                  </div>
                  <div className="mt-2 whitespace-pre-wrap break-words text-sm text-[var(--text)]">{record.content}</div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-[var(--muted)]">
                    {record.tags.map((tag) => (
                      <span key={tag} className="rounded-full bg-[var(--panel-2)] px-2 py-0.5">
                        #{tag}
                      </span>
                    ))}
                    <span>{`${zh.memoryUpdatedAt} ${formatTime(record.updatedAt)}`}</span>
                  </div>
                </>
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
