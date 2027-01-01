import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, Input } from "@heroui/react";
import type {
  ExperienceDetailView,
  ExperienceListQuery,
  ExperienceSummary,
  ExperienceVersionState,
  Scenario,
} from "@reprise-lab/protocol";
import { EXPERIENCE_VERSION_STATES } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { AlertBox, LoadingState, SelectField } from "../ui";
import { EmptyState, M8ErrorAlert, StatusChip } from "./M8Ui";
import { ExperienceDetailPanel } from "./ExperienceDetailPanel";
import { ExperienceDraftForm } from "./ExperienceDraftForm";
import { StopAllExperiences } from "./StopAllExperiences";
import { useUrlParams } from "./params";
import {
  experienceStatusView,
  experienceVersionRows,
  experienceVersionStateLabel,
  experienceVersionStateTone,
  formatTimestamp,
  selectReviewCandidates,
} from "./helpers";

const PAGE_SIZE = 20;
const REVIEW_PAGE_SIZE = 50;

export function ExperienceWorkbench({
  mode,
  scenarios,
}: {
  mode: "experiences" | "review";
  scenarios: Scenario[];
}) {
  const { searchParams, setParams } = useUrlParams();
  const scenarioId = searchParams.get("scenarioId") ?? "";
  const stateParam = searchParams.get("expState") ?? "";
  const methodKeyInputUrl = searchParams.get("methodKey") ?? "";
  const selectedId = searchParams.get("id");

  const [methodKeyInput, setMethodKeyInput] = useState(methodKeyInputUrl);
  useEffect(() => setMethodKeyInput(methodKeyInputUrl), [methodKeyInputUrl]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const trimmed = methodKeyInput.trim();
      if (trimmed !== methodKeyInputUrl) setParams({ methodKey: trimmed || null });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [methodKeyInput, methodKeyInputUrl, setParams]);

  const stateValue: ExperienceVersionState | "" =
    stateParam && (EXPERIENCE_VERSION_STATES as readonly string[]).includes(stateParam)
      ? (stateParam as ExperienceVersionState)
      : "";

  const query: ExperienceListQuery = useMemo(
    () => ({
      ...(scenarioId ? { scenarioId } : {}),
      ...(mode === "experiences" && stateValue ? { state: stateValue } : {}),
      ...(mode === "experiences" && methodKeyInputUrl.trim() ? { methodKey: methodKeyInputUrl.trim() } : {}),
      limit: mode === "review" ? REVIEW_PAGE_SIZE : PAGE_SIZE,
    }),
    [scenarioId, mode, stateValue, methodKeyInputUrl],
  );
  const queryKey = JSON.stringify(query);
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;

  const [items, setItems] = useState<ExperienceSummary[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const listTokenRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);

  const loadFirst = useCallback(async (key: string, q: ExperienceListQuery) => {
    const token = ++listTokenRef.current;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const page = await api.listExperiences(q, { signal: controller.signal });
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
      listTokenRef.current += 1;
      listAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey]);

  const reload = useCallback(() => {
    void loadFirst(queryKeyRef.current, query);
  }, [loadFirst, query]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const token = listTokenRef.current;
    const key = queryKey;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await api.listExperiences({ ...query, cursor: nextCursor });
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

  // Review workbench: pending_review & testing & feedback-flagged items prioritized.
  const visibleItems = useMemo(() => {
    if (!items) return null;
    return mode === "review" ? selectReviewCandidates(items) : items;
  }, [items, mode]);

  // ---- detail ------------------------------------------------------------
  const [detail, setDetail] = useState<ExperienceDetailView | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<unknown>(null);
  const detailTokenRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);

  const fetchDetail = useCallback(async (id: string, asRefresh = false): Promise<ExperienceDetailView | null> => {
    const token = ++detailTokenRef.current;
    if (!asRefresh) {
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      setDetail(null);
      setDetailLoading(true);
      setDetailError(null);
    }
    try {
      const next = await api.getExperience(id);
      if (detailTokenRef.current !== token) return null;
      setDetail(next);
      setDetailError(null);
      return next;
    } catch (err) {
      if (detailTokenRef.current !== token) return null;
      if (asRefresh) {
        const info = (err as { code?: string; status?: number } | null) ?? {};
        if (info.code === "NOT_FOUND" || info.status === 404) {
          // The experience vanished (e.g. after purge) — clear selection state.
          setDetail(null);
          setDetailError(err);
        }
        return null;
      }
      setDetail(null);
      setDetailError(err);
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
    setCreating(false);
    void fetchDetail(selectedId);
    return () => {
      detailTokenRef.current += 1;
      detailAbortRef.current?.abort();
    };
  }, [selectedId, fetchDetail]);

  useEffect(() => {
    if (!detail) return;
    const el = detailRef.current;
    if (!el) return;
    const narrow = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1023px)").matches;
    if (narrow) el.scrollIntoView({ block: "nearest" });
  }, [detail?.experience.id, detail]);

  const refreshDetail = useCallback(async (): Promise<ExperienceDetailView | null> => {
    if (!selectedId) return null;
    return await fetchDetail(selectedId, true);
  }, [fetchDetail, selectedId]);

  const closeDetail = () => {
    const closedId = selectedId;
    setParams({ id: null });
    if (closedId) {
      window.requestAnimationFrame(() => {
        document
          .querySelector<HTMLElement>(`[data-testid="experience-item"][data-experience-id="${closedId}"]`)
          ?.focus();
      });
    }
  };

  const resetFilters = () => {
    setParams({ expState: null, methodKey: null, scenarioId: null });
    setMethodKeyInput("");
  };

  const scenarioOptions = [
    { value: "", label: zh.m8ExpFilterScenarioAll },
    ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
  ];
  const stateOptions = [
    { value: "", label: zh.m8ExpFilterStateAll },
    ...EXPERIENCE_VERSION_STATES.map((value) => ({ value, label: experienceVersionStateLabel(value) })),
  ];

  const filtersActive = Boolean(stateParam || methodKeyInputUrl || scenarioId);
  const title = mode === "review" ? zh.m8ExpReviewTitle : zh.m8ExpListTitle;
  const hint = mode === "review" ? zh.m8ExpReviewHint : zh.m8ExpListHint;

  return (
    <div className="flex flex-col gap-4">
      <Card className="gap-3 p-4" data-testid="experience-filters">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">{title}</h2>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">{hint}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="experience-new"
              onPress={() => {
                setNotice(null);
                setCreating(true);
                setParams({ id: null });
              }}
            >
              {zh.m8ExpNew}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="experience-refresh"
              onPress={() => {
                reload();
                if (selectedId) void fetchDetail(selectedId, true);
              }}
            >
              {zh.m8Refresh}
            </Button>
            <StopAllExperiences
              onStopped={() => {
                reload();
                if (selectedId) void fetchDetail(selectedId, true);
              }}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SelectField
            testId="experience-scenario-filter"
            ariaLabel={zh.m8ExpFilterScenario}
            value={scenarioId}
            onChange={(value) => setParams({ scenarioId: value || null, id: null })}
            options={scenarioOptions}
            className="w-48"
          />
          {mode === "experiences" && (
            <>
              <SelectField
                testId="experience-state-filter"
                ariaLabel={zh.m8ExpFilterState}
                value={stateValue}
                onChange={(value) => setParams({ expState: value || null })}
                options={stateOptions}
                className="w-40"
              />
              <Input
                data-testid="experience-methodkey-filter"
                type="text"
                variant="secondary"
                value={methodKeyInput}
                onChange={(e) => setMethodKeyInput(e.target.value)}
                placeholder={zh.m8ExpFilterMethodKeyPlaceholder}
                aria-label={zh.m8ExpFilterMethodKey}
                className="w-48"
              />
            </>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="experience-filters-reset"
            isDisabled={!filtersActive}
            onPress={resetFilters}
          >
            {zh.m8ExpResetFilters}
          </Button>
        </div>
      </Card>

      {notice && (
        <AlertBox status="success" testId="experience-notice">
          {notice}
        </AlertBox>
      )}

      {creating && (
        <ExperienceDraftForm
          scenarios={scenarios}
          defaultScenarioId={scenarioId || scenarios[0]?.id || null}
          onCancel={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            setNotice(
              result.deduplicated
                ? zh.m8DraftCreatedDedup.replace("{versionId}", result.versionId)
                : result.mergeSuggested
                  ? zh.m8DraftCreatedMerge.replace("{versionId}", result.versionId)
                  : zh.m8DraftCreated.replace("{versionId}", result.versionId),
            );
            setParams({ id: result.experienceId });
            reload();
          }}
        />
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-2">
          {loading && items === null && <LoadingState label={zh.m8ExpLoading} className="py-8" />}
          {error !== null && <M8ErrorAlert err={error} testId="experience-list-error" />}
          {error !== null && (
            <div>
              <Button type="button" size="sm" variant="ghost" data-testid="experience-list-retry" onPress={reload}>
                {zh.m8Retry}
              </Button>
            </div>
          )}
          {visibleItems !== null && visibleItems.length === 0 && !loading && (
            <EmptyState
              testId={mode === "review" ? "experience-review-empty" : "experience-empty"}
              title={mode === "review" ? zh.m8ExpReviewEmpty : filtersActive ? zh.m8ExpNoResults : zh.m8ExpEmptyTitle}
              hint={mode === "review" ? zh.m8ExpReviewHint : zh.m8ExpEmptyHint}
            />
          )}
          {visibleItems?.map((item) => {
            const selected = selectedId === item.id;
            const statusView = experienceStatusView(item);
            const rows = experienceVersionRows(item);
            const titleText =
              item.active?.title ?? item.working?.title ?? item.methodKey;
            const whenText = item.active?.when ?? item.working?.when ?? null;
            return (
              <button
                key={item.id}
                type="button"
                data-testid="experience-item"
                data-experience-id={item.id}
                data-status={statusView.key}
                aria-pressed={selected}
                onClick={() => {
                  setNotice(null);
                  setCreating(false);
                  setParams({ id: item.id });
                }}
                className={`flex flex-col gap-2 rounded-2xl border px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                  selected ? "border-accent bg-accent-soft/40" : "border-separator bg-surface hover:bg-surface-secondary/40"
                }`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span data-testid="experience-item-title" className="break-words text-sm font-semibold text-foreground">
                    {titleText}
                  </span>
                  <StatusChip testId="experience-item-status" label={statusView.label} tone={statusView.tone} />
                  <span className="font-mono text-[10px] text-muted">{item.methodKey}</span>
                  <span className="font-mono text-[10px] text-muted">{item.scenarioId}</span>
                </div>
                {whenText && (
                  <div data-testid="experience-item-when" className="line-clamp-1 break-words text-xs text-foreground">
                    {`${zh.m8ExpWhen}：${whenText}`}
                  </div>
                )}
                <div className="flex flex-col gap-1" data-testid="experience-item-versions">
                  {rows.active && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="experience-row-active">
                      <span className="text-muted">{zh.m8ExpActiveRow}</span>
                      <span className="font-mono text-foreground">{rows.active.versionId}</span>
                      <StatusChip label={rows.active.label} tone={rows.active.tone} />
                    </div>
                  )}
                  {rows.working && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="experience-row-working">
                      <span className="text-muted">{zh.m8ExpWorkingRow}</span>
                      <span className="font-mono text-foreground">{rows.working.versionId}</span>
                      <StatusChip label={rows.working.label} tone={rows.working.tone} />
                    </div>
                  )}
                  {!rows.active && !rows.working && (
                    <div className="text-[11px] text-muted">{zh.m8ExpNoActive}</div>
                  )}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted">
                  <span>{`${zh.m8ExpLastVerified}：${item.lastVerifiedAt ? formatTimestamp(item.lastVerifiedAt) : zh.m8ExpNeverUsed}`}</span>
                  <span>{`${zh.m8ExpLastUsed}：${item.lastUsedAt ? formatTimestamp(item.lastUsedAt) : zh.m8ExpNeverUsed}`}</span>
                  <span>{`${zh.m8ExpPolicyMode}：${item.policyMode}`}</span>
                </div>
              </button>
            );
          })}
          {nextCursor && mode === "experiences" && (
            <div className="flex justify-center">
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="experience-load-more"
                isDisabled={loadingMore}
                onPress={() => void loadMore()}
              >
                {loadingMore ? zh.m8Loading : zh.m8ShowMore}
              </Button>
            </div>
          )}
          {nextCursor && mode === "review" && (
            <div className="flex justify-center">
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="experience-load-more"
                isDisabled={loadingMore}
                onPress={() => void loadMore()}
              >
                {loadingMore ? zh.m8Loading : zh.m8ShowMore}
              </Button>
            </div>
          )}
          <div
            data-testid="experience-danger-zone"
            className="mt-2 flex flex-col gap-2 rounded-2xl border border-danger/40 bg-danger/5 p-3 text-xs"
          >
            <div className="font-semibold text-foreground">{zh.m8StopAllDangerTitle}</div>
            <div className="text-[11px] text-muted">{zh.m8StopAllHint}</div>
            <div>
              <StopAllExperiences
                testId="experience-stop-all-danger"
                variant="danger"
                onStopped={() => {
                  reload();
                  if (selectedId) void fetchDetail(selectedId, true);
                }}
              />
            </div>
          </div>
        </div>

        <div ref={detailRef} className="flex min-w-0 flex-col gap-2">
          {!selectedId && !creating && (
            <div className="rounded-2xl border border-dashed border-separator px-4 py-8 text-center text-xs text-muted">
              {zh.m8ExpListHint}
            </div>
          )}
          {selectedId && detailLoading && !detail && <LoadingState label={zh.m8Loading} className="py-8" />}
          {selectedId && detailError !== null && (
            <div className="flex flex-col gap-2">
              <M8ErrorAlert err={detailError} testId="experience-detail-error" />
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="ghost" data-testid="experience-detail-retry" onPress={() => void fetchDetail(selectedId)}>
                  {zh.m8Retry}
                </Button>
                <Button type="button" size="sm" variant="ghost" onPress={closeDetail}>
                  {zh.m8Close}
                </Button>
              </div>
            </div>
          )}
          {detail && detail.experience.id === selectedId && (
            <ExperienceDetailPanel
              key={detail.experience.id}
              detail={detail}
              onDetailRefresh={refreshDetail}
              onNotice={(message) => {
                setNotice(message);
                reload();
              }}
              onClose={closeDetail}
            />
          )}
        </div>
      </div>
    </div>
  );
}
