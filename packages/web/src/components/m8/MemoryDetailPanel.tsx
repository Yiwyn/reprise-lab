import { useEffect, useMemo, useState } from "react";
import { Button, Input, TextArea } from "@heroui/react";
import type {
  MemoryAdminDetail,
  MemoryImpactInput,
  MemoryImpactPreview,
  MemoryKind,
  Scenario,
} from "@reprise-lab/protocol";
import { api, apiErrorInfo } from "../../api";
import { zh } from "../../i18n/zh";
import { AlertBox, CheckboxField, SelectField } from "../ui";
import { Field, M8ErrorAlert, SectionHeading, StatusChip, useStableRequestId } from "./M8Ui";
import { MemoryImpactPreviewCard } from "./MemoryImpactPreviewCard";
import {
  MEMORY_ACTIONS_ORDER,
  formatTimestamp,
  memoryActionLabel,
  memoryActionRequiresPreview,
  memoryAvailableActions,
  memoryEffectiveStateLabel,
  memoryKindLabel,
  memoryScopeLabel,
  memorySourceLabel,
  memoryStoredStateLabel,
  parseDateTimeLocalValue,
  splitTags,
  toDateTimeLocalValue,
  validateFactKey,
  type MemoryAction,
} from "./helpers";

type Tone = "success" | "warning" | "accent" | "default" | "danger";

function effectiveStateTone(state: MemoryAdminDetail["effectiveState"]): Tone {
  switch (state) {
    case "active":
      return "success";
    case "paused":
    case "disputed":
      return "warning";
    case "expired":
      return "danger";
    case "superseded":
    case "invalid":
    default:
      return "default";
  }
}

const KIND_OPTIONS: Array<{ value: MemoryKind; label: string }> = [
  { value: "general", label: memoryKindLabel("general") },
  { value: "profile", label: memoryKindLabel("profile") },
  { value: "preference", label: memoryKindLabel("preference") },
  { value: "fact", label: memoryKindLabel("fact") },
];

interface ActionFormState {
  title: string;
  content: string;
  tags: string;
  kind: MemoryKind;
  factKey: string;
  expiresLocal: string;
  confirmProfile: boolean;
  reason: string;
  renewConfirm: boolean;
}

function initialForm(detail: MemoryAdminDetail, action: MemoryAction | null): ActionFormState {
  return {
    title: detail.record.title,
    content: detail.record.content,
    tags: detail.record.tags.join(", "),
    kind: detail.record.kind,
    factKey: detail.record.factKey ?? "",
    expiresLocal: toDateTimeLocalValue(detail.expiresAt ?? (action === "renew" ? Date.now() + 30 * 24 * 60 * 60 * 1000 : null)),
    confirmProfile: false,
    reason: "",
    renewConfirm: false,
  };
}

export function MemoryDetailPanel({
  detail,
  scenarios,
  onRefreshDetail,
  onChanged,
  onRemoved,
  onClose,
}: {
  detail: MemoryAdminDetail;
  scenarios: Scenario[];
  onRefreshDetail: () => Promise<MemoryAdminDetail | null>;
  onChanged: (notice: string) => void;
  onRemoved: (notice: string) => void;
  onClose: () => void;
}) {
  const [action, setAction] = useState<MemoryAction | null>(null);
  const [form, setForm] = useState<ActionFormState>(() => initialForm(detail, null));
  const [preview, setPreview] = useState<MemoryImpactPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewInfo, setPreviewInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ serverRevision: number | null; localRevision: number } | null>(null);
  const [expiredOffer, setExpiredOffer] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const requestId = useStableRequestId(`mem-${detail.id}-${action ?? "none"}`);

  const available = useMemo(() => memoryAvailableActions(detail), [detail]);
  const scenarioName = (id: string | null): string | null => {
    if (!id) return null;
    return scenarios.find((s) => s.id === id)?.name ?? null;
  };

  // Switching the selected memory resets any in-progress action.
  useEffect(() => {
    setAction(null);
    setForm(initialForm(detail, null));
    setPreview(null);
    setPreviewError(null);
    setPreviewInfo(null);
    setError(null);
    setClientError(null);
    setConflict(null);
    setExpiredOffer(false);
    setNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.id]);

  const resetAction = () => {
    setAction(null);
    setPreview(null);
    setPreviewError(null);
    setPreviewInfo(null);
    setError(null);
    setClientError(null);
    setConflict(null);
    setExpiredOffer(false);
    requestId.reset();
  };

  const beginAction = (next: MemoryAction) => {
    setAction(next);
    setForm(initialForm(detail, next));
    setPreview(null);
    setPreviewError(null);
    setPreviewInfo(null);
    setError(null);
    setClientError(null);
    setConflict(null);
    setExpiredOffer(false);
    setNotice(null);
    requestId.reset();
  };

  const expiresFromForm = (): { ok: true; value: number | null } | { ok: false; error: string } => {
    if (!form.expiresLocal.trim()) return { ok: true, value: null };
    const ms = parseDateTimeLocalValue(form.expiresLocal);
    if (ms === null) return { ok: false, error: zh.m8MemoryExpiresInvalid };
    return { ok: true, value: ms };
  };

  const validateForm = (): { ok: true; expiresAt: number | null; parsedTags: string[] } | { ok: false; error: string } => {
    if (action === "edit" || action === "replace") {
      if (!form.content.trim()) return { ok: false, error: zh.m8MemoryContentRequired };
    }
    if (action === "govern" || action === "replace") {
      if (form.kind === "profile" && !form.confirmProfile) {
        return { ok: false, error: zh.m8MemoryProfileConfirm };
      }
    }
    if (action === "govern") {
      const fk = form.factKey.trim();
      if (fk) {
        const fkErr = validateFactKey(fk);
        if (fkErr) return { ok: false, error: fkErr };
      }
    }
    const exp = expiresFromForm();
    if (!exp.ok) return exp;
    if (action === "renew") {
      if (exp.value === null) return { ok: false, error: zh.m8MemoryExpiresRequired };
      if (exp.value <= Date.now()) return { ok: false, error: zh.m8MemoryExpiresInPast };
      if (!form.renewConfirm) return { ok: false, error: zh.m8MemoryRenewConfirm };
    }
    return { ok: true, expiresAt: exp.value, parsedTags: splitTags(form.tags) };
  };

  const impactInputFor = (expiresAt: number | null): MemoryImpactInput => {
    switch (action) {
      case "edit":
        return { action: "edit", expiresAt };
      case "govern":
        return { action: "govern", kind: form.kind, factKey: form.factKey.trim() || null };
      case "replace":
        return { action: "replace", kind: form.kind, expiresAt };
      case "inherit":
        return { action: "inherit" };
      case "remove":
        return { action: "remove" };
      default:
        return { action: "edit", expiresAt };
    }
  };

  const requestPreview = async () => {
    if (!action || !memoryActionRequiresPreview(action)) return;
    const checked = validateForm();
    if (!checked.ok) {
      setClientError(checked.error);
      return;
    }
    setClientError(null);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const next = await api.previewMemoryImpact(detail.id, impactInputFor(checked.expiresAt));
      setPreview(next);
    } catch (err) {
      setPreviewError(err);
      setPreview(null);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleCommandError = async (err: unknown): Promise<void> => {
    const info = apiErrorInfo(err);
    // 4xx rejections did not execute: the next submit is a new intent with a fresh requestId.
    if (info.status >= 400 && info.status < 500) requestId.reset();
    if (info.reasonCode === "preview_expired" || info.reasonCode === "preview_invalid") {
      setPreview(null);
      setPreviewInfo(zh.m8MemoryPreviewRegenerated);
      await requestPreview();
      return;
    }
    if (info.reasonCode === "revision_conflict") {
      const latest = await onRefreshDetail();
      setConflict({
        serverRevision: info.currentRevision ?? latest?.revision ?? null,
        localRevision: detail.revision,
      });
      setPreview(null);
      setError(null);
      setPreviewInfo(null);
      return;
    }
    setError(err);
  };

  const refreshAfterSuccess = async (message: string) => {
    setNotice(message);
    requestId.reset();
    setAction(null);
    setPreview(null);
    setPreviewError(null);
    setPreviewInfo(null);
    setError(null);
    setClientError(null);
    setConflict(null);
    setExpiredOffer(false);
    onChanged(message);
  };

  const submitDirect = async () => {
    if (!action || busy) return;
    const checked = validateForm();
    if (!checked.ok) {
      setClientError(checked.error);
      return;
    }
    setClientError(null);
    setError(null);
    setBusy(true);
    try {
      const base = {
        requestId: requestId.take(),
        expectedRevision: detail.revision,
        expectedDigest: detail.digest,
      };
      if (action === "pause") {
        const reason = form.reason.trim();
        await api.pauseMemory(detail.id, { ...base, ...(reason ? { reason } : {}) });
        await refreshAfterSuccess(zh.m8MemoryOperationDone);
      } else if (action === "resume") {
        await api.resumeMemory(detail.id, base);
        await refreshAfterSuccess(zh.m8MemoryOperationDone);
      } else if (action === "renew") {
        await api.renewMemory(detail.id, { ...base, expiresAt: checked.expiresAt, confirm: true });
        await refreshAfterSuccess(zh.m8MemoryOperationDone);
      }
    } catch (err) {
      const info = apiErrorInfo(err);
      if (action === "resume" && info.reasonCode === "expired") {
        setExpiredOffer(true);
      }
      await handleCommandError(err);
    } finally {
      setBusy(false);
    }
  };

  const submitWithPreview = async () => {
    if (!action || !preview || busy) return;
    const checked = validateForm();
    if (!checked.ok) {
      setClientError(checked.error);
      return;
    }
    setClientError(null);
    setError(null);
    setBusy(true);
    const mustSendRef =
      action === "replace" || action === "inherit" || action === "remove" || preview.requiresConfirmation;
    const impactRef = mustSendRef ? preview.previewRef : undefined;
    const base = {
      requestId: requestId.take(),
      expectedRevision: detail.revision,
      expectedDigest: detail.digest,
      ...(impactRef ? { impactRef } : {}),
    };
    try {
      if (action === "edit") {
        const title = form.title.trim();
        await api.editMemory(detail.id, {
          ...base,
          ...(title ? { title } : {}),
          content: form.content.trim(),
          tags: checked.parsedTags,
          expiresAt: checked.expiresAt,
        });
        await refreshAfterSuccess(zh.m8MemoryOperationDone);
      } else if (action === "govern") {
        await api.governMemory(detail.id, {
          ...base,
          kind: form.kind,
          factKey: form.factKey.trim() || null,
          ...(form.kind === "profile" ? { confirmProfile: true } : {}),
        });
        await refreshAfterSuccess(zh.m8MemoryOperationDone);
      } else if (action === "replace") {
        const title = form.title.trim();
        await api.replaceMemory(detail.id, {
          ...base,
          content: form.content.trim(),
          ...(title ? { title } : {}),
          tags: checked.parsedTags,
          kind: form.kind,
          expiresAt: checked.expiresAt,
          ...(form.kind === "profile" ? { confirmProfile: true } : {}),
        });
        await refreshAfterSuccess(zh.m8MemoryOperationDone);
      } else if (action === "inherit") {
        const result = await api.inheritMemory(detail.id, base);
        requestId.reset();
        onRemoved(
          result.visibleAfter
            ? zh.m8MemoryInheritedWithValue.replace("{title}", result.visibleAfter.title)
            : zh.m8MemoryInherited,
        );
      } else if (action === "remove") {
        await api.removeMemory(detail.id, base);
        requestId.reset();
        onRemoved(zh.m8MemoryRemoved);
      }
    } catch (err) {
      await handleCommandError(err);
    } finally {
      setBusy(false);
    }
  };

  const renderActionForm = () => {
    if (!action) return null;
    if (expiredOffer && action === "resume") {
      return (
        <div className="flex flex-col gap-2">
          <AlertBox status="warning" testId="memory-expired-offer">
            {zh.m8MemoryResumeExpired}
          </AlertBox>
          {error !== null && <M8ErrorAlert err={error} testId="memory-action-error" />}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="memory-offer-renew"
              onPress={() => beginAction("renew")}
            >
              {zh.m8MemoryOfferRenewButton}
            </Button>
            <Button type="button" size="sm" variant="ghost" onPress={resetAction}>
              {zh.m8Cancel}
            </Button>
          </div>
        </div>
      );
    }
    const needsPreview = memoryActionRequiresPreview(action);
    const titleForSubmit: Record<MemoryAction, string> = {
      edit: zh.m8MemorySubmitEdit,
      govern: zh.m8MemorySubmitGovern,
      pause: zh.m8MemorySubmitPause,
      resume: zh.m8MemorySubmitResume,
      replace: zh.m8MemorySubmitReplace,
      renew: zh.m8MemorySubmitRenew,
      inherit: zh.m8MemorySubmitInherit,
      remove: zh.m8MemorySubmitRemove,
    };
    const headingForAction: Record<MemoryAction, string> = {
      edit: zh.m8MemoryEditTitle,
      govern: zh.m8MemoryGovernTitle,
      pause: zh.m8MemoryPauseTitle,
      resume: zh.m8MemActionResume,
      replace: zh.m8MemoryReplaceTitle,
      renew: zh.m8MemoryRenewTitle,
      inherit: zh.m8MemoryInheritTitle,
      remove: zh.m8MemoryRemoveTitle,
    };
    return (
      <div
        data-testid="memory-action-form"
        data-action={action}
        className="flex flex-col gap-3 rounded-xl border border-separator bg-surface-secondary/40 p-3"
      >
        <div className="text-xs font-semibold text-foreground">{headingForAction[action]}</div>
        {(action === "edit" || action === "replace") && (
          <>
            <Field label={action === "edit" ? zh.m8MemoryEditTitleLabel : zh.m8MemoryReplaceTitleLabel} htmlFor={`mem-${action}-title`}>
              <Input
                id={`mem-${action}-title`}
                data-testid="memory-action-title"
                fullWidth
                variant="secondary"
                value={form.title}
                maxLength={120}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
              />
            </Field>
            <Field label={action === "edit" ? zh.m8MemoryEditContentLabel : zh.m8MemoryReplaceContentLabel} htmlFor={`mem-${action}-content`}>
              <TextArea
                id={`mem-${action}-content`}
                data-testid="memory-action-content"
                fullWidth
                variant="secondary"
                rows={4}
                value={form.content}
                onChange={(e) => setForm({ ...form, content: e.target.value })}
                className="resize-y"
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={action === "edit" ? zh.m8MemoryEditTagsLabel : zh.m8MemoryTagsLabel} htmlFor={`mem-${action}-tags`}>
                <Input
                  id={`mem-${action}-tags`}
                  data-testid="memory-action-tags"
                  fullWidth
                  variant="secondary"
                  value={form.tags}
                  onChange={(e) => setForm({ ...form, tags: e.target.value })}
                />
              </Field>
              <Field label={action === "edit" ? zh.m8MemoryEditExpiresLabel : zh.m8MemoryExpiresLabel} htmlFor={`mem-${action}-expires`}>
                <Input
                  id={`mem-${action}-expires`}
                  data-testid="memory-action-expires"
                  fullWidth
                  variant="secondary"
                  type="datetime-local"
                  value={form.expiresLocal}
                  onChange={(e) => setForm({ ...form, expiresLocal: e.target.value })}
                />
              </Field>
            </div>
            {action === "replace" && (
              <Field label={zh.m8MemoryKindFieldLabel}>
                <SelectField
                  testId="memory-action-kind"
                  ariaLabel={zh.m8MemoryKindFieldLabel}
                  value={form.kind}
                  onChange={(value) => setForm({ ...form, kind: value as MemoryKind })}
                  options={KIND_OPTIONS}
                />
              </Field>
            )}
            {action === "replace" && form.kind === "profile" && (
              <CheckboxField
                isSelected={form.confirmProfile}
                onChange={(v) => setForm({ ...form, confirmProfile: v })}
                testId="memory-action-profile-confirm"
              >
                <span className="text-xs text-foreground">{zh.m8MemoryProfileConfirm}</span>
              </CheckboxField>
            )}
          </>
        )}
        {action === "govern" && (
          <>
            <div className="text-[11px] text-muted">{zh.m8MemoryGovernHint}</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={zh.m8MemoryGovernKindLabel}>
                <SelectField
                  testId="memory-action-kind"
                  ariaLabel={zh.m8MemoryGovernKindLabel}
                  value={form.kind}
                  onChange={(value) => setForm({ ...form, kind: value as MemoryKind })}
                  options={KIND_OPTIONS}
                />
              </Field>
              <Field label={zh.m8MemoryGovernFactKeyLabel} htmlFor="memory-action-factkey" hint={zh.m8MemoryFactKeyHint}>
                <Input
                  id="memory-action-factkey"
                  data-testid="memory-action-factkey"
                  fullWidth
                  variant="secondary"
                  value={form.factKey}
                  onChange={(e) => setForm({ ...form, factKey: e.target.value })}
                />
              </Field>
            </div>
            {form.kind === "profile" && (
              <CheckboxField
                isSelected={form.confirmProfile}
                onChange={(v) => setForm({ ...form, confirmProfile: v })}
                testId="memory-action-profile-confirm"
              >
                <span className="text-xs text-foreground">{zh.m8MemoryProfileConfirm}</span>
              </CheckboxField>
            )}
          </>
        )}
        {action === "pause" && (
          <Field label={zh.m8MemoryPauseReasonLabel} htmlFor="memory-action-reason">
            <Input
              id="memory-action-reason"
              data-testid="memory-action-reason"
              fullWidth
              variant="secondary"
              value={form.reason}
              maxLength={200}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
            />
          </Field>
        )}
        {action === "resume" && <div className="text-[11px] text-muted">{zh.m8MemActionResume}</div>}
        {action === "renew" && (
          <>
            <Field label={zh.m8MemoryRenewExpiresLabel} htmlFor="memory-action-renew-expires" hint={zh.m8MemoryRenewHelp}>
              <Input
                id="memory-action-renew-expires"
                data-testid="memory-action-renew-expires"
                fullWidth
                variant="secondary"
                type="datetime-local"
                value={form.expiresLocal}
                onChange={(e) => setForm({ ...form, expiresLocal: e.target.value })}
              />
            </Field>
            <CheckboxField
              isSelected={form.renewConfirm}
              onChange={(v) => setForm({ ...form, renewConfirm: v })}
              testId="memory-action-renew-confirm"
            >
              <span className="text-xs text-foreground">{zh.m8MemoryRenewConfirm}</span>
            </CheckboxField>
          </>
        )}
        {action === "inherit" && <div className="text-[11px] text-muted">{zh.m8MemoryInheritHint}</div>}
        {action === "remove" && <div className="text-[11px] text-muted">{zh.m8MemoryRemoveHint}</div>}

        {clientError && (
          <div data-testid="memory-action-client-error" role="alert" className="text-xs text-danger">
            {clientError}
          </div>
        )}
        {error !== null && <M8ErrorAlert err={error} testId="memory-action-error" />}

        {needsPreview ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={preview ? "ghost" : "primary"}
                data-testid="memory-action-preview"
                isDisabled={previewLoading || busy}
                onPress={() => void requestPreview()}
              >
                {previewLoading ? zh.m8MemoryPreviewLoading : preview ? zh.m8MemoryPreviewRefresh : zh.m8MemoryPreviewAction}
              </Button>
              <Button type="button" size="sm" variant="ghost" data-testid="memory-action-cancel" isDisabled={busy} onPress={resetAction}>
                {zh.m8Cancel}
              </Button>
              {!preview && !previewLoading && (
                <span className="text-[11px] text-muted">{zh.m8MemoryPreviewMissing}</span>
              )}
            </div>
            {previewError !== null && <M8ErrorAlert err={previewError} testId="memory-impact-error" />}
            {preview && (
              <MemoryImpactPreviewCard
                preview={preview}
                globalSameKey={detail.globalSameKey}
                confirmLabel={titleForSubmit[action]}
                busy={busy}
                note={previewInfo}
                onConfirm={() => void submitWithPreview()}
                onCancel={() => {
                  setPreview(null);
                  setPreviewInfo(null);
                }}
              />
            )}
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="memory-action-submit"
              isDisabled={busy}
              onPress={() => void submitDirect()}
            >
              {busy ? zh.m8Saving : titleForSubmit[action]}
            </Button>
            <Button type="button" size="sm" variant="ghost" data-testid="memory-action-cancel" isDisabled={busy} onPress={resetAction}>
              {zh.m8Cancel}
            </Button>
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      data-testid="memory-detail"
      data-memory-id={detail.id}
      aria-label={zh.m8MemoryDetailTitle}
      className="flex flex-col gap-3 rounded-2xl border border-separator bg-surface p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-muted">{zh.m8MemoryDetailTitle}</div>
          <h3 data-testid="memory-detail-title" className="break-words text-sm font-semibold text-foreground">
            {detail.title}
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <StatusChip
              testId="memory-detail-effective-state"
              label={memoryEffectiveStateLabel(detail.effectiveState)}
              tone={effectiveStateTone(detail.effectiveState)}
            />
            {detail.effectiveReason && (
              <span data-testid="memory-detail-effective-reason" className="text-[11px] text-muted">
                {`（${detail.effectiveReason}）`}
              </span>
            )}
            <StatusChip label={memoryScopeLabel(detail.scope)} tone={detail.scope === "scenario" ? "accent" : "default"} />
            <StatusChip label={memoryKindLabel(detail.kind)} tone="default" />
            <StatusChip label={memorySourceLabel(detail.source)} tone="default" />
            {detail.overridesGlobal && <StatusChip label={zh.m8MemoryOverridesGlobal} tone="accent" />}
            {detail.blocksGlobal && <StatusChip label={zh.m8MemoryBlockedGlobal} tone="warning" />}
          </div>
        </div>
        <Button type="button" size="sm" variant="ghost" data-testid="memory-detail-close" onPress={onClose}>
          {zh.m8Close}
        </Button>
      </div>

      {notice && (
        <AlertBox status="success" testId="memory-detail-notice">
          {notice}
        </AlertBox>
      )}
      {conflict && (
        <div
          data-testid="memory-conflict"
          className="flex flex-col gap-2 rounded-xl border border-warning/50 bg-warning/5 p-3 text-xs"
        >
          <AlertBox status="warning" testId="memory-conflict-alert">
            {`${zh.m8ErrRevisionConflict}。${zh.m8MemoryConflictRevHint
              .replace("{server}", String(conflict.serverRevision ?? "?"))
              .replace("{local}", String(conflict.localRevision))}`}
          </AlertBox>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-lg border border-separator bg-surface p-2">
              <div className="text-[11px] font-medium text-muted">{zh.m8MemoryConflictLocal}</div>
              {action === "edit" || action === "replace" ? (
                <div className="mt-1 break-words">
                  <div className="font-medium text-foreground">{form.title || detail.title}</div>
                  <div className="whitespace-pre-wrap text-[11px] text-foreground">{form.content}</div>
                </div>
              ) : (
                <div className="mt-1 break-words text-foreground">
                  {action === "govern" ? `${memoryKindLabel(form.kind)} · ${form.factKey || "—"}` : form.reason || "—"}
                </div>
              )}
            </div>
            <div className="rounded-lg border border-separator bg-surface p-2" data-testid="memory-conflict-latest">
              <div className="text-[11px] font-medium text-muted">{zh.m8MemoryConflictLatest}</div>
              <div className="mt-1 break-words">
                <div className="font-medium text-foreground">{detail.title}</div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                  <span>{`${zh.m8MemoryItemRevision} r${detail.revision}`}</span>
                  <span>{memoryEffectiveStateLabel(detail.effectiveState)}</span>
                  <span>{memoryKindLabel(detail.kind)}</span>
                  {detail.factKey && <span className="font-mono">{detail.factKey}</span>}
                </div>
                <div className="whitespace-pre-wrap text-[11px] text-foreground">{detail.record.content}</div>
              </div>
            </div>
          </div>
        </div>
      )}
      {detail.globalSameKey && action !== null && (
        <AlertBox status="default" testId="memory-global-samekey-note">
          {`全局同名键：「${detail.globalSameKey.title}」（${memoryEffectiveStateLabel(detail.globalSameKey.effectiveState)}）：${detail.globalSameKey.contentPreview}`}
        </AlertBox>
      )}

      <div className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
        <div><span className="text-muted">{zh.m8MemoryDetailScope}：</span><span className="text-foreground">{memoryScopeLabel(detail.scope)}{detail.scenarioId ? ` · ${detail.scenarioId}${scenarioName(detail.scenarioId) ? `（${scenarioName(detail.scenarioId)}）` : ""}` : ""}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailSource}：</span><span className="text-foreground">{memorySourceLabel(detail.source)}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailGeneration}：</span><span className="font-mono text-foreground">{detail.scenarioGeneration ?? "—"}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailStored}：</span><span className="text-foreground">{memoryStoredStateLabel(detail.state)}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailRevision}：</span><span className="text-foreground">r{detail.revision}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailFactKey}：</span><span className="font-mono text-foreground">{detail.factKey ?? zh.m8MemoryDetailNoFactKey}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailCreated}：</span><span className="text-foreground">{formatTimestamp(detail.createdAt)}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailUpdated}：</span><span className="text-foreground">{formatTimestamp(detail.updatedAt)}</span></div>
        <div><span className="text-muted">{zh.m8MemoryDetailExpires}：</span><span className="text-foreground">{detail.expiresAt ? formatTimestamp(detail.expiresAt) : zh.m8MemoryDetailNoExpiry}</span></div>
        <div className="min-w-0 truncate"><span className="text-muted">{zh.m8MemoryDetailDigest}：</span><span className="font-mono text-foreground" title={detail.digest}>{detail.digest.slice(0, 16)}…</span></div>
        {detail.supersedes && (
          <div><span className="text-muted">{zh.m8MemoryDetailSupersedes}：</span><span className="font-mono text-foreground">{detail.supersedes}</span></div>
        )}
      </div>

      <div>
        <SectionHeading>{zh.m8MemoryDetailContent}</SectionHeading>
        <div className="mt-1 whitespace-pre-wrap break-words rounded-xl bg-surface-secondary/50 px-3 py-2 text-sm text-foreground">
          {detail.record.content}
        </div>
        {detail.record.tags.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-muted">
            {detail.record.tags.map((tag) => (
              <span key={tag} className="rounded-full border border-separator px-2 py-0.5">{`#${tag}`}</span>
            ))}
          </div>
        )}
      </div>

      <div>
        <SectionHeading>{zh.m8MemoryDetailConflicts}</SectionHeading>
        {detail.sameKeyConflicts.length === 0 ? (
          <div className="mt-1 text-xs text-muted">{zh.m8MemoryDetailNoConflicts}</div>
        ) : (
          <ul className="mt-1 flex flex-col gap-1.5">
            {detail.sameKeyConflicts.map((conflictItem) => (
              <li key={conflictItem.id} className="flex flex-wrap items-center gap-1.5 rounded-lg bg-surface-secondary/50 px-2.5 py-1.5 text-xs">
                <span className="break-words text-foreground">{conflictItem.title}</span>
                <StatusChip label={memoryEffectiveStateLabel(conflictItem.effectiveState)} tone="default" />
                <span className="text-[11px] text-muted">{`r${conflictItem.revision} · ${formatTimestamp(conflictItem.updatedAt)}`}</span>
                <span className="font-mono text-[10px] text-muted">{conflictItem.id}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <SectionHeading>{zh.m8MemoryDetailGlobalSameKey}</SectionHeading>
        {detail.globalSameKey ? (
          <div className="mt-1 rounded-lg bg-surface-secondary/50 px-2.5 py-1.5 text-xs">
            <span className="break-words text-foreground">{detail.globalSameKey.title}</span>
            <StatusChip label={memoryEffectiveStateLabel(detail.globalSameKey.effectiveState)} tone="default" />
            <div className="mt-0.5 break-words text-[11px] text-muted">{detail.globalSameKey.contentPreview}</div>
          </div>
        ) : (
          <div className="mt-1 text-xs text-muted">{zh.m8MemoryDetailNoGlobalSameKey}</div>
        )}
      </div>

      <div>
        <SectionHeading>{zh.m8MemoryDetailDependents}</SectionHeading>
        {detail.dependents.length === 0 ? (
          <div className="mt-1 text-xs text-muted">{zh.m8MemoryDetailNoDependents}</div>
        ) : (
          <ul className="mt-1 flex flex-col gap-1.5">
            {detail.dependents.map((dep, index) => (
              <li key={`${dep.experienceId}-${index}`} className="break-words rounded-lg bg-surface-secondary/50 px-2.5 py-1.5 text-xs text-foreground">
                {`${dep.methodKey}${dep.versionId ? `[${dep.versionId}]` : ""} · ${dep.dependencyKind} · ${dep.reason}`}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <SectionHeading>{zh.m8MemoryActionSection}</SectionHeading>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={zh.m8MemoryActionSection}>
          {MEMORY_ACTIONS_ORDER.filter((a) => available.includes(a)).map((item) => (
            <Button
              key={item}
              type="button"
              size="sm"
              variant={action === item ? "primary" : "outline"}
              data-testid={`memory-action-${item}`}
              aria-pressed={action === item}
              isDisabled={busy}
              onPress={() => beginAction(item)}
            >
              {memoryActionLabel(item)}
            </Button>
          ))}
        </div>
        <div className="text-[11px] leading-relaxed text-muted">{zh.m8MemoryDetailActionHint}</div>
        {renderActionForm()}
      </div>
    </section>
  );
}
