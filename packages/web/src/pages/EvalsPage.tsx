import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, Chip, Input, Label, TextArea } from "@heroui/react";
import { RefreshCw } from "lucide-react";
import type {
    EvalAdvice,
    EvalAdviceLayer,
    EvalAdviceStatus,
    EvalCandidateKind,
    EvalCandidateTarget,
    EvalCheck,
    EvalContextMessage,
    EvalDiagnosis,
    EvalProposal,
    EvalProposalStatus,
    EvalRun,
    EvalRunStatus,
    EvalSuite,
    EvalTask,
    EvalTaskExpectation,
    EvalTaskRootCause,
    EvalTaskSplit,
    EvolutionCandidate,
    EvolutionRun,
    Scenario,
    SessionSummary,
} from "@reprise-lab/protocol";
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
    turnFrom: "",
    turnTo: "",
    problematic: false,
    problemNote: "",
};
interface ImportFormState {
    scenarioId: string;
    sessionId: string;
    suiteId: string;
    name: string;
    checksText: string;
    includeAllTurns: boolean;
    turnFrom: string;
    turnTo: string;
    problematic: boolean;
    problemNote: string;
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
function candidateTargetLabel(target: EvalCandidateTarget | undefined, kind: EvalCandidateKind, scenarioId: string | null | undefined): string {
    const resolved = target ?? (scenarioId ? (kind === "skill" ? "scenario_skill" : "scenario_prompt") : (kind === "skill" ? "global_skill" : "global_prompt"));
    switch (resolved) {
        case "scenario_skill":
            return zh.evalsTargetScenarioSkill;
        case "scenario_prompt":
            return zh.evalsTargetScenarioPrompt;
        case "scenario_system_prompt":
            return zh.evalsTargetScenarioSystemPrompt;
        case "global_skill":
            return zh.evalsTargetGlobalSkill;
        case "global_prompt":
            return zh.evalsTargetGlobalPrompt;
    }
}
function splitLabel(split: EvalTaskSplit): string {
    switch (split) {
        case "target":
            return zh.evalsSplitTarget;
        case "regression":
            return zh.evalsSplitRegression;
        case "holdout":
            return zh.evalsSplitHoldout;
    }
}
function rootCauseLabel(rootCause: EvalTaskRootCause): string {
    switch (rootCause) {
        case "skill":
            return zh.evalsRootCauseSkill;
        case "prompt":
            return zh.evalsRootCausePrompt;
        case "mcp":
            return zh.evalsRootCauseMcp;
        case "mixed":
            return zh.evalsRootCauseMixed;
        case "unactionable":
            return zh.evalsRootCauseUnactionable;
    }
}
function replaySourceLabel(source: "session_recorded" | "baseline"): string {
    return source === "baseline" ? zh.evalsReplaySourceBaseline : zh.evalsReplaySourceRecorded;
}
function expectationsSummary(expectations: EvalTaskExpectation[] | undefined): string | null {
    if (!expectations || expectations.length === 0)
        return null;
    return expectations.some((e) => !e.confirmed) ? zh.evalsExpectationsPending : zh.evalsExpectationsConfirmed;
}
function contextSummary(context: EvalContextMessage[] | undefined): string | null {
    if (!context || context.length === 0)
        return null;
    return `${zh.evalsTaskContextPrefix} ${context.length} ${zh.evalsTaskContextSuffix}`;
}
function adviceLayerLabel(layer: EvalAdviceLayer): string {
    switch (layer) {
        case "scenario":
            return zh.evalsAdviceLayerScenario;
        case "server":
            return zh.evalsAdviceLayerServer;
        case "tool":
            return zh.evalsAdviceLayerTool;
        case "permission":
            return zh.evalsAdviceLayerPermission;
    }
}
function adviceStatusLabel(status: EvalAdviceStatus): string {
    switch (status) {
        case "accepted":
            return zh.evalsAdviceStatusAccepted;
        case "dismissed":
            return zh.evalsAdviceStatusDismissed;
        case "applied":
            return zh.evalsAdviceStatusApplied;
        default:
            return zh.evalsAdviceStatusOpen;
    }
}
function adviceStatusColor(status: EvalAdviceStatus): "success" | "danger" | "warning" | "default" | "accent" {
    switch (status) {
        case "accepted":
            return "accent";
        case "applied":
            return "success";
        case "dismissed":
            return "default";
        default:
            return "warning";
    }
}
function adviceCanApply(item: EvalAdvice): boolean {
    if (item.layer !== "scenario" || item.status === "applied" || item.status === "dismissed")
        return false;
    const patch = item.configPatch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch))
        return false;
    const keys = Object.keys(patch as Record<string, unknown>);
    return keys.length > 0 && keys.every((key) => key === "mcpServers" || key === "permissions");
}
function replayEntrySummary(entry: { tool: string; args?: unknown; result: string }): string {
    const args = entry.args === undefined ? "" : ` ${JSON.stringify(entry.args)}`;
    const result = entry.result.length > 100 ? `${entry.result.slice(0, 100)}…` : entry.result;
    return `${entry.tool}${args} → ${result}`;
}
function replayKeyFor(suiteId: string, taskId: string): string {
    return `${suiteId}:${taskId}`;
}
function runLabel(run: EvalRun): string {
    if (!run.candidate)
        return zh.evalsRunBaselineLabel;
    const kind = run.candidate.kind === "skill" ? zh.evalsRunSkillLabel : zh.evalsRunPromptLabel;
    const target = run.candidate.target ? `（${candidateTargetLabel(run.candidate.target, run.candidate.kind, run.scenarioId)}）` : "";
    return `${kind}：${run.candidate.name}${target}`;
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
function evolutionStatusLabel(status: EvolutionRun["status"]): string {
    switch (status) {
        case "queued":
            return zh.evalsEvolutionStatusQueued;
        case "running":
            return zh.evalsEvolutionStatusRunning;
        case "completed":
            return zh.evalsEvolutionStatusCompleted;
        case "failed":
            return zh.evalsEvolutionStatusFailed;
        case "cancelled":
            return zh.evalsEvolutionStatusCancelled;
    }
}
function evolutionStatusColor(status: EvolutionRun["status"]): "success" | "danger" | "warning" | "default" {
    if (status === "completed")
        return "success";
    if (status === "failed")
        return "danger";
    if (status === "running" || status === "queued")
        return "warning";
    return "default";
}
function evolutionOriginLabel(origin: EvolutionCandidate["origin"]): string {
    switch (origin) {
        case "seed":
            return zh.evalsEvolutionOriginSeed;
        case "analysis":
            return zh.evalsEvolutionOriginAnalysis;
        case "merge":
            return zh.evalsEvolutionOriginMerge;
        default:
            return zh.evalsEvolutionOriginReflection;
    }
}

interface ProposalFormState {
    kind: EvalCandidateKind;
    target: string;
    name: string;
    suiteId: string;
    content: string;
    rationale: string;
}
const EMPTY_FORM: ProposalFormState = { kind: "skill", target: "", name: "", suiteId: "", content: "", rationale: "" };
type EvalWorkflowTab = "analyze" | "tasks" | "evolve" | "approve";
export function EvalsPage({ onToggleSidebar }: {
    onToggleSidebar: () => void;
}) {
    const [suites, setSuites] = useState<EvalSuite[] | null>(null);
    const [runs, setRuns] = useState<EvalRun[] | null>(null);
    const [proposals, setProposals] = useState<EvalProposal[] | null>(null);
    const [advice, setAdvice] = useState<EvalAdvice[] | null>(null);
    const [diagnoses, setDiagnoses] = useState<EvalDiagnosis[] | null>(null);
    const [evolutions, setEvolutions] = useState<EvolutionRun[] | null>(null);
    const [evolutionMaxGenerations, setEvolutionMaxGenerations] = useState("3");
    const [evolutionMaxEvalRuns, setEvolutionMaxEvalRuns] = useState("12");
    const [evolutionMcpMock, setEvolutionMcpMock] = useState(false);
    const [scenarios, setScenarios] = useState<Scenario[]>([]);
    const [sessions, setSessions] = useState<SessionSummary[]>([]);
    const [scenarioFilter, setScenarioFilter] = useState("");
    const [activeTab, setActiveTab] = useState<EvalWorkflowTab>("analyze");
    const [importForm, setImportForm] = useState<ImportFormState>(EMPTY_IMPORT_FORM);
    const [importError, setImportError] = useState<string | null>(null);
    const [importBusy, setImportBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [openSuite, setOpenSuite] = useState<string | null>(null);
    const [form, setForm] = useState<ProposalFormState>(EMPTY_FORM);
    const [replayDraft, setReplayDraft] = useState<Record<string, string[]>>({});
    const [mcpMockEval, setMcpMockEval] = useState(false);
    const [analysisBusy, setAnalysisBusy] = useState(false);
    const [analysisError, setAnalysisError] = useState<string | null>(null);
    const [candidateSuiteByDiagnosis, setCandidateSuiteByDiagnosis] = useState<Record<string, string>>({});
    const load = useCallback(async (silent = false) => {
        try {
            const [suiteList, runList, proposalList, adviceList, diagnosisList, evolutionList, scenarioList, sessionList] = await Promise.all([
                api.listEvalSuites(),
                api.listEvalRuns(),
                api.listEvalProposals(),
                api.listEvalAdvice(),
                api.listEvalDiagnoses(),
                api.listEvalEvolutions(),
                api.listScenarios(),
                api.listSessions(),
            ]);
            setSuites(suiteList);
            setRuns(runList);
            setProposals(proposalList);
            setAdvice(adviceList);
            setDiagnoses(diagnosisList);
            setEvolutions(evolutionList);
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
        if (!form.content.trim() || !form.suiteId || (!name && form.target !== "scenario_system_prompt")) {
            setFormError(zh.evalsProposalNeedContent);
            return;
        }
        setCreating(true);
        setFormError(null);
        try {
            const created = await api.createEvalProposal({
                kind: form.kind,
                ...(form.target ? { target: form.target as EvalCandidateTarget } : {}),
                ...(name ? { name } : {}),
                content: form.content,
                suiteId: form.suiteId,
                ...(form.rationale.trim() ? { rationale: form.rationale.trim() } : {}),
            });
            setProposals((prev) => [created, ...(prev ?? []).filter((p) => p.id !== created.id)]);
            setForm({ ...EMPTY_FORM, kind: form.kind, suiteId: form.suiteId, target: form.target });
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
            replaceProposal(await api.evaluateEvalProposal(proposal.id, mcpMockEval ? { mcpMock: true } : {}));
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
    const replaceSuite = (updated: EvalSuite) => {
        setSuites((prev) => (prev ? prev.map((s) => (s.id === updated.id ? updated : s)) : prev));
    };
    const confirmExpectations = async (suiteId: string, taskId: string) => {
        if (busy)
            return;
        setBusy(`task:${suiteId}:${taskId}:expectations`);
        setError(null);
        try {
            replaceSuite(await api.confirmEvalTaskExpectations(suiteId, taskId, {}));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const toggleReplayCall = (key: string, callId: string, allIds: string[]) => {
        setReplayDraft((prev) => {
            const current = prev[key] ?? allIds;
            const next = current.includes(callId) ? current.filter((id) => id !== callId) : [...current, callId];
            return { ...prev, [key]: next };
        });
    };
    const confirmReplaySelection = async (suite: EvalSuite, task: EvalTask) => {
        if (busy)
            return;
        const entries = task.mcpReplay ?? [];
        const callIds = entries.map((entry) => entry.callId).filter((id): id is string => Boolean(id));
        const allHaveCallId = entries.length > 0 && callIds.length === entries.length;
        const key = replayKeyFor(suite.id, task.id);
        const selected = allHaveCallId ? (replayDraft[key] ?? callIds) : undefined;
        if (allHaveCallId && selected && selected.length === 0) {
            setError(zh.evalsReplayPickerNeedOne);
            return;
        }
        setBusy(`task:${suite.id}:${task.id}:replay`);
        setError(null);
        try {
            await api.confirmRecordedMcpReplay(suite.id, task.id, allHaveCallId ? selected : undefined);
            setReplayDraft((prev) => {
                const next = { ...prev };
                delete next[key];
                return next;
            });
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const replaceAdvice = (updated: EvalAdvice) => {
        setAdvice((prev) => (prev ? prev.map((a) => (a.id === updated.id ? updated : a)) : prev));
    };
    const updateAdviceStatus = async (item: EvalAdvice, status: "accepted" | "dismissed") => {
        if (busy)
            return;
        setBusy(`advice:${item.id}:${status}`);
        setError(null);
        try {
            replaceAdvice(await api.updateEvalAdviceStatus(item.id, { status }));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const applyAdvice = async (item: EvalAdvice) => {
        if (busy)
            return;
        if (!window.confirm(zh.evalsAdviceApplyConfirm))
            return;
        setBusy(`advice:${item.id}:apply`);
        setError(null);
        try {
            replaceAdvice(await api.applyEvalAdvice(item.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const replaceEvolution = (updated: EvolutionRun) => {
        setEvolutions((prev) => (prev ? prev.map((e) => (e.id === updated.id ? updated : e)) : prev));
    };
    const parseEvolutionBudget = (): { budget?: { maxGenerations: number; maxEvalRuns: number }; error?: string } => {
        const maxGenerations = Number(evolutionMaxGenerations.trim());
        const maxEvalRuns = Number(evolutionMaxEvalRuns.trim());
        if (!Number.isInteger(maxGenerations) || maxGenerations < 0 || !Number.isInteger(maxEvalRuns) || maxEvalRuns < 1)
            return { error: zh.evalsEvolutionBudgetInvalid };
        return { budget: { maxGenerations, maxEvalRuns } };
    };
    const startEvolution = async (diagnosis: EvalDiagnosis, suiteId: string) => {
        if (busy || !suiteId)
            return;
        const parsedBudget = parseEvolutionBudget();
        if (parsedBudget.error) {
            setError(parsedBudget.error);
            return;
        }
        setBusy(`diagnosis:${diagnosis.id}:evolution`);
        setError(null);
        try {
            const started = await api.startEvalEvolution({
                suiteId,
                analysisId: diagnosis.id,
                ...(evolutionMcpMock ? { mcpMock: true } : {}),
                ...(parsedBudget.budget ? { budget: parsedBudget.budget } : {}),
            });
            setEvolutions((prev) => [started.evolution, ...(prev ?? []).filter((e) => e.id !== started.evolution.id)]);
            await load(true);
            setActiveTab("evolve");
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const cancelEvolution = async (evolution: EvolutionRun) => {
        if (busy)
            return;
        setBusy(`evolution:${evolution.id}:cancel`);
        setError(null);
        try {
            replaceEvolution(await api.cancelEvalEvolution(evolution.id));
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const resumeEvolution = async (evolution: EvolutionRun) => {
        if (busy)
            return;
        setBusy(`evolution:${evolution.id}:resume`);
        setError(null);
        try {
            const resumed = await api.resumeEvalEvolution(evolution.id);
            replaceEvolution(resumed.evolution);
            await load(true);
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const materializeEvolutionCandidate = async (evolution: EvolutionRun, candidate: EvolutionCandidate) => {
        if (busy)
            return;
        setBusy(`evolution:${evolution.id}:${candidate.id}:materialize`);
        setError(null);
        try {
            const proposal = await api.materializeEvalEvolutionCandidate(evolution.id, candidate.id);
            replaceProposal(proposal);
            await load(true);
            setActiveTab("approve");
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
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
    const visibleAdvice = (advice ?? []).filter((a) => matchesScenarioFilter(a.scenarioId));
    const visibleDiagnoses = (diagnoses ?? []).filter((d) => matchesScenarioFilter(d.scenarioId));
    const visibleEvolutions = (evolutions ?? []).filter((e) => matchesScenarioFilter(e.scenarioId));
    const pendingProposals = visibleProposals.filter((p) => p.status === "draft" || p.status === "passed").length;
    const openAdvice = visibleAdvice.filter((a) => a.status === "open").length;
    const runningEvolutions = visibleEvolutions.filter((e) => e.status === "running" || e.status === "queued").length;
    const workflowSteps: Array<{
        id: EvalWorkflowTab;
        index: number;
        title: string;
        desc: string;
        hint: string;
    }> = [
        {
            id: "analyze",
            index: 1,
            title: zh.evalsStepAnalyze,
            desc: zh.evalsStepAnalyzeDesc,
            hint: `${visibleDiagnoses.length} ${zh.evalsStepCountDiagnoses}`,
        },
        {
            id: "tasks",
            index: 2,
            title: zh.evalsStepTasks,
            desc: zh.evalsStepTasksDesc,
            hint: `${visibleSuites.length} ${zh.evalsStepCountSuites}`,
        },
        {
            id: "evolve",
            index: 3,
            title: zh.evalsStepEvolve,
            desc: zh.evalsStepEvolveDesc,
            hint: `${visibleEvolutions.length} ${zh.evalsStepCountEvolutions}${runningEvolutions > 0 ? ` · ${runningEvolutions} ${zh.evalsStepCountRunning}` : ""}`,
        },
        {
            id: "approve",
            index: 4,
            title: zh.evalsStepApprove,
            desc: zh.evalsStepApproveDesc,
            hint: `${pendingProposals} ${zh.evalsStepCountPendingApprovals}${openAdvice > 0 ? ` · ${openAdvice} ${zh.evalsStepCountOpenAdvice}` : ""}`,
        },
    ];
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
    const runImport = async (event?: FormEvent) => {
        event?.preventDefault();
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
        const turnFromRaw = importForm.turnFrom.trim();
        const turnToRaw = importForm.turnTo.trim();
        let turnRange: { from: number; to: number } | undefined;
        if (turnFromRaw || turnToRaw) {
            const from = Number(turnFromRaw);
            const to = Number(turnToRaw);
            if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
                setImportError(zh.evalsImportTurnRangeInvalid);
                return;
            }
            turnRange = { from, to };
        }
        setImportBusy(true);
        setImportError(null);
        try {
            await api.createEvalSuiteFromSession({
                sessionId,
                suiteId,
                name,
                ...(checks.length > 0 ? { checks } : {}),
                ...(importForm.includeAllTurns ? { includeAllTurns: true } : {}),
                ...(turnRange ? { turnRange } : {}),
                ...(importForm.problematic ? { split: "target" as const } : {}),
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
    const parseImportTurnRange = (): { range?: { from: number; to: number }; error?: string } => {
        const turnFromRaw = importForm.turnFrom.trim();
        const turnToRaw = importForm.turnTo.trim();
        if (!turnFromRaw && !turnToRaw)
            return {};
        const from = Number(turnFromRaw);
        const to = Number(turnToRaw);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from)
            return { error: zh.evalsImportTurnRangeInvalid };
        return { range: { from, to } };
    };
    const runAnalysis = async () => {
        if (analysisBusy)
            return;
        const sessionId = importForm.sessionId.trim();
        if (!sessionId) {
            setAnalysisError(zh.evalsImportNeedFields);
            return;
        }
        const parsedRange = parseImportTurnRange();
        if (parsedRange.error) {
            setAnalysisError(parsedRange.error);
            return;
        }
        setAnalysisBusy(true);
        setAnalysisError(null);
        try {
            await api.analyzeEvalSession({
                sessionId,
                ...(parsedRange.range ? { turnRange: parsedRange.range } : {}),
                ...(importForm.problemNote.trim() ? { problemNote: importForm.problemNote.trim() } : {}),
            });
            await load(true);
        }
        catch (err) {
            setAnalysisError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setAnalysisBusy(false);
        }
    };
    const createSuiteFromDiagnosis = async (diagnosis: EvalDiagnosis) => {
        if (busy)
            return;
        const short = diagnosis.id.replace(/^diag_/, "").replace(/[^A-Za-z0-9._-]/g, "");
        const suiteId = `analysis-${short}`.slice(0, 60);
        setBusy(`diagnosis:${diagnosis.id}:suite`);
        setError(null);
        try {
            const suite = await api.createEvalSuiteFromDiagnosis(diagnosis.id, {
                suiteId,
                name: `链路诊断 ${diagnosis.id}`,
            });
            setCandidateSuiteByDiagnosis((prev) => ({ ...prev, [diagnosis.id]: suite.id }));
            setOpenSuite(suite.id);
            await load(true);
            setActiveTab("tasks");
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
        }
    };
    const generateCandidate = async (diagnosis: EvalDiagnosis, suiteId: string) => {
        if (busy || !suiteId)
            return;
        setBusy(`diagnosis:${diagnosis.id}:candidate`);
        setError(null);
        try {
            const proposal = await api.generateEvalCandidate(diagnosis.id, { suiteId });
            replaceProposal(proposal);
            await load(true);
            setActiveTab("approve");
        }
        catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        finally {
            setBusy(null);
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
        <div className="flex flex-col gap-1">
          <p className="text-xs leading-relaxed text-muted">{zh.evalsWorkflowHint}</p>
          <details className="text-[11px] text-muted">
            <summary className="cursor-pointer select-none">{zh.evalsHintDetails}</summary>
            <p className="mt-1 leading-relaxed">{zh.evalsHint}</p>
          </details>
        </div>
        {error && <AlertBox status="danger" testId="evals-error">{error}</AlertBox>}
        <div className="flex flex-wrap gap-2" data-testid="eval-workflow-steps">
          {workflowSteps.map((step) => {
            const active = activeTab === step.id;
            return (
              <button
                key={step.id}
                type="button"
                data-testid={`eval-step-${step.id}`}
                aria-current={active ? "step" : undefined}
                onClick={() => setActiveTab(step.id)}
                className={`flex min-w-[180px] flex-1 basis-[180px] items-start gap-2.5 rounded-2xl border px-3 py-2.5 text-left transition ${
                  active ? "border-accent bg-accent-soft" : "border-border bg-surface hover:bg-surface-secondary"
                }`}
              >
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                    active ? "bg-accent text-accent-foreground" : "bg-surface-secondary text-muted"
                  }`}
                >
                  {step.index}
                </span>
                <span className="min-w-0">
                  <span className="block text-xs font-semibold text-foreground">{step.title}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-muted">{step.desc}</span>
                  <span className="mt-1 block text-[11px] text-muted">{step.hint}</span>
                </span>
              </button>
            );
          })}
        </div>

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

        {activeTab === "analyze" && (
          <>
        <Card data-testid="eval-import-section" className="gap-4 p-5">
          <div>
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent-soft-foreground">1</span>
              <h2 className="text-sm font-semibold text-foreground">{zh.evalsAnalyzeTitle}</h2>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-muted">{zh.evalsAnalyzeHint}</p>
          </div>
          {scenarios.length === 0 ? (
            <div data-testid="eval-import-no-scenarios" className="text-xs text-muted">{zh.evalsImportNoScenarios}</div>
          ) : (
            <form
              data-testid="eval-import-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runAnalysis();
              }}
              className="flex flex-col gap-3"
            >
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
                  <Label className="text-xs text-muted">{zh.evalsImportTurnFrom}</Label>
                  <Input
                    data-testid="eval-import-turn-from"
                    type="number"
                    min={1}
                    variant="secondary"
                    fullWidth
                    value={importForm.turnFrom}
                    onChange={(e) => setImportForm({ ...importForm, turnFrom: e.target.value })}
                    placeholder={zh.evalsImportTurnRangePlaceholder}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label className="text-xs text-muted">{zh.evalsImportTurnTo}</Label>
                  <Input
                    data-testid="eval-import-turn-to"
                    type="number"
                    min={1}
                    variant="secondary"
                    fullWidth
                    value={importForm.turnTo}
                    onChange={(e) => setImportForm({ ...importForm, turnTo: e.target.value })}
                    placeholder={zh.evalsImportTurnRangePlaceholder}
                  />
                </div>
              </div>
              <div className="text-[11px] text-muted">{zh.evalsImportTurnRangeHint}</div>
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted">{zh.evalsDiagnosisProblemNote}</Label>
                <TextArea
                  data-testid="eval-analysis-problem-note"
                  variant="secondary"
                  fullWidth
                  value={importForm.problemNote}
                  onChange={(e) => setImportForm({ ...importForm, problemNote: e.target.value })}
                  placeholder={zh.evalsDiagnosisProblemNotePlaceholder}
                  rows={2}
                  className="resize-y"
                />
              </div>
              {analysisError && <AlertBox status="danger" testId="eval-analysis-error">{analysisError}</AlertBox>}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  data-testid="eval-analysis-start"
                  isDisabled={analysisBusy || importBusy || !importForm.sessionId}
                >
                  {analysisBusy ? zh.evalsDiagnosisStarting : zh.evalsDiagnosisStart}
                </Button>
                <span className="text-[11px] text-muted">{zh.evalsAnalyzeButtonHint}</span>
              </div>
              <details data-testid="eval-import-advanced" className="rounded-xl border border-border px-3 py-2">
                <summary className="cursor-pointer select-none text-xs font-medium text-foreground">
                  {zh.evalsImportAdvancedToggle}
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                  <div className="text-[11px] text-muted">{zh.evalsImportAdvancedHint}</div>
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
                  <CheckboxField
                    testId="eval-import-problematic"
                    isSelected={importForm.problematic}
                    onChange={(selected) => setImportForm({ ...importForm, problematic: selected })}
                  >
                    <span className="text-xs text-foreground">{zh.evalsImportProblematic}</span>
                  </CheckboxField>
                  {importError && <AlertBox status="danger" testId="eval-import-error">{importError}</AlertBox>}
                  <div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="eval-import-submit"
                      isDisabled={importBusy || importSessions.length === 0}
                      onPress={() => void runImport()}
                    >
                      {importBusy ? zh.evalsImportSubmitting : zh.evalsImportSubmit}
                    </Button>
                  </div>
                </div>
              </details>
            </form>
          )}
        </Card>

        <section className="flex flex-col gap-2.5" data-testid="eval-diagnosis-section">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.evalsDiagnosisTitle}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsDiagnosisHint}</p>
          </div>
          {diagnoses && visibleDiagnoses.length === 0 && (
            <div
              data-testid="evals-diagnosis-empty"
              className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              {zh.evalsDiagnosisEmpty}
            </div>
          )}
          {visibleDiagnoses.map((diagnosis) => {
            const matchingSuites = (suites ?? []).filter((s) => s.scenarioId === diagnosis.scenarioId);
            const chosen = candidateSuiteByDiagnosis[diagnosis.id];
            const candidateSuiteId = chosen && matchingSuites.some((s) => s.id === chosen) ? chosen : (matchingSuites[0]?.id ?? "");
            const draftCount = diagnosis.taskDrafts?.length ?? 0;
            const pendingExpectations = (diagnosis.taskDrafts ?? []).some((t) => (t.expectations ?? []).some((e) => !e.confirmed));
            const suiteBusy = busy === `diagnosis:${diagnosis.id}:suite`;
            const candidateBusy = busy === `diagnosis:${diagnosis.id}:candidate`;
            const evolutionBusy = busy === `diagnosis:${diagnosis.id}:evolution`;
            return (
              <Card key={diagnosis.id} data-testid="eval-diagnosis-card" data-diagnosis={diagnosis.id} className="gap-2 p-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs text-muted">{diagnosis.id}</span>
                  <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(diagnosis.scenarioId)}`}</Chip>
                  {diagnosis.model && <Chip color="default" variant="soft" size="sm" className="font-mono">{diagnosis.model}</Chip>}
                </div>
                <div data-testid="diagnosis-summary" className="text-xs text-foreground">
                  <span className="text-muted">{`${zh.evalsDiagnosisSummaryPrefix}：`}</span>
                  {diagnosis.summary}
                </div>
                <div className="text-[11px] text-muted">
                  {`${zh.evalsDiagnosisSourcePrefix}：${diagnosis.source.sessionId}`}
                  {diagnosis.source.turnRange
                    ? ` · ${zh.evalsDiagnosisTurnPrefix} ${diagnosis.source.turnRange.from}-${diagnosis.source.turnRange.to} ${zh.evalsDiagnosisTurnSuffix}`
                    : ""}
                  {diagnosis.source.problemNote ? ` · ${zh.evalsDiagnosisProblemPrefix}：${diagnosis.source.problemNote}` : ""}
                </div>
                <div>
                  <div className="text-[11px] font-medium text-muted">{zh.evalsDiagnosisFindingsPrefix}</div>
                  {diagnosis.findings.length === 0 ? (
                    <div className="text-xs text-muted">{zh.evalsDiagnosisNoFindings}</div>
                  ) : (
                    <ul className="mt-1 flex flex-col gap-1.5">
                      {diagnosis.findings.map((finding) => (
                        <li key={finding.id} data-testid="diagnosis-finding" className="rounded-xl bg-surface-secondary px-2.5 py-1.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Chip color={finding.category === "mcp" ? "warning" : finding.category === "unactionable" ? "default" : "accent"} variant="soft" size="sm">
                              {rootCauseLabel(finding.category)}
                            </Chip>
                            <span className="text-muted">{`${zh.evalsDiagnosisTurnPrefix} ${finding.turnIndex} ${zh.evalsDiagnosisTurnSuffix}`}</span>
                            <span className="text-[11px] text-muted">{`${Math.round(finding.confidence * 100)}%`}</span>
                            {finding.expectation && (
                              <Chip color="default" variant="soft" size="sm">
                                {`${zh.evalsDiagnosisExpectationPrefix}：${finding.expectation}`}
                              </Chip>
                            )}
                          </div>
                          <div className="mt-1 text-foreground">{finding.rootCause}</div>
                          {finding.suggestion && (
                            <div className="mt-0.5 text-muted">{`${zh.evalsDiagnosisSuggestionPrefix}：${finding.suggestion}`}</div>
                          )}
                          {finding.evidence.length > 0 && (
                            <ul className="mt-0.5 flex flex-col gap-0.5 text-[11px] text-muted">
                              {finding.evidence.map((ev, i) => (
                                <li key={i} className="break-words">
                                  {`${zh.evalsDiagnosisEvidencePrefix}：${ev.excerpt}${ev.entryId ? `（${ev.entryId}）` : ""}`}
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div data-testid="diagnosis-task-drafts" className="text-[11px] text-muted">
                  {draftCount > 0 ? (
                    <>
                      <span>{`${zh.evalsDiagnosisTaskDraftsPrefix}：${diagnosis.taskDrafts!.map((t) => t.id).join(", ")}`}</span>
                      {pendingExpectations && <span className="ml-1">{zh.evalsDiagnosisTaskDraftsPending}</span>}
                    </>
                  ) : (
                    <span>{zh.evalsDiagnosisNoTaskDrafts}</span>
                  )}
                  {diagnosis.adviceIds && diagnosis.adviceIds.length > 0 && (
                    <span className="ml-2">{`${zh.evalsDiagnosisAdvicePrefix}：${diagnosis.adviceIds.length}`}</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="diagnosis-create-suite"
                    isDisabled={busy !== null || draftCount === 0}
                    onPress={() => void createSuiteFromDiagnosis(diagnosis)}
                  >
                    {suiteBusy ? zh.evalsDiagnosisCreatingSuite : zh.evalsDiagnosisCreateSuite}
                  </Button>
                  {matchingSuites.length > 0 && draftCount > 0 ? (
                    <>
                      <SelectField
                        testId="diagnosis-candidate-suite"
                        ariaLabel={zh.evalsDiagnosisCandidateSuite}
                        value={candidateSuiteId}
                        onChange={(value) => setCandidateSuiteByDiagnosis((prev) => ({ ...prev, [diagnosis.id]: value }))}
                        options={matchingSuites.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` }))}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        data-testid="diagnosis-generate-candidate"
                        isDisabled={busy !== null || !candidateSuiteId}
                        onPress={() => void generateCandidate(diagnosis, candidateSuiteId)}
                      >
                        {candidateBusy ? zh.evalsDiagnosisGeneratingCandidate : zh.evalsDiagnosisGenerateCandidate}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="diagnosis-start-evolution"
                        isDisabled={busy !== null || !candidateSuiteId}
                        onPress={() => void startEvolution(diagnosis, candidateSuiteId)}
                      >
                        {evolutionBusy ? zh.evalsEvolutionStarting : zh.evalsEvolutionStart}
                      </Button>
                    </>
                  ) : (
                    <span className="text-[11px] text-muted">{zh.evalsDiagnosisNeedSuite}</span>
                  )}
                </div>
              </Card>
            );
          })}
        </section>
          </>
        )}

        {activeTab === "tasks" && (
          <>
        <section className="flex flex-col gap-2.5" data-testid="eval-suites-section">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.evalsSuitesTitle}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsSuitesStepHint}</p>
          </div>
          {suites && visibleSuites.length === 0 && (
            <div
              data-testid="evals-suites-empty"
              className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              <span>{zh.evalsSuitesEmpty}</span>
              <Button type="button" size="sm" variant="outline" data-testid="eval-empty-go-analyze" onPress={() => setActiveTab("analyze")}>
                {zh.evalsGoToAnalyze}
              </Button>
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
                  {suite.tasks.map((task) => {
                    const replayEntries = task.mcpReplay ?? [];
                    const replayCallIds = replayEntries.map((entry) => entry.callId).filter((id): id is string => Boolean(id));
                    const replayAllHaveCallId = replayEntries.length > 0 && replayCallIds.length === replayEntries.length;
                    const replayKey = replayKeyFor(suite.id, task.id);
                    const replaySelected =
                      replayDraft[replayKey] ??
                      (task.mcpReplaySelection?.mode === "recorded" ? (task.mcpReplaySelection.includeCallIds ?? replayCallIds) : replayCallIds);
                    const needsExpectationConfirm = Boolean(task.expectations?.some((e) => !e.confirmed));
                    return (
                    <li key={task.id} data-testid="eval-suite-task" className="rounded-xl bg-surface-secondary px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-medium text-foreground">{task.id}</span>
                        {task.name && <span className="text-foreground">{task.name}</span>}
                        {task.skill && <span className="font-mono text-muted">{`/skill:${task.skill}`}</span>}
                        {task.split && (
                          <span data-testid="eval-task-split">
                            <Chip color="accent" variant="soft" size="sm">{`${zh.evalsTaskSplitPrefix}${splitLabel(task.split)}`}</Chip>
                          </span>
                        )}
                        {task.rootCause && (
                          <span data-testid="eval-task-root-cause">
                            <Chip color={task.rootCause === "mcp" ? "warning" : "default"} variant="soft" size="sm">
                              {`${zh.evalsRootCausePrefix}${rootCauseLabel(task.rootCause)}`}
                            </Chip>
                          </span>
                        )}
                        {contextSummary(task.context) && (
                          <span data-testid="eval-task-context" className="text-[11px] text-muted">{contextSummary(task.context)}</span>
                        )}
                        {expectationsSummary(task.expectations) && (
                          <span data-testid="eval-task-expectations" className="text-[11px] text-muted">
                            {expectationsSummary(task.expectations)}
                          </span>
                        )}
                        {task.mcpReplaySelection && (
                          <span data-testid="eval-task-replay-selection" className="text-[11px] text-muted">
                            {`${task.mcpReplaySelection.mode === "baseline_mock" ? zh.evalsReplaySelectionBaseline : zh.evalsReplaySelectionRecorded} · ${task.mcpReplaySelection.confirmed ? zh.evalsReplaySelectionConfirmed : zh.evalsReplaySelectionUnconfirmed}`}
                          </span>
                        )}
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
                      {needsExpectationConfirm && (
                        <div className="mt-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="eval-task-confirm-expectations"
                            isDisabled={busy !== null}
                            onPress={() => void confirmExpectations(suite.id, task.id)}
                          >
                            {zh.evalsTaskConfirmExpectations}
                          </Button>
                        </div>
                      )}
                      {replayEntries.length > 0 && (
                        <details data-testid="eval-replay-picker" className="mt-1">
                          <summary className="cursor-pointer text-[11px] text-muted">{zh.evalsReplayPickerTitle}</summary>
                          <div className="mt-1 flex flex-col gap-1">
                            <div className="text-[11px] text-muted">{zh.evalsReplayPickerHint}</div>
                            {replayAllHaveCallId ? (
                              replayEntries.map((entry) => (
                                <CheckboxField
                                  key={entry.callId}
                                  testId={`eval-replay-call-${entry.callId}`}
                                  isSelected={replaySelected.includes(entry.callId!)}
                                  onChange={() => toggleReplayCall(replayKey, entry.callId!, replayCallIds)}
                                >
                                  <span className="break-words text-[11px] text-foreground">{replayEntrySummary(entry)}</span>
                                </CheckboxField>
                              ))
                            ) : (
                              <div className="text-[11px] text-muted">{zh.evalsReplayPickerNoCallId}</div>
                            )}
                            <div>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid="eval-replay-confirm"
                                isDisabled={busy !== null}
                                onPress={() => void confirmReplaySelection(suite, task)}
                              >
                                {busy === `task:${suite.id}:${task.id}:replay`
                                  ? zh.evalsReplayPickerConfirming
                                  : replayAllHaveCallId
                                    ? zh.evalsReplayPickerConfirm
                                    : zh.evalsReplayPickerConfirmAll}
                              </Button>
                            </div>
                          </div>
                        </details>
                      )}
                    </li>
                    );
                  })}
                </ul>
              )}
            </Card>
          ))}
        </section>
          </>
        )}

        {activeTab === "evolve" && (
          <>
        <section className="flex flex-col gap-2.5" data-testid="eval-evolution-section">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.evalsEvolutionTitle}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsEvolutionHint}</p>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsEvolutionNextHint}</p>
          </div>
          <Card data-testid="eval-evolution-config" className="gap-2 p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted">{zh.evalsEvolutionMaxGenerations}</Label>
                <Input
                  data-testid="evolution-max-generations"
                  type="number"
                  min={0}
                  variant="secondary"
                  fullWidth
                  value={evolutionMaxGenerations}
                  onChange={(e) => setEvolutionMaxGenerations(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted">{zh.evalsEvolutionMaxEvalRuns}</Label>
                <Input
                  data-testid="evolution-max-eval-runs"
                  type="number"
                  min={1}
                  variant="secondary"
                  fullWidth
                  value={evolutionMaxEvalRuns}
                  onChange={(e) => setEvolutionMaxEvalRuns(e.target.value)}
                />
              </div>
            </div>
            <CheckboxField
              testId="evolution-mcp-mock"
              isSelected={evolutionMcpMock}
              onChange={setEvolutionMcpMock}
            >
              <span className="text-xs text-foreground">{zh.evalsEvolutionMcpMock}</span>
            </CheckboxField>
            <div className="text-[11px] text-muted">{zh.evalsEvolutionConfigHint}</div>
          </Card>
          {evolutions && visibleEvolutions.length === 0 && (
            <div
              data-testid="evals-evolutions-empty"
              className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              <span>{zh.evalsEvolutionEmpty}</span>
              <Button type="button" size="sm" variant="outline" data-testid="eval-evolution-go-analyze" onPress={() => setActiveTab("analyze")}>
                {zh.evalsGoToAnalyze}
              </Button>
            </div>
          )}
          {visibleEvolutions.map((evolution) => {
            const canCancel = evolution.status === "queued" || evolution.status === "running";
            const canResume = (evolution.status === "failed" || evolution.status === "cancelled") && evolution.candidates.length > 0;
            return (
              <Card
                key={evolution.id}
                data-testid="eval-evolution-card"
                data-evolution={evolution.id}
                data-status={evolution.status}
                className="gap-2 p-4"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs text-muted">{evolution.id}</span>
                  {evolution.scenarioId && (
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(evolution.scenarioId)}`}</Chip>
                  )}
                  <Chip color="default" variant="soft" size="sm" className="font-mono">{evolution.suiteId}</Chip>
                  <span data-testid="evolution-status">
                    <Chip color={evolutionStatusColor(evolution.status)} variant="soft" size="sm">
                      {evolutionStatusLabel(evolution.status)}
                    </Chip>
                  </span>
                  <span data-testid="evolution-mcp-source">
                    <Chip color={evolution.mcpMock ? "warning" : "default"} variant="soft" size="sm">
                      {`${zh.evalsEvolutionMcpSourcePrefix}：${evolution.mcpMock ? zh.evalsEvolutionMcpBaseline : zh.evalsEvolutionMcpRecorded}`}
                    </Chip>
                  </span>
                  <Chip color="default" variant="soft" size="sm">
                    {`${zh.evalsEvolutionGenerationPrefix} ${evolution.generation}/${evolution.budget.maxGenerations}`}
                  </Chip>
                  {evolution.cost && (
                    <span data-testid="evolution-cost" className="text-[11px] text-muted">
                      {`${zh.evalsEvolutionCostPrefix}：评测 ${evolution.cost.evalRuns}/${evolution.budget.maxEvalRuns} · 反思 ${evolution.cost.reflectionCalls}`}
                      {evolution.cost.wallClockMs !== undefined ? ` · ${evolution.cost.wallClockMs}ms` : ""}
                    </span>
                  )}
                  {evolution.stopReason && (
                    <span data-testid="evolution-stop-reason" className="text-[11px] text-muted">
                      {`${zh.evalsEvolutionStopPrefix}：${evolution.stopReason}`}
                    </span>
                  )}
                </div>
                {evolution.error && <AlertBox status="danger" testId="evolution-error">{evolution.error}</AlertBox>}
                {evolution.baselineRunId && (
                  <div data-testid="evolution-baseline" className="break-all text-[11px] text-muted">
                    {`${zh.evalsEvolutionBaselinePrefix}：${evolution.baselineRunId}`}
                    {evolution.fixtureSetIds && Object.keys(evolution.fixtureSetIds).length > 0
                      ? ` · MCP 夹具：${Object.entries(evolution.fixtureSetIds).map(([taskId, setId]) => `${taskId}=${setId}`).join(", ")}`
                      : ""}
                  </div>
                )}
                <div data-testid="evolution-frontier" className="break-all text-[11px] text-muted">
                  {`${zh.evalsEvolutionFrontierPrefix}：${evolution.frontier.length > 0 ? evolution.frontier.join(", ") : "（空）"}`}
                </div>
                {evolution.bestCandidateId && (
                  <div data-testid="evolution-best" className="break-all text-[11px] text-muted">
                    {`${zh.evalsEvolutionBestPrefix}：${evolution.bestCandidateId}`}
                  </div>
                )}
                <div>
                  <div className="text-[11px] font-medium text-muted">{`${zh.evalsEvolutionCandidatesPrefix}（${evolution.candidates.length}）`}</div>
                  <div className="mt-1 flex flex-col gap-1.5">
                    {evolution.candidates.map((candidate) => {
                      const materializeBusy = busy === `evolution:${evolution.id}:${candidate.id}:materialize`;
                      return (
                        <div
                          key={candidate.id}
                          data-testid="evolution-candidate"
                          data-candidate={candidate.id}
                          data-feasible={candidate.feasible ? "true" : "false"}
                          className="rounded-xl bg-surface-secondary px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-muted">{candidate.id}</span>
                            <Chip color="default" variant="soft" size="sm">{evolutionOriginLabel(candidate.origin)}</Chip>
                            <span className="text-[11px] text-muted">{`第 ${candidate.generation} 代`}</span>
                            <Chip color="default" variant="soft" size="sm">
                              {candidateTargetLabel(candidate.target, candidate.kind, evolution.scenarioId)}
                            </Chip>
                            {candidate.name && <span className="font-mono text-[11px] text-muted">{candidate.name}</span>}
                            <span data-testid="evolution-candidate-score" className="text-[11px] text-muted">
                              {`可编辑均分 ${candidate.editableScore?.toFixed(2) ?? "-"}`}
                            </span>
                            <Chip color={candidate.feasible ? "success" : "danger"} variant="soft" size="sm">
                              {candidate.feasible ? zh.evalsEvolutionFeasible : zh.evalsEvolutionInfeasible}
                            </Chip>
                            {candidate.proposalId && (
                              <span data-testid="evolution-candidate-proposal">
                                <Chip color="accent" variant="soft" size="sm">{`${zh.evalsEvolutionMaterialized}：${candidate.proposalId}`}</Chip>
                              </span>
                            )}
                          </div>
                          {candidate.parents.length > 0 && (
                            <div className="mt-0.5 break-all text-[11px] text-muted">
                              {`${zh.evalsEvolutionParentsPrefix}：${candidate.parents.join(", ")}`}
                            </div>
                          )}
                          <div data-testid="evolution-candidate-per-task" className="mt-0.5 break-words text-[11px] text-muted">
                            {Object.entries(candidate.perTask).length > 0
                              ? Object.entries(candidate.perTask).map(([taskId, score]) => `${taskId}:${score.toFixed(2)}`).join(" · ")
                              : "（未评测）"}
                          </div>
                          {candidate.rationale && (
                            <div className="mt-0.5 break-words text-[11px] text-muted">{candidate.rationale}</div>
                          )}
                          {candidate.error && (
                            <div className="mt-0.5 break-words text-[11px] text-danger">{candidate.error}</div>
                          )}
                          {candidate.eliminatedBy && (
                            <div className="mt-0.5 break-words text-[11px] text-muted">
                              {`${zh.evalsEvolutionEliminatedPrefix}：${candidate.eliminatedBy}`}
                            </div>
                          )}
                          {candidate.feasible && !candidate.error && !candidate.proposalId && (
                            <div className="mt-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid="evolution-materialize"
                                isDisabled={busy !== null}
                                onPress={() => void materializeEvolutionCandidate(evolution, candidate)}
                              >
                                {materializeBusy ? zh.evalsEvolutionMaterializing : zh.evalsEvolutionMaterialize}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canCancel && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="evolution-cancel"
                      isDisabled={busy !== null}
                      onPress={() => void cancelEvolution(evolution)}
                    >
                      {zh.evalsEvolutionCancel}
                    </Button>
                  )}
                  {canResume && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="evolution-resume"
                      isDisabled={busy !== null}
                      onPress={() => void resumeEvolution(evolution)}
                    >
                      {zh.evalsEvolutionResume}
                    </Button>
                  )}
                </div>
              </Card>
            );
          })}
        </section>

        <details className="rounded-2xl border border-border bg-surface px-4 py-3" data-testid="eval-runs-history">
          <summary className="cursor-pointer select-none text-sm font-semibold text-foreground">
            {`${zh.evalsRunsHistoryToggle}（${visibleRuns.length}）`}
          </summary>
          <div className="mt-2.5 flex flex-col gap-2.5">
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
                {run.mcpReplaySource && run.mcpReplaySource !== "none" && (
                  <span data-testid="eval-run-replay-source">
                    <Chip color="default" variant="soft" size="sm">{`${zh.evalsReplaySourcePrefix}${replaySourceLabel(run.mcpReplaySource)}`}</Chip>
                  </span>
                )}
                {run.mcpMock && (
                  <span data-testid="eval-run-mcp-mock">
                    <Chip color="accent" variant="soft" size="sm">{zh.evalsRunMcpMock}</Chip>
                  </span>
                )}
                {run.blockedByMcp && run.blockedByMcp.length > 0 && (
                  <span data-testid="eval-run-blocked-mcp">
                    <Chip color="warning" variant="soft" size="sm">{`${zh.evalsRunBlockedByMcpPrefix} ${run.blockedByMcp.length}`}</Chip>
                  </span>
                )}
                {run.editableScore !== undefined && run.blockedByMcp && run.blockedByMcp.length > 0 && (
                  <span data-testid="eval-run-editable-score">
                    <Chip color="accent" variant="soft" size="sm">{`${zh.evalsRunEditableScore} ${run.editableScore.toFixed(2)}`}</Chip>
                  </span>
                )}
                {run.replay && run.replay.calls > 0 && (
                  <span data-testid="eval-run-replay-quality" className="text-[11px] text-muted">
                    {`${zh.evalsRunReplayQuality}：${zh.evalsRunReplayExact} ${run.replay.exact} / ${zh.evalsRunReplayFallback} ${run.replay.fallback} / ${zh.evalsRunReplayMisses} ${run.replay.misses}`}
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
                      {res.rootCause && (
                        <span data-testid="eval-task-result-root-cause">
                          <Chip color={res.rootCause === "mcp" ? "warning" : "default"} variant="soft" size="sm">
                            {`${zh.evalsRootCausePrefix}${rootCauseLabel(res.rootCause)}`}
                          </Chip>
                        </span>
                      )}
                      {res.replay && res.replay.calls > 0 && (
                        <span data-testid="eval-task-replay-quality" className="text-[11px] text-muted">
                          {`${zh.evalsRunReplayQuality}：${zh.evalsRunReplayExact} ${res.replay.exact} / ${zh.evalsRunReplayFallback} ${res.replay.fallback} / ${zh.evalsRunReplayMisses} ${res.replay.misses}`}
                        </span>
                      )}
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
          </div>
        </details>
          </>
        )}

        {activeTab === "approve" && (
          <>
        <section className="flex flex-col gap-2.5" data-testid="eval-proposals-section">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.evalsProposalsTitle}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsProposalsHint}</p>
          </div>
          <CheckboxField testId="eval-proposal-mcp-mock" isSelected={mcpMockEval} onChange={setMcpMockEval}>
            <span className="text-xs text-foreground">{zh.evalsProposalMcpMock}</span>
          </CheckboxField>
          <details data-testid="eval-proposal-manual" className="rounded-2xl border border-border bg-surface p-4">
            <summary className="cursor-pointer select-none text-xs font-medium text-foreground">
              {zh.evalsProposalManualToggle}
            </summary>
            <form data-testid="eval-proposal-form" onSubmit={(e) => void createProposal(e)} className="mt-3">
            <Card className="gap-3 p-5">
              <div className="text-xs font-medium text-muted">{zh.evalsProposalNew}</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <SelectField
                  testId="eval-proposal-kind"
                  ariaLabel={zh.evalsProposalKindSkill}
                  value={form.kind}
                  onChange={(value) => setForm({ ...form, kind: value as EvalCandidateKind, target: "" })}
                  options={[
                    { value: "skill", label: zh.evalsProposalKindSkill },
                    { value: "prompt", label: zh.evalsProposalKindPrompt },
                  ]}
                />
                <SelectField
                  testId="eval-proposal-target"
                  ariaLabel={zh.evalsProposalTargetPrefix}
                  value={form.target}
                  onChange={(value) => setForm({ ...form, target: value })}
                  options={
                    form.kind === "skill"
                      ? [
                          { value: "", label: zh.evalsProposalTargetAuto },
                          { value: "scenario_skill", label: zh.evalsTargetScenarioSkill },
                          { value: "global_skill", label: zh.evalsTargetGlobalSkill },
                        ]
                      : [
                          { value: "", label: zh.evalsProposalTargetAuto },
                          { value: "scenario_prompt", label: zh.evalsTargetScenarioPrompt },
                          { value: "scenario_system_prompt", label: zh.evalsTargetScenarioSystemPrompt },
                          { value: "global_prompt", label: zh.evalsTargetGlobalPrompt },
                        ]
                  }
                />
                <Input
                  data-testid="eval-proposal-name"
                  type="text"
                  fullWidth
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder={form.target === "scenario_system_prompt" ? zh.evalsProposalNameOptional : zh.evalsProposalName}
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
          </details>

          {proposals && visibleProposals.length === 0 && (
            <div
              data-testid="evals-proposals-empty"
              className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              <span>{zh.evalsProposalsEmpty}</span>
              <Button type="button" size="sm" variant="outline" data-testid="eval-proposals-go-evolve" onPress={() => setActiveTab("evolve")}>
                {zh.evalsGoToEvolve}
              </Button>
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
                      <span data-testid="eval-proposal-target">
                        <Chip color="accent" variant="soft" size="sm">
                          {`${zh.evalsProposalTargetPrefix}${candidateTargetLabel(proposal.target, proposal.kind, proposal.scenarioId)}`}
                        </Chip>
                      </span>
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
                    {(proposal.origin?.analysisId || proposal.origin?.evolutionRunId) && (
                      <div data-testid="proposal-origin-analysis" className="mt-1 break-all text-[11px] text-muted">
                        {proposal.origin?.analysisId && `${zh.evalsProposalFromAnalysis}：${proposal.origin.analysisId}`}
                        {proposal.origin?.analysisId && proposal.origin?.evolutionRunId ? " · " : ""}
                        {proposal.origin?.evolutionRunId &&
                          `${zh.evalsProposalFromEvolution}：${proposal.origin.evolutionRunId}${proposal.origin.candidateId ? `#${proposal.origin.candidateId}` : ""}`}
                      </div>
                    )}
                    {proposal.scenarioId && (
                      <div data-testid="eval-proposal-scenario-target" className="mt-1 text-[11px] text-muted">
                        {(proposal.target ?? (proposal.kind === "skill" ? "scenario_skill" : "scenario_prompt")) === "scenario_system_prompt"
                          ? zh.evalsProposalScenarioSystemPromptTarget
                          : zh.evalsProposalScenarioTarget}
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

        <section className="flex flex-col gap-2.5" data-testid="eval-advice-section">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{zh.evalsAdviceTitle}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{zh.evalsAdviceHint}</p>
          </div>
          {advice && visibleAdvice.length === 0 && (
            <div
              data-testid="evals-advice-empty"
              className="rounded-2xl border border-dashed border-border bg-surface px-4 py-8 text-center text-sm text-muted"
            >
              {zh.evalsAdviceEmpty}
            </div>
          )}
          {visibleAdvice.map((item) => {
            const canApply = adviceCanApply(item);
            const locked = item.status === "applied";
            return (
              <Card key={item.id} data-testid="eval-advice-card" data-advice={item.id} data-status={item.status} className="gap-2 p-4">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span data-testid="eval-advice-scenario">
                        <Chip color="accent" variant="soft" size="sm">{`${zh.evalsScenarioBadgePrefix}${scenarioName(item.scenarioId)}`}</Chip>
                      </span>
                      <Chip color="default" variant="soft" size="sm">{adviceLayerLabel(item.layer)}</Chip>
                      {item.server && <Chip color="default" variant="soft" size="sm" className="font-mono">{item.server}</Chip>}
                      {item.tool && <Chip color="default" variant="soft" size="sm" className="font-mono">{item.tool}</Chip>}
                      <Chip color="default" variant="soft" size="sm" className="font-mono">{item.category}</Chip>
                      <span data-testid="advice-status">
                        <Chip color={adviceStatusColor(item.status)} variant="soft" size="sm">{adviceStatusLabel(item.status)}</Chip>
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-foreground">
                      <span className="text-muted">{`${zh.evalsAdviceFindingPrefix}：`}</span>
                      {item.finding}
                    </div>
                    <div className="mt-0.5 text-xs text-foreground">
                      <span className="text-muted">{`${zh.evalsAdviceSuggestionPrefix}：`}</span>
                      {item.suggestion}
                    </div>
                    {item.evidence.length > 0 && (
                      <ul className="mt-1 flex flex-col gap-0.5 text-[11px] text-muted">
                        {item.evidence.map((ev, i) => (
                          <li key={i} className="break-words">
                            {`${zh.evalsAdviceEvidencePrefix}：${ev.excerpt}${ev.entryId ? `（${ev.entryId}）` : ""}`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {!canApply && !locked && item.status !== "dismissed" && (
                      <div className="mt-1 text-[11px] text-muted">{zh.evalsAdviceAdviceOnly}</div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="advice-accept"
                      isDisabled={busy !== null || locked || item.status === "accepted"}
                      onPress={() => void updateAdviceStatus(item, "accepted")}
                    >
                      {zh.evalsAdviceAccept}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid="advice-dismiss"
                      isDisabled={busy !== null || locked || item.status === "dismissed"}
                      onPress={() => void updateAdviceStatus(item, "dismissed")}
                    >
                      {zh.evalsAdviceDismiss}
                    </Button>
                    {canApply && (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        data-testid="advice-apply"
                        isDisabled={busy !== null}
                        onPress={() => void applyAdvice(item)}
                      >
                        {zh.evalsAdviceApply}
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </section>
          </>
        )}
      </SettingsLayout>
    );
}
