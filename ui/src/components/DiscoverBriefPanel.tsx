import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  Compass,
  Download,
  ExternalLink,
  FolderPlus,
  Layers,
  MessageSquarePlus,
  Sparkles,
  X,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import {
  streamDiscoverBrief,
  type AnchorHighlight,
  type BriefCitationItem,
  type DeterministicBrief,
  type DiscoverLlmSettings,
  type DiscoverModelOption,
  type LiteratureHit,
} from "../api";
import { usePopover } from "./ModelPicker";
import { ProviderLogo, resolveModelProvider } from "./ProviderLogo";
import {
  EMPTY_BRIEF_SNAPSHOT,
  type DiscoverBriefSnapshot,
} from "../product/discoverHistoryStore";
import {
  parseBriefBlocks,
  parseBriefInline,
  type BriefInlineToken,
} from "./briefMarkdownParser";
import { classifyPaperType } from "../product/discoverWorkflows";
import { MathText } from "./MathText";

function citationLabel(item: BriefCitationItem) {
  if (item.basis === "paper") return "整篇论文";
  if (item.quoteStatus === "mismatch") return "引句未匹配";
  if (item.quoteStatus === "unquoted") return "未提供引句";
  if (item.quoteStatus !== "matched") return "旧引用未核对";
  return item.basis === "abstract" ? "仅摘要" : "正文引句匹配";
}

interface BriefRenderOptions {
  allowPaperFallback: boolean;
  onJumpToPaper: (paperIndex: number, paperId?: string) => void;
  citations: Map<number, BriefCitationItem>;
  onOpenCitation: (item: BriefCitationItem) => void;
}

function renderBriefInlineTokens(
  tokens: BriefInlineToken[],
  opts: BriefRenderOptions,
  keyPrefix = "",
): ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.kind) {
      case "text":
        return <MathText key={key} text={token.text} disableLinks />;
      case "bold":
        return (
          <strong key={key} className="font-semibold text-text">
            {renderBriefInlineTokens(token.children, opts, key)}
          </strong>
        );
      case "italic":
        return (
          <em key={key} className="italic">
            {renderBriefInlineTokens(token.children, opts, key)}
          </em>
        );
      case "strike":
        return (
          <del key={key} className="line-through">
            {renderBriefInlineTokens(token.children, opts, key)}
          </del>
        );
      case "code":
        return (
          <code
            key={key}
            className="rounded bg-surface px-1 py-0.5 font-mono text-xs text-text"
          >
            {token.text}
          </code>
        );
      case "link":
        return (
          <a
            key={key}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline-offset-2 hover:underline"
          >
            {token.label}
          </a>
        );
      case "citations":
        return (
          <Fragment key={key}>
            {token.numbers.map((num, nIdx) => {
              const target = opts.citations.get(num);
              if (!target && !opts.allowPaperFallback) {
                return <span key={nIdx} className="text-muted">[{num}]</span>;
              }
              const paperOnly = target?.basis === "paper";
              const label = target && citationLabel(target);
              const tip = target
                ? [target.paperTitle, label, (target.basis === "xml" || target.basis === "html") ? `正文第 ${target.page} 段` : target.page > 0 && `第 ${target.page} 页`].filter(Boolean).join(" · ")
                : "跳转到对应论文";
              return (
                <button
                  key={`${key}-c-${nIdx}`}
                  type="button"
                  title={tip}
                  onClick={() => target && !paperOnly
                    ? opts.onOpenCitation(target)
                    : opts.onJumpToPaper(target?.paperIndex ?? num - 1, target?.paperId)}
                  className="mx-0.5 inline-flex items-center rounded bg-primary-subtle px-1.5 py-0 text-xs font-medium text-primary hover:underline"
                >
                  [{num}]
                  {target && (target.quoteStatus !== "matched" || target.basis === "abstract") && (
                    <span className="ml-1 text-subtext">{label}</span>
                  )}
                </button>
              );
            })}
          </Fragment>
        );
    }
  });
}

function BriefMarkdown({
  content,
  renderOpts,
}: {
  content: string;
  renderOpts: BriefRenderOptions;
}) {
  const blocks = useMemo(() => parseBriefBlocks(content), [content]);
  return (
    <div className="space-y-2 text-sm leading-relaxed text-text">
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case "heading": {
            const inline = renderBriefInlineTokens(
              parseBriefInline(block.text),
              renderOpts,
              `h-${idx}`,
            );
            if (block.level <= 2) {
              return (
                <h3
                  key={idx}
                  className="mt-3 mb-1 border-b border-border-variant pb-1 text-sm font-semibold text-text first:mt-0"
                >
                  {inline}
                </h3>
              );
            }
            return (
              <h4
                key={idx}
                className="mt-2.5 mb-0.5 text-xs font-semibold text-text first:mt-0"
              >
                {inline}
              </h4>
            );
          }
          case "hr":
            return <hr key={idx} className="my-2 border-border-variant" />;
          case "code":
            return (
              <pre
                key={idx}
                className="my-1.5 overflow-x-auto rounded-lg border border-border-variant bg-surface p-3 font-mono text-xs leading-relaxed text-text"
              >
                <code>{block.code}</code>
              </pre>
            );
          case "blockquote":
            return (
              <blockquote
                key={idx}
                className="my-1.5 space-y-1 rounded-lg border-l-2 border-primary bg-surface px-3 py-2 text-xs text-subtext"
              >
                {block.lines.map((line, lineIdx) => (
                  <p key={lineIdx} className="m-0">
                    {renderBriefInlineTokens(
                      parseBriefInline(line),
                      renderOpts,
                      `bq-${idx}-${lineIdx}`,
                    )}
                  </p>
                ))}
              </blockquote>
            );
          case "table":
            return (
              <div
                key={idx}
                className="my-2 overflow-x-auto rounded-lg border border-border-variant"
              >
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="bg-surface text-text">
                    <tr>
                      {block.headers.map((head, hIdx) => (
                        <th
                          key={hIdx}
                          className="border-b border-border-variant px-3 py-2 font-semibold"
                        >
                          {renderBriefInlineTokens(
                            parseBriefInline(head),
                            renderOpts,
                            `th-${idx}-${hIdx}`,
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-variant text-subtext">
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {block.headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-3 py-2 align-top">
                            {renderBriefInlineTokens(
                              parseBriefInline(row[cIdx] ?? ""),
                              renderOpts,
                              `td-${idx}-${rIdx}-${cIdx}`,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag
                key={idx}
                className={`my-1 space-y-1 pl-5 text-subtext ${
                  block.ordered ? "list-decimal" : "list-disc"
                }`}
              >
                {block.items.map((item, itemIdx) => (
                  <li
                    key={itemIdx}
                    className={item.indent > 0 ? "ml-4" : undefined}
                  >
                    {renderBriefInlineTokens(
                      parseBriefInline(item.text),
                      renderOpts,
                      `li-${idx}-${itemIdx}`,
                    )}
                  </li>
                ))}
              </ListTag>
            );
          }
          case "paragraph":
            return (
              <p key={idx} className="my-0.5 text-subtext">
                {renderBriefInlineTokens(
                  parseBriefInline(block.text),
                  renderOpts,
                  `p-${idx}`,
                )}
              </p>
            );
        }
      })}
    </div>
  );
}

function BriefCitationAside({
  item,
  onClose,
  onJumpToPaper,
}: {
  item: BriefCitationItem;
  onClose: () => void;
  onJumpToPaper: (paperIndex: number, paperId?: string) => void;
}) {
  const [fullPage, setFullPage] = useState(false);
  const isAbstract = item.basis === "abstract" || item.page <= 0;
  const lines = item.lines ?? [];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const ls = Math.max(1, item.lineStart);
  const le = Math.max(ls, item.lineEnd);
  const start = fullPage ? 1 : Math.max(1, ls - 4);
  const end = fullPage ? lines.length : Math.min(lines.length, le + 4);

  return (
    <div className="pointer-events-none fixed inset-y-0 right-0 z-40 flex w-full max-w-xl justify-end">
      <aside
        aria-label="速览段落原文"
        className="pointer-events-auto flex h-full w-full flex-col border-l border-border bg-background shadow-elevated"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border-variant px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {isAbstract ? (
                <span className="rounded bg-accent-amber-subtle px-1.5 py-0.5 font-medium text-accent-amber">仅摘要</span>
              ) : (
                <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">{item.quoteStatus === "matched" ? "原文段落" : "候选段落"}</span>
              )}
              <span className="text-muted">
                {isAbstract
                  ? "来源：论文摘要"
                  : item.basis === "html" ? `网页 · 正文第 ${item.page} 段` : item.basis === "xml" ? `Europe PMC · 正文第 ${item.page} 段` : `第 ${item.page} 页 · 第 ${ls}${le > ls ? `–${le}` : ""} 行`}
              </span>
            </div>
            <p className="mt-1.5 line-clamp-3 text-sm font-medium text-text">{item.paperTitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-muted hover:text-text"
            aria-label="关闭段落原文"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {item.quoteStatus === "matched" && item.matchedQuote ? (
            <div className="mb-3">
              <p className="mb-1 text-xs text-subtext">引句与{isAbstract ? "摘要" : "正文"}匹配，请结合上下文判断结论。</p>
              <blockquote className="border-l-2 border-primary pl-3 text-sm text-text">{item.matchedQuote}</blockquote>
            </div>
          ) : (
            <p className="mb-3 text-xs text-accent-amber">{citationLabel(item)}。以下内容仅供核对，无法确认它支持简报中的结论。</p>
          )}
          {isAbstract ? (
            <p className="whitespace-pre-wrap break-words rounded-lg bg-surface p-3 text-xs leading-5 text-text">
              {item.excerpt}
            </p>
          ) : lines.length > 0 ? (
            <div>
              <div className="rounded-lg bg-surface p-2 text-xs leading-5">
                {Array.from({ length: end - start + 1 }, (_, offset) => {
                  const lineNo = start + offset;
                  const highlighted = item.quoteStatus === "matched" && lineNo >= ls && lineNo <= le;
                  return (
                    <div
                      key={lineNo}
                      className={`flex gap-2 rounded px-1 ${highlighted ? "bg-primary-subtle text-primary" : "text-text"}`}
                    >
                      <span className="w-8 shrink-0 select-none text-right tabular-nums text-muted">{lineNo}</span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{lines[lineNo - 1] || " "}</span>
                    </div>
                  );
                })}
              </div>
              {lines.length > end - start && (
                <button
                  type="button"
                  onClick={() => setFullPage((v) => !v)}
                  className="mt-2 text-xs text-primary hover:underline"
                >
                  {fullPage ? "收起为前后上下文" : `展开整页（共 ${lines.length} 行）`}
                </button>
              )}
            </div>
          ) : (
            <p className="whitespace-pre-wrap break-words text-xs leading-5 text-text">{item.excerpt}</p>
          )}
          <button
            type="button"
            onClick={() => {
              onClose();
              onJumpToPaper(item.paperIndex, item.paperId);
            }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-3 py-1.5 text-xs text-text hover:text-primary"
          >
            <ExternalLink size={13} /> 跳到搜索结果中的这篇论文
          </button>
        </div>
      </aside>
    </div>
  );
}

function DiscoverModelPicker({
  llmSettings,
  selectedModel,
  disabled,
  onSelectModel,
}: {
  llmSettings: DiscoverLlmSettings;
  selectedModel: string | null;
  disabled?: boolean;
  onSelectModel: (modelId: string | null) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, ref } = usePopover(triggerRef);

  const defaultOption =
    llmSettings.models.find((m) => m.id === llmSettings.defaultModel) ??
    llmSettings.models[0] ??
    null;
  const activeOption = selectedModel
    ? llmSettings.models.find((m) => m.id === selectedModel) ?? defaultOption
    : defaultOption;

  const groupedModels = useMemo(() => {
    const groups: {
      groupId: string;
      label: string;
      providerKey: ReturnType<typeof resolveModelProvider>["key"];
      models: DiscoverModelOption[];
    }[] = [];
    const byId = new Map<string, (typeof groups)[number]>();
    for (const model of llmSettings.models) {
      const meta = resolveModelProvider(model.id);
      let group = byId.get(meta.groupId);
      if (!group) {
        group = {
          groupId: meta.groupId,
          label: model.providerName || meta.label,
          providerKey: meta.key,
          models: [],
        };
        byId.set(meta.groupId, group);
        groups.push(group);
      }
      group.models.push(model);
    }
    return groups;
  }, [llmSettings.models]);

  if (!activeOption) return null;

  const activeProviderKey = resolveModelProvider(activeOption.id).key;
  const activeLabel = activeOption.label || activeOption.model;

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="选择论文发现模型"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-2.5 text-xs text-text transition-colors hover:border-primary disabled:opacity-50"
      >
        <ProviderLogo providerKey={activeProviderKey} size={13} />
        <span className="max-w-36 truncate font-medium">{activeLabel}</span>
        {selectedModel === null && <span className="text-muted">· 默认</span>}
        <ChevronDown size={12} className="shrink-0 text-muted" />
      </button>

      {open && (
        <div
          ref={ref}
          role="menu"
          aria-label="论文发现可用模型"
          className="absolute right-0 z-50 mt-1.5 max-h-80 w-64 overflow-y-auto rounded-xl border border-border bg-background p-1.5 shadow-modal"
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={selectedModel === null}
            onClick={() => {
              onSelectModel(null);
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-xs text-text hover:bg-surface"
          >
            <div className="min-w-0 flex-1">
              <div className="font-medium">默认模型</div>
              <div className="truncate text-muted">
                跟随默认 · {defaultOption?.label || defaultOption?.model}
              </div>
            </div>
            {selectedModel === null && <Check size={13} className="shrink-0 text-primary" />}
          </button>

          <div className="my-1 border-t border-border-variant" />

          {groupedModels.map((group) => (
            <div key={group.groupId} className="mb-1 last:mb-0">
              <div className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-subtext">
                <ProviderLogo providerKey={group.providerKey} size={12} />
                <span className="truncate">{group.label}</span>
              </div>
              {group.models.map((model) => {
                const isSelected = selectedModel === model.id;
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    onClick={() => {
                      onSelectModel(model.id);
                      setOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs text-text hover:bg-surface"
                  >
                    <span className="min-w-0 flex-1 truncate">{model.label || model.model}</span>
                    {model.isDefault && (
                      <span className="shrink-0 rounded bg-surface px-1 py-0.5 text-xs text-subtext">
                        默认
                      </span>
                    )}
                    {model.isFree && (
                      <span className="shrink-0 rounded bg-accent-green-subtle px-1 py-0.5 text-xs text-accent-green">
                        免费
                      </span>
                    )}
                    {isSelected && <Check size={13} className="shrink-0 text-primary" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function DiscoverBriefPanel({
  query,
  papers,
  summary,
  llmSettings,
  selectedModel = null,
  onSelectModel,
  isAdmin = false,
  clusteringLoading = false,
  activeClusterId,
  savingBrief = false,
  briefState,
  onBriefStateChange,
  onSelectCluster,
  onJumpToPaper,
  onFollowUpBrief,
  onSaveBriefToProject,
  onCreateProjectFromDiscover,
}: {
  query: string;
  papers: LiteratureHit[];
  summary: DeterministicBrief | null;
  llmSettings?: DiscoverLlmSettings | null;
  selectedModel?: string | null;
  onSelectModel?: (modelId: string | null) => void;
  isAdmin?: boolean;
  clusteringLoading?: boolean;
  activeClusterId: string | null;
  savingBrief?: boolean;
  briefState?: DiscoverBriefSnapshot;
  onBriefStateChange?: (
    updater: DiscoverBriefSnapshot | ((prev: DiscoverBriefSnapshot) => DiscoverBriefSnapshot),
  ) => void;
  onSelectCluster: (clusterId: string | null) => void;
  onJumpToPaper: (paperIndex: number, paperId?: string) => void;
  onFollowUpBrief?: (query: string, briefText: string) => void;
  onSaveBriefToProject?: (query: string, briefText: string) => void;
  onCreateProjectFromDiscover?: (payload: {
    briefText?: string;
    starterPapers: LiteratureHit[];
    anchors: AnchorHighlight[];
  }) => void;
}) {
  const [internalBrief, setInternalBrief] = useState<DiscoverBriefSnapshot>(EMPTY_BRIEF_SNAPSHOT);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefStageText, setBriefStageText] = useState("");
  const [openCitation, setOpenCitation] = useState<BriefCitationItem | null>(null);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [anchorsOpen, setAnchorsOpen] = useState(false);
  const clusterPopover = usePopover();
  const controllerRef = useRef<AbortController | null>(null);
  const prevQueryRef = useRef(query);
  const activeCluster = summary?.clusters.find((c) => c.id === activeClusterId) ?? null;

  const effectiveBrief = briefState ?? internalBrief;
  const briefText = effectiveBrief.briefText;

  const briefCitationsMap = useMemo(() => {
    const m = new Map<number, BriefCitationItem>();
    for (const c of effectiveBrief.citations ?? []) m.set(c.num, c);
    return m;
  }, [effectiveBrief]);
  const handleOpenCitation = useCallback((item: BriefCitationItem) => {
    setOpenCitation(item);
  }, []);
  const briefRenderOpts = useMemo<BriefRenderOptions>(
    () => ({
      onJumpToPaper, citations: briefCitationsMap, onOpenCitation: handleOpenCitation,
      allowPaperFallback: !briefLoading && effectiveBrief.citations == null,
    }),
    [onJumpToPaper, briefCitationsMap, handleOpenCitation, briefLoading, effectiveBrief.citations],
  );
  const briefMeta = effectiveBrief.briefMeta;
  const briefMode = effectiveBrief.briefMode;

  const updateBrief = useCallback(
    (
      updater: DiscoverBriefSnapshot | ((prev: DiscoverBriefSnapshot) => DiscoverBriefSnapshot),
    ) => {
      if (onBriefStateChange) {
        onBriefStateChange(updater);
      } else {
        setInternalBrief(updater);
      }
    },
    [onBriefStateChange],
  );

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
    const queryChanged = prevQueryRef.current !== query;
    prevQueryRef.current = query;
    if (queryChanged) {
      controllerRef.current?.abort();
      setBriefLoading(false);
      setBriefError(null);
      if (!onBriefStateChange) {
        setInternalBrief(EMPTY_BRIEF_SNAPSHOT);
      }
    }
    return () => {
      controllerRef.current?.abort();
    };
  }, [query, onBriefStateChange]);

  const generateBrief = () => {
    if (!query || papers.length === 0) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    updateBrief(EMPTY_BRIEF_SNAPSHOT);
    setBriefError(null);
    setBriefStageText("准备读取论文正文…");
    setOpenCitation(null);
    setBriefLoading(true);

    streamDiscoverBrief({
      query,
      papers,
      model: selectedModel ?? undefined,
      signal: controller.signal,
      onMeta: (meta) => updateBrief((prev) => ({ ...prev, briefMeta: meta })),
      onProgress: (info) =>
        setBriefStageText(
          `正在读取论文正文 ${info.done}/${info.total} 篇（全文 ${info.fulltext} 篇 · 仅摘要 ${info.abstract} 篇）`,
        ),
      onDelta: (delta) => {
        setBriefStageText("");
        updateBrief((prev) => ({ ...prev, briefText: prev.briefText + delta }));
      },
      onCitations: (items) => updateBrief((prev) => ({ ...prev, citations: items })),
      onDone: (mode) => {
        updateBrief((prev) => ({ ...prev, briefMode: mode }));
        setBriefStageText("");
        setBriefLoading(false);
      },
    }).catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setBriefStageText("");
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
          {summary.clusters.length > 0 && (
            <div ref={clusterPopover.ref} className="relative inline-flex">
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={clusterPopover.open}
                onClick={() => clusterPopover.setOpen((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                  activeCluster
                    ? "border-primary bg-primary-subtle font-medium text-primary"
                    : "border-border-variant bg-surface text-subtext hover:border-primary hover:text-text"
                }`}
              >
                <span className="max-w-44 truncate">
                  {activeCluster
                    ? `方向：${activeCluster.label} (${activeCluster.count})`
                    : `研究方向 (${summary.clusters.length})`}
                </span>
                <ChevronDown
                  size={12}
                  className={clusterPopover.open ? "rotate-180 transition-transform" : "transition-transform"}
                />
              </button>
              {clusterPopover.open && (
                <div
                  role="menu"
                  aria-label="按研究方向筛选"
                  className="absolute top-full left-0 z-30 mt-1.5 max-h-72 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-border bg-background p-1.5 text-xs shadow-dropdown"
                >
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={activeClusterId === null}
                    onClick={() => {
                      onSelectCluster(null);
                      clusterPopover.setOpen(false);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-text hover:bg-surface"
                  >
                    <span className="truncate font-medium">全部方向</span>
                    <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-muted">
                      <span>{summary.totalPapers}</span>
                      {activeClusterId === null && <Check size={13} className="text-primary" />}
                    </span>
                  </button>
                  <div className="my-1 border-t border-border-variant" />
                  {summary.clusters.map((cluster) => {
                    const selected = activeClusterId === cluster.id;
                    return (
                      <button
                        key={cluster.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          onSelectCluster(selected ? null : cluster.id);
                          clusterPopover.setOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-text hover:bg-surface"
                      >
                        <span className="min-w-0 truncate">{cluster.label}</span>
                        <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-muted">
                          <span>{cluster.count}</span>
                          {selected && <Check size={13} className="text-primary" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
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
          {llmSettings && !llmSettings.effective.configured && (
            isAdmin ? (
              <Link
                to="/admin/opencode"
                className="rounded-full border border-accent-amber bg-accent-amber-subtle px-2.5 py-0.5 text-xs font-medium text-accent-amber no-underline hover:underline"
              >
                未配置模型
              </Link>
            ) : (
              <span className="rounded-full border border-border-variant bg-surface px-2.5 py-0.5 text-xs font-medium text-subtext">
                未配置模型
              </span>
            )
          )}
          {llmSettings && llmSettings.models.length > 0 && onSelectModel && (
            <DiscoverModelPicker
              llmSettings={llmSettings}
              selectedModel={selectedModel}
              disabled={briefLoading}
              onSelectModel={onSelectModel}
            />
          )}
          <button
            type="button"
            disabled={briefLoading}
            onClick={generateBrief}
            title={
              llmSettings?.effective.configured
                ? `模型：${
                    (selectedModel
                      ? llmSettings.models.find((m) => m.id === selectedModel)?.label
                      : llmSettings.effective.label) ||
                    llmSettings.effective.model ||
                    llmSettings.effective.provider
                  }`
                : "生成研究简报"
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-background disabled:opacity-60"
          >
            <Sparkles size={13} />
            {briefLoading ? "正在生成简报…" : briefText ? "重新生成简报" : "生成研究简报"}
          </button>
        </div>
      </div>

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
                ? `AI 研究简报（${briefMeta.label || briefMeta.model}，${
                    (effectiveBrief.citations?.length ?? 0) > 0
                      ? "点击 [n] 核对来源，引句匹配不代表结论已验证"
                      : briefLoading ? "正在整理引用" : effectiveBrief.citations ? "无可定位引用" : "点击 [n] 跳转对应论文"
                  }）`
                : "结构化统计简报（点击 [n] 跳转对应论文）"}
            </span>
          </div>
          {briefLoading && briefStageText && (
            <p className="mb-2 text-xs text-muted">{briefStageText}</p>
          )}
          {briefText ? (
            <>
              <BriefMarkdown content={briefText} renderOpts={briefRenderOpts} />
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
          {openCitation && (
        <BriefCitationAside
          key={`${openCitation.num}-${openCitation.paperId}-${openCitation.page}-${openCitation.lineStart}`}
          item={openCitation}
          onClose={() => setOpenCitation(null)}
          onJumpToPaper={onJumpToPaper}
        />
      )}
</section>
  );
}
