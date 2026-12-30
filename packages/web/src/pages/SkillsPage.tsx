import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { Button, Card, Chip, Input, Label, Spinner, TextArea } from "@heroui/react";
import { Eye, EyeOff, FolderUp, Pencil, Plus, RefreshCw, Save, Trash2, Upload, X } from "lucide-react";
import type { SkillDetail, SkillInfo, SkillScope, UploadSkillsInput } from "@reprise-lab/protocol";
import { api } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import { AlertBox, CheckboxField, LoadingState, SelectField } from "../components/ui";
import { zh } from "../i18n/zh";

function sourceLabel(source: SkillInfo["source"]): string {
  return source === "project"
    ? zh.skillSourceProject
    : source === "global"
      ? zh.skillSourceGlobal
      : source === "scenario"
        ? zh.skillSourceScenario
        : zh.skillSourceOther;
}

function skillKey(skill: Pick<SkillInfo, "source" | "scenarioId" | "name">): string {
  return skill.source === "scenario" ? `scenario:${skill.scenarioId ?? ""}:${skill.name}` : `skill:${skill.name}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- drag-and-drop / file picker helpers (ADR-018) --------------------------

interface PickedFile {
  /** Relative path (folder drop keeps "my-skill/SKILL.md" + nested files). */
  path: string;
  file: File;
}

const MAX_UPLOAD_FILES = 100;
const MAX_UPLOAD_FILE_BYTES = 256 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 2 * 1024 * 1024;

function shouldIgnorePath(p: string): boolean {
  return p.split("/").some((s) => s === "__MACOSX" || s === ".DS_Store" || s === "Thumbs.db");
}

function readAllDirEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const collected: FileSystemEntry[] = [];
    const next = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) resolve(collected);
          else {
            collected.push(...batch);
            next();
          }
        },
        (err) => reject(err),
      );
    };
    next();
  });
}

async function collectEntry(entry: FileSystemEntry, prefix: string, out: PickedFile[]): Promise<void> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (shouldIgnorePath(path)) return;
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ path, file });
    return;
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const children = await readAllDirEntries(reader);
    for (const child of children) {
      if (child.name.startsWith(".") || child.name === "node_modules") continue;
      await collectEntry(child, path, out);
    }
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

export function SkillsPage({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, SkillDetail>>({});
  const [detailLoading, setDetailLoading] = useState<string | null>(null);

  // Upload
  const [uploadScope, setUploadScope] = useState<SkillScope>("project");
  const [overwrite, setOverwrite] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);

  // Create form
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<{ name: string; description: string; scope: SkillScope; content: string }>({
    name: "",
    description: "",
    scope: "project",
    content: "",
  });
  const [createError, setCreateError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Inline edit
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.getSkills();
      setSkills(list);
      setError(null);
    } catch (err) {
      setError(errorText(err));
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
      const key = skillKey(skill);
      setSkills((prev) => (prev ? prev.map((s) => (skillKey(s) === key ? { ...s, enabled: updated.enabled } : s)) : prev));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const loadDetail = async (skill: SkillInfo): Promise<SkillDetail | null> => {
    const key = skillKey(skill);
    if (details[key]) return details[key]!;
    setDetailLoading(key);
    try {
      const detail = await api.getSkill(skill.name, skill.source === "scenario" ? skill.scenarioId : undefined);
      setDetails((prev) => ({ ...prev, [key]: detail }));
      return detail;
    } catch (err) {
      setError(errorText(err));
      return null;
    } finally {
      setDetailLoading(null);
    }
  };

  const toggleOpen = async (skill: SkillInfo) => {
    const key = skillKey(skill);
    if (openKey === key) {
      setOpenKey(null);
      if (editingKey === key) setEditingKey(null);
      return;
    }
    setOpenKey(key);
    setEditingKey(null);
    setConfirmDeleteKey(null);
    await loadDetail(skill);
  };

  const startEdit = async (skill: SkillInfo) => {
    if (skill.source === "scenario") return;
    const key = skillKey(skill);
    setError(null);
    setNotice(null);
    setConfirmDeleteKey(null);
    setOpenKey(key);
    const detail = await loadDetail(skill);
    if (!detail) return;
    setEditingKey(key);
    setEditContent(detail.content);
    setEditError(null);
  };

  const saveEdit = async (skill: SkillInfo) => {
    if (saving) return;
    const key = skillKey(skill);
    setSaving(true);
    setEditError(null);
    try {
      const updated = await api.updateSkillContent(skill.name, editContent);
      setDetails((prev) => ({ ...prev, [key]: updated }));
      setSkills((prev) => (prev ? prev.map((s) => (s.name === skill.name && s.source !== "scenario" ? { ...s, ...updated } : s)) : prev));
      setEditingKey(null);
      setNotice(zh.skillSaved);
    } catch (err) {
      setEditError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const deleteSkill = async (skill: SkillInfo) => {
    if (busy || skill.source === "scenario") return;
    const key = skillKey(skill);
    const name = skill.name;
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await api.deleteSkill(name);
      setSkills((prev) => (prev ? prev.filter((s) => !(s.name === name && s.source !== "scenario")) : prev));
      setDetails((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (openKey === key) setOpenKey(null);
      if (editingKey === key) setEditingKey(null);
      setConfirmDeleteKey(null);
      setNotice(`${zh.skillDeleted}：${name}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const setDetailFor = (detail: SkillDetail) => {
    setDetails((prev) => ({ ...prev, [skillKey(detail)]: detail }));
  };

  const submitCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const name = createForm.name.trim();
    const description = createForm.description.trim();
    if (!name || !description) {
      setCreateError("请填写技能名称与描述");
      return;
    }
    setSaving(true);
    setCreateError(null);
    try {
      const created = await api.createSkill({
        name,
        description,
        scope: createForm.scope,
        ...(createForm.content.trim() ? { content: createForm.content } : {}),
      });
      setDetailFor(created);
      setCreateOpen(false);
      setCreateForm({ name: "", description: "", scope: "project", content: "" });
      setNotice(`${zh.skillCreated}${created.name}`);
      await load();
    } catch (err) {
      setCreateError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const uploadPicked = async (picked: PickedFile[]) => {
    if (uploading) return;
    const usable = picked.filter((p) => !shouldIgnorePath(p.path));
    if (usable.length === 0) {
      setError("没有可上传的文件");
      return;
    }
    if (usable.length > MAX_UPLOAD_FILES) {
      setError(`一次最多上传 ${MAX_UPLOAD_FILES} 个文件`);
      return;
    }
    const tooBig = usable.find((p) => p.file.size > MAX_UPLOAD_FILE_BYTES);
    if (tooBig) {
      setError(`文件过大（单个文件上限 ${MAX_UPLOAD_FILE_BYTES / 1024} KB）：${tooBig.path}`);
      return;
    }
    const total = usable.reduce((sum, p) => sum + p.file.size, 0);
    if (total > MAX_UPLOAD_TOTAL_BYTES) {
      setError(`上传内容过大（单次上限 ${MAX_UPLOAD_TOTAL_BYTES / 1024 / 1024} MB）`);
      return;
    }
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const files = await Promise.all(usable.map(async (p) => ({ path: p.path, contentBase64: await fileToBase64(p.file) })));
      const input: UploadSkillsInput = { scope: uploadScope, overwrite, files };
      const result = await api.uploadSkills(input);
      const names = result.skills.map((s) => s.name).join("、");
      const overwritten = result.overwritten.length > 0 ? `（${zh.skillUploadOverwritten}${result.overwritten.join("、")}）` : "";
      setNotice(`${zh.skillUploadDone}${names}${overwritten}`);
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setUploading(false);
    }
  };

  const onDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    if (uploading) return;
    const dt = event.dataTransfer;
    const picked: PickedFile[] = [];
    // webkitGetAsEntry must be called synchronously before any await.
    const entries: FileSystemEntry[] = [];
    for (const item of Array.from(dt.items ?? [])) {
      if (item.kind !== "file") continue;
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      if (entry) entries.push(entry);
    }
    try {
      if (entries.length > 0) {
        for (const entry of entries) await collectEntry(entry, "", picked);
      } else {
        for (const file of Array.from(dt.files ?? [])) {
          const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
          picked.push({ path: rel, file });
        }
      }
      await uploadPicked(picked);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };

  const pickFromInput = (input: HTMLInputElement | null, useRelativePath: boolean) => {
    const files = Array.from(input?.files ?? []);
    if (input) input.value = "";
    const picked = files.map((file) => ({
      path: (useRelativePath ? (file as File & { webkitRelativePath?: string }).webkitRelativePath : "") || file.name,
      file,
    }));
    void uploadPicked(picked);
  };

  return (
    <SettingsLayout
      testId="skills-page"
      title={zh.skillsTitle}
      onToggleSidebar={onToggleSidebar}
      maxWidth="max-w-3xl"
      actions={
        <>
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
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="skill-new"
            onPress={() => {
              setCreateError(null);
              setCreateForm({ name: "", description: "", scope: uploadScope, content: "" });
              setCreateOpen(true);
              setEditingKey(null);
            }}
            className="gap-1.5"
          >
            <Plus size={14} />
            {zh.skillNew}
          </Button>
        </>
      }
    >
      {/* Drag-and-drop upload (ADR-018) */}
      <Card className="gap-3 p-4">
        <div
          data-testid="skill-dropzone"
          data-dragging={dragActive ? "true" : "false"}
          onDrop={(e) => void onDrop(e)}
          onDragEnter={onDragEnter}
          onDragLeave={onDragLeave}
          onDragOver={onDragOver}
          className={`flex flex-col items-center gap-2 rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors ${
            dragActive ? "border-accent bg-accent-soft" : "border-separator bg-surface-secondary"
          }`}
        >
          <div className="flex size-10 items-center justify-center rounded-full bg-accent-soft text-accent">
            {uploading ? <Spinner size="sm" /> : <Upload size={18} />}
          </div>
          <div className="text-sm font-medium text-foreground">
            {uploading ? zh.skillUploading : dragActive ? zh.skillUploadDrop : zh.skillUploadTitle}
          </div>
          <div className="max-w-lg text-xs leading-relaxed text-muted">{zh.skillUploadHint}</div>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="skill-upload-files"
              isDisabled={uploading}
              onPress={() => fileInputRef.current?.click()}
              className="gap-1.5"
            >
              <Upload size={13} />
              {zh.skillUploadChooseFiles}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="skill-upload-folder"
              isDisabled={uploading}
              onPress={() => folderInputRef.current?.click()}
              className="gap-1.5"
            >
              <FolderUp size={13} />
              {zh.skillUploadChooseFolder}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-48 flex-1 flex-col gap-1.5">
            <Label className="text-xs text-muted">{zh.skillUploadScope}</Label>
            <SelectField
              testId="skill-upload-scope"
              ariaLabel={zh.skillUploadScope}
              value={uploadScope}
              onChange={(value) => setUploadScope(value === "global" ? "global" : "project")}
              options={[
                { value: "project", label: zh.skillScopeProject },
                { value: "global", label: zh.skillScopeGlobal },
              ]}
            />
          </div>
          <CheckboxField
            testId="skill-upload-overwrite"
            isSelected={overwrite}
            onChange={setOverwrite}
            isDisabled={uploading}
            className="pb-1"
          >
            {zh.skillUploadOverwrite}
          </CheckboxField>
        </div>
        <input
          ref={fileInputRef}
          data-testid="skill-file-input"
          type="file"
          multiple
          className="hidden"
          onChange={(e) => pickFromInput(e.currentTarget, false)}
        />
        <input
          ref={(el) => {
            folderInputRef.current = el;
            if (el) {
              el.setAttribute("webkitdirectory", "");
              el.setAttribute("directory", "");
            }
          }}
          data-testid="skill-folder-input"
          type="file"
          multiple
          className="hidden"
          onChange={(e) => pickFromInput(e.currentTarget, true)}
        />
      </Card>

      {createOpen && (
        <form data-testid="skill-create-form" onSubmit={(e) => void submitCreate(e)} className="w-full">
          <Card className="gap-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold text-foreground">{zh.skillNew}</div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                isIconOnly
                aria-label={zh.skillCancel}
                data-testid="skill-create-close"
                onPress={() => setCreateOpen(false)}
              >
                <X size={14} />
              </Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="skill-create-name" className="text-xs text-muted">
                  {zh.skillName}
                </Label>
                <Input
                  id="skill-create-name"
                  data-testid="skill-create-name"
                  fullWidth
                  variant="secondary"
                  value={createForm.name}
                  onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
                  placeholder={zh.skillNamePlaceholder}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="skill-create-description" className="text-xs text-muted">
                  {zh.skillDescription}
                </Label>
                <Input
                  id="skill-create-description"
                  data-testid="skill-create-description"
                  fullWidth
                  variant="secondary"
                  value={createForm.description}
                  onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
                  placeholder={zh.skillDescriptionPlaceholder}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5 sm:max-w-xs">
              <Label className="text-xs text-muted">{zh.skillScope}</Label>
              <SelectField
                testId="skill-create-scope"
                ariaLabel={zh.skillScope}
                value={createForm.scope}
                onChange={(value) => setCreateForm({ ...createForm, scope: value === "global" ? "global" : "project" })}
                options={[
                  { value: "project", label: zh.skillScopeProject },
                  { value: "global", label: zh.skillScopeGlobal },
                ]}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="skill-create-content" className="text-xs text-muted">
                {zh.skillContent}
              </Label>
              <TextArea
                id="skill-create-content"
                data-testid="skill-create-content"
                fullWidth
                variant="secondary"
                value={createForm.content}
                onChange={(e) => setCreateForm({ ...createForm, content: e.target.value })}
                placeholder={zh.skillContentPlaceholder}
                rows={6}
                className="resize-y font-mono"
              />
            </div>
            {createError && (
              <AlertBox status="danger" testId="skill-form-error">
                {createError}
              </AlertBox>
            )}
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" variant="primary" data-testid="skill-create-save" isDisabled={saving} className="gap-1.5">
                <Save size={13} />
                {saving ? zh.skillSaving : zh.skillCreate}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="skill-create-cancel"
                isDisabled={saving}
                onPress={() => setCreateOpen(false)}
              >
                {zh.skillCancel}
              </Button>
            </div>
          </Card>
        </form>
      )}

      {notice && (
        <AlertBox status="success" testId="skill-notice">
          {notice}
        </AlertBox>
      )}
      {error && (
        <AlertBox status="danger" testId="skills-error">
          {error}
        </AlertBox>
      )}
      {!skills && !error && <LoadingState label={zh.skillsLoading} className="py-10" />}
      {skills && skills.length === 0 && (
        <div className="rounded-2xl border border-dashed border-separator bg-surface px-4 py-10 text-center text-sm text-muted">
          {zh.skillsEmpty}
        </div>
      )}
      {skills?.map((skill) => {
        const key = skillKey(skill);
        const open = openKey === key;
        const editing = editingKey === key;
        const detail = details[key];
        const isScenario = skill.source === "scenario";
        return (
          <Card
            key={key}
            data-testid="skill-card"
            data-skill={skill.name}
            data-source={skill.source}
            data-scenario={skill.scenarioId ?? ""}
            data-enabled={skill.enabled ? "true" : "false"}
            className="gap-3 p-4"
          >
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-semibold text-foreground">{skill.name}</span>
                  {isScenario ? (
                    <span data-testid="skill-scenario">
                      <Chip color="accent" variant="soft" size="sm">
                        {`${zh.skillScenarioPrefix}${skill.scenarioName ?? skill.scenarioId ?? ""}`}
                      </Chip>
                    </span>
                  ) : (
                    <Chip color="default" variant="soft" size="sm">
                      {sourceLabel(skill.source)}
                    </Chip>
                  )}
                  <span data-testid="skill-status">
                    <Chip color={skill.enabled ? "accent" : "warning"} variant="soft" size="sm">
                      {skill.enabled ? zh.skillEnabled : zh.skillDisabled}
                    </Chip>
                  </span>
                </div>
                <div className="mt-1.5 break-words text-sm text-foreground">{skill.description || "（无描述）"}</div>
                <div className="mt-1 break-all font-mono text-[11px] text-muted">{skill.filePath}</div>
                {isScenario && (
                  <div data-testid="skill-scenario-readonly" className="mt-1 text-[11px] text-muted">
                    {zh.skillScenarioReadonly}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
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
                {!isScenario && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid="skill-edit"
                      isDisabled={skill.source === "other" || busy === skill.name}
                      onPress={() => void startEdit(skill)}
                      className="gap-1"
                    >
                      <Pencil size={13} />
                      {zh.skillEdit}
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
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid="skill-delete"
                      isDisabled={skill.source === "other" || busy === skill.name}
                      onPress={() => setConfirmDeleteKey(confirmDeleteKey === key ? null : key)}
                      className="gap-1 text-danger"
                    >
                      <Trash2 size={13} />
                      {zh.skillDelete}
                    </Button>
                  </>
                )}
              </div>
            </div>
            {confirmDeleteKey === key && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-sm">
                <span className="text-foreground">
                  确认删除技能 <span className="font-mono font-semibold">{skill.name}</span>？将移除
                  {skill.source === "global" ? "用户级" : "项目级"}目录下的技能文件夹。
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  data-testid="skill-delete-confirm"
                  isDisabled={busy === skill.name}
                  onPress={() => void deleteSkill(skill)}
                >
                  {busy === skill.name ? zh.skillDeleting : zh.skillDeleteConfirm}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="skill-delete-cancel"
                  onPress={() => setConfirmDeleteKey(null)}
                >
                  {zh.skillCancel}
                </Button>
              </div>
            )}
            {open && (
              <div>
                {detailLoading === key && !detail ? (
                  <LoadingState label={zh.skillLoadingContent} className="py-4" />
                ) : editing ? (
                  <div className="flex flex-col gap-2">
                    <div className="text-xs text-muted">{zh.skillEditHint}</div>
                    <TextArea
                      data-testid="skill-edit-input"
                      fullWidth
                      variant="secondary"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      rows={14}
                      className="resize-y font-mono text-xs"
                    />
                    {editError && (
                      <AlertBox status="danger" testId="skill-edit-error">
                        {editError}
                      </AlertBox>
                    )}
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        data-testid="skill-edit-save"
                        isDisabled={saving}
                        onPress={() => void saveEdit(skill)}
                        className="gap-1.5"
                      >
                        <Save size={13} />
                        {saving ? zh.skillSaving : zh.skillSave}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="skill-edit-cancel"
                        isDisabled={saving}
                        onPress={() => {
                          setEditingKey(null);
                          setEditError(null);
                        }}
                      >
                        {zh.skillCancel}
                      </Button>
                    </div>
                  </div>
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
