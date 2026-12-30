import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Bookmark,
  BookOpen,
  ChevronDown,
  Code2,
  FileText,
  Pin,
  ShieldAlert,
  ThumbsDown,
  ThumbsUp,
  Undo2,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import type { DownvoteReason, TrackingDeliveryItem } from "./trackingTypes";

interface TrackingPaperCardProps {
  item: TrackingDeliveryItem;
  isSeed: boolean;
  deepLitWebUrl: string | null;
  deepLitSsoLogin: boolean;
  busy?: boolean;
  onOpenDeepRead: (item: TrackingDeliveryItem) => void;
  onToggleBookmark: (item: TrackingDeliveryItem) => void;
  onAddSeed: (item: TrackingDeliveryItem) => void;
  onUpvote: (item: TrackingDeliveryItem) => void;
  onDownvote: (item: TrackingDeliveryItem, reason: DownvoteReason) => void;
  onRequestBlockTopic: (item: TrackingDeliveryItem) => void;
  onUndoDismiss: (item: TrackingDeliveryItem) => void;
  onMarkViewed?: (item: TrackingDeliveryItem) => void;
}

function getDownvoteReasons(): {
  value: DownvoteReason;
  label: string;
  hint: string;
}[] {
  return [
    {
      value: "off_topic",
      label: m.tracking_reason_off_topic(),
      hint: m.tracking_reason_off_topic_hint(),
    },
    {
      value: "incremental",
      label: m.tracking_reason_incremental(),
      hint: m.tracking_reason_incremental_hint(),
    },
    {
      value: "duplicate",
      label: m.tracking_reason_duplicate(),
      hint: m.tracking_reason_duplicate_hint(),
    },
    {
      value: "block_topic",
      label: m.tracking_reason_block_topic(),
      hint: m.tracking_reason_block_topic_hint(),
    },
  ];
}

function renderAnchoredRationale(text: string): ReactNode {
  const segments = text.split(/(\[[^\[\]]{2,80}\])/g);
  return segments.map((part, idx) => {
    if (part.startsWith("[") && part.endsWith("]")) {
      return (
        <span
          key={idx}
          className="mx-0.5 inline-flex items-center rounded-md border border-primary/25 bg-background px-1.5 py-0.5 text-xs font-medium text-primary"
        >
          {part.slice(1, -1)}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function TrackingPaperCard({
  item,
  isSeed,
  deepLitWebUrl,
  deepLitSsoLogin: _deepLitSsoLogin,
  busy = false,
  onOpenDeepRead,
  onToggleBookmark,
  onAddSeed,
  onUpvote,
  onDownvote,
  onRequestBlockTopic,
  onUndoDismiss,
  onMarkViewed,
}: TrackingPaperCardProps) {
  const locale = useLocale();
  const listSep = locale === "zh-CN" ? "\u3001" : ", ";
  const downvoteReasons = getDownvoteReasons();
  const [showReasonMenu, setShowReasonMenu] = useState(false);
  const [showAbstract, setShowAbstract] = useState(false);
  const reasonMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showReasonMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        reasonMenuRef.current &&
        !reasonMenuRef.current.contains(e.target as Node)
      ) {
        setShowReasonMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowReasonMenu(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [showReasonMenu]);

  if (item.status === "dismissed") {
    return (
      <article className="flex items-center justify-between gap-3 rounded-xl border border-border-variant bg-surface/60 px-4 py-2.5 text-xs text-muted">
        <div className="min-w-0 truncate">
          <span>{m.tracking_card_collapsed()}</span>
          <span className="text-subtext">{item.paper.title}</span>
          {item.feedback?.reasonTag && (
            <span className="ms-2 rounded bg-panel px-1.5 py-0.5 text-muted">
              {downvoteReasons.find((r) => r.value === item.feedback?.reasonTag)
                ?.label || m.tracking_downvote_label()}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => onUndoDismiss(item)}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-subtext transition-colors hover:bg-background hover:text-text"
        >
          <Undo2 size={12} aria-hidden="true" />
          <span>{m.tracking_card_restore()}</span>
        </button>
      </article>
    );
  }

  const deepXivPaperId =
    deepLitWebUrl && item.arxivBaseId && !item.arxivBaseId.startsWith("oa:")
      ? item.arxivBaseId.replace(/v\d+$/i, "").trim()
      : null;

  const isUpvoted = item.feedback?.eventType === "upvote";
  const isBookmarked = item.status === "bookmarked";
  const rankLabel = String(item.rankPosition).padStart(2, "0");
  const isOpenAlex = item.arxivBaseId.startsWith("oa:");
  const sourceLabel =
    item.paper.source === "arxiv+hf"
      ? "arXiv + HF"
      : item.paper.source === "huggingface"
        ? "HF Daily"
        : item.paper.source === "openalex"
          ? "OpenAlex"
          : "arXiv";
  const pdfHref = item.paper.pdfUrl || item.paper.externalUrl || "#";

  return (
    <article className="relative flex flex-col gap-3.5 rounded-2xl border border-border-variant bg-background px-6 py-5 shadow-hairline transition-colors hover:border-border">
      {/* Meta header */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-semibold tabular-nums text-muted">
          {rankLabel}
        </span>
        {item.status === "unread" && (
          <span
            className="size-1.5 rounded-full bg-primary"
            title={m.tracking_card_unread()}
            aria-label={m.tracking_card_unread()}
          />
        )}
        <span
          className={`rounded-md px-2 py-0.5 text-xs font-medium ${
            item.matchType === "entity_hit"
              ? "bg-accent-amber-subtle text-accent-amber"
              : "bg-primary-subtle text-primary"
          }`}
        >
          {item.matchType === "entity_hit"
            ? m.tracking_card_entity_hit()
            : m.tracking_card_exact_match()}
        </span>
        {item.paper.categories.slice(0, 2).map((cat) => (
          <span
            key={cat}
            className="rounded-md bg-surface px-2 py-0.5 text-xs text-subtext"
          >
            {cat}
          </span>
        ))}
        <span className="rounded-md border border-border-variant bg-surface px-2 py-0.5 text-xs text-subtext">
          {sourceLabel}
        </span>
        {(item.paper.communityUpvotes ?? 0) > 0 && !isOpenAlex && (
          <span className="rounded-md bg-accent-amber-subtle px-2 py-0.5 text-xs font-medium tabular-nums text-accent-amber">
            HF ▲ {item.paper.communityUpvotes}
          </span>
        )}
        {item.paper.hasCode && (
          <a
            href={item.paper.codeUrls[0]}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-md bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green no-underline hover:opacity-85"
          >
            <Code2 size={12} aria-hidden="true" />
            <span>Code</span>
          </a>
        )}
        <div className="ms-auto flex items-center gap-2 text-xs tabular-nums">
          <span className="text-muted">
            Rel {item.l2Scores.relevance ?? "-"} / Nov {item.l2Scores.novelty ?? "-"}
          </span>
          <span className="rounded-md border border-border-variant bg-surface px-2 py-0.5 font-semibold text-text">
            {item.l3QualityScore.toFixed(1)}
          </span>
        </div>
      </div>

      {/* Title & Authors */}
      <div>
        <h3 className="m-0 text-lg font-semibold leading-snug text-pretty text-text">
          <button
            type="button"
            onClick={() => onOpenDeepRead(item)}
            className="cursor-pointer bg-transparent p-0 text-start text-pretty text-inherit transition-colors hover:text-primary"
          >
            {item.paper.title}
          </button>
        </h3>
        <p className="mt-1.5 mb-0 text-xs text-subtext">
          {item.paper.authors.slice(0, 4).join(listSep)}
          {item.paper.authors.length > 4 ? m.tracking_et_al() : ""}
          {item.paper.affiliations.length > 0 && (
            <span className="text-muted">
              {" "}
              / {item.paper.affiliations.slice(0, 2).join(listSep)}
            </span>
          )}
          <span className="ms-2 font-mono text-muted">
            {isOpenAlex ? item.arxivBaseId : `arXiv:${item.arxivBaseId}`}
          </span>
        </p>
      </div>

      {/* Anchored rationale */}
      <div className="rounded-xl bg-highlight/60 px-4 py-3">
        <div className="text-xs font-medium text-primary">
          {m.tracking_card_why_recommended()}
        </div>
        <p className="mt-1 mb-0 text-sm leading-relaxed text-pretty text-text">
          {renderAnchoredRationale(item.personalizedRationale)}
        </p>
      </div>

      {/* TL;DR and tags */}
      {item.tldr && (
        <p className="m-0 text-sm leading-relaxed text-pretty text-subtext">
          <span className="font-medium text-text">
            {m.tracking_core_contribution_label()}
          </span>
          {item.tldr}
        </p>
      )}

      {item.paper.abstract && (
        <div>
          <button
            type="button"
            aria-expanded={showAbstract}
            onClick={() => {
              const next = !showAbstract;
              setShowAbstract(next);
              if (next && item.status === "unread") {
                onMarkViewed?.(item);
              }
            }}
            className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-text"
          >
            <span>
              {showAbstract
                ? m.tracking_collapse_abstract()
                : m.tracking_expand_abstract()}
            </span>
            <ChevronDown
              size={12}
              className={`transition-transform ${showAbstract ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </button>
          {showAbstract && (
            <p className="mt-2 mb-0 rounded-xl border border-border-variant bg-surface/60 px-4 py-3 text-xs leading-relaxed text-pretty text-subtext">
              {item.paper.abstract}
            </p>
          )}
        </div>
      )}

      {item.tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {item.tags.slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="rounded-md border border-border-variant bg-surface px-2 py-0.5 text-xs text-subtext"
            >
              {tag}
            </span>
          ))}
        </div>
      )}

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2 border-t border-border-variant pt-3.5">
        <button
          type="button"
          onClick={() => onOpenDeepRead(item)}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-primary-hover"
        >
          <BookOpen size={13} aria-hidden="true" />
          <span>
            {m.tracking_card_one_click_read()}
            {item.deepReadHooks.length > 0
              ? m.tracking_card_one_click_hooks({
                  count: item.deepReadHooks.length,
                })
              : ""}
          </span>
        </button>

        {deepXivPaperId && (
          <Link
            to="/literature/$paperId"
            params={{ paperId: deepXivPaperId }}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-text no-underline transition-colors hover:bg-surface"
          >
            <span>{m.tracking_paper_deep_read()}</span>
            <ArrowUpRight size={12} className="text-muted" aria-hidden="true" />
          </Link>
        )}

        <div className="ms-auto flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => onUpvote(item)}
            title={m.tracking_upvote_title()}
            className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
              isUpvoted
                ? "border-accent-green bg-accent-green-subtle font-medium text-accent-green"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            }`}
          >
            <ThumbsUp size={13} aria-hidden="true" />
            <span>{m.tracking_upvote_label()}</span>
          </button>

          <div className="relative" ref={reasonMenuRef}>
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowReasonMenu((v) => !v)}
              title={m.tracking_downvote_title()}
              aria-expanded={showReasonMenu}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext transition-colors hover:border-border hover:text-text"
            >
              <ThumbsDown size={13} aria-hidden="true" />
              <span>{m.tracking_downvote_label()}</span>
            </button>

            {showReasonMenu && (
              <div
                role="menu"
                className="absolute end-0 bottom-full z-20 mb-2 w-56 rounded-xl border border-border bg-background p-1.5 shadow-popover"
              >
                {downvoteReasons.map((r) => (
                  <button
                    key={r.value}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowReasonMenu(false);
                      if (r.value === "block_topic") {
                        onRequestBlockTopic(item);
                      } else {
                        onDownvote(item, r.value);
                      }
                    }}
                    className="flex w-full cursor-pointer items-start gap-2 rounded-lg px-2.5 py-2 text-start transition-colors hover:bg-surface"
                  >
                    {r.value === "block_topic" ? (
                      <ShieldAlert
                        size={13}
                        className="mt-0.5 shrink-0 text-accent-red"
                        aria-hidden="true"
                      />
                    ) : (
                      <ThumbsDown
                        size={13}
                        className="mt-0.5 shrink-0 text-muted"
                        aria-hidden="true"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-text">
                        {r.label}
                      </div>
                      <div className="text-xs text-muted">{r.hint}</div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={busy || isSeed}
            onClick={() => onAddSeed(item)}
            title={
              isSeed
                ? m.tracking_card_seed_active_title()
                : m.tracking_card_seed_add_title()
            }
            className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
              isSeed
                ? "border-primary/30 bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            }`}
          >
            <Pin size={13} aria-hidden="true" />
            <span>
              {isSeed ? m.tracking_seed_already() : m.tracking_seed_set()}
            </span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => onToggleBookmark(item)}
            title={
              isBookmarked
                ? m.tracking_bookmark_remove()
                : m.tracking_bookmark_add()
            }
            aria-label={
              isBookmarked
                ? m.tracking_bookmark_remove()
                : m.tracking_bookmark_add()
            }
            className={`inline-flex cursor-pointer items-center justify-center rounded-lg border p-1.5 transition-colors ${
              isBookmarked
                ? "border-accent-amber bg-accent-amber-subtle text-accent-amber"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            }`}
          >
            <Bookmark size={13} aria-hidden="true" />
          </button>

          <a
            href={pdfHref}
            target="_blank"
            rel="noreferrer"
            title={
              isOpenAlex
                ? m.tracking_open_paper_page()
                : m.tracking_open_pdf()
            }
            aria-label={
              isOpenAlex
                ? m.tracking_open_paper_page()
                : m.tracking_open_pdf()
            }
            className="inline-flex items-center justify-center rounded-lg border border-border-variant bg-background p-1.5 text-subtext no-underline transition-colors hover:border-border hover:text-text"
          >
            <FileText size={13} aria-hidden="true" />
          </a>
        </div>
      </div>
    </article>
  );
}
