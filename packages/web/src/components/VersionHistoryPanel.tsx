import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Card, Chip } from "@heroui/react";
import { ChevronDown, ChevronUp } from "lucide-react";
import type {
  Release,
  ReleaseDiff,
  ReleasePostCheck,
  ResourceKey,
  ResourceRevisionView,
  ResourceTarget,
  RollbackPreview,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { AlertBox, SelectField } from "./ui";
import { ReleaseToExperienceForm } from "./m8/ReleaseToExperienceForm";

function newRequestId(prefix: string): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `ui-version-${prefix}-${crypto.randomUUID()}`;
  } catch {
    // fall through
  }
  return `ui-version-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function keyId(key: ResourceKey): string {
  return `${key.target}:${key.scenarioId ?? ""}:${key.name}`;
}

function targetLabel(target: ResourceTarget): string {
  switch (target) {
    case "scenario_system_prompt":
      return "场景系统提示词";
    case "scenario_prompt":
      return "场景提示词";
    case "scenario_skill":
      return "场景技能";
    case "global_skill":
      return "全局技能";
    case "global_prompt":
      return "全局提示词";
  }
}

function actionLabel(action: Release["action"]): string {
  switch (action) {
    case "promote":
      return "晋升";
    case "rollback":
      return "回滚";
    case "manual_edit":
      return "手工编辑";
    case "create":
      return "创建";
    case "delete":
      return "删除";
    case "upload":
      return "上传覆盖";
    case "external_adopt":
      return "采纳外部变更";
  }
}

function postCheckView(postCheck: ReleasePostCheck | undefined): { label: string; color: "default" | "accent" | "success" | "warning" | "danger" } | null {
  if (!postCheck) return null;
  switch (postCheck.status) {
    case "waiting_manual":
      return { label: zh.versionRetestWaiting, color: "warning" };
    case "queued":
      return { label: zh.versionRetestPending, color: "warning" };
    case "running":
      return { label: zh.versionRetestRunning, color: "accent" };
    case "failed":
      return { label: zh.versionRetestFailed, color: "danger" };
    case "superseded":
      return { label: zh.versionRetestSuperseded, color: "default" };
    case "completed":
      return postCheck.comparison === "incomparable"
        ? { label: zh.versionIncomparable, color: "warning" }
        : { label: zh.versionRetestCompleted, color: "success" };
  }
}

function formatValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return value.length > 400 ? `${value.slice(0, 400)}…` : value;
  return JSON.stringify(value).slice(0, 400);
}

export function VersionHistoryPanel({
  scenarioId,
  target: fixedTarget,
  compact = false,
  collapsible = false,
  hideWhenEmpty = false,
}: {
  scenarioId?: string;
  target?: ResourceTarget;
  compact?: boolean;
  /** When true the panel starts collapsed and only shows its header until expanded. */
  collapsible?: boolean;
  /** When true the panel renders nothing while there are no version or release records. */
  hideWhenEmpty?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<ResourceRevisionView[]>([]);
  const [releases, setReleases] = useState<Release[]>([]);
  const [targetFilter, setTargetFilter] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [compareChoice, setCompareChoice] = useState<Record<string, string>>({});
  const [diff, setDiff] = useState<{ releaseId: string; diff: ReleaseDiff } | null>(null);
  const [preview, setPreview] = useState<{ releaseId: string; preview: RollbackPreview } | null>(null);
  const [extractReleaseId, setExtractReleaseId] = useState<string | null>(null);

  const effectiveTarget = fixedTarget ?? (targetFilter || undefined);

  const load = useCallback(async () => {
    try {
      const [versionList, releaseList] = await Promise.all([
        api.listEvalVersions({
          ...(scenarioId ? { scenarioId } : {}),
          ...(effectiveTarget ? { target: effectiveTarget } : {}),
        }),
        api.listEvalReleases({
          ...(scenarioId ? { scenarioId } : {}),
          ...(effectiveTarget ? { target: effectiveTarget } : {}),
          limit: 50,
        }),
      ]);
      setVersions(versionList);
      setReleases(releaseList.items);
      setError(null);
    } catch (err) {
      setError(`${zh.versionLoadError}：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [scenarioId, effectiveTarget]);

  useEffect(() => {
    setLoading(true);
    setDiff(null);
    setPreview(null);
    setExtractReleaseId(null);
    void load();
  }, [load]);

  const heads = useMemo(() => versions.filter((version) => version.isHead), [versions]);
  const targetOptions = [
    { value: "", label: zh.versionTargetAll },
    ...(["scenario_system_prompt", "scenario_prompt", "scenario_skill", "global_skill", "global_prompt"] as ResourceTarget[]).map(
      (target) => ({ value: target, label: targetLabel(target) }),
    ),
  ];

  const run = async (key: string, fn: () => Promise<void>, keepPreview = false) => {
    if (busy) return;
    setBusy(key);
    setNotice(null);
    setError(null);
    try {
      await fn();
      if (!keepPreview) await load();
    } catch (err) {
      setError(zh.versionActionError.replace("{message}", err instanceof Error ? err.message : String(err)));
      setPreview(null);
      await load();
    } finally {
      setBusy(null);
    }
  };

  const adopt = (revision: ResourceRevisionView) =>
    run(`adopt:${revision.id}`, async () => {
      await api.adoptExternalEvalVersion({
        requestId: newRequestId("adopt"),
        target: revision.resourceKey.target,
        ...(revision.resourceKey.scenarioId ? { scenarioId: revision.resourceKey.scenarioId } : {}),
        name: revision.resourceKey.name,
      });
      setNotice(zh.versionActionDone);
    });

  const openPreview = (releaseId: string) =>
    run(`preview:${releaseId}`, async () => {
      const next = await api.previewEvalReleaseRollback(releaseId);
      setPreview({ releaseId, preview: next });
      setDiff(null);
    }, true);

  const confirmRollback = (releaseId: string, current: RollbackPreview) =>
    run(`rollback:${releaseId}`, async () => {
      await api.rollbackEvalRelease(releaseId, {
        requestId: newRequestId("rollback"),
        expectedHeadRevisionId: current.currentRevisionId,
        confirmationToken: current.confirmationToken,
      });
      setPreview(null);
      setNotice(zh.versionActionDone);
    });

  const compare = (releaseId: string, against: string) =>
    run(`compare:${releaseId}`, async () => {
      const next = await api.diffEvalRelease(releaseId, against);
      setDiff({ releaseId, diff: next });
      setPreview(null);
    }, true);

  const retryRefresh = (releaseId: string) =>
    run(`refresh:${releaseId}`, async () => {
      await api.retryEvalReleaseRefresh(releaseId);
      setNotice(zh.versionActionDone);
    });

  const manualPostCheck = (releaseId: string) =>
    run(`postcheck:${releaseId}`, async () => {
      await api.requestEvalReleasePostCheck(releaseId);
      setNotice(zh.versionActionDone);
    });

  // Scenario page: stay out of the way when there is nothing to restore yet.
  if (hideWhenEmpty && !error && versions.length === 0 && releases.length === 0) return null;

  const expanded = !collapsible || open || Boolean(error);
  const summary = [
    zh.versionPanelSummaryCurrent.replace("{count}", String(heads.length)),
    zh.versionPanelSummaryReleases.replace("{count}", String(releases.length)),
  ].join(" · ");

  return (
    <Card data-testid="version-panel" className="gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {collapsible ? (
            <button
              type="button"
              data-testid="version-panel-toggle"
              aria-expanded={expanded}
              onClick={() => setOpen((v) => !v)}
              className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-left"
            >
              <span className="text-sm font-semibold text-foreground">{zh.versionPanelTitle}</span>
              <span data-testid="version-panel-summary" className="text-[11px] text-muted">
                {summary}
              </span>
              <span className="ml-auto flex items-center gap-0.5 text-[11px] text-muted transition-colors hover:text-foreground">
                {expanded ? zh.versionPanelCollapse : zh.versionPanelExpand}
                {expanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              </span>
            </button>
          ) : (
            <h3 className="text-sm font-semibold text-foreground">{zh.versionPanelTitle}</h3>
          )}
          {expanded && <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.versionPanelHint}</p>}
        </div>
        {expanded && !fixedTarget && (
          <SelectField
            testId="version-target-filter"
            ariaLabel={zh.versionTargetAll}
            value={targetFilter}
            onChange={setTargetFilter}
            options={targetOptions}
            className="w-44"
          />
        )}
      </div>
      {expanded && (
        <>
      {error && <AlertBox status="danger" testId="version-error">{error}</AlertBox>}
      {notice && <AlertBox status="success" testId="version-notice">{notice}</AlertBox>}
      {loading && <div className="text-xs text-muted">{zh.evalIssuesLoading}</div>}
      {!loading && versions.length === 0 && releases.length === 0 && (
        <div data-testid="version-empty" className="text-xs text-muted">{zh.versionEmpty}</div>
      )}
      {heads.length > 0 && (
        <div className="flex flex-col gap-1.5" data-testid="version-current-section">
          <div className="text-xs font-medium text-foreground">{zh.versionCurrent}</div>
          {heads.map((revision) => (
            <div
              key={revision.id}
              data-testid={`version-current-${revision.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-separator bg-surface-secondary/50 px-2.5 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Chip color="success" variant="soft" size="sm">{zh.versionCurrent}</Chip>
                  <span className="text-foreground">{`${targetLabel(revision.resourceKey.target)} · ${revision.resourceKey.name}`}</span>
                  {revision.resourceKey.scenarioId && <span className="font-mono text-[11px] text-muted">{revision.resourceKey.scenarioId}</span>}
                  <span className="font-mono text-[11px] text-muted">{revision.id}</span>
                  <span className="font-mono text-[10px] text-muted">{revision.contentDigest.slice(0, 10)}</span>
                  {revision.externalChange && (
                    <Chip color="warning" variant="soft" size="sm" data-testid={`version-external-${revision.id}`}>{zh.versionExternalEdit}</Chip>
                  )}
                </div>
              </div>
              {revision.externalChange && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid={`version-adopt-${revision.id}`}
                  isDisabled={busy !== null}
                  onPress={() => void adopt(revision)}
                >
                  {zh.versionAdopt}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {releases.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="version-release-list">
          <div className="text-xs font-medium text-foreground">{zh.versionHistorical}</div>
          {releases.map((release) => {
            const rolledBackBy = releases.find((item) => item.action === "rollback" && item.revertsReleaseId === release.id);
            const postChecks = release.postChecks ?? [];
            const lastPostCheck = postChecks[postChecks.length - 1];
            const pcView = postCheckView(lastPostCheck);
            const sameKeyVersions = release.afterRevisionId
              ? versions.filter(
                  (version) =>
                    keyId(version.resourceKey) === keyId(release.resourceKey) && version.id !== release.afterRevisionId,
                )
              : [];
            const compareOptions = [
              { value: "", label: zh.versionCompareAgainst },
              ...sameKeyVersions.map((version) => ({
                value: version.id,
                label: `${version.id} · ${version.source.kind} · ${version.contentDigest.slice(0, 8)}`,
              })),
            ];
            const chosenCompare = compareChoice[release.id] ?? "";
            const isCurrentHead = Boolean(release.afterRevisionId && heads.some((head) => head.id === release.afterRevisionId));
            return (
              <div
                key={release.id}
                data-testid={`version-release-card-${release.id}`}
                className="flex flex-col gap-2 rounded-xl border border-separator bg-surface px-3 py-2.5 text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Chip color="accent" variant="soft" size="sm">{actionLabel(release.action)}</Chip>
                      <span className="text-foreground">{`${targetLabel(release.resourceKey.target)} · ${release.resourceKey.name}`}</span>
                      {release.resourceKey.scenarioId && <span className="font-mono text-[11px] text-muted">{release.resourceKey.scenarioId}</span>}
                      <span className="font-mono text-[11px] text-muted">{release.id}</span>
                      {isCurrentHead && <Chip color="success" variant="soft" size="sm">{zh.versionCurrent}</Chip>}
                      {rolledBackBy && (
                        <Chip color="warning" variant="soft" size="sm" data-testid={`version-rolled-back-${release.id}`}>
                          {zh.versionRolledBack}
                        </Chip>
                      )}
                      {release.status === "refresh_pending" && (
                        <Chip color="warning" variant="soft" size="sm" data-testid={`version-refresh-pending-${release.id}`}>
                          {zh.versionRefreshPending}
                        </Chip>
                      )}
                      {pcView && (
                        <Chip color={pcView.color} variant="soft" size="sm" data-testid={`version-postcheck-chip-${release.id}`}>
                          {pcView.label}
                        </Chip>
                      )}
                      {release.status === "recovery_required" && (
                        <Chip color="danger" variant="soft" size="sm">待人工恢复</Chip>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted">
                      <span>{new Date(release.createdAt).toLocaleString()}</span>
                      <span>{`${release.beforeRevisionId ?? "—"} → ${release.afterRevisionId ?? "—"}`}</span>
                      {release.proposalId && <span className="font-mono">{release.proposalId}</span>}
                      {release.revertsReleaseId && <span className="font-mono">{`reverts ${release.revertsReleaseId}`}</span>}
                    </div>
                    {lastPostCheck && (
                      <div className="mt-1 text-[11px] text-muted" data-testid={`version-postcheck-detail-${release.id}`}>
                        {`${actionLabel(release.action)} · ${zh.versionPostCheck}：${pcView?.label ?? lastPostCheck.status}${lastPostCheck.comparison ? ` · ${lastPostCheck.comparison}` : ""}${lastPostCheck.runId ? ` · ${lastPostCheck.runId}` : ""}${lastPostCheck.reason ? ` · ${lastPostCheck.reason}` : ""}`}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {sameKeyVersions.length > 0 && (
                      <>
                        <SelectField
                          testId={`version-compare-select-${release.id}`}
                          ariaLabel={zh.versionCompareAgainst}
                          value={chosenCompare}
                          onChange={(value) => setCompareChoice((prev) => ({ ...prev, [release.id]: value }))}
                          options={compareOptions}
                          className="w-56"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`version-compare-button-${release.id}`}
                          isDisabled={!chosenCompare || busy !== null}
                          onPress={() => void compare(release.id, chosenCompare)}
                        >
                          {zh.versionCompare}
                        </Button>
                      </>
                    )}
                    {(release.afterRevisionId || release.beforeSnapshotRef) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`version-restore-button-${release.id}`}
                        isDisabled={busy !== null}
                        onPress={() => void openPreview(release.id)}
                      >
                        {zh.versionRestorePreview}
                      </Button>
                    )}
                    {release.status === "refresh_pending" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`version-refresh-retry-${release.id}`}
                        isDisabled={busy !== null}
                        onPress={() => void retryRefresh(release.id)}
                      >
                        {zh.versionRefreshRetry}
                      </Button>
                    )}
                    {(release.action === "promote" || release.action === "rollback") && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`version-post-check-${release.id}`}
                        isDisabled={busy !== null}
                        onPress={() => void manualPostCheck(release.id)}
                      >
                        {zh.versionPostCheckManual}
                      </Button>
                    )}
                    {(release.status === "committed" || release.status === "refresh_pending") && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`version-to-experience-${release.id}`}
                        aria-expanded={extractReleaseId === release.id}
                        isDisabled={busy !== null}
                        onPress={() => setExtractReleaseId((prev) => (prev === release.id ? null : release.id))}
                      >
                        {zh.m8ReleaseExtract}
                      </Button>
                    )}
                  </div>
                </div>
                {preview && preview.releaseId === release.id && (
                  <div
                    data-testid={`version-restore-preview-${release.id}`}
                    className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-[11px]"
                  >
                    {!preview.preview.recoverable ? (
                      <>
                        <div className="font-medium text-danger">{zh.versionRestoreUnrecoverable}</div>
                        <ul className="list-disc pl-4 text-muted">
                          {preview.preview.unrecoverableReasons.map((reason, index) => (
                            <li key={index}>{reason}</li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <>
                        <div className="text-foreground">
                          {zh.versionRestoreImpact
                            .replace("{scenarios}", preview.preview.impact.affectedScenarios.join(", ") || zh.versionRestoreNone)
                            .replace("{removed}", preview.preview.impact.filesToRemove.join(", ") || zh.versionRestoreNone)
                            .replace("{restored}", preview.preview.impact.filesToRestore.join(", ") || zh.versionRestoreNone)}
                        </div>
                        {preview.preview.impact.whitelistDelta && (
                          <div className="text-muted">
                            {zh.versionWhitelistDelta
                              .replace("{before}", JSON.stringify(preview.preview.impact.whitelistDelta.before))
                              .replace("{after}", JSON.stringify(preview.preview.impact.whitelistDelta.after))}
                          </div>
                        )}
                        <div className="text-muted">{zh.versionApprovalNote}</div>
                      </>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        data-testid={`version-restore-confirm-${release.id}`}
                        isDisabled={!preview.preview.recoverable || busy !== null}
                        onPress={() => void confirmRollback(release.id, preview.preview)}
                      >
                        {zh.versionRestoreConfirm}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`version-restore-cancel-${release.id}`}
                        onPress={() => setPreview(null)}
                      >
                        {zh.versionRestoreCancel}
                      </Button>
                    </div>
                  </div>
                )}
                {extractReleaseId === release.id && (
                  <ReleaseToExperienceForm
                    key={release.id}
                    release={release}
                    onClose={() => setExtractReleaseId(null)}
                  />
                )}
                {diff && diff.releaseId === release.id && (
                  <div data-testid={`version-diff-${release.id}`} className="flex flex-col gap-1.5 rounded-lg border border-separator bg-surface-secondary/40 px-2.5 py-2 text-[11px]">
                    <div className="font-medium text-foreground">{zh.versionDiffTitle}</div>
                    {!diff.diff.comparable ? (
                      <div className="text-warning-soft-foreground">{diff.diff.reason ?? zh.versionDiffIncomparable}</div>
                    ) : diff.diff.changes.length === 0 ? (
                      <div className="text-muted">{zh.versionDiffNone}</div>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {diff.diff.changes.map((change, index) => (
                          <li key={`${change.path}-${index}`} className="rounded bg-surface px-2 py-1 font-mono text-[10px] text-muted">
                            <span className="text-foreground">{change.path}</span>
                            {`：${formatValue(change.before)} → ${formatValue(change.after)}`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {diff.diff.comparable && (
                      <div className="text-muted">
                        {`${zh.versionRestoreImpact
                          .replace("{scenarios}", diff.diff.impact.affectedScenarios.join(", ") || zh.versionRestoreNone)
                          .replace("{removed}", diff.diff.impact.filesRemoved.join(", ") || zh.versionRestoreNone)
                          .replace("{restored}", [...diff.diff.impact.filesAdded, ...diff.diff.impact.filesChanged].join(", ") || zh.versionRestoreNone)}`}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!compact && <div className="text-[10px] text-muted">{zh.versionStatFooter}</div>}
        </>
      )}
    </Card>
  );
}
