import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useSearchParams } from "react-router-dom";
import type { Scenario } from "@reprise-lab/protocol";
import { api } from "../api";
import { ExperienceWorkbench } from "../components/m8/ExperienceWorkbench";
import { MemoryRecordsView } from "../components/m8/MemoryRecordsView";
import { SettingsLayout } from "../components/SettingsLayout";
import { zh } from "../i18n/zh";

type MemoryView = "records" | "experiences" | "review";
const VIEWS: MemoryView[] = ["records", "experiences", "review"];

function parseView(raw: string | null): MemoryView {
  return raw === "experiences" || raw === "review" ? raw : "records";
}

export function MemoryPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = parseView(searchParams.get("view"));
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const tabRefs = useRef<Record<MemoryView, HTMLButtonElement | null>>({
    records: null,
    experiences: null,
    review: null,
  });

  useEffect(() => {
    let cancelled = false;
    api
      .listScenarios()
      .then((list) => {
        if (!cancelled) setScenarios(list);
      })
      .catch(() => {
        if (!cancelled) setScenarios([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectView = (next: MemoryView) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        if (next === "records") params.delete("view");
        else params.set("view", next);
        // Clear view-specific state so one view's selection/filters never leak into another.
        params.delete("id");
        params.delete("state");
        params.delete("expState");
        params.delete("methodKey");
        return params;
      },
      { replace: true },
    );
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: MemoryView) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const index = VIEWS.indexOf(current);
    let nextIndex = index;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % VIEWS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + VIEWS.length) % VIEWS.length;
    else if (event.key === "Home") nextIndex = 0;
    else nextIndex = VIEWS.length - 1;
    const next = VIEWS[nextIndex]!;
    selectView(next);
    tabRefs.current[next]?.focus();
  };

  const tabs: Array<{ key: MemoryView; label: string }> = [
    { key: "records", label: zh.m8TabRecords },
    { key: "experiences", label: zh.m8TabExperiences },
    { key: "review", label: zh.m8TabReview },
  ];

  return (
    <SettingsLayout
      testId="memory-page"
      title={zh.m8MemoryTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-5xl"
    >
      <div className="flex flex-col gap-1">
        <h1 className="text-base font-semibold text-foreground">{zh.m8MemoryTitle}</h1>
        <p className="text-xs leading-relaxed text-muted">{zh.m8MemoryHint}</p>
      </div>

      <div
        role="tablist"
        aria-label={zh.m8MemoryTitle}
        data-testid="memory-view-tabs"
        className="flex flex-wrap gap-1.5 rounded-2xl border border-separator bg-surface p-1.5"
      >
        {tabs.map((tab) => {
          const selected = view === tab.key;
          return (
            <button
              key={tab.key}
              ref={(el) => {
                tabRefs.current[tab.key] = el;
              }}
              type="button"
              role="tab"
              id={`memory-tab-${tab.key}`}
              aria-selected={selected}
              aria-controls={`memory-panel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              data-testid={`memory-view-${tab.key}`}
              onClick={() => selectView(tab.key)}
              onKeyDown={(e) => onTabKeyDown(e, tab.key)}
              className={`rounded-xl px-3 py-1.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                selected
                  ? "bg-accent-soft font-medium text-accent-soft-foreground"
                  : "text-muted hover:bg-surface-secondary hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`memory-panel-${view}`}
        aria-labelledby={`memory-tab-${view}`}
        className="flex flex-col gap-4"
      >
        {view === "records" ? (
          <MemoryRecordsView scenarios={scenarios} />
        ) : (
          <ExperienceWorkbench mode={view} scenarios={scenarios} />
        )}
      </div>
    </SettingsLayout>
  );
}
