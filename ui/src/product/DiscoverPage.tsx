import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { m } from "../paraglide/messages.js";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowUp,
  BellPlus,
  BookOpen,
  BookmarkPlus,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  ExternalLink,
  FolderPlus,
  GitBranch,
  Globe,
  History,
  Languages,
  List,
  MessageSquarePlus,
  MoreHorizontal,
  Network,
  Plus,
  Quote,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Wand2,
  X,
} from "lucide-react";
import {
  buildPaperGraph,
  clearServerDiscoverHistory,
  createProject,
  createWorkflow,
  deleteServerDiscoverHistory,
  discoverPapers,
  fetchBatchPaperTldr,
  fetchPaperQuickSummary,
  fetchSemanticClusters,
  fetchServerDiscoverHistory,
  fetchServerDiscoverHistorySnapshot,
  getDiscoverLlmSettings,
  getProjectPathStatus,
  isQuickChatProject,
  listProjects,
  rewriteDiscoverQuery,
  saveServerDiscoverHistory,
  streamDiscoverPapers,
  updateUiState,
  type AnchorHighlight,
  type BuildGraphResponse,
  type DiscoveryScope,
  type LiteratureHit,
  type LiteratureSource,
  type QuickSummaryResponse,
  type RewriteQueryResponse,
} from "../api";
import { DiscoverBriefPanel } from "../components/DiscoverBriefPanel";
import { DiscoverEmptyRadar } from "../components/DiscoverEmptyRadar";
import { LitSourceLogo, LIT_SOURCE_NAME, litSourceLabel, paperUrl } from "../components/LitSourceLogo";
import { MathText } from "../components/MathText";
import { PaperCompareModal } from "../components/PaperCompareModal";
import { PaperGraphView } from "../components/PaperGraphView";
import { PaperSnowballPanel } from "../components/PaperSnowballPanel";
import { stageComposerDraft } from "../composerStash";
import { literatureSources, externalLiteratureSources } from "../literatureSources";
import { pendingMaterials, prepareMaterialAttachments } from "../materialUploads";
import { getWorkspaceGeneration } from "../queries/client";
import { getUiStateQuery } from "../queries/projects";
import { useOptionalAuthSession } from "./AuthSession";
import { getLiteratureStatus, resolveLiteratureApiBase } from "./literature/api";
import { AddToTrackingSeedButton } from "./tracking/AddToTrackingSeedButton";
import { PlatformFrame } from "./ProductNav";
import {
  buildGraphSvg,
  buildInteractiveDiscoverHtml,
  buildResearchBundleMarkdown,
  downloadBlobFile,
  downloadTextFile,
  renderSvgToPngBlob,
  resolveExportPalette,
  sanitizeExportFilename,
} from "./discoverExport";
import {
  EMPTY_BRIEF_SNAPSHOT,
  EMPTY_GRAPH_EXTRAS,
  buildDiscoverHistoryId,
  buildDiscoverHistoryMeta,
  cacheDiscoverHistorySnapshotLocally,
  clearActiveDiscoverSession,
  clearDiscoverHistory,
  deleteDiscoverHistoryEntry,
  formatRelativeTimeZh,
  listDiscoverHistory,
  loadActiveDiscoverSession,
  loadDiscoverHistorySnapshot,
  normalizeOwnerKey,
  saveActiveDiscoverSession,
  saveDiscoverHistorySnapshot,
  syncDiscoverHistoryFromServer,
  updateActiveDiscoverScrollTop,
  type DiscoverBriefSnapshot,
  type DiscoverGraphExtrasSnapshot,
  type DiscoverHistoryMeta,
  type DiscoverSessionSnapshot,
  type DiscoverSortMode,
  type DiscoverSourceRuntimeState,
  type DiscoverTimeWindow,
  type DiscoverViewMode,
} from "./discoverHistoryStore";
import {
  applySemanticClustersToGraph,
  briefToMarkdownFile,
  buildBriefFollowUpPrompt,
  buildComparePrompt,
  buildDeepReadPrompt,
  buildTopicRadarWorkflow,
  classifyPaperType,
  detectDisambiguationOptions,
  detectTopVenueBadge,
  formatBatchBibtex,
  formatBibtex,
  formatGbt7714,
  paperSelectionKey,
  paperToMarkdownFile,
  starterRoadmapToMarkdownFile,
  type PaperCategoryKind,
} from "./discoverWorkflows";

const sources: { id: LiteratureSource | "all"; label: string }[] = [
  { id: "all", get label() { return m.dp_all_sources(); } },
  ...literatureSources.map(({ id, name }) => ({ id, label: name })),
];

const scopes: { id: DiscoveryScope; label: string }[] = [
  { id: "all", get label() { return m.disc_scope_all(); } },
  { id: "ai", get label() { return m.disc_scope_ai(); } },
  { id: "biomed", get label() { return m.disc_scope_biomed(); } },
  { id: "engineering", get label() { return m.disc_scope_eng(); } },
];

type SortMode = DiscoverSortMode;
type TimeWindow = DiscoverTimeWindow;
type ViewMode = DiscoverViewMode;
type SourceRuntimeState = DiscoverSourceRuntimeState;

const SCOPE_SHORT_LABEL: Record<DiscoveryScope, string> = {
  get all() { return m.disc_scope_all(); },
  get ai() { return m.disc_scope_ai(); },
  get biomed() { return m.disc_scope_biomed(); },
  get engineering() { return m.disc_scope_eng(); },
};

function countCorePapers(list: LiteratureHit[]): number {
  const nonLow = list.filter((p) => !p.lowRelevance).length;
  return nonLow > 0 ? nonLow : list.length;
}

function firstCorePaperId(list: LiteratureHit[]): string {
  return (list.find((p) => !p.lowRelevance) ?? list[0])?.id ?? "";
}

function makeSearchSig(
  q: string,
  src: LiteratureSource | "all",
  sc: DiscoveryScope,
  nonce: number,
): string {
  return `${q}::${src}::${sc}::${nonce}`;
}

function makeGraphSig(q: string, coreCount: number, firstId: string): string {
  return `${q}::${coreCount}::${firstId}`;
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

function DatabaseIntroductions({ defaultExpanded = false }: { defaultExpanded?: boolean }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);
  const totalCount = literatureSources.length + externalLiteratureSources.length;
  const previewSources = literatureSources.slice(0, 6);
  return (
    <section aria-labelledby="database-introduction-title" className="mt-4">
      <div className="rounded-xl border border-border-variant bg-background transition-colors">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="database-sources-panel"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-start transition-colors hover:bg-surface/60 focus-visible:outline-2 focus-visible:outline-primary"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Database size={14} className="shrink-0 text-primary" aria-hidden="true" />
            <h2 id="database-introduction-title" className="m-0 shrink-0 text-xs font-medium text-text">{m.dp_sources_heading()}</h2>
            <span className="truncate text-xs text-subtext">{m.dp_sources_count({ count: totalCount })}</span>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <div className="hidden items-center gap-1 md:flex" aria-hidden="true">
              {previewSources.map((src) => (
                <span
                  key={src.id}
                  className="inline-flex size-5 items-center justify-center rounded-md border border-border-variant bg-surface"
                >
                  <LitSourceLogo source={src.id} size={12} decorative />
                </span>
              ))}
              {totalCount > previewSources.length && (
                <span className="ms-0.5 text-xs tabular-nums text-muted">
                  +{totalCount - previewSources.length}
                </span>
              )}
            </div>
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
              <span>{expanded ? m.dp_collapse() : m.dp_show_all()}</span>
              <ChevronDown
                size={14}
                aria-hidden="true"
                className={`transition-transform duration-150 ${expanded ? "rotate-180" : ""}`}
              />
            </span>
          </div>
        </button>
        {expanded && (
          <div id="database-sources-panel" className="border-t border-border-variant p-3">
            <div className="grid grid-cols-3 gap-2 max-lg:grid-cols-2 max-sm:grid-cols-1">
              {literatureSources.map(({ id, name, description, url }) => (
                <a
                  key={id}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={m.dp_visit_site_aria({ name })}
                  className="group flex min-w-0 items-start gap-2.5 rounded-lg border border-border-variant bg-surface/40 px-2.5 py-2 text-text no-underline transition-colors hover:border-primary hover:bg-primary-subtle/40"
                >
                  <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border-variant bg-background">
                    <LitSourceLogo source={id} size={15} decorative />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-xs font-medium text-text group-hover:text-primary">{name}</span>
                      <ExternalLink
                        size={11}
                        aria-hidden="true"
                        className="shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100"
                      />
                    </div>
                    <p className="mt-0.5 mb-0 line-clamp-2 text-xs leading-relaxed text-subtext">{description}</p>
                  </div>
                </a>
              ))}
              {externalLiteratureSources.map(({ id, name, description, url }) => (
                <a
                  key={id}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={m.dp_visit_site_aria({ name })}
                  className="group flex min-w-0 items-start gap-2.5 rounded-lg border border-border-variant bg-surface/40 px-2.5 py-2 text-text no-underline transition-colors hover:border-primary hover:bg-primary-subtle/40"
                >
                  <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border-variant bg-background">
                    <Database size={15} className="text-primary" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-xs font-medium text-text group-hover:text-primary">{name}</span>
                      <ExternalLink
                        size={11}
                        aria-hidden="true"
                        className="shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100"
                      />
                    </div>
                    <p className="mt-0.5 mb-0 line-clamp-2 text-xs leading-relaxed text-subtext">{description}</p>
                  </div>
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function isSafeExternalUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !raw.includes("]");
  } catch {
    return false;
  }
}

function slugifyProjectFolder(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  if (ascii) return ascii;
  let hash = 0;
  for (const ch of raw) {
    hash = (Math.imul(hash, 31) + ch.codePointAt(0)!) >>> 0;
  }
  return `research-${hash.toString(36)}`;
}

function PaperCard({
  paper,
  paperIndex,
  highlighted,
  selected = false,
  savingToProject = false,
  showBatchTldr = false,
  batchTldrText,
  batchTldrLoading = false,
  cachedSummary = null,
  selectedModel = null,
  onSummaryLoaded,
  onToggleSelect,
  onSaveToProject,
  onDeepRead,
  onOpenContext,
}: {
  paper: LiteratureHit;
  paperIndex: number;
  highlighted: boolean;
  selected?: boolean;
  savingToProject?: boolean;
  showBatchTldr?: boolean;
  batchTldrText?: string;
  batchTldrLoading?: boolean;
  cachedSummary?: QuickSummaryResponse | null;
  selectedModel?: string | null;
  onSummaryLoaded?: (res: QuickSummaryResponse) => void;
  onToggleSelect?: () => void;
  onSaveToProject?: () => void;
  onDeepRead?: () => void;
  onOpenContext?: () => void;
}) {
  const [abstractExpanded, setAbstractExpanded] = useState(false);
  const [summaryData, setSummaryData] = useState<QuickSummaryResponse | null>(cachedSummary);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [showZhAbstract, setShowZhAbstract] = useState(true);
  const [citeOpen, setCiteOpen] = useState(false);
  const [copiedCite, setCopiedCite] = useState<"bib" | "gbt" | null>(null);
  const citeContainerRef = useRef<HTMLDivElement | null>(null);
  const abstractId = useId();
  const citePopoverId = useId();
  const href = paperUrl(paper.source, paper.id);
  const topVenue = detectTopVenueBadge(paper.venue);
  const paperKind = classifyPaperType(paper);
  const safeGithubUrl = isSafeExternalUrl(paper.githubRepo) ? paper.githubRepo : null;
  const safeProjectUrl = isSafeExternalUrl(paper.projectUrl) ? paper.projectUrl : null;
  const safeOaUrl = isSafeExternalUrl(paper.oaUrl) ? paper.oaUrl : null;

  useEffect(() => {
    setSummaryData(cachedSummary);
  }, [cachedSummary]);

  useEffect(() => {
    if (!citeOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (citeContainerRef.current && !citeContainerRef.current.contains(ev.target as Node)) {
        setCiteOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setCiteOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [citeOpen]);

  const copyCitation = async (mode: "bib" | "gbt") => {
    const text = mode === "bib" ? formatBibtex(paper) : formatGbt7714(paper);
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCiteOpen(false);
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
        model: selectedModel ?? undefined,
      });
      setSummaryData(res);
      setShowZhAbstract(true);
      onSummaryLoaded?.(res);
    } catch (err: unknown) {
      setSummaryError(err instanceof Error ? err.message : m.dp_summary_failed());
    } finally {
      setSummaryLoading(false);
    }
  };

  const authorsLabel =
    paper.authors && paper.authors.length > 0
      ? paper.authors.length > 3
        ? `${paper.authors.slice(0, 3).join(", ")}${m.disc_wf_et_al()}`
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
            {litSourceLabel(paper.source, paper.id)}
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
              {paperKind === "survey" ? m.dp_kind_survey() : m.dp_kind_benchmark()}
            </span>
          )}
        </div>
        <span className="text-xs text-muted">{paper.id}</span>
      </div>

      <h3 className="product-page-card-title m-0">
        <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-start gap-1.5 text-text no-underline hover:text-primary hover:underline">
          <MathText text={paper.title} disableLinks />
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
            <span className="font-semibold text-primary">{m.dp_summary_title()}</span>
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

      {showBatchTldr && (batchTldrText || batchTldrLoading) && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-primary/30 bg-primary-subtle px-3 py-2 text-xs">
          <span className="shrink-0 rounded bg-background px-1.5 py-0.5 font-semibold text-primary">
            {m.dp_summary_tldr()}
          </span>
          {batchTldrText ? (
            <span className="text-text">{batchTldrText}</span>
          ) : (
            <span className="text-muted">{m.dp_summary_loading()}</span>
          )}
        </div>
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
              {abstractExpanded ? m.dp_abs_collapse() : m.dp_abs_expand()}
              <ChevronDown size={14} className={abstractExpanded ? "rotate-180" : ""} aria-hidden="true" />
            </button>
            {hasZhAbstract && (
              <button
                type="button"
                onClick={() => setShowZhAbstract((v) => !v)}
                className="text-xs font-medium text-primary hover:underline"
              >
                {showZhAbstract ? m.dp_abs_show_orig() : m.dp_abs_show_zh()}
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
              {m.dp_citations_count({ count: paper.citations })}
            </span>
          )}
          {paper.votes !== undefined && <span>{m.dp_votes_count({ count: paper.votes })}</span>}
          {safeGithubUrl && (
            <a href={safeGithubUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary no-underline hover:underline">
              <Code2 size={13} />
              {m.disc_github_code()}
              <ExternalLink size={11} />
            </a>
          )}
          {safeProjectUrl && (
            <a href={safeProjectUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary no-underline hover:underline">
              <Globe size={13} />
              {m.disc_project_page()}
              <ExternalLink size={11} />
            </a>
          )}
          {safeOaUrl && (
            <a href={safeOaUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary no-underline hover:underline">
              <BookOpen size={13} />
              {m.disc_open_access()}
              <ExternalLink size={11} />
            </a>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onDeepRead && (
            <button
              type="button"
              onClick={onDeepRead}
              className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary-subtle px-2.5 py-1 text-xs font-medium text-primary hover:opacity-90"
            >
              <BookOpen size={13} />
              {m.graph_drawer_deep_read()}
            </button>
          )}
          {paper.arxivId && (
            <AddToTrackingSeedButton arxivId={paper.arxivId} compact />
          )}
          <button
            type="button"
            disabled={summaryLoading}
            onClick={() => void toggleQuickSummary()}
            className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2.5 py-1 text-xs text-subtext hover:border-primary hover:text-primary disabled:opacity-60"
          >
            <Languages size={13} />
            {summaryLoading ? m.dp_btn_summarizing() : hasZhAbstract ? (showZhAbstract ? m.dp_btn_orig_abs() : m.dp_btn_zh_abs()) : m.dp_btn_summarize()}
          </button>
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
              {selected ? m.dp_btn_selected() : m.dp_btn_compare()}
            </button>
          )}
          {onSaveToProject && (
            <button
              type="button"
              disabled={savingToProject}
              onClick={onSaveToProject}
              title={m.dp_save_to_project()}
              aria-label={m.dp_save_to_project()}
              className="inline-flex items-center justify-center rounded-md border border-border-variant bg-surface p-1.5 text-subtext hover:border-primary hover:text-primary disabled:opacity-60"
            >
              <BookmarkPlus size={14} />
            </button>
          )}
          {onOpenContext && (
            <button
              type="button"
              onClick={onOpenContext}
              title={m.dp_citations_graph_tip()}
              aria-label={m.dp_citations_graph()}
              className="inline-flex items-center justify-center rounded-md border border-border-variant bg-surface p-1.5 text-subtext hover:border-primary hover:text-primary"
            >
              <GitBranch size={14} />
            </button>
          )}
          <div ref={citeContainerRef} className="relative inline-flex items-center">
            <button
              type="button"
              aria-expanded={citeOpen}
              aria-controls={citePopoverId}
              onClick={() => setCiteOpen((v) => !v)}
              title={copiedCite ? (copiedCite === "bib" ? m.dp_copied_bib() : m.dp_copied_gbt()) : m.dp_cite_export_tip()}
              aria-label={m.dp_cite_export()}
              className={`inline-flex items-center gap-1 rounded-md border p-1.5 text-xs ${
                copiedCite
                  ? "border-accent-green bg-accent-green-subtle text-accent-green"
                  : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
              }`}
            >
              {copiedCite ? <Check size={14} /> : <Copy size={14} />}
              {copiedCite && <span>{copiedCite === "bib" ? "BibTeX" : "GB/T"}</span>}
            </button>
            {citeOpen && (
              <div
                id={citePopoverId}
                className="absolute right-0 bottom-full z-30 mb-1.5 flex w-36 flex-col gap-1 rounded-lg border border-border bg-background p-1.5 text-xs shadow-elevated"
              >
                <button
                  type="button"
                  onClick={() => void copyCitation("bib")}
                  className="rounded-md px-2.5 py-1.5 text-left text-text hover:bg-surface hover:text-primary"
                >
                  {m.dp_copy_bib()}
                </button>
                <button
                  type="button"
                  onClick={() => void copyCitation("gbt")}
                  className="rounded-md px-2.5 py-1.5 text-left text-text hover:bg-surface hover:text-primary"
                >
                  {m.dp_copy_gbt()}
                </button>
              </div>
            )}
          </div>
        </div>
      </footer>
    </article>
  );
}

export function DiscoverPage() {
  const auth = useOptionalAuthSession();
  const ownerKey = normalizeOwnerKey(auth?.user?.id);
  const initialSessionRef = useRef<DiscoverSessionSnapshot | null | undefined>(undefined);
  if (initialSessionRef.current === undefined) {
    initialSessionRef.current = loadActiveDiscoverSession(ownerKey);
  }
  const initialSession = initialSessionRef.current;

  const [input, setInput] = useState(() => initialSession?.input ?? "");
  const [query, setQuery] = useState(() => initialSession?.query ?? "");
  const [source, setSource] = useState<LiteratureSource | "all">(
    () => initialSession?.source ?? "all",
  );
  const [scope, setScope] = useState<DiscoveryScope>(() => initialSession?.scope ?? "all");
  const [searchNonce, setSearchNonce] = useState(0);
  const [showDatabases, setShowDatabases] = useState(false);

  const [papers, setPapers] = useState<LiteratureHit[]>(() => initialSession?.papers ?? []);
  const [sourceStates, setSourceStates] = useState<
    Partial<Record<LiteratureSource, SourceRuntimeState>>
  >(() => initialSession?.sourceStates ?? {});
  const [activeSourcesOrder, setActiveSourcesOrder] = useState<LiteratureSource[]>(
    () => initialSession?.activeSourcesOrder ?? [],
  );
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [hasCompleted, setHasCompleted] = useState(() => initialSession?.hasCompleted ?? false);

  const [graphData, setGraphData] = useState<BuildGraphResponse | null>(
    () => initialSession?.graphData ?? null,
  );
  const [graphExtras, setGraphExtras] = useState<DiscoverGraphExtrasSnapshot>(
    () => initialSession?.graphExtras ?? EMPTY_GRAPH_EXTRAS,
  );
  const [briefState, setBriefState] = useState<DiscoverBriefSnapshot>(
    () => initialSession?.brief ?? EMPTY_BRIEF_SNAPSHOT,
  );
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const graphAbortRef = useRef<AbortController | null>(null);
  const [clusteringLoading, setClusteringLoading] = useState(false);
  useEffect(() => () => {
    graphAbortRef.current?.abort();
  }, []);
  const [viewMode, setViewMode] = useState<ViewMode>(() => initialSession?.viewMode ?? "list");
  const [activeClusterId, setActiveClusterId] = useState<string | null>(
    () => initialSession?.activeClusterId ?? null,
  );
  const [highlightedPaperIndex, setHighlightedPaperIndex] = useState<number | null>(null);

  const [filterSource, setFilterSource] = useState<LiteratureSource | null>(
    () => initialSession?.filterSource ?? null,
  );
  const [sortMode, setSortMode] = useState<SortMode>(() => initialSession?.sortMode ?? "relevance");
  const [onlyWithCode, setOnlyWithCode] = useState(() => initialSession?.onlyWithCode ?? false);
  const [onlyOpenAccess, setOnlyOpenAccess] = useState(
    () => initialSession?.onlyOpenAccess ?? false,
  );
  const [onlyTopVenue, setOnlyTopVenue] = useState(() => initialSession?.onlyTopVenue ?? false);
  const [paperTypeFilter, setPaperTypeFilter] = useState<"all" | PaperCategoryKind>(
    () => initialSession?.paperTypeFilter ?? "all",
  );
  const [minCitations, setMinCitations] = useState<number>(
    () => initialSession?.minCitations ?? 0,
  );
  const [timeWindow, setTimeWindow] = useState<TimeWindow>(
    () => initialSession?.timeWindow ?? "all",
  );
  const [foldedExpanded, setFoldedExpanded] = useState(
    () => initialSession?.foldedExpanded ?? false,
  );

  const [isScrolled, setIsScrolled] = useState(() => (initialSession?.scrollTop ?? 0) > 180);
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const pendingScrollTopRef = useRef<number | null>(
    initialSession && initialSession.scrollTop > 0 ? initialSession.scrollTop : null,
  );

  const [showBatchTldr, setShowBatchTldr] = useState(
    () => initialSession?.showBatchTldr ?? false,
  );
  const [batchTldrMap, setBatchTldrMap] = useState<Record<string, string>>(
    () => initialSession?.batchTldrMap ?? {},
  );
  const [batchTldrLoadingKeys, setBatchTldrLoadingKeys] = useState<Record<string, boolean>>({});
  const [batchTldrNotice, setBatchTldrNotice] = useState<string | null>(null);
  const [quickSummaryMap, setQuickSummaryMap] = useState<Record<string, QuickSummaryResponse>>(
    () => initialSession?.quickSummaryMap ?? {},
  );

  const [rewriteSuggestion, setRewriteSuggestion] = useState<RewriteQueryResponse | null>(
    () => initialSession?.rewriteSuggestion ?? null,
  );
  const [rewriteEditedText, setRewriteEditedText] = useState(
    () => initialSession?.rewriteEditedText ?? "",
  );
  const [rewriteLoading, setRewriteLoading] = useState(false);
  const [rewriteDismissed, setRewriteDismissed] = useState(
    () => initialSession?.rewriteDismissed ?? false,
  );

  const [historyList, setHistoryList] = useState<DiscoverHistoryMeta[]>(() =>
    listDiscoverHistory(ownerKey),
  );
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [restoringHistoryId, setRestoringHistoryId] = useState<string | null>(null);

  const [drawerPaperIndex, setDrawerPaperIndex] = useState<number | null>(null);
  const [drawerTab, setDrawerTab] = useState<"graph" | "snowball">("graph");

  const [createProjectSeed, setCreateProjectSeed] = useState<{
    briefText?: string;
    starterPapers: LiteratureHit[];
    anchors: AnchorHighlight[];
  } | null>(null);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [createProjectError, setCreateProjectError] = useState<string | null>(null);

  const [batchCopiedBibtex, setBatchCopiedBibtex] = useState(false);
  const [searchOptionsOpen, setSearchOptionsOpen] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [toolsMenuPage, setToolsMenuPage] = useState<"root" | "sources" | "export" | "history">("root");
  const [exportBusy, setExportBusy] = useState(false);

  const searchOptionsRef = useRef<HTMLDivElement | null>(null);
  const historyMenuRef = useRef<HTMLDivElement | null>(null);
  const scopeMenuRef = useRef<HTMLDivElement | null>(null);
  const toolsMenuRef = useRef<HTMLDivElement | null>(null);
  const retryControllers = useRef<Partial<Record<LiteratureSource, AbortController>>>({});
  const closeToolsMenu = useCallback(() => {
    setToolsMenuOpen(false);
    setToolsMenuPage("root");
  }, []);

  const restoredSearchSigRef = useRef<string | null>(
    initialSession
      && initialSession.query.length >= 2
      && (initialSession.papers.length > 0 || initialSession.hasCompleted)
      ? makeSearchSig(initialSession.query, initialSession.source, initialSession.scope, 0)
      : null,
  );
  const restoredGraphSigRef = useRef<string | null>(
    initialSession?.graphData && initialSession.query.length >= 2
      ? makeGraphSig(
          initialSession.query,
          countCorePapers(initialSession.papers),
          firstCorePaperId(initialSession.papers),
        )
      : null,
  );
  const prevOwnerKeyRef = useRef(ownerKey);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const litApiBase = useMemo(
    () => resolveLiteratureApiBase(auth?.accountUrl || "", auth?.sessionSource),
    [auth?.accountUrl, auth?.sessionSource],
  );
  const deepLitStatusQuery = useQuery({
    queryKey: ["literature-native", "status", litApiBase],
    queryFn: ({ signal }) => getLiteratureStatus(litApiBase, signal),
    retry: false,
    staleTime: 120_000,
  });
  const llmSettingsQuery = useQuery({
    queryKey: ["discover-llm-settings"],
    queryFn: ({ signal }) => getDiscoverLlmSettings(signal),
    retry: 2,
    retryDelay: 2000,
    staleTime: 10_000,
  });
  const uiStateQuery = useQuery(getUiStateQuery());
  const selectedDiscoverModel = useMemo(() => {
    const preferred = uiStateQuery.data?.discoverModel;
    if (!preferred) return null;
    const models = llmSettingsQuery.data?.models;
    if (!models || models.length === 0) return null;
    return models.some((m) => m.id === preferred) ? preferred : null;
  }, [uiStateQuery.data?.discoverModel, llmSettingsQuery.data?.models]);
  const selectedDiscoverModelRef = useRef<string | null>(selectedDiscoverModel);
  selectedDiscoverModelRef.current = selectedDiscoverModel;
  const handleSelectDiscoverModel = useCallback(
    (nextModel: string | null) => {
      const qKey = getUiStateQuery().queryKey;
      queryClient.setQueryData(qKey, (prev: typeof uiStateQuery.data) =>
        prev ? { ...prev, discoverModel: nextModel } : prev,
      );
      void updateUiState({ discoverModel: nextModel ?? "" })
        .then((saved) => {
          queryClient.setQueryData(qKey, saved);
        })
        .catch(() => {
          void queryClient.invalidateQueries({ queryKey: qKey });
        });
    },
    [queryClient],
  );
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

  const [selectedPapersMap, setSelectedPapersMap] = useState<Record<string, LiteratureHit>>(
    () => initialSession?.selectedPapersMap ?? {},
  );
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

  const clearRestoredGuards = useCallback(() => {
    restoredSearchSigRef.current = null;
    restoredGraphSigRef.current = null;
  }, []);

  const runSearchWithQuery = (
    nextQuery: string,
    nextScope?: DiscoveryScope,
    nextSource?: LiteratureSource | "all",
  ) => {
    const trimmed = nextQuery.trim();
    if (trimmed.length < 2) return;
    clearRestoredGuards();
    pendingScrollTopRef.current = 0;
    closeToolsMenu();
    setInput(trimmed);
    setQuery(trimmed);
    if (nextScope) setScope(nextScope);
    if (nextSource) setSource(nextSource);
    setFilterSource(null);
    setActiveClusterId(null);
    setSearchNonce((n) => n + 1);
  };

  const changeActiveScope = (nextScope: DiscoveryScope) => {
    if (nextScope === scope) return;
    clearRestoredGuards();
    pendingScrollTopRef.current = 0;
    setScope(nextScope);
  };

  const applySessionSnapshot = useCallback(
    (snap: DiscoverSessionSnapshot) => {
      const nextNonce = searchNonce + 1;
      const coreCount = countCorePapers(snap.papers);
      const firstId = firstCorePaperId(snap.papers);
      restoredSearchSigRef.current =
        snap.query.length >= 2 && (snap.papers.length > 0 || snap.hasCompleted)
          ? makeSearchSig(snap.query, snap.source, snap.scope, nextNonce)
          : null;
      restoredGraphSigRef.current =
        snap.graphData && snap.query.length >= 2
          ? makeGraphSig(snap.query, coreCount, firstId)
          : null;
      pendingScrollTopRef.current = snap.scrollTop ?? 0;

      setInput(snap.input);
      setQuery(snap.query);
      setSource(snap.source);
      setScope(snap.scope);
      setSearchNonce(nextNonce);
      setPapers(snap.papers);
      setSourceStates(snap.sourceStates);
      setActiveSourcesOrder(snap.activeSourcesOrder);
      setIsStreaming(false);
      setStreamError(null);
      setHasCompleted(snap.hasCompleted);
      graphAbortRef.current?.abort();
      graphAbortRef.current = null;
      setGraphData(snap.graphData);
      setGraphExtras(snap.graphExtras ?? EMPTY_GRAPH_EXTRAS);
      setBriefState(snap.brief ?? EMPTY_BRIEF_SNAPSHOT);
      setGraphLoading(false);
      setGraphError(null);
      setClusteringLoading(false);
      setViewMode(snap.viewMode ?? "list");
      setActiveClusterId(snap.activeClusterId ?? null);
      setHighlightedPaperIndex(null);
      setFilterSource(snap.filterSource ?? null);
      setSortMode(snap.sortMode ?? "relevance");
      setOnlyWithCode(Boolean(snap.onlyWithCode));
      setOnlyOpenAccess(Boolean(snap.onlyOpenAccess));
      setOnlyTopVenue(Boolean(snap.onlyTopVenue));
      setPaperTypeFilter(snap.paperTypeFilter ?? "all");
      setMinCitations(snap.minCitations ?? 0);
      setTimeWindow(snap.timeWindow ?? "all");
      setFoldedExpanded(Boolean(snap.foldedExpanded));
      setBatchTldrMap(snap.batchTldrMap ?? {});
      setShowBatchTldr(Boolean(snap.showBatchTldr));
      setQuickSummaryMap(snap.quickSummaryMap ?? {});
      setRewriteSuggestion(snap.rewriteSuggestion ?? null);
      setRewriteEditedText(snap.rewriteEditedText ?? "");
      setRewriteDismissed(Boolean(snap.rewriteDismissed));
      setSelectedPapersMap(snap.selectedPapersMap ?? {});
      setDrawerPaperIndex(null);
      setIsScrolled((snap.scrollTop ?? 0) > 180);
      saveActiveDiscoverSession(ownerKey, snap);
    },
    [ownerKey, searchNonce],
  );

  const returnToDiscoverHome = useCallback(() => {
    clearRestoredGuards();
    clearActiveDiscoverSession(ownerKey);
    pendingScrollTopRef.current = null;
    closeToolsMenu();
    setShowDatabases(false);
    setInput("");
    setQuery("");
    setFilterSource(null);
    setActiveClusterId(null);
    setOnlyWithCode(false);
    setOnlyOpenAccess(false);
    setOnlyTopVenue(false);
    setPaperTypeFilter("all");
    setMinCitations(0);
    setTimeWindow("all");
    setFoldedExpanded(false);
    setViewMode("list");
    setBriefState(EMPTY_BRIEF_SNAPSHOT);
    setGraphExtras(EMPTY_GRAPH_EXTRAS);
    setBatchTldrMap({});
    setQuickSummaryMap({});
    setShowBatchTldr(false);
    setIsScrolled(false);
    if (mainScrollRef.current) {
      mainScrollRef.current.scrollTop = 0;
    }
  }, [clearRestoredGuards, ownerKey]);

  const handleRestoreHistory = async (meta: DiscoverHistoryMeta) => {
    setRestoringHistoryId(meta.id);
    try {
      let snap = await loadDiscoverHistorySnapshot(ownerKey, meta.id);
      if (!snap) {
        snap = await fetchServerDiscoverHistorySnapshot(ownerKey, meta.id).catch(
          () => null,
        );
        if (snap) {
          await cacheDiscoverHistorySnapshotLocally(ownerKey, snap);
        }
      }
      if (snap) {
        applySessionSnapshot(snap);
        closeToolsMenu();
      } else {
        runSearchWithQuery(meta.query, meta.scope, meta.source);
      }
    } finally {
      setRestoringHistoryId(null);
    }
  };

  const handleRefreshHistory = (meta: DiscoverHistoryMeta) => {
    runSearchWithQuery(meta.query, meta.scope, meta.source);
  };

  const handleDeleteHistory = async (id: string) => {
    const next = await deleteDiscoverHistoryEntry(ownerKey, id);
    setHistoryList(next);
    void deleteServerDiscoverHistory(ownerKey, id)
      .then((remoteItems) => {
        setHistoryList(syncDiscoverHistoryFromServer(ownerKey, remoteItems));
      })
      .catch(() => undefined);
  };

  const handleClearHistory = async () => {
    await clearDiscoverHistory(ownerKey);
    setHistoryList([]);
    closeToolsMenu();
    void clearServerDiscoverHistory(ownerKey).catch(() => undefined);
  };

  const handleSavePapersToProject = async (
    targetPapers: LiteratureHit[],
    singleKey?: string,
  ) => {
    if (targetPapers.length === 0) return;
    if (!resolvedProjectId) {
      setWorkflowNotice({
        kind: "error",
        text: m.dp_no_project_save(),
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
        text: m.dp_saved_papers_msg({ count: targetPapers.length, name: targetProject?.name ?? resolvedProjectId }),
        projectId: resolvedProjectId,
      });
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? err.message : m.dp_save_papers_failed(),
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
    if (deepStatus?.connected && paper.arxivId) {
      const bareId = paper.arxivId.replace(/v\d+$/i, "").trim();
      void navigate({
        to: "/literature/$paperId",
        params: { paperId: bareId },
        search: {
          title: paper.title ? paper.title.slice(0, 280) : undefined,
          abstract: paper.abstract ? paper.abstract.slice(0, 800) : undefined,
        },
      });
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
        text: m.dp_no_project_brief(),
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
        text: m.dp_saved_brief_msg({ name: targetProject?.name ?? resolvedProjectId }),
        projectId: resolvedProjectId,
      });
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? err.message : m.dp_save_brief_failed(),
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
      text: m.dp_saved_matrix_msg({ name: targetProject?.name ?? resolvedProjectId }),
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
        text: m.dp_created_radar_msg({ query: query.trim().slice(0, 20) }),
        workflowsLink: true,
      });
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? err.message : m.dp_create_radar_failed(),
      });
    } finally {
      setSubscribingRadar(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = input.trim();
    clearRestoredGuards();
    pendingScrollTopRef.current = 0;
    if (trimmed.length < 2) {
      clearActiveDiscoverSession(ownerKey);
    }
    setQuery(trimmed);
    setFilterSource(null);
    setActiveClusterId(null);
    setSearchNonce((n) => n + 1);
  };

  const corePapers = useMemo(() => {
    const nonLow = papers.filter((p) => !p.lowRelevance);
    return nonLow.length > 0 ? nonLow : papers;
  }, [papers]);

  const foldedPapers = useMemo(
    () => (corePapers.length < papers.length ? papers.filter((p) => Boolean(p.lowRelevance)) : []),
    [corePapers.length, papers],
  );

  useEffect(() => {
    if (query.length < 2) {
      setPapers([]);
      setSourceStates({});
      setActiveSourcesOrder([]);
      setIsStreaming(false);
      setStreamError(null);
      setHasCompleted(false);
      graphAbortRef.current?.abort();
      graphAbortRef.current = null;
      setGraphData(null);
      setGraphExtras(EMPTY_GRAPH_EXTRAS);
      setBriefState(EMPTY_BRIEF_SNAPSHOT);
      setGraphLoading(false);
      setGraphError(null);
      setClusteringLoading(false);
      setRewriteSuggestion(null);
      setDrawerPaperIndex(null);
      return;
    }

    if (
      restoredSearchSigRef.current === makeSearchSig(query, source, scope, searchNonce)
    ) {
      return;
    }

    const controller = new AbortController();
    setPapers([]);
    setSourceStates({});
    setActiveSourcesOrder([]);
    setIsStreaming(true);
    setStreamError(null);
    setHasCompleted(false);
    graphAbortRef.current?.abort();
    graphAbortRef.current = null;
    setGraphData(null);
    setGraphExtras(EMPTY_GRAPH_EXTRAS);
    setBriefState(EMPTY_BRIEF_SNAPSHOT);
    setGraphLoading(false);
    setGraphError(null);
    setClusteringLoading(false);
    setRewriteSuggestion(null);
    setRewriteEditedText("");
    setRewriteDismissed(false);
    setRewriteLoading(false);
    setViewMode("list");
    setFilterSource(null);
    setActiveClusterId(null);
    setHighlightedPaperIndex(null);
    setFoldedExpanded(false);
    setDrawerPaperIndex(null);
    setShowBatchTldr(false);
    setBatchTldrMap({});
    setBatchTldrNotice(null);
    setQuickSummaryMap({});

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
          next[s] = { status: "disabled", count: 0, error: m.dp_src_disabled() };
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
      setStreamError(err instanceof Error ? err.message : m.dp_search_failed());
    });

    return () => {
      controller.abort();
      for (const key of Object.keys(retryControllers.current) as LiteratureSource[]) {
        retryControllers.current[key]?.abort();
      }
      retryControllers.current = {};
    };
  }, [query, source, scope, searchNonce]);

  const generateKnowledgeGraph = useCallback(() => {
    if (corePapers.length === 0) return;
    const currentGraphSig = makeGraphSig(
      query,
      corePapers.length,
      corePapers[0]?.id ?? "",
    );
    graphAbortRef.current?.abort();
    const controller = new AbortController();
    graphAbortRef.current = controller;
    setGraphError(null);
    setGraphLoading(true);
    setClusteringLoading(true);

    buildPaperGraph(corePapers, query, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        restoredGraphSigRef.current = currentGraphSig;
        setGraphData(res);
        setGraphLoading(false);

        if (corePapers.length >= 3) {
          fetchSemanticClusters(
            corePapers,
            query,
            controller.signal,
            selectedDiscoverModelRef.current ?? undefined,
          )
            .then((clusterRes) => {
              if (controller.signal.aborted) return;
              if (clusterRes.configured && clusterRes.clusters.length > 0) {
                setGraphData((prev) =>
                  prev ? applySemanticClustersToGraph(prev, clusterRes.clusters, query) : prev,
                );
              }
              setClusteringLoading(false);
            })
            .catch((err: unknown) => {
              if (err instanceof DOMException && err.name === "AbortError") return;
              setClusteringLoading(false);
            });
        } else {
          setClusteringLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setGraphError(err instanceof Error ? err.message : m.dp_graph_failed());
        setGraphLoading(false);
        setClusteringLoading(false);
      });
  }, [corePapers, query]);

  const openKnowledgeGraph = useCallback(() => {
    setViewMode("graph");
    if (!graphData && !graphLoading && corePapers.length > 0) {
      generateKnowledgeGraph();
    }
  }, [graphData, graphLoading, corePapers.length, generateKnowledgeGraph]);

  useEffect(() => {
    if (!showBatchTldr || corePapers.length === 0) return;
    const missing = corePapers
      .slice(0, 24)
      .filter((p) => {
        const key = paperSelectionKey(p);
        return !batchTldrMap[key] && !batchTldrLoadingKeys[key];
      });
    if (missing.length === 0) return;

    const chunk = missing.slice(0, 6);
    const chunkKeys = chunk.map((p) => paperSelectionKey(p));
    setBatchTldrLoadingKeys((prev) => {
      const next = { ...prev };
      for (const k of chunkKeys) next[k] = true;
      return next;
    });
    setBatchTldrNotice(null);

    const controller = new AbortController();
    fetchBatchPaperTldr(
      chunk.map((p) => ({
        key: paperSelectionKey(p),
        title: p.title,
        abstractText: p.abstract,
        tldr: p.tldr,
      })),
      query,
      controller.signal,
      selectedDiscoverModelRef.current ?? undefined,
    )
      .then((res) => {
        if (!res.configured) {
          setBatchTldrNotice(res.message || m.dp_batch_tldr_no_model());
          setShowBatchTldr(false);
          return;
        }
        setBatchTldrMap((prev) => ({ ...prev, ...res.items }));
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setBatchTldrNotice(err instanceof Error ? err.message : m.dp_batch_tldr_failed());
      })
      .finally(() => {
        setBatchTldrLoadingKeys((prev) => {
          const next = { ...prev };
          for (const k of chunkKeys) delete next[k];
          return next;
        });
      });

    return () => controller.abort();
  }, [showBatchTldr, corePapers, batchTldrMap, batchTldrLoadingKeys, query]);

  useEffect(() => {
    if (drawerPaperIndex === null) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setDrawerPaperIndex(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerPaperIndex]);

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
      restoredGraphSigRef.current = null;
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
          error: err instanceof Error ? err.message : m.dp_retry_failed(),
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

    const list = corePapers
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
    corePapers,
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
    if (papers[paperIndex]?.lowRelevance) {
      setFoldedExpanded(true);
    }
    setViewMode("list");
    setDrawerPaperIndex(null);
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
  const hitSources = activeSourcesOrder.filter(
    (s) => sourceStates[s]?.status === "ok" && (sourceStates[s]?.count ?? 0) > 0,
  );
  const emptySources = activeSourcesOrder.filter(
    (s) => sourceStates[s]?.status === "ok" && (sourceStates[s]?.count ?? 0) === 0,
  );
  const errorSources = activeSourcesOrder.filter((s) => sourceStates[s]?.status === "error");
  const disabledSources = activeSourcesOrder.filter((s) => sourceStates[s]?.status === "disabled");
  const doneSourcesCount =
    hitSources.length + emptySources.length + errorSources.length + disabledSources.length;
  const errorCount = errorSources.length;

  const disambiguationOptions = useMemo(
    () => (hasActiveSearch && scope === "all" ? detectDisambiguationOptions(query, papers) : []),
    [hasActiveSearch, scope, query, papers],
  );

  useEffect(() => {
    if (!searchOptionsOpen && !historyMenuOpen && !scopeMenuOpen && !toolsMenuOpen) {
      return;
    }
    const onPointerDown = (ev: PointerEvent) => {
      if (
        searchOptionsOpen
        && searchOptionsRef.current
        && !searchOptionsRef.current.contains(ev.target as Node)
      ) {
        setSearchOptionsOpen(false);
      }
      if (
        historyMenuOpen
        && historyMenuRef.current
        && !historyMenuRef.current.contains(ev.target as Node)
      ) {
        setHistoryMenuOpen(false);
      }
      if (
        scopeMenuOpen
        && scopeMenuRef.current
        && !scopeMenuRef.current.contains(ev.target as Node)
      ) {
        setScopeMenuOpen(false);
      }
      if (
        toolsMenuOpen
        && toolsMenuRef.current
        && !toolsMenuRef.current.contains(ev.target as Node)
      ) {
        closeToolsMenu();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setSearchOptionsOpen(false);
        setHistoryMenuOpen(false);
        setScopeMenuOpen(false);
        closeToolsMenu();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [searchOptionsOpen, historyMenuOpen, scopeMenuOpen, toolsMenuOpen, closeToolsMenu]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchServerDiscoverHistory(ownerKey, controller.signal)
      .then((remoteItems) => {
        if (remoteItems.length > 0) {
          setHistoryList(syncDiscoverHistoryFromServer(ownerKey, remoteItems));
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [ownerKey]);

  useEffect(() => {
    if (prevOwnerKeyRef.current === ownerKey) return;
    prevOwnerKeyRef.current = ownerKey;
    setHistoryList(listDiscoverHistory(ownerKey));
    if (isStreaming) return;
    const nextSnap = loadActiveDiscoverSession(ownerKey);
    if (nextSnap) {
      applySessionSnapshot(nextSnap);
    } else {
      returnToDiscoverHome();
    }
  }, [ownerKey, isStreaming, applySessionSnapshot, returnToDiscoverHome]);

  const buildSnapshotPayload = useCallback(
    (scrollTop: number): DiscoverSessionSnapshot => ({
      version: 1,
      savedAt: Date.now(),
      historyId: buildDiscoverHistoryId(query, scope, source),
      input,
      query,
      source,
      scope,
      papers,
      sourceStates,
      activeSourcesOrder,
      hasCompleted,
      graphData,
      graphExtras,
      brief: briefState,
      batchTldrMap,
      showBatchTldr,
      quickSummaryMap,
      rewriteSuggestion,
      rewriteEditedText,
      rewriteDismissed,
      viewMode,
      activeClusterId,
      filterSource,
      sortMode,
      onlyWithCode,
      onlyOpenAccess,
      onlyTopVenue,
      paperTypeFilter,
      minCitations,
      timeWindow,
      foldedExpanded,
      selectedPapersMap,
      scrollTop,
    }),
    [
      input,
      query,
      source,
      scope,
      papers,
      sourceStates,
      activeSourcesOrder,
      hasCompleted,
      graphData,
      graphExtras,
      briefState,
      batchTldrMap,
      showBatchTldr,
      quickSummaryMap,
      rewriteSuggestion,
      rewriteEditedText,
      rewriteDismissed,
      viewMode,
      activeClusterId,
      filterSource,
      sortMode,
      onlyWithCode,
      onlyOpenAccess,
      onlyTopVenue,
      paperTypeFilter,
      minCitations,
      timeWindow,
      foldedExpanded,
      selectedPapersMap,
    ],
  );

  useEffect(() => {
    if (!hasActiveSearch) return;
    const scrollTop =
      mainScrollRef.current?.scrollTop ?? pendingScrollTopRef.current ?? 0;
    saveActiveDiscoverSession(ownerKey, buildSnapshotPayload(scrollTop));
  }, [ownerKey, hasActiveSearch, buildSnapshotPayload]);

  useEffect(() => {
    if (!hasActiveSearch || isStreaming || (papers.length === 0 && !hasCompleted)) {
      return;
    }
    const timer = window.setTimeout(() => {
      const scrollTop = mainScrollRef.current?.scrollTop ?? 0;
      const snap = buildSnapshotPayload(scrollTop);
      void saveDiscoverHistorySnapshot(ownerKey, snap).then((updated) => {
        setHistoryList(updated);
      });
      const meta = buildDiscoverHistoryMeta(snap);
      void saveServerDiscoverHistory(ownerKey, meta, snap)
        .then((remoteItems) => {
          if (remoteItems.length > 0) {
            setHistoryList(syncDiscoverHistoryFromServer(ownerKey, remoteItems));
          }
        })
        .catch(() => undefined);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [ownerKey, hasActiveSearch, isStreaming, hasCompleted, papers.length, buildSnapshotPayload]);

  useEffect(() => {
    if (!hasActiveSearch || papers.length === 0) return;
    const target = pendingScrollTopRef.current;
    if (target === null) return;
    pendingScrollTopRef.current = null;
    const raf = window.requestAnimationFrame(() => {
      if (mainScrollRef.current) {
        mainScrollRef.current.scrollTop = target;
        setIsScrolled(target > 180);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [hasActiveSearch, papers.length]);

  const activeClusterLabel = useMemo(() => {
    if (!activeClusterId) return null;
    return graphData?.summary.clusters.find((c) => c.id === activeClusterId)?.label ?? activeClusterId;
  }, [activeClusterId, graphData]);

  const hasAnyFilter =
    Boolean(filterSource)
    || Boolean(activeClusterId)
    || onlyWithCode
    || onlyOpenAccess
    || onlyTopVenue
    || paperTypeFilter !== "all"
    || minCitations > 0
    || timeWindow !== "all";

  const sortModeLabel =
    sortMode === "recency"
      ? m.dp_sort_recency()
      : sortMode === "citations"
        ? m.dp_sort_citations()
        : sortMode === "votes"
          ? m.dp_sort_votes()
          : m.dp_sort_relevance();

  const clearAllFilters = () => {
    setFilterSource(null);
    setActiveClusterId(null);
    setOnlyWithCode(false);
    setOnlyOpenAccess(false);
    setOnlyTopVenue(false);
    setPaperTypeFilter("all");
    setMinCitations(0);
    setTimeWindow("all");
  };

  const retryAllFailed = () => {
    for (const s of errorSources) {
      void retrySource(s);
    }
  };

  const triggerManualRewrite = () => {
    const qText = input.trim() || query;
    if (qText.length < 2 || rewriteLoading) return;
    setRewriteDismissed(false);
    setRewriteLoading(true);
    rewriteDiscoverQuery(
      qText,
      scope,
      undefined,
      selectedDiscoverModelRef.current ?? undefined,
    )
      .then((res) => {
        setRewriteSuggestion({ ...res, needsRewrite: true });
        setRewriteEditedText(res.booleanQuery || res.englishQuery || qText);
        setRewriteLoading(false);
      })
      .catch(() => setRewriteLoading(false));
  };

  const applyRewriteSearch = () => {
    const candidate = rewriteEditedText
      .replace(/[()"]/g, " ")
      .replace(/\b(?:AND|OR|NOT)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const nextQ = candidate.length >= 2 ? candidate : rewriteSuggestion?.englishQuery || query;
    const nextScope =
      rewriteSuggestion?.suggestedScope && rewriteSuggestion.suggestedScope !== "all"
        ? rewriteSuggestion.suggestedScope
        : undefined;
    setRewriteDismissed(true);
    runSearchWithQuery(nextQ, nextScope);
  };

  const toggleKeywordInRewrite = (kw: string) => {
    setRewriteEditedText((prev) => {
      if (prev.toLowerCase().includes(kw.toLowerCase())) {
        return prev;
      }
      return prev.trim() ? `${prev.trim()} OR "${kw}"` : `"${kw}"`;
    });
  };

  const handleCopyBatchBibtex = async () => {
    if (selectedPapers.length === 0) return;
    await navigator.clipboard.writeText(formatBatchBibtex(selectedPapers)).catch(() => undefined);
    setBatchCopiedBibtex(true);
    window.setTimeout(() => setBatchCopiedBibtex(false), 1800);
  };

  const handleDownloadBatchBibtex = () => {
    if (selectedPapers.length === 0) return;
    const blob = new Blob([formatBatchBibtex(selectedPapers)], {
      type: "application/x-bibtex;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slugifyProjectFolder(query || "papers")}.bib`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleTopExport = async (
    format: "html" | "bundle" | "svg" | "png" | "bibtex",
  ) => {
    if (exportBusy || corePapers.length === 0) return;
    closeToolsMenu();
    const baseName = sanitizeExportFilename(query || "paper-discover", "paper-discover");
    const palette = resolveExportPalette();
    try {
      setExportBusy(true);
      if (format === "html") {
        const html = buildInteractiveDiscoverHtml({
          query,
          scope,
          papers: corePapers,
          graph: graphData?.graph ?? null,
          graphExtras,
          summary: graphData?.summary ?? null,
          briefText: briefState.briefText,
          batchTldrMap,
          palette,
        });
        downloadTextFile(html, `${baseName}-interactive.html`, "text/html;charset=utf-8");
      } else if (format === "bundle") {
        const md = buildResearchBundleMarkdown({
          query,
          scope,
          papers: corePapers,
          graph: graphData?.graph ?? null,
          graphExtras,
          summary: graphData?.summary ?? null,
          briefText: briefState.briefText,
          batchTldrMap,
        });
        downloadTextFile(md, `${baseName}-bundle.md`, "text/markdown;charset=utf-8");
      } else if (format === "svg" && graphData) {
        const nodeMap = new Map(graphData.graph.nodes.map((n) => [n.key, n]));
        for (const n of graphExtras.extraNodes) {
          if (!nodeMap.has(n.key)) nodeMap.set(n.key, n);
        }
        const edgeMap = new Map(graphData.graph.edges.map((e) => [e.id, e]));
        for (const e of graphExtras.extraEdges) {
          if (!edgeMap.has(e.id)) edgeMap.set(e.id, e);
        }
        const svg = buildGraphSvg({
          nodes: [...nodeMap.values()],
          edges: [...edgeMap.values()],
          query,
          palette,
        });
        downloadTextFile(svg, `${baseName}-graph.svg`, "image/svg+xml;charset=utf-8");
      } else if (format === "png" && graphData) {
        const nodeMap = new Map(graphData.graph.nodes.map((n) => [n.key, n]));
        for (const n of graphExtras.extraNodes) {
          if (!nodeMap.has(n.key)) nodeMap.set(n.key, n);
        }
        const edgeMap = new Map(graphData.graph.edges.map((e) => [e.id, e]));
        for (const e of graphExtras.extraEdges) {
          if (!edgeMap.has(e.id)) edgeMap.set(e.id, e);
        }
        const svg = buildGraphSvg({
          nodes: [...nodeMap.values()],
          edges: [...edgeMap.values()],
          query,
          palette,
        });
        const blob = await renderSvgToPngBlob(svg, palette.background, 2);
        downloadBlobFile(blob, `${baseName}-graph.png`);
      } else if (format === "bibtex") {
        downloadTextFile(
          formatBatchBibtex(corePapers),
          `${baseName}.bib`,
          "application/x-bibtex;charset=utf-8",
        );
      }
    } catch (err: unknown) {
      setWorkflowNotice({
        kind: "error",
        text: err instanceof Error ? m.dp_export_failed({ error: err.message }) : m.dp_export_failed_short(),
      });
    } finally {
      setExportBusy(false);
    }
  };

  const openCreateProjectModal = (seed: {
    briefText?: string;
    starterPapers: LiteratureHit[];
    anchors: AnchorHighlight[];
  }) => {
    setCreateProjectSeed(seed);
    setNewProjectName(m.dp_new_project_prefix({ topic: (query || m.dp_default_topic()).trim().slice(0, 24) }));
    setCreateProjectError(null);
  };

  const handleConfirmCreateProject = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!createProjectSeed || creatingProject) return;
    const trimmedName = newProjectName.trim();
    if (!trimmedName) {
      setCreateProjectError(m.dp_project_name_required());
      return;
    }
    setCreatingProject(true);
    setCreateProjectError(null);
    try {
      const baseSlug = slugifyProjectFolder(trimmedName);
      let finalPath = `~/MobileSci/${baseSlug}`;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate =
          attempt === 0 ? finalPath : `~/MobileSci/${baseSlug}-${attempt + 1}`;
        const status = await getProjectPathStatus(candidate).catch(() => null);
        if (!status || !status.exists) {
          finalPath = candidate;
          break;
        }
        if (attempt === 4) {
          finalPath = `~/MobileSci/${baseSlug}-${Date.now().toString(36).slice(-4)}`;
        }
      }

      const created = await createProject({
        name: trimmedName,
        path: finalPath,
        creationMode: "blank",
        createFolder: true,
        requireNewFolder: true,
        initializeGit: true,
        githubSyncEnabled: false,
        locale: "zh",
      });
      await queryClient.invalidateQueries({ queryKey: ["projects"] });

      const files: File[] = [];
      if (createProjectSeed.briefText) {
        files.push(briefToMarkdownFile(query, createProjectSeed.briefText));
      }
      if (
        createProjectSeed.anchors.length > 0
        || createProjectSeed.starterPapers.length > 0
      ) {
        files.push(
          starterRoadmapToMarkdownFile(
            query,
            createProjectSeed.anchors,
            createProjectSeed.starterPapers,
          ),
        );
      }
      const papersToSeed = (
        createProjectSeed.starterPapers.length > 0
          ? createProjectSeed.starterPapers
          : corePapers.slice(0, 5)
      ).slice(0, 6);
      for (const p of papersToSeed) {
        files.push(paperToMarkdownFile(p));
      }
      if (files.length > 0) {
        await prepareMaterialAttachments(created.project.id, pendingMaterials(files));
      }

      const generation = getWorkspaceGeneration();
      stageComposerDraft(
        generation,
        `${created.project.id}:new`,
        m.dp_create_project_prompt({ query, count: papersToSeed.length }),
      );
      setCreateProjectSeed(null);
      void navigate({
        to: "/projects/$projectId",
        params: { projectId: created.project.id },
      });
    } catch (err: unknown) {
      setCreateProjectError(err instanceof Error ? err.message : m.dp_create_project_failed());
    } finally {
      setCreatingProject(false);
    }
  };

  return (
    <PlatformFrame title={m.dp_page_title()}>
      <main
        ref={mainScrollRef}
        onScroll={(ev) => {
          const nextTop = ev.currentTarget.scrollTop;
          const nextScrolled = nextTop > 180;
          if (nextScrolled !== isScrolled) setIsScrolled(nextScrolled);
          if (hasActiveSearch) {
            updateActiveDiscoverScrollTop(ownerKey, nextTop);
          }
        }}
        className={`min-h-0 flex-1 overflow-y-auto px-7 ${
          hasActiveSearch ? "pt-0 pb-6 scroll-pt-36" : "py-10"
        } [@media((max-width:_960px))]:px-5 max-sm:px-4`}
      >
        <div className="mx-auto max-w-280">
          {!hasActiveSearch && (
            <header className="mb-5">
              <h1 className="product-page-title m-0">{m.dp_hero_title()}</h1>
            </header>
          )}

          <div
            className={
              hasActiveSearch
                ? "discover-sticky-shell sticky top-0 z-20 -mx-7 bg-background/95 px-7 pt-3 pb-2 backdrop-blur-md [@media((max-width:_960px))]:-mx-5 [@media((max-width:_960px))]:px-5 max-sm:-mx-4 max-sm:px-4"
                : ""
            }
          >
            <form
              onSubmit={submit}
              className={
                hasActiveSearch
                  ? `discover-sticky-card rounded-xl border border-border bg-background px-4 py-2.5 backdrop-blur-xs ${
                      isScrolled ? "shadow-card" : "shadow-hairline"
                    }`
                  : "rounded-xl border border-border bg-background p-2 ps-4 shadow-hairline transition-shadow focus-within:border-primary"
              }
            >
              <div className="flex flex-wrap items-center gap-2.5">
                {hasActiveSearch && (
                  <button
                    type="button"
                    onClick={returnToDiscoverHome}
                    title={m.dp_back_home()}
                    aria-label={m.dp_back_home()}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
                  >
                    <ArrowLeft size={14} />
                  </button>
                )}
                <Search className="shrink-0 text-muted" size={hasActiveSearch ? 18 : 20} />
                <input
                  autoFocus
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  className={`min-w-0 flex-1 border-0 bg-transparent px-0 focus:border-0 ${
                    hasActiveSearch ? "py-1.5 text-sm" : "py-2 text-base"
                  }`}
                  placeholder={m.dp_search_ph()}
                />
                {!hasActiveSearch && (
                  <>
                    <div ref={searchOptionsRef} className="relative inline-flex items-center">
                      <button
                        type="button"
                        aria-expanded={searchOptionsOpen}
                        aria-label={m.dp_sources_scope_aria()}
                        title={m.dp_sources_scope_aria()}
                        onClick={() => {
                          setHistoryMenuOpen(false);
                          setSearchOptionsOpen((v) => !v);
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                          source !== "all" || scope !== "all" || searchOptionsOpen
                            ? "border-primary bg-primary-subtle font-medium text-primary"
                            : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
                        }`}
                      >
                        <SlidersHorizontal size={14} />
                        {(source !== "all" || scope !== "all") && (
                          <span>
                            {[
                              source !== "all" ? sources.find((s) => s.id === source)?.label : null,
                              scope !== "all" ? scopes.find((s) => s.id === scope)?.label : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        )}
                      </button>
                      {searchOptionsOpen && (
                        <div
                          role="region"
                          aria-label={m.dp_scope_channel_aria()}
                          className="absolute top-full right-0 z-30 mt-2 w-104 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-3.5 text-xs shadow-elevated"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-text">{m.dp_scope_heading()}</span>
                            {(source !== "all" || scope !== "all") && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSource("all");
                                  setScope("all");
                                }}
                                className="text-primary hover:underline"
                              >
                                {m.dp_reset_default()}
                              </button>
                            )}
                          </div>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {scopes.map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                onClick={() => setScope(item.id)}
                                className={`rounded-md border px-2.5 py-1 ${
                                  scope === item.id
                                    ? "border-primary bg-primary-subtle font-medium text-primary"
                                    : "border-border-variant bg-surface text-subtext hover:border-primary"
                                }`}
                              >
                                {item.label}
                              </button>
                            ))}
                          </div>
                          <div className="mt-3 border-t border-border-variant pt-3">
                            <span className="font-medium text-text">{m.dp_sources_heading()}</span>
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {sources.map((item) => (
                                <button
                                  key={item.id}
                                  type="button"
                                  onClick={() => setSource(item.id)}
                                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
                                    source === item.id
                                      ? "border-primary bg-primary-subtle font-medium text-primary"
                                      : "border-border-variant bg-surface text-subtext hover:border-primary"
                                  }`}
                                >
                                  {item.id !== "all" && <LitSourceLogo source={item.id} size={13} decorative />}
                                  {item.label}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                    {historyList.length > 0 && (
                      <div ref={historyMenuRef} className="relative inline-flex items-center">
                        <button
                          type="button"
                          aria-haspopup="menu"
                          aria-expanded={historyMenuOpen}
                          aria-label={m.dp_recent_searches()}
                          title={`${m.dp_recent_searches()} (${historyList.length})`}
                          onClick={() => {
                            setSearchOptionsOpen(false);
                            setHistoryMenuOpen((v) => !v);
                          }}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                            historyMenuOpen
                              ? "border-primary bg-primary-subtle font-medium text-primary"
                              : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
                          }`}
                        >
                          <History size={14} />
                          <span className="tabular-nums">{historyList.length}</span>
                        </button>
                        {historyMenuOpen && (
                          <div
                            role="menu"
                            aria-label={m.dp_recent_searches()}
                            className="absolute top-full right-0 z-30 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-2.5 text-xs shadow-elevated"
                          >
                            <div className="mb-2 flex items-center justify-between border-b border-border-variant pb-2">
                              <span className="font-medium text-text">{m.dp_recent_searches()} ({historyList.length})</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setHistoryMenuOpen(false);
                                  void handleClearHistory();
                                }}
                                className="text-muted hover:text-text"
                              >
                                {m.dp_clear()}
                              </button>
                            </div>
                            <div className="max-h-72 space-y-1 overflow-y-auto">
                              {historyList.map((item) => (
                                <div
                                  key={item.id}
                                  className="group flex items-start justify-between gap-2 rounded-lg border border-border-variant bg-surface px-2.5 py-2 transition-colors hover:border-primary"
                                >
                                  <button
                                    type="button"
                                    disabled={restoringHistoryId === item.id}
                                    onClick={() => {
                                      setHistoryMenuOpen(false);
                                      void handleRestoreHistory(item);
                                    }}
                                    className="min-w-0 flex-1 bg-transparent p-0 text-left disabled:opacity-60"
                                  >
                                    <div className="truncate font-medium text-text">
                                      {item.query}
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                                      <span>{m.dp_count_papers({ count: item.corePaperCount })}</span>
                                      {item.scope !== "all" && (
                                        <span>· {SCOPE_SHORT_LABEL[item.scope]}</span>
                                      )}
                                      {item.source !== "all" && (
                                        <span>· {LIT_SOURCE_NAME[item.source]}</span>
                                      )}
                                      {item.hasGraph && (
                                        <span className="rounded bg-background px-1.5 py-0.5 text-subtext">
                                          {m.dp_has_graph()}
                                        </span>
                                      )}
                                      {item.hasBrief && (
                                        <span className="rounded bg-primary-subtle px-1.5 py-0.5 text-primary">
                                          {m.dp_has_brief()}
                                        </span>
                                      )}
                                      <span>{formatRelativeTimeZh(item.updatedAt)}</span>
                                    </div>
                                  </button>
                                  <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                                    <button
                                      type="button"
                                      title={m.dp_rerun_tip()}
                                      aria-label={m.dp_rerun_aria({ query: item.query })}
                                      onClick={() => {
                                        setHistoryMenuOpen(false);
                                        handleRefreshHistory(item);
                                      }}
                                      className="rounded p-1 text-muted hover:bg-background hover:text-primary"
                                    >
                                      <RefreshCw size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      title={m.dp_delete_tip()}
                                      aria-label={m.dp_delete_aria({ query: item.query })}
                                      onClick={() => void handleDeleteHistory(item.id)}
                                      className="rounded p-1 text-muted hover:bg-background hover:text-accent-red"
                                    >
                                      <X size={12} />
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
                {hasActiveSearch && (
                  <div className="flex shrink-0 items-center gap-1">
                    <div ref={scopeMenuRef} className="relative inline-flex items-center">
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={scopeMenuOpen}
                        onClick={() => {
                          setScopeMenuOpen((v) => !v);
                          closeToolsMenu();
                        }}
                        className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
                          scopeMenuOpen
                            ? "bg-surface font-medium text-text"
                            : "text-subtext hover:bg-surface hover:text-text"
                        }`}
                      >
                        <span className="max-w-28 truncate">
                          {scopes.find((item) => item.id === scope)?.label ?? m.disc_scope_all()}
                        </span>
                        <ChevronDown
                          size={12}
                          className={scopeMenuOpen ? "rotate-180 transition-transform" : "transition-transform"}
                        />
                      </button>
                      {scopeMenuOpen && (
                        <div
                          role="menu"
                          aria-label={m.dp_scope_heading()}
                          className="absolute top-full right-0 z-30 mt-2 w-52 rounded-xl border border-border bg-background p-1.5 text-xs shadow-elevated"
                        >
                          {scopes.map((item) => {
                            const selected = scope === item.id;
                            const count = disambiguationOptions.find((opt) => opt.scope === item.id)?.count;
                            return (
                              <button
                                key={item.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                onClick={() => {
                                  changeActiveScope(item.id);
                                  setScopeMenuOpen(false);
                                }}
                                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-text hover:bg-surface"
                              >
                                <span className={selected ? "font-medium text-primary" : ""}>{item.label}</span>
                                <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-muted">
                                  {count !== undefined && <span>{count}</span>}
                                  {selected && <Check size={13} className="text-primary" />}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <div ref={toolsMenuRef} className="relative inline-flex items-center">
                      <button
                        type="button"
                        aria-label={m.dp_more_tools_aria()}
                        aria-haspopup="menu"
                        aria-expanded={toolsMenuOpen}
                        title={m.dp_more_tools_tip()}
                        onClick={() => {
                          setScopeMenuOpen(false);
                          if (toolsMenuOpen) closeToolsMenu();
                          else {
                            setToolsMenuPage("root");
                            setToolsMenuOpen(true);
                          }
                        }}
                        className={`relative inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${
                          toolsMenuOpen
                            ? "bg-surface font-medium text-text"
                            : "text-subtext hover:bg-surface hover:text-text"
                        }`}
                      >
                        {isStreaming ? (
                          <>
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-blue" aria-hidden="true" />
                            <span className="tabular-nums text-subtext">
                              {doneSourcesCount}/{activeSourcesOrder.length}
                            </span>
                          </>
                        ) : (
                          <>
                            <MoreHorizontal size={15} />
                            {errorCount > 0 && (
                              <span
                                className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent-amber"
                                aria-hidden="true"
                              />
                            )}
                          </>
                        )}
                      </button>
                      {toolsMenuOpen && (
                        <div
                          role="menu"
                          aria-label={m.dp_more_tools_aria()}
                          className="absolute top-full right-0 z-30 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-1.5 text-xs shadow-elevated"
                        >
                          {toolsMenuPage === "root" && (
                            <div className="flex flex-col gap-0.5">
                              <button
                                type="button"
                                role="menuitem"
                                disabled={rewriteLoading}
                                onClick={() => {
                                  triggerManualRewrite();
                                  closeToolsMenu();
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-text hover:bg-surface disabled:opacity-50"
                              >
                                <Wand2 size={14} className="shrink-0 text-subtext" />
                                <span className="flex-1">{rewriteLoading ? m.dp_rewriting() : m.dp_rewrite()}</span>
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                disabled={subscribingRadar}
                                onClick={() => {
                                  void handleSubscribeTopicRadar();
                                  closeToolsMenu();
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-text hover:bg-surface disabled:opacity-50"
                              >
                                <BellPlus size={14} className="shrink-0 text-subtext" />
                                <span className="flex-1">{subscribingRadar ? m.dp_saving() : m.dp_subscribe_radar()}</span>
                              </button>
                              {(activeSourcesOrder.length > 0 || (papers.length > 0 && !isStreaming) || historyList.length > 0) && (
                                <div className="my-1 border-t border-border-variant" />
                              )}
                              {activeSourcesOrder.length > 0 && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => setToolsMenuPage("sources")}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-text hover:bg-surface"
                                >
                                  <span
                                    className={`h-2 w-2 shrink-0 rounded-full ${
                                      isStreaming
                                        ? "animate-pulse bg-accent-blue"
                                        : errorCount > 0
                                          ? "bg-accent-amber"
                                          : "bg-accent-green"
                                    }`}
                                    aria-hidden="true"
                                  />
                                  <span className="flex-1">{m.dp_source_status()}</span>
                                  <span className="tabular-nums text-muted">
                                    {isStreaming
                                      ? `${doneSourcesCount}/${activeSourcesOrder.length}`
                                      : m.dp_hits_ratio({ hit: hitSources.length, total: activeSourcesOrder.length })}
                                  </span>
                                  <ChevronRight size={13} className="shrink-0 text-muted" />
                                </button>
                              )}
                              {papers.length > 0 && !isStreaming && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={exportBusy}
                                  onClick={() => setToolsMenuPage("export")}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-text hover:bg-surface disabled:opacity-50"
                                >
                                  <Download size={14} className="shrink-0 text-subtext" />
                                  <span className="flex-1">{exportBusy ? m.dp_exporting() : m.graph_export_btn()}</span>
                                  <ChevronRight size={13} className="shrink-0 text-muted" />
                                </button>
                              )}
                              {historyList.length > 0 && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => setToolsMenuPage("history")}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-text hover:bg-surface"
                                >
                                  <History size={14} className="shrink-0 text-subtext" />
                                  <span className="flex-1">{m.dp_recent_searches()}</span>
                                  <span className="tabular-nums text-muted">{historyList.length}</span>
                                  <ChevronRight size={13} className="shrink-0 text-muted" />
                                </button>
                              )}
                            </div>
                          )}
                          {toolsMenuPage === "sources" && (
                            <div className="p-1">
                              <div className="mb-2 flex items-center justify-between gap-2 border-b border-border-variant pb-2">
                                <button
                                  type="button"
                                  onClick={() => setToolsMenuPage("root")}
                                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-subtext hover:bg-surface hover:text-text"
                                >
                                  <ArrowLeft size={12} />
                                  <span>{m.dp_back()}</span>
                                </button>
                                <span className="font-medium text-text">{m.dp_source_status()}</span>
                                {errorCount > 0 && !isStreaming ? (
                                  <button
                                    type="button"
                                    onClick={retryAllFailed}
                                    className="inline-flex items-center gap-1 rounded border border-border-variant bg-surface px-2 py-0.5 text-primary hover:border-primary"
                                  >
                                    <RefreshCw size={11} />
                                    {m.dp_retry_failed_sources()}
                                  </button>
                                ) : (
                                  <span className="w-8" />
                                )}
                              </div>
                              <div className="mb-2 text-subtext">
                                {[
                                  m.dp_stat_hit({ count: hitSources.length }),
                                  emptySources.length > 0 ? m.dp_stat_empty({ count: emptySources.length }) : null,
                                  errorCount > 0 ? m.dp_stat_error({ count: errorCount }) : null,
                                  disabledSources.length > 0 ? m.dp_stat_disabled({ count: disabledSources.length }) : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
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
                                      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${
                                        isFiltered
                                          ? "border-primary bg-primary-subtle text-primary"
                                          : state.status === "error"
                                            ? "border-border-variant bg-accent-red-subtle text-accent-red"
                                            : "border-border-variant bg-surface text-subtext"
                                      }`}
                                    >
                                      <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden="true" />
                                      <button
                                        type="button"
                                        disabled={state.status !== "ok" || state.count === 0}
                                        onClick={() => setFilterSource((cur) => (cur === src ? null : src))}
                                        className="inline-flex items-center gap-1 bg-transparent p-0 text-xs text-inherit disabled:cursor-default"
                                      >
                                        <LitSourceLogo source={src} size={12} decorative />
                                        <span>{LIT_SOURCE_NAME[src]}</span>
                                        {state.status === "ok" && (
                                          <span className="font-medium text-text">{state.count}</span>
                                        )}
                                        {state.status === "error" && <span>{m.dp_error_label()}</span>}
                                      </button>
                                      {state.status === "error" && (
                                        <button
                                          type="button"
                                          onClick={() => void retrySource(src)}
                                          aria-label={m.dp_retry_source_aria({ name: LIT_SOURCE_NAME[src] })}
                                          className="ml-0.5 inline-flex items-center rounded-sm p-0.5 text-accent-red hover:bg-background"
                                        >
                                          <RefreshCw size={11} />
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                              <div className="mt-2.5 flex items-center justify-end border-t border-border-variant pt-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setShowDatabases((open) => !open);
                                    closeToolsMenu();
                                  }}
                                  className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                                >
                                  {showDatabases ? m.dp_hide_databases() : m.dp_show_databases()}
                                </button>
                              </div>
                            </div>
                          )}
                          {toolsMenuPage === "export" && (
                            <div className="flex flex-col gap-0.5 p-1">
                              <div className="mb-1 flex items-center justify-between border-b border-border-variant pb-2">
                                <button
                                  type="button"
                                  onClick={() => setToolsMenuPage("root")}
                                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-subtext hover:bg-surface hover:text-text"
                                >
                                  <ArrowLeft size={12} />
                                  <span>{m.dp_back()}</span>
                                </button>
                                <span className="font-medium text-text">{m.graph_export_btn()}</span>
                                <span className="w-8" />
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  closeToolsMenu();
                                  void handleTopExport("html");
                                }}
                                className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface"
                              >
                                <span className="font-medium text-text">{m.dp_exp_html_t()}</span>
                                <span className="text-muted">{m.dp_exp_html_d()}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  closeToolsMenu();
                                  void handleTopExport("bundle");
                                }}
                                className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface"
                              >
                                <span className="font-medium text-text">{m.dp_exp_pack_t()}</span>
                                <span className="text-muted">{m.dp_exp_pack_d()}</span>
                              </button>
                              <button
                                type="button"
                                disabled={!graphData}
                                onClick={() => {
                                  closeToolsMenu();
                                  void handleTopExport("svg");
                                }}
                                className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface disabled:opacity-45"
                              >
                                <span className="font-medium text-text">{m.dp_exp_svg_t()}</span>
                                <span className="text-muted">{m.dp_exp_svg_d()}</span>
                              </button>
                              <button
                                type="button"
                                disabled={!graphData}
                                onClick={() => {
                                  closeToolsMenu();
                                  void handleTopExport("png");
                                }}
                                className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface disabled:opacity-45"
                              >
                                <span className="font-medium text-text">{m.dp_exp_png_t()}</span>
                                <span className="text-muted">{m.dp_exp_png_d()}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  closeToolsMenu();
                                  void handleTopExport("bibtex");
                                }}
                                className="flex flex-col rounded-lg border-t border-border-variant px-2.5 pt-2 pb-1.5 text-left hover:bg-surface"
                              >
                                <span className="font-medium text-primary">{m.dp_exp_bib_t()}</span>
                                <span className="text-muted">{m.dp_exp_bib_d({ count: corePapers.length })}</span>
                              </button>
                            </div>
                          )}
                          {toolsMenuPage === "history" && (
                            <div className="p-1">
                              <div className="mb-2 flex items-center justify-between border-b border-border-variant pb-2">
                                <button
                                  type="button"
                                  onClick={() => setToolsMenuPage("root")}
                                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-subtext hover:bg-surface hover:text-text"
                                >
                                  <ArrowLeft size={12} />
                                  <span>{m.dp_back()}</span>
                                </button>
                                <span className="font-medium text-text">{m.dp_recent_searches()} ({historyList.length})</span>
                                <button
                                  type="button"
                                  onClick={() => void handleClearHistory()}
                                  className="text-muted hover:text-text"
                                >
                                  {m.dp_clear()}
                                </button>
                              </div>
                              <div className="max-h-72 space-y-1 overflow-y-auto">
                                {historyList.map((item) => {
                                  const isCurrent =
                                    buildDiscoverHistoryId(query, scope, source) === item.id;
                                  return (
                                    <div
                                      key={item.id}
                                      className={`group flex items-start justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors ${
                                        isCurrent
                                          ? "border-primary bg-primary-subtle"
                                          : "border-border-variant bg-surface hover:border-primary"
                                      }`}
                                    >
                                      <button
                                        type="button"
                                        disabled={restoringHistoryId === item.id}
                                        onClick={() => {
                                          closeToolsMenu();
                                          void handleRestoreHistory(item);
                                        }}
                                        className="min-w-0 flex-1 bg-transparent p-0 text-left disabled:opacity-60"
                                      >
                                        <div className="truncate font-medium text-text">
                                          {item.query}
                                        </div>
                                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                                          <span>{m.dp_count_papers({ count: item.corePaperCount })}</span>
                                          {item.scope !== "all" && (
                                            <span>· {SCOPE_SHORT_LABEL[item.scope]}</span>
                                          )}
                                          {item.hasGraph && (
                                            <span className="rounded bg-background px-1.5 py-0.5 text-subtext">
                                              {m.dp_has_graph()}
                                            </span>
                                          )}
                                          {item.hasBrief && (
                                            <span className="rounded bg-primary-subtle px-1.5 py-0.5 text-primary">
                                              {m.dp_has_brief()}
                                            </span>
                                          )}
                                          <span>{formatRelativeTimeZh(item.updatedAt)}</span>
                                        </div>
                                      </button>
                                      <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                                        <button
                                          type="button"
                                          title={m.dp_rerun_tip()}
                                          aria-label={m.dp_rerun_aria({ query: item.query })}
                                          onClick={() => {
                                            closeToolsMenu();
                                            handleRefreshHistory(item);
                                          }}
                                          className="rounded p-1 text-muted hover:bg-background hover:text-primary"
                                        >
                                          <RefreshCw size={12} />
                                        </button>
                                        <button
                                          type="button"
                                          title={m.dp_delete_tip()}
                                          aria-label={m.dp_delete_aria({ query: item.query })}
                                          onClick={() => void handleDeleteHistory(item.id)}
                                          className="rounded p-1 text-muted hover:bg-background hover:text-accent-red"
                                        >
                                          <X size={12} />
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
                <button
                  className={`rounded-lg bg-primary font-medium text-background ${
                    hasActiveSearch ? "px-3.5 py-1.5 text-xs" : "px-4 py-2 text-sm"
                  }`}
                  type="submit"
                >
                  {m.dp_search_btn()}
                </button>
              </div>

              {hasActiveSearch && (isScrolled || hasAnyFilter || sortMode !== "relevance") && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border-variant pt-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-surface px-2 py-0.5 text-subtext">
                      {m.dp_sort_prefix({ label: sortModeLabel })}
                    </span>
                    {filterSource && (
                      <button
                        type="button"
                        onClick={() => setFilterSource(null)}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 font-medium text-primary"
                      >
                        {m.dp_only_source({ name: LIT_SOURCE_NAME[filterSource] })}
                      </button>
                    )}
                    {activeClusterLabel && (
                      <button
                        type="button"
                        onClick={() => setActiveClusterId(null)}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 font-medium text-primary"
                      >
                        {m.dp_cluster_chip({ label: activeClusterLabel })}
                      </button>
                    )}
                    {onlyWithCode && (
                      <button
                        type="button"
                        onClick={() => setOnlyWithCode(false)}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 text-primary"
                      >
                        {m.dp_chip_code()}
                      </button>
                    )}
                    {onlyOpenAccess && (
                      <button
                        type="button"
                        onClick={() => setOnlyOpenAccess(false)}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 text-primary"
                      >
                        {m.dp_chip_oa()}
                      </button>
                    )}
                    {onlyTopVenue && (
                      <button
                        type="button"
                        onClick={() => setOnlyTopVenue(false)}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 text-primary"
                      >
                        {m.dp_chip_top()}
                      </button>
                    )}
                    {paperTypeFilter !== "all" && (
                      <button
                        type="button"
                        onClick={() => setPaperTypeFilter("all")}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 text-primary"
                      >
                        {m.dp_chip_type({ type: paperTypeFilter })}
                      </button>
                    )}
                    {minCitations > 0 && (
                      <button
                        type="button"
                        onClick={() => setMinCitations(0)}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 text-primary"
                      >
                        {m.dp_chip_cites({ count: minCitations })}
                      </button>
                    )}
                    {timeWindow !== "all" && (
                      <button
                        type="button"
                        onClick={() => setTimeWindow("all")}
                        className="rounded-full bg-primary-subtle px-2 py-0.5 text-primary"
                      >
                        {timeWindow === "1y" ? m.dp_time_1y() : m.dp_time_3y()} ✕
                      </button>
                    )}
                    {hasAnyFilter && (
                      <button
                        type="button"
                        onClick={clearAllFilters}
                        className="text-muted hover:text-primary"
                      >
                        {m.dp_reset_filters()}
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isStreaming || corePapers.length === 0}
                      onClick={() => {
                        if (viewMode === "list") openKnowledgeGraph();
                        else setViewMode("list");
                      }}
                      className="inline-flex items-center gap-1 rounded border border-border-variant bg-surface px-2 py-0.5 text-subtext hover:border-primary hover:text-primary disabled:opacity-50"
                    >
                      <Network size={12} />
                      {viewMode === "list"
                        ? graphLoading
                          ? m.dp_graph_building()
                          : graphData
                            ? m.dp_graph_switch()
                            : m.dp_graph_generate()
                        : m.dp_back_to_list()}
                    </button>
                    {isScrolled && (
                      <button
                        type="button"
                        onClick={() =>
                          mainScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })
                        }
                        className="inline-flex items-center gap-1 rounded border border-border-variant bg-surface px-2 py-0.5 text-subtext hover:border-primary hover:text-primary"
                      >
                        <ArrowUp size={12} />
                        {m.dp_scroll_top()}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </form>
          </div>

          {hasActiveSearch && rewriteSuggestion?.needsRewrite && !rewriteDismissed && (
            <section
              aria-label={m.dp_ai_rewrite_aria()}
              className="mt-2 rounded-lg border border-primary/30 bg-primary-subtle px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary">
                  <Wand2 size={12} />
                  {m.dp_ai_rewrite_label()}
                </span>
                <input
                  aria-label={m.dp_rewrite_input_aria()}
                  value={rewriteEditedText}
                  onChange={(e) => setRewriteEditedText(e.target.value)}
                  className="min-w-60 flex-1 rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs text-text"
                />
                <button
                  type="button"
                  onClick={applyRewriteSearch}
                  className="rounded-md bg-primary px-2.5 py-1 font-medium text-background hover:opacity-90"
                >
                  {m.dp_rewrite_apply()}
                </button>
                <button
                  type="button"
                  title={m.dp_rewrite_keep()}
                  aria-label={m.dp_rewrite_keep()}
                  onClick={() => setRewriteDismissed(true)}
                  className="rounded p-1 text-muted hover:bg-background hover:text-text"
                >
                  <X size={13} />
                </button>
              </div>
              {rewriteSuggestion.keywords.length > 0 && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {rewriteSuggestion.keywords.map((kw) => (
                    <button
                      key={kw}
                      type="button"
                      onClick={() => toggleKeywordInRewrite(kw)}
                      className="rounded-full border border-border-variant bg-background px-2 py-0.5 text-subtext hover:border-primary hover:text-primary"
                    >
                      + {kw}
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {(!hasActiveSearch || showDatabases) && <DatabaseIntroductions defaultExpanded={showDatabases} />}

          {!hasActiveSearch && (
            <DiscoverEmptyRadar
              ownerKey={ownerKey}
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
                    {m.dp_view_project()}
                  </Link>
                )}
                {workflowNotice.workflowsLink && (
                  <Link
                    to="/workflows"
                    className="font-medium text-primary no-underline hover:underline"
                  >
                    {m.dp_view_workflows()}
                  </Link>
                )}
                <button
                  type="button"
                  onClick={() => setWorkflowNotice(null)}
                  className="text-muted hover:text-text"
                >
                  {m.disc_close()}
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
              papers={corePapers}
              summary={graphData?.summary ?? null}
              llmSettings={llmSettingsQuery.data ?? null}
              selectedModel={selectedDiscoverModel}
              onSelectModel={handleSelectDiscoverModel}
              isAdmin={Boolean(auth?.user?.isAdmin)}
              clusteringLoading={clusteringLoading}
              activeClusterId={activeClusterId}
              savingBrief={savingBrief}
              briefState={briefState}
              onBriefStateChange={setBriefState}
              onSelectCluster={setActiveClusterId}
              onJumpToPaper={jumpToPaper}
              onFollowUpBrief={handleFollowUpBrief}
              onSaveBriefToProject={(q, text) => void handleSaveBriefToProject(q, text)}
              onCreateProjectFromDiscover={openCreateProjectModal}
            />
          )}

          {hasActiveSearch && (papers.length > 0 || hasCompleted || isStreaming) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg border border-border-variant bg-surface p-0.5 text-xs">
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
                  {m.dp_tab_list({ count: corePapers.length })}
                </button>
                <button
                  type="button"
                  disabled={isStreaming || corePapers.length === 0}
                  onClick={openKnowledgeGraph}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 disabled:opacity-50 ${
                    viewMode === "graph"
                      ? "bg-primary font-medium text-background"
                      : "text-subtext hover:text-text"
                  }`}
                >
                  <Network size={14} />
                  {graphLoading ? m.dp_graph_building() : graphData ? m.dp_tab_graph() : m.dp_graph_generate()}
                </button>
              </div>
            </div>
          )}

          {hasActiveSearch && (papers.length > 0 || hasCompleted || isStreaming) && (
            <section className="mt-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="product-page-section-title m-0">{m.dp_results_title()}</h2>
                  {indexedFilteredPapers.length !== corePapers.length && (
                    <span className="text-sm text-muted">
                      {m.dp_results_filtered({ shown: indexedFilteredPapers.length, total: corePapers.length })}
                    </span>
                  )}
                  {isStreaming && (
                    <span className="inline-flex items-center gap-1.5 text-xs text-primary">
                      <span className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary" />
                      {m.dp_syncing_more()}
                    </span>
                  )}
                </div>

                {viewMode === "list" && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setShowBatchTldr((v) => !v)}
                      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 font-medium ${
                        showBatchTldr
                          ? "border-primary bg-primary-subtle text-primary"
                          : "border-border-variant bg-background text-subtext hover:border-primary hover:text-primary"
                      }`}
                    >
                      <Sparkles size={13} />
                      {m.dp_summary_tldr()}
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyWithCode((v) => !v)}
                      className={`rounded-md border px-2.5 py-1 ${
                        onlyWithCode
                          ? "border-primary bg-primary-subtle font-medium text-primary"
                          : "border-border-variant bg-background text-subtext"
                      }`}
                    >
                      {m.dp_filter_code()}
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
                      {m.dp_filter_oa()}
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
                      {m.dp_filter_top()}
                    </button>
                    <select
                      aria-label={m.dp_filter_type_aria()}
                      value={paperTypeFilter}
                      onChange={(e) => setPaperTypeFilter(e.target.value as "all" | PaperCategoryKind)}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value="all">{m.dp_filter_type_all()}</option>
                      <option value="survey">{m.dp_kind_survey()}</option>
                      <option value="benchmark">{m.dp_kind_benchmark()}</option>
                      <option value="method">{m.dp_kind_method()}</option>
                    </select>
                    <select
                      aria-label={m.dp_filter_cites_aria()}
                      value={minCitations}
                      onChange={(e) => setMinCitations(Number(e.target.value))}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value={0}>{m.dp_filter_cites_any()}</option>
                      <option value={10}>{m.dp_filter_cites_ge({ count: 10 })}</option>
                      <option value={50}>{m.dp_filter_cites_ge({ count: 50 })}</option>
                      <option value={100}>{m.dp_filter_cites_ge({ count: 100 })}</option>
                    </select>
                    <select
                      aria-label={m.dp_filter_time_aria()}
                      value={timeWindow}
                      onChange={(e) => setTimeWindow(e.target.value as TimeWindow)}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value="all">{m.dp_filter_time_all()}</option>
                      <option value="1y">{m.dp_time_1y()}</option>
                      <option value="3y">{m.dp_time_3y()}</option>
                    </select>
                    <select
                      aria-label={m.dp_sort_aria()}
                      value={sortMode}
                      onChange={(e) => setSortMode(e.target.value as SortMode)}
                      className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-subtext"
                    >
                      <option value="relevance">{m.dp_sort_opt_rel()}</option>
                      <option value="recency">{m.dp_sort_opt_date()}</option>
                      <option value="citations">{m.dp_sort_opt_cites()}</option>
                      <option value="votes">{m.dp_sort_opt_votes()}</option>
                    </select>
                  </div>
                )}
              </div>

              {batchTldrNotice && (
                <div className="mb-3 rounded-lg border border-accent-amber bg-accent-amber-subtle px-3 py-2 text-xs text-accent-amber">
                  {batchTldrNotice}
                </div>
              )}

              {viewMode === "graph" ? (
                graphData ? (
                  <PaperGraphView
                    graph={graphData.graph}
                    query={query}
                    papers={corePapers}
                    selectedKeys={selectedKeys}
                    graphExtras={graphExtras}
                    summary={graphData.summary}
                    briefText={briefState.briefText}
                    batchTldrMap={batchTldrMap}
                    scope={scope}
                    selectedModel={selectedDiscoverModel}
                    onGraphExtrasChange={setGraphExtras}
                    onSelectPaperIndex={jumpToPaper}
                    onDeepRead={handleDeepRead}
                    onSaveToProject={(paper) =>
                      void handleSavePapersToProject([paper], paperSelectionKey(paper))
                    }
                    onToggleSelect={toggleSelectPaper}
                  />
                ) : graphLoading ? (
                  <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-variant bg-background px-6 py-16 text-center">
                    <span className="h-6 w-6 animate-spin rounded-full border-2 border-border border-t-primary" />
                    <p className="m-0 text-sm text-subtext">{m.dp_graph_loading_msg()}</p>
                  </div>
                ) : graphError ? (
                  <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-accent-red/40 bg-accent-red-subtle/40 px-6 py-14 text-center">
                    <p className="m-0 text-sm text-accent-red">{graphError}</p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={generateKnowledgeGraph}
                        className="rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-background hover:bg-primary-hover"
                      >
                        {m.dp_retry_gen()}
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode("list")}
                        className="rounded-lg border border-border-variant bg-background px-4 py-1.5 text-xs text-subtext hover:text-text"
                      >
                        {m.dp_return_list()}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-variant bg-background px-6 py-16 text-center">
                    <Network size={28} className="text-muted" aria-hidden="true" />
                    <p className="m-0 text-sm text-subtext">{m.dp_graph_empty_msg()}</p>
                    <button
                      type="button"
                      disabled={isStreaming || corePapers.length === 0}
                      onClick={generateKnowledgeGraph}
                      className="rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-background hover:bg-primary-hover disabled:opacity-50"
                    >
                      {m.dp_graph_generate()}
                    </button>
                  </div>
                )
              ) : (
                <>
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
                          showBatchTldr={showBatchTldr}
                          batchTldrText={batchTldrMap[key]}
                          batchTldrLoading={Boolean(batchTldrLoadingKeys[key])}
                          cachedSummary={quickSummaryMap[key] ?? null}
                          selectedModel={selectedDiscoverModel}
                          onSummaryLoaded={(res) =>
                            setQuickSummaryMap((prev) => ({ ...prev, [key]: res }))
                          }
                          onToggleSelect={() => toggleSelectPaper(paper)}
                          onSaveToProject={() => void handleSavePapersToProject([paper], key)}
                          onDeepRead={() => handleDeepRead(paper)}
                          onOpenContext={() => {
                            setDrawerPaperIndex(originalIndex);
                            setDrawerTab(graphData ? "graph" : "snowball");
                          }}
                        />
                      );
                    })}
                  </div>

                  {foldedPapers.length > 0 && (
                    <div className="mt-4 rounded-xl border border-border-variant bg-surface px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="text-subtext">
                          {m.dp_folded_prefix()} <strong className="text-text">{foldedPapers.length}</strong> {m.dp_folded_suffix()}
                        </span>
                        <button
                          type="button"
                          onClick={() => setFoldedExpanded((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-background px-2.5 py-1 font-medium text-primary hover:border-primary"
                        >
                          {foldedExpanded ? m.dp_collapse() : m.dp_expand_view()}
                          <ChevronDown size={13} className={foldedExpanded ? "rotate-180" : ""} />
                        </button>
                      </div>
                      {foldedExpanded && (
                        <div className="mt-3 grid gap-3">
                          {foldedPapers.map((paper, idx) => {
                            const originalIndex = corePapers.length + idx;
                            const key = paperSelectionKey(paper);
                            return (
                              <PaperCard
                                key={key}
                                paper={paper}
                                paperIndex={originalIndex}
                                highlighted={highlightedPaperIndex === originalIndex}
                                selected={selectedKeys.has(key)}
                                savingToProject={savingKey === key}
                                cachedSummary={quickSummaryMap[key] ?? null}
                                selectedModel={selectedDiscoverModel}
                                onSummaryLoaded={(res) =>
                                  setQuickSummaryMap((prev) => ({ ...prev, [key]: res }))
                                }
                                onToggleSelect={() => toggleSelectPaper(paper)}
                                onSaveToProject={() => void handleSavePapersToProject([paper], key)}
                                onDeepRead={() => handleDeepRead(paper)}
                                onOpenContext={() => {
                                  setDrawerPaperIndex(originalIndex);
                                  setDrawerTab("snowball");
                                }}
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {hasCompleted && !isStreaming && indexedFilteredPapers.length === 0 && viewMode === "list" && (
                <div className="py-14 text-center text-subtext">
                  <BookOpen className="mx-auto mb-3" />
                  {papers.length > 0
                    ? m.dp_empty_filtered()
                    : m.dp_empty_none()}
                </div>
              )}
            </section>
          )}
          {selectedPapers.length > 0 && (
            <aside
              aria-label={m.dp_batch_bar_aria()}
              className="sticky bottom-4 z-30 mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary bg-background px-4 py-3 shadow-elevated"
            >
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <span className="rounded-full bg-primary-subtle px-2.5 py-1 font-semibold text-primary">
                  {m.dp_selected_count({ count: selectedPapers.length })}
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedPapersMap({})}
                  className="text-muted hover:text-text"
                >
                  {m.dp_clear_selection()}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                {userProjects.length > 0 && (
                  <select
                    aria-label={m.dp_select_project_aria()}
                    value={resolvedProjectId}
                    onChange={(e) => setTargetProjectId(e.target.value)}
                    className="rounded-md border border-border-variant bg-surface px-2.5 py-1.5 text-xs text-text"
                  >
                    {userProjects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {m.dp_project_opt({ name: project.name })}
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
                  {batchSaving ? m.dp_batch_saving() : m.dp_batch_save()}
                </button>
                <div className="inline-flex items-center overflow-hidden rounded-lg border border-border-variant bg-surface">
                  <button
                    type="button"
                    onClick={() => void handleCopyBatchBibtex()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-text hover:text-primary"
                  >
                    {batchCopiedBibtex ? <Check size={13} className="text-accent-green" /> : <Copy size={13} />}
                    {batchCopiedBibtex ? m.dp_batch_copied_bib({ count: selectedPapers.length }) : m.dp_batch_copy_bib()}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadBatchBibtex}
                    title={m.dp_download_bib()}
                    aria-label={m.dp_download_bib()}
                    className="border-l border-border-variant px-2 py-1.5 text-subtext hover:text-primary"
                  >
                    <Download size={13} />
                  </button>
                </div>
                {selectedPapers.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => setCompareModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-primary bg-primary-subtle px-3 py-1.5 font-medium text-primary hover:opacity-90"
                  >
                    <Table2 size={13} />
                    {m.dp_ai_compare()}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleStartCompareChat}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 font-medium text-background"
                >
                  <MessageSquarePlus size={13} />
                  {selectedPapers.length >= 2 ? m.dp_start_compare_chat() : m.dp_start_read_chat()}
                </button>
              </div>
            </aside>
          )}

          {drawerPaperIndex !== null && papers[drawerPaperIndex] && (
            <div
              className="fixed inset-0 z-40 flex justify-end bg-text/20 backdrop-blur-xs"
              onClick={() => setDrawerPaperIndex(null)}
            >
              <aside
                aria-label={m.dp_drawer_aria()}
                onClick={(ev) => ev.stopPropagation()}
                className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-background shadow-elevated win-titlebar:pt-8"
              >
                <div className="flex items-start justify-between gap-3 border-b border-border-variant px-5 py-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                      <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
                        [{drawerPaperIndex + 1}]
                      </span>
                      <span>{LIT_SOURCE_NAME[papers[drawerPaperIndex].source]}</span>
                      {papers[drawerPaperIndex].publicationDate && (
                        <span>· {papers[drawerPaperIndex].publicationDate}</span>
                      )}
                    </div>
                    <h3 className="mt-1 mb-0 line-clamp-2 text-sm font-semibold text-text">
                      <MathText text={papers[drawerPaperIndex].title} disableLinks />
                    </h3>
                  </div>
                  <button
                    type="button"
                    aria-label={m.dp_drawer_close_aria()}
                    onClick={() => setDrawerPaperIndex(null)}
                    className="rounded-md p-1 text-muted hover:bg-surface hover:text-text"
                  >
                    <X size={16} />
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-variant bg-surface px-5 py-2 text-xs">
                  <div className="inline-flex rounded-lg border border-border-variant bg-background p-0.5">
                    {!papers[drawerPaperIndex].lowRelevance && !isStreaming && corePapers.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setDrawerTab("graph");
                          if (!graphData && !graphLoading) generateKnowledgeGraph();
                        }}
                        className={`rounded-md px-3 py-1 ${
                          drawerTab === "graph"
                            ? "bg-primary font-medium text-background"
                            : "text-subtext hover:text-text"
                        }`}
                      >
                        {m.dp_drawer_tab_graph()}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setDrawerTab("snowball")}
                      className={`rounded-md px-3 py-1 ${
                        drawerTab === "snowball" || papers[drawerPaperIndex].lowRelevance || isStreaming || corePapers.length === 0
                          ? "bg-primary font-medium text-background"
                          : "text-subtext hover:text-text"
                      }`}
                    >
                      {m.dp_drawer_tab_snowball()}
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleDeepRead(papers[drawerPaperIndex])}
                      className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary-subtle px-2.5 py-1 font-medium text-primary"
                    >
                      <BookOpen size={12} />
                      {m.graph_drawer_deep_read()}
                    </button>
                    {papers[drawerPaperIndex].arxivId && (
                      <AddToTrackingSeedButton
                        arxivId={papers[drawerPaperIndex].arxivId}
                        compact
                      />
                    )}
                    {graphData && !papers[drawerPaperIndex].lowRelevance && (
                      <button
                        type="button"
                        onClick={() => {
                          setDrawerPaperIndex(null);
                          setViewMode("graph");
                        }}
                        className="rounded-md border border-border-variant bg-background px-2.5 py-1 text-subtext hover:text-primary"
                      >
                        {m.dp_drawer_fullscreen()}
                      </button>
                    )}
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-5">
                  {drawerTab === "graph" && !papers[drawerPaperIndex].lowRelevance ? (
                    graphData ? (
                      <PaperGraphView
                        graph={graphData.graph}
                        query={query}
                        papers={corePapers}
                        compact
                        focusPaperIndex={drawerPaperIndex}
                        selectedKeys={selectedKeys}
                        graphExtras={graphExtras}
                        summary={graphData.summary}
                        briefText={briefState.briefText}
                        batchTldrMap={batchTldrMap}
                        scope={scope}
                        selectedModel={selectedDiscoverModel}
                        onGraphExtrasChange={setGraphExtras}
                        onSelectPaperIndex={jumpToPaper}
                        onDeepRead={handleDeepRead}
                        onSaveToProject={(paper) =>
                          void handleSavePapersToProject([paper], paperSelectionKey(paper))
                        }
                        onToggleSelect={toggleSelectPaper}
                      />
                    ) : graphLoading ? (
                      <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-variant bg-surface/40 px-4 py-12 text-center">
                        <span className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-primary" />
                        <p className="m-0 text-xs text-subtext">{m.dp_drawer_graph_loading()}</p>
                      </div>
                    ) : graphError ? (
                      <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-accent-red/40 bg-accent-red-subtle/40 px-4 py-12 text-center">
                        <p className="m-0 text-xs text-accent-red">{graphError}</p>
                        <button
                          type="button"
                          onClick={generateKnowledgeGraph}
                          className="rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-background hover:bg-primary-hover"
                        >
                          {m.dp_retry_gen()}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-variant bg-surface/40 px-4 py-12 text-center">
                        <p className="m-0 text-xs text-subtext">{m.dp_drawer_graph_empty()}</p>
                        <button
                          type="button"
                          disabled={isStreaming || corePapers.length === 0}
                          onClick={generateKnowledgeGraph}
                          className="rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-background hover:bg-primary-hover disabled:opacity-50"
                        >
                          {m.dp_graph_generate()}
                        </button>
                      </div>
                    )
                  ) : (
                    <PaperSnowballPanel paper={papers[drawerPaperIndex]} />
                  )}
                </div>
              </aside>
            </div>
          )}

          {createProjectSeed && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-text/25 p-4 backdrop-blur-xs"
              onClick={() => !creatingProject && setCreateProjectSeed(null)}
            >
              <form
                onSubmit={(ev) => void handleConfirmCreateProject(ev)}
                onClick={(ev) => ev.stopPropagation()}
                className="w-full max-w-lg rounded-2xl border border-border bg-background p-5 shadow-elevated"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="m-0 text-base font-semibold text-text">
                    {m.dp_create_modal_title()}
                  </h3>
                  <button
                    type="button"
                    disabled={creatingProject}
                    onClick={() => setCreateProjectSeed(null)}
                    className="rounded p-1 text-muted hover:bg-surface hover:text-text"
                  >
                    <X size={16} />
                  </button>
                </div>
                <p className="mt-1.5 mb-0 text-xs text-subtext">
                  {m.dp_create_modal_desc()}
                </p>

                <label className="mt-4 flex flex-col gap-1.5 text-xs font-medium text-text">
                  {m.dp_create_modal_name_lbl()}
                  <input
                    autoFocus
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text"
                    placeholder={m.dp_create_modal_name_ph()}
                  />
                </label>

                <div className="mt-3 rounded-lg border border-border-variant bg-surface p-3 text-xs text-subtext">
                  <div className="font-medium text-text">{m.dp_create_modal_imports()}</div>
                  <ul className="mt-1.5 mb-0 list-disc space-y-1 pl-4">
                    {createProjectSeed.briefText && <li>{m.dp_create_modal_brief_item()}</li>}
                    {(createProjectSeed.anchors.length > 0 || createProjectSeed.starterPapers.length > 0) && (
                      <li>
                        {m.dp_create_modal_starter_item({ anchors: createProjectSeed.anchors.length, papers: createProjectSeed.starterPapers.length })}
                      </li>
                    )}
                    <li>
                      {m.dp_create_modal_papers_item({
                        count: (createProjectSeed.starterPapers.length > 0
                          ? createProjectSeed.starterPapers
                          : corePapers.slice(0, 5)
                        ).slice(0, 6).length,
                      })}
                    </li>
                  </ul>
                </div>

                {createProjectError && (
                  <p className="mt-3 mb-0 rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
                    {createProjectError}
                  </p>
                )}

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={creatingProject}
                    onClick={() => setCreateProjectSeed(null)}
                    className="rounded-lg border border-border-variant bg-surface px-3.5 py-2 text-xs text-subtext hover:text-text"
                  >
                    {m.dp_cancel()}
                  </button>
                  <button
                    type="submit"
                    disabled={creatingProject}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-background disabled:opacity-60"
                  >
                    <FolderPlus size={14} />
                    {creatingProject ? m.dp_creating_project() : m.dp_create_project_confirm()}
                  </button>
                </div>
              </form>
            </div>
          )}

          <PaperCompareModal
            open={compareModalOpen}
            query={query}
            papers={selectedPapers}
            hasTargetProject={Boolean(resolvedProjectId)}
            selectedModel={selectedDiscoverModel}
            onClose={() => setCompareModalOpen(false)}
            onSaveMarkdownToProject={handleSaveCompareMatrix}
            onContinueInChat={(markdown) =>
              stagePromptAndNavigate(
                m.dp_compare_followup_prompt({ markdown }),
              )
            }
          />
        </div>
      </main>
    </PlatformFrame>
  );
}
