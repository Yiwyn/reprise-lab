import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  EvalCandidateKind,
  EvalCheck,
  EvalProposal,
  EvalProposalStatus,
  EvalRun,
  EvalRunStatus,
  EvalSuite,
  Scenario,
  SessionSummary,
} from "@reprise-lab/protocol";
import { api } from "../api";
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

function suggestImportFields(
  scenarioId: string,
  sessionId: string,
  scenarios: Scenario[],
  sessions: SessionSummary[],
): { suiteId: string; name: string } {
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
  if (!run.candidate) return zh.evalsRunBaselineLabel;
  const kind = run.candidate.kind === "skill" ? zh.evalsRunSkillLabel : zh.evalsRunPromptLabel;
  return `${kind}：${run.candidate.name}`;
}

function runStatusLabel(status: EvalRunStatus): string {
  return status === "completed" ? zh.evalsRunStatusCompleted : status === "failed" ? zh.evalsRunStatusFailed : zh.evalsRunStatusRunning;
}

function runStatusClass(status: EvalRunStatus): string {
  if (status === "completed") return "bg-[var(--accent-soft)] text-[var(--accent)]";
  if (status === "failed") return "bg-[var(--danger-soft)] text-[var(--danger)]";
  return "bg-[var(--warning-soft)] text-[var(--warning)]";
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

function proposalStatusClass(status: EvalProposalStatus): string {
  switch (status) {
    case "passed":
      return "bg-[var(--accent-soft)] text-[var(--accent)]";
    case "failed":
      return "bg-[var(--danger-soft)] text-[var(--danger)]";
    case "promoted":
      return "bg-[var(--success-soft,#dcfce7)] text-[var(--success)]";
    case "rejected":
      return "bg-[var(--panel-2)] text-[var(--muted)]";
    default:
      return "bg-[var(--warning-soft)] text-[var(--warning)]";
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

export function EvalsPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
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
        if (!targetChanged && sessionId === prev.sessionId) return prev;
        const suggestion = suggestImportFields(scenarioId, sessionId, scenarioList, sessionList);
        const autoFields = targetChanged || !prev.suiteId.trim() || !prev.name.trim();
        return {
          ...prev,
          scenarioId,
          sessionId,
          ...(autoFields ? suggestion : {}),
        };
      });
      if (!silent) setError(null);
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : String(err));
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
    if (busy) return;
    setBusy(`suite:${suite.id}`);
    setError(null);
    try {
      const run = await api.runEval({ suiteId: suite.id });
      setRuns((prev) => [run, ...(prev ?? []).filter((r) => r.id !== run.id)]);
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const createProposal = async (event: FormEvent) => {
    event.preventDefault();
    if (creating) return;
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
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const replaceProposal = (updated: EvalProposal) => {
    setProposals((prev) => (prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev));
  };

  const evaluateProposal = async (proposal: EvalProposal) => {
    if (busy) return;
    setBusy(`prop:${proposal.id}:evaluate`);
    setError(null);
    try {
      replaceProposal(await api.evaluateEvalProposal(proposal.id));
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const approveProposal = async (proposal: EvalProposal) => {
    if (busy) return;
    setBusy(`prop:${proposal.id}:approve`);
    setError(null);
    try {
      replaceProposal(await api.approveEvalProposal(proposal.id));
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const rejectProposal = async (proposal: EvalProposal) => {
    if (busy) return;
    if (!window.confirm(zh.evalsRejectConfirm)) return;
    setBusy(`prop:${proposal.id}:reject`);
    setError(null);
    try {
      replaceProposal(await api.rejectEvalProposal(proposal.id));
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const scenarioName = (id: string) => scenarios.find((s) => s.id === id)?.name ?? id;

  const matchesScenarioFilter = (scenarioId: string | null | undefined): boolean => {
    if (!scenarioFilter) return true;
    if (scenarioFilter === "__global__") return !scenarioId;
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
    if (importBusy) return;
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
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <div data-testid="evals-page" className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-3 border-b border-[var(--border)] bg-[var(--panel)] px-4 py-2.5">
        <button
          type="button"
          data-testid="sidebar-toggle"
          onClick={onToggleSidebar}
          className="rounded-md px-1.5 py-0.5 text-[var(--muted)] hover:bg-[var(--panel-2)]"
          aria-label={zh.openSidebar}
        >
          ☰
        </button>
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{zh.evalsTitle}</div>
        <button
          type="button"
          data-testid="evals-refresh"
          onClick={() => void load()}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.evalsRefresh}
        </button>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-3xl flex-col gap-6">
          <p className="text-xs text-[var(--muted)]">{zh.evalsHint}</p>
          {error && (
            <div
              data-testid="evals-error"
              className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]"
            >
              {error}
            </div>
          )}

          {/* ---- scenario filter + import from scenario conversations ---- */}
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-[var(--muted)]" htmlFor="evals-scenario-filter">
              {zh.evalsImportScenario}
            </label>
            <select
              id="evals-scenario-filter"
              data-testid="evals-scenario-filter"
              value={scenarioFilter}
              onChange={(e) => setScenarioFilter(e.target.value)}
              className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs outline-none focus:border-[var(--accent)]"
            >
              <option value="">{zh.evalsScenarioFilterAll}</option>
              {scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}（{s.id}）
                </option>
              ))}
              <option value="__global__">{zh.evalsScenarioFilterGlobal}</option>
            </select>
          </div>

          <section
            data-testid="eval-import-section"
            className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
          >
            <div>
              <h2 className="text-sm font-medium">{zh.evalsImportTitle}</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">{zh.evalsImportHint}</p>
            </div>
            {scenarios.length === 0 ? (
              <div data-testid="eval-import-no-scenarios" className="text-xs text-[var(--muted)]">
                {zh.evalsImportNoScenarios}
              </div>
            ) : (
              <form data-testid="eval-import-form" onSubmit={(e) => void runImport(e)} className="flex flex-col gap-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                    {zh.evalsImportScenario}
                    <select
                      data-testid="eval-import-scenario"
                      value={importForm.scenarioId}
                      onChange={(e) => changeImportScenario(e.target.value)}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                    >
                      {scenarios.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}（{s.id}）
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                    {zh.evalsImportSession}
                    <select
                      data-testid="eval-import-session"
                      value={importForm.sessionId}
                      onChange={(e) => changeImportSession(e.target.value)}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                    >
                      {importSessions.length === 0 && <option value="">{zh.evalsImportNoSessions}</option>}
                      {importSessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {`${s.title?.trim() || "未命名会话"} · ${s.id.slice(0, 12)}`}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {importSessions.length === 0 && (
                  <div data-testid="eval-import-no-sessions" className="text-xs text-[var(--muted)]">
                    {zh.evalsImportNoSessionsHint}
                  </div>
                )}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                    {zh.evalsImportSuiteId}
                    <input
                      data-testid="eval-import-suite-id"
                      type="text"
                      value={importForm.suiteId}
                      onChange={(e) => setImportForm({ ...importForm, suiteId: e.target.value })}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 font-mono text-sm outline-none focus:border-[var(--accent)]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                    {zh.evalsImportName}
                    <input
                      data-testid="eval-import-name"
                      type="text"
                      value={importForm.name}
                      onChange={(e) => setImportForm({ ...importForm, name: e.target.value })}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                    />
                  </label>
                </div>
                <label className="flex flex-col gap-1 text-xs text-[var(--muted)]">
                  {zh.evalsImportChecks}
                  <textarea
                    data-testid="eval-import-checks"
                    value={importForm.checksText}
                    onChange={(e) => setImportForm({ ...importForm, checksText: e.target.value })}
                    placeholder={zh.evalsImportChecksPlaceholder}
                    rows={2}
                    className="resize-y rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                  />
                </label>
                <label className="flex items-center gap-2 text-xs text-[var(--text)]">
                  <input
                    type="checkbox"
                    data-testid="eval-import-all-turns"
                    checked={importForm.includeAllTurns}
                    onChange={(e) => setImportForm({ ...importForm, includeAllTurns: e.target.checked })}
                  />
                  {zh.evalsImportAllTurns}
                </label>
                {importError && (
                  <div data-testid="eval-import-error" className="text-xs text-[var(--danger)]">
                    {importError}
                  </div>
                )}
                <div>
                  <button
                    type="submit"
                    data-testid="eval-import-submit"
                    disabled={importBusy || importSessions.length === 0}
                    className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                  >
                    {importBusy ? zh.evalsImportSubmitting : zh.evalsImportSubmit}
                  </button>
                </div>
              </form>
            )}
          </section>

          {/* ---- suites ---- */}
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-medium">{zh.evalsSuitesTitle}</h2>
            {suites && visibleSuites.length === 0 && (
              <div
                data-testid="evals-suites-empty"
                className="rounded-xl border border-dashed border-[var(--border)] px-4 py-6 text-center text-sm text-[var(--muted)]"
              >
                {zh.evalsSuitesEmpty}
              </div>
            )}
            {visibleSuites.map((suite) => (
              <article
                key={suite.id}
                data-testid="eval-suite-card"
                data-suite={suite.id}
                className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
              >
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{suite.name}</span>
                      <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 font-mono text-[11px] text-[var(--muted)]">
                        {suite.id}
                      </span>
                      {suite.scenarioId && (
                        <span
                          data-testid="eval-suite-scenario"
                          className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
                        >
                          {`${zh.evalsScenarioBadgePrefix}${scenarioName(suite.scenarioId)}`}
                        </span>
                      )}
                      <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                        {`${suite.tasks.length} 个任务`}
                      </span>
                      <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                        {`${zh.evalsSuiteThreshold} ${suite.passThreshold}`}
                      </span>
                    </div>
                    {suite.description && <div className="mt-1 text-xs text-[var(--muted)]">{suite.description}</div>}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="eval-suite-toggle"
                      onClick={() => setOpenSuite(openSuite === suite.id ? null : suite.id)}
                      className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
                    >
                      {openSuite === suite.id ? zh.evalsSuiteHideTasks : zh.evalsSuiteTasks}
                    </button>
                    <button
                      type="button"
                      data-testid="eval-run-baseline"
                      disabled={busy !== null}
                      onClick={() => void runBaseline(suite)}
                      className="rounded-lg bg-[var(--accent)] px-2 py-1 text-xs font-medium text-white disabled:opacity-40"
                    >
                      {busy === `suite:${suite.id}` ? zh.evalsRunning : zh.evalsRunBaseline}
                    </button>
                  </div>
                </div>
                {openSuite === suite.id && (
                  <ul className="mt-3 flex flex-col gap-1.5">
                    {suite.tasks.map((task) => (
                      <li
                        key={task.id}
                        data-testid="eval-suite-task"
                        className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono">{task.id}</span>
                          {task.name && <span>{task.name}</span>}
                          {task.skill && <span className="font-mono text-[var(--muted)]">{`/skill:${task.skill}`}</span>}
                        </div>
                        <div className="mt-0.5 break-words text-[var(--muted)]">{task.prompt}</div>
                        <div className="mt-0.5 break-words text-[11px] text-[var(--muted)]">
                          {task.checks.map((check) => checkLabel(check)).join("；")}
                        </div>
                        {task.mcpReplay && task.mcpReplay.length > 0 && (
                          <div data-testid="eval-task-mcp-replay" className="mt-0.5 break-words text-[11px] text-[var(--muted)]">
                            {`${zh.evalsReplaySummary}：${[...new Set(task.mcpReplay.map((r) => r.tool))].join("、")}（${task.mcpReplay.length} ${zh.evalsReplayCalls}）`}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </section>

          {/* ---- runs ---- */}
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-medium">{zh.evalsRunsTitle}</h2>
            {runs && visibleRuns.length === 0 && (
              <div
                data-testid="evals-runs-empty"
                className="rounded-xl border border-dashed border-[var(--border)] px-4 py-6 text-center text-sm text-[var(--muted)]"
              >
                {zh.evalsRunsEmpty}
              </div>
            )}
            {visibleRuns.map((run) => (
              <article
                key={run.id}
                data-testid="eval-run-card"
                data-run={run.id}
                data-status={run.status}
                className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{runLabel(run)}</span>
                  <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                    {run.suiteName ?? run.suiteId}
                  </span>
                  {run.scenarioId && (
                    <span
                      data-testid="eval-run-scenario"
                      className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
                    >
                      {`${zh.evalsScenarioBadgePrefix}${scenarioName(run.scenarioId)}`}
                    </span>
                  )}
                  <span className={`rounded-full px-2 py-0.5 text-[11px] ${runStatusClass(run.status)}`}>
                    {runStatusLabel(run.status)}
                  </span>
                  {run.score !== undefined && (
                    <span
                      data-testid="eval-run-score"
                      className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
                    >
                      {`${zh.evalsRunScore} ${run.score.toFixed(2)}`}
                    </span>
                  )}
                  {run.passed !== undefined && (
                    <span
                      data-testid="eval-run-passed"
                      className={`rounded-full px-2 py-0.5 text-[11px] ${
                        run.passed ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "bg-[var(--danger-soft)] text-[var(--danger)]"
                      }`}
                    >
                      {run.passed ? zh.evalsRunPassed : zh.evalsRunFailed}
                    </span>
                  )}
                </div>
                {run.error && <div className="mt-1 break-words text-xs text-[var(--danger)]">{run.error}</div>}
                <div className="mt-2 flex flex-col gap-2">
                  {run.results.map((res) => (
                    <div
                      key={res.taskId}
                      data-testid="eval-task-result"
                      data-task={res.taskId}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono">{res.taskId}</span>
                        {res.taskName && <span>{res.taskName}</span>}
                        <span className={res.passed ? "text-[var(--accent)]" : "text-[var(--danger)]"}>
                          {`${res.passed ? zh.evalsRunPassed : zh.evalsRunFailed} · ${res.score.toFixed(2)}`}
                        </span>
                      </div>
                      <ul className="mt-1 flex flex-col gap-0.5">
                        {res.checks.map((c, i) => (
                          <li key={i} className={c.passed ? "text-[var(--muted)]" : "text-[var(--danger)]"}>
                            {`${c.passed ? "✓" : "✗"} ${c.description}${c.detail ? ` — ${c.detail}` : ""}`}
                          </li>
                        ))}
                      </ul>
                      {res.error && <div className="mt-1 break-words text-[var(--danger)]">{`${zh.evalsTaskError}：${res.error}`}</div>}
                      {(res.finalText || (res.toolCalls && res.toolCalls.length > 0)) && (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-[var(--muted)]">{zh.evalsRunTrajectory}</summary>
                          {res.toolCalls && res.toolCalls.length > 0 && (
                            <div className="mt-1 break-words text-[var(--muted)]">{`工具：${res.toolCalls.join(" → ")}`}</div>
                          )}
                          {res.finalText && (
                            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--panel)] p-2 text-[11px]">
                              {res.finalText}
                            </pre>
                          )}
                        </details>
                      )}
                    </div>
                  ))}
                </div>
              </article>
            ))}
          </section>

          {/* ---- proposals ---- */}
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-medium">{zh.evalsProposalsTitle}</h2>
            <form
              data-testid="eval-proposal-form"
              onSubmit={(e) => void createProposal(e)}
              className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
            >
              <div className="text-xs font-medium text-[var(--muted)]">{zh.evalsProposalNew}</div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <select
                  data-testid="eval-proposal-kind"
                  value={form.kind}
                  onChange={(e) => setForm({ ...form, kind: e.target.value as EvalCandidateKind })}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                >
                  <option value="skill">{zh.evalsProposalKindSkill}</option>
                  <option value="prompt">{zh.evalsProposalKindPrompt}</option>
                </select>
                <input
                  data-testid="eval-proposal-name"
                  type="text"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder={zh.evalsProposalName}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                />
                <select
                  data-testid="eval-proposal-suite"
                  value={form.suiteId}
                  onChange={(e) => setForm({ ...form, suiteId: e.target.value })}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
                >
                  {(suites ?? []).length === 0 && <option value="">{zh.evalsProposalSuite}</option>}
                  {(suites ?? []).map((suite) => (
                    <option key={suite.id} value={suite.id}>
                      {suite.scenarioId ? `[${scenarioName(suite.scenarioId)}] ` : ""}
                      {suite.name}
                    </option>
                  ))}
                </select>
              </div>
              <textarea
                data-testid="eval-proposal-content"
                value={form.content}
                onChange={(e) => setForm({ ...form, content: e.target.value })}
                placeholder={zh.evalsProposalContent}
                rows={4}
                className="resize-y rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--accent)]"
              />
              <input
                data-testid="eval-proposal-rationale"
                type="text"
                value={form.rationale}
                onChange={(e) => setForm({ ...form, rationale: e.target.value })}
                placeholder={zh.evalsProposalRationale}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]"
              />
              {formError && (
                <div data-testid="eval-proposal-form-error" className="text-xs text-[var(--danger)]">
                  {formError}
                </div>
              )}
              <div>
                <button
                  type="submit"
                  data-testid="eval-proposal-create"
                  disabled={creating || !suites || suites.length === 0}
                  className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
                >
                  {creating ? zh.evalsProposalCreating : zh.evalsProposalCreate}
                </button>
              </div>
            </form>

            {proposals && visibleProposals.length === 0 && (
              <div
                data-testid="evals-proposals-empty"
                className="rounded-xl border border-dashed border-[var(--border)] px-4 py-6 text-center text-sm text-[var(--muted)]"
              >
                {zh.evalsProposalsEmpty}
              </div>
            )}
            {visibleProposals.map((proposal) => {
              const locked = proposal.status === "promoted" || proposal.status === "rejected";
              return (
                <article
                  key={proposal.id}
                  data-testid="eval-proposal-card"
                  data-proposal={proposal.id}
                  data-status={proposal.status}
                  className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
                >
                  <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{proposal.name}</span>
                        <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                          {proposal.kind === "skill" ? zh.evalsProposalKindSkill : zh.evalsProposalKindPrompt}
                        </span>
                        <span
                          data-testid="proposal-status"
                          className={`rounded-full px-2 py-0.5 text-[11px] ${proposalStatusClass(proposal.status)}`}
                        >
                          {proposalStatusLabel(proposal.status)}
                        </span>
                        <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 font-mono text-[11px] text-[var(--muted)]">
                          {proposal.suiteId}
                        </span>
                        {proposal.scenarioId && (
                          <span
                            data-testid="eval-proposal-scenario"
                            className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
                          >
                            {`${zh.evalsScenarioBadgePrefix}${scenarioName(proposal.scenarioId)}`}
                          </span>
                        )}
                      </div>
                      {proposal.rationale && <div className="mt-1 text-xs text-[var(--muted)]">{proposal.rationale}</div>}
                      {proposal.scenarioId && (
                        <div data-testid="eval-proposal-scenario-target" className="mt-1 text-[11px] text-[var(--muted)]">
                          {zh.evalsProposalScenarioTarget}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="proposal-evaluate"
                        disabled={busy !== null || locked}
                        onClick={() => void evaluateProposal(proposal)}
                        className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)] hover:bg-[var(--panel-2)] disabled:opacity-40"
                      >
                        {busy === `prop:${proposal.id}:evaluate` ? zh.evalsProposalEvaluating : zh.evalsProposalEvaluate}
                      </button>
                      <button
                        type="button"
                        data-testid="proposal-approve"
                        disabled={busy !== null || proposal.status !== "passed"}
                        onClick={() => void approveProposal(proposal)}
                        className="rounded-lg bg-[var(--accent)] px-2 py-1 text-xs font-medium text-white disabled:opacity-40"
                      >
                        {busy === `prop:${proposal.id}:approve` ? zh.evalsProposalApproving : zh.evalsProposalApprove}
                      </button>
                      <button
                        type="button"
                        data-testid="proposal-reject"
                        disabled={busy !== null || locked}
                        onClick={() => void rejectProposal(proposal)}
                        className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--danger)] disabled:opacity-40"
                      >
                        {zh.evalsProposalReject}
                      </button>
                    </div>
                  </div>
                  <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-[11px]">
                    {proposal.content}
                  </pre>
                  {(proposal.baselineScore !== undefined || proposal.evalScore !== undefined) && (
                    <div
                      data-testid="proposal-eval-summary"
                      className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]"
                    >
                      <span>{`${zh.evalsProposalBaseline} ${proposal.baselineScore?.toFixed(2) ?? "-"}`}</span>
                      <span>→</span>
                      <span>{`${zh.evalsProposalCandidate} ${proposal.evalScore?.toFixed(2) ?? "-"}`}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] ${
                          proposal.gatePassed
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "bg-[var(--danger-soft)] text-[var(--danger)]"
                        }`}
                      >
                        {`${zh.evalsProposalGate}：${proposal.gatePassed ? zh.evalsProposalGatePassed : zh.evalsProposalGateFailed}`}
                      </span>
                    </div>
                  )}
                  {proposal.status === "promoted" && proposal.promotedPath && (
                    <div data-testid="proposal-promoted" className="mt-2 break-all text-xs text-[var(--muted)]">
                      <span>{`${zh.evalsProposalPromotedTo} ${proposal.promotedPath}`}</span>
                      {proposal.gitCommit && (
                        <span className="ml-2 font-mono">{`${zh.evalsProposalGitCommit} ${proposal.gitCommit.slice(0, 10)}`}</span>
                      )}
                      {proposal.gitError && <div className="text-[var(--danger)]">{proposal.gitError}</div>}
                    </div>
                  )}
                  {proposal.status === "rejected" && proposal.rejectReason && (
                    <div className="mt-2 text-xs text-[var(--muted)]">{`${zh.evalsProposalRejectedReason}：${proposal.rejectReason}`}</div>
                  )}
                </article>
              );
            })}
          </section>
        </div>
      </div>
    </div>
  );
}
