import { useQuery, useQueryClient } from "@tanstack/react-query";
import { m } from "../paraglide/messages.js";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  BookmarkPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getPaperRadar,
  refreshPaperRadar,
  type DiscoveryScope,
  type LiteratureHit,
  type Project,
  type RadarFeedEntry,
  type RadarFeedResponse,
} from "../api";
import {
  DISCIPLINE_RADAR_PRESETS,
  deriveProjectRadarQuery,
  paperSelectionKey,
} from "../product/discoverWorkflows";
import {
  formatRadarFreshnessZh,
  loadRadarSnapshot,
  saveRadarSnapshot,
} from "../product/radarStore";
import radarPaperIcon from "../assets/radar-paper.svg";
import { LitSourceLogo, litSourceLabel, paperUrl } from "./LitSourceLogo";
import { MathText } from "./MathText";

function TimelinePaperRow({
  entry,
  showBadge,
  selected,
  saving,
  onToggleSelect,
  onBookmark,
  onSearchSimilar,
}: {
  entry: RadarFeedEntry;
  showBadge: boolean;
  selected: boolean;
  saving: boolean;
  onToggleSelect: (paper: LiteratureHit) => void;
  onBookmark: (paper: LiteratureHit) => void;
  onSearchSimilar: (query: string, scope: DiscoveryScope) => void;
}) {
  const { paper } = entry;
  const href = paperUrl(paper.source, paper.id);
  const metricLabel =
    paper.citations && paper.citations > 0
      ? m.radar_citations({ count: paper.citations })
      : paper.votes && paper.votes > 0
        ? m.radar_votes({ count: paper.votes })
        : null;

  return (
    <article className="group flex items-start gap-3.5 rounded-lg px-2 py-4 transition-colors hover:bg-surface/40">
      <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-border-variant bg-surface">
        <img src={radarPaperIcon} alt="" aria-hidden="true" className="size-5 shrink-0" />
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-4">
          <h3 className="m-0 text-base font-semibold leading-snug text-text">
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-start gap-1.5 text-inherit no-underline transition-colors group-hover:text-primary"
            >
              <MathText text={paper.title} disableLinks />
              <ArrowUpRight
                size={15}
                className="mt-1 shrink-0 text-muted opacity-45 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary group-hover:opacity-100"
                aria-hidden="true"
              />
            </a>
          </h3>
          <div className="flex shrink-0 items-center gap-2 pt-0.5 text-xs tabular-nums text-muted">
            {entry.signalReason && (
              <span className="rounded-md bg-primary-subtle px-2 py-0.5 text-primary">
                {entry.signalReason}
              </span>
            )}
            {showBadge && (
              <span className="rounded-md bg-surface px-2 py-0.5 text-subtext">
                {entry.badgeLabel}
              </span>
            )}
            {paper.publicationDate && <span>{paper.publicationDate}</span>}
          </div>
        </div>

        {(paper.tldr || paper.abstract) && (
          <p className="mt-1.5 mb-0 line-clamp-2 text-sm leading-relaxed text-subtext">
            <MathText text={paper.tldr || paper.abstract} />
          </p>
        )}

        <div className="mt-2.5 flex flex-wrap items-center gap-4 text-xs text-muted">
          <span className="inline-flex items-center gap-1.5 text-subtext">
            <LitSourceLogo source={paper.source} size={12} decorative />
            {litSourceLabel(paper.source, paper.id)}
          </span>
          {metricLabel && <span className="tabular-nums">{metricLabel}</span>}
          {paper.githubRepo && (
            <a
              href={paper.githubRepo}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted no-underline transition-colors hover:bg-surface hover:text-primary"
            >
              <GitBranch size={11} />
              {m.radar_open_source()}
            </a>
          )}
          <button
            type="button"
            onClick={() => onToggleSelect(paper)}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors ${
              selected
                ? "bg-primary-subtle font-medium text-primary"
                : "text-muted hover:bg-surface hover:text-primary"
            }`}
          >
            {selected ? <Check size={12} /> : <Plus size={12} />}
            {selected ? m.radar_selected() : m.radar_compare()}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => onBookmark(paper)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted transition-colors hover:bg-surface hover:text-primary disabled:opacity-50"
          >
            <BookmarkPlus size={12} />
            {m.radar_save()}
          </button>
          <button
            type="button"
            onClick={() =>
              onSearchSimilar(paper.topics?.[0] || entry.searchQuery || paper.title, entry.scope)
            }
            className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted transition-colors hover:bg-surface hover:text-primary"
          >
            <Search size={11} />
            {m.radar_similar()}
          </button>
        </div>
      </div>
    </article>
  );
}

export function DiscoverEmptyRadar({
  ownerKey,
  recentProjects,
  selectedKeys,
  savingKey,
  onToggleSelect,
  onBookmarkPaper,
  onRunSearch,
}: {
  ownerKey: string;
  recentProjects: Project[];
  selectedKeys: Set<string>;
  savingKey: string | null;
  onToggleSelect: (paper: LiteratureHit) => void;
  onBookmarkPaper: (paper: LiteratureHit) => void;
  onRunSearch: (query: string, scope?: DiscoveryScope) => void;
}) {
  const [activeTab, setActiveTab] = useState<string>("all");
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [extraEntries, setExtraEntries] = useState<RadarFeedEntry[]>([]);
  const [nextOffsetOverride, setNextOffsetOverride] = useState<number | null>(null);
  const [hasMoreOverride, setHasMoreOverride] = useState<boolean | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const queryClient = useQueryClient();

  const updateTabScrollState = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 2);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  const radarQuery = useQuery<RadarFeedResponse>({
    queryKey: ["discover-radar", ownerKey, activeTab],
    queryFn: async ({ signal }) => {
      const res = await getPaperRadar(activeTab, signal);
      if (res.entries.length > 0) {
        saveRadarSnapshot(ownerKey, activeTab, res);
      }
      return res;
    },
    initialData: () => loadRadarSnapshot(ownerKey, activeTab) ?? undefined,
    initialDataUpdatedAt: () => loadRadarSnapshot(ownerKey, activeTab)?.fetchedAt ?? 0,
    staleTime: 2 * 60_000,
    refetchInterval: (query) => (query.state.data?.refreshing ? 1500 : false),
    retry: 2,
    retryDelay: 1500,
  });

  const data = radarQuery.data;
  const initialEntries = data?.entries ?? [];
  const displayedEntries = useMemo(() => {
    const seen = new Set<string>();
    const merged: RadarFeedEntry[] = [];
    for (const entry of initialEntries) {
      const key = paperSelectionKey(entry.paper);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(entry);
      }
    }
    for (const entry of extraEntries) {
      const key = paperSelectionKey(entry.paper);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(entry);
      }
    }
    return merged;
  }, [initialEntries, extraEntries]);

  const effectiveNextOffset =
    nextOffsetOverride ?? data?.nextOffset ?? initialEntries.length;
  const hasMore =
    hasMoreOverride ?? (data?.hasMore ?? initialEntries.length > 0);
  const isRefreshing = manualRefreshing || Boolean(data?.refreshing);
  const isLoading = !displayedEntries.length && (radarQuery.isLoading || isRefreshing);

  const resetPagination = useCallback(() => {
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    loadingMoreRef.current = false;
    setExtraEntries([]);
    setNextOffsetOverride(null);
    setHasMoreOverride(null);
    setLoadingMore(false);
    setLoadMoreError(false);
  }, []);

  useEffect(() => {
    resetPagination();
    return () => {
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
    };
  }, [activeTab, ownerKey, resetPagination]);

  const handleLoadMore = useCallback(async () => {
    if (
      loadingMoreRef.current ||
      !hasMore ||
      isLoading ||
      manualRefreshing
    ) {
      return;
    }
    const existingKeys = new Set(
      displayedEntries.map((entry) => paperSelectionKey(entry.paper)),
    );
    const offset = effectiveNextOffset;
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(false);
    try {
      const res = await getPaperRadar(activeTab, controller.signal, {
        offset,
        limit: 10,
      });
      if (controller.signal.aborted) return;
      const incoming = res.entries ?? [];
      const uniqueNew = incoming.filter(
        (entry) => !existingKeys.has(paperSelectionKey(entry.paper)),
      );
      if (uniqueNew.length > 0) {
        setExtraEntries((prev) => {
          const seen = new Set(prev.map((e) => paperSelectionKey(e.paper)));
          const appended = uniqueNew.filter(
            (e) => !seen.has(paperSelectionKey(e.paper)),
          );
          return appended.length > 0 ? [...prev, ...appended] : prev;
        });
      }
      const returnedNextOffset = res.nextOffset ?? offset + incoming.length;
      setNextOffsetOverride(returnedNextOffset);
      setHasMoreOverride(
        uniqueNew.length > 0 ? Boolean(res.hasMore) : false,
      );
    } catch {
      if (!controller.signal.aborted) {
        setLoadMoreError(true);
      }
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
      }
      loadingMoreRef.current = false;
      if (!controller.signal.aborted) {
        setLoadingMore(false);
      }
    }
  }, [
    activeTab,
    displayedEntries,
    effectiveNextOffset,
    hasMore,
    isLoading,
    manualRefreshing,
  ]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (
      !sentinel ||
      !hasMore ||
      loadingMore ||
      isLoading ||
      manualRefreshing ||
      loadMoreError
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void handleLoadMore();
        }
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    handleLoadMore,
    hasMore,
    isLoading,
    loadMoreError,
    loadingMore,
    manualRefreshing,
  ]);

  const projectTabs = useMemo(() => {
    if (recentProjects.length > 0) {
      return recentProjects.slice(0, 2).map((p) => ({
        id: p.id,
        name: p.name,
        query: deriveProjectRadarQuery(p.name),
        scope: "all" as DiscoveryScope,
      }));
    }
    return data?.projects ?? [];
  }, [recentProjects, data?.projects]);

  const fallbackSearchTarget = useMemo(() => {
    if (activeTab.startsWith("project:")) {
      const pid = activeTab.slice("project:".length);
      const proj = projectTabs.find((p) => p.id === pid);
      return {
        query: proj?.query ?? "agent harness LLM",
        scope: proj?.scope ?? ("all" as DiscoveryScope),
      };
    }
    const preset =
      DISCIPLINE_RADAR_PRESETS.find((p) => p.id === activeTab) ??
      DISCIPLINE_RADAR_PRESETS[0];
    return { query: preset.query, scope: preset.scope };
  }, [activeTab, projectTabs]);

  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    updateTabScrollState();
    const observer = new ResizeObserver(() => updateTabScrollState());
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateTabScrollState, projectTabs.length]);

  const scrollTabsBy = (delta: number) => {
    tabsScrollRef.current?.scrollBy({ left: delta, behavior: "smooth" });
  };

  const currentSearchTarget = data?.searchTarget ?? fallbackSearchTarget;
  const freshnessLabel = formatRadarFreshnessZh(data?.fetchedAt);

  const handleManualRefresh = async () => {
    if (manualRefreshing) return;
    setManualRefreshing(true);
    try {
      const res = await refreshPaperRadar(activeTab);
      queryClient.setQueryData(["discover-radar", ownerKey, activeTab], res);
      resetPagination();
      if (res.entries.length > 0) {
        saveRadarSnapshot(ownerKey, activeTab, res);
      }
    } catch {
      /* Preserve existing entries if manual refresh encounters a transient error. */
    } finally {
      setManualRefreshing(false);
    }
  };

  return (
    <section aria-label={m.radar_section_aria()} className="mt-7">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="product-page-section-title m-0">{m.radar_section_title()}</h2>
          {isRefreshing ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs text-muted">
              <RefreshCw size={11} className="animate-spin" aria-hidden="true" />
              {m.radar_updating_bg()}
            </span>
          ) : (
            freshnessLabel && (
              <span className="text-xs text-muted">{freshnessLabel}</span>
            )
          )}
        </div>
        <div className="flex items-center gap-3 text-xs">
          <button
            type="button"
            aria-label={m.radar_refresh_aria()}
            disabled={manualRefreshing}
            onClick={() => void handleManualRefresh()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-subtext transition-colors hover:bg-surface hover:text-primary disabled:opacity-50"
          >
            <RefreshCw
              size={12}
              className={manualRefreshing ? "animate-spin" : undefined}
              aria-hidden="true"
            />
            {m.radar_refresh()}
          </button>
          <button
            type="button"
            onClick={() => onRunSearch(currentSearchTarget.query, currentSearchTarget.scope)}
            className="font-medium text-primary hover:underline"
          >
            {m.radar_all_sources()}
          </button>
          <Link
            to="/disciplines"
            className="text-subtext no-underline hover:text-primary hover:underline"
          >
            {m.radar_disciplines()}
          </Link>
        </div>
      </div>

      <div className="relative mb-2">
        <div
          ref={tabsScrollRef}
          onScroll={updateTabScrollState}
          onWheel={(event) => {
            const el = tabsScrollRef.current;
            if (!el || el.scrollWidth <= el.clientWidth) return;
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              el.scrollLeft += event.deltaY;
              event.preventDefault();
            }
          }}
          className="flex flex-nowrap items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            onClick={() => setActiveTab("all")}
            className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-3 py-1 text-xs transition-colors ${
              activeTab === "all"
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-surface text-subtext hover:border-primary"
            }`}
          >
            {m.radar_all_feed()}
          </button>
          {projectTabs.map((project) => {
            const tabId = `project:${project.id}`;
            const active = activeTab === tabId;
            return (
              <button
                key={project.id}
                type="button"
                onClick={() => setActiveTab(tabId)}
                className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-3 py-1 text-xs transition-colors ${
                  active
                    ? "border-primary bg-primary-subtle font-medium text-primary"
                    : "border-border-variant bg-surface text-subtext hover:border-primary"
                }`}
              >
                {project.name}
              </button>
            );
          })}
          {DISCIPLINE_RADAR_PRESETS.map((preset) => {
            const active = activeTab === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => setActiveTab(preset.id)}
                className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-3 py-1 text-xs transition-colors ${
                  active
                    ? "border-primary bg-primary-subtle font-medium text-primary"
                    : "border-border-variant bg-surface text-subtext hover:border-primary"
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        {canScrollLeft && (
          <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center bg-gradient-to-r from-background via-background/90 to-transparent pr-4">
            <button
              type="button"
              aria-label={m.radar_scroll_left()}
              onClick={() => scrollTabsBy(-240)}
              className="pointer-events-auto inline-flex size-6 items-center justify-center rounded-full border border-border-variant bg-background text-subtext shadow-sm transition-colors hover:border-primary hover:text-primary"
            >
              <ChevronLeft size={13} aria-hidden="true" />
            </button>
          </div>
        )}
        {canScrollRight && (
          <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center bg-gradient-to-l from-background via-background/90 to-transparent pl-4">
            <button
              type="button"
              aria-label={m.radar_scroll_right()}
              onClick={() => scrollTabsBy(240)}
              className="pointer-events-auto inline-flex size-6 items-center justify-center rounded-full border border-border-variant bg-background text-subtext shadow-sm transition-colors hover:border-primary hover:text-primary"
            >
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {isLoading ? (
        <div className="divide-y divide-border-variant">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="flex items-start gap-3.5 py-4 animate-pulse">
              <div className="size-9 shrink-0 rounded-xl bg-surface" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="h-4 w-3/4 rounded bg-surface" />
                <div className="h-3.5 w-full rounded bg-surface" />
                <div className="h-3 w-1/3 rounded bg-surface" />
              </div>
            </div>
          ))}
        </div>
      ) : displayedEntries.length > 0 ? (
        <>
          <div className="divide-y divide-border-variant">
            {displayedEntries.map((entry) => {
              const key = paperSelectionKey(entry.paper);
              return (
                <TimelinePaperRow
                  key={key}
                  entry={entry}
                  showBadge={activeTab === "all"}
                  selected={selectedKeys.has(key)}
                  saving={savingKey === key}
                  onToggleSelect={onToggleSelect}
                  onBookmark={onBookmarkPaper}
                  onSearchSimilar={(q, sc) => onRunSearch(q, sc)}
                />
              );
            })}
          </div>
          <div
            ref={loadMoreSentinelRef}
            className="flex items-center justify-center py-4 text-xs text-muted"
          >
            {loadingMore ? (
              <span className="inline-flex items-center gap-1.5">
                <RefreshCw size={12} className="animate-spin" aria-hidden="true" />
                {m.radar_loading_more()}
              </span>
            ) : loadMoreError ? (
              <span className="inline-flex items-center gap-2">
                <span>{m.radar_load_more_failed()}</span>
                <button
                  type="button"
                  onClick={() => void handleLoadMore()}
                  className="rounded-full border border-border-variant bg-surface px-2.5 py-0.5 font-medium text-primary transition-colors hover:border-primary"
                >
                  {m.radar_retry()}
                </button>
              </span>
            ) : hasMore ? (
              <button
                type="button"
                onClick={() => void handleLoadMore()}
                className="rounded-full border border-border-variant bg-surface px-3 py-1 text-subtext transition-colors hover:border-primary hover:text-primary"
              >
                {m.radar_load_more()}
              </button>
            ) : (
              <span>{m.radar_all_loaded()}</span>
            )}
          </div>
        </>
      ) : (
        <div className="rounded-xl border border-border-variant bg-surface px-4 py-6 text-center text-xs text-subtext">
          <p className="m-0">{m.radar_empty()}</p>
          {data?.lastError && (
            <p className="mt-1 mb-0 text-muted">{data.lastError}</p>
          )}
          <button
            type="button"
            disabled={manualRefreshing}
            onClick={() => void handleManualRefresh()}
            className="mt-3 inline-flex items-center gap-1 rounded-full border border-border-variant bg-background px-3 py-1 text-xs font-medium text-primary transition-colors hover:border-primary disabled:opacity-50"
          >
            <RefreshCw size={12} className={manualRefreshing ? "animate-spin" : undefined} />
            {m.tracking_retry()}
          </button>
        </div>
      )}
    </section>
  );
}
