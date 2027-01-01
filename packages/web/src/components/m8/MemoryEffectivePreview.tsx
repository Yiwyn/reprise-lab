import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card } from "@heroui/react";
import type { MemoryEffectiveView, Scenario } from "@reprise-lab/protocol";
import { api } from "../../api";
import { zh } from "../../i18n/zh";
import { LoadingState, SelectField } from "../ui";
import { M8ErrorAlert, StatusChip } from "./M8Ui";
import { formatTimestamp, memoryBlockReasonLabel, memoryKindLabel } from "./helpers";

const WORKSPACE_ONLY = "";

/**
 * "在这个场景实际可见" — previews the effective ordinary memory for a scope via
 * `GET /api/memory/effective`, separating global inheritance from scenario overrides
 * and listing blocked global keys.
 */
export function MemoryEffectivePreview({
  scenarios,
  initialScenarioId,
}: {
  scenarios: Scenario[];
  initialScenarioId: string | null;
}) {
  const [scenarioChoice, setScenarioChoice] = useState<string>(initialScenarioId ?? WORKSPACE_ONLY);
  const [view, setView] = useState<MemoryEffectiveView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const tokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (choice: string) => {
    const token = ++tokenRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await api.getEffectiveMemory(choice === WORKSPACE_ONLY ? null : choice, {
        signal: controller.signal,
      });
      if (tokenRef.current !== token) return;
      setView(next);
    } catch (err) {
      if (tokenRef.current !== token) return;
      if ((err as { code?: string } | null)?.code === "ABORTED") return;
      setError(err);
      setView(null);
    } finally {
      if (tokenRef.current === token) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(scenarioChoice);
    return () => {
      tokenRef.current += 1;
      abortRef.current?.abort();
    };
  }, [load, scenarioChoice]);

  const options = [
    { value: WORKSPACE_ONLY, label: zh.m8EffectiveWorkspaceOnly },
    ...scenarios.map((s) => ({ value: s.id, label: `${s.name}（${s.id}）` })),
  ];

  return (
    <Card data-testid="memory-effective-panel" className="gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">{zh.m8EffectiveTitle}</h3>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">{zh.m8EffectiveHint}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SelectField
            testId="memory-effective-scenario"
            ariaLabel={zh.m8EffectiveScenarioLabel}
            value={scenarioChoice}
            onChange={setScenarioChoice}
            options={options}
            className="w-56"
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="memory-effective-refresh"
            onPress={() => void load(scenarioChoice)}
          >
            {zh.m8EffectiveRefresh}
          </Button>
        </div>
      </div>
      {loading && !view && <LoadingState label={zh.m8EffectiveLoading} className="py-6" />}
      {error !== null && <M8ErrorAlert err={error} testId="memory-effective-error" />}
      {view && (
        <div className="flex flex-col gap-2" data-testid="memory-effective-view">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <StatusChip
              label={view.scope === "workspace" ? zh.m8EffectiveScopeWorkspace : `${zh.m8MemScopeScenario}：${view.scenarioId ?? ""}`}
              tone={view.scope === "workspace" ? "default" : "accent"}
            />
            {view.scenarioGeneration && (
              <span className="font-mono" data-testid="memory-effective-generation">
                {`${zh.m8EffectiveGeneration} ${view.scenarioGeneration}`}
              </span>
            )}
            {loading && <span>{zh.m8Loading}</span>}
          </div>
          {view.items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-separator px-3 py-4 text-center text-xs text-muted">
              {zh.m8EffectiveEmpty}
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {view.items.map((item) => (
                <li
                  key={item.memoryId}
                  data-testid="memory-effective-item"
                  data-origin={item.origin}
                  className="rounded-xl border border-separator bg-surface-secondary/40 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="break-words font-medium text-foreground">{item.title}</span>
                    <StatusChip
                      testId="memory-effective-origin"
                      label={item.origin === "workspace" ? zh.m8EffectiveOriginWorkspace : zh.m8EffectiveOriginScenario}
                      tone={item.origin === "workspace" ? "default" : "accent"}
                    />
                    <StatusChip label={memoryKindLabel(item.kind)} tone="default" />
                    {item.factKey && (
                      <span className="font-mono text-[10px] text-muted" data-testid="memory-effective-factkey">
                        {item.factKey}
                      </span>
                    )}
                    <span className="ml-auto text-[10px] text-muted">
                      {`${zh.m8MemoryItemRevision} r${item.revision} · ${formatTimestamp(item.updatedAt)}`}
                    </span>
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words text-foreground">{item.content}</div>
                </li>
              ))}
            </ul>
          )}
          {view.blockedKeys.length > 0 && (
            <div data-testid="memory-effective-blocked" className="rounded-xl border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
              <div className="font-medium text-foreground">{zh.m8EffectiveBlockedTitle}</div>
              <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 text-warning-soft-foreground">
                {view.blockedKeys.map((blocked) => (
                  <li key={`${blocked.factKey}-${blocked.recordId}`} className="break-words">
                    {zh.m8EffectiveBlockedItem
                      .replace("{factKey}", blocked.factKey)
                      .replace("{reason}", memoryBlockReasonLabel(blocked.reason))
                      .replace("{recordId}", blocked.recordId)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
