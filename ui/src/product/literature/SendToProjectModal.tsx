import { m } from "../../paraglide/messages.js";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Check, FileText, FolderPlus, Loader2, Sparkles, X } from "lucide-react";
import { useMemo, useState } from "react";
import { createProject, getProjectPathStatus, isQuickChatProject, listProjects } from "../../api";
import { stageComposerDraft } from "../../composerStash";
import { pendingMaterials, prepareMaterialAttachments } from "../../materialUploads";
import { getWorkspaceGeneration } from "../../queries/client";
import { literaturePdfUrl } from "./api";
import type { LiteratureNote, LiteraturePaper } from "./types";

function buildBlogMarkdown(paper: LiteraturePaper): string {
  const blog = paper.blog;
  if (!blog) return "";
  const lines = [
    m.spm_md_title({ title: paper.title }),
    "",
    `- arXiv ID: \`${paper.id}\``,
    m.spm_md_authors({ authors: paper.authors.map((a) => a.name).join(", ") }),
    paper.date ? m.spm_md_date({ date: paper.date }) : "",
    paper.githubUrl ? m.spm_md_repo({ url: paper.githubUrl }) : "",
    "",
    `> ${blog.dek}`,
    "",
    `## ${m.blog_tab_summary()}`,
    blog.summary,
    "",
    `## ${m.blog_tab_problem()}`,
    blog.problem,
    "",
    `## ${m.blog_tab_method()}`,
    blog.method,
    "",
    `## ${m.blog_tab_results()}`,
    blog.results,
    "",
    `## ${m.blog_tab_takeaways()}`,
    blog.takeaways,
  ];
  for (const sec of blog.sections) {
    lines.push("", `## ${sec.title}`, ...sec.paragraphs);
    if (sec.bullets?.length) {
      lines.push("", ...sec.bullets.map((b) => `- ${b}`));
    }
  }
  return lines.filter((line) => line !== undefined).join("\n");
}

function buildNotesMarkdown(paper: LiteraturePaper, notes: LiteratureNote[]): string {
  const lines = [
    m.spm_notes_title({ title: paper.title }),
    "",
    `arXiv ID: \`${paper.id}\``,
    "",
  ];
  for (const note of notes) {
    const loc = note.kind === "standalone" ? m.ps_note_type_free() : m.pdf_page_label({ page: note.pageNumber });
    lines.push(`## ${loc}`);
    if (note.kind !== "standalone" && note.text) {
      lines.push(`> ${note.text}`, "");
    }
    if (note.note) {
      lines.push(note.note, "");
    } else if (note.kind === "standalone") {
      lines.push(note.text, "");
    }
  }
  return lines.join("\n");
}

export default function SendToProjectModal({
  apiBase,
  paper,
  notes,
  onClose,
}: {
  apiBase: string;
  paper: LiteraturePaper;
  notes: LiteratureNote[];
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => listProjects(signal),
  });

  const userProjects = useMemo(
    () => (projectsQuery.data ?? []).filter((p) => !isQuickChatProject(p)),
    [projectsQuery.data],
  );

  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [newProjectName, setNewProjectName] = useState(() =>
    paper.title.slice(0, 48).trim() || `Paper ${paper.id}`,
  );
  const [includePdf, setIncludePdf] = useState(true);
  const [includeBlog, setIncludeBlog] = useState(Boolean(paper.blog));
  const [includeNotes, setIncludeNotes] = useState(notes.length > 0);
  const [goal, setGoal] = useState<string>(
    m.spm_default_prompt({ title: paper.title, id: paper.id }),
  );
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);

  const resolvedProjectId = selectedProjectId || userProjects[0]?.id || "";
  const effectiveMode = userProjects.length === 0 ? "new" : mode;

  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      let projectId = resolvedProjectId;
      if (effectiveMode === "new" || !projectId) {
        setProgress(m.spm_creating());
        const trimmedName = newProjectName.trim() || `Paper ${paper.id}`;
        const slug =
          trimmedName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 32) || `paper-${paper.id.replace(/[^a-z0-9]+/gi, "-")}`;
        let finalPath = `~/MobileSci/${slug}`;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const candidate = attempt === 0 ? finalPath : `~/MobileSci/${slug}-${attempt + 1}`;
          const status = await getProjectPathStatus(candidate).catch(() => null);
          if (!status || !status.exists) {
            finalPath = candidate;
            break;
          }
          if (attempt === 4) {
            finalPath = `~/MobileSci/${slug}-${Date.now().toString(36).slice(-4)}`;
          }
        }
        const created = await createProject({
          name: trimmedName,
          path: finalPath,
          paperId: paper.id,
          creationMode: "paper",
          createFolder: true,
          requireNewFolder: true,
          initializeGit: true,
          githubSyncEnabled: false,
          locale: "zh",
        });
        projectId = created.project.id;
      }

      const files: File[] = [];
      const paths: string[] = [];
      const safeId = paper.id.replace(/[^a-zA-Z0-9._-]/g, "_");

      if (includePdf) {
        setProgress(m.spm_fetching_pdf());
        const pdfRes = await fetch(literaturePdfUrl(apiBase, paper), {
          credentials: "include",
        });
        if (!pdfRes.ok) {
          throw new Error(m.spm_pdf_failed({ status: pdfRes.status }));
        }
        const blob = await pdfRes.blob();
        const fileName = `${safeId}.pdf`;
        files.push(new File([blob], fileName, { type: "application/pdf" }));
        paths.push(`literature/${fileName}`);
      }

      if (includeBlog && paper.blog) {
        const md = buildBlogMarkdown(paper);
        const fileName = `${safeId}-blog.md`;
        files.push(new File([md], fileName, { type: "text/markdown" }));
        paths.push(`literature/${fileName}`);
      }

      if (includeNotes && notes.length > 0) {
        const md = buildNotesMarkdown(paper, notes);
        const fileName = `${safeId}-notes.md`;
        files.push(new File([md], fileName, { type: "text/markdown" }));
        paths.push(`literature/${fileName}`);
      }

      if (files.length > 0) {
        setProgress(m.spm_uploading({ count: files.length }));
        const attachments = pendingMaterials(files, paths);
        await prepareMaterialAttachments(projectId, attachments);
      }

      stageComposerDraft(getWorkspaceGeneration(), `${projectId}:new`, goal.trim());
      onClose();
      void navigate({
        to: "/projects/$projectId",
        params: { projectId },
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : m.spm_failed());
    } finally {
      setSubmitting(false);
      setProgress("");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={m.spm_dialog_aria()}
      className="fixed inset-0 z-50 flex items-center justify-center bg-modal-backdrop p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-border bg-background p-5 shadow-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border-variant pb-3">
          <div className="flex items-center gap-2">
            <FolderPlus size={18} className="text-primary" />
            <h2 className="m-0 text-base font-semibold text-text">{m.spm_title()}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={m.spm_close_aria()}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-text"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4 space-y-4 text-xs">
          {/* Target project */}
          <div>
            <div className="mb-1.5 font-medium text-text">{m.spm_target_lbl()}</div>
            {userProjects.length > 0 && (
              <div className="mb-2 inline-flex rounded-lg bg-surface p-0.5">
                <button
                  type="button"
                  onClick={() => setMode("existing")}
                  className={`cursor-pointer rounded-md px-3 py-1 font-medium ${
                    effectiveMode === "existing" ? "bg-background text-primary shadow-xs" : "text-subtext"
                  }`}
                >
                  {m.spm_mode_existing()}
                </button>
                <button
                  type="button"
                  onClick={() => setMode("new")}
                  className={`cursor-pointer rounded-md px-3 py-1 font-medium ${
                    effectiveMode === "new" ? "bg-background text-primary shadow-xs" : "text-subtext"
                  }`}
                >
                  {m.spm_mode_new()}
                </button>
              </div>
            )}

            {effectiveMode === "existing" ? (
              <select
                value={resolvedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="w-full rounded-xl border border-border bg-surface px-3 py-2 text-xs text-text"
              >
                {userProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                placeholder={m.spm_new_name_ph()}
                className="w-full rounded-xl border border-border bg-surface px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
              />
            )}
          </div>

          {/* Materials selection */}
          <div>
            <div className="mb-1.5 font-medium text-text">{m.spm_materials_lbl()}</div>
            <div className="space-y-2 rounded-xl border border-border-variant bg-surface/50 p-3">
              <label className="flex cursor-pointer items-center gap-2 text-text">
                <input
                  type="checkbox"
                  checked={includePdf}
                  onChange={(e) => setIncludePdf(e.target.checked)}
                  className="accent-primary"
                />
                <FileText size={14} className="text-primary" />
                <span>{m.spm_mat_pdf({ id: paper.id })}</span>
              </label>

              {paper.blog && (
                <label className="flex cursor-pointer items-center gap-2 text-text">
                  <input
                    type="checkbox"
                    checked={includeBlog}
                    onChange={(e) => setIncludeBlog(e.target.checked)}
                    className="accent-primary"
                  />
                  <Sparkles size={14} className="text-primary" />
                  <span>{m.spm_mat_blog({ id: paper.id })}</span>
                </label>
              )}

              {notes.length > 0 && (
                <label className="flex cursor-pointer items-center gap-2 text-text">
                  <input
                    type="checkbox"
                    checked={includeNotes}
                    onChange={(e) => setIncludeNotes(e.target.checked)}
                    className="accent-primary"
                  />
                  <Check size={14} className="text-accent-green" />
                  <span>{m.spm_mat_notes({ count: notes.length, id: paper.id })}</span>
                </label>
              )}
            </div>
          </div>

          {/* Initial prompt */}
          <div>
            <div className="mb-1.5 font-medium text-text">{m.spm_prompt_lbl()}</div>
            <textarea
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              className="w-full resize-none rounded-xl border border-border bg-surface p-2.5 text-xs text-text focus:border-primary focus:outline-none"
            />
          </div>

          {error && (
            <div role="alert" className="rounded-xl border border-accent-red bg-accent-red-subtle px-3 py-2 text-accent-red">
              {error}
            </div>
          )}
        </div>

        <div className="mt-5 flex items-center justify-between gap-3 border-t border-border-variant pt-3">
          <span className="text-xs text-subtext">{progress}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-border px-3.5 py-1.5 text-xs font-medium text-text hover:bg-surface disabled:opacity-50"
            >
              {m.ps_cancel()}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleSubmit()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
            >
              {submitting && <Loader2 size={13} className="animate-spin" />}
              {submitting ? m.spm_importing() : m.spm_import_btn()}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
