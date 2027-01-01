import { useState } from "react";
import { Button, Input, TextArea } from "@heroui/react";
import type { ExperienceDetailView } from "@reprise-lab/protocol";
import { api, apiErrorInfo } from "../../api";
import { zh } from "../../i18n/zh";
import { AlertBox, CheckboxField } from "../ui";
import { Field, M8ErrorAlert, StatusChip, useStableRequestId } from "./M8Ui";

export interface DecisionTarget {
  versionId: string;
  digest: string;
}

function ReviewErrorBanner({ err, special }: { err: unknown; special: string | null }) {
  if (special) {
    return (
      <AlertBox status="warning" testId="experience-review-dependency">
        {special}
      </AlertBox>
    );
  }
  return <M8ErrorAlert err={err} testId="experience-review-error" />;
}

/** 独立复核 / 人工批准 / 拒绝. Sends the exact versionId + digest + expectedRevision + experimentRef. */
export function ExperienceReviewPanel({
  detail,
  target,
  onDecided,
  onRefreshDetail,
}: {
  detail: ExperienceDetailView;
  target: DecisionTarget | null;
  onDecided: (notice: string) => void | Promise<void>;
  onRefreshDetail: () => Promise<void>;
}) {
  const [approveReason, setApproveReason] = useState("");
  const [approveConfirmed, setApproveConfirmed] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [special, setSpecial] = useState<string | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const approveRequestId = useStableRequestId(`exp-approve-${detail.experience.id}`);
  const rejectRequestId = useStableRequestId(`exp-reject-${detail.experience.id}`);

  const experimentRef =
    detail.workingVersion?.receipt?.receiptId ??
    detail.workingVersion?.review.experimentRef ??
    detail.activeVersion?.receipt?.receiptId ??
    detail.activeVersion?.review.experimentRef ??
    null;

  const handleError = async (err: unknown, requestId: { reset: () => void }) => {
    const info = apiErrorInfo(err);
    if (info.status >= 400 && info.status < 500) requestId.reset();
    if (info.reasonCode === "dependency_changed" && info.nextAction === "review_source") {
      setSpecial(zh.m8ReviewDependencyChanged);
      setError(null);
      await onRefreshDetail();
      return;
    }
    setSpecial(null);
    setError(err);
  };

  const approve = async () => {
    if (!target || busy) return;
    setClientError(null);
    setError(null);
    setSpecial(null);
    if (!approveConfirmed) {
      setClientError(zh.m8ReviewConfirmCheckbox);
      return;
    }
    setBusy("approve");
    try {
      await api.decideExperience(detail.experience.id, "approve", {
        requestId: approveRequestId.take(),
        expectedRevision: detail.experience.revision,
        versionId: target.versionId,
        digest: target.digest,
        ...(experimentRef ? { experimentRef } : {}),
        ...(approveReason.trim() ? { reason: approveReason.trim() } : {}),
      });
      approveRequestId.reset();
      setApproveConfirmed(false);
      await onDecided(zh.m8ReviewApproved);
    } catch (err) {
      await handleError(err, approveRequestId);
    } finally {
      setBusy(null);
    }
  };

  const reject = async () => {
    if (!target || busy) return;
    setClientError(null);
    setError(null);
    setSpecial(null);
    if (!rejectReason.trim()) {
      setClientError(zh.m8ReviewRejectReason);
      return;
    }
    setBusy("reject");
    try {
      await api.decideExperience(detail.experience.id, "reject", {
        requestId: rejectRequestId.take(),
        expectedRevision: detail.experience.revision,
        versionId: target.versionId,
        digest: target.digest,
        reason: rejectReason.trim(),
      });
      rejectRequestId.reset();
      await onDecided(zh.m8ReviewRejected);
    } catch (err) {
      await handleError(err, rejectRequestId);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid="experience-review-panel" className="flex flex-col gap-3 rounded-xl border border-separator bg-surface-secondary/40 p-3">
      <div>
        <h4 className="text-xs font-semibold text-foreground">{zh.m8ReviewTitle}</h4>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8ReviewReceiptHint}</p>
      </div>
      {!target && <div className="text-xs text-warning-soft-foreground">{zh.m8ReviewNeedVersion}</div>}
      {target && (
        <div className="flex flex-col gap-1 rounded-lg bg-surface p-2.5 text-xs" data-testid="experience-review-target">
          <div>
            <span className="text-muted">{`${zh.m8ReviewVersion}：`}</span>
            <span className="font-mono text-foreground">{target.versionId}</span>
          </div>
          <div className="break-all">
            <span className="text-muted">{`${zh.m8ReviewDigest}：`}</span>
            <span className="font-mono text-[11px] text-foreground">{target.digest}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted">{`${zh.m8ReviewExperimentRef}：`}</span>
            {experimentRef ? (
              <StatusChip testId="experience-review-experiment-ref" label={experimentRef} tone="accent" />
            ) : (
              <StatusChip testId="experience-review-experiment-missing" label={zh.m8ReviewReceiptNone} tone="warning" />
            )}
          </div>
          {!experimentRef && <div className="text-[11px] text-warning-soft-foreground">{zh.m8ReviewNoExperimentRef}</div>}
          <div className="text-[11px] text-muted">{`${zh.m8ExpRevision} r${detail.experience.revision}`}</div>
        </div>
      )}
      <CheckboxField
        isSelected={approveConfirmed}
        onChange={setApproveConfirmed}
        testId="experience-approve-confirm-check"
        isDisabled={Boolean(busy) || !target}
      >
        <span className="text-xs text-foreground">{zh.m8ReviewConfirmCheckbox}</span>
      </CheckboxField>
      <Field label={zh.m8ReviewReasonLabel} htmlFor="experience-approve-reason">
        <Input
          id="experience-approve-reason"
          data-testid="experience-approve-reason"
          fullWidth
          variant="secondary"
          value={approveReason}
          maxLength={300}
          onChange={(e) => setApproveReason(e.target.value)}
        />
      </Field>
      {clientError && (
        <div data-testid="experience-review-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      {(error !== null || special) && <ReviewErrorBanner err={error} special={special} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="experience-approve"
          isDisabled={Boolean(busy) || !target || !approveConfirmed}
          onPress={() => void approve()}
        >
          {busy === "approve" ? zh.m8ReviewApproving : zh.m8ReviewApprove}
        </Button>
      </div>
      <div className="flex flex-col gap-2 border-t border-separator pt-2">
        <Field label={zh.m8ReviewRejectReason} htmlFor="experience-reject-reason">
          <TextArea
            id="experience-reject-reason"
            data-testid="experience-reject-reason"
            fullWidth
            variant="secondary"
            rows={2}
            value={rejectReason}
            maxLength={300}
            onChange={(e) => setRejectReason(e.target.value)}
            className="resize-y"
          />
        </Field>
        <div>
          <Button
            type="button"
            size="sm"
            variant="danger"
            data-testid="experience-reject"
            isDisabled={Boolean(busy) || !target}
            onPress={() => void reject()}
          >
            {busy === "reject" ? zh.m8ReviewRejecting : zh.m8ReviewReject}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 暂停 / 恢复 / 撤回（撤回需显式确认“不能原样重开”，按钮 testid=experience-revoke）。 */
export function ExperienceLifecyclePanel({
  detail,
  onDone,
  onRefreshDetail,
}: {
  detail: ExperienceDetailView;
  onDone: (notice: string) => void | Promise<void>;
  onRefreshDetail: () => Promise<void>;
}) {
  const active = detail.activeVersion;
  const target: DecisionTarget | null = active
    ? { versionId: active.version.versionId, digest: active.version.digest }
    : detail.workingVersion
      ? { versionId: detail.workingVersion.version.versionId, digest: detail.workingVersion.version.digest }
      : null;
  const [pauseReason, setPauseReason] = useState("");
  const [revokeReason, setRevokeReason] = useState("");
  const [revokeChecked, setRevokeChecked] = useState(false);
  const [busy, setBusy] = useState<"pause" | "resume" | "revoke" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const pauseRequestId = useStableRequestId(`exp-pause-${detail.experience.id}`);
  const resumeRequestId = useStableRequestId(`exp-resume-${detail.experience.id}`);
  const revokeRequestId = useStableRequestId(`exp-revoke-${detail.experience.id}`);

  const decide = async (
    action: "pause" | "resume" | "revoke",
    requestId: { take: () => string; reset: () => void },
    notice: string,
    extra: { reason?: string } = {},
  ) => {
    if (!target || busy) return;
    setClientError(null);
    setError(null);
    setBusy(action);
    try {
      await api.decideExperience(detail.experience.id, action, {
        requestId: requestId.take(),
        expectedRevision: detail.experience.revision,
        versionId: target.versionId,
        digest: target.digest,
        ...(extra.reason?.trim() ? { reason: extra.reason.trim() } : {}),
      });
      requestId.reset();
      await onDone(notice);
    } catch (err) {
      const info = apiErrorInfo(err);
      if (info.status >= 400 && info.status < 500) requestId.reset();
      setError(err);
      await onRefreshDetail();
    } finally {
      setBusy(null);
    }
  };

  const revoke = async () => {
    if (!target || busy) return;
    setClientError(null);
    if (!revokeChecked) {
      setClientError(zh.m8RevokeNeedCheck);
      return;
    }
    await decide("revoke", revokeRequestId, zh.m8RevokeDone, { reason: revokeReason });
    setRevokeChecked(false);
  };

  const canPause = detail.allowedActions.includes("pause");
  const canResume = detail.allowedActions.includes("resume");
  const canRevoke = detail.allowedActions.includes("revoke");

  return (
    <div data-testid="experience-lifecycle-panel" className="flex flex-col gap-3 rounded-xl border border-separator bg-surface-secondary/40 p-3">
      <div className="text-xs text-muted">{zh.m8PauseHint}</div>
      {!target && <div className="text-xs text-warning-soft-foreground">{zh.m8ReviewNeedVersion}</div>}
      {error !== null && <M8ErrorAlert err={error} testId="experience-lifecycle-error" />}
      {clientError && (
        <div data-testid="experience-lifecycle-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <Field label={zh.m8PauseReasonLabel} htmlFor="experience-pause-reason" className="min-w-48 flex-1">
          <Input
            id="experience-pause-reason"
            data-testid="experience-pause-reason"
            fullWidth
            variant="secondary"
            value={pauseReason}
            maxLength={200}
            onChange={(e) => setPauseReason(e.target.value)}
          />
        </Field>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="experience-pause"
          isDisabled={Boolean(busy) || !canPause || !target}
          onPress={() => void decide("pause", pauseRequestId, zh.m8PauseDone, { reason: pauseReason })}
        >
          {busy === "pause" ? zh.m8Saving : zh.m8PauseConfirm}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="experience-resume"
          isDisabled={Boolean(busy) || !canResume || !target}
          onPress={() => void decide("resume", resumeRequestId, zh.m8ResumeDone)}
        >
          {busy === "resume" ? zh.m8Saving : zh.m8ResumeConfirm}
        </Button>
      </div>
      <div data-testid="experience-revoke-panel" className="flex flex-col gap-2 rounded-lg border border-danger/40 bg-danger/5 p-2.5">
        <div className="text-xs font-semibold text-foreground">{zh.m8RevokeTitle}</div>
        <div className="text-[11px] leading-relaxed text-warning-soft-foreground">{zh.m8RevokeWarning}</div>
        <CheckboxField
          isSelected={revokeChecked}
          onChange={setRevokeChecked}
          testId="experience-revoke-confirm-check"
          isDisabled={Boolean(busy) || !canRevoke || !target}
        >
          <span className="text-xs text-foreground">{zh.m8RevokeConfirmCheckbox}</span>
        </CheckboxField>
        <Field label={zh.m8RevokeReasonLabel} htmlFor="experience-revoke-reason">
          <Input
            id="experience-revoke-reason"
            data-testid="experience-revoke-reason"
            fullWidth
            variant="secondary"
            value={revokeReason}
            maxLength={300}
            onChange={(e) => setRevokeReason(e.target.value)}
          />
        </Field>
        <div>
          <Button
            type="button"
            size="sm"
            variant="danger"
            data-testid="experience-revoke"
            isDisabled={Boolean(busy) || !canRevoke || !target || !revokeChecked}
            onPress={() => void revoke()}
          >
            {busy === "revoke" ? zh.m8Saving : zh.m8ExpActionRevoke}
          </Button>
        </div>
      </div>
    </div>
  );
}
