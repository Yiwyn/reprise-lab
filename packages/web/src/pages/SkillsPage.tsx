import { useCallback, useEffect, useState } from "react";
import type { SkillDetail, SkillInfo } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsNav } from "../components/SettingsNav";
import { zh } from "../i18n/zh";

function sourceLabel(source: SkillInfo["source"]): string {
  return source === "project" ? zh.skillSourceProject : source === "global" ? zh.skillSourceGlobal : zh.skillSourceOther;
}

export function SkillsPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openName, setOpenName] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, SkillDetail>>({});
  const [detailLoading, setDetailLoading] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.getSkills();
      setSkills(list);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleEnabled = async (skill: SkillInfo) => {
    if (busy) return;
    setBusy(skill.name);
    setError(null);
    try {
      const updated = await api.updateSkillEnabled(skill.name, !skill.enabled);
      setSkills((prev) => (prev ? prev.map((s) => (s.name === skill.name ? updated : s)) : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const toggleOpen = async (skill: SkillInfo) => {
    if (openName === skill.name) {
      setOpenName(null);
      return;
    }
    setOpenName(skill.name);
    if (details[skill.name]) return;
    setDetailLoading(skill.name);
    try {
      const detail = await api.getSkill(skill.name);
      setDetails((prev) => ({ ...prev, [skill.name]: detail }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(null);
    }
  };

  return (
    <div data-testid="skills-page" className="flex h-full min-h-0 flex-col">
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
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{zh.skillsTitle}</div>
        <button
          type="button"
          data-testid="skills-refresh"
          onClick={() => void load()}
          className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
        >
          {zh.mcpRefresh}
        </button>
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="mx-auto flex max-w-2xl flex-col gap-4">
          <SettingsNav />
          <p className="text-xs text-[var(--muted)]">{zh.skillsHint}</p>
          {error && (
            <div className="rounded-lg border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)]">
              {error}
            </div>
          )}
          {!skills && !error && <div className="py-8 text-center text-sm text-[var(--muted)]">{zh.skillsLoading}</div>}
          {skills && skills.length === 0 && (
            <div className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm text-[var(--muted)]">
              {zh.skillsEmpty}
            </div>
          )}
          {skills?.map((skill) => {
            const open = openName === skill.name;
            const detail = details[skill.name];
            return (
              <section
                key={skill.name}
                data-testid="skill-card"
                data-skill={skill.name}
                data-enabled={skill.enabled ? "true" : "false"}
                className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4"
              >
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-medium">{skill.name}</span>
                      <span className="rounded-full bg-[var(--panel-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                        {sourceLabel(skill.source)}
                      </span>
                      <span
                        data-testid="skill-status"
                        className={`rounded-full px-2 py-0.5 text-[11px] ${
                          skill.enabled
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "bg-[var(--warning-soft)] text-[var(--warning)]"
                        }`}
                      >
                        {skill.enabled ? zh.skillEnabled : zh.skillDisabled}
                      </span>
                    </div>
                    <div className="mt-1 break-words text-sm text-[var(--text)]">
                      {skill.description || "（无描述）"}
                    </div>
                    <div className="mt-1 break-all font-mono text-[11px] text-[var(--muted)]">{skill.filePath}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      data-testid="skill-view"
                      onClick={() => void toggleOpen(skill)}
                      className="rounded-lg border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--panel-2)]"
                    >
                      {open ? zh.skillHide : zh.skillView}
                    </button>
                    <button
                      type="button"
                      data-testid="skill-toggle"
                      disabled={busy === skill.name}
                      onClick={() => void toggleEnabled(skill)}
                      className={`rounded-lg px-2 py-1 text-xs disabled:opacity-40 ${
                        skill.enabled
                          ? "border border-[var(--border)] text-[var(--text)] hover:bg-[var(--panel-2)]"
                          : "bg-[var(--accent)] text-white"
                      }`}
                    >
                      {skill.enabled ? zh.skillDisable : zh.skillEnable}
                    </button>
                  </div>
                </div>
                {open && (
                  <div className="mt-3">
                    {detailLoading === skill.name && !detail ? (
                      <div className="text-xs text-[var(--muted)]">{zh.skillLoadingContent}</div>
                    ) : detail ? (
                      <pre
                        data-testid="skill-content"
                        className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3 font-mono text-xs"
                      >
                        {detail.content}
                      </pre>
                    ) : null}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
