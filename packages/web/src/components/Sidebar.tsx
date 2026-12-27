import { useEffect, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import type { Scenario, SessionSummary } from "@reprise-lab/protocol";
import { api } from "../api";
import { zh } from "../i18n/zh";
import { getSelectedScenarioId, setSelectedScenarioId } from "../scenarioPref";
import { useSessionStore } from "../state/sessionStore";
import { deriveSessionTitle } from "../state/reducer";

export function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function Sidebar() {
  const location = useLocation();
  const navigate = useNavigate();
  const connection = useSessionStore((s) => s.connection);
  const currentTitle = useSessionStore((s) => deriveSessionTitle(s));
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [selectedScenario, setSelectedScenario] = useState(getSelectedScenarioId);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeId = location.pathname.startsWith("/sessions/")
    ? decodeURIComponent(location.pathname.slice("/sessions/".length))
    : null;

  useEffect(() => {
    let cancelled = false;
    api
      .listSessions()
      .then((list) => {
        if (cancelled) return;
        // Keep an optimistically added, not-yet-persisted empty session visible until its first message.
        setSessions((prev) => {
          const keep = prev.filter((p) => p.id === activeId && p.entryCount === 0 && !list.some((s) => s.id === p.id));
          return [...keep, ...list];
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [location.pathname, currentTitle, activeId]);

  useEffect(() => {
    let cancelled = false;
    api
      .listScenarios()
      .then((list) => {
        if (cancelled) return;
        setScenarios(list);
        setSelectedScenario((prev) => {
          if (prev && !list.some((s) => s.id === prev)) {
            setSelectedScenarioId("");
            return "";
          }
          return prev;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  const scenarioLabel = (id: string | null | undefined): string => {
    if (!id) return "";
    return scenarios.find((s) => s.id === id)?.name ?? id;
  };

  const newSession = async () => {
    if (creating) return;
    setCreating(true);
    setError(null);
    try {
      const scenarioId = selectedScenario || undefined;
      const info = await api.createSession(scenarioId ? { scenarioId } : {});
      navigate(`/sessions/${info.id}`);
      setSessions((prev) => [{ ...info, entryCount: 0 }, ...prev.filter((s) => s.id !== info.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const rename = async (s: SessionSummary) => {
    if (busyId) return;
    const next = window.prompt(zh.renamePrompt, s.title ?? "");
    if (next === null) return;
    const title = next.trim();
    if (!title) return;
    setBusyId(s.id);
    setError(null);
    try {
      const info = await api.renameSession(s.id, title);
      setSessions((prev) => prev.map((p) => (p.id === s.id ? { ...p, title: info.title } : p)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const archive = async (s: SessionSummary) => {
    if (busyId) return;
    if (!window.confirm(zh.archiveConfirm)) return;
    setBusyId(s.id);
    setError(null);
    try {
      await api.archiveSession(s.id);
      setSessions((prev) => prev.filter((p) => p.id !== s.id));
      if (s.id === activeId) navigate("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const connLabel =
    connection === "connected" ? zh.connectionConnected : connection === "reconnecting" ? zh.connectionReconnecting : zh.connectionOffline;
  const connDot =
    connection === "connected"
      ? "bg-[var(--success)]"
      : connection === "reconnecting"
        ? "bg-[var(--warning)]"
        : "bg-[var(--muted)]";

  return (
    <aside data-testid="sidebar" className="flex h-full w-64 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--panel)]">
      <div className="flex items-center justify-between px-3 py-3">
        <Link to="/" className="text-sm font-semibold tracking-tight">
          {zh.appName}
        </Link>
      </div>
      <div className="px-3 pb-2">
        <button
          type="button"
          data-testid="new-session-button"
          onClick={() => void newSession()}
          disabled={creating}
          className="w-full rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
        >
          {creating ? "…" : `＋ ${zh.newSession}`}
        </button>
        <select
          data-testid="scenario-select"
          aria-label={zh.scenarioSelectLabel}
          value={selectedScenario}
          onChange={(e) => {
            const value = e.target.value;
            setSelectedScenario(value);
            setSelectedScenarioId(value);
          }}
          className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs text-[var(--text)]"
        >
          <option value="">{zh.scenarioNone}</option>
          {scenarios.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {error && <div className="mt-1 break-words text-xs text-[var(--danger)]">{error}</div>}
      </div>
      <nav className="scrollbar-thin flex-1 overflow-y-auto px-2 pb-2">
        {sessions.length === 0 && <div className="px-2 py-4 text-xs text-[var(--muted)]">{zh.noSessions}</div>}
        {sessions.map((s) => {
          const active = s.id === activeId;
          return (
            <div
              key={s.id}
              data-testid="session-row"
              data-session-id={s.id}
              className={`group mb-0.5 flex items-center rounded-lg ${
                active ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--panel-2)]"
              }`}
            >
              <NavLink
                to={`/sessions/${s.id}`}
                data-testid="session-item"
                className="min-w-0 flex-1 px-2 py-1.5 text-sm text-[var(--text)]"
              >
                <div className="truncate">{s.title ?? zh.untitledSession}</div>
                <div className="text-[11px] text-[var(--muted)]">
                  {formatRelativeTime(s.updatedAt)}
                  {s.scenarioId ? ` · ${scenarioLabel(s.scenarioId)}` : ""}
                </div>
              </NavLink>
              <div className="flex shrink-0 items-center pr-1 opacity-70 group-hover:opacity-100">
                <button
                  type="button"
                  data-testid="session-rename"
                  title={zh.rename}
                  aria-label={zh.rename}
                  disabled={busyId === s.id}
                  onClick={() => void rename(s)}
                  className="rounded px-1.5 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel)] hover:text-[var(--text)] disabled:opacity-40"
                >
                  ✎
                </button>
                <button
                  type="button"
                  data-testid="session-archive"
                  title={zh.archive}
                  aria-label={zh.archive}
                  disabled={busyId === s.id}
                  onClick={() => void archive(s)}
                  className="rounded px-1.5 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel)] hover:text-[var(--danger)] disabled:opacity-40"
                >
                  ✕
                </button>
              </div>
            </div>
          );
        })}
      </nav>
      <div className="border-t border-[var(--border)] px-2 py-2">
        <NavLink
          to="/evals"
          data-testid="evals-link"
          className={({ isActive }) =>
            `mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${
              isActive ? "bg-[var(--accent-soft)] text-[var(--text)]" : "text-[var(--text)] hover:bg-[var(--panel-2)]"
            }`
          }
        >
          <span aria-hidden="true">▣</span>
          <span>{zh.evals}</span>
        </NavLink>
        <NavLink
          to="/memory"
          data-testid="memory-link"
          className={({ isActive }) =>
            `mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${
              isActive ? "bg-[var(--accent-soft)] text-[var(--text)]" : "text-[var(--text)] hover:bg-[var(--panel-2)]"
            }`
          }
        >
          <span aria-hidden="true">◇</span>
          <span>{zh.memory}</span>
        </NavLink>
        <NavLink
          to="/settings"
          data-testid="settings-link"
          className={({ isActive }) =>
            `mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${
              isActive ? "bg-[var(--accent-soft)] text-[var(--text)]" : "text-[var(--text)] hover:bg-[var(--panel-2)]"
            }`
          }
        >
          <span aria-hidden="true">⚙</span>
          <span>{zh.settings}</span>
        </NavLink>
        <div className="flex items-center gap-2 px-2 py-1 text-xs text-[var(--muted)]">
          <span className={`inline-block h-2 w-2 rounded-full ${connDot}`} />
          <span>{connLabel}</span>
        </div>
      </div>
    </aside>
  );
}
