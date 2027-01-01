import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Input } from "@heroui/react";
import type {
  CreateExperienceResponse,
  ExperienceDetailView,
  ExperienceFamily,
  Release,
} from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { SelectField } from "../ui";
import { Field, M8ErrorAlert, StatusChip, useStableRequestId } from "./M8Ui";
import {
  RELEASE_FAMILIES,
  experienceFamilyLabel,
  experienceStatusView,
  validateDraftMethodKey,
} from "./helpers";

/**
 * "提炼为经验" entry on a committed release / comparable retest report card.
 * Sends ONLY the immutable release reference (`releaseId`) — the server verifies origin
 * and builds the draft template. No approvals happen here. Responses are bound to the
 * release id + request token so switching historical reports never writes stale state back.
 */
export function ReleaseToExperienceForm({ release, onClose }: { release: Release; onClose: () => void }) {
  const [family, setFamily] = useState<ExperienceFamily>("incident_attribution");
  const [methodKey, setMethodKey] = useState("");
  const [clientError, setClientError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CreateExperienceResponse | null>(null);
  const [linked, setLinked] = useState<ExperienceDetailView | null>(null);
  const [stateLoading, setStateLoading] = useState(false);
  const requestId = useStableRequestId(`release-${release.id}`);
  const tokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      tokenRef.current += 1;
    };
  }, []);

  // A different release rendered into this instance must never inherit the old result.
  useEffect(() => {
    tokenRef.current += 1;
    setResult(null);
    setLinked(null);
    setError(null);
    setClientError(null);
    setBusy(false);
    setStateLoading(false);
  }, [release.id]);

  const submit = async () => {
    if (busy) return;
    setClientError(null);
    setError(null);
    const keyError = validateDraftMethodKey(methodKey);
    if (keyError) {
      setClientError(keyError);
      return;
    }
    const releaseId = release.id;
    const token = ++tokenRef.current;
    setBusy(true);
    try {
      const res = await api.createExperienceFromRelease({
        requestId: requestId.take(),
        releaseId,
        family,
        methodKey: methodKey.trim(),
        draftMode: "template",
      });
      requestId.reset();
      if (!mountedRef.current || tokenRef.current !== token) return;
      setResult(res);
      setStateLoading(true);
      try {
        const detail = await api.getExperience(res.experienceId);
        if (!mountedRef.current || tokenRef.current !== token) return;
        setLinked(detail);
      } catch {
        // The linked state is optional; the created ids are already shown.
      } finally {
        if (mountedRef.current && tokenRef.current === token) setStateLoading(false);
      }
    } catch (err) {
      const status = (err as { status?: number } | null)?.status ?? 0;
      if (status >= 400 && status < 500) requestId.reset();
      if (!mountedRef.current || tokenRef.current !== token) return;
      setError(err);
    } finally {
      if (mountedRef.current && tokenRef.current === token) setBusy(false);
    }
  };

  const stateLabel = linked
    ? experienceStatusView(linked.summary).label
    : stateLoading
      ? zh.m8ReleaseExtractStateUnknown
      : "—";

  return (
    <div
      data-testid="release-experience-form"
      data-release-id={release.id}
      className="flex flex-col gap-2.5 rounded-xl border border-accent/40 bg-accent-soft/20 p-3 text-xs"
    >
      <div>
        <div className="text-xs font-semibold text-foreground">{zh.m8ReleaseExtractTitle}</div>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8ReleaseExtractHint}</p>
        <div className="mt-1 font-mono text-[10px] text-muted">{`releaseId: ${release.id}`}</div>
      </div>
      {!result && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={zh.m8ReleaseExtractFamily}>
              <SelectField
                testId="release-experience-family"
                ariaLabel={zh.m8ReleaseExtractFamily}
                value={family}
                onChange={(value) => setFamily(value as ExperienceFamily)}
                options={RELEASE_FAMILIES.map((f) => ({ value: f, label: experienceFamilyLabel(f) }))}
              />
            </Field>
            <Field label={zh.m8ReleaseExtractMethodKey} htmlFor="release-experience-methodkey">
              <Input
                id="release-experience-methodkey"
                data-testid="release-experience-methodkey"
                fullWidth
                variant="secondary"
                value={methodKey}
                maxLength={80}
                onChange={(e) => setMethodKey(e.target.value)}
                placeholder="incident.first_error"
              />
            </Field>
          </div>
          {clientError && (
            <div data-testid="release-experience-client-error" role="alert" className="text-[11px] text-danger">
              {clientError}
            </div>
          )}
          {error !== null && <M8ErrorAlert err={error} testId="release-experience-error" />}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="release-experience-submit"
              isDisabled={busy}
              onPress={() => void submit()}
            >
              {busy ? zh.m8ReleaseExtractSubmitting : zh.m8ReleaseExtractSubmit}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="release-experience-cancel"
              isDisabled={busy}
              onPress={onClose}
            >
              {zh.m8ReleaseExtractCancel}
            </Button>
          </div>
        </>
      )}
      {result && (
        <div data-testid="release-experience-result" role="status" className="flex flex-col gap-2 rounded-lg border border-separator bg-surface p-2.5">
          <div className="font-medium text-foreground">{zh.m8ReleaseExtractSuccess}</div>
          {result.deduplicated && (
            <div data-testid="release-experience-dedup" className="text-[11px] text-warning-soft-foreground">
              {zh.m8ReleaseExtractDedup}
            </div>
          )}
          {result.mergeSuggested && !result.deduplicated && (
            <div data-testid="release-experience-merge" className="text-[11px] text-warning-soft-foreground">
              {zh.m8ReleaseExtractMerge}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="font-mono text-foreground">{result.experienceId}</span>
            <span className="font-mono text-muted">{result.versionId}</span>
            <StatusChip
              testId="release-experience-state"
              label={stateLabel}
              tone={linked ? experienceStatusView(linked.summary).tone : "default"}
            />
          </div>
          <div className="text-[11px] text-muted">
            {zh.m8ReleaseExtractLinked
              .replace("{experienceId}", result.experienceId)
              .replace("{versionId}", result.versionId)
              .replace("{state}", stateLabel)}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={`/memory?view=experiences&id=${encodeURIComponent(result.experienceId)}`}
              data-testid="release-experience-link"
              className="text-xs font-medium text-accent underline underline-offset-2"
            >
              {zh.m8ReleaseExtractOpen}
            </Link>
            <Button type="button" size="sm" variant="ghost" data-testid="release-experience-close" onPress={onClose}>
              {zh.m8Close}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
