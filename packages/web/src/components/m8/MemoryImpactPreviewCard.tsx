import { useEffect, useState } from "react";
import { Button } from "@heroui/react";
import type { MemoryAdminDetail, MemoryImpactPreview } from "@reprise-lab/protocol";
import { zh } from "../../i18n/zh";
import { CheckboxField } from "../ui";
import { StatusChip } from "./M8Ui";
import {
  describeMemoryImpact,
  formatTimestamp,
  memoryAffectedRoleLabel,
  memoryEffectiveStateLabel,
  memoryScopeLabel,
} from "./helpers";

/**
 * Explicit confirmation card for a memory impact preview (`POST /api/memory/:id/impact`).
 * Shows concrete post-action facts, affected records, global inheritance/reveal flags,
 * dependent experience cards and the preview expiry before sending `previewRef` as `impactRef`.
 */
export function MemoryImpactPreviewCard({
  preview,
  globalSameKey,
  confirmLabel,
  onConfirm,
  onCancel,
  busy = false,
  note,
}: {
  preview: MemoryImpactPreview;
  globalSameKey?: MemoryAdminDetail["globalSameKey"] | null;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  note?: string | null;
}) {
  const [checked, setChecked] = useState(false);

  // A regenerated preview (new previewRef) requires a fresh explicit confirmation.
  useEffect(() => {
    setChecked(false);
  }, [preview.previewRef]);

  const lines = describeMemoryImpact(preview, { globalSameKey: globalSameKey ?? null });
  const cur = preview.currentValue;
  const res = preview.resultValue;

  return (
    <div
      data-testid="memory-impact-preview"
      data-preview-ref={preview.previewRef}
      className="flex flex-col gap-2.5 rounded-xl border border-warning/50 bg-warning/5 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-foreground">{zh.m8MemoryPreviewTitle}</span>
        <span className="text-[11px] text-muted">
          {`${zh.m8MemoryPreviewExpiredAt} ${formatTimestamp(preview.expiresAt)}`}
        </span>
      </div>
      {note && <div className="text-warning-soft-foreground">{note}</div>}
      <ul className="flex list-disc flex-col gap-1 pl-4 text-foreground">
        {lines.map((line, index) => (
          <li key={index} className="break-words">
            {line}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-1.5">
        {preview.requiresConfirmation && <StatusChip label={zh.m8MemoryPreviewRequiresConfirm} tone="warning" />}
        {preview.inheritsGlobal && <StatusChip label={zh.m8MemoryPreviewInheritsGlobal} tone="accent" />}
        {preview.revealsGlobal && <StatusChip label={zh.m8MemoryPreviewRevealsGlobal} tone="accent" />}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-separator bg-surface p-2">
          <div className="text-[11px] font-medium text-muted">{zh.m8MemoryPreviewCurrent}</div>
          {cur ? (
            <div className="mt-1 break-words text-foreground">
              <div className="font-medium">{cur.title}</div>
              <div className="text-[11px] text-muted">
                {`${cur.scope ? memoryScopeLabel(cur.scope) : zh.m8Unknown} · ${cur.contentPreview}`}
              </div>
            </div>
          ) : (
            <div className="mt-1 text-muted">{zh.m8MemoryPreviewNoValue}</div>
          )}
        </div>
        <div className="rounded-lg border border-separator bg-surface p-2">
          <div className="text-[11px] font-medium text-muted">{zh.m8MemoryPreviewResult}</div>
          {res ? (
            <div className="mt-1 break-words text-foreground">
              <div className="font-medium">{res.title}</div>
              <div className="text-[11px] text-muted">
                {`${res.scope ? memoryScopeLabel(res.scope) : zh.m8Unknown} · ${res.contentPreview}`}
              </div>
            </div>
          ) : (
            <div className="mt-1 text-muted">{zh.m8MemoryPreviewNoValue}</div>
          )}
        </div>
      </div>
      {preview.affected.length > 0 && (
        <div>
          <div className="text-[11px] font-medium text-muted">{zh.m8MemoryPreviewAffected}</div>
          <ul className="mt-1 flex flex-col gap-1">
            {preview.affected.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-1.5 rounded-lg bg-surface px-2 py-1">
                <span className="break-words text-foreground">{item.title}</span>
                <StatusChip label={memoryAffectedRoleLabel(item.role)} tone="default" />
                <StatusChip label={memoryEffectiveStateLabel(item.effectiveState)} tone="default" />
                {item.scope === "scenario" && item.scenarioId && (
                  <span className="font-mono text-[10px] text-muted">{`${item.scenarioId} · ${item.id}`}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <div className="text-[11px] font-medium text-muted">{zh.m8MemoryPreviewDependents}</div>
        {preview.dependentExperiences.length === 0 ? (
          <div className="mt-1 text-muted">{zh.m8MemoryDetailNoDependents}</div>
        ) : (
          <ul className="mt-1 flex flex-col gap-1">
            {preview.dependentExperiences.map((dep, index) => (
              <li
                key={`${dep.experienceId}-${dep.versionId ?? "none"}-${index}`}
                className="break-words rounded-lg bg-surface px-2 py-1 text-foreground"
              >
                {`${dep.methodKey} · ${dep.dependencyKind} · ${dep.reason}（${dep.experienceId}）`}
              </li>
            ))}
          </ul>
        )}
      </div>
      <CheckboxField
        isSelected={checked}
        onChange={setChecked}
        testId="memory-impact-confirm-check"
        isDisabled={busy}
      >
        <span className="text-xs text-foreground">{zh.m8MemoryPreviewConfirm}</span>
      </CheckboxField>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="memory-impact-confirm"
          isDisabled={!checked || busy}
          onPress={onConfirm}
        >
          {busy ? zh.m8Saving : confirmLabel}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="memory-impact-cancel"
          isDisabled={busy}
          onPress={onCancel}
        >
          {zh.m8Cancel}
        </Button>
      </div>
    </div>
  );
}
