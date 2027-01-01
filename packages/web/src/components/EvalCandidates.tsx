import { useState, type ReactNode } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { X } from "lucide-react";
import type {
  EvalCandidateKind,
  EvalCandidateTarget,
  EvalCycleReport,
  EvalProposal,
  EvalProposalStatus,
  EvalReportCandidate,
  UpdateEvalProposalInput,
} from "@reprise-lab/protocol";
import { VersionHistoryPanel } from "./VersionHistoryPanel";
import { zh } from "../i18n/zh";
import {
  CandidateDetailBody,
  candidateSourceLabel,
  deltaColor,
  fmtDelta,
  fmtScore,
  targetLabel,
} from "./EvalReport";
import { AlertBox, CheckboxField } from "./ui";

export interface CandidateHandlers {
  busy: string | null;
  readOnly: boolean;
  invalidCriteria?: boolean;
  executionErrors?: Set<string>;
  onOpenDetail: (key: string) => void;
  onEvaluateProposal: (proposal: EvalProposal) => void;
  onRejectProposal: (proposal: EvalProposal) => void;
  onApproveProposal: (candidate: EvalReportCandidate, proposal: EvalProposal) => void;
  onApproveEvolution: (candidate: EvalReportCandidate) => void;
  onMaterializeCandidate: (candidate: EvalReportCandidate) => void;
  onSaveProposal: (proposal: EvalProposal, input: UpdateEvalProposalInput, evaluate: boolean) => Promise<boolean>;
}

interface ResolvedCandidate {
  candidate: EvalReportCandidate;
  proposal: EvalProposal | undefined;
  fromEvolution: boolean;
  canApprove: boolean;
  canEdit: boolean;
  canEvaluate: boolean;
  canMaterialize: boolean;
  canReject: boolean;
  statusLabel: string;
  statusColor: "success" | "danger" | "warning" | "default" | "accent";
}

function proposalStatusLabel(status: EvalProposalStatus): string {
  switch (status) {
    case "passed":
      return zh.candidateStatusApprovable;
    case "failed":
      return zh.candidateStatusFailed;
    case "checks_failed":
      return zh.candidateStatusChecksFailed;
    case "promoted":
      return zh.candidateStatusPromoted;
    case "rejected":
      return zh.candidateStatusRejected;
    default:
      return zh.candidateStatusDraft;
  }
}

function proposalStatusColor(status: EvalProposalStatus): ResolvedCandidate["statusColor"] {
  switch (status) {
    case "passed":
      return "success";
    case "failed":
    case "checks_failed":
      return "danger";
    case "promoted":
      return "accent";
    case "rejected":
      return "default";
    default:
      return "warning";
  }
}

function resolveCandidate(candidate: EvalReportCandidate, proposals: EvalProposal[], executionErrors?: Set<string>): ResolvedCandidate {
  const proposal = candidate.proposalId ? proposals.find((p) => p.id === candidate.proposalId) : undefined;
  const fromEvolution = !proposal && Boolean(candidate.evolutionId);
  const lockable = Boolean(proposal) && proposal!.status !== "promoted" && proposal!.status !== "rejected";
  const approvalIssue = candidate.approvalIssue;
  const canApprove = proposal
    ? proposal.status === "passed" && proposal.gatePassed === true && !approvalIssue
    : candidate.status === "feasible" && candidate.gatePassed === true && !candidate.error && fromEvolution && !approvalIssue;
  const canMaterialize =
    fromEvolution && !candidate.proposalId && candidate.status === "feasible" && candidate.gatePassed === true && !candidate.error && !approvalIssue;
  let statusLabel: string;
  let statusColor: ResolvedCandidate["statusColor"];
  if (candidate.runId && executionErrors?.has(candidate.runId) && candidate.status === "infeasible") {
    statusLabel = zh.evalsExecutionError;
    statusColor = "warning";
  } else if (proposal && approvalIssue && proposal.status === "passed") {
    statusLabel = zh.candidateNeedsReevaluate;
    statusColor = "warning";
  } else if (proposal) {
    statusLabel = proposal.status === "draft" && proposal.quickCheck
      ? (proposal.quickCheck.passed ? zh.evalsQuickCheckPassed : zh.evalsQuickCheckFailed)
      : proposalStatusLabel(proposal.status);
    statusColor = proposalStatusColor(proposal.status);
  } else if (candidate.status === "feasible") {
    statusLabel = approvalIssue ? zh.candidateNeedsReevaluate : canApprove ? zh.candidateStatusApprovable : zh.candidateStatusInfeasible;
    statusColor = approvalIssue ? "warning" : canApprove ? "success" : "danger";
  } else if (candidate.status === "infeasible") {
    statusLabel = zh.candidateStatusInfeasible;
    statusColor = "danger";
  } else if (candidate.status === "checks_failed") {
    statusLabel = zh.candidateStatusChecksFailed;
    statusColor = "danger";
  } else if (candidate.status === "evaluating") {
    statusLabel = zh.candidateStatusEvaluating;
    statusColor = "warning";
  } else if (candidate.status === "promoted") {
    statusLabel = zh.candidateStatusPromoted;
    statusColor = "accent";
  } else if (candidate.status === "rejected") {
    statusLabel = zh.candidateStatusRejected;
    statusColor = "default";
  } else {
    statusLabel = zh.candidateStatusDraft;
    statusColor = "warning";
  }
  return {
    candidate,
    proposal,
    fromEvolution,
    canApprove,
    canEdit: lockable,
    canEvaluate: lockable,
    canMaterialize,
    canReject: lockable,
    statusLabel,
    statusColor,
  };
}

export function targetOptionLabel(target: EvalCandidateTarget): string {
  switch (target) {
    case "scenario_skill":
      return zh.evalsTargetScenarioSkill;
    case "scenario_prompt":
      return `${zh.evalsTargetScenarioPrompt}（追加，需命名）`;
    case "scenario_system_prompt":
      return `${zh.evalsTargetScenarioSystemPrompt}（整体替换）`;
    case "global_skill":
      return zh.evalsTargetGlobalSkill;
    case "global_prompt":
      return zh.evalsTargetGlobalPrompt;
  }
}

function targetOptions(kind: EvalCandidateKind, scenarioBound: boolean): EvalCandidateTarget[] {
  if (kind === "skill") {
    return scenarioBound ? ["scenario_skill"] : ["global_skill"];
  }
  return scenarioBound ? ["scenario_prompt", "scenario_system_prompt"] : ["global_prompt"];
}

function effectiveTarget(candidate: EvalReportCandidate): EvalCandidateTarget {
  return candidate.target;
}

function failedMechanical(candidate: EvalReportCandidate) {
  return candidate.mechanicalChecks.filter((check) => !check.passed);
}

function CandidateActions({
  resolved,
  handlers,
  includeDetail,
}: {
  resolved: ResolvedCandidate;
  handlers: CandidateHandlers;
  includeDetail: boolean;
}) {
  const { candidate, proposal, canApprove, canEvaluate, canMaterialize, canReject, fromEvolution } = resolved;
  const busy = handlers.busy;
  if (handlers.readOnly) return null;
  const evaluating = proposal ? busy === `prop:${proposal.id}:evaluate` : false;
  const approving =
    proposal ? busy === `prop:${proposal.id}:approve` : busy === `evolution:${candidate.evolutionId}:${candidate.id}:approve`;
  const materializing = busy === `evolution:${candidate.evolutionId}:${candidate.id}:materialize`;
  const rejecting = proposal ? busy === `prop:${proposal.id}:reject` : false;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {includeDetail && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="candidate-open-detail"
          onPress={() => handlers.onOpenDetail(candidate.key)}
        >
          {zh.candidateOpenDetail}
        </Button>
      )}
      {proposal && canEvaluate && (proposal.status !== "passed" || Boolean(candidate.approvalIssue)) && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="candidate-evaluate"
          isDisabled={busy !== null || handlers.invalidCriteria}
          onPress={() => handlers.onEvaluateProposal(proposal)}
        >
          {evaluating
            ? zh.candidateEvaluating
            : proposal.status === "draft"
              ? (proposal.quickCheck ? zh.evalsQuickCheckEvaluateFull : zh.candidateEvaluate)
              : zh.candidateReevaluate}
        </Button>
      )}
      {fromEvolution && canMaterialize && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="candidate-materialize"
          isDisabled={busy !== null || handlers.invalidCriteria}
          onPress={() => handlers.onMaterializeCandidate(candidate)}
        >
          {materializing ? zh.candidateMaterializing : zh.candidateMaterialize}
        </Button>
      )}
      {canApprove && (
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="candidate-approve"
          isDisabled={busy !== null || handlers.invalidCriteria}
          onPress={() => {
            if (proposal) handlers.onApproveProposal(candidate, proposal);
            else handlers.onApproveEvolution(candidate);
          }}
        >
          {approving ? zh.candidateApproving : zh.candidateApprove}
        </Button>
      )}
      {proposal && canReject && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="candidate-reject"
          isDisabled={busy !== null}
          onPress={() => handlers.onRejectProposal(proposal)}
          className="text-muted"
        >
          {rejecting ? "…" : zh.candidateReject}
        </Button>
      )}
    </div>
  );
}

interface EditDraft {
  target: EvalCandidateTarget;
  name: string;
  content: string;
  rationale: string;
}

function CandidateEditor({
  proposal,
  candidate,
  scenarioBound,
  busy,
  handlers,
  onDone,
}: {
  proposal: EvalProposal;
  candidate: EvalReportCandidate;
  scenarioBound: boolean;
  busy: string | null;
  handlers: CandidateHandlers;
  onDone: () => void;
}) {
  const options = targetOptions(proposal.kind, scenarioBound);
  const initialTarget = proposal.target && options.includes(proposal.target) ? proposal.target : effectiveTarget(candidate);
  const [draft, setDraft] = useState<EditDraft>({
    target: options.includes(initialTarget) ? initialTarget : options[0]!,
    name: proposal.name ?? "",
    content: proposal.content,
    rationale: proposal.rationale ?? "",
  });
  const [error, setError] = useState<string | null>(null);
  const savingKey = `prop:${proposal.id}:edit`;
  const saving = busy === savingKey;
  const save = async (evaluate: boolean) => {
    if (saving) return;
    const nameRequired = draft.target !== "scenario_system_prompt";
    if (!draft.content.trim() || (nameRequired && !draft.name.trim())) {
      setError(zh.candidateEditInvalid);
      return;
    }
    setError(null);
    const ok = await handlers.onSaveProposal(
      proposal,
      {
        target: draft.target,
        ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
        content: draft.content,
        rationale: draft.rationale.trim(),
      },
      evaluate,
    );
    if (ok) onDone();
  };
  return (
    <div
      data-testid="candidate-editor"
      className="mt-2 flex flex-col gap-2.5 rounded-xl border border-accent/40 bg-surface-secondary p-3"
    >
      <div className="text-xs font-semibold text-foreground">{`${zh.candidateEdit} · ${proposal.name || targetLabel(candidate)}`}</div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label className="text-[11px] text-muted">{zh.candidateTargetLabel}</Label>
          <select
            data-testid="candidate-edit-target"
            value={draft.target}
            onChange={(e) => setDraft({ ...draft, target: e.target.value as EvalCandidateTarget })}
            className="h-8 rounded-lg border border-border bg-surface px-2 text-xs text-foreground outline-none focus:border-accent"
          >
            {options.map((option) => (
              <option key={option} value={option}>
                {targetOptionLabel(option)}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-[11px] text-muted">
            {draft.target === "scenario_system_prompt" ? zh.candidateNameLabel + "（可留空）" : zh.candidateNameLabel}
          </Label>
          <Input
            data-testid="candidate-edit-name"
            type="text"
            variant="secondary"
            fullWidth
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            disabled={draft.target === "scenario_system_prompt"}
            className="font-mono text-xs"
          />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <Label className="text-[11px] text-muted">{zh.candidateContentLabel}</Label>
        <TextArea
          data-testid="candidate-edit-content"
          variant="secondary"
          fullWidth
          rows={6}
          value={draft.content}
          onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          className="resize-y font-mono text-xs"
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label className="text-[11px] text-muted">{zh.candidateRationaleLabel}</Label>
        <Input
          data-testid="candidate-edit-rationale"
          type="text"
          variant="secondary"
          fullWidth
          value={draft.rationale}
          onChange={(e) => setDraft({ ...draft, rationale: e.target.value })}
          className="text-xs"
        />
      </div>
      {error && (
        <div data-testid="candidate-edit-error" className="text-xs text-danger">
          {error}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid="candidate-edit-save-evaluate"
          isDisabled={saving || busy !== null}
          onPress={() => void save(true)}
        >
          {saving ? zh.candidateEditSaveEvaluating : zh.candidateEditSaveEvaluate}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="candidate-edit-save"
          isDisabled={saving || busy !== null}
          onPress={() => void save(false)}
        >
          {saving ? zh.candidateEditSaving : zh.candidateEditSave}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="candidate-edit-cancel"
          isDisabled={saving}
          onPress={onDone}
        >
          {zh.candidateEditCancel}
        </Button>
      </div>
    </div>
  );
}

export function CandidateWorkbench({
  report,
  proposals,
  handlers,
  mcpMock,
  onToggleMcpMock,
  showMcpMockToggle,
  emptyActions,
}: {
  report: EvalCycleReport;
  proposals: EvalProposal[];
  handlers: CandidateHandlers;
  mcpMock?: boolean;
  onToggleMcpMock?: (value: boolean) => void;
  showMcpMockToggle?: boolean;
  emptyActions?: ReactNode;
}) {
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const scenarioBound = Boolean(report.suite?.scenarioId ?? report.cycle.scenarioId);
  const recommendationKey = report.recommendation.candidateKey;
  const recommended = recommendationKey
    ? resolveCandidate(
        report.candidates.find((c) => c.key === recommendationKey) ?? report.candidates[0]!,
        proposals, handlers.executionErrors,
      )
    : null;
  return (
    <Card data-testid="candidate-workbench" className="gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{zh.candidateWorkbenchTitle}</h2>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.candidateWorkbenchHint}</p>
        </div>
        {showMcpMockToggle && onToggleMcpMock && (
          <div className="shrink-0" data-testid="candidate-mcp-mock-toggle">
            <CheckboxField testId="eval-proposal-mcp-mock" isSelected={Boolean(mcpMock)} onChange={(v) => onToggleMcpMock(v)}>
              <span className="text-[11px] text-foreground">{zh.evalsProposalMcpMock}</span>
            </CheckboxField>
          </div>
        )}
      </div>

      {report.candidates.length === 0 ? (
        <div
          data-testid="candidate-workbench-empty"
          className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-surface px-4 py-6 text-center text-xs text-muted"
        >
          <span>{report.diagnosis ? zh.candidateWorkbenchEmpty : zh.candidateWorkbenchEmptyNoDiagnosis}</span>
          {emptyActions && <div className="flex flex-wrap justify-center gap-2">{emptyActions}</div>}
        </div>
      ) : (
        <>
          {recommended && (
            <div
              data-testid="candidate-recommendation"
              className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-accent/30 bg-accent-soft px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-accent-soft-foreground">{report.recommendation.text}</div>
                {report.recommendation.reasons.length > 0 && (
                  <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4 text-[11px] text-muted">
                    {report.recommendation.reasons.slice(0, 3).map((reason, index) => (
                      <li key={index}>{reason}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="report-recommendation-select"
                  onPress={() => handlers.onOpenDetail(recommended.candidate.key)}
                >
                  {`${zh.candidateViewRecommended} ${recommended.candidate.label}`}
                </Button>
                {recommended.canApprove && !handlers.readOnly && (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    data-testid="candidate-approve-recommended"
                    isDisabled={handlers.busy !== null || handlers.invalidCriteria}
                    onPress={() => {
                      if (recommended.proposal) handlers.onApproveProposal(recommended.candidate, recommended.proposal);
                      else handlers.onApproveEvolution(recommended.candidate);
                    }}
                  >
                    {zh.candidateApprove}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2" data-testid="candidate-list">
            {report.candidates.map((candidate) => {
              const resolved = resolveCandidate(candidate, proposals, handlers.executionErrors);
              const { proposal } = resolved;
              // Own editable score and own evaluation-time baseline only; never another historical reference.
              const score = candidate.editableScore;
              const ownBaseline = candidate.baselineScore;
              const delta = score !== undefined && ownBaseline !== undefined ? score - ownBaseline : undefined;
              const isRecommended = candidate.key === recommendationKey;
              const isEditing = editingKey === candidate.key && Boolean(proposal);
              const failedChecks = failedMechanical(candidate);
              return (
                <div
                  key={candidate.key}
                  data-testid="candidate-row"
                  data-candidate-key={candidate.key}
                  data-candidate-label={candidate.label}
                  data-status={resolved.statusLabel}
                  className={`flex flex-col gap-2 rounded-xl border px-3 py-2.5 ${
                    isRecommended ? "border-accent/50 bg-surface" : "border-border bg-surface"
                  }`}
                >
                  <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          data-testid="candidate-label"
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent-soft-foreground"
                        >
                          {candidate.label}
                        </span>
                        <span className="text-xs font-semibold text-foreground">
                          {candidate.name || targetLabel(candidate)}
                        </span>
                        <Chip color="default" variant="soft" size="sm">{targetLabel(candidate)}</Chip>
                        <Chip color={resolved.statusColor} variant="soft" size="sm">
                          {resolved.statusLabel}
                        </Chip>
                        {isRecommended && (
                          <Chip color="accent" variant="soft" size="sm">{zh.candidateRecommendedChip}</Chip>
                        )}
                        <span className="text-[11px] text-muted">
                          {candidateSourceLabel(candidate.source)}
                          {candidate.generation !== undefined ? ` · 第 ${candidate.generation} 代` : ""}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-baseline gap-2">
                        <span className="font-mono text-sm font-semibold text-foreground">{fmtScore(score)}</span>
                        <span className={`font-mono text-[11px] ${delta !== undefined ? deltaColor(delta) : "text-muted"}`}>
                          {`${zh.campaignReportDeltaPrefix} ${delta !== undefined ? fmtDelta(delta) : "—"}`}
                        </span>
                        <span className="text-[10px] text-muted">
                          {`${zh.campaignReportEditableScore} · ${zh.evalsProposalBaseline} ${fmtScore(ownBaseline)}`}
                        </span>
                      </div>
                      {candidate.rationale && (
                        <div className="mt-1 line-clamp-2 break-words text-[11px] text-muted">{candidate.rationale}</div>
                      )}
                      {failedChecks.length > 0 && (
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-danger">
                          {failedChecks.map((check) => (
                            <Chip key={check.id} color="danger" variant="soft" size="sm">
                              {`✗ ${check.label}`}
                            </Chip>
                          ))}
                        </div>
                      )}
                      {candidate.gateReasons && candidate.gateReasons.length > 0 && !resolved.canApprove && (
                        <div data-testid="candidate-gate-reasons" className="mt-1 break-words text-[11px] text-danger">
                          {candidate.gateReasons.join("；")}
                        </div>
                      )}
                      {candidate.approvalIssue && !resolved.canApprove && (
                        <div data-testid="candidate-approval-issue" className="mt-1 break-words text-[11px] text-warning-soft-foreground">
                          {`${zh.candidateApprovalBlockedHint} ${candidate.approvalIssue}`}
                        </div>
                      )}
                      {proposal?.status === "rejected" && (
                        <div className="mt-1 text-[11px] text-muted">{zh.candidateLockedRejected}</div>
                      )}
                      {proposal?.status === "promoted" && (
                        <div className="mt-1 text-[11px] text-muted">
                          {`${zh.candidateLockedPromoted}${proposal.promotedPath ? ` · ${proposal.promotedPath}` : ""}`}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="candidate-open-detail"
                        onPress={() => handlers.onOpenDetail(candidate.key)}
                      >
                        {zh.candidateOpenDetail}
                      </Button>
                      {proposal && resolved.canEdit && !handlers.readOnly && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid="candidate-edit"
                          isDisabled={handlers.busy !== null}
                          onPress={() => setEditingKey(isEditing ? null : candidate.key)}
                        >
                          {zh.candidateEdit}
                        </Button>
                      )}
                      <CandidateActions resolved={resolved} handlers={handlers} includeDetail={false} />
                    </div>
                  </div>
                  {isEditing && proposal && (
                    <CandidateEditor
                      key={candidate.key}
                      proposal={proposal}
                      candidate={candidate}
                      scenarioBound={scenarioBound}
                      busy={handlers.busy}
                      handlers={handlers}
                      onDone={() => setEditingKey(null)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
      <VersionHistoryPanel scenarioId={report.cycle.scenarioId} compact />
    </Card>
  );
}

export function CandidateDetailDrawer({
  report,
  selectedKey,
  proposals,
  handlers,
  onSelect,
  onClose,
}: {
  report: EvalCycleReport;
  selectedKey: string | null;
  proposals: EvalProposal[];
  handlers: CandidateHandlers;
  onSelect: (key: string) => void;
  onClose: () => void;
}) {
  const candidate =
    report.candidates.find((c) => c.key === selectedKey) ??
    report.candidates.find((c) => c.key === report.recommendation.candidateKey) ??
    null;
  if (!candidate) return null;
  const resolved = resolveCandidate(candidate, proposals, handlers.executionErrors);
  const score = candidate.editableScore;
  const baselineScore = candidate.baselineScore;
  const delta = score !== undefined && baselineScore !== undefined ? score - baselineScore : undefined;
  return (
    <div
      data-testid="candidate-drawer-overlay"
      className="fixed inset-0 z-50 flex justify-end bg-black/30"
      onClick={onClose}
      role="presentation"
    >
      <div
        data-testid="candidate-detail-drawer"
        className="scrollbar-thin flex h-full w-full max-w-xl flex-col gap-3 overflow-y-auto border-l border-separator bg-surface p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={zh.candidateDrawerTitle}
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.candidateDrawerTitle}</h2>
            <p className="mt-0.5 text-[11px] text-muted">{zh.candidateDrawerHint}</p>
          </div>
          <Button
            type="button"
            isIconOnly
            size="sm"
            variant="ghost"
            data-testid="candidate-drawer-close"
            aria-label={zh.candidateDrawerClose}
            onPress={onClose}
          >
            <X size={15} />
          </Button>
        </div>
        <div className="flex flex-wrap gap-1">
          {report.candidates.map((item) => (
            <button
              key={item.key}
              type="button"
              data-testid={`candidate-detail-tab-${item.label}`}
              onClick={() => onSelect(item.key)}
              className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                candidate.key === item.key
                  ? "border-accent bg-accent-soft text-accent-soft-foreground"
                  : "border-border text-muted hover:bg-surface-secondary"
              }`}
            >
              {`${item.label} · ${resolveCandidate(item, proposals, handlers.executionErrors).statusLabel}`}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip color="accent" variant="soft" size="sm">{candidate.label}</Chip>
            <span className="text-sm font-semibold text-foreground">
              {candidate.name || targetLabel(candidate)}
            </span>
            <Chip color="default" variant="soft" size="sm">{targetLabel(candidate)}</Chip>
            <Chip color={resolved.statusColor} variant="soft" size="sm">{resolved.statusLabel}</Chip>
            <span className="font-mono text-[11px] text-muted">
              {`${zh.campaignReportEditableScore} ${fmtScore(score)}`}
              {`（${delta !== undefined ? fmtDelta(delta) : "—"}）`}
              {` · ${zh.evalsProposalBaseline} ${fmtScore(baselineScore)}`}
            </span>
          </div>
          <CandidateActions resolved={resolved} handlers={handlers} includeDetail={false} />
        </div>
        {candidate.approvalIssue && !resolved.canApprove && (
          <div data-testid="candidate-detail-approval-issue" className="rounded-xl border border-warning/40 bg-warning-soft px-3 py-2 text-[11px] text-warning-soft-foreground">
            {`${zh.candidateApprovalBlockedHint} ${candidate.approvalIssue}`}
          </div>
        )}
        {resolved.proposal?.status === "draft" && resolved.proposal.quickCheck && (
          <div data-testid="candidate-quick-check" className="rounded-xl border border-border px-3 py-2 text-xs text-muted">
            <p>{`${zh.evalsQuickCheck} · ${resolved.proposal.quickCheck.taskId}: ${fmtScore(resolved.proposal.quickCheck.baselineScore)} → ${fmtScore(resolved.proposal.quickCheck.candidateScore)}`}</p>
            {resolved.proposal.quickCheck.reasons.map((reason, index) => <p key={index}>{reason}</p>)}
          </div>
        )}
        <CandidateDetailBody candidate={candidate} />
      </div>
    </div>
  );
}

export function ApproveConfirmDialog({
  title,
  targetLine,
  scoreLine,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  targetLine: string;
  scoreLine?: string;
  error?: string | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      data-testid="approve-confirm-overlay"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4"
      role="presentation"
    >
      <div
        data-testid="approve-confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-border bg-surface p-5 shadow-2xl"
      >
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <div className="flex flex-col gap-1.5 rounded-xl bg-surface-secondary px-3 py-2 text-xs">
          <div>
            <span className="text-muted">{`${zh.approveConfirmTargetPrefix}：`}</span>
            <span className="break-words text-foreground">{targetLine}</span>
          </div>
          {scoreLine && (
            <div>
              <span className="text-muted">{`${zh.approveConfirmScorePrefix}：`}</span>
              <span className="font-mono text-foreground">{scoreLine}</span>
            </div>
          )}
        </div>
        <div className="rounded-xl border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground">
          {zh.approveConfirmRefreshWarning}
        </div>
        <div className="text-[11px] text-muted">{zh.approveConfirmAfterHint}</div>
        {error && <AlertBox status="danger" testId="approve-confirm-error">{error}</AlertBox>}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" data-testid="approve-confirm-cancel" isDisabled={busy} onPress={onCancel}>
            {zh.approveConfirmCancel}
          </Button>
          <Button type="button" size="sm" variant="primary" data-testid="approve-confirm-btn" isDisabled={busy} onPress={onConfirm}>
            {busy ? zh.approveConfirmBusy : zh.approveConfirmButton}
          </Button>
        </div>
      </div>
    </div>
  );
}
