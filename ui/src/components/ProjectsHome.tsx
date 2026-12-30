import { useQuery } from "@tanstack/react-query";

import { listProjectActivityQuery } from "../queries/projects";
import { m } from "../paraglide/messages.js";
import { useEffect, useRef, useState } from "react";
import {
  isQuickChatProject,
  type Project,
  type AgentSelection,
} from "../api";

import { NewProjectForm } from "./NewProjectForm";
import { Button, showAlert } from "./ui";
import { getComposerStashStore, type ComposerStash } from "../composerStash";
import { getWorkspaceGeneration } from "../queries/client";
import { useNavigate } from "@tanstack/react-router";
import { ResearchStartPanel, ResearchCases } from "../product/ResearchStartPanel";
import { LocalEngineBanner } from "./LocalEngineBanner";
import { homeWorkflowDefaults, type PendingWorkflowUse } from "../workflow/pendingUse";

export function NewProjectDialog({
  onClose,
  onCreated,
  preferredAgent,
  initialName,
}: {
  onClose: () => void;
  onCreated: (project: Project, githubPublicationError: string | null, draft?: ComposerStash) => void;
  preferredAgent: AgentSelection | null;
  initialName?: string;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () =>
      [...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )];
    (dialog.querySelector<HTMLElement>("[data-initial-focus]") ?? focusable()[0] ?? dialog).focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (
        event.key === "Enter" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.shiftKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = focusable();
      if (controls.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      previousFocus?.focus();
    };
  }, []);

  return (
    <div
      className="modal-backdrop fixed inset-0 bg-modal-backdrop flex items-start justify-center p-5 [--new-project-modal-top:clamp(4rem,20vh,24rem)] pt-[var(--new-project-modal-top)] overflow-y-auto z-100"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="modal w-120 max-w-full max-h-[calc(100vh_-_var(--new-project-modal-top)_-_1.25rem)] overflow-y-auto bg-background border border-border rounded-xl shadow-modal p-6 [&_h2]:mt-0 [&_h2]:mx-0 [&_h2]:mb-3.5 [&_h2]:text-xl [&_h2]:font-medium"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-project-dialog-title"
        tabIndex={-1}
      >
        <h2 id="new-project-dialog-title">{m.projects_home_new_project()}</h2>
        <NewProjectForm onCancel={onClose} onCreated={onCreated} preferredAgent={preferredAgent} initialName={initialName} />
      </div>
    </div>
  );
}

export function ProjectsHome({
  projects,
  starting = false,
  onCreated,
  preferredAgent,
  initialDialogOpen = false,
  initialProjectId,
  pendingWorkflow,
  onPendingWorkflowClear,
  onResume,
  onStartQuickChat,
}: {
  projects: Project[];
  starting?: boolean;
  onCreated: (project: Project, githubPublicationError: string | null, draft?: ComposerStash) => void;
  preferredAgent: AgentSelection | null;
  initialDialogOpen?: boolean;
  initialProjectId?: string;
  pendingWorkflow?: PendingWorkflowUse | null;
  onPendingWorkflowClear?: () => void;
  onResume: (project: Project, draft: ComposerStash) => void;
  onStartQuickChat: (draft: ComposerStash) => void;
}) {
  const navigate = useNavigate();
  const visibleProjects = projects.filter((project) => !isQuickChatProject(project));
  const existingProject = visibleProjects.find((project) => project.id === initialProjectId);
  const [modalOpen, setModalOpen] = useState(initialDialogOpen);
  const homeStashes = getComposerStashStore(getWorkspaceGeneration());
  const stashKey = initialProjectId ? `${initialProjectId}:new` : "research-home";
  const [draft, setDraft] = useState(() => homeStashes.get(stashKey)?.draft ?? "");
  const [workMode, setWorkMode] = useState<NonNullable<ComposerStash["workMode"]>>(() => homeWorkflowDefaults(homeStashes.get(stashKey), pendingWorkflow).workMode);
  const [workflowDraftId, setWorkflowDraftId] = useState<string | null>(() => homeWorkflowDefaults(homeStashes.get(stashKey), pendingWorkflow).workflowDraftId);
  const [attachments, setAttachments] = useState<ComposerStash["attachments"]>(() => homeStashes.get(stashKey)?.attachments ?? []);
  useEffect(() => { homeStashes.set(stashKey, { draft, attachments, annotations: [], workMode, workflowDraftId }); }, [homeStashes, stashKey, draft, attachments, workMode, workflowDraftId]);
  useEffect(() => { if (initialDialogOpen) setModalOpen(true); }, [initialDialogOpen]);
  const activity = useQuery(listProjectActivityQuery());

  return (
    <div className="home research-home flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable_both-edges] bg-canvas">
      <div className="home-inner research-home-inner max-w-294 my-0 mx-auto pt-10 px-7 pb-16 [@media((max-width:_960px))]:px-5 max-sm:px-4">
        <LocalEngineBanner className="mb-4 rounded-xl border" />
        {existingProject && <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background p-3 text-sm"><span>{m.projects_home_continuing({ name: existingProject.name })}</span><Button size="small" onClick={() => void navigate({ to: "/projects", search: {} })}>{m.projects_home_switch_quick()}</Button></div>}
        <ResearchStartPanel starting={starting} preferredAgent={preferredAgent} projects={visibleProjects} activity={activity.data ?? []} project={existingProject} onSelectProject={(id) => void navigate({ to: "/projects", search: id ? { project: id } : {} })} onNewProject={() => setModalOpen(true)} workMode={workMode} onWorkModeChange={(mode) => { setWorkMode(mode); onPendingWorkflowClear?.(); }} workflowDraftId={workflowDraftId} onWorkflowDraftChange={(id) => { setWorkflowDraftId(id); onPendingWorkflowClear?.(); }} draft={draft} onDraftChange={setDraft} attachments={attachments} onAttachmentsChange={setAttachments} onStart={() => existingProject ? onResume(existingProject, { draft, attachments, annotations: [], workMode, workflowDraftId }) : onStartQuickChat({ draft, attachments, annotations: [], workMode, workflowDraftId })} onError={(message) => showAlert(message, "error")} />
        <ResearchCases />
      </div>

      {modalOpen && (
        <NewProjectDialog
          preferredAgent={preferredAgent}
          initialName={draft.trim().split(/[。\n]/)[0].slice(0, 24)}
          onClose={() => setModalOpen(false)}
          onCreated={(project, githubPublicationError) => {
            setModalOpen(false);
            homeStashes.delete(stashKey);
            onCreated(project, githubPublicationError, { draft, attachments, annotations: [], workMode, workflowDraftId });
          }}
        />
      )}
    </div>
  );
}
