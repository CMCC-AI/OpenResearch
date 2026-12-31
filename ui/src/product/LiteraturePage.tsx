import { m } from "../paraglide/messages.js";
import { Link } from "@tanstack/react-router";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bookmark,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  Filter,
  Heart,
  MessageCircle,
  Search,
  Sparkles,
  Tag,
  Users,
  X,
} from "lucide-react";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { useOptionalAuthSession } from "./AuthSession";
import { PlatformFrame } from "./ProductNav";
import { AddToTrackingSeedButton } from "./tracking/AddToTrackingSeedButton";
import {
  getLiteratureProfile,
  getLiteratureStatus,
  listLiteraturePapers,
  listResearchers,
  mutateUserLibrary,
  resolveLiteratureApiBase,
  updateLiteratureProfile,
} from "./literature/api";
import {
  FEED_DATE_RANGES,
  FEED_SORT_OPTIONS,
  FEED_SUBJECTS,
  type FeedDateRange,
  type FeedSort,
  type FeedSubject,
} from "./literature/feedFilters";
import type { LiteraturePaper, UserPaperState } from "./literature/types";

const PAGE_SIZE = 18;

function PaperSkeletonList() {
  return (
    <div
      aria-label={m.lit_loading_list()}
      className="mt-4 divide-y divide-border-variant overflow-hidden rounded-2xl border border-border-variant bg-background shadow-xs"
    >
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="flex flex-col gap-2.5 px-5 py-4 animate-pulse">
          <div className="flex items-center gap-2">
            <div className="h-5 w-16 rounded-md bg-surface" />
            <div className="h-5 w-12 rounded-md bg-surface" />
            <div className="ms-auto h-4 w-20 rounded bg-surface" />
          </div>
          <div className="h-5 w-4/5 rounded bg-surface" />
          <div className="h-3.5 w-1/2 rounded bg-surface" />
          <div className="h-4 w-full rounded bg-surface" />
          <div className="h-4 w-5/6 rounded bg-surface" />
        </div>
      ))}
    </div>
  );
}

function PaperRow({
  paper,
  viewerState,
  onToggleBookmark,
  onToggleLike,
  onDismiss,
}: {
  paper: LiteraturePaper;
  viewerState?: UserPaperState;
  onToggleBookmark: (paper: LiteraturePaper, current: boolean) => void;
  onToggleLike: (paper: LiteraturePaper, current: boolean) => void;
  onDismiss: (paper: LiteraturePaper) => void;
}) {
  const bookmarked = Boolean(viewerState?.bookmarked);
  const liked = Boolean(viewerState?.liked);
  return (
    <article className="group flex flex-col gap-2 px-5 py-4 transition-colors hover:bg-surface/50">
      <div className="flex flex-wrap items-center gap-1.5">
        {paper.blog && (
          <span className="rounded-md bg-primary-subtle px-2 py-0.5 text-xs font-medium text-primary">
            {m.lit_badge_deep_dive()}
          </span>
        )}
        {paper.pdfStoredLocally && (
          <span className="rounded-md bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
            {m.lit_badge_fast_pdf()}
          </span>
        )}
        {paper.categories.slice(0, 3).map((category) => (
          <span key={category} className="rounded-md bg-surface px-2 py-0.5 text-xs text-subtext">
            {category}
          </span>
        ))}
        <span className="ms-auto text-xs tabular-nums text-muted">{paper.date || paper.id}</span>
      </div>

      <h2 className="m-0 text-base font-semibold leading-snug text-text">
        <Link
          to="/literature/$paperId"
          params={{ paperId: paper.id }}
          className="text-inherit no-underline transition-colors group-hover:text-primary"
        >
          {paper.title}
        </Link>
      </h2>

      <p className="m-0 truncate text-xs text-subtext">
        {paper.authors.slice(0, 4).map((a) => a.name).join("、")}
        {paper.authors.length > 4 ? m.disc_wf_et_al() : ""}
        {paper.institution ? ` · ${paper.institution}` : ""}
      </p>

      {paper.abstract && (
        <p className="m-0 line-clamp-2 text-sm leading-relaxed text-subtext">{paper.abstract}</p>
      )}

      <div className="flex flex-wrap items-center gap-3 pt-1 text-xs tabular-nums text-muted">
        <span className="inline-flex items-center gap-1">
          <Eye size={13} aria-hidden="true" />
          {paper.views}
        </span>
        <span className="inline-flex items-center gap-1">
          <Heart size={13} aria-hidden="true" />
          {paper.likes}
        </span>
        <span className="inline-flex items-center gap-1">
          <MessageCircle size={13} aria-hidden="true" />
          {paper.commentCount}
        </span>
        {paper.githubStars != null && <span>GitHub ★ {paper.githubStars}</span>}

        <div className="ms-auto flex items-center gap-1.5">
          <AddToTrackingSeedButton arxivId={paper.id} compact />
          {paper.blog && (
            <Link
              to="/literature/$paperId"
              params={{ paperId: paper.id }}
              search={{ tab: "blog" }}
              className="rounded-md border border-border-variant px-2 py-0.5 text-xs text-primary no-underline hover:bg-primary-subtle"
            >
              {m.lit_read_guide()}
            </Link>
          )}
          <button
            type="button"
            onClick={() => onToggleBookmark(paper, bookmarked)}
            title={bookmarked ? m.lit_unbookmark() : m.lit_bookmark_to_lib()}
            className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors ${
              bookmarked
                ? "border-primary bg-primary-subtle text-primary"
                : "border-border-variant text-subtext hover:bg-surface hover:text-text"
            }`}
          >
            <Bookmark size={12} />
            {bookmarked ? m.lit_bookmarked() : m.lit_bookmark()}
          </button>
          <button
            type="button"
            onClick={() => onToggleLike(paper, liked)}
            title={liked ? m.lit_unlike() : m.lit_like()}
            className={`inline-flex cursor-pointer items-center rounded-md border p-1 transition-colors ${
              liked
                ? "border-accent-red bg-accent-red-subtle text-accent-red"
                : "border-border-variant text-subtext hover:bg-surface hover:text-text"
            }`}
          >
            <Heart size={12} />
          </button>
          <button
            type="button"
            onClick={() => onDismiss(paper)}
            title={m.lit_dismiss_tip()}
            aria-label={m.lit_dismiss_aria()}
            className="inline-flex cursor-pointer items-center rounded-md border border-border-variant p-1 text-muted hover:bg-surface hover:text-text"
          >
            <EyeOff size={12} />
          </button>
        </div>
      </div>
    </article>
  );
}

export function LiteraturePage() {
  const auth = useOptionalAuthSession();
  const apiBase = useMemo(
    () => resolveLiteratureApiBase(auth?.accountUrl || "", auth?.sessionSource),
    [auth?.accountUrl, auth?.sessionSource],
  );
  const queryClient = useQueryClient();

  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"hot" | "recommended" | "new" | "researchers">("hot");
  const [subject, setSubject] = useState<FeedSubject>("");
  const [days, setDays] = useState<FeedDateRange>(0);
  const [sort, setSort] = useState<FeedSort>("default");
  const [showFilters, setShowFilters] = useState(false);
  const [offset, setOffset] = useState(0);
  const [interestInput, setInterestInput] = useState("");
  const [savingInterests, setSavingInterests] = useState(false);

  const mainRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const status = useQuery({
    queryKey: ["literature-native", "status", apiBase],
    queryFn: ({ signal }) => getLiteratureStatus(apiBase, signal),
    retry: false,
    staleTime: 120_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const feed = useQuery({
    queryKey: ["literature-native", "papers", apiBase, query, tab, subject, days, sort, offset],
    queryFn: ({ signal }) =>
      listLiteraturePapers(
        apiBase,
        {
          q: query,
          tab: tab === "researchers" ? "hot" : tab,
          limit: PAGE_SIZE,
          offset,
          subject,
          days,
          sort,
        },
        signal,
      ),
    enabled: tab !== "researchers" && status.data?.connected !== false,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 120_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const researchersQuery = useQuery({
    queryKey: ["literature-native", "researchers", apiBase, query],
    queryFn: ({ signal }) => listResearchers(apiBase, { q: query, limit: 60 }, signal),
    enabled: tab === "researchers" && status.data?.connected !== false,
    retry: false,
    staleTime: 180_000,
    refetchOnWindowFocus: false,
  });

  const profileQuery = useQuery({
    queryKey: ["literature-native", "profile", apiBase],
    queryFn: ({ signal }) => getLiteratureProfile(apiBase, signal),
    enabled: tab === "recommended" && Boolean(auth?.user) && status.data?.connected === true,
    retry: false,
    staleTime: 180_000,
  });

  const unavailable = Boolean(status.error || (status.data && !status.data.connected));
  const connected = status.data?.connected === true || (!unavailable && feed.isSuccess);
  const totalPages = feed.data ? Math.max(1, Math.ceil(feed.data.total / PAGE_SIZE)) : 1;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const activeFilterCount = (subject ? 1 : 0) + (days > 0 ? 1 : 0) + (sort !== "default" ? 1 : 0);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setQuery(input.trim());
    setOffset(0);
  };

  const clearSearch = () => {
    setInput("");
    setQuery("");
    setOffset(0);
    inputRef.current?.focus();
  };

  const changePage = (nextOffset: number) => {
    setOffset(nextOffset);
    mainRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const retryConnection = () => {
    void status.refetch();
    void feed.refetch();
  };

  const mutateFeedPaper = async (
    paper: LiteraturePaper,
    action: "bookmarked" | "liked" | "dismissed",
    value: boolean,
  ) => {
    await mutateUserLibrary(apiBase, {
      paperId: paper.id,
      action,
      value,
      ...(action === "dismissed" ? { reason: "not_interested" as const } : {}),
    });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "papers", apiBase] });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "library"] });
  };

  const addInterest = async (e: FormEvent) => {
    e.preventDefault();
    const tag = interestInput.trim();
    if (!tag || savingInterests) return;
    setSavingInterests(true);
    try {
      const next = [...(profileQuery.data?.interests ?? []), tag];
      await updateLiteratureProfile(apiBase, next);
      setInterestInput("");
      void queryClient.invalidateQueries({ queryKey: ["literature-native", "profile", apiBase] });
      void queryClient.invalidateQueries({ queryKey: ["literature-native", "papers", apiBase] });
    } finally {
      setSavingInterests(false);
    }
  };

  const removeInterest = async (tag: string) => {
    const next = (profileQuery.data?.interests ?? []).filter((t) => t !== tag);
    await updateLiteratureProfile(apiBase, next);
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "profile", apiBase] });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "papers", apiBase] });
  };

  return (
    <PlatformFrame title={m.lit_page_title()}>
      <main
        ref={mainRef}
        className="min-h-0 flex-1 overflow-y-auto px-7 py-10 [@media((max-width:_960px))]:px-5 max-sm:px-4"
      >
        <div className="mx-auto max-w-240">
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <h1 className="product-page-title m-0">{m.lit_page_title()}</h1>
              <span
                title={
                  !connected && (status.isLoading || feed.isLoading)
                    ? m.lit_conn_checking()
                    : connected
                      ? m.lit_conn_ok()
                      : m.lit_conn_down()
                }
                aria-label={
                  !connected && (status.isLoading || feed.isLoading)
                    ? m.lit_conn_checking()
                    : connected
                      ? m.lit_conn_ok()
                      : m.lit_conn_down()
                }
                className={`size-2 rounded-full ${
                  connected
                    ? "bg-accent-green"
                    : status.isLoading || feed.isLoading
                      ? "bg-muted animate-pulse"
                      : "bg-accent-amber"
                }`}
              />
            </div>

            {connected && (
              <Link
                to="/literature/library"
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3.5 py-2 text-sm font-medium text-text no-underline shadow-xs transition-colors hover:bg-surface"
              >
                <BookOpen size={15} className="text-primary" aria-hidden="true" />
                <span>{m.lit_my_library()}</span>
              </Link>
            )}
          </header>

          {unavailable && (
            <section
              role="alert"
              className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-accent-amber bg-accent-amber-subtle px-5 py-4"
            >
              <div>
                <h2 className="m-0 text-sm font-semibold text-text">{m.lit_unavail_title()}</h2>
                <p className="mt-1 mb-0 text-xs text-subtext">
                  {m.lit_unavail_desc()}
                </p>
              </div>
              <button
                type="button"
                disabled={status.isFetching}
                onClick={retryConnection}
                className="cursor-pointer rounded-lg border border-border bg-background px-3.5 py-1.5 text-xs font-medium text-text transition-colors hover:bg-surface disabled:opacity-50"
              >
                {m.lit_reconnect()}
              </button>
            </section>
          )}

          {!unavailable && (
            <>
              <form
                onSubmit={submit}
                className="mt-6 flex items-center gap-2 rounded-xl border border-border bg-background p-1.5 ps-3.5 shadow-xs transition-shadow focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15"
              >
                <Search className="shrink-0 text-muted" size={18} aria-hidden="true" />
                <input
                  ref={inputRef}
                  aria-label={m.lit_search_aria()}
                  maxLength={500}
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  className="min-w-0 flex-1 border-0 bg-transparent py-1.5 text-sm text-text placeholder:text-muted focus:border-0 focus:outline-none"
                  placeholder={m.lit_search_ph()}
                />
                {(input || query) && (
                  <button
                    type="button"
                    onClick={clearSearch}
                    aria-label={m.lit_clear_search()}
                    title={m.lit_clear_search()}
                    className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-text"
                  >
                    <X size={15} />
                  </button>
                )}
                <button
                  type="submit"
                  className="shrink-0 cursor-pointer rounded-lg bg-primary px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
                >
                  {m.lit_search_btn()}
                </button>
              </form>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <div role="tablist" aria-label={m.lit_views_aria()} className="inline-flex flex-wrap rounded-lg bg-surface p-1">
                  {([
                    ["hot", m.lit_tab_hot()],
                    ["recommended", m.lit_tab_rec()],
                    ["new", m.lit_tab_new()],
                    ["researchers", m.lit_tab_researchers()],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={tab === value}
                      onClick={() => {
                        setTab(value);
                        setOffset(0);
                      }}
                      className={`cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-all ${
                        tab === value
                          ? "bg-background text-text shadow-xs"
                          : "text-subtext hover:text-text"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-3">
                  {tab !== "researchers" && (
                    <button
                      type="button"
                      onClick={() => setShowFilters((v) => !v)}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-medium transition-colors ${
                        showFilters || activeFilterCount > 0
                          ? "border-primary bg-primary-subtle text-primary"
                          : "border-border-variant bg-background text-subtext hover:bg-surface hover:text-text"
                      }`}
                    >
                      <Filter size={13} />
                      {m.lit_filter_btn()}
                      {activeFilterCount > 0 && <span>({activeFilterCount})</span>}
                    </button>
                  )}

                  {tab !== "researchers" && (
                    <span className="text-xs tabular-nums text-muted">
                      {feed.isPlaceholderData && feed.isFetching ? m.lit_loading_prefix() : ""}
                      {feed.data
                        ? m.lit_page_summary({ prefix: query ? `"${query}" · ` : "", total: feed.data.total, page: currentPage, pages: totalPages })
                        : ""}
                    </span>
                  )}
                </div>
              </div>

              {/* Filter bar */}
              {tab !== "researchers" && showFilters && (
                <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-border-variant bg-surface/60 px-4 py-3 text-xs">
                  <label className="flex items-center gap-1.5 text-subtext">
                    <span>{m.lit_filter_subject()}</span>
                    <select
                      value={subject}
                      onChange={(e) => {
                        setSubject(e.target.value as FeedSubject);
                        setOffset(0);
                      }}
                      className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-text"
                    >
                      {FEED_SUBJECTS.map((s) => (
                        <option key={s.value} value={s.value}>{s.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5 text-subtext">
                    <span>{m.lit_filter_time()}</span>
                    <select
                      value={days}
                      onChange={(e) => {
                        setDays(Number(e.target.value) as FeedDateRange);
                        setOffset(0);
                      }}
                      className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-text"
                    >
                      {FEED_DATE_RANGES.map((d) => (
                        <option key={d.value} value={d.value}>{d.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5 text-subtext">
                    <span>{m.lit_filter_sort()}</span>
                    <select
                      value={sort}
                      onChange={(e) => {
                        setSort(e.target.value as FeedSort);
                        setOffset(0);
                      }}
                      className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-text"
                    >
                      {FEED_SORT_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </label>
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSubject("");
                        setDays(0);
                        setSort("default");
                        setOffset(0);
                      }}
                      className="ms-auto cursor-pointer text-primary hover:underline"
                    >
                      {m.lit_reset_filters()}
                    </button>
                  )}
                </div>
              )}

              {/* Research interests bar for personalized recommendations */}
              {tab === "recommended" && (
                <div className="mt-3 rounded-xl border border-border-variant bg-surface/60 px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 font-medium text-text">
                      <Sparkles size={13} className="text-primary" />
                      {m.lit_interests_lbl()}
                    </span>
                    {(profileQuery.data?.interests ?? []).map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded-full bg-primary-subtle px-2.5 py-0.5 text-primary"
                      >
                        <Tag size={11} />
                        {tag}
                        <button
                          type="button"
                          onClick={() => void removeInterest(tag)}
                          aria-label={m.lit_remove_interest({ tag })}
                          className="cursor-pointer hover:text-text"
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                    <form onSubmit={addInterest} className="inline-flex items-center gap-1.5">
                      <input
                        value={interestInput}
                        onChange={(e) => setInterestInput(e.target.value)}
                        placeholder={m.lit_interest_ph()}
                        className="w-44 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-text focus:border-primary focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={!interestInput.trim() || savingInterests}
                        className="cursor-pointer rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-background disabled:opacity-40"
                      >
                        {m.lit_add_btn()}
                      </button>
                    </form>
                  </div>
                </div>
              )}

              {/* Researchers view */}
              {tab === "researchers" ? (
                <div className="mt-4">
                  {researchersQuery.isLoading ? (
                    <div className="py-12 text-center text-sm text-subtext">{m.lit_loading_researchers()}</div>
                  ) : !researchersQuery.data?.length ? (
                    <div className="rounded-2xl border border-border-variant bg-background py-14 text-center text-sm text-subtext">
                      <Users size={24} className="mx-auto mb-2 text-muted" />
                      {m.lit_no_researchers()}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {researchersQuery.data.map((r) => (
                        <div
                          key={r.id}
                          className="flex flex-col gap-2 rounded-2xl border border-border-variant bg-background p-4 shadow-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <strong className="truncate text-sm font-semibold text-text">{r.name}</strong>
                            <span className="shrink-0 rounded-md bg-surface px-2 py-0.5 text-xs tabular-nums text-subtext">
                              {m.lit_paper_count({ count: r.paperCount })}
                            </span>
                          </div>
                          {r.topics.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {r.topics.slice(0, 4).map((t) => (
                                <span key={t} className="rounded bg-surface px-1.5 py-0.5 text-xs text-muted">
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                          {r.latestPaperId && r.latestPaperTitle && (
                            <Link
                              to="/literature/$paperId"
                              params={{ paperId: r.latestPaperId }}
                              className="mt-auto line-clamp-2 text-xs text-primary no-underline hover:underline"
                            >
                              {m.lit_latest_paper({ title: r.latestPaperTitle })}
                            </Link>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {!feed.data && (feed.isFetching || status.isLoading) && <PaperSkeletonList />}

                  {feed.error && !feed.data && !status.isLoading && (
                    <div
                      role="alert"
                      className="mt-4 rounded-xl border border-accent-red bg-accent-red-subtle px-4 py-3 text-sm text-accent-red"
                    >
                      {m.lit_load_failed()}
                      <button
                        type="button"
                        disabled={feed.isFetching}
                        onClick={() => void feed.refetch()}
                        className="ms-3 cursor-pointer underline"
                      >
                        {m.lit_retry()}
                      </button>
                    </div>
                  )}

                  {feed.data && feed.data.papers.length > 0 && (
                    <div className="mt-4 divide-y divide-border-variant overflow-hidden rounded-2xl border border-border-variant bg-background shadow-xs">
                      {feed.data.papers.map((paper) => (
                        <PaperRow
                          key={paper.id}
                          paper={paper}
                          viewerState={feed.data.viewerStates[paper.id]}
                          onToggleBookmark={(p, current) => void mutateFeedPaper(p, "bookmarked", !current)}
                          onToggleLike={(p, current) => void mutateFeedPaper(p, "liked", !current)}
                          onDismiss={(p) => void mutateFeedPaper(p, "dismissed", true)}
                        />
                      ))}
                    </div>
                  )}

                  {feed.data?.papers.length === 0 && !feed.isFetching && (
                    <div className="mt-4 rounded-2xl border border-border-variant bg-background py-16 text-center text-sm text-subtext">
                      <FileText className="mx-auto mb-3 text-muted" size={24} />
                      {m.lit_empty_papers()}
                      {query && (
                        <button type="button" onClick={clearSearch} className="ms-2 cursor-pointer text-primary underline">
                          {m.lit_view_all()}
                        </button>
                      )}
                    </div>
                  )}

                  {feed.data && feed.data.papers.length > 0 && (
                    <nav aria-label={m.lit_pagination_aria()} className="mt-5 flex items-center justify-between gap-3">
                      <button
                        type="button"
                        disabled={offset === 0 || feed.isFetching}
                        onClick={() => changePage(Math.max(0, offset - PAGE_SIZE))}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-background px-3.5 py-2 text-xs font-medium text-text transition-colors hover:bg-surface disabled:opacity-40"
                      >
                        <ChevronLeft size={14} aria-hidden="true" />
                        {m.lit_prev_page()}
                      </button>
                      <span className="text-xs tabular-nums text-muted">
                        {m.lit_page_of({ page: currentPage, pages: totalPages })}
                      </span>
                      <button
                        type="button"
                        disabled={!feed.data.hasMore || feed.isFetching || feed.isError}
                        onClick={() => changePage(offset + PAGE_SIZE)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-background px-3.5 py-2 text-xs font-medium text-text transition-colors hover:bg-surface disabled:opacity-40"
                      >
                        {m.lit_next_page()}
                        <ChevronRight size={14} aria-hidden="true" />
                      </button>
                    </nav>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </main>
    </PlatformFrame>
  );
}
