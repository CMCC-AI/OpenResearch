import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  BellPlus,
  BookOpen,
  BookmarkPlus,
  Calendar,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Database,
  ExternalLink,
  Filter,
  FolderPlus,
  GitBranch,
  Globe,
  Languages,
  List,
  MessageSquarePlus,
  Network,
  Plus,
  Quote,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
} from "lucide-react";
import {
  buildPaperGraph,
  createWorkflow,
  discoverPapers,
  fetchPaperQuickSummary,
  getDeepLiteratureStatus,
  getDiscoverLlmSettings,
  isQuickChatProject,
  listProjects,
  streamDiscoverPapers,
  type BuildGraphResponse,
  type DiscoveryScope,
  type LiteratureHit,
  type LiteratureSource,
  type QuickSummaryResponse,
} from "../api";
import { DiscoverBriefPanel } from "../components/DiscoverBriefPanel";
import { DiscoverEmptyRadar } from "../components/DiscoverEmptyRadar";
import { LitSourceLogo, LIT_SOURCE_NAME, paperUrl } from "../components/LitSourceLogo";
import { MathText } from "../components/MathText";
import { PaperCompareModal } from "../components/PaperCompareModal";
import { PaperGraphView } from "../components/PaperGraphView";
import { PaperSnowballPanel } from "../components/PaperSnowballPanel";
import { stageComposerDraft } from "../composerStash";
import { literatureSources, externalLiteratureSources } from "../literatureSources";
import { pendingMaterials, prepareMaterialAttachments } from "../materialUploads";
import { getWorkspaceGeneration } from "../queries/client";
import { useOptionalAuthSession } from "./AuthSession";
import { deepLiteratureUrl } from "./LiteraturePage";
import { PlatformFrame } from "./ProductNav";
import {
  briefToMarkdownFile,
  buildBriefFollowUpPrompt,
  buildComparePrompt,
  buildDeepReadPrompt,
  buildTopicRadarWorkflow,
  classifyPaperType,
  detectDisambiguationOptions,
  detectTopVenueBadge,
  formatBibtex,
  formatGbt7714,
  paperSelectionKey,
  paperToMarkdownFile,
  type PaperCategoryKind,
} from "./discoverWorkflows";

const sources: { id: LiteratureSource | "all"; label: string }[] = [
  { id: "all", label: "全部渠道" },
  ...literatureSources.map(({ id, name }) => ({ id, label: name })),
];

const scopes: { id: DiscoveryScope; label: string }[] = [
  { id: "all", label: "全学科" },
  { id: "ai", label: "AI / 计算机" },
  { id: "biomed", label: "生物医学" },
  { id: "engineering", label: "工程与系统" },
];

type SortMode = "relevance" | "recency" | "citations" | "votes";
type TimeWindow = "all" | "1y" | "3y";
type ViewMode = "list" | "graph";

interface SourceRuntimeState {
  status: "loading" | "ok" | "error" | "disabled";
  count: number;
  cached?: boolean;
  error?: string;
}

function mergeRetryPapers(
  existing: LiteratureHit[],
  incoming: LiteratureHit[],
  retriedSource: LiteratureSource,
): LiteratureHit[] {
  const seenIds = new Set<string>();
  const seenDois = new Set<string>();
  const merged = existing.map((item) => {
    seenIds.add(`${item.source}:${item.id.toLowerCase()}`);
    if (item.doi) seenDois.add(item.doi.toLowerCase());
    return item;
  });

  for (const hit of incoming) {
    const key = `${hit.source}:${hit.id.toLowerCase()}`;
    if (seenIds.has(key)) continue;
    const doiKey = hit.doi?.toLowerCase();
    if (doiKey && seenDois.has(doiKey)) {
      const targetIdx = merged.findIndex((p) => p.doi?.toLowerCase() === doiKey);
      if (targetIdx !== -1) {
        const target = merged[targetIdx];
        const alsoIn = target.alsoIn ? [...target.alsoIn] : [];
        if (target.source !== retriedSource && !alsoIn.includes(retriedSource)) {
          alsoIn.push(retriedSource);
        }
        merged[targetIdx] = {
          ...target,
          alsoIn,
          oaUrl: target.oaUrl ?? hit.oaUrl,
          tldr: target.tldr ?? hit.tldr,
          githubRepo: target.githubRepo ?? hit.githubRepo,
          authors: target.authors?.length ? target.authors : hit.authors,
          venue: target.venue ?? hit.venue,
          openalexId: target.openalexId ?? hit.openalexId,
          references: target.references?.length ? target.references : hit.references,
          citations:
            target.citations !== undefined || hit.citations !== undefined
              ? Math.max(target.citations ?? 0, hit.citations ?? 0)
              : undefined,
          votes:
            target.votes !== undefined || hit.votes !== undefined
              ? Math.max(target.votes ?? 0, hit.votes ?? 0)
              : undefined,
        };
        continue;
      }
    }
    seenIds.add(key);
    if (doiKey) seenDois.add(doiKey);
    merged.push(hit);
  }
  return merged;
}

function DatabaseIntroductions() {
  return (
    <section aria-labelledby="database-introduction-title" className="mt-8">
      <h2 id="database-introduction-title" className="product-page-section-title m-0">学术数据源</h2>
      <div className="mt-4 grid grid-cols-3 gap-4 max-lg:grid-cols-2 max-sm:grid-cols-1">
        {literatureSources.map(({ id, name, description, url }) => (
          <article key={id} aria-label={`${name} 数据源介绍`} className="min-w-0 rounded-xl border border-border-variant bg-background p-5">
            <LitSourceLogo source={id} size={28} />
            <h3 className="product-page-card-title mt-4 mb-2">{name}</h3>
            <p className="product-page-copy m-0 text-subtext">{description}</p>
            <a href={url} target="_blank" rel="noopener noreferrer" className="mt-4 inline-flex items-center gap-1 text-sm text-primary no-underline">
              访问官网<ExternalLink size={13} />
            </a>
          </article>
        ))}
        {externalLiteratureSources.map(({ id, name, description, url }) => (
          <article key={id} aria-label={`${name} 数据源介绍`} className="min-w-0 rounded-xl border border-border-variant bg-background p-5">
            <Database size={28} className="text-primary" aria-hidden="true" />
            <h3 className="product-page-card-title mt-4 mb-2">{name}</h3>
            <p className="product-page-copy m-0 text-subtext">{description}</p>
            <a href={url} target="_blank" rel="noopener noreferrer" className="mt-4 inline-flex items-center gap-1 text-sm text-primary no-underline">
              官网检索<ExternalLink size={13} />
            </a>
          </article>
        ))}
      </div>
    </section>
  );
}

function PaperCard({
  paper,
  paperIndex,
  highlighted,
  selected = false,
  savingToProject = false,
  onToggleSelect,
  onSaveToProject,
  onDeepRead,
}: {
  paper: LiteratureHit;
  paperIndex: number;
  highlighted: boolean;
  selected?: boolean;
  savingToProject?: boolean;
  onToggleSelect?: () => void;
  onSaveToProject?: () => void;
  onDeepRead?: () => void;
}) {
  const [abstractExpanded, setAbstractExpanded] = useState(false);
  const [snowballOpen, setSnowballOpen] = useState(false);
  const [summaryData, setSummaryData] = useState<QuickSummaryResponse | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [showZhAbstract, setShowZhAbstract] = useState(true);
  const [citeOpen, setCiteOpen] = useState(false);
  const [copiedCite, setCopiedCite] = useState<"bib" | "gbt" | null>(null);
  const abstractId = useId();
  const href = paperUrl(paper.source, paper.id);
  const topVenue = detectTopVenueBadge(paper.venue);
  const paperKind = classifyPaperType(paper);

  const copyCitation = async (mode: "bib" | "gbt") => {
    const text = mode === "bib" ? formatBibtex(paper) : formatGbt7714(paper);
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopiedCite(mode);
    window.setTimeout(() => setCopiedCite(null), 1800);
  };

  const toggleQuickSummary = async () => {
    if (summaryData) {
      setShowZhAbstract((v) => !v);
      return;
    }
    if (summaryLoading) return;
    setSummaryLoading(true);
    setSummaryError(null);
    try {
      const res = await fetchPaperQuickSummary({
        title: paper.title,
        abstractText: paper.abstract,
        tldr: paper.tldr,
      });
      setSummaryData(res);
      setShowZhAbstract(true);
    } catch (err: unknown) {
      setSummaryError(err instanceof Error ? err.message : "中文速读生成失败");
    } finally {
      setSummaryLoading(false);
    }
  };

  const authorsLabel =
    paper.authors && paper.authors.length > 0
      ? paper.authors.length > 3
        ? `${paper.authors.slice(0, 3).join(", ")} 等`
        : paper.authors.join(", ")
      : null;

  const hasZhAbstract = Boolean(summaryData?.configured && summaryData.zhAbstract);

  return (
    <article
      id={`paper-card-${paperIndex}`}
      className={`rounded-xl border bg-background p-5 transition-shadow hover:shadow-card ${
        highlighted ? "border-primary ring-2 ring-primary" : "border-border-variant"
      }`}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded bg-primary-subtle px-1.5 py-0.5 text-xs font-medium text-primary">
            [{paperIndex + 1}]
          </span>
          <span className="inline-flex items-center gap-2 text-xs font-medium text-subtext">
            <LitSourceLogo source={paper.source} decorative />
            {LIT_SOURCE_NAME[paper.source]}
          </span>
          {paper.alsoIn?.map((extraSource) => (
            <span key={extraSource} className="inline-flex items-center gap-1 rounded-full border border-border-variant bg-surface px-2 py-0.5 text-xs text-subtext">
              <LitSourceLogo source={extraSource} size={12} decorative />
              + {LIT_SOURCE_NAME[extraSource]}
            </span>
          ))}
          {topVenue && (
            <span className="rounded-full bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
              {topVenue}
            </span>
          )}
          {paperKind !== "method" && (
            <span className="rounded-full bg-accent-blue-subtle px-2 py-0.5 text-xs font-medium text-accent-blue">
              {paperKind === "survey" ? "综述 Survey" : "基准 Benchmark"}
            </span>
          )}
        </div>
        <span className="text-xs text-muted">{paper.id}</span>
      </div>

      <h3 className="product-page-card-title m-0">
        <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-start gap-1.5 text-text no-underline hover:text-primary hover:underline">
          <MathText text={paper.title} />
          <ExternalLink size={14} className="mt-1 shrink-0 text-muted" aria-hidden="true" />
        </a>
      </h3>

      {(authorsLabel || paper.venue || (paper.topics && paper.topics.length > 0)) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
          {authorsLabel && <span className="text-subtext">{authorsLabel}</span>}
          {authorsLabel && paper.venue && <span>·</span>}
          {paper.venue && <span>{paper.venue}</span>}
          {paper.topics?.slice(0, 3).map((topic) => (
            <span key={topic} className="rounded-md bg-surface px-2 py-0.5 text-xs text-subtext">
              {topic}
            </span>
          ))}
        </div>
      )}

      {summaryData?.configured && (summaryData.zhTldr || (summaryData.tags && summaryData.tags.length > 0)) && (
        <div className="mt-3 rounded-lg border border-border-variant bg-primary-subtle px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-primary">中文速读</span>
            {summaryData.zhTldr && <span className="text-text">{summaryData.zhTldr}</span>}
          </div>
          {summaryData.tags && summaryData.tags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {summaryData.tags.map((tag) => (
                <span key={tag} className="rounded bg-background px-2 py-0.5 text-subtext">
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {summaryData && !summaryData.configured && summaryData.message && (
        <p className="mt-3 mb-0 rounded-lg bg-surface px-3 py-2 text-xs text-subtext">
          {summaryData.message}
        </p>
      )}

      {summaryError && (
        <p className="mt-3 mb-0 rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
          {summaryError}
        </p>
      )}

      {paper.tldr && (
        <p className="mt-3 mb-0 rounded-lg bg-primary-subtle px-3 py-2 text-sm text-text">
          <span className="mr-1.5 font-medium text-primary">TL;DR</span>
          <MathText text={paper.tldr} />
        </p>
      )}

      {(paper.abstract || hasZhAbstract) && (
        <>
          <p id={abstractId} className={`product-page-copy mt-3 mb-0 whitespace-pre-line break-words text-subtext${abstractExpanded ? "" : " line-clamp-3"}`}>
            {hasZhAbstract && showZhAbstract ? (
              summaryData?.zhAbstract
            ) : (
              <MathText text={paper.abstract} />
            )}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <button
              type="button"
              aria-expanded={abstractExpanded}
              aria-controls={abstractId}
              onClick={() => setAbstractExpanded((expanded) => !expanded)}
              className="inline-flex items-center gap-1 rounded-sm text-sm font-medium text-primary focus-visible:outline-2 focus-visible:outline-primary"
            >
              {abstractExpanded ? "收起摘要" : "展开完整摘要"}
              <ChevronDown size={14} className={abstractExpanded ? "rotate-180" : ""} aria-hidden="true" />
            </button>
            {hasZhAbstract && (
              <button
                type="button"
                onClick={() => setShowZhAbstract((v) => !v)}
                className="text-xs font-medium text-primary hover:underline"
              >
                {showZhAbstract ? "查看英文原文摘要" : "切换中文精简摘要"}
              </button>
            )}
          </div>
        </>
      )}

      <footer className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border-variant pt-4 text-xs text-muted">
        <div className="flex flex-wrap items-center gap-4">
          {paper.publicationDate && (
            <span className="inline-flex items-center gap-1">
              <Calendar size={13} />
              {paper.publicationDate}
            </span>
          )}
          {paper.citations !== undefined && (
            <span className="inline-flex items-center gap-1">
              <Quote size={13} />
              {paper.citations} 次引用
            </span>
          )}
          {paper.votes !== undefined && <span>{paper.votes} 社区评价</span>}
          {paper.githubRepo && (
            <a href={paper.githubRepo} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary no-underline hover:underline">
              <Code2 size={13} />
              GitHub 源码
              <ExternalLink size={11} />
            </a>
          )}
          {paper.projectUrl && (
            <a href={paper.projectUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary no-underline hover:underline">
              <Globe size={13} />
              项目主页
              <ExternalLink size={11} />
            </a>
          )}
          {paper.oaUrl && (
            <a href={paper.oaUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary no-underline hover:underline">
              <BookOpen size={13} />
              开放全文
              <ExternalLink size={11} />
            </a>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onDeepRead && (
            <button
              type="button"
              onClick={onDeepRead}
              className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary-subtle px-2.5 py-1 text-xs font-medium text-primary hover:opacity-90"
            >
              <BookOpen size={13} />
              一键精读
            </button>
          )}
          {onToggleSelect && (
            <button
              type="button"
              onClick={onToggleSelect}
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs ${
                selected
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
              }`}
            >
              {selected ? <Check size={13} /> : <Plus size={13} />}
              {selected ? "已选对比" : "加入对比"}
            </button>
          )}
          {onSaveToProject && (
            <button
              type="button"
              disabled={savingToProject}
              onClick={onSaveToProject}
              className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2.5 py-1 text-xs text-subtext hover:border-primary hover:text-primary disabled:opacity-60"
            >
              <BookmarkPlus size={13} />
              {savingToProject ? "收藏中…" : "收入项目"}
            </button>
          )}
          <div className="relative inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => setCiteOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2.5 py-1 text-xs text-subtext hover:border-primary hover:text-primary"
            >
              <Copy size={12} />
              {copiedCite ? (copiedCite === "bib" ? "已复制 BibTeX" : "已复制 GB/T") : "导出引用"}
            </button>
            {citeOpen && (
              <div className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-background px-1.5 py-0.5 text-xs shadow-hairline">
                <button
                  type="button"
                  onClick={() => void copyCitation("bib")}
                  className="rounded px-1.5 py-0.5 text-primary hover:bg-surface"
                >
                  BibTeX
                </button>
                <button
                  type="button"
                  onClick={() => void copyCitation("gbt")}
                  className="rounded px-1.5 py-0.5 text-primary hover:bg-surface"
                >
                  GB/T 7714
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={summaryLoading}
            onClick={() => void toggleQuickSummary()}
            className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2.5 py-1 text-xs text-subtext hover:border-primary hover:text-primary disabled:opacity-60"
          >
            <Languages size={13} />
            {summaryLoading ? "速读中…" : hasZhAbstract ? (showZhAbstract ? "原文摘要" : "中文摘要") : "中文速读"}
          </button>
          <button
            type="button"
            aria-expanded={snowballOpen}
            onClick={() => setSnowballOpen((open) => !open)}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs ${
              snowballOpen
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
            }`}
          >
            <GitBranch size={13} />
            引文脉络
          </button>
        </div>
      </footer>

      {snowballOpen && <PaperSnowballPanel paper={paper} />}
    </article>
  );
}

export function DiscoverPage() {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<LiteratureSource | "all">("all");
  const [scope, setScope] = useState<DiscoveryScope>("all");
  const [searchNonce, setSearchNonce] = useState(0);
  const [showDatabases, setShowDatabases] = useState(false);

  const [papers, setPapers] = useState<LiteratureHit[]>([]);
  const [sourceStates, setSourceStates] = useState<Partial<Record<LiteratureSource, SourceRuntimeState>>>({});
  const [activeSourcesOrder, setActiveSourcesOrder] = useState<LiteratureSource[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [hasCompleted, setHasCompleted] = useState(false);

  const [graphData, setGraphData] = useState<BuildGraphResponse | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [activeClusterId, setActiveClusterId] = useState<string | null>(null);
  const [highlightedPaperIndex, setHighlightedPaperIndex] = useState<number | null>(null);

  const [filterSource, setFilterSource] = useState<LiteratureSource | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>("relevance");
  const [onlyWithCode, setOnlyWithCode] = useState(false);
  const [onlyOpenAccess, setOnlyOpenAccess] = useState(false);
  const [onlyTopVenue, setOnlyTopVenue] = useState(false);
  const [paperTypeFilter, setPaperTypeFilter] = useState<"all" | PaperCategoryKind>("all");
  const [minCitations, setMinCitations] = useState<number>(0);
  const [timeWindow, setTimeWindow] = useState<TimeWindow>("all");
  const [sourcesDetailExpanded, setSourcesDetailExpanded] = useState(false);

  const retryControllers = useRef<Partial<Record<LiteratureSource, AbortController>>>({});
  const navigate = useNavigate();
  const auth = useOptionalAuthSession();
  const deepLitStatusQuery = useQuery({
    queryKey: ["deep-literature", "status"],
    queryFn: ({ signal }) => getDeepLiteratureStatus(signal),
    retry: false,
    staleTime: 120_000,
  });
  const llmSettingsQuery = useQuery({
    queryKey: ["discover-llm-settings"],
    queryFn: ({ signal }) => getDiscoverLlmSettings(signal),
    retry: 2,
    retryDelay: 2000,
  });
  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => listProjects(signal),
    retry: false,
  });

  const userProjects = useMemo(
    () =>
      (projectsQuery.data ?? [])
        .filter((project) => !isQuickChatProject(project))
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [projectsQuery.data],
  );

  const [selectedPapersMap, setSelectedPapersMap] = useState<Record<string, LiteratureHit>>({});
  const [targetProjectId, setTargetProjectId] = useState<string>("");
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [batchSaving, setBatchSaving] = useState(false);
  const [savingBrief, setSavingBrief] = useState(false);
  const [compareModalOpen, setCompareModalOpen] = useState(false);
  const [subscribingRadar, setSubscribingRadar] = useState(false);
  const [workflowNotice, setWorkflowNotice] = useState<{
    kind: "ok" | "error";
    text: string;
    projectId?: string;
    workflowsLink?: boolean;
  } | null>(null);

  const resolvedProjectId =
    targetProjectId && userProjects.some((p) => p.id === targetProjectId)
      ? targetProjectId
      : userProjects[0]?.id ?? "";

  const selectedPapers = useMemo(() => Object.values(selectedPapersMap), [selectedPapersMap]);
  const selectedKeys = useMemo(() => new Set(Object.keys(selectedPapersMap)), [selectedPapersMap]);

  const toggleSelectPaper = (paper: LiteratureHit) => {
    const key = paperSelectionKey(paper);
    setSelectedPapersMap((prev) => {
      if (prev[key]) {
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: paper };
    });
  };

  const runSearchWithQuery = (nextQuery: string, nextScope?: DiscoveryScope) => {
    const trimmed = nextQuery.trim();
    if (trimmed.length < 2) return;
    setInput(trimmed);
    setQuery(trimmed);
    if (nextScope) setScope(nextScope);
    setFilterSource(null);
    setActiveClusterId(null);
    setSearchNonce((n) => n + 1);
  };

  const handleSavePapersToProject = async (
    targetPapers: LiteratureHit[],
    singleKey?: string,
  ) => {
    if (targetPapers.length === 0) return;
    if (!resolvedProjectId) {
      setWorkflowNotice({
        kind: "error",
        text: "当前暂无可用研究项目，请先前往「科研项目」创建一个项目后再收藏文献。",
      });
      return;
    }
    const targetProject = userProjects.find((p) => p.id === resolvedProjectId);
    if (singleKey) setSavingKey(singleKey);
    else setBatchSaving(true);
    setWorkflowNotice(null);
    try {
      const files = targetPapers.map((paper) => paperToMarkdownFile(paper));
      await prepareMaterialAttachments(resolvedProjectId, pendingMaterials(files));
      setWorkflowNotice({
        kind: "ok",
        text: `已将 ${targetPapers.length} 篇论文摘要与链接收藏至项目「${targetProject?.name ?? resolvedProjectId}」材料知识库。`,
        projectId: resolvedProjectId,
      });
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "收藏到项目知识库失败",
      });
    } finally {
      setSavingKey(null);
      setBatchSaving(false);
    }
  };

  const stagePromptAndNavigate = (prompt: string) => {
    const generation = getWorkspaceGeneration();
    if (resolvedProjectId) {
      stageComposerDraft(generation, `${resolvedProjectId}:new`, prompt);
      void navigate({
        to: "/projects/$projectId",
        params: { projectId: resolvedProjectId },
      });
    } else {
      stageComposerDraft(generation, "research-home", prompt);
      void navigate({ to: "/projects" });
    }
  };

  const handleStartCompareChat = () => {
    if (selectedPapers.length === 0) return;
    stagePromptAndNavigate(buildComparePrompt(selectedPapers, query));
  };

  const handleDeepRead = (paper: LiteratureHit) => {
    const deepStatus = deepLitStatusQuery.data;
    const webUrl = auth?.deepLiteratureUrl || deepStatus?.webUrl || "";
    const ssoLogin = Boolean(auth?.user && auth?.deepLiteratureUrl);
    if (deepStatus?.connected && webUrl && paper.arxivId) {
      window.open(
        deepLiteratureUrl(webUrl, `/abs/${encodeURIComponent(paper.arxivId)}`, ssoLogin),
        "_blank",
        "noopener,noreferrer",
      );
      return;
    }
    stagePromptAndNavigate(buildDeepReadPrompt(paper));
  };

  const handleFollowUpBrief = (briefQuery: string, briefText: string) => {
    stagePromptAndNavigate(buildBriefFollowUpPrompt(briefQuery, briefText));
  };

  const handleSaveBriefToProject = async (briefQuery: string, briefText: string) => {
    if (!resolvedProjectId) {
      setWorkflowNotice({
        kind: "error",
        text: "请先前往「科研项目」创建一个项目后再保存研究简报。",
      });
      return;
    }
    const targetProject = userProjects.find((p) => p.id === resolvedProjectId);
    setSavingBrief(true);
    setWorkflowNotice(null);
    try {
      const file = briefToMarkdownFile(briefQuery, briefText);
      await prepareMaterialAttachments(resolvedProjectId, pendingMaterials([file]));
      setWorkflowNotice({
        kind: "ok",
        text: `已将研究简报保存至项目「${targetProject?.name ?? resolvedProjectId}」材料知识库。`,
        projectId: resolvedProjectId,
      });
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "保存研究简报失败",
      });
    } finally {
      setSavingBrief(false);
    }
  };

  const handleSaveCompareMatrix = async (markdown: string) => {
    if (!resolvedProjectId) return;
    const targetProject = userProjects.find((p) => p.id === resolvedProjectId);
    const file = briefToMarkdownFile(`${query || "compare"}-matrix`, markdown);
    await prepareMaterialAttachments(resolvedProjectId, pendingMaterials([file]));
    setWorkflowNotice({
      kind: "ok",
      text: `已将横向对比矩阵保存至项目「${targetProject?.name ?? resolvedProjectId}」知识库。`,
      projectId: resolvedProjectId,
    });
  };

  const handleSubscribeTopicRadar = async () => {
    if (!query.trim() || subscribingRadar) return;
    setSubscribingRadar(true);
    setWorkflowNotice(null);
    try {
      await createWorkflow(buildTopicRadarWorkflow(query, scope), resolvedProjectId || "");
      setWorkflowNotice({
        kind: "ok",
        text: `已创建研究主题雷达工作流「主题追踪：${query.trim().slice(0, 20)}」，可在我的工作流中按周期自动追踪增量论文。`,
        workflowsLink: true,
      });
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "创建研究雷达工作流失败",
      });
    } finally {
      setSubscribingRadar(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = input.trim();
    setQuery(trimmed);
    setFilterSource(null);
    setActiveClusterId(null);
    setSearchNonce((n) => n + 1);
  };

  useEffect(() => {
    if (query.length < 2) {
      setPapers([]);
      setSourceStates({});
      setActiveSourcesOrder([]);
      setIsStreaming(false);
      setStreamError(null);
      setHasCompleted(false);
      setGraphData(null);
      return;
    }

    const controller = new AbortController();
    setPapers([]);
    setSourceStates({});
    setActiveSourcesOrder([]);
    setIsStreaming(true);
    setStreamError(null);
    setHasCompleted(false);
    setGraphData(null);
    setFilterSource(null);
    setActiveClusterId(null);
    setHighlightedPaperIndex(null);

    streamDiscoverPapers({
      q: query,
      source,
      scope,
      limit: 8,
      signal: controller.signal,
      onInit: (ev) => {
        const order = [...ev.sources, ...ev.disabledSources];
        setActiveSourcesOrder(order);
        const next: Partial<Record<LiteratureSource, SourceRuntimeState>> = {};
        for (const s of ev.sources) {
          next[s] = { status: "loading", count: 0 };
        }
        for (const s of ev.disabledSources) {
          next[s] = { status: "disabled", count: 0, error: "已在设置中关闭" };
        }
        setSourceStates(next);
      },
      onSource: (ev) => {
        if (ev.papers) setPapers(ev.papers);
        setSourceStates((prev) => ({
          ...prev,
          [ev.source]: {
            status: ev.status,
            count: ev.count,
            cached: ev.cached,
            error: ev.error,
          },
        }));
      },
      onEnrichment: (ev) => {
        setPapers(ev.papers);
        setSourceStates((prev) => ({
          ...prev,
          [ev.source]: {
            status: "ok",
            count: ev.count,
          },
        }));
      },
      onDone: () => {
        setIsStreaming(false);
        setHasCompleted(true);
      },
    }).catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setIsStreaming(false);
      setHasCompleted(true);
      setStreamError(err instanceof Error ? err.message : "检索请求失败");
    });

    return () => {
      controller.abort();
      for (const key of Object.keys(retryControllers.current) as LiteratureSource[]) {
        retryControllers.current[key]?.abort();
      }
      retryControllers.current = {};
    };
  }, [query, source, scope, searchNonce]);

  useEffect(() => {
    if (!hasCompleted || isStreaming || papers.length === 0) return;
    const controller = new AbortController();
    setGraphLoading(true);
    buildPaperGraph(papers, query, controller.signal)
      .then((res) => {
        setGraphData(res);
        setGraphLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setGraphLoading(false);
      });
    return () => controller.abort();
  }, [hasCompleted, isStreaming, papers, query]);

  const retrySource = async (target: LiteratureSource) => {
    if (query.length < 2) return;
    retryControllers.current[target]?.abort();
    const controller = new AbortController();
    retryControllers.current[target] = controller;

    setSourceStates((prev) => ({
      ...prev,
      [target]: { status: "loading", count: 0 },
    }));

    try {
      const res = await discoverPapers(query, target, controller.signal, {
        scope,
        nocache: true,
        limit: 8,
      });
      setPapers((prev) => mergeRetryPapers(prev, res.papers, target));
      setSourceStates((prev) => ({
        ...prev,
        [target]: { status: "ok", count: res.papers.length, cached: false },
      }));
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setSourceStates((prev) => ({
        ...prev,
        [target]: {
          status: "error",
          count: 0,
          error: err instanceof Error ? err.message : "重试失败",
        },
      }));
    }
  };

  const paperClusterMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const node of graphData?.graph.nodes ?? []) {
      if (node.paperIndex !== undefined) {
        map.set(node.paperIndex, node.clusterId);
      }
    }
    return map;
  }, [graphData]);

  const indexedFilteredPapers = useMemo(() => {
    const currentYear = new Date().getFullYear();
    const minYear =
      timeWindow === "1y" ? currentYear - 1 : timeWindow === "3y" ? currentYear - 3 : null;

    const list = papers
      .map((paper, originalIndex) => ({ paper, originalIndex }))
      .filter(({ paper, originalIndex }) => {
        if (filterSource) {
          const matchesPrimary = paper.source === filterSource;
          const matchesMerged = paper.alsoIn?.includes(filterSource) ?? false;
          if (!matchesPrimary && !matchesMerged) return false;
        }
        if (activeClusterId && paperClusterMap.size > 0) {
          if (paperClusterMap.get(originalIndex) !== activeClusterId) return false;
        }
        if (onlyWithCode && !paper.githubRepo) return false;
        if (onlyOpenAccess && !paper.oaUrl) return false;
        if (onlyTopVenue && !detectTopVenueBadge(paper.venue)) return false;
        if (paperTypeFilter !== "all" && classifyPaperType(paper) !== paperTypeFilter) {
          return false;
        }
        if (minCitations > 0 && (paper.citations ?? 0) < minCitations) return false;
        if (minYear !== null) {
          const yearMatch = paper.publicationDate?.slice(0, 4);
          const year = yearMatch ? Number.parseInt(yearMatch, 10) : Number.NaN;
          if (!Number.isFinite(year) || year < minYear) return false;
        }
        return true;
      });

    if (sortMode === "relevance") return list;

    return [...list].sort((a, b) => {
      if (sortMode === "recency") {
        return (b.paper.publicationDate ?? "").localeCompare(a.paper.publicationDate ?? "");
      }
      if (sortMode === "citations") {
        return (b.paper.citations ?? -1) - (a.paper.citations ?? -1);
      }
      return (b.paper.votes ?? -1) - (a.paper.votes ?? -1);
    });
  }, [
    papers,
    filterSource,
    activeClusterId,
    paperClusterMap,
    onlyWithCode,
    onlyOpenAccess,
    onlyTopVenue,
    paperTypeFilter,
    minCitations,
    timeWindow,
    sortMode,
  ]);

  const jumpToPaper = (paperIndex: number) => {
    if (paperIndex < 0 || paperIndex >= papers.length) return;
    setViewMode("list");
    setActiveClusterId(null);
    setFilterSource(null);
    setOnlyWithCode(false);
    setOnlyOpenAccess(false);
    setOnlyTopVenue(false);
    setPaperTypeFilter("all");
    setMinCitations(0);
    setTimeWindow("all");
    setHighlightedPaperIndex(paperIndex);
    window.setTimeout(() => {
      document.getElementById(`paper-card-${paperIndex}`)?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }, 60);
    window.setTimeout(() => {
      setHighlightedPaperIndex((cur) => (cur === paperIndex ? null : cur));
    }, 2600);
  };

  const hasActiveSearch = query.length >= 2;
  const errorSources = activeSourcesOrder.filter((s) => sourceStates[s]?.status === "error");
  const okSources = activeSourcesOrder.filter((s) => sourceStates[s]?.status === "ok");
  const errorCount = errorSources.length;
  const disambiguationOptions = useMemo(
    () => (hasActiveSearch && scope === "all" ? detectDisambiguationOptions(query, papers) : []),
    [hasActiveSearch, scope, query, papers],
  );

  const retryAllFailed = () => {
    for (const s of errorSources) {
      void retrySource(s);
    }
  };

  return (
    <PlatformFrame title="论文发现">
      <main className={`min-h-0 flex-1 overflow-y-auto px-7 ${hasActiveSearch ? "py-4" : "py-10"} [@media((max-width:_960px))]:px-5 max-sm:px-4`}>
        <div className="mx-auto max-w-280">
          {!hasActiveSearch && (
            <header className="mb-8">
              <span className="inline-flex items-center gap-2 text-sm font-medium text-primary">
                <Sparkles size={15} />
                多来源学术发现
              </span>
              <h1 className="product-page-title mt-3 mb-2">寻找下一项研究的起点</h1>
              <p className="product-page-description m-0">
                流式聚合 11 个学术数据库与开源文献源，自动构建引文知识图谱、主题聚类与研究简报。
              </p>
            </header>
          )}

          <form
            onSubmit={submit}
            className={
              hasActiveSearch
                ? "sticky top-0 z-20 rounded-xl border border-border bg-background/95 px-4 py-2.5 shadow-hairline backdrop-blur-xs"
                : "rounded-2xl border border-border bg-background p-4 shadow-hairline"
            }
          >
            <div className="flex flex-wrap items-center gap-2.5">
              <Search className="shrink-0 text-muted" size={hasActiveSearch ? 18 : 22} />
              <input
                autoFocus
                value={input}
                onChange={(event) => setInput(event.target.value)}
                className={`min-w-0 flex-1 border-0 bg-transparent px-0 focus:border-0 ${
                  hasActiveSearch ? "py-1.5 text-sm" : "py-3 text-lg"
                }`}
                placeholder="输入研究问题、主题、方法或论文标题…"
              />
              {hasActiveSearch && (
                <div className="flex items-center gap-1">
                  {scopes.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setScope(item.id)}
                      className={`rounded-md border px-2 py-1 text-xs ${
                        scope === item.id
                          ? "border-primary bg-primary-subtle font-medium text-primary"
                          : "border-border-variant bg-surface text-subtext"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={subscribingRadar}
                    onClick={() => void handleSubscribeTopicRadar()}
                    className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2.5 py-1 text-xs text-subtext hover:border-primary hover:text-primary disabled:opacity-50"
                    title="保存当前研究主题为周期追踪工作流"
                  >
                    <BellPlus size={12} />
                    {subscribingRadar ? "保存中…" : "订阅追踪"}
                  </button>
                </div>
              )}
              <button
                className={`rounded-lg bg-primary font-medium text-background ${
                  hasActiveSearch ? "px-3.5 py-1.5 text-xs" : "px-5 py-2.5 text-sm"
                }`}
                type="submit"
              >
                搜索论文
              </button>
            </div>

            {!hasActiveSearch && (
              <>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border-variant pt-3">
                  <div className="flex flex-wrap gap-2">
                    {sources.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSource(item.id)}
                        className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs ${
                          source === item.id
                            ? "border-primary bg-primary-subtle text-primary"
                            : "border-border text-subtext"
                        }`}
                      >
                        {item.id !== "all" && <LitSourceLogo source={item.id} size={14} decorative />}
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-border-variant pt-2.5">
                  <span className="text-xs font-medium text-muted">学科范围：</span>
                  {scopes.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setScope(item.id)}
                      className={`rounded-md border px-2.5 py-1 text-xs ${
                        scope === item.id
                          ? "border-primary bg-primary-subtle font-medium text-primary"
                          : "border-border-variant bg-surface text-subtext"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </>
            )}

            {hasActiveSearch && activeSourcesOrder.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border-variant pt-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-subtext">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        isStreaming
                          ? "animate-pulse bg-accent-blue"
                          : errorCount > 0
                            ? "bg-accent-amber"
                            : "bg-accent-green"
                      }`}
                    />
                    {isStreaming
                      ? `流式聚合中（已完成 ${okSources.length}/${activeSourcesOrder.length} 源）`
                      : `已聚合 ${okSources.length}/${activeSourcesOrder.length} 源${
                          errorCount > 0 ? ` · ${errorCount} 源限流或不可用` : ""
                        }`}
                  </span>
                  {errorCount > 0 && !isStreaming && (
                    <button
                      type="button"
                      onClick={retryAllFailed}
                      className="inline-flex items-center gap-1 rounded border border-border-variant bg-surface px-2 py-0.5 text-primary hover:border-primary"
                    >
                      <RefreshCw size={11} />
                      重试失败源
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSourcesDetailExpanded((v) => !v)}
                    className="inline-flex items-center gap-1 text-muted hover:text-primary"
                  >
                    {sourcesDetailExpanded ? "收起渠道明细" : "渠道明细"}
                    <ChevronDown size={12} className={sourcesDetailExpanded ? "rotate-180" : ""} />
                  </button>
                  {filterSource && (
                    <button
                      type="button"
                      onClick={() => setFilterSource(null)}
                      className="rounded-full bg-primary-subtle px-2 py-0.5 font-medium text-primary"
                    >
                      仅看 {LIT_SOURCE_NAME[filterSource]} ✕
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setShowDatabases((open) => !open)}
                  className="inline-flex items-center gap-1 text-xs text-muted hover:text-primary"
                >
                  {showDatabases ? "收起数据源介绍" : "数据源介绍"}
                </button>
              </div>
            )}
          </form>

          {disambiguationOptions.length >= 2 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted">检测到「{query}」跨学科歧义，快速消歧：</span>
              {disambiguationOptions.map((opt) => (
                <button
                  key={opt.scope}
                  type="button"
                  onClick={() => setScope(opt.scope)}
                  className="inline-flex items-center gap-1 rounded-full border border-border-variant bg-surface px-3 py-1 text-subtext hover:border-primary hover:text-primary"
                >
                  {opt.label} ({opt.count})
                </button>
              ))}
            </div>
          )}

          {hasActiveSearch && activeSourcesOrder.length > 0 && sourcesDetailExpanded && (
            <section aria-label="各渠道检索状态" className="mt-3 rounded-xl border border-border-variant bg-surface px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-subtext">
                    {isStreaming ? "正在流式召回：" : "渠道明细（点击有结果的渠道可过滤）："}
                  </span>
                  {activeSourcesOrder.map((src) => {
                    const state = sourceStates[src] ?? { status: "loading", count: 0 };
                    const isFiltered = filterSource === src;
                    const dotClass =
                      state.status === "loading"
                        ? "bg-accent-blue animate-pulse"
                        : state.status === "ok"
                          ? "bg-accent-green"
                          : state.status === "error"
                            ? "bg-accent-red"
                            : "bg-muted";
                    return (
                      <div
                        key={src}
                        title={state.error}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${
                          isFiltered
                            ? "border-primary bg-primary-subtle text-primary"
                            : state.status === "error"
                              ? "border-border-variant bg-accent-red-subtle text-accent-red"
                              : "border-border-variant bg-background text-subtext"
                        }`}
                      >
                        <span className={`h-2 w-2 rounded-full ${dotClass}`} aria-hidden="true" />
                        <button
                          type="button"
                          disabled={state.status !== "ok" || state.count === 0}
                          onClick={() => setFilterSource((cur) => (cur === src ? null : src))}
                          className="inline-flex items-center gap-1.5 bg-transparent p-0 text-xs text-inherit disabled:cursor-default"
                        >
                          <LitSourceLogo source={src} size={13} decorative />
                          <span>{LIT_SOURCE_NAME[src]}</span>
                          {state.status === "ok" && (
                            <span className="font-medium text-text">{state.count}</span>
                          )}
                          {state.status === "error" && <span>异常</span>}
                        </button>
                        {state.status === "error" && (
                          <button
                            type="button"
                            onClick={() => void retrySource(src)}
                            aria-label={`重试 ${LIT_SOURCE_NAME[src]}`}
                            className="ml-0.5 inline-flex items-center rounded-sm p-0.5 text-accent-red hover:bg-background"
                          >
                            <RefreshCw size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => setShowDatabases((open) => !open)}
                  className="inline-flex items-center gap-1 text-xs text-primary"
                >
                  {showDatabases ? "收起数据源介绍" : "展开数据源介绍"}
                  <ChevronDown size={13} className={showDatabases ? "rotate-180" : ""} />
                </button>
              </div>
              {errorCount > 0 && (
                <p className="mt-2 mb-0 text-xs text-subtext">
                  提示：{errorCount} 个渠道暂未响应或受限流影响（鼠标悬停可查看原因，点击刷新图标可单独重试）。
                </p>
              )}
            </section>
          )}

          {!hasActiveSearch && (
            <DiscoverEmptyRadar
              recentProjects={userProjects}
              selectedKeys={selectedKeys}
              savingKey={savingKey}
              onToggleSelect={toggleSelectPaper}
              onBookmarkPaper={(paper) =>
                void handleSavePapersToProject([paper], paperSelectionKey(paper))
              }
              onRunSearch={runSearchWithQuery}
            />
          )}

          {(!hasActiveSearch || showDatabases) && <DatabaseIntroductions />}

          {workflowNotice && (
            <div
              role="status"
              className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
                workflowNotice.kind === "ok"
                  ? "border-primary bg-primary-subtle text-text"
                  : "border-accent-red bg-accent-red-subtle text-accent-red"
              }`}
            >
              <span>{workflowNotice.text}</span>
              <div className="flex items-center gap-3">
                {workflowNotice.projectId && (
                  <Link
                    to="/projects/$projectId"
                    params={{ projectId: workflowNotice.projectId }}
                    className="font-medium text-primary no-underline hover:underline"
                  >
                    前往项目查看 →
                  </Link>
                )}
                {workflowNotice.workflowsLink && (
                  <Link
                    to="/workflows"
                    className="font-medium text-primary no-underline hover:underline"
                  >
                    前往我的工作流 →
                  </Link>
                )}
                <button
                  type="button"
                  onClick={() => setWorkflowNotice(null)}
                  className="text-muted hover:text-text"
                >
                  关闭
                </button>
              </div>
            </div>
          )}

          {streamError && (
            <div role="alert" className="mt-6 rounded-lg border border-accent-red bg-accent-red-subtle p-4 text-sm text-accent-red">
              {streamError}
            </div>
          )}

          {hasActiveSearch && (
            <DiscoverBriefPanel
              query={query}
              papers={papers}
              summary={graphData?.summary ?? null}
              llmStatus={llmSettingsQuery.data?.effective ?? null}
              activeClusterId={activeClusterId}
              savingBrief={savingBrief}
              onSelectCluster={setActiveClusterId}
              onJumpToPaper={jumpToPaper}
              onFollowUpBrief={handleFollowUpBrief}
              onSaveBriefToProject={(q, text) => void handleSaveBriefToProject(q, text)}
            />
          )}

          {hasActiveSearch && (papers.length > 0 || hasCompleted || isStreaming) && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-variant bg-surface px-3 py-2">
              <div className="inline-flex rounded-lg border border-border-variant bg-background p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setViewMode("list")}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 ${
                    viewMode === "list"
                      ? "bg-primary font-medium text-background"
                      : "text-subtext hover:text-text"
                  }`}
                >
                  <List size={14} />
                  论文列表 ({papers.length})
                </button>
                <button
                  type="button"
                  disabled={!graphData}
                  onClick={() => setViewMode("graph")}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 disabled:opacity-50 ${
                    viewMode === "graph"
                      ? "bg-primary font-medium text-background"
                      : "text-subtext hover:text-text"
                  }`}
                >
                  <Network size={14} />
                  {graphLoading
                    ? "构建知识图谱中…"
                    : graphData
                      ? `知识图谱（${graphData.graph.nodes.length} 节点 · ${graphData.graph.edges.length} 关系）`
                      : "知识图谱"}
                </button>
              </div>
              <span className="text-xs text-muted">
                支持概念星图、年份时间轴、双击引文生长与 AI 语义增强
              </span>
            </div>
          )}

          {hasActiveSearch && (papers.length > 0 || hasCompleted || isStreaming) && (
            <section className="mt-6">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="product-page-section-title m-0">检索结果</h2>
                  <span className="text-sm text-muted">
                    {indexedFilteredPapers.length === papers.length
                      ? `${papers.length} 篇去重论文`
                      : `已筛出 ${indexedFilteredPapers.length} / ${papers.length} 篇`}
                  </span>
                  {isStreaming && (
                    <span className="inline-flex items-center gap-1.5 text-xs text-primary">
                      <span className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary" />
                      同步补全中
                    </span>
                  )}
                </div>

                {viewMode === "list" && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 text-muted">
                      <Filter size={13} />
                      筛选：
                    </span>
                    <button
                      type="button"
                      onClick={() => setOnlyWithCode((v) => !v)}
                      className={`rounded-md border px-2.5 py-1 ${
                        onlyWithCode
                          ? "border-primary bg-primary-subtle font-medium text-primary"
                          : "border-border-variant bg-background text-subtext"
                      }`}
                    >
                      仅看有源码
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyOpenAccess((v) => !v)}
                      className={`rounded-md border px-2.5 py-1 ${
                        onlyOpenAccess
                          ? "border-primary bg-primary-subtle font-medium text-primary"
                          : "border-border-variant bg-background text-subtext"
                      }`}
                    >
                      仅看开放全文
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyTopVenue((v) => !v)}
                      className={`rounded-md border px-2.5 py-1 ${
                        onlyTopVenue
                          ? "border-primary bg-primary-subtle font-medium text-primary"
                          : "border-border-variant bg-background text-subtext"
                      }`}
                    >
                      顶会/顶刊
                    </button>
                    <select
                      aria-label="文献类型筛选"
                      value={paperTypeFilter}
                      onChange={(e) => setPaperTypeFilter(e.target.value as "all" | PaperCategoryKind)}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value="all">全部类型</option>
                      <option value="survey">综述 Survey</option>
                      <option value="benchmark">基准 Benchmark</option>
                      <option value="method">方法 Method</option>
                    </select>
                    <select
                      aria-label="最低引用数筛选"
                      value={minCitations}
                      onChange={(e) => setMinCitations(Number(e.target.value))}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value={0}>不限引用数</option>
                      <option value={10}>引用 ≥ 10</option>
                      <option value={50}>引用 ≥ 50</option>
                      <option value={100}>引用 ≥ 100</option>
                    </select>
                    <select
                      aria-label="发表时间筛选"
                      value={timeWindow}
                      onChange={(e) => setTimeWindow(e.target.value as TimeWindow)}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value="all">全部时间</option>
                      <option value="1y">近一年</option>
                      <option value="3y">近三年</option>
                    </select>
                    <select
                      aria-label="排序方式"
                      value={sortMode}
                      onChange={(e) => setSortMode(e.target.value as SortMode)}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value="relevance">最新/综合排序</option>
                      <option value="recency">按发表时间</option>
                      <option value="citations">按引用数</option>
                      <option value="votes">按社区热度</option>
                    </select>
                  </div>
                )}
              </div>

              {viewMode === "graph" && graphData ? (
                <PaperGraphView
                  graph={graphData.graph}
                  query={query}
                  papers={papers}
                  onSelectPaperIndex={jumpToPaper}
                />
              ) : (
                <div className="grid gap-3">
                  {indexedFilteredPapers.map(({ paper, originalIndex }) => {
                    const key = paperSelectionKey(paper);
                    return (
                      <PaperCard
                        key={key}
                        paper={paper}
                        paperIndex={originalIndex}
                        highlighted={highlightedPaperIndex === originalIndex}
                        selected={selectedKeys.has(key)}
                        savingToProject={savingKey === key}
                        onToggleSelect={() => toggleSelectPaper(paper)}
                        onSaveToProject={() => void handleSavePapersToProject([paper], key)}
                        onDeepRead={() => handleDeepRead(paper)}
                      />
                    );
                  })}
                </div>
              )}

              {hasCompleted && !isStreaming && indexedFilteredPapers.length === 0 && viewMode === "list" && (
                <div className="py-14 text-center text-subtext">
                  <BookOpen className="mx-auto mb-3" />
                  {papers.length > 0
                    ? "当前筛选条件下暂无匹配论文，请放宽筛选条件或切换学科范围。"
                    : "没有找到论文，请尝试更具体的关键词。"}
                </div>
              )}
            </section>
          )}
          {selectedPapers.length > 0 && (
            <aside
              aria-label="多选论文工作流操作栏"
              className="sticky bottom-4 z-30 mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary bg-background px-4 py-3 shadow-elevated"
            >
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <span className="rounded-full bg-primary-subtle px-2.5 py-1 font-semibold text-primary">
                  已选 {selectedPapers.length} 篇论文
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedPapersMap({})}
                  className="text-muted hover:text-text"
                >
                  清空选择
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                {userProjects.length > 0 && (
                  <select
                    aria-label="选择目标研究项目"
                    value={resolvedProjectId}
                    onChange={(e) => setTargetProjectId(e.target.value)}
                    className="rounded-md border border-border-variant bg-surface px-2.5 py-1.5 text-xs text-text"
                  >
                    {userProjects.map((project) => (
                      <option key={project.id} value={project.id}>
                        项目：{project.name}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  disabled={batchSaving || userProjects.length === 0}
                  onClick={() => void handleSavePapersToProject(selectedPapers)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-3 py-1.5 font-medium text-text hover:border-primary disabled:opacity-50"
                >
                  <FolderPlus size={13} />
                  {batchSaving ? "入库中…" : "收藏到项目知识库"}
                </button>
                {selectedPapers.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => setCompareModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-primary bg-primary-subtle px-3 py-1.5 font-medium text-primary hover:opacity-90"
                  >
                    <Table2 size={13} />
                    AI 横向对比矩阵
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleStartCompareChat}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 font-medium text-background"
                >
                  <MessageSquarePlus size={13} />
                  {selectedPapers.length >= 2 ? "发起对比对话" : "带入新对话研读"}
                </button>
              </div>
            </aside>
          )}

          <PaperCompareModal
            open={compareModalOpen}
            query={query}
            papers={selectedPapers}
            hasTargetProject={Boolean(resolvedProjectId)}
            onClose={() => setCompareModalOpen(false)}
            onSaveMarkdownToProject={handleSaveCompareMatrix}
            onContinueInChat={(markdown) =>
              stagePromptAndNavigate(
                `基于以下选定论文的横向对比矩阵，请进一步帮我深入分析与制定实验/复现方案：\n\n${markdown}`,
              )
            }
          />
        </div>
      </main>
    </PlatformFrame>
  );
}
