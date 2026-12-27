import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { RefreshCw } from "lucide-react";
import type { EvalCandidateKind, EvalCheck, EvalProposal, EvalProposalStatus, EvalRun, EvalRunStatus, EvalSuite, Scenario, SessionSummary } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, CheckboxField, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";
const EMPTY_IMPORT_FORM: ImportFormState = {
    scenarioId: "",
    sessionId: "",
    suiteId: "",
    name: "",
    checksText: "",
    includeAllTurns: false,
};
interface ImportFormState {
    scenarioId: string;
    sessionId: string;
    suiteId: string;
    name: string;
    checksText: string;
    includeAllTurns: boolean;
}
function sanitizeSuiteIdPart(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
}
function suggestImportFields(scenarioId: string, sessionId: string, scenarios: Scenario[], sessions: SessionSummary[]): {
    suiteId: string;
    name: string;
} {
    const scenario = scenarios.find((s) => s.id === scenarioId);
    const session = sessions.find((s) => s.id === sessionId);
    const shortSession = sanitizeSuiteIdPart(sessionId).slice(0, 8);
    const suiteId = scenarioId && shortSession ? `rsi-${scenarioId}-${shortSession}`.slice(0, 60) : "";
    const sessionLabel = session?.title?.trim() || (sessionId ? `会话 ${sessionId.slice(0, 8)}` : "会话记录");
    const name = scenario ? `${scenario.name} · ${sessionLabel}`.slice(0, 100) : "";
    return { suiteId, name };
}
function checkLabel(check: EvalCheck): string {
    switch (check.type) {
        case "contains":
            return `包含「${check.value}」`;
        case "not_contains":
            return `不包含「${check.value}」`;
        case "regex":
            return `匹配 /${check.pattern}/${check.flags ?? ""}`;
        case "tool_called":
            return `调用工具 ${check.name}`;
        case "tool_not_called":
            return `未调用工具 ${check.name}`;
    }
}
function runLabel(run: EvalRun): string {
    if (!run.candidate)
        return zh.evalsRunBaselineLabel;
    const kind = run.candidate.kind === "skill" ? zh.evalsRunSkillLabel : zh.evalsRunPromptLabel;
    return `${kind}：${run.candidate.name}`;
}
function runStatusLabel(status: EvalRunStatus): string {
    return status === "completed" ? zh.evalsRunStatusCompleted : status === "failed" ? zh.evalsRunStatusFailed : zh.evalsRunStatusRunning;
}
function runStatusColor(status: EvalRunStatus): "success" | "danger" | "warning" {
    if (status === "completed")
        return "success";
    if (status === "failed")
        return "danger";
    return "warning";
}
function proposalStatusLabel(status: EvalProposalStatus): string {
    switch (status) {
        case "passed":
            return zh.evalsProposalStatusPassed;
        case "failed":
            return zh.evalsProposalStatusFailed;
        case "promoted":
            return zh.evalsProposalStatusPromoted;
        case "rejected":
            return zh.evalsProposalStatusRejected;
        default:
            return zh.evalsProposalStatusDraft;
    }
}
function proposalStatusColor(status: EvalProposalStatus): "success" | "danger" | "warning" | "default" {
    switch (status) {
        case "passed":
            return "success";
        case "failed":
            return "danger";
        case "promoted":
            return "success";
        case "rejected":
            return "default";
        default:
            return "warning";
    }
}

interface ProposalFormState {
    kind: EvalCandidateKind;
    name: string;
    suiteId: string;
    content: string;
    rationale: string;
}
const EMPTY_FORM: ProposalFormState = { kind: "skill", name: "", suiteId: "", content: "", rationale: "" };
export function EvalsPage({ onToggleSidebar }: {
    onToggleSidebar: () => void;
}) {
    const [suites, setSuites] = useState<EvalSuite[] | null>(null);
    const [runs, setRuns] = useState<EvalRun[] | null>(null);
    const [proposals, setProposals] = useState<EvalProposal[] | null>(null);
    const [scenarios, setScenarios] = useState<Scenario[]>([]);
    const [sessions, setSessions] = useState<SessionSummary[]>([]);
    const [scenarioFilter, setScenarioFilter] = useState("");
    const [importForm, setImportForm] = useState<ImportFormState>(EMPTY_IMPORT_FORM);
    const [importError, setImportError] = useState<string | null>(null);
    const [importBusy, setImportBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [openSuite, setOpenSuite] = useState<string | null>(null);
    const [form, setForm] = useState<ProposalFormState>(EMPTY_FORM);
    const load = useCallback(async (silent = false) => {
        try {
            const [suiteList, runList, proposalList, scenarioList, sessionList] = await Promise.all([
                api.listEvalSuites(),
                api.listEvalRuns(),
                api.listEvalProposals(),
                api.listScenarios(),
                api.listSessions(),
            ]);
            setSuites(suiteList);
            setRuns(runList);
            setProposals(proposalList);
            setScenarios(scenarioList);
            setSessions(sessionList);
            setForm((prev) => (prev.suiteId || suiteList.length === 0 ? prev : { ...prev, suiteId: suiteList[0].id }));
            // Keep the import form pointed at a valid scenario/session without clobbering user edits while polling.
            setImportForm((prev) => {
                const scenarioId = scenarioList.some((s) => s.id === prev.scenarioId) ? prev.scenarioId : (scenarioList[0]?.id ?? "");
                const scenarioSessions = sessionList.filter((s) => s.scenarioId === scenarioId);
                const targetChanged = scenarioId !== prev.scenarioId;
                const sessionValid = scenarioSessions.some((s) => s.id === prev.sessionId);
                const sessionId = sessionValid ? prev.sessionId : (scenarioSessions[0]?.id ?? "");
                if (!targetChanged && sessionId === prev.sessionId)
                    return prev;
                const suggestion = suggestImportFields(scenarioId, sessionId, scenarioList, sessionList);
                const autoFields = targetChanged || !prev.suiteId.trim() || !prev.name.trim();
                return {
                    ...prev,
                    scenarioId,
                    sessionId,
                    ...(autoFields ? suggestion : {}),
                };
            });
            if (!silent)
                setError(null);
        }
        catch (err) {
            if (!silent)
                setError(err instanceof Error ? err.message : String(err));
        }
    }, []);
    useEffect(() => {
        void load();
    }, [load]);
    useEffect(() => {
        const timer = window.setInterval(() => void load(true), 2500);
        return () => window.clearInterval(timer);
    }, [load]);
    const runBaseline = async (suite: EvalSuite) => {
        if (busy)
            return;
        setBusy(`suite:${suite.id}`);
        setError(null);
        try {
            const run = await api.runEval({ suiteId: suite.id });
            setRuns((prev) => [run, ...(prev ?? []).filter((r) => r.id !== run.id)]);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const createProposal = async (event: FormEvent) => {
        event.preventDefault();
        if (creating)
            return;
        const name = form.name.trim();
        if (!name || !form.content.trim() || !form.suiteId) {
            setFormError(zh.evalsProposalNeedContent);
            return;
        }
        setCreating(true);
        setFormError(null);
        try {
            const created = await api.createEvalProposal({
                kind: form.kind,
                name,
                content: form.content,
                suiteId: form.suiteId,
                ...(form.rationale.trim() ? { rationale: form.rationale.trim() } : {}),
            });
            setProposals((prev) => [created, ...(prev ?? []).filter((p) => p.id !== created.id)]);
            setForm({ ...EMPTY_FORM, kind: form.kind, suiteId: form.suiteId });
            await load(true);
        }
        catch (err) {
            setFormError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setCreating(false);
        }
    };
    const replaceProposal = (updated: EvalProposal) => {
        setProposals((prev) => (prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev));
    };
    const evaluateProposal = async (proposal: EvalProposal) => {
        if (busy)
            return;
        setBusy(`prop:${proposal.id}:evaluate`);
        setError(null);
        try {
            replaceProposal(await api.evaluateEvalProposal(proposal.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const approveProposal = async (proposal: EvalProposal) => {
        if (busy)
            return;
        setBusy(`prop:${proposal.id}:approve`);
        setError(null);
        try {
            replaceProposal(await api.approveEvalProposal(proposal.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const rejectProposal = async (proposal: EvalProposal) => {
        if (busy)
            return;
        if (!window.confirm(zh.evalsRejectConfirm))
            return;
        setBusy(`prop:${proposal.id}:reject`);
        setError(null);
        try {
            replaceProposal(await api.rejectEvalProposal(proposal.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const scenarioName = (id: string) => scenarios.find((s) => s.id === id)?.name ?? id;
    const matchesScenarioFilter = (scenarioId: string | null | undefined): boolean => {
        if (!scenarioFilter)
            return true;
        if (scenarioFilter === "__global__")
            return !scenarioId;
        return scenarioId === scenarioFilter;
    };
    const visibleSuites = (suites ?? []).filter((s) => matchesScenarioFilter(s.scenarioId));
    const visibleRuns = (runs ?? []).filter((r) => matchesScenarioFilter(r.scenarioId));
    const visibleProposals = (proposals ?? []).filter((p) => matchesScenarioFilter(p.scenarioId));
    const importSessions = sessions.filter((s) => s.scenarioId === importForm.scenarioId);
    const changeImportScenario = (scenarioId: string) => {
        setImportError(null);
        setImportForm((prev) => {
            const sessionId = sessions.find((s) => s.scenarioId === scenarioId)?.id ?? "";
            return { ...prev, scenarioId, sessionId, ...suggestImportFields(scenarioId, sessionId, scenarios, sessions) };
        });
    };
    const changeImportSession = (sessionId: string) => {
        setImportError(null);
        setImportForm((prev) => ({
            ...prev,
            sessionId,
            ...suggestImportFields(prev.scenarioId, sessionId, scenarios, sessions),
        }));
    };
    const runImport = async (event: FormEvent) => {
        event.preventDefault();
        if (importBusy)
            return;
        const sessionId = importForm.sessionId.trim();
        const suiteId = importForm.suiteId.trim();
        const name = importForm.name.trim();
        if (!sessionId || !suiteId || !name) {
            setImportError(zh.evalsImportNeedFields);
            return;
        }
        const checks: EvalCheck[] = importForm.checksText
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((value) => ({ type: "contains" as const, value, caseSensitive: false }));
        setImportBusy(true);
        setImportError(null);
        try {
            await api.createEvalSuiteFromSession({
                sessionId,
                suiteId,
                name,
                ...(checks.length > 0 ? { checks } : {}),
                ...(importForm.includeAllTurns ? { includeAllTurns: true } : {}),
            });
            setImportForm((prev) => ({ ...prev, suiteId: "", name: "" }));
            await load(true);
        }
        catch (err) {
            setImportError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setImportBusy(false);
        }
    };
    return (
      <SettingsLayout
        testId="evals-page"
        title={zh.evalsTitle}
        onToggleSidebar={onToggleSidebar}
        maxWidth="max-w-4xl"
        actions={
          <Button type="button" size="sm" variant="ghost" data-testid="evals-refresh" onPress={() => void load()} className="gap-1.5">
            <RefreshCw size={14} />
            {zh.evalsRefresh}
          </Button>
        }
      >
        <p className="text-xs leading-relaxed text-muted">{zh.evalsHint}</p>
        {error && <AlertBox status="danger" testId="evals-error">{error}</AlertBox>}

        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor="evals-scenario-filter" className="text-xs text-muted">{zh.evalsImportScenario}</Label>
          <SelectField
            id="evals-scenario-filter"
            testId="evals-scenario-filter"
            ariaLabel={zh.evalsImportScenario}
            value={scenarioFilter}
            onChange={setScenarioFilter}
            className="w-52 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
            options={[
              { value: "", label: zh.evalsScenarioFilterAll },
              ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
              { value: "__global__", label: zh.evalsScenarioFilterGlobal },
            ]}
          />
        </div>

        <Card data-testid="eval-import-section" className="gap-3 p-5">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.evalsImportTitle}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsImportHint}</p>
          </div>
          {scenarios.length === 0 ? (
            <div data-testid="eval-import-no-scenarios" className="text-xs text-muted">{zh.evalsImportNoScenarios}</div>
          ) : (
            <form data-testid="eval-import-form" onSubmit={(e) => void runImport(e)} className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label className="text-xs text-muted">{zh.evalsImportScenario}</Label>
                  <SelectField
                    testId="eval-import-scenario"
                    ariaLabel={zh.evalsImportScenario}
                    value={importForm.scenarioId}
                    onChange={changeImportScenario}
                    options={scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` }))}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label className="text-xs text-muted">{zh.evalsImportSession}</Label>
                  <SelectField
                    testId="eval-import-session"
                    ariaLabel={zh.evalsImportSession}
                    value={importForm.sessionId}
                    onChange={changeImportSession}
                    options={
                      importSessions.length === 0
                        ? [{ value: "", label: zh.evalsImportNoSessions }]
                        : importSessions.map((s) => ({
                            value: s.id,
                            label: `${s.title?.trim() || "未命名会话"} · ${s.id.slice(0, 12)}`,
                          }))
                    }
                  />
                </div>
              </div>
              {importSessions.length === 0 && (
                <div data-testid="eval-import-no-sessions" className="text-xs text-muted">{zh.evalsImportNoSessionsHint}</div>
              )}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label className="text-xs text-muted">{zh.evalsImportSuiteId}</Label>
                  <Input
                    data-testid="eval-import-suite-id"
                    type="text"
                    variant="secondary"
                    fullWidth
                    value={importForm.suiteId}
                    onChange={(e) => setImportForm({ ...importForm, suiteId: e.target.value })}
                    className="font-mono text-sm"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label className="text-xs text-muted">{zh.evalsImportName}</Label>
                  <Input
                    data-testid="eval-import-name"
                    type="text"
                    variant="secondary"
                    fullWidth
                    value={importForm.name}
                    onChange={(e) => setImportForm({ ...importForm, name: e.target.value })}
                  />
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted">{zh.evalsImportChecks}</Label>
                <TextArea
                  data-testid="eval-import-checks"
                  variant="secondary"
                  fullWidth
                  value={importForm.checksText}
                  onChange={(e) => setImportForm({ ...importForm, checksText: e.target.value })}
                  placeholder={zh.evalsImportChecksPlaceholder}
                  rows={2}
                  className="resize-y"
                />
              </div>
              <CheckboxField
                testId="eval-import-all-turns"
                isSelected={importForm.includeAllTurns}
                onChange={(selected) => setImportForm({ ...importForm, includeAllTurns: selected })}
              >
                <span className="text-xs text-foreground">{zh.evalsImportAllTurns}</span>
              </CheckboxField>
              {importError && <AlertBox status="danger" testId="eval-import-error">{importError}</AlertBox>}
              <div>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  data-testid="eval-import-submit"
                  isDisabled={importBusy || importSessions.length === 0}
                >
                  {importBusy ? zh.evalsImportSubmitting : zh.evalsImportSubmit}
                </Button>
              </div>
            </form>
          )}
        </Card>

        <section className="flex flex-col gap-2.5">
          <h2 className="text-sm font-semibold text-foreground">{zh.evalsSuitesTitle}</h2>
          {suites && visibleSuites.length === 0 && (
            <div
              data-testid="evals-suites-empty"
              className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              {zh.evalsSuitesEmpty}
            </div>
          )}
          {visibleSuites.map((suite) => (
            <Card key={suite.id} data-testid="eval-suite-card" data-suite={suite.id} className="gap-3 p-4">
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 text-sm font-semibold text-foreground">{suite.name}</span>
                    <Chip color="default" variant="soft" size="sm" className="font-mono">{suite.id}</Chip>
                    {suite.scenarioId && (
                      <span data-testid="eval-suite-scenario">
                        <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(suite.scenarioId)}`}</Chip>
                      </span>
                    )}
                    <Chip color="default" variant="soft" size="sm">{`${suite.tasks.length} 个任务`}</Chip>
                    <Chip color="default" variant="soft" size="sm">{`${zh.evalsSuiteThreshold} ${suite.passThreshold}`}</Chip>
                  </div>
                  {suite.description && <div className="mt-1.5 text-xs text-muted">{suite.description}</div>}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="eval-suite-toggle"
                    onPress={() => setOpenSuite(openSuite === suite.id ? null : suite.id)}
                  >
                    {openSuite === suite.id ? zh.evalsSuiteHideTasks : zh.evalsSuiteTasks}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    data-testid="eval-run-baseline"
                    isDisabled={busy !== null}
                    onPress={() => void runBaseline(suite)}
                  >
                    {busy === `suite:${suite.id}` ? zh.evalsRunning : zh.evalsRunBaseline}
                  </Button>
                </div>
              </div>
              {openSuite === suite.id && (
                <ul className="flex flex-col gap-1.5">
                  {suite.tasks.map((task) => (
                    <li key={task.id} data-testid="eval-suite-task" className="rounded-xl bg-surface-secondary px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-medium text-foreground">{task.id}</span>
                        {task.name && <span className="text-foreground">{task.name}</span>}
                        {task.skill && <span className="font-mono text-muted">{`/skill:${task.skill}`}</span>}
                      </div>
                      <div className="mt-0.5 break-words text-muted">{task.prompt}</div>
                      <div className="mt-0.5 break-words text-[11px] text-muted">
                        {task.checks.map((check) => checkLabel(check)).join("；")}
                      </div>
                      {task.mcpReplay && task.mcpReplay.length > 0 && (
                        <div data-testid="eval-task-mcp-replay" className="mt-0.5 break-words text-[11px] text-muted">
                          {`${zh.evalsReplaySummary}：${[...new Set(task.mcpReplay.map((r) => r.tool))].join("、")}（${task.mcpReplay.length} ${zh.evalsReplayCalls}）`}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          ))}
        </section>

        <section className="flex flex-col gap-2.5">
          <h2 className="text-sm font-semibold text-foreground">{zh.evalsRunsTitle}</h2>
          {runs && visibleRuns.length === 0 && (
            <div
              data-testid="evals-runs-empty"
              className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              {zh.evalsRunsEmpty}
            </div>
          )}
          {visibleRuns.map((run) => (
            <Card key={run.id} data-testid="eval-run-card" data-run={run.id} data-status={run.status} className="gap-3 p-4">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-sm font-semibold text-foreground">{runLabel(run)}</span>
                <Chip color="default" variant="soft" size="sm">{run.suiteName ?? run.suiteId}</Chip>
                {run.scenarioId && (
                  <span data-testid="eval-run-scenario">
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(run.scenarioId)}`}</Chip>
                  </span>
                )}
                <Chip color={runStatusColor(run.status)} variant="soft" size="sm">{runStatusLabel(run.status)}</Chip>
                {run.score !== undefined && (
                  <span data-testid="eval-run-score">
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsRunScore} ${run.score.toFixed(2)}`}</Chip>
                  </span>
                )}
                {run.passed !== undefined && (
                  <span data-testid="eval-run-passed">
                    <Chip color={run.passed ? "success" : "danger"} variant="soft" size="sm">
                      {run.passed ? zh.evalsRunPassed : zh.evalsRunFailed}
                    </Chip>
                  </span>
                )}
              </div>
              {run.error && <div className="break-words text-xs text-danger">{run.error}</div>}
              <div className="flex flex-col gap-2">
                {run.results.map((res) => (
                  <div
                    key={res.taskId}
                    data-testid="eval-task-result"
                    data-task={res.taskId}
                    className="rounded-xl bg-surface-secondary px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-foreground">{res.taskId}</span>
                      {res.taskName && <span className="text-foreground">{res.taskName}</span>}
                      <span className={res.passed ? "text-success-soft-foreground" : "text-danger"}>
                        {`${res.passed ? zh.evalsRunPassed : zh.evalsRunFailed} · ${res.score.toFixed(2)}`}
                      </span>
                    </div>
                    <ul className="mt-1 flex flex-col gap-0.5">
                      {res.checks.map((c, i) => (
                        <li key={i} className={c.passed ? "text-muted" : "text-danger"}>
                          {`${c.passed ? "✓" : "✗"} ${c.description}${c.detail ? ` — ${c.detail}` : ""}`}
                        </li>
                      ))}
                    </ul>
                    {res.error && <div className="mt-1 break-words text-danger">{`${zh.evalsTaskError}：${res.error}`}</div>}
                    {(res.finalText || (res.toolCalls && res.toolCalls.length > 0)) && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-muted">{zh.evalsRunTrajectory}</summary>
                        {res.toolCalls && res.toolCalls.length > 0 && (
                          <div className="mt-1 break-words text-muted">{`工具：${res.toolCalls.join(" → ")}`}</div>
                        )}
                        {res.finalText && (
                          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface p-2 text-[11px] text-foreground">
                            {res.finalText}
                          </pre>
                        )}
                      </details>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </section>

        <section className="flex flex-col gap-2.5">
          <h2 className="text-sm font-semibold text-foreground">{zh.evalsProposalsTitle}</h2>
          <form data-testid="eval-proposal-form" onSubmit={(e) => void createProposal(e)}>
            <Card className="gap-3 p-5">
              <div className="text-xs font-medium text-muted">{zh.evalsProposalNew}</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <SelectField
                  testId="eval-proposal-kind"
                  ariaLabel={zh.evalsProposalKindSkill}
                  value={form.kind}
                  onChange={(value) => setForm({ ...form, kind: value as EvalCandidateKind })}
                  options={[
                    { value: "skill", label: zh.evalsProposalKindSkill },
                    { value: "prompt", label: zh.evalsProposalKindPrompt },
                  ]}
                />
                <Input
                  data-testid="eval-proposal-name"
                  type="text"
                  fullWidth
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder={zh.evalsProposalName}
                />
                <SelectField
                  testId="eval-proposal-suite"
                  ariaLabel={zh.evalsProposalSuite}
                  value={form.suiteId}
                  onChange={(value) => setForm({ ...form, suiteId: value })}
                  options={
                    (suites ?? []).length === 0
                      ? [{ value: "", label: zh.evalsProposalSuite }]
                      : (suites ?? []).map((suite) => ({
                          value: suite.id,
                          label: `${suite.scenarioId ? `[${scenarioName(suite.scenarioId)}] ` : ""}${suite.name}`,
                        }))
                  }
                />
              </div>
              <TextArea
                data-testid="eval-proposal-content"
                fullWidth
                value={form.content}
                onChange={(e) => setForm({ ...form, content: e.target.value })}
                placeholder={zh.evalsProposalContent}
                rows={4}
                className="resize-y font-mono text-xs"
              />
              <Input
                data-testid="eval-proposal-rationale"
                type="text"
                fullWidth
                value={form.rationale}
                onChange={(e) => setForm({ ...form, rationale: e.target.value })}
                placeholder={zh.evalsProposalRationale}
              />
              {formError && <AlertBox status="danger" testId="eval-proposal-form-error">{formError}</AlertBox>}
              <div>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  data-testid="eval-proposal-create"
                  isDisabled={creating || !suites || suites.length === 0}
                >
                  {creating ? zh.evalsProposalCreating : zh.evalsProposalCreate}
                </Button>
              </div>
            </Card>
          </form>

          {proposals && visibleProposals.length === 0 && (
            <div
              data-testid="evals-proposals-empty"
              className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              {zh.evalsProposalsEmpty}
            </div>
          )}
          {visibleProposals.map((proposal) => {
            const locked = proposal.status === "promoted" || proposal.status === "rejected";
            return (
              <Card
                key={proposal.id}
                data-testid="eval-proposal-card"
                data-proposal={proposal.id}
                data-status={proposal.status}
                className="gap-3 p-4"
              >
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="mr-1 text-sm font-semibold text-foreground">{proposal.name}</span>
                      <Chip color="default" variant="soft" size="sm">
                        {proposal.kind === "skill" ? zh.evalsProposalKindSkill : zh.evalsProposalKindPrompt}
                      </Chip>
                      <span data-testid="proposal-status">
                        <Chip color={proposalStatusColor(proposal.status)} variant="soft" size="sm">
                          {proposalStatusLabel(proposal.status)}
                        </Chip>
                      </span>
                      <Chip color="default" variant="soft" size="sm" className="font-mono">{proposal.suiteId}</Chip>
                      {proposal.scenarioId && (
                        <span data-testid="eval-proposal-scenario">
                          <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(proposal.scenarioId)}`}</Chip>
                        </span>
                      )}
                    </div>
                    {proposal.rationale && <div className="mt-1.5 text-xs text-muted">{proposal.rationale}</div>}
                    {proposal.scenarioId && (
                      <div data-testid="eval-proposal-scenario-target" className="mt-1 text-[11px] text-muted">
                        {zh.evalsProposalScenarioTarget}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="proposal-evaluate"
                      isDisabled={busy !== null || locked}
                      onPress={() => void evaluateProposal(proposal)}
                    >
                      {busy === `prop:${proposal.id}:evaluate` ? zh.evalsProposalEvaluating : zh.evalsProposalEvaluate}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      data-testid="proposal-approve"
                      isDisabled={busy !== null || proposal.status !== "passed"}
                      onPress={() => void approveProposal(proposal)}
                    >
                      {busy === `prop:${proposal.id}:approve` ? zh.evalsProposalApproving : zh.evalsProposalApprove}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger-soft"
                      data-testid="proposal-reject"
                      isDisabled={busy !== null || locked}
                      onPress={() => void rejectProposal(proposal)}
                    >
                      {zh.evalsProposalReject}
                    </Button>
                  </div>
                </div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-surface-secondary p-3 font-mono text-[11px] text-foreground">
                  {proposal.content}
                </pre>
                {(proposal.baselineScore !== undefined || proposal.evalScore !== undefined) && (
                  <div data-testid="proposal-eval-summary" className="flex flex-wrap items-center gap-2 text-xs text-muted">
                    <span>{`${zh.evalsProposalBaseline} ${proposal.baselineScore?.toFixed(2) ?? "-"}`}</span>
                    <span>→</span>
                    <span>{`${zh.evalsProposalCandidate} ${proposal.evalScore?.toFixed(2) ?? "-"}`}</span>
                    <Chip color={proposal.gatePassed ? "success" : "danger"} variant="soft" size="sm">
                      {`${zh.evalsProposalGate}：${proposal.gatePassed ? zh.evalsProposalGatePassed : zh.evalsProposalGateFailed}`}
                    </Chip>
                  </div>
                )}
                {proposal.status === "promoted" && proposal.promotedPath && (
                  <div data-testid="proposal-promoted" className="break-all text-xs text-muted">
                    <span>{`${zh.evalsProposalPromotedTo} ${proposal.promotedPath}`}</span>
                    {proposal.gitCommit && (
                      <span className="ml-2 font-mono">{`${zh.evalsProposalGitCommit} ${proposal.gitCommit.slice(0, 10)}`}</span>
                    )}
                    {proposal.gitError && <div className="text-danger">{proposal.gitError}</div>}
                  </div>
                )}
                {proposal.status === "rejected" && proposal.rejectReason && (
                  <div className="text-xs text-muted">{`${zh.evalsProposalRejectedReason}：${proposal.rejectReason}`}</div>
                )}
              </Card>
            );
          })}
        </section>
      </SettingsLayout>
    );
}
