import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { ChevronDown, ChevronUp, Eye, EyeOff, Info, Pencil, Plus, Square, Trash2, X } from "lucide-react";
import {
  DEFAULT_SCENARIO_POLICY_DAILY_BUDGET,
  DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET,
  type AutomationDailyBudget,
  type BudgetAttemptBudget,
  type RuntimeConfig,
  type Scenario,
  type ScenarioInput,
  type ScenarioPolicy,
  type ScenarioPolicyInput,
  type ScenarioPolicyMode,
  type ScenarioPolicySource,
  type ScenarioPromptSnippet,
  type ScenarioResources,
  type SkillDetail,
  type SkillInfo,
} from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, CheckboxField, LoadingState, SelectField } from "../components/ui";
import { VersionHistoryPanel } from "../components/VersionHistoryPanel";
import { ExperiencePolicyPanel } from "../components/m8/ExperiencePolicyPanel";
import { zh } from "../i18n/zh";

interface FormState {
  policyMode: ScenarioPolicyMode;
  policyAllowedSources: ScenarioPolicySource[];
  policyMaxStarts: string;
  policyDailyMaxTokens: string;
  policyDailyMaxAttempts: string;
  policyAttemptMaxTokens: string;
  policyAttemptReflections: string;
  policyRetentionDays: string;
  policyApprovedPackRef: string;
  policyAutoPostCheck: boolean;
  policyDailyBudget: AutomationDailyBudget;
  policyAttemptBudget: BudgetAttemptBudget;
  id: string;
  name: string;
  description: string;
  model: string;
  mcpAll: boolean;
  mcpServers: string[];
  skillsAll: boolean;
  skills: string[];
  allowText: string;
  denyText: string;
  systemPrompt: string;
}

const EMPTY_FORM: FormState = {
  policyMode: "off",
  policyAllowedSources: ["web", "api"],
  policyMaxStarts: "3",
  policyDailyMaxTokens: String(DEFAULT_SCENARIO_POLICY_DAILY_BUDGET.maxTokens),
  policyDailyMaxAttempts: String(DEFAULT_SCENARIO_POLICY_DAILY_BUDGET.maxAttempts),
  policyAttemptMaxTokens: String(DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET.maxTokens),
  policyAttemptReflections: String(DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET.maxReflections),
  policyRetentionDays: "30",
  policyApprovedPackRef: "",
  policyAutoPostCheck: false,
  policyDailyBudget: { ...DEFAULT_SCENARIO_POLICY_DAILY_BUDGET },
  policyAttemptBudget: { ...DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET },
  id: "",
  name: "",
  description: "",
  model: "",
  mcpAll: true,
  mcpServers: [],
  skillsAll: true,
  skills: [],
  allowText: "",
  denyText: "",
  systemPrompt: "",
};

const POLICY_MODE_RANK: Record<ScenarioPolicyMode, number> = { off: 0, observe: 1, assist: 2, improve: 3 };

function toInt(value: string, fallback: number, min = 0): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.floor(parsed));
}

function toForm(s: Scenario): FormState {
  const policy = s.policy;
  return {
    policyMode: policy.mode,
    policyAllowedSources: [...policy.allowedSources],
    policyMaxStarts: String(policy.maxStartsPerUtcDay),
    policyDailyMaxTokens: String(policy.dailyBudget.maxTokens),
    policyDailyMaxAttempts: String(policy.dailyBudget.maxAttempts),
    policyAttemptMaxTokens: String(policy.perAttemptBudget.maxTokens),
    policyAttemptReflections: String(policy.perAttemptBudget.maxReflections),
    policyRetentionDays: String(policy.retentionDays),
    policyApprovedPackRef: policy.approvedEvaluationPackRef ?? "",
    policyAutoPostCheck: policy.autoPostCheck === true,
    policyDailyBudget: { ...policy.dailyBudget },
    policyAttemptBudget: { ...policy.perAttemptBudget },
    id: s.id,
    name: s.name,
    description: s.description,
    model: s.model ?? "",
    mcpAll: s.mcpServers === null,
    mcpServers: s.mcpServers ?? [],
    skillsAll: s.skills === null,
    skills: s.skills ?? [],
    allowText: (s.permissions?.allow ?? []).join("\n"),
    denyText: (s.permissions?.deny ?? []).join("\n"),
    systemPrompt: s.systemPrompt,
  };
}

function policyInputFromForm(form: FormState): ScenarioPolicyInput {
  const pack = form.policyApprovedPackRef.trim();
  return {
    mode: form.policyMode,
    allowedSources: [...new Set(form.policyAllowedSources)],
    maxStartsPerUtcDay: toInt(form.policyMaxStarts, 3),
    dailyBudget: {
      ...form.policyDailyBudget,
      maxTokens: toInt(form.policyDailyMaxTokens, DEFAULT_SCENARIO_POLICY_DAILY_BUDGET.maxTokens),
      maxAttempts: toInt(form.policyDailyMaxAttempts, DEFAULT_SCENARIO_POLICY_DAILY_BUDGET.maxAttempts),
    },
    perAttemptBudget: {
      ...form.policyAttemptBudget,
      maxTokens: toInt(form.policyAttemptMaxTokens, DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET.maxTokens),
      maxReflections: toInt(form.policyAttemptReflections, DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET.maxReflections),
    },
    approvedEvaluationPackRef: pack ? pack : null,
    retentionDays: toInt(form.policyRetentionDays, 30, 1),
    autoPostCheck: form.policyAutoPostCheck,
  };
}

function policyInputFromPolicy(policy: ScenarioPolicy): ScenarioPolicyInput {
  return {
    mode: policy.mode,
    allowedSources: [...policy.allowedSources],
    maxStartsPerUtcDay: policy.maxStartsPerUtcDay,
    dailyBudget: { ...policy.dailyBudget },
    perAttemptBudget: { ...policy.perAttemptBudget },
    approvedEvaluationPackRef: policy.approvedEvaluationPackRef ?? null,
    retentionDays: policy.retentionDays,
    autoPostCheck: policy.autoPostCheck === true,
  };
}

function policyModeLabel(mode: ScenarioPolicyMode): string {
  if (mode === "observe") return zh.scenarioPolicyModeObserve;
  if (mode === "assist") return zh.scenarioPolicyModeAssist;
  if (mode === "improve") return zh.scenarioPolicyModeImprove;
  return zh.scenarioPolicyModeOff;
}

function policyShortLabel(mode: ScenarioPolicyMode): string {
  if (mode === "observe") return zh.scenarioPolicyModeShortObserve;
  if (mode === "assist") return zh.scenarioPolicyModeShortAssist;
  if (mode === "improve") return zh.scenarioPolicyModeShortImprove;
  return zh.scenarioPolicyModeShortOff;
}

function policyModeDescription(mode: ScenarioPolicyMode): string {
  if (mode === "observe") return zh.scenarioPolicyModeDescObserve;
  if (mode === "assist") return zh.scenarioPolicyModeDescAssist;
  if (mode === "improve") return zh.scenarioPolicyModeDescImprove;
  return zh.scenarioPolicyModeDescOff;
}

function policyModeTone(mode: ScenarioPolicyMode): "default" | "accent" | "warning" {
  if (mode === "off") return "default";
  if (mode === "improve") return "warning";
  return "accent";
}

function policyStopPoint(mode: ScenarioPolicyMode): string {
  if (mode === "observe") return "问题列表（人工采纳才建草稿）";
  if (mode === "assist") return "证据不足或基线就绪";
  if (mode === "improve") return "人工审批或明确理由停止";
  return "未授权自动工作";
}

function policySummaryText(form: FormState): string {
  const sources = form.policyAllowedSources.length > 0 ? form.policyAllowedSources.join("/") : "无";
  const mode = form.policyMode;
  const actions =
    mode === "off"
      ? "人工反馈、手动循环"
      : mode === "observe"
        ? "自动记录、人工采纳建草稿"
        : mode === "assist"
          ? "诊断、准备任务、校准、基线"
          : "assist + 单候选快验及完整评测";
  return `数据范围：${sources} 来源的后续授权场景会话；每日自动发起≤${toInt(form.policyMaxStarts, 3)}；每日预算 ${toInt(form.policyDailyMaxTokens, DEFAULT_SCENARIO_POLICY_DAILY_BUDGET.maxTokens)} tokens / ${toInt(form.policyDailyMaxAttempts, DEFAULT_SCENARIO_POLICY_DAILY_BUDGET.maxAttempts)} 次；单次预算 ${toInt(form.policyAttemptMaxTokens, DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET.maxTokens)} tokens / ${toInt(form.policyAttemptReflections, DEFAULT_SCENARIO_POLICY_PER_ATTEMPT_BUDGET.maxReflections)} 反思；动作：${actions}；停止方式：停止点「${policyStopPoint(mode)}」/ 策略降级可立即撤销，紧急动作可停止所有自动推进。${form.policyAutoPostCheck ? " 晋升/回滚后自动复测：已启用（仍需授权与预算有效）。" : " 晋升/回滚后自动复测：未启用（等待手动复测）。"}`;
}

function splitLines(text: string): string[] {
  return [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
}

function toggleItem(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ScenarioResourcePre({ children, testId }: { children: string; testId?: string }) {
  return (
    <pre
      data-testid={testId}
      className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-separator bg-surface p-3 font-mono text-[11px] leading-relaxed text-foreground"
    >
      {children || zh.scenarioViewEmptyContent}
    </pre>
  );
}

function MonoTag({ tone = "default", children }: { tone?: "default" | "accent" | "danger"; children: ReactNode }) {
  const toneClass =
    tone === "accent"
      ? "bg-accent-soft text-accent-soft-foreground"
      : tone === "danger"
        ? "bg-danger-soft text-danger"
        : "bg-surface-secondary text-foreground";
  return (
    <span className={`inline-block rounded-md px-1.5 py-0.5 font-mono text-[11px] leading-4 ${toneClass}`}>{children}</span>
  );
}

function TagList({ items, tone }: { items: string[]; tone?: "default" | "accent" | "danger" }) {
  return (
    <span className="flex flex-wrap gap-1">
      {items.map((item) => (
        <MonoTag key={item} tone={tone}>
          {item}
        </MonoTag>
      ))}
    </span>
  );
}

/** One label/value line inside a scenario summary card. */
function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-2">
      <span className="text-[11px] leading-5 text-muted">{label}</span>
      <div className="min-w-0 text-xs leading-5 text-foreground">{children}</div>
    </div>
  );
}

/** Section inside a modal tab. */
function FormSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-xs font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** Tab strip shared by the scenario view and edit modals. */
function ModalTabBar<K extends string>({
  tabs,
  active,
  onChange,
  ariaLabel,
  testIdPrefix,
}: {
  tabs: Array<{ key: K; label: string; count?: number }>;
  active: K;
  onChange: (key: K) => void;
  ariaLabel: string;
  testIdPrefix: string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className="-mt-1 flex flex-wrap items-center gap-1 border-b border-separator">
      {tabs.map((item) => {
        const selected = active === item.key;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={selected}
            data-testid={`${testIdPrefix}-${item.key}`}
            onClick={() => onChange(item.key)}
            className={`-mb-px flex items-center gap-1.5 border-b-2 px-2.5 pb-2 pt-1 text-xs font-medium transition-colors ${
              selected ? "border-accent text-foreground" : "border-transparent text-muted hover:text-foreground"
            }`}
          >
            {item.label}
            {item.count !== undefined && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                  selected ? "bg-accent-soft text-accent-soft-foreground" : "bg-surface-secondary text-muted"
                }`}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Short page intro; the full explanation stays one click away. */
function ScenarioHint() {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-2xl border border-separator bg-surface px-3.5 py-2.5">
      <div className="flex items-start gap-2.5">
        <Info size={14} className="mt-0.5 shrink-0 text-muted" aria-hidden />
        <div className="min-w-0 flex-1 text-xs leading-relaxed text-muted">
          <span data-testid="scenarios-hint-short">{zh.scenariosHintShort}</span>
          {open && (
            <p data-testid="scenarios-hint-full" className="mt-1.5 border-t border-separator pt-1.5 leading-relaxed">
              {zh.scenariosHint}
            </p>
          )}
        </div>
        <button
          type="button"
          data-testid="scenarios-hint-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex shrink-0 items-center gap-0.5 whitespace-nowrap pt-0.5 text-[11px] text-muted transition-colors hover:text-foreground"
        >
          {open ? zh.scenariosHintHide : zh.scenariosHintShow}
          {open ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
        </button>
      </div>
    </div>
  );
}

function ScenarioPolicySummary({ policy }: { policy: ScenarioPolicy }) {
  const active = policy.mode !== "off";
  const meta: Array<{ label: string; value: string; mono?: boolean }> = [
    {
      label: zh.scenarioPolicyMetaSources,
      value: policy.allowedSources.length > 0 ? policy.allowedSources.join(" / ") : zh.scenarioValueNone,
    },
    { label: zh.scenarioPolicyMetaMaxStarts, value: `≤ ${policy.maxStartsPerUtcDay} 次` },
    {
      label: zh.scenarioPolicyMetaDailyBudget,
      value: `${policy.dailyBudget.maxTokens} tokens / ${policy.dailyBudget.maxAttempts} 次`,
    },
    {
      label: zh.scenarioPolicyMetaAttemptBudget,
      value: `${policy.perAttemptBudget.maxTokens} tokens / ${policy.perAttemptBudget.maxReflections} 次反思`,
    },
    { label: zh.scenarioPolicyMetaRetention, value: `${policy.retentionDays} 天` },
  ];
  if (policy.approvedEvaluationPackRef) {
    meta.push({ label: zh.scenarioPolicyMetaPack, value: policy.approvedEvaluationPackRef, mono: true });
  }
  if (policy.autoPostCheck) {
    meta.push({ label: zh.scenarioPolicyMetaAutoPostCheck, value: zh.scenarioPolicyAutoPostCheckOn });
  }
  return (
    <div className="text-[11px] leading-relaxed text-muted">
      <span data-testid="scenario-card-policy-desc">{policyModeDescription(policy.mode)}</span>
      {active && (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
          {meta.map((item) => (
            <span key={item.label} className="whitespace-nowrap">
              <span className="text-muted">{`${item.label} `}</span>
              <span className={item.mono ? "font-mono text-foreground" : "text-foreground"}>{item.value}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function ScenarioCard({
  scenario: s,
  stopping,
  deleting,
  onView,
  onEdit,
  onDelete,
  onStopAutomation,
}: {
  scenario: Scenario;
  stopping: boolean;
  deleting: boolean;
  onView: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onStopAutomation: () => void;
}) {
  const allow = s.permissions?.allow ?? [];
  const deny = s.permissions?.deny ?? [];
  return (
    <Card data-testid="scenario-card" data-scenario-id={s.id} className="gap-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span data-testid="scenario-card-name" className="text-sm font-semibold text-foreground">
              {s.name}
            </span>
            <span className="rounded-md bg-surface-secondary px-1.5 py-0.5 font-mono text-[11px] leading-4 text-muted">{s.id}</span>
          </div>
          {s.description && <p className="mt-1 text-xs leading-relaxed text-muted">{s.description}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" size="sm" variant="ghost" data-testid="scenario-view" onPress={onView} className="gap-1">
            <Eye size={13} />
            {zh.scenariosView}
          </Button>
          <Button type="button" size="sm" variant="ghost" data-testid="scenario-edit" onPress={onEdit} className="gap-1">
            <Pencil size={13} />
            {zh.scenariosEdit}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="scenario-delete"
            isDisabled={deleting}
            onPress={onDelete}
            className="gap-1 text-danger hover:bg-danger-soft"
          >
            <Trash2 size={13} />
            {zh.scenariosDelete}
          </Button>
        </div>
      </div>

      <div
        data-testid="scenario-card-policy"
        className="flex flex-col gap-1.5 rounded-xl border border-separator bg-surface-secondary/50 px-3 py-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-foreground">{zh.scenarioPolicyTitle}</span>
            <Chip color={policyModeTone(s.policy.mode)} variant="soft" size="sm">
              {policyShortLabel(s.policy.mode)}
            </Chip>
            <span className="font-mono text-[10px] text-muted">{`r${s.policy.policyRevision}`}</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="scenario-stop-automation"
            isDisabled={stopping}
            onPress={onStopAutomation}
            className="h-6 gap-1 px-2 text-[11px] font-normal text-muted hover:text-foreground"
          >
            <Square size={11} aria-hidden />
            {stopping ? zh.scenarioSaving : zh.scenarioStopAutomation}
          </Button>
        </div>
        <ScenarioPolicySummary policy={s.policy} />
      </div>

      <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <div className="text-[11px] font-medium tracking-wide text-muted">{zh.scenarioSectionRuntime}</div>
          <InfoRow label={zh.scenarioFieldModel}>
            {s.model ? (
              <span className="font-mono text-[11px]">{s.model}</span>
            ) : (
              <span className="text-muted">{zh.scenarioModelDefault}</span>
            )}
          </InfoRow>
          <InfoRow label={zh.scenarioFieldMcp}>
            {s.mcpServers === null ? (
              zh.scenarioValueAll
            ) : s.mcpServers.length === 0 ? (
              <span className="text-muted">{zh.scenarioValueNone}</span>
            ) : (
              <TagList items={s.mcpServers} />
            )}
          </InfoRow>
          <InfoRow label={zh.scenarioFieldSkills}>
            {s.skills === null ? (
              zh.scenarioValueAll
            ) : s.skills.length === 0 ? (
              <span className="text-muted">{zh.scenarioValueNone}</span>
            ) : (
              <TagList items={s.skills} />
            )}
          </InfoRow>
        </div>
        <div className="flex flex-col gap-2">
          <div className="text-[11px] font-medium tracking-wide text-muted">{zh.scenarioSectionAccess}</div>
          <InfoRow label={zh.scenarioFieldAllow}>
            {allow.length > 0 ? <TagList items={allow} tone="accent" /> : <span className="text-muted">{zh.scenarioValueNotAdded}</span>}
          </InfoRow>
          <InfoRow label={zh.scenarioFieldDeny}>
            {deny.length > 0 ? <TagList items={deny} tone="danger" /> : <span className="text-muted">{zh.scenarioValueNotAdded}</span>}
          </InfoRow>
          <InfoRow label={zh.scenarioFieldRules}>
            {s.systemPrompt ? (
              <span className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground" title={s.systemPrompt}>
                {s.systemPrompt}
              </span>
            ) : (
              <span className="text-muted">{zh.scenarioValueNoRules}</span>
            )}
          </InfoRow>
        </div>
      </div>
    </Card>
  );
}

function ModalShell({
  overlayTestId,
  testId,
  title,
  subtitle,
  widthClass = "max-w-2xl",
  nested = false,
  onClose,
  closeTestId,
  headerActions,
  children,
}: {
  overlayTestId?: string;
  testId?: string;
  title: string;
  subtitle?: string;
  widthClass?: string;
  nested?: boolean;
  onClose: () => void;
  closeTestId?: string;
  headerActions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      data-testid={overlayTestId}
      className={`fixed inset-0 ${nested ? "z-[60]" : "z-50"} flex items-center justify-center bg-black/40 p-4`}
      onClick={onClose}
      role="presentation"
    >
      <div
        data-testid={testId}
        className={`flex max-h-[88vh] w-full ${widthClass} flex-col overflow-hidden rounded-2xl border border-separator bg-surface shadow-2xl`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-start justify-between gap-3 border-b border-separator px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">{title}</h2>
            {subtitle && <p className="mt-0.5 break-all font-mono text-[11px] text-muted">{subtitle}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {headerActions}
            <Button
              type="button"
              isIconOnly
              size="sm"
              variant="ghost"
              data-testid={closeTestId}
              aria-label={zh.scenarioViewClose}
              onPress={onClose}
            >
              <X size={15} />
            </Button>
          </div>
        </div>
        <div className="scrollbar-thin flex flex-col gap-4 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}

// ---- Scenario create/edit modal ---------------------------------------------

type ScenarioFormTab = "basic" | "runtime" | "access" | "policy";

function ScenarioFormModal({
  form,
  editingId,
  saving,
  error,
  modelOptions,
  serverNames,
  skillNames,
  unavailableSkillNames,
  onChange,
  onSave,
  onCancel,
}: {
  form: FormState;
  editingId: string | null;
  saving: boolean;
  error: string | null;
  modelOptions: Array<{ value: string; label: string }>;
  serverNames: string[];
  skillNames: string[];
  unavailableSkillNames: string[];
  onChange: (patch: Partial<FormState>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const [tab, setTab] = useState<ScenarioFormTab>("basic");
  const close = () => {
    if (!saving) onCancel();
  };
  const title = editingId ? zh.scenariosEdit : zh.scenariosNew;
  const tabs: Array<{ key: ScenarioFormTab; label: string }> = [
    { key: "basic", label: zh.scenarioFormBasic },
    { key: "runtime", label: zh.scenarioFormRuntime },
    { key: "access", label: zh.scenarioFormAccess },
    { key: "policy", label: zh.scenarioFormPolicy },
  ];
  return (
    <ModalShell
      overlayTestId="scenario-form-overlay"
      testId="scenario-form"
      title={title}
      widthClass="max-w-2xl"
      onClose={close}
      closeTestId="scenario-form-close"
    >
      {error && (
        <AlertBox status="danger" testId="scenario-form-error">
          {error}
        </AlertBox>
      )}

      <ModalTabBar tabs={tabs} active={tab} onChange={setTab} ariaLabel={title} testIdPrefix="scenario-form-tab" />

      {tab === "basic" && (
        <FormSection title={zh.scenarioFormBasic}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-id" className="text-xs text-muted">
                {zh.scenarioIdLabel}
              </Label>
              <Input
                id="scenario-id"
                data-testid="scenario-id"
                fullWidth
                value={form.id}
                disabled={Boolean(editingId)}
                placeholder="crm-assistant"
                onChange={(e) => onChange({ id: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-name" className="text-xs text-muted">
                {zh.scenarioNameLabel}
              </Label>
              <Input
                id="scenario-name"
                data-testid="scenario-name"
                fullWidth
                value={form.name}
                placeholder="CRM 助手"
                onChange={(e) => onChange({ name: e.target.value })}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-description" className="text-xs text-muted">
              {zh.scenarioDescriptionLabel}
            </Label>
            <Input
              id="scenario-description"
              data-testid="scenario-description"
              fullWidth
              value={form.description}
              onChange={(e) => onChange({ description: e.target.value })}
            />
          </div>
        </FormSection>
      )}

      {tab === "runtime" && (
        <FormSection title={zh.scenarioFormRuntime}>
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs text-muted">{zh.scenarioModelLabel}</Label>
            <SelectField
              testId="scenario-model"
              ariaLabel={zh.scenarioModelLabel}
              value={form.model}
              onChange={(value) => onChange({ model: value })}
              options={[{ value: "", label: zh.scenarioModelDefault }, ...modelOptions]}
            />
          </div>

          <div className="flex flex-col gap-2">
            <CheckboxField
              testId="scenario-mcp-all"
              isSelected={form.mcpAll}
              onChange={(selected) => onChange({ mcpAll: selected })}
            >
              <span className="text-sm text-foreground">{zh.scenarioMcpAll}</span>
            </CheckboxField>
            {!form.mcpAll && (
              <div className="flex flex-wrap gap-2 rounded-xl bg-surface-secondary p-3">
                {serverNames.length === 0 ? (
                  <span className="text-xs text-muted">{zh.scenarioMcpNone}</span>
                ) : (
                  serverNames.map((name) => (
                    <div key={name} className="rounded-lg bg-surface px-2.5 py-1.5">
                      <CheckboxField
                        testId={`scenario-mcp-${name}`}
                        isSelected={form.mcpServers.includes(name)}
                        onChange={() => onChange({ mcpServers: toggleItem(form.mcpServers, name) })}
                      >
                        <span className="font-mono text-xs text-foreground">{name}</span>
                      </CheckboxField>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <CheckboxField
              testId="scenario-skills-all"
              isSelected={form.skillsAll}
              onChange={(selected) => onChange({ skillsAll: selected })}
            >
              <span className="text-sm text-foreground">{zh.scenarioSkillsAll}</span>
            </CheckboxField>
            {!form.skillsAll && (
              <div className="flex flex-wrap gap-2 rounded-xl bg-surface-secondary p-3">
                {skillNames.length === 0 ? (
                  <span className="text-xs text-muted">{zh.scenarioSkillsNone}</span>
                ) : (
                  skillNames.map((name) => (
                    <div key={name} className="rounded-lg bg-surface px-2.5 py-1.5">
                      <CheckboxField
                        testId={`scenario-skill-${name}`}
                        isSelected={form.skills.includes(name)}
                        onChange={() => onChange({ skills: toggleItem(form.skills, name) })}
                      >
                        <span className="font-mono text-xs text-foreground">{name}</span>
                        {unavailableSkillNames.includes(name) && (
                          <span className="ml-1 text-[11px] text-warning-soft-foreground" data-testid={`scenario-skill-unavailable-${name}`}>
                            {zh.scenarioSkillUnavailable}
                          </span>
                        )}
                      </CheckboxField>
                    </div>
                  ))
                )}
              </div>
            )}
            {form.id.trim() && (
              <div className="break-all font-mono text-[11px] text-muted">{`$AGENT_HOME/scenarios/${form.id.trim()}/skills/`}</div>
            )}
          </div>
        </FormSection>
      )}

      {tab === "access" && (
        <FormSection title={zh.scenarioFormAccess}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-allow" className="text-xs text-muted">
                {zh.scenarioPermAllow}
              </Label>
              <TextArea
                id="scenario-allow"
                data-testid="scenario-allow"
                fullWidth
                variant="secondary"
                className="min-h-20 font-mono text-xs"
                placeholder={zh.scenarioPermPlaceholder}
                value={form.allowText}
                onChange={(e) => onChange({ allowText: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-deny" className="text-xs text-muted">
                {zh.scenarioPermDeny}
              </Label>
              <TextArea
                id="scenario-deny"
                data-testid="scenario-deny"
                fullWidth
                variant="secondary"
                className="min-h-20 font-mono text-xs"
                placeholder={zh.scenarioPermPlaceholder}
                value={form.denyText}
                onChange={(e) => onChange({ denyText: e.target.value })}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-prompt" className="text-xs text-muted">
              {zh.scenarioPrompt}
            </Label>
            <TextArea
              id="scenario-prompt"
              data-testid="scenario-prompt"
              fullWidth
              variant="secondary"
              className="min-h-28"
              value={form.systemPrompt}
              onChange={(e) => onChange({ systemPrompt: e.target.value })}
            />
          </div>
        </FormSection>
      )}

      {tab === "policy" && (
        <section data-testid="scenario-policy-section" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">{zh.scenarioPolicyTitle}</h3>
            <Chip color={policyModeTone(form.policyMode)} variant="soft" size="sm">
              {policyShortLabel(form.policyMode)}
            </Chip>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs text-muted">{zh.scenarioPolicyModeLabel}</Label>
              <SelectField
                testId="scenario-policy-mode"
                ariaLabel={zh.scenarioPolicyModeLabel}
                value={form.policyMode}
                onChange={(value) => onChange({ policyMode: value as ScenarioPolicyMode })}
                options={[
                  { value: "off", label: zh.scenarioPolicyModeOff },
                  { value: "observe", label: zh.scenarioPolicyModeObserve },
                  { value: "assist", label: zh.scenarioPolicyModeAssist },
                  { value: "improve", label: zh.scenarioPolicyModeImprove },
                ]}
              />
              <div className="text-[11px] leading-relaxed text-muted">{policyModeDescription(form.policyMode)}</div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs text-muted">{zh.scenarioPolicySourcesLabel}</Label>
              <div className="flex flex-wrap gap-3">
                {(["web", "api"] as const).map((source) => (
                  <CheckboxField
                    key={source}
                    testId={`scenario-policy-source-${source}`}
                    isSelected={form.policyAllowedSources.includes(source)}
                    onChange={() =>
                      onChange({
                        policyAllowedSources: form.policyAllowedSources.includes(source)
                          ? form.policyAllowedSources.filter((item) => item !== source)
                          : [...form.policyAllowedSources, source],
                      })
                    }
                  >
                    <span className="text-xs text-foreground">
                      {source === "web" ? zh.scenarioPolicySourceWeb : zh.scenarioPolicySourceApi}
                    </span>
                  </CheckboxField>
                ))}
              </div>
              <div className="text-[11px] text-muted">{zh.scenarioPolicyUnknownSource}</div>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 rounded-xl border border-separator bg-surface-secondary/50 p-3">
            <div className="text-[11px] font-medium tracking-wide text-muted">{zh.scenarioPolicyLimitDaily}</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scenario-policy-max-starts" className="text-xs text-muted">
                  {zh.scenarioPolicyMaxStartsLabel}
                </Label>
                <Input
                  id="scenario-policy-max-starts"
                  data-testid="scenario-policy-max-starts"
                  type="number"
                  min={0}
                  fullWidth
                  value={form.policyMaxStarts}
                  onChange={(e) => onChange({ policyMaxStarts: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scenario-policy-daily-tokens" className="text-xs text-muted">
                  {zh.scenarioPolicyDailyTokensLabel}
                </Label>
                <Input
                  id="scenario-policy-daily-tokens"
                  data-testid="scenario-policy-daily-tokens"
                  type="number"
                  min={0}
                  fullWidth
                  value={form.policyDailyMaxTokens}
                  onChange={(e) => onChange({ policyDailyMaxTokens: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scenario-policy-daily-attempts" className="text-xs text-muted">
                  {zh.scenarioPolicyDailyAttemptsLabel}
                </Label>
                <Input
                  id="scenario-policy-daily-attempts"
                  data-testid="scenario-policy-daily-attempts"
                  type="number"
                  min={0}
                  fullWidth
                  value={form.policyDailyMaxAttempts}
                  onChange={(e) => onChange({ policyDailyMaxAttempts: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scenario-policy-retention" className="text-xs text-muted">
                  {zh.scenarioPolicyRetentionDaysLabel}
                </Label>
                <Input
                  id="scenario-policy-retention"
                  data-testid="scenario-policy-retention-days"
                  type="number"
                  min={1}
                  fullWidth
                  value={form.policyRetentionDays}
                  onChange={(e) => onChange({ policyRetentionDays: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 rounded-xl border border-separator bg-surface-secondary/50 p-3">
            <div className="text-[11px] font-medium tracking-wide text-muted">{zh.scenarioPolicyLimitAttempt}</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scenario-policy-attempt-tokens" className="text-xs text-muted">
                  {zh.scenarioPolicyAttemptTokensLabel}
                </Label>
                <Input
                  id="scenario-policy-attempt-tokens"
                  data-testid="scenario-policy-attempt-tokens"
                  type="number"
                  min={0}
                  fullWidth
                  value={form.policyAttemptMaxTokens}
                  onChange={(e) => onChange({ policyAttemptMaxTokens: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="scenario-policy-attempt-reflections" className="text-xs text-muted">
                  {zh.scenarioPolicyAttemptReflectionsLabel}
                </Label>
                <Input
                  id="scenario-policy-attempt-reflections"
                  data-testid="scenario-policy-attempt-reflections"
                  type="number"
                  min={0}
                  fullWidth
                  value={form.policyAttemptReflections}
                  onChange={(e) => onChange({ policyAttemptReflections: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 rounded-xl border border-separator bg-surface-secondary/50 p-3">
            <div className="text-[11px] font-medium tracking-wide text-muted">{zh.scenarioPolicyPackGroup}</div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-policy-approved-pack" className="text-xs text-muted">
                {zh.scenarioPolicyApprovedPackLabel}
              </Label>
              <Input
                id="scenario-policy-approved-pack"
                data-testid="scenario-policy-approved-pack"
                fullWidth
                value={form.policyApprovedPackRef}
                onChange={(e) => onChange({ policyApprovedPackRef: e.target.value })}
              />
            </div>
            <CheckboxField
              testId="scenario-policy-auto-post-check"
              isSelected={form.policyAutoPostCheck}
              onChange={(selected) => onChange({ policyAutoPostCheck: selected })}
            >
              <span className="text-xs text-foreground">{zh.scenarioPolicyAutoPostCheckLabel}</span>
            </CheckboxField>
          </div>

          <div
            data-testid="scenario-policy-summary"
            className="rounded-lg border border-separator bg-surface px-3 py-2 text-[11px] leading-relaxed text-muted"
          >
            <div className="mb-1 font-semibold text-foreground">{zh.scenarioPolicySummaryTitle}</div>
            <div>{`当前模式：${policyModeLabel(form.policyMode)}`}</div>
            <div>{policySummaryText(form)}</div>
          </div>
        </section>
      )}

      <div className="flex items-center gap-2 border-t border-separator pt-4">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-save"
          isDisabled={saving}
          onPress={onSave}
        >
          {saving ? zh.scenarioSaving : editingId ? zh.scenarioSave : zh.scenarioCreate}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-cancel"
          isDisabled={saving}
          onPress={onCancel}
        >
          {zh.scenarioCancel}
        </Button>
      </div>
    </ModalShell>
  );
}

// ---- Scenario skill / prompt edit modals ------------------------------------

function ScenarioSkillFormModal({
  scenarioId,
  skill,
  onClose,
  onSaved,
}: {
  scenarioId: string;
  skill: SkillDetail | null;
  onClose: () => void;
  onSaved: (resources: ScenarioResources) => void;
}) {
  const existing = skill;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState(existing?.content ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = () => {
    if (!saving) onClose();
  };

  const submit = async () => {
    if (saving) return;
    setError(null);
    if (existing) {
      if (!content.trim()) {
        setError(zh.scenarioSkillContentRequired);
        return;
      }
      setSaving(true);
      try {
        const updated = await api.updateScenarioSkill(scenarioId, existing.name, { content });
        onSaved(updated);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setSaving(false);
      }
      return;
    }
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName || !trimmedDescription) {
      setError(zh.scenarioSkillNameRequired);
      return;
    }
    setSaving(true);
    try {
      const updated = await api.createScenarioSkill(scenarioId, {
        name: trimmedName,
        description: trimmedDescription,
        ...(content.trim() ? { content } : {}),
      });
      onSaved(updated);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      overlayTestId="scenario-skill-form-overlay"
      testId="scenario-skill-form"
      title={existing ? zh.scenarioSkillEditTitle : zh.scenarioSkillNewTitle}
      subtitle={`$AGENT_HOME/scenarios/${scenarioId}/skills/`}
      widthClass="max-w-xl"
      nested
      onClose={close}
      closeTestId="scenario-skill-close"
    >
      {existing ? (
        <>
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-muted">{zh.scenarioSkillNameLabel}</span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-semibold text-foreground">{existing.name}</span>
              <Chip color={existing.enabled ? "accent" : "warning"} variant="soft" size="sm">
                {existing.enabled ? zh.skillEnabled : zh.skillDisabled}
              </Chip>
            </div>
            <div className="break-all font-mono text-[10px] text-muted">{existing.filePath}</div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-skill-content" className="text-xs text-muted">
              {zh.scenarioSkillContentEditLabel}
            </Label>
            <div className="text-[11px] text-muted">{zh.scenarioSkillEditHint}</div>
            <TextArea
              id="scenario-skill-content"
              data-testid="scenario-skill-content"
              fullWidth
              variant="secondary"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={14}
              className="resize-y font-mono text-xs"
            />
          </div>
        </>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-skill-name" className="text-xs text-muted">
                {zh.scenarioSkillNameLabel}
              </Label>
              <Input
                id="scenario-skill-name"
                data-testid="scenario-skill-name"
                fullWidth
                value={name}
                placeholder={zh.scenarioSkillNamePlaceholder}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scenario-skill-description" className="text-xs text-muted">
                {zh.scenarioSkillDescriptionLabel}
              </Label>
              <Input
                id="scenario-skill-description"
                data-testid="scenario-skill-description"
                fullWidth
                value={description}
                placeholder={zh.scenarioSkillDescriptionPlaceholder}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="scenario-skill-content" className="text-xs text-muted">
              {zh.scenarioSkillContentLabel}
            </Label>
            <TextArea
              id="scenario-skill-content"
              data-testid="scenario-skill-content"
              fullWidth
              variant="secondary"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={10}
              className="resize-y font-mono text-xs"
              placeholder={zh.scenarioSkillContentPlaceholder}
            />
          </div>
          <div className="break-all font-mono text-[11px] text-muted">
            {`$AGENT_HOME/scenarios/${scenarioId}/skills/<name>/SKILL.md`}
          </div>
        </>
      )}
      {error && (
        <AlertBox status="danger" testId="scenario-skill-form-error">
          {error}
        </AlertBox>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-skill-save"
          isDisabled={saving}
          onPress={() => void submit()}
        >
          {saving ? zh.scenarioSkillSaving : zh.scenarioSkillSave}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-skill-cancel"
          isDisabled={saving}
          onPress={onClose}
        >
          {zh.scenarioSkillCancel}
        </Button>
      </div>
    </ModalShell>
  );
}

function ScenarioPromptFormModal({
  scenarioId,
  prompt,
  onClose,
  onSaved,
}: {
  scenarioId: string;
  prompt: ScenarioPromptSnippet | null;
  onClose: () => void;
  onSaved: (resources: ScenarioResources) => void;
}) {
  const existing = prompt;
  const [name, setName] = useState("");
  const [content, setContent] = useState(existing?.content ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = () => {
    if (!saving) onClose();
  };

  const submit = async () => {
    if (saving) return;
    setError(null);
    if (!content.trim()) {
      setError(zh.scenarioPromptContentRequired);
      return;
    }
    if (existing) {
      setSaving(true);
      try {
        const updated = await api.updateScenarioPrompt(scenarioId, existing.name, { content });
        onSaved(updated);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setSaving(false);
      }
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(zh.scenarioPromptNameRequired);
      return;
    }
    setSaving(true);
    try {
      const updated = await api.createScenarioPrompt(scenarioId, { name: trimmedName, content });
      onSaved(updated);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      overlayTestId="scenario-prompt-form-overlay"
      testId="scenario-prompt-form"
      title={existing ? zh.scenarioPromptEditTitle : zh.scenarioPromptNewTitle}
      subtitle={`$AGENT_HOME/scenarios/${scenarioId}/prompts/`}
      widthClass="max-w-xl"
      nested
      onClose={close}
      closeTestId="scenario-prompt-close"
    >
      {existing ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted">{zh.scenarioPromptNameLabel}</span>
          <span className="font-mono text-sm font-semibold text-foreground">{`${existing.name}.md`}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="scenario-prompt-name" className="text-xs text-muted">
            {zh.scenarioPromptNameLabel}
          </Label>
          <Input
            id="scenario-prompt-name"
            data-testid="scenario-prompt-name"
            fullWidth
            value={name}
            placeholder={zh.scenarioPromptNamePlaceholder}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="scenario-prompt-content" className="text-xs text-muted">
          {zh.scenarioPromptContentLabel}
        </Label>
        <TextArea
          id="scenario-prompt-content"
          data-testid="scenario-prompt-content"
          fullWidth
          variant="secondary"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={10}
          className="resize-y font-mono text-xs"
          placeholder={zh.scenarioPromptContentPlaceholder}
        />
      </div>
      {error && (
        <AlertBox status="danger" testId="scenario-prompt-form-error">
          {error}
        </AlertBox>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-prompt-save"
          isDisabled={saving}
          onPress={() => void submit()}
        >
          {saving ? zh.scenarioPromptSaving : zh.scenarioPromptSave}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-prompt-cancel"
          isDisabled={saving}
          onPress={onClose}
        >
          {zh.scenarioPromptCancel}
        </Button>
      </div>
    </ModalShell>
  );
}

// ---- Scenario view modal (with skill/prompt management) ---------------------

type ScenarioViewTab = "rules" | "skills" | "prompts" | "policy";

function ScenarioViewModal({
  scenario,
  resources,
  loading,
  error,
  onClose,
  onEditScenario,
  onChanged,
}: {
  scenario: Scenario;
  resources: ScenarioResources | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onEditScenario: (scenario: Scenario) => void;
  onChanged: (resources: ScenarioResources) => void;
}) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tab, setTab] = useState<ScenarioViewTab>("rules");
  const [expandedSkills, setExpandedSkills] = useState<Set<string>>(new Set());
  const [expandedPrompts, setExpandedPrompts] = useState<Set<string>>(new Set());
  const [skillEditor, setSkillEditor] = useState<{ mode: "create" } | { mode: "edit"; skill: SkillDetail } | null>(null);
  const [promptEditor, setPromptEditor] = useState<
    { mode: "create" } | { mode: "edit"; prompt: ScenarioPromptSnippet } | null
  >(null);

  const toggleExpanded = (setter: (updater: (prev: Set<string>) => Set<string>) => void, name: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const current = resources?.scenario ?? scenario;
  const whitelist =
    current.skills === null
      ? zh.scenarioViewWhitelistAll
      : current.skills.length > 0
        ? current.skills.join("、")
        : zh.scenarioViewWhitelistNone;

  const removeSkill = async (skill: SkillDetail) => {
    if (busyKey) return;
    if (!window.confirm(zh.scenarioSkillDeleteConfirm)) return;
    setBusyKey(`skill:${skill.name}`);
    setActionError(null);
    try {
      onChanged(await api.deleteScenarioSkill(current.id, skill.name));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  const removePrompt = async (prompt: ScenarioPromptSnippet) => {
    if (busyKey) return;
    if (!window.confirm(zh.scenarioPromptDeleteConfirm)) return;
    setBusyKey(`prompt:${prompt.name}`);
    setActionError(null);
    try {
      onChanged(await api.deleteScenarioPrompt(current.id, prompt.name));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaved = (updated: ScenarioResources) => {
    onChanged(updated);
  };

  const tabs: Array<{ key: ScenarioViewTab; label: string; count?: number }> = [
    { key: "rules", label: zh.scenarioViewRules },
    { key: "skills", label: zh.scenarioViewSkills, count: resources?.skills.length ?? 0 },
    { key: "prompts", label: zh.scenarioViewPrompts, count: resources?.prompts.length ?? 0 },
    { key: "policy", label: zh.scenarioViewTabPolicy },
  ];

  return (
    <ModalShell
      overlayTestId="scenario-view-overlay"
      testId="scenario-view-modal"
      title={current.name}
      subtitle={current.id}
      widthClass="max-w-3xl"
      onClose={onClose}
      closeTestId="scenario-view-close"
      headerActions={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="scenario-view-edit-scenario"
          onPress={() => onEditScenario(current)}
          className="gap-1"
        >
          <Pencil size={13} />
          {zh.scenariosEdit}
        </Button>
      }
    >
      {loading && <LoadingState label={zh.scenarioViewLoading} className="py-10" />}
      {error && (
        <AlertBox status="danger" testId="scenario-view-error">
          {error}
        </AlertBox>
      )}
      {actionError && (
        <AlertBox status="danger" testId="scenario-view-action-error">
          {actionError}
        </AlertBox>
      )}
      {!loading && !error && resources && (
        <>
          <ModalTabBar
            tabs={tabs}
            active={tab}
            ariaLabel={zh.scenariosViewTitle}
            testIdPrefix="scenario-view-tab"
            onChange={(key) => {
              setActionError(null);
              setTab(key);
            }}
          />

          {tab === "rules" && (
            <section data-testid="scenario-view-rules" className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold text-foreground">{zh.scenarioViewRules}</h3>
              {current.systemPrompt ? (
                <ScenarioResourcePre testId="scenario-view-rules-content">{current.systemPrompt}</ScenarioResourcePre>
              ) : (
                <div className="rounded-xl bg-surface-secondary px-3 py-2 text-xs text-muted">
                  {zh.scenarioViewRulesEmpty}
                </div>
              )}
            </section>
          )}

          {tab === "skills" && (
            <section data-testid="scenario-view-skills" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    {zh.scenarioViewSkills}
                    <span className="rounded-full bg-surface-secondary px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted">
                      {resources.skills.length}
                    </span>
                  </h3>
                  <div className="mt-1 text-[11px] text-muted">{`${zh.scenarioViewWhitelist}：${whitelist}`}</div>
                  <div className="mt-0.5 break-all font-mono text-[10px] text-muted">{`$AGENT_HOME/scenarios/${current.id}/skills/`}</div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="scenario-skill-add"
                  onPress={() => {
                    setActionError(null);
                    setSkillEditor({ mode: "create" });
                  }}
                  className="gap-1"
                >
                  <Plus size={13} />
                  {zh.scenarioViewSkillsAdd}
                </Button>
              </div>
              {resources.skills.length === 0 ? (
                <div
                  data-testid="scenario-view-skills-empty"
                  className="rounded-xl border border-dashed border-separator bg-surface-secondary/50 px-3 py-6 text-center text-xs text-muted"
                >
                  {zh.scenarioViewSkillsEmpty}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {resources.skills.map((skill) => {
                    const deleting = busyKey === `skill:${skill.name}`;
                    const expanded = expandedSkills.has(skill.name);
                    return (
                      <div
                        key={skill.name}
                        data-testid="scenario-view-skill"
                        data-skill={skill.name}
                        className="flex flex-col rounded-xl border border-separator bg-surface-secondary/50 px-3 py-2.5"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span data-testid="scenario-view-skill-name" className="font-mono text-xs font-semibold text-foreground">
                                {skill.name}
                              </span>
                              <Chip color={skill.enabled ? "accent" : "warning"} variant="soft" size="sm">
                                {skill.enabled ? zh.skillEnabled : zh.skillDisabled}
                              </Chip>
                            </div>
                            {skill.description && (
                              <div className="text-xs leading-relaxed text-foreground">{skill.description}</div>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`scenario-skill-toggle-${skill.name}`}
                              onPress={() => toggleExpanded(setExpandedSkills, skill.name)}
                              className="gap-1 px-2"
                            >
                              {expanded ? <EyeOff size={12} /> : <Eye size={12} />}
                              {expanded ? zh.skillHide : zh.skillView}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`scenario-skill-edit-${skill.name}`}
                              isDisabled={Boolean(busyKey)}
                              onPress={() => {
                                setActionError(null);
                                setSkillEditor({ mode: "edit", skill });
                              }}
                              className="gap-1 px-2"
                            >
                              <Pencil size={12} />
                              {zh.scenariosEdit}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`scenario-skill-delete-${skill.name}`}
                              isDisabled={Boolean(busyKey)}
                              onPress={() => void removeSkill(skill)}
                              className="gap-1 px-2 text-danger hover:bg-danger-soft"
                            >
                              <Trash2 size={12} />
                              {deleting ? zh.scenarioDeleting : zh.scenariosDelete}
                            </Button>
                          </div>
                        </div>
                        <div className="mt-1.5 truncate font-mono text-[10px] text-muted" title={skill.filePath}>
                          {skill.filePath}
                        </div>
                        {expanded && (
                          <ScenarioResourcePre testId="scenario-view-skill-content">{skill.content}</ScenarioResourcePre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {tab === "prompts" && (
            <section data-testid="scenario-view-prompts" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    {zh.scenarioViewPrompts}
                    <span className="rounded-full bg-surface-secondary px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted">
                      {resources.prompts.length}
                    </span>
                  </h3>
                  <div className="mt-0.5 break-all font-mono text-[10px] text-muted">{`$AGENT_HOME/scenarios/${current.id}/prompts/`}</div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="scenario-prompt-add"
                  onPress={() => {
                    setActionError(null);
                    setPromptEditor({ mode: "create" });
                  }}
                  className="gap-1"
                >
                  <Plus size={13} />
                  {zh.scenarioViewPromptsAdd}
                </Button>
              </div>
              {resources.prompts.length === 0 ? (
                <div
                  data-testid="scenario-view-prompts-empty"
                  className="rounded-xl border border-dashed border-separator bg-surface-secondary/50 px-3 py-6 text-center text-xs text-muted"
                >
                  {zh.scenarioViewPromptsEmpty}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {resources.prompts.map((prompt) => {
                    const deleting = busyKey === `prompt:${prompt.name}`;
                    const expanded = expandedPrompts.has(prompt.name);
                    return (
                      <div
                        key={prompt.name}
                        data-testid="scenario-view-prompt"
                        data-prompt={prompt.name}
                        className="flex flex-col rounded-xl border border-separator bg-surface-secondary/50 px-3 py-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div
                            data-testid="scenario-view-prompt-name"
                            className="min-w-0 truncate font-mono text-xs font-semibold text-foreground"
                          >
                            {`${prompt.name}.md`}
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`scenario-prompt-toggle-${prompt.name}`}
                              onPress={() => toggleExpanded(setExpandedPrompts, prompt.name)}
                              className="gap-1 px-2"
                            >
                              {expanded ? <EyeOff size={12} /> : <Eye size={12} />}
                              {expanded ? zh.skillHide : zh.skillView}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`scenario-prompt-edit-${prompt.name}`}
                              isDisabled={Boolean(busyKey)}
                              onPress={() => {
                                setActionError(null);
                                setPromptEditor({ mode: "edit", prompt });
                              }}
                              className="gap-1 px-2"
                            >
                              <Pencil size={12} />
                              {zh.scenariosEdit}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`scenario-prompt-delete-${prompt.name}`}
                              isDisabled={Boolean(busyKey)}
                              onPress={() => void removePrompt(prompt)}
                              className="gap-1 px-2 text-danger hover:bg-danger-soft"
                            >
                              <Trash2 size={12} />
                              {deleting ? zh.scenarioDeleting : zh.scenariosDelete}
                            </Button>
                          </div>
                        </div>
                        {expanded && (
                          <ScenarioResourcePre testId="scenario-view-prompt-content">{prompt.content}</ScenarioResourcePre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {tab === "policy" && (
            <section data-testid="scenario-view-experience-policy" className="flex flex-col gap-2">
              <ExperiencePolicyPanel scenarioId={current.id} />
            </section>
          )}
        </>
      )}
      {skillEditor && (
        <ScenarioSkillFormModal
          scenarioId={current.id}
          skill={skillEditor.mode === "edit" ? skillEditor.skill : null}
          onClose={() => setSkillEditor(null)}
          onSaved={(updated) => {
            setSkillEditor(null);
            handleSaved(updated);
          }}
        />
      )}
      {promptEditor && (
        <ScenarioPromptFormModal
          scenarioId={current.id}
          prompt={promptEditor.mode === "edit" ? promptEditor.prompt : null}
          onClose={() => setPromptEditor(null)}
          onSaved={(updated) => {
            setPromptEditor(null);
            handleSaved(updated);
          }}
        />
      )}
    </ModalShell>
  );
}

// ---- Page ------------------------------------------------------------------

export function ScenariosPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [config, setConfig] = useState<RuntimeConfig | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [viewScenario, setViewScenario] = useState<Scenario | null>(null);
  const [viewResources, setViewResources] = useState<ScenarioResources | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);
  const viewRequestRef = useRef(0);
  const viewScenarioIdRef = useRef<string | null>(null);
  const policyBaselineRef = useRef<string | null>(null);
  const initialPolicyModeRef = useRef<ScenarioPolicyMode>("off");
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, cfg, skillList, mcpStatus] = await Promise.all([
        api.listScenarios(),
        api.getConfig(),
        api.getSkills().catch(() => [] as SkillInfo[]),
        api.getMcpStatus().catch(() => null),
      ]);
      setScenarios(list);
      setConfig(cfg);
      setSkills(skillList);
      setMcpServers((mcpStatus?.servers ?? []).map((s) => s.name));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    // Unmount invalidates any pending view request.
    viewRequestRef.current += 1;
    viewScenarioIdRef.current = null;
  }, []);

  const modelOptions = useMemo(() => {
    const list = (config?.models ?? []).map((m) => ({ value: `${m.provider}/${m.id}`, label: `${m.label}（${m.provider}/${m.id}）` }));
    if (form?.model && !list.some((m) => m.value === form.model)) {
      list.unshift({ value: form.model, label: form.model });
    }
    return list;
  }, [config, form?.model]);

  const serverNames = useMemo(() => {
    const names = new Set<string>(mcpServers);
    for (const s of scenarios) for (const name of s.mcpServers ?? []) names.add(name);
    for (const name of form?.mcpServers ?? []) names.add(name);
    return [...names].sort();
  }, [mcpServers, scenarios, form?.mcpServers]);

  const skillNames = useMemo(() => {
    const names = new Set<string>();
    for (const s of skills) {
      // Scenario-private skills are only offered while editing their own scenario.
      if (s.source === "scenario" && s.scenarioId !== editingId) continue;
      names.add(s.name);
    }
    // Keep names already selected on this scenario so they stay visible (and removable).
    for (const name of form?.skills ?? []) names.add(name);
    return [...names].sort();
  }, [skills, editingId, form?.skills]);

  const unavailableSkillNames = useMemo(() => {
    const available = new Set<string>();
    for (const s of skills) {
      if (s.source === "scenario" && s.scenarioId !== editingId) continue;
      available.add(s.name);
    }
    return (form?.skills ?? []).filter((name) => !available.has(name));
  }, [skills, editingId, form?.skills]);

  const startNew = () => {
    setEditingId(null);
    setFormError(null);
    policyBaselineRef.current = null;
    initialPolicyModeRef.current = "off";
    setForm({
      ...EMPTY_FORM,
      policyAllowedSources: [...EMPTY_FORM.policyAllowedSources],
      policyDailyBudget: { ...EMPTY_FORM.policyDailyBudget },
      policyAttemptBudget: { ...EMPTY_FORM.policyAttemptBudget },
      mcpServers: [],
      skills: [],
    });
  };

  const startEdit = (s: Scenario) => {
    // Entering edit invalidates any in-flight view request.
    viewRequestRef.current += 1;
    setEditingId(s.id);
    setFormError(null);
    policyBaselineRef.current = JSON.stringify(policyInputFromPolicy(s.policy));
    initialPolicyModeRef.current = s.policy.mode;
    setForm(toForm(s));
  };

  const closeForm = () => {
    setForm(null);
    setEditingId(null);
    setFormError(null);
  };

  const openView = async (s: Scenario) => {
    const requestId = ++viewRequestRef.current;
    viewScenarioIdRef.current = s.id;
    setViewScenario(s);
    setViewResources(null);
    setViewError(null);
    setViewLoading(true);
    try {
      const resources = await api.getScenarioResources(s.id);
      if (viewRequestRef.current !== requestId || viewScenarioIdRef.current !== s.id)
        return;
      setViewResources(resources);
      setViewScenario(resources.scenario);
    } catch (err) {
      // Late failures from a closed/switched view must not overwrite the current view's state.
      if (viewRequestRef.current !== requestId || viewScenarioIdRef.current !== s.id)
        return;
      setViewError(errorText(err));
    } finally {
      if (viewRequestRef.current === requestId && viewScenarioIdRef.current === s.id)
        setViewLoading(false);
    }
  };

  const closeView = () => {
    viewRequestRef.current += 1;
    viewScenarioIdRef.current = null;
    setViewScenario(null);
    setViewResources(null);
    setViewError(null);
    setViewLoading(false);
  };

  const handleResourcesChanged = (updated: ScenarioResources) => {
    if (viewScenarioIdRef.current !== updated.scenario.id)
      return;
    setViewResources(updated);
    setViewScenario(updated.scenario);
    setScenarios((prev) => prev.map((s) => (s.id === updated.scenario.id ? updated.scenario : s)));
    void load();
  };

  const update = (patch: Partial<FormState>) => setForm((prev) => (prev ? { ...prev, ...patch } : prev));

  const save = async () => {
    if (!form || saving) return;
    const id = form.id.trim();
    const name = form.name.trim();
    if (!id || !name) {
      setFormError(zh.scenarioIdRequired);
      return;
    }
    const allow = splitLines(form.allowText);
    const deny = splitLines(form.denyText);
    const policyInput = policyInputFromForm(form);
    const policySnapshot = JSON.stringify(policyInput);
    const defaultPolicySnapshot = JSON.stringify({ ...policyInputFromForm(EMPTY_FORM), approvedEvaluationPackRef: policyInput.approvedEvaluationPackRef });
    const policyChanged = editingId
      ? policySnapshot !== policyBaselineRef.current
      : form.policyMode !== "off" || policySnapshot !== defaultPolicySnapshot;
    if (
      policyChanged &&
      (form.policyMode === "assist" || form.policyMode === "improve") &&
      (!editingId || POLICY_MODE_RANK[form.policyMode] > POLICY_MODE_RANK[initialPolicyModeRef.current])
    ) {
      const summary = policySummaryText(form);
      if (!window.confirm(`${zh.scenarioPolicyUpgradeConfirm}\n\n${summary}`)) return;
    }
    const input: ScenarioInput = {
      id,
      name,
      description: form.description.trim(),
      model: form.model ? form.model : null,
      mcpServers: form.mcpAll ? null : form.mcpServers,
      skills: form.skillsAll ? null : form.skills,
      permissions: allow.length > 0 || deny.length > 0 ? { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } : null,
      systemPrompt: form.systemPrompt,
      ...(policyChanged ? { policy: policyInput } : {}),
    };
    setSaving(true);
    setFormError(null);
    try {
      if (editingId) await api.updateScenario(editingId, input);
      else await api.createScenario(input);
      setForm(null);
      setEditingId(null);
      await load();
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (s: Scenario) => {
    if (busyId) return;
    if (!window.confirm(zh.scenariosDeleteConfirm)) return;
    setBusyId(s.id);
    setError(null);
    try {
      await api.deleteScenario(s.id);
      if (editingId === s.id) closeForm();
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const stopAutomation = async (s: Scenario) => {
    if (stoppingId) return;
    if (!window.confirm(zh.scenarioStopAutomationConfirm)) return;
    setStoppingId(s.id);
    setError(null);
    try {
      const result = await api.stopAllAutomation({
        scenarioId: s.id,
        requestId: `ui-stop:${s.id}:${Date.now()}`,
      });
      if (result.failed.length > 0) setError(zh.scenarioStopAutomationFailed);
      else if (result.total === 0) setError(zh.scenarioStopAutomationNone);
      else await load();
      if (result.total > 0 && result.failed.length === 0) setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStoppingId(null);
    }
  };

  return (
    <SettingsLayout
      testId="scenarios-page"
      title={zh.scenariosTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="scenario-new"
          onPress={startNew}
          className="gap-1.5"
        >
          <Plus size={14} />
          {zh.scenariosNew}
        </Button>
      }
    >
      <ScenarioHint />
      {error && (
        <AlertBox status="danger" testId="scenario-error">
          {error}
        </AlertBox>
      )}

      {loading && !scenarios.length && <LoadingState label={zh.scenariosLoading} className="py-10" />}
      {!loading && scenarios.length === 0 && !form && (
        <div className="rounded-2xl border border-dashed border-border bg-surface px-4 py-10 text-center text-sm text-muted">
          {zh.scenariosEmpty}
        </div>
      )}
      {scenarios.length > 0 && (
        <div className="flex flex-col gap-3">
          {scenarios.map((s) => (
            <ScenarioCard
              key={s.id}
              scenario={s}
              stopping={stoppingId === s.id}
              deleting={busyId === s.id}
              onView={() => void openView(s)}
              onEdit={() => startEdit(s)}
              onDelete={() => void remove(s)}
              onStopAutomation={() => void stopAutomation(s)}
            />
          ))}
        </div>
      )}

      <VersionHistoryPanel collapsible hideWhenEmpty />

      {form && (
        <ScenarioFormModal
          form={form}
          editingId={editingId}
          saving={saving}
          error={formError}
          modelOptions={modelOptions}
          serverNames={serverNames}
          skillNames={skillNames}
          unavailableSkillNames={unavailableSkillNames}
          onChange={update}
          onSave={() => void save()}
          onCancel={closeForm}
        />
      )}

      {viewScenario && (
        <ScenarioViewModal
          scenario={viewScenario}
          resources={viewResources}
          loading={viewLoading}
          error={viewError}
          onClose={closeView}
          onEditScenario={(s) => {
            closeView();
            startEdit(s);
          }}
          onChanged={handleResourcesChanged}
        />
      )}
    </SettingsLayout>
  );
}
