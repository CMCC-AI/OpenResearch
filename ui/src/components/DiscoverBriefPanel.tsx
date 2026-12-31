import { m } from "../paraglide/messages.js";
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
import { briefParagraphs, briefWithReferences, isPublishedBrief } from "../product/briefPublication";
import { MathText } from "./MathText";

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
              const label = target?.basis === "abstract" ? "摘要" : "";
              const tip = target
                ? [target.paperTitle, label, (target.basis === "xml" || target.basis === "html") ? `正文第 ${target.page} 段` : target.page > 0 && `第 ${target.page} 页`].filter(Boolean).join(" · ")
                : "跳转到对应论文";
              return (
                <button
                  key={`${key}-c-${nIdx}`}
                  type="button"
                  title={tip}
                  aria-label={`${target && !paperOnly ? "查看引文原文" : "跳转到论文"} [${num}] ${tip}`}
                  onClick={() => target && !paperOnly
                    ? opts.onOpenCitation(target)
                    : opts.onJumpToPaper(target?.paperIndex ?? num - 1, target?.paperId)}
                  className="mx-0.5 inline-flex items-center rounded bg-primary-subtle px-1.5 py-0 text-xs font-medium text-primary hover:underline"
                >
                  [{num}]
                  {target?.basis === "abstract" && (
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
              <div key={idx} className="my-0.5 text-subtext">
                {renderBriefInlineTokens(
                  parseBriefInline(block.text),
                  renderOpts,
                  `p-${idx}`,
                )}
              </div>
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
                <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">原文段落</span>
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
          {!isAbstract && item.quoteStatus === "matched" && item.matchedQuote && (
            <blockquote className="mb-3 border-l-2 border-primary pl-3 text-sm text-text">{item.matchedQuote}</blockquote>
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
        aria-label={m.brief_model_select_aria()}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-2.5 text-xs text-text transition-colors hover:border-primary disabled:opacity-50"
      >
        <ProviderLogo providerKey={activeProviderKey} size={13} />
        <span className="max-w-36 truncate font-medium">{activeLabel}</span>
        {selectedModel === null && <span className="text-muted">{m.brief_model_default_suffix()}</span>}
        <ChevronDown size={12} className="shrink-0 text-muted" />
      </button>

      {open && (
        <div
          ref={ref}
          role="menu"
          aria-label={m.brief_model_list_aria()}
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
              <div className="font-medium">{m.brief_model_default_title()}</div>
              <div className="truncate text-muted">
                {m.brief_model_follow_default({ name: defaultOption?.label || defaultOption?.model || "" })}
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
                        {m.brief_model_default_badge()}
                      </span>
                    )}
                    {model.isFree && (
                      <span className="shrink-0 rounded bg-accent-green-subtle px-1 py-0.5 text-xs text-accent-green">
                        {m.brief_model_free_badge()}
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
  const briefText = useMemo(() => briefWithReferences(effectiveBrief), [effectiveBrief]);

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

    let briefMeta: DiscoverBriefSnapshot["briefMeta"] = null;
    setBriefError(null);
    setBriefStageText("准备读取论文正文…");
    setOpenCitation(null);
    setBriefLoading(true);

    streamDiscoverBrief({
      query,
      papers,
      clusters: summary?.clusterMode === "llm" ? summary.clusters : undefined,
      onStage: setBriefStageText,
      model: selectedModel ?? undefined,
      signal: controller.signal,
      onMeta: (meta) => { briefMeta = meta; },
      onProgress: (info) =>
        setBriefStageText(
          `正在读取论文正文 ${info.done}/${info.total} 篇（全文 ${info.fulltext} 篇 · 仅摘要 ${info.abstract} 篇）`,
        ),
    }).then((result) => {
      if (controller.signal.aborted) return;
      setBriefStageText("");
      setBriefLoading(false);
      if (!result || !isPublishedBrief({ ...EMPTY_BRIEF_SNAPSHOT, ...result })) {
        setBriefError(m.brief_insufficient_evidence());
        return;
      }
      setOpenCitation(null);
      updateBrief({ ...EMPTY_BRIEF_SNAPSHOT, ...result, briefMeta, briefMode: "llm" });
    }).catch((err: unknown) => {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      setBriefStageText("");
      setBriefLoading(false);
      setBriefError(briefText ? m.brief_update_failed_keep_previous() : m.brief_generate_failed_retry());
    });
  };

  const exportBriefMarkdown = () => {
    if (!briefText) return;
    const blob = new Blob([m.brief_md_heading({ query, text: briefText })], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(query || "research-brief").replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")}.md`; // i18n-legacy-cjk
    a.click();
    URL.revokeObjectURL(url);
  };

  if (!summary || papers.length === 0) return null;

  const anchorItems = summary.anchors ?? [];

  return (
    <section
      aria-label={m.brief_section_aria()}
      className="mt-2.5 rounded-xl border border-border-variant bg-background p-3 shadow-hairline"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-subtext">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-text">
            <Layers size={15} className="text-primary" />
            {m.brief_section_title()}
          </span>
          {summary.clusterMode === "llm" ? (
            <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
              {m.brief_ai_clustering()}
            </span>
          ) : clusteringLoading ? (
            <span className="inline-flex items-center gap-1 rounded bg-surface px-1.5 py-0.5 text-muted">
              <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-border border-t-primary" />
              {m.brief_clustering()}
            </span>
          ) : null}
          <span>{m.brief_oa_code_stats({ oa: summary.openAccessCount, code: summary.openSourceCount })}</span>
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
                    ? m.brief_cluster_active({ label: activeCluster.label, count: activeCluster.count })
                    : m.brief_cluster_all_count({ count: summary.clusters.length })}
                </span>
                <ChevronDown
                  size={12}
                  className={clusterPopover.open ? "rotate-180 transition-transform" : "transition-transform"}
                />
              </button>
              {clusterPopover.open && (
                <div
                  role="menu"
                  aria-label={m.brief_filter_aria()}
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
                    <span className="truncate font-medium">{m.brief_all_topics()}</span>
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
              {m.brief_reading_path({ count: anchorItems.length + starterReadings.length })}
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
                {m.brief_no_model()}
              </Link>
            ) : (
              <span className="rounded-full border border-border-variant bg-surface px-2.5 py-0.5 text-xs font-medium text-subtext">
                {m.brief_no_model()}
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
            disabled={!briefLoading && clusteringLoading}
            onClick={briefLoading ? () => {
              controllerRef.current?.abort();
              setBriefStageText("");
              setBriefLoading(false);
            } : generateBrief}
            title={
              briefLoading ? m.brief_stop_tooltip() : llmSettings?.effective.configured
                ? m.brief_model_prefix({
                    name:
                      (selectedModel
                        ? llmSettings.models.find((mItem) => mItem.id === selectedModel)?.label
                        : llmSettings.effective.label) ||
                      llmSettings.effective.model ||
                      llmSettings.effective.provider ||
                      "",
                  })
                : m.brief_generate()
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-background disabled:opacity-60"
          >
            {briefLoading ? <X size={13} /> : <Sparkles size={13} />}
            {briefLoading ? m.brief_stop() : clusteringLoading ? m.brief_clustering() : briefText ? m.brief_regenerate() : m.brief_generate()}
          </button>
        </div>
      </div>

      {briefError && (
        <p role="alert" className="mt-3 mb-0 rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
          {briefError}
        </p>
      )}

      {anchorsOpen && (anchorItems.length > 0 || starterReadings.length > 0) && (
        <div className="mt-2.5 rounded-lg border border-border-variant bg-surface p-3 text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-text">
              {m.brief_starter_heading()}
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
                {m.brief_create_project()}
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
                      {m.brief_anchor_cited_by({ count: anchor.citedByCount })}
                    </span>
                    {anchor.year && <span className="text-muted">{anchor.year}</span>}
                    {anchor.citations !== undefined && (
                      <span className="text-muted">{m.brief_total_citations({ count: anchor.citations })}</span>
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
                    {m.brief_openalex_details()} <ExternalLink size={11} />
                  </a>
                  {anchor.oaUrl && (
                    <a
                      href={anchor.oaUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                    >
                      <BookOpen size={11} /> {m.brief_open_access()}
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
                      {isSurvey ? m.brief_survey() : m.brief_top_cited()} · [{idx + 1}]
                    </span>
                    {paper.publicationDate && (
                      <span className="text-muted">{paper.publicationDate}</span>
                    )}
                    {paper.citations !== undefined && (
                      <span className="text-muted">{m.brief_citations_short({ count: paper.citations })}</span>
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
                    {m.brief_locate_card({ index: idx + 1 })}
                  </button>
                  {paper.oaUrl && (
                    <a
                      href={paper.oaUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                    >
                      <BookOpen size={11} /> {m.brief_open_access()}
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
          {briefLoading ? (
            <p role="status" className="mb-2 text-xs text-muted">{briefStageText || m.brief_generating()}{briefText && m.brief_still_showing_previous()}</p>
          ) : (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
              <span>
                {effectiveBrief.briefMeta?.configured && effectiveBrief.briefMode !== "deterministic"
                  ? m.brief_ai_caption({ model: effectiveBrief.briefMeta.label || effectiveBrief.briefMeta.model || "" })
                  : m.brief_det_caption()}
              </span>
            </div>
          )}
          {briefText ? (
            <>
              <BriefMarkdown content={briefParagraphs(effectiveBrief.briefText)} renderOpts={briefRenderOpts} />
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border-variant pt-2.5 text-xs">
                {onFollowUpBrief && (
                  <button
                    type="button"
                    onClick={() => onFollowUpBrief(query, briefText)}
                    className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 font-medium text-background"
                  >
                    <MessageSquarePlus size={12} />
                    {m.brief_follow_up()}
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
                    {savingBrief ? m.brief_saving() : m.brief_save_to_project()}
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
                    {m.brief_create_project()}
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportBriefMarkdown}
                  className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1 text-subtext hover:border-primary hover:text-primary"
                >
                  <Download size={12} />
                  {m.brief_export_md()}
                </button>
              </div>
            </>
          ) : (
            null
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
