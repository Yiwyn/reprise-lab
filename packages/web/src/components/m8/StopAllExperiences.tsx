import { useRef, useState } from "react";
import { Button, Input } from "@heroui/react";
import { zh } from "../../i18n/zh";
import { api } from "../../api";
import { M8ErrorAlert, useStableRequestId } from "./M8Ui";
import { formatTimestamp } from "./helpers";

/**
 * One-click global stop for experience injection: POST /api/experience-policies/stop-all.
 * Idempotent, high priority; shows the resulting epoch and whether persistence is confirmed.
 */
export function StopAllExperiences({
  testId = "experience-stop-all",
  label,
  variant = "outline",
  onStopped,
}: {
  testId?: string;
  label?: string;
  variant?: "outline" | "danger" | "ghost";
  onStopped?: (epoch: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ epoch: number; stoppedAt: number; persisted: boolean } | null>(null);
  const requestId = useStableRequestId("exp-stop-all");
  const triggerRef = useRef<HTMLDivElement | null>(null);

  const close = () => {
    setOpen(false);
    setReason("");
    setClientError(null);
    setError(null);
    setResult(null);
    window.requestAnimationFrame(() => triggerRef.current?.querySelector<HTMLElement>("button")?.focus());
  };

  const submit = async () => {
    if (busy) return;
    setClientError(null);
    setError(null);
    if (!reason.trim()) {
      setClientError(zh.m8StopAllReasonRequired);
      return;
    }
    setBusy(true);
    try {
      const res = await api.stopAllExperiences({ requestId: requestId.take(), reason: reason.trim() });
      requestId.reset();
      setResult({ epoch: res.stop.epoch, stoppedAt: res.stop.stoppedAt, persisted: res.persisted });
      setOpen(true);
      onStopped?.(res.stop.epoch);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status ?? 0;
      if (status >= 400 && status < 500) requestId.reset();
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={triggerRef} className="inline-flex flex-col gap-1.5" data-testid="experience-stop-all-wrap">
      <Button
        type="button"
        size="sm"
        variant={variant === "danger" ? "danger" : variant === "outline" ? "outline" : "ghost"}
        data-testid={testId}
        aria-expanded={open}
        onPress={() => (open ? close() : setOpen(true))}
      >
        {label ?? zh.m8StopAllButton}
      </Button>
      {open && (
        <div
          data-testid="experience-stop-all-panel"
          role="region"
          aria-label={zh.m8StopAllButton}
          className="flex w-full max-w-md flex-col gap-2 rounded-xl border border-danger/40 bg-danger/5 p-3 text-xs"
        >
          <div className="font-semibold text-foreground">{zh.m8StopAllDangerTitle}</div>
          <div className="text-[11px] leading-relaxed text-muted">{zh.m8StopAllHint}</div>
          {result ? (
            <div data-testid="experience-stop-all-result" role="status" className="flex flex-col gap-1.5">
              <div className="text-foreground">
                {zh.m8StopAllSuccess
                  .replace("{epoch}", String(result.epoch))
                  .replace("{time}", formatTimestamp(result.stoppedAt))}
              </div>
              {!result.persisted && (
                <div
                  data-testid="experience-stop-all-persist-warning"
                  className="rounded-lg border border-warning/50 bg-warning/10 px-2 py-1.5 text-warning-soft-foreground"
                >
                  {zh.m8StopAllPersistUnconfirmed}
                </div>
              )}
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="ghost" data-testid="experience-stop-all-close" onPress={close}>
                  {zh.m8Close}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <label htmlFor="experience-stop-all-reason" className="text-[11px] font-medium text-muted">
                {zh.m8StopAllReasonLabel}
              </label>
              <Input
                id="experience-stop-all-reason"
                data-testid="experience-stop-all-reason"
                fullWidth
                variant="secondary"
                value={reason}
                maxLength={300}
                onChange={(e) => setReason(e.target.value)}
                placeholder={zh.m8StopAllReasonPlaceholder}
              />
              {clientError && (
                <div data-testid="experience-stop-all-client-error" role="alert" className="text-danger">
                  {clientError}
                </div>
              )}
              {error !== null && <M8ErrorAlert err={error} testId="experience-stop-all-error" />}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  data-testid="experience-stop-all-confirm"
                  isDisabled={busy}
                  onPress={() => void submit()}
                >
                  {busy ? zh.m8StopAllRunning : zh.m8StopAllConfirm}
                </Button>
                <Button type="button" size="sm" variant="ghost" data-testid="experience-stop-all-cancel" isDisabled={busy} onPress={close}>
                  {zh.m8Cancel}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
