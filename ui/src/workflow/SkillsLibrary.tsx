import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Boxes, Download, FolderOpen, MessagesSquare, PencilLine, Search, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { m } from "../paraglide/messages.js";
import { useLocale } from "../locale";
import {
  bindSkill,
  deleteUserSkill,
  demoteLegacySkill,
  fmtBytes,
  getWorkflowSkillDetail,
  timeAgo,
  unbindSkill,
  updateUserSkill,
  uploadUserSkill,
  userSkillArchiveUrl,
} from "../api";
import type { Project } from "../api";
import { Md } from "../components/Md";
import { fileToBase64 } from "../components/SkillsTab";
import { Button, ButtonLink, Input, showAlert, Spinner } from "../components/ui";
import { stageComposerDraft } from "../composerStash";
import { getWorkspaceGeneration, workspaceKey } from "../queries/client";
import { skillConversationRequest, stageComposerHandoff } from "./conversation";
import { CapabilityTile } from "./CapabilityTile";
import type { WorkflowAgent, WorkflowLibrarySkill, WorkflowSkillDetail } from "./model";
import {
  SOURCE_FILTERS,
  skillMatchesFilter,
  skillMatchesQuery,
  skillScopeSummary,
  skillSummary,
  skillTitle,
  skillUsage,
  type SkillSourceFilter,
} from "./skillLibrary";

const EMPTY_DRAFT = { name: "", description: "", instructions: "" };
type SkillDraft = typeof EMPTY_DRAFT;
type Mode = "browse" | "edit";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function accepted(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".zip");
}

/** 能力库的技能视图：列表 → 详情 → 编辑。
 *
 * 列表给出真实用途、来源与包内文件数；用户技能详情能看到 SKILL.md 正文和
 * 包里的每个文件，并支持在对话中使用、下载、页内编辑与删除；内置技能内容
 * 保密，详情只展示用途、文件清单与元数据。
 * 新技能靠上传 SKILL.md/zip 或在对话里让 AI 起草，不做空白表单新建。
 * 用户技能默认不生效：绑定到项目或专家的会话才自动携带，对话里 /名字 始终可用。
 * 内置技能只读；镜像技能归原生 coding agent 所有，也只读。 */
export function SkillsLibrary({ skills, agents, projects, projectId, sessionId = null, onOpenSession, onOpenChats, onChanged }: { skills: WorkflowLibrarySkill[]; agents: WorkflowAgent[]; projects: Project[]; projectId?: string; sessionId?: string | null; onOpenSession?: (sessionId: string, projectId: string) => void; onOpenChats?: () => void; onChanged: () => Promise<unknown> }) {
  const locale = useLocale();
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("browse");
  const [draft, setDraft] = useState<SkillDraft>(EMPTY_DRAFT);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SkillSourceFilter>("all");
  const [contentExpanded, setContentExpanded] = useState(false);
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = skills.find((skill) => skill.name === selectedName) ?? null;
  const detailQuery = useQuery({
    queryKey: workspaceKey("workflowSkill", selectedName ?? ""),
    queryFn: ({ signal }) => getWorkflowSkillDetail(selectedName as string, signal),
    enabled: selectedName !== null,
  });
  const detail: WorkflowSkillDetail | null = selectedName ? detailQuery.data ?? null : null;

  const visible = skills.filter((skill) => skillMatchesFilter(skill, filter) && skillMatchesQuery(skill, query));
  const mine = visible.filter((skill) => skill.source === "user");
  const builtin = visible.filter((skill) => skill.source === "builtin");
  // 项目工作区跳项目主对话；全局技能库去科研首页的起始输入框，选个项目再发。
  const canOpenConversation = Boolean(projectId && onOpenSession) || Boolean(onOpenChats);

  function openConversation() {
    if (projectId && onOpenSession) {
      const text = skillConversationRequest();
      if (sessionId) stageComposerHandoff(projectId, sessionId, text);
      // 还没有可跳的主对话：预填科研首页该项目的起始输入框，发送时才建会话。
      else stageComposerDraft(getWorkspaceGeneration(), `${projectId}:new`, text);
      onOpenSession(sessionId ?? "new", projectId);
      return;
    }
    if (onOpenChats) {
      stageComposerDraft(getWorkspaceGeneration(), "research-home", skillConversationRequest());
      onOpenChats();
    }
  }

  /** 详情页的“在对话中使用”：把 /名字 预填进输入框，发送仍是用户自己的动作。 */
  function useSkill(name: string) {
    const text = `/${name} `;
    if (projectId && onOpenSession) {
      if (sessionId) stageComposerHandoff(projectId, sessionId, text);
      else stageComposerDraft(getWorkspaceGeneration(), `${projectId}:new`, text);
      onOpenSession(sessionId ?? "new", projectId);
      return;
    }
    if (onOpenChats) {
      stageComposerDraft(getWorkspaceGeneration(), "research-home", text);
      onOpenChats();
    }
  }

  async function upload(file: File) {
    if (!accepted(file.name)) {
      showAlert(m.wf_sk_err_type(), "error");
      return;
    }
    setBusy(true);
    try {
      // 技能名取自 SKILL.md frontmatter，可能与上传文件名不同；选中后端返回的真实名字。
      const saved = await uploadUserSkill({ filename: file.name, contentBase64: await fileToBase64(file) });
      await onChanged();
      setMode("browse");
      setSelectedName(saved.name);
      showAlert(m.wf_sk_uploaded(), "success");
    } catch (error) {
      showAlert(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(skill: WorkflowLibrarySkill) {
    if (!window.confirm(m.wf_sk_confirm_delete({ name: skill.name }))) return;
    setBusy(true);
    try {
      await deleteUserSkill(skill.name);
      await onChanged();
      setSelectedName(null);
      setMode("browse");
    } catch (error) {
      showAlert(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function toggleProject(skill: WorkflowLibrarySkill, targetProjectId: string, bound: boolean) {
    setBusy(true);
    try {
      if (bound) await unbindSkill({ scopeKind: "project", scopeId: targetProjectId, skillName: skill.name });
      else await bindSkill({ scopeKind: "project", scopeId: targetProjectId, skillName: skill.name });
      await onChanged();
    } catch (error) {
      showAlert(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function demote(skill: WorkflowLibrarySkill) {
    setBusy(true);
    try {
      await demoteLegacySkill(skill.name);
      await onChanged();
      showAlert(m.wf_sk_demoted(), "success");
    } catch (error) {
      showAlert(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  function startEdit() {
    if (!selected) return;
    setDraft({
      name: selected.name,
      description: detail?.description ?? selected.description ?? "",
      instructions: detail?.body ?? "",
    });
    setFormError(null);
    setMode("edit");
  }

  function cancelForm() {
    setFormError(null);
    setMode("browse");
  }

  async function save() {
    if (busy || !selected) return;
    const description = draft.description.trim();
    const instructions = draft.instructions.trim();
    const problem = (description ? null : m.wf_sk_err_no_desc())
      ?? (description.length > 2048 ? m.wf_sk_err_desc_len() : null)
      ?? (instructions ? null : m.wf_sk_err_no_body());
    if (problem) {
      setFormError(problem);
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await updateUserSkill(selected.name, { description, instructions });
      await onChanged();
      await detailQuery.refetch();
      setMode("browse");
      showAlert(m.wf_sk_saved(), "success");
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  function card(skill: WorkflowLibrarySkill) {
    const meta = skill.source === "builtin"
      ? m.wf_sk_meta_builtin()
      : [
        skill.files != null ? m.wf_sk_file_count({ count: skill.files }) : null,
        skill.bytes != null ? fmtBytes(skill.bytes) : null,
        skill.updatedAt ? timeAgo(skill.updatedAt) : null,
      ].filter(Boolean).join(" · ");
    return <button key={`${skill.source}:${skill.name}`} type="button" onClick={() => { setSelectedName(skill.name); setMode("browse"); }} title={meta ? `${skillTitle(skill)} · ${meta}` : skillTitle(skill)} className="skill-card capability-card flex min-w-0 items-center gap-3 rounded-lg p-2.5 text-start focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2">
      <span className="skill-card-tile"><CapabilityTile kind="skill" name={skill.name} size="list" /></span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <strong className="min-w-0 flex-1 truncate text-sm font-normal text-text">{skillTitle(skill)}</strong>
          {skill.source === "builtin" && <span className="min-w-0 shrink truncate font-mono text-xs text-muted">{skill.name}</span>}
        </span>
        <span className="mt-1 block truncate text-xs leading-relaxed text-subtext">{skillSummary(skill)}</span>
      </span>
    </button>;
  }

  function formView() {
    return <>
      <Button variant="ghost" className="self-start" onClick={cancelForm}><ArrowLeft size={14} />{m.wf_sk_back()}</Button>
      <div className="rounded-lg border border-border-variant bg-background p-4">
        <h2 className="m-0 text-lg font-normal">{m.wf_sk_edit_title({ name: draft.name })}</h2>
        <p className="mb-0 mt-1 text-sm leading-relaxed text-subtext">{m.wf_sk_edit_desc()}</p>
        <div className="mt-4 flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-sm text-text">{m.wf_sk_label_name()}</span>
            <span className="font-mono text-sm text-text">{draft.name}</span>
            <span className="text-xs text-muted">{m.wf_sk_name_hint()}</span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-sm text-text">{m.wf_sk_label_desc()}</span>
            <textarea value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} rows={2} placeholder={m.wf_sk_desc_ph()} className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-text outline-none placeholder:text-muted focus:border-text" />
            <span className="text-xs text-muted">{m.wf_sk_desc_hint()}</span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-sm text-text">{m.wf_sk_label_body()}</span>
            <textarea value={draft.instructions} onChange={(event) => setDraft({ ...draft, instructions: event.target.value })} rows={14} placeholder={m.wf_sk_body_ph()} className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-2 font-mono text-xs leading-relaxed text-text outline-none placeholder:text-muted focus:border-text" />
            <span className="text-xs text-muted">{m.wf_sk_body_hint()}</span>
          </label>
        </div>
        {formError && <p role="alert" className="mb-0 mt-3 text-sm text-accent-red">{formError}</p>}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={busy} onClick={() => void save()}>{busy ? <Spinner /> : null}{m.wf_sk_save_changes()}</Button>
          <Button disabled={busy} onClick={cancelForm}>{m.wf_al_cancel()}</Button>
        </div>
      </div>
    </>;
  }

  function detailView(skill: WorkflowLibrarySkill) {
    const usage = skillUsage(skill);
    const boundAgentNames = (skill.boundAgents ?? []).map((id) => agents.find((agent) => agent.id === id)?.name ?? id);
    const files = detail?.files ?? [];
    const shownFiles = filesExpanded ? files : files.slice(0, 12);
    const body = detail?.body ?? "";
    const longContent = body.length > 900 || body.split("\n").length > 14;
    const isMine = skill.source === "user";
    const size = skill.bytes ?? detail?.bytes;
    const fileCount = skill.files ?? detail?.files.length;
    return <>
      <Button variant="ghost" className="self-start" onClick={() => { setSelectedName(null); setMode("browse"); }}><ArrowLeft size={14} />{m.wf_sk_back()}</Button>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <CapabilityTile kind="skill" name={skill.name} size="md" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="m-0 text-lg font-normal">{skillTitle(skill)}</h2>
            </div>
            <p className="mb-0 mt-1 text-xs text-muted">{skill.source === "builtin" ? m.wf_sk_sub_builtin({ name: skill.name }) : skill.origin ? m.wf_sk_sub_mirror({ name: skill.name, origin: skill.origin }) : m.wf_sk_sub_mine()}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isMine && canOpenConversation && <Button onClick={() => useSkill(skill.name)}><MessagesSquare size={15} />{m.wf_sk_use_in_chat()}</Button>}
          {isMine && !skill.origin && <ButtonLink href={userSkillArchiveUrl(skill.name)} download={`${skill.name}.zip`}><Download size={15} />{m.wf_sk_download()}</ButtonLink>}
          {detail?.editable && <Button disabled={busy} onClick={startEdit}><PencilLine size={15} />{m.wf_sk_edit()}</Button>}
        </div>
      </div>
      <div className="rounded-lg border border-border-variant bg-background">
        <section className="p-4" aria-label={m.wf_sk_sec_purpose()}>
          <h3 className="m-0 text-xs font-normal text-subtext">{m.wf_sk_sec_purpose()}</h3>
          <p className="mb-0 mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-text">{skillSummary(skill)}</p>
          {skill.source === "builtin" && <details className="mt-2 text-xs text-subtext"><summary className="cursor-pointer select-none">{m.wf_sk_raw_desc()}</summary><p className="mb-0 mt-1 leading-relaxed">{skill.description}</p></details>}
        </section>
        {skill.source !== "builtin" && <section className="border-t border-border p-4" aria-label={m.wf_sk_sec_content_aria()}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 text-xs font-normal text-subtext">{m.wf_sk_sec_content_title()}</h3>
            {detail && <span className="text-xs text-muted">{m.wf_sk_line_count({ count: (detail.body ?? "").split("\n").length })}</span>}
          </div>
          {detailQuery.isPending ? <p role="status" className="mb-0 mt-2 flex items-center gap-2 text-sm text-subtext"><Spinner />{m.wf_sk_loading_content()}</p>
            : detailQuery.error ? <p role="alert" className="mb-0 mt-2 text-sm text-accent-red">{m.wf_sk_load_fail({ err: errorMessage(detailQuery.error) })}</p>
              : detail ? <>
                <div className={`mt-2 ${longContent && !contentExpanded ? "relative max-h-64 overflow-hidden" : ""}`}>
                  <Md text={body} />
                  {longContent && !contentExpanded && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-background to-transparent" />}
                </div>
                {longContent && <Button size="small" variant="ghost" className="mt-1" onClick={() => setContentExpanded((value) => !value)}>{contentExpanded ? m.wf_sk_collapse() : m.wf_sk_expand_all()}</Button>}
              </> : null}
        </section>}
        <section className="border-t border-border p-4" aria-label={m.wf_sk_sec_files_aria()}>
          <h3 className="m-0 text-xs font-normal text-subtext">{m.wf_sk_sec_files_title()}{detail ? ` (${files.length})` : ""}</h3>
          {files.length === 0 ? <p className="mb-0 mt-1 text-xs text-subtext">{detailQuery.isPending ? m.wf_sk_loading() : m.wf_sk_no_files()}</p> : <>
            <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
              {shownFiles.map((file) => <li key={file.path} className="flex items-center justify-between gap-3 text-xs"><span className="min-w-0 truncate font-mono text-text">{file.path}</span><span className="shrink-0 text-muted">{fmtBytes(file.bytes)}</span></li>)}
            </ul>
            {files.length > shownFiles.length && <Button size="small" variant="ghost" className="mt-1" onClick={() => setFilesExpanded(true)}>{m.wf_sk_more_files({ count: files.length - shownFiles.length })}</Button>}
          </>}
        </section>
        <section className="border-t border-border p-4" aria-label={m.wf_sk_sec_scope()}>
          {isMine
            ? <SkillScopeSection skill={skill} projects={projects} busy={busy} scopeSummary={skillScopeSummary(skill.name, usage)} boundAgentNames={boundAgentNames} onToggleProject={(targetProjectId, bound) => void toggleProject(skill, targetProjectId, bound)} onDemote={() => void demote(skill)} />
            : <><h3 className="m-0 text-xs font-normal text-subtext">{m.wf_sk_sec_scope()}</h3><p className="mb-0 mt-1 text-sm leading-relaxed text-text">{skillScopeSummary(skill.name, usage)}</p></>}
        </section>
        <section className="border-t border-border p-4" aria-label={m.wf_sk_sec_info_aria()}>
          <h3 className="m-0 text-xs font-normal text-subtext">{m.wf_sk_sec_info_title()}</h3>
          <dl className="m-0 mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-subtext">{m.wf_sk_dt_source()}</dt><dd className="m-0 text-text">{skill.source === "builtin" ? m.wf_sk_src_builtin() : skill.origin ? m.wf_sk_src_mirror({ origin: skill.origin }) : m.wf_sk_src_local()}</dd>
            <dt className="text-subtext">{m.wf_sk_dt_size()}</dt><dd className="m-0 text-text">{size != null ? fmtBytes(size) : "—"}{fileCount != null ? ` · ${m.wf_sk_file_count({ count: fileCount })}` : ""}</dd>
            <dt className="text-subtext">{m.wf_sk_dt_updated()}</dt><dd className="m-0 text-text">{skill.updatedAt ? new Date(skill.updatedAt).toLocaleString(locale) : m.wf_sk_src_builtin()}</dd>
          </dl>
          {isMine && !skill.origin && <div className="mt-3"><Button variant="danger" disabled={busy} onClick={() => void remove(skill)}><Trash2 size={14} />{m.wf_sk_delete()}</Button></div>}
        </section>
      </div>
    </>;
  }

  return <section
    className="min-h-0 flex-1 overflow-y-auto p-5"
    aria-label={mode === "browse" ? (selected ? m.wf_sk_aria_detail() : m.wf_sk_aria_lib()) : m.wf_sk_aria_edit()}
    onDragOver={(event) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setDragging(true);
    }}
    onDragLeave={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    }}
    onDrop={(event) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer.files?.[0];
      if (file) void upload(file);
    }}
  >
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
      {mode !== "browse" ? formView() : selected ? detailView(selected) : <>
        <header className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="m-0 text-lg font-normal">{m.wf_sk_lib_title()}</h2>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button variant="primary" className="rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" disabled={busy} onClick={() => inputRef.current?.click()}>{busy ? <Spinner /> : <Upload size={15} />}{m.wf_sk_upload()}</Button>
              {canOpenConversation && <Button variant="ghost" className="rounded-full" onClick={openConversation}><MessagesSquare size={15} />{m.wf_sk_create_chat()}</Button>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-0 flex-1 sm:max-w-xs">
              <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-subtext" />
              <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={m.wf_sk_search_ph()} aria-label={m.wf_sk_search_aria()} className="rounded-full border-border-variant ps-9" />
            </label>
            <div role="group" aria-label={m.wf_ab_filter_source_aria()} className="flex items-center gap-0.5 rounded-full bg-surface p-0.5">
              {SOURCE_FILTERS.map((option) => <Button key={option.value} size="small" variant="ghost" className={`rounded-full ${filter === option.value ? "bg-background text-text" : ""}`} aria-pressed={filter === option.value} onClick={() => setFilter(option.value)}>{option.label}</Button>)}
            </div>
            <span className="text-xs text-muted">{m.wf_sk_drag_hint()}</span>
          </div>
        </header>
        <input ref={inputRef} type="file" accept=".md,.markdown,.zip" hidden onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
          event.target.value = "";
        }} />
        {skills.length === 0
          ? <p className="m-0 text-sm text-subtext">{m.wf_sk_empty_all()}</p>
          : visible.length === 0
            ? <p className="m-0 text-sm text-subtext">{m.wf_sk_empty_match()}</p>
            : <>
              {mine.length > 0 && <section aria-label={m.wf_sk_group_mine_aria()} className="skill-group"><h3 className="skill-group-title"><FolderOpen size={15} aria-hidden="true" />{m.wf_sk_group_mine()}<span className="skill-group-count">{mine.length}</span></h3><div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">{mine.map(card)}</div></section>}
              {builtin.length > 0 && <section aria-label={m.wf_sk_group_builtin_aria()} className="skill-group"><h3 className="skill-group-title"><Boxes size={15} aria-hidden="true" />{m.wf_sk_group_builtin()}<span className="skill-group-count">{builtin.length}</span></h3><div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">{builtin.map(card)}</div></section>}
            </>}
      </>}
    </div>
    {dragging && <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-30 flex items-center justify-center bg-background/80 text-sm text-subtext">{m.wf_sk_drop_overlay()}</div>}
  </section>;
}

export function SkillScopeSection({ skill, projects, busy, scopeSummary, boundAgentNames, onToggleProject, onDemote }: {
  skill: WorkflowLibrarySkill;
  projects: Project[];
  busy: boolean;
  scopeSummary: string | null;
  boundAgentNames: string[];
  onToggleProject: (projectId: string, bound: boolean) => void;
  onDemote: () => void;
}) {
  return <section className="flex flex-col gap-1.5 text-sm" aria-label={m.wf_sk_sec_scope()}>
    <h3 className="m-0 text-xs font-normal text-subtext">{m.wf_sk_sec_scope()}</h3>
    <p className="m-0 leading-relaxed text-text">{scopeSummary}</p>
    {skill.legacyGlobal && !skill.origin && <div><Button size="small" variant="ghost" disabled={busy} onClick={onDemote}>{m.wf_sk_demote_btn()}</Button></div>}
    <div className="mt-1 flex flex-col gap-0.5">
      <p className="m-0 text-xs text-subtext">{m.wf_sk_projects_label()}</p>
      {projects.length === 0 ? <p className="m-0 text-xs text-subtext">{m.wf_sk_projects_empty()}</p> : projects.map((project) => {
        const bound = (skill.boundProjects ?? []).includes(project.id);
        return <label key={project.id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text hover:bg-surface">
          <input type="checkbox" className="accent-primary" checked={bound} disabled={busy} onChange={() => onToggleProject(project.id, bound)} />
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
        </label>;
      })}
    </div>
    <div className="mt-2 flex flex-col gap-1">
      <p className="m-0 text-xs text-subtext">{m.wf_sk_agents_label()}</p>
      {boundAgentNames.length === 0 ? <p className="m-0 text-xs text-subtext">{m.wf_sk_agents_empty()}</p> : <ul className="m-0 flex list-disc flex-col gap-1 ps-8 leading-relaxed text-text">{boundAgentNames.map((name) => <li key={name}>{name}</li>)}</ul>}
    </div>
  </section>;
}
