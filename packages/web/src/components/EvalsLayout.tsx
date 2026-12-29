import { type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@heroui/react";
import { PanelLeft } from "lucide-react";
import { zh } from "../i18n/zh";

export interface EvalsNavItem {
  to: string;
  label: string;
  step?: string;
  desc?: string;
  testId: string;
  exact?: boolean;
}

export interface EvalsNavGroup {
  label: string;
  items: EvalsNavItem[];
}

export const DEFAULT_EVAL_NAV_GROUPS: EvalsNavGroup[] = [
  {
    label: zh.evalsNavGroupRecords,
    items: [
      { to: "/evals", label: zh.evalsNavCycles, testId: "evals-nav-cycles", exact: true },
      { to: "/evals/runs", label: zh.evalsNavRuns, testId: "evals-nav-runs" },
      { to: "/evals/diagnoses", label: zh.evalsNavDiagnoses, testId: "evals-nav-diagnoses" },
    ],
  },
];

export function cycleNavGroups(cycleId: string, stageHints?: Partial<Record<string, string>>): EvalsNavGroup[] {
  const base = `/evals/cycles/${encodeURIComponent(cycleId)}`;
  const desc = (stage: "analyze" | "tasks" | "evolve" | "approve", fallback: string) => stageHints?.[stage] ?? fallback;
  return [
    {
      label: zh.evalsNavGroupFlow,
      items: [
        { to: `${base}/analyze`, step: "1", label: zh.evalsStepAnalyze, desc: desc("analyze", zh.evalsStepAnalyzeDesc), testId: "evals-nav-analyze", exact: true },
        { to: `${base}/tasks`, step: "2", label: zh.evalsStepTasks, desc: desc("tasks", zh.evalsStepTasksDesc), testId: "evals-nav-tasks", exact: true },
        { to: `${base}/evolve`, step: "3", label: zh.evalsStepEvolve, desc: desc("evolve", zh.evalsStepEvolveDesc), testId: "evals-nav-evolve", exact: true },
        { to: `${base}/approve`, step: "4", label: zh.evalsStepApprove, desc: desc("approve", zh.evalsStepApproveDesc), testId: "evals-nav-approve", exact: true },
      ],
    },
    {
      label: zh.evalsNavGroupRecords,
      items: [
        { to: "/evals", label: zh.evalsNavCycles, testId: "evals-nav-cycles", exact: true },
        { to: "/evals/runs", label: zh.evalsNavRuns, testId: "evals-nav-runs" },
        { to: "/evals/diagnoses", label: zh.evalsNavDiagnoses, testId: "evals-nav-diagnoses" },
      ],
    },
  ];
}

export interface CycleStepperItem {
  stage: "analyze" | "tasks" | "evolve" | "approve";
  step: string;
  label: string;
  desc: string;
  to: string;
  testId: string;
}

/** Horizontal in-cycle stepper items with per-stage result hints (same testids as the old sidebar nav). */
export function cycleStepperItems(cycleId: string, stageHints?: Partial<Record<string, string>>): CycleStepperItem[] {
  const base = `/evals/cycles/${encodeURIComponent(cycleId)}`;
  const desc = (stage: CycleStepperItem["stage"], fallback: string) => stageHints?.[stage] ?? fallback;
  return [
    { stage: "analyze", step: "1", label: zh.evalsStepAnalyze, desc: desc("analyze", zh.evalsStepAnalyzeDesc), to: `${base}/analyze`, testId: "evals-nav-analyze" },
    { stage: "tasks", step: "2", label: zh.evalsStepTasks, desc: desc("tasks", zh.evalsStepTasksDesc), to: `${base}/tasks`, testId: "evals-nav-tasks" },
    { stage: "evolve", step: "3", label: zh.evalsStepEvolve, desc: desc("evolve", zh.evalsStepEvolveDesc), to: `${base}/evolve`, testId: "evals-nav-evolve" },
    { stage: "approve", step: "4", label: zh.evalsStepApprove, desc: desc("approve", zh.evalsStepApproveDesc), to: `${base}/approve`, testId: "evals-nav-approve" },
  ];
}

/**
 * Top-level frame for the eval & self-evolution section (peer of the settings center):
 * breadcrumb header plus a second-level menu split by workflow stage and record management.
 */
export function EvalsLayout({
  testId,
  onToggleSidebar,
  actions,
  children,
  navGroups = DEFAULT_EVAL_NAV_GROUPS,
  breadcrumb,
  stepper,
}: {
  testId: string;
  onToggleSidebar: () => void;
  actions?: ReactNode;
  children: ReactNode;
  navGroups?: EvalsNavGroup[];
  breadcrumb?: string | string[];
  /** When provided (cycle workspace), the left sidebar is replaced by this horizontal stepper bar. */
  stepper?: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const allItems = navGroups.flatMap((group) => group.items);
  const isActive = (item: EvalsNavItem) =>
    item.exact ? location.pathname === item.to : location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);
  const crumbs = breadcrumb === undefined ? [zh.evalsTitle] : [zh.evalsTitle, ...(Array.isArray(breadcrumb) ? breadcrumb : [breadcrumb])];

  return (
    <div data-testid={testId} className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="flex items-center gap-3 border-b border-separator bg-surface px-4 py-2.5">
        <Button
          type="button"
          isIconOnly
          size="sm"
          variant="ghost"
          data-testid="sidebar-toggle"
          onPress={onToggleSidebar}
          aria-label={zh.openSidebar}
        >
          <PanelLeft size={16} />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm" data-testid="evals-breadcrumb">
          {crumbs.map((crumb, index) => (
            <span key={`${index}-${crumb}`} className="flex min-w-0 items-center gap-2">
              {index > 0 && <span className="text-muted">/</span>}
              {index === 0 && location.pathname !== "/evals" ? (
                <Link
                  to="/evals"
                  data-testid="evals-breadcrumb-root"
                  className="truncate text-muted transition-colors hover:text-foreground hover:underline"
                >
                  {crumb}
                </Link>
              ) : (
                <span className={index === crumbs.length - 1 ? "truncate font-medium text-foreground" : "truncate text-muted"}>
                  {crumb}
                </span>
              )}
            </span>
          ))}
        </div>
        {actions !== undefined && <div className="flex items-center gap-2">{actions}</div>}
        <Button type="button" size="sm" variant="ghost" data-testid="evals-back" onPress={() => navigate("/")}>
          {zh.settingsBackToChat}
        </Button>
      </header>

      {stepper !== undefined && (
        <div data-testid="evals-stepper" className="shrink-0 border-b border-separator bg-surface px-6 py-2.5">
          <div className="mx-auto max-w-4xl">{stepper}</div>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {stepper === undefined && (
        <aside
          data-testid="evals-nav"
          className="scrollbar-thin w-56 shrink-0 overflow-y-auto border-r border-separator bg-surface px-3 py-4"
        >
          <div className="flex flex-col gap-4">
            {navGroups.map((group) => (
              <div key={group.label}>
                <div className="px-2.5 pb-1.5 text-[11px] font-medium tracking-wide text-muted">{group.label}</div>
                <div className="flex flex-col gap-0.5">
                  {group.items.map((item) => {
                    const active = isActive(item);
                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        data-testid={item.testId}
                        aria-current={active ? "page" : undefined}
                        className={`flex items-start gap-2 rounded-xl px-2.5 py-2 text-sm transition-colors ${
                          active
                            ? "bg-accent-soft font-medium text-accent-soft-foreground"
                            : "text-muted hover:bg-surface-secondary hover:text-foreground"
                        }`}
                      >
                        {item.step ? (
                          <span
                            className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                              active ? "bg-accent text-accent-foreground" : "bg-surface-secondary text-muted"
                            }`}
                          >
                            {item.step}
                          </span>
                        ) : (
                          <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${active ? "bg-accent" : "bg-muted"}`} />
                        )}
                        <span className="min-w-0">
                          <span className="block truncate">{item.label}</span>
                          {item.desc && <span className="mt-0.5 block text-[11px] font-normal leading-snug text-muted">{item.desc}</span>}
                        </span>
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>
        )}

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto bg-background px-6 py-6">
          <div className="mx-auto flex max-w-4xl flex-col gap-5">{children}</div>
        </div>
      </div>
    </div>
  );
}
