import { useState } from "react";
import { Button } from "@heroui/react";
import type { PurgePreview, PurgeResult } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { CheckboxField } from "../ui";
import { Field, M8ErrorAlert, StatusChip, useStableRequestId } from "./M8Ui";
import {
  describeError,
  formatTimestamp,
  nextActionHint,
  purgeIsComplete,
} from "./helpers";

export function ExperiencePurgePanel({
  experienceId,
  allowed,
  blockedReason,
  onComplete,
}: {
  experienceId: string;
  allowed: boolean;
  blockedReason: string | null;
  onComplete: (notice: string) => void | Promise<void>;
}) {
  const [preview, setPreview] = useState<PurgePreview | null>(null);
  const [result, setResult] = useState<PurgeResult | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewInfo, setPreviewInfo] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const requestId = useStableRequestId(`exp-purge-${experienceId}`);

  const loadPreview = async (message?: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.previewExperiencePurge(experienceId);
      setPreview(next);
      setChecked(false);
      setPreviewInfo(message ?? null);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const runPurge = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    setPreviewInfo(null);
    try {
      const next = await api.purgeExperience(experienceId, {
        requestId: requestId.take(),
        previewRef: preview.previewRef,
      });
      requestId.reset();
      setResult(next);
      setPreview(null);
      if (purgeIsComplete(next)) {
        await onComplete(zh.m8PurgeComplete);
      }
    } catch (err) {
      const info = describeError(err);
      if (info.status >= 400 && info.status < 500) requestId.reset();
      if (info.reasonCode === "preview_expired" || info.reasonCode === "preview_invalid") {
        await loadPreview(zh.m8MemoryPreviewRegenerated);
        return;
      }
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const partial = result && !purgeIsComplete(result) ? result : null;

  return (
    <div data-testid="experience-purge-panel" className="flex flex-col gap-3 rounded-xl border border-danger/40 bg-danger/5 p-3">
      <div>
        <h4 className="text-xs font-semibold text-foreground">{zh.m8PurgeTitle}</h4>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8PurgeHint}</p>
      </div>
      {!allowed && blockedReason && (
        <div className="text-[11px] text-warning-soft-foreground">{zh.m8ExpActionBlocked.replace("{reason}", blockedReason)}</div>
      )}
      {error !== null && <M8ErrorAlert err={error} testId="experience-purge-error" />}
      {partial && (
        <div
          data-testid="experience-purge-partial"
          role="status"
          className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 p-2.5 text-xs"
        >
          <div className="font-medium text-warning-soft-foreground">
            {zh.m8PurgePartial
              .replace("{count}", String(partial.remainingVersionIds.length))
              .replace("{ids}", partial.remainingVersionIds.join("、"))}
          </div>
          <div className="text-[11px] text-muted">
            {`${zh.m8PurgedVersions.replace("{count}", String(partial.removedVersionIds.length))}${partial.nextAction ? ` · ${zh.m8PurgeNextAction}：${nextActionHint(partial.nextAction) ?? partial.nextAction}` : ""}`}
          </div>
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="experience-purge-retry"
              isDisabled={busy}
              onPress={() => void loadPreview()}
            >
              {zh.m8PurgeRetryRemaining}
            </Button>
          </div>
        </div>
      )}
      {result && purgeIsComplete(result) && (
        <div data-testid="experience-purge-complete" role="status" className="rounded-lg border border-success/50 bg-success/10 p-2.5 text-xs text-foreground">
          <div>{zh.m8PurgeComplete}</div>
          {result.revoked && <div className="text-[11px] text-muted">{zh.m8PurgeRevokedNote}</div>}
          <div className="text-[11px] text-muted">{zh.m8PurgedVersions.replace("{count}", String(result.removedVersionIds.length))}</div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="experience-purge-preview"
          isDisabled={busy || !allowed}
          onPress={() => void loadPreview()}
        >
          {busy && !preview ? zh.m8PurgePreviewing : zh.m8PurgePreview}
        </Button>
      </div>
      {preview && (
        <div
          data-testid="experience-purge-preview-card"
          className="flex flex-col gap-2 rounded-lg border border-separator bg-surface p-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{zh.m8PurgeTitle}</span>
            <span className="text-[11px] text-muted">{`${zh.m8MemoryPreviewExpiredAt} ${formatTimestamp(preview.expiresAt)}`}</span>
          </div>
          {previewInfo && <div className="text-[11px] text-warning-soft-foreground">{previewInfo}</div>}
          <Field label={zh.m8PurgeTargets}>
            {preview.targets.length === 0 ? (
              <div className="text-muted">{zh.m8PurgeNoTargets}</div>
            ) : (
              <ul className="flex flex-col gap-1">
                {preview.targets.map((target) => (
                  <li key={target.versionId} className="flex flex-wrap items-center gap-1.5 rounded bg-surface-secondary/50 px-2 py-1">
                    <span className="font-mono text-[11px] text-foreground">{target.versionId}</span>
                    <StatusChip label={target.state} tone="default" />
                    <span className="break-words text-foreground">{target.title}</span>
                    <span className="font-mono text-[10px] text-muted">{target.digest.slice(0, 12)}…</span>
                  </li>
                ))}
              </ul>
            )}
          </Field>
          <div>
            <div className="text-[11px] font-medium text-muted">{zh.m8PurgeRetained}</div>
            <div className="text-foreground">{preview.retained.length > 0 ? preview.retained.join("、") : zh.m8PurgeRetainedNone}</div>
          </div>
          <div>
            <div className="text-[11px] font-medium text-muted">{zh.m8PurgeRetainedReleases}</div>
            <div className="text-foreground">
              {preview.retainedReleases.length > 0 ? preview.retainedReleases.join("、") : zh.m8PurgeRetainedNone}
            </div>
          </div>
          <CheckboxField isSelected={checked} onChange={setChecked} testId="experience-purge-confirm-check" isDisabled={busy}>
            <span className="text-xs text-foreground">{zh.m8PurgeConfirmCheckbox}</span>
          </CheckboxField>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="danger"
              data-testid="experience-purge-confirm"
              isDisabled={!checked || busy || preview.targets.length === 0}
              onPress={() => void runPurge()}
            >
              {busy ? zh.m8PurgeRunning : zh.m8PurgeConfirm}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="experience-purge-cancel"
              isDisabled={busy}
              onPress={() => {
                setPreview(null);
                setPreviewInfo(null);
              }}
            >
              {zh.m8Cancel}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
