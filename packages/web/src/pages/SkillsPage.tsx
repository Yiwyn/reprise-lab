import { useCallback, useEffect, useState } from "react";
import { Button, Card, Chip } from "@heroui/react";
import { Eye, EyeOff, RefreshCw } from "lucide-react";
import type { SkillDetail, SkillInfo } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, LoadingState } from "../components/ui";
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
    <SettingsLayout
      testId="skills-page"
      title={zh.skillsTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="skills-refresh"
          onPress={() => void load()}
          className="gap-1.5"
        >
          <RefreshCw size={14} />
          {zh.mcpRefresh}
        </Button>
      }
    >
      <p className="text-xs leading-relaxed text-muted">{zh.skillsHint}</p>
      {error && <AlertBox status="danger">{error}</AlertBox>}
      {!skills && !error && <LoadingState label={zh.skillsLoading} className="py-10" />}
      {skills && skills.length === 0 && (
        <div className="rounded-2xl border border-dashed border-border bg-surface px-4 py-10 text-center text-sm text-muted">
          {zh.skillsEmpty}
        </div>
      )}
      {skills?.map((skill) => {
        const open = openName === skill.name;
        const detail = details[skill.name];
        return (
          <Card
            key={skill.name}
            data-testid="skill-card"
            data-skill={skill.name}
            data-enabled={skill.enabled ? "true" : "false"}
            className="gap-3 p-4"
          >
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-semibold text-foreground">{skill.name}</span>
                  <Chip color="default" variant="soft" size="sm">
                    {sourceLabel(skill.source)}
                  </Chip>
                  <span data-testid="skill-status">
                    <Chip color={skill.enabled ? "accent" : "warning"} variant="soft" size="sm">
                      {skill.enabled ? zh.skillEnabled : zh.skillDisabled}
                    </Chip>
                  </span>
                </div>
                <div className="mt-1.5 break-words text-sm text-foreground">{skill.description || "（无描述）"}</div>
                <div className="mt-1 break-all font-mono text-[11px] text-muted">{skill.filePath}</div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="skill-view"
                  onPress={() => void toggleOpen(skill)}
                  className="gap-1"
                >
                  {open ? <EyeOff size={13} /> : <Eye size={13} />}
                  {open ? zh.skillHide : zh.skillView}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={skill.enabled ? "outline" : "primary"}
                  data-testid="skill-toggle"
                  isDisabled={busy === skill.name}
                  onPress={() => void toggleEnabled(skill)}
                >
                  {skill.enabled ? zh.skillDisable : zh.skillEnable}
                </Button>
              </div>
            </div>
            {open && (
              <div>
                {detailLoading === skill.name && !detail ? (
                  <LoadingState label={zh.skillLoadingContent} className="py-4" />
                ) : detail ? (
                  <pre
                    data-testid="skill-content"
                    className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-separator bg-surface-secondary p-3 font-mono text-xs text-foreground"
                  >
                    {detail.content}
                  </pre>
                ) : null}
              </div>
            )}
          </Card>
        );
      })}
    </SettingsLayout>
  );
}
