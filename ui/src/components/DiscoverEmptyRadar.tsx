import { useQuery } from "@tanstack/react-query";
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
  HeartPulse,
  Microscope,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  discoverPapers,
  type DiscoveryScope,
  type LiteratureHit,
  type Project,
} from "../api";
import {
  DISCIPLINE_RADAR_PRESETS,
  deriveProjectRadarQuery,
  paperSelectionKey,
  pickDiverseSources,
} from "../product/discoverWorkflows";
import { LIT_SOURCE_NAME, LitSourceLogo, paperUrl } from "./LitSourceLogo";
import { MathText } from "./MathText";

interface FeedEntry {
  paper: LiteratureHit;
  badgeLabel: string;
  presetId: string;
  scope: DiscoveryScope;
  searchQuery: string;
}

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
  entry: FeedEntry;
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
  recentProjects,
  selectedKeys,
  savingKey,
  onToggleSelect,
  onBookmarkPaper,
  onRunSearch,
}: {
  recentProjects: Project[];
  selectedKeys: Set<string>;
  savingKey: string | null;
  onToggleSelect: (paper: LiteratureHit) => void;
  onBookmarkPaper: (paper: LiteratureHit) => void;
  onRunSearch: (query: string, scope?: DiscoveryScope) => void;
}) {
  const [activeTab, setActiveTab] = useState<string>("all");

  const selectedProject = useMemo(() => {
    if (!activeTab.startsWith("project:")) return recentProjects[0] ?? null;
    const pid = activeTab.slice("project:".length);
    return recentProjects.find((p) => p.id === pid) ?? recentProjects[0] ?? null;
  }, [activeTab, recentProjects]);

  const radarQuery = useMemo(
    () => deriveProjectRadarQuery(selectedProject?.name),
    [selectedProject?.name],
  );

  const activePreset = useMemo(() => {
    if (activeTab === "all" || activeTab.startsWith("project:")) {
      return DISCIPLINE_RADAR_PRESETS[0];
    }
    return (
      DISCIPLINE_RADAR_PRESETS.find((p) => p.id === activeTab) ??
      DISCIPLINE_RADAR_PRESETS[0]
    );
  }, [activeTab]);

  const projectRadarQuery = useQuery({
    queryKey: ["discover-project-radar", radarQuery],
    enabled: Boolean(selectedProject) && (activeTab === "all" || activeTab.startsWith("project:")),
    queryFn: async ({ signal }) => {
      const res = await discoverPapers(radarQuery, "all", signal, {
        scope: "all",
        limit: 3,
        exclude: ["semanticscholar", "core"],
      });
      return pickDiverseSources(res.papers, 4);
    },
    staleTime: 5 * 60_000,
    retry: 2,
    retryDelay: 2000,
  });

  const disciplineRadarQuery = useQuery({
    queryKey: ["discover-discipline-radar", activePreset.id],
    enabled: !activeTab.startsWith("project:"),
    queryFn: async ({ signal }) => {
      const res = await discoverPapers(activePreset.query, "all", signal, {
        scope: activePreset.scope,
        limit: 4,
        exclude: ["semanticscholar", "core"],
      });
      return pickDiverseSources(res.papers, 6);
    },
    staleTime: 5 * 60_000,
    retry: 2,
    retryDelay: 2000,
  });

  const feedEntries = useMemo<FeedEntry[]>(() => {
    const out: FeedEntry[] = [];
    const seen = new Set<string>();

    const pushPaper = (entry: FeedEntry) => {
      const key = paperSelectionKey(entry.paper);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(entry);
    };

    if (activeTab === "all") {
      if (selectedProject && projectRadarQuery.data) {
        for (const paper of projectRadarQuery.data.slice(0, 3)) {
          pushPaper({
            paper,
            badgeLabel: selectedProject.name,
            presetId: "project",
            scope: "all",
            searchQuery: radarQuery,
          });
        }
      }
      if (disciplineRadarQuery.data) {
        for (const paper of disciplineRadarQuery.data) {
          pushPaper({
            paper,
            badgeLabel: activePreset.label,
            presetId: activePreset.id,
            scope: activePreset.scope,
            searchQuery: activePreset.query,
          });
        }
      }
      return out.sort((a, b) =>
        (b.paper.publicationDate ?? "").localeCompare(a.paper.publicationDate ?? ""),
      );
    }

    if (activeTab.startsWith("project:")) {
      for (const paper of projectRadarQuery.data ?? []) {
        pushPaper({
          paper,
          badgeLabel: selectedProject?.name ?? "项目",
          presetId: "project",
          scope: "all",
          searchQuery: radarQuery,
        });
      }
      return out;
    }

    for (const paper of disciplineRadarQuery.data ?? []) {
      pushPaper({
        paper,
        badgeLabel: activePreset.label,
        presetId: activePreset.id,
        scope: activePreset.scope,
        searchQuery: activePreset.query,
      });
    }
    return out;
  }, [
    activeTab,
    selectedProject,
    projectRadarQuery.data,
    disciplineRadarQuery.data,
    radarQuery,
    activePreset,
  ]);

  const isLoading =
    activeTab.startsWith("project:")
      ? projectRadarQuery.isLoading
      : activeTab === "all"
        ? disciplineRadarQuery.isLoading && (!selectedProject || projectRadarQuery.isLoading)
        : disciplineRadarQuery.isLoading;

  const currentSearchTarget = activeTab.startsWith("project:")
    ? { query: radarQuery, scope: "all" as DiscoveryScope }
    : { query: activePreset.query, scope: activePreset.scope };

  return (
    <section aria-label="研究动态" className="mt-7">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="product-page-section-title m-0">研究动态</h2>
        <div className="flex items-center gap-3 text-xs">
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
        {recentProjects.slice(0, 2).map((project) => {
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
      ) : feedEntries.length > 0 ? (
        <div className="divide-y divide-border-variant">
          {feedEntries.map((entry) => {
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
          暂无匹配动态
        </div>
      )}
    </section>
  );
}
