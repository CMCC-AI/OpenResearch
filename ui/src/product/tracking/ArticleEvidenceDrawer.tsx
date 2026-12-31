import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Bookmark,
  BookOpen,
  ChevronDown,
  Code2,
  FileText,
  Filter,
  History,
  Library,
  MessageSquare,
  Pin,
  Send,
  ShieldAlert,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { buildDeepReadHookPrompt } from "./trackingApi";
import type {
  ArticleVersionSummary,
  DownvoteReason,
  TrackingDailyRun,
  TrackingDeliveryItem,
} from "./trackingTypes";

export type EvidenceDrawerTab = "paper" | "library" | "history" | "audit";

interface ArticleEvidenceDrawerProps {
  open: boolean;
  tab: EvidenceDrawerTab;
  selectedPaperId: string | null;
  citationIndex: Record<string, number>;
  citationsById: Record<string, TrackingDeliveryItem>;
  seedPaperIds: string[];
  historyVersions: ArticleVersionSummary[];
  viewingVersion: number | null;
  latestVersion: number | null;
  latestRun: TrackingDailyRun | null;
  deepLitWebUrl: string | null;
  deepLitSsoLogin: boolean;
  busy?: boolean;
  onTabChange: (tab: EvidenceDrawerTab) => void;
  onSelectPaper: (paperId: string) => void;
  onSelectVersion: (version: number | null) => void;
  onClose: () => void;
  onLaunchSession: (prompt: string) => void;
  onMarkDeepReading: (item: TrackingDeliveryItem) => void;
  onToggleBookmark: (item: TrackingDeliveryItem) => void;
  onAddSeed: (item: TrackingDeliveryItem) => void;
  onUpvote: (item: TrackingDeliveryItem) => void;
  onDownvote: (item: TrackingDeliveryItem, reason: DownvoteReason) => void;
  onRequestBlockTopic: (item: TrackingDeliveryItem) => void;
}

function getDownvoteReasons(): { value: DownvoteReason; label: string }[] {
  return [
    { value: "off_topic", label: m.tracking_reason_off_topic() },
    { value: "incremental", label: m.tracking_reason_incremental() },
    { value: "duplicate", label: m.tracking_reason_duplicate() },
    { value: "block_topic", label: m.tracking_reason_block_topic() },
  ];
}

export function ArticleEvidenceDrawer({
  open,
  tab,
  selectedPaperId,
  citationIndex,
  citationsById,
  seedPaperIds,
  historyVersions,
  viewingVersion,
  latestVersion,
  latestRun,
  deepLitWebUrl,
  deepLitSsoLogin: _deepLitSsoLogin,
  busy = false,
  onTabChange,
  onSelectPaper,
  onSelectVersion,
  onClose,
  onLaunchSession,
  onMarkDeepReading,
  onToggleBookmark,
  onAddSeed,
  onUpvote,
  onDownvote,
  onRequestBlockTopic,
}: ArticleEvidenceDrawerProps) {
  const locale = useLocale();
  const listSep = locale === "zh-CN" ? "\u3001" : ", ";
  const downvoteReasons = getDownvoteReasons();
  const [customQuestion, setCustomQuestion] = useState("");
  const [showAbstract, setShowAbstract] = useState(false);
  const [showReasons, setShowReasons] = useState(false);
  const [libraryFilter, setLibraryFilter] = useState<
    "all" | "bookmarked" | "deep_reading" | "seed"
  >("all");

  useEffect(() => {
    setShowAbstract(false);
    setShowReasons(false);
    setCustomQuestion("");
  }, [selectedPaperId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const selectedItem = selectedPaperId ? citationsById[selectedPaperId] : null;
  const allLibraryEntries = Object.entries(citationsById)
    .map(([id, item]) => ({
      id,
      num: citationIndex[id] ?? 0,
      item,
      isSeed: seedPaperIds.includes(id),
    }))
    .sort((a, b) => (a.num || 9999) - (b.num || 9999));

  const filteredLibrary = allLibraryEntries.filter(({ item, isSeed }) => {
    if (libraryFilter === "bookmarked") return item.status === "bookmarked";
    if (libraryFilter === "deep_reading") return item.status === "deep_reading";
    if (libraryFilter === "seed") return isSeed;
    return true;
  });

  const launchDeepRead = (item: TrackingDeliveryItem, question?: string) => {
    onMarkDeepReading(item);
    onLaunchSession(buildDeepReadHookPrompt(item, question));
    setCustomQuestion("");
    onClose();
  };

  const renderPaperDetail = (item: TrackingDeliveryItem) => {
    const num = citationIndex[item.arxivBaseId];
    const isSeed = seedPaperIds.includes(item.arxivBaseId);
    const isUpvoted = item.feedback?.eventType === "upvote";
    const isBookmarked = item.status === "bookmarked";
    const isOpenAlex = item.arxivBaseId.startsWith("oa:");
    const sourceLabel =
      item.paper.source === "arxiv+hf"
        ? "arXiv + HF"
        : item.paper.source === "huggingface"
          ? "HF Daily"
          : item.paper.source === "openalex"
            ? "OpenAlex"
            : "arXiv";
    const deepXivPaperId =
      deepLitWebUrl && !isOpenAlex
        ? item.arxivBaseId.replace(/v\d+$/i, "").trim()
        : null;
    const pdfHref = item.paper.pdfUrl || item.paper.externalUrl || "#";

    return (
      <div className="space-y-5">
        <div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {num && (
              <span className="rounded bg-primary px-1.5 py-0.5 font-mono font-semibold tabular-nums text-white">
                [{num}]
              </span>
            )}
            <span className="rounded-md bg-surface px-2 py-0.5 text-subtext">
              {sourceLabel}
            </span>
            {(item.paper.communityUpvotes ?? 0) > 0 && !isOpenAlex && (
              <span className="rounded-md bg-accent-amber-subtle px-2 py-0.5 font-medium tabular-nums text-accent-amber">
                HF ▲ {item.paper.communityUpvotes}
              </span>
            )}
            <span className="ms-auto font-mono tabular-nums text-muted">
              L3 {item.l3QualityScore.toFixed(1)}
            </span>
          </div>
          <h3 className="mt-2.5 mb-0 text-base font-semibold leading-snug text-pretty text-text">
            {item.paper.title}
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
          </p>
        </div>

        <section className="rounded-xl bg-highlight/60 p-4">
          <div className="text-xs font-medium text-primary">
            {m.tracking_drawer_included_reason()}
          </div>
          <p className="mt-1 mb-0 text-sm leading-relaxed text-pretty text-text">
            {item.personalizedRationale}
          </p>
          {item.tldr && (
            <>
              <div className="mt-3 text-xs font-medium text-subtext">
                {m.tracking_core_contribution()}
              </div>
              <p className="mt-1 mb-0 text-xs leading-relaxed text-subtext">
                {item.tldr}
              </p>
            </>
          )}
        </section>

        {item.paper.abstract && (
          <section>
            <button
              type="button"
              aria-expanded={showAbstract}
              onClick={() => setShowAbstract((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted hover:text-text"
            >
              <span>
                {showAbstract
                  ? m.tracking_collapse_abstract()
                  : m.tracking_expand_abstract()}
              </span>
              <ChevronDown
                size={12}
                className={`transition-transform ${showAbstract ? "rotate-180" : ""}`}
              />
            </button>
            {showAbstract && (
              <p className="mt-2 mb-0 rounded-xl border border-border-variant bg-surface/60 p-3.5 text-xs leading-relaxed text-subtext">
                {item.paper.abstract}
              </p>
            )}
          </section>
        )}

        <section>
          <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
            <Sparkles size={13} className="text-primary" aria-hidden="true" />
            <span>{m.tracking_drawer_hooks_heading()}</span>
          </div>
          <div className="mt-2.5 space-y-2">
            {(item.deepReadHooks.length > 0
              ? item.deepReadHooks
              : [
                  m.tracking_default_hook_1(),
                  m.tracking_default_hook_2(),
                ]
            ).map((hook, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => launchDeepRead(item, hook)}
                className="group flex w-full cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-background px-3.5 py-2.5 text-start transition-colors hover:border-primary hover:bg-primary-subtle/40"
              >
                <span className="mt-0.5 flex size-4.5 shrink-0 items-center justify-center rounded bg-surface text-xs font-medium tabular-nums text-subtext group-hover:bg-primary group-hover:text-white">
                  {idx + 1}
                </span>
                <span className="min-w-0 flex-1 text-xs leading-relaxed text-text">
                  {hook}
                </span>
                <MessageSquare
                  size={13}
                  className="mt-0.5 shrink-0 text-muted group-hover:text-primary"
                />
              </button>
            ))}
          </div>

          <div className="mt-3 flex gap-2">
            <input
              type="text"
              value={customQuestion}
              onChange={(e) => setCustomQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && customQuestion.trim()) {
                  e.preventDefault();
                  launchDeepRead(item, customQuestion);
                }
              }}
              placeholder={m.tracking_drawer_custom_q_placeholder()}
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
            />
            <button
              type="button"
              onClick={() => launchDeepRead(item, customQuestion)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-hover"
            >
              <Send size={12} />
              <span>{m.tracking_drawer_deep_read_btn()}</span>
            </button>
          </div>
        </section>

        <section className="flex flex-wrap items-center gap-1.5 border-t border-border-variant pt-4">
          <button
            type="button"
            disabled={busy}
            onClick={() => onUpvote(item)}
            className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs ${
              isUpvoted
                ? "border-accent-green bg-accent-green-subtle font-medium text-accent-green"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            }`}
          >
            <ThumbsUp size={12} />
            <span>{m.tracking_upvote_label()}</span>
          </button>
          <div className="relative">
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowReasons((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext hover:border-border hover:text-text"
            >
              <ThumbsDown size={12} />
              <span>{m.tracking_downvote_short()}</span>
            </button>
            {showReasons && (
              <div className="absolute bottom-full start-0 z-20 mb-1.5 w-40 rounded-xl border border-border bg-background p-1 shadow-popover">
                {downvoteReasons.map((r) => (
                  <button
                    key={r.value}
                    type="button"
                    onClick={() => {
                      setShowReasons(false);
                      if (r.value === "block_topic") {
                        onRequestBlockTopic(item);
                      } else {
                        onDownvote(item, r.value);
                      }
                    }}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-xs text-text hover:bg-surface"
                  >
                    {r.value === "block_topic" && (
                      <ShieldAlert size={11} className="text-accent-red" />
                    )}
                    <span>{r.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={busy || isSeed}
            onClick={() => onAddSeed(item)}
            className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs ${
              isSeed
                ? "border-primary/30 bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            }`}
          >
            <Pin size={12} />
            <span>
              {isSeed ? m.tracking_seed_already() : m.tracking_seed_set()}
            </span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onToggleBookmark(item)}
            aria-label={
              isBookmarked
                ? m.tracking_bookmark_remove()
                : m.tracking_bookmark_add()
            }
            className={`inline-flex cursor-pointer items-center justify-center rounded-lg border p-1.5 ${
              isBookmarked
                ? "border-accent-amber bg-accent-amber-subtle text-accent-amber"
                : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
            }`}
          >
            <Bookmark size={12} />
          </button>
          <a
            href={pdfHref}
            target="_blank"
            rel="noreferrer"
            className="ms-auto inline-flex items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext no-underline hover:text-text"
          >
            <FileText size={12} />
            <span>
              {isOpenAlex
                ? m.tracking_original_text()
                : m.tracking_pdf_label()}
            </span>
          </a>
          {item.paper.codeUrls[0] && (
            <a
              href={item.paper.codeUrls[0]}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext no-underline hover:text-text"
            >
              <Code2 size={12} />
              <span>Code</span>
            </a>
          )}
          {deepXivPaperId && (
            <Link
              to="/literature/$paperId"
              params={{ paperId: deepXivPaperId }}
              className="inline-flex items-center gap-1 rounded-lg border border-primary/30 bg-primary-subtle px-2.5 py-1.5 text-xs font-medium text-primary no-underline hover:bg-highlight"
            >
              <span>{m.tracking_paper_deep_read()}</span>
              <ArrowUpRight size={12} />
            </Link>
          )}
        </section>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={m.tracking_drawer_aria()}
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-lg flex-col border-s border-border bg-background shadow-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border-variant px-5 py-3">
          <div className="inline-flex rounded-lg bg-surface p-0.5 text-xs">
            <button
              type="button"
              onClick={() => onTabChange("paper")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 ${
                tab === "paper"
                  ? "bg-background font-medium text-text shadow-hairline"
                  : "text-subtext hover:text-text"
              }`}
            >
              <BookOpen size={12} />
              <span>{m.tracking_drawer_tab_paper()}</span>
            </button>
            <button
              type="button"
              onClick={() => onTabChange("library")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 ${
                tab === "library"
                  ? "bg-background font-medium text-text shadow-hairline"
                  : "text-subtext hover:text-text"
              }`}
            >
              <Library size={12} />
              <span>
                {m.tracking_drawer_tab_library({
                  count: allLibraryEntries.length,
                })}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onTabChange("history")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 ${
                tab === "history"
                  ? "bg-background font-medium text-text shadow-hairline"
                  : "text-subtext hover:text-text"
              }`}
            >
              <History size={12} />
              <span>
                {m.tracking_drawer_tab_history()}
                {historyVersions.length > 0
                  ? ` (${historyVersions.length})`
                  : ""}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onTabChange("audit")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 ${
                tab === "audit"
                  ? "bg-background font-medium text-text shadow-hairline"
                  : "text-subtext hover:text-text"
              }`}
            >
              <Filter size={12} />
              <span>{m.tracking_drawer_tab_audit()}</span>
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={m.tracking_drawer_close_aria()}
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-text"
          >
            <X size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          {tab === "paper" &&
            (selectedItem ? (
              renderPaperDetail(selectedItem)
            ) : (
              <div className="py-12 text-center text-xs text-muted">
                {m.tracking_drawer_paper_empty()}
              </div>
            ))}

          {tab === "library" && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-1.5 text-xs">
                {(
                  [
                    ["all", m.tracking_drawer_filter_all()],
                    ["bookmarked", m.tracking_drawer_filter_bookmarked()],
                    ["deep_reading", m.tracking_drawer_filter_deep_reading()],
                    ["seed", m.tracking_drawer_filter_seed()],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setLibraryFilter(val)}
                    className={`cursor-pointer rounded-lg border px-2.5 py-1 ${
                      libraryFilter === val
                        ? "border-primary bg-primary-subtle font-medium text-primary"
                        : "border-border-variant bg-background text-subtext hover:border-border"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="space-y-2">
                {filteredLibrary.map(({ id, num, item, isSeed }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      onSelectPaper(id);
                      onTabChange("paper");
                    }}
                    className="flex w-full cursor-pointer items-start gap-2.5 rounded-xl border border-border-variant bg-background px-3.5 py-3 text-start transition-colors hover:border-primary hover:bg-surface/60"
                  >
                    <span className="mt-0.5 shrink-0 rounded bg-primary-subtle px-1.5 py-0.5 font-mono text-xs font-medium tabular-nums text-primary">
                      {num || "-"}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium leading-snug text-text">
                        {item.paper.title}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                        <span>{item.batchDate}</span>
                        <span>L3 {item.l3QualityScore.toFixed(1)}</span>
                        {item.paper.hasCode && (
                          <span className="text-accent-green">Code</span>
                        )}
                        {isSeed && (
                          <span className="text-primary">
                            {m.tracking_seed_badge()}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                ))}
                {filteredLibrary.length === 0 && (
                  <div className="py-8 text-center text-xs text-muted">
                    {m.tracking_drawer_library_empty()}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "history" && (
            <div className="space-y-3">
              {historyVersions.length > 0 ? (
                historyVersions.map((ver) => {
                  const isCurrent = ver.version === viewingVersion;
                  const isLatest = ver.version === latestVersion;
                  const formattedTime = ver.createdAt
                    ? new Date(ver.createdAt).toLocaleString(locale, {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })
                    : "";
                  return (
                    <button
                      key={ver.version}
                      type="button"
                      onClick={() => {
                        onSelectVersion(isLatest ? null : ver.version);
                        onClose();
                      }}
                      className={`flex w-full cursor-pointer flex-col gap-1.5 rounded-xl border px-4 py-3 text-start transition-colors ${
                        isCurrent
                          ? "border-primary bg-primary-subtle/50"
                          : "border-border-variant bg-background hover:border-primary hover:bg-surface/60"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-mono font-semibold tabular-nums text-primary">
                          v{ver.version}
                        </span>
                        {isLatest && (
                          <span className="rounded bg-accent-green-subtle px-1.5 py-0.5 font-medium text-accent-green">
                            {m.tracking_drawer_version_latest()}
                          </span>
                        )}
                        {isCurrent && (
                          <span className="rounded bg-surface px-1.5 py-0.5 font-medium text-text">
                            {m.tracking_drawer_version_current()}
                          </span>
                        )}
                        {ver.batchDate && (
                          <span className="ms-auto tabular-nums text-muted">
                            {ver.batchDate}
                          </span>
                        )}
                      </div>
                      <div className="text-sm font-semibold leading-snug text-text">
                        {ver.title}
                      </div>
                      {ver.subtitle && (
                        <div className="text-xs leading-relaxed text-subtext">
                          {ver.subtitle}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-muted">
                        <span className="tabular-nums">
                          {m.tracking_drawer_version_papers({
                            count: ver.totalPapersIntegrated,
                          })}
                        </span>
                        {formattedTime && (
                          <>
                            <span className="text-border">·</span>
                            <span className="tabular-nums">{formattedTime}</span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })
              ) : (
                <div className="py-12 text-center text-xs text-muted">
                  {m.tracking_drawer_history_empty()}
                </div>
              )}
            </div>
          )}

          {tab === "audit" &&
            (latestRun ? (
              <div className="space-y-4 text-xs">
                <section className="rounded-xl border border-border-variant bg-surface/60 p-4 space-y-2">
                  <div className="font-semibold text-text">
                    {m.tracking_drawer_audit_title({
                      date: latestRun.batchDate,
                    })}
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-center tabular-nums">
                    <div className="rounded-lg bg-background p-2">
                      <div className="text-base font-semibold text-text">
                        {latestRun.scannedCount}
                      </div>
                      <div className="text-muted">
                        {m.tracking_drawer_audit_pool()}
                      </div>
                    </div>
                    <div className="rounded-lg bg-background p-2">
                      <div className="text-base font-semibold text-text">
                        {latestRun.l1CandidateCount}
                      </div>
                      <div className="text-muted">
                        {m.tracking_drawer_audit_l1()}
                      </div>
                    </div>
                    <div className="rounded-lg bg-background p-2">
                      <div className="text-base font-semibold text-text">
                        {latestRun.l2PassedCount}
                      </div>
                      <div className="text-muted">
                        {m.tracking_drawer_audit_l2()}
                      </div>
                    </div>
                    <div className="rounded-lg bg-background p-2">
                      <div className="text-base font-semibold text-primary">
                        {latestRun.selectedCount}
                      </div>
                      <div className="text-muted">
                        {m.tracking_drawer_audit_l3()}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-3 pt-1 text-muted">
                    <span>
                      {m.tracking_drawer_audit_duration({
                        sec: (latestRun.durationMs / 1000).toFixed(1),
                      })}
                    </span>
                  </div>
                  {(latestRun.funnelMeta.l2Stats ||
                    latestRun.funnelMeta.l2Mode ||
                    latestRun.funnelMeta.l3Mode) && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {latestRun.funnelMeta.l2Stats ? (
                        <span
                          className={`rounded-md border px-2 py-0.5 tabular-nums ${
                            latestRun.funnelMeta.l2Stats.fallbackBatches > 0
                              ? "border-accent-amber bg-accent-amber-subtle text-accent-amber"
                              : "border-border-variant bg-background text-subtext"
                          }`}
                        >
                          L2: LLM {latestRun.funnelMeta.l2Stats.llmBatches}/
                          {latestRun.funnelMeta.l2Stats.totalBatches}
                          {latestRun.funnelMeta.l2Stats.fallbackBatches > 0
                            ? m.tracking_drawer_audit_fallback_batches({
                                count:
                                  latestRun.funnelMeta.l2Stats.fallbackBatches,
                              })
                            : ""}
                        </span>
                      ) : latestRun.funnelMeta.l2Mode ? (
                        <span
                          className={`rounded-md border px-2 py-0.5 ${
                            latestRun.funnelMeta.l2Mode.includes("fallback")
                              ? "border-accent-amber bg-accent-amber-subtle text-accent-amber"
                              : "border-border-variant bg-background text-subtext"
                          }`}
                        >
                          L2: {latestRun.funnelMeta.l2Mode}
                        </span>
                      ) : null}
                      {latestRun.funnelMeta.l3Mode && (
                        <span
                          className={`rounded-md border px-2 py-0.5 ${
                            latestRun.funnelMeta.l3Mode.includes("fallback")
                              ? "border-accent-amber bg-accent-amber-subtle text-accent-amber"
                              : "border-border-variant bg-background text-subtext"
                          }`}
                        >
                          L3:{" "}
                          {latestRun.funnelMeta.l3Mode.includes("fallback")
                            ? m.tracking_drawer_audit_l3_fallback()
                            : latestRun.funnelMeta.l3Mode === "llm"
                              ? m.tracking_drawer_audit_l3_llm()
                              : latestRun.funnelMeta.l3Mode}
                        </span>
                      )}
                    </div>
                  )}
                  {latestRun.funnelMeta.sourceBreakdown && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {Object.entries(latestRun.funnelMeta.sourceBreakdown).map(
                        ([src, count]) => (
                          <span
                            key={src}
                            className="rounded-md border border-border-variant bg-background px-2 py-0.5 tabular-nums text-subtext"
                          >
                            {src}: {count}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </section>

                {latestRun.discardedNotes.length > 0 && (
                  <section className="space-y-1.5">
                    <div className="font-semibold text-text">
                      {m.tracking_drawer_audit_discarded({
                        count: latestRun.discardedNotes.length,
                      })}
                    </div>
                    {latestRun.discardedNotes.map((n, i) => (
                      <div
                        key={`${n.paper_id}-${i}`}
                        className="rounded-lg bg-surface/70 px-3 py-2 text-subtext"
                      >
                        <span className="me-2 font-mono text-muted">
                          {n.paper_id}
                        </span>
                        <span>{n.reason}</span>
                      </div>
                    ))}
                  </section>
                )}

                {latestRun.nearMissPapers.length > 0 && (
                  <section className="space-y-1.5">
                    <div className="font-semibold text-text">
                      {m.tracking_drawer_audit_nearmiss()}
                    </div>
                    {latestRun.nearMissPapers.map((nm) => (
                      <div
                        key={nm.arxivBaseId}
                        className="rounded-lg border border-border-variant px-3 py-2"
                      >
                        <div className="flex items-start justify-between gap-2 font-medium text-text">
                          <span>{nm.title}</span>
                          <span className="shrink-0 font-mono tabular-nums text-muted">
                            L2 {nm.l2FinalScore.toFixed(1)}
                          </span>
                        </div>
                        <div className="mt-1 text-subtext">{nm.briefReason}</div>
                      </div>
                    ))}
                  </section>
                )}
              </div>
            ) : (
              <div className="py-12 text-center text-xs text-muted">
                {m.tracking_drawer_audit_empty()}
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}
