import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowUp, BookOpen, Download, Loader2, Upload, X } from "lucide-react";
import { get, json, writeResponse } from "../api/client";
import { Badge, Button, IconButton, showAlert } from "../components/ui";
import { appBasePath } from "../appBasePath";
import { PlatformFrame } from "./ProductNav";

interface LibraryItem {
  id: string;
  title: string;
  fileName: string;
  packageId: string;
  sourceId: string;
  format: string;
  parseStatus: string;
  parseError: string | null;
  pageCount: number;
}

interface ItemsResponse {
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
  model: string;
  itemIds: string[];
  citations: TurnCitation[];
  droppedCitations: number[];
  retrievalFallback: string | null;
  stats: {
    selectedCount: number;
    searchableCount: number;
    citedCount: number;
  };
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

function AnswerWithCitations({
  answer,
  citations,
  onCite,
}: {
  answer: string;
  citations: TurnCitation[];
  onCite: (c: TurnCitation) => void;
}) {
  const byNum = useMemo(() => new Map(citations.map((c) => [c.number, c])), [citations]);
  const parts: Array<string | { num: number; key: string }> = [];
  const re = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
  let last = 0;
  for (const match of answer.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) parts.push(answer.slice(last, idx));
    const raw = match[0];
    const nums = match[1].split(",").map((n) => Number(n.trim()));
    nums.forEach((num) => {
      if (byNum.has(num)) parts.push({ num, key: `${idx}-${num}` });
    });
    last = idx + raw.length;
  }
  if (last < answer.length) parts.push(answer.slice(last));

  return (
    <div className="whitespace-pre-wrap text-sm leading-6 text-text">
      {parts.map((part, i) =>
        typeof part === "string" ? (
          <span key={i}>{part}</span>
        ) : (
          <button
            key={part.key}
            type="button"
            title={byNum.get(part.num)?.paperTitle}
            aria-label={`查看引文原文 [${part.num}]`}
            onClick={() => {
              const target = byNum.get(part.num);
              if (target) onCite(target);
            }}
            className="mx-0.5 inline-flex items-center rounded bg-primary-subtle px-1.5 py-0 text-xs font-medium text-primary hover:underline"
          >
            [{part.num}]
          </button>
        ),
      )}
    </div>
  );
}

function CitationAside({
  detail,
  onClose,
}: {
  detail: CitationDetail;
  onClose: () => void;
}) {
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
  }, [onClose]);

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
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const selectedSet = selected ?? new Set<string>();
  const [turns, setTurns] = useState<LibraryTurn[]>([]);
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [asking, setAsking] = useState(false);
  const [detail, setDetail] = useState<CitationDetail | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadAll = useCallback(async () => {
    const [itemsRes, turnsRes] = await Promise.all([
      get<ItemsResponse>("/api/paper-library/items", undefined, true),
      get<{ turns: LibraryTurn[] }>("/api/paper-library/turns", undefined, true),
    ]);
    setItems(itemsRes.items);
    setTurns(turnsRes.turns);
    setSelected((prev) => {
      const valid = new Set(itemsRes.items.map((i) => i.id));
      if (prev === null) {
        return new Set(itemsRes.items.filter((i) => i.parseStatus === "parsed").map((i) => i.id));
      }
      return new Set([...prev].filter((id) => valid.has(id)));
    });
  }, []);

  useEffect(() => {
    loadAll()
      .catch((e: unknown) => showAlert(e instanceof Error ? e.message : String(e), "error"))
      .finally(() => setLoading(false));
  }, [loadAll]);

  const importFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0 || uploading) return;
    setUploading(true);
    setUploadProgress({ done: 0, total: list.length });
    const failures: string[] = [];
    const unparsed: string[] = [];
    let added = 0;

    for (const file of list) {
      try {
        const res = await writeResponse(
          apiUrl(`/api/paper-library/upload?filename=${encodeURIComponent(file.name)}`),
          { method: "POST", body: file },
          true,
        );
        const outcome = await json<{ item: LibraryItem; duplicate: boolean }>(res);
        if (!outcome.duplicate) added += 1;
        if (!outcome.duplicate && outcome.item.parseStatus === "parsed") {
          setSelected((prev) => new Set([...(prev ?? []), outcome.item.id]));
        }
        if (outcome.item.parseStatus !== "parsed") unparsed.push(file.name);
      } catch (e) {
        failures.push(`${file.name}：${e instanceof Error ? e.message : String(e)}`);
      }
      setUploadProgress((p) => (p ? { ...p, done: p.done + 1 } : null));
    }

    setUploading(false);
    setUploadProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = "";

    if (failures.length > 0) {
      showAlert(`${failures.length} 个文件导入失败。${failures[0]}`, "error");
    } else if (unparsed.length > 0) {
      showAlert(`${added} 篇已入库，其中 ${unparsed.length} 篇未能提取正文（可下载原件查看）`, "warning");
    } else {
      showAlert(added > 0 ? `已导入 ${added} 篇论文` : "所选文件已在资料库中", "success");
    }
    try {
      await loadAll();
    } catch (e) {
      showAlert(e instanceof Error ? e.message : String(e), "error");
    }
  };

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
    try {
      const res = await writeResponse(
        apiUrl("/api/paper-library/ask"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ itemIds: [...selectedSet], question: q }),
        },
        true,
      );
      const turn = await json<LibraryTurn>(res);
      setTurns((prev) => [turn, ...prev.filter((t) => t.id !== turn.id)]);
      setQuestion("");
      if (turn.citations.length > 0) {
        void openCitation(turn.id, turn.citations[0].number);
      }
    } catch (e) {
      showAlert(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setAsking(false);
    }
  };

  const searchableSelected = items.filter(
    (i) => selectedSet.has(i.id) && i.parseStatus === "parsed",
  ).length;

  return (
    <PlatformFrame
      title={
        <div className="flex items-center gap-1.5 text-sm">
          <Link
            to="/discover"
            className="inline-flex items-center gap-1 text-subtext no-underline hover:text-primary"
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>论文发现</span>
          </Link>
          <span className="text-muted">/</span>
          <span className="font-medium text-text">论文资料库</span>
        </div>
      }
      actions={
        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.txt,.md"
            className="hidden"
            aria-label="选择论文文件"
            onChange={(e) => void importFiles(e.target.files ?? [])}
          />
          <Button
            size="small"
            variant="primary"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
            {uploading && uploadProgress
              ? `正在导入 ${uploadProgress.done}/${uploadProgress.total}`
              : "上传论文"}
          </Button>
        </div>
      }
    >
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-60 shrink-0 flex-col border-r border-border-variant bg-background xl:w-64">
          <div className="flex items-center justify-between border-b border-border-variant px-3 py-2.5 text-xs text-muted">
            <span>文献来源</span>
            <span>已选 {selectedSet.size}/{items.length}</span>
          </div>
          <div className="flex items-center gap-3 border-b border-border-variant px-3 py-1.5 text-xs">
            <button
              type="button"
              className="text-subtext hover:text-primary disabled:opacity-45"
              disabled={items.every((i) => i.parseStatus !== "parsed")}
              onClick={() =>
                setSelected(new Set(items.filter((i) => i.parseStatus === "parsed").map((i) => i.id)))
              }
            >
              全选可读
            </button>
            <button
              type="button"
              className="text-subtext hover:text-primary disabled:opacity-45"
              disabled={selectedSet.size === 0}
              onClick={() => setSelected(new Set())}
            >
              清空
            </button>
          </div>

          <div
            className="min-h-0 flex-1 overflow-y-auto p-2"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (e.dataTransfer.files.length > 0) void importFiles(e.dataTransfer.files);
            }}
          >
            {loading ? (
              <p className="px-2 py-4 text-xs text-muted">正在加载…</p>
            ) : items.length === 0 ? (
              <div className="px-2 py-4 text-xs leading-5 text-muted">
                还没有论文。可点击右上角「上传论文」，或把 PDF 拖到这里。
              </div>
            ) : (
              items.map((item) => {
                const parsed = item.parseStatus === "parsed";
                return (
                  <div
                    key={item.id}
                    className={`group flex items-start gap-2 rounded-md px-2 py-2 hover:bg-surface ${
                      selectedSet.has(item.id) ? "bg-surface" : ""
                    }`}
                  >
                    <input
                      id={`paper-library-check-${item.id}`}
                      type="checkbox"
                      aria-label={`选择 ${item.title}`}
                      className="mt-1 shrink-0 accent-primary"
                      checked={selectedSet.has(item.id)}
                      onChange={() => {
                        setSelected((prev) => {
                          const next = new Set(prev ?? []);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          return next;
                        });
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <label
                        htmlFor={`paper-library-check-${item.id}`}
                        className="line-clamp-2 cursor-pointer text-xs font-medium leading-4 text-text"
                        title={item.title}
                      >
                        {item.title}
                      </label>
                      <div className="mt-1 flex items-center gap-2 text-xs text-muted">
                        {parsed ? (
                          <span>{item.format === "pdf" && item.pageCount > 0 ? `${item.pageCount} 页` : "全文可读"}</span>
                        ) : (
                          <Badge size="small" variant="warning" title={item.parseError ?? undefined}>
                            无法提取文字
                          </Badge>
                        )}
                        <a
                          href={apiUrl(`/api/materials/${item.packageId}/${item.sourceId}/download`)}
                          download={item.fileName}
                          className="inline-flex items-center gap-0.5 text-subtext hover:text-primary"
                          title="下载原件"
                        >
                          <Download size={11} aria-hidden="true" />
                          <span>原件</span>
                        </a>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col bg-background">
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto max-w-3xl px-6 py-6">
              {turns.length === 0 ? (
                <div className="py-14 text-center">
                  <BookOpen className="mx-auto mb-3 text-muted" size={24} aria-hidden="true" />
                  <h2 className="m-0 text-sm font-medium text-text">围绕同一批论文持续调研</h2>
                  <p className="mx-auto mt-2 max-w-md text-xs leading-5 text-subtext">
                    上传并勾选本次要参考的论文后开始提问。回答中的引用编号可以点开核对原文，下次回来资料和历史问答都还在。
                  </p>
                </div>
              ) : (
                <div className="space-y-5">
                  {turns.map((turn) => (
                    <article key={turn.id} className="border-b border-border-variant pb-5 last:border-b-0">
                      <h3 className="m-0 text-sm font-semibold text-text">{turn.question}</h3>
                      <div className="mt-3">
                        <AnswerWithCitations
                          answer={turn.answer}
                          citations={turn.citations}
                          onCite={(c) => void openCitation(turn.id, c.number)}
                        />
                      </div>
                      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                        <span>
                          参考 {turn.stats.searchableCount}/{turn.stats.selectedCount} 篇可读论文 · 引用 {turn.citations.length} 处原文
                        </span>
                        <span title="本次使用的模型">{turn.model}</span>
                        <button
                          type="button"
                          className="text-subtext hover:text-primary"
                          title="勾选该问题当时参考的论文"
                          onClick={() => setSelected(new Set(turn.itemIds))}
                        >
                          复用本次论文范围
                        </button>
                      </div>
                      {turn.droppedCitations.length > 0 && (
                        <p className="mt-1.5 text-xs text-accent-amber">
                          已忽略模型输出的 {turn.droppedCitations.length} 个无效引用编号
                        </p>
                      )}
                      {turn.citations.length === 0 && (
                        <p className="mt-1.5 text-xs text-accent-amber">
                          这条回答未提供可核对的原文引用，建议先核对原文再采纳
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="border-t border-border-variant bg-background px-6 py-3">
            <div className="mx-auto max-w-3xl">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted">
                <span>
                  {selectedSet.size > 0
                    ? `本次参考 ${selectedSet.size} 篇论文（其中 ${searchableSelected} 篇可读全文）`
                    : "勾选左侧论文后开始提问"}
                </span>
                {asking && (
                  <span className="inline-flex items-center gap-1 text-subtext">
                    <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                    正在检索原文并生成回答…
                  </span>
                )}
              </div>
              <div className="flex items-end gap-2">
                <textarea
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  rows={2}
                  disabled={asking}
                  placeholder="例如：这篇论文的核心方法是什么？"
                  aria-label="提问内容"
                  className="min-w-0 flex-1 resize-none rounded-md border border-border bg-background px-3 py-2 text-sm text-text outline-none placeholder:text-muted focus:border-text disabled:opacity-60"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAsk();
                    }
                  }}
                />
                <Button
                  variant="primary"
                  disabled={asking || !question.trim() || selectedSet.size === 0}
                  onClick={() => void handleAsk()}
                >
                  {asking ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={14} />}
                  提问
                </Button>
              </div>
            </div>
          </div>
        </main>
      </div>
      {detail && <CitationAside detail={detail} onClose={closeCitation} />}
    </PlatformFrame>
  );
}
