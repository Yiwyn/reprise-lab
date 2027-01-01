import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@heroui/react";
import type {
  CalibrationLabel,
  ExperienceAction,
  ExperienceDetailView,
  ExperienceVersionSummary,
  ExperienceVersionView,
} from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { LoadingState } from "../ui";
import { EmptyState, M8ErrorAlert, SectionHeading, StatusChip } from "./M8Ui";
import { PairResultCard } from "./PairResultCard";
import { ExperienceDraftForm, type ReviseDraftContext } from "./ExperienceDraftForm";
import { ExperiencePreviewPanel } from "./ExperiencePreviewPanel";
import { ExperienceCalibratePanel } from "./ExperienceCalibratePanel";
import { ExperimentPanel } from "./ExperimentPanel";
import { ExperienceLifecyclePanel, ExperienceReviewPanel } from "./ExperienceDecisionPanels";
import { ExperiencePurgePanel } from "./ExperiencePurgePanel";
import {
  calibrationPassed,
  calibrationLabelText,
  countIndependentEventFamilies,
  describeBlockedReason,
  evidenceKindLabel,
  evidenceRoleLabel,
  evidenceStatusLabel,
  evidenceStatusTone,
  excludedIntentLabel,
  experienceActionBlockedReason,
  experienceFamilyLabel,
  experienceStatusView,
  experienceVersionStateLabel,
  experienceVersionStateTone,
  formatDiffValue,
  formatTimestamp,
  newRequestId,
  pickInspectedVersion,
  pickReviewTargetVersion,
} from "./helpers";

type PanelKey = "revise" | "calibrate" | "preview" | "experiment" | "review" | "lifecycle" | "purge" | "counter";

export function ExperienceDetailPanel({
  detail,
  onDetailRefresh,
  onNotice,
  onClose,
}: {
  detail: ExperienceDetailView;
  onDetailRefresh: () => Promise<ExperienceDetailView | null>;
  onNotice: (message: string) => void;
  onClose: () => void;
}) {
  const experienceId = detail.experience.id;
  const summary = detail.summary;
  const statusView = experienceStatusView(summary);
  const defaultInspected = pickInspectedVersion(detail);
  const [inspectedVersionId, setInspectedVersionId] = useState<string | null>(null);
  const [versionViews, setVersionViews] = useState<Record<string, ExperienceVersionView>>({});
  const [versionLoading, setVersionLoading] = useState(false);
  const [versionError, setVersionError] = useState<unknown>(null);
  const [panel, setPanel] = useState<PanelKey | null>(null);
  const [stopFirstError, setStopFirstError] = useState<unknown>(null);
  const versionTokenRef = useRef(0);
  const [versionEpoch, setVersionEpoch] = useState(0);

  // Reset transient UI when switching to another experience.
  useEffect(() => {
    setInspectedVersionId(null);
    setVersionViews({});
    setVersionError(null);
    setPanel(null);
    setStopFirstError(null);
  }, [experienceId]);

  // Card revision changed (action done) — cached version views (review/evidence status) may be stale.
  useEffect(() => {
    setVersionViews({});
    setVersionEpoch((n) => n + 1);
  }, [detail.experience.revision]);

  useEffect(() => {
    if (!inspectedVersionId) return;
    let cancelled = false;
    const token = ++versionTokenRef.current;
    setVersionLoading(true);
    setVersionError(null);
    api
      .getExperienceVersion(experienceId, inspectedVersionId)
      .then((view) => {
        if (cancelled || versionTokenRef.current !== token) return;
        setVersionViews((prev) => ({ ...prev, [inspectedVersionId]: view }));
      })
      .catch((err) => {
        if (cancelled || versionTokenRef.current !== token) return;
        setVersionError(err);
      })
      .finally(() => {
        if (!cancelled && versionTokenRef.current === token) setVersionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [experienceId, inspectedVersionId, versionEpoch]);

  const inspectedView: ExperienceVersionView | null = inspectedVersionId
    ? (versionViews[inspectedVersionId] ?? null)
    : defaultInspected;
  const inspectedVersionIdResolved = inspectedView?.version.versionId ?? defaultInspected?.version.versionId ?? null;
  const body = inspectedView?.version.body ?? null;
  const matchSpec = inspectedView?.version.matchSpec ?? null;
  const reviewTargetView = pickReviewTargetVersion(detail);
  const reviewTarget = reviewTargetView
    ? { versionId: reviewTargetView.version.versionId, digest: reviewTargetView.version.digest }
    : null;
  const calibrateTarget = detail.workingVersion ?? detail.activeVersion ?? null;
  const previewTarget = detail.workingVersion ?? detail.activeVersion ?? null;
  const experimentTarget = detail.workingVersion ?? detail.activeVersion ?? null;
  const activeView = detail.activeVersion;
  const reviseSource = detail.workingVersion ?? detail.activeVersion ?? null;

  const refresh = useCallback(async () => {
    await onDetailRefresh();
  }, [onDetailRefresh]);

  const handleDone = useCallback(
    async (message: string) => {
      onNotice(message);
      await onDetailRefresh();
    },
    [onDetailRefresh, onNotice],
  );

  const stopFirst = useCallback(async (): Promise<boolean> => {
    if (!activeView) return false;
    try {
      await api.decideExperience(experienceId, "pause", {
        requestId: newRequestId("exp-pause"),
        expectedRevision: detail.experience.revision,
        versionId: activeView.version.versionId,
        digest: activeView.version.digest,
      });
      setStopFirstError(null);
      onNotice(zh.m8PauseDone);
      await onDetailRefresh();
      return true;
    } catch (err) {
      setStopFirstError(err);
      throw err;
    }
  }, [activeView, detail.experience.revision, experienceId, onDetailRefresh, onNotice]);

  const togglePanel = (key: PanelKey) => {
    setPanel((prev) => (prev === key ? null : key));
  };

  const actionBlocked = (action: ExperienceAction): string | null => experienceActionBlockedReason(detail, action);
  const allowedLabel = detail.allowedActions.length > 0 ? detail.allowedActions.join("、") : zh.m8None;

  const renderActionButton = (
    key: PanelKey,
    label: string,
    allowed: boolean,
    blocked: string | null,
    extra?: { testId?: string; note?: string },
  ) => {
    const active = panel === key;
    return (
      <div key={key} className="flex flex-col gap-1">
        <Button
          type="button"
          size="sm"
          variant={active ? "primary" : "outline"}
          data-testid={extra?.testId ?? `experience-action-${key}`}
          aria-expanded={active}
          aria-pressed={active}
          isDisabled={!allowed}
          onPress={() => togglePanel(key)}
        >
          {label}
        </Button>
        {!allowed && blocked && (
          <span
            data-testid={`experience-action-blocked-${key}`}
            className="max-w-44 text-[10px] leading-snug text-warning-soft-foreground"
          >
            {zh.m8ExpActionBlocked.replace("{reason}", blocked)}
          </span>
        )}
        {extra?.note && <span className="max-w-44 text-[10px] leading-snug text-muted">{extra.note}</span>}
      </div>
    );
  };

  const reviseCtx: ReviseDraftContext | null = reviseSource
    ? {
        experienceId,
        expectedRevision: detail.experience.revision,
        parent: {
          versionId: reviseSource.version.versionId,
          digest: reviseSource.version.digest,
          body: reviseSource.version.body,
          matchSpec: reviseSource.version.matchSpec,
          evidenceRefs: reviseSource.version.evidenceRefs,
          expiresAt: reviseSource.version.expiresAt,
        },
        activeInUse: Boolean(detail.activeVersion && detail.summary.active?.state === "active"),
        canStopFirst: detail.allowedActions.includes("pause") && Boolean(detail.activeVersion),
      }
    : null;

  const counterexamples = inspectedView?.sourceSummaries.filter((s) => s.role === "counterexample") ?? [];
  const excludedReplay = inspectedView?.calibration?.replay.filter((item) => item.expected === "exclude" || !item.passed) ?? [];
  const eventFamilies = inspectedView ? countIndependentEventFamilies(inspectedView.sourceSummaries) : 0;

  const renderVersionRow = (row: ExperienceVersionSummary, roleLabel?: string) => {
    const selected = inspectedVersionIdResolved === row.versionId;
    return (
      <button
        key={row.versionId}
        type="button"
        data-testid="experience-version"
        data-version-id={row.versionId}
        data-state={row.state}
        aria-pressed={selected}
        onClick={() => setInspectedVersionId(row.versionId)}
        className={`flex flex-col gap-1 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
          selected ? "border-accent bg-accent-soft/40" : "border-separator bg-surface hover:bg-surface-secondary/40"
        }`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {roleLabel && <StatusChip label={roleLabel} tone="default" />}
          <span className="font-mono text-foreground">{row.versionId}</span>
          <StatusChip label={experienceVersionStateLabel(row.state)} tone={experienceVersionStateTone(row.state)} />
          {row.versionId === detail.summary.active?.versionId && <StatusChip label={zh.m8ExpActiveVersion} tone="success" />}
          {row.versionId === detail.summary.working?.versionId && row.versionId !== detail.summary.active?.versionId && (
            <StatusChip label={zh.m8ExpWorkingVersion} tone="accent" />
          )}
          {selected && <StatusChip label={zh.m8ExpVersionSelected} tone="accent" />}
        </div>
        <div className="break-words text-foreground">{row.title}</div>
        <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-muted">
          <span>{formatTimestamp(row.createdAt)}</span>
          <span>{`${zh.m8ExpEvidenceCount.replace("{count}", String(row.evidenceCount))}`}</span>
          <span>{zh.m8ExpIndependentFamilies.replace("{count}", String(row.independentEventFamilies))}</span>
          <span>{row.hasCounterexample ? zh.m8ExpHasCounterexample : zh.m8ExpNoCounterexample}</span>
          {row.calibrationRef && <span className="font-mono">{row.calibrationRef}</span>}
          {row.experimentRef && <span className="font-mono">{row.experimentRef}</span>}
          {row.reviewerRef && <span>{row.reviewerRef}</span>}
          {row.reasonCodes.length > 0 && <span>{row.reasonCodes.join("、")}</span>}
        </div>
      </button>
    );
  };

  return (
    <section
      data-testid="experience-detail"
      data-experience-id={experienceId}
      aria-label={body?.title ?? detail.experience.methodKey}
      className="flex flex-col gap-4 rounded-2xl border border-separator bg-surface p-4 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span data-testid="experience-status" className="text-sm font-semibold text-foreground">
              {body?.title ?? detail.experience.methodKey}
            </span>
            <StatusChip testId="experience-status-chip" label={statusView.label} tone={statusView.tone} />
            <StatusChip label={`${zh.m8ExpPolicyMode}：${summary.policyMode}`} tone="default" />
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
            <span className="font-mono">{detail.experience.id}</span>
            <span className="font-mono">{detail.experience.methodKey}</span>
            <span>{`${zh.m8ExpFamily}：${experienceFamilyLabel(detail.experience.family)}`}</span>
            <span>{`${zh.m8ExpScenario}：${detail.experience.scenarioId}`}</span>
            <span className="font-mono">{`${zh.m8ExpGeneration} ${detail.experience.scenarioGeneration}`}</span>
            <span>{`${zh.m8ExpRevision} r${detail.experience.revision}`}</span>
            {inspectedVersionIdResolved && (
              <span data-testid="experience-inspected-version" className="font-mono">
                {`${zh.m8ExpVersionSelected} ${inspectedVersionIdResolved}`}
              </span>
            )}
          </div>
        </div>
        <Button type="button" size="sm" variant="ghost" data-testid="experience-detail-close" onPress={onClose}>
          {zh.m8Close}
        </Button>
      </div>

      {(detail.activeVersion || detail.workingVersion) && (
        <div className="flex flex-wrap gap-2 text-[11px]">
          {detail.activeVersion && (
            <span className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-separator bg-surface-secondary/40 px-2 py-1">
              <span className="text-muted">{`${zh.m8ExpActiveRow}：`}</span>
              <span className="font-mono text-foreground">{detail.activeVersion.version.versionId}</span>
              <StatusChip
                label={experienceVersionStateLabel(detail.activeVersion.review.state)}
                tone={experienceVersionStateTone(detail.activeVersion.review.state)}
              />
            </span>
          )}
          {detail.workingVersion && detail.workingVersion.version.versionId !== detail.activeVersion?.version.versionId && (
            <span className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-separator bg-surface-secondary/40 px-2 py-1">
              <span className="text-muted">{`${zh.m8ExpWorkingRow}：`}</span>
              <span className="font-mono text-foreground">{detail.workingVersion.version.versionId}</span>
              <StatusChip
                label={experienceVersionStateLabel(detail.workingVersion.review.state)}
                tone={experienceVersionStateTone(detail.workingVersion.review.state)}
              />
            </span>
          )}
        </div>
      )}

      {versionError !== null && <M8ErrorAlert err={versionError} testId="experience-version-error" />}
      {versionLoading && <LoadingState label={zh.m8Loading} className="py-2" />}

      {!inspectedView && !versionLoading && (
        <EmptyState testId="experience-no-version" title={zh.m8ExpUnknownVersion} hint={zh.m8ExpNoResults} />
      )}

      {inspectedView && body && matchSpec && (
        <>
          {/* 1. 解决什么 */}
          <section data-testid="experience-section-what" className="flex flex-col gap-1.5">
            <SectionHeading testId="experience-section-what-heading">{`1 · ${zh.m8ExpSecWhat}`}</SectionHeading>
            <div className="text-sm font-medium text-foreground" data-testid="experience-body-title">
              {body.title}
            </div>
            <div className="text-foreground">
              <span className="text-muted">{`${zh.m8ExpWhen}：`}</span>
              {body.when}
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <StatusChip label={experienceFamilyLabel(detail.experience.family)} tone="accent" />
              <StatusChip
                label={`${zh.m8ExpExpiresAt}：${inspectedView.version.expiresAt ? formatTimestamp(inspectedView.version.expiresAt) : zh.m8ExpNoExpiry}`}
                tone={
                  inspectedView.version.expiresAt !== null && inspectedView.version.expiresAt <= Date.now() ? "danger" : "default"
                }
              />
              <span className="font-mono text-muted" data-testid="experience-version-meta">
                {`${inspectedView.version.versionId} · ${inspectedView.version.digest.slice(0, 12)}…`}
              </span>
            </div>
          </section>

          {/* 2. 什么时候不要用 */}
          <section data-testid="experience-section-avoid" className="flex flex-col gap-1.5">
            <SectionHeading>{`2 · ${zh.m8ExpSecAvoid}`}</SectionHeading>
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpLimits}</div>
              <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4 text-foreground">
                {body.limits.map((limit, index) => (
                  <li key={index} className="break-words">
                    {limit}
                  </li>
                ))}
              </ul>
            </div>
            {matchSpec.excludedIntents.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-muted">{`${zh.m8ExpExcludedIntents}：`}</span>
                {matchSpec.excludedIntents.map((intent) => (
                  <StatusChip key={intent} label={`${excludedIntentLabel(intent)}（${intent}）`} tone="warning" />
                ))}
              </div>
            )}
            {matchSpec.requiredCapabilities.length > 0 && (
              <div className="text-[11px] text-muted">
                {`${zh.m8ExpRequiredCapabilities}：`}
                {matchSpec.requiredCapabilities.join("、")}
              </div>
            )}
          </section>

          {/* 3. 方法正文 */}
          <section data-testid="experience-section-method" className="flex flex-col gap-1.5">
            <SectionHeading>{`3 · ${zh.m8ExpSecMethod}`}</SectionHeading>
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpMethodList}</div>
              <ol className="mt-1 flex list-decimal flex-col gap-0.5 pl-4 text-foreground">
                {body.method.map((step, index) => (
                  <li key={index} className="break-words">
                    {step}
                  </li>
                ))}
              </ol>
            </div>
            <div className="text-foreground">
              <span className="text-muted">{`${zh.m8ExpVerify}：`}</span>
              {body.verify}
            </div>
            <details data-testid="experience-matchspec" className="rounded-lg bg-surface-secondary/40 px-2.5 py-2 text-[11px]">
              <summary className="cursor-pointer select-none font-medium text-muted">{zh.m8ExpMatchSpec}</summary>
              <div className="mt-2 flex flex-col gap-1.5 text-foreground">
                <div>
                  <span className="text-muted">{`${zh.m8ExpTaskKinds}：`}</span>
                  {matchSpec.taskKinds.map((kind) => experienceFamilyLabel(kind)).join("、")}
                </div>
                <div>
                  <span className="text-muted">{`${zh.m8ExpRequiredGroups}：`}</span>
                  {matchSpec.requiredGroups.map((group) => group.join(" / ")).join("；")}
                </div>
                {matchSpec.supportingTerms.length > 0 && (
                  <div>
                    <span className="text-muted">{`${zh.m8ExpSupportingTerms}：`}</span>
                    {matchSpec.supportingTerms.join("、")}
                  </div>
                )}
                {(matchSpec.objectTerms ?? []).length > 0 && (
                  <div>
                    <span className="text-muted">{`${zh.m8ExpObjectTerms}：`}</span>
                    {(matchSpec.objectTerms ?? []).join("、")}
                  </div>
                )}
              </div>
            </details>
          </section>

          {/* 4. 为什么可信 */}
          <section data-testid="experience-section-trust" className="flex flex-col gap-2">
            <SectionHeading>{`4 · ${zh.m8ExpSecTrust}`}</SectionHeading>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusChip label={zh.m8ExpEvidenceCount.replace("{count}", String(inspectedView.sourceSummaries.length))} tone="default" />
              <StatusChip
                testId="experience-independent-families"
                label={zh.m8ExpIndependentFamilies.replace("{count}", String(eventFamilies))}
                tone={eventFamilies >= 2 ? "success" : eventFamilies === 1 ? "warning" : "default"}
              />
              <StatusChip
                label={inspectedView.sourceSummaries.some((s) => s.role === "counterexample") ? zh.m8ExpHasCounterexample : zh.m8ExpNoCounterexample}
                tone={inspectedView.sourceSummaries.some((s) => s.role === "counterexample") ? "success" : "warning"}
              />
            </div>
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpEvidence}</div>
              {inspectedView.sourceSummaries.length === 0 ? (
                <div className="mt-1 text-muted">{zh.m8ExpEvidenceEmpty}</div>
              ) : (
                <ul className="mt-1 flex flex-col gap-1.5">
                  {inspectedView.sourceSummaries.map((src, index) => (
                    <li
                      key={`${src.kind}-${src.id}-${index}`}
                      data-testid="experience-evidence-item"
                      data-status={src.status}
                      className="flex flex-col gap-0.5 rounded-lg border border-separator bg-surface px-2.5 py-1.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusChip label={evidenceKindLabel(src.kind)} tone="default" />
                        <StatusChip label={evidenceRoleLabel(src.role)} tone={src.role === "counterexample" ? "warning" : "default"} />
                        <StatusChip
                          testId="experience-evidence-status"
                          label={evidenceStatusLabel(src.status)}
                          tone={evidenceStatusTone(src.status)}
                        />
                        <span className="font-mono text-[11px] text-foreground">{src.id}</span>
                        <span className="font-mono text-[10px] text-muted">{`@${src.revision}`}</span>
                      </div>
                      <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-muted">
                        <span>{`${zh.m8DraftEvidenceEventFamily} ${src.eventFamilyId}`}</span>
                        <span>{`${zh.m8DraftEvidenceScopeRef} ${src.scopeRef}`}</span>
                        <span>{`${zh.m8ExpEvidenceStatusVerified} ${formatTimestamp(src.verifiedAt)}`}</span>
                        {src.grantRef && <span className="font-mono">{src.grantRef}</span>}
                        {src.statusReason && <span className="text-warning-soft-foreground">{src.statusReason}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div data-testid="experience-calibration-view">
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpCalibration}</div>
              {!inspectedView.calibration ? (
                <div className="mt-1 text-muted">{zh.m8ExpCalibrationNone}</div>
              ) : (
                <div className="mt-1 flex flex-col gap-1.5 rounded-lg border border-separator bg-surface p-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusChip
                      label={calibrationPassed(inspectedView.calibration) ? zh.m8ExpCalibrationPass : zh.m8ExpCalibrationFail}
                      tone={calibrationPassed(inspectedView.calibration) ? "success" : "danger"}
                    />
                    <StatusChip
                      label={`${zh.m8CalStructure}：${inspectedView.calibration.structureAllowed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed}`}
                      tone={inspectedView.calibration.structureAllowed ? "success" : "warning"}
                    />
                    <StatusChip
                      label={`${zh.m8CalComplete}：${inspectedView.calibration.complete ? zh.m8CalStatusPassed : zh.m8CalStatusFailed}`}
                      tone={inspectedView.calibration.complete ? "success" : "warning"}
                    />
                    {inspectedView.calibration.calibrationRef && (
                      <span className="font-mono text-[10px] text-muted">{inspectedView.calibration.calibrationRef}</span>
                    )}
                  </div>
                  {inspectedView.calibration.reasonCodes.length > 0 && (
                    <div className="text-[11px] text-warning-soft-foreground">
                      {zh.m8ExpCalibrationReasonCodes.replace("{codes}", inspectedView.calibration.reasonCodes.join("、"))}
                    </div>
                  )}
                  {inspectedView.calibration.missing.length > 0 && (
                    <div className="text-[11px] text-warning-soft-foreground">
                      {zh.m8ExpCalibrationMissing.replace(
                        "{missing}",
                        inspectedView.calibration.missing.map((m) => calibrationLabelText(m as CalibrationLabel)).join("、"),
                      )}
                    </div>
                  )}
                  <ul className="flex flex-col gap-1 text-[11px]">
                    {inspectedView.calibration.checks.map((check) => (
                      <li key={check.name} className="flex flex-wrap items-center gap-1.5">
                        <StatusChip label={check.passed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed} tone={check.passed ? "success" : "danger"} />
                        <span className="font-mono text-foreground">{check.name}</span>
                        {check.reasonCode && <span className="text-muted">{check.reasonCode}</span>}
                        <span className="text-muted">{check.detail}</span>
                      </li>
                    ))}
                  </ul>
                  {inspectedView.calibration.replay.length > 0 && (
                    <div>
                      <div className="text-[11px] font-medium text-muted">{zh.m8ExpCalibrationReplay}</div>
                      <ul className="mt-1 flex flex-col gap-1 text-[11px]">
                        {inspectedView.calibration.replay.map((item) => (
                          <li key={item.sampleId} className="flex flex-wrap items-center gap-1.5">
                            <StatusChip label={item.passed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed} tone={item.passed ? "success" : "danger"} />
                            <span className="text-foreground">{item.sampleId}</span>
                            <span className="text-muted">
                              {`${zh.m8ExpMatchExpected} ${item.expected} · ${zh.m8ExpMatchActual} ${item.actual} · ${item.reason}`}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
            {detail.feedbackConflicts && (
              <div
                data-testid="experience-feedback-conflicts"
                className="rounded-lg border border-warning/40 bg-warning/5 px-2.5 py-1.5 text-[11px] text-warning-soft-foreground"
              >
                {zh.m8ExpFeedbackConflictsDetail
                  .replace("{runs}", String(detail.feedbackConflicts.distinctRuns))
                  .replace("{reasons}", detail.feedbackConflicts.reasonCodes.join("、"))}
              </div>
            )}
          </section>

          {/* 5. 相比不用是否改善 */}
          <section data-testid="experience-section-pair" className="flex flex-col gap-1.5">
            <SectionHeading>{`5 · ${zh.m8ExpSecPair}`}</SectionHeading>
            {inspectedView.receipt ? (
              <PairResultCard receipt={inspectedView.receipt} />
            ) : (
              <div className="text-muted" data-testid="experience-pair-empty">
                {zh.m8ExpPairEmpty}
              </div>
            )}
          </section>

          {/* 6. 变更影响 */}
          <section data-testid="experience-section-impact" className="flex flex-col gap-2">
            <SectionHeading>{`6 · ${zh.m8ExpSecImpact}`}</SectionHeading>
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpVersionHistory}</div>
              {detail.versions.length === 0 ? (
                <div className="mt-1 text-muted">{zh.m8ExpUnknownVersion}</div>
              ) : (
                <div className="mt-1 flex flex-col gap-1.5">
                  {detail.versions.map((row) =>
                    renderVersionRow(
                      row,
                      row.versionId === detail.summary.active?.versionId
                        ? zh.m8ExpActiveRow
                        : row.versionId === detail.summary.working?.versionId
                          ? zh.m8ExpWorkingRow
                          : undefined,
                    ),
                  )}
                </div>
              )}
            </div>
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpVersionDiff}</div>
              {!inspectedView.version.parentVersionId ? (
                <div className="mt-1 text-muted">{zh.m8ExpVersionRoot}</div>
              ) : inspectedView.diffFromParent.length === 0 ? (
                <div className="mt-1 text-muted">{zh.m8ExpNoVersionDiff}</div>
              ) : (
                <ul className="mt-1 flex flex-col gap-1">
                  {inspectedView.diffFromParent.map((change, index) => (
                    <li key={`${change.field}-${index}`} className="rounded-lg bg-surface-secondary/50 px-2 py-1 font-mono text-[10px] text-muted">
                      <span className="text-foreground">{change.field}</span>
                      {`：${formatDiffValue(change.before)} → ${formatDiffValue(change.after)}`}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="text-[11px] text-muted">
              <div className="font-medium text-foreground">{zh.m8ExpChangeImpactNotes}</div>
              <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4">
                <li>{zh.m8ExpImpactRevise}</li>
                <li>{zh.m8ExpImpactPause}</li>
                <li>{zh.m8ExpImpactRevoke}</li>
                <li>{zh.m8ExpImpactPurge}</li>
                <li>{zh.m8ExpImpactApprove}</li>
              </ul>
            </div>
          </section>

          {/* 7. 操作 */}
          <section data-testid="experience-section-actions" className="flex flex-col gap-2">
            <SectionHeading>{`7 · ${zh.m8ExpSecActions}`}</SectionHeading>
            <div data-testid="experience-blocked-reasons" className="flex flex-col gap-1">
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpBlockedReasons}</div>
              {detail.blockedReasons.length === 0 ? (
                <div className="text-[11px] text-muted" data-testid="experience-allowed-actions">
                  {`${zh.m8ExpAllowedActions}：${allowedLabel}`}
                </div>
              ) : (
                <ul className="flex flex-col gap-1">
                  {detail.blockedReasons.map((reason, index) => (
                    <li
                      key={`${reason.code}-${index}`}
                      data-testid="experience-reason"
                      data-reason={reason.code}
                      className="flex flex-wrap items-center gap-1.5 rounded-lg border border-warning/40 bg-warning/5 px-2.5 py-1.5 text-[11px]"
                    >
                      <span className="font-mono text-warning-soft-foreground">{reason.code}</span>
                      <span className="break-words text-foreground">{describeBlockedReason(reason)}</span>
                      <span className="text-[10px] text-muted">{`${zh.m8ExpAllowedActions}：${allowedLabel}`}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-wrap items-start gap-2">
              {renderActionButton(
                "calibrate",
                zh.m8ExpActionCalibrate,
                detail.allowedActions.includes("calibrate") && Boolean(calibrateTarget),
                actionBlocked("calibrate"),
              )}
              {renderActionButton(
                "counter",
                zh.m8CounterToggle,
                true,
                null,
              )}
              {renderActionButton(
                "preview",
                zh.m8ExpActionPreview,
                detail.allowedActions.includes("preview") && Boolean(previewTarget),
                actionBlocked("preview"),
                { note: zh.m8PreviewHint },
              )}
              {renderActionButton(
                "experiment",
                zh.m8ExpActionStartExperiment,
                detail.allowedActions.includes("start_experiment") && Boolean(experimentTarget),
                actionBlocked("start_experiment"),
                { note: zh.m8ExpFormTitle },
              )}
              {renderActionButton(
                "review",
                zh.m8ReviewTitle,
                (detail.allowedActions.includes("approve") || detail.allowedActions.includes("reject")) && Boolean(reviewTargetView),
                actionBlocked("approve") ?? actionBlocked("reject"),
              )}
              {renderActionButton(
                "lifecycle",
                `${zh.m8ExpActionPause} / ${zh.m8ExpActionResume} / ${zh.m8ExpActionRevoke}`,
                detail.allowedActions.includes("pause") ||
                  detail.allowedActions.includes("resume") ||
                  detail.allowedActions.includes("revoke"),
                actionBlocked("pause") ?? actionBlocked("revoke"),
              )}
              {renderActionButton(
                "revise",
                zh.m8ExpActionRevise,
                detail.allowedActions.includes("revise") && Boolean(reviseSource),
                actionBlocked("revise"),
              )}
              {renderActionButton(
                "purge",
                zh.m8ExpActionPurge,
                detail.allowedActions.includes("purge"),
                actionBlocked("purge"),
              )}
            </div>

            {stopFirstError !== null && <M8ErrorAlert err={stopFirstError} testId="experience-stop-first-error" />}

            {panel === "revise" && reviseCtx && (
              <ExperienceDraftForm
                scenarios={[]}
                revise={reviseCtx}
                onCreated={async (result) => {
                  setPanel(null);
                  onNotice(zh.m8DraftRevised.replace("{versionId}", result.versionId));
                  await onDetailRefresh();
                  setInspectedVersionId(result.versionId);
                }}
                onCancel={() => setPanel(null)}
                onStopFirst={stopFirst}
              />
            )}
            {panel === "calibrate" && calibrateTarget && (
              <ExperienceCalibratePanel
                experienceId={experienceId}
                versionId={calibrateTarget.version.versionId}
                digest={calibrateTarget.version.digest}
                onCalibrated={refresh}
              />
            )}
            {panel === "preview" && previewTarget && (
              <ExperiencePreviewPanel experienceId={experienceId} versionId={previewTarget.version.versionId} />
            )}
            {panel === "counter" && (
              <div data-testid="experience-counter-panel" className="flex flex-col gap-2 rounded-xl border border-separator bg-surface-secondary/40 p-3">
                <div>
                  <h4 className="text-xs font-semibold text-foreground">{zh.m8CounterTitle}</h4>
                  <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8CounterHint}</p>
                </div>
                {counterexamples.length === 0 && excludedReplay.length === 0 && (
                  <div className="text-xs text-muted">{zh.m8CounterEmpty}</div>
                )}
                {counterexamples.length > 0 && (
                  <div>
                    <div className="text-[11px] font-medium text-muted">{zh.m8CounterEvidence}</div>
                    <ul className="mt-1 flex flex-col gap-1">
                      {counterexamples.map((src, index) => (
                        <li key={`${src.id}-${index}`} className="flex flex-wrap items-center gap-1.5 rounded bg-surface px-2 py-1 text-[11px]">
                          <StatusChip label={evidenceStatusLabel(src.status)} tone={evidenceStatusTone(src.status)} />
                          <span className="font-mono text-foreground">{src.id}</span>
                          <span className="text-muted">{`${src.eventFamilyId} · ${src.scopeRef}`}</span>
                          {src.statusReason && <span className="text-warning-soft-foreground">{src.statusReason}</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {excludedReplay.length > 0 && (
                  <div>
                    <div className="text-[11px] font-medium text-muted">{zh.m8CounterSamples}</div>
                    <ul className="mt-1 flex flex-col gap-1">
                      {excludedReplay.map((item) => (
                        <li key={item.sampleId} className="flex flex-wrap items-center gap-1.5 rounded bg-surface px-2 py-1 text-[11px]">
                          <StatusChip label={item.passed ? zh.m8CalStatusPassed : zh.m8CounterFailed} tone={item.passed ? "success" : "danger"} />
                          <span className="text-foreground">{item.sampleId}</span>
                          <span className="text-muted">{`${zh.m8ExpMatchExpected} ${item.expected} · ${zh.m8ExpMatchActual} ${item.actual} · ${item.reason}`}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
            {panel === "experiment" && experimentTarget && (
              <ExperimentPanel
                experienceId={experienceId}
                versionId={experimentTarget.version.versionId}
                digest={experimentTarget.version.digest}
                allowed={detail.allowedActions.includes("start_experiment")}
                blockedReason={actionBlocked("start_experiment")}
                onDetailRefresh={async () => {
                  await onDetailRefresh();
                }}
              />
            )}
            {panel === "review" && (
              <ExperienceReviewPanel
                detail={detail}
                target={reviewTarget}
                onDecided={handleDone}
                onRefreshDetail={async () => {
                  await onDetailRefresh();
                }}
              />
            )}
            {panel === "lifecycle" && (
              <ExperienceLifecyclePanel
                detail={detail}
                onDone={handleDone}
                onRefreshDetail={async () => {
                  await onDetailRefresh();
                }}
              />
            )}
            {panel === "purge" && (
              <ExperiencePurgePanel
                experienceId={experienceId}
                allowed={detail.allowedActions.includes("purge")}
                blockedReason={actionBlocked("purge")}
                onComplete={async (message) => {
                  onNotice(message);
                  await onDetailRefresh();
                }}
              />
            )}
          </section>
        </>
      )}

    </section>
  );
}
