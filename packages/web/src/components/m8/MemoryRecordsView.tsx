import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, Input } from "@heroui/react";
import type {
  MemoryAdminDetail,
  MemoryAdminSummary,
  MemoryEffectiveState,
  MemoryKind,
  MemoryListQuery,
  Scenario,
} from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { AlertBox, LoadingState, SelectField } from "../ui";
import { MemoryCreateForm } from "./MemoryCreateForm";
import { MemoryDetailPanel } from "./MemoryDetailPanel";
import { MemoryEffectivePreview } from "./MemoryEffectivePreview";
import { EmptyState, M8ErrorAlert, StatusChip } from "./M8Ui";
import { useUrlParams } from "./params";
import {
  formatTimestamp,
  memoryEffectiveStateLabel,
  memoryKindLabel,
  memoryScopeLabel,
} from "./helpers";

const PAGE_SIZE = 20;
const SCOPES = ["all", "workspace", "scenario"] as const;
type ScopeParam = (typeof SCOPES)[number];

const STATE_VALUES: MemoryEffectiveState[] = ["active", "paused", "disputed", "expired", "superseded", "invalid"];
const KIND_VALUES: MemoryKind[] = ["general", "profile", "preference", "fact"];

function stateTone(state: MemoryEffectiveState): "success" | "warning" | "danger" | "default" {
  if (state === "active") return "success";
  if (state === "paused" || state === "disputed") return "warning";
  if (state === "expired") return "danger";
  return "default";
}

export function MemoryRecordsView({ scenarios }: { scenarios: Scenario[] }) {
  const { searchParams, setParams } = useUrlParams();
  const rawScope = searchParams.get("scope");
  const urlScope: ScopeParam | null = rawScope && (SCOPES as readonly string[]).includes(rawScope) ? (rawScope as ScopeParam) : null;
  const urlScenarioId = searchParams.get("scenarioId");
  const urlState = searchParams.get("state");
  const urlKind = searchParams.get("kind");
  const urlTag = searchParams.get("tag") ?? "";
  const urlFactKey = searchParams.get("factKey") ?? "";
  const urlQ = searchParams.get("q") ?? "";
  const selectedId = searchParams.get("id");

  // Defaults depend on the scenario list; the effective scope falls back to workspace when no scenario exists.
  const scenarioId = urlScenarioId && scenarios.some((s) => s.id === urlScenarioId)
    ? urlScenarioId
    : urlScenarioId
      ? urlScenarioId
      : (scenarios[0]?.id ?? null);
  const scope: ScopeParam = urlScope ?? (scenarios.length > 0 ? "all" : "workspace");
  const effectiveScope: ScopeParam = scenarios.length === 0 ? "workspace" : scope;
  const effectiveScenarioId = effectiveScope === "workspace" ? null : scenarioId;
  const needScenario = effectiveScope !== "workspace" && !effectiveScenarioId;

  useEffect(() => {
    if (scenarios.length === 0) {
      if (urlScope && urlScope !== "workspace") setParams({ scope: "workspace", scenarioId: null });
      else if (urlScenarioId) setParams({ scenarioId: null });
      return;
    }
    const patch: Record<string, string | null> = {};
    if (!urlScope) patch.scope = "all";
    if ((urlScope ?? "all") !== "workspace" && !scenarioId) patch.scenarioId = scenarios[0]!.id;
    if (Object.keys(patch).length > 0) setParams(patch);
  }, [scenarios, urlScope, urlScenarioId, scenarioId, setParams]);

  // Local inputs for text filters (debounced into URL).
  const [qInput, setQInput] = useState(urlQ);
  const [tagInput, setTagInput] = useState(urlTag);
  const [factKeyInput, setFactKeyInput] = useState(urlFactKey);
  useEffect(() => setQInput(urlQ), [urlQ]);
  useEffect(() => setTagInput(urlTag), [urlTag]);
  useEffect(() => setFactKeyInput(urlFactKey), [urlFactKey]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const trimmed = qInput.trim();
      if (trimmed !== urlQ) setParams({ q: trimmed || null });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [qInput, urlQ, setParams]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const trimmed = tagInput.trim();
      if (trimmed !== urlTag) setParams({ tag: trimmed || null });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [tagInput, urlTag, setParams]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const trimmed = factKeyInput.trim();
      if (trimmed !== urlFactKey) setParams({ factKey: trimmed || null });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [factKeyInput, urlFactKey, setParams]);

  const query: MemoryListQuery | null = useMemo(() => {
    if (needScenario || !effectiveScenarioId && effectiveScope !== "workspace") return null;
    return {
      scope: effectiveScope,
      ...(effectiveScope === "workspace" ? {} : { scenarioId: effectiveScenarioId! }),
      ...(urlQ.trim() ? { q: urlQ.trim() } : {}),
      ...(urlTag.trim() ? { tag: urlTag.trim() } : {}),
      ...(urlState && STATE_VALUES.includes(urlState as MemoryEffectiveState)
        ? { state: urlState as MemoryEffectiveState }
        : {}),
      ...(urlKind && KIND_VALUES.includes(urlKind as MemoryKind) ? { kind: urlKind as MemoryKind } : {}),
      ...(urlFactKey.trim() ? { factKey: urlFactKey.trim() } : {}),
      limit: PAGE_SIZE,
    };
  }, [effectiveScope, effectiveScenarioId, needScenario, urlQ, urlTag, urlState, urlKind, urlFactKey]);

  const queryKey = query ? JSON.stringify(query) : null;

  const [items, setItems] = useState<MemoryAdminSummary[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const listTokenRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const queryKeyRef = useRef<string | null>(null);
  queryKeyRef.current = queryKey;

  const loadFirst = useCallback(async (key: string | null, q: MemoryListQuery | null) => {
    const token = ++listTokenRef.current;
    listAbortRef.current?.abort();
    if (!q) {
      setItems([]);
      setNextCursor(null);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const page = await api.listMemories(q, { signal: controller.signal });
      if (listTokenRef.current !== token || queryKeyRef.current !== key) return;
      setItems(page.items);
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (listTokenRef.current !== token || queryKeyRef.current !== key) return;
      if ((err as { code?: string } | null)?.code === "ABORTED") return;
      setError(err);
      setItems(null);
      setNextCursor(null);
    } finally {
      if (listTokenRef.current === token) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setItems(null);
    setNextCursor(null);
    void loadFirst(queryKey, query);
    return () => {
      // Filter/scope change invalidates in-flight list requests.
      listTokenRef.current += 1;
      listAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey]);

  const reload = useCallback(() => {
    void loadFirst(queryKeyRef.current, query);
  }, [loadFirst, query]);

  const loadMore = async () => {
    if (!nextCursor || !query || loadingMore) return;
    const token = listTokenRef.current;
    const key = queryKey;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await api.listMemories({ ...query, cursor: nextCursor });
      if (listTokenRef.current !== token || queryKeyRef.current !== key) return;
      setItems((prev) => (prev ? [...prev, ...page.items] : page.items));
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (listTokenRef.current !== token || queryKeyRef.current !== key) return;
      setError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  // ---- detail ------------------------------------------------------------
  const [detail, setDetail] = useState<MemoryAdminDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<unknown>(null);
  const detailTokenRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSectionRef = useRef<HTMLDivElement | null>(null);

  const fetchDetail = useCallback(async (id: string, asRefresh = false): Promise<MemoryAdminDetail | null> => {
    const token = ++detailTokenRef.current;
    if (!asRefresh) detailAbortRef.current?.abort();
    if (!asRefresh) {
      const controller = new AbortController();
      detailAbortRef.current = controller;
    }
    if (!asRefresh) {
      setDetail(null);
      setDetailLoading(true);
      setDetailError(null);
    }
    try {
      const next = await api.getMemory(id);
      if (detailTokenRef.current !== token) return null;
      setDetail(next);
      setDetailError(null);
      return next;
    } catch (err) {
      if (detailTokenRef.current !== token) return null;
      if (!asRefresh) {
        setDetail(null);
        setDetailError(err);
      }
      return null;
    } finally {
      if (detailTokenRef.current === token) setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedId) {
      detailTokenRef.current += 1;
      detailAbortRef.current?.abort();
      setDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }
    void fetchDetail(selectedId);
    return () => {
      detailTokenRef.current += 1;
      detailAbortRef.current?.abort();
    };
  }, [selectedId, fetchDetail]);

  // Move focus / scroll to the detail when a memory is opened (stacked layout on narrow screens).
  useEffect(() => {
    if (!detail) return;
    const el = detailSectionRef.current;
    if (!el) return;
    const narrow = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1023px)").matches;
    if (narrow) el.scrollIntoView({ block: "nearest" });
  }, [detail?.id, detail]);

  const refreshDetail = useCallback(async (): Promise<MemoryAdminDetail | null> => {
    if (!selectedId) return null;
    return await fetchDetail(selectedId, true);
  }, [fetchDetail, selectedId]);

  const onChanged = (message: string) => {
    setNotice(message);
    reload();
    if (selectedId) void fetchDetail(selectedId, true);
  };

  const onRemoved = (message: string) => {
    setNotice(message);
    setDetail(null);
    setParams({ id: null });
    reload();
  };

  const closeDetail = () => {
    const closedId = selectedId;
    setParams({ id: null });
    if (closedId) {
      window.requestAnimationFrame(() => {
        document
          .querySelector<HTMLElement>(`[data-testid="memory-item"][data-memory-id="${closedId}"]`)
          ?.focus();
      });
    }
  };

  // ---- create ------------------------------------------------------------
  const [creating, setCreating] = useState(false);
  const openCreate = () => {
    setNotice(null);
    setCreating(true);
  };
  const closeCreate = () => {
    setCreating(false);
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[data-testid="memory-new"]')?.focus();
    });
  };

  const resetFilters = () => {
    setParams({ q: null, tag: null, state: null, kind: null, factKey: null });
    setQInput("");
    setTagInput("");
    setFactKeyInput("");
  };

  const [showEffective, setShowEffective] = useState(false);

  const scenarioOptions = scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` }));
  const scopeOptions = [
    { value: "all", label: zh.m8MemoryScopeAll },
    { value: "workspace", label: zh.m8MemoryScopeWorkspace },
    { value: "scenario", label: zh.m8MemoryScopeScenario },
  ];
  const stateOptions = [
    { value: "", label: zh.m8MemoryStateAll },
    ...STATE_VALUES.map((value) => ({ value, label: memoryEffectiveStateLabel(value) })),
  ];
  const kindOptions = [
    { value: "", label: zh.m8MemoryKindAll },
    ...KIND_VALUES.map((value) => ({ value, label: memoryKindLabel(value) })),
  ];

  const hasFilters = Boolean(urlQ || urlTag || urlState || urlKind || urlFactKey);

  return (
    <div className="flex flex-col gap-4">
      <Card className="gap-3 p-4" data-testid="memory-records-filters">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            data-testid="memory-search"
            type="search"
            variant="secondary"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            placeholder={zh.m8MemorySearchPlaceholder}
            aria-label={zh.m8MemorySearchPlaceholder}
            className="min-w-0 flex-1 basis-52"
          />
          <Input
            data-testid="memory-tag-filter"
            type="text"
            variant="secondary"
            value={tagInput}
            onChange={(e) => setTagInput(e.target.value)}
            placeholder={zh.m8MemoryTagPlaceholder}
            aria-label={zh.m8MemoryTagPlaceholder}
            className="w-32"
          />
          <Input
            data-testid="memory-factkey-filter"
            type="text"
            variant="secondary"
            value={factKeyInput}
            onChange={(e) => setFactKeyInput(e.target.value)}
            placeholder={zh.m8MemoryFactKeyPlaceholder}
            aria-label={zh.m8MemoryFactKeyPlaceholder}
            className="w-40"
          />
          <SelectField
            testId="memory-scope-filter"
            ariaLabel={zh.m8MemoryScopeLabel}
            value={effectiveScope}
            onChange={(value) => {
              const next = value as ScopeParam;
              setParams({
                scope: next,
                ...(next !== "workspace" && !scenarioId && scenarios[0] ? { scenarioId: scenarios[0].id } : {}),
              });
            }}
            options={scopeOptions}
            className="w-56"
          />
          {effectiveScope !== "workspace" && scenarios.length > 0 && (
            <SelectField
              testId="memory-scenario-filter"
              ariaLabel={zh.m8MemoryScenarioPick}
              value={effectiveScenarioId ?? ""}
              onChange={(value) => {
                setNotice(null);
                setParams({ scenarioId: value || null, id: null });
              }}
              options={scenarioOptions}
              className="w-48"
            />
          )}
          <SelectField
            testId="memory-state-filter"
            ariaLabel={zh.m8MemoryStateLabel}
            value={urlState && STATE_VALUES.includes(urlState as MemoryEffectiveState) ? urlState : ""}
            onChange={(value) => setParams({ state: value || null })}
            options={stateOptions}
            className="w-36"
          />
          <SelectField
            testId="memory-kind-filter"
            ariaLabel={zh.m8MemoryKindLabel}
            value={urlKind && KIND_VALUES.includes(urlKind as MemoryKind) ? urlKind : ""}
            onChange={(value) => setParams({ kind: value || null })}
            options={kindOptions}
            className="w-32"
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="memory-filters-reset"
            isDisabled={!hasFilters}
            onPress={resetFilters}
          >
            {zh.m8MemoryResetFilters}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="memory-new"
            isDisabled={creating}
            onPress={openCreate}
          >
            {zh.m8MemoryNew}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="memory-refresh"
            onPress={() => {
              reload();
              if (selectedId) void fetchDetail(selectedId, true);
            }}
          >
            {zh.m8MemoryRefresh}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={showEffective ? "secondary" : "outline"}
            aria-expanded={showEffective}
            data-testid="memory-effective-toggle"
            onPress={() => setShowEffective((v) => !v)}
          >
            {zh.m8EffectiveTitle}
          </Button>
          <span className="ml-auto text-[11px] text-muted">{zh.m8MemoryHint}</span>
        </div>
      </Card>

      {needScenario && (
        <AlertBox status="warning" testId="memory-need-scenario">
          {zh.m8MemoryNeedScenario}
        </AlertBox>
      )}

      {showEffective && (
        <MemoryEffectivePreview
          scenarios={scenarios}
          initialScenarioId={effectiveScenarioId}
          key={effectiveScenarioId ?? "__workspace__"}
        />
      )}

      {creating && (
        <MemoryCreateForm
          scenarios={scenarios}
          defaultScenarioId={effectiveScenarioId}
          onCreated={(created) => {
            setCreating(false);
            setNotice(zh.m8MemoryCreateSuccess);
            setParams({ id: created.id });
            reload();
          }}
          onCancel={closeCreate}
        />
      )}

      {notice && (
        <AlertBox status="success" testId="memory-notice">
          {notice}
        </AlertBox>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-2">
          {loading && items === null && <LoadingState label={zh.m8MemoryLoading} className="py-8" />}
          {error !== null && <M8ErrorAlert err={error} testId="memory-list-error" />}
          {error !== null && (
            <div>
              <Button type="button" size="sm" variant="ghost" data-testid="memory-list-retry" onPress={reload}>
                {zh.m8Retry}
              </Button>
            </div>
          )}
          {items !== null && items.length === 0 && !loading && (
            <EmptyState
              testId="memory-empty"
              title={hasFilters ? zh.m8MemoryNoResults : zh.m8MemoryEmptyTitle}
              hint={hasFilters ? zh.m8MemoryTryReset : zh.m8MemoryEmptyHint}
            />
          )}
          {items?.map((item) => {
            const selected = selectedId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid="memory-item"
                data-memory-id={item.id}
                data-effective-state={item.effectiveState}
                aria-pressed={selected}
                onClick={() => {
                  setNotice(null);
                  setParams({ id: item.id });
                }}
                className={`flex flex-col gap-1.5 rounded-2xl border px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                  selected ? "border-accent bg-accent-soft/40" : "border-separator bg-surface hover:bg-surface-secondary/40"
                }`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span data-testid="memory-item-title" className="break-words text-sm font-semibold text-foreground">
                    {item.title}
                  </span>
                  <StatusChip
                    testId="memory-item-state"
                    label={memoryEffectiveStateLabel(item.effectiveState)}
                    tone={stateTone(item.effectiveState)}
                  />
                  <StatusChip label={memoryScopeLabel(item.scope)} tone={item.scope === "scenario" ? "accent" : "default"} />
                  <StatusChip label={memoryKindLabel(item.kind)} tone="default" />
                  {item.factKey && (
                    <span className="font-mono text-[10px] text-muted" data-testid="memory-item-factkey">
                      {item.factKey}
                    </span>
                  )}
                  {item.blocksGlobal && <StatusChip label={zh.m8MemoryBlockedGlobal} tone="warning" />}
                </div>
                <div data-testid="memory-item-preview" className="line-clamp-2 break-words text-xs text-muted">
                  {item.contentPreview}
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                  <span>{`${zh.m8MemoryItemRevision} r${item.revision}`}</span>
                  <span>{`${zh.m8MemoryItemUpdated} ${formatTimestamp(item.updatedAt)}`}</span>
                  {item.expiresAt !== null && <span>{`${zh.m8MemoryDetailExpires} ${formatTimestamp(item.expiresAt)}`}</span>}
                  <span className="font-mono">#{item.id}</span>
                </div>
              </button>
            );
          })}
          {nextCursor && (
            <div className="flex justify-center">
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="memory-load-more"
                isDisabled={loadingMore}
                onPress={() => void loadMore()}
              >
                {loadingMore ? zh.m8Loading : zh.m8ShowMore}
              </Button>
            </div>
          )}
        </div>

        <div ref={detailSectionRef} className="flex min-w-0 flex-col gap-2">
          {!selectedId && (
            <div className="rounded-2xl border border-dashed border-separator px-4 py-8 text-center text-xs text-muted">
              {zh.m8MemoryDetailSelect}
            </div>
          )}
          {selectedId && detailLoading && !detail && <LoadingState label={zh.m8MemoryDetailLoading} className="py-8" />}
          {selectedId && detailError !== null && (
            <div className="flex flex-col gap-2">
              <M8ErrorAlert err={detailError} testId="memory-detail-error" />
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="ghost" data-testid="memory-detail-retry" onPress={() => void fetchDetail(selectedId)}>
                  {zh.m8Retry}
                </Button>
                <Button type="button" size="sm" variant="ghost" onPress={closeDetail}>
                  {zh.m8Close}
                </Button>
              </div>
            </div>
          )}
          {detail && detail.id === selectedId && (
            <MemoryDetailPanel
              key={detail.id}
              detail={detail}
              scenarios={scenarios}
              onRefreshDetail={refreshDetail}
              onChanged={onChanged}
              onRemoved={onRemoved}
              onClose={closeDetail}
            />
          )}
        </div>
      </div>
    </div>
  );
}
