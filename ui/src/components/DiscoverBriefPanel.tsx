import { Fragment, useEffect, useRef, useState } from "react";
import { Sparkles, Layers } from "lucide-react";
import { Link } from "@tanstack/react-router";
import {
  streamDiscoverBrief,
  type BriefMetaEvent,
  type DeterministicBrief,
  type DiscoverLlmSettings,
  type LiteratureHit,
} from "../api";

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
  activeClusterId,
  onSelectCluster,
  onJumpToPaper,
}: {
  query: string;
  papers: LiteratureHit[];
  summary: DeterministicBrief | null;
  llmStatus?: DiscoverLlmSettings["effective"] | null;
  activeClusterId: string | null;
  onSelectCluster: (clusterId: string | null) => void;
  onJumpToPaper: (paperIndex: number) => void;
}) {
  const [briefText, setBriefText] = useState("");
  const [briefMeta, setBriefMeta] = useState<BriefMetaEvent | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefMode, setBriefMode] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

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

  if (!summary || papers.length === 0) return null;

  return (
    <section
      aria-label="主题聚类与研究简报"
      className="mt-5 rounded-xl border border-border-variant bg-background p-4 shadow-hairline"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-xs text-subtext">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-text">
            <Layers size={15} className="text-primary" />
            主题聚类与研究速览
          </span>
          <span>共 {summary.totalPapers} 篇去重文献</span>
          <span>· 开放全文 {summary.openAccessCount} 篇</span>
          <span>· 开源代码 {summary.openSourceCount} 篇</span>
          {summary.anchorCount > 0 && <span>· 共引奠基锚点 {summary.anchorCount} 篇</span>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {llmStatus && (
            llmStatus.configured ? (
              <span className="rounded-full border border-border-variant bg-surface px-2.5 py-1 text-xs text-subtext">
                模型已就绪 · {llmStatus.model || llmStatus.provider}
              </span>
            ) : (
              <Link
                to="/admin/opencode"
                className="rounded-full border border-accent-amber bg-accent-amber-subtle px-2.5 py-1 text-xs font-medium text-accent-amber no-underline hover:underline"
              >
                未接入大模型 · 前往「大模型接入」配置
              </Link>
            )
          )}
          <button
            type="button"
            disabled={briefLoading}
            onClick={generateBrief}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-background disabled:opacity-60"
          >
            <Sparkles size={13} />
            {briefLoading ? "正在生成简报…" : briefText ? "重新生成简报" : "生成研究简报"}
          </button>
        </div>
      </div>

      {summary.clusters.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted">自动聚类：</span>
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
            <BriefMarkdown content={briefText} onJumpToPaper={onJumpToPaper} />
          ) : (
            <p className="m-0 text-xs text-subtext">正在分析 Top 文献并归纳核心结论…</p>
          )}
        </div>
      )}
    </section>
  );
}
