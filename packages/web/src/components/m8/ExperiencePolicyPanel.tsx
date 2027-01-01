import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Input } from "@heroui/react";
import type {
  ExperienceChannel,
  ExperienceMode,
  ExperiencePolicyView,
  ExperienceSummary,
  ExperienceVersionState,
  PutExperiencePolicyInput,
} from "@reprise-lab/protocol";
import { api, apiErrorInfo } from "../../api";
import { zh } from "../../i18n/zh";
import { AlertBox, CheckboxField, LoadingState, SelectField } from "../ui";
import { Field, M8ErrorAlert, SectionHeading, StatusChip, useStableRequestId } from "./M8Ui";
import { StopAllExperiences } from "./StopAllExperiences";
import {
  experienceVersionStateLabel,
  experienceVersionStateTone,
  formatTimestamp,
  parseDateTimeLocalValue,
  policyDraftFromView,
  policyEffectiveReasonText,
  policyIsGloballyStopped,
  policyModeLabel,
  summarizePolicyExpansion,
  toDateTimeLocalValue,
  toggleInList,
  type PolicyDraft,
} from "./helpers";

interface VersionOption {
  versionId: string;
  methodKey: string;
  title: string;
  state: ExperienceVersionState;
  role: "active" | "working";
}

function collectVersionOptions(items: ExperienceSummary[]): VersionOption[] {
  const map = new Map<string, VersionOption>();
  for (const item of items) {
    if (item.active) {
      map.set(item.active.versionId, {
        versionId: item.active.versionId,
        methodKey: item.methodKey,
        title: item.active.title,
        state: item.active.state,
        role: "active",
      });
    }
    if (item.working && !map.has(item.working.versionId)) {
      map.set(item.working.versionId, {
        versionId: item.working.versionId,
        methodKey: item.methodKey,
        title: item.working.title,
        state: item.working.state,
        role: "working",
      });
    }
  }
  return [...map.values()];
}

/**
 * Independent "经验策略" panel (GET/PUT /api/experience-policies/:scenarioId).
 * off → shadow → enabled each require an explicit save; approving a card never silently
 * enables the scenario; widening changes need an explicit confirmation checkbox.
 */
export function ExperiencePolicyPanel({ scenarioId }: { scenarioId: string }) {
  const [view, setView] = useState<ExperiencePolicyView | null>(null);
  const [experiences, setExperiences] = useState<ExperienceSummary[]>([]);
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmExpansion, setConfirmExpansion] = useState(false);
  const [conflict, setConflict] = useState<{ serverRevision: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const tokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const requestId = useStableRequestId(`policy-${scenarioId}`);

  const load = useCallback(
    async (mode: "reset" | "keepDraft") => {
      const token = ++tokenRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError(null);
      try {
        const [policy, list] = await Promise.all([
          api.getExperiencePolicy(scenarioId, { signal: controller.signal }),
          api.listExperiences({ scenarioId, limit: 100 }, { signal: controller.signal }).catch(() => null),
        ]);
        if (tokenRef.current !== token) return;
        setView(policy);
        if (list) setExperiences(list.items);
        if (mode === "reset") {
          setDraft(policyDraftFromView(policy));
          setConfirmExpansion(false);
          setConflict(null);
        }
      } catch (err) {
        if (tokenRef.current !== token) return;
        if ((err as { code?: string } | null)?.code === "ABORTED") return;
        setError(err);
      } finally {
        if (tokenRef.current === token) setLoading(false);
      }
    },
    [scenarioId],
  );

  useEffect(() => {
    setView(null);
    setDraft(null);
    setExperiences([]);
    setNotice(null);
    setClientError(null);
    setConflict(null);
    setConfirmExpansion(false);
    void load("reset");
    return () => {
      tokenRef.current += 1;
      abortRef.current?.abort();
    };
  }, [load]);

  const versionOptions = useMemo(() => collectVersionOptions(experiences), [experiences]);
  const versionStateById = useMemo(() => new Map(experiences.flatMap((item) =>
    [item.active, item.working]
      .filter((v): v is NonNullable<typeof v> => Boolean(v))
      .map((v) => [v.versionId, v.state] as const),
  )), [experiences]);
  const knownIds = useMemo(() => new Set(versionOptions.map((o) => o.versionId)), [versionOptions]);

  const expansion = useMemo(
    () => (view && draft ? summarizePolicyExpansion(view, draft) : { widening: false, items: [] as string[] }),
    [view, draft],
  );
  const draftSignature = draft ? JSON.stringify(draft) : "";
  useEffect(() => {
    setConfirmExpansion(false);
  }, [draftSignature]);

  const dirty = Boolean(view && draft && JSON.stringify(draft) !== JSON.stringify(policyDraftFromView(view)));

  const save = async () => {
    if (!view || !draft || busy) return;
    setClientError(null);
    setError(null);
    setNotice(null);
    if (expansion.widening && !confirmExpansion) {
      setClientError(zh.m8PolicyExpansionNeeded);
      return;
    }
    const input: PutExperiencePolicyInput = {
      requestId: requestId.take(),
      expectedRevision: view.policy.revision,
      mode: draft.mode,
      channels: draft.channels,
      allowedVersionIds: draft.allowedVersionIds,
      perRequestBudget: draft.perRequestBudget,
      validUntil: draft.validUntil,
      retentionDays: draft.retentionDays,
      grantRef: draft.grantRef,
      ...(expansion.widening ? { confirmExpansion: true } : {}),
    };
    setBusy(true);
    try {
      const next = await api.putExperiencePolicy(scenarioId, input);
      requestId.reset();
      setView(next);
      setDraft(policyDraftFromView(next));
      setConfirmExpansion(false);
      setConflict(null);
      setNotice(zh.m8PolicySaved);
    } catch (err) {
      const info = apiErrorInfo(err);
      if (info.status >= 400 && info.status < 500) requestId.reset();
      if (info.reasonCode === "revision_conflict") {
        setConflict({ serverRevision: info.currentRevision });
        await load("keepDraft");
      } else if (info.reasonCode === "confirmation_required") {
        setClientError(zh.m8ErrConfirmationRequiredHint);
      } else {
        setError(err);
      }
    } finally {
      setBusy(false);
    }
  };

  const patch = (next: Partial<PolicyDraft>) => setDraft((prev) => (prev ? { ...prev, ...next } : prev));

  const channelOptions: Array<{ value: ExperienceChannel; label: string }> = [
    { value: "web", label: zh.m8PolicyChannelWeb },
    { value: "api", label: zh.m8PolicyChannelApi },
  ];

  const notAllowedVersions = versionOptions.filter((o) => draft && !draft.allowedVersionIds.includes(o.versionId));
  const unknownAllowedIds = draft ? draft.allowedVersionIds.filter((id) => !knownIds.has(id)) : [];
  const globalStopped = view ? policyIsGloballyStopped(view) : false;

  return (
    <section
      data-testid="experience-policy-panel"
      aria-label={zh.m8PolicyTitle}
      className="flex flex-col gap-3 rounded-2xl border border-separator bg-surface-secondary/40 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">{zh.m8PolicyTitle}</h3>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8PolicyHint}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="experience-policy-refresh"
            onPress={() => void load(dirty ? "keepDraft" : "reset")}
          >
            {zh.m8Refresh}
          </Button>
          <StopAllExperiences
            onStopped={() => {
              void load("keepDraft");
            }}
          />
        </div>
      </div>

      {loading && !view && <LoadingState label={zh.m8PolicyLoading} className="py-6" />}
      {error !== null && <M8ErrorAlert err={error} testId="experience-policy-error" />}
      {error !== null && (
        <div>
          <Button type="button" size="sm" variant="ghost" data-testid="experience-policy-retry" onPress={() => void load("reset")}>
            {zh.m8Retry}
          </Button>
        </div>
      )}
      {notice && (
        <AlertBox status="success" testId="experience-policy-notice">
          {notice}
        </AlertBox>
      )}

      {view && draft && (
        <>
          <div className="flex flex-col gap-2 rounded-xl border border-separator bg-surface p-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-muted">{`${zh.m8PolicyEffective}：`}</span>
              <StatusChip
                testId="experience-policy-effective-mode"
                label={
                  view.effectiveMode === "enabled"
                    ? zh.m8PolicyStatusEnabled
                    : view.effectiveMode === "shadow"
                      ? zh.m8PolicyStatusShadow
                      : zh.m8PolicyStatusOff
                }
                tone={view.effectiveMode === "enabled" ? "success" : view.effectiveMode === "shadow" ? "accent" : "default"}
              />
              <span data-testid="experience-policy-effective-reason" className="text-[11px] text-muted">
                {`${zh.m8PolicyEffectiveReason}：${policyEffectiveReasonText(view)}`}
              </span>
            </div>
            {view.effectiveReason && view.effectiveMode !== view.policy.mode && (
              <div
                data-testid="experience-policy-override"
                className="rounded-lg border border-warning/40 bg-warning/5 px-2 py-1.5 text-[11px] text-warning-soft-foreground"
              >
                {globalStopped ? zh.m8StopAllOverrideNote : zh.m8PolicyEffectiveReason + "：" + policyEffectiveReasonText(view)}
              </div>
            )}
            <div className="grid gap-1.5 text-[11px] text-muted sm:grid-cols-2">
              <div data-testid="experience-policy-cost">{zh.m8PolicyEstimated.replace("{tokens}", String(view.estimatedTokens)).replace("{codePoints}", String(view.estimatedCodePoints))}</div>
              <div data-testid="experience-policy-stop-epoch">{zh.m8PolicyGlobalStopEpoch.replace("{epoch}", String(view.globalStopEpoch))}</div>
              <div>{`${zh.m8PolicyGrantScope}：${view.policy.grantRef ?? zh.m8None}`}</div>
              <div>{`${zh.m8PolicyValidUntilLabel}：${view.policy.validUntil ? formatTimestamp(view.policy.validUntil) : zh.m8ExpNoExpiry}`}</div>
              <div>{`${zh.m8PolicyRetentionLabel}：${view.policy.retentionDays}`}</div>
              <div>{`${zh.m8PolicyModeLabel}（已保存）：${policyModeLabel(view.policy.mode)}`}</div>
              <div>{`${zh.m8PolicyChannels}：${view.policy.channels.join(" / ") || zh.m8None}`}</div>
              <div>{`${zh.m8PolicyAllowedVersions}：${view.policy.allowedVersionIds.join("、") || zh.m8PolicyNoVersions}`}</div>
            </div>
            <div className="text-[11px] text-muted" data-testid="experience-policy-shutoff">
              <span className="font-medium text-foreground">{zh.m8PolicyShutoff}：</span>
              {zh.m8PolicyShutoffHint}
            </div>
            <div className="text-[10px] leading-relaxed text-muted">
              {zh.m8PolicyGenerationNote.replace("{generation}", view.policy.scenarioGeneration)}
            </div>
          </div>

          {conflict && (
            <div data-testid="experience-policy-conflict" className="flex flex-col gap-1 rounded-xl border border-warning/50 bg-warning/5 p-2.5 text-xs">
              <AlertBox status="warning">
                {`${zh.m8PolicyConflict}${conflict.serverRevision !== null ? ` ${zh.m8PolicyConflictLatest.replace("{revision}", String(conflict.serverRevision))}` : ""}`}
              </AlertBox>
            </div>
          )}

          <div className="flex flex-col gap-3 rounded-xl border border-separator bg-surface p-3 text-xs">
            <SectionHeading>{zh.m8PolicyTitle}</SectionHeading>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={zh.m8PolicyModeLabel}>
                <SelectField
                  testId="experience-policy-mode"
                  ariaLabel={zh.m8PolicyModeLabel}
                  value={draft.mode}
                  onChange={(value) => patch({ mode: value as ExperienceMode })}
                  options={[
                    { value: "off", label: zh.m8PolicyModeOff },
                    { value: "shadow", label: zh.m8PolicyModeShadow },
                    { value: "enabled", label: zh.m8PolicyModeEnabled },
                  ]}
                />
              </Field>
              <Field label={zh.m8PolicyChannels}>
                <div className="flex flex-wrap gap-2" role="group" aria-label={zh.m8PolicyChannels}>
                  {channelOptions.map((option) => (
                    <CheckboxField
                      key={option.value}
                      isSelected={draft.channels.includes(option.value)}
                      onChange={() => patch({ channels: toggleInList(draft.channels, option.value) })}
                      testId={`experience-policy-channel-${option.value}`}
                    >
                      <span className="text-xs text-foreground">{option.label}</span>
                    </CheckboxField>
                  ))}
                </div>
              </Field>
            </div>

            <Field label={zh.m8PolicyAllowedVersions} hint={zh.m8PolicyAllowedVersionsHint}>
              <div className="flex flex-col gap-1.5" role="group" aria-label={zh.m8PolicyAllowedVersions}>
                {versionOptions.length === 0 && unknownAllowedIds.length === 0 && (
                  <div className="text-[11px] text-muted">{zh.m8PolicyAllowedVersionsEmpty}</div>
                )}
                {versionOptions.map((option) => {
                  const checked = draft.allowedVersionIds.includes(option.versionId);
                  const state = versionStateById.get(option.versionId) ?? option.state;
                  return (
                    <label
                      key={option.versionId}
                      className="flex cursor-pointer flex-wrap items-center gap-1.5 rounded-lg border border-separator bg-surface-secondary/40 px-2 py-1.5"
                    >
                      <input
                        type="checkbox"
                        data-testid={`experience-policy-version-${option.versionId}`}
                        checked={checked}
                        onChange={() => patch({ allowedVersionIds: toggleInList(draft.allowedVersionIds, option.versionId) })}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      <span className="font-mono text-[11px] text-foreground">{option.versionId}</span>
                      <span className="break-words text-foreground">{option.title}</span>
                      <span className="font-mono text-[10px] text-muted">{option.methodKey}</span>
                      <StatusChip label={experienceVersionStateLabel(state)} tone={experienceVersionStateTone(state)} />
                    </label>
                  );
                })}
                {unknownAllowedIds.map((id) => (
                  <label
                    key={id}
                    className="flex cursor-pointer flex-wrap items-center gap-1.5 rounded-lg border border-dashed border-separator px-2 py-1.5"
                  >
                    <input
                      type="checkbox"
                      data-testid={`experience-policy-version-${id}`}
                      checked={draft.allowedVersionIds.includes(id)}
                      onChange={() => patch({ allowedVersionIds: toggleInList(draft.allowedVersionIds, id) })}
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    <span className="font-mono text-[11px] text-foreground">{id}</span>
                    <span className="text-[10px] text-muted">{zh.m8PolicyNoVersions}</span>
                  </label>
                ))}
              </div>
            </Field>
            {notAllowedVersions.length > 0 && (
              <div data-testid="experience-policy-not-allowed" className="text-[11px] text-warning-soft-foreground">
                {zh.m8PolicyVersionsNotAllowed.replace("{ids}", notAllowedVersions.map((o) => o.versionId).join("、"))}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label={zh.m8PolicyBudgetLabel} htmlFor="experience-policy-budget">
                <Input
                  id="experience-policy-budget"
                  data-testid="experience-policy-budget"
                  fullWidth
                  variant="secondary"
                  type="number"
                  value={String(draft.perRequestBudget)}
                  onChange={(e) => patch({ perRequestBudget: Math.max(0, Number(e.target.value) || 0) })}
                />
              </Field>
              <Field label={zh.m8PolicyValidUntilLabel} htmlFor="experience-policy-validuntil">
                <Input
                  id="experience-policy-validuntil"
                  data-testid="experience-policy-validuntil"
                  fullWidth
                  variant="secondary"
                  type="datetime-local"
                  value={toDateTimeLocalValue(draft.validUntil)}
                  onChange={(e) => patch({ validUntil: parseDateTimeLocalValue(e.target.value) })}
                />
              </Field>
              <Field label={zh.m8PolicyRetentionLabel} htmlFor="experience-policy-retention">
                <Input
                  id="experience-policy-retention"
                  data-testid="experience-policy-retention"
                  fullWidth
                  variant="secondary"
                  type="number"
                  value={String(draft.retentionDays)}
                  onChange={(e) => patch({ retentionDays: Math.max(1, Number(e.target.value) || 1) })}
                />
              </Field>
              <Field label={zh.m8PolicyGrantRefLabel} htmlFor="experience-policy-grantref">
                <Input
                  id="experience-policy-grantref"
                  data-testid="experience-policy-grantref"
                  fullWidth
                  variant="secondary"
                  value={draft.grantRef ?? ""}
                  maxLength={120}
                  onChange={(e) => patch({ grantRef: e.target.value.trim() || null })}
                />
              </Field>
            </div>

            {expansion.widening && (
              <div
                data-testid="experience-policy-expansion"
                className="flex flex-col gap-2 rounded-xl border border-warning/50 bg-warning/5 p-2.5"
              >
                <div className="text-xs font-semibold text-foreground">{zh.m8PolicyExpansionTitle}</div>
                <ul className="flex list-disc flex-col gap-0.5 pl-4 text-[11px] text-foreground">
                  {expansion.items.map((item, index) => (
                    <li key={index} className="break-words">
                      {item}
                    </li>
                  ))}
                </ul>
                <CheckboxField
                  isSelected={confirmExpansion}
                  onChange={setConfirmExpansion}
                  testId="experience-policy-confirm-expansion"
                >
                  <span className="text-xs text-foreground">{zh.m8PolicyExpansionConfirm}</span>
                </CheckboxField>
              </div>
            )}

            {clientError && (
              <div data-testid="experience-policy-client-error" role="alert" className="text-xs text-danger">
                {clientError}
              </div>
            )}
            {error !== null && <M8ErrorAlert err={error} testId="experience-policy-save-error" />}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="primary"
                data-testid="experience-policy-save"
                isDisabled={busy || !dirty || (expansion.widening && !confirmExpansion)}
                onPress={() => void save()}
              >
                {busy ? zh.m8PolicySaving : zh.m8PolicySave}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="experience-policy-reset"
                isDisabled={busy || !dirty}
                onPress={() => {
                  setDraft(policyDraftFromView(view));
                  setConfirmExpansion(false);
                  setClientError(null);
                  setConflict(null);
                }}
              >
                {zh.m8PolicyReset}
              </Button>
              <span className="text-[10px] text-muted">{`${zh.m8ExpRevision} r${view.policy.revision} · ${zh.m8PolicyGlobalStopEpoch.replace("{epoch}", String(view.globalStopEpoch))}`}</span>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
