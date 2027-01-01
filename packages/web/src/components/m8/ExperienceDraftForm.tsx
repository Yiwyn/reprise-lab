import { useMemo, useState } from "react";
import { Button, Input, TextArea } from "@heroui/react";
import type {
  CreateExperienceResponse,
  EvidenceKind,
  EvidenceRef,
  EvidenceRole,
  ExperienceBody,
  ExperienceExcludedIntent,
  ExperienceFamily,
  ExperienceTaskKind,
  MatchSpec,
  Scenario,
} from "@reprise-lab/protocol";
import { EXPERIENCE_EXCLUDED_INTENTS } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { CheckboxField, SelectField } from "../ui";
import { Field, M8ErrorAlert, SectionHeading, useStableRequestId } from "./M8Ui";
import {
  RELEASE_FAMILIES,
  evidenceKindLabel,
  evidenceRoleLabel,
  excludedIntentLabel,
  experienceFamilyLabel,
  parseDateTimeLocalValue,
  parseDraftFields,
  toDateTimeLocalValue,
  toggleInList,
  validateDraftMethodKey,
  type DraftMatchFields,
} from "./helpers";

const TASK_KINDS: ExperienceTaskKind[] = ["incident_attribution", "data_reconciliation", "constraint_revision"];
const EVIDENCE_KINDS: EvidenceKind[] = ["release", "eval_run", "comparable_retest", "feedback", "manual"];
const EVIDENCE_ROLES: EvidenceRole[] = ["origin", "transfer", "counterexample"];

export interface ReviseDraftContext {
  experienceId: string;
  expectedRevision: number;
  parent: {
    versionId: string;
    digest: string;
    body: ExperienceBody;
    matchSpec: MatchSpec;
    evidenceRefs: EvidenceRef[];
    expiresAt: number | null;
  };
  /** There is an active version still serving traffic. */
  activeInUse: boolean;
  /** Pausing the active version first is allowed (server permitted `pause`). */
  canStopFirst: boolean;
}

interface EvidenceDraft {
  kind: EvidenceKind;
  id: string;
  revision: string;
  role: EvidenceRole;
  eventFamilyId: string;
  scopeRef: string;
  grantRef: string;
}

function emptyEvidence(): EvidenceDraft {
  return { kind: "release", id: "", revision: "", role: "origin", eventFamilyId: "", scopeRef: "", grantRef: "" };
}

function evidenceDraftFromRef(ref: EvidenceRef): EvidenceDraft {
  return {
    kind: ref.kind,
    id: ref.id,
    revision: ref.revision,
    role: ref.role,
    eventFamilyId: ref.eventFamilyId,
    scopeRef: ref.scopeRef,
    grantRef: ref.grantRef ?? "",
  };
}

export function ExperienceDraftForm({
  scenarios,
  defaultScenarioId,
  revise,
  onCreated,
  onCancel,
  onStopFirst,
}: {
  scenarios: Scenario[];
  defaultScenarioId?: string | null;
  revise?: ReviseDraftContext;
  onCreated: (result: CreateExperienceResponse, mode: "create" | "revise") => void;
  onCancel: () => void;
  onStopFirst?: () => Promise<boolean>;
}) {
  const initialBody: ExperienceBody | null = revise?.parent.body ?? null;
  const initialMatch: MatchSpec | null = revise?.parent.matchSpec ?? null;
  const [scenarioId, setScenarioId] = useState<string>(defaultScenarioId ?? scenarios[0]?.id ?? "");
  const [family, setFamily] = useState<ExperienceFamily>(initialMatch?.taskKinds[0] ?? "incident_attribution");
  const [methodKey, setMethodKey] = useState("");
  const [title, setTitle] = useState(initialBody?.title ?? "");
  const [when, setWhen] = useState(initialBody?.when ?? "");
  const [methodText, setMethodText] = useState(initialBody?.method.join("\n") ?? "");
  const [limitsText, setLimitsText] = useState(initialBody?.limits.join("\n") ?? "");
  const [verify, setVerify] = useState(initialBody?.verify ?? "");
  const [taskKinds, setTaskKinds] = useState<ExperienceTaskKind[]>(initialMatch?.taskKinds ?? []);
  const [requiredGroupsText, setRequiredGroupsText] = useState(
    initialMatch?.requiredGroups.map((group) => group.join(", ")).join("\n") ?? "",
  );
  const [supportingTermsText, setSupportingTermsText] = useState(initialMatch?.supportingTerms.join(", ") ?? "");
  const [excludedIntents, setExcludedIntents] = useState<ExperienceExcludedIntent[]>(initialMatch?.excludedIntents ?? []);
  const [requiredCapabilitiesText, setRequiredCapabilitiesText] = useState(initialMatch?.requiredCapabilities.join(", ") ?? "");
  const [objectTermsText, setObjectTermsText] = useState((initialMatch?.objectTerms ?? []).join(", "));
  const [evidence, setEvidence] = useState<EvidenceDraft[]>(
    revise?.parent.evidenceRefs.map(evidenceDraftFromRef) ?? [],
  );
  const [expiresLocal, setExpiresLocal] = useState(toDateTimeLocalValue(revise?.parent.expiresAt ?? null));
  const [clientError, setClientError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [stoppedFirst, setStoppedFirst] = useState(false);
  const [stoppingFirst, setStoppingFirst] = useState(false);
  const requestId = useStableRequestId(revise ? `exp-revise-${revise.experienceId}` : "exp-create");

  const scenarioOptions = useMemo(
    () => scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
    [scenarios],
  );
  const familyOptions = RELEASE_FAMILIES.map((f) => ({ value: f, label: experienceFamilyLabel(f) }));

  const matchFields: DraftMatchFields = {
    taskKinds,
    requiredGroupsText,
    supportingTermsText,
    excludedIntents,
    requiredCapabilitiesText,
    objectTermsText,
  };

  const submit = async () => {
    if (saving) return;
    setClientError(null);
    setError(null);
    const parsed = parseDraftFields({ title, when, methodText, limitsText, verify }, matchFields);
    if (!parsed.ok) {
      setClientError(parsed.error);
      return;
    }
    let expiresAt: number | null = null;
    if (expiresLocal.trim()) {
      expiresAt = parseDateTimeLocalValue(expiresLocal);
      if (expiresAt === null) {
        setClientError(zh.m8MemoryExpiresInvalid);
        return;
      }
    }
    if (!revise) {
      if (!scenarioId) {
        setClientError(zh.m8DraftErrorScenario);
        return;
      }
      const keyError = validateDraftMethodKey(methodKey);
      if (keyError) {
        setClientError(keyError);
        return;
      }
    }
    const evidenceRefs: EvidenceRef[] = [];
    for (const row of evidence) {
      if (!row.id.trim() || !row.revision.trim() || !row.eventFamilyId.trim() || !row.scopeRef.trim()) {
        setClientError(zh.m8DraftEvidenceInvalid);
        return;
      }
      evidenceRefs.push({
        kind: row.kind,
        id: row.id.trim(),
        revision: row.revision.trim(),
        role: row.role,
        eventFamilyId: row.eventFamilyId.trim(),
        scopeRef: row.scopeRef.trim(),
        verifiedAt: Date.now(),
        grantRef: row.grantRef.trim() || null,
      });
    }
    setSaving(true);
    try {
      if (revise) {
        const result = await api.reviseExperience(revise.experienceId, {
          requestId: requestId.take(),
          expectedRevision: revise.expectedRevision,
          parentVersionId: revise.parent.versionId,
          parentDigest: revise.parent.digest,
          body: parsed.value.body,
          matchSpec: parsed.value.matchSpec,
          evidenceRefs,
          expiresAt,
        });
        requestId.reset();
        onCreated(result, "revise");
      } else {
        const result = await api.createExperience({
          requestId: requestId.take(),
          scenarioId,
          family,
          methodKey: methodKey.trim(),
          body: parsed.value.body,
          matchSpec: parsed.value.matchSpec,
          ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
          expiresAt,
        });
        requestId.reset();
        onCreated(result, "create");
      }
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const updateEvidence = (index: number, patch: Partial<EvidenceDraft>) => {
    setEvidence((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const stopFirst = async () => {
    if (!onStopFirst || stoppingFirst) return;
    setStoppingFirst(true);
    setError(null);
    try {
      const ok = await onStopFirst();
      if (ok) setStoppedFirst(true);
    } catch (err) {
      setError(err);
    } finally {
      setStoppingFirst(false);
    }
  };

  return (
    <form
      data-testid="experience-draft-form"
      data-mode={revise ? "revise" : "create"}
      className="flex flex-col gap-4 rounded-2xl border border-separator bg-surface p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="text-sm font-semibold text-foreground">
        {revise ? zh.m8DraftTitleRevise : zh.m8DraftTitleNew}
      </div>
      {revise && (
        <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning/5 p-3 text-xs">
          <div className="text-warning-soft-foreground">{zh.m8DraftReviseWarning}</div>
          {revise.activeInUse && (
            <div className="flex flex-wrap items-center gap-2">
              {revise.canStopFirst && !stoppedFirst && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="experience-revise-stop-first"
                  isDisabled={stoppingFirst}
                  onPress={() => void stopFirst()}
                >
                  {stoppingFirst ? zh.m8Saving : zh.m8DraftReviseStopFirst}
                </Button>
              )}
              <span className="text-[11px] text-muted">{zh.m8DraftReviseStopFirstHint}</span>
              {stoppedFirst && (
                <span className="text-[11px] text-success" data-testid="experience-revise-stopped">
                  {zh.m8PauseDone}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {!revise && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={zh.m8DraftScenarioLabel}>
            <SelectField
              testId="experience-draft-scenario"
              ariaLabel={zh.m8DraftScenarioLabel}
              value={scenarioId}
              onChange={setScenarioId}
              options={scenarioOptions}
              placeholder={zh.m8DraftScenarioPlaceholder}
            />
          </Field>
          <Field label={zh.m8DraftFamilyLabel}>
            <SelectField
              testId="experience-draft-family"
              ariaLabel={zh.m8DraftFamilyLabel}
              value={family}
              onChange={(value) => setFamily(value as ExperienceFamily)}
              options={familyOptions}
            />
          </Field>
          <Field label={zh.m8DraftMethodKeyLabel} htmlFor="experience-draft-methodkey" hint={zh.m8DraftMethodKeyHint}>
            <Input
              id="experience-draft-methodkey"
              data-testid="experience-draft-methodkey"
              fullWidth
              variant="secondary"
              value={methodKey}
              maxLength={80}
              onChange={(e) => setMethodKey(e.target.value)}
              placeholder="incident.first_error"
            />
          </Field>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <SectionHeading>{zh.m8ExpSecMethod}</SectionHeading>
        <Field label={zh.m8DraftBodyTitle} htmlFor="experience-draft-title">
          <Input
            id="experience-draft-title"
            data-testid="experience-draft-title"
            fullWidth
            variant="secondary"
            value={title}
            maxLength={60}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field label={zh.m8DraftWhen} htmlFor="experience-draft-when">
          <Input
            id="experience-draft-when"
            data-testid="experience-draft-when"
            fullWidth
            variant="secondary"
            value={when}
            maxLength={100}
            onChange={(e) => setWhen(e.target.value)}
          />
        </Field>
        <Field label={zh.m8DraftMethod} htmlFor="experience-draft-method">
          <TextArea
            id="experience-draft-method"
            data-testid="experience-draft-method"
            fullWidth
            variant="secondary"
            rows={4}
            value={methodText}
            onChange={(e) => setMethodText(e.target.value)}
            className="resize-y"
          />
        </Field>
        <Field label={zh.m8DraftLimits} htmlFor="experience-draft-limits">
          <TextArea
            id="experience-draft-limits"
            data-testid="experience-draft-limits"
            fullWidth
            variant="secondary"
            rows={3}
            value={limitsText}
            onChange={(e) => setLimitsText(e.target.value)}
            className="resize-y"
          />
        </Field>
        <Field label={zh.m8DraftVerify} htmlFor="experience-draft-verify">
          <Input
            id="experience-draft-verify"
            data-testid="experience-draft-verify"
            fullWidth
            variant="secondary"
            value={verify}
            maxLength={100}
            onChange={(e) => setVerify(e.target.value)}
          />
        </Field>
      </div>

      <div className="flex flex-col gap-2">
        <SectionHeading>{zh.m8DraftMatchSpecTitle}</SectionHeading>
        <Field label={zh.m8DraftTaskKinds}>
          <div className="flex flex-wrap gap-2" role="group" aria-label={zh.m8DraftTaskKinds}>
            {TASK_KINDS.map((kind) => (
              <CheckboxField
                key={kind}
                isSelected={taskKinds.includes(kind)}
                onChange={() => setTaskKinds((prev) => toggleInList(prev, kind))}
                testId={`experience-draft-taskkind-${kind}`}
              >
                <span className="text-xs text-foreground">{experienceFamilyLabel(kind)}</span>
              </CheckboxField>
            ))}
          </div>
        </Field>
        <Field label={zh.m8DraftRequiredGroups} htmlFor="experience-draft-required-groups">
          <TextArea
            id="experience-draft-required-groups"
            data-testid="experience-draft-required-groups"
            fullWidth
            variant="secondary"
            rows={3}
            value={requiredGroupsText}
            onChange={(e) => setRequiredGroupsText(e.target.value)}
            placeholder={"上线, 发布, 部署\n错误率, 报错, 异常"}
            className="resize-y"
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={zh.m8DraftSupportingTerms} htmlFor="experience-draft-supporting">
            <Input
              id="experience-draft-supporting"
              data-testid="experience-draft-supporting"
              fullWidth
              variant="secondary"
              value={supportingTermsText}
              onChange={(e) => setSupportingTermsText(e.target.value)}
            />
          </Field>
          <Field label={zh.m8DraftRequiredCapabilities} htmlFor="experience-draft-capabilities">
            <Input
              id="experience-draft-capabilities"
              data-testid="experience-draft-capabilities"
              fullWidth
              variant="secondary"
              value={requiredCapabilitiesText}
              onChange={(e) => setRequiredCapabilitiesText(e.target.value)}
              placeholder="read_incident_evidence"
            />
          </Field>
          <Field label={zh.m8DraftObjectTerms} htmlFor="experience-draft-object-terms">
            <Input
              id="experience-draft-object-terms"
              data-testid="experience-draft-object-terms"
              fullWidth
              variant="secondary"
              value={objectTermsText}
              onChange={(e) => setObjectTermsText(e.target.value)}
            />
          </Field>
        </div>
        <Field label={zh.m8DraftExcludedIntents}>
          <div className="flex flex-wrap gap-2" role="group" aria-label={zh.m8DraftExcludedIntents}>
            {EXPERIENCE_EXCLUDED_INTENTS.map((intent) => (
              <CheckboxField
                key={intent}
                isSelected={excludedIntents.includes(intent)}
                onChange={() => setExcludedIntents((prev) => toggleInList(prev, intent))}
                testId={`experience-draft-excluded-${intent}`}
              >
                <span className="text-xs text-foreground">{excludedIntentLabel(intent)}</span>
              </CheckboxField>
            ))}
          </div>
        </Field>
      </div>

      <div className="flex flex-col gap-2">
        <SectionHeading>{zh.m8DraftEvidenceTitle}</SectionHeading>
        <div className="text-[11px] leading-relaxed text-muted">{zh.m8DraftEvidenceHint}</div>
        {evidence.length === 0 && <div className="text-xs text-muted">{zh.m8DraftEvidenceEmpty}</div>}
        {evidence.map((row, index) => (
          <div
            key={index}
            data-testid="experience-draft-evidence-row"
            className="flex flex-col gap-2 rounded-xl border border-separator bg-surface-secondary/40 p-2.5"
          >
            <div className="grid gap-2 sm:grid-cols-3">
              <Field label={zh.m8DraftEvidenceKind}>
                <SelectField
                  testId={`experience-draft-evidence-kind-${index}`}
                  ariaLabel={zh.m8DraftEvidenceKind}
                  value={row.kind}
                  onChange={(value) => updateEvidence(index, { kind: value as EvidenceKind })}
                  options={EVIDENCE_KINDS.map((kind) => ({ value: kind, label: evidenceKindLabel(kind) }))}
                />
              </Field>
              <Field label={zh.m8DraftEvidenceRole}>
                <SelectField
                  testId={`experience-draft-evidence-role-${index}`}
                  ariaLabel={zh.m8DraftEvidenceRole}
                  value={row.role}
                  onChange={(value) => updateEvidence(index, { role: value as EvidenceRole })}
                  options={EVIDENCE_ROLES.map((role) => ({ value: role, label: evidenceRoleLabel(role) }))}
                />
              </Field>
              <Field label={zh.m8DraftEvidenceId} htmlFor={`ev-id-${index}`}>
                <Input
                  id={`ev-id-${index}`}
                  data-testid={`experience-draft-evidence-id-${index}`}
                  fullWidth
                  variant="secondary"
                  value={row.id}
                  onChange={(e) => updateEvidence(index, { id: e.target.value })}
                />
              </Field>
              <Field label={zh.m8DraftEvidenceRevision} htmlFor={`ev-rev-${index}`}>
                <Input
                  id={`ev-rev-${index}`}
                  data-testid={`experience-draft-evidence-revision-${index}`}
                  fullWidth
                  variant="secondary"
                  value={row.revision}
                  onChange={(e) => updateEvidence(index, { revision: e.target.value })}
                />
              </Field>
              <Field label={zh.m8DraftEvidenceEventFamily} htmlFor={`ev-fam-${index}`}>
                <Input
                  id={`ev-fam-${index}`}
                  data-testid={`experience-draft-evidence-family-${index}`}
                  fullWidth
                  variant="secondary"
                  value={row.eventFamilyId}
                  onChange={(e) => updateEvidence(index, { eventFamilyId: e.target.value })}
                />
              </Field>
              <Field label={zh.m8DraftEvidenceScopeRef} htmlFor={`ev-scope-${index}`}>
                <Input
                  id={`ev-scope-${index}`}
                  data-testid={`experience-draft-evidence-scope-${index}`}
                  fullWidth
                  variant="secondary"
                  value={row.scopeRef}
                  onChange={(e) => updateEvidence(index, { scopeRef: e.target.value })}
                />
              </Field>
              <Field label="grantRef" htmlFor={`ev-grant-${index}`}>
                <Input
                  id={`ev-grant-${index}`}
                  data-testid={`experience-draft-evidence-grant-${index}`}
                  fullWidth
                  variant="secondary"
                  value={row.grantRef}
                  onChange={(e) => updateEvidence(index, { grantRef: e.target.value })}
                />
              </Field>
            </div>
            <div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid={`experience-draft-evidence-remove-${index}`}
                onPress={() => setEvidence((prev) => prev.filter((_, i) => i !== index))}
              >
                {zh.m8DraftEvidenceRemove}
              </Button>
            </div>
          </div>
        ))}
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="experience-draft-evidence-add"
            onPress={() => setEvidence((prev) => [...prev, emptyEvidence()])}
          >
            {zh.m8DraftEvidenceAdd}
          </Button>
        </div>
      </div>

      <Field label={zh.m8DraftExpiresLabel} htmlFor="experience-draft-expires">
        <Input
          id="experience-draft-expires"
          data-testid="experience-draft-expires"
          fullWidth
          variant="secondary"
          type="datetime-local"
          value={expiresLocal}
          onChange={(e) => setExpiresLocal(e.target.value)}
        />
      </Field>

      {clientError && (
        <div data-testid="experience-draft-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      {error !== null && <M8ErrorAlert err={error} testId="experience-draft-error" />}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="primary" data-testid="experience-draft-save" isDisabled={saving}>
          {saving ? zh.m8DraftSaving : revise ? zh.m8DraftSaveRevise : zh.m8DraftSaveNew}
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="experience-draft-cancel" isDisabled={saving} onPress={onCancel}>
          {zh.m8DraftCancel}
        </Button>
      </div>
    </form>
  );
}
