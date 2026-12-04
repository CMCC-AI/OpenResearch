import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  BookmarkPlus,
  Calendar,
  Check,
  Compass,
  FolderKanban,
  Flame,
  Plus,
  Quote,
  Search,
  Sparkles,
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
} from "../product/discoverWorkflows";
import { LIT_SOURCE_NAME, LitSourceLogo, paperUrl } from "./LitSourceLogo";
import { MathText } from "./MathText";

function CompactRadarCard({
  paper,
  selected,
  saving,
  onToggleSelect,
  onBookmark,
  onSearchSimilar,
}: {
  paper: LiteratureHit;
  selected: boolean;
  saving: boolean;
  onToggleSelect: (paper: LiteratureHit) => void;
  onBookmark: (paper: LiteratureHit) => void;
  onSearchSimilar: (query: string) => void;
}) {
  return (
    <article className="flex flex-col justify-between rounded-xl border border-border-variant bg-background p-4 shadow-hairline transition-shadow hover:shadow-card">
      <div>
        <div className="mb-2 flex items-center justify-between gap-2 text-xs text-subtext">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <LitSourceLogo source={paper.source} size={13} decorative />
            {LIT_SOURCE_NAME[paper.source]}
          </span>
          <div className="flex items-center gap-2 text-muted">
            {paper.publicationDate && (
              <span className="inline-flex items-center gap-1">
                <Calendar size={11} />
                {paper.publicationDate}
              </span>
            )}
            {paper.citations !== undefined && (
              <span className="inline-flex items-center gap-1">
                <Quote size={11} />
                {paper.citations}
              </span>
            )}
            {paper.votes !== undefined && <span>{paper.votes} 热度</span>}
          </div>
        </div>

        <h4 className="m-0 text-sm font-semibold leading-snug text-text">
          <a
            href={paperUrl(paper.source, paper.id)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-text no-underline hover:text-primary hover:underline"
          >
            <MathText text={paper.title} />
          </a>
        </h4>

        {(paper.tldr || paper.abstract) && (
          <p className="mt-2 mb-0 line-clamp-2 text-xs leading-relaxed text-subtext">
            <MathText text={paper.tldr || paper.abstract} />
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border-variant pt-2.5 text-xs">
        <button
          type="button"
          onClick={() => onToggleSelect(paper)}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 ${
            selected
              ? "border-primary bg-primary-subtle font-medium text-primary"
              : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-primary"
          }`}
        >
          {selected ? <Check size={12} /> : <Plus size={12} />}
          {selected ? "已选对比" : "加入对比"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => onBookmark(paper)}
          className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2 py-1 text-subtext hover:border-primary hover:text-primary disabled:opacity-50"
        >
          <BookmarkPlus size={12} />
          收藏入库
        </button>
        <button
          type="button"
          onClick={() => onSearchSimilar(paper.topics?.[0] || paper.title)}
          className="ml-auto inline-flex items-center gap-1 text-primary hover:underline"
        >
          <Search size={11} />
          同主题深搜
        </button>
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
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(DISCIPLINE_RADAR_PRESETS[0].id);

  const activeProject = useMemo(() => {
    if (recentProjects.length === 0) return null;
    if (selectedProjectId) {
      const found = recentProjects.find((p) => p.id === selectedProjectId);
      if (found) return found;
    }
    return recentProjects[0];
  }, [recentProjects, selectedProjectId]);

  const radarQuery = useMemo(
    () => deriveProjectRadarQuery(activeProject?.name),
    [activeProject?.name],
  );

  const activePreset = useMemo(
    () =>
      DISCIPLINE_RADAR_PRESETS.find((p) => p.id === selectedPresetId) ??
      DISCIPLINE_RADAR_PRESETS[0],
    [selectedPresetId],
  );

  const projectRadarQuery = useQuery({
    queryKey: ["discover-project-radar", radarQuery],
    queryFn: async ({ signal }) => {
      const hf = await discoverPapers(radarQuery, "huggingface", signal, {
        scope: "ai",
        limit: 4,
      }).catch(() => ({ papers: [] as LiteratureHit[] }));
      if (hf.papers.length >= 2) return hf.papers.slice(0, 4);
      const ax = await discoverPapers(radarQuery, "alphaxiv", signal, {
        scope: "all",
        limit: 4,
      }).catch(() => ({ papers: [] as LiteratureHit[] }));
      const seen = new Set<string>();
      return [...hf.papers, ...ax.papers]
        .filter((p) => {
          const key = paperSelectionKey(p);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 4);
    },
    staleTime: 5 * 60_000,
    retry: false,
  });

  const disciplineRadarQuery = useQuery({
    queryKey: ["discover-discipline-radar", activePreset.id],
    queryFn: async ({ signal }) => {
      const res = await discoverPapers(activePreset.query, "alphaxiv", signal, {
        scope: activePreset.scope,
        limit: 4,
      });
      return res.papers.slice(0, 4);
    },
    staleTime: 5 * 60_000,
    retry: false,
  });

  return (
    <div className="mt-8 space-y-8">
      {/* 1. 个性化研究雷达（基于近期项目上下文） */}
      <section aria-label="个性化研究雷达">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles size={16} className="text-primary" />
            <h2 className="product-page-section-title m-0">个性化研究雷达</h2>
            <span className="text-xs text-muted">
              {activeProject
                ? `基于近期项目「${activeProject.name}」上下文自动推荐`
                : "结合社区热门研究主题为你主动推荐"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onRunSearch(radarQuery, "all")}
            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            全源检索「{radarQuery}」
            <ArrowRight size={12} />
          </button>
        </div>

        {recentProjects.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="inline-flex items-center gap-1 text-muted">
              <FolderKanban size={13} />
              切换项目上下文：
            </span>
            {recentProjects.slice(0, 4).map((project) => {
              const isCurrent = activeProject?.id === project.id;
              return (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => setSelectedProjectId(project.id)}
                  className={`rounded-full border px-2.5 py-0.5 ${
                    isCurrent
                      ? "border-primary bg-primary-subtle font-medium text-primary"
                      : "border-border-variant bg-surface text-subtext hover:border-primary"
                  }`}
                >
                  {project.name}
                </button>
              );
            })}
          </div>
        )}

        {projectRadarQuery.isLoading ? (
          <div className="grid gap-3 md:grid-cols-2">
            {[0, 1].map((idx) => (
              <div
                key={idx}
                className="h-32 animate-pulse rounded-xl border border-border-variant bg-surface p-4"
              />
            ))}
          </div>
        ) : projectRadarQuery.data && projectRadarQuery.data.length > 0 ? (
          <div className="grid gap-3 md:grid-cols-2">
            {projectRadarQuery.data.map((paper) => {
              const key = paperSelectionKey(paper);
              return (
                <CompactRadarCard
                  key={key}
                  paper={paper}
                  selected={selectedKeys.has(key)}
                  saving={savingKey === key}
                  onToggleSelect={onToggleSelect}
                  onBookmark={onBookmarkPaper}
                  onSearchSimilar={(q) => onRunSearch(q, "all")}
                />
              );
            })}
          </div>
        ) : (
          <div className="rounded-xl border border-border-variant bg-surface px-4 py-5 text-xs text-subtext">
            暂无匹配的即时推荐论文，可直接点击右上角「全源检索」探索更多学术源。
          </div>
        )}
      </section>

      {/* 2. 学科广场前沿风向标 */}
      <section aria-label="学科广场前沿风向标">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Flame size={16} className="text-accent-amber" />
            <h2 className="product-page-section-title m-0">学科广场 · 前沿风向标</h2>
            <span className="text-xs text-muted">{activePreset.description}</span>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <button
              type="button"
              onClick={() => onRunSearch(activePreset.query, activePreset.scope)}
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              全源深搜该方向
              <ArrowRight size={12} />
            </button>
            <Link
              to="/disciplines"
              className="inline-flex items-center gap-1 text-subtext no-underline hover:text-primary hover:underline"
            >
              <Compass size={12} />
              进入学科广场
            </Link>
          </div>
        </div>

        <div className="mb-3 flex flex-wrap gap-1.5">
          {DISCIPLINE_RADAR_PRESETS.map((preset) => {
            const active = preset.id === activePreset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => setSelectedPresetId(preset.id)}
                className={`rounded-full border px-3 py-1 text-xs ${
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

        {disciplineRadarQuery.isLoading ? (
          <div className="grid gap-3 md:grid-cols-2">
            {[0, 1].map((idx) => (
              <div
                key={idx}
                className="h-32 animate-pulse rounded-xl border border-border-variant bg-surface p-4"
              />
            ))}
          </div>
        ) : disciplineRadarQuery.data && disciplineRadarQuery.data.length > 0 ? (
          <div className="grid gap-3 md:grid-cols-2">
            {disciplineRadarQuery.data.map((paper) => {
              const key = paperSelectionKey(paper);
              return (
                <CompactRadarCard
                  key={key}
                  paper={paper}
                  selected={selectedKeys.has(key)}
                  saving={savingKey === key}
                  onToggleSelect={onToggleSelect}
                  onBookmark={onBookmarkPaper}
                  onSearchSimilar={(q) => onRunSearch(q, activePreset.scope)}
                />
              );
            })}
          </div>
        ) : (
          <div className="rounded-xl border border-border-variant bg-surface px-4 py-5 text-xs text-subtext">
            当前方向暂未拉取到最新预印本，可点击「全源深搜该方向」检索全部学术库。
          </div>
        )}
      </section>
    </div>
  );
}
