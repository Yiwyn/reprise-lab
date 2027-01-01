import { useEffect, useRef, useState } from "react";
import { Button, Input, TextArea } from "@heroui/react";
import type { ExperiencePreviewResult } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { CheckboxField } from "../ui";
import { Field, M8ErrorAlert, StatusChip } from "./M8Ui";
import { experienceReasonLabel, splitList, splitLines } from "./helpers";

/**
 * "试几个问题": deterministic matcher preview against one version. Never calls a model,
 * never records real usage, never starts a paid experiment.
 */
export function ExperiencePreviewPanel({
  experienceId,
  versionId,
}: {
  experienceId: string;
  versionId: string;
}) {
  const [samplesText, setSamplesText] = useState("");
  const [capabilitiesText, setCapabilitiesText] = useState("");
  const [objectTermsText, setObjectTermsText] = useState("");
  const [taskAnchor, setTaskAnchor] = useState("");
  const [userOverride, setUserOverride] = useState(false);
  const [result, setResult] = useState<ExperiencePreviewResult | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [running, setRunning] = useState(false);
  const tokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      tokenRef.current += 1;
      abortRef.current?.abort();
    },
    [],
  );

  const run = async () => {
    if (running) return;
    setClientError(null);
    setError(null);
    const samples = splitLines(samplesText).slice(0, 20);
    if (samples.length === 0) {
      setClientError(zh.m8PreviewNeedSamples);
      return;
    }
    const capabilities = splitList(capabilitiesText);
    const objectTerms = splitList(objectTermsText);
    const token = ++tokenRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    try {
      const next = await api.previewExperience(
        experienceId,
        {
          versionId,
          samples: samples.map((text, index) => ({
            id: `s${index + 1}`,
            text,
            ...(capabilities.length > 0 ? { capabilities } : {}),
            ...(objectTerms.length > 0 ? { objectTerms } : {}),
            ...(userOverride ? { userOverride: true } : {}),
            ...(taskAnchor.trim() ? { taskAnchor: taskAnchor.trim() } : {}),
          })),
        },
        { signal: controller.signal },
      );
      if (tokenRef.current !== token) return;
      setResult(next);
    } catch (err) {
      if (tokenRef.current !== token) return;
      if ((err as { code?: string } | null)?.code === "ABORTED") return;
      setError(err);
    } finally {
      if (tokenRef.current === token) setRunning(false);
    }
  };

  return (
    <div data-testid="experience-preview-panel" className="flex flex-col gap-3 rounded-xl border border-separator bg-surface-secondary/40 p-3">
      <div>
        <h4 className="text-xs font-semibold text-foreground">{zh.m8PreviewTitle}</h4>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8PreviewHint}</p>
        <p className="mt-1 font-mono text-[10px] text-muted">{`${zh.m8PreviewVersion} ${versionId}`}</p>
      </div>
      <Field label={zh.m8PreviewSamplesLabel} htmlFor="experience-preview-samples">
        <TextArea
          id="experience-preview-samples"
          data-testid="experience-preview-samples"
          fullWidth
          variant="secondary"
          rows={4}
          value={samplesText}
          onChange={(e) => setSamplesText(e.target.value)}
          placeholder={zh.m8PreviewSamplesPlaceholder}
          className="resize-y"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={zh.m8PreviewCapabilitiesLabel} htmlFor="experience-preview-caps">
          <Input
            id="experience-preview-caps"
            data-testid="experience-preview-caps"
            fullWidth
            variant="secondary"
            value={capabilitiesText}
            onChange={(e) => setCapabilitiesText(e.target.value)}
          />
        </Field>
        <Field label={zh.m8PreviewObjectTermsLabel} htmlFor="experience-preview-objects">
          <Input
            id="experience-preview-objects"
            data-testid="experience-preview-objects"
            fullWidth
            variant="secondary"
            value={objectTermsText}
            onChange={(e) => setObjectTermsText(e.target.value)}
          />
        </Field>
        <Field label={zh.m8PreviewTaskAnchorLabel} htmlFor="experience-preview-anchor">
          <Input
            id="experience-preview-anchor"
            data-testid="experience-preview-anchor"
            fullWidth
            variant="secondary"
            value={taskAnchor}
            maxLength={60}
            onChange={(e) => setTaskAnchor(e.target.value)}
          />
        </Field>
      </div>
      <CheckboxField isSelected={userOverride} onChange={setUserOverride} testId="experience-preview-override">
        <span className="text-xs text-foreground">{zh.m8PreviewUserOverride}</span>
      </CheckboxField>
      {clientError && (
        <div data-testid="experience-preview-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      {error !== null && <M8ErrorAlert err={error} testId="experience-preview-error" />}
      <div>
        <Button type="button" size="sm" variant="primary" data-testid="experience-preview-run" isDisabled={running} onPress={() => void run()}>
          {running ? zh.m8PreviewRunning : zh.m8PreviewRun}
        </Button>
      </div>
      <div data-testid="experience-match-preview" className="flex flex-col gap-2">
        <div className="text-xs font-semibold text-foreground">{zh.m8PreviewResultTitle}</div>
        {!result && <div className="text-xs text-muted">{zh.m8PreviewEmpty}</div>}
        {result && result.items.length === 0 && <div className="text-xs text-muted">{zh.m8PreviewEmpty}</div>}
        {result?.items.map((item) => (
          <div
            key={item.id ?? item.text}
            data-testid="experience-match-item"
            data-matched={item.matched ? "true" : "false"}
            className="flex flex-col gap-1.5 rounded-lg border border-separator bg-surface p-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusChip label={item.matched ? zh.m8PreviewMatched : zh.m8PreviewNotMatched} tone={item.matched ? "success" : "default"} />
              <span className="break-words text-foreground">{item.text}</span>
            </div>
            <div className="text-[11px] text-muted">
              <span className="font-medium">{zh.m8PreviewReason}：</span>
              {`${experienceReasonLabel(item.reason)}（${item.reason}）`}
            </div>
            {item.score !== null && (
              <div className="text-[11px] text-muted" data-testid="experience-match-score">
                {`${zh.m8PreviewScore}：${item.score}`}
              </div>
            )}
            {item.blockedReason && (
              <div className="text-[11px] text-warning-soft-foreground" data-testid="experience-match-blocked">
                {zh.m8PreviewBlocked.replace("{reason}", experienceReasonLabel(item.blockedReason))}
              </div>
            )}
            {item.rendered ? (
              <div>
                <div className="text-[11px] font-medium text-muted">{zh.m8PreviewRendered}</div>
                <pre
                  data-testid="experience-match-rendered"
                  className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-secondary px-2.5 py-2 font-mono text-[11px] text-foreground"
                >
                  {item.rendered}
                </pre>
              </div>
            ) : (
              <div className="text-[11px] text-muted">{zh.m8PreviewNotInjected}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
