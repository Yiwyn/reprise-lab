import { useEffect, useRef, useState } from "react";
import { Button, Input, TextArea } from "@heroui/react";
import type { MemoryAdminDetail, MemoryKind, MemoryScopeKind, Scenario } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { CheckboxField, SelectField } from "../ui";
import { M8ErrorAlert, Field, useStableRequestId } from "./M8Ui";
import {
  memoryKindLabel,
  parseDateTimeLocalValue,
  splitTags,
  validateFactKey,
} from "./helpers";

const KIND_OPTIONS: Array<{ value: MemoryKind; label: string }> = [
  { value: "general", label: memoryKindLabel("general") },
  { value: "profile", label: memoryKindLabel("profile") },
  { value: "preference", label: memoryKindLabel("preference") },
  { value: "fact", label: memoryKindLabel("fact") },
];

export function MemoryCreateForm({
  scenarios,
  defaultScenarioId,
  onCreated,
  onCancel,
}: {
  scenarios: Scenario[];
  defaultScenarioId: string | null;
  onCreated: (detail: MemoryAdminDetail) => void;
  onCancel: () => void;
}) {
  const [scope, setScope] = useState<MemoryScopeKind>(defaultScenarioId ? "scenario" : "workspace");
  const [scenarioId, setScenarioId] = useState(defaultScenarioId ?? "");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tags, setTags] = useState("");
  const [kind, setKind] = useState<MemoryKind>("general");
  const [factKey, setFactKey] = useState("");
  const [expiresLocal, setExpiresLocal] = useState("");
  const [confirmProfile, setConfirmProfile] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const requestId = useStableRequestId("mem-create");
  const titleRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const submit = async () => {
    if (saving) return;
    setClientError(null);
    setError(null);
    const trimmedContent = content.trim();
    if (!trimmedContent) {
      setClientError(zh.m8MemoryContentRequired);
      return;
    }
    if (scope === "scenario" && !scenarioId) {
      setClientError(zh.m8MemoryScenarioRequired);
      return;
    }
    const fk = factKey.trim();
    if (fk) {
      const fkError = validateFactKey(fk);
      if (fkError) {
        setClientError(fkError);
        return;
      }
    }
    let expiresAt: number | null = null;
    if (expiresLocal.trim()) {
      expiresAt = parseDateTimeLocalValue(expiresLocal);
      if (expiresAt === null) {
        setClientError(zh.m8MemoryExpiresInvalid);
        return;
      }
    }
    const trimmedTitle = title.trim();
    const parsedTags = splitTags(tags);
    setSaving(true);
    try {
      const detail = await api.createMemory({
        requestId: requestId.take(),
        scope,
        ...(scope === "scenario" ? { scenarioId } : {}),
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        content: trimmedContent,
        ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
        kind,
        factKey: fk || null,
        expiresAt,
        ...(kind === "profile" ? { confirmProfile: confirmProfile === true } : {}),
      });
      requestId.reset();
      onCreated(detail);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const scenarioOptions = [
    { value: "", label: zh.m8MemoryScenarioPickPlaceholder },
    ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
  ];

  return (
    <form
      data-testid="memory-create-form"
      className="flex flex-col gap-3 rounded-2xl border border-separator bg-surface p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="text-sm font-semibold text-foreground">{zh.m8MemoryCreateTitle}</div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={zh.m8MemoryScopeLabel}>
          <SelectField
            testId="memory-create-scope"
            ariaLabel={zh.m8MemoryScopeLabel}
            value={scope}
            onChange={(value) => setScope(value as MemoryScopeKind)}
            options={[
              { value: "workspace", label: zh.m8MemoryScopeOptionWorkspace },
              { value: "scenario", label: zh.m8MemoryScopeOptionScenario },
            ]}
          />
        </Field>
        {scope === "scenario" && (
          <Field label={zh.m8MemoryScenarioPick}>
            <SelectField
              testId="memory-create-scenario"
              ariaLabel={zh.m8MemoryScenarioPick}
              value={scenarioId}
              onChange={setScenarioId}
              options={scenarioOptions}
            />
          </Field>
        )}
      </div>
      <Field label={zh.m8MemoryTitleLabel} htmlFor="memory-create-title">
        <Input
          ref={titleRef}
          id="memory-create-title"
          data-testid="memory-create-title"
          fullWidth
          variant="secondary"
          value={title}
          maxLength={120}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={zh.m8MemoryTitlePlaceholder}
        />
      </Field>
      <Field label={zh.m8MemoryContentLabel} htmlFor="memory-create-content">
        <TextArea
          id="memory-create-content"
          data-testid="memory-create-content"
          fullWidth
          variant="secondary"
          rows={4}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder={zh.m8MemoryContentPlaceholder}
          className="resize-y"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={zh.m8MemoryTagsLabel} htmlFor="memory-create-tags">
          <Input
            id="memory-create-tags"
            data-testid="memory-create-tags"
            fullWidth
            variant="secondary"
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder="a, b, c"
          />
        </Field>
        <Field label={zh.m8MemoryKindFieldLabel}>
          <SelectField
            testId="memory-create-kind"
            ariaLabel={zh.m8MemoryKindFieldLabel}
            value={kind}
            onChange={(value) => setKind(value as MemoryKind)}
            options={KIND_OPTIONS}
          />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={zh.m8MemoryFactKeyLabel} htmlFor="memory-create-factkey" hint={zh.m8MemoryFactKeyHint}>
          <Input
            id="memory-create-factkey"
            data-testid="memory-create-factkey"
            fullWidth
            variant="secondary"
            value={factKey}
            onChange={(e) => setFactKey(e.target.value)}
            placeholder="report.format"
          />
        </Field>
        <Field label={zh.m8MemoryExpiresLabel} htmlFor="memory-create-expires" hint={zh.m8MemoryRenewHelp}>
          <Input
            id="memory-create-expires"
            data-testid="memory-create-expires"
            fullWidth
            variant="secondary"
            type="datetime-local"
            value={expiresLocal}
            onChange={(e) => setExpiresLocal(e.target.value)}
          />
        </Field>
      </div>
      {kind === "profile" && (
        <CheckboxField
          isSelected={confirmProfile}
          onChange={setConfirmProfile}
          testId="memory-create-profile-confirm"
        >
          <span className="text-xs text-foreground">{zh.m8MemoryProfileConfirm}</span>
        </CheckboxField>
      )}
      {clientError && (
        <div data-testid="memory-create-client-error" role="alert" className="text-xs text-danger">
          {clientError}
        </div>
      )}
      {error !== null && <M8ErrorAlert err={error} testId="memory-create-error" />}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          data-testid="memory-create-submit"
          isDisabled={saving}
        >
          {saving ? zh.m8Saving : zh.m8MemoryCreateSubmit}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="memory-create-cancel"
          isDisabled={saving}
          onPress={onCancel}
        >
          {zh.m8Cancel}
        </Button>
      </div>
    </form>
  );
}
