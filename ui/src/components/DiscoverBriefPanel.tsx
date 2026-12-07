import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  Compass,
  Download,
  ExternalLink,
  FolderPlus,
  Layers,
  MessageSquarePlus,
  Sparkles,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import {
  streamDiscoverBrief,
  type AnchorHighlight,
  type BriefMetaEvent,
  type DeterministicBrief,
  type DiscoverLlmSettings,
  type LiteratureHit,
} from "../api";
import { classifyPaperType } from "../product/discoverWorkflows";
import { MathText } from "./MathText";

function renderInlineWithCitations(
  text: string,
  onJumpToPaper: (paperIndex: number) => void,
) {
  const parts = text.split(/(\[\d+\])/g);
  return parts.map((part, idx) => {
    const match = /^\[(\d+)\]$/.exec(part);
    if (!match) return <Fragment key={idx}>{part}</Fragment>;
    const num = Number.parseInt(match[1], 10);
    return (
      <button
        key={idx}
        type="button"
        onClick={() => onJumpToPaper(num - 1)}
        className="mx-0.5 inline-flex items-center rounded bg-primary-subtle px-1.5 py-0 text-xs font-medium text-primary hover:underline"
      >
        [{num}]
      </button>
    );
  });
}

function BriefMarkdown({
  content,
  onJumpToPaper,
}: {
  content: string;
  onJumpToPaper: (paperIndex: number) => void;
}) {
  const lines = content.split("\n");
  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-text">
      {lines.map((raw, idx) => {
        const line = raw.trim();
        if (!line) return <div key={idx} className="h-1" />;
        if (line.startsWith("### ") || line.startsWith("## ")) {
          const title = line.replace(/^#{2,3}\s+/, "");
          return (
            <h4 key={idx} className="mt-3 mb-1 text-sm font-semibold text-text">
              {title}
            </h4>
          );
        }
        if (line.startsWith("- ") || line.startsWith("* ")) {
          const body = line.slice(2);
          return (
            <p key={idx} className="my-0.5 pl-3 text-subtext">
              <span className="mr-1.5 text-primary">•</span>
              {renderInlineWithCitations(body, onJumpToPaper)}
            </p>
          );
        }
        if (line.startsWith("> ")) {
          return (
            <p key={idx} className="mt-2 mb-0 rounded-lg bg-surface px-3 py-2 text-xs text-subtext">
              {renderInlineWithCitations(line.slice(2), onJumpToPaper)}
            </p>
          );
        }
        return (
          <p key={idx} className="my-0.5 text-subtext">
            {renderInlineWithCitations(line, onJumpToPaper)}
          </p>
        );
      })}
    </div>
  );
}

export function DiscoverBriefPanel({
  query,
  papers,
  summary,
  llmStatus,
  clusteringLoading = false,
  activeClusterId,
  savingBrief = false,
  onSelectCluster,
  onJumpToPaper,
  onFollowUpBrief,
  onSaveBriefToProject,
  onCreateProjectFromDiscover,
}: {
  query: string;
  papers: LiteratureHit[];
  summary: DeterministicBrief | null;
  llmStatus?: DiscoverLlmSettings["effective"] | null;
  clusteringLoading?: boolean;
  activeClusterId: string | null;
  savingBrief?: boolean;
  onSelectCluster: (clusterId: string | null) => void;
  onJumpToPaper: (paperIndex: number) => void;
  onFollowUpBrief?: (query: string, briefText: string) => void;
  onSaveBriefToProject?: (query: string, briefText: string) => void;
  onCreateProjectFromDiscover?: (payload: {
    briefText?: string;
    starterPapers: LiteratureHit[];
    anchors: AnchorHighlight[];
  }) => void;
}) {
  const [briefText, setBriefText] = useState("");
  const [briefMeta, setBriefMeta] = useState<BriefMetaEvent | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefMode, setBriefMode] = useState<string | null>(null);
  const [anchorsOpen, setAnchorsOpen] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  const starterReadings = useMemo(() => {
    const scored = papers
      .map((paper, idx) => ({
        paper,
        idx,
        isSurvey: classifyPaperType(paper) === "survey",
        score:
          (classifyPaperType(paper) === "survey" ? 500 : 0) +
          (paper.citations ?? 0) +
          (paper.votes ?? 0) * 5,
      }))
      .filter((item) => item.isSurvey || (item.paper.citations ?? 0) >= 10)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    return scored;
  }, [papers]);

  useEffect(() => {
    controllerRef.current?.abort();
    setBriefText("");
    setBriefMeta(null);
    setBriefLoading(false);
    setBriefError(null);
    setBriefMode(null);
  }, [query, papers.length]);

  const generateBrief = () => {
    if (!query || papers.length === 0) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    setBriefText("");
    setBriefMeta(null);
    setBriefError(null);
    setBriefLoading(true);
    setBriefMode(null);

    streamDiscoverBrief({
      query,
      papers,
      signal: controller.signal,
      onMeta: (meta) => setBriefMeta(meta),
      onDelta: (delta) => setBriefText((prev) => prev + delta),
      onDone: (mode) => {
        setBriefMode(mode);
        setBriefLoading(false);
      },
    }).catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setBriefLoading(false);
      setBriefError(err instanceof Error ? err.message : "研究简报生成失败");
    });
  };

  const exportBriefMarkdown = () => {
    if (!briefText) return;
    const blob = new Blob([`# 研究简报：${query}\n\n${briefText}\n`], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(query || "research-brief").replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (!summary || papers.length === 0) return null;

  const anchorItems = summary.anchors ?? [];

  return (
    <section
      aria-label="主题聚类与研究简报"
      className="mt-2.5 rounded-xl border border-border-variant bg-background p-3 shadow-hairline"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-subtext">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-text">
            <Layers size={15} className="text-primary" />
            主题聚类与研究速览
          </span>
          {summary.clusterMode === "llm" ? (
            <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
              AI 语义聚类
            </span>
          ) : clusteringLoading ? (
            <span className="inline-flex items-center gap-1 rounded bg-surface px-1.5 py-0.5 text-muted">
              <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-border border-t-primary" />
              聚类中…
            </span>
          ) : null}
          <span>开放全文 {summary.openAccessCount} · 开源 {summary.openSourceCount}</span>
          {(anchorItems.length > 0 || starterReadings.length > 0) && (
            <button
              type="button"
              onClick={() => setAnchorsOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-full border border-primary bg-primary-subtle px-2.5 py-0.5 font-medium text-primary"
            >
              <Compass size={12} />
              新手必读路线 ({anchorItems.length + starterReadings.length})
              <ChevronDown size={12} className={anchorsOpen ? "rotate-180" : ""} />
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {llmStatus && !llmStatus.configured && (
            <Link
              to="/admin/opencode"
              className="rounded-full border border-accent-amber bg-accent-amber-subtle px-2.5 py-0.5 text-xs font-medium text-accent-amber no-underline hover:underline"
            >
              未配置模型
            </Link>
          )}
          <button
            type="button"
            disabled={briefLoading}
            onClick={generateBrief}
            title={
              llmStatus?.configured
                ? `模型：${llmStatus.model || llmStatus.provider}`
                : "生成研究简报"
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-background disabled:opacity-60"
          >
            <Sparkles size={13} />
            {briefLoading ? "正在生成简报…" : briefText ? "重新生成简报" : "生成研究简报"}
          </button>
        </div>
      </div>

      {summary.clusters.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onSelectCluster(null)}
            className={`rounded-full border px-2.5 py-0.5 text-xs ${
              activeClusterId === null
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-surface text-subtext"
            }`}
          >
            全部方向 ({summary.totalPapers})
          </button>
          {summary.clusters.map((cluster) => (
            <button
              key={cluster.id}
              type="button"
              onClick={() =>
                onSelectCluster(activeClusterId === cluster.id ? null : cluster.id)
              }
              className={`rounded-full border px-2.5 py-0.5 text-xs ${
                activeClusterId === cluster.id
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-surface text-subtext"
              }`}
            >
              {cluster.label} ({cluster.count})
            </button>
          ))}
        </div>
      )}

      {briefError && (
        <p className="mt-3 mb-0 rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
          {briefError}
        </p>
      )}

      {anchorsOpen && (anchorItems.length > 0 || starterReadings.length > 0) && (
        <div className="mt-2.5 rounded-lg border border-border-variant bg-surface p-3 text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-text">
              核心脉络与新手必读路线（共引奠基锚点 + 综述 / 高引精选）
            </span>
            {onCreateProjectFromDiscover && (
              <button
                type="button"
                onClick={() =>
                  onCreateProjectFromDiscover({
                    briefText: briefText || undefined,
                    starterPapers: starterReadings.map((s) => s.paper),
                    anchors: anchorItems.slice(0, 4),
                  })
                }
                className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary-subtle px-2 py-0.5 font-medium text-primary hover:opacity-90"
              >
                <FolderPlus size={12} />
                一键基于此创建研究项目
              </button>
            )}
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {anchorItems.slice(0, 4).map((anchor) => (
              <div
                key={anchor.id}
                className="flex flex-col justify-between rounded-lg border border-border-variant bg-background p-2.5"
              >
                <div>
                  <div className="mb-1 flex items-center gap-1.5 text-xs">
                    <span className="rounded bg-accent-blue-subtle px-1.5 py-0.5 font-medium text-accent-blue">
                      共引奠基 · 被 {anchor.citedByCount} 篇引用
                    </span>
                    {anchor.year && <span className="text-muted">{anchor.year}</span>}
                    {anchor.citations !== undefined && (
                      <span className="text-muted">{anchor.citations} 总引用</span>
                    )}
                  </div>
                  <div className="font-medium text-text">
                    <MathText text={anchor.title} />
                  </div>
                  {anchor.authors && anchor.authors.length > 0 && (
                    <div className="mt-1 truncate text-muted">{anchor.authors.join(", ")}</div>
                  )}
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <a
                    href={`https://openalex.org/${anchor.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                  >
                    OpenAlex 详情 <ExternalLink size={11} />
                  </a>
                  {anchor.oaUrl && (
                    <a
                      href={anchor.oaUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                    >
                      <BookOpen size={11} /> 开放全文
                    </a>
                  )}
                </div>
              </div>
            ))}
            {starterReadings.map(({ paper, idx, isSurvey }) => (
              <div
                key={`${paper.source}:${paper.id}`}
                className="flex flex-col justify-between rounded-lg border border-border-variant bg-background p-2.5"
              >
                <div>
                  <div className="mb-1 flex items-center gap-1.5 text-xs">
                    <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
                      {isSurvey ? "领域综述" : "高引代表作"} · [{idx + 1}]
                    </span>
                    {paper.publicationDate && (
                      <span className="text-muted">{paper.publicationDate}</span>
                    )}
                    {paper.citations !== undefined && (
                      <span className="text-muted">{paper.citations} 引用</span>
                    )}
                  </div>
                  <div className="font-medium text-text">
                    <MathText text={paper.title} />
                  </div>
                </div>
                <div className="mt-2 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => onJumpToPaper(idx)}
                    className="font-medium text-primary hover:underline"
                  >
                    定位论文卡片 [{idx + 1}]
                  </button>
                  {paper.oaUrl && (
                    <a
                      href={paper.oaUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                    >
                      <BookOpen size={11} /> 开放全文
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {(briefText || briefLoading) && (
        <div className="mt-3 border-t border-border-variant pt-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span>
              {briefMeta?.configured && briefMode !== "deterministic"
                ? `AI 研究简报（${briefMeta.provider} · ${briefMeta.model}，点击 [n] 跳转对应论文）`
                : "结构化统计简报（点击 [n] 跳转对应论文）"}
            </span>
          </div>
          {briefText ? (
            <>
              <BriefMarkdown content={briefText} onJumpToPaper={onJumpToPaper} />
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border-variant pt-2.5 text-xs">
                {onFollowUpBrief && (
                  <button
                    type="button"
                    onClick={() => onFollowUpBrief(query, briefText)}
                    className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 font-medium text-background"
                  >
                    <MessageSquarePlus size={12} />
                    基于此简报发起追问
                  </button>
                )}
                {onSaveBriefToProject && (
                  <button
                    type="button"
                    disabled={savingBrief}
                    onClick={() => onSaveBriefToProject(query, briefText)}
                    className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1 text-text hover:border-primary disabled:opacity-50"
                  >
                    <FolderPlus size={12} />
                    {savingBrief ? "保存中…" : "保存简报至项目"}
                  </button>
                )}
                {onCreateProjectFromDiscover && (
                  <button
                    type="button"
                    onClick={() =>
                      onCreateProjectFromDiscover({
                        briefText,
                        starterPapers: starterReadings.map((s) => s.paper),
                        anchors: anchorItems.slice(0, 4),
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-primary bg-primary-subtle px-2.5 py-1 font-medium text-primary hover:opacity-90"
                  >
                    <FolderPlus size={12} />
                    一键基于此创建研究项目
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportBriefMarkdown}
                  className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1 text-subtext hover:border-primary hover:text-primary"
                >
                  <Download size={12} />
                  导出 Markdown
                </button>
              </div>
            </>
          ) : (
            <p className="m-0 text-xs text-subtext">正在分析 Top 文献并归纳核心结论…</p>
          )}
        </div>
      )}
    </section>
  );
}
