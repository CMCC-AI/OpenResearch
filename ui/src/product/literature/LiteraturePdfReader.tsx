import "pdfjs-dist/legacy/web/pdf_viewer.css";
import { m } from "../../paraglide/messages.js";
import {
  getDocument,
  PDFWorker,
  TextLayer,
  version,
  type PDFDocumentProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import PdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker";
import { Highlighter, Languages, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  HIGHLIGHT_SWATCHES,
  resolveHighlightSwatch,
  type LiteratureNote,
  type NormRect,
} from "./types";

const sharedWorker = PDFWorker.create({ port: new PdfWorker() });
const PDFJS_ASSETS = `/pdfjs/${version}/`;
const PAGE_RENDER_RADIUS = 1;
const DEFAULT_ASPECT_RATIO = 11 / 8.5;

export interface PdfSelectionData {
  text: string;
  pageNumber: number;
}

export interface AddHighlightPayload {
  text: string;
  pageNumber: number;
  note?: string;
  color: string;
  normRects?: NormRect[];
}

interface LiteraturePdfReaderProps {
  fileUrl: string;
  pageNumber: number;
  scrollSignal?: number;
  scale: number;
  notes?: LiteratureNote[];
  activeNoteId?: string | null;
  onDocumentLoad: (numPages: number) => void;
  onPageVisible: (pageNumber: number) => void;
  onTranslateSelection: (selection: PdfSelectionData) => void;
  onAskAISelection: (selection: PdfSelectionData) => void;
  onAddNote: (payload: AddHighlightPayload) => void;
  onSelectNote?: (note: LiteratureNote) => void;
  onSelectionStateChange?: (hasSelection: boolean) => void;
}

interface OverlayRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mergeSelectionRects(rects: DOMRect[]): OverlayRect[] {
  const sorted = rects
    .filter((r) => r.width > 2 && r.height > 2)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: OverlayRect[] = [];
  for (const rect of sorted) {
    const cur = lines[lines.length - 1];
    const sameLine =
      cur &&
      Math.abs(cur.top - rect.top) <=
        Math.max(3, Math.min(cur.height, rect.height) * 0.45);
    if (!sameLine) {
      lines.push({ top: rect.top, left: rect.left, width: rect.width, height: rect.height });
      continue;
    }
    const right = Math.max(cur.left + cur.width, rect.right);
    const bottom = Math.max(cur.top + cur.height, rect.bottom);
    cur.left = Math.min(cur.left, rect.left);
    cur.top = Math.min(cur.top, rect.top);
    cur.width = right - cur.left;
    cur.height = bottom - cur.top;
  }
  return lines;
}

function PdfPageCanvas({
  pdf,
  pageNumber,
  targetWidth,
  shouldRender,
  aspectRatio,
  notes,
  activeNoteId,
  onAspectRatio,
  onSelectNote,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  targetWidth: number;
  shouldRender: boolean;
  aspectRatio: number;
  notes: LiteratureNote[];
  activeNoteId?: string | null;
  onAspectRatio: (page: number, ratio: number) => void;
  onSelectNote?: (note: LiteratureNote) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [renderedSize, setRenderedSize] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    if (!shouldRender) return;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;
    let textLayer: TextLayer | null = null;

    void (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const ratio = baseViewport.height / Math.max(1, baseViewport.width);
        onAspectRatio(pageNumber, ratio);

        const cssScale = Math.max(0.4, targetWidth / Math.max(1, baseViewport.width));
        const viewport = page.getViewport({ scale: cssScale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        setRenderedSize({ w: viewport.width, h: viewport.height });

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        await renderTask.promise;
        if (cancelled) return;

        const textHost = textLayerRef.current;
        if (textHost) {
          textHost.innerHTML = "";
          textHost.style.setProperty("--scale-factor", String(viewport.scale));
          const textContent = await page.getTextContent();
          if (cancelled) return;
          textLayer = new TextLayer({
            textContentSource: textContent,
            container: textHost,
            viewport,
          });
          await textLayer.render();
        }
      } catch {
        // Cancelled or transient page render error
      }
    })();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
      try {
        textLayer?.cancel();
      } catch {
        // ignore
      }
    };
  }, [pdf, pageNumber, targetWidth, shouldRender, onAspectRatio]);

  const width = renderedSize?.w ?? targetWidth;
  const height = renderedSize?.h ?? Math.round(targetWidth * aspectRatio);

  return (
    <div
      data-pdf-page={pageNumber}
      style={{ width: `${width}px`, height: `${height}px` }}
      className="relative mx-auto mb-5 shrink-0 overflow-hidden rounded-lg border border-border-variant bg-white shadow-sm select-text"
    >
      {shouldRender ? (
        <>
          <canvas ref={canvasRef} className="block" />
          {/* Highlight overlays */}
          <div className="pointer-events-none absolute inset-0 z-10">
            {notes.map((note) => {
              const swatch = resolveHighlightSwatch(note.color);
              const isActive = activeNoteId === note.id;
              return (note.normRects || []).map((rect, idx) => (
                <button
                  key={`${note.id}-${idx}`}
                  type="button"
                  title={note.note ? m.pdf_note_tip({ text: note.text, note: note.note }) : note.text}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectNote?.(note);
                  }}
                  style={{
                    top: `${rect.topRatio * 100}%`,
                    left: `${rect.leftRatio * 100}%`,
                    width: `${rect.widthRatio * 100}%`,
                    height: `${rect.heightRatio * 100}%`,
                    backgroundColor: swatch.cssVar,
                  }}
                  className={`lit-pdf-highlight pointer-events-auto absolute cursor-pointer rounded-xs border-0 opacity-60 transition-opacity hover:opacity-85 ${
                    isActive ? "lit-pdf-highlight-active opacity-85" : ""
                  }`}
                />
              ));
            })}
          </div>
          {/* PDF.js selectable text layer */}
          <div
            ref={textLayerRef}
            className="textLayer absolute inset-0 z-20 overflow-hidden leading-none"
          />
        </>
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-surface text-xs text-muted">
          {m.pdf_page_label({ page: pageNumber })}
        </div>
      )}
    </div>
  );
}

export default function LiteraturePdfReader({
  fileUrl,
  pageNumber,
  scrollSignal = 0,
  scale,
  notes = [],
  activeNoteId,
  onDocumentLoad,
  onPageVisible,
  onTranslateSelection,
  onAskAISelection,
  onAddNote,
  onSelectNote,
  onSelectionStateChange,
}: LiteraturePdfReaderProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [loadProgress, setLoadProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(760);
  const [visiblePage, setVisiblePage] = useState(pageNumber || 1);
  const [ratios, setRatios] = useState<Record<number, number>>({});
  const [selectionPopup, setSelectionPopup] = useState<{
    text: string;
    pageNumber: number;
    normRects: NormRect[];
    x: number;
    y: number;
  } | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [selectedColor, setSelectedColor] = useState<string>(HIGHLIGHT_SWATCHES[0].storedCode);
  const [showNoteInput, setShowNoteInput] = useState(false);

  const onDocumentLoadRef = useRef(onDocumentLoad);
  onDocumentLoadRef.current = onDocumentLoad;
  const onPageVisibleRef = useRef(onPageVisible);
  onPageVisibleRef.current = onPageVisible;
  const onSelectionStateRef = useRef(onSelectionStateChange);
  onSelectionStateRef.current = onSelectionStateChange;

  useEffect(() => {
    onSelectionStateRef.current?.(Boolean(selectionPopup));
  }, [selectionPopup]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const next = Math.max(360, Math.min(960, Math.floor(el.clientWidth - 48)));
      setContainerWidth((prev) => (Math.abs(prev - next) >= 12 ? next : prev));
    };
    sync();
    const obs = new ResizeObserver(sync);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPdf(null);
    setNumPages(0);
    setLoadError(null);
    setLoadProgress({ loaded: 0, total: 0 });

    const task = getDocument({
      url: fileUrl,
      withCredentials: true,
      worker: sharedWorker,
      cMapUrl: `${PDFJS_ASSETS}cmaps/`,
      standardFontDataUrl: `${PDFJS_ASSETS}standard_fonts/`,
      wasmUrl: `${PDFJS_ASSETS}wasm/`,
      iccUrl: `${PDFJS_ASSETS}iccs/`,
      disableAutoFetch: true,
      disableStream: false,
      rangeChunkSize: 256 * 1024,
    });
    task.onProgress = (p: { loaded: number; total: number }) => {
      if (!cancelled) setLoadProgress({ loaded: p.loaded, total: p.total || 0 });
    };
    task.promise.then(
      (doc) => {
        if (cancelled) {
          void task.destroy();
          return;
        }
        setPdf(doc);
        setNumPages(doc.numPages);
        setLoadProgress(null);
        onDocumentLoadRef.current(doc.numPages);
      },
      (err: unknown) => {
        if (!cancelled) {
          setLoadProgress(null);
          setLoadError(err instanceof Error ? err.message : m.pdf_load_failed());
        }
      },
    );

    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [fileUrl]);

  // Scroll to explicit page requests
  useEffect(() => {
    if (!pdf || !scrollRef.current || pageNumber < 1) return;
    const target = scrollRef.current.querySelector<HTMLElement>(
      `[data-pdf-page="${pageNumber}"]`,
    );
    if (target) {
      target.scrollIntoView({ behavior: scrollSignal > 0 ? "smooth" : "auto", block: "start" });
      setVisiblePage(pageNumber);
    }
  }, [pdf, pageNumber, scrollSignal]);

  // Track visible page via IntersectionObserver
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || numPages === 0) return;
    const ratioMap = new Map<number, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const p = Number(entry.target.getAttribute("data-pdf-page"));
          if (!Number.isFinite(p)) continue;
          ratioMap.set(p, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        let bestPage = visiblePage;
        let bestRatio = 0;
        for (const [p, r] of ratioMap) {
          if (r > bestRatio) {
            bestRatio = r;
            bestPage = p;
          }
        }
        if (bestRatio > 0) {
          setVisiblePage(bestPage);
          onPageVisibleRef.current(bestPage);
        }
      },
      { root, threshold: [0.1, 0.35, 0.65] },
    );
    root.querySelectorAll<HTMLElement>("[data-pdf-page]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [numPages]);

  const handleAspectRatio = useCallback((page: number, ratio: number) => {
    setRatios((prev) =>
      prev[page] && Math.abs(prev[page] - ratio) < 0.01 ? prev : { ...prev, [page]: ratio },
    );
  }, []);

  const notesByPage = useMemo(() => {
    const map = new Map<number, LiteratureNote[]>();
    for (const n of notes) {
      if (n.kind === "standalone" || n.pageNumber < 1) continue;
      const arr = map.get(n.pageNumber);
      if (arr) arr.push(n);
      else map.set(n.pageNumber, [n]);
    }
    return map;
  }, [notes]);

  const handleMouseUp = () => {
    const sel = window.getSelection();
    const root = scrollRef.current;
    if (!sel || sel.isCollapsed || !root || sel.rangeCount === 0) {
      return;
    }
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (text.length < 2) return;
    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const el = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
    const pageEl = el?.closest<HTMLElement>("[data-pdf-page]");
    if (!pageEl || !root.contains(pageEl)) return;
    const pNum = Number(pageEl.dataset.pdfPage);
    if (!Number.isFinite(pNum)) return;

    const pageRect = pageEl.getBoundingClientRect();
    const merged = mergeSelectionRects(Array.from(range.getClientRects()));
    const normRects: NormRect[] = merged.map((r) => ({
      topRatio: Math.max(0, Math.min(1, (r.top - pageRect.top) / Math.max(1, pageRect.height))),
      leftRatio: Math.max(0, Math.min(1, (r.left - pageRect.left) / Math.max(1, pageRect.width))),
      widthRatio: Math.max(0, Math.min(1, r.width / Math.max(1, pageRect.width))),
      heightRatio: Math.max(0, Math.min(1, r.height / Math.max(1, pageRect.height))),
    }));

    const rootRect = root.getBoundingClientRect();
    const anchorRect = range.getBoundingClientRect();
    const x = Math.max(
      16,
      Math.min(rootRect.width - 300, anchorRect.left - rootRect.left),
    );
    const y = Math.max(
      12,
      anchorRect.top - rootRect.top + root.scrollTop - 52,
    );

    setSelectionPopup({
      text: text.slice(0, 2000),
      pageNumber: pNum,
      normRects,
      x,
      y,
    });
    setShowNoteInput(false);
    setNoteDraft("");
  };

  const clearSelection = () => {
    setSelectionPopup(null);
    setShowNoteInput(false);
    setNoteDraft("");
    window.getSelection()?.removeAllRanges();
  };

  const commitHighlight = (color: string, noteText?: string) => {
    if (!selectionPopup) return;
    onAddNote({
      text: selectionPopup.text,
      pageNumber: selectionPopup.pageNumber,
      color,
      note: noteText?.trim() || undefined,
      normRects: selectionPopup.normRects,
    });
    clearSelection();
  };

  const targetWidth = Math.round(containerWidth * scale);
  const progressPct =
    loadProgress && loadProgress.total > 0
      ? Math.min(100, Math.round((loadProgress.loaded / loadProgress.total) * 100))
      : null;

  return (
    <div
      ref={scrollRef}
      onMouseUp={handleMouseUp}
      className="relative flex-1 overflow-y-auto bg-canvas px-4 py-6"
    >
      {loadProgress && (
        <div className="mx-auto mb-4 max-w-md rounded-xl border border-border-variant bg-background px-4 py-3 text-xs text-subtext shadow-xs">
          <div className="flex items-center justify-between">
            <span>{m.pdf_loading()}</span>
            <span className="tabular-nums text-muted">
              {formatBytes(loadProgress.loaded)}
              {loadProgress.total > 0 ? ` / ${formatBytes(loadProgress.total)}` : ""}
            </span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface">
            <div
              className="h-full rounded-full bg-primary transition-all duration-150"
              style={{ width: `${progressPct ?? 35}%` }}
            />
          </div>
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="mx-auto my-12 max-w-lg rounded-2xl border border-accent-amber bg-accent-amber-subtle px-5 py-4 text-sm text-text"
        >
          <p className="m-0 font-medium">{m.pdf_cannot_load()}</p>
          <p className="mt-1 mb-0 text-xs text-subtext">{loadError}</p>
        </div>
      )}

      {pdf &&
        Array.from({ length: numPages }, (_, idx) => {
          const p = idx + 1;
          const shouldRender = Math.abs(p - visiblePage) <= PAGE_RENDER_RADIUS;
          return (
            <PdfPageCanvas
              key={p}
              pdf={pdf}
              pageNumber={p}
              targetWidth={targetWidth}
              shouldRender={shouldRender}
              aspectRatio={ratios[p] ?? DEFAULT_ASPECT_RATIO}
              notes={notesByPage.get(p) ?? []}
              activeNoteId={activeNoteId}
              onAspectRatio={handleAspectRatio}
              onSelectNote={onSelectNote}
            />
          );
        })}

      {/* Floating selection action bar */}
      {selectionPopup && (
        <div
          style={{ left: `${selectionPopup.x}px`, top: `${selectionPopup.y}px` }}
          className="absolute z-40 flex flex-col gap-2 rounded-xl border border-border bg-background p-2 shadow-floating"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-1.5">
            {HIGHLIGHT_SWATCHES.map((swatch) => (
              <button
                key={swatch.key}
                type="button"
                title={m.pdf_hl_tip({ label: swatch.label })}
                aria-label={m.pdf_hl_aria({ label: swatch.label })}
                onClick={() => {
                  setSelectedColor(swatch.storedCode);
                  commitHighlight(swatch.storedCode);
                }}
                style={{ backgroundColor: swatch.cssVar }}
                className="size-5 cursor-pointer rounded-full border border-border transition-transform hover:scale-110"
              />
            ))}
            <span className="mx-0.5 h-4 w-px bg-border-variant" />
            <button
              type="button"
              onClick={() => setShowNoteInput((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-text hover:bg-surface"
            >
              <Highlighter size={13} />
              {m.pdf_annotate()}
            </button>
            <button
              type="button"
              onClick={() => {
                onTranslateSelection({
                  text: selectionPopup.text,
                  pageNumber: selectionPopup.pageNumber,
                });
                clearSelection();
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-text hover:bg-surface"
            >
              <Languages size={13} />
              {m.pdf_translate()}
            </button>
            <button
              type="button"
              onClick={() => {
                onAskAISelection({
                  text: selectionPopup.text,
                  pageNumber: selectionPopup.pageNumber,
                });
                clearSelection();
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-primary-subtle px-2 py-1 text-xs font-medium text-primary hover:opacity-90"
            >
              <Sparkles size={13} />
              {m.dmk_ask_ai()}
            </button>
            <button
              type="button"
              aria-label={m.pdf_close_sel()}
              onClick={clearSelection}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-surface hover:text-text"
            >
              <X size={13} />
            </button>
          </div>

          {showNoteInput && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                commitHighlight(selectedColor, noteDraft);
              }}
              className="flex items-center gap-1.5 border-t border-border-variant pt-1.5"
            >
              <input
                autoFocus
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder={m.pdf_note_ph()}
                className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs text-text focus:border-primary focus:outline-none"
              />
              <button
                type="submit"
                className="shrink-0 cursor-pointer rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-background"
              >
                {m.pdf_save()}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
