import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { listProjects, listChatSessions, fmtBytes, type ArtifactEntry } from "../api";
import { Button } from "../components/ui";
import { m } from "../paraglide/messages.js";
import { useAuthSession } from "./AuthSession";
import { useCasesBase } from "./FeaturedCases";
import { CaseArtifactPicker } from "./CaseArtifactPicker";
import { listCaseArtifacts, selectedCaseArtifacts, artifactSelectionSummary } from "./caseArtifacts";
import { addProjectToCases } from "./addProjectToCases";
import {
  CASE_COVER_PRESETS,
  CASE_COVER_TAGS,
  inferCaseCoverTag,
  resolveCaseCoverSrc,
  type CaseCoverStyle,
  type CaseCoverTagId,
} from "./caseCovers";
import { caseRequest, caseWrite, uploadCaseCover, type FeaturedCase } from "./featuredCasesApi";
import { WebPortalNotice } from "./WebPortalNotice";

const CASE_CATEGORY_PRESETS = CASE_COVER_TAGS.map((tag) => tag.categoryPreset);
const IMAGE_ARTIFACT_RE = /\.(png|jpe?g|webp|svg)$/i;

interface CaseCoverPickerProps {
  title: string;
  uploadLabel: string;
  category: string;
  cover: string | null;
  coverFile: File | null;
  coverArtifactPath?: string | null;
  artifactName?: string | null;
  currentAssetSrc?: string | null;
  selectedTag: CaseCoverTagId | "all" | null;
  selectedStyle: CaseCoverStyle | "all";
  disabled: boolean;
  onTagChange: (tag: CaseCoverTagId | "all") => void;
  onStyleChange: (style: CaseCoverStyle | "all") => void;
  onSelectAuto: () => void;
  onSelectPreset: (presetId: string) => void;
  onSelectFile: (file: File) => void;
}

function renderCaseCoverPicker({
  title,
  uploadLabel,
  category,
  cover,
  coverFile,
  coverArtifactPath = null,
  artifactName = null,
  currentAssetSrc = null,
  selectedTag,
  selectedStyle,
  disabled,
  onTagChange,
  onStyleChange,
  onSelectAuto,
  onSelectPreset,
  onSelectFile,
}: CaseCoverPickerProps) {
  const matchedPreset = cover ? CASE_COVER_PRESETS.find((preset) => preset.id === cover) : undefined;
  const activeTag: CaseCoverTagId | "all" =
    selectedTag ?? matchedPreset?.tag ?? inferCaseCoverTag({ category }) ?? CASE_COVER_TAGS[0].id;
  const filteredPresets = CASE_COVER_PRESETS.filter(
    (preset) =>
      (activeTag === "all" || preset.tag === activeTag) &&
      (selectedStyle === "all" || preset.style === selectedStyle),
  );
  const tagCounts = new Map<CaseCoverTagId, number>();
  for (const preset of CASE_COVER_PRESETS) {
    tagCounts.set(preset.tag, (tagCounts.get(preset.tag) ?? 0) + 1);
  }
  const activeSummary = coverFile
    ? m.mc_cover_local({ name: coverFile.name })
    : coverArtifactPath
      ? m.mc_cover_artifact({ name: artifactName || coverArtifactPath })
      : matchedPreset
        ? `${CASE_COVER_TAGS.find((tag) => tag.id === matchedPreset.tag)?.label ?? ""} · ${matchedPreset.label}`
        : currentAssetSrc
          ? m.mc_cover_custom()
          : m.mc_cover_auto();

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-text">{title}</span>
          <span className="inline-flex items-center rounded-full border border-border-variant bg-background px-2 py-0.5 text-xs text-subtext">
            {activeSummary}
          </span>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary-subtle">
          <span>{coverFile ? m.mc_cover_selected({ name: coverFile.name }) : uploadLabel}</span>
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/svg+xml"
            disabled={disabled}
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              if (file) onSelectFile(file);
            }}
            className="sr-only"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label={m.mc_cover_tag_filter_aria()} className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={onSelectAuto}
            className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
              cover === null && !coverArtifactPath && !coverFile
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            } disabled:opacity-50`}
          >
            {m.mc_cover_auto_btn()}
          </button>
          {CASE_COVER_TAGS.map((tag) => (
            <button
              key={tag.id}
              type="button"
              disabled={disabled}
              aria-pressed={activeTag === tag.id}
              onClick={() => onTagChange(tag.id)}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                activeTag === tag.id
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
              } disabled:opacity-50`}
            >
              <span>{tag.label}</span>
              <span className="tabular-nums opacity-70">{tagCounts.get(tag.id) ?? 0}</span>
            </button>
          ))}
          <button
            type="button"
            disabled={disabled}
            aria-pressed={activeTag === "all"}
            onClick={() => onTagChange("all")}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors ${
              activeTag === "all"
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            } disabled:opacity-50`}
          >
            <span>{m.cases_filter_all()}</span>
            <span className="tabular-nums opacity-70">{CASE_COVER_PRESETS.length}</span>
          </button>
        </div>

        <div role="group" aria-label={m.mc_cover_style_filter_aria()} className="flex items-center gap-1">
          {[
            { id: "all" as const, label: m.mc_cover_style_all() },
            { id: "diagram" as const, label: m.mc_cover_style_diagram() },
            { id: "isometric" as const, label: m.mc_cover_style_isometric() },
          ].map((styleOption) => (
            <button
              key={styleOption.id}
              type="button"
              disabled={disabled}
              aria-pressed={selectedStyle === styleOption.id}
              onClick={() => onStyleChange(styleOption.id)}
              className={`rounded-md border px-2 py-0.5 text-xs transition-colors ${
                selectedStyle === styleOption.id
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
              } disabled:opacity-50`}
            >
              {styleOption.label}
            </button>
          ))}
        </div>
      </div>

      <div
        className={`grid grid-cols-5 gap-2 max-lg:grid-cols-4 max-sm:grid-cols-2 ${
          activeTag === "all" ? "max-h-72 overflow-y-auto pr-1" : ""
        }`}
      >
        {currentAssetSrc && !coverFile && (
          <div className="relative aspect-[16/10] overflow-hidden rounded-lg border border-primary ring-2 ring-primary/30">
            <img src={currentAssetSrc} alt={m.mc_cover_current_alt()} className="block h-full w-full object-cover" />
            <span className="absolute inset-x-0 bottom-0 truncate bg-background/85 px-1.5 py-0.5 text-center text-xs text-primary">
              {m.mc_cover_current_badge()}
            </span>
          </div>
        )}
        {filteredPresets.map((preset) => {
          const selected = cover === preset.id && !coverArtifactPath && !coverFile;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              aria-pressed={selected}
              onClick={() => onSelectPreset(preset.id)}
              className={`group relative aspect-[16/10] overflow-hidden rounded-lg border transition-colors ${
                selected
                  ? "border-primary ring-2 ring-primary/30"
                  : "border-border-variant hover:border-border"
              } disabled:opacity-50`}
            >
              <img
                src={preset.src}
                alt={preset.label}
                loading="lazy"
                decoding="async"
                className="block h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
              />
              <span className="absolute inset-x-0 bottom-0 truncate bg-background/85 px-1.5 py-0.5 text-center text-xs text-text">
                {preset.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function collectImageArtifacts(entries: ArtifactEntry[] = []): ArtifactEntry[] {
  const result: ArtifactEntry[] = [];
  for (const entry of entries) {
    if (entry.isDir) result.push(...collectImageArtifacts(entry.children));
    else if (IMAGE_ARTIFACT_RE.test(entry.name)) result.push(entry);
  }
  return result;
}

function defaultCaseSummary(title: string) {
  return title ? m.mc_default_summary_tpl({ title }) : "";
}

export function ManageCasesPage({ initialProject = "" }: { initialProject?: string }) {
  const base = useCasesBase();
  const { user, accountUrl, canAccessResearch, sessionSource } = useAuthSession();
  const client = useQueryClient();
  const [projectId, setProjectId] = useState(initialProject);
  const [sessionId, setSessionId] = useState("");
  const [artifactPaths, setArtifactPaths] = useState<string[]>([]);
  const [caseTitle, setCaseTitle] = useState("");
  const [caseSummary, setCaseSummary] = useState("");
  const [caseCategory, setCaseCategory] = useState<string>(() => m.case_default_category());
  const [caseCover, setCaseCover] = useState<string | null>(null);
  const [coverArtifactPath, setCoverArtifactPath] = useState<string | null>(null);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [createCoverTag, setCreateCoverTag] = useState<CaseCoverTagId | "all" | null>(null);
  const [createCoverStyle, setCreateCoverStyle] = useState<CaseCoverStyle | "all">("all");
  const [editCoverTag, setEditCoverTag] = useState<CaseCoverTagId | "all" | null>(null);
  const [editCoverStyle, setEditCoverStyle] = useState<CaseCoverStyle | "all">("all");
  const [editing, setEditing] = useState<{
    id: string;
    revision: number;
    title: string;
    summary: string;
    category: string;
    enTitle: string;
    enSummary: string;
    enCategory: string;
    cover: string | null;
    coverFile: File | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<{ item: FeaturedCase; kind: "publish" | "delete" } | null>(null);
  const admin = Boolean(user?.isAdmin);
  const webAdminOnly = sessionSource === "gateway";
  const canManageLocally = admin && !webAdminOnly;

  const projects = useQuery({ queryKey: ["case-source-projects", base, user?.id], queryFn: () => listProjects(), enabled: canManageLocally && canAccessResearch });
  const sessions = useQuery({ queryKey: ["case-source-sessions", base, user?.id, projectId], queryFn: () => listChatSessions(projectId), enabled: canManageLocally && canAccessResearch && Boolean(projectId) });
  const cases = useQuery({ queryKey: ["case-admin-list", base, user?.id], queryFn: () => caseRequest<{ cases: FeaturedCase[] }>(base, "admin/cases"), enabled: canManageLocally && Boolean(base) });
  const artifactRoots = useQuery({ queryKey: ["case-source-artifacts", base, user?.id, projectId, sessionId], queryFn: () => listCaseArtifacts(projectId, sessionId), enabled: canManageLocally && canAccessResearch && Boolean(projectId && sessionId) });
  const artifactSelection = useQuery({ queryKey: ["case-selected-artifacts", base, user?.id, projectId, sessionId, [...artifactPaths].sort()], queryFn: () => selectedCaseArtifacts(projectId, sessionId, artifactPaths), enabled: canManageLocally && canAccessResearch && Boolean(sessionId && artifactPaths.length) });
  const artifactSummary = artifactSelection.data ? artifactSelectionSummary(artifactSelection.data) : { files: 0, bytes: 0 };

  async function action(task: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError("");
    setProgress(m.mc_processing());
    try {
      await task();
      setProgress(success);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setProgress("");
    } finally {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["case-admin-list", base] }),
        client.invalidateQueries({ queryKey: ["featured-cases", base] }),
        client.invalidateQueries({ queryKey: ["featured-case", base] }),
      ]);
      setBusy(false);
    }
  }

  function add(project: { id: string; name: string }, existingId?: string, sourceSessionId?: string, paths: string[] = artifactPaths) {
    const meta = {
      title: caseTitle.trim(),
      summary: caseSummary.trim(),
      category: caseCategory.trim() || m.case_default_category(),
      ...(coverFile ? {} : coverArtifactPath ? { coverArtifactPath } : { cover: caseCover }),
      ...(coverFile ? { coverFile } : {}),
    };
    return action(() => addProjectToCases(base, project, setProgress, existingId, sourceSessionId, paths, meta), m.mc_added_toast());
  }

  const imageArtifacts = artifactSelection.data ? collectImageArtifacts(artifactSelection.data.entries) : [];

  const selectedProject = projects.data?.find((row) => row.id === projectId);
  const mainSessions = sessions.data?.filter((session) => !session.parentSessionId && !session.sideParentSessionId);
  const existing =
    cases.data?.cases.find((item) => item.source_project_id === projectId && (item.source_session_id || "") === sessionId && item.status === "published") ??
    cases.data?.cases.find((item) => item.source_project_id === projectId && (item.source_session_id || "") === sessionId);

  const visibleCases = [
    ...(cases.data?.cases
      .reduce((items, item) => {
        const key = JSON.stringify([item.source_project_id || item.id, item.source_session_id || ""]);
        const previous = items.get(key);
        if (!previous || item.status === "published" || (previous.status !== "published" && item.created_at > previous.created_at)) {
          items.set(key, item);
        }
        return items;
      }, new Map<string, FeaturedCase>())
      .values() ?? []),
  ];

  if (!admin) {
    return (
      <main className="p-6">
        <p role="alert">{m.mc_admin_only()}</p>
        <Link to="/cases">{m.mc_back_to_cases()}</Link>
      </main>
    );
  }

  if (webAdminOnly) {
    return (
      <main className="min-h-0 flex-1 overflow-y-auto px-6 py-7 max-md:px-4">
        <div className="mx-auto flex max-w-290 flex-col gap-6">
          <header className="flex flex-col gap-1">
            <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">{m.mc_page_title()}</h1>
            <p className="m-0 text-sm text-subtext">
              {m.mc_page_desc()}
            </p>
          </header>

          <WebPortalNotice
            accountUrl={accountUrl || base}
            targetPath="/admin/cases"
            headingId="web-case-admin-title"
            description={m.mc_desktop_desc()}
            openLabel={m.mc_desktop_open_label()}
            note={
              initialProject
                ? m.mc_desktop_local_hint()
                : undefined
            }
          />
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-0 flex-1 overflow-y-auto px-6 py-7 max-md:px-4">
      <div className="mx-auto flex max-w-290 flex-col gap-6">
        <header className="flex flex-col gap-1">
          <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">{m.mc_page_title()}</h1>
          <p className="m-0 text-sm text-subtext">
            {m.mc_page_desc()}
          </p>
        </header>

        {error && (
          <p role="alert" className="m-0 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
            {error}
          </p>
        )}
        {progress && (
          <p role="status" className="m-0 rounded-xl border border-accent-green/40 bg-accent-green-subtle/60 px-4 py-3 text-sm text-text">
            {progress}
          </p>
        )}

        {canAccessResearch ? (
          <form
            className="flex flex-col gap-4 rounded-xl border border-border bg-background p-5 shadow-xs"
            onSubmit={(event) => {
              event.preventDefault();
              const project = projects.data?.find((row) => row.id === projectId);
              if (project && sessionId && artifactRoots.isSuccess && (!artifactPaths.length || artifactSelection.isSuccess)) {
                void add(project, existing?.id, sessionId);
              }
            }}
          >
            <div className="flex items-center gap-2 border-b border-border-variant pb-3">
              <h2 className="m-0 text-base font-semibold text-text">{m.mc_import_title()}</h2>
            </div>

            <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
              <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                {m.mc_select_project()}
                <select
                  required
                  value={projectId}
                  disabled={busy}
                  onChange={(event) => {
                    setProjectId(event.target.value);
                    setSessionId("");
                    setArtifactPaths([]);
                    setCaseTitle("");
                    setCaseSummary("");
                    setCaseCategory(m.case_default_category());
                    setCaseCover(null);
                    setCoverArtifactPath(null);
                    setCoverFile(null);
                  }}
                  className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
                >
                  <option value="">{m.mc_select_project_ph()}</option>
                  {projects.data?.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>

              {selectedProject && (
                <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                  {m.mc_select_session()}
                  <select
                    required
                    value={sessionId}
                    disabled={busy || !sessions.isSuccess}
                    onChange={(event) => {
                      const nextSessionId = event.target.value;
                      setSessionId(nextSessionId);
                      setArtifactPaths([]);
                      const matchedSession = mainSessions?.find((session) => session.id === nextSessionId);
                      const matchedExisting =
                        cases.data?.cases.find((item) => item.source_project_id === projectId && (item.source_session_id || "") === nextSessionId && item.status === "published") ??
                        cases.data?.cases.find((item) => item.source_project_id === projectId && (item.source_session_id || "") === nextSessionId);
                      if (nextSessionId) {
                        const fallbackTitle = matchedSession?.title || selectedProject.name || "";
                        setCaseTitle(matchedExisting?.title || fallbackTitle);
                        setCaseSummary(matchedExisting?.summary || defaultCaseSummary(fallbackTitle));
                        setCaseCategory(matchedExisting?.category || m.case_default_category());
                        setCaseCover(matchedExisting?.cover ?? null);
                        setCoverArtifactPath(null);
                        setCoverFile(null);
                      } else {
                        setCaseTitle("");
                        setCaseSummary("");
                        setCaseCategory(m.case_default_category());
                        setCaseCover(null);
                        setCoverArtifactPath(null);
                        setCoverFile(null);
                      }
                    }}
                    className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
                  >
                    <option value="">{m.mc_select_session_ph()}</option>
                    {mainSessions?.map((session) => (
                      <option key={session.id} value={session.id}>
                        {session.title || m.mc_untitled_session()}
                        {session.busy ? m.mc_session_busy() : ""}
                        {session.archived ? m.mc_session_archived() : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {selectedProject && sessionId && (
              <div className="flex flex-col gap-3 rounded-xl border border-border-variant bg-surface/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-text">{m.mc_display_info_title()}</span>
                  <span className="text-xs text-subtext">
                    {existing?.status === "published" ? m.mc_display_info_published() : m.mc_display_info_draft()}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
                  <label className="flex flex-col gap-1.5 text-xs font-medium text-text">
                    {m.mc_field_title()}
                    <input
                      type="text"
                      required
                      maxLength={200}
                      value={caseTitle}
                      disabled={busy || existing?.status === "published"}
                      onChange={(event) => setCaseTitle(event.target.value)}
                      placeholder={m.mc_field_title_ph()}
                      className="h-9 rounded-md border border-border bg-background px-3 text-sm font-normal text-text focus:border-primary focus:outline-none disabled:opacity-60"
                    />
                  </label>
                  <div className="flex flex-col gap-1.5">
                    <label className="flex flex-col gap-1.5 text-xs font-medium text-text">
                      {m.mc_field_category()}
                      <input
                        type="text"
                        required
                        maxLength={80}
                        value={caseCategory}
                        disabled={busy || existing?.status === "published"}
                        onChange={(event) => {
                          setCaseCategory(event.target.value);
                          setCreateCoverTag(null);
                        }}
                        placeholder={m.mc_field_category_ph()}
                        className="h-9 rounded-md border border-border bg-background px-3 text-sm font-normal text-text focus:border-primary focus:outline-none disabled:opacity-60"
                      />
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {CASE_CATEGORY_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={busy || existing?.status === "published"}
                          onClick={() => {
                            setCaseCategory(preset);
                            setCreateCoverTag(null);
                          }}
                          className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                            caseCategory.trim() === preset
                              ? "border-primary bg-primary-subtle font-medium text-primary"
                              : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                          } disabled:opacity-50`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <label className="flex flex-col gap-1.5 text-xs font-medium text-text">
                  <span className="flex items-center justify-between gap-2">
                    <span>{m.mc_field_summary()}</span>
                    <span className="font-normal tabular-nums text-muted">{caseSummary.length} / 4000</span>
                  </span>
                  <textarea
                    rows={3}
                    required
                    maxLength={4000}
                    value={caseSummary}
                    disabled={busy || existing?.status === "published"}
                    onChange={(event) => setCaseSummary(event.target.value)}
                    placeholder={m.mc_field_summary_ph()}
                    className="rounded-md border border-border bg-background px-3 py-2 text-sm font-normal text-text focus:border-primary focus:outline-none disabled:opacity-60"
                  />
                </label>
                <div className="flex flex-col gap-2">
                  {renderCaseCoverPicker({
                    title: m.mc_cover_optional_title(),
                    uploadLabel: m.mc_cover_upload_label(),
                    category: caseCategory,
                    cover: caseCover,
                    coverFile,
                    coverArtifactPath,
                    artifactName: imageArtifacts.find((entry) => entry.path === coverArtifactPath)?.name ?? null,
                    selectedTag: createCoverTag,
                    selectedStyle: createCoverStyle,
                    disabled: busy || existing?.status === "published",
                    onTagChange: setCreateCoverTag,
                    onStyleChange: setCreateCoverStyle,
                    onSelectAuto: () => {
                      setCaseCover(null);
                      setCoverArtifactPath(null);
                      setCoverFile(null);
                    },
                    onSelectPreset: (presetId) => {
                      setCaseCover(presetId);
                      setCoverArtifactPath(null);
                      setCoverFile(null);
                    },
                    onSelectFile: (file) => {
                      setCoverFile(file);
                      setCoverArtifactPath(null);
                      setCaseCover(null);
                    },
                  })}
                  {imageArtifacts.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-xs text-subtext">{m.mc_cover_from_artifacts()}</span>
                      {imageArtifacts.slice(0, 8).map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          disabled={busy || existing?.status === "published"}
                          onClick={() => {
                            setCoverArtifactPath(entry.path);
                            setCoverFile(null);
                            setCaseCover(null);
                          }}
                          className={`max-w-48 truncate rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                            coverArtifactPath === entry.path
                              ? "border-primary bg-primary-subtle font-medium text-primary"
                              : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                          }`}
                        >
                          {entry.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {selectedProject && sessions.isPending && (
              <p role="status" className="m-0 text-xs text-subtext">
                {m.mc_loading_sessions()}
              </p>
            )}
            {sessions.error && <p role="alert" className="m-0 text-xs text-accent-red">{sessions.error.message}</p>}
            {projects.error && <p role="alert" className="m-0 text-xs text-accent-red">{projects.error.message}</p>}
            {sessionId && artifactRoots.isPending && (
              <p role="status" className="m-0 text-xs text-subtext">
                {m.mc_loading_artifacts()}
              </p>
            )}
            {artifactRoots.error && <p role="alert" className="m-0 text-xs text-accent-red">{artifactRoots.error.message}</p>}

            {sessionId && artifactRoots.data && (
              <CaseArtifactPicker
                key={`${projectId}/${sessionId}`}
                queryScope={JSON.stringify([base, user?.id])}
                projectId={projectId}
                sessionId={sessionId}
                listing={artifactRoots.data}
                paths={artifactPaths}
                onChange={setArtifactPaths}
                disabled={busy}
              />
            )}

            {sessionId && (
              <p role="status" className="m-0 rounded-lg border border-border-variant bg-surface/60 px-3 py-2 text-xs text-subtext">
                {artifactPaths.length
                  ? artifactSelection.isPending
                    ? m.mc_counting_artifacts()
                    : m.mc_artifacts_summary({ files: artifactSummary.files.toLocaleString(), size: fmtBytes(artifactSummary.bytes) })
                  : m.mc_artifacts_none()}
              </p>
            )}
            {artifactSelection.error && (
              <p role="alert" className="m-0 text-xs text-accent-red">
                {artifactSelection.error.message}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-variant pt-4">
              <p className="m-0 max-w-2xl text-xs text-subtext">
                {m.mc_publish_notice()}
              </p>
              <Button
                type="submit"
                variant="primary"
                disabled={
                  busy ||
                  !selectedProject ||
                  !sessionId ||
                  !artifactRoots.isSuccess ||
                  (artifactPaths.length > 0 && !artifactSelection.isSuccess) ||
                  (Boolean(sessionId) && (!sessions.isSuccess || !mainSessions?.some((session) => session.id === sessionId))) ||
                  !cases.data ||
                  existing?.status === "published"
                }
              >
                {busy
                  ? m.mc_adding_btn()
                  : existing?.status === "published"
                    ? m.mc_already_published()
                    : artifactPaths.length
                      ? m.mc_add_btn()
                      : m.mc_publish_session_only()}
              </Button>
            </div>
            {projects.isSuccess && !projects.data.length && (
              <p role="status" className="m-0 text-xs text-subtext">
                {m.mc_no_projects()}
              </p>
            )}
          </form>
        ) : (
          <div className="rounded-xl border border-border bg-background p-4 text-sm text-subtext">
            {m.mc_enter_workspace()}
          </div>
        )}

        {confirmation && (
          <section
            role="alertdialog"
            aria-modal="false"
            aria-labelledby="case-confirm-title"
            className="flex flex-col gap-3 rounded-xl border border-accent-amber/50 bg-accent-amber-subtle/40 p-5 shadow-xs"
          >
            <div className="flex items-center gap-2">
              <h2 id="case-confirm-title" className="m-0 text-base font-semibold text-text">
                {confirmation.kind === "delete" ? m.mc_confirm_delete_title() : m.mc_confirm_publish_title()}
              </h2>
            </div>
            <p className="m-0 text-sm text-subtext">
              {confirmation.kind === "delete"
                ? m.mc_confirm_delete_desc({ title: confirmation.item.title })
                : m.mc_confirm_publish_desc({ title: confirmation.item.title })}
            </p>
            <div className="flex flex-wrap gap-2.5">
              <Button
                variant={confirmation.kind === "delete" ? "danger" : "primary"}
                disabled={busy}
                onClick={() => {
                  const { item, kind } = confirmation;
                  void action(async () => {
                    if (kind === "delete") await caseRequest(base, `admin/cases/${item.id}`, { method: "DELETE" });
                    else await caseWrite(base, `admin/cases/${item.id}/publish`, { revision: item.revision, reviewed: true });
                    setConfirmation(null);
                  }, kind === "delete" ? m.mc_deleted_toast() : m.mc_published_toast());
                }}
              >
                {confirmation.kind === "delete" ? m.mc_confirm_delete_btn() : m.mc_confirm_publish_btn()}
              </Button>
              <Button disabled={busy} onClick={() => setConfirmation(null)}>
                {m.mc_cancel()}
              </Button>
            </div>
          </section>
        )}

        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="m-0 text-base font-semibold text-text">{m.mc_list_title()}</h2>
            {cases.data && (
              <span className="inline-flex items-center rounded-full bg-surface px-2 py-0.5 text-xs text-subtext">
                {m.mc_list_count({ count: visibleCases.length })}
              </span>
            )}
          </div>

          {cases.isPending && <p className="text-sm text-muted">{m.mc_loading_cases()}</p>}
          {cases.error && <p role="alert" className="text-sm text-accent-red">{cases.error.message}</p>}

          <div className="flex flex-col gap-3">
            {visibleCases.map((item) => {
              const sourceProject = projects.data?.find((row) => row.id === item.source_project_id);
              const isPublished = item.status === "published";
              const isEditing = editing?.id === item.id;
              return (
                <article
                  key={item.id}
                  className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4 shadow-xs transition-colors hover:border-border-strong"
                >
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="m-0 text-base font-medium text-text">{item.title}</h3>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-px text-xs ${
                            isPublished
                              ? "border-accent-green bg-accent-green-subtle text-accent-green"
                              : "border-accent-amber bg-accent-amber-subtle text-accent-amber"
                          }`}
                        >
                          {isPublished ? m.mc_status_published() : m.mc_status_draft()}
                        </span>
                        {item.category && (
                          <span className="inline-flex items-center rounded-full bg-primary-subtle px-2 py-px text-xs text-primary">
                            {item.category}
                          </span>
                        )}
                        <span className="inline-flex items-center rounded-full bg-surface px-2 py-px text-xs text-subtext">
                          {item.source_session_id ? m.mc_scope_session({ name: sourceProject?.name || m.mc_original_project() }) : m.mc_scope_project()}
                        </span>
                      </div>
                      {item.summary && (
                        <p className="mb-0 mt-1.5 line-clamp-2 text-xs text-subtext">{item.summary}</p>
                      )}
                      {projects.isSuccess && !sourceProject && (
                        <p className="mb-0 mt-1.5 text-xs text-subtext">
                          {m.mc_source_missing()}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to="/cases/$caseId"
                        params={{ caseId: item.id }}
                        search={item.status === "draft" ? { preview: true } : {}}
                        className="inline-flex h-7 items-center gap-1 rounded-sm border border-border-variant bg-surface/60 px-2.5 text-xs font-medium text-primary no-underline transition-colors hover:bg-primary-subtle"
                      >
                        {m.mc_view_copy()}
                      </Link>

                      <Button
                        size="small"
                        disabled={busy}
                        onClick={() => {
                          setConfirmation(null);
                          setEditCoverTag(null);
                          setEditCoverStyle("all");
                          setEditing(
                            isEditing
                              ? null
                              : {
                                  id: item.id,
                                  revision: item.revision,
                                  title: item.title || "",
                                  summary: item.summary || "",
                                  category: item.category || m.case_default_category(),
                                  enTitle: item.translations?.en?.title || "",
                                  enSummary: item.translations?.en?.summary || "",
                                  enCategory: item.translations?.en?.category || "",
                                  cover: item.cover ?? null,
                                  coverFile: null,
                                },
                          );
                        }}
                      >
                        {isEditing ? m.mc_collapse_edit() : m.mc_edit_info()}
                      </Button>

                      {item.status === "draft" && (
                        <>
                          {sourceProject && canAccessResearch && (
                            <Button
                              size="small"
                              disabled={busy}
                              onClick={() => {
                                setProjectId(sourceProject.id);
                                setSessionId(item.source_session_id || "");
                                setArtifactPaths([]);
                                setCaseTitle(item.title || "");
                                setCaseSummary(item.summary || "");
                                setCaseCategory(item.category || m.case_default_category());
                                setCaseCover(item.cover ?? null);
                                setCoverArtifactPath(null);
                                setCoverFile(null);
                                setProgress(m.mc_select_and_update_toast());
                              }}
                            >
                              {item.source_session_id ? m.mc_select_artifacts_update() : m.mc_create_session_case()}
                            </Button>
                          )}
                          <Button
                            size="small"
                            variant="primary"
                            disabled={busy}
                            onClick={() => {
                              setEditing(null);
                              setConfirmation({ item, kind: "publish" });
                            }}
                          >
                            {m.mc_publish_copy()}
                          </Button>
                          <Button
                            size="small"
                            variant="danger"
                            disabled={busy}
                            onClick={() => {
                              setEditing(null);
                              setConfirmation({ item, kind: "delete" });
                            }}
                          >
                            {m.mc_delete_draft()}
                          </Button>
                        </>
                      )}

                      {isPublished && (
                        <Button
                          size="small"
                          disabled={busy}
                          onClick={() => {
                            setEditing(null);
                            void action(
                              () => caseWrite(base, `admin/cases/${item.id}/unpublish`, { revision: item.revision }),
                              m.mc_unpublished_toast(),
                            );
                          }}
                        >
                          {m.mc_unpublish_btn()}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isEditing && editing && (
                    <div className="flex flex-col gap-3 rounded-lg border border-border-variant bg-surface/50 p-4">
                      <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
                        <label className="flex flex-col gap-1.5 text-xs font-medium text-text">
                          {m.mc_field_title()}
                          <input
                            type="text"
                            maxLength={200}
                            value={editing.title}
                            disabled={busy}
                            onChange={(event) => setEditing({ ...editing, title: event.target.value })}
                            placeholder={m.mc_field_title_short_ph()}
                            className="h-9 rounded-md border border-border bg-background px-3 text-sm font-normal text-text focus:border-primary focus:outline-none"
                          />
                        </label>
                        <div className="flex flex-col gap-1.5">
                          <label className="flex flex-col gap-1.5 text-xs font-medium text-text">
                            {m.mc_field_category()}
                            <input
                              type="text"
                              maxLength={80}
                              value={editing.category}
                              disabled={busy}
                              onChange={(event) => {
                                setEditing({ ...editing, category: event.target.value });
                                setEditCoverTag(null);
                              }}
                              placeholder={m.mc_field_category_short_ph()}
                              className="h-9 rounded-md border border-border bg-background px-3 text-sm font-normal text-text focus:border-primary focus:outline-none"
                            />
                          </label>
                          <div className="flex flex-wrap gap-1.5">
                            {CASE_CATEGORY_PRESETS.map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setEditing({ ...editing, category: preset });
                                  setEditCoverTag(null);
                                }}
                                className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                                  editing.category.trim() === preset
                                    ? "border-primary bg-primary-subtle font-medium text-primary"
                                    : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                                }`}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                      <label className="flex flex-col gap-1.5 text-xs font-medium text-text">
                        <span className="flex items-center justify-between gap-2">
                          <span>{m.mc_field_summary()}</span>
                          <span className="font-normal tabular-nums text-muted">{editing.summary.length} / 4000</span>
                        </span>
                        <textarea
                          rows={3}
                          maxLength={4000}
                          value={editing.summary}
                          disabled={busy}
                          onChange={(event) => setEditing({ ...editing, summary: event.target.value })}
                          placeholder={m.mc_field_summary_short_ph()}
                          className="rounded-md border border-border bg-background px-3 py-2 text-sm font-normal text-text focus:border-primary focus:outline-none"
                        />
                      </label>
                      <div className="flex flex-col gap-2.5 rounded-md border border-border-variant bg-background/60 p-3">
                        <span className="text-xs font-medium text-subtext">{m.mc_field_en_section()}</span>
                        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
                          <label className="flex flex-col gap-1 text-xs text-subtext">
                            {m.mc_field_en_title()}
                            <input
                              type="text"
                              maxLength={200}
                              value={editing.enTitle}
                              disabled={busy}
                              onChange={(event) => setEditing({ ...editing, enTitle: event.target.value })}
                              placeholder={m.mc_field_en_title_ph()}
                              className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-text focus:border-primary focus:outline-none"
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-xs text-subtext">
                            {m.mc_field_en_category()}
                            <input
                              type="text"
                              maxLength={80}
                              value={editing.enCategory}
                              disabled={busy}
                              onChange={(event) => setEditing({ ...editing, enCategory: event.target.value })}
                              placeholder={m.mc_field_en_category_ph()}
                              className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-text focus:border-primary focus:outline-none"
                            />
                          </label>
                        </div>
                        <label className="flex flex-col gap-1 text-xs text-subtext">
                          {m.mc_field_en_summary()}
                          <textarea
                            rows={2}
                            maxLength={4000}
                            value={editing.enSummary}
                            disabled={busy}
                            onChange={(event) => setEditing({ ...editing, enSummary: event.target.value })}
                            placeholder={m.mc_field_en_summary_ph()}
                            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-text focus:border-primary focus:outline-none"
                          />
                        </label>
                      </div>
                      {renderCaseCoverPicker({
                        title: m.mc_cover_title(),
                        uploadLabel: m.mc_cover_upload_new(),
                        category: editing.category,
                        cover: editing.cover,
                        coverFile: editing.coverFile,
                        currentAssetSrc: editing.cover?.startsWith("asset:")
                          ? resolveCaseCoverSrc(
                              base,
                              { id: editing.id, cover: editing.cover, category: editing.category, title: editing.title },
                              0,
                              true,
                            )
                          : null,
                        selectedTag: editCoverTag,
                        selectedStyle: editCoverStyle,
                        disabled: busy,
                        onTagChange: setEditCoverTag,
                        onStyleChange: setEditCoverStyle,
                        onSelectAuto: () => setEditing({ ...editing, cover: null, coverFile: null }),
                        onSelectPreset: (presetId) => setEditing({ ...editing, cover: presetId, coverFile: null }),
                        onSelectFile: (file) => setEditing({ ...editing, coverFile: file }),
                      })}
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <Button size="small" disabled={busy} onClick={() => setEditing(null)}>
                          {m.mc_cancel()}
                        </Button>
                        <Button
                          size="small"
                          variant="primary"
                          disabled={busy || !editing.title.trim() || !editing.summary.trim() || !editing.category.trim()}
                          onClick={() =>
                            void action(async () => {
                              let nextCover = editing.cover;
                              let nextRevision = editing.revision;
                              if (editing.coverFile) {
                                const uploaded = await uploadCaseCover(base, editing.id, editing.coverFile, nextRevision);
                                nextCover = uploaded.cover;
                                nextRevision += 1;
                              }
                              const enTr = {
                                ...(editing.enTitle.trim() ? { title: editing.enTitle.trim() } : {}),
                                ...(editing.enSummary.trim() ? { summary: editing.enSummary.trim() } : {}),
                                ...(editing.enCategory.trim() ? { category: editing.enCategory.trim() } : {}),
                              };
                              await caseWrite(base, `admin/cases/${editing.id}/meta`, {
                                revision: nextRevision,
                                title: editing.title.trim(),
                                summary: editing.summary.trim(),
                                category: editing.category.trim() || m.case_default_category(),
                                cover: nextCover,
                                ...(Object.keys(enTr).length > 0 || item.translations?.en
                                  ? { translations: { ...(item.translations ?? {}), en: enTr } }
                                  : {}),
                              });
                              setEditing(null);
                            }, m.mc_saved_toast())
                          }
                        >
                          {m.mc_save_btn()}
                        </Button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {cases.data && !cases.data.cases.length && (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-background/60 py-12 text-center">
              <p className="m-0 text-sm text-subtext">{m.mc_empty_list()}</p>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
