import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  Cpu,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  FolderPlus,
  HardDrive,
  Image as ImageIcon,
  Layers,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { LocalServiceManifest } from "../api";
import { artifactUrl } from "../api/files";
import {
  metabolomicsArtifactFileUrl,
  runMetabolomicsTool,
  type MetabolomicsArtifactItem,
  type MetabolomicsArtifactPreview,
  type MetabolomicsEnvironment,
  type MetabolomicsJobRecord,
  type MetabolomicsScanResult,
  type MetabolomicsToolSpec,
  type MetabolomicsWorkspace,
} from "../api/metabolomics";
import { Md } from "../components/Md";
import { Button, Spinner } from "../components/ui";
import { PANEL_MIN_WIDTH, panelMaxWidth } from "../panelLayout";
import { MetabolomicsReviewPanel } from "./MetabolomicsReviewPanel";
import type { MetabolomicsDrawerTab } from "./metabolomicsCatalog";
import { m } from "../paraglide/messages.js";

const DRAWER_WIDTH_KEY = "metabolomics-drawer-width";
const DRAWER_DEFAULT_WIDTH = 480;

function drawerMaxWidth(): number {
  if (typeof window === "undefined") return 960;
  return panelMaxWidth();
}

function clampDrawerWidth(width: number): number {
  return Math.max(PANEL_MIN_WIDTH, Math.min(drawerMaxWidth(), Math.round(width)));
}

function storedDrawerWidth(): number {
  try {
    const raw = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
    if (Number.isFinite(raw) && raw > 0) return clampDrawerWidth(raw);
  } catch {
    // 忽略存储权限异常，回退默认宽度
  }
  if (typeof window === "undefined") return DRAWER_DEFAULT_WIDTH;
  return clampDrawerWidth(Math.max(DRAWER_DEFAULT_WIDTH, Math.round(window.innerWidth * 0.3)));
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

type ArtifactCategory = "all" | "report" | "figure" | "table" | "other";

const ARTIFACT_CATEGORY_LABELS: { id: ArtifactCategory; label: string }[] = [
  { id: "all", get label() { return m.meta_drw_cat_all(); } },
  { id: "report", get label() { return m.meta_drw_cat_report(); } },
  { id: "figure", get label() { return m.meta_drw_cat_figure(); } },
  { id: "table", get label() { return m.meta_drw_cat_table(); } },
  { id: "other", get label() { return m.meta_drw_cat_other(); } },
];

const ARTIFACT_GROUP_META: Record<string, { label: string; order: number; defaultOpen?: boolean }> = {
  report: { get label() { return m.meta_drw_grp_report(); }, order: 1, defaultOpen: true },
  supplemental: { get label() { return m.meta_drw_grp_supplemental(); }, order: 2, defaultOpen: true },
  workspace: { get label() { return m.meta_drw_grp_workspace(); }, order: 3, defaultOpen: true },
  figures: { get label() { return m.meta_drw_grp_figures(); }, order: 4, defaultOpen: true },
  delivery: { get label() { return m.meta_drw_grp_delivery(); }, order: 5, defaultOpen: true },
  pathway: { get label() { return m.meta_drw_grp_pathway(); }, order: 6 },
  pathway_mapping: { get label() { return m.meta_drw_grp_pathway_mapping(); }, order: 7 },
  differential: { get label() { return m.meta_drw_grp_differential(); }, order: 8 },
  qc: { get label() { return m.meta_drw_grp_qc(); }, order: 9 },
  metabolite_summary: { get label() { return m.meta_drw_grp_metabolite_summary(); }, order: 10 },
  environmental_screening: { get label() { return m.meta_drw_grp_environmental_screening(); }, order: 11 },
  exposome_integration: { get label() { return m.meta_drw_grp_exposome_integration(); }, order: 12 },
  mechanism_review: { get label() { return m.meta_drw_grp_mechanism_review(); }, order: 13 },
  mechanism: { get label() { return m.meta_drw_grp_mechanism(); }, order: 14 },
  metadata: { get label() { return m.meta_drw_grp_metadata(); }, order: 15 },
  msdial: { get label() { return m.meta_drw_grp_msdial(); }, order: 16 },
  msconvert: { get label() { return m.meta_drw_grp_msconvert(); }, order: 17 },
};

function isWorkspaceArtifactItem(item: Pick<MetabolomicsArtifactItem, "path" | "source">): boolean {
  return item.source === "workspace" || item.path.replaceAll("\\", "/").startsWith("artifacts/");
}

function metabolomicsItemFileUrl(projectId: string, path: string): string {
  const clean = path.replaceAll("\\", "/");
  if (clean.startsWith("artifacts/")) {
    return artifactUrl(projectId, clean.slice("artifacts/".length));
  }
  return metabolomicsArtifactFileUrl(projectId, clean);
}

function classifyArtifact(item: MetabolomicsArtifactItem): Exclude<ArtifactCategory, "all"> {
  const ext = item.extension.toLowerCase();
  if (ext === ".md" || ext === ".pdf") return "report";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".svg" || ext === ".webp") return "figure";
  if (ext === ".csv" || ext === ".tsv" || ext === ".xlsx") return "table";
  return "other";
}

function artifactGroupInfo(item: MetabolomicsArtifactItem): { key: string; label: string; order: number; subPath: string } {
  const parts = item.path.replaceAll("\\", "/").split("/").filter(Boolean);
  if (isWorkspaceArtifactItem(item)) {
    const start = parts[0] === "artifacts" ? 1 : 0;
    const subParts = parts.slice(start, -1);
    const meta = ARTIFACT_GROUP_META.workspace;
    return {
      key: "workspace",
      label: meta.label,
      order: meta.order,
      subPath: subParts.join("/"),
    };
  }
  const start = parts[0] === "outputs" ? 1 : 0;
  const key = parts.length > start + 1 ? parts[start] : "_root";
  const meta = ARTIFACT_GROUP_META[key];
  const subParts = parts.slice(start + (key === "_root" ? 0 : 1), -1);
  return {
    key,
    label: meta?.label ?? (key === "_root" ? m.meta_drw_grp_other() : key),
    order: meta?.order ?? 99,
    subPath: subParts.join("/"),
  };
}

function resolveRelativeArtifactPath(baseFilePath: string, rawTarget: string): string | null {
  let cleaned = rawTarget.trim().split("#")[0]?.split("?")[0] ?? "";
  if (!cleaned || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return null;
  try {
    cleaned = decodeURIComponent(cleaned.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {
    return null;
  }
  const normalizedBase = baseFilePath.replaceAll("\\", "/");
  const baseParts = normalizedBase.split("/").filter(Boolean);
  baseParts.pop();
  const target = cleaned.replaceAll("\\", "/");
  const stack = target.startsWith("/") ? [] : [...baseParts];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.length > 0 ? stack.join("/") : null;
}

function MetabolomicsArtifactMarkdown({
  text,
  projectId,
  basePath,
  artifacts,
  onSelectArtifact,
  truncated = false,
}: {
  text: string;
  projectId: string;
  basePath?: string;
  artifacts?: MetabolomicsArtifactItem[];
  onSelectArtifact?: (item: MetabolomicsArtifactItem) => void;
  truncated?: boolean;
}) {
  const resolveRel = (raw: string): string | null => {
    if (!basePath) return null;
    const resolved = resolveRelativeArtifactPath(basePath, raw);
    if (!resolved) return null;
    const normalizedBase = basePath.replaceAll("\\", "/");
    if (normalizedBase.startsWith("artifacts/") && !resolved.startsWith("artifacts/")) {
      return null;
    }
    return resolved;
  };
  const resolveImageSrc = (src: string) => {
    const trimmed = src.trim();
    if (/^(https?:)?\/\//i.test(trimmed)) return [{ url: trimmed, resolveAsset: () => null }];
    const rel = resolveRel(trimmed);
    if (!rel) return [];
    return [{ url: metabolomicsItemFileUrl(projectId, rel), resolveAsset: () => null }];
  };
  const handleOpenFile = onSelectArtifact
    ? (path: string) => {
        const norm = path.replaceAll("\\", "/").toLowerCase();
        const matched = artifacts?.find((a) => a.path.replaceAll("\\", "/").toLowerCase() === norm);
        if (matched) {
          onSelectArtifact(matched);
          return;
        }
        const cleanPath = path.replaceAll("\\", "/");
        const name = cleanPath.split("/").pop() || cleanPath;
        const dotAt = name.lastIndexOf(".");
        onSelectArtifact({
          id: `link:${cleanPath}`,
          name,
          path: cleanPath,
          extension: dotAt >= 0 ? name.slice(dotAt).toLowerCase() : "",
          size: 0,
          updatedAt: Date.now(),
          source: cleanPath.startsWith("artifacts/") ? "workspace" : "outputs",
        });
      }
    : undefined;
  return (
    <div className="file-view-md min-w-0 rounded-xl border border-border-variant bg-background px-5 py-4 [&_.md]:text-base [&_.md_h1]:mt-4.5 [&_.md_h1]:mb-2 [&_.md_h1]:text-2xl [&_.md_h2]:mt-4 [&_.md_h2]:mb-2 [&_.md_h2]:text-xl [&_.md_h3]:text-lg">
      <Md
        text={text}
        resolveFilePath={basePath ? resolveRel : undefined}
        resolveImageSrc={resolveImageSrc}
        onOpenFile={handleOpenFile}
      />
      {truncated && (
        <p className="m-0 mt-3 border-t border-divider-faint pt-2 text-xs text-muted">
          {m.meta_drw_md_truncated()}
        </p>
      )}
    </div>
  );
}

function StageBadge({ status }: { status: "completed" | "running" | "failed" | "needs_review" | "pending" }) {
  if (status === "completed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
        <CheckCircle2 size={11} aria-hidden="true" />
        {m.meta_drw_stage_completed()}
      </span>
    );
  }
  if (status === "running") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-blue-subtle px-2 py-0.5 text-xs font-medium text-primary">
        <Spinner />
        {m.meta_drw_stage_running()}
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-red-subtle px-2 py-0.5 text-xs font-medium text-accent-red">
        <ShieldAlert size={11} aria-hidden="true" />
        {m.meta_drw_stage_failed()}
      </span>
    );
  }
  if (status === "needs_review") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-amber-subtle px-2 py-0.5 text-xs font-medium text-accent-amber">
        <ShieldAlert size={11} aria-hidden="true" />
        {m.meta_drw_stage_needs_review()}
      </span>
    );
  }
  return <span className="inline-flex items-center rounded-full bg-surface px-2 py-0.5 text-xs text-muted">{m.meta_drw_stage_pending()}</span>;
}

export function MetabolomicsDrawer({
  activeTab,
  onSelectTab,
  onClose,
  onRefresh,
  selectedProjectId,
  workspace,
  workspaceArtifacts = [],
  env,
  tools,
  pendingReviewsCount,
  hasSession,
  mountPath,
  onMountPathChange,
  mountLabel,
  onMountLabelChange,
  scanning,
  scanPreview,
  onScan,
  onMount,
  onUnmount,
  selectedTool,
  onSelectTool,
  toolArgsText,
  onToolArgsTextChange,
  toolBusy,
  toolOutput,
  onRunTool,
  selectedArtifact,
  onSelectArtifact,
  onClearArtifact,
  previewOffset,
  onPreviewOffsetChange,
  artifactPreview,
  artifactPreviewLoading,
  artifactPreviewError,
  isDesktopLocal = false,
  localManifest,
  onRescanLocal,
  onSaveSoftwarePath,
  onPickSoftwareFolder,
  onSaveDatabaseDir,
  onPickDatabaseDir,
  onAddRoot,
  onRemoveRoot,
  onMountDiscoveredDataset,
  jobs = [],
  onCancelJob,
  onArchiveSummary,
  archivingSummary = false,
  archiveFeedback = null,
  historyHref,
  onPickRootFolder,
  creatingProject = false,
  onCreateProject,
  onOpenLocalFolder,
  onPickMountFolder,
  externalArtifact = null,
  onClearExternalArtifact,
}: {
  activeTab: MetabolomicsDrawerTab;
  onSelectTab: (tab: MetabolomicsDrawerTab) => void;
  onClose: () => void;
  onRefresh: () => void;
  selectedProjectId: string;
  workspace?: MetabolomicsWorkspace;
  workspaceArtifacts?: MetabolomicsArtifactItem[];
  env?: MetabolomicsEnvironment;
  tools: MetabolomicsToolSpec[];
  pendingReviewsCount: number;
  hasSession: boolean;
  mountPath: string;
  onMountPathChange: (value: string) => void;
  mountLabel: string;
  onMountLabelChange: (value: string) => void;
  scanning: boolean;
  scanPreview: MetabolomicsScanResult | null;
  onScan: () => void;
  onMount: (event: FormEvent) => void;
  onUnmount: (path: string) => void;
  selectedTool: string;
  onSelectTool: (tool: string) => void;
  toolArgsText: string;
  onToolArgsTextChange: (value: string) => void;
  toolBusy: boolean;
  toolOutput: string;
  onRunTool: () => void;
  selectedArtifact: MetabolomicsArtifactItem | null;
  onSelectArtifact: (item: MetabolomicsArtifactItem) => void;
  onClearArtifact?: () => void;
  previewOffset: number;
  onPreviewOffsetChange: (next: number) => void;
  artifactPreview?: MetabolomicsArtifactPreview;
  artifactPreviewLoading: boolean;
  artifactPreviewError: unknown;
  isDesktopLocal?: boolean;
  localManifest?: LocalServiceManifest;
  onRescanLocal?: () => void;
  onSaveSoftwarePath?: (id: string, path: string | null) => Promise<void>;
  onPickSoftwareFolder?: (id: string) => Promise<void>;
  onSaveDatabaseDir?: (path: string | null) => Promise<void>;
  onPickDatabaseDir?: () => Promise<void>;
  onAddRoot?: (path: string, label?: string) => Promise<void>;
  onRemoveRoot?: (id: string) => Promise<void>;
  onMountDiscoveredDataset?: (path: string, label: string) => Promise<void>;
  jobs?: MetabolomicsJobRecord[];
  onCancelJob?: (jobId: string) => Promise<void>;
  onArchiveSummary?: () => Promise<void>;
  archivingSummary?: boolean;
  archiveFeedback?: { ok: boolean; title?: string; message: string; archivedAt?: string } | null;
  historyHref?: string;
  onPickRootFolder?: () => Promise<void>;
  creatingProject?: boolean;
  onCreateProject?: () => void;
  onOpenLocalFolder?: () => void;
  onPickMountFolder?: () => Promise<void>;
  externalArtifact?: {
    name: string;
    path: string;
    rawUrl: string;
    kind: "image" | "markdown" | "text" | "pdf" | "download";
    text?: string;
    loading?: boolean;
    error?: string;
  } | null;
  onClearExternalArtifact?: () => void;
}) {
  const [swEdits, setSwEdits] = useState<Record<string, string>>({});
  const [dbDirDraft, setDbDirDraft] = useState<string | null>(null);
  const [rootDraft, setRootDraft] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState(storedDrawerWidth);
  const [resizing, setResizing] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  const [artifactQuery, setArtifactQuery] = useState("");
  const [artifactCategory, setArtifactCategory] = useState<ArtifactCategory>("all");
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Record<string, boolean>>({});
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleNotice, setBundleNotice] = useState<{ kind: "ok" | "err"; text: string; path?: string } | null>(null);
  const combinedArtifacts = [...(workspace?.artifacts ?? []), ...workspaceArtifacts];
  const runningJobsCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
  const drawerTabs: { id: MetabolomicsDrawerTab; label: string; count?: number; warn?: boolean }[] = [
    { id: "data", label: m.meta_drw_tab_data(), count: runningJobsCount || workspace?.mounts.length || undefined },
    { id: "reviews", label: m.meta_drw_tab_reviews(), count: pendingReviewsCount || undefined, warn: pendingReviewsCount > 0 },
    { id: "artifacts", label: m.meta_drw_tab_artifacts(), count: combinedArtifacts.length || undefined },
    { id: "env", label: m.meta_drw_tab_env() },
  ];

  const mspMissing = Boolean(isDesktopLocal && localManifest?.database && !localManifest.database.mspReady);

  useEffect(() => {
    const onWindowResize = () => setDrawerWidth((prev) => clampDrawerWidth(prev));
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, []);

  const startDrawerResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture?.(event.pointerId);
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    const startX = event.clientX;
    const measuredWidth = asideRef.current?.getBoundingClientRect().width;
    const startWidth = measuredWidth && measuredWidth > 0 ? measuredWidth : drawerWidth;
    let latestWidth = clampDrawerWidth(startWidth);
    if (expanded) {
      setExpanded(false);
      setDrawerWidth(latestWidth);
    }
    setResizing(true);

    const onMove = (ev: PointerEvent) => {
      const next = clampDrawerWidth(startWidth + (startX - ev.clientX));
      latestWidth = next;
      setDrawerWidth(next);
    };
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      document.body.style.userSelect = prevUserSelect;
      setResizing(false);
      try {
        localStorage.setItem(DRAWER_WIDTH_KEY, String(latestWidth));
      } catch {
        // 忽略存储写入异常
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };

  const renderArchiveSection = () => {
    if (!isDesktopLocal || !onArchiveSummary) return null;
    return (
      <section className="flex shrink-0 flex-col gap-2 rounded-xl border border-border-variant bg-surface/50 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="text-subtext">{m.meta_drw_archive_hint()}</span>
          <Button size="small" disabled={archivingSummary || !selectedProjectId} onClick={() => void onArchiveSummary()}>
            <CloudUpload size={12} />
            {archivingSummary ? m.meta_drw_archiving() : m.meta_drw_archive_btn()}
          </Button>
        </div>
        {archiveFeedback && (
          <div
            role={archiveFeedback.ok ? "status" : "alert"}
            className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
              archiveFeedback.ok
                ? "bg-accent-green-subtle text-accent-green"
                : "bg-accent-red-subtle text-accent-red"
            }`}
          >
            <span>
              {archiveFeedback.message}
              {archiveFeedback.archivedAt ? ` (${archiveFeedback.archivedAt})` : ""}
            </span>
            {archiveFeedback.ok && historyHref && (
              <a
                href={historyHref}
                className="font-medium text-primary underline hover:opacity-80"
              >
                {m.meta_drw_archive_view()}
              </a>
            )}
          </div>
        )}
      </section>
    );
  };

  const renderMountSection = () => (
    <section className="flex flex-col gap-3 border-t border-divider-faint pt-4">
      <div>
        <h3 className="m-0 text-xs font-semibold text-text">{m.meta_drw_mount_title()}</h3>
        <p className="m-0 mt-1 text-xs leading-relaxed text-subtext">
          {m.meta_drw_mount_desc_pre()}<code>.mzML</code>{m.meta_drw_mount_desc_or()}<code>MS-DIAL</code>{m.meta_drw_mount_desc_mid()}<code>.raw</code>{m.meta_drw_mount_desc_fast()}<code>.d</code>, SCIEX <code>.wiff</code>, Shimadzu <code>.lcd</code>{m.meta_drw_mount_desc_tail()}
        </p>
      </div>
      <form onSubmit={onMount} className="flex flex-col gap-2">
        <label htmlFor="metabolomics-mount-path" className="sr-only">{m.meta_drw_mount_path_aria()}</label>
        <div className="flex items-center gap-1.5">
          <input
            id="metabolomics-mount-path"
            value={mountPath}
            onChange={(e) => onMountPathChange(e.target.value)}
            placeholder={m.meta_drw_mount_path_ph()}
            className="min-w-0 flex-1 rounded-xl border border-border-variant bg-surface px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
          />
          {onPickMountFolder && (
            <Button type="button" size="small" disabled={scanning} onClick={() => void onPickMountFolder()}>
              {m.meta_drw_pick_folder()}
            </Button>
          )}
        </div>
        <label htmlFor="metabolomics-mount-label" className="sr-only">{m.meta_drw_mount_label_aria()}</label>
        <input
          id="metabolomics-mount-label"
          value={mountLabel}
          onChange={(e) => onMountLabelChange(e.target.value)}
          placeholder={m.meta_drw_mount_label_ph()}
          className="rounded-xl border border-border-variant bg-surface px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
        />
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="small" variant="default" disabled={scanning || !mountPath.trim()} onClick={onScan}>
            {m.meta_drw_scan_preview()}
          </Button>
          <Button type="submit" size="small" variant="primary" disabled={scanning || creatingProject || !mountPath.trim()}>
            <FolderPlus size={13} />
            {selectedProjectId ? m.meta_drw_scan_and_mount() : m.meta_drw_create_and_mount()}
          </Button>
        </div>
      </form>

      {scanPreview && (
        <div className="rounded-xl border border-accent-blue-border bg-accent-blue-subtle p-3 text-xs">
          <div className="font-semibold text-text">{m.meta_drw_prescan_label({ label: scanPreview.recommendedLabel })}</div>
          <p className="m-0 mt-1 text-subtext">
            {m.meta_drw_prescan_counts({
              raw: scanPreview.counts.raw,
              mzml: scanPreview.counts.mzml,
              msdial: scanPreview.counts.msdialArtifacts,
              unsupported: scanPreview.counts.unsupported,
            })}
          </p>
        </div>
      )}

      {selectedProjectId && (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-subtext">{m.meta_drw_mounted_count({ count: workspace?.mounts.length ?? 0 })}</div>
          {(!workspace || workspace.mounts.length === 0) ? (
            <p className="m-0 text-xs text-muted">{m.meta_drw_mounted_empty()}</p>
          ) : (
            workspace.mounts.map((mount) => (
              <div
                key={mount.path}
                className="flex items-start justify-between gap-2 rounded-xl border border-border-variant bg-surface/60 p-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-text">{mount.label}</div>
                  <div className="truncate font-mono text-muted" title={mount.path}>
                    {mount.path}
                  </div>
                  {mount.scanSummary && <div className="mt-0.5 text-subtext">{mount.scanSummary.recommendedLabel}</div>}
                </div>
                <button
                  type="button"
                  onClick={() => onUnmount(mount.path)}
                  title={m.meta_drw_unmount_title()}
                  className="cursor-pointer rounded-lg p-1 text-muted hover:bg-background hover:text-accent-red"
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );

  return (
    <aside
      ref={asideRef}
      aria-label={m.meta_drw_aside_aria()}
      style={expanded ? undefined : ({ "--drawer-width": `${drawerWidth}px` } as CSSProperties)}
      className={`relative flex min-h-0 w-full shrink-0 flex-col border-s border-border-variant bg-background ${
        resizing ? "" : "transition-[width] duration-150"
      } ${expanded ? "md:w-[min(86vw,960px)]" : "md:w-(--drawer-width)"}`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={m.meta_drw_resize_aria()}
        title={m.meta_drw_resize_aria()}
        onPointerDown={startDrawerResize}
        className="panel-resizer absolute start-0 top-0 bottom-0 z-30 hidden w-1.5 cursor-col-resize [&:hover]:bg-resizer-hover [&:active]:bg-resizer-hover md:block"
      />
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border-variant px-4">
        <div className="flex items-center gap-1" role="tablist" aria-label={m.meta_drw_tabs_aria()}>
          {drawerTabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectTab(tab.id)}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                  active ? "bg-surface text-text" : "text-subtext hover:bg-surface/60 hover:text-text"
                }`}
              >
                <span>{tab.label}</span>
                {tab.count !== undefined && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                      tab.warn ? "bg-accent-amber-subtle text-accent-amber" : "bg-background text-subtext"
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            title={expanded ? m.meta_drw_expand_restore() : m.meta_drw_expand_wide()}
            aria-label={expanded ? m.meta_drw_expand_restore_aria() : m.meta_drw_expand_wide_aria()}
            className="hidden h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-subtext hover:bg-surface hover:text-text md:inline-flex"
          >
            {expanded ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={onRefresh}
            title={m.meta_drw_refresh_aria()}
            aria-label={m.meta_drw_refresh_aria()}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-subtext hover:bg-surface hover:text-text"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={m.meta_drw_close_aria()}
            aria-label={m.meta_drw_close_aria()}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-subtext hover:bg-surface hover:text-text"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        className={
          activeTab === "artifacts" && !(selectedArtifact || externalArtifact)
            ? "flex min-h-0 flex-1 flex-col overflow-hidden p-4"
            : "min-h-0 flex-1 overflow-y-auto p-4"
        }
      >
        {!selectedProjectId && activeTab === "data" ? (
          <div className="flex flex-col gap-5">
            <div className="rounded-xl border border-border-variant bg-surface/60 p-3.5 text-xs">
              <div className="font-semibold text-text">{m.meta_drw_no_proj_title()}</div>
              <p className="m-0 mt-1 leading-relaxed text-subtext">
                {m.meta_drw_no_proj_desc()}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {isDesktopLocal && onOpenLocalFolder && (
                  <Button size="small" variant="primary" disabled={creatingProject} onClick={onOpenLocalFolder}>
                    <FolderPlus size={13} />
                    {m.meta_drw_create_mount_local()}
                  </Button>
                )}
                {onCreateProject && (
                  <Button size="small" disabled={creatingProject} onClick={onCreateProject}>
                    {m.meta_drw_create_blank()}
                  </Button>
                )}
              </div>
            </div>

            {mspMissing && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs">
                <span className="text-text">
                  {m.meta_drw_msp_missing({
                    present: localManifest!.database!.presentMspCount,
                    required: localManifest!.database!.requiredMspCount,
                  })}
                </span>
                <div className="flex gap-1.5">
                  {onPickDatabaseDir && (
                    <Button size="small" variant="primary" onClick={() => void onPickDatabaseDir()}>
                      {m.meta_drw_pick_msp()}
                    </Button>
                  )}
                  <Button size="small" onClick={() => onSelectTab("env")}>
                    {m.meta_drw_goto_env()}
                  </Button>
                </div>
              </div>
            )}

            {renderMountSection()}

            {isDesktopLocal && localManifest && localManifest.discoveredDatasets.length > 0 && onMountDiscoveredDataset && (
              <section className="flex flex-col gap-2 border-t border-divider-faint pt-4 text-xs">
                <div className="font-semibold text-text">
                  {m.meta_drw_discovered_title({ count: localManifest.discoveredDatasets.length })}
                </div>
                {localManifest.discoveredDatasets.map((ds) => (
                  <div
                    key={ds.path}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border-variant bg-surface/50 p-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-text">{ds.name}</div>
                      <div className="truncate text-muted">
                        raw:{ds.rawCount} · mzML:{ds.mzmlCount} · {formatBytes(ds.totalBytes)}
                      </div>
                    </div>
                    <Button size="small" disabled={creatingProject} onClick={() => void onMountDiscoveredDataset(ds.path, ds.name)}>
                      {m.meta_drw_new_and_mount()}
                    </Button>
                  </div>
                ))}
              </section>
            )}
          </div>
        ) : !selectedProjectId && activeTab !== "env" ? (
          <div className="flex flex-col items-center gap-3 py-8 text-center text-xs text-subtext">
            <p className="m-0">{m.meta_drw_select_proj_hint()}</p>
            <div className="flex flex-wrap justify-center gap-2">
              {isDesktopLocal && onOpenLocalFolder && (
                <Button size="small" variant="primary" disabled={creatingProject} onClick={onOpenLocalFolder}>
                  <FolderPlus size={13} />
                  {m.meta_drw_create_mount_local()}
                </Button>
              )}
              {onCreateProject && (
                <Button size="small" disabled={creatingProject} onClick={onCreateProject}>
                  {m.meta_drw_create_blank()}
                </Button>
              )}
            </div>
          </div>
        ) : activeTab === "data" ? (
          <div className="flex flex-col gap-5">
            {mspMissing && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs">
                <span className="text-text">
                  {m.meta_drw_msp_missing({
                    present: localManifest!.database!.presentMspCount,
                    required: localManifest!.database!.requiredMspCount,
                  })}
                </span>
                <div className="flex gap-1.5">
                  {onPickDatabaseDir && (
                    <Button size="small" variant="primary" onClick={() => void onPickDatabaseDir()}>
                      {m.meta_drw_pick_msp()}
                    </Button>
                  )}
                  <Button size="small" onClick={() => onSelectTab("env")}>
                    {m.meta_drw_goto_env()}
                  </Button>
                </div>
              </div>
            )}

            <section className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-text">{m.meta_drw_pipeline_title()}</div>
              <div className="grid grid-cols-1 gap-1.5">
                {(workspace?.stages ?? []).map((stage) => (
                  <div
                    key={stage.id}
                    title={stage.detail || stage.hint || stage.title}
                    className="flex flex-col gap-1 rounded-xl border border-border-variant bg-surface/50 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-text">{stage.title}</span>
                      <StageBadge status={stage.status} />
                    </div>
                    {stage.detail && (
                      <div className="break-words text-subtext">{stage.detail}</div>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {renderMountSection()}

            <details className="rounded-xl border border-border-variant bg-surface/40 p-3 text-xs">
              <summary className="cursor-pointer font-semibold text-text">
                {m.meta_drw_tool_console_title({ count: tools.length || 17 })}
              </summary>
              <div className="mt-3 flex flex-col gap-2.5">
                <select
                  value={selectedTool}
                  onChange={(e) => onSelectTool(e.target.value)}
                  className="rounded-xl border border-border-variant bg-background px-2.5 py-2 text-xs text-text focus:border-primary focus:outline-none"
                >
                  {tools.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <textarea
                  rows={6}
                  value={toolArgsText}
                  onChange={(e) => onToolArgsTextChange(e.target.value)}
                  className="rounded-xl border border-border-variant bg-background p-2.5 font-mono text-xs text-text focus:border-primary focus:outline-none"
                />
                <div className="flex justify-end">
                  <Button size="small" variant="primary" disabled={toolBusy} onClick={onRunTool}>
                    {toolBusy ? <Spinner /> : <Play size={12} />}
                    {selectedTool === "convert_raw_data" || selectedTool === "run_msdial_annotation"
                      ? m.meta_drw_run_async()
                      : m.meta_drw_run_tool()}
                  </Button>
                </div>
                {toolOutput && (
                  <pre className="max-h-48 overflow-auto rounded-lg border border-border-variant bg-background p-2.5 font-mono text-xs text-subtext">
                    {toolOutput}
                  </pre>
                )}
              </div>
            </details>

            {jobs.length > 0 && (() => {
              const queuedOrder = new Map<string, number>();
              jobs
                .filter((j) => j.status === "queued")
                .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
                .forEach((j, idx) => queuedOrder.set(j.id, idx + 1));
              const statusLabel = (job: MetabolomicsJobRecord): string => {
                if (job.status === "queued") {
                  const pos = queuedOrder.get(job.id);
                  return pos ? m.meta_drw_job_queued_pos({ pos }) : m.meta_drw_job_queued();
                }
                if (job.status === "running") return m.meta_drw_job_running();
                if (job.status === "completed") return m.meta_drw_job_completed();
                if (job.status === "failed") return m.meta_drw_job_failed();
                if (job.status === "cancelled") return m.meta_drw_job_cancelled();
                if (job.status === "interrupted") return m.meta_drw_job_interrupted();
                return job.status;
              };
              return (
              <section className="flex flex-col gap-2 border-t border-divider-faint pt-4">
                <div className="text-xs font-semibold text-text">{m.meta_drw_jobs_title({ count: jobs.length })}</div>
                <div className="space-y-2">
                  {jobs.slice(0, 8).map((job) => {
                    const active = job.status === "running" || job.status === "queued";
                    return (
                      <div
                        key={job.id}
                        className="rounded-xl border border-border-variant bg-surface/60 p-2.5 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-text">{job.toolName}</span>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${
                              job.status === "running"
                                ? "bg-accent-blue-subtle text-primary"
                                : job.status === "queued"
                                  ? "bg-background text-subtext"
                                  : job.status === "completed"
                                    ? "bg-accent-green-subtle text-accent-green"
                                    : job.status === "failed"
                                      ? "bg-accent-red-subtle text-accent-red"
                                      : "bg-accent-amber-subtle text-accent-amber"
                            }`}
                          >
                            {statusLabel(job)}
                          </span>
                        </div>
                        {job.phase && (
                          <div className="mt-1 text-subtext">
                            {m.meta_drw_job_phase({ phase: job.phase })}
                            {job.currentItem ? m.meta_drw_job_current({ item: job.currentItem }) : ""}
                          </div>
                        )}
                        {job.message && <div className="mt-0.5 text-muted">{job.message}</div>}
                        {active && onCancelJob && (
                          <div className="mt-2 flex justify-end">
                            <Button size="small" onClick={() => void onCancelJob(job.id)}>
                              <Square size={11} />
                              {job.status === "queued" ? m.meta_drw_job_cancel_queued() : m.meta_drw_job_stop_tree()}
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
              );
            })()}

            {renderArchiveSection()}
          </div>
        ) : activeTab === "reviews" ? (
          <MetabolomicsReviewPanel projectId={selectedProjectId} hasSession={hasSession} onApprovedOrChanged={onRefresh} />
        ) : activeTab === "artifacts" ? (
          <div
            className={
              selectedArtifact || externalArtifact ? "flex flex-col gap-4" : "flex min-h-0 flex-1 flex-col gap-4"
            }
          >
            {renderArchiveSection()}
            {externalArtifact && (
              <div className="flex flex-col gap-3 rounded-xl border border-primary/40 bg-surface/50 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-text">{externalArtifact.name}</div>
                    <div className="truncate font-mono text-xs text-muted" title={externalArtifact.path}>
                      {externalArtifact.path}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <a
                      href={externalArtifact.rawUrl}
                      download={externalArtifact.name}
                      className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-background px-2 py-1 text-xs font-medium text-text no-underline hover:border-primary"
                    >
                      <Download size={12} aria-hidden="true" />
                      {m.meta_drw_download()}
                    </a>
                    {onClearExternalArtifact && (
                      <button
                        type="button"
                        onClick={onClearExternalArtifact}
                        title={m.meta_drw_close_ext_aria()}
                        aria-label={m.meta_drw_close_ext_aria()}
                        className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-subtext hover:bg-background hover:text-text"
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
                {externalArtifact.loading && (
                  <div className="flex items-center gap-2 py-3 text-xs text-subtext">
                    <Spinner />
                    <span>{m.meta_drw_reading_file()}</span>
                  </div>
                )}
                {externalArtifact.error && (
                  <p className="m-0 text-xs text-accent-red">{externalArtifact.error}</p>
                )}
                {!externalArtifact.loading && !externalArtifact.error && externalArtifact.kind === "image" && (
                  <div className="flex justify-center rounded-xl border border-border-variant bg-background p-2">
                    <img
                      src={externalArtifact.rawUrl}
                      alt={externalArtifact.name}
                      className="max-h-96 max-w-full rounded-lg object-contain"
                    />
                  </div>
                )}
                {!externalArtifact.loading && !externalArtifact.error && externalArtifact.kind === "pdf" && (
                  <iframe
                    src={externalArtifact.rawUrl}
                    title={externalArtifact.name}
                    className="h-96 w-full rounded-xl border border-border-variant bg-white"
                  />
                )}
                {!externalArtifact.loading && !externalArtifact.error && externalArtifact.kind === "markdown" && (
                  <MetabolomicsArtifactMarkdown
                    text={externalArtifact.text || ""}
                    projectId={selectedProjectId}
                    basePath={externalArtifact.path}
                    artifacts={combinedArtifacts}
                    onSelectArtifact={(item) => {
                      onClearExternalArtifact?.();
                      onSelectArtifact(item);
                      onPreviewOffsetChange(0);
                    }}
                  />
                )}
                {!externalArtifact.loading && !externalArtifact.error && externalArtifact.kind === "text" && (
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border-variant bg-background p-3 font-mono text-xs text-text">
                    {externalArtifact.text || ""}
                  </pre>
                )}
              </div>
            )}
            {combinedArtifacts.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-14 text-center text-xs text-subtext">
                <Database size={28} className="text-muted" aria-hidden="true" />
                <p className="m-0 mt-2">{m.meta_drw_artifacts_empty()}</p>
              </div>
            ) : (() => {
              const allArtifacts = combinedArtifacts;
              const categoryCounts: Record<ArtifactCategory, number> = {
                all: allArtifacts.length,
                report: 0,
                figure: 0,
                table: 0,
                other: 0,
              };
              for (const item of allArtifacts) {
                categoryCounts[classifyArtifact(item)] += 1;
              }
              const q = artifactQuery.trim().toLowerCase();
              const filteredArtifacts = allArtifacts.filter((item) => {
                if (artifactCategory !== "all" && classifyArtifact(item) !== artifactCategory) return false;
                if (q && !item.name.toLowerCase().includes(q) && !item.path.toLowerCase().includes(q)) return false;
                return true;
              });
              const groupMap = new Map<
                string,
                { key: string; label: string; order: number; items: { item: MetabolomicsArtifactItem; subPath: string }[] }
              >();
              for (const item of filteredArtifacts) {
                const info = artifactGroupInfo(item);
                let group = groupMap.get(info.key);
                if (!group) {
                  group = { key: info.key, label: info.label, order: info.order, items: [] };
                  groupMap.set(info.key, group);
                }
                group.items.push({ item, subPath: info.subPath });
              }
              const groups = Array.from(groupMap.values()).sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
              const forceOpen = Boolean(q) || artifactCategory !== "all";
              const hasActivePreview = Boolean(selectedArtifact || externalArtifact);

              return (
                <>
                  <div className="flex shrink-0 flex-col gap-2">
                    <div className="relative flex items-center">
                      <Search size={13} className="pointer-events-none absolute left-2.5 text-muted" aria-hidden="true" />
                      <input
                        type="search"
                        value={artifactQuery}
                        onChange={(e) => setArtifactQuery(e.target.value)}
                        placeholder={m.meta_drw_search_ph()}
                        aria-label={m.meta_drw_search_aria()}
                        className="w-full rounded-xl border border-border-variant bg-surface py-1.5 pl-8 pr-7 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
                      />
                      {artifactQuery && (
                        <button
                          type="button"
                          onClick={() => setArtifactQuery("")}
                          aria-label={m.meta_drw_clear_search_aria()}
                          className="absolute right-2 cursor-pointer rounded p-0.5 text-muted hover:text-text"
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label={m.meta_drw_cat_filter_aria()}>
                        {ARTIFACT_CATEGORY_LABELS.map((cat) => {
                          const active = artifactCategory === cat.id;
                          const count = categoryCounts[cat.id];
                          if (cat.id !== "all" && count === 0) return null;
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => setArtifactCategory(cat.id)}
                              aria-pressed={active}
                              className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                                active
                                  ? "border-primary bg-primary-subtle font-medium text-text"
                                  : "border-border-variant bg-surface/50 text-subtext hover:border-border-strong hover:text-text"
                              }`}
                            >
                              <span>{cat.label}</span>
                              <span className="tabular-nums text-muted">{count}</span>
                            </button>
                          );
                        })}
                      </div>
                      {selectedProjectId && (
                        <Button
                          size="small"
                          variant="default"
                          disabled={bundleBusy}
                          onClick={async () => {
                            if (!selectedProjectId || bundleBusy) return;
                            setBundleBusy(true);
                            setBundleNotice(null);
                            try {
                              const res = await runMetabolomicsTool(selectedProjectId, "export_delivery_bundle", {});
                              const artifacts = res.artifacts as Record<string, unknown> | undefined;
                              const zipPath = typeof artifacts?.delivery_zip === "string" ? artifacts.delivery_zip : undefined;
                              setBundleNotice({
                                kind: "ok",
                                text: typeof res.message === "string" ? res.message : m.meta_drw_bundle_ok(),
                                path: zipPath,
                              });
                              onRefresh();
                            } catch (cause) {
                              setBundleNotice({
                                kind: "err",
                                text: cause instanceof Error ? cause.message : m.meta_drw_bundle_err(),
                              });
                            } finally {
                              setBundleBusy(false);
                            }
                          }}
                        >
                          {bundleBusy ? m.meta_drw_bundle_busy() : m.meta_drw_bundle_btn()}
                        </Button>
                      )}
                    </div>
                    {bundleNotice && (
                      <div
                        className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
                          bundleNotice.kind === "ok"
                            ? "bg-accent-green-subtle text-accent-green"
                            : "bg-accent-red-subtle text-accent-red"
                        }`}
                      >
                        <span>{bundleNotice.text}</span>
                        {bundleNotice.kind === "ok" && bundleNotice.path && selectedProjectId && (
                          <a
                            href={metabolomicsArtifactFileUrl(selectedProjectId, bundleNotice.path)}
                            download
                            className="font-medium underline"
                          >
                            {m.meta_drw_download_zip()}
                          </a>
                        )}
                      </div>
                    )}
                  </div>

                  {groups.length === 0 ? (
                    <p className="m-0 py-6 text-center text-xs text-muted">{m.meta_drw_artifacts_nomatch()}</p>
                  ) : (
                    <div
                      className={
                        hasActivePreview
                          ? "max-h-72 space-y-2 overflow-y-auto pr-0.5"
                          : "min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5"
                      }
                    >
                      {groups.map((group) => {
                        const defaultOpen = Boolean(ARTIFACT_GROUP_META[group.key]?.defaultOpen);
                        const isOpen = forceOpen ? true : (groupOpenOverrides[group.key] ?? defaultOpen);
                        return (
                          <section
                            key={group.key}
                            className="overflow-hidden rounded-xl border border-border-variant bg-surface/40"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setGroupOpenOverrides((prev) => ({
                                  ...prev,
                                  [group.key]: !isOpen,
                                }))
                              }
                              aria-expanded={isOpen}
                              className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-text hover:bg-surface/80"
                            >
                              <span className="inline-flex min-w-0 items-center gap-1.5">
                                {isOpen ? (
                                  <ChevronDown size={13} className="shrink-0 text-subtext" aria-hidden="true" />
                                ) : (
                                  <ChevronRight size={13} className="shrink-0 text-subtext" aria-hidden="true" />
                                )}
                                <span className="truncate">{group.label}</span>
                              </span>
                              <span className="shrink-0 rounded-full bg-background px-1.5 py-0.5 text-xs tabular-nums text-subtext">
                                {group.items.length}
                              </span>
                            </button>
                            {isOpen && (
                              <div className="divide-y divide-divider-faint border-t border-divider-faint bg-background/60">
                                {group.items.map(({ item, subPath }) => {
                                  const active = selectedArtifact?.id === item.id;
                                  const cat = classifyArtifact(item);
                                  const Icon =
                                    cat === "figure"
                                      ? ImageIcon
                                      : cat === "report"
                                        ? FileText
                                        : cat === "table"
                                          ? FileSpreadsheet
                                          : Layers;
                                  const iconTone =
                                    cat === "report"
                                      ? "text-primary"
                                      : cat === "figure"
                                        ? "text-accent-green"
                                        : cat === "table"
                                          ? "text-subtext"
                                          : "text-muted";
                                  return (
                                    <button
                                      key={item.id}
                                      type="button"
                                      onClick={() => {
                                        onClearExternalArtifact?.();
                                        onSelectArtifact(item);
                                        onPreviewOffsetChange(0);
                                      }}
                                      title={item.path}
                                      className={`flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                                        active
                                          ? "bg-primary-subtle text-text"
                                          : "text-subtext hover:bg-surface/70 hover:text-text"
                                      }`}
                                    >
                                      <Icon size={13} className={`shrink-0 ${iconTone}`} aria-hidden="true" />
                                      <div className="min-w-0 flex-1">
                                        <div className="truncate font-medium text-text">{item.name}</div>
                                        {subPath && <div className="truncate text-muted">{subPath}</div>}
                                      </div>
                                      <span className="shrink-0 tabular-nums text-muted">{formatBytes(item.size)}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </section>
                        );
                      })}
                    </div>
                  )}

                  {selectedArtifact && (
                    <div className="flex flex-col gap-3 border-t border-divider-faint pt-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-text">{selectedArtifact.name}</div>
                          <div className="truncate font-mono text-xs text-muted" title={selectedArtifact.path}>
                            {selectedArtifact.path}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <a
                            href={metabolomicsItemFileUrl(selectedProjectId, selectedArtifact.path)}
                            download={selectedArtifact.name}
                            className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1 text-xs font-medium text-text no-underline hover:border-primary"
                          >
                            <Download size={12} aria-hidden="true" />
                            {m.meta_drw_download()}
                          </a>
                          {onClearArtifact && (
                            <button
                              type="button"
                              onClick={onClearArtifact}
                              title={m.meta_drw_collapse_preview_aria()}
                              aria-label={m.meta_drw_collapse_preview_aria()}
                              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-subtext hover:bg-surface hover:text-text"
                            >
                              <X size={13} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                      {artifactPreviewLoading && (
                        <div className="flex items-center gap-2 py-4 text-xs text-subtext">
                          <Spinner />
                          <span>{m.meta_drw_loading_preview()}</span>
                        </div>
                      )}
                      {Boolean(artifactPreviewError) && (
                        <p className="m-0 text-xs text-accent-red">
                          {artifactPreviewError instanceof Error ? artifactPreviewError.message : m.meta_drw_preview_err()}
                        </p>
                      )}
                      {artifactPreview && (
                        <ArtifactPreviewBody
                          preview={artifactPreview}
                          projectId={selectedProjectId}
                          offset={previewOffset}
                          onOffsetChange={onPreviewOffsetChange}
                          currentArtifact={selectedArtifact}
                          allArtifacts={allArtifacts}
                          onSelectArtifact={(item) => {
                            onClearExternalArtifact?.();
                            onSelectArtifact(item);
                            onPreviewOffsetChange(0);
                          }}
                        />
                      )}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        ) : (
          <div className="flex flex-col gap-3 text-xs">
            {isDesktopLocal && localManifest && (
              <>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-text">
                      <Cpu size={13} className="text-primary" aria-hidden="true" />
                      {m.meta_drw_env_host_title({ host: localManifest.hostname })}
                    </div>
                    {onRescanLocal && (
                      <Button size="small" onClick={onRescanLocal}>
                        {m.meta_drw_rescan()}
                      </Button>
                    )}
                  </div>
                  <p className="m-0 mt-1 text-subtext">
                    {m.meta_drw_env_hw_summary({
                      os: localManifest.hardware.os,
                      arch: localManifest.hardware.arch,
                      cores: localManifest.hardware.cpuCores,
                    })}
                    {localManifest.hardware.totalMemoryBytes
                      ? m.meta_drw_env_mem({
                          total: formatBytes(localManifest.hardware.totalMemoryBytes),
                          avail: formatBytes(localManifest.hardware.availableMemoryBytes ?? 0),
                        })
                      : ""}
                  </p>
                  <div className="mt-2 space-y-1">
                    {localManifest.hardware.volumes.map((v) => {
                      const low = v.availableBytes < 10 * 1024 * 1024 * 1024;
                      return (
                        <div key={v.mountPoint} className="flex items-center justify-between text-xs">
                          <span className="truncate font-mono text-subtext">{v.mountPoint}</span>
                          <span className={low ? "font-medium text-accent-amber" : "text-text"}>
                            {m.meta_drw_env_disk_free({
                              avail: formatBytes(v.availableBytes),
                              total: formatBytes(v.totalBytes),
                            })}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">{m.meta_drw_env_sw_title()}</div>
                  <div className="mt-2 space-y-2.5">
                    {localManifest.software
                      .filter((sw) =>
                        sw.id === "msconvert" ||
                        sw.id === "msdial" ||
                        sw.id === "dotnet" ||
                        sw.id === "python" ||
                        sw.id === "rscript"
                      )
                      .map((sw) => {
                        const editable = sw.id !== "dotnet";
                        return (
                          <div key={sw.id} className="rounded-lg border border-border-variant bg-background p-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-text">
                                {sw.name}
                                {sw.version ? ` (${sw.version})` : ""}
                              </span>
                              <span
                                className={`rounded-full px-1.5 py-0.5 text-xs ${
                                  sw.ready
                                    ? "bg-accent-green-subtle text-accent-green"
                                    : "bg-accent-amber-subtle text-accent-amber"
                                }`}
                              >
                                {sw.ready ? m.meta_drw_env_sw_ready({ source: sw.source }) : sw.id === "dotnet" || sw.id === "rscript" ? m.meta_drw_env_sw_opt() : m.meta_drw_env_sw_missing()}
                              </span>
                            </div>
                            <p className="m-0 mt-1 text-muted">{sw.hint}</p>
                            {sw.path && (
                              <div className="mt-1 truncate font-mono text-subtext" title={sw.path}>
                                {sw.path}
                              </div>
                            )}
                            {editable && onSaveSoftwarePath && (
                              <div className="mt-1.5 flex items-center gap-1.5">
                                <input
                                  value={swEdits[sw.id] ?? sw.path ?? ""}
                                  onChange={(e) =>
                                    setSwEdits((prev) => ({ ...prev, [sw.id]: e.target.value }))
                                  }
                                  placeholder={
                                    sw.id === "python"
                                      ? m.meta_drw_env_sw_ph_py()
                                      : sw.id === "msdial"
                                        ? m.meta_drw_env_sw_ph_msdial()
                                        : m.meta_drw_env_sw_ph_other({ id: sw.id })
                                  }
                                  className="min-w-0 flex-1 rounded-lg border border-border-variant bg-surface px-2 py-1 font-mono text-xs text-text focus:border-primary focus:outline-none"
                                />
                                {onPickSoftwareFolder && (
                                  <Button size="small" onClick={() => void onPickSoftwareFolder(sw.id)}>
                                    {m.meta_drw_pick_folder()}
                                  </Button>
                                )}
                                <Button
                                  size="small"
                                  onClick={() =>
                                    void onSaveSoftwarePath(sw.id, (swEdits[sw.id] ?? "").trim() || null)
                                  }
                                >
                                  {m.meta_drw_save()}
                                </Button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                  </div>
                </div>

                {localManifest.database && (
                  <div
                    className={`rounded-xl border p-3 ${
                      localManifest.database.mspReady
                        ? "border-border-variant bg-surface/50"
                        : "border-accent-amber-border bg-accent-amber-subtle/40"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-text">{m.meta_drw_env_msp_title()}</span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-xs ${
                          localManifest.database.mspReady
                            ? "bg-accent-green-subtle text-accent-green"
                            : "bg-accent-amber-subtle text-accent-amber"
                        }`}
                      >
                        {m.meta_drw_env_msp_count({
                          present: localManifest.database.presentMspCount,
                          required: localManifest.database.requiredMspCount,
                        })}
                      </span>
                    </div>
                    {!localManifest.database.mspReady && (
                      <p className="m-0 mt-1.5 rounded-lg bg-accent-amber-subtle px-2.5 py-1.5 text-xs text-text">
                        {m.meta_drw_env_msp_note_pre()}<code>METABOLOMICS_DATABASE_DIR</code>).
                      </p>
                    )}
                    {localManifest.database.path && (
                      <div className="mt-1 truncate font-mono text-subtext" title={localManifest.database.path}>
                        {localManifest.database.path} ({localManifest.database.source})
                      </div>
                    )}
                    <div className="mt-2 space-y-1">
                      {localManifest.database.mspFiles.map((file) => (
                        <div key={file.name} className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-mono text-subtext" title={file.name}>
                            {file.name}
                          </span>
                          <span className={file.present ? "text-accent-green" : "text-accent-amber"}>
                            {file.present ? formatBytes(file.sizeBytes ?? 0) : m.meta_drw_env_msp_file_missing()}
                          </span>
                        </div>
                      ))}
                    </div>
                    {onSaveDatabaseDir && (
                      <div className="mt-2 flex items-center gap-1.5">
                        <input
                          value={dbDirDraft ?? localManifest.database.path ?? ""}
                          onChange={(e) => setDbDirDraft(e.target.value)}
                          placeholder={m.meta_drw_env_msp_ph()}
                          className="min-w-0 flex-1 rounded-lg border border-border-variant bg-background px-2 py-1 font-mono text-xs text-text focus:border-primary focus:outline-none"
                        />
                        {onPickDatabaseDir && (
                          <Button size="small" onClick={() => void onPickDatabaseDir()}>
                            {m.meta_drw_pick_folder()}
                          </Button>
                        )}
                        <Button
                          size="small"
                          onClick={() => {
                            const nextVal = (dbDirDraft ?? "").trim() || null;
                            setDbDirDraft(null);
                            void onSaveDatabaseDir(nextVal);
                          }}
                        >
                          {m.meta_drw_save()}
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text">{m.meta_drw_env_roots_title()}</span>
                    {onPickRootFolder && (
                      <Button size="small" onClick={() => void onPickRootFolder()}>
                        {m.meta_drw_env_roots_pick()}
                      </Button>
                    )}
                  </div>
                  {onAddRoot && (
                    <div className="mt-2 flex gap-1.5">
                      <input
                        value={rootDraft}
                        onChange={(e) => setRootDraft(e.target.value)}
                        placeholder={m.meta_drw_env_roots_ph()}
                        className="min-w-0 flex-1 rounded-lg border border-border-variant bg-background px-2 py-1 font-mono text-xs text-text focus:border-primary focus:outline-none"
                      />
                      <Button
                        size="small"
                        disabled={!rootDraft.trim()}
                        onClick={() => {
                          const v = rootDraft.trim();
                          setRootDraft("");
                          void onAddRoot(v);
                        }}
                      >
                        {m.meta_drw_add()}
                      </Button>
                    </div>
                  )}
                  {localManifest.authorizedRoots.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {localManifest.authorizedRoots.map((root) => (
                        <div key={root.id} className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-mono text-subtext" title={root.path}>
                            {root.label} ({root.path})
                          </span>
                          {onRemoveRoot && (
                            <button
                              type="button"
                              onClick={() => void onRemoveRoot(root.id)}
                              className="cursor-pointer text-muted hover:text-accent-red"
                              aria-label={m.meta_drw_env_roots_rm_aria({ label: root.label })}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {localManifest.discoveredDatasets.length > 0 && (
                    <div className="mt-2 space-y-1.5 border-t border-border-variant pt-2">
                      <div className="text-xs font-medium text-subtext">
                        {m.meta_drw_discovered_title({ count: localManifest.discoveredDatasets.length })}
                      </div>
                      {localManifest.discoveredDatasets.map((ds) => (
                        <div
                          key={ds.path}
                          className="flex items-center justify-between gap-2 rounded-lg border border-border-variant bg-background p-2"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium text-text">{ds.name}</div>
                            <div className="truncate text-muted">
                              raw:{ds.rawCount} · mzML:{ds.mzmlCount} · {formatBytes(ds.totalBytes)}
                              {!ds.spaceSufficient ? m.meta_drw_env_low_space() : ""}
                            </div>
                          </div>
                          {onMountDiscoveredDataset && (
                            <Button
                              size="small"
                              disabled={creatingProject}
                              onClick={() => void onMountDiscoveredDataset(ds.path, ds.name)}
                            >
                              {selectedProjectId ? m.meta_drw_mount_btn() : m.meta_drw_new_and_mount()}
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {!env ? (
              <div className="flex items-center gap-2 py-6 text-subtext">
                <Spinner />
                <span>{m.meta_drw_env_probing()}</span>
              </div>
            ) : (
              <>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">{m.meta_drw_env_mode_title()}</div>
                  <p className="m-0 mt-1 text-subtext">
                    {m.meta_drw_env_arch_line({
                      arch: env.architecture,
                      note: env.isX86_64 ? m.meta_drw_env_arch_ok() : m.meta_drw_env_arch_warn(),
                    })}
                  </p>
                  <p className="m-0 mt-0.5 text-muted">
                    Python {env.python.version} · {env.python.scientificDeps ? m.meta_drw_env_py_ok() : m.meta_drw_env_py_miss()}
                  </p>
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">{m.meta_drw_env_conv_title()}</div>
                  <p className="m-0 mt-1 text-subtext">{m.meta_drw_env_conv_local({ state: env.converters.msconvertLocalReady ? m.meta_drw_env_state_ready() : m.meta_drw_env_state_unconf() })}</p>
                  <p className="m-0 mt-0.5 text-subtext">{m.meta_drw_env_conv_thermo({ state: env.converters.thermoNativeReady ? m.meta_drw_env_state_ready() : m.meta_drw_env_state_undet() })}</p>
                  <p className="m-0 mt-0.5 text-subtext">{m.meta_drw_env_conv_wine({ state: env.converters.pwizWineContainerImage ? m.meta_drw_env_state_avail() : m.meta_drw_env_state_not_ready() })}</p>
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">{m.meta_drw_env_msdial_title()}</div>
                  <p className="m-0 mt-1 text-subtext">ConsoleApp: {env.msdial.ready ? m.meta_drw_env_state_ready() : m.meta_drw_env_msdial_undet()}</p>
                  <p className="m-0 mt-0.5 text-subtext">{m.meta_drw_env_msdial_lib({ state: env.msdial.mspLibrariesReady ? m.meta_drw_env_msdial_lib_ok() : m.meta_drw_env_msdial_lib_miss() })}</p>
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">{m.meta_drw_env_pathway_title()}</div>
                  <p className="m-0 mt-1 text-subtext">
                    MetaboAnalystR: {env.pathway.metaboAnalystRReady ? `${m.meta_drw_env_state_ready()}${env.pathway.metaboAnalystRVersion ? ` (${env.pathway.metaboAnalystRVersion})` : ""}` : m.meta_drw_env_pathway_miss()}
                    {env.pathway.rVersion ? ` · R ${env.pathway.rVersion}` : ""}
                  </p>
                  <p className="m-0 mt-0.5 text-subtext">{m.meta_drw_env_pathway_hsa({ state: env.pathway.hsaLibraryReady ? m.meta_drw_env_pathway_hsa_ok() : m.meta_drw_env_pathway_hsa_miss() })}</p>
                  {env.pathway.metaboAnalystRVersionWarning && (
                    <p className="m-0 mt-1 text-accent-amber">{env.pathway.metaboAnalystRVersionWarning}</p>
                  )}
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3 text-subtext">
                  <HardDrive size={13} className="mb-1 inline-block text-primary" aria-hidden="true" /> {m.meta_drw_env_tools_dir({ dir: env.paths.databaseRoot || env.paths.projectRoot || m.meta_drw_env_tools_unloc() })}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

function ArtifactPreviewBody({
  preview,
  projectId,
  offset,
  onOffsetChange,
  currentArtifact,
  allArtifacts = [],
  onSelectArtifact,
}: {
  preview: MetabolomicsArtifactPreview;
  projectId: string;
  offset: number;
  onOffsetChange: (next: number) => void;
  currentArtifact?: MetabolomicsArtifactItem;
  allArtifacts?: MetabolomicsArtifactItem[];
  onSelectArtifact?: (item: MetabolomicsArtifactItem) => void;
}) {
  if (preview.kind === "table") {
    return (
      <div className="flex flex-col gap-2.5">
        <div className="max-h-88 overflow-auto rounded-xl border border-border-variant">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 bg-surface text-subtext">
              <tr>
                {preview.columns.map((col, idx) => (
                  <th key={idx} className="whitespace-nowrap border-b border-border-variant px-2 py-1.5 font-medium">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-divider-faint">
              {preview.rows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-surface/40">
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} className="max-w-44 truncate whitespace-nowrap px-2 py-1.5 text-text" title={cell}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between text-xs text-subtext">
          <span>
            {m.meta_drw_tbl_range({ start: preview.rows.length ? offset + 1 : 0, end: offset + preview.rows.length })}
          </span>
          <div className="flex gap-1.5">
            <Button size="small" variant="default" disabled={offset === 0} onClick={() => onOffsetChange(Math.max(0, offset - 50))}>
              {m.meta_rev_prev_page()}
            </Button>
            <Button size="small" variant="default" disabled={!preview.hasMore} onClick={() => onOffsetChange(offset + 50)}>
              {m.meta_rev_next_page()}
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (preview.kind === "text") {
    if (preview.format !== "markdown") {
      return (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border-variant bg-surface p-3 font-mono text-xs text-text">
          {preview.text}
        </pre>
      );
    }
    return (
      <MetabolomicsArtifactMarkdown
        text={preview.text}
        projectId={projectId}
        basePath={currentArtifact?.path}
        artifacts={allArtifacts}
        onSelectArtifact={onSelectArtifact}
        truncated={preview.truncated}
      />
    );
  }
  if (preview.kind === "image") {
    return (
      <div className="flex justify-center rounded-xl border border-border-variant bg-surface p-3">
        <img
          src={metabolomicsItemFileUrl(projectId, preview.path)}
          alt={preview.name}
          className="max-h-88 max-w-full rounded-lg object-contain"
        />
      </div>
    );
  }
  if (preview.path.toLowerCase().endsWith(".pdf")) {
    return (
      <iframe
        src={metabolomicsItemFileUrl(projectId, preview.path)}
        title={preview.path}
        className="h-96 w-full rounded-xl border border-border-variant bg-white"
      />
    );
  }
  return <p className="m-0 text-xs text-subtext">{preview.message}</p>;
}
