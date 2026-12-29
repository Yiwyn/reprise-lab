import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@heroui/react";
import { Brain, FlaskConical, MessageSquarePlus, Pencil, Settings, X } from "lucide-react";
import markUrl from "../assets/logo-mark.svg";
import type { Scenario, SessionSummary } from "@reprise-lab/protocol";
import { api } from "../api";
import { SelectField } from "./ui";
import { zh } from "../i18n/zh";
import { getSelectedScenarioId, setSelectedScenarioId } from "../scenarioPref";
import { SESSION_LIST_CHANGED_EVENT } from "../sessionEvents";
import { useSessionStore } from "../state/sessionStore";
import { deriveSessionTitle } from "../state/reducer";
import { filterSessionsByScenario } from "../state/sessionFilter";

export function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function Sidebar({ isAdmin = true }: { isAdmin?: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const connection = useSessionStore((s) => s.connection);
  const currentTitle = useSessionStore((s) => deriveSessionTitle(s));
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsVersion, setSessionsVersion] = useState(0);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [scenariosLoaded, setScenariosLoaded] = useState(false);
  const [selectedScenario, setSelectedScenario] = useState(getSelectedScenarioId);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeId = location.pathname.startsWith("/sessions/")
    ? decodeURIComponent(location.pathname.slice("/sessions/".length))
    : null;

  useEffect(() => {
    const onListChanged = () => setSessionsVersion((v) => v + 1);
    window.addEventListener(SESSION_LIST_CHANGED_EVENT, onListChanged);
    return () => window.removeEventListener(SESSION_LIST_CHANGED_EVENT, onListChanged);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .listSessions()
      .then((list) => {
        if (cancelled) return;
        // Draft sessions live on /new and are only created on the first message. Hide empty
        // sessions unless they are the one currently open, so abandoned new chats never pile up.
        setSessions(list.filter((s) => s.entryCount > 0 || s.id === activeId));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [location.pathname, currentTitle, activeId, sessionsVersion]);

  useEffect(() => {
    let cancelled = false;
    api
      .listScenarios()
      .then((list) => {
        if (cancelled) return;
        setScenarios(list);
        setScenariosLoaded(true);
        setSelectedScenario((prev) => {
          if (prev && !list.some((s) => s.id === prev)) {
            setSelectedScenarioId("");
            return "";
          }
          return prev;
        });
      })
      .catch(() => {
        if (!cancelled) setScenariosLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  const scenarioLabel = (id: string | null | undefined): string => {
    if (!id) return "";
    return scenarios.find((s) => s.id === id)?.name ?? id;
  };

  const newSession = () => {
    // Navigate to the draft page; the session is only persisted once the first message is sent.
    navigate("/new");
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
      ? "bg-success"
      : connection === "reconnecting"
        ? "bg-warning"
        : "bg-muted";
  const visibleSessions = selectedScenario ? filterSessionsByScenario(sessions, selectedScenario) : [];

  return (
    <aside data-testid="sidebar" className="flex h-full w-64 shrink-0 flex-col border-r border-separator bg-surface">
      <div className="flex items-center px-4 pb-3 pt-4">
        <Link to="/" className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
          <img src={markUrl} alt="" className="h-7 w-7 shrink-0" draggable={false} />
          <span>{zh.appName}</span>
        </Link>
      </div>
      <div className="px-3 pb-3">
        <Button
          type="button"
          fullWidth
          variant="primary"
          size="sm"
          data-testid="new-session-button"
          onPress={newSession}
          className="h-9 gap-1.5"
        >
          <MessageSquarePlus size={15} />
          {zh.newSession}
        </Button>
        <SelectField
          testId="scenario-select"
          ariaLabel={zh.scenarioSelectLabel}
          placeholder={zh.scenarioSelectPlaceholder}
          isDisabled={scenarios.length === 0}
          value={selectedScenario}
          onChange={(value) => {
            setSelectedScenario(value);
            setSelectedScenarioId(value);
          }}
          options={scenarios.map((s) => ({ value: s.id, label: s.name }))}
          className="mt-2 [&_[data-slot=select-trigger]]:h-8 [&_[data-slot=select-trigger]]:px-2.5 [&_[data-slot=select-trigger]]:text-xs"
        />
        {scenariosLoaded && scenarios.length === 0 && (
          <div data-testid="scenario-empty-hint" className="mt-1.5 px-1 text-[11px] leading-relaxed text-muted">
            {zh.scenarioManageHint}
          </div>
        )}
        {error && <div className="mt-2 break-words rounded-lg bg-danger-soft px-2 py-1 text-xs text-danger-soft-foreground">{error}</div>}
      </div>
      <nav className="scrollbar-thin flex-1 overflow-y-auto px-2 pb-2">
        {visibleSessions.length === 0 && (
          <div className="px-2.5 py-4 text-xs text-muted">{selectedScenario ? zh.noSessionsInScenario : zh.scenarioChooseHint}</div>
        )}
        {visibleSessions.map((s) => {
          const active = s.id === activeId;
          return (
            <div
              key={s.id}
              data-testid="session-row"
              data-session-id={s.id}
              className={`group mb-0.5 flex items-center rounded-xl transition-colors ${
                active ? "bg-accent-soft" : "hover:bg-surface-secondary"
              }`}
            >
              <NavLink
                to={`/sessions/${s.id}`}
                data-testid="session-item"
                className="min-w-0 flex-1 px-2.5 py-2 text-sm text-foreground"
              >
                <div className={`truncate ${active ? "font-medium" : ""}`}>{s.title ?? zh.untitledSession}</div>
                <div className="text-[11px] text-muted">
                  {formatRelativeTime(s.updatedAt)}
                  {s.scenarioId ? ` · ${scenarioLabel(s.scenarioId)}` : ""}
                </div>
              </NavLink>
              <div className="flex shrink-0 items-center gap-0.5 pr-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                <Button
                  type="button"
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  data-testid="session-rename"
                  aria-label={zh.rename}
                  isDisabled={busyId === s.id}
                  onPress={() => void rename(s)}
                  className="h-6 w-6 min-w-0 text-muted"
                >
                  <Pencil size={12} />
                </Button>
                <Button
                  type="button"
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  data-testid="session-archive"
                  aria-label={zh.archive}
                  isDisabled={busyId === s.id}
                  onPress={() => void archive(s)}
                  className="h-6 w-6 min-w-0 text-muted hover:text-danger"
                >
                  <X size={13} />
                </Button>
              </div>
            </div>
          );
        })}
      </nav>
      <div className="border-t border-separator px-2 py-2">
        {isAdmin && (
          <>
            <SidebarLink to="/evals" testId="evals-link" icon={<FlaskConical size={15} />} label={zh.evalsTitle} />
            <SidebarLink to="/memory" testId="memory-link" icon={<Brain size={15} />} label={zh.memory} />
            <SidebarLink to="/settings" testId="settings-link" icon={<Settings size={15} />} label={zh.settings} />
          </>
        )}
        <div className="flex items-center gap-2 px-2.5 py-1.5 text-xs text-muted">
          <span className={`inline-block h-2 w-2 rounded-full ${connDot}`} />
          <span>{connLabel}</span>
        </div>
      </div>
    </aside>
  );
}

function SidebarLink({ to, testId, icon, label }: { to: string; testId: string; icon: ReactNode; label: string }) {
  return (
    <NavLink
      to={to}
      data-testid={testId}
      className={({ isActive }) =>
        `mb-0.5 flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-sm transition-colors ${
          isActive ? "bg-accent-soft font-medium text-accent-soft-foreground" : "text-muted hover:bg-surface-secondary hover:text-foreground"
        }`
      }
    >
      {icon}
      <span>{label}</span>
    </NavLink>
  );
}
