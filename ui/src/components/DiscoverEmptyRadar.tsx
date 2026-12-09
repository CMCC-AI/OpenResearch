import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  BookmarkPlus,
  Bot,
  Check,
  Cog,
  Compass,
  Cpu,
  FolderKanban,
  GitBranch,
  HeartPulse,
  Microscope,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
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
import { LIT_SOURCE_NAME, LitSourceLogo, paperUrl } from "./LitSourceLogo";
import { MathText } from "./MathText";

function FeedTopicIcon({ presetId }: { presetId: string }) {
  const iconClass = "shrink-0";
  switch (presetId) {
    case "project":
      return <FolderKanban size={17} className={`${iconClass} text-primary`} aria-hidden="true" />;
    case "ai-agent":
      return <Cpu size={17} className={`${iconClass} text-primary`} aria-hidden="true" />;
    case "embodied":
      return <Bot size={17} className={`${iconClass} text-accent-blue`} aria-hidden="true" />;
    case "compute-grid":
      return <Zap size={17} className={`${iconClass} text-accent-amber`} aria-hidden="true" />;
    case "industrial":
      return <Cog size={17} className={`${iconClass} text-subtext`} aria-hidden="true" />;
    case "safety":
      return <ShieldCheck size={17} className={`${iconClass} text-accent-red`} aria-hidden="true" />;
    case "trustworthy":
      return <Microscope size={17} className={`${iconClass} text-accent-purple`} aria-hidden="true" />;
    case "precision-health":
      return <HeartPulse size={17} className={`${iconClass} text-accent-green`} aria-hidden="true" />;
    default:
      return <BookOpen size={17} className={`${iconClass} text-primary`} aria-hidden="true" />;
  }
}

function TabIcon({ presetId }: { presetId: string }) {
  switch (presetId) {
    case "all":
      return <Sparkles size={12} aria-hidden="true" />;
    case "ai-agent":
      return <Cpu size={12} aria-hidden="true" />;
    case "embodied":
      return <Bot size={12} aria-hidden="true" />;
    case "compute-grid":
      return <Zap size={12} aria-hidden="true" />;
    case "industrial":
      return <Cog size={12} aria-hidden="true" />;
    case "safety":
      return <ShieldCheck size={12} aria-hidden="true" />;
    case "trustworthy":
      return <Microscope size={12} aria-hidden="true" />;
    case "precision-health":
      return <HeartPulse size={12} aria-hidden="true" />;
    default:
      return <FolderKanban size={12} aria-hidden="true" />;
  }
}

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
      ? `${paper.citations} 引用`
      : paper.votes && paper.votes > 0
        ? `${paper.votes} 热度`
        : null;

  return (
    <article className="group flex items-start gap-3.5 rounded-lg px-2 py-4 transition-colors hover:bg-surface/40">
      <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-border-variant bg-surface">
        <FeedTopicIcon presetId={entry.presetId} />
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
            {LIT_SOURCE_NAME[paper.source]}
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
              开源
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
            {selected ? "已选" : "对比"}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => onBookmark(paper)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted transition-colors hover:bg-surface hover:text-primary disabled:opacity-50"
          >
            <BookmarkPlus size={12} />
            收藏
          </button>
          <button
            type="button"
            onClick={() =>
              onSearchSimilar(paper.topics?.[0] || entry.searchQuery || paper.title, entry.scope)
            }
            className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted transition-colors hover:bg-surface hover:text-primary"
          >
            <Search size={11} />
            同主题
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
  const queryClient = useQueryClient();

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
  const entries = data?.entries ?? [];
  const isRefreshing = manualRefreshing || Boolean(data?.refreshing);
  const isLoading = !entries.length && (radarQuery.isLoading || isRefreshing);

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

  const currentSearchTarget = data?.searchTarget ?? fallbackSearchTarget;
  const freshnessLabel = formatRadarFreshnessZh(data?.fetchedAt);

  const handleManualRefresh = async () => {
    if (manualRefreshing) return;
    setManualRefreshing(true);
    try {
      const res = await refreshPaperRadar(activeTab);
      queryClient.setQueryData(["discover-radar", ownerKey, activeTab], res);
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
    <section aria-label="研究动态" className="mt-7">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="product-page-section-title m-0">研究动态</h2>
          {isRefreshing ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs text-muted">
              <RefreshCw size={11} className="animate-spin" aria-hidden="true" />
              后台更新中…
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
            aria-label="刷新研究动态"
            disabled={manualRefreshing}
            onClick={() => void handleManualRefresh()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-subtext transition-colors hover:bg-surface hover:text-primary disabled:opacity-50"
          >
            <RefreshCw
              size={12}
              className={manualRefreshing ? "animate-spin" : undefined}
              aria-hidden="true"
            />
            刷新
          </button>
          <button
            type="button"
            onClick={() => onRunSearch(currentSearchTarget.query, currentSearchTarget.scope)}
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          >
            全源检索
            <ArrowRight size={12} />
          </button>
          <Link
            to="/disciplines"
            className="inline-flex items-center gap-1 text-subtext no-underline hover:text-primary hover:underline"
          >
            <Compass size={12} />
            学科广场
          </Link>
        </div>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setActiveTab("all")}
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${
            activeTab === "all"
              ? "border-primary bg-primary-subtle font-medium text-primary"
              : "border-border-variant bg-surface text-subtext hover:border-primary"
          }`}
        >
          <TabIcon presetId="all" />
          全部动态
        </button>
        {projectTabs.map((project) => {
          const tabId = `project:${project.id}`;
          const active = activeTab === tabId;
          return (
            <button
              key={project.id}
              type="button"
              onClick={() => setActiveTab(tabId)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${
                active
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-surface text-subtext hover:border-primary"
              }`}
            >
              <TabIcon presetId={tabId} />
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
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${
                active
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-surface text-subtext hover:border-primary"
              }`}
            >
              <TabIcon presetId={preset.id} />
              {preset.label}
            </button>
          );
        })}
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
      ) : entries.length > 0 ? (
        <div className="divide-y divide-border-variant">
          {entries.map((entry) => {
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
      ) : (
        <div className="rounded-xl border border-border-variant bg-surface px-4 py-6 text-center text-xs text-subtext">
          <p className="m-0">暂无匹配动态</p>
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
            重试
          </button>
        </div>
      )}
    </section>
  );
}
