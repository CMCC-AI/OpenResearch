import { m } from "../../paraglide/messages.js";
import { Link } from "@tanstack/react-router";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Bookmark,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  RotateCcw,
  StickyNote,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useAuthSession } from "../AuthSession";
import { PlatformFrame } from "../ProductNav";
import {
  listUserLibrary,
  mutateUserLibrary,
  resolveLiteratureApiBase,
  restoreDismissedPapers,
  type LibraryFilter,
} from "./api";

const PAGE_SIZE = 24;

const FOLDER_TABS: Array<{ id: LibraryFilter; label: string }> = [
  { id: "all", get label() { return m.lib_f_all(); } },
  { id: "bookmarked", get label() { return m.lib_f_bookmarked(); } },
  { id: "notes", get label() { return m.lib_f_notes(); } },
  { id: "wantToRead", get label() { return m.lib_f_want(); } },
  { id: "reading", get label() { return m.lib_f_reading(); } },
  { id: "completed", get label() { return m.lib_f_done(); } },
];

export default function LibraryPage() {
  const { accountUrl, sessionSource } = useAuthSession();
  const apiBase = useMemo(
    () => resolveLiteratureApiBase(accountUrl, sessionSource),
    [accountUrl, sessionSource],
  );
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [offset, setOffset] = useState(0);
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);

  const libraryQuery = useQuery({
    queryKey: ["literature-native", "library", apiBase, filter, offset],
    queryFn: ({ signal }) => listUserLibrary(apiBase, { filter, limit: PAGE_SIZE, offset }, signal),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const toggleStatus = async (
    paperId: string,
    status: "wantToRead" | "reading" | "completed",
    current: boolean,
  ) => {
    await mutateUserLibrary(apiBase, { paperId, action: "readingStatus", status, value: !current });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "library"] });
  };

  const handleRestoreDismissed = async () => {
    const res = await restoreDismissedPapers(apiBase);
    setRestoreMsg(res.restored > 0 ? m.lib_restored_msg({ count: res.restored }) : m.lib_restored_none());
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "papers"] });
  };

  const totalPages = libraryQuery.data ? Math.max(1, Math.ceil(libraryQuery.data.total / PAGE_SIZE)) : 1;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <PlatformFrame title={m.lib_page_title()}>
      <main className="min-h-0 flex-1 overflow-y-auto px-7 py-8 max-sm:px-4">
        <div className="mx-auto max-w-240">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Link
                to="/literature"
                className="inline-flex items-center gap-1 rounded-lg border border-border-variant px-2.5 py-1.5 text-xs font-medium text-subtext no-underline hover:bg-surface hover:text-text"
              >
                <ArrowLeft size={14} />
                {m.lib_back_to_lit()}
              </Link>
              <h1 className="product-page-title m-0">{m.lib_page_title()}</h1>
            </div>
            <button
              type="button"
              onClick={() => void handleRestoreDismissed()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-subtext hover:bg-surface hover:text-text"
            >
              <RotateCcw size={13} />
              {m.lib_restore_hidden()}
            </button>
          </header>

          {restoreMsg && (
            <div className="mt-4 rounded-xl border border-accent-blue-border bg-accent-blue-subtle px-4 py-2.5 text-xs text-text">
              {restoreMsg}
            </div>
          )}

          {/* Folder tabs */}
          <div role="tablist" className="mt-5 flex flex-wrap gap-1.5 rounded-xl bg-surface p-1">
            {FOLDER_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                onClick={() => {
                  setFilter(tab.id);
                  setOffset(0);
                }}
                className={`cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-medium transition-all ${
                  filter === tab.id
                    ? "bg-background text-primary shadow-xs"
                    : "text-subtext hover:text-text"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {libraryQuery.isLoading && !libraryQuery.data ? (
            <div className="mt-6 py-12 text-center text-sm text-subtext">{m.lib_loading()}</div>
          ) : libraryQuery.error ? (
            <div role="alert" className="mt-6 rounded-xl border border-accent-red bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
              {libraryQuery.error instanceof Error ? libraryQuery.error.message : m.lib_load_failed()}
            </div>
          ) : libraryQuery.data && libraryQuery.data.papers.length === 0 ? (
            <div className="mt-6 rounded-2xl border border-border-variant bg-background py-16 text-center text-sm text-subtext">
              <BookOpen size={26} className="mx-auto mb-3 text-muted" />
              {m.lib_empty()}
              <Link to="/literature" className="ms-2 text-primary underline">
                {m.lib_explore()}
              </Link>
            </div>
          ) : (
            <>
              <div className="mt-5 divide-y divide-border-variant overflow-hidden rounded-2xl border border-border-variant bg-background shadow-xs">
                {libraryQuery.data?.papers.map((paper) => (
                  <article key={paper.id} className="flex flex-col gap-2 px-5 py-4 hover:bg-surface/40">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {paper.blog && (
                        <span className="rounded-md bg-primary-subtle px-2 py-0.5 font-medium text-primary">
                          {m.lit_badge_deep_dive()}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1 text-muted">
                        <Clock size={12} />
                        {m.lib_last_page({ page: paper.lastPage })}
                      </span>
                      {paper.noteCount > 0 && (
                        <span className="inline-flex items-center gap-1 text-primary">
                          <StickyNote size={12} />
                          {m.lib_note_count({ count: paper.noteCount })}
                        </span>
                      )}
                      <span className="ms-auto tabular-nums text-muted">
                        {new Date(paper.lastReadAt).toLocaleDateString("zh-CN")}
                      </span>
                    </div>

                    <h2 className="m-0 text-base font-semibold leading-snug">
                      <Link
                        to="/literature/$paperId"
                        params={{ paperId: paper.id }}
                        search={{ page: paper.lastPage > 1 ? paper.lastPage : undefined }}
                        className="text-text no-underline hover:text-primary"
                      >
                        {paper.title}
                      </Link>
                    </h2>

                    <p className="m-0 truncate text-xs text-subtext">
                      {paper.authors.slice(0, 4).map((a) => a.name).join("、")}
                    </p>

                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => void toggleStatus(paper.id, "wantToRead", paper.wantToRead)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 ${
                          paper.wantToRead
                            ? "border-primary bg-primary-subtle text-primary"
                            : "border-border-variant text-subtext hover:bg-surface"
                        }`}
                      >
                        <Bookmark size={11} />
                        {m.lib_f_want()}
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleStatus(paper.id, "reading", paper.reading)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 ${
                          paper.reading
                            ? "border-accent-amber bg-accent-amber-subtle text-text"
                            : "border-border-variant text-subtext hover:bg-surface"
                        }`}
                      >
                        <BookOpen size={11} />
                        {m.lib_f_reading()}
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleStatus(paper.id, "completed", paper.completed)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 ${
                          paper.completed
                            ? "border-accent-green bg-accent-green-subtle text-text"
                            : "border-border-variant text-subtext hover:bg-surface"
                        }`}
                      >
                        <CheckCircle2 size={11} />
                        {m.lib_f_done()}
                      </button>
                      <Link
                        to="/literature/$paperId"
                        params={{ paperId: paper.id }}
                        search={{ page: paper.lastPage > 1 ? paper.lastPage : undefined }}
                        className="ms-auto text-xs font-medium text-primary no-underline hover:underline"
                      >
                        {m.lib_continue()}
                      </Link>
                    </div>
                  </article>
                ))}
              </div>

              {libraryQuery.data && libraryQuery.data.total > PAGE_SIZE && (
                <nav aria-label={m.lib_pagination_aria()} className="mt-5 flex items-center justify-between text-xs">
                  <button
                    type="button"
                    disabled={offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-text hover:bg-surface disabled:opacity-40"
                  >
                    <ChevronLeft size={14} />
                    {m.lit_prev_page()}
                  </button>
                  <span className="tabular-nums text-muted">
                    {m.lib_page_total({ page: currentPage, pages: totalPages, total: libraryQuery.data.total })}
                  </span>
                  <button
                    type="button"
                    disabled={!libraryQuery.data.hasMore}
                    onClick={() => setOffset(offset + PAGE_SIZE)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-text hover:bg-surface disabled:opacity-40"
                  >
                    {m.lit_next_page()}
                    <ChevronRight size={14} />
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      </main>
    </PlatformFrame>
  );
}
