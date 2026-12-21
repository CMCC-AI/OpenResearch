import { useState, type FormEvent } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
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
import { Button, Spinner } from "../components/ui";
import { MetabolomicsReviewPanel } from "./MetabolomicsReviewPanel";
import type { MetabolomicsDrawerTab } from "./metabolomicsCatalog";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

type ArtifactCategory = "all" | "report" | "figure" | "table" | "other";

const ARTIFACT_CATEGORY_LABELS: { id: ArtifactCategory; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "report", label: "报告" },
  { id: "figure", label: "图表" },
  { id: "table", label: "表格" },
  { id: "other", label: "其他" },
];

const ARTIFACT_GROUP_META: Record<string, { label: string; order: number; defaultOpen?: boolean }> = {
  report: { label: "报告与总结", order: 1, defaultOpen: true },
  supplemental: { label: "补充分析", order: 2, defaultOpen: true },
  figures: { label: "发表级科研图表", order: 3, defaultOpen: true },
  delivery: { label: "科研交付打包", order: 4, defaultOpen: true },
  pathway: { label: "通路富集", order: 5 },
  pathway_mapping: { label: "KEGG 通路映射", order: 6 },
  differential: { label: "差异分析", order: 7 },
  qc: { label: "质控 QC", order: 8 },
  metabolite_summary: { label: "代谢物汇总", order: 9 },
  environmental_screening: { label: "环境筛查", order: 10 },
  exposome_integration: { label: "暴露-代谢关联与 AOP", order: 11 },
  mechanism_review: { label: "机制知识审核", order: 12 },
  mechanism: { label: "机制分析", order: 13 },
  metadata: { label: "样本分组", order: 14 },
  msdial: { label: "MS-DIAL 注释", order: 15 },
  msconvert: { label: "格式转码", order: 16 },
};

function classifyArtifact(item: MetabolomicsArtifactItem): Exclude<ArtifactCategory, "all"> {
  const ext = item.extension.toLowerCase();
  if (ext === ".md" || ext === ".pdf") return "report";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".svg" || ext === ".webp") return "figure";
  if (ext === ".csv" || ext === ".tsv" || ext === ".xlsx") return "table";
  return "other";
}

function artifactGroupInfo(item: MetabolomicsArtifactItem): { key: string; label: string; order: number; subPath: string } {
  const parts = item.path.replaceAll("\\", "/").split("/").filter(Boolean);
  const start = parts[0] === "outputs" ? 1 : 0;
  const key = parts.length > start + 1 ? parts[start] : "_root";
  const meta = ARTIFACT_GROUP_META[key];
  const subParts = parts.slice(start + (key === "_root" ? 0 : 1), -1);
  return {
    key,
    label: meta?.label ?? (key === "_root" ? "其他产物" : key),
    order: meta?.order ?? 99,
    subPath: subParts.join("/"),
  };
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".svg", ".webp"]);

function resolveRelativeArtifactPath(baseFilePath: string, rawTarget: string): string | null {
  const cleaned = rawTarget.trim().split("#")[0]?.split("?")[0] ?? "";
  if (!cleaned || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return null;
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

function artifactDir(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

function artifactStem(path: string): string {
  const base = path.replaceAll("\\", "/").split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

function collectRelatedCharts(
  currentArtifact: MetabolomicsArtifactItem,
  markdownText: string,
  allArtifacts: MetabolomicsArtifactItem[],
): MetabolomicsArtifactItem[] {
  const images = allArtifacts.filter((item) => IMAGE_EXTENSIONS.has(item.extension.toLowerCase()));
  if (images.length === 0) return [];
  const dir = artifactDir(currentArtifact.path);
  const sameDir = images.filter((item) => artifactDir(item.path) === dir);
  const groupKey = artifactGroupInfo(currentArtifact).key;
  const pool =
    sameDir.length > 0
      ? sameDir
      : groupKey === "report"
        ? images.filter((item) => {
            const gk = artifactGroupInfo(item).key;
            return gk === "supplemental" || gk === "qc" || gk === "pathway" || gk === "differential";
          })
        : [];
  if (pool.length === 0) return [];

  const extRank = (ext: string) => {
    const e = ext.toLowerCase();
    return e === ".png" ? 0 : e === ".jpg" || e === ".jpeg" ? 1 : e === ".webp" ? 2 : 3;
  };
  const deduped = new Map<string, MetabolomicsArtifactItem>();
  for (const item of pool) {
    const key = `${artifactDir(item.path)}/${artifactStem(item.path)}`;
    const prev = deduped.get(key);
    if (!prev || extRank(item.extension) < extRank(prev.extension)) {
      deduped.set(key, item);
    }
  }
  const mdLower = markdownText.toLowerCase();
  const hasInlineImage = (item: MetabolomicsArtifactItem) => {
    const nameLower = item.name.toLowerCase();
    return new RegExp(`!\\[[^\\]]*\\]\\([^)]*${nameLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(mdLower);
  };
  return Array.from(deduped.values())
    .filter((item) => !hasInlineImage(item))
    .slice(0, 6);
}

function MetabolomicsMarkdownPreview({
  text,
  projectId,
  basePath,
  artifacts,
  onSelectArtifact,
}: {
  text: string;
  projectId: string;
  basePath?: string;
  artifacts?: MetabolomicsArtifactItem[];
  onSelectArtifact?: (item: MetabolomicsArtifactItem) => void;
}) {
  const resolveUrl = (raw?: string): string | null => {
    if (!raw) return null;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (!basePath) return null;
    const rel = resolveRelativeArtifactPath(basePath, raw);
    if (!rel) return null;
    return metabolomicsArtifactFileUrl(projectId, rel);
  };
  const resolveArtifact = (raw?: string): MetabolomicsArtifactItem | null => {
    if (!raw || !basePath || !artifacts?.length) return null;
    const rel = resolveRelativeArtifactPath(basePath, raw);
    if (!rel) return null;
    const norm = rel.toLowerCase();
    return artifacts.find((a) => a.path.replaceAll("\\", "/").toLowerCase() === norm) ?? null;
  };
  return (
    <article className="md min-w-0 max-h-128 overflow-y-auto rounded-xl border border-border-variant bg-background p-4 text-xs leading-relaxed text-text wrap-anywhere [&_h1]:mt-0 [&_h1]:mb-2.5 [&_h1]:border-b [&_h1]:border-border-variant [&_h1]:pb-1.5 [&_h1]:text-base [&_h1]:font-semibold [&_h1]:text-text [&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:border-b [&_h2]:border-divider-faint [&_h2]:pb-1 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-text [&_h3]:mt-3 [&_h3]:mb-1.5 [&_h3]:text-xs [&_h3]:font-semibold [&_h3]:text-text [&_p]:my-2 [&_strong]:font-semibold [&_strong]:text-text [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:ps-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:ps-5 [&_li::marker]:text-primary [&_code]:rounded [&_code]:border [&_code]:border-border-variant [&_code]:bg-surface [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs [&_code]:text-primary [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border-variant [&_pre]:bg-surface [&_pre]:p-2.5 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:text-text [&_pre_code]:border-0 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-inherit [&_blockquote]:my-2 [&_blockquote]:rounded-r-lg [&_blockquote]:border-s-2 [&_blockquote]:border-primary/50 [&_blockquote]:bg-surface/60 [&_blockquote]:px-3 [&_blockquote]:py-1.5 [&_blockquote]:text-subtext [&_table]:my-2.5 [&_table]:block [&_table]:w-full [&_table]:overflow-x-auto [&_table]:border-collapse [&_table]:rounded-lg [&_table]:border [&_table]:border-border-variant [&_thead_th]:border-b [&_thead_th]:border-border-variant [&_thead_th]:bg-surface [&_thead_th]:px-2.5 [&_thead_th]:py-1.5 [&_thead_th]:text-left [&_thead_th]:font-medium [&_thead_th]:whitespace-nowrap [&_thead_th]:text-text [&_tbody_td]:border-b [&_tbody_td]:border-divider-faint [&_tbody_td]:px-2.5 [&_tbody_td]:py-1.5 [&_tbody_td]:text-text [&_tbody_tr:last-child_td]:border-b-0 [&_tbody_tr:hover_td]:bg-surface/60 [&_hr]:my-3 [&_hr]:border-divider-faint">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ src, alt }) => {
            const url = resolveUrl(typeof src === "string" ? src : undefined);
            if (!url) return alt ? <span className="text-muted">[{alt}]</span> : null;
            return (
              <figure className="my-3 rounded-xl border border-border-variant bg-surface/40 p-2">
                <a href={url} target="_blank" rel="noopener noreferrer" className="block">
                  <img src={url} alt={alt ?? ""} loading="lazy" className="mx-auto max-h-96 max-w-full rounded-lg object-contain" />
                </a>
                {alt && <figcaption className="mt-1.5 text-center text-xs text-subtext">{alt}</figcaption>}
              </figure>
            );
          },
          a: ({ href, children }) => {
            const raw = typeof href === "string" ? href : "";
            const matched = resolveArtifact(raw);
            if (matched && onSelectArtifact) {
              return (
                <button
                  type="button"
                  onClick={() => onSelectArtifact(matched)}
                  className="cursor-pointer border-0 bg-transparent p-0 font-inherit text-primary underline hover:opacity-80"
                >
                  {children}
                </button>
              );
            }
            const url = raw.startsWith("#") ? raw : resolveUrl(raw);
            if (!url) return <span>{children}</span>;
            return (
              <a
                href={url}
                {...(raw.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}
                className="text-primary underline hover:opacity-80"
              >
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </Markdown>
    </article>
  );
}

function StageBadge({ status }: { status: "completed" | "running" | "failed" | "needs_review" | "pending" }) {
  if (status === "completed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
        <CheckCircle2 size={11} aria-hidden="true" />
        完成
      </span>
    );
  }
  if (status === "running") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-blue-subtle px-2 py-0.5 text-xs font-medium text-primary">
        <Spinner />
        运行中
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-red-subtle px-2 py-0.5 text-xs font-medium text-accent-red">
        <ShieldAlert size={11} aria-hidden="true" />
        失败/中断
      </span>
    );
  }
  if (status === "needs_review") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-amber-subtle px-2 py-0.5 text-xs font-medium text-accent-amber">
        <ShieldAlert size={11} aria-hidden="true" />
        待审
      </span>
    );
  }
  return <span className="inline-flex items-center rounded-full bg-surface px-2 py-0.5 text-xs text-muted">待运行</span>;
}

export function MetabolomicsDrawer({
  activeTab,
  onSelectTab,
  onClose,
  onRefresh,
  selectedProjectId,
  workspace,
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
  const [artifactQuery, setArtifactQuery] = useState("");
  const [artifactCategory, setArtifactCategory] = useState<ArtifactCategory>("all");
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Record<string, boolean>>({});
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleNotice, setBundleNotice] = useState<{ kind: "ok" | "err"; text: string; path?: string } | null>(null);
  const runningJobsCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
  const drawerTabs: { id: MetabolomicsDrawerTab; label: string; count?: number; warn?: boolean }[] = [
    { id: "data", label: "数据与工具", count: runningJobsCount || workspace?.mounts.length || undefined },
    { id: "reviews", label: "科研审核", count: pendingReviewsCount || undefined, warn: pendingReviewsCount > 0 },
    { id: "artifacts", label: "产物", count: workspace?.artifacts.length || undefined },
    { id: "env", label: "环境" },
  ];

  const mspMissing = Boolean(isDesktopLocal && localManifest?.database && !localManifest.database.mspReady);

  const renderArchiveSection = () => {
    if (!isDesktopLocal || !onArchiveSummary) return null;
    return (
      <section className="flex flex-col gap-2 rounded-xl border border-border-variant bg-surface/50 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="text-subtext">不上传原始数据，仅将轻量摘要与报告归档到云端历史：</span>
          <Button size="small" disabled={archivingSummary || !selectedProjectId} onClick={() => void onArchiveSummary()}>
            <CloudUpload size={12} />
            {archivingSummary ? "归档中…" : "归档到云端"}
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
              {archiveFeedback.archivedAt ? `（${archiveFeedback.archivedAt}）` : ""}
            </span>
            {archiveFeedback.ok && historyHref && (
              <a
                href={historyHref}
                className="font-medium text-primary underline hover:opacity-80"
              >
                查看云端历史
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
        <h3 className="m-0 text-xs font-semibold text-text">挂载质谱数据目录（不经 HTTP 拷贝大文件）</h3>
        <p className="m-0 mt-1 text-xs leading-relaxed text-subtext">
          优先挂载 <code>.mzML</code> 或 <code>MS-DIAL</code> 导出表；支持 Thermo <code>.raw</code>（Linux 快路径）、
          Agilent <code>.d</code>、SCIEX <code>.wiff</code>、Shimadzu <code>.lcd</code>（按批次 Wine 转码）。
        </p>
      </div>
      <form onSubmit={onMount} className="flex flex-col gap-2">
        <label htmlFor="metabolomics-mount-path" className="sr-only">质谱数据目录路径</label>
        <div className="flex items-center gap-1.5">
          <input
            id="metabolomics-mount-path"
            value={mountPath}
            onChange={(e) => onMountPathChange(e.target.value)}
            placeholder="/data/cohort_mzml 或 D:\\Data\\mzML"
            className="min-w-0 flex-1 rounded-xl border border-border-variant bg-surface px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
          />
          {onPickMountFolder && (
            <Button type="button" size="small" disabled={scanning} onClick={() => void onPickMountFolder()}>
              选目录
            </Button>
          )}
        </div>
        <label htmlFor="metabolomics-mount-label" className="sr-only">显示别名</label>
        <input
          id="metabolomics-mount-label"
          value={mountLabel}
          onChange={(e) => onMountLabelChange(e.target.value)}
          placeholder="显示别名（可选，例如：暴露队列正离子）"
          className="rounded-xl border border-border-variant bg-surface px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
        />
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="small" variant="default" disabled={scanning || !mountPath.trim()} onClick={onScan}>
            扫描预览
          </Button>
          <Button type="submit" size="small" variant="primary" disabled={scanning || creatingProject || !mountPath.trim()}>
            <FolderPlus size={13} />
            {selectedProjectId ? "扫描并挂载" : "新建项目并挂载"}
          </Button>
        </div>
      </form>

      {scanPreview && (
        <div className="rounded-xl border border-accent-blue-border bg-accent-blue-subtle p-3 text-xs">
          <div className="font-semibold text-text">预扫描：{scanPreview.recommendedLabel}</div>
          <p className="m-0 mt-1 text-subtext">
            原始：{scanPreview.counts.raw} · mzML：{scanPreview.counts.mzml} · MS-DIAL：{scanPreview.counts.msdialArtifacts} ·
            不支持：{scanPreview.counts.unsupported}
          </p>
        </div>
      )}

      {selectedProjectId && (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-subtext">已挂载目录（{workspace?.mounts.length ?? 0}）</div>
          {(!workspace || workspace.mounts.length === 0) ? (
            <p className="m-0 text-xs text-muted">暂无挂载目录。</p>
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
                  title="卸载目录"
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
      aria-label="代谢组学侧边面板"
      className={`flex min-h-0 w-full shrink-0 flex-col border-s border-border-variant bg-background transition-[width] duration-150 ${
        expanded ? "md:w-[min(86vw,960px)]" : "md:w-108 lg:w-120"
      }`}
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border-variant px-4">
        <div className="flex items-center gap-1" role="tablist" aria-label="侧栏切换">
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
            title={expanded ? "还原标准侧栏宽度" : "加宽侧栏以便审核或预览"}
            aria-label={expanded ? "还原侧栏宽度" : "切换宽屏侧栏"}
            className="hidden h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-subtext hover:bg-surface hover:text-text md:inline-flex"
          >
            {expanded ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={onRefresh}
            title="刷新工作区状态"
            aria-label="刷新工作区状态"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-subtext hover:bg-surface hover:text-text"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="收起侧栏"
            aria-label="收起侧栏"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-subtext hover:bg-surface hover:text-text"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {!selectedProjectId && activeTab === "data" ? (
          <div className="flex flex-col gap-5">
            <div className="rounded-xl border border-border-variant bg-surface/60 p-3.5 text-xs">
              <div className="font-semibold text-text">尚未选择或新建代谢组学研究项目</div>
              <p className="m-0 mt-1 leading-relaxed text-subtext">
                可直接选择本地质谱数据目录并自动创建轻量分析工作区（只读挂载，不拷贝大文件），或先新建空白项目。
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {isDesktopLocal && onOpenLocalFolder && (
                  <Button size="small" variant="primary" disabled={creatingProject} onClick={onOpenLocalFolder}>
                    <FolderPlus size={13} />
                    新建工作区并选择目录挂载
                  </Button>
                )}
                {onCreateProject && (
                  <Button size="small" disabled={creatingProject} onClick={onCreateProject}>
                    新建空白分析项目
                  </Button>
                )}
              </div>
            </div>

            {mspMissing && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs">
                <span className="text-text">
                  MSP 谱库未就绪（{localManifest!.database!.presentMspCount}/{localManifest!.database!.requiredMspCount}），请绑定含 4 个官方 .msp 文件的目录。
                </span>
                <div className="flex gap-1.5">
                  {onPickDatabaseDir && (
                    <Button size="small" variant="primary" onClick={() => void onPickDatabaseDir()}>
                      选择 MSP 谱库目录
                    </Button>
                  )}
                  <Button size="small" onClick={() => onSelectTab("env")}>
                    前往环境配置
                  </Button>
                </div>
              </div>
            )}

            {renderMountSection()}

            {isDesktopLocal && localManifest && localManifest.discoveredDatasets.length > 0 && onMountDiscoveredDataset && (
              <section className="flex flex-col gap-2 border-t border-divider-faint pt-4 text-xs">
                <div className="font-semibold text-text">
                  自动识别样本批次（{localManifest.discoveredDatasets.length}）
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
                      新建并挂载
                    </Button>
                  </div>
                ))}
              </section>
            )}
          </div>
        ) : !selectedProjectId && activeTab !== "env" ? (
          <div className="flex flex-col items-center gap-3 py-8 text-center text-xs text-subtext">
            <p className="m-0">请先选择或新建一个代谢组学研究项目。</p>
            <div className="flex flex-wrap justify-center gap-2">
              {isDesktopLocal && onOpenLocalFolder && (
                <Button size="small" variant="primary" disabled={creatingProject} onClick={onOpenLocalFolder}>
                  <FolderPlus size={13} />
                  新建工作区并选择目录挂载
                </Button>
              )}
              {onCreateProject && (
                <Button size="small" disabled={creatingProject} onClick={onCreateProject}>
                  新建空白分析项目
                </Button>
              )}
            </div>
          </div>
        ) : activeTab === "data" ? (
          <div className="flex flex-col gap-5">
            {mspMissing && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs">
                <span className="text-text">
                  MSP 谱库未就绪（{localManifest!.database!.presentMspCount}/{localManifest!.database!.requiredMspCount}），请绑定含 4 个官方 .msp 文件的目录。
                </span>
                <div className="flex gap-1.5">
                  {onPickDatabaseDir && (
                    <Button size="small" variant="primary" onClick={() => void onPickDatabaseDir()}>
                      选择 MSP 谱库目录
                    </Button>
                  )}
                  <Button size="small" onClick={() => onSelectTab("env")}>
                    前往环境配置
                  </Button>
                </div>
              </div>
            )}

            <section className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-text">分析管线进度</div>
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
                确定性生信工具直跑控制台（{tools.length || 17} 工具）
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
                      ? "后台异步执行"
                      : "执行工具"}
                  </Button>
                </div>
                {toolOutput && (
                  <pre className="max-h-48 overflow-auto rounded-lg border border-border-variant bg-background p-2.5 font-mono text-xs text-subtext">
                    {toolOutput}
                  </pre>
                )}
              </div>
            </details>

            {jobs.length > 0 && (
              <section className="flex flex-col gap-2 border-t border-divider-faint pt-4">
                <div className="text-xs font-semibold text-text">后台异步任务（{jobs.length}）</div>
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
                            className={`rounded-full px-2 py-0.5 text-xs ${
                              active
                                ? "bg-accent-blue-subtle text-primary"
                                : job.status === "completed"
                                  ? "bg-accent-green-subtle text-accent-green"
                                  : "bg-accent-amber-subtle text-accent-amber"
                            }`}
                          >
                            {job.status}
                          </span>
                        </div>
                        {job.phase && (
                          <div className="mt-1 text-subtext">
                            阶段：{job.phase}
                            {job.currentItem ? ` · 当前样本：${job.currentItem}` : ""}
                          </div>
                        )}
                        {job.message && <div className="mt-0.5 text-muted">{job.message}</div>}
                        {active && onCancelJob && (
                          <div className="mt-2 flex justify-end">
                            <Button size="small" onClick={() => void onCancelJob(job.id)}>
                              <Square size={11} />
                              停止任务树
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {renderArchiveSection()}
          </div>
        ) : activeTab === "reviews" ? (
          <MetabolomicsReviewPanel projectId={selectedProjectId} hasSession={hasSession} onApprovedOrChanged={onRefresh} />
        ) : activeTab === "artifacts" ? (
          <div className="flex flex-col gap-4">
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
                      下载
                    </a>
                    {onClearExternalArtifact && (
                      <button
                        type="button"
                        onClick={onClearExternalArtifact}
                        title="关闭外部文件预览"
                        aria-label="关闭外部文件预览"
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
                    <span>正在读取文件内容…</span>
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
                  <MetabolomicsMarkdownPreview
                    text={externalArtifact.text || ""}
                    projectId={selectedProjectId}
                    basePath={externalArtifact.path}
                    artifacts={workspace?.artifacts}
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
            {(!workspace || workspace.artifacts.length === 0) ? (
              <div className="flex flex-col items-center justify-center py-14 text-center text-xs text-subtext">
                <Database size={28} className="text-muted" aria-hidden="true" />
                <p className="m-0 mt-2">尚未生成分析产物或报告。</p>
              </div>
            ) : (() => {
              const allArtifacts = workspace.artifacts;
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
                  <div className="flex flex-col gap-2">
                    <div className="relative flex items-center">
                      <Search size={13} className="pointer-events-none absolute left-2.5 text-muted" aria-hidden="true" />
                      <input
                        type="search"
                        value={artifactQuery}
                        onChange={(e) => setArtifactQuery(e.target.value)}
                        placeholder="搜索文件名或目录…"
                        aria-label="搜索分析产物"
                        className="w-full rounded-xl border border-border-variant bg-surface py-1.5 pl-8 pr-7 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
                      />
                      {artifactQuery && (
                        <button
                          type="button"
                          onClick={() => setArtifactQuery("")}
                          aria-label="清空搜索"
                          className="absolute right-2 cursor-pointer rounded p-0.5 text-muted hover:text-text"
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label="产物类型筛选">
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
                                text: typeof res.message === "string" ? res.message : "科研交付包已生成。",
                                path: zipPath,
                              });
                              onRefresh();
                            } catch (cause) {
                              setBundleNotice({
                                kind: "err",
                                text: cause instanceof Error ? cause.message : "生成交付包失败",
                              });
                            } finally {
                              setBundleBusy(false);
                            }
                          }}
                        >
                          {bundleBusy ? "打包中…" : "生成交付包 (ZIP)"}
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
                            下载 ZIP
                          </a>
                        )}
                      </div>
                    )}
                  </div>

                  {groups.length === 0 ? (
                    <p className="m-0 py-6 text-center text-xs text-muted">未找到匹配的产物文件。</p>
                  ) : (
                    <div className={`${hasActivePreview ? "max-h-72" : "max-h-128"} space-y-2 overflow-y-auto pr-0.5`}>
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
                            href={metabolomicsArtifactFileUrl(selectedProjectId, selectedArtifact.path)}
                            download={selectedArtifact.name}
                            className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1 text-xs font-medium text-text no-underline hover:border-primary"
                          >
                            <Download size={12} aria-hidden="true" />
                            下载
                          </a>
                          {onClearArtifact && (
                            <button
                              type="button"
                              onClick={onClearArtifact}
                              title="收起预览"
                              aria-label="收起预览"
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
                          <span>正在加载预览…</span>
                        </div>
                      )}
                      {Boolean(artifactPreviewError) && (
                        <p className="m-0 text-xs text-accent-red">
                          {artifactPreviewError instanceof Error ? artifactPreviewError.message : "无法预览该文件"}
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
                      本机算力与磁盘资源（{localManifest.hostname}）
                    </div>
                    {onRescanLocal && (
                      <Button size="small" onClick={onRescanLocal}>
                        重新扫描
                      </Button>
                    )}
                  </div>
                  <p className="m-0 mt-1 text-subtext">
                    {localManifest.hardware.os}/{localManifest.hardware.arch} · {localManifest.hardware.cpuCores} 核 CPU
                    {localManifest.hardware.totalMemoryBytes
                      ? ` · 内存 ${formatBytes(localManifest.hardware.totalMemoryBytes)}（可用 ${formatBytes(localManifest.hardware.availableMemoryBytes ?? 0)}）`
                      : ""}
                  </p>
                  <div className="mt-2 space-y-1">
                    {localManifest.hardware.volumes.map((v) => {
                      const low = v.availableBytes < 10 * 1024 * 1024 * 1024;
                      return (
                        <div key={v.mountPoint} className="flex items-center justify-between text-xs">
                          <span className="truncate font-mono text-subtext">{v.mountPoint}</span>
                          <span className={low ? "font-medium text-accent-amber" : "text-text"}>
                            可用 {formatBytes(v.availableBytes)} / {formatBytes(v.totalBytes)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">Windows / 本机专业软件与运行时发现</div>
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
                                {sw.ready ? `已就绪 (${sw.source})` : sw.id === "dotnet" || sw.id === "rscript" ? "待配置/可选" : "未就绪"}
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
                                      ? "指定独立 venv 目录或 python.exe"
                                      : sw.id === "msdial"
                                        ? "指定 MSDIALCUI.exe 或解压目录"
                                        : `指定 ${sw.id} 安装目录或可执行文件`
                                  }
                                  className="min-w-0 flex-1 rounded-lg border border-border-variant bg-surface px-2 py-1 font-mono text-xs text-text focus:border-primary focus:outline-none"
                                />
                                {onPickSoftwareFolder && (
                                  <Button size="small" onClick={() => void onPickSoftwareFolder(sw.id)}>
                                    选目录
                                  </Button>
                                )}
                                <Button
                                  size="small"
                                  onClick={() =>
                                    void onSaveSoftwarePath(sw.id, (swEdits[sw.id] ?? "").trim() || null)
                                  }
                                >
                                  保存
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
                      <span className="font-semibold text-text">MSP 谱库与参考库目录</span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-xs ${
                          localManifest.database.mspReady
                            ? "bg-accent-green-subtle text-accent-green"
                            : "bg-accent-amber-subtle text-accent-amber"
                        }`}
                      >
                        {localManifest.database.presentMspCount}/{localManifest.database.requiredMspCount} MSP 就绪
                      </span>
                    </div>
                    {!localManifest.database.mspReady && (
                      <p className="m-0 mt-1.5 rounded-lg bg-accent-amber-subtle px-2.5 py-1.5 text-xs text-text">
                        安装包默认不含大型 .msp 谱库文件；请点击下方「选目录」绑定含 4 个官方 .msp 文件的谱库目录（或配置用户级环境变量 <code>METABOLOMICS_DATABASE_DIR</code>）。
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
                            {file.present ? formatBytes(file.sizeBytes ?? 0) : "缺失"}
                          </span>
                        </div>
                      ))}
                    </div>
                    {onSaveDatabaseDir && (
                      <div className="mt-2 flex items-center gap-1.5">
                        <input
                          value={dbDirDraft ?? localManifest.database.path ?? ""}
                          onChange={(e) => setDbDirDraft(e.target.value)}
                          placeholder="输入或选择含 4 个官方 .msp 的谱库目录"
                          className="min-w-0 flex-1 rounded-lg border border-border-variant bg-background px-2 py-1 font-mono text-xs text-text focus:border-primary focus:outline-none"
                        />
                        {onPickDatabaseDir && (
                          <Button size="small" onClick={() => void onPickDatabaseDir()}>
                            选目录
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
                          保存
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text">授权数据根目录与发现批次</span>
                    {onPickRootFolder && (
                      <Button size="small" onClick={() => void onPickRootFolder()}>
                        选择目录授权
                      </Button>
                    )}
                  </div>
                  {onAddRoot && (
                    <div className="mt-2 flex gap-1.5">
                      <input
                        value={rootDraft}
                        onChange={(e) => setRootDraft(e.target.value)}
                        placeholder="输入 D:\\MassSpecData 添加自动扫描根目录"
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
                        添加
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
                              aria-label={`移除授权目录 ${root.label}`}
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
                        自动识别样本批次（{localManifest.discoveredDatasets.length}）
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
                              {!ds.spaceSufficient ? " · 磁盘空间紧张" : ""}
                            </div>
                          </div>
                          {onMountDiscoveredDataset && (
                            <Button
                              size="small"
                              disabled={creatingProject}
                              onClick={() => void onMountDiscoveredDataset(ds.path, ds.name)}
                            >
                              {selectedProjectId ? "挂载" : "新建并挂载"}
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
                <span>探测代谢组学引擎环境中…</span>
              </div>
            ) : (
              <>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">宿主机与执行模式</div>
                  <p className="m-0 mt-1 text-subtext">
                    架构：{env.architecture}（{env.isX86_64 ? "原生 x86_64 就绪" : "非 x86_64，MS-DIAL/Wine 建议由 x86_64 Linux 节点运行"}）
                  </p>
                  <p className="m-0 mt-0.5 text-muted">
                    Python {env.python.version} · {env.python.scientificDeps ? "科学依赖已就绪" : "缺少依赖"}
                  </p>
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">原始格式转码双后端</div>
                  <p className="m-0 mt-1 text-subtext">原生 msconvert：{env.converters.msconvertLocalReady ? "就绪" : "未配置"}</p>
                  <p className="m-0 mt-0.5 text-subtext">ThermoRawFileParser：{env.converters.thermoNativeReady ? "就绪" : "未检测到"}</p>
                  <p className="m-0 mt-0.5 text-subtext">Wine pwiz 容器：{env.converters.pwizWineContainerImage ? "按需可用" : "未就绪"}</p>
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">MS-DIAL 与谱库</div>
                  <p className="m-0 mt-1 text-subtext">ConsoleApp：{env.msdial.ready ? "就绪" : "未检测到（可从导出矩阵起点开始）"}</p>
                  <p className="m-0 mt-0.5 text-subtext">MSP 谱库：{env.msdial.mspLibrariesReady ? "已挂载" : "未找到全量 MSP 库"}</p>
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3">
                  <div className="font-semibold text-text">MetaboAnalystR 通路分析</div>
                  <p className="m-0 mt-1 text-subtext">
                    MetaboAnalystR：{env.pathway.metaboAnalystRReady ? `就绪${env.pathway.metaboAnalystRVersion ? ` (${env.pathway.metaboAnalystRVersion})` : ""}` : "未安装"}
                    {env.pathway.rVersion ? ` · R ${env.pathway.rVersion}` : ""}
                  </p>
                  <p className="m-0 mt-0.5 text-subtext">本地 hsa 库：{env.pathway.hsaLibraryReady ? "已内置" : "缺失"}</p>
                  {env.pathway.metaboAnalystRVersionWarning && (
                    <p className="m-0 mt-1 text-accent-amber">{env.pathway.metaboAnalystRVersionWarning}</p>
                  )}
                </div>
                <div className="rounded-xl border border-border-variant bg-surface/50 p-3 text-subtext">
                  <HardDrive size={13} className="mb-1 inline-block text-primary" aria-hidden="true" /> 工具目录：{env.paths.databaseRoot || env.paths.projectRoot || "未定位"}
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
            第 {preview.rows.length ? offset + 1 : 0}–{offset + preview.rows.length} 行
          </span>
          <div className="flex gap-1.5">
            <Button size="small" variant="default" disabled={offset === 0} onClick={() => onOffsetChange(Math.max(0, offset - 50))}>
              上一页
            </Button>
            <Button size="small" variant="default" disabled={!preview.hasMore} onClick={() => onOffsetChange(offset + 50)}>
              下一页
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
    const relatedCharts = currentArtifact
      ? collectRelatedCharts(currentArtifact, preview.text, allArtifacts)
      : [];
    return (
      <div className="flex flex-col gap-3">
        <MetabolomicsMarkdownPreview
          text={preview.text}
          projectId={projectId}
          basePath={currentArtifact?.path}
          artifacts={allArtifacts}
          onSelectArtifact={onSelectArtifact}
        />
        {relatedCharts.length > 0 && (
          <section className="flex flex-col gap-2 rounded-xl border border-border-variant bg-surface/40 p-3">
            <div className="text-xs font-semibold text-text">关联图表（{relatedCharts.length}）</div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {relatedCharts.map((chart) => {
                const url = metabolomicsArtifactFileUrl(projectId, chart.path);
                return (
                  <figure
                    key={chart.id}
                    className="m-0 flex flex-col gap-1.5 overflow-hidden rounded-lg border border-border-variant bg-background p-2"
                  >
                    <a href={url} target="_blank" rel="noopener noreferrer" className="flex justify-center">
                      <img
                        src={url}
                        alt={chart.name}
                        loading="lazy"
                        className="max-h-52 max-w-full rounded object-contain"
                      />
                    </a>
                    <figcaption className="flex items-center justify-between gap-2 text-xs text-subtext">
                      <span className="truncate" title={chart.path}>
                        {chart.name}
                      </span>
                      {onSelectArtifact && (
                        <button
                          type="button"
                          onClick={() => onSelectArtifact(chart)}
                          className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-xs text-primary underline hover:opacity-80"
                        >
                          查看
                        </button>
                      )}
                    </figcaption>
                  </figure>
                );
              })}
            </div>
          </section>
        )}
      </div>
    );
  }
  if (preview.kind === "image") {
    return (
      <div className="flex justify-center rounded-xl border border-border-variant bg-surface p-3">
        <img
          src={metabolomicsArtifactFileUrl(projectId, preview.path)}
          alt={preview.name}
          className="max-h-88 max-w-full rounded-lg object-contain"
        />
      </div>
    );
  }
  if (preview.path.toLowerCase().endsWith(".pdf")) {
    return (
      <iframe
        src={metabolomicsArtifactFileUrl(projectId, preview.path)}
        title={preview.path}
        className="h-96 w-full rounded-xl border border-border-variant bg-white"
      />
    );
  }
  return <p className="m-0 text-xs text-subtext">{preview.message}</p>;
}
