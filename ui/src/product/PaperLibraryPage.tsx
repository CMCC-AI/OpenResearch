import { LibraryTopicDialog, editTopic, loadTopics, type LibraryTopic } from "./LibraryTopicDialog";
import { useQuery } from "@tanstack/react-query";
import { getDiscoverLlmSettings, type LiteratureHit } from "../api";
import { PaperListPanel } from "../components/PaperListPanel";
import { useOptionalAuthSession } from "./AuthSession";
import { normalizeOwnerKey } from "./discoverHistoryStore";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { Check, CornerDownLeft, Copy, Download, Loader2, PanelLeftOpen, Trash2, X } from "lucide-react";
import { Markdown as StreamingMarkdown } from "@clo/react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { get, json, writeResponse } from "../api/client";
import { IconButton, showAlert } from "../components/ui";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { appBasePath } from "../appBasePath";
import { normalizeMarkdownForRendering } from "../markdownNormalization";
import { PlatformFrame } from "./ProductNav";
import { PaperLibrarySources, type ImportEntry, type SourceItem } from "./PaperLibrarySources";

type PaperAnalysis = { ownerKey: string; ids: string[]; query: string; summary: string; topicId?: string };

declare module "@tanstack/react-router" {
  interface HistoryState {
    paperAnalysis?: PaperAnalysis;
  }
}

type LibraryItem = SourceItem;

interface ItemsResponse {
  papers: LiteratureHit[];
  items: LibraryItem[];
  parsedCount: number;
}

interface TurnCitation {
  number: number;
  itemId: string;
  paperTitle: string;
  packageId: string;
  sourceId: string;
  page: number | null;
  lineStart: number;
  lineEnd: number;
}

interface LibraryTurn {
  id: string;
  question: string;
  answer: string;
  itemIds: string[];
  citations: TurnCitation[];
  droppedCitations: number[];
  createdAt: number;
}

interface CitationDetail {
  verified: boolean;
  content: string;
  lines: string[];
  linesStart: number;
  reason?: string;
  citation: TurnCitation;
}

function apiUrl(path: string): string {
  const base = appBasePath && appBasePath !== "/" ? appBasePath.replace(/\/$/, "") : "";
  return `${base}${path}`;
}

const markdownProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })
  .use(remarkRehype)
  .use(rehypeKatex);

type MdComponents = ComponentProps<typeof StreamingMarkdown>["components"];

function LibraryMarkdown({
  answer,
  citations,
  onCite,
}: {
  answer: string;
  citations: TurnCitation[];
  onCite: (c: TurnCitation) => void;
}) {
  const components = useMemo<MdComponents>(() => {
    const byNum = new Map(citations.map((c) => [c.number, c]));
    return {
      a: (({ href, children }: { href?: string; children?: ReactNode }) => {
        if (typeof href === "string" && href.startsWith("#paper-cite-")) {
          const n = Number(href.slice("#paper-cite-".length));
          const target = byNum.get(n);
          if (!target) return <span>{children}</span>;
          return (
            <button
              type="button"
              title={`${target.paperTitle}${target.page != null ? ` · 第 ${target.page} 页` : ""}`}
              aria-label={`查看引文原文 [${n}]`}
              onClick={() => onCite(target)}
              className="mx-0.5 inline-flex items-center rounded bg-primary-subtle px-1.5 py-0 text-xs font-medium text-primary align-baseline hover:underline"
            >
              [{children}]
            </button>
          );
        }
        return (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      }) as ComponentType<Record<string, unknown>>,
    };
  }, [citations, onCite]);

  const source = answer.replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (raw, inner: string) => {
    const byNum = new Map(citations.map((c) => [c.number, c]));
    const nums = inner
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => byNum.has(n));
    if (nums.length === 0) return raw;
    return nums.map((n) => `[${n}](#paper-cite-${n})`).join("");
  });

  return (
    <div
      dir="auto"
      className="md min-w-0 wrap-anywhere text-text leading-[1.62] [&_>_*:first-child]:mt-0 [&_>_*:last-child]:mb-0 [&_p]:my-2.5 [&_p]:mx-0 [&_strong]:font-semibold [&_pre]:rounded-md [&_pre]:bg-surface [&_pre]:px-3 [&_pre]:py-2 [&_pre]:text-sm [&_pre]:overflow-x-auto [&_code]:font-mono [&_code]:text-sm [&_code]:text-primary [&_code]:bg-surface [&_ul]:my-1.5 [&_ul]:ps-5.5 [&_ol]:my-1.5 [&_ol]:ps-5.5 [&_a]:text-primary [&_blockquote]:my-1.5 [&_blockquote]:border-s-[3px] [&_blockquote]:border-s-border [&_blockquote]:ps-2.5 [&_blockquote]:text-subtext [&_h1]:text-base [&_h1]:font-semibold [&_h1]:mt-3 [&_h1]:mb-1.5 [&_h2]:text-base [&_h2]:font-semibold [&_h2]:mt-3 [&_h2]:mb-1.5 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1.5 [&_table]:border-collapse [&_table]:block [&_table]:w-max [&_table]:max-w-full [&_table]:text-sm [&_table]:my-2.5 [&_table]:mx-0 [&_table]:border [&_table]:border-border [&_table]:rounded-md [&_th]:border-b [&_th]:border-border-variant [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-start [&_th]:font-medium [&_th]:bg-surface [&_td]:border-b [&_td]:border-border-variant [&_td]:px-3 [&_td]:py-1.5 [&_td]:text-start [&_tr:last-child_td]:border-b-0"
    >
      <StreamingMarkdown
        content={normalizeMarkdownForRendering(source)}
        processor={markdownProcessor}
        components={components}
      />
    </div>
  );
}

function CitationAside({ detail, onClose }: { detail: CitationDetail; onClose: () => void }) {
  const [fullPage, setFullPage] = useState(false);
  const c = detail.citation;
  const isPdf = c.page != null && c.page > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [c.number, onClose]);

  const ls = Math.max(1, c.lineStart);
  const le = Math.max(ls, c.lineEnd);
  const linesEnd = detail.linesStart + detail.lines.length - 1;
  const start = fullPage ? detail.linesStart : Math.max(detail.linesStart, ls - 4);
  const end = fullPage ? linesEnd : Math.min(linesEnd, le + 4);
  const hasHiddenLines = linesEnd - detail.linesStart + 1 > end - start + 1;

  return (
    <div className="pointer-events-none fixed inset-y-0 right-0 z-40 flex w-full max-w-xl justify-end">
      <aside
        aria-label="引文原文"
        className="pointer-events-auto flex h-full w-full flex-col border-l border-border bg-background shadow-elevated"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border-variant px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {detail.verified ? (
                <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">原文段落</span>
              ) : (
                <span className="rounded bg-accent-amber-subtle px-1.5 py-0.5 font-medium text-accent-amber">留存片段</span>
              )}
              <span className="text-muted">
                {isPdf
                  ? `第 ${c.page} 页 · 第 ${ls}${le > ls ? `–${le}` : ""} 行`
                  : `第 ${ls}${le > ls ? `–${le}` : ""} 行`}
              </span>
            </div>
            <p className="mt-1.5 line-clamp-3 text-sm font-medium text-text">{c.paperTitle}</p>
          </div>
          <IconButton size="small" onClick={onClose} aria-label="关闭引文原文">
            <X size={16} />
          </IconButton>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="mb-3 text-xs text-muted">
            {detail.verified ? "已核对原件与引用内容一致" : detail.reason ?? "当前展示回答时保存的原文片段"}
          </p>
          {detail.lines.length > 0 ? (
            <div>
              <div className="rounded-lg bg-surface p-2 text-xs leading-5">
                {Array.from({ length: Math.max(0, end - start + 1) }, (_, offset) => {
                  const lineNo = start + offset;
                  const text = detail.lines[lineNo - detail.linesStart] ?? " ";
                  const highlighted = lineNo >= ls && lineNo <= le;
                  return (
                    <div
                      key={lineNo}
                      className={`flex gap-2 rounded px-1 ${highlighted ? "bg-primary-subtle text-primary" : "text-text"}`}
                    >
                      <span className="w-8 shrink-0 select-none text-right tabular-nums text-muted">{lineNo}</span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{text || " "}</span>
                    </div>
                  );
                })}
              </div>
              {hasHiddenLines && (
                <button
                  type="button"
                  onClick={() => setFullPage((v) => !v)}
                  className="mt-2 text-xs text-primary hover:underline"
                >
                  {fullPage ? "收起为前后上下文" : `展开整页（共 ${detail.lines.length} 行）`}
                </button>
              )}
            </div>
          ) : (
            <p className="whitespace-pre-wrap break-words text-xs leading-5 text-text">{detail.content}</p>
          )}

          <a
            href={apiUrl(`/api/materials/${c.packageId}/${c.sourceId}/download`)}
            download
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-3 py-1.5 text-xs text-text no-underline hover:text-primary"
          >
            <Download size={13} aria-hidden="true" /> 下载原件核对
          </a>
        </div>
      </aside>
    </div>
  );
}

export function PaperLibraryPage() {
  const auth = useOptionalAuthSession();
  const ownerKey = normalizeOwnerKey(auth?.user?.id);
  const incoming = useLocation({ select: location => location.state.paperAnalysis });
  const analysis = incoming?.ownerKey === ownerKey ? incoming : undefined;
  const [switched, setSwitched] = useState<{ owner: string; id: string } | null>(null);
  const manual = switched?.owner === ownerKey;
  const topicId = manual ? switched.id : analysis?.topicId ?? "";
  return <LibraryWorkspace key={JSON.stringify([ownerKey, topicId])} ownerKey={ownerKey}
    topicId={topicId} analysis={manual ? undefined : analysis}
    onSwitch={id => setSwitched({ owner: ownerKey, id })} />;
}

function LibraryWorkspace({ ownerKey, topicId, analysis, onSwitch }: {
  ownerKey: string;
  topicId: string;
  analysis?: PaperAnalysis;
  onSwitch: (id: string) => void;
}) {
  const [topics, setTopics] = useState<LibraryTopic[]>([]);
  const [dialog, setDialog] = useState<"create" | "add" | null>(null);
  const [undo, setUndo] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const scopeKey = topicId ? `${ownerKey}:topic:${topicId}` : ownerKey;
  const selectionKey = `paper-library:selection:${scopeKey}`;
  const [listOpen, setListOpen] = useState(Boolean(analysis));
  const [onlySelected, setOnlySelected] = useState(false);
  const [papers, setPapers] = useState<LiteratureHit[]>([]);
  const settings = useQuery({
    queryKey: ["discover-llm-settings"],
    queryFn: ({ signal }) => getDiscoverLlmSettings(signal),
    enabled: listOpen,
    staleTime: 10_000,
  });
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [selected, setSelected] = useState<Set<string> | null>(() => {
    if (analysis) return new Set(analysis.ids);
    try {
      const ids = JSON.parse(sessionStorage.getItem(selectionKey) ?? "null");
      return Array.isArray(ids) ? new Set<string>(ids) : null;
    } catch { return null; }
  });
  useEffect(() => {
    if (selected) {
      try { sessionStorage.setItem(selectionKey, JSON.stringify([...selected])); } catch { /* optional */ }
    }
  }, [selectionKey, selected]);
  const selectedSet = selected ?? new Set<string>();
  const [turns, setTurns] = useState<LibraryTurn[]>([]);
  const questionDraftKey = `paper-library:question:${scopeKey}`;
  const [question, setQuestion] = useState(() => {
    try { return window.sessionStorage.getItem(questionDraftKey) ?? ""; }
    catch { return ""; }
  });
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SourceItem[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState({ done: 0, total: 0 });
  const [asking, setAsking] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [detail, setDetail] = useState<CitationDetail | null>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(true);
  const [sourcesOverlay, setSourcesOverlay] = useState(false);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      setCompact(entry.contentRect.width < (listOpen ? 880 : 610));
    });
    observer.observe(workspace.current!);
    return () => observer.disconnect();
  }, [listOpen]);
  useEffect(() => {
    if (!compact || !sourcesOverlay) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSourcesOverlay(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [compact, sourcesOverlay]);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const loadAll = useCallback(async () => {
    const suffix = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
    const [itemsRes, turnsRes, available] = await Promise.all([
      get<ItemsResponse>("/api/paper-library/items", undefined, true),
      get<{ turns: LibraryTurn[] }>(`/api/paper-library/turns${suffix}`, undefined, true),
      loadTopics(),
    ]);
    setTopics(available);
    const members = new Set(available.find(t => t.id === topicId)?.itemIds);
    const inScope = (item: { id: string }) => !topicId || members.has(item.id);
    const scoped = itemsRes.items.filter(inScope);
    setItems(scoped);
    setPapers((itemsRes.papers ?? []).filter(inScope));
    setTurns(turnsRes.turns);
    setSelected((prev) => {
      const valid = new Set(scoped.filter((i) => i.parseStatus === "parsed").map((i) => i.id));
      if (prev === null) return valid;
      return new Set([...prev].filter((id) => valid.has(id)));
    });
  }, [topicId]);

  useEffect(() => {
    loadAll()
      .catch((e: unknown) => showAlert(e instanceof Error ? e.message : String(e), "error"))
      .finally(() => setLoading(false));
  }, [loadAll]);

  useEffect(() => {
    try {
      if (question) window.sessionStorage.setItem(questionDraftKey, question);
      else window.sessionStorage.removeItem(questionDraftKey);
    } catch { /* sessionStorage unavailable */ }
  }, [question, questionDraftKey]);

  const statuses = useMemo(() => new Map(items.map(item => [item.id,
    item.parseStatus !== "parsed" ? "解析失败" : item.format === "abstract" ? "仅摘要" :
    item.format === "metadata" ? "仅书目" : item.parseError ? "部分可读" : "正文可读"])), [items]);
  const parsedIdSet = useMemo(() => new Set(items.filter(i => i.parseStatus === "parsed").map(i => i.id)), [items]);
  const itemMeta = useMemo(() => new Map(items.map(item => [item.id, {
    fileName: item.fileName,
    pageCount: item.pageCount,
    parseError: item.parseError,
    downloadUrl: apiUrl(`/api/materials/${item.packageId}/${item.sourceId}/download`),
  }])), [items]);
  const toggleItem = (id: string) =>
    setSelected((prev) => {
      if (!parsedIdSet.has(id)) return prev;
      const next = new Set(prev ?? []);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const orderedTurns = useMemo(() => [...turns].reverse(), [turns]);

  useEffect(() => {
    const el = threadRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: pendingQuestion ? "smooth" : "auto" });
    }
  }, [orderedTurns.length, pendingQuestion]);

  const importFiles = useCallback(async (entries: ImportEntry[]) => {
    if (entries.length === 0 || uploading) return;
    setUploading(true);
    setUploadProgress({ done: 0, total: entries.length });
    const failures: string[] = [];
    const unparsed: string[] = [];
    const imported = new Set<string>();
    let added = 0;

    for (const entry of entries) {
      try {
        const params = new URLSearchParams({ filename: entry.file.name });
        if (entry.folder) params.set("folder", entry.folder);
        const res = await writeResponse(
          apiUrl(`/api/paper-library/upload?${params.toString()}`),
          { method: "POST", body: entry.file },
          true,
        );
        const outcome = await json<{ item: LibraryItem; duplicate: boolean }>(res);
        imported.add(outcome.item.id);
        if (!outcome.duplicate) added += 1;
        if ((topicId || !outcome.duplicate) && outcome.item.parseStatus === "parsed") {
          setSelected((prev) => new Set([...(prev ?? []), outcome.item.id]));
        }
        if (outcome.item.parseStatus !== "parsed") unparsed.push(entry.file.name);
      } catch (e) {
        failures.push(`${entry.file.name}：${e instanceof Error ? e.message : String(e)}`);
      }
      setUploadProgress((p) => ({ ...p, done: p.done + 1 }));
    }

    if (topicId && imported.size) {
      try {
        added = (await editTopic({ topicId, itemIds: [...imported] })).changed.length;
      } catch {
        failures.push("原件已保留在全部资料，请从那里重新加入专题");
      }
    }
    setUploading(false);
    setUploadProgress({ done: 0, total: 0 });

    if (failures.length > 0) {
      showAlert(`${failures.length} 个文件导入失败。${failures[0]}`, "error");
    } else if (unparsed.length > 0) {
      showAlert(`${added} 篇已入库，其中 ${unparsed.length} 篇未能提取正文`, "warning");
    } else if (added > 0) {
      showAlert(`已添加 ${added} 篇论文`, "success");
    }
    try {
      await loadAll();
    } catch (e) {
      showAlert(e instanceof Error ? e.message : String(e), "error");
    }
  }, [loadAll, uploading, topicId]);

  const openCitation = useCallback(async (turnId: string, number: number) => {
    try {
      const detail = await get<CitationDetail>(
        `/api/paper-library/citations/${encodeURIComponent(turnId)}/${number}`,
        undefined,
        true,
      );
      setDetail(detail);
    } catch (e) {
      showAlert(e instanceof Error ? e.message : String(e), "error");
    }
  }, []);

  const closeCitation = useCallback(() => setDetail(null), []);

  const handleAsk = async () => {
    const q = question.trim();
    if (!q || selectedSet.size === 0 || asking) return;
    setAsking(true);
    setPendingQuestion(q);
    setQuestion("");
    stickToBottomRef.current = true;
    try {
      const res = await writeResponse(
        apiUrl("/api/paper-library/ask"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ topicId: topicId || undefined, itemIds: [...selectedSet], question: q }),
        },
        true,
      );
      const turn = await json<LibraryTurn>(res);
      setTurns((prev) => [turn, ...prev]);
    } catch (e) {
      setQuestion(q);
      showAlert(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setAsking(false);
      setPendingQuestion(null);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const busy = editing || asking || uploading || loading || deleting;
  const changeMembership = async (itemIds: string[], remove: boolean) => {
    if (busy || !topicId || !itemIds.length) return;
    setEditing(true);
    try {
      const { changed } = await editTopic({ topicId, itemIds, remove });
      setUndo(remove ? changed : []);
      if (!remove) setSelected(prev => new Set([...(prev ?? []), ...changed]));
      await loadAll();
    } catch (e) {
      showAlert(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setEditing(false);
    }
  };

  const handleConfirmDelete = async () => {
    const targets = deleteTarget ?? [];
    if (targets.length === 0 || deleting) return;
    const ids = targets.map((t) => t.id);
    setDeleting(true);
    try {
      const res = await writeResponse(
        apiUrl("/api/paper-library/items"),
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ itemIds: ids }),
        },
        true,
      );
      const outcome = await json<{ removed: number }>(res);
      const removedSet = new Set(ids);
      setUndo([]);
      setSelected((prev) => new Set([...(prev ?? [])].filter((id) => !removedSet.has(id))));
      await loadAll();
      showAlert(`已从资料库删除 ${outcome.removed} 篇文献`, "success");
    } catch (e) {
      showAlert(e instanceof Error ? e.message : String(e), "error");
      try { await loadAll(); } catch { /* keep existing items on refresh failure */ }
    } finally {
      setDeleting(false);
    }
  };

  return (
    <PlatformFrame
      title={
        <div className="flex items-center gap-1.5 text-sm">
          <Link to="/discover" className="text-subtext no-underline hover:text-primary">
            <span>论文发现</span>
          </Link>
          <span className="text-muted">/</span>
          <span className="font-medium text-text">论文资料库</span>
        </div>
      }
    >
      <div ref={workspace} className="relative flex min-h-0 flex-1 bg-background">
        {(compact ? sourcesOverlay : sourcesOpen) ? (
          <div className={compact ? "absolute inset-0 z-30 flex bg-black/15" : "contents"}>
            {compact && <button className="absolute inset-0" aria-label="关闭来源目录" onClick={() => setSourcesOverlay(false)} />}
            <div className={compact ? "relative flex" : "contents"}>
              <PaperLibrarySources
                items={items}
                selectedIds={selectedSet}
                uploading={uploading}
                uploadDone={uploadProgress.done}
                uploadTotal={uploadProgress.total}
                onToggleItem={toggleItem}
                onSelectMany={(ids, selectedFlag) =>
                  setSelected((prev) => {
                    const next = new Set(prev ?? []);
                    for (const id of ids) {
                      if (!parsedIdSet.has(id)) continue;
                      if (selectedFlag) next.add(id);
                      else next.delete(id);
                    }
                    return next;
                  })
                }
                onRemoveFromTopic={topicId && !busy ? item => void changeMembership([item.id], true) : undefined}
                onDeleteItem={item => { if (!busy) setDeleteTarget([item]); }}
                onImport={(entries) => void importFiles(entries)}
                onCollapse={() => compact ? setSourcesOverlay(false) : setSourcesOpen(false)}
                downloadUrl={(item) => apiUrl(`/api/materials/${item.packageId}/${item.sourceId}/download`)}
              />
            </div>
          </div>
        ) : !compact && (
          <div className="flex w-11 shrink-0 flex-col items-center gap-1.5 border-r border-border-variant bg-surface py-3">
            <IconButton
              size="small"
              onClick={() => setSourcesOpen(true)}
              title="展开文献来源目录"
              aria-label="展开文献来源目录"
            >
              <PanelLeftOpen size={15} />
            </IconButton>
            <span className="text-xs text-muted tabular-nums">{items.length}</span>
          </div>
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-background">
          {dialog && <LibraryTopicDialog owner={ownerKey} count={selectedSet.size} createOnly={dialog === "create"}
            onClose={() => setDialog(null)} onSave={async (id, label) => {
              if (dialog === "create") return onSwitch(id);
              const { changed } = await editTopic({ topicId: id, itemIds: [...selectedSet] });
              showAlert(`「${label}」新增 ${changed.length} 篇，已有 ${selectedSet.size - changed.length} 篇`, "success");
              await loadAll();
            }} />}
          <div className="flex flex-wrap items-center gap-3 border-b border-border-variant px-3 py-2 text-xs text-subtext">
            <select aria-label="当前专题" disabled={busy} value={topicId} onChange={e => onSwitch(e.target.value)}
              className="min-w-0 max-w-48 rounded-lg border border-border bg-background px-2 py-1.5 font-medium text-text">
              <option value="">全部资料</option>
              {topics.map(t => <option key={t.id} value={t.id}>{t.name}（{t.itemIds.length} 篇）</option>)}
            </select>
            <button type="button" disabled={busy} onClick={() => setDialog("create")} className="hover:text-primary">＋ 新建专题</button>
            <button type="button" disabled={busy || !selectedSet.size} onClick={() => setDialog("add")}
              className="text-primary disabled:opacity-50">加入专题 ({selectedSet.size})</button>
            {topicId && <button type="button" disabled={busy || !selectedSet.size} onClick={() => void changeMembership([...selectedSet], true)}
              className="hover:text-primary disabled:opacity-50">移出专题 ({selectedSet.size})</button>}
          </div>
          {!!undo.length && <div role="status" className="bg-surface px-3 py-2 text-xs text-subtext">
            已移出 {undo.length} 篇，仍保留在全部资料。
            <button type="button" disabled={busy} className="text-primary" onClick={() => void changeMembership(undo, false)}>撤销</button>
          </div>}
          <div className="flex flex-wrap items-center gap-1 border-b border-border-variant px-2 py-2 sm:gap-2 sm:px-4">
            {compact && <IconButton size="small" aria-label="展开文献来源目录" title="展开文献来源目录" onClick={() => setSourcesOverlay(true)}>
              <PanelLeftOpen size={15} />
            </IconButton>}
            {["调研对话", "文献对比"].map((label, index) => (
              <button type="button" key={label} aria-pressed={listOpen === Boolean(index)}
                onClick={() => setListOpen(Boolean(index))}
                className="rounded-lg px-2 py-1.5 text-sm text-subtext hover:bg-surface sm:px-3 aria-pressed:bg-primary-subtle aria-pressed:font-medium aria-pressed:text-primary">
                {label}
              </button>
            ))}
            {listOpen && (
              <div className="ml-auto flex flex-wrap items-center gap-3">
                <label className={`flex items-center gap-2 text-xs text-subtext ${!loading && papers.length === 0 ? "cursor-default opacity-60" : ""}`}>
                  <input type="checkbox" checked={onlySelected} disabled={loading || papers.length === 0} onChange={e => setOnlySelected(e.target.checked)} />
                  只看已选 ({selectedSet.size})
                </label>
                <button
                  type="button"
                  disabled={busy || selectedSet.size === 0}
                  onClick={() => {
                    const picked = items.filter((i) => selectedSet.has(i.id));
                    if (picked.length > 0) setDeleteTarget(picked);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-border-variant px-2 py-1 text-xs text-subtext hover:border-accent-red hover:text-accent-red disabled:opacity-50"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  {deleting ? "删除中…" : `删除已选 (${selectedSet.size})`}
                </button>
              </div>
            )}
          </div>
          <div className={listOpen ? "flex min-h-0 flex-1 flex-col overflow-hidden px-2 sm:px-4" : "hidden"}>
            {analysis && !loading && <p role="status" className="mt-3 text-xs text-subtext">
              {analysis.summary}。已按图谱范围勾选论文，可选择模板开始对比。
            </p>}
            {loading ? <p className="py-4 text-sm text-muted">正在加载…</p> : !papers.length ? (
              <div className="my-4 rounded-xl border border-border-variant bg-surface px-4 py-10 text-center">
                <p className="text-sm font-medium text-text">{topicId ? "专题还没有论文" : "资料库还没有论文"}</p>
                <p className="mt-1.5 text-xs text-muted">打开文献来源，点击「添加来源」上传 PDF，或到「论文发现」检索后加入资料库。</p>
              </div>
            ) : (
              <PaperListPanel visible={listOpen} onToggle={toggleItem} query={analysis?.query ?? ""} ownerKey={`library:${scopeKey}`}
                key={ownerKey} library={{ allPapers: papers, selected: selectedSet, statuses, itemMeta, totalCount: papers.length }}
                papers={onlySelected ? papers.filter(p => selectedSet.has(p.id)) : papers}
                llmConfigured={settings.data?.effective?.configured ?? false} />
            )}
          </div>
          <div className={listOpen ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
          <div
            ref={threadRef}
            role="region"
            aria-label="资料库对话"
            onScroll={(e) => {
              const el = e.currentTarget;
              stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
            }}
            className="min-h-0 flex-1 overflow-y-auto"
          >
            <div className="chat-thread-inner max-w-readable my-0 mx-auto flex flex-col gap-4 px-4 pt-4 pb-8">
              {!loading && orderedTurns.length === 0 && !pendingQuestion && (
                <p className="py-12 text-center text-sm text-muted">
                  {items.length === 0
                    ? "从左侧添加论文，勾选后输入问题开始调研"
                    : `已就绪，当前参考 ${selectedSet.size} 篇论文`}
                </p>
              )}

              {orderedTurns.map((turn) => (
                <div key={turn.id} className="flex flex-col gap-2.5">
                  <div className="msg-user-group ms-auto self-end flex max-w-[88%] flex-col items-end gap-1.5">
                    <div className="msg-user max-w-full rounded-[16px] bg-panel py-2.5 px-[15px] text-base text-text whitespace-pre-wrap wrap-anywhere">
                      {turn.question}
                    </div>
                  </div>
                  <div className="msg-assistant group/turn min-w-0 text-base leading-[1.62] text-text">
                    <LibraryMarkdown
                      answer={turn.answer}
                      citations={turn.citations}
                      onCite={(c) => void openCitation(turn.id, c.number)}
                    />
                    {turn.citations.length === 0 && (
                      <p className="mt-1.5 text-xs text-accent-amber">
                        这条回答未包含可核对的原文引用
                      </p>
                    )}
                    {turn.droppedCitations.length > 0 && (
                      <p className="mt-1 text-xs text-muted">
                        已忽略 {turn.droppedCitations.length} 个无效引用编号
                      </p>
                    )}
                    <div className="flex opacity-0 transition-opacity duration-80 ease-standard group-hover/turn:opacity-100 group-focus-within/turn:opacity-100">
                      <IconButton
                        size="small"
                        title="复制回答"
                        aria-label="复制回答"
                        onClick={() => {
                          void navigator.clipboard.writeText(turn.answer).then(() => {
                            setCopiedTurnId(turn.id);
                            window.setTimeout(() => setCopiedTurnId((cur) => (cur === turn.id ? null : cur)), 1500);
                          });
                        }}
                      >
                        {copiedTurnId === turn.id ? <Check size={13} /> : <Copy size={13} />}
                      </IconButton>
                    </div>
                  </div>
                </div>
              ))}

              {pendingQuestion && (
                <div className="flex flex-col gap-2.5">
                  <div className="msg-user-group ms-auto self-end flex max-w-[88%] flex-col items-end">
                    <div className="msg-user max-w-full rounded-[16px] bg-panel py-2.5 px-[15px] text-base text-text whitespace-pre-wrap wrap-anywhere">
                      {pendingQuestion}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 text-sm text-muted">
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    <span>正在思考…</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="composer relative z-4 mx-auto my-0 w-full max-w-readable shrink-0 bg-background px-3 pb-5">
            <div className="composer-box relative flex flex-col rounded-lg border border-border bg-background shadow-elevated focus-within:border-primary">
              <div className="composer-input relative flex overflow-hidden [&_textarea]:flex-1 [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:resize-none [&_textarea]:pt-2.5 [&_textarea]:px-3 [&_textarea]:pb-1 [&_textarea]:text-base [&_textarea]:min-h-18 [&_textarea]:max-h-45">
                <textarea
                  ref={textareaRef}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  rows={2}
                  aria-label="提问内容"
                  placeholder="输入问题，Enter 发送，Shift+Enter 换行"
                  className="relative z-1 bg-transparent text-text outline-none placeholder:text-muted"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAsk();
                    }
                  }}
                />
              </div>
              <div className="composer-actions flex min-w-0 items-center justify-between gap-2 pt-1.5 px-2 pb-2">
                <div className="px-1 text-xs text-muted">
                  {selectedSet.size > 0
                    ? `参考 ${selectedSet.size} 篇已勾选文献`
                    : "请在左侧勾选文献"}
                </div>
                <IconButton
                  variant="primary"
                  aria-label="发送"
                  title="发送"
                  disabled={asking || !question.trim() || selectedSet.size === 0}
                  onClick={() => void handleAsk()}
                >
                  <CornerDownLeft size={16} />
                </IconButton>
              </div>
            </div>
          </div>
          </div>
        </main>
      </div>
      {deleteTarget && (
        <ConfirmDialog
          title={deleteTarget.length === 1 ? "从资料库删除这篇文献？" : `从资料库删除选中的 ${deleteTarget.length} 篇文献？`}
          description={
            <div className="space-y-1.5">
              <p className="font-medium text-text">
                {deleteTarget.slice(0, 3).map((i) => i.title).join("、")}
                {deleteTarget.length > 3 ? ` 等 ${deleteTarget.length} 篇` : ""}
              </p>
              <p>
                这会从整个资料库删除上述文献，并立即移出全部专题、勾选范围和检索问答范围（不只是移出当前专题）。历史回答及其引用原文仍可回看和下载核对；如需恢复，可重新上传同一文件。
              </p>
            </div>
          }
          confirmLabel="删除"
          pendingLabel="删除中…"
          danger
          onClose={() => setDeleteTarget(null)}
          onConfirm={handleConfirmDelete}
        />
      )}
      {detail && (
        <CitationAside
          key={`${detail.citation.packageId}-${detail.citation.page}-${detail.citation.lineStart}`}
          detail={detail}
          onClose={closeCitation}
        />
      )}
    </PlatformFrame>
  );
}
