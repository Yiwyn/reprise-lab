import { useRef, useState } from "react";
import { Button, Input, TextArea } from "@heroui/react";
import type { CalibrationLabel, CalibrationResult, CalibrationSample } from "@reprise-lab/protocol";
import { CALIBRATION_LABELS } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { CheckboxField, SelectField } from "../ui";
import { Field, M8ErrorAlert, StatusChip, useStableRequestId } from "./M8Ui";
import { calibrationLabelText, calibrationPassed, nextActionHint, splitList } from "./helpers";

interface SampleDraft {
  key: number;
  label: CalibrationLabel;
  text: string;
  expectedOutcome: "match" | "exclude";
  capabilities: string;
  objectTerms: string;
  taskAnchor: string;
  userOverride: boolean;
}

let nextKey = 1;
function defaultRow(label: CalibrationLabel, expectedOutcome: "match" | "exclude"): SampleDraft {
  return {
    key: nextKey++,
    label,
    text: "",
    expectedOutcome,
    capabilities: "",
    objectTerms: "",
    taskAnchor: "",
    userOverride: false,
  };
}

function initialRows(): SampleDraft[] {
  return [
    defaultRow("paraphrase", "match"),
    defaultRow("distractor", "exclude"),
    defaultRow("counterfactual", "exclude"),
    defaultRow("insufficient", "exclude"),
  ];
}

const labelOptions = CALIBRATION_LABELS.map((label) => ({ value: label, label: calibrationLabelText(label) }));

export function ExperienceCalibratePanel({
  experienceId,
  versionId,
  digest,
  onCalibrated,
}: {
  experienceId: string;
  versionId: string;
  digest: string;
  onCalibrated: () => void | Promise<void>;
}) {
  const [rows, setRows] = useState<SampleDraft[]>(initialRows);
  const [result, setResult] = useState<CalibrationResult | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [running, setRunning] = useState(false);
  const requestId = useStableRequestId(`exp-cal-${experienceId}`);
  const tokenRef = useRef(0);

  const update = (key: number, patch: Partial<SampleDraft>) => {
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const run = async () => {
    if (running) return;
    setClientError(null);
    setError(null);
    const samples: CalibrationSample[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (!row.text.trim()) {
        setClientError(zh.m8CalNeedSamples);
        return;
      }
      const capabilities = splitList(row.capabilities);
      const objectTerms = splitList(row.objectTerms);
      samples.push({
        id: `s${i + 1}`,
        label: row.label,
        text: row.text.trim(),
        expectedOutcome: row.expectedOutcome,
        ...(capabilities.length > 0 ? { capabilities } : {}),
        ...(objectTerms.length > 0 ? { objectTerms } : {}),
        ...(row.taskAnchor.trim() ? { taskAnchor: row.taskAnchor.trim() } : {}),
        ...(row.userOverride ? { userOverride: true } : {}),
      });
    }
    const token = ++tokenRef.current;
    setRunning(true);
    try {
      const next = await api.calibrateExperience(experienceId, {
        requestId: requestId.take(),
        versionId,
        digest,
        samples,
      });
      if (tokenRef.current !== token) return;
      setResult(next);
      requestId.reset();
      await onCalibrated();
    } catch (err) {
      if (tokenRef.current !== token) return;
      const status = (err as { status?: number } | null)?.status ?? 0;
      if (status >= 400 && status < 500) requestId.reset();
      setError(err);
    } finally {
      if (tokenRef.current === token) setRunning(false);
    }
  };

  const passed = result ? calibrationPassed(result) : false;

  return (
    <div data-testid="experience-calibrate-panel" className="flex flex-col gap-3 rounded-xl border border-separator bg-surface-secondary/40 p-3">
      <div>
        <h4 className="text-xs font-semibold text-foreground">{zh.m8CalTitle}</h4>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8CalHint}</p>
        <p className="mt-1 font-mono text-[10px] text-muted">{`${versionId} · ${digest.slice(0, 12)}…`}</p>
      </div>
      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium text-foreground">{zh.m8CalSamplesLabel}</div>
        {rows.map((row, index) => (
          <div
            key={row.key}
            data-testid="experience-cal-sample"
            className="flex flex-col gap-2 rounded-lg border border-separator bg-surface p-2.5"
          >
            <div className="flex flex-wrap items-start gap-2">
              <div className="w-32">
                <Field label={zh.m8CalSampleLabel}>
                  <SelectField
                    testId={`experience-cal-label-${index}`}
                    ariaLabel={zh.m8CalSampleLabel}
                    value={row.label}
                    onChange={(value) => update(row.key, { label: value as CalibrationLabel })}
                    options={labelOptions}
                  />
                </Field>
              </div>
              <div className="w-36">
                <Field label={zh.m8CalSampleExpected}>
                  <SelectField
                    testId={`experience-cal-expected-${index}`}
                    ariaLabel={zh.m8CalSampleExpected}
                    value={row.expectedOutcome}
                    onChange={(value) => update(row.key, { expectedOutcome: value as "match" | "exclude" })}
                    options={[
                      { value: "match", label: zh.m8CalExpectedMatch },
                      { value: "exclude", label: zh.m8CalExpectedExclude },
                    ]}
                  />
                </Field>
              </div>
              <div className="min-w-0 flex-1">
                <Field label={zh.m8CalSampleText} htmlFor={`cal-text-${row.key}`}>
                  <TextArea
                    id={`cal-text-${row.key}`}
                    data-testid={`experience-cal-text-${index}`}
                    fullWidth
                    variant="secondary"
                    rows={2}
                    value={row.text}
                    onChange={(e) => update(row.key, { text: e.target.value })}
                    className="resize-y"
                  />
                </Field>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid={`experience-cal-remove-${index}`}
                className="mt-5"
                onPress={() => setRows((prev) => prev.filter((item) => item.key !== row.key))}
              >
                {zh.m8CalRemoveSample}
              </Button>
            </div>
            <details className="text-[11px] text-muted">
              <summary className="cursor-pointer select-none">…</summary>
              <div className="mt-2 grid gap-2 sm:grid-cols-3">
                <Field label={zh.m8CalSampleCapabilities} htmlFor={`cal-caps-${row.key}`}>
                  <Input
                    id={`cal-caps-${row.key}`}
                    data-testid={`experience-cal-caps-${index}`}
                    fullWidth
                    variant="secondary"
                    value={row.capabilities}
                    onChange={(e) => update(row.key, { capabilities: e.target.value })}
                  />
                </Field>
                <Field label={zh.m8CalSampleObjectTerms} htmlFor={`cal-objects-${row.key}`}>
                  <Input
                    id={`cal-objects-${row.key}`}
                    data-testid={`experience-cal-objects-${index}`}
                    fullWidth
                    variant="secondary"
                    value={row.objectTerms}
                    onChange={(e) => update(row.key, { objectTerms: e.target.value })}
                  />
                </Field>
                <Field label={zh.m8CalSampleAnchor} htmlFor={`cal-anchor-${row.key}`}>
                  <Input
                    id={`cal-anchor-${row.key}`}
                    data-testid={`experience-cal-anchor-${index}`}
                    fullWidth
                    variant="secondary"
                    value={row.taskAnchor}
                    maxLength={60}
                    onChange={(e) => update(row.key, { taskAnchor: e.target.value })}
                  />
                </Field>
              </div>
              <div className="mt-2">
                <CheckboxField
                  isSelected={row.userOverride}
                  onChange={(selected) => update(row.key, { userOverride: selected })}
                  testId={`experience-cal-override-${index}`}
                >
                  <span className="text-xs text-foreground">{zh.m8CalSampleOverride}</span>
                </CheckboxField>
              </div>
            </details>
          </div>
        ))}
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="experience-cal-add"
            onPress={() => setRows((prev) => [...prev, defaultRow("paraphrase", "match")])}
          >
            {zh.m8CalAddSample}
          </Button>
        </div>
      </div>
      {clientError && (
        <div data-testid="experience-cal-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      {error !== null && <M8ErrorAlert err={error} testId="experience-cal-error" />}
      <div>
        <Button type="button" size="sm" variant="primary" data-testid="experience-cal-run" isDisabled={running} onPress={() => void run()}>
          {running ? zh.m8CalRunning : zh.m8CalRun}
        </Button>
      </div>
      <div data-testid="experience-calibration-result" className="flex flex-col gap-2">
        <div className="text-xs font-semibold text-foreground">{zh.m8CalResultTitle}</div>
        {!result && <div className="text-xs text-muted">{zh.m8CalNoResult}</div>}
        {result && (
          <div className="flex flex-col gap-2 rounded-lg border border-separator bg-surface p-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusChip
                testId="experience-cal-verdict"
                label={passed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed}
                tone={passed ? "success" : "danger"}
              />
              <StatusChip label={`${zh.m8CalStructure}：${result.structureAllowed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed}`} tone={result.structureAllowed ? "success" : "warning"} />
              <StatusChip label={`${zh.m8CalComplete}：${result.complete ? zh.m8CalStatusPassed : zh.m8CalStatusFailed}`} tone={result.complete ? "success" : "warning"} />
            </div>
            <div className="text-[11px] text-muted">
              {passed ? zh.m8CalVersionBecameEligible : zh.m8CalVersionNotEligible}
            </div>
            {result.reasonCodes.length > 0 && (
              <div className="text-[11px] text-warning-soft-foreground">
                {zh.m8ExpCalibrationReasonCodes.replace("{codes}", result.reasonCodes.join("、"))}
              </div>
            )}
            {result.missing.length > 0 && (
              <div className="text-[11px] text-warning-soft-foreground">
                {zh.m8ExpCalibrationMissing.replace("{missing}", result.missing.join("、"))}
              </div>
            )}
            {result.nextAction && (
              <div className="text-[11px] text-muted">
                {`${zh.m8CalNextAction}：${nextActionHint(result.nextAction) ?? result.nextAction}`}
              </div>
            )}
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpCalibrationChecks}</div>
              <ul className="mt-1 flex flex-col gap-1">
                {result.checks.map((check) => (
                  <li key={check.name} className="flex flex-wrap items-center gap-1.5 rounded bg-surface-secondary/50 px-2 py-1">
                    <StatusChip label={check.passed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed} tone={check.passed ? "success" : "danger"} />
                    <span className="font-mono text-foreground">{check.name}</span>
                    {check.reasonCode && <span className="text-[11px] text-muted">{check.reasonCode}</span>}
                    <span className="text-[11px] text-muted">{check.detail}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <div className="text-[11px] font-medium text-muted">{zh.m8ExpCalibrationReplay}</div>
              <ul className="mt-1 flex flex-col gap-1">
                {result.replay.map((item) => (
                  <li key={item.sampleId} className="flex flex-wrap items-center gap-1.5 rounded bg-surface-secondary/50 px-2 py-1">
                    <StatusChip label={item.passed ? zh.m8CalStatusPassed : zh.m8CalStatusFailed} tone={item.passed ? "success" : "danger"} />
                    <span className="text-foreground">{item.sampleId}</span>
                    <span className="text-[11px] text-muted">
                      {`${zh.m8ExpMatchExpected} ${item.expected} · ${zh.m8ExpMatchActual} ${item.actual} · ${item.reason}`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="font-mono text-[10px] text-muted">{`calibrationRef ${result.calibrationRef ?? "—"}`}</div>
          </div>
        )}
      </div>
    </div>
  );
}
