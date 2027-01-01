import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Card, Chip } from "@heroui/react";
import type {
  DiscoveryIssue,
  DiscoveryIssueList,
  DiscoveryIssueStatus,
  DiscoveryIssueView,
  EvalCycle,
  Scenario,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { AlertBox, CheckboxField, SelectField } from "./ui";

type IssueItem = DiscoveryIssueList["items"][number];

function newRequestId(prefix: string): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `ui-issue-${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    // fall through
  }
  return `ui-issue-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function statusLabel(status: DiscoveryIssueStatus): string {
  switch (status) {
    case "open":
      return zh.evalIssuesStatusOpen;
    case "linked":
      return zh.evalIssuesStatusLinked;
    case "dismissed":
      return zh.evalIssuesStatusDismissed;
    case "resolved":
      return zh.evalIssuesStatusResolved;
  }
}

function suggestionLabel(action: DiscoveryIssue["suggestedAction"]): string {
  switch (action) {
    case "advice":
      return zh.evalIssuesSuggestionAdvice;
    case "create_draft":
      return zh.evalIssuesSuggestionCreateDraft;
    case "await_evidence":
      return zh.evalIssuesSuggestionAwaitEvidence;
  }
}

function statusColor(status: DiscoveryIssueStatus): "default" | "accent" | "success" | "warning" | "danger" {
  switch (status) {
    case "open":
      return "warning";
    case "linked":
      return "accent";
    case "dismissed":
      return "danger";
    case "resolved":
      return "success";
  }
}

export function EvalIssuesPanel({
  scenarios,
  cycles,
  scenarioFilter,
  onScenarioFilterChange,
  onOpenCycle,
}: {
  scenarios: Scenario[];
  cycles: EvalCycle[];
  scenarioFilter: string;
  onScenarioFilterChange: (value: string) => void;
  onOpenCycle: (cycleId: string) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<string>("open");
  const [items, setItems] = useState<IssueItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DiscoveryIssueView | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [mergeCandidates, setMergeCandidates] = useState<DiscoveryIssue[]>([]);
  const [primarySignalId, setPrimarySignalId] = useState("");
  const [linkCycleId, setLinkCycleId] = useState("");
  const [mergeTargetId, setMergeTargetId] = useState("");
  const [splitSelection, setSplitSelection] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: "merge"; issueId: string; otherIssueId: string }
    | { kind: "split"; issueId: string; signalIds: string[] }
    | null
  >(null);

  const scenarioName = useCallback(
    (id: string) => scenarios.find((scenario) => scenario.id === id)?.name ?? id,
    [scenarios],
  );

  const fetchIssues = useCallback(
    async (cursor?: string) => {
      const result = await api.listEvalIssues({
        ...(scenarioFilter ? { scenarioId: scenarioFilter } : {}),
        ...(statusFilter === "all" ? {} : { status: statusFilter }),
        ...(cursor ? { cursor } : {}),
        limit: 20,
      });
      return result;
    },
    [scenarioFilter, statusFilter],
  );

  const reload = useCallback(
    async (keepDetail = true) => {
      try {
        const result = await fetchIssues();
        setItems(result.items);
        setNextCursor(result.nextCursor);
        setError(null);
        if (keepDetail && expandedId) {
          try {
            const nextDetail = await api.getEvalIssue(expandedId);
            setDetail(nextDetail);
          } catch {
            setExpandedId(null);
            setDetail(null);
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [expandedId, fetchIssues],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const result = await fetchIssues();
        if (cancelled) return;
        setItems(result.items);
        setNextCursor(result.nextCursor);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchIssues]);

  useEffect(() => {
    setExpandedId(null);
    setDetail(null);
    setPendingConfirm(null);
    setNotice(null);
  }, [scenarioFilter, statusFilter]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const result = await fetchIssues(nextCursor);
      setItems((prev) => [...prev, ...result.items]);
      setNextCursor(result.nextCursor);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const loadDetail = useCallback(async (issueId: string) => {
    setDetailLoading(true);
    try {
      const nextDetail = await api.getEvalIssue(issueId);
      setDetail(nextDetail);
      setPrimarySignalId(nextDetail.primarySignalId ?? "");
      setLinkCycleId("");
      setMergeTargetId("");
      setSplitSelection([]);
      setReason("");
      setPendingConfirm(null);
      const open = await api.listEvalIssues({ scenarioId: nextDetail.issue.scenarioId, status: "open", limit: 50 });
      setMergeCandidates(open.items.filter((item) => item.id !== issueId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const toggleExpand = (issueId: string) => {
    if (expandedId === issueId) {
      setExpandedId(null);
      setDetail(null);
      setPendingConfirm(null);
      return;
    }
    setExpandedId(issueId);
    setDetail(null);
    void loadDetail(issueId);
  };

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busyKey) return;
    setBusyKey(key);
    setNotice(null);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(zh.evalIssuesActionError.replace("{message}", err instanceof Error ? err.message : String(err)));
    } finally {
      setBusyKey(null);
    }
  };

  const acceptIssue = (issue: IssueItem) =>
    run(`accept:${issue.id}`, async () => {
      const result = await api.acceptEvalIssue(issue.id, {
        requestId: newRequestId("accept"),
        expectedRevision: issue.revision,
        ...(primarySignalId && detail?.issue.id === issue.id ? { primarySignalId } : {}),
      });
      setNotice(zh.evalIssuesAcceptDone);
      onOpenCycle(result.cycle.id);
    });

  const dismissIssue = (issue: IssueItem) =>
    run(`dismiss:${issue.id}`, async () => {
      await api.dismissEvalIssue(issue.id, {
        requestId: newRequestId("dismiss"),
        expectedRevision: issue.revision,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setNotice(zh.evalIssuesActionDone);
      await reload();
    });

  const reopenIssue = (issue: IssueItem) =>
    run(`reopen:${issue.id}`, async () => {
      await api.reopenEvalIssue(issue.id, {
        requestId: newRequestId("reopen"),
        expectedRevision: issue.revision,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setNotice(zh.evalIssuesActionDone);
      await reload();
    });

  const linkIssue = (issue: IssueItem) =>
    run(`link:${issue.id}`, async () => {
      if (!linkCycleId) return;
      const result = await api.linkEvalIssue(issue.id, {
        requestId: newRequestId("link"),
        expectedRevision: issue.revision,
        cycleId: linkCycleId,
      });
      setNotice(zh.evalIssuesLinkedDone);
      onOpenCycle(result.cycle.id);
    });

  const mergeIssue = (issue: IssueItem) =>
    run(`merge:${issue.id}`, async () => {
      if (pendingConfirm?.kind !== "merge" || pendingConfirm.issueId !== issue.id) return;
      await api.mergeEvalIssue(issue.id, {
        requestId: newRequestId("merge"),
        expectedRevision: issue.revision,
        otherIssueId: pendingConfirm.otherIssueId,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setNotice(zh.evalIssuesActionDone);
      setPendingConfirm(null);
      await reload();
    });

  const splitIssue = (issue: IssueItem) =>
    run(`split:${issue.id}`, async () => {
      if (pendingConfirm?.kind !== "split" || pendingConfirm.issueId !== issue.id) return;
      await api.splitEvalIssue(issue.id, {
        requestId: newRequestId("split"),
        expectedRevision: issue.revision,
        signalIds: pendingConfirm.signalIds,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setNotice(zh.evalIssuesActionDone);
      setPendingConfirm(null);
      await reload();
    });

  const linkableCycles = useMemo(() => {
    if (!detail) return [];
    return cycles.filter(
      (cycle) =>
        cycle.scenarioId === detail.issue.scenarioId &&
        cycle.status !== "archived" &&
        cycle.status !== "abandoned",
    );
  }, [cycles, detail]);

  const statusOptions = [
    { value: "open", label: zh.evalIssuesStatusOpen },
    { value: "all", label: zh.evalIssuesStatusAll },
    { value: "linked", label: zh.evalIssuesStatusLinked },
    { value: "dismissed", label: zh.evalIssuesStatusDismissed },
    { value: "resolved", label: zh.evalIssuesStatusResolved },
  ];
  const scenarioOptions = [
    { value: "", label: zh.evalsScenarioFilterAll },
    ...scenarios.map((scenario) => ({ value: scenario.id, label: `${scenario.name}（${scenario.id}）` })),
    { value: "__global__", label: zh.evalsScenarioFilterGlobal },
  ];

  const usableSignals = useMemo(() => {
    if (!detail) return [];
    return detail.signals.filter((signal) => signal.active && signal.sourceAvailable && signal.entryId);
  }, [detail]);

  return (
    <section className="flex flex-col gap-2.5" data-testid="evals-issues-section">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{zh.evalIssuesTitle}</h2>
            <Link to="/evals" data-testid="issues-back-cycles" className="text-xs text-muted hover:text-foreground hover:underline">
              {zh.evalIssuesBack}
            </Link>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalIssuesHint}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted">{zh.evalIssuesFilterStatus}</span>
        <SelectField
          testId="issues-filter-status"
          ariaLabel={zh.evalIssuesFilterStatus}
          value={statusFilter}
          onChange={setStatusFilter}
          options={statusOptions}
          className="w-40 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
        />
        <span className="text-xs text-muted">{zh.evalIssuesFilterScenario}</span>
        <SelectField
          testId="issues-filter-scenario"
          ariaLabel={zh.evalIssuesFilterScenario}
          value={scenarioFilter}
          onChange={onScenarioFilterChange}
          options={scenarioOptions}
          className="w-52 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
        />
      </div>
      {error && <AlertBox status="danger" testId="issues-error">{error}</AlertBox>}
      {notice && <AlertBox status="success" testId="issues-notice">{notice}</AlertBox>}
      {loading && <div data-testid="issues-loading" className="text-xs text-muted">{zh.evalIssuesLoading}</div>}
      {!loading && items.length === 0 && (
        <div
          data-testid="issues-empty"
          className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
        >
          {zh.evalIssuesEmpty}
        </div>
      )}
      {items.map((issue) => {
        const expanded = expandedId === issue.id;
        const linkedMissing = issue.status === "linked" && !issue.linkedCycleExists;
        return (
          <Card key={issue.id} data-testid={`issue-card-${issue.id}`} className="gap-3 p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Chip color={statusColor(issue.status)} variant="soft" size="sm" data-testid={`issue-status-${issue.id}`}>
                    {statusLabel(issue.status)}
                  </Chip>
                  <Chip color="default" variant="soft" size="sm">{scenarioName(issue.scenarioId)}</Chip>
                  <span className="font-mono text-[11px] text-muted">{issue.id}</span>
                  <span className="text-[11px] text-muted">{`r${issue.revision}`}</span>
                </div>
                <div className="mt-2 text-sm font-medium text-foreground" data-testid={`issue-reason-${issue.id}`}>
                  {issue.category}
                  {issue.objectKey ? ` · ${issue.objectKey}` : ""}
                </div>
                <div className="mt-1 text-xs text-muted">{issue.confidenceReason}</div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
                  <span data-testid={`issue-first-${issue.id}`}>{`${zh.evalIssuesFirstSeen} ${new Date(issue.firstSeen).toLocaleString()}`}</span>
                  <span data-testid={`issue-last-${issue.id}`}>{`${zh.evalIssuesLastSeen} ${new Date(issue.lastSeen).toLocaleString()}`}</span>
                  <span data-testid={`issue-runs-${issue.id}`}>{`${zh.evalIssuesUniqueRuns} ${issue.uniqueRuns}`}</span>
                  <span>{`${zh.evalIssuesSuggested} ${suggestionLabel(issue.suggestedAction)}`}</span>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]" data-testid={`issue-turns-${issue.id}`}>
                  <span className="text-muted">{`${zh.evalIssuesEvidenceTitle}：`}</span>
                  {issue.sourceRefs.length === 0 && <span className="text-muted">{zh.evalIssuesSourceUnavailable}</span>}
                  {issue.sourceRefs.map((ref) =>
                    ref.sourceStatus === "available" && ref.entryId ? (
                      <Link
                        key={ref.signalId}
                        to={`/sessions/${encodeURIComponent(ref.sessionId)}?entry=${encodeURIComponent(ref.entryId)}`}
                        data-testid={`issue-evidence-link-${issue.id}-${ref.signalId}`}
                        className="rounded bg-surface-secondary px-1.5 py-0.5 font-mono text-accent hover:underline"
                      >
                        {`${ref.sessionId} · ${ref.entryId}`}
                      </Link>
                    ) : (
                      <span
                        key={ref.signalId}
                        data-testid={`issue-evidence-unavailable-${issue.id}-${ref.signalId}`}
                        className="rounded bg-surface-secondary px-1.5 py-0.5 font-mono text-muted"
                      >
                        {`${ref.sessionId} · ${zh.evalIssuesSourceUnavailable}`}
                      </span>
                    ),
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-muted">{`${zh.evalIssuesLinked}：`}</span>
                  {issue.cycleId && issue.linkedCycleExists ? (
                    <Link
                      to={`/evals/cycles/${encodeURIComponent(issue.cycleId)}/analyze`}
                      data-testid={`issue-cycle-link-${issue.id}`}
                      className="font-mono text-accent hover:underline"
                    >
                      {issue.cycleId}
                    </Link>
                  ) : linkedMissing ? (
                    <span data-testid={`issue-cycle-missing-${issue.id}`} className="text-danger">{`${issue.cycleId}（${zh.evalIssuesSourceUnavailable}）`}</span>
                  ) : (
                    <span className="text-muted">{zh.evalIssuesNotLinked}</span>
                  )}
                </div>
                {!issue.evidenceAvailable && (
                  <div data-testid={`issue-warning-unavailable-${issue.id}`} className="mt-2 text-xs text-danger">
                    {zh.evalIssuesEvidenceUnavailable}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid={`issue-view-evidence-${issue.id}`}
                  onPress={() => toggleExpand(issue.id)}
                >
                  {expanded ? zh.evalIssuesHideEvidence : zh.evalIssuesViewEvidence}
                </Button>
                {issue.status === "open" && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      data-testid={`issue-accept-${issue.id}`}
                      isDisabled={!issue.evidenceAvailable || busyKey !== null}
                      onPress={() => void acceptIssue(issue)}
                    >
                      {zh.evalIssuesAccept}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`issue-dismiss-${issue.id}`}
                      isDisabled={busyKey !== null}
                      onPress={() => void dismissIssue(issue)}
                    >
                      {zh.evalIssuesDismiss}
                    </Button>
                  </>
                )}
                {issue.status === "linked" && !issue.linkedCycleExists && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`issue-reopen-${issue.id}`}
                    isDisabled={busyKey !== null}
                    onPress={() => void reopenIssue(issue)}
                  >
                    {zh.evalIssuesReopen}
                  </Button>
                )}
                {(issue.status === "dismissed" || issue.status === "resolved") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`issue-reopen-${issue.id}`}
                    isDisabled={busyKey !== null}
                    onPress={() => void reopenIssue(issue)}
                  >
                    {zh.evalIssuesReopen}
                  </Button>
                )}
              </div>
            </div>
            {expanded && (
              <div className="rounded-xl border border-separator bg-surface-secondary/40 p-3" data-testid={`issue-detail-${issue.id}`}>
                {detailLoading && <div className="text-xs text-muted">{zh.evalIssuesLoading}</div>}
                {detail && detail.issue.id === issue.id && (
                  <div className="flex flex-col gap-3">
                    {!detail.evidenceAvailable && (
                      <AlertBox status="warning" testId="issue-detail-unavailable">{zh.evalIssuesEvidenceUnavailable}</AlertBox>
                    )}
                    {usableSignals.length > 1 && (
                      <div className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted">{zh.evalIssuesOriginalTurn} / 主来源</span>
                        <SelectField
                          testId="issue-primary-signal"
                          ariaLabel="主来源证据"
                          value={primarySignalId}
                          onChange={setPrimarySignalId}
                          options={usableSignals.map((signal) => ({ value: signal.id, label: `${signal.id} · ${signal.summary}` }))}
                          className="max-w-md"
                        />
                      </div>
                    )}
                    <div>
                      <div className="mb-1 text-xs font-medium text-foreground">{zh.evalIssuesEvidenceTitle}</div>
                      <div className="flex flex-col gap-1.5">
                        {detail.signals.map((signal) => (
                          <div
                            key={signal.id}
                            data-testid={`issue-signal-${signal.id}`}
                            className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-separator bg-surface px-2.5 py-1.5 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Chip color={signal.active ? "accent" : "default"} variant="soft" size="sm">
                                  {signal.active ? zh.evalIssuesSignalActive : zh.evalIssuesSignalInactive}
                                </Chip>
                                <span className="font-mono text-[11px] text-muted">{signal.kind}</span>
                                <span className="font-mono text-[11px] text-muted">{`${signal.sessionId} · ${signal.runId}`}</span>
                              </div>
                              <div className="mt-1 text-foreground">{signal.summary}</div>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                                {signal.active && signal.sourceAvailable && signal.entryId ? (
                                  <Link
                                    to={`/sessions/${encodeURIComponent(signal.sessionId)}?entry=${encodeURIComponent(signal.entryId)}`}
                                    data-testid={`issue-signal-link-${signal.id}`}
                                    className="font-mono text-accent hover:underline"
                                  >
                                    {`${zh.evalIssuesOriginalTurn} · ${signal.entryId}`}
                                  </Link>
                                ) : (
                                  <span data-testid={`issue-signal-unavailable-${signal.id}`} className="text-muted">
                                    {zh.evalIssuesSourceUnavailable}
                                  </span>
                                )}
                              </div>
                            </div>
                            {detail.issue.status === "open" && detail.evidenceAvailable && (
                              <CheckboxField
                                isSelected={splitSelection.includes(signal.id)}
                                isDisabled={!signal.active || !signal.sourceAvailable || !signal.entryId}
                                testId={`issue-split-signal-${signal.id}`}
                                onChange={(selected) =>
                                  setSplitSelection((prev) =>
                                    selected ? [...new Set([...prev, signal.id])] : prev.filter((id) => id !== signal.id),
                                  )
                                }
                              >
                                <span className="text-[11px] text-muted">{zh.evalIssuesSplit}</span>
                              </CheckboxField>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                    {detail.issue.status === "open" && (
                      <div className="flex flex-col gap-2 rounded-lg border border-separator bg-surface p-2.5">
                        <div className="flex flex-wrap items-end gap-2">
                          <div className="flex min-w-[220px] flex-1 flex-col gap-1">
                            <span className="text-[11px] text-muted">{zh.evalIssuesLinkSelect}</span>
                            <SelectField
                              testId="issue-link-cycle-select"
                              ariaLabel={zh.evalIssuesLinkSelect}
                              value={linkCycleId}
                              onChange={setLinkCycleId}
                              isDisabled={!detail.evidenceAvailable || linkableCycles.length === 0 || busyKey !== null}
                              placeholder={linkableCycles.length === 0 ? zh.evalIssuesNoCycles : zh.evalIssuesLinkSelect}
                              options={linkableCycles.map((cycle) => ({ value: cycle.id, label: `${cycle.title}（${cycle.id}）` }))}
                            />
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="issue-link-confirm"
                            isDisabled={!detail.evidenceAvailable || !linkCycleId || busyKey !== null}
                            onPress={() => void linkIssue(issue)}
                          >
                            {zh.evalIssuesLink}
                          </Button>
                        </div>
                        <div className="flex flex-wrap items-end gap-2">
                          <div className="flex min-w-[220px] flex-1 flex-col gap-1">
                            <span className="text-[11px] text-muted">{zh.evalIssuesMergeHint}</span>
                            <SelectField
                              testId="issue-merge-target"
                              ariaLabel={zh.evalIssuesMergeSelect}
                              value={mergeTargetId}
                              onChange={(value) => {
                                setMergeTargetId(value);
                                setPendingConfirm(null);
                              }}
                              isDisabled={!detail.evidenceAvailable || mergeCandidates.length === 0 || busyKey !== null}
                              placeholder={mergeCandidates.length === 0 ? zh.evalIssuesMergeSelect : zh.evalIssuesMergeSelect}
                              options={mergeCandidates.map((candidate) => ({
                                value: candidate.id,
                                label: `${candidate.id} · ${candidate.category}`,
                              }))}
                            />
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="issue-merge-open"
                            isDisabled={!detail.evidenceAvailable || !mergeTargetId || busyKey !== null}
                            onPress={() =>
                              setPendingConfirm({ kind: "merge", issueId: issue.id, otherIssueId: mergeTargetId })
                            }
                          >
                            {zh.evalIssuesMerge}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="issue-split-open"
                            isDisabled={!detail.evidenceAvailable || splitSelection.length === 0 || busyKey !== null}
                            onPress={() =>
                              setPendingConfirm({ kind: "split", issueId: issue.id, signalIds: splitSelection })
                            }
                          >
                            {zh.evalIssuesSplit}
                          </Button>
                        </div>
                        <input
                          data-testid="issue-reason-input"
                          value={reason}
                          onChange={(e) => setReason(e.target.value)}
                          placeholder={zh.evalIssuesReasonPlaceholder}
                          maxLength={300}
                          className="w-full rounded-lg border border-separator bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-accent"
                        />
                        <div className="text-[11px] text-muted">{zh.evalIssuesSplitHint}</div>
                        {pendingConfirm && pendingConfirm.issueId === issue.id && (
                          <div
                            data-testid={`issue-confirm-${pendingConfirm.kind}`}
                            className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs"
                          >
                            <span className="text-foreground">{zh.evalIssuesConfirmTwice}</span>
                            {pendingConfirm.kind === "merge" ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                data-testid="issue-merge-confirm"
                                isDisabled={busyKey !== null}
                                onPress={() => void mergeIssue(issue)}
                              >
                                {zh.evalIssuesMergeConfirm}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                data-testid="issue-split-confirm"
                                isDisabled={busyKey !== null}
                                onPress={() => void splitIssue(issue)}
                              >
                                {zh.evalIssuesSplitConfirm}
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid="issue-confirm-cancel"
                              onPress={() => setPendingConfirm(null)}
                            >
                              {zh.evalIssuesCancel}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                    {detail.links.length > 0 && (
                      <div className="text-[11px] text-muted">
                        {detail.links.map((link) => (
                          <div key={`${link.issueId}:${link.generation}`} data-testid={`issue-link-record-${link.generation}`}>
                            {`#${link.generation} · ${link.trigger} · ${link.status}${link.cycleId ? ` · ${link.cycleId}` : ""}${link.error ? ` · ${link.error}` : ""}`}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>
        );
      })}
      {nextCursor && (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="issues-load-more"
            isDisabled={loadingMore}
            onPress={() => void loadMore()}
          >
            {loadingMore ? zh.evalIssuesLoading : zh.evalIssuesLoadMore}
          </Button>
        </div>
      )}
    </section>
  );
}
