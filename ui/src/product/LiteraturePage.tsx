import { useRef, useState, type FormEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, BookOpen, ChevronLeft, ChevronRight, Eye, FileText, Heart, MessageCircle, Search, X } from "lucide-react";
import { getDeepLiteraturePapers, getDeepLiteratureStatus, type DeepLiteraturePaper } from "../api";
import { useOptionalAuthSession } from "./AuthSession";
import { PlatformFrame } from "./ProductNav";

const PAGE_SIZE = 18;

/**
 * Build a DeepXiv destination URL. When unified SSO is active (`ssoLogin`),
 * route through DeepXiv's OpenResearch SSO start endpoint so signed-in users
 * land directly in their reading workspace without an extra login click.
 */
export function deepLiteratureUrl(webUrl: string, destination: string, ssoLogin = false) {
  const base = `${webUrl.replace(/\/$/, "")}/`;
  const target = destination.startsWith("/") ? destination : `/${destination}`;
  if (!ssoLogin) {
    return new URL(target.replace(/^\/+/, ""), base).href;
  }
  const start = new URL("api/auth/openresearch/start", base);
  start.searchParams.set("returnTo", target);
  return start.href;
}

function paperUrl(webUrl: string, id: string, ssoLogin = false) {
  return deepLiteratureUrl(webUrl, `/abs/${encodeURIComponent(id)}`, ssoLogin);
}

function PaperSkeletonList() {
  return (
    <div
      aria-label="正在加载论文列表"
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

function PaperRow({ paper, webUrl, ssoLogin }: { paper: DeepLiteraturePaper; webUrl: string; ssoLogin: boolean }) {
  const targetUrl = paperUrl(webUrl, paper.id, ssoLogin);
  return (
    <article className="group flex flex-col gap-2 px-5 py-4 transition-colors hover:bg-surface/50">
      <div className="flex flex-wrap items-center gap-1.5">
        {paper.hasBlog && (
          <span className="rounded-md bg-primary-subtle px-2 py-0.5 text-[11px] font-medium text-primary">
            深度解读
          </span>
        )}
        {paper.categories.slice(0, 3).map((category) => (
          <span key={category} className="rounded-md bg-surface px-2 py-0.5 text-[11px] text-subtext">
            {category}
          </span>
        ))}
        <span className="ms-auto text-xs tabular-nums text-muted">{paper.date || paper.id}</span>
      </div>

      <h2 className="m-0 text-base font-semibold leading-snug text-text">
        <a
          href={targetUrl}
          target="_blank"
          rel="noreferrer"
          className="flex items-start justify-between gap-4 text-inherit no-underline transition-colors group-hover:text-primary"
        >
          <span>{paper.title}</span>
          <ArrowUpRight
            size={16}
            className="mt-0.5 shrink-0 text-muted opacity-50 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary group-hover:opacity-100"
            aria-hidden="true"
          />
        </a>
      </h2>

      <p className="m-0 truncate text-xs text-subtext">
        {paper.authors.slice(0, 4).join("、")}
        {paper.authors.length > 4 ? " 等" : ""}
      </p>

      {paper.abstract && (
        <p className="m-0 line-clamp-2 text-sm leading-relaxed text-subtext">{paper.abstract}</p>
      )}

      <div className="flex flex-wrap items-center gap-4 pt-0.5 text-xs tabular-nums text-muted">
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
      </div>
    </article>
  );
}

export function LiteraturePage() {
  const auth = useOptionalAuthSession();
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"hot" | "new">("hot");
  const [offset, setOffset] = useState(0);
  const mainRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const status = useQuery({
    queryKey: ["deep-literature", "status"],
    queryFn: ({ signal }) => getDeepLiteratureStatus(signal),
    retry: false,
    staleTime: 120_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const feed = useQuery({
    queryKey: ["deep-literature", "papers", query, tab, offset],
    queryFn: ({ signal }) => getDeepLiteraturePapers(query, tab, signal, offset),
    enabled: status.data?.connected !== false,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 300_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const unavailable = Boolean(status.error || (status.data && !status.data.connected));
  const connected = status.data?.connected === true || (!unavailable && feed.isSuccess);
  const ssoLogin = Boolean(auth?.user && auth?.deepLiteratureUrl);
  const webUrl = auth?.deepLiteratureUrl || feed.data?.webUrl || status.data?.webUrl || "";
  const totalPages = feed.data ? Math.max(1, Math.ceil(feed.data.total / PAGE_SIZE)) : 1;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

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

  return (
    <PlatformFrame title="论文精读">
      <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto px-7 py-8 [@media((max-width:_960px))]:px-5 max-sm:px-4">
        <div className="mx-auto max-w-240">
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">论文精读</h1>
              <span
                title={!connected && (status.isLoading || feed.isLoading) ? "正在检测连接" : connected ? "服务已连接" : "服务未连接"}
                aria-label={!connected && (status.isLoading || feed.isLoading) ? "正在检测连接" : connected ? "服务已连接" : "服务未连接"}
                className={`size-2 rounded-full ${
                  connected
                    ? "bg-accent-green"
                    : status.isLoading || feed.isLoading
                      ? "bg-muted animate-pulse"
                      : "bg-accent-amber"
                }`}
              />
            </div>

            {connected && webUrl && (
              <a
                href={deepLiteratureUrl(webUrl, "/library", ssoLogin)}
                target="_blank"
                rel="noreferrer"
                title={ssoLogin ? "使用当前账户直接登录并打开文库" : undefined}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3.5 py-2 text-sm font-medium text-text no-underline shadow-xs transition-colors hover:bg-surface"
              >
                <BookOpen size={15} className="text-primary" aria-hidden="true" />
                <span>我的文库</span>
                <ArrowUpRight size={14} className="text-muted" aria-hidden="true" />
              </a>
            )}
          </header>

          {unavailable && (
            <section role="alert" className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-accent-amber bg-accent-amber-subtle px-5 py-4">
              <div>
                <h2 className="m-0 text-sm font-semibold text-text">文献服务暂不可用</h2>
                <p className="mt-1 mb-0 text-xs text-subtext">请稍后重新连接，或使用「论文发现」检索文献。</p>
              </div>
              <button
                type="button"
                disabled={status.isFetching}
                onClick={retryConnection}
                className="rounded-lg border border-border bg-background px-3.5 py-1.5 text-xs font-medium text-text transition-colors hover:bg-surface disabled:opacity-50"
              >
                重新连接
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
                  aria-label="搜索论文精读"
                  maxLength={500}
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  className="min-w-0 flex-1 border-0 bg-transparent py-1.5 text-sm text-text placeholder:text-muted focus:border-0 focus:outline-none"
                  placeholder="搜索标题、摘要、作者或研究主题…"
                />
                {(input || query) && (
                  <button
                    type="button"
                    onClick={clearSearch}
                    aria-label="清空搜索"
                    title="清空搜索"
                    className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-text"
                  >
                    <X size={15} />
                  </button>
                )}
                <button
                  type="submit"
                  className="shrink-0 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
                >
                  搜索
                </button>
              </form>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <div role="tablist" aria-label="论文排序" className="inline-flex rounded-lg bg-surface p-1">
                  {([
                    ["hot", "热门论文"],
                    ["new", "最新论文"],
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
                      className={`rounded-md px-3 py-1 text-xs font-medium transition-all ${
                        tab === value
                          ? "bg-background text-text shadow-xs"
                          : "text-subtext hover:text-text"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <span className="text-xs tabular-nums text-muted">
                  {feed.isPlaceholderData && feed.isFetching ? "正在加载… · " : ""}
                  {feed.data ? `${query ? `「${query}」· ` : ""}共 ${feed.data.total} 篇 · 第 ${currentPage} / ${totalPages} 页` : ""}
                </span>
              </div>

              {!feed.data && (feed.isFetching || status.isLoading) && <PaperSkeletonList />}

              {feed.error && !feed.data && !status.isLoading && (
                <div role="alert" className="mt-4 rounded-xl border border-accent-red bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
                  暂时无法读取论文。
                  <button disabled={feed.isFetching} onClick={() => void feed.refetch()} className="ms-3 underline">
                    重试
                  </button>
                </div>
              )}

              {feed.data && feed.data.papers.length > 0 && (
                <div className="mt-4 divide-y divide-border-variant overflow-hidden rounded-2xl border border-border-variant bg-background shadow-xs">
                  {feed.data.papers.map((paper) => (
                    <PaperRow key={paper.id} paper={paper} webUrl={webUrl || feed.data.webUrl} ssoLogin={ssoLogin} />
                  ))}
                </div>
              )}

              {feed.data?.papers.length === 0 && !feed.isFetching && (
                <div className="mt-4 rounded-2xl border border-border-variant bg-background py-16 text-center text-sm text-subtext">
                  <FileText className="mx-auto mb-3 text-muted" size={24} />
                  没有找到相关论文。
                  {query && (
                    <button type="button" onClick={clearSearch} className="ms-2 text-primary underline">
                      查看全部论文
                    </button>
                  )}
                </div>
              )}

              {feed.data && feed.data.papers.length > 0 && (
                <nav aria-label="文献分页" className="mt-5 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    disabled={offset === 0 || feed.isFetching}
                    onClick={() => changePage(Math.max(0, offset - PAGE_SIZE))}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-3.5 py-2 text-xs font-medium text-text transition-colors hover:bg-surface disabled:opacity-40"
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                    上一页
                  </button>
                  <span className="text-xs tabular-nums text-muted">
                    第 {currentPage} / {totalPages} 页
                  </span>
                  <button
                    type="button"
                    disabled={!feed.data.hasMore || feed.isFetching || feed.isError}
                    onClick={() => changePage(offset + PAGE_SIZE)}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-3.5 py-2 text-xs font-medium text-text transition-colors hover:bg-surface disabled:opacity-40"
                  >
                    下一页
                    <ChevronRight size={14} aria-hidden="true" />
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
