import { m } from "../../paraglide/messages.js";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Bookmark,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  FolderPlus,
  Heart,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Share2,
  Sparkles,
  StickyNote,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuthSession } from "../AuthSession";
import { PlatformFrame } from "../ProductNav";
import {
  getLiteraturePaper,
  getLiteratureStatus,
  getPaperDanmaku,
  ingestLiteraturePaper,
  listPaperNotes,
  literaturePdfUrl,
  mutateUserLibrary,
  resolveLiteratureApiBase,
  savePaperNote,
  triggerPaperDanmaku,
} from "./api";
import DanmakuControlPopover from "./DanmakuControlPopover";
import {
  DANMAKU_CONTENT_VERSION,
  DEFAULT_DANMAKU_PREFERENCES,
  normalizeDanmakuPreferences,
  selectDanmakuForAnchor,
} from "./danmakuSchema";
import LiteraturePdfReader, { type AddHighlightPayload, type PdfSelectionData } from "./LiteraturePdfReader";
import PaperBlogView from "./PaperBlogView";
import PaperDanmakuOverlay from "./PaperDanmakuOverlay";
import {
  PaperAiChatPanel,
  PaperDiscussionPanel,
  PaperNotesPanel,
  SimilarPapersPanel,
  type QuotedContext,
} from "./PaperSidePanels";
import SendToProjectModal from "./SendToProjectModal";
import {
  HIGHLIGHT_SWATCHES,
  type DanmakuPreferences,
  type LiteratureNote,
  type PaperDanmakuItem,
  type PaperHintPayload,
} from "./types";

const DANMAKU_PREFS_STORAGE_KEY = "mobilesci_lit_danmaku_prefs";

function loadDanmakuPrefs(): DanmakuPreferences {
  try {
    const raw = localStorage.getItem(DANMAKU_PREFS_STORAGE_KEY);
    return raw ? normalizeDanmakuPreferences(JSON.parse(raw)) : { ...DEFAULT_DANMAKU_PREFERENCES, hiddenCategories: [] };
  } catch {
    return { ...DEFAULT_DANMAKU_PREFERENCES, hiddenCategories: [] };
  }
}

export default function PaperDetailWorkspace({
  paperId,
  initialTab = "paper",
  initialPage = 1,
  titleHint,
  abstractHint,
}: {
  paperId: string;
  initialTab?: "paper" | "blog";
  initialPage?: number;
  titleHint?: string;
  abstractHint?: string;
}) {
  const { accountUrl, sessionSource } = useAuthSession();
  const apiBase = useMemo(
    () => resolveLiteratureApiBase(accountUrl, sessionSource),
    [accountUrl, sessionSource],
  );
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<"paper" | "blog">(initialTab);
  const [panelTab, setPanelTab] = useState<"ai" | "notes" | "discussion" | "similar">("ai");
  const [panelOpen, setPanelOpen] = useState(true);
  const [pageNumber, setPageNumber] = useState(Math.max(1, initialPage));
  const [scrollSignal, setScrollSignal] = useState(0);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.0);
  const [activeBlogSectionId, setActiveBlogSectionId] = useState<string | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [quoted, setQuoted] = useState<QuotedContext | null>(null);
  const [sendModalOpen, setSendModalOpen] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [ingesting, setIngesting] = useState(false);
  const [ingestNotice, setIngestNotice] = useState<string | null>(null);
  const [isSelectingText, setIsSelectingText] = useState(false);
  const [danmakuPrefs, setDanmakuPrefs] = useState<DanmakuPreferences>(loadDanmakuPrefs);
  const [danmakuPaused, setDanmakuPaused] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);
  const [generatingDanmaku, setGeneratingDanmaku] = useState(false);
  const readSyncTimerRef = useRef<number | undefined>(undefined);

  const statusQuery = useQuery({
    queryKey: ["literature-native", "status", apiBase],
    queryFn: ({ signal }) => getLiteratureStatus(apiBase, signal),
    staleTime: 120_000,
    retry: false,
  });

  const detailQuery = useQuery({
    queryKey: ["literature-native", "paper", apiBase, paperId],
    queryFn: ({ signal }) => getLiteraturePaper(apiBase, paperId, { resolve: true }, signal),
    staleTime: 60_000,
    retry: false,
  });

  const notesQuery = useQuery({
    queryKey: ["literature-native", "notes", apiBase, paperId],
    queryFn: ({ signal }) => listPaperNotes(apiBase, paperId, signal),
    enabled: Boolean(detailQuery.data?.inCorpus),
    staleTime: 30_000,
    retry: false,
  });

  const danmakuQuery = useQuery({
    queryKey: ["literature-native", "danmaku", apiBase, paperId],
    queryFn: ({ signal }) => getPaperDanmaku(apiBase, paperId, signal),
    enabled: Boolean(detailQuery.data?.inCorpus),
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 5000 : false),
    retry: false,
  });

  const paper = detailQuery.data?.paper;
  const viewerState = detailQuery.data?.viewerState;
  const inCorpus = detailQuery.data?.inCorpus ?? false;
  const notes = notesQuery.data?.notes ?? [];
  const danmakuContent = danmakuQuery.data?.danmaku ?? paper?.danmaku;

  const paperHint = useMemo<PaperHintPayload>(
    () => ({
      title: paper?.title || titleHint,
      abstract: paper?.abstract || abstractHint,
      authors: paper?.authors.map((a) => a.name),
      publishedAt: paper?.date,
      categories: paper?.categories,
      githubUrl: paper?.githubUrl,
      projectUrl: paper?.projectUrl,
    }),
    [paper, titleHint, abstractHint],
  );

  // Sync initial reading page from server viewer state once
  const hydratedPageRef = useRef(false);
  useEffect(() => {
    hydratedPageRef.current = false;
    setPageNumber(Math.max(1, initialPage));
  }, [paperId, initialPage]);

  useEffect(() => {
    if (!hydratedPageRef.current && initialPage <= 1 && viewerState?.lastPage && viewerState.lastPage > 1) {
      hydratedPageRef.current = true;
      setPageNumber(viewerState.lastPage);
    }
  }, [viewerState?.lastPage, initialPage]);

  // Debounced server reading progress sync
  const scheduleReadSync = useCallback(
    (nextPage: number) => {
      if (!inCorpus) return;
      if (readSyncTimerRef.current !== undefined) {
        window.clearTimeout(readSyncTimerRef.current);
      }
      readSyncTimerRef.current = window.setTimeout(() => {
        void mutateUserLibrary(apiBase, {
          paperId,
          action: "read",
          lastPage: nextPage,
          hint: paperHint,
        }).catch(() => undefined);
      }, 1500);
    },
    [apiBase, inCorpus, paperHint, paperId],
  );

  useEffect(() => {
    return () => {
      if (readSyncTimerRef.current !== undefined) window.clearTimeout(readSyncTimerRef.current);
    };
  }, []);

  const updateDanmakuPrefs = (patch: Partial<DanmakuPreferences>) => {
    setDanmakuPrefs((prev) => {
      const next = normalizeDanmakuPreferences({ ...prev, ...patch });
      try {
        localStorage.setItem(DANMAKU_PREFS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota
      }
      return next;
    });
  };

  const resetDanmakuPrefs = () => {
    const fresh = { ...DEFAULT_DANMAKU_PREFERENCES, hiddenCategories: [] };
    setDanmakuPrefs(fresh);
    try {
      localStorage.setItem(DANMAKU_PREFS_STORAGE_KEY, JSON.stringify(fresh));
    } catch {
      // ignore
    }
  };

  const anchorDanmakuItems = useMemo(
    () =>
      selectDanmakuForAnchor(danmakuContent, {
        activeTab,
        pageNumber,
        activeBlogSectionId,
        persona: danmakuPrefs.persona,
        density: danmakuPrefs.density,
        hiddenCategories: danmakuPrefs.hiddenCategories,
      }),
    [danmakuContent, activeTab, pageNumber, activeBlogSectionId, danmakuPrefs],
  );

  const toggleLibraryFlag = async (action: "bookmarked" | "liked", current: boolean) => {
    await mutateUserLibrary(apiBase, {
      paperId,
      action,
      value: !current,
      hint: paperHint,
    });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "paper", apiBase, paperId] });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "library"] });
  };

  const handleIngestOnDemand = async () => {
    if (ingesting) return;
    setIngesting(true);
    setIngestNotice(null);
    try {
      await ingestLiteraturePaper(apiBase, paperId, paperHint);
      setIngestNotice(m.pd_ingested());
      void queryClient.invalidateQueries({ queryKey: ["literature-native", "paper", apiBase, paperId] });
      void queryClient.invalidateQueries({ queryKey: ["literature-native", "danmaku", apiBase, paperId] });
    } catch (err: unknown) {
      setIngestNotice(err instanceof Error ? err.message : m.pd_ingest_failed());
    } finally {
      setIngesting(false);
    }
  };

  const handleRequestDanmaku = async () => {
    setGeneratingDanmaku(true);
    try {
      await triggerPaperDanmaku(apiBase, paperId);
      void queryClient.invalidateQueries({ queryKey: ["literature-native", "danmaku", apiBase, paperId] });
    } finally {
      setGeneratingDanmaku(false);
    }
  };

  const handleAddHighlight = async (payload: AddHighlightPayload) => {
    const newNote: LiteratureNote = {
      id: `hl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      paperId,
      pageNumber: payload.pageNumber,
      text: payload.text,
      note: payload.note,
      color: payload.color,
      normRects: payload.normRects,
      pdfSha256: paper?.pdfSha256,
      paperVersion: paper?.paperVersion,
      createdAt: new Date().toISOString(),
      kind: "highlight",
    };
    await savePaperNote(apiBase, paperId, newNote, paperHint);
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "notes", apiBase, paperId] });
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "paper", apiBase, paperId] });
    setPanelOpen(true);
    setPanelTab("notes");
    setActiveNoteId(newNote.id);
  };

  const handleAddStandaloneNote = async (content: string) => {
    const newNote: LiteratureNote = {
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      paperId,
      pageNumber: 0,
      text: content,
      note: content,
      color: HIGHLIGHT_SWATCHES[0].storedCode,
      createdAt: new Date().toISOString(),
      kind: "standalone",
    };
    await savePaperNote(apiBase, paperId, newNote, paperHint);
    void queryClient.invalidateQueries({ queryKey: ["literature-native", "notes", apiBase, paperId] });
  };

  const handleAskFromSelection = (sel: PdfSelectionData, translate = false) => {
    setPanelOpen(true);
    setPanelTab("ai");
    setQuoted({
      text: sel.text,
      label: m.pd_pdf_page_lbl({ page: sel.pageNumber }),
      autoQuestion: translate
        ? m.pd_translate_prompt_full()
        : undefined,
    });
  };

  const handleAskFromDanmaku = (item: PaperDanmakuItem) => {
    setPanelOpen(true);
    setPanelTab("ai");
    setQuoted({
      text: item.evidenceQuote || item.text,
      label: m.dmk_title(),
      autoQuestion: item.followUpPrompt || m.pd_dmk_followup({ text: item.text }),
    });
  };

  const handleSaveDanmakuNote = (item: PaperDanmakuItem) => {
    void handleAddStandaloneNote(m.pd_dmk_note({ text: item.text, quote: item.evidenceQuote ? m.pd_dmk_quote({ quote: item.evidenceQuote }) : "" }));
    setPanelOpen(true);
    setPanelTab("notes");
  };

  const jumpToPage = (target: number) => {
    const bounded = Math.max(1, numPages > 0 ? Math.min(numPages, target) : target);
    setPageNumber(bounded);
    setScrollSignal((n) => n + 1);
  };

  const copyShareUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1600);
    } catch {
      setCopiedLink(false);
    }
  };

  const danmakuStatus: "ready" | "pending" | "unavailable" =
    danmakuQuery.data?.status ??
    (danmakuContent && (danmakuContent.version ?? 0) >= DANMAKU_CONTENT_VERSION ? "ready" : "unavailable");

  return (
    <PlatformFrame>
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        {/* Compact studio top toolbar */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-variant bg-background px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Link
              to="/literature"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border-variant px-2.5 py-1.5 text-xs font-medium text-subtext no-underline transition-colors hover:bg-surface hover:text-text"
            >
              <ArrowLeft size={14} />
              <span>{m.pd_breadcrumb_home()}</span>
            </Link>
            <div className="min-w-0">
              <h1 className="m-0 max-w-md truncate text-sm font-semibold text-text">
                {paper?.title || titleHint || `arXiv:${paperId}`}
              </h1>
              <div className="flex items-center gap-2 text-xs text-muted">
                <span className="font-mono">{paperId}</span>
                {paper?.pdfStoredLocally && <span className="text-accent-green">{m.pd_local_fast_pdf()}</span>}
                {paper?.arxivUrl && (
                  <a
                    href={paper.arxivUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-muted hover:text-primary"
                  >
                    arXiv
                    <ExternalLink size={11} />
                  </a>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* Paper / Blog switch */}
            <div role="tablist" className="inline-flex rounded-lg bg-surface p-0.5 text-xs">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "paper"}
                onClick={() => setActiveTab("paper")}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 font-medium ${
                  activeTab === "paper" ? "bg-background text-primary shadow-xs" : "text-subtext hover:text-text"
                }`}
              >
                <FileText size={13} />
                {m.pd_tab_pdf()}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "blog"}
                onClick={() => setActiveTab("blog")}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 font-medium ${
                  activeTab === "blog" ? "bg-background text-primary shadow-xs" : "text-subtext hover:text-text"
                }`}
              >
                <BookOpen size={13} />
                {m.lit_badge_deep_dive()}
                {paper?.blog && <span className="size-1.5 rounded-full bg-primary" />}
              </button>
            </div>

            {/* PDF page & zoom controls */}
            {activeTab === "paper" && (
              <div className="hidden items-center gap-1 rounded-lg border border-border-variant bg-surface/60 px-1.5 py-1 text-xs md:inline-flex">
                <button
                  type="button"
                  disabled={pageNumber <= 1}
                  onClick={() => jumpToPage(pageNumber - 1)}
                  aria-label={m.lit_prev_page()}
                  className="cursor-pointer rounded p-0.5 text-subtext hover:bg-background hover:text-text disabled:opacity-35"
                >
                  <ChevronLeft size={14} />
                </button>
                <span className="min-w-12 text-center tabular-nums text-text">
                  {pageNumber} / {numPages || "–"}
                </span>
                <button
                  type="button"
                  disabled={numPages > 0 && pageNumber >= numPages}
                  onClick={() => jumpToPage(pageNumber + 1)}
                  aria-label={m.lit_next_page()}
                  className="cursor-pointer rounded p-0.5 text-subtext hover:bg-background hover:text-text disabled:opacity-35"
                >
                  <ChevronRight size={14} />
                </button>
                <span className="mx-0.5 h-3.5 w-px bg-border-variant" />
                <button
                  type="button"
                  onClick={() => setScale((s) => Math.max(0.6, Math.round((s - 0.15) * 100) / 100))}
                  aria-label={m.pd_zoom_out()}
                  className="cursor-pointer rounded p-0.5 text-subtext hover:bg-background hover:text-text"
                >
                  <ZoomOut size={13} />
                </button>
                <span className="min-w-10 text-center tabular-nums text-muted">{Math.round(scale * 100)}%</span>
                <button
                  type="button"
                  onClick={() => setScale((s) => Math.min(2.0, Math.round((s + 0.15) * 100) / 100))}
                  aria-label={m.pd_zoom_in()}
                  className="cursor-pointer rounded p-0.5 text-subtext hover:bg-background hover:text-text"
                >
                  <ZoomIn size={13} />
                </button>
              </div>
            )}

            {/* Danmaku controls */}
            {inCorpus && (
              <DanmakuControlPopover
                preferences={danmakuPrefs}
                paused={danmakuPaused}
                status={danmakuStatus}
                canGenerate={Boolean(danmakuQuery.data?.canGenerate)}
                isGenerating={generatingDanmaku}
                totalDanmakuCount={danmakuContent?.items.length ?? 0}
                anchorLabel={activeTab === "paper" ? m.pdf_page_label({ page: pageNumber }) : m.pd_current_section()}
                anchorItems={anchorDanmakuItems}
                onChangePreferences={updateDanmakuPrefs}
                onResetPreferences={resetDanmakuPrefs}
                onTogglePaused={() => setDanmakuPaused((p) => !p)}
                onReplayAnchor={() => setReplayNonce((n) => n + 1)}
                onRequestGenerate={() => void handleRequestDanmaku()}
                onAskAI={handleAskFromDanmaku}
              />
            )}

            {/* Bookmark & Like */}
            {paper && (
              <>
                <button
                  type="button"
                  onClick={() => void toggleLibraryFlag("bookmarked", Boolean(viewerState?.bookmarked))}
                  title={viewerState?.bookmarked ? m.lit_unbookmark() : m.lit_bookmark_to_lib()}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition-colors ${
                    viewerState?.bookmarked
                      ? "border-primary bg-primary-subtle text-primary"
                      : "border-border-variant text-subtext hover:bg-surface hover:text-text"
                  }`}
                >
                  <Bookmark size={13} />
                </button>
                <button
                  type="button"
                  onClick={() => void toggleLibraryFlag("liked", Boolean(viewerState?.liked))}
                  title={viewerState?.liked ? m.lit_unlike() : m.pd_like_paper()}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition-colors ${
                    viewerState?.liked
                      ? "border-accent-red bg-accent-red-subtle text-accent-red"
                      : "border-border-variant text-subtext hover:bg-surface hover:text-text"
                  }`}
                >
                  <Heart size={13} />
                </button>
                <a
                  href={literaturePdfUrl(apiBase, paper)}
                  download={`${paper.id}.pdf`}
                  title={m.pd_download_pdf()}
                  className="inline-flex items-center rounded-lg border border-border-variant p-1.5 text-subtext hover:bg-surface hover:text-text"
                >
                  <Download size={13} />
                </a>
                <button
                  type="button"
                  onClick={() => void copyShareUrl()}
                  title={m.pd_copy_link()}
                  className="inline-flex cursor-pointer items-center rounded-lg border border-border-variant p-1.5 text-subtext hover:bg-surface hover:text-text"
                >
                  {copiedLink ? <Check size={13} className="text-accent-green" /> : <Share2 size={13} />}
                </button>
                <button
                  type="button"
                  onClick={() => setSendModalOpen(true)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-background transition-opacity hover:opacity-90"
                >
                  <FolderPlus size={13} />
                  <span>{m.pd_send_project()}</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setPanelOpen((v) => !v)}
              title={panelOpen ? m.pd_collapse_panel() : m.pd_expand_panel()}
              className="inline-flex cursor-pointer items-center rounded-lg border border-border-variant p-1.5 text-subtext hover:bg-surface hover:text-text"
            >
              {panelOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            </button>
          </div>
        </header>

        {/* On-demand arXiv paper banner */}
        {detailQuery.data && !inCorpus && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-accent-blue-border bg-accent-blue-subtle px-4 py-2 text-xs text-text">
            <span>
              {m.pd_not_in_corpus()}
            </span>
            <button
              type="button"
              disabled={ingesting}
              onClick={() => void handleIngestOnDemand()}
              className="shrink-0 cursor-pointer rounded-lg bg-primary px-3 py-1 font-medium text-background disabled:opacity-50"
            >
              {ingesting ? m.pd_ingesting() : m.pd_ingest_btn()}
            </button>
          </div>
        )}
        {ingestNotice && (
          <div className="border-b border-accent-green bg-accent-green-subtle px-4 py-2 text-xs text-text">
            {ingestNotice}
          </div>
        )}

        {/* Main reading stage + side panel */}
        {detailQuery.isLoading ? (
          <div className="flex flex-1 items-center justify-center text-sm text-subtext">
            {m.pd_loading()}
          </div>
        ) : detailQuery.error || !paper ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="m-0 text-sm font-medium text-text">
              {detailQuery.error instanceof Error ? detailQuery.error.message : m.pd_not_found()}
            </p>
            <Link
              to="/literature"
              className="rounded-lg border border-border px-4 py-2 text-xs font-medium text-text no-underline hover:bg-surface"
            >
              {m.pd_back_to_lit()}
            </Link>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Left reading stage */}
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {activeTab === "paper" ? (
                <LiteraturePdfReader
                  fileUrl={literaturePdfUrl(apiBase, paper)}
                  pageNumber={pageNumber}
                  scrollSignal={scrollSignal}
                  scale={scale}
                  notes={notes}
                  activeNoteId={activeNoteId}
                  onDocumentLoad={setNumPages}
                  onPageVisible={(p) => {
                    setPageNumber(p);
                    scheduleReadSync(p);
                  }}
                  onTranslateSelection={(sel) => handleAskFromSelection(sel, true)}
                  onAskAISelection={(sel) => handleAskFromSelection(sel, false)}
                  onAddNote={(payload) => void handleAddHighlight(payload)}
                  onSelectNote={(note) => {
                    setPanelOpen(true);
                    setPanelTab("notes");
                    setActiveNoteId(note.id);
                  }}
                  onSelectionStateChange={setIsSelectingText}
                />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto bg-background">
                  <PaperBlogView
                    paper={paper}
                    onSectionVisible={setActiveBlogSectionId}
                    onTextSelection={(sel) => {
                      setPanelOpen(true);
                      setPanelTab("ai");
                      setQuoted({ text: sel.text, label: sel.sectionTitle });
                    }}
                  />
                </div>
              )}

              {/* AI companion danmaku overlay */}
              <PaperDanmakuOverlay
                paperId={paper.id}
                anchorKey={activeTab === "paper" ? `page-${pageNumber}` : `blog-${activeBlogSectionId || "top"}`}
                items={anchorDanmakuItems}
                preferences={danmakuPrefs}
                paused={danmakuPaused}
                isSelectingText={isSelectingText}
                replayNonce={replayNonce}
                onTogglePause={() => setDanmakuPaused((p) => !p)}
                onSwitchMode={(mode) => updateDanmakuPrefs({ mode })}
                onAskAI={handleAskFromDanmaku}
                onSaveNote={handleSaveDanmakuNote}
              />
            </div>

            {/* Right collaboration side panel */}
            {panelOpen && (
              <aside className="flex min-h-0 w-96 max-w-full shrink-0 flex-col border-s border-border-variant bg-background">
                <div role="tablist" className="grid grid-cols-4 border-b border-border-variant bg-surface/50 p-1 text-xs">
                  {([
                    ["ai", m.pd_tab_ai(), Sparkles],
                    ["notes", `${m.pd_tab_notes()}${notes.length ? ` (${notes.length})` : ""}`, StickyNote],
                    ["discussion", m.pd_tab_disc(), MessageSquare],
                    ["similar", m.pd_tab_similar(), BookOpen],
                  ] as const).map(([key, label, Icon]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={panelTab === key}
                      onClick={() => setPanelTab(key)}
                      className={`inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg py-1.5 font-medium transition-colors ${
                        panelTab === key
                          ? "bg-background text-primary shadow-xs"
                          : "text-subtext hover:text-text"
                      }`}
                    >
                      <Icon size={13} />
                      <span className="truncate">{label}</span>
                    </button>
                  ))}
                </div>

                {panelTab === "ai" && (
                  <PaperAiChatPanel
                    apiBase={apiBase}
                    paper={paper}
                    chatModels={statusQuery.data?.chatModels ?? []}
                    defaultModel={statusQuery.data?.defaultChatModel ?? null}
                    quotaEnabled={Boolean(statusQuery.data?.quotaEnabled)}
                    quoted={quoted}
                    onClearQuoted={() => setQuoted(null)}
                  />
                )}

                {panelTab === "notes" && (
                  <PaperNotesPanel
                    apiBase={apiBase}
                    notes={notes}
                    activeNoteId={activeNoteId}
                    onAddStandalone={handleAddStandaloneNote}
                    onSelectNote={(note) => {
                      setActiveNoteId(note.id);
                      if (note.kind !== "standalone" && note.pageNumber > 0) {
                        setActiveTab("paper");
                        jumpToPage(note.pageNumber);
                      }
                    }}
                    onNotesChanged={() =>
                      void queryClient.invalidateQueries({
                        queryKey: ["literature-native", "notes", apiBase, paperId],
                      })
                    }
                  />
                )}

                {panelTab === "discussion" && (
                  <PaperDiscussionPanel apiBase={apiBase} paperId={paper.id} paperHint={paperHint} />
                )}

                {panelTab === "similar" && <SimilarPapersPanel apiBase={apiBase} paper={paper} />}
              </aside>
            )}
          </div>
        )}
      </div>

      {sendModalOpen && paper && (
        <SendToProjectModal
          apiBase={apiBase}
          paper={paper}
          notes={notes}
          onClose={() => setSendModalOpen(false)}
        />
      )}
    </PlatformFrame>
  );
}
